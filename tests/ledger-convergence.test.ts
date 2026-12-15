import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  openRunControlPlane,
  type RunControlPlane,
  StaleLeaseEpochError,
} from "../src/state/checkpoint.ts";
import { ensureRunStateDirs } from "../src/state/paths.ts";
import {
  redactSensitiveText,
  redactStringList,
} from "../src/ledger/redaction.ts";
import {
  LedgerValidationError,
  queryApprovedRoundEvidencePaths,
  queryRedactedRetroLedgerSummaries,
  queryTicketBaseDriftRequeueCounts,
  recordRoundVerdictsAndFinalize,
  type RequiredSeatSpec,
  type ReviewDefect,
  type ReviewRoundStartMode,
  startOrResumeReviewRound,
  submitPremiseReflections,
  validateVerifierCheckout,
  type VerifierCheckoutState,
  verifyMergeGateRelease,
} from "../src/ledger/ledger.ts";
import { isPlainRecord } from "../src/domain/guards.ts";

import { createTempGitRepo } from "./helpers/fakes.ts";

function assertNarrow(condition: boolean): asserts condition {
  assert.equal(condition, true);
}

const SHA_1 = "1111111111111111111111111111111111111111";
const SHA_2 = "2222222222222222222222222222222222222222";
const SHA_3 = "3333333333333333333333333333333333333333";
const SHA_4 = "4444444444444444444444444444444444444444";
const BASE_1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BASE_2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const BASE_3 = "cccccccccccccccccccccccccccccccccccccccc";
const BASE_4 = "dddddddddddddddddddddddddddddddddddddddd";

const DEFAULT_SEATS: readonly RequiredSeatSpec[] = [
  { seatId: "reviewer-claude", role: "Reviewer", cli: "claude", model: "claude-opus-4-6" },
  { seatId: "reviewer-codex", role: "Reviewer", cli: "codex", model: "gpt-5.4" },
  { seatId: "verifier-1", role: "Verifier", cli: "codex", model: "gpt-5.4" },
];

function createTestControlPlane(
  runId = "run-ledger-1",
  worktreePaths: readonly string[] = [],
) {
  const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-ledger-state-"));
  let tick = 0;
  const controlPlane = openRunControlPlane({
    runId,
    stateRoot,
    worktreePaths,
    now: () => `2026-12-04T00:00:${String(++tick).padStart(2, "0")}.000Z`,
  });
  ensureRunStateDirs(controlPlane.inspect.paths);
  controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
  return {
    stateRoot,
    paths: controlPlane.inspect.paths,
    controlPlane,
    cleanup() {
      rmSync(stateRoot, { recursive: true, force: true });
    },
  };
}

function makeBlockingDefect(overrides: Partial<ReviewDefect> = {}): ReviewDefect {
  return {
    id: overrides.id ?? "def-1",
    gate: overrides.gate ?? "spec_fit",
    premise: overrides.premise ?? "assumes single workspace",
    severity: overrides.severity ?? "blocking",
    summary: overrides.summary ?? "Violates workspace isolation contract",
    ...(overrides.filePath !== undefined ? { filePath: overrides.filePath } : {}),
    ...(overrides.line !== undefined ? { line: overrides.line } : {}),
    ...(overrides.recommendation !== undefined
      ? { recommendation: overrides.recommendation }
      : {}),
  };
}

function makeCleanEvidence(
  checkoutSha = SHA_1,
  exitCode = 0,
  artifactRefs: readonly string[] = ["evidence/round-1/test.log"],
) {
  return {
    checkoutSha,
    cleanCheckout: true as const,
    commands: [
      {
        command: "node --test tests/ledger-convergence.test.ts",
        exitCode,
        artifactRefs,
      },
    ],
  };
}

function makeReviewerPayload(params: {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly seatId: string;
  readonly verdict: "PASS" | "FAIL";
  readonly summary?: string;
  readonly defects?: readonly ReviewDefect[];
}) {
  return {
    runId: params.runId,
    ticketId: params.ticketId,
    round: params.round,
    headSha: params.headSha,
    seatId: params.seatId,
    role: "Reviewer",
    verdict: params.verdict,
    summary: params.summary ?? (params.verdict === "PASS" ? "Clean diff" : "Blocking defect"),
    defects:
      params.defects ??
      (params.verdict === "FAIL" ? [makeBlockingDefect()] : []),
  };
}

function makeVerifierPayload(params: {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly seatId?: string;
  readonly verdict?: "PASS" | "FAIL";
  readonly summary?: string;
  readonly defects?: readonly ReviewDefect[];
  readonly exitCode?: number;
  readonly artifactRefs?: readonly string[];
}) {
  const verdict = params.verdict ?? "PASS";
  return {
    runId: params.runId,
    ticketId: params.ticketId,
    round: params.round,
    headSha: params.headSha,
    seatId: params.seatId ?? "verifier-1",
    role: "Verifier",
    verdict,
    summary: params.summary ?? (verdict === "PASS" ? "Verified clean checkout" : "Checks failed"),
    defects:
      params.defects ??
      (verdict === "FAIL" ? [makeBlockingDefect({ gate: "verification", premise: "tests fail" })] : []),
    evidence: makeCleanEvidence(
      params.headSha,
      params.exitCode ?? (verdict === "PASS" ? 0 : 1),
      params.artifactRefs,
    ),
  };
}

function makeFullRoundVerdicts(params: {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly claudeVerdict?: "PASS" | "FAIL";
  readonly claudeDefects?: readonly ReviewDefect[];
  readonly codexVerdict?: "PASS" | "FAIL";
  readonly codexDefects?: readonly ReviewDefect[];
  readonly verifierVerdict?: "PASS" | "FAIL";
  readonly artifactRefs?: readonly string[];
}) {
  return [
    makeReviewerPayload({
      runId: params.runId,
      ticketId: params.ticketId,
      round: params.round,
      headSha: params.headSha,
      seatId: "reviewer-claude",
      verdict: params.claudeVerdict ?? "PASS",
      ...(params.claudeDefects !== undefined ? { defects: params.claudeDefects } : {}),
    }),
    makeReviewerPayload({
      runId: params.runId,
      ticketId: params.ticketId,
      round: params.round,
      headSha: params.headSha,
      seatId: "reviewer-codex",
      verdict: params.codexVerdict ?? "PASS",
      ...(params.codexDefects !== undefined ? { defects: params.codexDefects } : {}),
    }),
    makeVerifierPayload({
      runId: params.runId,
      ticketId: params.ticketId,
      round: params.round,
      headSha: params.headSha,
      verdict: params.verifierVerdict ?? "PASS",
      ...(params.artifactRefs !== undefined ? { artifactRefs: params.artifactRefs } : {}),
    }),
  ];
}

function executeRoundWithVerdicts(params: {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch?: number;
  readonly runId: string;
  readonly ticketId: string;
  readonly headSha: string;
  readonly baseRefOid?: string;
  readonly mode?: ReviewRoundStartMode;
  readonly maxFixRounds?: number;
  readonly maxRequeuePerTicket?: number;
  readonly claudeVerdict?: "PASS" | "FAIL";
  readonly claudeDefects?: readonly ReviewDefect[];
  readonly codexVerdict?: "PASS" | "FAIL";
  readonly codexDefects?: readonly ReviewDefect[];
}) {
  const epoch = params.expectedEpoch ?? 1;
  const started = startOrResumeReviewRound({
    controlPlane: params.controlPlane,
    expectedEpoch: epoch,
    runId: params.runId,
    ticketId: params.ticketId,
    headSha: params.headSha,
    ...(params.baseRefOid !== undefined ? { baseRefOid: params.baseRefOid } : {}),
    requiredSeats: DEFAULT_SEATS,
    policyVersion: "policy-v1",
    ...(params.mode !== undefined ? { mode: params.mode } : {}),
    ...(params.maxFixRounds !== undefined ? { maxFixRounds: params.maxFixRounds } : {}),
    ...(params.maxRequeuePerTicket !== undefined
      ? { maxRequeuePerTicket: params.maxRequeuePerTicket }
      : {}),
  });
  assertNarrow(started.ok);
  assertNarrow(started.action === "dispatch_round");
  const recorded = recordRoundVerdictsAndFinalize({
    controlPlane: params.controlPlane,
    expectedEpoch: epoch,
    ticketId: params.ticketId,
    round: started.round,
    ...(params.maxFixRounds !== undefined ? { maxFixRounds: params.maxFixRounds } : {}),
    verdicts: makeFullRoundVerdicts({
      runId: params.runId,
      ticketId: params.ticketId,
      round: started.round,
      headSha: params.headSha,
      ...(params.claudeVerdict !== undefined ? { claudeVerdict: params.claudeVerdict } : {}),
      ...(params.claudeDefects !== undefined ? { claudeDefects: params.claudeDefects } : {}),
      ...(params.codexVerdict !== undefined ? { codexVerdict: params.codexVerdict } : {}),
      ...(params.codexDefects !== undefined ? { codexDefects: params.codexDefects } : {}),
    }),
  });
  assertNarrow(recorded.ok);
  assert.deepEqual(recorded.rejectedVerdicts, []);
  return { started, recorded };
}

