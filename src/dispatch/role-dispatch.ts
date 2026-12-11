import { listRolePairs, resolveModelTier } from "../config/config.ts";
import { isNonEmptyString } from "../domain/guards.ts";
import type {
  CapabilityMatrixDeclaration,
  LinearModeConfig,
  ModelTierConfig,
  ParentSessionContext,
  ReasoningBudget,
  RoleName,
  RoleTierPair,
  TransportCapabilityContext,
  TransportMode,
} from "../domain/types.ts";
import type { RequiredSeatSpec } from "../ledger/ledger.ts";
import {
  type HandoffPackage,
  prepareSubagentTierFallback,
  type SubagentFallbackMode,
} from "../resilience/handoff.ts";
import {
  type AgentHealthClassification,
  type AgentHealthObservation,
  classifyAgentHealth,
} from "../resilience/health.ts";
import type { BudgetBlockCode } from "../state/budget.ts";
import type {
  InactiveRunStatus,
  ModelTierLevel,
  RunCheckpoint,
  RunControlPlane,
  RunStatus,
} from "../state/checkpoint.ts";
import type { HerdrPatmatTransport, ReclaimResult } from "../transport/types.ts";
import {
  DispatchValidationError,
  resolveCapabilityMatrixFromContextInternal,
} from "./internal/capability.ts";
import {
  buildRoleSpawnSpec,
  type CompletionGateConfig,
  type CompletionReadinessContext,
  type DispatchSubagentResult,
  type DispatchTimeouts,
  dispatchSubagentInternal,
} from "./internal/herdr-exec.ts";
import {
  dispatchNativeSubagentInternal,
  type NativeSubagentRequest,
  type NativeSubagentRunOutput,
  type NativeSubagentRunner,
} from "./internal/native-exec.ts";

export {
  type CompletionReadinessContext,
  DispatchValidationError,
  type DispatchTimeouts,
  type NativeSubagentRequest,
  type NativeSubagentRunOutput,
  type NativeSubagentRunner,
};

export function resolveCapabilityMatrixFromContext(
  context: TransportCapabilityContext = {},
  fallbackEnv?: Readonly<Record<string, string | undefined>>,
): CapabilityMatrixDeclaration {
  return resolveCapabilityMatrixFromContextInternal(context, fallbackEnv);
}

export interface RoleDispatcherHealthContext {
  readonly role: RoleName;
  readonly seatId: string;
  readonly attempt: number;
  readonly cwd: string;
  readonly tier: ModelTierConfig;
  readonly failureStatus: string;
  readonly reason: string;
}

export type RoleDispatcherHealthObserver = (
  context: RoleDispatcherHealthContext,
) =>
  | AgentHealthObservation
  | undefined
  | Promise<AgentHealthObservation | undefined>;

export interface RoleDispatcherFallbackTrigger {
  readonly role: RoleName;
  readonly seatId: string;
  readonly attempt: number;
  readonly cwd: string;
  readonly primaryTier: ModelTierConfig;
  readonly secondaryTier: ModelTierConfig;
  readonly failureStatus: string;
  readonly reason: string;
  readonly health?: AgentHealthClassification;
}

export interface RoleDispatcherFallbackPolicy {
  readonly shouldFallback?: (trigger: RoleDispatcherFallbackTrigger) => boolean;
  readonly buildMode: (
    trigger: RoleDispatcherFallbackTrigger,
  ) => SubagentFallbackMode | Promise<SubagentFallbackMode>;
}

export interface CreateRoleDispatcherOptions {
  readonly runId: string;
  readonly config: LinearModeConfig;
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly timeouts: DispatchTimeouts;
  readonly transportContext?: TransportCapabilityContext;
  readonly capabilityMatrix?: CapabilityMatrixDeclaration;
  readonly parentSession?: ParentSessionContext;
  readonly activeTiers?: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
  readonly resolveActiveTier?: (input: {
    readonly role: RoleName;
    readonly seatId?: string;
  }) => ModelTierLevel;
  readonly nowMs?: () => number;
  readonly transport?: HerdrPatmatTransport;
  readonly creatorPaneId?: string;
  readonly nativeRunner?: NativeSubagentRunner;
  readonly observeSubagentHealth?: RoleDispatcherHealthObserver;
  readonly tierFallback?: RoleDispatcherFallbackPolicy;
  readonly fallbackBaseRef?: string;
}

