import { isNonEmptyString, isPlainRecord } from "../../domain/guards.ts";
import type { AgentLifecycleState } from "../../domain/types.ts";
import type {
  CliProbeHandle,
  CliProbeSpawnRequest,
  CliProbeSpawnResult,
  CliProbeTransport,
  CliProbeWaitResult,
} from "../../preflight/probe.ts";
import {
  firstStringField,
  parseJsonSafe,
  walkRecordPath,
} from "./json-helpers.ts";
import {
  buildCommandOptions,
  createSpawnLiveRunner,
  DEFAULT_LIVE_COMMAND_TIMEOUT_MS,
  type LiveCommandOptions,
  type LiveCommandResult,
  type LiveCommandRunner,
  summarizeCommandFailure,
} from "./runner.ts";

const CLEANUP_TIMEOUT_MS = 3_000;
const PANE_READ_TIMEOUT_MS = 2_000;
const WAIT_PROCESS_GRACE_MS = 1_000;

const WAIT_TIMEOUT_OUTPUT_PATTERN = /(?:^|[^-\w])(?:timed?[\s_]?out|timeout)\b/i;
const DISMISS_FORCE_HINT_PATTERN = /still\s+working|--force/i;
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const PROBE_PROMPT_SPAN_PATTERN =
  /reply\s+verbatim\s+with[\s\S]{0,200}?perform\s+zero\s+file\s+edits\.?/gi;
const PROBE_PROMPT_LINE_PATTERN =
  /reply\s+verbatim\s+with\b|perform\s+zero\s+file\s+edits|\[pat&mat\b/i;

const ACK_WAIT_STATES: readonly AgentLifecycleState[] = [
  "working",
  "done",
  "blocked",
];
const REPLY_WAIT_STATES: readonly AgentLifecycleState[] = [
  "done",
  "idle",
  "blocked",
];

const OMITTED_MODEL_FLAGS = new Set<string>(["auto", "inherit-parent"]);

const TOKEN_HANDLE_KEYS: readonly string[] = ["short", "name"];
const TOP_LEVEL_NAME_KEYS: readonly string[] = ["full_name", "fullName", "name"];
const TOP_LEVEL_AGENT_ID_KEYS: readonly string[] = ["agent_id", "agentId"];
const PANE_ID_KEYS: readonly string[] = ["pane_id", "paneId"];

const AGENT_STATE_MAP: ReadonlyMap<string, AgentLifecycleState> = new Map([
  ["idle", "idle"],
  ["working", "working"],
  ["blocked", "blocked"],
  ["done", "done"],
  ["unknown", "unknown"],
]);

export interface HerdrPatmatPreflightTransportOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly defaultTimeoutMs?: number;
}

function formatProbePingInstruction(expectedReplyToken: string): string {
  return `Reply verbatim with ${expectedReplyToken} and perform zero file edits.`;
}

function extractRosterEntries(rosterValue: unknown): readonly unknown[] {
  if (Array.isArray(rosterValue)) {
    return rosterValue;
  }
  if (isPlainRecord(rosterValue)) {
    for (const key of ["agents", "peers", "members", "roster"]) {
      const candidate = rosterValue[key];
      if (Array.isArray(candidate)) {
        return candidate;
      }
    }
  }
  return [];
}

function matchesHandleCandidate(
  value: string,
  candidates: ReadonlySet<string>,
): boolean {
  const trimmed = value.trim();
  if (candidates.has(trimmed)) {
    return true;
  }
  const slashIndex = trimmed.lastIndexOf("/");
  return slashIndex !== -1 && candidates.has(trimmed.slice(slashIndex + 1));
}

function findMatchingHandleValue(
  record: Record<string, unknown>,
  keys: readonly string[],
  candidates: ReadonlySet<string>,
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (isNonEmptyString(value) && matchesHandleCandidate(value, candidates)) {
      return value.trim();
    }
  }
  return undefined;
}

interface MatchedRosterEntry {
  readonly entry: Record<string, unknown>;
  readonly fullName: string | undefined;
}

interface ResolvedRosterFields {
  readonly fullName: string | undefined;
  readonly agentId: string | undefined;
  readonly paneId: string | undefined;
}

const EMPTY_ROSTER_FIELDS: ResolvedRosterFields = {
  fullName: undefined,
  agentId: undefined,
  paneId: undefined,
};

