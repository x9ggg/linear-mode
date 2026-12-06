import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { resolveCapabilityMatrixFromContext } from "../src/dispatch/role-dispatch.ts";
import { isPlainRecord } from "../src/domain/guards.ts";
import { evaluateMergeGate } from "../src/gate/merge-gate.ts";
import {
  recordRoundVerdictsAndFinalize,
  startOrResumeReviewRound,
} from "../src/ledger/ledger.ts";
import {
  createSerializedVerificationLock,
  type FinalIntegrationPrPreparation,
  runSpecOrchestrator,
  type SchedulerTicketNode,
  SchedulerValidationError,
  type SpecIntegrationBranchHooks,
  type TicketExecutionContext,
  type TicketPhase1Outcome,
} from "../src/orchestrator/scheduler.ts";
import {
  type PauseBaselineSnapshot,
  type PauseOperationController,
  reconcileBeforeResume,
  requestHumanPause,
  resumeAfterReconcile,
} from "../src/orchestrator/pause-resume.ts";
import {
  computeSpecSnapshotHash,
  type FrozenRunSnapshot,
  type IntegrationBranchMode,
} from "../src/preflight/gate.ts";
import {
  CheckpointLockError,
  CheckpointValidationError,
  openRunControlPlane,
  type RunControlPlane,
  StaleLeaseEpochError,
} from "../src/state/checkpoint.ts";
import { createPosixStatePersistencePort } from "../src/state/internal/persistence.ts";
import { ensureRunStateDirs } from "../src/state/paths.ts";
import { createInMemoryTransport } from "../src/transport/index.ts";

const SHA_BASE_1 = "1111111111111111111111111111111111111111";
const SHA_BASE_2 = "2222222222222222222222222222222222222222";
const SHA_HEAD_1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_LANDED_1 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function assertCondition(
  condition: boolean,
  message = "Expected condition to be true",
): asserts condition {
  assert.equal(condition, true, message);
}

function assertDefined<T>(
  value: T | undefined,
  message = "Expected value to be defined",
): asserts value is T {
  assert.notEqual(value, undefined, message);
}

function assertPlainRecord(
  value: unknown,
  message = "Expected plain record",
): asserts value is Record<string, unknown> {
  assert.equal(isPlainRecord(value), true, message);
}

function createTempControlPlane(runId: string): {
  readonly stateRoot: string;
  readonly controlPlane: RunControlPlane;
} {
  const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-t10-"));
  tempDirs.push(stateRoot);
  let tick = 0;
  const controlPlane = openRunControlPlane({
    runId,
    stateRoot,
    now: () => `2026-12-04T15:00:${String(tick++).padStart(2, "0")}Z`,
  });
  ensureRunStateDirs(controlPlane.inspect.paths);
  return { stateRoot, controlPlane };
}

function defaultRedLinePolicy() {
  return {
    categoryRules: {
      auth_permissions_secrets: "require_spec" as const,
      destructive_db_migration: "require_spec" as const,
      production_deploy_pipeline: "require_spec" as const,
      breaking_external_api: "require_spec" as const,
      new_paid_dependency: "require_spec" as const,
    },
    absoluteProtectedPaths: [],
    customRules: {},
    blockWorkflowChanges: true,
  };
}

