import type {
  BranchProtectionPolicy,
  CiCheckConclusion,
  CiCheckRun,
  MergeGateRemotePort,
  MergePrCommand,
  PullRequestSnapshot,
  RemoteMergeExecutionResult,
  RemotePrMergeStatus,
} from "../adapters/github.ts";
import { isValidGitSha } from "../domain/guards.ts";
import type { CircuitBreakerScope, RedLinePolicy } from "../domain/types.ts";
import {
  type RoundEvaluationResult,
  verifyMergeGateRelease,
} from "../ledger/ledger.ts";
import {
  type RunControlPlane,
  StaleLeaseEpochError,
} from "../state/checkpoint.ts";
import {
  buildIdempotencyKey,
  type MergePrPrecondition,
  type PendingIntentRecord,
  type RemoteArtifactRef,
  type RemoteReconcileProbeResult,
  type RemoteWriteExecutionOutcome,
} from "../state/intents.ts";
import { runLandedPostMergeCleanup } from "./internal/cleanup.ts";
import { parseMergeGateCliPayload } from "./internal/cli-payload.ts";
import {
  type AbsoluteHumanRule,
  type ChangesetFile,
  evaluateRedLines,
  type RedLineEvaluationResult,
  type SpecRedLineAuthorization,
} from "./redline.ts";

export { parseMergeGateCliPayload };

export type {
  BranchProtectionPolicy,
  CiCheckConclusion,
  CiCheckRun,
  MergePrCommand,
  PullRequestSnapshot,
  RemoteMergeExecutionResult,
  RemotePrMergeStatus,
};

export type MergeGateRemoteAdapter = MergeGateRemotePort;

export type CiMode = "required_checks" | "none";

export interface CiGateConfig {
  readonly mode: CiMode;
  readonly requiredChecks?: readonly string[];
  readonly noCiAccepted?: boolean;
  readonly noCiReason?: string;
}

export interface CircuitBreakerSignal {
  readonly active: boolean;
  readonly scope: CircuitBreakerScope;
  readonly ticketId?: string;
  readonly reason: string;
}

export interface MergeGateCandidate {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly expectedHeadSha: string;
  readonly expectedBaseBranch: string;
  readonly expectedBaseRefOid: string;
}

export interface MergeGateRedLineInput {
  readonly policy: RedLinePolicy;
  readonly changeset: readonly ChangesetFile[];
  readonly specAuthorization?: SpecRedLineAuthorization;
  readonly absoluteHumanRules?: readonly AbsoluteHumanRule[];
}

export interface EvaluateMergeGateInput {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly candidate: MergeGateCandidate;
  readonly pr: PullRequestSnapshot;
  readonly ci: CiGateConfig;
  readonly redLine: MergeGateRedLineInput;
  readonly circuitBreakers?: readonly CircuitBreakerSignal[];
}

export type MergeGateRejectionCode =
  | "run_id_mismatch"
  | "stale_lease_epoch"
  | "checkpoint_not_running"
  | "circuit_breaker_active"
  | "red_line_blocked"
  | "head_sha_changed"
  | "ledger_round_not_found"
  | "ledger_round_superseded"
  | "ledger_head_sha_mismatch"
  | "ledger_base_ref_mismatch"
  | "ledger_missing_seat"
  | "ledger_seat_failed"
  | "ledger_contradictory_verdict"
  | "base_branch_mismatch"
  | "base_ref_drifted"
  | "pr_not_open"
  | "merge_conflict"
  | "ci_checks_empty"
  | "ci_untrusted_source"
  | "ci_missing_required_check"
  | "ci_check_skipped"
  | "ci_check_not_green"
  | "no_ci_acceptance_required"
  | "no_ci_verifier_evidence_missing"
  | "external_approval_required";

export interface MergeGateRejection {
  readonly allowed: false;
  readonly code: MergeGateRejectionCode;
  readonly reason: string;
  readonly routeToHumanQueue?: boolean;
  readonly redLine?: RedLineEvaluationResult;
  readonly ledgerEvaluation?: RoundEvaluationResult;
}

export interface MergeGateApproval {
  readonly allowed: true;
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly baseRefOid: string;
  readonly leaseEpoch: number;
  readonly ledgerEvaluation: RoundEvaluationResult;
  readonly redLine: RedLineEvaluationResult;
  readonly ciMode: CiMode;
}

export type EvaluateMergeGateResult = MergeGateApproval | MergeGateRejection;

const MERGE_GATE_LOCK_HOLDER = "merge-gate";

function rejectGate(
  code: MergeGateRejectionCode,
  reason: string,
  extra?: {
    readonly routeToHumanQueue?: boolean;
    readonly redLine?: RedLineEvaluationResult;
    readonly ledgerEvaluation?: RoundEvaluationResult;
  },
): MergeGateRejection {
  return {
    allowed: false,
    code,
    reason,
    ...(extra?.routeToHumanQueue !== undefined
      ? { routeToHumanQueue: extra.routeToHumanQueue }
      : {}),
    ...(extra?.redLine !== undefined ? { redLine: extra.redLine } : {}),
    ...(extra?.ledgerEvaluation !== undefined
      ? { ledgerEvaluation: extra.ledgerEvaluation }
      : {}),
  };
}

