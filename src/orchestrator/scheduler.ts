import type {
  AuditDigest,
  AuditRiskEntry,
  AuditTradeoffEntry,
  DegradedAuditSection,
  EvidenceInventoryEntry,
  SpecLifecycleStatus,
} from "../audit/digest.ts";
import {
  isNonEmptyString,
  isPositiveInteger,
  isValidGitSha,
} from "../domain/guards.ts";
import {
  type AutoMergeLockPolicyDecision,
  evaluateAutoMergeLockPolicy,
} from "../domain/landing-policy.ts";
import type { CircuitBreakerScope, RoleName } from "../domain/types.ts";
import {
  type CiGateConfig,
  type CircuitBreakerSignal,
  landVerifiedPullRequest,
  type LandVerifiedPullRequestResult,
  type MergeGateRedLineInput,
  type MergeGateRemoteAdapter,
} from "../gate/merge-gate.ts";
import { queryTicketBaseDriftRequeueCounts } from "../ledger/ledger.ts";
import {
  classifyTicketType,
  isExecutableTicketIssue,
  type SpecAcceptanceCriterion,
} from "../planner/splitter.ts";
import type {
  ExternalWriteOperation,
  FrozenRunSnapshot,
  IntegrationBranchMode,
  StartupExecutionMode,
} from "../preflight/gate.ts";
import type { ModelTierLevel, RunControlPlane } from "../state/checkpoint.ts";
import type { NotificationPort } from "../transport/types.ts";
import {
  buildAndDeliverRunDigest,
  resolveEffectiveSpecStatus,
} from "./internal/closeout.ts";
import {
  createInitialCircuitBreakerState,
  evaluateSpecCloseout,
  isUpstreamDependencySatisfied,
  resolveRoleAvailability,
  selectConflictFreeBatch,
  selectFrontierTickets,
} from "./internal/frontier.ts";
import {
  checkRunFence,
  haltOnFence,
  type OrchestratorMutableState,
  type Phase1ExecutionEntry,
  reconcileBatchOutcomes,
} from "./internal/reconcile.ts";

export interface RemoteIssueRecord {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: "OPEN" | "CLOSED";
  readonly labels: readonly string[];
  readonly blockedBy?: readonly number[];
}

export interface PaginatedIssueSource {
  listIssues(options: {
    readonly state?: "open" | "closed" | "all";
    readonly label?: string;
    readonly page: number;
    readonly perPage: number;
  }): readonly RemoteIssueRecord[] | Promise<readonly RemoteIssueRecord[]>;
}

export type IssueFetchFilter = "executable" | "tickets" | "all";

export interface FetchAllPaginatedIssuesOptions {
  readonly state?: "open" | "closed" | "all";
  readonly label?: string;
  readonly perPage?: number;
  readonly filter?: IssueFetchFilter;
}

export interface FetchAllPaginatedIssuesResult {
  readonly issues: readonly RemoteIssueRecord[];
  readonly pagesFetched: number;
  readonly totalFetchedBeforeFilter: number;
  readonly excludedSpecsCount: number;
}

export type TicketDeliveryProof =
  | {
      readonly kind: "merged_pr";
      readonly prNumber: number;
      readonly remoteState: "MERGED" | "QUEUED" | "OPEN" | "CLOSED";
      readonly landedSha: string;
    }
  | {
      readonly kind: "verified_investigation";
      readonly verifiedArtifactIds: readonly string[];
      readonly verifierApproved: boolean;
    }
  | {
      readonly kind: "authorized_waiver";
      readonly waiverId: string;
      readonly waivedBy: string;
      readonly reason: string;
    };

export type SchedulerTicketStatus =
  | "pending"
  | "completed"
  | "human_queue"
  | "circuit_breaker"
  | "wontfix"
  | "closed_unverified";

export interface SchedulerTicketNode {
  readonly ticketId: string;
  readonly issueNumber?: number;
  readonly title: string;
  readonly body?: string;
  readonly labels: readonly string[];
  readonly blockedBy: readonly string[];
  readonly acceptanceCriteriaIds: readonly string[];
  readonly requiredRoles?: readonly RoleName[];
  readonly touchedAreas?: readonly string[];
  readonly conflictWith?: readonly string[];
  readonly conflictGroup?: string;
  readonly status: SchedulerTicketStatus;
  readonly deliveryProof?: TicketDeliveryProof;
  readonly humanReason?: string;
  readonly recoveryEntryPoint?: string;
  readonly prNumber?: number;
}

export interface ConflictDeferral {
  readonly ticketId: string;
  readonly conflictsWithTicketIds: readonly string[];
}

export interface ParallelBatchRecord {
  readonly batchNumber: number;
  readonly ticketIds: readonly string[];
  readonly worktreePaths: readonly string[];
  readonly deferredByConflict: readonly ConflictDeferral[];
}

export interface SequentialMergeReceipt {
  readonly ticketId: string;
  readonly prNumber: number;
  readonly targetBranch: string;
  readonly baseShaBefore: string;
  readonly landedSha: string;
}

export interface RequiredHumanItem {
  readonly itemKey: string;
  readonly title: string;
  readonly reason: string;
  readonly completed: boolean;
  readonly blockedTicketIds?: readonly string[];
  readonly recoveryEntryPoint: string;
}

export interface CircuitBreakerEvent {
  readonly id: string;
  readonly scope: CircuitBreakerScope;
  readonly code: string;
  readonly reason: string;
  readonly triggeredAt: string;
  readonly ticketId?: string;
  readonly cli?: string;
  readonly tier?: ModelTierLevel;
  readonly role?: RoleName;
}

export interface DisabledCapabilityRecord {
  readonly cli: string;
  readonly tier?: ModelTierLevel;
  readonly reason: string;
}

