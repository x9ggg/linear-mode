import {
  hasNonEmptyStrings,
  isEnumString,
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainRecord,
  isPositiveInteger,
} from "../../domain/guards.ts";
import {
  type ExternalWriteKind,
  type IntentJournal,
  isValidRemoteArtifactRef,
  type RemoteArtifactRef,
} from "../intents.ts";
import {
  CheckpointValidationError,
  type RunCheckpoint,
} from "./errors.ts";

const VALID_ISSUE_STATES = new Set<string>(["OPEN", "CLOSED"]);
const VALID_IN_FLIGHT_CATEGORIES = new Set<string>([
  "pending_intent",
  "active_subagent",
]);
const VALID_IN_FLIGHT_STATUSES = new Set<string>(["aborted", "in_flight"]);
const VALID_DRIFT_KINDS = new Set<string>([
  "spec_modified",
  "base_branch_moved",
  "ticket_state_changed",
  "ticket_removed",
  "ticket_added",
]);
const VALID_LANDED_STATUSES = new Set<string>(["committed", "reconciled"]);

export type PauseInitiator = "human" | "agent" | "routine_confirmation";

export interface RecordedTicketState {
  readonly ticketId: string;
  readonly status: string;
  readonly issueState?: "OPEN" | "CLOSED";
  readonly labels?: readonly string[];
  readonly landedSha?: string;
}

export interface PauseBaselineSnapshot {
  readonly specId: string;
  readonly specSnapshotHash: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly tickets: readonly RecordedTicketState[];
}

export interface LandedOperationSummary {
  readonly idempotencyKey: string;
  readonly kind: ExternalWriteKind;
  readonly status: "committed" | "reconciled";
  readonly settledAt: string;
  readonly remoteRef: RemoteArtifactRef;
}

export interface InFlightOperationReport {
  readonly operationId: string;
  readonly category: "pending_intent" | "active_subagent";
  readonly description: string;
  readonly abortAuthorized: boolean;
  readonly status: "aborted" | "in_flight";
  readonly detail: string;
}

export type PauseDriftKind =
  | "spec_modified"
  | "base_branch_moved"
  | "ticket_state_changed"
  | "ticket_removed"
  | "ticket_added";

export interface PauseDriftItem {
  readonly driftId: string;
  readonly kind: PauseDriftKind;
  readonly subjectId: string;
  readonly expected: string;
  readonly actual: string;
  readonly summary: string;
}

export interface PauseReconcileReport {
  readonly reconcileId: string;
  readonly reconciledAt: string;
  readonly hasDrift: boolean;
  readonly requiresHumanConfirmation: boolean;
  readonly drifts: readonly PauseDriftItem[];
  readonly liveBaseline: PauseBaselineSnapshot;
  readonly unreconciledPendingIntentKeys: readonly string[];
}

export interface HumanDriftConfirmation {
  readonly confirmed: boolean;
  readonly confirmedDriftIds: readonly string[];
  readonly note?: string;
}

export interface PersistedHumanPauseState {
  readonly pauseId: string;
  readonly pauseSeq: number;
  readonly reconcileSeq: number;
  readonly initiator: "human";
  readonly message: string;
  readonly pausedAt: string;
  readonly pausedAtEpoch: number;
  readonly baseline: PauseBaselineSnapshot;
  readonly lastLandedOperation?: LandedOperationSummary;
  readonly inFlightOperations: readonly InFlightOperationReport[];
  readonly lastReconcile?: PauseReconcileReport;
  readonly resumedAt?: string;
  readonly confirmedDriftIds?: readonly string[];
}

export interface BeginHumanPauseOptions {
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly message: string;
  readonly baseline: PauseBaselineSnapshot;
  readonly nowMs?: number;
}

export type BeginHumanPauseResult =
  | {
      readonly accepted: true;
      readonly alreadyPaused: boolean;
      readonly pauseId: string;
      readonly pauseState: PersistedHumanPauseState;
      readonly checkpoint: RunCheckpoint;
      readonly journal: IntentJournal;
    }
  | {
      readonly accepted: false;
      readonly code: "run_already_terminal";
      readonly reason: string;
      readonly checkpoint: RunCheckpoint;
    };

