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
import {
  isNonEmptyString,
  isPlainRecord,
  isPositiveInteger,
} from "../../domain/guards.ts";
import { ensureRunStateDirs, type RunStatePaths } from "../paths.ts";
import { CheckpointLockError, type LockMetadata } from "./errors.ts";

let tempFileSequence = 0;

export interface StatePersistencePort {
  ensureDirs(paths: RunStatePaths): void;
  fileExists(filePath: string): boolean;
  readOptionalJson(
    filePath: string,
    onInvalidJson: () => Error,
  ):
    | { readonly found: true; readonly value: unknown }
    | { readonly found: false };
  writeJsonAtomic(targetPath: string, value: unknown): void;
  withFileLock<T>(
    lockFile: string,
    metadata: LockMetadata,
    action: () => T,
  ): T;
}

export interface PosixLockRetryOptions {
  readonly lockRetryTimeoutMs?: number;
  readonly lockRetryBaseDelayMs?: number;
  readonly lockRetryMaxDelayMs?: number;
}

interface ResolvedLockRetryPolicy {
  readonly timeoutMs: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

const DEFAULT_LOCK_RETRY_TIMEOUT_MS = 250;
const DEFAULT_LOCK_RETRY_BASE_DELAY_MS = 5;
const DEFAULT_LOCK_RETRY_MAX_DELAY_MS = 40;
const LOCK_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

function normalizeRetryMs(
  value: number | undefined,
  fallback: number,
  minValue: number,
): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(minValue, Math.floor(value));
}

function resolveLockRetryPolicy(
  options?: PosixLockRetryOptions,
): ResolvedLockRetryPolicy {
  const opts = options ?? {};
  const timeoutMs = normalizeRetryMs(
    opts.lockRetryTimeoutMs,
    DEFAULT_LOCK_RETRY_TIMEOUT_MS,
    0,
  );
  const baseDelayMs = normalizeRetryMs(
    opts.lockRetryBaseDelayMs,
    DEFAULT_LOCK_RETRY_BASE_DELAY_MS,
    1,
  );
  const maxDelayMs = Math.max(
    baseDelayMs,
    normalizeRetryMs(
      opts.lockRetryMaxDelayMs,
      DEFAULT_LOCK_RETRY_MAX_DELAY_MS,
      1,
    ),
  );
  return { timeoutMs, baseDelayMs, maxDelayMs };
}

function sleepSyncMs(delayMs: number): void {
  if (delayMs > 0) {
    Atomics.wait(LOCK_SLEEP_VIEW, 0, 0, delayMs);
  }
}

function computeLockBackoffMs(
  attempt: number,
  remainingMs: number,
  policy: ResolvedLockRetryPolicy,
): number {
  const exp = Math.min(attempt, 10);
  const cap = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exp);
  const jittered = Math.floor(cap * (0.5 + Math.random() * 0.5));
  return Math.max(1, Math.min(remainingMs, jittered));
}

