import type {
  AuditRiskEntry,
  AuditTradeoffEntry,
  ClosedInvestigationSummary,
  EvidenceInventoryEntry,
  HumanQueueItem,
  MergedPrSummary,
  TicketVerdictSummary,
} from "../../audit/digest.ts";
import { isValidGitSha } from "../../domain/guards.ts";
import type { AutoMergeLockPolicyDecision } from "../../domain/landing-policy.ts";
import type { LandVerifiedPullRequestResult } from "../../gate/merge-gate.ts";
import {
  hasTicketBaseDriftRoundForBase,
  queryTicketBaseDriftRequeueCounts,
} from "../../ledger/ledger.ts";
import type { IntegrationBranchMode } from "../../preflight/gate.ts";
import {
  evaluateCircuitBreaker,
  resolveCircuitBreakerTicketTransition,
} from "./frontier.ts";
import type {
  AllocatedWorktree,
  CircuitBreakerEvent,
  CircuitBreakerState,
  ParallelBatchRecord,
  RoleCapabilityRouting,
  RunSpecOrchestratorOptions,
  SchedulerTicketNode,
  SequentialMergeReceipt,
  TicketLandingOutcome,
  TicketPhase1Outcome,
} from "../scheduler.ts";

export interface DriftRequeueTuple {
  readonly ticketId: string;
  readonly headSha: string;
  readonly driftedBaseSha: string;
}

export interface OrchestratorMutableState {
  readonly ticketMap: Map<string, SchedulerTicketNode>;
  readonly requeueCounts: Map<string, number>;
  readonly seenDriftRequeues: DriftRequeueTuple[];
  readonly capabilityFallbackRetried: Set<string>;
  readonly capabilityBlockedTicketIds: Set<string>;
  breakerState: CircuitBreakerState;
  currentBaseSha: string;
  integrationBranch?: string;
  pausedDuringRun: boolean;
  externalSideEffectsHalted: boolean;
  runHaltRecoveryEntryPoint?: string;
  activeWorktrees: number;
  maxObservedWorktreeConcurrency: number;
  mainBranchMerged: boolean;
  mainLandedSha?: string;
  finalPrNumber?: number;
  finalLanding?: LandVerifiedPullRequestResult;
  finalIntegrationHumanItem?: HumanQueueItem;
  directDefaultMergeBlocked?: {
    readonly ticketId: string;
    readonly attemptedTargetBranch: string;
  };
  readonly dispatchedTicketIds: string[];
  readonly batches: ParallelBatchRecord[];
  readonly mergeOrder: SequentialMergeReceipt[];
  readonly mergedPrs: MergedPrSummary[];
  readonly closedInvestigations: ClosedInvestigationSummary[];
  readonly verdictSummaries: TicketVerdictSummary[];
  readonly tradeoffs: AuditTradeoffEntry[];
  readonly residualRisks: AuditRiskEntry[];
  readonly evidenceIssues: EvidenceInventoryEntry[];
}

export interface Phase1ExecutionEntry {
  readonly ticket: SchedulerTicketNode;
  readonly worktree: AllocatedWorktree;
  readonly baseSha: string;
  readonly outcome: TicketPhase1Outcome;
}

export type RunFenceStatus =
  | { readonly active: true }
  | { readonly active: false; readonly paused: boolean };

export function checkRunFence(
  options: RunSpecOrchestratorOptions,
): RunFenceStatus {
  if (
    options.controlPlane !== undefined &&
    options.expectedEpoch !== undefined
  ) {
    const check = options.controlPlane
      .lease(options.expectedEpoch, "scheduler")
      .checkActive();
    if (!check.active) {
      return { active: false, paused: check.status === "paused" };
    }
  }
  return { active: true };
}

export function haltOnFence(
  state: OrchestratorMutableState,
  paused: boolean,
): void {
  state.externalSideEffectsHalted = true;
  if (paused) {
    state.pausedDuringRun = true;
  }
}

function appendAuditContributions(
  state: OrchestratorMutableState,
  outcome: TicketPhase1Outcome,
): void {
  if (outcome.tradeoffs !== undefined) {
    state.tradeoffs.push(...outcome.tradeoffs);
  }
  if (outcome.residualRisks !== undefined) {
    state.residualRisks.push(...outcome.residualRisks);
  }
  if (outcome.evidenceIssues !== undefined) {
    state.evidenceIssues.push(...outcome.evidenceIssues);
  }
}

