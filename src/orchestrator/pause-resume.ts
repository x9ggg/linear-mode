import { isNonEmptyString } from "../domain/guards.ts";
import { computeSpecSnapshotHash } from "../preflight/gate.ts";
import {
  type HumanDriftConfirmation,
  type InFlightOperationReport,
  type LandedOperationSummary,
  type PauseBaselineSnapshot,
  type PauseDriftItem,
  type PauseDriftKind,
  type PauseInitiator,
  type PauseReconcileReport,
  type PersistedHumanPauseState,
  type RecordedTicketState,
  type RunCheckpoint,
  type RunControlPlane,
} from "../state/checkpoint.ts";
import {
  type PendingIntent,
  type PendingIntentRecord,
} from "../state/intents.ts";

const PAUSE_LOCK_HOLDER = "pause-resume-controller";

export type {
  HumanDriftConfirmation,
  InFlightOperationReport,
  LandedOperationSummary,
  PauseBaselineSnapshot,
  PauseDriftItem,
  PauseDriftKind,
  PauseInitiator,
  PauseReconcileReport,
  PersistedHumanPauseState,
  RecordedTicketState,
};

export interface ActiveSubagentOperation {
  readonly operationId: string;
  readonly role: string;
  readonly ticketId: string;
  readonly seat: string;
  readonly paneId?: string;
  readonly abortAuthorized: boolean;
}

export interface AbortOperationResult {
  readonly aborted: boolean;
  readonly detail: string;
}

export interface PauseOperationController {
  listActiveSubagents():
    | readonly ActiveSubagentOperation[]
    | Promise<readonly ActiveSubagentOperation[]>;
  abortSubagent?(
    operation: ActiveSubagentOperation,
  ): AbortOperationResult | Promise<AbortOperationResult>;
  abortPendingIntent?(
    intent: PendingIntent,
  ): AbortOperationResult | Promise<AbortOperationResult>;
}

export interface RequestHumanPauseInput {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly initiator: PauseInitiator;
  readonly message: string;
  readonly baseline: PauseBaselineSnapshot;
  readonly controller?: PauseOperationController;
  readonly holderId?: string;
  readonly nowMs?: number;
}

export type RequestHumanPauseRejectionCode =
  | "non_human_pause_forbidden"
  | "empty_pause_message"
  | "invalid_baseline"
  | "run_already_terminal"
  | "run_not_paused"
  | "pause_conflict";

export type RequestHumanPauseResult =
  | {
      readonly accepted: true;
      readonly alreadyPaused: boolean;
      readonly pauseId: string;
      readonly checkpoint: RunCheckpoint;
      readonly blockNewDispatches: true;
      readonly blockNewMerges: true;
      readonly lastLandedOperation?: LandedOperationSummary;
      readonly landedOperations: readonly LandedOperationSummary[];
      readonly abortedOperations: readonly InFlightOperationReport[];
      readonly stillInFlightOperations: readonly InFlightOperationReport[];
    }
  | {
      readonly accepted: false;
      readonly code: RequestHumanPauseRejectionCode;
      readonly reason: string;
    };

export interface ReconcileBeforeResumeInput {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly liveSpecContent: string;
  readonly liveBaseSha: string;
  readonly liveTickets: readonly RecordedTicketState[];
  readonly holderId?: string;
}

export type PauseReconcileResult =
  | {
      readonly ok: true;
      readonly report: PauseReconcileReport;
      readonly checkpoint: RunCheckpoint;
    }
  | {
      readonly ok: false;
      readonly code:
        | "invalid_reconcile_input"
        | "run_not_paused"
        | "reconcile_conflict";
      readonly reason: string;
    };

export interface ResumeAfterReconcileInput {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly reconcileId?: string;
  readonly humanConfirmation?: HumanDriftConfirmation;
  readonly holderId?: string;
  readonly nowMs?: number;
}

export type ResumeAfterReconcileResult =
  | {
      readonly resumed: true;
      readonly checkpoint: RunCheckpoint;
      readonly acknowledgedDrifts: readonly PauseDriftItem[];
      readonly updatedBaseline: PauseBaselineSnapshot;
    }
  | {
      readonly resumed: false;
      readonly code:
        | "run_not_paused"
        | "reconcile_required"
        | "drift_confirmation_required";
      readonly reason: string;
      readonly drifts?: readonly PauseDriftItem[];
      readonly unconfirmedDrifts: readonly PauseDriftItem[];
    };

