import {
  isFiniteNonNegativeNumber,
  isNonEmptyString,
  isPositiveInteger,
} from "../domain/guards.ts";
import type {
  ExecutionTimingPhase,
  FirstVerificationTiming,
  RoleName,
  RunTimingObservability,
  TicketTimingObservability,
  TimingSnapshot,
} from "../domain/types.ts";
import type { ModelTierLevel, PauseRecord } from "./internal/errors.ts";

export interface BudgetLimits {
  readonly maxRunWallClockMs: number;
  readonly maxRunSubagentSpawns: number;
  readonly maxTicketWallClockMs: number;
  readonly maxTicketSubagentSpawns: number;
  readonly maxRunAbsoluteWallClockMs?: number;
  readonly maxTicketAbsoluteWallClockMs?: number;
}

export type BudgetBlockCode =
  | "run_paused"
  | "run_wall_clock_exceeded"
  | "run_absolute_wall_clock_exceeded"
  | "run_spawn_limit_exceeded"
  | "ticket_wall_clock_exceeded"
  | "ticket_absolute_wall_clock_exceeded"
  | "ticket_spawn_limit_exceeded";

export interface ModelTierSwitchRecord {
  readonly role: RoleName;
  readonly fromTier: ModelTierLevel;
  readonly toTier: ModelTierLevel;
  readonly reason: string;
  readonly switchedAt: string;
  readonly codeFixRoundsAtSwitch: number;
  readonly techRetriesAtSwitch: number;
}

export interface TimedClockFields {
  readonly activeExecutionMs: number;
  readonly pausedDurationMs: number;
  readonly queuedDurationMs: number;
  readonly timingPhase: ExecutionTimingPhase;
  readonly phaseBeforePause?: "active" | "queued";
  readonly completedAtMs?: number;
  readonly lastTimingTransitionAtMs: number;
}

export interface TicketBudgetState extends TimedClockFields {
  readonly ticketId: string;
  readonly startedAtMs: number;
  readonly subagentSpawns: number;
  readonly techRetries: number;
  readonly codeFixRounds: number;
  readonly activeTiers: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
  readonly tierSwitches: readonly ModelTierSwitchRecord[];
  readonly firstVerificationTiming?: FirstVerificationTiming;
}

export interface RunBudgetState extends TimedClockFields {
  readonly limits: BudgetLimits;
  readonly startedAtMs: number;
  readonly totalSubagentSpawns: number;
  readonly tickets: Readonly<Record<string, TicketBudgetState>>;
}

export type DispatchCheckResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: Exclude<BudgetBlockCode, "run_paused">;
      readonly message: string;
      readonly ticketId: string;
    };

export type RecordSubagentSpawnResult =
  | {
      readonly allowed: true;
      readonly state: RunBudgetState;
    }
  | {
      readonly allowed: false;
      readonly code: Exclude<BudgetBlockCode, "run_paused">;
      readonly message: string;
      readonly pauseReason: PauseRecord;
      readonly state: RunBudgetState;
    };

export class BudgetValidationError extends Error {
  override readonly name = "BudgetValidationError";
}

function assertPositiveLimit(label: string, value: number): void {
  if (!isPositiveInteger(value)) {
    throw new BudgetValidationError(
      `${label} must be a positive safe integer, received ${String(value)}`,
    );
  }
}

function assertNonNegativeTimestamp(label: string, value: number): void {
  if (!isFiniteNonNegativeNumber(value)) {
    throw new BudgetValidationError(
      `${label} must be a finite non-negative number, received ${String(value)}`,
    );
  }
}

interface TimedClockRecord extends TimedClockFields {
  readonly startedAtMs: number;
}

function computeTimingSnapshot(
  record: TimedClockRecord,
  nowMs: number,
): TimingSnapshot {
  if (record.timingPhase === "completed") {
    const frozenAtMs = record.completedAtMs ?? record.lastTimingTransitionAtMs;
    return {
      phase: "completed",
      activeExecutionMs: record.activeExecutionMs,
      pausedDurationMs: record.pausedDurationMs,
      queuedDurationMs: record.queuedDurationMs,
      absoluteWallClockMs: Math.max(0, frozenAtMs - record.startedAtMs),
    };
  }
  const delta = Math.max(0, nowMs - record.lastTimingTransitionAtMs);
  return {
    phase: record.timingPhase,
    activeExecutionMs:
      record.activeExecutionMs + (record.timingPhase === "active" ? delta : 0),
    pausedDurationMs:
      record.pausedDurationMs + (record.timingPhase === "paused" ? delta : 0),
    queuedDurationMs:
      record.queuedDurationMs + (record.timingPhase === "queued" ? delta : 0),
    absoluteWallClockMs: Math.max(0, nowMs - record.startedAtMs),
  };
}

