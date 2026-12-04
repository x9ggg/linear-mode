import type {
  AfkArgs,
  DetectedCli,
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
  RolesConfig,
  RoleTierPair,
  SetupWarning,
  SingleRoleName,
  ValidationIssue,
} from "../domain/types.ts";

const SINGLE_ROLES: readonly SingleRoleName[] = [
  "Coordinator",
  "Researcher",
  "Implementer",
];

const PANEL_ROLES: readonly PanelRoleName[] = ["Reviewer", "Verifier"];

const REASONING_BUDGETS = new Set<string>([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "auto",
  "inherit-parent",
]);

const RED_LINE_CATEGORIES: readonly RedLineCategory[] = [
  "auth_permissions_secrets",
  "destructive_db_migration",
  "production_deploy_pipeline",
  "breaking_external_api",
  "new_paid_dependency",
];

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
  if (typeof value !== "string" || value.trim().length === 0) {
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
  if (normalizeUniqueSorted) {
    return [...new Set(items)].sort();
  }
  return items;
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
    if (key.length === 0) {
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
    errors.push({ path, message: "afkArgs array items must be non-empty strings" });
    return undefined;
  }
  errors.push({
    path,
    message: 'must be "auto", "inherit-parent", or string[]',
  });
  return undefined;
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
  const cli = parseNonEmptyString(input.cli, `${path}.cli`, errors);
  const model = parseNonEmptyString(input.model, `${path}.model`, errors);
  const budgetOk =
    typeof input.reasoningBudget === "string" &&
    REASONING_BUDGETS.has(input.reasoningBudget);
  if (!budgetOk) {
    errors.push({
      path: `${path}.reasoningBudget`,
      message: "must be a valid reasoning budget",
    });
  }
  const afkArgs = parseAfkArgs(input.afkArgs, `${path}.afkArgs`, errors);
  const vendor = parseOptionalString(input.vendor, `${path}.vendor`, errors);
  const quotaPool = parseOptionalString(
    input.quotaPool,
    `${path}.quotaPool`,
    errors,
  );
  if (cli === undefined || model === undefined || !budgetOk || afkArgs === undefined) {
    return undefined;
  }
  return {
    cli,
    model,
    reasoningBudget: input.reasoningBudget as ReasoningBudget,
    afkArgs,
    ...(vendor !== undefined ? { vendor } : {}),
    ...(quotaPool !== undefined ? { quotaPool } : {}),
  };
}

function parseRoleTierPair(
  input: unknown,
  path: string,
  errors: ValidationIssue[],
): RoleTierPair | undefined {
  if (!isRecord(input)) {
    errors.push({ path, message: "must be an object with primary and secondary tiers" });
    return undefined;
  }
  const primary = parseModelTier(input.primary, `${path}.primary`, errors);
  const secondary = parseModelTier(input.secondary, `${path}.secondary`, errors);
  if (primary === undefined || secondary === undefined) {
    return undefined;
  }
  return { primary, secondary };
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
    const seatPath = `${path}[${i}]`;
    const rawSeat = input[i];
    if (!isRecord(rawSeat)) {
      errors.push({ path: seatPath, message: "must be a panel seat object" });
      continue;
    }
    const seatId = parseNonEmptyString(rawSeat.seatId, `${seatPath}.seatId`, errors);
    if (seatId !== undefined && seenIds.has(seatId)) {
      errors.push({
        path: `${seatPath}.seatId`,
        message: `duplicate seatId "${seatId}"`,
      });
    }
    const pair = parseRoleTierPair(rawSeat, seatPath, errors);
    if (seatId !== undefined && pair !== undefined && !seenIds.has(seatId)) {
      seenIds.add(seatId);
      seats.push({ seatId, primary: pair.primary, secondary: pair.secondary });
    }
  }
  return seats;
}

