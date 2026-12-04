import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  bumpLeaseEpoch,
  createCheckpointStore,
  initCheckpoint,
  StaleLeaseEpochError,
} from "../src/state/checkpoint.ts";
import { resolveRunStatePaths } from "../src/state/paths.ts";
import {
  redactSensitiveText,
  redactStructuredObject,
} from "../src/ledger/redaction.ts";
import {
  evaluateRoundLedger,
  finalizeReviewRound,
  formatRedactedPrComment,
  LedgerValidationError,
  loadRunLedger,
  openReviewRound,
  recordSeatVerdict,
  type RequiredSeatSpec,
  type ReviewDefect,
  type VerificationEvidence,
} from "../src/ledger/ledger.ts";
import {
  ConvergenceValidationError,
  createConvergenceState,
  DEFAULT_MAX_FIX_ROUNDS,
  planRoundDispatches,
  recordPremiseAttack,
  recordRoundEvaluation,
  startFixAttempt,
  validateVerifierCheckout,
} from "../src/review/convergence.ts";
import { createFakeGh, createTempGitRepo } from "./helpers/fakes.ts";

const SHA_1 = "1111111111111111111111111111111111111111";
const SHA_2 = "2222222222222222222222222222222222222222";
const SHA_3 = "3333333333333333333333333333333333333333";
const SHA_4 = "4444444444444444444444444444444444444444";

const DEFAULT_SEATS: readonly RequiredSeatSpec[] = [
  { seatId: "reviewer-claude", role: "Reviewer", cli: "claude", model: "claude-opus-4-6" },
  { seatId: "reviewer-codex", role: "Reviewer", cli: "codex", model: "gpt-5.4" },
  { seatId: "verifier-1", role: "Verifier", cli: "codex", model: "gpt-5.4" },
];

function createTestStore(runId = "run-ledger-1", worktreePaths: readonly string[] = []) {
  const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-ledger-state-"));
  const paths = resolveRunStatePaths({
    runId,
    stateRoot,
    worktreePaths,
  });
  let tick = 0;
  const store = createCheckpointStore({
    paths,
    now: () => `2026-12-04T00:00:${String(++tick).padStart(2, "0")}.000Z`,
  });
  initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });
  return {
    stateRoot,
    paths,
    store,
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
): VerificationEvidence {
  return {
    checkoutSha,
    cleanCheckout: true,
    commands: [
      {
        command: "node --test tests/ledger-convergence.test.ts",
        exitCode,
        artifactRefs: ["evidence/round-1/test.log"],
      },
    ],
  };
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

  it("deeply redacts structured objects without mutating inputs and redacts sensitive keys", () => {
    const original = {
      summary: "Checked /Users/alice/work/app.ts with sk-live-1234567890",
      count: 2,
      passed: true,
      nullable: null,
      credentials: {
        apiKey: "unprefixed-secret",
        password: "hunter2",
        emptySecret: "",
      },
      items: [
        "GITHUB_TOKEN=ghp_1234567890abcdef",
        { note: "See /home/bob/notes.txt", nestedSecret: "do-not-leak" },
      ],
    };

    const redacted = redactStructuredObject(original);

    assert.notEqual(redacted, original);
    assert.equal(
      original.summary,
      "Checked /Users/alice/work/app.ts with sk-live-1234567890",
    );
    assert.equal(original.credentials.apiKey, "unprefixed-secret");

    assert.equal(
      redacted.summary,
      "Checked [REDACTED:PATH] with [REDACTED:API_KEY]",
    );
    assert.equal(redacted.count, 2);
    assert.equal(redacted.passed, true);
    assert.equal(redacted.nullable, null);
    assert.equal(redacted.credentials.apiKey, "[REDACTED:SECRET]");
    assert.equal(redacted.credentials.password, "[REDACTED:SECRET]");
    assert.equal(redacted.credentials.emptySecret, "");
    assert.equal(redacted.items[0], "GITHUB_TOKEN=[REDACTED:ENV]");
    assert.deepEqual(redacted.items[1], {
      note: "See [REDACTED:PATH]",
      nestedSecret: "[REDACTED:SECRET]",
    });

    assert.deepEqual(redactStructuredObject(redacted), redacted);
  });
});

