import { isNonEmptyString, isPositiveInteger } from "../domain/guards.ts";
import {
  optionalRedactedField,
  redactSensitiveText,
} from "../ledger/redaction.ts";
import type {
  ModelTierLevel,
  RunCheckpoint,
  RunControlPlane,
} from "../state/checkpoint.ts";
import {
  collectInFlightPendingIntents,
  type InFlightIntentSummary,
  redactInFlightIntentSummary,
} from "./handoff.ts";
import {
  type AgentHealthClassification,
  type AgentHealthObservation,
  classifyAgentHealth,
} from "./health.ts";

export class WatchdogValidationError extends Error {
  override readonly name = "WatchdogValidationError";

  constructor(message: string) {
    super(message);
  }
}

export interface OrphanedSubagentRecord {
  readonly fullName: string;
  readonly paneId: string;
  readonly creatorPaneId: string;
  readonly workspaceDir: string;
  readonly ticketId?: string | undefined;
}

export interface ReclaimHooks {
  readonly dismissByPatmat?: (input: {
    readonly callerPaneId: string;
    readonly fullName: string;
  }) =>
    | Promise<{ readonly ok: boolean; readonly error?: string }>
    | { readonly ok: boolean; readonly error?: string };
  readonly closePaneById?: (paneId: string) => Promise<boolean> | boolean;
  readonly isolateAndAllocateWorktree?: (input: {
    readonly oldWorkspaceDir: string;
    readonly ticketId?: string;
    readonly fullName: string;
  }) =>
    | Promise<
        | { readonly ok: true; readonly newWorkspaceDir: string }
        | { readonly ok: false; readonly reason: string }
      >
    | { readonly ok: true; readonly newWorkspaceDir: string }
    | { readonly ok: false; readonly reason: string };
}

export interface ReclaimOrphanedSubagentOptions extends ReclaimHooks {
  readonly subagent: OrphanedSubagentRecord;
  readonly callerPaneId: string;
}

export type ReclaimOrphanedSubagentResult =
  | {
      readonly reclaimed: true;
      readonly strategy: "patmat_dismiss";
      readonly fullName: string;
      readonly paneId: string;
      readonly workspaceDir: string;
      readonly isolatedOldWorkspace: false;
    }
  | {
      readonly reclaimed: true;
      readonly strategy: "pane_close_fallback";
      readonly fullName: string;
      readonly paneId: string;
      readonly workspaceDir: string;
      readonly isolatedOldWorkspace: false;
      readonly patmatError?: string;
    }
  | {
      readonly reclaimed: true;
      readonly strategy: "worktree_isolation_fallback";
      readonly fullName: string;
      readonly paneId: string;
      readonly workspaceDir: string;
      readonly previousWorkspaceDir: string;
      readonly isolatedOldWorkspace: true;
      readonly patmatError?: string;
    }
  | {
      readonly reclaimed: false;
      readonly strategy: "failed";
      readonly fullName: string;
      readonly paneId: string;
      readonly reason: string;
      readonly patmatError?: string;
    };

export interface CoordinatorTakeoverHandoff {
  readonly schemaVersion: 1;
  readonly mode: "hard_takeover";
  readonly pointerOnly: true;
  readonly runId: string;
  readonly role: "Coordinator";
  readonly fromTier: "primary";
  readonly toTier: "secondary";
  readonly previousLeaseEpoch: number;
  readonly leaseEpoch: number;
  readonly reason: string;
  readonly checkpointRef: string;
  readonly intentJournalRef: string;
  readonly inFlightIntents: readonly InFlightIntentSummary[];
  readonly reclaimedSubagents: readonly ReclaimOrphanedSubagentResult[];
  readonly createdAt: string;
}

export interface WatchdogNotification {
  readonly title: string;
  readonly body: string;
  readonly sound: "request";
}

export type SecondarySpawnResult =
  | { readonly ok: true; readonly paneId?: string }
  | { readonly ok: false; readonly reason: string };

