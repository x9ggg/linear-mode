import { spawnSync } from "node:child_process";
import { chmodSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_HOOKS_PATH = ".githooks";

export interface InstallHooksOptions {
  readonly cwd?: string;
  readonly hooksPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

export interface InstallHooksResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly changed: boolean;
  readonly hooksPath: string;
  readonly repoRoot?: string;
  readonly previousHooksPath?: string;
  readonly message: string;
}

interface GitCmdOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const INSTALL_HOOKS_SCRIPT_PATH = fileURLToPath(import.meta.url);

function execGit(args: readonly string[], cwd: string): GitCmdOutput {
  const res = spawnSync("git", [...args], { cwd, encoding: "utf8" });
  if (res.error !== undefined) {
    return { exitCode: 1, stdout: "", stderr: res.error.message };
  }
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout.trim(),
    stderr: res.stderr.trim(),
  };
}

const NOT_FOUND_ERRNO_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
]);

function readErrorCode(err: unknown): string | undefined {
  if (err instanceof Error && "code" in err) {
    return typeof err.code === "string" ? err.code : undefined;
  }
  return undefined;
}

function formatErrorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatPreCommitStatError(preCommitPath: string, err: unknown): string {
  const code = readErrorCode(err);
  if (code !== undefined && NOT_FOUND_ERRNO_CODES.has(code)) {
    return `Pre-commit hook not found at ${preCommitPath}.`;
  }
  return `Failed to access pre-commit hook at ${preCommitPath} (${code ?? "unknown"}): ${formatErrorDetail(err)}`;
}

function ensurePreCommitExecutable(
  preCommitPath: string,
  platform: NodeJS.Platform,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  let stats;
  try {
    stats = statSync(preCommitPath);
  } catch (err: unknown) {
    return {
      ok: false,
      reason: formatPreCommitStatError(preCommitPath, err),
    };
  }
  if (!stats.isFile()) {
    return {
      ok: false,
      reason: `Pre-commit hook path is not a regular file: ${preCommitPath}.`,
    };
  }
  if (platform !== "win32" && (stats.mode & 0o111) === 0) {
    chmodSync(preCommitPath, stats.mode | 0o755);
  }
  return { ok: true };
}

function failInstall(
  hooksPath: string,
  message: string,
  writeStderr: (text: string) => void,
  repoRoot?: string,
): InstallHooksResult {
  writeStderr(`${message}\n`);
  return {
    ok: false,
    exitCode: 1,
    changed: false,
    hooksPath,
    ...(repoRoot !== undefined ? { repoRoot } : {}),
    message,
  };
}

function readConfiguredHooksPath(repoRoot: string): string | undefined {
  const current = execGit(["config", "--local", "--get", "core.hooksPath"], repoRoot);
  if (current.exitCode !== 0 || current.stdout.length === 0) {
    return undefined;
  }
  return current.stdout;
}

function formatSuccessStatus(
  hooksPath: string,
  previousHooksPath: string | undefined,
  changed: boolean,
): string {
  if (!changed) {
    return `Git hooks already configured (core.hooksPath=${hooksPath}).`;
  }
  if (previousHooksPath !== undefined) {
    return `Updated git core.hooksPath from ${previousHooksPath} to ${hooksPath}.`;
  }
  return `Configured git core.hooksPath to ${hooksPath}.`;
}

interface NormalizedInstallContext {
  readonly cwd: string;
  readonly hooksPath: string;
  readonly platform: NodeJS.Platform;
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

type ConfigureHooksOutcome =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly previousHooksPath?: string;
    }
  | { readonly ok: false; readonly reason: string };

function normalizeInstallContext(
  options: InstallHooksOptions,
): NormalizedInstallContext {
  return {
    cwd: resolve(options.cwd ?? process.cwd()),
    hooksPath: options.hooksPath ?? DEFAULT_HOOKS_PATH,
    platform: options.platform ?? process.platform,
    writeStdout: options.stdout ?? ((text: string) => process.stdout.write(text)),
    writeStderr: options.stderr ?? ((text: string) => process.stderr.write(text)),
  };
}

function resolveGitRepoRoot(cwd: string):
  | { readonly ok: true; readonly repoRoot: string }
  | { readonly ok: false; readonly reason: string } {
  const topLevel = execGit(["rev-parse", "--show-toplevel"], cwd);
  if (topLevel.exitCode !== 0 || topLevel.stdout.length === 0) {
    return {
      ok: false,
      reason: `Cannot install git hooks: ${cwd} is not inside a Git repository (${topLevel.stderr || "git rev-parse failed"}).`,
    };
  }
  return { ok: true, repoRoot: topLevel.stdout };
}

function applyHooksPathConfig(
  repoRoot: string,
  hooksPath: string,
): ConfigureHooksOutcome {
  const previousHooksPath = readConfiguredHooksPath(repoRoot);
  if (previousHooksPath === hooksPath) {
    return { ok: true, changed: false, previousHooksPath };
  }
  const setRes = execGit(
    ["config", "--local", "core.hooksPath", hooksPath],
    repoRoot,
  );
  if (setRes.exitCode !== 0) {
    return {
      ok: false,
      reason: `Failed to set git core.hooksPath: ${setRes.stderr || "git config failed"}.`,
    };
  }
  return {
    ok: true,
    changed: true,
    ...(previousHooksPath !== undefined ? { previousHooksPath } : {}),
  };
}

export function installGitHooks(
  options: InstallHooksOptions = {},
): InstallHooksResult {
  const ctx = normalizeInstallContext(options);
  const rootRes = resolveGitRepoRoot(ctx.cwd);
  if (!rootRes.ok) {
    return failInstall(ctx.hooksPath, rootRes.reason, ctx.writeStderr);
  }
  const preCommitCheck = ensurePreCommitExecutable(
    join(rootRes.repoRoot, ctx.hooksPath, "pre-commit"),
    ctx.platform,
  );
  if (!preCommitCheck.ok) {
    return failInstall(
      ctx.hooksPath,
      preCommitCheck.reason,
      ctx.writeStderr,
      rootRes.repoRoot,
    );
  }
  const configRes = applyHooksPathConfig(rootRes.repoRoot, ctx.hooksPath);
  if (!configRes.ok) {
    return failInstall(
      ctx.hooksPath,
      configRes.reason,
      ctx.writeStderr,
      rootRes.repoRoot,
    );
  }
  const message = formatSuccessStatus(
    ctx.hooksPath,
    configRes.previousHooksPath,
    configRes.changed,
  );
  ctx.writeStdout(`${message}\n`);
  return {
    ok: true,
    exitCode: 0,
    changed: configRes.changed,
    hooksPath: ctx.hooksPath,
    repoRoot: rootRes.repoRoot,
    ...(configRes.previousHooksPath !== undefined
      ? { previousHooksPath: configRes.previousHooksPath }
      : {}),
    message,
  };
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === INSTALL_HOOKS_SCRIPT_PATH
) {
  const result = installGitHooks();
  process.exitCode = result.exitCode;
}