function findMatchedEntry(
  entries: readonly Record<string, unknown>[],
  selectRecord: (
    entry: Record<string, unknown>,
  ) => Record<string, unknown> | undefined,
  keys: readonly string[],
  candidates: ReadonlySet<string>,
):
  | { readonly entry: Record<string, unknown>; readonly matchedValue: string }
  | undefined {
  for (const entry of entries) {
    const record = selectRecord(entry);
    if (record === undefined) {
      continue;
    }
    const matchedValue = findMatchingHandleValue(record, keys, candidates);
    if (matchedValue !== undefined) {
      return { entry, matchedValue };
    }
  }
  return undefined;
}

function findRosterEntry(
  rosterValue: unknown,
  candidates: ReadonlySet<string>,
): MatchedRosterEntry | undefined {
  const entries = extractRosterEntries(rosterValue).filter(isPlainRecord);
  const tokenMatch = findMatchedEntry(
    entries,
    (entry) => walkRecordPath(entry, ["tokens"]),
    TOKEN_HANDLE_KEYS,
    candidates,
  );
  if (tokenMatch !== undefined) {
    return { entry: tokenMatch.entry, fullName: tokenMatch.matchedValue };
  }
  const topLevelNameMatch = findMatchedEntry(
    entries,
    (entry) => entry,
    TOP_LEVEL_NAME_KEYS,
    candidates,
  );
  if (topLevelNameMatch !== undefined) {
    return {
      entry: topLevelNameMatch.entry,
      fullName: topLevelNameMatch.matchedValue,
    };
  }
  const agentIdMatch = findMatchedEntry(
    entries,
    (entry) => entry,
    TOP_LEVEL_AGENT_ID_KEYS,
    candidates,
  );
  return agentIdMatch !== undefined
    ? { entry: agentIdMatch.entry, fullName: undefined }
    : undefined;
}

function extractSpawnRecordLayers(
  spawnStdout: string,
): readonly (Record<string, unknown> | undefined)[] {
  const parsed = parseJsonSafe(spawnStdout);
  const root =
    parsed.ok && isPlainRecord(parsed.value) ? parsed.value : undefined;
  const nested =
    root !== undefined && isPlainRecord(root.result) ? root.result : undefined;
  return [nested, root];
}

function lookupPostSpawnRosterFields(
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  candidates: ReadonlySet<string>,
): ResolvedRosterFields {
  const postWho = runner("patmat", ["who", "--json"], cmdOpts);
  if (!postWho.ok) {
    return EMPTY_ROSTER_FIELDS;
  }
  const parsed = parseJsonSafe(postWho.stdout);
  const match = parsed.ok
    ? findRosterEntry(parsed.value, candidates)
    : undefined;
  if (match === undefined) {
    return EMPTY_ROSTER_FIELDS;
  }
  return {
    fullName: match.fullName,
    agentId: firstStringField([match.entry], TOP_LEVEL_AGENT_ID_KEYS),
    paneId: firstStringField([match.entry], PANE_ID_KEYS),
  };
}

function parseSpawnedProbeHandle(
  request: CliProbeSpawnRequest,
  spawnStdout: string,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
): CliProbeHandle {
  const records = extractSpawnRecordLayers(spawnStdout);
  const parsedFullName = firstStringField(records, TOP_LEVEL_NAME_KEYS);
  const parsedAgentId = firstStringField(records, TOP_LEVEL_AGENT_ID_KEYS);
  const parsedPaneId = firstStringField(records, PANE_ID_KEYS);
  const initialName = parsedFullName ?? request.probeId;
  const rosterFields =
    parsedPaneId === undefined
      ? lookupPostSpawnRosterFields(
          runner,
          cmdOpts,
          new Set([initialName, request.probeId]),
        )
      : EMPTY_ROSTER_FIELDS;
  const fullName = parsedFullName ?? rosterFields.fullName ?? request.probeId;
  const agentId = parsedAgentId ?? rosterFields.agentId ?? fullName;
  const paneId = parsedPaneId ?? rosterFields.paneId ?? "";
  return {
    probeId: request.probeId,
    agentId,
    paneId,
    fullName,
  };
}

