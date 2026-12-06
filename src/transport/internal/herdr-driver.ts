import {
  buildCommandOptions,
  createSpawnLiveRunner,
  DEFAULT_LIVE_COMMAND_TIMEOUT_MS,
  type LiveCommandOptions,
  type LiveCommandResult,
  type LiveCommandRunner,
  summarizeCommandFailure,
} from "../../adapters/live/runner.ts";
import { isNonEmptyString, parseJsonSafe } from "../../domain/guards.ts";
import type { AgentLifecycleState } from "../../domain/types.ts";
import { redactSensitiveText } from "../../ledger/redaction.ts";
import {
  createTransportFromDriver,
  DEFAULT_CLEANUP_TIMEOUT_MS,
  type DriverClosePaneResult,
  type DriverDismissResult,
  type DriverSpawnResult,
  type DriverWaitResult,
  hasNonEmptyEnvPatch,
  optionalField,
  type TransportDriver,
} from "../driver.ts";
import type {
  AgentHandle,
  AskReceipt,
  AskRequest,
  EnvPatch,
  HerdrPatmatTransport,
  NotificationPayload,
  NotificationResult,
  ReadinessResult,
  ReadPaneOptions,
  ReadPaneResult,
  RosterEntry,
  RosterResult,
  SpawnAgentRequest,
  TellReceipt,
  TellRequest,
} from "../types.ts";
import {
  findRosterEntry,
  isHerdrWaitTimedOut,
  isStillWorkingDismissOutput,
  isValidRosterPayload,
  parseAgentWaitPayload,
  parseHerdrTabCreateIds,
  parseRosterEntries,
  parseSpawnOutputFields,
} from "./herdr-parse.ts";

const DEFAULT_PANE_READ_TIMEOUT_MS = 2_000;
const WAIT_PROCESS_GRACE_MS = 1_000;
const MAX_HERDR_AGENT_START_TIMEOUT_MS = 300_000;
const OMITTED_MODEL_FLAGS = new Set<string>(["auto", "inherit-parent"]);

interface HerdrDriverRuntime {
  readonly runner: LiveCommandRunner;
  readonly baseOpts: LiveCommandOptions;
  readonly defaultTimeoutMs: number;
  readonly cleanupTimeoutMs: number;
}

function runCommandSafe(
  runner: LiveCommandRunner,
  command: string,
  args: readonly string[],
  options: LiveCommandOptions,
): LiveCommandResult {
  try {
    return runner(command, args, options);
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: redactSensitiveText(rawMsg),
      timedOut: false,
    };
  }
}

function checkReadySync(runtime: HerdrDriverRuntime): ReadinessResult {
  const herdrStatus = runCommandSafe(
    runtime.runner,
    "herdr",
    ["status"],
    runtime.baseOpts,
  );
  if (!herdrStatus.ok) {
    return {
      ok: false,
      code: "herdr_unavailable",
      timedOut: isHerdrWaitTimedOut(herdrStatus),
      message: `herdr unavailable: ${summarizeCommandFailure(herdrStatus)}`,
    };
  }
  const patmatWho = runCommandSafe(
    runtime.runner,
    "patmat",
    ["who", "--json"],
    runtime.baseOpts,
  );
  if (!patmatWho.ok) {
    return {
      ok: false,
      code: "patmat_unavailable",
      timedOut: isHerdrWaitTimedOut(patmatWho),
      message: `patmat unavailable: ${summarizeCommandFailure(patmatWho)}`,
    };
  }
  const parsed = parseJsonSafe(patmatWho.stdout);
  if (!parsed.ok || !isValidRosterPayload(parsed.value)) {
    return {
      ok: false,
      code: "invalid_roster",
      timedOut: false,
      message: "patmat who --json returned invalid JSON",
    };
  }
  return { ok: true };
}

function listRosterSync(runtime: HerdrDriverRuntime): RosterResult {
  const res = runCommandSafe(
    runtime.runner,
    "patmat",
    ["who", "--json"],
    runtime.baseOpts,
  );
  if (!res.ok) {
    return {
      ok: false,
      timedOut: isHerdrWaitTimedOut(res),
      message: `patmat who failed: ${summarizeCommandFailure(res)}`,
    };
  }
  const parsed = parseJsonSafe(res.stdout);
  if (!parsed.ok || !isValidRosterPayload(parsed.value)) {
    return {
      ok: false,
      timedOut: false,
      message: "patmat who --json returned invalid JSON",
    };
  }
  return { ok: true, entries: parseRosterEntries(parsed.value) };
}

