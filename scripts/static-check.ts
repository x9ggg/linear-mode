import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type StaticCheckRule =
  | "esm-value-cycle"
  | "domain-root-import"
  | "unsafe-ts-escape"
  | "dead-export"
  | "test-reads-src";

export interface StaticDiagnostic {
  readonly rule: StaticCheckRule;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface StaticCheckResult {
  readonly ok: boolean;
  readonly diagnostics: readonly StaticDiagnostic[];
}

type TokenKind = "ident" | "string" | "number" | "punct" | "regex" | "template";

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly line: number;
}

interface CommentToken {
  readonly text: string;
  readonly line: number;
}

interface LexResult {
  readonly tokens: readonly Token[];
  readonly comments: readonly CommentToken[];
}

interface LexState {
  readonly source: string;
  pos: number;
  line: number;
  readonly tokens: Token[];
  readonly comments: CommentToken[];
  readonly templateBraceDepths: number[];
}

interface ParsedFile {
  readonly relPath: string;
  readonly absPath: string;
  readonly lex: LexResult;
}

interface ModuleSpec {
  readonly kind: "import" | "export";
  readonly specifier: string;
  readonly line: number;
  readonly isTypeOnly: boolean;
}

interface ExportedSymbol {
  readonly name: string;
  readonly kind: "value" | "type";
  readonly line: number;
  readonly declOccurrences?: number;
  readonly reexportSource?: string;
}

interface DelimiterDepth {
  paren: number;
  bracket: number;
  brace: number;
}

const ALL_CHECK_DIRS = ["src", "scripts", "bin", "tests"] as const;
const SKIP_DIRS: ReadonlySet<string> = new Set([".git", "node_modules"]);
const WHITESPACE_CHARS: ReadonlySet<string> = new Set([" ", "\t", "\r", "\n"]);
const QUOTE_CHARS: ReadonlySet<string> = new Set(['"', "'"]);
const BRACE_CHARS: ReadonlySet<string> = new Set(["{", "}"]);
const REEXPORT_START_PUNCT: ReadonlySet<string> = new Set(["{", "*"]);
const IMPORT_NON_STATIC_PUNCT: ReadonlySet<string> = new Set(["(", "."]);
const MEMBER_ACCESS_PUNCT: ReadonlySet<string> = new Set([".", "?."]);
const EXPORT_MODIFIER_KEYWORDS: ReadonlySet<string> = new Set([
  "async",
  "abstract",
]);
const EXPORT_TYPE_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "interface",
  "enum",
]);
const EXPORT_VALUE_KEYWORDS: ReadonlySet<string> = new Set([
  "function",
  "class",
  "const",
  "let",
  "var",
]);
const VAR_DECL_KEYWORDS: ReadonlySet<string> = new Set(["const", "let", "var"]);
const TEMP_DIR_SOURCES: ReadonlySet<string> = new Set([
  "mkdtempSync",
  "tmpdir",
]);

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

const UNARY_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "throw",
  "case",
  "yield",
  "await",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "else",
  "do",
  "new",
  "extends",
  "default",
]);

const POSTFIX_FOLLOW_KEYWORDS: ReadonlySet<string> = new Set([
  "in",
  "instanceof",
  "as",
  "satisfies",
  "of",
  "is",
]);

const AS_NON_TYPE_NEXT_PUNCT: ReadonlySet<string> = new Set([
  ":",
  ",",
  ";",
  "=",
  ")",
  "}",
  "]",
  ".",
  "?.",
]);

const AS_DECL_PREV_KEYWORDS: ReadonlySet<string> = new Set([
  "const",
  "let",
  "var",
  "function",
  "class",
  "interface",
  "type",
  "get",
  "set",
]);

const TS_DIRECTIVE_PATTERN = /@ts-(?:ignore|expect-error|nocheck)\b/g;

function toPosixPath(filePath: string): string {
  return filePath.split(sep).join("/");
}

function isIdent(tok: Token | undefined, text?: string): boolean {
  if (tok === undefined || tok.kind !== "ident") {
    return false;
  }
  return text === undefined || tok.text === text;
}

function isTokenIn(
  tok: Token | undefined,
  kind: TokenKind,
  allowed: ReadonlySet<string>,
): boolean {
  return tok !== undefined && tok.kind === kind && allowed.has(tok.text);
}

