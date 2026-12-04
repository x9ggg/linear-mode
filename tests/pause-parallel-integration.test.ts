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
import { computeSpecSnapshotHash } from "../src/preflight/gate.ts";
import {
  bumpLeaseEpoch,
  type CheckpointStore,
  createCheckpointStore,
  initCheckpoint,
  loadCheckpoint,
  StaleLeaseEpochError,
  withLeaseWrite,
} from "../src/state/checkpoint.ts";
import { executeIdempotentWrite } from "../src/state/intents.ts";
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
});