function mapStaleLeaseError(
  error: StaleLeaseEpochError,
  expectedRunId: string,
): MergeGateRejection {
  if (error.runId !== expectedRunId) {
    return rejectGate(
      "run_id_mismatch",
      `Checkpoint runId "${error.runId}" does not match candidate runId "${expectedRunId}"`,
    );
  }
  return rejectGate(
    "stale_lease_epoch",
    `Stale Lease Epoch: expected ${error.expectedEpoch}, active checkpoint is ${error.actualEpoch}`,
  );
}

function checkLeaseAndCheckpoint(
  controlPlane: RunControlPlane,
  expectedEpoch: number,
  expectedRunId: string,
  holderId = MERGE_GATE_LOCK_HOLDER,
): MergeGateRejection | undefined {
  try {
    const activeCheck = controlPlane.lease(expectedEpoch, holderId).checkActive();
    const checkpoint = activeCheck.checkpoint;
    if (checkpoint.runId !== expectedRunId) {
      return rejectGate(
        "run_id_mismatch",
        `Checkpoint runId "${checkpoint.runId}" does not match candidate runId "${expectedRunId}"`,
      );
    }
    if (!activeCheck.active) {
      return rejectGate(
        "checkpoint_not_running",
        `Run checkpoint status is "${activeCheck.status}"; merge requires status "running"`,
      );
    }
    return undefined;
  } catch (error) {
    if (error instanceof StaleLeaseEpochError) {
      return mapStaleLeaseError(error, expectedRunId);
    }
    throw error;
  }
}

function isBlockingBreaker(
  breaker: CircuitBreakerSignal,
  ticketId: string,
): boolean {
  if (!breaker.active) {
    return false;
  }
  if (breaker.scope === "run") {
    return true;
  }
  return (
    breaker.scope === "ticket" &&
    (breaker.ticketId === undefined || breaker.ticketId === ticketId)
  );
}

function checkCircuitBreakers(
  breakers: readonly CircuitBreakerSignal[] | undefined,
  ticketId: string,
): MergeGateRejection | undefined {
  if (breakers === undefined) {
    return undefined;
  }
  const active = breakers.find((breaker) => isBlockingBreaker(breaker, ticketId));
  if (active !== undefined) {
    return rejectGate(
      "circuit_breaker_active",
      `Active ${active.scope} Circuit Breaker blocks merge: ${active.reason}`,
    );
  }
  return undefined;
}

function checkLedgerRound(
  controlPlane: RunControlPlane,
  candidate: MergeGateCandidate,
  prHeadSha: string,
):
  | {
      readonly ok: true;
      readonly hasCompleteVerifierEvidence: boolean;
      readonly evaluation: RoundEvaluationResult;
    }
  | { readonly ok: false; readonly rejection: MergeGateRejection } {
  if (prHeadSha !== candidate.expectedHeadSha) {
    return {
      ok: false,
      rejection: rejectGate(
        "head_sha_changed",
        `PR HEAD "${prHeadSha}" does not match expected candidate SHA "${candidate.expectedHeadSha}"`,
      ),
    };
  }

  const verified = verifyMergeGateRelease(controlPlane, {
    runId: candidate.runId,
    ticketId: candidate.ticketId,
    round: candidate.round,
    headSha: prHeadSha,
    baseRefOid: candidate.expectedBaseRefOid,
  });
  if (!verified.ok) {
    return {
      ok: false,
      rejection: rejectGate(
        verified.code,
        verified.reason,
        verified.evaluation !== undefined
          ? { ledgerEvaluation: verified.evaluation }
          : undefined,
      ),
    };
  }

  return {
    ok: true,
    hasCompleteVerifierEvidence: verified.hasCompleteVerifierEvidence,
    evaluation: verified.evaluation,
  };
}

function checkBaseAndMergeability(
  candidate: MergeGateCandidate,
  pr: PullRequestSnapshot,
): MergeGateRejection | undefined {
  if (pr.baseBranch !== candidate.expectedBaseBranch) {
    return rejectGate(
      "base_branch_mismatch",
      `PR base branch "${pr.baseBranch}" does not match expected "${candidate.expectedBaseBranch}"`,
    );
  }
  if (pr.baseRefOid !== candidate.expectedBaseRefOid) {
    return rejectGate(
      "base_ref_drifted",
      `Target base branch OID drifted from "${candidate.expectedBaseRefOid}" to "${pr.baseRefOid}"`,
    );
  }
  if (pr.state !== "OPEN") {
    return rejectGate(
      "pr_not_open",
      `PR #${pr.prNumber} state is "${pr.state}"; pre-merge requires "OPEN"`,
    );
  }
  if (!pr.mergeable) {
    return rejectGate(
      "merge_conflict",
      `PR #${pr.prNumber} is not mergeable due to merge conflicts`,
      { routeToHumanQueue: true },
    );
  }
  return undefined;
}