function applyBreakerTransition(
  state: OrchestratorMutableState,
  ticket: SchedulerTicketNode,
  breaker: CircuitBreakerEvent,
  recoveryEntryPoint: string,
  roleRoutings: readonly RoleCapabilityRouting[],
  prNumber?: number,
): void {
  const transition = resolveCircuitBreakerTicketTransition({
    state: state.breakerState,
    ticket,
    breaker,
    roleRoutings,
    retriedTicketIds: state.capabilityFallbackRetried,
    recoveryEntryPoint,
    ...(prNumber !== undefined ? { prNumber } : {}),
  });
  state.breakerState = transition.nextBreakerState;

  if (transition.action === "halt_run") {
    state.externalSideEffectsHalted = true;
    state.runHaltRecoveryEntryPoint = recoveryEntryPoint;
    return;
  }
  if (transition.action === "retry_fallback") {
    state.capabilityFallbackRetried.add(ticket.ticketId);
    return;
  }
  if (transition.scope === "cli_capability") {
    state.capabilityBlockedTicketIds.add(ticket.ticketId);
  }
  state.ticketMap.set(ticket.ticketId, {
    ...ticket,
    ...transition.ticketPatch,
  });
}

function applyNonMergePhase1Outcome(
  state: OrchestratorMutableState,
  ticket: SchedulerTicketNode,
  outcome: Exclude<TicketPhase1Outcome, { readonly status: "ready_to_land" }>,
  roleRoutings: readonly RoleCapabilityRouting[],
): void {
  if (outcome.status === "closed_investigation") {
    state.ticketMap.set(ticket.ticketId, {
      ...ticket,
      status: "completed",
      deliveryProof: {
        kind: "verified_investigation",
        verifiedArtifactIds: outcome.verifiedArtifactIds,
        verifierApproved: true,
      },
    });
    state.closedInvestigations.push({
      ticketId: ticket.ticketId,
      title: ticket.title,
      verifiedArtifactIds: outcome.verifiedArtifactIds,
      summary: outcome.verificationSummary,
    });
    state.verdictSummaries.push({
      ticketId: ticket.ticketId,
      status: "closed_investigation",
      reviewSummary: "Non-code investigation (PR-less closure)",
      verificationSummary: outcome.verificationSummary,
    });
    return;
  }

  if (outcome.status === "routed_human") {
    state.ticketMap.set(ticket.ticketId, {
      ...ticket,
      status: "human_queue",
      humanReason: outcome.reason,
      recoveryEntryPoint: outcome.recoveryEntryPoint,
      ...(outcome.prNumber !== undefined ? { prNumber: outcome.prNumber } : {}),
    });
    state.verdictSummaries.push({
      ticketId: ticket.ticketId,
      ...(outcome.prNumber !== undefined ? { prNumber: outcome.prNumber } : {}),
      status: "human_queue",
      reviewSummary: outcome.reviewSummary ?? "Routed to Human Queue",
      verificationSummary: outcome.verificationSummary ?? outcome.reason,
    });
    return;
  }

  state.verdictSummaries.push({
    ticketId: ticket.ticketId,
    ...(outcome.prNumber !== undefined ? { prNumber: outcome.prNumber } : {}),
    status: `circuit_breaker:${outcome.breaker.scope}`,
    reviewSummary: outcome.reviewSummary ?? outcome.breaker.reason,
    verificationSummary:
      outcome.verificationSummary ?? `Tripped ${outcome.breaker.code}`,
  });
  applyBreakerTransition(
    state,
    ticket,
    outcome.breaker,
    outcome.recoveryEntryPoint,
    roleRoutings,
    outcome.prNumber,
  );
}

function applyDirectDefaultMergeBlocked(
  state: OrchestratorMutableState,
  ticket: SchedulerTicketNode,
  prNumber: number,
  attemptedTargetBranch: string,
  integrationBranch: string,
  roleRoutings: readonly RoleCapabilityRouting[],
  now: () => string,
): void {
  const reason = `Child ticket "${ticket.ticketId}" attempted to target "${attemptedTargetBranch}" instead of integration branch "${integrationBranch}" (direct landing onto default branch is forbidden in spec_integration_branch mode)`;
  const recoveryEntryPoint = `Retarget PR #${prNumber} for ${ticket.ticketId} onto integration branch "${integrationBranch}" and re-run verification`;

  state.externalSideEffectsHalted = true;
  state.directDefaultMergeBlocked = {
    ticketId: ticket.ticketId,
    attemptedTargetBranch,
  };
  state.ticketMap.set(ticket.ticketId, {
    ...ticket,
    status: "circuit_breaker",
    prNumber,
    humanReason: reason,
    recoveryEntryPoint,
  });
  const evaluated = evaluateCircuitBreaker(
    state.breakerState,
    {
      id: `breaker:direct-default-merge:${ticket.ticketId}`,
      scope: "ticket",
      code: "direct_default_merge_forbidden",
      reason,
      triggeredAt: now(),
      ticketId: ticket.ticketId,
    },
    roleRoutings,
  );
  state.breakerState = evaluated.nextState;
  state.verdictSummaries.push({
    ticketId: ticket.ticketId,
    prNumber,
    status: "circuit_breaker:ticket",
    reviewSummary: reason,
    verificationSummary: `Blocked direct landing onto ${attemptedTargetBranch}`,
  });
}

