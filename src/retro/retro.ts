import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AuditDigest } from "../audit/digest.ts";
import {
  AUTO_MERGE_REQUIRED_CAPABILITIES,
  CAPABILITY_KEYS,
  NATIVE_HOST_KINDS,
  TRANSPORT_MODES,
} from "../dispatch/native-fallback.ts";
import {
  isNonEmptyString,
  isPositiveSafeInt,
  isValidGitSha,
  loadRunLedger,
  type RecordedSeatVerdict,
  type ReviewRoundRecord,
} from "../ledger/ledger.ts";
import {
  redactSensitiveText,
  redactStructuredObject,
} from "../ledger/redaction.ts";
import {
  AGENT_READY_LABEL,
  formatTicketTypeMarker,
  SPEC_TYPE_LABEL,
  TICKET_TYPE_LABEL,
} from "../planner/splitter.ts";
import type { FrozenRunSnapshot } from "../preflight/gate.ts";
import {
  createCheckpointStore,
  isEnumString,
  isNonNegativeInteger,
  isPlainRecord,
  writeJsonAtomic,
} from "../state/checkpoint.ts";
import {
  resolveRunStatePaths,
  type RunStatePaths,
} from "../state/paths.ts";

export const AUDIT_DIGEST_FILENAME = "audit-digest.json";

export const RATCHET_TARGETS = [
  "glossary",
  "adr",
  "standard_or_test",
  "playbook_or_model",
] as const;

export type RatchetTargetKind = (typeof RATCHET_TARGETS)[number];

const DIGEST_REQUIRED_STRINGS = [
  "runId",
  "specId",
  "specTitle",
  "generatedAt",
  "integratedBaseSha",
] as const;
const DIGEST_REQUIRED_ARRAYS = [
  "mergedPrs",
  "closedInvestigations",
  "verdictSummaries",
  "tradeoffs",
  "residualRisks",
  "evidenceIssues",
  "circuitBreakers",
  "humanQueue",
] as const;
const SPEC_STATUS_SET = new Set<string>([
  "open_awaiting_human",
  "open_halted",
  "closed_accepted",
]);
const VERDICT_SET = new Set<string>(["PASS", "FAIL"]);
const RISK_SEVERITY_SET = new Set<string>(["low", "medium", "high"]);
const EVIDENCE_STATUS_SET = new Set<string>(["stale", "inaccessible"]);
const BREAKER_SCOPE_SET = new Set<string>(["ticket", "cli_capability", "run"]);
const HUMAN_QUEUE_CATEGORY_SET = new Set<string>([
  "run_halted",
  "circuit_breaker",
  "cli_capability_blocked",
  "inherent_human",
  "acceptance_pending",
]);
const TRANSPORT_MODE_SET = new Set<string>(TRANSPORT_MODES);
const DEGRADATION_HOST_SET = new Set<string>(["herdr", ...NATIVE_HOST_KINDS]);
const LANDING_MODE_SET = new Set<string>(["full_auto", "candidate_pr_only"]);
const CAPABILITY_KEY_SET = new Set<string>(CAPABILITY_KEYS);
const AUTO_MERGE_PREREQ_SET = new Set<string>(AUTO_MERGE_REQUIRED_CAPABILITIES);
const RATCHET_TARGET_MAP: ReadonlyMap<unknown, RatchetTargetKind> = new Map(
  RATCHET_TARGETS.map((target) => [target, target]),
);
const CODE_ACTION_MAP: ReadonlyMap<unknown, CodeCorrectionAction> = new Map([
  ["fix", "fix"],
  ["rollback", "rollback"],
]);
const MANDATORY_RATCHET_FIELDS = [
  "linkedIncident",
  "scope",
  "conflictReview",
  "rollbackCondition",
] as const;
const RATCHET_ONLY_KEYS = [
  "ratchetId",
  "ratchetTarget",
  "target",
  "linkedIncident",
  "scope",
  "conflictReview",
  "rollbackCondition",
  "supersedesAdr",
] as const;
const CODE_ONLY_KEYS = [
  "ticketKey",
  "action",
  "parentTicketId",
  "parentPrNumber",
  "landedSha",
  "acceptanceCriteria",
] as const;
const DEFAULT_RATCHET_PATHS: Readonly<Record<RatchetTargetKind, string>> = {
  glossary: "GLOSSARY.md",
  adr: "docs/adr",
  standard_or_test: "docs/standards/ratchet-rules.md",
  playbook_or_model: "playbooks/ratchet-rules.md",
};
const ADR_FILE_PATTERN = /^(\d{4})-[a-z0-9-]+\.md$/i;
const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export interface RetroRemoteEvidenceEntry {
  readonly prNumber?: number;
  readonly ref: string;
  readonly summary: string;
}

export interface RetroSeatVerdictSummary {
  readonly seatId: string;
  readonly role: "Reviewer" | "Verifier";
  readonly verdict: "PASS" | "FAIL";
  readonly summary: string;
  readonly blockingDefectCount: number;
  readonly verifiedCommands?: readonly string[];
}

export interface RetroLedgerRoundEvidence {
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly status: "open" | "passed" | "failed";
  readonly seatVerdicts: readonly RetroSeatVerdictSummary[];
}

export type RetroInspectionItemKind =
  | "merged_pr"
  | "tradeoff"
  | "residual_risk"
  | "evidence_issue"
  | "circuit_breaker"
  | "human_queue";

export interface RetroInspectionItem {
  readonly id: string;
  readonly kind: RetroInspectionItemKind;
  readonly ticketId?: string;
  readonly summary: string;
  readonly discussionPrompt: string;
}

export interface RetroContext {
  readonly runId: string;
  readonly specId: string;
  readonly digestPath: string;
  readonly digest: AuditDigest;
  readonly ledgerEvidence: readonly RetroLedgerRoundEvidence[];
  readonly localEvidenceFiles: readonly string[];
  readonly remoteEvidence: readonly RetroRemoteEvidenceEntry[];
  readonly inspectionChecklist: readonly RetroInspectionItem[];
}

export interface LoadRetroContextInput {
  readonly stateRoot: string;
  readonly runId?: string;
  readonly specId?: string;
  readonly remoteEvidence?: readonly RetroRemoteEvidenceEntry[];
}

export type LoadRetroContextErrorCode =
  | "invalid_query"
  | "run_not_found"
  | "invalid_digest"
  | "io_error";

export type LoadRetroContextResult =
  | { readonly ok: true; readonly context: RetroContext }
  | {
      readonly ok: false;
      readonly code: LoadRetroContextErrorCode;
      readonly message: string;
      readonly errorCode?: string;
    };

export type CodeCorrectionAction = "fix" | "rollback";

export interface CodeCorrectionTicketInput {
  readonly ticketKey: string;
  readonly action: CodeCorrectionAction;
  readonly title: string;
  readonly parentTicketId: string;
  readonly parentPrNumber?: number;
  readonly landedSha?: string;
  readonly incidentSummary: string;
  readonly acceptanceCriteria: readonly string[];
  readonly labels?: readonly string[];
}

export interface CodeCorrectionTicketDraft {
  readonly outputKind: "code_correction_ticket";
  readonly action: CodeCorrectionAction;
  readonly ticketKey: string;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly parentRunId: string;
  readonly parentSpecId: string;
  readonly parentTicketId: string;
  readonly parentPrNumber?: number;
  readonly landedSha?: string;
  readonly incidentSummary: string;
  readonly acceptanceCriteria: readonly string[];
  readonly queuedForNextRun: true;
}