function evaluateCheckRuns(
  checks: readonly CiCheckRun[],
): MergeGateRejection | undefined {
  const untrusted = checks.find((check) => !check.trustedSource);
  if (untrusted !== undefined) {
    return rejectGate(
      "ci_untrusted_source",
      `CI check "${untrusted.name}" originates from an untrusted source`,
    );
  }
  const skipped = checks.find((check) => check.conclusion === "skipped");
  if (skipped !== undefined) {
    return rejectGate(
      "ci_check_skipped",
      `Required CI check "${skipped.name}" was marked skipped and cannot be treated as green`,
    );
  }
  const notGreen = checks.find(
    (check) => check.conclusion !== "success" && check.conclusion !== "pass",
  );
  if (notGreen !== undefined) {
    return rejectGate(
      "ci_check_not_green",
      `CI check "${notGreen.name}" has non-green conclusion "${notGreen.conclusion}"`,
    );
  }
  return undefined;
}

function checkRequiredCiNames(
  requiredChecks: readonly string[],
  checks: readonly CiCheckRun[],
): MergeGateRejection | undefined {
  for (const requiredName of requiredChecks) {
    const matching = checks.filter((check) => check.name === requiredName);
    if (matching.length === 0) {
      return rejectGate(
        "ci_missing_required_check",
        `Required CI check "${requiredName}" is missing`,
      );
    }
    const matchError = evaluateCheckRuns(matching);
    if (matchError !== undefined) {
      return matchError;
    }
  }
  return undefined;
}

function checkCiGate(
  ci: CiGateConfig,
  checks: readonly CiCheckRun[],
  hasCompleteVerifierEvidence: boolean,
): MergeGateRejection | undefined {
  if (ci.mode === "none") {
    if (ci.noCiAccepted !== true) {
      return rejectGate(
        "no_ci_acceptance_required",
        'ciMode "none" requires explicit noCiAccepted: true configuration',
      );
    }
    if (!hasCompleteVerifierEvidence) {
      return rejectGate(
        "no_ci_verifier_evidence_missing",
        'ciMode "none" requires verified Verifier PASS evidence in local Run Ledger',
      );
    }
    return undefined;
  }

  if (checks.length === 0) {
    return rejectGate(
      "ci_checks_empty",
      "CI checks array is empty; empty checks cannot be treated as green in standard CI mode",
    );
  }

  if (ci.requiredChecks !== undefined && ci.requiredChecks.length > 0) {
    return checkRequiredCiNames(ci.requiredChecks, checks);
  }

  return evaluateCheckRuns(checks);
}

function checkBranchProtectionCeiling(
  pr: PullRequestSnapshot,
): MergeGateRejection | undefined {
  const protection = pr.branchProtection;
  if (protection === undefined) {
    return undefined;
  }
  const requiredCount = protection.requiredApprovals;
  if (requiredCount > 0 && protection.hasDedicatedApprovalBot !== true) {
    return rejectGate(
      "external_approval_required",
      `Target branch "${pr.baseBranch}" requires ${requiredCount} external approving review(s) without a dedicated approver bot/GitHub App; route verified PR #${pr.prNumber} to Human Queue`,
      { routeToHumanQueue: true },
    );
  }
  return undefined;
}

function runPreMergeRedLine(
  redLine: MergeGateRedLineInput,
): RedLineEvaluationResult {
  return evaluateRedLines({
    checkpoint: "pre_merge",
    policy: redLine.policy,
    changeset: redLine.changeset,
    ...(redLine.specAuthorization !== undefined
      ? { specAuthorization: redLine.specAuthorization }
      : {}),
    ...(redLine.absoluteHumanRules !== undefined
      ? { absoluteHumanRules: redLine.absoluteHumanRules }
      : {}),
  });
}

export function evaluateMergeGate(
  input: EvaluateMergeGateInput,
): EvaluateMergeGateResult {
  const leaseError = checkLeaseAndCheckpoint(
    input.controlPlane,
    input.expectedEpoch,
    input.candidate.runId,
  );
  if (leaseError !== undefined) {
    return leaseError;
  }

  const breakerError = checkCircuitBreakers(
    input.circuitBreakers,
    input.candidate.ticketId,
  );
  if (breakerError !== undefined) {
    return breakerError;
  }

  const redLineResult = runPreMergeRedLine(input.redLine);
  if (!redLineResult.allowed) {
    return rejectGate("red_line_blocked", redLineResult.summary, {
      redLine: redLineResult,
    });
  }

  const ledgerCheck = checkLedgerRound(
    input.controlPlane,
    input.candidate,
    input.pr.headSha,
  );
  if (!ledgerCheck.ok) {
    return ledgerCheck.rejection;
  }

  const prError = checkBaseAndMergeability(input.candidate, input.pr);
  if (prError !== undefined) {
    return prError;
  }

  const ciError = checkCiGate(
    input.ci,
    input.pr.checks,
    ledgerCheck.hasCompleteVerifierEvidence,
  );
  if (ciError !== undefined) {
    return ciError;
  }

  const branchProtectionError = checkBranchProtectionCeiling(input.pr);
  if (branchProtectionError !== undefined) {
    return branchProtectionError;
  }

  return {
    allowed: true,
    runId: input.candidate.runId,
    ticketId: input.candidate.ticketId,
    round: input.candidate.round,
    prNumber: input.pr.prNumber,
    headSha: input.pr.headSha,
    baseBranch: input.pr.baseBranch,
    baseRefOid: input.pr.baseRefOid,
    leaseEpoch: input.expectedEpoch,
    ledgerEvaluation: ledgerCheck.evaluation,
    redLine: redLineResult,
    ciMode: input.ci.mode,
  };
}