function isPunct(tok: Token | undefined, text: string): boolean {
  return tok !== undefined && tok.kind === "punct" && tok.text === text;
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

function loadParsedFiles(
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

function lexTypeScript(source: string): LexResult {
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

function splitCommaGroups(
  tokens: readonly Token[],
): readonly (readonly Token[])[] {
  const groups: Token[][] = [];
  let current: Token[] = [];
  for (const tok of tokens) {
    if (isPunct(tok, ",")) {
      if (current.length > 0) {
        groups.push(current);
        current = [];
      }
      continue;
    }
    current.push(tok);
  }
  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
}

function isInlineTypeSpecifier(group: readonly Token[]): boolean {
  return (
    isIdent(group[0], "type") &&
    isIdent(group[1]) &&
    !isIdent(group[1], "as")
  );
}

function isTypeKeywordClause(clause: readonly Token[]): boolean {
  if (!isIdent(clause[0], "type")) {
    return false;
  }
  const second = clause[1];
  if (isTokenIn(second, "punct", REEXPORT_START_PUNCT)) {
    return true;
  }
  return isIdent(second) && !isIdent(second, "from");
}

function isTypeOnlyClause(clause: readonly Token[]): boolean {
  if (isTypeKeywordClause(clause)) {
    return true;
  }
  if (
    isPunct(clause[0], "{") &&
    isPunct(clause[clause.length - 1], "}")
  ) {
    const groups = splitCommaGroups(clause.slice(1, -1));
    return groups.length > 0 && groups.every(isInlineTypeSpecifier);
  }
  return false;
}

function isFromStringAt(tokens: readonly Token[], index: number): boolean {
  return isIdent(tokens[index], "from") && tokens[index + 1]?.kind === "string";
}

function updateBraceDepth(depth: number, tok: Token): number {
  if (isPunct(tok, "{")) {
    return depth + 1;
  }
  if (isPunct(tok, "}")) {
    return Math.max(0, depth - 1);
  }
  return depth;
}

function findFromClauseEnd(
  tokens: readonly Token[],
  startIndex: number,
): number {
  let depth = 0;
  for (let i = startIndex; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) {
      break;
    }
    if (depth === 0 && isPunct(tok, ";")) {
      return -1;
    }
    if (depth === 0 && isFromStringAt(tokens, i)) {
      return i;
    }
    depth = updateBraceDepth(depth, tok);
  }
  return -1;
}

function buildClauseModuleSpec(
  kind: "import" | "export",
  tokens: readonly Token[],
  index: number,
  line: number,
): { readonly spec?: ModuleSpec; readonly nextIndex: number } {
  const fromIndex = findFromClauseEnd(tokens, index + 1);
  if (fromIndex < 0) {
    return { nextIndex: index + 1 };
  }
  const strTok = tokens[fromIndex + 1];
  if (strTok === undefined || strTok.kind !== "string") {
    return { nextIndex: index + 1 };
  }
  return {
    spec: {
      kind,
      specifier: strTok.text,
      line,
      isTypeOnly: isTypeOnlyClause(tokens.slice(index + 1, fromIndex)),
    },
    nextIndex: fromIndex + 2,
  };
}

function parseImportAt(
  tokens: readonly Token[],
  index: number,
): { readonly spec?: ModuleSpec; readonly nextIndex: number } {
  const kw = tokens[index];
  const next = tokens[index + 1];
  if (kw === undefined || next === undefined) {
    return { nextIndex: index + 1 };
  }
  if (isTokenIn(next, "punct", IMPORT_NON_STATIC_PUNCT)) {
    return { nextIndex: index + 1 };
  }
  if (next.kind === "string") {
    return {
      spec: {
        kind: "import",
        specifier: next.text,
        line: kw.line,
        isTypeOnly: false,
      },
      nextIndex: index + 2,
    };
  }
  return buildClauseModuleSpec("import", tokens, index, kw.line);
}

function canStartReexport(tokens: readonly Token[], index: number): boolean {
  const first = tokens[index + 1];
  if (isTokenIn(first, "punct", REEXPORT_START_PUNCT)) {
    return true;
  }
  return (
    isIdent(first, "type") &&
    isTokenIn(tokens[index + 2], "punct", REEXPORT_START_PUNCT)
  );
}

function tryParseModuleSpecAt(
  tokens: readonly Token[],
  index: number,
): { readonly spec?: ModuleSpec; readonly nextIndex: number } | undefined {
  const tok = tokens[index];
  if (
    tok === undefined ||
    isTokenIn(tokens[index - 1], "punct", MEMBER_ACCESS_PUNCT)
  ) {
    return undefined;
  }
  if (isIdent(tok, "import")) {
    return parseImportAt(tokens, index);
  }
  if (isIdent(tok, "export") && canStartReexport(tokens, index)) {
    return buildClauseModuleSpec("export", tokens, index, tok.line);
  }
  return undefined;
}

function parseModuleSpecs(tokens: readonly Token[]): readonly ModuleSpec[] {
  const specs: ModuleSpec[] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; ) {
    const tok = tokens[i];
    if (tok === undefined) {
      break;
    }
    if (depth === 0) {
      const parsed = tryParseModuleSpecAt(tokens, i);
      if (parsed !== undefined) {
        if (parsed.spec !== undefined) {
          specs.push(parsed.spec);
        }
        i = parsed.nextIndex;
        continue;
      }
    }
    depth = updateBraceDepth(depth, tok);
    i += 1;
  }
  return specs;
}

function resolveRelativeTsTarget(
  importerAbsPath: string,
  specifier: string,
  knownRelPaths: ReadonlySet<string>,
  absRoot: string,
): string | undefined {
  if (!specifier.startsWith(".")) {
    return undefined;
  }
  const base = resolve(dirname(importerAbsPath), specifier);
  const candidates = [base, `${base}.ts`, join(base, "index.ts")];
  if (base.endsWith(".js")) {
    candidates.push(`${base.slice(0, -3)}.ts`);
  }
  for (const candidate of candidates) {
    const rel = toPosixPath(relative(absRoot, candidate));
    if (knownRelPaths.has(rel)) {
      return rel;
    }
  }
  return undefined;
}

function canonicalCycleKey(nodes: readonly string[]): string {
  const minNode = [...nodes].sort((a, b) => a.localeCompare(b))[0] ?? "";
  const minIdx = Math.max(0, nodes.indexOf(minNode));
  return [...nodes.slice(minIdx), ...nodes.slice(0, minIdx)].join("->");
}

function buildValueImportGraph(
  srcFiles: readonly ParsedFile[],
  absRoot: string,
): ReadonlyMap<
  string,
  readonly { readonly target: string; readonly line: number }[]
> {
  const knownRelPaths = new Set(srcFiles.map((file) => file.relPath));
  const graph = new Map<
    string,
    readonly { readonly target: string; readonly line: number }[]
  >();
  for (const file of srcFiles) {
    const edges: { readonly target: string; readonly line: number }[] = [];
    for (const spec of parseModuleSpecs(file.lex.tokens)) {
      if (spec.isTypeOnly) {
        continue;
      }
      const target = resolveRelativeTsTarget(
        file.absPath,
        spec.specifier,
        knownRelPaths,
        absRoot,
      );
      if (target !== undefined) {
        edges.push({ target, line: spec.line });
      }
    }
    graph.set(file.relPath, edges);
  }
  return graph;
}

interface CycleDfsContext {
  readonly graph: ReadonlyMap<
    string,
    readonly { readonly target: string; readonly line: number }[]
  >;
  readonly visitState: Map<string, 1 | 2>;
  readonly stack: string[];
  readonly seenCycles: Set<string>;
  readonly diagnostics: StaticDiagnostic[];
}

function dfsValueCycles(node: string, ctx: CycleDfsContext): void {
  ctx.visitState.set(node, 1);
  ctx.stack.push(node);
  for (const edge of ctx.graph.get(node) ?? []) {
    const targetState = ctx.visitState.get(edge.target);
    if (targetState === 1) {
      const startIndex = ctx.stack.indexOf(edge.target);
      const cycleLoop = ctx.stack.slice(startIndex);
      const key = canonicalCycleKey(cycleLoop);
      if (!ctx.seenCycles.has(key)) {
        ctx.seenCycles.add(key);
        const chain = [...cycleLoop, edge.target].join(" -> ");
        ctx.diagnostics.push({
          rule: "esm-value-cycle",
          file: node,
          line: edge.line,
          message: `Circular ESM value import detected: ${chain}`,
        });
      }
      continue;
    }
    if (targetState === undefined) {
      dfsValueCycles(edge.target, ctx);
    }
  }
  ctx.stack.pop();
  ctx.visitState.set(node, 2);
}

export function checkValueImportCycles(
  rootDir: string,
): readonly StaticDiagnostic[] {
  const absRoot = resolve(rootDir);
  const srcFiles = loadParsedFiles(absRoot, ["src"]);
  const ctx: CycleDfsContext = {
    graph: buildValueImportGraph(srcFiles, absRoot),
    visitState: new Map(),
    stack: [],
    seenCycles: new Set(),
    diagnostics: [],
  };
  for (const file of srcFiles) {
    if (!ctx.visitState.has(file.relPath)) {
      dfsValueCycles(file.relPath, ctx);
    }
  }
  return ctx.diagnostics;
}

function isSpecifierInsideSrc(
  importerAbsPath: string,
  specifier: string,
  srcRootAbs: string,
): boolean {
  if (!specifier.startsWith(".")) {
    return false;
  }
  const resolved = resolve(dirname(importerAbsPath), specifier);
  const rel = toPosixPath(relative(srcRootAbs, resolved));
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/");
}

export function checkDomainRootImports(
  rootDir: string,
): readonly StaticDiagnostic[] {
  const absRoot = resolve(rootDir);
  const domainRootAbs = join(absRoot, "src", "domain", "types.ts");
  if (!existsSync(domainRootAbs)) {
    return [];
  }
  const srcRootAbs = join(absRoot, "src");
  const lex = lexTypeScript(readFileSync(domainRootAbs, "utf8"));
  const diagnostics: StaticDiagnostic[] = [];
  for (const spec of parseModuleSpecs(lex.tokens)) {
    if (isSpecifierInsideSrc(domainRootAbs, spec.specifier, srcRootAbs)) {
      diagnostics.push({
        rule: "domain-root-import",
        file: "src/domain/types.ts",
        line: spec.line,
        message: `Domain root src/domain/types.ts must not import from src/: "${spec.specifier}"`,
      });
    }
  }
  return diagnostics;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") {
      count += 1;
    }
  }
  return count;
}

