import {
  isFiniteNonNegativeNumber,
  isPositiveInteger,
} from "../domain/guards.ts";
import type { RoleName } from "../domain/types.ts";
import type { ModelTierLevel, PauseRecord } from "./internal/errors.ts";

export interface BudgetLimits {
  readonly maxRunWallClockMs: number;
  readonly maxRunSubagentSpawns: number;
  readonly maxTicketWallClockMs: number;
  readonly maxTicketSubagentSpawns: number;
}

export type BudgetBlockCode =
  | "run_paused"
  | "run_wall_clock_exceeded"
  | "run_spawn_limit_exceeded"
  | "ticket_wall_clock_exceeded"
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

export interface TicketBudgetState {
  readonly ticketId: string;
  readonly startedAtMs: number;
  readonly subagentSpawns: number;
  readonly techRetries: number;
  readonly codeFixRounds: number;
  readonly activeTiers: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
  readonly tierSwitches: readonly ModelTierSwitchRecord[];
}

export interface RunBudgetState {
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
  if (!isFiniteNonNegativeNumber(options.startedAtMs)) {
    throw new BudgetValidationError(
      `startedAtMs must be a finite non-negative number, received ${String(options.startedAtMs)}`,
    );
  }

  return {
    limits: { ...options.limits },
    startedAtMs: options.startedAtMs,
    totalSubagentSpawns: 0,
    tickets: {},
  };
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
    subagentSpawns: 0,
    techRetries: 0,
    codeFixRounds: 0,
    activeTiers: {},
    tierSwitches: [],
  };
}

function checkRunLimits(
  state: RunBudgetState,
  ticketId: string,
  nowMs: number,
): DispatchCheckResult | undefined {
  const runElapsed = nowMs - state.startedAtMs;
  if (runElapsed >= state.limits.maxRunWallClockMs) {
    return {
      allowed: false,
      code: "run_wall_clock_exceeded",
      message: `Run wall-clock limit reached (${runElapsed}ms >= ${state.limits.maxRunWallClockMs}ms)`,
      ticketId,
    };
  }
  if (state.totalSubagentSpawns >= state.limits.maxRunSubagentSpawns) {
    return {
      allowed: false,
      code: "run_spawn_limit_exceeded",
      message: `Run max subagent spawns reached (${state.totalSubagentSpawns} >= ${state.limits.maxRunSubagentSpawns})`,
      ticketId,
    };
  }
  return undefined;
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
  const ticketElapsed = nowMs - ticket.startedAtMs;
  if (ticketElapsed >= state.limits.maxTicketWallClockMs) {
    return {
      allowed: false,
      code: "ticket_wall_clock_exceeded",
      message: `Ticket "${ticketId}" wall-clock limit reached (${ticketElapsed}ms >= ${state.limits.maxTicketWallClockMs}ms)`,
      ticketId,
    };
  }
  if (ticket.subagentSpawns >= state.limits.maxTicketSubagentSpawns) {
    return {
      allowed: false,
      code: "ticket_spawn_limit_exceeded",
      message: `Ticket "${ticketId}" max subagent spawns reached (${ticket.subagentSpawns} >= ${state.limits.maxTicketSubagentSpawns})`,
      ticketId,
    };
  }
  return undefined;
}

export function canDispatchSubagent(
  state: RunBudgetState,
  options: { readonly ticketId: string; readonly nowMs: number },
): DispatchCheckResult {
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

  const ticket = getOrCreateTicketBudget(state, options.ticketId, options.nowMs);
  const updatedTicket: TicketBudgetState = {
    ...ticket,
    subagentSpawns: ticket.subagentSpawns + 1,
  };
  return {
    allowed: true,
    state: {
      ...state,
      totalSubagentSpawns: state.totalSubagentSpawns + 1,
      tickets: {
        ...state.tickets,
        [options.ticketId]: updatedTicket,
      },
    },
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