export interface DispatchRoleRequest extends CompletionGateConfig {
  readonly ticketId: string;
  readonly role: RoleName;
  readonly seatId: string;
  readonly attempt: number;
  readonly cwd: string;
  readonly subject: string;
  readonly prompt: string;
  readonly parentSession?: ParentSessionContext;
  readonly fallbackBaseRef?: string;
  readonly nowMs?: number;
}

export type DispatchRoleOutcome =
  | {
      readonly status: "completed";
      readonly mode: TransportMode;
      readonly tierUsed: ModelTierLevel;
      readonly downgraded: boolean;
      readonly fallbackMode?: "soft" | "hard_takeover";
      readonly replyBody: string;
      readonly paneId?: string;
    }
  | {
      readonly status: "lease_inactive";
      readonly runStatus: InactiveRunStatus;
      readonly code: "run_paused" | "run_not_running";
      readonly reason: string;
    }
  | {
      readonly status: "budget_exhausted";
      readonly code: "budget_exceeded";
      readonly reason: string;
    }
  | {
      readonly status: "failed";
      readonly code: string;
      readonly reason: string;
      readonly techRetryRecorded: boolean;
      readonly classification?: AgentHealthClassification;
    };

export interface RoleDispatcher {
  readonly mode: TransportMode;
  readonly capabilityMatrix: CapabilityMatrixDeclaration;
  dispatchRole(request: DispatchRoleRequest): Promise<DispatchRoleOutcome>;
  getActiveTier(role: RoleName, seatId: string): ModelTierLevel;
  resolveRequiredSeats(
    configOverride?: LinearModeConfig,
    parentSessionOverride?: ParentSessionContext,
  ): readonly RequiredSeatSpec[];
}

interface ExecuteSubagentTierFallbackOptions extends CompletionGateConfig {
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly runId: string;
  readonly ticketId: string;
  readonly role: RoleName;
  readonly seat: string;
  readonly attempt: number;
  readonly secondaryTier: ModelTierConfig;
  readonly parentAfkArgs?: readonly string[] | undefined;
  readonly parentReasoningBudget?: ReasoningBudget | undefined;
  readonly workspaceDir: string;
  readonly baseRef?: string | undefined;
  readonly creatorPaneId: string;
  readonly orphanedWriter?: {
    readonly fullName?: string | undefined;
    readonly paneId?: string | undefined;
    readonly priorReclaim?: ReclaimResult | undefined;
  } | undefined;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly timeouts: DispatchTimeouts;
  readonly transport: HerdrPatmatTransport;
  readonly nowMs: number;
  readonly mode: SubagentFallbackMode;
}

type SubagentFallbackResult =
  | {
      readonly ok: true;
      readonly mode: "soft" | "hard_takeover";
      readonly handoff: HandoffPackage;
      readonly checkpoint: RunCheckpoint;
      readonly replyBody: string;
      readonly workspaceDir: string;
      readonly codeFixRoundsPreserved: number;
      readonly paneId?: string;
    }
  | {
      readonly ok: false;
      readonly status: "run_not_running";
      readonly runStatus: Exclude<RunStatus, "running">;
      readonly reason: string;
      readonly checkpoint: RunCheckpoint;
    }
  | {
      readonly ok: false;
      readonly status: "writer_isolation_failed";
      readonly reason: string;
    }
  | {
      readonly ok: false;
      readonly status: "budget_exceeded";
      readonly code: BudgetBlockCode;
      readonly reason: string;
      readonly handoff?: HandoffPackage;
      readonly checkpoint: RunCheckpoint;
    }
  | {
      readonly ok: false;
      readonly status: "secondary_dispatch_failed";
      readonly handoff: HandoffPackage;
      readonly checkpoint: RunCheckpoint;
      readonly reason: string;
    };

function buildCompletionGateFields({
  targetArtifactPath,
  isCompletionReady,
}: CompletionGateConfig): CompletionGateConfig {
  return {
    ...(targetArtifactPath !== undefined ? { targetArtifactPath } : {}),
    ...(isCompletionReady !== undefined ? { isCompletionReady } : {}),
  };
}