export interface RegisteredWorktree {
  readonly runId: string;
  readonly worktreePath: string;
  readonly ticketId?: string;
}

export type CleanupActionOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export interface PostMergeCleanupExecutor {
  deleteRemoteBranch(
    branchName: string,
  ): CleanupActionOutcome | Promise<CleanupActionOutcome>;
  removeWorktree(
    worktreePath: string,
  ): CleanupActionOutcome | Promise<CleanupActionOutcome>;
}

export interface PostMergeCleanupRequest {
  readonly branchName?: string;
  readonly worktreePath?: string;
  readonly registeredWorktrees?: readonly RegisteredWorktree[];
  readonly executor: PostMergeCleanupExecutor;
  readonly maxAttempts?: number;
}

export type BranchCleanupStatus =
  | "deleted"
  | "skipped_unverified"
  | "skipped_not_requested"
  | "failed";

export type WorktreeCleanupStatus =
  | "removed"
  | "skipped_unverified"
  | "skipped_not_requested"
  | "skipped_unregistered"
  | "skipped_dirty"
  | "skipped_contains_state"
  | "failed";

export type SafePostMergeCleanupCode =
  | "cleaned"
  | "worktree_protected"
  | "merge_not_verified"
  | "cleanup_failed"
  | "artifacts_missing";

export interface SafePostMergeCleanupResult {
  readonly ok: boolean;
  readonly code: SafePostMergeCleanupCode;
  readonly retryable: boolean;
  readonly branchStatus: BranchCleanupStatus;
  readonly branchDeleted: boolean;
  readonly branchAttempts: number;
  readonly worktreeStatus: WorktreeCleanupStatus;
  readonly worktreeRemoved: boolean;
  readonly worktreeAttempts: number;
  readonly dirtyEntries: readonly string[];
  readonly ledgerIntact: boolean;
  readonly evidenceIntact: boolean;
  readonly errors: readonly string[];
}

export interface LandVerifiedPullRequestInput {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly prNumber: number;
  readonly candidate: MergeGateCandidate;
  readonly ci: CiGateConfig;
  readonly redLine: MergeGateRedLineInput;
  readonly circuitBreakers?: readonly CircuitBreakerSignal[];
  readonly remote: MergeGateRemotePort;
  readonly maxPolls?: number;
  readonly pollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly cleanup?: PostMergeCleanupRequest;
}

export type LandVerifiedPullRequestResult =
  | {
      readonly status: "merged";
      readonly landed: true;
      readonly unlockDownstream: true;
      readonly safeToCleanup: true;
      readonly runId: string;
      readonly ticketId: string;
      readonly prNumber: number;
      readonly headSha: string;
      readonly baseBranch: string;
      readonly landedSha: string;
      readonly idempotencyKey: string;
      readonly intentOutcome: "executed" | "reused" | "reconciled";
      readonly polls: number;
      readonly cleanup?: SafePostMergeCleanupResult;
    }
  | {
      readonly status: "queued";
      readonly landed: false;
      readonly unlockDownstream: false;
      readonly safeToCleanup: false;
      readonly runId: string;
      readonly ticketId: string;
      readonly prNumber: number;
      readonly headSha: string;
      readonly idempotencyKey: string;
      readonly polls: number;
      readonly reason: string;
    }
  | {
      readonly status: "rejected";
      readonly landed: false;
      readonly unlockDownstream: false;
      readonly safeToCleanup: false;
      readonly runId: string;
      readonly ticketId: string;
      readonly prNumber: number;
      readonly code: MergeGateRejectionCode | "pr_not_found";
      readonly reason: string;
      readonly gate?: MergeGateRejection;
      readonly idempotencyKey: string;
    }
  | {
      readonly status:
        | "merge_failed"
        | "dequeued"
        | "closed_unmerged"
        | "not_merged"
        | "base_branch_mismatch"
        | "head_sha_mismatch"
        | "missing_landed_sha"
        | "pr_not_found";
      readonly landed: false;
      readonly unlockDownstream: false;
      readonly safeToCleanup: false;
      readonly runId: string;
      readonly ticketId: string;
      readonly prNumber: number;
      readonly headSha: string;
      readonly idempotencyKey: string;
      readonly polls: number;
      readonly reason: string;
    };

export interface MergeGateCliPayload {
  readonly expectedEpoch: number;
  readonly candidate: MergeGateCandidate;
  readonly pr: PullRequestSnapshot;
  readonly ci: CiGateConfig;
  readonly redLine: MergeGateRedLineInput;
  readonly circuitBreakers?: readonly CircuitBreakerSignal[];
  readonly trustedCheckSources?: readonly string[];
}