function collectTsDirectiveDiagnostics(
  file: ParsedFile,
  out: StaticDiagnostic[],
): void {
  for (const comment of file.lex.comments) {
    TS_DIRECTIVE_PATTERN.lastIndex = 0;
    let match = TS_DIRECTIVE_PATTERN.exec(comment.text);
    while (match !== null) {
      const line =
        comment.line + countNewlines(comment.text.slice(0, match.index));
      out.push({
        rule: "unsafe-ts-escape",
        file: file.relPath,
        line,
        message: `Forbidden TypeScript directive "${match[0]}"`,
      });
      match = TS_DIRECTIVE_PATTERN.exec(comment.text);
    }
  }
}

function markBraceAsAliases(
  tokens: readonly Token[],
  openBraceIndex: number,
  aliasIndices: Set<number>,
): number {
  let i = openBraceIndex + 1;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === undefined) {
      break;
    }
    if (isPunct(tok, "}")) {
      return i + 1;
    }
    if (isIdent(tok, "as")) {
      aliasIndices.add(i);
    }
    i += 1;
  }
  return i;
}

function isStarAsAt(tokens: readonly Token[], index: number): boolean {
  return isPunct(tokens[index], "*") && isIdent(tokens[index + 1], "as");
}

function markModuleClauseAliases(
  tokens: readonly Token[],
  startIndex: number,
  aliasIndices: Set<number>,
): number {
  let i = startIndex + 1;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === undefined || isPunct(tok, ";") || isIdent(tok, "from")) {
      return i + 1;
    }
    if (isPunct(tok, "{")) {
      return markBraceAsAliases(tokens, i, aliasIndices);
    }
    if (isStarAsAt(tokens, i)) {
      aliasIndices.add(i + 1);
      return i + 2;
    }
    i += 1;
  }
  return i;
}

