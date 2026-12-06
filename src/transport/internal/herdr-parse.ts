import {
  firstStringField,
  isNonEmptyString,
  isPlainRecord,
  parseJsonSafe,
  walkRecordPath,
} from "../../domain/guards.ts";
import type { LiveCommandResult } from "../../adapters/live/runner.ts";
import type { AgentLifecycleState } from "../../domain/types.ts";
import { optionalField } from "../driver.ts";
import type { RosterEntry, RosterTokens } from "../types.ts";

const TOKEN_HANDLE_KEYS: readonly string[] = ["name", "short"];
const TOP_LEVEL_NAME_KEYS: readonly string[] = ["full_name", "fullName", "name"];
const TOP_LEVEL_AGENT_ID_KEYS: readonly string[] = ["agent_id", "agentId"];
const PANE_ID_KEYS: readonly string[] = ["pane_id", "paneId"];
const ROSTER_ARRAY_KEYS: readonly string[] = [
  "agents",
  "peers",
  "members",
  "roster",
];

const WAIT_TIMEOUT_OUTPUT_PATTERN = /(?:^|[^-\w])(?:timed?[\s_]?out|timeout)\b/i;
const DISMISS_FORCE_HINT_PATTERN = /still\s+working|--force/i;

const AGENT_STATE_MAP: ReadonlyMap<string, AgentLifecycleState> = new Map([
  ["idle", "idle"],
  ["working", "working"],
  ["blocked", "blocked"],
  ["done", "done"],
  ["unknown", "unknown"],
]);

export function parseHerdrTabCreateIds(stdout: string): {
  readonly tabId?: string;
  readonly paneId?: string;
} {
  const parsed = parseJsonSafe(stdout);
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    return {};
  }
  const root = parsed.value;
  const result = walkRecordPath(root, ["result"]);
  const tab = walkRecordPath(result, ["tab"]) ?? walkRecordPath(root, ["tab"]);
  const rootPane = walkRecordPath(result, ["root_pane"]);
  const pane =
    walkRecordPath(result, ["pane"]) ?? walkRecordPath(root, ["pane"]);
  const tabId = firstStringField([tab, result, root], ["tab_id", "tabId"]);
  const paneId = firstStringField(
    [rootPane, pane, result, root],
    ["pane_id", "paneId"],
  );
  return {
    ...(tabId !== undefined ? { tabId } : {}),
    ...(paneId !== undefined ? { paneId } : {}),
  };
}

