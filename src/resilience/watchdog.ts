import { isNonEmptyString, isPositiveInteger } from "../domain/guards.ts";
import { redactSensitiveText } from "../ledger/redaction.ts";
import type {
  ModelTierLevel,
  RunCheckpoint,
  RunControlPlane,
} from "../state/checkpoint.ts";
import type {
  AgentReclaimPort,
  BusQueryPort,
  NotificationPayload,
  NotificationPort,
  RosterEntry,
} from "../transport/types.ts";
import {
  type CoordinatorHardTakeoverHandoffPackage,
  synthesizeCoordinatorTakeoverHandoff,
} from "./handoff.ts";
import {
  isolateOrphanedWriter,
  type OrphanedWriterTarget,
  type WorktreeIsolationFallback,
  type WriterIsolationResult,
} from "./isolation.ts";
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
    readonly handoff: CoordinatorHardTakeoverHandoffPackage;
    readonly checkpoint: RunCheckpoint;
  }) => Promise<SecondarySpawnResult> | SecondarySpawnResult;
  readonly notifier: NotificationPort;
  readonly listActiveSubagents?: () =>
    | Promise<readonly OrphanedWriterTarget[]>
    | readonly OrphanedWriterTarget[];
  readonly reclaimPort?: AgentReclaimPort;
  readonly bus?: BusQueryPort;
  readonly isolateAndAllocateWorktree?: WorktreeIsolationFallback;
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
      readonly reclaimedSubagents: readonly WriterIsolationResult[];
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
      readonly reclaimedSubagents: readonly WriterIsolationResult[];
      readonly notificationsSent: 0 | 1;
      readonly notification: NotificationPayload;
    }
  | {
      readonly status: "poll_limit_reached";
      readonly activeTier: ModelTierLevel;
      readonly leaseEpoch: number;
      readonly pollsExecuted: number;
      readonly takeoverOccurred: boolean;
      readonly reclaimedSubagents: readonly WriterIsolationResult[];
      readonly notificationsSent: 0;
    };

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
  if (
    options.secondaryPaneId !== undefined &&
    !isNonEmptyString(options.secondaryPaneId)
  ) {
    throw new WatchdogValidationError(
      "secondaryPaneId must be a non-empty string when provided",
    );
  }
}

function pickFirstDefined<T>(...values: readonly (T | undefined)[]): T | undefined {
  return values.find((value) => value !== undefined);
}

function readEntryRole(entry: RosterEntry): string | undefined {
  return pickFirstDefined(entry.role, entry.tokens?.role)?.toLowerCase();
}

function readEntryParentPane(entry: RosterEntry): string | undefined {
  return pickFirstDefined(entry.parentPaneId, entry.tokens?.parent);
}

function isKnownCoordinatorPane(
  paneId: string,
  primaryPaneId: string | undefined,
  secondaryPaneId: string | undefined,
): boolean {
  return paneId === primaryPaneId || paneId === secondaryPaneId;
}

function matchesPrimaryParent(
  parentPaneId: string | undefined,
  primaryPaneId: string | undefined,
): boolean {
  if (parentPaneId === undefined) {
    return true;
  }
  return primaryPaneId !== undefined && parentPaneId === primaryPaneId;
}

function isSubagentRosterEntry(
  entry: RosterEntry,
  primaryPaneId: string | undefined,
  secondaryPaneId: string | undefined,
): entry is RosterEntry & { readonly paneId: string } {
  if (!isNonEmptyString(entry.paneId)) {
    return false;
  }
  if (readEntryRole(entry) === "coordinator") {
    return false;
  }
  if (isKnownCoordinatorPane(entry.paneId, primaryPaneId, secondaryPaneId)) {
    return false;
  }
  return matchesPrimaryParent(readEntryParentPane(entry), primaryPaneId);
}

function mapRosterEntryToOrphaned(
  entry: RosterEntry & { readonly paneId: string },
): OrphanedWriterTarget {
  const fullName =
    pickFirstDefined(entry.fullName, entry.name, entry.short) ?? entry.paneId;
  return {
    fullName,
    paneId: entry.paneId,
    workspaceDir: isNonEmptyString(entry.cwd) ? entry.cwd : "(unknown-cwd)",
  };
}

async function resolveActiveSubagents(
  options: RunCoordinatorWatchdogOptions,
  checkpoint: RunCheckpoint,
): Promise<readonly OrphanedWriterTarget[]> {
  if (options.listActiveSubagents !== undefined) {
    return options.listActiveSubagents();
  }
  if (options.bus === undefined) {
    return [];
  }
  const res = await options.bus.roster();
  if (!res.ok) {
    return [];
  }
  const primaryPaneId = checkpoint.coordinator.paneId;
  return res.entries
    .filter((entry) =>
      isSubagentRosterEntry(entry, primaryPaneId, options.secondaryPaneId),
    )
    .map((entry) => mapRosterEntryToOrphaned(entry));
}

function resolveIsolationForSubagent(
  isolate: WorktreeIsolationFallback | undefined,
  workspaceDir: string,
): WorktreeIsolationFallback | undefined {
  if (isolate === undefined) {
    return undefined;
  }
  if (workspaceDir !== "(unknown-cwd)") {
    return isolate;
  }
  return () => ({ ok: false, reason: "Subagent workspaceDir unavailable" });
}

async function reclaimAllActiveSubagents(
  options: RunCoordinatorWatchdogOptions,
  checkpoint: RunCheckpoint,
  callerPaneId: string,
): Promise<readonly WriterIsolationResult[]> {
  const active = await resolveActiveSubagents(options, checkpoint);
  const results: WriterIsolationResult[] = [];
  for (const subagent of active) {
    const isolate = resolveIsolationForSubagent(
      options.isolateAndAllocateWorktree,
      subagent.workspaceDir,
    );
    results.push(
      await isolateOrphanedWriter({
        target: subagent,
        callerPaneId,
        reclaimPort: options.reclaimPort,
        isolateAndAllocateWorktree: isolate,
        now: options.controlPlane.inspect.now,
      }),
    );
  }
  return results;
}

function buildWatchdogNotification(
  runId: string,
  leaseEpoch: number,
  reason:
    | "secondary_coordinator_exhausted"
    | "secondary_coordinator_unavailable",
  safeDetail: string,
): NotificationPayload {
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
  reclaimedSubagents: readonly WriterIsolationResult[],
): Promise<Extract<WatchdogOutcome, { readonly status: "paused_both_tiers_exhausted" }>> {
  const safeDetail = redactSensitiveText(detail);
  let sentNotification: NotificationPayload | undefined;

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
      const notifyRes = await options.notifier.notify(sentNotification);
      if (!notifyRes.ok) {
        throw new Error(
          `Failed to deliver watchdog pause notification: ${notifyRes.message}`,
        );
      }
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
    readonly handoff: CoordinatorHardTakeoverHandoffPackage;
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
    checkpoint,
    callerPaneId,
  );
  state.takeoverOccurred = true;
  state.reclaimedSubagents = reclaimedSubagents;

  const handoff = synthesizeCoordinatorTakeoverHandoff({
    controlPlane: options.controlPlane,
    previousLeaseEpoch: checkpoint.leaseEpoch,
    leaseEpoch: bumped.leaseEpoch,
    reason: exhaustionMessage,
    reclaimedSubagents,
  });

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
  reclaimedSubagents: readonly WriterIsolationResult[],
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
  reclaimedSubagents: readonly WriterIsolationResult[];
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
