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
  CONTRACT_FIXTURE_PATH,
  loadHerdrPatmatContract,
  runLiveContractCheck,
  validateHerdrAgentStartHelpContract,
  validateHerdrNotificationShowHelpContract,
  validateHerdrTabCreateHelpContract,
  validateHerdrWaitHelpContract,
  validatePatmatHelpContract,
  validatePatmatWhoContract,
} from "../scripts/check-live-contract.ts";
import {
  DEFAULT_HOOKS_PATH,
  installGitHooks,
} from "../scripts/install-hooks.ts";
import {
  buildCrapperArgs,
  parseRunCrapArgs,
  summarizeCrapOutput,
} from "../scripts/run-crap.ts";
import {
  buildTscArgs,
  findDiscoverableTypeRoots,
  parseSemverTuple,
  resolveTypecheckToolchain,
  runTypecheck,
} from "../scripts/typecheck.ts";
import { createSpawnLiveRunner } from "../src/adapters/live/runner.ts";
import { createHerdrTransportWithRunner } from "../src/transport/internal/herdr-driver.ts";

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
    const roots = findDiscoverableTypeRoots(join(workspace, "tsc"), {
      cwd: workspace,
      env: { LINEAR_MODE_TYPE_ROOTS: `${rootA}, ${rootB}` },
      platform: process.platform,
    });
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

    const failingBin = join(workspace, "failing-tsc");
    writeExecutableScript(
      failingBin,
      [
        "#!/usr/bin/env sh",
        'printf "FAKE_TSC_STDOUT:%s\\n" "$*"',
        'printf "src/example.ts(1,1): error TS2322: synthetic failure\\n" >&2',
        "exit 2",
        "",
      ].join("\n"),
    );
    const failingStdout: string[] = [];
    const failingStderr: string[] = [];
    const failingRun = runTypecheck({
      cwd: workspace,
      env: {
        LINEAR_MODE_TSC_BIN: failingBin,
        LINEAR_MODE_TYPE_ROOTS: passTree.typeRoot,
        PATH: process.env.PATH,
      },
      npxCacheDirs: [],
      stdout: (text) => failingStdout.push(text),
      stderr: (text) => failingStderr.push(text),
    });
    assert.equal(failingRun.exitCode, 2);
    assert.equal(failingRun.resolution.ok, true);
    assert.match(failingStdout.join(""), /FAKE_TSC_STDOUT:.*--noEmit/);
    assert.match(failingStderr.join(""), /error TS2322: synthetic failure/);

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

    const repoFileHooksDir = initTempGitRepo({ withHook: false });
    writeFileSync(join(repoFileHooksDir, DEFAULT_HOOKS_PATH), "not-a-dir\n", "utf8");
    const enotdirErr: string[] = [];
    const enotdirRes = installGitHooks({
      cwd: repoFileHooksDir,
      stdout: () => {},
      stderr: (text) => enotdirErr.push(text),
    });
    assert.equal(enotdirRes.ok, false);
    assert.equal(enotdirRes.exitCode, 1);
    assert.match(enotdirErr.join(""), /Pre-commit hook not found/);
  });

  it("reports non-ENOENT stat errors (such as EACCES) instead of masking them as missing hook", () => {
    const repoDir = initTempGitRepo({ withHook: true });
    const hooksDir = join(repoDir, DEFAULT_HOOKS_PATH);
    const errChunks: string[] = [];
    chmodSync(hooksDir, 0o000);
    try {
      const res = installGitHooks({
        cwd: repoDir,
        stdout: () => {},
        stderr: (text) => errChunks.push(text),
      });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 1);
      assert.match(errChunks.join(""), /EACCES/i);
      assert.doesNotMatch(errChunks.join(""), /Pre-commit hook not found/);
    } finally {
      chmodSync(hooksDir, 0o700);
    }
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
        `printf "%s|GIT_DIR=%s|GIT_INDEX_FILE=%s\\n" "$*" "\${GIT_DIR:-}" "\${GIT_INDEX_FILE:-}" >> "${logPath}"`,
        'exit "${FAKE_NPM_EXIT:-0}"',
        "",
      ].join("\n"),
    );

    const baseEnv = {
      PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      GIT_DIR: "/outer/repo/.git",
      GIT_INDEX_FILE: "/outer/repo/.git/index",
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
      "run check|GIT_DIR=|GIT_INDEX_FILE=",
      "run check:fast|GIT_DIR=|GIT_INDEX_FILE=",
      "run check|GIT_DIR=|GIT_INDEX_FILE=",
    ]);
  });
});