export interface RunCoordinatorWatchdogOptions {
  readonly controlPlane: RunControlPlane;
  readonly maxPolls: number;
  readonly secondaryHolderId: string;
  readonly secondaryPaneId?: string | undefined;
  readonly observeCoordinator: (context: {
    readonly tier: ModelTierLevel;
    readonly holderId: string;
    readonly paneId?: string;
    readonly leaseEpoch: number;
    readonly pollNumber: number;
  }) => Promise<AgentHealthObservation> | AgentHealthObservation;
  readonly spawnSecondaryCoordinator: (payload: {
    readonly leaseEpoch: number;
    readonly handoff: CoordinatorTakeoverHandoff;
    readonly checkpoint: RunCheckpoint;
  }) => Promise<SecondarySpawnResult> | SecondarySpawnResult;
  readonly notify: (notification: WatchdogNotification) => Promise<void> | void;
  readonly listActiveSubagents?: () =>
    | Promise<readonly OrphanedSubagentRecord[]>
    | readonly OrphanedSubagentRecord[];
  readonly reclaimHooks?: ReclaimHooks | undefined;
  readonly onPrimarySoftWarning?: (context: {
    readonly checkpoint: RunCheckpoint;
    readonly warning: Extract<
      AgentHealthClassification,
      { readonly status: "soft_warning" }
    >;
  }) => Promise<{ readonly handedOff: boolean }> | { readonly handedOff: boolean };
  readonly onPollWait?: (pollNumber: number) => Promise<void> | void;
}

export type WatchdogOutcome =
  | {
      readonly status: "run_finished";
      readonly finalRunStatus: "completed" | "failed" | "paused";
      readonly leaseEpoch: number;
      readonly pollsExecuted: number;
      readonly takeoverOccurred: boolean;
      readonly reclaimedSubagents: readonly ReclaimOrphanedSubagentResult[];
      readonly notificationsSent: 0;
    }
  | {
      readonly status: "paused_both_tiers_exhausted";
      readonly reason:
        | "secondary_coordinator_exhausted"
        | "secondary_coordinator_unavailable";
      readonly checkpoint: RunCheckpoint;
      readonly leaseEpoch: number;
      readonly pollsExecuted: number;
      readonly takeoverOccurred: boolean;
      readonly reclaimedSubagents: readonly ReclaimOrphanedSubagentResult[];
      readonly notificationsSent: 0 | 1;
      readonly notification: WatchdogNotification;
    }
  | {
      readonly status: "poll_limit_reached";
      readonly activeTier: ModelTierLevel;
      readonly leaseEpoch: number;
      readonly pollsExecuted: number;
      readonly takeoverOccurred: boolean;
      readonly reclaimedSubagents: readonly ReclaimOrphanedSubagentResult[];
      readonly notificationsSent: 0;
    };

function validateReclaimInput(options: ReclaimOrphanedSubagentOptions): void {
  const { subagent, callerPaneId } = options;
  if (
    !isNonEmptyString(subagent.fullName) ||
    !isNonEmptyString(subagent.paneId) ||
    !isNonEmptyString(subagent.workspaceDir) ||
    !isNonEmptyString(callerPaneId)
  ) {
    throw new WatchdogValidationError(
      "reclaimOrphanedSubagent requires non-empty fullName, paneId, workspaceDir, and callerPaneId",
    );
  }
}

async function tryPatmatDismiss(
  options: ReclaimOrphanedSubagentOptions,
): Promise<{
  readonly result?: ReclaimOrphanedSubagentResult;
  readonly patmatError?: string;
}> {
  if (!options.dismissByPatmat) {
    return {};
  }
  const dismiss = await options.dismissByPatmat({
    callerPaneId: options.callerPaneId,
    fullName: options.subagent.fullName,
  });
  if (dismiss.ok) {
    return {
      result: {
        reclaimed: true,
        strategy: "patmat_dismiss",
        fullName: options.subagent.fullName,
        paneId: options.subagent.paneId,
        workspaceDir: options.subagent.workspaceDir,
        isolatedOldWorkspace: false,
      },
    };
  }
  return dismiss.error !== undefined ? { patmatError: dismiss.error } : {};
}

