import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  buildAuditDigest,
  loadAuditDigestFile,
  saveAuditDigest,
} from "../src/audit/digest.ts";
import { isPlainRecord } from "../src/domain/guards.ts";
import {
  recordRoundVerdictsAndFinalize,
  startOrResumeReviewRound,
} from "../src/ledger/ledger.ts";
import { openRunControlPlane } from "../src/state/checkpoint.ts";
import { ensureRunStateDirs, resolveRunStatePaths } from "../src/state/paths.ts";
import {
  applyRatchetToRepo,
  createCodeCorrectionTickets,
  createRetroOutputs,
  draftGovernanceRatchets,
  filterApplicableRatchetsForRun,
  formatRetroContextMarkdown,
  isRatchetApplicableToRun,
  loadRetroContext,
} from "../src/retro/retro.ts";
import { runCli, type CliIo } from "../src/cli.ts";
import { createTempGitRepo } from "./helpers/fakes.ts";
import {
  buildDefaultConfigFromClis,
  DEFAULT_RED_LINE_POLICY,
  saveConfigIdempotent,
} from "../src/config/config.ts";
import { DEFAULT_REQUIRED_SKILLS } from "../src/preflight/probe.ts";
import { runSmokeVerification } from "../scripts/smoke-herdr-patmat.ts";
import {
  createSpawnLiveRunner,
  type LiveCommandRunner,
} from "../src/adapters/live/runner.ts";

function makeLocalPreflightCliRunner(mode: "ready" | "fail"): LiveCommandRunner {
  const realGitRunner = createSpawnLiveRunner();
  let pingToken = "";
  const ok = (stdout: string) => ({
    ok: true as const,
    exitCode: 0,
    stdout,
    stderr: "",
    timedOut: false,
  });
  return (cmd, args, opts) => {
    if (cmd === "git") {
      return realGitRunner(cmd, args, opts);
    }
    if (mode === "fail") {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: `${cmd} disabled in local test`,
        timedOut: false,
      };
    }
    if (cmd === "gh" && args[0] === "api") {
      return args[1] === "repos/owner/smoke"
        ? ok(JSON.stringify({ allow_squash_merge: true }))
        : { ok: false, exitCode: 1, stdout: "", stderr: "Branch not protected (HTTP 404)", timedOut: false };
    }
    if (cmd === "herdr" && args[0] === "status") {
      return ok("running");
    }
    if (cmd === "patmat" && args[0] === "who") {
      return ok("[]");
    }
    if (cmd === "patmat" && args[0] === "spawn") {
      const idx = args.indexOf("--full-name");
      const fullName = idx >= 0 && args[idx + 1] !== undefined ? args[idx + 1] : "probe";
      return ok(JSON.stringify({ full_name: fullName, pane_id: "w1:p1" }));
    }
    if (cmd === "patmat" && args[0] === "ask") {
      const match = /PONG:[^\s]+/.exec(opts?.input ?? "");
      pingToken = match !== null ? match[0] : "";
      return ok("ask-1");
    }
    if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
      const isAck = args.includes("working");
      return ok(JSON.stringify({ result: { agent: { agent_status: isAck ? "working" : "done" } } }));
    }
    if (cmd === "herdr" && args[0] === "pane" && args[1] === "read") {
      return ok(`${pingToken}\n`);
    }
    if (cmd === "patmat" && args[0] === "dismiss") {
      return ok("dismissed");
    }
    return ok("");
  };
}

function makeSetupCliProbeRunner(
  installed: Readonly<
    Record<string, { readonly path: string; readonly version?: string }>
  >,
): LiveCommandRunner {
  return (cmd, args) => {
    if (cmd === "which" && args[0] !== undefined) {
      const entry = installed[args[0]];
      if (entry !== undefined) {
        return {
          ok: true,
          exitCode: 0,
          stdout: `${entry.path}\n`,
          stderr: "",
          timedOut: false,
        };
      }
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "not found",
        timedOut: false,
      };
    }
    for (const entry of Object.values(installed)) {
      if (cmd === entry.path && args[0] === "--version") {
        return entry.version !== undefined
          ? {
              ok: true,
              exitCode: 0,
              stdout: `${entry.version}\n`,
              stderr: "",
              timedOut: false,
            }
          : { ok: false, exitCode: 1, stdout: "", stderr: "", timedOut: false };
      }
    }
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `unexpected ${cmd}`,
      timedOut: false,
    };
  };
}

