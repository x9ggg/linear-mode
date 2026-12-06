import type {
  AfkArgs,
  ExecutionConfig,
  LinearModeConfig,
  ModelTierConfig,
  PanelRoleName,
  PanelSeatConfig,
  ParseResult,
  ReasoningBudget,
  RedLineCategory,
  RedLineEnforcement,
  RedLinePolicy,
  RedLinePolicyOverride,
  RepoConfigOverride,
  ResolvedExecutionConfig,
  RolesConfig,
  RoleTierPair,
  SingleRoleName,
  ValidationIssue,
} from "../../domain/types.ts";
import { isPlainRecord } from "../../domain/guards.ts";

const SINGLE_ROLES: readonly SingleRoleName[] = [
  "Coordinator",
  "Researcher",
  "Implementer",
];

const PANEL_ROLES: readonly PanelRoleName[] = ["Reviewer", "Verifier"];

const REASONING_BUDGET_MAP: ReadonlyMap<string, ReasoningBudget> = new Map([
  ["none", "none"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
  ["xhigh", "xhigh"],
  ["auto", "auto"],
  ["inherit-parent", "inherit-parent"],
]);

const RED_LINE_CATEGORIES: readonly RedLineCategory[] = [
  "auth_permissions_secrets",
  "destructive_db_migration",
  "production_deploy_pipeline",
  "breaking_external_api",
  "new_paid_dependency",
];

const ALLOWED_RED_LINE_CATEGORIES = new Set<string>(RED_LINE_CATEGORIES);

export const ENFORCEMENT_RANK: Readonly<Record<RedLineEnforcement, number>> = {
  allow: 0,
  require_spec: 1,
  always_human: 2,
};

export const DEFAULT_RED_LINE_POLICY: RedLinePolicy = {
  categoryRules: {
    auth_permissions_secrets: "require_spec",
    destructive_db_migration: "require_spec",
    production_deploy_pipeline: "require_spec",
    breaking_external_api: "require_spec",
    new_paid_dependency: "require_spec",
  },
  absoluteProtectedPaths: [],
  customRules: {},
  blockWorkflowChanges: true,
};

export const DEFAULT_EXECUTION_CONFIG: ResolvedExecutionConfig = {
  maxParallelTickets: 1,
  serializeVerification: false,
};

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (isPlainRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeJsonValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function serializeCanonicalJson(value: unknown): string {
  return `${JSON.stringify(canonicalizeJsonValue(value), null, 2)}\n`;
}

function isEnforcement(value: unknown): value is RedLineEnforcement {
  return typeof value === "string" && Object.hasOwn(ENFORCEMENT_RANK, value);
}

function parseNonEmptyString(
  value: unknown,
  path: string,
  errors: ValidationIssue[],
): string | undefined {
  if (typeof value !== "string" || value.trim() === "") {
    errors.push({ path, message: "must be a non-empty string" });
    return undefined;
  }
  return value.trim();
}

function parseOptionalString(
  value: unknown,
  path: string,
  errors: ValidationIssue[],
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return parseNonEmptyString(value, path, errors);
}

function parseStringList(
  value: unknown,
  path: string,
  errors: ValidationIssue[],
  normalizeUniqueSorted: boolean,
): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    errors.push({ path, message: "must be an array of non-empty strings" });
    return undefined;
  }
  const items: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = parseNonEmptyString(value[i], `${path}[${i}]`, errors);
    if (item !== undefined) {
      items.push(item);
    }
  }
  return normalizeUniqueSorted ? [...new Set(items)].sort() : items;
}

function parseStringMap(
  value: unknown,
  path: string,
  errors: ValidationIssue[],
): Readonly<Record<string, string>> {
  if (value === undefined) {
    return {};
  }
  if (!isPlainRecord(value)) {
    errors.push({ path, message: "must be a string-to-string map" });
    return {};
  }
  const result: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(value)) {
    const key = rawKey.trim();
    if (key === "") {
      errors.push({ path, message: "map keys must be non-empty strings" });
      continue;
    }
    const parsedVal = parseNonEmptyString(rawVal, `${path}.${key}`, errors);
    if (parsedVal !== undefined) {
      result[key] = parsedVal;
    }
  }
  return result;
}

function parseBooleanField(
  value: unknown,
  path: string,
  errors: ValidationIssue[],
): boolean | undefined {
  if (typeof value !== "boolean") {
    errors.push({ path, message: "must be a boolean" });
    return undefined;
  }
  return value;
}

