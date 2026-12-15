import type {
  ActiveRoleFallbackState,
  DetectedCli,
  LinearModeConfig,
  ModelTierConfig,
  ParentSessionContext,
  ReasoningBudget,
  ReviewerVendorSeatSummary,
  RoleTierPair,
  RoleVendorDiversityReport,
  RoleVendorSeatResolution,
  RoleVendorSeatSummary,
  SetupWarning,
} from "../../domain/types.ts";
import { redactSensitiveText } from "../../ledger/redaction.ts";

const UNKNOWN_VENDOR_PREFIX = "unknown:";

interface VendorResolutionContext {
  readonly parentSession?: ParentSessionContext | undefined;
  readonly detectedClis?: readonly DetectedCli[] | undefined;
}

export interface EvaluateRoleVendorDiversityOptions
  extends VendorResolutionContext {
  readonly transportCrossVendorCapable?: boolean | undefined;
  readonly activeFallbacks?: readonly ActiveRoleFallbackState[] | undefined;
}

interface ResolvedVendorTierInput {
  readonly cli: string;
  readonly model: string;
  readonly effectiveModel: string;
  readonly vendor?: string;
  readonly reasoningBudget: ReasoningBudget;
}

type ResolveVendorTierFn = (
  tier: ModelTierConfig,
  config: Pick<LinearModeConfig, "modelAliases" | "cliDefaultModels">,
  options?: VendorResolutionContext,
) => ResolvedVendorTierInput;

function resolveVendorIdentity(resolved: ResolvedVendorTierInput): {
  readonly vendor: string;
  readonly vendorResolved: boolean;
} {
  const explicit = resolved.vendor?.trim().toLowerCase() ?? "";
  if (explicit !== "") {
    return { vendor: explicit, vendorResolved: true };
  }
  return {
    vendor: `${UNKNOWN_VENDOR_PREFIX}${resolved.cli.trim().toLowerCase()}`,
    vendorResolved: false,
  };
}

export function findMatchingRoleFallback(
  fallbacks: readonly ActiveRoleFallbackState[] | undefined,
  role: "Implementer" | "Reviewer",
  seatId?: string,
): ActiveRoleFallbackState | undefined {
  if (fallbacks === undefined || fallbacks.length === 0) {
    return undefined;
  }
  if (role === "Implementer") {
    return fallbacks.find((entry) => entry.role === "Implementer");
  }
  const exact = fallbacks.find(
    (entry) => entry.role === "Reviewer" && entry.seatId === seatId,
  );
  if (exact !== undefined) {
    return exact;
  }
  return fallbacks.find(
    (entry) => entry.role === "Reviewer" && entry.seatId === undefined,
  );
}

function resolveSeatVendor(params: {
  readonly role: "Implementer" | "Reviewer";
  readonly seatId?: string;
  readonly pair: RoleTierPair;
  readonly tier: "primary" | "secondary";
  readonly fallbackReason?: string;
  readonly config: LinearModeConfig;
  readonly resolveTier: ResolveVendorTierFn;
  readonly context: VendorResolutionContext | undefined;
}): RoleVendorSeatResolution {
  const resolved = params.resolveTier(
    params.pair[params.tier],
    params.config,
    params.context,
  );
  const identity = resolveVendorIdentity(resolved);
  const sanitizedFallbackReason =
    params.fallbackReason !== undefined
      ? redactSensitiveText(params.fallbackReason)
      : undefined;
  return {
    role: params.role,
    ...(params.seatId !== undefined ? { seatId: params.seatId } : {}),
    activeTier: params.tier,
    fallbackActive: params.tier === "secondary",
    ...(sanitizedFallbackReason !== undefined
      ? { fallbackReason: sanitizedFallbackReason }
      : {}),
    cli: resolved.cli,
    model: resolved.model,
    effectiveModel: resolved.effectiveModel,
    vendor: identity.vendor,
    vendorResolved: identity.vendorResolved,
    reasoningBudget: resolved.reasoningBudget,
  };
}

