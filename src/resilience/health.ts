import type { AgentLifecycleState } from "../domain/types.ts";
import { isNonEmptyString } from "../ledger/ledger.ts";
import { isPlainRecord } from "../state/checkpoint.ts";

const VALID_AGENT_STATES: ReadonlyMap<string, AgentLifecycleState> = new Map([
  ["idle", "idle"],
  ["working", "working"],
  ["blocked", "blocked"],
  ["done", "done"],
  ["unknown", "unknown"],
]);

const DEFAULT_SOFT_WARNING_THRESHOLD_PERCENT = 80;

const APP_OR_TEST_LOG_LINE_PATTERN =
  /(?:\bHTTP\/\d(?:\.\d)?\s+\d{3}\b|\bcurl:\s*\(\d+\)|\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/\S*|^\s*(?:[✔✖▶]|PASS\b|FAIL\b)|\b(?:mock[-_\s]?server|test[-_\s]?server|\[app\]|\.test\.[tj]s))/i;

const SOFT_QUOTA_PATTERN =
  /\b(?:approaching your usage limit|quota warning|\d{2,3}%\s+of your quota|usage limit approaching|low quota remaining)\b/i;

const SOFT_CONTEXT_PATTERN =
  /\b(?:context window is almost full|approaching context limit|context limit approaching|low context remaining|auto-compacting)\b/i;

const SOFT_RATE_PATTERN =
  /\b(?:nearing rate limit|approaching rate limit|rate limit warning)\b/i;

interface CliErrorProfile {
  readonly quota: RegExp;
  readonly rateLimit: RegExp;
  readonly context: RegExp;
}

const CLI_ERROR_PROFILES: Readonly<Record<string, CliErrorProfile>> = {
  codex: {
    quota: /\b(?:insufficient_quota|usage_limit_reached|hit your usage limit)\b/i,
    rateLimit: /\b(?:openai|codex)\b.*\b(?:rate_limit_exceeded|rate limit reached|429)\b/i,
    context: /\b(?:context_length_exceeded|maximum context length)\b/i,
  },
  claude: {
    quota: /\b(?:credit balance is too low|hit your limit|quota exceeded)\b/i,
    rateLimit: /\b(?:rate_limit_error|overloaded_error|anthropic.*rate limit)\b/i,
    context: /\b(?:prompt is too long|context window exceeded)\b/i,
  },
  gemini: {
    quota: /\b(?:resource_exhausted|quota exceeded for quota metric)\b/i,
    rateLimit: /\b(?:generativelanguage\.googleapis\.com|gemini)\b.*\b(?:429|rate limit)\b/i,
    context: /\b(?:token count exceeds|exceeds the maximum number of tokens)\b/i,
  },
  agy: {
    quota: /\b(?:model quota exhausted|quota_exhausted|capacity_exhausted)\b/i,
    rateLimit: /\b(?:agy|antigravity)\b.*\b(?:rate limit|429)\b/i,
    context: /\b(?:token limit exceeded|context limit exceeded)\b/i,
  },
  grok: {
    quota: /\b(?:insufficient_credits|quota_exceeded)\b/i,
    rateLimit: /\b(?:xai|grok)\b.*\b(?:rate_limit_exceeded|rate limit)\b/i,
    context: /\b(?:maximum context length|context_length_exceeded)\b/i,
  },
  kimi: {
    quota: /\b(?:exceeded_current_quota|quota_exceeded)\b/i,
    rateLimit: /\b(?:rate_limit_reached_error|moonshot.*rate limit)\b/i,
    context: /\b(?:token_limit_exceeded|context_length_exceeded)\b/i,
  },
};

const GENERIC_CLI_ERROR_PROFILE: CliErrorProfile = {
  quota:
    /\b(?:usage_limit_reached|insufficient_quota|quota_exhausted|resource_exhausted|credit balance is too low|insufficient_credits|exceeded_current_quota)\b/i,
  rateLimit: /\b(?:rate_limit_error|overloaded_error|rate_limit_reached_error)\b/i,
  context: /\b(?:context_length_exceeded|prompt is too long|token_limit_exceeded)\b/i,
};

export type SoftWarningKind =
  | "quota_warning"
  | "context_window_warning"
  | "rate_limit_approaching";

export type HardExhaustionReason =
  | "cli_quota_exhausted"
  | "cli_rate_limit_exhausted"
  | "cli_context_exhausted"
  | "stalled_turn_timeout";