async function tryPaneCloseFallback(
  options: ReclaimOrphanedSubagentOptions,
  patmatError: string | undefined,
): Promise<ReclaimOrphanedSubagentResult | undefined> {
  if (!options.closePaneById) {
    return undefined;
  }
  const closed = await options.closePaneById(options.subagent.paneId);
  if (!closed) {
    return undefined;
  }
  return {
    reclaimed: true,
    strategy: "pane_close_fallback",
    fullName: options.subagent.fullName,
    paneId: options.subagent.paneId,
    workspaceDir: options.subagent.workspaceDir,
    isolatedOldWorkspace: false,
    ...(patmatError !== undefined ? { patmatError } : {}),
  };
}

async function tryWorktreeIsolationFallback(
  options: ReclaimOrphanedSubagentOptions,
  patmatError: string | undefined,
): Promise<ReclaimOrphanedSubagentResult> {
  const { subagent } = options;
  if (!options.isolateAndAllocateWorktree) {
    return {
      reclaimed: false,
      strategy: "failed",
      fullName: subagent.fullName,
      paneId: subagent.paneId,
      reason:
        patmatError !== undefined
          ? patmatError
          : "Unable to dismiss orphaned subagent or close pane",
      ...(patmatError !== undefined ? { patmatError } : {}),
    };
  }
  const isolated = await options.isolateAndAllocateWorktree({
    oldWorkspaceDir: subagent.workspaceDir,
    ...(subagent.ticketId !== undefined ? { ticketId: subagent.ticketId } : {}),
    fullName: subagent.fullName,
  });
  if (isolated.ok) {
    return {
      reclaimed: true,
      strategy: "worktree_isolation_fallback",
      fullName: subagent.fullName,
      paneId: subagent.paneId,
      workspaceDir: isolated.newWorkspaceDir,
      previousWorkspaceDir: subagent.workspaceDir,
      isolatedOldWorkspace: true,
      ...(patmatError !== undefined ? { patmatError } : {}),
    };
  }
  return {
    reclaimed: false,
    strategy: "failed",
    fullName: subagent.fullName,
    paneId: subagent.paneId,
    reason: isolated.reason,
    ...(patmatError !== undefined ? { patmatError } : {}),
  };
}

export async function reclaimOrphanedSubagent(
  options: ReclaimOrphanedSubagentOptions,
): Promise<ReclaimOrphanedSubagentResult> {
  validateReclaimInput(options);
  const patmatAttempt = await tryPatmatDismiss(options);
  if (patmatAttempt.result) {
    return patmatAttempt.result;
  }
  const paneAttempt = await tryPaneCloseFallback(
    options,
    patmatAttempt.patmatError,
  );
  if (paneAttempt) {
    return paneAttempt;
  }
  return tryWorktreeIsolationFallback(options, patmatAttempt.patmatError);
}

function validateWatchdogOptions(options: RunCoordinatorWatchdogOptions): void {
  if (!isPositiveInteger(options.maxPolls)) {
    throw new WatchdogValidationError(
      `maxPolls must be a positive safe integer, received ${String(options.maxPolls)}`,
    );
  }
  if (!isNonEmptyString(options.secondaryHolderId)) {
    throw new WatchdogValidationError(
      "secondaryHolderId must be a non-empty string",
    );
  }
}

async function reclaimAllActiveSubagents(
  options: RunCoordinatorWatchdogOptions,
  callerPaneId: string,
): Promise<readonly ReclaimOrphanedSubagentResult[]> {
  if (!options.listActiveSubagents) {
    return [];
  }
  const active = await options.listActiveSubagents();
  const hooks = options.reclaimHooks !== undefined ? options.reclaimHooks : {};
  const results: ReclaimOrphanedSubagentResult[] = [];
  for (const subagent of active) {
    results.push(
      await reclaimOrphanedSubagent({
        subagent,
        callerPaneId,
        ...hooks,
      }),
    );
  }
  return results;
}

