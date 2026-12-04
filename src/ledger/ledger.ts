import { existsSync, readFileSync } from "node:fs";
import type { PanelRoleName } from "../domain/types.ts";
import {
  type CheckpointStore,
  CheckpointValidationError,
  hasNonEmptyStrings,
  isEnumString,
  isNonEmptyString,
  isPlainRecord,
  isPositiveInteger as isPositiveSafeInt,
  withLeaseLock,
  writeJsonAtomic,
} from "../state/checkpoint.ts";
import { redactSensitiveText, redactStructuredObject } from "./redaction.ts";

const GIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const VALID_SEAT_ROLES = new Set<string>(["Reviewer", "Verifier"]);
const VALID_VERDICT_VALUES = new Set<string>(["PASS", "FAIL"]);
const VALID_DEFECT_SEVERITIES = new Set<string>(["blocking", "non_blocking"]);
const VALID_ROUND_STATUSES = new Set<string>(["open", "passed", "failed"]);
const REQUIRED_DEFECT_STRINGS = ["id", "gate", "premise", "summary"] as const;
const REQUIRED_ENVELOPE_STRINGS = [
  "runId",
  "ticketId",
  "seatId",
  "summary",
] as const;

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
  | "previous_round_open";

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
  | "conflicting_duplicate_verdict";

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
    };

export type FinalizeReviewRoundResult =
  | {
      readonly finalized: true;
      readonly round: ReviewRoundRecord;
    }
  | {
      readonly finalized: false;
      readonly code: "round_not_found";
      readonly reason: string;
    };

export interface OpenReviewRoundOptions {
  readonly store: CheckpointStore;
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
  readonly store: CheckpointStore;
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly verdict: unknown;
}

