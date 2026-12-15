import { readFileSync } from "node:fs";
import {
  isFiniteNonNegativeNumber,
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainRecord,
  isPositiveInteger,
} from "../domain/guards.ts";
import type { AutoMergeLockPolicyDecision } from "../domain/landing-policy.ts";
import {
  AUTO_MERGE_REQUIRED_CAPABILITIES,
  type AutoMergeRequiredCapability,
  CAPABILITY_KEYS,
  type CapabilityKey,
  type CapabilityMatrixDeclaration,
  type CircuitBreakerScope,
  NATIVE_HOST_KINDS,
  type NativeHostKind,
  REQUESTED_LANDING_MODES,
  type RequestedLandingMode,
  type RunTimingObservability,
  type TicketTimingObservability,
  TRANSPORT_MODES,
  type TransportCapabilityMatrix,
  type TransportMode,
} from "../domain/types.ts";
import {
  redactJsonValue,
  redactSensitiveText,
  redactStringList,
} from "../ledger/redaction.ts";
import {
  openRunControlPlane,
  type RunControlPlane,
} from "../state/checkpoint.ts";
import type { RunStatePaths } from "../state/paths.ts";
import type {
  NotificationPayload,
  NotificationPort,
} from "../transport/types.ts";

export interface RoutedCandidatePrSummary {
  readonly ticketId: string;
  readonly prNumber: number;
  readonly headSha: string;
}

export interface DegradedAuditSectionInput {
  readonly matrix: CapabilityMatrixDeclaration;
  readonly policy: Pick<
    AutoMergeLockPolicyDecision,
    | "effectiveLandingMode"
    | "autoMergeLockedOut"
    | "missingAutoMergePrerequisites"
    | "reason"
  >;
  readonly candidatePrsRoutedToHumanQueue?: readonly RoutedCandidatePrSummary[];
  readonly notes?: readonly string[];
}

export interface DegradedAuditSection {
  readonly degraded: boolean;
  readonly transportMode: TransportMode;
  readonly host: "herdr" | NativeHostKind;
  readonly effectiveLandingMode: RequestedLandingMode;
  readonly autoMergeRefused: boolean;
  readonly missingCapabilities: readonly CapabilityKey[];
  readonly missingAutoMergePrerequisites: readonly AutoMergeRequiredCapability[];
  readonly humanQueueRoutingReason: string;
  readonly candidatePrsRouted: readonly RoutedCandidatePrSummary[];
  readonly notes: readonly string[];
  readonly markdown: string;
}

export type SpecLifecycleStatus =
  | "open_awaiting_human"
  | "open_halted"
  | "closed_accepted";

export type HumanQueueCategory =
  | "run_halted"
  | "circuit_breaker"
  | "cli_capability_blocked"
  | "inherent_human"
  | "acceptance_pending";

export interface MergedPrSummary {
  readonly ticketId: string;
  readonly title: string;
  readonly prNumber: number;
  readonly landedSha: string;
  readonly reviewVerdict: "PASS" | "FAIL";
  readonly verificationVerdict: "PASS" | "FAIL";
}

export interface ClosedInvestigationSummary {
  readonly ticketId: string;
  readonly title: string;
  readonly verifiedArtifactIds: readonly string[];
  readonly summary: string;
}

export interface TicketVerdictSummary {
  readonly ticketId: string;
  readonly prNumber?: number;
  readonly status: string;
  readonly reviewSummary: string;
  readonly verificationSummary: string;
}

export interface AuditTradeoffEntry {
  readonly ticketId: string;
  readonly topic: string;
  readonly decision: string;
  readonly rationale: string;
}

export interface AuditRiskEntry {
  readonly ticketId?: string;
  readonly severity: "low" | "medium" | "high";
  readonly summary: string;
  readonly mitigation?: string;
}

export interface EvidenceInventoryEntry {
  readonly ticketId?: string;
  readonly evidenceRef: string;
  readonly status: "stale" | "inaccessible";
  readonly reason: string;
}

export interface CircuitBreakerSummary {
  readonly scope: CircuitBreakerScope;
  readonly code: string;
  readonly reason: string;
  readonly ticketId?: string;
  readonly cli?: string;
}

export interface HumanQueueItem {
  readonly itemId: string;
  readonly title: string;
  readonly category: HumanQueueCategory;
  readonly reason: string;
  readonly blockingImpact: number;
  readonly blockedTicketIds: readonly string[];
  readonly recoveryEntryPoint: string;
}

export interface SpecAcceptanceDigestSummary {
  readonly integratedBaseSha: string;
  readonly passed: boolean;
  readonly verifiedCriteriaCount: number;
  readonly verifiedAt: string;
}

export interface BuildAuditDigestInput {
  readonly runId: string;
  readonly specId: string;
  readonly specTitle: string;
  readonly generatedAt: string;
  readonly integratedBaseSha: string;
  readonly specStatus: SpecLifecycleStatus;
  readonly automatableFrontierExhausted: boolean;
  readonly mergedPrs: readonly MergedPrSummary[];
  readonly closedInvestigations?: readonly ClosedInvestigationSummary[];
  readonly verdictSummaries: readonly TicketVerdictSummary[];
  readonly tradeoffs: readonly AuditTradeoffEntry[];
  readonly residualRisks: readonly AuditRiskEntry[];
  readonly evidenceIssues: readonly EvidenceInventoryEntry[];
  readonly circuitBreakers: readonly CircuitBreakerSummary[];
  readonly humanQueue: readonly HumanQueueItem[];
  readonly specAcceptance?: SpecAcceptanceDigestSummary;
  readonly degradation?: DegradedAuditSection;
  readonly timingSummary?: RunTimingObservability;
}