export interface RoleCapabilityRouting {
  readonly role: RoleName;
  readonly primaryCli: string;
  readonly secondaryCli?: string;
}

export interface CircuitBreakerState {
  readonly runHalted: boolean;
  readonly runHaltReason?: string;
  readonly haltedTicketIds: readonly string[];
  readonly disabledCapabilities: readonly DisabledCapabilityRecord[];
  readonly events: readonly CircuitBreakerEvent[];
}

export interface SpecCriterionEvidence {
  readonly criterionId: string;
  readonly passed: boolean;
  readonly evidenceRef: string;
  readonly summary: string;
}

export interface CrossTicketAcceptanceReport {
  readonly integratedBaseSha: string;
  readonly passed: boolean;
  readonly command?: string;
  readonly criteriaEvidence: readonly SpecCriterionEvidence[];
  readonly verifiedAt: string;
}

export type SpecCloseoutReason =
  | "all_deliverables_and_acceptance_verified"
  | "run_circuit_breaker_active"
  | "incomplete_deliverables"
  | "missing_cross_ticket_acceptance"
  | "integrated_base_sha_mismatch"
  | "cross_ticket_acceptance_failed"
  | "missing_criterion_evidence";

export interface SpecCloseoutResult {
  readonly canCloseSpec: boolean;
  readonly specStatus: SpecLifecycleStatus;
  readonly reason: SpecCloseoutReason;
  readonly integratedBaseSha: string;
  readonly incompleteTicketIds: readonly string[];
  readonly incompleteHumanItemIds: readonly string[];
  readonly missingCriteriaIds: readonly string[];
}

export interface VerificationLockMetrics {
  readonly activeCount: number;
  readonly maxObservedConcurrency: number;
  readonly totalAcquisitions: number;
  readonly serializedWaitCount: number;
}

export interface VerificationLockCallbacks {
  readonly onWaitStart?: () => void;
  readonly onWaitEnd?: () => void;
}

export interface SerializedVerificationLock {
  readonly enabled: boolean;
  runExclusive<T>(
    ticketId: string,
    task: () => Promise<T> | T,
    callbacks?: VerificationLockCallbacks,
  ): Promise<T>;
  getMetrics(): VerificationLockMetrics;
}

export interface AllocatedWorktree {
  readonly worktreePath: string;
  readonly branchName: string;
}

export interface TicketExecutionContext {
  readonly ticket: SchedulerTicketNode;
  readonly worktree: AllocatedWorktree;
  readonly targetBranch: string;
  readonly defaultBranch: string;
  readonly baseSha: string;
  readonly activeTiers: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
  readonly breakerState: CircuitBreakerState;
  readonly verificationLock: SerializedVerificationLock;
  readonly executionMode: StartupExecutionMode;
  readonly authorizedWrites: readonly ExternalWriteOperation[];
  readonly allowAutoMerge: boolean;
  readonly requeueCount?: number;
}

interface TicketAuditContributions {
  readonly tradeoffs?: readonly AuditTradeoffEntry[];
  readonly residualRisks?: readonly AuditRiskEntry[];
  readonly evidenceIssues?: readonly EvidenceInventoryEntry[];
}

export type TicketPhase1Outcome =
  | (TicketAuditContributions & {
      readonly status: "ready_to_land";
      readonly prNumber: number;
      readonly targetBranch: string;
      readonly targetBaseSha?: string;
      readonly headBranch: string;
      readonly headSha: string;
      readonly reviewSummary: string;
      readonly verificationSummary: string;
    })
  | (TicketAuditContributions & {
      readonly status: "closed_investigation";
      readonly verifiedArtifactIds: readonly string[];
      readonly verifierApproved: true;
      readonly verificationSummary: string;
    })
  | (TicketAuditContributions & {
      readonly status: "routed_human";
      readonly reason: string;
      readonly recoveryEntryPoint: string;
      readonly prNumber?: number;
      readonly reviewSummary?: string;
      readonly verificationSummary?: string;
    })
  | (TicketAuditContributions & {
      readonly status: "circuit_breaker";
      readonly breaker: CircuitBreakerEvent;
      readonly recoveryEntryPoint: string;
      readonly prNumber?: number;
      readonly reviewSummary?: string;
      readonly verificationSummary?: string;
    });

export interface TicketLandingInput {
  readonly ticket: SchedulerTicketNode;
  readonly worktree: AllocatedWorktree;
  readonly prNumber: number;
  readonly targetBranch: string;
  readonly headBranch: string;
  readonly headSha: string;
  readonly expectedBaseSha: string;
}

export type TicketLandingOutcome =
  | {
      readonly status: "merged";
      readonly prNumber: number;
      readonly landedSha: string;
      readonly targetBranch?: string;
    }
  | {
      readonly status: "base_drifted_requeue";
      readonly reason: string;
      readonly driftedBaseSha?: string;
    }
  | {
      readonly status: "rejected";
      readonly reason: string;
      readonly breaker?: CircuitBreakerEvent;
      readonly recoveryEntryPoint?: string;
    };

export interface FinalIntegrationPrPreparation {
  readonly prNumber: number;
  readonly round: number;
  readonly expectedDefaultBranchSha: string;
  readonly ci: CiGateConfig;
  readonly redLine: MergeGateRedLineInput;
  readonly circuitBreakers?: readonly CircuitBreakerSignal[];
}

