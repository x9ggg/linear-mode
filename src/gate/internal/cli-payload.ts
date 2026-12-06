import { validateRedLinePolicy } from "../../config/config.ts";
import {
  hasNonEmptyStrings,
  isEnumString,
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainRecord,
  isPositiveInteger,
} from "../../domain/guards.ts";
import type { ParseResult, ValidationIssue } from "../../domain/types.ts";
import type {
  CiGateConfig,
  CircuitBreakerSignal,
  MergeGateCandidate,
  MergeGateCliPayload,
  MergeGateRedLineInput,
  PullRequestSnapshot,
} from "../merge-gate.ts";
import {
  type AbsoluteHumanRule,
  type ChangesetFile,
  RED_LINE_CATEGORIES,
  type SpecRedLineAuthorization,
} from "../redline.ts";

const PR_STATE_SET = new Set<string>(["OPEN", "QUEUED", "MERGED", "CLOSED"]);
const CI_CONCLUSION_SET = new Set<string>([
  "success",
  "pass",
  "failure",
  "skipped",
  "pending",
  "cancelled",
  "timed_out",
  "neutral",
]);
const RED_LINE_CATEGORY_SET = new Set<string>(RED_LINE_CATEGORIES);
const FILE_CHANGE_STATUS_SET = new Set<string>([
  "added",
  "modified",
  "deleted",
  "renamed",
]);
const BREAKER_SCOPE_SET = new Set<string>(["ticket", "cli_capability", "run"]);

function isOptionalValue(
  value: unknown,
  check: (entry: unknown) => boolean,
): boolean {
  return value === undefined || check(value);
}

function isNonEmptyStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function isEnumArray(
  value: unknown,
  allowed: ReadonlySet<string>,
): boolean {
  return (
    Array.isArray(value) &&
    value.every((entry) => isEnumString(entry, allowed))
  );
}

function isBoolean(value: unknown): boolean {
  return typeof value === "boolean";
}

function isMergeGateCandidateShape(value: unknown): value is MergeGateCandidate {
  return (
    isPlainRecord(value) &&
    isPositiveInteger(value.round) &&
    hasNonEmptyStrings(value, [
      "runId",
      "ticketId",
      "expectedHeadSha",
      "expectedBaseBranch",
      "expectedBaseRefOid",
    ])
  );
}

function isCiCheckRunShape(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    isNonEmptyString(value.name) &&
    isEnumString(value.conclusion, CI_CONCLUSION_SET) &&
    typeof value.trustedSource === "boolean" &&
    isOptionalValue(value.source, isNonEmptyString)
  );
}

function isBranchProtectionShape(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    isNonNegativeInteger(value.requiredApprovals) &&
    typeof value.allowSquashMerge === "boolean" &&
    isOptionalValue(value.requireMergeQueue, isBoolean) &&
    isOptionalValue(value.requiredChecks, isNonEmptyStringArray) &&
    isOptionalValue(value.hasDedicatedApprovalBot, isBoolean)
  );
}

function isPullRequestSnapshotShape(value: unknown): value is PullRequestSnapshot {
  return (
    isPlainRecord(value) &&
    isPositiveInteger(value.prNumber) &&
    hasNonEmptyStrings(value, [
      "headBranch",
      "headSha",
      "baseBranch",
      "baseRefOid",
    ]) &&
    isEnumString(value.state, PR_STATE_SET) &&
    typeof value.mergeable === "boolean" &&
    Array.isArray(value.checks) &&
    value.checks.every(isCiCheckRunShape) &&
    isOptionalValue(value.branchProtection, isBranchProtectionShape)
  );
}

function isCiGateConfigShape(value: unknown): value is CiGateConfig {
  return (
    isPlainRecord(value) &&
    (value.mode === "required_checks" || value.mode === "none") &&
    isOptionalValue(value.requiredChecks, isNonEmptyStringArray) &&
    isOptionalValue(value.noCiAccepted, isBoolean) &&
    isOptionalValue(value.noCiReason, isNonEmptyString)
  );
}

function isChangesetMetadataValid(value: Record<string, unknown>): boolean {
  return (
    isOptionalValue(value.diffContent, (entry) => typeof entry === "string") &&
    isOptionalValue(value.declaredCategories, (entry) =>
      isEnumArray(entry, RED_LINE_CATEGORY_SET),
    ) &&
    isOptionalValue(value.matchedCustomRules, isNonEmptyStringArray)
  );
}

function isChangesetFileShape(value: unknown): boolean {
  if (
    !isPlainRecord(value) ||
    !isNonEmptyString(value.path) ||
    !isEnumString(value.status, FILE_CHANGE_STATUS_SET)
  ) {
    return false;
  }
  const validOldPath =
    value.status === "renamed"
      ? isNonEmptyString(value.oldPath)
      : isOptionalValue(value.oldPath, isNonEmptyString);
  return validOldPath && isChangesetMetadataValid(value);
}

