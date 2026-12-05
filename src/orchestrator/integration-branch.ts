import { evaluateAutoMergeEligibility } from "../dispatch/native-fallback.ts";
import type { RoleName } from "../domain/types.ts";
import {
  type CiGateConfig,
  type CircuitBreakerSignal,
  type ExecuteMergeGateResult,
  executeMergeGate,
  type MergeGateRedLineInput,
  type MergeGateRemoteAdapter,
  type ReconcileRemoteMergeResult,
  reconcileRemoteMerge,
} from "../gate/merge-gate.ts";
import { isNonEmptyString } from "../ledger/ledger.ts";
import type { SpecAcceptanceCriterion } from "../planner/splitter.ts";
import type {
  ExternalWriteOperation,
  FrozenRunSnapshot,
  IntegrationBranchMode,
  StartupExecutionMode,
} from "../preflight/gate.ts";
import type { CheckpointStore, ModelTierLevel } from "../state/checkpoint.ts";
import { isRunPaused } from "./pause-resume.ts";
import {
  type CircuitBreakerEvent,
  type CircuitBreakerState,
  createInitialCircuitBreakerState,
  type CrossTicketAcceptanceReport,
  evaluateSpecCloseout,
  isUpstreamDependencySatisfied,
  type RequiredHumanItem,
  resolveCircuitBreakerTicketTransition,
  resolveRoleAvailability,
  type RoleCapabilityRouting,
  type SchedulerTicketNode,
  selectFrontierTickets,
  type SpecCloseoutResult,
} from "./scheduler.ts";

export type AutoMergeLockoutCode = "candidate_pr_only" | "merge_not_authorized";

export interface IntegrationBranchPlan {
  readonly landingStrategy: "spec_integration_branch";
  readonly specId: string;
  readonly defaultBranch: string;
  readonly defaultBaseSha: string;
  readonly integrationBranch: string;
  readonly allowDirectChildLandingToDefaultBranch: false;
  readonly executionMode?: StartupExecutionMode;
  readonly authorizedWrites?: readonly ExternalWriteOperation[];
  readonly allowAutoMerge?: boolean;
}

export interface CreateIntegrationBranchPlanInput {
  readonly snapshot: FrozenRunSnapshot;
  readonly landingStrategy?: IntegrationBranchMode;
  readonly integrationBranchName?: string;
}

export type CreateIntegrationBranchPlanRejectionCode =
  | "integration_branch_mode_not_authorized"
  | "invalid_integration_branch_name";

export type CreateIntegrationBranchPlanResult =
  | {
      readonly ok: true;
      readonly plan: IntegrationBranchPlan;
    }
  | {
      readonly ok: false;
      readonly code: CreateIntegrationBranchPlanRejectionCode;
      readonly reason: string;
    };

export type IntegrationChildOutcome =
  | {
      readonly status: "merged_to_integration";
      readonly prNumber: number;
      readonly targetBranch: string;
      readonly headSha: string;
      readonly landedSha: string;
    }
  | {
      readonly status: "closed_investigation";
      readonly verifiedArtifactIds: readonly string[];
      readonly verifierApproved: true;
    }
  | {
      readonly status: "routed_human";
      readonly reason: string;
      readonly prNumber?: number;
    }
  | {
      readonly status: "circuit_breaker";
      readonly breaker: CircuitBreakerEvent;
      readonly prNumber?: number;
    };

export interface IntegrationChildLandingReceipt {
  readonly ticketId: string;
  readonly prNumber: number;
  readonly targetBranch: string;
  readonly landedSha: string;
}

export interface FinalIntegrationPrPreparation {
  readonly prNumber: number;
  readonly round: number;
  readonly expectedDefaultBranchSha: string;
  readonly ci: CiGateConfig;
  readonly redLine: MergeGateRedLineInput;
  readonly circuitBreakers?: readonly CircuitBreakerSignal[];
}

