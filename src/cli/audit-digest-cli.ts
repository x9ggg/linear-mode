import { join } from "node:path";
import {
  type AuditRiskEntry,
  type AuditTradeoffEntry,
  buildAuditDigest,
  type BuildAuditDigestInput,
  type CircuitBreakerSummary,
  type ClosedInvestigationSummary,
  type EvidenceInventoryEntry,
  formatAuditDigestMarkdown,
  type HumanQueueCategory,
  type HumanQueueItem,
  type MergedPrSummary,
  type SpecAcceptanceDigestSummary,
  type SpecLifecycleStatus,
  type TicketVerdictSummary,
} from "../audit/digest.ts";
import {
  AUTO_MERGE_REQUIRED_CAPABILITIES,
  type AutoMergeRequiredCapability,
  CAPABILITY_KEYS,
  type CapabilityKey,
  type DegradedAuditSection,
  NATIVE_HOST_KINDS,
  type NativeHostKind,
  TRANSPORT_MODES,
  type TransportMode,
} from "../dispatch/native-fallback.ts";
import type { CircuitBreakerScope } from "../domain/types.ts";
import { isNonEmptyString } from "../ledger/ledger.ts";
import { loadAuditDigestFile } from "../retro/retro.ts";
import { writeJsonAtomic } from "../state/checkpoint.ts";
import { resolveRunStatePaths } from "../state/paths.ts";
import {
  type CliIo,
  type CliResult,
  expectArrayField,
  expectBooleanField,
  expectMappedEnum,
  expectNonEmptyStringField,
  expectNonNegativeIntField,
  expectPositiveIntField,
  expectRecord,
  expectStringItem,
  formatUnknownError,
  type ParsedFlags,
  parseMappedItem,
  parseRecordArray,
  pickOptionalStrings,
  readJsonArgFile,
  resolveStateRootFlag,
} from "./flags.ts";

const SPEC_STATUS_MAP: ReadonlyMap<string, SpecLifecycleStatus> = new Map([
  ["open_awaiting_human", "open_awaiting_human"],
  ["open_halted", "open_halted"],
  ["closed_accepted", "closed_accepted"],
]);

const PASS_FAIL_MAP: ReadonlyMap<string, "PASS" | "FAIL"> = new Map([
  ["PASS", "PASS"],
  ["FAIL", "FAIL"],
]);

const RISK_SEVERITY_MAP: ReadonlyMap<string, "low" | "medium" | "high"> =
  new Map([
    ["low", "low"],
    ["medium", "medium"],
    ["high", "high"],
  ]);

const EVIDENCE_STATUS_MAP: ReadonlyMap<string, "stale" | "inaccessible"> =
  new Map([
    ["stale", "stale"],
    ["inaccessible", "inaccessible"],
  ]);

const BREAKER_SCOPE_MAP: ReadonlyMap<string, CircuitBreakerScope> = new Map([
  ["ticket", "ticket"],
  ["cli_capability", "cli_capability"],
  ["run", "run"],
]);

const HUMAN_QUEUE_CATEGORY_MAP: ReadonlyMap<string, HumanQueueCategory> =
  new Map([
    ["run_halted", "run_halted"],
    ["circuit_breaker", "circuit_breaker"],
    ["cli_capability_blocked", "cli_capability_blocked"],
    ["inherent_human", "inherent_human"],
    ["acceptance_pending", "acceptance_pending"],
  ]);

const TRANSPORT_MODE_MAP: ReadonlyMap<string, TransportMode> = new Map(
  TRANSPORT_MODES.map((entry) => [entry, entry]),
);

const DEGRADATION_HOST_MAP: ReadonlyMap<string, "herdr" | NativeHostKind> =
  new Map([
    ["herdr", "herdr"],
    ...NATIVE_HOST_KINDS.map((entry): readonly [string, NativeHostKind] => [
      entry,
      entry,
    ]),
  ]);

const LANDING_MODE_MAP: ReadonlyMap<string, "full_auto" | "candidate_pr_only"> =
  new Map([
    ["full_auto", "full_auto"],
    ["candidate_pr_only", "candidate_pr_only"],
  ]);

const CAPABILITY_KEY_MAP: ReadonlyMap<string, CapabilityKey> = new Map(
  CAPABILITY_KEYS.map((entry) => [entry, entry]),
);