function parsePositiveSafeIntField(
  value: unknown,
  path: string,
  errors: ValidationIssue[],
): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    errors.push({ path, message: "must be a positive safe integer" });
    return undefined;
  }
  return value;
}

function parseExecutionConfig(
  input: unknown,
  errors: ValidationIssue[],
): ExecutionConfig | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (!isPlainRecord(input)) {
    errors.push({
      path: "execution",
      message: "must be an ExecutionConfig object",
    });
    return undefined;
  }
  const out: {
    maxParallelTickets?: number;
    serializeVerification?: boolean;
  } = {};
  if (input.maxParallelTickets !== undefined) {
    const maxParallelTickets = parsePositiveSafeIntField(
      input.maxParallelTickets,
      "execution.maxParallelTickets",
      errors,
    );
    if (maxParallelTickets !== undefined) {
      out.maxParallelTickets = maxParallelTickets;
    }
  }
  if (input.serializeVerification !== undefined) {
    const serializeVerification = parseBooleanField(
      input.serializeVerification,
      "execution.serializeVerification",
      errors,
    );
    if (serializeVerification !== undefined) {
      out.serializeVerification = serializeVerification;
    }
  }
  return out;
}

function parseReasoningBudget(
  value: unknown,
  path: string,
  errors: ValidationIssue[],
): ReasoningBudget | undefined {
  if (typeof value === "string") {
    const matched = REASONING_BUDGET_MAP.get(value);
    if (matched !== undefined) {
      return matched;
    }
  }
  errors.push({ path, message: "must be a valid reasoning budget" });
  return undefined;
}

function parseAfkArgs(
  value: unknown,
  path: string,
  errors: ValidationIssue[],
): AfkArgs | undefined {
  if (value === "auto" || value === "inherit-parent") {
    return value;
  }
  if (Array.isArray(value)) {
    const parsed = parseStringList(value, path, errors, false);
    if (parsed !== undefined && parsed.length === value.length) {
      return parsed;
    }
    errors.push({
      path,
      message: "afkArgs array items must be non-empty strings",
    });
    return undefined;
  }
  errors.push({
    path,
    message: 'must be "auto", "inherit-parent", or string[]',
  });
  return undefined;
}

function assembleModelTier(
  cli: string | undefined,
  model: string | undefined,
  reasoningBudget: ReasoningBudget | undefined,
  afkArgs: AfkArgs | undefined,
  vendor: string | undefined,
  quotaPool: string | undefined,
): ModelTierConfig | undefined {
  if (
    cli === undefined ||
    model === undefined ||
    reasoningBudget === undefined ||
    afkArgs === undefined
  ) {
    return undefined;
  }
  return {
    cli,
    model,
    reasoningBudget,
    afkArgs,
    ...(vendor !== undefined ? { vendor } : {}),
    ...(quotaPool !== undefined ? { quotaPool } : {}),
  };
}

function parseModelTier(
  input: unknown,
  path: string,
  errors: ValidationIssue[],
): ModelTierConfig | undefined {
  if (!isPlainRecord(input)) {
    errors.push({ path, message: "must be a ModelTier object" });
    return undefined;
  }
  const startErrors = errors.length;
  const cli = parseNonEmptyString(input.cli, `${path}.cli`, errors);
  const model = parseNonEmptyString(input.model, `${path}.model`, errors);
  const reasoningBudget = parseReasoningBudget(
    input.reasoningBudget,
    `${path}.reasoningBudget`,
    errors,
  );
  const afkArgs = parseAfkArgs(input.afkArgs, `${path}.afkArgs`, errors);
  const vendor = parseOptionalString(input.vendor, `${path}.vendor`, errors);
  const quotaPool = parseOptionalString(
    input.quotaPool,
    `${path}.quotaPool`,
    errors,
  );
  const tier = assembleModelTier(
    cli,
    model,
    reasoningBudget,
    afkArgs,
    vendor,
    quotaPool,
  );
  return errors.length === startErrors ? tier : undefined;
}

function parseRoleTierPair(
  input: unknown,
  path: string,
  errors: ValidationIssue[],
): RoleTierPair | undefined {
  if (!isPlainRecord(input)) {
    errors.push({
      path,
      message: "must be an object with primary and secondary tiers",
    });
    return undefined;
  }
  const startErrors = errors.length;
  const primary = parseModelTier(input.primary, `${path}.primary`, errors);
  const secondary = parseModelTier(input.secondary, `${path}.secondary`, errors);
  if (
    errors.length !== startErrors ||
    primary === undefined ||
    secondary === undefined
  ) {
    return undefined;
  }
  return { primary, secondary };
}

