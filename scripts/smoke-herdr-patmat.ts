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
import {
  buildAuditDigest,
  deliverAuditDigestAndNotify,
  type HerdrNotificationPayload,
} from "../src/audit/digest.ts";
import { buildDefaultConfigFromClis } from "../src/config/setup.ts";
import {
  executeMergeGate,
  inspectGitWorktreeDirty,
  type MergeGateRemoteAdapter,
  type PullRequestSnapshot,
  reconcileRemoteMerge,
  runSafePostMergeCleanup,
} from "../src/gate/merge-gate.ts";
import { evaluateRedLines } from "../src/gate/redline.ts";
import {
  formatRedactedPrComment,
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
} from "../src/preflight/gate.ts";
import {
  createEnvCredentialProbe,
  createFsWorktreeParentProbe,
  createGitPreflightRepoProbe,
  runPreflight,
} from "../src/preflight/probe.ts";
import {
  applyRatchetToRepo,
  createRetroOutputs,
  formatRetroContextMarkdown,
  isRatchetApplicableToRun,
  loadRetroContext,
  saveAuditDigest,
} from "../src/retro/retro.ts";
import {
  createCheckpointStore,
  initCheckpoint,
} from "../src/state/checkpoint.ts";
import {
  ensureRunStateDirs,
  resolveRunStatePaths,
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
  readonly baseSha: string;
  readonly candidateHeadSha: string;
  readonly landedSha: string;
  readonly stages: readonly SmokeStageCheck[];
  readonly auditDigestPath?: string;
  readonly writtenFiles: readonly string[];
}