function readPaneSync(
  paneId: string,
  options: ReadPaneOptions,
  runtime: HerdrDriverRuntime,
): ReadPaneResult {
  const timeoutMs =
    options.timeoutMs ??
    Math.min(DEFAULT_PANE_READ_TIMEOUT_MS, runtime.defaultTimeoutMs);
  const args = [
    "pane",
    "read",
    paneId,
    ...(options.lines !== undefined ? ["--lines", String(options.lines)] : []),
  ];
  const res = runCommandSafe(runtime.runner, "herdr", args, {
    ...runtime.baseOpts,
    timeoutMs,
  });
  if (!res.ok) {
    return {
      ok: false,
      timedOut: isHerdrWaitTimedOut(res),
      message: summarizeCommandFailure(res),
    };
  }
  return { ok: true, text: res.stdout };
}

function notifySync(
  payload: NotificationPayload,
  runtime: HerdrDriverRuntime,
): NotificationResult {
  const args = [
    "notification",
    "show",
    payload.title,
    ...(payload.body !== undefined ? ["--body", payload.body] : []),
    ...(payload.sound !== undefined ? ["--sound", payload.sound] : []),
  ];
  const res = runCommandSafe(
    runtime.runner,
    "herdr",
    args,
    runtime.baseOpts,
  );
  if (!res.ok) {
    return {
      ok: false,
      timedOut: isHerdrWaitTimedOut(res),
      message: summarizeCommandFailure(res),
    };
  }
  return { ok: true };
}

function buildTrailingCliArgs(request: SpawnAgentRequest): readonly string[] {
  const trimmedModel = request.model !== undefined ? request.model.trim() : "";
  const modelArgs =
    trimmedModel !== "" && !OMITTED_MODEL_FLAGS.has(trimmedModel.toLowerCase())
      ? ["--model", trimmedModel]
      : [];
  return [...modelArgs, ...(request.args ?? [])];
}

function buildEnvFlags(env: EnvPatch): readonly string[] {
  const flags: string[] = [];
  for (const key of env.unset ?? []) {
    flags.push("--env", `${key}=`);
  }
  for (const [key, val] of Object.entries(env.set ?? {})) {
    flags.push("--env", `${key}=${val}`);
  }
  return flags;
}

function lookupPostSpawnRosterMatch(
  runtime: HerdrDriverRuntime,
  candidates: ReadonlySet<string>,
):
  | { readonly entry: RosterEntry; readonly fullName: string | undefined }
  | undefined {
  const postWho = runCommandSafe(
    runtime.runner,
    "patmat",
    ["who", "--json"],
    runtime.baseOpts,
  );
  if (!postWho.ok) {
    return undefined;
  }
  const parsed = parseJsonSafe(postWho.stdout);
  return parsed.ok ? findRosterEntry(parsed.value, candidates) : undefined;
}

function firstDefined(
  a: string | undefined,
  b: string | undefined,
  fallback: string,
): string {
  return a ?? b ?? fallback;
}

function mergePathAHandleFields(
  request: SpawnAgentRequest,
  parsed: ReturnType<typeof parseSpawnOutputFields>,
  rosterMatch:
    | { readonly entry: RosterEntry; readonly fullName: string | undefined }
    | undefined,
): AgentHandle {
  const entry = rosterMatch?.entry;
  const fullName = firstDefined(
    parsed.fullName,
    rosterMatch?.fullName,
    request.fullName,
  );
  const agentId = firstDefined(parsed.agentId, entry?.agentId, fullName);
  const paneId = firstDefined(parsed.paneId, entry?.paneId, "");
  const creatorPaneId = firstDefined(
    request.creatorPaneId,
    entry?.parentPaneId,
    "",
  );
  return { agentId, fullName, paneId, creatorPaneId };
}

