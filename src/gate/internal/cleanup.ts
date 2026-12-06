import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { gitStatusPorcelainZ } from "../../adapters/live/runner.ts";
import { queryApprovedRoundEvidencePaths } from "../../ledger/ledger.ts";
import type { RunControlPlane } from "../../state/checkpoint.ts";
import type { RunStatePaths } from "../../state/paths.ts";
import type {
  BranchCleanupStatus,
  CleanupActionOutcome,
  MergeGateCandidate,
  PostMergeCleanupExecutor,
  PostMergeCleanupRequest,
  RegisteredWorktree,
  SafePostMergeCleanupCode,
  SafePostMergeCleanupResult,
  WorktreeCleanupStatus,
} from "../merge-gate.ts";

interface WorktreeDirtyInspection {
  readonly dirty: boolean;
  readonly entries: readonly string[];
}

function canonicalizePath(targetPath: string): string {
  const resolved = resolve(targetPath);
  return existsSync(resolved) ? realpathSync(resolved) : resolved;
}

function isWorktreeRegisteredToRun(
  runId: string,
  worktreePath: string,
  registered: readonly RegisteredWorktree[],
): boolean {
  const canonicalTarget = canonicalizePath(worktreePath);
  return registered.some(
    (entry) =>
      entry.runId === runId &&
      canonicalizePath(entry.worktreePath) === canonicalTarget,
  );
}

async function runRetryableAction(
  maxAttempts: number,
  action: () => CleanupActionOutcome | Promise<CleanupActionOutcome>,
): Promise<{
  readonly ok: boolean;
  readonly attempts: number;
  readonly error?: string;
}> {
  let lastError = "cleanup action failed";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const outcome = await action();
    if (outcome.ok) {
      return { ok: true, attempts: attempt };
    }
    lastError = outcome.error;
  }
  return { ok: false, attempts: maxAttempts, error: lastError };
}

async function executeBranchCleanupStep(
  branchName: string | undefined,
  executor: PostMergeCleanupExecutor,
  maxAttempts: number,
  errors: string[],
): Promise<{
  readonly status: BranchCleanupStatus;
  readonly deleted: boolean;
  readonly attempts: number;
}> {
  if (branchName === undefined) {
    return { status: "skipped_not_requested", deleted: false, attempts: 0 };
  }
  const outcome = await runRetryableAction(maxAttempts, () =>
    executor.deleteRemoteBranch(branchName),
  );
  if (outcome.ok) {
    return { status: "deleted", deleted: true, attempts: outcome.attempts };
  }
  errors.push(`branch(${branchName}): ${outcome.error}`);
  return { status: "failed", deleted: false, attempts: outcome.attempts };
}

interface WorktreeStepOutcome {
  readonly status: WorktreeCleanupStatus;
  readonly removed: boolean;
  readonly attempts: number;
  readonly dirtyEntries: readonly string[];
}

function inspectWorktreeCleanliness(
  worktreePath: string,
): WorktreeDirtyInspection {
  const res = gitStatusPorcelainZ(worktreePath);
  if (!res.ok) {
    return { dirty: true, entries: [`git status failed: ${res.error}`] };
  }
  return { dirty: res.entries.length > 0, entries: res.entries };
}

function skipWorktreeStep(
  status: WorktreeCleanupStatus,
  dirtyEntries: readonly string[] = [],
): WorktreeStepOutcome {
  return {
    status,
    removed: false,
    attempts: 0,
    dirtyEntries,
  };
}

async function executeWorktreeCleanupStep(
  controlPlane: RunControlPlane,
  runId: string,
  cleanup: PostMergeCleanupRequest,
  maxAttempts: number,
  errors: string[],
): Promise<WorktreeStepOutcome> {
  const worktreePath = cleanup.worktreePath;
  if (worktreePath === undefined) {
    return skipWorktreeStep("skipped_not_requested");
  }
  const registered = cleanup.registeredWorktrees ?? [];
  if (!isWorktreeRegisteredToRun(runId, worktreePath, registered)) {
    return skipWorktreeStep("skipped_unregistered");
  }
  if (!controlPlane.inspect.worktreeSafety([worktreePath]).safe) {
    return skipWorktreeStep("skipped_contains_state");
  }
  const dirtyCheck = inspectWorktreeCleanliness(worktreePath);
  if (dirtyCheck.dirty) {
    return skipWorktreeStep("skipped_dirty", dirtyCheck.entries);
  }
  const outcome = await runRetryableAction(maxAttempts, () =>
    cleanup.executor.removeWorktree(worktreePath),
  );
  if (outcome.ok) {
    return {
      status: "removed",
      removed: true,
      attempts: outcome.attempts,
      dirtyEntries: [],
    };
  }
  errors.push(`worktree(${worktreePath}): ${outcome.error}`);
  return {
    status: "failed",
    removed: false,
    attempts: outcome.attempts,
    dirtyEntries: [],
  };
}

