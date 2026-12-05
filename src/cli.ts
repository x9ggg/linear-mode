import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { type CliProbe, createLocalCliProbe } from "./adapters/cli-probe.ts";
import { syncHostAdapters } from "./adapters/host-sync.ts";
import {
  createGhBranchProtectionProbe,
  createGhMergeGateRemoteAdapter,
  createHerdrPatmatPreflightTransport,
  GhBranchProtectionError,
  type LiveCommandRunner,
} from "./adapters/live-cli.ts";
import {
  type AuditRiskEntry,
  type AuditTradeoffEntry,
  buildAuditDigest,
  type BuildAuditDigestInput,
  type CircuitBreakerSummary,
  type ClosedInvestigationSummary,
  type EvidenceInventoryEntry,
  formatAuditDigestMarkdown,
  type HumanQueueCategory,
  type HumanQueueItem,
  type MergedPrSummary,
  type SpecAcceptanceDigestSummary,
  type SpecLifecycleStatus,
  type TicketVerdictSummary,
} from "./audit/digest.ts";
import { loadConfigFile, runSetupLinearMode } from "./config/setup.ts";
import {
  AUTO_MERGE_REQUIRED_CAPABILITIES,
  type AutoMergeRequiredCapability,
  CAPABILITY_KEYS,
  type CapabilityKey,
  type DegradedAuditSection,
  NATIVE_HOST_KINDS,
  type NativeHostKind,
  TRANSPORT_MODES,
  type TransportMode,
} from "./dispatch/native-fallback.ts";
import type {
  CircuitBreakerScope,
  LinearModeConfig,
  RoleName,
} from "./domain/types.ts";
import {
  evaluateMergeGate,
  type EvaluateMergeGateResult,
  executeMergeGate,
  type ExecuteMergeGateResult,
  isMergeGateCliPayload,
  type MergeGateCliPayload,
  type MergeGateRemoteAdapter,
  reconcileRemoteMerge,
  type ReconcileRemoteMergeResult,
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
  type PreflightFinding,
  type PreflightRepoProbe,
  type PreflightReport,
  type PreflightSkillProbe,
  type PreflightWorktreeParentProbe,
  runPreflight,
} from "./preflight/probe.ts";
import {
  createSoftHandoff,
  type GitCommandRunner,
  type HandoffArtifactKind,
  type HandoffArtifactPointer,
  type HandoffPackage,
  type HandoffResumeTarget,
  synthesizeHardTakeoverHandoff,
  type WriterIsolationEvidence,
  type WriterIsolationMethod,
} from "./resilience/handoff.ts";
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
  isNonNegativeInteger,
  isPlainRecord,
  isPositiveInteger,
  loadCheckpoint,
  type ModelTierLevel,
  type RunCheckpoint,
  writeJsonAtomic,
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
  readonly liveCommandRunner?: LiveCommandRunner;
  readonly mergeGateRemote?: MergeGateRemoteAdapter;
  readonly runGit?: GitCommandRunner;
  readonly readTextFile?: (filePath: string) => string;
}

export interface CliResult {
  readonly exitCode: number;
  readonly command: string;
}

interface ParsedFlags {
  readonly values: ReadonlyMap<string, string>;
  readonly multiValues: ReadonlyMap<string, readonly string[]>;
  readonly booleans: ReadonlySet<string>;
}

type ParseFlagsResult =
  | { readonly ok: true; readonly parsed: ParsedFlags }
  | { readonly ok: false; readonly error: string };

type CommandHandler = (
  flags: ParsedFlags,
  io: CliIo,
) => Promise<CliResult> | CliResult;

const BOOLEAN_FLAGS = new Set<string>([
  "--json",
  "--execute",
  "--synthesize-handoff",
  "--build",
]);
const HELP_TOKENS = new Set<string>(["help", "--help", "-h"]);

const ROLE_NAME_MAP: ReadonlyMap<string, RoleName> = new Map([
  ["Coordinator", "Coordinator"],
  ["Researcher", "Researcher"],
  ["Implementer", "Implementer"],
  ["Reviewer", "Reviewer"],
  ["Verifier", "Verifier"],
]);

const TIER_LEVEL_MAP: ReadonlyMap<string, ModelTierLevel> = new Map([
  ["primary", "primary"],
  ["secondary", "secondary"],
]);

const ARTIFACT_KIND_MAP: ReadonlyMap<string, HandoffArtifactKind> = new Map([
  ["checkpoint", "checkpoint"],
  ["ledger", "ledger"],
  ["worktree", "worktree"],
  ["pr", "pr"],
  ["research_note", "research_note"],
  ["evidence", "evidence"],
  ["intent_journal", "intent_journal"],
]);

const WRITER_ISOLATION_MAP: ReadonlyMap<string, WriterIsolationMethod> =
  new Map([
    ["patmat_dismiss", "patmat_dismiss"],
    ["pane_close_fallback", "pane_close_fallback"],
    ["worktree_isolation_fallback", "worktree_isolation_fallback"],
  ]);

const SPEC_STATUS_MAP: ReadonlyMap<string, SpecLifecycleStatus> = new Map([
  ["open_awaiting_human", "open_awaiting_human"],
  ["open_halted", "open_halted"],
  ["closed_accepted", "closed_accepted"],
]);

const PASS_FAIL_MAP: ReadonlyMap<string, "PASS" | "FAIL"> = new Map([
  ["PASS", "PASS"],
  ["FAIL", "FAIL"],
]);

