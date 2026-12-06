import { createLocalCliProbe } from "../adapters/cli-probe.ts";
import { syncHostAdapters } from "../adapters/host-sync.ts";
import {
  loadConfigFile,
  runSetupLinearMode,
  type RunSetupOptions,
} from "../config/setup.ts";
import { isNonEmptyString } from "../domain/guards.ts";
import { SUPPORTED_HOSTS, type SupportedHost } from "../domain/types.ts";
import {
  type CliIo,
  type CliResult,
  formatUnknownError,
  parseCsvList,
  type ParsedFlags,
  readJsonArgFile,
} from "./flags.ts";

function loadOptionalOverride(
  overridePath: string | undefined,
  io: CliIo,
):
  | { readonly ok: true; readonly data?: unknown }
  | { readonly ok: false; readonly error: string } {
  if (overridePath === undefined) {
    return { ok: true };
  }
  return readJsonArgFile(overridePath, io);
}

const SUPPORTED_HOST_MAP: ReadonlyMap<string, SupportedHost> = new Map(
  SUPPORTED_HOSTS.map((host) => [host, host]),
);

function parseSupportedHostsFlag(
  hostsRaw: string,
  emptyError: string,
):
  | { readonly ok: true; readonly hosts: readonly SupportedHost[] }
  | { readonly ok: false; readonly error: string } {
  const rawHosts = parseCsvList(hostsRaw);
  if (rawHosts.length === 0) {
    return { ok: false, error: emptyError };
  }
  const hosts: SupportedHost[] = [];
  for (const rawHost of rawHosts) {
    const matched = SUPPORTED_HOST_MAP.get(rawHost.toLowerCase());
    if (matched === undefined) {
      return {
        ok: false,
        error: `Invalid --hosts target "${rawHost}". Supported hosts: ${SUPPORTED_HOSTS.join(", ")}`,
      };
    }
    hosts.push(matched);
  }
  return { ok: true, hosts };
}

function resolveSetupHostSyncFlags(flags: ParsedFlags):
  | {
      readonly ok: true;
      readonly targetHosts?: readonly SupportedHost[];
      readonly repoRoot?: string;
    }
  | { readonly ok: false; readonly error: string } {
  const hostsRaw = flags.values.get("--hosts");
  const repoRoot = flags.values.get("--repo-root");
  if (hostsRaw === undefined && repoRoot === undefined) {
    return { ok: true };
  }
  if (hostsRaw === undefined || repoRoot === undefined) {
    return {
      ok: false,
      error: "setup host sync requires both --hosts <csv> and --repo-root <dir>",
    };
  }
  if (!isNonEmptyString(repoRoot)) {
    return {
      ok: false,
      error:
        "setup --hosts must list at least one host and --repo-root must be non-empty",
    };
  }
  const hostsRes = parseSupportedHostsFlag(
    hostsRaw,
    "setup --hosts must list at least one host and --repo-root must be non-empty",
  );
  if (!hostsRes.ok) {
    return hostsRes;
  }
  return { ok: true, targetHosts: hostsRes.hosts, repoRoot };
}

function formatSetupTextOutput(
  detectedClis: readonly { readonly cli: string }[],
  warningCount: number,
  hostSync:
    | {
        readonly files: readonly unknown[];
        readonly hosts: readonly string[];
        readonly changed: boolean;
      }
    | undefined,
): string {
  const lines = [
    `Detected CLIs: ${detectedClis.map((entry) => entry.cli).join(", ")}`,
    `Warnings: ${warningCount}`,
  ];
  if (hostSync !== undefined) {
    lines.push(
      `Host sync: ${hostSync.files.length} file(s) for hosts [${hostSync.hosts.join(", ")}] (changed: ${hostSync.changed})`,
    );
  }
  return lines.join("\n");
}