export interface GovernanceRatchetInput {
  readonly ratchetId: string;
  readonly target: RatchetTargetKind;
  readonly targetPath?: string;
  readonly title: string;
  readonly ruleChange: string;
  readonly linkedIncident: string;
  readonly scope: string;
  readonly conflictReview: string;
  readonly rollbackCondition: string;
  readonly supersedesAdr?: string;
  readonly adrSlug?: string;
}

export interface GovernanceRatchetDraft {
  readonly outputKind: "governance_ratchet";
  readonly ratchetId: string;
  readonly ratchetVersion: string;
  readonly effectiveAfterIso: string;
  readonly target: RatchetTargetKind;
  readonly targetPath: string;
  readonly title: string;
  readonly ruleChange: string;
  readonly linkedIncident: string;
  readonly scope: string;
  readonly conflictReview: string;
  readonly rollbackCondition: string;
  readonly supersedesAdr?: string;
  readonly adrSlug?: string;
  readonly appliesToInFlightRuns: false;
}

export type RetroValidationErrorCode =
  | "invalid_field"
  | "duplicate_id"
  | "missing_provenance"
  | "missing_mandatory_ratchet_field"
  | "invalid_target"
  | "invalid_target_path"
  | "invalid_timestamp"
  | "mixed_output_path_rejected";

export interface RetroValidationError {
  readonly code: RetroValidationErrorCode;
  readonly field: string;
  readonly message: string;
}

export type CreateCodeCorrectionTicketsResult =
  | { readonly ok: true; readonly tickets: readonly CodeCorrectionTicketDraft[] }
  | { readonly ok: false; readonly errors: readonly RetroValidationError[] };

export type DraftGovernanceRatchetsResult =
  | { readonly ok: true; readonly ratchets: readonly GovernanceRatchetDraft[] }
  | { readonly ok: false; readonly errors: readonly RetroValidationError[] };

export interface RetroOutputBundle {
  readonly runId: string;
  readonly specId: string;
  readonly createdAt: string;
  readonly strictPathSeparation: true;
  readonly codeCorrectionTickets: readonly CodeCorrectionTicketDraft[];
  readonly governanceRatchets: readonly GovernanceRatchetDraft[];
  readonly summaryMarkdown: string;
}

export type CreateRetroOutputsResult =
  | { readonly ok: true; readonly output: RetroOutputBundle }
  | { readonly ok: false; readonly errors: readonly RetroValidationError[] };

export type ApplyRatchetErrorCode =
  | "invalid_target_path"
  | "adr_not_found"
  | "adr_not_accepted";

export type ApplyRatchetResult =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly target: RatchetTargetKind;
      readonly ratchetId: string;
      readonly ratchetVersion: string;
      readonly createdPath?: string;
      readonly updatedPath?: string;
      readonly newAdrFilename?: string;
      readonly supersededAdrFilename?: string;
    }
  | {
      readonly ok: false;
      readonly code: ApplyRatchetErrorCode;
      readonly message: string;
    };

export type RatchetApplicabilitySnapshot = Pick<FrozenRunSnapshot, "frozenAt"> & {
  readonly pinnedRatchetVersions?: readonly string[];
};

export function getAuditDigestPath(paths: RunStatePaths): string {
  return join(paths.runDir, AUDIT_DIGEST_FILENAME);
}

export function saveAuditDigest(
  paths: RunStatePaths,
  digest: AuditDigest,
): string {
  const filePath = getAuditDigestPath(paths);
  writeJsonAtomic(filePath, redactStructuredObject(digest));
  return filePath;
}

function hasRequiredStrings(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return isPlainRecord(value) && keys.every((key) => isNonEmptyString(value[key]));
}

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => isNonEmptyString(item));
}

function isEnumList(value: unknown, allowed: ReadonlySet<string>): boolean {
  return Array.isArray(value) && value.every((item) => isEnumString(item, allowed));
}

function isMergedPrEntry(item: unknown): boolean {
  return (
    hasRequiredStrings(item, ["ticketId", "title", "landedSha"]) &&
    isPositiveSafeInt(item.prNumber) &&
    isEnumString(item.reviewVerdict, VERDICT_SET) &&
    isEnumString(item.verificationVerdict, VERDICT_SET)
  );
}

function isClosedInvestigationEntry(item: unknown): boolean {
  return (
    hasRequiredStrings(item, ["ticketId", "title", "summary"]) &&
    isStringList(item.verifiedArtifactIds)
  );
}

function isHumanQueueEntry(item: unknown): boolean {
  return (
    hasRequiredStrings(item, ["itemId", "title", "reason", "recoveryEntryPoint"]) &&
    isEnumString(item.category, HUMAN_QUEUE_CATEGORY_SET) &&
    isNonNegativeInteger(item.blockingImpact) &&
    isStringList(item.blockedTicketIds)
  );
}

function isSpecAcceptanceShape(value: unknown): boolean {
  return (
    hasRequiredStrings(value, ["integratedBaseSha", "verifiedAt"]) &&
    typeof value.passed === "boolean" &&
    isNonNegativeInteger(value.verifiedCriteriaCount)
  );
}

function isRoutedCandidatePrEntry(item: unknown): boolean {
  return (
    hasRequiredStrings(item, ["ticketId", "headSha"]) &&
    isPositiveSafeInt(item.prNumber)
  );
}

function isDegradationScalarsShape(value: Record<string, unknown>): boolean {
  return (
    typeof value.degraded === "boolean" &&
    typeof value.autoMergeRefused === "boolean" &&
    isEnumString(value.transportMode, TRANSPORT_MODE_SET) &&
    isEnumString(value.host, DEGRADATION_HOST_SET) &&
    isEnumString(value.effectiveLandingMode, LANDING_MODE_SET)
  );
}

function isDegradationSectionShape(value: unknown): boolean {
  return (
    hasRequiredStrings(value, ["humanQueueRoutingReason", "markdown"]) &&
    isDegradationScalarsShape(value) &&
    isEnumList(value.missingCapabilities, CAPABILITY_KEY_SET) &&
    isEnumList(value.missingAutoMergePrerequisites, AUTO_MERGE_PREREQ_SET) &&
    Array.isArray(value.candidatePrsRouted) &&
    value.candidatePrsRouted.every(isRoutedCandidatePrEntry) &&
    isStringList(value.notes)
  );
}

const DIGEST_ARRAY_VALIDATORS: Readonly<
  Record<(typeof DIGEST_REQUIRED_ARRAYS)[number], (item: unknown) => boolean>
> = {
  mergedPrs: isMergedPrEntry,
  closedInvestigations: isClosedInvestigationEntry,
  verdictSummaries: (item) =>
    hasRequiredStrings(item, [
      "ticketId",
      "status",
      "reviewSummary",
      "verificationSummary",
    ]),
  tradeoffs: (item) =>
    hasRequiredStrings(item, ["ticketId", "topic", "decision", "rationale"]),
  residualRisks: (item) =>
    hasRequiredStrings(item, ["summary"]) &&
    isEnumString(item.severity, RISK_SEVERITY_SET),
  evidenceIssues: (item) =>
    hasRequiredStrings(item, ["evidenceRef", "reason"]) &&
    isEnumString(item.status, EVIDENCE_STATUS_SET),
  circuitBreakers: (item) =>
    hasRequiredStrings(item, ["code", "reason"]) &&
    isEnumString(item.scope, BREAKER_SCOPE_SET),
  humanQueue: isHumanQueueEntry,
};

function hasValidDigestOptionalSections(raw: Record<string, unknown>): boolean {
  return (
    (raw.specAcceptance === undefined ||
      isSpecAcceptanceShape(raw.specAcceptance)) &&
    (raw.degradation === undefined || isDegradationSectionShape(raw.degradation))
  );
}

