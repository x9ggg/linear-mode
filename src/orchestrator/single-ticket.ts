import type {
  MergeGateRemotePort,
  PullRequestLifecyclePort,
} from "../adapters/github.ts";
import type {
  DispatchRoleOutcome,
  RoleDispatcher,
} from "../dispatch/role-dispatch.ts";
import {
  isNonEmptyString,
  isPlainRecord,
  isValidGitSha,
} from "../domain/guards.ts";
import { evaluateAutoMergeLockPolicy } from "../domain/landing-policy.ts";
import type {
  LinearModeConfig,
  PlaybookKind,
  RedLineCategory,
  RoleName,
} from "../domain/types.ts";
import {
  type CiGateConfig,
  type CircuitBreakerSignal,
  landVerifiedPullRequest,
  type LandVerifiedPullRequestResult,
  type PostMergeCleanupExecutor,
  type RegisteredWorktree,
} from "../gate/merge-gate.ts";
import {
  type AbsoluteHumanRule,
  type ChangesetFile,
  evaluateRedLines,
  type FileChangeStatus,
  type SpecRedLineAuthorization,
} from "../gate/redline.ts";
import {
  type AnonymizedRegressionItem,
  planBaseDriftReverifyAction,
  type PremiseAttackInput,
  recordRoundVerdictsAndFinalize,
  type ReviewerDispatchSpec,
  type ReviewRoundStartMode,
  type RoundDispatchPlan,
  startOrResumeReviewRound,
  type StartOrResumeReviewRoundResult,
  submitPremiseReflections,
  type TriggeredPremiseFailure,
  validateVerifierCheckout,
  type VerifierCheckoutState,
  type VerifierDispatchSpec,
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
import type { SerializedVerificationLock } from "./scheduler.ts";
import { snapshotExecutionTiming } from "../state/budget.ts";
import type {
  InactiveRunResult,
  InactiveRunStatus,
  RunCheckpoint,
  RunControlPlane,
  RunStatus,
} from "../state/checkpoint.ts";
import type {
  ExecuteExternalWriteResult,
  RemoteArtifactRef,
} from "../state/intents.ts";
import { prepareDispatchArtifactPath } from "../state/paths.ts";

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

export interface SingleTicketRemoteAdapter
  extends MergeGateRemotePort,
    PullRequestLifecyclePort {
  closeTicketIssue?(input: {
    readonly ticketId: string;
    readonly reason: string;
    readonly artifactIds: readonly string[];
  }): Promise<void> | void;
}

export type BaseDriftRebaseOutcome =
  | {
      readonly status: "rebased";
      readonly headSha: string;
      readonly changeset?: RedLineChangeset;
    }
  | {
      readonly status: "merge_conflict";
      readonly reason: string;
      readonly conflictingFiles?: readonly string[];
    };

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
  rebaseOntoBase?(input: {
    readonly runId: string;
    readonly ticketId: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly baseBranch: string;
    readonly targetBaseSha: string;
  }): Promise<BaseDriftRebaseOutcome> | BaseDriftRebaseOutcome;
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

export interface RunSingleTicketLoopOptions {
  readonly snapshot: FrozenRunSnapshot;
  readonly config: LinearModeConfig;
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly dispatcher: RoleDispatcher;
  readonly ticket: SingleTicketInput;
  readonly ci: CiGateConfig;
  readonly remote: SingleTicketRemoteAdapter;
  readonly workspace: SingleTicketWorkspaceAdapter;
  readonly toolProbe: UbModeToolProbe;
  readonly repoExplicitStandards?: readonly string[];
  readonly circuitBreakers?: readonly CircuitBreakerSignal[];
  readonly verificationLock?: SerializedVerificationLock;
  readonly resolveChangeset?: (params: {
    readonly headSha: string;
    readonly round: number;
    readonly reported: RedLineChangeset;
  }) => Promise<RedLineChangeset> | RedLineChangeset;
  readonly policyVersion?: string;
  readonly targetBaseBranch?: string;
  readonly targetBaseSha?: string;
  readonly maxRequeuePerTicket?: number;
  readonly landingPhase?: "inline" | "deferred";
  readonly nowMs?: () => number;
  readonly cleanupMaxAttempts?: number;
  readonly reconcileMaxPolls?: number;
  readonly reconcilePollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface DeferredLandingCandidate {
  readonly decision: PersistedPlaybookDecision;
  readonly discipline: UbModeDisciplineContext;
  readonly report?: ResearcherReport;
  readonly prNumber: number;
  readonly headBranch: string;
  readonly approvedRound: number;
  readonly approvedHeadSha: string;
  readonly roundsExecuted: number;
  readonly fixRoundsUsed: number;
  readonly baseDriftRequeuesUsed?: number;
  readonly changeset: readonly ChangesetFile[];
  readonly worktreePath: string;
  readonly registeredWorktree: RegisteredWorktree;
  readonly targetBaseBranch: string;
  readonly targetBaseSha: string;
}

export interface ReverifyAfterBaseDriftOptions {
  readonly refreshedBaseSha: string;
  readonly refreshedHeadSha?: string;
  readonly refreshedChangeset?: RedLineChangeset;
  readonly report?: ResearcherReport;
}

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
      readonly baseDriftRequeuesUsed?: number;
      readonly landing: Extract<
        LandVerifiedPullRequestResult,
        { readonly status: "merged" }
      >;
      readonly unlockDownstream: true;
      readonly actionLog: readonly ActionLogEntry[];
    }
  | {
      readonly status: "ready_to_land";
      readonly ticketId: string;
      readonly playbook: PlaybookKind;
      readonly playbookDecision: PersistedPlaybookDecision;
      readonly ubModeDiscipline: UbModeDisciplineContext;
      readonly prCreated: true;
      readonly prNumber: number;
      readonly headBranch: string;
      readonly headSha: string;
      readonly targetBranch: string;
      readonly targetBaseSha: string;
      readonly roundsExecuted: number;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed?: number;
      readonly candidate: DeferredLandingCandidate;
      readonly unlockDownstream: false;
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
      readonly baseDriftRequeuesUsed?: number;
      readonly unlockDownstream: false;
      readonly routeToHumanQueue: true;
      readonly actionLog: readonly ActionLogEntry[];
    }
  | {
      readonly status: "human_queue";
      readonly ticketId: string;
      readonly code: "merge_conflict" | "max_base_drift_requeues_exceeded";
      readonly reason: string;
      readonly playbook: PlaybookKind;
      readonly playbookDecision: PersistedPlaybookDecision;
      readonly ubModeDiscipline: UbModeDisciplineContext;
      readonly prCreated: true;
      readonly prNumber: number;
      readonly headSha: string;
      readonly roundsExecuted: number;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly conflictingFiles?: readonly string[];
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
      readonly landing: LandVerifiedPullRequestResult;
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
  readonly actionLog: ActionLogEntry[];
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

function createLoopContext(options: RunSingleTicketLoopOptions): LoopContext {
  const actionLog: ActionLogEntry[] = [];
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
    actionLog,
    log(phase, actor, action, reason) {
      actionLog.push({
        timestamp: options.controlPlane.inspect.now(),
        phase,
        actor,
        action,
        reason,
      });
    },
    nowMs:
      options.nowMs !== undefined
        ? options.nowMs
        : () => options.controlPlane.inspect.nowMs(),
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

function recordBudgetCounterIfEnabled(
  ctx: LoopContext,
  counter: "codeFixRounds",
): void {
  ctx.options.controlPlane
    .lease(ctx.options.expectedEpoch, "single-ticket-orchestrator")
    .recordTicketCounter({
      ticketId: ctx.options.ticket.ticketId,
      counter,
      nowMs: ctx.nowMs(),
    });
}

interface DispatchManagedRoleParams {
  readonly role: RoleName;
  readonly seatId: string;
  readonly attempt: number;
  readonly cwd: string;
  readonly subject: string;
  readonly prompt: string;
  readonly targetArtifactPath?: string;
}

interface DispatchManagedRoleWithArtifactParams {
  readonly role: Exclude<RoleName, "Reviewer">;
  readonly seatId: string;
  readonly attempt: number;
  readonly cwd: string;
  readonly subject: string;
  readonly payload: object;
  readonly artifactSuffix?: string;
}

type ManagedRoleDispatchResult =
  | { readonly ok: true; readonly replyBody: string }
  | StepFailure;

function mapDispatchOutcome(
  ctx: LoopContext,
  params: DispatchManagedRoleParams,
  outcome: DispatchRoleOutcome,
): ManagedRoleDispatchResult {
  if (outcome.status === "completed") {
    if (outcome.downgraded) {
      ctx.log(
        "tier_fallback",
        "Coordinator",
        `switch_${params.role.toLowerCase()}_secondary`,
        `Switched ${params.role} (${params.seatId}) from primary to secondary via ${outcome.fallbackMode ?? "soft"} handoff`,
      );
    }
    return { ok: true, replyBody: outcome.replyBody };
  }
  if (outcome.status === "lease_inactive") {
    return {
      ok: false,
      halted: true,
      runStatus: outcome.runStatus,
      code: outcome.code,
      reason: outcome.reason,
    };
  }
  if (outcome.status === "budget_exhausted") {
    return { ok: false, code: outcome.code, reason: outcome.reason };
  }
  if (outcome.classification?.status === "hard_exhausted") {
    ctx.log(
      "health",
      "Coordinator",
      `health_${outcome.classification.reason}`,
      outcome.classification.message,
    );
  }
  return { ok: false, code: outcome.code, reason: outcome.reason };
}

async function dispatchManagedRole(
  ctx: LoopContext,
  params: DispatchManagedRoleParams,
): Promise<ManagedRoleDispatchResult> {
  const outcome = await ctx.options.dispatcher.dispatchRole({
    ticketId: ctx.options.ticket.ticketId,
    role: params.role,
    seatId: params.seatId,
    attempt: params.attempt,
    cwd: params.cwd,
    subject: params.subject,
    prompt: params.prompt,
    ...(params.targetArtifactPath !== undefined
      ? { targetArtifactPath: params.targetArtifactPath }
      : {}),
    fallbackBaseRef: ctx.targetBaseBranch,
    nowMs: ctx.nowMs(),
  });
  return mapDispatchOutcome(ctx, params, outcome);
}

async function dispatchManagedRoleWithArtifact(
  ctx: LoopContext,
  params: DispatchManagedRoleWithArtifactParams,
): Promise<ManagedRoleDispatchResult> {
  const targetArtifactPath = prepareDispatchArtifactPath(
    ctx.options.controlPlane.inspect.paths,
    {
      ticketId: ctx.options.ticket.ticketId,
      role: params.role,
      seatId: params.seatId,
      attempt: params.attempt,
      ...(params.artifactSuffix !== undefined
        ? { suffix: params.artifactSuffix }
        : {}),
    },
  );
  return dispatchManagedRole(ctx, {
    role: params.role,
    seatId: params.seatId,
    attempt: params.attempt,
    cwd: params.cwd,
    subject: params.subject,
    prompt: JSON.stringify({
      ...params.payload,
      targetArtifactPath,
    }),
    targetArtifactPath,
  });
}

function setTicketTimingPhaseIfBudgeted(
  ctx: LoopContext,
  phase: "active" | "queued" | "completed",
): void {
  const checkpoint = ctx.options.controlPlane.inspect.checkpointIfExists();
  if (checkpoint?.budget?.tickets[ctx.options.ticket.ticketId] === undefined) {
    return;
  }
  ctx.options.controlPlane
    .lease(ctx.options.expectedEpoch, "single-ticket-orchestrator")
    .setTicketTimingPhase({
      ticketId: ctx.options.ticket.ticketId,
      phase,
      nowMs: ctx.nowMs(),
    });
}

function isMergeBlockedWaitingForRequeue(
  landing: LandVerifiedPullRequestResult,
): boolean {
  return (
    landing.status === "queued" ||
    (landing.status === "rejected" && landing.code === "base_ref_drifted")
  );
}

const TERMINAL_TICKET_TIMING_STATUSES: ReadonlySet<
  SingleTicketLoopResult["status"]
> = new Set([
  "merged",
  "closed_investigation",
  "candidate_pr_ready",
  "human_queue",
  "circuit_breaker",
  "merge_blocked",
]);

function finalizeTicketTimingPhase(
  ctx: LoopContext,
  result: SingleTicketLoopResult,
): SingleTicketLoopResult {
  if (
    result.status === "ready_to_land" ||
    (result.status === "merge_blocked" &&
      isMergeBlockedWaitingForRequeue(result.landing))
  ) {
    setTicketTimingPhaseIfBudgeted(ctx, "queued");
  } else if (TERMINAL_TICKET_TIMING_STATUSES.has(result.status)) {
    setTicketTimingPhaseIfBudgeted(ctx, "completed");
  }
  return result;
}

interface RoundTicketPhaseTracker {
  enterActiveSeat(): void;
  leaveActiveSeat(): void;
  enterVerificationWait(): void;
  leaveVerificationWait(): void;
}

function createRoundTicketPhaseTracker(
  ctx: LoopContext,
): RoundTicketPhaseTracker {
  let activeSeats = 0;
  let waitingVerifiers = 0;

  function syncPhase(): void {
    if (activeSeats === 0 && waitingVerifiers > 0) {
      setTicketTimingPhaseIfBudgeted(ctx, "queued");
    } else if (activeSeats > 0) {
      setTicketTimingPhaseIfBudgeted(ctx, "active");
    }
  }

  return {
    enterActiveSeat() {
      activeSeats += 1;
      syncPhase();
    },
    leaveActiveSeat() {
      activeSeats = Math.max(0, activeSeats - 1);
      syncPhase();
    },
    enterVerificationWait() {
      waitingVerifiers += 1;
      syncPhase();
    },
    leaveVerificationWait() {
      waitingVerifiers = Math.max(0, waitingVerifiers - 1);
      syncPhase();
    },
  };
}

function snapshotTicketPausedMs(ctx: LoopContext, nowMs: number): number {
  const ticket =
    ctx.options.controlPlane.inspect.checkpointIfExists()?.budget?.tickets[
      ctx.options.ticket.ticketId
    ];
  return ticket !== undefined
    ? snapshotExecutionTiming(ticket, nowMs).pausedDurationMs
    : 0;
}

function recordFirstVerificationIfBudgeted(
  ctx: LoopContext,
  spec: VerifierDispatchSpec,
  startedAtMs: number,
  completedAtMs: number,
  pausedDuringAttemptMs: number,
): void {
  const elapsedMs = Math.max(
    0,
    completedAtMs - startedAtMs - pausedDuringAttemptMs,
  );
  const checkpoint = ctx.options.controlPlane.inspect.checkpointIfExists();
  if (checkpoint?.budget !== undefined) {
    const recorded = ctx.options.controlPlane
      .lease(ctx.options.expectedEpoch, "single-ticket-orchestrator")
      .recordFirstVerificationTiming({
        ticketId: spec.ticketId,
        round: spec.round,
        seatId: spec.seatId,
        startedAtMs,
        completedAtMs,
        pausedDuringAttemptMs,
      });
    if (recorded.active && recorded.updated) {
      ctx.log(
        "verify",
        spec.seatId,
        "first_verification_timing",
        `Recorded first verification / cold-build elapsed time: ${elapsedMs}ms (round ${spec.round})`,
      );
    }
  }
}

async function runWithTrackedActiveSeat<T>(
  tracker: RoundTicketPhaseTracker,
  task: () => Promise<T>,
): Promise<T> {
  tracker.enterActiveSeat();
  try {
    return await task();
  } finally {
    tracker.leaveActiveSeat();
  }
}

async function runWithVerificationLock<T>(
  ctx: LoopContext,
  tracker: RoundTicketPhaseTracker,
  task: () => Promise<T>,
): Promise<T> {
  const lock = ctx.options.verificationLock;
  if (lock === undefined) {
    return runWithTrackedActiveSeat(tracker, task);
  }
  return lock.runExclusive(
    ctx.options.ticket.ticketId,
    () => runWithTrackedActiveSeat(tracker, task),
    {
      onWaitStart: () => tracker.enterVerificationWait(),
      onWaitEnd: () => tracker.leaveVerificationWait(),
    },
  );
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
  const dispatched = await dispatchManagedRoleWithArtifact(ctx, {
    role: "Researcher",
    seatId: "researcher",
    attempt: 1,
    cwd: ctx.options.workspace.repoDir,
    subject: `Research ${ctx.options.ticket.ticketId}`,
    payload: {
      ticketId: ctx.options.ticket.ticketId,
      title: ctx.options.ticket.title,
      body: ctx.options.ticket.body,
      playbook: decision.playbook,
      checklist: decision.checklist.checklistItems,
      optionalMode: decision.optionalMode,
      acceptanceCriteria: ctx.options.ticket.acceptanceCriteria,
    },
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
  const dispatched = await runWithVerificationLock(
    ctx,
    createRoundTicketPhaseTracker(ctx),
    () =>
      dispatchManagedRoleWithArtifact(ctx, {
        role: "Verifier",
        seatId: verifierSeat.seatId,
        attempt: 1,
        artifactSuffix: "investigation",
        cwd: ctx.options.workspace.repoDir,
        subject: `Verify investigation ${ctx.options.ticket.ticketId}`,
        payload: {
          ticketId: ctx.options.ticket.ticketId,
          acceptanceCriteria: ctx.options.ticket.acceptanceCriteria,
          artifacts: report.artifacts,
          evidenceMapping: report.evidenceMapping,
        },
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

interface FixPromptContext {
  readonly nextFixRound: number;
  readonly regressionChecklist: readonly AnonymizedRegressionItem[];
  readonly triggeredPremises?: readonly TriggeredPremiseFailure[];
}

interface ImplementerAttemptParams {
  readonly attempt: number;
  readonly cwd: string;
  readonly branchName: string;
  readonly decision: PersistedPlaybookDecision;
  readonly discipline: UbModeDisciplineContext;
  readonly report?: ResearcherReport;
  readonly previousChangeset: RedLineChangeset;
  readonly convergence?: FixPromptContext;
}

function buildImplementerPromptPayload(
  ctx: LoopContext,
  params: ImplementerAttemptParams,
) {
  const triggeredPremises = params.convergence?.triggeredPremises;
  const needsAttack =
    triggeredPremises !== undefined && triggeredPremises.length > 0;
  return {
    ticketId: ctx.options.ticket.ticketId,
    title: ctx.options.ticket.title,
    body: ctx.options.ticket.body,
    branchName: params.branchName,
    baseBranch: ctx.targetBaseBranch,
    playbook: params.decision.playbook,
    checklist: params.decision.checklist.checklistItems,
    optionalMode: params.decision.optionalMode,
    ...(params.report !== undefined
      ? {
          researchNotesPath: params.report.researchNotesPath,
          interfaceDesignSummary: params.report.interfaceDesignSummary,
        }
      : {
          interfaceDesignSummary: `Post-approval base-drift re-verification for ${ctx.options.ticket.ticketId}`,
        }),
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
          triggeredPremises,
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
  const dispatched = await dispatchManagedRoleWithArtifact(ctx, {
    role: "Implementer",
    seatId: "implementer",
    attempt: params.attempt,
    cwd: params.cwd,
    subject:
      params.attempt === 1
        ? `Implement ${ctx.options.ticket.ticketId}`
        : `Fix round ${params.attempt - 1} for ${ctx.options.ticket.ticketId}`,
    payload: buildImplementerPromptPayload(ctx, params),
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

type SeatExecutionOutcome =
  | { readonly kind: "verdict"; readonly payload: unknown }
  | { readonly kind: "checkout_rejected" }
  | { readonly kind: "dispatch_failed"; readonly failure: StepFailure };

async function executeReviewerSeat(
  ctx: LoopContext,
  spec: ReviewerDispatchSpec,
  tracker: RoundTicketPhaseTracker,
): Promise<SeatExecutionOutcome> {
  return runWithTrackedActiveSeat(tracker, async () => {
    const dispatched = await dispatchManagedRole(ctx, {
      role: "Reviewer",
      seatId: spec.seatId,
      attempt: spec.round,
      cwd: ctx.options.workspace.repoDir,
      subject: `Review ${spec.ticketId} round ${spec.round}`,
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

async function executeVerifierSeat(
  ctx: LoopContext,
  spec: VerifierDispatchSpec,
  tracker: RoundTicketPhaseTracker,
): Promise<SeatExecutionOutcome> {
  return runWithVerificationLock(ctx, tracker, async () => {
    const verifyStartedAtMs = ctx.nowMs();
    const pausedBeforeMs = snapshotTicketPausedMs(ctx, verifyStartedAtMs);
    const checkout = await ctx.options.workspace.prepareVerifierCheckout({
      runId: spec.runId,
      ticketId: spec.ticketId,
      round: spec.round,
      seatId: spec.seatId,
      headSha: spec.headSha,
    });
    const check = validateVerifierCheckout(checkout.checkoutState, spec.headSha);
    if (!check.valid) {
      ctx.log("verify", spec.seatId, "checkout_rejected", check.reason);
      return { kind: "checkout_rejected" };
    }
    const dispatched = await dispatchManagedRoleWithArtifact(ctx, {
      role: "Verifier",
      seatId: spec.seatId,
      attempt: spec.round,
      cwd: checkout.cwd,
      subject: `Verify ${spec.ticketId} round ${spec.round}`,
      payload: spec,
    });
    const completedAtMs = ctx.nowMs();
    const shouldRecordAttempt =
      dispatched.ok ||
      (dispatched.code !== "budget_exceeded" && dispatched.halted !== true);
    if (shouldRecordAttempt) {
      const pausedDeltaMs = Math.max(
        0,
        snapshotTicketPausedMs(ctx, completedAtMs) - pausedBeforeMs,
      );
      recordFirstVerificationIfBudgeted(
        ctx,
        spec,
        verifyStartedAtMs,
        completedAtMs,
        pausedDeltaMs,
      );
    }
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

async function postPrRoundCommentIfAuthorized(
  ctx: LoopContext,
  prNumber: number,
  redactedComment: string,
): Promise<{ readonly ok: true } | RunHaltFailure> {
  if (!ctx.options.snapshot.authorizedWrites.includes("comment_pr")) {
    return { ok: true };
  }
  const commentFence = checkActiveRunFence(ctx, "comment on pull request");
  if (!commentFence.ok) {
    return commentFence;
  }
  await ctx.options.remote.commentPullRequest(prNumber, redactedComment);
  return { ok: true };
}

type RecordedRoundResult = Extract<
  ReturnType<typeof recordRoundVerdictsAndFinalize>,
  { readonly ok: true }
>;

async function executeReviewAndVerificationRound(
  ctx: LoopContext,
  dispatchPlan: RoundDispatchPlan,
  prNumber: number,
): Promise<{ readonly ok: true; readonly recorded: RecordedRoundResult } | StepFailure> {
  const phaseTracker = createRoundTicketPhaseTracker(ctx);
  const seatOutcomes = await Promise.all([
    ...dispatchPlan.reviewers.map((revSpec) =>
      executeReviewerSeat(ctx, revSpec, phaseTracker),
    ),
    ...dispatchPlan.verifiers.map((verSpec) =>
      executeVerifierSeat(ctx, verSpec, phaseTracker),
    ),
  ]);

  const dispatchFailure = findSeatDispatchFailure(seatOutcomes);
  const verdicts = seatOutcomes
    .filter(
      (
        outcome,
      ): outcome is Extract<SeatExecutionOutcome, { readonly kind: "verdict" }> =>
        outcome.kind === "verdict" && outcome.payload !== undefined,
    )
    .map((outcome) => outcome.payload);

  const recorded = recordRoundVerdictsAndFinalize({
    controlPlane: ctx.options.controlPlane,
    expectedEpoch: ctx.options.expectedEpoch,
    holderId: "single-ticket-orchestrator",
    ticketId: dispatchPlan.ticketId,
    round: dispatchPlan.round,
    verdicts,
    ...(dispatchFailure !== undefined
      ? { failedDispatchReason: dispatchFailure.code }
      : {}),
    maxFixRounds: ctx.options.snapshot.budgets.maxFixRounds,
  });

  if (dispatchFailure !== undefined) {
    return dispatchFailure;
  }
  if (!recorded.ok) {
    if (recorded.code === "run_not_running") {
      return buildHaltedFailureFromInactive(
        recorded.inactiveStatus,
        recorded.reason,
      );
    }
    return { ok: false, code: recorded.code, reason: recorded.reason };
  }

  const commentRes = await postPrRoundCommentIfAuthorized(
    ctx,
    prNumber,
    recorded.redactedPrComment,
  );
  if (!commentRes.ok) {
    return commentRes;
  }

  ctx.log(
    "review_verify",
    "Coordinator",
    `round_${dispatchPlan.round}_${recorded.evaluation.verdict.toLowerCase()}`,
    recorded.evaluation.reason,
  );
  return { ok: true, recorded };
}

interface ConvergenceLoopParams {
  readonly decision: PersistedPlaybookDecision;
  readonly discipline: UbModeDisciplineContext;
  readonly report?: ResearcherReport;
  readonly initialSubmission: ImplementerSubmission;
  readonly initialChangeset: RedLineChangeset;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly prNumber: number;
}

interface PendingFixStep {
  readonly lastFailedRound: number;
  readonly nextFixRound: number;
  readonly fixRoundsUsed: number;
  readonly roundsExecuted: number;
  readonly regressionChecklist: readonly AnonymizedRegressionItem[];
  readonly triggeredPremises?: readonly TriggeredPremiseFailure[];
}

function mapLedgerErrorToPostPrBreaker(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  err: {
    readonly code: string;
    readonly reason: string;
    readonly inactiveStatus?: InactiveRunStatus;
  },
  counts: { readonly roundsExecuted: number; readonly fixRoundsUsed: number },
): SingleTicketLoopResult {
  if (err.code === "run_not_running") {
    return buildPostPrFailure(
      ctx,
      params,
      buildHaltedFailureFromInactive(err.inactiveStatus, err.reason),
      counts,
    );
  }
  return buildPostPrBreaker(ctx, params, err.code, err.reason, counts);
}

async function executeFixRoundStep(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  pendingFix: PendingFixStep,
  previousChangeset: RedLineChangeset,
): Promise<
  | {
      readonly ok: true;
      readonly nextDispatchPlan: RoundDispatchPlan;
      readonly counts: { readonly roundsExecuted: number; readonly fixRoundsUsed: number };
      readonly changeset: RedLineChangeset;
    }
  | { readonly ok: false; readonly breaker: SingleTicketLoopResult }
> {
  const counts = {
    roundsExecuted: pendingFix.roundsExecuted,
    fixRoundsUsed: pendingFix.fixRoundsUsed,
  };
  recordBudgetCounterIfEnabled(ctx, "codeFixRounds");
  const fixResult = await runImplementerAttempt(ctx, {
    attempt: pendingFix.nextFixRound + 1,
    cwd: params.worktreePath,
    branchName: params.branchName,
    decision: params.decision,
    discipline: params.discipline,
    ...(params.report !== undefined ? { report: params.report } : {}),
    previousChangeset,
    convergence: pendingFix,
  });
  if (!fixResult.ok) {
    return {
      ok: false,
      breaker: buildPostPrFailure(ctx, params, fixResult, counts),
    };
  }

  const reflected = submitPremiseReflections({
    controlPlane: ctx.options.controlPlane,
    expectedEpoch: ctx.options.expectedEpoch,
    holderId: "single-ticket-orchestrator",
    ticketId: ctx.options.ticket.ticketId,
    attacks: fixResult.submission.premiseAttacks,
    maxFixRounds: ctx.options.snapshot.budgets.maxFixRounds,
  });
  if (!reflected.ok) {
    return {
      ok: false,
      breaker: mapLedgerErrorToPostPrBreaker(ctx, params, reflected, counts),
    };
  }

  const updateFence = checkActiveRunFence(ctx, "update pull request head");
  if (!updateFence.ok) {
    return {
      ok: false,
      breaker: buildPostPrFailure(ctx, params, updateFence, counts),
    };
  }

  await ctx.options.remote.updatePullRequestHead({
    prNumber: params.prNumber,
    headBranch: fixResult.submission.headBranch,
    headSha: fixResult.submission.headSha,
  });

  const openedNext = openConvergenceRoundInLedger(
    ctx,
    fixResult.submission.headSha,
    "open_fix_round",
  );
  if (!openedNext.ok) {
    return {
      ok: false,
      breaker: mapLedgerErrorToPostPrBreaker(ctx, params, openedNext, counts),
    };
  }
  assertInvariant(
    openedNext.action === "dispatch_round",
    "open_fix_round must return dispatch_round on success",
  );
  return {
    ok: true,
    nextDispatchPlan: openedNext.dispatchPlan,
    counts: {
      roundsExecuted: openedNext.roundsExecuted,
      fixRoundsUsed: openedNext.fixRoundsUsed,
    },
    changeset: fixResult.changeset,
  };
}

type ConvergenceLoopOutcome =
  | {
      readonly converged: true;
      readonly approvedRound: number;
      readonly approvedHeadSha: string;
      readonly approvedBaseRefOid?: string;
      readonly fixRoundsUsed: number;
      readonly baseDriftRequeuesUsed: number;
      readonly roundsExecuted: number;
      readonly latestChangeset: RedLineChangeset;
    }
  | { readonly converged: false; readonly breaker: SingleTicketLoopResult };

function buildHumanQueueResult(
  ctx: LoopContext,
  details: {
    readonly decision: PersistedPlaybookDecision;
    readonly discipline: UbModeDisciplineContext;
    readonly prNumber: number;
    readonly headSha: string;
    readonly code: "merge_conflict" | "max_base_drift_requeues_exceeded";
    readonly reason: string;
    readonly roundsExecuted: number;
    readonly fixRoundsUsed: number;
    readonly baseDriftRequeuesUsed: number;
    readonly conflictingFiles?: readonly string[];
  },
): Extract<SingleTicketLoopResult, { readonly status: "human_queue" }> {
  ctx.log("human_queue", "Coordinator", details.code, details.reason);
  return {
    status: "human_queue",
    ticketId: ctx.options.ticket.ticketId,
    code: details.code,
    reason: details.reason,
    playbook: details.decision.playbook,
    playbookDecision: details.decision,
    ubModeDiscipline: details.discipline,
    prCreated: true,
    prNumber: details.prNumber,
    headSha: details.headSha,
    roundsExecuted: details.roundsExecuted,
    fixRoundsUsed: details.fixRoundsUsed,
    baseDriftRequeuesUsed: details.baseDriftRequeuesUsed,
    ...(details.conflictingFiles !== undefined
      ? { conflictingFiles: details.conflictingFiles }
      : {}),
    unlockDownstream: false,
    routeToHumanQueue: true,
    actionLog: [...ctx.actionLog],
  };
}

function buildCircuitBreakerConvergence(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  info: {
    readonly breakerReason: string;
    readonly maxFixRounds: number;
    readonly roundsExecuted: number;
    readonly fixRoundsUsed: number;
  },
): ConvergenceLoopOutcome {
  return {
    converged: false,
    breaker: buildPostPrBreaker(
      ctx,
      params,
      info.breakerReason,
      `Exceeded max code-fix rounds (${info.maxFixRounds}) with remaining blocking defects`,
      {
        roundsExecuted: info.roundsExecuted,
        fixRoundsUsed: info.fixRoundsUsed,
      },
    ),
  };
}

interface ConvergenceLoopCursor {
  readonly pendingDispatch: RoundDispatchPlan | undefined;
  readonly pendingCounts: {
    readonly roundsExecuted: number;
    readonly fixRoundsUsed: number;
  };
  readonly pendingFix: PendingFixStep | undefined;
}

function openConvergenceRoundInLedger(
  ctx: LoopContext,
  headSha: string,
  mode: ReviewRoundStartMode,
  baseRefOidOverride?: string,
) {
  return startOrResumeReviewRound({
    controlPlane: ctx.options.controlPlane,
    expectedEpoch: ctx.options.expectedEpoch,
    holderId: "single-ticket-orchestrator",
    runId: ctx.runId,
    ticketId: ctx.options.ticket.ticketId,
    headSha,
    baseRefOid: baseRefOidOverride ?? ctx.targetBaseSha,
    requiredSeats: ctx.options.dispatcher.resolveRequiredSeats(),
    policyVersion: ctx.policyVersion,
    maxFixRounds: ctx.options.snapshot.budgets.maxFixRounds,
    ...(ctx.options.maxRequeuePerTicket !== undefined
      ? { maxRequeuePerTicket: ctx.options.maxRequeuePerTicket }
      : {}),
    mode,
  });
}

function mapStartReviewResultToLoopInit(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  started: ReturnType<typeof startOrResumeReviewRound>,
  latestChangeset: RedLineChangeset,
):
  | { readonly kind: "done"; readonly outcome: ConvergenceLoopOutcome }
  | { readonly kind: "active"; readonly cursor: ConvergenceLoopCursor } {
  if (!started.ok) {
    return {
      kind: "done",
      outcome: {
        converged: false,
        breaker: mapLedgerErrorToPostPrBreaker(ctx, params, started, {
          roundsExecuted: 0,
          fixRoundsUsed: 0,
        }),
      },
    };
  }
  if (started.action === "approved") {
    return {
      kind: "done",
      outcome: {
        converged: true,
        approvedRound: started.approvedRound,
        approvedHeadSha: started.approvedHeadSha,
        ...(started.approvedBaseRefOid !== undefined
          ? { approvedBaseRefOid: started.approvedBaseRefOid }
          : {}),
        fixRoundsUsed: started.fixRoundsUsed,
        baseDriftRequeuesUsed: started.baseDriftRequeuesUsed,
        roundsExecuted: started.roundsExecuted,
        latestChangeset,
      },
    };
  }
  if (started.action === "human_queue") {
    return {
      kind: "done",
      outcome: {
        converged: false,
        breaker: buildHumanQueueResult(ctx, {
          decision: params.decision,
          discipline: params.discipline,
          prNumber: params.prNumber,
          headSha: started.approvedHeadSha ?? params.initialSubmission.headSha,
          code: started.reasonCode,
          reason: started.reason,
          roundsExecuted: started.roundsExecuted,
          fixRoundsUsed: started.fixRoundsUsed,
          baseDriftRequeuesUsed: started.baseDriftRequeuesUsed,
        }),
      },
    };
  }
  if (started.action === "circuit_breaker") {
    return {
      kind: "done",
      outcome: buildCircuitBreakerConvergence(ctx, params, started),
    };
  }
  if (started.action === "dispatch_round") {
    return {
      kind: "active",
      cursor: {
        pendingDispatch: started.dispatchPlan,
        pendingCounts: {
          roundsExecuted: started.roundsExecuted,
          fixRoundsUsed: started.fixRoundsUsed,
        },
        pendingFix: undefined,
      },
    };
  }
  return {
    kind: "active",
    cursor: {
      pendingDispatch: undefined,
      pendingCounts: {
        roundsExecuted: started.roundsExecuted,
        fixRoundsUsed: started.fixRoundsUsed,
      },
      pendingFix: started,
    },
  };
}

async function syncPrHeadIfNeededForReverify(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  counts: { readonly roundsExecuted: number; readonly fixRoundsUsed: number },
  headShaOverride?: string,
): Promise<SingleTicketLoopResult | undefined> {
  const updateFence = checkActiveRunFence(ctx, "update pull request head");
  if (!updateFence.ok) {
    return buildPostPrFailure(ctx, params, updateFence, counts);
  }
  await ctx.options.remote.updatePullRequestHead({
    prNumber: params.prNumber,
    headBranch: params.initialSubmission.headBranch,
    headSha: headShaOverride ?? params.initialSubmission.headSha,
  });
  return undefined;
}

function isPostApprovalDriftStart(
  initialMode: "start_or_resume" | "reverify_after_base_drift",
  started: StartOrResumeReviewRoundResult,
  targetBaseSha: string,
): started is Extract<
  StartOrResumeReviewRoundResult,
  { readonly ok: true; readonly action: "approved" }
> {
  return (
    initialMode === "start_or_resume" &&
    started.ok &&
    started.action === "approved" &&
    started.approvedBaseRefOid !== undefined &&
    started.approvedBaseRefOid !== targetBaseSha
  );
}

function buildSyntheticDriftCandidate(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  approved: Extract<
    StartOrResumeReviewRoundResult,
    { readonly ok: true; readonly action: "approved" }
  >,
  latestChangeset: RedLineChangeset,
): DeferredLandingCandidate {
  return {
    decision: params.decision,
    discipline: params.discipline,
    ...(params.report !== undefined ? { report: params.report } : {}),
    prNumber: params.prNumber,
    headBranch: params.branchName,
    worktreePath: params.worktreePath,
    registeredWorktree: { runId: ctx.runId, worktreePath: params.worktreePath },
    targetBaseBranch: ctx.targetBaseBranch,
    targetBaseSha: approved.approvedBaseRefOid ?? ctx.targetBaseSha,
    approvedRound: approved.approvedRound,
    approvedHeadSha: approved.approvedHeadSha,
    fixRoundsUsed: approved.fixRoundsUsed,
    baseDriftRequeuesUsed: approved.baseDriftRequeuesUsed,
    roundsExecuted: approved.roundsExecuted,
    changeset: latestChangeset,
  };
}

async function transitionApprovedRestartOnBaseDrift(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  approved: Extract<
    StartOrResumeReviewRoundResult,
    { readonly ok: true; readonly action: "approved" }
  >,
  latestChangeset: RedLineChangeset,
): Promise<
  | {
      readonly ok: true;
      readonly started: StartOrResumeReviewRoundResult;
      readonly latestChangeset: RedLineChangeset;
    }
  | { readonly ok: false; readonly outcome: ConvergenceLoopOutcome }
> {
  const candidate = buildSyntheticDriftCandidate(
    ctx,
    params,
    approved,
    latestChangeset,
  );
  const autoDriftOpts: ReverifyAfterBaseDriftOptions = {
    refreshedBaseSha: ctx.targetBaseSha,
    ...(params.initialSubmission.headSha !== approved.approvedHeadSha
      ? { refreshedHeadSha: params.initialSubmission.headSha }
      : {}),
  };
  const prepared = await prepareDriftCandidateBeforeLoop(
    ctx,
    candidate,
    autoDriftOpts,
  );
  if (!prepared.ok) {
    return { ok: false, outcome: { converged: false, breaker: prepared.result } };
  }
  return {
    ok: true,
    started: openConvergenceRoundInLedger(
      ctx,
      prepared.rebased.headSha,
      "reverify_after_base_drift",
    ),
    latestChangeset: prepared.rebased.changeset,
  };
}

async function initializeConvergenceLoop(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  latestChangeset: RedLineChangeset,
  initialMode: "start_or_resume" | "reverify_after_base_drift" = "start_or_resume",
): Promise<
  | { readonly kind: "done"; readonly outcome: ConvergenceLoopOutcome }
  | {
      readonly kind: "active";
      readonly cursor: ConvergenceLoopCursor;
      readonly latestChangeset: RedLineChangeset;
    }
> {
  let started = openConvergenceRoundInLedger(
    ctx,
    params.initialSubmission.headSha,
    initialMode,
  );
  let effectiveChangeset = latestChangeset;
  let autoDrift = false;
  if (isPostApprovalDriftStart(initialMode, started, ctx.targetBaseSha)) {
    autoDrift = true;
    const transitioned = await transitionApprovedRestartOnBaseDrift(
      ctx,
      params,
      started,
      latestChangeset,
    );
    if (!transitioned.ok) {
      return { kind: "done", outcome: transitioned.outcome };
    }
    started = transitioned.started;
    effectiveChangeset = transitioned.latestChangeset;
  }
  const isDriftReverify =
    initialMode === "reverify_after_base_drift" || autoDrift;
  if (isDriftReverify && started.ok && started.action === "dispatch_round") {
    const syncFailure = await syncPrHeadIfNeededForReverify(
      ctx,
      params,
      {
        roundsExecuted: started.roundsExecuted,
        fixRoundsUsed: started.fixRoundsUsed,
      },
      started.headSha,
    );
    if (syncFailure !== undefined) {
      return {
        kind: "done",
        outcome: { converged: false, breaker: syncFailure },
      };
    }
  }
  const mapped = mapStartReviewResultToLoopInit(
    ctx,
    params,
    started,
    effectiveChangeset,
  );
  return mapped.kind === "done"
    ? mapped
    : { ...mapped, latestChangeset: effectiveChangeset };
}

function resolveSupersededBaseContext(
  ctx: LoopContext,
  nextBaseRefOid: string | undefined,
): LoopContext {
  if (nextBaseRefOid === undefined || nextBaseRefOid === ctx.targetBaseSha) {
    return ctx;
  }
  return { ...ctx, targetBaseSha: nextBaseRefOid };
}

async function validateSupersededChangeset(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  headSha: string,
  round: number,
  previousChangeset: RedLineChangeset,
  counts: { readonly roundsExecuted: number; readonly fixRoundsUsed: number },
): Promise<
  | { readonly ok: true; readonly changeset: RedLineChangeset }
  | { readonly ok: false; readonly breaker: SingleTicketLoopResult }
> {
  const nextChangeset = await resolveEffectiveChangeset(ctx, {
    headSha,
    round,
    reported: previousChangeset,
    previous: previousChangeset,
  });
  const redLineValid = checkPreSideEffectRedLines(ctx, nextChangeset);
  if (!redLineValid.ok) {
    return {
      ok: false,
      breaker: buildPostPrBreaker(
        ctx,
        params,
        redLineValid.code,
        redLineValid.reason,
        counts,
      ),
    };
  }
  return { ok: true, changeset: nextChangeset };
}

async function prepareSupersededRoundDispatch(
  nextCtx: LoopContext,
  params: ConvergenceLoopParams,
  openOutcome: Extract<RecordedRoundResult["outcome"], { readonly status: "open" }>,
  previousChangeset: RedLineChangeset,
): Promise<
  | {
      readonly ok: true;
      readonly nextDispatchPlan: RoundDispatchPlan;
      readonly nextChangeset: RedLineChangeset;
      readonly counts: { readonly roundsExecuted: number; readonly fixRoundsUsed: number };
    }
  | { readonly ok: false; readonly breaker: SingleTicketLoopResult }
> {
  const resumed = openConvergenceRoundInLedger(
    nextCtx,
    openOutcome.currentHeadSha,
    "start_or_resume",
    openOutcome.currentBaseRefOid,
  );
  const counts = {
    roundsExecuted: openOutcome.roundsExecuted,
    fixRoundsUsed: openOutcome.fixRoundsUsed,
  };
  if (!resumed.ok) {
    return {
      ok: false,
      breaker: mapLedgerErrorToPostPrBreaker(nextCtx, params, resumed, counts),
    };
  }
  assertInvariant(
    resumed.action === "dispatch_round",
    `Expected open superseded follow-up round to return dispatch_round, received "${resumed.action}"`,
  );
  const changesetCheck = await validateSupersededChangeset(
    nextCtx,
    params,
    openOutcome.currentHeadSha,
    resumed.round,
    previousChangeset,
    counts,
  );
  if (!changesetCheck.ok) {
    return changesetCheck;
  }
  return {
    ok: true,
    nextDispatchPlan: resumed.dispatchPlan,
    nextChangeset: changesetCheck.changeset,
    counts: {
      roundsExecuted: resumed.roundsExecuted,
      fixRoundsUsed: resumed.fixRoundsUsed,
    },
  };
}

async function resumeSupersededOpenRound(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  openOutcome: Extract<RecordedRoundResult["outcome"], { readonly status: "open" }>,
  previousChangeset: RedLineChangeset,
): Promise<
  | {
      readonly ok: true;
      readonly nextCtx: LoopContext;
      readonly nextDispatchPlan: RoundDispatchPlan;
      readonly nextChangeset: RedLineChangeset;
      readonly counts: { readonly roundsExecuted: number; readonly fixRoundsUsed: number };
    }
  | { readonly ok: false; readonly breaker: SingleTicketLoopResult }
> {
  const nextCtx = resolveSupersededBaseContext(
    ctx,
    openOutcome.currentBaseRefOid,
  );
  const prepared = await prepareSupersededRoundDispatch(
    nextCtx,
    params,
    openOutcome,
    previousChangeset,
  );
  if (!prepared.ok) {
    return prepared;
  }
  const syncFailure = await syncPrHeadIfNeededForReverify(
    nextCtx,
    params,
    prepared.counts,
    openOutcome.currentHeadSha,
  );
  if (syncFailure !== undefined) {
    return { ok: false, breaker: syncFailure };
  }
  return {
    ok: true,
    nextCtx,
    nextDispatchPlan: prepared.nextDispatchPlan,
    nextChangeset: prepared.nextChangeset,
    counts: prepared.counts,
  };
}

function advanceRoundOutcome(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  recorded: RecordedRoundResult,
  latestChangeset: RedLineChangeset,
):
  | { readonly kind: "done"; readonly result: ConvergenceLoopOutcome }
  | { readonly kind: "needs_fix"; readonly pendingFix: PendingFixStep }
  | {
      readonly kind: "superseded_open";
      readonly openOutcome: Extract<
        RecordedRoundResult["outcome"],
        { readonly status: "open" }
      >;
    } {
  const { outcome, roundStatus } = recorded;
  if (outcome.status === "approved") {
    return {
      kind: "done",
      result: {
        converged: true,
        approvedRound: outcome.approvedRound,
        approvedHeadSha: outcome.approvedHeadSha,
        ...(outcome.approvedBaseRefOid !== undefined
          ? { approvedBaseRefOid: outcome.approvedBaseRefOid }
          : {}),
        fixRoundsUsed: outcome.fixRoundsUsed,
        baseDriftRequeuesUsed: outcome.baseDriftRequeuesUsed,
        roundsExecuted: outcome.roundsExecuted,
        latestChangeset,
      },
    };
  }
  if (outcome.status === "circuit_breaker") {
    return {
      kind: "done",
      result: buildCircuitBreakerConvergence(ctx, params, outcome),
    };
  }
  if (roundStatus === "superseded" && outcome.status === "open") {
    return { kind: "superseded_open", openOutcome: outcome };
  }
  assertInvariant(
    outcome.status === "needs_fix" || outcome.status === "needs_premise_attack",
    `Expected fixable failure outcome after finalized round, received "${outcome.status}"`,
  );
  return { kind: "needs_fix", pendingFix: outcome };
}

async function runConvergenceLoop(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  initialMode: "start_or_resume" | "reverify_after_base_drift" = "start_or_resume",
): Promise<ConvergenceLoopOutcome> {
  let activeCtx = ctx;
  let latestChangeset: RedLineChangeset = params.initialChangeset;
  const init = await initializeConvergenceLoop(
    activeCtx,
    params,
    latestChangeset,
    initialMode,
  );
  if (init.kind === "done") {
    return init.outcome;
  }
  latestChangeset = init.latestChangeset;

  let { pendingDispatch, pendingCounts, pendingFix } = init.cursor;

  while (true) {
    if (pendingDispatch !== undefined) {
      const roundRes = await executeReviewAndVerificationRound(
        activeCtx,
        pendingDispatch,
        params.prNumber,
      );
      if (!roundRes.ok) {
        return {
          converged: false,
          breaker: buildPostPrFailure(activeCtx, params, roundRes, pendingCounts),
        };
      }
      const next = advanceRoundOutcome(
        activeCtx,
        params,
        roundRes.recorded,
        latestChangeset,
      );
      if (next.kind === "done") {
        return next.result;
      }
      if (next.kind === "superseded_open") {
        const resumed = await resumeSupersededOpenRound(
          activeCtx,
          params,
          next.openOutcome,
          latestChangeset,
        );
        if (!resumed.ok) {
          return { converged: false, breaker: resumed.breaker };
        }
        activeCtx = resumed.nextCtx;
        latestChangeset = resumed.nextChangeset;
        pendingDispatch = resumed.nextDispatchPlan;
        pendingCounts = resumed.counts;
        pendingFix = undefined;
        continue;
      }
      pendingFix = next.pendingFix;
      pendingDispatch = undefined;
    }

    assertInvariant(
      pendingFix !== undefined,
      "Convergence loop requires either a dispatch plan or a pending fix step",
    );
    const fixed = await executeFixRoundStep(
      activeCtx,
      params,
      pendingFix,
      latestChangeset,
    );
    if (!fixed.ok) {
      return { converged: false, breaker: fixed.breaker };
    }
    latestChangeset = fixed.changeset;
    pendingDispatch = fixed.nextDispatchPlan;
    pendingCounts = fixed.counts;
    pendingFix = undefined;
  }
}

interface MergePhaseParams {
  readonly decision: PersistedPlaybookDecision;
  readonly discipline: UbModeDisciplineContext;
  readonly report?: ResearcherReport;
  readonly prNumber: number;
  readonly headBranch: string;
  readonly approvedRound: number;
  readonly approvedHeadSha: string;
  readonly roundsExecuted: number;
  readonly fixRoundsUsed: number;
  readonly baseDriftRequeuesUsed?: number;
  readonly changeset: readonly ChangesetFile[];
  readonly worktreePath: string;
  readonly registeredWorktree: RegisteredWorktree;
}

function buildMergeOutcomeTicketFields(
  ctx: LoopContext,
  params: MergePhaseParams,
) {
  return {
    ticketId: ctx.options.ticket.ticketId,
    playbook: params.decision.playbook,
    playbookDecision: params.decision,
    ubModeDiscipline: params.discipline,
    prCreated: true as const,
    prNumber: params.prNumber,
    headSha: params.approvedHeadSha,
    actionLog: [...ctx.actionLog],
  };
}

function buildMergeBlockedResult(
  ctx: LoopContext,
  params: MergePhaseParams,
  reason: string,
  landing: LandVerifiedPullRequestResult,
): Extract<SingleTicketLoopResult, { readonly status: "merge_blocked" }> {
  ctx.log("merge_gate", "Coordinator", "merge_blocked", reason);
  return {
    status: "merge_blocked",
    ...buildMergeOutcomeTicketFields(ctx, params),
    reason,
    landing,
    unlockDownstream: false,
    routeToHumanQueue: true,
  };
}

function buildReadyToLandResult(
  ctx: LoopContext,
  params: MergePhaseParams,
): Extract<SingleTicketLoopResult, { readonly status: "ready_to_land" }> {
  ctx.log(
    "merge_gate",
    "Coordinator",
    "defer_landing_phase",
    `Deferred landing of verified PR #${params.prNumber} (${params.approvedHeadSha.slice(0, 12)}) onto ${ctx.targetBaseBranch} for serial Phase 2`,
  );
  return {
    status: "ready_to_land",
    ...buildMergeOutcomeTicketFields(ctx, params),
    headBranch: params.headBranch,
    targetBranch: ctx.targetBaseBranch,
    targetBaseSha: ctx.targetBaseSha,
    roundsExecuted: params.roundsExecuted,
    fixRoundsUsed: params.fixRoundsUsed,
    ...(params.baseDriftRequeuesUsed !== undefined
      ? { baseDriftRequeuesUsed: params.baseDriftRequeuesUsed }
      : {}),
    candidate: {
      ...params,
      targetBaseBranch: ctx.targetBaseBranch,
      targetBaseSha: ctx.targetBaseSha,
    },
    unlockDownstream: false,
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
    ...(params.baseDriftRequeuesUsed !== undefined
      ? { baseDriftRequeuesUsed: params.baseDriftRequeuesUsed }
      : {}),
    unlockDownstream: false,
    routeToHumanQueue: true,
    actionLog: [...ctx.actionLog],
  };
}

function buildLandPullRequestInput(
  ctx: LoopContext,
  params: MergePhaseParams,
) {
  return {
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
    ...(ctx.options.reconcileMaxPolls !== undefined
      ? { maxPolls: ctx.options.reconcileMaxPolls }
      : {}),
    ...(ctx.options.reconcilePollIntervalMs !== undefined
      ? { pollIntervalMs: ctx.options.reconcilePollIntervalMs }
      : {}),
    ...(ctx.options.sleep !== undefined ? { sleep: ctx.options.sleep } : {}),
    cleanup: {
      branchName: params.headBranch,
      worktreePath: params.worktreePath,
      registeredWorktrees: [params.registeredWorktree],
      executor: ctx.options.workspace.cleanupExecutor,
      ...(ctx.options.cleanupMaxAttempts !== undefined
        ? { maxAttempts: ctx.options.cleanupMaxAttempts }
        : {}),
    },
  };
}

function buildMergedSingleTicketResult(
  ctx: LoopContext,
  params: MergePhaseParams,
  landingResult: Extract<LandVerifiedPullRequestResult, { readonly status: "merged" }>,
): Extract<SingleTicketLoopResult, { readonly status: "merged" }> {
  if (landingResult.cleanup !== undefined) {
    ctx.log(
      "cleanup",
      "Coordinator",
      `post_merge_cleanup_${landingResult.cleanup.code}`,
      `Landed SHA ${landingResult.landedSha}; ledgerIntact=${String(landingResult.cleanup.ledgerIntact)}, evidenceIntact=${String(landingResult.cleanup.evidenceIntact)}`,
    );
  }
  return {
    status: "merged",
    ...buildMergeOutcomeTicketFields(ctx, params),
    headBranch: params.headBranch,
    landedSha: landingResult.landedSha,
    roundsExecuted: params.roundsExecuted,
    fixRoundsUsed: params.fixRoundsUsed,
    ...(params.baseDriftRequeuesUsed !== undefined
      ? { baseDriftRequeuesUsed: params.baseDriftRequeuesUsed }
      : {}),
    landing: landingResult,
    unlockDownstream: true,
  };
}

async function runMergeReconcileCleanupPhase(
  ctx: LoopContext,
  params: MergePhaseParams,
): Promise<SingleTicketLoopResult> {
  const landing = evaluateAutoMergeLockPolicy({
    snapshot: ctx.options.snapshot,
    capabilityMatrix: ctx.options.dispatcher.capabilityMatrix,
  });
  if (landing.effectiveLandingMode === "candidate_pr_only") {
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

  const landingResult = await landVerifiedPullRequest(
    buildLandPullRequestInput(ctx, params),
  );
  if (landingResult.status !== "merged") {
    return buildMergeBlockedResult(
      ctx,
      params,
      landingResult.reason,
      landingResult,
    );
  }
  return buildMergedSingleTicketResult(ctx, params, landingResult);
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

function finalizeConvergedDelivery(
  ctx: LoopContext,
  base: {
    readonly decision: PersistedPlaybookDecision;
    readonly discipline: UbModeDisciplineContext;
    readonly report?: ResearcherReport;
    readonly prNumber: number;
    readonly headBranch: string;
    readonly worktreePath: string;
    readonly registeredWorktree: RegisteredWorktree;
  },
  convergenceResult: Extract<ConvergenceLoopOutcome, { readonly converged: true }>,
): Promise<SingleTicketLoopResult> | SingleTicketLoopResult {
  const effectiveCtx =
    convergenceResult.approvedBaseRefOid !== undefined &&
    convergenceResult.approvedBaseRefOid !== ctx.targetBaseSha
      ? { ...ctx, targetBaseSha: convergenceResult.approvedBaseRefOid }
      : ctx;
  const mergeParams: MergePhaseParams = {
    decision: base.decision,
    discipline: base.discipline,
    ...(base.report !== undefined ? { report: base.report } : {}),
    prNumber: base.prNumber,
    headBranch: base.headBranch,
    approvedRound: convergenceResult.approvedRound,
    approvedHeadSha: convergenceResult.approvedHeadSha,
    roundsExecuted: convergenceResult.roundsExecuted,
    fixRoundsUsed: convergenceResult.fixRoundsUsed,
    baseDriftRequeuesUsed: convergenceResult.baseDriftRequeuesUsed,
    changeset: convergenceResult.latestChangeset,
    worktreePath: base.worktreePath,
    registeredWorktree: base.registeredWorktree,
  };
  if (effectiveCtx.options.landingPhase === "deferred") {
    return buildReadyToLandResult(effectiveCtx, mergeParams);
  }
  return runMergeReconcileCleanupPhase(effectiveCtx, mergeParams);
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

  return finalizeConvergedDelivery(
    ctx,
    {
      decision,
      discipline,
      report,
      prNumber: prCreated.prNumber,
      headBranch: initialImpl.submission.headBranch,
      worktreePath: prepared.worktreePath,
      registeredWorktree: prepared.registeredWorktree,
    },
    convergenceResult,
  );
}

function buildCandidateDriftBreaker(
  ctx: LoopContext,
  candidate: DeferredLandingCandidate,
  code: string,
  reason: string,
): { readonly ok: false; readonly result: SingleTicketLoopResult } {
  return {
    ok: false,
    result: buildBreaker(ctx, {
      decision: candidate.decision,
      discipline: candidate.discipline,
      prNumber: candidate.prNumber,
      roundsExecuted: candidate.roundsExecuted,
      fixRoundsUsed: candidate.fixRoundsUsed,
      code,
      reason,
    }),
  };
}

async function obtainRawDriftHead(
  ctx: LoopContext,
  candidate: DeferredLandingCandidate,
  drift: ReverifyAfterBaseDriftOptions,
): Promise<
  | {
      readonly ok: true;
      readonly headSha: string;
      readonly reportedChangeset: RedLineChangeset;
    }
  | { readonly ok: false; readonly result: SingleTicketLoopResult }
> {
  const defaultChangeset = drift.refreshedChangeset ?? candidate.changeset;
  if (drift.refreshedHeadSha !== undefined) {
    return {
      ok: true,
      headSha: drift.refreshedHeadSha,
      reportedChangeset: defaultChangeset,
    };
  }
  if (ctx.options.workspace.rebaseOntoBase === undefined) {
    return buildCandidateDriftBreaker(
      ctx,
      candidate,
      "missing_rebase_adapter",
      "Base-drift re-verification requires either refreshedHeadSha or workspace.rebaseOntoBase",
    );
  }
  const rebased = await ctx.options.workspace.rebaseOntoBase({
    runId: ctx.runId,
    ticketId: ctx.options.ticket.ticketId,
    worktreePath: candidate.worktreePath,
    branchName: candidate.headBranch,
    baseBranch: ctx.targetBaseBranch,
    targetBaseSha: drift.refreshedBaseSha,
  });
  if (rebased.status === "merge_conflict") {
    return {
      ok: false,
      result: buildHumanQueueResult(ctx, {
        decision: candidate.decision,
        discipline: candidate.discipline,
        prNumber: candidate.prNumber,
        headSha: candidate.approvedHeadSha,
        code: "merge_conflict",
        reason: rebased.reason,
        roundsExecuted: candidate.roundsExecuted,
        fixRoundsUsed: candidate.fixRoundsUsed,
        baseDriftRequeuesUsed: candidate.baseDriftRequeuesUsed ?? 0,
        ...(rebased.conflictingFiles !== undefined
          ? { conflictingFiles: rebased.conflictingFiles }
          : {}),
      }),
    };
  }
  return {
    ok: true,
    headSha: rebased.headSha,
    reportedChangeset: rebased.changeset ?? defaultChangeset,
  };
}

async function resolveRebasedDriftCandidate(
  ctx: LoopContext,
  candidate: DeferredLandingCandidate,
  drift: ReverifyAfterBaseDriftOptions,
): Promise<
  | {
      readonly ok: true;
      readonly headSha: string;
      readonly changeset: RedLineChangeset;
    }
  | { readonly ok: false; readonly result: SingleTicketLoopResult }
> {
  const rawHead = await obtainRawDriftHead(ctx, candidate, drift);
  if (!rawHead.ok) {
    return rawHead;
  }
  if (!isValidGitSha(rawHead.headSha)) {
    return buildCandidateDriftBreaker(
      ctx,
      candidate,
      "invalid_candidate_sha",
      `Rebased headSha "${rawHead.headSha}" is not a valid git SHA`,
    );
  }
  const effectiveChangeset = await resolveEffectiveChangeset(ctx, {
    headSha: rawHead.headSha,
    round: candidate.approvedRound + 1,
    reported: rawHead.reportedChangeset,
    previous: candidate.changeset,
  });
  const redLineValid = checkPreSideEffectRedLines(ctx, effectiveChangeset);
  if (!redLineValid.ok) {
    return buildCandidateDriftBreaker(
      ctx,
      candidate,
      redLineValid.code,
      redLineValid.reason,
    );
  }
  return { ok: true, headSha: rawHead.headSha, changeset: effectiveChangeset };
}

function resolvePreRebaseLedgerAction(
  ctx: LoopContext,
  candidate: DeferredLandingCandidate,
  drift: ReverifyAfterBaseDriftOptions,
):
  | { readonly kind: "proceed"; readonly reusedHeadSha?: string }
  | { readonly kind: "short_circuit"; readonly result: SingleTicketLoopResult } {
  const plan = planBaseDriftReverifyAction({
    controlPlane: ctx.options.controlPlane,
    ticketId: ctx.options.ticket.ticketId,
    targetBaseRefOid: drift.refreshedBaseSha,
    maxFixRounds: ctx.options.snapshot.budgets.maxFixRounds,
    ...(ctx.options.maxRequeuePerTicket !== undefined
      ? { maxRequeuePerTicket: ctx.options.maxRequeuePerTicket }
      : {}),
  });
  if (plan.kind === "reuse_head") {
    return {
      kind: "proceed",
      reusedHeadSha: drift.refreshedHeadSha ?? plan.headSha,
    };
  }
  if (plan.kind === "stale_base") {
    return {
      kind: "short_circuit",
      result: buildCandidateDriftBreaker(
        ctx,
        candidate,
        "invalid_state_transition",
        plan.reason,
      ).result,
    };
  }
  if (plan.kind === "requeue_exhausted") {
    return {
      kind: "short_circuit",
      result: buildHumanQueueResult(ctx, {
        decision: candidate.decision,
        discipline: candidate.discipline,
        prNumber: candidate.prNumber,
        headSha: plan.headSha ?? candidate.approvedHeadSha,
        code: "max_base_drift_requeues_exceeded",
        reason: plan.reason,
        roundsExecuted: plan.roundsExecuted,
        fixRoundsUsed: plan.fixRoundsUsed,
        baseDriftRequeuesUsed: plan.baseDriftRequeuesUsed,
      }),
    };
  }
  return { kind: "proceed" };
}

async function prepareDriftCandidateBeforeLoop(
  ctx: LoopContext,
  candidate: DeferredLandingCandidate,
  drift: ReverifyAfterBaseDriftOptions,
): Promise<
  | {
      readonly ok: true;
      readonly effectiveDrift: ReverifyAfterBaseDriftOptions;
      readonly rebased: {
        readonly headSha: string;
        readonly changeset: RedLineChangeset;
      };
    }
  | { readonly ok: false; readonly result: SingleTicketLoopResult }
> {
  const preRebase = resolvePreRebaseLedgerAction(ctx, candidate, drift);
  if (preRebase.kind === "short_circuit") {
    return { ok: false, result: preRebase.result };
  }
  const effectiveDrift: ReverifyAfterBaseDriftOptions =
    preRebase.reusedHeadSha !== undefined
      ? { ...drift, refreshedHeadSha: preRebase.reusedHeadSha }
      : drift;
  const rebased = await resolveRebasedDriftCandidate(
    ctx,
    candidate,
    effectiveDrift,
  );
  if (!rebased.ok) {
    return rebased;
  }
  return { ok: true, effectiveDrift, rebased };
}

function buildDriftConvergenceParams(
  candidate: DeferredLandingCandidate,
  drift: ReverifyAfterBaseDriftOptions,
  rebased: { readonly headSha: string; readonly changeset: RedLineChangeset },
): ConvergenceLoopParams {
  const report = drift.report ?? candidate.report;
  return {
    decision: candidate.decision,
    discipline: candidate.discipline,
    ...(report !== undefined ? { report } : {}),
    initialSubmission: {
      headBranch: candidate.headBranch,
      headSha: rebased.headSha,
      changeset: rebased.changeset,
      unslopCompleted: true,
      redundantCommentsCleaned: true,
      actionLog: [
        {
          action: "rebase_after_base_drift",
          reason: `Rebased ${candidate.headBranch} onto ${drift.refreshedBaseSha}`,
        },
      ],
      premiseAttacks: [],
    },
    initialChangeset: rebased.changeset,
    worktreePath: candidate.worktreePath,
    branchName: candidate.headBranch,
    prNumber: candidate.prNumber,
  };
}

async function executeReverifyAfterBaseDriftBody(
  ctx: LoopContext,
  candidate: DeferredLandingCandidate,
  drift: ReverifyAfterBaseDriftOptions,
): Promise<SingleTicketLoopResult> {
  if (!isValidGitSha(drift.refreshedBaseSha)) {
    return buildCandidateDriftBreaker(
      ctx,
      candidate,
      "invalid_base_sha",
      `Refreshed base SHA "${drift.refreshedBaseSha}" is not a valid git SHA`,
    ).result;
  }
  const entryFence = checkActiveRunFence(ctx, "reverify after base drift");
  if (!entryFence.ok) {
    return buildHaltedResult(ctx, entryFence, {
      decision: candidate.decision,
      discipline: candidate.discipline,
      prNumber: candidate.prNumber,
      roundsExecuted: candidate.roundsExecuted,
      fixRoundsUsed: candidate.fixRoundsUsed,
    });
  }
  setTicketTimingPhaseIfBudgeted(ctx, "active");
  const prepared = await prepareDriftCandidateBeforeLoop(ctx, candidate, drift);
  if (!prepared.ok) {
    return prepared.result;
  }
  const convergenceParams = buildDriftConvergenceParams(
    candidate,
    prepared.effectiveDrift,
    prepared.rebased,
  );
  const convergenceResult = await runConvergenceLoop(
    ctx,
    convergenceParams,
    "reverify_after_base_drift",
  );
  if (!convergenceResult.converged) {
    return convergenceResult.breaker;
  }
  return finalizeConvergedDelivery(
    ctx,
    {
      decision: candidate.decision,
      discipline: candidate.discipline,
      ...(convergenceParams.report !== undefined
        ? { report: convergenceParams.report }
        : {}),
      prNumber: candidate.prNumber,
      headBranch: candidate.headBranch,
      worktreePath: candidate.worktreePath,
      registeredWorktree: candidate.registeredWorktree,
    },
    convergenceResult,
  );
}

export async function reverifyAfterBaseDriftSingleTicket(
  options: RunSingleTicketLoopOptions,
  candidate: DeferredLandingCandidate,
  drift: ReverifyAfterBaseDriftOptions,
): Promise<SingleTicketLoopResult> {
  const ctx = createLoopContext({
    ...options,
    targetBaseBranch: options.targetBaseBranch ?? candidate.targetBaseBranch,
    targetBaseSha: drift.refreshedBaseSha,
  });
  const result = await executeReverifyAfterBaseDriftBody(ctx, candidate, drift);
  return finalizeTicketTimingPhase(ctx, result);
}

export async function landDeferredSingleTicket(
  options: RunSingleTicketLoopOptions,
  candidate: DeferredLandingCandidate,
): Promise<SingleTicketLoopResult> {
  const ctx = createLoopContext({
    ...options,
    targetBaseBranch: options.targetBaseBranch ?? candidate.targetBaseBranch,
    targetBaseSha: options.targetBaseSha ?? candidate.targetBaseSha,
  });
  setTicketTimingPhaseIfBudgeted(ctx, "active");
  const result = await runMergeReconcileCleanupPhase(ctx, candidate);
  return finalizeTicketTimingPhase(ctx, result);
}

async function executeSingleTicketLoopBody(
  ctx: LoopContext,
): Promise<SingleTicketLoopResult> {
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

export async function runSingleTicketLoop(
  options: RunSingleTicketLoopOptions,
): Promise<SingleTicketLoopResult> {
  const ctx = createLoopContext(options);
  const result = await executeSingleTicketLoopBody(ctx);
  return finalizeTicketTimingPhase(ctx, result);
}