function resolveSavedPhaseBeforePause(
  currentPhase: ExecutionTimingPhase,
  nextPhase: ExecutionTimingPhase,
): "active" | "queued" | undefined {
  if (nextPhase !== "paused") {
    return undefined;
  }
  return currentPhase === "queued" ? "queued" : "active";
}

function computeReopenedQueuedGap(
  record: TimedClockRecord,
  effectiveNowMs: number,
): number {
  if (record.timingPhase !== "completed") {
    return 0;
  }
  const frozenAtMs = record.completedAtMs ?? record.lastTimingTransitionAtMs;
  return Math.max(0, effectiveNowMs - frozenAtMs);
}

function computeNextTimingFields(
  record: TimedClockRecord,
  nextPhase: ExecutionTimingPhase,
  nowMs: number,
): TimedClockFields | undefined {
  assertNonNegativeTimestamp("nowMs", nowMs);
  if (record.timingPhase === nextPhase) {
    return undefined;
  }
  const effectiveNowMs = Math.max(record.lastTimingTransitionAtMs, nowMs);
  const snap = computeTimingSnapshot(record, effectiveNowMs);
  const reopenedGap = computeReopenedQueuedGap(record, effectiveNowMs);
  const savedPhase = resolveSavedPhaseBeforePause(record.timingPhase, nextPhase);
  return {
    activeExecutionMs: snap.activeExecutionMs,
    pausedDurationMs: snap.pausedDurationMs,
    queuedDurationMs: snap.queuedDurationMs + reopenedGap,
    timingPhase: nextPhase,
    ...(savedPhase !== undefined ? { phaseBeforePause: savedPhase } : {}),
    ...(nextPhase === "completed" ? { completedAtMs: effectiveNowMs } : {}),
    lastTimingTransitionAtMs: effectiveNowMs,
  };
}

function applyTimingPhase<T extends TimedClockRecord>(
  record: T,
  nextPhase: ExecutionTimingPhase,
  nowMs: number,
): Omit<T, "phaseBeforePause" | "completedAtMs"> &
  Omit<TimedClockRecord, "startedAtMs"> {
  const fields = computeNextTimingFields(record, nextPhase, nowMs);
  if (fields === undefined) {
    return record;
  }
  const { phaseBeforePause: _p, completedAtMs: _c, ...rest } = record;
  return { ...rest, ...fields };
}

function assertAbsoluteCeiling(
  label: string,
  ceiling: number | undefined,
  activeLimit: number,
): void {
  if (ceiling === undefined) {
    return;
  }
  assertPositiveLimit(label, ceiling);
  if (ceiling < activeLimit) {
    throw new BudgetValidationError(
      `${label} (${ceiling}) must be >= active limit (${activeLimit})`,
    );
  }
}

export function createRunBudgetState(options: {
  readonly limits: BudgetLimits;
  readonly startedAtMs: number;
}): RunBudgetState {
  assertPositiveLimit("maxRunWallClockMs", options.limits.maxRunWallClockMs);
  assertPositiveLimit(
    "maxRunSubagentSpawns",
    options.limits.maxRunSubagentSpawns,
  );
  assertPositiveLimit(
    "maxTicketWallClockMs",
    options.limits.maxTicketWallClockMs,
  );
  assertPositiveLimit(
    "maxTicketSubagentSpawns",
    options.limits.maxTicketSubagentSpawns,
  );
  assertAbsoluteCeiling(
    "maxRunAbsoluteWallClockMs",
    options.limits.maxRunAbsoluteWallClockMs,
    options.limits.maxRunWallClockMs,
  );
  assertAbsoluteCeiling(
    "maxTicketAbsoluteWallClockMs",
    options.limits.maxTicketAbsoluteWallClockMs,
    options.limits.maxTicketWallClockMs,
  );
  assertNonNegativeTimestamp("startedAtMs", options.startedAtMs);

  return {
    limits: { ...options.limits },
    startedAtMs: options.startedAtMs,
    activeExecutionMs: 0,
    pausedDurationMs: 0,
    queuedDurationMs: 0,
    timingPhase: "active",
    lastTimingTransitionAtMs: options.startedAtMs,
    totalSubagentSpawns: 0,
    tickets: {},
  };
}

