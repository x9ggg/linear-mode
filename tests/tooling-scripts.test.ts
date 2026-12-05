import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_HOOKS_PATH,
  installGitHooks,
} from "../scripts/install-hooks.ts";
import {
  buildTscArgs,
  findDiscoverableTypeRoots,
  parseSemverTuple,
  resolveTypecheckToolchain,
  runTypecheck,
} from "../scripts/typecheck.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TYPECHECK_SCRIPT = join(REPO_ROOT, "scripts", "typecheck.ts");
const INSTALL_HOOKS_SCRIPT = join(REPO_ROOT, "scripts", "install-hooks.ts");
const PRE_COMMIT_HOOK = join(REPO_ROOT, ".githooks", "pre-commit");
const PACKAGE_JSON_PATH = join(REPO_ROOT, "package.json");
const CI_WORKFLOW_PATH = join(REPO_ROOT, ".github", "workflows", "ci.yml");

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function writeExecutableScript(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
}

function createFakeTscBinary(filePath: string, exitCode = 0): void {
  writeExecutableScript(
    filePath,
    [
      "#!/usr/bin/env sh",
      'printf "FAKE_TSC_ARGS:%s\\n" "$*"',
      `exit ${String(exitCode)}`,
      "",
    ].join("\n"),
  );
}

function createToolchainTree(
  baseDir: string,
  options: {
    readonly includeTsc?: boolean;
    readonly includeNodeTypes?: boolean;
    readonly typescriptVersion?: string;
    readonly nodeTypesVersion?: string;
    readonly binName?: string;
    readonly tscExitCode?: number;
  } = {},
): {
  readonly tscBin: string;
  readonly typeRoot: string;
} {
  const nodeModulesDir = join(baseDir, "node_modules");
  const tscBin = join(nodeModulesDir, ".bin", options.binName ?? "tsc");
  const typeRoot = join(nodeModulesDir, "@types");
  if (options.includeTsc !== false) {
    createFakeTscBinary(tscBin, options.tscExitCode ?? 0);
  }
  if (options.includeNodeTypes !== false) {
    mkdirSync(join(typeRoot, "node"), { recursive: true });
    if (options.nodeTypesVersion !== undefined) {
      writeFileSync(
        join(typeRoot, "node", "package.json"),
        JSON.stringify({ name: "@types/node", version: options.nodeTypesVersion }),
        "utf8",
      );
    }
  }
  if (options.typescriptVersion !== undefined) {
    mkdirSync(join(nodeModulesDir, "typescript"), { recursive: true });
    writeFileSync(
      join(nodeModulesDir, "typescript", "package.json"),
      JSON.stringify({ name: "typescript", version: options.typescriptVersion }),
      "utf8",
    );
  }
  return { tscBin, typeRoot };
}

function initTempGitRepo(options: { readonly withHook?: boolean; readonly hookMode?: number } = {}): string {
  const repoDir = createTempDir("linear-mode-git-");
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  if (options.withHook !== false) {
    const hookFile = join(repoDir, DEFAULT_HOOKS_PATH, "pre-commit");
    mkdirSync(dirname(hookFile), { recursive: true });
    writeFileSync(hookFile, "#!/usr/bin/env sh\nexit 0\n", "utf8");
    chmodSync(hookFile, options.hookMode ?? 0o755);
  }
  return repoDir;
}