export function createExecSmokeRunner(): SmokeCommandRunner {
  return (command, args, options = {}) => {
    try {
      const stdout = execFileSync(command, [...args], {
        cwd: options.cwd,
        env: options.env as NodeJS.ProcessEnv | undefined,
        encoding: "utf8",
        timeout: options.timeoutMs ?? 10000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { ok: true, exitCode: 0, stdout, stderr: "" };
    } catch (error) {
      const err = error as {
        status?: number;
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      return {
        ok: false,
        exitCode: typeof err.status === "number" ? err.status : 1,
        stdout: typeof err.stdout === "string" ? err.stdout : "",
        stderr:
          typeof err.stderr === "string" && err.stderr !== ""
            ? err.stderr
            : (err.message ?? String(error)),
      };
    }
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickNonEmptyString(...candidates: readonly unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim() !== "") {
      return candidate.trim();
    }
  }
  return undefined;
}

function parseHerdrTabCreateIds(stdout: string): {
  readonly tabId?: string;
  readonly paneId?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    return {};
  }
  const root = asRecord(parsed);
  const result = asRecord(root?.result);
  const tab = asRecord(result?.tab) ?? asRecord(root?.tab);
  const rootPane = asRecord(result?.root_pane);
  const pane = asRecord(result?.pane) ?? asRecord(root?.pane);
  const tabId = pickNonEmptyString(
    tab?.tab_id,
    result?.tab_id,
    root?.tab_id,
  );
  const paneId = pickNonEmptyString(
    rootPane?.pane_id,
    pane?.pane_id,
    result?.pane_id,
    root?.pane_id,
  );
  return {
    ...(tabId !== undefined ? { tabId } : {}),
    ...(paneId !== undefined ? { paneId } : {}),
  };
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
  let tabClosed = false;
  let detail = "";

  try {
    if (!created.ok || tabId === undefined || paneId === undefined) {
      detail = `herdr tab create failed or missing tab/pane id: ${redactSensitiveText(created.stderr || created.stdout).trim() || "unknown error"}`;
    } else {
      const runRes = runner("herdr", ["pane", "run", paneId, "git rev-parse HEAD"]);
      if (!runRes.ok) {
        detail = `herdr pane run failed on ${paneId}: ${redactSensitiveText(runRes.stderr).trim() || "error"}`;
      } else {
        // Bounded wait hint so live shell output finishes before reading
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
        matchedHeadSha = readRes.ok && readRes.stdout.includes(expectedSha);
        detail = matchedHeadSha
          ? `tab=${tabId}, pane=${paneId}, matchedHeadSha=${expectedSha.slice(0, 12)}`
          : `herdr pane read on ${paneId} did not include expected HEAD SHA ${expectedSha.slice(0, 12)}`;
      }
    }
  } finally {
    if (tabId !== undefined) {
      const closeRes = runner("herdr", ["tab", "close", tabId]);
      tabClosed = closeRes.ok;
    }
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

function probeHerdrAndPatmat(runner: SmokeCommandRunner): {
  readonly herdrAvailable: boolean;
  readonly herdrVersion?: string;
  readonly herdrStatus: string;
  readonly patmatAvailable: boolean;
  readonly patmatWho: string;
} {
  const ver = runner("herdr", ["--version"]);
  const status = runner("herdr", ["status"]);
  const patmatWho = runner("patmat", ["who", "--json"]);
  return {
    herdrAvailable: ver.ok,
    ...(ver.ok ? { herdrVersion: ver.stdout.trim() } : {}),
    herdrStatus: redactSensitiveText(
      (status.ok ? status.stdout : status.stderr).trim() || "unavailable",
    ),
    patmatAvailable: patmatWho.ok,
    patmatWho: redactSensitiveText(
      (patmatWho.ok ? patmatWho.stdout : patmatWho.stderr).trim() || "unavailable",
    ),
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
    getPullRequest(prNumber) {
      if (prNumber !== 1) return undefined;
      return {
        prNumber: 1,
        headBranch: params.headBranch,
        headSha: params.headSha,
        baseBranch: "main",
        baseRefOid: params.baseSha,
        state: prState,
        mergeable: true,
        checks: [
          { name: "smoke-tests", conclusion: "success", trustedSource: true },
        ],
      };
    },
    mergePullRequest(command) {
      if (command.prNumber !== 1) {
        return { ok: false, error: "PR not found" };
      }
      if (command.matchHeadCommit !== params.headSha) {
        return { ok: false, error: "Head SHA mismatch" };
      }
      runGit(params.workDir, ["checkout", "main"]);
      runGit(params.workDir, ["fetch", "origin", params.headBranch]);
      runGit(params.workDir, ["merge", "--squash", `origin/${params.headBranch}`]);
      runGit(params.workDir, [
        "commit",
        "-m",
        `feat(smoke): land PR #1 (${command.matchHeadCommit.slice(0, 12)})`,
      ]);
      runGit(params.workDir, ["push", "origin", "main"]);
      mergeCommitSha = runGit(params.workDir, ["rev-parse", "HEAD"]);
      prState = "MERGED";
      return { ok: true, state: "MERGED", mergeCommitSha };
    },
    getMergeStatus(prNumber) {
      if (prNumber !== 1) return undefined;
      return {
        prNumber: 1,
        state: prState,
        baseBranch: "main",
        headSha: params.headSha,
        ...(mergeCommitSha !== undefined ? { mergeCommitSha } : {}),
      };
    },
  };
}

function formatSmokeReportMarkdown(report: SmokeVerificationReport): string {
  const stageLines = report.stages.map(
    (s) => `- [${s.ok ? "PASS" : "FAIL"}] \`${s.stage}\`: ${s.detail}`,
  );
  const liveTabSummary = report.herdrProbe.liveTabExercise
    ? `herdr tab create -> herdr pane run (${report.herdrProbe.liveTabExercise.paneId ?? "n/a"}) "git rev-parse HEAD" -> herdr pane read (matchedHeadSha=${String(report.herdrProbe.liveTabExercise.matchedHeadSha)}) -> herdr tab close (${report.herdrProbe.liveTabExercise.tabId ?? "n/a"}, closed=${String(report.herdrProbe.liveTabExercise.tabClosed)})`
    : "Live Herdr tab/pane exercise skipped (requireLiveHerdr=false or HERDR_ENV !== 1)";
  return redactSensitiveText(
    [
      `# Linear Mode E2E Smoke Report (${report.runId})`,
      "",
      `- Overall Status: **${report.ok ? "PASS" : "FAIL"}**`,
      `- Require Live Herdr: ${report.requireLiveHerdr ? "yes" : "no"}`,
      `- Spec ID: \`${report.specId}\``,
      `- Base SHA: \`${report.baseSha}\``,
      `- Candidate HEAD SHA: \`${report.candidateHeadSha}\``,
      `- Landed Main SHA: \`${report.landedSha}\``,
      `- Herdr CLI Available: ${report.herdrProbe.available ? "yes" : "no"}${report.herdrProbe.version ? ` (${report.herdrProbe.version})` : ""}`,
      `- Herdr Notification Sent: ${report.herdrProbe.notificationSent ? "yes" : "no"}`,
      `- patmat CLI Available: ${report.patmatProbe.available ? "yes" : "no"}`,
      "",
      "## Stage Verification",
      "",
      ...stageLines,
      "",
      "## Real Live Actions Executed",
      "",
      "- Real Git repository operations: bare origin init, clone, feature worktree branch/commit/push, detached clean-checkout verification, squash merge to `main`, remote branch deletion, and post-merge worktree cleanup.",
      `- Real Herdr & \`patmat\` CLI probes: \`herdr --version\`, \`herdr status\`, \`patmat who --json\` (herdrAvailable=${String(report.herdrProbe.available)}, patmatAvailable=${String(report.patmatProbe.available)}).`,
      `- Live Herdr tab/pane round-trip: ${liveTabSummary}.`,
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

export async function runSmokeVerification(
  options: RunSmokeOptions = {},
): Promise<SmokeVerificationReport> {
  const runner = options.runner ?? createExecSmokeRunner();
  const env = options.env ?? process.env;
  const liveNotify = options.liveNotify !== false;
  const requireLiveHerdr = options.requireLiveHerdr ?? options.runner === undefined;
  const inHerdrEnv = env.HERDR_ENV === "1";
  const runId = "smoke-run-1";
  const specId = "spec-1-smoke";
  const baseTempDir = mkdtempSync(join(tmpdir(), "linear-mode-smoke-"));
  const stages: SmokeStageCheck[] = [];
  const writtenFiles: string[] = [];

  try {
    const cliProbes = probeHerdrAndPatmat(runner);
    const { workDir, baseSha } = createControlledSmokeRepo(baseTempDir);
    const liveTabExercise =
      requireLiveHerdr && inHerdrEnv && cliProbes.herdrAvailable
        ? runLiveHerdrTabExercise(runner, workDir, baseSha)
        : undefined;
    const worktreeParentDir = join(baseTempDir, "trusted-worktrees");
    const stateRoot = join(baseTempDir, "external-state");
    mkdirSync(worktreeParentDir, { recursive: true });
    mkdirSync(stateRoot, { recursive: true });

    // 1. Setup + Preflight
    const config = buildDefaultConfigFromClis([
      { cli: "codex", path: "/usr/bin/codex", vendor: "openai", defaultModel: "gpt-5.4" },
      { cli: "claude", path: "/usr/bin/claude", vendor: "anthropic", defaultModel: "claude-opus-4-6" },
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
    const preflightOk =
      preflightReport.status === "ready" &&
      preflightReport.remoteWritesExecuted === 0 &&
      preflightReport.trustScopeExpanded === false &&
      preflightReport.baseSha === baseSha;
    stages.push({
      stage: "preflight",
      ok: preflightOk,
      detail: `status=${preflightReport.status}, baseSha=${preflightReport.baseSha ?? "none"}, remoteWrites=${preflightReport.remoteWritesExecuted}`,
    });

    // 2. Unique Startup Gate & Frozen Snapshot
    const specContent = "# Spec 1 Smoke\n\n- AC-1: Deliver vertical slice greeting module.\n";
    const gateRequest = {
      repoId: "local/linear-mode-smoke",
      baseBranch: "main",
      specId,
      specContent,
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
    stages.push({
      stage: "startup_gate",
      ok: prompt.specApprovalImpliesWriteAuth === false && frozen.ok,
      detail: `snapshotHash=${frozen.snapshot.snapshotHash.slice(0, 12)}, mode=${frozen.snapshot.executionMode}`,
    });

    // 3. External Checkpoint & Isolated Worktree Implementation
    const paths = resolveRunStatePaths({
      runId,
      stateRoot,
      worktreePaths: [workDir, worktreeParentDir],
    });
    ensureRunStateDirs(paths);
    const store = createCheckpointStore({
      paths,
      now: () => "2026-12-04T15:05:00.000Z",
    });
    initCheckpoint(store, { holderId: "smoke-coordinator", tier: "primary" });

    const ticketBranch = "feat/t1-smoke";
    const ticketWorktree = join(worktreeParentDir, "t1-smoke");
    runGit(workDir, ["worktree", "add", "-b", ticketBranch, ticketWorktree, "main"]);
    writeRepoFile(
      ticketWorktree,
      "src/greeting.ts",
      'export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n',
    );
    runGit(ticketWorktree, ["add", "src/greeting.ts"]);
    runGit(ticketWorktree, ["commit", "-m", "feat: add greeting module"]);
    runGit(ticketWorktree, ["push", "-u", "origin", ticketBranch]);
    const candidateHeadSha = runGit(ticketWorktree, ["rev-parse", "HEAD"]);

    const changeset = [{ path: "src/greeting.ts", status: "added" as const }];
    const preSideEffectRedLine = evaluateRedLines({
      checkpoint: "pre_external_side_effect",
      policy: frozen.snapshot.effectiveRedLine,
      changeset,
    });
    stages.push({
      stage: "implementation",
      ok: preSideEffectRedLine.allowed && candidateHeadSha !== baseSha,
      detail: `branch=${ticketBranch}, headSha=${candidateHeadSha.slice(0, 12)}, redLineAllowed=${String(preSideEffectRedLine.allowed)}`,
    });

    // 4. Independent Blind Review + Clean Detached Checkout Verification -> Local Run Ledger
    const openedRound = openReviewRound({
      store,
      expectedEpoch: 1,
      runId,
      ticketId: "T-1",
      round: 1,
      headSha: candidateHeadSha,
      requiredSeats: [
        { seatId: "reviewer-1", role: "Reviewer", cli: "codex", model: "gpt-5.4" },
        { seatId: "reviewer-2", role: "Reviewer", cli: "claude", model: "claude-opus-4-6" },
        { seatId: "verifier-1", role: "Verifier", cli: "codex", model: "gpt-5.4" },
      ],
      policyVersion: frozen.snapshot.snapshotHash,
    });
    if (!openedRound.opened) {
      throw new Error(`Failed to open review round: ${openedRound.reason}`);
    }

    const verifierCheckout = join(worktreeParentDir, "verifier-clean-t1");
    runGit(workDir, ["worktree", "add", "--detach", verifierCheckout, candidateHeadSha]);
    const verifiedSha = runGit(verifierCheckout, ["rev-parse", "HEAD"]);
    const verifiedSource = readFileSync(join(verifierCheckout, "src/greeting.ts"), "utf8");
    const evidenceFile = join(paths.evidenceDir, "t1-verifier-round1.log");
    writeFileSync(
      evidenceFile,
      `checkoutSha=${verifiedSha}\nverifiedGreeting=${verifiedSource.includes("export function greet")}\n`,
      "utf8",
    );
    runGit(workDir, ["worktree", "remove", "--force", verifierCheckout]);

    const r1 = recordSeatVerdict({
      store,
      expectedEpoch: 1,
      verdict: {
        runId,
        ticketId: "T-1",
        round: 1,
        headSha: candidateHeadSha,
        seatId: "reviewer-1",
        role: "Reviewer",
        verdict: "PASS",
        summary: "Spec contract and TypeScript boundaries verified cleanly.",
        defects: [],
      },
    });
    const r2 = recordSeatVerdict({
      store,
      expectedEpoch: 1,
      verdict: {
        runId,
        ticketId: "T-1",
        round: 1,
        headSha: candidateHeadSha,
        seatId: "reviewer-2",
        role: "Reviewer",
        verdict: "PASS",
        summary: "No ub-mode code smells or security issues detected.",
        defects: [],
      },
    });
    const v1 = recordSeatVerdict({
      store,
      expectedEpoch: 1,
      verdict: {
        runId,
        ticketId: "T-1",
        round: 1,
        headSha: candidateHeadSha,
        seatId: "verifier-1",
        role: "Verifier",
        verdict: "PASS",
        summary: "Clean detached checkout matched candidate SHA and passed assertion.",
        defects: [],
        evidence: {
          checkoutSha: verifiedSha,
          cleanCheckout: true,
          commands: [
            {
              command: "git rev-parse HEAD && verify src/greeting.ts",
              exitCode: 0,
              artifactRefs: [evidenceFile],
            },
          ],
        },
      },
    });
    const ledgerPassed =
      r1.accepted && r2.accepted && v1.accepted && v1.round.status === "passed";
    const prCommentMirror = v1.accepted ? formatRedactedPrComment(v1.round) : "";
    stages.push({
      stage: "review_verification_ledger",
      ok: ledgerPassed && prCommentMirror.includes("Review & Verification Mirror"),
      detail: `roundStatus=${v1.accepted ? v1.round.status : "rejected"}, seats=3/3 PASS`,
    });

    // 5. Deterministic SHA-Bound Merge Gate, Real Squash Merge, Remote Reconciliation & Safe Cleanup
    const mergeRemote = createGitBackedMergeRemote({
      workDir,
      headBranch: ticketBranch,
      headSha: candidateHeadSha,
      baseSha,
    });
    const mergeResult = await executeMergeGate({
      store,
      expectedEpoch: 1,
      prNumber: 1,
      candidate: {
        runId,
        ticketId: "T-1",
        round: 1,
        expectedHeadSha: candidateHeadSha,
        expectedBaseBranch: "main",
        expectedBaseRefOid: baseSha,
      },
      ci: { mode: "required_checks", requiredChecks: ["smoke-tests"] },
      redLine: { policy: frozen.snapshot.effectiveRedLine, changeset },
      remote: mergeRemote,
    });
    const reconciliation = await reconcileRemoteMerge({
      runId,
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
      runId,
      reconciliation,
      paths,
      evidenceArtifactPaths: [evidenceFile],
      branchName: ticketBranch,
      worktreePath: ticketWorktree,
      registeredWorktrees: [
        { runId, worktreePath: ticketWorktree, ticketId: "T-1" },
      ],
      executor: {
        deleteRemoteBranch: (branch) => {
          runGit(workDir, ["push", "origin", "--delete", branch]);
          return { ok: true };
        },
        inspectWorktreeDirty: (wtPath) => inspectGitWorktreeDirty(wtPath),
        removeWorktree: (wtPath) => {
          runGit(workDir, ["worktree", "remove", wtPath]);
          return { ok: true };
        },
      },
    });
    stages.push({
      stage: "merge_gate_reconcile_cleanup",
      ok:
        mergeResult.status === "merge_submitted" &&
        reconciliation.unlockDownstream &&
        cleanup.ok &&
        cleanup.ledgerIntact &&
        cleanup.evidenceIntact,
      detail: `landedSha=${landedSha.slice(0, 12)}, worktree=${cleanup.worktreeStatus}, ledgerIntact=${String(cleanup.ledgerIntact)}`,
    });

    // 6. Redacted Audit Digest & Herdr Notification
    const digest = buildAuditDigest({
      runId,
      specId,
      specTitle: "Linear Mode v1 Controlled Smoke Spec",
      generatedAt: "2026-12-04T15:10:00.000Z",
      integratedBaseSha: landedSha,
      specStatus: "closed_accepted",
      automatableFrontierExhausted: true,
      mergedPrs: [
        {
          ticketId: "T-1",
          title: "Add greeting module",
          prNumber: 1,
          landedSha,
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
        integratedBaseSha: landedSha,
        passed: true,
        verifiedCriteriaCount: 1,
        verifiedAt: "2026-12-04T15:09:00.000Z",
      },
    });
    const savedDigestPath = saveAuditDigest(paths, digest);

    let notificationSent = false;
    const delivered = await deliverAuditDigestAndNotify({
      digest,
      notifier: {
        show: (payload: HerdrNotificationPayload) => {
          if (liveNotify && cliProbes.herdrAvailable) {
            const notifyRes = runner("herdr", [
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
    stages.push({
      stage: "audit_digest_notify",
      ok: delivered.notified && existsSync(savedDigestPath),
      detail: `specClosed=${String(digest.specClosed)}, herdrNotificationSent=${String(notificationSent)}`,
    });

    if (requireLiveHerdr) {
      const tabOk =
        inHerdrEnv &&
        liveTabExercise !== undefined &&
        liveTabExercise.matchedHeadSha &&
        liveTabExercise.tabClosed;
      const notifyOk = !liveNotify || notificationSent;
      const liveOk =
        cliProbes.herdrAvailable &&
        cliProbes.patmatAvailable &&
        tabOk &&
        notifyOk;
      stages.push({
        stage: "herdr_patmat_live",
        ok: liveOk,
        detail: `herdrAvailable=${String(cliProbes.herdrAvailable)}, patmatAvailable=${String(cliProbes.patmatAvailable)}, herdrEnv=${String(inHerdrEnv)}, tabExercise=${liveTabExercise !== undefined ? liveTabExercise.detail : "skipped (requires HERDR_ENV=1)"}, notificationSent=${String(notificationSent)}`,
      });
    } else {
      stages.push({
        stage: "herdr_patmat_live",
        ok: true,
        detail: `offline/mock mode (requireLiveHerdr=false); herdrAvailable=${String(cliProbes.herdrAvailable)}, patmatAvailable=${String(cliProbes.patmatAvailable)}`,
      });
    }

    // 7. /linear-retro Closed Loop: Load Context -> Dual-Path Outputs -> ADR Supersede -> Future-Runs-Only Isolation
    const retroLoaded = loadRetroContext({ stateRoot, specId });
    if (!retroLoaded.ok) {
      throw new Error(`Retro load failed: ${retroLoaded.message}`);
    }
    const retroMarkdown = formatRetroContextMarkdown(retroLoaded.context);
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
      throw new Error(`Retro outputs failed: ${JSON.stringify(retroOutputs.errors)}`);
    }
    const ratchet = retroOutputs.output.governanceRatchets[0]!;
    const appliedRatchet = applyRatchetToRepo({ repoDir: workDir, ratchet });
    const oldAdrText = readFileSync(
      join(workDir, "docs/adr/0002-per-ticket-pr-and-local-merge-gate.md"),
      "utf8",
    );
    const isolatedInFlight = !isRatchetApplicableToRun(ratchet, frozen.snapshot);
    const appliedFuture = isRatchetApplicableToRun(ratchet, {
      frozenAt: "2026-12-04T16:05:00.000Z",
    });
    const retroOk =
      appliedRatchet.ok &&
      appliedRatchet.changed &&
      appliedRatchet.newAdrFilename ===
        "0003-require-empty-input-boundary-verification.md" &&
      oldAdrText.includes("status: superseded") &&
      oldAdrText.includes(
        "superseded_by: 0003-require-empty-input-boundary-verification.md",
      ) &&
      isolatedInFlight &&
      appliedFuture;
    stages.push({
      stage: "linear_retro_ratchet",
      ok: retroOk,
      detail: `codeTickets=1, ratchets=1, newAdr=${appliedRatchet.ok ? (appliedRatchet.newAdrFilename ?? "none") : "failed"}, inFlightIsolated=${String(isolatedInFlight)}, futureApplied=${String(appliedFuture)}`,
    });

    const overallOk = stages.every((s) => s.ok);
    const report: SmokeVerificationReport = redactStructuredObject({
      ok: overallOk,
      runId,
      specId,
      requireLiveHerdr,
      herdrProbe: {
        available: cliProbes.herdrAvailable,
        ...(cliProbes.herdrVersion !== undefined
          ? { version: cliProbes.herdrVersion }
          : {}),
        statusSummary: cliProbes.herdrStatus,
        notificationSent,
        ...(liveTabExercise !== undefined ? { liveTabExercise } : {}),
      },
      patmatProbe: {
        available: cliProbes.patmatAvailable,
        whoSummary: cliProbes.patmatWho,
      },
      baseSha,
      candidateHeadSha,
      landedSha,
      stages,
      ...(options.outputDir !== undefined
        ? { auditDigestPath: join(resolve(options.outputDir), "audit-digest.json") }
        : {}),
      writtenFiles,
    });

    if (options.outputDir !== undefined) {
      const outDir = resolve(options.outputDir);
      mkdirSync(outDir, { recursive: true });
      const filesToWrite: readonly (readonly [string, string])[] = [
        ["audit-digest.json", `${JSON.stringify(digest, null, 2)}\n`],
        ["audit-digest.md", `${delivered.markdown}\n`],
        ["retro-context.md", `${retroMarkdown}\n`],
        ["retro-outputs.json", `${JSON.stringify(retroOutputs.output, null, 2)}\n`],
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
        writtenFiles: [...writtenFiles],
      });
      writeFileSync(
        reportJsonDest,
        `${JSON.stringify(finalReport, null, 2)}\n`,
        "utf8",
      );
      return finalReport;
    }

    return report;
  } finally {
    if (options.keepTempDir !== true) {
      rmSync(baseTempDir, { recursive: true, force: true });
    }
  }
}

function parseSmokeArgs(argv: readonly string[]): RunSmokeOptions {
  let outputDir: string | undefined;
  let liveNotify = true;
  let requireLiveHerdr = true;
  let keepTempDir = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--output-dir" && argv[i + 1] !== undefined) {
      outputDir = argv[++i]!;
    } else if (arg === "--no-live-notify") {
      liveNotify = false;
    } else if (arg === "--require-live-herdr") {
      requireLiveHerdr = true;
    } else if (arg === "--allow-offline") {
      requireLiveHerdr = false;
    } else if (arg === "--keep-temp") {
      keepTempDir = true;
    }
  }
  return {
    ...(outputDir !== undefined ? { outputDir } : {}),
    liveNotify,
    requireLiveHerdr,
    keepTempDir,
  };
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && resolve(process.argv[1]) === currentFilePath) {
  const smokeOpts = parseSmokeArgs(process.argv.slice(2));
  const report = await runSmokeVerification(smokeOpts);
  process.stdout.write(`${formatSmokeReportMarkdown(report)}\n`);
  process.exitCode = report.ok ? 0 : 1;
}