export function snapshotExecutionTiming(
  record: TimedClockRecord,
  nowMs: number,
): TimingSnapshot {
  assertNonNegativeTimestamp("nowMs", nowMs);
  return computeTimingSnapshot(record, nowMs);
}

function getOrCreateTicketBudget(
  state: RunBudgetState,
  ticketId: string,
  nowMs: number,
): TicketBudgetState {
  const existing = state.tickets[ticketId];
  if (existing !== undefined) {
    return existing;
  }
  return {
    ticketId,
    startedAtMs: nowMs,
    activeExecutionMs: 0,
    pausedDurationMs: 0,
    queuedDurationMs: 0,
    timingPhase: state.timingPhase,
    lastTimingTransitionAtMs: nowMs,
    subagentSpawns: 0,
    techRetries: 0,
    codeFixRounds: 0,
    activeTiers: {},
    tierSwitches: [],
  };
}

interface LimitCheckSpec {
  readonly scopeLabel: string;
  readonly ticketId: string;
  readonly timing: TimingSnapshot;
  readonly maxActiveMs: number;
  readonly maxAbsoluteMs?: number;
  readonly spawns: number;
  readonly maxSpawns: number;
  readonly activeCode: "run_wall_clock_exceeded" | "ticket_wall_clock_exceeded";
  readonly absoluteCode:
    | "run_absolute_wall_clock_exceeded"
    | "ticket_absolute_wall_clock_exceeded";
  readonly spawnCode: "run_spawn_limit_exceeded" | "ticket_spawn_limit_exceeded";
}

function evaluateClockAndSpawnLimits(
  spec: LimitCheckSpec,
): DispatchCheckResult | undefined {
  if (spec.timing.activeExecutionMs >= spec.maxActiveMs) {
    return {
      allowed: false,
      code: spec.activeCode,
      message: `${spec.scopeLabel} active execution limit reached (${spec.timing.activeExecutionMs}ms >= ${spec.maxActiveMs}ms; paused=${spec.timing.pausedDurationMs}ms, queued=${spec.timing.queuedDurationMs}ms)`,
      ticketId: spec.ticketId,
    };
  }
  if (
    spec.maxAbsoluteMs !== undefined &&
    spec.timing.absoluteWallClockMs >= spec.maxAbsoluteMs
  ) {
    return {
      allowed: false,
      code: spec.absoluteCode,
      message: `${spec.scopeLabel} absolute wall-clock ceiling reached (${spec.timing.absoluteWallClockMs}ms >= ${spec.maxAbsoluteMs}ms)`,
      ticketId: spec.ticketId,
    };
  }
  if (spec.spawns >= spec.maxSpawns) {
    return {
      allowed: false,
      code: spec.spawnCode,
      message: `${spec.scopeLabel} max subagent spawns reached (${spec.spawns} >= ${spec.maxSpawns})`,
      ticketId: spec.ticketId,
    };
  }
  return undefined;
}

function computeLiveDispatchTiming(
  record: TimedClockRecord,
  nowMs: number,
): TimingSnapshot {
  const snap = computeTimingSnapshot(record, nowMs);
  if (record.timingPhase !== "completed") {
    return snap;
  }
  return {
    ...snap,
    absoluteWallClockMs: Math.max(0, nowMs - record.startedAtMs),
  };
}

function checkRunLimits(
  state: RunBudgetState,
  ticketId: string,
  nowMs: number,
): DispatchCheckResult | undefined {
  return evaluateClockAndSpawnLimits({
    scopeLabel: "Run",
    ticketId,
    timing: computeLiveDispatchTiming(state, nowMs),
    maxActiveMs: state.limits.maxRunWallClockMs,
    ...(state.limits.maxRunAbsoluteWallClockMs !== undefined
      ? { maxAbsoluteMs: state.limits.maxRunAbsoluteWallClockMs }
      : {}),
    spawns: state.totalSubagentSpawns,
    maxSpawns: state.limits.maxRunSubagentSpawns,
    activeCode: "run_wall_clock_exceeded",
    absoluteCode: "run_absolute_wall_clock_exceeded",
    spawnCode: "run_spawn_limit_exceeded",
  });
}

