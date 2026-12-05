import { computeSpecSnapshotHash } from "../preflight/gate.ts";
import {
  type CheckpointStore,
  CheckpointValidationError,
  hasNonEmptyStrings,
  isEnumString,
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainRecord,
  isPositiveInteger,
  loadCheckpoint,
  type RunCheckpoint,
  withLeaseLock,
  withLeaseWrite,
} from "../state/checkpoint.ts";
import {
  type ExternalWriteKind,
  isValidRemoteArtifactRef,
  loadIntentJournal,
  type PendingIntent,
  type PendingIntentRecord,
  type RemoteArtifactRef,
} from "../state/intents.ts";

const PAUSE_LOCK_HOLDER = "pause-resume-controller";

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

export interface RequestHumanPauseInput {
  readonly store: CheckpointStore;
  readonly expectedEpoch: number;
  readonly initiator: PauseInitiator;
  readonly message: string;
  readonly baseline: PauseBaselineSnapshot;
  readonly controller?: PauseOperationController;
  readonly holderId?: string;
}

export type RequestHumanPauseRejectionCode =
  | "non_human_pause_forbidden"
  | "empty_pause_message"
  | "invalid_baseline"
  | "run_already_terminal";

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
  readonly store: CheckpointStore;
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

export interface HumanDriftConfirmation {
  readonly confirmed: boolean;
  readonly confirmedDriftIds: readonly string[];
  readonly note?: string;
}

