import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { lexTypeScript, loadParsedFiles, toPosixPath } from "./lexer.ts";
import { parseModuleSpecs, resolveRelativeTsTarget } from "./module-specs.ts";
import type { ParsedFile, StaticDiagnostic } from "./types.ts";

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

export function checkValueImportCyclesForFiles(
  srcFiles: readonly ParsedFile[],
  absRoot: string,
): readonly StaticDiagnostic[] {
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

export function checkValueImportCycles(
  rootDir: string,
): readonly StaticDiagnostic[] {
  const absRoot = resolve(rootDir);
  return checkValueImportCyclesForFiles(
    loadParsedFiles(absRoot, ["src"]),
    absRoot,
  );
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

export function checkDomainRootImportsForFile(
  domainFile: ParsedFile | undefined,
  absRoot: string,
): readonly StaticDiagnostic[] {
  if (domainFile === undefined) {
    return [];
  }
  const srcRootAbs = join(absRoot, "src");
  const diagnostics: StaticDiagnostic[] = [];
  for (const spec of parseModuleSpecs(domainFile.lex.tokens)) {
    if (isSpecifierInsideSrc(domainFile.absPath, spec.specifier, srcRootAbs)) {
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

export function checkDomainRootImports(
  rootDir: string,
): readonly StaticDiagnostic[] {
  const absRoot = resolve(rootDir);
  const domainRootAbs = join(absRoot, "src", "domain", "types.ts");
  if (!existsSync(domainRootAbs)) {
    return [];
  }
  const domainFile: ParsedFile = {
    relPath: "src/domain/types.ts",
    absPath: domainRootAbs,
    lex: lexTypeScript(readFileSync(domainRootAbs, "utf8")),
  };
  return checkDomainRootImportsForFile(domainFile, absRoot);
}