function isReadableFile(filePath: string): boolean {
  if (!existsSync(filePath)) {
    return false;
  }
  readFileSync(filePath, "utf8");
  return true;
}

function verifyExternalArtifacts(
  paths: RunStatePaths,
  evidenceArtifactPaths: readonly string[],
): { readonly ledgerIntact: boolean; readonly evidenceIntact: boolean } {
  const ledgerIntact = isReadableFile(paths.ledgerFile);
  const evidenceIntact =
    existsSync(paths.evidenceDir) &&
    evidenceArtifactPaths.every((artifactPath) => isReadableFile(artifactPath));
  return { ledgerIntact, evidenceIntact };
}

function isProtectedWorktreeStatus(status: WorktreeCleanupStatus): boolean {
  return (
    status === "skipped_unregistered" ||
    status === "skipped_dirty" ||
    status === "skipped_contains_state"
  );
}

function classifyCleanupOutcome(
  branchStatus: BranchCleanupStatus,
  worktreeStatus: WorktreeCleanupStatus,
  ledgerIntact: boolean,
  evidenceIntact: boolean,
): {
  readonly ok: boolean;
  readonly code: SafePostMergeCleanupCode;
  readonly retryable: boolean;
} {
  if (branchStatus === "failed" || worktreeStatus === "failed") {
    return { ok: false, code: "cleanup_failed", retryable: true };
  }
  if (!ledgerIntact || !evidenceIntact) {
    return { ok: false, code: "artifacts_missing", retryable: false };
  }
  if (isProtectedWorktreeStatus(worktreeStatus)) {
    return { ok: true, code: "worktree_protected", retryable: false };
  }
  return { ok: true, code: "cleaned", retryable: false };
}

export async function runLandedPostMergeCleanup(params: {
  readonly controlPlane: RunControlPlane;
  readonly candidate: MergeGateCandidate;
  readonly cleanup: PostMergeCleanupRequest;
}): Promise<SafePostMergeCleanupResult> {
  const { controlPlane, candidate, cleanup } = params;
  const maxAttempts = cleanup.maxAttempts ?? 1;
  const errors: string[] = [];

  const evidenceArtifactPaths = queryApprovedRoundEvidencePaths(controlPlane, {
    ticketId: candidate.ticketId,
    round: candidate.round,
    headSha: candidate.expectedHeadSha,
  });

  const branchStep = await executeBranchCleanupStep(
    cleanup.branchName,
    cleanup.executor,
    maxAttempts,
    errors,
  );
  const worktreeStep = await executeWorktreeCleanupStep(
    controlPlane,
    candidate.runId,
    cleanup,
    maxAttempts,
    errors,
  );
  const artifacts = verifyExternalArtifacts(
    controlPlane.inspect.paths,
    evidenceArtifactPaths,
  );
  const summary = classifyCleanupOutcome(
    branchStep.status,
    worktreeStep.status,
    artifacts.ledgerIntact,
    artifacts.evidenceIntact,
  );

  return {
    ok: summary.ok,
    code: summary.code,
    retryable: summary.retryable,
    branchStatus: branchStep.status,
    branchDeleted: branchStep.deleted,
    branchAttempts: branchStep.attempts,
    worktreeStatus: worktreeStep.status,
    worktreeRemoved: worktreeStep.removed,
    worktreeAttempts: worktreeStep.attempts,
    dirtyEntries: worktreeStep.dirtyEntries,
    ledgerIntact: artifacts.ledgerIntact,
    evidenceIntact: artifacts.evidenceIntact,
    errors,
  };
}