describe("Authoritative local Run Ledger", () => {
  it("locks a round contract outside worktrees, supports idempotent reopen, rejects conflicts and stale Lease Epoch, and survives worktree deletion", () => {
    const repo = createTempGitRepo();
    const worktreePath = join(repo.rootDir, "wt-ticket-5");
    repo.createWorktree(worktreePath, "ticket/5");
    const candidateSha = repo.commitFile("src/feature.ts", "export const v = 1;\n", "feat: add v", worktreePath);
    const env = createTestStore("run-outside-wt", [repo.workDir, worktreePath]);

    try {
      const opened = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-outside-wt",
        ticketId: "ticket-5",
        round: 1,
        headSha: candidateSha,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });

      assert.equal(opened.opened, true);
      assert.equal(opened.idempotent, false);
      assert.equal(opened.round.status, "open");
      assert.equal(opened.round.contract.headSha, candidateSha);
      assert.equal(opened.round.contract.policyVersion, "policy-v1");
      assert.equal(existsSync(env.paths.ledgerFile), true);

      // Idempotent reopen with identical contract succeeds cleanly
      const reopened = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-outside-wt",
        ticketId: "ticket-5",
        round: 1,
        headSha: candidateSha,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assert.equal(reopened.opened, true);
      assert.equal(reopened.idempotent, true);

      // Conflicting contract for same round is rejected
      const conflict = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-outside-wt",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assert.equal(conflict.opened, false);
      assert.equal(conflict.code, "contract_conflict");

      // Opening round 2 while round 1 is still open is rejected
      const prematureRound2 = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-outside-wt",
        ticketId: "ticket-5",
        round: 2,
        headSha: SHA_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assert.equal(prematureRound2.opened, false);
      assert.equal(prematureRound2.code, "previous_round_open");

      // Invalid contracts rejected
      const badRunId = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "other-run",
        ticketId: "ticket-5",
        round: 1,
        headSha: candidateSha,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assert.equal(badRunId.opened, false);
      assert.equal(badRunId.code, "run_id_mismatch");

      const missingVerifierSeat = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-outside-wt",
        ticketId: "ticket-9",
        round: 1,
        headSha: candidateSha,
        requiredSeats: [{ seatId: "r1", role: "Reviewer" }],
        policyVersion: "policy-v1",
      });
      assert.equal(missingVerifierSeat.opened, false);
      assert.equal(missingVerifierSeat.code, "invalid_contract");

      // Stale Lease Epoch cannot write to ledger
      bumpLeaseEpoch(env.store, {
        nextHolderId: "coord-secondary",
        tier: "secondary",
        expectedCurrentEpoch: 1,
      });
      assert.throws(
        () =>
          openReviewRound({
            store: env.store,
            expectedEpoch: 1,
            runId: "run-outside-wt",
            ticketId: "ticket-10",
            round: 1,
            headSha: candidateSha,
            requiredSeats: DEFAULT_SEATS,
            policyVersion: "policy-v1",
          }),
        StaleLeaseEpochError,
      );

      // Deleting the worktree leaves local Run Ledger intact outside worktrees
      repo.removeWorktree(worktreePath);
      const persisted = loadRunLedger(env.store);
      assert.equal(persisted.rounds.length, 1);
      assert.equal(persisted.rounds[0]?.contract.headSha, candidateSha);
    } finally {
      env.cleanup();
      repo.cleanup();
    }
  });

  it("rejects unknown seats, role mismatches, stale SHAs, wrong rounds, invalid enums, contradictory verdicts, and dirty Verifier checkouts", () => {
    const env = createTestStore("run-validation-1");
    try {
      const opened = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-validation-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assert.equal(opened.opened, true);

      // Malformed non-object / invalid schema
      const nonObj = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: "not-an-object",
      });
      assert.equal(nonObj.accepted, false);
      assert.equal(nonObj.code, "invalid_schema");

      // Invalid verdict enum (e.g. "APPROVE" instead of "PASS" | "FAIL")
      const badEnum = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-validation-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "reviewer-claude",
          role: "Reviewer",
          verdict: "APPROVE",
          summary: "Looks good",
          defects: [],
        },
      });
      assert.equal(badEnum.accepted, false);
      assert.equal(badEnum.code, "invalid_verdict");

      // Wrong runId
      const wrongRun = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "other-run",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "reviewer-claude",
          role: "Reviewer",
          verdict: "PASS",
          summary: "Looks good",
          defects: [],
        },
      });
      assert.equal(wrongRun.accepted, false);
      assert.equal(wrongRun.code, "run_id_mismatch");

      // Wrong / unopened round
      const wrongRound = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-validation-1",
          ticketId: "ticket-5",
          round: 2,
          headSha: SHA_1,
          seatId: "reviewer-claude",
          role: "Reviewer",
          verdict: "PASS",
          summary: "Looks good",
          defects: [],
        },
      });
      assert.equal(wrongRound.accepted, false);
      assert.equal(wrongRound.code, "round_not_found");

      // Stale / mismatched headSha
      const staleSha = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-validation-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_2,
          seatId: "reviewer-claude",
          role: "Reviewer",
          verdict: "PASS",
          summary: "Reviewed wrong commit",
          defects: [],
        },
      });
      assert.equal(staleSha.accepted, false);
      assert.equal(staleSha.code, "head_sha_mismatch");

      // Unknown / unlisted seat
      const unknownSeat = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-validation-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "reviewer-rogue",
          role: "Reviewer",
          verdict: "PASS",
          summary: "Sneaky pass",
          defects: [],
        },
      });
      assert.equal(unknownSeat.accepted, false);
      assert.equal(unknownSeat.code, "unknown_seat");

      // Role mismatch for listed seat
      const roleMismatch = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-validation-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "reviewer-claude",
          role: "Verifier",
          verdict: "PASS",
          summary: "Wrong role",
          defects: [],
          evidence: makeCleanEvidence(SHA_1),
        },
      });
      assert.equal(roleMismatch.accepted, false);
      assert.equal(roleMismatch.code, "role_mismatch");

      // Contradictory: PASS with blocking defect
      const passWithBlocking = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-validation-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "reviewer-claude",
          role: "Reviewer",
          verdict: "PASS",
          summary: "Passing despite blocker",
          defects: [makeBlockingDefect()],
        },
      });
      assert.equal(passWithBlocking.accepted, false);
      assert.equal(passWithBlocking.code, "contradictory_verdict");

      // Contradictory: FAIL with zero blocking defects
      const failWithoutBlocking = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-validation-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "reviewer-claude",
          role: "Reviewer",
          verdict: "FAIL",
          summary: "Failing without blocker",
          defects: [makeBlockingDefect({ severity: "non_blocking" })],
        },
      });
      assert.equal(failWithoutBlocking.accepted, false);
      assert.equal(failWithoutBlocking.code, "contradictory_verdict");

      // Verifier without evidence rejected
      const missingEvidence = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-validation-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "verifier-1",
          role: "Verifier",
          verdict: "PASS",
          summary: "Trust me it works",
          defects: [],
        },
      });
      assert.equal(missingEvidence.accepted, false);
      assert.equal(missingEvidence.code, "missing_verifier_evidence");

      // Verifier on dirty checkout rejected
      const dirtyCheckout = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-validation-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "verifier-1",
          role: "Verifier",
          verdict: "PASS",
          summary: "Ran in dirty worktree",
          defects: [],
          evidence: {
            checkoutSha: SHA_1,
            cleanCheckout: false,
            commands: [
              { command: "node --test", exitCode: 0, artifactRefs: ["log.txt"] },
            ],
          },
        },
      });
      assert.equal(dirtyCheckout.accepted, false);
      assert.equal(dirtyCheckout.code, "dirty_checkout_rejected");

      // Verifier checkoutSha mismatch rejected
      const staleCheckout = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-validation-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "verifier-1",
          role: "Verifier",
          verdict: "PASS",
          summary: "Checked out wrong SHA",
          defects: [],
          evidence: makeCleanEvidence(SHA_2, 0),
        },
      });
      assert.equal(staleCheckout.accepted, false);
      assert.equal(staleCheckout.code, "head_sha_mismatch");

      // Verifier PASS with non-zero command exit code rejected as contradictory
      const passNonZeroExit = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-validation-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "verifier-1",
          role: "Verifier",
          verdict: "PASS",
          summary: "Passed despite failed test",
          defects: [],
          evidence: makeCleanEvidence(SHA_1, 1),
        },
      });
      assert.equal(passNonZeroExit.accepted, false);
      assert.equal(passNonZeroExit.code, "contradictory_verdict");

      // Verify none of the rejected submissions polluted the ledger
      const ledger = loadRunLedger(env.store);
      assert.deepEqual(Object.keys(ledger.rounds[0]?.verdicts ?? {}), []);
    } finally {
      env.cleanup();
    }
  });

  it("never overwrites a recorded failure or finalized round, rejects conflicting duplicates, and requires every seat to PASS", () => {
    const env = createTestStore("run-immutability-1");
    try {
      openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-immutability-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });

      const failVerdictPayload = {
        runId: "run-immutability-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        seatId: "reviewer-claude",
        role: "Reviewer",
        verdict: "FAIL",
        summary: "Blocking security flaw",
        defects: [makeBlockingDefect({ gate: "security", premise: "trust client input" })],
      };

      const firstFail = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: failVerdictPayload,
      });
      assert.equal(firstFail.accepted, true);
      assert.equal(firstFail.deduplicated, false);

      // Identical retry while round is open is idempotent
      const duplicateSame = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: failVerdictPayload,
      });
      assert.equal(duplicateSame.accepted, true);
      assert.equal(duplicateSame.deduplicated, true);

      // Conflicting overwrite attempt (FAIL -> PASS) is rejected and FAIL stays intact
      const overwritePass = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          ...failVerdictPayload,
          verdict: "PASS",
          summary: "Actually never mind",
          defects: [],
        },
      });
      assert.equal(overwritePass.accepted, false);
      assert.equal(overwritePass.code, "conflicting_duplicate_verdict");

      // While seats are missing, evaluateRoundLedger must FAIL
      const partialEval = evaluateRoundLedger(loadRunLedger(env.store), {
        runId: "run-immutability-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
      });
      assert.equal(partialEval.verdict, "FAIL");
      assert.deepEqual(partialEval.failedSeatIds, ["reviewer-claude"]);
      assert.deepEqual(partialEval.missingSeatIds, ["reviewer-codex", "verifier-1"]);

      // Remaining seats report PASS -> round auto-finalizes as "failed"
      const rev2 = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-immutability-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "reviewer-codex",
          role: "Reviewer",
          verdict: "PASS",
          summary: "Clean diff",
          defects: [],
        },
      });
      assert.equal(rev2.accepted, true);

      const ver1 = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-immutability-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "verifier-1",
          role: "Verifier",
          verdict: "PASS",
          summary: "Tests green",
          defects: [],
          evidence: makeCleanEvidence(SHA_1, 0),
        },
      });
      assert.equal(ver1.accepted, true);
      assert.equal(ver1.round.status, "failed");

      // Late overwrite after round finalization is deterministically rejected
      const lateOverwrite = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          ...failVerdictPayload,
          verdict: "PASS",
          summary: "Late flip",
          defects: [],
        },
      });
      assert.equal(lateOverwrite.accepted, false);
      assert.equal(lateOverwrite.code, "round_finalized");

      const finalEval = evaluateRoundLedger(loadRunLedger(env.store), {
        runId: "run-immutability-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
      });
      assert.equal(finalEval.verdict, "FAIL");
      assert.deepEqual(finalEval.failedSeatIds, ["reviewer-claude"]);
      assert.deepEqual(finalEval.passedSeatIds, ["reviewer-codex", "verifier-1"]);
      assert.deepEqual(finalEval.missingSeatIds, []);

      // Explicitly finalized incomplete round rejects late arriving missing seat
      openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-immutability-1",
        ticketId: "ticket-5",
        round: 2,
        headSha: SHA_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      const finalized = finalizeReviewRound({
        store: env.store,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        round: 2,
        reason: "verifier_timeout",
      });
      assert.equal(finalized.finalized, true);
      assert.equal(finalized.round.status, "failed");

      const lateArrival = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-immutability-1",
          ticketId: "ticket-5",
          round: 2,
          headSha: SHA_2,
          seatId: "verifier-1",
          role: "Verifier",
          verdict: "PASS",
          summary: "Arrived after finalize",
          defects: [],
          evidence: makeCleanEvidence(SHA_2, 0),
        },
      });
      assert.equal(lateArrival.accepted, false);
      assert.equal(lateArrival.code, "round_finalized");
    } finally {
      env.cleanup();
    }
  });

  it("evaluates PASS only when every required seat passes for exact (runId, ticketId, round, headSha) and decouples redacted PR comments from ledger authority", () => {
    const env = createTestStore("run-pass-1");
    const gh = createFakeGh();
    try {
      const pr = gh.createPr({
        title: "Ticket #5 implementation",
        body: "Implements ledger",
        headBranch: "ticket/5",
        headSha: SHA_1,
        baseBranch: "main",
        baseSha: "0000000000000000000000000000000000000000",
      });

      openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-pass-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });

      recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-pass-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "reviewer-claude",
          role: "Reviewer",
          verdict: "PASS",
          summary: "Verified /Users/alice/repo with GITHUB_TOKEN=ghp_1234567890abcdef",
          defects: [],
        },
      });
      recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-pass-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "reviewer-codex",
          role: "Reviewer",
          verdict: "PASS",
          summary: "Authorization: Bearer secret-jwt-token-value looks clean",
          defects: [],
        },
      });
      const last = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-pass-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "verifier-1",
          role: "Verifier",
          verdict: "PASS",
          summary: "All tests pass on clean checkout",
          defects: [],
          evidence: {
            checkoutSha: SHA_1,
            cleanCheckout: true,
            commands: [
              {
                command: "API_KEY=sk-proj-secret12345678 node --test",
                exitCode: 0,
                artifactRefs: ["/Users/alice/evidence/run-1.log"],
              },
            ],
          },
        },
      });

      assert.equal(last.accepted, true);
      assert.equal(last.round.status, "passed");

      const ledger = loadRunLedger(env.store);
      const exactPass = evaluateRoundLedger(ledger, {
        runId: "run-pass-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
      });
      assert.equal(exactPass.verdict, "PASS");
      assert.deepEqual(exactPass.passedSeatIds, [
        "reviewer-claude",
        "reviewer-codex",
        "verifier-1",
      ]);

      // Querying with wrong headSha or wrong runId fails evaluation
      const wrongShaEval = evaluateRoundLedger(ledger, {
        runId: "run-pass-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_2,
      });
      assert.equal(wrongShaEval.verdict, "FAIL");

      const wrongRunEval = evaluateRoundLedger(ledger, {
        runId: "other-run",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
      });
      assert.equal(wrongRunEval.verdict, "FAIL");

      // Render redacted PR comment and post to FakeGh
      const comment = formatRedactedPrComment(last.round);
      assert.doesNotMatch(comment, /\/Users\/alice/);
      assert.doesNotMatch(comment, /ghp_1234567890abcdef/);
      assert.doesNotMatch(comment, /secret-jwt-token-value/);
      assert.doesNotMatch(comment, /sk-proj-secret12345678/);
      assert.match(comment, /\[REDACTED:PATH\]/);
      assert.match(comment, /\[REDACTED:ENV\]/);
      assert.match(comment, /Bearer \[REDACTED:AUTH\]/);
      assert.match(comment, /read-only/i);

      gh.commentPr(pr.number, comment);
      assert.equal(gh.viewPr(pr.number)?.comments.length, 1);

      // Mutate and then delete the external GitHub PR comment
      const storedPr = gh.viewPr(pr.number);
      assert.ok(storedPr);
      storedPr.comments[0] = "TAMPERED: FAIL ALL SEATS";
      storedPr.comments.length = 0;

      // Authoritative local Run Ledger is completely unaffected!
      const postTamperEval = evaluateRoundLedger(loadRunLedger(env.store), {
        runId: "run-pass-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
      });
      assert.equal(postTamperEval.verdict, "PASS");
    } finally {
      env.cleanup();
    }
  });

  it("throws LedgerValidationError on corrupted ledger JSON or wrong schema", () => {
    const env = createTestStore("run-corrupt-1");
    try {
      openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-corrupt-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });

      writeFileSync(env.paths.ledgerFile, "{broken-json", "utf8");
      assert.throws(() => loadRunLedger(env.store), LedgerValidationError);

      writeFileSync(
        env.paths.ledgerFile,
        JSON.stringify({ schemaVersion: 2, runId: "wrong", rounds: [] }),
        "utf8",
      );
      assert.throws(() => loadRunLedger(env.store), LedgerValidationError);
    } finally {
      env.cleanup();
    }
  });
});

