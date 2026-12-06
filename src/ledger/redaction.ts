import { isPlainRecord } from "../domain/guards.ts";

const CANONICAL_REDACTED_TOKEN_PATTERN = /^\[REDACTED:[A-Z_]+\]$/;

const SECRET_ENV_ASSIGNMENT_PATTERN =
  /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY)[A-Za-z0-9_]*)(\s*=\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi;

const AUTH_HEADER_PATTERN =
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;

const GITHUB_TOKEN_PATTERN =
  /\b(?:gh[pos]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g;

const API_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}\b/g;

const POSIX_HOME_PATH_PATTERN =
  /\/(?:Users|home)\/[^/\s"'`),;\]]+(?:\/[^\s"'`),;\]]*)*/g;

const WINDOWS_HOME_PATH_PATTERN =
  /\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`),;\]]+(?:[\\/][^\\/\s"'`),;\]]*)*/gi;

function isCanonicalRedactedToken(value: string): boolean {
  return CANONICAL_REDACTED_TOKEN_PATTERN.test(value);
}

function redactEnvAssignments(text: string): string {
  return text.replace(
    SECRET_ENV_ASSIGNMENT_PATTERN,
    (fullMatch, key: string, separator: string, value: string) =>
      isCanonicalRedactedToken(value)
        ? fullMatch
        : `${key}${separator}[REDACTED:ENV]`,
  );
}

export function redactSensitiveText(text: string): string {
  return redactEnvAssignments(text)
    .replace(AUTH_HEADER_PATTERN, "$1 [REDACTED:AUTH]")
    .replace(GITHUB_TOKEN_PATTERN, "[REDACTED:TOKEN]")
    .replace(API_KEY_PATTERN, "[REDACTED:API_KEY]")
    .replace(WINDOWS_HOME_PATH_PATTERN, "[REDACTED:PATH]")
    .replace(POSIX_HOME_PATH_PATTERN, "[REDACTED:PATH]");
}

export function redactStringList(
  values: readonly string[],
): readonly string[] {
  return values.map((entry) => redactSensitiveText(entry));
}

function redactArrayValue(
  items: readonly unknown[],
  seen: WeakSet<object>,
): unknown {
  if (seen.has(items)) {
    return "[Circular]";
  }
  seen.add(items);
  try {
    return items.map((item) => redactJsonValueInternal(item, seen));
  } finally {
    seen.delete(items);
  }
}

function redactRecordValue(
  record: Record<string, unknown>,
  seen: WeakSet<object>,
): unknown {
  if (seen.has(record)) {
    return "[Circular]";
  }
  seen.add(record);
  try {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      if (entry === undefined || key === "__proto__") {
        continue;
      }
      result[key] = redactJsonValueInternal(entry, seen);
    }
    return result;
  } finally {
    seen.delete(record);
  }
}

function redactJsonValueInternal(
  value: unknown,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    return redactSensitiveText(value);
  }
  if (Array.isArray(value)) {
    return redactArrayValue(value, seen);
  }
  if (isPlainRecord(value)) {
    return redactRecordValue(value, seen);
  }
  return value;
}

export function redactJsonValue<T>(value: T): T;
export function redactJsonValue(value: unknown): unknown;
export function redactJsonValue(value: unknown): unknown {
  return redactJsonValueInternal(value, new WeakSet<object>());
}
