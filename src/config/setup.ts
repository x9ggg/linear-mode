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
  syncHostAdapters,
} from "../adapters/host-sync.ts";
import { isPlainRecord } from "../domain/guards.ts";
import type {
  DetectedCli,
  ExecutionConfig,
  IdempotentWriteResult,
  LinearModeConfig,
  MergeConfigResult,
  ModelTierConfig,
  PanelSeatConfig,
  ParentSessionContext,
  ParseResult,
  ReasoningBudget,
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
  SyncHostAdaptersResult,
  ValidationIssue,
} from "../domain/types.ts";
import {
  DEFAULT_EXECUTION_CONFIG,
  DEFAULT_RED_LINE_POLICY,
  ENFORCEMENT_RANK,
  parseConfig,
  parseRepoOverride,
  serializeCanonicalJson,
} from "./schema.ts";

export {
  DEFAULT_EXECUTION_CONFIG,
  DEFAULT_RED_LINE_POLICY,
  parseConfig,
  parseRepoOverride,
  serializeCanonicalJson,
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
  if (!isPlainRecord(error)) {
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
