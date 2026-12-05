import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  type CliProbe,
  detectInstalledClis,
  getCliMetadata,
  inferVendorForCliOrModel,
} from "../adapters/cli-probe.ts";
import {
  HostSyncValidationError,
  serializeCanonicalJson,
  syncHostAdapters,
} from "../adapters/host-sync.ts";
import type {
  AfkArgs,
  DetectedCli,
  ExecutionConfig,
  IdempotentWriteResult,
  LinearModeConfig,
  MergeConfigResult,
  ModelTierConfig,
  PanelRoleName,
  PanelSeatConfig,
  ParentSessionContext,
  ParseResult,
  ReasoningBudget,
  RedLineCategory,
  RedLineEnforcement,
  RedLinePolicy,
  RedLinePolicyOverride,
  RedLineRelaxationViolation,
  RepoConfigOverride,
  ResolvedExecutionConfig,
  RoleName,
  RolesConfig,
  RoleTierPair,
  SetupWarning,
  SingleRoleName,
  SyncHostAdaptersResult,
  ValidationIssue,
} from "../domain/types.ts";

export { serializeCanonicalJson };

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

const ENFORCEMENT_RANK: Readonly<Record<RedLineEnforcement, number>> = {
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

export function resolveExecutionConfig(
  execution?: ExecutionConfig,
): ResolvedExecutionConfig {
  return {
    maxParallelTickets:
      execution?.maxParallelTickets ??
      DEFAULT_EXECUTION_CONFIG.maxParallelTickets,
    serializeVerification:
      execution?.serializeVerification ??
      DEFAULT_EXECUTION_CONFIG.serializeVerification,
  };
}

export function mergeExecutionConfig(
  globalExecution: ExecutionConfig | undefined,
  overrideExecution: ExecutionConfig | undefined,
): ExecutionConfig | undefined {
  if (globalExecution === undefined) {
    return overrideExecution;
  }
  if (overrideExecution === undefined) {
    return globalExecution;
  }
  return {
    ...globalExecution,
    ...overrideExecution,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  if (!isRecord(value)) {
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
  if (!isRecord(input)) {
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
  if (!isRecord(input)) {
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
  if (!isRecord(input)) {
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
  if (!isRecord(rawSeat)) {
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
  if (!isRecord(input)) {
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
  if (!isRecord(input)) {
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
  if (!isRecord(input)) {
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

export function parseConfig(input: unknown): ParseResult<LinearModeConfig> {
  const errors: ValidationIssue[] = [];
  if (!isRecord(input)) {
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
  if (!isRecord(input)) {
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
  if (!isRecord(input)) {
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
  if (!isRecord(input)) {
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

function collectRuleRelaxations(
  prefix: string,
  globalRules: Readonly<Record<string, RedLineEnforcement>>,
  overrideRules:
    | Readonly<Record<string, RedLineEnforcement | undefined>>
    | undefined,
  violations: RedLineRelaxationViolation[],
): void {
  if (overrideRules === undefined) {
    return;
  }
  for (const [ruleKey, attempted] of Object.entries(overrideRules)) {
    const globalValue = globalRules[ruleKey];
    if (
      attempted !== undefined &&
      globalValue !== undefined &&
      ENFORCEMENT_RANK[attempted] < ENFORCEMENT_RANK[globalValue]
    ) {
      violations.push({
        rule: `${prefix}.${ruleKey}`,
        globalValue,
        attemptedValue: attempted,
        message: `Cannot relax ${prefix}.${ruleKey} from "${globalValue}" to "${attempted}" without explicit Startup Gate confirmation.`,
      });
    }
  }
}

function collectPathRelaxations(
  globalPaths: readonly string[],
  overridePaths: readonly string[] | undefined,
  violations: RedLineRelaxationViolation[],
): void {
  if (overridePaths === undefined) {
    return;
  }
  const overrideSet = new Set(overridePaths);
  const removed = globalPaths.filter((p) => !overrideSet.has(p));
  if (removed.length > 0) {
    violations.push({
      rule: "absoluteProtectedPaths",
      globalValue: globalPaths.join(", "),
      attemptedValue: overridePaths.join(", "),
      message: `Cannot remove global protected path(s) [${removed.join(", ")}] without explicit Startup Gate confirmation.`,
    });
  }
}

function collectRedLineViolations(
  globalPolicy: RedLinePolicy,
  override: RedLinePolicyOverride,
): readonly RedLineRelaxationViolation[] {
  const violations: RedLineRelaxationViolation[] = [];
  collectRuleRelaxations(
    "categoryRules",
    globalPolicy.categoryRules,
    override.categoryRules,
    violations,
  );
  collectRuleRelaxations(
    "customRules",
    globalPolicy.customRules,
    override.customRules,
    violations,
  );
  collectPathRelaxations(
    globalPolicy.absoluteProtectedPaths,
    override.absoluteProtectedPaths,
    violations,
  );
  if (globalPolicy.blockWorkflowChanges && override.blockWorkflowChanges === false) {
    violations.push({
      rule: "blockWorkflowChanges",
      globalValue: "true",
      attemptedValue: "false",
      message:
        'Cannot relax blockWorkflowChanges from "true" to "false" without explicit Startup Gate confirmation.',
    });
  }
  return violations;
}

function applyRedLineTightening(
  globalPolicy: RedLinePolicy,
  override: RedLinePolicyOverride,
): RedLinePolicy {
  const basePaths =
    override.absoluteProtectedPaths !== undefined
      ? override.absoluteProtectedPaths
      : globalPolicy.absoluteProtectedPaths;
  const extraPaths =
    override.additionalProtectedPaths !== undefined
      ? override.additionalProtectedPaths
      : [];
  const blockWorkflowChanges =
    override.blockWorkflowChanges !== undefined
      ? override.blockWorkflowChanges
      : globalPolicy.blockWorkflowChanges;

  return {
    categoryRules: {
      ...globalPolicy.categoryRules,
      ...override.categoryRules,
    },
    absoluteProtectedPaths: [...new Set([...basePaths, ...extraPaths])].sort(),
    customRules: {
      ...globalPolicy.customRules,
      ...override.customRules,
    },
    blockWorkflowChanges,
  };
}

function mergeRedLinePolicy(
  globalPolicy: RedLinePolicy,
  override: RedLinePolicyOverride | undefined,
):
  | { readonly ok: true; readonly value: RedLinePolicy }
  | { readonly ok: false; readonly violations: readonly RedLineRelaxationViolation[] } {
  if (override === undefined) {
    return { ok: true, value: globalPolicy };
  }
  const violations = collectRedLineViolations(globalPolicy, override);
  if (violations.length > 0) {
    return { ok: false, violations };
  }
  return { ok: true, value: applyRedLineTightening(globalPolicy, override) };
}

export interface WarningEvaluationContext {
  readonly parentSession?: ParentSessionContext;
  readonly detectedClis?: readonly DetectedCli[];
}

interface EffectiveTier {
  readonly cli: string;
  readonly effectiveModel: string;
  readonly vendor?: string;
  readonly quotaPool?: string;
}

interface RoleEntry {
  readonly role: RoleName;
  readonly seatId?: string;
  readonly pair: RoleTierPair;
}

function normalizeOptional(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim().toLowerCase();
  return trimmed !== "" ? trimmed : undefined;
}

function resolveAlias(
  rawModel: string,
  aliases: Readonly<Record<string, string>>,
): string {
  const lowerAliases = new Map<string, string>();
  for (const [k, v] of Object.entries(aliases)) {
    lowerAliases.set(k.trim().toLowerCase(), v.trim().toLowerCase());
  }
  let current = rawModel.trim().toLowerCase();
  const visited = new Set<string>([current]);
  let next = lowerAliases.get(current);
  while (next !== undefined && !visited.has(next)) {
    visited.add(next);
    current = next;
    next = lowerAliases.get(current);
  }
  return current;
}

function findConfiguredCliDefault(
  cliLower: string,
  cliDefaultModels: Readonly<Record<string, string>>,
): string | undefined {
  for (const [k, v] of Object.entries(cliDefaultModels)) {
    if (k.trim().toLowerCase() === cliLower) {
      return v;
    }
  }
  return undefined;
}

function resolveAutoModel(
  cli: string,
  config: LinearModeConfig,
  detectedClis: readonly DetectedCli[] | undefined,
): string {
  const cliLower = cli.trim().toLowerCase();
  const configured = findConfiguredCliDefault(cliLower, config.cliDefaultModels);
  if (configured !== undefined) {
    return configured;
  }
  const detectedMatch = detectedClis?.find(
    (entry) => entry.cli.trim().toLowerCase() === cliLower,
  );
  if (detectedMatch?.defaultModel !== undefined) {
    return detectedMatch.defaultModel;
  }
  const metadata = getCliMetadata(cliLower);
  return metadata !== undefined ? metadata.defaultModel : `${cliLower}:auto`;
}

function resolveTierModel(
  tier: ModelTierConfig,
  cli: string,
  config: LinearModeConfig,
  context: WarningEvaluationContext | undefined,
): string {
  const parent = context?.parentSession;
  if (tier.model === "inherit-parent" && parent !== undefined) {
    return parent.model;
  }
  if (tier.model === "auto") {
    return resolveAutoModel(cli, config, context?.detectedClis);
  }
  return tier.model;
}

function resolveTierVendor(
  tier: ModelTierConfig,
  cli: string,
  effectiveModel: string,
  inheritedParent: boolean,
  parent: ParentSessionContext | undefined,
): string | undefined {
  const explicit = normalizeOptional(tier.vendor);
  if (explicit !== undefined) {
    return explicit;
  }
  if (inheritedParent) {
    const parentVendor = normalizeOptional(parent?.vendor);
    if (parentVendor !== undefined) {
      return parentVendor;
    }
  }
  return inferVendorForCliOrModel(cli, effectiveModel);
}

function resolveTierQuotaPool(
  tier: ModelTierConfig,
  inheritedParent: boolean,
  parent: ParentSessionContext | undefined,
): string | undefined {
  const explicitPool = normalizeOptional(tier.quotaPool);
  if (explicitPool !== undefined) {
    return explicitPool;
  }
  return inheritedParent ? normalizeOptional(parent?.quotaPool) : undefined;
}

function resolveEffectiveTier(
  tier: ModelTierConfig,
  config: LinearModeConfig,
  context: WarningEvaluationContext | undefined,
): EffectiveTier {
  const parent = context?.parentSession;
  const cli =
    tier.cli === "inherit-parent" && parent !== undefined ? parent.cli : tier.cli;
  const rawModel = resolveTierModel(tier, cli, config, context);
  const effectiveModel = resolveAlias(rawModel, config.modelAliases);
  const inheritedParent =
    tier.cli === "inherit-parent" && tier.model === "inherit-parent";
  const vendor = resolveTierVendor(
    tier,
    cli,
    effectiveModel,
    inheritedParent,
    parent,
  );
  const quotaPool = resolveTierQuotaPool(tier, inheritedParent, parent);

  const out: {
    cli: string;
    effectiveModel: string;
    vendor?: string;
    quotaPool?: string;
  } = { cli, effectiveModel };
  if (vendor !== undefined) out.vendor = vendor;
  if (quotaPool !== undefined) out.quotaPool = quotaPool;
  return out;
}

function collectRoleEntries(roles: RolesConfig): readonly RoleEntry[] {
  const entries: RoleEntry[] = [
    { role: "Coordinator", pair: roles.Coordinator },
    { role: "Researcher", pair: roles.Researcher },
    { role: "Implementer", pair: roles.Implementer },
  ];
  for (const seat of roles.Reviewer) {
    entries.push({ role: "Reviewer", seatId: seat.seatId, pair: seat });
  }
  for (const seat of roles.Verifier) {
    entries.push({ role: "Verifier", seatId: seat.seatId, pair: seat });
  }
  return entries;
}

function groupReviewerSeatsByModel(
  seats: readonly PanelSeatConfig[],
  tier: "primary" | "secondary",
  config: LinearModeConfig,
  context: WarningEvaluationContext | undefined,
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const seat of seats) {
    const resolved = resolveEffectiveTier(seat[tier], config, context);
    const existing = groups.get(resolved.effectiveModel);
    if (existing !== undefined) {
      existing.push(seat.seatId);
    } else {
      groups.set(resolved.effectiveModel, [seat.seatId]);
    }
  }
  return groups;
}

function detectReviewerFakeHeterogeneity(
  config: LinearModeConfig,
  context: WarningEvaluationContext | undefined,
  warnings: SetupWarning[],
): void {
  if (config.roles.Reviewer.length < 2) {
    return;
  }
  for (const tier of ["primary", "secondary"] as const) {
    const groups = groupReviewerSeatsByModel(
      config.roles.Reviewer,
      tier,
      config,
      context,
    );
    for (const [effectiveModel, seatIds] of groups.entries()) {
      if (seatIds.length >= 2) {
        warnings.push({
          code: "reviewer_fake_heterogeneity",
          tier,
          effectiveModel,
          seatIds,
          message: `Reviewer ${tier} seats [${seatIds.join(", ")}] resolve to the same effective model "${effectiveModel}" (fake heterogeneity).`,
        });
      }
    }
  }
}

function formatSharedPoolReason(
  sharedVendor: string | undefined,
  sharedQuotaPool: string | undefined,
): string {
  const parts: string[] = [];
  if (sharedVendor !== undefined) parts.push(`vendor "${sharedVendor}"`);
  if (sharedQuotaPool !== undefined) {
    parts.push(`quota pool "${sharedQuotaPool}"`);
  }
  return parts.join(" and ");
}

function sharedValue(
  a: string | undefined,
  b: string | undefined,
): string | undefined {
  return a !== undefined && a === b ? a : undefined;
}

function checkRolePairSharedPool(
  entry: RoleEntry,
  config: LinearModeConfig,
  context: WarningEvaluationContext | undefined,
): SetupWarning | undefined {
  const primary = resolveEffectiveTier(entry.pair.primary, config, context);
  const secondary = resolveEffectiveTier(entry.pair.secondary, config, context);
  const sharedVendor = sharedValue(primary.vendor, secondary.vendor);
  const sharedQuotaPool = sharedValue(primary.quotaPool, secondary.quotaPool);
  if (sharedVendor === undefined && sharedQuotaPool === undefined) {
    return undefined;
  }
  const target =
    entry.seatId !== undefined ? `${entry.role}[${entry.seatId}]` : entry.role;
  const warning: {
    code: "same_vendor_or_quota_pool";
    role: RoleName;
    seatId?: string;
    sharedVendor?: string;
    sharedQuotaPool?: string;
    message: string;
  } = {
    code: "same_vendor_or_quota_pool",
    role: entry.role,
    message: `${target} Primary and Secondary Model Tiers share ${formatSharedPoolReason(sharedVendor, sharedQuotaPool)}.`,
  };
  if (entry.seatId !== undefined) warning.seatId = entry.seatId;
  if (sharedVendor !== undefined) warning.sharedVendor = sharedVendor;
  if (sharedQuotaPool !== undefined) warning.sharedQuotaPool = sharedQuotaPool;
  return warning;
}

function detectSameVendorOrQuotaPool(
  entries: readonly RoleEntry[],
  config: LinearModeConfig,
  context: WarningEvaluationContext | undefined,
  warnings: SetupWarning[],
): void {
  for (const entry of entries) {
    const warning = checkRolePairSharedPool(entry, config, context);
    if (warning !== undefined) {
      warnings.push(warning);
    }
  }
}

function isMissingConcreteCli(
  cli: string,
  installed: ReadonlySet<string>,
): boolean {
  const cliLower = cli.trim().toLowerCase();
  return (
    cliLower !== "auto" &&
    cliLower !== "inherit-parent" &&
    !installed.has(cliLower)
  );
}

function detectMissingClis(
  entries: readonly RoleEntry[],
  config: LinearModeConfig,
  context: WarningEvaluationContext | undefined,
  warnings: SetupWarning[],
): void {
  if (context?.detectedClis === undefined) {
    return;
  }
  const installed = new Set(
    context.detectedClis.map((entry) => entry.cli.trim().toLowerCase()),
  );
  for (const entry of entries) {
    for (const tier of ["primary", "secondary"] as const) {
      const resolved = resolveEffectiveTier(entry.pair[tier], config, context);
      if (isMissingConcreteCli(resolved.cli, installed)) {
        warnings.push({
          code: "cli_not_installed",
          role: entry.role,
          ...(entry.seatId !== undefined ? { seatId: entry.seatId } : {}),
          tier,
          cli: resolved.cli,
          message: `Configured CLI "${resolved.cli}" for ${entry.role} (${tier}) was not detected locally.`,
        });
      }
    }
  }
}

export function evaluateConfigWarnings(
  config: LinearModeConfig,
  context?: WarningEvaluationContext,
): readonly SetupWarning[] {
  const warnings: SetupWarning[] = [];
  const entries = collectRoleEntries(config.roles);
  detectReviewerFakeHeterogeneity(config, context, warnings);
  detectSameVendorOrQuotaPool(entries, config, context, warnings);
  detectMissingClis(entries, config, context, warnings);
  return warnings;
}

export function mergeConfigs(
  globalConfig: LinearModeConfig,
  repoOverride: RepoConfigOverride,
  context?: WarningEvaluationContext,
): MergeConfigResult {
  const redLineMerged = mergeRedLinePolicy(
    globalConfig.redLine,
    repoOverride.redLine,
  );
  if (!redLineMerged.ok) {
    return {
      ok: false,
      reason: "red_line_relaxation_rejected",
      requiresStartupGateConfirmation: true,
      message:
        "Per-repo override attempted to relax global Red Line rules. Explicit confirmation at the Startup Gate is required before relaxing global Red Line policy.",
      violations: redLineMerged.violations,
    };
  }

  const execution = mergeExecutionConfig(
    globalConfig.execution,
    repoOverride.execution,
  );

  const merged: LinearModeConfig = {
    schemaVersion: 1,
    roles: {
      ...globalConfig.roles,
      ...repoOverride.roles,
    },
    redLine: redLineMerged.value,
    modelAliases: {
      ...globalConfig.modelAliases,
      ...repoOverride.modelAliases,
    },
    cliDefaultModels: {
      ...globalConfig.cliDefaultModels,
      ...repoOverride.cliDefaultModels,
    },
    ...(execution !== undefined ? { execution } : {}),
  };

  const warnings = evaluateConfigWarnings(merged, context);
  return { ok: true, config: merged, warnings };
}

function tierFromDetectedCli(
  cli: DetectedCli,
  reasoningBudget: ReasoningBudget,
): ModelTierConfig {
  const model = cli.defaultModel !== undefined ? cli.defaultModel : "auto";
  const tier: {
    cli: string;
    model: string;
    reasoningBudget: ReasoningBudget;
    afkArgs: "auto";
    vendor?: string;
  } = {
    cli: cli.cli,
    model,
    reasoningBudget,
    afkArgs: "auto",
  };
  if (cli.vendor !== undefined) tier.vendor = cli.vendor;
  return tier;
}

function selectSecondaryCli(
  detectedClis: readonly DetectedCli[],
  primaryCli: DetectedCli,
): DetectedCli {
  const distinctVendor = detectedClis.find(
    (candidate) =>
      candidate.vendor !== undefined && candidate.vendor !== primaryCli.vendor,
  );
  if (distinctVendor !== undefined) {
    return distinctVendor;
  }
  return detectedClis[1] !== undefined ? detectedClis[1] : primaryCli;
}

export function buildDefaultConfigFromClis(
  detectedClis: readonly DetectedCli[],
): LinearModeConfig {
  const primaryCli = detectedClis[0];
  if (primaryCli === undefined) {
    throw new Error(
      "buildDefaultConfigFromClis requires at least one detected Agent CLI.",
    );
  }
  const secondaryCli = selectSecondaryCli(detectedClis, primaryCli);

  const pair = (budget: ReasoningBudget): RoleTierPair => ({
    primary: tierFromDetectedCli(primaryCli, budget),
    secondary: tierFromDetectedCli(secondaryCli, budget),
  });

  const reviewerSeats: PanelSeatConfig[] =
    detectedClis.length >= 2
      ? [
          {
            seatId: "reviewer-1",
            primary: tierFromDetectedCli(primaryCli, "high"),
            secondary: tierFromDetectedCli(secondaryCli, "high"),
          },
          {
            seatId: "reviewer-2",
            primary: tierFromDetectedCli(secondaryCli, "high"),
            secondary: tierFromDetectedCli(primaryCli, "high"),
          },
        ]
      : [
          {
            seatId: "reviewer-1",
            primary: tierFromDetectedCli(primaryCli, "high"),
            secondary: tierFromDetectedCli(primaryCli, "high"),
          },
        ];

  return {
    schemaVersion: 1,
    roles: {
      Coordinator: pair("high"),
      Researcher: pair("medium"),
      Implementer: pair("high"),
      Reviewer: reviewerSeats,
      Verifier: [{ seatId: "verifier-1", ...pair("medium") }],
    },
    redLine: DEFAULT_RED_LINE_POLICY,
    modelAliases: {},
    cliDefaultModels: {},
  };
}

export function saveConfigIdempotent(
  filePath: string,
  data: LinearModeConfig | RepoConfigOverride,
): IdempotentWriteResult {
  const content = serializeCanonicalJson(data);
  if (existsSync(filePath) && readFileSync(filePath, "utf8") === content) {
    return { path: filePath, changed: false, content };
  }
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tempPath, content, "utf8");
  renameSync(tempPath, filePath);
  return { path: filePath, changed: true, content };
}

export function loadConfigFile(filePath: string): ParseResult<LinearModeConfig> {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      errors: [{ path: "$", message: `failed to read/parse JSON: ${message}` }],
    };
  }
  return parseConfig(rawJson);
}

export interface RunSetupOptions {
  readonly cliProbe: CliProbe;
  readonly candidateClis?: readonly string[];
  readonly globalConfigInput?: unknown;
  readonly repoOverrideInput?: unknown;
  readonly parentSession?: ParentSessionContext;
  readonly globalConfigPath?: string;
  readonly repoConfigPath?: string;
  readonly targetHosts?: readonly string[];
  readonly repoRoot?: string;
}

export type RunSetupResult =
  | {
      readonly ok: true;
      readonly detectedClis: readonly DetectedCli[];
      readonly globalConfig: LinearModeConfig;
      readonly effectiveConfig: LinearModeConfig;
      readonly warnings: readonly SetupWarning[];
      readonly writes: {
        readonly global?: IdempotentWriteResult;
        readonly repo?: IdempotentWriteResult;
      };
      readonly hostSync?: SyncHostAdaptersResult;
    }
  | {
      readonly ok: false;
      readonly reason: "no_agent_cli_detected";
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly reason: "validation_failed";
      readonly errors: readonly ValidationIssue[];
    }
  | {
      readonly ok: false;
      readonly reason: "red_line_relaxation_rejected";
      readonly requiresStartupGateConfirmation: true;
      readonly message: string;
      readonly violations: readonly RedLineRelaxationViolation[];
    }
  | {
      readonly ok: false;
      readonly reason: "host_sync_io_error";
      readonly message: string;
      readonly errorCode?: string;
    };

function resolveGlobalConfig(
  input: unknown,
  detectedClis: readonly DetectedCli[],
):
  | { readonly ok: true; readonly value: LinearModeConfig }
  | { readonly ok: false; readonly result: RunSetupResult } {
  if (input !== undefined) {
    const parsed = parseConfig(input);
    if (!parsed.ok) {
      return {
        ok: false,
        result: { ok: false, reason: "validation_failed", errors: parsed.errors },
      };
    }
    return { ok: true, value: parsed.value };
  }
  if (detectedClis.length === 0) {
    return {
      ok: false,
      result: {
        ok: false,
        reason: "no_agent_cli_detected",
        message:
          "No installed Agent CLI detected locally. Install at least one Agent CLI or supply explicit globalConfigInput.",
      },
    };
  }
  return { ok: true, value: buildDefaultConfigFromClis(detectedClis) };
}

function applyRepoOverrideForSetup(
  globalConfig: LinearModeConfig,
  repoOverrideInput: unknown,
  warningContext: WarningEvaluationContext,
):
  | {
      readonly ok: true;
      readonly effectiveConfig: LinearModeConfig;
      readonly parsedOverride?: RepoConfigOverride;
      readonly warnings: readonly SetupWarning[];
    }
  | { readonly ok: false; readonly result: RunSetupResult } {
  if (repoOverrideInput === undefined) {
    return {
      ok: true,
      effectiveConfig: globalConfig,
      warnings: evaluateConfigWarnings(globalConfig, warningContext),
    };
  }
  const overrideResult = parseRepoOverride(repoOverrideInput);
  if (!overrideResult.ok) {
    return {
      ok: false,
      result: {
        ok: false,
        reason: "validation_failed",
        errors: overrideResult.errors,
      },
    };
  }
  const merged = mergeConfigs(globalConfig, overrideResult.value, warningContext);
  if (!merged.ok) {
    return { ok: false, result: merged };
  }
  return {
    ok: true,
    effectiveConfig: merged.config,
    parsedOverride: overrideResult.value,
    warnings: merged.warnings,
  };
}

function persistSetupFiles(
  globalConfig: LinearModeConfig,
  parsedOverride: RepoConfigOverride | undefined,
  options: RunSetupOptions,
): {
  readonly global?: IdempotentWriteResult;
  readonly repo?: IdempotentWriteResult;
} {
  const writes: {
    global?: IdempotentWriteResult;
    repo?: IdempotentWriteResult;
  } = {};
  if (options.globalConfigPath !== undefined) {
    writes.global = saveConfigIdempotent(options.globalConfigPath, globalConfig);
  }
  if (options.repoConfigPath !== undefined && parsedOverride !== undefined) {
    writes.repo = saveConfigIdempotent(options.repoConfigPath, parsedOverride);
  }
  return writes;
}

function extractErrnoCode(error: unknown): string | undefined {
  if (!isRecord(error)) {
    return undefined;
  }
  return typeof error.code === "string" && error.code.trim() !== ""
    ? error.code
    : undefined;
}

function classifyHostSyncFailure(error: unknown): RunSetupResult {
  if (error instanceof HostSyncValidationError) {
    return {
      ok: false,
      reason: "validation_failed",
      errors: [{ path: "targetHosts", message: error.message }],
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  const errorCode = extractErrnoCode(error);
  return {
    ok: false,
    reason: "host_sync_io_error",
    message: `Host adapter sync failed due to I/O error: ${message}`,
    ...(errorCode !== undefined ? { errorCode } : {}),
  };
}

function syncTargetHostsForSetup(
  config: LinearModeConfig,
  options: RunSetupOptions,
):
  | { readonly ok: true; readonly hostSync?: SyncHostAdaptersResult }
  | { readonly ok: false; readonly result: RunSetupResult } {
  if (options.targetHosts === undefined) {
    return { ok: true };
  }
  if (options.repoRoot === undefined || options.repoRoot.trim() === "") {
    return {
      ok: false,
      result: {
        ok: false,
        reason: "validation_failed",
        errors: [
          {
            path: "repoRoot",
            message: "repoRoot must be provided when targetHosts is specified",
          },
        ],
      },
    };
  }
  try {
    return {
      ok: true,
      hostSync: syncHostAdapters({
        repoRoot: options.repoRoot,
        config,
        hosts: options.targetHosts,
      }),
    };
  } catch (error) {
    return { ok: false, result: classifyHostSyncFailure(error) };
  }
}

export async function runSetupLinearMode(
  options: RunSetupOptions,
): Promise<RunSetupResult> {
  const detectedClis = await detectInstalledClis(
    options.cliProbe,
    options.candidateClis,
  );
  const resolvedGlobal = resolveGlobalConfig(
    options.globalConfigInput,
    detectedClis,
  );
  if (!resolvedGlobal.ok) {
    return resolvedGlobal.result;
  }

  const warningContext: WarningEvaluationContext =
    options.parentSession !== undefined
      ? { detectedClis, parentSession: options.parentSession }
      : { detectedClis };

  const applied = applyRepoOverrideForSetup(
    resolvedGlobal.value,
    options.repoOverrideInput,
    warningContext,
  );
  if (!applied.ok) {
    return applied.result;
  }

  const synced = syncTargetHostsForSetup(applied.effectiveConfig, options);
  if (!synced.ok) {
    return synced.result;
  }

  return {
    ok: true,
    detectedClis,
    globalConfig: resolvedGlobal.value,
    effectiveConfig: applied.effectiveConfig,
    warnings: applied.warnings,
    writes: persistSetupFiles(
      resolvedGlobal.value,
      applied.parsedOverride,
      options,
    ),
    ...(synced.hostSync !== undefined ? { hostSync: synced.hostSync } : {}),
  };
}
