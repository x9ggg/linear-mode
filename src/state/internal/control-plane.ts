import { hostname } from "node:os";
import type { ExecutionTimingPhase, RoleName } from "../../domain/types.ts";
import {
  type BudgetBlockCode,
  canDispatchSubagent,
  recordCodeFixRound,
  recordFirstVerificationTiming,
  recordSubagentSpawn,
  recordTechRetry,
  switchModelTier,
  transitionRunTimingPhase,
  transitionTicketTimingPhase,
} from "../budget.ts";
import {
  type ExecuteExternalWriteOptions,
  type ExecuteExternalWriteResult,
  type ExternalWriteKind,
  type IntentJournal,
  type PendingIntentRecord,
  type ReconcilePendingIntentsResult,
  type RemoteIntentReconciler,
  resolveMatchingRef,
} from "../intents.ts";
import {
  loadIntentJournalFromPort,
  preparePendingIntentFromPort,
  reconcilePendingIntentsWithPort,
  settlePendingIntentFromPort,
} from "./intents-port.ts";
import {
  assertOutsideWorktrees,
  resolveRunStatePaths,
  type RunStatePaths,
  StatePathError,
} from "../paths.ts";
import {
  assertNonEmptyField,
  assertPositiveIntegerEpoch,
  CheckpointValidationError,
  type InactiveRunStatus,
  type LockMetadata,
  type ModelTierLevel,
  type PauseRecord,
  type RunCheckpoint,
  type RunStatus,
  StaleLeaseEpochError,
  type WatchdogCheckpointState,
  type WatchdogPauseReason,
} from "./errors.ts";
import {
  buildBeginHumanPauseDraft,
  buildReconcileHumanPauseDraft,
  buildRecordOperationsDraft,
  buildResumeHumanPauseDraft,
  type HumanPauseLifecycle,
} from "./human-pause.ts";
import { parseAndNormalizeCheckpoint } from "./normalization.ts";
import type {
  PosixLockRetryOptions,
  StatePersistencePort,
} from "./persistence.ts";

export interface OpenRunControlPlaneOptions extends PosixLockRetryOptions {
  readonly runId: string;
  readonly stateRoot?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly worktreePaths?: readonly string[];
  readonly now?: () => string;
  readonly nowMs?: () => number;
}

export type RunArtifactKind = "run_ledger" | "playbook_routes" | "audit_digest";

export interface ArtifactCodec<T> {
  readonly parse: (raw: unknown, filePath: string) => T;
  readonly onInvalidJson: (filePath: string) => Error;
  readonly onMissing: (filePath: string) => T;
}

export type WorktreeSafetyResult =
  | { readonly safe: true }
  | {
      readonly safe: false;
      readonly code: "state_inside_worktree";
      readonly reason: string;
    };

export interface RunControlInspect {
  readonly paths: RunStatePaths;
  now(): string;
  nowMs(): number;
  checkpoint(): RunCheckpoint;
  checkpointIfExists(): RunCheckpoint | undefined;
  intents(): IntentJournal;
  intent(idempotencyKey: string): PendingIntentRecord | undefined;
  artifact<T>(kind: RunArtifactKind, codec: ArtifactCodec<T>): T;
  worktreeSafety(worktreePaths: readonly string[]): WorktreeSafetyResult;
}

export interface InactiveRunResult {
  readonly active: false;
  readonly status: InactiveRunStatus;
  readonly code: "run_paused" | "run_not_running";
  readonly reason: string;
  readonly checkpoint: RunCheckpoint;
}

export type ReserveSpawnResult =
  | {
      readonly active: true;
      readonly allowed: true;
      readonly hasBudget: boolean;
      readonly checkpoint: RunCheckpoint;
    }
  | {
      readonly active: true;
      readonly allowed: false;
      readonly code: Exclude<BudgetBlockCode, "run_paused">;
      readonly message: string;
      readonly pauseReason?: PauseRecord;
      readonly checkpoint: RunCheckpoint;
    };

export interface SwitchModelTierLeaseOptions {
  readonly ticketId: string;
  readonly role: RoleName;
  readonly toTier: ModelTierLevel;
  readonly reason: string;
  readonly reserveSpawn?: boolean;
  readonly nowMs?: number;
}

export type SwitchModelTierLeaseResult =
  | {
      readonly active: true;
      readonly allowed: true;
      readonly checkpoint: RunCheckpoint;
      readonly codeFixRoundsPreserved: number;
    }
  | {
      readonly active: true;
      readonly allowed: false;
      readonly code: Exclude<BudgetBlockCode, "run_paused">;
      readonly message: string;
      readonly pauseReason: PauseRecord;
      readonly checkpoint: RunCheckpoint;
    };

export interface RecordTicketCounterOptions {
  readonly ticketId: string;
  readonly counter: "techRetries" | "codeFixRounds";
  readonly nowMs?: number;
}

export interface SetTicketTimingPhaseOptions {
  readonly ticketId: string;
  readonly phase: ExecutionTimingPhase;
  readonly nowMs?: number;
}

export interface RecordFirstVerificationTimingOptions {
  readonly ticketId: string;
  readonly round: number;
  readonly seatId: string;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly pausedDuringAttemptMs?: number;
}

export interface UpdateBudgetStateResult {
  readonly active: true;
  readonly updated: boolean;
  readonly checkpoint: RunCheckpoint;
}

export type RecordTicketCounterResult = UpdateBudgetStateResult;