describe("Deterministic redaction filter", () => {
  it("redacts GitHub tokens, API keys, and auth headers while preserving safe text", () => {
    const raw = [
      "ghp=ghp_1234567890abcdef123456",
      "gho=gho_abcdef1234567890abcdef",
      "ghs=ghs_9876543210fedcba987654",
      "pat=github_pat_11ABCDEFG_0123456789abcdef",
      "openai=sk-proj-abc1234567890XYZ",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "Authorization: Basic dXNlcjpzZWNyZXQ=",
      "Safe status: Reviewer seat-1 returned PASS for src/ledger/ledger.ts",
    ].join("\n");

    const redacted = redactSensitiveText(raw);

    assert.doesNotMatch(redacted, /ghp_1234567890/);
    assert.doesNotMatch(redacted, /gho_abcdef1234/);
    assert.doesNotMatch(redacted, /ghs_9876543210/);
    assert.doesNotMatch(redacted, /github_pat_11ABCDEFG/);
    assert.doesNotMatch(redacted, /sk-proj-abc123/);
    assert.doesNotMatch(redacted, /eyJhbGciOiJIUzI1NiJ9/);
    assert.doesNotMatch(redacted, /dXNlcjpzZWNyZXQ=/);

    assert.match(redacted, /\[REDACTED:TOKEN\]/);
    assert.match(redacted, /\[REDACTED:API_KEY\]/);
    assert.match(redacted, /Bearer \[REDACTED:AUTH\]/);
    assert.match(redacted, /Basic \[REDACTED:AUTH\]/);
    assert.match(
      redacted,
      /Safe status: Reviewer seat-1 returned PASS for src\/ledger\/ledger\.ts/,
    );
    assert.equal(redactSensitiveText(redacted), redacted);
  });

  it("redacts secret environment variable assignments and sensitive local paths", () => {
    const raw = [
      "TOKEN=plain-token-value",
      'GITHUB_TOKEN="ghp_secret99999999"',
      "APP_SECRET='my secret value'",
      "DB_PASSWORD=super-secret-pass",
      "OPENAI_API_KEY=raw-key-value",
      "NODE_ENV=test",
      "mac=/Users/alice/private-repo/src/app.ts",
      "linux=/home/bob/.config/credentials.json",
      "win=C:\\Users\\carol\\workspace\\project\\env.txt",
      "winSlash=D:/Users/dave/secret/file.ts",
      "rel=roles/reviewer.md",
    ].join("\n");

    const redacted = redactSensitiveText(raw);

    assert.match(redacted, /TOKEN=\[REDACTED:ENV\]/);
    assert.match(redacted, /GITHUB_TOKEN=\[REDACTED:ENV\]/);
    assert.match(redacted, /APP_SECRET=\[REDACTED:ENV\]/);
    assert.match(redacted, /DB_PASSWORD=\[REDACTED:ENV\]/);
    assert.match(redacted, /OPENAI_API_KEY=\[REDACTED:ENV\]/);
    assert.match(redacted, /NODE_ENV=test/);

    assert.doesNotMatch(redacted, /plain-token-value/);
    assert.doesNotMatch(redacted, /my secret value/);
    assert.doesNotMatch(redacted, /super-secret-pass/);
    assert.doesNotMatch(redacted, /raw-key-value/);
    assert.doesNotMatch(redacted, /\/Users\/alice/);
    assert.doesNotMatch(redacted, /\/home\/bob/);
    assert.doesNotMatch(redacted, /C:\\Users\\carol/);
    assert.doesNotMatch(redacted, /D:\/Users\/dave/);

    assert.match(redacted, /mac=\[REDACTED:PATH\]/);
    assert.match(redacted, /linux=\[REDACTED:PATH\]/);
    assert.match(redacted, /win=\[REDACTED:PATH\]/);
    assert.match(redacted, /winSlash=\[REDACTED:PATH\]/);
    assert.match(redacted, /rel=roles\/reviewer\.md/);
    assert.equal(redactSensitiveText(redacted), redacted);
  });

  it("redacts string lists cleanly with non-mutation", () => {
    const rawList = [
      "Checking /Users/alice/repo/file.ts",
      "GITHUB_TOKEN=ghp_1234567890abcdef",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "safe/relative/path.ts",
    ];
    const redactedList = redactStringList(rawList);
    assert.notEqual(redactedList, rawList);
    assert.equal(rawList[0], "Checking /Users/alice/repo/file.ts");
    assert.deepEqual(redactedList, [
      "Checking [REDACTED:PATH]",
      "GITHUB_TOKEN=[REDACTED:ENV]",
      "Authorization: Bearer [REDACTED:AUTH]",
      "safe/relative/path.ts",
    ]);
    assert.deepEqual(redactStringList([]), []);
    assert.deepEqual(redactStringList(redactedList), redactedList);
  });

  it("blocks prefix-spoofing redaction bypasses and skips redaction only for exact canonical tokens", () => {
    const spoofedText = [
      "GITHUB_TOKEN=[REDACTED:fake]ghp_realSecret123456",
      "RAW_TOKEN=[REDACTED:fake]unprefixedSecret999",
      "API_KEY=[REDACTED:ENV]sk-realSecret123456",
      "APP_SECRET=[REDACTED:lowercase]",
      "DB_PASSWORD=[REDACTED:]",
      'TOKEN="[REDACTED:fake]quoted-secret"',
      "VALID_TOKEN=[REDACTED:ENV]",
    ].join("\n");

    const redactedText = redactSensitiveText(spoofedText);
    assert.doesNotMatch(redactedText, /ghp_realSecret123456/);
    assert.doesNotMatch(redactedText, /unprefixedSecret999/);
    assert.doesNotMatch(redactedText, /sk-realSecret123456/);
    assert.doesNotMatch(redactedText, /\[REDACTED:fake\]/);
    assert.doesNotMatch(redactedText, /\[REDACTED:lowercase\]/);
    assert.doesNotMatch(redactedText, /\[REDACTED:\]/);
    assert.doesNotMatch(redactedText, /quoted-secret/);
    assert.match(redactedText, /GITHUB_TOKEN=\[REDACTED:ENV\]/);
    assert.match(redactedText, /RAW_TOKEN=\[REDACTED:ENV\]/);
    assert.match(redactedText, /API_KEY=\[REDACTED:ENV\]/);
    assert.match(redactedText, /APP_SECRET=\[REDACTED:ENV\]/);
    assert.match(redactedText, /DB_PASSWORD=\[REDACTED:ENV\]/);
    assert.match(redactedText, /TOKEN=\[REDACTED:ENV\]/);
    assert.match(redactedText, /VALID_TOKEN=\[REDACTED:ENV\]/);
    assert.equal(redactSensitiveText(redactedText), redactedText);
  });
});

describe("Unified Run Ledger round lifecycle, fencing & Verifier checkout validation", () => {
  it("opens Round 1 outside worktrees with blind dispatchPlan, supports idempotent resume, rejects conflicts/fencing, and survives worktree deletion", () => {
    const repo = createTempGitRepo();
    const worktreePath = join(repo.rootDir, "wt-ticket-5");
    repo.createWorktree(worktreePath, "ticket/5");
    const candidateSha = repo.commitFile("src/feature.ts", "export const v = 1;\n", "feat: add v", worktreePath);
    const env = createTestControlPlane("run-outside-wt", [repo.workDir, worktreePath]);

    try {
      // Cannot open fix round before Round 1 exists
      const prematureFix = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        headSha: candidateSha,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "open_fix_round",
      });
      assertNarrow(!prematureFix.ok);
      assert.equal(prematureFix.code, "invalid_state_transition");

      const opened = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        holderId: "coord-primary",
        runId: "run-outside-wt",
        ticketId: "ticket-5",
        headSha: candidateSha,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(opened.ok);
      assertNarrow(opened.action === "dispatch_round");
      assert.equal(opened.idempotent, false);
      assert.equal(opened.round, 1);
      assert.equal(opened.headSha, candidateSha);
      assert.equal(opened.fixRoundsUsed, 0);
      assert.equal(opened.roundsExecuted, 0);
      assert.deepEqual(opened.regressionChecklist, []);
      assert.deepEqual(opened.premiseStreaks, {});
      assert.deepEqual(opened.premiseAttacks, []);
      assert.equal(existsSync(env.paths.ledgerFile), true);

      // Blind dispatchPlan guarantees fresh context, read-only reviewers, credential stripping, and empty sibling hints
      assert.equal(opened.dispatchPlan.reviewers.length, 2);
      assert.equal(opened.dispatchPlan.verifiers.length, 1);
      for (const rev of opened.dispatchPlan.reviewers) {
        assert.equal(rev.freshContext, true);
        assert.equal(rev.blindIsolation, true);
        assert.equal(rev.readOnlySandbox, true);
        assert.equal(rev.stripGitHubWriteCredentials, true);
        assert.deepEqual(rev.siblingVerdicts, []);
        assert.deepEqual(rev.siblingSeatIds, []);
      }
      const verSpec = opened.dispatchPlan.verifiers[0];
      assert.equal(verSpec?.checkoutContract.requiredSha, candidateSha);
      assert.equal(verSpec?.checkoutContract.forbidImplementerWorktree, true);
      assert.equal(verSpec?.evidenceContract.requireArtifactRefs, true);

      // Idempotent resume returns identical round without re-opening
      const resumed = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-outside-wt",
        ticketId: "ticket-5",
        headSha: candidateSha,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(resumed.ok);
      assertNarrow(resumed.action === "dispatch_round");
      assert.equal(resumed.idempotent, true);
      assert.equal(resumed.round, 1);

      // open_fix_round rejected while Round 1 is open
      const fixWhileOpen = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        headSha: candidateSha,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "open_fix_round",
      });
      assertNarrow(!fixWhileOpen.ok);
      assert.equal(fixWhileOpen.code, "invalid_state_transition");

      // Contract conflicts rejected (headSha, policyVersion, requiredSeats)
      for (const override of [
        { headSha: SHA_2 },
        { policyVersion: "policy-v2" },
        { requiredSeats: [{ seatId: "r-only", role: "Reviewer" as const }, { seatId: "v-only", role: "Verifier" as const }] },
      ]) {
        const conflict = startOrResumeReviewRound({
          controlPlane: env.controlPlane,
          expectedEpoch: 1,
          runId: "run-outside-wt",
          ticketId: "ticket-5",
          headSha: candidateSha,
          requiredSeats: DEFAULT_SEATS,
          policyVersion: "policy-v1",
          ...override,
        });
        assertNarrow(!conflict.ok);
        assert.equal(conflict.code, "contract_conflict");
      }

      // Invalid contracts & runId mismatch rejected before lease mutation
      const badRunId = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "other-run",
        ticketId: "ticket-9",
        headSha: candidateSha,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(!badRunId.ok);
      assert.equal(badRunId.code, "run_id_mismatch");

      const invalidCases = [
        { ticketId: "  " },
        { headSha: "not-a-sha" },
        { policyVersion: "" },
        { maxFixRounds: 0 },
        { requiredSeats: [{ seatId: "r1", role: "Reviewer" as const }] },
        { requiredSeats: [{ seatId: "v1", role: "Verifier" as const }] },
        {
          requiredSeats: [
            { seatId: "dup", role: "Reviewer" as const },
            { seatId: "dup", role: "Verifier" as const },
          ],
        },
        {
          requiredSeats: [
            { seatId: "", role: "Reviewer" as const },
            { seatId: "v1", role: "Verifier" as const },
          ],
        },
      ];
      for (const bad of invalidCases) {
        const res = startOrResumeReviewRound({
          controlPlane: env.controlPlane,
          expectedEpoch: 1,
          ticketId: "ticket-9",
          headSha: candidateSha,
          requiredSeats: DEFAULT_SEATS,
          policyVersion: "policy-v1",
          ...bad,
        });
        assertNarrow(!res.ok);
        assert.equal(res.code, "invalid_contract");
      }

      // Stale Lease Epoch fences writes
      env.controlPlane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-secondary",
        tier: "secondary",
        expectedCurrentEpoch: 1,
      });
      assert.throws(
        () =>
          startOrResumeReviewRound({
            controlPlane: env.controlPlane,
            expectedEpoch: 1,
            ticketId: "ticket-10",
            headSha: candidateSha,
            requiredSeats: DEFAULT_SEATS,
            policyVersion: "policy-v1",
          }),
        StaleLeaseEpochError,
      );

      // Paused run returns run_not_running
      env.controlPlane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-paused",
        tier: "secondary",
        expectedCurrentEpoch: 2,
        status: "paused",
        pauseReason: {
          code: "human_intervention",
          message: "Paused",
          pausedAt: "2026-12-04T00:01:00.000Z",
        },
      });
      const pausedStart = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 3,
        ticketId: "ticket-10",
        headSha: candidateSha,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(!pausedStart.ok);
      assert.equal(pausedStart.code, "run_not_running");
      assert.equal(pausedStart.inactiveStatus, "paused");

      // Deleting the worktree leaves local Run Ledger intact outside worktrees
      repo.removeWorktree(worktreePath);
      const summaries = queryRedactedRetroLedgerSummaries(env.controlPlane);
      assert.equal(summaries.length, 1);
      assert.equal(summaries[0]?.headSha, candidateSha);
    } finally {
      env.cleanup();
      repo.cleanup();
    }
  });

  it("validates Verifier checkout purity across SHA, worktree isolation, and dirty workspace signals", () => {
    const cleanState: VerifierCheckoutState = {
      checkoutSha: SHA_1,
      isClean: true,
      stagedFiles: [],
      unstagedFiles: [],
      untrackedFiles: [],
      isImplementerWorktree: false,
    };
    assert.deepEqual(validateVerifierCheckout(cleanState, SHA_1), {
      valid: true,
      checkoutSha: SHA_1,
      cleanCheckout: true,
    });

    const badSha = validateVerifierCheckout({ ...cleanState, checkoutSha: "bad-sha" }, SHA_1);
    assertNarrow(!badSha.valid);
    assert.equal(badSha.code, "invalid_sha");

    const mismatch = validateVerifierCheckout({ ...cleanState, checkoutSha: SHA_2 }, SHA_1);
    assertNarrow(!mismatch.valid);
    assert.equal(mismatch.code, "head_sha_mismatch");

    const implWt = validateVerifierCheckout({ ...cleanState, isImplementerWorktree: true }, SHA_1);
    assertNarrow(!implWt.valid);
    assert.equal(implWt.code, "implementer_worktree_forbidden");

    for (const dirtyPatch of [
      { isClean: false },
      { stagedFiles: ["src/a.ts"] },
      { unstagedFiles: ["src/b.ts"] },
      { untrackedFiles: ["tmp.log"] },
    ]) {
      const dirty = validateVerifierCheckout({ ...cleanState, ...dirtyPatch }, SHA_1);
      assertNarrow(!dirty.valid);
      assert.equal(dirty.code, "dirty_workspace");
    }
  });
});