export interface RecordHumanPauseOperationsOptions {
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly pauseId: string;
  readonly pauseSeq: number;
  readonly lastLandedOperation?: LandedOperationSummary;
  readonly inFlightOperations: readonly InFlightOperationReport[];
}

export type RecordHumanPauseOperationsResult =
  | { readonly ok: true; readonly checkpoint: RunCheckpoint }
  | {
      readonly ok: false;
      readonly code: "run_not_paused" | "pause_conflict";
      readonly reason: string;
    };

export interface ReconcileHumanPauseOptions {
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly liveSpecSnapshotHash: string;
  readonly liveBaseSha: string;
  readonly liveTickets: readonly RecordedTicketState[];
  readonly expectedPauseId?: string;
  readonly expectedReconcileSeq?: number;
}

export type ReconcileHumanPauseResult =
  | {
      readonly ok: true;
      readonly report: PauseReconcileReport;
      readonly checkpoint: RunCheckpoint;
    }
  | {
      readonly ok: false;
      readonly code: "run_not_paused" | "reconcile_conflict";
      readonly reason: string;
    };

export interface ResumeHumanPauseOptions {
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly reconcileId?: string;
  readonly humanConfirmation?: HumanDriftConfirmation;
  readonly nowMs?: number;
}

export type ResumeHumanPauseResult =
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

