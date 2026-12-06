import {
  isNonEmptyString,
  isPositiveInteger,
  isValidGitSha,
} from "../domain/guards.ts";
import type {
  RequiredSeatSpec,
  ReviewDefect,
  ReviewRoundContract,
  RoundEvaluationResult,
} from "../ledger/ledger.ts";

export const DEFAULT_MAX_FIX_ROUNDS = 3;
const PREMISE_ATTACK_THRESHOLD = 2;

const REVIEW_FOCUS_AREAS = [
  "spec_fit",
  "ub_mode_and_fowler_smells",
  "security_and_overreach",
] as const;

const REQUIRED_ATTACK_FIELDS = [
  "gate",
  "premise",
  "premiseStatement",
  "removalAction",
  "recordedAt",
] as const;

export type ReviewFocusArea = (typeof REVIEW_FOCUS_AREAS)[number];

export interface SiblingVerdictHint {
  readonly seatId: string;
  readonly role: "Reviewer" | "Verifier";
  readonly verdict: "PASS" | "FAIL";
  readonly summary: string;
}

export interface AnonymizedRegressionItem {
  readonly id: string;
  readonly gate: string;
  readonly premise: string;
  readonly summary: string;
  readonly filePath?: string;
  readonly line?: number;
  readonly recommendation?: string;
}

export interface ReviewerDispatchSpec {
  readonly dispatchKind: "review";
  readonly role: "Reviewer";
  readonly seatId: string;
  readonly model?: string;
  readonly cli?: string;
  readonly freshContext: true;
  readonly blindIsolation: true;
  readonly readOnlySandbox: true;
  readonly stripGitHubWriteCredentials: true;
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly policyVersion: string;
  readonly focusAreas: readonly ReviewFocusArea[];
  readonly regressionChecklist: readonly AnonymizedRegressionItem[];
  readonly siblingVerdicts: readonly [];
  readonly siblingSeatIds: readonly [];
}

export interface VerifierDispatchSpec {
  readonly dispatchKind: "verification";
  readonly role: "Verifier";
  readonly seatId: string;
  readonly model?: string;
  readonly cli?: string;
  readonly freshContext: true;
  readonly stripGitHubWriteCredentials: true;
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly policyVersion: string;
  readonly checkoutContract: {
    readonly requiredSha: string;
    readonly cleanCheckoutRequired: true;
    readonly forbidDirtyWorkspace: true;
    readonly forbidImplementerWorktree: true;
  };
  readonly evidenceContract: {
    readonly requireCommand: true;
    readonly requireExitCode: true;
    readonly requireArtifactRefs: true;
  };
  readonly regressionChecklist: readonly AnonymizedRegressionItem[];
}

export interface PlanRoundDispatchesOptions {
  readonly contract: ReviewRoundContract;
  readonly priorBlockingDefects?: readonly ReviewDefect[];
  readonly inRoundVerdicts?: readonly SiblingVerdictHint[];
}

export interface RoundDispatchPlan {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly reviewers: readonly ReviewerDispatchSpec[];
  readonly verifiers: readonly VerifierDispatchSpec[];
}

export interface VerifierCheckoutState {
  readonly checkoutSha: string;
  readonly isClean: boolean;
  readonly stagedFiles: readonly string[];
  readonly unstagedFiles: readonly string[];
  readonly untrackedFiles: readonly string[];
  readonly isImplementerWorktree: boolean;
}

export type VerifierCheckoutRejectionCode =
  | "invalid_sha"
  | "head_sha_mismatch"
  | "dirty_workspace"
  | "implementer_worktree_forbidden";

export type ValidateVerifierCheckoutResult =
  | {
      readonly valid: true;
      readonly checkoutSha: string;
      readonly cleanCheckout: true;
    }
  | {
      readonly valid: false;
      readonly code: VerifierCheckoutRejectionCode;
      readonly reason: string;
    };

export interface TriggeredPremiseFailure {
  readonly signatureKey: string;
  readonly gate: string;
  readonly premise: string;
  readonly consecutiveFailures: number;
}

