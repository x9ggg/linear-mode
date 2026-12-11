import { isNonEmptyString } from "../domain/guards.ts";
import { escapeRegExp } from "../domain/text-scan.ts";
import type { AgentLifecycleState } from "../domain/types.ts";
import {
  BUS_FRAMING_HEADER_PATTERN,
  HC_CLOSE_ONLY_PATTERN,
  HC_OPEN_ONLY_PATTERN,
} from "./internal/patmat-framing.ts";
import {
  type AgentHandle,
  type AgentSession,
  type AgentWaitOptions,
  type AgentWaitResult,
  type AskReceipt,
  type AskRequest,
  type BusQueryPort,
  type EnvPatch,
  type HerdrPatmatTransport,
  type NotificationPayload,
  type NotificationResult,
  type NotificationSound,
  type ReadinessResult,
  type ReadPaneOptions,
  type ReadPaneResult,
  type ReclaimRequest,
  type ReclaimResult,
  type RosterEntry,
  type RosterEntryLookupResult,
  type RosterResult,
  type SessionReclaimOptions,
  type SpawnAgentFailure,
  type SpawnAgentRequest,
  type SpawnAgentResult,
  type TellReceipt,
  type TellRequest,
  TransportValidationError,
  type WithAgentOptions,
  type WithAgentResult,
} from "./types.ts";

export const DEFAULT_CLEANUP_TIMEOUT_MS = 3_000;

export function optionalField<K extends string, V>(
  key: K,
  value: V | undefined,
): Partial<Record<K, V>> {
  const result: Partial<Record<K, V>> = {};
  if (value !== undefined) {
    result[key] = value;
  }
  return result;
}

export function nonEmptyOrUndefined(value: string | undefined): string | undefined {
  return isNonEmptyString(value) ? value : undefined;
}

export function hasNonEmptyEnvPatch(env: EnvPatch | undefined): env is EnvPatch {
  if (env === undefined) {
    return false;
  }
  const unsetCount = env.unset?.length ?? 0;
  const setCount = env.set !== undefined ? Object.keys(env.set).length : 0;
  return unsetCount > 0 || setCount > 0;
}

export type DriverSpawnResult =
  | { readonly ok: true; readonly handle: AgentHandle }
  | SpawnAgentFailure;

export type DriverWaitResult =
  | {
      readonly ok: true;
      readonly state: AgentLifecycleState;
      readonly reply?: string;
    }
  | { readonly ok: false; readonly timedOut: boolean; readonly message: string };

export type DriverDismissResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly timedOut: boolean;
      readonly message: string;
      readonly stillWorkingHint?: boolean;
    };

export type DriverClosePaneResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly timedOut: boolean; readonly message: string };

export interface TransportDriver {
  checkReady(): Promise<ReadinessResult>;
  listRoster(): Promise<RosterResult>;
  readPaneRaw(paneId: string, options: ReadPaneOptions): Promise<ReadPaneResult>;
  notify(payload: NotificationPayload): Promise<NotificationResult>;
  spawnRaw(request: SpawnAgentRequest): Promise<DriverSpawnResult>;
  askRaw(handle: AgentHandle, request: AskRequest): Promise<AskReceipt>;
  tellRaw(handle: AgentHandle, request: TellRequest): Promise<TellReceipt>;
  waitRaw(
    handle: AgentHandle,
    states: readonly AgentLifecycleState[],
    timeoutMs: number,
  ): Promise<DriverWaitResult>;
  dismissRaw(
    target: { readonly fullName: string; readonly callerPaneId?: string },
    options: { readonly force: boolean; readonly timeoutMs: number },
  ): Promise<DriverDismissResult>;
  closePaneRaw(paneId: string, timeoutMs: number): Promise<DriverClosePaneResult>;
}

interface SentMessageRecord {
  readonly subject?: string;
  readonly body: string;
}

const VALID_LIFECYCLE_STATES: ReadonlySet<string> = new Set([
  "idle",
  "working",
  "blocked",
  "done",
  "unknown",
]);

const VALID_SOUNDS: ReadonlySet<NotificationSound> = new Set([
  "none",
  "done",
  "request",
]);

const ACTIVE_WAIT_STATES: readonly AgentLifecycleState[] = [
  "working",
  "done",
  "blocked",
];
const ACTIVE_SUCCESS_STATES: ReadonlySet<AgentLifecycleState> = new Set([
  "working",
  "done",
]);

