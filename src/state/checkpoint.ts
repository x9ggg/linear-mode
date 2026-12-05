import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import type { RunBudgetState } from "./budget.ts";
import type { RunStatePaths } from "./paths.ts";

const VALID_RUN_STATUSES = new Set<string>([
  "running",
  "paused",
  "completed",
  "failed",
]);

const VALID_TIERS = new Set<string>(["primary", "secondary"]);
const VALID_ROLE_NAMES = new Set<string>([
  "Coordinator",
  "Researcher",
  "Implementer",
  "Reviewer",
  "Verifier",
]);

let tempFileSequence = 0;

export type RunStatus = "running" | "paused" | "completed" | "failed";
export type ModelTierLevel = "primary" | "secondary";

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

export interface FileLockOptions {
  readonly writeLockContent?: (
    fd: number,
    serialized: string,
    lockFile: string,
  ) => void;
}

export interface AtomicWriteOptions {
  readonly writeTempContent?: (
    fd: number,
    serialized: string,
    tempPath: string,
  ) => void;
  readonly beforeRename?: (tempPath: string, targetPath: string) => void;
}

export interface CheckpointStoreOptions {
  readonly paths: RunStatePaths;
  readonly now?: () => string;
  readonly atomicWriteOptions?: AtomicWriteOptions;
}

export interface CheckpointStore {
  readonly paths: RunStatePaths;
  readonly now: () => string;
  readonly atomicWriteOptions?: AtomicWriteOptions;
}