const RISK_SEVERITY_MAP: ReadonlyMap<string, "low" | "medium" | "high"> =
  new Map([
    ["low", "low"],
    ["medium", "medium"],
    ["high", "high"],
  ]);

const EVIDENCE_STATUS_MAP: ReadonlyMap<string, "stale" | "inaccessible"> =
  new Map([
    ["stale", "stale"],
    ["inaccessible", "inaccessible"],
  ]);

const BREAKER_SCOPE_MAP: ReadonlyMap<string, CircuitBreakerScope> = new Map([
  ["ticket", "ticket"],
  ["cli_capability", "cli_capability"],
  ["run", "run"],
]);

const HUMAN_QUEUE_CATEGORY_MAP: ReadonlyMap<string, HumanQueueCategory> =
  new Map([
    ["run_halted", "run_halted"],
    ["circuit_breaker", "circuit_breaker"],
    ["cli_capability_blocked", "cli_capability_blocked"],
    ["inherent_human", "inherent_human"],
    ["acceptance_pending", "acceptance_pending"],
  ]);

const TRANSPORT_MODE_MAP: ReadonlyMap<string, TransportMode> = new Map(
  TRANSPORT_MODES.map((entry) => [entry, entry]),
);

const DEGRADATION_HOST_MAP: ReadonlyMap<string, "herdr" | NativeHostKind> =
  new Map([
    ["herdr", "herdr"],
    ...NATIVE_HOST_KINDS.map((entry): readonly [string, NativeHostKind] => [
      entry,
      entry,
    ]),
  ]);

const LANDING_MODE_MAP: ReadonlyMap<string, "full_auto" | "candidate_pr_only"> =
  new Map([
    ["full_auto", "full_auto"],
    ["candidate_pr_only", "candidate_pr_only"],
  ]);

const CAPABILITY_KEY_MAP: ReadonlyMap<string, CapabilityKey> = new Map(
  CAPABILITY_KEYS.map((entry) => [entry, entry]),
);

const AUTO_MERGE_PREREQ_MAP: ReadonlyMap<string, AutoMergeRequiredCapability> =
  new Map(AUTO_MERGE_REQUIRED_CAPABILITIES.map((entry) => [entry, entry]));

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
    "                 --repo-id <id> --config <json> --worktree-parent <dir> --trusted-parent <dir> [--repo-dir <dir>] [--base-branch <branch>] [--skills-dir <dir>] [--ack-timeout-ms <ms>] [--reply-timeout-ms <ms>] [--json]",
    "  merge-gate     Evaluate or execute deterministic SHA-bound Merge Gate against local checkpoint & Run Ledger",
    "                 --input <json> [--state-root <dir>] [--execute] [--repo-dir <dir>] [--repo-id <id>] [--max-polls <n>] [--poll-interval-ms <ms>] [--json]",
    "  checkpoint     Initialize, inspect, or bump Lease Epoch on a persistent Run Checkpoint",
    "                 --state-root <dir> --run-id <id> --action init|inspect|bump-epoch [--holder <id>] [--tier primary|secondary] [--expected-epoch <n>] [--json]",
    "  health         Classify agent health or synthesize redacted Handoff JSON",
    "                 --input <json> [--synthesize-handoff] [--state-root <dir>] [--workspace-dir <dir>] [--json]",
    "  audit-digest   Build, persist, or render redacted Audit Digest Markdown or JSON",
    "                 (--input <json> [--build] [--state-root <dir>] | --state-root <dir> --run-id <id>) [--json]",
    "  retro          Load /linear-retro inspection context & redacted evidence",
    "                 --state-root <dir> (--run-id <id> | --spec-id <id>) [--json]",
    "  help           Show this help text",
    "",
  ].join("\n");
}

