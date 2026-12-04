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
  isRunPaused,
  type PauseBaselineSnapshot,
  type PauseOperationController,
  reconcileBeforeResume,
  requestHumanPause,
  resumeAfterReconcile,
} from "../src/orchestrator/pause-resume.ts";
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