export interface FinalMergeReconcileOptions {
  readonly maxPolls?: number;
  readonly pollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface ExecuteFinalIntegrationMergeInput {
  readonly runId: string;
  readonly store: CheckpointStore;
  readonly expectedEpoch: number;
  readonly plan: IntegrationBranchPlan;
  readonly snapshot?: FrozenRunSnapshot;
  readonly executionMode?: StartupExecutionMode;
  readonly authorizedWrites?: readonly ExternalWriteOperation[];
  readonly tickets: readonly SchedulerTicketNode[];
  readonly requiredHumanItems?: readonly RequiredHumanItem[];
  readonly acceptanceCriteria: readonly SpecAcceptanceCriterion[];
  readonly integrationHeadSha: string;
  readonly breakerState: CircuitBreakerState;
  readonly acceptanceReport?: CrossTicketAcceptanceReport;
  readonly landedChildren?: readonly IntegrationChildLandingReceipt[];
  readonly prepareFinalIntegrationPr: (input: {
    readonly specId: string;
    readonly integrationBranch: string;
    readonly integrationHeadSha: string;
    readonly defaultBranch: string;
    readonly defaultBaseSha: string;
  }) => FinalIntegrationPrPreparation | Promise<FinalIntegrationPrPreparation>;
  readonly remote: MergeGateRemoteAdapter;
  readonly reconcileOptions?: FinalMergeReconcileOptions;
}

export type FinalIntegrationMergeResult =
  | {
      readonly status: "merged_to_default";
      readonly mainBranchMerged: true;
      readonly plan: IntegrationBranchPlan;
      readonly finalPrNumber: number;
      readonly integrationHeadSha: string;
      readonly mainLandedSha: string;
      readonly landedChildren: readonly IntegrationChildLandingReceipt[];
      readonly closeout: SpecCloseoutResult;
      readonly mergeResult: ExecuteMergeGateResult;
      readonly reconciliation: ReconcileRemoteMergeResult;
      readonly tickets: readonly SchedulerTicketNode[];
      readonly breakerState: CircuitBreakerState;
    }
  | {
      readonly status: "paused";
      readonly mainBranchMerged: false;
      readonly plan: IntegrationBranchPlan;
      readonly integrationHeadSha: string;
      readonly landedChildren: readonly IntegrationChildLandingReceipt[];
      readonly tickets: readonly SchedulerTicketNode[];
      readonly breakerState: CircuitBreakerState;
    }
  | {
      readonly status: "blocked_premature_main_merge";
      readonly mainBranchMerged: false;
      readonly plan: IntegrationBranchPlan;
      readonly integrationHeadSha: string;
      readonly closeout: SpecCloseoutResult;
      readonly landedChildren: readonly IntegrationChildLandingReceipt[];
      readonly tickets: readonly SchedulerTicketNode[];
      readonly breakerState: CircuitBreakerState;
    }
  | {
      readonly status: "final_merge_blocked";
      readonly mainBranchMerged: false;
      readonly plan: IntegrationBranchPlan;
      readonly finalPrNumber: number;
      readonly integrationHeadSha: string;
      readonly closeout: SpecCloseoutResult;
      readonly mergeResult: ExecuteMergeGateResult;
      readonly reconciliation?: ReconcileRemoteMergeResult;
      readonly landedChildren: readonly IntegrationChildLandingReceipt[];
      readonly tickets: readonly SchedulerTicketNode[];
      readonly breakerState: CircuitBreakerState;
    }
  | {
      readonly status: AutoMergeLockoutCode;
      readonly stage: "final_merge";
      readonly mainBranchMerged: false;
      readonly routeToHumanQueue: true;
      readonly reason: string;
      readonly plan: IntegrationBranchPlan;
      readonly finalPrNumber?: number;
      readonly integrationHeadSha: string;
      readonly closeout: SpecCloseoutResult;
      readonly landedChildren: readonly IntegrationChildLandingReceipt[];
      readonly tickets: readonly SchedulerTicketNode[];
      readonly breakerState: CircuitBreakerState;
    };

export interface RunIntegrationBranchModeOptions {
  readonly runId: string;
  readonly store: CheckpointStore;
  readonly expectedEpoch: number;
  readonly snapshot: FrozenRunSnapshot;
  readonly landingStrategy?: IntegrationBranchMode;
  readonly integrationBranchName?: string;
  readonly acceptanceCriteria: readonly SpecAcceptanceCriterion[];
  readonly tickets: readonly SchedulerTicketNode[];
  readonly requiredHumanItems?: readonly RequiredHumanItem[];
  readonly roleRoutings?: readonly RoleCapabilityRouting[];
  readonly initialBreakerState?: CircuitBreakerState;
  readonly ensureIntegrationBranch: (input: {
    readonly integrationBranch: string;
    readonly defaultBranch: string;
    readonly baseSha: string;
  }) =>
    | { readonly branchName: string; readonly headSha: string }
    | Promise<{ readonly branchName: string; readonly headSha: string }>;
  readonly executeChildTicket: (input: {
    readonly ticket: SchedulerTicketNode;
    readonly targetBranch: string;
    readonly expectedIntegrationSha: string;
    readonly defaultBranch: string;
    readonly activeTiers: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
    readonly breakerState: CircuitBreakerState;
    readonly executionMode: StartupExecutionMode;
    readonly authorizedWrites: readonly ExternalWriteOperation[];
    readonly allowAutoMerge: boolean;
  }) => IntegrationChildOutcome | Promise<IntegrationChildOutcome>;
  readonly runIntegratedAcceptance: (input: {
    readonly specId: string;
    readonly integrationBranch: string;
    readonly integrationHeadSha: string;
    readonly acceptanceCriteria: readonly SpecAcceptanceCriterion[];
    readonly landedTickets: readonly SchedulerTicketNode[];
  }) => CrossTicketAcceptanceReport | Promise<CrossTicketAcceptanceReport>;
  readonly prepareFinalIntegrationPr: ExecuteFinalIntegrationMergeInput["prepareFinalIntegrationPr"];
  readonly remote: MergeGateRemoteAdapter;
  readonly reconcileOptions?: FinalMergeReconcileOptions;
}

export type RunIntegrationBranchModeResult =
  | FinalIntegrationMergeResult
  | {
      readonly status: "not_authorized";
      readonly code: CreateIntegrationBranchPlanRejectionCode;
      readonly reason: string;
      readonly mainBranchMerged: false;
    }
  | {
      readonly status: "direct_default_merge_forbidden";
      readonly mainBranchMerged: false;
      readonly plan: IntegrationBranchPlan;
      readonly offendingTicketId: string;
      readonly attemptedTargetBranch: string;
      readonly integrationHeadSha: string;
      readonly landedChildren: readonly IntegrationChildLandingReceipt[];
      readonly tickets: readonly SchedulerTicketNode[];
      readonly breakerState: CircuitBreakerState;
    }
  | {
      readonly status: "halted";
      readonly mainBranchMerged: false;
      readonly plan: IntegrationBranchPlan;
      readonly integrationHeadSha: string;
      readonly landedChildren: readonly IntegrationChildLandingReceipt[];
      readonly tickets: readonly SchedulerTicketNode[];
      readonly breakerState: CircuitBreakerState;
    }
  | {
      readonly status: "blocked_incomplete_children";
      readonly mainBranchMerged: false;
      readonly plan: IntegrationBranchPlan;
      readonly integrationHeadSha: string;
      readonly incompleteTicketIds: readonly string[];
      readonly incompleteHumanItemIds: readonly string[];
      readonly landedChildren: readonly IntegrationChildLandingReceipt[];
      readonly tickets: readonly SchedulerTicketNode[];
      readonly breakerState: CircuitBreakerState;
    }
  | {
      readonly status: "blocked_acceptance_failed";
      readonly mainBranchMerged: false;
      readonly plan: IntegrationBranchPlan;
      readonly integrationHeadSha: string;
      readonly closeout: SpecCloseoutResult;
      readonly landedChildren: readonly IntegrationChildLandingReceipt[];
      readonly tickets: readonly SchedulerTicketNode[];
      readonly breakerState: CircuitBreakerState;
    }
  | {
      readonly status: AutoMergeLockoutCode;
      readonly stage: "child_landing";
      readonly mainBranchMerged: false;
      readonly routeToHumanQueue: true;
      readonly reason: string;
      readonly plan: IntegrationBranchPlan;
      readonly candidatePrNumber: number;
      readonly offendingTicketId: string;
      readonly integrationHeadSha: string;
      readonly landedChildren: readonly IntegrationChildLandingReceipt[];
      readonly tickets: readonly SchedulerTicketNode[];
      readonly breakerState: CircuitBreakerState;
    };

type IntegrationAutoMergeLockout =
  | {
      readonly allowed: true;
      readonly canCreatePr: boolean;
    }
  | {
      readonly allowed: false;
      readonly code: AutoMergeLockoutCode;
      readonly reason: string;
      readonly canCreatePr: boolean;
    };

function getCapabilityMatrixLockoutReason(
  snapshot: FrozenRunSnapshot | undefined,
  executionMode: StartupExecutionMode | undefined,
): string | undefined {
  if (snapshot?.capabilityMatrix === undefined) {
    return undefined;
  }
  const eligibility = evaluateAutoMergeEligibility({
    matrix: snapshot.capabilityMatrix,
    requestedMode: executionMode ?? "full_auto",
  });
  return eligibility.autoMergeLockedOut ? eligibility.reason : undefined;
}

function evaluateAutoMergePolicy(
  executionMode: StartupExecutionMode | undefined,
  authorizedWrites: readonly ExternalWriteOperation[] | undefined,
  snapshot: FrozenRunSnapshot | undefined,
  planAllowAutoMerge: boolean | undefined,
): IntegrationAutoMergeLockout {
  const canCreatePr = authorizedWrites?.includes("create_pr") === true;
  if (executionMode === "candidate_pr_only") {
    return {
      allowed: false,
      code: "candidate_pr_only",
      reason:
        'Auto-merge is locked out because executionMode is "candidate_pr_only"; verified candidate PR routed to Human Queue',
      canCreatePr,
    };
  }
  const matrixLockout = getCapabilityMatrixLockoutReason(snapshot, executionMode);
  if (matrixLockout !== undefined) {
    return {
      allowed: false,
      code: "candidate_pr_only",
      reason: matrixLockout,
      canCreatePr,
    };
  }
  if (
    authorizedWrites?.includes("merge_pr") !== true ||
    planAllowAutoMerge === false
  ) {
    return {
      allowed: false,
      code: "merge_not_authorized",
      reason:
        'Auto-merge is locked out because "merge_pr" is not authorized; verified candidate PR routed to Human Queue',
      canCreatePr,
    };
  }
  return { allowed: true, canCreatePr };
}

function resolveFinalMergeLockout(
  input: ExecuteFinalIntegrationMergeInput,
): IntegrationAutoMergeLockout {
  const executionMode =
    input.executionMode ??
    input.snapshot?.executionMode ??
    input.plan.executionMode;
  const authorizedWrites =
    input.authorizedWrites ??
    input.snapshot?.authorizedWrites ??
    input.plan.authorizedWrites;
  const planAllowAutoMerge =
    input.authorizedWrites === undefined && input.snapshot === undefined
      ? input.plan.allowAutoMerge
      : undefined;
  return evaluateAutoMergePolicy(
    executionMode,
    authorizedWrites,
    input.snapshot,
    planAllowAutoMerge,
  );
}

function sanitizeBranchSegment(specId: string): string {
  const slug = specId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug !== "" ? slug : "spec";
}

export function createIntegrationBranchPlan(
  input: CreateIntegrationBranchPlanInput,
): CreateIntegrationBranchPlanResult {
  const {
    snapshot,
    landingStrategy = snapshot.integrationBranchMode,
    integrationBranchName,
  } = input;

  if (
    snapshot.integrationBranchMode !== "spec_integration_branch" ||
    landingStrategy !== "spec_integration_branch"
  ) {
    return {
      ok: false,
      code: "integration_branch_mode_not_authorized",
      reason:
        'ADR-0002 integration branch mode is permitted only when Startup Gate explicitly authorizes landingStrategy "spec_integration_branch"',
    };
  }

  const branchName =
    integrationBranchName !== undefined
      ? integrationBranchName.trim()
      : `integration/${sanitizeBranchSegment(snapshot.specId)}`;
  if (!isNonEmptyString(branchName) || branchName === snapshot.baseBranch) {
    return {
      ok: false,
      code: "invalid_integration_branch_name",
      reason: `Integration branch name "${branchName}" must be non-empty and distinct from default branch "${snapshot.baseBranch}"`,
    };
  }

  const mergePolicy = evaluateAutoMergePolicy(
    snapshot.executionMode,
    snapshot.authorizedWrites,
    snapshot,
    undefined,
  );

  return {
    ok: true,
    plan: {
      landingStrategy: "spec_integration_branch",
      specId: snapshot.specId,
      defaultBranch: snapshot.baseBranch,
      defaultBaseSha: snapshot.baseSha,
      integrationBranch: branchName,
      allowDirectChildLandingToDefaultBranch: false,
      executionMode: snapshot.executionMode,
      authorizedWrites: [...snapshot.authorizedWrites],
      allowAutoMerge: mergePolicy.allowed,
    },
  };
}

async function submitAndReconcileFinalMerge(
  input: ExecuteFinalIntegrationMergeInput,
  finalPr: FinalIntegrationPrPreparation,
  closeout: SpecCloseoutResult,
  landedChildren: readonly IntegrationChildLandingReceipt[],
): Promise<FinalIntegrationMergeResult> {
  const finalTicketId = `spec-integration:${input.plan.specId}`;
  const mergeResult = await executeMergeGate({
    store: input.store,
    expectedEpoch: input.expectedEpoch,
    prNumber: finalPr.prNumber,
    candidate: {
      runId: input.runId,
      ticketId: finalTicketId,
      round: finalPr.round,
      expectedHeadSha: input.integrationHeadSha,
      expectedBaseBranch: input.plan.defaultBranch,
      expectedBaseRefOid: finalPr.expectedDefaultBranchSha,
    },
    ci: finalPr.ci,
    redLine: finalPr.redLine,
    ...(finalPr.circuitBreakers !== undefined
      ? { circuitBreakers: finalPr.circuitBreakers }
      : {}),
    remote: input.remote,
  });

  const shared = {
    plan: input.plan,
    finalPrNumber: finalPr.prNumber,
    integrationHeadSha: input.integrationHeadSha,
    closeout,
    mergeResult,
    landedChildren,
    tickets: input.tickets,
    breakerState: input.breakerState,
  };

  if (
    mergeResult.status !== "merge_submitted" &&
    mergeResult.status !== "queued"
  ) {
    return { status: "final_merge_blocked", mainBranchMerged: false, ...shared };
  }

  const reconciliation = await reconcileRemoteMerge({
    runId: input.runId,
    ticketId: finalTicketId,
    prNumber: finalPr.prNumber,
    expectedBaseBranch: input.plan.defaultBranch,
    expectedHeadSha: input.integrationHeadSha,
    remote: input.remote,
    intentFence: { store: input.store, expectedEpoch: input.expectedEpoch },
    ...input.reconcileOptions,
  });

  if (reconciliation.status !== "merged") {
    return {
      status: "final_merge_blocked",
      mainBranchMerged: false,
      reconciliation,
      ...shared,
    };
  }

  return {
    status: "merged_to_default",
    mainBranchMerged: true,
    mainLandedSha: reconciliation.landedSha,
    reconciliation,
    ...shared,
  };
}

async function stopFinalMergeAtCandidatePr(
  input: ExecuteFinalIntegrationMergeInput,
  lockout: Extract<IntegrationAutoMergeLockout, { readonly allowed: false }>,
  closeout: SpecCloseoutResult,
  landedChildren: readonly IntegrationChildLandingReceipt[],
): Promise<FinalIntegrationMergeResult> {
  const finalPr = lockout.canCreatePr
    ? await input.prepareFinalIntegrationPr({
        specId: input.plan.specId,
        integrationBranch: input.plan.integrationBranch,
        integrationHeadSha: input.integrationHeadSha,
        defaultBranch: input.plan.defaultBranch,
        defaultBaseSha: input.plan.defaultBaseSha,
      })
    : undefined;
  return {
    status: lockout.code,
    stage: "final_merge",
    mainBranchMerged: false,
    routeToHumanQueue: true,
    reason: lockout.reason,
    plan: input.plan,
    ...(finalPr !== undefined ? { finalPrNumber: finalPr.prNumber } : {}),
    integrationHeadSha: input.integrationHeadSha,
    closeout,
    landedChildren,
    tickets: input.tickets,
    breakerState: input.breakerState,
  };
}

export async function executeFinalIntegrationMerge(
  input: ExecuteFinalIntegrationMergeInput,
): Promise<FinalIntegrationMergeResult> {
  const { requiredHumanItems = [], landedChildren = [] } = input;
  if (isRunPaused(input.store)) {
    return {
      status: "paused",
      mainBranchMerged: false,
      plan: input.plan,
      integrationHeadSha: input.integrationHeadSha,
      landedChildren,
      tickets: input.tickets,
      breakerState: input.breakerState,
    };
  }

  const closeout = evaluateSpecCloseout({
    tickets: input.tickets,
    requiredHumanItems,
    acceptanceCriteria: input.acceptanceCriteria,
    currentBaseSha: input.integrationHeadSha,
    breakerState: input.breakerState,
    ...(input.acceptanceReport !== undefined
      ? { acceptanceReport: input.acceptanceReport }
      : {}),
  });
  if (!closeout.canCloseSpec) {
    return {
      status: "blocked_premature_main_merge",
      mainBranchMerged: false,
      plan: input.plan,
      integrationHeadSha: input.integrationHeadSha,
      closeout,
      landedChildren,
      tickets: input.tickets,
      breakerState: input.breakerState,
    };
  }

  const lockout = resolveFinalMergeLockout(input);
  if (!lockout.allowed) {
    return stopFinalMergeAtCandidatePr(input, lockout, closeout, landedChildren);
  }

  const finalPr = await input.prepareFinalIntegrationPr({
    specId: input.plan.specId,
    integrationBranch: input.plan.integrationBranch,
    integrationHeadSha: input.integrationHeadSha,
    defaultBranch: input.plan.defaultBranch,
    defaultBaseSha: input.plan.defaultBaseSha,
  });

  return submitAndReconcileFinalMerge(input, finalPr, closeout, landedChildren);
}

interface IntegrationChildLoopState {
  readonly ticketMap: Map<string, SchedulerTicketNode>;
  readonly landedChildren: IntegrationChildLandingReceipt[];
  readonly capabilityFallbackRetried: Set<string>;
  breakerState: CircuitBreakerState;
  integrationHeadSha: string;
}

type ChildLoopStop =
  | { readonly stop: "done" }
  | { readonly stop: "paused" }
  | { readonly stop: "halted" }
  | {
      readonly stop: "direct_default_merge_forbidden";
      readonly offendingTicketId: string;
      readonly attemptedTargetBranch: string;
    }
  | {
      readonly stop: AutoMergeLockoutCode;
      readonly reason: string;
      readonly offendingTicketId: string;
      readonly candidatePrNumber: number;
    };

function applyNonMergeChildOutcome(
  state: IntegrationChildLoopState,
  ticket: SchedulerTicketNode,
  outcome: Exclude<
    IntegrationChildOutcome,
    { readonly status: "merged_to_integration" }
  >,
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
    return;
  }
  if (outcome.status === "routed_human") {
    state.ticketMap.set(ticket.ticketId, {
      ...ticket,
      status: "human_queue",
      humanReason: outcome.reason,
      ...(outcome.prNumber !== undefined ? { prNumber: outcome.prNumber } : {}),
    });
    return;
  }
  const transition = resolveCircuitBreakerTicketTransition({
    state: state.breakerState,
    ticket,
    breaker: outcome.breaker,
    roleRoutings,
    retriedTicketIds: state.capabilityFallbackRetried,
    ...(outcome.prNumber !== undefined ? { prNumber: outcome.prNumber } : {}),
  });
  state.breakerState = transition.nextBreakerState;
  if (transition.action === "retry_fallback") {
    state.capabilityFallbackRetried.add(ticket.ticketId);
    return;
  }
  if (transition.action === "halt_ticket") {
    state.ticketMap.set(ticket.ticketId, {
      ...ticket,
      ...transition.ticketPatch,
    });
  }
}

