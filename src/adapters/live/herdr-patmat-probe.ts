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

function recordMatchesHandleKeys(
  record: Record<string, unknown>,
  keys: readonly string[],
  candidates: ReadonlySet<string>,
): boolean {
  for (const key of keys) {
    const value = record[key];
    if (isNonEmptyString(value) && matchesHandleCandidate(value, candidates)) {
      return true;
    }
  }
  return false;
}

function entryMatchesTokenHandle(
  entry: Record<string, unknown>,
  candidates: ReadonlySet<string>,
): boolean {
  return (
    isPlainRecord(entry.tokens) &&
    recordMatchesHandleKeys(entry.tokens, ["short", "name"], candidates)
  );
}

function entryMatchesTopLevelHandle(
  entry: Record<string, unknown>,
  candidates: ReadonlySet<string>,
): boolean {
  return recordMatchesHandleKeys(
    entry,
    ["full_name", "fullName", "name", "agent_id", "agentId"],
    candidates,
  );
}

type RosterMatchSource = "tokens" | "top-level";

interface MatchedRosterEntry {
  readonly entry: Record<string, unknown>;
  readonly source: RosterMatchSource;
}

interface ResolvedRosterFields {
  readonly fullName: string | undefined;
  readonly agentId: string | undefined;
  readonly paneId: string | undefined;
}

function findRosterEntry(
  rosterValue: unknown,
  candidates: ReadonlySet<string>,
): MatchedRosterEntry | undefined {
  const entries = extractRosterEntries(rosterValue).filter(isPlainRecord);
  const tokenMatch = entries.find((entry) =>
    entryMatchesTokenHandle(entry, candidates),
  );
  if (tokenMatch !== undefined) {
    return { entry: tokenMatch, source: "tokens" };
  }
  const topLevelMatch = entries.find((entry) =>
    entryMatchesTopLevelHandle(entry, candidates),
  );
  return topLevelMatch !== undefined
    ? { entry: topLevelMatch, source: "top-level" }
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

function lookupPostSpawnRosterEntry(
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  candidates: ReadonlySet<string>,
): MatchedRosterEntry | undefined {
  const postWho = runner("patmat", ["who", "--json"], cmdOpts);
  if (!postWho.ok) {
    return undefined;
  }
  const parsed = parseJsonSafe(postWho.stdout);
  return parsed.ok ? findRosterEntry(parsed.value, candidates) : undefined;
}

function resolveRosterFullName(
  rosterMatch: MatchedRosterEntry,
): string | undefined {
  if (rosterMatch.source === "tokens") {
    return firstStringField(
      [walkRecordPath(rosterMatch.entry, ["tokens"])],
      ["short", "name"],
    );
  }
  return firstStringField(
    [rosterMatch.entry],
    ["full_name", "fullName", "name"],
  );
}

function resolveRosterEntryFields(
  rosterMatch: MatchedRosterEntry | undefined,
): ResolvedRosterFields {
  if (rosterMatch === undefined) {
    return { fullName: undefined, agentId: undefined, paneId: undefined };
  }
  return {
    fullName: resolveRosterFullName(rosterMatch),
    agentId: firstStringField([rosterMatch.entry], ["agent_id", "agentId"]),
    paneId: firstStringField([rosterMatch.entry], ["pane_id", "paneId"]),
  };
}

function parseSpawnedProbeHandle(
  request: CliProbeSpawnRequest,
  spawnStdout: string,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
): CliProbeHandle {
  const records = extractSpawnRecordLayers(spawnStdout);
  const parsedFullName = firstStringField(records, [
    "full_name",
    "fullName",
    "name",
  ]);
  const parsedAgentId = firstStringField(records, ["agent_id", "agentId"]);
  const parsedPaneId = firstStringField(records, ["pane_id", "paneId"]);
  const initialName = parsedFullName ?? request.probeId;
  const rosterFields = resolveRosterEntryFields(
    parsedPaneId === undefined
      ? lookupPostSpawnRosterEntry(
          runner,
          cmdOpts,
          new Set([initialName, request.probeId]),
        )
      : undefined,
  );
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
      ["state", "status"],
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
    "--role",
    "preflight-probe",
    "--cwd",
    request.cwd,
  ];
  return trailingArgs.length > 0
    ? [...baseArgs, "--", ...trailingArgs]
    : baseArgs;
}

function spawnHerdrPatmatProbe(
  request: CliProbeSpawnRequest,
  runner: LiveCommandRunner,
  baseOpts: LiveCommandOptions,
): CliProbeSpawnResult {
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
  runner: LiveCommandRunner,
  baseOpts: LiveCommandOptions,
  sentTokens: Map<string, string>,
): void {
  sentTokens.set(handle.probeId, expectedReplyToken);
  const res = runner(
    "patmat",
    ["ask", handle.fullName, "-s", `preflight-probe ${handle.probeId}`],
    {
      ...baseOpts,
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
  runner: LiveCommandRunner,
  env: Readonly<Record<string, string | undefined>> | undefined,
): CliProbeWaitResult {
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
  runner: LiveCommandRunner,
  env: Readonly<Record<string, string | undefined>> | undefined,
  sentTokens: ReadonlyMap<string, string>,
): CliProbeWaitResult {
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

function cleanupHerdrProbe(
  handle: CliProbeHandle,
  runner: LiveCommandRunner,
  env: Readonly<Record<string, string | undefined>> | undefined,
  defaultTimeoutMs: number,
  sentTokens: Map<string, string>,
): void {
  sentTokens.delete(handle.probeId);
  const cleanupOpts = buildCommandOptions({
    ...(env !== undefined ? { env } : {}),
    timeoutMs: Math.min(CLEANUP_TIMEOUT_MS, defaultTimeoutMs),
  });
  const dismissRes = runner("patmat", ["dismiss", handle.fullName], cleanupOpts);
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
  const baseOpts = buildCommandOptions({
    ...(options.env !== undefined ? { env: options.env } : {}),
    timeoutMs: defaultTimeoutMs,
  });
  const sentTokens = new Map<string, string>();

  return {
    spawnProbe: (request) => spawnHerdrPatmatProbe(request, runner, baseOpts),
    sendProbePing: (handle, expectedReplyToken) =>
      sendHerdrProbePing(
        handle,
        expectedReplyToken,
        runner,
        baseOpts,
        sentTokens,
      ),
    waitForAck: (handle, timeoutMs) =>
      waitForHerdrAck(handle, timeoutMs, runner, options.env),
    waitForReply: (handle, timeoutMs) =>
      waitForHerdrReply(handle, timeoutMs, runner, options.env, sentTokens),
    cleanupProbe: (handle) =>
      cleanupHerdrProbe(
        handle,
        runner,
        options.env,
        defaultTimeoutMs,
        sentTokens,
      ),
  };
}
