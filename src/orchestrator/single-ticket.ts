import { isAbsolute, join } from "node:path";
import {
  buildRoleSpawnSpec,
  type DispatchSubagentResult,
  type DispatchTimeouts,
  dispatchSubagent,
  type HerdrPatmatTransport,
} from "../dispatch/herdr-patmat.ts";
import {
  type CapabilityMatrixDeclaration,
  dispatchNativeSubagent,
  evaluateAutoMergeEligibility,
  type NativeSubagentRunner,
  resolveCapabilityMatrixFromContext,
  type TransportCapabilityContext,
} from "../dispatch/native-fallback.ts";
import {
  isNonEmptyString,
  isPlainRecord,
  isValidGitSha,
} from "../domain/guards.ts";
import type {
  LinearModeConfig,
  ModelTierConfig,
  ParentSessionContext,
  PlaybookKind,
  ReasoningBudget,
  RedLineCategory,
  RoleName,
  RoleTierPair,
} from "../domain/types.ts";
import {
  type CiGateConfig,
  type CircuitBreakerSignal,
  type ExecuteMergeGateResult,
  executeMergeGate,
  type MergeGateRemoteAdapter,
  type PostMergeCleanupExecutor,
  type ReconcileRemoteMergeResult,
  type RegisteredWorktree,
  reconcileRemoteMerge,
  runSafePostMergeCleanup,
  type SafePostMergeCleanupResult,
} from "../gate/merge-gate.ts";
import {
  type AbsoluteHumanRule,
  type ChangesetFile,
  evaluateRedLines,
  type FileChangeStatus,
  type SpecRedLineAuthorization,
} from "../gate/redline.ts";
import {
  evaluateRoundLedger,
  finalizeReviewRound,
  formatRedactedPrComment,
  loadRunLedger,
  openReviewRound,
  type RequiredSeatSpec,
  recordSeatVerdict,
  type ReviewRoundContract,
} from "../ledger/ledger.ts";
import {
  type InvestigationArtifactEvidence,
  type InvestigationClosureResult,
  type OptionalModeRequest,
  type PersistedPlaybookDecision,
  routeTicketPlaybook,
  validateInvestigationClosure,
} from "../playbook/router.ts";
import type { FrozenRunSnapshot } from "../preflight/gate.ts";
import {
  executeSubagentTierFallback,
  type SubagentFallbackMode,
} from "../resilience/handoff.ts";
import {
  type AgentHealthClassification,
  type AgentHealthObservation,
  classifyAgentHealth,
} from "../resilience/health.ts";
import type { SerializedVerificationLock } from "./parallel.ts";
import {
  type ConvergenceAwaitingRoundState,
  type ConvergenceNeedsFixState,
  type ConvergenceNeedsPremiseAttackState,
  createConvergenceState,
  planRoundDispatches,
  type PremiseAttackInput,
  type ReviewerDispatchSpec,
  recordPremiseAttack,
  recordRoundEvaluation,
  startFixAttempt,
  type VerifierCheckoutState,
  type VerifierDispatchSpec,
  validateVerifierCheckout,
} from "../review/convergence.ts";
import type {
  InactiveRunResult,
  InactiveRunStatus,
  ModelTierLevel,
  RunCheckpoint,
  RunControlPlane,
  RunStatus,
} from "../state/checkpoint.ts";
import type {
  ExecuteExternalWriteResult,
  RemoteArtifactRef,
} from "../state/intents.ts";

const UB_MODE_QUALITY_TOOLS = ["crapper", "dryer", "mutator"] as const;
export type UbModeQualityTool = (typeof UB_MODE_QUALITY_TOOLS)[number];

const TOOL_GUIDANCE: Readonly<
  Record<UbModeQualityTool, { readonly run: string; readonly fallback: string }>
> = {
  crapper: {
    run: "Run crapper --threshold 10 on touched modules and reduce any function above CRAP 10",
    fallback:
      "crapper unavailable: apply principle fallback by keeping functions small, flat, and branch-tested",
  },
  dryer: {
    run: "Run dryer --threshold 0.8 on src and eliminate duplicated logic",
    fallback:
      "dryer unavailable: apply principle fallback by auditing and factoring duplicated logic manually",
  },
  mutator: {
    run: "Run mutator on touched modules to cover uncovered lines, kill survivors, and delete dead code",
    fallback:
      "mutator unavailable: apply principle fallback by reviewing boundary conditions and behavioral assertions",
  },
};

export interface UbModeToolProbe {
  isInstalled(tool: UbModeQualityTool): boolean;
}

export interface UbModeToolResolution {
  readonly tool: UbModeQualityTool;
  readonly installed: boolean;
  readonly mode: "run_tool" | "principle_fallback";
  readonly guidance: string;
  readonly triggerCircuitBreaker: false;
}

export interface UbModeDisciplineContext {
  readonly precedence: readonly ["repo_explicit_standards", "ub_mode_baseline"];
  readonly repoExplicitStandards: readonly string[];
  readonly phases: readonly [
    "first_make_it_work",
    "then_make_it_right",
    "follow_practice",
  ];
  readonly tools: readonly UbModeToolResolution[];
  readonly requireUnslop: true;
  readonly requireRedundantCommentCleanup: true;
  readonly requireActionReasonLog: true;
  readonly landingPolicy: "branch_pr_merge_gate_only";
  readonly forbidDirectDefaultBranchPush: true;
  readonly triggerCircuitBreakerOnMissingTools: false;
}

export interface ActionLogEntry {
  readonly timestamp: string;
  readonly phase: string;
  readonly actor: string;
  readonly action: string;
  readonly reason: string;
}

export interface ResearcherReport {
  readonly researchNotesPath: string;
  readonly interfaceDesignSummary: string;
  readonly hasCodeChanges: boolean;
  readonly artifacts: readonly InvestigationArtifactEvidence[];
  readonly evidenceMapping: Readonly<Record<string, readonly string[]>>;
}

export type RedLineChangeset = readonly ChangesetFile[];

export interface ImplementerSubmission {
  readonly headBranch: string;
  readonly headSha: string;
  readonly changeset: RedLineChangeset;
  readonly unslopCompleted: boolean;
  readonly redundantCommentsCleaned: boolean;
  readonly actionLog: readonly {
    readonly action: string;
    readonly reason: string;
  }[];
  readonly premiseAttacks: readonly PremiseAttackInput[];
}

export interface SingleTicketRemoteAdapter extends MergeGateRemoteAdapter {
  createPullRequest(input: {
    readonly ticketId: string;
    readonly title: string;
    readonly body: string;
    readonly headBranch: string;
    readonly headSha: string;
    readonly baseBranch: string;
    readonly baseSha: string;
    readonly idempotencyKey: string;
  }):
    | Promise<{
        readonly prNumber: number;
        readonly headSha: string;
        readonly url?: string;
      }>
    | {
        readonly prNumber: number;
        readonly headSha: string;
        readonly url?: string;
      };
  updatePullRequestHead(input: {
    readonly prNumber: number;
    readonly headBranch: string;
    readonly headSha: string;
  }): Promise<void> | void;
  commentPullRequest(prNumber: number, body: string): Promise<void> | void;
  closeTicketIssue?(input: {
    readonly ticketId: string;
    readonly reason: string;
    readonly artifactIds: readonly string[];
  }): Promise<void> | void;
}

export interface SingleTicketWorkspaceAdapter {
  readonly repoDir: string;
  prepareTicketWorktree(input: {
    readonly runId: string;
    readonly ticketId: string;
    readonly baseBranch: string;
  }):
    | Promise<{
        readonly worktreePath: string;
        readonly branchName: string;
        readonly registeredWorktree: RegisteredWorktree;
      }>
    | {
        readonly worktreePath: string;
        readonly branchName: string;
        readonly registeredWorktree: RegisteredWorktree;
      };
  prepareVerifierCheckout(input: {
    readonly runId: string;
    readonly ticketId: string;
    readonly round: number;
    readonly seatId: string;
    readonly headSha: string;
  }):
    | Promise<{
        readonly cwd: string;
        readonly checkoutState: VerifierCheckoutState;
      }>
    | {
        readonly cwd: string;
        readonly checkoutState: VerifierCheckoutState;
      };
  verifyArtifactExists?(artifactPath: string): boolean;
  readonly cleanupExecutor: PostMergeCleanupExecutor;
}

export interface SingleTicketInput {
  readonly ticketId: string;
  readonly title: string;
  readonly body: string;
  readonly labels?: readonly string[];
  readonly acceptanceCriteria: readonly string[];
  readonly explicitPlaybook?: PlaybookKind;
  readonly nonCodeInvestigation?: boolean;
  readonly optionalModeRequest?: OptionalModeRequest;
  readonly specAuthorization?: SpecRedLineAuthorization;
  readonly absoluteHumanRules?: readonly AbsoluteHumanRule[];
}

export type ActiveTierResolver = (input: {
  readonly role: RoleName;
  readonly seatId?: string;
}) => ModelTierLevel;

export interface SubagentHealthObservationContext {
  readonly role: RoleName;
  readonly seat: string;
  readonly attempt: number;
  readonly cwd: string;
  readonly tier: ModelTierConfig;
  readonly failure: Extract<DispatchSubagentResult, { readonly ok: false }>;
}

export type SubagentHealthObserver = (
  context: SubagentHealthObservationContext,
) =>
  | AgentHealthObservation
  | undefined
  | Promise<AgentHealthObservation | undefined>;

export interface SubagentTierFallbackTrigger {
  readonly role: RoleName;
  readonly seat: string;
  readonly attempt: number;
  readonly cwd: string;
  readonly primaryTier: ModelTierConfig;
  readonly secondaryTier: ModelTierConfig;
  readonly failure: Extract<DispatchSubagentResult, { readonly ok: false }>;
  readonly health?: AgentHealthClassification;
}

export interface SubagentTierFallbackHandler {
  readonly shouldFallback?: (trigger: SubagentTierFallbackTrigger) => boolean;
  readonly buildMode: (
    trigger: SubagentTierFallbackTrigger,
  ) => SubagentFallbackMode | Promise<SubagentFallbackMode>;
}

export type SingleTicketTransportContext = TransportCapabilityContext;

export interface SingleTicketNativeFallbackOptions {
  readonly matrix?: CapabilityMatrixDeclaration;
  readonly transportContext?: SingleTicketTransportContext;
  readonly runner: NativeSubagentRunner;
}