function parseFlags(args: readonly string[]): ParseFlagsResult {
  const values = new Map<string, string>();
  const multiValues = new Map<string, string[]>();
  const booleans = new Set<string>();
  let idx = 0;
  while (idx < args.length) {
    const token = args[idx];
    if (token === undefined || !token.startsWith("--")) {
      return {
        ok: false,
        error: `Unexpected positional argument "${token ?? ""}"`,
      };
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
    const list = multiValues.get(token);
    if (list !== undefined) {
      list.push(next);
    } else {
      multiValues.set(token, [next]);
    }
    idx += 2;
  }
  return { ok: true, parsed: { values, multiValues, booleans } };
}

function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveEnv(io: CliIo): Readonly<Record<string, string | undefined>> {
  return io.env !== undefined ? io.env : process.env;
}

function resolveCwd(io: CliIo): string {
  return io.cwd !== undefined ? io.cwd : process.cwd();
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
    return {
      ok: false,
      error: `Failed to read JSON file "${filePath}": ${formatUnknownError(error)}`,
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
        "Missing required flag --trusted-parent <dir> for live CLI probe transport preflight (or inject preflightDeps.worktreeParentProbe)",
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
  const deps: CliPreflightDeps =
    io.preflightDeps !== undefined ? io.preflightDeps : {};
  const worktreeProbe = resolveWorktreeParentProbe(flags, deps);
  if (!worktreeProbe.ok) {
    return worktreeProbe;
  }
  const cliTransport =
    deps.cliTransport !== undefined
      ? deps.cliTransport
      : createHerdrPatmatPreflightTransport(
          { env: resolveEnv(io) },
          io.liveCommandRunner,
        );
  const repoDirFlag = flags.values.get("--repo-dir");
  const baseBranchFlag = flags.values.get("--base-branch");
  return {
    ok: true,
    args: {
      repoId: req.repoId,
      config: parsedConfig.value,
      worktreeParentDir: req.worktreeParentDir,
      worktreeParentProbe: worktreeProbe.probe,
      repoDir: repoDirFlag !== undefined ? repoDirFlag : resolveCwd(io),
      baseBranch: baseBranchFlag !== undefined ? baseBranchFlag : "main",
      ackTimeoutMs: parseNumberFlag(flags, "--ack-timeout-ms", 5000),
      replyTimeoutMs: parseNumberFlag(flags, "--reply-timeout-ms", 10000),
      deps,
      cliTransport,
    },
  };
}

function createSafeLiveBranchProtectionProbe(
  repoId: string,
  repoDir: string,
  env: Readonly<Record<string, string | undefined>>,
  runner: LiveCommandRunner | undefined,
  extraFindings: PreflightFinding[],
): PreflightBranchProtectionProbe {
  const liveProbe = createGhBranchProtectionProbe(repoId, runner, {
    cwd: repoDir,
    env,
  });
  return {
    async getBranchProtection(targetRepoId: string, branch: string) {
      try {
        return await liveProbe.getBranchProtection(targetRepoId, branch);
      } catch (error) {
        if (error instanceof GhBranchProtectionError) {
          extraFindings.push(error.finding);
          return undefined;
        }
        throw error;
      }
    },
  };
}

function buildRemoteProbes(
  repoId: string,
  repoDir: string,
  env: Readonly<Record<string, string | undefined>>,
  deps: CliPreflightDeps,
  runner: LiveCommandRunner | undefined,
  extraFindings: PreflightFinding[],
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
        : createSafeLiveBranchProtectionProbe(
            repoId,
            repoDir,
            env,
            runner,
            extraFindings,
          ),
  };
}

function resolveHomeDir(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (isNonEmptyString(env.HOME)) {
    return env.HOME.trim();
  }
  if (isNonEmptyString(env.USERPROFILE)) {
    return env.USERPROFILE.trim();
  }
  const fallback = homedir();
  return isNonEmptyString(fallback) ? fallback : undefined;
}

function resolvePreflightSkillSearchDirs(
  flags: ParsedFlags,
  cwd: string,
  repoDir: string,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const explicitFromFlags = (
    flags.multiValues.get("--skills-dir") ?? []
  ).flatMap(parseCsvList);
  const envSkillsRaw = env.LINEAR_MODE_SKILLS_DIRS;
  const explicitFromEnv = isNonEmptyString(envSkillsRaw)
    ? envSkillsRaw.split(delimiter).flatMap(parseCsvList)
    : [];
  const home = resolveHomeDir(env);
  const homeSkillDirs =
    home !== undefined
      ? [
          join(home, ".agents", "skills"),
          join(home, ".gemini", "config", "skills"),
          join(home, ".claude", "skills"),
        ]
      : [];
  const candidates = [
    ...explicitFromFlags.map((dir) => resolve(cwd, dir)),
    ...explicitFromEnv.map((dir) => resolve(cwd, dir)),
    resolve(cwd, "skills"),
    resolve(repoDir, "skills"),
    ...homeSkillDirs.map((dir) => resolve(dir)),
  ];
  return [...new Set(candidates)];
}

function isReadPermissionError(error: unknown): boolean {
  return (
    isPlainRecord(error) &&
    (error.code === "EACCES" || error.code === "EPERM")
  );
}

function createResilientFsSkillProbe(
  searchDirs: readonly string[],
): PreflightSkillProbe {
  const probes = searchDirs.map((dir) => createFsSkillProbe([dir]));
  return {
    async check(skillName: string) {
      for (const probe of probes) {
        try {
          const result = await probe.check(skillName);
          if (result.found) {
            return result;
          }
        } catch (error) {
          if (!isReadPermissionError(error)) {
            throw error;
          }
        }
      }
      return { found: false };
    },
  };
}

function buildLocalProbes(
  cwd: string,
  repoDir: string,
  env: Readonly<Record<string, string | undefined>>,
  flags: ParsedFlags,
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
        : createResilientFsSkillProbe(
            resolvePreflightSkillSearchDirs(flags, cwd, repoDir, env),
          ),
    worktreeParentProbe,
  };
}

function mergeExtraPreflightFindings(
  report: PreflightReport,
  extraFindings: readonly PreflightFinding[],
): PreflightReport {
  if (extraFindings.length === 0) {
    return report;
  }
  const findings = [...report.findings, ...extraFindings];
  const hasHardBlocker = findings.some(
    (entry) => entry.severity === "blocking" && !entry.degradableToCandidatePrOnly,
  );
  const status = hasHardBlocker ? "blocked" : "degraded";
  return {
    ...report,
    status,
    canRunFullAuto: false,
    canRunCandidatePrOnly: !hasHardBlocker,
    findings,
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
  const cwd = resolveCwd(io);
  const env = resolveEnv(io);
  const extraFindings: PreflightFinding[] = [];
  const remoteProbes = buildRemoteProbes(
    parsed.args.repoId,
    parsed.args.repoDir,
    env,
    parsed.args.deps,
    io.liveCommandRunner,
    extraFindings,
  );
  const localProbes = buildLocalProbes(
    cwd,
    parsed.args.repoDir,
    env,
    flags,
    parsed.args.deps,
    parsed.args.worktreeParentProbe,
  );
  const rawReport = await runPreflight({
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
  const report = mergeExtraPreflightFindings(rawReport, extraFindings);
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
  return resolveEnv(io).LINEAR_MODE_STATE_DIR;
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value;
}

function expectNonEmptyStringField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = record[key];
  if (!isNonEmptyString(value)) {
    throw new Error(`${label}.${key} must be a non-empty string`);
  }
  return value;
}

function optionalNonEmptyStringField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (!isNonEmptyString(value)) {
    throw new Error(`${label}.${key} must be a non-empty string when provided`);
  }
  return value;
}

function expectBooleanField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): boolean {
  const value = record[key];
  if (typeof value !== "boolean") {
    throw new Error(`${label}.${key} must be a boolean`);
  }
  return value;
}

