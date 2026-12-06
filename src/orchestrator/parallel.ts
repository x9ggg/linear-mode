import { isNonEmptyString, isPositiveInteger } from "../domain/guards.ts";
import type { RoleName } from "../domain/types.ts";
import type { FrozenRunSnapshot } from "../preflight/gate.ts";
import type { ModelTierLevel, RunControlPlane } from "../state/checkpoint.ts";
import {
  type CircuitBreakerEvent,
  type CircuitBreakerState,
  createInitialCircuitBreakerState,
  resolveCircuitBreakerTicketTransition,
  resolveRoleAvailability,
  type RoleCapabilityRouting,
  type SchedulerTicketNode,
  selectFrontierTickets,
} from "./scheduler.ts";

export class ParallelSchedulerValidationError extends Error {
  override readonly name = "ParallelSchedulerValidationError";
}

export interface ParallelTicketNode extends SchedulerTicketNode {
  readonly touchedAreas?: readonly string[];
  readonly conflictWith?: readonly string[];
  readonly conflictGroup?: string;
}

export interface ConflictDeferral {
  readonly ticketId: string;
  readonly conflictsWithTicketIds: readonly string[];
}

export interface ConflictFreeBatchResult<
  T extends ParallelTicketNode = ParallelTicketNode,
> {
  readonly selected: readonly T[];
  readonly deferredByConflict: readonly ConflictDeferral[];
  readonly deferredByCapacity: readonly T[];
}

export interface VerificationLockMetrics {
  readonly activeCount: number;
  readonly maxObservedConcurrency: number;
  readonly totalAcquisitions: number;
  readonly serializedWaitCount: number;
}

export interface SerializedVerificationLock {
  readonly enabled: boolean;
  runExclusive<T>(
    ticketId: string,
    task: () => Promise<T> | T,
  ): Promise<T>;
  getMetrics(): VerificationLockMetrics;
}

export interface AllocatedWorktree {
  readonly worktreePath: string;
  readonly branchName: string;
}

export interface ParallelWorktreeExecutionContext {
  readonly ticket: ParallelTicketNode;
  readonly worktree: AllocatedWorktree;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly activeTiers: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
  readonly breakerState: CircuitBreakerState;
  readonly verificationLock: SerializedVerificationLock;
}

export type ParallelWorktreeResult =
  | {
      readonly status: "ready_to_merge";
      readonly prNumber: number;
      readonly headBranch: string;
      readonly headSha: string;
      readonly reviewSummary: string;
      readonly verificationSummary: string;
    }
  | {
      readonly status: "closed_investigation";
      readonly verifiedArtifactIds: readonly string[];
      readonly verifierApproved: true;
      readonly verificationSummary: string;
    }
  | {
      readonly status: "routed_human";
      readonly reason: string;
      readonly recoveryEntryPoint: string;
      readonly prNumber?: number;
    }
  | {
      readonly status: "circuit_breaker";
      readonly breaker: CircuitBreakerEvent;
      readonly recoveryEntryPoint: string;
      readonly prNumber?: number;
    };

export interface SequentialMergeInput {
  readonly ticket: ParallelTicketNode;
  readonly worktree: AllocatedWorktree;
  readonly prNumber: number;
  readonly headBranch: string;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly expectedBaseSha: string;
}

export type SequentialMergeOutcome =
  | {
      readonly status: "merged";
      readonly prNumber: number;
      readonly landedSha: string;
    }
  | {
      readonly status: "base_drifted_requeue";
      readonly reason: string;
    }
  | {
      readonly status: "rejected";
      readonly reason: string;
      readonly breaker?: CircuitBreakerEvent;
      readonly recoveryEntryPoint?: string;
    };

export interface ParallelBatchRecord {
  readonly batchNumber: number;
  readonly ticketIds: readonly string[];
  readonly worktreePaths: readonly string[];
  readonly deferredByConflict: readonly ConflictDeferral[];
}

export interface SequentialMergeReceipt {
  readonly ticketId: string;
  readonly prNumber: number;
  readonly baseShaBefore: string;
  readonly landedSha: string;
}