describe("Atomic verdict recording, autoFinalize modes, immutability & redacted PR comment", () => {
  it("validates batch verdicts per-payload, handles autoFinalize: false vs true & failedDispatchReason, preserves immutability, and redacts PR comments", () => {
    const env = createTestControlPlane("run-record-1");
    try {
      // Pre-validation rejects bad scalar inputs and unopened rounds
      const badInput = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: " ",
        round: 1,
        verdicts: [],
      });
      assertNarrow(!badInput.ok);
      assert.equal(badInput.code, "invalid_contract");

      const missingRound = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        round: 1,
        verdicts: [],
      });
      assertNarrow(!missingRound.ok);
      assert.equal(missingRound.code, "round_not_found");

      const opened = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-record-1",
        ticketId: "ticket-5",
        headSha: SHA_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(opened.ok);

      const failClaudPayload = makeReviewerPayload({
        runId: "run-record-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        seatId: "reviewer-claude",
        verdict: "FAIL",
        summary: "Found leak GITHUB_TOKEN=ghp_secret99999999 at /Users/alice/src/auth.ts",
        defects: [
          makeBlockingDefect({
            gate: "security",
            premise: "trust client input",
            summary: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig accepted from /Users/alice/app",
            filePath: "src/auth.ts",
            line: 42,
            recommendation: "Verify signature",
          }),
        ],
      });

      // Mixed batch: valid FAIL + duplicate identical + conflicting duplicate + all invalid variants, with autoFinalize: false
      const partialRes = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        round: 1,
        autoFinalize: false,
        verdicts: [
          undefined,
          "not-an-object",
          { ...failClaudPayload, verdict: "APPROVE" },
          { ...failClaudPayload, runId: "wrong-run" },
          { ...failClaudPayload, round: 9 },
          { ...failClaudPayload, headSha: SHA_2 },
          { ...failClaudPayload, seatId: "rogue-seat" },
          {
            ...makeVerifierPayload({
              runId: "run-record-1",
              ticketId: "ticket-5",
              round: 1,
              headSha: SHA_1,
            }),
            seatId: "reviewer-claude",
          },
          { ...failClaudPayload, verdict: "PASS" }, // PASS with blocking defect -> contradictory
          {
            ...failClaudPayload,
            verdict: "FAIL",
            defects: [makeBlockingDefect({ severity: "non_blocking" })],
          }, // FAIL without blocking defect -> contradictory
          {
            ...failClaudPayload,
            defects: [{ id: "bad", gate: "g", premise: "p", severity: "blocking", summary: "s", line: 0 }],
          },
          {
            ...failClaudPayload,
            defects: [{ id: "", gate: "g", premise: "p", severity: "critical", summary: "s" }],
          },
          {
            runId: "run-record-1",
            ticketId: "ticket-5",
            round: 1,
            headSha: SHA_1,
            seatId: "verifier-1",
            role: "Verifier",
            verdict: "PASS",
            summary: "Missing evidence",
            defects: [],
          },
          {
            runId: "run-record-1",
            ticketId: "ticket-5",
            round: 1,
            headSha: SHA_1,
            seatId: "verifier-1",
            role: "Verifier",
            verdict: "PASS",
            summary: "Dirty",
            defects: [],
            evidence: {
              checkoutSha: SHA_1,
              cleanCheckout: false,
              commands: [{ command: "npm test", exitCode: 0, artifactRefs: ["a.log"] }],
            },
          },
          {
            runId: "run-record-1",
            ticketId: "ticket-5",
            round: 1,
            headSha: SHA_1,
            seatId: "verifier-1",
            role: "Verifier",
            verdict: "PASS",
            summary: "Wrong checkout SHA",
            defects: [],
            evidence: makeCleanEvidence(SHA_2, 0),
          },
          {
            runId: "run-record-1",
            ticketId: "ticket-5",
            round: 1,
            headSha: SHA_1,
            seatId: "verifier-1",
            role: "Verifier",
            verdict: "PASS",
            summary: "Empty artifactRefs",
            defects: [],
            evidence: makeCleanEvidence(SHA_1, 0, []),
          },
          {
            runId: "run-record-1",
            ticketId: "ticket-5",
            round: 1,
            headSha: SHA_1,
            seatId: "verifier-1",
            role: "Verifier",
            verdict: "PASS",
            summary: "Non-zero exit with PASS",
            defects: [],
            evidence: makeCleanEvidence(SHA_1, 1),
          },
          failClaudPayload,
          failClaudPayload, // idempotent duplicate in same batch
          { ...failClaudPayload, verdict: "PASS", defects: [], summary: "Overwrite attempt" },
        ],
      });
      assertNarrow(partialRes.ok);
      assert.equal(partialRes.roundStatus, "open");
      assertNarrow(partialRes.outcome.status === "open");
      assert.deepEqual(partialRes.outcome.missingSeatIds, ["reviewer-codex", "verifier-1"]);
      assert.deepEqual(
        partialRes.rejectedVerdicts.map((r) => r.code),
        [
          "invalid_schema",
          "invalid_verdict",
          "run_id_mismatch",
          "invalid_schema",
          "head_sha_mismatch",
          "unknown_seat",
          "role_mismatch",
          "contradictory_verdict",
          "contradictory_verdict",
          "invalid_schema",
          "invalid_schema",
          "missing_verifier_evidence",
          "dirty_checkout_rejected",
          "head_sha_mismatch",
          "missing_verifier_evidence",
          "contradictory_verdict",
          "conflicting_duplicate_verdict",
        ],
      );
      // Redacted PR comment strips secrets & local paths while showing MISSING seats
      assert.match(partialRes.redactedPrComment, /Read-Only/);
      assert.match(partialRes.redactedPrComment, /`reviewer-codex` \(Reviewer\): \*\*MISSING\*\*/);
      assert.match(partialRes.redactedPrComment, /`verifier-1` \(Verifier\): \*\*MISSING\*\*/);
      assert.doesNotMatch(partialRes.redactedPrComment, /ghp_secret99999999/);
      assert.doesNotMatch(partialRes.redactedPrComment, /eyJhbGciOiJIUzI1NiJ9/);
      assert.doesNotMatch(partialRes.redactedPrComment, /\/Users\/alice/);
      assert.match(partialRes.redactedPrComment, /\[REDACTED:ENV\]/);
      assert.match(partialRes.redactedPrComment, /\[REDACTED:AUTH\]/);
      assert.match(partialRes.redactedPrComment, /\[REDACTED:PATH\]/);

      // Complete remaining seats -> auto-finalizes round as "failed" (blocking seat failure)
      const codexPayload = makeReviewerPayload({
        runId: "run-record-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        seatId: "reviewer-codex",
        verdict: "PASS",
      });
      const verPayload = makeVerifierPayload({
        runId: "run-record-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        artifactRefs: ["/Users/alice/evidence/r1.log"],
      });
      const finalized = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        round: 1,
        verdicts: [codexPayload, verPayload],
      });
      assertNarrow(finalized.ok);
      assert.equal(finalized.roundStatus, "failed");
      assert.equal(finalized.evaluation.verdict, "FAIL");
      assert.deepEqual(finalized.evaluation.passedSeatIds, ["reviewer-codex", "verifier-1"]);
      assert.deepEqual(finalized.evaluation.failedSeatIds, ["reviewer-claude"]);
      assertNarrow(finalized.outcome.status === "needs_fix");
      assert.match(finalized.redactedPrComment, /#### Verification Evidence/);
      assert.doesNotMatch(finalized.redactedPrComment, /\/Users\/alice/);

      // Idempotent replay on finalized round succeeds cleanly; altered replay returns round_finalized
      const replayRes = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        round: 1,
        verdicts: [
          failClaudPayload,
          verPayload,
          { ...verPayload, evidence: makeCleanEvidence(SHA_1, 0, ["other.log"]) },
          { ...codexPayload, headSha: SHA_2 },
        ],
      });
      assertNarrow(replayRes.ok);
      assert.equal(replayRes.roundStatus, "failed");
      assert.deepEqual(
        replayRes.rejectedVerdicts.map((r) => r.code),
        ["round_finalized", "round_finalized"],
      );
    } finally {
      env.cleanup();
    }
  });

  it("auto-finalizes incomplete rounds (autoFinalize: true) and failedDispatchReason rounds, and maps paused runs to run_not_running", () => {
    const env = createTestControlPlane("run-autofail-1");
    try {
      // Ticket A: incomplete verdicts with default autoFinalize: true -> failed
      const startA = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-a",
        headSha: SHA_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "v1",
      });
      assertNarrow(startA.ok);
      const incompleteA = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-a",
        round: 1,
        verdicts: [
          makeReviewerPayload({
            runId: "run-autofail-1",
            ticketId: "ticket-a",
            round: 1,
            headSha: SHA_1,
            seatId: "reviewer-claude",
            verdict: "PASS",
          }),
        ],
      });
      assertNarrow(incompleteA.ok);
      assert.equal(incompleteA.roundStatus, "failed");
      assert.equal(incompleteA.evaluation.verdict, "FAIL");
      assert.deepEqual(incompleteA.evaluation.missingSeatIds, ["reviewer-codex", "verifier-1"]);
      assertNarrow(incompleteA.outcome.status === "needs_fix");

      // Ticket B: explicit failedDispatchReason overrides autoFinalize: false -> failed
      const startB = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-b",
        headSha: SHA_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "v1",
      });
      assertNarrow(startB.ok);
      const failedDispatchB = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-b",
        round: 1,
        autoFinalize: false,
        failedDispatchReason: "completion_timeout",
        verdicts: [],
      });
      assertNarrow(failedDispatchB.ok);
      assert.equal(failedDispatchB.roundStatus, "failed");
      assertNarrow(failedDispatchB.outcome.status === "needs_fix");

      // Paused run -> run_not_running
      env.controlPlane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-paused",
        tier: "primary",
        expectedCurrentEpoch: 1,
        status: "paused",
        pauseReason: {
          code: "budget_exceeded",
          message: "Budget limit hit",
          pausedAt: "2026-12-04T00:02:00.000Z",
        },
      });
      const pausedRecord = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 2,
        ticketId: "ticket-b",
        round: 1,
        verdicts: [],
      });
      assertNarrow(!pausedRecord.ok);
      assert.equal(pausedRecord.code, "run_not_running");
      assert.equal(pausedRecord.inactiveStatus, "paused");
    } finally {
      env.cleanup();
    }
  });
});