export interface SpecIntegrationBranchHooks {
  readonly integrationBranchName?: string;
  readonly ensureIntegrationBranch: (input: {
    readonly integrationBranch: string;
    readonly defaultBranch: string;
    readonly baseSha: string;
  }) =>
    | { readonly branchName: string; readonly headSha: string }
    | Promise<{ readonly branchName: string; readonly headSha: string }>;
  readonly prepareFinalIntegrationPr: (input: {
    readonly specId: string;
    readonly integrationBranch: string;
    readonly integrationHeadSha: string;
    readonly defaultBranch: string;
    readonly defaultBaseSha: string;
  }) => FinalIntegrationPrPreparation | Promise<FinalIntegrationPrPreparation>;
  readonly remote: MergeGateRemoteAdapter;
  readonly reconcileOptions?: {
    readonly maxPolls?: number;
    readonly pollIntervalMs?: number;
    readonly sleep?: (ms: number) => Promise<void>;
  };
}

export interface RunSpecOrchestratorOptions {
  readonly runId: string;
  readonly snapshot: FrozenRunSnapshot;
  readonly specTitle: string;
  readonly acceptanceCriteria: readonly SpecAcceptanceCriterion[];
  readonly tickets: readonly SchedulerTicketNode[];
  readonly requiredHumanItems?: readonly RequiredHumanItem[];
  readonly roleRoutings?: readonly RoleCapabilityRouting[];
  readonly initialBreakerState?: CircuitBreakerState;
  readonly staleOrInaccessibleEvidence?: readonly EvidenceInventoryEntry[];
  readonly initialBaseSha?: string;
  readonly maxRequeuePerTicket?: number;
  readonly allocateWorktree: (input: {
    readonly runId: string;
    readonly ticketId: string;
    readonly baseBranch: string;
    readonly baseSha: string;
  }) => AllocatedWorktree | Promise<AllocatedWorktree>;
  readonly executeTicket: (
    ticket: SchedulerTicketNode,
    context: TicketExecutionContext,
  ) => TicketPhase1Outcome | Promise<TicketPhase1Outcome>;
  readonly landTicket: (
    input: TicketLandingInput,
  ) => TicketLandingOutcome | Promise<TicketLandingOutcome>;
  readonly integrationBranch?: SpecIntegrationBranchHooks;
  readonly runCrossTicketAcceptance?: (input: {
    readonly specId: string;
    readonly integratedBaseSha: string;
    readonly integrationBranch?: string;
    readonly acceptanceCriteria: readonly SpecAcceptanceCriterion[];
    readonly landedTickets: readonly SchedulerTicketNode[];
  }) => CrossTicketAcceptanceReport | Promise<CrossTicketAcceptanceReport>;
  readonly closeSpecIssue?: (input: {
    readonly specId: string;
    readonly integratedBaseSha: string;
    readonly evidenceSummary: string;
  }) => void | Promise<void>;
  readonly notifier?: NotificationPort;
  readonly now?: () => string;
  readonly controlPlane?: RunControlPlane;
  readonly expectedEpoch?: number;
  readonly degradation?: DegradedAuditSection;
}

export interface SpecOrchestratorResult {
  readonly runId: string;
  readonly specId: string;
  readonly integrationBranchMode: IntegrationBranchMode;
  readonly integrationBranch?: string;
  readonly maxParallelTickets: number;
  readonly serializeVerification: boolean;
  readonly specStatus: SpecLifecycleStatus;
  readonly specClosed: boolean;
  readonly mainBranchMerged: boolean;
  readonly pausedDuringRun: boolean;
  readonly externalSideEffectsHalted: boolean;
  readonly integratedBaseSha: string;
  readonly mainLandedSha?: string;
  readonly finalPrNumber?: number;
  readonly finalLanding?: LandVerifiedPullRequestResult;
  readonly dispatchedTicketIds: readonly string[];
  readonly tickets: readonly SchedulerTicketNode[];
  readonly breakerState: CircuitBreakerState;
  readonly batches: readonly ParallelBatchRecord[];
  readonly mergeOrder: readonly SequentialMergeReceipt[];
  readonly verificationMetrics: VerificationLockMetrics;
  readonly maxObservedWorktreeConcurrency: number;
  readonly closeout: SpecCloseoutResult;
  readonly auditDigest: AuditDigest;
  readonly auditDigestMarkdown: string;
  readonly auditDigestPath?: string;
  readonly notificationSent: boolean;
  readonly directDefaultMergeBlocked?: {
    readonly ticketId: string;
    readonly attemptedTargetBranch: string;
  };
}

export class SchedulerValidationError extends Error {
  override readonly name = "SchedulerValidationError";
}

function matchesIssueFilter(
  issue: RemoteIssueRecord,
  filter: IssueFetchFilter,
): boolean {
  if (filter === "all") {
    return true;
  }
  if (filter === "tickets") {
    return classifyTicketType(issue) === "ticket";
  }
  return isExecutableTicketIssue(issue);
}

function appendUniquePageItems(
  pageItems: readonly RemoteIssueRecord[],
  seenNumbers: Set<number>,
  fetched: RemoteIssueRecord[],
): number {
  let added = 0;
  for (const item of pageItems) {
    if (!seenNumbers.has(item.number)) {
      seenNumbers.add(item.number);
      fetched.push(item);
      added += 1;
    }
  }
  return added;
}

export async function fetchAllPaginatedIssues(
  source: PaginatedIssueSource,
  options: FetchAllPaginatedIssuesOptions = {},
): Promise<FetchAllPaginatedIssuesResult> {
  const {
    perPage = 30,
    state = "open",
    filter = "executable",
    label,
  } = options;
  if (!isPositiveInteger(perPage)) {
    throw new SchedulerValidationError(
      `perPage must be a positive safe integer, received ${String(perPage)}`,
    );
  }

  const seenNumbers = new Set<number>();
  const fetched: RemoteIssueRecord[] = [];
  let pagesFetched = 0;

  for (let page = 1; ; page += 1) {
    const pageItems = await source.listIssues({
      state,
      ...(label !== undefined ? { label } : {}),
      page,
      perPage,
    });
    pagesFetched += 1;

    const added = appendUniquePageItems(pageItems, seenNumbers, fetched);
    if (pageItems.length < perPage || added === 0) {
      break;
    }
  }

  const excludedSpecsCount =
    filter === "all"
      ? 0
      : fetched.filter((issue) => classifyTicketType(issue) === "spec").length;

  return {
    issues: fetched.filter((issue) => matchesIssueFilter(issue, filter)),
    pagesFetched,
    totalFetchedBeforeFilter: fetched.length,
    excludedSpecsCount,
  };
}