export interface RunParallelFrontierOptions {
  readonly runId: string;
  readonly tickets: readonly ParallelTicketNode[];
  readonly baseBranch: string;
  readonly initialBaseSha: string;
  readonly snapshot?: FrozenRunSnapshot;
  readonly maxParallelTickets?: number;
  readonly serializeVerification?: boolean;
  readonly maxRequeuePerTicket?: number;
  readonly controlPlane?: RunControlPlane;
  readonly expectedEpoch?: number;
  readonly roleRoutings?: readonly RoleCapabilityRouting[];
  readonly initialBreakerState?: CircuitBreakerState;
  readonly allocateWorktree: (input: {
    readonly runId: string;
    readonly ticketId: string;
    readonly baseBranch: string;
    readonly baseSha: string;
  }) => AllocatedWorktree | Promise<AllocatedWorktree>;
  readonly executeWorktreeTask: (
    context: ParallelWorktreeExecutionContext,
  ) => ParallelWorktreeResult | Promise<ParallelWorktreeResult>;
  readonly landVerifiedPr: (
    input: SequentialMergeInput,
  ) => SequentialMergeOutcome | Promise<SequentialMergeOutcome>;
}

export interface ParallelFrontierRunResult {
  readonly status: "completed" | "paused" | "halted";
  readonly maxParallelTickets: number;
  readonly serializeVerification: boolean;
  readonly currentBaseSha: string;
  readonly tickets: readonly ParallelTicketNode[];
  readonly breakerState: CircuitBreakerState;
  readonly batches: readonly ParallelBatchRecord[];
  readonly mergeOrder: readonly SequentialMergeReceipt[];
  readonly verificationMetrics: VerificationLockMetrics;
  readonly pausedDuringRun: boolean;
  readonly maxObservedWorktreeConcurrency: number;
}

function normalizeArea(area: string): string {
  const trimmed = area.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  return trimmed;
}

function areasOverlap(areaA: string, areaB: string): boolean {
  if (areaA === "*" || areaB === "*" || areaA === areaB) {
    return true;
  }
  return areaA.startsWith(`${areaB}/`) || areaB.startsWith(`${areaA}/`);
}

function hasOverlappingTouchedAreas(
  a: ParallelTicketNode,
  b: ParallelTicketNode,
): boolean {
  const { touchedAreas: rawA = [] } = a;
  const { touchedAreas: rawB = [] } = b;
  const areasA = rawA.map(normalizeArea).filter((area) => area !== "");
  const areasB = rawB.map(normalizeArea).filter((area) => area !== "");
  return areasA.some((first) => areasB.some((second) => areasOverlap(first, second)));
}

function ticketsConflict(a: ParallelTicketNode, b: ParallelTicketNode): boolean {
  const { conflictWith: aConflicts = [] } = a;
  const { conflictWith: bConflicts = [] } = b;
  if (aConflicts.includes(b.ticketId) || bConflicts.includes(a.ticketId)) {
    return true;
  }
  if (isNonEmptyString(a.conflictGroup) && a.conflictGroup === b.conflictGroup) {
    return true;
  }
  return hasOverlappingTouchedAreas(a, b);
}

export function selectConflictFreeBatch<T extends ParallelTicketNode>(
  runnable: readonly T[],
  maxParallelTickets = 1,
): ConflictFreeBatchResult<T> {
  if (!isPositiveInteger(maxParallelTickets)) {
    throw new ParallelSchedulerValidationError(
      `maxParallelTickets must be a positive safe integer, received ${String(maxParallelTickets)}`,
    );
  }

  const selected: T[] = [];
  const deferredByConflict: ConflictDeferral[] = [];
  const deferredByCapacity: T[] = [];

  for (const candidate of runnable) {
    if (selected.length >= maxParallelTickets) {
      deferredByCapacity.push(candidate);
      continue;
    }
    const conflicts = selected
      .filter((chosen) => ticketsConflict(candidate, chosen))
      .map((chosen) => chosen.ticketId);
    if (conflicts.length > 0) {
      deferredByConflict.push({
        ticketId: candidate.ticketId,
        conflictsWithTicketIds: conflicts,
      });
      continue;
    }
    selected.push(candidate);
  }

  return { selected, deferredByConflict, deferredByCapacity };
}

export function createSerializedVerificationLock(
  options: { readonly enabled?: boolean } = {},
): SerializedVerificationLock {
  const { enabled = true } = options;
  let locked = false;
  let activeCount = 0;
  let maxObservedConcurrency = 0;
  let totalAcquisitions = 0;
  let serializedWaitCount = 0;
  const waiters: (() => void)[] = [];

  async function acquire(): Promise<void> {
    if (!enabled) {
      return;
    }
    if (!locked) {
      locked = true;
      return;
    }
    serializedWaitCount += 1;
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  }

  function release(): void {
    if (!enabled) {
      return;
    }
    const next = waiters.shift();
    if (next !== undefined) {
      next();
      return;
    }
    locked = false;
  }

  return {
    enabled,
    async runExclusive<T>(
      _ticketId: string,
      task: () => Promise<T> | T,
    ): Promise<T> {
      await acquire();
      activeCount += 1;
      totalAcquisitions += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, activeCount);
      try {
        return await task();
      } finally {
        activeCount -= 1;
        release();
      }
    },
    getMetrics(): VerificationLockMetrics {
      return {
        activeCount,
        maxObservedConcurrency,
        totalAcquisitions,
        serializedWaitCount,
      };
    },
  };
}