function isChangesetFileArray(value: unknown): value is readonly ChangesetFile[] {
  return Array.isArray(value) && value.every(isChangesetFileShape);
}

function isSpecAuthorizationShape(
  value: unknown,
): value is SpecRedLineAuthorization {
  return (
    isPlainRecord(value) &&
    hasNonEmptyStrings(value, ["specId", "specSnapshotHash"]) &&
    isOptionalValue(value.authorizedCategories, (entry) =>
      isEnumArray(entry, RED_LINE_CATEGORY_SET),
    ) &&
    isOptionalValue(value.authorizedCustomRules, isNonEmptyStringArray)
  );
}

function isCircuitBreakerSignalShape(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    typeof value.active === "boolean" &&
    isEnumString(value.scope, BREAKER_SCOPE_SET) &&
    isNonEmptyString(value.reason) &&
    isOptionalValue(value.ticketId, isNonEmptyString)
  );
}

function isCircuitBreakerArray(
  value: unknown,
): value is readonly CircuitBreakerSignal[] {
  return Array.isArray(value) && value.every(isCircuitBreakerSignalShape);
}

function toStatelessRegExp(pattern: RegExp): RegExp {
  return pattern.global || pattern.sticky
    ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""))
    : pattern;
}

function compileRegExpSafe(
  source: string,
  flags: string | undefined,
  path: string,
  errors: ValidationIssue[],
): { readonly ok: true; readonly value: RegExp } | { readonly ok: false } {
  try {
    return { ok: true, value: toStatelessRegExp(new RegExp(source, flags)) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    errors.push({ path, message: `invalid RegExp: ${detail}` });
    return { ok: false };
  }
}

function parseObjectContentPattern(
  raw: Record<string, unknown>,
  path: string,
  errors: ValidationIssue[],
): { readonly ok: true; readonly value: RegExp } | { readonly ok: false } {
  if (!isNonEmptyString(raw.source)) {
    errors.push({ path, message: "contentPattern object must have non-empty source" });
    return { ok: false };
  }
  if (raw.flags !== undefined && typeof raw.flags !== "string") {
    errors.push({ path: `${path}.flags`, message: "flags must be a string" });
    return { ok: false };
  }
  return compileRegExpSafe(raw.source, raw.flags, path, errors);
}

function parseContentPattern(
  raw: unknown,
  path: string,
  errors: ValidationIssue[],
): { readonly ok: true; readonly value?: RegExp } | { readonly ok: false } {
  if (raw === undefined) {
    return { ok: true };
  }
  if (raw instanceof RegExp) {
    return { ok: true, value: toStatelessRegExp(raw) };
  }
  if (typeof raw === "string") {
    if (!isNonEmptyString(raw)) {
      errors.push({ path, message: "contentPattern string must be non-empty" });
      return { ok: false };
    }
    return compileRegExpSafe(raw, undefined, path, errors);
  }
  if (isPlainRecord(raw)) {
    return parseObjectContentPattern(raw, path, errors);
  }
  errors.push({
    path,
    message:
      "contentPattern must be a RegExp, a non-empty regex string, or { source, flags? }",
  });
  return { ok: false };
}

function parseSingleAbsoluteHumanRule(
  raw: unknown,
  path: string,
  errors: ValidationIssue[],
): AbsoluteHumanRule | undefined {
  if (!isPlainRecord(raw)) {
    errors.push({ path, message: "must be an AbsoluteHumanRule object" });
    return undefined;
  }
  if (!isNonEmptyString(raw.id) || !isNonEmptyString(raw.description)) {
    errors.push({ path, message: "id and description must be non-empty strings" });
    return undefined;
  }
  if (raw.pathPatterns !== undefined && !isNonEmptyStringArray(raw.pathPatterns)) {
    errors.push({
      path: `${path}.pathPatterns`,
      message: "pathPatterns must be an array of non-empty strings",
    });
    return undefined;
  }
  const contentPattern = parseContentPattern(
    raw.contentPattern,
    `${path}.contentPattern`,
    errors,
  );
  if (!contentPattern.ok) {
    return undefined;
  }
  return {
    id: raw.id,
    description: raw.description,
    ...(raw.pathPatterns !== undefined ? { pathPatterns: raw.pathPatterns } : {}),
    ...(contentPattern.value !== undefined
      ? { contentPattern: contentPattern.value }
      : {}),
  };
}

function parseAbsoluteHumanRules(
  raw: unknown,
  errors: ValidationIssue[],
): readonly AbsoluteHumanRule[] | undefined {
  if (!Array.isArray(raw)) {
    errors.push({
      path: "redLine.absoluteHumanRules",
      message: "must be an array of AbsoluteHumanRule objects",
    });
    return undefined;
  }
  const rules: AbsoluteHumanRule[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const parsed = parseSingleAbsoluteHumanRule(
      raw[i],
      `redLine.absoluteHumanRules[${i}]`,
      errors,
    );
    if (parsed !== undefined) {
      rules.push(parsed);
    }
  }
  return rules;
}

function validateCheckedField<T>(
  raw: unknown,
  guard: (v: unknown) => v is T,
  path: string,
  message: string,
  errors: ValidationIssue[],
): T | undefined {
  if (!guard(raw)) {
    errors.push({ path, message });
    return undefined;
  }
  return raw;
}

function parseOptionalSpecAuth(
  raw: unknown,
  errors: ValidationIssue[],
): SpecRedLineAuthorization | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return validateCheckedField(
    raw,
    isSpecAuthorizationShape,
    "redLine.specAuthorization",
    "invalid specAuthorization",
    errors,
  );
}

