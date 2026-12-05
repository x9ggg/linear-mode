import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type {
  CommentToken,
  LexResult,
  ParsedFile,
  Token,
  TokenKind,
} from "./types.ts";

interface LexState {
  readonly source: string;
  pos: number;
  line: number;
  readonly tokens: Token[];
  readonly comments: CommentToken[];
  readonly templateBraceDepths: number[];
}

export const ALL_CHECK_DIRS = ["src", "scripts", "bin", "tests"] as const;

const SKIP_DIRS: ReadonlySet<string> = new Set([".git", "node_modules"]);
const WHITESPACE_CHARS: ReadonlySet<string> = new Set([" ", "\t", "\r", "\n"]);
const QUOTE_CHARS: ReadonlySet<string> = new Set(['"', "'"]);
const BRACE_CHARS: ReadonlySet<string> = new Set(["{", "}"]);

const MULTI_CHAR_PUNCT_3: ReadonlySet<string> = new Set([
  "===",
  "!==",
  "...",
  ">>>",
  "**=",
  "&&=",
  "||=",
  "??=",
]);

const MULTI_CHAR_PUNCT_2: ReadonlySet<string> = new Set([
  "==",
  "!=",
  "<=",
  ">=",
  "=>",
  "&&",
  "||",
  "??",
  "?.",
  "++",
  "--",
  "<<",
  ">>",
  "**",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
]);

const REGEX_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

const NON_REGEX_PREV_PUNCT: ReadonlySet<string> = new Set([
  ")",
  "]",
  "++",
  "--",
]);

export function toPosixPath(filePath: string): string {
  return filePath.split(sep).join("/");
}

export function isIdent(tok: Token | undefined, text?: string): boolean {
  if (tok === undefined || tok.kind !== "ident") {
    return false;
  }
  return text === undefined || tok.text === text;
}

export function isTokenIn(
  tok: Token | undefined,
  kind: TokenKind,
  allowed: ReadonlySet<string>,
): boolean {
  return tok !== undefined && tok.kind === kind && allowed.has(tok.text);
}

export function isPunct(tok: Token | undefined, text: string): boolean {
  return tok !== undefined && tok.kind === "punct" && tok.text === text;
}

export function updateBraceDepth(depth: number, tok: Token): number {
  if (isPunct(tok, "{")) {
    return depth + 1;
  }
  if (isPunct(tok, "}")) {
    return Math.max(0, depth - 1);
  }
  return depth;
}

export function walkTopLevelTokens(
  tokens: readonly Token[],
  visit: (index: number) => number | undefined,
): void {
  let depth = 0;
  for (let i = 0; i < tokens.length; ) {
    const tok = tokens[i];
    if (tok === undefined) {
      break;
    }
    if (depth === 0) {
      const nextIndex = visit(i);
      if (nextIndex !== undefined) {
        i = nextIndex;
        continue;
      }
    }
    depth = updateBraceDepth(depth, tok);
    i += 1;
  }
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch);
}

function advanceChar(state: LexState): string {
  const ch = state.source[state.pos] ?? "";
  state.pos += 1;
  if (ch === "\n") {
    state.line += 1;
  }
  return ch;
}

function canStartRegex(prev: Token | undefined): boolean {
  if (prev === undefined) {
    return true;
  }
  if (prev.kind === "punct") {
    return !NON_REGEX_PREV_PUNCT.has(prev.text);
  }
  if (prev.kind === "ident") {
    return REGEX_PREFIX_KEYWORDS.has(prev.text);
  }
  return false;
}

function scanLineComment(state: LexState): void {
  const startLine = state.line;
  const start = state.pos;
  state.pos += 2;
  while (state.pos < state.source.length && state.source[state.pos] !== "\n") {
    state.pos += 1;
  }
  state.comments.push({
    text: state.source.slice(start, state.pos),
    line: startLine,
  });
}

