import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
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
  createCheckpointStore,
  initCheckpoint,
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
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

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
        state: "MERGED",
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
    assert.equal(routineAttempt.accepted, false);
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
    assert.equal(emptyAttempt.accepted, false);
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

    assert.equal(paused.accepted, true);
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
    const persistedPause = paused.checkpoint.metadata.humanPause as {
      readonly lastLandedOperation?: { readonly kind: string };
    };
    assert.equal(persistedPause.lastLandedOperation?.kind, "merge_pr");

    // Repeating human pause is idempotent and preserves original pause baseline
    const repeated = await requestHumanPause({
      store,
      expectedEpoch: 1,
      initiator: "human",
      message: "Second pause ping",
      baseline: { ...baseline, baseSha: SHA_BASE_2 },
    });
    assert.equal(repeated.accepted, true);
    assert.equal(repeated.alreadyPaused, true);

    // Merge Gate immediately refuses merges while checkpoint is paused
    openReviewRound({
      store,
      expectedEpoch: 1,
      runId: "run-pause-1",
      ticketId: "T-2",
      round: 1,
      headSha: SHA_HEAD_1,
      requiredSeats: [{ seatId: "rev-1", role: "Reviewer" }],
      policyVersion: "v1",
    });
    recordSeatVerdict({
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
    assert.equal(mergeGate.allowed, false);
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
    assert.equal(pauseRes.accepted, true);

    // Blind resume without running Reconcile MUST be rejected
    const blindResume = resumeAfterReconcile({
      store,
      expectedEpoch: 1,
    });
    assert.equal(blindResume.resumed, false);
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

    assert.equal(reconcile.ok, true);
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
    assert.equal(unconfirmedResume.resumed, false);
    assert.equal(unconfirmedResume.code, "drift_confirmation_required");
    assert.equal(unconfirmedResume.unconfirmedDrifts.length, 5);
    assert.equal(isRunPaused(store), true);

    // Attempt resume with only partial drift confirmation -> still rejected
    const partialResume = resumeAfterReconcile({
      store,
      expectedEpoch: 1,
      reconcileId: reconcile.report.reconcileId,
      humanConfirmation: {
        confirmed: true,
        confirmedDriftIds: [reconcile.report.drifts[0]!.driftId],
      },
    });
    assert.equal(partialResume.resumed, false);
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
    assert.equal(confirmedResume.resumed, true);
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
    assert.equal(reconcile.ok, true);
    assert.equal(reconcile.report.hasDrift, false);
    assert.equal(reconcile.report.requiresHumanConfirmation, false);
    assert.equal(reconcile.report.drifts.length, 0);

    const resumed = resumeAfterReconcile({
      store,
      expectedEpoch: 1,
      reconcileId: reconcile.report.reconcileId,
    });
    assert.equal(resumed.resumed, true);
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
    assert.equal(badBaseline.accepted, false);
    assert.equal(badBaseline.code, "invalid_baseline");

    // Reconcile & resume rejected while run is still running
    const recNotPaused = reconcileBeforeResume({
      store,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: [],
    });
    assert.equal(recNotPaused.ok, false);
    assert.equal(recNotPaused.code, "run_not_paused");

    const resNotPaused = resumeAfterReconcile({
      store,
      expectedEpoch: 1,
    });
    assert.equal(resNotPaused.resumed, false);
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
    assert.equal(pauseRes.accepted, true);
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
    assert.equal(badRec.ok, false);
    assert.equal(badRec.code, "invalid_reconcile_input");

    // Reconcile with single drift verifies hasDrift & requiresHumanConfirmation at boundary (=1)
    const rec = reconcileBeforeResume({
      store,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_2,
      liveTickets: [{ ticketId: "T-1", status: "pending" }],
    });
    assert.equal(rec.ok, true);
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
    assert.equal(wrongId.resumed, false);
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
    assert.equal(declined.resumed, false);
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

    // Checkpoint paused externally without humanPause metadata cannot run human reconcile
    withLeaseWrite(store, 2, (current) => ({
      ...current,
      status: "paused",
      metadata: { humanPause: {} },
    }));
    const recNoHumanPause = reconcileBeforeResume({
      store,
      expectedEpoch: 2,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: [],
    });
    assert.equal(recNoHumanPause.ok, false);
    assert.equal(recNoHumanPause.code, "run_not_paused");

    // Terminal run cannot be paused
    withLeaseWrite(store, 2, (current) => ({ ...current, status: "completed" }));
    const terminalPause = await requestHumanPause({
      store,
      expectedEpoch: 2,
      initiator: "human",
      message: "Too late",
      baseline,
    });
    assert.equal(terminalPause.accepted, false);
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
    assert.equal(pause1.accepted, true);
    assert.equal(pause1.pauseId, "pause-1-1");

    const rec1 = reconcileBeforeResume({
      store,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assert.equal(rec1.ok, true);
    assert.equal(rec1.report.reconcileId, "reconcile-1-1");

    const rec2 = reconcileBeforeResume({
      store,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assert.equal(rec2.ok, true);
    assert.equal(rec2.report.reconcileId, "reconcile-1-2");

    const resumed1 = resumeAfterReconcile({
      store,
      expectedEpoch: 1,
      reconcileId: rec2.report.reconcileId,
    });
    assert.equal(resumed1.resumed, true);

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
    assert.equal(pause2.accepted, true);
    assert.equal(pause2.pauseId, "pause-1-2");

    const rec3 = reconcileBeforeResume({
      store: reloadedStore,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assert.equal(rec3.ok, true);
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
    assert.equal(pause8.accepted, true);
    assert.equal(pause8.pauseId, "pause-1-8");

    const rec5 = reconcileBeforeResume({
      store: seededStore,
      expectedEpoch: 1,
      liveSpecContent: specText,
      liveBaseSha: SHA_BASE_1,
      liveTickets: baseline.tickets,
    });
    assert.equal(rec5.ok, true);
    assert.equal(rec5.report.reconcileId, "reconcile-1-5");

    // Corrupt nested persisted arrays/fields in metadata.humanPause are rejected safely (never trusted via blind cast)
    const validHumanPause = loadCheckpoint(seededStore).metadata.humanPause as Record<
      string,
      unknown
    >;
    const validReconcile = validHumanPause.lastReconcile as Record<string, unknown>;
    const corruptHumanPauseVariants: readonly Record<string, unknown>[] = [
      { ...validHumanPause, initiator: "agent" },
      { ...validHumanPause, message: "" },
      { ...validHumanPause, pausedAt: "" },
      { ...validHumanPause, pausedAtEpoch: 0 },
      { ...validHumanPause, pauseSeq: 0 },
      { ...validHumanPause, reconcileSeq: -1 },
      { ...validHumanPause, baseline: null },
      { ...validHumanPause, baseline: { ...baseline, baseSha: "" } },
      { ...validHumanPause, baseline: { ...baseline, tickets: "not-array" } },
      { ...validHumanPause, baseline: { ...baseline, tickets: [null] } },
      { ...validHumanPause, baseline: { ...baseline, tickets: [{ ticketId: "", status: "pending" }] } },
      { ...validHumanPause, baseline: { ...baseline, tickets: [{ ticketId: "T-1", status: "pending", issueState: "BOGUS" }] } },
      { ...validHumanPause, baseline: { ...baseline, tickets: [{ ticketId: "T-1", status: "pending", labels: [123] }] } },
      { ...validHumanPause, baseline: { ...baseline, tickets: [{ ticketId: "T-1", status: "pending", landedSha: 42 }] } },
      { ...validHumanPause, inFlightOperations: "not-array" },
      { ...validHumanPause, inFlightOperations: [null] },
      { ...validHumanPause, inFlightOperations: [{ operationId: "", category: "pending_intent", description: "d", abortAuthorized: false, status: "in_flight", detail: "x" }] },
      { ...validHumanPause, inFlightOperations: [{ operationId: "op1", category: "bad", description: "d", abortAuthorized: false, status: "in_flight", detail: "x" }] },
      { ...validHumanPause, inFlightOperations: [{ operationId: "op1", category: "pending_intent", description: "d", abortAuthorized: "no", status: "in_flight", detail: "x" }] },
      { ...validHumanPause, inFlightOperations: [{ operationId: "op1", category: "pending_intent", description: "d", abortAuthorized: false, status: "bad", detail: "x" }] },
      { ...validHumanPause, inFlightOperations: [{ operationId: "op1", category: "pending_intent", description: "d", abortAuthorized: false, status: "in_flight", detail: 42 }] },
      { ...validHumanPause, lastReconcile: "bad" },
      { ...validHumanPause, lastReconcile: { ...validReconcile, reconcileId: "" } },
      { ...validHumanPause, lastReconcile: { ...validReconcile, hasDrift: "yes" } },
      { ...validHumanPause, lastReconcile: { ...validReconcile, drifts: [null] } },
      { ...validHumanPause, lastReconcile: { ...validReconcile, drifts: [{ driftId: "d", kind: "bogus", subjectId: "s", expected: "e", actual: "a", summary: "x" }] } },
      { ...validHumanPause, lastReconcile: { ...validReconcile, drifts: [{ driftId: "d", kind: "spec_modified", subjectId: "s", expected: 1, actual: "a", summary: "x" }] } },
      { ...validHumanPause, lastReconcile: { ...validReconcile, liveBaseline: null } },
      { ...validHumanPause, lastReconcile: { ...validReconcile, unreconciledPendingIntentKeys: [42] } },
      { ...validHumanPause, resumedAt: "" },
      { ...validHumanPause, confirmedDriftIds: [42] },
      { ...validHumanPause, lastLandedOperation: "bad" },
      { ...validHumanPause, lastLandedOperation: { idempotencyKey: "k", kind: "bad", status: "committed", settledAt: "t", remoteRef: {} } },
    ];

    for (const [idx, corrupt] of corruptHumanPauseVariants.entries()) {
      withLeaseWrite(seededStore, 1, (current) => ({
        ...current,
        status: "paused",
        metadata: { humanPause: corrupt },
      }));
      const badResume = resumeAfterReconcile({
        store: seededStore,
        expectedEpoch: 1,
      });
      assert.equal(badResume.resumed, false, `Expected corrupt variant #${idx} rejected`);
      assert.equal(badResume.code, "run_not_paused", `Expected run_not_paused for #${idx}`);
    }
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
    assert.equal(p3?.status, "completed");
    assert.equal(isUpstreamDependencySatisfied(p3!), true);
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
  openReviewRound({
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
  recordSeatVerdict({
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
  recordSeatVerdict({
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
}

describe("ADR-0002 all-or-nothing Spec integration branch mode", () => {
  it("activates ONLY when Startup Gate explicitly authorizes spec_integration_branch and validates integration branch naming", () => {
    const perTicketSnapshot = makeFrozenSnapshot("per_ticket_pr");
    const rejectedDefault = createIntegrationBranchPlan({
      snapshot: perTicketSnapshot,
    });
    assert.equal(rejectedDefault.ok, false);
    assert.equal(rejectedDefault.code, "integration_branch_mode_not_authorized");

    const integrationSnapshot = makeFrozenSnapshot("spec_integration_branch", "Spec #42");
    const mismatchedStrategy = createIntegrationBranchPlan({
      snapshot: integrationSnapshot,
      landingStrategy: "per_ticket_pr",
    });
    assert.equal(mismatchedStrategy.ok, false);
    assert.equal(mismatchedStrategy.code, "integration_branch_mode_not_authorized");

    const sameAsMain = createIntegrationBranchPlan({
      snapshot: integrationSnapshot,
      integrationBranchName: "main",
    });
    assert.equal(sameAsMain.ok, false);
    assert.equal(sameAsMain.code, "invalid_integration_branch_name");

    const blankName = createIntegrationBranchPlan({
      snapshot: integrationSnapshot,
      integrationBranchName: "   ",
    });
    assert.equal(blankName.ok, false);
    assert.equal(blankName.code, "invalid_integration_branch_name");

    const validDefault = createIntegrationBranchPlan({
      snapshot: integrationSnapshot,
      landingStrategy: "spec_integration_branch",
    });
    assert.equal(validDefault.ok, true);
    assert.equal(validDefault.plan.landingStrategy, "spec_integration_branch");
    assert.equal(validDefault.plan.defaultBranch, "main");
    assert.equal(validDefault.plan.integrationBranch, "integration/spec-42");
    assert.equal(validDefault.plan.allowDirectChildLandingToDefaultBranch, false);

    const validCustom = createIntegrationBranchPlan({
      snapshot: integrationSnapshot,
      integrationBranchName: "integration/custom-all-or-nothing",
    });
    assert.equal(validCustom.ok, true);
    assert.equal(
      validCustom.plan.integrationBranch,
      "integration/custom-all-or-nothing",
    );

    const symbolOnlySpec = createIntegrationBranchPlan({
      snapshot: makeFrozenSnapshot("spec_integration_branch", "###"),
    });
    assert.equal(symbolOnlySpec.ok, true);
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

    assert.equal(result.status, "merged_to_default");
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
    assert.equal(planRes.ok, true);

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
    assert.equal(rogueChild.status, "direct_default_merge_forbidden");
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
    assert.equal(incomplete.status, "blocked_incomplete_children");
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
    assert.equal(failedAcceptance.status, "blocked_acceptance_failed");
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
    assert.equal(finalGateBlocked.status, "final_merge_blocked");
    assert.equal(finalGateBlocked.mainBranchMerged, false);
    assert.equal(finalGateBlocked.mergeResult?.status, "rejected");
    assert.equal(
      finalGateBlocked.mergeResult?.status === "rejected"
        ? finalGateBlocked.mergeResult.code
        : undefined,
      "circuit_breaker_active",
    );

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
    assert.equal(finalReconcileQueued.status, "final_merge_blocked");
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
    assert.equal(blockedByHumanItem.status, "blocked_incomplete_children");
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
    assert.equal(runHalted.status, "halted");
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
    assert.equal(pausedInt.status, "paused");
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

    assert.equal(mergedViaQueue.status, "merged_to_default");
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
    assert.equal(dqPlan.ok, true);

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

    assert.equal(dequeued.status, "final_merge_blocked");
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

    assert.equal(result.status, "blocked_incomplete_children");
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

    assert.equal(result.status, "blocked_incomplete_children");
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
});