function notifyVerificationCallback(
  callbacks: VerificationLockCallbacks | undefined,
  event: keyof VerificationLockCallbacks,
): void {
  const fn = callbacks?.[event];
  if (fn !== undefined) {
    fn();
  }
}

export function createSerializedVerificationLock(
  options: boolean | { readonly enabled?: boolean } = {},
): SerializedVerificationLock {
  const enabled =
    typeof options === "boolean" ? options : (options.enabled ?? true);
  let locked = false;
  let activeCount = 0;
  let maxObservedConcurrency = 0;
  let totalAcquisitions = 0;
  let serializedWaitCount = 0;
  const waiters: (() => void)[] = [];

  async function acquire(
    callbacks?: VerificationLockCallbacks,
  ): Promise<boolean> {
    if (!enabled) {
      return false;
    }
    if (!locked) {
      locked = true;
      return false;
    }
    serializedWaitCount += 1;
    notifyVerificationCallback(callbacks, "onWaitStart");
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
    return true;
  }

  function release(): void {
    if (!enabled) {
      return;
    }
    const next = waiters.shift();
    if (next !== undefined) {
      next();
      return;
    }
    locked = false;
  }

  return {
    enabled,
    async runExclusive<T>(
      _ticketId: string,
      task: () => Promise<T> | T,
      callbacks?: VerificationLockCallbacks,
    ): Promise<T> {
      const waited = await acquire(callbacks);
      activeCount += 1;
      totalAcquisitions += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, activeCount);
      try {
        if (waited) {
          notifyVerificationCallback(callbacks, "onWaitEnd");
        }
        return await task();
      } finally {
        activeCount -= 1;
        release();
      }
    },
    getMetrics(): VerificationLockMetrics {
      return {
        activeCount,
        maxObservedConcurrency,
        totalAcquisitions,
        serializedWaitCount,
      };
    },
  };
}

function sanitizeBranchSegment(specId: string): string {
  const slug = specId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug !== "" ? slug : "spec";
}

function assertNonEmptyField(name: string, value: string): void {
  if (!isNonEmptyString(value)) {
    throw new SchedulerValidationError(`${name} must be a non-empty string`);
  }
}

function assertPositiveIntSetting(name: string, value: unknown): number {
  if (!isPositiveInteger(value)) {
    throw new SchedulerValidationError(
      `${name} must be a positive safe integer, received ${String(value)}`,
    );
  }
  return value;
}

function assertUniqueTicketIds(tickets: readonly SchedulerTicketNode[]): void {
  const seen = new Set<string>();
  for (const ticket of tickets) {
    if (seen.has(ticket.ticketId)) {
      throw new SchedulerValidationError(
        `Duplicate ticketId "${ticket.ticketId}" in Spec orchestrator input`,
      );
    }
    seen.add(ticket.ticketId);
  }
}

function resolveValidatedTargetBranch(
  options: RunSpecOrchestratorOptions,
): string {
  const { snapshot, integrationBranch } = options;
  if (snapshot.integrationBranchMode !== "spec_integration_branch") {
    return snapshot.baseBranch;
  }
  if (integrationBranch === undefined) {
    throw new SchedulerValidationError(
      'integrationBranch hooks are required when snapshot.integrationBranchMode is "spec_integration_branch"',
    );
  }
  const branchName =
    integrationBranch.integrationBranchName !== undefined
      ? integrationBranch.integrationBranchName.trim()
      : `integration/${sanitizeBranchSegment(snapshot.specId)}`;
  if (!isNonEmptyString(branchName) || branchName === snapshot.baseBranch) {
    throw new SchedulerValidationError(
      `Integration branch name "${branchName}" must be non-empty and distinct from default branch "${snapshot.baseBranch}"`,
    );
  }
  return branchName;
}

type IntegrationLandingPlan =
  | { readonly mode: "per_ticket_pr" }
  | { readonly mode: "integration_locked" }
  | {
      readonly mode: "integration_auto_merge";
      readonly controlPlane: RunControlPlane;
      readonly expectedEpoch: number;
    };

interface ValidatedOrchestratorConfig {
  readonly defaultBaseSha: string;
  readonly maxParallelTickets: number;
  readonly serializeVerification: boolean;
  readonly maxRequeuePerTicket: number;
  readonly targetBranch: string;
  readonly mergePolicy: AutoMergeLockPolicyDecision;
  readonly integrationLandingPlan: IntegrationLandingPlan;
}

function resolveIntegrationLandingPlan(
  options: RunSpecOrchestratorOptions,
  mergePolicy: AutoMergeLockPolicyDecision,
): IntegrationLandingPlan {
  if (options.snapshot.integrationBranchMode !== "spec_integration_branch") {
    return { mode: "per_ticket_pr" };
  }
  if (!mergePolicy.allowAutoMerge) {
    return { mode: "integration_locked" };
  }
  if (
    options.controlPlane === undefined ||
    options.expectedEpoch === undefined
  ) {
    throw new SchedulerValidationError(
      'controlPlane and expectedEpoch are required to land the final integration PR in "spec_integration_branch" mode',
    );
  }
  return {
    mode: "integration_auto_merge",
    controlPlane: options.controlPlane,
    expectedEpoch: options.expectedEpoch,
  };
}