export interface AuditDigest {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly specId: string;
  readonly specTitle: string;
  readonly generatedAt: string;
  readonly integratedBaseSha: string;
  readonly specStatus: SpecLifecycleStatus;
  readonly specClosed: boolean;
  readonly automatableFrontierExhausted: boolean;
  readonly mergedPrs: readonly MergedPrSummary[];
  readonly closedInvestigations: readonly ClosedInvestigationSummary[];
  readonly verdictSummaries: readonly TicketVerdictSummary[];
  readonly tradeoffs: readonly AuditTradeoffEntry[];
  readonly residualRisks: readonly AuditRiskEntry[];
  readonly evidenceIssues: readonly EvidenceInventoryEntry[];
  readonly circuitBreakers: readonly CircuitBreakerSummary[];
  readonly humanQueue: readonly HumanQueueItem[];
  readonly specAcceptance?: SpecAcceptanceDigestSummary;
  readonly degradation?: DegradedAuditSection;
  readonly timingSummary?: RunTimingObservability;
}

export interface DeliverAuditDigestOptions {
  readonly digest: AuditDigest;
  readonly notifier: NotificationPort;
}

export interface DeliverAuditDigestResult {
  readonly digest: AuditDigest;
  readonly markdown: string;
  readonly notification: NotificationPayload;
  readonly notified: boolean;
  readonly notificationError?: string;
}

export type AuditDigestParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string };

function buildEnumMap<T extends string>(
  values: readonly T[],
): ReadonlyMap<string, T> {
  return new Map<string, T>(
    values.map((value): readonly [string, T] => [value, value]),
  );
}

const SPEC_STATUS_MAP: ReadonlyMap<string, SpecLifecycleStatus> =
  buildEnumMap<SpecLifecycleStatus>([
    "open_awaiting_human",
    "open_halted",
    "closed_accepted",
  ]);

const VERDICT_MAP: ReadonlyMap<string, "PASS" | "FAIL"> = buildEnumMap<
  "PASS" | "FAIL"
>(["PASS", "FAIL"]);

const RISK_SEVERITY_MAP: ReadonlyMap<string, "low" | "medium" | "high"> =
  buildEnumMap<"low" | "medium" | "high">(["low", "medium", "high"]);

const EVIDENCE_STATUS_MAP: ReadonlyMap<string, "stale" | "inaccessible"> =
  buildEnumMap<"stale" | "inaccessible">(["stale", "inaccessible"]);

const BREAKER_SCOPE_MAP: ReadonlyMap<string, CircuitBreakerScope> =
  buildEnumMap<CircuitBreakerScope>(["ticket", "cli_capability", "run"]);

const HUMAN_QUEUE_CATEGORY_MAP: ReadonlyMap<string, HumanQueueCategory> =
  buildEnumMap<HumanQueueCategory>([
    "run_halted",
    "circuit_breaker",
    "cli_capability_blocked",
    "inherent_human",
    "acceptance_pending",
  ]);

const TRANSPORT_MODE_MAP: ReadonlyMap<string, TransportMode> =
  buildEnumMap<TransportMode>(TRANSPORT_MODES);

const DEGRADATION_HOST_MAP: ReadonlyMap<string, "herdr" | NativeHostKind> =
  buildEnumMap<"herdr" | NativeHostKind>(["herdr", ...NATIVE_HOST_KINDS]);

const LANDING_MODE_MAP: ReadonlyMap<string, RequestedLandingMode> =
  buildEnumMap<RequestedLandingMode>(REQUESTED_LANDING_MODES);

const CAPABILITY_KEY_MAP: ReadonlyMap<string, CapabilityKey> =
  buildEnumMap<CapabilityKey>(CAPABILITY_KEYS);

const AUTO_MERGE_PREREQ_MAP: ReadonlyMap<string, AutoMergeRequiredCapability> =
  buildEnumMap<AutoMergeRequiredCapability>(AUTO_MERGE_REQUIRED_CAPABILITIES);

interface DigestParseState {
  error: string | undefined;
}

function recordDigestError(state: DigestParseState, message: string): undefined {
  if (state.error === undefined) {
    state.error = message;
  }
  return undefined;
}

function readText(
  state: DigestParseState,
  rec: Record<string, unknown>,
  key: string,
  path: string,
): string {
  const value = rec[key];
  if (isNonEmptyString(value)) {
    return value;
  }
  recordDigestError(state, `${path}.${key} must be a non-empty string`);
  return "";
}

function readOptionalField<T>(
  state: DigestParseState,
  rec: Record<string, unknown>,
  key: string,
  path: string,
  guard: (value: unknown) => value is T,
  expected: string,
): T | undefined {
  const value = rec[key];
  if (value === undefined) {
    return undefined;
  }
  return guard(value)
    ? value
    : recordDigestError(
        state,
        `${path}.${key} must be ${expected} when provided`,
      );
}

function readBool(
  state: DigestParseState,
  rec: Record<string, unknown>,
  key: string,
  path: string,
): boolean {
  const value = rec[key];
  if (typeof value === "boolean") {
    return value;
  }
  recordDigestError(state, `${path}.${key} must be a boolean`);
  return false;
}