export interface PremiseAttackInput {
  readonly gate: string;
  readonly premise: string;
  readonly premiseStatement: string;
  readonly removalAction: string;
  readonly imbalanceActors?: readonly string[];
  readonly recordedAt: string;
}

export interface PremiseAttackRecord {
  readonly gate: string;
  readonly premise: string;
  readonly premiseStatement: string;
  readonly removalAction: string;
  readonly imbalanceActors?: readonly string[];
  readonly recordedAt: string;
}

export interface RoundHistoryEntry {
  readonly round: number;
  readonly headSha: string;
  readonly verdict: "PASS" | "FAIL";
  readonly fixRound: number;
  readonly failedSeatIds: readonly string[];
  readonly missingSeatIds: readonly string[];
  readonly blockingDefects: readonly ReviewDefect[];
}

interface ConvergenceStateBase {
  readonly runId: string;
  readonly ticketId: string;
  readonly maxFixRounds: number;
  readonly fixRoundsUsed: number;
  readonly rounds: readonly RoundHistoryEntry[];
  readonly premiseStreaks: Readonly<Record<string, number>>;
  readonly premiseAttacks: readonly PremiseAttackRecord[];
}

export type ConvergenceAwaitingRoundState = ConvergenceStateBase & {
  readonly status: "awaiting_round";
  readonly currentRound: number;
  readonly currentHeadSha: string;
  readonly regressionChecklist: readonly ReviewDefect[];
};

export type ConvergenceNeedsFixState = ConvergenceStateBase & {
  readonly status: "needs_fix";
  readonly lastFailedRound: number;
  readonly nextFixRound: number;
  readonly regressionChecklist: readonly ReviewDefect[];
};

export type ConvergenceNeedsPremiseAttackState = ConvergenceStateBase & {
  readonly status: "needs_premise_attack";
  readonly lastFailedRound: number;
  readonly nextFixRound: number;
  readonly regressionChecklist: readonly ReviewDefect[];
  readonly triggeredPremises: readonly TriggeredPremiseFailure[];
};

export type ConvergenceApprovedState = ConvergenceStateBase & {
  readonly status: "approved";
  readonly approvedRound: number;
  readonly approvedHeadSha: string;
};

export type ConvergenceCircuitBreakerState = ConvergenceStateBase & {
  readonly status: "circuit_breaker";
  readonly scope: "ticket";
  readonly breakerReason: "max_fix_rounds_exceeded";
  readonly lastFailedRound: number;
  readonly blockingDefects: readonly ReviewDefect[];
};

export type ConvergenceState =
  | ConvergenceAwaitingRoundState
  | ConvergenceNeedsFixState
  | ConvergenceNeedsPremiseAttackState
  | ConvergenceApprovedState
  | ConvergenceCircuitBreakerState;

export type ConvergenceRejectionCode =
  | "invalid_state_transition"
  | "identity_mismatch"
  | "round_mismatch"
  | "head_sha_mismatch"
  | "invalid_head_sha"
  | "premise_attack_required"
  | "premise_attack_not_required"
  | "invalid_premise_attack"
  | "premise_not_triggered";

export type ConvergenceTransitionResult<
  TState extends ConvergenceState = ConvergenceState,
> =
  | { readonly ok: true; readonly state: TState }
  | {
      readonly ok: false;
      readonly code: ConvergenceRejectionCode;
      readonly reason: string;
    };

export class ConvergenceValidationError extends Error {
  override readonly name = "ConvergenceValidationError";
}

function toRegressionChecklist(
  defects: readonly ReviewDefect[] | undefined,
): readonly AnonymizedRegressionItem[] {
  if (!defects) {
    return [];
  }
  return defects
    .filter((defect) => defect.severity === "blocking")
    .map((defect) => ({
      id: defect.id,
      gate: defect.gate,
      premise: defect.premise,
      summary: defect.summary,
      ...(defect.filePath !== undefined ? { filePath: defect.filePath } : {}),
      ...(defect.line !== undefined ? { line: defect.line } : {}),
      ...(defect.recommendation !== undefined
        ? { recommendation: defect.recommendation }
        : {}),
    }));
}