function applyIntegrationChildOutcome(
  state: IntegrationChildLoopState,
  ticket: SchedulerTicketNode,
  outcome: IntegrationChildOutcome,
  integrationBranch: string,
  roleRoutings: readonly RoleCapabilityRouting[],
  mergePolicy: IntegrationAutoMergeLockout,
): ChildLoopStop | undefined {
  if (outcome.status !== "merged_to_integration") {
    applyNonMergeChildOutcome(state, ticket, outcome, roleRoutings);
    return undefined;
  }
  if (outcome.targetBranch !== integrationBranch) {
    return {
      stop: "direct_default_merge_forbidden",
      offendingTicketId: ticket.ticketId,
      attemptedTargetBranch: outcome.targetBranch,
    };
  }
  if (!mergePolicy.allowed) {
    state.ticketMap.set(ticket.ticketId, {
      ...ticket,
      status: "human_queue",
      prNumber: outcome.prNumber,
      humanReason: mergePolicy.reason,
    });
    return {
      stop: mergePolicy.code,
      reason: mergePolicy.reason,
      offendingTicketId: ticket.ticketId,
      candidatePrNumber: outcome.prNumber,
    };
  }
  state.integrationHeadSha = outcome.landedSha;
  state.landedChildren.push({
    ticketId: ticket.ticketId,
    prNumber: outcome.prNumber,
    targetBranch: integrationBranch,
    landedSha: outcome.landedSha,
  });
  state.ticketMap.set(ticket.ticketId, {
    ...ticket,
    status: "completed",
    prNumber: outcome.prNumber,
    deliveryProof: {
      kind: "merged_pr",
      prNumber: outcome.prNumber,
      remoteState: "MERGED",
      landedSha: outcome.landedSha,
    },
  });
  return undefined;
}

