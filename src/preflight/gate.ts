import { createHash } from "node:crypto";
import {
  appendEffectiveVendorWarningIfNeeded,
  evaluateRoleVendorDiversity,
  findMatchingRoleFallback,
  listRolePairs,
  mergeConfigs,
  resolveExecutionConfig,
  resolveModelTier,
  serializeCanonicalJson,
  type WarningEvaluationContext,
} from "../config/config.ts";
import {
  DispatchValidationError,
  resolveCapabilityMatrixFromContext,
} from "../dispatch/role-dispatch.ts";
import { evaluateAutoMergeLockPolicy } from "../domain/landing-policy.ts";
import {
  type ActiveRoleFallbackState,
  type AfkArgs,
  type CapabilityMatrixDeclaration,
  type DetectedCli,
  EXTERNAL_WRITE_OPERATIONS,
  type ExternalWriteOperation,
  type LinearModeConfig,
  type ModelTierConfig,
  type ParentSessionContext,
  type RedLinePolicy,
  type RedLineRelaxationViolation,
  type RepoConfigOverride,
  type RequestedLandingMode,
  type RoleName,
  type RoleVendorDiversityReport,
  type SetupWarning,
  type TransportCapabilityContext,
} from "../domain/types.ts";
import type {
  CliCapabilityProbeResult,
  CliCapabilityProbeStatus,
  PreflightFinding,
  PreflightReport,
  PreflightStatus,
  VerifiedSkillSnapshot,
} from "./probe.ts";

export type { ExternalWriteOperation };

const ALLOWED_WRITE_OPS = new Set<string>(EXTERNAL_WRITE_OPERATIONS);

const MODE_REQUIRED_WRITES: Readonly<
  Record<StartupExecutionMode, readonly ExternalWriteOperation[]>
> = {
  full_auto: ["create_pr", "merge_pr", "push_branch"],
  candidate_pr_only: ["create_pr", "push_branch"],
};

export type StartupExecutionMode = RequestedLandingMode;

export type IntegrationBranchMode =
  | "per_ticket_pr"
  | "spec_integration_branch";

export interface RunBudgetCaps {
  readonly runWallClockMs: number;
  readonly ticketWallClockMs: number;
  readonly runAbsoluteWallClockMs?: number;
  readonly ticketAbsoluteWallClockMs?: number;
  readonly maxSubagentSpawns: number;
  readonly maxFixRounds: number;
}

