import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type CliProbe, createLocalCliProbe } from "./adapters/cli-probe.ts";
import { formatAuditDigestMarkdown } from "./audit/digest.ts";
import { loadConfigFile, runSetupLinearMode } from "./config/setup.ts";
import type { LinearModeConfig } from "./domain/types.ts";
import { isNonEmptyString } from "./ledger/ledger.ts";
import {
  type CliProbeTransport,
  createEnvCredentialProbe,
  createFsSkillProbe,
  createFsWorktreeParentProbe,
  createGitPreflightRepoProbe,
  type PreflightBranchProtectionProbe,
  type PreflightCredentialProbe,
  type PreflightRepoProbe,
  type PreflightSkillProbe,
  type PreflightWorktreeParentProbe,
  runPreflight,
} from "./preflight/probe.ts";
import {
  formatRetroContextMarkdown,
  loadAuditDigestFile,
  loadRetroContext,
} from "./retro/retro.ts";
import { resolveRunStatePaths } from "./state/paths.ts";

export interface CliPreflightDeps {
  readonly repoProbe?: PreflightRepoProbe;
  readonly branchProtectionProbe?: PreflightBranchProtectionProbe;
  readonly credentialProbe?: PreflightCredentialProbe;
  readonly skillProbe?: PreflightSkillProbe;
  readonly worktreeParentProbe?: PreflightWorktreeParentProbe;
  readonly cliTransport?: CliProbeTransport;
}

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cliProbe?: CliProbe;
  readonly preflightDeps?: CliPreflightDeps;
}

export interface CliResult {
  readonly exitCode: number;
  readonly command: string;
}

interface ParsedFlags {
  readonly values: ReadonlyMap<string, string>;
  readonly booleans: ReadonlySet<string>;
}

type ParseFlagsResult =
  | { readonly ok: true; readonly parsed: ParsedFlags }
  | { readonly ok: false; readonly error: string };

type CommandHandler = (
  flags: ParsedFlags,
  io: CliIo,
) => Promise<CliResult> | CliResult;

const BOOLEAN_FLAGS = new Set<string>(["--json"]);
const HELP_TOKENS = new Set<string>(["help", "--help", "-h"]);

export function formatCliHelp(): string {
  return [
    "linear-mode CLI",
    "",
    "Usage: linear-mode <command> [options]",
    "",
    "Commands:",
    "  setup          Detect CLIs and generate/validate 5-Role configuration",
    "                 [--global-config <path>] [--repo-config <path>] [--override <json>] [--json]",
    "  preflight      Run zero-side-effect Preflight checks",
    "                 --repo-id <id> --config <json> --worktree-parent <dir> [--repo-dir <dir>] [--base-branch <branch>] [--ack-timeout-ms <ms>] [--reply-timeout-ms <ms>] [--json]",
    "  audit-digest   Render redacted Audit Digest Markdown or JSON",
    "                 (--input <json> | --state-root <dir> --run-id <id>) [--json]",
    "  retro          Load /linear-retro inspection context & redacted evidence",
    "                 --state-root <dir> (--run-id <id> | --spec-id <id>) [--json]",
    "  help           Show this help text",
    "",
  ].join("\n");
}

function parseFlags(args: readonly string[]): ParseFlagsResult {
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  let idx = 0;
  while (idx < args.length) {
    const token = args[idx]!;
    if (!token.startsWith("--")) {
      return { ok: false, error: `Unexpected positional argument "${token}"` };
    }
    if (BOOLEAN_FLAGS.has(token)) {
      booleans.add(token);
      idx += 1;
      continue;
    }
    const next = args[idx + 1];
    if (next === undefined || next.startsWith("--")) {
      return { ok: false, error: `Missing value for flag "${token}"` };
    }
    values.set(token, next);
    idx += 2;
  }
  return { ok: true, parsed: { values, booleans } };
}

function readJsonArgFile(
  filePath: string,
):
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly error: string } {
  try {
    return { ok: true, data: JSON.parse(readFileSync(filePath, "utf8")) as unknown };
  } catch (error) {
    const detail = (error as Error).message;
    return {
      ok: false,
      error: `Failed to read JSON file "${filePath}": ${detail}`,
    };
  }
}

function loadOptionalOverride(
  overridePath: string | undefined,
):
  | { readonly ok: true; readonly data?: unknown }
  | { readonly ok: false; readonly error: string } {
  if (overridePath === undefined) {
    return { ok: true };
  }
  return readJsonArgFile(overridePath);
}

