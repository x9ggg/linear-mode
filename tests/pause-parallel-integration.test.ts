import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  buildCapabilityMatrix,
  detectTransportMode,
} from "../src/dispatch/native-fallback.ts";
import { evaluateMergeGate } from "../src/gate/merge-gate.ts";
import {
  openReviewRound,
  recordSeatVerdict,
} from "../src/ledger/ledger.ts";
import {
  createIntegrationBranchPlan,
  executeFinalIntegrationMerge,
  runIntegrationBranchMode,
} from "../src/orchestrator/integration-branch.ts";
import {
  createSerializedVerificationLock,
  type ParallelTicketNode,
  ParallelSchedulerValidationError,
  runParallelFrontier,
  selectConflictFreeBatch,
} from "../src/orchestrator/parallel.ts";
import {
  isRunPaused,
  type PauseBaselineSnapshot,
  type PauseOperationController,
  reconcileBeforeResume,
  requestHumanPause,
  resumeAfterReconcile,
} from "../src/orchestrator/pause-resume.ts";
import { isUpstreamDependencySatisfied } from "../src/orchestrator/scheduler.ts";
import {
  computeSpecSnapshotHash,
  type FrozenRunSnapshot,
  type IntegrationBranchMode,
} from "../src/preflight/gate.ts";
import {
  bumpLeaseEpoch,
  type CheckpointStore,
  CheckpointValidationError,
  createCheckpointStore,
  initCheckpoint,
  isPlainRecord,
  loadCheckpoint,
  StaleLeaseEpochError,
  withLeaseWrite,
} from "../src/state/checkpoint.ts";
import { executeIdempotentWrite, loadIntentJournal } from "../src/state/intents.ts";
import { ensureRunStateDirs, resolveRunStatePaths } from "../src/state/paths.ts";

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

