import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type CliProbe, createLocalCliProbe } from "./adapters/cli-probe.ts";
import { syncHostAdapters } from "./adapters/host-sync.ts";
import { formatAuditDigestMarkdown } from "./audit/digest.ts";
import { loadConfigFile, runSetupLinearMode } from "./config/setup.ts";
import type { LinearModeConfig } from "./domain/types.ts";
import {
  evaluateMergeGate,
  type EvaluateMergeGateResult,
  isMergeGateCliPayload,
} from "./gate/merge-gate.ts";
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
  type AgentHealthClassification,
  classifyAgentHealth,
  parseAgentHealthObservation,
} from "./resilience/health.ts";
import {
  formatRetroContextMarkdown,
  loadAuditDigestFile,
  loadRetroContext,
} from "./retro/retro.ts";
import {
  bumpLeaseEpoch,
  type CheckpointStore,
  createCheckpointStore,
  initCheckpoint,
  loadCheckpoint,
  type ModelTierLevel,
  type RunCheckpoint,
} from "./state/checkpoint.ts";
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
  readonly readTextFile?: (filePath: string) => string;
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
    "  sync-hosts     Sync deterministic host-native rules and 5-Role configs",
    "                 --config <json> --repo-root <dir> --hosts <csv> [--json]",
    "  preflight      Run zero-side-effect Preflight checks",
    "                 --repo-id <id> --config <json> --worktree-parent <dir> --trusted-parent <dir> [--repo-dir <dir>] [--base-branch <branch>] [--ack-timeout-ms <ms>] [--reply-timeout-ms <ms>] [--json]",
    "  merge-gate     Evaluate deterministic SHA-bound Merge Gate against local checkpoint & Run Ledger",
    "                 --input <json> [--state-root <dir>] [--json]",
    "  checkpoint     Initialize, inspect, or bump Lease Epoch on a persistent Run Checkpoint",
    "                 --state-root <dir> --run-id <id> --action init|inspect|bump-epoch [--holder <id>] [--tier primary|secondary] [--expected-epoch <n>] [--json]",
    "  health         Classify agent health (healthy, soft_warning, hard_exhausted)",
    "                 --input <json> [--json]",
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

function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultReadTextFile(filePath: string): string {
  return readFileSync(filePath, "utf8");
}

function readJsonArgFile(
  filePath: string,
  io: CliIo,
):
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly error: string } {
  const reader =
    io.readTextFile !== undefined ? io.readTextFile : defaultReadTextFile;
  try {
    return { ok: true, data: JSON.parse(reader(filePath)) as unknown };
  } catch (error) {
    const detail = formatUnknownError(error);
    return {
      ok: false,
      error: `Failed to read JSON file "${filePath}": ${detail}`,
    };
  }
}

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

async function handleSetup(flags: ParsedFlags, io: CliIo): Promise<CliResult> {
  const override = loadOptionalOverride(flags.values.get("--override"), io);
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
  readonly worktreeParentProbe: PreflightWorktreeParentProbe;
  readonly repoDir: string;
  readonly baseBranch: string;
  readonly ackTimeoutMs: number;
  readonly replyTimeoutMs: number;
  readonly deps: CliPreflightDeps;
  readonly cliTransport: CliProbeTransport;
}