function recordAutoMergeLockedChild(
  state: OrchestratorMutableState,
  ticket: SchedulerTicketNode,
  outcome: Extract<TicketPhase1Outcome, { readonly status: "ready_to_land" }>,
  targetBranch: string,
  runId: string,
  mergePolicyReason: string,
): void {
  state.ticketMap.set(ticket.ticketId, {
    ...ticket,
    status: "human_queue",
    prNumber: outcome.prNumber,
    humanReason: mergePolicyReason,
    recoveryEntryPoint: `Review and merge candidate PR #${outcome.prNumber} onto ${targetBranch} for ${ticket.ticketId}, then resume /linear-mode ${runId}`,
  });
  state.verdictSummaries.push({
    ticketId: ticket.ticketId,
    prNumber: outcome.prNumber,
    status: "human_queue",
    reviewSummary: outcome.reviewSummary,
    verificationSummary: outcome.verificationSummary,
  });
}

function applyMergedLanding(
  state: OrchestratorMutableState,
  ticket: SchedulerTicketNode,
  phase1: Extract<TicketPhase1Outcome, { readonly status: "ready_to_land" }>,
  landing: Extract<TicketLandingOutcome, { readonly status: "merged" }>,
  targetBranch: string,
  integrationBranchMode: IntegrationBranchMode,
): void {
  const baseShaBefore = state.currentBaseSha;
  state.currentBaseSha = landing.landedSha;
  state.mergeOrder.push({
    ticketId: ticket.ticketId,
    prNumber: landing.prNumber,
    targetBranch,
    baseShaBefore,
    landedSha: landing.landedSha,
  });
  state.ticketMap.set(ticket.ticketId, {
    ...ticket,
    status: "completed",
    prNumber: landing.prNumber,
    deliveryProof: {
      kind: "merged_pr",
      prNumber: landing.prNumber,
      remoteState: "MERGED",
      landedSha: landing.landedSha,
    },
  });
  if (integrationBranchMode === "per_ticket_pr") {
    state.mergedPrs.push({
      ticketId: ticket.ticketId,
      title: ticket.title,
      prNumber: landing.prNumber,
      landedSha: landing.landedSha,
      reviewVerdict: "PASS",
      verificationVerdict: "PASS",
    });
  }
  state.verdictSummaries.push({
    ticketId: ticket.ticketId,
    prNumber: landing.prNumber,
    status:
      integrationBranchMode === "spec_integration_branch"
        ? "merged_to_integration"
        : "merged",
    reviewSummary: phase1.reviewSummary,
    verificationSummary: phase1.verificationSummary,
  });
}

export interface ReconcileContext {
  readonly state: OrchestratorMutableState;
  readonly options: RunSpecOrchestratorOptions;
  readonly targetBranch: string;
  readonly integrationBranchMode: IntegrationBranchMode;
  readonly maxRequeuePerTicket: number;
  readonly roleRoutings: readonly RoleCapabilityRouting[];
  readonly mergePolicy: AutoMergeLockPolicyDecision;
  readonly now: () => string;
}

function syncRequeueCountsFromLedger(
  state: OrchestratorMutableState,
  options: RunSpecOrchestratorOptions,
): void {
  if (options.controlPlane === undefined) {
    return;
  }
  const ledgerCounts = queryTicketBaseDriftRequeueCounts(options.controlPlane);
  for (const [ticketId, count] of ledgerCounts.entries()) {
    const existing = state.requeueCounts.get(ticketId) ?? 0;
    if (count > existing) {
      state.requeueCounts.set(ticketId, count);
    }
  }
}

function updateCurrentBaseShaIfValid(
  state: OrchestratorMutableState,
  driftedBaseSha: string | undefined,
): void {
  if (driftedBaseSha !== undefined && isValidGitSha(driftedBaseSha)) {
    state.currentBaseSha = driftedBaseSha;
  }
}