describe("Multi-round convergence, maxFixRounds=3 circuit breaker & persisted Attack the Premise", () => {
  it("enforces Attack the Premise on consecutive fix failures, requires all triggered premises atomically, resets non-repeating streaks, and supports approval or circuit_breaker at maxFixRounds=3", () => {
    const envPass = createTestControlPlane("run-conv-pass");
    const envBreaker = createTestControlPlane("run-conv-breaker");
    try {
      // submitPremiseReflections rejects invalid_contract and awaiting_round
      const badReflect = submitPremiseReflections({
        controlPlane: envPass.controlPlane,
        expectedEpoch: 1,
        ticketId: " ",
        attacks: [],
      });
      assertNarrow(!badReflect.ok);
      assert.equal(badReflect.code, "invalid_contract");

      const awaitingReflect = submitPremiseReflections({
        controlPlane: envPass.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        attacks: [],
      });
      assertNarrow(!awaitingReflect.ok);
      assert.equal(awaitingReflect.code, "premise_attack_not_required");

      // Round 1 FAIL -> needs_fix (fixRoundsUsed=0, premiseStreaks={} because initial Round 1 does not start streaks)
      const defectA = makeBlockingDefect({
        id: "d-a",
        gate: "spec_fit",
        premise: "shared mutex",
        filePath: "src/lock.ts",
        line: 10,
        recommendation: "Isolate queues",
      });
      const defectB = makeBlockingDefect({
        id: "d-b",
        gate: "security",
        premise: "trust caller",
      });
      const defectTransient = makeBlockingDefect({
        id: "d-t",
        gate: "style",
        premise: "transient issue",
      });

      const r1 = executeRoundWithVerdicts({
        controlPlane: envPass.controlPlane,
        runId: "run-conv-pass",
        ticketId: "ticket-5",
        headSha: SHA_1,
        claudeVerdict: "FAIL",
        claudeDefects: [defectA, makeBlockingDefect({ id: "nb-1", severity: "non_blocking" })],
      });
      assertNarrow(r1.recorded.outcome.status === "needs_fix");
      assert.equal(r1.recorded.outcome.fixRoundsUsed, 0);
      assert.equal(r1.recorded.outcome.roundsExecuted, 1);
      assert.deepEqual(r1.recorded.outcome.premiseStreaks, {});
      assert.equal(r1.recorded.outcome.regressionChecklist.length, 1);
      assert.equal(r1.recorded.outcome.regressionChecklist[0]?.filePath, "src/lock.ts");
      assert.equal(r1.recorded.outcome.regressionChecklist[0]?.line, 10);

      // Resuming when needs_fix reports action: "needs_fix"; submitPremiseReflections is a no-op
      const resumeR1 = startOrResumeReviewRound({
        controlPlane: envPass.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        headSha: SHA_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(resumeR1.ok && resumeR1.action === "needs_fix");
      const noopReflect = submitPremiseReflections({
        controlPlane: envPass.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        attacks: [],
      });
      assertNarrow(noopReflect.ok);
      assert.equal(noopReflect.persistedCount, 0);

      const unexpectedReflect = submitPremiseReflections({
        controlPlane: envPass.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        attacks: [
          {
            gate: "concurrency",
            premise: "shared mutex",
            premiseStatement: "Unrequested premise claim",
            removalAction: "Should be rejected when needs_fix",
            recordedAt: "2026-12-04T00:04:00.000Z",
          },
        ],
      });
      assertNarrow(!unexpectedReflect.ok);
      assert.equal(unexpectedReflect.code, "premise_attack_not_required");

      // Fix 1 (Round 2) FAIL on defectA, defectB, defectTransient -> streak=1 for all 3
      const r2 = executeRoundWithVerdicts({
        controlPlane: envPass.controlPlane,
        runId: "run-conv-pass",
        ticketId: "ticket-5",
        headSha: SHA_2,
        mode: "open_fix_round",
        claudeVerdict: "FAIL",
        claudeDefects: [defectA, defectTransient],
        codexVerdict: "FAIL",
        codexDefects: [defectB],
      });
      assertNarrow(r2.recorded.outcome.status === "needs_fix");
      assert.equal(r2.recorded.outcome.fixRoundsUsed, 1);
      assert.deepEqual(r2.recorded.outcome.premiseStreaks, {
        "spec_fit::shared mutex": 1,
        "style::transient issue": 1,
        "security::trust caller": 1,
      });

      // Fix 2 (Round 3) FAIL on defectA (different casing/spacing) & defectB, dropping defectTransient
      const r3 = executeRoundWithVerdicts({
        controlPlane: envPass.controlPlane,
        runId: "run-conv-pass",
        ticketId: "ticket-5",
        headSha: SHA_3,
        mode: "open_fix_round",
        claudeVerdict: "FAIL",
        claudeDefects: [makeBlockingDefect({ gate: " Spec_Fit ", premise: "Shared   Mutex" })],
        codexVerdict: "FAIL",
        codexDefects: [defectB],
      });
      assertNarrow(r3.recorded.outcome.status === "needs_premise_attack");
      assert.equal(r3.recorded.outcome.fixRoundsUsed, 2);
      assert.equal(r3.recorded.outcome.triggeredPremises.length, 2);
      assert.equal(r3.recorded.outcome.premiseStreaks["style::transient issue"], undefined);

      // Resume reports needs_premise_attack; open_fix_round blocked by premise_attack_required
      const resumeR3 = startOrResumeReviewRound({
        controlPlane: envPass.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        headSha: SHA_3,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(resumeR3.ok && resumeR3.action === "needs_premise_attack");
      const blockedR4 = startOrResumeReviewRound({
        controlPlane: envPass.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        headSha: SHA_4,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "open_fix_round",
      });
      assertNarrow(!blockedR4.ok);
      assert.equal(blockedR4.code, "premise_attack_required");

      const validAttackA = {
        gate: "spec_fit",
        premise: "shared mutex",
        premiseStatement: "Shared mutex causes lock inversion",
        removalAction: "Replaced with per-worker queues",
        imbalanceActors: ["Implementer", "Reviewer"],
        recordedAt: "2026-12-04T00:05:00.000Z",
      };
      const validAttackB = {
        gate: "security",
        premise: "trust caller",
        premiseStatement: "Caller payload cannot be trusted",
        removalAction: "Added strict schema validation",
        recordedAt: "2026-12-04T00:05:01.000Z",
      };

      // Reject malformed attack (including imbalanceActors: [])
      for (const badAttack of [
        { ...validAttackA, gate: "" },
        { ...validAttackA, imbalanceActors: [] },
        { ...validAttackA, imbalanceActors: ["  "] },
      ]) {
        const badRes = submitPremiseReflections({
          controlPlane: envPass.controlPlane,
          expectedEpoch: 1,
          ticketId: "ticket-5",
          attacks: [badAttack],
        });
        assertNarrow(!badRes.ok);
        assert.equal(badRes.code, "invalid_premise_attack");
      }

      // Reject untriggered premise
      const untriggered = submitPremiseReflections({
        controlPlane: envPass.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        attacks: [{ ...validAttackA, premise: "unrelated premise" }],
      });
      assertNarrow(!untriggered.ok);
      assert.equal(untriggered.code, "premise_not_triggered");

      // Partial attack (1 of 2) fails atomically with premise_attack_required and commits nothing
      const partialAttack = submitPremiseReflections({
        controlPlane: envPass.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        attacks: [validAttackA],
      });
      assertNarrow(!partialAttack.ok);
      assert.equal(partialAttack.code, "premise_attack_required");

      // Submitting all triggered premises persists atomically and unlocks needs_fix
      const committedAttacks = submitPremiseReflections({
        controlPlane: envPass.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        attacks: [validAttackA, validAttackB],
      });
      assertNarrow(committedAttacks.ok);
      assert.equal(committedAttacks.status, "needs_fix");
      assert.equal(committedAttacks.persistedCount, 2);
      assert.deepEqual(committedAttacks.premiseStreaks, {});
      assert.equal(committedAttacks.premiseAttacks.length, 2);
      assert.equal(committedAttacks.premiseAttacks[0]?.afterRound, 3);
      assert.equal(committedAttacks.premiseAttacks[0]?.recordedAtEpoch, 1);

      // Fix 3 (Round 4) PASS -> approved
      const r4Pass = executeRoundWithVerdicts({
        controlPlane: envPass.controlPlane,
        runId: "run-conv-pass",
        ticketId: "ticket-5",
        headSha: SHA_4,
        mode: "open_fix_round",
      });
      assertNarrow(r4Pass.recorded.outcome.status === "approved");
      assert.equal(r4Pass.recorded.outcome.approvedRound, 4);
      assert.equal(r4Pass.recorded.outcome.approvedHeadSha, SHA_4);
      assert.equal(r4Pass.recorded.outcome.fixRoundsUsed, 3);
      assert.equal(r4Pass.recorded.outcome.premiseAttacks.length, 2);

      const resumeApproved = startOrResumeReviewRound({
        controlPlane: envPass.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        headSha: SHA_4,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(resumeApproved.ok && resumeApproved.action === "approved");

      const reflectAfterApproved = submitPremiseReflections({
        controlPlane: envPass.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        attacks: [],
      });
      assertNarrow(!reflectAfterApproved.ok);
      assert.equal(reflectAfterApproved.code, "premise_attack_not_required");

      // Separate run: Fix 3 (Round 4) FAIL -> circuit_breaker max_fix_rounds_exceeded
      executeRoundWithVerdicts({
        controlPlane: envBreaker.controlPlane,
        runId: "run-conv-breaker",
        ticketId: "ticket-5",
        headSha: SHA_1,
        claudeVerdict: "FAIL",
        claudeDefects: [defectA],
      });
      executeRoundWithVerdicts({
        controlPlane: envBreaker.controlPlane,
        runId: "run-conv-breaker",
        ticketId: "ticket-5",
        headSha: SHA_2,
        mode: "open_fix_round",
        claudeVerdict: "FAIL",
        claudeDefects: [defectA],
      });
      executeRoundWithVerdicts({
        controlPlane: envBreaker.controlPlane,
        runId: "run-conv-breaker",
        ticketId: "ticket-5",
        headSha: SHA_3,
        mode: "open_fix_round",
        claudeVerdict: "FAIL",
        claudeDefects: [defectA],
      });
      const unlocked = submitPremiseReflections({
        controlPlane: envBreaker.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        attacks: [validAttackA],
      });
      assertNarrow(unlocked.ok);
      const r4Fail = executeRoundWithVerdicts({
        controlPlane: envBreaker.controlPlane,
        runId: "run-conv-breaker",
        ticketId: "ticket-5",
        headSha: SHA_4,
        mode: "open_fix_round",
        claudeVerdict: "FAIL",
        claudeDefects: [defectA],
      });
      assertNarrow(r4Fail.recorded.outcome.status === "circuit_breaker");
      assert.equal(r4Fail.recorded.outcome.scope, "ticket");
      assert.equal(r4Fail.recorded.outcome.breakerReason, "max_fix_rounds_exceeded");
      assert.equal(r4Fail.recorded.outcome.lastFailedRound, 4);
      assert.equal(r4Fail.recorded.outcome.fixRoundsUsed, 3);
      assert.equal(r4Fail.recorded.outcome.roundsExecuted, 4);
      assert.equal(r4Fail.recorded.outcome.premiseAttacks.length, 1);

      const resumeBreaker = startOrResumeReviewRound({
        controlPlane: envBreaker.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        headSha: SHA_4,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(resumeBreaker.ok && resumeBreaker.action === "circuit_breaker");

      // Paused run check on submitPremiseReflections
      envBreaker.controlPlane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-paused",
        tier: "primary",
        expectedCurrentEpoch: 1,
        status: "paused",
        pauseReason: {
          code: "human_intervention",
          message: "Paused",
          pausedAt: "2026-12-04T00:06:00.000Z",
        },
      });
      const pausedReflect = submitPremiseReflections({
        controlPlane: envBreaker.controlPlane,
        expectedEpoch: 2,
        ticketId: "ticket-5",
        attacks: [],
      });
      assertNarrow(!pausedReflect.ok);
      assert.equal(pausedReflect.code, "run_not_running");
    } finally {
      envPass.cleanup();
      envBreaker.cleanup();
    }
  });
});

describe("v1 backward compatibility, corruption/OS I/O guards & Coordinator takeover", () => {
  it("loads legacy v1 ledgers without premiseAttacks, throws LedgerValidationError on corruption, and never masks OS I/O errors", () => {
    const env = createTestControlPlane("run-compat-1");
    try {
      // Legacy schemaVersion: 1 JSON on disk WITHOUT premiseAttacks field
      const legacyV1Ledger = {
        schemaVersion: 1,
        runId: "run-compat-1",
        rounds: [
          {
            contract: {
              runId: "run-compat-1",
              ticketId: "ticket-legacy",
              round: 1,
              headSha: SHA_1,
              requiredSeats: DEFAULT_SEATS,
              policyVersion: "policy-v1",
              openedAt: "2026-12-04T00:00:01.000Z",
              openedAtEpoch: 1,
            },
            status: "failed",
            finalizedAt: "2026-12-04T00:00:02.000Z",
            finalizationReason: "blocking_seat_failure",
            verdicts: {
              "reviewer-claude": {
                ...makeReviewerPayload({
                  runId: "run-compat-1",
                  ticketId: "ticket-legacy",
                  round: 1,
                  headSha: SHA_1,
                  seatId: "reviewer-claude",
                  verdict: "FAIL",
                }),
                recordedAt: "2026-12-04T00:00:02.000Z",
                recordedAtEpoch: 1,
              },
            },
          },
        ],
      };
      writeFileSync(env.paths.ledgerFile, JSON.stringify(legacyV1Ledger, null, 2), "utf8");

      const resumedLegacy = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-legacy",
        headSha: SHA_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(resumedLegacy.ok && resumedLegacy.action === "needs_fix");
      assert.equal(resumedLegacy.lastFailedRound, 1);
      assert.deepEqual(resumedLegacy.premiseAttacks, []);

      // Corrupted JSON and malformed schema / premiseAttacks throw LedgerValidationError
      for (const badContent of [
        "{broken-json",
        JSON.stringify({ schemaVersion: 2, runId: "run-compat-1", rounds: [] }),
        JSON.stringify({ schemaVersion: 1, runId: "wrong-run", rounds: [] }),
        JSON.stringify({ schemaVersion: 1, runId: "run-compat-1", rounds: [{ bad: true }] }),
        JSON.stringify({
          ...legacyV1Ledger,
          rounds: [
            {
              ...legacyV1Ledger.rounds[0],
              verdicts: {
                "reviewer-claude": {
                  ...legacyV1Ledger.rounds[0]?.verdicts["reviewer-claude"],
                  seatId: "wrong-seat-key",
                },
              },
            },
          ],
        }),
        JSON.stringify({
          ...legacyV1Ledger,
          premiseAttacks: "not-an-array",
        }),
        JSON.stringify({
          ...legacyV1Ledger,
          premiseAttacks: [
            {
              ticketId: "ticket-legacy",
              afterRound: 1,
              gate: "g",
              premise: "p",
              premiseStatement: "s",
              removalAction: "r",
              imbalanceActors: [],
              recordedAt: "2026-12-04T00:00:03.000Z",
              recordedAtEpoch: 1,
            },
          ],
        }),
      ]) {
        writeFileSync(env.paths.ledgerFile, badContent, "utf8");
        assert.throws(
          () => queryRedactedRetroLedgerSummaries(env.controlPlane),
          LedgerValidationError,
        );
      }

      // OS I/O errors (EISDIR, EACCES) must NEVER be masked as LedgerValidationError
      rmSync(env.paths.ledgerFile, { force: true });
      mkdirSync(env.paths.ledgerFile, { recursive: true });
      assert.throws(
        () => queryRedactedRetroLedgerSummaries(env.controlPlane),
        (err: unknown) =>
          err instanceof Error &&
          !(err instanceof LedgerValidationError) &&
          "code" in err &&
          err.code === "EISDIR",
      );

      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        rmSync(env.paths.ledgerFile, { recursive: true, force: true });
        writeFileSync(env.paths.ledgerFile, JSON.stringify(legacyV1Ledger), "utf8");
        chmodSync(env.paths.ledgerFile, 0o000);
        try {
          assert.throws(
            () => queryRedactedRetroLedgerSummaries(env.controlPlane),
            (err: unknown) =>
              err instanceof Error &&
              !(err instanceof LedgerValidationError) &&
              "code" in err &&
              err.code === "EACCES",
          );
        } finally {
          chmodSync(env.paths.ledgerFile, 0o600);
        }
      }
    } finally {
      env.cleanup();
    }
  });

  it("reconstructs exact convergence state across Coordinator takeover mid-fix-round-2 and post-reflection crash", () => {
    const env = createTestControlPlane("run-takeover-1");
    try {
      const defect = makeBlockingDefect({
        id: "def-takeover",
        gate: "gate_a",
        premise: "premise_a",
        summary: "Still broken",
      });

      // Coordinator 1 (epoch 1): Round 1 FAIL -> Fix 1 Round 2 FAIL on (gate_a, premise_a)
      executeRoundWithVerdicts({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-takeover-1",
        ticketId: "ticket-9",
        headSha: SHA_1,
        claudeVerdict: "FAIL",
        claudeDefects: [defect],
      });
      executeRoundWithVerdicts({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-takeover-1",
        ticketId: "ticket-9",
        headSha: SHA_2,
        mode: "open_fix_round",
        claudeVerdict: "FAIL",
        claudeDefects: [defect],
      });

      // Coordinator 1 opens Round 3 (fixRoundsUsed=2) and records ONLY reviewer-claude with autoFinalize: false
      const openR3 = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        holderId: "coord-primary",
        runId: "run-takeover-1",
        ticketId: "ticket-9",
        headSha: SHA_3,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "open_fix_round",
      });
      assertNarrow(openR3.ok && openR3.action === "dispatch_round");
      assert.equal(openR3.round, 3);
      assert.equal(openR3.fixRoundsUsed, 2);

      const partialR3 = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        holderId: "coord-primary",
        ticketId: "ticket-9",
        round: 3,
        autoFinalize: false,
        verdicts: [
          makeReviewerPayload({
            runId: "run-takeover-1",
            ticketId: "ticket-9",
            round: 3,
            headSha: SHA_3,
            seatId: "reviewer-claude",
            verdict: "PASS",
          }),
        ],
      });
      assertNarrow(partialR3.ok);
      assert.equal(partialR3.roundStatus, "open");

      // Coordinator 1 crashes; epoch bumped to 2 for Coordinator 2
      env.controlPlane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-secondary",
        tier: "secondary",
        expectedCurrentEpoch: 1,
      });

      // Stale Coordinator 1 is fenced out on all mutating ledger APIs
      assert.throws(
        () =>
          startOrResumeReviewRound({
            controlPlane: env.controlPlane,
            expectedEpoch: 1,
            ticketId: "ticket-9",
            headSha: SHA_3,
            requiredSeats: DEFAULT_SEATS,
            policyVersion: "policy-v1",
          }),
        StaleLeaseEpochError,
      );
      assert.throws(
        () =>
          recordRoundVerdictsAndFinalize({
            controlPlane: env.controlPlane,
            expectedEpoch: 1,
            ticketId: "ticket-9",
            round: 3,
            verdicts: [],
          }),
        StaleLeaseEpochError,
      );
      assert.throws(
        () =>
          submitPremiseReflections({
            controlPlane: env.controlPlane,
            expectedEpoch: 1,
            ticketId: "ticket-9",
            attacks: [],
          }),
        StaleLeaseEpochError,
      );

      // Fresh Coordinator 2 resumes mid-fix-round-2 cleanly
      const takeoverR3 = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 2,
        holderId: "coord-secondary",
        runId: "run-takeover-1",
        ticketId: "ticket-9",
        headSha: SHA_3,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(takeoverR3.ok && takeoverR3.action === "dispatch_round");
      assert.equal(takeoverR3.idempotent, true);
      assert.equal(takeoverR3.round, 3);
      assert.equal(takeoverR3.headSha, SHA_3);
      assert.equal(takeoverR3.fixRoundsUsed, 2);
      assert.equal(takeoverR3.roundsExecuted, 2);
      assert.deepEqual(takeoverR3.premiseStreaks, { "gate_a::premise_a": 1 });
      assert.equal(takeoverR3.regressionChecklist.length, 1);
      assert.equal(takeoverR3.regressionChecklist[0]?.gate, "gate_a");
      // Blind dispatchPlan contains ONLY missing seats (reviewer-codex + verifier-1), never reviewer-claude
      assert.deepEqual(
        takeoverR3.dispatchPlan.reviewers.map((r) => r.seatId),
        ["reviewer-codex"],
      );
      assert.deepEqual(
        takeoverR3.dispatchPlan.verifiers.map((v) => v.seatId),
        ["verifier-1"],
      );
      assert.deepEqual(takeoverR3.dispatchPlan.reviewers[0]?.siblingVerdicts, []);
      assert.deepEqual(takeoverR3.dispatchPlan.reviewers[0]?.siblingSeatIds, []);

      // Coordinator 2 finishes Round 3 (FAIL on gate_a, premise_a) -> needs_premise_attack -> commits reflection
      const finishR3 = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 2,
        holderId: "coord-secondary",
        ticketId: "ticket-9",
        round: 3,
        verdicts: [
          makeReviewerPayload({
            runId: "run-takeover-1",
            ticketId: "ticket-9",
            round: 3,
            headSha: SHA_3,
            seatId: "reviewer-codex",
            verdict: "FAIL",
            defects: [defect],
          }),
          makeVerifierPayload({
            runId: "run-takeover-1",
            ticketId: "ticket-9",
            round: 3,
            headSha: SHA_3,
          }),
        ],
      });
      assertNarrow(finishR3.ok);
      assert.equal(finishR3.roundStatus, "failed");
      assertNarrow(finishR3.outcome.status === "needs_premise_attack");

      const reflected = submitPremiseReflections({
        controlPlane: env.controlPlane,
        expectedEpoch: 2,
        holderId: "coord-secondary",
        ticketId: "ticket-9",
        attacks: [
          {
            gate: "gate_a",
            premise: "premise_a",
            premiseStatement: "Assumption A fails",
            removalAction: "Removed assumption A",
            recordedAt: "2026-12-04T00:08:00.000Z",
          },
        ],
      });
      assertNarrow(reflected.ok);

      // Coordinator 2 crashes before Round 4 opens; Coordinator 3 takes over at epoch 3
      env.controlPlane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-tertiary",
        tier: "secondary",
        expectedCurrentEpoch: 2,
      });
      const takeoverAfterAttack = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 3,
        holderId: "coord-tertiary",
        runId: "run-takeover-1",
        ticketId: "ticket-9",
        headSha: SHA_3,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(takeoverAfterAttack.ok && takeoverAfterAttack.action === "needs_fix");
      assert.equal(takeoverAfterAttack.lastFailedRound, 3);
      assert.equal(takeoverAfterAttack.nextFixRound, 3);
      assert.equal(takeoverAfterAttack.fixRoundsUsed, 2);
      assert.equal(takeoverAfterAttack.roundsExecuted, 3);
      assert.deepEqual(takeoverAfterAttack.premiseStreaks, {});
      assert.equal(takeoverAfterAttack.premiseAttacks.length, 1);
      assert.equal(takeoverAfterAttack.premiseAttacks[0]?.afterRound, 3);
      assert.equal(takeoverAfterAttack.premiseAttacks[0]?.recordedAtEpoch, 2);
    } finally {
      env.cleanup();
    }
  });
});