describe("Human-initiated pause & pre-resume drift Reconcile", () => {
  it("refuses non-human routine confirmation pauses and pauses only on active human intervention, blocking dispatches & Merge Gate while reporting landed and in-flight operations", async () => {
    const { controlPlane } = createTempControlPlane("run-pause-1");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    // Record one landed merge_pr intent and one in-flight pending create_pr intent
    await controlPlane.lease(1, "coord-primary").executeExternalWrite({
      precondition: {
        kind: "merge_pr",
        ticketId: "T-1",
        prNumber: 101,
        matchHeadCommit: SHA_HEAD_1,
        baseBranch: "main",
        expectedBaseSha: SHA_BASE_1,
      },
      executeRemote: () => ({
        kind: "committed" as const,
        remoteRef: {
          kind: "merge_pr" as const,
          prNumber: 101,
          mergeCommitSha: SHA_LANDED_1,
          state: "MERGED" as const,
        },
      }),
    });

    await assert.rejects(
      controlPlane.lease(1, "coord-primary").executeExternalWrite({
        precondition: {
          kind: "create_pr",
          ticketId: "T-2",
          headBranch: "ticket/t-2",
          headSha: SHA_HEAD_1,
          baseBranch: "main",
        },
        executeRemote: () => {
          throw new Error("simulated crash while create_pr in flight");
        },
      }),
    );

    // Seed a valid PASS review round BEFORE pausing so Merge Gate checks pause status cleanly
    const openedRound = startOrResumeReviewRound({
      controlPlane,
      expectedEpoch: 1,
      runId: "run-pause-1",
      ticketId: "T-2",
      headSha: SHA_HEAD_1,
      requiredSeats: [
        { seatId: "rev-1", role: "Reviewer" },
        { seatId: "ver-1", role: "Verifier" },
      ],
      policyVersion: "v1",
    });
    assert.equal(openedRound.ok, true);
    const recordedRound = recordRoundVerdictsAndFinalize({
      controlPlane,
      expectedEpoch: 1,
      ticketId: "T-2",
      round: 1,
      verdicts: [
        {
          runId: "run-pause-1",
          ticketId: "T-2",
          round: 1,
          headSha: SHA_HEAD_1,
          seatId: "rev-1",
          role: "Reviewer",
          verdict: "PASS",
          summary: "Looks good",
          defects: [],
        },
        {
          runId: "run-pause-1",
          ticketId: "T-2",
          round: 1,
          headSha: SHA_HEAD_1,
          seatId: "ver-1",
          role: "Verifier",
          verdict: "PASS",
          summary: "Clean checkout verification passed",
          defects: [],
          evidence: {
            checkoutSha: SHA_HEAD_1,
            cleanCheckout: true,
            commands: [
              {
                command: "node --test tests/*.test.ts",
                exitCode: 0,
                artifactRefs: ["evidence/t2-pause.log"],
              },
            ],
          },
        },
      ],
    });
    assert.equal(recordedRound.ok, true);
    if (recordedRound.ok) {
      assert.equal(recordedRound.roundStatus, "passed");
    }

    const specText = "# Spec #1\nDeliver linear-mode cleanly.\n";
    const baseline: PauseBaselineSnapshot = {
      specId: "spec-1",
      specSnapshotHash: computeSpecSnapshotHash(specText),
      baseBranch: "main",
      baseSha: SHA_LANDED_1,
      tickets: [
        {
          ticketId: "T-1",
          status: "completed",
          issueState: "CLOSED",
          labels: ["ready-for-agent"],
          landedSha: SHA_LANDED_1,
        },
        {
          ticketId: "T-2",
          status: "pending",
          issueState: "OPEN",
          labels: ["ready-for-agent"],
        },
      ],
    };

    // Non-human routine confirmation must NOT pause the run
    const routineAttempt = await requestHumanPause({
      controlPlane,
      expectedEpoch: 1,
      initiator: "routine_confirmation",
      message: "Should I continue to T-2?",
      baseline,
    });
    assertCondition(!routineAttempt.accepted);
    assert.equal(routineAttempt.code, "non_human_pause_forbidden");
    assert.equal(controlPlane.inspect.checkpoint().status === "paused", false);
    assert.equal(controlPlane.inspect.checkpoint().status, "running");

    // Empty human message is also rejected
    const emptyAttempt = await requestHumanPause({
      controlPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "   ",
      baseline,
    });
    assertCondition(!emptyAttempt.accepted);
    assert.equal(emptyAttempt.code, "empty_pause_message");
    assert.equal(controlPlane.inspect.checkpoint().status === "paused", false);

    // Active human intervention pauses immediately, aborts authorized subagent, reports unauthorized & pending intent
    const abortedIds: string[] = [];
    const controller: PauseOperationController = {
      listActiveSubagents: () => [
        {
          operationId: "sub-impl-t2",
          role: "Implementer",
          ticketId: "T-2",
          seat: "implementer",
          paneId: "w1:p2",
          abortAuthorized: true,
        },
        {
          operationId: "sub-ext-ci",
          role: "Verifier",
          ticketId: "T-2",
          seat: "verifier-1",
          paneId: "w1:p3",
          abortAuthorized: false,
        },
      ],
      abortSubagent: (op) => {
        abortedIds.push(op.operationId);
        return { aborted: true, detail: `Dismissed pane ${op.paneId}` };
      },
    };

    const paused = await requestHumanPause({
      controlPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "Hold on, I need to adjust Spec #1 acceptance criteria.",
      baseline,
      controller,
    });

    assertCondition(paused.accepted);
    assert.equal(paused.alreadyPaused, false);
    assert.equal(paused.blockNewDispatches, true);
    assert.equal(paused.blockNewMerges, true);
    assert.equal(controlPlane.inspect.checkpoint().status === "paused", true);
    assert.equal(controlPlane.inspect.checkpoint().status, "paused");
    assert.equal(
      controlPlane.inspect.checkpoint().pauseReason?.code,
      "human_intervention",
    );

    // Verify last-landed operation and in-flight/aborted reporting
    assert.equal(paused.lastLandedOperation?.kind, "merge_pr");
    assert.equal(
      paused.lastLandedOperation?.remoteRef.kind === "merge_pr"
        ? paused.lastLandedOperation.remoteRef.mergeCommitSha
        : undefined,
      SHA_LANDED_1,
    );
    assert.deepEqual(abortedIds, ["sub-impl-t2"]);
    assert.equal(paused.abortedOperations.length, 1);
    assert.equal(paused.abortedOperations[0]?.operationId, "sub-impl-t2");
    assert.equal(paused.abortedOperations[0]?.abortAuthorized, true);
    assert.equal(paused.stillInFlightOperations.length, 2);
    const inFlightSubagent = paused.stillInFlightOperations.find(
      (op) => op.category === "active_subagent" && op.operationId === "sub-ext-ci",
    );
    assert.equal(inFlightSubagent?.abortAuthorized, false);
    const inFlightIntent = paused.stillInFlightOperations.find(
      (op) => op.category === "pending_intent" && op.description.includes("create_pr"),
    );
    assert.equal(inFlightIntent?.abortAuthorized, false);
    const persistedPause = paused.checkpoint.humanPause;
    assertDefined(persistedPause);
    assertDefined(persistedPause.lastLandedOperation);
    assert.equal(persistedPause.lastLandedOperation.kind, "merge_pr");

    // Repeating human pause is idempotent and preserves original pause baseline
    const repeated = await requestHumanPause({
      controlPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "Second pause ping",
      baseline: { ...baseline, baseSha: SHA_BASE_2 },
    });
    assertCondition(repeated.accepted);
    assert.equal(repeated.alreadyPaused, true);

    // Opening a new review round while paused returns run_not_running
    const blockedOpenRound = startOrResumeReviewRound({
      controlPlane,
      expectedEpoch: 1,
      runId: "run-pause-1",
      ticketId: "T-2",
      headSha: SHA_HEAD_1,
      requiredSeats: [
        { seatId: "rev-1", role: "Reviewer" },
        { seatId: "ver-1", role: "Verifier" },
      ],
      policyVersion: "v1",
    });
    assert.deepEqual(
      blockedOpenRound.ok
        ? blockedOpenRound
        : { ok: blockedOpenRound.ok, code: blockedOpenRound.code },
      { ok: false, code: "run_not_running" },
    );

    // Merge Gate immediately refuses merges while checkpoint is paused (even with a valid PASS review round)
    const mergeGate = evaluateMergeGate({
      controlPlane,
      expectedEpoch: 1,
      candidate: {
        runId: "run-pause-1",
        ticketId: "T-2",
        round: 1,
        expectedHeadSha: SHA_HEAD_1,
        expectedBaseBranch: "main",
        expectedBaseRefOid: SHA_LANDED_1,
      },
      pr: {
        prNumber: 102,
        headBranch: "ticket/t-2",
        headSha: SHA_HEAD_1,
        baseBranch: "main",
        baseRefOid: SHA_LANDED_1,
        state: "OPEN",
        mergeable: true,
        checks: [{ name: "ci", conclusion: "success", trustedSource: true }],
      },
      ci: { mode: "required_checks", requiredChecks: ["ci"] },
      redLine: { policy: defaultRedLinePolicy(), changeset: [] },
    });
    assertCondition(!mergeGate.allowed);
    assert.equal(mergeGate.code, "checkpoint_not_running");
  });

  it("blocks blind resume without Reconcile, detects Spec/base/ticket drift during pause, and resumes only after explicit human confirmation of every drift", async () => {
    const { controlPlane } = createTempControlPlane("run-pause-drift");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    const originalSpec = "# Spec #1\nOriginal acceptance criteria.\n";
    const editedSpec = "# Spec #1\nEdited acceptance criteria during pause.\n";
    const baseline: PauseBaselineSnapshot = {
      specId: "spec-1",
      specSnapshotHash: computeSpecSnapshotHash(originalSpec),
      baseBranch: "main",
      baseSha: SHA_BASE_1,
      tickets: [
        {
          ticketId: "T-1",
          status: "completed",
          issueState: "CLOSED",
          labels: ["ready-for-agent"],
          landedSha: SHA_BASE_1,
        },
        {
          ticketId: "T-2",
          status: "pending",
          issueState: "OPEN",
          labels: ["ready-for-agent"],
        },
        {
          ticketId: "T-3",
          status: "pending",
          issueState: "OPEN",
          labels: ["ready-for-agent"],
        },
      ],
    };

    const pauseRes = await requestHumanPause({
      controlPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "Pausing to edit Spec and push hotfix on main",
      baseline,
    });
    assertCondition(pauseRes.accepted);

    // Blind resume without running Reconcile MUST be rejected
    const blindResume = resumeAfterReconcile({
      controlPlane,
      expectedEpoch: 1,
    });
    assertCondition(!blindResume.resumed);
    assert.equal(blindResume.code, "reconcile_required");
    assert.equal(controlPlane.inspect.checkpoint().status === "paused", true);

    // Inject ALL drift types during pause:
    const reconcile = reconcileBeforeResume({
      controlPlane,
      expectedEpoch: 1,
      liveSpecContent: editedSpec,
      liveBaseSha: SHA_BASE_2,
      liveTickets: [
        {
          ticketId: "T-1",
          status: "completed",
          issueState: "CLOSED",
          labels: ["ready-for-agent"],
          landedSha: SHA_BASE_1,
        },
        {
          ticketId: "T-2",
          status: "human_queue",
          issueState: "OPEN",
          labels: ["ready-for-human"],
        },
        {
          ticketId: "T-4",
          status: "pending",
          issueState: "OPEN",
          labels: ["ready-for-agent"],
        },
      ],
    });

    assertCondition(reconcile.ok);
    assert.equal(reconcile.report.hasDrift, true);
    assert.equal(reconcile.report.requiresHumanConfirmation, true);
    const driftKinds = new Set(reconcile.report.drifts.map((d) => d.kind));
    assert.ok(driftKinds.has("spec_modified"));
    assert.ok(driftKinds.has("base_branch_moved"));
    assert.ok(driftKinds.has("ticket_state_changed"));
    assert.ok(driftKinds.has("ticket_removed"));
    assert.ok(driftKinds.has("ticket_added"));
    assert.equal(reconcile.report.drifts.length, 5);

    // Attempt resume without human confirmation -> rejected
    const unconfirmedResume = resumeAfterReconcile({
      controlPlane,
      expectedEpoch: 1,
      reconcileId: reconcile.report.reconcileId,
    });
    assertCondition(!unconfirmedResume.resumed);
    assert.equal(unconfirmedResume.code, "drift_confirmation_required");
    assert.equal(unconfirmedResume.unconfirmedDrifts.length, 5);
    assert.equal(controlPlane.inspect.checkpoint().status === "paused", true);

    // Attempt resume with only partial drift confirmation -> still rejected
    const firstDrift = reconcile.report.drifts[0];
    assertDefined(firstDrift);
    const partialResume = resumeAfterReconcile({
      controlPlane,
      expectedEpoch: 1,
      reconcileId: reconcile.report.reconcileId,
      humanConfirmation: {
        confirmed: true,
        confirmedDriftIds: [firstDrift.driftId],
      },
    });
    assertCondition(!partialResume.resumed);
    assert.equal(partialResume.code, "drift_confirmation_required");
    assert.equal(partialResume.unconfirmedDrifts.length, 4);
    assert.equal(controlPlane.inspect.checkpoint().status === "paused", true);

    // Explicit human confirmation of EVERY detected drift -> resumes cleanly and refreshes baseline
    const allDriftIds = reconcile.report.drifts.map((d) => d.driftId);
    const confirmedResume = resumeAfterReconcile({
      controlPlane,
      expectedEpoch: 1,
      reconcileId: reconcile.report.reconcileId,
      humanConfirmation: {
        confirmed: true,
        confirmedDriftIds: allDriftIds,
        note: "Reviewed Spec edits, main hotfix, and ticket updates",
      },
    });
    assertCondition(confirmedResume.resumed);
    assert.equal(confirmedResume.acknowledgedDrifts.length, 5);
    assert.equal(confirmedResume.updatedBaseline.baseSha, SHA_BASE_2);
    assert.equal(
      confirmedResume.updatedBaseline.specSnapshotHash,
      computeSpecSnapshotHash(editedSpec),
    );
    assert.equal(controlPlane.inspect.checkpoint().status === "paused", false);
    assert.equal(controlPlane.inspect.checkpoint().status, "running");
    assert.equal(controlPlane.inspect.checkpoint().pauseReason, undefined);
  });

  it("resumes cleanly without extra confirmation when Reconcile finds zero drift", async () => {
    const { controlPlane } = createTempControlPlane("run-pause-clean");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    const specText = "# Spec #1\nStable spec.\n";
    const baseline: PauseBaselineSnapshot = {
      specId: "spec-1",
      specSnapshotHash: computeSpecSnapshotHash(specText),
      baseBranch: "main",
      baseSha: SHA_BASE_1,
      tickets: [
        {
          ticketId: "T-1",
          status: "pending",
          issueState: "OPEN",
          labels: ["b", "a"],
        },
      ],
    };

    const pauseRes = await requestHumanPause({
      controlPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "Quick check",
      baseline,
    });
    assert.equal(pauseRes.accepted, true);

    // Same labels in different order should NOT trigger false drift
    const reconcile = reconcileBeforeResume({
      controlPlane,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: [
        {
          ticketId: "T-1",
          status: "pending",
          issueState: "OPEN",
          labels: ["a", "b"],
        },
      ],
    });
    assertCondition(reconcile.ok);
    assert.equal(reconcile.report.hasDrift, false);
    assert.equal(reconcile.report.requiresHumanConfirmation, false);
    assert.equal(reconcile.report.drifts.length, 0);

    const resumed = resumeAfterReconcile({
      controlPlane,
      expectedEpoch: 1,
      reconcileId: reconcile.report.reconcileId,
    });
    assertCondition(resumed.resumed);
    assert.equal(resumed.acknowledgedDrifts.length, 0);
    assert.equal(controlPlane.inspect.checkpoint().status === "paused", false);
  });

  it("enforces lease epoch fencing, terminal run/invalid input guards, abort outcomes, and reconcile mismatch rejection", async () => {
    const { controlPlane } = createTempControlPlane("run-pause-edges");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    const specText = "# Spec #1\nEdge cases.\n";
    const baseline: PauseBaselineSnapshot = {
      specId: "spec-1",
      specSnapshotHash: computeSpecSnapshotHash(specText),
      baseBranch: "main",
      baseSha: SHA_BASE_1,
      tickets: [{ ticketId: "T-1", status: "pending" }],
    };

    // Invalid baseline rejected
    const badBaseline = await requestHumanPause({
      controlPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "Pause",
      baseline: { ...baseline, baseSha: "  " },
    });
    assertCondition(!badBaseline.accepted);
    assert.equal(badBaseline.code, "invalid_baseline");

    // Reconcile & resume rejected while run is still running
    const recNotPaused = reconcileBeforeResume({
      controlPlane,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: [],
    });
    assertCondition(!recNotPaused.ok);
    assert.equal(recNotPaused.code, "run_not_paused");

    const resNotPaused = resumeAfterReconcile({
      controlPlane,
      expectedEpoch: 1,
    });
    assertCondition(!resNotPaused.resumed);
    assert.equal(resNotPaused.code, "run_not_paused");

    // Pending intent abort handler (both aborted=true and aborted=false) + subagent abort=false
    await assert.rejects(
      controlPlane.lease(1, "coord-primary").executeExternalWrite({
        precondition: {
          kind: "create_issue",
          specId: "spec-1",
          ticketKey: "T-abortable",
          title: "Abortable issue",
        },
        executeRemote: () => {
          throw new Error("in flight");
        },
      }),
    );
    await assert.rejects(
      controlPlane.lease(1, "coord-primary").executeExternalWrite({
        precondition: {
          kind: "create_issue",
          specId: "spec-1",
          ticketKey: "T-unabortable",
          title: "Unabortable issue",
        },
        executeRemote: () => {
          throw new Error("in flight");
        },
      }),
    );

    const pauseRes = await requestHumanPause({
      controlPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "Stop with abort controller",
      baseline,
      controller: {
        listActiveSubagents: () => [
          {
            operationId: "sub-stubborn",
            role: "Implementer",
            ticketId: "T-1",
            seat: "impl",
            abortAuthorized: true,
          },
        ],
        abortSubagent: () => ({ aborted: false, detail: "Still draining" }),
        abortPendingIntent: (intent) =>
          intent.idempotencyKey.includes("T-abortable")
            ? { aborted: true, detail: "Cancelled before dispatch" }
            : { aborted: false, detail: "Already sent to remote" },
      },
    });
    assertCondition(pauseRes.accepted);
    assert.equal(pauseRes.abortedOperations.length, 1);
    assert.equal(pauseRes.abortedOperations[0]?.category, "pending_intent");
    assert.equal(pauseRes.abortedOperations[0]?.abortAuthorized, true);
    assert.equal(pauseRes.stillInFlightOperations.length, 2);
    assert.equal(pauseRes.stillInFlightOperations[0]?.abortAuthorized, true);
    assert.equal(pauseRes.stillInFlightOperations[1]?.abortAuthorized, true);

    // Invalid reconcile input rejected
    const badRec = reconcileBeforeResume({
      controlPlane,
      expectedEpoch: 1,
      liveSpecContent: " ",
      liveBaseSha: SHA_BASE_1,
      liveTickets: [],
    });
    assertCondition(!badRec.ok);
    assert.equal(badRec.code, "invalid_reconcile_input");

    // Reconcile with single drift verifies hasDrift & requiresHumanConfirmation at boundary (=1)
    const rec = reconcileBeforeResume({
      controlPlane,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_2,
      liveTickets: [{ ticketId: "T-1", status: "pending" }],
    });
    assertCondition(rec.ok);
    assert.equal(rec.report.drifts.length, 1);
    assert.equal(rec.report.hasDrift, true);
    assert.equal(rec.report.requiresHumanConfirmation, true);
    assert.equal(rec.report.unreconciledPendingIntentKeys.length, 2);

    const wrongId = resumeAfterReconcile({
      controlPlane,
      expectedEpoch: 1,
      reconcileId: "reconcile-stale-id",
      humanConfirmation: {
        confirmed: true,
        confirmedDriftIds: rec.report.drifts.map((d) => d.driftId),
      },
    });
    assertCondition(!wrongId.resumed);
    assert.equal(wrongId.code, "reconcile_required");

    const declined = resumeAfterReconcile({
      controlPlane,
      expectedEpoch: 1,
      reconcileId: rec.report.reconcileId,
      humanConfirmation: {
        confirmed: false,
        confirmedDriftIds: rec.report.drifts.map((d) => d.driftId),
      },
    });
    assertCondition(!declined.resumed);
    assert.equal(declined.code, "drift_confirmation_required");

    // Lease Epoch bump fences old coordinator epoch
    controlPlane.lifecycle.bumpLeaseEpoch({
      nextHolderId: "coord-secondary",
      tier: "secondary",
    });
    await assert.rejects(
      requestHumanPause({
        controlPlane,
        expectedEpoch: 1,
        initiator: "human",
        message: "Stale epoch pause",
        baseline,
      }),
      StaleLeaseEpochError,
    );

    // Checkpoint paused externally without humanPause cannot run human reconcile (returns run_not_paused)
    const { controlPlane: extPlane } = createTempControlPlane("run-pause-ext");
    extPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
    extPlane.lifecycle.bumpLeaseEpoch({
      nextHolderId: "external-pause",
      tier: "secondary",
      status: "paused",
      pauseReason: {
        code: "external_pause",
        message: "External pause",
        pausedAt: "2026-12-04T15:01:00Z",
      },
    });
    const recNoHumanPause = reconcileBeforeResume({
      controlPlane: extPlane,
      expectedEpoch: 2,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: [],
    });
    assertCondition(!recNoHumanPause.ok);
    assert.equal(recNoHumanPause.code, "run_not_paused");

    // Terminal run cannot be paused
    extPlane.lifecycle.bumpLeaseEpoch({
      nextHolderId: "coord-done",
      tier: "primary",
      expectedCurrentEpoch: 2,
      status: "completed",
    });
    const terminalPause = await requestHumanPause({
      controlPlane: extPlane,
      expectedEpoch: 3,
      initiator: "human",
      message: "Too late",
      baseline,
    });
    assertCondition(!terminalPause.accepted);
    assert.equal(terminalPause.code, "run_already_terminal");

    // Malformed humanPause throws explicit CheckpointValidationError (never silently masked as run_not_paused)
    const currentCp = controlPlane.inspect.checkpoint();
    writeFileSync(
      controlPlane.inspect.paths.checkpointFile,
      JSON.stringify({ ...currentCp, status: "paused", humanPause: {} }),
      "utf8",
    );
    assert.throws(
      () =>
        reconcileBeforeResume({
          controlPlane,
          expectedEpoch: 2,
          liveSpecContent: specText,
          liveBaseSha: SHA_BASE_1,
          liveTickets: [],
        }),
      CheckpointValidationError,
    );
    await assert.rejects(
      requestHumanPause({
        controlPlane,
        expectedEpoch: 2,
        initiator: "human",
        message: "Pause over corrupt humanPause",
        baseline,
      }),
      CheckpointValidationError,
    );
  });

  it("derives monotonic restart-safe pauseId and reconcileId from persisted state and rejects corrupt nested humanPause metadata", async () => {
    const { stateRoot, controlPlane } = createTempControlPlane(
      "run-pause-restart-safe",
    );
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    const specText = "# Spec #1\nRestart-safe pause IDs.\n";
    const baseline: PauseBaselineSnapshot = {
      specId: "spec-1",
      specSnapshotHash: computeSpecSnapshotHash(specText),
      baseBranch: "main",
      baseSha: SHA_BASE_1,
      tickets: [
        {
          ticketId: "T-1",
          status: "pending",
          issueState: "OPEN",
          labels: ["ready-for-agent"],
          landedSha: SHA_BASE_1,
        },
      ],
    };

    const pause1 = await requestHumanPause({
      controlPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "First pause",
      baseline,
    });
    assertCondition(pause1.accepted);
    assert.equal(pause1.pauseId, "pause-1-1");

    const rec1 = reconcileBeforeResume({
      controlPlane,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assertCondition(rec1.ok);
    assert.equal(rec1.report.reconcileId, "reconcile-1-1");

    const rec2 = reconcileBeforeResume({
      controlPlane,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assertCondition(rec2.ok);
    assert.equal(rec2.report.reconcileId, "reconcile-1-2");

    const resumed1 = resumeAfterReconcile({
      controlPlane,
      expectedEpoch: 1,
      reconcileId: rec2.report.reconcileId,
    });
    assertCondition(resumed1.resumed);

    // Reload from disk via a fresh RunControlPlane (simulating process restart) -> Pause #2 & Reconcile #3 keep monotonic IDs
    const reloadedPlane = openRunControlPlane({
      runId: "run-pause-restart-safe",
      stateRoot,
      now: () => "2026-12-04T15:55:00Z",
    });
    const pause2 = await requestHumanPause({
      controlPlane: reloadedPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "Second pause after restart",
      baseline,
    });
    assertCondition(pause2.accepted);
    assert.equal(pause2.pauseId, "pause-1-2");

    const rec3 = reconcileBeforeResume({
      controlPlane: reloadedPlane,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assertCondition(rec3.ok);
    assert.equal(rec3.report.reconcileId, "reconcile-1-3");

    // Pre-persisted legacy v1 checkpoint from another process with metadata.humanPause pauseSeq=7, reconcileSeq=4 continues monotonically at 8 & 5
    const { controlPlane: seededPlane } = createTempControlPlane("run-pause-seeded");
    const seededInit = seededPlane.lifecycle.init({
      holderId: "coord-primary",
      tier: "primary",
    });
    writeFileSync(
      seededPlane.inspect.paths.checkpointFile,
      JSON.stringify({
        ...seededInit,
        status: "running",
        metadata: {
          humanPause: {
            pauseId: "pause-1-7",
            pauseSeq: 7,
            reconcileSeq: 4,
            initiator: "human",
            message: "Prior process pause",
            pausedAt: "2026-12-04T14:00:00Z",
            pausedAtEpoch: 1,
            baseline,
            inFlightOperations: [],
            resumedAt: "2026-12-04T14:05:00Z",
            confirmedDriftIds: [],
          },
        },
      }),
      "utf8",
    );
    const pause8 = await requestHumanPause({
      controlPlane: seededPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "Pause after cold restart",
      baseline,
    });
    assertCondition(pause8.accepted);
    assert.equal(pause8.pauseId, "pause-1-8");

    const rec5 = reconcileBeforeResume({
      controlPlane: seededPlane,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assertCondition(rec5.ok);
    assert.equal(rec5.report.reconcileId, "reconcile-1-5");

    // Corrupt nested persisted arrays/fields in humanPause throw explicit CheckpointValidationError (never masked as run_not_paused)
    const seededCheckpoint = seededPlane.inspect.checkpoint();
    const rawHumanPause = seededCheckpoint.humanPause;
    assertPlainRecord(rawHumanPause);
    const rawReconcile = rawHumanPause.lastReconcile;
    assertPlainRecord(rawReconcile);
    const corruptHumanPauseVariants: readonly Record<string, unknown>[] = [
      { ...rawHumanPause, initiator: "agent" },
      { ...rawHumanPause, message: "" },
      { ...rawHumanPause, pausedAt: "" },
      { ...rawHumanPause, pausedAtEpoch: 0 },
      { ...rawHumanPause, pauseSeq: 0 },
      { ...rawHumanPause, reconcileSeq: -1 },
      { ...rawHumanPause, baseline: null },
      { ...rawHumanPause, baseline: { ...baseline, baseSha: "" } },
      { ...rawHumanPause, baseline: { ...baseline, tickets: "not-array" } },
      { ...rawHumanPause, baseline: { ...baseline, tickets: [null] } },
      { ...rawHumanPause, baseline: { ...baseline, tickets: [{ ticketId: "", status: "pending" }] } },
      { ...rawHumanPause, baseline: { ...baseline, tickets: [{ ticketId: "T-1", status: "pending", issueState: "BOGUS" }] } },
      { ...rawHumanPause, baseline: { ...baseline, tickets: [{ ticketId: "T-1", status: "pending", labels: [123] }] } },
      { ...rawHumanPause, baseline: { ...baseline, tickets: [{ ticketId: "T-1", status: "pending", landedSha: 42 }] } },
      { ...rawHumanPause, inFlightOperations: "not-array" },
      { ...rawHumanPause, inFlightOperations: [null] },
      { ...rawHumanPause, inFlightOperations: [{ operationId: "", category: "pending_intent", description: "d", abortAuthorized: false, status: "in_flight", detail: "x" }] },
      { ...rawHumanPause, inFlightOperations: [{ operationId: "op1", category: "bad", description: "d", abortAuthorized: false, status: "in_flight", detail: "x" }] },
      { ...rawHumanPause, inFlightOperations: [{ operationId: "op1", category: "pending_intent", description: "d", abortAuthorized: "no", status: "in_flight", detail: "x" }] },
      { ...rawHumanPause, inFlightOperations: [{ operationId: "op1", category: "pending_intent", description: "d", abortAuthorized: false, status: "bad", detail: "x" }] },
      { ...rawHumanPause, inFlightOperations: [{ operationId: "op1", category: "pending_intent", description: "d", abortAuthorized: false, status: "in_flight", detail: 42 }] },
      { ...rawHumanPause, lastReconcile: "bad" },
      { ...rawHumanPause, lastReconcile: { ...rawReconcile, reconcileId: "" } },
      { ...rawHumanPause, lastReconcile: { ...rawReconcile, hasDrift: "yes" } },
      { ...rawHumanPause, lastReconcile: { ...rawReconcile, drifts: [null] } },
      { ...rawHumanPause, lastReconcile: { ...rawReconcile, drifts: [{ driftId: "d", kind: "bogus", subjectId: "s", expected: "e", actual: "a", summary: "x" }] } },
      { ...rawHumanPause, lastReconcile: { ...rawReconcile, drifts: [{ driftId: "d", kind: "spec_modified", subjectId: "s", expected: 1, actual: "a", summary: "x" }] } },
      { ...rawHumanPause, lastReconcile: { ...rawReconcile, liveBaseline: null } },
      { ...rawHumanPause, lastReconcile: { ...rawReconcile, unreconciledPendingIntentKeys: [42] } },
      { ...rawHumanPause, resumedAt: "" },
      { ...rawHumanPause, confirmedDriftIds: [42] },
      { ...rawHumanPause, lastLandedOperation: "bad" },
      { ...rawHumanPause, lastLandedOperation: { idempotencyKey: "k", kind: "bad", status: "committed", settledAt: "t", remoteRef: {} } },
    ];

    for (const [idx, corrupt] of corruptHumanPauseVariants.entries()) {
      writeFileSync(
        seededPlane.inspect.paths.checkpointFile,
        JSON.stringify({
          ...seededCheckpoint,
          status: "paused",
          humanPause: corrupt,
        }),
        "utf8",
      );
      assert.throws(
        () =>
          resumeAfterReconcile({
            controlPlane: seededPlane,
            expectedEpoch: 1,
          }),
        CheckpointValidationError,
        `Expected CheckpointValidationError for corrupt variant #${idx}`,
      );
    }
  });

  it("enforces single-lock reconcileId sequencing, reconcile_conflict guards, StaleLeaseEpochError, and CheckpointLockError on reconcileBeforeResume and resumeAfterReconcile", async () => {
    const { controlPlane } = createTempControlPlane("run-pause-single-lock");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    const specText = "# Spec #1\nSingle-lock reconcile & resume.\n";
    const baseline: PauseBaselineSnapshot = {
      specId: "spec-1",
      specSnapshotHash: computeSpecSnapshotHash(specText),
      baseBranch: "main",
      baseSha: SHA_BASE_1,
      tickets: [{ ticketId: "T-1", status: "pending" }],
    };

    const paused = await requestHumanPause({
      controlPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "Pause for single-lock checks",
      baseline,
    });
    assertCondition(paused.accepted);

    // 1. Sequential single-lock reconciles advance reconcileSeq atomically and fence stale reconcileId
    const rec1 = reconcileBeforeResume({
      controlPlane,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assertCondition(rec1.ok);
    assert.equal(rec1.checkpoint.humanPause?.reconcileSeq, 1);

    const rec2 = reconcileBeforeResume({
      controlPlane,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_2,
      liveTickets: baseline.tickets,
    });
    assertCondition(rec2.ok);
    assert.equal(rec2.checkpoint.humanPause?.reconcileSeq, 2);

    // Direct lifecycle reconcile with stale expectedReconcileSeq or expectedPauseId rejects with reconcile_conflict
    const conflictSeq = controlPlane.lifecycle.humanPause.reconcile({
      expectedEpoch: 1,
      liveSpecSnapshotHash: computeSpecSnapshotHash(specText),
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
      expectedReconcileSeq: 1,
    });
    assert.equal(conflictSeq.ok, false);
    if (!conflictSeq.ok) {
      assert.equal(conflictSeq.code, "reconcile_conflict");
    }
    assert.equal(controlPlane.inspect.checkpoint().humanPause?.reconcileSeq, 2);

    const staleIdResume = resumeAfterReconcile({
      controlPlane,
      expectedEpoch: 1,
      reconcileId: rec1.report.reconcileId,
      humanConfirmation: {
        confirmed: true,
        confirmedDriftIds: ["base_branch:main"],
      },
    });
    assertCondition(!staleIdResume.resumed);
    assert.equal(staleIdResume.code, "reconcile_required");
    assert.equal(controlPlane.inspect.checkpoint().status, "paused");

    // 2. CheckpointLockError fails closed when checkpoint lock is already held without mutating checkpoint
    const port = createPosixStatePersistencePort();
    port.withFileLock(
      controlPlane.inspect.paths.lockFile,
      {
        holderId: "competing-writer",
        expectedEpoch: 1,
        pid: process.pid,
        acquiredAt: "2026-12-04T16:00:00Z",
      },
      () => {
        assert.throws(
          () =>
            reconcileBeforeResume({
              controlPlane,
              expectedEpoch: 1,
              liveSpecContent: specText,
              liveBaseSha: SHA_BASE_2,
              liveTickets: baseline.tickets,
            }),
          CheckpointLockError,
        );
        assert.throws(
          () =>
            resumeAfterReconcile({
              controlPlane,
              expectedEpoch: 1,
              reconcileId: rec2.report.reconcileId,
              humanConfirmation: {
                confirmed: true,
                confirmedDriftIds: ["base_branch:main"],
              },
            }),
          CheckpointLockError,
        );
      },
    );

    // Once lock is released, resume with current reconcileId succeeds and second resume returns run_not_paused
    const resumed = resumeAfterReconcile({
      controlPlane,
      expectedEpoch: 1,
      reconcileId: rec2.report.reconcileId,
      humanConfirmation: {
        confirmed: true,
        confirmedDriftIds: ["base_branch:main"],
      },
    });
    assertCondition(resumed.resumed);
    assert.equal(controlPlane.inspect.checkpoint().status, "running");

    const secondResume = resumeAfterReconcile({
      controlPlane,
      expectedEpoch: 1,
      reconcileId: rec2.report.reconcileId,
    });
    assertCondition(!secondResume.resumed);
    assert.equal(secondResume.code, "run_not_paused");

    // 3. StaleLeaseEpochError fences stale epoch on both reconcileBeforeResume and resumeAfterReconcile
    const pausedAgain = await requestHumanPause({
      controlPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "Pause before epoch takeover",
      baseline,
    });
    assertCondition(pausedAgain.accepted);
    controlPlane.lifecycle.bumpLeaseEpoch({
      nextHolderId: "coord-secondary",
      tier: "secondary",
      expectedCurrentEpoch: 1,
    });

    assert.throws(
      () =>
        reconcileBeforeResume({
          controlPlane,
          expectedEpoch: 1,
          liveSpecContent: specText,
          liveBaseSha: SHA_BASE_2,
          liveTickets: baseline.tickets,
        }),
      StaleLeaseEpochError,
    );
    assert.throws(
      () =>
        resumeAfterReconcile({
          controlPlane,
          expectedEpoch: 1,
        }),
      StaleLeaseEpochError,
    );
  });
});

function makeParallelTicket(
  ticketId: string,
  overrides: Partial<SchedulerTicketNode> = {},
): SchedulerTicketNode {
  return {
    ticketId,
    title: `Ticket ${ticketId}`,
    labels: ["linear-mode:ticket", "ready-for-agent"],
    blockedBy: [],
    acceptanceCriteriaIds: ["ac-1"],
    status: "pending",
    ...overrides,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function allocateTmpWt(input: { readonly ticketId: string }) {
  return {
    worktreePath: `/tmp/wt/${input.ticketId}`,
    branchName: `ticket/${input.ticketId}`,
  };
}

function makeReadyPhase1(
  ctx: TicketExecutionContext,
  prNumber: number,
  headSha = SHA_HEAD_1,
): TicketPhase1Outcome {
  return {
    status: "ready_to_land",
    prNumber,
    targetBranch: ctx.targetBranch,
    headBranch: ctx.worktree.branchName,
    headSha,
    reviewSummary: "All seats PASS",
    verificationSummary: "Clean checkout PASS",
  };
}

function makePassingAcceptance(
  integratedBaseSha: string,
  ids: readonly string[] = ["ac-1"],
) {
  return {
    integratedBaseSha,
    passed: true,
    command: "node --test tests/*.test.ts",
    criteriaEvidence: ids.map((criterionId) => ({
      criterionId,
      passed: true,
      evidenceRef: `evidence/${criterionId}.log`,
      summary: `${criterionId} verified`,
    })),
    verifiedAt: "2026-12-04T15:10:00Z",
  };
}

describe("Configurable parallel frontier & serialized verification lock", () => {
  it("enforces zero overlapping Verifier critical sections when serializeVerification is enabled and allows overlap when disabled", async () => {
    const serialized = createSerializedVerificationLock({ enabled: true });
    assert.equal(serialized.enabled, true);
    assert.equal(serialized.getMetrics().maxObservedConcurrency, 0);
    const timeline: string[] = [];
    let active = 0;
    let peak = 0;

    const runCheck = async (ticketId: string, shouldFail = false) => {
      try {
        await serialized.runExclusive(ticketId, async () => {
          active += 1;
          peak = Math.max(peak, active);
          timeline.push(`start:${ticketId}`);
          await delay(15);
          timeline.push(`end:${ticketId}`);
          active -= 1;
          if (shouldFail) {
            throw new Error("simulated verifier crash");
          }
        });
      } catch {
        // Expected on T-2 to prove lock releases cleanly on throw
      }
    };

    await Promise.all([
      runCheck("T-1"),
      runCheck("T-2", true),
      runCheck("T-3"),
    ]);

    assert.equal(peak, 1);
    assert.deepEqual(timeline, [
      "start:T-1",
      "end:T-1",
      "start:T-2",
      "end:T-2",
      "start:T-3",
      "end:T-3",
    ]);
    assert.deepEqual(serialized.getMetrics(), {
      activeCount: 0,
      maxObservedConcurrency: 1,
      totalAcquisitions: 3,
      serializedWaitCount: 2,
    });

    const unlocked = createSerializedVerificationLock({ enabled: false });
    await Promise.all(
      ["U-1", "U-2"].map((id) =>
        unlocked.runExclusive(id, async () => {
          await delay(20);
        }),
      ),
    );
    assert.equal(unlocked.getMetrics().maxObservedConcurrency, 2);
    assert.equal(unlocked.getMetrics().serializedWaitCount, 0);
  });

  it("batches conflict-free tickets across touchedAreas, wildcard *, conflictWith, and conflictGroup while running maxParallelTickets=3 concurrently with serialized Verifier and sequential baseSha chaining", async () => {
    const tickets: SchedulerTicketNode[] = [
      makeParallelTicket("T-1", { touchedAreas: ["./src/auth/"], conflictGroup: "security" }),
      makeParallelTicket("T-2", { touchedAreas: ["src/auth/tokens.ts"] }),
      makeParallelTicket("T-3", { touchedAreas: ["src/billing"], conflictGroup: "security" }),
      makeParallelTicket("T-4", { touchedAreas: ["src/billing/invoice.ts"], conflictWith: ["T-1"] }),
      makeParallelTicket("T-5", { touchedAreas: ["src/ui"] }),
      makeParallelTicket("T-6", { touchedAreas: ["src/docs"] }),
      makeParallelTicket("T-7", { touchedAreas: ["src/cli"] }),
      makeParallelTicket("T-8", { touchedAreas: ["src/ui/button.ts"], blockedBy: ["T-5"] }),
    ];

    let activeImplementers = 0;
    let peakImplementers = 0;
    let activeMerges = 0;
    let peakMerges = 0;
    let nextPr = 200;
    let landedSeq = 0;

    const result = await runSpecOrchestrator({
      runId: "run-parallel-3",
      snapshot: {
        ...makeFrozenSnapshot("per_ticket_pr", "spec-parallel-3"),
        maxParallelTickets: 3,
        serializeVerification: true,
      },
      specTitle: "Parallel 3 Conflict-Free Spec",
      acceptanceCriteria: [{ id: "ac-1", description: "Parallel slices" }],
      tickets,
      allocateWorktree: allocateTmpWt,
      executeTicket: async (ticket, ctx) => {
        activeImplementers += 1;
        peakImplementers = Math.max(peakImplementers, activeImplementers);
        await delay(25);
        activeImplementers -= 1;

        await ctx.verificationLock.runExclusive(ticket.ticketId, async () => {
          await delay(8);
        });
        const prNumber = ++nextPr;
        return makeReadyPhase1(ctx, prNumber, `${String(prNumber).padStart(40, "a")}`);
      },
      landTicket: async (input) => {
        activeMerges += 1;
        peakMerges = Math.max(peakMerges, activeMerges);
        await delay(8);
        activeMerges -= 1;
        landedSeq += 1;
        assert.equal(input.expectedBaseSha.length, 40);
        return {
          status: "merged",
          prNumber: input.prNumber,
          landedSha: `${String(landedSeq).padStart(40, "c")}`,
        };
      },
      runCrossTicketAcceptance: (input) => makePassingAcceptance(input.integratedBaseSha),
    });

    assert.equal(result.specClosed, true);
    assert.equal(result.maxParallelTickets, 3);
    assert.equal(result.serializeVerification, true);
    assert.deepEqual(result.batches[0]?.ticketIds, ["T-1", "T-5", "T-6"]);
    assert.deepEqual(result.batches[0]?.worktreePaths, [
      "/tmp/wt/T-1",
      "/tmp/wt/T-5",
      "/tmp/wt/T-6",
    ]);
    assert.deepEqual(result.batches[0]?.deferredByConflict, [
      { ticketId: "T-2", conflictsWithTicketIds: ["T-1"] },
      { ticketId: "T-3", conflictsWithTicketIds: ["T-1"] },
      { ticketId: "T-4", conflictsWithTicketIds: ["T-1"] },
    ]);
    assert.deepEqual(result.batches[1]?.ticketIds, ["T-2", "T-3", "T-7"]);
    assert.ok(peakImplementers >= 2);
    assert.equal(result.maxObservedWorktreeConcurrency, 3);
    assert.equal(result.verificationMetrics.maxObservedConcurrency, 1);
    assert.equal(peakMerges, 1);

    assert.equal(result.mergeOrder.length, 8);
    assert.equal(result.mergeOrder[0]?.baseShaBefore, SHA_BASE_1);
    for (let i = 1; i < result.mergeOrder.length; i += 1) {
      assert.equal(
        result.mergeOrder[i]?.baseShaBefore,
        result.mergeOrder[i - 1]?.landedSha,
      );
    }
    assert.equal(result.integratedBaseSha, result.mergeOrder[7]?.landedSha);

    // Wildcard *, reverse prefix, blank area, and reverse conflictWith checks via runSpecOrchestrator
    const wildRes = await runSpecOrchestrator({
      runId: "run-parallel-wild",
      snapshot: {
        ...makeFrozenSnapshot("per_ticket_pr", "spec-wild"),
        maxParallelTickets: 5,
      },
      specTitle: "Wildcard Conflict Isolation",
      acceptanceCriteria: [{ id: "ac-1", description: "One" }],
      tickets: [
        makeParallelTicket("RW-1", { touchedAreas: ["src/a/deep.ts"] }),
        makeParallelTicket("RW-2", { touchedAreas: ["src/a"] }),
        makeParallelTicket("RW-3", { touchedAreas: ["*"] }),
        makeParallelTicket("RW-4", { touchedAreas: ["  "] }),
        makeParallelTicket("RW-5", { touchedAreas: ["src/other"], conflictWith: ["RW-6"] }),
        makeParallelTicket("RW-6", { touchedAreas: ["src/else"] }),
      ],
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 250),
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        landedSha: SHA_LANDED_1,
      }),
    });
    assert.deepEqual(wildRes.batches[0]?.ticketIds, ["RW-1", "RW-4", "RW-5"]);
    assert.deepEqual(
      wildRes.batches[0]?.deferredByConflict.map((d) => d.ticketId),
      ["RW-2", "RW-3", "RW-6"],
    );
  });

  it("rejects duplicate worktreePath, handles base_drifted_requeue + mid-batch pause blocking Phase 2 merges, and routes requeue exhaustion and rejections to Human Queue + Audit Digest", async () => {
    const { controlPlane } = createTempControlPlane("run-parallel-pause");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    // Reject duplicate worktree paths within a parallel batch
    await assert.rejects(
      runSpecOrchestrator({
        runId: "run-dup-wt",
        snapshot: {
          ...makeFrozenSnapshot("per_ticket_pr", "spec-dup"),
          maxParallelTickets: 2,
        },
        specTitle: "Duplicate Worktree",
        acceptanceCriteria: [{ id: "ac-1", description: "One" }],
        tickets: [
          makeParallelTicket("D-1", { touchedAreas: ["src/a"] }),
          makeParallelTicket("D-2", { touchedAreas: ["src/b"] }),
        ],
        allocateWorktree: () => ({
          worktreePath: "/tmp/shared-wt",
          branchName: "ticket/shared",
        }),
        executeTicket: () => ({
          status: "routed_human",
          reason: "unreachable",
          recoveryEntryPoint: "n/a",
        }),
        landTicket: () => ({ status: "rejected", reason: "unreachable" }),
      }),
      SchedulerValidationError,
    );

    // Mid-batch pause: P-1 requeues once, P-2 merges and triggers human pause, P-3 closes investigation, P-4 ready_to_land is skipped before landTicket!
    let p1Requeued = false;
    const mergedIds: string[] = [];
    const baseline: PauseBaselineSnapshot = {
      specId: "spec-1",
      specSnapshotHash: computeSpecSnapshotHash("# Spec"),
      baseBranch: "main",
      baseSha: SHA_BASE_1,
      tickets: [],
    };

    const pausedBatch = await runSpecOrchestrator({
      runId: "run-parallel-pause",
      snapshot: {
        ...makeFrozenSnapshot("per_ticket_pr", "spec-1"),
        maxParallelTickets: 4,
      },
      specTitle: "Mid-Batch Pause",
      acceptanceCriteria: [{ id: "ac-1", description: "One" }],
      controlPlane,
      expectedEpoch: 1,
      maxRequeuePerTicket: 1,
      tickets: [
        makeParallelTicket("P-1", { touchedAreas: ["src/1"] }),
        makeParallelTicket("P-2", { touchedAreas: ["src/2"] }),
        makeParallelTicket("P-3", { touchedAreas: ["src/3"] }),
        makeParallelTicket("P-4", { touchedAreas: ["src/4"] }),
      ],
      allocateWorktree: allocateTmpWt,
      executeTicket: async (ticket, ctx) => {
        if (ticket.ticketId === "P-3") {
          return {
            status: "closed_investigation",
            verifiedArtifactIds: ["art-1"],
            verifierApproved: true,
            verificationSummary: "Verified notes",
          };
        }
        return makeReadyPhase1(ctx, 300 + Number(ticket.ticketId.slice(2)));
      },
      landTicket: async (input) => {
        if (input.ticket.ticketId === "P-1" && !p1Requeued) {
          p1Requeued = true;
          return { status: "base_drifted_requeue", reason: "base advanced; rebase required" };
        }
        if (input.ticket.ticketId === "P-2") {
          mergedIds.push("P-2");
          await requestHumanPause({
            controlPlane,
            expectedEpoch: 1,
            initiator: "human",
            message: "Pause now before P-4 lands",
            baseline,
          });
          return { status: "merged", prNumber: input.prNumber, landedSha: SHA_LANDED_1 };
        }
        mergedIds.push(input.ticket.ticketId);
        return { status: "merged", prNumber: input.prNumber, landedSha: SHA_BASE_2 };
      },
    });

    assert.equal(pausedBatch.pausedDuringRun, true);
    assert.equal(pausedBatch.externalSideEffectsHalted, true);
    assert.equal(pausedBatch.specClosed, false);
    assert.equal(pausedBatch.auditDigest.automatableFrontierExhausted, false);
    assert.deepEqual(mergedIds, ["P-2"]);
    assert.equal(pausedBatch.tickets.find((t) => t.ticketId === "P-1")?.status, "pending");
    assert.equal(pausedBatch.tickets.find((t) => t.ticketId === "P-2")?.status, "completed");
    assert.equal(pausedBatch.tickets.find((t) => t.ticketId === "P-3")?.status, "completed");
    assert.equal(pausedBatch.tickets.find((t) => t.ticketId === "P-4")?.status, "pending");

    // Pre-paused checkpoint dispatches 0 tickets
    const alreadyPaused = await runSpecOrchestrator({
      runId: "run-parallel-pause",
      snapshot: makeFrozenSnapshot("per_ticket_pr", "spec-1"),
      specTitle: "Already Paused",
      acceptanceCriteria: [{ id: "ac-1", description: "One" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("Z-1")],
      allocateWorktree: () => {
        throw new Error("should not allocate when paused");
      },
      executeTicket: () => {
        throw new Error("should not execute when paused");
      },
      landTicket: () => {
        throw new Error("should not merge when paused");
      },
    });
    assert.equal(alreadyPaused.pausedDuringRun, true);
    assert.equal(alreadyPaused.batches.length, 0);
    assert.equal(alreadyPaused.maxObservedWorktreeConcurrency, 0);

    // Parallel routed_human, ticket breaker, Phase-2 rejection, and run breaker halt
    const breakers = await runSpecOrchestrator({
      runId: "run-parallel-breakers",
      snapshot: {
        ...makeFrozenSnapshot("per_ticket_pr", "spec-brk"),
        maxParallelTickets: 5,
      },
      specTitle: "Parallel Breakers",
      acceptanceCriteria: [{ id: "ac-1", description: "One" }],
      maxRequeuePerTicket: 1,
      tickets: [
        makeParallelTicket("B-1", { touchedAreas: ["src/1"] }),
        makeParallelTicket("B-2", { touchedAreas: ["src/2"] }),
        makeParallelTicket("B-3", { touchedAreas: ["src/3"] }),
        makeParallelTicket("B-4", { touchedAreas: ["src/4"] }),
        makeParallelTicket("B-5", { touchedAreas: ["src/5"] }),
      ],
      allocateWorktree: allocateTmpWt,
      executeTicket: (ticket, ctx) => {
        if (ticket.ticketId === "B-1") {
          return {
            status: "routed_human",
            reason: "Needs human approval",
            recoveryEntryPoint: "Review PR #401",
            prNumber: 401,
          };
        }
        if (ticket.ticketId === "B-2") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: "cb-t-2",
              scope: "ticket",
              code: "max_fix_rounds",
              reason: "Fix cap exceeded",
              triggeredAt: "2026-12-04T15:00:00Z",
              ticketId: "B-2",
            },
            recoveryEntryPoint: "Inspect PR #402",
            prNumber: 402,
          };
        }
        return makeReadyPhase1(ctx, Number(ticket.ticketId.slice(2)) + 400);
      },
      landTicket: (input) => {
        if (input.ticket.ticketId === "B-3") {
          return { status: "base_drifted_requeue", reason: "persistent drift" };
        }
        if (input.ticket.ticketId === "B-4") {
          return { status: "rejected", reason: "ci failed on merge" };
        }
        return {
          status: "rejected",
          reason: "credential breach",
          breaker: {
            id: "cb-run-5",
            scope: "run",
            code: "credential_breach",
            reason: "Global token compromised",
            triggeredAt: "2026-12-04T15:01:00Z",
          },
        };
      },
    });
    assert.equal(breakers.specStatus, "open_halted");
    assert.equal(breakers.breakerState.runHalted, true);
    assert.equal(breakers.externalSideEffectsHalted, true);
    assert.equal(breakers.tickets.find((t) => t.ticketId === "B-1")?.status, "human_queue");
    assert.equal(breakers.tickets.find((t) => t.ticketId === "B-1")?.prNumber, 401);
    assert.equal(breakers.tickets.find((t) => t.ticketId === "B-2")?.status, "circuit_breaker");
    assert.equal(breakers.tickets.find((t) => t.ticketId === "B-2")?.prNumber, 402);
    assert.equal(breakers.tickets.find((t) => t.ticketId === "B-4")?.status, "human_queue");

    // Requeue exhaustion -> human_queue + AuditDigest
    const exhausted = await runSpecOrchestrator({
      runId: "run-requeue-exhaust",
      snapshot: makeFrozenSnapshot("per_ticket_pr", "spec-exhaust"),
      specTitle: "Requeue Exhaustion",
      acceptanceCriteria: [{ id: "ac-1", description: "One" }],
      maxRequeuePerTicket: 1,
      tickets: [makeParallelTicket("E-1")],
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 501),
      landTicket: () => ({ status: "base_drifted_requeue", reason: "always drifts" }),
    });
    assert.equal(exhausted.batches.length, 2);
    assert.equal(exhausted.tickets[0]?.status, "human_queue");
    assert.equal(exhausted.tickets[0]?.prNumber, 501);
    assert.ok(exhausted.tickets[0]?.humanReason?.includes("Exceeded max"));
    assert.equal(exhausted.auditDigest.humanQueue[0]?.itemId, "E-1");
  });

  it("retries once on healthy Secondary Tier fallback for cli_capability and bounds repeated/unfallbackable breakers in parallel mode", async () => {
    const observedTiers: string[] = [];
    const dispatchCounts = new Map<string, number>();
    const result = await runSpecOrchestrator({
      runId: "run-parallel-cli-cap-fallback",
      snapshot: {
        ...makeFrozenSnapshot("per_ticket_pr", "spec-fb"),
        maxParallelTickets: 2,
      },
      specTitle: "Parallel CLI Capability Fallback",
      acceptanceCriteria: [{ id: "ac-1", description: "Fallback" }],
      roleRoutings: [
        { role: "Implementer", primaryCli: "codex", secondaryCli: "claude" },
        { role: "Verifier", primaryCli: "grok" },
      ],
      tickets: [
        makeParallelTicket("FB-OK", { touchedAreas: ["src/fb-ok"], requiredRoles: ["Implementer"] }),
        makeParallelTicket("FB-REPEAT", { touchedAreas: ["src/fb-repeat"], requiredRoles: ["Implementer"] }),
        makeParallelTicket("FB-BLOCKED", { touchedAreas: ["src/fb-blocked"], requiredRoles: ["Verifier"] }),
      ],
      allocateWorktree: allocateTmpWt,
      executeTicket: (ticket, ctx) => {
        const count = (dispatchCounts.get(ticket.ticketId) ?? 0) + 1;
        dispatchCounts.set(ticket.ticketId, count);
        observedTiers.push(
          `${ticket.ticketId}#${count}:impl=${ctx.activeTiers.Implementer ?? "none"}:ver=${ctx.activeTiers.Verifier ?? "none"}`,
        );
        if (count > 3) {
          throw new Error(`INFINITE_LOOP for ${ticket.ticketId}`);
        }
        if (ticket.ticketId === "FB-OK" && ctx.activeTiers.Implementer !== "secondary") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: "cb-codex-primary",
              scope: "cli_capability",
              code: "cli_quota_exhausted",
              cli: "codex",
              tier: "primary",
              role: "Implementer",
              reason: "codex primary exhausted",
              triggeredAt: "2026-12-04T16:00:00Z",
              ticketId: "FB-OK",
            },
            recoveryEntryPoint: "Fallback to claude secondary",
          };
        }
        if (ticket.ticketId === "FB-REPEAT") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: `cb-repeat-${count}`,
              scope: "cli_capability",
              code: "cli_quota_exhausted",
              cli: "codex",
              tier: "primary",
              role: "Implementer",
              reason: "repeated capability failure even after fallback",
              triggeredAt: "2026-12-04T16:01:00Z",
              ticketId: "FB-REPEAT",
            },
            recoveryEntryPoint: "Inspect Implementer CLIs",
            prNumber: 619,
          };
        }
        if (ticket.ticketId === "FB-BLOCKED") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: "cb-grok-none",
              scope: "cli_capability",
              code: "cli_binary_broken",
              cli: "grok",
              tier: "primary",
              role: "Verifier",
              reason: "grok broken with no secondary",
              triggeredAt: "2026-12-04T16:02:00Z",
              ticketId: "FB-BLOCKED",
            },
            recoveryEntryPoint: "Configure secondary Verifier",
          };
        }
        return makeReadyPhase1(ctx, 620);
      },
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        landedSha: SHA_LANDED_1,
      }),
    });

    assert.equal(dispatchCounts.get("FB-OK"), 2);
    assert.equal(dispatchCounts.get("FB-REPEAT"), 2);
    assert.equal(dispatchCounts.get("FB-BLOCKED"), 1);
    assert.ok(observedTiers.includes("FB-OK#1:impl=primary:ver=primary"));
    assert.ok(observedTiers.includes("FB-OK#2:impl=secondary:ver=primary"));
    assert.equal(result.tickets.find((t) => t.ticketId === "FB-OK")?.status, "completed");
    assert.equal(result.tickets.find((t) => t.ticketId === "FB-REPEAT")?.status, "circuit_breaker");
    assert.equal(result.tickets.find((t) => t.ticketId === "FB-REPEAT")?.prNumber, 619);
    assert.equal(result.tickets.find((t) => t.ticketId === "FB-BLOCKED")?.status, "circuit_breaker");
    assert.equal(
      result.auditDigest.humanQueue.find((h) => h.itemId === "FB-REPEAT")?.category,
      "cli_capability_blocked",
    );
  });
});

