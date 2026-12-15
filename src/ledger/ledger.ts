import { isAbsolute, join } from "node:path";
import {
  hasNonEmptyStrings,
  isEnumString,
  isNonEmptyString,
  isPlainRecord,
  isPositiveInteger,
  isValidGitSha,
} from "../domain/guards.ts";
import type { PanelRoleName } from "../domain/types.ts";
import {
  type ArtifactCodec,
  CheckpointValidationError,
  type InactiveRunStatus,
  type MutateArtifactOutcome,
  type RunControlPlane,
} from "../state/checkpoint.ts";
import { redactSensitiveText, redactStringList } from "./redaction.ts";

const DEFAULT_MAX_FIX_ROUNDS = 3;
const DEFAULT_MAX_REQUEUE_PER_TICKET = 3;
const PREMISE_ATTACK_THRESHOLD = 2;
const VALID_SEAT_ROLES = new Set<string>(["Reviewer", "Verifier"]);
const VALID_ROUND_STATUSES = new Set<string>([
  "open",
  "passed",
  "failed",
  "superseded",
]);
const VALID_ROUND_KINDS = new Set<string>([
  "initial",
  "fix",
  "base_drift_reverify",
]);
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

type ReviewFocusArea = (typeof REVIEW_FOCUS_AREAS)[number];
type VerifierCheckoutRejectionCode =
  | "invalid_sha"
  | "head_sha_mismatch"
  | "dirty_workspace"
  | "implementer_worktree_forbidden";

export type SeatRole = PanelRoleName;
export type SeatVerdictValue = "PASS" | "FAIL";
export type DefectSeverity = "blocking" | "non_blocking";
export type ReviewRoundKind = "initial" | "fix" | "base_drift_reverify";
export type ReviewRoundStatus = "open" | "passed" | "failed" | "superseded";
export type ReviewRoundStartMode =
  | "start_or_resume"
  | "open_fix_round"
  | "reverify_after_base_drift";

export interface ReviewDefect {
  readonly id: string;
  readonly gate: string;
  readonly premise: string;
  readonly severity: DefectSeverity;
  readonly summary: string;
  readonly filePath?: string;
  readonly line?: number;
  readonly recommendation?: string;
}

interface VerificationCommandEvidence {
  readonly command: string;
  readonly exitCode: number;
  readonly artifactRefs: readonly string[];
}

interface VerificationEvidence {
  readonly checkoutSha: string;
  readonly cleanCheckout: true;
  readonly commands: readonly VerificationCommandEvidence[];
}

export interface RequiredSeatSpec {
  readonly seatId: string;
  readonly role: SeatRole;
  readonly model?: string;
  readonly cli?: string;
}

interface ReviewRoundContract {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly baseRefOid?: string;
  readonly roundKind?: ReviewRoundKind;
  readonly supersededApprovedRound?: number;
  readonly driftFromBaseRefOid?: string;
  readonly requiredSeats: readonly RequiredSeatSpec[];
  readonly policyVersion: string;
  readonly openedAt: string;
  readonly openedAtEpoch: number;
}

interface RecordedSeatVerdictBase {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly seatId: string;
  readonly verdict: SeatVerdictValue;
  readonly summary: string;
  readonly defects: readonly ReviewDefect[];
  readonly recordedAt: string;
  readonly recordedAtEpoch: number;
}

type RecordedReviewerVerdict = RecordedSeatVerdictBase & {
  readonly role: "Reviewer";
};

type RecordedVerifierVerdict = RecordedSeatVerdictBase & {
  readonly role: "Verifier";
  readonly evidence: VerificationEvidence;
};

type RecordedSeatVerdict = RecordedReviewerVerdict | RecordedVerifierVerdict;

interface ReviewRoundRecord {
  readonly contract: ReviewRoundContract;
  readonly status: ReviewRoundStatus;
  readonly verdicts: Readonly<Record<string, RecordedSeatVerdict>>;
  readonly finalizedAt?: string;
  readonly finalizationReason?: string;
}

export interface PersistedPremiseAttackRecord {
  readonly ticketId: string;
  readonly afterRound: number;
  readonly gate: string;
  readonly premise: string;
  readonly premiseStatement: string;
  readonly removalAction: string;
  readonly imbalanceActors?: readonly string[];
  readonly recordedAt: string;
  readonly recordedAtEpoch: number;
}

interface RunLedger {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly rounds: readonly ReviewRoundRecord[];
  readonly premiseAttacks?: readonly PersistedPremiseAttackRecord[];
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
  readonly baseRefOid?: string;
  readonly roundKind?: ReviewRoundKind;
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
  readonly baseRefOid?: string;
  readonly roundKind?: ReviewRoundKind;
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

export interface RoundDispatchPlan {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly baseRefOid?: string;
  readonly roundKind?: ReviewRoundKind;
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

export interface RoundEvaluationResult {
  readonly verdict: SeatVerdictValue;
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly baseRefOid?: string;
  readonly reason: string;
  readonly passedSeatIds: readonly string[];
  readonly failedSeatIds: readonly string[];
  readonly missingSeatIds: readonly string[];
  readonly blockingDefects: readonly ReviewDefect[];
}

export type LedgerRejectionCode =
  | "invalid_schema"
  | "run_id_mismatch"
  | "round_finalized"
  | "head_sha_mismatch"
  | "unknown_seat"
  | "role_mismatch"
  | "invalid_verdict"
  | "contradictory_verdict"
  | "missing_verifier_evidence"
  | "dirty_checkout_rejected"
  | "conflicting_duplicate_verdict";

export interface StartOrResumeReviewRoundOptions {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly runId?: string;
  readonly ticketId: string;
  readonly headSha: string;
  readonly baseRefOid?: string;
  readonly requiredSeats: readonly RequiredSeatSpec[];
  readonly policyVersion: string;
  readonly maxFixRounds?: number;
  readonly maxRequeuePerTicket?: number;
  readonly mode?: ReviewRoundStartMode;
}

export type StartOrResumeReviewRoundResult =
  | {
      readonly ok: true;
      readonly action: "dispatch_round";
      readonly idempotent: boolean;
      readonly round: number;
      readonly headSha: string;
      readonly baseRefOid?: string;
      readonly roundKind: ReviewRoundKind;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly roundsExecuted: number;
      readonly regressionChecklist: readonly AnonymizedRegressionItem[];
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
      readonly dispatchPlan: RoundDispatchPlan;
    }
  | {
      readonly ok: true;
      readonly action: "approved";
      readonly idempotent?: boolean;
      readonly approvedRound: number;
      readonly approvedHeadSha: string;
      readonly approvedBaseRefOid?: string;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly roundsExecuted: number;
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
    }
  | {
      readonly ok: true;
      readonly action: "human_queue";
      readonly reasonCode: "max_base_drift_requeues_exceeded";
      readonly reason: string;
      readonly approvedRound?: number;
      readonly approvedHeadSha?: string;
      readonly approvedBaseRefOid?: string;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly maxRequeuePerTicket: number;
      readonly roundsExecuted: number;
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
    }
  | {
      readonly ok: true;
      readonly action: "circuit_breaker";
      readonly scope: "ticket";
      readonly breakerReason: "max_fix_rounds_exceeded";
      readonly lastFailedRound: number;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly roundsExecuted: number;
      readonly maxFixRounds: number;
      readonly blockingDefects: readonly ReviewDefect[];
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
    }
  | {
      readonly ok: true;
      readonly action: "needs_fix";
      readonly lastFailedRound: number;
      readonly nextFixRound: number;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly roundsExecuted: number;
      readonly maxFixRounds: number;
      readonly regressionChecklist: readonly AnonymizedRegressionItem[];
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
    }
  | {
      readonly ok: true;
      readonly action: "needs_premise_attack";
      readonly lastFailedRound: number;
      readonly nextFixRound: number;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly roundsExecuted: number;
      readonly maxFixRounds: number;
      readonly regressionChecklist: readonly AnonymizedRegressionItem[];
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
      readonly triggeredPremises: readonly TriggeredPremiseFailure[];
    }
  | {
      readonly ok: false;
      readonly code:
        | "invalid_contract"
        | "run_id_mismatch"
        | "contract_conflict"
        | "premise_attack_required"
        | "invalid_state_transition"
        | "run_not_running";
      readonly reason: string;
      readonly inactiveStatus?: InactiveRunStatus;
    };

export interface RecordRoundVerdictsOptions {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly ticketId: string;
  readonly round: number;
  readonly verdicts: readonly unknown[];
  readonly failedDispatchReason?: string;
  readonly autoFinalize?: boolean;
  readonly maxFixRounds?: number;
}

export type RecordRoundVerdictsResult =
  | {
      readonly ok: true;
      readonly roundStatus: ReviewRoundStatus;
      readonly evaluation: RoundEvaluationResult;
      readonly redactedPrComment: string;
      readonly rejectedVerdicts: readonly {
        readonly code: LedgerRejectionCode;
        readonly reason: string;
      }[];
      readonly outcome:
        | {
            readonly status: "open";
            readonly currentRound: number;
            readonly currentHeadSha: string;
            readonly currentBaseRefOid?: string;
            readonly fixRoundsUsed: number;
            readonly baseDriftRequeuesUsed: number;
            readonly roundsExecuted: number;
            readonly missingSeatIds: readonly string[];
            readonly regressionChecklist: readonly AnonymizedRegressionItem[];
            readonly premiseStreaks: Readonly<Record<string, number>>;
            readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
          }
        | {
            readonly status: "approved";
            readonly approvedRound: number;
            readonly approvedHeadSha: string;
            readonly approvedBaseRefOid?: string;
            readonly fixRoundsUsed: number;
            readonly baseDriftRequeuesUsed: number;
            readonly roundsExecuted: number;
            readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
          }
        | {
            readonly status: "needs_fix";
            readonly lastFailedRound: number;
            readonly nextFixRound: number;
            readonly fixRoundsUsed: number;
            readonly baseDriftRequeuesUsed: number;
            readonly roundsExecuted: number;
            readonly maxFixRounds: number;
            readonly regressionChecklist: readonly AnonymizedRegressionItem[];
            readonly premiseStreaks: Readonly<Record<string, number>>;
            readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
          }
        | {
            readonly status: "needs_premise_attack";
            readonly lastFailedRound: number;
            readonly nextFixRound: number;
            readonly fixRoundsUsed: number;
            readonly baseDriftRequeuesUsed: number;
            readonly roundsExecuted: number;
            readonly maxFixRounds: number;
            readonly regressionChecklist: readonly AnonymizedRegressionItem[];
            readonly premiseStreaks: Readonly<Record<string, number>>;
            readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
            readonly triggeredPremises: readonly TriggeredPremiseFailure[];
          }
        | {
            readonly status: "circuit_breaker";
            readonly scope: "ticket";
            readonly breakerReason: "max_fix_rounds_exceeded";
            readonly lastFailedRound: number;
            readonly fixRoundsUsed: number;
            readonly baseDriftRequeuesUsed: number;
            readonly roundsExecuted: number;
            readonly maxFixRounds: number;
            readonly blockingDefects: readonly ReviewDefect[];
            readonly premiseStreaks: Readonly<Record<string, number>>;
            readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
          };
    }
  | {
      readonly ok: false;
      readonly code: "invalid_contract" | "round_not_found" | "run_not_running";
      readonly reason: string;
      readonly inactiveStatus?: InactiveRunStatus;
    };

export interface SubmitPremiseReflectionsOptions {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly ticketId: string;
  readonly attacks: readonly PremiseAttackInput[];
  readonly maxFixRounds?: number;
}

export type SubmitPremiseReflectionsResult =
  | {
      readonly ok: true;
      readonly status: "needs_fix";
      readonly persistedCount: number;
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
    }
  | {
      readonly ok: false;
      readonly code:
        | "invalid_contract"
        | "premise_attack_not_required"
        | "invalid_premise_attack"
        | "premise_not_triggered"
        | "premise_attack_required"
        | "run_not_running";
      readonly reason: string;
      readonly inactiveStatus?: InactiveRunStatus;
    };

export interface MergeGateLedgerQuery {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly baseRefOid?: string;
}

export type MergeGateLedgerReleaseResult =
  | {
      readonly ok: true;
      readonly evaluation: RoundEvaluationResult;
      readonly hasCompleteVerifierEvidence: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | "run_id_mismatch"
        | "ledger_round_not_found"
        | "ledger_round_superseded"
        | "ledger_head_sha_mismatch"
        | "ledger_base_ref_mismatch"
        | "ledger_contradictory_verdict"
        | "ledger_missing_seat"
        | "ledger_seat_failed";
      readonly reason: string;
      readonly evaluation?: RoundEvaluationResult;
    };

export interface RedactedSeatVerdictSummary {
  readonly seatId: string;
  readonly role: SeatRole;
  readonly verdict: SeatVerdictValue;
  readonly summary: string;
  readonly blockingDefectCount: number;
  readonly verifiedCommands?: readonly string[];
}

export interface RedactedLedgerRoundSummary {
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly baseRefOid?: string;
  readonly roundKind?: ReviewRoundKind;
  readonly status: ReviewRoundStatus;
  readonly seatVerdicts: readonly RedactedSeatVerdictSummary[];
}

export class LedgerValidationError extends CheckpointValidationError {
  override readonly name = "LedgerValidationError";