type MergePrRemoteRef = Extract<
  RemoteArtifactRef,
  { readonly kind: "merge_pr" }
>;

type LandingFailureStatus = Extract<
  LandVerifiedPullRequestResult,
  { readonly polls: number; readonly landed: false }
>["status"];

type MergeIntentResolution =
  | { readonly landed: true; readonly mergeCommitSha: string }
  | { readonly landed: false; readonly reason: string };

type ExecuteRemoteRejectionCause =
  | { readonly kind: "pr_not_found"; readonly reason: string }
  | { readonly kind: "gate"; readonly gate: MergeGateRejection }
  | { readonly kind: "remote_error"; readonly error: string };

function assertBoundedInteger(name: string, value: number, min: number): number {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(
      `Invalid landVerifiedPullRequest ${name} (${String(value)}): expected an integer >= ${String(min)}`,
    );
  }
  return value;
}

function resolveLandingPollingBounds(input: LandVerifiedPullRequestInput): {
  readonly maxPolls: number;
  readonly pollIntervalMs: number;
} {
  const maxPolls = assertBoundedInteger("maxPolls", input.maxPolls ?? 5, 1);
  const pollIntervalMs = assertBoundedInteger(
    "pollIntervalMs",
    input.pollIntervalMs ?? 0,
    0,
  );
  if (input.cleanup?.maxAttempts !== undefined) {
    assertBoundedInteger("cleanup.maxAttempts", input.cleanup.maxAttempts, 1);
  }
  return { maxPolls, pollIntervalMs };
}

function buildMergePrecondition(
  prNumber: number,
  candidate: MergeGateCandidate,
): MergePrPrecondition {
  return {
    kind: "merge_pr",
    ticketId: candidate.ticketId,
    prNumber,
    matchHeadCommit: candidate.expectedHeadSha,
    baseBranch: candidate.expectedBaseBranch,
    expectedBaseSha: candidate.expectedBaseRefOid,
  };
}

function buildLandingRejected(
  input: LandVerifiedPullRequestInput,
  idempotencyKey: string,
  code: MergeGateRejectionCode | "pr_not_found",
  reason: string,
  gate?: MergeGateRejection,
): LandVerifiedPullRequestResult {
  return {
    status: "rejected",
    landed: false,
    unlockDownstream: false,
    safeToCleanup: false,
    runId: input.candidate.runId,
    ticketId: input.candidate.ticketId,
    prNumber: input.prNumber,
    code,
    reason,
    ...(gate !== undefined ? { gate } : {}),
    idempotencyKey,
  };
}

function buildLandingFailure(
  input: LandVerifiedPullRequestInput,
  idempotencyKey: string,
  status: LandingFailureStatus,
  polls: number,
  reason: string,
): LandVerifiedPullRequestResult {
  return {
    status,
    landed: false,
    unlockDownstream: false,
    safeToCleanup: false,
    runId: input.candidate.runId,
    ticketId: input.candidate.ticketId,
    prNumber: input.prNumber,
    headSha: input.candidate.expectedHeadSha,
    idempotencyKey,
    polls,
    reason,
  };
}

async function finalizeMergedLanding(
  input: LandVerifiedPullRequestInput,
  idempotencyKey: string,
  baseBranch: string,
  landedSha: string,
  intentOutcome: "executed" | "reused" | "reconciled",
  polls: number,
): Promise<LandVerifiedPullRequestResult> {
  const cleanup =
    input.cleanup !== undefined
      ? await runLandedPostMergeCleanup({
          controlPlane: input.controlPlane,
          candidate: input.candidate,
          cleanup: input.cleanup,
        })
      : undefined;

  return {
    status: "merged",
    landed: true,
    unlockDownstream: true,
    safeToCleanup: true,
    runId: input.candidate.runId,
    ticketId: input.candidate.ticketId,
    prNumber: input.prNumber,
    headSha: input.candidate.expectedHeadSha,
    baseBranch,
    landedSha,
    idempotencyKey,
    intentOutcome,
    polls,
    ...(cleanup !== undefined ? { cleanup } : {}),
  };
}

function probePendingMerge(
  prNumber: number,
  resolution: MergeIntentResolution,
): RemoteReconcileProbeResult {
  if (resolution.landed) {
    return {
      found: true,
      remoteRef: {
        kind: "merge_pr",
        prNumber,
        mergeCommitSha: resolution.mergeCommitSha,
        state: "MERGED",
      },
    };
  }
  return {
    found: false,
    reason: resolution.reason,
  };
}

function isPendingMergeForPr(
  entry: PendingIntentRecord,
  prNumber: number,
  expectedHeadSha: string,
): boolean {
  return (
    entry.precondition.kind === "merge_pr" &&
    entry.precondition.prNumber === prNumber &&
    entry.precondition.matchHeadCommit === expectedHeadSha
  );
}