function checkTicketLimits(
  state: RunBudgetState,
  ticketId: string,
  nowMs: number,
): DispatchCheckResult | undefined {
  const ticket = state.tickets[ticketId];
  if (!ticket) {
    return undefined;
  }
  return evaluateClockAndSpawnLimits({
    scopeLabel: `Ticket "${ticketId}"`,
    ticketId,
    timing: computeLiveDispatchTiming(ticket, nowMs),
    maxActiveMs: state.limits.maxTicketWallClockMs,
    ...(state.limits.maxTicketAbsoluteWallClockMs !== undefined
      ? { maxAbsoluteMs: state.limits.maxTicketAbsoluteWallClockMs }
      : {}),
    spawns: ticket.subagentSpawns,
    maxSpawns: state.limits.maxTicketSubagentSpawns,
    activeCode: "ticket_wall_clock_exceeded",
    absoluteCode: "ticket_absolute_wall_clock_exceeded",
    spawnCode: "ticket_spawn_limit_exceeded",
  });
}

export function canDispatchSubagent(
  state: RunBudgetState,
  options: { readonly ticketId: string; readonly nowMs: number },
): DispatchCheckResult {
  assertNonNegativeTimestamp("nowMs", options.nowMs);
  const runBlocked = checkRunLimits(state, options.ticketId, options.nowMs);
  if (runBlocked) {
    return runBlocked;
  }
  const ticketBlocked = checkTicketLimits(
    state,
    options.ticketId,
    options.nowMs,
  );
  if (ticketBlocked) {
    return ticketBlocked;
  }
  return { allowed: true };
}

export function recordSubagentSpawn(
  state: RunBudgetState,
  options: {
    readonly ticketId: string;
    readonly nowMs: number;
    readonly nowIso?: string;
  },
): RecordSubagentSpawnResult {
  const check = canDispatchSubagent(state, {
    ticketId: options.ticketId,
    nowMs: options.nowMs,
  });

  if (!check.allowed) {
    const pausedAt =
      options.nowIso !== undefined
        ? options.nowIso
        : new Date(options.nowMs).toISOString();
    const pauseReason: PauseRecord = {
      code: check.code,
      message: check.message,
      ticketId: check.ticketId,
      pausedAt,
    };
    return {
      allowed: false,
      code: check.code,
      message: check.message,
      pauseReason,
      state,
    };
  }

  const activeRunState: RunBudgetState =
    state.timingPhase !== "active"
      ? applyTimingPhase(state, "active", options.nowMs)
      : state;
  const ticket = getOrCreateTicketBudget(
    activeRunState,
    options.ticketId,
    options.nowMs,
  );
  const activeTicket: TicketBudgetState =
    ticket.timingPhase !== "active"
      ? applyTimingPhase(ticket, "active", options.nowMs)
      : ticket;
  const updatedTicket: TicketBudgetState = {
    ...activeTicket,
    subagentSpawns: activeTicket.subagentSpawns + 1,
  };
  return {
    allowed: true,
    state: {
      ...activeRunState,
      totalSubagentSpawns: activeRunState.totalSubagentSpawns + 1,
      tickets: {
        ...activeRunState.tickets,
        [options.ticketId]: updatedTicket,
      },
    },
  };
}

function resolveSyncedTicketPhase(
  ticket: TicketBudgetState,
  nextRunPhase: ExecutionTimingPhase,
): ExecutionTimingPhase {
  if (ticket.timingPhase === "completed") {
    return "completed";
  }
  if (nextRunPhase === "paused" || nextRunPhase === "completed") {
    return nextRunPhase;
  }
  if (nextRunPhase === "active" && ticket.timingPhase === "paused") {
    return ticket.phaseBeforePause ?? "active";
  }
  if (nextRunPhase === "queued" && ticket.timingPhase === "active") {
    return "queued";
  }
  return ticket.timingPhase;
}