function checkHerdrAndPatmatReady(
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const herdrStatus = runner("herdr", ["status"], cmdOpts);
  if (!herdrStatus.ok) {
    return {
      ok: false,
      error: `herdr unavailable: ${summarizeCommandFailure(herdrStatus)}`,
    };
  }
  const patmatWho = runner("patmat", ["who", "--json"], cmdOpts);
  if (!patmatWho.ok) {
    return {
      ok: false,
      error: `patmat unavailable: ${summarizeCommandFailure(patmatWho)}`,
    };
  }
  const parsedRoster = parseJsonSafe(patmatWho.stdout);
  if (!parsedRoster.ok) {
    return {
      ok: false,
      error: "patmat who --json returned invalid JSON",
    };
  }
  return { ok: true };
}

function parseAgentWaitPayload(stdout: string): {
  readonly state: AgentLifecycleState;
  readonly reply?: string;
} {
  const parsed = parseJsonSafe(stdout);
  if (parsed.ok && isPlainRecord(parsed.value)) {
    const nested = walkRecordPath(parsed.value, ["result"]);
    const agent = walkRecordPath(parsed.value, ["result", "agent"]);
    const rawState = firstStringField(
      [agent, nested, parsed.value],
      ["agent_status", "agentStatus", "state", "status"],
    );
    const reply = firstStringField(
      [agent, nested, parsed.value],
      ["reply", "body"],
    );
    const mapped =
      rawState !== undefined
        ? AGENT_STATE_MAP.get(rawState.toLowerCase())
        : undefined;
    return {
      state: mapped !== undefined ? mapped : "unknown",
      ...(reply !== undefined ? { reply } : {}),
    };
  }
  const normalized = stdout.trim().toLowerCase();
  const mapped = AGENT_STATE_MAP.get(normalized);
  return { state: mapped !== undefined ? mapped : "unknown" };
}

function isHerdrWaitTimedOut(result: LiveCommandResult): boolean {
  if (result.timedOut || result.errorCode === "ETIMEDOUT") {
    return true;
  }
  if (result.ok || result.exitCode === 2) {
    return false;
  }
  if (result.exitCode === 124) {
    return true;
  }
  return WAIT_TIMEOUT_OUTPUT_PATTERN.test(`${result.stderr}\n${result.stdout}`);
}

function buildAgentWaitArgs(
  target: string,
  states: readonly AgentLifecycleState[],
  timeoutMs: number,
): readonly string[] {
  const untilFlags = states.flatMap((state) => ["--until", state]);
  return [
    "agent",
    "wait",
    target,
    ...untilFlags,
    "--timeout",
    String(timeoutMs),
  ];
}

function readPaneOutputSafe(
  runner: LiveCommandRunner,
  paneId: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  lines: number,
): string | undefined {
  if (!isNonEmptyString(paneId)) {
    return undefined;
  }
  const res = runner(
    "herdr",
    ["pane", "read", paneId, "--lines", String(lines)],
    buildCommandOptions({
      ...(env !== undefined ? { env } : {}),
      timeoutMs: PANE_READ_TIMEOUT_MS,
    }),
  );
  if (!res.ok || res.stdout.trim() === "") {
    return undefined;
  }
  return res.stdout;
}

function runAgentStateWait(
  runner: LiveCommandRunner,
  handle: CliProbeHandle,
  states: readonly AgentLifecycleState[],
  timeoutMs: number,
  env: Readonly<Record<string, string | undefined>> | undefined,
): LiveCommandResult {
  const target = isNonEmptyString(handle.paneId)
    ? handle.paneId
    : handle.fullName;
  return runner(
    "herdr",
    buildAgentWaitArgs(target, states, timeoutMs),
    buildCommandOptions({
      ...(env !== undefined ? { env } : {}),
      timeoutMs: timeoutMs + WAIT_PROCESS_GRACE_MS,
    }),
  );
}

function stripPromptEchoLines(text: string, probeId: string): readonly string[] {
  const stripped = text
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(PROBE_PROMPT_SPAN_PATTERN, "");
  const subjectMarker = `preflight-probe ${probeId}`;
  return stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line !== "" &&
        !PROBE_PROMPT_LINE_PATTERN.test(line) &&
        !line.includes(subjectMarker),
    );
}

function sanitizeStructuredReply(
  rawReply: string,
  probeId: string,
): string | undefined {
  const lines = stripPromptEchoLines(rawReply, probeId);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function extractGenuinePaneReply(
  paneOutput: string,
  expectedToken: string,
  probeId: string,
): string | undefined {
  const lines = stripPromptEchoLines(paneOutput, probeId);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line !== undefined && line.includes(expectedToken)) {
      return line;
    }
  }
  return undefined;
}

