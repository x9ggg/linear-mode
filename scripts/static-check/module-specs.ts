import { dirname, join, relative, resolve } from "node:path";
import {
  isIdent,
  isPunct,
  isTokenIn,
  toPosixPath,
  updateBraceDepth,
  walkTopLevelTokens,
} from "./lexer.ts";
import type { ModuleSpec, Token } from "./types.ts";

const REEXPORT_START_PUNCT: ReadonlySet<string> = new Set(["{", "*"]);

export const IMPORT_NON_STATIC_PUNCT: ReadonlySet<string> = new Set(["(", "."]);
export const MEMBER_ACCESS_PUNCT: ReadonlySet<string> = new Set([".", "?."]);

export function splitCommaGroups(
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

export function isInlineTypeSpecifier(group: readonly Token[]): boolean {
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

export function isFromStringAt(
  tokens: readonly Token[],
  index: number,
): boolean {
  return isIdent(tokens[index], "from") && tokens[index + 1]?.kind === "string";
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

export function canStartReexport(
  tokens: readonly Token[],
  index: number,
): boolean {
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

export function parseModuleSpecs(tokens: readonly Token[]): readonly ModuleSpec[] {
  const specs: ModuleSpec[] = [];
  walkTopLevelTokens(tokens, (i) => {
    const parsed = tryParseModuleSpecAt(tokens, i);
    if (parsed === undefined) {
      return undefined;
    }
    if (parsed.spec !== undefined) {
      specs.push(parsed.spec);
    }
    return parsed.nextIndex;
  });
  return specs;
}

export function resolveRelativeTsTarget(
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
