import {
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
} from "node:child_process";
import { isPlainRecord } from "../../domain/guards.ts";
import { redactSensitiveText } from "../../ledger/redaction.ts";

export const DEFAULT_LIVE_COMMAND_TIMEOUT_MS = 10_000;

export interface LiveCommandOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly input?: string;
}

export interface LiveCommandResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly errorCode?: string;
}

export type LiveCommandRunner = (
  command: string,
  args: readonly string[],
  options?: LiveCommandOptions,
) => LiveCommandResult;

export interface GitHelperOptions {
  readonly runner?: LiveCommandRunner;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface GitStatusOptions extends GitHelperOptions {
  readonly untrackedMode?: "all" | "normal";
}

export type GitLsRemoteResult =
  | { readonly ok: true; readonly refs: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly error: string; readonly timedOut: boolean };

export type GitStatusResult =
  | {
      readonly ok: true;
      readonly stdout: string;
      readonly entries: readonly string[];
    }
  | { readonly ok: false; readonly error: string; readonly timedOut: boolean };

export type GitValueResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: string; readonly timedOut: boolean };

function assertPositiveFiniteTimeout(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(
      `${label} must be a strictly positive finite number of milliseconds (received ${String(value)})`,
    );
  }
  return value;
}

function resolveTimeoutMs(
  timeoutMs: number | undefined,
  fallbackMs: number,
  label: string,
): number {
  if (timeoutMs === undefined) {
    return fallbackMs;
  }
  return assertPositiveFiniteTimeout(timeoutMs, label);
}

function readErrorCode(error: unknown): string | undefined {
  if (isPlainRecord(error) && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function resolveSpawnStderr(rawStderr: unknown, error: unknown): string {
  if (typeof rawStderr === "string" && rawStderr.trim() !== "") {
    return rawStderr;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "";
}

function buildSpawnSyncOptions(
  options: LiveCommandOptions,
  defaultTimeoutMs: number,
): SpawnSyncOptionsWithStringEncoding {
  const timeout = resolveTimeoutMs(
    options.timeoutMs,
    defaultTimeoutMs,
    "options.timeoutMs",
  );
  const stdinMode: "pipe" | "ignore" =
    options.input !== undefined ? "pipe" : "ignore";
  const stdio: ("pipe" | "ignore")[] = [stdinMode, "pipe", "pipe"];
  return {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: { ...options.env } } : {}),
    ...(options.input !== undefined ? { input: options.input } : {}),
    encoding: "utf8",
    timeout,
    stdio,
  };
}

function normalizeSpawnOutcome(result: {
  readonly status: number | null;
  readonly stdout: unknown;
  readonly stderr: unknown;
  readonly error?: unknown;
}): LiveCommandResult {
  const errorCode = readErrorCode(result.error);
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = resolveSpawnStderr(result.stderr, result.error);
  const exitCode = typeof result.status === "number" ? result.status : 1;
  return {
    ok: result.error === undefined && result.status === 0,
    exitCode,
    stdout,
    stderr,
    timedOut: errorCode === "ETIMEDOUT",
    ...(errorCode !== undefined ? { errorCode } : {}),
  };
}

export function createSpawnLiveRunner(
  defaultTimeoutMs = DEFAULT_LIVE_COMMAND_TIMEOUT_MS,
): LiveCommandRunner {
  const boundedDefaultTimeout = assertPositiveFiniteTimeout(
    defaultTimeoutMs,
    "defaultTimeoutMs",
  );
  return (command, args, options = {}) =>
    normalizeSpawnOutcome(
      spawnSync(
        command,
        [...args],
        buildSpawnSyncOptions(options, boundedDefaultTimeout),
      ),
    );
}

const DEFAULT_SPAWN_LIVE_RUNNER = createSpawnLiveRunner();

export function summarizeCommandFailure(result: LiveCommandResult): string {
  const detail = result.stderr.trim() || result.stdout.trim();
  const safeDetail = redactSensitiveText(detail);
  if (safeDetail !== "") {
    return safeDetail;
  }
  return result.timedOut
    ? "command timed out"
    : `exited with code ${result.exitCode}`;
}

export function buildCommandOptions(options: {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly input?: string;
}): LiveCommandOptions {
  return {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.input !== undefined ? { input: options.input } : {}),
  };
}

export function runGitCommand(
  cwd: string,
  args: readonly string[],
  options: GitHelperOptions = {},
): LiveCommandResult {
  const runner = options.runner ?? DEFAULT_SPAWN_LIVE_RUNNER;
  const timeoutMs = resolveTimeoutMs(
    options.timeoutMs,
    DEFAULT_LIVE_COMMAND_TIMEOUT_MS,
    "options.timeoutMs",
  );
  return runner(
    "git",
    args,
    buildCommandOptions({
      cwd,
      timeoutMs,
      ...(options.env !== undefined ? { env: options.env } : {}),
    }),
  );
}

function parseLsRemoteHeadsOutput(output: string): ReadonlyMap<string, string> {
  const refs = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\S+)\s+refs\/heads\/(\S+)\s*$/.exec(line);
    if (match !== null && match[1] !== undefined && match[2] !== undefined) {
      refs.set(match[2], match[1]);
    }
  }
  return refs;
}

export function gitLsRemoteHeads(
  repoDir: string,
  remoteName = "origin",
  options: GitHelperOptions = {},
): GitLsRemoteResult {
  const res = runGitCommand(
    repoDir,
    ["ls-remote", "--heads", remoteName],
    options,
  );
  if (!res.ok) {
    return {
      ok: false,
      error: summarizeCommandFailure(res),
      timedOut: res.timedOut,
    };
  }
  return { ok: true, refs: parseLsRemoteHeadsOutput(res.stdout) };
}

function buildGitStatusArgs(
  untrackedMode: "all" | "normal" | undefined,
): readonly string[] {
  if (untrackedMode === "all") {
    return ["status", "--porcelain=v1", "-uall", "-z"];
  }
  if (untrackedMode === "normal") {
    return ["status", "--porcelain=v1", "-unormal", "-z"];
  }
  return ["status", "--porcelain=v1", "-z"];
}

export function gitStatusPorcelainZ(
  cwd: string,
  options: GitStatusOptions = {},
): GitStatusResult {
  const res = runGitCommand(
    cwd,
    buildGitStatusArgs(options.untrackedMode),
    options,
  );
  if (!res.ok) {
    return {
      ok: false,
      error: summarizeCommandFailure(res),
      timedOut: res.timedOut,
    };
  }
  const entries = res.stdout.split("\0").filter((entry) => entry.trim() !== "");
  return { ok: true, stdout: res.stdout, entries };
}

function toGitValueResult(res: LiveCommandResult): GitValueResult {
  if (!res.ok) {
    return {
      ok: false,
      error: summarizeCommandFailure(res),
      timedOut: res.timedOut,
    };
  }
  const value = res.stdout.trim();
  if (value === "") {
    return {
      ok: false,
      error: "git command returned empty output",
      timedOut: false,
    };
  }
  return { ok: true, value };
}

export function gitRevParse(
  cwd: string,
  revParseArgs: readonly string[],
  options: GitHelperOptions = {},
): GitValueResult {
  return toGitValueResult(
    runGitCommand(cwd, ["rev-parse", ...revParseArgs], options),
  );
}

export function gitMergeBase(
  cwd: string,
  commitA: string,
  commitB: string,
  options: GitHelperOptions = {},
): GitValueResult {
  return toGitValueResult(
    runGitCommand(cwd, ["merge-base", commitA, commitB], options),
  );
}
