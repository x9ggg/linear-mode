import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSpawnLiveRunner } from "../src/adapters/live-cli.ts";
import {
  type AuditDigest,
  buildAuditDigest,
  deliverAuditDigestAndNotify,
  type DeliverAuditDigestResult,
  type HerdrNotificationPayload,
} from "../src/audit/digest.ts";
import {
  buildDefaultConfigFromClis,
  DEFAULT_RED_LINE_POLICY,
} from "../src/config/setup.ts";
import type { LinearModeConfig } from "../src/domain/types.ts";
import {
  executeMergeGate,
  inspectGitWorktreeDirty,
  type MergeGateRemoteAdapter,
  type PullRequestSnapshot,
  reconcileRemoteMerge,
  runSafePostMergeCleanup,
} from "../src/gate/merge-gate.ts";
import { type ChangesetFile, evaluateRedLines } from "../src/gate/redline.ts";
import {
  formatRedactedPrComment,
  isNonEmptyString,
  openReviewRound,
  recordSeatVerdict,
} from "../src/ledger/ledger.ts";
import {
  redactSensitiveText,
  redactStructuredObject,
} from "../src/ledger/redaction.ts";
import {
  buildStartupGatePrompt,
  freezeRunSnapshot,
  type FrozenRunSnapshot,
} from "../src/preflight/gate.ts";
import {
  createEnvCredentialProbe,
  createFsWorktreeParentProbe,
  createGitPreflightRepoProbe,
  type PreflightReport,
  runPreflight,
} from "../src/preflight/probe.ts";
import {
  applyRatchetToRepo,
  createRetroOutputs,
  formatRetroContextMarkdown,
  isRatchetApplicableToRun,
  loadRetroContext,
  type RetroOutputBundle,
  saveAuditDigest,
} from "../src/retro/retro.ts";
import {
  type CheckpointStore,
  createCheckpointStore,
  initCheckpoint,
  isPlainRecord,
} from "../src/state/checkpoint.ts";
import {
  ensureRunStateDirs,
  resolveRunStatePaths,
  type RunStatePaths,
} from "../src/state/paths.ts";

export interface SmokeCommandResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type SmokeCommandRunner = (
  command: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs?: number;
  },
) => SmokeCommandResult;

export interface RunSmokeOptions {
  readonly outputDir?: string;
  readonly runner?: SmokeCommandRunner;
  readonly cliRunner?: SmokeCommandRunner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly liveNotify?: boolean;
  readonly requireLiveHerdr?: boolean;
  readonly keepTempDir?: boolean;
}

