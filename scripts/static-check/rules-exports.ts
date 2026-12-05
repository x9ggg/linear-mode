import { resolve } from "node:path";
import {
  ALL_CHECK_DIRS,
  isIdent,
  isPunct,
  isTokenIn,
  loadParsedFiles,
  walkTopLevelTokens,
} from "./lexer.ts";
import {
  isFromStringAt,
  isInlineTypeSpecifier,
  MEMBER_ACCESS_PUNCT,
  resolveRelativeTsTarget,
  splitCommaGroups,
} from "./module-specs.ts";
import type { ParsedFile, StaticDiagnostic, Token } from "./types.ts";

interface ExportedSymbol {
  readonly name: string;
  readonly kind: "value" | "type";
  readonly line: number;
  readonly declOccurrences?: number;
  readonly reexportSource?: string;
}

interface GroupedExport {
  readonly name: string;
  readonly kind: "value" | "type";
  readonly line: number;
  declCount: number;
  readonly reexportSource?: string;
}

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
):
  | { readonly symbols: readonly ExportedSymbol[]; readonly nextIndex: number }
  | undefined {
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
  walkTopLevelTokens(tokens, (i) => {
    const parsed = tryParseExportAt(file, tokens, i, knownRelPaths, absRoot);
    if (parsed === undefined) {
      return undefined;
    }
    symbols.push(...parsed.symbols);
    return parsed.nextIndex;
  });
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

export function checkDeadExportsForFiles(
  allFiles: readonly ParsedFile[],
  absRoot: string,
): readonly StaticDiagnostic[] {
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

export function checkDeadExports(
  rootDir: string,
): readonly StaticDiagnostic[] {
  const absRoot = resolve(rootDir);
  return checkDeadExportsForFiles(
    loadParsedFiles(absRoot, ALL_CHECK_DIRS),
    absRoot,
  );
}