function detectStuckDuplicateDrift(
  seen: DriftRequeueTuple[],
  ticketId: string,
  headSha: string,
  driftedBaseSha: string | undefined,
): boolean {
  if (driftedBaseSha === undefined) {
    return false;
  }
  const alreadySeen = seen.some(
    (entry) =>
      entry.ticketId === ticketId &&
      entry.headSha === headSha &&
      entry.driftedBaseSha === driftedBaseSha,
  );
  if (alreadySeen) {
    return true;
  }
  seen.push({ ticketId, headSha, driftedBaseSha });
  return false;
}

function ledgerAlreadyRecordedBaseDrift(
  options: RunSpecOrchestratorOptions,
  ticketId: string,
  driftedBaseSha: string | undefined,
): boolean {
  if (options.controlPlane === undefined || driftedBaseSha === undefined) {
    return false;
  }
  return hasTicketBaseDriftRoundForBase(
    options.controlPlane,
    ticketId,
    driftedBaseSha,
  );
}

function routeDriftFailureToHumanQueue(
  ctx: ReconcileContext,
  ticket: SchedulerTicketNode,
  phase1: Extract<TicketPhase1Outcome, { readonly status: "ready_to_land" }>,
  reason: string,
): void {
  const { state, options, targetBranch } = ctx;
  state.ticketMap.set(ticket.ticketId, {
    ...ticket,
    status: "human_queue",
    prNumber: phase1.prNumber,
    humanReason: reason,
    recoveryEntryPoint: `Rebase or merge PR #${phase1.prNumber} onto ${targetBranch} for ${ticket.ticketId}, then resume /linear-mode ${options.runId}`,
  });
  state.verdictSummaries.push({
    ticketId: ticket.ticketId,
    prNumber: phase1.prNumber,
    status: "human_queue",
    reviewSummary: phase1.reviewSummary,
    verificationSummary: reason,
  });
}

function handleBaseDriftedRequeue(
  ctx: ReconcileContext,
  ticket: SchedulerTicketNode,
  phase1: Extract<TicketPhase1Outcome, { readonly status: "ready_to_land" }>,
  landing: Extract<TicketLandingOutcome, { readonly status: "base_drifted_requeue" }>,
): void {
  const { state, options, maxRequeuePerTicket } = ctx;
  syncRequeueCountsFromLedger(state, options);
  updateCurrentBaseShaIfValid(state, landing.driftedBaseSha);
  const stuckDuplicate = detectStuckDuplicateDrift(
    state.seenDriftRequeues,
    ticket.ticketId,
    phase1.headSha,
    landing.driftedBaseSha,
  );
  if (stuckDuplicate) {
    routeDriftFailureToHumanQueue(
      ctx,
      ticket,
      phase1,
      `Stuck base-drift requeue without advancing (${phase1.headSha.slice(0, 12)} -> ${landing.driftedBaseSha?.slice(0, 12)}): ${landing.reason}`,
    );
    return;
  }
  const prior = state.requeueCounts.get(ticket.ticketId) ?? 0;
  const alreadyPersistedInLedger = ledgerAlreadyRecordedBaseDrift(
    options,
    ticket.ticketId,
    landing.driftedBaseSha,
  );
  const used = alreadyPersistedInLedger ? prior : prior + 1;
  state.requeueCounts.set(ticket.ticketId, used);
  if (used <= maxRequeuePerTicket) {
    return;
  }
  routeDriftFailureToHumanQueue(
    ctx,
    ticket,
    phase1,
    `Exceeded max base-drift requeues (${maxRequeuePerTicket}): ${landing.reason}`,
  );
}

function handleRejectedLanding(
  ctx: ReconcileContext,
  ticket: SchedulerTicketNode,
  phase1: Extract<TicketPhase1Outcome, { readonly status: "ready_to_land" }>,
  landing: Extract<TicketLandingOutcome, { readonly status: "rejected" }>,
): void {
  const { state, options, roleRoutings } = ctx;
  state.verdictSummaries.push({
    ticketId: ticket.ticketId,
    prNumber: phase1.prNumber,
    status:
      landing.breaker !== undefined
        ? `circuit_breaker:${landing.breaker.scope}`
        : "human_queue",
    reviewSummary: phase1.reviewSummary,
    verificationSummary: landing.reason,
  });
  if (landing.breaker !== undefined) {
    applyBreakerTransition(
      state,
      ticket,
      landing.breaker,
      landing.recoveryEntryPoint ??
        `Inspect rejected PR #${phase1.prNumber} for ${ticket.ticketId}`,
      roleRoutings,
      phase1.prNumber,
    );
    return;
  }
  state.ticketMap.set(ticket.ticketId, {
    ...ticket,
    status: "human_queue",
    prNumber: phase1.prNumber,
    humanReason: landing.reason,
    recoveryEntryPoint:
      landing.recoveryEntryPoint ??
      `Inspect rejected PR #${phase1.prNumber} for ${ticket.ticketId}, then resume /linear-mode ${options.runId}`,
  });
}