export interface SmokeStageCheck {
  readonly stage: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface HerdrLiveTabExercise {
  readonly executed: boolean;
  readonly tabId?: string;
  readonly paneId?: string;
  readonly matchedHeadSha: boolean;
  readonly tabClosed: boolean;
  readonly detail: string;
}

export interface SmokeCliCommandResult {
  readonly subcommand: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface SmokeCliExerciseSummary {
  readonly executed: boolean;
  readonly allPassed: boolean;
  readonly results: readonly SmokeCliCommandResult[];
}

export interface SmokeVerificationReport {
  readonly ok: boolean;
  readonly runId: string;
  readonly specId: string;
  readonly requireLiveHerdr: boolean;
  readonly herdrProbe: {
    readonly available: boolean;
    readonly version?: string;
    readonly statusSummary: string;
    readonly notificationSent: boolean;
    readonly liveTabExercise?: HerdrLiveTabExercise;
  };
  readonly patmatProbe: {
    readonly available: boolean;
    readonly whoSummary: string;
  };
  readonly cliExercise?: SmokeCliExerciseSummary;
  readonly baseSha: string;
  readonly candidateHeadSha: string;
  readonly landedSha: string;
  readonly stages: readonly SmokeStageCheck[];
  readonly auditDigestPath?: string;
  readonly writtenFiles: readonly string[];
}

interface HerdrPatmatProbeSummary {
  readonly herdrAvailable: boolean;
  readonly herdrVersion?: string;
  readonly herdrStatus: string;
  readonly patmatAvailable: boolean;
  readonly patmatWho: string;
}

const SMOKE_SCRIPT_PATH = fileURLToPath(import.meta.url);
const LINEAR_MODE_BIN_PATH = resolve(
  dirname(SMOKE_SCRIPT_PATH),
  "..",
  "bin",
  "linear-mode.ts",
);

export function createExecSmokeRunner(): SmokeCommandRunner {
  const liveRunner = createSpawnLiveRunner(10_000);
  return (command, args, options = {}) => {
    const res = liveRunner(command, args, options);
    return {
      ok: res.ok,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  };
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeRepoFile(
  repoDir: string,
  relPath: string,
  content: string,
): void {
  const fullPath = join(repoDir, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function createControlledSmokeRepo(baseTempDir: string): {
  readonly originDir: string;
  readonly workDir: string;
  readonly baseSha: string;
} {
  const originDir = join(baseTempDir, "origin.git");
  const workDir = join(baseTempDir, "work");
  mkdirSync(originDir, { recursive: true });
  runGit(originDir, ["init", "--bare", "-b", "main"]);
  runGit(baseTempDir, ["clone", originDir, workDir]);
  runGit(workDir, ["config", "user.name", "Linear Mode Smoke"]);
  runGit(workDir, ["config", "user.email", "smoke@linear-mode.local"]);

  writeRepoFile(
    workDir,
    "GLOSSARY.md",
    "# Linear Mode Smoke Glossary\n\n**Ratchet**: Future-runs-only rule update.\n",
  );
  writeRepoFile(
    workDir,
    "docs/adr/0001-herdr-patmat-first-class-transport.md",
    "---\nstatus: accepted\n---\n\n# Herdr + patmat Transport\n\nFirst-class bus.\n",
  );
  writeRepoFile(
    workDir,
    "docs/adr/0002-per-ticket-pr-and-local-merge-gate.md",
    "---\nstatus: accepted\n---\n\n# Per-Ticket PRs with SHA-Bound Merge Gate\n\nOriginal ADR-0002 policy.\n",
  );
  runGit(workDir, ["add", "."]);
  runGit(workDir, ["commit", "-m", "chore: seed controlled smoke repository"]);
  runGit(workDir, ["push", "-u", "origin", "main"]);
  const baseSha = runGit(workDir, ["rev-parse", "HEAD"]);
  return { originDir, workDir, baseSha };
}

function readNestedRecord(
  parent: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  if (parent === undefined) {
    return undefined;
  }
  const value = parent[key];
  return isPlainRecord(value) ? value : undefined;
}

function readFirstKey(
  records: readonly (Record<string, unknown> | undefined)[],
  key: string,
): string | undefined {
  for (const record of records) {
    if (record !== undefined && isNonEmptyString(record[key])) {
      return record[key].trim();
    }
  }
  return undefined;
}

export function parseHerdrTabCreateIds(stdout: string): {
  readonly tabId?: string;
  readonly paneId?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    return {};
  }
  const root = isPlainRecord(parsed) ? parsed : undefined;
  const result = readNestedRecord(root, "result");
  const tab = readNestedRecord(result, "tab") ?? readNestedRecord(root, "tab");
  const rootPane = readNestedRecord(result, "root_pane");
  const pane =
    readNestedRecord(result, "pane") ?? readNestedRecord(root, "pane");
  const tabId = readFirstKey([tab, result, root], "tab_id");
  const paneId = readFirstKey([rootPane, pane, result, root], "pane_id");
  return {
    ...(tabId !== undefined ? { tabId } : {}),
    ...(paneId !== undefined ? { paneId } : {}),
  };
}

function summarizeRunnerError(result: SmokeCommandResult): string {
  const detail = redactSensitiveText(result.stderr || result.stdout).trim();
  return detail !== "" ? detail : "unknown error";
}

function executeHerdrPaneRoundTrip(
  runner: SmokeCommandRunner,
  tabId: string,
  paneId: string,
  expectedSha: string,
): { readonly matchedHeadSha: boolean; readonly detail: string } {
  const runRes = runner("herdr", ["pane", "run", paneId, "git rev-parse HEAD"]);
  if (!runRes.ok) {
    return {
      matchedHeadSha: false,
      detail: `herdr pane run failed on ${paneId}: ${summarizeRunnerError(runRes)}`,
    };
  }
  runner("herdr", [
    "pane",
    "wait-output",
    paneId,
    "--match",
    expectedSha,
    "--timeout",
    "5000",
  ]);
  const readRes = runner("herdr", ["pane", "read", paneId, "--lines", "20"]);
  const matchedHeadSha = readRes.ok && readRes.stdout.includes(expectedSha);
  const detail = matchedHeadSha
    ? `tab=${tabId}, pane=${paneId}, matchedHeadSha=${expectedSha.slice(0, 12)}`
    : `herdr pane read on ${paneId} did not include expected HEAD SHA ${expectedSha.slice(0, 12)}`;
  return { matchedHeadSha, detail };
}

function closeHerdrTabSafe(
  runner: SmokeCommandRunner,
  tabId: string | undefined,
): boolean {
  return tabId !== undefined ? runner("herdr", ["tab", "close", tabId]).ok : false;
}

function runLiveHerdrTabExercise(
  runner: SmokeCommandRunner,
  workDir: string,
  expectedSha: string,
): HerdrLiveTabExercise {
  const created = runner("herdr", [
    "tab",
    "create",
    "--cwd",
    workDir,
    "--label",
    "linear-mode-smoke",
    "--no-focus",
  ]);
  const { tabId, paneId } = parseHerdrTabCreateIds(created.stdout);
  let matchedHeadSha = false;
  let detail = "";
  let tabClosed = false;

  try {
    if (created.ok && tabId !== undefined && paneId !== undefined) {
      const roundTrip = executeHerdrPaneRoundTrip(
        runner,
        tabId,
        paneId,
        expectedSha,
      );
      matchedHeadSha = roundTrip.matchedHeadSha;
      detail = roundTrip.detail;
    } else {
      detail = `herdr tab create failed or missing tab/pane id: ${summarizeRunnerError(created)}`;
    }
  } finally {
    tabClosed = closeHerdrTabSafe(runner, tabId);
  }

  return {
    executed: true,
    ...(tabId !== undefined ? { tabId } : {}),
    ...(paneId !== undefined ? { paneId } : {}),
    matchedHeadSha,
    tabClosed,
    detail: `${detail}, tabClosed=${String(tabClosed)}`,
  };
}

function formatProbeText(result: SmokeCommandResult): string {
  const text = (result.ok ? result.stdout : result.stderr).trim();
  return redactSensitiveText(text !== "" ? text : "unavailable");
}

function probeHerdrAndPatmat(
  runner: SmokeCommandRunner,
): HerdrPatmatProbeSummary {
  const ver = runner("herdr", ["--version"]);
  const status = runner("herdr", ["status"]);
  const patmatWho = runner("patmat", ["who", "--json"]);
  return {
    herdrAvailable: ver.ok,
    ...(ver.ok ? { herdrVersion: ver.stdout.trim() } : {}),
    herdrStatus: formatProbeText(status),
    patmatAvailable: patmatWho.ok,
    patmatWho: formatProbeText(patmatWho),
  };
}

function runLocalSquashMerge(
  workDir: string,
  headBranch: string,
  matchHeadCommit: string,
): string {
  runGit(workDir, ["checkout", "main"]);
  runGit(workDir, ["fetch", "origin", headBranch]);
  runGit(workDir, ["merge", "--squash", `origin/${headBranch}`]);
  runGit(workDir, [
    "commit",
    "-m",
    `feat(smoke): land PR #1 (${matchHeadCommit.slice(0, 12)})`,
  ]);
  runGit(workDir, ["push", "origin", "main"]);
  return runGit(workDir, ["rev-parse", "HEAD"]);
}

function buildSmokePrSnapshot(
  params: {
    readonly headBranch: string;
    readonly headSha: string;
    readonly baseSha: string;
  },
  prState: PullRequestSnapshot["state"],
): PullRequestSnapshot {
  return {
    prNumber: 1,
    headBranch: params.headBranch,
    headSha: params.headSha,
    baseBranch: "main",
    baseRefOid: params.baseSha,
    state: prState,
    mergeable: true,
    checks: [{ name: "smoke-tests", conclusion: "success", trustedSource: true }],
  };
}

function buildSmokeMergeStatus(
  prNumber: number,
  headSha: string,
  prState: PullRequestSnapshot["state"],
  mergeCommitSha: string | undefined,
) {
  if (prNumber !== 1) {
    return undefined;
  }
  return {
    prNumber: 1,
    state: prState,
    baseBranch: "main",
    headSha,
    ...(mergeCommitSha !== undefined ? { mergeCommitSha } : {}),
  };
}

function createGitBackedMergeRemote(params: {
  readonly workDir: string;
  readonly headBranch: string;
  readonly headSha: string;
  readonly baseSha: string;
}): MergeGateRemoteAdapter {
  let prState: PullRequestSnapshot["state"] = "OPEN";
  let mergeCommitSha: string | undefined;

  return {
    getPullRequest: (prNumber) =>
      prNumber === 1 ? buildSmokePrSnapshot(params, prState) : undefined,
    mergePullRequest: (command) => {
      if (command.prNumber !== 1 || command.matchHeadCommit !== params.headSha) {
        return { ok: false, error: "PR number or head SHA mismatch" };
      }
      mergeCommitSha = runLocalSquashMerge(
        params.workDir,
        params.headBranch,
        command.matchHeadCommit,
      );
      prState = "MERGED";
      return { ok: true, state: "MERGED", mergeCommitSha };
    },
    getMergeStatus: (prNumber) =>
      buildSmokeMergeStatus(prNumber, params.headSha, prState, mergeCommitSha),
  };
}

async function runPreflightStage(
  workDir: string,
  worktreeParentDir: string,
  baseSha: string,
): Promise<{
  readonly config: LinearModeConfig;
  readonly preflightReport: PreflightReport;
  readonly check: SmokeStageCheck;
}> {
  const config = buildDefaultConfigFromClis([
    {
      cli: "codex",
      path: "/usr/bin/codex",
      vendor: "openai",
      defaultModel: "gpt-5.4",
    },
    {
      cli: "claude",
      path: "/usr/bin/claude",
      vendor: "anthropic",
      defaultModel: "claude-opus-4-6",
    },
  ]);
  const preflightReport = await runPreflight({
    repoId: "local/linear-mode-smoke",
    baseBranch: "main",
    config,
    worktreeParentDir,
    timeouts: { ackTimeoutMs: 2000, replyTimeoutMs: 4000 },
    repoProbe: createGitPreflightRepoProbe(workDir),
    branchProtectionProbe: {
      getBranchProtection: () => ({
        requiredApprovals: 0,
        allowSquashMerge: true,
      }),
    },
    credentialProbe: createEnvCredentialProbe({
      GH_TOKEN: "ghp_smoketesttoken1234567890",
    }),
    skillProbe: {
      check: (skillName) => ({ found: true, version: `smoke-${skillName}` }),
    },
    worktreeParentProbe: createFsWorktreeParentProbe([worktreeParentDir]),
    cliTransport: {
      spawnProbe: (req) => ({
        ok: true,
        handle: {
          probeId: req.probeId,
          agentId: `ag-${req.probeId}`,
          paneId: `w1:p-${req.probeId}`,
          fullName: req.probeId,
        },
      }),
      sendProbePing: () => {},
      waitForAck: () => ({ state: "working", timedOut: false, acked: true }),
      waitForReply: (handle) => ({
        state: "done",
        timedOut: false,
        reply: `PONG:${handle.probeId}`,
      }),
      cleanupProbe: () => {},
    },
  });
  const ok =
    preflightReport.status === "ready" &&
    preflightReport.remoteWritesExecuted === 0 &&
    preflightReport.trustScopeExpanded === false &&
    preflightReport.baseSha === baseSha;
  return {
    config,
    preflightReport,
    check: {
      stage: "preflight",
      ok,
      detail: `status=${preflightReport.status}, baseSha=${preflightReport.baseSha ?? "none"}, remoteWrites=${preflightReport.remoteWritesExecuted}`,
    },
  };
}

function runStartupGateStage(
  specId: string,
  config: LinearModeConfig,
  preflightReport: PreflightReport,
): {
  readonly snapshot: FrozenRunSnapshot;
  readonly check: SmokeStageCheck;
} {
  const gateRequest = {
    repoId: "local/linear-mode-smoke",
    baseBranch: "main",
    specId,
    specContent: "# Spec 1 Smoke\n\n- AC-1: Deliver vertical slice greeting module.\n",
    globalConfig: config,
    preflight: preflightReport,
    budgets: {
      runWallClockMs: 600_000,
      ticketWallClockMs: 120_000,
      maxSubagentSpawns: 12,
      maxFixRounds: 3,
    },
    authorizedWrites: [
      "create_issue",
      "push_branch",
      "create_pr",
      "comment_pr",
      "merge_pr",
    ] as const,
  };
  const prompt = buildStartupGatePrompt(gateRequest);
  const frozen = freezeRunSnapshot({
    ...gateRequest,
    frozenAt: "2026-12-04T15:00:00.000Z",
    approval: { specApproved: true },
  });
  if (!frozen.ok) {
    throw new Error(`Startup Gate failed: ${frozen.message}`);
  }
  return {
    snapshot: frozen.snapshot,
    check: {
      stage: "startup_gate",
      ok: prompt.specApprovalImpliesWriteAuth === false,
      detail: `snapshotHash=${frozen.snapshot.snapshotHash.slice(0, 12)}, mode=${frozen.snapshot.executionMode}`,
    },
  };
}

function runImplementationStage(params: {
  readonly runId: string;
  readonly stateRoot: string;
  readonly workDir: string;
  readonly worktreeParentDir: string;
  readonly baseSha: string;
  readonly snapshot: FrozenRunSnapshot;
}): {
  readonly paths: RunStatePaths;
  readonly store: CheckpointStore;
  readonly ticketBranch: string;
  readonly ticketWorktree: string;
  readonly candidateHeadSha: string;
  readonly changeset: readonly ChangesetFile[];
  readonly check: SmokeStageCheck;
} {
  const paths = resolveRunStatePaths({
    runId: params.runId,
    stateRoot: params.stateRoot,
    worktreePaths: [params.workDir, params.worktreeParentDir],
  });
  ensureRunStateDirs(paths);
  const store = createCheckpointStore({
    paths,
    now: () => "2026-12-04T15:05:00.000Z",
  });
  initCheckpoint(store, { holderId: "smoke-coordinator", tier: "primary" });

  const ticketBranch = "feat/t1-smoke";
  const ticketWorktree = join(params.worktreeParentDir, "t1-smoke");
  runGit(params.workDir, [
    "worktree",
    "add",
    "-b",
    ticketBranch,
    ticketWorktree,
    "main",
  ]);
  writeRepoFile(
    ticketWorktree,
    "src/greeting.ts",
    'export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n',
  );
  runGit(ticketWorktree, ["add", "src/greeting.ts"]);
  runGit(ticketWorktree, ["commit", "-m", "feat: add greeting module"]);
  runGit(ticketWorktree, ["push", "-u", "origin", ticketBranch]);
  const candidateHeadSha = runGit(ticketWorktree, ["rev-parse", "HEAD"]);

  const changeset: readonly ChangesetFile[] = [
    { path: "src/greeting.ts", status: "added" },
  ];
  const preSideEffectRedLine = evaluateRedLines({
    checkpoint: "pre_external_side_effect",
    policy: params.snapshot.effectiveRedLine,
    changeset,
  });
  return {
    paths,
    store,
    ticketBranch,
    ticketWorktree,
    candidateHeadSha,
    changeset,
    check: {
      stage: "implementation",
      ok: preSideEffectRedLine.allowed && candidateHeadSha !== params.baseSha,
      detail: `branch=${ticketBranch}, headSha=${candidateHeadSha.slice(0, 12)}, redLineAllowed=${String(preSideEffectRedLine.allowed)}`,
    },
  };
}

function verifyCandidateCleanCheckout(params: {
  readonly workDir: string;
  readonly worktreeParentDir: string;
  readonly candidateHeadSha: string;
  readonly evidenceDir: string;
}): { readonly verifiedSha: string; readonly evidenceFile: string } {
  const verifierCheckout = join(params.worktreeParentDir, "verifier-clean-t1");
  runGit(params.workDir, [
    "worktree",
    "add",
    "--detach",
    verifierCheckout,
    params.candidateHeadSha,
  ]);
  const verifiedSha = runGit(verifierCheckout, ["rev-parse", "HEAD"]);
  const verifiedSource = readFileSync(
    join(verifierCheckout, "src/greeting.ts"),
    "utf8",
  );
  const evidenceFile = join(params.evidenceDir, "t1-verifier-round1.log");
  writeFileSync(
    evidenceFile,
    `checkoutSha=${verifiedSha}\nverifiedGreeting=${verifiedSource.includes("export function greet")}\n`,
    "utf8",
  );
  runGit(params.workDir, ["worktree", "remove", "--force", verifierCheckout]);
  return { verifiedSha, evidenceFile };
}

function summarizeVerifierRound(
  acceptedAll: boolean,
  v1: ReturnType<typeof recordSeatVerdict>,
): { readonly passed: boolean; readonly statusLabel: string; readonly comment: string } {
  if (!v1.accepted) {
    return { passed: false, statusLabel: "rejected", comment: "" };
  }
  return {
    passed: acceptedAll && v1.round.status === "passed",
    statusLabel: v1.round.status,
    comment: formatRedactedPrComment(v1.round),
  };
}

function recordSmokeSeatVerdicts(params: {
  readonly store: CheckpointStore;
  readonly runId: string;
  readonly candidateHeadSha: string;
  readonly verifiedSha: string;
  readonly evidenceFile: string;
}): { readonly passed: boolean; readonly statusLabel: string; readonly comment: string } {
  const r1 = recordSeatVerdict({
    store: params.store,
    expectedEpoch: 1,
    verdict: {
      runId: params.runId,
      ticketId: "T-1",
      round: 1,
      headSha: params.candidateHeadSha,
      seatId: "reviewer-1",
      role: "Reviewer",
      verdict: "PASS",
      summary: "Spec contract and TypeScript boundaries verified cleanly.",
      defects: [],
    },
  });
  const r2 = recordSeatVerdict({
    store: params.store,
    expectedEpoch: 1,
    verdict: {
      runId: params.runId,
      ticketId: "T-1",
      round: 1,
      headSha: params.candidateHeadSha,
      seatId: "reviewer-2",
      role: "Reviewer",
      verdict: "PASS",
      summary: "No ub-mode code smells or security issues detected.",
      defects: [],
    },
  });
  const v1 = recordSeatVerdict({
    store: params.store,
    expectedEpoch: 1,
    verdict: {
      runId: params.runId,
      ticketId: "T-1",
      round: 1,
      headSha: params.candidateHeadSha,
      seatId: "verifier-1",
      role: "Verifier",
      verdict: "PASS",
      summary: "Clean detached checkout matched candidate SHA and passed assertion.",
      defects: [],
      evidence: {
        checkoutSha: params.verifiedSha,
        cleanCheckout: true,
        commands: [
          {
            command: "git rev-parse HEAD && verify src/greeting.ts",
            exitCode: 0,
            artifactRefs: [params.evidenceFile],
          },
        ],
      },
    },
  });
  return summarizeVerifierRound(
    [r1.accepted, r2.accepted, v1.accepted].every(Boolean),
    v1,
  );
}

function runReviewVerificationStage(params: {
  readonly runId: string;
  readonly store: CheckpointStore;
  readonly paths: RunStatePaths;
  readonly workDir: string;
  readonly worktreeParentDir: string;
  readonly candidateHeadSha: string;
  readonly snapshotHash: string;
}): { readonly evidenceFile: string; readonly check: SmokeStageCheck } {
  const openedRound = openReviewRound({
    store: params.store,
    expectedEpoch: 1,
    runId: params.runId,
    ticketId: "T-1",
    round: 1,
    headSha: params.candidateHeadSha,
    requiredSeats: [
      { seatId: "reviewer-1", role: "Reviewer", cli: "codex", model: "gpt-5.4" },
      {
        seatId: "reviewer-2",
        role: "Reviewer",
        cli: "claude",
        model: "claude-opus-4-6",
      },
      { seatId: "verifier-1", role: "Verifier", cli: "codex", model: "gpt-5.4" },
    ],
    policyVersion: params.snapshotHash,
  });
  if (!openedRound.opened) {
    throw new Error(`Failed to open review round: ${openedRound.reason}`);
  }
  const { verifiedSha, evidenceFile } = verifyCandidateCleanCheckout({
    workDir: params.workDir,
    worktreeParentDir: params.worktreeParentDir,
    candidateHeadSha: params.candidateHeadSha,
    evidenceDir: params.paths.evidenceDir,
  });
  const recorded = recordSmokeSeatVerdicts({
    store: params.store,
    runId: params.runId,
    candidateHeadSha: params.candidateHeadSha,
    verifiedSha,
    evidenceFile,
  });
  return {
    evidenceFile,
    check: {
      stage: "review_verification_ledger",
      ok:
        recorded.passed &&
        recorded.comment.includes("Review & Verification Mirror"),
      detail: `roundStatus=${recorded.statusLabel}, seats=3/3 PASS`,
    },
  };
}

async function runMergeGateCleanupStage(params: {
  readonly runId: string;
  readonly store: CheckpointStore;
  readonly paths: RunStatePaths;
  readonly workDir: string;
  readonly ticketBranch: string;
  readonly ticketWorktree: string;
  readonly candidateHeadSha: string;
  readonly baseSha: string;
  readonly evidenceFile: string;
  readonly changeset: readonly ChangesetFile[];
  readonly snapshot: FrozenRunSnapshot;
}): Promise<{ readonly landedSha: string; readonly check: SmokeStageCheck }> {
  const mergeRemote = createGitBackedMergeRemote({
    workDir: params.workDir,
    headBranch: params.ticketBranch,
    headSha: params.candidateHeadSha,
    baseSha: params.baseSha,
  });
  const mergeResult = await executeMergeGate({
    store: params.store,
    expectedEpoch: 1,
    prNumber: 1,
    candidate: {
      runId: params.runId,
      ticketId: "T-1",
      round: 1,
      expectedHeadSha: params.candidateHeadSha,
      expectedBaseBranch: "main",
      expectedBaseRefOid: params.baseSha,
    },
    ci: { mode: "required_checks", requiredChecks: ["smoke-tests"] },
    redLine: {
      policy: params.snapshot.effectiveRedLine,
      changeset: params.changeset,
    },
    remote: mergeRemote,
  });
  const reconciliation = await reconcileRemoteMerge({
    runId: params.runId,
    ticketId: "T-1",
    prNumber: 1,
    expectedBaseBranch: "main",
    remote: mergeRemote,
    maxPolls: 3,
  });
  if (reconciliation.status !== "merged") {
    throw new Error(`Reconciliation failed: ${reconciliation.reason}`);
  }
  const landedSha = reconciliation.landedSha;
  const cleanup = await runSafePostMergeCleanup({
    runId: params.runId,
    reconciliation,
    paths: params.paths,
    evidenceArtifactPaths: [params.evidenceFile],
    branchName: params.ticketBranch,
    worktreePath: params.ticketWorktree,
    registeredWorktrees: [
      { runId: params.runId, worktreePath: params.ticketWorktree, ticketId: "T-1" },
    ],
    executor: {
      deleteRemoteBranch: (branch) => {
        runGit(params.workDir, ["push", "origin", "--delete", branch]);
        return { ok: true };
      },
      inspectWorktreeDirty: (wtPath) => inspectGitWorktreeDirty(wtPath),
      removeWorktree: (wtPath) => {
        runGit(params.workDir, ["worktree", "remove", wtPath]);
        return { ok: true };
      },
    },
  });
  const ok =
    mergeResult.status === "merge_submitted" &&
    reconciliation.unlockDownstream &&
    cleanup.ok &&
    cleanup.ledgerIntact &&
    cleanup.evidenceIntact;
  return {
    landedSha,
    check: {
      stage: "merge_gate_reconcile_cleanup",
      ok,
      detail: `landedSha=${landedSha.slice(0, 12)}, worktree=${cleanup.worktreeStatus}, ledgerIntact=${String(cleanup.ledgerIntact)}`,
    },
  };
}

async function runAuditDigestNotifyStage(params: {
  readonly runId: string;
  readonly specId: string;
  readonly landedSha: string;
  readonly paths: RunStatePaths;
  readonly liveNotify: boolean;
  readonly herdrAvailable: boolean;
  readonly runner: SmokeCommandRunner;
}): Promise<{
  readonly digest: AuditDigest;
  readonly delivered: DeliverAuditDigestResult;
  readonly notificationSent: boolean;
  readonly check: SmokeStageCheck;
}> {
  const digest = buildAuditDigest({
    runId: params.runId,
    specId: params.specId,
    specTitle: "Linear Mode v1 Controlled Smoke Spec",
    generatedAt: "2026-12-04T15:10:00.000Z",
    integratedBaseSha: params.landedSha,
    specStatus: "closed_accepted",
    automatableFrontierExhausted: true,
    mergedPrs: [
      {
        ticketId: "T-1",
        title: "Add greeting module",
        prNumber: 1,
        landedSha: params.landedSha,
        reviewVerdict: "PASS",
        verificationVerdict: "PASS",
      },
    ],
    verdictSummaries: [
      {
        ticketId: "T-1",
        prNumber: 1,
        status: "merged",
        reviewSummary: "2/2 heterogeneous blind reviewers PASS",
        verificationSummary: "Clean checkout SHA verification PASS",
      },
    ],
    tradeoffs: [
      {
        ticketId: "T-1",
        topic: "Greeting format",
        decision: "Keep pure single-argument formatter",
        rationale: "Minimal vertical slice matching Spec AC-1",
      },
    ],
    residualRisks: [
      {
        ticketId: "T-1",
        severity: "low",
        summary: "Empty name string returns trailing comma",
        mitigation: "Follow-up via /linear-retro Code Correction Ticket",
      },
    ],
    evidenceIssues: [],
    circuitBreakers: [],
    humanQueue: [],
    specAcceptance: {
      integratedBaseSha: params.landedSha,
      passed: true,
      verifiedCriteriaCount: 1,
      verifiedAt: "2026-12-04T15:09:00.000Z",
    },
  });
  const savedDigestPath = saveAuditDigest(params.paths, digest);
  let notificationSent = false;
  const delivered = await deliverAuditDigestAndNotify({
    digest,
    notifier: {
      show: (payload: HerdrNotificationPayload) => {
        if (params.liveNotify && params.herdrAvailable) {
          const notifyRes = params.runner("herdr", [
            "notification",
            "show",
            payload.title,
            "--body",
            payload.body,
            "--sound",
            payload.sound,
          ]);
          notificationSent = notifyRes.ok;
        }
      },
    },
  });
  return {
    digest,
    delivered,
    notificationSent,
    check: {
      stage: "audit_digest_notify",
      ok: delivered.notified && existsSync(savedDigestPath),
      detail: `specClosed=${String(digest.specClosed)}, herdrNotificationSent=${String(notificationSent)}`,
    },
  };
}

function runSingleCliSmokeCheck(
  cliRunner: SmokeCommandRunner,
  subcommand: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  verifyJson: (parsed: Record<string, unknown>) => boolean,
): SmokeCliCommandResult {
  const res = cliRunner(process.execPath, [LINEAR_MODE_BIN_PATH, ...args], {
    env,
    timeoutMs: 10_000,
  });
  if (!res.ok) {
    return {
      subcommand,
      ok: false,
      detail: `exit=${res.exitCode}: ${summarizeRunnerError(res)}`,
    };
  }
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    const matched = isPlainRecord(parsed) && verifyJson(parsed);
    return {
      subcommand,
      ok: matched,
      detail: matched ? "verified JSON output" : "JSON assertion failed",
    };
  } catch {
    return {
      subcommand,
      ok: false,
      detail: "stdout was not valid JSON",
    };
  }
}

function runRealCliSubcommandsStage(params: {
  readonly cliRunner: SmokeCommandRunner;
  readonly baseTempDir: string;
  readonly stateRoot: string;
  readonly runId: string;
  readonly specId: string;
  readonly baseSha: string;
  readonly candidateHeadSha: string;
  readonly ticketBranch: string;
  readonly changeset: readonly ChangesetFile[];
}): {
  readonly cliExercise: SmokeCliExerciseSummary;
  readonly check: SmokeStageCheck;
} {
  const healthFile = join(params.baseTempDir, "cli-health-input.json");
  writeFileSync(
    healthFile,
    JSON.stringify({
      cli: "codex",
      state: "working",
      paneOutput: "Smoke health check OK",
      elapsedSinceLastProgressMs: 500,
      turnTimeoutMs: 60000,
    }),
    "utf8",
  );
  const mergeGateFile = join(params.baseTempDir, "cli-merge-gate-input.json");
  writeFileSync(
    mergeGateFile,
    JSON.stringify({
      expectedEpoch: 1,
      candidate: {
        runId: params.runId,
        ticketId: "T-1",
        round: 1,
        expectedHeadSha: params.candidateHeadSha,
        expectedBaseBranch: "main",
        expectedBaseRefOid: params.baseSha,
      },
      pr: {
        prNumber: 1,
        headBranch: params.ticketBranch,
        headSha: params.candidateHeadSha,
        baseBranch: "main",
        baseRefOid: params.baseSha,
        state: "OPEN",
        mergeable: true,
        checks: [
          { name: "smoke-tests", conclusion: "success", trustedSource: true },
        ],
      },
      ci: { mode: "required_checks", requiredChecks: ["smoke-tests"] },
      redLine: {
        policy: DEFAULT_RED_LINE_POLICY,
        changeset: params.changeset,
      },
    }),
    "utf8",
  );
  const cliEnv: Readonly<Record<string, string | undefined>> = {
    ...process.env,
    LINEAR_MODE_STATE_DIR: params.stateRoot,
  };
  const results: readonly SmokeCliCommandResult[] = [
    runSingleCliSmokeCheck(
      params.cliRunner,
      "checkpoint inspect",
      ["checkpoint", "--run-id", params.runId, "--action", "inspect", "--json"],
      cliEnv,
      (doc) => doc.leaseEpoch === 1,
    ),
    runSingleCliSmokeCheck(
      params.cliRunner,
      "health",
      ["health", "--input", healthFile, "--json"],
      cliEnv,
      (doc) => doc.status === "healthy",
    ),
    runSingleCliSmokeCheck(
      params.cliRunner,
      "merge-gate",
      ["merge-gate", "--input", mergeGateFile, "--json"],
      cliEnv,
      (doc) => doc.allowed === true,
    ),
    runSingleCliSmokeCheck(
      params.cliRunner,
      "audit-digest",
      ["audit-digest", "--run-id", params.runId, "--json"],
      cliEnv,
      (doc) => doc.runId === params.runId,
    ),
    runSingleCliSmokeCheck(
      params.cliRunner,
      "retro",
      ["retro", "--spec-id", params.specId, "--json"],
      cliEnv,
      (doc) => doc.specId === params.specId,
    ),
  ];
  const passedCount = results.filter((entry) => entry.ok).length;
  const allPassed = passedCount === results.length;
  return {
    cliExercise: { executed: true, allPassed, results },
    check: {
      stage: "cli_subcommands",
      ok: allPassed,
      detail: `passed=${passedCount}/${results.length} (${results.map((r) => `${r.subcommand}:${r.ok ? "ok" : "fail"}`).join(", ")})`,
    },
  };
}

function isLiveTabExerciseReady(
  inHerdrEnv: boolean,
  liveTabExercise: HerdrLiveTabExercise | undefined,
): boolean {
  return (
    inHerdrEnv &&
    liveTabExercise !== undefined &&
    liveTabExercise.matchedHeadSha &&
    liveTabExercise.tabClosed
  );
}

function evaluateLiveHerdrStage(params: {
  readonly requireLiveHerdr: boolean;
  readonly inHerdrEnv: boolean;
  readonly liveNotify: boolean;
  readonly cliProbes: HerdrPatmatProbeSummary;
  readonly liveTabExercise: HerdrLiveTabExercise | undefined;
  readonly notificationSent: boolean;
}): SmokeStageCheck {
  if (!params.requireLiveHerdr) {
    return {
      stage: "herdr_patmat_live",
      ok: true,
      detail: `offline/mock mode (requireLiveHerdr=false); herdrAvailable=${String(params.cliProbes.herdrAvailable)}, patmatAvailable=${String(params.cliProbes.patmatAvailable)}`,
    };
  }
  const tabOk = isLiveTabExerciseReady(
    params.inHerdrEnv,
    params.liveTabExercise,
  );
  const notifyOk = !params.liveNotify || params.notificationSent;
  const liveOk =
    params.cliProbes.herdrAvailable &&
    params.cliProbes.patmatAvailable &&
    tabOk &&
    notifyOk;
  const tabDetail =
    params.liveTabExercise?.detail ?? "skipped (requires HERDR_ENV=1)";
  return {
    stage: "herdr_patmat_live",
    ok: liveOk,
    detail: `herdrAvailable=${String(params.cliProbes.herdrAvailable)}, patmatAvailable=${String(params.cliProbes.patmatAvailable)}, herdrEnv=${String(params.inHerdrEnv)}, tabExercise=${tabDetail}, notificationSent=${String(params.notificationSent)}`,
  };
}

function buildSmokeRetroOutputs(
  runId: string,
  specId: string,
  landedSha: string,
): RetroOutputBundle {
  const retroOutputs = createRetroOutputs({
    runId,
    specId,
    createdAt: "2026-12-04T16:00:00.000Z",
    codeCorrectionInputs: [
      {
        ticketKey: "retro-fix-greeting-empty-name",
        action: "fix",
        title: "Trim and validate empty name in greet()",
        parentTicketId: "T-1",
        parentPrNumber: 1,
        landedSha,
        incidentSummary: "Spot check found greet('') yields 'Hello, !' in PR #1",
        acceptanceCriteria: ["Reject or default empty name cleanly"],
      },
    ],
    ratchetInputs: [
      {
        ratchetId: "ratchet-smoke-boundary-check",
        target: "adr",
        title: "Require Empty-Input Boundary Verification in Merge Gate",
        adrSlug: "require-empty-input-boundary-verification",
        ruleChange:
          "Every vertical-slice PR must document at least one empty/malformed boundary check in Verification evidence.",
        linkedIncident: `${runId} / T-1 / PR #1 (${landedSha.slice(0, 12)})`,
        scope: "All future Linear Mode runs",
        conflictReview:
          "Checked ADR-0002; supersedes Merge Gate verification baseline explicitly",
        rollbackCondition:
          "Revert if superseded by automated contract fuzzing in v2",
        supersedesAdr: "0002-per-ticket-pr-and-local-merge-gate.md",
      },
    ],
  });
  if (!retroOutputs.ok) {
    throw new Error(
      `Retro outputs failed: ${JSON.stringify(retroOutputs.errors)}`,
    );
  }
  return retroOutputs.output;
}

function resolveAppliedAdrName(
  applied: ReturnType<typeof applyRatchetToRepo>,
): string {
  if (!applied.ok) {
    return "failed";
  }
  return applied.newAdrFilename ?? "none";
}

function verifyAppliedAdrRatchet(
  workDir: string,
  ratchet: RetroOutputBundle["governanceRatchets"][number],
  snapshot: FrozenRunSnapshot,
): SmokeStageCheck {
  const applied = applyRatchetToRepo({ repoDir: workDir, ratchet });
  const oldAdrText = readFileSync(
    join(workDir, "docs/adr/0002-per-ticket-pr-and-local-merge-gate.md"),
    "utf8",
  );
  const isolatedInFlight = !isRatchetApplicableToRun(ratchet, snapshot);
  const appliedFuture = isRatchetApplicableToRun(ratchet, {
    frozenAt: "2026-12-04T16:05:00.000Z",
  });
  const newAdrFilename = resolveAppliedAdrName(applied);
  const expectedAdr = "0003-require-empty-input-boundary-verification.md";
  const allChecksPassed = [
    applied.ok,
    applied.ok ? applied.changed : false,
    newAdrFilename === expectedAdr,
    oldAdrText.includes("status: superseded"),
    oldAdrText.includes(`superseded_by: ${expectedAdr}`),
    isolatedInFlight,
    appliedFuture,
  ].every(Boolean);
  return {
    stage: "linear_retro_ratchet",
    ok: allChecksPassed,
    detail: `codeTickets=1, ratchets=1, newAdr=${newAdrFilename}, inFlightIsolated=${String(isolatedInFlight)}, futureApplied=${String(appliedFuture)}`,
  };
}

function runRetroRatchetStage(params: {
  readonly runId: string;
  readonly specId: string;
  readonly stateRoot: string;
  readonly workDir: string;
  readonly landedSha: string;
  readonly snapshot: FrozenRunSnapshot;
}): {
  readonly retroMarkdown: string;
  readonly retroOutputs: RetroOutputBundle;
  readonly check: SmokeStageCheck;
} {
  const retroLoaded = loadRetroContext({
    stateRoot: params.stateRoot,
    specId: params.specId,
  });
  if (!retroLoaded.ok) {
    throw new Error(`Retro load failed: ${retroLoaded.message}`);
  }
  const retroOutputs = buildSmokeRetroOutputs(
    params.runId,
    params.specId,
    params.landedSha,
  );
  const ratchet = retroOutputs.governanceRatchets[0];
  if (ratchet === undefined) {
    throw new Error("Expected governance ratchet draft in retro outputs");
  }
  return {
    retroMarkdown: formatRetroContextMarkdown(retroLoaded.context),
    retroOutputs,
    check: verifyAppliedAdrRatchet(params.workDir, ratchet, params.snapshot),
  };
}

function formatLiveTabLine(
  exercise: HerdrLiveTabExercise | undefined,
): string {
  if (exercise === undefined) {
    return "Live Herdr tab/pane exercise skipped (requireLiveHerdr=false or HERDR_ENV !== 1)";
  }
  const paneRef = exercise.paneId ?? "n/a";
  const tabRef = exercise.tabId ?? "n/a";
  return `herdr tab create -> herdr pane run (${paneRef}) "git rev-parse HEAD" -> herdr pane read (matchedHeadSha=${String(exercise.matchedHeadSha)}) -> herdr tab close (${tabRef}, closed=${String(exercise.tabClosed)})`;
}

function formatCliExerciseLine(
  cliExercise: SmokeCliExerciseSummary | undefined,
): string {
  if (cliExercise === undefined) {
    return "Real `node bin/linear-mode.ts` subcommands not executed.";
  }
  const parts = cliExercise.results.map(
    (entry) => `\`${entry.subcommand}\` (${entry.ok ? "PASS" : "FAIL"})`,
  );
  return `Real \`node bin/linear-mode.ts\` CLI subcommands with \`LINEAR_MODE_STATE_DIR\`: ${parts.join(", ")}.`;
}

function formatYesNo(flag: boolean): string {
  return flag ? "yes" : "no";
}

function formatReportHeaderLines(report: SmokeVerificationReport): readonly string[] {
  const versionSuffix =
    report.herdrProbe.version !== undefined
      ? ` (${report.herdrProbe.version})`
      : "";
  return [
    `# Linear Mode E2E Smoke Report (${report.runId})`,
    "",
    `- Overall Status: **${report.ok ? "PASS" : "FAIL"}**`,
    `- Require Live Herdr: ${formatYesNo(report.requireLiveHerdr)}`,
    `- Spec ID: \`${report.specId}\``,
    `- Base SHA: \`${report.baseSha}\``,
    `- Candidate HEAD SHA: \`${report.candidateHeadSha}\``,
    `- Landed Main SHA: \`${report.landedSha}\``,
    `- Herdr CLI Available: ${formatYesNo(report.herdrProbe.available)}${versionSuffix}`,
    `- Herdr Notification Sent: ${formatYesNo(report.herdrProbe.notificationSent)}`,
    `- patmat CLI Available: ${formatYesNo(report.patmatProbe.available)}`,
  ];
}

export function formatSmokeReportMarkdown(
  report: SmokeVerificationReport,
): string {
  const stageLines = report.stages.map(
    (entry) =>
      `- [${entry.ok ? "PASS" : "FAIL"}] \`${entry.stage}\`: ${entry.detail}`,
  );
  return redactSensitiveText(
    [
      ...formatReportHeaderLines(report),
      "",
      "## Stage Verification",
      "",
      ...stageLines,
      "",
      "## Real Live Actions Executed",
      "",
      "- Real Git repository operations: bare origin init, clone, feature worktree branch/commit/push, detached clean-checkout verification, squash merge to `main`, remote branch deletion, and post-merge worktree cleanup.",
      `- ${formatCliExerciseLine(report.cliExercise)}`,
      `- Real Herdr & \`patmat\` CLI probes: \`herdr --version\`, \`herdr status\`, \`patmat who --json\` (herdrAvailable=${String(report.herdrProbe.available)}, patmatAvailable=${String(report.patmatProbe.available)}).`,
      `- Live Herdr tab/pane round-trip: ${formatLiveTabLine(report.herdrProbe.liveTabExercise)}.`,
      `- Real Herdr notification: \`herdr notification show\` (sent=${String(report.herdrProbe.notificationSent)}).`,
      "",
      "## Controlled Local Executors (Zero LLM Quota Spend / Zero Remote GitHub Writes)",
      "",
      "- Preflight CLI connectivity probe (`cliTransport`) and branch protection probe ran via local deterministic stubs (zero LLM quota spend).",
      "- Blind Review and clean-checkout Verification seat verdicts were produced locally against the real detached Git checkout SHA (zero LLM quota spend).",
      "- PR snapshot and squash-merge remote adapter (`createGitBackedMergeRemote`) executed against the local bare `origin.git` repository (zero remote GitHub writes).",
      "",
    ].join("\n"),
  );
}

function writeSmokeOutputArtifacts(
  outputDir: string,
  report: SmokeVerificationReport,
  artifacts: {
    readonly digest: AuditDigest;
    readonly deliveredMarkdown: string;
    readonly retroMarkdown: string;
    readonly retroOutputs: RetroOutputBundle;
  },
): SmokeVerificationReport {
  const outDir = resolve(outputDir);
  mkdirSync(outDir, { recursive: true });
  const writtenFiles: string[] = [];
  const filesToWrite: readonly (readonly [string, string])[] = [
    ["audit-digest.json", `${JSON.stringify(artifacts.digest, null, 2)}\n`],
    ["audit-digest.md", `${artifacts.deliveredMarkdown}\n`],
    ["retro-context.md", `${artifacts.retroMarkdown}\n`],
    [
      "retro-outputs.json",
      `${JSON.stringify(artifacts.retroOutputs, null, 2)}\n`,
    ],
    ["smoke-report.md", formatSmokeReportMarkdown(report)],
  ];
  for (const [name, content] of filesToWrite) {
    const dest = join(outDir, name);
    writeFileSync(dest, redactSensitiveText(content), "utf8");
    writtenFiles.push(dest);
  }
  const reportJsonDest = join(outDir, "smoke-report.json");
  writtenFiles.push(reportJsonDest);
  const finalReport: SmokeVerificationReport = redactStructuredObject({
    ...report,
    writtenFiles,
  });
  writeFileSync(
    reportJsonDest,
    `${JSON.stringify(finalReport, null, 2)}\n`,
    "utf8",
  );
  return finalReport;
}

function buildSmokeReport(params: {
  readonly runId: string;
  readonly specId: string;
  readonly requireLiveHerdr: boolean;
  readonly cliProbes: HerdrPatmatProbeSummary;
  readonly notificationSent: boolean;
  readonly liveTabExercise: HerdrLiveTabExercise | undefined;
  readonly cliExercise: SmokeCliExerciseSummary;
  readonly baseSha: string;
  readonly candidateHeadSha: string;
  readonly landedSha: string;
  readonly stages: readonly SmokeStageCheck[];
  readonly outputDir: string | undefined;
}): SmokeVerificationReport {
  return redactStructuredObject({
    ok: params.stages.every((entry) => entry.ok),
    runId: params.runId,
    specId: params.specId,
    requireLiveHerdr: params.requireLiveHerdr,
    herdrProbe: {
      available: params.cliProbes.herdrAvailable,
      ...(params.cliProbes.herdrVersion !== undefined
        ? { version: params.cliProbes.herdrVersion }
        : {}),
      statusSummary: params.cliProbes.herdrStatus,
      notificationSent: params.notificationSent,
      ...(params.liveTabExercise !== undefined
        ? { liveTabExercise: params.liveTabExercise }
        : {}),
    },
    patmatProbe: {
      available: params.cliProbes.patmatAvailable,
      whoSummary: params.cliProbes.patmatWho,
    },
    cliExercise: params.cliExercise,
    baseSha: params.baseSha,
    candidateHeadSha: params.candidateHeadSha,
    landedSha: params.landedSha,
    stages: params.stages,
    ...(params.outputDir !== undefined
      ? { auditDigestPath: join(resolve(params.outputDir), "audit-digest.json") }
      : {}),
    writtenFiles: [],
  });
}

function resolveSmokeRuntimeConfig(options: RunSmokeOptions) {
  const env = options.env ?? process.env;
  return {
    runner: options.runner ?? createExecSmokeRunner(),
    cliRunner: options.cliRunner ?? createExecSmokeRunner(),
    liveNotify: options.liveNotify !== false,
    requireLiveHerdr: options.requireLiveHerdr ?? options.runner === undefined,
    inHerdrEnv: env.HERDR_ENV === "1",
    keepTempDir: options.keepTempDir === true,
  };
}

function maybeRunLiveTabExercise(
  cfg: ReturnType<typeof resolveSmokeRuntimeConfig>,
  herdrAvailable: boolean,
  workDir: string,
  baseSha: string,
): HerdrLiveTabExercise | undefined {
  if (!cfg.requireLiveHerdr || !cfg.inHerdrEnv || !herdrAvailable) {
    return undefined;
  }
  return runLiveHerdrTabExercise(cfg.runner, workDir, baseSha);
}

export async function runSmokeVerification(
  options: RunSmokeOptions = {},
): Promise<SmokeVerificationReport> {
  const cfg = resolveSmokeRuntimeConfig(options);
  const runId = "smoke-run-1";
  const specId = "spec-1-smoke";
  const baseTempDir = mkdtempSync(join(tmpdir(), "linear-mode-smoke-"));

  try {
    const cliProbes = probeHerdrAndPatmat(cfg.runner);
    const { workDir, baseSha } = createControlledSmokeRepo(baseTempDir);
    const liveTabExercise = maybeRunLiveTabExercise(
      cfg,
      cliProbes.herdrAvailable,
      workDir,
      baseSha,
    );
    const worktreeParentDir = join(baseTempDir, "trusted-worktrees");
    const stateRoot = join(baseTempDir, "external-state");
    mkdirSync(worktreeParentDir, { recursive: true });
    mkdirSync(stateRoot, { recursive: true });

    const preflight = await runPreflightStage(workDir, worktreeParentDir, baseSha);
    const startupGate = runStartupGateStage(
      specId,
      preflight.config,
      preflight.preflightReport,
    );
    const impl = runImplementationStage({
      runId,
      stateRoot,
      workDir,
      worktreeParentDir,
      baseSha,
      snapshot: startupGate.snapshot,
    });
    const review = runReviewVerificationStage({
      runId,
      store: impl.store,
      paths: impl.paths,
      workDir,
      worktreeParentDir,
      candidateHeadSha: impl.candidateHeadSha,
      snapshotHash: startupGate.snapshot.snapshotHash,
    });
    const merge = await runMergeGateCleanupStage({
      runId,
      store: impl.store,
      paths: impl.paths,
      workDir,
      ticketBranch: impl.ticketBranch,
      ticketWorktree: impl.ticketWorktree,
      candidateHeadSha: impl.candidateHeadSha,
      baseSha,
      evidenceFile: review.evidenceFile,
      changeset: impl.changeset,
      snapshot: startupGate.snapshot,
    });
    const audit = await runAuditDigestNotifyStage({
      runId,
      specId,
      landedSha: merge.landedSha,
      paths: impl.paths,
      liveNotify: cfg.liveNotify,
      herdrAvailable: cliProbes.herdrAvailable,
      runner: cfg.runner,
    });
    const cliStage = runRealCliSubcommandsStage({
      cliRunner: cfg.cliRunner,
      baseTempDir,
      stateRoot,
      runId,
      specId,
      baseSha,
      candidateHeadSha: impl.candidateHeadSha,
      ticketBranch: impl.ticketBranch,
      changeset: impl.changeset,
    });
    const liveHerdrCheck = evaluateLiveHerdrStage({
      requireLiveHerdr: cfg.requireLiveHerdr,
      inHerdrEnv: cfg.inHerdrEnv,
      liveNotify: cfg.liveNotify,
      cliProbes,
      liveTabExercise,
      notificationSent: audit.notificationSent,
    });
    const retro = runRetroRatchetStage({
      runId,
      specId,
      stateRoot,
      workDir,
      landedSha: merge.landedSha,
      snapshot: startupGate.snapshot,
    });

    const stages: readonly SmokeStageCheck[] = [
      preflight.check,
      startupGate.check,
      impl.check,
      review.check,
      merge.check,
      audit.check,
      cliStage.check,
      liveHerdrCheck,
      retro.check,
    ];
    const report = buildSmokeReport({
      runId,
      specId,
      requireLiveHerdr: cfg.requireLiveHerdr,
      cliProbes,
      notificationSent: audit.notificationSent,
      liveTabExercise,
      cliExercise: cliStage.cliExercise,
      baseSha,
      candidateHeadSha: impl.candidateHeadSha,
      landedSha: merge.landedSha,
      stages,
      outputDir: options.outputDir,
    });

    if (options.outputDir !== undefined) {
      return writeSmokeOutputArtifacts(options.outputDir, report, {
        digest: audit.digest,
        deliveredMarkdown: audit.delivered.markdown,
        retroMarkdown: retro.retroMarkdown,
        retroOutputs: retro.retroOutputs,
      });
    }
    return report;
  } finally {
    if (!cfg.keepTempDir) {
      rmSync(baseTempDir, { recursive: true, force: true });
    }
  }
}

export function parseSmokeArgs(argv: readonly string[]): RunSmokeOptions {
  let outputDir: string | undefined;
  let liveNotify = true;
  let requireLiveHerdr = true;
  let keepTempDir = false;
  for (let idx = 0; idx < argv.length; idx++) {
    const arg = argv[idx];
    const next = argv[idx + 1];
    if (arg === "--output-dir" && next !== undefined) {
      outputDir = next;
      idx += 1;
    } else if (arg === "--no-live-notify") {
      liveNotify = false;
    } else if (arg === "--allow-offline") {
      requireLiveHerdr = false;
    } else if (arg === "--keep-temp") {
      keepTempDir = true;
    } else if (arg === "--require-live-herdr") {
      requireLiveHerdr = true;
    }
  }
  return {
    ...(outputDir !== undefined ? { outputDir } : {}),
    liveNotify,
    requireLiveHerdr,
    keepTempDir,
  };
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === SMOKE_SCRIPT_PATH
) {
  const smokeOpts = parseSmokeArgs(process.argv.slice(2));
  const report = await runSmokeVerification(smokeOpts);
  process.stdout.write(`${formatSmokeReportMarkdown(report)}\n`);
  process.exitCode = report.ok ? 0 : 1;
}