function readGitHooksPath(repoDir: string): string {
  const res = spawnSync("git", ["config", "--local", "--get", "core.hooksPath"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  return res.status === 0 ? (res.stdout ?? "").trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("scripts/typecheck.ts offline resolution and execution", () => {
  it("prefers LINEAR_MODE_TSC_BIN + LINEAR_MODE_TYPE_ROOTS over local, PATH, and npx cache", () => {
    const workspace = createTempDir("linear-mode-tc-env-");
    const envDir = createTempDir("linear-mode-tc-override-");
    const envToolchain = createToolchainTree(envDir);
    createToolchainTree(workspace);
    const npxCache = createTempDir("linear-mode-tc-npx-");
    createToolchainTree(join(npxCache, "entry-1"), {
      typescriptVersion: "7.0.2",
      nodeTypesVersion: "26.6.6",
    });

    const result = resolveTypecheckToolchain({
      cwd: workspace,
      env: {
        LINEAR_MODE_TSC_BIN: envToolchain.tscBin,
        LINEAR_MODE_TYPE_ROOTS: envToolchain.typeRoot,
        PATH: dirname(envToolchain.tscBin),
      },
      npxCacheDirs: [npxCache],
    });

    assert.equal(result.ok, true);
    assert.equal(result.toolchain.source, "env-override");
    assert.equal(result.toolchain.tscBin, envToolchain.tscBin);
    assert.deepEqual(result.toolchain.typeRoots, [envToolchain.typeRoot]);
  });

  it("infers sibling @types/node when LINEAR_MODE_TSC_BIN omits LINEAR_MODE_TYPE_ROOTS, and allows empty roots for standalone binary", () => {
    const workspace = createTempDir("linear-mode-tc-env-infer-");
    const toolDir = createTempDir("linear-mode-tc-tool-");
    const siblingToolchain = createToolchainTree(toolDir);

    const inferred = resolveTypecheckToolchain({
      cwd: workspace,
      env: { LINEAR_MODE_TSC_BIN: siblingToolchain.tscBin },
      npxCacheDirs: [],
    });
    assert.equal(inferred.ok, true);
    assert.equal(inferred.toolchain.source, "env-override");
    assert.deepEqual(inferred.toolchain.typeRoots, [siblingToolchain.typeRoot]);

    const standaloneDir = createTempDir("linear-mode-tc-standalone-");
    const standaloneTsc = join(standaloneDir, "custom-tsc");
    createFakeTscBinary(standaloneTsc);
    const standalone = resolveTypecheckToolchain({
      cwd: workspace,
      env: { LINEAR_MODE_TSC_BIN: standaloneTsc },
      npxCacheDirs: [],
    });
    assert.equal(standalone.ok, true);
    assert.equal(standalone.toolchain.source, "env-override");
    assert.deepEqual(standalone.toolchain.typeRoots, []);
    assert.deepEqual(buildTscArgs(standalone.toolchain), [
      "-p",
      "tsconfig.json",
      "--noEmit",
    ]);
  });

  it("fails fast when LINEAR_MODE_TSC_BIN or LINEAR_MODE_TYPE_ROOTS points to a missing path", () => {
    const workspace = createTempDir("linear-mode-tc-bad-env-");
    createToolchainTree(workspace);

    const missingBin = resolveTypecheckToolchain({
      cwd: workspace,
      env: { LINEAR_MODE_TSC_BIN: join(workspace, "does-not-exist", "tsc") },
      npxCacheDirs: [],
    });
    assert.equal(missingBin.ok, false);
    assert.match(missingBin.message, /LINEAR_MODE_TSC_BIN/);

    const existingBin = join(workspace, "node_modules", ".bin", "tsc");
    const missingRoots = resolveTypecheckToolchain({
      cwd: workspace,
      env: {
        LINEAR_MODE_TSC_BIN: existingBin,
        LINEAR_MODE_TYPE_ROOTS: join(workspace, "missing-types"),
      },
      npxCacheDirs: [],
    });
    assert.equal(missingRoots.ok, false);
    assert.match(missingRoots.message, /LINEAR_MODE_TYPE_ROOTS/);
  });

  it("resolves local node_modules when both tsc and @types/node exist, and falls through if @types/node is missing", () => {
    const workspace = createTempDir("linear-mode-tc-local-");
    const local = createToolchainTree(workspace, {
      typescriptVersion: "5.9.3",
      nodeTypesVersion: "24.19.4",
    });

    const hit = resolveTypecheckToolchain({
      cwd: workspace,
      env: { PATH: "" },
      npxCacheDirs: [],
    });
    assert.equal(hit.ok, true);
    assert.equal(hit.toolchain.source, "local-node-modules");
    assert.equal(hit.toolchain.tscBin, local.tscBin);
    assert.deepEqual(hit.toolchain.typeRoots, [local.typeRoot]);
    assert.equal(hit.toolchain.typescriptVersion, "5.9.3");
    assert.equal(hit.toolchain.nodeTypesVersion, "24.19.4");

    const partialWorkspace = createTempDir("linear-mode-tc-partial-local-");
    createToolchainTree(partialWorkspace, {
      includeTsc: true,
      includeNodeTypes: false,
    });
    const npxRoot = createTempDir("linear-mode-tc-fallback-npx-");
    const cached = createToolchainTree(join(npxRoot, "cached-1"), {
      typescriptVersion: "7.0.2",
      nodeTypesVersion: "26.6.6",
    });
    const fellThrough = resolveTypecheckToolchain({
      cwd: partialWorkspace,
      env: { PATH: "" },
      npxCacheDirs: [npxRoot],
    });
    assert.equal(fellThrough.ok, true);
    assert.equal(fellThrough.toolchain.source, "npx-cache");
    assert.equal(fellThrough.toolchain.tscBin, cached.tscBin);
  });

  it("resolves PATH tsc when paired with discoverable @types/node (prefix, symlink, or NODE_PATH) and skips unpaired PATH tsc", () => {
    const workspace = createTempDir("linear-mode-tc-path-ws-");
    const prefixDir = createTempDir("linear-mode-tc-prefix-");
    const binDir = join(prefixDir, "bin");
    const libNodeModules = join(prefixDir, "lib", "node_modules");
    const realTsc = join(libNodeModules, "typescript", "bin", "tsc");
    createFakeTscBinary(realTsc);
    mkdirSync(binDir, { recursive: true });
    const symlinkedTsc = join(binDir, "tsc");
    symlinkSync(realTsc, symlinkedTsc);
    mkdirSync(join(libNodeModules, "@types", "node"), { recursive: true });

    const viaPrefix = resolveTypecheckToolchain({
      cwd: workspace,
      env: { PATH: `:${binDir}` },
      npxCacheDirs: [],
    });
    assert.equal(viaPrefix.ok, true);
    assert.equal(viaPrefix.toolchain.source, "path");
    assert.equal(viaPrefix.toolchain.tscBin, symlinkedTsc);
    assert.deepEqual(viaPrefix.toolchain.typeRoots, [join(libNodeModules, "@types")]);

    const unpairedBinDir = createTempDir("linear-mode-tc-unpaired-path-");
    createFakeTscBinary(join(unpairedBinDir, "tsc"));
    const nonExecDir = createTempDir("linear-mode-tc-nonexec-");
    writeFileSync(join(nonExecDir, "tsc"), "#!/usr/bin/env sh\n", "utf8");
    chmodSync(join(nonExecDir, "tsc"), 0o644);

    const nodePathDir = createTempDir("linear-mode-tc-nodepath-");
    mkdirSync(join(nodePathDir, "@types", "node"), { recursive: true });
    const viaNodePath = resolveTypecheckToolchain({
      cwd: workspace,
      env: {
        PATH: `${nonExecDir}:${unpairedBinDir}`,
        NODE_PATH: nodePathDir,
      },
      npxCacheDirs: [],
    });
    assert.equal(viaNodePath.ok, true);
    assert.equal(viaNodePath.toolchain.source, "path");
    assert.equal(viaNodePath.toolchain.tscBin, join(unpairedBinDir, "tsc"));
    assert.deepEqual(viaNodePath.toolchain.typeRoots, [join(nodePathDir, "@types")]);

    const skippedUnpaired = resolveTypecheckToolchain({
      cwd: workspace,
      env: { PATH: `${nonExecDir}:${unpairedBinDir}` },
      npxCacheDirs: [],
    });
    assert.equal(skippedUnpaired.ok, false);
  });

  it("ranks npx cache candidates by highest TypeScript version, then @types/node version, then latest mtime, skipping incomplete entries", () => {
    const workspace = createTempDir("linear-mode-tc-npx-rank-");
    const homeDir = createTempDir("linear-mode-tc-home-");
    const npxRoot = join(homeDir, ".npm", "_npx");
    mkdirSync(npxRoot, { recursive: true });

    createToolchainTree(join(npxRoot, "only-tsc"), {
      includeTsc: true,
      includeNodeTypes: false,
      typescriptVersion: "9.9.9",
    });
    const olderDir = join(npxRoot, "older-ts");
    createToolchainTree(olderDir, {
      typescriptVersion: "5.9.3",
      nodeTypesVersion: "24.19.4",
    });
    const newerTsDir = join(npxRoot, "newer-ts");
    const newerTs = createToolchainTree(newerTsDir, {
      typescriptVersion: "7.0.2",
      nodeTypesVersion: "24.19.4",
    });
    const newerTsAndTypesDir = join(npxRoot, "newer-ts-and-types");
    const winner = createToolchainTree(newerTsAndTypesDir, {
      typescriptVersion: "7.0.2",
      nodeTypesVersion: "26.6.6",
    });
    const recentTime = new Date(Date.now() + 60_000);
    utimesSync(olderDir, recentTime, recentTime);
    utimesSync(newerTsDir, recentTime, recentTime);

    const byVersion = resolveTypecheckToolchain({
      cwd: workspace,
      env: { HOME: homeDir, PATH: "" },
    });
    assert.equal(byVersion.ok, true);
    assert.equal(byVersion.toolchain.source, "npx-cache");
    assert.equal(byVersion.toolchain.tscBin, winner.tscBin);
    assert.notEqual(byVersion.toolchain.tscBin, newerTs.tscBin);

    const mtimeCacheRoot = createTempDir("linear-mode-tc-mtime-");
    const first = join(mtimeCacheRoot, "a-older");
    const second = join(mtimeCacheRoot, "b-newer");
    createToolchainTree(first);
    const secondTree = createToolchainTree(second);
    writeFileSync(
      join(first, "node_modules", "typescript", "package.json").replace(
        "/typescript/package.json",
        "/broken.json",
      ),
      "{invalid",
      "utf8",
    );
    mkdirSync(join(first, "node_modules", "typescript"), { recursive: true });
    writeFileSync(
      join(first, "node_modules", "typescript", "package.json"),
      "{not-json",
      "utf8",
    );
    const olderDate = new Date("2025-01-01T00:00:00Z");
    const newerDate = new Date("2026-06-01T00:00:00Z");
    utimesSync(first, olderDate, olderDate);
    utimesSync(second, newerDate, newerDate);

    const byMtime = resolveTypecheckToolchain({
      cwd: workspace,
      env: { PATH: "" },
      npxCacheDirs: [mtimeCacheRoot],
    });
    assert.equal(byMtime.ok, true);
    assert.equal(byMtime.toolchain.tscBin, secondTree.tscBin);

    const winCache = createTempDir("linear-mode-tc-win-");
    const winNpx = join(winCache, "_npx");
    const winTree = createToolchainTree(join(winNpx, "win-entry"), {
      binName: "tsc.cmd",
      typescriptVersion: "7.0.2",
    });
    const winResult = resolveTypecheckToolchain({
      cwd: workspace,
      env: { NPM_CONFIG_CACHE: winCache, PATH: "" },
      platform: "win32",
    });
    assert.equal(winResult.ok, true);
    assert.equal(winResult.toolchain.tscBin, winTree.tscBin);
  });

  it("parses semver tuples and discovers explicit LINEAR_MODE_TYPE_ROOTS", () => {
    assert.deepEqual(parseSemverTuple("7.0.2"), [7, 0, 2]);
    assert.equal(parseSemverTuple("invalid"), undefined);
    assert.equal(parseSemverTuple(undefined), undefined);

    const workspace = createTempDir("linear-mode-tc-roots-");
    const rootA = join(workspace, "types-a");
    const rootB = join(workspace, "types-b");
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    const roots = findDiscoverableTypeRoots(
      join(workspace, "tsc"),
      workspace,
      { LINEAR_MODE_TYPE_ROOTS: `${rootA}, ${rootB}` },
    );
    assert.deepEqual(roots, [rootA, rootB]);
  });

  it("executes tsc via runTypecheck, forwards output/exit codes, handles spawn errors, and fails fast offline in CLI mode", () => {
    const workspace = createTempDir("linear-mode-tc-run-");
    const passTree = createToolchainTree(workspace, { tscExitCode: 0 });
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const passRun = runTypecheck({
      cwd: workspace,
      env: { PATH: process.env.PATH },
      npxCacheDirs: [],
      extraArgs: ["--pretty", "false"],
      stdout: (text) => stdoutChunks.push(text),
      stderr: (text) => stderrChunks.push(text),
    });
    assert.equal(passRun.exitCode, 0);
    assert.equal(passRun.resolution.ok, true);
    assert.deepEqual(passRun.args, [
      "-p",
      "tsconfig.json",
      "--noEmit",
      "--types",
      "node",
      "--typeRoots",
      passTree.typeRoot,
      "--pretty",
      "false",
    ]);
    assert.match(stdoutChunks.join(""), /FAKE_TSC_ARGS:.*--noEmit.*--types node/);
    assert.equal(stderrChunks.join(""), "");

    const nonExecBin = join(workspace, "non-exec-tsc");
    writeFileSync(nonExecBin, "#!/usr/bin/env sh\nexit 0\n", "utf8");
    chmodSync(nonExecBin, 0o644);
    const realSpawnErrChunks: string[] = [];
    const realSpawnErr = runTypecheck({
      cwd: workspace,
      env: { LINEAR_MODE_TSC_BIN: nonExecBin },
      npxCacheDirs: [],
      stdout: () => {},
      stderr: (text) => realSpawnErrChunks.push(text),
    });
    assert.equal(realSpawnErr.exitCode, 1);
    assert.match(realSpawnErrChunks.join(""), /Failed to execute tsc binary/);

    const spawnErrChunks: string[] = [];
    const errRun = runTypecheck({
      cwd: workspace,
      env: { PATH: "" },
      npxCacheDirs: [],
      stdout: () => {},
      stderr: (text) => spawnErrChunks.push(text),
      spawnRunner: () => ({
        status: null,
        stdout: "",
        stderr: "spawn stderr\n",
        error: new Error("EACCES"),
      }),
    });
    assert.equal(errRun.exitCode, 1);
    assert.match(spawnErrChunks.join(""), /spawn stderr/);
    assert.match(spawnErrChunks.join(""), /EACCES/);

    const emptyWorkspace = createTempDir("linear-mode-tc-empty-");
    const emptyHome = createTempDir("linear-mode-tc-empty-home-");
    const failStderr: string[] = [];
    const missingRun = runTypecheck({
      cwd: emptyWorkspace,
      env: { HOME: emptyHome, PATH: "" },
      stdout: () => {},
      stderr: (text) => failStderr.push(text),
    });
    assert.equal(missingRun.exitCode, 1);
    assert.equal(missingRun.resolution.ok, false);
    assert.match(failStderr.join(""), /LINEAR_MODE_TSC_BIN/);
    assert.match(failStderr.join(""), /networked `npx` is disabled/);

    const cliFail = spawnSync(process.execPath, [TYPECHECK_SCRIPT], {
      cwd: emptyWorkspace,
      env: {
        HOME: emptyHome,
        PATH: dirname(process.execPath),
      },
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(cliFail.status, 1);
    assert.match(cliFail.stderr ?? "", /LINEAR_MODE_TSC_BIN/);
  });
});

describe("scripts/install-hooks.ts idempotency and error handling", () => {
  it("idempotently configures git core.hooksPath in a temp git repo and ensures pre-commit is executable", () => {
    const repoDir = initTempGitRepo({ hookMode: 0o644 });
    const firstStdout: string[] = [];
    const firstStderr: string[] = [];

    const first = installGitHooks({
      cwd: repoDir,
      stdout: (text) => firstStdout.push(text),
      stderr: (text) => firstStderr.push(text),
    });
    assert.equal(first.ok, true);
    assert.equal(first.exitCode, 0);
    assert.equal(first.changed, true);
    assert.equal(readGitHooksPath(repoDir), DEFAULT_HOOKS_PATH);
    assert.match(firstStdout.join(""), /Configured git core\.hooksPath to \.githooks/);
    assert.equal(firstStderr.join(""), "");

    const hookStats = statSync(join(repoDir, DEFAULT_HOOKS_PATH, "pre-commit"));
    assert.notEqual(hookStats.mode & 0o111, 0);

    const secondStdout: string[] = [];
    const second = installGitHooks({
      cwd: repoDir,
      stdout: (text) => secondStdout.push(text),
      stderr: () => {},
    });
    assert.equal(second.ok, true);
    assert.equal(second.exitCode, 0);
    assert.equal(second.changed, false);
    assert.equal(readGitHooksPath(repoDir), DEFAULT_HOOKS_PATH);
    assert.match(secondStdout.join(""), /already configured/i);
  });

  it("updates an existing custom core.hooksPath and reports previous value", () => {
    const repoDir = initTempGitRepo();
    execFileSync("git", ["config", "--local", "core.hooksPath", ".custom-hooks"], {
      cwd: repoDir,
    });
    const out: string[] = [];
    const res = installGitHooks({
      cwd: repoDir,
      stdout: (text) => out.push(text),
      stderr: () => {},
    });
    assert.equal(res.ok, true);
    assert.equal(res.changed, true);
    assert.equal(res.previousHooksPath, ".custom-hooks");
    assert.equal(readGitHooksPath(repoDir), DEFAULT_HOOKS_PATH);
    assert.match(out.join(""), /Updated git core\.hooksPath from \.custom-hooks to \.githooks/);
  });

  it("fails cleanly outside git repos or when .githooks/pre-commit is missing or not a file", () => {
    const nonGitDir = createTempDir("linear-mode-nongit-");
    const nonGitErr: string[] = [];
    const nonGitRes = installGitHooks({
      cwd: nonGitDir,
      stdout: () => {},
      stderr: (text) => nonGitErr.push(text),
    });
    assert.equal(nonGitRes.ok, false);
    assert.equal(nonGitRes.exitCode, 1);
    assert.match(nonGitErr.join(""), /not inside a Git repository/);

    const missingDir = join(nonGitDir, "does-not-exist");
    const missingDirErr: string[] = [];
    const missingDirRes = installGitHooks({
      cwd: missingDir,
      stdout: () => {},
      stderr: (text) => missingDirErr.push(text),
    });
    assert.equal(missingDirRes.ok, false);
    assert.equal(missingDirRes.exitCode, 1);
    assert.match(missingDirErr.join(""), /not inside a Git repository/);

    const repoMissingHook = initTempGitRepo({ withHook: false });
    const missingErr: string[] = [];
    const missingRes = installGitHooks({
      cwd: repoMissingHook,
      stdout: () => {},
      stderr: (text) => missingErr.push(text),
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.exitCode, 1);
    assert.match(missingErr.join(""), /Pre-commit hook not found/);

    const repoDirHook = initTempGitRepo({ withHook: false });
    mkdirSync(join(repoDirHook, DEFAULT_HOOKS_PATH, "pre-commit"), { recursive: true });
    const dirErr: string[] = [];
    const dirRes = installGitHooks({
      cwd: repoDirHook,
      stdout: () => {},
      stderr: (text) => dirErr.push(text),
    });
    assert.equal(dirRes.ok, false);
    assert.equal(dirRes.exitCode, 1);
    assert.match(dirErr.join(""), /not a regular file/);
  });

  it("runs cleanly as a standalone CLI in a temp git repo", () => {
    const repoDir = initTempGitRepo();
    const run1 = spawnSync(process.execPath, [INSTALL_HOOKS_SCRIPT], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(run1.status, 0);
    assert.match(run1.stdout ?? "", /\.githooks/);
    assert.equal(readGitHooksPath(repoDir), DEFAULT_HOOKS_PATH);

    const run2 = spawnSync(process.execPath, [INSTALL_HOOKS_SCRIPT], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(run2.status, 0);
    assert.match(run2.stdout ?? "", /already configured/i);
  });
});

describe(".githooks/pre-commit executable mode and fast/full branches", () => {
  it("is executable and dispatches npm run check by default or npm run check:fast when LINEAR_MODE_FAST_HOOK=1", () => {
    const stats = statSync(PRE_COMMIT_HOOK);
    assert.equal(stats.isFile(), true);
    assert.notEqual(stats.mode & 0o111, 0);

    const workDir = createTempDir("linear-mode-hook-exec-");
    const fakeBinDir = join(workDir, "bin");
    const logPath = join(workDir, "npm-invocations.log");
    writeExecutableScript(
      join(fakeBinDir, "npm"),
      [
        "#!/usr/bin/env sh",
        `printf "%s\\n" "$*" >> "${logPath}"`,
        'exit "${FAKE_NPM_EXIT:-0}"',
        "",
      ].join("\n"),
    );

    const baseEnv = {
      PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    };

    const fullRes = spawnSync(PRE_COMMIT_HOOK, [], {
      cwd: workDir,
      env: baseEnv,
      encoding: "utf8",
    });
    assert.equal(fullRes.status, 0);

    const fastRes = spawnSync(PRE_COMMIT_HOOK, [], {
      cwd: workDir,
      env: { ...baseEnv, LINEAR_MODE_FAST_HOOK: "1" },
      encoding: "utf8",
    });
    assert.equal(fastRes.status, 0);

    const blockedRes = spawnSync(PRE_COMMIT_HOOK, [], {
      cwd: workDir,
      env: { ...baseEnv, LINEAR_MODE_FAST_HOOK: "0", FAKE_NPM_EXIT: "2" },
      encoding: "utf8",
    });
    assert.equal(blockedRes.status, 2);

    const invocations = readFileSync(logPath, "utf8").trim().split("\n");
    assert.deepEqual(invocations, [
      "run check",
      "run check:fast",
      "run check",
    ]);
  });
});

describe("package.json and .github/workflows/ci.yml wiring", () => {
  it("keeps zero external dependencies and wires all required quality-gate scripts", () => {
    const raw: unknown = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8"));
    assert.equal(isRecord(raw), true);
    if (!isRecord(raw)) {
      return;
    }
    assert.equal("dependencies" in raw, false);
    assert.equal("devDependencies" in raw, false);
    assert.equal(isRecord(raw.scripts), true);
    if (!isRecord(raw.scripts)) {
      return;
    }

    const scripts = raw.scripts;
    assert.equal(scripts.test, "node --test tests/*.test.ts");
    assert.equal(
      scripts.coverage,
      "mkdir -p coverage && node --test --experimental-test-coverage --test-reporter=lcov tests/*.test.ts > coverage/lcov.info",
    );
    assert.equal(
      scripts.crap,
      'crapper --threshold 10 --coverage-command "mkdir -p coverage && node --test --experimental-test-coverage --test-reporter=lcov tests/*.test.ts > coverage/lcov.info" src scripts',
    );
    assert.equal(scripts.dry, "dryer --threshold 0.8 src scripts");
    assert.equal(
      scripts.mutate,
      'mutator --use-existing-coverage --test-command "node --test tests/*.test.ts" src',
    );

    assert.equal(scripts["static-check"], "node scripts/static-check.ts");
    assert.equal(scripts.typecheck, "node scripts/typecheck.ts");
    assert.equal(
      scripts["check:fast"],
      "npm run static-check && npm run typecheck && npm run dry",
    );
    assert.equal(
      scripts.check,
      "npm run static-check && npm run typecheck && npm run dry && npm run crap",
    );
    assert.equal(scripts["install-hooks"], "node scripts/install-hooks.ts");
    assert.equal(
      scripts["crap:existing"],
      "crapper --threshold 10 --use-existing-coverage src scripts",
    );
    assert.equal(
      scripts["crap:fast"],
      "crapper --threshold 10 --changed --use-existing-coverage src scripts",
    );
  });

  it("configures GitHub Actions CI for push/pull_request on ubuntu-latest Node 26 with temp TypeScript install", () => {
    const ciYaml = readFileSync(CI_WORKFLOW_PATH, "utf8");
    assert.match(ciYaml, /^on:\s*[\r\n]+[\s\S]*\bpush:/m);
    assert.match(ciYaml, /^on:\s*[\r\n]+[\s\S]*\bpull_request:/m);
    assert.match(ciYaml, /runs-on:\s*ubuntu-latest/);
    assert.match(ciYaml, /node-version:\s*["']?26["']?/);
    assert.match(ciYaml, /RUNNER_TEMP/);
    assert.match(ciYaml, /npm install --prefix .* typescript @types\/node/);
    assert.match(ciYaml, /LINEAR_MODE_TSC_BIN=/);
    assert.match(ciYaml, /LINEAR_MODE_TYPE_ROOTS=/);
    assert.match(ciYaml, /npm run static-check/);
    assert.match(ciYaml, /npm run typecheck/);
    assert.match(ciYaml, /npm test/);
  });
});