const AUTO_MERGE_PREREQ_MAP: ReadonlyMap<string, AutoMergeRequiredCapability> =
  new Map(AUTO_MERGE_REQUIRED_CAPABILITIES.map((entry) => [entry, entry]));

function parseMergedPrItem(
  rec: Record<string, unknown>,
  label: string,
): MergedPrSummary {
  return {
    ticketId: expectNonEmptyStringField(rec, "ticketId", label),
    title: expectNonEmptyStringField(rec, "title", label),
    prNumber: expectPositiveIntField(rec, "prNumber", label),
    landedSha: expectNonEmptyStringField(rec, "landedSha", label),
    reviewVerdict: expectMappedEnum(rec, "reviewVerdict", PASS_FAIL_MAP, label),
    verificationVerdict: expectMappedEnum(
      rec,
      "verificationVerdict",
      PASS_FAIL_MAP,
      label,
    ),
  };
}

function parseClosedInvestigationItem(
  rec: Record<string, unknown>,
  label: string,
): ClosedInvestigationSummary {
  return {
    ticketId: expectNonEmptyStringField(rec, "ticketId", label),
    title: expectNonEmptyStringField(rec, "title", label),
    verifiedArtifactIds: expectArrayField(
      rec,
      "verifiedArtifactIds",
      expectStringItem,
      label,
    ),
    summary: expectNonEmptyStringField(rec, "summary", label),
  };
}

function parseVerdictSummaryItem(
  rec: Record<string, unknown>,
  label: string,
): TicketVerdictSummary {
  const prNumber =
    rec.prNumber !== undefined
      ? expectPositiveIntField(rec, "prNumber", label)
      : undefined;
  return {
    ticketId: expectNonEmptyStringField(rec, "ticketId", label),
    ...(prNumber !== undefined ? { prNumber } : {}),
    status: expectNonEmptyStringField(rec, "status", label),
    reviewSummary: expectNonEmptyStringField(rec, "reviewSummary", label),
    verificationSummary: expectNonEmptyStringField(
      rec,
      "verificationSummary",
      label,
    ),
  };
}

function parseTradeoffItem(
  rec: Record<string, unknown>,
  label: string,
): AuditTradeoffEntry {
  return {
    ticketId: expectNonEmptyStringField(rec, "ticketId", label),
    topic: expectNonEmptyStringField(rec, "topic", label),
    decision: expectNonEmptyStringField(rec, "decision", label),
    rationale: expectNonEmptyStringField(rec, "rationale", label),
  };
}

function parseHumanQueueItem(
  rec: Record<string, unknown>,
  label: string,
): HumanQueueItem {
  return {
    itemId: expectNonEmptyStringField(rec, "itemId", label),
    title: expectNonEmptyStringField(rec, "title", label),
    category: expectMappedEnum(
      rec,
      "category",
      HUMAN_QUEUE_CATEGORY_MAP,
      label,
    ),
    reason: expectNonEmptyStringField(rec, "reason", label),
    blockingImpact: expectNonNegativeIntField(rec, "blockingImpact", label),
    blockedTicketIds: expectArrayField(
      rec,
      "blockedTicketIds",
      expectStringItem,
      label,
    ),
    recoveryEntryPoint: expectNonEmptyStringField(
      rec,
      "recoveryEntryPoint",
      label,
    ),
  };
}

function parseSpecAcceptanceField(
  raw: unknown,
): SpecAcceptanceDigestSummary | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const rec = expectRecord(raw, "specAcceptance");
  return {
    integratedBaseSha: expectNonEmptyStringField(
      rec,
      "integratedBaseSha",
      "specAcceptance",
    ),
    passed: expectBooleanField(rec, "passed", "specAcceptance"),
    verifiedCriteriaCount: expectNonNegativeIntField(
      rec,
      "verifiedCriteriaCount",
      "specAcceptance",
    ),
    verifiedAt: expectNonEmptyStringField(rec, "verifiedAt", "specAcceptance"),
  };
}

function parseRoutedPrItem(
  item: unknown,
  label: string,
): { readonly ticketId: string; readonly prNumber: number; readonly headSha: string } {
  const rec = expectRecord(item, label);
  return {
    ticketId: expectNonEmptyStringField(rec, "ticketId", label),
    prNumber: expectPositiveIntField(rec, "prNumber", label),
    headSha: expectNonEmptyStringField(rec, "headSha", label),
  };
}