async function settleSpecificMergeIntent(
  input: LandVerifiedPullRequestInput,
  holderId: string,
  idempotencyKey: string,
  resolution: MergeIntentResolution,
): Promise<void> {
  await input.controlPlane.lifecycle.reconcilePendingIntents({
    expectedEpoch: input.expectedEpoch,
    holderId,
    filter: (entry) => entry.idempotencyKey === idempotencyKey,
    reconciler: {
      probe: () => probePendingMerge(input.prNumber, resolution),
    },
  });
}

async function settlePrMergeIntents(
  input: LandVerifiedPullRequestInput,
  holderId: string,
  resolution: MergeIntentResolution,
): Promise<void> {
  await input.controlPlane.lifecycle.reconcilePendingIntents({
    expectedEpoch: input.expectedEpoch,
    holderId,
    filter: (entry) =>
      isPendingMergeForPr(
        entry,
        input.prNumber,
        input.candidate.expectedHeadSha,
      ),
    reconciler: {
      probe: () => probePendingMerge(input.prNumber, resolution),
    },
  });
}

async function probeRemoteMergeStatusSafe(
  remote: MergeGateRemotePort,
  prNumber: number,
): Promise<RemotePrMergeStatus | undefined> {
  try {
    return await remote.getMergeStatus(prNumber);
  } catch {
    return undefined;
  }
}

function mapMergeResultToRemoteOutcome(
  prNumber: number,
  mergeResult: RemoteMergeExecutionResult,
  setRemoteError: (error: string) => void,
): RemoteWriteExecutionOutcome<MergePrRemoteRef> {
  if (!mergeResult.ok) {
    setRemoteError(mergeResult.error);
    return { kind: "rejected", reason: mergeResult.error };
  }
  if (mergeResult.state === "QUEUED") {
    return { kind: "queued" };
  }
  return {
    kind: "committed",
    remoteRef: {
      kind: "merge_pr",
      prNumber,
      mergeCommitSha: mergeResult.mergeCommitSha,
      state: "MERGED",
    },
  };
}

async function settleRejectedMergedStatus(
  input: LandVerifiedPullRequestInput,
  holderId: string,
  idempotencyKey: string,
  remoteStatus: RemotePrMergeStatus,
  remoteError: string,
): Promise<LandVerifiedPullRequestResult> {
  if (remoteStatus.headSha !== input.candidate.expectedHeadSha) {
    await settleSpecificMergeIntent(input, holderId, idempotencyKey, {
      landed: false,
      reason: `Merge rejected; PR #${input.prNumber} merged different head "${remoteStatus.headSha}": ${remoteError}`,
    });
    return buildLandingFailure(
      input,
      idempotencyKey,
      "merge_failed",
      1,
      remoteError,
    );
  }
  if (
    remoteStatus.baseBranch === input.candidate.expectedBaseBranch &&
    isValidGitSha(remoteStatus.mergeCommitSha)
  ) {
    await settleSpecificMergeIntent(input, holderId, idempotencyKey, {
      landed: true,
      mergeCommitSha: remoteStatus.mergeCommitSha,
    });
    return finalizeMergedLanding(
      input,
      idempotencyKey,
      remoteStatus.baseBranch,
      remoteStatus.mergeCommitSha,
      "reconciled",
      1,
    );
  }
  return buildLandingFailure(
    input,
    idempotencyKey,
    "merge_failed",
    1,
    remoteError,
  );
}