function makeFrozenSnapshot(
  integrationBranchMode: IntegrationBranchMode,
  specId = "spec-1",
): FrozenRunSnapshot {
  return {
    schemaVersion: 1,
    snapshotHash: "9999999999999999999999999999999999999999999999999999999999999999",
    frozenAt: "2026-12-04T15:00:00Z",
    repoId: "x9ggg/linear-mode",
    baseBranch: "main",
    baseSha: SHA_BASE_1,
    specId,
    specSnapshotHash: computeSpecSnapshotHash("# Spec #1\nAll-or-nothing.\n"),
    executionMode: "full_auto",
    integrationBranchMode,
    degraded: false,
    degradedReasons: [],
    authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
    effectiveRedLine: defaultRedLinePolicy(),
    confirmedRedLineRelaxations: [],
    budgets: {
      runWallClockMs: 3600_000,
      ticketWallClockMs: 600_000,
      maxSubagentSpawns: 20,
      maxFixRounds: 3,
    },
    skillSnapshot: [],
    modelSnapshot: [],
    blockedCapabilities: [],
  };
}

function recordPassingFinalRound(
  controlPlane: RunControlPlane,
  runId: string,
  ticketId: string,
  headSha: string,
): void {
  const opened = startOrResumeReviewRound({
    controlPlane,
    expectedEpoch: 1,
    runId,
    ticketId,
    headSha,
    requiredSeats: [
      { seatId: "rev-1", role: "Reviewer" },
      { seatId: "ver-1", role: "Verifier" },
    ],
    policyVersion: "v1",
  });
  assertCondition(opened.ok);
  const recorded = recordRoundVerdictsAndFinalize({
    controlPlane,
    expectedEpoch: 1,
    ticketId,
    round: 1,
    verdicts: [
      {
        runId,
        ticketId,
        round: 1,
        headSha,
        seatId: "rev-1",
        role: "Reviewer",
        verdict: "PASS",
        summary: "Integrated diff reviewed cleanly",
        defects: [],
      },
      {
        runId,
        ticketId,
        round: 1,
        headSha,
        seatId: "ver-1",
        role: "Verifier",
        verdict: "PASS",
        summary: "Cross-ticket acceptance suite passed on clean checkout",
        defects: [],
        evidence: {
          checkoutSha: headSha,
          cleanCheckout: true,
          commands: [
            {
              command: "node --test tests/*.test.ts",
              exitCode: 0,
              artifactRefs: ["evidence/integration-accept.log"],
            },
          ],
        },
      },
    ],
  });
  assertCondition(recorded.ok);
  assert.equal(recorded.roundStatus, "passed");
}