function isAuditDigestShape(raw: unknown): raw is AuditDigest {
  return (
    hasRequiredStrings(raw, DIGEST_REQUIRED_STRINGS) &&
    raw.schemaVersion === 1 &&
    isEnumString(raw.specStatus, SPEC_STATUS_SET) &&
    typeof raw.specClosed === "boolean" &&
    typeof raw.automatableFrontierExhausted === "boolean" &&
    hasValidDigestOptionalSections(raw) &&
    DIGEST_REQUIRED_ARRAYS.every((key) => {
      const list = raw[key];
      return Array.isArray(list) && list.every(DIGEST_ARRAY_VALIDATORS[key]);
    })
  );
}

function readAuditDigestText(
  filePath: string,
):
  | { readonly ok: true; readonly content: string }
  | {
      readonly ok: false;
      readonly code: "run_not_found" | "io_error";
      readonly message: string;
      readonly errorCode?: string;
    } {
  try {
    return { ok: true, content: readFileSync(filePath, "utf8") };
  } catch (error) {
    const errorCode =
      isPlainRecord(error) && isNonEmptyString(error.code)
        ? error.code
        : undefined;
    if (errorCode === "ENOENT") {
      return {
        ok: false,
        code: "run_not_found",
        message: `Audit Digest file not found at "${filePath}"`,
      };
    }
    const detail = error instanceof Error ? error.message : String(error);
    const codeTag = errorCode !== undefined ? ` (${errorCode})` : "";
    return {
      ok: false,
      code: "io_error",
      message: `Failed to read Audit Digest file at "${filePath}"${codeTag}: ${detail}`,
      ...(errorCode !== undefined ? { errorCode } : {}),
    };
  }
}

function parseAuditDigestJson(
  content: string,
  filePath: string,
):
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly code: "invalid_digest";
      readonly message: string;
    } {
  try {
    const value: unknown = JSON.parse(content);
    return { ok: true, value };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return {
        ok: false,
        code: "invalid_digest",
        message: `Audit Digest file at "${filePath}" contains invalid JSON`,
      };
    }
    throw error;
  }
}

export function loadAuditDigestFile(
  filePath: string,
):
  | { readonly ok: true; readonly digest: AuditDigest }
  | {
      readonly ok: false;
      readonly code: "run_not_found" | "invalid_digest" | "io_error";
      readonly message: string;
      readonly errorCode?: string;
    } {
  const raw = readAuditDigestText(filePath);
  if (!raw.ok) {
    return raw;
  }
  const parsed = parseAuditDigestJson(raw.content, filePath);
  if (!parsed.ok) {
    return parsed;
  }
  if (!isAuditDigestShape(parsed.value)) {
    return {
      ok: false,
      code: "invalid_digest",
      message: `Audit Digest file at "${filePath}" does not match schemaVersion 1`,
    };
  }
  return { ok: true, digest: redactStructuredObject(parsed.value) };
}

type ResolvedDigestCandidate =
  | {
      readonly ok: true;
      readonly paths: RunStatePaths;
      readonly digestPath: string;
      readonly digest: AuditDigest;
    }
  | {
      readonly ok: false;
      readonly code: LoadRetroContextErrorCode;
      readonly message: string;
      readonly errorCode?: string;
    };