function readPositiveInt(
  state: DigestParseState,
  rec: Record<string, unknown>,
  key: string,
  path: string,
): number {
  const value = rec[key];
  if (isPositiveInteger(value)) {
    return value;
  }
  recordDigestError(state, `${path}.${key} must be a positive integer`);
  return 0;
}

function readNonNegativeInt(
  state: DigestParseState,
  rec: Record<string, unknown>,
  key: string,
  path: string,
): number {
  const value = rec[key];
  if (isNonNegativeInteger(value)) {
    return value;
  }
  recordDigestError(state, `${path}.${key} must be a non-negative integer`);
  return 0;
}

function readEnumField<T>(
  state: DigestParseState,
  rec: Record<string, unknown>,
  key: string,
  map: ReadonlyMap<string, T>,
  path: string,
  fallback: T,
): T {
  const value = rec[key];
  const mapped = typeof value === "string" ? map.get(value) : undefined;
  if (mapped !== undefined) {
    return mapped;
  }
  recordDigestError(state, `Invalid ${path}.${key}: "${String(value)}"`);
  return fallback;
}

function collectArrayItems<T>(
  state: DigestParseState,
  rec: Record<string, unknown>,
  key: string,
  path: string,
  parseItem: (item: unknown, itemPath: string) => T | undefined,
): readonly T[] {
  const raw = rec[key];
  if (!Array.isArray(raw)) {
    recordDigestError(state, `${path}.${key} must be an array`);
    return [];
  }
  const items: T[] = [];
  for (let idx = 0; idx < raw.length; idx++) {
    const parsed = parseItem(raw[idx], `${path}.${key}[${idx}]`);
    if (parsed === undefined) {
      return [];
    }
    items.push(parsed);
  }
  return items;
}

function readStringList(
  state: DigestParseState,
  rec: Record<string, unknown>,
  key: string,
  path: string,
): readonly string[] {
  return collectArrayItems(state, rec, key, path, (item, itemPath) =>
    isNonEmptyString(item)
      ? item
      : recordDigestError(state, `${itemPath} must be a non-empty string`),
  );
}

function readEnumList<T>(
  state: DigestParseState,
  rec: Record<string, unknown>,
  key: string,
  map: ReadonlyMap<string, T>,
  path: string,
): readonly T[] {
  return collectArrayItems(state, rec, key, path, (item, itemPath) => {
    const mapped = typeof item === "string" ? map.get(item) : undefined;
    return mapped !== undefined
      ? mapped
      : recordDigestError(state, `Invalid ${itemPath}: "${String(item)}"`);
  });
}

function readRecordList<T>(
  state: DigestParseState,
  rec: Record<string, unknown>,
  key: string,
  path: string,
  parseRecord: (
    parseState: DigestParseState,
    entry: Record<string, unknown>,
    itemPath: string,
  ) => T,
): readonly T[] {
  return collectArrayItems(state, rec, key, path, (item, itemPath) =>
    isPlainRecord(item)
      ? parseRecord(state, item, itemPath)
      : recordDigestError(state, `${itemPath} must be a plain object`),
  );
}

function readMergedPr(
  state: DigestParseState,
  rec: Record<string, unknown>,
  path: string,
): MergedPrSummary {
  return {
    ticketId: readText(state, rec, "ticketId", path),
    title: readText(state, rec, "title", path),
    prNumber: readPositiveInt(state, rec, "prNumber", path),
    landedSha: readText(state, rec, "landedSha", path),
    reviewVerdict: readEnumField(state, rec, "reviewVerdict", VERDICT_MAP, path, "PASS"),
    verificationVerdict: readEnumField(
      state,
      rec,
      "verificationVerdict",
      VERDICT_MAP,
      path,
      "PASS",
    ),
  };
}

function readClosedInvestigation(
  state: DigestParseState,
  rec: Record<string, unknown>,
  path: string,
): ClosedInvestigationSummary {
  return {
    ticketId: readText(state, rec, "ticketId", path),
    title: readText(state, rec, "title", path),
    verifiedArtifactIds: readStringList(state, rec, "verifiedArtifactIds", path),
    summary: readText(state, rec, "summary", path),
  };
}

function readVerdictSummary(
  state: DigestParseState,
  rec: Record<string, unknown>,
  path: string,
): TicketVerdictSummary {
  const prNumber = readOptionalField(
    state,
    rec,
    "prNumber",
    path,
    isPositiveInteger,
    "a positive integer",
  );
  return {
    ticketId: readText(state, rec, "ticketId", path),
    ...(prNumber !== undefined ? { prNumber } : {}),
    status: readText(state, rec, "status", path),
    reviewSummary: readText(state, rec, "reviewSummary", path),
    verificationSummary: readText(state, rec, "verificationSummary", path),
  };
}

function readTradeoff(
  state: DigestParseState,
  rec: Record<string, unknown>,
  path: string,
): AuditTradeoffEntry {
  return {
    ticketId: readText(state, rec, "ticketId", path),
    topic: readText(state, rec, "topic", path),
    decision: readText(state, rec, "decision", path),
    rationale: readText(state, rec, "rationale", path),
  };
}