function tryMarkModuleAliasesAt(
  tokens: readonly Token[],
  index: number,
  aliasIndices: Set<number>,
): number | undefined {
  const tok = tokens[index];
  if (isTokenIn(tokens[index - 1], "punct", MEMBER_ACCESS_PUNCT)) {
    return undefined;
  }
  if (isIdent(tok, "import")) {
    if (isTokenIn(tokens[index + 1], "punct", IMPORT_NON_STATIC_PUNCT)) {
      return undefined;
    }
    return markModuleClauseAliases(tokens, index, aliasIndices);
  }
  if (isIdent(tok, "export") && canStartReexport(tokens, index)) {
    return markModuleClauseAliases(tokens, index, aliasIndices);
  }
  return undefined;
}

function collectImportExportAliasAsIndices(
  tokens: readonly Token[],
): ReadonlySet<number> {
  const aliasIndices = new Set<number>();
  let depth = 0;
  for (let i = 0; i < tokens.length; ) {
    const tok = tokens[i];
    if (tok === undefined) {
      break;
    }
    if (depth === 0) {
      const nextIdx = tryMarkModuleAliasesAt(tokens, i, aliasIndices);
      if (nextIdx !== undefined) {
        i = nextIdx;
        continue;
      }
    }
    depth = updateBraceDepth(depth, tok);
    i += 1;
  }
  return aliasIndices;
}

function isAllowedAsToken(tokens: readonly Token[], index: number): boolean {
  const prev = tokens[index - 1];
  const next = tokens[index + 1];
  if (next === undefined || isIdent(next, "const")) {
    return true;
  }
  if (isTokenIn(prev, "punct", MEMBER_ACCESS_PUNCT)) {
    return true;
  }
  if (isTokenIn(next, "punct", AS_NON_TYPE_NEXT_PUNCT)) {
    return true;
  }
  return isTokenIn(prev, "ident", AS_DECL_PREV_KEYWORDS);
}

function canEndPostfixTarget(prev: Token): boolean {
  if (prev.kind === "punct") {
    return prev.text === ")" || prev.text === "]";
  }
  return prev.kind === "ident" && !UNARY_PREFIX_KEYWORDS.has(prev.text);
}

function canFollowPostfixBang(
  prev: Token,
  next: Token | undefined,
  bangLine: number,
): boolean {
  if (next === undefined || next.line > bangLine) {
    return true;
  }
  if (next.kind === "ident") {
    return POSTFIX_FOLLOW_KEYWORDS.has(next.text);
  }
  return !(isPunct(prev, ")") && isPunct(next, "!"));
}

function isPostfixNonNullBang(
  tokens: readonly Token[],
  index: number,
): boolean {
  const tok = tokens[index];
  const prev = tokens[index - 1];
  if (tok === undefined || prev === undefined || prev.line !== tok.line) {
    return false;
  }
  if (!canEndPostfixTarget(prev)) {
    return false;
  }
  return canFollowPostfixBang(prev, tokens[index + 1], tok.line);
}

function isForbiddenAsAt(
  tokens: readonly Token[],
  index: number,
  aliasAsIndices: ReadonlySet<number>,
): boolean {
  return (
    isIdent(tokens[index], "as") &&
    !aliasAsIndices.has(index) &&
    !isAllowedAsToken(tokens, index)
  );
}