function makeIntegrationHooks(
  controlPlane: RunControlPlane,
  runId: string,
  specId: string,
  opts: {
    readonly integrationBranchName?: string;
    readonly prNumber?: number;
    readonly integrationHeadSha?: string;
    readonly mainLandedSha?: string;
    readonly circuitBreakers?: FinalIntegrationPrPreparation["circuitBreakers"];
    readonly mergeState?: "MERGED" | "QUEUED" | "DEQUEUED";
    readonly maxPolls?: number;
    readonly onPrepare?: () => void;
    readonly remoteOverride?: SpecIntegrationBranchHooks["remote"];
  } = {},
): SpecIntegrationBranchHooks {
  const {
    integrationBranchName,
    prNumber = 900,
    integrationHeadSha = SHA_LANDED_1,
    mainLandedSha = "33333333333333333333333333333333333333cc",
    circuitBreakers,
    mergeState = "MERGED",
    maxPolls,
    onPrepare,
    remoteOverride,
  } = opts;
  const branch = integrationBranchName ?? `integration/${specId}`;
  let merged = false;
  return {
    ...(integrationBranchName !== undefined ? { integrationBranchName } : {}),
    ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
      branchName: integrationBranch,
      headSha: baseSha,
    }),
    prepareFinalIntegrationPr: ({ integrationHeadSha: headSha }) => {
      onPrepare?.();
      recordPassingFinalRound(
        controlPlane,
        runId,
        `spec-integration:${specId}`,
        headSha,
      );
      return {
        prNumber,
        round: 1,
        expectedDefaultBranchSha: SHA_BASE_1,
        ci: { mode: "required_checks", requiredChecks: ["ci"] },
        redLine: { policy: defaultRedLinePolicy(), changeset: [] },
        ...(circuitBreakers !== undefined ? { circuitBreakers } : {}),
      };
    },
    ...(maxPolls !== undefined ? { reconcileOptions: { maxPolls } } : {}),
    remote: remoteOverride ?? {
      getPullRequest: (num) => ({
        prNumber: num,
        headBranch: branch,
        headSha: integrationHeadSha,
        baseBranch: "main",
        baseRefOid: SHA_BASE_1,
        state: "OPEN",
        mergeable: true,
        checks: [{ name: "ci", conclusion: "success", trustedSource: true }],
      }),
      mergePullRequest: (cmd) => {
        assert.equal(cmd.method, "squash");
        assert.equal(cmd.matchHeadCommit, integrationHeadSha);
        if (mergeState === "MERGED") {
          merged = true;
          return { ok: true, state: "MERGED", mergeCommitSha: mainLandedSha };
        }
        return { ok: true, state: "QUEUED" };
      },
      getMergeStatus: (num) => {
        if (mergeState === "DEQUEUED") {
          return {
            prNumber: num,
            state: "DEQUEUED",
            baseBranch: "main",
            headSha: integrationHeadSha,
            dequeueReason: "Merge queue check failed on base tip",
          };
        }
        return {
          prNumber: num,
          state: merged ? "MERGED" : "QUEUED",
          baseBranch: "main",
          headSha: integrationHeadSha,
          ...(merged ? { mergeCommitSha: mainLandedSha } : {}),
        };
      },
    },
  };
}