function resolvePathAHandle(
  request: SpawnAgentRequest,
  spawnStdout: string,
  runtime: HerdrDriverRuntime,
): AgentHandle {
  const parsed = parseSpawnOutputFields(spawnStdout);
  if (parsed.paneId !== undefined) {
    return mergePathAHandleFields(request, parsed, undefined);
  }
  const initialName = parsed.fullName ?? request.fullName;
  const fullNameCandidates = new Set([initialName, request.fullName]);
  const rosterMatch =
    lookupPostSpawnRosterMatch(runtime, fullNameCandidates) ??
    (!fullNameCandidates.has(request.name)
      ? lookupPostSpawnRosterMatch(runtime, new Set([request.name]))
      : undefined);
  return mergePathAHandleFields(request, parsed, rosterMatch);
}

function spawnPathA(
  request: SpawnAgentRequest,
  trailingArgs: readonly string[],
  runtime: HerdrDriverRuntime,
): DriverSpawnResult {
  const baseArgs = [
    "spawn",
    request.cli,
    "--name",
    request.name,
    "--full-name",
    request.fullName,
    "--role",
    request.role,
    "--cwd",
    request.cwd,
  ];
  const args =
    trailingArgs.length > 0 ? [...baseArgs, "--", ...trailingArgs] : baseArgs;
  const spawnOpts: LiveCommandOptions = {
    ...runtime.baseOpts,
    cwd: request.cwd,
    ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
  };
  const spawnRes = runCommandSafe(runtime.runner, "patmat", args, spawnOpts);
  if (!spawnRes.ok) {
    const timedOut = isHerdrWaitTimedOut(spawnRes);
    return {
      ok: false,
      code: timedOut ? "timeout" : "spawn_failed",
      timedOut,
      message: `patmat spawn failed: ${summarizeCommandFailure(spawnRes)}`,
    };
  }
  return {
    ok: true,
    handle: resolvePathAHandle(request, spawnRes.stdout, runtime),
  };
}

function closePaneSync(
  paneId: string,
  timeoutMs: number,
  runtime: HerdrDriverRuntime,
): DriverClosePaneResult {
  const boundedTimeout = Math.min(timeoutMs, runtime.defaultTimeoutMs);
  const res = runCommandSafe(
    runtime.runner,
    "herdr",
    ["pane", "close", paneId],
    { ...runtime.baseOpts, timeoutMs: boundedTimeout },
  );
  if (res.ok) {
    return { ok: true };
  }
  return {
    ok: false,
    timedOut: isHerdrWaitTimedOut(res),
    message: `herdr pane close "${paneId}" failed: ${summarizeCommandFailure(res)}`,
  };
}

function buildStep2Failure(
  paneId: string,
  startRes: LiveCommandResult,
  timedOut: boolean,
  blocked: boolean,
  runtime: HerdrDriverRuntime,
): DriverSpawnResult {
  const rollback = closePaneSync(paneId, runtime.cleanupTimeoutMs, runtime);
  const baseMessage = timedOut
    ? "herdr agent start timed out"
    : blocked
      ? "herdr agent start reported blocked state"
      : `herdr agent start failed: ${summarizeCommandFailure(startRes)}`;
  const message = rollback.ok
    ? baseMessage
    : `${baseMessage}; rollback failed: ${rollback.message}`;
  return {
    ok: false,
    code: timedOut ? "timeout" : "spawn_failed",
    timedOut,
    message,
  };
}

function clampAgentStartTimeout(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) {
    return undefined;
  }
  return Math.min(
    MAX_HERDR_AGENT_START_TIMEOUT_MS,
    Math.max(1, Math.round(timeoutMs)),
  );
}

function buildAgentStartArgs(
  request: SpawnAgentRequest,
  paneId: string,
  clampedStartMs: number | undefined,
  trailingArgs: readonly string[],
): readonly string[] {
  const timeoutFlags =
    clampedStartMs !== undefined ? ["--timeout", String(clampedStartMs)] : [];
  const baseArgs = [
    "agent",
    "start",
    request.fullName,
    "--kind",
    request.cli,
    "--pane",
    paneId,
    ...timeoutFlags,
  ];
  return trailingArgs.length > 0 ? [...baseArgs, "--", ...trailingArgs] : baseArgs;
}