function checkTokenEscapeAt(
  file: ParsedFile,
  tokens: readonly Token[],
  index: number,
  aliasAsIndices: ReadonlySet<number>,
): StaticDiagnostic | undefined {
  const tok = tokens[index];
  if (tok === undefined) {
    return undefined;
  }
  if (isForbiddenAsAt(tokens, index, aliasAsIndices)) {
    return {
      rule: "unsafe-ts-escape",
      file: file.relPath,
      line: tok.line,
      message: "Forbidden non-const 'as' type assertion",
    };
  }
  if (isPunct(tok, "!") && isPostfixNonNullBang(tokens, index)) {
    return {
      rule: "unsafe-ts-escape",
      file: file.relPath,
      line: tok.line,
      message: "Forbidden non-null postfix '!' assertion",
    };
  }
  return undefined;
}

function collectTokenEscapeDiagnostics(
  file: ParsedFile,
  out: StaticDiagnostic[],
): void {
  const tokens = file.lex.tokens;
  const aliasAsIndices = collectImportExportAliasAsIndices(tokens);
  for (let i = 0; i < tokens.length; i += 1) {
    const diag = checkTokenEscapeAt(file, tokens, i, aliasAsIndices);
    if (diag !== undefined) {
      out.push(diag);
    }
  }
}

export function checkUnsafeTsEscapes(
  rootDir: string,
): readonly StaticDiagnostic[] {
  const files = loadParsedFiles(rootDir, ALL_CHECK_DIRS);
  const diagnostics: StaticDiagnostic[] = [];
  for (const file of files) {
    collectTsDirectiveDiagnostics(file, diagnostics);
    collectTokenEscapeDiagnostics(file, diagnostics);
  }
  return diagnostics;
}

function resolveExportedIdent(body: readonly Token[]): Token | undefined {
  const local = body[0];
  if (!isIdent(local)) {
    return undefined;
  }
  if (isIdent(body[1], "as") && isIdent(body[2])) {
    return body[2];
  }
  return local;
}

function buildNamedExportSymbol(
  exportedTok: Token,
  kind: "value" | "type",
  isUnaliasedLocalType: boolean,
  reexportSource: string | undefined,
): ExportedSymbol {
  return {
    name: exportedTok.text,
    kind,
    line: exportedTok.line,
    ...(isUnaliasedLocalType ? { declOccurrences: 2 } : {}),
    ...(reexportSource !== undefined ? { reexportSource } : {}),
  };
}

function parseNamedExportItem(
  group: readonly Token[],
  isExportTypeBlock: boolean,
  reexportSource: string | undefined,
): ExportedSymbol | undefined {
  const inlineType = isInlineTypeSpecifier(group);
  const body = inlineType ? group.slice(1) : group;
  const exportedTok = resolveExportedIdent(body);
  if (exportedTok === undefined) {
    return undefined;
  }
  const kind: "value" | "type" =
    isExportTypeBlock || inlineType ? "type" : "value";
  const isUnaliasedLocalType =
    kind === "type" && reexportSource === undefined && exportedTok === body[0];
  return buildNamedExportSymbol(
    exportedTok,
    kind,
    isUnaliasedLocalType,
    reexportSource,
  );
}

function findClosingBrace(
  tokens: readonly Token[],
  openBraceIndex: number,
): number {
  let closeIndex = openBraceIndex + 1;
  while (closeIndex < tokens.length && !isPunct(tokens[closeIndex], "}")) {
    closeIndex += 1;
  }
  return closeIndex;
}

function readReexportFrom(
  tokens: readonly Token[],
  closeIndex: number,
  fileAbsPath: string,
  knownRelPaths: ReadonlySet<string>,
  absRoot: string,
): { readonly source?: string; readonly nextIndex: number } {
  if (!isFromStringAt(tokens, closeIndex + 1)) {
    return { nextIndex: closeIndex + 1 };
  }
  const specTok = tokens[closeIndex + 2];
  const source =
    specTok !== undefined
      ? resolveRelativeTsTarget(
          fileAbsPath,
          specTok.text,
          knownRelPaths,
          absRoot,
        )
      : undefined;
  return {
    ...(source !== undefined ? { source } : {}),
    nextIndex: closeIndex + 3,
  };
}

function parseNamedExportList(
  tokens: readonly Token[],
  openBraceIndex: number,
  isExportTypeBlock: boolean,
  fileAbsPath: string,
  knownRelPaths: ReadonlySet<string>,
  absRoot: string,
): { readonly symbols: readonly ExportedSymbol[]; readonly nextIndex: number } {
  const closeIndex = findClosingBrace(tokens, openBraceIndex);
  const reexport = readReexportFrom(
    tokens,
    closeIndex,
    fileAbsPath,
    knownRelPaths,
    absRoot,
  );
  const symbols: ExportedSymbol[] = [];
  for (const group of splitCommaGroups(
    tokens.slice(openBraceIndex + 1, closeIndex),
  )) {
    const parsed = parseNamedExportItem(
      group,
      isExportTypeBlock,
      reexport.source,
    );
    if (parsed !== undefined) {
      symbols.push(parsed);
    }
  }
  return { symbols, nextIndex: reexport.nextIndex };
}