function resolveDigestCandidateByRunId(
  stateRoot: string,
  runId: string,
): ResolvedDigestCandidate {
  let paths: RunStatePaths;
  try {
    paths = resolveRunStatePaths({ runId, stateRoot });
  } catch (error) {
    return {
      ok: false,
      code: "invalid_query",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  const digestPath = getAuditDigestPath(paths);
  const loaded = loadAuditDigestFile(digestPath);
  if (!loaded.ok) {
    return loaded;
  }
  return { ok: true, paths, digestPath, digest: loaded.digest };
}

interface MatchedRunDigest {
  readonly runId: string;
  readonly paths: RunStatePaths;
  readonly digestPath: string;
  readonly digest: AuditDigest;
}

function compareMatchesNewestFirst(
  a: MatchedRunDigest,
  b: MatchedRunDigest,
): number {
  const timeDelta =
    Date.parse(b.digest.generatedAt) - Date.parse(a.digest.generatedAt);
  if (Number.isFinite(timeDelta) && timeDelta !== 0) {
    return timeDelta;
  }
  return b.runId.localeCompare(a.runId);
}

function collectSpecMatches(
  stateRoot: string,
  runsDir: string,
  specId: string,
): MatchedRunDigest[] {
  const matches: MatchedRunDigest[] = [];
  for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const candidate = resolveDigestCandidateByRunId(stateRoot, entry.name);
    if (candidate.ok && candidate.digest.specId === specId) {
      matches.push({ runId: entry.name, ...candidate });
    }
  }
  return matches;
}

function resolveDigestCandidateBySpecId(
  stateRoot: string,
  specId: string,
): ResolvedDigestCandidate {
  const runsDir = resolve(stateRoot, "runs");
  if (!existsSync(runsDir)) {
    return {
      ok: false,
      code: "run_not_found",
      message: `No runs found for specId "${specId}"`,
    };
  }
  const matches = collectSpecMatches(stateRoot, runsDir, specId);
  matches.sort(compareMatchesNewestFirst);
  const newest = matches[0];
  if (newest === undefined) {
    return {
      ok: false,
      code: "run_not_found",
      message: `No Audit Digest found matching specId "${specId}"`,
    };
  }
  return {
    ok: true,
    paths: newest.paths,
    digestPath: newest.digestPath,
    digest: newest.digest,
  };
}

function summarizeSeatVerdict(
  verdict: RecordedSeatVerdict,
): RetroSeatVerdictSummary {
  const blockingDefectCount = verdict.defects.filter(
    (defect) => defect.severity === "blocking",
  ).length;
  return {
    seatId: verdict.seatId,
    role: verdict.role,
    verdict: verdict.verdict,
    summary: verdict.summary,
    blockingDefectCount,
    ...(verdict.role === "Verifier"
      ? {
          verifiedCommands: verdict.evidence.commands.map(
            (cmd) => `${cmd.command} (exit=${cmd.exitCode})`,
          ),
        }
      : {}),
  };
}

function loadRedactedLedgerEvidence(
  paths: RunStatePaths,
): readonly RetroLedgerRoundEvidence[] {
  if (!existsSync(paths.ledgerFile)) {
    return [];
  }
  const ledger = loadRunLedger(createCheckpointStore({ paths }));
  return ledger.rounds.map((roundRecord: ReviewRoundRecord) => {
    const safeRound = redactStructuredObject(roundRecord);
    return {
      ticketId: safeRound.contract.ticketId,
      round: safeRound.contract.round,
      headSha: safeRound.contract.headSha,
      status: safeRound.status,
      seatVerdicts: Object.values(safeRound.verdicts).map(summarizeSeatVerdict),
    };
  });
}

function listLocalEvidenceFiles(paths: RunStatePaths): readonly string[] {
  return existsSync(paths.evidenceDir)
    ? readdirSync(paths.evidenceDir).sort()
    : [];
}

function buildInspectionChecklist(
  digest: AuditDigest,
): readonly RetroInspectionItem[] {
  const mergedItems: RetroInspectionItem[] = digest.mergedPrs.map((pr) => ({
    id: `pr-${pr.prNumber}`,
    kind: "merged_pr",
    ticketId: pr.ticketId,
    summary: `PR #${pr.prNumber} (${pr.ticketId}, ${pr.landedSha.slice(0, 12)}): ${pr.title} [Review=${pr.reviewVerdict}, Verification=${pr.verificationVerdict}]`,
    discussionPrompt:
      "Inspect landed diff behavior and design boundaries; flag any product fix/rollback Ticket or missing Review/Verification rule.",
  }));
  const tradeoffItems: RetroInspectionItem[] = digest.tradeoffs.map(
    (entry, idx) => ({
      id: `tradeoff-${idx + 1}`,
      kind: "tradeoff",
      ticketId: entry.ticketId,
      summary: `${entry.ticketId} — ${entry.topic}: ${entry.decision} (Rationale: ${entry.rationale})`,
      discussionPrompt:
        "Confirm whether this trade-off should stand, be revised via a Code Correction Ticket, or be codified as an ADR/Ratchet.",
    }),
  );
  const riskItems: RetroInspectionItem[] = digest.residualRisks.map(
    (risk, idx) => ({
      id: `risk-${idx + 1}`,
      kind: "residual_risk",
      ...(risk.ticketId !== undefined ? { ticketId: risk.ticketId } : {}),
      summary: `[${risk.severity}] ${risk.summary}`,
      discussionPrompt:
        "Decide whether to schedule a follow-up Code Correction Ticket or tighten a test/standard Ratchet.",
    }),
  );
  const evidenceItems: RetroInspectionItem[] = digest.evidenceIssues.map(
    (issue, idx) => ({
      id: `evidence-${idx + 1}`,
      kind: "evidence_issue",
      ...(issue.ticketId !== undefined ? { ticketId: issue.ticketId } : {}),
      summary: `[${issue.status}] ${issue.evidenceRef}: ${issue.reason}`,
      discussionPrompt:
        "Verify whether missing or stale evidence hid a verification gap requiring a Verifier/Playbook Ratchet.",
    }),
  );
  const breakerItems: RetroInspectionItem[] = digest.circuitBreakers.map(
    (breaker, idx) => ({
      id: `breaker-${idx + 1}`,
      kind: "circuit_breaker",
      ...(breaker.ticketId !== undefined ? { ticketId: breaker.ticketId } : {}),
      summary: `[${breaker.scope}] ${breaker.code}: ${breaker.reason}`,
      discussionPrompt:
        "Identify root cause of this Circuit Breaker and separate immediate code remediation from future-run governance Ratchets.",
    }),
  );
  const humanItems: RetroInspectionItem[] = digest.humanQueue.map((hq) => ({
    id: `human-${hq.itemId}`,
    kind: "human_queue",
    summary: `[${hq.category}] ${hq.itemId} (${hq.title}, blocks=${hq.blockingImpact}): ${hq.reason}`,
    discussionPrompt:
      "Confirm human resolution path and whether future Specs can push or automate parts of this blocker.",
  }));
  return [
    ...mergedItems,
    ...tradeoffItems,
    ...riskItems,
    ...evidenceItems,
    ...breakerItems,
    ...humanItems,
  ];
}

export function loadRetroContext(
  input: LoadRetroContextInput,
): LoadRetroContextResult {
  if (!isNonEmptyString(input.stateRoot)) {
    return {
      ok: false,
      code: "invalid_query",
      message: "stateRoot must be a non-empty directory path",
    };
  }
  let resolved: ResolvedDigestCandidate;
  if (isNonEmptyString(input.runId)) {
    resolved = resolveDigestCandidateByRunId(input.stateRoot, input.runId.trim());
  } else if (isNonEmptyString(input.specId)) {
    resolved = resolveDigestCandidateBySpecId(input.stateRoot, input.specId.trim());
  } else {
    return {
      ok: false,
      code: "invalid_query",
      message: "Either runId or specId must be provided to load Retro context",
    };
  }
  if (!resolved.ok) {
    return resolved;
  }

  return {
    ok: true,
    context: {
      runId: resolved.digest.runId,
      specId: resolved.digest.specId,
      digestPath: resolved.digestPath,
      digest: resolved.digest,
      ledgerEvidence: loadRedactedLedgerEvidence(resolved.paths),
      localEvidenceFiles: listLocalEvidenceFiles(resolved.paths),
      remoteEvidence: redactStructuredObject(
        input.remoteEvidence !== undefined ? [...input.remoteEvidence] : [],
      ),
      inspectionChecklist: buildInspectionChecklist(resolved.digest),
    },
  };
}

function renderMarkdownBlocks(
  headerLines: readonly string[],
  blocks: readonly {
    readonly title: string;
    readonly items: readonly string[];
    readonly emptyText: string;
  }[],
): string {
  const parts: string[] = [headerLines.join("\n")];
  for (const block of blocks) {
    const rendered =
      block.items.length === 0
        ? `- ${block.emptyText}`
        : block.items.map((item) => `- ${item}`).join("\n");
    parts.push(`## ${block.title}\n\n${rendered}`);
  }
  return redactSensitiveText(parts.join("\n\n"));
}

export function formatRetroContextMarkdown(context: RetroContext): string {
  return renderMarkdownBlocks(
    [
      `# Linear Retro Inspection — ${context.specId} (${context.runId})`,
      "",
      `- Spec Title: ${context.digest.specTitle}`,
      `- Spec Status: \`${context.digest.specStatus}\``,
      `- Integrated Base SHA: \`${context.digest.integratedBaseSha}\``,
      `- Generated At: ${context.digest.generatedAt}`,
    ],
    [
      {
        title: "Inspection Checklist",
        items: context.inspectionChecklist.map(
          (item) =>
            `[${item.kind}] (${item.id}) ${item.summary} — Prompt: ${item.discussionPrompt}`,
        ),
        emptyText: "No inspection items recorded.",
      },
      {
        title: "Redacted Run Ledger Evidence",
        items: context.ledgerEvidence.map((round) => {
          const seats = round.seatVerdicts
            .map((seat) => `${seat.seatId}:${seat.verdict}`)
            .join(", ");
          return `${round.ticketId} round ${round.round} (\`${round.headSha.slice(0, 12)}\`, ${round.status}): ${seats}`;
        }),
        emptyText: "No local Run Ledger rounds found.",
      },
      {
        title: "Local Evidence Files",
        items: context.localEvidenceFiles,
        emptyText: "No local evidence artifacts found.",
      },
      {
        title: "Remote Evidence Summary",
        items: context.remoteEvidence.map((entry) => {
          const prTag =
            entry.prNumber !== undefined ? `PR #${entry.prNumber} ` : "";
          return `${prTag}${entry.ref}: ${entry.summary}`;
        }),
        emptyText: "No remote evidence entries provided.",
      },
    ],
  );
}

function findForbiddenKeys(
  raw: Record<string, unknown>,
  forbiddenKeys: readonly string[],
): string | undefined {
  return forbiddenKeys.find((key) => raw[key] !== undefined);
}

function checkUniqueIdField(
  rawValue: unknown,
  fieldPath: string,
  seen: ReadonlySet<string>,
  errors: RetroValidationError[],
): void {
  if (!isNonEmptyString(rawValue)) {
    errors.push({
      code: "invalid_field",
      field: fieldPath,
      message: `${fieldPath} must be a non-empty string`,
    });
    return;
  }
  if (seen.has(rawValue.trim())) {
    errors.push({
      code: "duplicate_id",
      field: fieldPath,
      message: `Duplicate identifier "${rawValue.trim()}"`,
    });
  }
}

function parseStringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      return undefined;
    }
    items.push(entry);
  }
  return items;
}

function parseNonEmptyCriteriaList(
  value: unknown,
): readonly string[] | undefined {
  const items = parseStringList(value);
  if (
    items === undefined ||
    items.length === 0 ||
    !items.every((item) => isNonEmptyString(item))
  ) {
    return undefined;
  }
  return items;
}