async function executeSubagentTierFallback(
  options: ExecuteSubagentTierFallbackOptions,
): Promise<SubagentFallbackResult> {
  const prepared = await prepareSubagentTierFallback({
    controlPlane: options.controlPlane,
    expectedEpoch: options.expectedEpoch,
    runId: options.runId,
    ticketId: options.ticketId,
    role: options.role,
    seat: options.seat,
    attempt: options.attempt,
    workspaceDir: options.workspaceDir,
    ...(options.baseRef !== undefined ? { baseRef: options.baseRef } : {}),
    creatorPaneId: options.creatorPaneId,
    ...(options.orphanedWriter !== undefined
      ? { orphanedWriter: options.orphanedWriter }
      : {}),
    reclaimPort: options.transport,
    nowMs: options.nowMs,
    mode: options.mode,
  });
  if (!prepared.ok) {
    return prepared;
  }

  const spawnSpec = buildRoleSpawnSpec({
    role: options.role,
    cli: options.secondaryTier.cli,
    model: options.secondaryTier.model,
    afkArgs: options.secondaryTier.afkArgs,
    reasoningBudget: options.secondaryTier.reasoningBudget,
    ...(options.parentAfkArgs !== undefined
      ? { parentAfkArgs: options.parentAfkArgs }
      : {}),
    ...(options.parentReasoningBudget !== undefined
      ? { parentReasoningBudget: options.parentReasoningBudget }
      : {}),
    cwd: prepared.workspaceDir,
    creatorPaneId: options.creatorPaneId,
    taskTag: {
      runId: options.runId,
      ticketId: options.ticketId,
      attempt: options.attempt,
      seat: options.seat,
    },
    baseEnv: options.baseEnv,
  });

  const secondaryPrompt = isNonEmptyString(options.targetArtifactPath)
    ? `${prepared.handoffPrompt}\n\nTarget artifact path: ${options.targetArtifactPath}\nIf targetArtifactPath is writable in your sandbox, write the final structured JSON there; otherwise return it via \`patmat reply --re <askId>\` (or line-anchored \`REPLY <tag> <json>\`).`
    : `${prepared.handoffPrompt}\n\nReturn the final structured JSON via \`patmat reply --re <askId>\` (or line-anchored \`REPLY <tag> <json>\`).`;
  const dispatch = await dispatchSubagentInternal({
    spec: spawnSpec,
    from: "Coordinator",
    subject: `Secondary Tier Handoff (${prepared.mode})`,
    prompt: secondaryPrompt,
    timeouts: options.timeouts,
    transport: options.transport,
    ...buildCompletionGateFields(options),
  });

  if (!dispatch.ok) {
    return {
      ok: false,
      status: "secondary_dispatch_failed",
      handoff: prepared.handoff,
      checkpoint: prepared.checkpoint,
      reason: dispatch.reason,
    };
  }

  return {
    ok: true,
    mode: prepared.mode,
    handoff: prepared.handoff,
    checkpoint: prepared.checkpoint,
    replyBody: dispatch.replyBody,
    workspaceDir: prepared.workspaceDir,
    codeFixRoundsPreserved: prepared.codeFixRoundsPreserved,
    ...(isNonEmptyString(dispatch.handle.paneId)
      ? { paneId: dispatch.handle.paneId }
      : {}),
  };
}

function resolveDispatcherCapabilityMatrix(
  options: CreateRoleDispatcherOptions,
): CapabilityMatrixDeclaration {
  if (options.capabilityMatrix !== undefined) {
    return options.capabilityMatrix;
  }
  if (options.transportContext !== undefined) {
    return resolveCapabilityMatrixFromContext(
      options.transportContext,
      options.baseEnv,
    );
  }
  if (options.transport !== undefined && options.nativeRunner === undefined) {
    return resolveCapabilityMatrixFromContext({
      forcedMode: "herdr-patmat",
      env: { ...options.baseEnv, HERDR_ENV: "1" },
    });
  }
  return resolveCapabilityMatrixFromContext({}, options.baseEnv);
}

function assertHerdrTransport(
  options: CreateRoleDispatcherOptions,
): HerdrPatmatTransport {
  if (options.transport === undefined) {
    throw new DispatchValidationError(
      "herdr-patmat role dispatcher requires options.transport",
    );
  }
  if (!isNonEmptyString(options.creatorPaneId)) {
    throw new DispatchValidationError(
      "herdr-patmat role dispatcher requires non-empty options.creatorPaneId",
    );
  }
  return options.transport;
}

function assertNativeRunner(
  options: CreateRoleDispatcherOptions,
): NativeSubagentRunner {
  if (options.nativeRunner === undefined) {
    throw new DispatchValidationError(
      "host-native-subagent role dispatcher requires options.nativeRunner",
    );
  }
  return options.nativeRunner;
}