function toExportedSymbol(
  nameTok: Token | undefined,
  kind: "value" | "type",
): ExportedSymbol | undefined {
  return nameTok !== undefined && nameTok.kind === "ident"
    ? { name: nameTok.text, kind, line: nameTok.line }
    : undefined;
}

function parseDirectExportDecl(
  tokens: readonly Token[],
  exportIndex: number,
): ExportedSymbol | undefined {
  let cursor = exportIndex + 1;
  if (isTokenIn(tokens[cursor], "ident", EXPORT_MODIFIER_KEYWORDS)) {
    cursor += 1;
  }
  const declTok = tokens[cursor];
  if (isIdent(declTok, "const") && isIdent(tokens[cursor + 1], "enum")) {
    return toExportedSymbol(tokens[cursor + 2], "type");
  }
  if (isTokenIn(declTok, "ident", EXPORT_TYPE_KEYWORDS)) {
    return toExportedSymbol(tokens[cursor + 1], "type");
  }
  if (isTokenIn(declTok, "ident", EXPORT_VALUE_KEYWORDS)) {
    const nameOffset =
      isIdent(declTok, "function") && isPunct(tokens[cursor + 1], "*") ? 2 : 1;
    return toExportedSymbol(tokens[cursor + nameOffset], "value");
  }
  return undefined;
}

function tryParseExportAt(
  file: ParsedFile,
  tokens: readonly Token[],
  index: number,
  knownRelPaths: ReadonlySet<string>,
  absRoot: string,
): { readonly symbols: readonly ExportedSymbol[]; readonly nextIndex: number } | undefined {
  if (
    !isIdent(tokens[index], "export") ||
    isTokenIn(tokens[index - 1], "punct", MEMBER_ACCESS_PUNCT)
  ) {
    return undefined;
  }
  if (isPunct(tokens[index + 1], "{")) {
    return parseNamedExportList(
      tokens,
      index + 1,
      false,
      file.absPath,
      knownRelPaths,
      absRoot,
    );
  }
  if (isIdent(tokens[index + 1], "type") && isPunct(tokens[index + 2], "{")) {
    return parseNamedExportList(
      tokens,
      index + 2,
      true,
      file.absPath,
      knownRelPaths,
      absRoot,
    );
  }
  const direct = parseDirectExportDecl(tokens, index);
  return {
    symbols: direct !== undefined ? [direct] : [],
    nextIndex: index + 1,
  };
}

function parseExportedSymbols(
  file: ParsedFile,
  knownRelPaths: ReadonlySet<string>,
  absRoot: string,
): readonly ExportedSymbol[] {
  const tokens = file.lex.tokens;
  const symbols: ExportedSymbol[] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; ) {
    const tok = tokens[i];
    if (tok === undefined) {
      break;
    }
    if (depth === 0) {
      const parsed = tryParseExportAt(file, tokens, i, knownRelPaths, absRoot);
      if (parsed !== undefined) {
        symbols.push(...parsed.symbols);
        i = parsed.nextIndex;
        continue;
      }
    }
    depth = updateBraceDepth(depth, tok);
    i += 1;
  }
  return symbols;
}

function countIdentifiersByFile(
  files: readonly ParsedFile[],
): ReadonlyMap<string, ReadonlyMap<string, number>> {
  const result = new Map<string, ReadonlyMap<string, number>>();
  for (const file of files) {
    const counts = new Map<string, number>();
    for (const tok of file.lex.tokens) {
      if (tok.kind === "ident") {
        counts.set(tok.text, (counts.get(tok.text) ?? 0) + 1);
      }
    }
    result.set(file.relPath, counts);
  }
  return result;
}

interface GroupedExport {
  readonly name: string;
  readonly kind: "value" | "type";
  readonly line: number;
  declCount: number;
  readonly reexportSource?: string;
}

function groupFileExports(
  symbols: readonly ExportedSymbol[],
): readonly GroupedExport[] {
  const byName = new Map<string, GroupedExport>();
  for (const sym of symbols) {
    const declInc = sym.declOccurrences ?? 1;
    const existing = byName.get(sym.name);
    if (existing !== undefined) {
      existing.declCount += declInc;
      continue;
    }
    byName.set(sym.name, {
      name: sym.name,
      kind: sym.kind,
      line: sym.line,
      declCount: declInc,
      ...(sym.reexportSource !== undefined
        ? { reexportSource: sym.reexportSource }
        : {}),
    });
  }
  return [...byName.values()];
}

function countExternalRefs(
  symbolName: string,
  ownerRelPath: string,
  excludedSourcePath: string | undefined,
  identCounts: ReadonlyMap<string, ReadonlyMap<string, number>>,
): number {
  let total = 0;
  for (const [relPath, counts] of identCounts) {
    if (relPath === ownerRelPath || relPath === excludedSourcePath) {
      continue;
    }
    total += counts.get(symbolName) ?? 0;
  }
  return total;
}