export function transitionRunTimingPhase(
  state: RunBudgetState,
  options: {
    readonly phase: ExecutionTimingPhase;
    readonly nowMs: number;
  },
): RunBudgetState {
  const nextRun: RunBudgetState = applyTimingPhase(
    state,
    options.phase,
    options.nowMs,
  );
  const nextTickets: Record<string, TicketBudgetState> = {};
  for (const [ticketId, ticket] of Object.entries(nextRun.tickets)) {
    const targetPhase = resolveSyncedTicketPhase(ticket, options.phase);
    nextTickets[ticketId] =
      targetPhase !== ticket.timingPhase
        ? applyTimingPhase(ticket, targetPhase, options.nowMs)
        : ticket;
  }
  return {
    ...nextRun,
    tickets: nextTickets,
  };
}

export function transitionTicketTimingPhase(
  state: RunBudgetState,
  options: {
    readonly ticketId: string;
    readonly phase: ExecutionTimingPhase;
    readonly nowMs: number;
  },
): RunBudgetState {
  assertNonNegativeTimestamp("nowMs", options.nowMs);
  return updateTicketBudget(state, options.ticketId, options.nowMs, (ticket) =>
    applyTimingPhase(ticket, options.phase, options.nowMs),
  );
}

function assertNonEmptyLabel(label: string, value: string): void {
  if (!isNonEmptyString(value)) {
    throw new BudgetValidationError(`${label} must be a non-empty string`);
  }
}

export function recordFirstVerificationTiming(
  state: RunBudgetState,
  options: {
    readonly ticketId: string;
    readonly round: number;
    readonly seatId: string;
    readonly startedAtMs: number;
    readonly completedAtMs: number;
    readonly pausedDuringAttemptMs?: number;
  },
): RunBudgetState {
  assertNonEmptyLabel("ticketId", options.ticketId);
  assertPositiveLimit("round", options.round);
  assertNonEmptyLabel("seatId", options.seatId);
  assertNonNegativeTimestamp("startedAtMs", options.startedAtMs);
  assertNonNegativeTimestamp("completedAtMs", options.completedAtMs);
  const pausedDuringAttemptMs = options.pausedDuringAttemptMs ?? 0;
  assertNonNegativeTimestamp("pausedDuringAttemptMs", pausedDuringAttemptMs);
  return updateTicketBudget(
    state,
    options.ticketId,
    options.startedAtMs,
    (ticket) => {
      if (ticket.firstVerificationTiming !== undefined) {
        return ticket;
      }
      return {
        ...ticket,
        firstVerificationTiming: {
          ticketId: options.ticketId,
          round: options.round,
          seatId: options.seatId,
          elapsedMs: Math.max(
            0,
            options.completedAtMs - options.startedAtMs - pausedDuringAttemptMs,
          ),
          startedAtMs: options.startedAtMs,
          completedAtMs: options.completedAtMs,
        },
      };
    },
  );
}

interface ColdBuildTracker {
  earliestVerifyStartMs?: number;
  firstVerificationElapsedMs?: number;
  maxFirstVerificationElapsedMs?: number;
  coldBuildTicketId?: string;
}

function toTicketTimingObservability(
  ticket: TicketBudgetState,
  nowMs: number,
): TicketTimingObservability {
  const snap = computeTimingSnapshot(ticket, nowMs);
  const firstVerify = ticket.firstVerificationTiming;
  return {
    ticketId: ticket.ticketId,
    activeExecutionMs: snap.activeExecutionMs,
    pausedDurationMs: snap.pausedDurationMs,
    queuedDurationMs: snap.queuedDurationMs,
    absoluteWallClockMs: snap.absoluteWallClockMs,
    ...(firstVerify !== undefined
      ? { firstVerificationElapsedMs: firstVerify.elapsedMs }
      : {}),
  };
}

function trackEarliestVerification(
  tracker: ColdBuildTracker,
  firstVerify: FirstVerificationTiming,
): void {
  if (
    tracker.earliestVerifyStartMs === undefined ||
    firstVerify.startedAtMs < tracker.earliestVerifyStartMs
  ) {
    tracker.earliestVerifyStartMs = firstVerify.startedAtMs;
    tracker.firstVerificationElapsedMs = firstVerify.elapsedMs;
  }
}