interface RunSingleTicketLoopBaseOptions {
  readonly snapshot: FrozenRunSnapshot;
  readonly config: LinearModeConfig;
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly creatorPaneId: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly ticket: SingleTicketInput;
  readonly ci: CiGateConfig;
  readonly timeouts: DispatchTimeouts;
  readonly remote: SingleTicketRemoteAdapter;
  readonly workspace: SingleTicketWorkspaceAdapter;
  readonly toolProbe: UbModeToolProbe;
  readonly repoExplicitStandards?: readonly string[];
  readonly circuitBreakers?: readonly CircuitBreakerSignal[];
  readonly activeTiers?: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
  readonly resolveActiveTier?: ActiveTierResolver;
  readonly parentSession?: ParentSessionContext;
  readonly tierFallback?: SubagentTierFallbackHandler;
  readonly observeSubagentHealth?: SubagentHealthObserver;
  readonly verificationLock?: SerializedVerificationLock;
  readonly transportContext?: SingleTicketTransportContext;
  readonly resolveChangeset?: (params: {
    readonly headSha: string;
    readonly round: number;
    readonly reported: RedLineChangeset;
  }) => Promise<RedLineChangeset> | RedLineChangeset;
  readonly policyVersion?: string;
  readonly targetBaseBranch?: string;
  readonly targetBaseSha?: string;
  readonly nowMs?: () => number;
  readonly cleanupMaxAttempts?: number;
  readonly reconcileMaxPolls?: number;
  readonly reconcilePollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type RunSingleTicketLoopOptions = RunSingleTicketLoopBaseOptions &
  (
    | {
        readonly transport: HerdrPatmatTransport;
        readonly nativeFallback?: undefined;
      }
    | {
        readonly nativeFallback: SingleTicketNativeFallbackOptions;
        readonly transport?: HerdrPatmatTransport;
      }
  );

interface SingleTicketHaltedResultBase {
  readonly ticketId: string;
  readonly reason: string;
  readonly playbook?: PlaybookKind;
  readonly playbookDecision?: PersistedPlaybookDecision;
  readonly ubModeDiscipline?: UbModeDisciplineContext;
  readonly prCreated: boolean;
  readonly prNumber?: number;
  readonly roundsExecuted: number;
  readonly fixRoundsUsed: number;
  readonly unlockDownstream: false;
  readonly routeToHumanQueue: false;
  readonly actionLog: readonly ActionLogEntry[];
}

export type SingleTicketLoopResult =
  | (SingleTicketHaltedResultBase & {
      readonly status: "paused";
      readonly runStatus: "paused";
      readonly code: "run_paused";
    })
  | (SingleTicketHaltedResultBase & {
      readonly status: "stopped";
      readonly runStatus: "completed" | "failed";
      readonly code: "run_not_running";
    })
  | {
      readonly status: "closed_investigation";
      readonly ticketId: string;
      readonly playbook: "investigation";
      readonly playbookDecision: PersistedPlaybookDecision;
      readonly prCreated: false;
      readonly closure: Extract<InvestigationClosureResult, { readonly ok: true }>;
      readonly unlockDownstream: true;
      readonly actionLog: readonly ActionLogEntry[];
    }
  | {
      readonly status: "merged";
      readonly ticketId: string;
      readonly playbook: PlaybookKind;
      readonly playbookDecision: PersistedPlaybookDecision;
      readonly ubModeDiscipline: UbModeDisciplineContext;
      readonly prCreated: true;
      readonly prNumber: number;
      readonly headBranch: string;
      readonly headSha: string;
      readonly landedSha: string;
      readonly roundsExecuted: number;
      readonly fixRoundsUsed: number;
      readonly mergeResult: ExecuteMergeGateResult;
      readonly reconciliation: ReconcileRemoteMergeResult;
      readonly cleanup: SafePostMergeCleanupResult;
      readonly unlockDownstream: true;
      readonly actionLog: readonly ActionLogEntry[];
    }
  | {
      readonly status: "candidate_pr_ready";
      readonly ticketId: string;
      readonly playbook: PlaybookKind;
      readonly playbookDecision: PersistedPlaybookDecision;
      readonly ubModeDiscipline: UbModeDisciplineContext;
      readonly prCreated: true;
      readonly prNumber: number;
      readonly headBranch: string;
      readonly headSha: string;
      readonly roundsExecuted: number;
      readonly fixRoundsUsed: number;
      readonly unlockDownstream: false;
      readonly routeToHumanQueue: true;
      readonly actionLog: readonly ActionLogEntry[];
    }
  | {
      readonly status: "circuit_breaker";
      readonly scope: "ticket";
      readonly ticketId: string;
      readonly code: string;
      readonly reason: string;
      readonly playbook?: PlaybookKind;
      readonly playbookDecision?: PersistedPlaybookDecision;
      readonly ubModeDiscipline?: UbModeDisciplineContext;
      readonly prCreated: boolean;
      readonly prNumber?: number;
      readonly roundsExecuted: number;
      readonly fixRoundsUsed: number;
      readonly unlockDownstream: false;
      readonly routeToHumanQueue: true;
      readonly actionLog: readonly ActionLogEntry[];
    }
  | {
      readonly status: "merge_blocked";
      readonly ticketId: string;
      readonly playbook: PlaybookKind;
      readonly playbookDecision: PersistedPlaybookDecision;
      readonly ubModeDiscipline: UbModeDisciplineContext;
      readonly prCreated: true;
      readonly prNumber: number;
      readonly headSha: string;
      readonly reason: string;
      readonly mergeResult?: ExecuteMergeGateResult;
      readonly reconciliation?: ReconcileRemoteMergeResult;
      readonly unlockDownstream: false;
      readonly routeToHumanQueue: true;
      readonly actionLog: readonly ActionLogEntry[];
    };

type CreatePrRemoteRef = Extract<
  RemoteArtifactRef,
  { readonly kind: "create_pr" }
>;

interface LoopContext {
  readonly options: RunSingleTicketLoopOptions;
  readonly runId: string;
  readonly policyVersion: string;
  readonly targetBaseBranch: string;
  readonly targetBaseSha: string;
  readonly nativeMatrix?: CapabilityMatrixDeclaration;
  readonly actionLog: ActionLogEntry[];
  readonly switchedTiers: Map<string, ModelTierLevel>;
  readonly log: (
    phase: string,
    actor: string,
    action: string,
    reason: string,
  ) => void;
  readonly nowMs: () => number;
}

export function buildUbModeDisciplineContext(options: {
  readonly repoExplicitStandards?: readonly string[];
  readonly toolProbe: UbModeToolProbe;
}): UbModeDisciplineContext {
  const standards = options.repoExplicitStandards
    ? options.repoExplicitStandards.filter((entry) => isNonEmptyString(entry))
    : [];
  const tools: UbModeToolResolution[] = UB_MODE_QUALITY_TOOLS.map((tool) => {
    const installed = options.toolProbe.isInstalled(tool);
    return {
      tool,
      installed,
      mode: installed ? "run_tool" : "principle_fallback",
      guidance: installed
        ? TOOL_GUIDANCE[tool].run
        : TOOL_GUIDANCE[tool].fallback,
      triggerCircuitBreaker: false,
    };
  });

  return {
    precedence: ["repo_explicit_standards", "ub_mode_baseline"],
    repoExplicitStandards: standards,
    phases: ["first_make_it_work", "then_make_it_right", "follow_practice"],
    tools,
    requireUnslop: true,
    requireRedundantCommentCleanup: true,
    requireActionReasonLog: true,
    landingPolicy: "branch_pr_merge_gate_only",
    forbidDirectDefaultBranchPush: true,
    triggerCircuitBreakerOnMissingTools: false,
  };
}

function resolveNativeCapabilityMatrix(
  options: RunSingleTicketLoopOptions,
): CapabilityMatrixDeclaration | undefined {
  const nativeFallback = options.nativeFallback;
  if (nativeFallback === undefined) {
    return undefined;
  }
  if (nativeFallback.matrix !== undefined) {
    return nativeFallback.matrix;
  }
  const transportContext =
    nativeFallback.transportContext ?? options.transportContext;
  if (
    transportContext === undefined &&
    options.snapshot.capabilityMatrix !== undefined
  ) {
    return options.snapshot.capabilityMatrix;
  }
  return resolveCapabilityMatrixFromContext(
    transportContext ?? {},
    options.baseEnv,
  );
}

function createLoopContext(options: RunSingleTicketLoopOptions): LoopContext {
  const actionLog: ActionLogEntry[] = [];
  const nativeMatrix = resolveNativeCapabilityMatrix(options);
  return {
    options,
    runId: options.controlPlane.inspect.paths.runId,
    policyVersion:
      options.policyVersion !== undefined
        ? options.policyVersion
        : options.snapshot.snapshotHash,
    targetBaseBranch:
      options.targetBaseBranch !== undefined
        ? options.targetBaseBranch
        : options.snapshot.baseBranch,
    targetBaseSha:
      options.targetBaseSha !== undefined
        ? options.targetBaseSha
        : options.snapshot.baseSha,
    ...(nativeMatrix !== undefined ? { nativeMatrix } : {}),
    actionLog,
    switchedTiers: new Map(),
    log(phase, actor, action, reason) {
      actionLog.push({
        timestamp: options.controlPlane.inspect.now(),
        phase,
        actor,
        action,
        reason,
      });
    },
    nowMs: options.nowMs !== undefined ? options.nowMs : () => Date.now(),
  };
}

function assertInvariant(
  condition: boolean,
  message: string,
): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

interface RunHaltFailure {
  readonly ok: false;
  readonly halted: true;
  readonly runStatus: Exclude<RunStatus, "running">;
  readonly code: "run_paused" | "run_not_running";
  readonly reason: string;
}

type StepFailure =
  | RunHaltFailure
  | {
      readonly ok: false;
      readonly halted?: false;
      readonly code: string;
      readonly reason: string;
    };

interface FailureContextDetails {
  readonly decision?: PersistedPlaybookDecision;
  readonly discipline?: UbModeDisciplineContext;
  readonly prNumber?: number;
  readonly roundsExecuted: number;
  readonly fixRoundsUsed: number;
}

function buildOptionalResultMetadata(details: {
  readonly decision?: PersistedPlaybookDecision;
  readonly discipline?: UbModeDisciplineContext;
  readonly prNumber?: number;
}) {
  const prCreated = details.prNumber !== undefined;
  return {
    ...(details.decision !== undefined
      ? {
          playbook: details.decision.playbook,
          playbookDecision: details.decision,
        }
      : {}),
    ...(details.discipline !== undefined
      ? { ubModeDiscipline: details.discipline }
      : {}),
    prCreated,
    ...(prCreated ? { prNumber: details.prNumber } : {}),
  };
}

function buildHaltedResult(
  ctx: LoopContext,
  halt: RunHaltFailure,
  details: FailureContextDetails,
): Extract<SingleTicketLoopResult, { readonly status: "paused" | "stopped" }> {
  ctx.log("run_control", "Coordinator", halt.code, halt.reason);
  const shared: SingleTicketHaltedResultBase = {
    ticketId: ctx.options.ticket.ticketId,
    reason: halt.reason,
    ...buildOptionalResultMetadata(details),
    roundsExecuted: details.roundsExecuted,
    fixRoundsUsed: details.fixRoundsUsed,
    unlockDownstream: false,
    routeToHumanQueue: false,
    actionLog: [...ctx.actionLog],
  };
  if (halt.runStatus === "paused") {
    return {
      ...shared,
      status: "paused",
      runStatus: "paused",
      code: "run_paused",
    };
  }
  return {
    ...shared,
    status: "stopped",
    runStatus: halt.runStatus,
    code: "run_not_running",
  };
}

function buildBreaker(
  ctx: LoopContext,
  details: FailureContextDetails & {
    readonly code: string;
    readonly reason: string;
  },
): Extract<SingleTicketLoopResult, { readonly status: "circuit_breaker" }> {
  ctx.log("circuit_breaker", "Coordinator", details.code, details.reason);
  return {
    status: "circuit_breaker",
    scope: "ticket",
    ticketId: ctx.options.ticket.ticketId,
    code: details.code,
    reason: details.reason,
    ...buildOptionalResultMetadata(details),
    roundsExecuted: details.roundsExecuted,
    fixRoundsUsed: details.fixRoundsUsed,
    unlockDownstream: false,
    routeToHumanQueue: true,
    actionLog: [...ctx.actionLog],
  };
}

function buildStepFailureResult(
  ctx: LoopContext,
  failure: StepFailure,
  details: FailureContextDetails,
): SingleTicketLoopResult {
  if (failure.halted === true) {
    return buildHaltedResult(ctx, failure, details);
  }
  return buildBreaker(ctx, {
    code: failure.code,
    reason: failure.reason,
    ...details,
  });
}

function buildPrePrFailure(
  ctx: LoopContext,
  failure: StepFailure,
  extra?: {
    readonly decision?: PersistedPlaybookDecision;
    readonly discipline?: UbModeDisciplineContext;
  },
): SingleTicketLoopResult {
  return buildStepFailureResult(ctx, failure, {
    ...(extra?.decision !== undefined ? { decision: extra.decision } : {}),
    ...(extra?.discipline !== undefined ? { discipline: extra.discipline } : {}),
    roundsExecuted: 0,
    fixRoundsUsed: 0,
  });
}

function buildPrePrBreaker(
  ctx: LoopContext,
  code: string,
  reason: string,
  extra?: {
    readonly decision?: PersistedPlaybookDecision;
    readonly discipline?: UbModeDisciplineContext;
  },
): Extract<SingleTicketLoopResult, { readonly status: "circuit_breaker" }> {
  return buildBreaker(ctx, {
    code,
    reason,
    ...(extra?.decision !== undefined ? { decision: extra.decision } : {}),
    ...(extra?.discipline !== undefined ? { discipline: extra.discipline } : {}),
    roundsExecuted: 0,
    fixRoundsUsed: 0,
  });
}

function buildPostPrFailure(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  failure: StepFailure,
  counts: { readonly roundsExecuted: number; readonly fixRoundsUsed: number },
): SingleTicketLoopResult {
  return buildStepFailureResult(ctx, failure, {
    decision: params.decision,
    discipline: params.discipline,
    prNumber: params.prNumber,
    roundsExecuted: counts.roundsExecuted,
    fixRoundsUsed: counts.fixRoundsUsed,
  });
}

function buildPostPrBreaker(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  code: string,
  reason: string,
  counts: { readonly roundsExecuted: number; readonly fixRoundsUsed: number },
): Extract<SingleTicketLoopResult, { readonly status: "circuit_breaker" }> {
  return buildBreaker(ctx, {
    code,
    reason,
    decision: params.decision,
    discipline: params.discipline,
    prNumber: params.prNumber,
    roundsExecuted: counts.roundsExecuted,
    fixRoundsUsed: counts.fixRoundsUsed,
  });
}

const FILE_CHANGE_STATUS_MAP: ReadonlyMap<string, FileChangeStatus> = new Map([
  ["added", "added"],
  ["modified", "modified"],
  ["deleted", "deleted"],
  ["renamed", "renamed"],
]);

const RED_LINE_CATEGORY_MAP: ReadonlyMap<string, RedLineCategory> = new Map([
  ["auth_permissions_secrets", "auth_permissions_secrets"],
  ["destructive_db_migration", "destructive_db_migration"],
  ["production_deploy_pipeline", "production_deploy_pipeline"],
  ["breaking_external_api", "breaking_external_api"],
  ["new_paid_dependency", "new_paid_dependency"],
]);

function parseJsonRecord(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseTypedArray<T>(
  raw: unknown,
  parseItem: (entry: unknown) => T | undefined,
): readonly T[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const items: T[] = [];
  for (const entry of raw) {
    const parsed = parseItem(entry);
    if (parsed === undefined) {
      return undefined;
    }
    items.push(parsed);
  }
  return items;
}

function parseString(raw: unknown): string | undefined {
  return typeof raw === "string" ? raw : undefined;
}

function parseStringArray(raw: unknown): readonly string[] | undefined {
  return parseTypedArray(raw, parseString);
}

function parseOptionalWith<T>(
  raw: unknown,
  parser: (value: unknown) => T | undefined,
): { readonly ok: true; readonly value?: T } | { readonly ok: false } {
  if (raw === undefined) {
    return { ok: true };
  }
  const parsed = parser(raw);
  return parsed !== undefined ? { ok: true, value: parsed } : { ok: false };
}

function parseInvestigationArtifact(
  raw: unknown,
): InvestigationArtifactEvidence | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const verifiableRefs = parseStringArray(raw.verifiableRefs);
  if (
    typeof raw.id !== "string" ||
    typeof raw.path !== "string" ||
    typeof raw.summary !== "string" ||
    verifiableRefs === undefined
  ) {
    return undefined;
  }
  return {
    id: raw.id,
    path: raw.path,
    summary: raw.summary,
    verifiableRefs,
  };
}

function parseEvidenceMapping(
  raw: unknown,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const mapping: Record<string, readonly string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    const refs = parseStringArray(value);
    if (refs === undefined) {
      return undefined;
    }
    mapping[key] = refs;
  }
  return mapping;
}