function parseSinglePanelSeat(
  rawSeat: unknown,
  seatPath: string,
  seenIds: Set<string>,
  errors: ValidationIssue[],
): PanelSeatConfig | undefined {
  if (!isPlainRecord(rawSeat)) {
    errors.push({ path: seatPath, message: "must be a panel seat object" });
    return undefined;
  }
  const startErrors = errors.length;
  const seatId = parseNonEmptyString(
    rawSeat.seatId,
    `${seatPath}.seatId`,
    errors,
  );
  if (seatId !== undefined && seenIds.has(seatId)) {
    errors.push({
      path: `${seatPath}.seatId`,
      message: `duplicate seatId "${seatId}"`,
    });
  }
  const pair = parseRoleTierPair(rawSeat, seatPath, errors);
  if (
    errors.length !== startErrors ||
    seatId === undefined ||
    pair === undefined
  ) {
    return undefined;
  }
  seenIds.add(seatId);
  return { seatId, primary: pair.primary, secondary: pair.secondary };
}

function parsePanelSeats(
  input: unknown,
  path: string,
  errors: ValidationIssue[],
): readonly PanelSeatConfig[] | undefined {
  if (!Array.isArray(input) || input.length === 0) {
    errors.push({ path, message: "must be a non-empty array of panel seats" });
    return undefined;
  }
  const seats: PanelSeatConfig[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < input.length; i++) {
    const seat = parseSinglePanelSeat(input[i], `${path}[${i}]`, seenIds, errors);
    if (seat !== undefined) {
      seats.push(seat);
    }
  }
  return seats;
}

function assembleRolesConfig(
  Coordinator: RoleTierPair | undefined,
  Researcher: RoleTierPair | undefined,
  Implementer: RoleTierPair | undefined,
  Reviewer: readonly PanelSeatConfig[] | undefined,
  Verifier: readonly PanelSeatConfig[] | undefined,
): RolesConfig | undefined {
  if (
    Coordinator === undefined ||
    Researcher === undefined ||
    Implementer === undefined ||
    Reviewer === undefined ||
    Verifier === undefined
  ) {
    return undefined;
  }
  return { Coordinator, Researcher, Implementer, Reviewer, Verifier };
}

function parseRolesConfig(
  input: unknown,
  errors: ValidationIssue[],
): RolesConfig | undefined {
  if (!isPlainRecord(input)) {
    errors.push({
      path: "roles",
      message: "must be an object containing all 5 Roles",
    });
    return undefined;
  }
  const startErrors = errors.length;
  const Coordinator = parseRoleTierPair(
    input.Coordinator,
    "roles.Coordinator",
    errors,
  );
  const Researcher = parseRoleTierPair(
    input.Researcher,
    "roles.Researcher",
    errors,
  );
  const Implementer = parseRoleTierPair(
    input.Implementer,
    "roles.Implementer",
    errors,
  );
  const Reviewer = parsePanelSeats(input.Reviewer, "roles.Reviewer", errors);
  const Verifier = parsePanelSeats(input.Verifier, "roles.Verifier", errors);
  const roles = assembleRolesConfig(
    Coordinator,
    Researcher,
    Implementer,
    Reviewer,
    Verifier,
  );
  return errors.length === startErrors ? roles : undefined;
}

function parseEnforcementEntries(
  input: unknown,
  path: string,
  errors: ValidationIssue[],
  allowedKeys?: ReadonlySet<string>,
): Record<string, RedLineEnforcement> | undefined {
  if (!isPlainRecord(input)) {
    errors.push({ path, message: "must be an enforcement map" });
    return undefined;
  }
  const out: Record<string, RedLineEnforcement> = {};
  for (const [rawKey, rawValue] of Object.entries(input)) {
    const key = rawKey.trim();
    if (key === "" || (allowedKeys !== undefined && !allowedKeys.has(key))) {
      errors.push({
        path: `${path}.${rawKey}`,
        message: "unknown or empty rule key",
      });
      continue;
    }
    if (!isEnforcement(rawValue)) {
      errors.push({
        path: `${path}.${key}`,
        message: 'must be "allow", "require_spec", or "always_human"',
      });
      continue;
    }
    out[key] = rawValue;
  }
  return out;
}

