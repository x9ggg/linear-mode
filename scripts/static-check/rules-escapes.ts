import {
  ALL_CHECK_DIRS,
  isIdent,
  isPunct,
  isTokenIn,
  loadParsedFiles,
  walkTopLevelTokens,
} from "./lexer.ts";
import {
  canStartReexport,
  IMPORT_NON_STATIC_PUNCT,
  MEMBER_ACCESS_PUNCT,
} from "./module-specs.ts";
import type { ParsedFile, StaticDiagnostic, Token } from "./types.ts";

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
  walkTopLevelTokens(tokens, (i) =>
    tryMarkModuleAliasesAt(tokens, i, aliasIndices),
  );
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

export function checkUnsafeTsEscapesForFiles(
  files: readonly ParsedFile[],
): readonly StaticDiagnostic[] {
  const diagnostics: StaticDiagnostic[] = [];
  for (const file of files) {
    collectTsDirectiveDiagnostics(file, diagnostics);
    collectTokenEscapeDiagnostics(file, diagnostics);
  }
  return diagnostics;
}

export function checkUnsafeTsEscapes(
  rootDir: string,
): readonly StaticDiagnostic[] {
  return checkUnsafeTsEscapesForFiles(loadParsedFiles(rootDir, ALL_CHECK_DIRS));
}
