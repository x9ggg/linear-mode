import { ok as assertOk } from "node:assert/strict";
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
} from "../dispatch/native-fallback.ts";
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
  isNonEmptyString,
  isValidGitSha,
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
import {
  dispatchSubagentWithBudget,
  recordCodeFixRound,
  recordTechRetry,
} from "../state/budget.ts";
import {
  type CheckpointStore,
  isPlainRecord,
  loadCheckpoint,
  type ModelTierLevel,
  withLeaseWrite,
} from "../state/checkpoint.ts";
import {
  executeIdempotentWrite,
  type RemoteArtifactRef,
} from "../state/intents.ts";

export const UB_MODE_QUALITY_TOOLS = ["crapper", "dryer", "mutator"] as const;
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

export interface ImplementerSubmission {
  readonly headBranch: string;
  readonly headSha: string;
  readonly changeset: readonly ChangesetFile[];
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

export interface SubagentTierFallbackTrigger {
  readonly role: RoleName;
  readonly seat: string;
  readonly attempt: number;
  readonly cwd: string;
  readonly primaryTier: ModelTierConfig;
  readonly secondaryTier: ModelTierConfig;
  readonly failure: Extract<DispatchSubagentResult, { readonly ok: false }>;
}

export interface SubagentTierFallbackHandler {
  readonly shouldFallback?: (trigger: SubagentTierFallbackTrigger) => boolean;
  readonly buildMode: (
    trigger: SubagentTierFallbackTrigger,
  ) => SubagentFallbackMode | Promise<SubagentFallbackMode>;
}

export interface SingleTicketNativeFallbackOptions {
  readonly matrix: CapabilityMatrixDeclaration;
  readonly runner: NativeSubagentRunner;
}

interface RunSingleTicketLoopBaseOptions {
  readonly snapshot: FrozenRunSnapshot;
  readonly config: LinearModeConfig;
  readonly store: CheckpointStore;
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
  readonly policyVersion?: string;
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

export type SingleTicketLoopResult =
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

function createLoopContext(options: RunSingleTicketLoopOptions): LoopContext {
  const actionLog: ActionLogEntry[] = [];
  return {
    options,
    runId: options.store.paths.runId,
    policyVersion:
      options.policyVersion !== undefined
        ? options.policyVersion
        : options.snapshot.snapshotHash,
    actionLog,
    switchedTiers: new Map(),
    log(phase, actor, action, reason) {
      actionLog.push({
        timestamp: options.store.now(),
        phase,
        actor,
        action,
        reason,
      });
    },
    nowMs: options.nowMs !== undefined ? options.nowMs : () => Date.now(),
  };
}

function buildBreaker(
  ctx: LoopContext,
  details: {
    readonly code: string;
    readonly reason: string;
    readonly decision?: PersistedPlaybookDecision;
    readonly discipline?: UbModeDisciplineContext;
    readonly prNumber?: number;
    readonly roundsExecuted: number;
    readonly fixRoundsUsed: number;
  },
): Extract<SingleTicketLoopResult, { readonly status: "circuit_breaker" }> {
  ctx.log("circuit_breaker", "Coordinator", details.code, details.reason);
  const prCreated = details.prNumber !== undefined;
  return {
    status: "circuit_breaker",
    scope: "ticket",
    ticketId: ctx.options.ticket.ticketId,
    code: details.code,
    reason: details.reason,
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
    roundsExecuted: details.roundsExecuted,
    fixRoundsUsed: details.fixRoundsUsed,
    unlockDownstream: false,
    routeToHumanQueue: true,
    actionLog: [...ctx.actionLog],
  };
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

function checkAndRecordBudget(ctx: LoopContext): string | undefined {
  const checkpoint = loadCheckpoint(ctx.options.store);
  if (!checkpoint.budget) {
    return undefined;
  }
  const check = dispatchSubagentWithBudget({
    store: ctx.options.store,
    expectedEpoch: ctx.options.expectedEpoch,
    ticketId: ctx.options.ticket.ticketId,
    nowMs: ctx.nowMs(),
    holderId: "single-ticket-orchestrator",
  });
  return check.allowed ? undefined : `${check.code}: ${check.message}`;
}

function recordBudgetCounterIfEnabled(
  ctx: LoopContext,
  recorder: typeof recordCodeFixRound,
): void {
  const checkpoint = loadCheckpoint(ctx.options.store);
  if (!checkpoint.budget) {
    return;
  }
  withLeaseWrite(
    ctx.options.store,
    ctx.options.expectedEpoch,
    (current) => ({
      ...current,
      budget: recorder(current.budget!, {
        ticketId: ctx.options.ticket.ticketId,
        nowMs: ctx.nowMs(),
      }),
    }),
    "single-ticket-orchestrator",
  );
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
  | { readonly ok: false; readonly code: string; readonly reason: string };

async function attemptSubagentTierFallback(
  ctx: LoopContext,
  params: DispatchManagedRoleParams,
  primaryFailure: Extract<DispatchSubagentResult, { readonly ok: false }>,
  transport: HerdrPatmatTransport,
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
  };
  if (handler.shouldFallback !== undefined && !handler.shouldFallback(trigger)) {
    return { attempted: false };
  }
  const mode = await handler.buildMode(trigger);
  const fallbackResult = await executeSubagentTierFallback({
    store: ctx.options.store,
    expectedEpoch: ctx.options.expectedEpoch,
    runId: ctx.runId,
    ticketId: ctx.options.ticket.ticketId,
    role: params.role,
    seat: params.seat,
    attempt: params.attempt,
    secondaryTier: resolvedSecondary,
    ...buildParentCliArgOverrides(ctx.options.parentSession),
    workspaceDir: params.cwd,
    baseRef: ctx.options.snapshot.baseBranch,
    creatorPaneId: ctx.options.creatorPaneId,
    baseEnv: ctx.options.baseEnv,
    timeouts: ctx.options.timeouts,
    transport,
    nowMs: ctx.nowMs(),
    mode,
  });
  if (!fallbackResult.ok) {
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
  nativeFallback: SingleTicketNativeFallbackOptions,
): Promise<ManagedRoleDispatchResult> {
  const nativeResult = await dispatchNativeSubagent({
    matrix: nativeFallback.matrix,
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
    runner: nativeFallback.runner,
  });
  if (!nativeResult.ok) {
    recordBudgetCounterIfEnabled(ctx, recordTechRetry);
    return {
      ok: false,
      code: nativeResult.status,
      reason: nativeResult.reason,
    };
  }
  return { ok: true, replyBody: nativeResult.output };
}

async function dispatchManagedRole(
  ctx: LoopContext,
  params: DispatchManagedRoleParams,
): Promise<ManagedRoleDispatchResult> {
  const budgetError = checkAndRecordBudget(ctx);
  if (budgetError !== undefined) {
    return { ok: false, code: "budget_exceeded", reason: budgetError };
  }
  const tierLevel = resolveRoleTierLevel(ctx, params.role, params.seat);
  const tier = resolveTierWithParent(
    params.pair[tierLevel],
    ctx.options.parentSession,
  );
  if (ctx.options.nativeFallback !== undefined) {
    return dispatchManagedRoleNative(ctx, params, tier, ctx.options.nativeFallback);
  }
  const transport = ctx.options.transport;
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
    recordBudgetCounterIfEnabled(ctx, recordTechRetry);
    if (tierLevel === "primary") {
      const fallback = await attemptSubagentTierFallback(
        ctx,
        params,
        result,
        transport,
      );
      if (fallback.attempted) {
        return fallback.outcome;
      }
    }
    return { ok: false, code: result.status, reason: result.reason };
  }
  return { ok: true, replyBody: result.replyBody };
}

async function runResearchPhase(
  ctx: LoopContext,
  decision: PersistedPlaybookDecision,
): Promise<
  | { readonly ok: true; readonly report: ResearcherReport }
  | { readonly ok: false; readonly code: string; readonly reason: string }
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
  const verifierSeat = ctx.options.config.roles.Verifier[0]!;
  ctx.log(
    "investigation_verify",
    "Coordinator",
    "dispatch_investigation_verifier",
    "Verifying non-code investigation research artifacts before PR-less closure",
  );
  const dispatched = await dispatchManagedRole(ctx, {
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
  });
  if (!dispatched.ok) {
    return buildPrePrBreaker(ctx, dispatched.code, dispatched.reason, {
      decision,
    });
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

function validateCandidateSubmission(
  ctx: LoopContext,
  submission: ImplementerSubmission,
): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly reason: string } {
  if (submission.headBranch === ctx.options.snapshot.baseBranch) {
    return {
      ok: false,
      code: "direct_default_branch_push_forbidden",
      reason: `Implementer must land via branch PR + Merge Gate, never directly on "${ctx.options.snapshot.baseBranch}"`,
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
  return checkPreSideEffectRedLines(ctx, submission.changeset);
}

function recordImplementerActionEntries(
  ctx: LoopContext,
  submission: ImplementerSubmission,
): void {
  for (const entry of submission.actionLog) {
    ctx.log("implement", "Implementer", entry.action, entry.reason);
  }
}

async function runImplementerAttempt(
  ctx: LoopContext,
  params: {
    readonly attempt: number;
    readonly cwd: string;
    readonly branchName: string;
    readonly decision: PersistedPlaybookDecision;
    readonly discipline: UbModeDisciplineContext;
    readonly report: ResearcherReport;
    readonly convergence?:
      | ConvergenceNeedsFixState
      | ConvergenceNeedsPremiseAttackState;
  },
): Promise<
  | { readonly ok: true; readonly submission: ImplementerSubmission }
  | { readonly ok: false; readonly code: string; readonly reason: string }
> {
  const needsAttack = params.convergence?.status === "needs_premise_attack";
  const promptPayload = {
    ticketId: ctx.options.ticket.ticketId,
    title: ctx.options.ticket.title,
    body: ctx.options.ticket.body,
    branchName: params.branchName,
    baseBranch: ctx.options.snapshot.baseBranch,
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
    prompt: JSON.stringify(promptPayload),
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
  const validated = validateCandidateSubmission(ctx, submission);
  if (!validated.ok) {
    return validated;
  }
  recordImplementerActionEntries(ctx, submission);
  return { ok: true, submission };
}

async function createPrIdempotent(
  ctx: LoopContext,
  submission: ImplementerSubmission,
  report: ResearcherReport,
): Promise<
  | { readonly ok: true; readonly prNumber: number }
  | { readonly ok: false; readonly code: string; readonly reason: string }
> {
  const writes = new Set(ctx.options.snapshot.authorizedWrites);
  if (!writes.has("push_branch") || !writes.has("create_pr")) {
    return {
      ok: false,
      code: "write_not_authorized",
      reason: "Startup Gate snapshot does not authorize push_branch and create_pr",
    };
  }
  const writeResult = await executeIdempotentWrite<CreatePrRemoteRef>({
    store: ctx.options.store,
    expectedEpoch: ctx.options.expectedEpoch,
    holderId: "single-ticket-orchestrator",
    precondition: {
      kind: "create_pr",
      ticketId: ctx.options.ticket.ticketId,
      headBranch: submission.headBranch,
      headSha: submission.headSha,
      baseBranch: ctx.options.snapshot.baseBranch,
    },
    executeRemote: async (pending) => {
      const pr = await ctx.options.remote.createPullRequest({
        ticketId: ctx.options.ticket.ticketId,
        title: ctx.options.ticket.title,
        body: `Research: ${report.researchNotesPath}\n\n${report.interfaceDesignSummary}`,
        headBranch: submission.headBranch,
        headSha: submission.headSha,
        baseBranch: ctx.options.snapshot.baseBranch,
        baseSha: ctx.options.snapshot.baseSha,
        idempotencyKey: pending.idempotencyKey,
      });
      return {
        kind: "create_pr",
        prNumber: pr.prNumber,
        headSha: pr.headSha,
        ...(pr.url !== undefined ? { url: pr.url } : {}),
      };
    },
  });
  ctx.log(
    "create_pr",
    "Coordinator",
    "open_candidate_pr",
    `Opened PR #${writeResult.remoteRef.prNumber} for head ${submission.headSha}`,
  );
  return { ok: true, prNumber: writeResult.remoteRef.prNumber };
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
): RoleTierPair {
  const panel = role === "Reviewer" ? config.roles.Reviewer : config.roles.Verifier;
  return panel.find((entry) => entry.seatId === seatId)!;
}

type SeatExecutionOutcome =
  | { readonly kind: "verdict"; readonly payload: unknown }
  | { readonly kind: "checkout_rejected" }
  | {
      readonly kind: "dispatch_failed";
      readonly code: string;
      readonly reason: string;
    };

async function executeReviewerSeat(
  ctx: LoopContext,
  spec: ReviewerDispatchSpec,
  contract: ReviewRoundContract,
): Promise<SeatExecutionOutcome> {
  const pair = findPanelPair(ctx.options.config, "Reviewer", spec.seatId);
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
    return {
      kind: "dispatch_failed",
      code: dispatched.code,
      reason: dispatched.reason,
    };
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
    return {
      kind: "dispatch_failed",
      code: dispatched.code,
      reason: dispatched.reason,
    };
  }
  return {
    kind: "verdict",
    payload: parseJsonRecord(dispatched.replyBody),
  };
}

function findSeatDispatchFailure(
  outcomes: readonly SeatExecutionOutcome[],
): Extract<SeatExecutionOutcome, { readonly kind: "dispatch_failed" }> | undefined {
  const failures = outcomes.filter(
    (
      outcome,
    ): outcome is Extract<SeatExecutionOutcome, { readonly kind: "dispatch_failed" }> =>
      outcome.kind === "dispatch_failed",
  );
  const budgetFailure = failures.find((entry) => entry.code === "budget_exceeded");
  return budgetFailure !== undefined ? budgetFailure : failures[0];
}

function recordAndFinalizeRound(
  ctx: LoopContext,
  openedRound: Extract<ReturnType<typeof openReviewRound>, { readonly opened: true }>["round"],
  rawVerdicts: readonly (unknown | undefined)[],
): Extract<ReturnType<typeof openReviewRound>, { readonly opened: true }>["round"] {
  let latestRound = openedRound;
  for (const verdictPayload of rawVerdicts) {
    if (verdictPayload === undefined) {
      continue;
    }
    const recorded = recordSeatVerdict({
      store: ctx.options.store,
      expectedEpoch: ctx.options.expectedEpoch,
      holderId: "single-ticket-orchestrator",
      verdict: verdictPayload,
    });
    if (recorded.accepted) {
      latestRound = recorded.round;
    }
  }
  if (latestRound.status !== "open") {
    return latestRound;
  }
  const finalized = finalizeReviewRound({
    store: ctx.options.store,
    expectedEpoch: ctx.options.expectedEpoch,
    holderId: "single-ticket-orchestrator",
    ticketId: openedRound.contract.ticketId,
    round: openedRound.contract.round,
    reason: "incomplete_seat_verdicts",
  });
  assertOk(finalized.finalized, "Opened round must exist in Run Ledger");
  return finalized.round;
}

async function executeReviewAndVerificationRound(
  ctx: LoopContext,
  state: ConvergenceAwaitingRoundState,
  prNumber: number,
): Promise<
  | { readonly ok: true; readonly evaluation: ReturnType<typeof evaluateRoundLedger> }
  | { readonly ok: false; readonly code: string; readonly reason: string }
> {
  const opened = openReviewRound({
    store: ctx.options.store,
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
      store: ctx.options.store,
      expectedEpoch: ctx.options.expectedEpoch,
      holderId: "single-ticket-orchestrator",
      ticketId: opened.round.contract.ticketId,
      round: opened.round.contract.round,
      reason: dispatchFailure.code,
    });
    return {
      ok: false,
      code: dispatchFailure.code,
      reason: dispatchFailure.reason,
    };
  }

  const rawVerdicts = seatOutcomes.map((outcome) =>
    outcome.kind === "verdict" ? outcome.payload : undefined,
  );
  const latestRound = recordAndFinalizeRound(ctx, opened.round, rawVerdicts);

  if (ctx.options.snapshot.authorizedWrites.includes("comment_pr")) {
    await ctx.options.remote.commentPullRequest(
      prNumber,
      formatRedactedPrComment(latestRound),
    );
  }

  const evaluation = evaluateRoundLedger(loadRunLedger(ctx.options.store), {
    runId: ctx.runId,
    ticketId: state.ticketId,
    round: state.currentRound,
    headSha: state.currentHeadSha,
  });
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
  readonly worktreePath: string;
  readonly branchName: string;
  readonly prNumber: number;
}

async function executeFixRoundStep(
  ctx: LoopContext,
  params: ConvergenceLoopParams,
  convergence: ConvergenceNeedsFixState | ConvergenceNeedsPremiseAttackState,
): Promise<
  | {
      readonly ok: true;
      readonly nextState: ConvergenceAwaitingRoundState;
      readonly changeset: readonly ChangesetFile[];
    }
  | { readonly ok: false; readonly breaker: SingleTicketLoopResult }
> {
  recordBudgetCounterIfEnabled(ctx, recordCodeFixRound);
  const fixResult = await runImplementerAttempt(ctx, {
    attempt: convergence.nextFixRound + 1,
    cwd: params.worktreePath,
    branchName: params.branchName,
    decision: params.decision,
    discipline: params.discipline,
    report: params.report,
    convergence,
  });
  if (!fixResult.ok) {
    return {
      ok: false,
      breaker: buildPostPrBreaker(ctx, params, fixResult.code, fixResult.reason, {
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

  await ctx.options.remote.updatePullRequestHead({
    prNumber: params.prNumber,
    headBranch: fixResult.submission.headBranch,
    headSha: fixResult.submission.headSha,
  });

  const started = startFixAttempt(attacked.state, {
    nextHeadSha: fixResult.submission.headSha,
  });
  assertOk(started.ok, "Fix attempt transition must succeed on valid candidate SHA");
  return {
    ok: true,
    nextState: started.state,
    changeset: fixResult.submission.changeset,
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
      readonly latestChangeset: readonly ChangesetFile[];
    }
  | { readonly converged: false; readonly breaker: SingleTicketLoopResult }
> {
  let awaiting: ConvergenceAwaitingRoundState = createConvergenceState({
    runId: ctx.runId,
    ticketId: ctx.options.ticket.ticketId,
    initialHeadSha: params.initialSubmission.headSha,
    maxFixRounds: ctx.options.snapshot.budgets.maxFixRounds,
  });
  let latestChangeset = params.initialSubmission.changeset;

  while (true) {
    const roundRes = await executeReviewAndVerificationRound(
      ctx,
      awaiting,
      params.prNumber,
    );
    if (!roundRes.ok) {
      return {
        converged: false,
        breaker: buildPostPrBreaker(ctx, params, roundRes.code, roundRes.reason, {
          roundsExecuted: awaiting.rounds.length,
          fixRoundsUsed: awaiting.fixRoundsUsed,
        }),
      };
    }

    const transitioned = recordRoundEvaluation(awaiting, roundRes.evaluation);
    assertOk(transitioned.ok, "Round evaluation transition must match awaiting round");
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

    assertOk(
      nextState.status !== "awaiting_round",
      "Failed evaluation must transition to fix or premise-attack state",
    );
    const fixed = await executeFixRoundStep(ctx, params, nextState);
    if (!fixed.ok) {
      return { converged: false, breaker: fixed.breaker };
    }
    latestChangeset = fixed.changeset;
    awaiting = fixed.nextState;
  }
}

function collectApprovedEvidencePaths(
  store: CheckpointStore,
  ticketId: string,
  approvedRound: number,
): readonly string[] {
  const ledger = loadRunLedger(store);
  const round = ledger.rounds.find(
    (entry) =>
      entry.contract.ticketId === ticketId &&
      entry.contract.round === approvedRound,
  )!;
  const paths: string[] = [];
  for (const verdict of Object.values(round.verdicts)) {
    if (verdict.role !== "Verifier") {
      continue;
    }
    for (const cmd of verdict.evidence.commands) {
      for (const ref of cmd.artifactRefs) {
        paths.push(isAbsolute(ref) ? ref : join(store.paths.runDir, ref));
      }
    }
  }
  return paths;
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
    store: ctx.options.store,
    expectedEpoch: ctx.options.expectedEpoch,
    prNumber: params.prNumber,
    candidate: {
      runId: ctx.runId,
      ticketId: ctx.options.ticket.ticketId,
      round: params.approvedRound,
      expectedHeadSha: params.approvedHeadSha,
      expectedBaseBranch: ctx.options.snapshot.baseBranch,
      expectedBaseRefOid: ctx.options.snapshot.baseSha,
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
  if (ctx.options.nativeFallback !== undefined) {
    const eligibility = evaluateAutoMergeEligibility({
      matrix: ctx.options.nativeFallback.matrix,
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
    expectedBaseBranch: ctx.options.snapshot.baseBranch,
    remote: ctx.options.remote,
    ...(ctx.options.reconcileMaxPolls !== undefined
      ? { maxPolls: ctx.options.reconcileMaxPolls }
      : {}),
    ...(ctx.options.reconcilePollIntervalMs !== undefined
      ? { pollIntervalMs: ctx.options.reconcilePollIntervalMs }
      : {}),
    ...(ctx.options.sleep !== undefined ? { sleep: ctx.options.sleep } : {}),
    intentFence: {
      store: ctx.options.store,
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
    ctx.options.store,
    ctx.options.ticket.ticketId,
    params.approvedRound,
  );
  const cleanup = await runSafePostMergeCleanup({
    runId: ctx.runId,
    reconciliation,
    paths: ctx.options.store.paths,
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
    store: options.store,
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
    baseBranch: options.snapshot.baseBranch,
  });
  const initialImpl = await runImplementerAttempt(ctx, {
    attempt: 1,
    cwd: prepared.worktreePath,
    branchName: prepared.branchName,
    decision,
    discipline,
    report,
  });
  if (!initialImpl.ok) {
    return buildPrePrBreaker(ctx, initialImpl.code, initialImpl.reason, {
      decision,
      discipline,
    });
  }

  const prCreated = await createPrIdempotent(ctx, initialImpl.submission, report);
  if (!prCreated.ok) {
    return buildPrePrBreaker(ctx, prCreated.code, prCreated.reason, {
      decision,
      discipline,
    });
  }

  const convergenceResult = await runConvergenceLoop(ctx, {
    decision,
    discipline,
    report,
    initialSubmission: initialImpl.submission,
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
  const routed = routeTicketForLoop(ctx);
  if (!routed.ok) {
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
    return buildPrePrBreaker(ctx, research.code, research.reason, { decision });
  }

  if (decision.nonCodeInvestigation) {
    return runInvestigationClosurePhase(ctx, decision, research.report);
  }
  return runCodeDeliveryPipeline(ctx, decision, research.report);
}