function parseResearcherReport(raw: string): ResearcherReport | undefined {
  const obj = parseJsonRecord(raw);
  if (
    !obj ||
    !isNonEmptyString(obj.researchNotesPath) ||
    !isNonEmptyString(obj.interfaceDesignSummary)
  ) {
    return undefined;
  }
  const artifacts = parseOptionalWith(obj.artifacts, (value) =>
    parseTypedArray(value, parseInvestigationArtifact),
  );
  const evidenceMapping = parseOptionalWith(
    obj.evidenceMapping,
    parseEvidenceMapping,
  );
  if (!artifacts.ok || !evidenceMapping.ok) {
    return undefined;
  }
  return {
    researchNotesPath: obj.researchNotesPath,
    interfaceDesignSummary: obj.interfaceDesignSummary,
    hasCodeChanges: obj.hasCodeChanges === true,
    artifacts: artifacts.value !== undefined ? artifacts.value : [],
    evidenceMapping:
      evidenceMapping.value !== undefined ? evidenceMapping.value : {},
  };
}

function parseRedLineCategory(raw: unknown): RedLineCategory | undefined {
  return typeof raw === "string" ? RED_LINE_CATEGORY_MAP.get(raw) : undefined;
}

function parseRedLineCategories(
  raw: unknown,
): readonly RedLineCategory[] | undefined {
  return parseTypedArray(raw, parseRedLineCategory);
}

function parseChangesetFileStrings(
  raw: Record<string, unknown>,
): { readonly oldPath?: string; readonly diffContent?: string } | undefined {
  const oldPath = parseOptionalWith(raw.oldPath, parseString);
  const diffContent = parseOptionalWith(raw.diffContent, parseString);
  if (!oldPath.ok || !diffContent.ok) {
    return undefined;
  }
  return {
    ...(oldPath.value !== undefined ? { oldPath: oldPath.value } : {}),
    ...(diffContent.value !== undefined ? { diffContent: diffContent.value } : {}),
  };
}

function parseChangesetFileRules(
  raw: Record<string, unknown>,
):
  | {
      readonly declaredCategories?: readonly RedLineCategory[];
      readonly matchedCustomRules?: readonly string[];
    }
  | undefined {
  const declared = parseOptionalWith(raw.declaredCategories, parseRedLineCategories);
  const custom = parseOptionalWith(raw.matchedCustomRules, parseStringArray);
  if (!declared.ok || !custom.ok) {
    return undefined;
  }
  return {
    ...(declared.value !== undefined ? { declaredCategories: declared.value } : {}),
    ...(custom.value !== undefined ? { matchedCustomRules: custom.value } : {}),
  };
}

function parseChangesetFile(raw: unknown): ChangesetFile | undefined {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.path)) {
    return undefined;
  }
  const status =
    typeof raw.status === "string"
      ? FILE_CHANGE_STATUS_MAP.get(raw.status)
      : undefined;
  const strings = parseChangesetFileStrings(raw);
  const rules = parseChangesetFileRules(raw);
  if (status === undefined || strings === undefined || rules === undefined) {
    return undefined;
  }
  return {
    status,
    path: raw.path,
    ...strings,
    ...rules,
  };
}

function parseActionLogEntry(
  raw: unknown,
): { readonly action: string; readonly reason: string } | undefined {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.action) ||
    !isNonEmptyString(raw.reason)
  ) {
    return undefined;
  }
  return { action: raw.action, reason: raw.reason };
}

function parsePremiseAttackRequiredFields(
  raw: Record<string, unknown>,
):
  | {
      readonly gate: string;
      readonly premise: string;
      readonly premiseStatement: string;
      readonly removalAction: string;
      readonly recordedAt: string;
    }
  | undefined {
  if (
    typeof raw.gate !== "string" ||
    typeof raw.premise !== "string" ||
    typeof raw.premiseStatement !== "string" ||
    typeof raw.removalAction !== "string" ||
    typeof raw.recordedAt !== "string"
  ) {
    return undefined;
  }
  return {
    gate: raw.gate,
    premise: raw.premise,
    premiseStatement: raw.premiseStatement,
    removalAction: raw.removalAction,
    recordedAt: raw.recordedAt,
  };
}

function parsePremiseAttackInput(raw: unknown): PremiseAttackInput | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const core = parsePremiseAttackRequiredFields(raw);
  const actors = parseOptionalWith(raw.imbalanceActors, parseStringArray);
  if (core === undefined || !actors.ok) {
    return undefined;
  }
  return {
    ...core,
    ...(actors.value !== undefined ? { imbalanceActors: actors.value } : {}),
  };
}

function parseImplementerScalars(
  obj: Record<string, unknown>,
):
  | {
      readonly headBranch: string;
      readonly headSha: string;
      readonly unslopCompleted: boolean;
      readonly redundantCommentsCleaned: boolean;
    }
  | undefined {
  if (
    !isNonEmptyString(obj.headBranch) ||
    !isNonEmptyString(obj.headSha) ||
    typeof obj.unslopCompleted !== "boolean" ||
    typeof obj.redundantCommentsCleaned !== "boolean"
  ) {
    return undefined;
  }
  return {
    headBranch: obj.headBranch,
    headSha: obj.headSha,
    unslopCompleted: obj.unslopCompleted,
    redundantCommentsCleaned: obj.redundantCommentsCleaned,
  };
}

function parseImplementerSubmission(
  raw: string,
): ImplementerSubmission | undefined {
  const obj = parseJsonRecord(raw);
  if (!obj) {
    return undefined;
  }
  const scalars = parseImplementerScalars(obj);
  const changeset = parseTypedArray(obj.changeset, parseChangesetFile);
  const actionLog = parseTypedArray(obj.actionLog, parseActionLogEntry);
  const premiseAttacks = parseOptionalWith(obj.premiseAttacks, (value) =>
    parseTypedArray(value, parsePremiseAttackInput),
  );
  if (
    scalars === undefined ||
    changeset === undefined ||
    actionLog === undefined ||
    !premiseAttacks.ok
  ) {
    return undefined;
  }
  return {
    ...scalars,
    changeset,
    actionLog,
    premiseAttacks:
      premiseAttacks.value !== undefined ? premiseAttacks.value : [],
  };
}

function buildHaltedFailureFromInactive(
  status: InactiveRunStatus | undefined,
  reason: string,
): RunHaltFailure {
  const effectiveStatus = status ?? "paused";
  return {
    ok: false,
    halted: true,
    runStatus: effectiveStatus,
    code: effectiveStatus === "paused" ? "run_paused" : "run_not_running",
    reason,
  };
}

function describeNonRunningCheckpoint(
  current: RunCheckpoint,
  actionDescription: string,
): RunHaltFailure {
  if (current.status === "paused") {
    const detail =
      current.pauseReason !== undefined
        ? current.pauseReason.message
        : `Run "${current.runId}" is paused`;
    return buildHaltedFailureFromInactive(
      "paused",
      `Cannot ${actionDescription} while run is paused: ${detail}`,
    );
  }
  const terminalStatus = current.status === "completed" ? "completed" : "failed";
  return buildHaltedFailureFromInactive(
    terminalStatus,
    `Cannot ${actionDescription} while run "${current.runId}" has status "${terminalStatus}"`,
  );
}

function checkActiveRunFence(
  ctx: LoopContext,
  actionDescription: string,
): { readonly ok: true; readonly hasBudget: boolean } | RunHaltFailure {
  const check = ctx.options.controlPlane
    .lease(ctx.options.expectedEpoch, "single-ticket-orchestrator")
    .checkActive();
  if (!check.active) {
    return describeNonRunningCheckpoint(check.checkpoint, actionDescription);
  }
  return { ok: true, hasBudget: check.checkpoint.budget !== undefined };
}

