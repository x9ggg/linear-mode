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

function clearStaleReclaimFile(
  reclaimFile: string,
  localHost: string,
): boolean {
  const inspected = inspectLockFile(reclaimFile);
  if (inspected.kind === "missing") {
    return true;
  }
  const target = classifyReclaimTarget(inspected, localHost);
  if (target === undefined) {
    return false;
  }
  unlinkIfMatchingInode(reclaimFile, target.dev, target.ino);
  return true;
}

function acquireReclaimGuard(
  lockFile: string,
  metadata: LockMetadata,
  fallbackHolder: LockMetadata | undefined,
  localHost: string,
): ReclaimGuardHandle {
  const reclaimFile = `${lockFile}.reclaim`;
  const staged = stageTempMetadataFile(reclaimFile, metadata, localHost);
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
    const current = readLockHolderSafe(lockFile) ?? fallbackHolder;
    throw new CheckpointLockError(lockFile, current);
  } finally {
    unlinkIfPresent(staged.tempPath);
  }
}

function reclaimStaleLock(
  lockFile: string,
  target: ReclaimTarget,
  staged: StagedTempFile,
  metadata: LockMetadata,
  localHost: string,
): OwnedLockHandle {
  const fallbackHolder = target.kind === "stale" ? target.metadata : undefined;
  const guard = acquireReclaimGuard(
    lockFile,
    metadata,
    fallbackHolder,
    localHost,
  );
  try {
    const verified = inspectLockFile(lockFile);
    if (!matchesReclaimTarget(verified, target, localHost)) {
      throw new CheckpointLockError(lockFile, extractInspectionHolder(verified));
    }
    unlinkIfMatchingInode(lockFile, target.dev, target.ino);
    if (!tryLinkExclusive(staged.tempPath, lockFile)) {
      throw new CheckpointLockError(lockFile, readLockHolderSafe(lockFile));
    }
    return { lockFile, dev: staged.dev, ino: staged.ino };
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

function acquireExclusiveLock(
  lockFile: string,
  metadata: LockMetadata,
  hooks: PersistenceFaultHooks,
): OwnedLockHandle {
  mkdirSync(dirname(lockFile), { recursive: true });
  const localHost = hostname();
  const staged = stageTempMetadataFile(
    lockFile,
    metadata,
    localHost,
    hooks.onWriteTempLock,
  );
  try {
    if (tryLinkExclusive(staged.tempPath, lockFile)) {
      return { lockFile, dev: staged.dev, ino: staged.ino };
    }
    const followUp = inspectOrRetryExclusiveLink(lockFile, staged);
    if (followUp.acquired) {
      return followUp.handle;
    }
    const target = classifyReclaimTarget(followUp.inspected, localHost);
    if (target === undefined) {
      throw new CheckpointLockError(
        lockFile,
        extractInspectionHolder(followUp.inspected),
      );
    }
    return reclaimStaleLock(lockFile, target, staged, metadata, localHost);
  } finally {
    unlinkIfPresent(staged.tempPath);
  }
}

function withFileLockPosix<T>(
  lockFile: string,
  metadata: LockMetadata,
  action: () => T,
  hooks: PersistenceFaultHooks,
): T {
  const handle = acquireExclusiveLock(lockFile, metadata, hooks);
  try {
    return action();
  } finally {
    unlinkIfMatchingInode(handle.lockFile, handle.dev, handle.ino);
  }
}

const POSIX_HOOKS_BY_PORT = new WeakMap<
  StatePersistencePort,
  PersistenceFaultHooks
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

function buildPosixPort(hooks: PersistenceFaultHooks): StatePersistencePort {
  const port: StatePersistencePort = {
    ensureDirs: (paths) => ensureRunStateDirs(paths),
    fileExists: (filePath) => existsSync(filePath),
    readOptionalJson: (filePath, onInvalidJson) =>
      readOptionalJsonPosix(filePath, onInvalidJson),
    writeJsonAtomic: (targetPath, value) =>
      writeJsonAtomicPosix(targetPath, value, hooks),
    withFileLock: (lockFile, metadata, action) =>
      withFileLockPosix(lockFile, metadata, action, hooks),
  };
  POSIX_HOOKS_BY_PORT.set(port, hooks);
  return port;
}

export function createPosixStatePersistencePort(): StatePersistencePort {
  return buildPosixPort({});
}

export function createFaultInjectingPersistencePort(
  base: StatePersistencePort,
  hooks: PersistenceFaultHooks,
): StatePersistencePort {
  const prevHooks = POSIX_HOOKS_BY_PORT.get(base);
  if (prevHooks !== undefined) {
    const mergedHooks = mergeFaultHooks(prevHooks, hooks);
    const decorated: StatePersistencePort = {
      ensureDirs: (paths) => base.ensureDirs(paths),
      fileExists: (filePath) => base.fileExists(filePath),
      readOptionalJson: (filePath, onInvalidJson) =>
        base.readOptionalJson(filePath, onInvalidJson),
      writeJsonAtomic: (targetPath, value) =>
        writeJsonAtomicPosix(targetPath, value, mergedHooks),
      withFileLock: (lockFile, metadata, action) =>
        withFileLockPosix(lockFile, metadata, action, mergedHooks),
    };
    POSIX_HOOKS_BY_PORT.set(decorated, mergedHooks);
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