export interface InitCheckpointOptions {
  readonly holderId: string;
  readonly tier?: ModelTierLevel;
  readonly paneId?: string;
  readonly budget?: RunBudgetState;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface BumpLeaseEpochOptions {
  readonly nextHolderId: string;
  readonly tier: ModelTierLevel;
  readonly paneId?: string;
  readonly expectedCurrentEpoch?: number;
  readonly status?: RunStatus;
  readonly pauseReason?: PauseRecord;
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

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

export function hasNonEmptyStrings(
  record: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return keys.every((key) => isNonEmptyString(record[key]));
}

export function isEnumString(
  value: unknown,
  allowed: ReadonlySet<string>,
): value is string {
  return typeof value === "string" && allowed.has(value);
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function assertPositiveIntegerEpoch(epoch: number, path: string): void {
  if (!isPositiveInteger(epoch)) {
    throw new CheckpointValidationError(
      path,
      `leaseEpoch must be a positive safe integer, received ${String(epoch)}`,
    );
  }
}

function isValidCoordinator(value: unknown): value is CoordinatorLeaseHolder {
  if (!isPlainRecord(value)) {
    return false;
  }
  const hasValidPane =
    value.paneId === undefined || isNonEmptyString(value.paneId);
  return (
    isNonEmptyString(value.holderId) &&
    typeof value.tier === "string" &&
    VALID_TIERS.has(value.tier) &&
    isNonEmptyString(value.acquiredAt) &&
    hasValidPane
  );
}

function getErrorCode(error: unknown): string | undefined {
  return isPlainRecord(error) && typeof error.code === "string"
    ? error.code
    : undefined;
}

function hasValidOptionalLockFields(value: Record<string, unknown>): boolean {
  const validHost =
    value.hostname === undefined || isNonEmptyString(value.hostname);
  const validStale =
    value.stale === undefined || typeof value.stale === "boolean";
  return validHost && validStale;
}

function isLockMetadata(value: unknown): value is LockMetadata {
  if (!isPlainRecord(value) || !hasValidOptionalLockFields(value)) {
    return false;
  }
  const validEpoch =
    value.expectedEpoch === null || isPositiveInteger(value.expectedEpoch);
  return (
    isNonEmptyString(value.holderId) &&
    validEpoch &&
    typeof value.pid === "number" &&
    isNonEmptyString(value.acquiredAt)
  );
}

interface LockSnapshot {
  readonly dev: number;
  readonly ino: number;
  readonly metadata: LockMetadata;
}

function readLockSnapshotSafe(lockFile: string): LockSnapshot | undefined {
  let fd: number;
  try {
    fd = openSync(lockFile, "r");
  } catch {
    return undefined;
  }
  try {
    const stats = fstatSync(fd);
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (!isLockMetadata(parsed)) {
      return undefined;
    }
    return { dev: stats.dev, ino: stats.ino, metadata: parsed };
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export function readOptionalJsonFile(
  filePath: string,
  onInvalidJson: () => Error,
):
  | { readonly found: true; readonly value: unknown }
  | { readonly found: false } {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      return { found: false };
    }
    throw error;
  }
  try {
    const value: unknown = JSON.parse(raw);
    return { found: true, value };
  } catch {
    throw onInvalidJson();
  }
}

function makeUniqueTempPath(basePath: string): string {
  return `${basePath}.tmp-${process.pid}-${++tempFileSequence}-${randomUUID()}`;
}

export function writeJsonAtomic(
  targetPath: string,
  value: unknown,
  options: AtomicWriteOptions = {},
): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = makeUniqueTempPath(targetPath);
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  const fd = openSync(tempPath, "wx", 0o600);

  try {
    try {
      if (options.writeTempContent) {
        options.writeTempContent(fd, serialized, tempPath);
      } else {
        writeSync(fd, serialized, undefined, "utf8");
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    options.beforeRename?.(tempPath, targetPath);
    renameSync(tempPath, targetPath);
  } catch (error) {
    unlinkSync(tempPath);
    throw error;
  }
}

function unlinkIfPresent(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if (getErrorCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

function isPidDead(pid: number): boolean {
  if (!isPositiveInteger(pid)) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return getErrorCode(error) === "ESRCH";
  }
}

function isStaleLockHolder(
  existing: LockMetadata,
  localHost: string,
): boolean {
  if (existing.stale === true) {
    return true;
  }
  return existing.hostname === localHost && isPidDead(existing.pid);
}

const LOCK_HOLDER_IDENTITY_KEYS: readonly (keyof LockMetadata)[] = [
  "holderId",
  "pid",
  "hostname",
  "acquiredAt",
  "expectedEpoch",
  "stale",
];

function isSameLockHolder(left: LockMetadata, right: LockMetadata): boolean {
  return LOCK_HOLDER_IDENTITY_KEYS.every((key) => left[key] === right[key]);
}

function matchesStaleSnapshot(
  current: LockSnapshot | undefined,
  expected: LockSnapshot,
  localHost: string,
): boolean {
  return (
    current !== undefined &&
    current.dev === expected.dev &&
    current.ino === expected.ino &&
    isSameLockHolder(current.metadata, expected.metadata) &&
    isStaleLockHolder(current.metadata, localHost)
  );
}

type OpenExclusiveResult =
  | { readonly acquired: true; readonly fd: number }
  | { readonly acquired: false; readonly snapshot: LockSnapshot | undefined };

function tryOpenExclusiveLock(lockFile: string): OpenExclusiveResult {
  try {
    return { acquired: true, fd: openSync(lockFile, "wx", 0o600) };
  } catch (error) {
    if (getErrorCode(error) === "EEXIST") {
      return { acquired: false, snapshot: readLockSnapshotSafe(lockFile) };
    }
    throw error;
  }
}

interface ReclaimGuardHandle {
  readonly reclaimFile: string;
  readonly dev: number;
  readonly ino: number;
}

function createTempMetadataFile(
  targetPath: string,
  metadata: LockMetadata,
  localHost: string,
): { readonly tempPath: string; readonly dev: number; readonly ino: number } {
  const tempPath = makeUniqueTempPath(targetPath);
  const payload: LockMetadata = {
    ...metadata,
    hostname: metadata.hostname ?? localHost,
  };
  const serialized = `${JSON.stringify(payload)}\n`;
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    writeSync(fd, serialized, undefined, "utf8");
    fsyncSync(fd);
    const stats = fstatSync(fd);
    return { tempPath, dev: stats.dev, ino: stats.ino };
  } catch (error) {
    unlinkIfPresent(tempPath);
    throw error;
  } finally {
    closeSync(fd);
  }
}

function tryLinkExclusive(tempPath: string, targetPath: string): boolean {
  try {
    linkSync(tempPath, targetPath);
    return true;
  } catch (error) {
    if (getErrorCode(error) === "EEXIST") {
      return false;
    }
    throw error;
  }
}

function readFileIdentitySafe(
  filePath: string,
):
  | { readonly dev: number; readonly ino: number; readonly isFile: boolean }
  | undefined {
  try {
    const stats = lstatSync(filePath);
    return { dev: stats.dev, ino: stats.ino, isFile: stats.isFile() };
  } catch {
    return undefined;
  }
}

function unlinkIfMatchingInode(
  filePath: string,
  dev: number,
  ino: number,
): void {
  const current = readFileIdentitySafe(filePath);
  if (current !== undefined && current.dev === dev && current.ino === ino) {
    unlinkIfPresent(filePath);
  }
}

function clearStaleReclaimFile(
  reclaimFile: string,
  localHost: string,
): boolean {
  const identity = readFileIdentitySafe(reclaimFile);
  if (identity === undefined) {
    return true;
  }
  if (!identity.isFile) {
    return false;
  }
  const snapshot = readLockSnapshotSafe(reclaimFile);
  if (
    snapshot !== undefined &&
    !isStaleLockHolder(snapshot.metadata, localHost)
  ) {
    return false;
  }
  unlinkIfMatchingInode(reclaimFile, identity.dev, identity.ino);
  return true;
}

function acquireReclaimGuard(
  lockFile: string,
  metadata: LockMetadata,
  fallbackHolder: LockMetadata,
  localHost: string,
): ReclaimGuardHandle {
  const reclaimFile = `${lockFile}.reclaim`;
  const staged = createTempMetadataFile(reclaimFile, metadata, localHost);
  try {
    if (tryLinkExclusive(staged.tempPath, reclaimFile)) {
      return { reclaimFile, dev: staged.dev, ino: staged.ino };
    }
    if (
      clearStaleReclaimFile(reclaimFile, localHost) &&
      tryLinkExclusive(staged.tempPath, reclaimFile)
    ) {
      return { reclaimFile, dev: staged.dev, ino: staged.ino };
    }
    const current = readLockSnapshotSafe(lockFile)?.metadata ?? fallbackHolder;
    throw new CheckpointLockError(lockFile, current);
  } finally {
    unlinkIfPresent(staged.tempPath);
  }
}

function reclaimStaleLock(
  lockFile: string,
  staleSnapshot: LockSnapshot,
  metadata: LockMetadata,
  localHost: string,
  options: FileLockOptions,
): void {
  const guard = acquireReclaimGuard(
    lockFile,
    metadata,
    staleSnapshot.metadata,
    localHost,
  );
  try {
    const verified = readLockSnapshotSafe(lockFile);
    if (!matchesStaleSnapshot(verified, staleSnapshot, localHost)) {
      throw new CheckpointLockError(lockFile, verified?.metadata);
    }
    const stagedLock = makeUniqueTempPath(lockFile);
    const fd = openSync(stagedLock, "wx", 0o600);
    writeLockMetadata(fd, stagedLock, metadata, localHost, options);
    try {
      renameSync(stagedLock, lockFile);
    } catch (error) {
      unlinkIfPresent(stagedLock);
      throw error;
    }
  } finally {
    unlinkIfMatchingInode(guard.reclaimFile, guard.dev, guard.ino);
  }
}

function writeLockMetadata(
  fd: number,
  lockFile: string,
  metadata: LockMetadata,
  localHost: string,
  options: FileLockOptions,
): void {
  const payload: LockMetadata = {
    ...metadata,
    hostname: metadata.hostname ?? localHost,
  };
  const serialized = `${JSON.stringify(payload)}\n`;
  try {
    try {
      if (options.writeLockContent !== undefined) {
        options.writeLockContent(fd, serialized, lockFile);
      } else {
        writeSync(fd, serialized, undefined, "utf8");
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    unlinkIfPresent(lockFile);
    throw error;
  }
}

function acquireExclusiveLock(
  lockFile: string,
  metadata: LockMetadata,
  options: FileLockOptions = {},
): void {
  mkdirSync(dirname(lockFile), { recursive: true });
  const localHost = hostname();
  const attempt = tryOpenExclusiveLock(lockFile);
  if (attempt.acquired) {
    writeLockMetadata(attempt.fd, lockFile, metadata, localHost, options);
    return;
  }
  const existing = attempt.snapshot;
  if (existing === undefined || !isStaleLockHolder(existing.metadata, localHost)) {
    throw new CheckpointLockError(lockFile, existing?.metadata);
  }
  reclaimStaleLock(lockFile, existing, metadata, localHost, options);
}

export function withFileLock<T>(
  lockFile: string,
  metadata: LockMetadata,
  action: () => T,
  options: FileLockOptions = {},
): T {
  acquireExclusiveLock(lockFile, metadata, options);
  try {
    return action();
  } finally {
    unlinkIfPresent(lockFile);
  }
}

export function createCheckpointStore(
  options: CheckpointStoreOptions,
): CheckpointStore {
  const { paths, now = () => new Date().toISOString(), atomicWriteOptions } =
    options;
  return {
    paths,
    now,
    ...(atomicWriteOptions !== undefined ? { atomicWriteOptions } : {}),
  };
}

function isValidPauseRecord(value: unknown): value is PauseRecord {
  if (!isPlainRecord(value)) {
    return false;
  }
  const validTicket =
    value.ticketId === undefined || isNonEmptyString(value.ticketId);
  return hasNonEmptyStrings(value, ["code", "message", "pausedAt"]) && validTicket;
}

function isValidBudgetLimits(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    [
      "maxRunWallClockMs",
      "maxRunSubagentSpawns",
      "maxTicketWallClockMs",
      "maxTicketSubagentSpawns",
    ].every((key) => isPositiveInteger(value[key]))
  );
}

function isValidTierSwitchRecord(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    isEnumString(value.role, VALID_ROLE_NAMES) &&
    isEnumString(value.fromTier, VALID_TIERS) &&
    isEnumString(value.toTier, VALID_TIERS) &&
    hasNonEmptyStrings(value, ["reason", "switchedAt"]) &&
    isNonNegativeInteger(value.codeFixRoundsAtSwitch) &&
    isNonNegativeInteger(value.techRetriesAtSwitch)
  );
}

function isValidActiveTiers(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  return Object.entries(value).every(
    ([role, tier]) =>
      VALID_ROLE_NAMES.has(role) && isEnumString(tier, VALID_TIERS),
  );
}

function isValidTicketBudgetState(
  value: unknown,
  expectedTicketId: string,
): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  const hasCounts = ["subagentSpawns", "techRetries", "codeFixRounds"].every(
    (key) => isNonNegativeInteger(value[key]),
  );
  return (
    value.ticketId === expectedTicketId &&
    isFiniteNonNegativeNumber(value.startedAtMs) &&
    hasCounts &&
    isValidActiveTiers(value.activeTiers) &&
    Array.isArray(value.tierSwitches) &&
    value.tierSwitches.every((entry) => isValidTierSwitchRecord(entry))
  );
}

function isValidRunBudgetState(value: unknown): value is RunBudgetState {
  if (
    !isPlainRecord(value) ||
    !isValidBudgetLimits(value.limits) ||
    !isFiniteNonNegativeNumber(value.startedAtMs) ||
    !isNonNegativeInteger(value.totalSubagentSpawns) ||
    !isPlainRecord(value.tickets)
  ) {
    return false;
  }
  const validStatus =
    value.runStatus === "running" ||
    (value.runStatus === "paused" && isValidPauseRecord(value.pauseReason));
  return (
    validStatus &&
    Object.entries(value.tickets).every(([ticketId, entry]) =>
      isValidTicketBudgetState(entry, ticketId),
    )
  );
}

function hasValidCheckpointBody(raw: Record<string, unknown>): boolean {
  return (
    isEnumString(raw.status, VALID_RUN_STATUSES) &&
    isPositiveInteger(raw.leaseEpoch) &&
    isValidCoordinator(raw.coordinator) &&
    isPlainRecord(raw.metadata) &&
    hasNonEmptyStrings(raw, ["createdAt", "updatedAt"])
  );
}

function isRunCheckpointDocument(
  raw: unknown,
  expectedRunId: string,
): raw is RunCheckpoint {
  if (!isPlainRecord(raw)) {
    return false;
  }
  const validPause =
    raw.pauseReason === undefined || isValidPauseRecord(raw.pauseReason);
  const validBudget =
    raw.budget === undefined || isValidRunBudgetState(raw.budget);
  return (
    raw.schemaVersion === 1 &&
    raw.runId === expectedRunId &&
    hasValidCheckpointBody(raw) &&
    validPause &&
    validBudget
  );
}

function parseCheckpointDocument(
  raw: unknown,
  expectedRunId: string,
  filePath: string,
): RunCheckpoint {
  if (!isRunCheckpointDocument(raw, expectedRunId)) {
    throw new CheckpointValidationError(
      filePath,
      `missing or malformed checkpoint fields for runId "${expectedRunId}"`,
    );
  }
  return raw;
}

export function loadCheckpoint(store: CheckpointStore): RunCheckpoint {
  const filePath = store.paths.checkpointFile;
  const loaded = readOptionalJsonFile(
    filePath,
    () =>
      new CheckpointValidationError(
        filePath,
        "checkpoint file contains invalid JSON",
      ),
  );
  if (!loaded.found) {
    throw new CheckpointValidationError(filePath, "checkpoint file does not exist");
  }
  return parseCheckpointDocument(loaded.value, store.paths.runId, filePath);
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

export function initCheckpoint(
  store: CheckpointStore,
  options: InitCheckpointOptions,
): RunCheckpoint {
  const {
    holderId,
    tier = "primary",
    paneId,
    budget,
    metadata = {},
  } = options;
  const timestamp = store.now();
  const lockMeta = buildLockMetadata(holderId, null, timestamp);

  return withFileLock(store.paths.lockFile, lockMeta, () => {
    if (existsSync(store.paths.checkpointFile)) {
      throw new CheckpointValidationError(
        store.paths.checkpointFile,
        "checkpoint already initialized",
      );
    }

    const checkpoint: RunCheckpoint = {
      schemaVersion: 1,
      runId: store.paths.runId,
      status: "running",
      leaseEpoch: 1,
      coordinator: {
        holderId,
        tier,
        ...(paneId !== undefined ? { paneId } : {}),
        acquiredAt: timestamp,
      },
      ...(budget !== undefined ? { budget } : {}),
      metadata,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    writeJsonAtomic(
      store.paths.checkpointFile,
      checkpoint,
      store.atomicWriteOptions,
    );
    return checkpoint;
  });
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

export function bumpLeaseEpoch(
  store: CheckpointStore,
  options: BumpLeaseEpochOptions,
): RunCheckpoint {
  const timestamp = store.now();
  const expectedEpoch =
    options.expectedCurrentEpoch !== undefined
      ? options.expectedCurrentEpoch
      : null;
  if (expectedEpoch !== null) {
    assertPositiveIntegerEpoch(expectedEpoch, store.paths.checkpointFile);
  }
  const lockMeta = buildLockMetadata(
    options.nextHolderId,
    expectedEpoch,
    timestamp,
  );

  return withFileLock(store.paths.lockFile, lockMeta, () => {
    const current = loadCheckpoint(store);
    if (expectedEpoch !== null && current.leaseEpoch !== expectedEpoch) {
      throw new StaleLeaseEpochError({
        runId: current.runId,
        expectedEpoch,
        actualEpoch: current.leaseEpoch,
        holderId: current.coordinator.holderId,
      });
    }

    const { pauseReason: currentPauseReason, ...currentWithoutPause } = current;
    const nextStatus =
      options.status !== undefined ? options.status : current.status;
    const nextPauseReason = resolveNextPauseReason(
      currentPauseReason,
      nextStatus,
      options.pauseReason,
    );

    const updated: RunCheckpoint = {
      ...currentWithoutPause,
      status: nextStatus,
      leaseEpoch: current.leaseEpoch + 1,
      coordinator: {
        holderId: options.nextHolderId,
        tier: options.tier,
        ...(options.paneId !== undefined ? { paneId: options.paneId } : {}),
        acquiredAt: timestamp,
      },
      ...(nextPauseReason !== undefined ? { pauseReason: nextPauseReason } : {}),
      updatedAt: timestamp,
    };

    writeJsonAtomic(
      store.paths.checkpointFile,
      updated,
      store.atomicWriteOptions,
    );
    return updated;
  });
}

export function withLeaseLock<T>(
  store: CheckpointStore,
  expectedEpoch: number,
  action: (current: RunCheckpoint) => T,
  holderId = "lease-writer",
): T {
  assertPositiveIntegerEpoch(expectedEpoch, store.paths.checkpointFile);
  const lockMeta = buildLockMetadata(holderId, expectedEpoch, store.now());

  return withFileLock(store.paths.lockFile, lockMeta, () => {
    const current = loadCheckpoint(store);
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

export function withLeaseWrite(
  store: CheckpointStore,
  expectedEpoch: number,
  mutator: (current: RunCheckpoint) => RunCheckpoint,
  holderId = "lease-writer",
): RunCheckpoint {
  return withLeaseLock(
    store,
    expectedEpoch,
    (current) => {
      const draft = mutator(current);
      if (
        draft.schemaVersion !== 1 ||
        draft.runId !== current.runId ||
        draft.leaseEpoch !== current.leaseEpoch
      ) {
        throw new CheckpointValidationError(
          store.paths.checkpointFile,
          "mutator must preserve schemaVersion, runId, and leaseEpoch",
        );
      }

      const committed: RunCheckpoint = {
        ...draft,
        updatedAt: store.now(),
      };
      writeJsonAtomic(
        store.paths.checkpointFile,
        committed,
        store.atomicWriteOptions,
      );
      return committed;
    },
    holderId,
  );
}
