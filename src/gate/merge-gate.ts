import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  hasNonEmptyStrings,
  isEnumString,
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainRecord,
  isPositiveInteger,
  isValidGitSha,
} from "../domain/guards.ts";
import type { CircuitBreakerScope, RedLinePolicy } from "../domain/types.ts";
import {
  evaluateRoundLedger,
  loadRunLedger,
  type ReviewRoundRecord,
  type RoundEvaluationResult,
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
import {
  assertOutsideWorktrees,
  type RunStatePaths,
  StatePathError,
} from "../state/paths.ts";
import {
  type AbsoluteHumanRule,
  type ChangesetFile,
  evaluateRedLines,
  RED_LINE_CATEGORIES,
  type RedLineEvaluationResult,
  type SpecRedLineAuthorization,
} from "./redline.ts";

export type CiMode = "required_checks" | "none";

export type CiCheckConclusion =
  | "success"
  | "pass"
  | "failure"
  | "skipped"
  | "pending"
  | "cancelled"
  | "timed_out"
  | "neutral";

export interface CiCheckRun {
  readonly name: string;
  readonly conclusion: CiCheckConclusion;
  readonly trustedSource: boolean;
  readonly source?: string;
}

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

export interface PullRequestBranchProtection {
  readonly requiredApprovingReviewCount?: number;
  readonly hasDedicatedApproverBot?: boolean;
}

export interface PullRequestSnapshot {
  readonly prNumber: number;
  readonly headBranch: string;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly baseRefOid: string;
  readonly state: "OPEN" | "QUEUED" | "MERGED" | "CLOSED";
  readonly mergeable: boolean;
  readonly checks: readonly CiCheckRun[];
  readonly branchProtection?: PullRequestBranchProtection;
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
  | "ledger_head_sha_mismatch"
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
): MergeGateRejection | undefined {
  try {
    const activeCheck = controlPlane
      .lease(expectedEpoch, MERGE_GATE_LOCK_HOLDER)
      .checkActive();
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

function hasContradictoryPassVerdict(roundRecord: ReviewRoundRecord): boolean {
  return Object.values(roundRecord.verdicts).some(
    (verdict) =>
      verdict.verdict === "PASS" &&
      verdict.defects.some((defect) => defect.severity === "blocking"),
  );
}

function hasVerifiedVerifierPass(roundRecord: ReviewRoundRecord): boolean {
  return roundRecord.contract.requiredSeats.some((seat) => {
    if (seat.role !== "Verifier") {
      return false;
    }
    const verdict = roundRecord.verdicts[seat.seatId];
    return (
      verdict !== undefined &&
      verdict.role === "Verifier" &&
      verdict.evidence.commands.every((cmd) => cmd.artifactRefs.length > 0)
    );
  });
}

function checkLedgerRound(
  controlPlane: RunControlPlane,
  candidate: MergeGateCandidate,
  prHeadSha: string,
):
  | {
      readonly ok: true;
      readonly roundRecord: ReviewRoundRecord;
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

  const ledger = loadRunLedger(controlPlane);
  const roundRecord = ledger.rounds.find(
    (entry) =>
      entry.contract.ticketId === candidate.ticketId &&
      entry.contract.round === candidate.round,
  );
  if (roundRecord === undefined) {
    return {
      ok: false,
      rejection: rejectGate(
        "ledger_round_not_found",
        `Round ${candidate.round} for ticket "${candidate.ticketId}" was not found in local Run Ledger`,
      ),
    };
  }
  if (roundRecord.contract.headSha !== prHeadSha) {
    return {
      ok: false,
      rejection: rejectGate(
        "ledger_head_sha_mismatch",
        `Ledger round headSha "${roundRecord.contract.headSha}" does not match PR HEAD "${prHeadSha}"`,
      ),
    };
  }
  if (hasContradictoryPassVerdict(roundRecord)) {
    return {
      ok: false,
      rejection: rejectGate(
        "ledger_contradictory_verdict",
        `Ledger round ${candidate.round} contains a contradictory PASS verdict with blocking defects`,
      ),
    };
  }

  const evaluation = evaluateRoundLedger(ledger, {
    runId: candidate.runId,
    ticketId: candidate.ticketId,
    round: candidate.round,
    headSha: prHeadSha,
  });
  if (evaluation.missingSeatIds.length > 0) {
    return {
      ok: false,
      rejection: rejectGate(
        "ledger_missing_seat",
        `Missing required seat verdict(s): ${evaluation.missingSeatIds.join(", ")}`,
        { ledgerEvaluation: evaluation },
      ),
    };
  }
  if (evaluation.verdict !== "PASS" || roundRecord.status !== "passed") {
    return {
      ok: false,
      rejection: rejectGate(
        "ledger_seat_failed",
        evaluation.reason,
        { ledgerEvaluation: evaluation },
      ),
    };
  }

  return { ok: true, roundRecord, evaluation };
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
  roundRecord: ReviewRoundRecord,
): MergeGateRejection | undefined {
  if (ci.mode === "none") {
    if (ci.noCiAccepted !== true) {
      return rejectGate(
        "no_ci_acceptance_required",
        'ciMode "none" requires explicit noCiAccepted: true configuration',
      );
    }
    if (!hasVerifiedVerifierPass(roundRecord)) {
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
  const requiredCount = protection.requiredApprovingReviewCount ?? 0;
  if (requiredCount > 0 && protection.hasDedicatedApproverBot !== true) {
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
    ledgerCheck.roundRecord,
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

export type MergePrRemoteRef = Extract<
  RemoteArtifactRef,
  { readonly kind: "merge_pr" }
>;

export interface MergePrCommand {
  readonly prNumber: number;
  readonly method: "squash";
  readonly matchHeadCommit: string;
  readonly idempotencyKey: string;
}

export type RemoteMergeExecutionResult =
  | {
      readonly ok: true;
      readonly state: "MERGED";
      readonly mergeCommitSha: string;
    }
  | {
      readonly ok: true;
      readonly state: "QUEUED";
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface RemotePrMergeStatus {
  readonly prNumber: number;
  readonly state: "OPEN" | "QUEUED" | "DEQUEUED" | "MERGED" | "CLOSED";
  readonly baseBranch: string;
  readonly headSha: string;
  readonly mergeCommitSha?: string;
  readonly dequeueReason?: string;
}

export interface MergeGateRemoteAdapter {
  getPullRequest(
    prNumber: number,
  ): PullRequestSnapshot | undefined | Promise<PullRequestSnapshot | undefined>;
  mergePullRequest(
    command: MergePrCommand,
  ): RemoteMergeExecutionResult | Promise<RemoteMergeExecutionResult>;
  getMergeStatus(
    prNumber: number,
  ): RemotePrMergeStatus | undefined | Promise<RemotePrMergeStatus | undefined>;
}

export interface ExecuteMergeGateInput {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly prNumber: number;
  readonly candidate: MergeGateCandidate;
  readonly ci: CiGateConfig;
  readonly redLine: MergeGateRedLineInput;
  readonly circuitBreakers?: readonly CircuitBreakerSignal[];
  readonly remote: MergeGateRemoteAdapter;
}

export type ExecuteMergeGateResult =
  | {
      readonly status: "rejected";
      readonly code: MergeGateRejectionCode | "pr_not_found";
      readonly reason: string;
      readonly gate?: MergeGateRejection;
      readonly unlockDownstream: false;
      readonly safeToCleanup: false;
    }
  | {
      readonly status: "unreconciled_pending_intent";
      readonly prNumber: number;
      readonly idempotencyKey: string;
      readonly reason: string;
      readonly unlockDownstream: false;
      readonly safeToCleanup: false;
    }
  | {
      readonly status: "queued";
      readonly prNumber: number;
      readonly headSha: string;
      readonly idempotencyKey: string;
      readonly unlockDownstream: false;
      readonly safeToCleanup: false;
    }
  | {
      readonly status: "merge_failed";
      readonly prNumber: number;
      readonly headSha: string;
      readonly idempotencyKey: string;
      readonly error: string;
      readonly unlockDownstream: false;
      readonly safeToCleanup: false;
    }
  | {
      readonly status: "merge_submitted";
      readonly prNumber: number;
      readonly headSha: string;
      readonly baseBranch: string;
      readonly mergeCommitSha: string;
      readonly idempotencyKey: string;
      readonly intentOutcome: "executed" | "reused";
      readonly unlockDownstream: false;
      readonly safeToCleanup: false;
    };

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

function rejectExecution(
  code: MergeGateRejectionCode | "pr_not_found",
  reason: string,
  gate?: MergeGateRejection,
): ExecuteMergeGateResult {
  return {
    status: "rejected",
    code,
    reason,
    ...(gate !== undefined ? { gate } : {}),
    unlockDownstream: false,
    safeToCleanup: false,
  };
}

function buildMergeSubmitted(
  prNumber: number,
  headSha: string,
  baseBranch: string,
  mergeCommitSha: string,
  idempotencyKey: string,
  intentOutcome: "executed" | "reused",
): ExecuteMergeGateResult {
  return {
    status: "merge_submitted",
    prNumber,
    headSha,
    baseBranch,
    mergeCommitSha,
    idempotencyKey,
    intentOutcome,
    unlockDownstream: false,
    safeToCleanup: false,
  };
}

async function checkExistingMergeIntent(
  input: ExecuteMergeGateInput,
  precondition: MergePrPrecondition,
  idempotencyKey: string,
): Promise<ExecuteMergeGateResult | undefined> {
  const existing = input.controlPlane.inspect.intent(idempotencyKey);
  if (existing === undefined) {
    return undefined;
  }
  if (existing.status === "pending") {
    return {
      status: "unreconciled_pending_intent",
      prNumber: input.prNumber,
      idempotencyKey,
      reason: `Pending merge_pr intent "${idempotencyKey}" must be reconciled against remote PR state before retrying`,
      unlockDownstream: false,
      safeToCleanup: false,
    };
  }
  if (existing.status === "committed" || existing.status === "reconciled") {
    const reused = await input.controlPlane
      .lease(input.expectedEpoch, MERGE_GATE_LOCK_HOLDER)
      .executeExternalWrite<"merge_pr">({
        precondition,
        executeRemote: () => {
          throw new Error("unreachable");
        },
      });
    if (!reused.active) {
      return rejectExecution("checkpoint_not_running", reused.reason);
    }
    if (reused.outcome === "executed" || reused.outcome === "reused") {
      return buildMergeSubmitted(
        input.prNumber,
        input.candidate.expectedHeadSha,
        input.candidate.expectedBaseBranch,
        reused.remoteRef.mergeCommitSha,
        idempotencyKey,
        reused.outcome,
      );
    }
    if (reused.outcome === "pending_unreconciled") {
      return {
        status: "unreconciled_pending_intent",
        prNumber: input.prNumber,
        idempotencyKey: reused.idempotencyKey,
        reason: reused.reason,
        unlockDownstream: false,
        safeToCleanup: false,
      };
    }
  }
  return undefined;
}

async function invokeRemoteSquashMerge(
  input: ExecuteMergeGateInput,
  headSha: string,
  idempotencyKey: string,
): Promise<RemoteWriteExecutionOutcome<MergePrRemoteRef>> {
  const result = await input.remote.mergePullRequest({
    prNumber: input.prNumber,
    method: "squash",
    matchHeadCommit: headSha,
    idempotencyKey,
  });
  if (!result.ok) {
    return { kind: "rejected", reason: result.error };
  }
  if (result.state === "QUEUED") {
    return { kind: "queued" };
  }
  return {
    kind: "committed",
    remoteRef: {
      kind: "merge_pr",
      prNumber: input.prNumber,
      mergeCommitSha: result.mergeCommitSha,
      state: "MERGED",
    },
  };
}

type MergeIntentResolution =
  | { readonly landed: true; readonly mergeCommitSha: string }
  | { readonly landed: false; readonly reason: string };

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

async function probeRemoteMergeStatusSafe(
  remote: Pick<MergeGateRemoteAdapter, "getMergeStatus">,
  prNumber: number,
): Promise<RemotePrMergeStatus | undefined> {
  try {
    return await remote.getMergeStatus(prNumber);
  } catch {
    return undefined;
  }
}

async function settleSpecificMergeIntent(
  input: ExecuteMergeGateInput,
  idempotencyKey: string,
  resolution: MergeIntentResolution,
): Promise<void> {
  await input.controlPlane.lifecycle.reconcilePendingIntents({
    expectedEpoch: input.expectedEpoch,
    holderId: MERGE_GATE_LOCK_HOLDER,
    filter: (entry) => entry.idempotencyKey === idempotencyKey,
    reconciler: {
      probe: () => probePendingMerge(input.prNumber, resolution),
    },
  });
}

function buildMergeFailed(
  prNumber: number,
  headSha: string,
  idempotencyKey: string,
  error: string,
): ExecuteMergeGateResult {
  return {
    status: "merge_failed",
    prNumber,
    headSha,
    idempotencyKey,
    error,
    unlockDownstream: false,
    safeToCleanup: false,
  };
}

async function settleRejectedMergedStatus(
  input: ExecuteMergeGateInput,
  gate: MergeGateApproval,
  idempotencyKey: string,
  remoteStatus: RemotePrMergeStatus,
  remoteError: string,
): Promise<ExecuteMergeGateResult> {
  if (remoteStatus.headSha !== gate.headSha) {
    await settleSpecificMergeIntent(input, idempotencyKey, {
      landed: false,
      reason: `Merge rejected; PR #${input.prNumber} merged different head "${remoteStatus.headSha}": ${remoteError}`,
    });
    return buildMergeFailed(input.prNumber, gate.headSha, idempotencyKey, remoteError);
  }
  if (
    remoteStatus.baseBranch === gate.baseBranch &&
    isValidGitSha(remoteStatus.mergeCommitSha)
  ) {
    await settleSpecificMergeIntent(input, idempotencyKey, {
      landed: true,
      mergeCommitSha: remoteStatus.mergeCommitSha,
    });
    return buildMergeSubmitted(
      input.prNumber,
      gate.headSha,
      gate.baseBranch,
      remoteStatus.mergeCommitSha,
      idempotencyKey,
      "reused",
    );
  }
  return buildMergeFailed(input.prNumber, gate.headSha, idempotencyKey, remoteError);
}

async function handleMergeExecutionRejected(
  input: ExecuteMergeGateInput,
  gate: MergeGateApproval,
  idempotencyKey: string,
  remoteError: string,
): Promise<ExecuteMergeGateResult> {
  const remoteStatus = await probeRemoteMergeStatusSafe(
    input.remote,
    input.prNumber,
  );
  if (remoteStatus === undefined || remoteStatus.state === "QUEUED") {
    return buildMergeFailed(input.prNumber, gate.headSha, idempotencyKey, remoteError);
  }
  if (remoteStatus.state === "MERGED") {
    return settleRejectedMergedStatus(
      input,
      gate,
      idempotencyKey,
      remoteStatus,
      remoteError,
    );
  }
  await settleSpecificMergeIntent(input, idempotencyKey, {
    landed: false,
    reason: `Merge rejected while PR #${input.prNumber} remained ${remoteStatus.state}: ${remoteError}`,
  });
  return buildMergeFailed(input.prNumber, gate.headSha, idempotencyKey, remoteError);
}

async function runIdempotentMergeWrite(
  input: ExecuteMergeGateInput,
  precondition: MergePrPrecondition,
  gate: MergeGateApproval,
  idempotencyKey: string,
): Promise<ExecuteMergeGateResult> {
  const writeResult = await input.controlPlane
    .lease(input.expectedEpoch, MERGE_GATE_LOCK_HOLDER)
    .executeExternalWrite<"merge_pr">({
      precondition,
      executeRemote: (pendingIntent) =>
        invokeRemoteSquashMerge(
          input,
          gate.headSha,
          pendingIntent.idempotencyKey,
        ),
    });
  if (!writeResult.active) {
    return rejectExecution("checkpoint_not_running", writeResult.reason);
  }
  if (writeResult.outcome === "executed" || writeResult.outcome === "reused") {
    return buildMergeSubmitted(
      input.prNumber,
      gate.headSha,
      gate.baseBranch,
      writeResult.remoteRef.mergeCommitSha,
      idempotencyKey,
      writeResult.outcome,
    );
  }
  if (writeResult.outcome === "pending_unreconciled") {
    return {
      status: "unreconciled_pending_intent",
      prNumber: input.prNumber,
      idempotencyKey: writeResult.idempotencyKey,
      reason: writeResult.reason,
      unlockDownstream: false,
      safeToCleanup: false,
    };
  }
  if (writeResult.outcome === "queued") {
    return {
      status: "queued",
      prNumber: input.prNumber,
      headSha: gate.headSha,
      idempotencyKey,
      unlockDownstream: false,
      safeToCleanup: false,
    };
  }
  return handleMergeExecutionRejected(
    input,
    gate,
    idempotencyKey,
    writeResult.reason,
  );
}

export async function executeMergeGate(
  input: ExecuteMergeGateInput,
): Promise<ExecuteMergeGateResult> {
  const leaseError = checkLeaseAndCheckpoint(
    input.controlPlane,
    input.expectedEpoch,
    input.candidate.runId,
  );
  if (leaseError !== undefined) {
    return rejectExecution(leaseError.code, leaseError.reason, leaseError);
  }

  const precondition = buildMergePrecondition(input.prNumber, input.candidate);
  const idempotencyKey = buildIdempotencyKey(input.candidate.runId, precondition);
  const existingResult = await checkExistingMergeIntent(
    input,
    precondition,
    idempotencyKey,
  );
  if (existingResult !== undefined) {
    return existingResult;
  }

  const pr = await input.remote.getPullRequest(input.prNumber);
  if (pr === undefined) {
    return rejectExecution(
      "pr_not_found",
      `PR #${input.prNumber} was not found on remote`,
    );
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
    return rejectExecution(gate.code, gate.reason, gate);
  }

  return runIdempotentMergeWrite(input, precondition, gate, idempotencyKey);
}

export interface ReconcileIntentFence {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
}

export interface ReconcileRemoteMergeInput {
  readonly runId: string;
  readonly ticketId: string;
  readonly prNumber: number;
  readonly expectedBaseBranch: string;
  readonly expectedHeadSha?: string;
  readonly remote: Pick<MergeGateRemoteAdapter, "getMergeStatus">;
  readonly maxPolls?: number;
  readonly pollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly intentFence?: ReconcileIntentFence;
}

export type ReconcileRemoteMergeFailureStatus =
  | "dequeued"
  | "closed_unmerged"
  | "not_merged"
  | "base_branch_mismatch"
  | "head_sha_mismatch"
  | "missing_landed_sha"
  | "pr_not_found";

export interface ReconciledMergedReceipt {
  readonly status: "merged";
  readonly runId: string;
  readonly ticketId: string;
  readonly prNumber: number;
  readonly baseBranch: string;
  readonly landedSha: string;
  readonly unlockDownstream: true;
  readonly safeToCleanup: true;
  readonly polls: number;
}

export type ReconcileRemoteMergeResult =
  | ReconciledMergedReceipt
  | {
      readonly status: "queued" | ReconcileRemoteMergeFailureStatus;
      readonly runId: string;
      readonly ticketId: string;
      readonly prNumber: number;
      readonly reason: string;
      readonly unlockDownstream: false;
      readonly safeToCleanup: false;
      readonly polls: number;
    };

function buildNonMergedReconciliation(
  input: ReconcileRemoteMergeInput,
  status: "queued" | ReconcileRemoteMergeFailureStatus,
  reason: string,
  polls: number,
): ReconcileRemoteMergeResult {
  return {
    status,
    runId: input.runId,
    ticketId: input.ticketId,
    prNumber: input.prNumber,
    reason,
    unlockDownstream: false,
    safeToCleanup: false,
    polls,
  };
}

function isPendingMergeForPr(
  entry: PendingIntentRecord,
  prNumber: number,
  expectedHeadSha?: string,
): boolean {
  if (
    entry.precondition.kind !== "merge_pr" ||
    entry.precondition.prNumber !== prNumber
  ) {
    return false;
  }
  return (
    expectedHeadSha === undefined ||
    entry.precondition.matchHeadCommit === expectedHeadSha
  );
}

async function settleMergeIntentIfPresent(
  input: ReconcileRemoteMergeInput,
  resolution: MergeIntentResolution,
): Promise<void> {
  if (input.intentFence === undefined) {
    return;
  }
  const { controlPlane, expectedEpoch } = input.intentFence;
  await controlPlane.lifecycle.reconcilePendingIntents({
    expectedEpoch,
    holderId: MERGE_GATE_LOCK_HOLDER,
    filter: (entry) =>
      isPendingMergeForPr(entry, input.prNumber, input.expectedHeadSha),
    reconciler: {
      probe: () => probePendingMerge(input.prNumber, resolution),
    },
  });
}

type MergeStatusStep =
  | { readonly done: true; readonly result: ReconcileRemoteMergeResult }
  | { readonly done: false; readonly pendingState: "OPEN" | "QUEUED" };

async function evaluateMergedRemoteStatus(
  input: ReconcileRemoteMergeInput,
  remoteStatus: RemotePrMergeStatus,
  polls: number,
): Promise<ReconcileRemoteMergeResult> {
  if (remoteStatus.baseBranch !== input.expectedBaseBranch) {
    return buildNonMergedReconciliation(
      input,
      "base_branch_mismatch",
      `PR #${input.prNumber} merged into "${remoteStatus.baseBranch}" instead of expected "${input.expectedBaseBranch}"`,
      polls,
    );
  }
  if (
    input.expectedHeadSha !== undefined &&
    remoteStatus.headSha !== input.expectedHeadSha
  ) {
    return buildNonMergedReconciliation(
      input,
      "head_sha_mismatch",
      `PR #${input.prNumber} merged head SHA "${remoteStatus.headSha}" instead of expected "${input.expectedHeadSha}"`,
      polls,
    );
  }
  if (!isValidGitSha(remoteStatus.mergeCommitSha)) {
    return buildNonMergedReconciliation(
      input,
      "missing_landed_sha",
      `PR #${input.prNumber} reported MERGED without a valid landed mergeCommitSha`,
      polls,
    );
  }
  await settleMergeIntentIfPresent(input, {
    landed: true,
    mergeCommitSha: remoteStatus.mergeCommitSha,
  });
  return {
    status: "merged",
    runId: input.runId,
    ticketId: input.ticketId,
    prNumber: input.prNumber,
    baseBranch: remoteStatus.baseBranch,
    landedSha: remoteStatus.mergeCommitSha,
    unlockDownstream: true,
    safeToCleanup: true,
    polls,
  };
}

async function evaluateTerminalMergeStatus(
  input: ReconcileRemoteMergeInput,
  remoteStatus: RemotePrMergeStatus,
  polls: number,
): Promise<MergeStatusStep> {
  if (remoteStatus.state === "MERGED") {
    return {
      done: true,
      result: await evaluateMergedRemoteStatus(input, remoteStatus, polls),
    };
  }
  if (remoteStatus.state === "DEQUEUED") {
    const reason =
      remoteStatus.dequeueReason !== undefined
        ? remoteStatus.dequeueReason
        : `PR #${input.prNumber} was dequeued from Merge Queue`;
    await settleMergeIntentIfPresent(input, { landed: false, reason });
    return {
      done: true,
      result: buildNonMergedReconciliation(input, "dequeued", reason, polls),
    };
  }
  if (remoteStatus.state === "CLOSED") {
    const reason = `PR #${input.prNumber} closed without merging`;
    await settleMergeIntentIfPresent(input, { landed: false, reason });
    return {
      done: true,
      result: buildNonMergedReconciliation(input, "closed_unmerged", reason, polls),
    };
  }
  return { done: false, pendingState: remoteStatus.state };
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

function resolveReconcilePollingBounds(input: ReconcileRemoteMergeInput): {
  readonly maxPolls: number;
  readonly pollIntervalMs: number;
} {
  const maxPolls = input.maxPolls !== undefined ? input.maxPolls : 5;
  const pollIntervalMs =
    input.pollIntervalMs !== undefined ? input.pollIntervalMs : 0;
  if (!Number.isSafeInteger(maxPolls) || maxPolls < 1) {
    throw new RangeError(
      `Invalid reconcileRemoteMerge maxPolls (${String(maxPolls)}): expected an integer >= 1`,
    );
  }
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 0) {
    throw new RangeError(
      `Invalid reconcileRemoteMerge pollIntervalMs (${String(pollIntervalMs)}): expected an integer >= 0`,
    );
  }
  return { maxPolls, pollIntervalMs };
}

export async function reconcileRemoteMerge(
  input: ReconcileRemoteMergeInput,
): Promise<ReconcileRemoteMergeResult> {
  const { maxPolls, pollIntervalMs } = resolveReconcilePollingBounds(input);
  let lastState: "OPEN" | "QUEUED" | undefined;

  for (let poll = 1; poll <= maxPolls; poll++) {
    const remoteStatus = await input.remote.getMergeStatus(input.prNumber);
    if (remoteStatus === undefined) {
      return buildNonMergedReconciliation(
        input,
        "pr_not_found",
        `PR #${input.prNumber} was not found during remote reconciliation`,
        poll,
      );
    }
    const step = await evaluateTerminalMergeStatus(input, remoteStatus, poll);
    if (step.done) {
      return step.result;
    }
    lastState = step.pendingState;
    await maybePauseBeforeNextPoll(poll, maxPolls, pollIntervalMs, input.sleep);
  }

  if (lastState === "QUEUED") {
    return buildNonMergedReconciliation(
      input,
      "queued",
      `PR #${input.prNumber} is still QUEUED in Merge Queue; downstream remains locked`,
      maxPolls,
    );
  }
  const openReason = `PR #${input.prNumber} remained OPEN after ${maxPolls} reconciliation poll(s)`;
  if (lastState === "OPEN") {
    await settleMergeIntentIfPresent(input, { landed: false, reason: openReason });
  }
  return buildNonMergedReconciliation(input, "not_merged", openReason, maxPolls);
}

export interface RegisteredWorktree {
  readonly runId: string;
  readonly worktreePath: string;
  readonly ticketId?: string;
}

export interface WorktreeDirtyInspection {
  readonly dirty: boolean;
  readonly entries: readonly string[];
}

export type CleanupActionOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export interface PostMergeCleanupExecutor {
  deleteRemoteBranch(
    branchName: string,
  ): CleanupActionOutcome | Promise<CleanupActionOutcome>;
  inspectWorktreeDirty(
    worktreePath: string,
  ): WorktreeDirtyInspection | Promise<WorktreeDirtyInspection>;
  removeWorktree(
    worktreePath: string,
  ): CleanupActionOutcome | Promise<CleanupActionOutcome>;
}

export interface SafePostMergeCleanupInput {
  readonly runId: string;
  readonly reconciliation: ReconcileRemoteMergeResult;
  readonly controlPlane?: RunControlPlane;
  readonly paths?: RunStatePaths;
  readonly evidenceArtifactPaths?: readonly string[];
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

export function inspectGitWorktreeDirty(
  worktreePath: string,
): WorktreeDirtyInspection {
  const output = execFileSync("git", ["-C", worktreePath, "status", "--porcelain"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const entries = output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
  return {
    dirty: entries.length > 0,
    entries,
  };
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

function isStateOutsideWorktree(
  controlPlane: RunControlPlane | undefined,
  paths: RunStatePaths | undefined,
  worktreePath: string,
): boolean {
  if (controlPlane !== undefined) {
    return controlPlane.inspect.worktreeSafety([worktreePath]).safe;
  }
  if (paths === undefined) {
    return true;
  }
  try {
    assertOutsideWorktrees(paths.runDir, [worktreePath]);
    return true;
  } catch (error) {
    if (error instanceof StatePathError) {
      return false;
    }
    throw error;
  }
}

async function runRetryableAction(
  maxAttempts: number,
  action: () => CleanupActionOutcome | Promise<CleanupActionOutcome>,
): Promise<{ readonly ok: boolean; readonly attempts: number; readonly error?: string }> {
  let lastError = "cleanup action failed";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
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

async function executeWorktreeCleanupStep(
  input: SafePostMergeCleanupInput,
  maxAttempts: number,
  errors: string[],
): Promise<WorktreeStepOutcome> {
  const worktreePath = input.worktreePath;
  if (worktreePath === undefined) {
    return {
      status: "skipped_not_requested",
      removed: false,
      attempts: 0,
      dirtyEntries: [],
    };
  }
  const registered =
    input.registeredWorktrees !== undefined ? input.registeredWorktrees : [];
  if (!isWorktreeRegisteredToRun(input.runId, worktreePath, registered)) {
    return {
      status: "skipped_unregistered",
      removed: false,
      attempts: 0,
      dirtyEntries: [],
    };
  }
  if (!isStateOutsideWorktree(input.controlPlane, input.paths, worktreePath)) {
    return {
      status: "skipped_contains_state",
      removed: false,
      attempts: 0,
      dirtyEntries: [],
    };
  }
  const dirtyCheck = await input.executor.inspectWorktreeDirty(worktreePath);
  if (dirtyCheck.dirty) {
    return {
      status: "skipped_dirty",
      removed: false,
      attempts: 0,
      dirtyEntries: dirtyCheck.entries,
    };
  }
  const outcome = await runRetryableAction(maxAttempts, () =>
    input.executor.removeWorktree(worktreePath),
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
  paths: RunStatePaths | undefined,
  evidenceArtifactPaths: readonly string[] | undefined,
): { readonly ledgerIntact: boolean; readonly evidenceIntact: boolean } {
  const ledgerIntact =
    paths === undefined ? true : isReadableFile(paths.ledgerFile);
  const evidenceDirOk = paths === undefined ? true : existsSync(paths.evidenceDir);
  const evidenceFiles =
    evidenceArtifactPaths !== undefined ? evidenceArtifactPaths : [];
  const evidenceIntact =
    evidenceDirOk && evidenceFiles.every((artifactPath) => isReadableFile(artifactPath));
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
): { readonly ok: boolean; readonly code: SafePostMergeCleanupCode; readonly retryable: boolean } {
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

export async function runSafePostMergeCleanup(
  input: SafePostMergeCleanupInput,
): Promise<SafePostMergeCleanupResult> {
  const effectivePaths = input.paths ?? input.controlPlane?.inspect.paths;
  if (input.reconciliation.status !== "merged") {
    const artifacts = verifyExternalArtifacts(
      effectivePaths,
      input.evidenceArtifactPaths,
    );
    return {
      ok: false,
      code: "merge_not_verified",
      retryable: true,
      branchStatus: "skipped_unverified",
      branchDeleted: false,
      branchAttempts: 0,
      worktreeStatus: "skipped_unverified",
      worktreeRemoved: false,
      worktreeAttempts: 0,
      dirtyEntries: [],
      ledgerIntact: artifacts.ledgerIntact,
      evidenceIntact: artifacts.evidenceIntact,
      errors: [
        `Refused post-merge cleanup because reconciliation status is "${input.reconciliation.status}"`,
      ],
    };
  }

  const maxAttempts = input.maxAttempts !== undefined ? input.maxAttempts : 1;
  const errors: string[] = [];

  const branchStep = await executeBranchCleanupStep(
    input.branchName,
    input.executor,
    maxAttempts,
    errors,
  );
  const worktreeStep = await executeWorktreeCleanupStep(
    input,
    maxAttempts,
    errors,
  );
  const artifacts = verifyExternalArtifacts(
    effectivePaths,
    input.evidenceArtifactPaths,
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

export interface MergeGateCliPayload {
  readonly expectedEpoch: number;
  readonly candidate: MergeGateCandidate;
  readonly pr: PullRequestSnapshot;
  readonly ci: CiGateConfig;
  readonly redLine: MergeGateRedLineInput;
  readonly circuitBreakers?: readonly CircuitBreakerSignal[];
  readonly trustedCheckSources?: readonly string[];
}

const PR_STATE_SET = new Set<string>(["OPEN", "QUEUED", "MERGED", "CLOSED"]);
const CI_CONCLUSION_SET = new Set<string>([
  "success",
  "pass",
  "failure",
  "skipped",
  "pending",
  "cancelled",
  "timed_out",
  "neutral",
]);
const RED_LINE_CATEGORY_SET = new Set<string>(RED_LINE_CATEGORIES);
const RED_LINE_ENFORCEMENT_SET = new Set<string>([
  "allow",
  "require_spec",
  "always_human",
]);
const FILE_CHANGE_STATUS_SET = new Set<string>([
  "added",
  "modified",
  "deleted",
  "renamed",
]);
const BREAKER_SCOPE_SET = new Set<string>(["ticket", "cli_capability", "run"]);

function isOptionalValue(
  value: unknown,
  check: (entry: unknown) => boolean,
): boolean {
  return value === undefined || check(value);
}

function isStringArrayOfNonEmptyStrings(value: unknown): boolean {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function isEnumArray(
  value: unknown,
  allowed: ReadonlySet<string>,
): boolean {
  return (
    Array.isArray(value) &&
    value.every((entry) => isEnumString(entry, allowed))
  );
}

function isMergeGateCandidateShape(value: unknown): value is MergeGateCandidate {
  return (
    isPlainRecord(value) &&
    isPositiveInteger(value.round) &&
    hasNonEmptyStrings(value, [
      "runId",
      "ticketId",
      "expectedHeadSha",
      "expectedBaseBranch",
      "expectedBaseRefOid",
    ])
  );
}

function isCiCheckRunShape(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    isNonEmptyString(value.name) &&
    isEnumString(value.conclusion, CI_CONCLUSION_SET) &&
    typeof value.trustedSource === "boolean" &&
    isOptionalValue(value.source, isNonEmptyString)
  );
}

function isBranchProtectionShape(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    isOptionalValue(value.requiredApprovingReviewCount, isNonNegativeInteger) &&
    isOptionalValue(
      value.hasDedicatedApproverBot,
      (entry) => typeof entry === "boolean",
    )
  );
}

function isPullRequestSnapshotShape(value: unknown): value is PullRequestSnapshot {
  return (
    isPlainRecord(value) &&
    isPositiveInteger(value.prNumber) &&
    hasNonEmptyStrings(value, [
      "headBranch",
      "headSha",
      "baseBranch",
      "baseRefOid",
    ]) &&
    isEnumString(value.state, PR_STATE_SET) &&
    typeof value.mergeable === "boolean" &&
    Array.isArray(value.checks) &&
    value.checks.every(isCiCheckRunShape) &&
    isOptionalValue(value.branchProtection, isBranchProtectionShape)
  );
}

function isCiGateConfigShape(value: unknown): value is CiGateConfig {
  return (
    isPlainRecord(value) &&
    (value.mode === "required_checks" || value.mode === "none") &&
    isOptionalValue(value.requiredChecks, isStringArrayOfNonEmptyStrings) &&
    isOptionalValue(value.noCiAccepted, (entry) => typeof entry === "boolean") &&
    isOptionalValue(value.noCiReason, isNonEmptyString)
  );
}

function isCategoryRulesShape(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    RED_LINE_CATEGORIES.every((cat) =>
      isEnumString(value[cat], RED_LINE_ENFORCEMENT_SET),
    ) &&
    Object.keys(value).every((key) => RED_LINE_CATEGORY_SET.has(key))
  );
}

function isCustomRulesShape(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.entries(value).every(
      ([key, val]) =>
        isNonEmptyString(key) && isEnumString(val, RED_LINE_ENFORCEMENT_SET),
    )
  );
}

function isRedLinePolicyShape(value: unknown): value is RedLinePolicy {
  return (
    isPlainRecord(value) &&
    typeof value.blockWorkflowChanges === "boolean" &&
    isStringArrayOfNonEmptyStrings(value.absoluteProtectedPaths) &&
    isCategoryRulesShape(value.categoryRules) &&
    isCustomRulesShape(value.customRules)
  );
}

function isChangesetMetadataValid(value: Record<string, unknown>): boolean {
  return (
    isOptionalValue(value.diffContent, (entry) => typeof entry === "string") &&
    isOptionalValue(value.declaredCategories, (entry) =>
      isEnumArray(entry, RED_LINE_CATEGORY_SET),
    ) &&
    isOptionalValue(value.matchedCustomRules, isStringArrayOfNonEmptyStrings)
  );
}

function isChangesetFileShape(value: unknown): boolean {
  if (
    !isPlainRecord(value) ||
    !isNonEmptyString(value.path) ||
    !isEnumString(value.status, FILE_CHANGE_STATUS_SET)
  ) {
    return false;
  }
  const validOldPath =
    value.status === "renamed"
      ? isNonEmptyString(value.oldPath)
      : isOptionalValue(value.oldPath, isNonEmptyString);
  return validOldPath && isChangesetMetadataValid(value);
}

function isSpecAuthorizationShape(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    hasNonEmptyStrings(value, ["specId", "specSnapshotHash"]) &&
    isOptionalValue(value.authorizedCategories, (entry) =>
      isEnumArray(entry, RED_LINE_CATEGORY_SET),
    ) &&
    isOptionalValue(value.authorizedCustomRules, isStringArrayOfNonEmptyStrings)
  );
}

function isAbsoluteHumanRuleShape(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    hasNonEmptyStrings(value, ["id", "description"]) &&
    isOptionalValue(value.pathPatterns, isStringArrayOfNonEmptyStrings) &&
    isOptionalValue(value.contentPattern, (entry) => entry instanceof RegExp)
  );
}

function isMergeGateRedLineShape(value: unknown): value is MergeGateRedLineInput {
  return (
    isPlainRecord(value) &&
    isRedLinePolicyShape(value.policy) &&
    Array.isArray(value.changeset) &&
    value.changeset.every(isChangesetFileShape) &&
    isOptionalValue(value.specAuthorization, isSpecAuthorizationShape) &&
    isOptionalValue(
      value.absoluteHumanRules,
      (entry) => Array.isArray(entry) && entry.every(isAbsoluteHumanRuleShape),
    )
  );
}

function isCircuitBreakerSignalShape(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    typeof value.active === "boolean" &&
    isEnumString(value.scope, BREAKER_SCOPE_SET) &&
    isNonEmptyString(value.reason) &&
    isOptionalValue(value.ticketId, isNonEmptyString)
  );
}

export function isMergeGateCliPayload(raw: unknown): raw is MergeGateCliPayload {
  return (
    isPlainRecord(raw) &&
    isPositiveInteger(raw.expectedEpoch) &&
    isMergeGateCandidateShape(raw.candidate) &&
    isPullRequestSnapshotShape(raw.pr) &&
    isCiGateConfigShape(raw.ci) &&
    isMergeGateRedLineShape(raw.redLine) &&
    isOptionalValue(
      raw.circuitBreakers,
      (entry) =>
        Array.isArray(entry) && entry.every(isCircuitBreakerSignalShape),
    ) &&
    isOptionalValue(raw.trustedCheckSources, isStringArrayOfNonEmptyStrings)
  );
}