const SETTLED_WAIT_STATES: readonly AgentLifecycleState[] = [
  "done",
  "idle",
  "blocked",
];
const SETTLED_SUCCESS_STATES: ReadonlySet<AgentLifecycleState> = new Set([
  "done",
  "idle",
]);

const ANSI_CSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_PATTERN = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const SUBJECT_PREFIX_PATTERN = /^subject:\s*/i;

function assertNonEmpty(value: unknown, field: string): void {
  if (!isNonEmptyString(value)) {
    throw new TransportValidationError(`${field} must be a non-empty string`);
  }
}

function assertPositiveFinite(value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new TransportValidationError(
      `${field} must be a finite positive number`,
    );
  }
}

function assertOptionalPositiveFinite(value: unknown, field: string): void {
  if (value !== undefined) {
    assertPositiveFinite(value, field);
  }
}

function assertOptionalPositiveSafeInt(value: unknown, field: string): void {
  if (
    value !== undefined &&
    (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
  ) {
    throw new TransportValidationError(
      `${field} must be a positive safe integer`,
    );
  }
}

function validateEnvKey(key: unknown, source: string): string {
  if (
    typeof key !== "string" ||
    key.trim() === "" ||
    key !== key.trim() ||
    key.includes("=") ||
    key.includes("\0")
  ) {
    throw new TransportValidationError(
      `${source} key "${String(key)}" must be non-empty trimmed without '=' or NUL`,
    );
  }
  return key;
}

function validateEnvPatch(env: EnvPatch | undefined): void {
  if (env === undefined) {
    return;
  }
  const unsetKeys = new Set<string>();
  for (const rawKey of env.unset ?? []) {
    unsetKeys.add(validateEnvKey(rawKey, "env.unset"));
  }
  for (const [rawKey, value] of Object.entries(env.set ?? {})) {
    const key = validateEnvKey(rawKey, "env.set");
    if (unsetKeys.has(key)) {
      throw new TransportValidationError(
        `env key "${key}" cannot appear in both env.unset and env.set`,
      );
    }
    if (typeof value !== "string" || value.includes("\0")) {
      throw new TransportValidationError(
        `env.set["${key}"] must be a string without NUL characters`,
      );
    }
  }
}

function validateSpawnRequest(request: SpawnAgentRequest): void {
  assertNonEmpty(request.cli, "spawn.cli");
  assertNonEmpty(request.name, "spawn.name");
  assertNonEmpty(request.fullName, "spawn.fullName");
  assertNonEmpty(request.role, "spawn.role");
  assertNonEmpty(request.cwd, "spawn.cwd");
  assertOptionalPositiveFinite(request.timeoutMs, "spawn.timeoutMs");
  validateEnvPatch(request.env);
}

function validateWithAgentOptions(options: WithAgentOptions | undefined): void {
  if (options === undefined) {
    return;
  }
  assertOptionalPositiveFinite(options.spawnTimeoutMs, "withAgent.spawnTimeoutMs");
  assertOptionalPositiveFinite(
    options.reclaimTimeoutMs,
    "withAgent.reclaimTimeoutMs",
  );
}

function validateNotifyPayload(payload: NotificationPayload): void {
  assertNonEmpty(payload.title, "notify.title");
  if (payload.sound !== undefined && !VALID_SOUNDS.has(payload.sound)) {
    throw new TransportValidationError(
      `notify.sound must be one of none, done, request`,
    );
  }
}

function validateReclaimRequest(request: ReclaimRequest): void {
  if (!isNonEmptyString(request.fullName) && !isNonEmptyString(request.paneId)) {
    throw new TransportValidationError(
      "reclaim requires at least one of fullName or paneId",
    );
  }
  assertOptionalPositiveFinite(request.timeoutMs, "reclaim.timeoutMs");
}

function validateReadPaneArgs(
  paneId: string,
  options: ReadPaneOptions | undefined,
): void {
  assertNonEmpty(paneId, "readPane.paneId");
  assertOptionalPositiveSafeInt(options?.lines, "readPane.lines");
  assertOptionalPositiveFinite(options?.timeoutMs, "readPane.timeoutMs");
}

function isAgentLifecycleState(value: unknown): value is AgentLifecycleState {
  return typeof value === "string" && VALID_LIFECYCLE_STATES.has(value);
}

function resolveWaitTarget(options: AgentWaitOptions): {
  readonly driverStates: readonly AgentLifecycleState[];
  readonly successStates: ReadonlySet<AgentLifecycleState>;
} {
  assertPositiveFinite(options.timeoutMs, "wait.timeoutMs");
  if (options.until === "active") {
    return {
      driverStates: ACTIVE_WAIT_STATES,
      successStates: ACTIVE_SUCCESS_STATES,
    };
  }
  if (options.until === "settled") {
    return {
      driverStates: SETTLED_WAIT_STATES,
      successStates: SETTLED_SUCCESS_STATES,
    };
  }
  if (!Array.isArray(options.until) || options.until.length === 0) {
    throw new TransportValidationError(
      "wait.until must be 'active', 'settled', or a non-empty state array",
    );
  }
  for (const state of options.until) {
    if (!isAgentLifecycleState(state)) {
      throw new TransportValidationError(
        `Invalid wait.until lifecycle state: ${String(state)}`,
      );
    }
  }
  const uniqueStates = [...new Set(options.until)];
  return {
    driverStates: uniqueStates,
    successStates: new Set(uniqueStates),
  };
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_CSI_PATTERN, "").replace(ANSI_OSC_PATTERN, "");
}