export interface AgentHealthObservation {
  readonly cli: string;
  readonly state: AgentLifecycleState;
  readonly paneOutput: string;
  readonly cliStderr?: string;
  readonly exitCode?: number | null;
  readonly elapsedSinceLastProgressMs: number;
  readonly turnTimeoutMs: number;
  readonly contextUsagePercent?: number;
  readonly softWarningThresholdPercent?: number;
  readonly canStillOutput?: boolean;
}

export type SoftWarningDetection =
  | {
      readonly detected: true;
      readonly kind: SoftWarningKind;
      readonly reason: string;
      readonly matchedSignal: string;
    }
  | { readonly detected: false };

export type HardExhaustionDetection =
  | {
      readonly detected: true;
      readonly reason: HardExhaustionReason;
      readonly cli: string;
      readonly message: string;
      readonly matchedSignal: string;
    }
  | { readonly detected: false };

export type AgentHealthClassification =
  | {
      readonly status: "healthy";
      readonly cli: string;
      readonly state: AgentLifecycleState;
      readonly reason: string;
    }
  | {
      readonly status: "soft_warning";
      readonly cli: string;
      readonly state: AgentLifecycleState;
      readonly kind: SoftWarningKind;
      readonly reason: string;
      readonly matchedSignal: string;
    }
  | {
      readonly status: "hard_exhausted";
      readonly cli: string;
      readonly state: AgentLifecycleState;
      readonly reason: HardExhaustionReason;
      readonly message: string;
      readonly matchedSignal: string;
    };

export class HealthValidationError extends Error {
  override readonly name = "HealthValidationError";

  constructor(message: string) {
    super(message);
  }
}

function normalizeCliName(cli: string): string {
  return cli.trim().toLowerCase();
}

function validatePercentOption(
  name: string,
  value: number | undefined,
  min: number,
): void {
  if (value === undefined) {
    return;
  }
  if (!Number.isFinite(value) || value < min || value > 100) {
    throw new HealthValidationError(
      `${name} must be a finite number between ${min} and 100`,
    );
  }
}

function validateHealthTimings(
  elapsedSinceLastProgressMs: number,
  turnTimeoutMs: number,
): void {
  if (
    !Number.isFinite(elapsedSinceLastProgressMs) ||
    elapsedSinceLastProgressMs < 0
  ) {
    throw new HealthValidationError(
      "elapsedSinceLastProgressMs must be a finite non-negative number",
    );
  }
  if (!Number.isFinite(turnTimeoutMs) || turnTimeoutMs <= 0) {
    throw new HealthValidationError(
      "turnTimeoutMs must be a strictly positive finite number",
    );
  }
}

function validateHealthObservation(obs: AgentHealthObservation): void {
  if (!isNonEmptyString(obs.cli)) {
    throw new HealthValidationError("cli must be a non-empty string");
  }
  if (!VALID_AGENT_STATES.has(obs.state)) {
    throw new HealthValidationError(`Invalid agent lifecycle state "${String(obs.state)}"`);
  }
  validateHealthTimings(obs.elapsedSinceLastProgressMs, obs.turnTimeoutMs);
  validatePercentOption("contextUsagePercent", obs.contextUsagePercent, 0);
  validatePercentOption(
    "softWarningThresholdPercent",
    obs.softWarningThresholdPercent,
    1,
  );
}

function parseRequiredField<T>(
  value: unknown,
  guard: (candidate: unknown) => candidate is T,
  errorMessage: string,
): T {
  if (!guard(value)) {
    throw new HealthValidationError(errorMessage);
  }
  return value;
}

function parseOptionalField<T>(
  value: unknown,
  guard: (candidate: unknown) => candidate is T,
  errorMessage: string,
): T | undefined {
  if (value === undefined) {
    return undefined;
  }
  return parseRequiredField(value, guard, errorMessage);
}

function isStringValue(value: unknown): value is string {
  return typeof value === "string";
}