function buildSeatMetadata(seat: RequiredSeatSpec): {
  readonly seatId: string;
  readonly model?: string;
  readonly cli?: string;
} {
  return {
    seatId: seat.seatId,
    ...(seat.model !== undefined ? { model: seat.model } : {}),
    ...(seat.cli !== undefined ? { cli: seat.cli } : {}),
  };
}

function buildReviewerSpec(
  contract: ReviewRoundContract,
  seat: RequiredSeatSpec,
  regressionChecklist: readonly AnonymizedRegressionItem[],
): ReviewerDispatchSpec {
  return {
    dispatchKind: "review",
    role: "Reviewer",
    ...buildSeatMetadata(seat),
    freshContext: true,
    blindIsolation: true,
    readOnlySandbox: true,
    stripGitHubWriteCredentials: true,
    runId: contract.runId,
    ticketId: contract.ticketId,
    round: contract.round,
    headSha: contract.headSha,
    policyVersion: contract.policyVersion,
    focusAreas: [...REVIEW_FOCUS_AREAS],
    regressionChecklist,
    siblingVerdicts: [],
    siblingSeatIds: [],
  };
}

function buildVerifierSpec(
  contract: ReviewRoundContract,
  seat: RequiredSeatSpec,
  regressionChecklist: readonly AnonymizedRegressionItem[],
): VerifierDispatchSpec {
  return {
    dispatchKind: "verification",
    role: "Verifier",
    ...buildSeatMetadata(seat),
    freshContext: true,
    stripGitHubWriteCredentials: true,
    runId: contract.runId,
    ticketId: contract.ticketId,
    round: contract.round,
    headSha: contract.headSha,
    policyVersion: contract.policyVersion,
    checkoutContract: {
      requiredSha: contract.headSha,
      cleanCheckoutRequired: true,
      forbidDirtyWorkspace: true,
      forbidImplementerWorktree: true,
    },
    evidenceContract: {
      requireCommand: true,
      requireExitCode: true,
      requireArtifactRefs: true,
    },
    regressionChecklist,
  };
}

export function planRoundDispatches(
  options: PlanRoundDispatchesOptions,
): RoundDispatchPlan {
  const { contract } = options;
  const regressionChecklist = toRegressionChecklist(
    options.priorBlockingDefects,
  );
  const reviewers: ReviewerDispatchSpec[] = [];
  const verifiers: VerifierDispatchSpec[] = [];

  for (const seat of contract.requiredSeats) {
    if (seat.role === "Reviewer") {
      reviewers.push(buildReviewerSpec(contract, seat, regressionChecklist));
    } else {
      verifiers.push(buildVerifierSpec(contract, seat, regressionChecklist));
    }
  }

  return {
    runId: contract.runId,
    ticketId: contract.ticketId,
    round: contract.round,
    headSha: contract.headSha,
    reviewers,
    verifiers,
  };
}

function hasWorkspaceChanges(checkout: VerifierCheckoutState): boolean {
  return (
    !checkout.isClean ||
    checkout.stagedFiles.length > 0 ||
    checkout.unstagedFiles.length > 0 ||
    checkout.untrackedFiles.length > 0
  );
}

export function validateVerifierCheckout(
  checkout: VerifierCheckoutState,
  expectedHeadSha: string,
): ValidateVerifierCheckoutResult {
  if (!isValidGitSha(checkout.checkoutSha)) {
    return {
      valid: false,
      code: "invalid_sha",
      reason: `Verifier checkoutSha "${checkout.checkoutSha}" is not a valid git SHA`,
    };
  }
  if (checkout.checkoutSha !== expectedHeadSha) {
    return {
      valid: false,
      code: "head_sha_mismatch",
      reason: `Verifier checkoutSha "${checkout.checkoutSha}" does not match expected "${expectedHeadSha}"`,
    };
  }
  if (checkout.isImplementerWorktree) {
    return {
      valid: false,
      code: "implementer_worktree_forbidden",
      reason: "Verifier must not reuse the Implementer worktree",
    };
  }
  if (hasWorkspaceChanges(checkout)) {
    return {
      valid: false,
      code: "dirty_workspace",
      reason:
        "Verifier checkout must be completely clean with no staged, unstaged, or untracked files",
    };
  }
  return {
    valid: true,
    checkoutSha: checkout.checkoutSha,
    cleanCheckout: true,
  };
}