function parseCodeTicketProvenance(
  record: Record<string, unknown>,
  prefix: string,
  errors: RetroValidationError[],
): { readonly parentPrNumber?: number; readonly landedSha?: string } {
  const result: { parentPrNumber?: number; landedSha?: string } = {};
  const { parentPrNumber, landedSha } = record;
  if (isPositiveSafeInt(parentPrNumber)) {
    result.parentPrNumber = parentPrNumber;
  }
  if (isValidGitSha(landedSha)) {
    result.landedSha = landedSha;
  }
  if (result.parentPrNumber === undefined && result.landedSha === undefined) {
    errors.push({
      code: "missing_provenance",
      field: `${prefix}.provenance`,
      message:
        "Code Correction Ticket requires a valid parentPrNumber or landedSha reference",
    });
  }
  return result;
}

function parseOptionalLabels(
  raw: unknown,
  prefix: string,
  errors: RetroValidationError[],
): { readonly labels?: readonly string[] } {
  if (raw === undefined) {
    return {};
  }
  const items = parseStringList(raw);
  if (items === undefined) {
    errors.push({
      code: "invalid_field",
      field: `${prefix}.labels`,
      message: "labels must be an array of strings when provided",
    });
    return {};
  }
  return { labels: items };
}

interface CodeTicketCoreStrings {
  readonly title: string;
  readonly parentTicketId: string;
  readonly incidentSummary: string;
}

function parseCodeTicketCoreStrings(
  record: Record<string, unknown>,
  prefix: string,
  errors: RetroValidationError[],
): CodeTicketCoreStrings | undefined {
  const { title, parentTicketId, incidentSummary } = record;
  if (
    !isNonEmptyString(title) ||
    !isNonEmptyString(parentTicketId) ||
    !isNonEmptyString(incidentSummary)
  ) {
    errors.push({
      code: "invalid_field",
      field: prefix,
      message: "title, parentTicketId, and incidentSummary must be non-empty",
    });
    return undefined;
  }
  return { title, parentTicketId, incidentSummary };
}

function parseCodeTicketFields(
  record: Record<string, unknown>,
  prefix: string,
  errors: RetroValidationError[],
): CodeCorrectionTicketInput | undefined {
  const action = CODE_ACTION_MAP.get(record.action);
  if (action === undefined) {
    errors.push({
      code: "invalid_field",
      field: `${prefix}.action`,
      message: 'action must be "fix" or "rollback"',
    });
  }
  const coreStrings = parseCodeTicketCoreStrings(record, prefix, errors);
  const provenance = parseCodeTicketProvenance(record, prefix, errors);
  const acceptanceCriteria = parseNonEmptyCriteriaList(
    record.acceptanceCriteria,
  );
  if (acceptanceCriteria === undefined) {
    errors.push({
      code: "invalid_field",
      field: `${prefix}.acceptanceCriteria`,
      message: "acceptanceCriteria must contain at least one non-empty string",
    });
  }
  const labels = parseOptionalLabels(record.labels, prefix, errors);
  const { ticketKey } = record;
  if (
    !isNonEmptyString(ticketKey) ||
    action === undefined ||
    coreStrings === undefined ||
    acceptanceCriteria === undefined
  ) {
    return undefined;
  }
  return {
    ticketKey,
    action,
    ...coreStrings,
    ...provenance,
    acceptanceCriteria,
    ...labels,
  };
}

function validatePathDraft<T>(options: {
  readonly draft: unknown;
  readonly prefix: string;
  readonly idField: string;
  readonly forbiddenKeys: readonly string[];
  readonly forbiddenOutputKind: string;
  readonly mixedMessage: string;
  readonly seenIds: ReadonlySet<string>;
  readonly errors: RetroValidationError[];
  readonly parseFields: (
    record: Record<string, unknown>,
    prefix: string,
    errors: RetroValidationError[],
  ) => T | undefined;
}): T | undefined {
  const { draft } = options;
  if (!isPlainRecord(draft)) {
    options.errors.push({
      code: "invalid_field",
      field: options.prefix,
      message: `${options.prefix} must be a plain object`,
    });
    return undefined;
  }
  const mixedKey = findForbiddenKeys(draft, options.forbiddenKeys);
  if (
    mixedKey !== undefined ||
    draft.outputKind === options.forbiddenOutputKind
  ) {
    options.errors.push({
      code: "mixed_output_path_rejected",
      field: `${options.prefix}.${mixedKey !== undefined ? mixedKey : "outputKind"}`,
      message: options.mixedMessage,
    });
    return undefined;
  }
  const startErrors = options.errors.length;
  checkUniqueIdField(
    draft[options.idField],
    `${options.prefix}.${options.idField}`,
    options.seenIds,
    options.errors,
  );
  const parsed = options.parseFields(draft, options.prefix, options.errors);
  return options.errors.length === startErrors ? parsed : undefined;
}

function normalizeTicketLabels(extraLabels?: readonly string[]): readonly string[] {
  const labelSet = new Set<string>([TICKET_TYPE_LABEL, AGENT_READY_LABEL]);
  const extras = extraLabels !== undefined ? extraLabels : [];
  for (const label of extras) {
    const trimmed = label.trim();
    if (trimmed !== "" && trimmed.toLowerCase() !== SPEC_TYPE_LABEL) {
      labelSet.add(trimmed);
    }
  }
  return [...labelSet];
}

function buildCodeCorrectionTicket(
  runId: string,
  specId: string,
  draft: CodeCorrectionTicketInput,
): CodeCorrectionTicketDraft {
  const ticketKey = draft.ticketKey.trim();
  const title = redactSensitiveText(draft.title.trim());
  const incidentSummary = redactSensitiveText(draft.incidentSummary.trim());
  const criteria = draft.acceptanceCriteria.map((item) =>
    redactSensitiveText(item.trim()),
  );
  const provenanceLines = [
    `- Parent Spec: \`${specId}\``,
    `- Parent Run: \`${runId}\``,
    `- Parent Ticket: \`${draft.parentTicketId.trim()}\``,
    ...(draft.parentPrNumber !== undefined
      ? [`- Parent PR: PR #${draft.parentPrNumber}`]
      : []),
    ...(draft.landedSha !== undefined
      ? [`- Landed SHA: \`${draft.landedSha.trim()}\``]
      : []),
    `- Correction Action: \`${draft.action}\``,
  ];
  const body = redactSensitiveText(
    [
      formatTicketTypeMarker(specId, ticketKey),
      "",
      "## Incident Reference",
      "",
      ...provenanceLines,
      `- Summary: ${incidentSummary}`,
      "",
      "## Acceptance Criteria",
      "",
      ...criteria.map((criterion) => `- [ ] ${criterion}`),
    ].join("\n"),
  );
  return {
    outputKind: "code_correction_ticket",
    action: draft.action,
    ticketKey,
    title,
    body,
    labels: normalizeTicketLabels(draft.labels),
    parentRunId: runId,
    parentSpecId: specId,
    parentTicketId: draft.parentTicketId.trim(),
    ...(draft.parentPrNumber !== undefined
      ? { parentPrNumber: draft.parentPrNumber }
      : {}),
    ...(draft.landedSha !== undefined
      ? { landedSha: draft.landedSha.trim() }
      : {}),
    incidentSummary,
    acceptanceCriteria: criteria,
    queuedForNextRun: true,
  };
}