function hasCrossVendorSeat(
  implementer: RoleVendorSeatResolution,
  reviewers: readonly RoleVendorSeatResolution[],
): boolean {
  if (!implementer.vendorResolved) {
    return false;
  }
  return reviewers.some(
    (seat) => seat.vendorResolved && seat.vendor !== implementer.vendor,
  );
}

function hasUnresolvedVendor(
  implementer: RoleVendorSeatResolution,
  reviewers: readonly RoleVendorSeatResolution[],
): boolean {
  return (
    !implementer.vendorResolved ||
    reviewers.some((seat) => !seat.vendorResolved)
  );
}

function differsOnlyByEffort(
  implementer: RoleVendorSeatResolution,
  reviewers: readonly RoleVendorSeatResolution[],
): boolean {
  if (
    reviewers.length === 0 ||
    hasUnresolvedVendor(implementer, reviewers) ||
    hasCrossVendorSeat(implementer, reviewers)
  ) {
    return false;
  }
  const implCli = implementer.cli.trim().toLowerCase();
  const allSameModel = reviewers.every(
    (seat) =>
      seat.vendor === implementer.vendor &&
      seat.cli.trim().toLowerCase() === implCli &&
      seat.effectiveModel === implementer.effectiveModel,
  );
  return (
    allSameModel &&
    reviewers.some((seat) => seat.reasoningBudget !== implementer.reasoningBudget)
  );
}

function formatTransportCapabilityLabel(
  capable: boolean | "unknown",
): string {
  if (capable === "unknown") {
    return "unknown (no capability matrix provided)";
  }
  return capable
    ? "supported (transport can spawn cross-vendor seats)"
    : "MISSING (host transport cannot spawn cross-vendor seats)";
}

function formatFallbackSummaryLines(
  fallbacks: readonly ActiveRoleFallbackState[],
): readonly string[] {
  if (fallbacks.length === 0) {
    return ["- Active Fallback Routing: none (all evaluated roles on primary)"];
  }
  const lines = ["- Active Fallback Routing:"];
  for (const fb of fallbacks) {
    const label = fb.seatId !== undefined ? `${fb.role}[${fb.seatId}]` : fb.role;
    const suffix = fb.reason !== undefined ? ` (reason: ${fb.reason})` : "";
    lines.push(`  - ${label} -> \`${fb.activeTier}\`${suffix}`);
  }
  return lines;
}

function formatVendorSeatDetails(
  effective: RoleVendorSeatResolution,
  configured: RoleVendorSeatResolution | undefined,
): string {
  const base = `\`${effective.cli}\` / \`${effective.model}\` (vendor=\`${effective.vendor}\`, reasoning=\`${effective.reasoningBudget}\`, tier=\`${effective.activeTier}\`)`;
  if (!effective.fallbackActive || configured === undefined) {
    return base;
  }
  return `${base}; configured primary: \`${configured.cli}\` / \`${configured.model}\` (vendor=\`${configured.vendor}\`)`;
}

function formatDiversityOutcomeLabel(params: {
  readonly scope: "configured" | "effective";
  readonly crossVendor: boolean;
  readonly distinctVendors: readonly string[];
  readonly implementer: RoleVendorSeatResolution;
  readonly reviewers: readonly RoleVendorSeatResolution[];
}): string {
  if (params.crossVendor) {
    const kind = params.scope === "configured" ? "distinct" : "effective";
    return `yes (${kind} reviewer vendor(s): ${params.distinctVendors.join(", ")})`;
  }
  if (hasUnresolvedVendor(params.implementer, params.reviewers)) {
    return `NO (unresolved vendor prevented verifying cross-vendor diversity; implementer="${params.implementer.vendor}")`;
  }
  const subject =
    params.scope === "configured"
      ? "all configured Reviewer seat(s) share Implementer vendor"
      : "effective Implementer and Reviewer seat(s) share vendor";
  return `NO (${subject} "${params.implementer.vendor}")`;
}