function parseRolesConfig(
  input: unknown,
  errors: ValidationIssue[],
): RolesConfig | undefined {
  if (!isRecord(input)) {
    errors.push({ path: "roles", message: "must be an object containing all 5 Roles" });
    return undefined;
  }
  const Coordinator = parseRoleTierPair(input.Coordinator, "roles.Coordinator", errors);
  const Researcher = parseRoleTierPair(input.Researcher, "roles.Researcher", errors);
  const Implementer = parseRoleTierPair(input.Implementer, "roles.Implementer", errors);
  const Reviewer = parsePanelSeats(input.Reviewer, "roles.Reviewer", errors);
  const Verifier = parsePanelSeats(input.Verifier, "roles.Verifier", errors);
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
    if (key.length === 0 || (allowedKeys !== undefined && !allowedKeys.has(key))) {
      errors.push({ path: `${path}.${rawKey}`, message: "unknown or empty rule key" });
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

function parseRedLinePolicy(
  input: unknown,
  errors: ValidationIssue[],
): RedLinePolicy | undefined {
  if (!isRecord(input)) {
    errors.push({ path: "redLine", message: "must be a RedLinePolicy object" });
    return undefined;
  }
  const allowedCategories = new Set<string>(RED_LINE_CATEGORIES);
  const parsedCategories = parseEnforcementEntries(
    input.categoryRules,
    "redLine.categoryRules",
    errors,
    allowedCategories,
  );
  for (const cat of RED_LINE_CATEGORIES) {
    if (parsedCategories !== undefined && parsedCategories[cat] === undefined) {
      errors.push({
        path: `redLine.categoryRules.${cat}`,
        message: "required Red Line category is missing",
      });
    }
  }
  const absoluteProtectedPaths = parseStringList(
    input.absoluteProtectedPaths,
    "redLine.absoluteProtectedPaths",
    errors,
    true,
  );
  const customRules =
    input.customRules === undefined
      ? {}
      : (parseEnforcementEntries(input.customRules, "redLine.customRules", errors) ?? {});
  if (typeof input.blockWorkflowChanges !== "boolean") {
    errors.push({
      path: "redLine.blockWorkflowChanges",
      message: "must be a boolean",
    });
  }
  if (
    parsedCategories === undefined ||
    absoluteProtectedPaths === undefined ||
    typeof input.blockWorkflowChanges !== "boolean"
  ) {
    return undefined;
  }
  return {
    categoryRules: parsedCategories as Record<RedLineCategory, RedLineEnforcement>,
    absoluteProtectedPaths,
    customRules,
    blockWorkflowChanges: input.blockWorkflowChanges,
  };
}

export function parseConfig(input: unknown): ParseResult<LinearModeConfig> {
  const errors: ValidationIssue[] = [];
  if (!isRecord(input)) {
    return { ok: false, errors: [{ path: "$", message: "config must be an object" }] };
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

  if (errors.length > 0 || roles === undefined || redLine === undefined) {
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
      if (parsed !== undefined) {
        out[role] = parsed;
      }
    }
  }
  for (const role of PANEL_ROLES) {
    if (input[role] !== undefined) {
      const parsed = parsePanelSeats(input[role], `roles.${role}`, errors);
      if (parsed !== undefined) {
        out[role] = parsed;
      }
    }
  }
  return out;
}

function parseRedLineOverride(
  input: unknown,
  errors: ValidationIssue[],
): RedLinePolicyOverride | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (!isRecord(input)) {
    errors.push({ path: "redLine", message: "must be a RedLinePolicyOverride object" });
    return undefined;
  }
  const allowedCategories = new Set<string>(RED_LINE_CATEGORIES);
  const categoryRules =
    input.categoryRules !== undefined
      ? parseEnforcementEntries(
          input.categoryRules,
          "redLine.categoryRules",
          errors,
          allowedCategories,
        )
      : undefined;
  const absoluteProtectedPaths =
    input.absoluteProtectedPaths !== undefined
      ? parseStringList(
          input.absoluteProtectedPaths,
          "redLine.absoluteProtectedPaths",
          errors,
          true,
        )
      : undefined;
  const additionalProtectedPaths =
    input.additionalProtectedPaths !== undefined
      ? parseStringList(
          input.additionalProtectedPaths,
          "redLine.additionalProtectedPaths",
          errors,
          true,
        )
      : undefined;
  const customRules =
    input.customRules !== undefined
      ? parseEnforcementEntries(input.customRules, "redLine.customRules", errors)
      : undefined;
  if (
    input.blockWorkflowChanges !== undefined &&
    typeof input.blockWorkflowChanges !== "boolean"
  ) {
    errors.push({ path: "redLine.blockWorkflowChanges", message: "must be a boolean" });
  }
  return {
    ...(categoryRules !== undefined
      ? { categoryRules: categoryRules as Partial<Record<RedLineCategory, RedLineEnforcement>> }
      : {}),
    ...(absoluteProtectedPaths !== undefined ? { absoluteProtectedPaths } : {}),
    ...(additionalProtectedPaths !== undefined ? { additionalProtectedPaths } : {}),
    ...(customRules !== undefined ? { customRules } : {}),
    ...(typeof input.blockWorkflowChanges === "boolean"
      ? { blockWorkflowChanges: input.blockWorkflowChanges }
      : {}),
  };
}

export function parseRepoOverride(input: unknown): ParseResult<RepoConfigOverride> {
  const errors: ValidationIssue[] = [];
  if (!isRecord(input)) {
    return {
      ok: false,
      errors: [{ path: "$", message: "repo override must be an object" }],
    };
  }
  const roles = parsePartialRoles(input.roles, errors);
  const redLine = parseRedLineOverride(input.redLine, errors);
  const modelAliases =
    input.modelAliases !== undefined
      ? parseStringMap(input.modelAliases, "modelAliases", errors)
      : undefined;
  const cliDefaultModels =
    input.cliDefaultModels !== undefined
      ? parseStringMap(input.cliDefaultModels, "cliDefaultModels", errors)
      : undefined;

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      ...(roles !== undefined ? { roles } : {}),
      ...(redLine !== undefined ? { redLine } : {}),
      ...(modelAliases !== undefined ? { modelAliases } : {}),
      ...(cliDefaultModels !== undefined ? { cliDefaultModels } : {}),
    },
  };
}