function assertDispatcherAdapters(
  options: CreateRoleDispatcherOptions,
  matrix: CapabilityMatrixDeclaration,
): void {
  if (matrix.transportMode === "herdr-patmat") {
    assertHerdrTransport(options);
    return;
  }
  assertNativeRunner(options);
}

function buildTierKey(role: RoleName, seatId: string): string {
  return `${role}:${seatId}`;
}

function findRolePair(
  config: LinearModeConfig,
  role: RoleName,
  seatId: string,
): RoleTierPair | undefined {
  if (role === "Coordinator" || role === "Researcher" || role === "Implementer") {
    return config.roles[role];
  }
  return config.roles[role].find((entry) => entry.seatId === seatId);
}

type TechRetryRecordOutcome =
  | { readonly active: true; readonly recorded: boolean }
  | {
      readonly active: false;
      readonly outcome: Extract<
        DispatchRoleOutcome,
        { readonly status: "lease_inactive" }
      >;
    };

function recordTechRetry(
  options: CreateRoleDispatcherOptions,
  holderId: string,
  ticketId: string,
  nowMs: number,
): TechRetryRecordOutcome {
  const res = options.controlPlane
    .lease(options.expectedEpoch, holderId)
    .recordTicketCounter({
      ticketId,
      counter: "techRetries",
      nowMs,
    });
  if (!res.active) {
    return {
      active: false,
      outcome: {
        status: "lease_inactive",
        runStatus: res.status,
        code: res.code,
        reason: res.reason,
      },
    };
  }
  return { active: true, recorded: res.updated };
}

interface ClassifiableFailureInfo {
  readonly status: string;
  readonly reason: string;
}

const CLASSIFIABLE_FAILURE_STATUSES = new Set<string>([
  "completion_timeout",
  "timeout",
  "execution_failed",
  "spawn_failed",
  "invocation_failed",
]);

function buildSyntheticHealthObservation(
  tier: ModelTierConfig,
  failure: ClassifiableFailureInfo,
  turnTimeoutMs: number,
): AgentHealthObservation | undefined {
  if (
    !CLASSIFIABLE_FAILURE_STATUSES.has(failure.status) ||
    !isNonEmptyString(tier.cli) ||
    turnTimeoutMs <= 0
  ) {
    return undefined;
  }
  const timedOut =
    failure.status === "completion_timeout" || failure.status === "timeout";
  return {
    cli: tier.cli,
    state: timedOut ? "unknown" : "blocked",
    paneOutput: failure.reason,
    elapsedSinceLastProgressMs: timedOut ? turnTimeoutMs : 0,
    turnTimeoutMs,
  };
}

async function classifyFailureHealth(
  options: CreateRoleDispatcherOptions,
  request: DispatchRoleRequest,
  tier: ModelTierConfig,
  failure: ClassifiableFailureInfo,
): Promise<AgentHealthClassification | undefined> {
  if (options.observeSubagentHealth !== undefined) {
    const observed = await options.observeSubagentHealth({
      role: request.role,
      seatId: request.seatId,
      attempt: request.attempt,
      cwd: request.cwd,
      tier,
      failureStatus: failure.status,
      reason: failure.reason,
    });
    if (observed !== undefined) {
      return classifyAgentHealth(observed);
    }
  }
  const synthetic = buildSyntheticHealthObservation(
    tier,
    failure,
    options.timeouts.completionTimeoutMs,
  );
  return synthetic !== undefined ? classifyAgentHealth(synthetic) : undefined;
}

function extractOrphanedWriterMeta(
  failure: Extract<DispatchSubagentResult, { readonly ok: false }>,
) {
  const { handle, spawnSpec, reclaim } = failure;
  if (handle === undefined) {
    return {
      fullName: spawnSpec.fullName,
      ...(reclaim !== undefined ? { priorReclaim: reclaim } : {}),
    };
  }
  return {
    fullName: handle.fullName,
    ...(isNonEmptyString(handle.paneId) ? { paneId: handle.paneId } : {}),
    ...(reclaim !== undefined ? { priorReclaim: reclaim } : {}),
  };
}

function shouldAttemptFallback(
  policy: RoleDispatcherFallbackPolicy,
  trigger: RoleDispatcherFallbackTrigger,
): boolean {
  return policy.shouldFallback !== undefined
    ? policy.shouldFallback(trigger)
    : trigger.health?.status === "hard_exhausted";
}