function createTempStore(runId: string): {
  readonly stateRoot: string;
  readonly store: CheckpointStore;
} {
  const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-t10-"));
  tempDirs.push(stateRoot);
  const paths = resolveRunStatePaths({ runId, stateRoot });
  ensureRunStateDirs(paths);
  let tick = 0;
  const store = createCheckpointStore({
    paths,
    now: () => `2026-12-04T15:00:${String(tick++).padStart(2, "0")}Z`,
  });
  return { stateRoot, store };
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
    const { store } = createTempStore("run-pause-1");
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

    // Record one landed merge_pr intent and one in-flight pending create_pr intent
    await executeIdempotentWrite({
      store,
      expectedEpoch: 1,
      precondition: {
        kind: "merge_pr",
        ticketId: "T-1",
        prNumber: 101,
        matchHeadCommit: SHA_HEAD_1,
        baseBranch: "main",
        expectedBaseSha: SHA_BASE_1,
      },
      executeRemote: () => ({
        kind: "merge_pr",
        prNumber: 101,
        mergeCommitSha: SHA_LANDED_1,
        state: "MERGED" as const,
      }),
    });

    await assert.rejects(
      executeIdempotentWrite({
        store,
        expectedEpoch: 1,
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
      store,
      expectedEpoch: 1,
      initiator: "routine_confirmation",
      message: "Should I continue to T-2?",
      baseline,
    });
    assertCondition(!routineAttempt.accepted);
    assert.equal(routineAttempt.code, "non_human_pause_forbidden");
    assert.equal(isRunPaused(store), false);
    assert.equal(loadCheckpoint(store).status, "running");

    // Empty human message is also rejected
    const emptyAttempt = await requestHumanPause({
      store,
      expectedEpoch: 1,
      initiator: "human",
      message: "   ",
      baseline,
    });
    assertCondition(!emptyAttempt.accepted);
    assert.equal(emptyAttempt.code, "empty_pause_message");
    assert.equal(isRunPaused(store), false);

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
      store,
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
    assert.equal(isRunPaused(store), true);
    assert.equal(loadCheckpoint(store).status, "paused");
    assert.equal(loadCheckpoint(store).pauseReason?.code, "human_intervention");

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
    const persistedPause = paused.checkpoint.metadata.humanPause;
    assertPlainRecord(persistedPause);
    assertPlainRecord(persistedPause.lastLandedOperation);
    assert.equal(persistedPause.lastLandedOperation.kind, "merge_pr");

    // Repeating human pause is idempotent and preserves original pause baseline
    const repeated = await requestHumanPause({
      store,
      expectedEpoch: 1,
      initiator: "human",
      message: "Second pause ping",
      baseline: { ...baseline, baseSha: SHA_BASE_2 },
    });
    assertCondition(repeated.accepted);
    assert.equal(repeated.alreadyPaused, true);

    // Merge Gate immediately refuses merges while checkpoint is paused (even with a valid PASS review round)
    const openedRound = openReviewRound({
      store,
      expectedEpoch: 1,
      runId: "run-pause-1",
      ticketId: "T-2",
      round: 1,
      headSha: SHA_HEAD_1,
      requiredSeats: [
        { seatId: "rev-1", role: "Reviewer" },
        { seatId: "ver-1", role: "Verifier" },
      ],
      policyVersion: "v1",
    });
    assert.equal(openedRound.opened, true);
    const revRecorded = recordSeatVerdict({
      store,
      expectedEpoch: 1,
      verdict: {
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
    });
    assert.equal(revRecorded.accepted, true);
    const verRecorded = recordSeatVerdict({
      store,
      expectedEpoch: 1,
      verdict: {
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
    });
    assert.equal(verRecorded.accepted, true);
    const mergeGate = evaluateMergeGate({
      store,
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
    const { store } = createTempStore("run-pause-drift");
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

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
      store,
      expectedEpoch: 1,
      initiator: "human",
      message: "Pausing to edit Spec and push hotfix on main",
      baseline,
    });
    assertCondition(pauseRes.accepted);

    // Blind resume without running Reconcile MUST be rejected
    const blindResume = resumeAfterReconcile({
      store,
      expectedEpoch: 1,
    });
    assertCondition(!blindResume.resumed);
    assert.equal(blindResume.code, "reconcile_required");
    assert.equal(isRunPaused(store), true);

    // Inject ALL drift types during pause:
    // 1. Remote Spec edited
    // 2. Base branch moved forward (SHA_BASE_1 -> SHA_BASE_2)
    // 3. T-2 state mutated (relabeled ready-for-human & status changed)
    // 4. T-3 removed, T-4 added
    const reconcile = reconcileBeforeResume({
      store,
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
      store,
      expectedEpoch: 1,
      reconcileId: reconcile.report.reconcileId,
    });
    assertCondition(!unconfirmedResume.resumed);
    assert.equal(unconfirmedResume.code, "drift_confirmation_required");
    assert.equal(unconfirmedResume.unconfirmedDrifts.length, 5);
    assert.equal(isRunPaused(store), true);

    // Attempt resume with only partial drift confirmation -> still rejected
    const firstDrift = reconcile.report.drifts[0];
    assertDefined(firstDrift);
    const partialResume = resumeAfterReconcile({
      store,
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
    assert.equal(isRunPaused(store), true);

    // Explicit human confirmation of EVERY detected drift -> resumes cleanly and refreshes baseline
    const allDriftIds = reconcile.report.drifts.map((d) => d.driftId);
    const confirmedResume = resumeAfterReconcile({
      store,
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
    assert.equal(isRunPaused(store), false);
    assert.equal(loadCheckpoint(store).status, "running");
    assert.equal(loadCheckpoint(store).pauseReason, undefined);
  });

  it("resumes cleanly without extra confirmation when Reconcile finds zero drift", async () => {
    const { store } = createTempStore("run-pause-clean");
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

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
      store,
      expectedEpoch: 1,
      initiator: "human",
      message: "Quick check",
      baseline,
    });
    assert.equal(pauseRes.accepted, true);

    // Same labels in different order should NOT trigger false drift
    const reconcile = reconcileBeforeResume({
      store,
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
      store,
      expectedEpoch: 1,
      reconcileId: reconcile.report.reconcileId,
    });
    assertCondition(resumed.resumed);
    assert.equal(resumed.acknowledgedDrifts.length, 0);
    assert.equal(isRunPaused(store), false);
  });

  it("enforces lease epoch fencing, terminal run/invalid input guards, abort outcomes, and reconcile mismatch rejection", async () => {
    const { store } = createTempStore("run-pause-edges");
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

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
      store,
      expectedEpoch: 1,
      initiator: "human",
      message: "Pause",
      baseline: { ...baseline, baseSha: "  " },
    });
    assertCondition(!badBaseline.accepted);
    assert.equal(badBaseline.code, "invalid_baseline");

    // Reconcile & resume rejected while run is still running
    const recNotPaused = reconcileBeforeResume({
      store,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: [],
    });
    assertCondition(!recNotPaused.ok);
    assert.equal(recNotPaused.code, "run_not_paused");

    const resNotPaused = resumeAfterReconcile({
      store,
      expectedEpoch: 1,
    });
    assertCondition(!resNotPaused.resumed);
    assert.equal(resNotPaused.code, "run_not_paused");

    // Pending intent abort handler (both aborted=true and aborted=false) + subagent abort=false
    await assert.rejects(
      executeIdempotentWrite({
        store,
        expectedEpoch: 1,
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
      executeIdempotentWrite({
        store,
        expectedEpoch: 1,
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
      store,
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
      store,
      expectedEpoch: 1,
      liveSpecContent: " ",
      liveBaseSha: SHA_BASE_1,
      liveTickets: [],
    });
    assertCondition(!badRec.ok);
    assert.equal(badRec.code, "invalid_reconcile_input");

    // Reconcile with single drift verifies hasDrift & requiresHumanConfirmation at boundary (=1)
    const rec = reconcileBeforeResume({
      store,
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
      store,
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
      store,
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
    bumpLeaseEpoch(store, { nextHolderId: "coord-secondary", tier: "secondary" });
    await assert.rejects(
      requestHumanPause({
        store,
        expectedEpoch: 1,
        initiator: "human",
        message: "Stale epoch pause",
        baseline,
      }),
      StaleLeaseEpochError,
    );

    // Checkpoint paused externally without humanPause metadata cannot run human reconcile (returns run_not_paused)
    withLeaseWrite(store, 2, (current) => ({
      ...current,
      status: "paused",
      metadata: {},
    }));
    const recNoHumanPause = reconcileBeforeResume({
      store,
      expectedEpoch: 2,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: [],
    });
    assertCondition(!recNoHumanPause.ok);
    assert.equal(recNoHumanPause.code, "run_not_paused");

    // Malformed humanPause metadata throws explicit CheckpointValidationError (never silently masked as run_not_paused)
    withLeaseWrite(store, 2, (current) => ({
      ...current,
      status: "paused",
      metadata: { humanPause: {} },
    }));
    assert.throws(
      () =>
        reconcileBeforeResume({
          store,
          expectedEpoch: 2,
          liveSpecContent: specText,
          liveBaseSha: SHA_BASE_1,
          liveTickets: [],
        }),
      CheckpointValidationError,
    );
    await assert.rejects(
      requestHumanPause({
        store,
        expectedEpoch: 2,
        initiator: "human",
        message: "Pause over corrupt humanPause",
        baseline,
      }),
      CheckpointValidationError,
    );

    // Terminal run cannot be paused
    withLeaseWrite(store, 2, (current) => ({ ...current, status: "completed" }));
    const terminalPause = await requestHumanPause({
      store,
      expectedEpoch: 2,
      initiator: "human",
      message: "Too late",
      baseline,
    });
    assertCondition(!terminalPause.accepted);
    assert.equal(terminalPause.code, "run_already_terminal");
  });

  it("derives monotonic restart-safe pauseId and reconcileId from persisted state and rejects corrupt nested humanPause metadata", async () => {
    const { stateRoot, store } = createTempStore("run-pause-restart-safe");
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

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

    // Pause #1 -> reconcile #1 -> reconcile #2 -> resume
    const pause1 = await requestHumanPause({
      store,
      expectedEpoch: 1,
      initiator: "human",
      message: "First pause",
      baseline,
    });
    assertCondition(pause1.accepted);
    assert.equal(pause1.pauseId, "pause-1-1");

    const rec1 = reconcileBeforeResume({
      store,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assertCondition(rec1.ok);
    assert.equal(rec1.report.reconcileId, "reconcile-1-1");

    const rec2 = reconcileBeforeResume({
      store,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assertCondition(rec2.ok);
    assert.equal(rec2.report.reconcileId, "reconcile-1-2");

    const resumed1 = resumeAfterReconcile({
      store,
      expectedEpoch: 1,
      reconcileId: rec2.report.reconcileId,
    });
    assertCondition(resumed1.resumed);

    // Reload from disk via a fresh CheckpointStore (simulating process restart) -> Pause #2 & Reconcile #3 keep monotonic IDs
    const reloadedStore = createCheckpointStore({
      paths: resolveRunStatePaths({ runId: "run-pause-restart-safe", stateRoot }),
      now: () => "2026-12-04T15:55:00Z",
    });
    const pause2 = await requestHumanPause({
      store: reloadedStore,
      expectedEpoch: 1,
      initiator: "human",
      message: "Second pause after restart",
      baseline,
    });
    assertCondition(pause2.accepted);
    assert.equal(pause2.pauseId, "pause-1-2");

    const rec3 = reconcileBeforeResume({
      store: reloadedStore,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assertCondition(rec3.ok);
    assert.equal(rec3.report.reconcileId, "reconcile-1-3");

    // Pre-persisted checkpoint from another process with pauseSeq=7, reconcileSeq=4 continues monotonically at 8 & 5
    const { store: seededStore } = createTempStore("run-pause-seeded");
    initCheckpoint(seededStore, { holderId: "coord-primary", tier: "primary" });
    withLeaseWrite(seededStore, 1, (current) => ({
      ...current,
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
    }));
    const pause8 = await requestHumanPause({
      store: seededStore,
      expectedEpoch: 1,
      initiator: "human",
      message: "Pause after cold restart",
      baseline,
    });
    assertCondition(pause8.accepted);
    assert.equal(pause8.pauseId, "pause-1-8");

    const rec5 = reconcileBeforeResume({
      store: seededStore,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assertCondition(rec5.ok);
    assert.equal(rec5.report.reconcileId, "reconcile-1-5");

    // Corrupt nested persisted arrays/fields in metadata.humanPause throw explicit CheckpointValidationError (never masked as run_not_paused)
    const rawHumanPause = loadCheckpoint(seededStore).metadata.humanPause;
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
      withLeaseWrite(seededStore, 1, (current) => ({
        ...current,
        status: "paused",
        metadata: { humanPause: corrupt },
      }));
      assert.throws(
        () =>
          resumeAfterReconcile({
            store: seededStore,
            expectedEpoch: 1,
          }),
        CheckpointValidationError,
        `Expected CheckpointValidationError for corrupt variant #${idx}`,
      );
    }
  });

  it("detects concurrent reconcileSeq changes and concurrent resume inside reconcileBeforeResume and resumeAfterReconcile final write locks without clobbering state", async () => {
    const { stateRoot, store: baseStore } = createTempStore("run-pause-race");
    initCheckpoint(baseStore, { holderId: "coord-primary", tier: "primary" });

    const specText = "# Spec #1\nConcurrent reconcile guard.\n";
    const baseline: PauseBaselineSnapshot = {
      specId: "spec-1",
      specSnapshotHash: computeSpecSnapshotHash(specText),
      baseBranch: "main",
      baseSha: SHA_BASE_1,
      tickets: [{ ticketId: "T-1", status: "pending" }],
    };

    const paused = await requestHumanPause({
      store: baseStore,
      expectedEpoch: 1,
      initiator: "human",
      message: "Pause for race check",
      baseline,
    });
    assert.equal(paused.accepted, true);

    // 1. Concurrent reconcile runs between first read lock and final write lock -> first caller fails with reconcile_conflict and preserves winner
    let raceNowCalls = 0;
    const racingReconcileStore = createCheckpointStore({
      paths: resolveRunStatePaths({ runId: "run-pause-race", stateRoot }),
      now: () => {
        raceNowCalls += 1;
        // Call #1 is lockMeta of withLeaseLock; Call #2 is report.reconciledAt right before withLeaseWrite
        if (raceNowCalls === 2) {
          const winner = reconcileBeforeResume({
            store: baseStore,
            expectedEpoch: 1,
            liveSpecContent: specText,
            liveBaseSha: SHA_BASE_2,
            liveTickets: baseline.tickets,
          });
          assert.equal(winner.ok, true);
        }
        return `2026-12-04T16:00:0${raceNowCalls}Z`;
      },
    });

    const staleReconcile = reconcileBeforeResume({
      store: racingReconcileStore,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assert.equal(staleReconcile.ok, false);
    if (!staleReconcile.ok) {
      assert.equal(staleReconcile.code, "reconcile_conflict");
    }

    // Persisted checkpoint still holds the concurrent winner's reconcileSeq=1 and SHA_BASE_2 drift
    const afterConflict = loadCheckpoint(baseStore).metadata.humanPause;
    assertPlainRecord(afterConflict);
    assert.equal(afterConflict.reconcileSeq, 1);
    assertPlainRecord(afterConflict.lastReconcile);
    assert.equal(afterConflict.lastReconcile.hasDrift, true);

    // 2. Concurrent resume happens between reconcileBeforeResume's read lock and final write lock -> fails with run_not_paused and keeps run running
    let resumeRaceNowCalls = 0;
    const racingAgainstResumeStore = createCheckpointStore({
      paths: resolveRunStatePaths({ runId: "run-pause-race", stateRoot }),
      now: () => {
        resumeRaceNowCalls += 1;
        if (resumeRaceNowCalls === 2) {
          const confirmed = resumeAfterReconcile({
            store: baseStore,
            expectedEpoch: 1,
            humanConfirmation: {
              confirmed: true,
              confirmedDriftIds: ["base_branch:main"],
            },
          });
          assert.equal(confirmed.resumed, true);
        }
        return `2026-12-04T16:10:0${resumeRaceNowCalls}Z`;
      },
    });

    const racedWithResume = reconcileBeforeResume({
      store: racingAgainstResumeStore,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assert.equal(racedWithResume.ok, false);
    if (!racedWithResume.ok) {
      assert.equal(racedWithResume.code, "run_not_paused");
    }
    assert.equal(loadCheckpoint(baseStore).status, "running");

    // 3. Concurrent epoch bump between reconcileBeforeResume read and write rethrows StaleLeaseEpochError
    const pausedAgain = await requestHumanPause({
      store: baseStore,
      expectedEpoch: 1,
      initiator: "human",
      message: "Re-pause for resume race checks",
      baseline,
    });
    assert.equal(pausedAgain.accepted, true);

    let epochRaceCalls = 0;
    const epochBumpStore = createCheckpointStore({
      paths: resolveRunStatePaths({ runId: "run-pause-race", stateRoot }),
      now: () => {
        epochRaceCalls += 1;
        if (epochRaceCalls === 2) {
          bumpLeaseEpoch(baseStore, {
            nextHolderId: "coord-secondary",
            tier: "secondary",
          });
        }
        return `2026-12-04T16:15:0${epochRaceCalls}Z`;
      },
    });
    assert.throws(
      () =>
        reconcileBeforeResume({
          store: epochBumpStore,
          expectedEpoch: 1,
          liveSpecContent: specText,
          liveBaseSha: SHA_BASE_1,
          liveTickets: baseline.tickets,
        }),
      StaleLeaseEpochError,
    );

    // 4. Concurrent reconcile/resume/epoch-bump inside resumeAfterReconcile's final write lock
    const recEpoch2 = reconcileBeforeResume({
      store: baseStore,
      expectedEpoch: 2,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assert.equal(recEpoch2.ok, true);

    let resumeConflictCalls = 0;
    const resumeConflictStore = createCheckpointStore({
      paths: resolveRunStatePaths({ runId: "run-pause-race", stateRoot }),
      now: () => {
        resumeConflictCalls += 1;
        // Call #1 is lockMeta of withLeaseLock; Call #2 is lockMeta of withLeaseWrite right before lock acquisition
        if (resumeConflictCalls === 2) {
          const newer = reconcileBeforeResume({
            store: baseStore,
            expectedEpoch: 2,
            liveSpecContent: specText,
            liveBaseSha: SHA_BASE_2,
            liveTickets: baseline.tickets,
          });
          assert.equal(newer.ok, true);
        }
        return `2026-12-04T16:20:0${resumeConflictCalls}Z`;
      },
    });
    const staleResume = resumeAfterReconcile({
      store: resumeConflictStore,
      expectedEpoch: 2,
    });
    assert.equal(staleResume.resumed, false);
    if (!staleResume.resumed) {
      assert.equal(staleResume.code, "reconcile_required");
    }
    assert.equal(loadCheckpoint(baseStore).status, "paused");

    let alreadyResumedCalls = 0;
    const alreadyResumedStore = createCheckpointStore({
      paths: resolveRunStatePaths({ runId: "run-pause-race", stateRoot }),
      now: () => {
        alreadyResumedCalls += 1;
        if (alreadyResumedCalls === 2) {
          const firstWinner = resumeAfterReconcile({
            store: baseStore,
            expectedEpoch: 2,
            humanConfirmation: {
              confirmed: true,
              confirmedDriftIds: ["base_branch:main"],
            },
          });
          assert.equal(firstWinner.resumed, true);
        }
        return `2026-12-04T16:25:0${alreadyResumedCalls}Z`;
      },
    });
    const secondResume = resumeAfterReconcile({
      store: alreadyResumedStore,
      expectedEpoch: 2,
      humanConfirmation: {
        confirmed: true,
        confirmedDriftIds: ["base_branch:main"],
      },
    });
    assert.equal(secondResume.resumed, false);
    if (!secondResume.resumed) {
      assert.equal(secondResume.code, "run_not_paused");
    }

    // Re-pause + reconcile at epoch 2, then bump epoch to 3 right before resume write lock -> StaleLeaseEpochError
    const paused3 = await requestHumanPause({
      store: baseStore,
      expectedEpoch: 2,
      initiator: "human",
      message: "Pause 3",
      baseline,
    });
    assert.equal(paused3.accepted, true);
    const rec3 = reconcileBeforeResume({
      store: baseStore,
      expectedEpoch: 2,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assert.equal(rec3.ok, true);
    let resumeEpochCalls = 0;
    const resumeEpochStore = createCheckpointStore({
      paths: resolveRunStatePaths({ runId: "run-pause-race", stateRoot }),
      now: () => {
        resumeEpochCalls += 1;
        if (resumeEpochCalls === 2) {
          bumpLeaseEpoch(baseStore, {
            nextHolderId: "coord-tertiary",
            tier: "secondary",
          });
        }
        return `2026-12-04T16:30:0${resumeEpochCalls}Z`;
      },
    });
    assert.throws(
      () =>
        resumeAfterReconcile({
          store: resumeEpochStore,
          expectedEpoch: 2,
        }),
      StaleLeaseEpochError,
    );
  });
});

function makeParallelTicket(
  ticketId: string,
  overrides: Partial<ParallelTicketNode> = {},
): ParallelTicketNode {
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

describe("Configurable parallel frontier & serialized verification lock", () => {
  it("selects up to maxParallelTickets mutually conflict-free tickets across touchedAreas, conflictWith, and conflictGroup", () => {
    const t1 = makeParallelTicket("T-1", {
      touchedAreas: ["./src/auth/"],
      conflictGroup: "security",
    });
    const t2 = makeParallelTicket("T-2", {
      touchedAreas: ["src/auth/tokens.ts"],
    });
    const t3 = makeParallelTicket("T-3", {
      touchedAreas: ["src/billing"],
      conflictGroup: "security",
    });
    const t4 = makeParallelTicket("T-4", {
      touchedAreas: ["src/billing/invoice.ts"],
      conflictWith: ["T-1"],
    });
    const t5 = makeParallelTicket("T-5", {
      touchedAreas: ["src/ui"],
    });
    const t6 = makeParallelTicket("T-6", {
      touchedAreas: ["src/docs"],
    });
    const t7 = makeParallelTicket("T-7", {
      touchedAreas: ["src/cli"],
    });

    const batch = selectConflictFreeBatch([t1, t2, t3, t4, t5, t6, t7], 3);
    assert.deepEqual(
      batch.selected.map((t) => t.ticketId),
      ["T-1", "T-5", "T-6"],
    );
    assert.deepEqual(batch.deferredByConflict, [
      { ticketId: "T-2", conflictsWithTicketIds: ["T-1"] },
      { ticketId: "T-3", conflictsWithTicketIds: ["T-1"] },
      { ticketId: "T-4", conflictsWithTicketIds: ["T-1"] },
    ]);
    assert.deepEqual(
      batch.deferredByCapacity.map((t) => t.ticketId),
      ["T-7"],
    );

    // Wildcard area conflicts with any other ticket area; empty areas ignored; reverse prefix conflicts
    const wildBatch = selectConflictFreeBatch(
      [
        makeParallelTicket("W-1", { touchedAreas: ["*"] }),
        makeParallelTicket("W-2", { touchedAreas: ["src/a"] }),
      ],
      2,
    );
    assert.deepEqual(
      wildBatch.selected.map((t) => t.ticketId),
      ["W-1"],
    );
    assert.equal(wildBatch.deferredByConflict.length, 1);

    const reverseWildBatch = selectConflictFreeBatch(
      [
        makeParallelTicket("RW-1", { touchedAreas: ["src/a/deep.ts"] }),
        makeParallelTicket("RW-2", { touchedAreas: ["src/a"] }),
        makeParallelTicket("RW-3", { touchedAreas: ["*"] }),
        makeParallelTicket("RW-4", { touchedAreas: ["  "] }),
        makeParallelTicket("RW-5", { touchedAreas: ["src/other"], conflictWith: [] }),
      ],
      5,
    );
    assert.deepEqual(
      reverseWildBatch.selected.map((t) => t.ticketId),
      ["RW-1", "RW-4", "RW-5"],
    );
    assert.equal(reverseWildBatch.deferredByConflict.length, 2);

    // Reverse conflictWith check (b declares conflictWith a)
    const revConflict = selectConflictFreeBatch(
      [
        makeParallelTicket("C-1", { conflictWith: ["C-2"] }),
        makeParallelTicket("C-2"),
      ],
      2,
    );
    assert.deepEqual(
      revConflict.selected.map((t) => t.ticketId),
      ["C-1"],
    );
    assert.equal(revConflict.deferredByConflict.length, 1);

    const defaultCap = selectConflictFreeBatch([t5, t6]);
    assert.deepEqual(
      defaultCap.selected.map((t) => t.ticketId),
      ["T-5"],
    );
    assert.deepEqual(
      defaultCap.deferredByCapacity.map((t) => t.ticketId),
      ["T-6"],
    );

    assert.throws(
      () => selectConflictFreeBatch([t1], 0),
      ParallelSchedulerValidationError,
    );
  });

  it("enforces zero overlapping Verifier critical sections when serializeVerification is enabled and allows overlap when disabled", async () => {
    const serialized = createSerializedVerificationLock();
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

    // When disabled, verifiers can overlap concurrently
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

  it("runs maxParallelTickets=3 conflict-free tickets concurrently in isolated worktrees, serializes Verifier, defers conflicting tickets to next wave, and lands PRs sequentially via deterministic Merge Gate", async () => {
    const tickets: ParallelTicketNode[] = [
      makeParallelTicket("T-1", { touchedAreas: ["src/a"] }),
      // Placed before T-2/T-3 to prove conflict deferral skips T-4 and fills wave 1 to capacity 3
      makeParallelTicket("T-4", { touchedAreas: ["src/a/sub.ts"] }),
      makeParallelTicket("T-2", { touchedAreas: ["src/b"] }),
      makeParallelTicket("T-3", { touchedAreas: ["src/c"] }),
      // Depends on T-2 so unlocks only after T-2 lands via Merge Gate
      makeParallelTicket("T-5", {
        touchedAreas: ["src/d"],
        blockedBy: ["T-2"],
      }),
    ];

    let activeImplementers = 0;
    let peakImplementers = 0;
    let activeMerges = 0;
    let peakMerges = 0;
    let nextPr = 200;
    let landedSeq = 0;

    const result = await runParallelFrontier({
      runId: "run-parallel-3",
      tickets,
      baseBranch: "main",
      initialBaseSha: SHA_BASE_1,
      maxParallelTickets: 3,
      serializeVerification: true,
      allocateWorktree: ({ ticketId }) => ({
        worktreePath: `/tmp/wt/${ticketId}`,
        branchName: `ticket/${ticketId}`,
      }),
      executeWorktreeTask: async ({ ticket, worktree, verificationLock }) => {
        activeImplementers += 1;
        peakImplementers = Math.max(peakImplementers, activeImplementers);
        await delay(25);
        activeImplementers -= 1;

        // Verifier critical section serialized across concurrent worktrees
        await verificationLock.runExclusive(ticket.ticketId, async () => {
          await delay(10);
        });

        const prNumber = ++nextPr;
        return {
          status: "ready_to_merge",
          prNumber,
          headBranch: worktree.branchName,
          headSha: `${String(prNumber).padStart(40, "a")}`,
          reviewSummary: "All seats PASS",
          verificationSummary: "Clean checkout PASS",
        };
      },
      landVerifiedPr: async ({ ticket, prNumber, expectedBaseSha }) => {
        activeMerges += 1;
        peakMerges = Math.max(peakMerges, activeMerges);
        await delay(10);
        activeMerges -= 1;
        landedSeq += 1;
        const landedSha = `${String(landedSeq).padStart(40, "c")}`;
        assert.ok(expectedBaseSha.length === 40);
        return {
          status: "merged",
          prNumber,
          landedSha,
        };
      },
    });

    assert.equal(result.status, "completed");
    assert.equal(result.maxParallelTickets, 3);
    assert.equal(result.serializeVerification, true);
    // Wave 1 ran T-1, T-2, T-3 concurrently in 3 distinct worktrees
    assert.equal(result.batches.length, 2);
    assert.equal(result.batches[0]?.batchNumber, 1);
    assert.equal(result.batches[1]?.batchNumber, 2);
    assert.deepEqual(result.batches[0]?.ticketIds, ["T-1", "T-2", "T-3"]);
    assert.deepEqual(result.batches[0]?.worktreePaths, [
      "/tmp/wt/T-1",
      "/tmp/wt/T-2",
      "/tmp/wt/T-3",
    ]);
    assert.deepEqual(result.batches[0]?.deferredByConflict, [
      { ticketId: "T-4", conflictsWithTicketIds: ["T-1"] },
    ]);
    // Wave 2 ran T-4 and newly unlocked T-5
    assert.deepEqual(result.batches[1]?.ticketIds, ["T-4", "T-5"]);

    // Implementers truly overlapped (>1), while Verifier and Merge Gate strictly serialized (=1)
    assert.ok(peakImplementers >= 2);
    assert.equal(result.maxObservedWorktreeConcurrency, 3);
    assert.equal(result.verificationMetrics.maxObservedConcurrency, 1);
    assert.equal(peakMerges, 1);

    // Verify deterministic sequential baseSha chaining across all 5 merges
    assert.equal(result.mergeOrder.length, 5);
    assert.equal(result.mergeOrder[0]?.baseShaBefore, SHA_BASE_1);
    for (let i = 1; i < result.mergeOrder.length; i++) {
      assert.equal(
        result.mergeOrder[i]?.baseShaBefore,
        result.mergeOrder[i - 1]?.landedSha,
      );
    }
    assert.equal(result.currentBaseSha, result.mergeOrder[4]?.landedSha);
  });

  it("handles base-drift requeue, pause mid-landing, duplicate worktree rejection, investigation closure, and circuit breakers", async () => {
    const { store } = createTempStore("run-parallel-pause");
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

    // Reject duplicate worktree paths within a parallel batch
    await assert.rejects(
      runParallelFrontier({
        runId: "run-dup-wt",
        tickets: [
          makeParallelTicket("D-1", { touchedAreas: ["src/a"] }),
          makeParallelTicket("D-2", { touchedAreas: ["src/b"] }),
        ],
        baseBranch: "main",
        initialBaseSha: SHA_BASE_1,
        maxParallelTickets: 2,
        allocateWorktree: () => ({
          worktreePath: "/tmp/shared-wt",
          branchName: "ticket/shared",
        }),
        executeWorktreeTask: async () => ({
          status: "routed_human",
          reason: "unreachable",
          recoveryEntryPoint: "n/a",
        }),
        landVerifiedPr: async () => ({
          status: "rejected",
          reason: "unreachable",
        }),
      }),
      ParallelSchedulerValidationError,
    );

    // Base-drift requeue succeeds on retry, another ticket hits maxRequeue -> human_queue,
    // investigation closes directly, and human pause mid-merge blocks remaining merge immediately
    let t1MergeAttempts = 0;
    const mergedIds: string[] = [];
    const baseline: PauseBaselineSnapshot = {
      specId: "spec-1",
      specSnapshotHash: computeSpecSnapshotHash("# Spec"),
      baseBranch: "main",
      baseSha: SHA_BASE_1,
      tickets: [],
    };

    const result = await runParallelFrontier({
      runId: "run-parallel-pause",
      store,
      tickets: [
        makeParallelTicket("P-1", { touchedAreas: ["src/1"] }),
        makeParallelTicket("P-2", { touchedAreas: ["src/2"] }),
        makeParallelTicket("P-3", { touchedAreas: ["src/3"] }),
        makeParallelTicket("P-4", { touchedAreas: ["src/4"] }),
      ],
      baseBranch: "main",
      initialBaseSha: SHA_BASE_1,
      maxParallelTickets: 4,
      maxRequeuePerTicket: 1,
      allocateWorktree: ({ ticketId }) => ({
        worktreePath: `/tmp/wt-p/${ticketId}`,
        branchName: `ticket/${ticketId}`,
      }),
      executeWorktreeTask: async ({ ticket, worktree }) => {
        if (ticket.ticketId === "P-3") {
          return {
            status: "closed_investigation",
            verifiedArtifactIds: ["art-1"],
            verifierApproved: true,
            verificationSummary: "Verified notes",
          };
        }
        return {
          status: "ready_to_merge",
          prNumber: 300 + Number(ticket.ticketId.slice(2)),
          headBranch: worktree.branchName,
          headSha: SHA_HEAD_1,
          reviewSummary: "PASS",
          verificationSummary: "PASS",
        };
      },
      landVerifiedPr: async ({ ticket, prNumber }) => {
        if (ticket.ticketId === "P-1" && t1MergeAttempts === 0) {
          t1MergeAttempts += 1;
          return {
            status: "base_drifted_requeue",
            reason: "base advanced; rebase required",
          };
        }
        if (ticket.ticketId === "P-2") {
          mergedIds.push("P-2");
          // Human intervenes right after P-2 lands -> must block next wave/merges immediately
          await requestHumanPause({
            store,
            expectedEpoch: 1,
            initiator: "human",
            message: "Pause now before P-1 retries",
            baseline,
          });
          return {
            status: "merged",
            prNumber,
            landedSha: SHA_LANDED_1,
          };
        }
        mergedIds.push(ticket.ticketId);
        return {
          status: "merged",
          prNumber,
          landedSha: SHA_BASE_2,
        };
      },
    });

    assert.equal(result.status, "paused");
    assert.equal(result.pausedDuringRun, true);
    assert.deepEqual(mergedIds, ["P-2"]);
    const p1 = result.tickets.find((t) => t.ticketId === "P-1");
    const p2 = result.tickets.find((t) => t.ticketId === "P-2");
    const p3 = result.tickets.find((t) => t.ticketId === "P-3");
    const p4 = result.tickets.find((t) => t.ticketId === "P-4");
    assert.equal(p1?.status, "pending");
    assert.equal(p2?.status, "completed");
    assertDefined(p3);
    assert.equal(p3.status, "completed");
    assert.equal(isUpstreamDependencySatisfied(p3), true);
    // P-4 was ready_to_merge in the same batch but MUST NOT merge after P-2 triggered pause
    assert.equal(p4?.status, "pending");

    // Starting runParallelFrontier when already paused dispatches 0 tickets
    const alreadyPausedRun = await runParallelFrontier({
      runId: "run-parallel-pause",
      store,
      tickets: [makeParallelTicket("Z-1")],
      baseBranch: "main",
      initialBaseSha: SHA_BASE_1,
      allocateWorktree: () => {
        throw new Error("should not allocate when paused");
      },
      executeWorktreeTask: () => {
        throw new Error("should not execute when paused");
      },
      landVerifiedPr: () => {
        throw new Error("should not merge when paused");
      },
    });
    assert.equal(alreadyPausedRun.status, "paused");
    assert.equal(alreadyPausedRun.batches.length, 0);
    assert.equal(alreadyPausedRun.maxObservedWorktreeConcurrency, 0);
    assert.equal(alreadyPausedRun.serializeVerification, false);

    // Invalid caps rejected
    await assert.rejects(
      runParallelFrontier({
        runId: "bad-cap",
        tickets: [],
        baseBranch: "main",
        initialBaseSha: SHA_BASE_1,
        maxParallelTickets: 0,
        allocateWorktree: () => ({ worktreePath: "/tmp/x", branchName: "b" }),
        executeWorktreeTask: async () => ({
          status: "routed_human",
          reason: "x",
          recoveryEntryPoint: "x",
        }),
        landVerifiedPr: async () => ({ status: "rejected", reason: "x" }),
      }),
      ParallelSchedulerValidationError,
    );
    await assert.rejects(
      runParallelFrontier({
        runId: "bad-requeue",
        tickets: [],
        baseBranch: "main",
        initialBaseSha: SHA_BASE_1,
        maxRequeuePerTicket: 0,
        allocateWorktree: () => ({ worktreePath: "/tmp/x", branchName: "b" }),
        executeWorktreeTask: async () => ({
          status: "routed_human",
          reason: "x",
          recoveryEntryPoint: "x",
        }),
        landVerifiedPr: async () => ({ status: "rejected", reason: "x" }),
      }),
      ParallelSchedulerValidationError,
    );
  });

  it("handles routed_human, requeue exhaustion, merge rejection, and ticket/run Circuit Breakers in parallel mode", async () => {
    const result = await runParallelFrontier({
      runId: "run-parallel-breakers",
      tickets: [
        makeParallelTicket("B-1", { touchedAreas: ["src/1"] }),
        makeParallelTicket("B-2", { touchedAreas: ["src/2"] }),
        makeParallelTicket("B-3", { touchedAreas: ["src/3"] }),
        makeParallelTicket("B-4", { touchedAreas: ["src/4"] }),
        makeParallelTicket("B-5", { touchedAreas: ["src/5"] }),
      ],
      baseBranch: "main",
      initialBaseSha: SHA_BASE_1,
      maxParallelTickets: 5,
      maxRequeuePerTicket: 1,
      allocateWorktree: ({ ticketId }) => ({
        worktreePath: `/tmp/wt-b/${ticketId}`,
        branchName: `ticket/${ticketId}`,
      }),
      executeWorktreeTask: async ({ ticket, worktree }) => {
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
        return {
          status: "ready_to_merge",
          prNumber: Number(ticket.ticketId.slice(2)) + 400,
          headBranch: worktree.branchName,
          headSha: SHA_HEAD_1,
          reviewSummary: "PASS",
          verificationSummary: "PASS",
        };
      },
      landVerifiedPr: async ({ ticket }) => {
        if (ticket.ticketId === "B-3") {
          return { status: "base_drifted_requeue", reason: "persistent drift" };
        }
        if (ticket.ticketId === "B-4") {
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

    assert.equal(result.status, "halted");
    assert.equal(result.breakerState.runHalted, true);
    assert.equal(
      result.tickets.find((t) => t.ticketId === "B-1")?.status,
      "human_queue",
    );
    assert.equal(
      result.tickets.find((t) => t.ticketId === "B-1")?.prNumber,
      401,
    );
    assert.equal(
      result.tickets.find((t) => t.ticketId === "B-2")?.status,
      "circuit_breaker",
    );
    assert.equal(
      result.tickets.find((t) => t.ticketId === "B-2")?.prNumber,
      402,
    );
    assert.equal(
      result.tickets.find((t) => t.ticketId === "B-4")?.status,
      "human_queue",
    );

    // Separate test confirming maxRequeuePerTicket exhaustion routes ticket to human_queue
    const exhausted = await runParallelFrontier({
      runId: "run-requeue-exhaust",
      tickets: [makeParallelTicket("E-1")],
      baseBranch: "main",
      initialBaseSha: SHA_BASE_1,
      maxParallelTickets: 1,
      maxRequeuePerTicket: 1,
      allocateWorktree: ({ ticketId }) => ({
        worktreePath: `/tmp/wt-e/${ticketId}`,
        branchName: `ticket/${ticketId}`,
      }),
      executeWorktreeTask: async ({ worktree }) => ({
        status: "ready_to_merge",
        prNumber: 501,
        headBranch: worktree.branchName,
        headSha: SHA_HEAD_1,
        reviewSummary: "PASS",
        verificationSummary: "PASS",
      }),
      landVerifiedPr: async () => ({
        status: "base_drifted_requeue",
        reason: "always drifts",
      }),
    });
    assert.equal(exhausted.status, "completed");
    assert.equal(exhausted.batches.length, 2);
    assert.equal(exhausted.tickets[0]?.status, "human_queue");
    assert.ok(exhausted.tickets[0]?.humanReason?.includes("Exceeded max"));
  });

  it("marks cli_capability breaker tickets as circuit_breaker in parallel mode without infinite re-dispatch loops", async () => {
    const dispatchCounts = new Map<string, number>();
    const result = await runParallelFrontier({
      runId: "run-parallel-cli-cap-no-loop",
      tickets: [
        makeParallelTicket("CAP-1", { touchedAreas: ["src/a"] }),
        makeParallelTicket("CAP-2", { touchedAreas: ["src/b"] }),
      ],
      baseBranch: "main",
      initialBaseSha: SHA_BASE_1,
      maxParallelTickets: 2,
      allocateWorktree: ({ ticketId }) => ({
        worktreePath: `/tmp/wt-cap/${ticketId}`,
        branchName: `ticket/${ticketId}`,
      }),
      executeWorktreeTask: async ({ ticket, worktree }) => {
        const count = (dispatchCounts.get(ticket.ticketId) ?? 0) + 1;
        dispatchCounts.set(ticket.ticketId, count);
        if (count > 2) {
          throw new Error(`INFINITE_REDISPATCH_LOOP for ${ticket.ticketId}`);
        }
        if (ticket.ticketId === "CAP-1") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: "cb-cli-cap-1",
              scope: "cli_capability",
              code: "cli_binary_broken",
              cli: "grok",
              reason: "grok CLI capability unavailable",
              triggeredAt: "2026-12-04T15:30:00Z",
              ticketId: "CAP-1",
            },
            recoveryEntryPoint: "Fix grok CLI then resume CAP-1",
            prNumber: 610,
          };
        }
        return {
          status: "ready_to_merge",
          prNumber: 611,
          headBranch: worktree.branchName,
          headSha: SHA_HEAD_1,
          reviewSummary: "PASS",
          verificationSummary: "PASS",
        };
      },
      landVerifiedPr: async ({ prNumber }) => ({
        status: "merged",
        prNumber,
        landedSha: SHA_LANDED_1,
      }),
    });

    assert.equal(result.status, "completed");
    assert.equal(dispatchCounts.get("CAP-1"), 1);
    assert.equal(dispatchCounts.get("CAP-2"), 1);
    const cap1 = result.tickets.find((t) => t.ticketId === "CAP-1");
    const cap2 = result.tickets.find((t) => t.ticketId === "CAP-2");
    assert.equal(cap1?.status, "circuit_breaker");
    assert.equal(cap1?.humanReason, "grok CLI capability unavailable");
    assert.equal(cap1?.prNumber, 610);
    assert.equal(cap2?.status, "completed");
  });

  it("retries once on healthy Secondary Tier fallback for cli_capability in parallel mode and halts cleanly on repeated or unfallbackable capability breakers", async () => {
    const observedTiers: string[] = [];
    const dispatchCounts = new Map<string, number>();
    const result = await runParallelFrontier({
      runId: "run-parallel-cli-cap-fallback",
      roleRoutings: [
        { role: "Implementer", primaryCli: "codex", secondaryCli: "claude" },
        { role: "Verifier", primaryCli: "grok" },
      ],
      tickets: [
        makeParallelTicket("FB-OK", {
          touchedAreas: ["src/fb-ok"],
          requiredRoles: ["Implementer"],
        }),
        makeParallelTicket("FB-REPEAT", {
          touchedAreas: ["src/fb-repeat"],
          requiredRoles: ["Implementer"],
        }),
        makeParallelTicket("FB-BLOCKED", {
          touchedAreas: ["src/fb-blocked"],
          requiredRoles: ["Verifier"],
        }),
      ],
      baseBranch: "main",
      initialBaseSha: SHA_BASE_1,
      maxParallelTickets: 1,
      allocateWorktree: ({ ticketId }) => ({
        worktreePath: `/tmp/wt-fb/${ticketId}`,
        branchName: `ticket/${ticketId}`,
      }),
      executeWorktreeTask: async ({ ticket, worktree, activeTiers }) => {
        const count = (dispatchCounts.get(ticket.ticketId) ?? 0) + 1;
        dispatchCounts.set(ticket.ticketId, count);
        observedTiers.push(
          `${ticket.ticketId}#${count}:impl=${activeTiers.Implementer ?? "none"}:ver=${activeTiers.Verifier ?? "none"}`,
        );
        if (count > 3) {
          throw new Error(`INFINITE_LOOP for ${ticket.ticketId}`);
        }
        if (ticket.ticketId === "FB-OK" && activeTiers.Implementer !== "secondary") {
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
        return {
          status: "ready_to_merge",
          prNumber: 620,
          headBranch: worktree.branchName,
          headSha: SHA_HEAD_1,
          reviewSummary: "PASS",
          verificationSummary: "PASS",
        };
      },
      landVerifiedPr: async ({ prNumber }) => ({
        status: "merged",
        prNumber,
        landedSha: SHA_LANDED_1,
      }),
    });

    assert.equal(result.status, "completed");
    assert.equal(dispatchCounts.get("FB-OK"), 2);
    assert.equal(dispatchCounts.get("FB-REPEAT"), 2);
    assert.equal(dispatchCounts.get("FB-BLOCKED"), 1);
    assert.deepEqual(observedTiers, [
      "FB-OK#1:impl=primary:ver=primary",
      "FB-OK#2:impl=secondary:ver=primary",
      "FB-REPEAT#1:impl=secondary:ver=primary",
      "FB-REPEAT#2:impl=secondary:ver=primary",
      "FB-BLOCKED#1:impl=secondary:ver=primary",
    ]);
    assert.equal(
      result.tickets.find((t) => t.ticketId === "FB-OK")?.status,
      "completed",
    );
    assert.equal(
      result.tickets.find((t) => t.ticketId === "FB-REPEAT")?.status,
      "circuit_breaker",
    );
    assert.equal(
      result.tickets.find((t) => t.ticketId === "FB-BLOCKED")?.status,
      "circuit_breaker",
    );
  });

  it("reads default maxParallelTickets and serializeVerification from optional FrozenRunSnapshot while honoring explicit overrides and validation", async () => {
    const snapshotWithExecution: FrozenRunSnapshot = {
      ...makeFrozenSnapshot("per_ticket_pr", "spec-parallel-snap"),
      maxParallelTickets: 2,
      serializeVerification: true,
    };

    const fromSnapshot = await runParallelFrontier({
      runId: "run-parallel-from-snapshot",
      snapshot: snapshotWithExecution,
      tickets: [
        makeParallelTicket("S-1", { touchedAreas: ["src/s1"] }),
        makeParallelTicket("S-2", { touchedAreas: ["src/s2"] }),
      ],
      baseBranch: "main",
      initialBaseSha: SHA_BASE_1,
      allocateWorktree: ({ ticketId }) => ({
        worktreePath: `/tmp/wt-snap/${ticketId}`,
        branchName: `ticket/${ticketId}`,
      }),
      executeWorktreeTask: async ({ ticket, worktree, verificationLock }) => {
        await verificationLock.runExclusive(ticket.ticketId, async () => {
          await delay(5);
        });
        return {
          status: "ready_to_merge",
          prNumber: ticket.ticketId === "S-1" ? 701 : 702,
          headBranch: worktree.branchName,
          headSha: SHA_HEAD_1,
          reviewSummary: "PASS",
          verificationSummary: "PASS",
        };
      },
      landVerifiedPr: async ({ prNumber }) => ({
        status: "merged",
        prNumber,
        landedSha: prNumber === 701 ? SHA_LANDED_1 : SHA_BASE_2,
      }),
    });

    assert.equal(fromSnapshot.status, "completed");
    assert.equal(fromSnapshot.maxParallelTickets, 2);
    assert.equal(fromSnapshot.serializeVerification, true);
    assert.equal(fromSnapshot.batches.length, 1);
    assert.deepEqual(fromSnapshot.batches[0]?.ticketIds, ["S-1", "S-2"]);
    assert.equal(fromSnapshot.verificationMetrics.maxObservedConcurrency, 1);

    // Explicit options take precedence over snapshot defaults
    const overridden = await runParallelFrontier({
      runId: "run-parallel-override-snapshot",
      snapshot: snapshotWithExecution,
      maxParallelTickets: 1,
      serializeVerification: false,
      tickets: [
        makeParallelTicket("O-1", { touchedAreas: ["src/o1"] }),
        makeParallelTicket("O-2", { touchedAreas: ["src/o2"] }),
      ],
      baseBranch: "main",
      initialBaseSha: SHA_BASE_1,
      allocateWorktree: ({ ticketId }) => ({
        worktreePath: `/tmp/wt-ovr/${ticketId}`,
        branchName: `ticket/${ticketId}`,
      }),
      executeWorktreeTask: async ({ ticket, worktree }) => ({
        status: "ready_to_merge",
        prNumber: ticket.ticketId === "O-1" ? 703 : 704,
        headBranch: worktree.branchName,
        headSha: SHA_HEAD_1,
        reviewSummary: "PASS",
        verificationSummary: "PASS",
      }),
      landVerifiedPr: async ({ prNumber }) => ({
        status: "merged",
        prNumber,
        landedSha: prNumber === 703 ? SHA_LANDED_1 : SHA_BASE_2,
      }),
    });
    assert.equal(overridden.maxParallelTickets, 1);
    assert.equal(overridden.serializeVerification, false);
    assert.equal(overridden.batches.length, 2);

    // Snapshot without optional execution fields falls back to defaults (1, false)
    const fallbackDefaults = await runParallelFrontier({
      runId: "run-parallel-snap-defaults",
      snapshot: makeFrozenSnapshot("per_ticket_pr", "spec-parallel-default"),
      tickets: [],
      baseBranch: "main",
      initialBaseSha: SHA_BASE_1,
      allocateWorktree: () => ({ worktreePath: "/tmp/wt-def", branchName: "b" }),
      executeWorktreeTask: async () => ({
        status: "routed_human",
        reason: "unused",
        recoveryEntryPoint: "unused",
      }),
      landVerifiedPr: async () => ({ status: "rejected", reason: "unused" }),
    });
    assert.equal(fallbackDefaults.maxParallelTickets, 1);
    assert.equal(fallbackDefaults.serializeVerification, false);

    // Invalid maxParallelTickets coming from snapshot is still rejected
    await assert.rejects(
      runParallelFrontier({
        runId: "run-parallel-snap-bad",
        snapshot: { ...snapshotWithExecution, maxParallelTickets: 0 },
        tickets: [],
        baseBranch: "main",
        initialBaseSha: SHA_BASE_1,
        allocateWorktree: () => ({ worktreePath: "/tmp/wt-bad", branchName: "b" }),
        executeWorktreeTask: async () => ({
          status: "routed_human",
          reason: "unused",
          recoveryEntryPoint: "unused",
        }),
        landVerifiedPr: async () => ({ status: "rejected", reason: "unused" }),
      }),
      ParallelSchedulerValidationError,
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
  store: CheckpointStore,
  runId: string,
  ticketId: string,
  headSha: string,
): void {
  const opened = openReviewRound({
    store,
    expectedEpoch: 1,
    runId,
    ticketId,
    round: 1,
    headSha,
    requiredSeats: [
      { seatId: "rev-1", role: "Reviewer" },
      { seatId: "ver-1", role: "Verifier" },
    ],
    policyVersion: "v1",
  });
  assertCondition(opened.opened);
  const rev = recordSeatVerdict({
    store,
    expectedEpoch: 1,
    verdict: {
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
  });
  assertCondition(rev.accepted);
  const ver = recordSeatVerdict({
    store,
    expectedEpoch: 1,
    verdict: {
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
  });
  assertCondition(ver.accepted);
}

describe("ADR-0002 all-or-nothing Spec integration branch mode", () => {
  it("activates ONLY when Startup Gate explicitly authorizes spec_integration_branch and validates integration branch naming", () => {
    const perTicketSnapshot = makeFrozenSnapshot("per_ticket_pr");
    const rejectedDefault = createIntegrationBranchPlan({
      snapshot: perTicketSnapshot,
    });
    assertCondition(!rejectedDefault.ok);
    assert.equal(rejectedDefault.code, "integration_branch_mode_not_authorized");

    const integrationSnapshot = makeFrozenSnapshot("spec_integration_branch", "Spec #42");
    const mismatchedStrategy = createIntegrationBranchPlan({
      snapshot: integrationSnapshot,
      landingStrategy: "per_ticket_pr",
    });
    assertCondition(!mismatchedStrategy.ok);
    assert.equal(mismatchedStrategy.code, "integration_branch_mode_not_authorized");

    const sameAsMain = createIntegrationBranchPlan({
      snapshot: integrationSnapshot,
      integrationBranchName: "main",
    });
    assertCondition(!sameAsMain.ok);
    assert.equal(sameAsMain.code, "invalid_integration_branch_name");

    const blankName = createIntegrationBranchPlan({
      snapshot: integrationSnapshot,
      integrationBranchName: "   ",
    });
    assertCondition(!blankName.ok);
    assert.equal(blankName.code, "invalid_integration_branch_name");

    const validDefault = createIntegrationBranchPlan({
      snapshot: integrationSnapshot,
      landingStrategy: "spec_integration_branch",
    });
    assertCondition(validDefault.ok);
    assert.equal(validDefault.plan.landingStrategy, "spec_integration_branch");
    assert.equal(validDefault.plan.defaultBranch, "main");
    assert.equal(validDefault.plan.integrationBranch, "integration/spec-42");
    assert.equal(validDefault.plan.allowDirectChildLandingToDefaultBranch, false);

    const validCustom = createIntegrationBranchPlan({
      snapshot: integrationSnapshot,
      integrationBranchName: "integration/custom-all-or-nothing",
    });
    assertCondition(validCustom.ok);
    assert.equal(
      validCustom.plan.integrationBranch,
      "integration/custom-all-or-nothing",
    );

    const symbolOnlySpec = createIntegrationBranchPlan({
      snapshot: makeFrozenSnapshot("spec_integration_branch", "###"),
    });
    assertCondition(symbolOnlySpec.ok);
    assert.equal(symbolOnlySpec.plan.integrationBranch, "integration/spec");
  });

  it("lands all child Tickets into the Spec integration branch only, runs integrated acceptance on integration HEAD, and merges into main via deterministic Merge Gate + MERGED reconcile", async () => {
    const { store } = createTempStore("run-int-branch-ok");
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

    const snapshot = makeFrozenSnapshot("spec_integration_branch", "spec-1");
    const shaAfterT1 = "11111111111111111111111111111111111111aa";
    const shaAfterT2 = "22222222222222222222222222222222222222bb";
    const mainLandedSha = "33333333333333333333333333333333333333cc";
    const observedChildTargets: string[] = [];
    let finalPrMerged = false;

    const result = await runIntegrationBranchMode({
      runId: "run-int-branch-ok",
      store,
      expectedEpoch: 1,
      snapshot,
      landingStrategy: "spec_integration_branch",
      acceptanceCriteria: [
        { id: "ac-1", description: "Schema & API work together" },
        { id: "ac-2", description: "CLI uses new schema" },
      ],
      tickets: [
        makeParallelTicket("C-1", { acceptanceCriteriaIds: ["ac-1"] }),
        makeParallelTicket("C-2", {
          blockedBy: ["C-1"],
          acceptanceCriteriaIds: ["ac-2"],
        }),
        makeParallelTicket("C-3", {
          blockedBy: ["C-1"],
          acceptanceCriteriaIds: ["ac-2"],
        }),
      ],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: ({ ticket, targetBranch }) => {
        observedChildTargets.push(`${ticket.ticketId}->${targetBranch}`);
        if (ticket.ticketId === "C-3") {
          return {
            status: "closed_investigation",
            verifiedArtifactIds: ["inv-1"],
            verifierApproved: true,
          };
        }
        return {
          status: "merged_to_integration",
          prNumber: ticket.ticketId === "C-1" ? 701 : 702,
          targetBranch,
          headSha: SHA_HEAD_1,
          landedSha: ticket.ticketId === "C-1" ? shaAfterT1 : shaAfterT2,
        };
      },
      runIntegratedAcceptance: ({ integrationBranch, integrationHeadSha }) => {
        assert.equal(integrationBranch, "integration/spec-1");
        assert.equal(integrationHeadSha, shaAfterT2);
        return {
          integratedBaseSha: integrationHeadSha,
          passed: true,
          command: "node --test tests/*.test.ts",
          criteriaEvidence: [
            {
              criterionId: "ac-1",
              passed: true,
              evidenceRef: "evidence/ac-1.log",
              summary: "Schema+API verified",
            },
            {
              criterionId: "ac-2",
              passed: true,
              evidenceRef: "evidence/ac-2.log",
              summary: "CLI verified",
            },
          ],
          verifiedAt: "2026-12-04T15:10:00Z",
        };
      },
      prepareFinalIntegrationPr: ({
        integrationBranch,
        integrationHeadSha,
        defaultBranch,
      }) => {
        assert.equal(integrationBranch, "integration/spec-1");
        assert.equal(integrationHeadSha, shaAfterT2);
        assert.equal(defaultBranch, "main");
        recordPassingFinalRound(
          store,
          "run-int-branch-ok",
          "spec-integration:spec-1",
          integrationHeadSha,
        );
        return {
          prNumber: 900,
          round: 1,
          expectedDefaultBranchSha: SHA_BASE_1,
          ci: { mode: "required_checks", requiredChecks: ["ci"] },
          redLine: { policy: defaultRedLinePolicy(), changeset: [] },
        };
      },
      remote: {
        getPullRequest: (prNumber) => ({
          prNumber,
          headBranch: "integration/spec-1",
          headSha: shaAfterT2,
          baseBranch: "main",
          baseRefOid: SHA_BASE_1,
          state: "OPEN",
          mergeable: true,
          checks: [{ name: "ci", conclusion: "success", trustedSource: true }],
        }),
        mergePullRequest: (cmd) => {
          assert.equal(cmd.prNumber, 900);
          assert.equal(cmd.method, "squash");
          assert.equal(cmd.matchHeadCommit, shaAfterT2);
          finalPrMerged = true;
          return {
            ok: true,
            state: "MERGED",
            mergeCommitSha: mainLandedSha,
          };
        },
        getMergeStatus: (prNumber) => ({
          prNumber,
          state: finalPrMerged ? "MERGED" : "OPEN",
          baseBranch: "main",
          headSha: shaAfterT2,
          mergeCommitSha: mainLandedSha,
        }),
      },
    });

    assertCondition(result.status === "merged_to_default");
    assert.equal(result.mainBranchMerged, true);
    assert.equal(result.finalPrNumber, 900);
    assert.equal(result.integrationHeadSha, shaAfterT2);
    assert.equal(result.mainLandedSha, mainLandedSha);
    assert.equal(result.landedChildren.length, 2);
    assert.deepEqual(observedChildTargets, [
      "C-1->integration/spec-1",
      "C-2->integration/spec-1",
      "C-3->integration/spec-1",
    ]);
  });

  it("rejects unauthorized activation, direct child landing on main, premature main merge while children unfinished or acceptance fails, pause, and blocked final Merge Gate", async () => {
    const { store } = createTempStore("run-int-branch-guards");
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

    const unauthorized = await runIntegrationBranchMode({
      runId: "run-int-branch-guards",
      store,
      expectedEpoch: 1,
      snapshot: makeFrozenSnapshot("per_ticket_pr"),
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      tickets: [],
      ensureIntegrationBranch: () => {
        throw new Error("should not create integration branch when unauthorized");
      },
      executeChildTicket: () => {
        throw new Error("should not run children");
      },
      runIntegratedAcceptance: () => {
        throw new Error("should not run acceptance");
      },
      prepareFinalIntegrationPr: () => {
        throw new Error("should not prepare final PR");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => ({ ok: false, error: "never" }),
        getMergeStatus: () => undefined,
      },
    });
    assert.equal(unauthorized.status, "not_authorized");
    assert.equal(unauthorized.mainBranchMerged, false);

    // Mismatched landingStrategy on an integration-authorized snapshot is also rejected
    const snapshot = makeFrozenSnapshot("spec_integration_branch", "spec-guard");
    const strategyConflict = await runIntegrationBranchMode({
      runId: "run-int-branch-guards",
      store,
      expectedEpoch: 1,
      snapshot,
      landingStrategy: "per_ticket_pr",
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      tickets: [],
      ensureIntegrationBranch: () => {
        throw new Error("should not create branch");
      },
      executeChildTicket: () => {
        throw new Error("should not execute");
      },
      runIntegratedAcceptance: () => {
        throw new Error("should not accept");
      },
      prepareFinalIntegrationPr: () => {
        throw new Error("should not prepare PR");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => ({ ok: false, error: "never" }),
        getMergeStatus: () => undefined,
      },
    });
    assert.equal(strategyConflict.status, "not_authorized");

    const planRes = createIntegrationBranchPlan({ snapshot });
    assertCondition(planRes.ok);

    // 1. Direct child landing on main is forbidden
    const rogueChild = await runIntegrationBranchMode({
      runId: "run-int-branch-guards",
      store,
      expectedEpoch: 1,
      snapshot,
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      tickets: [makeParallelTicket("R-1")],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: () => ({
        status: "merged_to_integration",
        prNumber: 710,
        targetBranch: "main",
        headSha: SHA_HEAD_1,
        landedSha: SHA_LANDED_1,
      }),
      runIntegratedAcceptance: () => {
        throw new Error("must not proceed");
      },
      prepareFinalIntegrationPr: () => {
        throw new Error("must not open main PR");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => ({ ok: false, error: "never" }),
        getMergeStatus: () => undefined,
      },
    });
    assertCondition(rogueChild.status === "direct_default_merge_forbidden");
    assert.equal(rogueChild.mainBranchMerged, false);
    assert.equal(rogueChild.offendingTicketId, "R-1");

    // 2. Premature main merge rejected when a child Ticket is routed to human_queue (unfinished)
    let mergeCalled = false;
    const incomplete = await runIntegrationBranchMode({
      runId: "run-int-branch-guards",
      store,
      expectedEpoch: 1,
      snapshot,
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      tickets: [makeParallelTicket("I-1"), makeParallelTicket("I-2")],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: ({ ticket, targetBranch }) => {
        if (ticket.ticketId === "I-1") {
          return {
            status: "merged_to_integration",
            prNumber: 711,
            targetBranch,
            headSha: SHA_HEAD_1,
            landedSha: SHA_LANDED_1,
          };
        }
        return {
          status: "routed_human",
          reason: "Needs human schema review",
          prNumber: 712,
        };
      },
      runIntegratedAcceptance: () => {
        throw new Error("acceptance must not run while children are unfinished");
      },
      prepareFinalIntegrationPr: () => {
        throw new Error("main PR must not open while children are unfinished");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => {
          mergeCalled = true;
          return { ok: false, error: "never" };
        },
        getMergeStatus: () => undefined,
      },
    });
    assertCondition(incomplete.status === "blocked_incomplete_children");
    assert.equal(incomplete.mainBranchMerged, false);
    assert.deepEqual(incomplete.incompleteTicketIds, ["I-2"]);
    assert.equal(
      incomplete.tickets.find((t) => t.ticketId === "I-2")?.prNumber,
      712,
    );
    assert.equal(mergeCalled, false);

    // Direct call to executeFinalIntegrationMerge with unfinished child MUST also reject
    const directPremature = await executeFinalIntegrationMerge({
      runId: "run-int-branch-guards",
      store,
      expectedEpoch: 1,
      plan: planRes.plan,
      tickets: incomplete.tickets,
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      integrationHeadSha: SHA_LANDED_1,
      breakerState: incomplete.breakerState,
      prepareFinalIntegrationPr: () => {
        throw new Error("should not be called");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => ({ ok: false, error: "never" }),
        getMergeStatus: () => undefined,
      },
    });
    assert.equal(directPremature.status, "blocked_premature_main_merge");
    assert.equal(directPremature.mainBranchMerged, false);

    // 3. Premature main merge rejected when integrated acceptance fails on integration branch
    const failedAcceptance = await runIntegrationBranchMode({
      runId: "run-int-branch-guards",
      store,
      expectedEpoch: 1,
      snapshot,
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      tickets: [makeParallelTicket("A-1")],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: ({ targetBranch }) => ({
        status: "merged_to_integration",
        prNumber: 713,
        targetBranch,
        headSha: SHA_HEAD_1,
        landedSha: SHA_LANDED_1,
      }),
      runIntegratedAcceptance: ({ integrationHeadSha }) => ({
        integratedBaseSha: integrationHeadSha,
        passed: false,
        criteriaEvidence: [
          {
            criterionId: "ac-1",
            passed: false,
            evidenceRef: "evidence/fail.log",
            summary: "Cross-ticket integration test failed",
          },
        ],
        verifiedAt: "2026-12-04T15:11:00Z",
      }),
      prepareFinalIntegrationPr: () => {
        throw new Error("main PR must not open when integrated acceptance failed");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => ({ ok: false, error: "never" }),
        getMergeStatus: () => undefined,
      },
    });
    assertCondition(failedAcceptance.status === "blocked_acceptance_failed");
    assert.equal(failedAcceptance.mainBranchMerged, false);
    assert.equal(
      failedAcceptance.closeout.reason,
      "cross_ticket_acceptance_failed",
    );

    // 4. Final Merge Gate rejection (e.g. CI red) & reconciliation failure (e.g. QUEUED) block main landing
    const finalGateBlocked = await runIntegrationBranchMode({
      runId: "run-int-branch-guards",
      store,
      expectedEpoch: 1,
      snapshot,
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      tickets: [makeParallelTicket("F-1")],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: ({ targetBranch }) => ({
        status: "merged_to_integration",
        prNumber: 714,
        targetBranch,
        headSha: SHA_HEAD_1,
        landedSha: SHA_LANDED_1,
      }),
      runIntegratedAcceptance: ({ integrationHeadSha }) => ({
        integratedBaseSha: integrationHeadSha,
        passed: true,
        criteriaEvidence: [
          {
            criterionId: "ac-1",
            passed: true,
            evidenceRef: "evidence/ok.log",
            summary: "Passed",
          },
        ],
        verifiedAt: "2026-12-04T15:12:00Z",
      }),
      prepareFinalIntegrationPr: ({ integrationHeadSha }) => {
        recordPassingFinalRound(
          store,
          "run-int-branch-guards",
          "spec-integration:spec-guard",
          integrationHeadSha,
        );
        return {
          prNumber: 901,
          round: 1,
          expectedDefaultBranchSha: SHA_BASE_1,
          ci: { mode: "required_checks", requiredChecks: ["ci"] },
          redLine: { policy: defaultRedLinePolicy(), changeset: [] },
          circuitBreakers: [
            {
              active: true,
              scope: "run",
              reason: "Emergency freeze before main merge",
            },
          ],
        };
      },
      remote: {
        getPullRequest: (prNumber) => ({
          prNumber,
          headBranch: "integration/spec-guard",
          headSha: SHA_LANDED_1,
          baseBranch: "main",
          baseRefOid: SHA_BASE_1,
          state: "OPEN",
          mergeable: true,
          checks: [{ name: "ci", conclusion: "success", trustedSource: true }],
        }),
        mergePullRequest: () => ({ ok: false, error: "unreachable" }),
        getMergeStatus: () => undefined,
      },
    });
    assertCondition(finalGateBlocked.status === "final_merge_blocked");
    assert.equal(finalGateBlocked.mainBranchMerged, false);
    assertCondition(finalGateBlocked.mergeResult.status === "rejected");
    assert.equal(finalGateBlocked.mergeResult.code, "circuit_breaker_active");

    // 4b. Final Merge Gate submitted but remote stays QUEUED (not MERGED) -> final_merge_blocked
    const queuedSnapshot = makeFrozenSnapshot(
      "spec_integration_branch",
      "spec-guard-q",
    );
    const finalReconcileQueued = await runIntegrationBranchMode({
      runId: "run-int-branch-guards",
      store,
      expectedEpoch: 1,
      snapshot: queuedSnapshot,
      integrationBranchName: "integration/spec-guard-queued",
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      tickets: [makeParallelTicket("Q-1")],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: ({ targetBranch }) => ({
        status: "merged_to_integration",
        prNumber: 716,
        targetBranch,
        headSha: SHA_HEAD_1,
        landedSha: SHA_BASE_2,
      }),
      runIntegratedAcceptance: ({ integrationHeadSha }) => ({
        integratedBaseSha: integrationHeadSha,
        passed: true,
        criteriaEvidence: [
          {
            criterionId: "ac-1",
            passed: true,
            evidenceRef: "evidence/q1.log",
            summary: "Passed",
          },
        ],
        verifiedAt: "2026-12-04T15:12:30Z",
      }),
      prepareFinalIntegrationPr: ({ integrationHeadSha }) => {
        recordPassingFinalRound(
          store,
          "run-int-branch-guards",
          "spec-integration:spec-guard-q",
          integrationHeadSha,
        );
        return {
          prNumber: 902,
          round: 1,
          expectedDefaultBranchSha: SHA_BASE_1,
          ci: { mode: "required_checks", requiredChecks: ["ci"] },
          redLine: { policy: defaultRedLinePolicy(), changeset: [] },
          circuitBreakers: [],
        };
      },
      reconcileOptions: { maxPolls: 2 },
      remote: {
        getPullRequest: (prNumber) => ({
          prNumber,
          headBranch: "integration/spec-guard-queued",
          headSha: SHA_BASE_2,
          baseBranch: "main",
          baseRefOid: SHA_BASE_1,
          state: "OPEN",
          mergeable: true,
          checks: [{ name: "ci", conclusion: "success", trustedSource: true }],
        }),
        mergePullRequest: () => ({
          ok: true,
          state: "MERGED",
          mergeCommitSha: "44444444444444444444444444444444444444dd",
        }),
        getMergeStatus: (prNumber) => ({
          prNumber,
          state: "QUEUED",
          baseBranch: "main",
          headSha: SHA_BASE_2,
        }),
      },
    });
    assertCondition(finalReconcileQueued.status === "final_merge_blocked");
    assert.equal(finalReconcileQueued.mainBranchMerged, false);
    assert.equal(
      finalReconcileQueued.plan.integrationBranch,
      "integration/spec-guard-queued",
    );
    assert.equal(finalReconcileQueued.reconciliation?.status, "queued");
    assert.equal(finalReconcileQueued.reconciliation?.polls, 2);

    // 4c. Required human item incomplete blocks main merge even when all child tickets landed
    const blockedByHumanItem = await runIntegrationBranchMode({
      runId: "run-int-branch-guards",
      store,
      expectedEpoch: 1,
      snapshot,
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      tickets: [makeParallelTicket("M-1")],
      requiredHumanItems: [
        {
          itemKey: "hq-1",
          title: "Manual DNS cutover",
          reason: "Inherent human action",
          completed: false,
          recoveryEntryPoint: "Complete DNS cutover",
        },
      ],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: ({ targetBranch }) => ({
        status: "merged_to_integration",
        prNumber: 717,
        targetBranch,
        headSha: SHA_HEAD_1,
        landedSha: SHA_LANDED_1,
      }),
      runIntegratedAcceptance: () => {
        throw new Error("should not run acceptance when required human item incomplete");
      },
      prepareFinalIntegrationPr: () => {
        throw new Error("should not open main PR");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => ({ ok: false, error: "never" }),
        getMergeStatus: () => undefined,
      },
    });
    assertCondition(blockedByHumanItem.status === "blocked_incomplete_children");
    assert.deepEqual(blockedByHumanItem.incompleteHumanItemIds, ["hq-1"]);

    // 5. Circuit breaker (ticket & run) and human pause halt integration mode cleanly
    const runHalted = await runIntegrationBranchMode({
      runId: "run-int-branch-guards",
      store,
      expectedEpoch: 1,
      snapshot,
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      tickets: [makeParallelTicket("H-1"), makeParallelTicket("H-2")],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: ({ ticket }) => ({
        status: "circuit_breaker",
        breaker: {
          id: `cb-${ticket.ticketId}`,
          scope: ticket.ticketId === "H-1" ? "ticket" : "run",
          code: "test_cb",
          reason: "Breaker triggered",
          triggeredAt: "2026-12-04T15:13:00Z",
          ticketId: ticket.ticketId,
        },
        prNumber: 715,
      }),
      runIntegratedAcceptance: () => {
        throw new Error("must not run acceptance");
      },
      prepareFinalIntegrationPr: () => {
        throw new Error("must not open main PR");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => ({ ok: false, error: "never" }),
        getMergeStatus: () => undefined,
      },
    });
    assertCondition(runHalted.status === "halted");
    assert.equal(runHalted.mainBranchMerged, false);
    const h1 = runHalted.tickets.find((t) => t.ticketId === "H-1");
    const h2 = runHalted.tickets.find((t) => t.ticketId === "H-2");
    assert.equal(h1?.status, "circuit_breaker");
    assert.equal(h1?.prNumber, 715);
    assert.equal(h2?.status, "pending");

    // Paused checkpoint stops integration-branch mode immediately before dispatching or merging
    await requestHumanPause({
      store,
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
    const pausedInt = await runIntegrationBranchMode({
      runId: "run-int-branch-guards",
      store,
      expectedEpoch: 1,
      snapshot,
      acceptanceCriteria: [{ id: "ac-1", description: "AC 1" }],
      tickets: [makeParallelTicket("P-1")],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: () => {
        throw new Error("should not execute child while paused");
      },
      runIntegratedAcceptance: () => {
        throw new Error("should not run acceptance while paused");
      },
      prepareFinalIntegrationPr: () => {
        throw new Error("should not merge while paused");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => ({ ok: false, error: "never" }),
        getMergeStatus: () => undefined,
      },
    });
    assertCondition(pausedInt.status === "paused");
    assert.equal(pausedInt.mainBranchMerged, false);

    // Direct executeFinalIntegrationMerge also refuses to merge while paused
    const pausedDirectFinal = await executeFinalIntegrationMerge({
      runId: "run-int-branch-guards",
      store,
      expectedEpoch: 1,
      plan: planRes.plan,
      tickets: [],
      acceptanceCriteria: [],
      integrationHeadSha: SHA_LANDED_1,
      breakerState: pausedInt.breakerState,
      prepareFinalIntegrationPr: () => {
        throw new Error("should not prepare PR while paused");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => ({ ok: false, error: "never" }),
        getMergeStatus: () => undefined,
      },
    });
    assert.equal(pausedDirectFinal.status, "paused");
    assert.equal(pausedDirectFinal.mainBranchMerged, false);
  });

  it("handles Merge Queue queued final integration merge for both QUEUED->MERGED and QUEUED->DEQUEUED", async () => {
    const { store } = createTempStore("run-int-branch-mq");
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

    const snapshot = makeFrozenSnapshot("spec_integration_branch", "spec-mq");
    const integrationHeadSha = "55555555555555555555555555555555555555aa";
    const mainLandedSha = "66666666666666666666666666666666666666bb";
    let statusCalls = 0;

    const mergedViaQueue = await runIntegrationBranchMode({
      runId: "run-int-branch-mq",
      store,
      expectedEpoch: 1,
      snapshot,
      landingStrategy: "spec_integration_branch",
      acceptanceCriteria: [{ id: "ac-1", description: "Queue landing works" }],
      tickets: [makeParallelTicket("MQ-1", { acceptanceCriteriaIds: ["ac-1"] })],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: ({ targetBranch }) => ({
        status: "merged_to_integration",
        prNumber: 801,
        targetBranch,
        headSha: SHA_HEAD_1,
        landedSha: integrationHeadSha,
      }),
      runIntegratedAcceptance: ({ integrationHeadSha: headSha }) => ({
        integratedBaseSha: headSha,
        passed: true,
        criteriaEvidence: [
          {
            criterionId: "ac-1",
            passed: true,
            evidenceRef: "evidence/mq-ac1.log",
            summary: "Verified on integration branch",
          },
        ],
        verifiedAt: "2026-12-04T15:20:00Z",
      }),
      prepareFinalIntegrationPr: ({ integrationHeadSha: headSha }) => {
        recordPassingFinalRound(
          store,
          "run-int-branch-mq",
          "spec-integration:spec-mq",
          headSha,
        );
        return {
          prNumber: 950,
          round: 1,
          expectedDefaultBranchSha: SHA_BASE_1,
          ci: { mode: "required_checks", requiredChecks: ["ci"] },
          redLine: { policy: defaultRedLinePolicy(), changeset: [] },
        };
      },
      reconcileOptions: { maxPolls: 3 },
      remote: {
        getPullRequest: (prNumber) => ({
          prNumber,
          headBranch: "integration/spec-mq",
          headSha: integrationHeadSha,
          baseBranch: "main",
          baseRefOid: SHA_BASE_1,
          state: "OPEN",
          mergeable: true,
          checks: [{ name: "ci", conclusion: "success", trustedSource: true }],
        }),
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
    });

    assertCondition(mergedViaQueue.status === "merged_to_default");
    assert.equal(mergedViaQueue.mainBranchMerged, true);
    assert.equal(mergedViaQueue.mergeResult.status, "queued");
    assert.equal(mergedViaQueue.reconciliation.status, "merged");
    assert.equal(mergedViaQueue.mainLandedSha, mainLandedSha);
    assert.equal(statusCalls, 2);
    assert.equal(loadIntentJournal(store).intents[0]?.status, "reconciled");

    // Also verify QUEUED -> DEQUEUED proceeds through reconciliation and settles intent as aborted
    const { store: dqStore } = createTempStore("run-int-branch-mq-dq");
    initCheckpoint(dqStore, { holderId: "coord-primary", tier: "primary" });
    const dqSnapshot = makeFrozenSnapshot("spec_integration_branch", "spec-mq-dq");
    const dqPlan = createIntegrationBranchPlan({ snapshot: dqSnapshot });
    assertCondition(dqPlan.ok);

    const dequeued = await executeFinalIntegrationMerge({
      runId: "run-int-branch-mq-dq",
      store: dqStore,
      expectedEpoch: 1,
      plan: dqPlan.plan,
      tickets: [
        makeParallelTicket("MQ-2", {
          status: "completed",
          deliveryProof: {
            kind: "merged_pr",
            prNumber: 802,
            remoteState: "MERGED",
            landedSha: integrationHeadSha,
          },
        }),
      ],
      acceptanceCriteria: [{ id: "ac-1", description: "Queue dequeue check" }],
      integrationHeadSha,
      breakerState: {
        runHalted: false,
        haltedTicketIds: [],
        disabledCapabilities: [],
        events: [],
      },
      acceptanceReport: {
        integratedBaseSha: integrationHeadSha,
        passed: true,
        criteriaEvidence: [
          {
            criterionId: "ac-1",
            passed: true,
            evidenceRef: "evidence/mq-dq.log",
            summary: "Verified",
          },
        ],
        verifiedAt: "2026-12-04T15:21:00Z",
      },
      prepareFinalIntegrationPr: ({ integrationHeadSha: headSha }) => {
        recordPassingFinalRound(
          dqStore,
          "run-int-branch-mq-dq",
          "spec-integration:spec-mq-dq",
          headSha,
        );
        return {
          prNumber: 951,
          round: 1,
          expectedDefaultBranchSha: SHA_BASE_1,
          ci: { mode: "required_checks", requiredChecks: ["ci"] },
          redLine: { policy: defaultRedLinePolicy(), changeset: [] },
        };
      },
      reconcileOptions: { maxPolls: 2 },
      remote: {
        getPullRequest: (prNumber) => ({
          prNumber,
          headBranch: "integration/spec-mq-dq",
          headSha: integrationHeadSha,
          baseBranch: "main",
          baseRefOid: SHA_BASE_1,
          state: "OPEN",
          mergeable: true,
          checks: [{ name: "ci", conclusion: "success", trustedSource: true }],
        }),
        mergePullRequest: () => ({ ok: true, state: "QUEUED" }),
        getMergeStatus: (prNumber) => ({
          prNumber,
          state: "DEQUEUED",
          baseBranch: "main",
          headSha: integrationHeadSha,
          dequeueReason: "Merge queue check failed on base tip",
        }),
      },
    });

    assertCondition(dequeued.status === "final_merge_blocked");
    assert.equal(dequeued.mainBranchMerged, false);
    assert.equal(dequeued.mergeResult.status, "queued");
    assert.equal(dequeued.reconciliation?.status, "dequeued");
    assert.equal(loadIntentJournal(dqStore).intents[0]?.status, "aborted");
  });

  it("marks cli_capability breaker child tickets as circuit_breaker in integration-branch mode without infinite re-dispatch loops", async () => {
    const { store } = createTempStore("run-int-branch-cli-cap");
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

    const snapshot = makeFrozenSnapshot("spec_integration_branch", "spec-cli-cap");
    const dispatchCounts = new Map<string, number>();

    const result = await runIntegrationBranchMode({
      runId: "run-int-branch-cli-cap",
      store,
      expectedEpoch: 1,
      snapshot,
      landingStrategy: "spec_integration_branch",
      acceptanceCriteria: [
        { id: "ac-1", description: "Child 1" },
        { id: "ac-2", description: "Child 2" },
      ],
      tickets: [
        makeParallelTicket("IC-1", { acceptanceCriteriaIds: ["ac-1"] }),
        makeParallelTicket("IC-2", { acceptanceCriteriaIds: ["ac-2"] }),
      ],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: ({ ticket, targetBranch }) => {
        const count = (dispatchCounts.get(ticket.ticketId) ?? 0) + 1;
        dispatchCounts.set(ticket.ticketId, count);
        if (count > 2) {
          throw new Error(`INFINITE_REDISPATCH_LOOP for ${ticket.ticketId}`);
        }
        if (ticket.ticketId === "IC-1") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: "cb-int-cli-cap",
              scope: "cli_capability",
              code: "cli_trust_blocked",
              cli: "grok",
              reason: "grok CLI trust prompt blocked",
              triggeredAt: "2026-12-04T15:31:00Z",
              ticketId: "IC-1",
            },
            prNumber: 790,
          };
        }
        return {
          status: "merged_to_integration",
          prNumber: 791,
          targetBranch,
          headSha: SHA_HEAD_1,
          landedSha: SHA_LANDED_1,
        };
      },
      runIntegratedAcceptance: () => {
        throw new Error("acceptance must not run while IC-1 is incomplete");
      },
      prepareFinalIntegrationPr: () => {
        throw new Error("main PR must not open while IC-1 is incomplete");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => ({ ok: false, error: "never" }),
        getMergeStatus: () => undefined,
      },
    });

    assertCondition(result.status === "blocked_incomplete_children");
    assert.equal(result.mainBranchMerged, false);
    assert.equal(dispatchCounts.get("IC-1"), 1);
    assert.equal(dispatchCounts.get("IC-2"), 1);
    assert.deepEqual(result.incompleteTicketIds, ["IC-1"]);
    const ic1 = result.tickets.find((t) => t.ticketId === "IC-1");
    assert.equal(ic1?.status, "circuit_breaker");
    assert.equal(ic1?.humanReason, "grok CLI trust prompt blocked");
    assert.equal(ic1?.prNumber, 790);
  });

  it("retries once on healthy Secondary Tier fallback for cli_capability in integration-branch mode and stops cleanly on repeated or unfallbackable breakers", async () => {
    const { store } = createTempStore("run-int-branch-cli-fb");
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

    const snapshot = makeFrozenSnapshot("spec_integration_branch", "spec-cli-fb");
    const dispatchCounts = new Map<string, number>();
    const observedTiers: string[] = [];

    const result = await runIntegrationBranchMode({
      runId: "run-int-branch-cli-fb",
      store,
      expectedEpoch: 1,
      snapshot,
      landingStrategy: "spec_integration_branch",
      roleRoutings: [
        { role: "Implementer", primaryCli: "codex", secondaryCli: "claude" },
        { role: "Verifier", primaryCli: "grok" },
      ],
      acceptanceCriteria: [
        { id: "ac-1", description: "Child 1 fallback" },
        { id: "ac-2", description: "Child 2 repeated" },
        { id: "ac-3", description: "Child 3 blocked" },
      ],
      tickets: [
        makeParallelTicket("IFB-1", {
          acceptanceCriteriaIds: ["ac-1"],
          requiredRoles: ["Implementer"],
        }),
        makeParallelTicket("IFB-2", {
          acceptanceCriteriaIds: ["ac-2"],
          requiredRoles: ["Implementer"],
        }),
        makeParallelTicket("IFB-3", {
          acceptanceCriteriaIds: ["ac-3"],
          requiredRoles: ["Verifier"],
        }),
      ],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: ({ ticket, targetBranch, activeTiers }) => {
        const count = (dispatchCounts.get(ticket.ticketId) ?? 0) + 1;
        dispatchCounts.set(ticket.ticketId, count);
        observedTiers.push(
          `${ticket.ticketId}#${count}:impl=${activeTiers?.Implementer ?? "none"}`,
        );
        if (count > 3) {
          throw new Error(`INFINITE_LOOP for ${ticket.ticketId}`);
        }
        if (ticket.ticketId === "IFB-1" && activeTiers?.Implementer !== "secondary") {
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
          };
        }
        return {
          status: "merged_to_integration",
          prNumber: 795,
          targetBranch,
          headSha: SHA_HEAD_1,
          landedSha: SHA_LANDED_1,
        };
      },
      runIntegratedAcceptance: () => {
        throw new Error("acceptance must not run while IFB-2/IFB-3 are incomplete");
      },
      prepareFinalIntegrationPr: () => {
        throw new Error("main PR must not open while children are incomplete");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => ({ ok: false, error: "never" }),
        getMergeStatus: () => undefined,
      },
    });

    assertCondition(result.status === "blocked_incomplete_children");
    assert.equal(dispatchCounts.get("IFB-1"), 2);
    assert.equal(dispatchCounts.get("IFB-2"), 2);
    assert.equal(dispatchCounts.get("IFB-3"), 1);
    assert.deepEqual(observedTiers, [
      "IFB-1#1:impl=primary",
      "IFB-1#2:impl=secondary",
      "IFB-2#1:impl=secondary",
      "IFB-2#2:impl=secondary",
      "IFB-3#1:impl=secondary",
    ]);
    assert.equal(
      result.tickets.find((t) => t.ticketId === "IFB-1")?.status,
      "completed",
    );
    assert.equal(
      result.tickets.find((t) => t.ticketId === "IFB-2")?.status,
      "circuit_breaker",
    );
    assert.equal(
      result.tickets.find((t) => t.ticketId === "IFB-3")?.status,
      "circuit_breaker",
    );
  });

  it("never auto-merges in integration-branch mode or executeFinalIntegrationMerge under candidate_pr_only or missing merge_pr authorization", async () => {
    const { store } = createTempStore("run-int-branch-lockout");
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

    const candidateOnlySnapshot: FrozenRunSnapshot = {
      ...makeFrozenSnapshot("spec_integration_branch", "spec-cand-only"),
      executionMode: "candidate_pr_only",
      authorizedWrites: ["push_branch", "create_pr"],
    };
    const noMergeAuthSnapshot: FrozenRunSnapshot = {
      ...makeFrozenSnapshot("spec_integration_branch", "spec-no-merge"),
      executionMode: "full_auto",
      authorizedWrites: ["push_branch", "create_pr"],
    };

    const candPlan = createIntegrationBranchPlan({ snapshot: candidateOnlySnapshot });
    assert.equal(candPlan.ok, true);
    if (!candPlan.ok) {
      assert.fail("Expected valid integration branch plan");
    }
    assert.equal(candPlan.plan.executionMode, "candidate_pr_only");
    assert.deepEqual(candPlan.plan.authorizedWrites, ["push_branch", "create_pr"]);
    assert.equal(candPlan.plan.allowAutoMerge, false);

    const noMergePlan = createIntegrationBranchPlan({ snapshot: noMergeAuthSnapshot });
    assert.equal(noMergePlan.ok, true);
    if (!noMergePlan.ok) {
      assert.fail("Expected valid integration branch plan");
    }
    assert.equal(noMergePlan.plan.allowAutoMerge, false);

    // 1. Child landing attempt under candidate_pr_only is refused and routed to Human Queue
    let childMergeCalled = false;
    const childCandidateStop = await runIntegrationBranchMode({
      runId: "run-int-branch-lockout",
      store,
      expectedEpoch: 1,
      snapshot: candidateOnlySnapshot,
      acceptanceCriteria: [{ id: "ac-1", description: "No auto-merge" }],
      tickets: [makeParallelTicket("CL-1", { acceptanceCriteriaIds: ["ac-1"] })],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: ({ targetBranch, allowAutoMerge, executionMode }) => {
        assert.equal(allowAutoMerge, false);
        assert.equal(executionMode, "candidate_pr_only");
        return {
          status: "merged_to_integration",
          prNumber: 810,
          targetBranch,
          headSha: SHA_HEAD_1,
          landedSha: SHA_LANDED_1,
        };
      },
      runIntegratedAcceptance: () => {
        throw new Error("Must not advance past unauthorized child merge");
      },
      prepareFinalIntegrationPr: () => {
        throw new Error("Must not open final PR after unauthorized child merge");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => {
          childMergeCalled = true;
          return { ok: false, error: "must never merge" };
        },
        getMergeStatus: () => undefined,
      },
    });
    assert.equal(childCandidateStop.status, "candidate_pr_only");
    assert.equal(childCandidateStop.mainBranchMerged, false);
    assert.equal(childMergeCalled, false);
    if (
      childCandidateStop.status === "candidate_pr_only" &&
      childCandidateStop.stage === "child_landing"
    ) {
      assert.equal(childCandidateStop.routeToHumanQueue, true);
      assert.equal(childCandidateStop.candidatePrNumber, 810);
      assert.equal(childCandidateStop.offendingTicketId, "CL-1");
      assert.equal(childCandidateStop.landedChildren.length, 0);
      assert.equal(childCandidateStop.integrationHeadSha, SHA_BASE_1);
      assert.equal(childCandidateStop.tickets[0]?.status, "human_queue");
      assert.equal(childCandidateStop.tickets[0]?.prNumber, 810);
    } else {
      assert.fail(`Expected child_landing candidate_pr_only, got ${childCandidateStop.status}`);
    }

    // 2. Child landing attempt without merge_pr authorization returns merge_not_authorized
    const childNoMergeStop = await runIntegrationBranchMode({
      runId: "run-int-branch-lockout",
      store,
      expectedEpoch: 1,
      snapshot: noMergeAuthSnapshot,
      acceptanceCriteria: [{ id: "ac-1", description: "No merge_pr" }],
      tickets: [makeParallelTicket("CL-2", { acceptanceCriteriaIds: ["ac-1"] })],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: ({ targetBranch, allowAutoMerge }) => {
        assert.equal(allowAutoMerge, false);
        return {
          status: "merged_to_integration",
          prNumber: 811,
          targetBranch,
          headSha: SHA_HEAD_1,
          landedSha: SHA_LANDED_1,
        };
      },
      runIntegratedAcceptance: () => {
        throw new Error("Must not advance past unauthorized child merge");
      },
      prepareFinalIntegrationPr: () => {
        throw new Error("Must not open final PR");
      },
      remote: {
        getPullRequest: () => undefined,
        mergePullRequest: () => ({ ok: false, error: "must never merge" }),
        getMergeStatus: () => undefined,
      },
    });
    assert.equal(childNoMergeStop.status, "merge_not_authorized");
    assert.equal(childNoMergeStop.mainBranchMerged, false);

    // 3. runIntegrationBranchMode reaching final merge under candidate_pr_only stops at verified candidate PR #960 without calling mergePullRequest
    let finalMergeCalled = false;
    const finalCandOnly = await runIntegrationBranchMode({
      runId: "run-int-branch-lockout",
      store,
      expectedEpoch: 1,
      snapshot: candidateOnlySnapshot,
      acceptanceCriteria: [{ id: "ac-1", description: "Investigation verified" }],
      tickets: [makeParallelTicket("INV-1", { acceptanceCriteriaIds: ["ac-1"] })],
      ensureIntegrationBranch: ({ integrationBranch, baseSha }) => ({
        branchName: integrationBranch,
        headSha: baseSha,
      }),
      executeChildTicket: () => ({
        status: "closed_investigation",
        verifiedArtifactIds: ["art-1"],
        verifierApproved: true,
      }),
      runIntegratedAcceptance: ({ integrationHeadSha }) => ({
        integratedBaseSha: integrationHeadSha,
        passed: true,
        criteriaEvidence: [
          {
            criterionId: "ac-1",
            passed: true,
            evidenceRef: "evidence/inv-1.log",
            summary: "Verified",
          },
        ],
        verifiedAt: "2026-12-04T16:40:00Z",
      }),
      prepareFinalIntegrationPr: () => ({
        prNumber: 960,
        round: 1,
        expectedDefaultBranchSha: SHA_BASE_1,
        ci: { mode: "required_checks", requiredChecks: ["ci"] },
        redLine: { policy: defaultRedLinePolicy(), changeset: [] },
      }),
      remote: {
        getPullRequest: () => {
          throw new Error("Merge Gate must not inspect/merge PR under candidate_pr_only");
        },
        mergePullRequest: () => {
          finalMergeCalled = true;
          return { ok: false, error: "must never merge" };
        },
        getMergeStatus: () => undefined,
      },
    });
    assert.equal(finalCandOnly.status, "candidate_pr_only");
    assert.equal(finalCandOnly.mainBranchMerged, false);
    assert.equal(finalMergeCalled, false);
    if (
      finalCandOnly.status === "candidate_pr_only" &&
      finalCandOnly.stage === "final_merge"
    ) {
      assert.equal(finalCandOnly.routeToHumanQueue, true);
      assert.equal(finalCandOnly.finalPrNumber, 960);
      assert.equal(finalCandOnly.closeout.canCloseSpec, true);
    } else {
      assert.fail(`Expected final_merge candidate_pr_only, got ${finalCandOnly.status}`);
    }

    // 4. Direct executeFinalIntegrationMerge locks out via plan without merge_pr, via explicit overrides, via degraded capabilityMatrix, and fails closed without auth
    const completedTickets = [
      makeParallelTicket("DONE-1", {
        status: "completed",
        deliveryProof: {
          kind: "merged_pr",
          prNumber: 812,
          remoteState: "MERGED",
          landedSha: SHA_LANDED_1,
        },
      }),
    ];
    const passingReport = {
      integratedBaseSha: SHA_LANDED_1,
      passed: true,
      criteriaEvidence: [
        {
          criterionId: "ac-1",
          passed: true,
          evidenceRef: "evidence/done.log",
          summary: "Verified",
        },
      ],
      verifiedAt: "2026-12-04T16:41:00Z",
    };
    const emptyBreaker = {
      runHalted: false,
      haltedTicketIds: [],
      disabledCapabilities: [],
      events: [],
    };
    const forbiddenRemote = {
      getPullRequest: () => {
        throw new Error("Must never enter Merge Gate when auto-merge is locked out");
      },
      mergePullRequest: () => {
        throw new Error("Must never auto-merge when locked out");
      },
      getMergeStatus: () => undefined,
    };

    const directNoMerge = await executeFinalIntegrationMerge({
      runId: "run-int-branch-lockout",
      store,
      expectedEpoch: 1,
      plan: noMergePlan.plan,
      tickets: completedTickets,
      acceptanceCriteria: [{ id: "ac-1", description: "Done" }],
      integrationHeadSha: SHA_LANDED_1,
      breakerState: emptyBreaker,
      acceptanceReport: passingReport,
      prepareFinalIntegrationPr: () => ({
        prNumber: 961,
        round: 1,
        expectedDefaultBranchSha: SHA_BASE_1,
        ci: { mode: "required_checks", requiredChecks: ["ci"] },
        redLine: { policy: defaultRedLinePolicy(), changeset: [] },
      }),
      remote: forbiddenRemote,
    });
    assert.equal(directNoMerge.status, "merge_not_authorized");
    assert.equal(directNoMerge.mainBranchMerged, false);
    if (directNoMerge.status === "merge_not_authorized") {
      assert.equal(directNoMerge.finalPrNumber, 961);
      assert.equal(directNoMerge.routeToHumanQueue, true);
    }

    // Explicit authorizedWrites without create_pr skips prepareFinalIntegrationPr and omits finalPrNumber
    let prepareCalledWithoutCreatePr = false;
    const directNoCreateOrMerge = await executeFinalIntegrationMerge({
      runId: "run-int-branch-lockout",
      store,
      expectedEpoch: 1,
      plan: noMergePlan.plan,
      authorizedWrites: ["push_branch"],
      tickets: completedTickets,
      acceptanceCriteria: [{ id: "ac-1", description: "Done" }],
      integrationHeadSha: SHA_LANDED_1,
      breakerState: emptyBreaker,
      acceptanceReport: passingReport,
      prepareFinalIntegrationPr: () => {
        prepareCalledWithoutCreatePr = true;
        throw new Error("Must not create PR when create_pr is not authorized");
      },
      remote: forbiddenRemote,
    });
    assert.equal(directNoCreateOrMerge.status, "merge_not_authorized");
    assert.equal(directNoCreateOrMerge.mainBranchMerged, false);
    assert.equal(prepareCalledWithoutCreatePr, false);
    if (directNoCreateOrMerge.status === "merge_not_authorized") {
      assert.equal(directNoCreateOrMerge.finalPrNumber, undefined);
    }

    // Degraded capabilityMatrix on snapshot locks out auto-merge even if executionMode was full_auto
    const nativeMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { CLAUDECODE: "1" } }),
    });
    const degradedSnapshot: FrozenRunSnapshot = {
      ...makeFrozenSnapshot("spec_integration_branch", "spec-degraded-int"),
      capabilityMatrix: nativeMatrix,
    };
    const degradedPlan = createIntegrationBranchPlan({ snapshot: degradedSnapshot });
    assert.equal(degradedPlan.ok, true);
    if (!degradedPlan.ok) {
      assert.fail("Expected valid degraded plan");
    }
    assert.equal(degradedPlan.plan.allowAutoMerge, false);

    const directDegraded = await executeFinalIntegrationMerge({
      runId: "run-int-branch-lockout",
      store,
      expectedEpoch: 1,
      plan: degradedPlan.plan,
      snapshot: degradedSnapshot,
      tickets: completedTickets,
      acceptanceCriteria: [{ id: "ac-1", description: "Done" }],
      integrationHeadSha: SHA_LANDED_1,
      breakerState: emptyBreaker,
      acceptanceReport: passingReport,
      prepareFinalIntegrationPr: () => ({
        prNumber: 962,
        round: 1,
        expectedDefaultBranchSha: SHA_BASE_1,
        ci: { mode: "required_checks", requiredChecks: ["ci"] },
        redLine: { policy: defaultRedLinePolicy(), changeset: [] },
      }),
      remote: forbiddenRemote,
    });
    assert.equal(directDegraded.status, "candidate_pr_only");
    assert.equal(directDegraded.mainBranchMerged, false);
    if (directDegraded.status === "candidate_pr_only") {
      assert.equal(directDegraded.finalPrNumber, 962);
    }

    // Raw manually constructed plan without authorizedWrites fails closed (merge_not_authorized)
    const rawUnauthResult = await executeFinalIntegrationMerge({
      runId: "run-int-branch-lockout",
      store,
      expectedEpoch: 1,
      plan: {
        landingStrategy: "spec_integration_branch",
        specId: "spec-raw",
        defaultBranch: "main",
        defaultBaseSha: SHA_BASE_1,
        integrationBranch: "integration/spec-raw",
        allowDirectChildLandingToDefaultBranch: false,
      },
      tickets: completedTickets,
      acceptanceCriteria: [{ id: "ac-1", description: "Done" }],
      integrationHeadSha: SHA_LANDED_1,
      breakerState: emptyBreaker,
      acceptanceReport: passingReport,
      prepareFinalIntegrationPr: () => {
        throw new Error("Should not create PR without authorizedWrites");
      },
      remote: forbiddenRemote,
    });
    assert.equal(rawUnauthResult.status, "merge_not_authorized");
    assert.equal(rawUnauthResult.mainBranchMerged, false);
  });

  it("forwards integrationHeadSha as expectedHeadSha to reconcileRemoteMerge in executeFinalIntegrationMerge so only the matching pending merge intent settles", async () => {
    const runId = "run-int-branch-reconcile-sha";
    const { store } = createTempStore(runId);
    initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

    const snapshot = makeFrozenSnapshot("spec_integration_branch", "spec-sha");
    const planResult = createIntegrationBranchPlan({ snapshot });
    assertCondition(planResult.ok);

    const staleHeadSha = "9999999999999999999999999999999999999999";
    const integrationHeadSha = "cccccccccccccccccccccccccccccccccccccccc";
    const mainLandedSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

    // Seed an unrelated stale pending merge_pr intent for PR #970 with an older head SHA
    await assert.rejects(
      () =>
        executeIdempotentWrite({
          store,
          expectedEpoch: 1,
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

    const result = await executeFinalIntegrationMerge({
      runId,
      store,
      expectedEpoch: 1,
      plan: planResult.plan,
      snapshot,
      tickets: [
        makeParallelTicket("S-1", {
          status: "completed",
          deliveryProof: {
            kind: "merged_pr",
            prNumber: 810,
            remoteState: "MERGED",
            landedSha: integrationHeadSha,
          },
        }),
      ],
      acceptanceCriteria: [{ id: "ac-1", description: "SHA-bound reconcile" }],
      integrationHeadSha,
      breakerState: {
        runHalted: false,
        haltedTicketIds: [],
        disabledCapabilities: [],
        events: [],
      },
      acceptanceReport: {
        integratedBaseSha: integrationHeadSha,
        passed: true,
        criteriaEvidence: [
          {
            criterionId: "ac-1",
            passed: true,
            evidenceRef: "evidence/sha-ac1.log",
            summary: "Verified",
          },
        ],
        verifiedAt: "2026-12-05T13:10:00Z",
      },
      prepareFinalIntegrationPr: ({ integrationHeadSha: headSha }) => {
        recordPassingFinalRound(
          store,
          runId,
          "spec-integration:spec-sha",
          headSha,
        );
        return {
          prNumber: 970,
          round: 1,
          expectedDefaultBranchSha: SHA_BASE_1,
          ci: { mode: "required_checks", requiredChecks: ["ci"] },
          redLine: { policy: defaultRedLinePolicy(), changeset: [] },
        };
      },
      reconcileOptions: { maxPolls: 2 },
      remote: {
        getPullRequest: (prNumber) => ({
          prNumber,
          headBranch: "integration/spec-sha",
          headSha: integrationHeadSha,
          baseBranch: "main",
          baseRefOid: SHA_BASE_1,
          state: "OPEN",
          mergeable: true,
          checks: [{ name: "ci", conclusion: "success", trustedSource: true }],
        }),
        mergePullRequest: () => ({ ok: true, state: "QUEUED" }),
        getMergeStatus: (prNumber) => ({
          prNumber,
          state: "MERGED",
          baseBranch: "main",
          headSha: integrationHeadSha,
          mergeCommitSha: mainLandedSha,
        }),
      },
    });

    assertCondition(result.status === "merged_to_default");
    assert.equal(result.mainLandedSha, mainLandedSha);

    const mergeIntents = loadIntentJournal(store).intents.filter(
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
        entry.precondition.matchHeadCommit === integrationHeadSha,
    );
    assert.equal(approvedIntent?.status, "reconciled");
    assert.equal(staleIntent?.status, "pending");
  });
});