function formatVendorDiversityMarkdown(
  report: Omit<RoleVendorDiversityReport, "summaryMarkdown">,
): string {
  const configuredLabel = formatDiversityOutcomeLabel({
    scope: "configured",
    crossVendor: report.configuredCrossVendorDiversity,
    distinctVendors: report.distinctConfiguredReviewerVendors,
    implementer: report.configuredImplementer,
    reviewers: report.configuredReviewers,
  });
  const effectiveLabel = formatDiversityOutcomeLabel({
    scope: "effective",
    crossVendor: report.effectiveCrossVendorDiversity,
    distinctVendors: report.distinctEffectiveReviewerVendors,
    implementer: report.implementer,
    reviewers: report.reviewers,
  });
  const configuredBySeat = new Map(
    report.configuredReviewers.map((seat) => [seat.seatId, seat]),
  );
  const reviewerLines = report.reviewers.map(
    (rev) =>
      `  - \`${rev.seatId ?? "reviewer"}\`: ${formatVendorSeatDetails(rev, configuredBySeat.get(rev.seatId))}`,
  );
  const effortLines = report.differsOnlyByReasoningEffort
    ? [
        "- Reasoning Effort Note: Implementer and Reviewer differ only by reasoning effort tier on the same vendor; differing reasoning effort is treated as same-vendor, not cross-vendor heterogeneity.",
      ]
    : [];
  return [
    "## Role Vendor Diversity Diagnostic (Warning-Only)",
    "",
    `- Transport Cross-Vendor Capability: ${formatTransportCapabilityLabel(report.transportCrossVendorCapable)}`,
    `- Configured Cross-Vendor Diversity (Primary): ${configuredLabel}`,
    `- Effective Cross-Vendor Diversity (Post-Fallback): ${effectiveLabel}`,
    `- Implementer: ${formatVendorSeatDetails(report.implementer, report.configuredImplementer)}`,
    "- Reviewer Seats:",
    ...reviewerLines,
    ...formatFallbackSummaryLines(report.activeFallbacks),
    ...effortLines,
    "- Policy: Warning-only diagnostic; does not block single-vendor runs or override user model selection.",
  ].join("\n");
}

function toSeatSummary(seat: RoleVendorSeatResolution): RoleVendorSeatSummary {
  return {
    vendor: seat.vendor,
    cli: seat.cli,
    model: seat.model,
    reasoningBudget: seat.reasoningBudget,
  };
}

function toReviewerSeatSummary(
  seat: RoleVendorSeatResolution,
): ReviewerVendorSeatSummary {
  return {
    seatId: seat.seatId ?? "reviewer",
    ...toSeatSummary(seat),
  };
}

function formatFallbackReasonSuffix(
  implementer: RoleVendorSeatResolution,
  reviewers: readonly RoleVendorSeatResolution[],
): string {
  const activeSeats = [implementer, ...reviewers].filter(
    (seat) => seat.fallbackActive,
  );
  if (activeSeats.length === 0) {
    return "";
  }
  const details = activeSeats.map((seat) => {
    const label =
      seat.seatId !== undefined ? `${seat.role}[${seat.seatId}]` : seat.role;
    const reason = seat.fallbackReason ?? "fallback_active";
    return `${label}=${reason}`;
  });
  return ` Active fallback(s): ${details.join(", ")}.`;
}

function formatTransportContextClause(capable: boolean | "unknown"): string {
  if (capable === true) {
    return "despite transport cross-vendor capability";
  }
  if (capable === false) {
    return "and host transport lacks cross-vendor capability";
  }
  return "with transport cross-vendor capability unknown";
}