export interface ResumeAfterReconcileInput {
  readonly store: CheckpointStore;
  readonly expectedEpoch: number;
  readonly reconcileId?: string;
  readonly humanConfirmation?: HumanDriftConfirmation;
  readonly holderId?: string;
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

export function isRunPaused(store: CheckpointStore): boolean {
  return loadCheckpoint(store).status === "paused";
}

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

function isPersistedHumanPauseState(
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

function readPersistedHumanPause(
  checkpoint: RunCheckpoint,
  checkpointPath: string,
): PersistedHumanPauseState | undefined {
  const raw = checkpoint.metadata.humanPause;
  if (raw === undefined) {
    return undefined;
  }
  if (!isPersistedHumanPauseState(raw)) {
    throw new CheckpointValidationError(
      checkpointPath,
      "metadata.humanPause is malformed or corrupt",
      "humanPause metadata",
    );
  }
  return raw;
}

type PauseWriteAbortCode =
  | "run_not_paused"
  | "reconcile_conflict"
  | "reconcile_required";

interface PauseWriteAbortDetail {
  readonly code: PauseWriteAbortCode;
  readonly reason: string;
}

class PauseWriteAbortError extends Error {
  readonly detail: PauseWriteAbortDetail;

  constructor(detail: PauseWriteAbortDetail) {
    super(detail.reason);
    this.detail = detail;
  }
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

function buildPausedCheckpointDraft(
  current: RunCheckpoint,
  pauseState: PersistedHumanPauseState,
): RunCheckpoint {
  return {
    ...current,
    status: "paused",
    pauseReason: {
      code: "human_intervention",
      message: pauseState.message,
      pausedAt: pauseState.pausedAt,
    },
    metadata: {
      ...current.metadata,
      humanPause: pauseState,
    },
  };
}

function resolveInitialPauseState(
  input: RequestHumanPauseInput,
  existingPause: PersistedHumanPauseState | undefined,
  previousPause: PersistedHumanPauseState | undefined,
): PersistedHumanPauseState {
  if (existingPause !== undefined) {
    return {
      pauseId: existingPause.pauseId,
      pauseSeq: existingPause.pauseSeq,
      reconcileSeq: existingPause.reconcileSeq,
      initiator: "human",
      message: input.message.trim(),
      pausedAt: existingPause.pausedAt,
      pausedAtEpoch: input.expectedEpoch,
      baseline: existingPause.baseline,
      inFlightOperations: [],
    };
  }
  const pauseSeq = (previousPause !== undefined ? previousPause.pauseSeq : 0) + 1;
  const reconcileSeq =
    previousPause !== undefined ? previousPause.reconcileSeq : 0;
  return {
    pauseId: `pause-${input.expectedEpoch}-${pauseSeq}`,
    pauseSeq,
    reconcileSeq,
    initiator: "human",
    message: input.message.trim(),
    pausedAt: input.store.now(),
    pausedAtEpoch: input.expectedEpoch,
    baseline: normalizeBaseline(input.baseline),
    inFlightOperations: [],
  };
}

async function gatherPauseOperations(
  store: CheckpointStore,
  controller: PauseOperationController | undefined,
): Promise<{
  readonly landedOperations: readonly LandedOperationSummary[];
  readonly lastLandedOperation?: LandedOperationSummary;
  readonly allInFlightReports: readonly InFlightOperationReport[];
  readonly abortedOperations: readonly InFlightOperationReport[];
  readonly stillInFlightOperations: readonly InFlightOperationReport[];
}> {
  const journal = loadIntentJournal(store);
  const landedOperations = collectLandedOperations(journal.intents);
  const lastLandedOperation = landedOperations[landedOperations.length - 1];
  const pendingReports = await inspectPendingIntents(journal.intents, controller);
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
  const initialCheck = withLeaseLock(
    input.store,
    input.expectedEpoch,
    (current) => {
      if (current.status === "completed" || current.status === "failed") {
        return { status: current.status, existingPause: undefined };
      }
      return {
        status: current.status,
        existingPause: readPersistedHumanPause(
          current,
          input.store.paths.checkpointFile,
        ),
      };
    },
    holderId,
  );
  if (initialCheck.status === "completed" || initialCheck.status === "failed") {
    return {
      accepted: false,
      code: "run_already_terminal",
      reason: `Cannot pause run because checkpoint status is already "${initialCheck.status}"`,
    };
  }

  const existingPause =
    initialCheck.status === "paused" ? initialCheck.existingPause : undefined;
  const alreadyPaused = existingPause !== undefined;
  const initialPauseState = resolveInitialPauseState(
    input,
    existingPause,
    initialCheck.existingPause,
  );

  // Persist paused status BEFORE inspecting/aborting external ops so dispatches & merges block immediately.
  withLeaseWrite(
    input.store,
    input.expectedEpoch,
    (current) => buildPausedCheckpointDraft(current, initialPauseState),
    holderId,
  );

  const ops = await gatherPauseOperations(input.store, input.controller);
  const finalizedPauseState: PersistedHumanPauseState = {
    ...initialPauseState,
    ...(ops.lastLandedOperation !== undefined
      ? { lastLandedOperation: ops.lastLandedOperation }
      : {}),
    inFlightOperations: ops.allInFlightReports,
  };
  const checkpoint = withLeaseWrite(
    input.store,
    input.expectedEpoch,
    (current) => buildPausedCheckpointDraft(current, finalizedPauseState),
    holderId,
  );

  return {
    accepted: true,
    alreadyPaused,
    pauseId: initialPauseState.pauseId,
    checkpoint,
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

function formatTicketStateDigest(ticket: RecordedTicketState): string {
  const {
    status,
    issueState = "",
    labels = [],
    landedSha = "",
  } = normalizeTicketState(ticket);
  return `status=${status}|issueState=${issueState}|labels=[${labels.join(",")}]|landedSha=${landedSha}`;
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
    const live = liveById.get(expected.ticketId);
    if (live === undefined) {
      drifts.push({
        driftId: `ticket_removed:${expected.ticketId}`,
        kind: "ticket_removed",
        subjectId: expected.ticketId,
        expected: formatTicketStateDigest(expected),
        actual: "missing",
        summary: `Ticket "${expected.ticketId}" existed at pause time but is missing in live state`,
      });
      continue;
    }
    const expectedDigest = formatTicketStateDigest(expected);
    const liveDigest = formatTicketStateDigest(live);
    if (expectedDigest !== liveDigest) {
      drifts.push({
        driftId: `ticket:${expected.ticketId}`,
        kind: "ticket_state_changed",
        subjectId: expected.ticketId,
        expected: expectedDigest,
        actual: liveDigest,
        summary: `Ticket "${expected.ticketId}" changed during pause (${expectedDigest} -> ${liveDigest})`,
      });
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

function readPausedHumanState(
  current: RunCheckpoint,
  checkpointPath: string,
): PersistedHumanPauseState | undefined {
  return current.status === "paused"
    ? readPersistedHumanPause(current, checkpointPath)
    : undefined;
}

function isMatchingPauseRevision(
  currentPause: PersistedHumanPauseState,
  expectedPause: PersistedHumanPauseState,
): boolean {
  return (
    currentPause.pauseId === expectedPause.pauseId &&
    currentPause.pauseSeq === expectedPause.pauseSeq &&
    currentPause.reconcileSeq === expectedPause.reconcileSeq
  );
}

function buildReconciledCheckpointDraft(
  current: RunCheckpoint,
  checkpointPath: string,
  expectedPause: PersistedHumanPauseState,
  nextReconcileSeq: number,
  report: PauseReconcileReport,
): RunCheckpoint {
  const currentPause = readPausedHumanState(current, checkpointPath);
  if (currentPause === undefined) {
    throw new PauseWriteAbortError({
      code: "run_not_paused",
      reason:
        "Cannot commit reconcile because run is no longer in human-paused state",
    });
  }
  if (!isMatchingPauseRevision(currentPause, expectedPause)) {
    throw new PauseWriteAbortError({
      code: "reconcile_conflict",
      reason: `Concurrent pause/reconcile update detected (expected pauseId=${expectedPause.pauseId}, reconcileSeq=${expectedPause.reconcileSeq}; actual pauseId=${currentPause.pauseId}, reconcileSeq=${currentPause.reconcileSeq})`,
    });
  }
  return {
    ...current,
    metadata: {
      ...current.metadata,
      humanPause: {
        ...currentPause,
        reconcileSeq: nextReconcileSeq,
        lastReconcile: report,
      },
    },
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
  const checkpointPath = input.store.paths.checkpointFile;
  const pausedState = withLeaseLock(
    input.store,
    input.expectedEpoch,
    (current) => readPausedHumanState(current, checkpointPath),
    holderId,
  );
  if (pausedState === undefined) {
    return {
      ok: false,
      code: "run_not_paused",
      reason: "Cannot reconcile pause drift when run is not in human-paused state",
    };
  }

  const liveBaseline: PauseBaselineSnapshot = {
    specId: pausedState.baseline.specId,
    specSnapshotHash: computeSpecSnapshotHash(input.liveSpecContent),
    baseBranch: pausedState.baseline.baseBranch,
    baseSha: input.liveBaseSha,
    tickets: input.liveTickets.map((ticket) => normalizeTicketState(ticket)),
  };
  const drifts = detectPauseDrifts(pausedState.baseline, liveBaseline);
  const unreconciledPendingIntentKeys = loadIntentJournal(input.store)
    .intents.filter((entry) => entry.status === "pending")
    .map((entry) => entry.idempotencyKey);

  const nextReconcileSeq = pausedState.reconcileSeq + 1;
  const report: PauseReconcileReport = {
    reconcileId: `reconcile-${input.expectedEpoch}-${nextReconcileSeq}`,
    reconciledAt: input.store.now(),
    hasDrift: drifts.length > 0,
    requiresHumanConfirmation: drifts.length > 0,
    drifts,
    liveBaseline,
    unreconciledPendingIntentKeys,
  };

  try {
    const checkpoint = withLeaseWrite(
      input.store,
      input.expectedEpoch,
      (current) =>
        buildReconciledCheckpointDraft(
          current,
          checkpointPath,
          pausedState,
          nextReconcileSeq,
          report,
        ),
      holderId,
    );
    return { ok: true, report, checkpoint };
  } catch (error) {
    if (error instanceof PauseWriteAbortError) {
      const code =
        error.detail.code === "reconcile_conflict"
          ? "reconcile_conflict"
          : "run_not_paused";
      return { ok: false, code, reason: error.detail.reason };
    }
    throw error;
  }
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

function buildResumedCheckpointDraft(
  current: RunCheckpoint,
  checkpointPath: string,
  expectedPause: PersistedHumanPauseState,
  reconcile: PauseReconcileReport,
  confirmedDriftIds: readonly string[],
  resumedAt: string,
): RunCheckpoint {
  const currentPause = readPausedHumanState(current, checkpointPath);
  if (currentPause === undefined) {
    throw new PauseWriteAbortError({
      code: "run_not_paused",
      reason:
        "Cannot commit resume because run is no longer in human-paused state",
    });
  }
  if (
    !isMatchingPauseRevision(currentPause, expectedPause) ||
    currentPause.lastReconcile?.reconcileId !== reconcile.reconcileId
  ) {
    throw new PauseWriteAbortError({
      code: "reconcile_required",
      reason:
        "Concurrent pause/reconcile update invalidated previous reconcile; re-run reconcile before resuming",
    });
  }
  const { pauseReason: _clearedPauseReason, ...withoutPauseReason } = current;
  const { lastReconcile: _clearedReconcile, ...pauseWithoutReconcile } =
    currentPause;
  const nextHumanPause: PersistedHumanPauseState = {
    ...pauseWithoutReconcile,
    baseline: reconcile.liveBaseline,
    resumedAt,
    confirmedDriftIds,
  };
  return {
    ...withoutPauseReason,
    status: "running",
    metadata: {
      ...current.metadata,
      humanPause: nextHumanPause,
    },
  };
}

export function resumeAfterReconcile(
  input: ResumeAfterReconcileInput,
): ResumeAfterReconcileResult {
  const { holderId = PAUSE_LOCK_HOLDER } = input;
  const checkpointPath = input.store.paths.checkpointFile;
  const pausedState = withLeaseLock(
    input.store,
    input.expectedEpoch,
    (current) => readPausedHumanState(current, checkpointPath),
    holderId,
  );
  if (pausedState === undefined) {
    return {
      resumed: false,
      code: "run_not_paused",
      reason: "Cannot resume because run is not in a human-paused state",
      unconfirmedDrifts: [],
    };
  }

  const lastReconcile = pausedState.lastReconcile;
  if (
    lastReconcile === undefined ||
    (input.reconcileId !== undefined &&
      lastReconcile.reconcileId !== input.reconcileId)
  ) {
    return {
      resumed: false,
      code: "reconcile_required",
      reason:
        "Mandatory pre-resume Reconcile must be completed before resuming; refusing blind resume on stale RunCheckpoint",
      unconfirmedDrifts: [],
    };
  }

  const unconfirmedDrifts = findUnconfirmedDrifts(
    lastReconcile.drifts,
    input.humanConfirmation,
  );
  if (unconfirmedDrifts.length > 0) {
    return {
      resumed: false,
      code: "drift_confirmation_required",
      reason: `Detected ${unconfirmedDrifts.length} unconfirmed drift item(s) during pause; explicit human confirmation is required before resuming`,
      drifts: lastReconcile.drifts,
      unconfirmedDrifts,
    };
  }

  const confirmedDriftIds = lastReconcile.drifts.map((drift) => drift.driftId);
  try {
    const checkpoint = withLeaseWrite(
      input.store,
      input.expectedEpoch,
      (current) =>
        buildResumedCheckpointDraft(
          current,
          checkpointPath,
          pausedState,
          lastReconcile,
          confirmedDriftIds,
          input.store.now(),
        ),
      holderId,
    );
    return {
      resumed: true,
      checkpoint,
      acknowledgedDrifts: lastReconcile.drifts,
      updatedBaseline: lastReconcile.liveBaseline,
    };
  } catch (error) {
    if (error instanceof PauseWriteAbortError) {
      const code =
        error.detail.code === "reconcile_required"
          ? "reconcile_required"
          : "run_not_paused";
      return {
        resumed: false,
        code,
        reason: error.detail.reason,
        unconfirmedDrifts: [],
      };
    }
    throw error;
  }
}