function extractCompleteCategoryRules(
  parsed: Readonly<Record<string, RedLineEnforcement>>,
): Record<RedLineCategory, RedLineEnforcement> | undefined {
  const auth = parsed.auth_permissions_secrets;
  const migration = parsed.destructive_db_migration;
  const deploy = parsed.production_deploy_pipeline;
  const externalApi = parsed.breaking_external_api;
  const paidDep = parsed.new_paid_dependency;
  if (
    auth === undefined ||
    migration === undefined ||
    deploy === undefined ||
    externalApi === undefined ||
    paidDep === undefined
  ) {
    return undefined;
  }
  return {
    auth_permissions_secrets: auth,
    destructive_db_migration: migration,
    production_deploy_pipeline: deploy,
    breaking_external_api: externalApi,
    new_paid_dependency: paidDep,
  };
}

function parseRequiredCategoryRules(
  input: unknown,
  errors: ValidationIssue[],
): Record<RedLineCategory, RedLineEnforcement> | undefined {
  const parsed = parseEnforcementEntries(
    input,
    "redLine.categoryRules",
    errors,
    ALLOWED_RED_LINE_CATEGORIES,
  );
  if (parsed === undefined) {
    return undefined;
  }
  for (const category of RED_LINE_CATEGORIES) {
    if (parsed[category] === undefined) {
      errors.push({
        path: `redLine.categoryRules.${category}`,
        message: "required Red Line category is missing",
      });
    }
  }
  return extractCompleteCategoryRules(parsed);
}

function parseRedLinePolicy(
  input: unknown,
  errors: ValidationIssue[],
): RedLinePolicy | undefined {
  if (!isPlainRecord(input)) {
    errors.push({ path: "redLine", message: "must be a RedLinePolicy object" });
    return undefined;
  }
  const startErrors = errors.length;
  const categoryRules = parseRequiredCategoryRules(input.categoryRules, errors);
  const absoluteProtectedPaths = parseStringList(
    input.absoluteProtectedPaths,
    "redLine.absoluteProtectedPaths",
    errors,
    true,
  );
  const customRules =
    input.customRules === undefined
      ? {}
      : parseEnforcementEntries(input.customRules, "redLine.customRules", errors);
  const blockWorkflowChanges = parseBooleanField(
    input.blockWorkflowChanges,
    "redLine.blockWorkflowChanges",
    errors,
  );
  if (
    errors.length !== startErrors ||
    categoryRules === undefined ||
    absoluteProtectedPaths === undefined ||
    customRules === undefined ||
    blockWorkflowChanges === undefined
  ) {
    return undefined;
  }
  return {
    categoryRules,
    absoluteProtectedPaths,
    customRules,
    blockWorkflowChanges,
  };
}

export function validateRedLinePolicy(
  input: unknown,
): ParseResult<RedLinePolicy> {
  const errors: ValidationIssue[] = [];
  const value = parseRedLinePolicy(input, errors);
  if (errors.length !== 0 || value === undefined) {
    return { ok: false, errors };
  }
  return { ok: true, value };
}

export function parseConfig(input: unknown): ParseResult<LinearModeConfig> {
  const errors: ValidationIssue[] = [];
  if (!isPlainRecord(input)) {
    return {
      ok: false,
      errors: [{ path: "$", message: "config must be an object" }],
    };
  }
  if (input.schemaVersion !== 1) {
    errors.push({ path: "schemaVersion", message: "must be 1" });
  }
  const roles = parseRolesConfig(input.roles, errors);
  const redLine = parseRedLinePolicy(input.redLine, errors);
  const modelAliases = parseStringMap(input.modelAliases, "modelAliases", errors);
  const cliDefaultModels = parseStringMap(
    input.cliDefaultModels,
    "cliDefaultModels",
    errors,
  );
  const execution = parseExecutionConfig(input.execution, errors);

  if (errors.length !== 0 || roles === undefined || redLine === undefined) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      roles,
      redLine,
      modelAliases,
      cliDefaultModels,
      ...(execution !== undefined ? { execution } : {}),
    },
  };
}

function parsePartialRoles(
  input: unknown,
  errors: ValidationIssue[],
): Partial<RolesConfig> | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (!isPlainRecord(input)) {
    errors.push({ path: "roles", message: "must be a partial Roles object" });
    return undefined;
  }
  const out: Partial<Record<SingleRoleName, RoleTierPair>> &
    Partial<Record<PanelRoleName, readonly PanelSeatConfig[]>> = {};
  for (const role of SINGLE_ROLES) {
    if (input[role] !== undefined) {
      const parsed = parseRoleTierPair(input[role], `roles.${role}`, errors);
      if (parsed !== undefined) out[role] = parsed;
    }
  }
  for (const role of PANEL_ROLES) {
    if (input[role] !== undefined) {
      const parsed = parsePanelSeats(input[role], `roles.${role}`, errors);
      if (parsed !== undefined) out[role] = parsed;
    }
  }
  return out;
}