function expectMappedEnum<T>(
  record: Record<string, unknown>,
  key: string,
  map: ReadonlyMap<string, T>,
  label: string,
): T {
  const raw = record[key];
  const mapped = typeof raw === "string" ? map.get(raw) : undefined;
  if (mapped === undefined) {
    throw new Error(`Invalid ${label}.${key}: "${String(raw)}"`);
  }
  return mapped;
}

function expectArrayField<T>(
  record: Record<string, unknown>,
  key: string,
  parser: (item: unknown, label: string) => T,
  label: string,
): readonly T[] {
  const raw = record[key];
  if (!Array.isArray(raw)) {
    throw new Error(`${label}.${key} must be an array`);
  }
  return raw.map((item, idx) => parser(item, `${label}.${key}[${idx}]`));
}

function expectStringItem(item: unknown, label: string): string {
  if (!isNonEmptyString(item)) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return item;
}

function expectPositiveIntField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): number {
  const value = record[key];
  if (!isPositiveInteger(value)) {
    throw new Error(`${label}.${key} must be a positive integer`);
  }
  return value;
}

function expectNonNegativeIntField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): number {
  const value = record[key];
  if (!isNonNegativeInteger(value)) {
    throw new Error(`${label}.${key} must be a non-negative integer`);
  }
  return value;
}

function parseRecordArray<T>(
  record: Record<string, unknown>,
  key: string,
  parseEntry: (rec: Record<string, unknown>, label: string) => T,
  label: string,
): readonly T[] {
  return expectArrayField(
    record,
    key,
    (item, itemLabel) => parseEntry(expectRecord(item, itemLabel), itemLabel),
    label,
  );
}

function parseMergedPrItem(
  rec: Record<string, unknown>,
  label: string,
): MergedPrSummary {
  return {
    ticketId: expectNonEmptyStringField(rec, "ticketId", label),
    title: expectNonEmptyStringField(rec, "title", label),
    prNumber: expectPositiveIntField(rec, "prNumber", label),
    landedSha: expectNonEmptyStringField(rec, "landedSha", label),
    reviewVerdict: expectMappedEnum(rec, "reviewVerdict", PASS_FAIL_MAP, label),
    verificationVerdict: expectMappedEnum(
      rec,
      "verificationVerdict",
      PASS_FAIL_MAP,
      label,
    ),
  };
}

function parseClosedInvestigationItem(
  rec: Record<string, unknown>,
  label: string,
): ClosedInvestigationSummary {
  return {
    ticketId: expectNonEmptyStringField(rec, "ticketId", label),
    title: expectNonEmptyStringField(rec, "title", label),
    verifiedArtifactIds: expectArrayField(
      rec,
      "verifiedArtifactIds",
      expectStringItem,
      label,
    ),
    summary: expectNonEmptyStringField(rec, "summary", label),
  };
}

function parseVerdictSummaryItem(
  rec: Record<string, unknown>,
  label: string,
): TicketVerdictSummary {
  const prNumber =
    rec.prNumber !== undefined
      ? expectPositiveIntField(rec, "prNumber", label)
      : undefined;
  return {
    ticketId: expectNonEmptyStringField(rec, "ticketId", label),
    ...(prNumber !== undefined ? { prNumber } : {}),
    status: expectNonEmptyStringField(rec, "status", label),
    reviewSummary: expectNonEmptyStringField(rec, "reviewSummary", label),
    verificationSummary: expectNonEmptyStringField(
      rec,
      "verificationSummary",
      label,
    ),
  };
}

function parseTradeoffItem(
  rec: Record<string, unknown>,
  label: string,
): AuditTradeoffEntry {
  return {
    ticketId: expectNonEmptyStringField(rec, "ticketId", label),
    topic: expectNonEmptyStringField(rec, "topic", label),
    decision: expectNonEmptyStringField(rec, "decision", label),
    rationale: expectNonEmptyStringField(rec, "rationale", label),
  };
}

function pickOptionalStrings<K extends string>(
  rec: Record<string, unknown>,
  keys: readonly K[],
  label: string,
): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const val = optionalNonEmptyStringField(rec, key, label);
    if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

function parseHumanQueueItem(
  rec: Record<string, unknown>,
  label: string,
): HumanQueueItem {
  return {
    itemId: expectNonEmptyStringField(rec, "itemId", label),
    title: expectNonEmptyStringField(rec, "title", label),
    category: expectMappedEnum(
      rec,
      "category",
      HUMAN_QUEUE_CATEGORY_MAP,
      label,
    ),
    reason: expectNonEmptyStringField(rec, "reason", label),
    blockingImpact: expectNonNegativeIntField(rec, "blockingImpact", label),
    blockedTicketIds: expectArrayField(
      rec,
      "blockedTicketIds",
      expectStringItem,
      label,
    ),
    recoveryEntryPoint: expectNonEmptyStringField(
      rec,
      "recoveryEntryPoint",
      label,
    ),
  };
}

