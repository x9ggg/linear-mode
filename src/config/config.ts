import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import type {
  AfkArgs,
  CliCommandResult,
  CliProbe,
  DetectedCli,
  ExecutionConfig,
  IdempotentWriteResult,
  KnownAgentCli,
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
  RoleVendorDiversityReport,
  SetupWarning,
} from "../domain/types.ts";
import {
  resolveTierCliArgs,
  type ResolveTierCliArgsOptions,
  type TierCliArgsInput,
} from "./internal/cli-args.ts";
import {
  DEFAULT_EXECUTION_CONFIG,
  DEFAULT_RED_LINE_POLICY,
  ENFORCEMENT_RANK,
  parseConfig,
  parseRepoOverride,
  serializeCanonicalJson,
  validateRedLinePolicy,
} from "./internal/schema.ts";
import {
  appendEffectiveVendorWarningIfNeeded,
  buildSameVendorSetupWarning,
  type EvaluateRoleVendorDiversityOptions,
  evaluateRoleVendorDiversityWithResolver,
  findMatchingRoleFallback,
} from "./internal/vendor-diversity.ts";

export {
  appendEffectiveVendorWarningIfNeeded,
  DEFAULT_EXECUTION_CONFIG,
  DEFAULT_RED_LINE_POLICY,
  findMatchingRoleFallback,
  parseConfig,
  parseRepoOverride,
  resolveTierCliArgs,
  serializeCanonicalJson,
  validateRedLinePolicy,
  type EvaluateRoleVendorDiversityOptions,
  type ResolveTierCliArgsOptions,
  type TierCliArgsInput,
};

export interface CliMetadata {
  readonly displayName: string;
  readonly vendor: string;
  readonly defaultModel: string;
  readonly multiModel?: boolean;
}

const KNOWN_AGENT_CLI_METADATA: Readonly<
  Record<KnownAgentCli, CliMetadata>
> = {
  claude: {
    displayName: "Claude Code",
    vendor: "anthropic",
    defaultModel: "claude-opus-4-6",
  },
  codex: {
    displayName: "Codex CLI",
    vendor: "openai",
    defaultModel: "gpt-5.4",
  },
  gemini: {
    displayName: "Gemini CLI",
    vendor: "google",
    defaultModel: "gemini-2.5-pro",
  },
  agy: {
    displayName: "Antigravity CLI",
    vendor: "google",
    defaultModel: "gemini-2.5-pro",
    multiModel: true,
  },
  grok: {
    displayName: "Grok CLI",
    vendor: "xai",
    defaultModel: "grok-4",
  },
  cursor: {
    displayName: "Cursor",
    vendor: "cursor",
    defaultModel: "auto",
    multiModel: true,
  },
  kimi: {
    displayName: "Kimi CLI",
    vendor: "moonshot",
    defaultModel: "kimi-k2",
  },
  opencode: {
    displayName: "OpenCode",
    vendor: "opencode",
    defaultModel: "auto",
    multiModel: true,
  },
  pi: {
    displayName: "Pi",
    vendor: "pi",
    defaultModel: "auto",
    multiModel: true,
  },
};

const KNOWN_AGENT_CLI_METADATA_MAP: ReadonlyMap<string, CliMetadata> = new Map(
  Object.entries(KNOWN_AGENT_CLI_METADATA),
);

const DEFAULT_CLI_CANDIDATES: readonly KnownAgentCli[] = [
  "claude",
  "codex",
  "gemini",
  "agy",
  "grok",
  "cursor",
  "kimi",
  "opencode",
  "pi",
];

const MODEL_VENDOR_PREFIXES: readonly (readonly [string, string])[] = [
  ["claude", "anthropic"],
  ["gpt", "openai"],
  ["o1", "openai"],
  ["o3", "openai"],
  ["o4", "openai"],
  ["codex", "openai"],
  ["gemini", "google"],
  ["grok", "xai"],
  ["kimi", "moonshot"],
];

function getCliMetadata(cli: string): CliMetadata | undefined {
  return KNOWN_AGENT_CLI_METADATA_MAP.get(cli.trim().toLowerCase());
}

function inferVendorForModel(model: string): string | undefined {
  const normalized = model.trim().toLowerCase();
  for (const [prefix, vendor] of MODEL_VENDOR_PREFIXES) {
    if (normalized.startsWith(prefix)) {
      return vendor;
    }
  }
  return undefined;
}

