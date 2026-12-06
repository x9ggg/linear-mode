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

const VALID_SEAT_ROLES = new Set<string>(["Reviewer", "Verifier"]);
const VALID_ROUND_STATUSES = new Set<string>(["open", "passed", "failed"]);

export type SeatRole = PanelRoleName;
export type SeatVerdictValue = "PASS" | "FAIL";
export type DefectSeverity = "blocking" | "non_blocking";
export type ReviewRoundStatus = "open" | "passed" | "failed";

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

export interface VerificationCommandEvidence {
  readonly command: string;
  readonly exitCode: number;
  readonly artifactRefs: readonly string[];
}

export interface VerificationEvidence {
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

export interface ReviewRoundContract {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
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

export type RecordedReviewerVerdict = RecordedSeatVerdictBase & {
  readonly role: "Reviewer";
};

export type RecordedVerifierVerdict = RecordedSeatVerdictBase & {
  readonly role: "Verifier";
  readonly evidence: VerificationEvidence;
};

export type RecordedSeatVerdict =
  | RecordedReviewerVerdict
  | RecordedVerifierVerdict;

export interface ReviewRoundRecord {
  readonly contract: ReviewRoundContract;
  readonly status: ReviewRoundStatus;
  readonly verdicts: Readonly<Record<string, RecordedSeatVerdict>>;
  readonly finalizedAt?: string;
  readonly finalizationReason?: string;
}

export interface RunLedger {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly rounds: readonly ReviewRoundRecord[];
}

export type OpenRoundRejectionCode =
  | "invalid_contract"
  | "run_id_mismatch"
  | "contract_conflict"
  | "previous_round_open"
  | "run_not_running";

export type OpenReviewRoundResult =
  | {
      readonly opened: true;
      readonly idempotent: boolean;
      readonly round: ReviewRoundRecord;
    }
  | {
      readonly opened: false;
      readonly code: OpenRoundRejectionCode;
      readonly reason: string;
      readonly inactiveStatus?: InactiveRunStatus;
    };

export type LedgerRejectionCode =
  | "invalid_schema"
  | "run_id_mismatch"
  | "round_not_found"
  | "round_finalized"
  | "head_sha_mismatch"
  | "unknown_seat"
  | "role_mismatch"
  | "invalid_verdict"
  | "contradictory_verdict"
  | "missing_verifier_evidence"
  | "dirty_checkout_rejected"
  | "conflicting_duplicate_verdict"
  | "run_not_running";

export type RecordSeatVerdictResult =
  | {
      readonly accepted: true;
      readonly deduplicated: boolean;
      readonly round: ReviewRoundRecord;
      readonly verdict: RecordedSeatVerdict;
    }
  | {
      readonly accepted: false;
      readonly code: LedgerRejectionCode;
      readonly reason: string;
      readonly inactiveStatus?: InactiveRunStatus;
    };

export type FinalizeReviewRoundResult =
  | {
      readonly finalized: true;
      readonly round: ReviewRoundRecord;
    }
  | {
      readonly finalized: false;
      readonly code: "round_not_found" | "run_not_running";
      readonly reason: string;
      readonly inactiveStatus?: InactiveRunStatus;
    };

export interface OpenReviewRoundOptions {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly requiredSeats: readonly RequiredSeatSpec[];
  readonly policyVersion: string;
}

export interface RecordSeatVerdictOptions {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly verdict: unknown;
}

export interface FinalizeReviewRoundOptions {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly ticketId: string;
  readonly round: number;
  readonly reason?: string;
}

export interface RoundLedgerQuery {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
}

export interface RoundEvaluationResult {
  readonly verdict: SeatVerdictValue;
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly reason: string;
  readonly passedSeatIds: readonly string[];
  readonly failedSeatIds: readonly string[];
  readonly missingSeatIds: readonly string[];
  readonly blockingDefects: readonly ReviewDefect[];
}

export class LedgerValidationError extends CheckpointValidationError {
  override readonly name = "LedgerValidationError";

