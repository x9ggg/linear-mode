import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_CHECK_DIRS, loadParsedFiles } from "./static-check/lexer.ts";
import {
  checkUnsafeTsEscapes,
  checkUnsafeTsEscapesForFiles,
} from "./static-check/rules-escapes.ts";
import {
  checkDeadExports,
  checkDeadExportsForFiles,
} from "./static-check/rules-exports.ts";
import {
  checkDomainRootImports,
  checkDomainRootImportsForFile,
  checkValueImportCycles,
  checkValueImportCyclesForFiles,
} from "./static-check/rules-imports.ts";
import {
  checkTestSourceReads,
  checkTestSourceReadsForFiles,
} from "./static-check/rules-tests.ts";
import type {
  StaticCheckResult,
  StaticCheckRule,
  StaticDiagnostic,
} from "./static-check/types.ts";

export type { StaticCheckResult, StaticCheckRule, StaticDiagnostic };
export {
  checkDeadExports,
  checkDomainRootImports,
  checkTestSourceReads,
  checkUnsafeTsEscapes,
  checkValueImportCycles,
};

function compareDiagnostics(
  a: StaticDiagnostic,
  b: StaticDiagnostic,
): number {
  const fileCmp = a.file.localeCompare(b.file);
  if (fileCmp !== 0) {
    return fileCmp;
  }
  if (a.line !== b.line) {
    return a.line - b.line;
  }
  return a.rule.localeCompare(b.rule);
}

export function runStaticChecks(rootDir: string): StaticCheckResult {
  const absRoot = resolve(rootDir);
  const allFiles = loadParsedFiles(absRoot, ALL_CHECK_DIRS);
  const srcFiles = allFiles.filter((file) => file.relPath.startsWith("src/"));
  const domainFile = srcFiles.find(
    (file) => file.relPath === "src/domain/types.ts",
  );
  const testFiles = allFiles.filter(
    (file) =>
      file.relPath.startsWith("tests/") && file.relPath.endsWith(".test.ts"),
  );

  const diagnostics = [
    ...checkValueImportCyclesForFiles(srcFiles, absRoot),
    ...checkDomainRootImportsForFile(domainFile, absRoot),
    ...checkUnsafeTsEscapesForFiles(allFiles),
    ...checkDeadExportsForFiles(allFiles, absRoot),
    ...checkTestSourceReadsForFiles(testFiles),
  ].sort(compareDiagnostics);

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
