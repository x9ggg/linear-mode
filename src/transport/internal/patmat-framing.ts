import { isNonEmptyString } from "../../domain/guards.ts";
import {
  createJsonScanState,
  findTagOutsideJsonString,
  type JsonScanState,
} from "../../domain/text-scan.ts";

export const BUS_FRAMING_HEADER_PATTERN =
  /^\s*(?:<hc(?:\s+[^>]*)?>\s*)?\[pat&mat\b/i;

const HC_CLOSE_TAG = "</hc>";
export const HC_OPEN_ONLY_PATTERN = /^\s*<hc(?:\s+[^>]*)?>\s*$/i;
export const HC_CLOSE_ONLY_PATTERN = /^\s*<\/hc>\s*$/i;
const PATMAT_TAG_START_PATTERN = /\[pat&mat\b/i;

const TRIVIAL_CLI_PROMPT_LINE_PATTERN =
  /^\s*(?:[❯>$#]|(?:codex|claude|gemini|agy|grok|kimi|cursor|opencode|pi)\s*[❯>])\s*$/i;
const TUI_HORIZONTAL_RULE_PATTERN = /^\s*[─━═┄┅┈┉]+\s*$/;
const TUI_SHORTCUT_HINT_PATTERN = /^\s*\?\s+for shortcuts\b/i;
const TUI_STATUS_FOOTER_PATTERN =
  /^\s*(?:status\s*:\s*(?:\d+s|idle|working|running|ready)\b|mode\s*:\s*(?:auto|plan|read-only|workspace-write)\b)/i;

interface PatmatEnvelope {
  readonly header: string;
  readonly body: string;
  readonly closedByHc: boolean;
}

export interface FramedPayloadBlock {
  readonly inline: string;
  readonly combined: string;
  readonly trailing: string;
}

export interface AskEnvelopeScope {
  readonly body: string;
  readonly anchoredAckText: string;
  readonly hasDelimitedMultilineBody: boolean;
}

interface ParsedHeaderLine {
  readonly header: string;
  readonly inlineBody: string;
  readonly closedOnLine: boolean;
  readonly jsonState: JsonScanState;
}

interface EnvelopeScanState {
  header: string | undefined;
  jsonState: JsonScanState;
  readonly bodyLines: string[];
  readonly envelopes: PatmatEnvelope[];
}

interface HeaderScanState {
  depth: number;
  quote: string;
  escaped: boolean;
  tokenHasSep: boolean;
}

interface HeaderToken {
  readonly key: string | undefined;
  readonly value: string;
  readonly quoted: boolean;
}

function isPaneTuiChromeLine(line: string): boolean {
  return (
    TRIVIAL_CLI_PROMPT_LINE_PATTERN.test(line) ||
    TUI_HORIZONTAL_RULE_PATTERN.test(line) ||
    TUI_SHORTCUT_HINT_PATTERN.test(line) ||
    TUI_STATUS_FOOTER_PATTERN.test(line)
  );
}

export function stripPaneTuiChrome(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !isPaneTuiChromeLine(line))
    .join("\n")
    .trim();
}

function isBlankOrTuiChromeLine(line: string | undefined): boolean {
  return line === undefined || line.trim() === "" || isPaneTuiChromeLine(line);
}

function stripTrailingChromeLines(lines: readonly string[]): readonly string[] {
  let end = lines.length;
  while (end > 0 && isBlankOrTuiChromeLine(lines[end - 1])) {
    end -= 1;
  }
  return end === lines.length ? lines : lines.slice(0, end);
}

function isEnvelopeBoundaryLine(line: string): boolean {
  return (
    BUS_FRAMING_HEADER_PATTERN.test(line) || HC_OPEN_ONLY_PATTERN.test(line)
  );
}

function findHcCloseIndex(text: string): number {
  const state = createJsonScanState();
  let offset = 0;
  while (offset < text.length) {
    const nlIdx = text.indexOf("\n", offset);
    const lineEnd = nlIdx === -1 ? text.length : nlIdx;
    const inLineIdx = findTagOutsideJsonString(
      text.slice(offset, lineEnd),
      state,
      HC_CLOSE_TAG,
    );
    if (inLineIdx !== -1) {
      return offset + inLineIdx;
    }
    offset = lineEnd + 1;
  }
  return -1;
}

function truncateAtHcClose(text: string): string {
  const closeIdx = findHcCloseIndex(text);
  return closeIdx !== -1 ? text.slice(0, closeIdx) : text;
}

function collectBoundedLines(
  followingLines: readonly string[],
  isBlockBoundaryLine?: (line: string) => boolean,
): readonly string[] {
  const collected: string[] = [];
  for (const line of followingLines) {
    if (isEnvelopeBoundaryLine(line) || isBlockBoundaryLine?.(line) === true) {
      break;
    }
    collected.push(line);
  }
  return collected;
}

export function extractFramedPayloadBlock(
  rawInline: string,
  followingLines: readonly string[],
  isBlockBoundaryLine?: (line: string) => boolean,
): FramedPayloadBlock {
  const trimmedInline = rawInline.trim();
  if (trimmedInline === "") {
    const bounded = collectBoundedLines(followingLines, isBlockBoundaryLine);
    const trailing =
      bounded.length === 0 ? "" : truncateAtHcClose(bounded.join("\n"));
    return { inline: "", combined: trailing.trim(), trailing };
  }
  const inlineCloseIdx = findHcCloseIndex(trimmedInline);
  if (inlineCloseIdx !== -1) {
    const inline = trimmedInline.slice(0, inlineCloseIdx).trim();
    return { inline, combined: inline, trailing: "" };
  }
  const bounded = collectBoundedLines(followingLines, isBlockBoundaryLine);
  const combined =
    bounded.length === 0
      ? trimmedInline
      : truncateAtHcClose([trimmedInline, ...bounded].join("\n")).trim();
  return { inline: trimmedInline, combined, trailing: "" };
}

function isQuoteOpenerPrefix(ch: string): boolean {
  return ch === "=" || ch === ":" || ch === " " || ch === "\t";
}

function isQuoteCloseDelimiter(ch: string): boolean {
  return ch === "" || ch === "]" || ch === " " || ch === "\t";
}

function findUnquotedBracketEnd(line: string, startIdx: number): number {
  let depth = 0;
  for (let i = startIdx; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function advanceHeaderQuoteChar(
  state: HeaderScanState,
  ch: string,
  nextCh: string,
): boolean {
  if (state.escaped) {
    state.escaped = false;
    return true;
  }
  if (ch === "\\") {
    state.escaped = true;
    return true;
  }
  if (ch !== state.quote) {
    return true;
  }
  if (!isQuoteCloseDelimiter(nextCh)) {
    return false;
  }
  state.quote = "";
  return true;
}

function stepHeaderBracketDepth(state: HeaderScanState, ch: string): void {
  if (ch === "[") {
    state.depth += 1;
  } else if (ch === "]") {
    state.depth -= 1;
  }
}

function updateHeaderTokenState(state: HeaderScanState, ch: string): void {
  if (ch === " " || ch === "\t") {
    state.tokenHasSep = false;
  } else if (ch === "=" || ch === ":") {
    state.tokenHasSep = true;
  } else {
    stepHeaderBracketDepth(state, ch);
  }
}

function advanceHeaderUnquotedChar(
  state: HeaderScanState,
  ch: string,
  prevCh: string,
): boolean {
  if (ch === '"' || ch === "'") {
    if (isQuoteOpenerPrefix(prevCh)) {
      state.quote = ch;
      return true;
    }
    return state.tokenHasSep;
  }
  updateHeaderTokenState(state, ch);
  return true;
}

function advanceHeaderScanChar(
  state: HeaderScanState,
  line: string,
  startIdx: number,
  idx: number,
): boolean {
  const ch = line.charAt(idx);
  if (state.quote !== "") {
    return advanceHeaderQuoteChar(state, ch, line.charAt(idx + 1));
  }
  const prevCh = idx > startIdx ? line.charAt(idx - 1) : "";
  return advanceHeaderUnquotedChar(state, ch, prevCh);
}

function findQuotedHeaderEnd(line: string, startIdx: number): number {
  const state: HeaderScanState = {
    depth: 0,
    quote: "",
    escaped: false,
    tokenHasSep: false,
  };
  for (let i = startIdx; i < line.length; i += 1) {
    if (!advanceHeaderScanChar(state, line, startIdx, i)) {
      return -1;
    }
    if (state.quote === "" && state.depth === 0) {
      return i;
    }
  }
  return -1;
}

function findEnvelopeHeaderEnd(line: string, startIdx: number): number {
  const quotedEnd = findQuotedHeaderEnd(line, startIdx);
  if (quotedEnd !== -1) {
    return quotedEnd;
  }
  const unquotedEnd = findUnquotedBracketEnd(line, startIdx);
  return unquotedEnd !== -1 ? unquotedEnd : line.length - 1;
}

function parseEnvelopeHeaderLine(rawLine: string): ParsedHeaderLine | undefined {
  if (!BUS_FRAMING_HEADER_PATTERN.test(rawLine)) {
    return undefined;
  }
  const openIdx = rawLine.search(PATMAT_TAG_START_PATTERN);
  const closeIdx = findEnvelopeHeaderEnd(rawLine, openIdx);
  const header = rawLine.slice(openIdx, closeIdx + 1);
  const trailing = rawLine.slice(closeIdx + 1);
  const jsonState = createJsonScanState();
  const hcCloseIdx = findTagOutsideJsonString(trailing, jsonState, HC_CLOSE_TAG);
  if (hcCloseIdx !== -1) {
    return {
      header,
      inlineBody: trailing.slice(0, hcCloseIdx).trim(),
      closedOnLine: true,
      jsonState: createJsonScanState(),
    };
  }
  return {
    header,
    inlineBody: trailing.trim(),
    closedOnLine: false,
    jsonState,
  };
}

function flushEnvelopeState(
  state: EnvelopeScanState,
  closedByHc: boolean,
): void {
  if (state.header !== undefined) {
    const effectiveLines = closedByHc
      ? state.bodyLines
      : stripTrailingChromeLines(state.bodyLines);
    state.envelopes.push({
      header: state.header,
      body: effectiveLines.join("\n").trim(),
      closedByHc,
    });
    state.header = undefined;
  }
  state.bodyLines.length = 0;
  state.jsonState = createJsonScanState();
}

function applyEnvelopeHeader(
  state: EnvelopeScanState,
  headerLine: ParsedHeaderLine,
): void {
  flushEnvelopeState(state, false);
  if (headerLine.inlineBody !== "") {
    state.bodyLines.push(headerLine.inlineBody);
  }
  state.header = headerLine.header;
  state.jsonState = headerLine.jsonState;
  if (headerLine.closedOnLine) {
    flushEnvelopeState(state, true);
  }
}

function appendUntilHcClose(
  line: string,
  target: string[],
  jsonState: JsonScanState,
): boolean {
  const closeIdx = findTagOutsideJsonString(line, jsonState, HC_CLOSE_TAG);
  if (closeIdx === -1) {
    target.push(line);
    return false;
  }
  const before = line.slice(0, closeIdx).trim();
  if (before !== "") {
    target.push(before);
  }
  return true;
}

function applyEnvelopeBodyLine(
  state: EnvelopeScanState,
  rawLine: string,
): void {
  if (HC_OPEN_ONLY_PATTERN.test(rawLine)) {
    flushEnvelopeState(state, false);
    return;
  }
  if (appendUntilHcClose(rawLine, state.bodyLines, state.jsonState)) {
    flushEnvelopeState(state, true);
  }
}

function parsePatmatEnvelopes(text: string): readonly PatmatEnvelope[] {
  const state: EnvelopeScanState = {
    header: undefined,
    jsonState: createJsonScanState(),
    bodyLines: [],
    envelopes: [],
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const headerLine = parseEnvelopeHeaderLine(rawLine);
    if (headerLine !== undefined) {
      applyEnvelopeHeader(state, headerLine);
    } else if (state.header !== undefined) {
      applyEnvelopeBodyLine(state, rawLine);
    }
  }
  flushEnvelopeState(state, false);
  return state.envelopes;
}

function stripOuterBrackets(header: string): string {
  const withoutOpen = header.trim().slice(1);
  return withoutOpen.endsWith("]") ? withoutOpen.slice(0, -1) : withoutOpen;
}

function readQuotedSegment(
  input: string,
  openIdx: number,
): { readonly value: string; readonly nextIdx: number } | undefined {
  const quote = input.charAt(openIdx);
  let value = "";
  let escaped = false;
  for (let i = openIdx + 1; i < input.length; i += 1) {
    const ch = input.charAt(i);
    if (escaped) {
      value += ch;
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === quote) {
      return { value, nextIdx: i + 1 };
    } else {
      value += ch;
    }
  }
  return undefined;
}

function findUnquotedTokenEnd(input: string, startIdx: number): number {
  let i = startIdx;
  while (i < input.length && !/\s/.test(input.charAt(i))) {
    i += 1;
  }
  return i;
}

function findAttributeSeparator(
  input: string,
  startIdx: number,
  endIdx: number,
): number {
  for (let i = startIdx; i < endIdx; i += 1) {
    const ch = input.charAt(i);
    if (ch === "=" || ch === ":") {
      return i;
    }
  }
  return -1;
}

function readAttributeToken(
  input: string,
  startIdx: number,
  sepIdx: number,
  wordEnd: number,
): { readonly token: HeaderToken; readonly nextIdx: number } {
  const key = input.slice(startIdx, sepIdx).toLowerCase();
  const valStart = sepIdx + 1;
  const firstValChar = input.charAt(valStart);
  if (firstValChar === '"' || firstValChar === "'") {
    const quoted = readQuotedSegment(input, valStart);
    if (quoted !== undefined) {
      return {
        token: { key, value: quoted.value, quoted: true },
        nextIdx: quoted.nextIdx,
      };
    }
  }
  return {
    token: { key, value: input.slice(valStart, wordEnd), quoted: false },
    nextIdx: wordEnd,
  };
}

function readHeaderToken(
  input: string,
  startIdx: number,
): { readonly token: HeaderToken; readonly nextIdx: number } {
  const firstChar = input.charAt(startIdx);
  if (firstChar === '"' || firstChar === "'") {
    const quoted = readQuotedSegment(input, startIdx);
    if (quoted !== undefined) {
      return {
        token: { key: undefined, value: quoted.value, quoted: true },
        nextIdx: quoted.nextIdx,
      };
    }
  }
  const wordEnd = findUnquotedTokenEnd(input, startIdx);
  const sepIdx = findAttributeSeparator(input, startIdx, wordEnd);
  if (sepIdx > startIdx) {
    return readAttributeToken(input, startIdx, sepIdx, wordEnd);
  }
  return {
    token: {
      key: undefined,
      value: input.slice(startIdx, wordEnd),
      quoted: false,
    },
    nextIdx: wordEnd,
  };
}

function tokenizeHeader(header: string): readonly HeaderToken[] {
  const inner = stripOuterBrackets(header);
  const tokens: HeaderToken[] = [];
  let i = 0;
  while (i < inner.length) {
    if (/\s/.test(inner.charAt(i))) {
      i += 1;
      continue;
    }
    const read = readHeaderToken(inner, i);
    tokens.push(read.token);
    i = read.nextIdx;
  }
  return tokens;
}

function isReKey(key: string | undefined): boolean {
  return key === "re" || key === "--re";
}

function matchesAskIdValue(token: HeaderToken, targetLower: string): boolean {
  const rawLower = token.value.toLowerCase();
  if (rawLower === targetLower) {
    return true;
  }
  return !token.quoted && rawLower.replace(/[,;})]+$/, "") === targetLower;
}

function matchesNextBareAskId(
  nextToken: HeaderToken | undefined,
  targetLower: string,
): boolean {
  return (
    nextToken !== undefined &&
    nextToken.key === undefined &&
    matchesAskIdValue(nextToken, targetLower)
  );
}

function matchesAskToken(
  token: HeaderToken,
  nextToken: HeaderToken | undefined,
  targetLower: string,
): boolean {
  if (isReKey(token.key)) {
    if (token.value !== "" || token.quoted) {
      return matchesAskIdValue(token, targetLower);
    }
    return matchesNextBareAskId(nextToken, targetLower);
  }
  return (
    token.key === undefined &&
    !token.quoted &&
    token.value.toLowerCase() === "--re" &&
    matchesNextBareAskId(nextToken, targetLower)
  );
}

function hasExplicitAskReplyReference(
  header: string,
  askId: string,
): boolean {
  const targetLower = askId.trim().toLowerCase();
  const tokens = tokenizeHeader(header);
  return tokens.some((token, idx) =>
    matchesAskToken(token, tokens[idx + 1], targetLower),
  );
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") {
      return trimmed;
    }
  }
  return "";
}

export function extractAskEnvelopeScopes(
  text: string,
  askId: string,
): readonly AskEnvelopeScope[] {
  if (text === "" || !isNonEmptyString(askId)) {
    return [];
  }
  const scopes: AskEnvelopeScope[] = [];
  for (const env of parsePatmatEnvelopes(text)) {
    if (!hasExplicitAskReplyReference(env.header, askId)) {
      continue;
    }
    scopes.push({
      body: env.body,
      anchoredAckText: env.closedByHc ? env.body : firstNonEmptyLine(env.body),
      hasDelimitedMultilineBody: env.closedByHc,
    });
  }
  return scopes;
}
