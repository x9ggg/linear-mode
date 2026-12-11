import { isPlainRecord, parseJsonSafe } from "./guards.ts";

export interface JsonScanState {
  depth: number;
  inString: boolean;
  escaped: boolean;
  lastNonWs: string;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createJsonScanState(): JsonScanState {
  return { depth: 0, inString: false, escaped: false, lastNonWs: "" };
}

function resetJsonScanState(state: JsonScanState): void {
  state.depth = 0;
  state.inString = false;
  state.escaped = false;
  state.lastNonWs = "";
}

function isJsonStringOpenerContext(lastNonWs: string): boolean {
  return (
    lastNonWs === "{" ||
    lastNonWs === "[" ||
    lastNonWs === ":" ||
    lastNonWs === ","
  );
}

function stepJsonContainerDepth(ch: string, depth: number): number {
  if (ch === "{" || ch === "[") {
    return depth + 1;
  }
  if (ch === "}" || ch === "]") {
    return Math.max(0, depth - 1);
  }
  return depth;
}

function advanceJsonStringChar(state: JsonScanState, ch: string): void {
  if (state.escaped) {
    state.escaped = false;
  } else if (ch === "\\") {
    state.escaped = true;
  } else if (ch === '"') {
    state.inString = false;
  }
}

function advanceJsonValueScanChar(state: JsonScanState, ch: string): void {
  if (state.inString) {
    advanceJsonStringChar(state, ch);
    if (!state.inString) {
      state.lastNonWs = '"';
    }
    return;
  }
  if (
    ch === '"' &&
    state.depth > 0 &&
    isJsonStringOpenerContext(state.lastNonWs)
  ) {
    state.inString = true;
    return;
  }
  state.depth = stepJsonContainerDepth(ch, state.depth);
  if (ch.trim() !== "") {
    state.lastNonWs = ch;
  }
}

export function findTagOutsideJsonString(
  line: string,
  state: JsonScanState,
  tagLower: string,
): number {
  const tagLen = tagLower.length;
  let unclosedStringStart = -1;
  for (let i = 0; i < line.length; i += 1) {
    if (
      !state.inString &&
      line.slice(i, i + tagLen).toLowerCase() === tagLower
    ) {
      return i;
    }
    const wasInString = state.inString;
    advanceJsonValueScanChar(state, line.charAt(i));
    if (!wasInString && state.inString) {
      unclosedStringStart = i;
    }
  }
  if (state.inString) {
    resetJsonScanState(state);
    return line.toLowerCase().indexOf(tagLower, unclosedStringStart);
  }
  return -1;
}

function findBalancedJsonObjectEnd(text: string, startIdx: number): number {
  const state = createJsonScanState();
  for (let i = startIdx; i < text.length; i += 1) {
    advanceJsonValueScanChar(state, text.charAt(i));
    if (!state.inString && state.depth === 0) {
      return i;
    }
  }
  return -1;
}

function tryExtractJsonObjectAt(
  text: string,
  startIdx: number,
): { readonly json: string; readonly endIdx: number } | undefined {
  const endIdx = findBalancedJsonObjectEnd(text, startIdx);
  if (endIdx === -1) {
    return undefined;
  }
  const candidate = text.slice(startIdx, endIdx + 1);
  const parsed = parseJsonSafe(candidate);
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    return undefined;
  }
  return { json: candidate, endIdx };
}

export function extractLeadingJsonObject(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  return tryExtractJsonObjectAt(trimmed, 0)?.json;
}

export function stripTrailingAfterLeadingJsonObject(text: string): string {
  const trimmed = text.trim();
  return extractLeadingJsonObject(trimmed) ?? trimmed;
}

export function extractLastJsonObject(text: string): string | undefined {
  let lastValid: string | undefined;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const braceIdx = text.indexOf("{", searchFrom);
    if (braceIdx === -1) {
      break;
    }
    const extracted = tryExtractJsonObjectAt(text, braceIdx);
    if (extracted !== undefined) {
      lastValid = extracted.json;
      searchFrom = extracted.endIdx + 1;
    } else {
      searchFrom = braceIdx + 1;
    }
  }
  return lastValid;
}
