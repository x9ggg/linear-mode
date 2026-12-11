import { isNonEmptyString } from "../../domain/guards.ts";
import {
  escapeRegExp,
  extractLastJsonObject,
  extractLeadingJsonObject,
  stripTrailingAfterLeadingJsonObject,
} from "../../domain/text-scan.ts";
import {
  type AskEnvelopeScope,
  extractAskEnvelopeScopes,
  extractFramedPayloadBlock,
  type FramedPayloadBlock,
  type FreshPaneDelta,
  stripPaneTuiChrome,
} from "../../transport/index.ts";

const ACK_ONLY_REMAINDER_PATTERN = /^(?:ack(?:nowledged)?[:\-\s]*)?$/i;
const INLINE_ACK_SEPARATOR_PATTERN =
  /^(?:[\s:\-]+|ack(?:nowledged)?(?=[\s:\-{]))+/i;

export interface DispatchAskCorrelation {
  readonly formattedTag: string;
  readonly askId: string;
}

export interface CreatorPaneReplyQuery {
  readonly paneDelta: FreshPaneDelta;
  readonly correlation: DispatchAskCorrelation;
}

interface TaggedCompletionMatch {
  readonly markerLine: string;
  readonly payload: string;
}

function isAckOnlyText(
  text: string | undefined,
  formattedTag: string,
): boolean {
  if (!isNonEmptyString(text)) {
    return true;
  }
  if (!text.includes(formattedTag)) {
    return false;
  }
  const remainder = text.replaceAll(formattedTag, "").trim();
  return ACK_ONLY_REMAINDER_PATTERN.test(remainder);
}

export function isAckOrNoiseOnlyReply(
  text: string | undefined,
  formattedTag: string,
): boolean {
  if (!isNonEmptyString(text)) {
    return true;
  }
  const stripped = stripPaneTuiChrome(text);
  if (stripped === "") {
    return true;
  }
  return isAckOnlyText(stripped, formattedTag);
}

function resolveInlineTaggedPayload(block: FramedPayloadBlock): string {
  if (!block.inline.startsWith("{")) {
    return block.inline;
  }
  return (
    extractLeadingJsonObject(block.inline) ??
    extractLeadingJsonObject(block.combined) ??
    block.inline
  );
}

function resolveMultilineTaggedPayload(
  trailing: string,
  precedingLines: readonly string[],
): string {
  const leadingJson = extractLeadingJsonObject(trailing);
  if (leadingJson !== undefined) {
    return leadingJson;
  }
  const cleaned = stripPaneTuiChrome(trailing);
  if (cleaned !== "") {
    return stripTrailingAfterLeadingJsonObject(cleaned);
  }
  return extractLastJsonObject(precedingLines.join("\n")) ?? "";
}

function resolveTaggedMatchPayload(
  rawInline: string,
  lines: readonly string[],
  markerIdx: number,
  markerPattern: RegExp,
): string {
  const block = extractFramedPayloadBlock(
    rawInline,
    lines.slice(markerIdx + 1),
    (line) => markerPattern.test(line),
  );
  return rawInline !== ""
    ? resolveInlineTaggedPayload(block)
    : resolveMultilineTaggedPayload(block.trailing, lines.slice(0, markerIdx));
}

function collectLineAnchoredTaggedMatches(
  text: string,
  formattedTag: string,
): readonly TaggedCompletionMatch[] {
  if (text === "" || !isNonEmptyString(formattedTag)) {
    return [];
  }
  const markerPattern = new RegExp(
    `^\\s*(?:REPLY|DONE)\\s+${escapeRegExp(formattedTag)}(?:\\s+(.*))?$`,
  );
  const lines = text.split(/\r?\n/);
  const matches: TaggedCompletionMatch[] = [];
  for (const [markerIdx, line] of lines.entries()) {
    const match = markerPattern.exec(line);
    if (match === null) {
      continue;
    }
    matches.push({
      markerLine: line.trim(),
      payload: resolveTaggedMatchPayload(
        (match[1] ?? "").trim(),
        lines,
        markerIdx,
        markerPattern,
      ),
    });
  }
  return matches;
}

function formatTaggedCompletionMatch(match: TaggedCompletionMatch): string {
  return match.payload !== "" ? match.payload : match.markerLine;
}

function extractLatestTaggedMatch(
  text: string,
  formattedTag: string,
): string | undefined {
  const candidate = collectLineAnchoredTaggedMatches(text, formattedTag).at(-1);
  return candidate !== undefined
    ? formatTaggedCompletionMatch(candidate)
    : undefined;
}

function countMatchingItems<T>(
  items: readonly T[],
  predicate: (item: T) => boolean,
): number {
  let count = 0;
  for (const item of items) {
    if (predicate(item)) {
      count += 1;
    }
  }
  return count;
}

function selectLatestFreshItem<T>(
  paneDelta: FreshPaneDelta,
  collect: (text: string) => readonly T[],
  equals: (left: T, right: T) => boolean,
): T | undefined {
  const currentItems = collect(paneDelta.delta);
  const candidate = currentItems.at(-1);
  if (candidate === undefined) {
    return undefined;
  }
  if (!isNonEmptyString(paneDelta.unstrippedBaseline)) {
    return candidate;
  }
  const baselineItems = collect(paneDelta.unstrippedBaseline);
  const matchesCandidate = (item: T): boolean => equals(item, candidate);
  return countMatchingItems(currentItems, matchesCandidate) >
    countMatchingItems(baselineItems, matchesCandidate)
    ? candidate
    : undefined;
}

function hasFreshCountBeyondBaseline(
  paneDelta: FreshPaneDelta,
  countInText: (text: string) => number,
): boolean {
  const currentCount = countInText(paneDelta.delta);
  if (currentCount === 0) {
    return false;
  }
  if (!isNonEmptyString(paneDelta.unstrippedBaseline)) {
    return true;
  }
  return currentCount > countInText(paneDelta.unstrippedBaseline);
}

function areTaggedMatchesEqual(
  left: TaggedCompletionMatch,
  right: TaggedCompletionMatch,
): boolean {
  return left.markerLine === right.markerLine && left.payload === right.payload;
}

export function extractLineAnchoredTaggedReply(
  paneDelta: FreshPaneDelta,
  formattedTag: string,
): string | undefined {
  const candidate = selectLatestFreshItem(
    paneDelta,
    (text) => collectLineAnchoredTaggedMatches(text, formattedTag),
    areTaggedMatchesEqual,
  );
  return candidate !== undefined
    ? formatTaggedCompletionMatch(candidate)
    : undefined;
}

function extractInlineAckJson(
  text: string,
  formattedTag: string,
): string | undefined {
  const tagIdx = text.indexOf(formattedTag);
  if (tagIdx === -1) {
    return undefined;
  }
  const beforeTag = text.slice(0, tagIdx).trim();
  if (!ACK_ONLY_REMAINDER_PATTERN.test(beforeTag)) {
    return undefined;
  }
  const afterTag = text
    .slice(tagIdx + formattedTag.length)
    .replace(INLINE_ACK_SEPARATOR_PATTERN, "");
  return extractLeadingJsonObject(afterTag);
}

function resolveAckPrefixedJson(
  text: string,
  formattedTag: string,
): { readonly leadingAck: boolean; readonly json: string | undefined } {
  if (!isNonEmptyString(formattedTag)) {
    return { leadingAck: false, json: undefined };
  }
  const newlineIdx = text.search(/\r?\n/);
  if (newlineIdx !== -1) {
    const firstLine = text.slice(0, newlineIdx).trim();
    if (isAckOnlyText(firstLine, formattedTag)) {
      return {
        leadingAck: true,
        json: extractLeadingJsonObject(text.slice(newlineIdx)),
      };
    }
  }
  const inlineJson = extractInlineAckJson(text, formattedTag);
  return inlineJson !== undefined
    ? { leadingAck: true, json: inlineJson }
    : { leadingAck: false, json: undefined };
}

export function normalizeCompletionReplyText(
  text: string,
  formattedTag: string,
): string {
  const trimmed = text.trim();
  if (trimmed === "") {
    return "";
  }
  const tagged = extractLatestTaggedMatch(trimmed, formattedTag);
  if (tagged !== undefined) {
    return tagged;
  }
  const ackPrefixed = resolveAckPrefixedJson(trimmed, formattedTag);
  return ackPrefixed.json ?? stripTrailingAfterLeadingJsonObject(trimmed);
}

function resolveUnclosedEnvelopeBody(body: string): string | undefined {
  const leadingJson = extractLeadingJsonObject(body);
  if (leadingJson !== undefined) {
    return leadingJson;
  }
  const cleaned = stripPaneTuiChrome(body);
  return cleaned !== "" ? cleaned : undefined;
}

function resolveNonTaggedEnvelopeBody(
  scope: AskEnvelopeScope,
  formattedTag: string,
): string | undefined {
  const ackPrefixed = resolveAckPrefixedJson(scope.body, formattedTag);
  if (ackPrefixed.json !== undefined) {
    return ackPrefixed.json;
  }
  if (ackPrefixed.leadingAck && !scope.hasDelimitedMultilineBody) {
    return undefined;
  }
  if (!scope.hasDelimitedMultilineBody) {
    return resolveUnclosedEnvelopeBody(scope.body);
  }
  return stripTrailingAfterLeadingJsonObject(scope.body);
}

function resolveEnvelopeReplyBody(
  scope: AskEnvelopeScope,
  formattedTag: string,
): string | undefined {
  if (scope.body === "") {
    return undefined;
  }
  const tagged = extractLatestTaggedMatch(scope.body, formattedTag);
  if (tagged !== undefined) {
    return tagged;
  }
  if (isAckOrNoiseOnlyReply(scope.body, formattedTag)) {
    return undefined;
  }
  return resolveNonTaggedEnvelopeBody(scope, formattedTag);
}

function collectAskScopedEnvelopeReplies(
  text: string,
  correlation: DispatchAskCorrelation,
): readonly string[] {
  const replies: string[] = [];
  for (const scope of extractAskEnvelopeScopes(text, correlation.askId)) {
    const body = resolveEnvelopeReplyBody(scope, correlation.formattedTag);
    if (body !== undefined) {
      replies.push(body);
    }
  }
  return replies;
}

function findAskScopedEnvelopeReply(
  query: CreatorPaneReplyQuery,
): string | undefined {
  return selectLatestFreshItem(
    query.paneDelta,
    (text) => collectAskScopedEnvelopeReplies(text, query.correlation),
    (left, right) => left === right,
  );
}

function hasValidAskCorrelation(correlation: DispatchAskCorrelation): boolean {
  return (
    isNonEmptyString(correlation.formattedTag) &&
    isNonEmptyString(correlation.askId)
  );
}

export function hasCreatorPaneAck(query: CreatorPaneReplyQuery): boolean {
  const { paneDelta, correlation } = query;
  if (paneDelta.delta === "" || !hasValidAskCorrelation(correlation)) {
    return false;
  }
  return hasFreshCountBeyondBaseline(paneDelta, (text) =>
    countMatchingItems(
      extractAskEnvelopeScopes(text, correlation.askId),
      (scope) => scope.anchoredAckText.includes(correlation.formattedTag),
    ),
  );
}

export function extractCreatorPaneLiveReply(
  query: CreatorPaneReplyQuery,
): string | undefined {
  if (query.paneDelta.delta === "") {
    return undefined;
  }
  const envelopeReply = findAskScopedEnvelopeReply(query);
  if (envelopeReply !== undefined) {
    return envelopeReply;
  }
  return extractLineAnchoredTaggedReply(
    query.paneDelta,
    query.correlation.formattedTag,
  );
}

export function extractRosterDoneReply(
  doing: string | undefined,
  workerDelta: string | undefined,
  formattedTag: string,
): string | undefined {
  if (!isNonEmptyString(doing)) {
    return undefined;
  }
  const tagged = collectLineAnchoredTaggedMatches(doing, formattedTag).at(-1);
  if (tagged === undefined) {
    return undefined;
  }
  if (tagged.payload !== "") {
    return tagged.payload;
  }
  if (workerDelta === undefined || workerDelta === "") {
    return tagged.markerLine;
  }
  return extractLastJsonObject(workerDelta) ?? workerDelta;
}