function readOptionalStringFields<K extends string>(
  state: DigestParseState,
  rec: Record<string, unknown>,
  keys: readonly K[],
  path: string,
): Partial<Record<K, string>> {
  const result: Partial<Record<K, string>> = {};
  keys.forEach((key) => {
    const value = readOptionalField(
      state,
      rec,
      key,
      path,
      isNonEmptyString,
      "a non-empty string",
    );
    if (value !== undefined) {
      result[key] = value;
    }
  });
  return result;
}

function readHumanQueueItem(
  state: DigestParseState,
  rec: Record<string, unknown>,
  path: string,
): HumanQueueItem {
  return {
    itemId: readText(state, rec, "itemId", path),
    title: readText(state, rec, "title", path),
    category: readEnumField(
      state,
      rec,
      "category",
      HUMAN_QUEUE_CATEGORY_MAP,
      path,
      "run_halted",
    ),
    reason: readText(state, rec, "reason", path),
    blockingImpact: readNonNegativeInt(state, rec, "blockingImpact", path),
    blockedTicketIds: readStringList(state, rec, "blockedTicketIds", path),
    recoveryEntryPoint: readText(state, rec, "recoveryEntryPoint", path),
  };
}

function readOptionalSpecAcceptance(
  state: DigestParseState,
  raw: unknown,
  path: string,
): SpecAcceptanceDigestSummary | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainRecord(raw)) {
    return recordDigestError(state, `${path} must be a plain object`);
  }
  return {
    integratedBaseSha: readText(state, raw, "integratedBaseSha", path),
    passed: readBool(state, raw, "passed", path),
    verifiedCriteriaCount: readNonNegativeInt(
      state,
      raw,
      "verifiedCriteriaCount",
      path,
    ),
    verifiedAt: readText(state, raw, "verifiedAt", path),
  };
}

function readRoutedCandidatePr(
  state: DigestParseState,
  rec: Record<string, unknown>,
  path: string,
): RoutedCandidatePrSummary {
  return {
    ticketId: readText(state, rec, "ticketId", path),
    prNumber: readPositiveInt(state, rec, "prNumber", path),
    headSha: readText(state, rec, "headSha", path),
  };
}

function readOptionalDegradation(
  state: DigestParseState,
  raw: unknown,
  path: string,
): DegradedAuditSection | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainRecord(raw)) {
    return recordDigestError(state, `${path} must be a plain object`);
  }
  return {
    degraded: readBool(state, raw, "degraded", path),
    transportMode: readEnumField(
      state,
      raw,
      "transportMode",
      TRANSPORT_MODE_MAP,
      path,
      "herdr-patmat",
    ),
    host: readEnumField(state, raw, "host", DEGRADATION_HOST_MAP, path, "herdr"),
    effectiveLandingMode: readEnumField(
      state,
      raw,
      "effectiveLandingMode",
      LANDING_MODE_MAP,
      path,
      "full_auto",
    ),
    autoMergeRefused: readBool(state, raw, "autoMergeRefused", path),
    missingCapabilities: readEnumList(
      state,
      raw,
      "missingCapabilities",
      CAPABILITY_KEY_MAP,
      path,
    ),
    missingAutoMergePrerequisites: readEnumList(
      state,
      raw,
      "missingAutoMergePrerequisites",
      AUTO_MERGE_PREREQ_MAP,
      path,
    ),
    humanQueueRoutingReason: readText(state, raw, "humanQueueRoutingReason", path),
    candidatePrsRouted: readRecordList(
      state,
      raw,
      "candidatePrsRouted",
      path,
      readRoutedCandidatePr,
    ),
    notes: readStringList(state, raw, "notes", path),
    markdown: readText(state, raw, "markdown", path),
  };
}

function readNonNegativeNumber(
  state: DigestParseState,
  rec: Record<string, unknown>,
  key: string,
  path: string,
): number {
  const value = rec[key];
  if (isFiniteNonNegativeNumber(value)) {
    return value;
  }
  recordDigestError(state, `${path}.${key} must be a non-negative number`);
  return 0;
}

function readTicketTimingObservability(
  state: DigestParseState,
  rec: Record<string, unknown>,
  path: string,
): TicketTimingObservability {
  const firstVerify = readOptionalField(
    state,
    rec,
    "firstVerificationElapsedMs",
    path,
    isFiniteNonNegativeNumber,
    "a non-negative number",
  );
  return {
    ticketId: readText(state, rec, "ticketId", path),
    activeExecutionMs: readNonNegativeNumber(state, rec, "activeExecutionMs", path),
    pausedDurationMs: readNonNegativeNumber(state, rec, "pausedDurationMs", path),
    queuedDurationMs: readNonNegativeNumber(state, rec, "queuedDurationMs", path),
    absoluteWallClockMs: readNonNegativeNumber(
      state,
      rec,
      "absoluteWallClockMs",
      path,
    ),
    ...(firstVerify !== undefined
      ? { firstVerificationElapsedMs: firstVerify }
      : {}),
  };
}

function readOptionalColdBuildFields(
  state: DigestParseState,
  raw: Record<string, unknown>,
  path: string,
): {
  readonly firstVerificationElapsedMs?: number;
  readonly maxFirstVerificationElapsedMs?: number;
  readonly coldBuildTicketId?: string;
} {
  const firstVerify = readOptionalField(
    state,
    raw,
    "firstVerificationElapsedMs",
    path,
    isFiniteNonNegativeNumber,
    "a non-negative number",
  );
  const maxFirstVerify = readOptionalField(
    state,
    raw,
    "maxFirstVerificationElapsedMs",
    path,
    isFiniteNonNegativeNumber,
    "a non-negative number",
  );
  const coldBuildTicketId = readOptionalField(
    state,
    raw,
    "coldBuildTicketId",
    path,
    isNonEmptyString,
    "a non-empty string",
  );
  return {
    ...(firstVerify !== undefined
      ? { firstVerificationElapsedMs: firstVerify }
      : {}),
    ...(maxFirstVerify !== undefined
      ? { maxFirstVerificationElapsedMs: maxFirstVerify }
      : {}),
    ...(coldBuildTicketId !== undefined ? { coldBuildTicketId } : {}),
  };
}