function parseMergeGateRedLine(
  raw: unknown,
  errors: ValidationIssue[],
): MergeGateRedLineInput | undefined {
  if (!isPlainRecord(raw)) {
    errors.push({ path: "redLine", message: "must be a MergeGateRedLineInput object" });
    return undefined;
  }
  const startErrors = errors.length;
  const policyRes = validateRedLinePolicy(raw.policy);
  if (!policyRes.ok) {
    errors.push(...policyRes.errors);
  }
  const changeset = validateCheckedField(
    raw.changeset,
    isChangesetFileArray,
    "redLine.changeset",
    "invalid changeset array",
    errors,
  );
  const specAuthorization = parseOptionalSpecAuth(raw.specAuthorization, errors);
  const absoluteHumanRules =
    raw.absoluteHumanRules !== undefined
      ? parseAbsoluteHumanRules(raw.absoluteHumanRules, errors)
      : undefined;

  if (errors.length !== startErrors || !policyRes.ok || changeset === undefined) {
    return undefined;
  }
  return {
    policy: policyRes.value,
    changeset,
    ...(specAuthorization !== undefined ? { specAuthorization } : {}),
    ...(absoluteHumanRules !== undefined ? { absoluteHumanRules } : {}),
  };
}

function validateOptionalPayloadArrays(
  raw: Record<string, unknown>,
  errors: ValidationIssue[],
): {
  readonly circuitBreakers?: readonly CircuitBreakerSignal[];
  readonly trustedCheckSources?: readonly string[];
} {
  const circuitBreakers =
    raw.circuitBreakers !== undefined
      ? validateCheckedField(
          raw.circuitBreakers,
          isCircuitBreakerArray,
          "circuitBreakers",
          "invalid circuitBreakers",
          errors,
        )
      : undefined;
  const trustedCheckSources =
    raw.trustedCheckSources !== undefined
      ? validateCheckedField(
          raw.trustedCheckSources,
          isNonEmptyStringArray,
          "trustedCheckSources",
          "trustedCheckSources must be an array of non-empty strings",
          errors,
        )
      : undefined;
  return {
    ...(circuitBreakers !== undefined ? { circuitBreakers } : {}),
    ...(trustedCheckSources !== undefined ? { trustedCheckSources } : {}),
  };
}

export function parseMergeGateCliPayload(
  raw: unknown,
): ParseResult<MergeGateCliPayload> {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      errors: [{ path: "$", message: "merge-gate payload must be an object" }],
    };
  }
  const errors: ValidationIssue[] = [];
  const expectedEpoch = validateCheckedField(
    raw.expectedEpoch,
    isPositiveInteger,
    "expectedEpoch",
    "must be a positive integer",
    errors,
  );
  const candidate = validateCheckedField(
    raw.candidate,
    isMergeGateCandidateShape,
    "candidate",
    "invalid MergeGateCandidate",
    errors,
  );
  const pr = validateCheckedField(
    raw.pr,
    isPullRequestSnapshotShape,
    "pr",
    "invalid PullRequestSnapshot",
    errors,
  );
  const ci = validateCheckedField(
    raw.ci,
    isCiGateConfigShape,
    "ci",
    "invalid CiGateConfig",
    errors,
  );
  const redLine = parseMergeGateRedLine(raw.redLine, errors);
  const optionalArrays = validateOptionalPayloadArrays(raw, errors);

  if (
    errors.length > 0 ||
    expectedEpoch === undefined ||
    candidate === undefined ||
    pr === undefined ||
    ci === undefined ||
    redLine === undefined
  ) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      expectedEpoch,
      candidate,
      pr,
      ci,
      redLine,
      ...optionalArrays,
    },
  };
}
