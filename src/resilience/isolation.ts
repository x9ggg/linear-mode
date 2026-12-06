import { isNonEmptyString } from "../domain/guards.ts";
import type { AgentReclaimPort, ReclaimResult } from "../transport/types.ts";

export class WriterIsolationValidationError extends Error {
  override readonly name = "WriterIsolationValidationError";

  constructor(message: string) {
    super(message);
  }
}

export type WriterIsolationMethod =
  | "patmat_dismiss"
  | "pane_close_fallback"
  | "worktree_isolation_fallback";

export interface WriterIsolationEvidence {
  readonly method: WriterIsolationMethod;
  readonly targetRef: string;
  readonly isolatedAt: string;
  readonly workspaceDir?: string;
  readonly isolatedWorkspaceDir?: string;
}

export interface OrphanedWriterTarget {
  readonly fullName?: string | undefined;
  readonly paneId?: string | undefined;
  readonly workspaceDir: string;
  readonly ticketId?: string | undefined;
}

export type WorktreeIsolationFallback = (input: {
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

export interface IsolateOrphanedWriterOptions {
  readonly target: OrphanedWriterTarget;
  readonly callerPaneId: string;
  readonly reclaimPort?: AgentReclaimPort | undefined;
  readonly isolateAndAllocateWorktree?: WorktreeIsolationFallback | undefined;
  readonly priorReclaim?: ReclaimResult | undefined;
  readonly now?: (() => string) | undefined;
}

export type WriterIsolationResult =
  | {
      readonly isolated: true;
      readonly strategy: WriterIsolationMethod;
      readonly fullName: string;
      readonly paneId?: string;
      readonly workspaceDir: string;
      readonly previousWorkspaceDir?: string;
      readonly isolatedOldWorkspace: boolean;
      readonly patmatError?: string;
      readonly evidence: WriterIsolationEvidence;
    }
  | {
      readonly isolated: false;
      readonly strategy: "failed";
      readonly fullName: string;
      readonly paneId?: string;
      readonly reason: string;
      readonly patmatError?: string;
    };

interface NormalizedWriterIdentity {
  readonly effectiveFullName: string;
  readonly effectivePaneId: string | undefined;
  readonly hasExplicitFullName: boolean;
}

function assertValidWriterFields(
  target: OrphanedWriterTarget,
  callerPaneId: string,
): void {
  if (!isNonEmptyString(callerPaneId) || !isNonEmptyString(target.workspaceDir)) {
    throw new WriterIsolationValidationError(
      "isolateOrphanedWriter requires non-empty callerPaneId and target.workspaceDir",
    );
  }
  if (target.paneId !== undefined && !isNonEmptyString(target.paneId)) {
    throw new WriterIsolationValidationError(
      "OrphanedWriterTarget.paneId must be a non-empty string when provided",
    );
  }
  if (target.fullName !== undefined && !isNonEmptyString(target.fullName)) {
    throw new WriterIsolationValidationError(
      "OrphanedWriterTarget.fullName must be a non-empty string when provided",
    );
  }
}

function validateAndNormalizeInput(
  options: IsolateOrphanedWriterOptions,
): NormalizedWriterIdentity {
  assertValidWriterFields(options.target, options.callerPaneId);
  const effectivePaneId = isNonEmptyString(options.target.paneId)
    ? options.target.paneId
    : undefined;
  const hasExplicitFullName = isNonEmptyString(options.target.fullName);
  const effectiveFullName = hasExplicitFullName
    ? options.target.fullName
    : effectivePaneId;
  if (effectiveFullName === undefined) {
    throw new WriterIsolationValidationError(
      "isolateOrphanedWriter requires at least one of target.fullName or target.paneId",
    );
  }
  return { effectiveFullName, effectivePaneId, hasExplicitFullName };
}

function mapTransportReclaimSuccess(
  res: Extract<ReclaimResult, { readonly ok: true }>,
  identity: NormalizedWriterIdentity,
  workspaceDir: string,
  isolatedAt: string,
): WriterIsolationResult {
  const strategy: WriterIsolationMethod =
    res.method === "herdr_pane_close"
      ? "pane_close_fallback"
      : "patmat_dismiss";
  const targetRef =
    strategy === "pane_close_fallback" && identity.effectivePaneId !== undefined
      ? identity.effectivePaneId
      : identity.effectiveFullName;
  return {
    isolated: true,
    strategy,
    fullName: identity.effectiveFullName,
    ...(identity.effectivePaneId !== undefined
      ? { paneId: identity.effectivePaneId }
      : {}),
    workspaceDir,
    isolatedOldWorkspace: false,
    ...(res.dismissError !== undefined ? { patmatError: res.dismissError } : {}),
    evidence: {
      method: strategy,
      targetRef,
      isolatedAt,
      workspaceDir,
    },
  };
}

function buildFailedIsolationResult(
  identity: NormalizedWriterIdentity,
  reason: string,
  patmatError: string | undefined,
): WriterIsolationResult {
  return {
    isolated: false,
    strategy: "failed",
    fullName: identity.effectiveFullName,
    ...(identity.effectivePaneId !== undefined
      ? { paneId: identity.effectivePaneId }
      : {}),
    reason,
    ...(patmatError !== undefined ? { patmatError } : {}),
  };
}

async function resolveTransportReclaim(
  options: IsolateOrphanedWriterOptions,
  identity: NormalizedWriterIdentity,
): Promise<ReclaimResult | undefined> {
  if (options.priorReclaim !== undefined) {
    return options.priorReclaim;
  }
  if (options.reclaimPort === undefined) {
    return undefined;
  }
  return options.reclaimPort.reclaim({
    ...(identity.hasExplicitFullName
      ? { fullName: identity.effectiveFullName }
      : {}),
    ...(identity.effectivePaneId !== undefined
      ? { paneId: identity.effectivePaneId }
      : {}),
    callerPaneId: options.callerPaneId,
  });
}

function buildWorktreeIsolationSuccess(
  identity: NormalizedWriterIdentity,
  oldWorkspaceDir: string,
  newWorkspaceDir: string,
  patmatError: string | undefined,
  isolatedAt: string,
): WriterIsolationResult {
  return {
    isolated: true,
    strategy: "worktree_isolation_fallback",
    fullName: identity.effectiveFullName,
    ...(identity.effectivePaneId !== undefined
      ? { paneId: identity.effectivePaneId }
      : {}),
    workspaceDir: newWorkspaceDir,
    previousWorkspaceDir: oldWorkspaceDir,
    isolatedOldWorkspace: true,
    ...(patmatError !== undefined ? { patmatError } : {}),
    evidence: {
      method: "worktree_isolation_fallback",
      targetRef: identity.effectivePaneId ?? identity.effectiveFullName,
      isolatedAt,
      workspaceDir: newWorkspaceDir,
      isolatedWorkspaceDir: oldWorkspaceDir,
    },
  };
}

async function runWorktreeIsolationFallback(
  options: IsolateOrphanedWriterOptions,
  identity: NormalizedWriterIdentity,
  patmatError: string | undefined,
  isolatedAt: string,
): Promise<WriterIsolationResult> {
  if (options.isolateAndAllocateWorktree === undefined) {
    return buildFailedIsolationResult(
      identity,
      patmatError ?? "Unable to dismiss orphaned writer or close pane",
      patmatError,
    );
  }
  const isolated = await options.isolateAndAllocateWorktree({
    oldWorkspaceDir: options.target.workspaceDir,
    ...(options.target.ticketId !== undefined
      ? { ticketId: options.target.ticketId }
      : {}),
    fullName: identity.effectiveFullName,
  });
  if (!isolated.ok) {
    return buildFailedIsolationResult(identity, isolated.reason, patmatError);
  }
  if (!isNonEmptyString(isolated.newWorkspaceDir)) {
    return buildFailedIsolationResult(
      identity,
      "Worktree isolation returned an empty newWorkspaceDir",
      patmatError,
    );
  }
  return buildWorktreeIsolationSuccess(
    identity,
    options.target.workspaceDir,
    isolated.newWorkspaceDir,
    patmatError,
    isolatedAt,
  );
}

export async function isolateOrphanedWriter(
  options: IsolateOrphanedWriterOptions,
): Promise<WriterIsolationResult> {
  const identity = validateAndNormalizeInput(options);
  const isolatedAt =
    options.now !== undefined ? options.now() : new Date().toISOString();

  const reclaimRes = await resolveTransportReclaim(options, identity);
  if (reclaimRes !== undefined && reclaimRes.ok) {
    return mapTransportReclaimSuccess(
      reclaimRes,
      identity,
      options.target.workspaceDir,
      isolatedAt,
    );
  }
  const patmatError =
    reclaimRes !== undefined
      ? (reclaimRes.dismissError ?? reclaimRes.reason)
      : undefined;
  return runWorktreeIsolationFallback(
    options,
    identity,
    patmatError,
    isolatedAt,
  );
}
