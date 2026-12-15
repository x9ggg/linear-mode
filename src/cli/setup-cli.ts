import { createLocalCliProbe } from "../adapters/cli-probe.ts";
import {
  HostSyncValidationError,
  normalizeTargetHosts,
  syncHostAdapters,
} from "../adapters/host-sync.ts";
import { formatDetectedCliLabel, loadConfigFile } from "../config/config.ts";
import {
  runSetupLinearMode,
  type RunSetupOptions,
} from "../config/setup.ts";
import type {
  DetectedCli,
  SetupWarning,
  SupportedHost,
} from "../domain/types.ts";
import {
  type CliIo,
  type CliResult,
  type CommandSpec,
  formatUnknownError,
  type ParsedCommandArgs,
  readJsonArgFile,
} from "./flags.ts";

export const SETUP_COMMAND_SPEC: CommandSpec = {
  name: "setup",
  summary: "Detect CLIs and generate/validate 5-Role configuration",
  options: [
    {
      kind: "string",
      flag: "--global-config",
      placeholder: "<path>",
      description: "Path to global config file",
    },
    {
      kind: "string",
      flag: "--repo-config",
      placeholder: "<path>",
      description: "Path to repository config file",
    },
    {
      kind: "string",
      flag: "--override",
      placeholder: "<json>",
      description: "Path to repository config override JSON",
    },
    {
      kind: "csv",
      flag: "--hosts",
      placeholder: "<csv>",
      description: "Target hosts to sync (requires --repo-root)",
    },
    {
      kind: "string",
      flag: "--repo-root",
      placeholder: "<dir>",
      description: "Repository root directory for host sync (requires --hosts)",
    },
    {
      kind: "boolean",
      flag: "--json",
      description: "Output JSON instead of summary text",
    },
  ],
};

export const SYNC_HOSTS_COMMAND_SPEC: CommandSpec = {
  name: "sync-hosts",
  summary: "Sync deterministic host-native rules and 5-Role configs",
  options: [
    {
      kind: "string",
      flag: "--config",
      placeholder: "<json>",
      description: "Path to 5-Role config JSON",
      required: true,
    },
    {
      kind: "string",
      flag: "--repo-root",
      placeholder: "<dir>",
      description: "Repository root directory",
      required: true,
    },
    {
      kind: "csv",
      flag: "--hosts",
      placeholder: "<csv>",
      description: "Comma-separated target hosts",
      required: true,
    },
    {
      kind: "boolean",
      flag: "--json",
      description: "Output JSON instead of summary text",
    },
  ],
};