function evaluateExportDiagnostic(
  fileRelPath: string,
  sym: GroupedExport,
  ownCounts: ReadonlyMap<string, number> | undefined,
  identCounts: ReadonlyMap<string, ReadonlyMap<string, number>>,
): StaticDiagnostic | undefined {
  if (sym.kind === "value") {
    const extRefs = countExternalRefs(
      sym.name,
      fileRelPath,
      sym.reexportSource,
      identCounts,
    );
    return extRefs === 0
      ? {
          rule: "dead-export",
          file: fileRelPath,
          line: sym.line,
          message: `Dead value export "${sym.name}" has zero references in any other file`,
        }
      : undefined;
  }
  const extRefs = countExternalRefs(sym.name, fileRelPath, undefined, identCounts);
  const ownRefs = Math.max(0, (ownCounts?.get(sym.name) ?? 0) - sym.declCount);
  return extRefs + ownRefs === 0
    ? {
        rule: "dead-export",
        file: fileRelPath,
        line: sym.line,
        message: `Dead type export "${sym.name}" has zero references anywhere in the repo`,
      }
    : undefined;
}

export function checkDeadExports(
  rootDir: string,
): readonly StaticDiagnostic[] {
  const absRoot = resolve(rootDir);
  const allFiles = loadParsedFiles(absRoot, ALL_CHECK_DIRS);
  const srcFiles = allFiles.filter((file) => file.relPath.startsWith("src/"));
  const knownSrcPaths = new Set(srcFiles.map((file) => file.relPath));
  const identCounts = countIdentifiersByFile(allFiles);
  const diagnostics: StaticDiagnostic[] = [];
  for (const file of srcFiles) {
    const grouped = groupFileExports(
      parseExportedSymbols(file, knownSrcPaths, absRoot),
    );
    const ownCounts = identCounts.get(file.relPath);
    for (const sym of grouped) {
      const diag = evaluateExportDiagnostic(
        file.relPath,
        sym,
        ownCounts,
        identCounts,
      );
      if (diag !== undefined) {
        diagnostics.push(diag);
      }
    }
  }
  return diagnostics;
}

function readAliasAfterAs(
  tokens: readonly Token[],
  index: number,
): string | undefined {
  if (!isIdent(tokens[index], "readFileSync") || !isIdent(tokens[index + 1], "as")) {
    return undefined;
  }
  const aliasTok = tokens[index + 2];
  return isIdent(aliasTok) ? aliasTok?.text : undefined;
}

function collectReadFileSyncAliases(
  tokens: readonly Token[],
): ReadonlySet<string> {
  const aliases = new Set<string>(["readFileSync"]);
  for (let i = 0; i < tokens.length; i += 1) {
    const alias = readAliasAfterAs(tokens, i);
    if (alias !== undefined) {
      aliases.add(alias);
    }
  }
  return aliases;
}

function isTopLevelDepth(depth: DelimiterDepth): boolean {
  return depth.paren === 0 && depth.bracket === 0 && depth.brace === 0;
}

function stepDelimiterDepth(depth: DelimiterDepth, tok: Token): void {
  if (tok.kind !== "punct") {
    return;
  }
  const deltaByToken: Readonly<Record<string, readonly ["paren" | "bracket" | "brace", number]>> = {
    "(": ["paren", 1],
    ")": ["paren", -1],
    "[": ["bracket", 1],
    "]": ["bracket", -1],
    "{": ["brace", 1],
    "}": ["brace", -1],
  };
  const entry = deltaByToken[tok.text];
  if (entry !== undefined) {
    const [field, delta] = entry;
    depth[field] = Math.max(0, depth[field] + delta);
  }
}

function extractCallFirstArg(
  tokens: readonly Token[],
  openParenIndex: number,
): readonly Token[] {
  const args: Token[] = [];
  const depth: DelimiterDepth = { paren: 0, bracket: 0, brace: 0 };
  const stopPunct: ReadonlySet<string> = new Set([",", ")"]);
  for (let i = openParenIndex + 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) {
      break;
    }
    if (isTopLevelDepth(depth) && isTokenIn(tok, "punct", stopPunct)) {
      break;
    }
    stepDelimiterDepth(depth, tok);
    args.push(tok);
  }
  return args;
}

function isSrcSegment(segment: string): boolean {
  return segment === "src" || /(?:^|[\\/])src(?:[\\/]|$)/.test(segment);
}

