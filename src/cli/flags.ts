import { readFileSync } from "node:fs";
import type { CliProbe } from "../adapters/cli-probe.ts";
import type { LiveCommandRunner } from "../adapters/live-cli.ts";
import type { MergeGateRemoteAdapter } from "../gate/merge-gate.ts";
import { isNonEmptyString } from "../ledger/ledger.ts";
import type {
  CliProbeTransport,
  PreflightBranchProtectionProbe,
  PreflightCredentialProbe,
  PreflightRepoProbe,
  PreflightSkillProbe,
  PreflightWorktreeParentProbe,
} from "../preflight/probe.ts";
import type { GitCommandRunner } from "../resilience/handoff.ts";
import {
  isNonNegativeInteger,
  isPlainRecord,
  isPositiveInteger,
} from "../state/checkpoint.ts";

export interface CliPreflightDeps {
  readonly repoProbe?: PreflightRepoProbe;
  readonly branchProtectionProbe?: PreflightBranchProtectionProbe;
  readonly credentialProbe?: PreflightCredentialProbe;
  readonly skillProbe?: PreflightSkillProbe;
  readonly worktreeParentProbe?: PreflightWorktreeParentProbe;
  readonly cliTransport?: CliProbeTransport;
}

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cliProbe?: CliProbe;
  readonly preflightDeps?: CliPreflightDeps;
  readonly liveCommandRunner?: LiveCommandRunner;
  readonly mergeGateRemote?: MergeGateRemoteAdapter;
  readonly runGit?: GitCommandRunner;
  readonly readTextFile?: (filePath: string) => string;
}

export interface CliResult {
  readonly exitCode: number;
  readonly command: string;
}

export interface ParsedFlags {
  readonly values: ReadonlyMap<string, string>;
  readonly multiValues: ReadonlyMap<string, readonly string[]>;
  readonly booleans: ReadonlySet<string>;
}

export type ParseFlagsResult =
  | { readonly ok: true; readonly parsed: ParsedFlags }
  | { readonly ok: false; readonly error: string };

export type CommandHandler = (
  flags: ParsedFlags,
  io: CliIo,
) => Promise<CliResult> | CliResult;

const BOOLEAN_FLAGS = new Set<string>([
  "--json",
  "--execute",
  "--synthesize-handoff",
  "--build",
  "--fetch-remote-pr",
]);

export const HELP_TOKENS = new Set<string>(["help", "--help", "-h"]);

export function parseFlags(args: readonly string[]): ParseFlagsResult {
  const values = new Map<string, string>();
  const multiValues = new Map<string, string[]>();
  const booleans = new Set<string>();
  let idx = 0;
  while (idx < args.length) {
    const token = args[idx];
    if (token === undefined || !token.startsWith("--")) {
      return {
        ok: false,
        error: `Unexpected positional argument "${token ?? ""}"`,
      };
    }
    if (BOOLEAN_FLAGS.has(token)) {
      booleans.add(token);
      idx += 1;
      continue;
    }
    const next = args[idx + 1];
    if (next === undefined || next.startsWith("--")) {
      return { ok: false, error: `Missing value for flag "${token}"` };
    }
    values.set(token, next);
    const list = multiValues.get(token);
    if (list !== undefined) {
      list.push(next);
    } else {
      multiValues.set(token, [next]);
    }
    idx += 2;
  }
  return { ok: true, parsed: { values, multiValues, booleans } };
}

export function parseCsvList(raw: string): readonly string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

export function parseNumberFlag(
  flags: ParsedFlags,
  name: string,
  fallback: number,
): number {
  const raw = flags.values.get(name);
  return raw !== undefined ? Number(raw) : fallback;
}

export function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function resolveEnv(
  io: CliIo,
): Readonly<Record<string, string | undefined>> {
  return io.env !== undefined ? io.env : process.env;
}

export function resolveCwd(io: CliIo): string {
  return io.cwd !== undefined ? io.cwd : process.cwd();
}

export function resolveStateRootFlag(
  flags: ParsedFlags,
  io: CliIo,
): string | undefined {
  const fromFlag = flags.values.get("--state-root");
  if (fromFlag !== undefined) {
    return fromFlag;
  }
  return resolveEnv(io).LINEAR_MODE_STATE_DIR;
}

function defaultReadTextFile(filePath: string): string {
  return readFileSync(filePath, "utf8");
}

export function readJsonArgFile(
  filePath: string,
  io: CliIo,
):
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly error: string } {
  const reader =
    io.readTextFile !== undefined ? io.readTextFile : defaultReadTextFile;
  try {
    const data: unknown = JSON.parse(reader(filePath));
    return { ok: true, data };
  } catch (error) {
    return {
      ok: false,
      error: `Failed to read JSON file "${filePath}": ${formatUnknownError(error)}`,
    };
  }
}

export function expectRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value;
}

export function expectNonEmptyStringField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = record[key];
  if (!isNonEmptyString(value)) {
    throw new Error(`${label}.${key} must be a non-empty string`);
  }
  return value;
}

export function optionalNonEmptyStringField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (!isNonEmptyString(value)) {
    throw new Error(`${label}.${key} must be a non-empty string when provided`);
  }
  return value;
}

export function expectBooleanField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): boolean {
  const value = record[key];
  if (typeof value !== "boolean") {
    throw new Error(`${label}.${key} must be a boolean`);
  }
  return value;
}

export function expectMappedEnum<T>(
  record: Record<string, unknown>,
  key: string,
  map: ReadonlyMap<string, T>,
  label: string,
): T {
  const raw = record[key];
  const mapped = typeof raw === "string" ? map.get(raw) : undefined;
  if (mapped === undefined) {
    throw new Error(`Invalid ${label}.${key}: "${String(raw)}"`);
  }
  return mapped;
}

export function expectArrayField<T>(
  record: Record<string, unknown>,
  key: string,
  parser: (item: unknown, label: string) => T,
  label: string,
): readonly T[] {
  const raw = record[key];
  if (!Array.isArray(raw)) {
    throw new Error(`${label}.${key} must be an array`);
  }
  return raw.map((item, idx) => parser(item, `${label}.${key}[${idx}]`));
}

export function expectStringItem(item: unknown, label: string): string {
  if (!isNonEmptyString(item)) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return item;
}

export function expectPositiveIntField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): number {
  const value = record[key];
  if (!isPositiveInteger(value)) {
    throw new Error(`${label}.${key} must be a positive integer`);
  }
  return value;
}

export function expectNonNegativeIntField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): number {
  const value = record[key];
  if (!isNonNegativeInteger(value)) {
    throw new Error(`${label}.${key} must be a non-negative integer`);
  }
  return value;
}

export function parseRecordArray<T>(
  record: Record<string, unknown>,
  key: string,
  parseEntry: (rec: Record<string, unknown>, label: string) => T,
  label: string,
): readonly T[] {
  return expectArrayField(
    record,
    key,
    (item, itemLabel) => parseEntry(expectRecord(item, itemLabel), itemLabel),
    label,
  );
}

export function pickOptionalStrings<K extends string>(
  rec: Record<string, unknown>,
  keys: readonly K[],
  label: string,
): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const val = optionalNonEmptyStringField(rec, key, label);
    if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

export function parseMappedItem<T>(
  map: ReadonlyMap<string, T>,
): (item: unknown, label: string) => T {
  return (item, label) => {
    const mapped = typeof item === "string" ? map.get(item) : undefined;
    if (mapped === undefined) {
      throw new Error(`Invalid ${label}: "${String(item)}"`);
    }
    return mapped;
  };
}