function redactReclaimedSuccessResult(
  entry: Extract<ReclaimOrphanedSubagentResult, { readonly reclaimed: true }>,
): ReclaimOrphanedSubagentResult {
  const base = {
    reclaimed: true as const,
    fullName: redactSensitiveText(entry.fullName),
    paneId: redactSensitiveText(entry.paneId),
    workspaceDir: redactSensitiveText(entry.workspaceDir),
  };
  if (entry.strategy === "patmat_dismiss") {
    return { ...base, strategy: "patmat_dismiss", isolatedOldWorkspace: false };
  }
  if (entry.strategy === "pane_close_fallback") {
    return {
      ...base,
      strategy: "pane_close_fallback",
      isolatedOldWorkspace: false,
      ...optionalRedactedField("patmatError", entry.patmatError),
    };
  }
  return {
    ...base,
    strategy: "worktree_isolation_fallback",
    previousWorkspaceDir: redactSensitiveText(entry.previousWorkspaceDir),
    isolatedOldWorkspace: true,
    ...optionalRedactedField("patmatError", entry.patmatError),
  };
}

function redactReclaimResult(
  entry: ReclaimOrphanedSubagentResult,
): ReclaimOrphanedSubagentResult {
  if (entry.reclaimed) {
    return redactReclaimedSuccessResult(entry);
  }
  return {
    reclaimed: false,
    strategy: "failed",
    fullName: redactSensitiveText(entry.fullName),
    paneId: redactSensitiveText(entry.paneId),
    reason: redactSensitiveText(entry.reason),
    ...optionalRedactedField("patmatError", entry.patmatError),
  };
}

function buildCoordinatorTakeoverHandoff(
  controlPlane: RunControlPlane,
  previousLeaseEpoch: number,
  leaseEpoch: number,
  reason: string,
  reclaimedSubagents: readonly ReclaimOrphanedSubagentResult[],
): CoordinatorTakeoverHandoff {
  const { paths } = controlPlane.inspect;
  return {
    schemaVersion: 1,
    mode: "hard_takeover",
    pointerOnly: true,
    runId: redactSensitiveText(paths.runId),
    role: "Coordinator",
    fromTier: "primary",
    toTier: "secondary",
    previousLeaseEpoch,
    leaseEpoch,
    reason: redactSensitiveText(reason),
    checkpointRef: redactSensitiveText(paths.checkpointFile),
    intentJournalRef: redactSensitiveText(paths.intentsFile),
    inFlightIntents: collectInFlightPendingIntents(controlPlane).map(
      redactInFlightIntentSummary,
    ),
    reclaimedSubagents: reclaimedSubagents.map(redactReclaimResult),
    createdAt: redactSensitiveText(controlPlane.inspect.now()),
  };
}

function buildWatchdogNotification(
  runId: string,
  leaseEpoch: number,
  reason:
    | "secondary_coordinator_exhausted"
    | "secondary_coordinator_unavailable",
  safeDetail: string,
): WatchdogNotification {
  return {
    title: redactSensitiveText(`Linear Mode paused (${runId})`),
    body: redactSensitiveText(
      `Run paused (${reason}): ${safeDetail}. Recoverable Run Checkpoint saved at epoch ${leaseEpoch}.`,
    ),
    sound: "request",
  };
}