function parseTargetHosts(
  rawHosts: readonly string[],
  fieldLabel: string,
):
  | { readonly ok: true; readonly hosts: readonly SupportedHost[] }
  | { readonly ok: false; readonly error: string } {
  try {
    return {
      ok: true,
      hosts: normalizeTargetHosts(rawHosts, fieldLabel),
    };
  } catch (error) {
    if (error instanceof HostSyncValidationError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
}

function resolveSetupHostSyncFlags(args: ParsedCommandArgs):
  | {
      readonly ok: true;
      readonly targetHosts?: readonly SupportedHost[];
      readonly repoRoot?: string;
    }
  | { readonly ok: false; readonly error: string } {
  const hasHosts = args.hasCsvFlag("--hosts");
  const repoRoot = args.getString("--repo-root");
  if (!hasHosts && repoRoot === undefined) {
    return { ok: true };
  }
  if (!hasHosts || repoRoot === undefined) {
    return {
      ok: false,
      error: "setup host sync requires both --hosts <csv> and --repo-root <dir>",
    };
  }
  const hostsRes = parseTargetHosts(args.getCsv("--hosts"), "setup --hosts");
  if (!hostsRes.ok) {
    return hostsRes;
  }
  return { ok: true, targetHosts: hostsRes.hosts, repoRoot };
}

function formatSetupTextOutput(
  detectedClis: readonly DetectedCli[],
  warnings: readonly SetupWarning[],
  hostSync:
    | {
        readonly files: readonly unknown[];
        readonly hosts: readonly string[];
        readonly changed: boolean;
      }
    | undefined,
): string {
  const lines = [
    `Detected CLIs: ${detectedClis.map(formatDetectedCliLabel).join(", ")}`,
    `Warnings: ${warnings.length}`,
    ...warnings.map((warning) => `- [${warning.code}] ${warning.message}`),
  ];
  if (hostSync !== undefined) {
    lines.push(
      `Host sync: ${hostSync.files.length} file(s) for hosts [${hostSync.hosts.join(", ")}] (changed: ${hostSync.changed})`,
    );
  }
  return lines.join("\n");
}

function buildSetupOptions(
  args: ParsedCommandArgs,
  io: CliIo,
  overrideData: unknown,
  hostSyncFlags: {
    readonly targetHosts?: readonly string[];
    readonly repoRoot?: string;
  },
): RunSetupOptions {
  const globalConfigPath = args.getString("--global-config");
  const repoConfigPath = args.getString("--repo-config");
  return {
    cliProbe: createLocalCliProbe(io.liveCommandRunner),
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
  args: ParsedCommandArgs,
  io: CliIo,
): Promise<CliResult> {
  const hostSyncFlags = resolveSetupHostSyncFlags(args);
  if (!hostSyncFlags.ok) {
    io.stderr(`${hostSyncFlags.error}\n`);
    return { exitCode: 1, command: "setup" };
  }
  const overridePath = args.getString("--override");
  const override =
    overridePath !== undefined
      ? readJsonArgFile(overridePath)
      : { ok: true as const, data: undefined };
  if (!override.ok) {
    io.stderr(`${override.error}\n`);
    return { exitCode: 1, command: "setup" };
  }

  const result = await runSetupLinearMode(
    buildSetupOptions(args, io, override.data, hostSyncFlags),
  );
  if (!result.ok) {
    const detail =
      "message" in result ? result.message : JSON.stringify(result.errors);
    io.stderr(`Setup failed (${result.reason}): ${detail}\n`);
    return { exitCode: 1, command: "setup" };
  }

  const output = args.hasFlag("--json")
    ? JSON.stringify(result, null, 2)
    : formatSetupTextOutput(
        result.detectedClis,
        result.warnings,
        result.hostSync,
      );
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "setup" };
}

export function handleSyncHosts(args: ParsedCommandArgs, io: CliIo): CliResult {
  const hostsRes = parseTargetHosts(
    args.getCsv("--hosts"),
    "sync-hosts --hosts",
  );
  if (!hostsRes.ok) {
    io.stderr(`Host sync failed: ${hostsRes.error}\n`);
    return { exitCode: 1, command: "sync-hosts" };
  }
  const configPath = args.requireString("--config");
  const repoRoot = args.requireString("--repo-root");
  const parsedConfig = loadConfigFile(configPath);
  if (!parsedConfig.ok) {
    io.stderr(
      `Invalid config file "${configPath}": ${JSON.stringify(parsedConfig.errors)}\n`,
    );
    return { exitCode: 1, command: "sync-hosts" };
  }
  try {
    const result = syncHostAdapters({
      repoRoot,
      config: parsedConfig.value,
      hosts: hostsRes.hosts,
    });
    const output = args.hasFlag("--json")
      ? JSON.stringify(result, null, 2)
      : `Synced ${result.files.length} file(s) for hosts [${result.hosts.join(", ")}] (changed: ${result.changed})`;
    io.stdout(`${output}\n`);
    return { exitCode: 0, command: "sync-hosts" };
  } catch (error) {
    io.stderr(`Host sync failed: ${formatUnknownError(error)}\n`);
    return { exitCode: 1, command: "sync-hosts" };
  }
}
