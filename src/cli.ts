import { handleAuditDigest } from "./cli/audit-digest-cli.ts";
import { handleCheckpoint } from "./cli/checkpoint-cli.ts";
import {
  type CliIo,
  type CliPreflightDeps,
  type CliResult,
  type CommandHandler,
  HELP_TOKENS,
  parseFlags,
} from "./cli/flags.ts";
import { handleHealth } from "./cli/health-cli.ts";
import { formatCliHelp } from "./cli/help.ts";
import { handleMergeGate } from "./cli/merge-gate-cli.ts";
import { handlePreflight } from "./cli/preflight-cli.ts";
import { handleRetro } from "./cli/retro-cli.ts";
import { handleSetup, handleSyncHosts } from "./cli/setup-cli.ts";

export type { CliIo, CliPreflightDeps, CliResult };
export { formatCliHelp };

const DEFAULT_CLI_IO: CliIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

const COMMAND_HANDLERS: Readonly<Record<string, CommandHandler>> = {
  setup: handleSetup,
  "sync-hosts": handleSyncHosts,
  preflight: handlePreflight,
  "merge-gate": handleMergeGate,
  checkpoint: handleCheckpoint,
  health: handleHealth,
  "audit-digest": handleAuditDigest,
  retro: handleRetro,
};

export async function runCli(
  argv: readonly string[],
  io: CliIo = DEFAULT_CLI_IO,
): Promise<CliResult> {
  const rawCommand = argv[0];
  if (rawCommand === undefined || HELP_TOKENS.has(rawCommand)) {
    io.stdout(formatCliHelp());
    return { exitCode: 0, command: "help" };
  }
  const handler = COMMAND_HANDLERS[rawCommand];
  if (handler === undefined) {
    io.stderr(`Unknown command "${rawCommand}". Run "help" for usage.\n`);
    return { exitCode: 1, command: rawCommand };
  }
  const parsed = parseFlags(argv.slice(1));
  if (!parsed.ok) {
    io.stderr(`${parsed.error}\n`);
    return { exitCode: 1, command: rawCommand };
  }
  return handler(parsed.parsed, io);
}