async function runChildrenOntoIntegrationBranch(
  plan: IntegrationBranchPlan,
  state: IntegrationChildLoopState,
  options: RunIntegrationBranchModeOptions,
  roleRoutings: readonly RoleCapabilityRouting[],
  mergePolicy: IntegrationAutoMergeLockout,
): Promise<ChildLoopStop> {
  while (!state.breakerState.runHalted) {
    if (isRunPaused(options.store)) {
      return { stop: "paused" };
    }
    const frontier = selectFrontierTickets(
      [...state.ticketMap.values()],
      state.breakerState,
      { roleRoutings },
    );
    const [nextTicket] = frontier.runnable;
    if (nextTicket === undefined) {
      return { stop: "done" };
    }
    const availability = resolveRoleAvailability(
      roleRoutings,
      state.breakerState.disabledCapabilities,
    );
    const outcome = await options.executeChildTicket({
      ticket: nextTicket,
      targetBranch: plan.integrationBranch,
      expectedIntegrationSha: state.integrationHeadSha,
      defaultBranch: plan.defaultBranch,
      activeTiers: availability.activeTiers,
      breakerState: state.breakerState,
      executionMode: options.snapshot.executionMode,
      authorizedWrites: options.snapshot.authorizedWrites,
      allowAutoMerge: mergePolicy.allowed,
    });
    const abortStop = applyIntegrationChildOutcome(
      state,
      nextTicket,
      outcome,
      plan.integrationBranch,
      roleRoutings,
      mergePolicy,
    );
    if (abortStop !== undefined) {
      return abortStop;
    }
  }
  return { stop: "halted" };
}