function checkDispatchFenceAndBudget(
  ctx: LoopContext,
): { readonly ok: true } | StepFailure {
  const check = ctx.options.controlPlane
    .lease(ctx.options.expectedEpoch, "single-ticket-orchestrator")
    .reserveSpawn(ctx.options.ticket.ticketId, {
      mode: "reserve",
      nowMs: ctx.nowMs(),
    });
  if (!check.active) {
    return describeNonRunningCheckpoint(check.checkpoint, "dispatch subagent");
  }
  if (check.allowed) {
    return { ok: true };
  }
  return {
    ok: false,
    code: "budget_exceeded",
    reason: `${check.code}: ${check.message}`,
  };
}

function recordBudgetCounterIfEnabled(
  ctx: LoopContext,
  counter: "techRetries" | "codeFixRounds",
): void {
  ctx.options.controlPlane
    .lease(ctx.options.expectedEpoch, "single-ticket-orchestrator")
    .recordTicketCounter({
      ticketId: ctx.options.ticket.ticketId,
      counter,
      nowMs: ctx.nowMs(),
    });
}

function resolveInheritedField(value: string, parentValue: string): string {
  return value === "inherit-parent" ? parentValue : value;
}

function resolveTierWithParent(
  tier: ModelTierConfig,
  parentSession: ParentSessionContext | undefined,
): ModelTierConfig {
  if (parentSession === undefined) {
    return tier;
  }
  return {
    ...tier,
    cli: resolveInheritedField(tier.cli, parentSession.cli),
    model: resolveInheritedField(tier.model, parentSession.model),
  };
}

function buildParentCliArgOverrides(
  parent: ParentSessionContext | undefined,
): {
  readonly parentAfkArgs?: readonly string[];
  readonly parentReasoningBudget?: ReasoningBudget;
} {
  return {
    ...(parent?.afkArgs !== undefined ? { parentAfkArgs: parent.afkArgs } : {}),
    ...(parent?.reasoningBudget !== undefined
      ? { parentReasoningBudget: parent.reasoningBudget }
      : {}),
  };
}

function buildTierKey(role: RoleName, seatId: string): string {
  return `${role}:${seatId}`;
}

function resolveRoleTierLevel(
  ctx: LoopContext,
  role: RoleName,
  seatId: string,
): ModelTierLevel {
  const switched = ctx.switchedTiers.get(buildTierKey(role, seatId));
  if (switched !== undefined) {
    return switched;
  }
  if (ctx.options.resolveActiveTier !== undefined) {
    return ctx.options.resolveActiveTier({ role, seatId });
  }
  const configured = ctx.options.activeTiers?.[role];
  if (configured !== undefined) {
    return configured;
  }
  return "primary";
}

interface DispatchManagedRoleParams {
  readonly role: RoleName;
  readonly pair: RoleTierPair;
  readonly seat: string;
  readonly attempt: number;
  readonly cwd: string;
  readonly subject: string;
  readonly prompt: string;
}

type ManagedRoleDispatchResult =
  | { readonly ok: true; readonly replyBody: string }
  | StepFailure;

function buildSyntheticHealthObservation(
  tier: ModelTierConfig,
  failure: Extract<DispatchSubagentResult, { readonly ok: false }>,
  turnTimeoutMs: number,
): AgentHealthObservation | undefined {
  const classifiable =
    failure.status === "completion_timeout" ||
    failure.status === "execution_failed" ||
    failure.status === "spawn_failed";
  if (!classifiable || !isNonEmptyString(tier.cli) || turnTimeoutMs <= 0) {
    return undefined;
  }
  const timedOut = failure.status === "completion_timeout";
  return {
    cli: tier.cli,
    state: timedOut ? "unknown" : "blocked",
    paneOutput: failure.reason,
    elapsedSinceLastProgressMs: timedOut ? turnTimeoutMs : 0,
    turnTimeoutMs,
  };
}

async function classifyFailedDispatchHealth(
  ctx: LoopContext,
  params: DispatchManagedRoleParams,
  tier: ModelTierConfig,
  failure: Extract<DispatchSubagentResult, { readonly ok: false }>,
): Promise<AgentHealthClassification | undefined> {
  if (ctx.options.observeSubagentHealth !== undefined) {
    const observed = await ctx.options.observeSubagentHealth({
      role: params.role,
      seat: params.seat,
      attempt: params.attempt,
      cwd: params.cwd,
      tier,
      failure,
    });
    if (observed !== undefined) {
      return classifyAgentHealth(observed);
    }
  }
  const synthetic = buildSyntheticHealthObservation(
    tier,
    failure,
    ctx.options.timeouts.completionTimeoutMs,
  );
  if (synthetic === undefined) {
    return undefined;
  }
  return classifyAgentHealth(synthetic);
}

function shouldAttemptTierFallback(
  handler: SubagentTierFallbackHandler,
  trigger: SubagentTierFallbackTrigger,
): boolean {
  if (handler.shouldFallback !== undefined) {
    return handler.shouldFallback(trigger);
  }
  return trigger.health?.status === "hard_exhausted";
}

function buildUnrecoveredDispatchFailure(
  result: Extract<DispatchSubagentResult, { readonly ok: false }>,
  health: AgentHealthClassification | undefined,
): StepFailure {
  if (health?.status === "hard_exhausted") {
    return { ok: false, code: health.reason, reason: health.message };
  }
  return { ok: false, code: result.status, reason: result.reason };
}

async function attemptSubagentTierFallback(
  ctx: LoopContext,
  params: DispatchManagedRoleParams,
  primaryFailure: Extract<DispatchSubagentResult, { readonly ok: false }>,
  transport: HerdrPatmatTransport,
  health: AgentHealthClassification | undefined,
): Promise<
  | { readonly attempted: false }
  | { readonly attempted: true; readonly outcome: ManagedRoleDispatchResult }
> {
  const handler = ctx.options.tierFallback;
  if (handler === undefined) {
    return { attempted: false };
  }
  const resolvedSecondary = resolveTierWithParent(
    params.pair.secondary,
    ctx.options.parentSession,
  );
  const trigger: SubagentTierFallbackTrigger = {
    role: params.role,
    seat: params.seat,
    attempt: params.attempt,
    cwd: params.cwd,
    primaryTier: resolveTierWithParent(
      params.pair.primary,
      ctx.options.parentSession,
    ),
    secondaryTier: resolvedSecondary,
    failure: primaryFailure,
    ...(health !== undefined ? { health } : {}),
  };
  if (!shouldAttemptTierFallback(handler, trigger)) {
    return { attempted: false };
  }
  const mode = await handler.buildMode(trigger);
  const fallbackResult = await executeSubagentTierFallback({
    controlPlane: ctx.options.controlPlane,
    expectedEpoch: ctx.options.expectedEpoch,
    runId: ctx.runId,
    ticketId: ctx.options.ticket.ticketId,
    role: params.role,
    seat: params.seat,
    attempt: params.attempt,
    secondaryTier: resolvedSecondary,
    ...buildParentCliArgOverrides(ctx.options.parentSession),
    workspaceDir: params.cwd,
    baseRef: ctx.targetBaseBranch,
    creatorPaneId: ctx.options.creatorPaneId,
    baseEnv: ctx.options.baseEnv,
    timeouts: ctx.options.timeouts,
    transport,
    nowMs: ctx.nowMs(),
    mode,
  });
  if (!fallbackResult.ok) {
    if (fallbackResult.status === "run_not_running") {
      return {
        attempted: true,
        outcome: {
          ok: false,
          halted: true,
          runStatus: fallbackResult.runStatus,
          code: fallbackResult.runStatus === "paused" ? "run_paused" : "run_not_running",
          reason: fallbackResult.reason,
        },
      };
    }
    return {
      attempted: true,
      outcome: {
        ok: false,
        code: fallbackResult.status,
        reason: fallbackResult.reason,
      },
    };
  }
  ctx.switchedTiers.set(buildTierKey(params.role, params.seat), "secondary");
  ctx.log(
    "tier_fallback",
    "Coordinator",
    `switch_${params.role.toLowerCase()}_secondary`,
    `Switched ${params.role} (${params.seat}) from primary to secondary via ${fallbackResult.mode} handoff`,
  );
  return {
    attempted: true,
    outcome: { ok: true, replyBody: fallbackResult.dispatch.replyBody },
  };
}

async function dispatchManagedRoleNative(
  ctx: LoopContext,
  params: DispatchManagedRoleParams,
  tier: ModelTierConfig,
  matrix: CapabilityMatrixDeclaration,
  runner: NativeSubagentRunner,
): Promise<ManagedRoleDispatchResult> {
  const nativeResult = await dispatchNativeSubagent({
    matrix,
    role: params.role,
    model: tier.model,
    cwd: params.cwd,
    prompt: params.prompt,
    taskTag: {
      runId: ctx.runId,
      ticketId: ctx.options.ticket.ticketId,
      attempt: params.attempt,
      seat: params.seat,
    },
    baseEnv: ctx.options.baseEnv,
    timeoutMs: ctx.options.timeouts.completionTimeoutMs,
    runner,
  });
  if (!nativeResult.ok) {
    recordBudgetCounterIfEnabled(ctx, "techRetries");
    return {
      ok: false,
      code: nativeResult.status,
      reason: nativeResult.reason,
    };
  }
  return { ok: true, replyBody: nativeResult.output };
}

async function handleHerdrDispatchFailure(
  ctx: LoopContext,
  params: DispatchManagedRoleParams,
  tierLevel: ModelTierLevel,
  tier: ModelTierConfig,
  result: Extract<DispatchSubagentResult, { readonly ok: false }>,
  transport: HerdrPatmatTransport,
): Promise<ManagedRoleDispatchResult> {
  recordBudgetCounterIfEnabled(ctx, "techRetries");
  const classification = await classifyFailedDispatchHealth(
    ctx,
    params,
    tier,
    result,
  );
  if (classification?.status === "hard_exhausted") {
    ctx.log(
      "health",
      "Coordinator",
      `health_${classification.reason}`,
      classification.message,
    );
  }
  if (tierLevel === "primary") {
    const fallback = await attemptSubagentTierFallback(
      ctx,
      params,
      result,
      transport,
      classification,
    );
    if (fallback.attempted) {
      return fallback.outcome;
    }
  }
  return buildUnrecoveredDispatchFailure(result, classification);
}

function shouldDispatchViaNative(ctx: LoopContext): boolean {
  if (ctx.options.nativeFallback === undefined || ctx.nativeMatrix === undefined) {
    return false;
  }
  return (
    ctx.nativeMatrix.transportMode === "host-native-subagent" ||
    ctx.options.transport === undefined
  );
}

async function dispatchManagedRole(
  ctx: LoopContext,
  params: DispatchManagedRoleParams,
): Promise<ManagedRoleDispatchResult> {
  const fenceCheck = checkDispatchFenceAndBudget(ctx);
  if (!fenceCheck.ok) {
    return fenceCheck;
  }
  const tierLevel = resolveRoleTierLevel(ctx, params.role, params.seat);
  const tier = resolveTierWithParent(
    params.pair[tierLevel],
    ctx.options.parentSession,
  );
  if (
    shouldDispatchViaNative(ctx) &&
    ctx.options.nativeFallback !== undefined &&
    ctx.nativeMatrix !== undefined
  ) {
    return dispatchManagedRoleNative(
      ctx,
      params,
      tier,
      ctx.nativeMatrix,
      ctx.options.nativeFallback.runner,
    );
  }
  const transport = ctx.options.transport;
  assertInvariant(
    transport !== undefined,
    "Herdr transport must be provided when nativeFallback is not active",
  );
  const spec = buildRoleSpawnSpec({
    role: params.role,
    cli: tier.cli,
    model: tier.model,
    afkArgs: tier.afkArgs,
    reasoningBudget: tier.reasoningBudget,
    ...buildParentCliArgOverrides(ctx.options.parentSession),
    cwd: params.cwd,
    creatorPaneId: ctx.options.creatorPaneId,
    taskTag: {
      runId: ctx.runId,
      ticketId: ctx.options.ticket.ticketId,
      attempt: params.attempt,
      seat: params.seat,
    },
    baseEnv: ctx.options.baseEnv,
  });
  const result = await dispatchSubagent({
    spec,
    from: "coordinator",
    subject: params.subject,
    prompt: params.prompt,
    timeouts: ctx.options.timeouts,
    transport,
  });
  if (!result.ok) {
    return handleHerdrDispatchFailure(
      ctx,
      params,
      tierLevel,
      tier,
      result,
      transport,
    );
  }
  return { ok: true, replyBody: result.replyBody };
}