function readPackageManifest(): {
  readonly raw: Record<string, unknown>;
  readonly scripts: Readonly<Record<string, string>>;
} {
  const parsed: unknown = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8"));
  assert.equal(isRecord(parsed), true);
  if (!isRecord(parsed)) {
    throw new Error("package.json must parse as a JSON object");
  }
  assert.equal(isRecord(parsed.scripts), true);
  if (!isRecord(parsed.scripts)) {
    throw new Error("package.json must declare a scripts object");
  }
  const scripts: Record<string, string> = {};
  for (const [name, cmd] of Object.entries(parsed.scripts)) {
    assert.equal(typeof cmd, "string", `package.json script "${name}" must be a string`);
    if (typeof cmd === "string") {
      scripts[name] = cmd;
    }
  }
  return { raw: parsed, scripts };
}

function extractNodeScriptPaths(command: string): readonly string[] {
  const paths: string[] = [];
  const pattern = /\bnode\s+(?:--[^\s]+\s+)*([^\s&|;]+\.ts)\b/g;
  for (const match of command.matchAll(pattern)) {
    if (match[1] !== undefined) {
      paths.push(match[1]);
    }
  }
  return paths;
}

function extractNpmRunTargets(command: string): readonly string[] {
  const targets: string[] = [];
  const pattern = /\bnpm\s+run\s+([a-zA-Z0-9:_-]+)/g;
  for (const match of command.matchAll(pattern)) {
    if (match[1] !== undefined) {
      targets.push(match[1]);
    }
  }
  return targets;
}