function trackSlowestVerification(
  tracker: ColdBuildTracker,
  ticketId: string,
  firstVerify: FirstVerificationTiming,
): void {
  if (
    tracker.maxFirstVerificationElapsedMs === undefined ||
    firstVerify.elapsedMs > tracker.maxFirstVerificationElapsedMs
  ) {
    tracker.maxFirstVerificationElapsedMs = firstVerify.elapsedMs;
    tracker.coldBuildTicketId = ticketId;
  }
}

function extractColdBuildSummaryFields(tracker: ColdBuildTracker): {
  readonly firstVerificationElapsedMs?: number;
  readonly maxFirstVerificationElapsedMs?: number;
  readonly coldBuildTicketId?: string;
} {
  return {
    ...(tracker.firstVerificationElapsedMs !== undefined
      ? { firstVerificationElapsedMs: tracker.firstVerificationElapsedMs }
      : {}),
    ...(tracker.maxFirstVerificationElapsedMs !== undefined
      ? { maxFirstVerificationElapsedMs: tracker.maxFirstVerificationElapsedMs }
      : {}),
    ...(tracker.coldBuildTicketId !== undefined
      ? { coldBuildTicketId: tracker.coldBuildTicketId }
      : {}),
  };
}

export function summarizeRunTimingObservability(
  state: RunBudgetState,
  nowMs: number,
): RunTimingObservability {
  assertNonNegativeTimestamp("nowMs", nowMs);
  const runSnap = computeTimingSnapshot(state, nowMs);
  const tickets: TicketTimingObservability[] = [];
  const tracker: ColdBuildTracker = {};

  for (const ticket of Object.values(state.tickets)) {
    tickets.push(toTicketTimingObservability(ticket, nowMs));
    if (ticket.firstVerificationTiming !== undefined) {
      trackEarliestVerification(tracker, ticket.firstVerificationTiming);
      trackSlowestVerification(
        tracker,
        ticket.ticketId,
        ticket.firstVerificationTiming,
      );
    }
  }

  return {
    activeExecutionMs: runSnap.activeExecutionMs,
    pausedDurationMs: runSnap.pausedDurationMs,
    queuedDurationMs: runSnap.queuedDurationMs,
    absoluteWallClockMs: runSnap.absoluteWallClockMs,
    ...extractColdBuildSummaryFields(tracker),
    tickets,
  };
}

function updateTicketBudget(
  state: RunBudgetState,
  ticketId: string,
  nowMs: number,
  updater: (ticket: TicketBudgetState) => TicketBudgetState,
): RunBudgetState {
  const ticket = getOrCreateTicketBudget(state, ticketId, nowMs);
  return {
    ...state,
    tickets: {
      ...state.tickets,
      [ticketId]: updater(ticket),
    },
  };
}

function createTicketCounterRecorder(
  field: "techRetries" | "codeFixRounds",
): (
  state: RunBudgetState,
  options: { readonly ticketId: string; readonly nowMs: number },
) => RunBudgetState {
  return (state, options) =>
    updateTicketBudget(state, options.ticketId, options.nowMs, (ticket) => ({
      ...ticket,
      [field]: ticket[field] + 1,
    }));
}

export const recordTechRetry = createTicketCounterRecorder("techRetries");
export const recordCodeFixRound = createTicketCounterRecorder("codeFixRounds");

export function switchModelTier(
  state: RunBudgetState,
  options: {
    readonly ticketId: string;
    readonly role: RoleName;
    readonly toTier: ModelTierLevel;
    readonly reason: string;
    readonly nowMs: number;
    readonly nowIso?: string;
  },
): RunBudgetState {
  return updateTicketBudget(state, options.ticketId, options.nowMs, (ticket) => {
    const currentTier = ticket.activeTiers[options.role];
    const fromTier: ModelTierLevel =
      currentTier !== undefined ? currentTier : "primary";
    const switchedAt =
      options.nowIso !== undefined
        ? options.nowIso
        : new Date(options.nowMs).toISOString();
    const switchEntry: ModelTierSwitchRecord = {
      role: options.role,
      fromTier,
      toTier: options.toTier,
      reason: options.reason,
      switchedAt,
      codeFixRoundsAtSwitch: ticket.codeFixRounds,
      techRetriesAtSwitch: ticket.techRetries,
    };
    return {
      ...ticket,
      activeTiers: {
        ...ticket.activeTiers,
        [options.role]: options.toTier,
      },
      tierSwitches: [...ticket.tierSwitches, switchEntry],
    };
  });
}