function resolveReplyContent(
  parsedReply: string | undefined,
  paneOutput: string | undefined,
  expectedToken: string,
  probeId: string,
): string | undefined {
  if (parsedReply !== undefined) {
    return sanitizeStructuredReply(parsedReply, probeId);
  }
  if (paneOutput === undefined) {
    return undefined;
  }
  return extractGenuinePaneReply(paneOutput, expectedToken, probeId);
}

function buildSpawnProbeArgs(request: CliProbeSpawnRequest): readonly string[] {
  const trimmedModel = request.model.trim();
  const modelArgs =
    trimmedModel !== "" && !OMITTED_MODEL_FLAGS.has(trimmedModel.toLowerCase())
      ? ["--model", trimmedModel]
      : [];
  const trailingArgs = [...modelArgs, ...request.afkArgs];
  const baseArgs = [
    "spawn",
    request.cli,
    "--name",
    request.probeId,
    "--full-name",
    request.probeId,
    "--role",
    "preflight-probe",
    "--cwd",
    request.cwd,
  ];
  return trailingArgs.length > 0
    ? [...baseArgs, "--", ...trailingArgs]
    : baseArgs;
}

interface HerdrProbeRuntime {
  readonly runner: LiveCommandRunner;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  readonly baseOpts: LiveCommandOptions;
  readonly defaultTimeoutMs: number;
  readonly sentTokens: Map<string, string>;
}

function spawnHerdrPatmatProbe(
  request: CliProbeSpawnRequest,
  runtime: HerdrProbeRuntime,
): CliProbeSpawnResult {
  const { runner, baseOpts } = runtime;
  const readiness = checkHerdrAndPatmatReady(runner, baseOpts);
  if (!readiness.ok) {
    return readiness;
  }
  const spawnRes = runner("patmat", buildSpawnProbeArgs(request), {
    ...baseOpts,
    cwd: request.cwd,
  });
  if (!spawnRes.ok) {
    return {
      ok: false,
      error: `patmat spawn failed: ${summarizeCommandFailure(spawnRes)}`,
    };
  }
  return {
    ok: true,
    handle: parseSpawnedProbeHandle(request, spawnRes.stdout, runner, baseOpts),
  };
}

function sendHerdrProbePing(
  handle: CliProbeHandle,
  expectedReplyToken: string,
  runtime: HerdrProbeRuntime,
): void {
  runtime.sentTokens.set(handle.probeId, expectedReplyToken);
  const res = runtime.runner(
    "patmat",
    ["ask", handle.fullName, "-s", `preflight-probe ${handle.probeId}`],
    {
      ...runtime.baseOpts,
      input: `${formatProbePingInstruction(expectedReplyToken)}\n`,
    },
  );
  if (!res.ok) {
    throw new Error(
      `patmat ask failed for preflight probe "${handle.fullName}": ${summarizeCommandFailure(res)}`,
    );
  }
}

function resolveUnackedState(
  ok: boolean,
  state: AgentLifecycleState,
): AgentLifecycleState {
  if (!ok) {
    return state === "blocked" ? "blocked" : "unknown";
  }
  return state;
}

function waitForHerdrAck(
  handle: CliProbeHandle,
  timeoutMs: number,
  runtime: HerdrProbeRuntime,
): CliProbeWaitResult {
  const { runner, env } = runtime;
  const waitRes = runAgentStateWait(
    runner,
    handle,
    ACK_WAIT_STATES,
    timeoutMs,
    env,
  );
  if (isHerdrWaitTimedOut(waitRes)) {
    return { state: "unknown", timedOut: true, acked: false };
  }
  const parsed = parseAgentWaitPayload(waitRes.stdout);
  if (waitRes.ok && (parsed.state === "working" || parsed.state === "done")) {
    return { state: parsed.state, timedOut: false, acked: true };
  }
  const paneOutput = readPaneOutputSafe(runner, handle.paneId, env, 40);
  return {
    state: resolveUnackedState(waitRes.ok, parsed.state),
    timedOut: false,
    acked: false,
    ...(paneOutput !== undefined ? { paneOutput } : {}),
  };
}

function buildFailedReplyWait(
  state: AgentLifecycleState,
  paneOutput: string | undefined,
): CliProbeWaitResult {
  return {
    state: state === "blocked" ? "blocked" : "unknown",
    timedOut: false,
    ...(paneOutput !== undefined ? { paneOutput } : {}),
  };
}