async function handleSetup(flags: ParsedFlags, io: CliIo): Promise<CliResult> {
  const override = loadOptionalOverride(flags.values.get("--override"));
  if (!override.ok) {
    io.stderr(`${override.error}\n`);
    return { exitCode: 1, command: "setup" };
  }

  const globalConfigPath = flags.values.get("--global-config");
  const repoConfigPath = flags.values.get("--repo-config");
  const result = await runSetupLinearMode({
    cliProbe: io.cliProbe !== undefined ? io.cliProbe : createLocalCliProbe(),
    ...(override.data !== undefined ? { repoOverrideInput: override.data } : {}),
    ...(globalConfigPath !== undefined ? { globalConfigPath } : {}),
    ...(repoConfigPath !== undefined ? { repoConfigPath } : {}),
  });

  if (!result.ok) {
    const detail =
      "message" in result ? result.message : JSON.stringify(result.errors);
    io.stderr(`Setup failed (${result.reason}): ${detail}\n`);
    return { exitCode: 1, command: "setup" };
  }

  const output = flags.booleans.has("--json")
    ? JSON.stringify(result, null, 2)
    : `Detected CLIs: ${result.detectedClis.map((entry) => entry.cli).join(", ")}\nWarnings: ${result.warnings.length}`;
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "setup" };
}

interface PreflightParsedArgs {
  readonly repoId: string;
  readonly config: LinearModeConfig;
  readonly worktreeParentDir: string;
  readonly repoDir: string;
  readonly baseBranch: string;
  readonly ackTimeoutMs: number;
  readonly replyTimeoutMs: number;
  readonly deps: CliPreflightDeps;
  readonly cliTransport: CliProbeTransport;
}

function parseNumberFlag(
  flags: ParsedFlags,
  name: string,
  fallback: number,
): number {
  const raw = flags.values.get(name);
  return raw !== undefined ? Number(raw) : fallback;
}

function requirePreflightStrings(
  flags: ParsedFlags,
):
  | {
      readonly ok: true;
      readonly repoId: string;
      readonly configPath: string;
      readonly worktreeParentDir: string;
    }
  | { readonly ok: false; readonly error: string } {
  const repoId = flags.values.get("--repo-id");
  const configPath = flags.values.get("--config");
  const worktreeParentDir = flags.values.get("--worktree-parent");
  if (
    !isNonEmptyString(repoId) ||
    !isNonEmptyString(configPath) ||
    !isNonEmptyString(worktreeParentDir)
  ) {
    return {
      ok: false,
      error:
        "Missing required flags for preflight: --repo-id, --config, and --worktree-parent are required",
    };
  }
  return { ok: true, repoId, configPath, worktreeParentDir };
}

function parsePreflightArgs(
  flags: ParsedFlags,
  io: CliIo,
):
  | { readonly ok: true; readonly args: PreflightParsedArgs }
  | { readonly ok: false; readonly error: string } {
  const req = requirePreflightStrings(flags);
  if (!req.ok) {
    return req;
  }
  const parsedConfig = loadConfigFile(req.configPath);
  if (!parsedConfig.ok) {
    return {
      ok: false,
      error: `Invalid config file "${req.configPath}": ${JSON.stringify(parsedConfig.errors)}`,
    };
  }
  const deps = io.preflightDeps;
  if (deps === undefined || deps.cliTransport === undefined) {
    return {
      ok: false,
      error: "Preflight requires an active CLI probe transport (Herdr + patmat)",
    };
  }
  const repoDirFlag = flags.values.get("--repo-dir");
  const fallbackCwd = io.cwd !== undefined ? io.cwd : process.cwd();
  const baseBranchFlag = flags.values.get("--base-branch");
  return {
    ok: true,
    args: {
      repoId: req.repoId,
      config: parsedConfig.value,
      worktreeParentDir: req.worktreeParentDir,
      repoDir: repoDirFlag !== undefined ? repoDirFlag : fallbackCwd,
      baseBranch: baseBranchFlag !== undefined ? baseBranchFlag : "main",
      ackTimeoutMs: parseNumberFlag(flags, "--ack-timeout-ms", 5000),
      replyTimeoutMs: parseNumberFlag(flags, "--reply-timeout-ms", 10000),
      deps,
      cliTransport: deps.cliTransport,
    },
  };
}

function buildRemoteProbes(
  repoDir: string,
  deps: CliPreflightDeps,
): {
  readonly repoProbe: PreflightRepoProbe;
  readonly branchProtectionProbe: PreflightBranchProtectionProbe;
} {
  return {
    repoProbe:
      deps.repoProbe !== undefined
        ? deps.repoProbe
        : createGitPreflightRepoProbe(repoDir),
    branchProtectionProbe:
      deps.branchProtectionProbe !== undefined
        ? deps.branchProtectionProbe
        : { getBranchProtection: () => undefined },
  };
}

function buildLocalProbes(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  deps: CliPreflightDeps,
): {
  readonly credentialProbe: PreflightCredentialProbe;
  readonly skillProbe: PreflightSkillProbe;
  readonly worktreeParentProbe: PreflightWorktreeParentProbe;
} {
  return {
    credentialProbe:
      deps.credentialProbe !== undefined
        ? deps.credentialProbe
        : createEnvCredentialProbe(env),
    skillProbe:
      deps.skillProbe !== undefined
        ? deps.skillProbe
        : createFsSkillProbe([join(cwd, "skills")]),
    worktreeParentProbe:
      deps.worktreeParentProbe !== undefined
        ? deps.worktreeParentProbe
        : createFsWorktreeParentProbe([]),
  };
}