export interface StartupGateTransportContext
  extends TransportCapabilityContext {
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface StartupGatePromptRequest {
  readonly repoId: string;
  readonly baseBranch: string;
  readonly specId: string;
  readonly specContent: string;
  readonly globalConfig: LinearModeConfig;
  readonly repoOverride?: RepoConfigOverride;
  readonly preflight: PreflightReport;
  readonly budgets: RunBudgetCaps;
  readonly authorizedWrites?: readonly ExternalWriteOperation[];
  readonly requestedExecutionMode?: StartupExecutionMode;
  readonly integrationBranchMode?: IntegrationBranchMode;
  readonly parentSession?: ParentSessionContext;
  readonly detectedClis?: readonly DetectedCli[];
  readonly capabilityMatrix?: CapabilityMatrixDeclaration;
  readonly transportContext?: StartupGateTransportContext;
  readonly activeFallbacks?: readonly ActiveRoleFallbackState[];
}

export interface FrozenRoleModelTierSnapshot {
  readonly cli: string;
  readonly model: string;
  readonly reasoningBudget: string;
  readonly afkArgs: AfkArgs;
  readonly cliVersion?: string;
  readonly probeStatus: CliCapabilityProbeStatus | "not_probed";
}

export interface FrozenRoleModelSnapshot {
  readonly role: RoleName;
  readonly seatId?: string;
  readonly primary: FrozenRoleModelTierSnapshot;
  readonly secondary: FrozenRoleModelTierSnapshot;
}

export interface StartupGatePrompt {
  readonly repoId: string;
  readonly baseBranch: string;
  readonly baseSha?: string;
  readonly specId: string;
  readonly specSnapshotHash: string;
  readonly preflightStatus: PreflightStatus;
  readonly requestedExecutionMode: StartupExecutionMode;
  readonly integrationBranchMode: IntegrationBranchMode;
  readonly maxParallelTickets: number;
  readonly serializeVerification: boolean;
  readonly authorizedWrites: readonly ExternalWriteOperation[];
  readonly missingWritesForMode: readonly ExternalWriteOperation[];
  readonly specApprovalImpliesWriteAuth: false;
  readonly baselineRedLine: RedLinePolicy;
  readonly proposedRedLine: RedLinePolicy;
  readonly redLineRelaxations: readonly RedLineRelaxationViolation[];
  readonly requiresRedLineRelaxationConfirmation: boolean;
  readonly budgets: RunBudgetCaps;
  readonly skillSnapshot: readonly VerifiedSkillSnapshot[];
  readonly modelSnapshot: readonly FrozenRoleModelSnapshot[];
  readonly configWarnings: readonly SetupWarning[];
  readonly blockingReasons: readonly string[];
  readonly degradedReasons: readonly string[];
  readonly capabilityMatrix?: CapabilityMatrixDeclaration;
  readonly vendorDiversity: RoleVendorDiversityReport;
  readonly summaryMarkdown: string;
}

export interface RedLineRelaxationConfirmation {
  readonly rule: string;
  readonly globalValue: string;
  readonly attemptedValue: string;
}

export interface StartupGateApproval {
  readonly specApproved: boolean;
  readonly authorizedWrites?: readonly ExternalWriteOperation[];
  readonly confirmedRedLineRelaxations?: readonly RedLineRelaxationConfirmation[];
  readonly degradedModeAcknowledged?: boolean;
  readonly executionMode?: StartupExecutionMode;
}

export interface FreezeRunSnapshotRequest extends StartupGatePromptRequest {
  readonly approval: StartupGateApproval;
  readonly frozenAt?: string;
}

export interface FrozenRunSnapshot {
  readonly schemaVersion: 1;
  readonly snapshotHash: string;
  readonly frozenAt: string;
  readonly repoId: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly specId: string;
  readonly specSnapshotHash: string;
  readonly executionMode: StartupExecutionMode;
  readonly integrationBranchMode: IntegrationBranchMode;
  readonly maxParallelTickets?: number;
  readonly serializeVerification?: boolean;
  readonly degraded: boolean;
  readonly degradedReasons: readonly string[];
  readonly authorizedWrites: readonly ExternalWriteOperation[];
  readonly effectiveRedLine: RedLinePolicy;
  readonly confirmedRedLineRelaxations: readonly RedLineRelaxationViolation[];
  readonly budgets: RunBudgetCaps;
  readonly skillSnapshot: readonly VerifiedSkillSnapshot[];
  readonly modelSnapshot: readonly FrozenRoleModelSnapshot[];
  readonly blockedCapabilities: readonly string[];
  readonly capabilityMatrix?: CapabilityMatrixDeclaration;
  readonly vendorDiversity?: RoleVendorDiversityReport;
}

export type FreezeRunSnapshotRejectionReason =
  | "invalid_input"
  | "invalid_budgets"
  | "preflight_target_mismatch"
  | "preflight_blocked"
  | "preflight_degraded_unacknowledged"
  | "preflight_blocks_full_auto"
  | "capability_matrix_blocks_full_auto"
  | "spec_not_approved"
  | "external_write_authorization_required"
  | "red_line_relaxation_unconfirmed";

export type FreezeRunSnapshotResult =
  | {
      readonly ok: true;
      readonly snapshot: FrozenRunSnapshot;
    }
  | {
      readonly ok: false;
      readonly reason: FreezeRunSnapshotRejectionReason;
      readonly message: string;
      readonly missingWrites?: readonly ExternalWriteOperation[];
      readonly unconfirmedRelaxations?: readonly RedLineRelaxationViolation[];
      readonly blockingFindings?: readonly PreflightFinding[];
    };

export function computeSpecSnapshotHash(specContent: string): string {
  return createHash("sha256").update(specContent, "utf8").digest("hex");
}

function buildWarningContext(
  request: StartupGatePromptRequest,
): WarningEvaluationContext {
  return {
    ...(request.parentSession !== undefined
      ? { parentSession: request.parentSession }
      : {}),
    ...(request.detectedClis !== undefined
      ? { detectedClis: request.detectedClis }
      : {}),
  };
}

interface ResolvedConfigForGate {
  readonly proposedConfig: LinearModeConfig;
  readonly relaxations: readonly RedLineRelaxationViolation[];
  readonly warnings: readonly SetupWarning[];
}

function resolveConfigForGate(
  request: StartupGatePromptRequest,
): ResolvedConfigForGate {
  const merged = mergeConfigs(
    request.globalConfig,
    request.repoOverride ?? {},
    buildWarningContext(request),
  );
  return {
    proposedConfig: merged.config,
    relaxations: merged.ok ? [] : merged.violations,
    warnings: merged.warnings,
  };
}

function normalizeAuthorizedWrites(
  writes: readonly ExternalWriteOperation[] | undefined,
): readonly ExternalWriteOperation[] {
  if (writes === undefined) {
    return [];
  }
  const unique = new Set<ExternalWriteOperation>();
  for (const op of writes) {
    if (ALLOWED_WRITE_OPS.has(op)) {
      unique.add(op);
    }
  }
  return [...unique].sort();
}

function findMissingWritesForMode(
  authorizedWrites: readonly ExternalWriteOperation[],
  mode: StartupExecutionMode,
): readonly ExternalWriteOperation[] {
  const granted = new Set<ExternalWriteOperation>(authorizedWrites);
  return MODE_REQUIRED_WRITES[mode].filter((op) => !granted.has(op));
}

function buildTierSnapshot(
  tier: ModelTierConfig,
  config: LinearModeConfig,
  parentSession: ParentSessionContext | undefined,
  detectedClis: readonly DetectedCli[] | undefined,
  probesByKey: ReadonlyMap<string, CliCapabilityProbeResult>,
  cliVersions: ReadonlyMap<string, string>,
): FrozenRoleModelTierSnapshot {
  const resolved = resolveModelTier(tier, config, {
    parentSession,
    detectedClis,
  });
  const probe = probesByKey.get(resolved.capabilityKey);
  const cliVersion = cliVersions.get(resolved.cli.toLowerCase());
  return {
    cli: resolved.cli,
    model: resolved.model,
    reasoningBudget: resolved.reasoningBudget,
    afkArgs: resolved.afkArgs,
    ...(cliVersion !== undefined ? { cliVersion } : {}),
    probeStatus: probe !== undefined ? probe.status : "not_probed",
  };
}

function buildModelSnapshot(
  config: LinearModeConfig,
  preflight: PreflightReport,
  parent: ParentSessionContext | undefined,
  detectedClis: readonly DetectedCli[] | undefined,
): readonly FrozenRoleModelSnapshot[] {
  const probesByKey = new Map<string, CliCapabilityProbeResult>(
    preflight.cliProbes.map((probe) => [probe.capabilityKey, probe]),
  );
  const cliVersions = new Map<string, string>();
  if (detectedClis !== undefined) {
    for (const entry of detectedClis) {
      if (entry.version !== undefined) {
        cliVersions.set(entry.cli.toLowerCase(), entry.version);
      }
    }
  }
  return listRolePairs(config.roles).map((descriptor) => ({
    role: descriptor.role,
    ...(descriptor.seatId !== undefined ? { seatId: descriptor.seatId } : {}),
    primary: buildTierSnapshot(
      descriptor.pair.primary,
      config,
      parent,
      detectedClis,
      probesByKey,
      cliVersions,
    ),
    secondary: buildTierSnapshot(
      descriptor.pair.secondary,
      config,
      parent,
      detectedClis,
      probesByKey,
      cliVersions,
    ),
  }));
}

function renderSummaryMarkdown(
  prompt: Omit<StartupGatePrompt, "summaryMarkdown">,
): string {
  const baseShaLabel =
    prompt.baseSha !== undefined ? prompt.baseSha : "unresolved";
  const writesLabel =
    prompt.authorizedWrites.length === 0
      ? "(none — Spec approval does NOT authorize push/merge/release)"
      : prompt.authorizedWrites.join(", ");
  const absoluteBudgetParts = [
    ...(prompt.budgets.runAbsoluteWallClockMs !== undefined
      ? [`runAbsolute=${prompt.budgets.runAbsoluteWallClockMs}ms`]
      : []),
    ...(prompt.budgets.ticketAbsoluteWallClockMs !== undefined
      ? [`ticketAbsolute=${prompt.budgets.ticketAbsoluteWallClockMs}ms`]
      : []),
  ];
  const absoluteSuffix =
    absoluteBudgetParts.length > 0 ? `, ${absoluteBudgetParts.join(", ")}` : "";
  const lines: string[] = [
    "# Linear Mode Startup Gate Review",
    "",
    `- Target Repo: \`${prompt.repoId}\``,
    `- Baseline Branch: \`${prompt.baseBranch}\` (${baseShaLabel})`,
    `- Spec: \`${prompt.specId}\` (SHA-256: \`${prompt.specSnapshotHash}\`)`,
    `- Preflight Status: \`${prompt.preflightStatus}\``,
    `- Execution Mode: \`${prompt.requestedExecutionMode}\` (${prompt.integrationBranchMode})`,
    `- Execution: maxParallelTickets=${prompt.maxParallelTickets}, serializeVerification=${prompt.serializeVerification}`,
    `- Authorized External Writes: ${writesLabel}`,
    `- Budgets: run=${prompt.budgets.runWallClockMs}ms, ticket=${prompt.budgets.ticketWallClockMs}ms${absoluteSuffix}, maxSpawns=${prompt.budgets.maxSubagentSpawns}, maxFixRounds=${prompt.budgets.maxFixRounds}`,
  ];

  if (prompt.redLineRelaxations.length > 0) {
    lines.push(
      "",
      "## RED LINE RELAXATION WARNING (EXPLICIT CONFIRMATION REQUIRED)",
    );
    for (const violation of prompt.redLineRelaxations) {
      lines.push(
        `- \`${violation.rule}\`: \`${violation.globalValue}\` -> \`${violation.attemptedValue}\` (${violation.message})`,
      );
    }
  }

  if (prompt.capabilityMatrix !== undefined) {
    lines.push("", prompt.capabilityMatrix.startupGateMarkdown);
  }

  lines.push("", prompt.vendorDiversity.summaryMarkdown);

  return `${lines.join("\n")}\n`;
}

function isPrimaryProbeBlocked(
  status: CliCapabilityProbeStatus | "not_probed",
): boolean {
  return status !== "ready" && status !== "not_probed";
}

function maybeBuildProbeFallback(
  role: "Implementer" | "Reviewer",
  entry: FrozenRoleModelSnapshot,
): ActiveRoleFallbackState | undefined {
  if (
    !isPrimaryProbeBlocked(entry.primary.probeStatus) ||
    entry.secondary.probeStatus !== "ready"
  ) {
    return undefined;
  }
  return {
    role,
    ...(entry.seatId !== undefined ? { seatId: entry.seatId } : {}),
    activeTier: "secondary",
    reason: `primary_${entry.primary.probeStatus}`,
  };
}

function resolveEffectiveFallbacksForGate(
  modelSnapshot: readonly FrozenRoleModelSnapshot[],
  explicitFallbacks: readonly ActiveRoleFallbackState[] | undefined,
): readonly ActiveRoleFallbackState[] {
  const merged: ActiveRoleFallbackState[] = [...(explicitFallbacks ?? [])];
  for (const entry of modelSnapshot) {
    if (entry.role !== "Implementer" && entry.role !== "Reviewer") {
      continue;
    }
    if (
      findMatchingRoleFallback(merged, entry.role, entry.seatId) !== undefined
    ) {
      continue;
    }
    const probeFallback = maybeBuildProbeFallback(entry.role, entry);
    if (probeFallback !== undefined) {
      merged.push(probeFallback);
    }
  }
  return merged;
}

function resolveCapabilityMatrix(
  request: StartupGatePromptRequest,
): CapabilityMatrixDeclaration | undefined {
  if (request.capabilityMatrix !== undefined) {
    return request.capabilityMatrix;
  }
  if (request.transportContext === undefined) {
    return undefined;
  }
  return resolveCapabilityMatrixFromContext(request.transportContext);
}

function collectGateReasons(
  preflight: PreflightReport,
  capabilityMatrix: CapabilityMatrixDeclaration | undefined,
  mode: StartupExecutionMode,
): {
  readonly blockingReasons: readonly string[];
  readonly degradedReasons: readonly string[];
} {
  const blockingReasons = preflight.findings
    .filter((f) => f.severity === "blocking" && !f.degradableToCandidatePrOnly)
    .map((f) => f.summary);
  const policy = evaluateAutoMergeLockPolicy({
    requestedMode: mode,
    ...(capabilityMatrix !== undefined ? { capabilityMatrix } : {}),
  });
  const capabilityLockout =
    policy.missingAutoMergePrerequisites.length > 0 ? policy.reason : undefined;
  const degradedReasons = [
    ...preflight.findings
      .filter((f) => f.severity === "degraded" || f.degradableToCandidatePrOnly)
      .map((f) => f.summary),
    ...(capabilityLockout !== undefined ? [capabilityLockout] : []),
  ];
  return { blockingReasons, degradedReasons };
}

export function buildStartupGatePrompt(
  request: StartupGatePromptRequest,
): StartupGatePrompt {
  const mode = request.requestedExecutionMode ?? "full_auto";
  const integrationBranchMode =
    request.integrationBranchMode ?? "per_ticket_pr";
  const specSnapshotHash = computeSpecSnapshotHash(request.specContent);
  const authorizedWrites = normalizeAuthorizedWrites(request.authorizedWrites);
  const missingWritesForMode = findMissingWritesForMode(authorizedWrites, mode);
  const resolvedConfig = resolveConfigForGate(request);
  const execution = resolveExecutionConfig(
    resolvedConfig.proposedConfig.execution,
  );
  const capabilityMatrix = resolveCapabilityMatrix(request);
  const { blockingReasons, degradedReasons } = collectGateReasons(
    request.preflight,
    capabilityMatrix,
    mode,
  );

  const modelSnapshot = buildModelSnapshot(
    resolvedConfig.proposedConfig,
    request.preflight,
    request.parentSession,
    request.detectedClis,
  );
  const effectiveFallbacks = resolveEffectiveFallbacksForGate(
    modelSnapshot,
    request.activeFallbacks,
  );
  const vendorDiversity = evaluateRoleVendorDiversity(
    resolvedConfig.proposedConfig,
    {
      ...buildWarningContext(request),
      ...(capabilityMatrix !== undefined
        ? {
            transportCrossVendorCapable:
              capabilityMatrix.capabilities.crossVendorBlindReview,
          }
        : {}),
      activeFallbacks: effectiveFallbacks,
    },
  );
  const configWarnings = appendEffectiveVendorWarningIfNeeded(
    resolvedConfig.warnings,
    vendorDiversity,
  );

  const basePrompt: Omit<StartupGatePrompt, "summaryMarkdown"> = {
    repoId: request.repoId,
    baseBranch: request.baseBranch,
    ...(request.preflight.baseSha !== undefined
      ? { baseSha: request.preflight.baseSha }
      : {}),
    specId: request.specId,
    specSnapshotHash,
    preflightStatus: request.preflight.status,
    requestedExecutionMode: mode,
    integrationBranchMode,
    maxParallelTickets: execution.maxParallelTickets,
    serializeVerification: execution.serializeVerification,
    authorizedWrites,
    missingWritesForMode,
    specApprovalImpliesWriteAuth: false,
    baselineRedLine: request.globalConfig.redLine,
    proposedRedLine: resolvedConfig.proposedConfig.redLine,
    redLineRelaxations: resolvedConfig.relaxations,
    requiresRedLineRelaxationConfirmation:
      resolvedConfig.relaxations.length > 0,
    budgets: request.budgets,
    skillSnapshot: request.preflight.verifiedSkills,
    modelSnapshot,
    configWarnings,
    blockingReasons,
    degradedReasons,
    ...(capabilityMatrix !== undefined ? { capabilityMatrix } : {}),
    vendorDiversity,
  };

  return {
    ...basePrompt,
    summaryMarkdown: renderSummaryMarkdown(basePrompt),
  };
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

function hasBlankRequiredField(request: FreezeRunSnapshotRequest): boolean {
  return [
    request.repoId,
    request.baseBranch,
    request.specId,
    request.specContent,
  ].some((field) => field.trim() === "");
}

function isValidAbsoluteCeiling(
  ceiling: number | undefined,
  activeFloor: number,
): boolean {
  return (
    ceiling === undefined ||
    (isPositiveInteger(ceiling) && ceiling >= activeFloor)
  );
}

function areOptionalAbsoluteBudgetsValid(budgets: RunBudgetCaps): boolean {
  const { runAbsoluteWallClockMs, ticketAbsoluteWallClockMs } = budgets;
  if (
    !isValidAbsoluteCeiling(runAbsoluteWallClockMs, budgets.runWallClockMs) ||
    !isValidAbsoluteCeiling(ticketAbsoluteWallClockMs, budgets.ticketWallClockMs)
  ) {
    return false;
  }
  return (
    runAbsoluteWallClockMs === undefined ||
    ticketAbsoluteWallClockMs === undefined ||
    ticketAbsoluteWallClockMs <= runAbsoluteWallClockMs
  );
}

function areBudgetsValid(budgets: RunBudgetCaps): boolean {
  return (
    isPositiveFinite(budgets.runWallClockMs) &&
    isPositiveFinite(budgets.ticketWallClockMs) &&
    budgets.ticketWallClockMs <= budgets.runWallClockMs &&
    areOptionalAbsoluteBudgetsValid(budgets) &&
    isPositiveInteger(budgets.maxSubagentSpawns) &&
    isPositiveInteger(budgets.maxFixRounds)
  );
}

function isValidExecutionSettings(request: FreezeRunSnapshotRequest): boolean {
  const merged = mergeConfigs(request.globalConfig, request.repoOverride ?? {});
  const resolved = resolveExecutionConfig(merged.config.execution);
  return (
    typeof resolved.maxParallelTickets === "number" &&
    Number.isSafeInteger(resolved.maxParallelTickets) &&
    resolved.maxParallelTickets >= 1 &&
    typeof resolved.serializeVerification === "boolean"
  );
}

function validateFreezeInputs(
  request: FreezeRunSnapshotRequest,
): FreezeRunSnapshotResult | undefined {
  if (hasBlankRequiredField(request)) {
    return {
      ok: false,
      reason: "invalid_input",
      message: "repoId, baseBranch, specId, and specContent must be non-empty.",
    };
  }
  if (!isValidExecutionSettings(request)) {
    return {
      ok: false,
      reason: "invalid_input",
      message:
        "Execution settings must specify a positive safe integer maxParallelTickets and boolean serializeVerification.",
    };
  }
  if (!areBudgetsValid(request.budgets)) {
    return {
      ok: false,
      reason: "invalid_budgets",
      message:
        "Run budgets must specify positive finite wall-clock limits (ticket <= run) and positive integer spawn/fix caps.",
    };
  }
  if (
    request.preflight.repoId !== request.repoId ||
    request.preflight.baseBranch !== request.baseBranch
  ) {
    return {
      ok: false,
      reason: "preflight_target_mismatch",
      message: "Preflight report target repo/branch does not match Startup Gate request.",
    };
  }
  return undefined;
}

function validatePreflightGate(
  preflight: PreflightReport,
  mode: StartupExecutionMode,
  degradedAcknowledged: boolean,
):
  | { readonly ok: true; readonly baseSha: string }
  | { readonly ok: false; readonly rejection: FreezeRunSnapshotResult } {
  if (preflight.status === "blocked" || preflight.baseSha === undefined) {
    return {
      ok: false,
      rejection: {
        ok: false,
        reason: "preflight_blocked",
        message: "Cannot freeze Run Snapshot while blocking Preflight checks failed.",
        blockingFindings: preflight.findings,
      },
    };
  }
  if (mode === "full_auto" && !preflight.canRunFullAuto) {
    return {
      ok: false,
      rejection: {
        ok: false,
        reason: "preflight_blocks_full_auto",
        message:
          "Preflight detected degradation or branch-protection incompatibilities blocking full_auto; explicitly opt into candidate_pr_only mode to proceed.",
        blockingFindings: preflight.findings,
      },
    };
  }
  if (preflight.status === "degraded" && !degradedAcknowledged) {
    return {
      ok: false,
      rejection: {
        ok: false,
        reason: "preflight_degraded_unacknowledged",
        message:
          "Preflight status is degraded; explicit degradedModeAcknowledged confirmation is required.",
        blockingFindings: preflight.findings,
      },
    };
  }
  return { ok: true, baseSha: preflight.baseSha };
}

function findUnconfirmedRelaxations(
  relaxations: readonly RedLineRelaxationViolation[],
  confirmations: readonly RedLineRelaxationConfirmation[] | undefined,
): readonly RedLineRelaxationViolation[] {
  const confirmed = confirmations !== undefined ? confirmations : [];
  return relaxations.filter(
    (violation) =>
      !confirmed.some(
        (c) =>
          c.rule === violation.rule &&
          c.globalValue === violation.globalValue &&
          c.attemptedValue === violation.attemptedValue,
      ),
  );
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
  }
  return value;
}

function validateApprovalAndWrites(
  request: FreezeRunSnapshotRequest,
  executionMode: StartupExecutionMode,
):
  | { readonly ok: true; readonly authorizedWrites: readonly ExternalWriteOperation[] }
  | { readonly ok: false; readonly rejection: FreezeRunSnapshotResult } {
  if (!request.approval.specApproved) {
    return {
      ok: false,
      rejection: {
        ok: false,
        reason: "spec_not_approved",
        message:
          "Spec approval is required at the Startup Gate before freezing a run snapshot.",
      },
    };
  }
  const rawWrites =
    request.approval.authorizedWrites !== undefined
      ? request.approval.authorizedWrites
      : request.authorizedWrites;
  const authorizedWrites = normalizeAuthorizedWrites(rawWrites);
  const missingWrites = findMissingWritesForMode(authorizedWrites, executionMode);
  if (missingWrites.length > 0) {
    return {
      ok: false,
      rejection: {
        ok: false,
        reason: "external_write_authorization_required",
        message: `Missing explicit external write authorization (${missingWrites.join(", ")}); approving the Spec does not implicitly authorize push, PR, merge, or release operations.`,
        missingWrites,
      },
    };
  }
  return { ok: true, authorizedWrites };
}

function validateCapabilityMatrixGate(
  matrix: CapabilityMatrixDeclaration | undefined,
  mode: StartupExecutionMode,
): FreezeRunSnapshotResult | undefined {
  const policy = evaluateAutoMergeLockPolicy({
    requestedMode: mode,
    ...(matrix !== undefined ? { capabilityMatrix: matrix } : {}),
  });
  if (
    mode === "full_auto" &&
    !policy.allowAutoMerge &&
    policy.missingAutoMergePrerequisites.length > 0
  ) {
    return {
      ok: false,
      reason: "capability_matrix_blocks_full_auto",
      message: policy.reason,
    };
  }
  return undefined;
}

function buildFrozenSnapshotPayload(
  request: FreezeRunSnapshotRequest,
  prompt: StartupGatePrompt,
  baseSha: string,
  executionMode: StartupExecutionMode,
  authorizedWrites: readonly ExternalWriteOperation[],
): Omit<FrozenRunSnapshot, "snapshotHash"> {
  return {
    schemaVersion: 1,
    frozenAt:
      request.frozenAt !== undefined
        ? request.frozenAt
        : new Date().toISOString(),
    repoId: request.repoId,
    baseBranch: request.baseBranch,
    baseSha,
    specId: request.specId,
    specSnapshotHash: prompt.specSnapshotHash,
    executionMode,
    integrationBranchMode: prompt.integrationBranchMode,
    maxParallelTickets: prompt.maxParallelTickets,
    serializeVerification: prompt.serializeVerification,
    degraded:
      request.preflight.status === "degraded" ||
      prompt.capabilityMatrix?.degraded === true,
    degradedReasons: prompt.degradedReasons,
    authorizedWrites,
    effectiveRedLine: prompt.proposedRedLine,
    confirmedRedLineRelaxations: prompt.redLineRelaxations,
    budgets: request.budgets,
    skillSnapshot: prompt.skillSnapshot,
    modelSnapshot: prompt.modelSnapshot,
    blockedCapabilities: request.preflight.blockedCapabilities.map(
      (c) => `${c.cli}:${c.model} (${c.status})`,
    ),
    ...(prompt.capabilityMatrix !== undefined
      ? { capabilityMatrix: prompt.capabilityMatrix }
      : {}),
    vendorDiversity: prompt.vendorDiversity,
  };
}

function resolveCapabilityMatrixForFreeze(
  request: FreezeRunSnapshotRequest,
):
  | { readonly ok: true; readonly matrix?: CapabilityMatrixDeclaration }
  | { readonly ok: false; readonly rejection: FreezeRunSnapshotResult } {
  try {
    const matrix = resolveCapabilityMatrix(request);
    return {
      ok: true,
      ...(matrix !== undefined ? { matrix } : {}),
    };
  } catch (error) {
    if (error instanceof DispatchValidationError) {
      return {
        ok: false,
        rejection: {
          ok: false,
          reason: "invalid_input",
          message: error.message,
        },
      };
    }
    throw error;
  }
}

function validateGatePreconditions(
  request: FreezeRunSnapshotRequest,
  executionMode: StartupExecutionMode,
  capabilityMatrix: CapabilityMatrixDeclaration | undefined,
):
  | { readonly ok: true; readonly baseSha: string }
  | { readonly ok: false; readonly rejection: FreezeRunSnapshotResult } {
  const preflightCheck = validatePreflightGate(
    request.preflight,
    executionMode,
    request.approval.degradedModeAcknowledged === true,
  );
  if (!preflightCheck.ok) {
    return preflightCheck;
  }
  const matrixError = validateCapabilityMatrixGate(
    capabilityMatrix,
    executionMode,
  );
  if (matrixError !== undefined) {
    return { ok: false, rejection: matrixError };
  }
  return { ok: true, baseSha: preflightCheck.baseSha };
}

export function freezeRunSnapshot(
  request: FreezeRunSnapshotRequest,
): FreezeRunSnapshotResult {
  const inputError = validateFreezeInputs(request);
  if (inputError !== undefined) {
    return inputError;
  }

  const matrixCheck = resolveCapabilityMatrixForFreeze(request);
  if (!matrixCheck.ok) {
    return matrixCheck.rejection;
  }

  const executionMode =
    request.approval.executionMode ??
    request.requestedExecutionMode ??
    "full_auto";

  const gateCheck = validateGatePreconditions(
    request,
    executionMode,
    matrixCheck.matrix,
  );
  if (!gateCheck.ok) {
    return gateCheck.rejection;
  }

  const writeCheck = validateApprovalAndWrites(request, executionMode);
  if (!writeCheck.ok) {
    return writeCheck.rejection;
  }

  const prompt = buildStartupGatePrompt({
    ...request,
    ...(matrixCheck.matrix !== undefined
      ? { capabilityMatrix: matrixCheck.matrix }
      : {}),
    authorizedWrites: writeCheck.authorizedWrites,
    requestedExecutionMode: executionMode,
  });

  const unconfirmedRelaxations = findUnconfirmedRelaxations(
    prompt.redLineRelaxations,
    request.approval.confirmedRedLineRelaxations,
  );
  if (unconfirmedRelaxations.length > 0) {
    return {
      ok: false,
      reason: "red_line_relaxation_unconfirmed",
      message:
        "Attempted per-repo Red Line relaxation was rejected because explicit confirmation for every relaxed rule was not provided.",
      unconfirmedRelaxations,
    };
  }

  const payloadWithoutHash = buildFrozenSnapshotPayload(
    request,
    prompt,
    gateCheck.baseSha,
    executionMode,
    writeCheck.authorizedWrites,
  );

  const snapshotHash = createHash("sha256")
    .update(serializeCanonicalJson(payloadWithoutHash), "utf8")
    .digest("hex");

  return {
    ok: true,
    snapshot: deepFreeze({
      ...payloadWithoutHash,
      snapshotHash,
    }),
  };
}