function buildFailedRoleOutcome(
  code: string,
  reason: string,
  techRetryRecorded: boolean,
  classification?: AgentHealthClassification,
): Extract<DispatchRoleOutcome, { readonly status: "failed" }> {
  return {
    status: "failed",
    code,
    reason,
    techRetryRecorded,
    ...(classification !== undefined ? { classification } : {}),
  };
}

type RecordedFailureClassification =
  | {
      readonly active: false;
      readonly outcome: Extract<
        DispatchRoleOutcome,
        { readonly status: "lease_inactive" }
      >;
    }
  | {
      readonly active: true;
      readonly techRetryRecorded: boolean;
      readonly classification: AgentHealthClassification | undefined;
    };

interface FailureClassificationContext {
  readonly options: CreateRoleDispatcherOptions;
  readonly request: DispatchRoleRequest;
  readonly resolvedTier: ModelTierConfig;
  readonly holderId: string;
  readonly nowMs: number;
  readonly failure: ClassifiableFailureInfo;
}

async function recordRetryAndClassifyFailure(
  params: FailureClassificationContext,
): Promise<RecordedFailureClassification> {
  const retryRecord = recordTechRetry(
    params.options,
    params.holderId,
    params.request.ticketId,
    params.nowMs,
  );
  if (!retryRecord.active) {
    return retryRecord;
  }
  const classification = await classifyFailureHealth(
    params.options,
    params.request,
    params.resolvedTier,
    params.failure,
  );
  return {
    active: true,
    techRetryRecorded: retryRecord.recorded,
    classification,
  };
}

function mapFallbackFailureToOutcome(
  fallbackResult: Extract<SubagentFallbackResult, { readonly ok: false }>,
  classification: AgentHealthClassification | undefined,
  techRetryRecorded: boolean,
): DispatchRoleOutcome {
  if (fallbackResult.status === "run_not_running") {
    return {
      status: "lease_inactive",
      runStatus: fallbackResult.runStatus,
      code:
        fallbackResult.runStatus === "paused"
          ? "run_paused"
          : "run_not_running",
      reason: fallbackResult.reason,
    };
  }
  if (fallbackResult.status === "budget_exceeded") {
    return {
      status: "budget_exhausted",
      code: "budget_exceeded",
      reason: `${fallbackResult.code}: ${fallbackResult.reason}`,
    };
  }
  return buildFailedRoleOutcome(
    fallbackResult.status,
    fallbackResult.reason,
    techRetryRecorded,
    classification,
  );
}

function buildExecuteFallbackOptions(params: {
  readonly options: CreateRoleDispatcherOptions;
  readonly transport: HerdrPatmatTransport;
  readonly request: DispatchRoleRequest;
  readonly secondaryTier: ModelTierConfig;
  readonly failure: Extract<DispatchSubagentResult, { readonly ok: false }>;
  readonly parentSession: ParentSessionContext | undefined;
  readonly nowMs: number;
  readonly mode: SubagentFallbackMode;
}): ExecuteSubagentTierFallbackOptions {
  const { options, request, parentSession } = params;
  const baseRef = request.fallbackBaseRef ?? options.fallbackBaseRef;
  return {
    controlPlane: options.controlPlane,
    expectedEpoch: options.expectedEpoch,
    runId: options.runId,
    ticketId: request.ticketId,
    role: request.role,
    seat: request.seatId,
    attempt: request.attempt,
    secondaryTier: params.secondaryTier,
    ...(parentSession?.afkArgs !== undefined
      ? { parentAfkArgs: parentSession.afkArgs }
      : {}),
    ...(parentSession?.reasoningBudget !== undefined
      ? { parentReasoningBudget: parentSession.reasoningBudget }
      : {}),
    workspaceDir: request.cwd,
    ...(baseRef !== undefined ? { baseRef } : {}),
    creatorPaneId: options.creatorPaneId ?? "",
    orphanedWriter: extractOrphanedWriterMeta(params.failure),
    baseEnv: options.baseEnv,
    timeouts: options.timeouts,
    transport: params.transport,
    ...buildCompletionGateFields(request),
    nowMs: params.nowMs,
    mode: params.mode,
  };
}

