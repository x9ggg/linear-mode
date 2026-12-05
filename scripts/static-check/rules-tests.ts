import { isIdent, isPunct, isTokenIn, loadParsedFiles } from "./lexer.ts";
import type { ParsedFile, StaticDiagnostic, Token } from "./types.ts";

interface DelimiterDepth {
  paren: number;
  bracket: number;
  brace: number;
}

const VAR_DECL_KEYWORDS: ReadonlySet<string> = new Set(["const", "let", "var"]);
const TEMP_DIR_SOURCES: ReadonlySet<string> = new Set([
  "mkdtempSync",
  "tmpdir",
]);

function readAliasAfterAs(
  tokens: readonly Token[],
  index: number,
): string | undefined {
  if (
    !isIdent(tokens[index], "readFileSync") ||
    !isIdent(tokens[index + 1], "as")
  ) {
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
  const deltaByToken: Readonly<
    Record<string, readonly ["paren" | "bracket" | "brace", number]>
  > = {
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

export function checkTestSourceReadsForFiles(
  testFiles: readonly ParsedFile[],
): readonly StaticDiagnostic[] {
  const diagnostics: StaticDiagnostic[] = [];
  for (const file of testFiles) {
    collectTestFileSourceReads(file, diagnostics);
  }
  return diagnostics;
}

export function checkTestSourceReads(
  rootDir: string,
): readonly StaticDiagnostic[] {
  const testFiles = loadParsedFiles(rootDir, ["tests"]).filter((file) =>
    file.relPath.endsWith(".test.ts"),
  );
  return checkTestSourceReadsForFiles(testFiles);
}
