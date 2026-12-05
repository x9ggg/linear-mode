import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type ToolchainSource =
  | "env-override"
  | "local-node-modules"
  | "path"
  | "npx-cache";

export interface ResolvedTypecheckToolchain {
  readonly source: ToolchainSource;
  readonly tscBin: string;
  readonly typeRoots: readonly string[];
  readonly typescriptVersion?: string;
  readonly nodeTypesVersion?: string;
}

export interface TypecheckResolutionSuccess {
  readonly ok: true;
  readonly toolchain: ResolvedTypecheckToolchain;
  readonly checked: readonly string[];
}

export interface TypecheckResolutionFailure {
  readonly ok: false;
  readonly message: string;
  readonly checked: readonly string[];
}

export type TypecheckResolutionResult =
  | TypecheckResolutionSuccess
  | TypecheckResolutionFailure;

export interface ResolveToolchainOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly npxCacheDirs?: readonly string[];
  readonly platform?: NodeJS.Platform;
}

export interface TypecheckEnvContext {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
}

export interface RunTypecheckOptions extends ResolveToolchainOptions {
  readonly tsconfigPath?: string;
  readonly extraArgs?: readonly string[];
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

export interface RunTypecheckResult {
  readonly exitCode: number;
  readonly resolution: TypecheckResolutionResult;
  readonly args: readonly string[];
}

interface SpawnTscResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

type SemverTuple = readonly [number, number, number];

interface InspectedNodeModulesToolchain {
  readonly tscBin: string;
  readonly typeRoot: string;
  readonly typescriptVersion?: string;
  readonly nodeTypesVersion?: string;
}

interface NpxCacheCandidate {
  readonly entryDir: string;
  readonly inspected: InspectedNodeModulesToolchain;
  readonly tsSemver: SemverTuple | undefined;
  readonly nodeSemver: SemverTuple | undefined;
  readonly mtimeMs: number;
}

type EnvOverrideResolution =
  | { readonly status: "absent" }
  | {
      readonly status: "resolved";
      readonly toolchain: ResolvedTypecheckToolchain;
    }
  | { readonly status: "error"; readonly error: string };

const MAX_TYPE_ROOT_ASCENT = 5;
const TYPECHECK_SCRIPT_PATH = fileURLToPath(import.meta.url);

function pathDelimiter(platform: NodeJS.Platform): string {
  return platform === "win32" ? ";" : ":";
}

function tscBinaryName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "tsc.cmd" : "tsc";
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  if (!isExistingFile(filePath)) {
    return false;
  }
  if (platform === "win32") {
    return true;
  }
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function hasNodeTypesDir(typeRootDir: string): boolean {
  return isExistingDirectory(join(typeRootDir, "node"));
}

function safeRealpath(targetPath: string): string | undefined {
  try {
    return realpathSync(targetPath);
  } catch {
    return undefined;
  }
}

function safeMtimeMs(targetPath: string): number {
  try {
    return statSync(targetPath).mtimeMs;
  } catch {
    return 0;
  }
}

function readPackageVersion(pkgJsonPath: string): string | undefined {
  if (!isExistingFile(pkgJsonPath)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "version" in parsed &&
      typeof parsed.version === "string"
    ) {
      return parsed.version;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function parseSemverTuple(version: string | undefined): SemverTuple | undefined {
  if (version === undefined) {
    return undefined;
  }
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (match === null) {
    return undefined;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])] as const;
}

function compareDefinedSemverDesc(
  left: SemverTuple,
  right: SemverTuple,
): number {
  const diffs = [right[0] - left[0], right[1] - left[1], right[2] - left[2]];
  for (const diff of diffs) {
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

function compareSemverDesc(
  left: SemverTuple | undefined,
  right: SemverTuple | undefined,
): number {
  if (left === undefined) {
    return right === undefined ? 0 : 1;
  }
  if (right === undefined) {
    return -1;
  }
  return compareDefinedSemverDesc(left, right);
}

function dedupePaths(items: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (item.length > 0 && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function parseTypeRootEntries(
  raw: string | undefined,
  ctx: TypecheckEnvContext,
): readonly string[] {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }
  const delim = pathDelimiter(ctx.platform);
  const parts: string[] = [];
  for (const commaPart of raw.split(",")) {
    for (const piece of commaPart.split(delim)) {
      const trimmed = piece.trim();
      if (trimmed.length > 0) {
        parts.push(resolve(ctx.cwd, trimmed));
      }
    }
  }
  return dedupePaths(parts);
}

function collectAncestorTypeRoots(startFile: string): readonly string[] {
  const roots: string[] = [];
  let current = dirname(startFile);
  for (let depth = 0; depth < MAX_TYPE_ROOT_ASCENT; depth += 1) {
    roots.push(
      join(current, "@types"),
      join(current, "node_modules", "@types"),
      join(current, "lib", "node_modules", "@types"),
    );
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return roots;
}

function collectNodePathTypeRoots(ctx: TypecheckEnvContext): readonly string[] {
  const rawNodePath = ctx.env.NODE_PATH;
  if (rawNodePath === undefined || rawNodePath.trim().length === 0) {
    return [];
  }
  return rawNodePath
    .split(pathDelimiter(ctx.platform))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => join(resolve(ctx.cwd, entry), "@types"));
}

export function findDiscoverableTypeRoots(
  tscBin: string,
  ctx: TypecheckEnvContext,
): readonly string[] {
  const explicit = parseTypeRootEntries(ctx.env.LINEAR_MODE_TYPE_ROOTS, ctx);
  if (explicit.length > 0 && explicit.every((dir) => isExistingDirectory(dir))) {
    return explicit;
  }
  const candidates: string[] = [
    join(ctx.cwd, "node_modules", "@types"),
    ...collectAncestorTypeRoots(tscBin),
  ];
  const realBin = safeRealpath(tscBin);
  if (realBin !== undefined && realBin !== tscBin) {
    candidates.push(...collectAncestorTypeRoots(realBin));
  }
  candidates.push(...collectNodePathTypeRoots(ctx));
  for (const candidate of dedupePaths(candidates)) {
    if (hasNodeTypesDir(candidate)) {
      return [candidate];
    }
  }
  return [];
}

function resolveEnvOverride(
  ctx: TypecheckEnvContext,
  checked: string[],
): EnvOverrideResolution {
  const rawBin = ctx.env.LINEAR_MODE_TSC_BIN?.trim();
  if (rawBin === undefined || rawBin.length === 0) {
    return { status: "absent" };
  }
  const tscBin = resolve(ctx.cwd, rawBin);
  checked.push(`env LINEAR_MODE_TSC_BIN=${tscBin}`);
  if (!isExistingFile(tscBin)) {
    return {
      status: "error",
      error: `LINEAR_MODE_TSC_BIN points to a missing file: ${tscBin}`,
    };
  }
  const explicitRoots = parseTypeRootEntries(ctx.env.LINEAR_MODE_TYPE_ROOTS, ctx);
  if (explicitRoots.length > 0) {
    const missingRoot = explicitRoots.find((dir) => !isExistingDirectory(dir));
    if (missingRoot !== undefined) {
      return {
        status: "error",
        error: `LINEAR_MODE_TYPE_ROOTS points to a missing directory: ${missingRoot}`,
      };
    }
    return {
      status: "resolved",
      toolchain: { source: "env-override", tscBin, typeRoots: explicitRoots },
    };
  }
  const inferredRoots = findDiscoverableTypeRoots(tscBin, ctx);
  return {
    status: "resolved",
    toolchain: { source: "env-override", tscBin, typeRoots: inferredRoots },
  };
}

function inspectNodeModulesToolchain(
  nodeModulesDir: string,
  platform: NodeJS.Platform,
): InspectedNodeModulesToolchain | undefined {
  const tscBin = join(nodeModulesDir, ".bin", tscBinaryName(platform));
  const typeRoot = join(nodeModulesDir, "@types");
  if (!isExistingFile(tscBin) || !hasNodeTypesDir(typeRoot)) {
    return undefined;
  }
  const typescriptVersion = readPackageVersion(
    join(nodeModulesDir, "typescript", "package.json"),
  );
  const nodeTypesVersion = readPackageVersion(
    join(nodeModulesDir, "@types", "node", "package.json"),
  );
  return {
    tscBin,
    typeRoot,
    ...(typescriptVersion !== undefined ? { typescriptVersion } : {}),
    ...(nodeTypesVersion !== undefined ? { nodeTypesVersion } : {}),
  };
}

function toResolvedToolchain(
  source: ToolchainSource,
  inspected: InspectedNodeModulesToolchain,
): ResolvedTypecheckToolchain {
  return {
    source,
    tscBin: inspected.tscBin,
    typeRoots: [inspected.typeRoot],
    ...(inspected.typescriptVersion !== undefined
      ? { typescriptVersion: inspected.typescriptVersion }
      : {}),
    ...(inspected.nodeTypesVersion !== undefined
      ? { nodeTypesVersion: inspected.nodeTypesVersion }
      : {}),
  };
}

function resolveLocalNodeModules(
  ctx: TypecheckEnvContext,
  checked: string[],
): ResolvedTypecheckToolchain | undefined {
  const nodeModulesDir = join(ctx.cwd, "node_modules");
  const tscBin = join(nodeModulesDir, ".bin", tscBinaryName(ctx.platform));
  const typeRoot = join(nodeModulesDir, "@types");
  checked.push(`local ${tscBin} + ${join(typeRoot, "node")}`);
  const inspected = inspectNodeModulesToolchain(nodeModulesDir, ctx.platform);
  return inspected !== undefined
    ? toResolvedToolchain("local-node-modules", inspected)
    : undefined;
}

function resolvePathTsc(
  ctx: TypecheckEnvContext,
  checked: string[],
): ResolvedTypecheckToolchain | undefined {
  const rawPath = ctx.env.PATH;
  checked.push("PATH tsc + discoverable @types/node");
  if (rawPath === undefined || rawPath.trim().length === 0) {
    return undefined;
  }
  const binName = tscBinaryName(ctx.platform);
  for (const dir of rawPath.split(pathDelimiter(ctx.platform))) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const candidateBin = join(trimmed, binName);
    if (!isExecutableFile(candidateBin, ctx.platform)) {
      continue;
    }
    const typeRoots = findDiscoverableTypeRoots(candidateBin, ctx);
    if (typeRoots.length > 0) {
      return { source: "path", tscBin: candidateBin, typeRoots };
    }
  }
  return undefined;
}

function resolveHomeDir(
  options: ResolveToolchainOptions,
  env: Readonly<Record<string, string | undefined>>,
): string {
  for (const candidate of [options.homeDir, env.HOME, env.USERPROFILE]) {
    if (candidate !== undefined && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return homedir();
}

function resolveNpxCacheRoots(
  options: ResolveToolchainOptions,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  if (options.npxCacheDirs !== undefined) {
    return dedupePaths(options.npxCacheDirs);
  }
  const roots: string[] = [];
  const npmCache = env.NPM_CONFIG_CACHE ?? env.npm_config_cache;
  if (npmCache !== undefined && npmCache.trim().length > 0) {
    roots.push(join(npmCache.trim(), "_npx"));
  }
  roots.push(join(resolveHomeDir(options, env), ".npm", "_npx"));
  return dedupePaths(roots);
}

function inspectNpxEntry(
  entryDir: string,
  platform: NodeJS.Platform,
): NpxCacheCandidate | undefined {
  if (!isExistingDirectory(entryDir)) {
    return undefined;
  }
  const inspected = inspectNodeModulesToolchain(
    join(entryDir, "node_modules"),
    platform,
  );
  if (inspected === undefined) {
    return undefined;
  }
  return {
    entryDir,
    inspected,
    tsSemver: parseSemverTuple(inspected.typescriptVersion),
    nodeSemver: parseSemverTuple(inspected.nodeTypesVersion),
    mtimeMs: safeMtimeMs(entryDir),
  };
}

function compareNpxCandidates(
  left: NpxCacheCandidate,
  right: NpxCacheCandidate,
): number {
  const tsOrder = compareSemverDesc(left.tsSemver, right.tsSemver);
  if (tsOrder !== 0) {
    return tsOrder;
  }
  const nodeOrder = compareSemverDesc(left.nodeSemver, right.nodeSemver);
  if (nodeOrder !== 0) {
    return nodeOrder;
  }
  const mtimeDiff = right.mtimeMs - left.mtimeMs;
  if (mtimeDiff !== 0) {
    return mtimeDiff;
  }
  return left.entryDir.localeCompare(right.entryDir);
}

function collectNpxCandidates(
  cacheRoot: string,
  platform: NodeJS.Platform,
): readonly NpxCacheCandidate[] {
  if (!isExistingDirectory(cacheRoot)) {
    return [];
  }
  const found: NpxCacheCandidate[] = [];
  for (const name of readdirSync(cacheRoot)) {
    const candidate = inspectNpxEntry(join(cacheRoot, name), platform);
    if (candidate !== undefined) {
      found.push(candidate);
    }
  }
  return found;
}

function resolveNpxCache(
  cacheRoots: readonly string[],
  platform: NodeJS.Platform,
  checked: string[],
): ResolvedTypecheckToolchain | undefined {
  const candidates: NpxCacheCandidate[] = [];
  for (const root of cacheRoots) {
    checked.push(`npx-cache ${root}`);
    candidates.push(...collectNpxCandidates(root, platform));
  }
  candidates.sort(compareNpxCandidates);
  const best = candidates[0];
  if (best === undefined) {
    return undefined;
  }
  return toResolvedToolchain("npx-cache", best.inspected);
}

function formatMissingToolchainMessage(
  checked: readonly string[],
  detail?: string,
): string {
  const lines = [
    "Offline typecheck failed: could not resolve `tsc` paired with `@types/node` (networked `npx` is disabled).",
    ...(detail !== undefined ? [`Reason: ${detail}`] : []),
    "Checked:",
    ...checked.map((entry) => `  - ${entry}`),
    "Fix (zero repo dependencies required):",
    "  1. Set LINEAR_MODE_TSC_BIN=/path/to/tsc (and optional LINEAR_MODE_TYPE_ROOTS=/path/to/@types)",
    "  2. Or install into an external tool dir:",
    "     npm install --prefix /tmp/linear-mode-tsc --no-save typescript @types/node",
    "     LINEAR_MODE_TSC_BIN=/tmp/linear-mode-tsc/node_modules/.bin/tsc LINEAR_MODE_TYPE_ROOTS=/tmp/linear-mode-tsc/node_modules/@types npm run typecheck",
    "  3. Or warm the offline npx cache while online:",
    "     npx --yes -p typescript -p @types/node tsc --version",
  ];
  return `${lines.join("\n")}\n`;
}

function normalizeEnvContext(
  options: ResolveToolchainOptions,
): TypecheckEnvContext {
  return {
    cwd: resolve(options.cwd ?? process.cwd()),
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
  };
}

function resolveFallbackToolchain(
  ctx: TypecheckEnvContext,
  options: ResolveToolchainOptions,
  checked: string[],
): ResolvedTypecheckToolchain | undefined {
  const resolvers: readonly (() => ResolvedTypecheckToolchain | undefined)[] = [
    () => resolveLocalNodeModules(ctx, checked),
    () => resolvePathTsc(ctx, checked),
    () =>
      resolveNpxCache(
        resolveNpxCacheRoots(options, ctx.env),
        ctx.platform,
        checked,
      ),
  ];
  for (const resolveNext of resolvers) {
    const found = resolveNext();
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

export function resolveTypecheckToolchain(
  options: ResolveToolchainOptions = {},
): TypecheckResolutionResult {
  const ctx = normalizeEnvContext(options);
  const checked: string[] = [];

  const envResult = resolveEnvOverride(ctx, checked);
  if (envResult.status === "resolved") {
    return { ok: true, toolchain: envResult.toolchain, checked };
  }
  if (envResult.status === "error") {
    return {
      ok: false,
      message: formatMissingToolchainMessage(checked, envResult.error),
      checked,
    };
  }

  const fallback = resolveFallbackToolchain(ctx, options, checked);
  if (fallback !== undefined) {
    return { ok: true, toolchain: fallback, checked };
  }

  return {
    ok: false,
    message: formatMissingToolchainMessage(checked),
    checked,
  };
}

export function buildTscArgs(
  toolchain: ResolvedTypecheckToolchain,
  tsconfigPath = "tsconfig.json",
  extraArgs: readonly string[] = [],
): readonly string[] {
  const args: string[] = ["-p", tsconfigPath, "--noEmit"];
  if (toolchain.typeRoots.length > 0) {
    args.push("--types", "node", "--typeRoots", toolchain.typeRoots.join(","));
  }
  args.push(...extraArgs);
  return args;
}

function spawnTsc(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
): SpawnTscResult {
  const res = spawnSync(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
  });
  if (res.error !== undefined) {
    return { status: null, stdout: "", stderr: "", error: res.error };
  }
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

interface NormalizedRunContext {
  readonly envCtx: TypecheckEnvContext;
  readonly tsconfigPath: string;
  readonly extraArgs: readonly string[];
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

function normalizeRunContext(
  options: RunTypecheckOptions,
): NormalizedRunContext {
  return {
    envCtx: normalizeEnvContext(options),
    tsconfigPath: options.tsconfigPath ?? "tsconfig.json",
    extraArgs: options.extraArgs ?? [],
    writeStdout: options.stdout ?? ((text: string) => process.stdout.write(text)),
    writeStderr: options.stderr ?? ((text: string) => process.stderr.write(text)),
  };
}

function reportTscSpawnOutcome(
  spawned: SpawnTscResult,
  tscBin: string,
  writeStdout: (text: string) => void,
  writeStderr: (text: string) => void,
): number {
  if (spawned.stdout.length > 0) {
    writeStdout(spawned.stdout);
  }
  if (spawned.stderr.length > 0) {
    writeStderr(spawned.stderr);
  }
  if (spawned.error !== undefined) {
    writeStderr(
      `Failed to execute tsc binary (${tscBin}): ${spawned.error.message}\n`,
    );
    return 1;
  }
  return spawned.status ?? 1;
}

export function runTypecheck(
  options: RunTypecheckOptions = {},
): RunTypecheckResult {
  const ctx = normalizeRunContext(options);
  const resolution = resolveTypecheckToolchain(options);
  if (!resolution.ok) {
    ctx.writeStderr(resolution.message);
    return { exitCode: 1, resolution, args: [] };
  }

  const args = buildTscArgs(
    resolution.toolchain,
    ctx.tsconfigPath,
    ctx.extraArgs,
  );
  const spawned = spawnTsc(resolution.toolchain.tscBin, args, {
    cwd: ctx.envCtx.cwd,
    env: ctx.envCtx.env,
  });
  const exitCode = reportTscSpawnOutcome(
    spawned,
    resolution.toolchain.tscBin,
    ctx.writeStdout,
    ctx.writeStderr,
  );
  return { exitCode, resolution, args };
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === TYPECHECK_SCRIPT_PATH
) {
  const result = runTypecheck({ extraArgs: process.argv.slice(2) });
  process.exitCode = result.exitCode;
}