function parseDegradationField(raw: unknown): DegradedAuditSection | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const rec = expectRecord(raw, "degradation");
  return {
    degraded: expectBooleanField(rec, "degraded", "degradation"),
    transportMode: expectMappedEnum(
      rec,
      "transportMode",
      TRANSPORT_MODE_MAP,
      "degradation",
    ),
    host: expectMappedEnum(rec, "host", DEGRADATION_HOST_MAP, "degradation"),
    effectiveLandingMode: expectMappedEnum(
      rec,
      "effectiveLandingMode",
      LANDING_MODE_MAP,
      "degradation",
    ),
    autoMergeRefused: expectBooleanField(
      rec,
      "autoMergeRefused",
      "degradation",
    ),
    missingCapabilities: expectArrayField(
      rec,
      "missingCapabilities",
      parseMappedItem(CAPABILITY_KEY_MAP),
      "degradation",
    ),
    missingAutoMergePrerequisites: expectArrayField(
      rec,
      "missingAutoMergePrerequisites",
      parseMappedItem(AUTO_MERGE_PREREQ_MAP),
      "degradation",
    ),
    humanQueueRoutingReason: expectNonEmptyStringField(
      rec,
      "humanQueueRoutingReason",
      "degradation",
    ),
    candidatePrsRouted: expectArrayField(
      rec,
      "candidatePrsRouted",
      parseRoutedPrItem,
      "degradation",
    ),
    notes: expectArrayField(rec, "notes", expectStringItem, "degradation"),
    markdown: expectNonEmptyStringField(rec, "markdown", "degradation"),
  };
}

// Isolated so Wave 2 can swap this directly to import from ../audit/digest.ts
function parseBuildAuditDigestInput(raw: unknown): BuildAuditDigestInput {
  const rec = expectRecord(raw, "auditDigestInput");
  const closedInvestigations =
    rec.closedInvestigations !== undefined
      ? parseRecordArray(
          rec,
          "closedInvestigations",
          parseClosedInvestigationItem,
          "auditDigestInput",
        )
      : undefined;
  const specAcceptance = parseSpecAcceptanceField(rec.specAcceptance);
  const degradation = parseDegradationField(rec.degradation);
  return {
    runId: expectNonEmptyStringField(rec, "runId", "auditDigestInput"),
    specId: expectNonEmptyStringField(rec, "specId", "auditDigestInput"),
    specTitle: expectNonEmptyStringField(rec, "specTitle", "auditDigestInput"),
    generatedAt: expectNonEmptyStringField(
      rec,
      "generatedAt",
      "auditDigestInput",
    ),
    integratedBaseSha: expectNonEmptyStringField(
      rec,
      "integratedBaseSha",
      "auditDigestInput",
    ),
    specStatus: expectMappedEnum(
      rec,
      "specStatus",
      SPEC_STATUS_MAP,
      "auditDigestInput",
    ),
    automatableFrontierExhausted: expectBooleanField(
      rec,
      "automatableFrontierExhausted",
      "auditDigestInput",
    ),
    mergedPrs: parseRecordArray(
      rec,
      "mergedPrs",
      parseMergedPrItem,
      "auditDigestInput",
    ),
    ...(closedInvestigations !== undefined ? { closedInvestigations } : {}),
    verdictSummaries: parseRecordArray(
      rec,
      "verdictSummaries",
      parseVerdictSummaryItem,
      "auditDigestInput",
    ),
    tradeoffs: parseRecordArray(
      rec,
      "tradeoffs",
      parseTradeoffItem,
      "auditDigestInput",
    ),
    residualRisks: parseRecordArray<AuditRiskEntry>(
      rec,
      "residualRisks",
      (entry, label) => ({
        ...pickOptionalStrings(entry, ["ticketId", "mitigation"], label),
        severity: expectMappedEnum(entry, "severity", RISK_SEVERITY_MAP, label),
        summary: expectNonEmptyStringField(entry, "summary", label),
      }),
      "auditDigestInput",
    ),
    evidenceIssues: parseRecordArray<EvidenceInventoryEntry>(
      rec,
      "evidenceIssues",
      (entry, label) => ({
        ...pickOptionalStrings(entry, ["ticketId"], label),
        evidenceRef: expectNonEmptyStringField(entry, "evidenceRef", label),
        status: expectMappedEnum(entry, "status", EVIDENCE_STATUS_MAP, label),
        reason: expectNonEmptyStringField(entry, "reason", label),
      }),
      "auditDigestInput",
    ),
    circuitBreakers: parseRecordArray<CircuitBreakerSummary>(
      rec,
      "circuitBreakers",
      (entry, label) => ({
        scope: expectMappedEnum(entry, "scope", BREAKER_SCOPE_MAP, label),
        code: expectNonEmptyStringField(entry, "code", label),
        reason: expectNonEmptyStringField(entry, "reason", label),
        ...pickOptionalStrings(entry, ["ticketId", "cli"], label),
      }),
      "auditDigestInput",
    ),
    humanQueue: parseRecordArray(
      rec,
      "humanQueue",
      parseHumanQueueItem,
      "auditDigestInput",
    ),
    ...(specAcceptance !== undefined ? { specAcceptance } : {}),
    ...(degradation !== undefined ? { degradation } : {}),
  };
}