function validateOrchestratorOptions(
  options: RunSpecOrchestratorOptions,
): ValidatedOrchestratorConfig {
  assertNonEmptyField("runId", options.runId);
  assertNonEmptyField("specTitle", options.specTitle);
  assertNonEmptyField("snapshot.specId", options.snapshot.specId);
  assertNonEmptyField("snapshot.baseBranch", options.snapshot.baseBranch);

  const defaultBaseSha = options.initialBaseSha ?? options.snapshot.baseSha;
  if (!isValidGitSha(defaultBaseSha)) {
    throw new SchedulerValidationError(
      `initialBaseSha must be a valid git SHA, received "${String(defaultBaseSha)}"`,
    );
  }
  const maxParallelTickets = assertPositiveIntSetting(
    "snapshot.maxParallelTickets",
    options.snapshot.maxParallelTickets ?? 1,
  );
  const maxRequeuePerTicket = assertPositiveIntSetting(
    "maxRequeuePerTicket",
    options.maxRequeuePerTicket ?? 3,
  );
  if (
    options.controlPlane !== undefined &&
    !isPositiveInteger(options.expectedEpoch)
  ) {
    throw new SchedulerValidationError(
      `expectedEpoch must be a positive safe integer when controlPlane is provided, received ${String(options.expectedEpoch)}`,
    );
  }
  assertUniqueTicketIds(options.tickets);
  const targetBranch = resolveValidatedTargetBranch(options);
  const mergePolicy = evaluateAutoMergeLockPolicy({
    snapshot: options.snapshot,
  });
  const integrationLandingPlan = resolveIntegrationLandingPlan(
    options,
    mergePolicy,
  );

  return {
    defaultBaseSha,
    maxParallelTickets,
    serializeVerification: options.snapshot.serializeVerification ?? false,
    maxRequeuePerTicket,
    targetBranch,
    mergePolicy,
    integrationLandingPlan,
  };
}

async function allocateBatchWorktrees(
  batch: readonly SchedulerTicketNode[],
  options: RunSpecOrchestratorOptions,
  targetBranch: string,
  baseSha: string,
): Promise<
  readonly {
    readonly ticket: SchedulerTicketNode;
    readonly worktree: AllocatedWorktree;
  }[]
> {
  const seenPaths = new Set<string>();
  const assignments: {
    readonly ticket: SchedulerTicketNode;
    readonly worktree: AllocatedWorktree;
  }[] = [];

  for (const ticket of batch) {
    const worktree = await options.allocateWorktree({
      runId: options.runId,
      ticketId: ticket.ticketId,
      baseBranch: targetBranch,
      baseSha,
    });
    if (seenPaths.has(worktree.worktreePath)) {
      throw new SchedulerValidationError(
        `Duplicate worktree path "${worktree.worktreePath}" assigned to concurrent ticket "${ticket.ticketId}"`,
      );
    }
    seenPaths.add(worktree.worktreePath);
    assignments.push({ ticket, worktree });
  }
  return assignments;
}

async function executeBatchConcurrently(params: {
  readonly assignments: readonly {
    readonly ticket: SchedulerTicketNode;
    readonly worktree: AllocatedWorktree;
  }[];
  readonly state: OrchestratorMutableState;
  readonly options: RunSpecOrchestratorOptions;
  readonly targetBranch: string;
  readonly activeTiers: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
  readonly verificationLock: SerializedVerificationLock;
  readonly allowAutoMerge: boolean;
}): Promise<readonly Phase1ExecutionEntry[]> {
  const {
    assignments,
    state,
    options,
    targetBranch,
    activeTiers,
    verificationLock,
    allowAutoMerge,
  } = params;

  const batchBaseSha = state.currentBaseSha;
  return Promise.all(
    assignments.map(async (assignment) => {
      state.activeWorktrees += 1;
      state.maxObservedWorktreeConcurrency = Math.max(
        state.maxObservedWorktreeConcurrency,
        state.activeWorktrees,
      );
      try {
        const outcome = await options.executeTicket(assignment.ticket, {
          ticket: assignment.ticket,
          worktree: assignment.worktree,
          targetBranch,
          defaultBranch: options.snapshot.baseBranch,
          baseSha: batchBaseSha,
          activeTiers,
          breakerState: state.breakerState,
          verificationLock,
          executionMode: options.snapshot.executionMode,
          authorizedWrites: options.snapshot.authorizedWrites,
          allowAutoMerge,
          requeueCount: state.requeueCounts.get(assignment.ticket.ticketId) ?? 0,
        });
        return {
          ticket: assignment.ticket,
          worktree: assignment.worktree,
          baseSha: batchBaseSha,
          outcome,
        };
      } finally {
        state.activeWorktrees -= 1;
      }
    }),
  );
}

async function prepareIntegrationTargetIfNeeded(
  state: OrchestratorMutableState,
  options: RunSpecOrchestratorOptions,
  config: ValidatedOrchestratorConfig,
): Promise<void> {
  if (
    options.snapshot.integrationBranchMode !== "spec_integration_branch" ||
    options.integrationBranch === undefined ||
    state.breakerState.runHalted
  ) {
    return;
  }
  const fence = checkRunFence(options);
  if (!fence.active) {
    haltOnFence(state, fence.paused);
    return;
  }
  const ensured = await options.integrationBranch.ensureIntegrationBranch({
    integrationBranch: config.targetBranch,
    defaultBranch: options.snapshot.baseBranch,
    baseSha: config.defaultBaseSha,
  });
  state.integrationBranch = config.targetBranch;
  state.currentBaseSha = ensured.headSha;
}