function scanBlockComment(state: LexState): void {
  const startLine = state.line;
  const start = state.pos;
  state.pos += 2;
  while (state.pos < state.source.length) {
    if (
      state.source[state.pos] === "*" &&
      state.source[state.pos + 1] === "/"
    ) {
      state.pos += 2;
      break;
    }
    advanceChar(state);
  }
  state.comments.push({
    text: state.source.slice(start, state.pos),
    line: startLine,
  });
}

function consumeRegexFlags(state: LexState): void {
  while (
    state.pos < state.source.length &&
    isIdentStart(state.source[state.pos] ?? "")
  ) {
    state.pos += 1;
  }
}

function nextRegexClassState(ch: string, inClass: boolean): boolean {
  if (ch === "[") {
    return true;
  }
  return ch === "]" ? false : inClass;
}

function advanceRegexBody(state: LexState): void {
  let inClass = false;
  while (state.pos < state.source.length) {
    const ch = state.source[state.pos];
    if (ch === undefined || ch === "\n") {
      return;
    }
    if (ch === "\\") {
      state.pos += 2;
      continue;
    }
    if (ch === "/" && !inClass) {
      state.pos += 1;
      consumeRegexFlags(state);
      return;
    }
    inClass = nextRegexClassState(ch, inClass);
    state.pos += 1;
  }
}

function scanRegexLiteral(state: LexState): void {
  const startLine = state.line;
  const start = state.pos;
  state.pos += 1;
  advanceRegexBody(state);
  state.tokens.push({
    kind: "regex",
    text: state.source.slice(start, state.pos),
    line: startLine,
  });
}

function scanStringLiteral(state: LexState, quote: string): void {
  const startLine = state.line;
  state.pos += 1;
  let value = "";
  while (state.pos < state.source.length) {
    const ch = advanceChar(state);
    if (ch === "\\") {
      if (state.pos < state.source.length) {
        value += advanceChar(state);
      }
      continue;
    }
    if (ch === quote) {
      break;
    }
    value += ch;
  }
  state.tokens.push({ kind: "string", text: value, line: startLine });
}

function scanTemplateChunk(state: LexState): void {
  const startLine = state.line;
  let value = "";
  while (state.pos < state.source.length) {
    const ch = state.source[state.pos];
    if (ch === undefined) {
      break;
    }
    if (ch === "\\") {
      advanceChar(state);
      if (state.pos < state.source.length) {
        value += advanceChar(state);
      }
      continue;
    }
    if (ch === "`") {
      state.pos += 1;
      state.tokens.push({ kind: "template", text: value, line: startLine });
      return;
    }
    if (ch === "$" && state.source[state.pos + 1] === "{") {
      state.tokens.push({ kind: "template", text: value, line: startLine });
      state.pos += 2;
      state.templateBraceDepths.push(0);
      state.tokens.push({ kind: "punct", text: "${", line: state.line });
      return;
    }
    value += advanceChar(state);
  }
  state.tokens.push({ kind: "template", text: value, line: startLine });
}

function scanBraceToken(state: LexState, ch: string): void {
  const line = state.line;
  state.pos += 1;
  const topIndex = state.templateBraceDepths.length - 1;
  if (ch === "{") {
    if (topIndex >= 0) {
      state.templateBraceDepths[topIndex] =
        (state.templateBraceDepths[topIndex] ?? 0) + 1;
    }
    state.tokens.push({ kind: "punct", text: "{", line });
    return;
  }
  if (topIndex >= 0) {
    const depth = state.templateBraceDepths[topIndex] ?? 0;
    if (depth === 0) {
      state.templateBraceDepths.pop();
      state.tokens.push({ kind: "punct", text: "}", line });
      scanTemplateChunk(state);
      return;
    }
    state.templateBraceDepths[topIndex] = depth - 1;
  }
  state.tokens.push({ kind: "punct", text: "}", line });
}