function stripSentBodyEcho(text: string, body: string): string {
  const trimmed = body.trim();
  if (trimmed === "") {
    return text;
  }
  const tokenPattern = trimmed.split(/\s+/).map(escapeRegExp).join("(?:\\s|>)+");
  const echoRegex = new RegExp(
    `(?:^|\\r?\\n)[ \\t>$#]*${tokenPattern}(?=[ \\t]*(?:\\r?\\n|$))`,
    "g",
  );
  return text.replace(echoRegex, "");
}

function collectTrimmedSubjects(
  sentHistory: readonly SentMessageRecord[],
): readonly string[] {
  const subjects = new Set<string>();
  for (const entry of sentHistory) {
    if (isNonEmptyString(entry.subject)) {
      subjects.add(entry.subject.trim());
    }
  }
  return [...subjects];
}

function matchesExplicitSubjectHeader(
  trimmedLine: string,
  subject: string,
): boolean {
  if (
    trimmedLine === subject ||
    trimmedLine === `subject=${JSON.stringify(subject)}` ||
    trimmedLine === `subject="${subject}"`
  ) {
    return true;
  }
  if (!SUBJECT_PREFIX_PATTERN.test(trimmedLine)) {
    return false;
  }
  return trimmedLine.replace(SUBJECT_PREFIX_PATTERN, "").trim() === subject;
}

function isEchoHeaderLine(
  trimmedLine: string,
  subjects: readonly string[],
): boolean {
  if (
    BUS_FRAMING_HEADER_PATTERN.test(trimmedLine) ||
    HC_OPEN_ONLY_PATTERN.test(trimmedLine) ||
    HC_CLOSE_ONLY_PATTERN.test(trimmedLine)
  ) {
    return true;
  }
  return subjects.some((subject) =>
    matchesExplicitSubjectHeader(trimmedLine, subject),
  );
}

function stripAnsiAndSessionEcho(
  rawText: string,
  sentHistory: readonly SentMessageRecord[],
): string {
  let cleaned = stripAnsi(rawText);
  for (const entry of sentHistory) {
    cleaned = stripSentBodyEcho(cleaned, entry.body);
  }
  const subjects = collectTrimmedSubjects(sentHistory);
  return cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !isEchoHeaderLine(line, subjects))
    .join("\n");
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveDismissTarget(request: ReclaimRequest): {
  readonly fullName: string;
  readonly callerPaneId?: string;
} {
  return {
    fullName: request.fullName ?? "",
    ...(isNonEmptyString(request.callerPaneId)
      ? { callerPaneId: request.callerPaneId }
      : {}),
  };
}

async function attemptPatmatDismiss(
  driver: TransportDriver,
  request: ReclaimRequest,
  timeoutMs: number,
): Promise<
  | { readonly ok: true; readonly method: "patmat_dismiss" | "patmat_dismiss_force" }
  | { readonly ok: false; readonly timedOut: boolean; readonly message: string }
> {
  const target = resolveDismissTarget(request);
  const first = await driver.dismissRaw(target, { force: false, timeoutMs });
  if (first.ok) {
    return { ok: true, method: "patmat_dismiss" };
  }
  if (first.stillWorkingHint !== true) {
    return first;
  }
  const forced = await driver.dismissRaw(target, { force: true, timeoutMs });
  if (forced.ok) {
    return { ok: true, method: "patmat_dismiss_force" };
  }
  return forced;
}