function readOptionalTimingSummary(
  state: DigestParseState,
  raw: unknown,
  path: string,
): RunTimingObservability | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainRecord(raw)) {
    return recordDigestError(state, `${path} must be a plain object`);
  }
  return {
    activeExecutionMs: readNonNegativeNumber(state, raw, "activeExecutionMs", path),
    pausedDurationMs: readNonNegativeNumber(state, raw, "pausedDurationMs", path),
    queuedDurationMs: readNonNegativeNumber(state, raw, "queuedDurationMs", path),
    absoluteWallClockMs: readNonNegativeNumber(
      state,
      raw,
      "absoluteWallClockMs",
      path,
    ),
    ...readOptionalColdBuildFields(state, raw, path),
    tickets: readRecordList(
      state,
      raw,
      "tickets",
      path,
      readTicketTimingObservability,
    ),
  };
}

function readSharedDigestFields(
  state: DigestParseState,
  rec: Record<string, unknown>,
  path: string,
): Omit<BuildAuditDigestInput, "closedInvestigations"> {
  const specAcceptance = readOptionalSpecAcceptance(
    state,
    rec.specAcceptance,
    `${path}.specAcceptance`,
  );
  const degradation = readOptionalDegradation(
    state,
    rec.degradation,
    `${path}.degradation`,
  );
  const timingSummary = readOptionalTimingSummary(
    state,
    rec.timingSummary,
    `${path}.timingSummary`,
  );
  return {
    runId: readText(state, rec, "runId", path),
    specId: readText(state, rec, "specId", path),
    specTitle: readText(state, rec, "specTitle", path),
    generatedAt: readText(state, rec, "generatedAt", path),
    integratedBaseSha: readText(state, rec, "integratedBaseSha", path),
    specStatus: readEnumField(
      state,
      rec,
      "specStatus",
      SPEC_STATUS_MAP,
      path,
      "open_awaiting_human",
    ),
    automatableFrontierExhausted: readBool(
      state,
      rec,
      "automatableFrontierExhausted",
      path,
    ),
    mergedPrs: readRecordList(state, rec, "mergedPrs", path, readMergedPr),
    verdictSummaries: readRecordList(
      state,
      rec,
      "verdictSummaries",
      path,
      readVerdictSummary,
    ),
    tradeoffs: readRecordList(state, rec, "tradeoffs", path, readTradeoff),
    residualRisks: readRecordList<AuditRiskEntry>(
      state,
      rec,
      "residualRisks",
      path,
      (parseState, entry, itemPath) => ({
        ...readOptionalStringFields(
          parseState,
          entry,
          ["ticketId", "mitigation"],
          itemPath,
        ),
        severity: readEnumField(
          parseState,
          entry,
          "severity",
          RISK_SEVERITY_MAP,
          itemPath,
          "low",
        ),
        summary: readText(parseState, entry, "summary", itemPath),
      }),
    ),
    evidenceIssues: readRecordList<EvidenceInventoryEntry>(
      state,
      rec,
      "evidenceIssues",
      path,
      (parseState, entry, itemPath) => ({
        ...readOptionalStringFields(parseState, entry, ["ticketId"], itemPath),
        evidenceRef: readText(parseState, entry, "evidenceRef", itemPath),
        status: readEnumField(
          parseState,
          entry,
          "status",
          EVIDENCE_STATUS_MAP,
          itemPath,
          "stale",
        ),
        reason: readText(parseState, entry, "reason", itemPath),
      }),
    ),
    circuitBreakers: readRecordList<CircuitBreakerSummary>(
      state,
      rec,
      "circuitBreakers",
      path,
      (parseState, entry, itemPath) => ({
        scope: readEnumField(
          parseState,
          entry,
          "scope",
          BREAKER_SCOPE_MAP,
          itemPath,
          "run",
        ),
        code: readText(parseState, entry, "code", itemPath),
        reason: readText(parseState, entry, "reason", itemPath),
        ...readOptionalStringFields(
          parseState,
          entry,
          ["ticketId", "cli"],
          itemPath,
        ),
      }),
    ),
    humanQueue: readRecordList(state, rec, "humanQueue", path, readHumanQueueItem),
    ...(specAcceptance !== undefined ? { specAcceptance } : {}),
    ...(degradation !== undefined ? { degradation } : {}),
    ...(timingSummary !== undefined ? { timingSummary } : {}),
  };
}

export function parseBuildAuditDigestInput(
  raw: unknown,
): AuditDigestParseResult<BuildAuditDigestInput> {
  if (!isPlainRecord(raw)) {
    return { ok: false, message: "auditDigestInput must be a plain object" };
  }
  const state: DigestParseState = { error: undefined };
  const shared = readSharedDigestFields(state, raw, "auditDigestInput");
  const closedInvestigations =
    raw.closedInvestigations !== undefined
      ? readRecordList(
          state,
          raw,
          "closedInvestigations",
          "auditDigestInput",
          readClosedInvestigation,
        )
      : undefined;
  if (state.error !== undefined) {
    return { ok: false, message: state.error };
  }
  return {
    ok: true,
    value: {
      ...shared,
      ...(closedInvestigations !== undefined ? { closedInvestigations } : {}),
    },
  };
}