export function createConvergenceState(options: {
  readonly runId: string;
  readonly ticketId: string;
  readonly initialHeadSha: string;
  readonly maxFixRounds?: number;
}): ConvergenceAwaitingRoundState {
  const maxFixRounds = options.maxFixRounds ?? DEFAULT_MAX_FIX_ROUNDS;
  if (!isNonEmptyString(options.runId) || !isNonEmptyString(options.ticketId)) {
    throw new ConvergenceValidationError(
      "runId and ticketId must be non-empty strings",
    );
  }
  if (!isValidGitSha(options.initialHeadSha)) {
    throw new ConvergenceValidationError(
      `initialHeadSha "${options.initialHeadSha}" must be a valid git SHA`,
    );
  }
  if (!isPositiveInteger(maxFixRounds)) {
    throw new ConvergenceValidationError(
      `maxFixRounds must be a positive safe integer, received ${String(maxFixRounds)}`,
    );
  }

  return {
    status: "awaiting_round",
    runId: options.runId,
    ticketId: options.ticketId,
    maxFixRounds,
    fixRoundsUsed: 0,
    currentRound: 1,
    currentHeadSha: options.initialHeadSha,
    regressionChecklist: [],
    rounds: [],
    premiseStreaks: {},
    premiseAttacks: [],
  };
}