function parseCiWorkflowStructure(yamlText: string): {
  readonly triggers: ReadonlySet<string>;
  readonly jobs: readonly string[];
  readonly runCommands: readonly string[];
} {
  const triggers = new Set<string>();
  const jobs: string[] = [];
  const runCommands: string[] = [];
  const lines = yamlText.split(/\r?\n/);

  let section = "";
  let blockIndent: number | undefined;
  let blockLines: string[] = [];

  const flushBlock = (): void => {
    if (blockIndent !== undefined) {
      runCommands.push(blockLines.join("\n"));
      blockIndent = undefined;
      blockLines = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;

    if (blockIndent !== undefined) {
      if (trimmed.length === 0 || indent > blockIndent) {
        blockLines.push(trimmed);
        continue;
      }
      flushBlock();
    }

    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    if (indent === 0) {
      const colonIdx = trimmed.indexOf(":");
      section = colonIdx >= 0 ? trimmed.slice(0, colonIdx).trim() : "";
      if (section === "on") {
        const inlineRest = trimmed.slice(colonIdx + 1).trim();
        for (const item of inlineRest.replace(/^\[|\]$/g, "").split(",")) {
          const eventName = item.trim();
          if (eventName.length > 0) {
            triggers.add(eventName);
          }
        }
      }
      continue;
    }

    if (section === "on" && indent === 2) {
      const eventName = trimmed.split(":")[0]?.trim() ?? "";
      if (eventName.length > 0) {
        triggers.add(eventName);
      }
      continue;
    }

    if (section === "jobs") {
      if (indent === 2 && trimmed.endsWith(":")) {
        jobs.push(trimmed.slice(0, -1).trim());
        continue;
      }
      const runPrefix = trimmed.startsWith("- run:")
        ? "- run:"
        : trimmed.startsWith("run:")
          ? "run:"
          : undefined;
      if (runPrefix !== undefined) {
        const value = trimmed.slice(runPrefix.length).trim();
        if (value === "|" || value === ">") {
          blockIndent = indent;
          blockLines = [];
        } else if (value.length > 0) {
          runCommands.push(value);
        }
      }
    }
  }
  flushBlock();
  return { triggers, jobs, runCommands };
}

describe("package.json and .github/workflows/ci.yml contract", () => {
  it("declares zero external dependencies, Node >= 26 engine, and valid wired quality-gate scripts", () => {
    const { raw, scripts } = readPackageManifest();

    const deps = isRecord(raw.dependencies) ? Object.keys(raw.dependencies) : [];
    const devDeps = isRecord(raw.devDependencies)
      ? Object.keys(raw.devDependencies)
      : [];
    assert.deepEqual(deps, []);
    assert.deepEqual(devDeps, []);

    assert.equal(isRecord(raw.engines), true);
    if (isRecord(raw.engines)) {
      assert.equal(typeof raw.engines.node, "string");
      const majorMatch =
        typeof raw.engines.node === "string"
          ? /(\d+)/.exec(raw.engines.node)
          : null;
      assert.notEqual(majorMatch, null);
      assert.ok(Number(majorMatch?.[1] ?? "0") >= 26);
    }

    if (isRecord(raw.bin)) {
      for (const binPath of Object.values(raw.bin)) {
        assert.equal(typeof binPath, "string");
        if (typeof binPath === "string") {
          assert.equal(statSync(join(REPO_ROOT, binPath)).isFile(), true);
        }
      }
    }

    const requiredScripts = [
      "static-check",
      "typecheck",
      "install-hooks",
      "check:fast",
      "check",
      "check:live-contract",
      "test",
      "test:coverage",
      "dry",
      "dry:tests",
      "crap",
    ];
    for (const name of requiredScripts) {
      assert.equal(
        typeof scripts[name],
        "string",
        `Expected package.json script "${name}" to be defined`,
      );
      assert.ok((scripts[name] ?? "").trim().length > 0);
    }

    for (const scriptName of [
      "static-check",
      "typecheck",
      "install-hooks",
      "check:live-contract",
      "crap",
    ]) {
      const cmd = scripts[scriptName] ?? "";
      const targets = extractNodeScriptPaths(cmd);
      assert.ok(
        targets.length > 0,
        `Expected "${scriptName}" to execute a local TypeScript entrypoint`,
      );
      for (const target of targets) {
        assert.equal(
          statSync(join(REPO_ROOT, target)).isFile(),
          true,
          `Expected "${scriptName}" target "${target}" to exist`,
        );
      }
    }

    for (const compositeName of ["check:fast", "check"]) {
      const subScripts = extractNpmRunTargets(scripts[compositeName] ?? "");
      assert.ok(subScripts.length > 0);
      for (const sub of subScripts) {
        assert.ok(
          sub in scripts,
          `Composite script "${compositeName}" references undefined npm script "${sub}"`,
        );
      }
    }

    const fastGates = new Set(extractNpmRunTargets(scripts["check:fast"] ?? ""));
    assert.ok(fastGates.has("static-check"));
    assert.ok(fastGates.has("typecheck"));
    assert.ok(fastGates.has("dry"));

    const fullGates = new Set(extractNpmRunTargets(scripts.check ?? ""));
    assert.ok(fullGates.has("static-check"));
    assert.ok(fullGates.has("typecheck"));
    assert.ok(fullGates.has("dry"));
    assert.ok(fullGates.has("crap"));
  });

  it("defines a CI workflow whose job steps invoke valid package.json verification commands", () => {
    assert.equal(statSync(CI_WORKFLOW_PATH).isFile(), true);
    const { scripts } = readPackageManifest();
    const ci = parseCiWorkflowStructure(readFileSync(CI_WORKFLOW_PATH, "utf8"));

    assert.equal(ci.triggers.has("push"), true);
    assert.equal(ci.triggers.has("pull_request"), true);
    assert.ok(ci.jobs.length > 0, "Expected at least one CI job");
    assert.ok(ci.runCommands.length > 0, "Expected CI job steps with run commands");

    const invokedNpmScripts = new Set<string>();
    let runsNpmTest = false;
    for (const cmd of ci.runCommands) {
      for (const target of extractNpmRunTargets(cmd)) {
        assert.ok(
          target in scripts,
          `CI workflow invokes undefined npm script "${target}"`,
        );
        invokedNpmScripts.add(target);
      }
      if (/\bnpm\s+test\b/.test(cmd)) {
        runsNpmTest = true;
      }
    }

    assert.equal(invokedNpmScripts.has("static-check"), true);
    assert.equal(invokedNpmScripts.has("typecheck"), true);
    assert.equal(
      runsNpmTest ||
        invokedNpmScripts.has("test") ||
        invokedNpmScripts.has("test:coverage"),
      true,
    );
  });
});

describe("scripts/check-live-contract.ts and captured Herdr 0.9.5 / patmat fixture", () => {
  it("loads the captured contract fixture and validates all 6 Herdr/patmat contract shapes", () => {
    const fixturePath = join(REPO_ROOT, CONTRACT_FIXTURE_PATH);
    assert.equal(statSync(fixturePath).isFile(), true);
    const contract = loadHerdrPatmatContract(fixturePath);
    assert.equal(contract.schemaVersion, "herdr-0.9.5-patmat-0.1.0");
    assert.ok(contract.patmatHelpRequiredFlags.includes("--full-name"));
    assert.ok(contract.patmatHelpRequiredFlags.includes("--force"));
    assert.ok(contract.herdrTabCreateRequiredFlags.includes("--env"));
    assert.ok(contract.herdrAgentStartRequiredFlags.includes("--pane"));
    assert.ok(contract.herdrNotificationShowRequiredFlags.includes("--sound"));
    assert.deepEqual(contract.herdrNotificationSounds, ["none", "done", "request"]);

    const validHelp =
      "patmat spawn <kind> [--name NAME] [--full-name N] [--cwd DIR] [--role TEXT]\npatmat dismiss <full name> [--force]\n";
    assert.deepEqual(validatePatmatHelpContract(validHelp, contract), []);
    assert.equal(
      validatePatmatHelpContract("patmat spawn --name N", contract).length,
      4,
    );

    const validWaitHelp =
      "--until <STATUS> [possible values: idle, working, blocked, done, unknown]\n--timeout <MS>\n";
    assert.deepEqual(validateHerdrWaitHelpContract(validWaitHelp, contract), []);
    assert.equal(validateHerdrWaitHelpContract("--timeout", contract).length, 6);

    const validTabCreateHelp =
      "herdr tab create [--cwd DIR] [--label NAME] [--env KEY=VALUE] [--no-focus]\n";
    assert.deepEqual(
      validateHerdrTabCreateHelpContract(validTabCreateHelp, contract),
      [],
    );
    assert.equal(
      validateHerdrTabCreateHelpContract("--cwd --label", contract).length,
      2,
    );

    const validAgentStartHelp =
      "herdr agent start <NAME> [--kind CLI] [--pane PANE] [--timeout MS]\n";
    assert.deepEqual(
      validateHerdrAgentStartHelpContract(validAgentStartHelp, contract),
      [],
    );
    assert.equal(
      validateHerdrAgentStartHelpContract("--kind", contract).length,
      2,
    );

    const validNotifyHelp =
      "herdr notification show <TITLE> [--body TEXT] [--sound none|done|request]\n";
    assert.deepEqual(
      validateHerdrNotificationShowHelpContract(validNotifyHelp, contract),
      [],
    );
    assert.equal(
      validateHerdrNotificationShowHelpContract("--body done", contract).length,
      3,
    );

    const rawFixture: unknown = JSON.parse(readFileSync(fixturePath, "utf8"));
    assert.equal(isRecord(rawFixture), true);
    if (!isRecord(rawFixture)) return;
    assert.deepEqual(
      validatePatmatWhoContract(JSON.stringify([rawFixture.sampleRosterEntry])),
      [],
    );
    assert.equal(validatePatmatWhoContract("not-json").length, 1);
    assert.equal(validatePatmatWhoContract("{}").length, 1);
    assert.equal(validatePatmatWhoContract("[123]").length, 1);
    assert.equal(
      validatePatmatWhoContract(
        JSON.stringify([{ pane_id: 1, agent_status: 2, tokens: "bad" }]),
      ).length,
      3,
    );

    const tempDir = createTempDir("linear-mode-contract-bad-");
    const badPath = join(tempDir, "bad.json");
    writeFileSync(badPath, JSON.stringify({ schemaVersion: 123 }), "utf8");
    assert.throws(() => loadHerdrPatmatContract(badPath));
    writeFileSync(
      badPath,
      JSON.stringify({ schemaVersion: "1", patmatHelpRequiredFlags: [1] }),
      "utf8",
    );
    assert.throws(() => loadHerdrPatmatContract(badPath));
  });

  it("handles pass, skip-when-unavailable across all 6 probes, fail-closed --require-live, and real fixture round-trip against createHerdrTransportWithRunner", async () => {
    const contract = loadHerdrPatmatContract();
    const okRunner = (cmd: string, args: readonly string[]) => {
      if (cmd === "patmat" && args[0] === "help") {
        return {
          ok: true,
          exitCode: 0,
          stdout: "--name --full-name --role --cwd --force",
          stderr: "",
          timedOut: false,
        };
      }
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
        return {
          ok: true,
          exitCode: 0,
          stdout: "--until --timeout idle working blocked done unknown",
          stderr: "",
          timedOut: false,
        };
      }
      if (cmd === "herdr" && args[0] === "tab" && args[1] === "create") {
        return {
          ok: true,
          exitCode: 0,
          stdout: "--cwd --label --env --no-focus",
          stderr: "",
          timedOut: false,
        };
      }
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "start") {
        return {
          ok: true,
          exitCode: 0,
          stdout: "--kind --pane --timeout",
          stderr: "",
          timedOut: false,
        };
      }
      if (cmd === "herdr" && args[0] === "notification" && args[1] === "show") {
        return {
          ok: true,
          exitCode: 0,
          stdout: "--body --sound none done request",
          stderr: "",
          timedOut: false,
        };
      }
      return { ok: true, exitCode: 0, stdout: "[]", stderr: "", timedOut: false };
    };
    const okRun = runLiveContractCheck({
      contract,
      requireLive: true,
      runner: okRunner,
    });
    assert.equal(okRun.ok, true);
    assert.equal(okRun.skipped, false);
    assert.equal(okRun.exitCode, 0);

    const skippedRun = runLiveContractCheck({
      contract,
      requireLive: false,
      runner: () => ({
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "operation not permitted",
        timedOut: false,
        errorCode: "EPERM",
      }),
    });
    assert.equal(skippedRun.ok, true);
    assert.equal(skippedRun.skipped, true);

    for (const [failCmdName, failSubcmd] of [
      ["herdr", "tab"],
      ["herdr", "notification"],
      ["patmat", "who"],
    ] as const) {
      const partialSkipped = runLiveContractCheck({
        contract,
        requireLive: false,
        runner: (cmd, args) =>
          cmd === failCmdName && args[0] === failSubcmd
            ? {
                ok: false,
                exitCode: 1,
                stdout: "",
                stderr: "socket unavailable",
                timedOut: false,
              }
            : okRunner(cmd, args),
      });
      assert.equal(partialSkipped.ok, true);
      assert.equal(partialSkipped.skipped, true);
    }

    const strictFail = runLiveContractCheck({
      contract,
      requireLive: true,
      runner: () => ({
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "socket unavailable",
        timedOut: false,
      }),
    });
    assert.equal(strictFail.ok, false);
    assert.equal(strictFail.exitCode, 1);
    assert.equal(strictFail.violations.length, 6);

    const defaultRunner = createSpawnLiveRunner(5_000);
    const nodeOk = defaultRunner(process.execPath, [
      "-e",
      "process.stdout.write('ok')",
    ]);
    assert.equal(nodeOk.ok, true);
    assert.equal(nodeOk.stdout, "ok");
    const missingBin = defaultRunner(
      join(createTempDir("linear-mode-missing-bin-"), "does-not-exist"),
      [],
    );
    assert.equal(missingBin.ok, false);
    assert.equal(missingBin.errorCode, "ENOENT");

    const rawFixture: unknown = JSON.parse(
      readFileSync(join(REPO_ROOT, CONTRACT_FIXTURE_PATH), "utf8"),
    );
    assert.equal(isRecord(rawFixture), true);
    if (!isRecord(rawFixture)) return;
    let whoCalls = 0;
    let waitCalls = 0;
    const transport = createHerdrTransportWithRunner({}, (cmd, args) => {
      if (cmd === "herdr" && args[0] === "status") {
        return { ok: true, exitCode: 0, stdout: "running\n", stderr: "", timedOut: false };
      }
      if (cmd === "patmat" && args[0] === "who") {
        whoCalls += 1;
        return {
          ok: true,
          exitCode: 0,
          stdout: whoCalls === 1 ? "[]" : JSON.stringify([rawFixture.sampleRosterEntry]),
          stderr: "",
          timedOut: false,
        };
      }
      if (cmd === "patmat" && args[0] === "spawn") {
        assert.ok(args.includes("--full-name"));
        return { ok: true, exitCode: 0, stdout: "Started sub-agent probe-contract\n", stderr: "", timedOut: false };
      }
      if (cmd === "herdr" && args[0] === "tab" && args[1] === "create") {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify(rawFixture.sampleHerdrTabCreate),
          stderr: "",
          timedOut: false,
        };
      }
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "start") {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify(rawFixture.sampleHerdrAgentStart),
          stderr: "",
          timedOut: false,
        };
      }
      if (cmd === "patmat" && args[0] === "ask") {
        return { ok: true, exitCode: 0, stdout: "ask-contract-1\n", stderr: "", timedOut: false };
      }
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
        waitCalls += 1;
        const payload =
          waitCalls === 1
            ? rawFixture.sampleAgentWaitWorking
            : rawFixture.sampleAgentWaitIdle;
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify(payload),
          stderr: "",
          timedOut: false,
        };
      }
      if (cmd === "herdr" && args[0] === "pane" && args[1] === "read") {
        return { ok: true, exitCode: 0, stdout: "PONG:probe-contract\n", stderr: "", timedOut: false };
      }
      if (cmd === "patmat" && args[0] === "dismiss") {
        if (!args.includes("--force")) {
          return {
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: String(rawFixture.sampleDismissStillWorkingError),
            timedOut: false,
          };
        }
        return { ok: true, exitCode: 0, stdout: "Closed\n", stderr: "", timedOut: false };
      }
      if (cmd === "herdr" && args[0] === "pane" && args[1] === "close") {
        return { ok: true, exitCode: 0, stdout: "Closed pane\n", stderr: "", timedOut: false };
      }
      if (cmd === "herdr" && args[0] === "notification" && args[1] === "show") {
        return { ok: true, exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }
      return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
    });

    const spawned = await transport.spawn({
      cli: "agy",
      model: "auto",
      args: [],
      name: "probe-contract",
      fullName: "probe-contract",
      role: "preflight-probe",
      cwd: "/workspace/linear-mode",
    });
    assert.equal(spawned.ok, true);
    if (!spawned.ok) return;
    assert.equal(spawned.session.handle.paneId, "w8:p14");

    const askRes = await spawned.session.ask({
      subject: "probe",
      body: "Reply verbatim with PONG:probe-contract",
    });
    assert.deepEqual(askRes, { ok: true, askId: "ask-contract-1" });

    const ack = await spawned.session.wait({ until: "active", timeoutMs: 500 });
    assert.equal(ack.ok, true);
    assert.equal(ack.satisfied, true);
    assert.equal(ack.state, "working");

    const done = await spawned.session.wait({ until: "settled", timeoutMs: 500 });
    assert.equal(done.ok, true);
    assert.equal(done.satisfied, true);
    assert.equal(done.state, "idle");

    const output = await spawned.session.readOutput();
    assert.deepEqual(output, { ok: true, text: "PONG:probe-contract" });

    const reclaimRes = await spawned.session.reclaim();
    assert.deepEqual(reclaimRes, { ok: true, method: "patmat_dismiss_force" });

    // Path B round-trip using sampleHerdrTabCreate + sampleHerdrAgentStart
    const pathBSpawn = await transport.spawn({
      cli: "codex",
      name: "probe-contract",
      fullName: "probe-contract",
      role: "reviewer",
      cwd: "/workspace/linear-mode",
      env: { unset: ["GH_TOKEN"] },
    });
    assert.equal(pathBSpawn.ok, true);
    if (pathBSpawn.ok) {
      assert.equal(pathBSpawn.session.handle.paneId, "w8:p15");
      assert.equal(pathBSpawn.session.handle.fullName, "probe-contract");
    }

    const notifyRes = await transport.notify({
      title: "Contract check",
      body: "All probes ok",
      sound: "done",
    });
    assert.deepEqual(notifyRes, { ok: true });
  });
});

