import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkDeadExports,
  checkDomainRootImports,
  checkTestSourceReads,
  checkUnsafeTsEscapes,
  checkValueImportCycles,
  formatDiagnostics,
  runStaticChecks,
  type StaticDiagnostic,
} from "../scripts/static-check.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..");
const STATIC_CHECK_SCRIPT = join(REPO_ROOT, "scripts", "static-check.ts");

function withFixtureRepo(
  files: Readonly<Record<string, string>>,
  fn: (rootDir: string) => void,
): void {
  const rootDir = mkdtempSync(join(tmpdir(), "linear-mode-static-check-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(rootDir, relPath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, "utf8");
    }
    fn(rootDir);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

function summarize(diags: readonly StaticDiagnostic[]): readonly string[] {
  return diags.map((d) => `${d.file}:${d.line}:${d.rule}`);
}

describe("static-check: Rule 1 — ESM runtime value-import cycles", () => {
  it("allows acyclic value graphs, type-only cycles, dynamic imports, and external imports", () => {
    withFixtureRepo(
      {
        "src/a.ts": [
          'import { readFileSync } from "node:fs";',
          'import { bVal } from "./b.ts";',
          'import type { CType } from "./c.ts";',
          'import { type DType, type DAlt } from "./d.ts";',
          "export type AType = { readonly b: typeof bVal; readonly c?: CType; readonly d?: DType; readonly e?: DAlt };",
          "export const aMeta = import.meta.url;",
          "export function loadLazy() { return import('./c.ts'); }",
          "export const obj = { import: 1 };",
          "export const objProp = obj.import;",
          "export const reader = readFileSync;",
        ].join("\n"),
        "src/b.ts": [
          'import type { AType } from "./a.ts";',
          'export type { AType as ReAType } from "./a.ts";',
          'export { type AType as InlineAType } from "./a.ts";',
          "export const bVal = 42;",
          "export function useA(x: AType): number { return bVal + (x.b ?? 0); }",
        ].join("\n"),
        "src/c.ts": [
          'import { type AType } from "./a.ts";',
          "export interface CType { readonly a?: AType; }",
        ].join("\n"),
        "src/d.ts": [
          'import type ADefault from "./a.ts";',
          "export type DType = string | typeof aHelper;",
          "export type DAlt = ADefault;",
          "const aHelper = 1;",
        ].join("\n"),
      },
      (rootDir) => {
        const diags = checkValueImportCycles(rootDir);
        assert.deepEqual(diags, []);
      },
    );
  });

  it("detects 2-node, 3-node, self, mixed inline, side-effect, re-export, .js, and index.ts cycles", () => {
    withFixtureRepo(
      {
        "src/two-a.ts": [
          'import { twoB } from "./two-b.ts";',
          "export const twoA = twoB + 1;",
        ].join("\n"),
        "src/two-b.ts": [
          'import { type Unused, twoA } from "./two-a.ts";',
          "export type Unused = number;",
          "export const twoB = twoA + 1;",
        ].join("\n"),
        "src/three-a.ts": 'import { threeB } from "./three-b.js";\nexport const threeA = threeB;\n',
        "src/three-b.ts": 'import "./three-c";\nexport const threeB = 1;\n',
        "src/three-c/index.ts": 'export { threeA } from "../three-a.ts";\n',
        "src/self.ts": 'import { selfVal } from "./self.ts";\nexport const selfVal = 1;\n',
        "src/def-a.ts": 'import defB, { type DefType } from "./def-b.ts";\nexport type ARef = DefType;\nexport default defB;\n',
        "src/def-b.ts": 'export * from "./def-a.ts";\nexport type DefType = string;\nexport default 1;\n',
      },
      (rootDir) => {
        const diags = checkValueImportCycles(rootDir);
        assert.equal(diags.length, 4);
        assert.ok(diags.every((d) => d.rule === "esm-value-cycle"));
        assert.ok(diags.some((d) => d.message.includes("src/two-a.ts") && d.message.includes("src/two-b.ts")));
        assert.ok(diags.some((d) => d.message.includes("src/three-a.ts") && d.message.includes("src/three-c/index.ts")));
        assert.ok(diags.some((d) => d.file === "src/self.ts" && d.line === 1));
        assert.ok(diags.some((d) => d.message.includes("src/def-a.ts") && d.message.includes("src/def-b.ts")));
      },
    );
  });

  it("ignores local non-from export blocks and missing src directory", () => {
    withFixtureRepo(
      {
        "scripts/only.ts": "export const x = 1;\n",
      },
      (rootDir) => {
        assert.deepEqual(checkValueImportCycles(rootDir), []);
      },
    );
    withFixtureRepo(
      {
        "src/local.ts": "const x = 1;\nexport { x };\n",
      },
      (rootDir) => {
        assert.deepEqual(checkValueImportCycles(rootDir), []);
      },
    );
  });
});

describe("static-check: Rule 2 — Zero-dependency domain root", () => {
  it("passes when src/domain/types.ts is absent or has zero src/ imports", () => {
    withFixtureRepo({ "src/other.ts": "export const ok = true;\n" }, (rootDir) => {
      assert.deepEqual(checkDomainRootImports(rootDir), []);
    });

    withFixtureRepo(
      {
        "src/domain/types.ts": [
          'import type { PathLike } from "node:fs";',
          "export type DomainPath = PathLike;",
        ].join("\n"),
      },
      (rootDir) => {
        assert.deepEqual(checkDomainRootImports(rootDir), []);
      },
    );
  });

  it("flags value, type-only, side-effect, and re-export imports from src/ inside src/domain/types.ts", () => {
    withFixtureRepo(
      {
        "src/domain/types.ts": [
          'import { helper } from "../state/paths.ts";',
          'import type { Schema } from "../config/schema.ts";',
          'import "../cli.ts";',
          'export { extra } from "./extra.ts";',
          "export type Combined = { readonly s: Schema; readonly h: typeof helper };",
        ].join("\n"),
        "src/domain/extra.ts": "export const extra = 1;\n",
        "src/state/paths.ts": "export const helper = 1;\n",
        "src/config/schema.ts": "export interface Schema { readonly ok: boolean; }\n",
        "src/cli.ts": "export const cli = 1;\n",
      },
      (rootDir) => {
        const diags = checkDomainRootImports(rootDir);
        assert.deepEqual(summarize(diags), [
          "src/domain/types.ts:1:domain-root-import",
          "src/domain/types.ts:2:domain-root-import",
          "src/domain/types.ts:3:domain-root-import",
          "src/domain/types.ts:4:domain-root-import",
        ]);
      },
    );
  });
});

describe("static-check: Rule 3 — Zero unsafe TypeScript escapes", () => {
  it("allows safe syntax: as const, import/export aliases, logical negation, !=/!==, comments, strings, templates, regexes", () => {
    withFixtureRepo(
      {
        "bin/cli.ts": [
          "#!/usr/bin/env node",
          'import * as pathNs from "node:path";',
          'import { alpha as alphaRenamed } from "../src/lib.ts";',
          "export const binOut = pathNs.sep + alphaRenamed;",
        ].join("\n"),
        "src/lib.ts": [
          'export { inner as alpha } from "./inner.ts";',
          'export * as innerNs from "./inner.ts";',
          'export const MODES = ["a", "b"] as const;',
          "export function safeOps(x: number, flag: boolean, name: string): boolean {",
          "  const ratio = (x + 2) / 2;",
          "  const re = /[a/b!\"']\\//gi;",
          '  const strWithAs = "foo as Bar; x!; @ts-ignore";',
          "  const sq = '@ts-expect-error x as any y!';",
          "  const tpl = `Hello ${name}! ${ { as: 1 }.as } \\`escaped\\` @ts-nocheck`;",
          "  const nested = `outer ${`inner ${ratio}`}`;",
          "  const obj = { as: 1 };",
          "  const as = obj.as;",
          "  if (flag) !re.test(strWithAs) && Boolean(sq);",
          "  if (flag) !!re.test(tpl);",
          "  const asiLine = Boolean(nested)",
          "  !flag;",
          "  // x as BadType; foo!; (comments without ts-directives are allowed)",
          "  /* multi-line\n     x as Foo; bar! */",
          "  return x !== 0 && x != 1 && !flag && !!as;",
          "}",
        ].join("\n"),
        "src/inner.ts": "export const inner = 'ok';\n",
      },
      (rootDir) => {
        const diags = checkUnsafeTsEscapes(rootDir);
        assert.deepEqual(diags, []);
      },
    );
  });

  it("flags @ts-ignore, @ts-expect-error, @ts-nocheck in comments, non-const as, and postfix ! across all 4 dirs", () => {
    withFixtureRepo(
      {
        "src/bad.ts": [
          "// @ts-ignore reason",
          "/* line 2",
          "   @ts-expect-error inside block comment",
          "*/",
          "export const casted = (1 + 2) as number;",
          "export const objCast = { a: 1 } as Record<string, number>;",
          "export function nonNull(arr: (string | undefined)[], map: Map<string, string>) {",
          "  let timer!: number;",
          "  const first = arr[0]!;",
          "  const val = map.get('k')!.trim();",
          "  const inTpl = `v=${arr[0]!}`;",
          "  const withKw = first! in objCast;",
          "  return { timer, first, val, inTpl, withKw };",
          "}",
        ].join("\n"),
        "scripts/bad.ts": [
          "// @ts-nocheck",
          "export const s = JSON.parse('{}') as { ok: boolean };",
        ].join("\n"),
        "bin/bad.ts": "const x: string | undefined = 'a';\nconsole.log(x!);\n",
        "tests/bad.test.ts": "const a = [] as readonly string[];\nconsole.log(a[0]!);\n",
      },
      (rootDir) => {
        const diags = checkUnsafeTsEscapes(rootDir);
        assert.deepEqual(summarize(diags), [
          "bin/bad.ts:2:unsafe-ts-escape",
          "scripts/bad.ts:1:unsafe-ts-escape",
          "scripts/bad.ts:2:unsafe-ts-escape",
          "src/bad.ts:1:unsafe-ts-escape",
          "src/bad.ts:3:unsafe-ts-escape",
          "src/bad.ts:5:unsafe-ts-escape",
          "src/bad.ts:6:unsafe-ts-escape",
          "src/bad.ts:8:unsafe-ts-escape",
          "src/bad.ts:9:unsafe-ts-escape",
          "src/bad.ts:10:unsafe-ts-escape",
          "src/bad.ts:11:unsafe-ts-escape",
          "src/bad.ts:12:unsafe-ts-escape",
          "tests/bad.test.ts:1:unsafe-ts-escape",
          "tests/bad.test.ts:2:unsafe-ts-escape",
        ]);
      },
    );
  });
});

describe("static-check: Rule 4 — Zero completely dead exports in src/", () => {
  it("allows value exports used by another file and type/interface/enum exports referenced in signatures", () => {
    withFixtureRepo(
      {
        "src/core.ts": [
          "export interface CoreOpts { readonly id: string; }",
          "export type CoreMode = 'fast' | 'full';",
          "export enum CoreFlag { Off = 0 }",
          "export const enum CoreConstFlag { On = 1 }",
          "export async function runCore(opts: CoreOpts, mode: CoreMode): Promise<number> {",
          "  return opts.id.length + CoreFlag.Off + CoreConstFlag.On + mode.length;",
          "}",
          "export function* coreGen() { yield 1; }",
          "export abstract class CoreBase { abstract id(): string; }",
          "export function overloaded(x: string): string;",
          "export function overloaded(x: number): number;",
          "export function overloaded(x: string | number): string | number { return x; }",
          "const internalVal = 7;",
          "export { internalVal as exportedAlias };",
        ].join("\n"),
        "src/barrel.ts": [
          'export { runCore, type CoreOpts } from "./core.ts";',
        ].join("\n"),
        "scripts/use.ts": [
          'import { runCore } from "../src/barrel.ts";',
          "export const r = runCore;",
        ].join("\n"),
        "bin/use.ts": [
          'import { coreGen, overloaded } from "../src/core.ts";',
          "console.log(coreGen, overloaded);",
        ].join("\n"),
        "tests/core.test.ts": [
          'import { CoreBase, exportedAlias } from "../src/core.ts";',
          "console.log(CoreBase, exportedAlias);",
        ].join("\n"),
      },
      (rootDir) => {
        const diags = checkDeadExports(rootDir);
        assert.deepEqual(diags, []);
      },
    );
  });

  it("flags self-only value exports, comment/string-only mentions, dead barrel re-exports, and truly dead types", () => {
    withFixtureRepo(
      {
        "src/module.ts": [
          "export const SELF_ONLY_CONST = 1;",
          "export function selfOnlyFn(): number { return SELF_ONLY_CONST; }",
          "export const COMMENT_ONLY_CONST = 2;",
          "export type DeadTypeAlias = string;",
          "export interface DeadInterface { readonly a: number; }",
          "export enum DeadEnum { A = 1 }",
          "export const enum DeadConstEnum { B = 2 }",
          "type LocalDeadType = boolean;",
          "export type { LocalDeadType };",
          "export const barrelUnused = 3;",
          "export const liveVal = selfOnlyFn() + COMMENT_ONLY_CONST + barrelUnused;",
        ].join("\n"),
        "src/barrel.ts": [
          'export { barrelUnused } from "./module.ts";',
        ].join("\n"),
        "tests/module.test.ts": [
          'import { liveVal } from "../src/module.ts";',
          "// COMMENT_ONLY_CONST is only mentioned in a comment",
          'const label = "SELF_ONLY_CONST";',
          "console.log(liveVal, label);",
        ].join("\n"),
      },
      (rootDir) => {
        const diags = checkDeadExports(rootDir);
        assert.deepEqual(summarize(diags), [
          "src/barrel.ts:1:dead-export",
          "src/module.ts:1:dead-export",
          "src/module.ts:2:dead-export",
          "src/module.ts:3:dead-export",
          "src/module.ts:4:dead-export",
          "src/module.ts:5:dead-export",
          "src/module.ts:6:dead-export",
          "src/module.ts:7:dead-export",
          "src/module.ts:9:dead-export",
        ]);
      },
    );
  });
});

describe("static-check: Rule 5 — No implementation-coupled source reads in tests/", () => {
  it("allows reading non-src files, temp fixture dirs, string mentions, helper files, and function decls", () => {
    withFixtureRepo(
      {
        "tests/good.test.ts": [
          'import { mkdtempSync, readFileSync } from "node:fs";',
          'import { tmpdir } from "node:os";',
          'import { join } from "node:path";',
          "const repoRoot = process.cwd();",
          'const doc = readFileSync(join(repoRoot, "GLOSSARY.md"), "utf8");',
          'const pkg = readFileSync(join(repoRoot, "package.json"), "utf8");',
          'const tempDir = mkdtempSync(join(tmpdir(), "fx-"));',
          'const nested = join(tempDir, "nested");',
          'const fixtureSrc = readFileSync(join(nested, "src", "demo.ts"), "utf8");',
          "const literal = 'readFileSync(\"src/cli.ts\", \"utf8\")';",
          "function readFileSync(p: string) { return p; }",
          "console.log(doc, pkg, fixtureSrc, literal, readFileSync('x'));",
        ].join("\n"),
        "tests/helpers/fakes.ts": [
          'import { readFileSync } from "node:fs";',
          'export const raw = readFileSync("src/cli.ts", "utf8");',
        ].join("\n"),
      },
      (rootDir) => {
        const diags = checkTestSourceReads(rootDir);
        assert.deepEqual(diags, []);
      },
    );
  });

  it("flags direct, fs-member, join/resolve, URL, template, variable-indirected, and aliased readFileSync of src/*.ts", () => {
    withFixtureRepo(
      {
        "tests/bad.test.ts": [
          'import fs, { readFileSync, readFileSync as readSrc } from "node:fs";',
          'import { join, resolve } from "node:path";',
          "const repoDir = process.cwd();",
          'const indirect = resolve(repoDir, "src", "gate", "merge-gate.ts");',
          'const a = readFileSync("src/cli.ts", "utf8");',
          'const b = fs.readFileSync("../src/domain/types.ts", "utf8");',
          'const c = readFileSync(join(repoDir, "src", "cli.ts"), "utf8");',
          'const d = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");',
          'const e = readFileSync(indirect, "utf8");',
          'const name = "cli";',
          'const f = readFileSync(`${repoDir}/src/${name}.ts`, "utf8");',
          'const g = readSrc("src/ledger/ledger.ts", "utf8");',
          "console.log(a, b, c, d, e, f, g);",
        ].join("\n"),
      },
      (rootDir) => {
        const diags = checkTestSourceReads(rootDir);
        assert.deepEqual(summarize(diags), [
          "tests/bad.test.ts:5:test-reads-src",
          "tests/bad.test.ts:6:test-reads-src",
          "tests/bad.test.ts:7:test-reads-src",
          "tests/bad.test.ts:8:test-reads-src",
          "tests/bad.test.ts:9:test-reads-src",
          "tests/bad.test.ts:11:test-reads-src",
          "tests/bad.test.ts:12:test-reads-src",
        ]);
      },
    );
  });
});

describe("static-check: CLI entrypoint, aggregation, and real repository", () => {
  it("exits 0 on a clean fixture repo and exits 1 with sorted file:line diagnostics on violations", () => {
    withFixtureRepo(
      {
        "src/domain/types.ts": "export type CleanId = string;\n",
        "src/index.ts": [
          'import type { CleanId } from "./domain/types.ts";',
          "export function formatId(id: CleanId): string { return id.trim(); }",
        ].join("\n"),
        "tests/index.test.ts": [
          'import { formatId } from "../src/index.ts";',
          "console.log(formatId('ok'));",
        ].join("\n"),
      },
      (rootDir) => {
        const agg = runStaticChecks(rootDir);
        assert.equal(agg.ok, true);
        assert.deepEqual(agg.diagnostics, []);
        assert.equal(formatDiagnostics(agg.diagnostics), "");

        const cli = spawnSync(process.execPath, [STATIC_CHECK_SCRIPT, rootDir], {
          encoding: "utf8",
        });
        assert.equal(cli.status, 0);
        assert.match(cli.stdout, /static-check: ok/);
      },
    );

    withFixtureRepo(
      {
        "src/domain/types.ts": 'import { x } from "../x.ts";\nexport type T = typeof x;\n',
        "src/x.ts": "export const x = 1 as unknown;\n",
      },
      (rootDir) => {
        const agg = runStaticChecks(rootDir);
        assert.equal(agg.ok, false);
        assert.ok(agg.diagnostics.length >= 2);
        const formatted = formatDiagnostics(agg.diagnostics);
        assert.match(formatted, /src\/domain\/types\.ts:1 \[domain-root-import\]/);
        assert.match(formatted, /src\/x\.ts:1 \[unsafe-ts-escape\]/);

        const cli = spawnSync(process.execPath, [STATIC_CHECK_SCRIPT, rootDir], {
          encoding: "utf8",
        });
        assert.equal(cli.status, 1);
        assert.match(cli.stderr, /src\/domain\/types\.ts:1 \[domain-root-import\]/);
        assert.match(cli.stderr, /src\/x\.ts:1 \[unsafe-ts-escape\]/);
      },
    );

    withFixtureRepo(
      {
        "src/domain/types.ts": 'import { alpha } from "../alpha.ts";\nexport type DomainRef = typeof alpha;\n',
        "src/alpha.ts": 'import { beta } from "./beta.ts";\nexport const alpha = beta + 1;\nexport const unusedExport = 99;\n',
        "src/beta.ts": 'import { alpha } from "./alpha.ts";\nexport const beta = (alpha + 1) as number;\n',
        "tests/coupled.test.ts": [
          'import { readFileSync } from "node:fs";',
          'const raw = readFileSync("src/alpha.ts", "utf8");',
          "console.log(raw);",
        ].join("\n"),
      },
      (rootDir) => {
        const agg = runStaticChecks(rootDir);
        assert.equal(agg.ok, false);
        const rulesFound = new Set(agg.diagnostics.map((d) => d.rule));
        assert.deepEqual(
          [...rulesFound].sort(),
          [
            "dead-export",
            "domain-root-import",
            "esm-value-cycle",
            "test-reads-src",
            "unsafe-ts-escape",
          ],
        );

        const standalone = [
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
        assert.deepEqual(agg.diagnostics, standalone);
      },
    );
  });

  it("passes with zero violations on the real linear-mode working tree", () => {
    const result = runStaticChecks(REPO_ROOT);
    assert.equal(
      result.ok,
      true,
      `Expected zero static-check violations on repo root, found:\n${formatDiagnostics(result.diagnostics)}`,
    );
    assert.deepEqual(result.diagnostics, []);
  });
});