async function runFrontierWaves(params: {
  readonly state: OrchestratorMutableState;
  readonly options: RunSpecOrchestratorOptions;
  readonly config: ValidatedOrchestratorConfig;
  readonly roleRoutings: readonly RoleCapabilityRouting[];
  readonly verificationLock: SerializedVerificationLock;
  readonly now: () => string;
}): Promise<void> {
  const { state, options, config, roleRoutings, verificationLock, now } = params;

  while (!state.breakerState.runHalted && !state.externalSideEffectsHalted) {
    const fence = checkRunFence(options);
    if (!fence.active) {
      haltOnFence(state, fence.paused);
      return;
    }

    const frontier = selectFrontierTickets(
      [...state.ticketMap.values()],
      state.breakerState,
      roleRoutings,
    );
    if (frontier.runnable.length === 0) {
      return;
    }

    const batch = selectConflictFreeBatch(
      frontier.runnable,
      config.maxParallelTickets,
    );
    const assignments = await allocateBatchWorktrees(
      batch.selected,
      options,
      config.targetBranch,
      state.currentBaseSha,
    );
    state.dispatchedTicketIds.push(...assignments.map((a) => a.ticket.ticketId));
    state.batches.push({
      batchNumber: state.batches.length + 1,
      ticketIds: assignments.map((a) => a.ticket.ticketId),
      worktreePaths: assignments.map((a) => a.worktree.worktreePath),
      deferredByConflict: batch.deferredByConflict,
    });

    const availability = resolveRoleAvailability(
      roleRoutings,
      state.breakerState.disabledCapabilities,
    );
    const entries = await executeBatchConcurrently({
      assignments,
      state,
      options,
      targetBranch: config.targetBranch,
      activeTiers: availability.activeTiers,
      verificationLock,
      allowAutoMerge: config.mergePolicy.allowAutoMerge,
    });

    await reconcileBatchOutcomes(
      {
        state,
        options,
        targetBranch: config.targetBranch,
        integrationBranchMode: options.snapshot.integrationBranchMode,
        maxRequeuePerTicket: config.maxRequeuePerTicket,
        roleRoutings,
        mergePolicy: config.mergePolicy,
        now,
      },
      entries,
    );
  }
}

async function maybeRunCrossTicketAcceptance(
  state: OrchestratorMutableState,
  tickets: readonly SchedulerTicketNode[],
  options: RunSpecOrchestratorOptions,
  targetBranch: string,
  preCheckReason: SpecCloseoutReason,
): Promise<CrossTicketAcceptanceReport | undefined> {
  if (
    state.pausedDuringRun ||
    state.externalSideEffectsHalted ||
    state.breakerState.runHalted ||
    preCheckReason !== "missing_cross_ticket_acceptance" ||
    options.runCrossTicketAcceptance === undefined
  ) {
    return undefined;
  }
  const fence = checkRunFence(options);
  if (!fence.active) {
    haltOnFence(state, fence.paused);
    return undefined;
  }
  return options.runCrossTicketAcceptance({
    specId: options.snapshot.specId,
    integratedBaseSha: state.currentBaseSha,
    ...(options.snapshot.integrationBranchMode === "spec_integration_branch"
      ? { integrationBranch: targetBranch }
      : {}),
    acceptanceCriteria: options.acceptanceCriteria,
    landedTickets: tickets.filter((t) => isUpstreamDependencySatisfied(t)),
  });
}

function buildFinalIntegrationHumanItem(params: {
  readonly specId: string;
  readonly defaultBranch: string;
  readonly integrationBranch: string;
  readonly runId: string;
  readonly finalPrNumber?: number;
  readonly reason: string;
  readonly category: "acceptance_pending" | "circuit_breaker";
}): {
  readonly itemId: string;
  readonly title: string;
  readonly category: "acceptance_pending" | "circuit_breaker";
  readonly reason: string;
  readonly blockingImpact: number;
  readonly blockedTicketIds: readonly string[];
  readonly recoveryEntryPoint: string;
} {
  const recoveryEntryPoint =
    params.finalPrNumber !== undefined
      ? `Review and merge final integration PR #${params.finalPrNumber} (${params.integrationBranch} -> ${params.defaultBranch}), then resume /linear-mode ${params.runId}`
      : `Create, review, and merge final integration PR (${params.integrationBranch} -> ${params.defaultBranch}), then resume /linear-mode ${params.runId}`;
  return {
    itemId: `spec-integration:${params.specId}`,
    title: `Final Spec integration PR -> ${params.defaultBranch}`,
    category: params.category,
    reason: params.reason,
    blockingImpact: 0,
    blockedTicketIds: [],
    recoveryEntryPoint,
  };
}

async function handleAutoMergeLockedIntegrationCloseout(
  state: OrchestratorMutableState,
  options: RunSpecOrchestratorOptions,
  config: ValidatedOrchestratorConfig,
  hooks: SpecIntegrationBranchHooks,
): Promise<boolean> {
  if (options.snapshot.authorizedWrites.includes("create_pr")) {
    const finalPr = await hooks.prepareFinalIntegrationPr({
      specId: options.snapshot.specId,
      integrationBranch: config.targetBranch,
      integrationHeadSha: state.currentBaseSha,
      defaultBranch: options.snapshot.baseBranch,
      defaultBaseSha: config.defaultBaseSha,
    });
    state.finalPrNumber = finalPr.prNumber;
  }
  state.finalIntegrationHumanItem = buildFinalIntegrationHumanItem({
    specId: options.snapshot.specId,
    defaultBranch: options.snapshot.baseBranch,
    integrationBranch: config.targetBranch,
    runId: options.runId,
    ...(state.finalPrNumber !== undefined
      ? { finalPrNumber: state.finalPrNumber }
      : {}),
    reason: config.mergePolicy.reason,
    category: "acceptance_pending",
  });
  return false;
}

