export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function hasNonEmptyStrings(
  record: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return keys.every((key) => isNonEmptyString(record[key]));
}

export function isEnumString(
  value: unknown,
  allowed: ReadonlySet<string>,
): value is string {
  return typeof value === "string" && allowed.has(value);
}

const GIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

export function isValidGitSha(value: unknown): value is string {
  return typeof value === "string" && GIT_SHA_PATTERN.test(value);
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

export function dedupeTrimmedCaseInsensitive(
  values: readonly string[],
): readonly string[] {
  const byLower = new Map<string, string>();
  for (const raw of values) {
    const trimmed = raw.trim();
    const key = trimmed.toLowerCase();
    if (trimmed !== "" && !byLower.has(key)) {
      byLower.set(key, trimmed);
    }
  }
  return [...byLower.values()];
}