export function inferVendorForCliOrModel(
  cli: string,
  model: string,
): string | undefined {
  const fromModel = inferVendorForModel(model);
  if (fromModel !== undefined) {
    return fromModel;
  }
  return getCliMetadata(cli)?.vendor;
}

export function formatDetectedCliLabel(entry: DetectedCli): string {
  if (entry.displayName === undefined) {
    return entry.cli;
  }
  return entry.multiModel === true
    ? `${entry.cli} (${entry.displayName}, multi-model)`
    : `${entry.cli} (${entry.displayName})`;
}

function buildDetectedCli(
  cli: string,
  result: CliCommandResult,
): DetectedCli {
  const metadata = getCliMetadata(cli);
  const path = result.path !== undefined ? result.path : cli;
  return {
    cli,
    path,
    ...(result.version !== undefined ? { version: result.version } : {}),
    ...(metadata !== undefined
      ? {
          displayName: metadata.displayName,
          vendor: metadata.vendor,
          defaultModel: metadata.defaultModel,
          ...(metadata.multiModel === true ? { multiModel: true } : {}),
        }
      : {}),
  };
}

export async function detectInstalledClis(
  probe: CliProbe,
  candidates: readonly string[] = DEFAULT_CLI_CANDIDATES,
): Promise<readonly DetectedCli[]> {
  const seen = new Set<string>();
  const detected: DetectedCli[] = [];

  for (const rawCandidate of candidates) {
    const cli = rawCandidate.trim();
    if (cli === "" || seen.has(cli)) {
      continue;
    }
    seen.add(cli);
    const result = await probe.probe(cli);
    if (result.found) {
      detected.push(buildDetectedCli(cli, result));
    }
  }

  return detected;
}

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