export interface PersistenceFaultHooks {
  readonly onWriteTempJson?: (ctx: {
    readonly fd: number;
    readonly targetPath: string;
    readonly tempPath: string;
    readonly serialized: string;
    readonly value: unknown;
  }) => void;
  readonly beforeRenameJson?: (ctx: {
    readonly targetPath: string;
    readonly tempPath: string;
    readonly value: unknown;
  }) => void;
  readonly onWriteTempLock?: (ctx: {
    readonly fd: number;
    readonly lockFile: string;
    readonly tempPath: string;
    readonly serialized: string;
    readonly metadata: LockMetadata;
  }) => void;
  readonly beforeWriteJson?: (targetPath: string, value: unknown) => void;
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

interface InodeIdentity {
  readonly dev: number;
  readonly ino: number;
}

interface FileIdentity extends InodeIdentity {
  readonly isFile: boolean;
}

interface StagedTempFile extends InodeIdentity {
  readonly tempPath: string;
}

interface OwnedLockHandle extends InodeIdentity {
  readonly lockFile: string;
}

interface ReclaimGuardHandle extends InodeIdentity {
  readonly reclaimFile: string;
}

type ReclaimTarget =
  | (InodeIdentity & {
      readonly kind: "stale";
      readonly metadata: LockMetadata;
    })
  | (InodeIdentity & { readonly kind: "corrupt" });

type LockInspection =
  | { readonly kind: "missing" }
  | { readonly kind: "non_regular" }
  | { readonly kind: "unreadable" }
  | (InodeIdentity & { readonly kind: "corrupt" })
  | (InodeIdentity & {
      readonly kind: "valid";
      readonly metadata: LockMetadata;
    });

function hasSameInode(left: InodeIdentity, right: InodeIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function parseLockMetadataSafe(raw: string): LockMetadata | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isLockMetadata(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readOpenLockFd(fd: number): LockInspection {
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      return { kind: "non_regular" };
    }
    const metadata = parseLockMetadataSafe(readFileSync(fd, "utf8"));
    if (metadata === undefined) {
      return { kind: "corrupt", dev: stats.dev, ino: stats.ino };
    }
    return { kind: "valid", dev: stats.dev, ino: stats.ino, metadata };
  } catch {
    return { kind: "unreadable" };
  }
}

function readFileIdentitySafe(filePath: string): FileIdentity | undefined {
  try {
    const stats = lstatSync(filePath);
    return { dev: stats.dev, ino: stats.ino, isFile: stats.isFile() };
  } catch {
    return undefined;
  }
}

function inspectLockFile(filePath: string): LockInspection {
  const identity = readFileIdentitySafe(filePath);
  if (identity === undefined) {
    return { kind: "missing" };
  }
  if (!identity.isFile) {
    return { kind: "non_regular" };
  }
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch (error) {
    return getErrorCode(error) === "ENOENT"
      ? { kind: "missing" }
      : { kind: "unreadable" };
  }
  try {
    return readOpenLockFd(fd);
  } finally {
    closeSync(fd);
  }
}

function extractInspectionHolder(
  inspected: LockInspection,
): LockMetadata | undefined {
  return inspected.kind === "valid" ? inspected.metadata : undefined;
}

function readLockHolderSafe(filePath: string): LockMetadata | undefined {
  return extractInspectionHolder(inspectLockFile(filePath));
}

function readOptionalJsonPosix(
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

function unlinkIfPresent(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if (getErrorCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

function writeAndFsyncTempFile(
  tempPath: string,
  serialized: string,
  writeContent?: (fd: number, serialized: string, tempPath: string) => void,
): InodeIdentity {
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    try {
      if (writeContent !== undefined) {
        writeContent(fd, serialized, tempPath);
      } else {
        writeSync(fd, serialized, undefined, "utf8");
      }
      fsyncSync(fd);
      const stats = fstatSync(fd);
      return { dev: stats.dev, ino: stats.ino };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    unlinkIfPresent(tempPath);
    throw error;
  }
}

function writeJsonAtomicPosix(
  targetPath: string,
  value: unknown,
  hooks: PersistenceFaultHooks,
): void {
  hooks.beforeWriteJson?.(targetPath, value);
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = makeUniqueTempPath(targetPath);
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  const writeTempJson = hooks.onWriteTempJson;
  writeAndFsyncTempFile(
    tempPath,
    serialized,
    writeTempJson !== undefined
      ? (fd, content, stagedPath) =>
          writeTempJson({
            fd,
            targetPath,
            tempPath: stagedPath,
            serialized: content,
            value,
          })
      : undefined,
  );
  try {
    hooks.beforeRenameJson?.({ targetPath, tempPath, value });
    renameSync(tempPath, targetPath);
  } catch (error) {
    unlinkIfPresent(tempPath);
    throw error;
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

function classifyReclaimTarget(
  inspected: LockInspection,
  localHost: string,
): ReclaimTarget | undefined {
  if (inspected.kind === "corrupt") {
    return { kind: "corrupt", dev: inspected.dev, ino: inspected.ino };
  }
  if (
    inspected.kind === "valid" &&
    isStaleLockHolder(inspected.metadata, localHost)
  ) {
    return {
      kind: "stale",
      dev: inspected.dev,
      ino: inspected.ino,
      metadata: inspected.metadata,
    };
  }
  return undefined;
}

function matchesStaleTarget(
  current: LockInspection,
  expected: Extract<ReclaimTarget, { readonly kind: "stale" }>,
  localHost: string,
): boolean {
  return (
    current.kind === "valid" &&
    hasSameInode(current, expected) &&
    isSameLockHolder(current.metadata, expected.metadata) &&
    isStaleLockHolder(current.metadata, localHost)
  );
}

function matchesReclaimTarget(
  current: LockInspection,
  expected: ReclaimTarget,
  localHost: string,
): boolean {
  if (expected.kind === "corrupt") {
    return current.kind === "corrupt" && hasSameInode(current, expected);
  }
  return matchesStaleTarget(current, expected, localHost);
}

function stageTempMetadataFile(
  targetPath: string,
  metadata: LockMetadata,
  localHost: string,
  onWriteTempLock?: PersistenceFaultHooks["onWriteTempLock"],
): StagedTempFile {
  const tempPath = makeUniqueTempPath(targetPath);
  const payload: LockMetadata = {
    ...metadata,
    hostname: metadata.hostname ?? localHost,
  };
  const serialized = `${JSON.stringify(payload)}\n`;
  const inode = writeAndFsyncTempFile(
    tempPath,
    serialized,
    onWriteTempLock !== undefined
      ? (fd, content, stagedPath) =>
          onWriteTempLock({
            fd,
            lockFile: targetPath,
            tempPath: stagedPath,
            serialized: content,
            metadata: payload,
          })
      : undefined,
  );
  return { tempPath, dev: inode.dev, ino: inode.ino };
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

function unlinkIfMatchingInode(
  filePath: string,
  dev: number,
  ino: number,
): void {
  const current = readFileIdentitySafe(filePath);
  if (current !== undefined && hasSameInode(current, { dev, ino })) {
    unlinkIfPresent(filePath);
  }
}

type ReclaimClearStatus = "clear" | "busy" | "fatal";

type ReclaimGuardAttempt =
  | { readonly kind: "acquired"; readonly guard: ReclaimGuardHandle }
  | { readonly kind: "retry"; readonly holder: LockMetadata | undefined }
  | { readonly kind: "fatal"; readonly holder: LockMetadata | undefined };

type LockAttemptResult =
  | { readonly kind: "acquired"; readonly handle: OwnedLockHandle }
  | { readonly kind: "retry"; readonly holder: LockMetadata | undefined }
  | { readonly kind: "fatal"; readonly holder: LockMetadata | undefined };

function isPermanentLockFailure(inspected: LockInspection): boolean {
  return inspected.kind === "non_regular" || inspected.kind === "unreadable";
}

function clearStaleReclaimFile(
  reclaimFile: string,
  localHost: string,
): ReclaimClearStatus {
  const inspected = inspectLockFile(reclaimFile);
  if (inspected.kind === "missing") {
    return "clear";
  }
  if (isPermanentLockFailure(inspected)) {
    return "fatal";
  }
  const target = classifyReclaimTarget(inspected, localHost);
  if (target === undefined) {
    return "busy";
  }
  unlinkIfMatchingInode(reclaimFile, target.dev, target.ino);
  return "clear";
}

function tryAcquireReclaimGuard(
  lockFile: string,
  metadata: LockMetadata,
  fallbackHolder: LockMetadata | undefined,
  localHost: string,
): ReclaimGuardAttempt {
  const reclaimFile = `${lockFile}.reclaim`;
  const staged = stageTempMetadataFile(reclaimFile, metadata, localHost);
  try {
    if (tryLinkExclusive(staged.tempPath, reclaimFile)) {
      return {
        kind: "acquired",
        guard: { reclaimFile, dev: staged.dev, ino: staged.ino },
      };
    }
    const status = clearStaleReclaimFile(reclaimFile, localHost);
    if (status === "clear" && tryLinkExclusive(staged.tempPath, reclaimFile)) {
      return {
        kind: "acquired",
        guard: { reclaimFile, dev: staged.dev, ino: staged.ino },
      };
    }
    const current = readLockHolderSafe(lockFile) ?? fallbackHolder;
    return {
      kind: status === "fatal" ? "fatal" : "retry",
      holder: current,
    };
  } finally {
    unlinkIfPresent(staged.tempPath);
  }
}

function tryReclaimStaleLock(
  lockFile: string,
  target: ReclaimTarget,
  staged: StagedTempFile,
  metadata: LockMetadata,
  localHost: string,
): LockAttemptResult {
  const fallbackHolder = target.kind === "stale" ? target.metadata : undefined;
  const guardAttempt = tryAcquireReclaimGuard(
    lockFile,
    metadata,
    fallbackHolder,
    localHost,
  );
  if (guardAttempt.kind !== "acquired") {
    return guardAttempt;
  }
  const { guard } = guardAttempt;
  try {
    const verified = inspectLockFile(lockFile);
    if (!matchesReclaimTarget(verified, target, localHost)) {
      return { kind: "retry", holder: extractInspectionHolder(verified) };
    }
    unlinkIfMatchingInode(lockFile, target.dev, target.ino);
    if (!tryLinkExclusive(staged.tempPath, lockFile)) {
      return { kind: "retry", holder: readLockHolderSafe(lockFile) };
    }
    return {
      kind: "acquired",
      handle: { lockFile, dev: staged.dev, ino: staged.ino },
    };
  } finally {
    unlinkIfMatchingInode(guard.reclaimFile, guard.dev, guard.ino);
  }
}

function inspectOrRetryExclusiveLink(
  lockFile: string,
  staged: StagedTempFile,
):
  | { readonly acquired: true; readonly handle: OwnedLockHandle }
  | { readonly acquired: false; readonly inspected: LockInspection } {
  const first = inspectLockFile(lockFile);
  if (first.kind !== "missing") {
    return { acquired: false, inspected: first };
  }
  if (tryLinkExclusive(staged.tempPath, lockFile)) {
    return {
      acquired: true,
      handle: { lockFile, dev: staged.dev, ino: staged.ino },
    };
  }
  return { acquired: false, inspected: inspectLockFile(lockFile) };
}

function tryAcquireLockOnce(
  lockFile: string,
  staged: StagedTempFile,
  metadata: LockMetadata,
  localHost: string,
): LockAttemptResult {
  if (tryLinkExclusive(staged.tempPath, lockFile)) {
    return {
      kind: "acquired",
      handle: { lockFile, dev: staged.dev, ino: staged.ino },
    };
  }
  const followUp = inspectOrRetryExclusiveLink(lockFile, staged);
  if (followUp.acquired) {
    return { kind: "acquired", handle: followUp.handle };
  }
  if (isPermanentLockFailure(followUp.inspected)) {
    return { kind: "fatal", holder: undefined };
  }
  const target = classifyReclaimTarget(followUp.inspected, localHost);
  if (target === undefined) {
    return {
      kind: "retry",
      holder: extractInspectionHolder(followUp.inspected),
    };
  }
  return tryReclaimStaleLock(lockFile, target, staged, metadata, localHost);
}

function acquireExclusiveLock(
  lockFile: string,
  metadata: LockMetadata,
  hooks: PersistenceFaultHooks,
  retryPolicy: ResolvedLockRetryPolicy,
): OwnedLockHandle {
  mkdirSync(dirname(lockFile), { recursive: true });
  const localHost = hostname();
  const staged = stageTempMetadataFile(
    lockFile,
    metadata,
    localHost,
    hooks.onWriteTempLock,
  );
  const deadlineMs = Date.now() + retryPolicy.timeoutMs;
  let attempt = 0;
  try {
    for (;;) {
      const outcome = tryAcquireLockOnce(lockFile, staged, metadata, localHost);
      if (outcome.kind === "acquired") {
        return outcome.handle;
      }
      if (outcome.kind === "fatal") {
        throw new CheckpointLockError(lockFile, outcome.holder);
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        throw new CheckpointLockError(lockFile, outcome.holder);
      }
      sleepSyncMs(computeLockBackoffMs(attempt, remainingMs, retryPolicy));
      attempt += 1;
    }
  } finally {
    unlinkIfPresent(staged.tempPath);
  }
}

function withFileLockPosix<T>(
  lockFile: string,
  metadata: LockMetadata,
  action: () => T,
  hooks: PersistenceFaultHooks,
  retryPolicy: ResolvedLockRetryPolicy,
): T {
  const handle = acquireExclusiveLock(lockFile, metadata, hooks, retryPolicy);
  try {
    return action();
  } finally {
    unlinkIfMatchingInode(handle.lockFile, handle.dev, handle.ino);
  }
}

interface PosixPortConfig {
  readonly hooks: PersistenceFaultHooks;
  readonly retryPolicy: ResolvedLockRetryPolicy;
}

const POSIX_CONFIG_BY_PORT = new WeakMap<
  StatePersistencePort,
  PosixPortConfig
>();

function composePairHook<TArg>(
  prev: ((arg: TArg) => void) | undefined,
  next: ((arg: TArg) => void) | undefined,
): ((arg: TArg) => void) | undefined {
  if (prev === undefined) {
    return next;
  }
  if (next === undefined) {
    return prev;
  }
  return (arg) => {
    prev(arg);
    next(arg);
  };
}

function composeBeforeWriteHook(
  prev: PersistenceFaultHooks["beforeWriteJson"],
  next: PersistenceFaultHooks["beforeWriteJson"],
): PersistenceFaultHooks["beforeWriteJson"] {
  if (prev === undefined) {
    return next;
  }
  if (next === undefined) {
    return prev;
  }
  return (targetPath, value) => {
    prev(targetPath, value);
    next(targetPath, value);
  };
}

function mergeFaultHooks(
  prev: PersistenceFaultHooks,
  next: PersistenceFaultHooks,
): PersistenceFaultHooks {
  const onWriteTempJson = next.onWriteTempJson ?? prev.onWriteTempJson;
  const beforeRenameJson = composePairHook(
    prev.beforeRenameJson,
    next.beforeRenameJson,
  );
  const onWriteTempLock = next.onWriteTempLock ?? prev.onWriteTempLock;
  const beforeWriteJson = composeBeforeWriteHook(
    prev.beforeWriteJson,
    next.beforeWriteJson,
  );
  return {
    ...(onWriteTempJson !== undefined ? { onWriteTempJson } : {}),
    ...(beforeRenameJson !== undefined ? { beforeRenameJson } : {}),
    ...(onWriteTempLock !== undefined ? { onWriteTempLock } : {}),
    ...(beforeWriteJson !== undefined ? { beforeWriteJson } : {}),
  };
}

function buildPosixPort(
  hooks: PersistenceFaultHooks,
  retryPolicy: ResolvedLockRetryPolicy,
): StatePersistencePort {
  const port: StatePersistencePort = {
    ensureDirs: (paths) => ensureRunStateDirs(paths),
    fileExists: (filePath) => existsSync(filePath),
    readOptionalJson: (filePath, onInvalidJson) =>
      readOptionalJsonPosix(filePath, onInvalidJson),
    writeJsonAtomic: (targetPath, value) =>
      writeJsonAtomicPosix(targetPath, value, hooks),
    withFileLock: (lockFile, metadata, action) =>
      withFileLockPosix(lockFile, metadata, action, hooks, retryPolicy),
  };
  POSIX_CONFIG_BY_PORT.set(port, { hooks, retryPolicy });
  return port;
}

export function createPosixStatePersistencePort(
  options?: PosixLockRetryOptions,
): StatePersistencePort {
  return buildPosixPort({}, resolveLockRetryPolicy(options));
}

export function createFaultInjectingPersistencePort(
  base: StatePersistencePort,
  hooks: PersistenceFaultHooks,
): StatePersistencePort {
  const prevConfig = POSIX_CONFIG_BY_PORT.get(base);
  if (prevConfig !== undefined) {
    const mergedHooks = mergeFaultHooks(prevConfig.hooks, hooks);
    const { retryPolicy } = prevConfig;
    const decorated: StatePersistencePort = {
      ensureDirs: (paths) => base.ensureDirs(paths),
      fileExists: (filePath) => base.fileExists(filePath),
      readOptionalJson: (filePath, onInvalidJson) =>
        base.readOptionalJson(filePath, onInvalidJson),
      writeJsonAtomic: (targetPath, value) =>
        writeJsonAtomicPosix(targetPath, value, mergedHooks),
      withFileLock: (lockFile, metadata, action) =>
        withFileLockPosix(lockFile, metadata, action, mergedHooks, retryPolicy),
    };
    POSIX_CONFIG_BY_PORT.set(decorated, { hooks: mergedHooks, retryPolicy });
    return decorated;
  }

  return {
    ensureDirs: (paths) => base.ensureDirs(paths),
    fileExists: (filePath) => base.fileExists(filePath),
    readOptionalJson: (filePath, onInvalidJson) =>
      base.readOptionalJson(filePath, onInvalidJson),
    writeJsonAtomic: (targetPath, value) => {
      hooks.beforeWriteJson?.(targetPath, value);
      base.writeJsonAtomic(targetPath, value);
    },
    withFileLock: (lockFile, metadata, action) =>
      base.withFileLock(lockFile, metadata, action),
  };
}