async function reclaimViaPaneClose(
  driver: TransportDriver,
  paneId: string,
  timeoutMs: number,
  dismissError: string | undefined,
): Promise<ReclaimResult> {
  const closed = await driver.closePaneRaw(paneId, timeoutMs);
  if (closed.ok) {
    return {
      ok: true,
      method: "herdr_pane_close",
      ...optionalField("dismissError", dismissError),
    };
  }
  return {
    ok: false,
    timedOut: closed.timedOut,
    reason: closed.message,
    ...optionalField("dismissError", dismissError),
  };
}

function matchesRosterEntryByFullName(
  entry: RosterEntry,
  fullName: string,
): boolean {
  if (!isNonEmptyString(entry.paneId)) {
    return false;
  }
  const names = [entry.tokens?.name, entry.fullName, entry.name, entry.agentId];
  return names.some((candidate) => candidate === fullName);
}

async function resolveFallbackPaneId(
  driver: TransportDriver,
  request: ReclaimRequest,
): Promise<string | undefined> {
  if (isNonEmptyString(request.paneId)) {
    return request.paneId;
  }
  const fullName = request.fullName;
  if (!isNonEmptyString(fullName)) {
    return undefined;
  }
  const roster = await driver.listRoster();
  if (!roster.ok) {
    return undefined;
  }
  return roster.entries.find((entry) =>
    matchesRosterEntryByFullName(entry, fullName),
  )?.paneId;
}

async function executeThreeTierReclaim(
  driver: TransportDriver,
  request: ReclaimRequest,
): Promise<ReclaimResult> {
  const timeoutMs = request.timeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  let dismissError: string | undefined;
  let dismissTimedOut = false;

  if (isNonEmptyString(request.fullName)) {
    const dismissed = await attemptPatmatDismiss(driver, request, timeoutMs);
    if (dismissed.ok) {
      return dismissed;
    }
    dismissError = dismissed.message;
    dismissTimedOut = dismissed.timedOut;
  }

  const fallbackPaneId = await resolveFallbackPaneId(driver, request);
  if (fallbackPaneId !== undefined) {
    return reclaimViaPaneClose(driver, fallbackPaneId, timeoutMs, dismissError);
  }

  return {
    ok: false,
    timedOut: dismissTimedOut,
    reason: dismissError ?? "Missing fullName and paneId for reclaim",
    ...optionalField("dismissError", dismissError),
  };
}

function matchesSessionHandle(entry: RosterEntry, handle: AgentHandle): boolean {
  if (isNonEmptyString(handle.paneId) && entry.paneId === handle.paneId) {
    return true;
  }
  const candidates = [
    entry.tokens?.short,
    entry.tokens?.name,
    entry.fullName,
    entry.name,
  ];
  if (candidates.some((val) => val === handle.fullName)) {
    return true;
  }
  return isNonEmptyString(handle.agentId) && entry.agentId === handle.agentId;
}

function toWaitResult(
  raw: DriverWaitResult,
  successStates: ReadonlySet<AgentLifecycleState>,
  sentHistory: readonly SentMessageRecord[],
): AgentWaitResult {
  if (!raw.ok) {
    return {
      ok: false,
      state: "unknown",
      satisfied: false,
      blocked: false,
      timedOut: raw.timedOut,
      message: raw.message,
    };
  }
  const reply =
    raw.reply !== undefined
      ? stripAnsiAndSessionEcho(raw.reply, sentHistory)
      : "";
  return {
    ok: true,
    state: raw.state,
    satisfied: successStates.has(raw.state),
    blocked: raw.state === "blocked",
    timedOut: false,
    ...(reply !== "" ? { reply } : {}),
  };
}

function buildSessionReclaimRequest(
  handle: AgentHandle,
  options: SessionReclaimOptions | undefined,
): ReclaimRequest {
  const callerPaneId =
    nonEmptyOrUndefined(options?.callerPaneId) ??
    nonEmptyOrUndefined(handle.creatorPaneId);
  return {
    ...optionalField("fullName", nonEmptyOrUndefined(handle.fullName)),
    ...optionalField("paneId", nonEmptyOrUndefined(handle.paneId)),
    ...optionalField("callerPaneId", callerPaneId),
    ...optionalField("timeoutMs", options?.timeoutMs),
  };
}