function mergeExecutionConfig(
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

export interface RolePairDescriptor {
  readonly role: RoleName;
  readonly seatId?: string;
  readonly pair: RoleTierPair;
}

export function listRolePairs(roles: RolesConfig): readonly RolePairDescriptor[] {
  return [
    { role: "Coordinator", pair: roles.Coordinator },
    { role: "Researcher", pair: roles.Researcher },
    { role: "Implementer", pair: roles.Implementer },
    ...roles.Reviewer.map((seat) => ({
      role: "Reviewer" as const,
      seatId: seat.seatId,
      pair: seat,
    })),
    ...roles.Verifier.map((seat) => ({
      role: "Verifier" as const,
      seatId: seat.seatId,
      pair: seat,
    })),
  ];
}

export interface ResolveModelTierOptions {
  readonly parentSession?: ParentSessionContext | undefined;
  readonly detectedClis?: readonly DetectedCli[] | undefined;
}

export interface ResolvedModelTier extends ModelTierConfig {
  readonly effectiveModel: string;
  readonly cliArgs: readonly string[];
  readonly capabilityKey: string;
}

function normalizeOptional(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim().toLowerCase();
  return trimmed !== "" ? trimmed : undefined;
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
  cliDefaultModels: Readonly<Record<string, string>>,
  detectedClis: readonly DetectedCli[] | undefined,
): string | undefined {
  const cliLower = cli.trim().toLowerCase();
  const configured = findConfiguredCliDefault(cliLower, cliDefaultModels);
  if (configured !== undefined) {
    return configured;
  }
  const detectedMatch = detectedClis?.find(
    (entry) => entry.cli.trim().toLowerCase() === cliLower,
  );
  if (detectedMatch?.defaultModel !== undefined) {
    return detectedMatch.defaultModel;
  }
  return getCliMetadata(cliLower)?.defaultModel;
}

function resolveModelAndEffective(
  tier: ModelTierConfig,
  cli: string,
  config: Pick<LinearModeConfig, "cliDefaultModels" | "modelAliases">,
  options: ResolveModelTierOptions | undefined,
): { readonly model: string; readonly effectiveModel: string } {
  const parent = options?.parentSession;
  if (tier.model === "inherit-parent" && parent !== undefined) {
    return resolveAlias(parent.model, config.modelAliases);
  }
  if (tier.model === "auto") {
    const concrete = resolveAutoModel(
      cli,
      config.cliDefaultModels,
      options?.detectedClis,
    );
    if (concrete !== undefined) {
      return resolveAlias(concrete, config.modelAliases);
    }
    const fallbackEffective = `${cli.trim().toLowerCase()}:auto`;
    const aliased = resolveAlias(fallbackEffective, config.modelAliases);
    if (aliased.effectiveModel !== fallbackEffective) {
      return aliased;
    }
    return { model: "auto", effectiveModel: fallbackEffective };
  }
  return resolveAlias(tier.model, config.modelAliases);
}

function resolveAlias(
  rawModel: string,
  aliases: Readonly<Record<string, string>>,
): { readonly model: string; readonly effectiveModel: string } {
  const lowerAliases = new Map<string, string>();
  for (const [k, v] of Object.entries(aliases)) {
    lowerAliases.set(k.trim().toLowerCase(), v.trim());
  }
  let current = rawModel.trim();
  let currentLower = current.toLowerCase();
  const visited = new Set<string>([currentLower]);
  let next = lowerAliases.get(currentLower);
  while (next !== undefined) {
    const nextLower = next.toLowerCase();
    if (visited.has(nextLower)) {
      break;
    }
    visited.add(nextLower);
    current = next;
    currentLower = nextLower;
    next = lowerAliases.get(currentLower);
  }
  return { model: current, effectiveModel: currentLower };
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

function resolveTierAfkArgs(
  afkArgs: AfkArgs,
  parentSession: ParentSessionContext | undefined,
): AfkArgs {
  if (afkArgs === "inherit-parent" && parentSession?.afkArgs !== undefined) {
    return [...parentSession.afkArgs];
  }
  return afkArgs;
}

function resolveTierReasoningBudget(
  reasoningBudget: ReasoningBudget,
  parentSession: ParentSessionContext | undefined,
): ReasoningBudget {
  if (
    reasoningBudget === "inherit-parent" &&
    parentSession?.reasoningBudget !== undefined
  ) {
    return parentSession.reasoningBudget;
  }
  return reasoningBudget;
}

export function resolveModelTier(
  tier: ModelTierConfig,
  config: Pick<LinearModeConfig, "modelAliases" | "cliDefaultModels">,
  options?: ResolveModelTierOptions,
): ResolvedModelTier {
  const parentSession = options?.parentSession;
  const cli =
    tier.cli === "inherit-parent" && parentSession !== undefined
      ? parentSession.cli
      : tier.cli;
  const { model, effectiveModel } = resolveModelAndEffective(
    tier,
    cli,
    config,
    options,
  );
  const inheritedParent =
    tier.cli === "inherit-parent" && tier.model === "inherit-parent";
  const vendor = resolveTierVendor(
    tier,
    cli,
    effectiveModel,
    inheritedParent,
    parentSession,
  );
  const quotaPool = resolveTierQuotaPool(tier, inheritedParent, parentSession);
  const afkArgs = resolveTierAfkArgs(tier.afkArgs, parentSession);
  const reasoningBudget = resolveTierReasoningBudget(
    tier.reasoningBudget,
    parentSession,
  );
  const cliArgs = resolveTierCliArgs({ cli, afkArgs, reasoningBudget });
  const capabilityKey = `${cli}::${model}::${cliArgs.join("\0")}`;

  return {
    cli,
    model,
    reasoningBudget,
    afkArgs,
    ...(vendor !== undefined ? { vendor } : {}),
    ...(quotaPool !== undefined ? { quotaPool } : {}),
    effectiveModel,
    cliArgs,
    capabilityKey,
  };
}

export interface WarningEvaluationContext {
  readonly parentSession?: ParentSessionContext | undefined;
  readonly detectedClis?: readonly DetectedCli[] | undefined;
}

export function evaluateRoleVendorDiversity(
  config: LinearModeConfig,
  options?: EvaluateRoleVendorDiversityOptions,
): RoleVendorDiversityReport {
  return evaluateRoleVendorDiversityWithResolver(
    config,
    resolveModelTier,
    options,
  );
}

function groupReviewerSeatsByModel(
  seats: readonly PanelSeatConfig[],
  tier: "primary" | "secondary",
  config: LinearModeConfig,
  context: WarningEvaluationContext | undefined,
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const seat of seats) {
    const resolved = resolveModelTier(seat[tier], config, context);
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
  entry: RolePairDescriptor,
  config: LinearModeConfig,
  context: WarningEvaluationContext | undefined,
): SetupWarning | undefined {
  const primary = resolveModelTier(entry.pair.primary, config, context);
  const secondary = resolveModelTier(entry.pair.secondary, config, context);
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
  entries: readonly RolePairDescriptor[],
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

function formatCliReference(cli: string): string {
  const displayName = getCliMetadata(cli)?.displayName;
  return displayName !== undefined ? `"${cli}" (${displayName})` : `"${cli}"`;
}

function detectMissingClis(
  entries: readonly RolePairDescriptor[],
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
      const resolved = resolveModelTier(entry.pair[tier], config, context);
      if (isMissingConcreteCli(resolved.cli, installed)) {
        warnings.push({
          code: "cli_not_installed",
          role: entry.role,
          ...(entry.seatId !== undefined ? { seatId: entry.seatId } : {}),
          tier,
          cli: resolved.cli,
          message: `Configured CLI ${formatCliReference(resolved.cli)} for ${entry.role} (${tier}) was not detected locally.`,
        });
      }
    }
  }
}

function detectImplementerReviewerSameVendor(
  config: LinearModeConfig,
  context: WarningEvaluationContext | undefined,
  warnings: SetupWarning[],
): void {
  const report = evaluateRoleVendorDiversity(config, context);
  const warning = buildSameVendorSetupWarning(
    "primary",
    report.configuredImplementer,
    report.configuredReviewers,
  );
  if (warning !== undefined) {
    warnings.push(warning);
  }
}

export function evaluateConfigWarnings(
  config: LinearModeConfig,
  context?: WarningEvaluationContext,
): readonly SetupWarning[] {
  const warnings: SetupWarning[] = [];
  const entries = listRolePairs(config.roles);
  detectReviewerFakeHeterogeneity(config, context, warnings);
  detectImplementerReviewerSameVendor(config, context, warnings);
  detectSameVendorOrQuotaPool(entries, config, context, warnings);
  detectMissingClis(entries, config, context, warnings);
  return warnings;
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

function composeRedLinePolicy(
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

export function mergeConfigs(
  globalConfig: LinearModeConfig,
  repoOverride: RepoConfigOverride,
  context?: WarningEvaluationContext,
): MergeConfigResult {
  const violations =
    repoOverride.redLine !== undefined
      ? collectRedLineViolations(globalConfig.redLine, repoOverride.redLine)
      : [];
  const redLine =
    repoOverride.redLine !== undefined
      ? composeRedLinePolicy(globalConfig.redLine, repoOverride.redLine)
      : globalConfig.redLine;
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
    redLine,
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
  if (violations.length > 0) {
    return {
      ok: false,
      reason: "red_line_relaxation_rejected",
      requiresStartupGateConfirmation: true,
      message:
        "Per-repo override attempted to relax global Red Line rules. Explicit confirmation at the Startup Gate is required before relaxing global Red Line policy.",
      violations,
      config: merged,
      warnings,
    };
  }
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

let tempFileSequence = 0;

function unlinkIfPresent(filePath: string): void {
  try {
    rmSync(filePath, { force: true });
  } catch {
    // Best-effort temp cleanup; preserve the primary write/rename error.
  }
}

function writeAndFsyncTemp(
  tempPath: string,
  content: string,
  mode: number,
): void {
  const fd = openSync(tempPath, "wx", mode);
  try {
    try {
      writeSync(fd, content, undefined, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    unlinkIfPresent(tempPath);
    throw error;
  }
}

export function writeFileIdempotentAtomic(
  filePath: string,
  content: string,
  mode = 0o644,
): IdempotentWriteResult {
  if (existsSync(filePath) && readFileSync(filePath, "utf8") === content) {
    return { path: filePath, changed: false, content };
  }
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${++tempFileSequence}-${randomUUID()}`;
  writeAndFsyncTemp(tempPath, content, mode);
  try {
    renameSync(tempPath, filePath);
  } catch (error) {
    unlinkIfPresent(tempPath);
    throw error;
  }
  return { path: filePath, changed: true, content };
}

export function saveConfigIdempotent(
  filePath: string,
  data: LinearModeConfig | RepoConfigOverride,
): IdempotentWriteResult {
  return writeFileIdempotentAtomic(
    filePath,
    serializeCanonicalJson(data),
    0o600,
  );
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