export function parseAuditDigest(
  raw: unknown,
): AuditDigestParseResult<AuditDigest> {
  if (!isPlainRecord(raw)) {
    return { ok: false, message: "auditDigest must be a plain object" };
  }
  if (raw.schemaVersion !== 1) {
    return { ok: false, message: "auditDigest.schemaVersion must be 1" };
  }
  const state: DigestParseState = { error: undefined };
  const specClosed = readBool(state, raw, "specClosed", "auditDigest");
  const shared = readSharedDigestFields(state, raw, "auditDigest");
  const closedInvestigations = readRecordList(
    state,
    raw,
    "closedInvestigations",
    "auditDigest",
    readClosedInvestigation,
  );
  if (state.error !== undefined) {
    return { ok: false, message: state.error };
  }
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      specClosed,
      ...shared,
      closedInvestigations,
    },
  };
}

const CATEGORY_PRIORITY: Readonly<Record<HumanQueueCategory, number>> = {
  run_halted: 0,
  circuit_breaker: 1,
  cli_capability_blocked: 2,
  inherent_human: 3,
  acceptance_pending: 4,
};

function sortHumanQueueByImpact(
  items: readonly HumanQueueItem[],
): readonly HumanQueueItem[] {
  return [...items].sort((a, b) => {
    if (b.blockingImpact !== a.blockingImpact) {
      return b.blockingImpact - a.blockingImpact;
    }
    const priorityDelta =
      CATEGORY_PRIORITY[a.category] - CATEGORY_PRIORITY[b.category];
    if (priorityDelta !== 0) {
      return priorityDelta;
    }
    return a.itemId.localeCompare(b.itemId);
  });
}

function formatListOrNone(items: readonly string[]): string {
  return items.length > 0 ? items.join(", ") : "none";
}

function formatOptionalAuditSubsection(
  heading: string,
  items: readonly string[],
): readonly string[] {
  if (items.length === 0) {
    return [];
  }
  return ["", `### ${heading}`, "", ...items.map((item) => `- ${item}`)];
}

function renderDegradedAuditMarkdown(
  section: Omit<DegradedAuditSection, "markdown">,
  capabilities: TransportCapabilityMatrix,
): string {
  const routedLines = section.candidatePrsRouted.map(
    (pr) => `${pr.ticketId}: PR #${pr.prNumber} (\`${pr.headSha}\`) -> Human Queue`,
  );

  const lines: string[] = [
    "## Transport Mode & Degradation Summary",
    "",
    `- Transport Mode: \`${section.transportMode}\` (host: \`${section.host}\`)`,
    `- Degraded Mode: ${section.degraded ? "yes" : "no"}`,
    `- Effective Landing Mode: \`${section.effectiveLandingMode}\` (auto-merge refused: ${section.autoMergeRefused ? "yes" : "no"})`,
    `- Missing Capabilities: ${formatListOrNone(section.missingCapabilities)}`,
    `- Missing Auto-Merge Prerequisites: ${formatListOrNone(section.missingAutoMergePrerequisites)}`,
    `- Human Queue Routing Reason: ${section.humanQueueRoutingReason}`,
    "",
    "### Capability Matrix",
    "",
    ...CAPABILITY_KEYS.map(
      (key) => `- \`${key}\`: ${capabilities[key] ? "supported" : "MISSING"}`,
    ),
    ...formatOptionalAuditSubsection(
      "Candidate PRs Routed to Human Queue",
      routedLines,
    ),
    ...formatOptionalAuditSubsection("Degradation Notes", section.notes),
  ];

  return redactSensitiveText(lines.join("\n"));
}

export function buildDegradedAuditSection(
  input: DegradedAuditSectionInput,
): DegradedAuditSection {
  const candidatePrsRouted =
    input.candidatePrsRoutedToHumanQueue !== undefined
      ? input.candidatePrsRoutedToHumanQueue.map((pr) => redactJsonValue(pr))
      : [];
  const notes =
    input.notes !== undefined ? redactStringList(input.notes) : [];
  const base: Omit<DegradedAuditSection, "markdown"> = {
    degraded: input.matrix.degraded,
    transportMode: input.matrix.transportMode,
    host: input.matrix.host,
    effectiveLandingMode: input.policy.effectiveLandingMode,
    autoMergeRefused: input.policy.autoMergeLockedOut,
    missingCapabilities: [...input.matrix.missingCapabilities],
    missingAutoMergePrerequisites: [...input.policy.missingAutoMergePrerequisites],
    humanQueueRoutingReason: redactSensitiveText(input.policy.reason),
    candidatePrsRouted,
    notes,
  };

  return {
    ...base,
    markdown: renderDegradedAuditMarkdown(base, input.matrix.capabilities),
  };
}