describe("Three read-only domain queries (verifyMergeGateRelease, queryApprovedRoundEvidencePaths, queryRedactedRetroLedgerSummaries)", () => {
  it("enforces all Merge Gate ledger release checks and resolves approved evidence paths & redacted retro summaries", () => {
    const env = createTestControlPlane("run-queries-1");
    try {
      // Missing ledger file returns [] for retro summaries and [] for evidence paths
      assert.deepEqual(queryRedactedRetroLedgerSummaries(env.controlPlane), []);
      assert.deepEqual(
        queryApprovedRoundEvidencePaths(env.controlPlane, { ticketId: "t1", round: 1 }),
        [],
      );

      // Passed Round 1 on ticket-pass (with relative + absolute evidence refs + secret in summary)
      const absEvidence = join(env.paths.evidenceDir, "abs-verify.log");
      const openPass = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-pass",
        headSha: SHA_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "v1",
      });
      assertNarrow(openPass.ok);
      const recPass = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-pass",
        round: 1,
        verdicts: [
          makeReviewerPayload({
            runId: "run-queries-1",
            ticketId: "ticket-pass",
            round: 1,
            headSha: SHA_1,
            seatId: "reviewer-claude",
            verdict: "PASS",
            summary: "Approved ghp_1234567890abcdef",
            defects: [makeBlockingDefect({ severity: "non_blocking" })],
          }),
          makeReviewerPayload({
            runId: "run-queries-1",
            ticketId: "ticket-pass",
            round: 1,
            headSha: SHA_1,
            seatId: "reviewer-codex",
            verdict: "PASS",
          }),
          makeVerifierPayload({
            runId: "run-queries-1",
            ticketId: "ticket-pass",
            round: 1,
            headSha: SHA_1,
            artifactRefs: ["evidence/rel-verify.log", absEvidence],
          }),
        ],
      });
      assertNarrow(recPass.ok);

      // Open Round 1 on ticket-open (missing verifier seat)
      const openIncomplete = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-open",
        headSha: SHA_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "v1",
      });
      assertNarrow(openIncomplete.ok);
      recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "ticket-open",
        round: 1,
        autoFinalize: false,
        verdicts: [
          makeReviewerPayload({
            runId: "run-queries-1",
            ticketId: "ticket-open",
            round: 1,
            headSha: SHA_2,
            seatId: "reviewer-claude",
            verdict: "PASS",
          }),
        ],
      });

      // Failed Round 1 on ticket-fail
      executeRoundWithVerdicts({
        controlPlane: env.controlPlane,
        runId: "run-queries-1",
        ticketId: "ticket-fail",
        headSha: SHA_3,
        claudeVerdict: "FAIL",
        claudeDefects: [makeBlockingDefect()],
      });

      // 1. verifyMergeGateRelease checks
      const releaseOk = verifyMergeGateRelease(env.controlPlane, {
        runId: "run-queries-1",
        ticketId: "ticket-pass",
        round: 1,
        headSha: SHA_1,
      });
      assertNarrow(releaseOk.ok);
      assert.equal(releaseOk.evaluation.verdict, "PASS");
      assert.equal(releaseOk.hasCompleteVerifierEvidence, true);

      const wrongRun = verifyMergeGateRelease(env.controlPlane, {
        runId: "wrong-run",
        ticketId: "missing",
        round: 99,
        headSha: SHA_1,
      });
      assertNarrow(!wrongRun.ok);
      assert.equal(wrongRun.code, "run_id_mismatch");
      assert.equal(wrongRun.evaluation?.verdict, "FAIL");

      const notFound = verifyMergeGateRelease(env.controlPlane, {
        runId: "run-queries-1",
        ticketId: "unknown-ticket",
        round: 1,
        headSha: SHA_1,
      });
      assertNarrow(!notFound.ok);
      assert.equal(notFound.code, "ledger_round_not_found");

      const shaMismatch = verifyMergeGateRelease(env.controlPlane, {
        runId: "run-queries-1",
        ticketId: "ticket-pass",
        round: 1,
        headSha: SHA_2,
      });
      assertNarrow(!shaMismatch.ok);
      assert.equal(shaMismatch.code, "ledger_head_sha_mismatch");

      const missingSeat = verifyMergeGateRelease(env.controlPlane, {
        runId: "run-queries-1",
        ticketId: "ticket-open",
        round: 1,
        headSha: SHA_2,
      });
      assertNarrow(!missingSeat.ok);
      assert.equal(missingSeat.code, "ledger_missing_seat");

      const seatFailed = verifyMergeGateRelease(env.controlPlane, {
        runId: "run-queries-1",
        ticketId: "ticket-fail",
        round: 1,
        headSha: SHA_3,
      });
      assertNarrow(!seatFailed.ok);
      assert.equal(seatFailed.code, "ledger_seat_failed");

      // 2. queryApprovedRoundEvidencePaths checks
      assert.deepEqual(
        queryApprovedRoundEvidencePaths(env.controlPlane, {
          ticketId: "ticket-pass",
          round: 1,
          headSha: SHA_1,
        }),
        [join(env.paths.runDir, "evidence/rel-verify.log"), absEvidence],
      );
      assert.deepEqual(
        queryApprovedRoundEvidencePaths(env.controlPlane, {
          ticketId: "ticket-pass",
          round: 1,
          headSha: SHA_2,
        }),
        [],
      );
      assert.deepEqual(
        queryApprovedRoundEvidencePaths(env.controlPlane, { ticketId: "ticket-open", round: 1 }),
        [],
      );
      assert.deepEqual(
        queryApprovedRoundEvidencePaths(env.controlPlane, { ticketId: "ticket-fail", round: 1 }),
        [],
      );

      // 3. queryRedactedRetroLedgerSummaries checks
      const retroSummaries = queryRedactedRetroLedgerSummaries(env.controlPlane);
      assert.equal(retroSummaries.length, 3);
      const passSummary = retroSummaries[0];
      assert.equal(passSummary?.status, "passed");
      const claudeSummary = passSummary?.seatVerdicts.find((s) => s.seatId === "reviewer-claude");
      assert.equal(claudeSummary?.blockingDefectCount, 0);
      assert.doesNotMatch(claudeSummary?.summary ?? "", /ghp_1234567890abcdef/);
      assert.match(claudeSummary?.summary ?? "", /\[REDACTED:TOKEN\]/);
      const verifierSummary = passSummary?.seatVerdicts.find((s) => s.seatId === "verifier-1");
      assert.deepEqual(verifierSummary?.verifiedCommands, [
        "node --test tests/ledger-convergence.test.ts (exit=0)",
      ]);

      // Tamper disk ledger for contradictory PASS and empty artifactRefs checks
      const rawJson: unknown = JSON.parse(readFileSync(env.paths.ledgerFile, "utf8"));
      assertNarrow(isPlainRecord(rawJson) && Array.isArray(rawJson.rounds));
      const round0 = rawJson.rounds[0];
      assertNarrow(isPlainRecord(round0) && isPlainRecord(round0.verdicts));
      const verifierEntry = round0.verdicts["verifier-1"];
      assertNarrow(
        isPlainRecord(verifierEntry) &&
          isPlainRecord(verifierEntry.evidence) &&
          Array.isArray(verifierEntry.evidence.commands),
      );
      const firstCmd = verifierEntry.evidence.commands[0];
      assertNarrow(isPlainRecord(firstCmd));
      firstCmd.artifactRefs = [];
      writeFileSync(env.paths.ledgerFile, JSON.stringify(rawJson), "utf8");
      const noArtifactsRelease = verifyMergeGateRelease(env.controlPlane, {
        runId: "run-queries-1",
        ticketId: "ticket-pass",
        round: 1,
        headSha: SHA_1,
      });
      assertNarrow(noArtifactsRelease.ok);
      assert.equal(noArtifactsRelease.hasCompleteVerifierEvidence, false);

      const codexEntry = round0.verdicts["reviewer-codex"];
      assertNarrow(isPlainRecord(codexEntry));
      codexEntry.defects = [makeBlockingDefect()];
      writeFileSync(env.paths.ledgerFile, JSON.stringify(rawJson), "utf8");
      const contradictoryRelease = verifyMergeGateRelease(env.controlPlane, {
        runId: "run-queries-1",
        ticketId: "ticket-pass",
        round: 1,
        headSha: SHA_1,
      });
      assertNarrow(!contradictoryRelease.ok);
      assert.equal(contradictoryRelease.code, "ledger_contradictory_verdict");
    } finally {
      env.cleanup();
    }
  });
});