  constructor(path: string, reason: string) {
    super(path, reason, "run ledger");
  }
}

function isValidOptionalString(value: unknown): boolean {
  return value === undefined || isNonEmptyString(value);
}

function isValidOptionalPositiveInt(value: unknown): boolean {
  return value === undefined || isPositiveInteger(value);
}

function hasValidOptionalDefectFields(raw: Record<string, unknown>): boolean {
  return (
    isValidOptionalString(raw.filePath) &&
    isValidOptionalPositiveInt(raw.line) &&
    isValidOptionalString(raw.recommendation)
  );
}

function pickOptionalDefectFields(raw: Record<string, unknown>): {
  readonly filePath?: string;
  readonly line?: number;
  readonly recommendation?: string;
} {
  const fields: { filePath?: string; line?: number; recommendation?: string } = {};
  if (typeof raw.filePath === "string") {
    fields.filePath = raw.filePath;
  }
  if (typeof raw.line === "number") {
    fields.line = raw.line;
  }
  if (typeof raw.recommendation === "string") {
    fields.recommendation = raw.recommendation;
  }
  return fields;
}

function parseDefectSeverity(value: unknown): DefectSeverity | undefined {
  return value === "blocking" || value === "non_blocking" ? value : undefined;
}

function parseDefectCore(raw: Record<string, unknown>):
  | {
      readonly id: string;
      readonly gate: string;
      readonly premise: string;
      readonly severity: DefectSeverity;
      readonly summary: string;
    }
  | undefined {
  const { id, gate, premise, summary } = raw;
  const severity = parseDefectSeverity(raw.severity);
  if (
    !isNonEmptyString(id) ||
    !isNonEmptyString(gate) ||
    !isNonEmptyString(premise) ||
    !isNonEmptyString(summary) ||
    severity === undefined
  ) {
    return undefined;
  }
  return { id, gate, premise, severity, summary };
}

function parseReviewDefect(raw: unknown): ReviewDefect | undefined {
  if (!isPlainRecord(raw) || !hasValidOptionalDefectFields(raw)) {
    return undefined;
  }
  const core = parseDefectCore(raw);
  if (core === undefined) {
    return undefined;
  }
  return {
    ...core,
    ...pickOptionalDefectFields(raw),
  };
}

function parseDefectsList(raw: unknown): readonly ReviewDefect[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const parsed: ReviewDefect[] = [];
  for (const item of raw) {
    const defect = parseReviewDefect(item);
    if (!defect) {
      return undefined;
    }
    parsed.push(defect);
  }
  return parsed;
}

function parseArtifactRefs(
  raw: unknown,
  allowEmpty: boolean,
): readonly string[] | undefined {
  if (!Array.isArray(raw) || (!allowEmpty && raw.length === 0)) {
    return undefined;
  }
  const refs: string[] = [];
  for (const entry of raw) {
    if (!isNonEmptyString(entry)) {
      return undefined;
    }
    refs.push(entry);
  }
  return refs;
}

function parseCommandEvidence(
  raw: unknown,
  allowEmptyArtifactRefs: boolean,
): VerificationCommandEvidence | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const { command, exitCode } = raw;
  const artifactRefs = parseArtifactRefs(
    raw.artifactRefs,
    allowEmptyArtifactRefs,
  );
  if (
    !isNonEmptyString(command) ||
    typeof exitCode !== "number" ||
    !Number.isSafeInteger(exitCode) ||
    artifactRefs === undefined
  ) {
    return undefined;
  }
  return { command, exitCode, artifactRefs };
}

function parseCommandEvidenceList(
  rawCommands: unknown,
  allowEmptyArtifactRefs = false,
): readonly VerificationCommandEvidence[] | undefined {
  if (!Array.isArray(rawCommands) || rawCommands.length === 0) {
    return undefined;
  }
  const commands: VerificationCommandEvidence[] = [];
  for (const item of rawCommands) {
    const parsedCmd = parseCommandEvidence(item, allowEmptyArtifactRefs);
    if (!parsedCmd) {
      return undefined;
    }
    commands.push(parsedCmd);
  }
  return commands;
}

function parseSeatRole(value: unknown): SeatRole | undefined {
  return value === "Reviewer" || value === "Verifier" ? value : undefined;
}

function parseVerdictValue(value: unknown): SeatVerdictValue | undefined {
  return value === "PASS" || value === "FAIL" ? value : undefined;
}

function parseEnvelopeIdentity(raw: Record<string, unknown>):
  | {
      readonly runId: string;
      readonly ticketId: string;
      readonly seatId: string;
      readonly summary: string;
    }
  | undefined {
  const { runId, ticketId, seatId, summary } = raw;
  if (
    !isNonEmptyString(runId) ||
    !isNonEmptyString(ticketId) ||
    !isNonEmptyString(seatId) ||
    !isNonEmptyString(summary)
  ) {
    return undefined;
  }
  return { runId, ticketId, seatId, summary };
}

interface ParsedEnvelopeHeader {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly seatId: string;
  readonly role: SeatRole;
  readonly summary: string;
}

function parseEnvelopeHeader(
  raw: Record<string, unknown>,
): ParsedEnvelopeHeader | undefined {
  const identity = parseEnvelopeIdentity(raw);
  const { round, headSha } = raw;
  const role = parseSeatRole(raw.role);
  if (
    identity === undefined ||
    !isPositiveInteger(round) ||
    !isValidGitSha(headSha) ||
    role === undefined
  ) {
    return undefined;
  }
  return { ...identity, round, headSha, role };
}

function isValidStoredSeatSpec(raw: unknown): boolean {
  return (
    isPlainRecord(raw) &&
    isNonEmptyString(raw.seatId) &&
    isEnumString(raw.role, VALID_SEAT_ROLES) &&
    isValidOptionalString(raw.model) &&
    isValidOptionalString(raw.cli)
  );
}

function isValidOptionalGitSha(value: unknown): boolean {
  return value === undefined || isValidGitSha(value);
}

function isValidOptionalRoundKind(value: unknown): boolean {
  return value === undefined || isEnumString(value, VALID_ROUND_KINDS);
}

function hasValidStoredContractBindings(
  raw: Record<string, unknown>,
): boolean {
  const baseValid =
    raw.roundKind === "base_drift_reverify"
      ? isValidGitSha(raw.baseRefOid)
      : isValidOptionalGitSha(raw.baseRefOid);
  return (
    baseValid &&
    isValidOptionalRoundKind(raw.roundKind) &&
    isValidOptionalPositiveInt(raw.supersededApprovedRound) &&
    isValidOptionalGitSha(raw.driftFromBaseRefOid)
  );
}

function hasValidStoredRequiredSeats(raw: unknown): boolean {
  return (
    Array.isArray(raw) &&
    raw.length > 0 &&
    raw.every((seat) => isValidStoredSeatSpec(seat))
  );
}

function isValidStoredContract(raw: unknown, expectedRunId: string): boolean {
  return (
    isPlainRecord(raw) &&
    raw.runId === expectedRunId &&
    hasNonEmptyStrings(raw, ["ticketId", "policyVersion", "openedAt"]) &&
    isPositiveInteger(raw.round) &&
    isPositiveInteger(raw.openedAtEpoch) &&
    isValidGitSha(raw.headSha) &&
    hasValidStoredContractBindings(raw) &&
    hasValidStoredRequiredSeats(raw.requiredSeats)
  );
}

function isValidStoredVerifierEvidence(raw: unknown): boolean {
  return (
    isPlainRecord(raw) &&
    isValidGitSha(raw.checkoutSha) &&
    raw.cleanCheckout === true &&
    parseCommandEvidenceList(raw.commands, true) !== undefined
  );
}

function isValidStoredVerdict(raw: unknown, seatKey: string): boolean {
  if (
    !isPlainRecord(raw) ||
    parseEnvelopeHeader(raw) === undefined ||
    raw.seatId !== seatKey ||
    parseVerdictValue(raw.verdict) === undefined ||
    !isNonEmptyString(raw.recordedAt) ||
    !isPositiveInteger(raw.recordedAtEpoch) ||
    parseDefectsList(raw.defects) === undefined
  ) {
    return false;
  }
  return raw.role !== "Verifier" || isValidStoredVerifierEvidence(raw.evidence);
}

function isValidStoredRoundRecord(
  raw: unknown,
  expectedRunId: string,
): boolean {
  if (
    !isPlainRecord(raw) ||
    !isValidStoredContract(raw.contract, expectedRunId) ||
    !isEnumString(raw.status, VALID_ROUND_STATUSES) ||
    !isValidOptionalString(raw.finalizedAt) ||
    !isValidOptionalString(raw.finalizationReason) ||
    !isPlainRecord(raw.verdicts)
  ) {
    return false;
  }
  return Object.entries(raw.verdicts).every(([seatKey, entry]) =>
    isValidStoredVerdict(entry, seatKey),
  );
}

function hasValidImbalanceActors(actors: unknown): boolean {
  if (actors === undefined) {
    return true;
  }
  return (
    Array.isArray(actors) &&
    actors.length > 0 &&
    actors.every((actor) => isNonEmptyString(actor))
  );
}

function isValidStoredPremiseAttack(raw: unknown): boolean {
  return (
    isPlainRecord(raw) &&
    hasNonEmptyStrings(raw, [
      "ticketId",
      "gate",
      "premise",
      "premiseStatement",
      "removalAction",
      "recordedAt",
    ]) &&
    isPositiveInteger(raw.afterRound) &&
    isPositiveInteger(raw.recordedAtEpoch) &&
    hasValidImbalanceActors(raw.imbalanceActors)
  );
}

function isValidStoredPremiseAttacks(raw: unknown): boolean {
  return (
    raw === undefined ||
    (Array.isArray(raw) && raw.every((entry) => isValidStoredPremiseAttack(entry)))
  );
}

function isLedgerDocument(
  value: unknown,
  expectedRunId: string,
): value is RunLedger {
  return (
    isPlainRecord(value) &&
    value.schemaVersion === 1 &&
    value.runId === expectedRunId &&
    Array.isArray(value.rounds) &&
    value.rounds.every((round) => isValidStoredRoundRecord(round, expectedRunId)) &&
    isValidStoredPremiseAttacks(value.premiseAttacks)
  );
}

function createLedgerArtifactCodec(
  expectedRunId: string,
): ArtifactCodec<RunLedger> {
  return {
    parse: (raw, filePath) => {
      if (!isLedgerDocument(raw, expectedRunId)) {
        throw new LedgerValidationError(
          filePath,
          `ledger schemaVersion must be 1, runId must match "${expectedRunId}", rounds must be valid, and optional premiseAttacks must be valid`,
        );
      }
      return raw;
    },
    onInvalidJson: (filePath) =>
      new LedgerValidationError(filePath, "ledger file contains invalid JSON"),
    onMissing: () => ({
      schemaVersion: 1,
      runId: expectedRunId,
      rounds: [],
    }),
  };
}

function loadRunLedgerInternal(controlPlane: RunControlPlane): RunLedger {
  return controlPlane.inspect.artifact(
    "run_ledger",
    createLedgerArtifactCodec(controlPlane.inspect.paths.runId),
  );
}

function findRoundEntry(
  rounds: readonly ReviewRoundRecord[],
  ticketId: string,
  round: number,
): { readonly index: number; readonly round: ReviewRoundRecord } | undefined {
  for (const [index, entry] of rounds.entries()) {
    if (
      entry.contract.ticketId === ticketId &&
      entry.contract.round === round
    ) {
      return { index, round: entry };
    }
  }
  return undefined;
}

function replaceRoundAt(
  rounds: readonly ReviewRoundRecord[],
  index: number,
  updated: ReviewRoundRecord,
): ReviewRoundRecord[] {
  const copy = [...rounds];
  copy[index] = updated;
  return copy;
}

function validateSeatEntry(seat: RequiredSeatSpec): RequiredSeatSpec | undefined {
  if (!isNonEmptyString(seat.seatId) || !VALID_SEAT_ROLES.has(seat.role)) {
    return undefined;
  }
  const normalized: {
    seatId: string;
    role: SeatRole;
    model?: string;
    cli?: string;
  } = { seatId: seat.seatId, role: seat.role };
  if (isNonEmptyString(seat.model)) {
    normalized.model = seat.model;
  }
  if (isNonEmptyString(seat.cli)) {
    normalized.cli = seat.cli;
  }
  return normalized;
}

function validateRequiredSeats(
  seats: readonly RequiredSeatSpec[],
):
  | { readonly ok: true; readonly seats: readonly RequiredSeatSpec[] }
  | { readonly ok: false; readonly reason: string } {
  const seen = new Set<string>();
  const rolesPresent = new Set<SeatRole>();
  const normalized: RequiredSeatSpec[] = [];

  for (const rawSeat of seats) {
    const seat = validateSeatEntry(rawSeat);
    if (!seat || seen.has(seat.seatId)) {
      return {
        ok: false,
        reason: "requiredSeats must contain unique seats with valid seatId and role",
      };
    }
    seen.add(seat.seatId);
    rolesPresent.add(seat.role);
    normalized.push(seat);
  }

  if (!rolesPresent.has("Reviewer") || !rolesPresent.has("Verifier")) {
    return {
      ok: false,
      reason:
        "requiredSeats must include at least one Reviewer and at least one Verifier",
    };
  }
  return { ok: true, seats: normalized };
}

function contractSignature(contract: {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly baseRefOid?: string;
  readonly requiredSeats: readonly RequiredSeatSpec[];
  readonly policyVersion: string;
}): string {
  return JSON.stringify({
    runId: contract.runId,
    ticketId: contract.ticketId,
    round: contract.round,
    headSha: contract.headSha,
    ...(contract.baseRefOid !== undefined
      ? { baseRefOid: contract.baseRefOid }
      : {}),
    requiredSeats: contract.requiredSeats,
    policyVersion: contract.policyVersion,
  });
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

function buildContractBindingFields(contract: ReviewRoundContract): {
  readonly baseRefOid?: string;
  readonly roundKind?: ReviewRoundKind;
} {
  return {
    ...(contract.baseRefOid !== undefined
      ? { baseRefOid: contract.baseRefOid }
      : {}),
    ...(contract.roundKind !== undefined
      ? { roundKind: contract.roundKind }
      : {}),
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
    ...buildContractBindingFields(contract),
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
    ...buildContractBindingFields(contract),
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

function buildRoundDispatchPlan(
  contract: ReviewRoundContract,
  regressionChecklist: readonly AnonymizedRegressionItem[],
  recordedSeatIds?: ReadonlySet<string>,
): RoundDispatchPlan {
  const reviewers: ReviewerDispatchSpec[] = [];
  const verifiers: VerifierDispatchSpec[] = [];

  for (const seat of contract.requiredSeats) {
    if (recordedSeatIds?.has(seat.seatId)) {
      continue;
    }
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
    ...buildContractBindingFields(contract),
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

function normalizeSignatureSegment(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function buildPremiseSignatureKey(gate: string, premise: string): string {
  return `${normalizeSignatureSegment(gate)}::${normalizeSignatureSegment(premise)}`;
}

function computePremiseStreaks(
  fixRound: number,
  previousStreaks: Readonly<Record<string, number>>,
  blockingDefects: readonly ReviewDefect[],
): {
  readonly premiseStreaks: Record<string, number>;
  readonly triggeredPremises: TriggeredPremiseFailure[];
} {
  if (fixRound === 0) {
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

function matchesSeatIdentity(
  verdict: RecordedSeatVerdict,
  seat: RequiredSeatSpec,
  query: {
    readonly runId: string;
    readonly ticketId: string;
    readonly round: number;
    readonly headSha: string;
  },
): boolean {
  return (
    verdict.runId === query.runId &&
    verdict.ticketId === query.ticketId &&
    verdict.round === query.round &&
    verdict.headSha === query.headSha &&
    verdict.seatId === seat.seatId &&
    verdict.role === seat.role
  );
}

function isValidStoredVerifierPass(
  verdict: RecordedVerifierVerdict,
  expectedHeadSha: string,
): boolean {
  return (
    verdict.evidence.cleanCheckout === true &&
    verdict.evidence.checkoutSha === expectedHeadSha &&
    verdict.evidence.commands.length > 0 &&
    verdict.evidence.commands.every((cmd) => cmd.exitCode === 0)
  );
}

function isStoredVerdictPassing(
  verdict: RecordedSeatVerdict,
  seat: RequiredSeatSpec,
  query: {
    readonly runId: string;
    readonly ticketId: string;
    readonly round: number;
    readonly headSha: string;
  },
): boolean {
  if (verdict.verdict !== "PASS" || !matchesSeatIdentity(verdict, seat, query)) {
    return false;
  }
  return verdict.role !== "Verifier" || isValidStoredVerifierPass(verdict, query.headSha);
}

function collectBlockingDefects(
  defects: readonly ReviewDefect[],
  target: ReviewDefect[],
): void {
  for (const defect of defects) {
    if (defect.severity === "blocking") {
      target.push(defect);
    }
  }
}

function summarizeSeatVerdicts(
  roundRecord: ReviewRoundRecord,
  query: {
    readonly runId: string;
    readonly ticketId: string;
    readonly round: number;
    readonly headSha: string;
  },
): {
  readonly passedSeatIds: readonly string[];
  readonly failedSeatIds: readonly string[];
  readonly missingSeatIds: readonly string[];
  readonly blockingDefects: readonly ReviewDefect[];
} {
  const passedSeatIds: string[] = [];
  const failedSeatIds: string[] = [];
  const missingSeatIds: string[] = [];
  const blockingDefects: ReviewDefect[] = [];

  for (const seat of roundRecord.contract.requiredSeats) {
    const entry = roundRecord.verdicts[seat.seatId];
    if (!entry) {
      missingSeatIds.push(seat.seatId);
    } else if (isStoredVerdictPassing(entry, seat, query)) {
      passedSeatIds.push(seat.seatId);
    } else {
      failedSeatIds.push(seat.seatId);
      collectBlockingDefects(entry.defects, blockingDefects);
    }
  }

  return { passedSeatIds, failedSeatIds, missingSeatIds, blockingDefects };
}

function buildFailedEvaluation(
  query: MergeGateLedgerQuery,
  reason: string,
): RoundEvaluationResult {
  return {
    verdict: "FAIL",
    runId: query.runId,
    ticketId: query.ticketId,
    round: query.round,
    headSha: query.headSha,
    reason,
    passedSeatIds: [],
    failedSeatIds: [],
    missingSeatIds: [],
    blockingDefects: [],
  };
}

function evaluateRoundRecord(
  roundRecord: ReviewRoundRecord,
  query: MergeGateLedgerQuery,
): RoundEvaluationResult {
  const summary = summarizeSeatVerdicts(roundRecord, query);
  const allPassed =
    summary.missingSeatIds.length === 0 && summary.failedSeatIds.length === 0;
  return {
    verdict: allPassed ? "PASS" : "FAIL",
    runId: query.runId,
    ticketId: query.ticketId,
    round: query.round,
    headSha: query.headSha,
    ...(roundRecord.contract.baseRefOid !== undefined
      ? { baseRefOid: roundRecord.contract.baseRefOid }
      : {}),
    reason: allPassed
      ? "All required seats passed for exact candidate SHA"
      : `Round failed: ${summary.failedSeatIds.length} failed seat(s), ${summary.missingSeatIds.length} missing seat(s)`,
    ...summary,
  };
}

interface ApprovedRoundSnapshot {
  readonly round: number;
  readonly headSha: string;
  readonly baseRefOid?: string;
}

type ReconstructedConvergence =
  | {
      readonly status: "awaiting_round";
      readonly currentRound: number;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly roundsExecuted: number;
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
      readonly regressionChecklist: readonly AnonymizedRegressionItem[];
    }
  | {
      readonly status: "open";
      readonly currentRound: number;
      readonly currentHeadSha: string;
      readonly currentBaseRefOid?: string;
      readonly currentRoundKind: ReviewRoundKind;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly roundsExecuted: number;
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly regressionChecklist: readonly AnonymizedRegressionItem[];
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
      readonly openRound: ReviewRoundRecord;
      readonly lastApproved?: ApprovedRoundSnapshot;
    }
  | {
      readonly status: "approved";
      readonly approvedRound: number;
      readonly approvedHeadSha: string;
      readonly approvedBaseRefOid?: string;
      readonly approvedRoundKind: ReviewRoundKind;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly roundsExecuted: number;
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
    }
  | {
      readonly status: "circuit_breaker";
      readonly scope: "ticket";
      readonly breakerReason: "max_fix_rounds_exceeded";
      readonly lastFailedRound: number;
      readonly lastFailedBaseRefOid?: string;
      readonly lastFailedRoundKind: ReviewRoundKind;
      readonly lastFailedHeadSha: string;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly roundsExecuted: number;
      readonly maxFixRounds: number;
      readonly blockingDefects: readonly ReviewDefect[];
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
    }
  | {
      readonly status: "needs_fix";
      readonly lastFailedRound: number;
      readonly lastFailedHeadSha: string;
      readonly lastFailedBaseRefOid?: string;
      readonly lastFailedRoundKind: ReviewRoundKind;
      readonly nextFixRound: number;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly roundsExecuted: number;
      readonly maxFixRounds: number;
      readonly regressionChecklist: readonly AnonymizedRegressionItem[];
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
    }
  | {
      readonly status: "needs_premise_attack";
      readonly lastFailedRound: number;
      readonly lastFailedHeadSha: string;
      readonly lastFailedBaseRefOid?: string;
      readonly lastFailedRoundKind: ReviewRoundKind;
      readonly nextFixRound: number;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly roundsExecuted: number;
      readonly maxFixRounds: number;
      readonly regressionChecklist: readonly AnonymizedRegressionItem[];
      readonly triggeredPremises: readonly TriggeredPremiseFailure[];
      readonly premiseStreaks: Readonly<Record<string, number>>;
      readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
    };

function effectiveRoundKind(
  roundRecord: ReviewRoundRecord,
  index: number,
): ReviewRoundKind {
  if (roundRecord.contract.roundKind !== undefined) {
    return roundRecord.contract.roundKind;
  }
  return index === 0 ? "initial" : "fix";
}

function listSortedTicketRounds(
  ledger: RunLedger,
  ticketId: string,
): readonly ReviewRoundRecord[] {
  return ledger.rounds
    .filter((entry) => entry.contract.ticketId === ticketId)
    .sort((a, b) => a.contract.round - b.contract.round);
}

function applyPersistedAttacksForRound(
  roundNumber: number,
  ticketAttacks: readonly PersistedPremiseAttackRecord[],
  streaks: Readonly<Record<string, number>>,
  triggered: readonly TriggeredPremiseFailure[],
  appliedAttacks: PersistedPremiseAttackRecord[],
): {
  readonly premiseStreaks: Record<string, number>;
  readonly triggeredPremises: TriggeredPremiseFailure[];
} {
  const nextStreaks: Record<string, number> = { ...streaks };
  let remainingTriggered = [...triggered];
  for (const attack of ticketAttacks) {
    if (attack.afterRound !== roundNumber) {
      continue;
    }
    appliedAttacks.push(attack);
    const targetKey = buildPremiseSignatureKey(attack.gate, attack.premise);
    delete nextStreaks[targetKey];
    remainingTriggered = remainingTriggered.filter(
      (item) => item.signatureKey !== targetKey,
    );
  }
  return { premiseStreaks: nextStreaks, triggeredPremises: remainingTriggered };
}

function buildFinalFailureState(params: {
  readonly lastFailedRound: number;
  readonly lastFailedHeadSha: string;
  readonly lastFailedBaseRefOid?: string;
  readonly lastFailedRoundKind: ReviewRoundKind;
  readonly fixRoundsUsed: number;
  readonly baseDriftRequeuesUsed: number;
  readonly roundsExecuted: number;
  readonly maxFixRounds: number;
  readonly regressionChecklist: readonly AnonymizedRegressionItem[];
  readonly triggeredPremises: readonly TriggeredPremiseFailure[];
  readonly premiseStreaks: Readonly<Record<string, number>>;
  readonly appliedAttacks: readonly PersistedPremiseAttackRecord[];
}): ReconstructedConvergence {
  const shared = {
    lastFailedRound: params.lastFailedRound,
    lastFailedHeadSha: params.lastFailedHeadSha,
    ...(params.lastFailedBaseRefOid !== undefined
      ? { lastFailedBaseRefOid: params.lastFailedBaseRefOid }
      : {}),
    lastFailedRoundKind: params.lastFailedRoundKind,
    nextFixRound: params.fixRoundsUsed + 1,
    fixRoundsUsed: params.fixRoundsUsed,
    baseDriftRequeuesUsed: params.baseDriftRequeuesUsed,
    roundsExecuted: params.roundsExecuted,
    maxFixRounds: params.maxFixRounds,
    regressionChecklist: params.regressionChecklist,
    premiseStreaks: params.premiseStreaks,
    premiseAttacks: [...params.appliedAttacks],
  };
  if (params.triggeredPremises.length > 0) {
    return {
      status: "needs_premise_attack",
      ...shared,
      triggeredPremises: params.triggeredPremises,
    };
  }
  return { status: "needs_fix", ...shared };
}

interface ConvergenceWalkState {
  premiseStreaks: Record<string, number>;
  regressionChecklist: readonly AnonymizedRegressionItem[];
  readonly appliedAttacks: PersistedPremiseAttackRecord[];
  fixRoundsUsed: number;
  baseDriftRequeuesUsed: number;
  roundsExecuted: number;
  lastApproved?: ApprovedRoundSnapshot & { readonly roundKind: ReviewRoundKind };
}

function buildOpenConvergenceState(
  roundRecord: ReviewRoundRecord,
  kind: ReviewRoundKind,
  walk: ConvergenceWalkState,
  ticketAttacks: readonly PersistedPremiseAttackRecord[],
): Extract<ReconstructedConvergence, { readonly status: "open" }> {
  return {
    status: "open",
    currentRound: roundRecord.contract.round,
    currentHeadSha: roundRecord.contract.headSha,
    ...(roundRecord.contract.baseRefOid !== undefined
      ? { currentBaseRefOid: roundRecord.contract.baseRefOid }
      : {}),
    currentRoundKind: kind,
    fixRoundsUsed: walk.fixRoundsUsed,
    baseDriftRequeuesUsed: walk.baseDriftRequeuesUsed,
    roundsExecuted: walk.roundsExecuted,
    premiseStreaks: walk.premiseStreaks,
    regressionChecklist: walk.regressionChecklist,
    premiseAttacks: ticketAttacks,
    openRound: roundRecord,
    ...(walk.lastApproved !== undefined
      ? {
          lastApproved: {
            round: walk.lastApproved.round,
            headSha: walk.lastApproved.headSha,
            ...(walk.lastApproved.baseRefOid !== undefined
              ? { baseRefOid: walk.lastApproved.baseRefOid }
              : {}),
          },
        }
      : {}),
  };
}

function buildApprovedConvergenceState(
  approved: ApprovedRoundSnapshot & { readonly roundKind: ReviewRoundKind },
  walk: ConvergenceWalkState,
): Extract<ReconstructedConvergence, { readonly status: "approved" }> {
  return {
    status: "approved",
    approvedRound: approved.round,
    approvedHeadSha: approved.headSha,
    ...(approved.baseRefOid !== undefined
      ? { approvedBaseRefOid: approved.baseRefOid }
      : {}),
    approvedRoundKind: approved.roundKind,
    fixRoundsUsed: walk.fixRoundsUsed,
    baseDriftRequeuesUsed: walk.baseDriftRequeuesUsed,
    roundsExecuted: walk.roundsExecuted,
    premiseStreaks: {},
    premiseAttacks: walk.appliedAttacks,
  };
}

function advanceRoundCounts(walk: ConvergenceWalkState, kind: ReviewRoundKind): void {
  if (kind === "fix") {
    walk.fixRoundsUsed += 1;
  } else if (kind === "base_drift_reverify") {
    walk.baseDriftRequeuesUsed += 1;
  }
}

function processFailedRound(params: {
  readonly roundRecord: ReviewRoundRecord;
  readonly kind: ReviewRoundKind;
  readonly evaluation: RoundEvaluationResult;
  readonly walk: ConvergenceWalkState;
  readonly ticketAttacks: readonly PersistedPremiseAttackRecord[];
  readonly maxFixRounds: number;
  readonly isLast: boolean;
}): ReconstructedConvergence | undefined {
  const { roundRecord, kind, evaluation, walk, maxFixRounds, isLast } = params;
  if (walk.fixRoundsUsed >= maxFixRounds) {
    return {
      status: "circuit_breaker",
      scope: "ticket",
      breakerReason: "max_fix_rounds_exceeded",
      lastFailedRound: roundRecord.contract.round,
      lastFailedHeadSha: roundRecord.contract.headSha,
      ...(roundRecord.contract.baseRefOid !== undefined
        ? { lastFailedBaseRefOid: roundRecord.contract.baseRefOid }
        : {}),
      lastFailedRoundKind: kind,
      fixRoundsUsed: walk.fixRoundsUsed,
      baseDriftRequeuesUsed: walk.baseDriftRequeuesUsed,
      roundsExecuted: walk.roundsExecuted,
      maxFixRounds,
      blockingDefects: evaluation.blockingDefects,
      premiseStreaks: walk.premiseStreaks,
      premiseAttacks: walk.appliedAttacks,
    };
  }
  const streakFixRound = kind === "fix" ? walk.fixRoundsUsed : 0;
  const streaks = computePremiseStreaks(
    streakFixRound,
    walk.premiseStreaks,
    evaluation.blockingDefects,
  );
  const afterAttack = applyPersistedAttacksForRound(
    roundRecord.contract.round,
    params.ticketAttacks,
    streaks.premiseStreaks,
    streaks.triggeredPremises,
    walk.appliedAttacks,
  );
  walk.premiseStreaks = afterAttack.premiseStreaks;
  walk.regressionChecklist = toRegressionChecklist(evaluation.blockingDefects);
  if (!isLast) {
    return undefined;
  }
  return buildFinalFailureState({
    lastFailedRound: roundRecord.contract.round,
    lastFailedHeadSha: roundRecord.contract.headSha,
    ...(roundRecord.contract.baseRefOid !== undefined
      ? { lastFailedBaseRefOid: roundRecord.contract.baseRefOid }
      : {}),
    lastFailedRoundKind: kind,
    fixRoundsUsed: walk.fixRoundsUsed,
    baseDriftRequeuesUsed: walk.baseDriftRequeuesUsed,
    roundsExecuted: walk.roundsExecuted,
    maxFixRounds,
    regressionChecklist: walk.regressionChecklist,
    triggeredPremises: afterAttack.triggeredPremises,
    premiseStreaks: walk.premiseStreaks,
    appliedAttacks: walk.appliedAttacks,
  });
}

function recordPassedRoundInWalk(
  roundRecord: ReviewRoundRecord,
  kind: ReviewRoundKind,
  walk: ConvergenceWalkState,
  isLast: boolean,
): ReconstructedConvergence | undefined {
  walk.lastApproved = {
    round: roundRecord.contract.round,
    headSha: roundRecord.contract.headSha,
    ...(roundRecord.contract.baseRefOid !== undefined
      ? { baseRefOid: roundRecord.contract.baseRefOid }
      : {}),
    roundKind: kind,
  };
  walk.premiseStreaks = {};
  walk.regressionChecklist = [];
  return isLast
    ? buildApprovedConvergenceState(walk.lastApproved, walk)
    : undefined;
}

function processFinalizedRoundInWalk(params: {
  readonly runId: string;
  readonly ticketId: string;
  readonly roundRecord: ReviewRoundRecord;
  readonly kind: ReviewRoundKind;
  readonly walk: ConvergenceWalkState;
  readonly ticketAttacks: readonly PersistedPremiseAttackRecord[];
  readonly maxFixRounds: number;
  readonly isLast: boolean;
}): ReconstructedConvergence | undefined {
  params.walk.roundsExecuted += 1;
  const evaluation = evaluateRoundRecord(params.roundRecord, {
    runId: params.runId,
    ticketId: params.ticketId,
    round: params.roundRecord.contract.round,
    headSha: params.roundRecord.contract.headSha,
  });
  if (params.roundRecord.status === "passed" && evaluation.verdict === "PASS") {
    return recordPassedRoundInWalk(
      params.roundRecord,
      params.kind,
      params.walk,
      params.isLast,
    );
  }
  return processFailedRound({
    roundRecord: params.roundRecord,
    kind: params.kind,
    evaluation,
    walk: params.walk,
    ticketAttacks: params.ticketAttacks,
    maxFixRounds: params.maxFixRounds,
    isLast: params.isLast,
  });
}

function reconstructTicketConvergence(
  ledger: RunLedger,
  ticketId: string,
  maxFixRounds: number,
): ReconstructedConvergence {
  const ticketRounds = listSortedTicketRounds(ledger, ticketId);
  const ticketAttacks = (ledger.premiseAttacks ?? []).filter(
    (entry) => entry.ticketId === ticketId,
  );
  const walk: ConvergenceWalkState = {
    premiseStreaks: {},
    regressionChecklist: [],
    appliedAttacks: [],
    fixRoundsUsed: 0,
    baseDriftRequeuesUsed: 0,
    roundsExecuted: 0,
  };

  for (const [i, roundRecord] of ticketRounds.entries()) {
    const kind = effectiveRoundKind(roundRecord, i);
    advanceRoundCounts(walk, kind);
    if (roundRecord.status === "superseded") {
      continue;
    }
    if (roundRecord.status === "open") {
      return buildOpenConvergenceState(roundRecord, kind, walk, ticketAttacks);
    }
    const finalizedOutcome = processFinalizedRoundInWalk({
      runId: ledger.runId,
      ticketId,
      roundRecord,
      kind,
      walk,
      ticketAttacks,
      maxFixRounds,
      isLast: i === ticketRounds.length - 1,
    });
    if (finalizedOutcome !== undefined) {
      return finalizedOutcome;
    }
  }

  if (walk.lastApproved !== undefined) {
    return buildApprovedConvergenceState(walk.lastApproved, walk);
  }
  return {
    status: "awaiting_round",
    currentRound: 1,
    fixRoundsUsed: 0,
    baseDriftRequeuesUsed: walk.baseDriftRequeuesUsed,
    roundsExecuted: 0,
    premiseStreaks: {},
    premiseAttacks: [],
    regressionChecklist: [],
  };
}

interface ValidatedStartOrResumeBase {
  readonly runId: string;
  readonly seats: readonly RequiredSeatSpec[];
  readonly maxFixRounds: number;
  readonly maxRequeuePerTicket: number;
}

type ValidatedStartOrResumeModeAndBase =
  | {
      readonly mode: "start_or_resume" | "open_fix_round";
      readonly baseRefOid?: string;
    }
  | {
      readonly mode: "reverify_after_base_drift";
      readonly baseRefOid: string;
    };

type ValidatedStartOrResumeOptions = ValidatedStartOrResumeBase &
  ValidatedStartOrResumeModeAndBase;

function parseStartOrResumeModeAndBase(
  mode: string,
  baseRefOid: string | undefined,
): ValidatedStartOrResumeModeAndBase | undefined {
  if (mode === "reverify_after_base_drift") {
    return isValidGitSha(baseRefOid) ? { mode, baseRefOid } : undefined;
  }
  if (mode !== "start_or_resume" && mode !== "open_fix_round") {
    return undefined;
  }
  if (!isValidOptionalGitSha(baseRefOid)) {
    return undefined;
  }
  return baseRefOid !== undefined ? { mode, baseRefOid } : { mode };
}

function hasValidStartOrResumeCoreScalars(
  options: StartOrResumeReviewRoundOptions,
  maxFixRounds: number,
  maxRequeuePerTicket: number,
): boolean {
  return (
    isNonEmptyString(options.ticketId) &&
    isValidGitSha(options.headSha) &&
    isNonEmptyString(options.policyVersion) &&
    isPositiveInteger(maxFixRounds) &&
    isPositiveInteger(maxRequeuePerTicket)
  );
}

function validateStartOrResumeOptions(
  options: StartOrResumeReviewRoundOptions,
):
  | ({ readonly ok: true } & ValidatedStartOrResumeOptions)
  | {
      readonly ok: false;
      readonly code: "invalid_contract" | "run_id_mismatch";
      readonly reason: string;
    } {
  const expectedRunId = options.controlPlane.inspect.paths.runId;
  const runId = options.runId ?? expectedRunId;
  if (runId !== expectedRunId) {
    return {
      ok: false,
      code: "run_id_mismatch",
      reason: `Contract runId "${runId}" does not match control plane runId "${expectedRunId}"`,
    };
  }
  const maxFixRounds = options.maxFixRounds ?? DEFAULT_MAX_FIX_ROUNDS;
  const maxRequeuePerTicket =
    options.maxRequeuePerTicket ?? DEFAULT_MAX_REQUEUE_PER_TICKET;
  const modeAndBase = parseStartOrResumeModeAndBase(
    options.mode ?? "start_or_resume",
    options.baseRefOid,
  );
  if (
    modeAndBase === undefined ||
    !hasValidStartOrResumeCoreScalars(options, maxFixRounds, maxRequeuePerTicket)
  ) {
    return {
      ok: false,
      code: "invalid_contract",
      reason:
        "ticketId, headSha, baseRefOid, policyVersion, maxFixRounds, maxRequeuePerTicket, and mode must be valid contract fields",
    };
  }
  const seatCheck = validateRequiredSeats(options.requiredSeats);
  if (!seatCheck.ok) {
    return { ok: false, code: "invalid_contract", reason: seatCheck.reason };
  }
  return {
    ok: true,
    runId,
    seats: seatCheck.seats,
    maxFixRounds,
    maxRequeuePerTicket,
    ...modeAndBase,
  };
}

function openNewRoundInLedger(params: {
  readonly ledger: RunLedger;
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly baseRefOid?: string;
  readonly roundKind: ReviewRoundKind;
  readonly supersededApprovedRound?: number;
  readonly driftFromBaseRefOid?: string;
  readonly seats: readonly RequiredSeatSpec[];
  readonly policyVersion: string;
  readonly fixRoundsUsed: number;
  readonly baseDriftRequeuesUsed: number;
  readonly roundsExecuted: number;
  readonly regressionChecklist: readonly AnonymizedRegressionItem[];
  readonly premiseStreaks: Readonly<Record<string, number>>;
  readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
}): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> {
  const created: ReviewRoundRecord = {
    contract: {
      runId: params.runId,
      ticketId: params.ticketId,
      round: params.round,
      headSha: params.headSha,
      ...(params.baseRefOid !== undefined
        ? { baseRefOid: params.baseRefOid }
        : {}),
      roundKind: params.roundKind,
      ...(params.supersededApprovedRound !== undefined
        ? { supersededApprovedRound: params.supersededApprovedRound }
        : {}),
      ...(params.driftFromBaseRefOid !== undefined
        ? { driftFromBaseRefOid: params.driftFromBaseRefOid }
        : {}),
      requiredSeats: params.seats,
      policyVersion: params.policyVersion,
      openedAt: params.controlPlane.inspect.now(),
      openedAtEpoch: params.expectedEpoch,
    },
    status: "open",
    verdicts: {},
  };
  return {
    commit: true,
    nextValue: {
      ...params.ledger,
      rounds: [...params.ledger.rounds, created],
    },
    result: {
      ok: true,
      action: "dispatch_round",
      idempotent: false,
      round: params.round,
      headSha: params.headSha,
      ...(params.baseRefOid !== undefined
        ? { baseRefOid: params.baseRefOid }
        : {}),
      roundKind: params.roundKind,
      fixRoundsUsed: params.fixRoundsUsed,
      baseDriftRequeuesUsed: params.baseDriftRequeuesUsed,
      roundsExecuted: params.roundsExecuted,
      regressionChecklist: params.regressionChecklist,
      premiseStreaks: params.premiseStreaks,
      premiseAttacks: params.premiseAttacks,
      dispatchPlan: buildRoundDispatchPlan(
        created.contract,
        params.regressionChecklist,
      ),
    },
  };
}

function resumeExistingOpenRound(
  state: Extract<ReconstructedConvergence, { readonly status: "open" }>,
  options: StartOrResumeReviewRoundOptions,
  validated: {
    readonly runId: string;
    readonly seats: readonly RequiredSeatSpec[];
  },
): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> {
  const existingContract = state.openRound.contract;
  const candidateSignature = contractSignature({
    runId: validated.runId,
    ticketId: options.ticketId,
    round: existingContract.round,
    headSha: options.headSha,
    ...(options.baseRefOid !== undefined
      ? { baseRefOid: options.baseRefOid }
      : existingContract.baseRefOid !== undefined &&
          options.mode !== "reverify_after_base_drift"
        ? { baseRefOid: existingContract.baseRefOid }
        : {}),
    requiredSeats: validated.seats,
    policyVersion: options.policyVersion,
  });
  if (contractSignature(existingContract) !== candidateSignature) {
    return {
      commit: false,
      result: {
        ok: false,
        code: "contract_conflict",
        reason: `Round ${existingContract.round} for ticket "${options.ticketId}" is already locked with a different contract`,
      },
    };
  }
  const recordedSeatIds = new Set(Object.keys(state.openRound.verdicts));
  return {
    commit: false,
    result: {
      ok: true,
      action: "dispatch_round",
      idempotent: true,
      round: existingContract.round,
      headSha: existingContract.headSha,
      ...(existingContract.baseRefOid !== undefined
        ? { baseRefOid: existingContract.baseRefOid }
        : {}),
      roundKind: state.currentRoundKind,
      fixRoundsUsed: state.fixRoundsUsed,
      baseDriftRequeuesUsed: state.baseDriftRequeuesUsed,
      roundsExecuted: state.roundsExecuted,
      regressionChecklist: state.regressionChecklist,
      premiseStreaks: state.premiseStreaks,
      premiseAttacks: state.premiseAttacks,
      dispatchPlan: buildRoundDispatchPlan(
        existingContract,
        state.regressionChecklist,
        recordedSeatIds,
      ),
    },
  };
}

function mapTerminalOrWaitingResume(
  state: Exclude<
    ReconstructedConvergence,
    { readonly status: "awaiting_round" | "open" }
  >,
  idempotentApproved?: boolean,
): StartOrResumeReviewRoundResult {
  if (state.status === "approved") {
    return {
      ok: true,
      action: "approved",
      ...(idempotentApproved === true ? { idempotent: true } : {}),
      approvedRound: state.approvedRound,
      approvedHeadSha: state.approvedHeadSha,
      ...(state.approvedBaseRefOid !== undefined
        ? { approvedBaseRefOid: state.approvedBaseRefOid }
        : {}),
      fixRoundsUsed: state.fixRoundsUsed,
      baseDriftRequeuesUsed: state.baseDriftRequeuesUsed,
      roundsExecuted: state.roundsExecuted,
      premiseStreaks: state.premiseStreaks,
      premiseAttacks: state.premiseAttacks,
    };
  }
  if (state.status === "circuit_breaker") {
    return {
      ok: true,
      action: "circuit_breaker",
      scope: "ticket",
      breakerReason: state.breakerReason,
      lastFailedRound: state.lastFailedRound,
      fixRoundsUsed: state.fixRoundsUsed,
      baseDriftRequeuesUsed: state.baseDriftRequeuesUsed,
      roundsExecuted: state.roundsExecuted,
      maxFixRounds: state.maxFixRounds,
      blockingDefects: state.blockingDefects,
      premiseStreaks: state.premiseStreaks,
      premiseAttacks: state.premiseAttacks,
    };
  }
  if (state.status === "needs_premise_attack") {
    return {
      ok: true,
      action: "needs_premise_attack",
      lastFailedRound: state.lastFailedRound,
      nextFixRound: state.nextFixRound,
      fixRoundsUsed: state.fixRoundsUsed,
      baseDriftRequeuesUsed: state.baseDriftRequeuesUsed,
      roundsExecuted: state.roundsExecuted,
      maxFixRounds: state.maxFixRounds,
      regressionChecklist: state.regressionChecklist,
      premiseStreaks: state.premiseStreaks,
      premiseAttacks: state.premiseAttacks,
      triggeredPremises: state.triggeredPremises,
    };
  }
  return {
    ok: true,
    action: "needs_fix",
    lastFailedRound: state.lastFailedRound,
    nextFixRound: state.nextFixRound,
    fixRoundsUsed: state.fixRoundsUsed,
    baseDriftRequeuesUsed: state.baseDriftRequeuesUsed,
    roundsExecuted: state.roundsExecuted,
    maxFixRounds: state.maxFixRounds,
    regressionChecklist: state.regressionChecklist,
    premiseStreaks: state.premiseStreaks,
    premiseAttacks: state.premiseAttacks,
  };
}

function mutateStartOrResumeMode(
  ledger: RunLedger,
  state: ReconstructedConvergence,
  options: StartOrResumeReviewRoundOptions,
  validated: ValidatedStartOrResumeOptions,
): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> {
  if (state.status === "awaiting_round") {
    return openNewRoundInLedger({
      ledger,
      controlPlane: options.controlPlane,
      expectedEpoch: options.expectedEpoch,
      runId: validated.runId,
      ticketId: options.ticketId,
      round: 1,
      headSha: options.headSha,
      ...(options.baseRefOid !== undefined
        ? { baseRefOid: options.baseRefOid }
        : {}),
      roundKind: "initial",
      seats: validated.seats,
      policyVersion: options.policyVersion,
      fixRoundsUsed: 0,
      baseDriftRequeuesUsed: state.baseDriftRequeuesUsed,
      roundsExecuted: 0,
      regressionChecklist: [],
      premiseStreaks: {},
      premiseAttacks: [],
    });
  }
  if (state.status === "open") {
    return resumeExistingOpenRound(state, options, validated);
  }
  return {
    commit: false,
    result: mapTerminalOrWaitingResume(state),
  };
}

function mutateOpenFixRoundMode(
  ledger: RunLedger,
  state: ReconstructedConvergence,
  options: StartOrResumeReviewRoundOptions,
  validated: ValidatedStartOrResumeOptions,
): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> {
  if (state.status === "needs_premise_attack") {
    return {
      commit: false,
      result: {
        ok: false,
        code: "premise_attack_required",
        reason:
          "Must record written premise statement and premise removal before starting the next fix attempt",
      },
    };
  }
  if (state.status !== "needs_fix") {
    return {
      commit: false,
      result: {
        ok: false,
        code: "invalid_state_transition",
        reason: `Cannot open fix round while state is "${state.status}"`,
      },
    };
  }
  const boundBaseRefOid = options.baseRefOid ?? state.lastFailedBaseRefOid;
  return openNewRoundInLedger({
    ledger,
    controlPlane: options.controlPlane,
    expectedEpoch: options.expectedEpoch,
    runId: validated.runId,
    ticketId: options.ticketId,
    round: state.lastFailedRound + 1,
    headSha: options.headSha,
    ...(boundBaseRefOid !== undefined ? { baseRefOid: boundBaseRefOid } : {}),
    roundKind: "fix",
    seats: validated.seats,
    policyVersion: options.policyVersion,
    fixRoundsUsed: state.fixRoundsUsed + 1,
    baseDriftRequeuesUsed: state.baseDriftRequeuesUsed,
    roundsExecuted: state.roundsExecuted,
    regressionChecklist: state.regressionChecklist,
    premiseStreaks: state.premiseStreaks,
    premiseAttacks: state.premiseAttacks,
  });
}

function formatRequeueExhaustedReason(maxRequeuePerTicket: number): string {
  return `Exceeded max base-drift re-verification requeues (${maxRequeuePerTicket}); route ticket to Human Queue`;
}

function formatStaleBaseReason(targetBaseRefOid: string): string {
  return `Stale duplicate base-drift event for superseded baseRefOid "${targetBaseRefOid}"`;
}

interface ConvergenceCounterSnapshot {
  readonly baseDriftRequeuesUsed: number;
  readonly fixRoundsUsed: number;
  readonly roundsExecuted: number;
  readonly premiseStreaks: Readonly<Record<string, number>>;
  readonly premiseAttacks: readonly PersistedPremiseAttackRecord[];
}

function buildRequeueExhaustedOutcome(
  counters: ConvergenceCounterSnapshot,
  maxRequeuePerTicket: number,
  approved?: ApprovedRoundSnapshot,
): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> {
  return {
    commit: false,
    result: {
      ok: true,
      action: "human_queue",
      reasonCode: "max_base_drift_requeues_exceeded",
      reason: formatRequeueExhaustedReason(maxRequeuePerTicket),
      ...(approved !== undefined
        ? {
            approvedRound: approved.round,
            approvedHeadSha: approved.headSha,
            ...(approved.baseRefOid !== undefined
              ? { approvedBaseRefOid: approved.baseRefOid }
              : {}),
          }
        : {}),
      fixRoundsUsed: counters.fixRoundsUsed,
      baseDriftRequeuesUsed: counters.baseDriftRequeuesUsed,
      maxRequeuePerTicket,
      roundsExecuted: counters.roundsExecuted,
      premiseStreaks: counters.premiseStreaks,
      premiseAttacks: counters.premiseAttacks,
    },
  };
}

function isStaleSupersededBase(
  ledger: RunLedger,
  ticketId: string,
  targetBaseRefOid: string,
): boolean {
  const ticketRounds = listSortedTicketRounds(ledger, ticketId);
  const latest = ticketRounds.at(-1);
  if (latest === undefined || latest.contract.baseRefOid === targetBaseRefOid) {
    return false;
  }
  return ticketRounds
    .slice(0, -1)
    .some((entry) => entry.contract.baseRefOid === targetBaseRefOid);
}

function rejectInvalidTransition(
  reason: string,
): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> {
  return {
    commit: false,
    result: {
      ok: false,
      code: "invalid_state_transition",
      reason,
    },
  };
}

function hasBaseDriftRoundForBase(
  ledger: RunLedger,
  ticketId: string,
  baseRefOid: string,
): boolean {
  return ledger.rounds.some(
    (entry) =>
      entry.contract.ticketId === ticketId &&
      entry.contract.roundKind === "base_drift_reverify" &&
      entry.contract.baseRefOid === baseRefOid,
  );
}

function hasRoundForBaseAndHead(
  ledger: RunLedger,
  ticketId: string,
  baseRefOid: string,
  headSha: string,
): boolean {
  return ledger.rounds.some(
    (entry) =>
      entry.contract.ticketId === ticketId &&
      entry.contract.baseRefOid === baseRefOid &&
      entry.contract.headSha === headSha,
  );
}

function checkBaseDriftEligibility(
  ledger: RunLedger,
  ticketId: string,
  targetBaseRefOid: string,
  counters: ConvergenceCounterSnapshot,
  maxRequeuePerTicket: number,
  approved?: ApprovedRoundSnapshot,
): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> | undefined {
  if (isStaleSupersededBase(ledger, ticketId, targetBaseRefOid)) {
    return rejectInvalidTransition(formatStaleBaseReason(targetBaseRefOid));
  }
  if (counters.baseDriftRequeuesUsed >= maxRequeuePerTicket) {
    return buildRequeueExhaustedOutcome(counters, maxRequeuePerTicket, approved);
  }
  return undefined;
}

function resumeOpenDriftOrFixOnSameBase(
  ledger: RunLedger,
  state: Extract<ReconstructedConvergence, { readonly status: "open" }>,
  options: StartOrResumeReviewRoundOptions,
  validated: Extract<
    ValidatedStartOrResumeOptions,
    { readonly mode: "reverify_after_base_drift" }
  >,
): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> {
  const existing = state.openRound.contract;
  const shouldReuseExistingHead =
    options.headSha !== existing.headSha &&
    hasRoundForBaseAndHead(
      ledger,
      options.ticketId,
      validated.baseRefOid,
      options.headSha,
    );
  const resumeOptions = shouldReuseExistingHead
    ? { ...options, headSha: existing.headSha }
    : options;
  return resumeExistingOpenRound(state, resumeOptions, validated);
}

function isPostDriftSameBaseOpenRound(
  ledger: RunLedger,
  ticketId: string,
  state: Extract<ReconstructedConvergence, { readonly status: "open" }>,
  targetBaseRefOid: string,
): boolean {
  if (state.openRound.contract.baseRefOid !== targetBaseRefOid) {
    return false;
  }
  return (
    state.currentRoundKind === "base_drift_reverify" ||
    hasBaseDriftRoundForBase(ledger, ticketId, targetBaseRefOid)
  );
}

function validateSupersedeOpenDriftRound(
  ledger: RunLedger,
  state: Extract<ReconstructedConvergence, { readonly status: "open" }>,
  options: StartOrResumeReviewRoundOptions,
  validated: Extract<
    ValidatedStartOrResumeOptions,
    { readonly mode: "reverify_after_base_drift" }
  >,
): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> | undefined {
  if (state.currentRoundKind !== "base_drift_reverify") {
    return rejectInvalidTransition(
      `Cannot open base-drift re-verification while non-reverify round "${state.currentRoundKind}" is open`,
    );
  }
  const ineligible = checkBaseDriftEligibility(
    ledger,
    options.ticketId,
    validated.baseRefOid,
    state,
    validated.maxRequeuePerTicket,
    state.lastApproved,
  );
  if (ineligible !== undefined) {
    return ineligible;
  }
  if (
    options.headSha === state.openRound.contract.headSha ||
    options.headSha === state.lastApproved?.headSha
  ) {
    return rejectInvalidTransition(
      `Cannot supersede base-drift re-verification with unchanged headSha "${options.headSha}" (rebase onto "${validated.baseRefOid}" required)`,
    );
  }
  return undefined;
}

function buildSupersededLedger(
  ledger: RunLedger,
  state: Extract<ReconstructedConvergence, { readonly status: "open" }>,
  ticketId: string,
  nowIso: string,
): RunLedger {
  const existing = state.openRound.contract;
  const foundOpen = findRoundEntry(ledger.rounds, ticketId, existing.round);
  if (foundOpen === undefined) {
    throw new Error(
      `Run ledger invariant violation: open round ${existing.round} missing for ticket "${ticketId}"`,
    );
  }
  const supersededOpen: ReviewRoundRecord = {
    ...state.openRound,
    status: "superseded",
    finalizedAt: nowIso,
    finalizationReason: "superseded_by_base_drift",
  };
  return {
    ...ledger,
    rounds: replaceRoundAt(ledger.rounds, foundOpen.index, supersededOpen),
  };
}

function mutateReverifyFromOpenRound(
  ledger: RunLedger,
  state: Extract<ReconstructedConvergence, { readonly status: "open" }>,
  options: StartOrResumeReviewRoundOptions,
  validated: Extract<
    ValidatedStartOrResumeOptions,
    { readonly mode: "reverify_after_base_drift" }
  >,
): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> {
  const existing = state.openRound.contract;
  const targetBaseRefOid = validated.baseRefOid;
  if (
    isPostDriftSameBaseOpenRound(
      ledger,
      options.ticketId,
      state,
      targetBaseRefOid,
    )
  ) {
    return resumeOpenDriftOrFixOnSameBase(ledger, state, options, validated);
  }
  const rejection = validateSupersedeOpenDriftRound(
    ledger,
    state,
    options,
    validated,
  );
  if (rejection !== undefined) {
    return rejection;
  }
  const ledgerWithSuperseded = buildSupersededLedger(
    ledger,
    state,
    options.ticketId,
    options.controlPlane.inspect.now(),
  );
  return openNewRoundInLedger({
    ledger: ledgerWithSuperseded,
    controlPlane: options.controlPlane,
    expectedEpoch: options.expectedEpoch,
    runId: validated.runId,
    ticketId: options.ticketId,
    round: existing.round + 1,
    headSha: options.headSha,
    baseRefOid: targetBaseRefOid,
    roundKind: "base_drift_reverify",
    ...(state.lastApproved !== undefined
      ? { supersededApprovedRound: state.lastApproved.round }
      : {}),
    ...(existing.baseRefOid !== undefined
      ? { driftFromBaseRefOid: existing.baseRefOid }
      : {}),
    seats: validated.seats,
    policyVersion: options.policyVersion,
    fixRoundsUsed: state.fixRoundsUsed,
    baseDriftRequeuesUsed: state.baseDriftRequeuesUsed + 1,
    roundsExecuted: state.roundsExecuted,
    regressionChecklist: state.regressionChecklist,
    premiseStreaks: state.premiseStreaks,
    premiseAttacks: state.premiseAttacks,
  });
}

function isIdempotentApprovedDriftReplay(
  ledger: RunLedger,
  ticketId: string,
  state: Extract<ReconstructedConvergence, { readonly status: "approved" }>,
  headSha: string,
  targetBaseRefOid: string,
): boolean {
  if (
    state.approvedBaseRefOid !== targetBaseRefOid ||
    !hasBaseDriftRoundForBase(ledger, ticketId, targetBaseRefOid)
  ) {
    return false;
  }
  return (
    state.approvedHeadSha === headSha ||
    hasRoundForBaseAndHead(ledger, ticketId, targetBaseRefOid, headSha)
  );
}

function mutateReverifyFromApprovedRound(
  ledger: RunLedger,
  state: Extract<ReconstructedConvergence, { readonly status: "approved" }>,
  options: StartOrResumeReviewRoundOptions,
  validated: Extract<
    ValidatedStartOrResumeOptions,
    { readonly mode: "reverify_after_base_drift" }
  >,
): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> {
  const targetBaseRefOid = validated.baseRefOid;
  if (
    isIdempotentApprovedDriftReplay(
      ledger,
      options.ticketId,
      state,
      options.headSha,
      targetBaseRefOid,
    )
  ) {
    return {
      commit: false,
      result: mapTerminalOrWaitingResume(state, true),
    };
  }
  if (
    state.approvedBaseRefOid !== undefined &&
    state.approvedBaseRefOid === targetBaseRefOid
  ) {
    return rejectInvalidTransition(
      `Cannot open base-drift re-verification: baseRefOid "${targetBaseRefOid}" matches approved round ${state.approvedRound}`,
    );
  }
  const ineligible = checkBaseDriftEligibility(
    ledger,
    options.ticketId,
    targetBaseRefOid,
    state,
    validated.maxRequeuePerTicket,
    {
      round: state.approvedRound,
      headSha: state.approvedHeadSha,
      ...(state.approvedBaseRefOid !== undefined
        ? { baseRefOid: state.approvedBaseRefOid }
        : {}),
    },
  );
  if (ineligible !== undefined) {
    return ineligible;
  }
  if (options.headSha === state.approvedHeadSha) {
    return rejectInvalidTransition(
      `Cannot open base-drift re-verification with unchanged headSha "${options.headSha}" (rebase onto "${targetBaseRefOid}" required)`,
    );
  }
  return openNewRoundInLedger({
    ledger,
    controlPlane: options.controlPlane,
    expectedEpoch: options.expectedEpoch,
    runId: validated.runId,
    ticketId: options.ticketId,
    round: state.approvedRound + 1,
    headSha: options.headSha,
    baseRefOid: targetBaseRefOid,
    roundKind: "base_drift_reverify",
    supersededApprovedRound: state.approvedRound,
    ...(state.approvedBaseRefOid !== undefined
      ? { driftFromBaseRefOid: state.approvedBaseRefOid }
      : {}),
    seats: validated.seats,
    policyVersion: options.policyVersion,
    fixRoundsUsed: state.fixRoundsUsed,
    baseDriftRequeuesUsed: state.baseDriftRequeuesUsed + 1,
    roundsExecuted: state.roundsExecuted,
    regressionChecklist: [],
    premiseStreaks: {},
    premiseAttacks: state.premiseAttacks,
  });
}

function isIdempotentFailedDriftRetry(
  ledger: RunLedger,
  ticketId: string,
  state: Exclude<
    ReconstructedConvergence,
    { readonly status: "awaiting_round" | "open" | "approved" }
  >,
  headSha: string,
  targetBaseRefOid: string,
): boolean {
  if (
    state.lastFailedBaseRefOid !== targetBaseRefOid ||
    !hasBaseDriftRoundForBase(ledger, ticketId, targetBaseRefOid)
  ) {
    return false;
  }
  return (
    state.lastFailedHeadSha === headSha ||
    hasRoundForBaseAndHead(ledger, ticketId, targetBaseRefOid, headSha)
  );
}

function mutateReverifyAfterBaseDriftMode(
  ledger: RunLedger,
  state: ReconstructedConvergence,
  options: StartOrResumeReviewRoundOptions,
  validated: Extract<
    ValidatedStartOrResumeOptions,
    { readonly mode: "reverify_after_base_drift" }
  >,
): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> {
  if (state.status === "open") {
    return mutateReverifyFromOpenRound(ledger, state, options, validated);
  }
  if (state.status === "approved") {
    return mutateReverifyFromApprovedRound(ledger, state, options, validated);
  }
  if (
    state.status !== "awaiting_round" &&
    isIdempotentFailedDriftRetry(
      ledger,
      options.ticketId,
      state,
      options.headSha,
      validated.baseRefOid,
    )
  ) {
    return {
      commit: false,
      result: mapTerminalOrWaitingResume(state),
    };
  }
  return rejectInvalidTransition(
    `Cannot open base-drift re-verification round while state is "${state.status}"`,
  );
}

function dispatchStartOrResumeMode(
  ledger: RunLedger,
  state: ReconstructedConvergence,
  options: StartOrResumeReviewRoundOptions,
  validated: ValidatedStartOrResumeOptions,
): MutateArtifactOutcome<RunLedger, StartOrResumeReviewRoundResult> {
  if (validated.mode === "open_fix_round") {
    return mutateOpenFixRoundMode(ledger, state, options, validated);
  }
  if (validated.mode === "reverify_after_base_drift") {
    return mutateReverifyAfterBaseDriftMode(ledger, state, options, validated);
  }
  return mutateStartOrResumeMode(ledger, state, options, validated);
}

export function startOrResumeReviewRound(
  options: StartOrResumeReviewRoundOptions,
): StartOrResumeReviewRoundResult {
  const validated = validateStartOrResumeOptions(options);
  if (!validated.ok) {
    return { ok: false, code: validated.code, reason: validated.reason };
  }

  const mutated = options.controlPlane
    .lease(options.expectedEpoch, options.holderId)
    .mutateArtifact(
      "run_ledger",
      createLedgerArtifactCodec(validated.runId),
      (ledger) => {
        const state = reconstructTicketConvergence(
          ledger,
          options.ticketId,
          validated.maxFixRounds,
        );
        return dispatchStartOrResumeMode(ledger, state, options, validated);
      },
    );

  if (!mutated.active) {
    return {
      ok: false,
      code: "run_not_running",
      reason: mutated.reason,
      inactiveStatus: mutated.status,
    };
  }
  return mutated.result;
}

interface ParsedVerdictEnvelope extends ParsedEnvelopeHeader {
  readonly verdict: SeatVerdictValue;
  readonly defects: readonly ReviewDefect[];
  readonly rawEvidence: unknown;
}

type ValidatedVerdictPayload =
  | { readonly ok: true; readonly role: "Reviewer" }
  | {
      readonly ok: true;
      readonly role: "Verifier";
      readonly evidence: VerificationEvidence;
    }
  | {
      readonly ok: false;
      readonly code: LedgerRejectionCode;
      readonly reason: string;
    };

function parseVerifierEvidence(
  raw: unknown,
  expectedSha: string,
):
  | { readonly ok: true; readonly evidence: VerificationEvidence }
  | { readonly ok: false; readonly code: LedgerRejectionCode; readonly reason: string } {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      code: "missing_verifier_evidence",
      reason: "Verifier verdict requires structured runtime evidence",
    };
  }
  if (raw.cleanCheckout !== true) {
    return {
      ok: false,
      code: "dirty_checkout_rejected",
      reason: "Verifier evidence must prove cleanCheckout: true",
    };
  }
  if (!isValidGitSha(raw.checkoutSha) || raw.checkoutSha !== expectedSha) {
    return {
      ok: false,
      code: "head_sha_mismatch",
      reason: `Verifier checkoutSha "${String(raw.checkoutSha)}" must match contract headSha "${expectedSha}"`,
    };
  }
  const commands = parseCommandEvidenceList(raw.commands);
  if (!commands) {
    return {
      ok: false,
      code: "missing_verifier_evidence",
      reason:
        "Verifier evidence requires non-empty commands with command, integer exitCode, and artifactRefs",
    };
  }
  return {
    ok: true,
    evidence: {
      checkoutSha: raw.checkoutSha,
      cleanCheckout: true,
      commands,
    },
  };
}

function parseVerdictEnvelope(
  raw: unknown,
  expectedRunId: string,
):
  | { readonly ok: true; readonly envelope: ParsedVerdictEnvelope }
  | { readonly ok: false; readonly code: LedgerRejectionCode; readonly reason: string } {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      code: "invalid_schema",
      reason: "Verdict payload must be an object",
    };
  }
  const verdict = parseVerdictValue(raw.verdict);
  if (verdict === undefined) {
    return {
      ok: false,
      code: "invalid_verdict",
      reason: `Verdict must be "PASS" or "FAIL", received "${String(raw.verdict)}"`,
    };
  }
  const header = parseEnvelopeHeader(raw);
  const defects = parseDefectsList(raw.defects);
  if (header === undefined || defects === undefined) {
    return {
      ok: false,
      code: "invalid_schema",
      reason: "Verdict payload is missing or has malformed required fields",
    };
  }
  if (header.runId !== expectedRunId) {
    return {
      ok: false,
      code: "run_id_mismatch",
      reason: `Verdict runId "${header.runId}" does not match ledger runId "${expectedRunId}"`,
    };
  }
  return {
    ok: true,
    envelope: {
      ...header,
      verdict,
      defects,
      rawEvidence: raw.evidence,
    },
  };
}

function validateVerifierConsistency(
  envelope: ParsedVerdictEnvelope,
  expectedSha: string,
): ValidatedVerdictPayload {
  const parsedEvidence = parseVerifierEvidence(
    envelope.rawEvidence,
    expectedSha,
  );
  if (!parsedEvidence.ok) {
    return parsedEvidence;
  }
  const hasFailedCommand = parsedEvidence.evidence.commands.some(
    (cmd) => cmd.exitCode !== 0,
  );
  if (envelope.verdict === "PASS" && hasFailedCommand) {
    return {
      ok: false,
      code: "contradictory_verdict",
      reason: "Verifier PASS verdict cannot have non-zero command exit codes",
    };
  }
  return { ok: true, role: "Verifier", evidence: parsedEvidence.evidence };
}

function validateVerdictConsistency(
  envelope: ParsedVerdictEnvelope,
  expectedSha: string,
): ValidatedVerdictPayload {
  const hasBlocking = envelope.defects.some(
    (defect) => defect.severity === "blocking",
  );
  if (envelope.verdict === "PASS" && hasBlocking) {
    return {
      ok: false,
      code: "contradictory_verdict",
      reason: "PASS verdict cannot include blocking defects",
    };
  }
  if (envelope.verdict === "FAIL" && !hasBlocking) {
    return {
      ok: false,
      code: "contradictory_verdict",
      reason: "FAIL verdict must include at least one blocking defect",
    };
  }
  if (envelope.role === "Verifier") {
    return validateVerifierConsistency(envelope, expectedSha);
  }
  return { ok: true, role: "Reviewer" };
}

function validateVerdictSemantics(
  envelope: ParsedVerdictEnvelope,
  roundRecord: ReviewRoundRecord,
): ValidatedVerdictPayload {
  if (envelope.headSha !== roundRecord.contract.headSha) {
    return {
      ok: false,
      code: "head_sha_mismatch",
      reason: `Verdict headSha "${envelope.headSha}" does not match locked headSha "${roundRecord.contract.headSha}"`,
    };
  }
  const seatContract = roundRecord.contract.requiredSeats.find(
    (seat) => seat.seatId === envelope.seatId,
  );
  if (!seatContract) {
    return {
      ok: false,
      code: "unknown_seat",
      reason: `Seat "${envelope.seatId}" is not listed in round contract`,
    };
  }
  if (seatContract.role !== envelope.role) {
    return {
      ok: false,
      code: "role_mismatch",
      reason: `Seat "${envelope.seatId}" requires role "${seatContract.role}", received "${envelope.role}"`,
    };
  }
  return validateVerdictConsistency(envelope, roundRecord.contract.headSha);
}

function verdictContentSignature(verdict: RecordedSeatVerdict): string {
  return JSON.stringify({
    runId: verdict.runId,
    ticketId: verdict.ticketId,
    round: verdict.round,
    headSha: verdict.headSha,
    seatId: verdict.seatId,
    role: verdict.role,
    verdict: verdict.verdict,
    summary: verdict.summary,
    defects: verdict.defects,
    ...(verdict.role === "Verifier" ? { evidence: verdict.evidence } : {}),
  });
}

function buildRecordedVerdict(
  envelope: ParsedVerdictEnvelope,
  validated: Extract<ValidatedVerdictPayload, { readonly ok: true }>,
  recordedAt: string,
  recordedAtEpoch: number,
): RecordedSeatVerdict {
  const base: RecordedSeatVerdictBase = {
    runId: envelope.runId,
    ticketId: envelope.ticketId,
    round: envelope.round,
    headSha: envelope.headSha,
    seatId: envelope.seatId,
    verdict: envelope.verdict,
    summary: envelope.summary,
    defects: envelope.defects,
    recordedAt,
    recordedAtEpoch,
  };
  if (validated.role === "Verifier") {
    return { ...base, role: "Verifier", evidence: validated.evidence };
  }
  return { ...base, role: "Reviewer" };
}

function tryMatchFinalizedReplay(
  envelope: ParsedVerdictEnvelope,
  roundRecord: ReviewRoundRecord,
): boolean {
  const existing = roundRecord.verdicts[envelope.seatId];
  if (
    existing === undefined ||
    envelope.headSha !== roundRecord.contract.headSha ||
    envelope.role !== existing.role
  ) {
    return false;
  }
  const consistency = validateVerdictConsistency(
    envelope,
    roundRecord.contract.headSha,
  );
  if (!consistency.ok) {
    return false;
  }
  const candidate = buildRecordedVerdict(
    envelope,
    consistency,
    existing.recordedAt,
    existing.recordedAtEpoch,
  );
  return verdictContentSignature(existing) === verdictContentSignature(candidate);
}

function computeUpdatedRound(
  roundRecord: ReviewRoundRecord,
  recorded: RecordedSeatVerdict,
  now: string,
): ReviewRoundRecord {
  const verdicts: Readonly<Record<string, RecordedSeatVerdict>> = {
    ...roundRecord.verdicts,
    [recorded.seatId]: recorded,
  };
  let allPassed = true;
  for (const seat of roundRecord.contract.requiredSeats) {
    const entry = verdicts[seat.seatId];
    if (entry === undefined) {
      return { ...roundRecord, verdicts };
    }
    if (entry.verdict !== "PASS") {
      allPassed = false;
    }
  }
  return {
    ...roundRecord,
    verdicts,
    status: allPassed ? "passed" : "failed",
    finalizedAt: now,
    finalizationReason: allPassed
      ? "all_required_seats_passed"
      : "blocking_seat_failure",
  };
}

type VerdictApplyStep =
  | { readonly kind: "mutated"; readonly nextRound: ReviewRoundRecord }
  | { readonly kind: "deduplicated" }
  | {
      readonly kind: "rejected";
      readonly code: LedgerRejectionCode;
      readonly reason: string;
    };

function applyVerdictToOpenRound(
  envelope: ParsedVerdictEnvelope,
  workingRound: ReviewRoundRecord,
  expectedEpoch: number,
  now: () => string,
): VerdictApplyStep {
  const semanticCheck = validateVerdictSemantics(envelope, workingRound);
  if (!semanticCheck.ok) {
    return {
      kind: "rejected",
      code: semanticCheck.code,
      reason: semanticCheck.reason,
    };
  }
  const timestamp = now();
  const candidate = buildRecordedVerdict(
    envelope,
    semanticCheck,
    timestamp,
    expectedEpoch,
  );
  const existing = workingRound.verdicts[candidate.seatId];
  if (existing !== undefined) {
    return verdictContentSignature(existing) === verdictContentSignature(candidate)
      ? { kind: "deduplicated" }
      : {
          kind: "rejected",
          code: "conflicting_duplicate_verdict",
          reason: `Seat "${candidate.seatId}" already recorded a conflicting verdict in round ${candidate.round}`,
        };
  }
  return {
    kind: "mutated",
    nextRound: computeUpdatedRound(workingRound, candidate, timestamp),
  };
}

function applySingleVerdictToRound(params: {
  readonly rawPayload: unknown;
  readonly workingRound: ReviewRoundRecord;
  readonly expectedRunId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly expectedEpoch: number;
  readonly now: () => string;
}): VerdictApplyStep {
  const parsed = parseVerdictEnvelope(params.rawPayload, params.expectedRunId);
  if (!parsed.ok) {
    return { kind: "rejected", code: parsed.code, reason: parsed.reason };
  }
  const { envelope } = parsed;
  if (envelope.ticketId !== params.ticketId || envelope.round !== params.round) {
    return {
      kind: "rejected",
      code: "invalid_schema",
      reason: `Verdict target (${envelope.ticketId}, round ${envelope.round}) does not match (${params.ticketId}, round ${params.round})`,
    };
  }
  if (params.workingRound.status !== "open") {
    return tryMatchFinalizedReplay(envelope, params.workingRound)
      ? { kind: "deduplicated" }
      : {
          kind: "rejected",
          code: "round_finalized",
          reason: `Round ${params.workingRound.contract.round} is finalized (${params.workingRound.status}) and rejects late writes`,
        };
  }
  return applyVerdictToOpenRound(
    envelope,
    params.workingRound,
    params.expectedEpoch,
    params.now,
  );
}

function formatSeatLine(
  seat: RequiredSeatSpec,
  verdict: RecordedSeatVerdict | undefined,
): string {
  const safeSeatId = redactSensitiveText(seat.seatId);
  if (!verdict) {
    return `- \`${safeSeatId}\` (${seat.role}): **MISSING**`;
  }
  return `- \`${safeSeatId}\` (${seat.role}): **${verdict.verdict}** — ${redactSensitiveText(verdict.summary)}`;
}

function formatEvidenceSection(verdicts: readonly RecordedSeatVerdict[]): string[] {
  const verifiers = verdicts.filter(
    (entry): entry is RecordedVerifierVerdict => entry.role === "Verifier",
  );
  if (verifiers.length === 0) {
    return [];
  }
  const lines = [``, `#### Verification Evidence`];
  for (const entry of verifiers) {
    lines.push(
      `- \`${redactSensitiveText(entry.seatId)}\` checkout \`${redactSensitiveText(entry.evidence.checkoutSha)}\` (cleanCheckout=${String(entry.evidence.cleanCheckout)})`,
    );
    for (const cmd of entry.evidence.commands) {
      const safeRefs = redactStringList(cmd.artifactRefs);
      lines.push(
        `  - \`${redactSensitiveText(cmd.command)}\` (exitCode=${cmd.exitCode}; artifacts: ${safeRefs.join(", ")})`,
      );
    }
  }
  return lines;
}

function formatDefectSection(verdicts: readonly RecordedSeatVerdict[]): string[] {
  const lines: string[] = [];
  for (const entry of verdicts) {
    for (const defect of entry.defects) {
      if (defect.severity === "blocking") {
        lines.push(
          `- [${redactSensitiveText(defect.gate)}] (${redactSensitiveText(defect.premise)}): ${redactSensitiveText(defect.summary)}`,
        );
      }
    }
  }
  if (lines.length === 0) {
    return [];
  }
  return [``, `#### Blocking Defects`, ...lines];
}

function formatRedactedPrComment(round: ReviewRoundRecord): string {
  const { contract } = round;
  const seatLines = contract.requiredSeats.map((seat) =>
    formatSeatLine(seat, round.verdicts[seat.seatId]),
  );
  const recordedVerdicts = Object.values(round.verdicts);

  const baseSegment =
    contract.baseRefOid !== undefined
      ? ` | Locked Base OID: \`${redactSensitiveText(contract.baseRefOid)}\``
      : "";
  const kindSegment =
    contract.roundKind !== undefined ? ` | Kind: \`${contract.roundKind}\`` : "";

  const sections = [
    `### Linear Mode Review & Verification Mirror (Read-Only)`,
    `> Authoritative verdicts live in the local Run Ledger outside worktrees; editing or deleting this PR comment does not alter Merge Gate decisions.`,
    ``,
    `- Run: \`${redactSensitiveText(contract.runId)}\` | Ticket: \`${redactSensitiveText(contract.ticketId)}\` | Round: \`${contract.round}\`${kindSegment}`,
    `- Locked HEAD SHA: \`${redactSensitiveText(contract.headSha)}\`${baseSegment} | Policy: \`${redactSensitiveText(contract.policyVersion)}\` | Status: \`${round.status}\``,
    ``,
    `#### Required Seats`,
    ...seatLines,
    ...formatDefectSection(recordedVerdicts),
    ...formatEvidenceSection(recordedVerdicts),
  ];

  return redactSensitiveText(sections.join("\n"));
}

function toRecordVerdictsOutcome(
  reconstructed: ReconstructedConvergence,
): Extract<RecordRoundVerdictsResult, { readonly ok: true }>["outcome"] {
  if (reconstructed.status === "open") {
    const activeOpen = reconstructed.openRound;
    const missingSeatIds = activeOpen.contract.requiredSeats
      .filter((seat) => activeOpen.verdicts[seat.seatId] === undefined)
      .map((seat) => seat.seatId);
    return {
      status: "open",
      currentRound: reconstructed.currentRound,
      currentHeadSha: reconstructed.currentHeadSha,
      ...(reconstructed.currentBaseRefOid !== undefined
        ? { currentBaseRefOid: reconstructed.currentBaseRefOid }
        : {}),
      fixRoundsUsed: reconstructed.fixRoundsUsed,
      baseDriftRequeuesUsed: reconstructed.baseDriftRequeuesUsed,
      roundsExecuted: reconstructed.roundsExecuted,
      missingSeatIds,
      regressionChecklist: reconstructed.regressionChecklist,
      premiseStreaks: reconstructed.premiseStreaks,
      premiseAttacks: reconstructed.premiseAttacks,
    };
  }
  if (reconstructed.status === "approved") {
    return {
      status: "approved",
      approvedRound: reconstructed.approvedRound,
      approvedHeadSha: reconstructed.approvedHeadSha,
      ...(reconstructed.approvedBaseRefOid !== undefined
        ? { approvedBaseRefOid: reconstructed.approvedBaseRefOid }
        : {}),
      fixRoundsUsed: reconstructed.fixRoundsUsed,
      baseDriftRequeuesUsed: reconstructed.baseDriftRequeuesUsed,
      roundsExecuted: reconstructed.roundsExecuted,
      premiseAttacks: reconstructed.premiseAttacks,
    };
  }
  if (reconstructed.status === "circuit_breaker") {
    return {
      status: "circuit_breaker",
      scope: "ticket",
      breakerReason: reconstructed.breakerReason,
      lastFailedRound: reconstructed.lastFailedRound,
      fixRoundsUsed: reconstructed.fixRoundsUsed,
      baseDriftRequeuesUsed: reconstructed.baseDriftRequeuesUsed,
      roundsExecuted: reconstructed.roundsExecuted,
      maxFixRounds: reconstructed.maxFixRounds,
      blockingDefects: reconstructed.blockingDefects,
      premiseStreaks: reconstructed.premiseStreaks,
      premiseAttacks: reconstructed.premiseAttacks,
    };
  }
  if (reconstructed.status === "needs_premise_attack") {
    return {
      status: "needs_premise_attack",
      lastFailedRound: reconstructed.lastFailedRound,
      nextFixRound: reconstructed.nextFixRound,
      fixRoundsUsed: reconstructed.fixRoundsUsed,
      baseDriftRequeuesUsed: reconstructed.baseDriftRequeuesUsed,
      roundsExecuted: reconstructed.roundsExecuted,
      maxFixRounds: reconstructed.maxFixRounds,
      regressionChecklist: reconstructed.regressionChecklist,
      premiseStreaks: reconstructed.premiseStreaks,
      premiseAttacks: reconstructed.premiseAttacks,
      triggeredPremises: reconstructed.triggeredPremises,
    };
  }
  if (reconstructed.status === "needs_fix") {
    return {
      status: "needs_fix",
      lastFailedRound: reconstructed.lastFailedRound,
      nextFixRound: reconstructed.nextFixRound,
      fixRoundsUsed: reconstructed.fixRoundsUsed,
      baseDriftRequeuesUsed: reconstructed.baseDriftRequeuesUsed,
      roundsExecuted: reconstructed.roundsExecuted,
      maxFixRounds: reconstructed.maxFixRounds,
      regressionChecklist: reconstructed.regressionChecklist,
      premiseStreaks: reconstructed.premiseStreaks,
      premiseAttacks: reconstructed.premiseAttacks,
    };
  }
  throw new Error(
    `Unexpected convergence state "${reconstructed.status}" after recording round verdicts`,
  );
}

function finalizeOpenRoundOnAutoFail(
  workingRound: ReviewRoundRecord,
  options: RecordRoundVerdictsOptions,
): { readonly nextRound: ReviewRoundRecord; readonly finalized: boolean } {
  if (
    workingRound.status !== "open" ||
    (options.autoFinalize === false && options.failedDispatchReason === undefined)
  ) {
    return { nextRound: workingRound, finalized: false };
  }
  const finalizationReason = isNonEmptyString(options.failedDispatchReason)
    ? options.failedDispatchReason
    : "incomplete_seat_verdicts";
  return {
    finalized: true,
    nextRound: {
      ...workingRound,
      status: "failed",
      finalizedAt: options.controlPlane.inspect.now(),
      finalizationReason,
    },
  };
}

function processRoundVerdictBatch(
  initialRound: ReviewRoundRecord,
  options: RecordRoundVerdictsOptions,
  expectedRunId: string,
): {
  readonly workingRound: ReviewRoundRecord;
  readonly didMutate: boolean;
  readonly rejectedVerdicts: readonly {
    readonly code: LedgerRejectionCode;
    readonly reason: string;
  }[];
} {
  let workingRound = initialRound;
  let didMutate = false;
  const rejectedVerdicts: {
    readonly code: LedgerRejectionCode;
    readonly reason: string;
  }[] = [];

  for (const rawPayload of options.verdicts) {
    if (rawPayload === undefined) {
      continue;
    }
    const step = applySingleVerdictToRound({
      rawPayload,
      workingRound,
      expectedRunId,
      ticketId: options.ticketId,
      round: options.round,
      expectedEpoch: options.expectedEpoch,
      now: () => options.controlPlane.inspect.now(),
    });
    if (step.kind === "mutated") {
      workingRound = step.nextRound;
      didMutate = true;
    } else if (step.kind === "rejected") {
      rejectedVerdicts.push({ code: step.code, reason: step.reason });
    }
  }

  const autoFinalized = finalizeOpenRoundOnAutoFail(workingRound, options);
  if (autoFinalized.finalized) {
    workingRound = autoFinalized.nextRound;
    didMutate = true;
  }
  return { workingRound, didMutate, rejectedVerdicts };
}

function mutateRecordRoundVerdicts(
  ledger: RunLedger,
  options: RecordRoundVerdictsOptions,
  expectedRunId: string,
  maxFixRounds: number,
): MutateArtifactOutcome<RunLedger, RecordRoundVerdictsResult> {
  const foundRound = findRoundEntry(
    ledger.rounds,
    options.ticketId,
    options.round,
  );
  if (foundRound === undefined) {
    return {
      commit: false,
      result: {
        ok: false,
        code: "round_not_found",
        reason: `Round ${options.round} for ticket "${options.ticketId}" has not been opened`,
      },
    };
  }

  const batch = processRoundVerdictBatch(
    foundRound.round,
    options,
    expectedRunId,
  );
  const nextLedger: RunLedger = batch.didMutate
    ? {
        ...ledger,
        rounds: replaceRoundAt(
          ledger.rounds,
          foundRound.index,
          batch.workingRound,
        ),
      }
    : ledger;

  const evaluation = evaluateRoundRecord(batch.workingRound, {
    runId: ledger.runId,
    ticketId: options.ticketId,
    round: batch.workingRound.contract.round,
    headSha: batch.workingRound.contract.headSha,
  });
  const reconstructed = reconstructTicketConvergence(
    nextLedger,
    options.ticketId,
    maxFixRounds,
  );
  const result: RecordRoundVerdictsResult = {
    ok: true,
    roundStatus: batch.workingRound.status,
    evaluation,
    redactedPrComment: formatRedactedPrComment(batch.workingRound),
    rejectedVerdicts: batch.rejectedVerdicts,
    outcome: toRecordVerdictsOutcome(reconstructed),
  };

  return batch.didMutate
    ? { commit: true, nextValue: nextLedger, result }
    : { commit: false, result };
}

export function recordRoundVerdictsAndFinalize(
  options: RecordRoundVerdictsOptions,
): RecordRoundVerdictsResult {
  const maxFixRounds = options.maxFixRounds ?? DEFAULT_MAX_FIX_ROUNDS;
  if (
    !isNonEmptyString(options.ticketId) ||
    !isPositiveInteger(options.round) ||
    !isPositiveInteger(maxFixRounds)
  ) {
    return {
      ok: false,
      code: "invalid_contract",
      reason: "ticketId, round, and maxFixRounds must be valid positive values",
    };
  }

  const expectedRunId = options.controlPlane.inspect.paths.runId;
  const mutated = options.controlPlane
    .lease(options.expectedEpoch, options.holderId)
    .mutateArtifact(
      "run_ledger",
      createLedgerArtifactCodec(expectedRunId),
      (ledger) =>
        mutateRecordRoundVerdicts(ledger, options, expectedRunId, maxFixRounds),
    );

  if (!mutated.active) {
    return {
      ok: false,
      code: "run_not_running",
      reason: mutated.reason,
      inactiveStatus: mutated.status,
    };
  }
  return mutated.result;
}

function isValidPremiseAttackInput(attack: PremiseAttackInput): boolean {
  return (
    isPlainRecord(attack) &&
    REQUIRED_ATTACK_FIELDS.every((field) => isNonEmptyString(attack[field])) &&
    hasValidImbalanceActors(attack.imbalanceActors)
  );
}

function buildPersistedAttackRecord(
  attack: PremiseAttackInput,
  ticketId: string,
  afterRound: number,
  recordedAtEpoch: number,
): PersistedPremiseAttackRecord {
  return {
    ticketId,
    afterRound,
    gate: attack.gate,
    premise: attack.premise,
    premiseStatement: attack.premiseStatement,
    removalAction: attack.removalAction,
    ...(attack.imbalanceActors !== undefined
      ? { imbalanceActors: [...attack.imbalanceActors] }
      : {}),
    recordedAt: attack.recordedAt,
    recordedAtEpoch,
  };
}

function applyAllPremiseAttacks(
  state: Extract<ReconstructedConvergence, { readonly status: "needs_premise_attack" }>,
  options: SubmitPremiseReflectionsOptions,
):
  | {
      readonly ok: true;
      readonly records: readonly PersistedPremiseAttackRecord[];
      readonly nextStreaks: Record<string, number>;
    }
  | {
      readonly ok: false;
      readonly code:
        | "invalid_premise_attack"
        | "premise_not_triggered"
        | "premise_attack_required";
      readonly reason: string;
    } {
  let remaining = [...state.triggeredPremises];
  const nextStreaks: Record<string, number> = { ...state.premiseStreaks };
  const records: PersistedPremiseAttackRecord[] = [];

  for (const attack of options.attacks) {
    if (!isValidPremiseAttackInput(attack)) {
      return {
        ok: false,
        code: "invalid_premise_attack",
        reason:
          "Premise attack requires non-empty gate, premise, premiseStatement, removalAction, recordedAt, and non-empty imbalanceActors if provided",
      };
    }
    const targetKey = buildPremiseSignatureKey(attack.gate, attack.premise);
    const nextRemaining = remaining.filter(
      (entry) => entry.signatureKey !== targetKey,
    );
    if (nextRemaining.length === remaining.length) {
      return {
        ok: false,
        code: "premise_not_triggered",
        reason: `No triggered premise failure matches (${attack.gate}, ${attack.premise})`,
      };
    }
    remaining = nextRemaining;
    delete nextStreaks[targetKey];
    records.push(
      buildPersistedAttackRecord(
        attack,
        options.ticketId,
        state.lastFailedRound,
        options.expectedEpoch,
      ),
    );
  }

  if (remaining.length > 0) {
    return {
      ok: false,
      code: "premise_attack_required",
      reason:
        "Implementer failed to submit written premise statement and removal for triggered Attack the Premise gate",
    };
  }

  return { ok: true, records, nextStreaks };
}

function mutateSubmitPremiseReflections(
  ledger: RunLedger,
  options: SubmitPremiseReflectionsOptions,
  maxFixRounds: number,
): MutateArtifactOutcome<RunLedger, SubmitPremiseReflectionsResult> {
  const state = reconstructTicketConvergence(
    ledger,
    options.ticketId,
    maxFixRounds,
  );
  if (state.status === "needs_fix" && options.attacks.length === 0) {
    return {
      commit: false,
      result: {
        ok: true,
        status: "needs_fix",
        persistedCount: 0,
        premiseStreaks: state.premiseStreaks,
        premiseAttacks: state.premiseAttacks,
      },
    };
  }
  if (state.status !== "needs_premise_attack") {
    return {
      commit: false,
      result: {
        ok: false,
        code: "premise_attack_not_required",
        reason: `Premise attack is only valid when state is "needs_premise_attack", received "${state.status}"`,
      },
    };
  }

  const applied = applyAllPremiseAttacks(state, options);
  if (!applied.ok) {
    return {
      commit: false,
      result: { ok: false, code: applied.code, reason: applied.reason },
    };
  }

  const existingAttacks = ledger.premiseAttacks ?? [];
  const nextLedger: RunLedger = {
    ...ledger,
    premiseAttacks: [...existingAttacks, ...applied.records],
  };
  return {
    commit: true,
    nextValue: nextLedger,
    result: {
      ok: true,
      status: "needs_fix",
      persistedCount: applied.records.length,
      premiseStreaks: applied.nextStreaks,
      premiseAttacks: [...state.premiseAttacks, ...applied.records],
    },
  };
}

export function submitPremiseReflections(
  options: SubmitPremiseReflectionsOptions,
): SubmitPremiseReflectionsResult {
  const maxFixRounds = options.maxFixRounds ?? DEFAULT_MAX_FIX_ROUNDS;
  if (!isNonEmptyString(options.ticketId) || !isPositiveInteger(maxFixRounds)) {
    return {
      ok: false,
      code: "invalid_contract",
      reason: "ticketId must be a non-empty string and maxFixRounds must be positive",
    };
  }

  const expectedRunId = options.controlPlane.inspect.paths.runId;
  const mutated = options.controlPlane
    .lease(options.expectedEpoch, options.holderId)
    .mutateArtifact(
      "run_ledger",
      createLedgerArtifactCodec(expectedRunId),
      (ledger) => mutateSubmitPremiseReflections(ledger, options, maxFixRounds),
    );

  if (!mutated.active) {
    return {
      ok: false,
      code: "run_not_running",
      reason: mutated.reason,
      inactiveStatus: mutated.status,
    };
  }
  return mutated.result;
}

function hasContradictoryPassVerdict(roundRecord: ReviewRoundRecord): boolean {
  return Object.values(roundRecord.verdicts).some(
    (verdict) =>
      verdict.verdict === "PASS" &&
      verdict.defects.some((defect) => defect.severity === "blocking"),
  );
}

function hasCompleteVerifierArtifacts(
  verdict: RecordedSeatVerdict | undefined,
): boolean {
  return (
    verdict?.role === "Verifier" &&
    verdict.evidence.commands.every((cmd) => cmd.artifactRefs.length > 0)
  );
}

function hasVerifiedVerifierPass(roundRecord: ReviewRoundRecord): boolean {
  return roundRecord.contract.requiredSeats.some(
    (seat) =>
      seat.role === "Verifier" &&
      hasCompleteVerifierArtifacts(roundRecord.verdicts[seat.seatId]),
  );
}

function checkLedgerRoundBinding(
  ledger: RunLedger,
  roundRecord: ReviewRoundRecord,
  query: MergeGateLedgerQuery,
): MergeGateLedgerReleaseResult | undefined {
  const ticketRounds = listSortedTicketRounds(ledger, query.ticketId);
  const latestRound = ticketRounds[ticketRounds.length - 1];
  if (
    roundRecord.status === "superseded" ||
    (latestRound !== undefined && latestRound.contract.round !== query.round)
  ) {
    const latestNumber = latestRound?.contract.round ?? query.round;
    return {
      ok: false,
      code: "ledger_round_superseded",
      reason: `Ledger round ${query.round} for ticket "${query.ticketId}" was superseded by round ${latestNumber} and cannot authorize merge`,
    };
  }
  if (roundRecord.contract.headSha !== query.headSha) {
    return {
      ok: false,
      code: "ledger_head_sha_mismatch",
      reason: `Ledger round headSha "${roundRecord.contract.headSha}" does not match PR HEAD "${query.headSha}"`,
    };
  }
  const boundBaseRefOid = roundRecord.contract.baseRefOid;
  const requiresBaseMatch =
    boundBaseRefOid !== undefined ||
    roundRecord.contract.roundKind === "base_drift_reverify";
  if (requiresBaseMatch && boundBaseRefOid !== query.baseRefOid) {
    return {
      ok: false,
      code: "ledger_base_ref_mismatch",
      reason: `Ledger round baseRefOid "${String(boundBaseRefOid)}" does not match expected baseRefOid "${String(query.baseRefOid)}"`,
    };
  }
  return undefined;
}

export function verifyMergeGateRelease(
  controlPlane: RunControlPlane,
  query: MergeGateLedgerQuery,
): MergeGateLedgerReleaseResult {
  const ledger = loadRunLedgerInternal(controlPlane);
  if (ledger.runId !== query.runId) {
    const reason = `Ledger runId "${ledger.runId}" does not match query runId "${query.runId}"`;
    return {
      ok: false,
      code: "run_id_mismatch",
      reason,
      evaluation: buildFailedEvaluation(query, reason),
    };
  }
  const found = findRoundEntry(ledger.rounds, query.ticketId, query.round);
  if (found === undefined) {
    return {
      ok: false,
      code: "ledger_round_not_found",
      reason: `Round ${query.round} for ticket "${query.ticketId}" was not found in local Run Ledger`,
    };
  }
  const roundRecord = found.round;
  const bindingError = checkLedgerRoundBinding(ledger, roundRecord, query);
  if (bindingError !== undefined) {
    return bindingError;
  }
  if (hasContradictoryPassVerdict(roundRecord)) {
    return {
      ok: false,
      code: "ledger_contradictory_verdict",
      reason: `Ledger round ${query.round} contains a contradictory PASS verdict with blocking defects`,
    };
  }
  const evaluation = evaluateRoundRecord(roundRecord, query);
  if (evaluation.missingSeatIds.length > 0) {
    return {
      ok: false,
      code: "ledger_missing_seat",
      reason: `Missing required seat verdict(s): ${evaluation.missingSeatIds.join(", ")}`,
      evaluation,
    };
  }
  if (evaluation.verdict !== "PASS" || roundRecord.status !== "passed") {
    return {
      ok: false,
      code: "ledger_seat_failed",
      reason: evaluation.reason,
      evaluation,
    };
  }
  return {
    ok: true,
    evaluation,
    hasCompleteVerifierEvidence: hasVerifiedVerifierPass(roundRecord),
  };
}

function collectVerifierArtifactPaths(
  verdict: RecordedSeatVerdict,
  runDir: string,
): readonly string[] {
  if (verdict.role !== "Verifier") {
    return [];
  }
  return verdict.evidence.commands.flatMap((cmd) =>
    cmd.artifactRefs.map((ref) => (isAbsolute(ref) ? ref : join(runDir, ref))),
  );
}

export function queryApprovedRoundEvidencePaths(
  controlPlane: RunControlPlane,
  query: {
    readonly ticketId: string;
    readonly round: number;
    readonly headSha?: string;
  },
): readonly string[] {
  const ledger = loadRunLedgerInternal(controlPlane);
  const found = ledger.rounds.find(
    (entry) =>
      entry.contract.ticketId === query.ticketId &&
      entry.contract.round === query.round &&
      entry.status === "passed" &&
      (query.headSha === undefined || entry.contract.headSha === query.headSha),
  );
  if (found === undefined) {
    return [];
  }
  const runDir = controlPlane.inspect.paths.runDir;
  return Object.values(found.verdicts).flatMap((verdict) =>
    collectVerifierArtifactPaths(verdict, runDir),
  );
}

function summarizeRedactedSeatVerdict(
  verdict: RecordedSeatVerdict,
): RedactedSeatVerdictSummary {
  const blockingDefectCount = verdict.defects.filter(
    (defect) => defect.severity === "blocking",
  ).length;
  return {
    seatId: redactSensitiveText(verdict.seatId),
    role: verdict.role,
    verdict: verdict.verdict,
    summary: redactSensitiveText(verdict.summary),
    blockingDefectCount,
    ...(verdict.role === "Verifier"
      ? {
          verifiedCommands: verdict.evidence.commands.map(
            (cmd) =>
              `${redactSensitiveText(cmd.command)} (exit=${cmd.exitCode})`,
          ),
        }
      : {}),
  };
}

export function queryRedactedRetroLedgerSummaries(
  controlPlane: RunControlPlane,
): readonly RedactedLedgerRoundSummary[] {
  const ledger = loadRunLedgerInternal(controlPlane);
  return ledger.rounds.map((roundRecord) => ({
    ticketId: redactSensitiveText(roundRecord.contract.ticketId),
    round: roundRecord.contract.round,
    headSha: redactSensitiveText(roundRecord.contract.headSha),
    ...(roundRecord.contract.baseRefOid !== undefined
      ? { baseRefOid: redactSensitiveText(roundRecord.contract.baseRefOid) }
      : {}),
    ...(roundRecord.contract.roundKind !== undefined
      ? { roundKind: roundRecord.contract.roundKind }
      : {}),
    status: roundRecord.status,
    seatVerdicts: Object.values(roundRecord.verdicts).map(
      summarizeRedactedSeatVerdict,
    ),
  }));
}

interface BaseDriftPlanCounts {
  readonly baseDriftRequeuesUsed: number;
  readonly fixRoundsUsed: number;
  readonly roundsExecuted: number;
}

export type BaseDriftReverifyPlan =
  | ({
      readonly kind: "reuse_head";
      readonly headSha: string;
    } & BaseDriftPlanCounts)
  | ({
      readonly kind: "rebase_required";
    } & BaseDriftPlanCounts)
  | ({
      readonly kind: "stale_base";
      readonly reason: string;
    } & BaseDriftPlanCounts)
  | ({
      readonly kind: "requeue_exhausted";
      readonly reason: string;
      readonly headSha?: string;
    } & BaseDriftPlanCounts);

function extractStateBaseAndHead(
  state: ReconstructedConvergence,
): { readonly baseRefOid: string | undefined; readonly headSha: string } | undefined {
  switch (state.status) {
    case "awaiting_round":
      return undefined;
    case "open":
      return {
        baseRefOid: state.currentBaseRefOid,
        headSha: state.currentHeadSha,
      };
    case "approved":
      return {
        baseRefOid: state.approvedBaseRefOid,
        headSha: state.approvedHeadSha,
      };
    default:
      return {
        baseRefOid: state.lastFailedBaseRefOid,
        headSha: state.lastFailedHeadSha,
      };
  }
}

function findReusableHeadForTargetBase(
  ledger: RunLedger,
  ticketId: string,
  state: ReconstructedConvergence,
  targetBaseRefOid: string,
): string | undefined {
  if (!hasBaseDriftRoundForBase(ledger, ticketId, targetBaseRefOid)) {
    return undefined;
  }
  const bound = extractStateBaseAndHead(state);
  return bound?.baseRefOid === targetBaseRefOid ? bound.headSha : undefined;
}

function resolveOpenOrApprovedExhaustedHead(
  state: ReconstructedConvergence,
):
  | { readonly eligible: true; readonly headSha: string | undefined }
  | { readonly eligible: false } {
  if (state.status === "approved") {
    return { eligible: true, headSha: state.approvedHeadSha };
  }
  if (
    state.status === "open" &&
    state.currentRoundKind === "base_drift_reverify"
  ) {
    return { eligible: true, headSha: state.lastApproved?.headSha };
  }
  return { eligible: false };
}

function buildRequeueExhaustedPlanIfApplicable(
  state: ReconstructedConvergence,
  maxRequeue: number,
  counts: BaseDriftPlanCounts,
): BaseDriftReverifyPlan | undefined {
  if (state.baseDriftRequeuesUsed < maxRequeue) {
    return undefined;
  }
  const resolved = resolveOpenOrApprovedExhaustedHead(state);
  if (!resolved.eligible) {
    return undefined;
  }
  return {
    kind: "requeue_exhausted",
    reason: formatRequeueExhaustedReason(maxRequeue),
    ...(resolved.headSha !== undefined ? { headSha: resolved.headSha } : {}),
    ...counts,
  };
}

export function planBaseDriftReverifyAction(options: {
  readonly controlPlane: RunControlPlane;
  readonly ticketId: string;
  readonly targetBaseRefOid: string;
  readonly maxFixRounds?: number;
  readonly maxRequeuePerTicket?: number;
}): BaseDriftReverifyPlan {
  const ledger = loadRunLedgerInternal(options.controlPlane);
  const state = reconstructTicketConvergence(
    ledger,
    options.ticketId,
    options.maxFixRounds ?? DEFAULT_MAX_FIX_ROUNDS,
  );
  const counts: BaseDriftPlanCounts = {
    baseDriftRequeuesUsed: state.baseDriftRequeuesUsed,
    fixRoundsUsed: state.fixRoundsUsed,
    roundsExecuted: state.roundsExecuted,
  };
  const reusableHead = findReusableHeadForTargetBase(
    ledger,
    options.ticketId,
    state,
    options.targetBaseRefOid,
  );
  if (reusableHead !== undefined) {
    return { kind: "reuse_head", headSha: reusableHead, ...counts };
  }
  if (
    isStaleSupersededBase(ledger, options.ticketId, options.targetBaseRefOid)
  ) {
    return {
      kind: "stale_base",
      reason: formatStaleBaseReason(options.targetBaseRefOid),
      ...counts,
    };
  }
  const exhausted = buildRequeueExhaustedPlanIfApplicable(
    state,
    options.maxRequeuePerTicket ?? DEFAULT_MAX_REQUEUE_PER_TICKET,
    counts,
  );
  return exhausted ?? { kind: "rebase_required", ...counts };
}

export function hasTicketBaseDriftRoundForBase(
  controlPlane: RunControlPlane,
  ticketId: string,
  targetBaseRefOid: string,
): boolean {
  const ledger = loadRunLedgerInternal(controlPlane);
  return hasBaseDriftRoundForBase(ledger, ticketId, targetBaseRefOid);
}

export function queryTicketBaseDriftRequeueCounts(
  controlPlane: RunControlPlane,
): ReadonlyMap<string, number> {
  const ledger = loadRunLedgerInternal(controlPlane);
  const counts = new Map<string, number>();
  for (const roundRecord of ledger.rounds) {
    if (roundRecord.contract.roundKind === "base_drift_reverify") {
      const ticketId = roundRecord.contract.ticketId;
      counts.set(ticketId, (counts.get(ticketId) ?? 0) + 1);
    }
  }
  return counts;
}