function buildSetupOptions(
  flags: ParsedFlags,
  io: CliIo,
  overrideData: unknown,
  hostSyncFlags: {
    readonly targetHosts?: readonly string[];
    readonly repoRoot?: string;
  },
): RunSetupOptions {
  const globalConfigPath = flags.values.get("--global-config");
  const repoConfigPath = flags.values.get("--repo-config");
  return {
    cliProbe:
      io.cliProbe !== undefined
        ? io.cliProbe
        : createLocalCliProbe(io.liveCommandRunner),
    ...(overrideData !== undefined ? { repoOverrideInput: overrideData } : {}),
    ...(globalConfigPath !== undefined ? { globalConfigPath } : {}),
    ...(repoConfigPath !== undefined ? { repoConfigPath } : {}),
    ...(hostSyncFlags.targetHosts !== undefined
      ? { targetHosts: hostSyncFlags.targetHosts }
      : {}),
    ...(hostSyncFlags.repoRoot !== undefined
      ? { repoRoot: hostSyncFlags.repoRoot }
      : {}),
  };
}

export async function handleSetup(
  flags: ParsedFlags,
  io: CliIo,
): Promise<CliResult> {
  const hostSyncFlags = resolveSetupHostSyncFlags(flags);
  if (!hostSyncFlags.ok) {
    io.stderr(`${hostSyncFlags.error}\n`);
    return { exitCode: 1, command: "setup" };
  }
  const override = loadOptionalOverride(flags.values.get("--override"), io);
  if (!override.ok) {
    io.stderr(`${override.error}\n`);
    return { exitCode: 1, command: "setup" };
  }

  const result = await runSetupLinearMode(
    buildSetupOptions(flags, io, override.data, hostSyncFlags),
  );

  if (!result.ok) {
    const detail =
      "message" in result ? result.message : JSON.stringify(result.errors);
    io.stderr(`Setup failed (${result.reason}): ${detail}\n`);
    return { exitCode: 1, command: "setup" };
  }

  const output = flags.booleans.has("--json")
    ? JSON.stringify(result, null, 2)
    : formatSetupTextOutput(
        result.detectedClis,
        result.warnings.length,
        result.hostSync,
      );
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "setup" };
}

function parseSyncHostsArgs(flags: ParsedFlags):
  | {
      readonly ok: true;
      readonly configPath: string;
      readonly repoRoot: string;
      readonly hosts: readonly SupportedHost[];
    }
  | { readonly ok: false; readonly error: string } {
  const configPath = flags.values.get("--config");
  const repoRoot = flags.values.get("--repo-root");
  const hostsRaw = flags.values.get("--hosts");
  if (
    !isNonEmptyString(configPath) ||
    !isNonEmptyString(repoRoot) ||
    !isNonEmptyString(hostsRaw)
  ) {
    return {
      ok: false,
      error:
        "Missing required flags for sync-hosts: --config, --repo-root, and --hosts are required",
    };
  }
  const hostsRes = parseSupportedHostsFlag(
    hostsRaw,
    `sync-hosts --hosts must list at least one supported host (${SUPPORTED_HOSTS.join(", ")})`,
  );
  if (!hostsRes.ok) {
    return { ok: false, error: `Host sync failed: ${hostsRes.error}` };
  }
  return { ok: true, configPath, repoRoot, hosts: hostsRes.hosts };
}

export function handleSyncHosts(flags: ParsedFlags, io: CliIo): CliResult {
  const parsedArgs = parseSyncHostsArgs(flags);
  if (!parsedArgs.ok) {
    io.stderr(`${parsedArgs.error}\n`);
    return { exitCode: 1, command: "sync-hosts" };
  }
  const parsedConfig = loadConfigFile(parsedArgs.configPath);
  if (!parsedConfig.ok) {
    io.stderr(
      `Invalid config file "${parsedArgs.configPath}": ${JSON.stringify(parsedConfig.errors)}\n`,
    );
    return { exitCode: 1, command: "sync-hosts" };
  }
  try {
    const result = syncHostAdapters({
      repoRoot: parsedArgs.repoRoot,
      config: parsedConfig.value,
      hosts: parsedArgs.hosts,
    });
    const output = flags.booleans.has("--json")
      ? JSON.stringify(result, null, 2)
      : `Synced ${result.files.length} file(s) for hosts [${result.hosts.join(", ")}] (changed: ${result.changed})`;
    io.stdout(`${output}\n`);
    return { exitCode: 0, command: "sync-hosts" };
  } catch (error) {
    io.stderr(`Host sync failed: ${formatUnknownError(error)}\n`);
    return { exitCode: 1, command: "sync-hosts" };
  }
}