describe("scripts/run-crap.ts argument building and concise output summary", () => {
  it("parses --fast, --existing, and --full flags and summarizes large CRAP tables", () => {
    assert.deepEqual(parseRunCrapArgs([]), {
      mode: "full_coverage",
      fullOutput: false,
      topRows: 15,
    });
    assert.deepEqual(parseRunCrapArgs(["--fast", "--full"]), {
      mode: "fast_changed",
      fullOutput: true,
      topRows: 15,
    });
    assert.equal(parseRunCrapArgs(["--existing"]).mode, "existing_coverage");

    assert.ok(buildCrapperArgs(parseRunCrapArgs([])).includes("--coverage-command"));
    assert.ok(buildCrapperArgs(parseRunCrapArgs(["--fast"])).includes("--changed"));
    assert.ok(
      buildCrapperArgs(parseRunCrapArgs(["--existing"])).includes(
        "--use-existing-coverage",
      ),
    );

    const shortReport = "CRAP Report\n---\nfnA 1 100.0% 1.0\n";
    assert.equal(summarizeCrapOutput(shortReport, 15), shortReport);

    const rows = Array.from(
      { length: 20 },
      (_, idx) => `fn${idx} ns 5 90.0% ${(10 - idx * 0.2).toFixed(1)}`,
    );
    const fullTable = [
      "CRAP Report",
      "===========",
      "Function Namespace CC Cov% CRAP",
      "-------------------------------",
      ...rows,
      "Wrote .metrics/crap.edn",
    ].join("\n");
    const compact = summarizeCrapOutput(fullTable, 5);
    assert.match(compact, /15 lower-CRAP functions omitted; total=20, worst=10\.0/);
    assert.match(compact, /Wrote \.metrics\/crap\.edn/);
    assert.equal(compact.includes("fn4 "), true);
    assert.equal(compact.includes("fn5 "), false);

    const noFooterTable = [
      "CRAP Report",
      "-------------------------------",
      "unparsed-row-without-score",
      ...rows,
    ].join("\n");
    assert.match(
      summarizeCrapOutput(noFooterTable, 3),
      /18 lower-CRAP functions omitted; total=21, worst=n\/a/,
    );
  });
});