function isBooleanValue(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isNumberValue(value: unknown): value is number {
  return typeof value === "number";
}

function isExitCodeValue(value: unknown): value is number | null {
  return (
    value === null || (typeof value === "number" && Number.isSafeInteger(value))
  );
}

function parseHealthCoreFields(raw: Record<string, unknown>): {
  readonly cli: string;
  readonly state: AgentLifecycleState;
  readonly paneOutput: string;
  readonly elapsedSinceLastProgressMs: number;
  readonly turnTimeoutMs: number;
} {
  const cli = parseRequiredField(
    raw.cli,
    isNonEmptyString,
    "cli must be a non-empty string",
  );
  const state =
    typeof raw.state === "string"
      ? VALID_AGENT_STATES.get(raw.state)
      : undefined;
  if (state === undefined) {
    throw new HealthValidationError(
      `Invalid agent lifecycle state "${String(raw.state)}"`,
    );
  }
  const paneOutput = parseRequiredField(
    raw.paneOutput,
    isStringValue,
    "paneOutput must be a string",
  );
  const elapsedSinceLastProgressMs = parseRequiredField(
    raw.elapsedSinceLastProgressMs,
    isNumberValue,
    "elapsedSinceLastProgressMs must be a finite non-negative number",
  );
  const turnTimeoutMs = parseRequiredField(
    raw.turnTimeoutMs,
    isNumberValue,
    "turnTimeoutMs must be a strictly positive finite number",
  );
  validateHealthTimings(elapsedSinceLastProgressMs, turnTimeoutMs);
  return {
    cli,
    state,
    paneOutput,
    elapsedSinceLastProgressMs,
    turnTimeoutMs,
  };
}

export function parseAgentHealthObservation(
  raw: unknown,
): AgentHealthObservation {
  if (!isPlainRecord(raw)) {
    throw new HealthValidationError("Agent health observation must be a JSON object");
  }
  const core = parseHealthCoreFields(raw);
  const cliStderr = parseOptionalField(
    raw.cliStderr,
    isStringValue,
    "cliStderr must be a string",
  );
  const exitCode = parseOptionalField(
    raw.exitCode,
    isExitCodeValue,
    "exitCode must be an integer or null",
  );
  const canStillOutput = parseOptionalField(
    raw.canStillOutput,
    isBooleanValue,
    "canStillOutput must be a boolean",
  );
  const contextUsagePercent = parseOptionalField(
    raw.contextUsagePercent,
    isNumberValue,
    "contextUsagePercent must be a finite number",
  );
  const softWarningThresholdPercent = parseOptionalField(
    raw.softWarningThresholdPercent,
    isNumberValue,
    "softWarningThresholdPercent must be a finite number",
  );
  validatePercentOption("contextUsagePercent", contextUsagePercent, 0);
  validatePercentOption(
    "softWarningThresholdPercent",
    softWarningThresholdPercent,
    1,
  );
  return {
    ...core,
    ...(cliStderr !== undefined ? { cliStderr } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(canStillOutput !== undefined ? { canStillOutput } : {}),
    ...(contextUsagePercent !== undefined ? { contextUsagePercent } : {}),
    ...(softWarningThresholdPercent !== undefined
      ? { softWarningThresholdPercent }
      : {}),
  };
}

function extractCliSignalText(obs: AgentHealthObservation): string {
  const filteredPaneLines = obs.paneOutput
    .split(/\r?\n/)
    .filter((line) => !APP_OR_TEST_LOG_LINE_PATTERN.test(line));
  if (isNonEmptyString(obs.cliStderr)) {
    filteredPaneLines.push(obs.cliStderr);
  }
  return filteredPaneLines.join("\n");
}

function matchCliErrorProfile(
  cli: string,
  cliText: string,
): { readonly reason: HardExhaustionReason; readonly signal: string } | undefined {
  const known = CLI_ERROR_PROFILES[cli];
  const profile = known !== undefined ? known : GENERIC_CLI_ERROR_PROFILE;
  const quotaMatch = profile.quota.exec(cliText);
  if (quotaMatch) {
    return { reason: "cli_quota_exhausted", signal: quotaMatch[0] };
  }
  const rateMatch = profile.rateLimit.exec(cliText);
  if (rateMatch) {
    return { reason: "cli_rate_limit_exhausted", signal: rateMatch[0] };
  }
  const contextMatch = profile.context.exec(cliText);
  if (contextMatch) {
    return { reason: "cli_context_exhausted", signal: contextMatch[0] };
  }
  return undefined;
}

function isStalledOrExited(obs: AgentHealthObservation): boolean {
  const timedOut = obs.elapsedSinceLastProgressMs >= obs.turnTimeoutMs;
  const nonZeroExit = typeof obs.exitCode === "number" && obs.exitCode !== 0;
  return (
    nonZeroExit ||
    timedOut ||
    obs.state === "blocked" ||
    obs.state === "unknown"
  );
}

const SOFT_WARNING_RULES: readonly {
  readonly kind: SoftWarningKind;
  readonly pattern: RegExp;
  readonly label: string;
}[] = [
  {
    kind: "quota_warning",
    pattern: SOFT_QUOTA_PATTERN,
    label: "quota soft warning",
  },
  {
    kind: "context_window_warning",
    pattern: SOFT_CONTEXT_PATTERN,
    label: "context soft warning",
  },
  {
    kind: "rate_limit_approaching",
    pattern: SOFT_RATE_PATTERN,
    label: "approaching rate limit",
  },
];

function canAgentEmitSoftWarning(obs: AgentHealthObservation): boolean {
  const exited = typeof obs.exitCode === "number";
  return (
    obs.canStillOutput !== false &&
    !exited &&
    (obs.state === "working" || obs.state === "idle")
  );
}

function matchSoftWarningText(cliText: string): SoftWarningDetection {
  for (const rule of SOFT_WARNING_RULES) {
    const match = rule.pattern.exec(cliText);
    if (match) {
      return {
        detected: true,
        kind: rule.kind,
        reason: `CLI reported ${rule.label}: ${match[0]}`,
        matchedSignal: match[0],
      };
    }
  }
  return { detected: false };
}

export function detectSoftWarning(
  obs: AgentHealthObservation,
): SoftWarningDetection {
  validateHealthObservation(obs);
  if (!canAgentEmitSoftWarning(obs)) {
    return { detected: false };
  }

  const threshold =
    obs.softWarningThresholdPercent !== undefined
      ? obs.softWarningThresholdPercent
      : DEFAULT_SOFT_WARNING_THRESHOLD_PERCENT;
  if (
    obs.contextUsagePercent !== undefined &&
    obs.contextUsagePercent >= threshold
  ) {
    return {
      detected: true,
      kind: "context_window_warning",
      reason: `Context usage reached ${obs.contextUsagePercent}% (threshold ${threshold}%)`,
      matchedSignal: "context_usage_threshold",
    };
  }

  return matchSoftWarningText(extractCliSignalText(obs));
}

export function detectHardExhaustion(
  obs: AgentHealthObservation,
): HardExhaustionDetection {
  validateHealthObservation(obs);
  const cli = normalizeCliName(obs.cli);
  if (!isStalledOrExited(obs) && obs.canStillOutput !== false) {
    return { detected: false };
  }

  const cliText = extractCliSignalText(obs);
  const cliError = matchCliErrorProfile(cli, cliText);
  if (cliError) {
    return {
      detected: true,
      reason: cliError.reason,
      cli,
      message: `CLI "${cli}" hard-exhausted (${cliError.reason}): ${cliError.signal}`,
      matchedSignal: cliError.signal,
    };
  }

  const stalledState = obs.state === "blocked" || obs.state === "unknown";
  if (stalledState && obs.elapsedSinceLastProgressMs >= obs.turnTimeoutMs) {
    return {
      detected: true,
      reason: "stalled_turn_timeout",
      cli,
      message: `CLI "${cli}" stalled in state "${obs.state}" for ${obs.elapsedSinceLastProgressMs}ms (limit ${obs.turnTimeoutMs}ms)`,
      matchedSignal: "turn_timeout",
    };
  }

  return { detected: false };
}

export function classifyAgentHealth(
  obs: AgentHealthObservation,
): AgentHealthClassification {
  const hard = detectHardExhaustion(obs);
  if (hard.detected) {
    return {
      status: "hard_exhausted",
      cli: hard.cli,
      state: obs.state,
      reason: hard.reason,
      message: hard.message,
      matchedSignal: hard.matchedSignal,
    };
  }

  const soft = detectSoftWarning(obs);
  if (soft.detected) {
    return {
      status: "soft_warning",
      cli: normalizeCliName(obs.cli),
      state: obs.state,
      kind: soft.kind,
      reason: soft.reason,
      matchedSignal: soft.matchedSignal,
    };
  }

  return {
    status: "healthy",
    cli: normalizeCliName(obs.cli),
    state: obs.state,
    reason: "Agent is healthy and within operating bounds",
  };
}