async function runWithVerificationLock<T>(
  ctx: LoopContext,
  task: () => Promise<T>,
): Promise<T> {
  const lock = ctx.options.verificationLock;
  return lock !== undefined
    ? lock.runExclusive(ctx.options.ticket.ticketId, task)
    : task();
}

async function runResearchPhase(
  ctx: LoopContext,
  decision: PersistedPlaybookDecision,
): Promise<
  | { readonly ok: true; readonly report: ResearcherReport }
  | StepFailure
> {
  ctx.log(
    "research",
    "Coordinator",
    "dispatch_researcher",
    `Dispatching Researcher under locked playbook "${decision.playbook}"`,
  );
  const prompt = JSON.stringify({
    ticketId: ctx.options.ticket.ticketId,
    title: ctx.options.ticket.title,
    body: ctx.options.ticket.body,
    playbook: decision.playbook,
    checklist: decision.checklist.checklistItems,
    optionalMode: decision.optionalMode,
    acceptanceCriteria: ctx.options.ticket.acceptanceCriteria,
  });
  const dispatched = await dispatchManagedRole(ctx, {
    role: "Researcher",
    pair: ctx.options.config.roles.Researcher,
    seat: "researcher",
    attempt: 1,
    cwd: ctx.options.workspace.repoDir,
    subject: `Research ${ctx.options.ticket.ticketId}`,
    prompt,
  });
  if (!dispatched.ok) {
    return dispatched;
  }
  const report = parseResearcherReport(dispatched.replyBody);
  if (!report) {
    return {
      ok: false,
      code: "invalid_researcher_output",
      reason: "Researcher returned malformed JSON or omitted researchNotesPath/interfaceDesignSummary",
    };
  }
  ctx.log(
    "research",
    "Researcher",
    "research_completed",
    `Produced research notes at ${report.researchNotesPath}`,
  );
  return { ok: true, report };
}

async function runInvestigationClosurePhase(
  ctx: LoopContext,
  decision: PersistedPlaybookDecision,
  report: ResearcherReport,
): Promise<SingleTicketLoopResult> {
  const verifierSeat = ctx.options.config.roles.Verifier[0];
  if (verifierSeat === undefined) {
    return buildPrePrBreaker(
      ctx,
      "missing_verifier_seat",
      "Cannot verify non-code investigation without at least one configured Verifier seat",
      { decision },
    );
  }
  ctx.log(
    "investigation_verify",
    "Coordinator",
    "dispatch_investigation_verifier",
    "Verifying non-code investigation research artifacts before PR-less closure",
  );
  const dispatched = await runWithVerificationLock(ctx, () =>
    dispatchManagedRole(ctx, {
      role: "Verifier",
      pair: verifierSeat,
      seat: verifierSeat.seatId,
      attempt: 1,
      cwd: ctx.options.workspace.repoDir,
      subject: `Verify investigation ${ctx.options.ticket.ticketId}`,
      prompt: JSON.stringify({
        ticketId: ctx.options.ticket.ticketId,
        acceptanceCriteria: ctx.options.ticket.acceptanceCriteria,
        artifacts: report.artifacts,
        evidenceMapping: report.evidenceMapping,
      }),
    }),
  );
  if (!dispatched.ok) {
    return buildPrePrFailure(ctx, dispatched, { decision });
  }
  const parsed = parseJsonRecord(dispatched.replyBody);
  const verifierApproved = parsed?.approved === true;
  const closure = validateInvestigationClosure({
    ticketId: ctx.options.ticket.ticketId,
    playbook: decision.playbook,
    hasCodeChanges: report.hasCodeChanges,
    acceptanceCriteria: ctx.options.ticket.acceptanceCriteria,
    artifacts: report.artifacts,
    evidenceMapping: report.evidenceMapping,
    verifierApproved,
    ...(ctx.options.workspace.verifyArtifactExists !== undefined
      ? { verifyArtifactExists: ctx.options.workspace.verifyArtifactExists }
      : {}),
  });
  if (!closure.ok) {
    return buildPrePrBreaker(ctx, closure.code, closure.reason, { decision });
  }
  const closeFence = checkActiveRunFence(ctx, "close ticket issue");
  if (!closeFence.ok) {
    return buildPrePrFailure(ctx, closeFence, { decision });
  }
  await ctx.options.remote.closeTicketIssue?.({
    ticketId: ctx.options.ticket.ticketId,
    reason: closure.summary,
    artifactIds: closure.verifiedArtifactIds,
  });
  ctx.log(
    "investigation_close",
    "Coordinator",
    "close_investigation_without_pr",
    closure.summary,
  );
  return {
    status: "closed_investigation",
    ticketId: ctx.options.ticket.ticketId,
    playbook: "investigation",
    playbookDecision: decision,
    prCreated: false,
    closure,
    unlockDownstream: true,
    actionLog: [...ctx.actionLog],
  };
}

function buildRedLineConfig(
  ctx: LoopContext,
  changeset: readonly ChangesetFile[],
) {
  return {
    policy: ctx.options.snapshot.effectiveRedLine,
    changeset,
    ...(ctx.options.ticket.specAuthorization !== undefined
      ? { specAuthorization: ctx.options.ticket.specAuthorization }
      : {}),
    ...(ctx.options.ticket.absoluteHumanRules !== undefined
      ? { absoluteHumanRules: ctx.options.ticket.absoluteHumanRules }
      : {}),
  };
}

function checkPreSideEffectRedLines(
  ctx: LoopContext,
  changeset: readonly ChangesetFile[],
): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly reason: string } {
  const redLine = evaluateRedLines({
    checkpoint: "pre_external_side_effect",
    ...buildRedLineConfig(ctx, changeset),
  });
  if (!redLine.allowed) {
    return { ok: false, code: "red_line_blocked", reason: redLine.summary };
  }
  return { ok: true };
}

function normalizeChangesetKeyPath(rawPath: string): string {
  return rawPath.trim().replaceAll("\\", "/");
}

function changesetEntryKey(file: ChangesetFile): string {
  const oldPart =
    file.oldPath !== undefined ? normalizeChangesetKeyPath(file.oldPath) : "";
  return `${file.status}|${normalizeChangesetKeyPath(file.path)}|${oldPart}`;
}

function mergeDiffContents(
  first: string | undefined,
  second: string | undefined,
): string | undefined {
  if (first === undefined || first === "") {
    return second;
  }
  if (second === undefined || second === "" || first === second) {
    return first;
  }
  return `${first}\n${second}`;
}

function mergeUniqueValues<T>(
  first: readonly T[] | undefined,
  second: readonly T[] | undefined,
): readonly T[] | undefined {
  if (first === undefined && second === undefined) {
    return undefined;
  }
  return [...new Set([...(first ?? []), ...(second ?? [])])];
}

function mergeTwoChangesetFiles(
  existing: ChangesetFile,
  incoming: ChangesetFile,
): ChangesetFile {
  const diffContent = mergeDiffContents(
    existing.diffContent,
    incoming.diffContent,
  );
  const declaredCategories = mergeUniqueValues(
    existing.declaredCategories,
    incoming.declaredCategories,
  );
  const matchedCustomRules = mergeUniqueValues(
    existing.matchedCustomRules,
    incoming.matchedCustomRules,
  );
  return {
    status: existing.status,
    path: existing.path,
    ...(existing.oldPath !== undefined ? { oldPath: existing.oldPath } : {}),
    ...(diffContent !== undefined ? { diffContent } : {}),
    ...(declaredCategories !== undefined ? { declaredCategories } : {}),
    ...(matchedCustomRules !== undefined ? { matchedCustomRules } : {}),
  };
}

export function mergeCumulativeChangeset(
  previous: RedLineChangeset,
  next: RedLineChangeset,
): RedLineChangeset {
  const merged = new Map<string, ChangesetFile>();
  for (const entry of [...previous, ...next]) {
    const key = changesetEntryKey(entry);
    const existing = merged.get(key);
    merged.set(
      key,
      existing !== undefined ? mergeTwoChangesetFiles(existing, entry) : entry,
    );
  }
  return [...merged.values()];
}

async function resolveEffectiveChangeset(
  ctx: LoopContext,
  params: {
    readonly headSha: string;
    readonly round: number;
    readonly reported: RedLineChangeset;
    readonly previous: RedLineChangeset;
  },
): Promise<RedLineChangeset> {
  if (ctx.options.resolveChangeset !== undefined) {
    return ctx.options.resolveChangeset({
      headSha: params.headSha,
      round: params.round,
      reported: params.reported,
    });
  }
  return mergeCumulativeChangeset(params.previous, params.reported);
}

function isForbiddenLandingBranch(
  ctx: LoopContext,
  headBranch: string,
): boolean {
  return (
    headBranch === ctx.targetBaseBranch ||
    headBranch === ctx.options.snapshot.baseBranch
  );
}

function validateCandidateScalars(
  ctx: LoopContext,
  submission: ImplementerSubmission,
): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly reason: string } {
  if (isForbiddenLandingBranch(ctx, submission.headBranch)) {
    return {
      ok: false,
      code: "direct_default_branch_push_forbidden",
      reason: `Implementer must land via branch PR + Merge Gate, never directly on "${submission.headBranch}"`,
    };
  }
  if (!isValidGitSha(submission.headSha)) {
    return {
      ok: false,
      code: "invalid_candidate_sha",
      reason: `Implementer returned invalid commit SHA "${submission.headSha}"`,
    };
  }
  if (!submission.unslopCompleted || !submission.redundantCommentsCleaned) {
    return {
      ok: false,
      code: "ub_mode_cleanup_incomplete",
      reason:
        "Implementer must complete pre-review unslop and redundant-comment cleanup before Review",
    };
  }
  if (submission.actionLog.length === 0) {
    return {
      ok: false,
      code: "missing_action_log",
      reason: "Implementer must provide action + reason log entries per ub-mode discipline",
    };
  }
  return { ok: true };
}

function recordImplementerActionEntries(
  ctx: LoopContext,
  submission: ImplementerSubmission,
): void {
  for (const entry of submission.actionLog) {
    ctx.log("implement", "Implementer", entry.action, entry.reason);
  }
}

interface ImplementerAttemptParams {
  readonly attempt: number;
  readonly cwd: string;
  readonly branchName: string;
  readonly decision: PersistedPlaybookDecision;
  readonly discipline: UbModeDisciplineContext;
  readonly report: ResearcherReport;
  readonly previousChangeset: RedLineChangeset;
  readonly convergence?:
    | ConvergenceNeedsFixState
    | ConvergenceNeedsPremiseAttackState;
}