export interface FinalizeReviewRoundOptions {
  readonly store: CheckpointStore;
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

export { isNonEmptyString, isPositiveSafeInt };

export function isValidGitSha(value: unknown): value is string {
  return typeof value === "string" && GIT_SHA_PATTERN.test(value);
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
  if (options.runId !== options.store.paths.runId) {
    return {
      ok: false,
      code: "run_id_mismatch",
      reason: `Contract runId "${options.runId}" does not match store runId "${options.store.paths.runId}"`,
    };
  }
  if (
    !isNonEmptyString(options.ticketId) ||
    !isPositiveSafeInt(options.round) ||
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
    isPositiveSafeInt(raw.round) &&
    isPositiveSafeInt(raw.openedAtEpoch) &&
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
    !hasValidEnvelopeShape(raw) ||
    raw.seatId !== seatKey ||
    !isEnumString(raw.verdict, VALID_VERDICT_VALUES) ||
    !isNonEmptyString(raw.recordedAt) ||
    !isPositiveSafeInt(raw.recordedAtEpoch) ||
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

export function loadRunLedger(store: CheckpointStore): RunLedger {
  const filePath = store.paths.ledgerFile;
  if (!existsSync(filePath)) {
    return { schemaVersion: 1, runId: store.paths.runId, rounds: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch {
    throw new LedgerValidationError(filePath, "ledger file contains invalid JSON");
  }
  if (!isLedgerDocument(parsed, store.paths.runId)) {
    throw new LedgerValidationError(
      filePath,
      `ledger schemaVersion must be 1, runId must match "${store.paths.runId}", and rounds must be an array`,
    );
  }
  return parsed;
}

function saveRunLedger(store: CheckpointStore, ledger: RunLedger): void {
  writeJsonAtomic(store.paths.ledgerFile, ledger, store.atomicWriteOptions);
}

function findRoundIndex(
  rounds: readonly ReviewRoundRecord[],
  ticketId: string,
  round: number,
): number {
  return rounds.findIndex(
    (entry) =>
      entry.contract.ticketId === ticketId && entry.contract.round === round,
  );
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

export function openReviewRound(
  options: OpenReviewRoundOptions,
): OpenReviewRoundResult {
  const validated = validateContractFields(options);
  if (!validated.ok) {
    return { opened: false, code: validated.code, reason: validated.reason };
  }

  return withLeaseLock(
    options.store,
    options.expectedEpoch,
    () => {
      const ledger = loadRunLedger(options.store);
      const existingIndex = findRoundIndex(
        ledger.rounds,
        options.ticketId,
        options.round,
      );
      const candidateContract = {
        runId: options.runId,
        ticketId: options.ticketId,
        round: options.round,
        headSha: options.headSha,
        requiredSeats: validated.seats,
        policyVersion: options.policyVersion,
      };

      if (existingIndex !== -1) {
        const existing = ledger.rounds[existingIndex]!;
        if (
          contractSignature(existing.contract) ===
          contractSignature(candidateContract)
        ) {
          return { opened: true, idempotent: true, round: existing };
        }
        return {
          opened: false,
          code: "contract_conflict",
          reason: `Round ${options.round} for ticket "${options.ticketId}" is already locked with a different contract`,
        };
      }

      const openOther = ledger.rounds.find(
        (entry) =>
          entry.contract.ticketId === options.ticketId &&
          entry.status === "open",
      );
      if (openOther) {
        return {
          opened: false,
          code: "previous_round_open",
          reason: `Cannot open round ${options.round} while round ${openOther.contract.round} is still open`,
        };
      }

      const created: ReviewRoundRecord = {
        contract: {
          ...candidateContract,
          openedAt: options.store.now(),
          openedAtEpoch: options.expectedEpoch,
        },
        status: "open",
        verdicts: {},
      };
      saveRunLedger(options.store, {
        ...ledger,
        rounds: [...ledger.rounds, created],
      });
      return { opened: true, idempotent: false, round: created };
    },
    options.holderId,
  );
}

function isValidOptionalString(value: unknown): boolean {
  return value === undefined || isNonEmptyString(value);
}

function isValidOptionalPositiveInt(value: unknown): boolean {
  return value === undefined || isPositiveSafeInt(value);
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

function parseReviewDefect(raw: unknown): ReviewDefect | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const hasCoreFields =
    hasNonEmptyStrings(raw, REQUIRED_DEFECT_STRINGS) &&
    typeof raw.severity === "string" &&
    VALID_DEFECT_SEVERITIES.has(raw.severity);
  if (!hasCoreFields || !hasValidOptionalDefectFields(raw)) {
    return undefined;
  }
  return {
    id: raw.id as string,
    gate: raw.gate as string,
    premise: raw.premise as string,
    severity: raw.severity as DefectSeverity,
    summary: raw.summary as string,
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

function parseCommandEvidence(
  raw: unknown,
  allowEmptyArtifactRefs: boolean,
): VerificationCommandEvidence | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const validExitCode =
    typeof raw.exitCode === "number" && Number.isSafeInteger(raw.exitCode);
  const validRefs =
    Array.isArray(raw.artifactRefs) &&
    (allowEmptyArtifactRefs || raw.artifactRefs.length > 0) &&
    raw.artifactRefs.every((entry) => isNonEmptyString(entry));
  if (!isNonEmptyString(raw.command) || !validExitCode || !validRefs) {
    return undefined;
  }
  return {
    command: raw.command,
    exitCode: raw.exitCode as number,
    artifactRefs: [...raw.artifactRefs],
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

interface ParsedVerdictEnvelope {
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly seatId: string;
  readonly role: SeatRole;
  readonly verdict: SeatVerdictValue;
  readonly summary: string;
  readonly defects: readonly ReviewDefect[];
  readonly rawEvidence: unknown;
}

function hasValidEnvelopeShape(raw: Record<string, unknown>): boolean {
  return (
    hasNonEmptyStrings(raw, REQUIRED_ENVELOPE_STRINGS) &&
    isPositiveSafeInt(raw.round) &&
    isValidGitSha(raw.headSha) &&
    typeof raw.role === "string" &&
    VALID_SEAT_ROLES.has(raw.role)
  );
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
  if (typeof raw.verdict !== "string" || !VALID_VERDICT_VALUES.has(raw.verdict)) {
    return {
      ok: false,
      code: "invalid_verdict",
      reason: `Verdict must be "PASS" or "FAIL", received "${String(raw.verdict)}"`,
    };
  }
  const defects = parseDefectsList(raw.defects);
  if (!hasValidEnvelopeShape(raw) || defects === undefined) {
    return {
      ok: false,
      code: "invalid_schema",
      reason: "Verdict payload is missing or has malformed required fields",
    };
  }
  if (raw.runId !== expectedRunId) {
    return {
      ok: false,
      code: "run_id_mismatch",
      reason: `Verdict runId "${String(raw.runId)}" does not match ledger runId "${expectedRunId}"`,
    };
  }
  return {
    ok: true,
    envelope: {
      runId: raw.runId as string,
      ticketId: raw.ticketId as string,
      round: raw.round as number,
      headSha: raw.headSha as string,
      seatId: raw.seatId as string,
      role: raw.role as SeatRole,
      verdict: raw.verdict as SeatVerdictValue,
      summary: raw.summary as string,
      defects,
      rawEvidence: raw.evidence,
    },
  };
}

function validateVerdictSemantics(
  envelope: ParsedVerdictEnvelope,
  roundRecord: ReviewRoundRecord,
):
  | { readonly ok: true; readonly evidence?: VerificationEvidence }
  | { readonly ok: false; readonly code: LedgerRejectionCode; readonly reason: string } {
  if (roundRecord.status !== "open") {
    return {
      ok: false,
      code: "round_finalized",
      reason: `Round ${roundRecord.contract.round} is finalized (${roundRecord.status}) and rejects late writes`,
    };
  }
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
):
  | { readonly ok: true; readonly evidence?: VerificationEvidence }
  | { readonly ok: false; readonly code: LedgerRejectionCode; readonly reason: string } {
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
    return { ok: true, evidence: parsedEvidence.evidence };
  }
  return { ok: true };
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
  evidence: VerificationEvidence | undefined,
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
  if (envelope.role === "Verifier") {
    return { ...base, role: "Verifier", evidence: evidence! };
  }
  return { ...base, role: "Reviewer" };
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
  const allReported = roundRecord.contract.requiredSeats.every(
    (seat) => verdicts[seat.seatId] !== undefined,
  );
  if (!allReported) {
    return { ...roundRecord, verdicts };
  }
  const allPassed = roundRecord.contract.requiredSeats.every(
    (seat) => verdicts[seat.seatId]!.verdict === "PASS",
  );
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

export function recordSeatVerdict(
  options: RecordSeatVerdictOptions,
): RecordSeatVerdictResult {
  const parsed = parseVerdictEnvelope(options.verdict, options.store.paths.runId);
  if (!parsed.ok) {
    return { accepted: false, code: parsed.code, reason: parsed.reason };
  }

  return withLeaseLock(
    options.store,
    options.expectedEpoch,
    () => {
      const ledger = loadRunLedger(options.store);
      const roundIndex = findRoundIndex(
        ledger.rounds,
        parsed.envelope.ticketId,
        parsed.envelope.round,
      );
      if (roundIndex === -1) {
        return {
          accepted: false,
          code: "round_not_found",
          reason: `Round ${parsed.envelope.round} for ticket "${parsed.envelope.ticketId}" has not been opened`,
        };
      }

      const roundRecord = ledger.rounds[roundIndex]!;
      const semanticCheck = validateVerdictSemantics(parsed.envelope, roundRecord);
      if (!semanticCheck.ok) {
        return {
          accepted: false,
          code: semanticCheck.code,
          reason: semanticCheck.reason,
        };
      }

      const now = options.store.now();
      const candidate = buildRecordedVerdict(
        parsed.envelope,
        semanticCheck.evidence,
        now,
        options.expectedEpoch,
      );
      const existing = roundRecord.verdicts[candidate.seatId];
      if (existing !== undefined) {
        if (
          verdictContentSignature(existing) === verdictContentSignature(candidate)
        ) {
          return {
            accepted: true,
            deduplicated: true,
            round: roundRecord,
            verdict: existing,
          };
        }
        return {
          accepted: false,
          code: "conflicting_duplicate_verdict",
          reason: `Seat "${candidate.seatId}" already recorded a conflicting verdict in round ${candidate.round}`,
        };
      }

      const updatedRound = computeUpdatedRound(roundRecord, candidate, now);
      saveRunLedger(options.store, {
        ...ledger,
        rounds: replaceRoundAt(ledger.rounds, roundIndex, updatedRound),
      });
      return {
        accepted: true,
        deduplicated: false,
        round: updatedRound,
        verdict: candidate,
      };
    },
    options.holderId,
  );
}

export function finalizeReviewRound(
  options: FinalizeReviewRoundOptions,
): FinalizeReviewRoundResult {
  return withLeaseLock(
    options.store,
    options.expectedEpoch,
    () => {
      const ledger = loadRunLedger(options.store);
      const roundIndex = findRoundIndex(
        ledger.rounds,
        options.ticketId,
        options.round,
      );
      if (roundIndex === -1) {
        return {
          finalized: false,
          code: "round_not_found",
          reason: `Round ${options.round} for ticket "${options.ticketId}" does not exist`,
        };
      }
      const existing = ledger.rounds[roundIndex]!;
      if (existing.status !== "open") {
        return { finalized: true, round: existing };
      }

      const finalizationReason = isNonEmptyString(options.reason)
        ? options.reason
        : "finalized_with_missing_seats";
      const finalizedRound: ReviewRoundRecord = {
        ...existing,
        status: "failed",
        finalizedAt: options.store.now(),
        finalizationReason,
      };
      saveRunLedger(options.store, {
        ...ledger,
        rounds: replaceRoundAt(ledger.rounds, roundIndex, finalizedRound),
      });
      return { finalized: true, round: finalizedRound };
    },
    options.holderId,
  );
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
  const roundIndex = findRoundIndex(ledger.rounds, query.ticketId, query.round);
  if (roundIndex === -1) {
    return buildFailedEvaluation(
      query,
      `Round ${query.round} for ticket "${query.ticketId}" was not found in ledger`,
    );
  }
  const roundRecord = ledger.rounds[roundIndex]!;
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
  if (!verdict) {
    return `- \`${seat.seatId}\` (${seat.role}): **MISSING**`;
  }
  return `- \`${seat.seatId}\` (${seat.role}): **${verdict.verdict}** — ${verdict.summary}`;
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
      `- \`${entry.seatId}\` checkout \`${entry.evidence.checkoutSha}\` (cleanCheckout=${String(entry.evidence.cleanCheckout)})`,
    );
    for (const cmd of entry.evidence.commands) {
      lines.push(
        `  - \`${cmd.command}\` (exitCode=${cmd.exitCode}; artifacts: ${cmd.artifactRefs.join(", ")})`,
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
        lines.push(`- [${defect.gate}] (${defect.premise}): ${defect.summary}`);
      }
    }
  }
  if (lines.length === 0) {
    return [];
  }
  return [``, `#### Blocking Defects`, ...lines];
}

export function formatRedactedPrComment(round: ReviewRoundRecord): string {
  const safeRound = redactStructuredObject(round);
  const { contract } = safeRound;
  const seatLines = contract.requiredSeats.map((seat) =>
    formatSeatLine(seat, safeRound.verdicts[seat.seatId]),
  );
  const recordedVerdicts = Object.values(safeRound.verdicts);

  const sections = [
    `### Linear Mode Review & Verification Mirror (Read-Only)`,
    `> Authoritative verdicts live in the local Run Ledger outside worktrees; editing or deleting this PR comment does not alter Merge Gate decisions.`,
    ``,
    `- Run: \`${contract.runId}\` | Ticket: \`${contract.ticketId}\` | Round: \`${contract.round}\``,
    `- Locked HEAD SHA: \`${contract.headSha}\` | Policy: \`${contract.policyVersion}\` | Status: \`${safeRound.status}\``,
    ``,
    `#### Required Seats`,
    ...seatLines,
    ...formatDefectSection(recordedVerdicts),
    ...formatEvidenceSection(recordedVerdicts),
  ];

  return redactSensitiveText(sections.join("\n"));
}