interface ParallelWorktreeAssignment {
  readonly ticket: ParallelTicketNode;
  readonly worktree: AllocatedWorktree;
}

interface ParallelExecutionEntry {
  readonly assignment: ParallelWorktreeAssignment;
  readonly result: ParallelWorktreeResult;
}

interface ParallelRunState {
  readonly ticketMap: Map<string, ParallelTicketNode>;
  readonly requeueCounts: Map<string, number>;
  readonly capabilityFallbackRetried: Set<string>;
  breakerState: CircuitBreakerState;
  currentBaseSha: string;
  pausedDuringRun: boolean;
  activeWorktrees: number;
  maxObservedWorktreeConcurrency: number;
  readonly batches: ParallelBatchRecord[];
  readonly mergeOrder: SequentialMergeReceipt[];
}

function checkPaused(options: RunParallelFrontierOptions): boolean {
  if (
    options.controlPlane === undefined ||
    options.expectedEpoch === undefined
  ) {
    return false;
  }
  return !options.controlPlane
    .lease(options.expectedEpoch, "parallel-scheduler")
    .checkActive().active;
}

async function allocateIsolatedBatchWorktrees(
  batch: readonly ParallelTicketNode[],
  options: RunParallelFrontierOptions,
  baseSha: string,
): Promise<readonly ParallelWorktreeAssignment[]> {
  const seenPaths = new Set<string>();
  const assignments: ParallelWorktreeAssignment[] = [];

  for (const ticket of batch) {
    const worktree = await options.allocateWorktree({
      runId: options.runId,
      ticketId: ticket.ticketId,
      baseBranch: options.baseBranch,
      baseSha,
    });
    if (seenPaths.has(worktree.worktreePath)) {
      throw new ParallelSchedulerValidationError(
        `Duplicate worktree path "${worktree.worktreePath}" assigned to concurrent ticket "${ticket.ticketId}"`,
      );
    }
    seenPaths.add(worktree.worktreePath);
    assignments.push({ ticket, worktree });
  }
  return assignments;
}

async function executeBatchConcurrently(
  assignments: readonly ParallelWorktreeAssignment[],
  state: ParallelRunState,
  options: RunParallelFrontierOptions,
  activeTiers: Readonly<Partial<Record<RoleName, ModelTierLevel>>>,
  verificationLock: SerializedVerificationLock,
): Promise<readonly ParallelExecutionEntry[]> {
  return Promise.all(
    assignments.map(async (assignment) => {
      state.activeWorktrees += 1;
      state.maxObservedWorktreeConcurrency = Math.max(
        state.maxObservedWorktreeConcurrency,
        state.activeWorktrees,
      );
      try {
        const result = await options.executeWorktreeTask({
          ticket: assignment.ticket,
          worktree: assignment.worktree,
          baseBranch: options.baseBranch,
          baseSha: state.currentBaseSha,
          activeTiers,
          breakerState: state.breakerState,
          verificationLock,
        });
        return { assignment, result };
      } finally {
        state.activeWorktrees -= 1;
      }
    }),
  );
}

function recordBreakerInParallelState(
  state: ParallelRunState,
  ticket: ParallelTicketNode,
  breaker: CircuitBreakerEvent,
  recoveryEntryPoint: string,
  roleRoutings: readonly RoleCapabilityRouting[],
  prNumber?: number,
): void {
  const transition = resolveCircuitBreakerTicketTransition({
    state: state.breakerState,
    ticket,
    breaker,
    roleRoutings,
    retriedTicketIds: state.capabilityFallbackRetried,
    recoveryEntryPoint,
    ...(prNumber !== undefined ? { prNumber } : {}),
  });
  state.breakerState = transition.nextBreakerState;
  if (transition.action === "retry_fallback") {
    state.capabilityFallbackRetried.add(ticket.ticketId);
    return;
  }
  if (transition.action === "halt_ticket") {
    state.ticketMap.set(ticket.ticketId, {
      ...ticket,
      ...transition.ticketPatch,
    });
  }
}