export function createCodeCorrectionTickets(input: {
  readonly runId: string;
  readonly specId: string;
  readonly drafts: readonly unknown[];
}): CreateCodeCorrectionTicketsResult {
  const errors: RetroValidationError[] = [];
  if (!isNonEmptyString(input.runId) || !isNonEmptyString(input.specId)) {
    errors.push({
      code: "invalid_field",
      field: "header",
      message: "runId and specId must be non-empty strings",
    });
  }
  const seenKeys = new Set<string>();
  const tickets: CodeCorrectionTicketDraft[] = [];
  for (let i = 0; i < input.drafts.length; i++) {
    const parsed = validatePathDraft({
      draft: input.drafts[i],
      prefix: `codeCorrectionInputs[${i}]`,
      idField: "ticketKey",
      forbiddenKeys: RATCHET_ONLY_KEYS,
      forbiddenOutputKind: "governance_ratchet",
      mixedMessage:
        "Code Correction Tickets must not embed Governance Ratchet fields; split into Path 2",
      seenIds: seenKeys,
      errors,
      parseFields: parseCodeTicketFields,
    });
    if (parsed !== undefined) {
      seenKeys.add(parsed.ticketKey.trim());
      tickets.push(
        buildCodeCorrectionTicket(input.runId.trim(), input.specId.trim(), parsed),
      );
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, tickets };
}

function isValidIsoTimestamp(value: string): boolean {
  return isNonEmptyString(value) && Number.isFinite(Date.parse(value));
}

function isSafeRepoRelativePath(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (isAbsolute(trimmed)) {
    return false;
  }
  const normalized = relative("/repo-root", resolve("/repo-root", trimmed));
  return (
    normalized !== "" &&
    normalized !== ".." &&
    !normalized.startsWith(`..${sep}`)
  );
}

interface MandatoryRatchetFields {
  readonly linkedIncident: string;
  readonly scope: string;
  readonly conflictReview: string;
  readonly rollbackCondition: string;
}

function parseMandatoryRatchetFields(
  record: Record<string, unknown>,
  errors: RetroValidationError[],
): MandatoryRatchetFields | undefined {
  for (const field of MANDATORY_RATCHET_FIELDS) {
    if (!isNonEmptyString(record[field])) {
      errors.push({
        code: "missing_mandatory_ratchet_field",
        field,
        message: `Governance Ratchet requires non-empty "${field}"`,
      });
    }
  }
  const { linkedIncident, scope, conflictReview, rollbackCondition } = record;
  if (
    !isNonEmptyString(linkedIncident) ||
    !isNonEmptyString(scope) ||
    !isNonEmptyString(conflictReview) ||
    !isNonEmptyString(rollbackCondition)
  ) {
    return undefined;
  }
  return { linkedIncident, scope, conflictReview, rollbackCondition };
}

function parseRatchetTitleAndRule(
  record: Record<string, unknown>,
  prefix: string,
  errors: RetroValidationError[],
): { readonly title: string; readonly ruleChange: string } | undefined {
  const { title, ruleChange } = record;
  if (!isNonEmptyString(title) || !isNonEmptyString(ruleChange)) {
    errors.push({
      code: "invalid_field",
      field: prefix,
      message: "title and ruleChange must be non-empty strings",
    });
    return undefined;
  }
  return { title, ruleChange };
}

function parseOptionalRatchetStrings(
  record: Record<string, unknown>,
  prefix: string,
  errors: RetroValidationError[],
): {
  readonly targetPath?: string;
  readonly supersedesAdr?: string;
  readonly adrSlug?: string;
} {
  const result: {
    targetPath?: string;
    supersedesAdr?: string;
    adrSlug?: string;
  } = {};
  const { targetPath, supersedesAdr, adrSlug } = record;
  if (targetPath !== undefined) {
    if (typeof targetPath !== "string" || !isSafeRepoRelativePath(targetPath)) {
      errors.push({
        code: "invalid_target_path",
        field: `${prefix}.targetPath`,
        message: `targetPath "${String(targetPath)}" must be a safe repo-relative path`,
      });
    } else {
      result.targetPath = targetPath;
    }
  }
  if (isNonEmptyString(supersedesAdr)) {
    result.supersedesAdr = supersedesAdr;
  }
  if (isNonEmptyString(adrSlug)) {
    result.adrSlug = adrSlug;
  }
  return result;
}

function parseRatchetFields(
  record: Record<string, unknown>,
  prefix: string,
  errors: RetroValidationError[],
): GovernanceRatchetInput | undefined {
  const target = RATCHET_TARGET_MAP.get(record.target);
  if (target === undefined) {
    errors.push({
      code: "invalid_target",
      field: `${prefix}.target`,
      message: `target must be one of: ${RATCHET_TARGETS.join(", ")}`,
    });
  }
  const text = parseRatchetTitleAndRule(record, prefix, errors);
  const mandatory = parseMandatoryRatchetFields(record, errors);
  const optionals = parseOptionalRatchetStrings(record, prefix, errors);
  const { ratchetId } = record;
  if (
    !isNonEmptyString(ratchetId) ||
    target === undefined ||
    text === undefined ||
    mandatory === undefined
  ) {
    return undefined;
  }
  return {
    ratchetId,
    target,
    ...text,
    ...mandatory,
    ...optionals,
  };
}

function buildGovernanceRatchet(
  draft: GovernanceRatchetInput,
  effectiveAfterIso: string,
): GovernanceRatchetDraft {
  const ratchetId = draft.ratchetId.trim();
  const title = redactSensitiveText(draft.title.trim());
  const ruleChange = redactSensitiveText(draft.ruleChange.trim());
  const linkedIncident = redactSensitiveText(draft.linkedIncident.trim());
  const scope = redactSensitiveText(draft.scope.trim());
  const conflictReview = redactSensitiveText(draft.conflictReview.trim());
  const rollbackCondition = redactSensitiveText(draft.rollbackCondition.trim());
  const targetPath =
    draft.targetPath !== undefined
      ? draft.targetPath.trim()
      : DEFAULT_RATCHET_PATHS[draft.target];
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        ratchetId,
        target: draft.target,
        targetPath,
        title,
        ruleChange,
        effectiveAfterIso,
      }),
      "utf8",
    )
    .digest("hex")
    .slice(0, 12);

  return {
    outputKind: "governance_ratchet",
    ratchetId,
    ratchetVersion: `${ratchetId}@${digest}`,
    effectiveAfterIso,
    target: draft.target,
    targetPath,
    title,
    ruleChange,
    linkedIncident,
    scope,
    conflictReview,
    rollbackCondition,
    ...(isNonEmptyString(draft.supersedesAdr)
      ? { supersedesAdr: draft.supersedesAdr.trim() }
      : {}),
    ...(isNonEmptyString(draft.adrSlug)
      ? { adrSlug: draft.adrSlug.trim() }
      : {}),
    appliesToInFlightRuns: false,
  };
}