export function buildAuditDigest(input: BuildAuditDigestInput): AuditDigest {
  const { closedInvestigations = [] } = input;
  const sortedQueue = sortHumanQueueByImpact(input.humanQueue);
  const rawDigest: AuditDigest = {
    schemaVersion: 1,
    runId: input.runId,
    specId: input.specId,
    specTitle: input.specTitle,
    generatedAt: input.generatedAt,
    integratedBaseSha: input.integratedBaseSha,
    specStatus: input.specStatus,
    specClosed: input.specStatus === "closed_accepted",
    automatableFrontierExhausted: input.automatableFrontierExhausted,
    mergedPrs: [...input.mergedPrs],
    closedInvestigations: [...closedInvestigations],
    verdictSummaries: [...input.verdictSummaries],
    tradeoffs: [...input.tradeoffs],
    residualRisks: [...input.residualRisks],
    evidenceIssues: [...input.evidenceIssues],
    circuitBreakers: [...input.circuitBreakers],
    humanQueue: sortedQueue,
    ...(input.specAcceptance !== undefined
      ? { specAcceptance: input.specAcceptance }
      : {}),
    ...(input.degradation !== undefined
      ? { degradation: input.degradation }
      : {}),
    ...(input.timingSummary !== undefined
      ? { timingSummary: input.timingSummary }
      : {}),
  };
  return redactJsonValue(rawDigest);
}

export function getAuditDigestPath(paths: RunStatePaths): string {
  return paths.auditDigestFile;
}

export function saveAuditDigest(
  paths: RunStatePaths,
  digest: AuditDigest,
): string {
  return openRunControlPlane({
    runId: paths.runId,
    stateRoot: paths.stateRoot,
  }).lifecycle.writeAuditDigestOffline(redactJsonValue(digest));
}

export function saveAuditDigestWithLease(
  controlPlane: RunControlPlane,
  expectedEpoch: number,
  holderId: string,
  digest: AuditDigest,
): string | undefined {
  const written = controlPlane
    .lease(expectedEpoch, holderId)
    .writeArtifact("audit_digest", redactJsonValue(digest));
  return written.active ? written.filePath : undefined;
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
  const validated = parseAuditDigest(parsed.value);
  if (!validated.ok) {
    return {
      ok: false,
      code: "invalid_digest",
      message: `Audit Digest file at "${filePath}" does not match schemaVersion 1: ${validated.message}`,
    };
  }
  return { ok: true, digest: redactJsonValue(validated.value) };
}

function formatBulletSection(
  heading: string,
  lines: readonly string[],
  emptyLine: string,
): string {
  const body =
    lines.length > 0
      ? lines.map((line) => `- ${line}`).join("\n")
      : `- ${emptyLine}`;
  return `## ${heading}\n\n${body}`;
}

function formatClosedInvestigationLine(
  investigation: ClosedInvestigationSummary,
): string {
  const artifacts =
    investigation.verifiedArtifactIds.length > 0
      ? investigation.verifiedArtifactIds.join(", ")
      : "none";
  return `${investigation.ticketId}: ${investigation.title} [Artifacts: ${artifacts}] — ${investigation.summary}`;
}

function formatHumanQueueLine(item: HumanQueueItem): string {
  const blockedSuffix =
    item.blockedTicketIds.length > 0
      ? `Blocks ${item.blockingImpact} ticket(s): ${item.blockedTicketIds.join(", ")}`
      : `Blocks ${item.blockingImpact} ticket(s)`;
  return `[${item.category}] ${item.itemId} (${item.title}) — ${blockedSuffix} | Reason: ${item.reason} | Recovery: ${item.recoveryEntryPoint}`;
}

function formatRiskLine(risk: AuditRiskEntry): string {
  const scope = risk.ticketId !== undefined ? ` (${risk.ticketId})` : "";
  const mitigation =
    risk.mitigation !== undefined ? ` | Mitigation: ${risk.mitigation}` : "";
  return `[${risk.severity}]${scope} ${risk.summary}${mitigation}`;
}

function formatBreakerLine(breaker: CircuitBreakerSummary): string {
  const target =
    breaker.ticketId !== undefined
      ? ` ticket=${breaker.ticketId}`
      : breaker.cli !== undefined
        ? ` cli=${breaker.cli}`
        : "";
  return `[${breaker.scope}]${target} ${breaker.code}: ${breaker.reason}`;
}

function formatTimingSummarySection(timing: RunTimingObservability): string {
  const lines = [
    `Run active execution: ${timing.activeExecutionMs}ms | Paused: ${timing.pausedDurationMs}ms | Queued: ${timing.queuedDurationMs}ms | Absolute wall-clock: ${timing.absoluteWallClockMs}ms`,
  ];
  if (timing.firstVerificationElapsedMs !== undefined) {
    const maxNote =
      timing.maxFirstVerificationElapsedMs !== undefined &&
      timing.coldBuildTicketId !== undefined
        ? ` | Slowest first verification: ${timing.maxFirstVerificationElapsedMs}ms (${timing.coldBuildTicketId})`
        : "";
    lines.push(
      `Cold-build / first verification elapsed: ${timing.firstVerificationElapsedMs}ms${maxNote}`,
    );
  }
  for (const ticket of timing.tickets) {
    const verifySuffix =
      ticket.firstVerificationElapsedMs !== undefined
        ? ` | firstVerify=${ticket.firstVerificationElapsedMs}ms`
        : "";
    lines.push(
      `${ticket.ticketId}: active=${ticket.activeExecutionMs}ms | paused=${ticket.pausedDurationMs}ms | queued=${ticket.queuedDurationMs}ms | wall=${ticket.absoluteWallClockMs}ms${verifySuffix}`,
    );
  }
  return formatBulletSection(
    "Execution Timing & Cold-Build Observability",
    lines,
    "No timing data recorded.",
  );
}