function buildImplementerPromptPayload(
  ctx: LoopContext,
  params: ImplementerAttemptParams,
) {
  const needsAttack = params.convergence?.status === "needs_premise_attack";
  return {
    ticketId: ctx.options.ticket.ticketId,
    title: ctx.options.ticket.title,
    body: ctx.options.ticket.body,
    branchName: params.branchName,
    baseBranch: ctx.targetBaseBranch,
    playbook: params.decision.playbook,
    checklist: params.decision.checklist.checklistItems,
    optionalMode: params.decision.optionalMode,
    researchNotesPath: params.report.researchNotesPath,
    interfaceDesignSummary: params.report.interfaceDesignSummary,
    ubModeDiscipline: params.discipline,
    ...(params.convergence !== undefined
      ? {
          fixRound: params.convergence.nextFixRound,
          regressionChecklist: params.convergence.regressionChecklist,
        }
      : {}),
    ...(needsAttack
      ? {
          gateDirective: "ATTACK_THE_PREMISE_REQUIRED",
          triggeredPremises: params.convergence.triggeredPremises,
        }
      : {}),
  };
}

async function runImplementerAttempt(
  ctx: LoopContext,
  params: ImplementerAttemptParams,
): Promise<
  | {
      readonly ok: true;
      readonly submission: ImplementerSubmission;
      readonly changeset: RedLineChangeset;
    }
  | StepFailure
> {
  const dispatched = await dispatchManagedRole(ctx, {
    role: "Implementer",
    pair: ctx.options.config.roles.Implementer,
    seat: "implementer",
    attempt: params.attempt,
    cwd: params.cwd,
    subject:
      params.attempt === 1
        ? `Implement ${ctx.options.ticket.ticketId}`
        : `Fix round ${params.attempt - 1} for ${ctx.options.ticket.ticketId}`,
    prompt: JSON.stringify(buildImplementerPromptPayload(ctx, params)),
  });
  if (!dispatched.ok) {
    return dispatched;
  }
  const submission = parseImplementerSubmission(dispatched.replyBody);
  if (!submission) {
    return {
      ok: false,
      code: "invalid_implementer_output",
      reason: "Implementer returned malformed candidate submission JSON",
    };
  }
  const scalarsValid = validateCandidateScalars(ctx, submission);
  if (!scalarsValid.ok) {
    return scalarsValid;
  }
  const effectiveChangeset = await resolveEffectiveChangeset(ctx, {
    headSha: submission.headSha,
    round: params.attempt,
    reported: submission.changeset,
    previous: params.previousChangeset,
  });
  const redLineValid = checkPreSideEffectRedLines(ctx, effectiveChangeset);
  if (!redLineValid.ok) {
    return redLineValid;
  }
  recordImplementerActionEntries(ctx, submission);
  return { ok: true, submission, changeset: effectiveChangeset };
}

const NON_COMMITTED_PR_OUTCOME_CODES: Readonly<
  Record<"pending_unreconciled" | "rejected" | "queued", string>
> = {
  pending_unreconciled: "pending_intent_unreconciled",
  rejected: "create_pr_rejected",
  queued: "create_pr_queued",
};

function formatNonCommittedPrFailure(
  ticketId: string,
  writeResult: Extract<
    ExecuteExternalWriteResult<"create_pr">,
    { readonly outcome: "pending_unreconciled" | "rejected" | "queued" }
  >,
): StepFailure {
  const reason =
    writeResult.outcome === "queued"
      ? `PR creation for ticket "${ticketId}" was queued`
      : writeResult.reason;
  return {
    ok: false,
    code: NON_COMMITTED_PR_OUTCOME_CODES[writeResult.outcome],
    reason,
  };
}

function mapActivePrWriteOutcome(
  ctx: LoopContext,
  submission: ImplementerSubmission,
  writeResult: ExecuteExternalWriteResult<"create_pr">,
): { readonly ok: true; readonly prNumber: number } | StepFailure {
  if ("remoteRef" in writeResult) {
    ctx.log(
      "create_pr",
      "Coordinator",
      "open_candidate_pr",
      `Opened PR #${writeResult.remoteRef.prNumber} for head ${submission.headSha}`,
    );
    return { ok: true, prNumber: writeResult.remoteRef.prNumber };
  }
  return formatNonCommittedPrFailure(ctx.options.ticket.ticketId, writeResult);
}

function mapCreatePrWriteOutcome(
  ctx: LoopContext,
  submission: ImplementerSubmission,
  writeResult: ExecuteExternalWriteResult<"create_pr"> | InactiveRunResult,
): { readonly ok: true; readonly prNumber: number } | StepFailure {
  if (!writeResult.active) {
    return describeNonRunningCheckpoint(
      writeResult.checkpoint,
      "create pull request",
    );
  }
  return mapActivePrWriteOutcome(ctx, submission, writeResult);
}

async function createPrIdempotent(
  ctx: LoopContext,
  submission: ImplementerSubmission,
  report: ResearcherReport,
): Promise<
  | { readonly ok: true; readonly prNumber: number }
  | StepFailure
> {
  const writes = new Set(ctx.options.snapshot.authorizedWrites);
  if (!writes.has("push_branch") || !writes.has("create_pr")) {
    return {
      ok: false,
      code: "write_not_authorized",
      reason: "Startup Gate snapshot does not authorize push_branch and create_pr",
    };
  }
  const createFence = checkActiveRunFence(ctx, "create pull request");
  if (!createFence.ok) {
    return createFence;
  }
  const writeResult = await ctx.options.controlPlane
    .lease(ctx.options.expectedEpoch, "single-ticket-orchestrator")
    .executeExternalWrite<"create_pr">({
      precondition: {
        kind: "create_pr",
        ticketId: ctx.options.ticket.ticketId,
        headBranch: submission.headBranch,
        headSha: submission.headSha,
        baseBranch: ctx.targetBaseBranch,
      },
      executeRemote: async (pending) => {
        const pr = await ctx.options.remote.createPullRequest({
          ticketId: ctx.options.ticket.ticketId,
          title: ctx.options.ticket.title,
          body: `Research: ${report.researchNotesPath}\n\n${report.interfaceDesignSummary}`,
          headBranch: submission.headBranch,
          headSha: submission.headSha,
          baseBranch: ctx.targetBaseBranch,
          baseSha: ctx.targetBaseSha,
          idempotencyKey: pending.idempotencyKey,
        });
        const remoteRef: CreatePrRemoteRef = {
          kind: "create_pr",
          prNumber: pr.prNumber,
          headSha: pr.headSha,
          ...(pr.url !== undefined ? { url: pr.url } : {}),
        };
        return { kind: "committed", remoteRef };
      },
    });
  return mapCreatePrWriteOutcome(ctx, submission, writeResult);
}

function buildRequiredSeats(ctx: LoopContext): readonly RequiredSeatSpec[] {
  const { config, parentSession } = ctx.options;
  return [
    ...config.roles.Reviewer.map((seat) => {
      const active = resolveTierWithParent(
        seat[resolveRoleTierLevel(ctx, "Reviewer", seat.seatId)],
        parentSession,
      );
      return {
        seatId: seat.seatId,
        role: "Reviewer" as const,
        model: active.model,
        cli: active.cli,
      };
    }),
    ...config.roles.Verifier.map((seat) => {
      const active = resolveTierWithParent(
        seat[resolveRoleTierLevel(ctx, "Verifier", seat.seatId)],
        parentSession,
      );
      return {
        seatId: seat.seatId,
        role: "Verifier" as const,
        model: active.model,
        cli: active.cli,
      };
    }),
  ];
}

function findPanelPair(
  config: LinearModeConfig,
  role: "Reviewer" | "Verifier",
  seatId: string,
): RoleTierPair | undefined {
  const panel = role === "Reviewer" ? config.roles.Reviewer : config.roles.Verifier;
  return panel.find((entry) => entry.seatId === seatId);
}

function buildMissingPanelSeatOutcome(
  role: "Reviewer" | "Verifier",
  seatId: string,
): SeatExecutionOutcome {
  return {
    kind: "dispatch_failed",
    failure: {
      ok: false,
      code: "missing_panel_seat",
      reason: `Configured ${role} seat "${seatId}" was not found in role config`,
    },
  };
}

type SeatExecutionOutcome =
  | { readonly kind: "verdict"; readonly payload: unknown }
  | { readonly kind: "checkout_rejected" }
  | { readonly kind: "dispatch_failed"; readonly failure: StepFailure };

async function executeReviewerSeat(
  ctx: LoopContext,
  spec: ReviewerDispatchSpec,
  contract: ReviewRoundContract,
): Promise<SeatExecutionOutcome> {
  const pair = findPanelPair(ctx.options.config, "Reviewer", spec.seatId);
  if (pair === undefined) {
    return buildMissingPanelSeatOutcome("Reviewer", spec.seatId);
  }
  const dispatched = await dispatchManagedRole(ctx, {
    role: "Reviewer",
    pair,
    seat: spec.seatId,
    attempt: contract.round,
    cwd: ctx.options.workspace.repoDir,
    subject: `Review ${contract.ticketId} round ${contract.round}`,
    prompt: JSON.stringify(spec),
  });
  if (!dispatched.ok) {
    return { kind: "dispatch_failed", failure: dispatched };
  }
  return {
    kind: "verdict",
    payload: parseJsonRecord(dispatched.replyBody),
  };
}

async function executeVerifierSeat(
  ctx: LoopContext,
  spec: VerifierDispatchSpec,
  contract: ReviewRoundContract,
): Promise<SeatExecutionOutcome> {
  return runWithVerificationLock(ctx, async () => {
    const checkout = await ctx.options.workspace.prepareVerifierCheckout({
      runId: contract.runId,
      ticketId: contract.ticketId,
      round: contract.round,
      seatId: spec.seatId,
      headSha: contract.headSha,
    });
    const check = validateVerifierCheckout(checkout.checkoutState, contract.headSha);
    if (!check.valid) {
      ctx.log("verify", spec.seatId, "checkout_rejected", check.reason);
      return { kind: "checkout_rejected" };
    }
    const pair = findPanelPair(ctx.options.config, "Verifier", spec.seatId);
    if (pair === undefined) {
      return buildMissingPanelSeatOutcome("Verifier", spec.seatId);
    }
    const dispatched = await dispatchManagedRole(ctx, {
      role: "Verifier",
      pair,
      seat: spec.seatId,
      attempt: contract.round,
      cwd: checkout.cwd,
      subject: `Verify ${contract.ticketId} round ${contract.round}`,
      prompt: JSON.stringify(spec),
    });
    if (!dispatched.ok) {
      return { kind: "dispatch_failed", failure: dispatched };
    }
    return {
      kind: "verdict",
      payload: parseJsonRecord(dispatched.replyBody),
    };
  });
}

function findSeatDispatchFailure(
  outcomes: readonly SeatExecutionOutcome[],
): StepFailure | undefined {
  const failures = outcomes
    .filter(
      (
        outcome,
      ): outcome is Extract<SeatExecutionOutcome, { readonly kind: "dispatch_failed" }> =>
        outcome.kind === "dispatch_failed",
    )
    .map((entry) => entry.failure);
  const budgetFailure = failures.find((entry) => entry.code === "budget_exceeded");
  if (budgetFailure !== undefined) {
    return budgetFailure;
  }
  const haltFailure = failures.find((entry) => entry.halted === true);
  return haltFailure !== undefined ? haltFailure : failures[0];
}

