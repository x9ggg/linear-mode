import {
  AUDIT_DIGEST_COMMAND_SPEC,
  handleAuditDigest,
} from "./cli/audit-digest-cli.ts";
import {
  CHECKPOINT_COMMAND_SPEC,
  handleCheckpoint,
} from "./cli/checkpoint-cli.ts";
import {
  type CliIo,
  type CliResult,
  type CommandHandler,
  type CommandOptionSpec,
  type CommandSpec,
  HELP_TOKENS,
  parseCommandArgs,
} from "./cli/flags.ts";
import { handleHealth, HEALTH_COMMAND_SPEC } from "./cli/health-cli.ts";
import {
  handleInstall,
  handleUninstall,
  handleUpgrade,
  INSTALL_COMMAND_SPEC,
  UNINSTALL_COMMAND_SPEC,
  UPGRADE_COMMAND_SPEC,
} from "./cli/install-cli.ts";
import {
  handleMergeGate,
  MERGE_GATE_COMMAND_SPEC,
} from "./cli/merge-gate-cli.ts";
import {
  handlePreflight,
  PREFLIGHT_COMMAND_SPEC,
} from "./cli/preflight-cli.ts";
import { handleRetro, RETRO_COMMAND_SPEC } from "./cli/retro-cli.ts";
import {
  handleSetup,
  handleSyncHosts,
  SETUP_COMMAND_SPEC,
  SYNC_HOSTS_COMMAND_SPEC,
} from "./cli/setup-cli.ts";

export type { CliIo, CliResult };

interface CommandEntry {
  readonly spec: CommandSpec;
  readonly handler: CommandHandler;
}

const DEFAULT_CLI_IO: CliIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

const COMMAND_ENTRIES: readonly CommandEntry[] = [
  { spec: INSTALL_COMMAND_SPEC, handler: handleInstall },
  { spec: UPGRADE_COMMAND_SPEC, handler: handleUpgrade },
  { spec: UNINSTALL_COMMAND_SPEC, handler: handleUninstall },
  { spec: SETUP_COMMAND_SPEC, handler: handleSetup },
  { spec: SYNC_HOSTS_COMMAND_SPEC, handler: handleSyncHosts },
  { spec: PREFLIGHT_COMMAND_SPEC, handler: handlePreflight },
  { spec: MERGE_GATE_COMMAND_SPEC, handler: handleMergeGate },
  { spec: CHECKPOINT_COMMAND_SPEC, handler: handleCheckpoint },
  { spec: HEALTH_COMMAND_SPEC, handler: handleHealth },
  { spec: AUDIT_DIGEST_COMMAND_SPEC, handler: handleAuditDigest },
  { spec: RETRO_COMMAND_SPEC, handler: handleRetro },
];

const COMMAND_BY_NAME: ReadonlyMap<string, CommandEntry> = new Map(
  COMMAND_ENTRIES.map((entry) => [entry.spec.name, entry]),
);

function formatOptionToken(opt: CommandOptionSpec): string {
  if (opt.kind === "boolean") {
    return opt.flag;
  }
  if (opt.kind === "enum") {
    return `${opt.flag} ${opt.values.join("|")}`;
  }
  return `${opt.flag} ${opt.placeholder}`;
}

function formatOptionUsage(opt: CommandOptionSpec): string {
  const token = formatOptionToken(opt);
  return opt.kind !== "boolean" && opt.required === true
    ? token
    : `[${token}]`;
}

function formatCommandUsageLine(spec: CommandSpec): string {
  return spec.usage ?? spec.options.map(formatOptionUsage).join(" ");
}

function formatOptionSuffix(opt: CommandOptionSpec): string {
  if (opt.kind === "boolean") {
    return "";
  }
  const tags: string[] = [];
  if (opt.required === true) {
    tags.push("required");
  }
  if (
    (opt.kind === "string" || opt.kind === "enum" || opt.kind === "integer") &&
    opt.default !== undefined
  ) {
    tags.push(`default: ${String(opt.default)}`);
  }
  return tags.length > 0 ? ` (${tags.join(", ")})` : "";
}

function formatGlobalHelp(): string {
  const lines = [
    "linear-mode CLI",
    "",
    "Usage: linear-mode <command> [options]",
    "",
    "Commands:",
  ];
  for (const { spec } of COMMAND_ENTRIES) {
    lines.push(`  ${spec.name.padEnd(15)}${spec.summary}`);
    lines.push(`                 ${formatCommandUsageLine(spec)}`);
  }
  lines.push(
    `  ${"help".padEnd(15)}Show this help text (or "help <command>" for command options)`,
  );
  lines.push("");
  return lines.join("\n");
}

function formatCommandHelp(spec: CommandSpec): string {
  const lines = [
    "linear-mode CLI",
    "",
    `${spec.name} — ${spec.summary}`,
    "",
    `Usage: linear-mode ${spec.name} ${formatCommandUsageLine(spec)}`,
    "",
    "Options:",
  ];
  for (const opt of spec.options) {
    const token = formatOptionToken(opt);
    lines.push(
      `  ${token.padEnd(30)} ${opt.description}${formatOptionSuffix(opt)}`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function formatCliHelp(command?: string): string {
  if (command !== undefined) {
    const entry = COMMAND_BY_NAME.get(command);
    if (entry !== undefined) {
      return formatCommandHelp(entry.spec);
    }
  }
  return formatGlobalHelp();
}

function handleTopLevelHelp(
  rawCommand: string | undefined,
  targetCommand: string | undefined,
  io: CliIo,
): CliResult {
  if (
    rawCommand === "help" &&
    targetCommand !== undefined &&
    !HELP_TOKENS.has(targetCommand)
  ) {
    const targetEntry = COMMAND_BY_NAME.get(targetCommand);
    if (targetEntry === undefined) {
      io.stderr(`Unknown command: ${targetCommand}. Run --help for usage.\n`);
      return { exitCode: 1, command: "help" };
    }
    io.stdout(formatCliHelp(targetEntry.spec.name));
    return { exitCode: 0, command: "help" };
  }
  io.stdout(formatCliHelp());
  return { exitCode: 0, command: "help" };
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = DEFAULT_CLI_IO,
): Promise<CliResult> {
  const rawCommand = argv[0];
  if (rawCommand === undefined || HELP_TOKENS.has(rawCommand)) {
    return handleTopLevelHelp(rawCommand, argv[1], io);
  }
  const entry = COMMAND_BY_NAME.get(rawCommand);
  if (entry === undefined) {
    io.stderr(`Unknown command: ${rawCommand}. Run --help for usage.\n`);
    return { exitCode: 1, command: rawCommand };
  }
  const restArgs = argv.slice(1);
  if (restArgs.some((token) => token === "--help" || token === "-h")) {
    io.stdout(formatCliHelp(entry.spec.name));
    return { exitCode: 0, command: "help" };
  }
  const parsed = parseCommandArgs(entry.spec, restArgs);
  if (!parsed.ok) {
    io.stderr(`${parsed.error}\n`);
    return { exitCode: 1, command: rawCommand };
  }
  return entry.handler(parsed.args, io);
}