const SHA_1 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SHA_2 = "f0e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d";

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function assertDefined<T>(value: T | undefined, label = "value"): T {
  assert.notEqual(value, undefined, `Expected ${label} to be defined`);
  if (value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function parseJsonRecord(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!isPlainRecord(value)) {
    throw new Error("Expected JSON object output");
  }
  return value;
}

function createWriteCapture(
  onChunk: (text: string) => void,
): typeof process.stdout.write {
  return (chunk: unknown): boolean => {
    onChunk(String(chunk));
    return true;
  };
}

function seedRunWithLedgerAndDigest(options: {
  readonly stateRoot: string;
  readonly runId: string;
  readonly specId: string;
  readonly generatedAt: string;
  readonly landedSha: string;
  readonly prNumber: number;
  readonly withLedger?: boolean;
}) {
  const paths = resolveRunStatePaths({
    runId: options.runId,
    stateRoot: options.stateRoot,
  });
  ensureRunStateDirs(paths);

  if (options.withLedger !== false) {
    const controlPlane = openRunControlPlane({
      runId: options.runId,
      stateRoot: options.stateRoot,
      now: () => options.generatedAt,
    });
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
    const opened = startOrResumeReviewRound({
      controlPlane,
      expectedEpoch: 1,
      runId: options.runId,
      ticketId: "T-1",
      headSha: options.landedSha,
      requiredSeats: [
        { seatId: "reviewer-1", role: "Reviewer", cli: "codex", model: "gpt-5.4" },
        { seatId: "verifier-1", role: "Verifier", cli: "claude", model: "claude-opus-4-6" },
      ],
      policyVersion: "snap-1",
    });
    assert.equal(opened.ok, true);
    const recorded = recordRoundVerdictsAndFinalize({
      controlPlane,
      expectedEpoch: 1,
      ticketId: "T-1",
      round: 1,
      verdicts: [
        {
          runId: options.runId,
          ticketId: "T-1",
          round: 1,
          headSha: options.landedSha,
          seatId: "reviewer-1",
          role: "Reviewer",
          verdict: "PASS",
          summary: "Reviewed diff with token GH_TOKEN=ghp_secret1234567890 at /Users/alice/repo",
          defects: [
            {
              id: "nb-1",
              gate: "style",
              premise: "nit",
              severity: "non_blocking",
              summary: "Consider extracting constant",
            },
          ],
        },
        {
          runId: options.runId,
          ticketId: "T-1",
          round: 1,
          headSha: options.landedSha,
          seatId: "verifier-1",
          role: "Verifier",
          verdict: "PASS",
          summary: "Tests pass cleanly",
          defects: [],
          evidence: {
            checkoutSha: options.landedSha,
            cleanCheckout: true,
            commands: [
              {
                command: "node --test tests/smoke.test.ts",
                exitCode: 0,
                artifactRefs: ["evidence/t1-test.log"],
              },
            ],
          },
        },
      ],
    });
    assert.equal(recorded.ok, true);
    writeFileSync(
      join(paths.evidenceDir, "t1-test.log"),
      "ok 1 - smoke passed\n",
      "utf8",
    );
  }

  const digest = buildAuditDigest({
    runId: options.runId,
    specId: options.specId,
    specTitle: "Linear Mode v1",
    generatedAt: options.generatedAt,
    integratedBaseSha: options.landedSha,
    specStatus: "open_awaiting_human",
    automatableFrontierExhausted: true,
    mergedPrs: [
      {
        ticketId: "T-1",
        title: "Add retro workflow",
        prNumber: options.prNumber,
        landedSha: options.landedSha,
        reviewVerdict: "PASS",
        verificationVerdict: "PASS",
      },
    ],
    verdictSummaries: [
      {
        ticketId: "T-1",
        prNumber: options.prNumber,
        status: "merged",
        reviewSummary: "All seats PASS",
        verificationSummary: "Clean checkout PASS",
      },
    ],
    tradeoffs: [
      {
        ticketId: "T-1",
        topic: "Queue ordering",
        decision: "Sort by blocking impact descending",
        rationale: "Unblocks the most downstream tickets first",
      },
    ],
    residualRisks: [
      {
        ticketId: "T-2",
        severity: "medium",
        summary: "Live Herdr notification needs operator check",
        mitigation: "Run smoke harness after merge",
      },
      {
        severity: "low",
        summary: "Run-wide log retention not configured",
      },
    ],
    evidenceIssues: [
      {
        ticketId: "T-2",
        evidenceRef: "remote/pr-99",
        status: "stale",
        reason: "Refreshed after rebase",
      },
      {
        evidenceRef: "run/metrics.log",
        status: "inaccessible",
        reason: "Not mounted on host",
      },
    ],
    circuitBreakers: [
      {
        scope: "ticket",
        code: "max_fix_rounds_exceeded",
        reason: "T-3 hit 3 fix rounds",
        ticketId: "T-3",
      },
      {
        scope: "run",
        code: "credential_warning",
        reason: "Run-level audit check",
      },
    ],
    humanQueue: [
      {
        itemId: "T-3",
        title: "Resolve schema migration",
        category: "circuit_breaker",
        reason: "Hit Red Line migration rule",
        blockingImpact: 2,
        blockedTicketIds: ["T-4", "T-5"],
        recoveryEntryPoint: "/linear-mode resume --run run-2",
      },
    ],
  });

  const savedPath = saveAuditDigest(paths, digest);
  return { paths, digest, savedPath };
}

describe("Retro context & evidence loading (/linear-retro)", () => {
  it("loads Audit Digest, redacted Review/Verification ledger evidence, trade-offs, risks, and Circuit Breakers by runId and specId", () => {
    const stateRoot = createTempDir("linear-retro-state-");
    try {
      seedRunWithLedgerAndDigest({
        stateRoot,
        runId: "run-older",
        specId: "spec-1",
        generatedAt: "2026-12-04T10:00:00.000Z",
        landedSha: SHA_1,
        prNumber: 11,
        withLedger: false,
      });
      const latest = seedRunWithLedgerAndDigest({
        stateRoot,
        runId: "run-latest",
        specId: "spec-1",
        generatedAt: "2026-12-04T12:00:00.000Z",
        landedSha: SHA_2,
        prNumber: 12,
        withLedger: true,
      });
      assert.equal(existsSync(latest.savedPath), true);

      const byRun = loadRetroContext({
        stateRoot,
        runId: "run-latest",
        remoteEvidence: [
          {
            prNumber: 12,
            ref: "PR #12 comment",
            summary: "Mirror posted with Bearer abcdef1234567890",
          },
          {
            ref: "Spec #1 comment",
            summary: "General remote note without PR number",
          },
        ],
      });
      assert.equal(byRun.ok, true);
      if (!byRun.ok) return;

      assert.equal(byRun.context.runId, "run-latest");
      assert.equal(byRun.context.specId, "spec-1");
      assert.equal(byRun.context.digest.mergedPrs.length, 1);
      assert.equal(byRun.context.digest.mergedPrs[0]?.prNumber, 12);
      assert.equal(byRun.context.ledgerEvidence.length, 1);
      assert.equal(byRun.context.ledgerEvidence[0]?.seatVerdicts.length, 2);
      const reviewerVerdict = byRun.context.ledgerEvidence[0]?.seatVerdicts.find(
        (v) => v.seatId === "reviewer-1",
      );
      assert.equal(reviewerVerdict?.blockingDefectCount, 0);
      // Redaction must strip secrets and local user paths from ledger & remote evidence
      const reviewerSummary = reviewerVerdict?.summary ?? "";
      assert.ok(!reviewerSummary.includes("ghp_secret1234567890"));
      assert.ok(!reviewerSummary.includes("/Users/alice/repo"));
      assert.ok(reviewerSummary.includes("[REDACTED:"));
      assert.ok(
        !assertDefined(byRun.context.remoteEvidence[0]).summary.includes("abcdef1234567890"),
      );
      assert.deepEqual(byRun.context.localEvidenceFiles, ["t1-test.log"]);

      // Structured inspection checklist must cover merged PRs, trade-offs, risks, evidence issues, breakers, and Human Queue
      const checklist = byRun.context.inspectionChecklist;
      const kinds = new Set(checklist.map((item) => item.kind));
      assert.deepEqual(kinds, new Set([
        "merged_pr",
        "tradeoff",
        "residual_risk",
        "evidence_issue",
        "circuit_breaker",
        "human_queue",
      ]));
      const byId = new Map(checklist.map((item) => [item.id, item]));
      assert.ok(byId.get("pr-12")?.summary.includes(SHA_2.slice(0, 12)));
      assert.equal(byId.get("tradeoff-1")?.ticketId, "T-1");
      assert.equal(byId.get("risk-1")?.ticketId, "T-2");
      assert.equal(byId.get("risk-2")?.ticketId, undefined);
      assert.equal(byId.get("evidence-1")?.ticketId, "T-2");
      assert.equal(byId.get("evidence-2")?.ticketId, undefined);
      assert.equal(byId.get("breaker-1")?.ticketId, "T-3");
      assert.equal(byId.get("breaker-2")?.ticketId, undefined);

      // Lookup by specId selects the latest run for that spec
      const bySpec = loadRetroContext({ stateRoot, specId: "spec-1" });
      assert.equal(bySpec.ok, true);
      if (!bySpec.ok) return;
      assert.equal(bySpec.context.runId, "run-latest");
      assert.equal(bySpec.context.digest.mergedPrs[0]?.landedSha, SHA_2);

      // Markdown formatting surfaces every section cleanly
      const markdown = formatRetroContextMarkdown(byRun.context);
      assert.ok(markdown.includes("run-latest"));
      assert.ok(markdown.includes(`\`${SHA_2.slice(0, 12)}\``));
      assert.ok(markdown.includes("- PR #12 PR #12 comment:"));
      assert.ok(markdown.includes("- Spec #1 comment: General remote note"));
      assert.ok(markdown.includes("Queue ordering"));
      assert.ok(markdown.includes("max_fix_rounds_exceeded"));
      assert.ok(markdown.includes("t1-test.log"));
      assert.ok(!markdown.includes("ghp_secret1234567890"));
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("rejects invalid queries, missing runs/specs, and corrupt digest files cleanly", () => {
    const stateRoot = createTempDir("linear-retro-invalid-");
    try {
      const missingQuery = loadRetroContext({ stateRoot });
      assert.equal(missingQuery.ok, false);
      if (!missingQuery.ok) {
        assert.equal(missingQuery.code, "invalid_query");
      }

      const blankRoot = loadRetroContext({ stateRoot: "   ", runId: "run-1" });
      assert.equal(blankRoot.ok, false);
      if (!blankRoot.ok) {
        assert.equal(blankRoot.code, "invalid_query");
      }

      const missingRun = loadRetroContext({ stateRoot, runId: "no-such-run" });
      assert.equal(missingRun.ok, false);
      if (!missingRun.ok) {
        assert.equal(missingRun.code, "run_not_found");
      }

      const missingSpec = loadRetroContext({ stateRoot, specId: "spec-999" });
      assert.equal(missingSpec.ok, false);
      if (!missingSpec.ok) {
        assert.equal(missingSpec.code, "run_not_found");
      }

      // Corrupt digest JSON
      const corruptPaths = resolveRunStatePaths({ runId: "run-corrupt", stateRoot });
      ensureRunStateDirs(corruptPaths);
      writeFileSync(join(corruptPaths.runDir, "audit-digest.json"), "{bad json", "utf8");
      const corruptRes = loadRetroContext({ stateRoot, runId: "run-corrupt" });
      assert.equal(corruptRes.ok, false);
      if (!corruptRes.ok) {
        assert.equal(corruptRes.code, "invalid_digest");
        assert.ok(corruptRes.message.includes("contains invalid JSON"));
      }

      // OS I/O errors (EISDIR, EACCES) must NOT be masked as invalid_digest / invalid JSON
      const eisdirPaths = resolveRunStatePaths({ runId: "run-eisdir", stateRoot });
      ensureRunStateDirs(eisdirPaths);
      const eisdirDigestPath = join(eisdirPaths.runDir, "audit-digest.json");
      mkdirSync(eisdirDigestPath, { recursive: true });
      const eisdirDirect = loadAuditDigestFile(eisdirDigestPath);
      assert.equal(eisdirDirect.ok, false);
      if (!eisdirDirect.ok) {
        assert.equal(eisdirDirect.code, "io_error");
        assert.equal(eisdirDirect.errorCode, "EISDIR");
        assert.ok(eisdirDirect.message.includes("EISDIR"));
        assert.equal(eisdirDirect.message.includes("invalid JSON"), false);
      }
      const eisdirRetro = loadRetroContext({ stateRoot, runId: "run-eisdir" });
      assert.equal(eisdirRetro.ok, false);
      if (!eisdirRetro.ok) {
        assert.equal(eisdirRetro.code, "io_error");
        assert.equal(eisdirRetro.errorCode, "EISDIR");
      }

      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        const eaccesPaths = resolveRunStatePaths({ runId: "run-eacces", stateRoot });
        ensureRunStateDirs(eaccesPaths);
        const eaccesDigestPath = join(eaccesPaths.runDir, "audit-digest.json");
        writeFileSync(eaccesDigestPath, "{}", "utf8");
        chmodSync(eaccesDigestPath, 0o000);
        try {
          const eaccesRes = loadAuditDigestFile(eaccesDigestPath);
          assert.equal(eaccesRes.ok, false);
          if (!eaccesRes.ok) {
            assert.equal(eaccesRes.code, "io_error");
            assert.equal(eaccesRes.errorCode, "EACCES");
            assert.ok(eaccesRes.message.includes("EACCES"));
            assert.equal(eaccesRes.message.includes("invalid JSON"), false);
          }
        } finally {
          chmodSync(eaccesDigestPath, 0o600);
        }
      }

      // Schema-invalid digest JSON (bad version, missing strings, missing arrays, malformed array elements)
      const validDigestBase = {
        schemaVersion: 1,
        runId: "run-corrupt",
        specId: "spec-1",
        specTitle: "Title",
        generatedAt: "2026-12-04T10:00:00.000Z",
        integratedBaseSha: SHA_1,
        specStatus: "open_awaiting_human",
        specClosed: false,
        automatableFrontierExhausted: true,
        mergedPrs: [],
        closedInvestigations: [],
        verdictSummaries: [],
        tradeoffs: [],
        residualRisks: [],
        evidenceIssues: [],
        circuitBreakers: [],
        humanQueue: [],
      };
      for (const badDoc of [
        { schemaVersion: 99 },
        { schemaVersion: 1 },
        {
          schemaVersion: 1,
          runId: "run-corrupt",
          specId: "spec-1",
          specTitle: "Title",
          generatedAt: "2026-12-04T10:00:00.000Z",
        },
        { ...validDigestBase, integratedBaseSha: "" },
        { ...validDigestBase, specStatus: "unknown_status" },
        { ...validDigestBase, mergedPrs: [null] },
        { ...validDigestBase, mergedPrs: [{ ticketId: "T-1", title: "x", prNumber: 0, landedSha: SHA_1, reviewVerdict: "PASS", verificationVerdict: "PASS" }] },
        { ...validDigestBase, mergedPrs: [{ ticketId: "T-1", title: "x", prNumber: 1, landedSha: SHA_1, reviewVerdict: "MAYBE", verificationVerdict: "PASS" }] },
        { ...validDigestBase, mergedPrs: [{ ticketId: "T-1", title: "x", prNumber: 1, landedSha: SHA_1, reviewVerdict: "PASS", verificationVerdict: "MAYBE" }] },
        { ...validDigestBase, verdictSummaries: [{ ticketId: "T-1" }] },
        { ...validDigestBase, tradeoffs: ["not-an-object"] },
        { ...validDigestBase, residualRisks: [{ severity: "critical", summary: "bad" }] },
        { ...validDigestBase, evidenceIssues: [{ evidenceRef: "ref", status: "unknown", reason: "x" }] },
        { ...validDigestBase, circuitBreakers: [{ scope: "global", code: "c", reason: "r" }] },
        { ...validDigestBase, humanQueue: [{ itemId: "T-1", title: "x", category: "bad", reason: "r", blockingImpact: 1, blockedTicketIds: [], recoveryEntryPoint: "go" }] },
        { ...validDigestBase, humanQueue: [{ itemId: "T-1", title: "x", category: "run_halted", reason: "r", blockingImpact: -1, blockedTicketIds: [], recoveryEntryPoint: "go" }] },
        { ...validDigestBase, humanQueue: [{ itemId: "T-1", title: "x", category: "run_halted", reason: "r", blockingImpact: 1, blockedTicketIds: [123], recoveryEntryPoint: "go" }] },
        { ...validDigestBase, specClosed: "false" },
        { ...validDigestBase, automatableFrontierExhausted: "true" },
        { ...validDigestBase, closedInvestigations: "not-an-array" },
        {
          ...validDigestBase,
          closedInvestigations: [{ ticketId: "T-1", title: "x", verifiedArtifactIds: [123], summary: "ok" }],
        },
        { ...validDigestBase, specAcceptance: "invalid" },
        {
          ...validDigestBase,
          specAcceptance: { integratedBaseSha: SHA_1, passed: "yes", verifiedCriteriaCount: 1, verifiedAt: "2026-12-04T10:00:00Z" },
        },
        {
          ...validDigestBase,
          specAcceptance: { integratedBaseSha: SHA_1, passed: true, verifiedCriteriaCount: -1, verifiedAt: "2026-12-04T10:00:00Z" },
        },
        { ...validDigestBase, degradation: { degraded: "yes" } },
        {
          ...validDigestBase,
          degradation: {
            degraded: "yes",
            transportMode: "host-native-subagent",
            host: "claude-code",
            effectiveLandingMode: "candidate_pr_only",
            autoMergeRefused: true,
            missingCapabilities: [],
            missingAutoMergePrerequisites: [],
            humanQueueRoutingReason: "r",
            candidatePrsRouted: [],
            notes: [],
            markdown: "## Transport",
          },
        },
        {
          ...validDigestBase,
          degradation: {
            degraded: true,
            transportMode: "ssh",
            host: "claude-code",
            effectiveLandingMode: "candidate_pr_only",
            autoMergeRefused: true,
            missingCapabilities: [],
            missingAutoMergePrerequisites: [],
            humanQueueRoutingReason: "r",
            candidatePrsRouted: [],
            notes: [],
            markdown: "## Transport",
          },
        },
        {
          ...validDigestBase,
          degradation: {
            degraded: true,
            transportMode: "host-native-subagent",
            host: "vscode",
            effectiveLandingMode: "candidate_pr_only",
            autoMergeRefused: true,
            missingCapabilities: [],
            missingAutoMergePrerequisites: [],
            humanQueueRoutingReason: "r",
            candidatePrsRouted: [],
            notes: [],
            markdown: "## Transport",
          },
        },
        {
          ...validDigestBase,
          degradation: {
            degraded: true,
            transportMode: "host-native-subagent",
            host: "claude-code",
            effectiveLandingMode: "manual",
            autoMergeRefused: true,
            missingCapabilities: [],
            missingAutoMergePrerequisites: [],
            humanQueueRoutingReason: "r",
            candidatePrsRouted: [],
            notes: [],
            markdown: "## Transport",
          },
        },
        {
          ...validDigestBase,
          degradation: {
            degraded: true,
            transportMode: "host-native-subagent",
            host: "claude-code",
            effectiveLandingMode: "candidate_pr_only",
            autoMergeRefused: "yes",
            missingCapabilities: [],
            missingAutoMergePrerequisites: [],
            humanQueueRoutingReason: "r",
            candidatePrsRouted: [],
            notes: [],
            markdown: "## Transport",
          },
        },
        {
          ...validDigestBase,
          degradation: {
            degraded: true,
            transportMode: "host-native-subagent",
            host: "claude-code",
            effectiveLandingMode: "candidate_pr_only",
            autoMergeRefused: true,
            missingCapabilities: ["unknownCap"],
            missingAutoMergePrerequisites: [],
            humanQueueRoutingReason: "r",
            candidatePrsRouted: [],
            notes: [],
            markdown: "## Transport",
          },
        },
        {
          ...validDigestBase,
          degradation: {
            degraded: true,
            transportMode: "host-native-subagent",
            host: "claude-code",
            effectiveLandingMode: "candidate_pr_only",
            autoMergeRefused: true,
            missingCapabilities: ["crossVendorBlindReview"],
            missingAutoMergePrerequisites: ["worktreeIsolation"],
            humanQueueRoutingReason: "r",
            candidatePrsRouted: [],
            notes: [],
            markdown: "## Transport",
          },
        },
        {
          ...validDigestBase,
          degradation: {
            degraded: true,
            transportMode: "host-native-subagent",
            host: "claude-code",
            effectiveLandingMode: "candidate_pr_only",
            autoMergeRefused: true,
            missingCapabilities: ["crossVendorBlindReview"],
            missingAutoMergePrerequisites: ["crossVendorBlindReview"],
            humanQueueRoutingReason: "r",
            candidatePrsRouted: [{ ticketId: "T-1", prNumber: 0, headSha: SHA_1 }],
            notes: [],
            markdown: "## Transport",
          },
        },
        {
          ...validDigestBase,
          degradation: {
            degraded: true,
            transportMode: "host-native-subagent",
            host: "claude-code",
            effectiveLandingMode: "candidate_pr_only",
            autoMergeRefused: true,
            missingCapabilities: ["crossVendorBlindReview"],
            missingAutoMergePrerequisites: ["crossVendorBlindReview"],
            humanQueueRoutingReason: "r",
            candidatePrsRouted: [],
            notes: [123],
            markdown: "## Transport",
          },
        },
      ]) {
        writeFileSync(
          join(corruptPaths.runDir, "audit-digest.json"),
          JSON.stringify(badDoc),
          "utf8",
        );
        const badSchema = loadRetroContext({ stateRoot, runId: "run-corrupt" });
        assert.equal(badSchema.ok, false, `Expected invalid_digest for ${JSON.stringify(badDoc)}`);
        if (!badSchema.ok) {
          assert.equal(badSchema.code, "invalid_digest");
        }
      }

      // Valid digest with blockingImpact === 0, closedInvestigations, specAcceptance, and full degradation section loads cleanly
      writeFileSync(
        join(corruptPaths.runDir, "audit-digest.json"),
        JSON.stringify({
          ...validDigestBase,
          closedInvestigations: [
            {
              ticketId: "INV-1",
              title: "Architecture spike",
              verifiedArtifactIds: ["art-1"],
              summary: "Verified cleanly",
            },
          ],
          specAcceptance: {
            integratedBaseSha: SHA_1,
            passed: true,
            verifiedCriteriaCount: 0,
            verifiedAt: "2026-12-04T10:05:00.000Z",
          },
          humanQueue: [
            {
              itemId: "T-0",
              title: "Leaf human task",
              category: "inherent_human",
              reason: "Manual DNS update",
              blockingImpact: 0,
              blockedTicketIds: [],
              recoveryEntryPoint: "Update DNS",
            },
          ],
          degradation: {
            degraded: true,
            transportMode: "host-native-subagent",
            host: "claude-code",
            effectiveLandingMode: "candidate_pr_only",
            autoMergeRefused: true,
            missingCapabilities: ["crossVendorBlindReview"],
            missingAutoMergePrerequisites: ["crossVendorBlindReview"],
            humanQueueRoutingReason: "Missing crossVendorBlindReview",
            candidatePrsRouted: [
              { ticketId: "T-1", prNumber: 9, headSha: SHA_1 },
            ],
            notes: ["Native subagent fallback active"],
            markdown: "## Transport Mode & Degradation Summary",
          },
        }),
        "utf8",
      );
      const validBoundaryRes = loadRetroContext({ stateRoot, runId: "run-corrupt" });
      assert.equal(validBoundaryRes.ok, true);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});

describe("Strict dual-path Retro outputs (Code Correction Tickets vs Governance Ratchets)", () => {
  it("generates vertical-slice fix and rollback Code Correction Tickets tagged linear-mode:ticket and rejects mixed or invalid inputs", () => {
    const valid = createCodeCorrectionTickets({
      runId: "run-42",
      specId: "spec-1",
      drafts: [
        {
          ticketKey: "retro-fix-t1",
          action: "fix",
          title: "Fix queue tie-breaker ordering",
          parentTicketId: "T-1",
          parentPrNumber: 12,
          landedSha: SHA_2,
          incidentSummary: "PR #12 missed deterministic tie-break on equal blockingImpact",
          acceptanceCriteria: [
            "Sort equal-impact Human Queue entries by category then itemId",
            "Add behavioral regression test",
          ],
          labels: ["linear-mode:spec", "bug"],
        },
        {
          ticketKey: "retro-rollback-t2",
          action: "rollback",
          title: "Rollback risky cache shortcut",
          parentTicketId: "T-2",
          landedSha: SHA_1,
          incidentSummary: "Landed commit caused stale reads with secret GH_TOKEN=ghp_abcdefgh123456",
          acceptanceCriteria: ["Revert shortcut cleanly on main"],
        },
      ],
    });
    assert.equal(valid.ok, true);
    if (!valid.ok) return;

    assert.equal(valid.tickets.length, 2);
    const fixTicket = assertDefined(valid.tickets[0]);
    assert.equal(fixTicket.outputKind, "code_correction_ticket");
    assert.equal(fixTicket.action, "fix");
    assert.equal(fixTicket.queuedForNextRun, true);
    assert.ok(fixTicket.labels.includes("linear-mode:ticket"));
    assert.ok(fixTicket.labels.includes("ready-for-agent"));
    assert.ok(!fixTicket.labels.includes("linear-mode:spec"));
    assert.ok(fixTicket.labels.includes("bug"));
    assert.equal(fixTicket.parentPrNumber, 12);
    assert.ok(fixTicket.body.includes("<!-- linear-mode:type=ticket spec=spec-1 key=retro-fix-t1 -->"));
    assert.ok(fixTicket.body.includes("- Parent PR: PR #12"));
    assert.ok(fixTicket.body.includes(SHA_2));

    const rollbackTicket = assertDefined(valid.tickets[1]);
    assert.equal(rollbackTicket.action, "rollback");
    assert.equal(rollbackTicket.parentPrNumber, undefined);
    assert.ok(!rollbackTicket.body.includes("Parent PR:"));
    assert.ok(!rollbackTicket.body.includes("ghp_abcdefgh123456"));
    assert.ok(rollbackTicket.body.includes("[REDACTED:"));

    // Reject missing provenance (no parentPrNumber and no landedSha)
    const noProvenance = createCodeCorrectionTickets({
      runId: "run-42",
      specId: "spec-1",
      drafts: [
        {
          ticketKey: "retro-no-prov",
          action: "fix",
          title: "Missing provenance",
          parentTicketId: "T-1",
          incidentSummary: "Something broke",
          acceptanceCriteria: ["Fix it"],
        },
      ],
    });
    assert.equal(noProvenance.ok, false);
    if (!noProvenance.ok) {
      assert.ok(noProvenance.errors.some((e) => e.code === "missing_provenance"));
    }

    // Reject mixing governance ratchet fields or outputKind into a Code Correction Ticket (short-circuiting without building)
    const mixed = createCodeCorrectionTickets({
      runId: "run-42",
      specId: "spec-1",
      drafts: [
        {
          ticketKey: "",
          action: "fix",
          title: "",
          parentTicketId: "T-1",
          parentPrNumber: 12,
          incidentSummary: "Broke",
          rollbackCondition: "Should not be here",
        },
        {
          ticketKey: "retro-mixed-kind",
          outputKind: "governance_ratchet",
          action: "fix",
          title: "",
          parentTicketId: "T-1",
          parentPrNumber: 12,
          incidentSummary: "Broke",
        },
      ],
    });
    assert.equal(mixed.ok, false);
    if (!mixed.ok) {
      assert.equal(mixed.errors.length, 2);
      assert.equal(mixed.errors[0]?.code, "mixed_output_path_rejected");
      assert.equal(mixed.errors[0]?.field, "codeCorrectionInputs[0].rollbackCondition");
      assert.equal(mixed.errors[1]?.code, "mixed_output_path_rejected");
      assert.equal(mixed.errors[1]?.field, "codeCorrectionInputs[1].outputKind");
    }

    // Reject single blank title or single blank parentTicketId individually
    for (const override of [{ title: "   " }, { parentTicketId: "   " }]) {
      const singleBlank = createCodeCorrectionTickets({
        runId: "run-42",
        specId: "spec-1",
        drafts: [
          {
            ticketKey: "single-blank",
            action: "fix",
            title: "Valid Title",
            parentTicketId: "T-1",
            parentPrNumber: 12,
            incidentSummary: "Valid summary",
            acceptanceCriteria: ["AC1"],
            ...override,
          },
        ],
      });
      assert.equal(singleBlank.ok, false);
      if (!singleBlank.ok) {
        assert.ok(singleBlank.errors.some((e) => e.code === "invalid_field"));
      }
    }

    // Reject duplicate ticketKey and empty acceptance criteria
    const dupAndBad = createCodeCorrectionTickets({
      runId: "run-42",
      specId: "spec-1",
      drafts: [
        {
          ticketKey: "dup-1",
          action: "fix",
          title: "First",
          parentTicketId: "T-1",
          parentPrNumber: 12,
          incidentSummary: "First",
          acceptanceCriteria: ["AC1"],
        },
        {
          ticketKey: "dup-1",
          action: "fix",
          title: "Second",
          parentTicketId: "T-1",
          parentPrNumber: 12,
          incidentSummary: "Second",
          acceptanceCriteria: [],
        },
      ],
    });
    assert.equal(dupAndBad.ok, false);
    if (!dupAndBad.ok) {
      assert.ok(dupAndBad.errors.some((e) => e.code === "duplicate_id"));
      assert.ok(dupAndBad.errors.some((e) => e.code === "invalid_field"));
    }
  });

  it("enforces ALL FOUR mandatory Governance Ratchet fields and rejects missing fields or mixed code fixes", () => {
    const baseRatchet = {
      ratchetId: "ratchet-merge-verify",
      target: "adr" as const,
      title: "Require clean checkout hash check in Merge Gate",
      ruleChange: "All Verifier evidence must include exact HEAD checkout SHA.",
      linkedIncident: "run-42 / T-1 / PR #12",
      scope: "All future Linear Mode runs across TypeScript repos",
      conflictReview: "Reviewed ADR-0002; supersedes merge verification detail cleanly",
      rollbackCondition: "Revert if clean checkout latency exceeds 60s for 3 consecutive runs",
      supersedesAdr: "0002-per-ticket-pr-and-local-merge-gate.md",
    };

    const okRes = draftGovernanceRatchets({
      effectiveAfterIso: "2026-12-04T15:00:00.000Z",
      drafts: [
        baseRatchet,
        {
          ratchetId: "ratchet-glossary-term",
          target: "glossary",
          title: "Clarify Ratchet isolation scope",
          ruleChange: "Ratchets never mutate frozen RunSnapshots.",
          linkedIncident: "run-42 / T-3",
          scope: "Repository GLOSSARY.md",
          conflictReview: "Consistent with existing Ratchet entry in GLOSSARY.md",
          rollbackCondition: "Revert if glossary terminology is consolidated in v2",
        },
        {
          ratchetId: "ratchet-test-baseline",
          target: "standard_or_test",
          title: "Require mutation score check on retro scripts",
          ruleChange: "Run mutator on src/retro with 0 survivors.",
          linkedIncident: "run-42 / T-1",
          scope: "src/retro/** tests",
          conflictReview: "Aligns with ub-mode baseline in architecture-notes",
          rollbackCondition: "Revert if mutator runtime exceeds 120s per ticket",
        },
        {
          ratchetId: "ratchet-playbook-model",
          target: "playbook_or_model",
          title: "Pin high reasoning for bug-fix reviewer seat",
          ruleChange: "Use reasoningBudget=high on bug-fix Reviewer seats.",
          linkedIncident: "run-42 / T-2",
          scope: "bug-fix Playbook runs",
          conflictReview: "Does not violate setup fake-heterogeneity rules",
          rollbackCondition: "Revert if token spend rises >30% without defect reduction",
        },
      ],
    });
    assert.equal(okRes.ok, true);
    if (!okRes.ok) return;
    assert.equal(okRes.ratchets.length, 4);
    const firstRatchet = assertDefined(okRes.ratchets[0]);
    const secondRatchet = assertDefined(okRes.ratchets[1]);
    assert.equal(firstRatchet.outputKind, "governance_ratchet");
    assert.equal(firstRatchet.appliesToInFlightRuns, false);
    assert.equal(firstRatchet.effectiveAfterIso, "2026-12-04T15:00:00.000Z");
    assert.match(firstRatchet.ratchetVersion, /^ratchet-merge-verify@[0-9a-f]{12}$/);
    assert.equal(secondRatchet.targetPath, "GLOSSARY.md");

    // Reject missing EACH of the 4 mandatory fields individually
    for (const requiredField of [
      "linkedIncident",
      "scope",
      "conflictReview",
      "rollbackCondition",
    ] as const) {
      const incomplete = { ...baseRatchet, [requiredField]: "   " };
      const res = draftGovernanceRatchets({
        effectiveAfterIso: "2026-12-04T15:00:00.000Z",
        drafts: [incomplete],
      });
      assert.equal(res.ok, false, `Expected failure when ${requiredField} is blank`);
      if (!res.ok) {
        assert.ok(
          res.errors.some(
            (e) =>
              e.code === "missing_mandatory_ratchet_field" &&
              e.field === requiredField,
          ),
        );
      }
    }

    // Reject mixing code-fix fields into a Governance Ratchet
    const mixedRatchet = draftGovernanceRatchets({
      effectiveAfterIso: "2026-12-04T15:00:00.000Z",
      drafts: [
        {
          ...baseRatchet,
          action: "rollback",
        },
      ],
    });
    assert.equal(mixedRatchet.ok, false);
    if (!mixedRatchet.ok) {
      assert.ok(
        mixedRatchet.errors.some((e) => e.code === "mixed_output_path_rejected"),
      );
    }

    // Reject invalid targetPath (traversal, empty, absolute), blank title alone, and invalid effectiveAfterIso
    const badPath = draftGovernanceRatchets({
      effectiveAfterIso: "not-a-timestamp",
      drafts: [
        { ...baseRatchet, ratchetId: "bad-1", targetPath: "../outside.md" },
        { ...baseRatchet, ratchetId: "bad-2", targetPath: "   " },
        { ...baseRatchet, ratchetId: "bad-3", targetPath: "/repo-root/escape.md" },
        { ...baseRatchet, ratchetId: "bad-4", title: "   " },
      ],
    });
    assert.equal(badPath.ok, false);
    if (!badPath.ok) {
      assert.ok(badPath.errors.some((e) => e.code === "invalid_timestamp"));
      assert.equal(
        badPath.errors.filter((e) => e.code === "invalid_target_path").length,
        3,
      );
      assert.ok(badPath.errors.some((e) => e.code === "invalid_field"));
    }
  });

  it("createRetroOutputs produces strictly separated Path 1 and Path 2 bundle with redacted Markdown summary", () => {
    const res = createRetroOutputs({
      runId: "run-42",
      specId: "spec-1",
      createdAt: "2026-12-04T15:00:00.000Z",
      codeCorrectionInputs: [
        {
          ticketKey: "retro-fix-1",
          action: "fix",
          title: "Fix edge handling",
          parentTicketId: "T-1",
          parentPrNumber: 12,
          landedSha: SHA_2,
          incidentSummary: "Edge case missed in PR #12",
          acceptanceCriteria: ["Handle edge case cleanly"],
        },
      ],
      ratchetInputs: [
        {
          ratchetId: "ratchet-edge-test",
          target: "standard_or_test",
          title: "Require boundary case test",
          ruleChange: "Every parser must have empty/malformed boundary tests.",
          linkedIncident: "run-42 / T-1 / PR #12",
          scope: "All parser modules",
          conflictReview: "Consistent with ub-mode Boundary Discipline",
          rollbackCondition: "Revert if superseded by automated fuzz harness",
        },
      ],
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.output.strictPathSeparation, true);
    assert.equal(res.output.codeCorrectionTickets.length, 1);
    assert.equal(res.output.governanceRatchets.length, 1);
    assert.ok(res.output.summaryMarkdown.includes("## Path 1: Product Code Correction Tickets"));
    assert.ok(res.output.summaryMarkdown.includes("## Path 2: Governance Ratchets (Future Runs Only)"));

    // Failing ONLY Path 1 while Path 2 is valid must fail createRetroOutputs
    const onlyPath1Fails = createRetroOutputs({
      runId: "run-42",
      specId: "spec-1",
      createdAt: "2026-12-04T15:00:00.000Z",
      codeCorrectionInputs: [
        {
          ticketKey: "bad-no-prov",
          action: "fix",
          title: "Missing prov",
          parentTicketId: "T-1",
          incidentSummary: "Broken",
          acceptanceCriteria: ["Fix"],
        },
      ],
      ratchetInputs: [],
    });
    assert.equal(onlyPath1Fails.ok, false);
    if (!onlyPath1Fails.ok) {
      assert.ok(onlyPath1Fails.errors.some((e) => e.code === "missing_provenance"));
    }
  });

  it("rejects non-record drafts and malformed field types at runtime without unsafe type casts", () => {
    const nonRecordCode = createCodeCorrectionTickets({
      runId: "run-42",
      specId: "spec-1",
      drafts: [
        null,
        42,
        ["not-a-plain-object"],
        {
          ticketKey: "missing-ac",
          action: "fix",
          title: "Missing acceptance criteria",
          parentTicketId: "T-1",
          parentPrNumber: 12,
          incidentSummary: "Broke",
          labels: "not-an-array",
        },
        {
          ticketKey: "bad-label-entry",
          action: "fix",
          title: "Non-string label entry",
          parentTicketId: "T-1",
          parentPrNumber: 12,
          incidentSummary: "Broke",
          acceptanceCriteria: ["Valid criterion"],
          labels: ["ok", 123],
        },
      ],
    });
    assert.equal(nonRecordCode.ok, false);
    if (!nonRecordCode.ok) {
      assert.ok(
        nonRecordCode.errors.some(
          (e) => e.code === "invalid_field" && e.field === "codeCorrectionInputs[0]",
        ),
      );
      assert.ok(
        nonRecordCode.errors.some(
          (e) => e.code === "invalid_field" && e.field === "codeCorrectionInputs[1]",
        ),
      );
      assert.ok(
        nonRecordCode.errors.some(
          (e) => e.code === "invalid_field" && e.field === "codeCorrectionInputs[2]",
        ),
      );
      assert.ok(
        nonRecordCode.errors.some(
          (e) =>
            e.code === "invalid_field" &&
            e.field === "codeCorrectionInputs[3].acceptanceCriteria",
        ),
      );
      assert.ok(
        nonRecordCode.errors.some(
          (e) =>
            e.code === "invalid_field" &&
            e.field === "codeCorrectionInputs[3].labels",
        ),
      );
      assert.ok(
        nonRecordCode.errors.some(
          (e) =>
            e.code === "invalid_field" &&
            e.field === "codeCorrectionInputs[4].labels",
        ),
      );
    }

    const nonRecordRatchet = draftGovernanceRatchets({
      effectiveAfterIso: "2026-12-04T15:00:00.000Z",
      drafts: [
        null,
        "primitive",
        ["array"],
        {
          ratchetId: "bad-path-type",
          target: "glossary",
          targetPath: 123,
          title: "Invalid target path type",
          ruleChange: "Rule text",
          linkedIncident: "run-42",
          scope: "all",
          conflictReview: "none",
          rollbackCondition: "revert",
        },
      ],
    });
    assert.equal(nonRecordRatchet.ok, false);
    if (!nonRecordRatchet.ok) {
      assert.ok(
        nonRecordRatchet.errors.some(
          (e) => e.code === "invalid_field" && e.field === "ratchetInputs[0]",
        ),
      );
      assert.ok(
        nonRecordRatchet.errors.some(
          (e) => e.code === "invalid_field" && e.field === "ratchetInputs[1]",
        ),
      );
      assert.ok(
        nonRecordRatchet.errors.some(
          (e) => e.code === "invalid_field" && e.field === "ratchetInputs[2]",
        ),
      );
      assert.ok(
        nonRecordRatchet.errors.some(
          (e) =>
            e.code === "invalid_target_path" &&
            e.field === "ratchetInputs[3].targetPath",
        ),
      );
    }
  });
});

describe("ADR supersede protocol & future-runs-only Ratchet isolation", () => {
  it("supersedes an accepted ADR on disk (creating numbered ADR with supersedes + marking old ADR superseded with superseded_by) idempotently", () => {
    const repoDir = createTempDir("linear-retro-repo-");
    try {
      const adrDir = join(repoDir, "docs", "adr");
      mkdirSync(adrDir, { recursive: true });
      const adr1 = "---\nstatus: accepted\n---\n\n# Transport\n\nBody 1.\n";
      const adr2 =
        "---\nstatus: accepted\n---\n\n# Per-Ticket PR Merge Gate\n\nOriginal ADR-0002 body.\n";
      writeFileSync(join(adrDir, "0001-transport.md"), adr1, "utf8");
      writeFileSync(join(adrDir, "0002-merge-gate.md"), adr2, "utf8");
      writeFileSync(join(repoDir, "GLOSSARY.md"), "# Glossary\n", "utf8");

      const drafted = draftGovernanceRatchets({
        effectiveAfterIso: "2026-12-04T15:00:00.000Z",
        drafts: [
          {
            ratchetId: "ratchet-adr-0003",
            target: "adr",
            title: "Require Clean Verification Hash Proof",
            adrSlug: "require-clean-verification-hash-proof",
            ruleChange: "Merge Gate must verify Verifier checkoutSha against exact PR headSha.",
            linkedIncident: "run-42 / T-1 / PR #12",
            scope: "All future Linear Mode runs",
            conflictReview: "Supersedes ADR-0002 merge verification section",
            rollbackCondition: "Revert if replaced by signed CI attestation",
            supersedesAdr: "0002-merge-gate.md",
          },
          {
            ratchetId: "ratchet-glossary-1",
            target: "glossary",
            title: "Define Clean Checkout Proof",
            ruleChange: "**Clean Checkout Proof**: Detached worktree SHA verification record.",
            linkedIncident: "run-42 / T-1",
            scope: "GLOSSARY.md",
            conflictReview: "No conflicting glossary term",
            rollbackCondition: "Revert if merged into Verification definition",
          },
        ],
      });
      assert.equal(drafted.ok, true);
      if (!drafted.ok) return;

      const adrRatchet = assertDefined(drafted.ratchets[0]);
      const applied = applyRatchetToRepo({ repoDir, ratchet: adrRatchet });
      assert.equal(applied.ok, true);
      if (!applied.ok) return;

      assert.equal(applied.changed, true);
      assert.equal(applied.newAdrFilename, "0003-require-clean-verification-hash-proof.md");
      assert.equal(applied.supersededAdrFilename, "0002-merge-gate.md");

      const newAdrContent = readFileSync(assertDefined(applied.createdPath), "utf8");
      assert.ok(newAdrContent.includes("status: accepted"));
      assert.ok(newAdrContent.includes("supersedes: 0002-merge-gate.md"));
      assert.ok(newAdrContent.includes("ratchet_id: ratchet-adr-0003"));
      assert.ok(newAdrContent.includes("Linked Incident**: run-42 / T-1 / PR #12"));
      assert.ok(newAdrContent.includes("Rollback Condition**: Revert if replaced by signed CI attestation"));

      const oldAdrContent = readFileSync(join(adrDir, "0002-merge-gate.md"), "utf8");
      assert.ok(
        oldAdrContent.startsWith(
          "---\nstatus: superseded\nsuperseded_by: 0003-require-clean-verification-hash-proof.md\n---\n",
        ),
      );
      assert.ok(!oldAdrContent.includes("status: accepted"));
      assert.ok(oldAdrContent.includes("Original ADR-0002 body."));

      // Re-applying the SAME Ratchet must be idempotent
      const repeat = applyRatchetToRepo({ repoDir, ratchet: adrRatchet });
      assert.equal(repeat.ok, true);
      if (repeat.ok) {
        assert.equal(repeat.changed, false);
        assert.equal(repeat.newAdrFilename, "0003-require-clean-verification-hash-proof.md");
      }

      // Attempting to supersede an already-superseded ADR with a DIFFERENT Ratchet fails cleanly
      const conflictDraft = draftGovernanceRatchets({
        effectiveAfterIso: "2026-12-04T16:00:00.000Z",
        drafts: [
          {
            ratchetId: "ratchet-adr-conflict",
            target: "adr",
            title: "Conflicting supersede",
            ruleChange: "Should fail",
            linkedIncident: "run-43",
            scope: "All runs",
            conflictReview: "Attempt to supersede old ADR again",
            rollbackCondition: "N/A",
            supersedesAdr: "0002-merge-gate.md",
          },
        ],
      });
      assert.equal(conflictDraft.ok, true);
      if (conflictDraft.ok) {
        const conflictRes = applyRatchetToRepo({
          repoDir,
          ratchet: assertDefined(conflictDraft.ratchets[0]),
        });
        assert.equal(conflictRes.ok, false);
        if (!conflictRes.ok) {
          assert.equal(conflictRes.code, "adr_not_accepted");
        }
      }

      // Applying non-ADR Ratchet appends idempotently to GLOSSARY.md
      const glossaryRatchet = assertDefined(drafted.ratchets[1]);
      const glossFirst = applyRatchetToRepo({ repoDir, ratchet: glossaryRatchet });
      assert.equal(glossFirst.ok, true);
      if (glossFirst.ok) {
        assert.equal(glossFirst.changed, true);
      }
      const glossText = readFileSync(join(repoDir, "GLOSSARY.md"), "utf8");
      assert.ok(glossText.includes("Clean Checkout Proof"));
      assert.ok(glossText.includes("linear-mode:ratchet-id=ratchet-glossary-1"));

      const glossRepeat = applyRatchetToRepo({ repoDir, ratchet: glossaryRatchet });
      assert.equal(glossRepeat.ok, true);
      if (glossRepeat.ok) {
        assert.equal(glossRepeat.changed, false);
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("repairs crash-halfway-through ADR supersede when new ADR already exists but old ADR is still accepted", () => {
    const repoDir = createTempDir("linear-retro-crash-adr-");
    try {
      const adrDir = join(repoDir, "docs", "adr");
      mkdirSync(adrDir, { recursive: true });
      const oldAdrPath = join(adrDir, "0002-merge-gate.md");
      const prewrittenNewAdrPath = join(adrDir, "0003-crash-recovered-rule.md");
      writeFileSync(
        oldAdrPath,
        [
          "---",
          "status: accepted",
          "---",
          "",
          "# Merge Gate",
          "",
          "Still accepted before crash recovery; example prose mentions:",
          "status: superseded",
          "superseded_by: 0003-crash-recovered-rule.md",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        prewrittenNewAdrPath,
        [
          "---",
          "status: accepted",
          "supersedes: 0002-merge-gate.md",
          "ratchet_id: ratchet-crash-adr",
          "---",
          "",
          "<!-- linear-mode:ratchet-id=ratchet-crash-adr -->",
          "",
          "# Crash Recovered Rule",
          "",
        ].join("\n"),
        "utf8",
      );

      const drafted = draftGovernanceRatchets({
        effectiveAfterIso: "2026-12-04T15:00:00.000Z",
        drafts: [
          {
            ratchetId: "ratchet-crash-adr",
            target: "adr",
            title: "Crash Recovered Rule",
            adrSlug: "crash-recovered-rule",
            ruleChange: "Ensure crash recovery completes old ADR supersede.",
            linkedIncident: "run-50 / T-1",
            scope: "All future runs",
            conflictReview: "Supersedes ADR-0002 cleanly",
            rollbackCondition: "Revert if replaced by transactional ADR store",
            supersedesAdr: "0002-merge-gate.md",
          },
        ],
      });
      assert.equal(drafted.ok, true);
      if (!drafted.ok) return;
      const ratchet = assertDefined(drafted.ratchets[0]);

      // First retry after mid-write crash MUST repair old ADR and return changed: true
      const recovered = applyRatchetToRepo({ repoDir, ratchet });
      assert.equal(recovered.ok, true);
      if (!recovered.ok) return;
      assert.equal(recovered.changed, true);
      assert.equal(recovered.newAdrFilename, "0003-crash-recovered-rule.md");
      assert.equal(recovered.supersededAdrFilename, "0002-merge-gate.md");
      assert.equal(recovered.updatedPath, oldAdrPath);

      const repairedOldAdr = readFileSync(oldAdrPath, "utf8");
      assert.ok(repairedOldAdr.includes("status: superseded"));
      assert.ok(repairedOldAdr.includes("superseded_by: 0003-crash-recovered-rule.md"));
      assert.ok(!repairedOldAdr.includes("status: accepted"));

      // Subsequent retry when BOTH files are in final idempotent state returns changed: false
      const idempotent = applyRatchetToRepo({ repoDir, ratchet });
      assert.equal(idempotent.ok, true);
      if (!idempotent.ok) return;
      assert.equal(idempotent.changed, false);
      assert.equal(idempotent.newAdrFilename, "0003-crash-recovered-rule.md");
      assert.equal(idempotent.supersededAdrFilename, "0002-merge-gate.md");

      // If old ADR has no frontmatter or was superseded by a DIFFERENT ADR, fail cleanly
      writeFileSync(
        oldAdrPath,
        "---\nstatus: superseded\nsuperseded_by: 9999-other.md\n---\n\n# Merge Gate\n",
        "utf8",
      );
      const conflictRecovery = applyRatchetToRepo({ repoDir, ratchet });
      assert.equal(conflictRecovery.ok, false);
      if (!conflictRecovery.ok) {
        assert.equal(conflictRecovery.code, "adr_not_accepted");
      }

      // If old ADR has no frontmatter at all -> fail cleanly
      writeFileSync(oldAdrPath, "# No Frontmatter\n", "utf8");
      const noFmRecovery = applyRatchetToRepo({ repoDir, ratchet });
      assert.equal(noFmRecovery.ok, false);
      if (!noFmRecovery.ok) {
        assert.equal(noFmRecovery.code, "adr_not_accepted");
      }

      // If old ADR file is missing -> adr_not_found
      rmSync(oldAdrPath);
      const missingRecovery = applyRatchetToRepo({ repoDir, ratchet });
      assert.equal(missingRecovery.ok, false);
      if (!missingRecovery.ok) {
        assert.equal(missingRecovery.code, "adr_not_found");
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("enforces future-runs-only isolation so active in-flight frozen snapshots are strictly unaffected", () => {
    const drafted = draftGovernanceRatchets({
      effectiveAfterIso: "2026-12-04T15:00:00.000Z",
      drafts: [
        {
          ratchetId: "ratchet-future-only",
          target: "playbook_or_model",
          title: "Tighten reviewer prompt",
          ruleChange: "Add extra security checklist item.",
          linkedIncident: "run-42 / T-1",
          scope: "All future runs",
          conflictReview: "No conflict with existing playbooks",
          rollbackCondition: "Revert if false positives exceed 10%",
        },
      ],
    });
    assert.equal(drafted.ok, true);
    if (!drafted.ok) return;
    const ratchet = assertDefined(drafted.ratchets[0]);

    // In-flight run frozen BEFORE Ratchet -> strictly unaffected
    assert.equal(
      isRatchetApplicableToRun(ratchet, { frozenAt: "2026-12-04T14:59:59.000Z" }),
      false,
    );
    // In-flight run frozen AT exact Ratchet creation timestamp -> strictly unaffected
    assert.equal(
      isRatchetApplicableToRun(ratchet, { frozenAt: "2026-12-04T15:00:00.000Z" }),
      false,
    );
    // New run starting AFTER Ratchet -> applies
    assert.equal(
      isRatchetApplicableToRun(ratchet, { frozenAt: "2026-12-04T15:00:01.000Z" }),
      true,
    );
    // New run explicitly pinning an older ratchet set -> does NOT apply
    assert.equal(
      isRatchetApplicableToRun(ratchet, {
        frozenAt: "2026-12-04T16:00:00.000Z",
        pinnedRatchetVersions: ["other-ratchet@abc"],
      }),
      false,
    );
    // New run explicitly pinning this ratchet version -> applies
    assert.equal(
      isRatchetApplicableToRun(ratchet, {
        frozenAt: "2026-12-04T16:00:00.000Z",
        pinnedRatchetVersions: [ratchet.ratchetVersion],
      }),
      true,
    );
    // Invalid timestamps fail closed
    assert.equal(
      isRatchetApplicableToRun(ratchet, { frozenAt: "invalid-date" }),
      false,
    );

    const filteredInFlight = filterApplicableRatchetsForRun([ratchet], {
      frozenAt: "2026-12-04T14:00:00.000Z",
    });
    assert.equal(filteredInFlight.length, 0);
    const filteredFuture = filterApplicableRatchetsForRun([ratchet], {
      frozenAt: "2026-12-04T16:00:00.000Z",
    });
    assert.equal(filteredFuture.length, 1);
  });
});

function createCapturedIo(overrides: Partial<CliIo> = {}) {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const io: CliIo = {
    stdout: (text) => stdoutChunks.push(text),
    stderr: (text) => stderrChunks.push(text),
    ...overrides,
  };
  return {
    io,
    getStdout: () => stdoutChunks.join(""),
    getStderr: () => stderrChunks.join(""),
  };
}

describe("CLI dispatcher (src/cli.ts)", () => {
  it("dispatches help and rejects unknown commands or malformed flags", async () => {
    const helpCap = createCapturedIo();
    const helpRes = await runCli(["help"], helpCap.io);
    assert.equal(helpRes.exitCode, 0);
    assert.equal(helpRes.command, "help");
    assert.ok(helpCap.getStdout().includes("setup"));
    assert.ok(helpCap.getStdout().includes("sync-hosts"));
    assert.ok(helpCap.getStdout().includes("preflight"));
    assert.ok(helpCap.getStdout().includes("--trusted-parent"));
    assert.ok(helpCap.getStdout().includes("merge-gate"));
    assert.ok(helpCap.getStdout().includes("audit-digest"));
    assert.ok(helpCap.getStdout().includes("retro"));

    // Executable bin/linear-mode.ts entrypoint works via node
    const binPath = resolve(process.cwd(), "bin", "linear-mode.ts");
    const binHelp = execFileSync(process.execPath, [binPath, "help"], {
      encoding: "utf8",
    });
    assert.ok(binHelp.includes("sync-hosts"));
    assert.ok(binHelp.includes("merge-gate"));

    // Default process IO on runCli(argv) works for stdout and stderr
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    let capturedDefaultOut = "";
    let capturedDefaultErr = "";
    process.stdout.write = createWriteCapture((text) => {
      capturedDefaultOut += text;
    });
    process.stderr.write = createWriteCapture((text) => {
      capturedDefaultErr += text;
    });
    try {
      const defHelp = await runCli(["help"]);
      assert.equal(defHelp.exitCode, 0);
      assert.ok(capturedDefaultOut.includes("linear-mode CLI"));
      const defUnknown = await runCli(["unknown-default-io"]);
      assert.equal(defUnknown.exitCode, 1);
      assert.ok(capturedDefaultErr.includes("Unknown command"));
    } finally {
      process.stdout.write = origStdoutWrite;
      process.stderr.write = origStderrWrite;
    }

    const emptyCap = createCapturedIo();
    const emptyRes = await runCli([], emptyCap.io);
    assert.equal(emptyRes.exitCode, 0);
    assert.equal(emptyRes.command, "help");

    const unknownCap = createCapturedIo();
    const unknownRes = await runCli(["bogus"], unknownCap.io);
    assert.equal(unknownRes.exitCode, 1);
    assert.equal(unknownRes.command, "bogus");
    assert.ok(unknownCap.getStderr().includes("Unknown command"));

    const badFlagCap = createCapturedIo();
    const badFlagRes = await runCli(["retro", "--state-root"], badFlagCap.io);
    assert.equal(badFlagRes.exitCode, 1);
    assert.ok(badFlagCap.getStderr().includes("Missing value for flag"));
  });

  it("executes setup subcommand with injectable liveCommandRunner, override JSON, and failure paths", async () => {
    const tempDir = createTempDir("linear-cli-setup-");
    try {
      const globalPath = join(tempDir, "global.json");
      const repoPath = join(tempDir, "repo.json");
      const overridePath = join(tempDir, "override.json");
      writeFileSync(
        overridePath,
        JSON.stringify({
          redLine: { additionalProtectedPaths: ["secrets/**"] },
        }),
        "utf8",
      );

      const probeRunner = makeSetupCliProbeRunner({
        codex: { path: "/usr/bin/codex", version: "0.1.0" },
        claude: { path: "/usr/bin/claude", version: "1.0.0" },
      });
      const cap = createCapturedIo({ liveCommandRunner: probeRunner });
      const res = await runCli(
        [
          "setup",
          "--global-config",
          globalPath,
          "--repo-config",
          repoPath,
          "--override",
          overridePath,
          "--json",
        ],
        cap.io,
      );
      assert.equal(res.exitCode, 0);
      assert.equal(existsSync(globalPath), true);
      assert.equal(existsSync(repoPath), true);
      const parsed = parseJsonRecord(cap.getStdout());
      assert.equal(parsed.ok, true);
      assert.ok(Array.isArray(parsed.detectedClis));
      assert.equal(parsed.detectedClis.length, 2);

      // Text mode without override
      const textCap = createCapturedIo({ liveCommandRunner: probeRunner });
      const textRes = await runCli(["setup"], textCap.io);
      assert.equal(textRes.exitCode, 0);
      assert.ok(
        textCap
          .getStdout()
          .includes(
            "Detected CLIs: claude (Claude Code), codex (Codex CLI)",
          ),
      );

      // Text mode with multi-model CLI
      const agyCap = createCapturedIo({
        liveCommandRunner: makeSetupCliProbeRunner({
          agy: { path: "/usr/local/bin/agy", version: "1.5.26" },
        }),
      });
      const agyRes = await runCli(["setup"], agyCap.io);
      assert.equal(agyRes.exitCode, 0);
      assert.ok(
        agyCap
          .getStdout()
          .includes("Detected CLIs: agy (Antigravity CLI, multi-model)"),
      );

      // No CLIs detected -> exit 1
      const noCliCap = createCapturedIo({
        liveCommandRunner: makeSetupCliProbeRunner({}),
      });
      const noCliRes = await runCli(["setup"], noCliCap.io);
      assert.equal(noCliRes.exitCode, 1);
      assert.ok(noCliCap.getStderr().includes("no_agent_cli_detected"));

      // Bad override file -> exit 1
      const badOverrideCap = createCapturedIo({ liveCommandRunner: probeRunner });
      const badOverrideRes = await runCli(
        ["setup", "--override", join(tempDir, "missing.json")],
        badOverrideCap.io,
      );
      assert.equal(badOverrideRes.exitCode, 1);
      assert.ok(badOverrideCap.getStderr().includes("Failed to read"));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("executes preflight, audit-digest, and retro subcommands via stateless modules", async () => {
    const tempDir = createTempDir("linear-cli-run-");
    const gitRepo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const worktreeParent = join(tempDir, "worktrees");
      const skillsDir = join(tempDir, "skills");
      mkdirSync(worktreeParent, { recursive: true });
      for (const skill of DEFAULT_REQUIRED_SKILLS) {
        const dir = join(skillsDir, skill);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "SKILL.md"),
          `---\nname: ${skill}\nversion: 1.0.0-${skill}\n---\n`,
          "utf8",
        );
      }
      execFileSync("git", ["checkout", "-b", "develop"], {
        cwd: gitRepo.workDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      gitRepo.push("develop");

      const configPath = join(tempDir, "config.json");
      const config = buildDefaultConfigFromClis([
        { cli: "codex", path: "/usr/bin/codex", vendor: "openai", defaultModel: "gpt-5.4" },
        { cli: "claude", path: "/usr/bin/claude", vendor: "anthropic", defaultModel: "claude-opus-4-6" },
      ]);
      saveConfigIdempotent(configPath, config);

      const preflightCap = createCapturedIo({
        env: { GH_TOKEN: "ghp_validtoken1234567890", HOME: tempDir },
        liveCommandRunner: makeLocalPreflightCliRunner("ready"),
      });
      const preflightRes = await runCli(
        [
          "preflight",
          "--repo-dir",
          gitRepo.workDir,
          "--repo-id",
          "owner/smoke",
          "--base-branch",
          "develop",
          "--config",
          configPath,
          "--worktree-parent",
          worktreeParent,
          "--trusted-parent",
          worktreeParent,
          "--skills-dir",
          skillsDir,
        ],
        preflightCap.io,
      );
      assert.equal(preflightRes.exitCode, 0);
      assert.ok(preflightCap.getStdout().includes("Preflight status: ready"));

      // Missing required flags (all missing, missing only --config, missing only --worktree-parent) -> exit 1
      for (const badArgs of [
        ["preflight"],
        ["preflight", "--repo-id", "o/r", "--worktree-parent", worktreeParent],
        ["preflight", "--repo-id", "o/r", "--config", configPath],
      ]) {
        const badPreCap = createCapturedIo();
        const badPreRes = await runCli(badArgs, badPreCap.io);
        assert.equal(badPreRes.exitCode, 1);
        assert.match(
          badPreCap.getStderr(),
          /Missing required flag --(?:repo-id|config|worktree-parent)/,
        );
      }

      // Seed digest & run audit-digest and retro commands
      const stateRoot = join(tempDir, "state");
      const seeded = seedRunWithLedgerAndDigest({
        stateRoot,
        runId: "run-cli-1",
        specId: "spec-cli",
        generatedAt: "2026-12-04T15:00:00.000Z",
        landedSha: SHA_2,
        prNumber: 21,
      });

      const digestCap = createCapturedIo();
      const digestRes = await runCli(
        ["audit-digest", "--input", seeded.savedPath],
        digestCap.io,
      );
      assert.equal(digestRes.exitCode, 0);
      assert.ok(digestCap.getStdout().includes("# Audit Digest — spec-cli"));
      assert.ok(digestCap.getStdout().includes("PR #21"));

      const digestByRunCap = createCapturedIo();
      const digestByRunRes = await runCli(
        ["audit-digest", "--state-root", stateRoot, "--run-id", "run-cli-1", "--json"],
        digestByRunCap.io,
      );
      assert.equal(digestByRunRes.exitCode, 0);
      const digestJson = parseJsonRecord(digestByRunCap.getStdout());
      assert.equal(digestJson.runId, "run-cli-1");

      const retroCap = createCapturedIo();
      const retroRes = await runCli(
        ["retro", "--state-root", stateRoot, "--spec-id", "spec-cli"],
        retroCap.io,
      );
      assert.equal(retroRes.exitCode, 0);
      assert.ok(retroCap.getStdout().includes("# Linear Retro Inspection — spec-cli (run-cli-1)"));

      const retroJsonCap = createCapturedIo();
      const retroJsonRes = await runCli(
        ["retro", "--state-root", stateRoot, "--run-id", "run-cli-1", "--json"],
        retroJsonCap.io,
      );
      assert.equal(retroJsonRes.exitCode, 0);
      const retroJson = parseJsonRecord(retroJsonCap.getStdout());
      assert.equal(retroJson.specId, "spec-cli");

      const retroMissingCap = createCapturedIo();
      const retroMissingRes = await runCli(
        ["retro", "--state-root", stateRoot, "--spec-id", "missing-spec"],
        retroMissingCap.io,
      );
      assert.equal(retroMissingRes.exitCode, 1);
      assert.ok(retroMissingCap.getStderr().includes("run_not_found"));
    } finally {
      gitRepo.cleanup();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("executes sync-hosts and merge-gate subcommands, requires --trusted-parent for live preflight, and handles non-Error throws", async () => {
    const tempDir = createTempDir("linear-cli-guardrails-");
    try {
      const configPath = join(tempDir, "config.json");
      const repoRoot = join(tempDir, "host-repo");
      mkdirSync(repoRoot, { recursive: true });
      const config = buildDefaultConfigFromClis([
        { cli: "codex", path: "/usr/bin/codex", vendor: "openai", defaultModel: "gpt-5.4" },
        { cli: "claude", path: "/usr/bin/claude", vendor: "anthropic", defaultModel: "claude-opus-4-6" },
      ]);
      saveConfigIdempotent(configPath, config);

      // sync-hosts text + json + idempotent repeat
      const syncCap = createCapturedIo();
      const syncRes = await runCli(
        [
          "sync-hosts",
          "--config",
          configPath,
          "--repo-root",
          repoRoot,
          "--hosts",
          "claude-code, cursor",
        ],
        syncCap.io,
      );
      assert.equal(syncRes.exitCode, 0);
      assert.ok(syncCap.getStdout().includes("Synced 4 file(s)"));
      assert.ok(syncCap.getStdout().includes("changed: true"));
      assert.equal(existsSync(join(repoRoot, ".claude/linear-mode-rules.md")), true);

      const syncRepeatCap = createCapturedIo();
      const syncRepeatRes = await runCli(
        [
          "sync-hosts",
          "--config",
          configPath,
          "--repo-root",
          repoRoot,
          "--hosts",
          "claude-code,cursor",
          "--json",
        ],
        syncRepeatCap.io,
      );
      assert.equal(syncRepeatRes.exitCode, 0);
      const syncJson = parseJsonRecord(syncRepeatCap.getStdout());
      assert.equal(syncJson.changed, false);
      assert.deepEqual(syncJson.hosts, ["claude-code", "cursor"]);

      // sync-hosts missing flags, invalid config, invalid host
      for (const badSyncArgs of [
        ["sync-hosts"],
        ["sync-hosts", "--config", configPath, "--hosts", "claude-code"],
        ["sync-hosts", "--config", configPath, "--repo-root", repoRoot],
      ]) {
        const cap = createCapturedIo();
        const res = await runCli(badSyncArgs, cap.io);
        assert.equal(res.exitCode, 1);
        assert.match(
          cap.getStderr(),
          /Missing required flag --(?:config|repo-root|hosts)/,
        );
      }

      const badHostCap = createCapturedIo();
      const badHostRes = await runCli(
        [
          "sync-hosts",
          "--config",
          configPath,
          "--repo-root",
          repoRoot,
          "--hosts",
          "windsurf",
        ],
        badHostCap.io,
      );
      assert.equal(badHostRes.exitCode, 1);
      assert.ok(badHostCap.getStderr().includes("Host sync failed"));

      const badSyncCfgPath = join(tempDir, "bad-sync-cfg.json");
      writeFileSync(badSyncCfgPath, "{invalid", "utf8");
      const badSyncCfgCap = createCapturedIo();
      const badSyncCfgRes = await runCli(
        [
          "sync-hosts",
          "--config",
          badSyncCfgPath,
          "--repo-root",
          repoRoot,
          "--hosts",
          "claude-code",
        ],
        badSyncCfgCap.io,
      );
      assert.equal(badSyncCfgRes.exitCode, 1);
      assert.ok(badSyncCfgCap.getStderr().includes("Invalid config file"));

      // merge-gate against seeded checkpoint & Run Ledger
      const stateRoot = join(tempDir, "mg-state");
      seedRunWithLedgerAndDigest({
        stateRoot,
        runId: "run-mg-1",
        specId: "spec-mg",
        generatedAt: "2026-12-04T15:00:00.000Z",
        landedSha: SHA_2,
        prNumber: 33,
        withLedger: true,
      });

      const validMgPayload = {
        expectedEpoch: 1,
        candidate: {
          runId: "run-mg-1",
          ticketId: "T-1",
          round: 1,
          expectedHeadSha: SHA_2,
          expectedBaseBranch: "main",
          expectedBaseRefOid: SHA_1,
        },
        pr: {
          prNumber: 33,
          headBranch: "feat/t-1",
          headSha: SHA_2,
          baseBranch: "main",
          baseRefOid: SHA_1,
          state: "OPEN",
          mergeable: true,
          checks: [{ name: "ci/test", conclusion: "success", trustedSource: true }],
        },
        ci: { mode: "required_checks", requiredChecks: ["ci/test"] },
        redLine: {
          policy: DEFAULT_RED_LINE_POLICY,
          changeset: [{ path: "src/app.ts", status: "modified" }],
        },
      };
      const mgInputPath = join(tempDir, "merge-gate-input.json");
      writeFileSync(mgInputPath, JSON.stringify(validMgPayload), "utf8");

      const mgOkCap = createCapturedIo();
      const mgOkRes = await runCli(
        ["merge-gate", "--input", mgInputPath, "--state-root", stateRoot],
        mgOkCap.io,
      );
      assert.equal(mgOkRes.exitCode, 0);
      assert.ok(mgOkCap.getStdout().includes("Merge Gate ALLOWED"));
      assert.ok(mgOkCap.getStdout().includes("PR #33"));
      assert.ok(mgOkCap.getStdout().includes(`head=${SHA_2.slice(0, 12)}`));

      const mgJsonCap = createCapturedIo({ env: { LINEAR_MODE_STATE_DIR: stateRoot } });
      const mgJsonRes = await runCli(
        ["merge-gate", "--input", mgInputPath, "--json"],
        mgJsonCap.io,
      );
      assert.equal(mgJsonRes.exitCode, 0);
      const mgJson = parseJsonRecord(mgJsonCap.getStdout());
      assert.equal(mgJson.allowed, true);
      assert.equal(mgJson.leaseEpoch, 1);

      // Stale lease epoch -> rejected exit 1
      const staleMgPath = join(tempDir, "merge-gate-stale.json");
      writeFileSync(
        staleMgPath,
        JSON.stringify({ ...validMgPayload, expectedEpoch: 2 }),
        "utf8",
      );
      const mgStaleCap = createCapturedIo();
      const mgStaleRes = await runCli(
        ["merge-gate", "--input", staleMgPath, "--state-root", stateRoot],
        mgStaleCap.io,
      );
      assert.equal(mgStaleRes.exitCode, 1);
      assert.ok(mgStaleCap.getStdout().includes("Merge Gate REJECTED (stale_lease_epoch)"));

      // Active circuit breaker passed in input -> rejected exit 1
      const breakerMgPath = join(tempDir, "merge-gate-breaker.json");
      writeFileSync(
        breakerMgPath,
        JSON.stringify({
          ...validMgPayload,
          circuitBreakers: [{ active: true, scope: "run", reason: "halted" }],
        }),
        "utf8",
      );
      const mgBreakerCap = createCapturedIo();
      const mgBreakerRes = await runCli(
        ["merge-gate", "--input", breakerMgPath, "--state-root", stateRoot, "--json"],
        mgBreakerCap.io,
      );
      assert.equal(mgBreakerRes.exitCode, 1);
      assert.equal(
        parseJsonRecord(mgBreakerCap.getStdout()).code,
        "circuit_breaker_active",
      );

      // merge-gate missing flags, bad JSON, malformed input schema, and missing checkpoint
      const missingMgInputCap = createCapturedIo({ env: {} });
      const missingMgInputRes = await runCli(["merge-gate"], missingMgInputCap.io);
      assert.equal(missingMgInputRes.exitCode, 1);
      assert.ok(missingMgInputCap.getStderr().includes("Missing required flag --input"));

      const missingMgRootCap = createCapturedIo({ env: {} });
      const missingMgRootRes = await runCli(
        ["merge-gate", "--input", mgInputPath],
        missingMgRootCap.io,
      );
      assert.equal(missingMgRootRes.exitCode, 1);
      assert.ok(missingMgRootCap.getStderr().includes("merge-gate requires --state-root"));

      const missingFileCap = createCapturedIo();
      const missingFileRes = await runCli(
        ["merge-gate", "--input", join(tempDir, "no.json"), "--state-root", stateRoot],
        missingFileCap.io,
      );
      assert.equal(missingFileRes.exitCode, 1);
      assert.ok(missingFileCap.getStderr().includes("Failed to read JSON file"));

      for (const badPayload of [
        null,
        { ...validMgPayload, expectedEpoch: 0 },
        { ...validMgPayload, candidate: null },
        { ...validMgPayload, candidate: { ...validMgPayload.candidate, round: 0 } },
        { ...validMgPayload, pr: { ...validMgPayload.pr, checks: "bad" } },
        { ...validMgPayload, pr: { ...validMgPayload.pr, state: "DRAFT" } },
        { ...validMgPayload, pr: { ...validMgPayload.pr, mergeable: "yes" } },
        { ...validMgPayload, pr: { ...validMgPayload.pr, checks: [{ name: "ci", conclusion: "bad", trustedSource: true }] } },
        { ...validMgPayload, ci: { mode: "unknown" } },
        { ...validMgPayload, redLine: { policy: null, changeset: [] } },
        { ...validMgPayload, redLine: { policy: DEFAULT_RED_LINE_POLICY, changeset: [{ path: "a.ts", status: "renamed" }] } },
        { ...validMgPayload, circuitBreakers: "not-an-array" },
        { ...validMgPayload, circuitBreakers: [{ active: true, scope: "invalid", reason: "x" }] },
      ]) {
        const badPath = join(tempDir, "bad-mg-payload.json");
        writeFileSync(badPath, JSON.stringify(badPayload), "utf8");
        const cap = createCapturedIo();
        const res = await runCli(
          ["merge-gate", "--input", badPath, "--state-root", stateRoot],
          cap.io,
        );
        assert.equal(res.exitCode, 1);
        assert.ok(cap.getStderr().includes("Invalid merge-gate input"));
      }

      const missingCkptCap = createCapturedIo();
      const missingCkptRes = await runCli(
        ["merge-gate", "--input", mgInputPath, "--state-root", join(tempDir, "empty-state")],
        missingCkptCap.io,
      );
      assert.equal(missingCkptRes.exitCode, 1);
      assert.ok(missingCkptCap.getStderr().includes("Merge Gate evaluation failed"));

      // Live preflight WITHOUT --trusted-parent MUST fail with clear usage error
      const noTrustedCap = createCapturedIo({
        liveCommandRunner: makeLocalPreflightCliRunner("fail"),
      });
      const noTrustedRes = await runCli(
        [
          "preflight",
          "--repo-id",
          "o/r",
          "--config",
          configPath,
          "--worktree-parent",
          tempDir,
        ],
        noTrustedCap.io,
      );
      assert.equal(noTrustedRes.exitCode, 1);
      assert.ok(noTrustedCap.getStderr().includes("--trusted-parent"));

      // Unreadable/directory --override path is formatted cleanly via real filesystem error
      const overrideDir = join(tempDir, "override-dir");
      mkdirSync(overrideDir, { recursive: true });
      const unreadableOverrideCap = createCapturedIo({
        liveCommandRunner: makeSetupCliProbeRunner({
          codex: { path: "/usr/bin/codex" },
        }),
      });
      const unreadableOverrideRes = await runCli(
        ["setup", "--override", overrideDir],
        unreadableOverrideCap.io,
      );
      assert.equal(unreadableOverrideRes.exitCode, 1);
      assert.ok(
        unreadableOverrideCap.getStderr().includes("Failed to read JSON file"),
      );
      assert.ok(unreadableOverrideCap.getStderr().includes("EISDIR"));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("executes checkpoint (init, inspect, bump-epoch) and health subcommands with strict boundary validation", async () => {
    const tempDir = createTempDir("linear-cli-guardrails-");
    try {
      const helpCap = createCapturedIo();
      const helpRes = await runCli(["help"], helpCap.io);
      assert.equal(helpRes.exitCode, 0);
      assert.ok(helpCap.getStdout().includes("checkpoint"));
      assert.ok(helpCap.getStdout().includes("health"));

      const stateRoot = join(tempDir, "ckpt-state");

      // 1. checkpoint init (text + explicit tier)
      const initCap = createCapturedIo();
      const initRes = await runCli(
        [
          "checkpoint",
          "--state-root",
          stateRoot,
          "--run-id",
          "run-ckpt-1",
          "--action",
          "init",
          "--holder",
          "coord-primary",
        ],
        initCap.io,
      );
      assert.equal(initRes.exitCode, 0);
      assert.ok(initCap.getStdout().includes("run=run-ckpt-1"));
      assert.ok(initCap.getStdout().includes("epoch=1"));
      assert.ok(initCap.getStdout().includes("holder=coord-primary (primary)"));

      // Duplicate init fails cleanly
      const dupInitCap = createCapturedIo();
      const dupInitRes = await runCli(
        [
          "checkpoint",
          "--state-root",
          stateRoot,
          "--run-id",
          "run-ckpt-1",
          "--action",
          "init",
          "--holder",
          "coord-primary",
        ],
        dupInitCap.io,
      );
      assert.equal(dupInitRes.exitCode, 1);
      assert.ok(dupInitCap.getStderr().includes("Checkpoint init failed"));

      // 2. checkpoint inspect (JSON + text + env fallback)
      const inspectJsonCap = createCapturedIo({
        env: { LINEAR_MODE_STATE_DIR: stateRoot },
      });
      const inspectJsonRes = await runCli(
        ["checkpoint", "--run-id", "run-ckpt-1", "--action", "inspect", "--json"],
        inspectJsonCap.io,
      );
      assert.equal(inspectJsonRes.exitCode, 0);
      const inspected = parseJsonRecord(inspectJsonCap.getStdout());
      assert.equal(inspected.leaseEpoch, 1);
      assert.ok(isPlainRecord(inspected.coordinator));
      assert.equal(inspected.coordinator.holderId, "coord-primary");
      assert.equal(inspected.coordinator.tier, "primary");

      const inspectTextCap = createCapturedIo();
      const inspectTextRes = await runCli(
        [
          "checkpoint",
          "--state-root",
          stateRoot,
          "--run-id",
          "run-ckpt-1",
          "--action",
          "inspect",
        ],
        inspectTextCap.io,
      );
      assert.equal(inspectTextRes.exitCode, 0);
      assert.ok(inspectTextCap.getStdout().includes("epoch=1"));

      // 3. checkpoint bump-epoch (with --expected-epoch and default secondary tier, then explicit primary tier)
      const bumpCap = createCapturedIo();
      const bumpRes = await runCli(
        [
          "checkpoint",
          "--state-root",
          stateRoot,
          "--run-id",
          "run-ckpt-1",
          "--action",
          "bump-epoch",
          "--holder",
          "coord-secondary",
          "--expected-epoch",
          "1",
          "--json",
        ],
        bumpCap.io,
      );
      assert.equal(bumpRes.exitCode, 0);
      const bumped = parseJsonRecord(bumpCap.getStdout());
      assert.equal(bumped.leaseEpoch, 2);
      assert.ok(isPlainRecord(bumped.coordinator));
      assert.equal(bumped.coordinator.holderId, "coord-secondary");
      assert.equal(bumped.coordinator.tier, "secondary");

      const bumpPrimaryCap = createCapturedIo();
      const bumpPrimaryRes = await runCli(
        [
          "checkpoint",
          "--state-root",
          stateRoot,
          "--run-id",
          "run-ckpt-1",
          "--action",
          "bump-epoch",
          "--holder",
          "coord-primary-2",
          "--tier",
          "primary",
        ],
        bumpPrimaryCap.io,
      );
      assert.equal(bumpPrimaryRes.exitCode, 0);
      assert.ok(bumpPrimaryCap.getStdout().includes("epoch=3"));
      assert.ok(bumpPrimaryCap.getStdout().includes("holder=coord-primary-2 (primary)"));

      // Explicit --tier secondary accepted cleanly
      const bumpSecondaryCap = createCapturedIo();
      const bumpSecondaryRes = await runCli(
        [
          "checkpoint",
          "--state-root",
          stateRoot,
          "--run-id",
          "run-ckpt-1",
          "--action",
          "bump-epoch",
          "--holder",
          "coord-sec-2",
          "--tier",
          "secondary",
        ],
        bumpSecondaryCap.io,
      );
      assert.equal(bumpSecondaryRes.exitCode, 0);
      assert.ok(bumpSecondaryCap.getStdout().includes("epoch=4"));
      assert.ok(bumpSecondaryCap.getStdout().includes("holder=coord-sec-2 (secondary)"));

      // Stale --expected-epoch rejected cleanly
      const staleBumpCap = createCapturedIo();
      const staleBumpRes = await runCli(
        [
          "checkpoint",
          "--state-root",
          stateRoot,
          "--run-id",
          "run-ckpt-1",
          "--action",
          "bump-epoch",
          "--holder",
          "coord-stale",
          "--expected-epoch",
          "1",
        ],
        staleBumpCap.io,
      );
      assert.equal(staleBumpRes.exitCode, 1);
      assert.ok(staleBumpCap.getStderr().includes("Stale Lease Epoch"));

      // Missing/invalid checkpoint flags emit exact boundary validation errors
      const badCheckpointCases: readonly [readonly string[], string][] = [
        [["checkpoint"], "Missing required flag --run-id"],
        [["checkpoint", "--state-root", stateRoot], "Missing required flag --run-id"],
        [
          ["checkpoint", "--state-root", stateRoot, "--run-id", "run-ckpt-1"],
          "Missing required flag --action",
        ],
        [
          ["checkpoint", "--run-id", "run-ckpt-1", "--action", "inspect"],
          "checkpoint requires --state-root",
        ],
        [
          [
            "checkpoint",
            "--state-root",
            stateRoot,
            "--run-id",
            "run-ckpt-1",
            "--action",
            "delete",
          ],
          "Invalid --action",
        ],
        [
          [
            "checkpoint",
            "--state-root",
            stateRoot,
            "--run-id",
            "run-ckpt-1",
            "--action",
            "init",
          ],
          "checkpoint --action init requires --holder",
        ],
        [
          [
            "checkpoint",
            "--state-root",
            stateRoot,
            "--run-id",
            "run-ckpt-1",
            "--action",
            "bump-epoch",
          ],
          "checkpoint --action bump-epoch requires --holder",
        ],
        [
          [
            "checkpoint",
            "--state-root",
            stateRoot,
            "--run-id",
            "run-ckpt-1",
            "--action",
            "init",
            "--holder",
            "c1",
            "--tier",
            "tertiary",
          ],
          'Invalid --tier "tertiary"',
        ],
      ];
      for (const [badArgs, expectedErr] of badCheckpointCases) {
        const cap = createCapturedIo({ env: {} });
        const res = await runCli(badArgs, cap.io);
        assert.equal(res.exitCode, 1, `Expected exit 1 for ${badArgs.join(" ")}`);
        assert.ok(
          cap.getStderr().includes(expectedErr),
          `Expected stderr "${cap.getStderr()}" to include "${expectedErr}"`,
        );
      }

      // Inspect missing checkpoint -> exit 1
      const missingInspectCap = createCapturedIo();
      const missingInspectRes = await runCli(
        [
          "checkpoint",
          "--state-root",
          stateRoot,
          "--run-id",
          "run-missing",
          "--action",
          "inspect",
        ],
        missingInspectCap.io,
      );
      assert.equal(missingInspectRes.exitCode, 1);
      assert.ok(missingInspectCap.getStderr().includes("Checkpoint inspect failed"));

      // 4. health subcommand: healthy (0), soft_warning (0), hard_exhausted (1)
      const healthyPath = join(tempDir, "health-ok.json");
      writeFileSync(
        healthyPath,
        JSON.stringify({
          cli: "codex",
          state: "working",
          paneOutput: "Running unit tests...",
          elapsedSinceLastProgressMs: 1000,
          turnTimeoutMs: 60000,
        }),
        "utf8",
      );
      const healthyCap = createCapturedIo();
      const healthyRes = await runCli(["health", "--input", healthyPath], healthyCap.io);
      assert.equal(healthyRes.exitCode, 0);
      assert.ok(healthyCap.getStdout().includes("Agent health: healthy"));

      const softPath = join(tempDir, "health-soft.json");
      writeFileSync(
        softPath,
        JSON.stringify({
          cli: "claude",
          state: "working",
          paneOutput: "Context window is almost full",
          elapsedSinceLastProgressMs: 500,
          turnTimeoutMs: 60000,
          contextUsagePercent: 85,
          softWarningThresholdPercent: 80,
          canStillOutput: true,
        }),
        "utf8",
      );
      const softTextCap = createCapturedIo();
      const softTextRes = await runCli(["health", "--input", softPath], softTextCap.io);
      assert.equal(softTextRes.exitCode, 0);
      assert.ok(softTextCap.getStdout().includes("Agent health: soft_warning"));

      const softJsonCap = createCapturedIo();
      const softJsonRes = await runCli(
        ["health", "--input", softPath, "--json"],
        softJsonCap.io,
      );
      assert.equal(softJsonRes.exitCode, 0);
      assert.equal(
        parseJsonRecord(softJsonCap.getStdout()).status,
        "soft_warning",
      );

      const hardPath = join(tempDir, "health-hard.json");
      writeFileSync(
        hardPath,
        JSON.stringify({
          cli: "codex",
          state: "blocked",
          paneOutput: "",
          cliStderr: "Error: insufficient_quota",
          exitCode: 1,
          elapsedSinceLastProgressMs: 1000,
          turnTimeoutMs: 60000,
          canStillOutput: false,
        }),
        "utf8",
      );
      const hardTextCap = createCapturedIo();
      const hardTextRes = await runCli(["health", "--input", hardPath], hardTextCap.io);
      assert.equal(hardTextRes.exitCode, 1);
      assert.ok(hardTextCap.getStdout().includes("Agent health: hard_exhausted"));

      const hardJsonCap = createCapturedIo();
      const hardJsonRes = await runCli(
        ["health", "--input", hardPath, "--json"],
        hardJsonCap.io,
      );
      assert.equal(hardJsonRes.exitCode, 1);
      assert.equal(
        parseJsonRecord(hardJsonCap.getStdout()).status,
        "hard_exhausted",
      );

      // health error paths: missing --input, missing file, invalid observation payload
      const noInputCap = createCapturedIo();
      assert.equal((await runCli(["health"], noInputCap.io)).exitCode, 1);
      assert.ok(noInputCap.getStderr().includes("Missing required flag --input"));

      const missingHealthCap = createCapturedIo();
      assert.equal(
        (await runCli(["health", "--input", join(tempDir, "missing.json")], missingHealthCap.io))
          .exitCode,
        1,
      );
      assert.ok(missingHealthCap.getStderr().includes("Failed to read JSON file"));

      const badHealthPath = join(tempDir, "health-bad.json");
      writeFileSync(
        badHealthPath,
        JSON.stringify({ cli: "codex", state: "working", paneOutput: 123 }),
        "utf8",
      );
      const badHealthCap = createCapturedIo();
      const badHealthRes = await runCli(
        ["health", "--input", badHealthPath],
        badHealthCap.io,
      );
      assert.equal(badHealthRes.exitCode, 1);
      assert.ok(badHealthCap.getStderr().includes("Invalid health input"));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Controlled Herdr + patmat E2E smoke loop (scripts/smoke-herdr-patmat.ts)", () => {
  it("runs Startup Gate -> Preflight -> Implementation -> Review/Verification -> Merge Gate -> Audit Digest -> /linear-retro and writes verifiable redacted evidence", async () => {
    const outputDir = createTempDir("linear-smoke-out-");
    const cliInvocations: { readonly command: string; readonly args: readonly string[] }[] = [];
    const fakeRunner: LiveCommandRunner = (command, args) => {
      cliInvocations.push({ command, args: [...args] });
      if (command === "herdr" && args[0] === "--version") {
        return { ok: true, exitCode: 0, stdout: "herdr 0.9.0\n", stderr: "", timedOut: false };
      }
      if (command === "herdr" && args[0] === "status") {
        return { ok: true, exitCode: 0, stdout: "server: running (pane w1:p1)\n", stderr: "", timedOut: false };
      }
      if (command === "herdr" && args[0] === "notification") {
        return { ok: true, exitCode: 0, stdout: "notified\n", stderr: "", timedOut: false };
      }
      if (command === "patmat" && args[0] === "who") {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify([{ name: "coord", role: "Coordinator", doing: "smoke" }]),
          stderr: "",
          timedOut: false,
        };
      }
      return { ok: false, exitCode: 1, stdout: "", stderr: `unsupported ${command}`, timedOut: false };
    };

    try {
      const report = await runSmokeVerification({
        outputDir,
        runner: fakeRunner,
        liveNotify: true,
      });

      assert.equal(report.ok, true);
      assert.equal(report.herdrProbe.available, true);
      assert.equal(report.herdrProbe.notificationSent, true);
      assert.equal(report.patmatProbe.available, true);
      assert.match(report.baseSha, /^[0-9a-f]{40}$/i);
      assert.match(report.candidateHeadSha, /^[0-9a-f]{40}$/i);
      assert.match(report.landedSha, /^[0-9a-f]{40}$/i);
      assert.notEqual(report.landedSha, report.baseSha);

      // Every stage in the E2E chain must pass
      const stageNames = report.stages.map((s) => s.stage);
      for (const expectedStage of [
        "preflight",
        "startup_gate",
        "implementation",
        "review_verification_ledger",
        "merge_gate_reconcile_cleanup",
        "audit_digest_notify",
        "linear_retro_ratchet",
      ]) {
        assert.ok(stageNames.includes(expectedStage), `Missing stage ${expectedStage}`);
      }
      assert.ok(report.stages.every((s) => s.ok));

      // Real Herdr notification CLI was called with redacted payload
      assert.ok(
        cliInvocations.some(
          (call) => call.command === "herdr" && call.args[0] === "notification",
        ),
      );

      // Verifiable evidence files written and redacted
      for (const fileName of [
        "audit-digest.json",
        "audit-digest.md",
        "retro-context.md",
        "retro-outputs.json",
        "smoke-report.json",
        "smoke-report.md",
      ]) {
        const fullPath = join(outputDir, fileName);
        assert.equal(existsSync(fullPath), true, `Expected output file ${fileName}`);
        const content = readFileSync(fullPath, "utf8");
        assert.ok(!content.includes("ghp_"), `Unredacted token found in ${fileName}`);
      }

      const retroOutputs = parseJsonRecord(
        readFileSync(join(outputDir, "retro-outputs.json"), "utf8"),
      );
      assert.equal(retroOutputs.strictPathSeparation, true);
      assert.ok(Array.isArray(retroOutputs.codeCorrectionTickets));
      assert.equal(retroOutputs.codeCorrectionTickets.length, 1);
      assert.ok(Array.isArray(retroOutputs.governanceRatchets));
      assert.equal(retroOutputs.governanceRatchets.length, 1);

      const implStage = report.stages.find((s) => s.stage === "implementation");
      assert.ok(implStage);
      assert.match(implStage.detail, /playbook=feature/);
      assert.match(implStage.detail, /spawns=5/);
      assert.match(implStage.detail, /coordWriteAuth=true/);
      assert.match(implStage.detail, /subagentWriteAuthStripped=true/);
      assert.match(implStage.detail, /reviewersReadOnly=true/);

      const reviewStage = report.stages.find(
        (s) => s.stage === "review_verification_ledger",
      );
      assert.ok(reviewStage);
      assert.match(reviewStage.detail, /nodeVerifierExit=0/);
      assert.match(reviewStage.detail, /blindIsolated=true/);

      const smokeMd = readFileSync(join(outputDir, "smoke-report.md"), "utf8");
      assert.match(smokeMd, /Real Live Actions Executed/);
      assert.match(smokeMd, /runSingleTicketLoop/);
      assert.match(smokeMd, /Controlled Local Executors/);
      assert.equal(smokeMd.includes("/Users/"), false);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it("fails report.ok under requireLiveHerdr when herdr/patmat probes fail and passes with guaranteed tab close when mocked live Herdr succeeds", async () => {
    // 1. Failing herdr probe with requireLiveHerdr: true -> report.ok === false
    const failingHerdrReport = await runSmokeVerification({
      requireLiveHerdr: true,
      env: { HERDR_ENV: "1" },
      runner: (command, args) => {
        if (command === "patmat" && args[0] === "who") {
          return { ok: true, exitCode: 0, stdout: "[]", stderr: "", timedOut: false };
        }
        return { ok: false, exitCode: 127, stdout: "", stderr: "herdr not found", timedOut: false };
      },
    });
    assert.equal(failingHerdrReport.ok, false);
    const failedHerdrStage = failingHerdrReport.stages.find(
      (s) => s.stage === "herdr_patmat_live",
    );
    assert.ok(failedHerdrStage);
    assert.equal(failedHerdrStage.ok, false);

    // 2. Failing patmat probe with requireLiveHerdr: true -> report.ok === false
    const failingPatmatReport = await runSmokeVerification({
      requireLiveHerdr: true,
      env: {},
      liveNotify: false,
      runner: (command, args) => {
        if (command === "herdr" && (args[0] === "--version" || args[0] === "status")) {
          return { ok: true, exitCode: 0, stdout: "herdr 0.9.0\n", stderr: "", timedOut: false };
        }
        return { ok: false, exitCode: 127, stdout: "", stderr: "patmat not found", timedOut: false };
      },
    });
    assert.equal(failingPatmatReport.ok, false);
    assert.equal(
      failingPatmatReport.stages.find((s) => s.stage === "herdr_patmat_live")?.ok,
      false,
    );

    // 3. Mocked live HERDR_ENV=1 tab create -> pane run -> pane read -> finally tab close -> tab list zero-leak + patmat card -> who -> restore + notification show -> PASS
    const outputDir = createTempDir("linear-smoke-live-out-");
    const calls: { readonly command: string; readonly args: readonly string[] }[] = [];
    let capturedCwd = "";
    let computedSha = "";
    let tabClosedState = false;
    let currentCardDoing = "prior-task";
    const liveMockRunner: LiveCommandRunner = (command, args) => {
      calls.push({ command, args: [...args] });
      if (command === "herdr" && args[0] === "--version") {
        return { ok: true, exitCode: 0, stdout: "herdr 0.9.5\n", stderr: "", timedOut: false };
      }
      if (command === "herdr" && args[0] === "status") {
        return { ok: true, exitCode: 0, stdout: "server: running\n", stderr: "", timedOut: false };
      }
      if (command === "patmat" && args[0] === "doctor") {
        return { ok: true, exitCode: 0, stdout: "All set.\n", stderr: "", timedOut: false };
      }
      if (command === "patmat" && args[0] === "card") {
        const doingIdx = args.indexOf("--doing");
        currentCardDoing = doingIdx >= 0 ? (args[doingIdx + 1] ?? "") : "";
        return { ok: true, exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false };
      }
      if (command === "patmat" && args[0] === "who") {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify([
            {
              pane_id: "w9:p1",
              name: "coord",
              role: "Coordinator",
              doing: currentCardDoing,
            },
          ]),
          stderr: "",
          timedOut: false,
        };
      }
      if (command === "herdr" && args[0] === "tab" && args[1] === "create") {
        const cwdIdx = args.indexOf("--cwd");
        capturedCwd = cwdIdx >= 0 ? (args[cwdIdx + 1] ?? "") : "";
        tabClosedState = false;
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({
            id: "cli:tab:create",
            result: {
              tab: { tab_id: "w9:t42" },
              root_pane: { pane_id: "w9:p42" },
              type: "tab_created",
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      if (command === "herdr" && args[0] === "pane" && args[1] === "run") {
        computedSha = execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: capturedCwd,
          encoding: "utf8",
        }).trim();
        return { ok: true, exitCode: 0, stdout: '{"type":"ok"}\n', stderr: "", timedOut: false };
      }
      if (command === "herdr" && args[0] === "pane" && args[1] === "wait-output") {
        return { ok: true, exitCode: 0, stdout: '{"type":"output_matched"}\n', stderr: "", timedOut: false };
      }
      if (command === "herdr" && args[0] === "pane" && args[1] === "read") {
        return { ok: true, exitCode: 0, stdout: `git rev-parse HEAD\n${computedSha}\n`, stderr: "", timedOut: false };
      }
      if (command === "herdr" && args[0] === "tab" && args[1] === "close") {
        tabClosedState = true;
        return { ok: true, exitCode: 0, stdout: '{"type":"ok"}\n', stderr: "", timedOut: false };
      }
      if (command === "herdr" && args[0] === "tab" && args[1] === "list") {
        const tabs = tabClosedState
          ? [{ tab_id: "w9:t1", root_pane: { pane_id: "w9:p1" } }]
          : [
              { tab_id: "w9:t1", root_pane: { pane_id: "w9:p1" } },
              { tab_id: "w9:t42", root_pane: { pane_id: "w9:p42" } },
            ];
        return { ok: true, exitCode: 0, stdout: JSON.stringify({ tabs }), stderr: "", timedOut: false };
      }
      if (command === "herdr" && args[0] === "notification") {
        return { ok: true, exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false };
      }
      return { ok: false, exitCode: 1, stdout: "", stderr: `unexpected ${command} ${args.join(" ")}`, timedOut: false };
    };

    try {
      const liveReport = await runSmokeVerification({
        outputDir,
        requireLiveHerdr: true,
        env: { HERDR_ENV: "1", HERDR_PANE_ID: "w9:p1" },
        liveNotify: true,
        runner: liveMockRunner,
      });
      assert.equal(liveReport.ok, true);
      assert.equal(
        liveReport.stages.find((s) => s.stage === "herdr_patmat_live")?.ok,
        true,
      );
      assert.equal(liveReport.herdrProbe.liveTabExercise?.executed, true);
      assert.equal(liveReport.herdrProbe.liveTabExercise?.paneId, "w9:p42");
      assert.equal(liveReport.herdrProbe.liveTabExercise?.tabId, "w9:t42");
      assert.equal(liveReport.herdrProbe.liveTabExercise?.matchedHeadSha, true);
      assert.equal(liveReport.herdrProbe.liveTabExercise?.tabClosed, true);
      assert.equal(liveReport.herdrProbe.liveTabExercise?.zeroLeakedTabs, true);
      assert.equal(liveReport.patmatProbe.liveCardExercise?.executed, true);
      assert.equal(liveReport.patmatProbe.liveCardExercise?.cardPosted, true);
      assert.equal(liveReport.patmatProbe.liveCardExercise?.verifiedInWho, true);
      assert.equal(liveReport.patmatProbe.liveCardExercise?.priorCardRestored, true);
      assert.equal(currentCardDoing, "prior-task");
      assert.ok(
        calls.some(
          (c) => c.command === "herdr" && c.args[0] === "tab" && c.args[1] === "close" && c.args[2] === "w9:t42",
        ),
      );
      assert.ok(
        calls.some(
          (c) => c.command === "herdr" && c.args[0] === "tab" && c.args[1] === "list",
        ),
      );
      assert.ok(
        calls.some(
          (c) => c.command === "patmat" && c.args[0] === "card",
        ),
      );
      const liveMd = readFileSync(join(outputDir, "smoke-report.md"), "utf8");
      assert.match(liveMd, /herdr tab create/);
      assert.match(liveMd, /herdr tab close/);
      assert.match(liveMd, /zeroLeakedTabs=true/);
      assert.match(liveMd, /patmat card/);
      assert.match(liveMd, /zero LLM quota spend/i);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }

    // 4. Guaranteed tab close in finally block even if pane run fails
    let closedAfterFailure = false;
    const failedPaneRunReport = await runSmokeVerification({
      requireLiveHerdr: true,
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: (command, args) => {
        if (command === "herdr" && args[0] === "--version") {
          return { ok: true, exitCode: 0, stdout: "herdr 0.9.5\n", stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "status") {
          return { ok: true, exitCode: 0, stdout: "running\n", stderr: "", timedOut: false };
        }
        if (command === "patmat" && args[0] === "who") {
          return { ok: true, exitCode: 0, stdout: "[]\n", stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "tab" && args[1] === "create") {
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify({ result: { tab: { tab_id: "w9:t77" }, root_pane: { pane_id: "w9:p77" } } }),
            stderr: "",
            timedOut: false,
          };
        }
        if (command === "herdr" && args[0] === "tab" && args[1] === "close") {
          closedAfterFailure = args[2] === "w9:t77";
          return { ok: true, exitCode: 0, stdout: '{"type":"ok"}\n', stderr: "", timedOut: false };
        }
        return { ok: false, exitCode: 1, stdout: "", stderr: "pane run failed", timedOut: false };
      },
    });
    assert.equal(closedAfterFailure, true);
    assert.equal(failedPaneRunReport.ok, false);
    assert.equal(failedPaneRunReport.herdrProbe.liveTabExercise?.tabClosed, true);
    assert.equal(failedPaneRunReport.herdrProbe.liveTabExercise?.matchedHeadSha, false);

    // 5. requireLiveHerdr MUST fail when HERDR_ENV !== "1" (never silently skip live tab exercise)
    const outsideHerdrReport = await runSmokeVerification({
      requireLiveHerdr: true,
      env: {},
      liveNotify: true,
      runner: (command, args) => {
        if (command === "herdr" && args[0] === "--version") {
          return { ok: true, exitCode: 0, stdout: "herdr 0.9.5\n", stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "status") {
          return { ok: true, exitCode: 0, stdout: "running\n", stderr: "", timedOut: false };
        }
        if (command === "patmat" && args[0] === "who") {
          return { ok: true, exitCode: 0, stdout: "[]\n", stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "notification") {
          return { ok: true, exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false };
        }
        return { ok: false, exitCode: 1, stdout: "", stderr: `unexpected ${command}`, timedOut: false };
      },
    });
    assert.equal(outsideHerdrReport.ok, false);
    const outsideStage = outsideHerdrReport.stages.find(
      (s) => s.stage === "herdr_patmat_live",
    );
    assert.ok(outsideStage);
    assert.equal(outsideStage.ok, false);
    assert.equal(outsideHerdrReport.herdrProbe.liveTabExercise, undefined);

    // 6. requireLiveHerdr MUST fail when live tab close fails (tabClosed === false)
    const unclosedTabReport = await runSmokeVerification({
      requireLiveHerdr: true,
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: (command, args) => {
        if (command === "herdr" && args[0] === "--version") {
          return { ok: true, exitCode: 0, stdout: "herdr 0.9.5\n", stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "status") {
          return { ok: true, exitCode: 0, stdout: "running\n", stderr: "", timedOut: false };
        }
        if (command === "patmat" && args[0] === "who") {
          return { ok: true, exitCode: 0, stdout: "[]\n", stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "tab" && args[1] === "create") {
          const cwdIdx = args.indexOf("--cwd");
          capturedCwd = cwdIdx >= 0 ? (args[cwdIdx + 1] ?? "") : "";
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify({ result: { tab: { tab_id: "w9:t88" }, root_pane: { pane_id: "w9:p88" } } }),
            stderr: "",
            timedOut: false,
          };
        }
        if (command === "herdr" && args[0] === "pane" && args[1] === "run") {
          computedSha = execFileSync("git", ["rev-parse", "HEAD"], {
            cwd: capturedCwd,
            encoding: "utf8",
          }).trim();
          return { ok: true, exitCode: 0, stdout: '{"type":"ok"}\n', stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "pane" && args[1] === "wait-output") {
          return { ok: true, exitCode: 0, stdout: '{"type":"output_matched"}\n', stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "pane" && args[1] === "read") {
          return { ok: true, exitCode: 0, stdout: `${computedSha}\n`, stderr: "", timedOut: false };
        }
        return { ok: false, exitCode: 1, stdout: "", stderr: "tab close failed", timedOut: false };
      },
    });
    assert.equal(unclosedTabReport.ok, false);
    assert.equal(unclosedTabReport.herdrProbe.liveTabExercise?.matchedHeadSha, true);
    assert.equal(unclosedTabReport.herdrProbe.liveTabExercise?.tabClosed, false);
    assert.equal(unclosedTabReport.herdrProbe.liveTabExercise?.zeroLeakedTabs, false);

    // 7. requireLiveHerdr MUST fail when closed tab still appears in herdr tab list OR patmat card fails to appear in patmat who --json
    const leakedTabAndCardMismatch = await runSmokeVerification({
      requireLiveHerdr: true,
      env: { HERDR_ENV: "1", HERDR_PANE_ID: "w9:p-malformed" },
      liveNotify: false,
      runner: (command, args) => {
        if (command === "herdr" && (args[0] === "--version" || args[0] === "status")) {
          return { ok: true, exitCode: 0, stdout: "herdr 0.9.5\n", stderr: "", timedOut: false };
        }
        if (command === "patmat" && args[0] === "who") {
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify([{ pane_id: "w9:p-malformed", name: "" }]),
            stderr: "",
            timedOut: false,
          };
        }
        if (command === "patmat" && args[0] === "card") {
          return { ok: true, exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "tab" && args[1] === "create") {
          const cwdIdx = args.indexOf("--cwd");
          capturedCwd = cwdIdx >= 0 ? (args[cwdIdx + 1] ?? "") : "";
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify({ result: { tab: { tab_id: "w9:t99" }, root_pane: { pane_id: "w9:p99" } } }),
            stderr: "",
            timedOut: false,
          };
        }
        if (command === "herdr" && args[0] === "pane" && args[1] === "run") {
          computedSha = execFileSync("git", ["rev-parse", "HEAD"], {
            cwd: capturedCwd,
            encoding: "utf8",
          }).trim();
          return { ok: true, exitCode: 0, stdout: '{"type":"ok"}\n', stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "pane" && args[1] === "wait-output") {
          return { ok: true, exitCode: 0, stdout: '{"type":"output_matched"}\n', stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "pane" && args[1] === "read") {
          return { ok: true, exitCode: 0, stdout: `${computedSha}\n`, stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "tab" && args[1] === "close") {
          return { ok: true, exitCode: 0, stdout: '{"type":"ok"}\n', stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "tab" && args[1] === "list") {
          return { ok: true, exitCode: 0, stdout: JSON.stringify([{ tab_id: "w9:t99" }]), stderr: "", timedOut: false };
        }
        return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
      },
    });
    assert.equal(leakedTabAndCardMismatch.ok, false);
    assert.equal(leakedTabAndCardMismatch.herdrProbe.liveTabExercise?.tabClosed, true);
    assert.equal(leakedTabAndCardMismatch.herdrProbe.liveTabExercise?.zeroLeakedTabs, false);
    assert.equal(leakedTabAndCardMismatch.patmatProbe.liveCardExercise?.cardPosted, true);
    assert.equal(leakedTabAndCardMismatch.patmatProbe.liveCardExercise?.verifiedInWho, false);
  });

  it("verifies and restores real Herdr 0.9.5 patmat who --json tokens schema via HC_TERMINAL_ID and focused fallback", async () => {
    function flagValue(args: readonly string[], flag: string): string | undefined {
      const idx = args.indexOf(flag);
      return idx >= 0 ? args[idx + 1] : undefined;
    }

    function createTokensSmokeHarness(options: {
      readonly initialEntries: readonly Record<string, unknown>[];
      readonly targetIndex: number;
    }) {
      let capturedCwd = "";
      let computedSha = "";
      let tabClosedState = false;
      const cardCalls: (readonly string[])[] = [];
      const entries = options.initialEntries.map((entry) => structuredClone(entry));

      const runner: LiveCommandRunner = (command, args) => {
        if (command === "herdr" && args[0] === "--version") {
          return { ok: true, exitCode: 0, stdout: "herdr 0.9.5\n", stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "status") {
          return { ok: true, exitCode: 0, stdout: "server: running\n", stderr: "", timedOut: false };
        }
        if (command === "patmat" && args[0] === "doctor") {
          return { ok: true, exitCode: 0, stdout: "All set.\n", stderr: "", timedOut: false };
        }
        if (command === "patmat" && args[0] === "card") {
          cardCalls.push([...args]);
          const target = entries[options.targetIndex];
          const prevTokens =
            target !== undefined &&
            typeof target.tokens === "object" &&
            target.tokens !== null &&
            !Array.isArray(target.tokens)
              ? target.tokens
              : {};
          const nextName = flagValue(args, "--name");
          const nextRole = flagValue(args, "--role");
          const nextDoing = flagValue(args, "--doing");
          if (target !== undefined) {
            target.tokens = {
              ...prevTokens,
              ...(nextName !== undefined ? { short: nextName } : {}),
              ...(nextRole !== undefined ? { role: nextRole } : {}),
              ...(nextDoing !== undefined ? { doing: nextDoing } : {}),
            };
          }
          return { ok: true, exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false };
        }
        if (command === "patmat" && args[0] === "who") {
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify(entries),
            stderr: "",
            timedOut: false,
          };
        }
        if (command === "herdr" && args[0] === "tab" && args[1] === "create") {
          capturedCwd = flagValue(args, "--cwd") ?? "";
          tabClosedState = false;
          return {
            ok: true,
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                tab: { tab_id: "w8:t90" },
                root_pane: { pane_id: "w8:p90" },
              },
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (command === "herdr" && args[0] === "pane" && args[1] === "run") {
          computedSha = execFileSync("git", ["rev-parse", "HEAD"], {
            cwd: capturedCwd,
            encoding: "utf8",
          }).trim();
          return { ok: true, exitCode: 0, stdout: '{"type":"ok"}\n', stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "pane" && args[1] === "wait-output") {
          return { ok: true, exitCode: 0, stdout: '{"type":"output_matched"}\n', stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "pane" && args[1] === "read") {
          return { ok: true, exitCode: 0, stdout: `${computedSha}\n`, stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "tab" && args[1] === "close") {
          tabClosedState = true;
          return { ok: true, exitCode: 0, stdout: '{"type":"ok"}\n', stderr: "", timedOut: false };
        }
        if (command === "herdr" && args[0] === "tab" && args[1] === "list") {
          const tabs = tabClosedState
            ? [{ tab_id: "w8:t1", root_pane: { pane_id: "w8:p1" } }]
            : [
                { tab_id: "w8:t1", root_pane: { pane_id: "w8:p1" } },
                { tab_id: "w8:t90", root_pane: { pane_id: "w8:p90" } },
              ];
          return { ok: true, exitCode: 0, stdout: JSON.stringify({ tabs }), stderr: "", timedOut: false };
        }
        return { ok: false, exitCode: 1, stdout: "", stderr: `unexpected ${command} ${args.join(" ")}`, timedOut: false };
      };

      return { runner, cardCalls };
    }

    // 1. Matches current pane by HC_TERMINAL_ID (over focused: true on another pane), reads tokens.short/role/doing,
    //    verifies smoke marker via entry.tokens.doing, and restores prior card with tokens.short.
    const terminalHarness = createTokensSmokeHarness({
      targetIndex: 1,
      initialEntries: [
        {
          agent: "codex",
          agent_status: "idle",
          cwd: "/tmp/other",
          focused: true,
          pane_id: "w8:p0",
          tab_id: "w8:t0",
          terminal_id: "term_other",
          tokens: {
            doing: "other-work",
            name: "other-project",
            role: "other role",
            short: "other-pane",
          },
          workspace_id: "w8",
        },
        {
          agent: "agy",
          agent_status: "working",
          cwd: "/tmp/linear-mode",
          focused: false,
          pane_id: "w8:p1",
          tab_id: "w8:t1",
          terminal_id: "term_661bf16e407c1d",
          tokens: {
            doing: "prior-coord-task",
            name: "linear-mode",
            role: "coordinator",
            short: "lm-coord",
          },
          workspace_id: "w8",
        },
      ],
    });
    const terminalReport = await runSmokeVerification({
      requireLiveHerdr: true,
      liveNotify: false,
      env: { HERDR_ENV: "1", HC_TERMINAL_ID: "term_661bf16e407c1d" },
      runner: terminalHarness.runner,
    });
    assert.equal(terminalReport.ok, true);
    assert.equal(terminalReport.patmatProbe.liveCardExercise?.cardPosted, true);
    assert.equal(terminalReport.patmatProbe.liveCardExercise?.verifiedInWho, true);
    assert.equal(terminalReport.patmatProbe.liveCardExercise?.priorCardRestored, true);
    assert.equal(terminalHarness.cardCalls.length, 2);
    assert.deepEqual(terminalHarness.cardCalls[1], [
      "card",
      "--name",
      "lm-coord",
      "--role",
      "coordinator",
      "--doing",
      "prior-coord-task",
    ]);

    // 2. Falls back to focused: true when HERDR_PANE_ID and HC_TERMINAL_ID are unset,
    //    uses tokens.name when tokens.short is absent, and restores cleanly without --doing when prior doing is missing.
    const focusedHarness = createTokensSmokeHarness({
      targetIndex: 0,
      initialEntries: [
        {
          agent: "agy",
          agent_status: "working",
          cwd: "/tmp/linear-mode",
          focused: true,
          pane_id: "w8:p1",
          tab_id: "w8:t1",
          terminal_id: "term_focused",
          tokens: {
            name: "linear-mode",
            role: "reviewer",
          },
          workspace_id: "w8",
        },
      ],
    });
    const focusedReport = await runSmokeVerification({
      requireLiveHerdr: true,
      liveNotify: false,
      env: { HERDR_ENV: "1" },
      runner: focusedHarness.runner,
    });
    assert.equal(focusedReport.ok, true);
    assert.equal(focusedReport.patmatProbe.liveCardExercise?.verifiedInWho, true);
    assert.equal(focusedReport.patmatProbe.liveCardExercise?.priorCardRestored, true);
    assert.equal(focusedHarness.cardCalls.length, 2);
    assert.deepEqual(focusedHarness.cardCalls[1], [
      "card",
      "--name",
      "linear-mode",
      "--role",
      "reviewer",
    ]);

    // 3. Fresh pane with tokens.name only (missing role) verifies marker in tokens.doing and skips restore cleanly.
    const noRoleHarness = createTokensSmokeHarness({
      targetIndex: 0,
      initialEntries: [
        {
          agent: "agy",
          agent_status: "working",
          cwd: "/tmp/linear-mode",
          focused: true,
          pane_id: "w8:p2",
          tab_id: "w8:t2",
          terminal_id: "term_fresh",
          tokens: {
            name: "linear-mode",
          },
          workspace_id: "w8",
        },
      ],
    });
    const noRoleReport = await runSmokeVerification({
      requireLiveHerdr: true,
      liveNotify: false,
      env: { HERDR_ENV: "1" },
      runner: noRoleHarness.runner,
    });
    assert.equal(noRoleReport.ok, true);
    assert.equal(noRoleReport.patmatProbe.liveCardExercise?.verifiedInWho, true);
    assert.equal(noRoleReport.patmatProbe.liveCardExercise?.priorCardRestored, false);
    assert.equal(noRoleHarness.cardCalls.length, 1);
  });
});

describe("Boundary & failure-path enforcement across retro, ADR supersede, and CLI", () => {
  it("handles retro lookup edge cases, empty digest rendering, and validation failures", () => {
    const stateRoot = createTempDir("linear-retro-edges-");
    try {
      // Invalid runId path traversal rejected as invalid_query
      const badRunId = loadRetroContext({ stateRoot, runId: "../escape" });
      assert.equal(badRunId.ok, false);
      if (!badRunId.ok) {
        assert.equal(badRunId.code, "invalid_query");
      }

      // Tie-breaking by runId when two runs share generatedAt, plus non-directory file inside runs/
      const ts = "2026-12-04T15:00:00.000Z";
      seedRunWithLedgerAndDigest({
        stateRoot,
        runId: "run-a",
        specId: "spec-tie",
        generatedAt: ts,
        landedSha: SHA_1,
        prNumber: 1,
        withLedger: false,
      });
      seedRunWithLedgerAndDigest({
        stateRoot,
        runId: "run-b",
        specId: "spec-tie",
        generatedAt: ts,
        landedSha: SHA_2,
        prNumber: 2,
        withLedger: false,
      });
      writeFileSync(join(stateRoot, "runs", "README.txt"), "ignore file\n", "utf8");

      const tieRes = loadRetroContext({ stateRoot, specId: "spec-tie" });
      assert.equal(tieRes.ok, true);
      if (tieRes.ok) {
        assert.equal(tieRes.context.runId, "run-b");
        assert.deepEqual(tieRes.context.ledgerEvidence, []);
        assert.deepEqual(tieRes.context.localEvidenceFiles, []);
      }

      // Empty Audit Digest renders empty placeholder sections cleanly
      const emptyPaths = resolveRunStatePaths({ runId: "run-empty", stateRoot });
      ensureRunStateDirs(emptyPaths);
      rmSync(emptyPaths.evidenceDir, { recursive: true, force: true });
      const emptyDigest = buildAuditDigest({
        runId: "run-empty",
        specId: "spec-empty",
        specTitle: "Empty Run",
        generatedAt: ts,
        integratedBaseSha: SHA_1,
        specStatus: "closed_accepted",
        automatableFrontierExhausted: true,
        mergedPrs: [],
        verdictSummaries: [],
        tradeoffs: [],
        residualRisks: [],
        evidenceIssues: [],
        circuitBreakers: [],
        humanQueue: [],
      });
      saveAuditDigest(emptyPaths, emptyDigest);
      const emptyCtx = loadRetroContext({ stateRoot, runId: "run-empty" });
      assert.equal(emptyCtx.ok, true);
      if (emptyCtx.ok) {
        const md = formatRetroContextMarkdown(emptyCtx.context);
        assert.ok(md.includes("No inspection items recorded."));
        assert.ok(md.includes("No local Run Ledger rounds found."));
        assert.ok(md.includes("No local evidence artifacts found."));
        assert.ok(md.includes("No remote evidence entries provided."));
      }

      // Code ticket & Ratchet validation edge errors + createRetroOutputs error aggregation
      const badCode = createCodeCorrectionTickets({
        runId: "  ",
        specId: "",
        drafts: [
          {
            ticketKey: "  ",
            action: "invalid",
            title: "",
            parentTicketId: "",
            incidentSummary: "",
            parentPrNumber: 1,
            acceptanceCriteria: [""],
          },
        ],
      });
      assert.equal(badCode.ok, false);
      if (!badCode.ok) {
        assert.ok(badCode.errors.some((e) => e.field === "header"));
        assert.ok(badCode.errors.some((e) => e.field === "codeCorrectionInputs[0].ticketKey"));
        assert.ok(badCode.errors.some((e) => e.field === "codeCorrectionInputs[0].action"));
      }

      const badRatchet = draftGovernanceRatchets({
        effectiveAfterIso: ts,
        drafts: [
          {
            ratchetId: "dup-r",
            target: "unknown_target",
            title: "",
            ruleChange: "",
            linkedIncident: "inc",
            scope: "all",
            conflictReview: "ok",
            rollbackCondition: "revert",
          },
          {
            ratchetId: "  ",
            target: "glossary",
            title: "t",
            ruleChange: "r",
            linkedIncident: "inc",
            scope: "all",
            conflictReview: "ok",
            rollbackCondition: "revert",
          },
          {
            ratchetId: "dup-r",
            target: "glossary",
            title: "t2",
            ruleChange: "r2",
            linkedIncident: "inc",
            scope: "all",
            conflictReview: "ok",
            rollbackCondition: "revert",
          },
        ],
      });
      assert.equal(badRatchet.ok, false);
      if (!badRatchet.ok) {
        assert.ok(badRatchet.errors.some((e) => e.code === "invalid_target"));
        assert.ok(badRatchet.errors.some((e) => e.code === "invalid_field"));
      }

      // Duplicate ratchetId specifically when first is valid
      const dupRatchet = draftGovernanceRatchets({
        effectiveAfterIso: ts,
        drafts: [
          {
            ratchetId: "same-id",
            target: "glossary",
            title: "First",
            ruleChange: "Rule 1",
            linkedIncident: "inc",
            scope: "all",
            conflictReview: "ok",
            rollbackCondition: "revert",
          },
          {
            ratchetId: "same-id",
            target: "glossary",
            title: "Second",
            ruleChange: "Rule 2",
            linkedIncident: "inc",
            scope: "all",
            conflictReview: "ok",
            rollbackCondition: "revert",
          },
        ],
      });
      assert.equal(dupRatchet.ok, false);
      if (!dupRatchet.ok) {
        assert.ok(dupRatchet.errors.some((e) => e.code === "duplicate_id"));
      }

      const badOutputs = createRetroOutputs({
        runId: "",
        specId: "spec-1",
        createdAt: "not-iso",
        codeCorrectionInputs: [],
        ratchetInputs: [],
      });
      assert.equal(badOutputs.ok, false);
      if (!badOutputs.ok) {
        assert.ok(badOutputs.errors.length >= 2);
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("handles brand-new ADRs, missing/invalid ADR targets, and new non-ADR ratchet documents", () => {
    const repoDir = createTempDir("linear-retro-adr-edges-");
    try {
      // Brand-new ADR when docs/adr does not exist yet -> starts at 0001 and uses fallback slug on punctuation-only title
      const brandNew = draftGovernanceRatchets({
        effectiveAfterIso: "2026-12-04T15:00:00.000Z",
        drafts: [
          {
            ratchetId: "ratchet-first-adr",
            target: "adr",
            title: "!!!",
            ruleChange: "Initial ADR body.",
            linkedIncident: "run-1",
            scope: "all",
            conflictReview: "none",
            rollbackCondition: "revert",
          },
          {
            ratchetId: "ratchet-new-doc",
            target: "standard_or_test",
            targetPath: "docs/standards/new-rules.md",
            title: "New Standards Doc",
            ruleChange: "Always verify boundaries.",
            linkedIncident: "run-1",
            scope: "all",
            conflictReview: "none",
            rollbackCondition: "revert",
          },
          {
            ratchetId: "ratchet-missing-adr",
            target: "adr",
            title: "Missing supersede target",
            ruleChange: "Body",
            linkedIncident: "run-1",
            scope: "all",
            conflictReview: "none",
            rollbackCondition: "revert",
            supersedesAdr: "9999-missing.md",
          },
          {
            ratchetId: "ratchet-bad-adr-path",
            target: "adr",
            title: "Traversal supersede target",
            ruleChange: "Body",
            linkedIncident: "run-1",
            scope: "all",
            conflictReview: "none",
            rollbackCondition: "revert",
            supersedesAdr: "../outside.md",
          },
          {
            ratchetId: "ratchet-no-frontmatter",
            target: "adr",
            title: "No frontmatter target",
            ruleChange: "Body",
            linkedIncident: "run-1",
            scope: "all",
            conflictReview: "none",
            rollbackCondition: "revert",
            supersedesAdr: "docs/adr/0002-no-fm.md",
          },
        ],
      });
      assert.equal(brandNew.ok, true);
      if (!brandNew.ok) return;

      const firstRatchet = assertDefined(brandNew.ratchets[0]);
      const docRatchet = assertDefined(brandNew.ratchets[1]);
      const missingAdrRatchet = assertDefined(brandNew.ratchets[2]);
      const badAdrPathRatchet = assertDefined(brandNew.ratchets[3]);
      const noFmRatchet = assertDefined(brandNew.ratchets[4]);

      const firstRes = applyRatchetToRepo({ repoDir, ratchet: firstRatchet });
      assert.equal(firstRes.ok, true);
      if (firstRes.ok) {
        assert.equal(firstRes.changed, true);
        assert.equal(firstRes.newAdrFilename, "0001-ratchet-adr.md");
      }
      // Repeat without supersedesAdr is idempotent
      const firstRepeat = applyRatchetToRepo({ repoDir, ratchet: firstRatchet });
      assert.equal(firstRepeat.ok, true);
      if (firstRepeat.ok) {
        assert.equal(firstRepeat.changed, false);
        assert.equal(firstRepeat.supersededAdrFilename, undefined);
      }

      // Non-ADR creates brand-new nested document cleanly
      const docRes = applyRatchetToRepo({ repoDir, ratchet: docRatchet });
      assert.equal(docRes.ok, true);
      if (docRes.ok) {
        assert.equal(docRes.changed, true);
        const content = readFileSync(assertDefined(docRes.updatedPath), "utf8");
        assert.ok(content.startsWith("<!-- linear-mode:ratchet-id=ratchet-new-doc -->"));
      }

      // Missing ADR -> adr_not_found
      const missingAdr = applyRatchetToRepo({ repoDir, ratchet: missingAdrRatchet });
      assert.equal(missingAdr.ok, false);
      if (!missingAdr.ok) {
        assert.equal(missingAdr.code, "adr_not_found");
      }

      // Path traversal in supersedesAdr -> invalid_target_path
      const badAdrPath = applyRatchetToRepo({ repoDir, ratchet: badAdrPathRatchet });
      assert.equal(badAdrPath.ok, false);
      if (!badAdrPath.ok) {
        assert.equal(badAdrPath.code, "invalid_target_path");
      }

      // ADR without frontmatter -> adr_not_accepted
      writeFileSync(join(repoDir, "docs", "adr", "0002-no-fm.md"), "# No Frontmatter\n", "utf8");
      const noFm = applyRatchetToRepo({ repoDir, ratchet: noFmRatchet });
      assert.equal(noFm.ok, false);
      if (!noFm.ok) {
        assert.equal(noFm.code, "adr_not_accepted");
      }

      // Document ratchet with forced unsafe targetPath -> invalid_target_path
      const unsafeDoc = applyRatchetToRepo({
        repoDir,
        ratchet: { ...docRatchet, targetPath: "../escape.md" },
      });
      assert.equal(unsafeDoc.ok, false);
      if (!unsafeDoc.ok) {
        assert.equal(unsafeDoc.code, "invalid_target_path");
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("covers CLI error paths, default probes, JSON outputs, and env state-root fallbacks", async () => {
    const tempDir = createTempDir("linear-cli-edges-");
    const gitRepo = createTempGitRepo({ defaultBranch: "main" });
    try {
      // Positional argument rejected
      const posCap = createCapturedIo();
      const posRes = await runCli(["setup", "extra-positional"], posCap.io);
      assert.equal(posRes.exitCode, 1);
      assert.ok(posCap.getStderr().includes("Unexpected positional argument"));

      // Setup validation_failed via malformed override
      const badOverridePath = join(tempDir, "bad-override.json");
      writeFileSync(badOverridePath, JSON.stringify({ roles: "not-an-object" }), "utf8");
      const setupFailCap = createCapturedIo({
        liveCommandRunner: makeSetupCliProbeRunner({
          codex: { path: "/usr/bin/codex" },
        }),
      });
      const setupFailRes = await runCli(["setup", "--override", badOverridePath], setupFailCap.io);
      assert.equal(setupFailRes.exitCode, 1);
      assert.ok(setupFailCap.getStderr().includes("validation_failed"));

      // Preflight invalid config file
      const badCfgPath = join(tempDir, "bad-cfg.json");
      writeFileSync(badCfgPath, "{invalid", "utf8");
      const badCfgCap = createCapturedIo();
      const badCfgRes = await runCli(
        [
          "preflight",
          "--repo-id",
          "o/r",
          "--config",
          badCfgPath,
          "--worktree-parent",
          tempDir,
          "--trusted-parent",
          tempDir,
        ],
        badCfgCap.io,
      );
      assert.equal(badCfgRes.exitCode, 1);
      assert.ok(badCfgCap.getStderr().includes("Invalid config file"));

      // Preflight missing cliTransport fails closed
      const validCfgPath = join(tempDir, "valid-cfg.json");
      saveConfigIdempotent(
        validCfgPath,
        buildDefaultConfigFromClis([
          { cli: "codex", path: "/usr/bin/codex", vendor: "openai", defaultModel: "gpt-5.4" },
        ]),
      );
      const noTransportCap = createCapturedIo();
      const noTransportRes = await runCli(
        ["preflight", "--repo-id", "o/r", "--config", validCfgPath, "--worktree-parent", tempDir],
        noTransportCap.io,
      );
      assert.equal(noTransportRes.exitCode, 1);
      assert.ok(
        noTransportCap.getStderr().includes("Missing required flag --trusted-parent"),
      );

      // Setup without custom liveCommandRunner exercises default createLocalCliProbe() deterministically via isolated PATH
      const whichPath = execFileSync("which", ["which"], { encoding: "utf8" }).trim();
      const whichOnlyBin = join(tempDir, "which-only-bin");
      mkdirSync(whichOnlyBin, { recursive: true });
      symlinkSync(whichPath, join(whichOnlyBin, "which"));

      const fakeBinDir = join(tempDir, "fake-cli-bin");
      mkdirSync(fakeBinDir, { recursive: true });
      const fakeCodexPath = join(fakeBinDir, "codex");
      writeFileSync(fakeCodexPath, "#!/bin/sh\necho 'codex 9.9.9-test'\n", "utf8");
      chmodSync(fakeCodexPath, 0o755);

      const originalPath = process.env.PATH;
      try {
        process.env.PATH = `${fakeBinDir}:${whichOnlyBin}`;
        const defaultProbeCap = createCapturedIo();
        const defaultProbeRes = await runCli(["setup", "--json"], defaultProbeCap.io);
        assert.equal(defaultProbeRes.exitCode, 0);
        const defaultSetupJson = parseJsonRecord(defaultProbeCap.getStdout());
        assert.equal(defaultSetupJson.ok, true);
        assert.ok(Array.isArray(defaultSetupJson.detectedClis));
        assert.deepEqual(
          defaultSetupJson.detectedClis.map((c: unknown) => {
            if (!isPlainRecord(c)) {
              throw new Error("Expected detected CLI record");
            }
            return {
              cli: c.cli,
              path: c.path,
              version: c.version,
            };
          }),
          [{ cli: "codex", path: fakeCodexPath, version: "codex 9.9.9-test" }],
        );

        // Isolated PATH without any agent CLI must deterministically fail with exitCode 1
        process.env.PATH = whichOnlyBin;
        const emptyPathCap = createCapturedIo();
        const emptyPathRes = await runCli(["setup"], emptyPathCap.io);
        assert.equal(emptyPathRes.exitCode, 1);
        assert.ok(emptyPathCap.getStderr().includes("no_agent_cli_detected"));
      } finally {
        if (originalPath === undefined) {
          delete process.env.PATH;
        } else {
          process.env.PATH = originalPath;
        }
      }

      // Real bin/linear-mode.ts binary invocation with isolated PATH detects fake codex cleanly
      const binPath = resolve(process.cwd(), "bin", "linear-mode.ts");
      const binSetupOut = execFileSync(process.execPath, [binPath, "setup", "--json"], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${fakeBinDir}:${whichOnlyBin}` },
      });
      const binSetupJson = parseJsonRecord(binSetupOut);
      assert.equal(binSetupJson.ok, true);
      assert.ok(Array.isArray(binSetupJson.detectedClis));
      assert.equal(binSetupJson.detectedClis.length, 1);
      const firstDetected = binSetupJson.detectedClis[0];
      assert.ok(isPlainRecord(firstDetected));
      assert.equal(firstDetected.cli, "codex");
      assert.equal(firstDetected.path, fakeCodexPath);
      assert.equal(firstDetected.version, "codex 9.9.9-test");

      // Preflight blocked with default probes + omitted io.cwd/io.env + explicit --repo-dir -> exit 1 (100% local, no network)
      const blockedCap = createCapturedIo({
        liveCommandRunner: makeLocalPreflightCliRunner("fail"),
      });
      const blockedRes = await runCli(
        [
          "preflight",
          "--repo-dir",
          gitRepo.workDir,
          "--repo-id",
          "o/r",
          "--base-branch",
          "develop",
          "--config",
          validCfgPath,
          "--worktree-parent",
          tempDir,
          "--trusted-parent",
          tempDir,
          "--ack-timeout-ms",
          "500",
          "--reply-timeout-ms",
          "1000",
          "--json",
        ],
        blockedCap.io,
      );
      assert.equal(blockedRes.exitCode, 1);
      const blockedReport = parseJsonRecord(blockedCap.getStdout());
      assert.equal(blockedReport.status, "blocked");
      assert.equal(blockedReport.baseBranch, "develop");
      assert.ok(Array.isArray(blockedReport.findings));
      assert.ok(
        blockedReport.findings.some(
          (f: unknown) => isPlainRecord(f) && f.code === "missing_base_branch",
        ),
      );

      // Preflight using io.cwd fallback when --repo-dir is omitted (still 100% local)
      const cwdFallbackCap = createCapturedIo({
        cwd: gitRepo.workDir,
        env: { HOME: tempDir },
        liveCommandRunner: makeLocalPreflightCliRunner("fail"),
      });
      const cwdFallbackRes = await runCli(
        [
          "preflight",
          "--repo-id",
          "o/r",
          "--config",
          validCfgPath,
          "--worktree-parent",
          tempDir,
          "--trusted-parent",
          tempDir,
          "--json",
        ],
        cwdFallbackCap.io,
      );
      assert.equal(cwdFallbackRes.exitCode, 1);
      const cwdFallbackReport = parseJsonRecord(cwdFallbackCap.getStdout());
      assert.equal(cwdFallbackReport.status, "blocked");
      assert.equal(cwdFallbackReport.baseBranch, "main");
      assert.equal(cwdFallbackReport.baseSha, gitRepo.headSha());

      // audit-digest missing args (both missing and only --run-id without state-root) & missing file
      for (const badAdArgs of [["audit-digest"], ["audit-digest", "--run-id", "run-only"]]) {
        const adMissingArgsCap = createCapturedIo();
        const adMissingArgs = await runCli(badAdArgs, adMissingArgsCap.io);
        assert.equal(adMissingArgs.exitCode, 1);
        assert.ok(adMissingArgsCap.getStderr().includes("audit-digest requires"));
      }

      // retro without --state-root and without io.env fails cleanly
      const retroNoRootCap = createCapturedIo({ env: {} });
      const retroNoRootRes = await runCli(["retro", "--spec-id", "spec-env"], retroNoRootCap.io);
      assert.equal(retroNoRootRes.exitCode, 1);
      assert.ok(retroNoRootCap.getStderr().includes("invalid_query"));

      const adNotFoundCap = createCapturedIo();
      const adNotFound = await runCli(
        ["audit-digest", "--input", join(tempDir, "nope.json")],
        adNotFoundCap.io,
      );
      assert.equal(adNotFound.exitCode, 1);
      assert.ok(adNotFoundCap.getStderr().includes("run_not_found"));

      // CLI audit-digest and retro surface real OS io_error (EISDIR) instead of masking as invalid_digest
      const eisdirState = join(tempDir, "eisdir-state");
      const eisdirRunDir = join(eisdirState, "runs", "run-dir-err");
      const eisdirFile = join(eisdirRunDir, "audit-digest.json");
      mkdirSync(eisdirFile, { recursive: true });
      const adIoCap = createCapturedIo();
      const adIoRes = await runCli(
        ["audit-digest", "--input", eisdirFile],
        adIoCap.io,
      );
      assert.equal(adIoRes.exitCode, 1);
      assert.ok(adIoCap.getStderr().includes("io_error"));
      assert.ok(adIoCap.getStderr().includes("EISDIR"));
      const retroIoCap = createCapturedIo();
      const retroIoRes = await runCli(
        ["retro", "--state-root", eisdirState, "--run-id", "run-dir-err"],
        retroIoCap.io,
      );
      assert.equal(retroIoRes.exitCode, 1);
      assert.ok(retroIoCap.getStderr().includes("io_error"));
      assert.ok(retroIoCap.getStderr().includes("EISDIR"));

      // Env fallback for audit-digest & retro
      const stateRoot = join(tempDir, "env-state");
      seedRunWithLedgerAndDigest({
        stateRoot,
        runId: "run-env-1",
        specId: "spec-env",
        generatedAt: "2026-12-04T15:00:00.000Z",
        landedSha: SHA_1,
        prNumber: 7,
      });
      const adEnvCap = createCapturedIo({ env: { LINEAR_MODE_STATE_DIR: stateRoot } });
      const adEnvRes = await runCli(["audit-digest", "--run-id", "run-env-1"], adEnvCap.io);
      assert.equal(adEnvRes.exitCode, 0);
      assert.ok(adEnvCap.getStdout().includes("PR #7"));

      const retroEnvCap = createCapturedIo({ env: { LINEAR_MODE_STATE_DIR: stateRoot } });
      const retroEnvRes = await runCli(["retro", "--spec-id", "spec-env"], retroEnvCap.io);
      assert.equal(retroEnvRes.exitCode, 0);
      assert.ok(retroEnvCap.getStdout().includes("run-env-1"));

      // Real bin/linear-mode.ts retro invocation renders redacted retro context end-to-end
      const binRetroOut = execFileSync(
        process.execPath,
        [binPath, "retro", "--state-root", stateRoot, "--run-id", "run-env-1"],
        { encoding: "utf8" },
      );
      assert.ok(binRetroOut.includes("# Linear Retro Inspection — spec-env (run-env-1)"));
      assert.ok(binRetroOut.includes("PR #7"));
    } finally {
      gitRepo.cleanup();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