function startAgentInPane(
  request: SpawnAgentRequest,
  paneId: string,
  trailingArgs: readonly string[],
  runtime: HerdrDriverRuntime,
): DriverSpawnResult {
  const clampedStartMs = clampAgentStartTimeout(request.timeoutMs);
  const args = buildAgentStartArgs(request, paneId, clampedStartMs, trailingArgs);
  const startOpts: LiveCommandOptions = {
    ...runtime.baseOpts,
    ...optionalField(
      "timeoutMs",
      clampedStartMs !== undefined
        ? clampedStartMs + WAIT_PROCESS_GRACE_MS
        : undefined,
    ),
  };
  const startRes = runCommandSafe(runtime.runner, "herdr", args, startOpts);
  const timedOut = isHerdrWaitTimedOut(startRes);
  const waitPayload = parseAgentWaitPayload(startRes.stdout);
  const blocked = waitPayload.state === "blocked";
  if (!startRes.ok || timedOut || blocked) {
    return buildStep2Failure(paneId, startRes, timedOut, blocked, runtime);
  }
  const parsed = parseSpawnOutputFields(startRes.stdout);
  const fullName = parsed.fullName ?? request.fullName;
  return {
    ok: true,
    handle: {
      agentId: parsed.agentId ?? fullName,
      fullName,
      paneId,
      creatorPaneId: request.creatorPaneId ?? "",
    },
  };
}

function spawnPathB(
  request: SpawnAgentRequest,
  env: EnvPatch,
  trailingArgs: readonly string[],
  runtime: HerdrDriverRuntime,
): DriverSpawnResult {
  const createArgs = [
    "tab",
    "create",
    "--no-focus",
    "--cwd",
    request.cwd,
    "--label",
    request.name,
    ...buildEnvFlags(env),
  ];
  const createOpts: LiveCommandOptions = {
    ...runtime.baseOpts,
    ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
  };
  const createRes = runCommandSafe(
    runtime.runner,
    "herdr",
    createArgs,
    createOpts,
  );
  const { tabId, paneId } = parseHerdrTabCreateIds(createRes.stdout);
  if (!createRes.ok || !isNonEmptyString(paneId)) {
    if (isNonEmptyString(tabId)) {
      runCommandSafe(runtime.runner, "herdr", ["tab", "close", tabId], {
        ...runtime.baseOpts,
        timeoutMs: runtime.cleanupTimeoutMs,
      });
    }
    const timedOut = isHerdrWaitTimedOut(createRes);
    const detail = !createRes.ok
      ? summarizeCommandFailure(createRes)
      : "herdr tab create did not return a pane_id";
    return {
      ok: false,
      code: timedOut ? "timeout" : "spawn_failed",
      timedOut,
      message: `herdr tab create failed: ${detail}`,
    };
  }
  return startAgentInPane(request, paneId, trailingArgs, runtime);
}

function spawnSync(
  request: SpawnAgentRequest,
  runtime: HerdrDriverRuntime,
): DriverSpawnResult {
  const ready = checkReadySync(runtime);
  if (!ready.ok) {
    return {
      ok: false,
      code: "unavailable",
      timedOut: ready.timedOut,
      message: ready.message,
    };
  }
  const trailingArgs = buildTrailingCliArgs(request);
  if (hasNonEmptyEnvPatch(request.env)) {
    return spawnPathB(request, request.env, trailingArgs, runtime);
  }
  return spawnPathA(request, trailingArgs, runtime);
}

function askSync(
  handle: AgentHandle,
  request: AskRequest,
  runtime: HerdrDriverRuntime,
): AskReceipt {
  const res = runCommandSafe(
    runtime.runner,
    "patmat",
    ["ask", handle.fullName, "-s", request.subject],
    {
      ...runtime.baseOpts,
      input: `${request.body}\n`,
      ...optionalField("timeoutMs", request.timeoutMs),
    },
  );
  if (!res.ok) {
    return {
      ok: false,
      timedOut: isHerdrWaitTimedOut(res),
      message: `patmat ask failed for "${handle.fullName}": ${summarizeCommandFailure(res)}`,
    };
  }
  const askId = res.stdout.trim();
  return { ok: true, askId: askId || "ask" };
}

function tellSync(
  handle: AgentHandle,
  request: TellRequest,
  runtime: HerdrDriverRuntime,
): TellReceipt {
  const res = runCommandSafe(
    runtime.runner,
    "patmat",
    ["tell", handle.fullName],
    {
      ...runtime.baseOpts,
      input: `${request.body}\n`,
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
    },
  );
  if (!res.ok) {
    return {
      ok: false,
      timedOut: isHerdrWaitTimedOut(res),
      message: `patmat tell failed for "${handle.fullName}": ${summarizeCommandFailure(res)}`,
    };
  }
  return { ok: true };
}