export function draftGovernanceRatchets(input: {
  readonly effectiveAfterIso: string;
  readonly drafts: readonly unknown[];
}): DraftGovernanceRatchetsResult {
  const errors: RetroValidationError[] = [];
  if (!isValidIsoTimestamp(input.effectiveAfterIso)) {
    errors.push({
      code: "invalid_timestamp",
      field: "effectiveAfterIso",
      message: "effectiveAfterIso must be a valid ISO-8601 timestamp",
    });
  }
  const seenIds = new Set<string>();
  const ratchets: GovernanceRatchetDraft[] = [];
  for (let i = 0; i < input.drafts.length; i++) {
    const parsed = validatePathDraft({
      draft: input.drafts[i],
      prefix: `ratchetInputs[${i}]`,
      idField: "ratchetId",
      forbiddenKeys: CODE_ONLY_KEYS,
      forbiddenOutputKind: "code_correction_ticket",
      mixedMessage:
        "Governance Ratchets must not embed Code Correction Ticket fields; split into Path 1",
      seenIds,
      errors,
      parseFields: parseRatchetFields,
    });
    if (parsed !== undefined) {
      seenIds.add(parsed.ratchetId.trim());
      ratchets.push(
        buildGovernanceRatchet(parsed, input.effectiveAfterIso.trim()),
      );
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, ratchets };
}

export function createRetroOutputs(input: {
  readonly runId: string;
  readonly specId: string;
  readonly createdAt: string;
  readonly codeCorrectionInputs: readonly unknown[];
  readonly ratchetInputs: readonly unknown[];
}): CreateRetroOutputsResult {
  const codeResult = createCodeCorrectionTickets({
    runId: input.runId,
    specId: input.specId,
    drafts: input.codeCorrectionInputs,
  });
  const ratchetResult = draftGovernanceRatchets({
    effectiveAfterIso: input.createdAt,
    drafts: input.ratchetInputs,
  });

  if (!codeResult.ok || !ratchetResult.ok) {
    return {
      ok: false,
      errors: [
        ...(codeResult.ok ? [] : codeResult.errors),
        ...(ratchetResult.ok ? [] : ratchetResult.errors),
      ],
    };
  }

  const summaryMarkdown = renderMarkdownBlocks(
    [
      `# Linear Retro Outputs — ${input.specId.trim()} (${input.runId.trim()})`,
      "",
      `- Created At: ${input.createdAt.trim()}`,
      "- Strict Path Separation: enabled",
    ],
    [
      {
        title: "Path 1: Product Code Correction Tickets",
        items: codeResult.tickets.map(
          (t) =>
            `[${t.action}] \`${t.ticketKey}\`: ${t.title} (labels: ${t.labels.join(", ")})`,
        ),
        emptyText: "No product code correction Tickets queued.",
      },
      {
        title: "Path 2: Governance Ratchets (Future Runs Only)",
        items: ratchetResult.ratchets.map(
          (r) =>
            `[${r.target}] \`${r.ratchetId}\` (\`${r.ratchetVersion}\`, effective > ${r.effectiveAfterIso}): ${r.title} | Incident: ${r.linkedIncident} | Scope: ${r.scope} | Conflict Review: ${r.conflictReview} | Rollback: ${r.rollbackCondition}`,
        ),
        emptyText: "No governance Ratchets drafted.",
      },
    ],
  );

  return {
    ok: true,
    output: {
      runId: input.runId.trim(),
      specId: input.specId.trim(),
      createdAt: input.createdAt.trim(),
      strictPathSeparation: true,
      codeCorrectionTickets: codeResult.tickets,
      governanceRatchets: ratchetResult.ratchets,
      summaryMarkdown,
    },
  };
}

function slugifyTitle(title: string): string {
  const tokens = title.toLowerCase().match(/[a-z0-9]+/g);
  return tokens !== null ? tokens.join("-") : "ratchet-adr";
}

function ratchetMarker(ratchetId: string): string {
  return `<!-- linear-mode:ratchet-id=${ratchetId} -->`;
}

function nextAdrNumber(adrDir: string): string {
  if (!existsSync(adrDir)) {
    return "0001";
  }
  let maxNumber = 0;
  for (const name of readdirSync(adrDir)) {
    const match = ADR_FILE_PATTERN.exec(name);
    if (match !== null) {
      maxNumber = Math.max(maxNumber, Number(match[1]!));
    }
  }
  return String(maxNumber + 1).padStart(4, "0");
}

function findExistingAdrForRatchet(
  adrDir: string,
  ratchetId: string,
): string | undefined {
  if (!existsSync(adrDir)) {
    return undefined;
  }
  const marker = ratchetMarker(ratchetId);
  for (const name of readdirSync(adrDir).sort()) {
    if (name.endsWith(".md") && readFileSync(join(adrDir, name), "utf8").includes(marker)) {
      return name;
    }
  }
  return undefined;
}

function renderNewAdrMarkdown(
  ratchet: GovernanceRatchetDraft,
  supersededAdrFilename?: string,
): string {
  const frontmatterLines = [
    "---",
    "status: accepted",
    ...(supersededAdrFilename !== undefined
      ? [`supersedes: ${supersededAdrFilename}`]
      : []),
    `ratchet_id: ${ratchet.ratchetId}`,
    `ratchet_version: ${ratchet.ratchetVersion}`,
    `effective_after: ${ratchet.effectiveAfterIso}`,
    "---",
  ];
  return redactSensitiveText(
    [
      ...frontmatterLines,
      "",
      ratchetMarker(ratchet.ratchetId),
      "",
      `# ${ratchet.title}`,
      "",
      ratchet.ruleChange,
      "",
      "## Ratchet Governance Metadata",
      "",
      `- **Linked Incident**: ${ratchet.linkedIncident}`,
      `- **Scope**: ${ratchet.scope}`,
      `- **Conflict Review**: ${ratchet.conflictReview}`,
      `- **Rollback Condition**: ${ratchet.rollbackCondition}`,
      `- **Effective Scope**: Future runs only (\`frozenAt > ${ratchet.effectiveAfterIso}\`); never hot-modifies active in-flight runs.`,
      "",
    ].join("\n"),
  );
}

function supersedeAdrFrontmatter(
  content: string,
  newAdrFilename: string,
):
  | { readonly ok: true; readonly updated: string }
  | { readonly ok: false; readonly reason: string } {
  const match = FRONTMATTER_PATTERN.exec(content);
  if (match === null) {
    return {
      ok: false,
      reason: "Existing ADR does not contain YAML frontmatter with status: accepted",
    };
  }
  const updatedLines = match[1]!
    .split(/\r?\n/)
    .filter((line) => !/^superseded_by:/i.test(line.trim()));
  const statusIndex = updatedLines.findIndex((line) =>
    /^status:\s*accepted\s*$/i.test(line.trim()),
  );
  if (statusIndex === -1) {
    return {
      ok: false,
      reason: 'Existing ADR frontmatter does not have "status: accepted"',
    };
  }
  updatedLines.splice(
    statusIndex,
    1,
    "status: superseded",
    `superseded_by: ${newAdrFilename}`,
  );
  return {
    ok: true,
    updated: `---\n${updatedLines.join("\n")}\n---\n${match[2]!}`,
  };
}

function resolveSafePathInsideDir(
  baseDir: string,
  relativePath: string,
): string | undefined {
  return isSafeRepoRelativePath(relativePath)
    ? resolve(baseDir, relativePath.trim())
    : undefined;
}

interface LoadedOldAdr {
  readonly path: string;
  readonly filename: string;
  readonly content: string;
}

function loadTargetAdrToSupersede(
  adrDir: string,
  supersedesAdr: string,
):
  | { readonly ok: true; readonly oldAdr: LoadedOldAdr }
  | {
      readonly ok: false;
      readonly code: ApplyRatchetErrorCode;
      readonly message: string;
    } {
  const cleanRef = supersedesAdr.replace(/^docs\/adr\//, "");
  const oldAdrPath = resolveSafePathInsideDir(adrDir, cleanRef);
  if (oldAdrPath === undefined) {
    return {
      ok: false,
      code: "invalid_target_path",
      message: `Invalid supersedesAdr path "${supersedesAdr}"`,
    };
  }
  if (!existsSync(oldAdrPath)) {
    return {
      ok: false,
      code: "adr_not_found",
      message: `Target ADR to supersede was not found at "${oldAdrPath}"`,
    };
  }
  return {
    ok: true,
    oldAdr: {
      path: oldAdrPath,
      filename: basename(oldAdrPath),
      content: readFileSync(oldAdrPath, "utf8"),
    },
  };
}

function writeNewAdrWithOptionalSupersede(
  adrDir: string,
  ratchet: GovernanceRatchetDraft,
  oldAdr: LoadedOldAdr | undefined,
): ApplyRatchetResult {
  mkdirSync(adrDir, { recursive: true });
  const slug = slugifyTitle(
    ratchet.adrSlug !== undefined ? ratchet.adrSlug : ratchet.title,
  );
  const newAdrFilename = `${nextAdrNumber(adrDir)}-${slug}.md`;
  const newAdrPath = join(adrDir, newAdrFilename);

  if (oldAdr !== undefined) {
    const superseded = supersedeAdrFrontmatter(oldAdr.content, newAdrFilename);
    if (!superseded.ok) {
      return {
        ok: false,
        code: "adr_not_accepted",
        message: superseded.reason,
      };
    }
    writeFileSync(
      newAdrPath,
      renderNewAdrMarkdown(ratchet, oldAdr.filename),
      "utf8",
    );
    writeFileSync(oldAdr.path, superseded.updated, "utf8");
    return {
      ok: true,
      changed: true,
      target: "adr",
      ratchetId: ratchet.ratchetId,
      ratchetVersion: ratchet.ratchetVersion,
      createdPath: newAdrPath,
      updatedPath: oldAdr.path,
      newAdrFilename,
      supersededAdrFilename: oldAdr.filename,
    };
  }

  writeFileSync(newAdrPath, renderNewAdrMarkdown(ratchet), "utf8");
  return {
    ok: true,
    changed: true,
    target: "adr",
    ratchetId: ratchet.ratchetId,
    ratchetVersion: ratchet.ratchetVersion,
    createdPath: newAdrPath,
    newAdrFilename,
  };
}

function isAdrSupersededBy(content: string, newAdrFilename: string): boolean {
  const match = FRONTMATTER_PATTERN.exec(content);
  if (match === null) {
    return false;
  }
  const lines = match[1]!.split(/\r?\n/).map((line) => line.trim());
  return (
    lines.some((line) => /^status:\s*superseded$/i.test(line)) &&
    lines.includes(`superseded_by: ${newAdrFilename}`)
  );
}

function reconcileExistingAdrRatchet(
  adrDir: string,
  ratchet: GovernanceRatchetDraft,
  existingName: string,
): ApplyRatchetResult {
  const createdPath = join(adrDir, existingName);
  if (ratchet.supersedesAdr === undefined) {
    return {
      ok: true,
      changed: false,
      target: "adr",
      ratchetId: ratchet.ratchetId,
      ratchetVersion: ratchet.ratchetVersion,
      createdPath,
      newAdrFilename: existingName,
    };
  }
  const loadedOld = loadTargetAdrToSupersede(adrDir, ratchet.supersedesAdr);
  if (!loadedOld.ok) {
    return loadedOld;
  }
  const { oldAdr } = loadedOld;
  let changed = false;
  if (!isAdrSupersededBy(oldAdr.content, existingName)) {
    const superseded = supersedeAdrFrontmatter(oldAdr.content, existingName);
    if (!superseded.ok) {
      return {
        ok: false,
        code: "adr_not_accepted",
        message: superseded.reason,
      };
    }
    writeFileSync(oldAdr.path, superseded.updated, "utf8");
    changed = true;
  }
  return {
    ok: true,
    changed,
    target: "adr",
    ratchetId: ratchet.ratchetId,
    ratchetVersion: ratchet.ratchetVersion,
    createdPath,
    updatedPath: oldAdr.path,
    newAdrFilename: existingName,
    supersededAdrFilename: oldAdr.filename,
  };
}

function applyAdrRatchet(
  repoDir: string,
  ratchet: GovernanceRatchetDraft,
): ApplyRatchetResult {
  const adrDir = resolve(repoDir, "docs", "adr");
  const existingName = findExistingAdrForRatchet(adrDir, ratchet.ratchetId);
  if (existingName !== undefined) {
    return reconcileExistingAdrRatchet(adrDir, ratchet, existingName);
  }

  if (ratchet.supersedesAdr !== undefined) {
    const loadedOld = loadTargetAdrToSupersede(adrDir, ratchet.supersedesAdr);
    if (!loadedOld.ok) {
      return loadedOld;
    }
    return writeNewAdrWithOptionalSupersede(adrDir, ratchet, loadedOld.oldAdr);
  }
  return writeNewAdrWithOptionalSupersede(adrDir, ratchet, undefined);
}

function applyDocumentRatchet(
  repoDir: string,
  ratchet: GovernanceRatchetDraft,
): ApplyRatchetResult {
  const fullPath = resolveSafePathInsideDir(repoDir, ratchet.targetPath);
  if (fullPath === undefined) {
    return {
      ok: false,
      code: "invalid_target_path",
      message: `Ratchet targetPath "${ratchet.targetPath}" escapes repository root`,
    };
  }
  const marker = ratchetMarker(ratchet.ratchetId);
  const existing = existsSync(fullPath) ? readFileSync(fullPath, "utf8") : "";
  if (existing.includes(marker)) {
    return {
      ok: true,
      changed: false,
      target: ratchet.target,
      ratchetId: ratchet.ratchetId,
      ratchetVersion: ratchet.ratchetVersion,
      updatedPath: fullPath,
    };
  }
  const block = redactSensitiveText(
    [
      marker,
      `### Ratchet: ${ratchet.title} (\`${ratchet.ratchetVersion}\`)`,
      "",
      ratchet.ruleChange,
      "",
      `- **Linked Incident**: ${ratchet.linkedIncident}`,
      `- **Scope**: ${ratchet.scope}`,
      `- **Conflict Review**: ${ratchet.conflictReview}`,
      `- **Rollback Condition**: ${ratchet.rollbackCondition}`,
      `- **Effective After**: ${ratchet.effectiveAfterIso} (future runs only)`,
      "",
    ].join("\n"),
  );
  mkdirSync(dirname(fullPath), { recursive: true });
  const nextContent =
    existing.trim() === "" ? block : `${existing.trimEnd()}\n\n${block}`;
  writeFileSync(fullPath, nextContent, "utf8");
  return {
    ok: true,
    changed: true,
    target: ratchet.target,
    ratchetId: ratchet.ratchetId,
    ratchetVersion: ratchet.ratchetVersion,
    updatedPath: fullPath,
  };
}

export function applyRatchetToRepo(input: {
  readonly repoDir: string;
  readonly ratchet: GovernanceRatchetDraft;
}): ApplyRatchetResult {
  return input.ratchet.target === "adr"
    ? applyAdrRatchet(input.repoDir, input.ratchet)
    : applyDocumentRatchet(input.repoDir, input.ratchet);
}

export function isRatchetApplicableToRun(
  ratchet: Pick<
    GovernanceRatchetDraft,
    "ratchetId" | "ratchetVersion" | "effectiveAfterIso"
  >,
  snapshot: RatchetApplicabilitySnapshot,
): boolean {
  const effectiveMs = Date.parse(ratchet.effectiveAfterIso);
  const snapshotMs = Date.parse(snapshot.frozenAt);
  if (!Number.isFinite(effectiveMs) || !Number.isFinite(snapshotMs)) {
    return false;
  }
  if (snapshotMs <= effectiveMs) {
    return false;
  }
  if (snapshot.pinnedRatchetVersions !== undefined) {
    return snapshot.pinnedRatchetVersions.includes(ratchet.ratchetVersion);
  }
  return true;
}

export function filterApplicableRatchetsForRun(
  ratchets: readonly GovernanceRatchetDraft[],
  snapshot: RatchetApplicabilitySnapshot,
): readonly GovernanceRatchetDraft[] {
  return ratchets.filter((ratchet) => isRatchetApplicableToRun(ratchet, snapshot));
}