async function pauseAndNotifyOnce(
  options: RunCoordinatorWatchdogOptions,
  currentEpoch: number,
  reason:
    | "secondary_coordinator_exhausted"
    | "secondary_coordinator_unavailable",
  detail: string,
  pollsExecuted: number,
  takeoverOccurred: boolean,
  reclaimedSubagents: readonly ReclaimOrphanedSubagentResult[],
): Promise<Extract<WatchdogOutcome, { readonly status: "paused_both_tiers_exhausted" }>> {
  const safeDetail = redactSensitiveText(detail);
  let sentNotification: WatchdogNotification | undefined;

  const paused = await options.controlPlane.lifecycle.pauseForWatchdog({
    expectedCurrentEpoch: currentEpoch,
    nextHolderId: "watchdog-paused",
    tier: "secondary",
    reason,
    message: safeDetail,
    notify: async (pausedCheckpoint) => {
      sentNotification = buildWatchdogNotification(
        pausedCheckpoint.runId,
        pausedCheckpoint.leaseEpoch,
        reason,
        safeDetail,
      );
      await options.notify(sentNotification);
    },
  });

  const notification =
    sentNotification ??
    buildWatchdogNotification(
      paused.checkpoint.runId,
      paused.checkpoint.leaseEpoch,
      reason,
      safeDetail,
    );

  return {
    status: "paused_both_tiers_exhausted",
    reason,
    checkpoint: paused.checkpoint,
    leaseEpoch: paused.checkpoint.leaseEpoch,
    pollsExecuted,
    takeoverOccurred,
    reclaimedSubagents,
    notificationsSent: paused.alreadyNotified ? 0 : 1,
    notification,
  };
}

async function safeSpawnSecondary(
  options: RunCoordinatorWatchdogOptions,
  payload: {
    readonly leaseEpoch: number;
    readonly handoff: CoordinatorTakeoverHandoff;
    readonly checkpoint: RunCheckpoint;
  },
): Promise<SecondarySpawnResult> {
  try {
    return await options.spawnSecondaryCoordinator(payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: message };
  }
}

function persistSpawnedSecondaryPaneId(
  controlPlane: RunControlPlane,
  bumped: RunCheckpoint,
  spawnedPaneId: string | undefined,
): void {
  if (
    !isNonEmptyString(spawnedPaneId) ||
    spawnedPaneId === bumped.coordinator.paneId
  ) {
    return;
  }
  controlPlane
    .lease(bumped.leaseEpoch, "watchdog-secondary-pane")
    .updateCoordinatorPane(spawnedPaneId);
}

async function executePrimaryHardTakeover(
  options: RunCoordinatorWatchdogOptions,
  checkpoint: RunCheckpoint,
  exhaustionMessage: string,
  pollsExecuted: number,
  state: WatchdogLoopState,
): Promise<WatchdogOutcome | undefined> {
  const bumped = options.controlPlane.lifecycle.bumpLeaseEpoch({
    nextHolderId: options.secondaryHolderId,
    tier: "secondary",
    ...(options.secondaryPaneId !== undefined
      ? { paneId: options.secondaryPaneId }
      : {}),
    expectedCurrentEpoch: checkpoint.leaseEpoch,
  });

  const callerPaneId =
    options.secondaryPaneId !== undefined
      ? options.secondaryPaneId
      : options.secondaryHolderId;
  const reclaimedSubagents = await reclaimAllActiveSubagents(
    options,
    callerPaneId,
  );
  state.takeoverOccurred = true;
  state.reclaimedSubagents = reclaimedSubagents;

  const handoff = buildCoordinatorTakeoverHandoff(
    options.controlPlane,
    checkpoint.leaseEpoch,
    bumped.leaseEpoch,
    exhaustionMessage,
    reclaimedSubagents,
  );

  const spawned = await safeSpawnSecondary(options, {
    leaseEpoch: bumped.leaseEpoch,
    handoff,
    checkpoint: bumped,
  });

  if (!spawned.ok) {
    return pauseAndNotifyOnce(
      options,
      bumped.leaseEpoch,
      "secondary_coordinator_unavailable",
      spawned.reason,
      pollsExecuted,
      true,
      reclaimedSubagents,
    );
  }

  persistSpawnedSecondaryPaneId(options.controlPlane, bumped, spawned.paneId);
  return undefined;
}

function buildRunFinishedOutcome(
  finalRunStatus: "completed" | "failed" | "paused",
  leaseEpoch: number,
  pollsExecuted: number,
  takeoverOccurred: boolean,
  reclaimedSubagents: readonly ReclaimOrphanedSubagentResult[],
): Extract<WatchdogOutcome, { readonly status: "run_finished" }> {
  return {
    status: "run_finished",
    finalRunStatus,
    leaseEpoch,
    pollsExecuted,
    takeoverOccurred,
    reclaimedSubagents,
    notificationsSent: 0,
  };
}