function handleAuditDigestBuild(flags: ParsedFlags, io: CliIo): CliResult {
  const inputPath = flags.values.get("--input");
  if (!isNonEmptyString(inputPath)) {
    io.stderr("audit-digest --build requires --input <json>\n");
    return { exitCode: 1, command: "audit-digest" };
  }
  const loaded = readJsonArgFile(inputPath, io);
  if (!loaded.ok) {
    io.stderr(`${loaded.error}\n`);
    return { exitCode: 1, command: "audit-digest" };
  }
  try {
    const input = parseBuildAuditDigestInput(loaded.data);
    const digest = buildAuditDigest(input);
    const stateRoot = resolveStateRootFlag(flags, io);
    if (isNonEmptyString(stateRoot)) {
      const paths = resolveRunStatePaths({ runId: digest.runId, stateRoot });
      writeJsonAtomic(join(paths.runDir, "audit-digest.json"), digest);
    }
    const output = flags.booleans.has("--json")
      ? JSON.stringify(digest, null, 2)
      : formatAuditDigestMarkdown(digest);
    io.stdout(`${output}\n`);
    return { exitCode: 0, command: "audit-digest" };
  } catch (error) {
    io.stderr(
      `Failed to build Audit Digest from "${inputPath}": ${formatUnknownError(error)}\n`,
    );
    return { exitCode: 1, command: "audit-digest" };
  }
}

function resolveAuditDigestPath(
  flags: ParsedFlags,
  io: CliIo,
):
  | { readonly ok: true; readonly digestPath: string }
  | { readonly ok: false; readonly error: string } {
  const inputPath = flags.values.get("--input");
  if (isNonEmptyString(inputPath)) {
    return { ok: true, digestPath: inputPath };
  }
  const runId = flags.values.get("--run-id");
  const stateRoot = resolveStateRootFlag(flags, io);
  if (!isNonEmptyString(runId) || !isNonEmptyString(stateRoot)) {
    return {
      ok: false,
      error:
        "audit-digest requires --input <file> or both --state-root <dir> and --run-id <id>",
    };
  }
  const paths = resolveRunStatePaths({ runId, stateRoot });
  return { ok: true, digestPath: join(paths.runDir, "audit-digest.json") };
}

export function handleAuditDigest(flags: ParsedFlags, io: CliIo): CliResult {
  if (flags.booleans.has("--build")) {
    return handleAuditDigestBuild(flags, io);
  }
  const resolved = resolveAuditDigestPath(flags, io);
  if (!resolved.ok) {
    io.stderr(`${resolved.error}\n`);
    return { exitCode: 1, command: "audit-digest" };
  }
  const loaded = loadAuditDigestFile(resolved.digestPath);
  if (!loaded.ok) {
    io.stderr(`Failed to load Audit Digest (${loaded.code}): ${loaded.message}\n`);
    return { exitCode: 1, command: "audit-digest" };
  }
  const output = flags.booleans.has("--json")
    ? JSON.stringify(loaded.digest, null, 2)
    : formatAuditDigestMarkdown(loaded.digest);
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "audit-digest" };
}