async function submitFinalIntegrationLanding(params: {
  readonly state: OrchestratorMutableState;
  readonly options: RunSpecOrchestratorOptions;
  readonly config: ValidatedOrchestratorConfig;
  readonly hooks: SpecIntegrationBranchHooks;
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
}): Promise<{
  readonly finalPrNumber: number;
  readonly finalLanding: LandVerifiedPullRequestResult;
}> {
  const { state, options, config, hooks, controlPlane, expectedEpoch } = params;
  const finalPr = await hooks.prepareFinalIntegrationPr({
    specId: options.snapshot.specId,
    integrationBranch: config.targetBranch,
    integrationHeadSha: state.currentBaseSha,
    defaultBranch: options.snapshot.baseBranch,
    defaultBaseSha: config.defaultBaseSha,
  });
  state.finalPrNumber = finalPr.prNumber;

  const finalLanding = await landVerifiedPullRequest({
    controlPlane,
    expectedEpoch,
    prNumber: finalPr.prNumber,
    candidate: {
      runId: options.runId,
      ticketId: `spec-integration:${options.snapshot.specId}`,
      round: finalPr.round,
      expectedHeadSha: state.currentBaseSha,
      expectedBaseBranch: options.snapshot.baseBranch,
      expectedBaseRefOid: finalPr.expectedDefaultBranchSha,
    },
    ci: finalPr.ci,
    redLine: finalPr.redLine,
    ...(finalPr.circuitBreakers !== undefined
      ? { circuitBreakers: finalPr.circuitBreakers }
      : {}),
    remote: hooks.remote,
    ...hooks.reconcileOptions,
  });
  state.finalLanding = finalLanding;
  return { finalPrNumber: finalPr.prNumber, finalLanding };
}

async function recordFinalIntegrationOutcome(params: {
  readonly state: OrchestratorMutableState;
  readonly options: RunSpecOrchestratorOptions;
  readonly config: ValidatedOrchestratorConfig;
  readonly finalPrNumber: number;
  readonly finalLanding: LandVerifiedPullRequestResult;
}): Promise<boolean> {
  const { state, options, config, finalPrNumber, finalLanding } = params;
  if (finalLanding.status === "merged") {
    state.mainBranchMerged = true;
    state.mainLandedSha = finalLanding.landedSha;
    state.mergedPrs.push({
      ticketId: `spec-integration:${options.snapshot.specId}`,
      title: `Final Spec integration PR -> ${options.snapshot.baseBranch}`,
      prNumber: finalPrNumber,
      landedSha: finalLanding.landedSha,
      reviewVerdict: "PASS",
      verificationVerdict: "PASS",
    });
    await options.closeSpecIssue?.({
      specId: options.snapshot.specId,
      integratedBaseSha: finalLanding.landedSha,
      evidenceSummary: `All ${options.acceptanceCriteria.length} Spec acceptance criteria verified on ${state.currentBaseSha} and merged to ${options.snapshot.baseBranch} at ${finalLanding.landedSha}`,
    });
    return true;
  }

  const isBreakerCategory =
    finalLanding.status === "rejected" &&
    (finalLanding.code === "circuit_breaker_active" ||
      finalLanding.code === "red_line_blocked");
  state.finalIntegrationHumanItem = buildFinalIntegrationHumanItem({
    specId: options.snapshot.specId,
    defaultBranch: options.snapshot.baseBranch,
    integrationBranch: config.targetBranch,
    runId: options.runId,
    finalPrNumber,
    reason: finalLanding.reason,
    category: isBreakerCategory ? "circuit_breaker" : "acceptance_pending",
  });
  return false;
}

async function landIntegrationBranchToMain(
  state: OrchestratorMutableState,
  options: RunSpecOrchestratorOptions,
  config: ValidatedOrchestratorConfig,
  hooks: SpecIntegrationBranchHooks,
): Promise<boolean> {
  if (config.integrationLandingPlan.mode !== "integration_auto_merge") {
    return handleAutoMergeLockedIntegrationCloseout(
      state,
      options,
      config,
      hooks,
    );
  }

  const { finalPrNumber, finalLanding } = await submitFinalIntegrationLanding({
    state,
    options,
    config,
    hooks,
    controlPlane: config.integrationLandingPlan.controlPlane,
    expectedEpoch: config.integrationLandingPlan.expectedEpoch,
  });
  return recordFinalIntegrationOutcome({
    state,
    options,
    config,
    finalPrNumber,
    finalLanding,
  });
}

async function executeSpecCloseoutLanding(
  state: OrchestratorMutableState,
  options: RunSpecOrchestratorOptions,
  config: ValidatedOrchestratorConfig,
): Promise<boolean> {
  const fence = checkRunFence(options);
  if (!fence.active) {
    haltOnFence(state, fence.paused);
    return false;
  }
  if (
    options.snapshot.integrationBranchMode === "spec_integration_branch" &&
    options.integrationBranch !== undefined
  ) {
    return landIntegrationBranchToMain(
      state,
      options,
      config,
      options.integrationBranch,
    );
  }
  state.mainBranchMerged = true;
  await options.closeSpecIssue?.({
    specId: options.snapshot.specId,
    integratedBaseSha: state.currentBaseSha,
    evidenceSummary: `All ${options.acceptanceCriteria.length} Spec acceptance criteria verified on ${state.currentBaseSha}`,
  });
  return true;
}