interface WatchdogLoopState {
  takeoverOccurred: boolean;
  reclaimedSubagents: readonly ReclaimOrphanedSubagentResult[];
}

async function handleObservedHealth(
  options: RunCoordinatorWatchdogOptions,
  checkpoint: RunCheckpoint,
  health: AgentHealthClassification,
  poll: number,
  state: WatchdogLoopState,
): Promise<WatchdogOutcome | undefined> {
  if (health.status === "hard_exhausted") {
    if (checkpoint.coordinator.tier === "secondary") {
      return pauseAndNotifyOnce(
        options,
        checkpoint.leaseEpoch,
        "secondary_coordinator_exhausted",
        health.message,
        poll,
        state.takeoverOccurred,
        state.reclaimedSubagents,
      );
    }
    return executePrimaryHardTakeover(
      options,
      checkpoint,
      health.message,
      poll,
      state,
    );
  }

  if (
    health.status === "soft_warning" &&
    checkpoint.coordinator.tier === "primary" &&
    options.onPrimarySoftWarning
  ) {
    const softOutcome = await options.onPrimarySoftWarning({
      checkpoint,
      warning: health,
    });
    if (softOutcome.handedOff) {
      state.takeoverOccurred = true;
    }
  }
  return undefined;
}

async function runSingleWatchdogPoll(
  options: RunCoordinatorWatchdogOptions,
  poll: number,
  state: WatchdogLoopState,
): Promise<WatchdogOutcome | undefined> {
  const checkpoint = options.controlPlane.inspect.checkpoint();
  if (checkpoint.status !== "running") {
    return buildRunFinishedOutcome(
      checkpoint.status,
      checkpoint.leaseEpoch,
      poll - 1,
      state.takeoverOccurred,
      state.reclaimedSubagents,
    );
  }

  const observation = await options.observeCoordinator({
    tier: checkpoint.coordinator.tier,
    holderId: checkpoint.coordinator.holderId,
    ...(checkpoint.coordinator.paneId !== undefined
      ? { paneId: checkpoint.coordinator.paneId }
      : {}),
    leaseEpoch: checkpoint.leaseEpoch,
    pollNumber: poll,
  });
  const health = classifyAgentHealth(observation);

  const afterObserve = options.controlPlane.inspect.checkpoint();
  if (afterObserve.status !== "running") {
    return buildRunFinishedOutcome(
      afterObserve.status,
      afterObserve.leaseEpoch,
      poll,
      state.takeoverOccurred,
      state.reclaimedSubagents,
    );
  }

  if (
    afterObserve.leaseEpoch !== checkpoint.leaseEpoch ||
    afterObserve.coordinator.tier !== checkpoint.coordinator.tier
  ) {
    return undefined;
  }

  return handleObservedHealth(options, afterObserve, health, poll, state);
}

export async function runCoordinatorWatchdog(
  options: RunCoordinatorWatchdogOptions,
): Promise<WatchdogOutcome> {
  validateWatchdogOptions(options);
  const state: WatchdogLoopState = {
    takeoverOccurred: false,
    reclaimedSubagents: [],
  };

  for (let poll = 1; poll <= options.maxPolls; poll += 1) {
    const outcome = await runSingleWatchdogPoll(options, poll, state);
    if (outcome) {
      return outcome;
    }
    if (poll < options.maxPolls && options.onPollWait !== undefined) {
      await options.onPollWait(poll);
    }
  }

  const finalCheckpoint = options.controlPlane.inspect.checkpoint();
  return {
    status: "poll_limit_reached",
    activeTier: finalCheckpoint.coordinator.tier,
    leaseEpoch: finalCheckpoint.leaseEpoch,
    pollsExecuted: options.maxPolls,
    takeoverOccurred: state.takeoverOccurred,
    reclaimedSubagents: state.reclaimedSubagents,
    notificationsSent: 0,
  };
}