function applyNonMergeWorktreeResult(
  state: ParallelRunState,
  ticket: ParallelTicketNode,
  result: Exclude<ParallelWorktreeResult, { readonly status: "ready_to_merge" }>,
  roleRoutings: readonly RoleCapabilityRouting[],
): void {
  if (result.status === "closed_investigation") {
    state.ticketMap.set(ticket.ticketId, {
      ...ticket,
      status: "completed",
      deliveryProof: {
        kind: "verified_investigation",
        verifiedArtifactIds: result.verifiedArtifactIds,
        verifierApproved: true,
      },
    });
    return;
  }
  if (result.status === "routed_human") {
    state.ticketMap.set(ticket.ticketId, {
      ...ticket,
      status: "human_queue",
      humanReason: result.reason,
      recoveryEntryPoint: result.recoveryEntryPoint,
      ...(result.prNumber !== undefined ? { prNumber: result.prNumber } : {}),
    });
    return;
  }
  recordBreakerInParallelState(
    state,
    ticket,
    result.breaker,
    result.recoveryEntryPoint,
    roleRoutings,
    result.prNumber,
  );
}

function applySequentialMergeOutcome(
  state: ParallelRunState,
  ticket: ParallelTicketNode,
  prNumber: number,
  outcome: SequentialMergeOutcome,
  maxRequeuePerTicket: number,
  roleRoutings: readonly RoleCapabilityRouting[],
): void {
  if (outcome.status === "merged") {
    const baseShaBefore = state.currentBaseSha;
    state.currentBaseSha = outcome.landedSha;
    state.mergeOrder.push({
      ticketId: ticket.ticketId,
      prNumber: outcome.prNumber,
      baseShaBefore,
      landedSha: outcome.landedSha,
    });
    state.ticketMap.set(ticket.ticketId, {
      ...ticket,
      status: "completed",
      prNumber: outcome.prNumber,
      deliveryProof: {
        kind: "merged_pr",
        prNumber: outcome.prNumber,
        remoteState: "MERGED",
        landedSha: outcome.landedSha,
      },
    });
    return;
  }
  if (outcome.status === "base_drifted_requeue") {
    const previous = state.requeueCounts.get(ticket.ticketId);
    const used = (previous !== undefined ? previous : 0) + 1;
    state.requeueCounts.set(ticket.ticketId, used);
    if (used <= maxRequeuePerTicket) {
      return;
    }
    state.ticketMap.set(ticket.ticketId, {
      ...ticket,
      status: "human_queue",
      prNumber,
      humanReason: `Exceeded max base-drift requeues (${maxRequeuePerTicket}): ${outcome.reason}`,
    });
    return;
  }
  if (outcome.breaker !== undefined) {
    const {
      recoveryEntryPoint = `Inspect rejected PR #${prNumber} for ${ticket.ticketId}`,
    } = outcome;
    recordBreakerInParallelState(
      state,
      ticket,
      outcome.breaker,
      recoveryEntryPoint,
      roleRoutings,
      prNumber,
    );
    return;
  }
  state.ticketMap.set(ticket.ticketId, {
    ...ticket,
    status: "human_queue",
    prNumber,
    humanReason: outcome.reason,
  });
}

async function reconcileBatchResultsSequentially(
  entries: readonly ParallelExecutionEntry[],
  state: ParallelRunState,
  options: RunParallelFrontierOptions,
  maxRequeuePerTicket: number,
  roleRoutings: readonly RoleCapabilityRouting[],
): Promise<void> {
  for (const { assignment, result } of entries) {
    if (result.status !== "ready_to_merge") {
      applyNonMergeWorktreeResult(
        state,
        assignment.ticket,
        result,
        roleRoutings,
      );
      continue;
    }
    if (state.breakerState.runHalted || checkPaused(options)) {
      return;
    }
    const outcome = await options.landVerifiedPr({
      ticket: assignment.ticket,
      worktree: assignment.worktree,
      prNumber: result.prNumber,
      headBranch: result.headBranch,
      headSha: result.headSha,
      baseBranch: options.baseBranch,
      expectedBaseSha: state.currentBaseSha,
    });
    applySequentialMergeOutcome(
      state,
      assignment.ticket,
      result.prNumber,
      outcome,
      maxRequeuePerTicket,
      roleRoutings,
    );
  }
}

function resolveFinalParallelStatus(
  state: ParallelRunState,
): ParallelFrontierRunResult["status"] {
  if (state.pausedDuringRun) {
    return "paused";
  }
  if (state.breakerState.runHalted) {
    return "halted";
  }
  return "completed";
}

