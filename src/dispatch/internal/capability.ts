import { isNonEmptyString } from "../../domain/guards.ts";
import {
  AUTO_MERGE_REQUIRED_CAPABILITIES,
  type AutoMergeRequiredCapability,
  CAPABILITY_KEYS,
  type CapabilityMatrixDeclaration,
  type CapabilityOverrides,
  NATIVE_HOST_KINDS,
  type NativeHostKind,
  TRANSPORT_MODES,
  type TransportCapabilityContext,
  type TransportCapabilityMatrix,
  type TransportMode,
} from "../../domain/types.ts";

export class DispatchValidationError extends Error {
  override readonly name = "DispatchValidationError";

  constructor(message: string) {
    super(message);
  }
}

type TransportModeDetection =
  | {
      readonly mode: "herdr-patmat";
      readonly degraded: false;
      readonly host: "herdr";
      readonly reason: string;
    }
  | {
      readonly mode: "host-native-subagent";
      readonly degraded: true;
      readonly host: NativeHostKind;
      readonly reason: string;
    };

const VALID_TRANSPORT_MODES = new Set<string>(TRANSPORT_MODES);
const VALID_NATIVE_HOSTS = new Set<string>(NATIVE_HOST_KINDS);

const DEFAULT_CAPABILITIES_BY_HOST: Readonly<
  Record<TransportModeDetection["host"], TransportCapabilityMatrix>
> = {
  herdr: {
    crossVendorBlindReview: true,
    readOnlySandbox: true,
    paneHardExhaustionTakeover: true,
    independentProcessCancel: true,
    worktreeIsolation: true,
  },
  "claude-code": {
    crossVendorBlindReview: false,
    readOnlySandbox: true,
    paneHardExhaustionTakeover: false,
    independentProcessCancel: false,
    worktreeIsolation: true,
  },
  cursor: {
    crossVendorBlindReview: false,
    readOnlySandbox: true,
    paneHardExhaustionTakeover: false,
    independentProcessCancel: false,
    worktreeIsolation: true,
  },
  "agent-skills": {
    crossVendorBlindReview: false,
    readOnlySandbox: false,
    paneHardExhaustionTakeover: false,
    independentProcessCancel: false,
    worktreeIsolation: false,
  },
  generic: {
    crossVendorBlindReview: false,
    readOnlySandbox: false,
    paneHardExhaustionTakeover: false,
    independentProcessCancel: false,
    worktreeIsolation: false,
  },
};

function hasTruthyEnv(
  env: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
): boolean {
  return keys.some((key) => isNonEmptyString(env[key]));
}

function inferNativeHostFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): NativeHostKind {
  if (hasTruthyEnv(env, ["CLAUDECODE", "CLAUDE_CODE"])) {
    return "claude-code";
  }
  if (hasTruthyEnv(env, ["CURSOR_AGENT", "CURSOR_TRACE_ID"])) {
    return "cursor";
  }
  if (hasTruthyEnv(env, ["AGENT_SKILLS_HOST"])) {
    return "agent-skills";
  }
  return "generic";
}

function assertDetectionInputs(context: TransportCapabilityContext): void {
  if (
    context.forcedMode !== undefined &&
    !VALID_TRANSPORT_MODES.has(context.forcedMode)
  ) {
    throw new DispatchValidationError(
      `Unsupported forcedMode "${String(context.forcedMode)}"`,
    );
  }
  if (
    context.explicitHost !== undefined &&
    !VALID_NATIVE_HOSTS.has(context.explicitHost)
  ) {
    throw new DispatchValidationError(
      `Unsupported explicitHost "${String(context.explicitHost)}"`,
    );
  }
}

function detectTransportMode(
  context: TransportCapabilityContext,
  env: Readonly<Record<string, string | undefined>>,
): TransportModeDetection {
  assertDetectionInputs(context);
  const inHerdr = env.HERDR_ENV === "1";
  const host = context.explicitHost ?? inferNativeHostFromEnv(env);

  if (context.forcedMode === "host-native-subagent") {
    return {
      mode: "host-native-subagent",
      degraded: true,
      host,
      reason: `Host-native subagent transport explicitly selected (host=${host}).`,
    };
  }
  if (context.forcedMode === "herdr-patmat" && !inHerdr) {
    throw new DispatchValidationError(
      'Cannot force herdr-patmat transport outside Herdr (HERDR_ENV !== "1").',
    );
  }
  if (inHerdr) {
    return {
      mode: "herdr-patmat",
      degraded: false,
      host: "herdr",
      reason: "HERDR_ENV=1 detected; using first-class Herdr + patmat transport.",
    };
  }
  return {
    mode: "host-native-subagent",
    degraded: true,
    host,
    reason: `HERDR_ENV !== "1"; automatically switched to host-native subagent fallback (host=${host}).`,
  };
}

function renderStartupGateCapabilityMarkdown(
  transport: TransportModeDetection,
  capabilities: TransportCapabilityMatrix,
  missingPrerequisites: readonly AutoMergeRequiredCapability[],
): string {
  const rows = CAPABILITY_KEYS.map(
    (key) => `| \`${key}\` | ${capabilities[key] ? "supported" : "MISSING"} |`,
  );
  const landingNote =
    missingPrerequisites.length > 0
      ? `Unattended auto-merge is LOCKED OUT (missing: ${missingPrerequisites.join(", ")}); landing mode is forced to \`candidate_pr_only\` -> Human Queue.`
      : "All unattended auto-merge prerequisites are satisfied.";

  return [
    "## Startup Gate Capability Matrix",
    "",
    `- Transport Mode: \`${transport.mode}\``,
    `- Host: \`${transport.host}\``,
    `- Degraded: ${transport.degraded ? "yes" : "no"}`,
    `- Landing Policy: ${landingNote}`,
    "",
    "| Capability | Status |",
    "| --- | --- |",
    ...rows,
  ].join("\n");
}

function buildCapabilityMatrix(
  transport: TransportModeDetection,
  overrides: CapabilityOverrides | undefined,
): CapabilityMatrixDeclaration {
  const capabilities: TransportCapabilityMatrix = {
    ...DEFAULT_CAPABILITIES_BY_HOST[transport.host],
    ...overrides,
  };
  const missingCapabilities = CAPABILITY_KEYS.filter(
    (key) => !capabilities[key],
  );
  const missingAutoMergePrerequisites = AUTO_MERGE_REQUIRED_CAPABILITIES.filter(
    (key) => !capabilities[key],
  );
  const base = {
    capabilities,
    missingCapabilities,
    missingAutoMergePrerequisites,
    startupGateMarkdown: renderStartupGateCapabilityMarkdown(
      transport,
      capabilities,
      missingAutoMergePrerequisites,
    ),
  };

  if (transport.mode === "herdr-patmat") {
    return {
      ...base,
      transportMode: "herdr-patmat",
      host: "herdr",
      degraded: false,
    };
  }
  return {
    ...base,
    transportMode: "host-native-subagent",
    host: transport.host,
    degraded: true,
  };
}

export function resolveCapabilityMatrixFromContextInternal(
  context: TransportCapabilityContext = {},
  fallbackEnv?: Readonly<Record<string, string | undefined>>,
): CapabilityMatrixDeclaration {
  const env = context.env ?? fallbackEnv ?? {};
  const transport = detectTransportMode(context, env);
  return buildCapabilityMatrix(transport, context.capabilityOverrides);
}