describe("Independent blind Review & clean-checkout Verification dispatch planning", () => {
  it("strips sibling reviewer verdicts and identities within a round while preserving prior-round regression checklists", () => {
    const env = createTestStore("run-dispatch-1");
    try {
      const opened = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-dispatch-1",
        ticketId: "ticket-5",
        round: 2,
        headSha: SHA_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assert.equal(opened.opened, true);

      const priorBlocking = makeBlockingDefect({
        id: "def-r1",
        gate: "security",
        premise: "unredacted token in PR comment",
        summary: "Token leaked into PR comment mirror",
        filePath: "src/ledger/redaction.ts",
        line: 24,
        recommendation: "Strip tokens before formatting",
      });
      const priorNonBlocking = makeBlockingDefect({
        id: "def-nit",
        severity: "non_blocking",
        summary: "Optional naming nit",
      });

      const plan = planRoundDispatches({
        contract: opened.round.contract,
        priorBlockingDefects: [priorBlocking, priorNonBlocking],
        inRoundVerdicts: [
          {
            seatId: "reviewer-claude",
            role: "Reviewer",
            verdict: "FAIL",
            summary: "Sibling reviewer already failed",
          },
        ],
      });

      assert.equal(plan.reviewers.length, 2);
      assert.equal(plan.verifiers.length, 1);

      for (const reviewer of plan.reviewers) {
        assert.equal(reviewer.dispatchKind, "review");
        assert.equal(reviewer.role, "Reviewer");
        assert.equal(reviewer.freshContext, true);
        assert.equal(reviewer.blindIsolation, true);
        assert.equal(reviewer.readOnlySandbox, true);
        assert.equal(reviewer.stripGitHubWriteCredentials, true);
        assert.deepEqual(reviewer.siblingVerdicts, []);
        assert.deepEqual(reviewer.siblingSeatIds, []);
        assert.deepEqual(reviewer.focusAreas, [
          "spec_fit",
          "ub_mode_and_fowler_smells",
          "security_and_overreach",
        ]);
        // Only blocking defects enter the regression checklist, with zero sibling identity leakage
        assert.equal(reviewer.regressionChecklist.length, 1);
        assert.equal(reviewer.regressionChecklist[0]?.id, "def-r1");
        assert.equal(reviewer.regressionChecklist[0]?.filePath, "src/ledger/redaction.ts");
        assert.equal(reviewer.regressionChecklist[0]?.line, 24);
        assert.equal(reviewer.regressionChecklist[0]?.recommendation, "Strip tokens before formatting");
        const serialized = JSON.stringify(reviewer);
        assert.doesNotMatch(serialized, /Sibling reviewer already failed/);
        const siblingSeat =
          reviewer.seatId === "reviewer-claude"
            ? "reviewer-codex"
            : "reviewer-claude";
        assert.doesNotMatch(serialized, new RegExp(siblingSeat));
      }

      const verifier = plan.verifiers[0]!;
      assert.equal(verifier.dispatchKind, "verification");
      assert.equal(verifier.role, "Verifier");
      assert.equal(verifier.freshContext, true);
      assert.equal(verifier.stripGitHubWriteCredentials, true);
      assert.deepEqual(verifier.checkoutContract, {
        requiredSha: SHA_2,
        cleanCheckoutRequired: true,
        forbidDirtyWorkspace: true,
        forbidImplementerWorktree: true,
      });
      assert.deepEqual(verifier.evidenceContract, {
        requireCommand: true,
        requireExitCode: true,
        requireArtifactRefs: true,
      });
      assert.equal(verifier.regressionChecklist.length, 1);
    } finally {
      env.cleanup();
    }
  });

  it("enforces clean-checkout Verifier contract pinned to exact headSha and rejects dirty or reused workspaces", () => {
    const clean = validateVerifierCheckout(
      {
        checkoutSha: SHA_1,
        isClean: true,
        stagedFiles: [],
        unstagedFiles: [],
        untrackedFiles: [],
        isImplementerWorktree: false,
      },
      SHA_1,
    );
    assert.equal(clean.valid, true);
    assert.equal(clean.checkoutSha, SHA_1);
    assert.equal(clean.cleanCheckout, true);

    const badSha = validateVerifierCheckout(
      {
        checkoutSha: "not-a-sha",
        isClean: true,
        stagedFiles: [],
        unstagedFiles: [],
        untrackedFiles: [],
        isImplementerWorktree: false,
      },
      SHA_1,
    );
    assert.equal(badSha.valid, false);
    assert.equal(badSha.code, "invalid_sha");

    const mismatchedSha = validateVerifierCheckout(
      {
        checkoutSha: SHA_2,
        isClean: true,
        stagedFiles: [],
        unstagedFiles: [],
        untrackedFiles: [],
        isImplementerWorktree: false,
      },
      SHA_1,
    );
    assert.equal(mismatchedSha.valid, false);
    assert.equal(mismatchedSha.code, "head_sha_mismatch");

    const reusedImplWt = validateVerifierCheckout(
      {
        checkoutSha: SHA_1,
        isClean: true,
        stagedFiles: [],
        unstagedFiles: [],
        untrackedFiles: [],
        isImplementerWorktree: true,
      },
      SHA_1,
    );
    assert.equal(reusedImplWt.valid, false);
    assert.equal(reusedImplWt.code, "implementer_worktree_forbidden");

    const dirtyWorkspace = validateVerifierCheckout(
      {
        checkoutSha: SHA_1,
        isClean: false,
        stagedFiles: [],
        unstagedFiles: ["src/dirty.ts"],
        untrackedFiles: ["tmp.log"],
        isImplementerWorktree: false,
      },
      SHA_1,
    );
    assert.equal(dirtyWorkspace.valid, false);
    assert.equal(dirtyWorkspace.code, "dirty_workspace");
  });
});

