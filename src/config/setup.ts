import {
  HostSyncValidationError,
  syncHostAdapters,
} from "../adapters/host-sync.ts";
import { isPlainRecord } from "../domain/guards.ts";
import type {
  CliProbe,
  DetectedCli,
  IdempotentWriteResult,
  LinearModeConfig,
  ParentSessionContext,
  RedLineRelaxationViolation,
  RepoConfigOverride,
  SetupWarning,
  SyncHostAdaptersResult,
  ValidationIssue,
} from "../domain/types.ts";
import {
  buildDefaultConfigFromClis,
  detectInstalledClis,
  evaluateConfigWarnings,
  mergeConfigs,
  parseConfig,
  parseRepoOverride,
  saveConfigIdempotent,
  type WarningEvaluationContext,
} from "./config.ts";

export interface RunSetupOptions {
  readonly cliProbe: CliProbe;
  readonly candidateClis?: readonly string[];
  readonly globalConfigInput?: unknown;
  readonly repoOverrideInput?: unknown;
  readonly parentSession?: ParentSessionContext;
  readonly globalConfigPath?: string;
  readonly repoConfigPath?: string;
  readonly targetHosts?: readonly string[];
  readonly repoRoot?: string;
}

export type RunSetupResult =
  | {
      readonly ok: true;
      readonly detectedClis: readonly DetectedCli[];
      readonly globalConfig: LinearModeConfig;
      readonly effectiveConfig: LinearModeConfig;
      readonly warnings: readonly SetupWarning[];
      readonly writes: {
        readonly global?: IdempotentWriteResult;
        readonly repo?: IdempotentWriteResult;
      };
      readonly hostSync?: SyncHostAdaptersResult;
    }
  | {
      readonly ok: false;
      readonly reason: "no_agent_cli_detected";
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly reason: "validation_failed";
      readonly errors: readonly ValidationIssue[];
    }
  | {
      readonly ok: false;
      readonly reason: "red_line_relaxation_rejected";
      readonly requiresStartupGateConfirmation: true;
      readonly message: string;
      readonly violations: readonly RedLineRelaxationViolation[];
    }
  | {
      readonly ok: false;
      readonly reason: "host_sync_io_error";
      readonly message: string;
      readonly errorCode?: string;
    };

function resolveGlobalConfig(
  input: unknown,
  detectedClis: readonly DetectedCli[],
):
  | { readonly ok: true; readonly value: LinearModeConfig }
  | { readonly ok: false; readonly result: RunSetupResult } {
  if (input !== undefined) {
    const parsed = parseConfig(input);
    if (!parsed.ok) {
      return {
        ok: false,
        result: { ok: false, reason: "validation_failed", errors: parsed.errors },
      };
    }
    return { ok: true, value: parsed.value };
  }
  if (detectedClis.length === 0) {
    return {
      ok: false,
      result: {
        ok: false,
        reason: "no_agent_cli_detected",
        message:
          "No installed Agent CLI detected locally. Install at least one Agent CLI or supply explicit globalConfigInput.",
      },
    };
  }
  return { ok: true, value: buildDefaultConfigFromClis(detectedClis) };
}

function applyRepoOverrideForSetup(
  globalConfig: LinearModeConfig,
  repoOverrideInput: unknown,
  warningContext: WarningEvaluationContext,
):
  | {
      readonly ok: true;
      readonly effectiveConfig: LinearModeConfig;
      readonly parsedOverride?: RepoConfigOverride;
      readonly warnings: readonly SetupWarning[];
    }
  | { readonly ok: false; readonly result: RunSetupResult } {
  if (repoOverrideInput === undefined) {
    return {
      ok: true,
      effectiveConfig: globalConfig,
      warnings: evaluateConfigWarnings(globalConfig, warningContext),
    };
  }
  const overrideResult = parseRepoOverride(repoOverrideInput);
  if (!overrideResult.ok) {
    return {
      ok: false,
      result: {
        ok: false,
        reason: "validation_failed",
        errors: overrideResult.errors,
      },
    };
  }
  const merged = mergeConfigs(globalConfig, overrideResult.value, warningContext);
  if (!merged.ok) {
    return {
      ok: false,
      result: {
        ok: false,
        reason: merged.reason,
        requiresStartupGateConfirmation: merged.requiresStartupGateConfirmation,
        message: merged.message,
        violations: merged.violations,
      },
    };
  }
  return {
    ok: true,
    effectiveConfig: merged.config,
    parsedOverride: overrideResult.value,
    warnings: merged.warnings,
  };
}