export type MutateArtifactOutcome<T, TResult = T> =
  | { readonly commit: true; readonly nextValue: T; readonly result: TResult }
  | { readonly commit: false; readonly result: TResult };

export interface MutateArtifactResult<TResult> {
  readonly active: true;
  readonly committed: boolean;
  readonly result: TResult;
}

export interface FinishRunOptions {
  readonly status: "completed" | "failed";
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ActiveLease {
  readonly expectedEpoch: number;
  readonly holderId: string;

  checkActive():
    | { readonly active: true; readonly checkpoint: RunCheckpoint }
    | InactiveRunResult;

  reserveSpawn(
    ticketId: string,
    options?: {
      readonly mode?: "reserve" | "precheck";
      readonly nowMs?: number;
    },
  ): ReserveSpawnResult | InactiveRunResult;

  switchModelTier(
    options: SwitchModelTierLeaseOptions,
  ): SwitchModelTierLeaseResult | InactiveRunResult;

  recordTicketCounter(
    options: RecordTicketCounterOptions,
  ): RecordTicketCounterResult | InactiveRunResult;

  setTicketTimingPhase(
    options: SetTicketTimingPhaseOptions,
  ): UpdateBudgetStateResult | InactiveRunResult;

  recordFirstVerificationTiming(
    options: RecordFirstVerificationTimingOptions,
  ): UpdateBudgetStateResult | InactiveRunResult;

  executeExternalWrite<TKind extends ExternalWriteKind>(
    options: ExecuteExternalWriteOptions<TKind>,
  ): Promise<ExecuteExternalWriteResult<TKind> | InactiveRunResult>;

  mutateArtifact<T, TResult = T>(
    kind: RunArtifactKind,
    codec: ArtifactCodec<T>,
    mutator: (
      current: T,
      checkpoint: RunCheckpoint,
    ) => MutateArtifactOutcome<T, TResult>,
  ): MutateArtifactResult<TResult> | InactiveRunResult;

  writeArtifact(
    kind: RunArtifactKind,
    value: unknown,
  ): { readonly active: true; readonly filePath: string } | InactiveRunResult;

  updateCoordinatorPane(
    paneId: string,
  ): { readonly active: true; readonly checkpoint: RunCheckpoint } | InactiveRunResult;

  finish(
    options: FinishRunOptions,
  ): { readonly active: true; readonly checkpoint: RunCheckpoint } | InactiveRunResult;
}

export interface InitCheckpointOptions {
  readonly holderId: string;
  readonly tier?: ModelTierLevel;
  readonly paneId?: string;
  readonly budget?: RunCheckpoint["budget"];
  readonly watchdog?: WatchdogCheckpointState;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface BumpLeaseEpochOptions {
  readonly nextHolderId: string;
  readonly tier: ModelTierLevel;
  readonly paneId?: string;
  readonly expectedCurrentEpoch?: number;
  readonly status?: RunStatus;
  readonly pauseReason?: PauseRecord;
  readonly nowMs?: number;
}

export interface PauseForWatchdogOptions {
  readonly expectedCurrentEpoch?: number;
  readonly nextHolderId: string;
  readonly tier: ModelTierLevel;
  readonly reason: WatchdogPauseReason;
  readonly message: string;
  readonly notify: (pausedCheckpoint: RunCheckpoint) => Promise<void> | void;
  readonly nowMs?: number;
}

export interface PauseForWatchdogResult {
  readonly checkpoint: RunCheckpoint;
  readonly alreadyNotified: boolean;
  readonly notificationSent: boolean;
}

export interface LifecycleReconcilePendingIntentsOptions {
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly reconciler: RemoteIntentReconciler;
  readonly filter?: (intent: PendingIntentRecord) => boolean;
}

export interface RunControlLifecycle {
  init(options: InitCheckpointOptions): RunCheckpoint;
  bumpLeaseEpoch(options: BumpLeaseEpochOptions): RunCheckpoint;
  pauseForWatchdog(
    options: PauseForWatchdogOptions,
  ): Promise<PauseForWatchdogResult>;
  readonly humanPause: HumanPauseLifecycle;
  reconcilePendingIntents(
    options: LifecycleReconcilePendingIntentsOptions,
  ): Promise<ReconcilePendingIntentsResult>;
  writeAuditDigestOffline(digest: unknown): string;
}

export interface RunControlPlane {
  readonly inspect: RunControlInspect;
  lease(expectedEpoch: number, holderId?: string): ActiveLease;
  readonly lifecycle: RunControlLifecycle;
}

interface ControlPlaneContext {
  readonly paths: RunStatePaths;
  readonly persistence: StatePersistencePort;
  readonly now: () => string;
  readonly nowMs: () => number;
}

function buildLockMetadata(
  holderId: string,
  expectedEpoch: number | null,
  acquiredAt: string,
): LockMetadata {
  return {
    holderId,
    expectedEpoch,
    pid: process.pid,
    hostname: hostname(),
    acquiredAt,
  };
}

function resolveArtifactPath(
  paths: RunStatePaths,
  kind: RunArtifactKind,
): string {
  switch (kind) {
    case "run_ledger":
      return paths.ledgerFile;
    case "playbook_routes":
      return paths.playbookRoutesFile;
    case "audit_digest":
      return paths.auditDigestFile;
  }
}

function readCheckpointOptional(ctx: ControlPlaneContext): RunCheckpoint | undefined {
  const filePath = ctx.paths.checkpointFile;
  const loaded = ctx.persistence.readOptionalJson(
    filePath,
    () =>
      new CheckpointValidationError(
        filePath,
        "checkpoint file contains invalid JSON",
      ),
  );
  if (!loaded.found) {
    return undefined;
  }
  return parseAndNormalizeCheckpoint(loaded.value, ctx.paths.runId, filePath);
}

function readCheckpointRequired(ctx: ControlPlaneContext): RunCheckpoint {
  const checkpoint = readCheckpointOptional(ctx);
  if (checkpoint === undefined) {
    throw new CheckpointValidationError(
      ctx.paths.checkpointFile,
      "checkpoint file does not exist",
    );
  }
  return checkpoint;
}

function commitNormalizedCheckpoint(
  ctx: ControlPlaneContext,
  draft: unknown,
): RunCheckpoint {
  const normalized = parseAndNormalizeCheckpoint(
    draft,
    ctx.paths.runId,
    ctx.paths.checkpointFile,
  );
  ctx.persistence.writeJsonAtomic(ctx.paths.checkpointFile, normalized);
  return normalized;
}

function buildInactiveRunResult(
  checkpoint: RunCheckpoint & { readonly status: InactiveRunStatus },
): InactiveRunResult {
  if (checkpoint.status === "paused") {
    return {
      active: false,
      status: "paused",
      code: "run_paused",
      reason:
        checkpoint.pauseReason?.message ??
        `Run "${checkpoint.runId}" is paused`,
      checkpoint,
    };
  }
  return {
    active: false,
    status: checkpoint.status,
    code: "run_not_running",
    reason: `Run "${checkpoint.runId}" has status "${checkpoint.status}"`,
    checkpoint,
  };
}

function withEpochLock<T>(
  ctx: ControlPlaneContext,
  expectedEpoch: number,
  holderId: string,
  action: (current: RunCheckpoint) => T,
): T {
  assertPositiveIntegerEpoch(expectedEpoch, ctx.paths.checkpointFile);
  assertNonEmptyField(holderId, "holderId", ctx.paths.checkpointFile);
  const lockMeta = buildLockMetadata(holderId, expectedEpoch, ctx.now());
  return ctx.persistence.withFileLock(ctx.paths.lockFile, lockMeta, () => {
    const current = readCheckpointRequired(ctx);
    if (current.leaseEpoch !== expectedEpoch) {
      throw new StaleLeaseEpochError({
        runId: current.runId,
        expectedEpoch,
        actualEpoch: current.leaseEpoch,
        holderId: current.coordinator.holderId,
      });
    }
    return action(current);
  });
}

function withActiveLease<T>(
  ctx: ControlPlaneContext,
  expectedEpoch: number,
  holderId: string,
  action: (current: RunCheckpoint) => T,
): T | InactiveRunResult {
  return withEpochLock(ctx, expectedEpoch, holderId, (current) => {
    if (current.status !== "running") {
      return buildInactiveRunResult({ ...current, status: current.status });
    }
    return action(current);
  });
}

function createInspectSurface(ctx: ControlPlaneContext): RunControlInspect {
  return {
    paths: ctx.paths,
    now: () => ctx.now(),
    nowMs: () => ctx.nowMs(),
    checkpoint: () => readCheckpointRequired(ctx),
    checkpointIfExists: () => readCheckpointOptional(ctx),
    intents: () => loadIntentJournalFromPort(ctx.persistence, ctx.paths),
    intent: (idempotencyKey) =>
      loadIntentJournalFromPort(ctx.persistence, ctx.paths).intents.find(
        (entry) => entry.idempotencyKey === idempotencyKey,
      ),
    artifact: <T>(kind: RunArtifactKind, codec: ArtifactCodec<T>): T => {
      const filePath = resolveArtifactPath(ctx.paths, kind);
      const loaded = ctx.persistence.readOptionalJson(filePath, () =>
        codec.onInvalidJson(filePath),
      );
      return loaded.found
        ? codec.parse(loaded.value, filePath)
        : codec.onMissing(filePath);
    },
    worktreeSafety: (worktreePaths) => {
      try {
        assertOutsideWorktrees(ctx.paths.runDir, worktreePaths);
        return { safe: true };
      } catch (error) {
        if (
          error instanceof StatePathError &&
          error.code === "state_inside_worktree"
        ) {
          return {
            safe: false,
            code: "state_inside_worktree",
            reason: error.message,
          };
        }
        throw error;
      }
    },
  };
}

function evaluateReserveSpawn(
  ctx: ControlPlaneContext,
  current: RunCheckpoint,
  ticketId: string,
  mode: "reserve" | "precheck",
  effectiveNowMs: number,
): ReserveSpawnResult {
  if (current.budget === undefined) {
    return {
      active: true,
      allowed: true,
      hasBudget: false,
      checkpoint: current,
    };
  }
  if (mode === "precheck") {
    const check = canDispatchSubagent(current.budget, {
      ticketId,
      nowMs: effectiveNowMs,
    });
    if (!check.allowed) {
      return {
        active: true,
        allowed: false,
        code: check.code,
        message: check.message,
        checkpoint: current,
      };
    }
    return {
      active: true,
      allowed: true,
      hasBudget: true,
      checkpoint: current,
    };
  }
  const timestamp = ctx.now();
  const evaluated = recordSubagentSpawn(current.budget, {
    ticketId,
    nowMs: effectiveNowMs,
    nowIso: timestamp,
  });
  if (evaluated.allowed) {
    const committed = commitNormalizedCheckpoint(ctx, {
      ...current,
      budget: evaluated.state,
      updatedAt: timestamp,
    });
    return {
      active: true,
      allowed: true,
      hasBudget: true,
      checkpoint: committed,
    };
  }
  return commitBudgetPausedOnRejection(
    ctx,
    current,
    evaluated,
    effectiveNowMs,
    timestamp,
  );
}

function commitBudgetPausedOnRejection(
  ctx: ControlPlaneContext,
  current: RunCheckpoint,
  evaluated: Extract<
    ReturnType<typeof recordSubagentSpawn>,
    { readonly allowed: false }
  >,
  effectiveNowMs: number,
  timestamp: string,
): {
  readonly active: true;
  readonly allowed: false;
  readonly code: typeof evaluated.code;
  readonly message: string;
  readonly pauseReason: PauseRecord;
  readonly checkpoint: RunCheckpoint;
} {
  const pausedBudget = transitionRunTimingPhase(evaluated.state, {
    phase: "paused",
    nowMs: effectiveNowMs,
  });
  const committed = commitNormalizedCheckpoint(ctx, {
    ...current,
    status: "paused",
    pauseReason: evaluated.pauseReason,
    budget: pausedBudget,
    updatedAt: timestamp,
  });
  return {
    active: true,
    allowed: false,
    code: evaluated.code,
    message: evaluated.message,
    pauseReason: evaluated.pauseReason,
    checkpoint: committed,
  };
}

function evaluateSwitchModelTier(
  ctx: ControlPlaneContext,
  current: RunCheckpoint,
  options: SwitchModelTierLeaseOptions,
): SwitchModelTierLeaseResult {
  if (current.budget === undefined) {
    return {
      active: true,
      allowed: true,
      checkpoint: current,
      codeFixRoundsPreserved: 0,
    };
  }
  const effectiveNowMs = options.nowMs ?? ctx.nowMs();
  const timestamp = ctx.now();
  let workingBudget = current.budget;
  if (options.reserveSpawn === true) {
    const evaluated = recordSubagentSpawn(workingBudget, {
      ticketId: options.ticketId,
      nowMs: effectiveNowMs,
      nowIso: timestamp,
    });
    if (!evaluated.allowed) {
      return commitBudgetPausedOnRejection(
        ctx,
        current,
        evaluated,
        effectiveNowMs,
        timestamp,
      );
    }
    workingBudget = evaluated.state;
  }

  const switchedBudget = switchModelTier(workingBudget, {
    ticketId: options.ticketId,
    role: options.role,
    toTier: options.toTier,
    reason: options.reason,
    nowMs: effectiveNowMs,
    nowIso: timestamp,
  });
  const committed = commitNormalizedCheckpoint(ctx, {
    ...current,
    budget: switchedBudget,
    updatedAt: timestamp,
  });
  return {
    active: true,
    allowed: true,
    checkpoint: committed,
    codeFixRoundsPreserved:
      switchedBudget.tickets[options.ticketId]?.codeFixRounds ?? 0,
  };
}

function evaluateRecordTicketCounter(
  ctx: ControlPlaneContext,
  current: RunCheckpoint,
  options: RecordTicketCounterOptions,
): RecordTicketCounterResult {
  if (current.budget === undefined) {
    return { active: true, updated: false, checkpoint: current };
  }
  const effectiveNowMs = options.nowMs ?? ctx.nowMs();
  const nextBudget =
    options.counter === "techRetries"
      ? recordTechRetry(current.budget, {
          ticketId: options.ticketId,
          nowMs: effectiveNowMs,
        })
      : recordCodeFixRound(current.budget, {
          ticketId: options.ticketId,
          nowMs: effectiveNowMs,
        });
  const committed = commitNormalizedCheckpoint(ctx, {
    ...current,
    budget: nextBudget,
    updatedAt: ctx.now(),
  });
  return { active: true, updated: true, checkpoint: committed };
}

function evaluateSetTicketTimingPhase(
  ctx: ControlPlaneContext,
  current: RunCheckpoint,
  options: SetTicketTimingPhaseOptions,
): UpdateBudgetStateResult {
  if (current.budget === undefined) {
    return { active: true, updated: false, checkpoint: current };
  }
  const existing = current.budget.tickets[options.ticketId];
  if (existing !== undefined && existing.timingPhase === options.phase) {
    return { active: true, updated: false, checkpoint: current };
  }
  const effectiveNowMs = options.nowMs ?? ctx.nowMs();
  const nextBudget = transitionTicketTimingPhase(current.budget, {
    ticketId: options.ticketId,
    phase: options.phase,
    nowMs: effectiveNowMs,
  });
  const committed = commitNormalizedCheckpoint(ctx, {
    ...current,
    budget: nextBudget,
    updatedAt: ctx.now(),
  });
  return { active: true, updated: true, checkpoint: committed };
}

function evaluateRecordFirstVerificationTiming(
  ctx: ControlPlaneContext,
  current: RunCheckpoint,
  options: RecordFirstVerificationTimingOptions,
): UpdateBudgetStateResult {
  if (current.budget === undefined) {
    return { active: true, updated: false, checkpoint: current };
  }
  const existing = current.budget.tickets[options.ticketId]?.firstVerificationTiming;
  if (existing !== undefined) {
    return { active: true, updated: false, checkpoint: current };
  }
  const nextBudget = recordFirstVerificationTiming(current.budget, options);
  const committed = commitNormalizedCheckpoint(ctx, {
    ...current,
    budget: nextBudget,
    updatedAt: ctx.now(),
  });
  return { active: true, updated: true, checkpoint: committed };
}

async function executeExternalWriteOnLease<TKind extends ExternalWriteKind>(
  ctx: ControlPlaneContext,
  expectedEpoch: number,
  holderId: string,
  options: ExecuteExternalWriteOptions<TKind>,
): Promise<ExecuteExternalWriteResult<TKind> | InactiveRunResult> {
  const phase1 = withActiveLease(ctx, expectedEpoch, holderId, () => ({
    active: true as const,
    decision: preparePendingIntentFromPort<TKind>(
      ctx.persistence,
      ctx.paths,
      expectedEpoch,
      options.precondition,
      ctx.now(),
    ),
  }));
  if (!phase1.active) {
    return phase1;
  }
  const { decision } = phase1;
  if (decision.mode === "reuse") {
    return {
      active: true,
      outcome: "reused",
      intent: decision.existing,
      remoteRef: decision.remoteRef,
    };
  }
  if (decision.mode === "pending_unreconciled") {
    return {
      active: true,
      outcome: "pending_unreconciled",
      idempotencyKey: decision.idempotencyKey,
      intent: decision.existing,
      reason: decision.reason,
    };
  }

  const outcome = await options.executeRemote(decision.pendingIntent);
  if (outcome.kind === "committed" || outcome.kind === "reconciled") {
    resolveMatchingRef(
      options.precondition.kind,
      outcome.remoteRef,
      ctx.paths.intentsFile,
    );
  }

  return withEpochLock(ctx, expectedEpoch, holderId, () =>
    settlePendingIntentFromPort(
      ctx.persistence,
      ctx.paths,
      expectedEpoch,
      options.precondition.kind,
      decision.pendingIntent,
      outcome,
      ctx.now(),
    ),
  );
}

function mutateArtifactOnLease<T, TResult = T>(
  ctx: ControlPlaneContext,
  expectedEpoch: number,
  holderId: string,
  kind: RunArtifactKind,
  codec: ArtifactCodec<T>,
  mutator: (
    current: T,
    checkpoint: RunCheckpoint,
  ) => MutateArtifactOutcome<T, TResult>,
): MutateArtifactResult<TResult> | InactiveRunResult {
  return withActiveLease(ctx, expectedEpoch, holderId, (checkpoint) => {
    const filePath = resolveArtifactPath(ctx.paths, kind);
    const loaded = ctx.persistence.readOptionalJson(filePath, () =>
      codec.onInvalidJson(filePath),
    );
    const currentArtifact = loaded.found
      ? codec.parse(loaded.value, filePath)
      : codec.onMissing(filePath);
    const outcome = mutator(currentArtifact, checkpoint);
    if (outcome.commit) {
      ctx.persistence.writeJsonAtomic(filePath, outcome.nextValue);
      return { active: true, committed: true, result: outcome.result };
    }
    return { active: true, committed: false, result: outcome.result };
  });
}

function updateCoordinatorPaneOnLease(
  ctx: ControlPlaneContext,
  expectedEpoch: number,
  holderId: string,
  paneId: string,
): { readonly active: true; readonly checkpoint: RunCheckpoint } | InactiveRunResult {
  assertNonEmptyField(paneId, "paneId", ctx.paths.checkpointFile);
  return withActiveLease(ctx, expectedEpoch, holderId, (current) => {
    if (current.coordinator.paneId === paneId) {
      return { active: true, checkpoint: current };
    }
    const committed = commitNormalizedCheckpoint(ctx, {
      ...current,
      coordinator: {
        ...current.coordinator,
        paneId,
      },
      updatedAt: ctx.now(),
    });
    return { active: true, checkpoint: committed };
  });
}

function finishOnLease(
  ctx: ControlPlaneContext,
  expectedEpoch: number,
  holderId: string,
  options: FinishRunOptions,
): { readonly active: true; readonly checkpoint: RunCheckpoint } | InactiveRunResult {
  return withActiveLease(ctx, expectedEpoch, holderId, (current) => {
    const { pauseReason: _clearedPause, ...withoutPause } = current;
    const mergedMetadata =
      options.metadata !== undefined
        ? { ...current.metadata, ...options.metadata }
        : current.metadata;
    const finishedDraft = withBudgetTimingTransition(
      {
        ...withoutPause,
        status: options.status,
        metadata: mergedMetadata,
        updatedAt: ctx.now(),
      },
      "completed",
      ctx.nowMs(),
    );
    const committed = commitNormalizedCheckpoint(ctx, finishedDraft);
    return { active: true, checkpoint: committed };
  });
}

function createActiveLease(
  ctx: ControlPlaneContext,
  expectedEpoch: number,
  holderId: string,
): ActiveLease {
  assertPositiveIntegerEpoch(expectedEpoch, ctx.paths.checkpointFile);
  assertNonEmptyField(holderId, "holderId", ctx.paths.checkpointFile);

  return {
    expectedEpoch,
    holderId,
    checkActive: () =>
      withActiveLease(ctx, expectedEpoch, holderId, (current) => ({
        active: true,
        checkpoint: current,
      })),
    reserveSpawn: (ticketId, options = {}) =>
      withActiveLease(ctx, expectedEpoch, holderId, (current) =>
        evaluateReserveSpawn(
          ctx,
          current,
          ticketId,
          options.mode ?? "reserve",
          options.nowMs ?? ctx.nowMs(),
        ),
      ),
    switchModelTier: (options) =>
      withActiveLease(ctx, expectedEpoch, holderId, (current) =>
        evaluateSwitchModelTier(ctx, current, options),
      ),
    recordTicketCounter: (options) =>
      withActiveLease(ctx, expectedEpoch, holderId, (current) =>
        evaluateRecordTicketCounter(ctx, current, options),
      ),
    setTicketTimingPhase: (options) =>
      withActiveLease(ctx, expectedEpoch, holderId, (current) =>
        evaluateSetTicketTimingPhase(ctx, current, options),
      ),
    recordFirstVerificationTiming: (options) =>
      withActiveLease(ctx, expectedEpoch, holderId, (current) =>
        evaluateRecordFirstVerificationTiming(ctx, current, options),
      ),
    executeExternalWrite: (options) =>
      executeExternalWriteOnLease(ctx, expectedEpoch, holderId, options),
    mutateArtifact: (kind, codec, mutator) =>
      mutateArtifactOnLease(ctx, expectedEpoch, holderId, kind, codec, mutator),
    writeArtifact: (kind, value) =>
      withActiveLease(ctx, expectedEpoch, holderId, () => {
        const filePath = resolveArtifactPath(ctx.paths, kind);
        ctx.persistence.writeJsonAtomic(filePath, value);
        return { active: true, filePath };
      }),
    updateCoordinatorPane: (paneId) =>
      updateCoordinatorPaneOnLease(ctx, expectedEpoch, holderId, paneId),
    finish: (options) => finishOnLease(ctx, expectedEpoch, holderId, options),
  };
}

function resolveNextPauseReason(
  currentPauseReason: PauseRecord | undefined,
  nextStatus: RunStatus,
  explicitPauseReason: PauseRecord | undefined,
): PauseRecord | undefined {
  if (explicitPauseReason !== undefined) {
    return explicitPauseReason;
  }
  return nextStatus === "paused" ? currentPauseReason : undefined;
}

const DEFAULT_HUMAN_PAUSE_HOLDER = "pause-resume-controller";

function timingPhaseForRunStatus(status: RunStatus): ExecutionTimingPhase {
  if (status === "paused") {
    return "paused";
  }
  if (status === "completed" || status === "failed") {
    return "completed";
  }
  return "active";
}

function withBudgetTimingTransition(
  draft: RunCheckpoint,
  phase: ExecutionTimingPhase,
  nowMs: number,
): RunCheckpoint {
  if (draft.budget === undefined) {
    return draft;
  }
  return {
    ...draft,
    budget: transitionRunTimingPhase(draft.budget, { phase, nowMs }),
  };
}

function runHumanPauseBegin(
  ctx: ControlPlaneContext,
  options: Parameters<HumanPauseLifecycle["begin"]>[0],
): ReturnType<HumanPauseLifecycle["begin"]> {
  return withEpochLock(
    ctx,
    options.expectedEpoch,
    options.holderId ?? DEFAULT_HUMAN_PAUSE_HOLDER,
    (current) => {
      const built = buildBeginHumanPauseDraft(
        current,
        options,
        ctx.paths.checkpointFile,
        ctx.now(),
      );
      if (!built.accepted) {
        return built.result;
      }
      const nextDraft = built.alreadyPaused
        ? built.draft
        : withBudgetTimingTransition(
            built.draft,
            "paused",
            options.nowMs ?? ctx.nowMs(),
          );
      const checkpoint = commitNormalizedCheckpoint(ctx, nextDraft);
      const journal = loadIntentJournalFromPort(ctx.persistence, ctx.paths);
      return {
        accepted: true,
        alreadyPaused: built.alreadyPaused,
        pauseId: built.pauseState.pauseId,
        pauseState: built.pauseState,
        checkpoint,
        journal,
      };
    },
  );
}

function runHumanPauseRecordOperations(
  ctx: ControlPlaneContext,
  options: Parameters<HumanPauseLifecycle["recordOperations"]>[0],
): ReturnType<HumanPauseLifecycle["recordOperations"]> {
  return withEpochLock(
    ctx,
    options.expectedEpoch,
    options.holderId ?? DEFAULT_HUMAN_PAUSE_HOLDER,
    (current) => {
      const built = buildRecordOperationsDraft(current, options, ctx.now());
      if (!built.ok) {
        return built.result;
      }
      const checkpoint = commitNormalizedCheckpoint(ctx, built.draft);
      return { ok: true, checkpoint };
    },
  );
}

function runHumanPauseReconcile(
  ctx: ControlPlaneContext,
  options: Parameters<HumanPauseLifecycle["reconcile"]>[0],
): ReturnType<HumanPauseLifecycle["reconcile"]> {
  return withEpochLock(
    ctx,
    options.expectedEpoch,
    options.holderId ?? DEFAULT_HUMAN_PAUSE_HOLDER,
    (current) => {
      const journal = loadIntentJournalFromPort(ctx.persistence, ctx.paths);
      const built = buildReconcileHumanPauseDraft(
        current,
        options,
        journal,
        ctx.paths.checkpointFile,
        ctx.now(),
      );
      if (!built.ok) {
        return built.result;
      }
      const checkpoint = commitNormalizedCheckpoint(ctx, built.draft);
      return { ok: true, report: built.report, checkpoint };
    },
  );
}

function runHumanPauseResume(
  ctx: ControlPlaneContext,
  options: Parameters<HumanPauseLifecycle["resume"]>[0],
): ReturnType<HumanPauseLifecycle["resume"]> {
  return withEpochLock(
    ctx,
    options.expectedEpoch,
    options.holderId ?? DEFAULT_HUMAN_PAUSE_HOLDER,
    (current) => {
      const built = buildResumeHumanPauseDraft(current, options, ctx.now());
      if (!built.resumed) {
        return built.result;
      }
      const nextDraft = withBudgetTimingTransition(
        built.draft,
        "active",
        options.nowMs ?? ctx.nowMs(),
      );
      const checkpoint = commitNormalizedCheckpoint(ctx, nextDraft);
      return {
        resumed: true,
        checkpoint,
        acknowledgedDrifts: built.acknowledgedDrifts,
        updatedBaseline: built.updatedBaseline,
      };
    },
  );
}

function createHumanPauseLifecycle(
  ctx: ControlPlaneContext,
): HumanPauseLifecycle {
  return {
    begin: (options) => runHumanPauseBegin(ctx, options),
    recordOperations: (options) => runHumanPauseRecordOperations(ctx, options),
    reconcile: (options) => runHumanPauseReconcile(ctx, options),
    resume: (options) => runHumanPauseResume(ctx, options),
  };
}

function runInitLifecycle(
  ctx: ControlPlaneContext,
  options: InitCheckpointOptions,
): RunCheckpoint {
  assertNonEmptyField(options.holderId, "holderId", ctx.paths.checkpointFile);
  if (options.paneId !== undefined) {
    assertNonEmptyField(options.paneId, "paneId", ctx.paths.checkpointFile);
  }
  const timestamp = ctx.now();
  const lockMeta = buildLockMetadata(options.holderId, null, timestamp);
  return ctx.persistence.withFileLock(ctx.paths.lockFile, lockMeta, () => {
    if (ctx.persistence.fileExists(ctx.paths.checkpointFile)) {
      throw new CheckpointValidationError(
        ctx.paths.checkpointFile,
        "checkpoint already initialized",
      );
    }
    return commitNormalizedCheckpoint(ctx, {
      schemaVersion: 1,
      runId: ctx.paths.runId,
      status: "running",
      leaseEpoch: 1,
      coordinator: {
        holderId: options.holderId,
        tier: options.tier ?? "primary",
        ...(options.paneId !== undefined ? { paneId: options.paneId } : {}),
        acquiredAt: timestamp,
      },
      ...(options.budget !== undefined ? { budget: options.budget } : {}),
      ...(options.watchdog !== undefined ? { watchdog: options.watchdog } : {}),
      metadata: options.metadata ?? {},
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  });
}

function withOptionalEpochBumpLock<T>(
  ctx: ControlPlaneContext,
  nextHolderId: string,
  expectedCurrentEpoch: number | undefined,
  action: (current: RunCheckpoint) => T,
): T {
  const expectedEpoch = expectedCurrentEpoch ?? null;
  if (expectedEpoch !== null) {
    assertPositiveIntegerEpoch(expectedEpoch, ctx.paths.checkpointFile);
  }
  const lockMeta = buildLockMetadata(nextHolderId, expectedEpoch, ctx.now());
  return ctx.persistence.withFileLock(ctx.paths.lockFile, lockMeta, () => {
    const current = readCheckpointRequired(ctx);
    if (expectedEpoch !== null && current.leaseEpoch !== expectedEpoch) {
      throw new StaleLeaseEpochError({
        runId: current.runId,
        expectedEpoch,
        actualEpoch: current.leaseEpoch,
        holderId: current.coordinator.holderId,
      });
    }
    return action(current);
  });
}

function runBumpLeaseEpochLifecycle(
  ctx: ControlPlaneContext,
  options: BumpLeaseEpochOptions,
): RunCheckpoint {
  assertNonEmptyField(
    options.nextHolderId,
    "nextHolderId",
    ctx.paths.checkpointFile,
  );
  if (options.paneId !== undefined) {
    assertNonEmptyField(options.paneId, "paneId", ctx.paths.checkpointFile);
  }
  return withOptionalEpochBumpLock(
    ctx,
    options.nextHolderId,
    options.expectedCurrentEpoch,
    (current) => {
      const timestamp = ctx.now();
      const { pauseReason: currentPauseReason, ...currentWithoutPause } =
        current;
      const nextStatus = options.status ?? current.status;
      const nextPauseReason = resolveNextPauseReason(
        currentPauseReason,
        nextStatus,
        options.pauseReason,
      );
      const baseDraft: RunCheckpoint = {
        ...currentWithoutPause,
        status: nextStatus,
        leaseEpoch: current.leaseEpoch + 1,
        coordinator: {
          holderId: options.nextHolderId,
          tier: options.tier,
          ...(options.paneId !== undefined ? { paneId: options.paneId } : {}),
          acquiredAt: timestamp,
        },
        ...(nextPauseReason !== undefined
          ? { pauseReason: nextPauseReason }
          : {}),
        updatedAt: timestamp,
      };
      const nextDraft =
        nextStatus !== current.status
          ? withBudgetTimingTransition(
              baseDraft,
              timingPhaseForRunStatus(nextStatus),
              options.nowMs ?? ctx.nowMs(),
            )
          : baseDraft;
      return commitNormalizedCheckpoint(ctx, nextDraft);
    },
  );
}

function buildInitialWatchdogState(
  priorWatchdog: WatchdogCheckpointState | undefined,
  reason: WatchdogPauseReason,
): {
  readonly priorNotified: boolean;
  readonly watchdog: WatchdogCheckpointState;
} {
  const priorNotified = priorWatchdog?.notificationSent === true;
  const notifiedAt = priorWatchdog?.notifiedAt;
  return {
    priorNotified,
    watchdog: {
      notificationSent: priorNotified,
      pauseReason: reason,
      ...(notifiedAt !== undefined ? { notifiedAt } : {}),
    },
  };
}

function lockAndPauseForWatchdog(
  ctx: ControlPlaneContext,
  options: PauseForWatchdogOptions,
): {
  readonly pausedCheckpoint: RunCheckpoint;
  readonly alreadyNotified: boolean;
} {
  return withOptionalEpochBumpLock(
    ctx,
    options.nextHolderId,
    options.expectedCurrentEpoch,
    (current) => {
      const timestamp = ctx.now();
      const { priorNotified, watchdog } = buildInitialWatchdogState(
        current.watchdog,
        options.reason,
      );
      const pausedDraft = withBudgetTimingTransition(
        {
          ...current,
          status: "paused",
          leaseEpoch: current.leaseEpoch + 1,
          coordinator: {
            holderId: options.nextHolderId,
            tier: options.tier,
            acquiredAt: timestamp,
          },
          pauseReason: {
            code: options.reason,
            message: options.message,
            pausedAt: timestamp,
          },
          watchdog,
          updatedAt: timestamp,
        },
        "paused",
        options.nowMs ?? ctx.nowMs(),
      );
      const persisted = commitNormalizedCheckpoint(ctx, pausedDraft);
      return { pausedCheckpoint: persisted, alreadyNotified: priorNotified };
    },
  );
}

function markWatchdogNotified(
  ctx: ControlPlaneContext,
  pausedEpoch: number,
  options: PauseForWatchdogOptions,
): RunCheckpoint {
  return withEpochLock(ctx, pausedEpoch, options.nextHolderId, (current) => {
    const notifiedAt = ctx.now();
    return commitNormalizedCheckpoint(ctx, {
      ...current,
      watchdog: {
        notificationSent: true,
        pauseReason: options.reason,
        notifiedAt,
      },
      updatedAt: notifiedAt,
    });
  });
}

async function runPauseForWatchdogLifecycle(
  ctx: ControlPlaneContext,
  options: PauseForWatchdogOptions,
): Promise<PauseForWatchdogResult> {
  assertNonEmptyField(
    options.nextHolderId,
    "nextHolderId",
    ctx.paths.checkpointFile,
  );
  assertNonEmptyField(options.message, "message", ctx.paths.checkpointFile);

  const { pausedCheckpoint, alreadyNotified } = lockAndPauseForWatchdog(
    ctx,
    options,
  );
  if (alreadyNotified) {
    return {
      checkpoint: pausedCheckpoint,
      alreadyNotified: true,
      notificationSent: true,
    };
  }

  await options.notify(pausedCheckpoint);
  const persisted = markWatchdogNotified(
    ctx,
    pausedCheckpoint.leaseEpoch,
    options,
  );
  return {
    checkpoint: persisted,
    alreadyNotified: false,
    notificationSent: true,
  };
}

function createLifecycleSurface(ctx: ControlPlaneContext): RunControlLifecycle {
  const humanPause = createHumanPauseLifecycle(ctx);
  return {
    init: (options) => runInitLifecycle(ctx, options),
    bumpLeaseEpoch: (options) => runBumpLeaseEpochLifecycle(ctx, options),
    pauseForWatchdog: (options) => runPauseForWatchdogLifecycle(ctx, options),
    humanPause,
    reconcilePendingIntents: (options) => {
      const holderId = options.holderId ?? "intent-reconciler";
      return reconcilePendingIntentsWithPort({
        persistence: ctx.persistence,
        paths: ctx.paths,
        expectedEpoch: options.expectedEpoch,
        reconciler: options.reconciler,
        now: ctx.now,
        runUnderEpochLock: (action) =>
          withEpochLock(ctx, options.expectedEpoch, holderId, () => action()),
        ...(options.filter !== undefined ? { filter: options.filter } : {}),
      });
    },
    writeAuditDigestOffline: (digest) => {
      ctx.persistence.ensureDirs(ctx.paths);
      ctx.persistence.writeJsonAtomic(ctx.paths.auditDigestFile, digest);
      return ctx.paths.auditDigestFile;
    },
  };
}

export function openRunControlPlaneWithPort(
  options: OpenRunControlPlaneOptions,
  persistence: StatePersistencePort,
): RunControlPlane {
  const paths = resolveRunStatePaths({
    runId: options.runId,
    ...(options.stateRoot !== undefined ? { stateRoot: options.stateRoot } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.worktreePaths !== undefined
      ? { worktreePaths: options.worktreePaths }
      : {}),
  });
  const ctx: ControlPlaneContext = {
    paths,
    persistence,
    now: options.now ?? (() => new Date().toISOString()),
    nowMs: options.nowMs ?? (() => Date.now()),
  };
  return {
    inspect: createInspectSurface(ctx),
    lease: (expectedEpoch, holderId = "lease-writer") =>
      createActiveLease(ctx, expectedEpoch, holderId),
    lifecycle: createLifecycleSurface(ctx),
  };
}