function assertParallelPositiveInt(name: string, value: unknown): number {
  if (!isPositiveInteger(value)) {
    throw new ParallelSchedulerValidationError(
      `${name} must be a positive safe integer, received ${String(value)}`,
    );
  }
  return value;
}

function resolveMaxParallelTickets(options: RunParallelFrontierOptions): number {
  const raw =
    options.maxParallelTickets ?? options.snapshot?.maxParallelTickets ?? 1;
  return assertParallelPositiveInt("maxParallelTickets", raw);
}

function resolveSerializeVerification(
  options: RunParallelFrontierOptions,
): boolean {
  return (
    options.serializeVerification ??
    options.snapshot?.serializeVerification ??
    false
  );
}

function validateControlPlaneEpoch(options: RunParallelFrontierOptions): void {
  if (
    options.controlPlane !== undefined &&
    !isPositiveInteger(options.expectedEpoch)
  ) {
    throw new ParallelSchedulerValidationError(
      `expectedEpoch must be a positive safe integer when controlPlane is provided, received ${String(options.expectedEpoch)}`,
    );
  }
}

function resolveParallelExecutionSettings(
  options: RunParallelFrontierOptions,
): {
  readonly maxParallelTickets: number;
  readonly serializeVerification: boolean;
  readonly maxRequeuePerTicket: number;
} {
  const maxParallelTickets = resolveMaxParallelTickets(options);
  const serializeVerification = resolveSerializeVerification(options);
  const maxRequeuePerTicket = assertParallelPositiveInt(
    "maxRequeuePerTicket",
    options.maxRequeuePerTicket ?? 3,
  );
  validateControlPlaneEpoch(options);
  return { maxParallelTickets, serializeVerification, maxRequeuePerTicket };
}

export async function runParallelFrontier(
  options: RunParallelFrontierOptions,
): Promise<ParallelFrontierRunResult> {
  const { maxParallelTickets, serializeVerification, maxRequeuePerTicket } =
    resolveParallelExecutionSettings(options);
  const {
    roleRoutings = [],
    initialBreakerState = createInitialCircuitBreakerState(),
  } = options;

  const verificationLock = createSerializedVerificationLock({
    enabled: serializeVerification,
  });
  const state: ParallelRunState = {
    ticketMap: new Map(
      options.tickets.map((ticket) => [ticket.ticketId, { ...ticket }]),
    ),
    requeueCounts: new Map(),
    capabilityFallbackRetried: new Set(),
    breakerState: initialBreakerState,
    currentBaseSha: options.initialBaseSha,
    pausedDuringRun: false,
    activeWorktrees: 0,
    maxObservedWorktreeConcurrency: 0,
    batches: [],
    mergeOrder: [],
  };

  while (!state.breakerState.runHalted) {
    if (checkPaused(options)) {
      state.pausedDuringRun = true;
      break;
    }

    const frontier = selectFrontierTickets(
      [...state.ticketMap.values()],
      state.breakerState,
      { roleRoutings },
    );
    if (frontier.runnable.length === 0) {
      break;
    }

    const batch = selectConflictFreeBatch(
      frontier.runnable,
      maxParallelTickets,
    );
    const assignments = await allocateIsolatedBatchWorktrees(
      batch.selected,
      options,
      state.currentBaseSha,
    );
    state.batches.push({
      batchNumber: state.batches.length + 1,
      ticketIds: assignments.map((entry) => entry.ticket.ticketId),
      worktreePaths: assignments.map((entry) => entry.worktree.worktreePath),
      deferredByConflict: batch.deferredByConflict,
    });

    const availability = resolveRoleAvailability(
      roleRoutings,
      state.breakerState.disabledCapabilities,
    );
    const results = await executeBatchConcurrently(
      assignments,
      state,
      options,
      availability.activeTiers,
      verificationLock,
    );

    await reconcileBatchResultsSequentially(
      results,
      state,
      options,
      maxRequeuePerTicket,
      roleRoutings,
    );
  }

  return {
    status: resolveFinalParallelStatus(state),
    maxParallelTickets,
    serializeVerification,
    currentBaseSha: state.currentBaseSha,
    tickets: [...state.ticketMap.values()],
    breakerState: state.breakerState,
    batches: state.batches,
    mergeOrder: state.mergeOrder,
    verificationMetrics: verificationLock.getMetrics(),
    pausedDuringRun: state.pausedDuringRun,
    maxObservedWorktreeConcurrency: state.maxObservedWorktreeConcurrency,
  };
}
