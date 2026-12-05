import type {
  AutoMergeRequiredCapability,
  CapabilityKey,
  DegradedAuditSection,
  NativeHostKind,
  RequestedLandingMode,
  RoutedCandidatePrSummary,
  TransportMode,
} from "../dispatch/native-fallback.ts";
import type { CircuitBreakerScope } from "../domain/types.ts";
import {
  optionalRedactedField,
  optionalRedactedObject,
  redactSensitiveText,
  redactStringList,
} from "../ledger/redaction.ts";
import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainRecord,
  isPositiveInteger,
} from "../state/checkpoint.ts";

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
}

export interface HerdrNotificationPayload {
  readonly title: string;
  readonly body: string;
  readonly sound: "done" | "request" | "none";
}

export interface HerdrNotifier {
  show(payload: HerdrNotificationPayload): void | Promise<void>;
}

export interface DeliverAuditDigestOptions {
  readonly digest: AuditDigest;
  readonly notifier: HerdrNotifier;
}

export interface DeliverAuditDigestResult {
  readonly digest: AuditDigest;
  readonly markdown: string;
  readonly notification: HerdrNotificationPayload;
  readonly notified: true;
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

export const SPEC_STATUS_MAP: ReadonlyMap<string, SpecLifecycleStatus> =
  buildEnumMap<SpecLifecycleStatus>([
    "open_awaiting_human",
    "open_halted",
    "closed_accepted",
  ]);

export const VERDICT_MAP: ReadonlyMap<string, "PASS" | "FAIL"> = buildEnumMap<
  "PASS" | "FAIL"
>(["PASS", "FAIL"]);

export const RISK_SEVERITY_MAP: ReadonlyMap<string, "low" | "medium" | "high"> =
  buildEnumMap<"low" | "medium" | "high">(["low", "medium", "high"]);

export const EVIDENCE_STATUS_MAP: ReadonlyMap<string, "stale" | "inaccessible"> =
  buildEnumMap<"stale" | "inaccessible">(["stale", "inaccessible"]);

export const BREAKER_SCOPE_MAP: ReadonlyMap<string, CircuitBreakerScope> =
  buildEnumMap<CircuitBreakerScope>(["ticket", "cli_capability", "run"]);

export const HUMAN_QUEUE_CATEGORY_MAP: ReadonlyMap<string, HumanQueueCategory> =
  buildEnumMap<HumanQueueCategory>([
    "run_halted",
    "circuit_breaker",
    "cli_capability_blocked",
    "inherent_human",
    "acceptance_pending",
  ]);

export const TRANSPORT_MODE_MAP: ReadonlyMap<string, TransportMode> =
  buildEnumMap<TransportMode>(["herdr-patmat", "host-native-subagent"]);

export const DEGRADATION_HOST_MAP: ReadonlyMap<
  string,
  "herdr" | NativeHostKind
> = buildEnumMap<"herdr" | NativeHostKind>([
  "herdr",
  "claude-code",
  "cursor",
  "agent-skills",
  "generic",
]);

export const LANDING_MODE_MAP: ReadonlyMap<string, RequestedLandingMode> =
  buildEnumMap<RequestedLandingMode>(["full_auto", "candidate_pr_only"]);

export const CAPABILITY_KEY_MAP: ReadonlyMap<string, CapabilityKey> =
  buildEnumMap<CapabilityKey>([
    "crossVendorBlindReview",
    "readOnlySandbox",
    "paneHardExhaustionTakeover",
    "independentProcessCancel",
    "worktreeIsolation",
  ]);

export const AUTO_MERGE_PREREQ_MAP: ReadonlyMap<
  string,
  AutoMergeRequiredCapability
> = buildEnumMap<AutoMergeRequiredCapability>([
  "crossVendorBlindReview",
  "paneHardExhaustionTakeover",
  "independentProcessCancel",
]);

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

export function sortHumanQueueByImpact(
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

export function redactHumanQueueItem(item: HumanQueueItem): HumanQueueItem {
  return {
    itemId: redactSensitiveText(item.itemId),
    title: redactSensitiveText(item.title),
    category: item.category,
    reason: redactSensitiveText(item.reason),
    blockingImpact: item.blockingImpact,
    blockedTicketIds: redactStringList(item.blockedTicketIds),
    recoveryEntryPoint: redactSensitiveText(item.recoveryEntryPoint),
  };
}

export function redactRoutedCandidatePr(
  pr: RoutedCandidatePrSummary,
): RoutedCandidatePrSummary {
  return {
    ticketId: redactSensitiveText(pr.ticketId),
    prNumber: pr.prNumber,
    headSha: redactSensitiveText(pr.headSha),
  };
}

export function redactDegradedAuditSection(
  section: DegradedAuditSection,
): DegradedAuditSection {
  return {
    degraded: section.degraded,
    transportMode: section.transportMode,
    host: section.host,
    effectiveLandingMode: section.effectiveLandingMode,
    autoMergeRefused: section.autoMergeRefused,
    missingCapabilities: [...section.missingCapabilities],
    missingAutoMergePrerequisites: [...section.missingAutoMergePrerequisites],
    humanQueueRoutingReason: redactSensitiveText(section.humanQueueRoutingReason),
    candidatePrsRouted: section.candidatePrsRouted.map(redactRoutedCandidatePr),
    notes: redactStringList(section.notes),
    markdown: redactSensitiveText(section.markdown),
  };
}

function redactSpecAcceptance(
  acceptance: SpecAcceptanceDigestSummary,
): SpecAcceptanceDigestSummary {
  return {
    integratedBaseSha: redactSensitiveText(acceptance.integratedBaseSha),
    passed: acceptance.passed,
    verifiedCriteriaCount: acceptance.verifiedCriteriaCount,
    verifiedAt: redactSensitiveText(acceptance.verifiedAt),
  };
}

function redactDigestOutcomes(
  digest: AuditDigest,
): Pick<
  AuditDigest,
  "mergedPrs" | "closedInvestigations" | "verdictSummaries"
> {
  return {
    mergedPrs: digest.mergedPrs.map((pr) => ({
      ticketId: redactSensitiveText(pr.ticketId),
      title: redactSensitiveText(pr.title),
      prNumber: pr.prNumber,
      landedSha: redactSensitiveText(pr.landedSha),
      reviewVerdict: pr.reviewVerdict,
      verificationVerdict: pr.verificationVerdict,
    })),
    closedInvestigations: digest.closedInvestigations.map((entry) => ({
      ticketId: redactSensitiveText(entry.ticketId),
      title: redactSensitiveText(entry.title),
      verifiedArtifactIds: redactStringList(entry.verifiedArtifactIds),
      summary: redactSensitiveText(entry.summary),
    })),
    verdictSummaries: digest.verdictSummaries.map((entry) => ({
      ticketId: redactSensitiveText(entry.ticketId),
      ...(entry.prNumber !== undefined ? { prNumber: entry.prNumber } : {}),
      status: redactSensitiveText(entry.status),
      reviewSummary: redactSensitiveText(entry.reviewSummary),
      verificationSummary: redactSensitiveText(entry.verificationSummary),
    })),
  };
}

function redactDigestFindings(
  digest: AuditDigest,
): Pick<
  AuditDigest,
  "tradeoffs" | "residualRisks" | "evidenceIssues" | "circuitBreakers"
> {
  return {
    tradeoffs: digest.tradeoffs.map((entry) => ({
      ticketId: redactSensitiveText(entry.ticketId),
      topic: redactSensitiveText(entry.topic),
      decision: redactSensitiveText(entry.decision),
      rationale: redactSensitiveText(entry.rationale),
    })),
    residualRisks: digest.residualRisks.map((entry) => ({
      ...optionalRedactedField("ticketId", entry.ticketId),
      severity: entry.severity,
      summary: redactSensitiveText(entry.summary),
      ...optionalRedactedField("mitigation", entry.mitigation),
    })),
    evidenceIssues: digest.evidenceIssues.map((entry) => ({
      ...optionalRedactedField("ticketId", entry.ticketId),
      evidenceRef: redactSensitiveText(entry.evidenceRef),
      status: entry.status,
      reason: redactSensitiveText(entry.reason),
    })),
    circuitBreakers: digest.circuitBreakers.map((entry) => ({
      scope: entry.scope,
      code: redactSensitiveText(entry.code),
      reason: redactSensitiveText(entry.reason),
      ...optionalRedactedField("ticketId", entry.ticketId),
      ...optionalRedactedField("cli", entry.cli),
    })),
  };
}

export function redactAuditDigest(digest: AuditDigest): AuditDigest {
  return {
    schemaVersion: 1,
    runId: redactSensitiveText(digest.runId),
    specId: redactSensitiveText(digest.specId),
    specTitle: redactSensitiveText(digest.specTitle),
    generatedAt: redactSensitiveText(digest.generatedAt),
    integratedBaseSha: redactSensitiveText(digest.integratedBaseSha),
    specStatus: digest.specStatus,
    specClosed: digest.specClosed,
    automatableFrontierExhausted: digest.automatableFrontierExhausted,
    ...redactDigestOutcomes(digest),
    ...redactDigestFindings(digest),
    humanQueue: digest.humanQueue.map(redactHumanQueueItem),
    ...optionalRedactedObject(
      "specAcceptance",
      digest.specAcceptance,
      redactSpecAcceptance,
    ),
    ...optionalRedactedObject(
      "degradation",
      digest.degradation,
      redactDegradedAuditSection,
    ),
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
  };
  return redactAuditDigest(rawDigest);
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

  return redactSensitiveText(sections.join("\n\n"));
}

export function buildHerdrNotificationPayload(
  digest: AuditDigest,
): HerdrNotificationPayload {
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
  await options.notifier.show(notification);
  return {
    digest: options.digest,
    markdown,
    notification,
    notified: true,
  };
}