function createAgentSession(
  driver: TransportDriver,
  handle: AgentHandle,
): AgentSession {
  const sentHistory: SentMessageRecord[] = [];
  let reclaimed = false;
  let inFlightReclaim: Promise<ReclaimResult> | undefined;

  const session: AgentSession = {
    handle,
    async ask(request: AskRequest): Promise<AskReceipt> {
      assertNonEmpty(request.subject, "ask.subject");
      assertNonEmpty(request.body, "ask.body");
      assertOptionalPositiveFinite(request.timeoutMs, "ask.timeoutMs");
      sentHistory.push({ subject: request.subject, body: request.body });
      return driver.askRaw(handle, request);
    },
    async tell(request: TellRequest): Promise<TellReceipt> {
      assertNonEmpty(request.body, "tell.body");
      assertOptionalPositiveFinite(request.timeoutMs, "tell.timeoutMs");
      sentHistory.push({ body: request.body });
      return driver.tellRaw(handle, request);
    },
    async wait(options: AgentWaitOptions): Promise<AgentWaitResult> {
      const { driverStates, successStates } = resolveWaitTarget(options);
      const raw = await driver.waitRaw(handle, driverStates, options.timeoutMs);
      return toWaitResult(raw, successStates, sentHistory);
    },
    async readOutput(options: ReadPaneOptions = {}): Promise<ReadPaneResult> {
      validateReadPaneArgs(handle.paneId, options);
      const res = await driver.readPaneRaw(handle.paneId, options);
      if (!res.ok) {
        return res;
      }
      return {
        ok: true,
        text: stripAnsiAndSessionEcho(res.text, sentHistory),
      };
    },
    async rosterEntry(): Promise<RosterEntryLookupResult> {
      const res = await driver.listRoster();
      if (!res.ok) {
        return res;
      }
      return {
        ok: true,
        entry: res.entries.find((item) => matchesSessionHandle(item, handle)),
      };
    },
    async reclaim(options?: SessionReclaimOptions): Promise<ReclaimResult> {
      assertOptionalPositiveFinite(options?.timeoutMs, "reclaim.timeoutMs");
      if (reclaimed) {
        return { ok: true, method: "already_reclaimed" };
      }
      if (inFlightReclaim !== undefined) {
        return inFlightReclaim;
      }
      const req = buildSessionReclaimRequest(handle, options);
      const pending = executeThreeTierReclaim(driver, req).then((res) => {
        if (res.ok) {
          reclaimed = true;
        }
        inFlightReclaim = undefined;
        return res;
      });
      inFlightReclaim = pending;
      return pending;
    },
  };

  return session;
}

async function invokeOnReclaimSafe(
  onReclaim: ((result: ReclaimResult) => Promise<void> | void) | undefined,
  result: ReclaimResult,
): Promise<void> {
  if (onReclaim === undefined) {
    return;
  }
  try {
    await onReclaim(result);
  } catch {
    // Cleanup callbacks must never mask run() results or errors.
  }
}