describe("Multi-round convergence state machine & ub-mode Attack the Premise", () => {
  it("validates initial convergence state and approves immediately when Round 1 achieves all-seat PASS", () => {
    assert.equal(DEFAULT_MAX_FIX_ROUNDS, 3);
    assert.throws(
      () =>
        createConvergenceState({
          runId: "",
          ticketId: "ticket-5",
          initialHeadSha: SHA_1,
        }),
      ConvergenceValidationError,
    );
    assert.throws(
      () =>
        createConvergenceState({
          runId: "run-1",
          ticketId: "ticket-5",
          initialHeadSha: "bad-sha",
        }),
      ConvergenceValidationError,
    );
    assert.throws(
      () =>
        createConvergenceState({
          runId: "run-1",
          ticketId: "ticket-5",
          initialHeadSha: SHA_1,
          maxFixRounds: 0,
        }),
      ConvergenceValidationError,
    );

    const initial = createConvergenceState({
      runId: "run-r1-pass",
      ticketId: "ticket-5",
      initialHeadSha: SHA_1,
    });
    assert.equal(initial.status, "awaiting_round");
    assert.equal(initial.currentRound, 1);
    assert.equal(initial.fixRoundsUsed, 0);

    const passed = recordRoundEvaluation(initial, {
      verdict: "PASS",
      runId: "run-r1-pass",
      ticketId: "ticket-5",
      round: 1,
      headSha: SHA_1,
      reason: "All required seats passed",
      passedSeatIds: ["reviewer-claude", "reviewer-codex", "verifier-1"],
      failedSeatIds: [],
      missingSeatIds: [],
      blockingDefects: [],
    });

    assert.equal(passed.ok, true);
    assert.equal(passed.state.status, "approved");
    assert.equal(passed.state.approvedRound, 1);
    assert.equal(passed.state.approvedHeadSha, SHA_1);
    assert.equal(passed.state.fixRoundsUsed, 0);

    // Cannot start a fix round after approval
    const afterApprove = startFixAttempt(passed.state, { nextHeadSha: SHA_2 });
    assert.equal(afterApprove.ok, false);
    assert.equal(afterApprove.code, "invalid_state_transition");
  });

  it("caps code-fix attempts at 3 rounds (review rounds 2..4), carries regression checklists, and triggers circuit_breaker after 3rd fix fails", () => {
    let state = createConvergenceState({
      runId: "run-cap-3",
      ticketId: "ticket-5",
      initialHeadSha: SHA_1,
    });

    const roundShas = [SHA_1, SHA_2, SHA_3, SHA_4];
    const premises = [
      "initial missing check",
      "fix 1 assumed sync write",
      "fix 2 assumed lockless read",
      "fix 3 assumed single seat",
    ];

    for (let i = 0; i < 4; i++) {
      const roundNum = i + 1;
      const headSha = roundShas[i]!;
      const defect = makeBlockingDefect({
        id: `def-r${roundNum}`,
        gate: "spec_fit",
        premise: premises[i]!,
        summary: `Round ${roundNum} failure`,
      });

      const evalStep = recordRoundEvaluation(state, {
        verdict: "FAIL",
        runId: "run-cap-3",
        ticketId: "ticket-5",
        round: roundNum,
        headSha,
        reason: `Round ${roundNum} failed`,
        passedSeatIds: ["reviewer-codex"],
        failedSeatIds: ["reviewer-claude"],
        missingSeatIds: [],
        blockingDefects: [defect],
      });
      assert.equal(evalStep.ok, true);

      if (roundNum < 4) {
        assert.equal(evalStep.state.status, "needs_fix");
        assert.equal(evalStep.state.nextFixRound, roundNum);
        assert.deepEqual(evalStep.state.regressionChecklist, [defect]);

        const started = startFixAttempt(evalStep.state, {
          nextHeadSha: roundShas[i + 1]!,
        });
        assert.equal(started.ok, true);
        assert.equal(started.state.status, "awaiting_round");
        assert.equal(started.state.currentRound, roundNum + 1);
        assert.equal(started.state.fixRoundsUsed, roundNum);
        assert.deepEqual(started.state.regressionChecklist, [defect]);
        state = started.state;
      } else {
        assert.equal(evalStep.state.status, "circuit_breaker");
        assert.equal(evalStep.state.scope, "ticket");
        assert.equal(evalStep.state.breakerReason, "max_fix_rounds_exceeded");
        assert.equal(evalStep.state.fixRoundsUsed, 3);
        assert.equal(evalStep.state.lastFailedRound, 4);
        assert.deepEqual(evalStep.state.blockingDefects, [defect]);
        state = evalStep.state;
      }
    }

    // Circuit breaker is terminal
    const blockedFix = startFixAttempt(state, { nextHeadSha: SHA_4 });
    assert.equal(blockedFix.ok, false);
    assert.equal(blockedFix.code, "invalid_state_transition");
  });

  it("mandates ub-mode Attack the Premise after 2 consecutive fix attempts fail the same (gate, premise), blocks fix 3 until removed, and allows recovery", () => {
    const repeatedDefect = makeBlockingDefect({
      id: "def-premise",
      gate: "verification_runtime",
      premise: "reuses cached build state across checkouts",
      summary: "Clean checkout verification fails due to stale build cache assumption",
    });

    // Round 1 (initial review) fails
    let state = createConvergenceState({
      runId: "run-premise-1",
      ticketId: "ticket-5",
      initialHeadSha: SHA_1,
    });
    const r1 = recordRoundEvaluation(state, {
      verdict: "FAIL",
      runId: "run-premise-1",
      ticketId: "ticket-5",
      round: 1,
      headSha: SHA_1,
      reason: "Round 1 failed",
      passedSeatIds: ["reviewer-claude", "reviewer-codex"],
      failedSeatIds: ["verifier-1"],
      missingSeatIds: [],
      blockingDefects: [repeatedDefect],
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.state.status, "needs_fix");

    // Fix attempt 1 -> Round 2 fails on same (gate, premise) twice across two seats (counts as 1 fix failure!)
    const f1 = startFixAttempt(r1.state, { nextHeadSha: SHA_2 });
    assert.equal(f1.ok, true);
    const r2 = recordRoundEvaluation(f1.state, {
      verdict: "FAIL",
      runId: "run-premise-1",
      ticketId: "ticket-5",
      round: 2,
      headSha: SHA_2,
      reason: "Round 2 failed",
      passedSeatIds: [],
      failedSeatIds: ["reviewer-claude", "verifier-1"],
      missingSeatIds: [],
      blockingDefects: [
        repeatedDefect,
        { ...repeatedDefect, id: "def-premise-dup", premise: "  Reuses Cached Build State Across Checkouts  " },
      ],
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.state.status, "needs_fix"); // only 1 fix attempt failed so far

    // Fix attempt 2 -> Round 3 fails AGAIN on same (gate, premise) => 2 consecutive fix failures!
    const f2 = startFixAttempt(r2.state, { nextHeadSha: SHA_3 });
    assert.equal(f2.ok, true);
    const r3 = recordRoundEvaluation(f2.state, {
      verdict: "FAIL",
      runId: "run-premise-1",
      ticketId: "ticket-5",
      round: 3,
      headSha: SHA_3,
      reason: "Round 3 failed on same premise",
      passedSeatIds: ["reviewer-claude", "reviewer-codex"],
      failedSeatIds: ["verifier-1"],
      missingSeatIds: [],
      blockingDefects: [repeatedDefect],
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.state.status, "needs_premise_attack");
    assert.equal(r3.state.triggeredPremises.length, 1);
    assert.equal(r3.state.triggeredPremises[0]?.gate, "verification_runtime");
    assert.equal(r3.state.triggeredPremises[0]?.consecutiveFailures, 2);

    // Attempting to start fix attempt 3 without attacking the premise is blocked!
    const blockedFix3 = startFixAttempt(r3.state, { nextHeadSha: SHA_4 });
    assert.equal(blockedFix3.ok, false);
    assert.equal(blockedFix3.code, "premise_attack_required");

    // Submitting incomplete premise attack is rejected
    const badAttack = recordPremiseAttack(r3.state, {
      gate: "verification_runtime",
      premise: repeatedDefect.premise,
      premiseStatement: " ",
      removalAction: "Delete cache assumption",
      recordedAt: "2026-12-04T00:10:00.000Z",
    });
    assert.equal(badAttack.ok, false);
    assert.equal(badAttack.code, "invalid_premise_attack");

    // Submitting attack for wrong gate/premise is rejected
    const wrongAttack = recordPremiseAttack(r3.state, {
      gate: "security",
      premise: "unrelated premise",
      premiseStatement: "Wrong premise",
      removalAction: "Wrong removal",
      recordedAt: "2026-12-04T00:10:00.000Z",
    });
    assert.equal(wrongAttack.ok, false);
    assert.equal(wrongAttack.code, "premise_not_triggered");

    // Submitting complete written premise statement + removal unlocks fix attempt 3!
    const attacked = recordPremiseAttack(r3.state, {
      gate: "verification_runtime",
      premise: repeatedDefect.premise,
      premiseStatement: "The verifier assumed incremental build artifacts from the implementer worktree exist.",
      removalAction: "Generate fixtures self-contained inside the test run without shared build cache.",
      imbalanceActors: ["Implementer", "Verifier"],
      recordedAt: "2026-12-04T00:11:00.000Z",
    });
    assert.equal(attacked.ok, true);
    assert.equal(attacked.state.status, "needs_fix");
    assert.equal(attacked.state.premiseAttacks.length, 1);
    assert.deepEqual(attacked.state.premiseAttacks[0]?.imbalanceActors, [
      "Implementer",
      "Verifier",
    ]);

    // Now Fix 3 runs and Round 4 PASS converges to approved!
    const f3 = startFixAttempt(attacked.state, { nextHeadSha: SHA_4 });
    assert.equal(f3.ok, true);
    const r4 = recordRoundEvaluation(f3.state, {
      verdict: "PASS",
      runId: "run-premise-1",
      ticketId: "ticket-5",
      round: 4,
      headSha: SHA_4,
      reason: "All seats passed after premise removal",
      passedSeatIds: ["reviewer-claude", "reviewer-codex", "verifier-1"],
      failedSeatIds: [],
      missingSeatIds: [],
      blockingDefects: [],
    });
    assert.equal(r4.ok, true);
    assert.equal(r4.state.status, "approved");
    assert.equal(r4.state.approvedRound, 4);
    assert.equal(r4.state.approvedHeadSha, SHA_4);
    assert.equal(r4.state.fixRoundsUsed, 3);
    assert.equal(r4.state.premiseAttacks.length, 1);
    state = r4.state;
    assert.equal(state.rounds.length, 4);
  });

  it("integrates Run Ledger, blind dispatch planning, and multi-round convergence end-to-end across a fail -> fix -> pass cycle", () => {
    const env = createTestStore("run-e2e-1");
    try {
      let convergence = createConvergenceState({
        runId: "run-e2e-1",
        ticketId: "ticket-5",
        initialHeadSha: SHA_1,
      });

      // Round 1 open & dispatch
      const open1 = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-e2e-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assert.equal(open1.opened, true);
      const plan1 = planRoundDispatches({
        contract: open1.round.contract,
        priorBlockingDefects: convergence.regressionChecklist,
      });
      assert.equal(plan1.reviewers[0]?.regressionChecklist.length, 0);

      // Round 1: reviewer-codex finds a blocking defect; others PASS
      recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-e2e-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "reviewer-claude",
          role: "Reviewer",
          verdict: "PASS",
          summary: "Spec fit looks good",
          defects: [],
        },
      });
      recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-e2e-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "reviewer-codex",
          role: "Reviewer",
          verdict: "FAIL",
          summary: "Found blocking boundary flaw",
          defects: [
            makeBlockingDefect({
              id: "def-boundary",
              gate: "ub_mode",
              premise: "unvalidated optional field",
              summary: "Missing boundary validation for filePath",
            }),
          ],
        },
      });
      recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-e2e-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "verifier-1",
          role: "Verifier",
          verdict: "PASS",
          summary: "Runtime tests green",
          defects: [],
          evidence: makeCleanEvidence(SHA_1, 0),
        },
      });

      const eval1 = evaluateRoundLedger(loadRunLedger(env.store), {
        runId: "run-e2e-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
      });
      assert.equal(eval1.verdict, "FAIL");

      const step1 = recordRoundEvaluation(convergence, eval1);
      assert.equal(step1.ok, true);
      assert.equal(step1.state.status, "needs_fix");

      // Fix 1 -> Round 2
      const fix1 = startFixAttempt(step1.state, { nextHeadSha: SHA_2 });
      assert.equal(fix1.ok, true);
      convergence = fix1.state;

      const open2 = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-e2e-1",
        ticketId: "ticket-5",
        round: 2,
        headSha: SHA_2,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });
      assert.equal(open2.opened, true);

      const plan2 = planRoundDispatches({
        contract: open2.round.contract,
        priorBlockingDefects: convergence.regressionChecklist,
      });
      assert.equal(plan2.reviewers[0]?.regressionChecklist[0]?.id, "def-boundary");
      assert.equal(plan2.reviewers[1]?.regressionChecklist[0]?.id, "def-boundary");
      assert.deepEqual(plan2.reviewers[0]?.siblingVerdicts, []);

      // Round 2 all seats PASS
      for (const seat of DEFAULT_SEATS) {
        const res = recordSeatVerdict({
          store: env.store,
          expectedEpoch: 1,
          verdict: {
            runId: "run-e2e-1",
            ticketId: "ticket-5",
            round: 2,
            headSha: SHA_2,
            seatId: seat.seatId,
            role: seat.role,
            verdict: "PASS",
            summary: "Regression fixed and verified",
            defects: [],
            ...(seat.role === "Verifier"
              ? { evidence: makeCleanEvidence(SHA_2, 0) }
              : {}),
          },
        });
        assert.equal(res.accepted, true);
      }

      const eval2 = evaluateRoundLedger(loadRunLedger(env.store), {
        runId: "run-e2e-1",
        ticketId: "ticket-5",
        round: 2,
        headSha: SHA_2,
      });
      assert.equal(eval2.verdict, "PASS");

      const step2 = recordRoundEvaluation(convergence, eval2);
      assert.equal(step2.ok, true);
      assert.equal(step2.state.status, "approved");
      assert.equal(step2.state.approvedRound, 2);
      assert.equal(step2.state.approvedHeadSha, SHA_2);
      assert.equal(step2.state.fixRoundsUsed, 1);
    } finally {
      env.cleanup();
    }
  });
});