interface IntegrationSharedContext {
  readonly plan: IntegrationBranchPlan;
  readonly integrationHeadSha: string;
  readonly landedChildren: readonly IntegrationChildLandingReceipt[];
  readonly tickets: readonly SchedulerTicketNode[];
  readonly breakerState: CircuitBreakerState;
}

function mapLoopStopResult(
  loopResult: Exclude<ChildLoopStop, { readonly stop: "done" }>,
  shared: IntegrationSharedContext,
): RunIntegrationBranchModeResult {
  if (loopResult.stop === "paused") {
    return { status: "paused", mainBranchMerged: false, ...shared };
  }
  if (loopResult.stop === "halted") {
    return { status: "halted", mainBranchMerged: false, ...shared };
  }
  if (loopResult.stop === "direct_default_merge_forbidden") {
    return {
      status: "direct_default_merge_forbidden",
      mainBranchMerged: false,
      offendingTicketId: loopResult.offendingTicketId,
      attemptedTargetBranch: loopResult.attemptedTargetBranch,
      ...shared,
    };
  }
  return {
    status: loopResult.stop,
    stage: "child_landing",
    mainBranchMerged: false,
    routeToHumanQueue: true,
    reason: loopResult.reason,
    candidatePrNumber: loopResult.candidatePrNumber,
    offendingTicketId: loopResult.offendingTicketId,
    ...shared,
  };
}