function normalizeSignatureSegment(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function buildPremiseSignatureKey(gate: string, premise: string): string {
  return `${normalizeSignatureSegment(gate)}::${normalizeSignatureSegment(premise)}`;
}

function computePremiseStreaks(
  fixRoundsUsed: number,
  previousStreaks: Readonly<Record<string, number>>,
  blockingDefects: readonly ReviewDefect[],
): {
  readonly premiseStreaks: Readonly<Record<string, number>>;
  readonly triggeredPremises: readonly TriggeredPremiseFailure[];
} {
  if (fixRoundsUsed === 0) {
    return { premiseStreaks: {}, triggeredPremises: [] };
  }

  const uniqueByKey = new Map<
    string,
    { readonly gate: string; readonly premise: string }
  >();
  for (const defect of blockingDefects) {
    const key = buildPremiseSignatureKey(defect.gate, defect.premise);
    if (!uniqueByKey.has(key)) {
      uniqueByKey.set(key, { gate: defect.gate, premise: defect.premise });
    }
  }

  const nextStreaks: Record<string, number> = {};
  const triggeredPremises: TriggeredPremiseFailure[] = [];

  for (const [key, pair] of uniqueByKey.entries()) {
    const priorCount = previousStreaks[key];
    const consecutiveFailures = priorCount !== undefined ? priorCount + 1 : 1;
    nextStreaks[key] = consecutiveFailures;
    if (consecutiveFailures >= PREMISE_ATTACK_THRESHOLD) {
      triggeredPremises.push({
        signatureKey: key,
        gate: pair.gate,
        premise: pair.premise,
        consecutiveFailures,
      });
    }
  }

  return { premiseStreaks: nextStreaks, triggeredPremises };
}

function validateEvaluationForState(
  state: ConvergenceState,
  evaluation: RoundEvaluationResult,
):
  | { readonly ok: true; readonly awaiting: ConvergenceAwaitingRoundState }
  | {
      readonly ok: false;
      readonly code: ConvergenceRejectionCode;
      readonly reason: string;
    } {
  if (state.status !== "awaiting_round") {
    return {
      ok: false,
      code: "invalid_state_transition",
      reason: `Cannot record round evaluation while state is "${state.status}"`,
    };
  }
  if (evaluation.runId !== state.runId || evaluation.ticketId !== state.ticketId) {
    return {
      ok: false,
      code: "identity_mismatch",
      reason: "Evaluation runId/ticketId does not match convergence state",
    };
  }
  if (evaluation.round !== state.currentRound) {
    return {
      ok: false,
      code: "round_mismatch",
      reason: `Expected evaluation for round ${state.currentRound}, received round ${evaluation.round}`,
    };
  }
  if (evaluation.headSha !== state.currentHeadSha) {
    return {
      ok: false,
      code: "head_sha_mismatch",
      reason: `Expected evaluation for headSha "${state.currentHeadSha}", received "${evaluation.headSha}"`,
    };
  }
  return { ok: true, awaiting: state };
}

export function recordRoundEvaluation(
  state: ConvergenceState,
  evaluation: RoundEvaluationResult,
): ConvergenceTransitionResult {
  const checked = validateEvaluationForState(state, evaluation);
  if (!checked.ok) {
    return { ok: false, code: checked.code, reason: checked.reason };
  }
  const current = checked.awaiting;
  const historyEntry: RoundHistoryEntry = {
    round: evaluation.round,
    headSha: evaluation.headSha,
    verdict: evaluation.verdict,
    fixRound: current.fixRoundsUsed,
    failedSeatIds: [...evaluation.failedSeatIds],
    missingSeatIds: [...evaluation.missingSeatIds],
    blockingDefects: [...evaluation.blockingDefects],
  };
  const rounds = [...current.rounds, historyEntry];

  if (evaluation.verdict === "PASS") {
    return {
      ok: true,
      state: {
        status: "approved",
        runId: current.runId,
        ticketId: current.ticketId,
        maxFixRounds: current.maxFixRounds,
        fixRoundsUsed: current.fixRoundsUsed,
        rounds,
        premiseStreaks: {},
        premiseAttacks: current.premiseAttacks,
        approvedRound: current.currentRound,
        approvedHeadSha: current.currentHeadSha,
      },
    };
  }

  if (current.fixRoundsUsed >= current.maxFixRounds) {
    return {
      ok: true,
      state: {
        status: "circuit_breaker",
        scope: "ticket",
        breakerReason: "max_fix_rounds_exceeded",
        runId: current.runId,
        ticketId: current.ticketId,
        maxFixRounds: current.maxFixRounds,
        fixRoundsUsed: current.fixRoundsUsed,
        rounds,
        premiseStreaks: current.premiseStreaks,
        premiseAttacks: current.premiseAttacks,
        lastFailedRound: current.currentRound,
        blockingDefects: [...evaluation.blockingDefects],
      },
    };
  }

  const { premiseStreaks, triggeredPremises } = computePremiseStreaks(
    current.fixRoundsUsed,
    current.premiseStreaks,
    evaluation.blockingDefects,
  );

  const sharedFailureFields = {
    runId: current.runId,
    ticketId: current.ticketId,
    maxFixRounds: current.maxFixRounds,
    fixRoundsUsed: current.fixRoundsUsed,
    rounds,
    premiseStreaks,
    premiseAttacks: current.premiseAttacks,
    lastFailedRound: current.currentRound,
    nextFixRound: current.fixRoundsUsed + 1,
    regressionChecklist: [...evaluation.blockingDefects],
  };

  if (triggeredPremises.length > 0) {
    return {
      ok: true,
      state: {
        status: "needs_premise_attack",
        ...sharedFailureFields,
        triggeredPremises,
      },
    };
  }

  return {
    ok: true,
    state: {
      status: "needs_fix",
      ...sharedFailureFields,
    },
  };
}

function hasValidImbalanceActors(
  actors: readonly string[] | undefined,
): boolean {
  if (actors === undefined) {
    return true;
  }
  return actors.length > 0 && actors.every((actor) => isNonEmptyString(actor));
}

function isValidPremiseAttackInput(attack: PremiseAttackInput): boolean {
  return (
    REQUIRED_ATTACK_FIELDS.every((field) => isNonEmptyString(attack[field])) &&
    hasValidImbalanceActors(attack.imbalanceActors)
  );
}

export function recordPremiseAttack(
  state: ConvergenceState,
  attack: PremiseAttackInput,
): ConvergenceTransitionResult<
  ConvergenceNeedsFixState | ConvergenceNeedsPremiseAttackState
> {
  if (state.status !== "needs_premise_attack") {
    return {
      ok: false,
      code: "premise_attack_not_required",
      reason: `Premise attack is only valid when state is "needs_premise_attack", received "${state.status}"`,
    };
  }
  if (!isValidPremiseAttackInput(attack)) {
    return {
      ok: false,
      code: "invalid_premise_attack",
      reason:
        "Premise attack requires non-empty gate, premise, premiseStatement, removalAction, and recordedAt",
    };
  }

  const targetKey = buildPremiseSignatureKey(attack.gate, attack.premise);
  const remaining = state.triggeredPremises.filter(
    (entry) => entry.signatureKey !== targetKey,
  );
  if (remaining.length === state.triggeredPremises.length) {
    return {
      ok: false,
      code: "premise_not_triggered",
      reason: `No triggered premise failure matches (${attack.gate}, ${attack.premise})`,
    };
  }

  const nextStreaks: Record<string, number> = { ...state.premiseStreaks };
  delete nextStreaks[targetKey];

  const record: PremiseAttackRecord = {
    gate: attack.gate,
    premise: attack.premise,
    premiseStatement: attack.premiseStatement,
    removalAction: attack.removalAction,
    ...(attack.imbalanceActors !== undefined
      ? { imbalanceActors: [...attack.imbalanceActors] }
      : {}),
    recordedAt: attack.recordedAt,
  };
  const premiseAttacks = [...state.premiseAttacks, record];

  if (remaining.length === 0) {
    return {
      ok: true,
      state: {
        status: "needs_fix",
        runId: state.runId,
        ticketId: state.ticketId,
        maxFixRounds: state.maxFixRounds,
        fixRoundsUsed: state.fixRoundsUsed,
        rounds: state.rounds,
        premiseStreaks: nextStreaks,
        premiseAttacks,
        lastFailedRound: state.lastFailedRound,
        nextFixRound: state.nextFixRound,
        regressionChecklist: state.regressionChecklist,
      },
    };
  }

  return {
    ok: true,
    state: {
      ...state,
      premiseStreaks: nextStreaks,
      premiseAttacks,
      triggeredPremises: remaining,
    },
  };
}

export function startFixAttempt(
  state: ConvergenceState,
  options: { readonly nextHeadSha: string },
): ConvergenceTransitionResult<ConvergenceAwaitingRoundState> {
  if (state.status === "needs_premise_attack") {
    return {
      ok: false,
      code: "premise_attack_required",
      reason:
        "Must record written premise statement and premise removal before starting the next fix attempt",
    };
  }
  if (state.status !== "needs_fix") {
    return {
      ok: false,
      code: "invalid_state_transition",
      reason: `Cannot start fix attempt while state is "${state.status}"`,
    };
  }
  if (!isValidGitSha(options.nextHeadSha)) {
    return {
      ok: false,
      code: "invalid_head_sha",
      reason: `nextHeadSha "${options.nextHeadSha}" must be a valid git SHA`,
    };
  }

  return {
    ok: true,
    state: {
      status: "awaiting_round",
      runId: state.runId,
      ticketId: state.ticketId,
      maxFixRounds: state.maxFixRounds,
      fixRoundsUsed: state.fixRoundsUsed + 1,
      currentRound: state.lastFailedRound + 1,
      currentHeadSha: options.nextHeadSha,
      regressionChecklist: state.regressionChecklist,
      rounds: state.rounds,
      premiseStreaks: state.premiseStreaks,
      premiseAttacks: state.premiseAttacks,
    },
  };
}
