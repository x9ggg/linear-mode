import {
  type OpenRunControlPlaneOptions,
  openRunControlPlaneWithPort,
  type RunControlPlane,
} from "./internal/control-plane.ts";
import {
  createPosixStatePersistencePort,
  type PosixLockRetryOptions,
} from "./internal/persistence.ts";

export { type PosixLockRetryOptions };

export {
  type ActiveLease,
  type ArtifactCodec,
  type BumpLeaseEpochOptions,
  type FinishRunOptions,
  type InactiveRunResult,
  type InitCheckpointOptions,
  type LifecycleReconcilePendingIntentsOptions,
  type MutateArtifactOutcome,
  type MutateArtifactResult,
  type OpenRunControlPlaneOptions,
  type PauseForWatchdogOptions,
  type PauseForWatchdogResult,
  type RecordFirstVerificationTimingOptions,
  type RecordTicketCounterOptions,
  type RecordTicketCounterResult,
  type ReserveSpawnResult,
  type RunArtifactKind,
  type RunControlInspect,
  type RunControlLifecycle,
  type RunControlPlane,
  type SetTicketTimingPhaseOptions,
  type SwitchModelTierLeaseOptions,
  type SwitchModelTierLeaseResult,
  type UpdateBudgetStateResult,
  type WorktreeSafetyResult,
} from "./internal/control-plane.ts";
export {
  CheckpointLockError,
  CheckpointValidationError,
  type CoordinatorLeaseHolder,
  type InactiveRunStatus,
  type ModelTierLevel,
  type PauseRecord,
  type RunCheckpoint,
  type RunStatus,
  StaleLeaseEpochError,
  type WatchdogCheckpointState,
  type WatchdogPauseReason,
} from "./internal/errors.ts";
export {
  type BeginHumanPauseOptions,
  type BeginHumanPauseResult,
  type HumanDriftConfirmation,
  type HumanPauseLifecycle,
  type InFlightOperationReport,
  type LandedOperationSummary,
  type PauseBaselineSnapshot,
  type PauseDriftItem,
  type PauseDriftKind,
  type PauseInitiator,
  type PauseReconcileReport,
  type PersistedHumanPauseState,
  type ReconcileHumanPauseOptions,
  type ReconcileHumanPauseResult,
  type RecordHumanPauseOperationsOptions,
  type RecordHumanPauseOperationsResult,
  type RecordedTicketState,
  type ResumeHumanPauseOptions,
  type ResumeHumanPauseResult,
} from "./internal/human-pause.ts";

export function openRunControlPlane(
  options: OpenRunControlPlaneOptions,
): RunControlPlane {
  return openRunControlPlaneWithPort(
    options,
    createPosixStatePersistencePort(options),
  );
}
