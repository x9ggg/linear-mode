import { isNonEmptyString, isPositiveInteger } from "../../domain/guards.ts";
import type { RunBudgetState } from "../budget.ts";
import type { PersistedHumanPauseState } from "./human-pause.ts";

export type RunStatus = "running" | "paused" | "completed" | "failed";
export type InactiveRunStatus = Exclude<RunStatus, "running">;
export type ModelTierLevel = "primary" | "secondary";
export type WatchdogPauseReason =
  | "secondary_coordinator_exhausted"
  | "secondary_coordinator_unavailable";

export interface WatchdogCheckpointState {
  readonly notificationSent: boolean;
  readonly pauseReason?: WatchdogPauseReason;
  readonly notifiedAt?: string;
}

export interface CoordinatorLeaseHolder {
  readonly holderId: string;
  readonly tier: ModelTierLevel;
  readonly paneId?: string;
  readonly acquiredAt: string;
}

export interface PauseRecord {
  readonly code: string;
  readonly message: string;
  readonly ticketId?: string;
  readonly pausedAt: string;
}

export interface RunCheckpoint {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly status: RunStatus;
  readonly leaseEpoch: number;
  readonly coordinator: CoordinatorLeaseHolder;
  readonly pauseReason?: PauseRecord;
  readonly budget?: RunBudgetState;
  readonly humanPause?: PersistedHumanPauseState;
  readonly watchdog?: WatchdogCheckpointState;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LockMetadata {
  readonly holderId: string;
  readonly expectedEpoch: number | null;
  readonly pid: number;
  readonly hostname?: string;
  readonly stale?: boolean;
  readonly acquiredAt: string;
}

export class StaleLeaseEpochError extends Error {
  readonly runId: string;
  readonly expectedEpoch: number;
  readonly actualEpoch: number;
  readonly holderId: string;

  constructor(details: {
    readonly runId: string;
    readonly expectedEpoch: number;
    readonly actualEpoch: number;
    readonly holderId: string;
  }) {
    super(
      `Stale Lease Epoch for run "${details.runId}": expected ${details.expectedEpoch}, actual ${details.actualEpoch} (held by ${details.holderId})`,
    );
    this.name = "StaleLeaseEpochError";
    this.runId = details.runId;
    this.expectedEpoch = details.expectedEpoch;
    this.actualEpoch = details.actualEpoch;
    this.holderId = details.holderId;
  }
}

export class CheckpointLockError extends Error {
  readonly lockFile: string;
  readonly existingHolder?: LockMetadata;

  constructor(lockFile: string, existingHolder?: LockMetadata) {
    const holderSummary = existingHolder
      ? ` held by ${existingHolder.holderId} (epoch=${String(existingHolder.expectedEpoch)})`
      : "";
    super(`Checkpoint lock already held at "${lockFile}"${holderSummary}`);
    this.name = "CheckpointLockError";
    this.lockFile = lockFile;
    if (existingHolder !== undefined) {
      this.existingHolder = existingHolder;
    }
  }
}

export class CheckpointValidationError extends Error {
  override readonly name: string = "CheckpointValidationError";
  readonly path: string;
  readonly reason: string;

  constructor(path: string, reason: string, subject = "checkpoint") {
    super(`Invalid ${subject} at "${path}": ${reason}`);
    this.path = path;
    this.reason = reason;
  }
}

export function assertPositiveIntegerEpoch(epoch: number, path: string): void {
  if (!isPositiveInteger(epoch)) {
    throw new CheckpointValidationError(
      path,
      `leaseEpoch must be a positive safe integer, received ${String(epoch)}`,
    );
  }
}

export function assertNonEmptyField(
  value: string,
  fieldName: string,
  path: string,
): void {
  if (!isNonEmptyString(value)) {
    throw new CheckpointValidationError(
      path,
      `${fieldName} must be a non-empty string`,
    );
  }
}