function waitForHerdrReply(
  handle: CliProbeHandle,
  timeoutMs: number,
  runtime: HerdrProbeRuntime,
): CliProbeWaitResult {
  const { runner, env, sentTokens } = runtime;
  const waitRes = runAgentStateWait(
    runner,
    handle,
    REPLY_WAIT_STATES,
    timeoutMs,
    env,
  );
  if (isHerdrWaitTimedOut(waitRes)) {
    return { state: "unknown", timedOut: true };
  }
  const parsed = parseAgentWaitPayload(waitRes.stdout);
  const paneOutput = readPaneOutputSafe(runner, handle.paneId, env, 80);
  if (!waitRes.ok || (parsed.state !== "done" && parsed.state !== "idle")) {
    return buildFailedReplyWait(parsed.state, paneOutput);
  }
  const expectedToken =
    sentTokens.get(handle.probeId) ?? `PONG:${handle.probeId}`;
  const reply = resolveReplyContent(
    parsed.reply,
    paneOutput,
    expectedToken,
    handle.probeId,
  );
  return {
    state: parsed.state,
    timedOut: false,
    ...(reply !== undefined ? { reply } : {}),
    ...(paneOutput !== undefined ? { paneOutput } : {}),
  };
}

function dismissProbeHandle(
  handle: CliProbeHandle,
  runner: LiveCommandRunner,
  cleanupOpts: LiveCommandOptions,
): LiveCommandResult {
  const dismissRes = runner("patmat", ["dismiss", handle.fullName], cleanupOpts);
  if (dismissRes.ok) {
    return dismissRes;
  }
  const combined = `${dismissRes.stderr}\n${dismissRes.stdout}`;
  if (!DISMISS_FORCE_HINT_PATTERN.test(combined)) {
    return dismissRes;
  }
  return runner("patmat", ["dismiss", handle.fullName, "--force"], cleanupOpts);
}

function cleanupHerdrProbe(
  handle: CliProbeHandle,
  runtime: HerdrProbeRuntime,
): void {
  const { runner, env, defaultTimeoutMs, sentTokens } = runtime;
  sentTokens.delete(handle.probeId);
  const cleanupOpts = buildCommandOptions({
    ...(env !== undefined ? { env } : {}),
    timeoutMs: Math.min(CLEANUP_TIMEOUT_MS, defaultTimeoutMs),
  });
  const dismissRes = dismissProbeHandle(handle, runner, cleanupOpts);
  if (dismissRes.ok) {
    return;
  }
  const dismissSummary = `patmat dismiss "${handle.fullName}" failed: ${summarizeCommandFailure(dismissRes)}`;
  if (!isNonEmptyString(handle.paneId)) {
    throw new Error(`Failed to clean up preflight probe: ${dismissSummary}`);
  }
  const closeRes = runner("herdr", ["pane", "close", handle.paneId], cleanupOpts);
  if (closeRes.ok) {
    return;
  }
  throw new Error(
    `Failed to clean up preflight probe: ${dismissSummary}; herdr pane close "${handle.paneId}" failed: ${summarizeCommandFailure(closeRes)}`,
  );
}

export function createHerdrPatmatPreflightTransport(
  options: HerdrPatmatPreflightTransportOptions = {},
  runner: LiveCommandRunner = createSpawnLiveRunner(),
): CliProbeTransport {
  const defaultTimeoutMs =
    options.defaultTimeoutMs !== undefined
      ? options.defaultTimeoutMs
      : DEFAULT_LIVE_COMMAND_TIMEOUT_MS;
  const runtime: HerdrProbeRuntime = {
    runner,
    env: options.env,
    baseOpts: buildCommandOptions({
      ...(options.env !== undefined ? { env: options.env } : {}),
      timeoutMs: defaultTimeoutMs,
    }),
    defaultTimeoutMs,
    sentTokens: new Map<string, string>(),
  };

  return {
    spawnProbe: (request) => spawnHerdrPatmatProbe(request, runtime),
    sendProbePing: (handle, expectedReplyToken) =>
      sendHerdrProbePing(handle, expectedReplyToken, runtime),
    waitForAck: (handle, timeoutMs) =>
      waitForHerdrAck(handle, timeoutMs, runtime),
    waitForReply: (handle, timeoutMs) =>
      waitForHerdrReply(handle, timeoutMs, runtime),
    cleanupProbe: (handle) => cleanupHerdrProbe(handle, runtime),
  };
}