function waitSync(
  handle: AgentHandle,
  states: readonly AgentLifecycleState[],
  timeoutMs: number,
  runtime: HerdrDriverRuntime,
): DriverWaitResult {
  const target = isNonEmptyString(handle.paneId)
    ? handle.paneId
    : handle.fullName;
  const boundedMs = Math.max(1, Math.round(timeoutMs));
  const args = [
    "agent",
    "wait",
    target,
    ...states.flatMap((state) => ["--until", state]),
    "--timeout",
    String(boundedMs),
  ];
  const res = runCommandSafe(runtime.runner, "herdr", args, {
    ...runtime.baseOpts,
    timeoutMs: boundedMs + WAIT_PROCESS_GRACE_MS,
  });
  if (isHerdrWaitTimedOut(res)) {
    return {
      ok: false,
      timedOut: true,
      message: `herdr agent wait timed out after ${boundedMs}ms`,
    };
  }
  const parsed = parseAgentWaitPayload(res.stdout);
  if (!res.ok && parsed.state !== "blocked") {
    return {
      ok: false,
      timedOut: false,
      message: `herdr agent wait failed: ${summarizeCommandFailure(res)}`,
    };
  }
  return {
    ok: true,
    state: parsed.state,
    ...(parsed.reply !== undefined ? { reply: parsed.reply } : {}),
  };
}

function dismissSync(
  target: { readonly fullName: string; readonly callerPaneId?: string },
  options: { readonly force: boolean; readonly timeoutMs: number },
  runtime: HerdrDriverRuntime,
): DriverDismissResult {
  const boundedTimeout = Math.min(options.timeoutMs, runtime.defaultTimeoutMs);
  const args = [
    "dismiss",
    target.fullName,
    ...(options.force ? ["--force"] : []),
  ];
  const res = runCommandSafe(runtime.runner, "patmat", args, {
    ...runtime.baseOpts,
    timeoutMs: boundedTimeout,
  });
  if (res.ok) {
    return { ok: true };
  }
  const stillWorkingHint = isStillWorkingDismissOutput(res.stderr, res.stdout);
  return {
    ok: false,
    timedOut: isHerdrWaitTimedOut(res),
    message: `patmat dismiss "${target.fullName}" failed: ${summarizeCommandFailure(res)}`,
    ...(stillWorkingHint ? { stillWorkingHint: true } : {}),
  };
}

export function createHerdrTransportWithRunner(
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly defaultTimeoutMs?: number;
  } = {},
  runner: LiveCommandRunner = createSpawnLiveRunner(),
): HerdrPatmatTransport {
  const defaultTimeoutMs =
    options.defaultTimeoutMs !== undefined
      ? options.defaultTimeoutMs
      : DEFAULT_LIVE_COMMAND_TIMEOUT_MS;
  const runtime: HerdrDriverRuntime = {
    runner,
    baseOpts: buildCommandOptions({
      ...(options.env !== undefined ? { env: options.env } : {}),
      timeoutMs: defaultTimeoutMs,
    }),
    defaultTimeoutMs,
    cleanupTimeoutMs: Math.min(DEFAULT_CLEANUP_TIMEOUT_MS, defaultTimeoutMs),
  };

  const driver: TransportDriver = {
    checkReady: async () => checkReadySync(runtime),
    listRoster: async () => listRosterSync(runtime),
    readPaneRaw: async (paneId, readOpts) =>
      readPaneSync(paneId, readOpts, runtime),
    notify: async (payload) => notifySync(payload, runtime),
    spawnRaw: async (request) => spawnSync(request, runtime),
    askRaw: async (handle, request) => askSync(handle, request, runtime),
    tellRaw: async (handle, request) => tellSync(handle, request, runtime),
    waitRaw: async (handle, states, timeoutMs) =>
      waitSync(handle, states, timeoutMs, runtime),
    dismissRaw: async (target, dismissOpts) =>
      dismissSync(target, dismissOpts, runtime),
    closePaneRaw: async (paneId, timeoutMs) =>
      closePaneSync(paneId, timeoutMs, runtime),
  };

  return createTransportFromDriver(driver);
}