function collectRuleRelaxations(
  prefix: string,
  globalRules: Readonly<Record<string, RedLineEnforcement>>,
  overrideRules: Readonly<Record<string, RedLineEnforcement | undefined>> | undefined,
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

function mergeRedLinePolicy(
  globalPolicy: RedLinePolicy,
  override: RedLinePolicyOverride | undefined,
):
  | { readonly ok: true; readonly value: RedLinePolicy }
  | { readonly ok: false; readonly violations: readonly RedLineRelaxationViolation[] } {
  if (override === undefined) {
    return { ok: true, value: globalPolicy };
  }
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
  if (violations.length > 0) {
    return { ok: false, violations };
  }

  const basePaths = override.absoluteProtectedPaths ?? globalPolicy.absoluteProtectedPaths;
  const combinedPaths = [
    ...new Set([...basePaths, ...(override.additionalProtectedPaths ?? [])]),
  ].sort();

  return {
    ok: true,
    value: {
      categoryRules: {
        ...globalPolicy.categoryRules,
        ...(override.categoryRules ?? {}),
      },
      absoluteProtectedPaths: combinedPaths,
      customRules: {
        ...globalPolicy.customRules,
        ...(override.customRules ?? {}),
      },
      blockWorkflowChanges:
        override.blockWorkflowChanges ?? globalPolicy.blockWorkflowChanges,
    },
  };
}

export interface WarningEvaluationContext {
  readonly parentSession?: ParentSessionContext;
  readonly detectedClis?: readonly DetectedCli[];
}

export function mergeConfigs(
  globalConfig: LinearModeConfig,
  repoOverride: RepoConfigOverride,
  _context?: WarningEvaluationContext,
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

  const merged: LinearModeConfig = {
    schemaVersion: 1,
    roles: {
      Coordinator: repoOverride.roles?.Coordinator ?? globalConfig.roles.Coordinator,
      Researcher: repoOverride.roles?.Researcher ?? globalConfig.roles.Researcher,
      Implementer: repoOverride.roles?.Implementer ?? globalConfig.roles.Implementer,
      Reviewer: repoOverride.roles?.Reviewer ?? globalConfig.roles.Reviewer,
      Verifier: repoOverride.roles?.Verifier ?? globalConfig.roles.Verifier,
    },
    redLine: redLineMerged.value,
    modelAliases: {
      ...globalConfig.modelAliases,
      ...(repoOverride.modelAliases ?? {}),
    },
    cliDefaultModels: {
      ...globalConfig.cliDefaultModels,
      ...(repoOverride.cliDefaultModels ?? {}),
    },
  };

  const warnings: readonly SetupWarning[] = [];
  return { ok: true, config: merged, warnings };
}