describe("Post-approval base_ref_drifted re-verification rounds (#53)", () => {
  it("transitions approved(H1, B1) -> reverify_after_base_drift -> approved(H2, B2), preserves Round 1 audit history, and blocks stale approvals and base mismatches", () => {
    const env = createTestControlPlane("run-drift-1");
    try {
      const r1 = executeRoundWithVerdicts({
        controlPlane: env.controlPlane,
        runId: "run-drift-1",
        ticketId: "T181",
        headSha: SHA_1,
        baseRefOid: BASE_1,
      });
      assert.equal(r1.recorded.outcome.status, "approved");

      // Unchanged baseRefOid rejected; missing baseRefOid rejected
      const missingBase = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-1",
        ticketId: "T181",
        headSha: SHA_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
      });
      assertNarrow(!missingBase.ok);
      assert.equal(missingBase.code, "invalid_contract");

      const sameBase = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-1",
        ticketId: "T181",
        headSha: SHA_2,
        baseRefOid: BASE_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
      });
      assertNarrow(!sameBase.ok);
      assert.equal(sameBase.code, "invalid_state_transition");

      // Transition to Round 2 base_drift_reverify on (SHA_2, BASE_2)
      const r2 = executeRoundWithVerdicts({
        controlPlane: env.controlPlane,
        runId: "run-drift-1",
        ticketId: "T181",
        headSha: SHA_2,
        baseRefOid: BASE_2,
        mode: "reverify_after_base_drift",
        maxRequeuePerTicket: 2,
      });
      assert.equal(r2.started.round, 2);
      assert.equal(r2.started.roundKind, "base_drift_reverify");
      assert.equal(r2.started.baseRefOid, BASE_2);
      assert.equal(r2.started.fixRoundsUsed, 0);
      assert.equal(r2.started.baseDriftRequeuesUsed, 1);
      assert.equal(r2.recorded.outcome.status, "approved");
      if (r2.recorded.outcome.status === "approved") {
        assert.equal(r2.recorded.outcome.approvedRound, 2);
        assert.equal(r2.recorded.outcome.approvedHeadSha, SHA_2);
        assert.equal(r2.recorded.outcome.approvedBaseRefOid, BASE_2);
        assert.equal(r2.recorded.outcome.fixRoundsUsed, 0);
        assert.equal(r2.recorded.outcome.baseDriftRequeuesUsed, 1);
      }
      assert.match(r2.recorded.redactedPrComment, /Locked Base OID/);
      assert.match(r2.recorded.redactedPrComment, /base_drift_reverify/);

      // Duplicate drift event after approval of (SHA_2, BASE_2) is idempotent without consuming budget
      const dupAfterApproval = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-1",
        ticketId: "T181",
        headSha: SHA_2,
        baseRefOid: BASE_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxRequeuePerTicket: 1,
      });
      assertNarrow(dupAfterApproval.ok && dupAfterApproval.action === "approved");
      assert.equal(dupAfterApproval.idempotent, true);
      assert.equal(dupAfterApproval.approvedRound, 2);
      assert.equal(dupAfterApproval.baseDriftRequeuesUsed, 1);

      // Audit history retains BOTH Round 1 (passed) and Round 2 (passed, base_drift_reverify)
      const summaries = queryRedactedRetroLedgerSummaries(env.controlPlane);
      assert.equal(summaries.length, 2);
      assert.equal(summaries[0]?.round, 1);
      assert.equal(summaries[0]?.status, "passed");
      assert.equal(summaries[0]?.baseRefOid, BASE_1);
      assert.equal(summaries[1]?.round, 2);
      assert.equal(summaries[1]?.roundKind, "base_drift_reverify");
      assert.equal(summaries[1]?.baseRefOid, BASE_2);

      // Merge Gate release rejects stale Round 1 and mismatched baseRefOid, passes Round 2 (SHA_2, BASE_2)
      const staleR1 = verifyMergeGateRelease(env.controlPlane, {
        runId: "run-drift-1",
        ticketId: "T181",
        round: 1,
        headSha: SHA_1,
        baseRefOid: BASE_1,
      });
      assertNarrow(!staleR1.ok);
      assert.equal(staleR1.code, "ledger_round_superseded");

      const wrongBase = verifyMergeGateRelease(env.controlPlane, {
        runId: "run-drift-1",
        ticketId: "T181",
        round: 2,
        headSha: SHA_2,
        baseRefOid: BASE_1,
      });
      assertNarrow(!wrongBase.ok);
      assert.equal(wrongBase.code, "ledger_base_ref_mismatch");

      const missingQueryBase = verifyMergeGateRelease(env.controlPlane, {
        runId: "run-drift-1",
        ticketId: "T181",
        round: 2,
        headSha: SHA_2,
      });
      assertNarrow(!missingQueryBase.ok);
      assert.equal(missingQueryBase.code, "ledger_base_ref_mismatch");

      const okR2 = verifyMergeGateRelease(env.controlPlane, {
        runId: "run-drift-1",
        ticketId: "T181",
        round: 2,
        headSha: SHA_2,
        baseRefOid: BASE_2,
      });
      assertNarrow(okR2.ok);
      assert.equal(okR2.evaluation.baseRefOid, BASE_2);
      assert.equal(queryTicketBaseDriftRequeueCounts(env.controlPlane).get("T181"), 1);
    } finally {
      env.cleanup();
    }
  });

  it("supersedes open re-verification round on mid-reverification second drift, enforces maxRequeuePerTicket, and keeps fixRoundsUsed separate until real defects appear", () => {
    const env = createTestControlPlane("run-drift-2");
    try {
      // Cannot reverify from awaiting_round
      const beforeR1 = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_1,
        baseRefOid: BASE_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
      });
      assertNarrow(!beforeR1.ok);
      assert.equal(beforeR1.code, "invalid_state_transition");

      // Ticket uses 1 fix round before initial approval (maxFixRounds = 2)
      executeRoundWithVerdicts({
        controlPlane: env.controlPlane,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_1,
        baseRefOid: BASE_1,
        maxFixRounds: 2,
        claudeVerdict: "FAIL",
        claudeDefects: [makeBlockingDefect({ id: "d1", premise: "p1" })],
      });
      const r2Pass = executeRoundWithVerdicts({
        controlPlane: env.controlPlane,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_2,
        baseRefOid: BASE_1,
        mode: "open_fix_round",
        maxFixRounds: 2,
      });
      assert.equal(r2Pass.recorded.outcome.status, "approved");
      assert.equal(r2Pass.recorded.outcome.fixRoundsUsed, 1);

      // Drift 1: open Round 3 on (SHA_3, BASE_2), record partial verdict
      const drift1 = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_3,
        baseRefOid: BASE_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxFixRounds: 2,
        maxRequeuePerTicket: 2,
      });
      assertNarrow(drift1.ok && drift1.action === "dispatch_round");
      assert.equal(drift1.round, 3);
      assert.equal(drift1.fixRoundsUsed, 1);
      assert.equal(drift1.baseDriftRequeuesUsed, 1);

      // Duplicate drift 1 while open is idempotent; conflicting head on same base is contract_conflict
      const dupOpen = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_3,
        baseRefOid: BASE_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxFixRounds: 2,
        maxRequeuePerTicket: 1,
      });
      assertNarrow(dupOpen.ok && dupOpen.action === "dispatch_round");
      assert.equal(dupOpen.idempotent, true);
      assert.equal(dupOpen.round, 3);

      const badHeadSameBase = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_4,
        baseRefOid: BASE_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxRequeuePerTicket: 2,
      });
      assertNarrow(!badHeadSameBase.ok);
      assert.equal(badHeadSameBase.code, "contract_conflict");

      recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "T-mid",
        round: 3,
        autoFinalize: false,
        verdicts: [
          makeReviewerPayload({
            runId: "run-drift-2",
            ticketId: "T-mid",
            round: 3,
            headSha: SHA_3,
            seatId: "reviewer-claude",
            verdict: "PASS",
          }),
        ],
      });

      // Mid-reverification Drift 2 (BASE_2 -> BASE_3): supersedes open Round 3 and opens Round 4
      const drift2 = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_4,
        baseRefOid: BASE_3,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxFixRounds: 2,
        maxRequeuePerTicket: 2,
      });
      assertNarrow(drift2.ok && drift2.action === "dispatch_round");
      assert.equal(drift2.round, 4);
      assert.equal(drift2.fixRoundsUsed, 1);
      assert.equal(drift2.baseDriftRequeuesUsed, 2);

      // Late verdict for superseded Round 3 is rejected; stale duplicate drift for (SHA_3, BASE_2) is rejected
      const lateR3 = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "T-mid",
        round: 3,
        autoFinalize: false,
        verdicts: [
          makeReviewerPayload({
            runId: "run-drift-2",
            ticketId: "T-mid",
            round: 3,
            headSha: SHA_3,
            seatId: "reviewer-codex",
            verdict: "PASS",
          }),
        ],
      });
      assertNarrow(lateR3.ok);
      assert.equal(lateR3.roundStatus, "superseded");
      assert.equal(lateR3.rejectedVerdicts[0]?.code, "round_finalized");
      assert.equal(lateR3.outcome.status, "open");
      if (lateR3.outcome.status === "open") {
        assert.equal(lateR3.outcome.currentRound, 4);
        assert.equal(lateR3.outcome.missingSeatIds.length, 3);
      }

      const staleDupOpen = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_3,
        baseRefOid: BASE_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxRequeuePerTicket: 2,
      });
      assertNarrow(!staleDupOpen.ok);
      assert.equal(staleDupOpen.code, "invalid_state_transition");

      // Drift 3 while Round 4 is open exhausts maxRequeuePerTicket=2 -> human_queue without opening Round 5
      const drift3WhileOpen = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_1,
        baseRefOid: BASE_4,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxRequeuePerTicket: 2,
      });
      assertNarrow(drift3WhileOpen.ok && drift3WhileOpen.action === "human_queue");
      assert.equal(drift3WhileOpen.reasonCode, "max_base_drift_requeues_exceeded");
      assert.equal(drift3WhileOpen.baseDriftRequeuesUsed, 2);

      // Round 4 surfaces a real code defect -> enters needs_fix (fixRoundsUsed still 1 < maxFixRounds=2)
      const r4Fail = recordRoundVerdictsAndFinalize({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticketId: "T-mid",
        round: 4,
        maxFixRounds: 2,
        verdicts: makeFullRoundVerdicts({
          runId: "run-drift-2",
          ticketId: "T-mid",
          round: 4,
          headSha: SHA_4,
          claudeVerdict: "FAIL",
          claudeDefects: [makeBlockingDefect({ id: "d-drift", premise: "p-drift" })],
        }),
      });
      assertNarrow(r4Fail.ok);
      assert.equal(r4Fail.outcome.status, "needs_fix");
      if (r4Fail.outcome.status === "needs_fix") {
        assert.equal(r4Fail.outcome.fixRoundsUsed, 1);
        assert.equal(r4Fail.outcome.baseDriftRequeuesUsed, 2);
      }

      // Duplicate drift event after Round 4 failed returns needs_fix idempotently
      const dupAfterFail = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_4,
        baseRefOid: BASE_3,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxFixRounds: 2,
        maxRequeuePerTicket: 2,
      });
      assertNarrow(dupAfterFail.ok && dupAfterFail.action === "needs_fix");
      assert.equal(dupAfterFail.baseDriftRequeuesUsed, 2);

      // Open fix round 5 -> counts against maxFixRounds (now 2) and inherits BASE_3, passes!
      const r5Fix = executeRoundWithVerdicts({
        controlPlane: env.controlPlane,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_1,
        mode: "open_fix_round",
        maxFixRounds: 2,
      });
      assert.equal(r5Fix.started.round, 5);
      assert.equal(r5Fix.started.roundKind, "fix");
      assert.equal(r5Fix.started.baseRefOid, BASE_3);
      assert.equal(r5Fix.started.fixRoundsUsed, 2);
      assert.equal(r5Fix.started.baseDriftRequeuesUsed, 2);
      assert.equal(r5Fix.recorded.outcome.status, "approved");

      // Stale duplicate drift after Round 5 approval rejected; fresh drift 3 hits human_queue
      const staleAfterApprove = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_3,
        baseRefOid: BASE_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxRequeuePerTicket: 3,
      });
      assertNarrow(!staleAfterApprove.ok);
      assert.equal(staleAfterApprove.code, "invalid_state_transition");

      const drift3Exhausted = startOrResumeReviewRound({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_2,
        baseRefOid: BASE_4,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxRequeuePerTicket: 2,
      });
      assertNarrow(drift3Exhausted.ok && drift3Exhausted.action === "human_queue");
      assert.equal(drift3Exhausted.reasonCode, "max_base_drift_requeues_exceeded");
      assert.equal(drift3Exhausted.approvedRound, 5);

      // Reopen controlPlane from disk: retry budgets never reset across restart
      const reopened = openRunControlPlane({
        runId: "run-drift-2",
        stateRoot: env.stateRoot,
      });
      assert.equal(queryTicketBaseDriftRequeueCounts(reopened).get("T-mid"), 2);
      const afterRestartExhausted = startOrResumeReviewRound({
        controlPlane: reopened,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_2,
        baseRefOid: BASE_4,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxRequeuePerTicket: 2,
      });
      assertNarrow(afterRestartExhausted.ok && afterRestartExhausted.action === "human_queue");
      assert.equal(afterRestartExhausted.baseDriftRequeuesUsed, 2);

      // Duplicate reverify_after_base_drift replay after base_drift_reverify (FAIL) -> fix (PASS)
      // is idempotent for both the approved fix head (SHA_1) AND original drift head (SHA_4)
      for (const replayHead of [SHA_1, SHA_4]) {
        const dupAfterFixApprove = startOrResumeReviewRound({
          controlPlane: reopened,
          expectedEpoch: 1,
          runId: "run-drift-2",
          ticketId: "T-mid",
          headSha: replayHead,
          baseRefOid: BASE_3,
          requiredSeats: DEFAULT_SEATS,
          policyVersion: "policy-v1",
          mode: "reverify_after_base_drift",
          maxRequeuePerTicket: 2,
        });
        assertNarrow(dupAfterFixApprove.ok && dupAfterFixApprove.action === "approved");
        assert.equal(dupAfterFixApprove.idempotent, true);
        assert.equal(dupAfterFixApprove.approvedRound, 5);
        assert.equal(dupAfterFixApprove.approvedBaseRefOid, BASE_3);
      }

      // Stale superseded base (BASE_2 with fresh SHA, or initial BASE_1) is ALWAYS rejected as invalid_state_transition,
      // even when maxRequeuePerTicket is exhausted (never routes healthy B3 ticket to human_queue or regresses ledger)
      const SHA_FRESH = "5555555555555555555555555555555555555555";
      for (const staleBase of [BASE_2, BASE_1]) {
        const staleResp = startOrResumeReviewRound({
          controlPlane: reopened,
          expectedEpoch: 1,
          runId: "run-drift-2",
          ticketId: "T-mid",
          headSha: SHA_FRESH,
          baseRefOid: staleBase,
          requiredSeats: DEFAULT_SEATS,
          policyVersion: "policy-v1",
          mode: "reverify_after_base_drift",
          maxRequeuePerTicket: 2,
        });
        assertNarrow(!staleResp.ok);
        assert.equal(staleResp.code, "invalid_state_transition");
      }

      // Reject unchanged headSha when opening or superseding base_drift_reverify (rebase required!)
      const unchangedFromApproved = startOrResumeReviewRound({
        controlPlane: reopened,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_1,
        baseRefOid: BASE_4,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxRequeuePerTicket: 4,
      });
      assertNarrow(!unchangedFromApproved.ok);
      assert.equal(unchangedFromApproved.code, "invalid_state_transition");
      const openDriftForUnchangedTest = startOrResumeReviewRound({
        controlPlane: reopened,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_2,
        baseRefOid: BASE_4,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxRequeuePerTicket: 4,
      });
      assertNarrow(
        openDriftForUnchangedTest.ok &&
          openDriftForUnchangedTest.action === "dispatch_round",
      );
      const BASE_5 = "e".repeat(40);
      const unchangedSupersede = startOrResumeReviewRound({
        controlPlane: reopened,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-mid",
        headSha: SHA_2,
        baseRefOid: BASE_5,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
        maxRequeuePerTicket: 4,
      });
      assertNarrow(!unchangedSupersede.ok);
      assert.equal(unchangedSupersede.code, "invalid_state_transition");

      // Post-drift open(fix) on the SAME baseRefOid resumes idempotently on duplicate drift replay (both fix head and prior drift head)
      const postDriftFixTicket = "T-post-drift-open-fix";
      executeRoundWithVerdicts({
        controlPlane: reopened,
        runId: "run-drift-2",
        ticketId: postDriftFixTicket,
        headSha: SHA_1,
        baseRefOid: BASE_1,
      });
      executeRoundWithVerdicts({
        controlPlane: reopened,
        runId: "run-drift-2",
        ticketId: postDriftFixTicket,
        headSha: SHA_2,
        baseRefOid: BASE_2,
        mode: "reverify_after_base_drift",
        claudeVerdict: "FAIL",
        claudeDefects: [
          {
            id: "def-open-fix",
            gate: "spec_fit",
            premise: "post_drift_defect",
            severity: "blocking",
            summary: "Fix needed after base drift",
          },
        ],
      });
      const openedPostDriftFix = startOrResumeReviewRound({
        controlPlane: reopened,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: postDriftFixTicket,
        headSha: SHA_3,
        baseRefOid: BASE_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "open_fix_round",
      });
      assertNarrow(
        openedPostDriftFix.ok && openedPostDriftFix.action === "dispatch_round",
      );
      for (const replayHead of [SHA_3, SHA_2]) {
        const dupOpenFix = startOrResumeReviewRound({
          controlPlane: reopened,
          expectedEpoch: 1,
          runId: "run-drift-2",
          ticketId: postDriftFixTicket,
          headSha: replayHead,
          baseRefOid: BASE_2,
          requiredSeats: DEFAULT_SEATS,
          policyVersion: "policy-v1",
          mode: "reverify_after_base_drift",
        });
        assertNarrow(dupOpenFix.ok && dupOpenFix.action === "dispatch_round");
        assert.equal(dupOpenFix.idempotent, true);
        assert.equal(dupOpenFix.round, 3);
        assert.equal(dupOpenFix.headSha, SHA_3);
      }

      // Reject reverify_after_base_drift on an open initial round (same or different baseRefOid) and open fix round
      const openInit = startOrResumeReviewRound({
        controlPlane: reopened,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-open-init",
        headSha: SHA_1,
        baseRefOid: BASE_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assertNarrow(openInit.ok && openInit.action === "dispatch_round");
      const reverifyOnOpenInitSameBase = startOrResumeReviewRound({
        controlPlane: reopened,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-open-init",
        headSha: SHA_1,
        baseRefOid: BASE_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
      });
      assertNarrow(!reverifyOnOpenInitSameBase.ok);
      assert.equal(reverifyOnOpenInitSameBase.code, "invalid_state_transition");
      const reverifyOnOpenInitDiffBase = startOrResumeReviewRound({
        controlPlane: reopened,
        expectedEpoch: 1,
        runId: "run-drift-2",
        ticketId: "T-open-init",
        headSha: SHA_2,
        baseRefOid: BASE_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
        mode: "reverify_after_base_drift",
      });
      assertNarrow(!reverifyOnOpenInitDiffBase.ok);
      assert.equal(reverifyOnOpenInitDiffBase.code, "invalid_state_transition");

      // Stored base_drift_reverify round missing baseRefOid fails strict ledger validation
      const ledgerPath = reopened.inspect.paths.ledgerFile;
      const rawLedger: unknown = JSON.parse(readFileSync(ledgerPath, "utf8"));
      assertNarrow(isPlainRecord(rawLedger) && Array.isArray(rawLedger.rounds));
      const driftRound = rawLedger.rounds.find(
        (r) =>
          isPlainRecord(r) &&
          isPlainRecord(r.contract) &&
          r.contract.roundKind === "base_drift_reverify",
      );
      assertNarrow(isPlainRecord(driftRound) && isPlainRecord(driftRound.contract));
      delete driftRound.contract.baseRefOid;
      writeFileSync(ledgerPath, JSON.stringify(rawLedger), "utf8");
      assert.throws(
        () => queryTicketBaseDriftRequeueCounts(reopened),
        LedgerValidationError,
      );
    } finally {
      env.cleanup();
    }
  });
});