async function runAcceptanceBeforeFinalMerge(
  options: RunIntegrationBranchModeOptions,
  requiredHumanItems: readonly RequiredHumanItem[],
  shared: IntegrationSharedContext,
): Promise<
  | { readonly ready: true; readonly acceptanceReport: CrossTicketAcceptanceReport }
  | { readonly ready: false; readonly blocked: RunIntegrationBranchModeResult }
> {
  const preCheck = evaluateSpecCloseout({
    tickets: shared.tickets,
    requiredHumanItems,
    acceptanceCriteria: options.acceptanceCriteria,
    currentBaseSha: shared.integrationHeadSha,
    breakerState: shared.breakerState,
  });
  if (
    preCheck.incompleteTicketIds.length > 0 ||
    preCheck.incompleteHumanItemIds.length > 0
  ) {
    return {
      ready: false,
      blocked: {
        status: "blocked_incomplete_children",
        mainBranchMerged: false,
        incompleteTicketIds: preCheck.incompleteTicketIds,
        incompleteHumanItemIds: preCheck.incompleteHumanItemIds,
        ...shared,
      },
    };
  }

  const acceptanceReport = await options.runIntegratedAcceptance({
    specId: shared.plan.specId,
    integrationBranch: shared.plan.integrationBranch,
    integrationHeadSha: shared.integrationHeadSha,
    acceptanceCriteria: options.acceptanceCriteria,
    landedTickets: shared.tickets.filter((ticket) =>
      isUpstreamDependencySatisfied(ticket),
    ),
  });
  const acceptanceCheck = evaluateSpecCloseout({
    tickets: shared.tickets,
    requiredHumanItems,
    acceptanceCriteria: options.acceptanceCriteria,
    currentBaseSha: shared.integrationHeadSha,
    breakerState: shared.breakerState,
    acceptanceReport,
  });
  if (!acceptanceCheck.canCloseSpec) {
    return {
      ready: false,
      blocked: {
        status: "blocked_acceptance_failed",
        mainBranchMerged: false,
        closeout: acceptanceCheck,
        ...shared,
      },
    };
  }
  return { ready: true, acceptanceReport };
}