async function handlePreflight(
  flags: ParsedFlags,
  io: CliIo,
): Promise<CliResult> {
  const parsed = parsePreflightArgs(flags, io);
  if (!parsed.ok) {
    io.stderr(`${parsed.error}\n`);
    return { exitCode: 1, command: "preflight" };
  }
  const cwd = io.cwd !== undefined ? io.cwd : process.cwd();
  const env = io.env !== undefined ? io.env : process.env;
  const remoteProbes = buildRemoteProbes(parsed.args.repoDir, parsed.args.deps);
  const localProbes = buildLocalProbes(cwd, env, parsed.args.deps);
  const report = await runPreflight({
    repoId: parsed.args.repoId,
    baseBranch: parsed.args.baseBranch,
    config: parsed.args.config,
    worktreeParentDir: parsed.args.worktreeParentDir,
    timeouts: {
      ackTimeoutMs: parsed.args.ackTimeoutMs,
      replyTimeoutMs: parsed.args.replyTimeoutMs,
    },
    ...remoteProbes,
    ...localProbes,
    cliTransport: parsed.args.cliTransport,
  });

  const output = flags.booleans.has("--json")
    ? JSON.stringify(report, null, 2)
    : `Preflight status: ${report.status} (findings: ${report.findings.length})`;
  io.stdout(`${output}\n`);
  return { exitCode: report.status === "blocked" ? 1 : 0, command: "preflight" };
}

function resolveStateRootFlag(flags: ParsedFlags, io: CliIo): string | undefined {
  const fromFlag = flags.values.get("--state-root");
  if (fromFlag !== undefined) {
    return fromFlag;
  }
  return io.env !== undefined ? io.env.LINEAR_MODE_STATE_DIR : undefined;
}

function resolveAuditDigestPath(
  flags: ParsedFlags,
  io: CliIo,
):
  | { readonly ok: true; readonly digestPath: string }
  | { readonly ok: false; readonly error: string } {
  const inputPath = flags.values.get("--input");
  if (isNonEmptyString(inputPath)) {
    return { ok: true, digestPath: inputPath };
  }
  const runId = flags.values.get("--run-id");
  const stateRoot = resolveStateRootFlag(flags, io);
  if (!isNonEmptyString(runId) || !isNonEmptyString(stateRoot)) {
    return {
      ok: false,
      error:
        "audit-digest requires --input <file> or both --state-root <dir> and --run-id <id>",
    };
  }
  const paths = resolveRunStatePaths({ runId, stateRoot });
  return { ok: true, digestPath: join(paths.runDir, "audit-digest.json") };
}

function handleAuditDigest(flags: ParsedFlags, io: CliIo): CliResult {
  const resolved = resolveAuditDigestPath(flags, io);
  if (!resolved.ok) {
    io.stderr(`${resolved.error}\n`);
    return { exitCode: 1, command: "audit-digest" };
  }
  const loaded = loadAuditDigestFile(resolved.digestPath);
  if (!loaded.ok) {
    io.stderr(`Failed to load Audit Digest (${loaded.code}): ${loaded.message}\n`);
    return { exitCode: 1, command: "audit-digest" };
  }
  const output = flags.booleans.has("--json")
    ? JSON.stringify(loaded.digest, null, 2)
    : formatAuditDigestMarkdown(loaded.digest);
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "audit-digest" };
}

function handleRetro(flags: ParsedFlags, io: CliIo): CliResult {
  const resolvedRoot = resolveStateRootFlag(flags, io);
  const stateRoot = resolvedRoot !== undefined ? resolvedRoot : "";
  const runId = flags.values.get("--run-id");
  const specId = flags.values.get("--spec-id");
  const loaded = loadRetroContext({
    stateRoot,
    ...(runId !== undefined ? { runId } : {}),
    ...(specId !== undefined ? { specId } : {}),
  });
  if (!loaded.ok) {
    io.stderr(`Retro load failed (${loaded.code}): ${loaded.message}\n`);
    return { exitCode: 1, command: "retro" };
  }
  const output = flags.booleans.has("--json")
    ? JSON.stringify(loaded.context, null, 2)
    : formatRetroContextMarkdown(loaded.context);
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "retro" };
}

const COMMAND_HANDLERS: Readonly<Record<string, CommandHandler>> = {
  setup: handleSetup,
  preflight: handlePreflight,
  "audit-digest": handleAuditDigest,
  retro: handleRetro,
};

export async function runCli(
  argv: readonly string[],
  io: CliIo,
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