describe("Boundary validation, tamper defense-in-depth, and multi-premise edge cases", () => {
  it("validates round contract fields, seat uniqueness/roles, optional seat metadata, and ledger document schema", () => {
    const env = createTestStore("run-contract-edge");
    try {
      // Missing Reviewer (only Verifier) rejected
      const missingReviewer = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-contract-edge",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        requiredSeats: [{ seatId: "v1", role: "Verifier" }],
        policyVersion: "policy-v1",
      });
      assert.equal(missingReviewer.opened, false);
      assert.equal(missingReviewer.code, "invalid_contract");

      // Duplicate seatId rejected
      const duplicateSeat = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-contract-edge",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        requiredSeats: [
          { seatId: "dup", role: "Reviewer" },
          { seatId: "dup", role: "Verifier" },
        ],
        policyVersion: "policy-v1",
      });
      assert.equal(duplicateSeat.opened, false);
      assert.equal(duplicateSeat.code, "invalid_contract");

      // Blank seatId and invalid role rejected
      const badSeatId = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-contract-edge",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        requiredSeats: [
          { seatId: " ", role: "Reviewer" },
          { seatId: "v1", role: "Verifier" },
        ],
        policyVersion: "policy-v1",
      });
      assert.equal(badSeatId.opened, false);
      assert.equal(badSeatId.code, "invalid_contract");

      const badSeatRole = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-contract-edge",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        requiredSeats: [
          { seatId: "r1", role: "Implementer" as "Reviewer" },
          { seatId: "v1", role: "Verifier" },
        ],
        policyVersion: "policy-v1",
      });
      assert.equal(badSeatRole.opened, false);
      assert.equal(badSeatRole.code, "invalid_contract");

      // Invalid ticketId, round, headSha, policyVersion each individually rejected
      const badContracts = [
        { ticketId: "", round: 1, headSha: SHA_1, policyVersion: "v1" },
        { ticketId: "ticket-5", round: 0, headSha: SHA_1, policyVersion: "v1" },
        { ticketId: "ticket-5", round: 1, headSha: "not-hex", policyVersion: "v1" },
        { ticketId: "ticket-5", round: 1, headSha: SHA_1, policyVersion: " " },
      ];
      for (const bad of badContracts) {
        const res = openReviewRound({
          store: env.store,
          expectedEpoch: 1,
          runId: "run-contract-edge",
          requiredSeats: DEFAULT_SEATS,
          ...bad,
        });
        assert.equal(res.opened, false);
        assert.equal(res.code, "invalid_contract");
      }

      // Preserves optional model/cli when present and omits when absent
      const opened = openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-contract-edge",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        requiredSeats: [
          { seatId: "rev-meta", role: "Reviewer", model: "claude-opus-4-6", cli: "claude" },
          { seatId: "ver-bare", role: "Verifier" },
        ],
        policyVersion: "policy-v1",
      });
      assert.equal(opened.opened, true);
      assert.equal(opened.round.contract.requiredSeats[0]?.model, "claude-opus-4-6");
      assert.equal(opened.round.contract.requiredSeats[0]?.cli, "claude");
      assert.equal("model" in (opened.round.contract.requiredSeats[1] ?? {}), false);
      assert.equal("cli" in (opened.round.contract.requiredSeats[1] ?? {}), false);

      // Finalize non-existent round -> round_not_found
      const missingFin = finalizeReviewRound({
        store: env.store,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        round: 99,
      });
      assert.equal(missingFin.finalized, false);
      assert.equal(missingFin.code, "round_not_found");

      // Finalize round at index 0 with default reason, then idempotent re-finalize
      const finDefault = finalizeReviewRound({
        store: env.store,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        round: 1,
      });
      assert.equal(finDefault.finalized, true);
      assert.equal(finDefault.round.finalizationReason, "finalized_with_missing_seats");

      const finIdempotent = finalizeReviewRound({
        store: env.store,
        expectedEpoch: 1,
        ticketId: "ticket-5",
        round: 1,
        reason: "ignored_because_already_finalized",
      });
      assert.equal(finIdempotent.finalized, true);
      assert.equal(finIdempotent.round.finalizationReason, "finalized_with_missing_seats");

      // Ledger file schema errors (each root and nested round field broken individually)
      const validRound = loadRunLedger(env.store).rounds[0]!;
      const validReviewerVerdict = {
        runId: "run-contract-edge",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        seatId: "r-min",
        role: "Reviewer",
        verdict: "PASS",
        summary: "clean review",
        defects: [],
        recordedAt: "2026-12-04T00:00:05.000Z",
        recordedAtEpoch: 1,
      };
      const validVerifierVerdict = {
        runId: "run-contract-edge",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        seatId: "v-min",
        role: "Verifier",
        verdict: "PASS",
        summary: "tests pass",
        defects: [],
        evidence: makeCleanEvidence(SHA_1, 0),
        recordedAt: "2026-12-04T00:00:06.000Z",
        recordedAtEpoch: 1,
      };
      const populatedRound = {
        ...validRound,
        status: "passed",
        verdicts: { "r-min": validReviewerVerdict, "v-min": validVerifierVerdict },
        finalizedAt: "2026-12-04T00:00:07.000Z",
        finalizationReason: "all_required_seats_passed",
      };
      writeFileSync(
        env.paths.ledgerFile,
        JSON.stringify({ schemaVersion: 1, runId: "run-contract-edge", rounds: [populatedRound] }),
        "utf8",
      );
      assert.equal(loadRunLedger(env.store).rounds.length, 1);

      // Structural load preserves single-seat contracts and empty artifactRefs so Merge Gate can classify semantic rejections
      writeFileSync(
        env.paths.ledgerFile,
        JSON.stringify({
          schemaVersion: 1,
          runId: "run-contract-edge",
          rounds: [
            {
              ...populatedRound,
              contract: {
                ...populatedRound.contract,
                requiredSeats: [{ seatId: "r-min", role: "Reviewer" }],
              },
              verdicts: {
                ...populatedRound.verdicts,
                "v-min": {
                  ...validVerifierVerdict,
                  evidence: {
                    ...validVerifierVerdict.evidence,
                    commands: [{ command: "node --test", exitCode: 0, artifactRefs: [] }],
                  },
                },
              },
            },
          ],
        }),
        "utf8",
      );
      assert.equal(loadRunLedger(env.store).rounds.length, 1);

      const corruptDocs: readonly unknown[] = [
        "not-an-object",
        { schemaVersion: 2, runId: "run-contract-edge", rounds: [] },
        { schemaVersion: 1, runId: "wrong-run", rounds: [] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: "not-array" },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [null] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, status: "bogus" }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, finalizedAt: "" }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, finalizationReason: " " }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: null }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, runId: "wrong-run" } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, ticketId: "" } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, round: 0 } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, headSha: "bad-sha" } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, policyVersion: "" } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, openedAt: "" } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, openedAtEpoch: 0 } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, requiredSeats: [] } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, requiredSeats: [null] } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, requiredSeats: [{ seatId: "", role: "Reviewer" }] } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, requiredSeats: [{ seatId: "r1", role: "Implementer" }] } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, requiredSeats: [{ seatId: "r1", role: "Reviewer", model: "" }] } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, contract: { ...populatedRound.contract, requiredSeats: [{ seatId: "r1", role: "Reviewer", cli: "" }] } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: [] }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: { "r-min": null } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: { "r-min": { ...validReviewerVerdict, seatId: "other-seat" } } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: { "r-min": { ...validReviewerVerdict, summary: "" } } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: { "r-min": { ...validReviewerVerdict, verdict: "MAYBE" } } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: { "r-min": { ...validReviewerVerdict, recordedAt: "" } } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: { "r-min": { ...validReviewerVerdict, recordedAtEpoch: 0 } } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: { "r-min": { ...validReviewerVerdict, defects: "bad" } } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: { "v-min": { ...validVerifierVerdict, evidence: null } } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: { "v-min": { ...validVerifierVerdict, evidence: { ...validVerifierVerdict.evidence, cleanCheckout: false } } } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: { "v-min": { ...validVerifierVerdict, evidence: { ...validVerifierVerdict.evidence, checkoutSha: "not-a-sha" } } } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: { "v-min": { ...validVerifierVerdict, evidence: { ...validVerifierVerdict.evidence, commands: [] } } } }] },
        { schemaVersion: 1, runId: "run-contract-edge", rounds: [{ ...populatedRound, verdicts: { "v-min": { ...validVerifierVerdict, evidence: { ...validVerifierVerdict.evidence, commands: [{ command: "node --test", exitCode: 0, artifactRefs: [""] }] } } } }] },
      ];
      for (const doc of corruptDocs) {
        writeFileSync(env.paths.ledgerFile, JSON.stringify(doc), "utf8");
        assert.throws(() => loadRunLedger(env.store), LedgerValidationError);
      }
    } finally {
      env.cleanup();
    }
  });

  it("validates defect fields, envelope fields, Verifier command evidence, duplicate Verifier conflicts, and failing PR comment formatting", () => {
    const env = createTestStore("run-verdict-edge");
    try {
      openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-verdict-edge",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        requiredSeats: DEFAULT_SEATS,
        policyVersion: "policy-v1",
      });

      const baseValid = {
        runId: "run-verdict-edge",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        seatId: "reviewer-claude",
        role: "Reviewer",
        verdict: "PASS",
        summary: "Looks clean",
        defects: [],
      };

      // Each malformed envelope field rejected with invalid_schema
      const badEnvelopes = [
        { ...baseValid, runId: "" },
        { ...baseValid, ticketId: "" },
        { ...baseValid, round: 0 },
        { ...baseValid, headSha: "bad-sha" },
        { ...baseValid, seatId: "" },
        { ...baseValid, role: "Coordinator" },
        { ...baseValid, summary: " " },
        { ...baseValid, defects: "not-array" },
      ];
      for (const payload of badEnvelopes) {
        const res = recordSeatVerdict({ store: env.store, expectedEpoch: 1, verdict: payload });
        assert.equal(res.accepted, false);
        assert.equal(res.code, "invalid_schema");
      }

      // Each malformed defect field rejected with invalid_schema
      const baseDefect = makeBlockingDefect({
        filePath: "src/a.ts",
        line: 10,
        recommendation: "Fix it",
      });
      const badDefects: readonly unknown[] = [
        "not-an-object",
        { ...baseDefect, id: "" },
        { ...baseDefect, gate: "" },
        { ...baseDefect, premise: "" },
        { ...baseDefect, summary: "" },
        { ...baseDefect, severity: "critical" },
        { ...baseDefect, filePath: "" },
        { ...baseDefect, line: 0 },
        { ...baseDefect, recommendation: " " },
      ];
      for (const defect of badDefects) {
        const res = recordSeatVerdict({
          store: env.store,
          expectedEpoch: 1,
          verdict: { ...baseValid, verdict: "FAIL", defects: [defect] },
        });
        assert.equal(res.accepted, false);
        assert.equal(res.code, "invalid_schema");
      }

      // Malformed Verifier evidence cases
      const verifierBase = {
        runId: "run-verdict-edge",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        seatId: "verifier-1",
        role: "Verifier",
        verdict: "PASS",
        summary: "Checked",
        defects: [],
      };
      const badEvidenceCases: readonly { evidence: unknown; code: string }[] = [
        { evidence: { cleanCheckout: true, checkoutSha: "not-sha", commands: [{ command: "t", exitCode: 0, artifactRefs: ["a"] }] }, code: "head_sha_mismatch" },
        { evidence: { cleanCheckout: true, checkoutSha: SHA_1, commands: [] }, code: "missing_verifier_evidence" },
        { evidence: { cleanCheckout: true, checkoutSha: SHA_1, commands: ["bad-cmd"] }, code: "missing_verifier_evidence" },
        { evidence: { cleanCheckout: true, checkoutSha: SHA_1, commands: [{ command: "", exitCode: 0, artifactRefs: ["a"] }] }, code: "missing_verifier_evidence" },
        { evidence: { cleanCheckout: true, checkoutSha: SHA_1, commands: [{ command: "test", exitCode: 1.5, artifactRefs: ["a"] }] }, code: "missing_verifier_evidence" },
        { evidence: { cleanCheckout: true, checkoutSha: SHA_1, commands: [{ command: "test", exitCode: 0, artifactRefs: [] }] }, code: "missing_verifier_evidence" },
        { evidence: { cleanCheckout: true, checkoutSha: SHA_1, commands: [{ command: "test", exitCode: 0, artifactRefs: [""] }] }, code: "missing_verifier_evidence" },
      ];
      for (const item of badEvidenceCases) {
        const res = recordSeatVerdict({
          store: env.store,
          expectedEpoch: 1,
          verdict: { ...verifierBase, evidence: item.evidence },
        });
        assert.equal(res.accepted, false);
        assert.equal(res.code, item.code);
      }

      // Valid Reviewer FAIL with full optional defect fields + non-blocking defect
      const blockingWithOptionals = makeBlockingDefect({
        id: "def-opt",
        gate: "security",
        premise: "leaks /Users/alice/secret.key",
        summary: "Exposed ghp_1234567890abcdef",
        filePath: "src/auth.ts",
        line: 42,
        recommendation: "Redact output",
      });
      const nonBlocking = makeBlockingDefect({
        id: "def-nb",
        severity: "non_blocking",
        summary: "Minor style nit",
      });
      const revFail = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          ...baseValid,
          verdict: "FAIL",
          summary: "Found security issue",
          defects: [blockingWithOptionals, nonBlocking],
        },
      });
      assert.equal(revFail.accepted, true);
      assert.equal(revFail.verdict.defects[0]?.filePath, "src/auth.ts");
      assert.equal(revFail.verdict.defects[0]?.line, 42);
      assert.equal(revFail.verdict.defects[0]?.recommendation, "Redact output");

      // Partial failing PR comment shows MISSING seats, redacted blocking defect, excludes non-blocking defect and empty evidence section
      const partialComment = formatRedactedPrComment(revFail.round);
      assert.match(partialComment, /\*\*MISSING\*\*/);
      assert.match(partialComment, /#### Blocking Defects/);
      assert.match(partialComment, /\[REDACTED:PATH\]/);
      assert.match(partialComment, /\[REDACTED:TOKEN\]/);
      assert.doesNotMatch(partialComment, /Minor style nit/);
      assert.doesNotMatch(partialComment, /#### Verification Evidence/);

      // Duplicate Verifier verdict: identical deduplicates, changed evidence rejected
      const verPayload = {
        ...verifierBase,
        evidence: makeCleanEvidence(SHA_1, 0),
      };
      const v1 = recordSeatVerdict({ store: env.store, expectedEpoch: 1, verdict: verPayload });
      assert.equal(v1.accepted, true);
      assert.equal(v1.deduplicated, false);

      const vDupSame = recordSeatVerdict({ store: env.store, expectedEpoch: 1, verdict: verPayload });
      assert.equal(vDupSame.accepted, true);
      assert.equal(vDupSame.deduplicated, true);

      const vDupChangedEvidence = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          ...verPayload,
          evidence: {
            checkoutSha: SHA_1,
            cleanCheckout: true,
            commands: [
              { command: "different-cmd", exitCode: 0, artifactRefs: ["other.log"] },
            ],
          },
        },
      });
      assert.equal(vDupChangedEvidence.accepted, false);
      assert.equal(vDupChangedEvidence.code, "conflicting_duplicate_verdict");

      // Passing round PR comment has NO Blocking Defects section
      openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-verdict-edge",
        ticketId: "ticket-9",
        round: 1,
        headSha: SHA_1,
        requiredSeats: [
          { seatId: "r1", role: "Reviewer" },
          { seatId: "v1", role: "Verifier" },
        ],
        policyVersion: "policy-v1",
      });
      recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-verdict-edge",
          ticketId: "ticket-9",
          round: 1,
          headSha: SHA_1,
          seatId: "r1",
          role: "Reviewer",
          verdict: "PASS",
          summary: "Clean",
          defects: [],
        },
      });
      const vPass = recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-verdict-edge",
          ticketId: "ticket-9",
          round: 1,
          headSha: SHA_1,
          seatId: "v1",
          role: "Verifier",
          verdict: "PASS",
          summary: "Clean",
          defects: [],
          evidence: makeCleanEvidence(SHA_1, 0),
        },
      });
      assert.equal(vPass.accepted, true);
      const passComment = formatRedactedPrComment(vPass.round);
      assert.doesNotMatch(passComment, /#### Blocking Defects/);
      assert.match(passComment, /#### Verification Evidence/);
    } finally {
      env.cleanup();
    }
  });

  it("rejects tampered ledger verdicts during evaluateRoundLedger (defense-in-depth)", () => {
    const env = createTestStore("run-tamper-1");
    try {
      openReviewRound({
        store: env.store,
        expectedEpoch: 1,
        runId: "run-tamper-1",
        ticketId: "ticket-5",
        round: 1,
        headSha: SHA_1,
        requiredSeats: [
          { seatId: "r1", role: "Reviewer" },
          { seatId: "v1", role: "Verifier" },
        ],
        policyVersion: "policy-v1",
      });
      recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-tamper-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "r1",
          role: "Reviewer",
          verdict: "PASS",
          summary: "ok",
          defects: [],
        },
      });
      recordSeatVerdict({
        store: env.store,
        expectedEpoch: 1,
        verdict: {
          runId: "run-tamper-1",
          ticketId: "ticket-5",
          round: 1,
          headSha: SHA_1,
          seatId: "v1",
          role: "Verifier",
          verdict: "PASS",
          summary: "ok",
          defects: [],
          evidence: makeCleanEvidence(SHA_1, 0),
        },
      });

      const validLedger = loadRunLedger(env.store);
      const query = { runId: "run-tamper-1", ticketId: "ticket-5", round: 1, headSha: SHA_1 };

      // Missing round fails evaluation
      assert.equal(
        evaluateRoundLedger(validLedger, { ...query, round: 99 }).verdict,
        "FAIL",
      );

      // Each tampered stored field causes evaluateRoundLedger to FAIL
      const baseRound = validLedger.rounds[0]!;
      const r1 = baseRound.verdicts.r1!;
      const v1 = baseRound.verdicts.v1!;
      const tamperedVerdicts: readonly Record<string, unknown>[] = [
        { r1: { ...r1, runId: "tampered-run" }, v1 },
        { r1: { ...r1, ticketId: "tampered-ticket" }, v1 },
        { r1: { ...r1, round: 99 }, v1 },
        { r1: { ...r1, headSha: SHA_2 }, v1 },
        { r1: { ...r1, seatId: "wrong-seat" }, v1 },
        { r1: { ...r1, role: "Verifier" }, v1 },
        { r1, v1: { ...v1, evidence: { ...v1.evidence, cleanCheckout: false } } },
        { r1, v1: { ...v1, evidence: { ...v1.evidence, checkoutSha: SHA_2 } } },
        { r1, v1: { ...v1, evidence: { ...v1.evidence, commands: [] } } },
        { r1, v1: { ...v1, evidence: makeCleanEvidence(SHA_1, 2) } },
      ];

      for (const verdicts of tamperedVerdicts) {
        const tamperedLedger = {
          ...validLedger,
          rounds: [{ ...baseRound, verdicts }],
        } as unknown as typeof validLedger;
        assert.equal(evaluateRoundLedger(tamperedLedger, query).verdict, "FAIL");
      }
    } finally {
      env.cleanup();
    }
  });

  it("enforces dispatch metadata, single-cause dirty checkouts, evaluation guards, and multi-premise Attack the Premise", () => {
    // Dispatch metadata with & without model/cli and omitted priorBlockingDefects
    const contract = {
      runId: "run-conv-edge",
      ticketId: "ticket-5",
      round: 1,
      headSha: SHA_1,
      requiredSeats: [
        { seatId: "r-full", role: "Reviewer" as const, model: "gpt-5.4", cli: "codex" },
        { seatId: "v-bare", role: "Verifier" as const },
      ],
      policyVersion: "policy-v1",
      openedAt: "2026-12-04T00:00:00.000Z",
      openedAtEpoch: 1,
    };
    const plan = planRoundDispatches({ contract });
    assert.equal(plan.reviewers[0]?.model, "gpt-5.4");
    assert.equal(plan.reviewers[0]?.cli, "codex");
    assert.equal("model" in (plan.verifiers[0] ?? {}), false);
    assert.equal("cli" in (plan.verifiers[0] ?? {}), false);
    assert.deepEqual(plan.reviewers[0]?.regressionChecklist, []);

    // Each dirty checkout condition independently fails
    const cleanBase = {
      checkoutSha: SHA_1,
      isClean: true,
      stagedFiles: [] as readonly string[],
      unstagedFiles: [] as readonly string[],
      untrackedFiles: [] as readonly string[],
      isImplementerWorktree: false,
    };
    const dirtyVariants = [
      { ...cleanBase, isClean: false },
      { ...cleanBase, stagedFiles: ["staged.ts"] },
      { ...cleanBase, unstagedFiles: ["unstaged.ts"] },
      { ...cleanBase, untrackedFiles: ["untracked.ts"] },
    ];
    for (const variant of dirtyVariants) {
      const check = validateVerifierCheckout(variant, SHA_1);
      assert.equal(check.valid, false);
      assert.equal(check.code, "dirty_workspace");
    }

    // Convergence evaluation state/identity/round/sha guards & invalid startFixAttempt SHA
    const state = createConvergenceState({
      runId: "run-conv-edge",
      ticketId: "ticket-5",
      initialHeadSha: SHA_1,
    });
    const baseEval = {
      verdict: "FAIL" as const,
      runId: "run-conv-edge",
      ticketId: "ticket-5",
      round: 1,
      headSha: SHA_1,
      reason: "failed",
      passedSeatIds: [],
      failedSeatIds: ["r1"],
      missingSeatIds: [],
      blockingDefects: [makeBlockingDefect()],
    };

    assert.equal(
      recordRoundEvaluation(state, { ...baseEval, runId: "wrong-run" }).ok,
      false,
    );
    assert.equal(
      recordRoundEvaluation(state, { ...baseEval, ticketId: "wrong-ticket" }).ok,
      false,
    );
    const wrongRound = recordRoundEvaluation(state, { ...baseEval, round: 2 });
    assert.equal(wrongRound.ok, false);
    assert.equal(wrongRound.code, "round_mismatch");

    const wrongSha = recordRoundEvaluation(state, { ...baseEval, headSha: SHA_2 });
    assert.equal(wrongSha.ok, false);
    assert.equal(wrongSha.code, "head_sha_mismatch");

    const afterR1 = recordRoundEvaluation(state, baseEval);
    assert.equal(afterR1.ok, true);
    assert.equal(afterR1.state.status, "needs_fix");

    // Evaluating while in needs_fix rejected
    const evalWrongState = recordRoundEvaluation(afterR1.state, baseEval);
    assert.equal(evalWrongState.ok, false);
    assert.equal(evalWrongState.code, "invalid_state_transition");

    // Premise attack when not required rejected
    const prematureAttack = recordPremiseAttack(afterR1.state, {
      gate: "spec_fit",
      premise: "p",
      premiseStatement: "s",
      removalAction: "r",
      recordedAt: "2026-12-04T00:00:01.000Z",
    });
    assert.equal(prematureAttack.ok, false);
    assert.equal(prematureAttack.code, "premise_attack_not_required");

    // Invalid nextHeadSha rejected
    const badNextSha = startFixAttempt(afterR1.state, { nextHeadSha: "invalid" });
    assert.equal(badNextSha.ok, false);
    assert.equal(badNextSha.code, "invalid_head_sha");

    // Trigger TWO distinct (gate, premise) signatures simultaneously after Fix 1 & Fix 2
    const defectA = makeBlockingDefect({ id: "a", gate: "spec_fit", premise: "premise A" });
    const defectB = makeBlockingDefect({ id: "b", gate: "security", premise: "premise B" });

    const f1 = startFixAttempt(afterR1.state, { nextHeadSha: SHA_2 });
    assert.equal(f1.ok, true);
    const r2 = recordRoundEvaluation(f1.state, {
      ...baseEval,
      round: 2,
      headSha: SHA_2,
      blockingDefects: [defectA, defectB],
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.state.status, "needs_fix");

    const f2 = startFixAttempt(r2.state, { nextHeadSha: SHA_3 });
    assert.equal(f2.ok, true);
    const r3 = recordRoundEvaluation(f2.state, {
      ...baseEval,
      round: 3,
      headSha: SHA_3,
      blockingDefects: [defectA, defectB],
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.state.status, "needs_premise_attack");
    assert.equal(r3.state.triggeredPremises.length, 2);

    // Invalid premise attack inputs (each required field & bad imbalanceActors)
    const validAttackA = {
      gate: "spec_fit",
      premise: "premise A",
      premiseStatement: "Premise A statement",
      removalAction: "Remove premise A",
      recordedAt: "2026-12-04T00:05:00.000Z",
    };
    const invalidAttacks = [
      { ...validAttackA, gate: "" },
      { ...validAttackA, premise: "" },
      { ...validAttackA, premiseStatement: "" },
      { ...validAttackA, removalAction: "" },
      { ...validAttackA, recordedAt: "" },
      { ...validAttackA, imbalanceActors: [] },
      { ...validAttackA, imbalanceActors: [" "] },
    ];
    for (const bad of invalidAttacks) {
      const res = recordPremiseAttack(r3.state, bad);
      assert.equal(res.ok, false);
      assert.equal(res.code, "invalid_premise_attack");
    }

    // Attacking premise A (without imbalanceActors) leaves premise B pending
    const afterAttackA = recordPremiseAttack(r3.state, validAttackA);
    assert.equal(afterAttackA.ok, true);
    assert.equal(afterAttackA.state.status, "needs_premise_attack");
    assert.equal(afterAttackA.state.triggeredPremises.length, 1);
    assert.equal(afterAttackA.state.triggeredPremises[0]?.gate, "security");

    // Attacking premise B with single actor unlocks needs_fix
    const afterAttackB = recordPremiseAttack(afterAttackA.state, {
      gate: "security",
      premise: "premise B",
      premiseStatement: "Premise B statement",
      removalAction: "Remove premise B",
      imbalanceActors: ["Implementer"],
      recordedAt: "2026-12-04T00:06:00.000Z",
    });
    assert.equal(afterAttackB.ok, true);
    assert.equal(afterAttackB.state.status, "needs_fix");
    assert.equal(afterAttackB.state.premiseAttacks.length, 2);
  });
});