export async function runIntegrationBranchMode(
  options: RunIntegrationBranchModeOptions,
): Promise<RunIntegrationBranchModeResult> {
  const planResult = createIntegrationBranchPlan({
    snapshot: options.snapshot,
    ...(options.landingStrategy !== undefined
      ? { landingStrategy: options.landingStrategy }
      : {}),
    ...(options.integrationBranchName !== undefined
      ? { integrationBranchName: options.integrationBranchName }
      : {}),
  });
  if (!planResult.ok) {
    return {
      status: "not_authorized",
      code: planResult.code,
      reason: planResult.reason,
      mainBranchMerged: false,
    };
  }

  const { plan } = planResult;
  const {
    requiredHumanItems = [],
    roleRoutings = [],
    initialBreakerState = createInitialCircuitBreakerState(),
  } = options;

  const branchInfo = await options.ensureIntegrationBranch({
    integrationBranch: plan.integrationBranch,
    defaultBranch: plan.defaultBranch,
    baseSha: plan.defaultBaseSha,
  });

  const state: IntegrationChildLoopState = {
    ticketMap: new Map(
      options.tickets.map((ticket) => [ticket.ticketId, { ...ticket }]),
    ),
    landedChildren: [],
    capabilityFallbackRetried: new Set(),
    breakerState: initialBreakerState,
    integrationHeadSha: branchInfo.headSha,
  };

  const mergePolicy = evaluateAutoMergePolicy(
    options.snapshot.executionMode,
    options.snapshot.authorizedWrites,
    options.snapshot,
    undefined,
  );

  const loopResult = await runChildrenOntoIntegrationBranch(
    plan,
    state,
    options,
    roleRoutings,
    mergePolicy,
  );
  const shared: IntegrationSharedContext = {
    plan,
    integrationHeadSha: state.integrationHeadSha,
    landedChildren: state.landedChildren,
    tickets: [...state.ticketMap.values()],
    breakerState: state.breakerState,
  };
  if (loopResult.stop !== "done") {
    return mapLoopStopResult(loopResult, shared);
  }

  const readiness = await runAcceptanceBeforeFinalMerge(
    options,
    requiredHumanItems,
    shared,
  );
  if (!readiness.ready) {
    return readiness.blocked;
  }

  return executeFinalIntegrationMerge({
    runId: options.runId,
    store: options.store,
    expectedEpoch: options.expectedEpoch,
    snapshot: options.snapshot,
    ...shared,
    requiredHumanItems,
    acceptanceCriteria: options.acceptanceCriteria,
    acceptanceReport: readiness.acceptanceReport,
    prepareFinalIntegrationPr: options.prepareFinalIntegrationPr,
    remote: options.remote,
    ...(options.reconcileOptions !== undefined
      ? { reconcileOptions: options.reconcileOptions }
      : {}),
  });
}
