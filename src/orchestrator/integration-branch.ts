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
  FrozenRunSnapshot,
  IntegrationBranchMode,
} from "../preflight/gate.ts";
import type { CheckpointStore, ModelTierLevel } from "../state/checkpoint.ts";
import { isRunPaused } from "./pause-resume.ts";
import {
  canRetryTicketAfterCapabilityBreaker,
  type CircuitBreakerEvent,
  type CircuitBreakerState,
  createInitialCircuitBreakerState,
  type CrossTicketAcceptanceReport,
  evaluateCircuitBreaker,
  evaluateSpecCloseout,
  isUpstreamDependencySatisfied,
  type RequiredHumanItem,
  resolveRoleAvailability,
  type RoleCapabilityRouting,
  type SchedulerTicketNode,
  selectFrontierTickets,
  type SpecCloseoutResult,
} from "./scheduler.ts";

export interface IntegrationBranchPlan {
  readonly landingStrategy: "spec_integration_branch";
  readonly specId: string;
  readonly defaultBranch: string;
  readonly defaultBaseSha: string;
  readonly integrationBranch: string;
  readonly allowDirectChildLandingToDefaultBranch: false;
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
    };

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

  return {
    ok: true,
    plan: {
      landingStrategy: "spec_integration_branch",
      specId: snapshot.specId,
      defaultBranch: snapshot.baseBranch,
      defaultBaseSha: snapshot.baseSha,
      integrationBranch: branchName,
      allowDirectChildLandingToDefaultBranch: false,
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
  const evaluated = evaluateCircuitBreaker(
    state.breakerState,
    outcome.breaker,
    roleRoutings,
  );
  state.breakerState = evaluated.nextState;
  if (evaluated.scope === "run") {
    return;
  }
  if (
    evaluated.scope === "cli_capability" &&
    canRetryTicketAfterCapabilityBreaker(
      ticket,
      evaluated,
      state.capabilityFallbackRetried,
    )
  ) {
    state.capabilityFallbackRetried.add(ticket.ticketId);
    return;
  }
  state.ticketMap.set(ticket.ticketId, {
    ...ticket,
    status: "circuit_breaker",
    humanReason: outcome.breaker.reason,
    ...(outcome.prNumber !== undefined ? { prNumber: outcome.prNumber } : {}),
  });
}

function applyIntegrationChildOutcome(
  state: IntegrationChildLoopState,
  ticket: SchedulerTicketNode,
  outcome: IntegrationChildOutcome,
  integrationBranch: string,
  roleRoutings: readonly RoleCapabilityRouting[],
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
    if (frontier.runnable.length === 0) {
      return { stop: "done" };
    }
    const nextTicket = frontier.runnable[0]!;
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
    });
    const abortStop = applyIntegrationChildOutcome(
      state,
      nextTicket,
      outcome,
      plan.integrationBranch,
      roleRoutings,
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
  return {
    status: "direct_default_merge_forbidden",
    mainBranchMerged: false,
    offendingTicketId: loopResult.offendingTicketId,
    attemptedTargetBranch: loopResult.attemptedTargetBranch,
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

  const loopResult = await runChildrenOntoIntegrationBranch(
    plan,
    state,
    options,
    roleRoutings,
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
