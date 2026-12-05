import { isNonEmptyString } from "../../ledger/ledger.ts";
import { isPlainRecord } from "../../state/checkpoint.ts";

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