function scanSlash(state: LexState): void {
  const next = state.source[state.pos + 1];
  if (next === "/") {
    scanLineComment(state);
    return;
  }
  if (next === "*") {
    scanBlockComment(state);
    return;
  }
  const prev = state.tokens[state.tokens.length - 1];
  if (canStartRegex(prev)) {
    scanRegexLiteral(state);
    return;
  }
  scanPunctuation(state);
}

function scanIdentifier(state: LexState): void {
  const start = state.pos;
  const line = state.line;
  while (
    state.pos < state.source.length &&
    isIdentPart(state.source[state.pos] ?? "")
  ) {
    state.pos += 1;
  }
  state.tokens.push({
    kind: "ident",
    text: state.source.slice(start, state.pos),
    line,
  });
}

function scanNumber(state: LexState): void {
  const start = state.pos;
  const line = state.line;
  while (state.pos < state.source.length) {
    const ch = state.source[state.pos] ?? "";
    if (!isIdentPart(ch) && ch !== ".") {
      break;
    }
    state.pos += 1;
  }
  state.tokens.push({
    kind: "number",
    text: state.source.slice(start, state.pos),
    line,
  });
}

function scanPunctuation(state: LexState): void {
  const line = state.line;
  const three = state.source.slice(state.pos, state.pos + 3);
  if (MULTI_CHAR_PUNCT_3.has(three)) {
    state.pos += 3;
    state.tokens.push({ kind: "punct", text: three, line });
    return;
  }
  const two = state.source.slice(state.pos, state.pos + 2);
  if (MULTI_CHAR_PUNCT_2.has(two)) {
    state.pos += 2;
    state.tokens.push({ kind: "punct", text: two, line });
    return;
  }
  const one = advanceChar(state);
  state.tokens.push({ kind: "punct", text: one, line });
}

function scanCodeOrPunct(state: LexState, ch: string): void {
  if (BRACE_CHARS.has(ch)) {
    scanBraceToken(state, ch);
    return;
  }
  if (isIdentStart(ch)) {
    scanIdentifier(state);
    return;
  }
  if (isDigit(ch)) {
    scanNumber(state);
    return;
  }
  scanPunctuation(state);
}

function scanNextToken(state: LexState): void {
  const ch = state.source[state.pos];
  if (ch === undefined) {
    return;
  }
  if (WHITESPACE_CHARS.has(ch)) {
    advanceChar(state);
    return;
  }
  if (ch === "/") {
    scanSlash(state);
    return;
  }
  if (QUOTE_CHARS.has(ch)) {
    scanStringLiteral(state, ch);
    return;
  }
  if (ch === "`") {
    state.pos += 1;
    scanTemplateChunk(state);
    return;
  }
  scanCodeOrPunct(state, ch);
}

export function lexTypeScript(source: string): LexResult {
  const state: LexState = {
    source,
    pos: 0,
    line: 1,
    tokens: [],
    comments: [],
    templateBraceDepths: [],
  };
  if (source.startsWith("#!")) {
    while (state.pos < source.length && source[state.pos] !== "\n") {
      state.pos += 1;
    }
  }
  while (state.pos < state.source.length) {
    scanNextToken(state);
  }
  return { tokens: state.tokens, comments: state.comments };
}

function walkTsFiles(dirPath: string, results: string[]): void {
  if (!existsSync(dirPath)) {
    return;
  }
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) {
        walkTsFiles(join(dirPath, entry.name), results);
      }
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(join(dirPath, entry.name));
    }
  }
}

export function loadParsedFiles(
  rootDir: string,
  dirs: readonly string[],
): readonly ParsedFile[] {
  const absRoot = resolve(rootDir);
  const absPaths: string[] = [];
  for (const dir of dirs) {
    walkTsFiles(join(absRoot, dir), absPaths);
  }
  return absPaths
    .map((absPath) => ({
      relPath: toPosixPath(relative(absRoot, absPath)),
      absPath,
      lex: lexTypeScript(readFileSync(absPath, "utf8")),
    }))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
}
