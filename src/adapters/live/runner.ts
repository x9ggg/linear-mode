import {
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
} from "node:child_process";
import { isNonEmptyString } from "../../ledger/ledger.ts";
import { redactSensitiveText } from "../../ledger/redaction.ts";
import { isPlainRecord } from "../../state/checkpoint.ts";

export const DEFAULT_LIVE_COMMAND_TIMEOUT_MS = 10_000;

const REPO_ID_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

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
  const timeout =
    options.timeoutMs !== undefined ? options.timeoutMs : defaultTimeoutMs;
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
  return (command, args, options = {}) =>
    normalizeSpawnOutcome(
      spawnSync(
        command,
        [...args],
        buildSpawnSyncOptions(options, defaultTimeoutMs),
      ),
    );
}

export function parseJsonSafe(
  raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    const value: unknown = JSON.parse(raw);
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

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

export function isValidRepoSlug(repoId: string): boolean {
  return REPO_ID_PATTERN.test(repoId) && !repoId.includes("..");
}

export function firstStringField(
  records: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): string | undefined {
  for (const record of records) {
    if (record === undefined) {
      continue;
    }
    for (const key of keys) {
      const value = record[key];
      if (isNonEmptyString(value)) {
        return value.trim();
      }
    }
  }
  return undefined;
}

export function walkRecordPath(
  root: unknown,
  path: readonly string[],
): Record<string, unknown> | undefined {
  let current: unknown = root;
  for (const key of path) {
    if (!isPlainRecord(current)) {
      return undefined;
    }
    current = current[key];
  }
  return isPlainRecord(current) ? current : undefined;
}