function formatPolicyDetail(params: {
  readonly tier: "primary" | "effective";
  readonly configuredCrossVendorDiversity?: boolean;
  readonly transportCrossVendorCapable?: boolean | "unknown";
}): string {
  if (params.tier !== "effective") {
    return "warning-only; transport cross-vendor capability alone does not provide configured cross-vendor review diversity";
  }
  const action =
    params.configuredCrossVendorDiversity === true
      ? "active fallback routing collapsed effective cross-vendor review diversity"
      : "configured primary was already same-vendor and active fallback routing retained same-vendor effective review";
  const transportClause = formatTransportContextClause(
    params.transportCrossVendorCapable ?? "unknown",
  );
  return `warning-only; ${action} (${transportClause})`;
}

function formatSameVendorReasonClause(params: {
  readonly tier: "primary" | "effective";
  readonly implementer: RoleVendorSeatResolution;
  readonly reviewers: readonly RoleVendorSeatResolution[];
  readonly configuredCrossVendorDiversity?: boolean;
  readonly transportCrossVendorCapable?: boolean | "unknown";
}): string {
  const unresolved = hasUnresolvedVendor(params.implementer, params.reviewers);
  const baseClause = unresolved
    ? `have unresolved vendor(s) (implementer="${params.implementer.vendor}") and do not establish cross-vendor review diversity`
    : `share vendor "${params.implementer.vendor}"`;
  return `${baseClause} (${formatPolicyDetail(params)}).`;
}

export function buildSameVendorSetupWarning(
  tier: "primary" | "effective",
  implementer: RoleVendorSeatResolution,
  reviewers: readonly RoleVendorSeatResolution[],
  context?: {
    readonly configuredCrossVendorDiversity?: boolean;
    readonly transportCrossVendorCapable?: boolean | "unknown";
  },
):
  | Extract<SetupWarning, { readonly code: "implementer_reviewer_same_vendor" }>
  | undefined {
  if (reviewers.length === 0 || hasCrossVendorSeat(implementer, reviewers)) {
    return undefined;
  }
  const effortOnly = differsOnlyByEffort(implementer, reviewers);
  const seatsLabel = reviewers
    .map(
      (seat) =>
        `${seat.seatId ?? "reviewer"}=${seat.cli}/${seat.model}(vendor=${seat.vendor},reasoning=${seat.reasoningBudget},tier=${seat.activeTier})`,
    )
    .join(", ");
  const effortSuffix = effortOnly
    ? " Differing reasoning effort tiers on the same vendor are treated as same-vendor rather than cross-vendor heterogeneity."
    : "";
  const fallbackSuffix =
    tier === "effective"
      ? formatFallbackReasonSuffix(implementer, reviewers)
      : "";
  const scopeLabel =
    tier === "effective" ? "Post-fallback effective" : "Configured primary";
  return {
    code: "implementer_reviewer_same_vendor",
    tier,
    implementer: toSeatSummary(implementer),
    reviewerSeats: reviewers.map(toReviewerSeatSummary),
    differsOnlyByReasoningEffort: effortOnly,
    message: `${scopeLabel} Implementer (${implementer.cli}/${implementer.model}, vendor=${implementer.vendor}, reasoning=${implementer.reasoningBudget}) and all Reviewer seat(s) [${seatsLabel}] ${formatSameVendorReasonClause({ tier, implementer, reviewers, ...context })}${fallbackSuffix}${effortSuffix}`,
  };
}

export function appendEffectiveVendorWarningIfNeeded(
  warnings: readonly SetupWarning[],
  vendorDiversity: RoleVendorDiversityReport,
): readonly SetupWarning[] {
  if (
    vendorDiversity.effectiveCrossVendorDiversity ||
    vendorDiversity.activeFallbacks.length === 0
  ) {
    return warnings;
  }
  const effectiveWarning = buildSameVendorSetupWarning(
    "effective",
    vendorDiversity.implementer,
    vendorDiversity.reviewers,
    {
      configuredCrossVendorDiversity:
        vendorDiversity.configuredCrossVendorDiversity,
      transportCrossVendorCapable: vendorDiversity.transportCrossVendorCapable,
    },
  );
  if (effectiveWarning === undefined) {
    return warnings;
  }
  return [...warnings, effectiveWarning];
}