export function isHerdrWaitTimedOut(result: LiveCommandResult): boolean {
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

export function isStillWorkingDismissOutput(
  stderr: string,
  stdout: string,
): boolean {
  return DISMISS_FORCE_HINT_PATTERN.test(`${stderr}\n${stdout}`);
}

export function parseAgentWaitPayload(stdout: string): {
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

export function parseSpawnOutputFields(stdout: string): {
  readonly fullName?: string;
  readonly agentId?: string;
  readonly paneId?: string;
} {
  const parsed = parseJsonSafe(stdout);
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    return {};
  }
  const root = parsed.value;
  const result = walkRecordPath(root, ["result"]);
  const agent = walkRecordPath(root, ["result", "agent"]);
  const layers = [agent, result, root];
  const fullName = firstStringField(layers, TOP_LEVEL_NAME_KEYS);
  const agentId = firstStringField(layers, TOP_LEVEL_AGENT_ID_KEYS);
  const paneId = firstStringField(layers, PANE_ID_KEYS);
  return {
    ...(fullName !== undefined ? { fullName } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(paneId !== undefined ? { paneId } : {}),
  };
}

export function isValidRosterPayload(value: unknown): boolean {
  if (Array.isArray(value)) {
    return true;
  }
  if (!isPlainRecord(value)) {
    return false;
  }
  return ROSTER_ARRAY_KEYS.some((key) => Array.isArray(value[key]));
}

function extractRawRosterRecords(
  rosterValue: unknown,
): readonly Record<string, unknown>[] {
  if (Array.isArray(rosterValue)) {
    return rosterValue.filter(isPlainRecord);
  }
  if (isPlainRecord(rosterValue)) {
    for (const key of ROSTER_ARRAY_KEYS) {
      const candidate = rosterValue[key];
      if (Array.isArray(candidate)) {
        return candidate.filter(isPlainRecord);
      }
    }
  }
  return [];
}

function normalizeRosterTokens(
  tokensRec: Record<string, unknown> | undefined,
): RosterTokens | undefined {
  if (tokensRec === undefined) {
    return undefined;
  }
  const tokens: RosterTokens = {
    ...optionalField("short", firstStringField([tokensRec], ["short"])),
    ...optionalField("name", firstStringField([tokensRec], ["name"])),
    ...optionalField("role", firstStringField([tokensRec], ["role"])),
    ...optionalField("doing", firstStringField([tokensRec], ["doing"])),
    ...optionalField("parent", firstStringField([tokensRec], ["parent"])),
  };
  return Object.keys(tokens).length > 0 ? tokens : undefined;
}

function resolveAgentStatus(
  record: Record<string, unknown>,
): AgentLifecycleState | undefined {
  const raw = firstStringField(
    [record],
    ["agent_status", "agentStatus", "state", "status"],
  );
  return raw !== undefined ? AGENT_STATE_MAP.get(raw.toLowerCase()) : undefined;
}

function normalizeRosterEntry(record: Record<string, unknown>): RosterEntry {
  const tokensRec = walkRecordPath(record, ["tokens"]);
  const tokens = normalizeRosterTokens(tokensRec);
  const short = firstStringField([tokensRec, record], ["short"]);
  const fullName =
    firstStringField([tokensRec], ["name"]) ??
    firstStringField([record], TOP_LEVEL_NAME_KEYS) ??
    short;
  const focused = typeof record.focused === "boolean" ? record.focused : undefined;

  return {
    ...optionalField("fullName", fullName),
    ...optionalField("name", firstStringField([tokensRec, record], ["name"])),
    ...optionalField("short", short),
    ...optionalField("agentId", firstStringField([record], TOP_LEVEL_AGENT_ID_KEYS)),
    ...optionalField("paneId", firstStringField([record], PANE_ID_KEYS)),
    ...optionalField(
      "terminalId",
      firstStringField([record, tokensRec], ["terminal_id", "terminalId"]),
    ),
    ...optionalField("role", firstStringField([tokensRec, record], ["role"])),
    ...optionalField("doing", firstStringField([tokensRec, record], ["doing"])),
    ...optionalField(
      "parentPaneId",
      firstStringField([tokensRec, record], ["parent", "parent_pane_id", "parentPaneId"]),
    ),
    ...optionalField("agentStatus", resolveAgentStatus(record)),
    ...optionalField("cwd", firstStringField([record], ["cwd", "foreground_cwd"])),
    ...optionalField("focused", focused),
    ...optionalField("tokens", tokens),
  };
}

export function parseRosterEntries(
  rosterValue: unknown,
): readonly RosterEntry[] {
  return extractRawRosterRecords(rosterValue).map(normalizeRosterEntry);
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

function findMatchedRawEntry(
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

export function findRosterEntry(
  rosterValue: unknown,
  candidates: ReadonlySet<string>,
):
  | { readonly entry: RosterEntry; readonly fullName: string | undefined }
  | undefined {
  const entries = extractRawRosterRecords(rosterValue);
  const tokenMatch = findMatchedRawEntry(
    entries,
    (entry) => walkRecordPath(entry, ["tokens"]),
    TOKEN_HANDLE_KEYS,
    candidates,
  );
  if (tokenMatch !== undefined) {
    return {
      entry: normalizeRosterEntry(tokenMatch.entry),
      fullName: tokenMatch.matchedValue,
    };
  }
  const topLevelNameMatch = findMatchedRawEntry(
    entries,
    (entry) => entry,
    TOP_LEVEL_NAME_KEYS,
    candidates,
  );
  if (topLevelNameMatch !== undefined) {
    return {
      entry: normalizeRosterEntry(topLevelNameMatch.entry),
      fullName: topLevelNameMatch.matchedValue,
    };
  }
  const agentIdMatch = findMatchedRawEntry(
    entries,
    (entry) => entry,
    TOP_LEVEL_AGENT_ID_KEYS,
    candidates,
  );
  return agentIdMatch !== undefined
    ? {
        entry: normalizeRosterEntry(agentIdMatch.entry),
        fullName: undefined,
      }
    : undefined;
}