function parseSpecAcceptanceField(
  raw: unknown,
): SpecAcceptanceDigestSummary | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const rec = expectRecord(raw, "specAcceptance");
  return {
    integratedBaseSha: expectNonEmptyStringField(
      rec,
      "integratedBaseSha",
      "specAcceptance",
    ),
    passed: expectBooleanField(rec, "passed", "specAcceptance"),
    verifiedCriteriaCount: expectNonNegativeIntField(
      rec,
      "verifiedCriteriaCount",
      "specAcceptance",
    ),
    verifiedAt: expectNonEmptyStringField(rec, "verifiedAt", "specAcceptance"),
  };
}

function parseMappedItem<T>(
  map: ReadonlyMap<string, T>,
): (item: unknown, label: string) => T {
  return (item, label) => {
    const mapped = typeof item === "string" ? map.get(item) : undefined;
    if (mapped === undefined) {
      throw new Error(`Invalid ${label}: "${String(item)}"`);
    }
    return mapped;
  };
}

function parseRoutedPrItem(
  item: unknown,
  label: string,
): { readonly ticketId: string; readonly prNumber: number; readonly headSha: string } {
  const rec = expectRecord(item, label);
  return {
    ticketId: expectNonEmptyStringField(rec, "ticketId", label),
    prNumber: expectPositiveIntField(rec, "prNumber", label),
    headSha: expectNonEmptyStringField(rec, "headSha", label),
  };
}

function parseDegradationField(raw: unknown): DegradedAuditSection | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const rec = expectRecord(raw, "degradation");
  return {
    degraded: expectBooleanField(rec, "degraded", "degradation"),
    transportMode: expectMappedEnum(
      rec,
      "transportMode",
      TRANSPORT_MODE_MAP,
      "degradation",
    ),
    host: expectMappedEnum(rec, "host", DEGRADATION_HOST_MAP, "degradation"),
    effectiveLandingMode: expectMappedEnum(
      rec,
      "effectiveLandingMode",
      LANDING_MODE_MAP,
      "degradation",
    ),
    autoMergeRefused: expectBooleanField(
      rec,
      "autoMergeRefused",
      "degradation",
    ),
    missingCapabilities: expectArrayField(
      rec,
      "missingCapabilities",
      parseMappedItem(CAPABILITY_KEY_MAP),
      "degradation",
    ),
    missingAutoMergePrerequisites: expectArrayField(
      rec,
      "missingAutoMergePrerequisites",
      parseMappedItem(AUTO_MERGE_PREREQ_MAP),
      "degradation",
    ),
    humanQueueRoutingReason: expectNonEmptyStringField(
      rec,
      "humanQueueRoutingReason",
      "degradation",
    ),
    candidatePrsRouted: expectArrayField(
      rec,
      "candidatePrsRouted",
      parseRoutedPrItem,
      "degradation",
    ),
    notes: expectArrayField(rec, "notes", expectStringItem, "degradation"),
    markdown: expectNonEmptyStringField(rec, "markdown", "degradation"),
  };
}

function parseBuildAuditDigestInput(raw: unknown): BuildAuditDigestInput {
  const rec = expectRecord(raw, "auditDigestInput");
  const closedInvestigations =
    rec.closedInvestigations !== undefined
      ? parseRecordArray(
          rec,
          "closedInvestigations",
          parseClosedInvestigationItem,
          "auditDigestInput",
        )
      : undefined;
  const specAcceptance = parseSpecAcceptanceField(rec.specAcceptance);
  const degradation = parseDegradationField(rec.degradation);
  return {
    runId: expectNonEmptyStringField(rec, "runId", "auditDigestInput"),
    specId: expectNonEmptyStringField(rec, "specId", "auditDigestInput"),
    specTitle: expectNonEmptyStringField(rec, "specTitle", "auditDigestInput"),
    generatedAt: expectNonEmptyStringField(
      rec,
      "generatedAt",
      "auditDigestInput",
    ),
    integratedBaseSha: expectNonEmptyStringField(
      rec,
      "integratedBaseSha",
      "auditDigestInput",
    ),
    specStatus: expectMappedEnum(
      rec,
      "specStatus",
      SPEC_STATUS_MAP,
      "auditDigestInput",
    ),
    automatableFrontierExhausted: expectBooleanField(
      rec,
      "automatableFrontierExhausted",
      "auditDigestInput",
    ),
    mergedPrs: parseRecordArray(
      rec,
      "mergedPrs",
      parseMergedPrItem,
      "auditDigestInput",
    ),
    ...(closedInvestigations !== undefined ? { closedInvestigations } : {}),
    verdictSummaries: parseRecordArray(
      rec,
      "verdictSummaries",
      parseVerdictSummaryItem,
      "auditDigestInput",
    ),
    tradeoffs: parseRecordArray(
      rec,
      "tradeoffs",
      parseTradeoffItem,
      "auditDigestInput",
    ),
    residualRisks: parseRecordArray<AuditRiskEntry>(
      rec,
      "residualRisks",
      (entry, label) => ({
        ...pickOptionalStrings(entry, ["ticketId", "mitigation"], label),
        severity: expectMappedEnum(entry, "severity", RISK_SEVERITY_MAP, label),
        summary: expectNonEmptyStringField(entry, "summary", label),
      }),
      "auditDigestInput",
    ),
    evidenceIssues: parseRecordArray<EvidenceInventoryEntry>(
      rec,
      "evidenceIssues",
      (entry, label) => ({
        ...pickOptionalStrings(entry, ["ticketId"], label),
        evidenceRef: expectNonEmptyStringField(entry, "evidenceRef", label),
        status: expectMappedEnum(entry, "status", EVIDENCE_STATUS_MAP, label),
        reason: expectNonEmptyStringField(entry, "reason", label),
      }),
      "auditDigestInput",
    ),
    circuitBreakers: parseRecordArray<CircuitBreakerSummary>(
      rec,
      "circuitBreakers",
      (entry, label) => ({
        scope: expectMappedEnum(entry, "scope", BREAKER_SCOPE_MAP, label),
        code: expectNonEmptyStringField(entry, "code", label),
        reason: expectNonEmptyStringField(entry, "reason", label),
        ...pickOptionalStrings(entry, ["ticketId", "cli"], label),
      }),
      "auditDigestInput",
    ),
    humanQueue: parseRecordArray(
      rec,
      "humanQueue",
      parseHumanQueueItem,
      "auditDigestInput",
    ),
    ...(specAcceptance !== undefined ? { specAcceptance } : {}),
    ...(degradation !== undefined ? { degradation } : {}),
  };
}