function resolveEffectiveRoleSeat(params: {
  readonly configured: RoleVendorSeatResolution;
  readonly pair: RoleTierPair;
  readonly config: LinearModeConfig;
  readonly resolveTier: ResolveVendorTierFn;
  readonly options: EvaluateRoleVendorDiversityOptions | undefined;
}): RoleVendorSeatResolution {
  const fallback = findMatchingRoleFallback(
    params.options?.activeFallbacks,
    params.configured.role,
    params.configured.seatId,
  );
  if (fallback?.activeTier !== "secondary") {
    return params.configured;
  }
  return resolveSeatVendor({
    role: params.configured.role,
    ...(params.configured.seatId !== undefined
      ? { seatId: params.configured.seatId }
      : {}),
    pair: params.pair,
    tier: "secondary",
    ...(fallback.reason !== undefined ? { fallbackReason: fallback.reason } : {}),
    config: params.config,
    resolveTier: params.resolveTier,
    context: params.options,
  });
}

function toActiveFallbackState(
  seat: RoleVendorSeatResolution,
): ActiveRoleFallbackState {
  return {
    role: seat.role,
    ...(seat.seatId !== undefined ? { seatId: seat.seatId } : {}),
    activeTier: "secondary",
    ...(seat.fallbackReason !== undefined ? { reason: seat.fallbackReason } : {}),
  };
}

function sortedUniqueVendors(
  seats: readonly RoleVendorSeatResolution[],
): readonly string[] {
  return [...new Set(seats.map((seat) => seat.vendor))].sort();
}

export function evaluateRoleVendorDiversityWithResolver(
  config: LinearModeConfig,
  resolveTier: ResolveVendorTierFn,
  options?: EvaluateRoleVendorDiversityOptions,
): RoleVendorDiversityReport {
  const configuredImpl = resolveSeatVendor({
    role: "Implementer",
    pair: config.roles.Implementer,
    tier: "primary",
    config,
    resolveTier,
    context: options,
  });
  const reviewerPairs = config.roles.Reviewer.map((seat) => ({
    seat,
    configured: resolveSeatVendor({
      role: "Reviewer",
      seatId: seat.seatId,
      pair: seat,
      tier: "primary",
      config,
      resolveTier,
      context: options,
    }),
  }));
  const configuredReviewers = reviewerPairs.map((item) => item.configured);
  const effectiveImpl = resolveEffectiveRoleSeat({
    configured: configuredImpl,
    pair: config.roles.Implementer,
    config,
    resolveTier,
    options,
  });
  const effectiveReviewers = reviewerPairs.map((item) =>
    resolveEffectiveRoleSeat({
      configured: item.configured,
      pair: item.seat,
      config,
      resolveTier,
      options,
    }),
  );
  const activeFallbacks = [effectiveImpl, ...effectiveReviewers]
    .filter((seat) => seat.fallbackActive)
    .map(toActiveFallbackState);

  const base: Omit<RoleVendorDiversityReport, "summaryMarkdown"> = {
    transportCrossVendorCapable:
      options?.transportCrossVendorCapable ?? "unknown",
    configuredCrossVendorDiversity: hasCrossVendorSeat(
      configuredImpl,
      configuredReviewers,
    ),
    effectiveCrossVendorDiversity: hasCrossVendorSeat(
      effectiveImpl,
      effectiveReviewers,
    ),
    configuredImplementer: configuredImpl,
    configuredReviewers,
    implementer: effectiveImpl,
    reviewers: effectiveReviewers,
    distinctConfiguredReviewerVendors: sortedUniqueVendors(configuredReviewers),
    distinctEffectiveReviewerVendors: sortedUniqueVendors(effectiveReviewers),
    differsOnlyByReasoningEffort: differsOnlyByEffort(
      effectiveImpl,
      effectiveReviewers,
    ),
    activeFallbacks,
    warningOnly: true,
  };
  return {
    ...base,
    summaryMarkdown: formatVendorDiversityMarkdown(base),
  };
}