function recordAndFinalizeRound(
  ctx: LoopContext,
  openedRound: Extract<ReturnType<typeof openReviewRound>, { readonly opened: true }>["round"],
  rawVerdicts: readonly (unknown | undefined)[],
):
  | {
      readonly ok: true;
      readonly round: Extract<
        ReturnType<typeof openReviewRound>,
        { readonly opened: true }
      >["round"];
    }
  | RunHaltFailure {
  let latestRound = openedRound;
  for (const verdictPayload of rawVerdicts) {
    if (verdictPayload === undefined) {
      continue;
    }
    const recorded = recordSeatVerdict({
      controlPlane: ctx.options.controlPlane,
      expectedEpoch: ctx.options.expectedEpoch,
      holderId: "single-ticket-orchestrator",
      verdict: verdictPayload,
    });
    if (recorded.accepted) {
      latestRound = recorded.round;
    } else if (recorded.code === "run_not_running") {
      return buildHaltedFailureFromInactive(
        recorded.inactiveStatus,
        recorded.reason,
      );
    }
  }
  if (latestRound.status !== "open") {
    return { ok: true, round: latestRound };
  }
  const finalized = finalizeReviewRound({
    controlPlane: ctx.options.controlPlane,
    expectedEpoch: ctx.options.expectedEpoch,
    holderId: "single-ticket-orchestrator",
    ticketId: openedRound.contract.ticketId,
    round: openedRound.contract.round,
    reason: "incomplete_seat_verdicts",
  });
  if (!finalized.finalized) {
    if (finalized.code === "run_not_running") {
      return buildHaltedFailureFromInactive(
        finalized.inactiveStatus,
        finalized.reason,
      );
    }
    assertInvariant(finalized.finalized, "Opened round must exist in Run Ledger");
  }
  return { ok: true, round: finalized.round };
}

async function postPrRoundCommentIfAuthorized(
  ctx: LoopContext,
  prNumber: number,
  latestRound: Extract<ReturnType<typeof openReviewRound>, { readonly opened: true }>["round"],
): Promise<{ readonly ok: true } | RunHaltFailure> {
  if (!ctx.options.snapshot.authorizedWrites.includes("comment_pr")) {
    return { ok: true };
  }
  const commentFence = checkActiveRunFence(ctx, "comment on pull request");
  if (!commentFence.ok) {
    return commentFence;
  }
  await ctx.options.remote.commentPullRequest(
    prNumber,
    formatRedactedPrComment(latestRound),
  );
  return { ok: true };
}

async function executeReviewAndVerificationRound(
  ctx: LoopContext,
  state: ConvergenceAwaitingRoundState,
  prNumber: number,
): Promise<
  | { readonly ok: true; readonly evaluation: ReturnType<typeof evaluateRoundLedger> }
  | StepFailure
> {
  const roundFence = checkActiveRunFence(ctx, "open review round");
  if (!roundFence.ok) {
    return roundFence;
  }
  const opened = openReviewRound({
    controlPlane: ctx.options.controlPlane,
    expectedEpoch: ctx.options.expectedEpoch,
    holderId: "single-ticket-orchestrator",
    runId: ctx.runId,
    ticketId: state.ticketId,
    round: state.currentRound,
    headSha: state.currentHeadSha,
    requiredSeats: buildRequiredSeats(ctx),
    policyVersion: ctx.policyVersion,
  });
  if (!opened.opened) {
    if (opened.code === "run_not_running") {
      return buildHaltedFailureFromInactive(
        opened.inactiveStatus,
        opened.reason,
      );
    }
    return { ok: false, code: opened.code, reason: opened.reason };
  }

  const plan = planRoundDispatches({
    contract: opened.round.contract,
    priorBlockingDefects: state.regressionChecklist,
  });

  const seatOutcomes = await Promise.all([
    ...plan.reviewers.map((revSpec) =>
      executeReviewerSeat(ctx, revSpec, opened.round.contract),
    ),
    ...plan.verifiers.map((verSpec) =>
      executeVerifierSeat(ctx, verSpec, opened.round.contract),
    ),
  ]);

  const dispatchFailure = findSeatDispatchFailure(seatOutcomes);
  if (dispatchFailure !== undefined) {
    finalizeReviewRound({
      controlPlane: ctx.options.controlPlane,
      expectedEpoch: ctx.options.expectedEpoch,
      holderId: "single-ticket-orchestrator",
      ticketId: opened.round.contract.ticketId,
      round: opened.round.contract.round,
      reason: dispatchFailure.code,
    });
    return dispatchFailure;
  }

  const rawVerdicts = seatOutcomes.map((outcome) =>
    outcome.kind === "verdict" ? outcome.payload : undefined,
  );
  const roundResult = recordAndFinalizeRound(ctx, opened.round, rawVerdicts);
  if (!roundResult.ok) {
    return roundResult;
  }
  const latestRound = roundResult.round;

  const commentRes = await postPrRoundCommentIfAuthorized(ctx, prNumber, latestRound);
  if (!commentRes.ok) {
    return commentRes;
  }

  const evaluation = evaluateRoundLedger(
    loadRunLedger(ctx.options.controlPlane),
    {
      runId: ctx.runId,
      ticketId: state.ticketId,
      round: state.currentRound,
      headSha: state.currentHeadSha,
    },
  );
  ctx.log(
    "review_verify",
    "Coordinator",
    `round_${state.currentRound}_${evaluation.verdict.toLowerCase()}`,
    evaluation.reason,
  );
  return { ok: true, evaluation };
}

function applyPremiseAttacks(
  state: ConvergenceNeedsFixState | ConvergenceNeedsPremiseAttackState,
  attacks: readonly PremiseAttackInput[],
):
  | { readonly ok: true; readonly state: ConvergenceNeedsFixState }
  | { readonly ok: false; readonly code: string; readonly reason: string } {
  if (state.status === "needs_fix") {
    return { ok: true, state };
  }
  let current: ConvergenceNeedsFixState | ConvergenceNeedsPremiseAttackState = state;
  for (const attack of attacks) {
    const attacked = recordPremiseAttack(current, attack);
    if (!attacked.ok) {
      return { ok: false, code: attacked.code, reason: attacked.reason };
    }
    current = attacked.state;
  }
  if (current.status !== "needs_fix") {
    return {
      ok: false,
      code: "premise_attack_required",
      reason:
        "Implementer failed to submit written premise statement and removal for triggered Attack the Premise gate",
    };
  }
  return { ok: true, state: current };
}

interface ConvergenceLoopParams {
  readonly decision: PersistedPlaybookDecision;
  readonly discipline: UbModeDisciplineContext;
  readonly report: ResearcherReport;
  readonly initialSubmission: ImplementerSubmission;
  readonly initialChangeset: RedLineChangeset;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly prNumber: number;
}

async function executeFixRoundStep(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  convergence: ConvergenceNeedsFixState | ConvergenceNeedsPremiseAttackState,
  previousChangeset: RedLineChangeset,
): Promise<
  | {
      readonly ok: true;
      readonly nextState: ConvergenceAwaitingRoundState;
      readonly changeset: RedLineChangeset;
    }
  | { readonly ok: false; readonly breaker: SingleTicketLoopResult }
> {
  recordBudgetCounterIfEnabled(ctx, "codeFixRounds");
  const fixResult = await runImplementerAttempt(ctx, {
    attempt: convergence.nextFixRound + 1,
    cwd: params.worktreePath,
    branchName: params.branchName,
    decision: params.decision,
    discipline: params.discipline,
    report: params.report,
    previousChangeset,
    convergence,
  });
  if (!fixResult.ok) {
    return {
      ok: false,
      breaker: buildPostPrFailure(ctx, params, fixResult, {
        roundsExecuted: convergence.rounds.length,
        fixRoundsUsed: convergence.fixRoundsUsed,
      }),
    };
  }

  const attacked = applyPremiseAttacks(
    convergence,
    fixResult.submission.premiseAttacks,
  );
  if (!attacked.ok) {
    return {
      ok: false,
      breaker: buildPostPrBreaker(ctx, params, attacked.code, attacked.reason, {
        roundsExecuted: convergence.rounds.length,
        fixRoundsUsed: convergence.fixRoundsUsed,
      }),
    };
  }

  const updateFence = checkActiveRunFence(ctx, "update pull request head");
  if (!updateFence.ok) {
    return {
      ok: false,
      breaker: buildPostPrFailure(ctx, params, updateFence, {
        roundsExecuted: convergence.rounds.length,
        fixRoundsUsed: convergence.fixRoundsUsed,
      }),
    };
  }

  await ctx.options.remote.updatePullRequestHead({
    prNumber: params.prNumber,
    headBranch: fixResult.submission.headBranch,
    headSha: fixResult.submission.headSha,
  });

  const started = startFixAttempt(attacked.state, {
    nextHeadSha: fixResult.submission.headSha,
  });
  assertInvariant(
    started.ok,
    "Fix attempt transition must succeed on valid candidate SHA",
  );
  return {
    ok: true,
    nextState: started.state,
    changeset: fixResult.changeset,
  };
}

async function runConvergenceLoop(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
): Promise<
  | {
      readonly converged: true;
      readonly approvedRound: number;
      readonly approvedHeadSha: string;
      readonly fixRoundsUsed: number;
      readonly roundsExecuted: number;
      readonly latestChangeset: RedLineChangeset;
    }
  | { readonly converged: false; readonly breaker: SingleTicketLoopResult }
> {
  let awaiting: ConvergenceAwaitingRoundState = createConvergenceState({
    runId: ctx.runId,
    ticketId: ctx.options.ticket.ticketId,
    initialHeadSha: params.initialSubmission.headSha,
    maxFixRounds: ctx.options.snapshot.budgets.maxFixRounds,
  });
  let latestChangeset: RedLineChangeset = params.initialChangeset;

  while (true) {
    const roundRes = await executeReviewAndVerificationRound(
      ctx,
      awaiting,
      params.prNumber,
    );
    if (!roundRes.ok) {
      return {
        converged: false,
        breaker: buildPostPrFailure(ctx, params, roundRes, {
          roundsExecuted: awaiting.rounds.length,
          fixRoundsUsed: awaiting.fixRoundsUsed,
        }),
      };
    }

    const transitioned = recordRoundEvaluation(awaiting, roundRes.evaluation);
    assertInvariant(
      transitioned.ok,
      "Round evaluation transition must match awaiting round",
    );
    const nextState = transitioned.state;

    if (nextState.status === "approved") {
      return {
        converged: true,
        approvedRound: nextState.approvedRound,
        approvedHeadSha: nextState.approvedHeadSha,
        fixRoundsUsed: nextState.fixRoundsUsed,
        roundsExecuted: nextState.rounds.length,
        latestChangeset,
      };
    }

    if (nextState.status === "circuit_breaker") {
      return {
        converged: false,
        breaker: buildPostPrBreaker(
          ctx,
          params,
          nextState.breakerReason,
          `Exceeded max code-fix rounds (${nextState.maxFixRounds}) with remaining blocking defects`,
          {
            roundsExecuted: nextState.rounds.length,
            fixRoundsUsed: nextState.fixRoundsUsed,
          },
        ),
      };
    }

    assertInvariant(
      nextState.status !== "awaiting_round",
      "Failed evaluation must transition to fix or premise-attack state",
    );
    const fixed = await executeFixRoundStep(
      ctx,
      params,
      nextState,
      latestChangeset,
    );
    if (!fixed.ok) {
      return { converged: false, breaker: fixed.breaker };
    }
    latestChangeset = fixed.changeset;
    awaiting = fixed.nextState;
  }
}

function collectVerifierPathsFromRound(
  controlPlane: RunControlPlane,
  round: ReturnType<typeof loadRunLedger>["rounds"][number],
): readonly string[] {
  const paths: string[] = [];
  for (const verdict of Object.values(round.verdicts)) {
    if (verdict.role !== "Verifier") {
      continue;
    }
    for (const cmd of verdict.evidence.commands) {
      for (const ref of cmd.artifactRefs) {
        paths.push(
          isAbsolute(ref) ? ref : join(controlPlane.inspect.paths.runDir, ref),
        );
      }
    }
  }
  return paths;
}

function collectApprovedEvidencePaths(
  controlPlane: RunControlPlane,
  ticketId: string,
  approvedRound: number,
): readonly string[] {
  const ledger = loadRunLedger(controlPlane);
  const round = ledger.rounds.find(
    (entry) =>
      entry.contract.ticketId === ticketId &&
      entry.contract.round === approvedRound,
  );
  if (round === undefined) {
    return [];
  }
  return collectVerifierPathsFromRound(controlPlane, round);
}

