import {
  hasNonEmptyStrings,
  isEnumString,
  isFiniteNonNegativeNumber,
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainRecord,
  isPositiveInteger,
} from "../../domain/guards.ts";
import {
  EXECUTION_TIMING_PHASES,
  type ExecutionTimingPhase,
  type FirstVerificationTiming,
  type RoleName,
} from "../../domain/types.ts";
import {
  type BudgetLimits,
  type ModelTierSwitchRecord,
  type RunBudgetState,
  type TicketBudgetState,
  transitionRunTimingPhase,
} from "../budget.ts";
import {
  CheckpointValidationError,
  type CoordinatorLeaseHolder,
  type ModelTierLevel,
  type PauseRecord,
  type RunCheckpoint,
  type RunStatus,
  type WatchdogCheckpointState,
  type WatchdogPauseReason,
} from "./errors.ts";
import {
  isPersistedHumanPauseState,
  type PersistedHumanPauseState,
} from "./human-pause.ts";

const VALID_RUN_STATUS_MAP: ReadonlyMap<unknown, RunStatus> = new Map([
  ["running", "running"],
  ["paused", "paused"],
  ["completed", "completed"],
  ["failed", "failed"],
]);

const VALID_TIER_MAP: ReadonlyMap<unknown, ModelTierLevel> = new Map([
  ["primary", "primary"],
  ["secondary", "secondary"],
]);

const VALID_WATCHDOG_REASON_MAP: ReadonlyMap<unknown, WatchdogPauseReason> =
  new Map([
    ["secondary_coordinator_exhausted", "secondary_coordinator_exhausted"],
    ["secondary_coordinator_unavailable", "secondary_coordinator_unavailable"],
  ]);

const VALID_ROLE_NAMES = new Set<string>([
  "Coordinator",
  "Researcher",
  "Implementer",
  "Reviewer",
  "Verifier",
]);

const VALID_TIERS = new Set<string>(["primary", "secondary"]);
const VALID_TIMING_PHASE_MAP: ReadonlyMap<unknown, ExecutionTimingPhase> =
  new Map(EXECUTION_TIMING_PHASES.map((phase) => [phase, phase]));
const VALID_PRE_PAUSE_PHASE_MAP: ReadonlyMap<unknown, "active" | "queued"> =
  new Map([
    ["active", "active"],
    ["queued", "queued"],
  ]);

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalizeJson(entry));
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const entry = value[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeJson(entry);
    }
  }
  return sorted;
}

function isCanonicalJsonEqual(left: unknown, right: unknown): boolean {
  return (
    JSON.stringify(canonicalizeJson(left)) ===
    JSON.stringify(canonicalizeJson(right))
  );
}

function isValidCoordinator(value: unknown): value is CoordinatorLeaseHolder {
  if (!isPlainRecord(value)) {
    return false;
  }
  const hasValidPane =
    value.paneId === undefined || isNonEmptyString(value.paneId);
  return (
    isNonEmptyString(value.holderId) &&
    VALID_TIER_MAP.has(value.tier) &&
    isNonEmptyString(value.acquiredAt) &&
    hasValidPane
  );
}

function isValidPauseRecord(value: unknown): value is PauseRecord {
  if (!isPlainRecord(value)) {
    return false;
  }
  const validTicket =
    value.ticketId === undefined || isNonEmptyString(value.ticketId);
  return (
    hasNonEmptyStrings(value, ["code", "message", "pausedAt"]) && validTicket
  );
}

function isSamePauseRecord(left: PauseRecord, right: PauseRecord): boolean {
  return (
    left.code === right.code &&
    left.message === right.message &&
    left.ticketId === right.ticketId &&
    left.pausedAt === right.pausedAt
  );
}

function isValidOptionalNonNegativeNumber(value: unknown): boolean {
  return value === undefined || isFiniteNonNegativeNumber(value);
}