function isValidBaseline(baseline: PauseBaselineSnapshot): boolean {
  return (
    isNonEmptyString(baseline.specId) &&
    isNonEmptyString(baseline.specSnapshotHash) &&
    isNonEmptyString(baseline.baseBranch) &&
    isNonEmptyString(baseline.baseSha)
  );
}

function validatePauseInput(
  input: RequestHumanPauseInput,
): Extract<RequestHumanPauseResult, { readonly accepted: false }> | undefined {
  if (input.initiator !== "human") {
    return {
      accepted: false,
      code: "non_human_pause_forbidden",
      reason: `Pause rejected for initiator "${input.initiator}": only active human intervention may pause Linear Mode`,
    };
  }
  if (!isNonEmptyString(input.message)) {
    return {
      accepted: false,
      code: "empty_pause_message",
      reason: "Human pause intervention requires a non-empty message",
    };
  }
  if (!isValidBaseline(input.baseline)) {
    return {
      accepted: false,
      code: "invalid_baseline",
      reason:
        "Pause baseline requires non-empty specId, specSnapshotHash, baseBranch, and baseSha",
    };
  }
  return undefined;
}

function collectLandedOperations(
  intents: readonly PendingIntentRecord[],
): readonly LandedOperationSummary[] {
  const landed: LandedOperationSummary[] = [];
  for (const intent of intents) {
    if (intent.status === "committed" || intent.status === "reconciled") {
      landed.push({
        idempotencyKey: intent.idempotencyKey,
        kind: intent.kind,
        status: intent.status,
        settledAt: intent.updatedAt,
        remoteRef: intent.remoteRef,
      });
    }
  }
  return landed;
}

async function inspectPendingIntents(
  intents: readonly PendingIntentRecord[],
  controller: PauseOperationController | undefined,
): Promise<readonly InFlightOperationReport[]> {
  const reports: InFlightOperationReport[] = [];
  for (const intent of intents) {
    if (intent.status !== "pending") {
      continue;
    }
    const description = `${intent.kind} (${intent.idempotencyKey})`;
    if (controller?.abortPendingIntent !== undefined) {
      const outcome = await controller.abortPendingIntent(intent);
      reports.push({
        operationId: intent.idempotencyKey,
        category: "pending_intent",
        description,
        abortAuthorized: true,
        status: outcome.aborted ? "aborted" : "in_flight",
        detail: outcome.detail,
      });
      continue;
    }
    reports.push({
      operationId: intent.idempotencyKey,
      category: "pending_intent",
      description,
      abortAuthorized: false,
      status: "in_flight",
      detail:
        "In-flight external write cannot be aborted blindly; reconcile remote state before replay",
    });
  }
  return reports;
}

async function inspectActiveSubagents(
  controller: PauseOperationController | undefined,
): Promise<readonly InFlightOperationReport[]> {
  if (controller === undefined) {
    return [];
  }
  const subagents = await controller.listActiveSubagents();
  const reports: InFlightOperationReport[] = [];
  for (const op of subagents) {
    const description = `${op.role} (${op.seat}) on ${op.ticketId}`;
    if (op.abortAuthorized && controller.abortSubagent !== undefined) {
      const outcome = await controller.abortSubagent(op);
      reports.push({
        operationId: op.operationId,
        category: "active_subagent",
        description,
        abortAuthorized: true,
        status: outcome.aborted ? "aborted" : "in_flight",
        detail: outcome.detail,
      });
      continue;
    }
    reports.push({
      operationId: op.operationId,
      category: "active_subagent",
      description,
      abortAuthorized: false,
      status: "in_flight",
      detail: "Subagent is not authorized for automatic abort",
    });
  }
  return reports;
}