interface MergePhaseParams {
  readonly decision: PersistedPlaybookDecision;
  readonly discipline: UbModeDisciplineContext;
  readonly prNumber: number;
  readonly headBranch: string;
  readonly approvedRound: number;
  readonly approvedHeadSha: string;
  readonly roundsExecuted: number;
  readonly fixRoundsUsed: number;
  readonly changeset: readonly ChangesetFile[];
  readonly worktreePath: string;
  readonly registeredWorktree: RegisteredWorktree;
}

function buildMergeBlockedResult(
  ctx: LoopContext,
  params: MergePhaseParams,
  reason: string,
  mergeResult: ExecuteMergeGateResult,
  reconciliation?: ReconcileRemoteMergeResult,
): Extract<SingleTicketLoopResult, { readonly status: "merge_blocked" }> {
  ctx.log("merge_gate", "Coordinator", "merge_blocked", reason);
  return {
    status: "merge_blocked",
    ticketId: ctx.options.ticket.ticketId,
    playbook: params.decision.playbook,
    playbookDecision: params.decision,
    ubModeDiscipline: params.discipline,
    prCreated: true,
    prNumber: params.prNumber,
    headSha: params.approvedHeadSha,
    reason,
    mergeResult,
    ...(reconciliation !== undefined ? { reconciliation } : {}),
    unlockDownstream: false,
    routeToHumanQueue: true,
    actionLog: [...ctx.actionLog],
  };
}

async function submitGateMerge(
  ctx: LoopContext,
  params: MergePhaseParams,
): Promise<ExecuteMergeGateResult> {
  return executeMergeGate({
    controlPlane: ctx.options.controlPlane,
    expectedEpoch: ctx.options.expectedEpoch,
    prNumber: params.prNumber,
    candidate: {
      runId: ctx.runId,
      ticketId: ctx.options.ticket.ticketId,
      round: params.approvedRound,
      expectedHeadSha: params.approvedHeadSha,
      expectedBaseBranch: ctx.targetBaseBranch,
      expectedBaseRefOid: ctx.targetBaseSha,
    },
    ci: ctx.options.ci,
    redLine: buildRedLineConfig(ctx, params.changeset),
    ...(ctx.options.circuitBreakers !== undefined
      ? { circuitBreakers: ctx.options.circuitBreakers }
      : {}),
    remote: ctx.options.remote,
  });
}

function resolveEffectiveLandingMode(
  ctx: LoopContext,
  prNumber: number,
): {
  readonly landingMode: "full_auto" | "candidate_pr_only";
  readonly reason: string;
} {
  const requestedMode = ctx.options.snapshot.executionMode;
  if (ctx.nativeMatrix !== undefined) {
    const eligibility = evaluateAutoMergeEligibility({
      matrix: ctx.nativeMatrix,
      requestedMode,
    });
    return {
      landingMode: eligibility.effectiveLandingMode,
      reason: eligibility.reason,
    };
  }
  return {
    landingMode: requestedMode,
    reason: `Verified PR #${prNumber} ready for Human Queue under candidate_pr_only mode`,
  };
}

function buildCandidatePrReadyResult(
  ctx: LoopContext,
  params: MergePhaseParams,
  reason: string,
): Extract<SingleTicketLoopResult, { readonly status: "candidate_pr_ready" }> {
  ctx.log("merge_gate", "Coordinator", "stop_candidate_pr_only", reason);
  return {
    status: "candidate_pr_ready",
    ticketId: ctx.options.ticket.ticketId,
    playbook: params.decision.playbook,
    playbookDecision: params.decision,
    ubModeDiscipline: params.discipline,
    prCreated: true,
    prNumber: params.prNumber,
    headBranch: params.headBranch,
    headSha: params.approvedHeadSha,
    roundsExecuted: params.roundsExecuted,
    fixRoundsUsed: params.fixRoundsUsed,
    unlockDownstream: false,
    routeToHumanQueue: true,
    actionLog: [...ctx.actionLog],
  };
}

function buildReconcileMergeOptions(
  ctx: LoopContext,
  params: MergePhaseParams,
): Parameters<typeof reconcileRemoteMerge>[0] {
  return {
    runId: ctx.runId,
    ticketId: ctx.options.ticket.ticketId,
    prNumber: params.prNumber,
    expectedBaseBranch: ctx.targetBaseBranch,
    expectedHeadSha: params.approvedHeadSha,
    remote: ctx.options.remote,
    ...(ctx.options.reconcileMaxPolls !== undefined
      ? { maxPolls: ctx.options.reconcileMaxPolls }
      : {}),
    ...(ctx.options.reconcilePollIntervalMs !== undefined
      ? { pollIntervalMs: ctx.options.reconcilePollIntervalMs }
      : {}),
    ...(ctx.options.sleep !== undefined ? { sleep: ctx.options.sleep } : {}),
    intentFence: {
      controlPlane: ctx.options.controlPlane,
      expectedEpoch: ctx.options.expectedEpoch,
    },
  };
}

async function runMergeReconcileCleanupPhase(
  ctx: LoopContext,
  params: MergePhaseParams,
): Promise<SingleTicketLoopResult> {
  const landing = resolveEffectiveLandingMode(ctx, params.prNumber);
  if (landing.landingMode === "candidate_pr_only") {
    return buildCandidatePrReadyResult(ctx, params, landing.reason);
  }

  const mergeFence = checkActiveRunFence(ctx, "submit merge gate");
  if (!mergeFence.ok) {
    return buildHaltedResult(ctx, mergeFence, {
      decision: params.decision,
      discipline: params.discipline,
      prNumber: params.prNumber,
      roundsExecuted: params.roundsExecuted,
      fixRoundsUsed: params.fixRoundsUsed,
    });
  }

  const mergeResult = await submitGateMerge(ctx, params);
  if (mergeResult.status !== "merge_submitted" && mergeResult.status !== "queued") {
    const reason =
      mergeResult.status === "merge_failed"
        ? mergeResult.error
        : mergeResult.reason;
    return buildMergeBlockedResult(ctx, params, reason, mergeResult);
  }

  const reconciliation = await reconcileRemoteMerge(
    buildReconcileMergeOptions(ctx, params),
  );

  if (reconciliation.status !== "merged") {
    return buildMergeBlockedResult(
      ctx,
      params,
      reconciliation.reason,
      mergeResult,
      reconciliation,
    );
  }

  const evidenceArtifactPaths = collectApprovedEvidencePaths(
    ctx.options.controlPlane,
    ctx.options.ticket.ticketId,
    params.approvedRound,
  );
  const cleanup = await runSafePostMergeCleanup({
    runId: ctx.runId,
    reconciliation,
    controlPlane: ctx.options.controlPlane,
    paths: ctx.options.controlPlane.inspect.paths,
    evidenceArtifactPaths,
    branchName: params.headBranch,
    worktreePath: params.worktreePath,
    registeredWorktrees: [params.registeredWorktree],
    executor: ctx.options.workspace.cleanupExecutor,
    ...(ctx.options.cleanupMaxAttempts !== undefined
      ? { maxAttempts: ctx.options.cleanupMaxAttempts }
      : {}),
  });
  ctx.log(
    "cleanup",
    "Coordinator",
    `post_merge_cleanup_${cleanup.code}`,
    `Landed SHA ${reconciliation.landedSha}; ledgerIntact=${String(cleanup.ledgerIntact)}, evidenceIntact=${String(cleanup.evidenceIntact)}`,
  );

  return {
    status: "merged",
    ticketId: ctx.options.ticket.ticketId,
    playbook: params.decision.playbook,
    playbookDecision: params.decision,
    ubModeDiscipline: params.discipline,
    prCreated: true,
    prNumber: params.prNumber,
    headBranch: params.headBranch,
    headSha: params.approvedHeadSha,
    landedSha: reconciliation.landedSha,
    roundsExecuted: params.roundsExecuted,
    fixRoundsUsed: params.fixRoundsUsed,
    mergeResult,
    reconciliation,
    cleanup,
    unlockDownstream: true,
    actionLog: [...ctx.actionLog],
  };
}

function routeTicketForLoop(ctx: LoopContext) {
  const { options } = ctx;
  return routeTicketPlaybook({
    controlPlane: options.controlPlane,
    expectedEpoch: options.expectedEpoch,
    holderId: "single-ticket-orchestrator",
    ticket: options.ticket,
  });
}

async function runCodeDeliveryPipeline(
  ctx: LoopContext,
  decision: PersistedPlaybookDecision,
  report: ResearcherReport,
): Promise<SingleTicketLoopResult> {
  const { options } = ctx;
  const discipline = buildUbModeDisciplineContext({
    ...(options.repoExplicitStandards !== undefined
      ? { repoExplicitStandards: options.repoExplicitStandards }
      : {}),
    toolProbe: options.toolProbe,
  });

  const prepared = await options.workspace.prepareTicketWorktree({
    runId: ctx.runId,
    ticketId: options.ticket.ticketId,
    baseBranch: ctx.targetBaseBranch,
  });
  const initialImpl = await runImplementerAttempt(ctx, {
    attempt: 1,
    cwd: prepared.worktreePath,
    branchName: prepared.branchName,
    decision,
    discipline,
    report,
    previousChangeset: [],
  });
  if (!initialImpl.ok) {
    return buildPrePrFailure(ctx, initialImpl, {
      decision,
      discipline,
    });
  }

  const prCreated = await createPrIdempotent(ctx, initialImpl.submission, report);
  if (!prCreated.ok) {
    return buildPrePrFailure(ctx, prCreated, {
      decision,
      discipline,
    });
  }

  const convergenceResult = await runConvergenceLoop(ctx, {
    decision,
    discipline,
    report,
    initialSubmission: initialImpl.submission,
    initialChangeset: initialImpl.changeset,
    worktreePath: prepared.worktreePath,
    branchName: prepared.branchName,
    prNumber: prCreated.prNumber,
  });
  if (!convergenceResult.converged) {
    return convergenceResult.breaker;
  }

  return runMergeReconcileCleanupPhase(ctx, {
    decision,
    discipline,
    prNumber: prCreated.prNumber,
    headBranch: initialImpl.submission.headBranch,
    approvedRound: convergenceResult.approvedRound,
    approvedHeadSha: convergenceResult.approvedHeadSha,
    roundsExecuted: convergenceResult.roundsExecuted,
    fixRoundsUsed: convergenceResult.fixRoundsUsed,
    changeset: convergenceResult.latestChangeset,
    worktreePath: prepared.worktreePath,
    registeredWorktree: prepared.registeredWorktree,
  });
}

export async function runSingleTicketLoop(
  options: RunSingleTicketLoopOptions,
): Promise<SingleTicketLoopResult> {
  const ctx = createLoopContext(options);
  const entryFence = checkActiveRunFence(ctx, "start ticket loop");
  if (!entryFence.ok) {
    return buildPrePrFailure(ctx, entryFence);
  }
  const routed = routeTicketForLoop(ctx);
  if (!routed.ok) {
    if (routed.code === "run_not_running") {
      return buildPrePrFailure(
        ctx,
        buildHaltedFailureFromInactive(routed.inactiveStatus, routed.reason),
      );
    }
    return buildPrePrBreaker(ctx, routed.code, routed.reason);
  }

  const decision = routed.decision;
  ctx.log(
    "playbook_route",
    "Coordinator",
    `lock_playbook_${decision.playbook}`,
    `Locked playbook "${decision.playbook}" (${decision.routingReason})`,
  );

  const research = await runResearchPhase(ctx, decision);
  if (!research.ok) {
    return buildPrePrFailure(ctx, research, { decision });
  }

  if (decision.nonCodeInvestigation) {
    return runInvestigationClosurePhase(ctx, decision, research.report);
  }
  return runCodeDeliveryPipeline(ctx, decision, research.report);
}