async function raceReclaimWithTimeout(
  session: AgentSession,
  reclaimTimeoutMs: number | undefined,
): Promise<ReclaimResult> {
  const reclaimOpts =
    reclaimTimeoutMs !== undefined ? { timeoutMs: reclaimTimeoutMs } : undefined;
  let pending: Promise<ReclaimResult>;
  try {
    pending = session.reclaim(reclaimOpts);
  } catch (error) {
    return { ok: false, timedOut: false, reason: formatErrorMessage(error) };
  }
  pending.catch(() => {});

  if (reclaimTimeoutMs === undefined) {
    try {
      return await pending;
    } catch (error) {
      return { ok: false, timedOut: false, reason: formatErrorMessage(error) };
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<ReclaimResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({
        ok: false,
        timedOut: true,
        reason: `Agent reclaim timed out after ${reclaimTimeoutMs}ms`,
      });
    }, reclaimTimeoutMs);
  });

  try {
    return await Promise.race([pending, timeoutPromise]);
  } catch (error) {
    return { ok: false, timedOut: false, reason: formatErrorMessage(error) };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function runBoundedReclaim(
  session: AgentSession,
  reclaimTimeoutMs: number | undefined,
  onReclaim: ((result: ReclaimResult) => Promise<void> | void) | undefined,
): Promise<ReclaimResult> {
  const result = await raceReclaimWithTimeout(session, reclaimTimeoutMs);
  await invokeOnReclaimSafe(onReclaim, result);
  return result;
}

function scheduleLateSpawnCleanup(
  spawnPromise: Promise<SpawnAgentResult>,
  reclaimTimeoutMs: number | undefined,
  onReclaim: ((result: ReclaimResult) => Promise<void> | void) | undefined,
): void {
  const cleanupTimeout = reclaimTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  void spawnPromise.then(
    (lateResult) => {
      if (lateResult.ok) {
        return runBoundedReclaim(lateResult.session, cleanupTimeout, onReclaim);
      }
      return undefined;
    },
    () => undefined,
  );
}

async function raceSpawnWithTimeout(
  spawnPromise: Promise<SpawnAgentResult>,
  spawnTimeoutMs: number,
  reclaimTimeoutMs: number | undefined,
  onReclaim: ((result: ReclaimResult) => Promise<void> | void) | undefined,
): Promise<SpawnAgentResult> {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const racedSpawn = spawnPromise.then((res) => {
    settled = true;
    return res;
  });
  const timeoutOutcome = new Promise<SpawnAgentResult>((resolve) => {
    timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      racedSpawn.catch(() => {});
      scheduleLateSpawnCleanup(spawnPromise, reclaimTimeoutMs, onReclaim);
      resolve({
        ok: false,
        code: "timeout",
        timedOut: true,
        message: `Agent spawn timed out after ${spawnTimeoutMs}ms`,
      });
    }, spawnTimeoutMs);
  });

  try {
    return await Promise.race([racedSpawn, timeoutOutcome]);
  } finally {
    clearTimeout(timer);
  }
}

async function spawnWithBoundedTimeout(
  driver: TransportDriver,
  request: SpawnAgentRequest,
  options?: WithAgentOptions,
): Promise<SpawnAgentResult> {
  const spawnTimeoutMs = options?.spawnTimeoutMs ?? request.timeoutMs;
  const effectiveRequest: SpawnAgentRequest =
    request.timeoutMs !== undefined || spawnTimeoutMs === undefined
      ? request
      : { ...request, timeoutMs: spawnTimeoutMs };
  const spawnPromise = Promise.resolve()
    .then(() => driver.spawnRaw(effectiveRequest))
    .then(
      (res): SpawnAgentResult =>
        res.ok
          ? { ok: true, session: createAgentSession(driver, res.handle) }
          : res,
    );
  if (spawnTimeoutMs === undefined) {
    return spawnPromise;
  }
  return raceSpawnWithTimeout(
    spawnPromise,
    spawnTimeoutMs,
    options?.reclaimTimeoutMs,
    options?.onReclaim,
  );
}

export function createTransportFromDriver(
  driver: TransportDriver,
): HerdrPatmatTransport {
  const spawn = async (request: SpawnAgentRequest): Promise<SpawnAgentResult> => {
    validateSpawnRequest(request);
    return spawnWithBoundedTimeout(driver, request);
  };

  const busPort: BusQueryPort = {
    checkReady: () => driver.checkReady(),
    roster: () => driver.listRoster(),
    readPane: async (paneId, options = {}) => {
      validateReadPaneArgs(paneId, options);
      const res = await driver.readPaneRaw(paneId, options);
      return res.ok ? { ok: true, text: stripAnsi(res.text) } : res;
    },
  };

  return {
    ...busPort,
    notify: async (payload) => {
      validateNotifyPayload(payload);
      return driver.notify(payload);
    },
    reclaim: async (request) => {
      validateReclaimRequest(request);
      return executeThreeTierReclaim(driver, request);
    },
    spawn,
    withAgent: async <T>(
      request: SpawnAgentRequest,
      run: (session: AgentSession) => Promise<T> | T,
      options?: WithAgentOptions,
    ): Promise<WithAgentResult<T>> => {
      validateSpawnRequest(request);
      validateWithAgentOptions(options);
      const spawnRes = await spawnWithBoundedTimeout(driver, request, options);
      if (!spawnRes.ok) {
        return { ok: false, stage: "spawn", error: spawnRes };
      }
      let value: T;
      let reclaim: ReclaimResult;
      try {
        value = await run(spawnRes.session);
      } finally {
        reclaim = await runBoundedReclaim(
          spawnRes.session,
          options?.reclaimTimeoutMs,
          options?.onReclaim,
        );
      }
      return {
        ok: true,
        value,
        handle: spawnRes.session.handle,
        reclaim,
      };
    },
  };
}