export function formatAuditDigestMarkdown(digest: AuditDigest): string {
  const header = [
    `# Audit Digest — ${digest.specId}: ${digest.specTitle}`,
    "",
    `- Run ID: \`${digest.runId}\``,
    `- Spec Status: \`${digest.specStatus}\` (closed: ${digest.specClosed ? "yes" : "no"})`,
    `- Integrated Base SHA: \`${digest.integratedBaseSha}\``,
    `- Generated At: ${digest.generatedAt}`,
  ].join("\n");

  const sections = [
    header,
    formatBulletSection(
      "Merged PRs",
      digest.mergedPrs.map(
        (pr) =>
          `${pr.ticketId}: PR #${pr.prNumber} (\`${pr.landedSha}\`) — ${pr.title} [Review: ${pr.reviewVerdict}, Verification: ${pr.verificationVerdict}]`,
      ),
      "No PRs merged in this run.",
    ),
    formatBulletSection(
      "Closed Investigations",
      digest.closedInvestigations.map(formatClosedInvestigationLine),
      "No non-code investigations closed in this run.",
    ),
    formatBulletSection(
      "Review & Verification Conclusions",
      digest.verdictSummaries.map((entry) => {
        const prTag =
          entry.prNumber !== undefined ? ` (PR #${entry.prNumber})` : "";
        return `${entry.ticketId}${prTag} [${entry.status}] — Review: ${entry.reviewSummary} | Verification: ${entry.verificationSummary}`;
      }),
      "No verdict summaries recorded.",
    ),
    formatBulletSection(
      "Trade-offs & Disputes",
      digest.tradeoffs.map(
        (entry) =>
          `${entry.ticketId} — ${entry.topic}: ${entry.decision} (Rationale: ${entry.rationale})`,
      ),
      "None recorded.",
    ),
    formatBulletSection(
      "Residual Risks",
      digest.residualRisks.map(formatRiskLine),
      "None recorded.",
    ),
    formatBulletSection(
      "Stale / Inaccessible Evidence",
      digest.evidenceIssues.map((entry) => {
        const scope = entry.ticketId !== undefined ? ` (${entry.ticketId})` : "";
        return `[${entry.status}]${scope} ${entry.evidenceRef}: ${entry.reason}`;
      }),
      "All referenced evidence is fresh and accessible.",
    ),
    formatBulletSection(
      "Circuit Breakers",
      digest.circuitBreakers.map(formatBreakerLine),
      "No Circuit Breakers triggered.",
    ),
    formatBulletSection(
      "Prioritized Human Queue",
      digest.humanQueue.map(formatHumanQueueLine),
      "Human Queue is empty.",
    ),
  ];

  if (digest.specAcceptance !== undefined) {
    const acc = digest.specAcceptance;
    sections.push(
      formatBulletSection(
        "Cross-Ticket Spec Acceptance",
        [
          `Integrated Base SHA: \`${acc.integratedBaseSha}\` | Passed: ${acc.passed ? "yes" : "no"} | Criteria verified: ${acc.verifiedCriteriaCount} | At: ${acc.verifiedAt}`,
        ],
        "Not run.",
      ),
    );
  }

  if (digest.degradation !== undefined) {
    sections.push(digest.degradation.markdown);
  }

  if (digest.timingSummary !== undefined) {
    sections.push(formatTimingSummarySection(digest.timingSummary));
  }

  return redactSensitiveText(sections.join("\n\n"));
}

function buildHerdrNotificationPayload(
  digest: AuditDigest,
): NotificationPayload {
  if (digest.specStatus === "closed_accepted") {
    return {
      title: redactSensitiveText(
        `Linear Mode Complete: ${digest.specId} closed`,
      ),
      body: redactSensitiveText(
        `Merged ${digest.mergedPrs.length} PR(s) at ${digest.integratedBaseSha}. Spec accepted and closed.`,
      ),
      sound: "done",
    };
  }

  const topItem = digest.humanQueue[0];
  const topHint =
    topItem !== undefined
      ? ` Top blocker: ${topItem.itemId} (${topItem.title}, blocks ${topItem.blockingImpact}). Next: ${topItem.recoveryEntryPoint}`
      : "";
  const titlePrefix =
    digest.specStatus === "open_halted"
      ? `Linear Mode Halted: ${digest.specId}`
      : `Linear Mode Human Queue: ${digest.specId}`;

  return {
    title: redactSensitiveText(titlePrefix),
    body: redactSensitiveText(
      `Merged ${digest.mergedPrs.length} PR(s); ${digest.humanQueue.length} item(s) awaiting human action.${topHint}`,
    ),
    sound: "request",
  };
}

export async function deliverAuditDigestAndNotify(
  options: DeliverAuditDigestOptions,
): Promise<DeliverAuditDigestResult> {
  const markdown = formatAuditDigestMarkdown(options.digest);
  const notification = buildHerdrNotificationPayload(options.digest);
  const notifyRes = await options.notifier.notify(notification);
  if (notifyRes.ok) {
    return {
      digest: options.digest,
      markdown,
      notification,
      notified: true,
    };
  }
  return {
    digest: options.digest,
    markdown,
    notification,
    notified: false,
    notificationError: notifyRes.message,
  };
}