function isTsSegment(segment: string): boolean {
  return /\.ts(?:$|["'`\s])/.test(segment);
}

function exprUsesTempDir(
  exprTokens: readonly Token[],
  tempDirVars: ReadonlySet<string>,
): boolean {
  return exprTokens.some(
    (tok) =>
      isTokenIn(tok, "ident", TEMP_DIR_SOURCES) ||
      isTokenIn(tok, "ident", tempDirVars),
  );
}

function exprTargetsSrcTs(
  exprTokens: readonly Token[],
  srcPathVars: ReadonlySet<string>,
  tempDirVars: ReadonlySet<string>,
): boolean {
  if (exprUsesTempDir(exprTokens, tempDirVars)) {
    return false;
  }
  if (exprTokens.some((tok) => isTokenIn(tok, "ident", srcPathVars))) {
    return true;
  }
  const textParts = exprTokens
    .filter((tok) => tok.kind === "string" || tok.kind === "template")
    .map((tok) => tok.text);
  if (textParts.some((part) => /(?:^|[\\/])src[\\/].*\.ts\b/.test(part))) {
    return true;
  }
  return textParts.some(isSrcSegment) && textParts.some(isTsSegment);
}

function scanInitializerEnd(
  tokens: readonly Token[],
  startIndex: number,
): number {
  const depth: DelimiterDepth = { paren: 0, bracket: 0, brace: 0 };
  for (let i = startIndex; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) {
      return i;
    }
    if (isTopLevelDepth(depth) && isPunct(tok, ";")) {
      return i;
    }
    stepDelimiterDepth(depth, tok);
  }
  return tokens.length;
}

function readVarDeclNameAt(
  tokens: readonly Token[],
  index: number,
): string | undefined {
  if (
    !isTokenIn(tokens[index], "ident", VAR_DECL_KEYWORDS) ||
    !isIdent(tokens[index + 1]) ||
    !isPunct(tokens[index + 2], "=")
  ) {
    return undefined;
  }
  return tokens[index + 1]?.text;
}

function collectTestPathVars(tokens: readonly Token[]): {
  readonly tempDirVars: ReadonlySet<string>;
  readonly srcPathVars: ReadonlySet<string>;
} {
  const tempDirVars = new Set<string>();
  const srcPathVars = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const varName = readVarDeclNameAt(tokens, i);
    if (varName === undefined) {
      continue;
    }
    const initTokens = tokens.slice(i + 3, scanInitializerEnd(tokens, i + 3));
    if (exprUsesTempDir(initTokens, tempDirVars)) {
      tempDirVars.add(varName);
    } else if (exprTargetsSrcTs(initTokens, srcPathVars, tempDirVars)) {
      srcPathVars.add(varName);
    }
  }
  return { tempDirVars, srcPathVars };
}

function isReadFileSyncCallAt(
  tokens: readonly Token[],
  index: number,
  readFileNames: ReadonlySet<string>,
): boolean {
  return (
    isTokenIn(tokens[index], "ident", readFileNames) &&
    isPunct(tokens[index + 1], "(") &&
    !isIdent(tokens[index - 1], "function")
  );
}

function collectTestFileSourceReads(
  file: ParsedFile,
  out: StaticDiagnostic[],
): void {
  const tokens = file.lex.tokens;
  const readFileNames = collectReadFileSyncAliases(tokens);
  const { tempDirVars, srcPathVars } = collectTestPathVars(tokens);
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isReadFileSyncCallAt(tokens, i, readFileNames)) {
      continue;
    }
    const firstArg = extractCallFirstArg(tokens, i + 1);
    if (exprTargetsSrcTs(firstArg, srcPathVars, tempDirVars)) {
      out.push({
        rule: "test-reads-src",
        file: file.relPath,
        line: tokens[i]?.line ?? 1,
        message: "Test must not read src/ TypeScript source via readFileSync",
      });
    }
  }
}

export function checkTestSourceReads(
  rootDir: string,
): readonly StaticDiagnostic[] {
  const testFiles = loadParsedFiles(rootDir, ["tests"]).filter((file) =>
    file.relPath.endsWith(".test.ts"),
  );
  const diagnostics: StaticDiagnostic[] = [];
  for (const file of testFiles) {
    collectTestFileSourceReads(file, diagnostics);
  }
  return diagnostics;
}

export function runStaticChecks(rootDir: string): StaticCheckResult {
  const diagnostics = [
    ...checkValueImportCycles(rootDir),
    ...checkDomainRootImports(rootDir),
    ...checkUnsafeTsEscapes(rootDir),
    ...checkDeadExports(rootDir),
    ...checkTestSourceReads(rootDir),
  ].sort((a, b) => {
    const fileCmp = a.file.localeCompare(b.file);
    if (fileCmp !== 0) {
      return fileCmp;
    }
    if (a.line !== b.line) {
      return a.line - b.line;
    }
    return a.rule.localeCompare(b.rule);
  });
  return {
    ok: diagnostics.length === 0,
    diagnostics,
  };
}

export function formatDiagnostics(
  diagnostics: readonly StaticDiagnostic[],
): string {
  return diagnostics
    .map((diag) => `${diag.file}:${diag.line} [${diag.rule}] ${diag.message}`)
    .join("\n");
}

function isDirectMainInvocation(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(entry);
  }
}

if (isDirectMainInvocation()) {
  const targetDir = process.argv[2] ?? process.cwd();
  const result = runStaticChecks(targetDir);
  if (result.ok) {
    process.stdout.write("static-check: ok (0 violations)\n");
  } else {
    process.stderr.write(`${formatDiagnostics(result.diagnostics)}\n`);
    process.exitCode = 1;
  }
}