async function handleMergeExecutionRejected(
  input: LandVerifiedPullRequestInput,
  holderId: string,
  idempotencyKey: string,
  remoteError: string,
): Promise<LandVerifiedPullRequestResult> {
  const remoteStatus = await probeRemoteMergeStatusSafe(
    input.remote,
    input.prNumber,
  );
  if (remoteStatus === undefined || remoteStatus.state === "QUEUED") {
    return buildLandingFailure(
      input,
      idempotencyKey,
      "merge_failed",
      1,
      remoteError,
    );
  }
  if (remoteStatus.state === "MERGED") {
    return settleRejectedMergedStatus(
      input,
      holderId,
      idempotencyKey,
      remoteStatus,
      remoteError,
    );
  }
  await settleSpecificMergeIntent(input, holderId, idempotencyKey, {
    landed: false,
    reason: `Merge rejected while PR #${input.prNumber} remained ${remoteStatus.state}: ${remoteError}`,
  });
  return buildLandingFailure(
    input,
    idempotencyKey,
    "merge_failed",
    1,
    remoteError,
  );
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function maybePauseBeforeNextPoll(
  poll: number,
  maxPolls: number,
  pollIntervalMs: number,
  sleep: ((ms: number) => Promise<void>) | undefined,
): Promise<void> {
  if (poll < maxPolls && pollIntervalMs > 0) {
    const pause = sleep !== undefined ? sleep : defaultSleep;
    await pause(pollIntervalMs);
  }
}

async function evaluateMergedRemoteStatus(
  input: LandVerifiedPullRequestInput,
  holderId: string,
  idempotencyKey: string,
  remoteStatus: RemotePrMergeStatus,
  intentOutcome: "executed" | "reused" | "reconciled",
  polls: number,
): Promise<LandVerifiedPullRequestResult> {
  if (remoteStatus.baseBranch !== input.candidate.expectedBaseBranch) {
    return buildLandingFailure(
      input,
      idempotencyKey,
      "base_branch_mismatch",
      polls,
      `PR #${input.prNumber} merged into "${remoteStatus.baseBranch}" instead of expected "${input.candidate.expectedBaseBranch}"`,
    );
  }
  if (remoteStatus.headSha !== input.candidate.expectedHeadSha) {
    return buildLandingFailure(
      input,
      idempotencyKey,
      "head_sha_mismatch",
      polls,
      `PR #${input.prNumber} merged head SHA "${remoteStatus.headSha}" instead of expected "${input.candidate.expectedHeadSha}"`,
    );
  }
  if (!isValidGitSha(remoteStatus.mergeCommitSha)) {
    return buildLandingFailure(
      input,
      idempotencyKey,
      "missing_landed_sha",
      polls,
      `PR #${input.prNumber} reported MERGED without a valid landed mergeCommitSha`,
    );
  }
  await settlePrMergeIntents(input, holderId, {
    landed: true,
    mergeCommitSha: remoteStatus.mergeCommitSha,
  });
  return finalizeMergedLanding(
    input,
    idempotencyKey,
    remoteStatus.baseBranch,
    remoteStatus.mergeCommitSha,
    intentOutcome,
    polls,
  );
}

type MergeStatusStep =
  | { readonly done: true; readonly result: LandVerifiedPullRequestResult }
  | { readonly done: false; readonly pendingState: "OPEN" | "QUEUED" };

async function evaluateMergeStatusStep(
  input: LandVerifiedPullRequestInput,
  holderId: string,
  idempotencyKey: string,
  remoteStatus: RemotePrMergeStatus,
  intentOutcome: "executed" | "reused" | "reconciled",
  poll: number,
): Promise<MergeStatusStep> {
  if (remoteStatus.state === "MERGED") {
    return {
      done: true,
      result: await evaluateMergedRemoteStatus(
        input,
        holderId,
        idempotencyKey,
        remoteStatus,
        intentOutcome,
        poll,
      ),
    };
  }
  if (remoteStatus.state === "DEQUEUED") {
    const reason =
      remoteStatus.dequeueReason !== undefined
        ? remoteStatus.dequeueReason
        : `PR #${input.prNumber} was dequeued from Merge Queue`;
    await settlePrMergeIntents(input, holderId, { landed: false, reason });
    return {
      done: true,
      result: buildLandingFailure(input, idempotencyKey, "dequeued", poll, reason),
    };
  }
  if (remoteStatus.state === "CLOSED") {
    const reason = `PR #${input.prNumber} closed without merging`;
    await settlePrMergeIntents(input, holderId, { landed: false, reason });
    return {
      done: true,
      result: buildLandingFailure(
        input,
        idempotencyKey,
        "closed_unmerged",
        poll,
        reason,
      ),
    };
  }
  return { done: false, pendingState: remoteStatus.state };
}

async function reconcileAndVerifyLanding(
  input: LandVerifiedPullRequestInput,
  holderId: string,
  idempotencyKey: string,
  intentOutcome: "executed" | "reused" | "reconciled",
  bounds: { readonly maxPolls: number; readonly pollIntervalMs: number },
): Promise<LandVerifiedPullRequestResult> {
  let lastState: "OPEN" | "QUEUED" | undefined;

  for (let poll = 1; poll <= bounds.maxPolls; poll += 1) {
    const remoteStatus = await input.remote.getMergeStatus(input.prNumber);
    if (remoteStatus === undefined) {
      return buildLandingFailure(
        input,
        idempotencyKey,
        "pr_not_found",
        poll,
        `PR #${input.prNumber} was not found during remote reconciliation`,
      );
    }
    const step = await evaluateMergeStatusStep(
      input,
      holderId,
      idempotencyKey,
      remoteStatus,
      intentOutcome,
      poll,
    );
    if (step.done) {
      return step.result;
    }
    lastState = step.pendingState;
    await maybePauseBeforeNextPoll(
      poll,
      bounds.maxPolls,
      bounds.pollIntervalMs,
      input.sleep,
    );
  }

  if (lastState === "QUEUED") {
    return buildLandingFailure(
      input,
      idempotencyKey,
      "queued",
      bounds.maxPolls,
      `PR #${input.prNumber} is still QUEUED in Merge Queue; downstream remains locked`,
    );
  }
  const openReason = `PR #${input.prNumber} remained OPEN after ${bounds.maxPolls} reconciliation poll(s)`;
  if (lastState === "OPEN") {
    await settlePrMergeIntents(input, holderId, {
      landed: false,
      reason: openReason,
    });
  }
  return buildLandingFailure(
    input,
    idempotencyKey,
    "not_merged",
    bounds.maxPolls,
    openReason,
  );
}

async function runLeaseFencedMergeRemote(
  input: LandVerifiedPullRequestInput,
  pendingIntentKey: string,
  setCause: (cause: ExecuteRemoteRejectionCause) => void,
): Promise<RemoteWriteExecutionOutcome<MergePrRemoteRef>> {
  const pr = await input.remote.getPullRequest(input.prNumber);
  if (pr === undefined) {
    const reason = `PR #${input.prNumber} was not found on remote`;
    setCause({ kind: "pr_not_found", reason });
    return { kind: "rejected", reason, abortReason: `pr_not_found: ${reason}` };
  }

  const gate = evaluateMergeGate({
    controlPlane: input.controlPlane,
    expectedEpoch: input.expectedEpoch,
    candidate: input.candidate,
    pr,
    ci: input.ci,
    redLine: input.redLine,
    ...(input.circuitBreakers !== undefined
      ? { circuitBreakers: input.circuitBreakers }
      : {}),
  });
  if (!gate.allowed) {
    setCause({ kind: "gate", gate });
    return {
      kind: "rejected",
      reason: gate.reason,
      abortReason: `${gate.code}: ${gate.reason}`,
    };
  }

  const mergeRes = await input.remote.mergePullRequest({
    prNumber: input.prNumber,
    method: "squash",
    matchHeadCommit: gate.headSha,
    idempotencyKey: pendingIntentKey,
  });
  return mapMergeResultToRemoteOutcome(input.prNumber, mergeRes, (error) => {
    setCause({ kind: "remote_error", error });
  });
}

function mapRejectedWriteResult(
  input: LandVerifiedPullRequestInput,
  holderId: string,
  idempotencyKey: string,
  cause: ExecuteRemoteRejectionCause | undefined,
  fallbackReason: string,
): Promise<LandVerifiedPullRequestResult> | LandVerifiedPullRequestResult {
  if (cause?.kind === "pr_not_found") {
    return buildLandingRejected(
      input,
      idempotencyKey,
      "pr_not_found",
      cause.reason,
    );
  }
  if (cause?.kind === "gate") {
    return buildLandingRejected(
      input,
      idempotencyKey,
      cause.gate.code,
      cause.gate.reason,
      cause.gate,
    );
  }
  const remoteError =
    cause?.kind === "remote_error" ? cause.error : fallbackReason;
  return handleMergeExecutionRejected(
    input,
    holderId,
    idempotencyKey,
    remoteError,
  );
}

function resolveIntentOutcome(
  outcome: "executed" | "reused" | "queued" | "pending_unreconciled",
): "executed" | "reused" | "reconciled" {
  if (outcome === "executed" || outcome === "reused") {
    return outcome;
  }
  return "reconciled";
}

async function executeAndReconcileLanding(
  input: LandVerifiedPullRequestInput,
  holderId: string,
  precondition: MergePrPrecondition,
  idempotencyKey: string,
  bounds: { readonly maxPolls: number; readonly pollIntervalMs: number },
): Promise<LandVerifiedPullRequestResult> {
  let rejectionCause: ExecuteRemoteRejectionCause | undefined;
  const writeResult = await input.controlPlane
    .lease(input.expectedEpoch, holderId)
    .executeExternalWrite<"merge_pr">({
      precondition,
      executeRemote: (pendingIntent) =>
        runLeaseFencedMergeRemote(
          input,
          pendingIntent.idempotencyKey,
          (cause) => {
            rejectionCause = cause;
          },
        ),
    });

  if (!writeResult.active) {
    return buildLandingRejected(
      input,
      idempotencyKey,
      "checkpoint_not_running",
      writeResult.reason,
    );
  }

  if (writeResult.outcome === "rejected") {
    return mapRejectedWriteResult(
      input,
      holderId,
      idempotencyKey,
      rejectionCause,
      writeResult.reason,
    );
  }

  return reconcileAndVerifyLanding(
    input,
    holderId,
    idempotencyKey,
    resolveIntentOutcome(writeResult.outcome),
    bounds,
  );
}

export async function landVerifiedPullRequest(
  input: LandVerifiedPullRequestInput,
): Promise<LandVerifiedPullRequestResult> {
  const bounds = resolveLandingPollingBounds(input);
  const holderId = input.holderId ?? MERGE_GATE_LOCK_HOLDER;
  const precondition = buildMergePrecondition(input.prNumber, input.candidate);
  const idempotencyKey = buildIdempotencyKey(input.candidate.runId, precondition);

  const leaseError = checkLeaseAndCheckpoint(
    input.controlPlane,
    input.expectedEpoch,
    input.candidate.runId,
    holderId,
  );
  if (leaseError !== undefined) {
    return buildLandingRejected(
      input,
      idempotencyKey,
      leaseError.code,
      leaseError.reason,
      leaseError,
    );
  }

  try {
    return await executeAndReconcileLanding(
      input,
      holderId,
      precondition,
      idempotencyKey,
      bounds,
    );
  } catch (error) {
    if (error instanceof StaleLeaseEpochError) {
      const mapped = mapStaleLeaseError(error, input.candidate.runId);
      return buildLandingRejected(
        input,
        idempotencyKey,
        mapped.code,
        mapped.reason,
        mapped,
      );
    }
    throw error;
  }
}
