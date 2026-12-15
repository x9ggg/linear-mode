import { readFileSync } from "node:fs";
import type { GitHubRemotePort } from "../adapters/github.ts";
import {
  createGhRemoteAdapter,
  type GhRemoteAdapterOptions,
} from "../adapters/live/gh-remote.ts";
import type { LiveCommandRunner } from "../adapters/live/runner.ts";
import { isNonEmptyString } from "../domain/guards.ts";
import type { InteractiveInputStream } from "../install/selector.ts";
import type { HerdrPatmatTransport } from "../transport/index.ts";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly stdin?: InteractiveInputStream;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly nowMs?: () => number;
  readonly transport?: HerdrPatmatTransport;
  readonly githubRemote?: GitHubRemotePort;
  readonly liveCommandRunner?: LiveCommandRunner;
}

export interface CliResult {
  readonly exitCode: number;
  readonly command: string;
}

export type CommandOptionSpec =
  | {
      readonly kind: "boolean";
      readonly flag: string;
      readonly description: string;
    }
  | {
      readonly kind: "string";
      readonly flag: string;
      readonly placeholder: string;
      readonly description: string;
      readonly required?: boolean;
      readonly default?: string;
    }
  | {
      readonly kind: "csv";
      readonly flag: string;
      readonly placeholder: string;
      readonly description: string;
      readonly required?: boolean;
      readonly multi?: boolean;
    }
  | {
      readonly kind: "integer";
      readonly flag: string;
      readonly placeholder: string;
      readonly description: string;
      readonly min: number;
      readonly max?: number;
      readonly default?: number;
      readonly required?: boolean;
    }
  | {
      readonly kind: "enum";
      readonly flag: string;
      readonly values: readonly string[];
      readonly description: string;
      readonly required?: boolean;
      readonly default?: string;
    };

export interface CommandSpec {
  readonly name: string;
  readonly summary: string;
  readonly usage?: string;
  readonly options: readonly CommandOptionSpec[];
}

export interface ParsedCommandArgs {
  hasFlag(flag: string): boolean;
  getString(flag: string): string | undefined;
  requireString(flag: string): string;
  getEnum<T extends string>(flag: string, values: readonly T[]): T | undefined;
  requireEnum<T extends string>(flag: string, values: readonly T[]): T;
  getInteger(flag: string): number | undefined;
  requireInteger(flag: string): number;
  getCsv(flag: string): readonly string[];
  hasCsvFlag(flag: string): boolean;
}

export type ParseCommandArgsResult =
  | { readonly ok: true; readonly args: ParsedCommandArgs }
  | { readonly ok: false; readonly error: string };

export type CommandHandler = (
  args: ParsedCommandArgs,
  io: CliIo,
) => Promise<CliResult> | CliResult;

export const HELP_TOKENS = new Set<string>(["help", "--help", "-h"]);

interface ParseState {
  readonly strings: Map<string, string>;
  readonly integers: Map<string, number>;
  readonly csvs: Map<string, string[]>;
  readonly booleans: Set<string>;
}

function parseCsvList(raw: string): readonly string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function formatExpectedEnumValues(values: readonly string[]): string {
  if (values.length === 2) {
    return `expected "${values[0]}" or "${values[1]}"`;
  }
  return `expected ${values.map((value) => `"${value}"`).join(", ")}`;
}

function parseIntegerValue(
  opt: Extract<CommandOptionSpec, { readonly kind: "integer" }>,
  raw: string,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  const parsed = /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  const withinMax = opt.max === undefined || parsed <= opt.max;
  if (!Number.isSafeInteger(parsed) || parsed < opt.min || !withinMax) {
    const bound =
      opt.max !== undefined ? `between ${opt.min} and ${opt.max}` : `>= ${opt.min}`;
    return {
      ok: false,
      error: `Invalid ${opt.flag} "${raw}": expected an integer ${bound}`,
    };
  }
  return { ok: true, value: parsed };
}

function applyCsvValue(
  opt: Extract<CommandOptionSpec, { readonly kind: "csv" }>,
  raw: string,
  state: ParseState,
): string | undefined {
  const items = parseCsvList(raw);
  if (items.length === 0) {
    return `Invalid ${opt.flag}: requires at least one non-empty value`;
  }
  if (opt.multi === true) {
    const existing = state.csvs.get(opt.flag);
    if (existing !== undefined) {
      existing.push(...items);
    } else {
      state.csvs.set(opt.flag, [...items]);
    }
    return undefined;
  }
  state.csvs.set(opt.flag, [...items]);
  return undefined;
}

function applyOptionValue(
  opt: CommandOptionSpec,
  raw: string,
  state: ParseState,
): string | undefined {
  if (opt.kind === "string") {
    if (!isNonEmptyString(raw)) {
      return `Invalid ${opt.flag}: ${opt.flag} must be non-empty`;
    }
    state.strings.set(opt.flag, raw);
    return undefined;
  }
  if (opt.kind === "enum") {
    if (!opt.values.includes(raw)) {
      return `Invalid ${opt.flag} "${raw}": ${formatExpectedEnumValues(opt.values)}`;
    }
    state.strings.set(opt.flag, raw);
    return undefined;
  }
  if (opt.kind === "integer") {
    const intRes = parseIntegerValue(opt, raw);
    if (!intRes.ok) {
      return intRes.error;
    }
    state.integers.set(opt.flag, intRes.value);
    return undefined;
  }
  if (opt.kind === "csv") {
    return applyCsvValue(opt, raw, state);
  }
  return undefined;
}