function handleAuditDigestBuild(flags: ParsedFlags, io: CliIo): CliResult {
  const inputPath = flags.values.get("--input");
  if (!isNonEmptyString(inputPath)) {
    io.stderr("audit-digest --build requires --input <json>\n");
    return { exitCode: 1, command: "audit-digest" };
  }
  const loaded = readJsonArgFile(inputPath, io);
  if (!loaded.ok) {
    io.stderr(`${loaded.error}\n`);
    return { exitCode: 1, command: "audit-digest" };
  }
  try {
    const input = parseBuildAuditDigestInput(loaded.data);
    const digest = buildAuditDigest(input);
    const stateRoot = resolveStateRootFlag(flags, io);
    if (isNonEmptyString(stateRoot)) {
      const paths = resolveRunStatePaths({ runId: digest.runId, stateRoot });
      writeJsonAtomic(join(paths.runDir, "audit-digest.json"), digest);
    }
    const output = flags.booleans.has("--json")
      ? JSON.stringify(digest, null, 2)
      : formatAuditDigestMarkdown(digest);
    io.stdout(`${output}\n`);
    return { exitCode: 0, command: "audit-digest" };
  } catch (error) {
    io.stderr(
      `Failed to build Audit Digest from "${inputPath}": ${formatUnknownError(error)}\n`,
    );
    return { exitCode: 1, command: "audit-digest" };
  }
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
  if (flags.booleans.has("--build")) {
    return handleAuditDigestBuild(flags, io);
  }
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

interface MergeGateExecuteOutput {
  readonly mode: "execute";
  readonly execution: ExecuteMergeGateResult;
  readonly reconciliation?: ReconcileRemoteMergeResult;
}

function formatMergeGateExecuteOutput(
  result: MergeGateExecuteOutput,
  asJson: boolean,
): string {
  if (asJson) {
    return JSON.stringify(result, null, 2);
  }
  if (result.reconciliation?.status === "merged") {
    return `Merge Gate EXECUTED & MERGED: PR #${result.reconciliation.prNumber} (landedSha=${result.reconciliation.landedSha.slice(0, 12)}, unlockDownstream=true)`;
  }
  if (result.reconciliation !== undefined) {
    return `Merge Gate EXECUTE ${result.execution.status} -> reconcile ${result.reconciliation.status}: ${result.reconciliation.reason}`;
  }
  const detail =
    "reason" in result.execution
      ? result.execution.reason
      : "error" in result.execution
        ? result.execution.error
        : result.execution.status;
  return `Merge Gate EXECUTE ${result.execution.status}: ${detail}`;
}

function loadMergeGateRequest(
  flags: ParsedFlags,
  io: CliIo,
):
  | {
      readonly ok: true;
      readonly stateRoot: string;
      readonly payload: MergeGateCliPayload;
    }
  | { readonly ok: false; readonly error: string } {
  const inputPath = flags.values.get("--input");
  const stateRoot = resolveStateRootFlag(flags, io);
  if (!isNonEmptyString(inputPath) || !isNonEmptyString(stateRoot)) {
    return {
      ok: false,
      error:
        "merge-gate requires --input <json> and --state-root <dir> (or LINEAR_MODE_STATE_DIR)",
    };
  }
  const loaded = readJsonArgFile(inputPath, io);
  if (!loaded.ok) {
    return loaded;
  }
  if (!isMergeGateCliPayload(loaded.data)) {
    return {
      ok: false,
      error: `Invalid merge-gate input payload in "${inputPath}": expected expectedEpoch, candidate, pr, ci, and redLine`,
    };
  }
  return { ok: true, stateRoot, payload: loaded.data };
}

function shouldReconcileAfterExecute(
  execution: ExecuteMergeGateResult,
): boolean {
  return (
    execution.status === "merge_submitted" ||
    execution.status === "queued" ||
    execution.status === "unreconciled_pending_intent"
  );
}

async function runMergeGateExecute(
  flags: ParsedFlags,
  io: CliIo,
  store: CheckpointStore,
  payload: MergeGateCliPayload,
): Promise<CliResult> {
  const repoDir = flags.values.get("--repo-dir") ?? resolveCwd(io);
  const repoId = flags.values.get("--repo-id");
  const remote =
    io.mergeGateRemote !== undefined
      ? io.mergeGateRemote
      : createGhMergeGateRemoteAdapter(repoDir, io.liveCommandRunner, {
          env: resolveEnv(io),
          ...(repoId !== undefined ? { repoId } : {}),
        });
  const execution = await executeMergeGate({
    store,
    expectedEpoch: payload.expectedEpoch,
    prNumber: payload.pr.prNumber,
    candidate: payload.candidate,
    ci: payload.ci,
    redLine: payload.redLine,
    ...(payload.circuitBreakers !== undefined
      ? { circuitBreakers: payload.circuitBreakers }
      : {}),
    remote,
  });
  const reconciliation = shouldReconcileAfterExecute(execution)
    ? await reconcileRemoteMerge({
        runId: payload.candidate.runId,
        ticketId: payload.candidate.ticketId,
        prNumber: payload.pr.prNumber,
        expectedBaseBranch: payload.candidate.expectedBaseBranch,
        expectedHeadSha: payload.candidate.expectedHeadSha,
        remote,
        maxPolls: parseNumberFlag(flags, "--max-polls", 5),
        pollIntervalMs: parseNumberFlag(flags, "--poll-interval-ms", 0),
        intentFence: { store, expectedEpoch: payload.expectedEpoch },
      })
    : undefined;
  const outputPayload: MergeGateExecuteOutput = {
    mode: "execute",
    execution,
    ...(reconciliation !== undefined ? { reconciliation } : {}),
  };
  io.stdout(
    `${formatMergeGateExecuteOutput(outputPayload, flags.booleans.has("--json"))}\n`,
  );
  return {
    exitCode: reconciliation?.status === "merged" ? 0 : 1,
    command: "merge-gate",
  };
}

async function handleMergeGate(
  flags: ParsedFlags,
  io: CliIo,
): Promise<CliResult> {
  const req = loadMergeGateRequest(flags, io);
  if (!req.ok) {
    io.stderr(`${req.error}\n`);
    return { exitCode: 1, command: "merge-gate" };
  }
  try {
    const paths = resolveRunStatePaths({
      runId: req.payload.candidate.runId,
      stateRoot: req.stateRoot,
    });
    const store = createCheckpointStore({ paths });
    if (flags.booleans.has("--execute")) {
      return await runMergeGateExecute(flags, io, store, req.payload);
    }
    const decision = evaluateMergeGate({
      store,
      expectedEpoch: req.payload.expectedEpoch,
      candidate: req.payload.candidate,
      pr: req.payload.pr,
      ci: req.payload.ci,
      redLine: req.payload.redLine,
      ...(req.payload.circuitBreakers !== undefined
        ? { circuitBreakers: req.payload.circuitBreakers }
        : {}),
    });
    io.stdout(
      `${formatMergeGateOutput(decision, flags.booleans.has("--json"))}\n`,
    );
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
  const tier = TIER_LEVEL_MAP.get(raw);
  if (tier !== undefined) {
    return { ok: true, tier };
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
  if (
    !isNonEmptyString(stateRoot) ||
    !isNonEmptyString(runId) ||
    action === undefined
  ) {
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

function parseArtifactPointerItem(
  item: unknown,
  label: string,
): HandoffArtifactPointer {
  const rec = expectRecord(item, label);
  return {
    kind: expectMappedEnum(rec, "kind", ARTIFACT_KIND_MAP, label),
    label: expectNonEmptyStringField(rec, "label", label),
    ref: expectNonEmptyStringField(rec, "ref", label),
  };
}

function parseResumeTargetField(raw: unknown): HandoffResumeTarget {
  const rec = expectRecord(raw, "resumeTarget");
  if (rec.kind === "checkpoint") {
    return {
      kind: "checkpoint",
      checkpointRef: expectNonEmptyStringField(
        rec,
        "checkpointRef",
        "resumeTarget",
      ),
      leaseEpoch: expectPositiveIntField(rec, "leaseEpoch", "resumeTarget"),
    };
  }
  if (rec.kind === "workspace") {
    const branch = optionalNonEmptyStringField(rec, "branch", "resumeTarget");
    const headSha =
      rec.headSha === null
        ? null
        : optionalNonEmptyStringField(rec, "headSha", "resumeTarget");
    return {
      kind: "workspace",
      workspaceRef: expectNonEmptyStringField(
        rec,
        "workspaceRef",
        "resumeTarget",
      ),
      ...(branch !== undefined ? { branch } : {}),
      ...(headSha !== undefined ? { headSha } : {}),
    };
  }
  throw new Error(`Invalid resumeTarget.kind: "${String(rec.kind)}"`);
}

function parseWriterIsolationField(raw: unknown): WriterIsolationEvidence {
  const rec = expectRecord(raw, "writerIsolation");
  const workspaceDir = optionalNonEmptyStringField(
    rec,
    "workspaceDir",
    "writerIsolation",
  );
  return {
    method: expectMappedEnum(
      rec,
      "method",
      WRITER_ISOLATION_MAP,
      "writerIsolation",
    ),
    targetRef: expectNonEmptyStringField(rec, "targetRef", "writerIsolation"),
    isolatedAt: expectNonEmptyStringField(rec, "isolatedAt", "writerIsolation"),
    ...(workspaceDir !== undefined ? { workspaceDir } : {}),
  };
}

function synthesizeSoftHandoffFromRecord(
  rec: Record<string, unknown>,
): HandoffPackage {
  const ticketId = optionalNonEmptyStringField(rec, "ticketId", "handoff");
  const createdAt = optionalNonEmptyStringField(rec, "createdAt", "handoff");
  return createSoftHandoff({
    runId: expectNonEmptyStringField(rec, "runId", "handoff"),
    role: expectMappedEnum(rec, "role", ROLE_NAME_MAP, "handoff"),
    ...(ticketId !== undefined ? { ticketId } : {}),
    fromTier: expectMappedEnum(rec, "fromTier", TIER_LEVEL_MAP, "handoff"),
    toTier: expectMappedEnum(rec, "toTier", TIER_LEVEL_MAP, "handoff"),
    reason: expectNonEmptyStringField(rec, "reason", "handoff"),
    progressSummary: expectNonEmptyStringField(
      rec,
      "progressSummary",
      "handoff",
    ),
    nextSteps: expectArrayField(rec, "nextSteps", expectStringItem, "handoff"),
    artifactPointers: expectArrayField(
      rec,
      "artifactPointers",
      parseArtifactPointerItem,
      "handoff",
    ),
    resumeTarget: parseResumeTargetField(rec.resumeTarget),
    ...(createdAt !== undefined ? { createdAt } : {}),
  });
}

function parseOptionalHardHandoffFields(rec: Record<string, unknown>): {
  readonly fromTier?: ModelTierLevel;
  readonly toTier?: ModelTierLevel;
  readonly nextSteps?: readonly string[];
  readonly artifactPointers?: readonly HandoffArtifactPointer[];
} {
  const fromTier =
    rec.fromTier !== undefined
      ? expectMappedEnum(rec, "fromTier", TIER_LEVEL_MAP, "handoff")
      : undefined;
  const toTier =
    rec.toTier !== undefined
      ? expectMappedEnum(rec, "toTier", TIER_LEVEL_MAP, "handoff")
      : undefined;
  const nextSteps =
    rec.nextSteps !== undefined
      ? expectArrayField(rec, "nextSteps", expectStringItem, "handoff")
      : undefined;
  const artifactPointers =
    rec.artifactPointers !== undefined
      ? expectArrayField(
          rec,
          "artifactPointers",
          parseArtifactPointerItem,
          "handoff",
        )
      : undefined;
  return {
    ...(fromTier !== undefined ? { fromTier } : {}),
    ...(toTier !== undefined ? { toTier } : {}),
    ...(nextSteps !== undefined ? { nextSteps } : {}),
    ...(artifactPointers !== undefined ? { artifactPointers } : {}),
  };
}

function synthesizeHardHandoffFromRecord(
  rec: Record<string, unknown>,
  flags: ParsedFlags,
  io: CliIo,
): HandoffPackage {
  const stateRoot = resolveStateRootFlag(flags, io);
  const workspaceDir =
    flags.values.get("--workspace-dir") ??
    optionalNonEmptyStringField(rec, "workspaceDir", "handoff");
  if (!isNonEmptyString(stateRoot) || !isNonEmptyString(workspaceDir)) {
    throw new Error(
      "hard_takeover handoff requires --state-root <dir> (or LINEAR_MODE_STATE_DIR) and --workspace-dir <dir> (or payload.workspaceDir)",
    );
  }
  const runId = expectNonEmptyStringField(rec, "runId", "handoff");
  const paths = resolveRunStatePaths({ runId, stateRoot });
  const store = createCheckpointStore({ paths });
  const optional = parseOptionalHardHandoffFields(rec);
  return synthesizeHardTakeoverHandoff({
    store,
    runId,
    role: expectMappedEnum(rec, "role", ROLE_NAME_MAP, "handoff"),
    ticketId: optionalNonEmptyStringField(rec, "ticketId", "handoff"),
    workspaceDir,
    baseRef: optionalNonEmptyStringField(rec, "baseRef", "handoff"),
    fromTier: optional.fromTier,
    toTier: optional.toTier,
    reason: expectNonEmptyStringField(rec, "reason", "handoff"),
    progressSummary: optionalNonEmptyStringField(
      rec,
      "progressSummary",
      "handoff",
    ),
    nextSteps: optional.nextSteps,
    artifactPointers: optional.artifactPointers,
    writerIsolation: parseWriterIsolationField(rec.writerIsolation),
    runGit: io.runGit,
    createdAt: optionalNonEmptyStringField(rec, "createdAt", "handoff"),
  });
}

function handleHealthSynthesizeHandoff(
  raw: unknown,
  inputPath: string,
  flags: ParsedFlags,
  io: CliIo,
): CliResult {
  try {
    const rec = expectRecord(raw, "handoff");
    const mode = rec.mode !== undefined ? rec.mode : "hard_takeover";
    if (mode !== "soft" && mode !== "hard_takeover") {
      throw new Error(
        `Invalid handoff.mode "${String(mode)}": expected "soft" or "hard_takeover"`,
      );
    }
    const handoff =
      mode === "soft"
        ? synthesizeSoftHandoffFromRecord(rec)
        : synthesizeHardHandoffFromRecord(rec, flags, io);
    io.stdout(`${JSON.stringify(handoff, null, 2)}\n`);
    return { exitCode: 0, command: "health" };
  } catch (error) {
    io.stderr(
      `Failed to synthesize Handoff from "${inputPath}": ${formatUnknownError(error)}\n`,
    );
    return { exitCode: 1, command: "health" };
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
  if (flags.booleans.has("--synthesize-handoff")) {
    return handleHealthSynthesizeHandoff(loaded.data, inputPath, flags, io);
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