export interface HumanPauseLifecycle {
  begin(options: BeginHumanPauseOptions): BeginHumanPauseResult;
  recordOperations(
    options: RecordHumanPauseOperationsOptions,
  ): RecordHumanPauseOperationsResult;
  reconcile(options: ReconcileHumanPauseOptions): ReconcileHumanPauseResult;
  resume(options: ResumeHumanPauseOptions): ResumeHumanPauseResult;
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isValidRecordedTicketState(raw: unknown): raw is RecordedTicketState {
  if (!isPlainRecord(raw) || !hasNonEmptyStrings(raw, ["ticketId", "status"])) {
    return false;
  }
  const validIssueState =
    raw.issueState === undefined ||
    isEnumString(raw.issueState, VALID_ISSUE_STATES);
  const validLabels = raw.labels === undefined || isStringList(raw.labels);
  const validLandedSha =
    raw.landedSha === undefined || typeof raw.landedSha === "string";
  return validIssueState && validLabels && validLandedSha;
}

function isValidBaselineRecord(raw: unknown): raw is PauseBaselineSnapshot {
  if (!isPlainRecord(raw)) {
    return false;
  }
  return (
    hasNonEmptyStrings(raw, [
      "specId",
      "specSnapshotHash",
      "baseBranch",
      "baseSha",
    ]) &&
    Array.isArray(raw.tickets) &&
    raw.tickets.every((entry) => isValidRecordedTicketState(entry))
  );
}

function isValidInFlightOperation(raw: unknown): raw is InFlightOperationReport {
  return (
    isPlainRecord(raw) &&
    hasNonEmptyStrings(raw, ["operationId", "description"]) &&
    isEnumString(raw.category, VALID_IN_FLIGHT_CATEGORIES) &&
    typeof raw.abortAuthorized === "boolean" &&
    isEnumString(raw.status, VALID_IN_FLIGHT_STATUSES) &&
    typeof raw.detail === "string"
  );
}

function isValidDriftItem(raw: unknown): raw is PauseDriftItem {
  if (!isPlainRecord(raw)) {
    return false;
  }
  const hasDescriptions = ["expected", "actual", "summary"].every(
    (key) => typeof raw[key] === "string",
  );
  return (
    hasNonEmptyStrings(raw, ["driftId", "subjectId"]) &&
    isEnumString(raw.kind, VALID_DRIFT_KINDS) &&
    hasDescriptions
  );
}

function isValidReconcileReport(raw: unknown): raw is PauseReconcileReport {
  if (!isPlainRecord(raw)) {
    return false;
  }
  return (
    hasNonEmptyStrings(raw, ["reconcileId", "reconciledAt"]) &&
    typeof raw.hasDrift === "boolean" &&
    typeof raw.requiresHumanConfirmation === "boolean" &&
    Array.isArray(raw.drifts) &&
    raw.drifts.every((entry) => isValidDriftItem(entry)) &&
    isValidBaselineRecord(raw.liveBaseline) &&
    isStringList(raw.unreconciledPendingIntentKeys)
  );
}

function isValidLandedOperation(raw: unknown): raw is LandedOperationSummary {
  return (
    isPlainRecord(raw) &&
    hasNonEmptyStrings(raw, ["idempotencyKey", "settledAt"]) &&
    isEnumString(raw.status, VALID_LANDED_STATUSES) &&
    isValidRemoteArtifactRef(raw.remoteRef) &&
    raw.kind === raw.remoteRef.kind
  );
}

function hasValidPauseHeader(raw: Record<string, unknown>): boolean {
  return (
    hasNonEmptyStrings(raw, ["pauseId", "message", "pausedAt"]) &&
    isPositiveInteger(raw.pauseSeq) &&
    isNonNegativeInteger(raw.reconcileSeq) &&
    raw.initiator === "human" &&
    isPositiveInteger(raw.pausedAtEpoch)
  );
}

function hasValidOptionalPauseFields(raw: Record<string, unknown>): boolean {
  const validLanded =
    raw.lastLandedOperation === undefined ||
    isValidLandedOperation(raw.lastLandedOperation);
  const validReconcile =
    raw.lastReconcile === undefined ||
    isValidReconcileReport(raw.lastReconcile);
  const validResumedAt =
    raw.resumedAt === undefined || isNonEmptyString(raw.resumedAt);
  const validConfirmed =
    raw.confirmedDriftIds === undefined || isStringList(raw.confirmedDriftIds);
  return validLanded && validReconcile && validResumedAt && validConfirmed;
}

export function isPersistedHumanPauseState(
  raw: unknown,
): raw is PersistedHumanPauseState {
  if (!isPlainRecord(raw) || !hasValidPauseHeader(raw)) {
    return false;
  }
  return (
    isValidBaselineRecord(raw.baseline) &&
    Array.isArray(raw.inFlightOperations) &&
    raw.inFlightOperations.every((entry) => isValidInFlightOperation(entry)) &&
    hasValidOptionalPauseFields(raw)
  );
}

function normalizeTicketState(ticket: RecordedTicketState): RecordedTicketState {
  const { labels = [] } = ticket;
  return {
    ...ticket,
    labels: [...new Set(labels)].sort(),
  };
}

function normalizeBaseline(
  baseline: PauseBaselineSnapshot,
): PauseBaselineSnapshot {
  return {
    specId: baseline.specId,
    specSnapshotHash: baseline.specSnapshotHash,
    baseBranch: baseline.baseBranch,
    baseSha: baseline.baseSha,
    tickets: baseline.tickets.map((ticket) => normalizeTicketState(ticket)),
  };
}

function formatTicketStateDigest(ticket: RecordedTicketState): string {
  const {
    status,
    issueState = "",
    labels = [],
    landedSha = "",
  } = normalizeTicketState(ticket);
  return `status=${status}|issueState=${issueState}|labels=[${labels.join(",")}]|landedSha=${landedSha}`;
}

function compareExpectedTicket(
  expected: RecordedTicketState,
  live: RecordedTicketState | undefined,
): PauseDriftItem | undefined {
  if (live === undefined) {
    return {
      driftId: `ticket_removed:${expected.ticketId}`,
      kind: "ticket_removed",
      subjectId: expected.ticketId,
      expected: formatTicketStateDigest(expected),
      actual: "missing",
      summary: `Ticket "${expected.ticketId}" existed at pause time but is missing in live state`,
    };
  }
  const expectedDigest = formatTicketStateDigest(expected);
  const liveDigest = formatTicketStateDigest(live);
  if (expectedDigest === liveDigest) {
    return undefined;
  }
  return {
    driftId: `ticket:${expected.ticketId}`,
    kind: "ticket_state_changed",
    subjectId: expected.ticketId,
    expected: expectedDigest,
    actual: liveDigest,
    summary: `Ticket "${expected.ticketId}" changed during pause (${expectedDigest} -> ${liveDigest})`,
  };
}

function detectTicketDrifts(
  expectedTickets: readonly RecordedTicketState[],
  liveTickets: readonly RecordedTicketState[],
): readonly PauseDriftItem[] {
  const drifts: PauseDriftItem[] = [];
  const liveById = new Map(liveTickets.map((t) => [t.ticketId, t]));
  const expectedIds = new Set<string>();

  for (const expected of expectedTickets) {
    expectedIds.add(expected.ticketId);
    const drift = compareExpectedTicket(expected, liveById.get(expected.ticketId));
    if (drift !== undefined) {
      drifts.push(drift);
    }
  }

  for (const live of liveTickets) {
    if (!expectedIds.has(live.ticketId)) {
      const liveDigest = formatTicketStateDigest(live);
      drifts.push({
        driftId: `ticket_added:${live.ticketId}`,
        kind: "ticket_added",
        subjectId: live.ticketId,
        expected: "absent",
        actual: liveDigest,
        summary: `New Ticket "${live.ticketId}" appeared during pause (${liveDigest})`,
      });
    }
  }
  return drifts;
}

function detectPauseDrifts(
  baseline: PauseBaselineSnapshot,
  liveBaseline: PauseBaselineSnapshot,
): readonly PauseDriftItem[] {
  const drifts: PauseDriftItem[] = [];
  if (liveBaseline.specSnapshotHash !== baseline.specSnapshotHash) {
    drifts.push({
      driftId: `spec:${baseline.specId}`,
      kind: "spec_modified",
      subjectId: baseline.specId,
      expected: baseline.specSnapshotHash,
      actual: liveBaseline.specSnapshotHash,
      summary: `Spec "${baseline.specId}" SHA-256 drifted from ${baseline.specSnapshotHash} to ${liveBaseline.specSnapshotHash}`,
    });
  }
  if (liveBaseline.baseSha !== baseline.baseSha) {
    drifts.push({
      driftId: `base_branch:${baseline.baseBranch}`,
      kind: "base_branch_moved",
      subjectId: baseline.baseBranch,
      expected: baseline.baseSha,
      actual: liveBaseline.baseSha,
      summary: `Base branch "${baseline.baseBranch}" moved from ${baseline.baseSha} to ${liveBaseline.baseSha}`,
    });
  }
  return [...drifts, ...detectTicketDrifts(baseline.tickets, liveBaseline.tickets)];
}

function resolveInitialHumanPauseState(
  options: BeginHumanPauseOptions,
  existingPause: PersistedHumanPauseState | undefined,
  previousPause: PersistedHumanPauseState | undefined,
  nowIso: string,
): PersistedHumanPauseState {
  if (existingPause !== undefined) {
    return {
      pauseId: existingPause.pauseId,
      pauseSeq: existingPause.pauseSeq,
      reconcileSeq: existingPause.reconcileSeq,
      initiator: "human",
      message: options.message.trim(),
      pausedAt: existingPause.pausedAt,
      pausedAtEpoch: options.expectedEpoch,
      baseline: existingPause.baseline,
      inFlightOperations: [],
    };
  }
  const pauseSeq = (previousPause !== undefined ? previousPause.pauseSeq : 0) + 1;
  const reconcileSeq =
    previousPause !== undefined ? previousPause.reconcileSeq : 0;
  return {
    pauseId: `pause-${options.expectedEpoch}-${pauseSeq}`,
    pauseSeq,
    reconcileSeq,
    initiator: "human",
    message: options.message.trim(),
    pausedAt: nowIso,
    pausedAtEpoch: options.expectedEpoch,
    baseline: normalizeBaseline(options.baseline),
    inFlightOperations: [],
  };
}

export function buildBeginHumanPauseDraft(
  current: RunCheckpoint,
  options: BeginHumanPauseOptions,
  checkpointFile: string,
  nowIso: string,
):
  | { readonly accepted: false; readonly result: BeginHumanPauseResult }
  | {
      readonly accepted: true;
      readonly alreadyPaused: boolean;
      readonly pauseState: PersistedHumanPauseState;
      readonly draft: RunCheckpoint;
    } {
  if (current.status === "completed" || current.status === "failed") {
    return {
      accepted: false,
      result: {
        accepted: false,
        code: "run_already_terminal",
        reason: `Cannot pause run because checkpoint status is already "${current.status}"`,
        checkpoint: current,
      },
    };
  }
  if (!isNonEmptyString(options.message)) {
    throw new CheckpointValidationError(
      checkpointFile,
      "human pause message must be a non-empty string",
    );
  }
  if (!isValidBaselineRecord(options.baseline)) {
    throw new CheckpointValidationError(
      checkpointFile,
      "human pause baseline is malformed",
    );
  }

  const existingPause =
    current.status === "paused" ? current.humanPause : undefined;
  const alreadyPaused = existingPause !== undefined;
  const pauseState = resolveInitialHumanPauseState(
    options,
    existingPause,
    current.humanPause,
    nowIso,
  );
  const draft: RunCheckpoint = {
    ...current,
    status: "paused",
    pauseReason: {
      code: "human_intervention",
      message: pauseState.message,
      pausedAt: pauseState.pausedAt,
    },
    humanPause: pauseState,
    updatedAt: nowIso,
  };
  return { accepted: true, alreadyPaused, pauseState, draft };
}

export function buildRecordOperationsDraft(
  current: RunCheckpoint,
  options: RecordHumanPauseOperationsOptions,
  nowIso: string,
):
  | {
      readonly ok: false;
      readonly result: Extract<
        RecordHumanPauseOperationsResult,
        { readonly ok: false }
      >;
    }
  | { readonly ok: true; readonly draft: RunCheckpoint } {
  if (current.status !== "paused" || current.humanPause === undefined) {
    return {
      ok: false,
      result: {
        ok: false,
        code: "run_not_paused",
        reason:
          "Cannot record pause operations because run is not in human-paused state",
      },
    };
  }
  if (
    current.humanPause.pauseId !== options.pauseId ||
    current.humanPause.pauseSeq !== options.pauseSeq
  ) {
    return {
      ok: false,
      result: {
        ok: false,
        code: "pause_conflict",
        reason: `Concurrent pause update detected (expected pauseId=${options.pauseId}, pauseSeq=${options.pauseSeq}; actual pauseId=${current.humanPause.pauseId}, pauseSeq=${current.humanPause.pauseSeq})`,
      },
    };
  }

  const { lastLandedOperation: _prevLanded, ...withoutLanded } =
    current.humanPause;
  const nextHumanPause: PersistedHumanPauseState = {
    ...withoutLanded,
    ...(options.lastLandedOperation !== undefined
      ? { lastLandedOperation: options.lastLandedOperation }
      : {}),
    inFlightOperations: [...options.inFlightOperations],
  };
  return {
    ok: true,
    draft: {
      ...current,
      humanPause: nextHumanPause,
      updatedAt: nowIso,
    },
  };
}

function hasReconcileSequenceConflict(
  currentPause: PersistedHumanPauseState,
  options: ReconcileHumanPauseOptions,
): boolean {
  const pauseMismatch =
    options.expectedPauseId !== undefined &&
    currentPause.pauseId !== options.expectedPauseId;
  const seqMismatch =
    options.expectedReconcileSeq !== undefined &&
    currentPause.reconcileSeq !== options.expectedReconcileSeq;
  return pauseMismatch || seqMismatch;
}

export function buildReconcileHumanPauseDraft(
  current: RunCheckpoint,
  options: ReconcileHumanPauseOptions,
  journal: IntentJournal,
  checkpointFile: string,
  nowIso: string,
):
  | {
      readonly ok: false;
      readonly result: Extract<ReconcileHumanPauseResult, { readonly ok: false }>;
    }
  | {
      readonly ok: true;
      readonly report: PauseReconcileReport;
      readonly draft: RunCheckpoint;
    } {
  const currentPause =
    current.status === "paused" ? current.humanPause : undefined;
  if (currentPause === undefined) {
    return {
      ok: false,
      result: {
        ok: false,
        code: "run_not_paused",
        reason:
          "Cannot reconcile pause drift when run is not in human-paused state",
      },
    };
  }
  if (hasReconcileSequenceConflict(currentPause, options)) {
    return {
      ok: false,
      result: {
        ok: false,
        code: "reconcile_conflict",
        reason: `Concurrent pause/reconcile update detected (expected pauseId=${String(options.expectedPauseId)}, reconcileSeq=${String(options.expectedReconcileSeq)}; actual pauseId=${currentPause.pauseId}, reconcileSeq=${currentPause.reconcileSeq})`,
      },
    };
  }
  if (
    !isNonEmptyString(options.liveSpecSnapshotHash) ||
    !isNonEmptyString(options.liveBaseSha)
  ) {
    throw new CheckpointValidationError(
      checkpointFile,
      "reconcile requires non-empty liveSpecSnapshotHash and liveBaseSha",
    );
  }

  const liveBaseline: PauseBaselineSnapshot = {
    specId: currentPause.baseline.specId,
    specSnapshotHash: options.liveSpecSnapshotHash,
    baseBranch: currentPause.baseline.baseBranch,
    baseSha: options.liveBaseSha,
    tickets: options.liveTickets.map((ticket) => normalizeTicketState(ticket)),
  };
  const drifts = detectPauseDrifts(currentPause.baseline, liveBaseline);
  const unreconciledPendingIntentKeys = journal.intents
    .filter((entry) => entry.status === "pending")
    .map((entry) => entry.idempotencyKey);
  const nextReconcileSeq = currentPause.reconcileSeq + 1;
  const report: PauseReconcileReport = {
    reconcileId: `reconcile-${options.expectedEpoch}-${nextReconcileSeq}`,
    reconciledAt: nowIso,
    hasDrift: drifts.length > 0,
    requiresHumanConfirmation: drifts.length > 0,
    drifts,
    liveBaseline,
    unreconciledPendingIntentKeys,
  };
  return {
    ok: true,
    report,
    draft: {
      ...current,
      humanPause: {
        ...currentPause,
        reconcileSeq: nextReconcileSeq,
        lastReconcile: report,
      },
      updatedAt: nowIso,
    },
  };
}

function findUnconfirmedDrifts(
  drifts: readonly PauseDriftItem[],
  confirmation: HumanDriftConfirmation | undefined,
): readonly PauseDriftItem[] {
  if (confirmation === undefined || !confirmation.confirmed) {
    return drifts;
  }
  const confirmedSet = new Set(confirmation.confirmedDriftIds);
  return drifts.filter((drift) => !confirmedSet.has(drift.driftId));
}

export function buildResumeHumanPauseDraft(
  current: RunCheckpoint,
  options: ResumeHumanPauseOptions,
  nowIso: string,
):
  | {
      readonly resumed: false;
      readonly result: Extract<
        ResumeHumanPauseResult,
        { readonly resumed: false }
      >;
    }
  | {
      readonly resumed: true;
      readonly acknowledgedDrifts: readonly PauseDriftItem[];
      readonly updatedBaseline: PauseBaselineSnapshot;
      readonly draft: RunCheckpoint;
    } {
  const currentPause =
    current.status === "paused" ? current.humanPause : undefined;
  if (currentPause === undefined) {
    return {
      resumed: false,
      result: {
        resumed: false,
        code: "run_not_paused",
        reason: "Cannot resume because run is not in a human-paused state",
        unconfirmedDrifts: [],
      },
    };
  }

  const lastReconcile = currentPause.lastReconcile;
  if (
    lastReconcile === undefined ||
    (options.reconcileId !== undefined &&
      lastReconcile.reconcileId !== options.reconcileId)
  ) {
    return {
      resumed: false,
      result: {
        resumed: false,
        code: "reconcile_required",
        reason:
          "Mandatory pre-resume Reconcile must be completed before resuming; refusing blind resume on stale RunCheckpoint",
        unconfirmedDrifts: [],
      },
    };
  }

  const unconfirmedDrifts = findUnconfirmedDrifts(
    lastReconcile.drifts,
    options.humanConfirmation,
  );
  if (unconfirmedDrifts.length > 0) {
    return {
      resumed: false,
      result: {
        resumed: false,
        code: "drift_confirmation_required",
        reason: `Detected ${unconfirmedDrifts.length} unconfirmed drift item(s) during pause; explicit human confirmation is required before resuming`,
        drifts: lastReconcile.drifts,
        unconfirmedDrifts,
      },
    };
  }

  const { pauseReason: _clearedPauseReason, ...withoutPauseReason } = current;
  const { lastReconcile: _clearedReconcile, ...pauseWithoutReconcile } =
    currentPause;
  const confirmedDriftIds = lastReconcile.drifts.map((drift) => drift.driftId);
  const nextHumanPause: PersistedHumanPauseState = {
    ...pauseWithoutReconcile,
    baseline: lastReconcile.liveBaseline,
    resumedAt: nowIso,
    confirmedDriftIds,
  };
  return {
    resumed: true,
    acknowledgedDrifts: lastReconcile.drifts,
    updatedBaseline: lastReconcile.liveBaseline,
    draft: {
      ...withoutPauseReason,
      status: "running",
      humanPause: nextHumanPause,
      updatedAt: nowIso,
    },
  };
}