async function gatherPauseOperations(
  intents: readonly PendingIntentRecord[],
  controller: PauseOperationController | undefined,
): Promise<{
  readonly landedOperations: readonly LandedOperationSummary[];
  readonly lastLandedOperation?: LandedOperationSummary;
  readonly allInFlightReports: readonly InFlightOperationReport[];
  readonly abortedOperations: readonly InFlightOperationReport[];
  readonly stillInFlightOperations: readonly InFlightOperationReport[];
}> {
  const landedOperations = collectLandedOperations(intents);
  const lastLandedOperation = landedOperations[landedOperations.length - 1];
  const pendingReports = await inspectPendingIntents(intents, controller);
  const subagentReports = await inspectActiveSubagents(controller);
  const allInFlightReports = [...subagentReports, ...pendingReports];
  return {
    landedOperations,
    ...(lastLandedOperation !== undefined ? { lastLandedOperation } : {}),
    allInFlightReports,
    abortedOperations: allInFlightReports.filter(
      (entry) => entry.status === "aborted",
    ),
    stillInFlightOperations: allInFlightReports.filter(
      (entry) => entry.status === "in_flight",
    ),
  };
}

export async function requestHumanPause(
  input: RequestHumanPauseInput,
): Promise<RequestHumanPauseResult> {
  const validationError = validatePauseInput(input);
  if (validationError !== undefined) {
    return validationError;
  }

  const { holderId = PAUSE_LOCK_HOLDER } = input;
  const begin = input.controlPlane.lifecycle.humanPause.begin({
    expectedEpoch: input.expectedEpoch,
    holderId,
    message: input.message,
    baseline: input.baseline,
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  });
  if (!begin.accepted) {
    return {
      accepted: false,
      code: begin.code,
      reason: begin.reason,
    };
  }

  const ops = await gatherPauseOperations(
    begin.journal.intents,
    input.controller,
  );
  const recorded = input.controlPlane.lifecycle.humanPause.recordOperations({
    expectedEpoch: input.expectedEpoch,
    holderId,
    pauseId: begin.pauseId,
    pauseSeq: begin.pauseState.pauseSeq,
    ...(ops.lastLandedOperation !== undefined
      ? { lastLandedOperation: ops.lastLandedOperation }
      : {}),
    inFlightOperations: ops.allInFlightReports,
  });
  if (!recorded.ok) {
    return {
      accepted: false,
      code: recorded.code,
      reason: recorded.reason,
    };
  }

  return {
    accepted: true,
    alreadyPaused: begin.alreadyPaused,
    pauseId: begin.pauseId,
    checkpoint: recorded.checkpoint,
    blockNewDispatches: true,
    blockNewMerges: true,
    ...(ops.lastLandedOperation !== undefined
      ? { lastLandedOperation: ops.lastLandedOperation }
      : {}),
    landedOperations: ops.landedOperations,
    abortedOperations: ops.abortedOperations,
    stillInFlightOperations: ops.stillInFlightOperations,
  };
}

export function reconcileBeforeResume(
  input: ReconcileBeforeResumeInput,
): PauseReconcileResult {
  if (
    !isNonEmptyString(input.liveSpecContent) ||
    !isNonEmptyString(input.liveBaseSha)
  ) {
    return {
      ok: false,
      code: "invalid_reconcile_input",
      reason: "Reconcile requires non-empty liveSpecContent and liveBaseSha",
    };
  }

  const { holderId = PAUSE_LOCK_HOLDER } = input;
  const liveSpecSnapshotHash = computeSpecSnapshotHash(input.liveSpecContent);
  const liveTickets: RecordedTicketState[] = input.liveTickets.map((ticket) => ({
    ...ticket,
    labels: Array.from(new Set(ticket.labels ?? [])).sort(),
  }));
  return input.controlPlane.lifecycle.humanPause.reconcile({
    expectedEpoch: input.expectedEpoch,
    holderId,
    liveSpecSnapshotHash,
    liveBaseSha: input.liveBaseSha,
    liveTickets,
  });
}

export function resumeAfterReconcile(
  input: ResumeAfterReconcileInput,
): ResumeAfterReconcileResult {
  const { holderId = PAUSE_LOCK_HOLDER } = input;
  return input.controlPlane.lifecycle.humanPause.resume({
    expectedEpoch: input.expectedEpoch,
    holderId,
    ...(input.reconcileId !== undefined
      ? { reconcileId: input.reconcileId }
      : {}),
    ...(input.humanConfirmation !== undefined
      ? { humanConfirmation: input.humanConfirmation }
      : {}),
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  });
}