async function resolveSpecCloseoutAndLanding(
  state: OrchestratorMutableState,
  tickets: readonly SchedulerTicketNode[],
  options: RunSpecOrchestratorOptions,
  config: ValidatedOrchestratorConfig,
): Promise<{
  readonly closeout: SpecCloseoutResult;
  readonly specClosed: boolean;
  readonly acceptanceReport?: CrossTicketAcceptanceReport;
}> {
  const { requiredHumanItems = [] } = options;
  const baseInput = {
    tickets,
    requiredHumanItems,
    acceptanceCriteria: options.acceptanceCriteria,
    currentBaseSha: state.currentBaseSha,
    breakerState: state.breakerState,
  };
  const preCheck = evaluateSpecCloseout(baseInput);
  const acceptanceReport = await maybeRunCrossTicketAcceptance(
    state,
    tickets,
    options,
    config.targetBranch,
    preCheck.reason,
  );
  const closeout = evaluateSpecCloseout({
    ...baseInput,
    ...(acceptanceReport !== undefined ? { acceptanceReport } : {}),
  });

  const canAttemptLanding =
    closeout.canCloseSpec &&
    !state.pausedDuringRun &&
    !state.externalSideEffectsHalted &&
    !state.breakerState.runHalted;

  const specClosed = canAttemptLanding
    ? await executeSpecCloseoutLanding(state, options, config)
    : false;

  return {
    closeout,
    specClosed,
    ...(acceptanceReport !== undefined ? { acceptanceReport } : {}),
  };
}

function createInitialOrchestratorState(
  options: RunSpecOrchestratorOptions,
  config: ValidatedOrchestratorConfig,
  initialBreakerState: CircuitBreakerState,
): OrchestratorMutableState {
  const persistedRequeueCounts =
    options.controlPlane !== undefined
      ? new Map(queryTicketBaseDriftRequeueCounts(options.controlPlane))
      : new Map<string, number>();
  return {
    ticketMap: new Map(
      options.tickets.map((ticket) => [ticket.ticketId, { ...ticket }]),
    ),
    requeueCounts: persistedRequeueCounts,
    seenDriftRequeues: [],
    capabilityFallbackRetried: new Set(),
    capabilityBlockedTicketIds: new Set(),
    breakerState: initialBreakerState,
    currentBaseSha: config.defaultBaseSha,
    ...(options.snapshot.integrationBranchMode === "spec_integration_branch"
      ? { integrationBranch: config.targetBranch }
      : {}),
    pausedDuringRun: false,
    externalSideEffectsHalted: initialBreakerState.runHalted,
    activeWorktrees: 0,
    maxObservedWorktreeConcurrency: 0,
    mainBranchMerged: false,
    dispatchedTicketIds: [],
    batches: [],
    mergeOrder: [],
    mergedPrs: [],
    closedInvestigations: [],
    verdictSummaries: [],
    tradeoffs: [],
    residualRisks: [],
    evidenceIssues: [...(options.staleOrInaccessibleEvidence ?? [])],
  };
}

export async function runSpecOrchestrator(
  options: RunSpecOrchestratorOptions,
): Promise<SpecOrchestratorResult> {
  const config = validateOrchestratorOptions(options);
  const {
    roleRoutings = [],
    initialBreakerState = createInitialCircuitBreakerState(),
    now = () => new Date().toISOString(),
  } = options;
  const verificationLock = createSerializedVerificationLock({
    enabled: config.serializeVerification,
  });
  const state = createInitialOrchestratorState(
    options,
    config,
    initialBreakerState,
  );

  await prepareIntegrationTargetIfNeeded(state, options, config);
  await runFrontierWaves({
    state,
    options,
    config,
    roleRoutings,
    verificationLock,
    now,
  });

  const finalTickets = [...state.ticketMap.values()];
  const finalFrontier = selectFrontierTickets(
    finalTickets,
    state.breakerState,
    roleRoutings,
  );
  const { closeout, specClosed, acceptanceReport } =
    await resolveSpecCloseoutAndLanding(state, finalTickets, options, config);
  const specStatus = resolveEffectiveSpecStatus({
    mainBranchMerged: state.mainBranchMerged,
    runHalted: state.breakerState.runHalted,
  });
  const digestDelivery = await buildAndDeliverRunDigest({
    state,
    tickets: finalTickets,
    options,
    specStatus,
    finalFrontier,
    closeout,
    acceptanceReport,
    now,
  });

  return {
    runId: options.runId,
    specId: options.snapshot.specId,
    integrationBranchMode: options.snapshot.integrationBranchMode,
    ...(state.integrationBranch !== undefined
      ? { integrationBranch: state.integrationBranch }
      : {}),
    maxParallelTickets: config.maxParallelTickets,
    serializeVerification: config.serializeVerification,
    specStatus,
    specClosed,
    mainBranchMerged: state.mainBranchMerged,
    pausedDuringRun: state.pausedDuringRun,
    externalSideEffectsHalted: state.externalSideEffectsHalted,
    integratedBaseSha: state.currentBaseSha,
    ...(state.mainLandedSha !== undefined
      ? { mainLandedSha: state.mainLandedSha }
      : {}),
    ...(state.finalPrNumber !== undefined
      ? { finalPrNumber: state.finalPrNumber }
      : {}),
    ...(state.finalLanding !== undefined
      ? { finalLanding: state.finalLanding }
      : {}),
    dispatchedTicketIds: state.dispatchedTicketIds,
    tickets: finalTickets,
    breakerState: state.breakerState,
    batches: state.batches,
    mergeOrder: state.mergeOrder,
    verificationMetrics: verificationLock.getMetrics(),
    maxObservedWorktreeConcurrency: state.maxObservedWorktreeConcurrency,
    closeout,
    ...digestDelivery,
    ...(state.directDefaultMergeBlocked !== undefined
      ? { directDefaultMergeBlocked: state.directDefaultMergeBlocked }
      : {}),
  };
}