interface MutableRedLineOverride {
  categoryRules?: Partial<Record<RedLineCategory, RedLineEnforcement>>;
  absoluteProtectedPaths?: readonly string[];
  additionalProtectedPaths?: readonly string[];
  customRules?: Readonly<Record<string, RedLineEnforcement>>;
  blockWorkflowChanges?: boolean;
}

function assignOverridePaths(
  input: Record<string, unknown>,
  out: MutableRedLineOverride,
  errors: ValidationIssue[],
): void {
  if (input.absoluteProtectedPaths !== undefined) {
    const paths = parseStringList(
      input.absoluteProtectedPaths,
      "redLine.absoluteProtectedPaths",
      errors,
      true,
    );
    if (paths !== undefined) out.absoluteProtectedPaths = paths;
  }
  if (input.additionalProtectedPaths !== undefined) {
    const paths = parseStringList(
      input.additionalProtectedPaths,
      "redLine.additionalProtectedPaths",
      errors,
      true,
    );
    if (paths !== undefined) out.additionalProtectedPaths = paths;
  }
}

function extractPartialCategoryRules(
  parsed: Readonly<Record<string, RedLineEnforcement>>,
): Partial<Record<RedLineCategory, RedLineEnforcement>> {
  const result: Partial<Record<RedLineCategory, RedLineEnforcement>> = {};
  for (const category of RED_LINE_CATEGORIES) {
    const value = parsed[category];
    if (value !== undefined) {
      result[category] = value;
    }
  }
  return result;
}

function assignOverrideRules(
  input: Record<string, unknown>,
  out: MutableRedLineOverride,
  errors: ValidationIssue[],
): void {
  if (input.categoryRules !== undefined) {
    const parsed = parseEnforcementEntries(
      input.categoryRules,
      "redLine.categoryRules",
      errors,
      ALLOWED_RED_LINE_CATEGORIES,
    );
    if (parsed !== undefined) {
      out.categoryRules = extractPartialCategoryRules(parsed);
    }
  }
  if (input.customRules !== undefined) {
    const parsed = parseEnforcementEntries(
      input.customRules,
      "redLine.customRules",
      errors,
    );
    if (parsed !== undefined) out.customRules = parsed;
  }
}

function parseRedLineOverride(
  input: unknown,
  errors: ValidationIssue[],
): RedLinePolicyOverride | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (!isPlainRecord(input)) {
    errors.push({
      path: "redLine",
      message: "must be a RedLinePolicyOverride object",
    });
    return undefined;
  }
  const out: MutableRedLineOverride = {};
  assignOverrideRules(input, out, errors);
  assignOverridePaths(input, out, errors);
  if (input.blockWorkflowChanges !== undefined) {
    const blockWorkflowChanges = parseBooleanField(
      input.blockWorkflowChanges,
      "redLine.blockWorkflowChanges",
      errors,
    );
    if (blockWorkflowChanges !== undefined) {
      out.blockWorkflowChanges = blockWorkflowChanges;
    }
  }
  return out;
}

export function parseRepoOverride(input: unknown): ParseResult<RepoConfigOverride> {
  const errors: ValidationIssue[] = [];
  if (!isPlainRecord(input)) {
    return {
      ok: false,
      errors: [{ path: "$", message: "repo override must be an object" }],
    };
  }
  const out: {
    roles?: Partial<RolesConfig>;
    redLine?: RedLinePolicyOverride;
    modelAliases?: Readonly<Record<string, string>>;
    cliDefaultModels?: Readonly<Record<string, string>>;
    execution?: ExecutionConfig;
  } = {};
  const roles = parsePartialRoles(input.roles, errors);
  if (roles !== undefined) out.roles = roles;
  const redLine = parseRedLineOverride(input.redLine, errors);
  if (redLine !== undefined) out.redLine = redLine;
  if (input.modelAliases !== undefined) {
    out.modelAliases = parseStringMap(input.modelAliases, "modelAliases", errors);
  }
  if (input.cliDefaultModels !== undefined) {
    out.cliDefaultModels = parseStringMap(
      input.cliDefaultModels,
      "cliDefaultModels",
      errors,
    );
  }
  const execution = parseExecutionConfig(input.execution, errors);
  if (execution !== undefined) out.execution = execution;
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: out };
}