function parseCsvList(raw: string): readonly string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function resolveWorktreeParentProbe(
  flags: ParsedFlags,
  deps: CliPreflightDeps,
):
  | { readonly ok: true; readonly probe: PreflightWorktreeParentProbe }
  | { readonly ok: false; readonly error: string } {
  if (deps.worktreeParentProbe !== undefined) {
    return { ok: true, probe: deps.worktreeParentProbe };
  }
  const trustedRaw = flags.values.get("--trusted-parent");
  const trustedParents =
    trustedRaw !== undefined ? parseCsvList(trustedRaw) : [];
  if (trustedParents.length === 0) {
    return {
      ok: false,
      error:
        "Missing required flag --trusted-parent <dir> for live worktree parent verification (or inject preflightDeps.worktreeParentProbe)",
    };
  }
  return { ok: true, probe: createFsWorktreeParentProbe(trustedParents) };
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
  const worktreeProbe = resolveWorktreeParentProbe(flags, deps);
  if (!worktreeProbe.ok) {
    return worktreeProbe;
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
      worktreeParentProbe: worktreeProbe.probe,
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
  worktreeParentProbe: PreflightWorktreeParentProbe,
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
    worktreeParentProbe,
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
  const localProbes = buildLocalProbes(
    cwd,
    env,
    parsed.args.deps,
    parsed.args.worktreeParentProbe,
  );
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

function handleSyncHosts(flags: ParsedFlags, io: CliIo): CliResult {
  const configPath = flags.values.get("--config");
  const repoRoot = flags.values.get("--repo-root");
  const hostsRaw = flags.values.get("--hosts");
  if (
    !isNonEmptyString(configPath) ||
    !isNonEmptyString(repoRoot) ||
    !isNonEmptyString(hostsRaw)
  ) {
    io.stderr(
      "Missing required flags for sync-hosts: --config, --repo-root, and --hosts are required\n",
    );
    return { exitCode: 1, command: "sync-hosts" };
  }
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
      hosts: parseCsvList(hostsRaw),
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

function formatMergeGateOutput(
  decision: EvaluateMergeGateResult,
  asJson: boolean,
): string {
  if (asJson) {
    return JSON.stringify(decision, null, 2);
  }
  return decision.allowed
    ? `Merge Gate ALLOWED: PR #${decision.prNumber} (${decision.ticketId}, head=${decision.headSha.slice(0, 12)}, epoch=${decision.leaseEpoch})`
    : `Merge Gate REJECTED (${decision.code}): ${decision.reason}`;
}

function handleMergeGate(flags: ParsedFlags, io: CliIo): CliResult {
  const inputPath = flags.values.get("--input");
  const stateRoot = resolveStateRootFlag(flags, io);
  if (!isNonEmptyString(inputPath) || !isNonEmptyString(stateRoot)) {
    io.stderr(
      "merge-gate requires --input <json> and --state-root <dir> (or LINEAR_MODE_STATE_DIR)\n",
    );
    return { exitCode: 1, command: "merge-gate" };
  }
  const loaded = readJsonArgFile(inputPath, io);
  if (!loaded.ok) {
    io.stderr(`${loaded.error}\n`);
    return { exitCode: 1, command: "merge-gate" };
  }
  if (!isMergeGateCliPayload(loaded.data)) {
    io.stderr(
      `Invalid merge-gate input payload in "${inputPath}": expected expectedEpoch, candidate, pr, ci, and redLine\n`,
    );
    return { exitCode: 1, command: "merge-gate" };
  }
  const payload = loaded.data;
  try {
    const paths = resolveRunStatePaths({
      runId: payload.candidate.runId,
      stateRoot,
    });
    const store = createCheckpointStore({ paths });
    const decision = evaluateMergeGate({
      store,
      expectedEpoch: payload.expectedEpoch,
      candidate: payload.candidate,
      pr: payload.pr,
      ci: payload.ci,
      redLine: payload.redLine,
      ...(payload.circuitBreakers !== undefined
        ? { circuitBreakers: payload.circuitBreakers }
        : {}),
    });
    io.stdout(`${formatMergeGateOutput(decision, flags.booleans.has("--json"))}\n`);
    return { exitCode: decision.allowed ? 0 : 1, command: "merge-gate" };
  } catch (error) {
    io.stderr(`Merge Gate evaluation failed: ${formatUnknownError(error)}\n`);
    return { exitCode: 1, command: "merge-gate" };
  }
}

type CheckpointAction = "init" | "inspect" | "bump-epoch";

const CHECKPOINT_ACTIONS: ReadonlyMap<string, CheckpointAction> = new Map([
  ["init", "init"],
  ["inspect", "inspect"],
  ["bump-epoch", "bump-epoch"],
]);

function parseCheckpointTierFlag(
  flags: ParsedFlags,
  fallback: ModelTierLevel,
):
  | { readonly ok: true; readonly tier: ModelTierLevel }
  | { readonly ok: false; readonly error: string } {
  const raw = flags.values.get("--tier");
  if (raw === undefined) {
    return { ok: true, tier: fallback };
  }
  if (raw === "primary" || raw === "secondary") {
    return { ok: true, tier: raw };
  }
  return {
    ok: false,
    error: `Invalid --tier "${raw}": expected "primary" or "secondary"`,
  };
}

function formatCheckpointOutput(cp: RunCheckpoint, asJson: boolean): string {
  if (asJson) {
    return JSON.stringify(cp, null, 2);
  }
  return `Checkpoint: run=${cp.runId} status=${cp.status} epoch=${cp.leaseEpoch} holder=${cp.coordinator.holderId} (${cp.coordinator.tier})`;
}

function executeCheckpointAction(
  action: CheckpointAction,
  store: CheckpointStore,
  flags: ParsedFlags,
):
  | { readonly ok: true; readonly checkpoint: RunCheckpoint }
  | { readonly ok: false; readonly error: string } {
  if (action === "inspect") {
    return { ok: true, checkpoint: loadCheckpoint(store) };
  }
  const holderId = flags.values.get("--holder");
  if (!isNonEmptyString(holderId)) {
    return {
      ok: false,
      error: `checkpoint --action ${action} requires --holder <id>`,
    };
  }
  const tierRes = parseCheckpointTierFlag(
    flags,
    action === "init" ? "primary" : "secondary",
  );
  if (!tierRes.ok) {
    return tierRes;
  }
  if (action === "init") {
    return {
      ok: true,
      checkpoint: initCheckpoint(store, { holderId, tier: tierRes.tier }),
    };
  }
  const expectedRaw = flags.values.get("--expected-epoch");
  return {
    ok: true,
    checkpoint: bumpLeaseEpoch(store, {
      nextHolderId: holderId,
      tier: tierRes.tier,
      ...(expectedRaw !== undefined
        ? { expectedCurrentEpoch: Number(expectedRaw) }
        : {}),
    }),
  };
}

function handleCheckpoint(flags: ParsedFlags, io: CliIo): CliResult {
  const stateRoot = resolveStateRootFlag(flags, io);
  const runId = flags.values.get("--run-id");
  const actionRaw = flags.values.get("--action");
  const action =
    actionRaw !== undefined ? CHECKPOINT_ACTIONS.get(actionRaw) : undefined;
  if (!isNonEmptyString(stateRoot) || !isNonEmptyString(runId) || action === undefined) {
    io.stderr(
      "checkpoint requires --state-root <dir> (or LINEAR_MODE_STATE_DIR), --run-id <id>, and --action init|inspect|bump-epoch\n",
    );
    return { exitCode: 1, command: "checkpoint" };
  }
  try {
    const paths = resolveRunStatePaths({ runId, stateRoot });
    const store = createCheckpointStore({ paths });
    const result = executeCheckpointAction(action, store, flags);
    if (!result.ok) {
      io.stderr(`${result.error}\n`);
      return { exitCode: 1, command: "checkpoint" };
    }
    io.stdout(
      `${formatCheckpointOutput(result.checkpoint, flags.booleans.has("--json"))}\n`,
    );
    return { exitCode: 0, command: "checkpoint" };
  } catch (error) {
    io.stderr(`Checkpoint ${action} failed: ${formatUnknownError(error)}\n`);
    return { exitCode: 1, command: "checkpoint" };
  }
}

function formatHealthOutput(
  classification: AgentHealthClassification,
  asJson: boolean,
): string {
  if (asJson) {
    return JSON.stringify(classification, null, 2);
  }
  if (classification.status === "healthy") {
    return `Agent health: healthy (cli=${classification.cli}, state=${classification.state})`;
  }
  if (classification.status === "soft_warning") {
    return `Agent health: soft_warning (${classification.kind}): ${classification.reason}`;
  }
  return `Agent health: hard_exhausted (${classification.reason}): ${classification.message}`;
}

function handleHealth(flags: ParsedFlags, io: CliIo): CliResult {
  const inputPath = flags.values.get("--input");
  if (!isNonEmptyString(inputPath)) {
    io.stderr("health requires --input <json>\n");
    return { exitCode: 1, command: "health" };
  }
  const loaded = readJsonArgFile(inputPath, io);
  if (!loaded.ok) {
    io.stderr(`${loaded.error}\n`);
    return { exitCode: 1, command: "health" };
  }
  try {
    const observation = parseAgentHealthObservation(loaded.data);
    const classification = classifyAgentHealth(observation);
    io.stdout(
      `${formatHealthOutput(classification, flags.booleans.has("--json"))}\n`,
    );
    return {
      exitCode: classification.status === "hard_exhausted" ? 1 : 0,
      command: "health",
    };
  } catch (error) {
    io.stderr(
      `Invalid health input in "${inputPath}": ${formatUnknownError(error)}\n`,
    );
    return { exitCode: 1, command: "health" };
  }
}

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