  constructor(path: string, reason: string) {
    super(path, reason, "run ledger");
  }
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
  readonly requiredSeats: readonly RequiredSeatSpec[];
  readonly policyVersion: string;
}): string {
  return JSON.stringify({
    runId: contract.runId,
    ticketId: contract.ticketId,
    round: contract.round,
    headSha: contract.headSha,
    requiredSeats: contract.requiredSeats,
    policyVersion: contract.policyVersion,
  });
}

function validateContractFields(
  options: OpenReviewRoundOptions,
):
  | { readonly ok: true; readonly seats: readonly RequiredSeatSpec[] }
  | { readonly ok: false; readonly code: OpenRoundRejectionCode; readonly reason: string } {
  const expectedRunId = options.controlPlane.inspect.paths.runId;
  if (options.runId !== expectedRunId) {
    return {
      ok: false,
      code: "run_id_mismatch",
      reason: `Contract runId "${options.runId}" does not match control plane runId "${expectedRunId}"`,
    };
  }
  if (
    !isNonEmptyString(options.ticketId) ||
    !isPositiveInteger(options.round) ||
    !isValidGitSha(options.headSha) ||
    !isNonEmptyString(options.policyVersion)
  ) {
    return {
      ok: false,
      code: "invalid_contract",
      reason:
        "ticketId, round, headSha, and policyVersion must be valid non-empty contract fields",
    };
  }
  const seatCheck = validateRequiredSeats(options.requiredSeats);
  if (!seatCheck.ok) {
    return { ok: false, code: "invalid_contract", reason: seatCheck.reason };
  }
  return { ok: true, seats: seatCheck.seats };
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

function isValidStoredContract(raw: unknown, expectedRunId: string): boolean {
  return (
    isPlainRecord(raw) &&
    raw.runId === expectedRunId &&
    hasNonEmptyStrings(raw, ["ticketId", "policyVersion", "openedAt"]) &&
    isPositiveInteger(raw.round) &&
    isPositiveInteger(raw.openedAtEpoch) &&
    isValidGitSha(raw.headSha) &&
    Array.isArray(raw.requiredSeats) &&
    raw.requiredSeats.length > 0 &&
    raw.requiredSeats.every((seat) => isValidStoredSeatSpec(seat))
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

function isLedgerDocument(
  value: unknown,
  expectedRunId: string,
): value is RunLedger {
  return (
    isPlainRecord(value) &&
    value.schemaVersion === 1 &&
    value.runId === expectedRunId &&
    Array.isArray(value.rounds) &&
    value.rounds.every((round) => isValidStoredRoundRecord(round, expectedRunId))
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
          `ledger schemaVersion must be 1, runId must match "${expectedRunId}", and rounds must be an array`,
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

export function loadRunLedger(controlPlane: RunControlPlane): RunLedger {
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

function mutateOpenReviewRound(
  ledger: RunLedger,
  options: OpenReviewRoundOptions,
  seats: readonly RequiredSeatSpec[],
): MutateArtifactOutcome<RunLedger, OpenReviewRoundResult> {
  const existingEntry = findRoundEntry(
    ledger.rounds,
    options.ticketId,
    options.round,
  );
  const candidateContract = {
    runId: options.runId,
    ticketId: options.ticketId,
    round: options.round,
    headSha: options.headSha,
    requiredSeats: seats,
    policyVersion: options.policyVersion,
  };

  if (existingEntry !== undefined) {
    const existing = existingEntry.round;
    if (
      contractSignature(existing.contract) ===
      contractSignature(candidateContract)
    ) {
      return {
        commit: false,
        result: { opened: true, idempotent: true, round: existing },
      };
    }
    return {
      commit: false,
      result: {
        opened: false,
        code: "contract_conflict",
        reason: `Round ${options.round} for ticket "${options.ticketId}" is already locked with a different contract`,
      },
    };
  }

  const openOther = ledger.rounds.find(
    (entry) =>
      entry.contract.ticketId === options.ticketId && entry.status === "open",
  );
  if (openOther) {
    return {
      commit: false,
      result: {
        opened: false,
        code: "previous_round_open",
        reason: `Cannot open round ${options.round} while round ${openOther.contract.round} is still open`,
      },
    };
  }

  const created: ReviewRoundRecord = {
    contract: {
      ...candidateContract,
      openedAt: options.controlPlane.inspect.now(),
      openedAtEpoch: options.expectedEpoch,
    },
    status: "open",
    verdicts: {},
  };
  return {
    commit: true,
    nextValue: {
      ...ledger,
      rounds: [...ledger.rounds, created],
    },
    result: { opened: true, idempotent: false, round: created },
  };
}

export function openReviewRound(
  options: OpenReviewRoundOptions,
): OpenReviewRoundResult {
  const validated = validateContractFields(options);
  if (!validated.ok) {
    return { opened: false, code: validated.code, reason: validated.reason };
  }

  const mutated = options.controlPlane
    .lease(options.expectedEpoch, options.holderId)
    .mutateArtifact(
      "run_ledger",
      createLedgerArtifactCodec(options.controlPlane.inspect.paths.runId),
      (ledger) => mutateOpenReviewRound(ledger, options, validated.seats),
    );
  if (!mutated.active) {
    return {
      opened: false,
      code: "run_not_running",
      reason: mutated.reason,
      inactiveStatus: mutated.status,
    };
  }
  return mutated.result;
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
  return {
    command,
    exitCode,
    artifactRefs,
  };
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

interface ParsedEnvelopeHeader {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly seatId: string;
  readonly role: SeatRole;
  readonly summary: string;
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
  return { ok: true, role: "Reviewer" };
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
): RecordedSeatVerdict | undefined {
  const existing = roundRecord.verdicts[envelope.seatId];
  if (
    existing === undefined ||
    envelope.headSha !== roundRecord.contract.headSha ||
    envelope.role !== existing.role
  ) {
    return undefined;
  }
  const consistency = validateVerdictConsistency(
    envelope,
    roundRecord.contract.headSha,
  );
  if (!consistency.ok) {
    return undefined;
  }
  const candidate = buildRecordedVerdict(
    envelope,
    consistency,
    existing.recordedAt,
    existing.recordedAtEpoch,
  );
  return verdictContentSignature(existing) === verdictContentSignature(candidate)
    ? existing
    : undefined;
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

function applyFinalizedRoundReplay(
  envelope: ParsedVerdictEnvelope,
  roundRecord: ReviewRoundRecord,
): MutateArtifactOutcome<RunLedger, RecordSeatVerdictResult> {
  const replayed = tryMatchFinalizedReplay(envelope, roundRecord);
  if (replayed !== undefined) {
    return {
      commit: false,
      result: {
        accepted: true,
        deduplicated: true,
        round: roundRecord,
        verdict: replayed,
      },
    };
  }
  return {
    commit: false,
    result: {
      accepted: false,
      code: "round_finalized",
      reason: `Round ${roundRecord.contract.round} is finalized (${roundRecord.status}) and rejects late writes`,
    },
  };
}

function applyOpenRoundVerdict(
  ledger: RunLedger,
  roundIndex: number,
  roundRecord: ReviewRoundRecord,
  envelope: ParsedVerdictEnvelope,
  options: RecordSeatVerdictOptions,
): MutateArtifactOutcome<RunLedger, RecordSeatVerdictResult> {
  const semanticCheck = validateVerdictSemantics(envelope, roundRecord);
  if (!semanticCheck.ok) {
    return {
      commit: false,
      result: {
        accepted: false,
        code: semanticCheck.code,
        reason: semanticCheck.reason,
      },
    };
  }

  const now = options.controlPlane.inspect.now();
  const candidate = buildRecordedVerdict(
    envelope,
    semanticCheck,
    now,
    options.expectedEpoch,
  );
  const existing = roundRecord.verdicts[candidate.seatId];
  if (existing !== undefined) {
    if (
      verdictContentSignature(existing) === verdictContentSignature(candidate)
    ) {
      return {
        commit: false,
        result: {
          accepted: true,
          deduplicated: true,
          round: roundRecord,
          verdict: existing,
        },
      };
    }
    return {
      commit: false,
      result: {
        accepted: false,
        code: "conflicting_duplicate_verdict",
        reason: `Seat "${candidate.seatId}" already recorded a conflicting verdict in round ${candidate.round}`,
      },
    };
  }

  const updatedRound = computeUpdatedRound(roundRecord, candidate, now);
  return {
    commit: true,
    nextValue: {
      ...ledger,
      rounds: replaceRoundAt(ledger.rounds, roundIndex, updatedRound),
    },
    result: {
      accepted: true,
      deduplicated: false,
      round: updatedRound,
      verdict: candidate,
    },
  };
}

function mutateRecordSeatVerdict(
  ledger: RunLedger,
  envelope: ParsedVerdictEnvelope,
  options: RecordSeatVerdictOptions,
): MutateArtifactOutcome<RunLedger, RecordSeatVerdictResult> {
  const foundRound = findRoundEntry(
    ledger.rounds,
    envelope.ticketId,
    envelope.round,
  );
  if (foundRound === undefined) {
    return {
      commit: false,
      result: {
        accepted: false,
        code: "round_not_found",
        reason: `Round ${envelope.round} for ticket "${envelope.ticketId}" has not been opened`,
      },
    };
  }

  const { index: roundIndex, round: roundRecord } = foundRound;
  if (roundRecord.status !== "open") {
    return applyFinalizedRoundReplay(envelope, roundRecord);
  }
  return applyOpenRoundVerdict(
    ledger,
    roundIndex,
    roundRecord,
    envelope,
    options,
  );
}

export function recordSeatVerdict(
  options: RecordSeatVerdictOptions,
): RecordSeatVerdictResult {
  const expectedRunId = options.controlPlane.inspect.paths.runId;
  const parsed = parseVerdictEnvelope(options.verdict, expectedRunId);
  if (!parsed.ok) {
    return { accepted: false, code: parsed.code, reason: parsed.reason };
  }

  const mutated = options.controlPlane
    .lease(options.expectedEpoch, options.holderId)
    .mutateArtifact(
      "run_ledger",
      createLedgerArtifactCodec(expectedRunId),
      (ledger) => mutateRecordSeatVerdict(ledger, parsed.envelope, options),
    );
  if (!mutated.active) {
    return {
      accepted: false,
      code: "run_not_running",
      reason: mutated.reason,
      inactiveStatus: mutated.status,
    };
  }
  return mutated.result;
}

function mutateFinalizeReviewRound(
  ledger: RunLedger,
  options: FinalizeReviewRoundOptions,
): MutateArtifactOutcome<RunLedger, FinalizeReviewRoundResult> {
  const foundRound = findRoundEntry(
    ledger.rounds,
    options.ticketId,
    options.round,
  );
  if (foundRound === undefined) {
    return {
      commit: false,
      result: {
        finalized: false,
        code: "round_not_found",
        reason: `Round ${options.round} for ticket "${options.ticketId}" does not exist`,
      },
    };
  }
  const { index: roundIndex, round: existing } = foundRound;
  if (existing.status !== "open") {
    return { commit: false, result: { finalized: true, round: existing } };
  }

  const finalizationReason = isNonEmptyString(options.reason)
    ? options.reason
    : "finalized_with_missing_seats";
  const finalizedRound: ReviewRoundRecord = {
    ...existing,
    status: "failed",
    finalizedAt: options.controlPlane.inspect.now(),
    finalizationReason,
  };
  return {
    commit: true,
    nextValue: {
      ...ledger,
      rounds: replaceRoundAt(ledger.rounds, roundIndex, finalizedRound),
    },
    result: { finalized: true, round: finalizedRound },
  };
}

export function finalizeReviewRound(
  options: FinalizeReviewRoundOptions,
): FinalizeReviewRoundResult {
  const mutated = options.controlPlane
    .lease(options.expectedEpoch, options.holderId)
    .mutateArtifact(
      "run_ledger",
      createLedgerArtifactCodec(options.controlPlane.inspect.paths.runId),
      (ledger) => mutateFinalizeReviewRound(ledger, options),
    );
  if (!mutated.active) {
    return {
      finalized: false,
      code: "run_not_running",
      reason: mutated.reason,
      inactiveStatus: mutated.status,
    };
  }
  return mutated.result;
}

function matchesSeatIdentity(
  verdict: RecordedSeatVerdict,
  seat: RequiredSeatSpec,
  query: RoundLedgerQuery,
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
  query: RoundLedgerQuery,
): boolean {
  if (verdict.verdict !== "PASS" || !matchesSeatIdentity(verdict, seat, query)) {
    return false;
  }
  if (verdict.role === "Verifier") {
    return isValidStoredVerifierPass(verdict, query.headSha);
  }
  return true;
}

function buildFailedEvaluation(
  query: RoundLedgerQuery,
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
  query: RoundLedgerQuery,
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

export function evaluateRoundLedger(
  ledger: RunLedger,
  query: RoundLedgerQuery,
): RoundEvaluationResult {
  if (ledger.runId !== query.runId) {
    return buildFailedEvaluation(
      query,
      `Ledger runId "${ledger.runId}" does not match query runId "${query.runId}"`,
    );
  }
  const foundRound = findRoundEntry(ledger.rounds, query.ticketId, query.round);
  if (foundRound === undefined) {
    return buildFailedEvaluation(
      query,
      `Round ${query.round} for ticket "${query.ticketId}" was not found in ledger`,
    );
  }
  const roundRecord = foundRound.round;
  if (roundRecord.contract.headSha !== query.headSha) {
    return buildFailedEvaluation(
      query,
      `Locked headSha "${roundRecord.contract.headSha}" does not match queried headSha "${query.headSha}"`,
    );
  }

  const summary = summarizeSeatVerdicts(roundRecord, query);
  const allPassed =
    summary.missingSeatIds.length === 0 && summary.failedSeatIds.length === 0;

  return {
    verdict: allPassed ? "PASS" : "FAIL",
    runId: query.runId,
    ticketId: query.ticketId,
    round: query.round,
    headSha: query.headSha,
    reason: allPassed
      ? "All required seats passed for exact candidate SHA"
      : `Round failed: ${summary.failedSeatIds.length} failed seat(s), ${summary.missingSeatIds.length} missing seat(s)`,
    ...summary,
  };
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

export function formatRedactedPrComment(round: ReviewRoundRecord): string {
  const { contract } = round;
  const seatLines = contract.requiredSeats.map((seat) =>
    formatSeatLine(seat, round.verdicts[seat.seatId]),
  );
  const recordedVerdicts = Object.values(round.verdicts);

  const sections = [
    `### Linear Mode Review & Verification Mirror (Read-Only)`,
    `> Authoritative verdicts live in the local Run Ledger outside worktrees; editing or deleting this PR comment does not alter Merge Gate decisions.`,
    ``,
    `- Run: \`${redactSensitiveText(contract.runId)}\` | Ticket: \`${redactSensitiveText(contract.ticketId)}\` | Round: \`${contract.round}\``,
    `- Locked HEAD SHA: \`${redactSensitiveText(contract.headSha)}\` | Policy: \`${redactSensitiveText(contract.policyVersion)}\` | Status: \`${round.status}\``,
    ``,
    `#### Required Seats`,
    ...seatLines,
    ...formatDefectSection(recordedVerdicts),
    ...formatEvidenceSection(recordedVerdicts),
  ];

  return redactSensitiveText(sections.join("\n"));
}