function isValidOptionalMapValue(
  value: unknown,
  allowed: ReadonlyMap<unknown, unknown>,
): boolean {
  return value === undefined || allowed.has(value);
}

function isValidModernPhaseCombinations(
  phase: ExecutionTimingPhase,
  value: Record<string, unknown>,
): boolean {
  if (!isFiniteNonNegativeNumber(value.lastTimingTransitionAtMs)) {
    return false;
  }
  if (phase !== "paused" && value.phaseBeforePause !== undefined) {
    return false;
  }
  if (phase !== "completed" && value.completedAtMs !== undefined) {
    return false;
  }
  return true;
}

function hasValidTimingNumericFields(value: Record<string, unknown>): boolean {
  return (
    isValidOptionalNonNegativeNumber(value.activeExecutionMs) &&
    isValidOptionalNonNegativeNumber(value.pausedDurationMs) &&
    isValidOptionalNonNegativeNumber(value.queuedDurationMs) &&
    isValidOptionalNonNegativeNumber(value.completedAtMs) &&
    isValidOptionalNonNegativeNumber(value.lastTimingTransitionAtMs)
  );
}

function isValidTimingFields(value: Record<string, unknown>): boolean {
  if (
    !hasValidTimingNumericFields(value) ||
    !isValidOptionalMapValue(value.timingPhase, VALID_TIMING_PHASE_MAP) ||
    !isValidOptionalMapValue(value.phaseBeforePause, VALID_PRE_PAUSE_PHASE_MAP)
  ) {
    return false;
  }
  const explicitPhase = VALID_TIMING_PHASE_MAP.get(value.timingPhase);
  if (explicitPhase === undefined) {
    return true;
  }
  return isValidModernPhaseCombinations(explicitPhase, value);
}