function persistSetupFiles(
  globalConfig: LinearModeConfig,
  parsedOverride: RepoConfigOverride | undefined,
  options: RunSetupOptions,
): {
  readonly global?: IdempotentWriteResult;
  readonly repo?: IdempotentWriteResult;
} {
  const writes: {
    global?: IdempotentWriteResult;
    repo?: IdempotentWriteResult;
  } = {};
  if (options.globalConfigPath !== undefined) {
    writes.global = saveConfigIdempotent(options.globalConfigPath, globalConfig);
  }
  if (options.repoConfigPath !== undefined && parsedOverride !== undefined) {
    writes.repo = saveConfigIdempotent(options.repoConfigPath, parsedOverride);
  }
  return writes;
}

function extractErrnoCode(error: unknown): string | undefined {
  if (!isPlainRecord(error)) {
    return undefined;
  }
  return typeof error.code === "string" && error.code.trim() !== ""
    ? error.code
    : undefined;
}

function classifyHostSyncFailure(error: unknown): RunSetupResult {
  if (error instanceof HostSyncValidationError) {
    return {
      ok: false,
      reason: "validation_failed",
      errors: [{ path: "targetHosts", message: error.message }],
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  const errorCode = extractErrnoCode(error);
  return {
    ok: false,
    reason: "host_sync_io_error",
    message: `Host adapter sync failed due to I/O error: ${message}`,
    ...(errorCode !== undefined ? { errorCode } : {}),
  };
}

function syncTargetHostsForSetup(
  config: LinearModeConfig,
  options: RunSetupOptions,
):
  | { readonly ok: true; readonly hostSync?: SyncHostAdaptersResult }
  | { readonly ok: false; readonly result: RunSetupResult } {
  if (options.targetHosts === undefined) {
    return { ok: true };
  }
  if (options.repoRoot === undefined || options.repoRoot.trim() === "") {
    return {
      ok: false,
      result: {
        ok: false,
        reason: "validation_failed",
        errors: [
          {
            path: "repoRoot",
            message: "repoRoot must be provided when targetHosts is specified",
          },
        ],
      },
    };
  }
  try {
    return {
      ok: true,
      hostSync: syncHostAdapters({
        repoRoot: options.repoRoot,
        config,
        hosts: options.targetHosts,
      }),
    };
  } catch (error) {
    return { ok: false, result: classifyHostSyncFailure(error) };
  }
}

export async function runSetupLinearMode(
  options: RunSetupOptions,
): Promise<RunSetupResult> {
  const detectedClis = await detectInstalledClis(
    options.cliProbe,
    options.candidateClis,
  );
  const resolvedGlobal = resolveGlobalConfig(
    options.globalConfigInput,
    detectedClis,
  );
  if (!resolvedGlobal.ok) {
    return resolvedGlobal.result;
  }

  const warningContext: WarningEvaluationContext =
    options.parentSession !== undefined
      ? { detectedClis, parentSession: options.parentSession }
      : { detectedClis };

  const applied = applyRepoOverrideForSetup(
    resolvedGlobal.value,
    options.repoOverrideInput,
    warningContext,
  );
  if (!applied.ok) {
    return applied.result;
  }

  const synced = syncTargetHostsForSetup(applied.effectiveConfig, options);
  if (!synced.ok) {
    return synced.result;
  }

  return {
    ok: true,
    detectedClis,
    globalConfig: resolvedGlobal.value,
    effectiveConfig: applied.effectiveConfig,
    warnings: applied.warnings,
    writes: persistSetupFiles(
      resolvedGlobal.value,
      applied.parsedOverride,
      options,
    ),
    ...(synced.hostSync !== undefined ? { hostSync: synced.hostSync } : {}),
  };
}