function applyStringOrIntegerDefault<T>(
  map: Map<string, T>,
  flag: string,
  required: boolean | undefined,
  defaultValue: T | undefined,
): string | undefined {
  if (map.has(flag)) {
    return undefined;
  }
  if (required === true) {
    return `Missing required flag ${flag}`;
  }
  if (defaultValue !== undefined) {
    map.set(flag, defaultValue);
  }
  return undefined;
}

function applyOptionDefaultsAndRequired(
  opt: CommandOptionSpec,
  state: ParseState,
): string | undefined {
  if (opt.kind === "boolean") {
    return undefined;
  }
  if (opt.kind === "csv") {
    return opt.required === true && !state.csvs.has(opt.flag)
      ? `Missing required flag ${opt.flag}`
      : undefined;
  }
  if (opt.kind === "integer") {
    return applyStringOrIntegerDefault(
      state.integers,
      opt.flag,
      opt.required,
      opt.default,
    );
  }
  return applyStringOrIntegerDefault(
    state.strings,
    opt.flag,
    opt.required,
    opt.default,
  );
}

function requireMapValue<T>(map: ReadonlyMap<string, T>, flag: string): T {
  const value = map.get(flag);
  if (value === undefined) {
    throw new Error(`Missing required flag ${flag}`);
  }
  return value;
}

function resolveEnumValue<T extends string>(
  map: ReadonlyMap<string, string>,
  flag: string,
  values: readonly T[],
): T | undefined {
  const value = map.get(flag);
  return value === undefined
    ? undefined
    : values.find((candidate) => candidate === value);
}

function requireEnumValue<T extends string>(
  map: ReadonlyMap<string, string>,
  flag: string,
  values: readonly T[],
): T {
  const value = resolveEnumValue(map, flag, values);
  if (value === undefined) {
    throw new Error(`Missing or invalid enum flag ${flag}`);
  }
  return value;
}

function createParsedCommandArgs(state: ParseState): ParsedCommandArgs {
  return {
    hasFlag: (flag) => state.booleans.has(flag),
    getString: (flag) => state.strings.get(flag),
    requireString: (flag) => requireMapValue(state.strings, flag),
    getEnum: (flag, values) => resolveEnumValue(state.strings, flag, values),
    requireEnum: (flag, values) => requireEnumValue(state.strings, flag, values),
    getInteger: (flag) => state.integers.get(flag),
    requireInteger: (flag) => requireMapValue(state.integers, flag),
    getCsv: (flag) => state.csvs.get(flag) ?? [],
    hasCsvFlag: (flag) => state.csvs.has(flag),
  };
}

function scanSingleToken(
  spec: CommandSpec,
  args: readonly string[],
  idx: number,
  optionByFlag: ReadonlyMap<string, CommandOptionSpec>,
  state: ParseState,
): { readonly nextIdx: number } | { readonly error: string } {
  const token = args[idx];
  if (token === undefined || !token.startsWith("--")) {
    return { error: `Unexpected positional argument "${token ?? ""}"` };
  }
  const opt = optionByFlag.get(token);
  if (opt === undefined) {
    return { error: `Unknown flag "${token}" for command "${spec.name}"` };
  }
  if (opt.kind === "boolean") {
    state.booleans.add(token);
    return { nextIdx: idx + 1 };
  }
  const next = args[idx + 1];
  if (next === undefined || next.startsWith("--")) {
    return { error: `Missing value for flag "${token}"` };
  }
  const valueErr = applyOptionValue(opt, next, state);
  return valueErr !== undefined ? { error: valueErr } : { nextIdx: idx + 2 };
}

function scanCommandTokens(
  spec: CommandSpec,
  args: readonly string[],
  optionByFlag: ReadonlyMap<string, CommandOptionSpec>,
  state: ParseState,
): string | undefined {
  let idx = 0;
  while (idx < args.length) {
    const step = scanSingleToken(spec, args, idx, optionByFlag, state);
    if ("error" in step) {
      return step.error;
    }
    idx = step.nextIdx;
  }
  return undefined;
}

export function parseCommandArgs(
  spec: CommandSpec,
  args: readonly string[],
): ParseCommandArgsResult {
  const optionByFlag = new Map<string, CommandOptionSpec>(
    spec.options.map((opt) => [opt.flag, opt]),
  );
  const state: ParseState = {
    strings: new Map(),
    integers: new Map(),
    csvs: new Map(),
    booleans: new Set(),
  };
  const scanError = scanCommandTokens(spec, args, optionByFlag, state);
  if (scanError !== undefined) {
    return { ok: false, error: scanError };
  }
  for (const opt of spec.options) {
    const reqErr = applyOptionDefaultsAndRequired(opt, state);
    if (reqErr !== undefined) {
      return { ok: false, error: reqErr };
    }
  }
  return { ok: true, args: createParsedCommandArgs(state) };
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

export function resolveStateRoot(
  args: ParsedCommandArgs,
  io: CliIo,
): string | undefined {
  return args.getString("--state-root") ?? resolveEnv(io).LINEAR_MODE_STATE_DIR;
}

export function resolveGitHubRemote(
  io: CliIo,
  options: GhRemoteAdapterOptions,
): GitHubRemotePort {
  return io.githubRemote ?? createGhRemoteAdapter(options, io.liveCommandRunner);
}

export function readJsonArgFile(filePath: string):
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly error: string } {
  try {
    const data: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return { ok: true, data };
  } catch (error) {
    return {
      ok: false,
      error: `Failed to read JSON file "${filePath}": ${formatUnknownError(error)}`,
    };
  }
}