function readTimingNumber(value: unknown, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

interface LegacyTimingContext {
  readonly checkpointStatus: RunStatus;
  readonly pauseAtMs?: number;
  readonly updatedAtMs?: number;
}

function parseOptionalIsoMs(iso: string | undefined): number | undefined {
  if (iso === undefined) {
    return undefined;
  }
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

interface NormalizedTimingFields {
  readonly activeExecutionMs: number;
  readonly pausedDurationMs: number;
  readonly queuedDurationMs: number;
  readonly timingPhase: ExecutionTimingPhase;
  readonly phaseBeforePause?: "active" | "queued";
  readonly completedAtMs?: number;
  readonly lastTimingTransitionAtMs: number;
}

function buildLegacyPausedTiming(
  startedAtMs: number,
  legacy: LegacyTimingContext,
): NormalizedTimingFields {
  const pausedAtMs = Math.max(
    startedAtMs,
    legacy.pauseAtMs ?? legacy.updatedAtMs ?? startedAtMs,
  );
  return {
    activeExecutionMs: Math.max(0, pausedAtMs - startedAtMs),
    pausedDurationMs: 0,
    queuedDurationMs: 0,
    timingPhase: "paused",
    phaseBeforePause: "active",
    lastTimingTransitionAtMs: pausedAtMs,
  };
}

function buildLegacyCompletedTiming(
  startedAtMs: number,
  legacy: LegacyTimingContext,
): NormalizedTimingFields {
  const doneAtMs = Math.max(startedAtMs, legacy.updatedAtMs ?? startedAtMs);
  return {
    activeExecutionMs: Math.max(0, doneAtMs - startedAtMs),
    pausedDurationMs: 0,
    queuedDurationMs: 0,
    timingPhase: "completed",
    completedAtMs: doneAtMs,
    lastTimingTransitionAtMs: doneAtMs,
  };
}

function resolveLegacyTimingFallback(
  startedAtMs: number,
  legacy: LegacyTimingContext,
): NormalizedTimingFields {
  if (legacy.checkpointStatus === "paused") {
    return buildLegacyPausedTiming(startedAtMs, legacy);
  }
  if (
    legacy.checkpointStatus === "completed" ||
    legacy.checkpointStatus === "failed"
  ) {
    return buildLegacyCompletedTiming(startedAtMs, legacy);
  }
  return {
    activeExecutionMs: 0,
    pausedDurationMs: 0,
    queuedDurationMs: 0,
    timingPhase: "active",
    lastTimingTransitionAtMs: startedAtMs,
  };
}

function extractModernTimingFields(
  value: Record<string, unknown>,
  startedAtMs: number,
  timingPhase: ExecutionTimingPhase,
): NormalizedTimingFields {
  const phaseBeforePause = VALID_PRE_PAUSE_PHASE_MAP.get(
    value.phaseBeforePause,
  );
  const completedAtMs =
    typeof value.completedAtMs === "number" ? value.completedAtMs : undefined;
  return {
    activeExecutionMs: readTimingNumber(value.activeExecutionMs, 0),
    pausedDurationMs: readTimingNumber(value.pausedDurationMs, 0),
    queuedDurationMs: readTimingNumber(value.queuedDurationMs, 0),
    timingPhase,
    ...(phaseBeforePause !== undefined ? { phaseBeforePause } : {}),
    ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    lastTimingTransitionAtMs: readTimingNumber(
      value.lastTimingTransitionAtMs,
      startedAtMs,
    ),
  };
}

function extractNormalizedTimingFields(
  value: Record<string, unknown>,
  startedAtMs: number,
  legacy: LegacyTimingContext,
): NormalizedTimingFields {
  const explicitPhase = VALID_TIMING_PHASE_MAP.get(value.timingPhase);
  if (explicitPhase !== undefined) {
    return extractModernTimingFields(value, startedAtMs, explicitPhase);
  }
  const fallback = resolveLegacyTimingFallback(startedAtMs, legacy);
  return {
    ...fallback,
    activeExecutionMs: readTimingNumber(
      value.activeExecutionMs,
      fallback.activeExecutionMs,
    ),
    pausedDurationMs: readTimingNumber(value.pausedDurationMs, 0),
    queuedDurationMs: readTimingNumber(value.queuedDurationMs, 0),
    lastTimingTransitionAtMs: readTimingNumber(
      value.lastTimingTransitionAtMs,
      fallback.lastTimingTransitionAtMs,
    ),
  };
}

function isValidFirstVerificationTiming(
  value: unknown,
  expectedTicketId: string,
): value is FirstVerificationTiming {
  return (
    isPlainRecord(value) &&
    value.ticketId === expectedTicketId &&
    isPositiveInteger(value.round) &&
    isNonEmptyString(value.seatId) &&
    isFiniteNonNegativeNumber(value.elapsedMs) &&
    isFiniteNonNegativeNumber(value.startedAtMs) &&
    isFiniteNonNegativeNumber(value.completedAtMs)
  );
}

function isValidAbsoluteLimitCeiling(
  ceiling: unknown,
  activeLimit: unknown,
): boolean {
  if (ceiling === undefined) {
    return true;
  }
  return (
    isPositiveInteger(ceiling) &&
    typeof activeLimit === "number" &&
    ceiling >= activeLimit
  );
}

function isValidBudgetLimits(value: unknown): value is BudgetLimits {
  return (
    isPlainRecord(value) &&
    [
      "maxRunWallClockMs",
      "maxRunSubagentSpawns",
      "maxTicketWallClockMs",
      "maxTicketSubagentSpawns",
    ].every((key) => isPositiveInteger(value[key])) &&
    isValidAbsoluteLimitCeiling(
      value.maxRunAbsoluteWallClockMs,
      value.maxRunWallClockMs,
    ) &&
    isValidAbsoluteLimitCeiling(
      value.maxTicketAbsoluteWallClockMs,
      value.maxTicketWallClockMs,
    )
  );
}

function isValidTierSwitchRecord(
  value: unknown,
): value is ModelTierSwitchRecord {
  return (
    isPlainRecord(value) &&
    isEnumString(value.role, VALID_ROLE_NAMES) &&
    isEnumString(value.fromTier, VALID_TIERS) &&
    isEnumString(value.toTier, VALID_TIERS) &&
    hasNonEmptyStrings(value, ["reason", "switchedAt"]) &&
    isNonNegativeInteger(value.codeFixRoundsAtSwitch) &&
    isNonNegativeInteger(value.techRetriesAtSwitch)
  );
}

function isValidActiveTiers(
  value: unknown,
): value is Readonly<Partial<Record<RoleName, ModelTierLevel>>> {
  if (!isPlainRecord(value)) {
    return false;
  }
  return Object.entries(value).every(
    ([role, tier]) =>
      VALID_ROLE_NAMES.has(role) && isEnumString(tier, VALID_TIERS),
  );
}

function isValidRawTicketBudgetState(
  value: unknown,
  expectedTicketId: string,
): value is Record<string, unknown> & {
  readonly ticketId: string;
  readonly startedAtMs: number;
  readonly subagentSpawns: number;
  readonly techRetries: number;
  readonly codeFixRounds: number;
  readonly activeTiers: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
  readonly tierSwitches: readonly ModelTierSwitchRecord[];
  readonly firstVerificationTiming?: FirstVerificationTiming;
} {
  if (!isPlainRecord(value)) {
    return false;
  }
  const hasCounts = ["subagentSpawns", "techRetries", "codeFixRounds"].every(
    (key) => isNonNegativeInteger(value[key]),
  );
  const validFirstVerify =
    value.firstVerificationTiming === undefined ||
    isValidFirstVerificationTiming(
      value.firstVerificationTiming,
      expectedTicketId,
    );
  return (
    value.ticketId === expectedTicketId &&
    isFiniteNonNegativeNumber(value.startedAtMs) &&
    isValidTimingFields(value) &&
    hasCounts &&
    isValidActiveTiers(value.activeTiers) &&
    Array.isArray(value.tierSwitches) &&
    value.tierSwitches.every((entry) => isValidTierSwitchRecord(entry)) &&
    validFirstVerify
  );
}

function normalizeTicketBudgetMap(
  value: unknown,
  legacy: LegacyTimingContext,
): Readonly<Record<string, TicketBudgetState>> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const normalized: Record<string, TicketBudgetState> = {};
  for (const [ticketId, entry] of Object.entries(value)) {
    if (!isValidRawTicketBudgetState(entry, ticketId)) {
      return undefined;
    }
    normalized[ticketId] = {
      ticketId: entry.ticketId,
      startedAtMs: entry.startedAtMs,
      ...extractNormalizedTimingFields(entry, entry.startedAtMs, legacy),
      subagentSpawns: entry.subagentSpawns,
      techRetries: entry.techRetries,
      codeFixRounds: entry.codeFixRounds,
      activeTiers: entry.activeTiers,
      tierSwitches: entry.tierSwitches,
      ...(entry.firstVerificationTiming !== undefined
        ? { firstVerificationTiming: entry.firstVerificationTiming }
        : {}),
    };
  }
  return normalized;
}

function assertValidHumanPauseCandidate(
  raw: unknown,
  label: string,
  filePath: string,
): void {
  if (raw !== undefined && !isPersistedHumanPauseState(raw)) {
    throw new CheckpointValidationError(
      filePath,
      `${label} is malformed or corrupt`,
    );
  }
}

function normalizeHumanPauseField(
  rawTop: unknown,
  rawMeta: unknown,
  filePath: string,
): PersistedHumanPauseState | undefined {
  assertValidHumanPauseCandidate(rawTop, "humanPause", filePath);
  assertValidHumanPauseCandidate(rawMeta, "metadata.humanPause", filePath);
  if (
    rawTop !== undefined &&
    rawMeta !== undefined &&
    !isCanonicalJsonEqual(rawTop, rawMeta)
  ) {
    throw new CheckpointValidationError(
      filePath,
      "conflicting top-level humanPause and metadata.humanPause",
    );
  }
  return isPersistedHumanPauseState(rawTop)
    ? rawTop
    : isPersistedHumanPauseState(rawMeta)
      ? rawMeta
      : undefined;
}

function parseWatchdogPauseReason(
  rawReason: unknown,
  label: string,
  filePath: string,
): WatchdogPauseReason | undefined {
  if (rawReason === undefined) {
    return undefined;
  }
  const parsed = VALID_WATCHDOG_REASON_MAP.get(rawReason);
  if (parsed === undefined) {
    throw new CheckpointValidationError(filePath, `${label} is invalid`);
  }
  return parsed;
}

function parseWatchdogNotifiedAt(
  rawNotifiedAt: unknown,
  notificationSent: boolean,
  filePath: string,
): string | undefined {
  if (rawNotifiedAt === undefined) {
    return undefined;
  }
  if (!isNonEmptyString(rawNotifiedAt)) {
    throw new CheckpointValidationError(
      filePath,
      "watchdog.notifiedAt must be a non-empty string",
    );
  }
  if (!notificationSent) {
    throw new CheckpointValidationError(
      filePath,
      "watchdog.notifiedAt cannot be set when notificationSent is false",
    );
  }
  return rawNotifiedAt;
}

function parseTopWatchdog(
  rawWatchdog: unknown,
  filePath: string,
): WatchdogCheckpointState | undefined {
  if (rawWatchdog === undefined) {
    return undefined;
  }
  if (
    !isPlainRecord(rawWatchdog) ||
    typeof rawWatchdog.notificationSent !== "boolean"
  ) {
    throw new CheckpointValidationError(
      filePath,
      "watchdog must be an object with boolean notificationSent",
    );
  }
  const pauseReason = parseWatchdogPauseReason(
    rawWatchdog.pauseReason,
    "watchdog.pauseReason",
    filePath,
  );
  const notifiedAt = parseWatchdogNotifiedAt(
    rawWatchdog.notifiedAt,
    rawWatchdog.notificationSent,
    filePath,
  );
  return {
    notificationSent: rawWatchdog.notificationSent,
    ...(pauseReason !== undefined ? { pauseReason } : {}),
    ...(notifiedAt !== undefined ? { notifiedAt } : {}),
  };
}

function parseMetaWatchdogFields(
  meta: Record<string, unknown>,
  filePath: string,
): {
  readonly metaSent?: boolean;
  readonly metaReason?: WatchdogPauseReason;
} {
  const rawSent = meta.watchdogNotificationSent;
  if (rawSent !== undefined && typeof rawSent !== "boolean") {
    throw new CheckpointValidationError(
      filePath,
      "metadata.watchdogNotificationSent must be a boolean",
    );
  }
  const metaReason = parseWatchdogPauseReason(
    meta.watchdogPauseReason,
    "metadata.watchdogPauseReason",
    filePath,
  );
  return {
    ...(rawSent !== undefined ? { metaSent: rawSent } : {}),
    ...(metaReason !== undefined ? { metaReason } : {}),
  };
}

function assertWatchdogMatchesMeta(
  topWatchdog: WatchdogCheckpointState,
  metaSent: boolean | undefined,
  metaReason: WatchdogPauseReason | undefined,
  filePath: string,
): void {
  if (metaSent !== undefined && metaSent !== topWatchdog.notificationSent) {
    throw new CheckpointValidationError(
      filePath,
      "conflicting top-level watchdog.notificationSent and metadata.watchdogNotificationSent",
    );
  }
  if (metaReason !== undefined && metaReason !== topWatchdog.pauseReason) {
    throw new CheckpointValidationError(
      filePath,
      "conflicting top-level watchdog.pauseReason and metadata.watchdogPauseReason",
    );
  }
}

function normalizeWatchdogField(
  rawTop: unknown,
  meta: Record<string, unknown>,
  filePath: string,
): WatchdogCheckpointState | undefined {
  const topWatchdog = parseTopWatchdog(rawTop, filePath);
  const { metaSent, metaReason } = parseMetaWatchdogFields(meta, filePath);
  if (topWatchdog !== undefined) {
    assertWatchdogMatchesMeta(topWatchdog, metaSent, metaReason, filePath);
    return topWatchdog;
  }
  if (metaSent === undefined && metaReason === undefined) {
    return undefined;
  }
  return {
    notificationSent: metaSent ?? false,
    ...(metaReason !== undefined ? { pauseReason: metaReason } : {}),
  };
}

function validatePausedBudgetEntry(
  rawBudgetPause: unknown,
  checkpointStatus: RunStatus,
  checkpointPauseReason: PauseRecord | undefined,
  filePath: string,
): PauseRecord {
  if (!isValidPauseRecord(rawBudgetPause)) {
    throw new CheckpointValidationError(
      filePath,
      'budget.runStatus="paused" requires a valid budget.pauseReason',
    );
  }
  if (checkpointStatus !== "paused") {
    throw new CheckpointValidationError(
      filePath,
      'conflicting budget.runStatus="paused" with checkpoint status',
    );
  }
  if (
    checkpointPauseReason !== undefined &&
    !isSamePauseRecord(checkpointPauseReason, rawBudgetPause)
  ) {
    throw new CheckpointValidationError(
      filePath,
      "conflicting checkpoint.pauseReason and budget.pauseReason",
    );
  }
  return checkpointPauseReason ?? rawBudgetPause;
}

function validateLegacyBudgetPause(
  rawBudget: Record<string, unknown>,
  checkpointStatus: RunStatus,
  checkpointPauseReason: PauseRecord | undefined,
  filePath: string,
): PauseRecord | undefined {
  const rawRunStatus = rawBudget.runStatus;
  const rawBudgetPause = rawBudget.pauseReason;
  if (rawRunStatus === undefined) {
    if (rawBudgetPause !== undefined) {
      throw new CheckpointValidationError(
        filePath,
        "budget.pauseReason requires budget.runStatus",
      );
    }
    return checkpointPauseReason;
  }
  if (rawRunStatus === "running") {
    if (rawBudgetPause !== undefined) {
      throw new CheckpointValidationError(
        filePath,
        'budget.runStatus="running" cannot carry budget.pauseReason',
      );
    }
    return checkpointPauseReason;
  }
  if (rawRunStatus !== "paused") {
    throw new CheckpointValidationError(
      filePath,
      `budget.runStatus must be "running" or "paused"`,
    );
  }
  return validatePausedBudgetEntry(
    rawBudgetPause,
    checkpointStatus,
    checkpointPauseReason,
    filePath,
  );
}

function parseRawBudgetShape(
  rawBudget: unknown,
  legacy: LegacyTimingContext,
):
  | {
      readonly raw: Record<string, unknown>;
      readonly limits: BudgetLimits;
      readonly startedAtMs: number;
      readonly totalSubagentSpawns: number;
      readonly tickets: Readonly<Record<string, TicketBudgetState>>;
    }
  | undefined {
  if (
    !isPlainRecord(rawBudget) ||
    !isValidBudgetLimits(rawBudget.limits) ||
    !isFiniteNonNegativeNumber(rawBudget.startedAtMs) ||
    !isValidTimingFields(rawBudget) ||
    !isNonNegativeInteger(rawBudget.totalSubagentSpawns)
  ) {
    return undefined;
  }
  const tickets = normalizeTicketBudgetMap(rawBudget.tickets, legacy);
  if (tickets === undefined) {
    return undefined;
  }
  return {
    raw: rawBudget,
    limits: rawBudget.limits,
    startedAtMs: rawBudget.startedAtMs,
    totalSubagentSpawns: rawBudget.totalSubagentSpawns,
    tickets,
  };
}

function extractLegacyPauseIso(
  rawBudget: unknown,
  checkpointPauseReason: PauseRecord | undefined,
): string | undefined {
  if (checkpointPauseReason !== undefined) {
    return checkpointPauseReason.pausedAt;
  }
  if (isPlainRecord(rawBudget) && isValidPauseRecord(rawBudget.pauseReason)) {
    return rawBudget.pauseReason.pausedAt;
  }
  return undefined;
}

function buildLegacyTimingContext(
  rawBudget: unknown,
  checkpointStatus: RunStatus,
  checkpointPauseReason: PauseRecord | undefined,
  updatedAt: string,
): LegacyTimingContext {
  const pauseAtMs = parseOptionalIsoMs(
    extractLegacyPauseIso(rawBudget, checkpointPauseReason),
  );
  const updatedAtMs = parseOptionalIsoMs(updatedAt);
  return {
    checkpointStatus,
    ...(pauseAtMs !== undefined ? { pauseAtMs } : {}),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
  };
}

function validateBudgetTimingMatchesStatus(
  rawBudget: Record<string, unknown>,
  checkpointStatus: RunStatus,
  filePath: string,
): void {
  const explicitPhase = VALID_TIMING_PHASE_MAP.get(rawBudget.timingPhase);
  if (explicitPhase === undefined) {
    return;
  }
  const runningWithInactivePhase =
    checkpointStatus === "running" &&
    (explicitPhase === "paused" || explicitPhase === "completed");
  const pausedWithCompletedPhase =
    checkpointStatus === "paused" && explicitPhase === "completed";
  if (runningWithInactivePhase || pausedWithCompletedPhase) {
    throw new CheckpointValidationError(
      filePath,
      `conflicting budget.timingPhase="${explicitPhase}" with checkpoint status="${checkpointStatus}"`,
    );
  }
}

function alignBudgetTimingWithCheckpointStatus(
  budget: RunBudgetState,
  legacy: LegacyTimingContext,
): RunBudgetState {
  if (
    legacy.checkpointStatus === "paused" &&
    budget.timingPhase !== "paused"
  ) {
    const pausedAtMs = Math.max(
      budget.lastTimingTransitionAtMs,
      legacy.pauseAtMs ?? legacy.updatedAtMs ?? budget.lastTimingTransitionAtMs,
    );
    return transitionRunTimingPhase(budget, {
      phase: "paused",
      nowMs: pausedAtMs,
    });
  }
  if (
    (legacy.checkpointStatus === "completed" ||
      legacy.checkpointStatus === "failed") &&
    budget.timingPhase !== "completed"
  ) {
    const doneAtMs = Math.max(
      budget.lastTimingTransitionAtMs,
      legacy.updatedAtMs ?? budget.lastTimingTransitionAtMs,
    );
    return transitionRunTimingPhase(budget, {
      phase: "completed",
      nowMs: doneAtMs,
    });
  }
  return budget;
}

function normalizeBudgetField(
  rawBudget: unknown,
  checkpointStatus: RunStatus,
  checkpointPauseReason: PauseRecord | undefined,
  updatedAt: string,
  filePath: string,
): {
  readonly budget?: RunBudgetState;
  readonly pauseReason?: PauseRecord;
} {
  if (rawBudget === undefined) {
    return checkpointPauseReason !== undefined
      ? { pauseReason: checkpointPauseReason }
      : {};
  }
  const legacy = buildLegacyTimingContext(
    rawBudget,
    checkpointStatus,
    checkpointPauseReason,
    updatedAt,
  );
  const parsed = parseRawBudgetShape(rawBudget, legacy);
  if (parsed === undefined) {
    throw new CheckpointValidationError(
      filePath,
      "budget state is missing or malformed",
    );
  }
  validateBudgetTimingMatchesStatus(parsed.raw, checkpointStatus, filePath);
  const effectivePauseReason = validateLegacyBudgetPause(
    parsed.raw,
    checkpointStatus,
    checkpointPauseReason,
    filePath,
  );
  const rawNormalizedBudget: RunBudgetState = {
    limits: parsed.limits,
    startedAtMs: parsed.startedAtMs,
    ...extractNormalizedTimingFields(parsed.raw, parsed.startedAtMs, legacy),
    totalSubagentSpawns: parsed.totalSubagentSpawns,
    tickets: parsed.tickets,
  };
  const budget = alignBudgetTimingWithCheckpointStatus(
    rawNormalizedBudget,
    legacy,
  );
  return {
    budget,
    ...(effectivePauseReason !== undefined
      ? { pauseReason: effectivePauseReason }
      : {}),
  };
}

function stripNormalizedMetadataKeys(
  metadata: Record<string, unknown>,
): Readonly<Record<string, unknown>> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (
      key === "humanPause" ||
      key === "watchdogNotificationSent" ||
      key === "watchdogPauseReason"
    ) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

interface CoreCheckpointRecord {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly status: RunStatus;
  readonly leaseEpoch: number;
  readonly coordinator: CoordinatorLeaseHolder;
  readonly metadata: Record<string, unknown>;
  readonly pauseReason?: PauseRecord;
  readonly humanPause?: unknown;
  readonly watchdog?: unknown;
  readonly budget?: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function isCoreCheckpointRecord(
  raw: unknown,
  expectedRunId: string,
): raw is CoreCheckpointRecord {
  if (!isPlainRecord(raw)) {
    return false;
  }
  return (
    raw.schemaVersion === 1 &&
    raw.runId === expectedRunId &&
    VALID_RUN_STATUS_MAP.has(raw.status) &&
    isPositiveInteger(raw.leaseEpoch) &&
    isValidCoordinator(raw.coordinator) &&
    isPlainRecord(raw.metadata) &&
    hasNonEmptyStrings(raw, ["createdAt", "updatedAt"])
  );
}

function parseCoreCheckpointHeader(
  raw: unknown,
  expectedRunId: string,
  filePath: string,
): CoreCheckpointRecord {
  const invalidMsg = `missing or malformed checkpoint fields for runId "${expectedRunId}"`;
  if (!isCoreCheckpointRecord(raw, expectedRunId)) {
    throw new CheckpointValidationError(filePath, invalidMsg);
  }
  if (raw.pauseReason !== undefined && !isValidPauseRecord(raw.pauseReason)) {
    throw new CheckpointValidationError(filePath, invalidMsg);
  }
  return raw;
}

export function parseAndNormalizeCheckpoint(
  raw: unknown,
  expectedRunId: string,
  filePath: string,
): RunCheckpoint {
  const core = parseCoreCheckpointHeader(raw, expectedRunId, filePath);
  const humanPause = normalizeHumanPauseField(
    core.humanPause,
    core.metadata.humanPause,
    filePath,
  );
  const watchdog = normalizeWatchdogField(
    core.watchdog,
    core.metadata,
    filePath,
  );
  const { budget, pauseReason } = normalizeBudgetField(
    core.budget,
    core.status,
    core.pauseReason,
    core.updatedAt,
    filePath,
  );
  const cleanedMetadata = stripNormalizedMetadataKeys(core.metadata);
  return {
    schemaVersion: 1,
    runId: expectedRunId,
    status: core.status,
    leaseEpoch: core.leaseEpoch,
    coordinator: core.coordinator,
    ...(pauseReason !== undefined ? { pauseReason } : {}),
    ...(budget !== undefined ? { budget } : {}),
    ...(humanPause !== undefined ? { humanPause } : {}),
    ...(watchdog !== undefined ? { watchdog } : {}),
    metadata: cleanedMetadata,
    createdAt: core.createdAt,
    updatedAt: core.updatedAt,
  };
}