async function tryAutomaticHerdrFallback(params: {
  readonly options: CreateRoleDispatcherOptions;
  readonly transport: HerdrPatmatTransport;
  readonly request: DispatchRoleRequest;
  readonly pair: RoleTierPair;
  readonly primaryTier: ModelTierConfig;
  readonly failure: Extract<DispatchSubagentResult, { readonly ok: false }>;
  readonly classification: AgentHealthClassification | undefined;
  readonly parentSession: ParentSessionContext | undefined;
  readonly nowMs: number;
  readonly switchedTiers: Map<string, ModelTierLevel>;
  readonly techRetryRecorded: boolean;
}): Promise<DispatchRoleOutcome | undefined> {
  const policy = params.options.tierFallback;
  if (policy === undefined) {
    return undefined;
  }
  const secondaryTier = resolveModelTier(
    params.pair.secondary,
    params.options.config,
    { parentSession: params.parentSession },
  );
  const trigger: RoleDispatcherFallbackTrigger = {
    role: params.request.role,
    seatId: params.request.seatId,
    attempt: params.request.attempt,
    cwd: params.request.cwd,
    primaryTier: params.primaryTier,
    secondaryTier,
    failureStatus: params.failure.status,
    reason: params.failure.reason,
    ...(params.classification !== undefined
      ? { health: params.classification }
      : {}),
  };
  if (!shouldAttemptFallback(policy, trigger)) {
    return undefined;
  }
  const mode = await policy.buildMode(trigger);
  const fallbackResult = await executeSubagentTierFallback(
    buildExecuteFallbackOptions({
      options: params.options,
      transport: params.transport,
      request: params.request,
      secondaryTier,
      failure: params.failure,
      parentSession: params.parentSession,
      nowMs: params.nowMs,
      mode,
    }),
  );
  if (!fallbackResult.ok) {
    return mapFallbackFailureToOutcome(
      fallbackResult,
      params.classification,
      params.techRetryRecorded,
    );
  }
  params.switchedTiers.set(
    buildTierKey(params.request.role, params.request.seatId),
    "secondary",
  );
  return {
    status: "completed",
    mode: "herdr-patmat",
    tierUsed: "secondary",
    downgraded: true,
    fallbackMode: fallbackResult.mode,
    replyBody: fallbackResult.replyBody,
    ...(fallbackResult.paneId !== undefined
      ? { paneId: fallbackResult.paneId }
      : {}),
  };
}

function buildUnrecoveredHerdrFailure(
  failure: ClassifiableFailureInfo,
  classification: AgentHealthClassification | undefined,
  techRetryRecorded: boolean,
): DispatchRoleOutcome {
  if (classification?.status === "hard_exhausted") {
    return buildFailedRoleOutcome(
      classification.reason,
      classification.message,
      techRetryRecorded,
      classification,
    );
  }
  return buildFailedRoleOutcome(
    failure.status,
    failure.reason,
    techRetryRecorded,
    classification,
  );
}

function buildHerdrSpawnSpecForRequest(params: {
  readonly options: CreateRoleDispatcherOptions;
  readonly request: DispatchRoleRequest;
  readonly resolvedTier: ModelTierConfig;
  readonly parentSession: ParentSessionContext | undefined;
}) {
  const { options, request, resolvedTier, parentSession } = params;
  return buildRoleSpawnSpec({
    role: request.role,
    cli: resolvedTier.cli,
    model: resolvedTier.model,
    afkArgs: resolvedTier.afkArgs,
    reasoningBudget: resolvedTier.reasoningBudget,
    ...(parentSession?.afkArgs !== undefined
      ? { parentAfkArgs: parentSession.afkArgs }
      : {}),
    ...(parentSession?.reasoningBudget !== undefined
      ? { parentReasoningBudget: parentSession.reasoningBudget }
      : {}),
    cwd: request.cwd,
    creatorPaneId: options.creatorPaneId ?? "",
    taskTag: {
      runId: options.runId,
      ticketId: request.ticketId,
      attempt: request.attempt,
      seat: request.seatId,
    },
    baseEnv: options.baseEnv,
  });
}