describe("ADR-0002 orthogonal Spec integration branch mode", () => {
  it("activates ONLY when FrozenRunSnapshot authorizes spec_integration_branch, validates integrationBranch hooks/names, and ignores hooks under per_ticket_pr", async () => {
    const { controlPlane } = createTempControlPlane("run-int-val");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    // Missing integrationBranch hooks when snapshot authorizes spec_integration_branch -> SchedulerValidationError
    await assert.rejects(
      () =>
        runSpecOrchestrator({
          runId: "run-int-val",
          snapshot: makeFrozenSnapshot("spec_integration_branch", "Spec #42"),
          specTitle: "Missing Hooks",
          acceptanceCriteria: [{ id: "ac-1", description: "One" }],
          controlPlane,
          expectedEpoch: 1,
          tickets: [],
          allocateWorktree: allocateTmpWt,
          executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 1),
          landTicket: (input) => ({
            status: "merged",
            prNumber: input.prNumber,
            landedSha: SHA_LANDED_1,
          }),
        }),
      SchedulerValidationError,
    );

    const hooks = makeIntegrationHooks(controlPlane, "run-int-val", "Spec #42");
    for (const badName of ["main", "   "]) {
      await assert.rejects(
        () =>
          runSpecOrchestrator({
            runId: "run-int-val",
            snapshot: makeFrozenSnapshot("spec_integration_branch", "Spec #42"),
            specTitle: "Bad Branch Name",
            acceptanceCriteria: [{ id: "ac-1", description: "One" }],
            controlPlane,
            expectedEpoch: 1,
            tickets: [],
            integrationBranch: { ...hooks, integrationBranchName: badName },
            allocateWorktree: allocateTmpWt,
            executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 1),
            landTicket: (input) => ({
              status: "merged",
              prNumber: input.prNumber,
              landedSha: SHA_LANDED_1,
            }),
          }),
        SchedulerValidationError,
      );
    }

    // per_ticket_pr snapshot with integrationBranch hooks MUST NOT activate integration branch mode
    let ensureBranchCalls = 0;
    const perTicketRes = await runSpecOrchestrator({
      runId: "run-int-val",
      snapshot: makeFrozenSnapshot("per_ticket_pr", "spec-per"),
      specTitle: "Snapshot Authority",
      acceptanceCriteria: [{ id: "ac-1", description: "One" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("S-1")],
      integrationBranch: {
        ...hooks,
        ensureIntegrationBranch: () => {
          ensureBranchCalls += 1;
          throw new Error("Should not create integration branch under per_ticket_pr");
        },
      },
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 10),
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        landedSha: SHA_LANDED_1,
      }),
      runCrossTicketAcceptance: (input) => makePassingAcceptance(input.integratedBaseSha),
    });
    assert.equal(ensureBranchCalls, 0);
    assert.equal(perTicketRes.integrationBranchMode, "per_ticket_pr");
    assert.equal(perTicketRes.integrationBranch, undefined);
    assert.equal(perTicketRes.mainBranchMerged, true);

    // Slugified default & symbol-only specId fallback ("integration/spec")
    const symbolHooks = makeIntegrationHooks(controlPlane, "run-int-val", "###", {
      integrationHeadSha: SHA_BASE_1,
    });
    const symbolRes = await runSpecOrchestrator({
      runId: "run-int-val",
      snapshot: makeFrozenSnapshot("spec_integration_branch", "###"),
      specTitle: "Symbol Spec",
      acceptanceCriteria: [{ id: "ac-1", description: "One" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("SYM-1")],
      integrationBranch: {
        ...symbolHooks,
        remote: {
          ...symbolHooks.remote,
          getPullRequest: (num) => ({
            prNumber: num,
            headBranch: "integration/spec",
            headSha: SHA_BASE_1,
            baseBranch: "main",
            baseRefOid: SHA_BASE_1,
            state: "OPEN",
            mergeable: true,
            checks: [{ name: "ci", conclusion: "success", trustedSource: true }],
          }),
        },
      },
      allocateWorktree: allocateTmpWt,
      executeTicket: () => ({
        status: "closed_investigation",
        verifiedArtifactIds: ["inv-1"],
        verifierApproved: true,
        verificationSummary: "Verified",
      }),
      landTicket: () => {
        throw new Error("Should not land investigation");
      },
      runCrossTicketAcceptance: (input) => makePassingAcceptance(input.integratedBaseSha),
    });
    assert.equal(symbolRes.integrationBranch, "integration/spec");
    assert.equal(symbolRes.mainBranchMerged, true);
  });

  it("runs maxParallelTickets=1 in spec_integration_branch, closes Spec with mainLandedSha, and records final PR in AuditDigest.mergedPrs", async () => {
    const { controlPlane } = createTempControlPlane("run-int-branch-ok");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    const snapshot = makeFrozenSnapshot("spec_integration_branch", "spec-1");
    const shaAfterT1 = "11111111111111111111111111111111111111aa";
    const shaAfterT2 = "22222222222222222222222222222222222222bb";
    const mainLandedSha = "33333333333333333333333333333333333333cc";
    const observedChildTargets: string[] = [];
    let closedWithSha: string | undefined;

    const result = await runSpecOrchestrator({
      runId: "run-int-branch-ok",
      snapshot,
      specTitle: "Serial Integration Branch",
      acceptanceCriteria: [
        { id: "ac-1", description: "Schema & API work together" },
        { id: "ac-2", description: "CLI uses new schema" },
      ],
      controlPlane,
      expectedEpoch: 1,
      tickets: [
        makeParallelTicket("C-1", { acceptanceCriteriaIds: ["ac-1"] }),
        makeParallelTicket("C-2", { blockedBy: ["C-1"], acceptanceCriteriaIds: ["ac-2"] }),
        makeParallelTicket("C-3", { blockedBy: ["C-1"], acceptanceCriteriaIds: ["ac-2"] }),
      ],
      integrationBranch: makeIntegrationHooks(controlPlane, "run-int-branch-ok", "spec-1", {
        prNumber: 900,
        integrationHeadSha: shaAfterT2,
        mainLandedSha,
      }),
      allocateWorktree: allocateTmpWt,
      executeTicket: (ticket, ctx) => {
        observedChildTargets.push(`${ticket.ticketId}->${ctx.targetBranch}`);
        if (ticket.ticketId === "C-3") {
          return {
            status: "closed_investigation",
            verifiedArtifactIds: ["inv-1"],
            verifierApproved: true,
            verificationSummary: "Investigation verified",
          };
        }
        return makeReadyPhase1(ctx, ticket.ticketId === "C-1" ? 701 : 702);
      },
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        targetBranch: input.targetBranch,
        landedSha: input.ticket.ticketId === "C-1" ? shaAfterT1 : shaAfterT2,
      }),
      runCrossTicketAcceptance: (input) => {
        assert.equal(input.integrationBranch, "integration/spec-1");
        assert.equal(input.integratedBaseSha, shaAfterT2);
        return makePassingAcceptance(input.integratedBaseSha, ["ac-1", "ac-2"]);
      },
      closeSpecIssue: (payload) => {
        closedWithSha = payload.integratedBaseSha;
      },
    });

    assert.equal(result.integrationBranchMode, "spec_integration_branch");
    assert.equal(result.integrationBranch, "integration/spec-1");
    assert.equal(result.mainBranchMerged, true);
    assert.equal(result.specClosed, true);
    assert.equal(result.specStatus, "closed_accepted");
    assert.equal(result.finalPrNumber, 900);
    assert.equal(result.integratedBaseSha, shaAfterT2);
    assert.equal(result.mainLandedSha, mainLandedSha);
    assert.equal(closedWithSha, mainLandedSha);
    assert.equal(result.mergeOrder.length, 2);
    assert.deepEqual(observedChildTargets, [
      "C-1->integration/spec-1",
      "C-2->integration/spec-1",
      "C-3->integration/spec-1",
    ]);
    assert.deepEqual(
      result.auditDigest.mergedPrs.map((pr) => ({ prNumber: pr.prNumber, landedSha: pr.landedSha })),
      [{ prNumber: 900, landedSha: mainLandedSha }],
    );
    assert.equal(
      result.auditDigest.verdictSummaries.some(
        (v) => v.ticketId === "C-1" && v.status === "merged_to_integration",
      ),
      true,
    );
  });

  it("runs orthogonal maxParallelTickets=3 x spec_integration_branch with serializeVerification=true, base_drifted_requeue, Merge Gate landing, and AuditDigest notification", async () => {
    const { controlPlane } = createTempControlPlane("run-int-parallel-3");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
    const { transport, control } = createInMemoryTransport();

    const mainLandedSha = "77777777777777777777777777777777777777dd";
    let activeWorkers = 0;
    let peakWorkers = 0;
    let requeuedOnce = false;
    let landedSeq = 0;
    let finalIntegrationSha = SHA_BASE_1;

    const result = await runSpecOrchestrator({
      runId: "run-int-parallel-3",
      snapshot: {
        ...makeFrozenSnapshot("spec_integration_branch", "spec-ortho"),
        maxParallelTickets: 3,
        serializeVerification: true,
      },
      specTitle: "Orthogonal Parallel + Integration Branch",
      acceptanceCriteria: [{ id: "ac-1", description: "Orthogonal delivery" }],
      controlPlane,
      expectedEpoch: 1,
      notifier: transport,
      tickets: [
        makeParallelTicket("O-1", { touchedAreas: ["src/a"] }),
        makeParallelTicket("O-2", { touchedAreas: ["src/a/child.ts"] }),
        makeParallelTicket("O-3", { touchedAreas: ["src/b"] }),
        makeParallelTicket("O-4", { touchedAreas: ["src/c"] }),
        makeParallelTicket("O-5", { touchedAreas: ["src/d"], blockedBy: ["O-3"] }),
      ],
      integrationBranch: {
        ...makeIntegrationHooks(controlPlane, "run-int-parallel-3", "spec-ortho", {
          prNumber: 910,
          mainLandedSha,
        }),
        remote: {
          getPullRequest: (num) => ({
            prNumber: num,
            headBranch: "integration/spec-ortho",
            headSha: finalIntegrationSha,
            baseBranch: "main",
            baseRefOid: SHA_BASE_1,
            state: "OPEN",
            mergeable: true,
            checks: [{ name: "ci", conclusion: "success", trustedSource: true }],
          }),
          mergePullRequest: (cmd) => {
            assert.equal(cmd.matchHeadCommit, finalIntegrationSha);
            return { ok: true, state: "MERGED", mergeCommitSha: mainLandedSha };
          },
          getMergeStatus: (num) => ({
            prNumber: num,
            state: "MERGED",
            baseBranch: "main",
            headSha: finalIntegrationSha,
            mergeCommitSha: mainLandedSha,
          }),
        },
      },
      allocateWorktree: allocateTmpWt,
      executeTicket: async (ticket, ctx) => {
        assert.equal(ctx.targetBranch, "integration/spec-ortho");
        activeWorkers += 1;
        peakWorkers = Math.max(peakWorkers, activeWorkers);
        await delay(20);
        activeWorkers -= 1;
        await ctx.verificationLock.runExclusive(ticket.ticketId, async () => {
          await delay(8);
        });
        return makeReadyPhase1(ctx, 800 + Number(ticket.ticketId.slice(2)));
      },
      landTicket: (input) => {
        assert.equal(input.targetBranch, "integration/spec-ortho");
        if (input.ticket.ticketId === "O-3" && !requeuedOnce) {
          requeuedOnce = true;
          return { status: "base_drifted_requeue", reason: "integration tip advanced" };
        }
        landedSeq += 1;
        finalIntegrationSha = `${String(landedSeq).padStart(40, "e")}`;
        return {
          status: "merged",
          prNumber: input.prNumber,
          targetBranch: "integration/spec-ortho",
          landedSha: finalIntegrationSha,
        };
      },
      runCrossTicketAcceptance: (input) => {
        assert.equal(input.integratedBaseSha, finalIntegrationSha);
        return makePassingAcceptance(input.integratedBaseSha);
      },
    });

    assert.equal(result.maxParallelTickets, 3);
    assert.equal(result.serializeVerification, true);
    assert.equal(result.integrationBranchMode, "spec_integration_branch");
    assert.ok(peakWorkers >= 2);
    assert.equal(result.maxObservedWorktreeConcurrency, 3);
    assert.equal(result.verificationMetrics.maxObservedConcurrency, 1);
    assert.equal(result.mainBranchMerged, true);
    assert.equal(result.specClosed, true);
    assert.equal(result.mainLandedSha, mainLandedSha);
    assert.equal(result.mergeOrder.length, 5);
    assert.equal(result.notificationSent, true);
    assert.equal(control.getNotifications()[0]?.sound, "done");
  });

  it("blocks direct child landing on main, premature main merge on incomplete children/human items/failed acceptance, final Merge Gate rejections, and pauses in integration mode", async () => {
    const { controlPlane } = createTempControlPlane("run-int-branch-guards");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    const snapshot = makeFrozenSnapshot("spec_integration_branch", "spec-guard");
    const hooks = makeIntegrationHooks(controlPlane, "run-int-branch-guards", "spec-guard");

    // 1a. Phase 1 ready_to_land targeting main is blocked as direct_default_merge_forbidden
    const roguePhase1 = await runSpecOrchestrator({
      runId: "run-int-branch-guards",
      snapshot,
      specTitle: "Rogue Phase 1 Target",
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [
        makeParallelTicket("R-1"),
        makeParallelTicket("R-2", { blockedBy: ["R-1"] }),
      ],
      integrationBranch: hooks,
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => ({
        status: "ready_to_land",
        prNumber: 710,
        targetBranch: "main",
        headBranch: ctx.worktree.branchName,
        headSha: SHA_HEAD_1,
        reviewSummary: "PASS",
        verificationSummary: "PASS",
      }),
      landTicket: () => {
        throw new Error("Must not call landTicket on rogue main target");
      },
      runCrossTicketAcceptance: () => {
        throw new Error("Must not advance");
      },
    });
    assert.deepEqual(roguePhase1.directDefaultMergeBlocked, {
      ticketId: "R-1",
      attemptedTargetBranch: "main",
    });
    assert.equal(roguePhase1.externalSideEffectsHalted, true);
    assert.equal(roguePhase1.mainBranchMerged, false);
    assert.equal(roguePhase1.specClosed, false);
    assert.equal(roguePhase1.tickets.find((t) => t.ticketId === "R-1")?.status, "circuit_breaker");
    assert.equal(roguePhase1.tickets.find((t) => t.ticketId === "R-1")?.prNumber, 710);
    assert.equal(roguePhase1.auditDigest.humanQueue[0]?.itemId, "R-1");
    assert.equal(roguePhase1.auditDigest.humanQueue[0]?.blockingImpact, 1);

    // 1b. Phase 2 merged returning targetBranch: "main" is also blocked as direct_default_merge_forbidden
    const roguePhase2 = await runSpecOrchestrator({
      runId: "run-int-branch-guards",
      snapshot,
      specTitle: "Rogue Phase 2 Target",
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("R-3")],
      integrationBranch: hooks,
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 711),
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        targetBranch: "main",
        landedSha: SHA_LANDED_1,
      }),
    });
    assert.deepEqual(roguePhase2.directDefaultMergeBlocked, {
      ticketId: "R-3",
      attemptedTargetBranch: "main",
    });
    assert.equal(roguePhase2.mainBranchMerged, false);

    // 2. Incomplete child or requiredHumanItem blocks acceptance & final PR
    let finalPrPrepared = false;
    const incomplete = await runSpecOrchestrator({
      runId: "run-int-branch-guards",
      snapshot,
      specTitle: "Incomplete Children",
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("I-1"), makeParallelTicket("I-2")],
      requiredHumanItems: [
        {
          itemKey: "hq-1",
          title: "Manual DNS cutover",
          reason: "Inherent human action",
          completed: false,
          recoveryEntryPoint: "Complete DNS cutover",
        },
      ],
      integrationBranch: {
        ...hooks,
        prepareFinalIntegrationPr: () => {
          finalPrPrepared = true;
          throw new Error("main PR must not open");
        },
      },
      allocateWorktree: allocateTmpWt,
      executeTicket: (ticket, ctx) => {
        if (ticket.ticketId === "I-1") {
          return makeReadyPhase1(ctx, 711);
        }
        return {
          status: "routed_human",
          reason: "Needs human schema review",
          recoveryEntryPoint: "Approve PR #712",
          prNumber: 712,
        };
      },
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        targetBranch: input.targetBranch,
        landedSha: SHA_LANDED_1,
      }),
    });
    assert.equal(incomplete.mainBranchMerged, false);
    assert.equal(incomplete.specClosed, false);
    assert.equal(finalPrPrepared, false);
    assert.equal(incomplete.tickets.find((t) => t.ticketId === "I-2")?.prNumber, 712);

    // 3. Failed cross-ticket acceptance blocks final PR
    const failedAcceptance = await runSpecOrchestrator({
      runId: "run-int-branch-guards",
      snapshot,
      specTitle: "Failed Acceptance",
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("A-1")],
      integrationBranch: {
        ...hooks,
        prepareFinalIntegrationPr: () => {
          throw new Error("main PR must not open when acceptance failed");
        },
      },
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 713),
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        targetBranch: input.targetBranch,
        landedSha: SHA_LANDED_1,
      }),
      runCrossTicketAcceptance: (input) => ({
        integratedBaseSha: input.integratedBaseSha,
        passed: false,
        criteriaEvidence: [
          {
            criterionId: "ac-1",
            passed: false,
            evidenceRef: "evidence/fail.log",
            summary: "Failed",
          },
        ],
        verifiedAt: "2026-12-04T15:11:00Z",
      }),
    });
    assert.equal(failedAcceptance.mainBranchMerged, false);
    assert.equal(failedAcceptance.closeout.reason, "cross_ticket_acceptance_failed");

    // 4. Final Merge Gate rejections (circuit_breaker_active & red_line_blocked) -> Human Queue category circuit_breaker
    const gateBlocked = await runSpecOrchestrator({
      runId: "run-int-branch-guards",
      snapshot,
      specTitle: "Final Gate Blocked",
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("F-1")],
      integrationBranch: makeIntegrationHooks(controlPlane, "run-int-branch-guards", "spec-guard", {
        prNumber: 901,
        circuitBreakers: [
          { active: true, scope: "run", reason: "Emergency freeze before main merge" },
        ],
      }),
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 714),
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        targetBranch: input.targetBranch,
        landedSha: SHA_LANDED_1,
      }),
      runCrossTicketAcceptance: (input) => makePassingAcceptance(input.integratedBaseSha),
    });
    assert.equal(gateBlocked.mainBranchMerged, false);
    assert.equal(gateBlocked.specClosed, false);
    assert.equal(gateBlocked.specStatus, "open_awaiting_human");
    assertCondition(gateBlocked.finalLanding?.status === "rejected");
    assert.equal(gateBlocked.finalLanding.code, "circuit_breaker_active");
    const finalHqItem = gateBlocked.auditDigest.humanQueue.find(
      (h) => h.itemId === "spec-integration:spec-guard",
    );
    assertDefined(finalHqItem);
    assert.equal(finalHqItem.category, "circuit_breaker");

    // 4b. Red-line rejection on final PR & missing controlPlane rejection & mid-acceptance pause fence
    const redLineHooks = makeIntegrationHooks(controlPlane, "run-int-branch-guards", "spec-guard-rl", {
      prNumber: 903,
    });
    const redLineBlocked = await runSpecOrchestrator({
      runId: "run-int-branch-guards",
      snapshot: makeFrozenSnapshot("spec_integration_branch", "spec-guard-rl"),
      specTitle: "Final Red Line Blocked",
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("RL-1")],
      integrationBranch: {
        ...redLineHooks,
        prepareFinalIntegrationPr: (input) => ({
          ...redLineHooks.prepareFinalIntegrationPr(input),
          redLine: {
            policy: defaultRedLinePolicy(),
            changeset: [{ path: ".github/workflows/deploy.yml", status: "modified" }],
          },
        }),
      },
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 715),
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        targetBranch: input.targetBranch,
        landedSha: SHA_LANDED_1,
      }),
      runCrossTicketAcceptance: (input) => makePassingAcceptance(input.integratedBaseSha),
    });
    assertCondition(redLineBlocked.finalLanding?.status === "rejected");
    assert.equal(redLineBlocked.finalLanding.code, "red_line_blocked");
    assert.equal(
      redLineBlocked.auditDigest.humanQueue.find((h) => h.itemId === "spec-integration:spec-guard-rl")?.category,
      "circuit_breaker",
    );

    let noCpSideEffects = 0;
    await assert.rejects(
      () =>
        runSpecOrchestrator({
          runId: "run-int-no-cp",
          snapshot,
          specTitle: "Missing ControlPlane",
          acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
          tickets: [makeParallelTicket("NC-1")],
          integrationBranch: {
            ...hooks,
            ensureIntegrationBranch: () => {
              noCpSideEffects += 1;
              throw new Error("Must not create integration branch before upfront validation");
            },
          },
          allocateWorktree: () => {
            noCpSideEffects += 1;
            throw new Error("Must not allocate worktree before upfront validation");
          },
          executeTicket: () => {
            noCpSideEffects += 1;
            throw new Error("Must not execute ticket before upfront validation");
          },
          landTicket: () => {
            noCpSideEffects += 1;
            throw new Error("Must not land ticket before upfront validation");
          },
          runCrossTicketAcceptance: () => {
            noCpSideEffects += 1;
            throw new Error("Must not run acceptance before upfront validation");
          },
        }),
      SchedulerValidationError,
    );
    assert.equal(noCpSideEffects, 0);

    const { controlPlane: pauseControlPlane } = createTempControlPlane(
      "run-int-pause-final",
    );
    pauseControlPlane.lifecycle.init({
      holderId: "coord-primary",
      tier: "primary",
    });
    const pausedBeforeFinal = await runSpecOrchestrator({
      runId: "run-int-pause-final",
      snapshot,
      specTitle: "Pause Before Final Landing",
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      controlPlane: pauseControlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("PF-1")],
      integrationBranch: {
        ...hooks,
        prepareFinalIntegrationPr: () => {
          throw new Error("Should not prepare final PR when paused after acceptance");
        },
      },
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 715),
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        targetBranch: input.targetBranch,
        landedSha: SHA_LANDED_1,
      }),
      runCrossTicketAcceptance: async (input) => {
        await requestHumanPause({
          controlPlane: pauseControlPlane,
          expectedEpoch: 1,
          initiator: "human",
          message: "Pause after acceptance before final integration PR",
          baseline: {
            specId: "spec-guard",
            specSnapshotHash: "a".repeat(64),
            baseBranch: "main",
            baseSha: input.integratedBaseSha,
            tickets: [],
          },
        });
        return makePassingAcceptance(input.integratedBaseSha);
      },
    });
    assert.equal(pausedBeforeFinal.pausedDuringRun, true);
    assert.equal(pausedBeforeFinal.mainBranchMerged, false);
    assert.equal(
      pausedBeforeFinal.auditDigest.humanQueue.some(
        (h) => h.itemId === "pause:run-int-pause-final",
      ),
      true,
    );

    // 5. Final QUEUED timeout -> acceptance_pending in Human Queue
    const queuedTimeout = await runSpecOrchestrator({
      runId: "run-int-branch-guards",
      snapshot: makeFrozenSnapshot("spec_integration_branch", "spec-guard-q"),
      specTitle: "Final Queued Timeout",
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("Q-1")],
      integrationBranch: makeIntegrationHooks(controlPlane, "run-int-branch-guards", "spec-guard-q", {
        prNumber: 902,
        integrationHeadSha: SHA_BASE_2,
        mergeState: "QUEUED",
        maxPolls: 2,
      }),
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 716),
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        targetBranch: input.targetBranch,
        landedSha: SHA_BASE_2,
      }),
      runCrossTicketAcceptance: (input) => makePassingAcceptance(input.integratedBaseSha),
    });
    assert.equal(queuedTimeout.mainBranchMerged, false);
    assertCondition(queuedTimeout.finalLanding?.status === "queued");
    assert.equal(queuedTimeout.finalLanding.polls, 2);
    assert.equal(
      queuedTimeout.auditDigest.humanQueue.find((h) => h.itemId === "spec-integration:spec-guard-q")?.category,
      "acceptance_pending",
    );

    // 6. Paused checkpoint stops integration-branch mode immediately before dispatching or merging
    await requestHumanPause({
      controlPlane,
      expectedEpoch: 1,
      initiator: "human",
      message: "Pause integration branch",
      baseline: {
        specId: "spec-guard",
        specSnapshotHash: snapshot.specSnapshotHash,
        baseBranch: "main",
        baseSha: SHA_BASE_1,
        tickets: [],
      },
    });
    const pausedInt = await runSpecOrchestrator({
      runId: "run-int-branch-guards",
      snapshot,
      specTitle: "Paused Integration",
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("P-1")],
      integrationBranch: hooks,
      allocateWorktree: allocateTmpWt,
      executeTicket: () => {
        throw new Error("should not execute child while paused");
      },
      landTicket: () => {
        throw new Error("should not land while paused");
      },
    });
    assert.equal(pausedInt.pausedDuringRun, true);
    assert.equal(pausedInt.externalSideEffectsHalted, true);
    assert.equal(pausedInt.mainBranchMerged, false);
    assert.equal(pausedInt.auditDigest.automatableFrontierExhausted, false);
  });

  it("handles Merge Queue final integration landing for QUEUED->MERGED, QUEUED->DEQUEUED, and SHA-bound intent settlement", async () => {
    const { controlPlane } = createTempControlPlane("run-int-branch-mq");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    const snapshot = makeFrozenSnapshot("spec_integration_branch", "spec-mq");
    const integrationHeadSha = "55555555555555555555555555555555555555aa";
    const mainLandedSha = "66666666666666666666666666666666666666bb";
    let statusCalls = 0;

    const baseHooks = makeIntegrationHooks(controlPlane, "run-int-branch-mq", "spec-mq", {
      prNumber: 950,
      integrationHeadSha,
      mainLandedSha,
      maxPolls: 3,
    });
    const mergedViaQueue = await runSpecOrchestrator({
      runId: "run-int-branch-mq",
      snapshot,
      specTitle: "Merge Queue QUEUED->MERGED",
      acceptanceCriteria: [{ id: "ac-1", description: "Queue landing works" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("MQ-1", { acceptanceCriteriaIds: ["ac-1"] })],
      integrationBranch: {
        ...baseHooks,
        remote: {
          ...baseHooks.remote,
          mergePullRequest: () => ({ ok: true, state: "QUEUED" }),
          getMergeStatus: (prNumber) => {
            statusCalls += 1;
            if (statusCalls === 1) {
              return {
                prNumber,
                state: "QUEUED",
                baseBranch: "main",
                headSha: integrationHeadSha,
              };
            }
            return {
              prNumber,
              state: "MERGED",
              baseBranch: "main",
              headSha: integrationHeadSha,
              mergeCommitSha: mainLandedSha,
            };
          },
        },
      },
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 801),
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        targetBranch: input.targetBranch,
        landedSha: integrationHeadSha,
      }),
      runCrossTicketAcceptance: (input) => makePassingAcceptance(input.integratedBaseSha),
    });

    assert.equal(mergedViaQueue.mainBranchMerged, true);
    assert.equal(mergedViaQueue.specClosed, true);
    assert.equal(mergedViaQueue.mainLandedSha, mainLandedSha);
    assertCondition(mergedViaQueue.finalLanding?.status === "merged");
    assert.equal(mergedViaQueue.finalLanding.intentOutcome, "reconciled");
    assert.equal(mergedViaQueue.finalLanding.polls, 2);
    assert.equal(statusCalls, 2);
    assert.equal(controlPlane.inspect.intents().intents[0]?.status, "reconciled");

    // QUEUED -> DEQUEUED settles intent as aborted and routes final PR to Human Queue
    const { controlPlane: dqPlane } = createTempControlPlane("run-int-branch-mq-dq");
    dqPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    const dequeued = await runSpecOrchestrator({
      runId: "run-int-branch-mq-dq",
      snapshot: makeFrozenSnapshot("spec_integration_branch", "spec-mq-dq"),
      specTitle: "Merge Queue QUEUED->DEQUEUED",
      acceptanceCriteria: [{ id: "ac-1", description: "Queue dequeue check" }],
      controlPlane: dqPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("MQ-2", { acceptanceCriteriaIds: ["ac-1"] })],
      integrationBranch: makeIntegrationHooks(dqPlane, "run-int-branch-mq-dq", "spec-mq-dq", {
        prNumber: 951,
        integrationHeadSha,
        mergeState: "DEQUEUED",
        maxPolls: 2,
      }),
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 802),
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        targetBranch: input.targetBranch,
        landedSha: integrationHeadSha,
      }),
      runCrossTicketAcceptance: (input) => makePassingAcceptance(input.integratedBaseSha),
    });

    assert.equal(dequeued.mainBranchMerged, false);
    assert.equal(dequeued.specClosed, false);
    assert.equal(dequeued.finalLanding?.status, "dequeued");
    assert.equal(dqPlane.inspect.intents().intents[0]?.status, "aborted");
    assert.equal(
      dequeued.auditDigest.humanQueue.some((h) => h.itemId === "spec-integration:spec-mq-dq"),
      true,
    );

    // SHA-bound intent settlement: stale pending merge_pr intent for older head SHA stays pending while matching integrationHeadSha reconciles
    const shaRunId = "run-int-branch-reconcile-sha";
    const { controlPlane: shaPlane } = createTempControlPlane(shaRunId);
    shaPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
    const staleHeadSha = "9".repeat(40);
    const currentHeadSha = "c".repeat(40);
    const landedMainSha = "e".repeat(40);

    await assert.rejects(
      () =>
        shaPlane.lease(1, "coord-primary").executeExternalWrite({
          precondition: {
            kind: "merge_pr",
            ticketId: "spec-integration:spec-sha",
            prNumber: 970,
            matchHeadCommit: staleHeadSha,
            baseBranch: "main",
            expectedBaseSha: SHA_BASE_1,
          },
          executeRemote: () => {
            throw new Error("simulated stale final merge crash");
          },
        }),
      /simulated stale final merge crash/,
    );

    const shaHooks = makeIntegrationHooks(shaPlane, shaRunId, "spec-sha", {
      prNumber: 970,
      integrationHeadSha: currentHeadSha,
      mainLandedSha: landedMainSha,
      maxPolls: 2,
    });
    const shaResult = await runSpecOrchestrator({
      runId: shaRunId,
      snapshot: makeFrozenSnapshot("spec_integration_branch", "spec-sha"),
      specTitle: "SHA-bound Reconcile",
      acceptanceCriteria: [{ id: "ac-1", description: "SHA-bound reconcile" }],
      controlPlane: shaPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("S-1")],
      integrationBranch: {
        ...shaHooks,
        remote: {
          ...shaHooks.remote,
          mergePullRequest: () => ({ ok: true, state: "QUEUED" }),
          getMergeStatus: (prNumber) => ({
            prNumber,
            state: "MERGED",
            baseBranch: "main",
            headSha: currentHeadSha,
            mergeCommitSha: landedMainSha,
          }),
        },
      },
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => makeReadyPhase1(ctx, 810),
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        targetBranch: input.targetBranch,
        landedSha: currentHeadSha,
      }),
      runCrossTicketAcceptance: (input) => makePassingAcceptance(input.integratedBaseSha),
    });

    assert.equal(shaResult.mainBranchMerged, true);
    assert.equal(shaResult.mainLandedSha, landedMainSha);
    const mergeIntents = shaPlane.inspect.intents().intents.filter(
      (entry) => entry.precondition.kind === "merge_pr",
    );
    const staleIntent = mergeIntents.find(
      (entry) =>
        entry.precondition.kind === "merge_pr" &&
        entry.precondition.matchHeadCommit === staleHeadSha,
    );
    const approvedIntent = mergeIntents.find(
      (entry) =>
        entry.precondition.kind === "merge_pr" &&
        entry.precondition.matchHeadCommit === currentHeadSha,
    );
    assert.equal(approvedIntent?.status, "reconciled");
    assert.equal(staleIntent?.status, "pending");
  });

  it("retries once on Secondary Tier fallback for cli_capability in integration-branch mode and bounds repeated/unfallbackable breakers", async () => {
    const { controlPlane } = createTempControlPlane("run-int-branch-cli-fb");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    const dispatchCounts = new Map<string, number>();
    const observedTiers: string[] = [];

    const result = await runSpecOrchestrator({
      runId: "run-int-branch-cli-fb",
      snapshot: {
        ...makeFrozenSnapshot("spec_integration_branch", "spec-cli-fb"),
        maxParallelTickets: 2,
      },
      specTitle: "Integration Mode Capability Fallback",
      acceptanceCriteria: [
        { id: "ac-1", description: "Child 1 fallback" },
        { id: "ac-2", description: "Child 2 repeated" },
        { id: "ac-3", description: "Child 3 blocked" },
      ],
      controlPlane,
      expectedEpoch: 1,
      roleRoutings: [
        { role: "Implementer", primaryCli: "codex", secondaryCli: "claude" },
        { role: "Verifier", primaryCli: "grok" },
      ],
      tickets: [
        makeParallelTicket("IFB-1", {
          touchedAreas: ["src/ifb-1"],
          acceptanceCriteriaIds: ["ac-1"],
          requiredRoles: ["Implementer"],
        }),
        makeParallelTicket("IFB-2", {
          touchedAreas: ["src/ifb-2"],
          acceptanceCriteriaIds: ["ac-2"],
          requiredRoles: ["Implementer"],
        }),
        makeParallelTicket("IFB-3", {
          touchedAreas: ["src/ifb-3"],
          acceptanceCriteriaIds: ["ac-3"],
          requiredRoles: ["Verifier"],
        }),
      ],
      integrationBranch: makeIntegrationHooks(controlPlane, "run-int-branch-cli-fb", "spec-cli-fb"),
      allocateWorktree: allocateTmpWt,
      executeTicket: (ticket, ctx) => {
        const count = (dispatchCounts.get(ticket.ticketId) ?? 0) + 1;
        dispatchCounts.set(ticket.ticketId, count);
        observedTiers.push(
          `${ticket.ticketId}#${count}:impl=${ctx.activeTiers.Implementer ?? "none"}`,
        );
        if (count > 3) {
          throw new Error(`INFINITE_LOOP for ${ticket.ticketId}`);
        }
        if (ticket.ticketId === "IFB-1" && ctx.activeTiers.Implementer !== "secondary") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: "cb-int-codex",
              scope: "cli_capability",
              code: "cli_quota_exhausted",
              cli: "codex",
              tier: "primary",
              role: "Implementer",
              reason: "codex primary exhausted",
              triggeredAt: "2026-12-04T16:10:00Z",
              ticketId: "IFB-1",
            },
            recoveryEntryPoint: "Fallback to claude",
          };
        }
        if (ticket.ticketId === "IFB-2") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: `cb-int-repeat-${count}`,
              scope: "cli_capability",
              code: "cli_quota_exhausted",
              cli: "codex",
              tier: "primary",
              role: "Implementer",
              reason: "repeated capability failure",
              triggeredAt: "2026-12-04T16:11:00Z",
              ticketId: "IFB-2",
            },
            recoveryEntryPoint: "Inspect Implementer CLIs",
            prNumber: 790,
          };
        }
        if (ticket.ticketId === "IFB-3") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: "cb-int-grok",
              scope: "cli_capability",
              code: "cli_binary_broken",
              cli: "grok",
              tier: "primary",
              role: "Verifier",
              reason: "grok broken with no secondary",
              triggeredAt: "2026-12-04T16:12:00Z",
              ticketId: "IFB-3",
            },
            recoveryEntryPoint: "Configure secondary Verifier",
          };
        }
        return makeReadyPhase1(ctx, 795);
      },
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        targetBranch: input.targetBranch,
        landedSha: SHA_LANDED_1,
      }),
    });

    assert.equal(result.mainBranchMerged, false);
    assert.equal(result.specClosed, false);
    assert.equal(dispatchCounts.get("IFB-1"), 2);
    assert.equal(dispatchCounts.get("IFB-2"), 2);
    assert.equal(dispatchCounts.get("IFB-3"), 1);
    assert.ok(observedTiers.includes("IFB-1#1:impl=primary"));
    assert.ok(observedTiers.includes("IFB-1#2:impl=secondary"));
    assert.equal(result.tickets.find((t) => t.ticketId === "IFB-1")?.status, "completed");
    assert.equal(result.tickets.find((t) => t.ticketId === "IFB-2")?.status, "circuit_breaker");
    assert.equal(result.tickets.find((t) => t.ticketId === "IFB-2")?.prNumber, 790);
    assert.equal(result.tickets.find((t) => t.ticketId === "IFB-3")?.status, "circuit_breaker");
    assert.equal(
      result.auditDigest.humanQueue.find((h) => h.itemId === "IFB-2")?.category,
      "cli_capability_blocked",
    );
  });

  it("never auto-merges under candidate_pr_only, missing merge_pr, missing create_pr, or degraded capabilityMatrix and delivers AuditDigest", async () => {
    const { controlPlane } = createTempControlPlane("run-lockout");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
    const { transport, control } = createInMemoryTransport();

    const candidateOnlyPerTicket: FrozenRunSnapshot = {
      ...makeFrozenSnapshot("per_ticket_pr", "spec-per-cand"),
      executionMode: "candidate_pr_only",
      authorizedWrites: ["push_branch", "create_pr"],
    };

    // 1. per_ticket_pr lockout: Phase 1 ready_to_land never invokes landTicket; routes PR to human_queue + AuditDigest
    let landCalledPerTicket = false;
    const perTicketLockout = await runSpecOrchestrator({
      runId: "run-lockout",
      snapshot: candidateOnlyPerTicket,
      specTitle: "Per-Ticket Candidate Lockout",
      acceptanceCriteria: [{ id: "ac-1", description: "Lockout" }],
      controlPlane,
      expectedEpoch: 1,
      notifier: transport,
      tickets: [makeParallelTicket("PL-1")],
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => {
        assert.equal(ctx.allowAutoMerge, false);
        assert.equal(ctx.executionMode, "candidate_pr_only");
        return makeReadyPhase1(ctx, 809);
      },
      landTicket: () => {
        landCalledPerTicket = true;
        throw new Error("Must never invoke landTicket when auto-merge is locked out");
      },
    });
    assert.equal(landCalledPerTicket, false);
    assert.equal(perTicketLockout.mainBranchMerged, false);
    assert.equal(perTicketLockout.specClosed, false);
    assert.equal(perTicketLockout.specStatus, "open_awaiting_human");
    assert.equal(perTicketLockout.tickets[0]?.status, "human_queue");
    assert.equal(perTicketLockout.tickets[0]?.prNumber, 809);
    assert.equal(perTicketLockout.auditDigest.humanQueue[0]?.itemId, "PL-1");
    assert.equal(perTicketLockout.notificationSent, true);
    assert.equal(control.getNotifications()[0]?.sound, "request");

    // 2. spec_integration_branch child lockout under missing merge_pr
    const noMergeIntSnapshot: FrozenRunSnapshot = {
      ...makeFrozenSnapshot("spec_integration_branch", "spec-int-nomerge"),
      executionMode: "full_auto",
      authorizedWrites: ["push_branch", "create_pr"],
    };
    const intChildLockout = await runSpecOrchestrator({
      runId: "run-lockout",
      snapshot: noMergeIntSnapshot,
      specTitle: "Integration Child Lockout",
      acceptanceCriteria: [{ id: "ac-1", description: "Lockout" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("CL-1")],
      integrationBranch: makeIntegrationHooks(controlPlane, "run-lockout", "spec-int-nomerge"),
      allocateWorktree: allocateTmpWt,
      executeTicket: (_t, ctx) => {
        assert.equal(ctx.allowAutoMerge, false);
        return makeReadyPhase1(ctx, 810);
      },
      landTicket: () => {
        throw new Error("Must never invoke landTicket on child PR when merge_pr missing");
      },
    });
    assert.equal(intChildLockout.mainBranchMerged, false);
    assert.equal(intChildLockout.tickets[0]?.status, "human_queue");
    assert.equal(intChildLockout.tickets[0]?.prNumber, 810);

    // 3. Final integration PR created via prepareFinalIntegrationPr when create_pr authorized, but Merge Gate never called under candidate_pr_only or degraded capabilityMatrix
    const forbiddenRemote: SpecIntegrationBranchHooks["remote"] = {
      getPullRequest: () => {
        throw new Error("Merge Gate must not inspect/merge PR under lockout");
      },
      mergePullRequest: () => {
        throw new Error("Merge Gate must not merge PR under lockout");
      },
      getMergeStatus: () => undefined,
    };

    const nativeMatrix = resolveCapabilityMatrixFromContext({ env: { CLAUDECODE: "1" } });
    const degradedIntSnapshot: FrozenRunSnapshot = {
      ...makeFrozenSnapshot("spec_integration_branch", "spec-degraded-int"),
      capabilityMatrix: nativeMatrix,
    };
    const finalCandOnly = await runSpecOrchestrator({
      runId: "run-lockout",
      snapshot: degradedIntSnapshot,
      specTitle: "Degraded Final Integration Lockout",
      acceptanceCriteria: [{ id: "ac-1", description: "Investigation verified" }],
      controlPlane,
      expectedEpoch: 1,
      notifier: transport,
      tickets: [makeParallelTicket("INV-1")],
      integrationBranch: makeIntegrationHooks(controlPlane, "run-lockout", "spec-degraded-int", {
        prNumber: 960,
        integrationHeadSha: SHA_BASE_1,
        remoteOverride: forbiddenRemote,
      }),
      allocateWorktree: allocateTmpWt,
      executeTicket: () => ({
        status: "closed_investigation",
        verifiedArtifactIds: ["art-1"],
        verifierApproved: true,
        verificationSummary: "Verified",
      }),
      landTicket: () => {
        throw new Error("Should not land investigation");
      },
      runCrossTicketAcceptance: (input) => makePassingAcceptance(input.integratedBaseSha),
    });
    assert.equal(finalCandOnly.mainBranchMerged, false);
    assert.equal(finalCandOnly.specClosed, false);
    assert.equal(finalCandOnly.specStatus, "open_awaiting_human");
    assert.equal(finalCandOnly.finalPrNumber, 960);
    const finalItem = finalCandOnly.auditDigest.humanQueue.find(
      (h) => h.itemId === "spec-integration:spec-degraded-int",
    );
    assertDefined(finalItem);
    assert.equal(finalItem.category, "acceptance_pending");
    assert.match(finalItem.recoveryEntryPoint, /960/);
    assert.equal(finalCandOnly.notificationSent, true);

    // 4. Missing create_pr skips prepareFinalIntegrationPr and omits finalPrNumber while still emitting Human Queue item
    let prepareCalled = false;
    const noCreateOrMerge = await runSpecOrchestrator({
      runId: "run-lockout",
      snapshot: {
        ...makeFrozenSnapshot("spec_integration_branch", "spec-no-create"),
        executionMode: "candidate_pr_only",
        authorizedWrites: ["push_branch"],
      },
      specTitle: "No create_pr Authorization",
      acceptanceCriteria: [{ id: "ac-1", description: "No PR creation" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [makeParallelTicket("INV-2")],
      integrationBranch: makeIntegrationHooks(controlPlane, "run-lockout", "spec-no-create", {
        integrationHeadSha: SHA_BASE_1,
        onPrepare: () => {
          prepareCalled = true;
        },
        remoteOverride: forbiddenRemote,
      }),
      allocateWorktree: allocateTmpWt,
      executeTicket: () => ({
        status: "closed_investigation",
        verifiedArtifactIds: ["art-2"],
        verifierApproved: true,
        verificationSummary: "Verified",
      }),
      landTicket: () => {
        throw new Error("Should not land investigation");
      },
      runCrossTicketAcceptance: (input) => makePassingAcceptance(input.integratedBaseSha),
    });
    assert.equal(prepareCalled, false);
    assert.equal(noCreateOrMerge.finalPrNumber, undefined);
    assert.equal(noCreateOrMerge.mainBranchMerged, false);
    assert.equal(
      noCreateOrMerge.auditDigest.humanQueue.some(
        (h) => h.itemId === "spec-integration:spec-no-create",
      ),
      true,
    );
  });

  it("preserves already-completed sibling Phase 1 non-merge outcomes and audit contributions when an earlier sibling halts batch landing", async () => {
    const { controlPlane } = createTempControlPlane("run-batch-halt-siblings");
    controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

    const landedTickets: string[] = [];
    const result = await runSpecOrchestrator({
      runId: "run-batch-halt-siblings",
      snapshot: {
        ...makeFrozenSnapshot("per_ticket_pr", "spec-batch-siblings"),
        maxParallelTickets: 3,
      },
      specTitle: "Preserve Sibling Phase 1 Outcomes On Mid-Batch Pause",
      acceptanceCriteria: [{ id: "ac-1", description: "Batch integrity" }],
      controlPlane,
      expectedEpoch: 1,
      tickets: [
        makeParallelTicket("B-1", { touchedAreas: ["src/a"] }),
        makeParallelTicket("B-2", { touchedAreas: ["src/b"] }),
        makeParallelTicket("B-3", { touchedAreas: ["src/c"] }),
      ],
      allocateWorktree: allocateTmpWt,
      executeTicket: async (ticket, ctx) => {
        if (ticket.ticketId === "B-1") {
          await requestHumanPause({
            controlPlane,
            expectedEpoch: 1,
            initiator: "human",
            message: "Pause right before Phase 2 reconciliation",
            baseline: {
              specId: "spec-batch-siblings",
              specSnapshotHash: "a".repeat(64),
              baseBranch: "main",
              baseSha: SHA_BASE_1,
              tickets: [],
            },
          });
          return makeReadyPhase1(ctx, 811);
        }
        if (ticket.ticketId === "B-2") {
          return {
            status: "closed_investigation",
            verifiedArtifactIds: ["art-b2"],
            verifierApproved: true,
            verificationSummary: "B-2 investigation completed in Phase 1",
            tradeoffs: [
              {
                ticketId: "B-2",
                topic: "Protocol compatibility",
                decision: "Keep existing protocol",
                rationale: "Avoids migration churn",
              },
            ],
          };
        }
        return makeReadyPhase1(ctx, 813);
      },
      landTicket: (input) => {
        landedTickets.push(input.ticket.ticketId);
        return {
          status: "merged",
          prNumber: input.prNumber,
          targetBranch: input.targetBranch,
          landedSha: SHA_LANDED_1,
        };
      },
    });

    assert.equal(result.pausedDuringRun, true);
    assert.deepEqual(landedTickets, []);
    assert.equal(
      result.tickets.find((t) => t.ticketId === "B-2")?.status,
      "completed",
    );
    assert.equal(result.auditDigest.closedInvestigations.length, 1);
    assert.equal(result.auditDigest.closedInvestigations[0]?.ticketId, "B-2");
    assert.equal(result.auditDigest.tradeoffs.length, 1);
    assert.equal(result.auditDigest.tradeoffs[0]?.ticketId, "B-2");
    assert.equal(
      result.tickets.find((t) => t.ticketId === "B-3")?.status,
      "pending",
    );
    assert.deepEqual(
      result.auditDigest.humanQueue.find(
        (h) => h.itemId === "pause:run-batch-halt-siblings",
      )?.blockedTicketIds,
      ["B-1", "B-3"],
    );
  });
});