function applyNonMergedLanding(
  ctx: ReconcileContext,
  ticket: SchedulerTicketNode,
  phase1: Extract<TicketPhase1Outcome, { readonly status: "ready_to_land" }>,
  landing: Exclude<TicketLandingOutcome, { readonly status: "merged" }>,
): void {
  if (landing.status === "base_drifted_requeue") {
    handleBaseDriftedRequeue(ctx, ticket, phase1, landing);
    return;
  }
  handleRejectedLanding(ctx, ticket, phase1, landing);
}

async function landPhase1Candidate(
  ctx: ReconcileContext,
  entry: Phase1ExecutionEntry,
  phase1: Extract<TicketPhase1Outcome, { readonly status: "ready_to_land" }>,
): Promise<boolean> {
  const {
    state,
    options,
    targetBranch,
    integrationBranchMode,
    roleRoutings,
    now,
  } = ctx;
  syncRequeueCountsFromLedger(state, options);
  if (
    phase1.targetBaseSha !== undefined &&
    isValidGitSha(phase1.targetBaseSha) &&
    phase1.targetBaseSha !== entry.baseSha &&
    state.currentBaseSha === entry.baseSha
  ) {
    state.currentBaseSha = phase1.targetBaseSha;
  }
  const landingOutcome = await options.landTicket({
    ticket: entry.ticket,
    worktree: entry.worktree,
    prNumber: phase1.prNumber,
    targetBranch: phase1.targetBranch,
    headBranch: phase1.headBranch,
    headSha: phase1.headSha,
    expectedBaseSha: state.currentBaseSha,
  });

  if (landingOutcome.status !== "merged") {
    applyNonMergedLanding(ctx, entry.ticket, phase1, landingOutcome);
    return true;
  }

  const landedBranch = landingOutcome.targetBranch ?? phase1.targetBranch;
  if (
    integrationBranchMode === "spec_integration_branch" &&
    landedBranch !== targetBranch
  ) {
    applyDirectDefaultMergeBlocked(
      state,
      entry.ticket,
      landingOutcome.prNumber,
      landedBranch,
      targetBranch,
      roleRoutings,
      now,
    );
    return false;
  }

  applyMergedLanding(
    state,
    entry.ticket,
    phase1,
    landingOutcome,
    targetBranch,
    integrationBranchMode,
  );
  return true;
}

async function reconcileReadyToLandEntry(
  ctx: ReconcileContext,
  entry: Phase1ExecutionEntry,
  phase1: Extract<TicketPhase1Outcome, { readonly status: "ready_to_land" }>,
): Promise<boolean> {
  const {
    state,
    options,
    targetBranch,
    integrationBranchMode,
    mergePolicy,
    roleRoutings,
    now,
  } = ctx;

  if (
    integrationBranchMode === "spec_integration_branch" &&
    phase1.targetBranch !== targetBranch
  ) {
    applyDirectDefaultMergeBlocked(
      state,
      entry.ticket,
      phase1.prNumber,
      phase1.targetBranch,
      targetBranch,
      roleRoutings,
      now,
    );
    return false;
  }

  if (state.breakerState.runHalted || state.externalSideEffectsHalted) {
    return false;
  }
  const fence = checkRunFence(options);
  if (!fence.active) {
    haltOnFence(state, fence.paused);
    return false;
  }

  if (!mergePolicy.allowAutoMerge) {
    recordAutoMergeLockedChild(
      state,
      entry.ticket,
      phase1,
      targetBranch,
      options.runId,
      mergePolicy.reason,
    );
    return true;
  }

  return landPhase1Candidate(ctx, entry, phase1);
}

export async function reconcileBatchOutcomes(
  ctx: ReconcileContext,
  entries: readonly Phase1ExecutionEntry[],
): Promise<void> {
  let landingHalted = false;
  for (const entry of entries) {
    appendAuditContributions(ctx.state, entry.outcome);
    if (entry.outcome.status !== "ready_to_land") {
      applyNonMergePhase1Outcome(
        ctx.state,
        entry.ticket,
        entry.outcome,
        ctx.roleRoutings,
      );
      continue;
    }
    if (landingHalted) {
      continue;
    }
    const shouldContinue = await reconcileReadyToLandEntry(
      ctx,
      entry,
      entry.outcome,
    );
    if (!shouldContinue) {
      landingHalted = true;
    }
  }
}