async function executeHerdrRoleDispatch(params: {
  readonly options: CreateRoleDispatcherOptions;
  readonly matrix: CapabilityMatrixDeclaration;
  readonly request: DispatchRoleRequest;
  readonly pair: RoleTierPair;
  readonly tierLevel: ModelTierLevel;
  readonly resolvedTier: ModelTierConfig;
  readonly parentSession: ParentSessionContext | undefined;
  readonly holderId: string;
  readonly nowMs: number;
  readonly switchedTiers: Map<string, ModelTierLevel>;
}): Promise<DispatchRoleOutcome> {
  const { options, request, resolvedTier } = params;
  const transport = assertHerdrTransport(options);
  const spec = buildHerdrSpawnSpecForRequest({
    options,
    request,
    resolvedTier,
    parentSession: params.parentSession,
  });

  const dispatchRes = await dispatchSubagentInternal({
    spec,
    from: "coordinator",
    subject: request.subject,
    prompt: request.prompt,
    timeouts: options.timeouts,
    transport,
    ...buildCompletionGateFields(request),
  });
  if (dispatchRes.ok) {
    return {
      status: "completed",
      mode: "herdr-patmat",
      tierUsed: params.tierLevel,
      downgraded: false,
      replyBody: dispatchRes.replyBody,
      paneId: dispatchRes.handle.paneId,
    };
  }

  const recorded = await recordRetryAndClassifyFailure({
    options,
    request,
    resolvedTier,
    holderId: params.holderId,
    nowMs: params.nowMs,
    failure: dispatchRes,
  });
  if (!recorded.active) {
    return recorded.outcome;
  }

  if (
    params.tierLevel === "primary" &&
    params.matrix.capabilities.paneHardExhaustionTakeover
  ) {
    const fallbackOutcome = await tryAutomaticHerdrFallback({
      options,
      transport,
      request,
      pair: params.pair,
      primaryTier: resolvedTier,
      failure: dispatchRes,
      classification: recorded.classification,
      parentSession: params.parentSession,
      nowMs: params.nowMs,
      switchedTiers: params.switchedTiers,
      techRetryRecorded: recorded.techRetryRecorded,
    });
    if (fallbackOutcome !== undefined) {
      return fallbackOutcome;
    }
  }
  return buildUnrecoveredHerdrFailure(
    dispatchRes,
    recorded.classification,
    recorded.techRetryRecorded,
  );
}

async function buildNativeDispatchFailure(
  params: FailureClassificationContext,
): Promise<DispatchRoleOutcome> {
  const recorded = await recordRetryAndClassifyFailure(params);
  if (!recorded.active) {
    return recorded.outcome;
  }
  return buildFailedRoleOutcome(
    params.failure.status,
    params.failure.reason,
    recorded.techRetryRecorded,
    recorded.classification,
  );
}

async function executeNativeRoleDispatch(params: {
  readonly options: CreateRoleDispatcherOptions;
  readonly matrix: CapabilityMatrixDeclaration;
  readonly request: DispatchRoleRequest;
  readonly tierLevel: ModelTierLevel;
  readonly resolvedTier: ModelTierConfig;
  readonly holderId: string;
  readonly nowMs: number;
}): Promise<DispatchRoleOutcome> {
  const { options, matrix, request, resolvedTier } = params;
  const runner = assertNativeRunner(options);
  const nativeRes = await dispatchNativeSubagentInternal({
    matrix,
    role: request.role,
    model: resolvedTier.model,
    cwd: request.cwd,
    prompt: request.prompt,
    taskTag: {
      runId: options.runId,
      ticketId: request.ticketId,
      attempt: request.attempt,
      seat: request.seatId,
    },
    baseEnv: options.baseEnv,
    timeoutMs: options.timeouts.completionTimeoutMs,
    runner,
    ...(request.targetArtifactPath !== undefined
      ? { targetArtifactPath: request.targetArtifactPath }
      : {}),
  });
  if (!nativeRes.ok) {
    return buildNativeDispatchFailure({ ...params, failure: nativeRes });
  }
  return {
    status: "completed",
    mode: "host-native-subagent",
    tierUsed: params.tierLevel,
    downgraded: false,
    replyBody: nativeRes.output,
  };
}

interface DispatcherRuntimeState {
  readonly options: CreateRoleDispatcherOptions;
  readonly capabilityMatrix: CapabilityMatrixDeclaration;
  readonly switchedTiers: Map<string, ModelTierLevel>;
  readonly holderId: string;
}

function resolveDispatcherActiveTier(
  state: DispatcherRuntimeState,
  role: RoleName,
  seatId: string,
): ModelTierLevel {
  const switched = state.switchedTiers.get(buildTierKey(role, seatId));
  if (switched !== undefined) {
    return switched;
  }
  if (state.options.resolveActiveTier !== undefined) {
    return state.options.resolveActiveTier({ role, seatId });
  }
  const configured = state.options.activeTiers?.[role];
  return configured !== undefined ? configured : "primary";
}

function resolveDispatcherRequiredSeats(
  state: DispatcherRuntimeState,
  configOverride?: LinearModeConfig,
  parentSessionOverride?: ParentSessionContext,
): readonly RequiredSeatSpec[] {
  const cfg = configOverride ?? state.options.config;
  const parentSession = parentSessionOverride ?? state.options.parentSession;
  const seats: RequiredSeatSpec[] = [];
  for (const descriptor of listRolePairs(cfg.roles)) {
    if (
      (descriptor.role !== "Reviewer" && descriptor.role !== "Verifier") ||
      descriptor.seatId === undefined
    ) {
      continue;
    }
    const tierLevel = resolveDispatcherActiveTier(
      state,
      descriptor.role,
      descriptor.seatId,
    );
    const active = resolveModelTier(descriptor.pair[tierLevel], cfg, {
      parentSession,
    });
    seats.push({
      seatId: descriptor.seatId,
      role: descriptor.role,
      model: active.model,
      cli: active.cli,
    });
  }
  return seats;
}

function reserveDispatcherSpawn(
  state: DispatcherRuntimeState,
  ticketId: string,
  nowMs: number,
): DispatchRoleOutcome | undefined {
  const reserve = state.options.controlPlane
    .lease(state.options.expectedEpoch, state.holderId)
    .reserveSpawn(ticketId, { mode: "reserve", nowMs });
  if (!reserve.active) {
    return {
      status: "lease_inactive",
      runStatus: reserve.status,
      code: reserve.code,
      reason: reserve.reason,
    };
  }
  if (!reserve.allowed) {
    return {
      status: "budget_exhausted",
      code: "budget_exceeded",
      reason: `${reserve.code}: ${reserve.message}`,
    };
  }
  return undefined;
}

async function dispatchRoleWithState(
  state: DispatcherRuntimeState,
  request: DispatchRoleRequest,
): Promise<DispatchRoleOutcome> {
  const pair = findRolePair(state.options.config, request.role, request.seatId);
  if (pair === undefined) {
    return {
      status: "failed",
      code: "missing_panel_seat",
      reason: `Configured ${request.role} seat "${request.seatId}" was not found in role config`,
      techRetryRecorded: false,
    };
  }

  const nowMs = request.nowMs ?? state.options.nowMs?.() ?? Date.now();
  const blocked = reserveDispatcherSpawn(state, request.ticketId, nowMs);
  if (blocked !== undefined) {
    return blocked;
  }

  const tierLevel = resolveDispatcherActiveTier(
    state,
    request.role,
    request.seatId,
  );
  const parentSession = request.parentSession ?? state.options.parentSession;
  const resolvedTier = resolveModelTier(pair[tierLevel], state.options.config, {
    parentSession,
  });

  if (state.capabilityMatrix.transportMode === "host-native-subagent") {
    return executeNativeRoleDispatch({
      options: state.options,
      matrix: state.capabilityMatrix,
      request,
      tierLevel,
      resolvedTier,
      holderId: state.holderId,
      nowMs,
    });
  }
  return executeHerdrRoleDispatch({
    options: state.options,
    matrix: state.capabilityMatrix,
    request,
    pair,
    tierLevel,
    resolvedTier,
    parentSession,
    holderId: state.holderId,
    nowMs,
    switchedTiers: state.switchedTiers,
  });
}

export function createRoleDispatcher(
  options: CreateRoleDispatcherOptions,
): RoleDispatcher {
  const capabilityMatrix = resolveDispatcherCapabilityMatrix(options);
  assertDispatcherAdapters(options, capabilityMatrix);
  const state: DispatcherRuntimeState = {
    options,
    capabilityMatrix,
    switchedTiers: new Map(),
    holderId: options.holderId ?? "role-dispatcher",
  };
  return {
    mode: capabilityMatrix.transportMode,
    capabilityMatrix,
    dispatchRole: (request) => dispatchRoleWithState(state, request),
    getActiveTier: (role, seatId) =>
      resolveDispatcherActiveTier(state, role, seatId),
    resolveRequiredSeats: (configOverride, parentSessionOverride) =>
      resolveDispatcherRequiredSeats(
        state,
        configOverride,
        parentSessionOverride,
      ),
  };
}
