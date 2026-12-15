import {
  type AuditDigest,
  buildAuditDigest,
  type CircuitBreakerSummary,
  deliverAuditDigestAndNotify,
  formatAuditDigestMarkdown,
  type HumanQueueCategory,
  type HumanQueueItem,
  saveAuditDigestWithLease,
  type SpecLifecycleStatus,
} from "../../audit/digest.ts";
import type { RoleName } from "../../domain/types.ts";
import {
  HUMAN_QUEUE_LABEL,
  WONTFIX_LABEL,
} from "../../planner/splitter.ts";
import { summarizeRunTimingObservability } from "../../state/budget.ts";
import type { RunControlPlane } from "../../state/checkpoint.ts";
import {
  computeBlockedDownstreamTickets,
  type FrontierSelectionResult,
  hasTicketStatusOrLabel,
  isSpecNode,
  isUpstreamDependencySatisfied,
} from "./frontier.ts";
import type { OrchestratorMutableState } from "./reconcile.ts";
import type {
  CircuitBreakerState,
  CrossTicketAcceptanceReport,
  RequiredHumanItem,
  RunSpecOrchestratorOptions,
  SchedulerTicketNode,
  SpecCloseoutResult,
} from "../scheduler.ts";

export function resolveEffectiveSpecStatus(params: {
  readonly mainBranchMerged: boolean;
  readonly runHalted: boolean;
}): SpecLifecycleStatus {
  if (params.runHalted) {
    return "open_halted";
  }
  return params.mainBranchMerged ? "closed_accepted" : "open_awaiting_human";
}

function classifyHumanQueueCategory(
  ticket: SchedulerTicketNode,
  blockedCapMap: ReadonlyMap<string, readonly RoleName[]>,
  capabilityBlockedTicketIds: ReadonlySet<string>,
  haltedSet: ReadonlySet<string>,
): HumanQueueCategory {
  if (
    blockedCapMap.has(ticket.ticketId) ||
    capabilityBlockedTicketIds.has(ticket.ticketId)
  ) {
    return "cli_capability_blocked";
  }
  if (ticket.status === "circuit_breaker" || haltedSet.has(ticket.ticketId)) {
    return "circuit_breaker";
  }
  return "inherent_human";
}

function buildRunHaltedHumanItem(
  state: OrchestratorMutableState,
  tickets: readonly SchedulerTicketNode[],
  runId: string,
): HumanQueueItem {
  const { runHaltReason = "Run-level Circuit Breaker active" } =
    state.breakerState;
  const {
    runHaltRecoveryEntryPoint = `Resolve global failure and re-run Preflight for ${runId}`,
  } = state;
  const incompleteIds = tickets
    .filter((t) => !isSpecNode(t) && !isUpstreamDependencySatisfied(t))
    .map((t) => t.ticketId);
  return {
    itemId: `run:${runId}`,
    title: "Run halted by global Circuit Breaker",
    category: "run_halted",
    reason: runHaltReason,
    blockingImpact: incompleteIds.length,
    blockedTicketIds: incompleteIds,
    recoveryEntryPoint: runHaltRecoveryEntryPoint,
  };
}

function resolveDefaultTicketHumanCopy(
  ticket: SchedulerTicketNode,
  runId: string,
  blockedDownstream: readonly string[],
  blockedCapMap: ReadonlyMap<string, readonly RoleName[]>,
): { readonly reason: string; readonly recoveryEntryPoint: string } {
  const defaultRecovery = `Resolve ticket ${ticket.ticketId}, land verified delivery, then resume /linear-mode ${runId}`;
  const missingRoles = blockedCapMap.get(ticket.ticketId);
  if (missingRoles !== undefined) {
    return {
      reason: `Blocked by disabled CLI capability for role(s): ${missingRoles.join(", ")}`,
      recoveryEntryPoint: defaultRecovery,
    };
  }
  if (hasTicketStatusOrLabel(ticket, "wontfix", WONTFIX_LABEL)) {
    const reason =
      blockedDownstream.length > 0
        ? `Closed/labeled wontfix; blocks downstream ticket(s): ${blockedDownstream.join(", ")}`
        : "Closed/labeled wontfix; requires authorized waiver or Spec update";
    return {
      reason,
      recoveryEntryPoint: `Grant authorized waiver for ${ticket.ticketId} or update Spec dependencies, then resume /linear-mode ${runId}`,
    };
  }
  if (ticket.status === "closed_unverified") {
    return {
      reason:
        "Closed without verified delivery proof (missing MERGED landedSha or verified artifact)",
      recoveryEntryPoint: defaultRecovery,
    };
  }
  return {
    reason: "Requires human intervention",
    recoveryEntryPoint: defaultRecovery,
  };
}

function buildTicketHumanQueueItem(
  ticket: SchedulerTicketNode,
  tickets: readonly SchedulerTicketNode[],
  state: OrchestratorMutableState,
  runId: string,
  blockedCapMap: ReadonlyMap<string, readonly RoleName[]>,
  haltedSet: ReadonlySet<string>,
): HumanQueueItem {
  const blockedDownstream = computeBlockedDownstreamTickets(
    ticket.ticketId,
    tickets,
  );
  const defaults = resolveDefaultTicketHumanCopy(
    ticket,
    runId,
    blockedDownstream,
    blockedCapMap,
  );
  const {
    humanReason = defaults.reason,
    recoveryEntryPoint = defaults.recoveryEntryPoint,
  } = ticket;
  return {
    itemId: ticket.ticketId,
    title: ticket.title,
    category: classifyHumanQueueCategory(
      ticket,
      blockedCapMap,
      state.capabilityBlockedTicketIds,
      haltedSet,
    ),
    reason: humanReason,
    blockingImpact: blockedDownstream.length,
    blockedTicketIds: blockedDownstream,
    recoveryEntryPoint,
  };
}

function ticketNeedsHumanQueue(
  ticket: SchedulerTicketNode,
  haltedSet: ReadonlySet<string>,
  blockedCapMap: ReadonlyMap<string, readonly RoleName[]>,
): boolean {
  if (isSpecNode(ticket) || isUpstreamDependencySatisfied(ticket)) {
    return false;
  }
  return (
    ticket.status === "circuit_breaker" ||
    haltedSet.has(ticket.ticketId) ||
    blockedCapMap.has(ticket.ticketId) ||
    hasTicketStatusOrLabel(ticket, "human_queue", HUMAN_QUEUE_LABEL) ||
    hasTicketStatusOrLabel(ticket, "wontfix", WONTFIX_LABEL) ||
    ticket.status === "closed_unverified"
  );
}

function appendMissingUpstreamHumanItems(
  items: HumanQueueItem[],
  seenIds: Set<string>,
  tickets: readonly SchedulerTicketNode[],
  finalFrontier: FrontierSelectionResult,
  runId: string,
): void {
  const ticketById = new Map(tickets.map((t) => [t.ticketId, t]));
  for (const entry of finalFrontier.blockedByUpstream) {
    const missingBlockers = entry.blockingTicketIds.filter(
      (id) => !ticketById.has(id),
    );
    const ticket = ticketById.get(entry.ticketId);
    if (
      missingBlockers.length === 0 ||
      ticket === undefined ||
      seenIds.has(ticket.ticketId)
    ) {
      continue;
    }
    const blockedDownstream = computeBlockedDownstreamTickets(
      ticket.ticketId,
      tickets,
    );
    items.push({
      itemId: ticket.ticketId,
      title: ticket.title,
      category: "inherent_human",
      reason: `Blocked by missing upstream ticket(s): ${missingBlockers.join(", ")}`,
      blockingImpact: blockedDownstream.length,
      blockedTicketIds: blockedDownstream,
      recoveryEntryPoint: `Resolve or remove missing blocker(s) [${missingBlockers.join(", ")}] for ${ticket.ticketId}, then resume /linear-mode ${runId}`,
    });
    seenIds.add(ticket.ticketId);
  }
}

function appendRequiredHumanItems(
  items: HumanQueueItem[],
  seenIds: Set<string>,
  requiredHumanItems: readonly RequiredHumanItem[],
): void {
  for (const hq of requiredHumanItems) {
    if (!hq.completed && !seenIds.has(hq.itemKey)) {
      const { blockedTicketIds = [] } = hq;
      items.push({
        itemId: hq.itemKey,
        title: hq.title,
        category: "inherent_human",
        reason: hq.reason,
        blockingImpact: blockedTicketIds.length,
        blockedTicketIds,
        recoveryEntryPoint: hq.recoveryEntryPoint,
      });
      seenIds.add(hq.itemKey);
    }
  }
}

function appendPausedOrHaltedHumanItem(
  items: HumanQueueItem[],
  state: OrchestratorMutableState,
  tickets: readonly SchedulerTicketNode[],
  runId: string,
): void {
  if (
    state.breakerState.runHalted ||
    state.directDefaultMergeBlocked !== undefined ||
    (!state.pausedDuringRun && !state.externalSideEffectsHalted)
  ) {
    return;
  }
  const incompleteIds = tickets
    .filter((t) => !isSpecNode(t) && !isUpstreamDependencySatisfied(t))
    .map((t) => t.ticketId);
  const title = state.pausedDuringRun
    ? "Run paused awaiting human resume"
    : "Run halted before Spec completion";
  const reason = state.pausedDuringRun
    ? `Run paused at ${state.currentBaseSha}; ${incompleteIds.length} remaining ticket(s) awaiting resume`
    : `External side effects halted at ${state.currentBaseSha}; ${incompleteIds.length} remaining ticket(s) require inspection`;
  items.push({
    itemId: `pause:${runId}`,
    title,
    category: "acceptance_pending",
    reason,
    blockingImpact: incompleteIds.length,
    blockedTicketIds: incompleteIds,
    recoveryEntryPoint: `Inspect checkpoint and resume /linear-mode ${runId}`,
  });
}

function appendAcceptancePendingHumanItem(
  items: HumanQueueItem[],
  state: OrchestratorMutableState,
  closeout: SpecCloseoutResult,
  options: RunSpecOrchestratorOptions,
): void {
  if (
    state.breakerState.runHalted ||
    state.pausedDuringRun ||
    state.externalSideEffectsHalted ||
    closeout.canCloseSpec ||
    closeout.reason === "incomplete_deliverables"
  ) {
    return;
  }
  const missingSuffix =
    closeout.missingCriteriaIds.length > 0
      ? ` (missing criteria: ${closeout.missingCriteriaIds.join(", ")})`
      : "";
  items.push({
    itemId: `spec-acceptance:${options.snapshot.specId}`,
    title: `Spec cross-ticket acceptance pending (${options.snapshot.specId})`,
    category: "acceptance_pending",
    reason: `Spec closeout blocked (${closeout.reason}) on ${closeout.integratedBaseSha}${missingSuffix}`,
    blockingImpact: 0,
    blockedTicketIds: [],
    recoveryEntryPoint: `Re-verify cross-ticket Spec acceptance on ${closeout.integratedBaseSha} and resume /linear-mode ${options.runId}`,
  });
}

function buildHumanQueueItems(
  state: OrchestratorMutableState,
  tickets: readonly SchedulerTicketNode[],
  options: RunSpecOrchestratorOptions,
  finalFrontier: FrontierSelectionResult,
  closeout: SpecCloseoutResult,
): readonly HumanQueueItem[] {
  const { requiredHumanItems = [] } = options;
  const items: HumanQueueItem[] = [];
  const seenIds = new Set<string>();

  if (state.breakerState.runHalted) {
    const haltedItem = buildRunHaltedHumanItem(state, tickets, options.runId);
    items.push(haltedItem);
    seenIds.add(haltedItem.itemId);
  }

  const haltedSet = new Set(state.breakerState.haltedTicketIds);
  const blockedCapMap = new Map(
    finalFrontier.blockedByCapability.map((entry) => [
      entry.ticketId,
      entry.blockedRoles,
    ]),
  );

  for (const ticket of tickets) {
    if (
      ticketNeedsHumanQueue(ticket, haltedSet, blockedCapMap) &&
      !seenIds.has(ticket.ticketId)
    ) {
      items.push(
        buildTicketHumanQueueItem(
          ticket,
          tickets,
          state,
          options.runId,
          blockedCapMap,
          haltedSet,
        ),
      );
      seenIds.add(ticket.ticketId);
    }
  }

  appendMissingUpstreamHumanItems(
    items,
    seenIds,
    tickets,
    finalFrontier,
    options.runId,
  );
  appendRequiredHumanItems(items, seenIds, requiredHumanItems);
  appendPausedOrHaltedHumanItem(items, state, tickets, options.runId);
  appendAcceptancePendingHumanItem(items, state, closeout, options);

  if (
    state.finalIntegrationHumanItem !== undefined &&
    !seenIds.has(state.finalIntegrationHumanItem.itemId)
  ) {
    items.push(state.finalIntegrationHumanItem);
  }
  return items;
}

function toCircuitBreakerSummaries(
  breakerState: CircuitBreakerState,
): readonly CircuitBreakerSummary[] {
  return breakerState.events.map((event) => ({
    scope: event.scope,
    code: event.code,
    reason: event.reason,
    ...(event.ticketId !== undefined ? { ticketId: event.ticketId } : {}),
    ...(event.cli !== undefined ? { cli: event.cli } : {}),
  }));
}

function persistRunAuditDigest(
  controlPlane: RunControlPlane | undefined,
  expectedEpoch: number | undefined,
  auditDigest: AuditDigest,
): string | undefined {
  if (controlPlane === undefined || expectedEpoch === undefined) {
    return undefined;
  }
  return saveAuditDigestWithLease(
    controlPlane,
    expectedEpoch,
    "scheduler",
    auditDigest,
  );
}

function resolveRunTimingSummary(controlPlane: RunControlPlane | undefined) {
  if (controlPlane === undefined) {
    return undefined;
  }
  const checkpoint = controlPlane.inspect.checkpointIfExists();
  if (checkpoint?.budget === undefined) {
    return undefined;
  }
  return summarizeRunTimingObservability(
    checkpoint.budget,
    controlPlane.inspect.nowMs(),
  );
}

function buildOptionalDigestSections(
  acceptanceReport: CrossTicketAcceptanceReport | undefined,
  options: RunSpecOrchestratorOptions,
) {
  const timingSummary = resolveRunTimingSummary(options.controlPlane);
  return {
    ...(acceptanceReport !== undefined
      ? {
          specAcceptance: {
            integratedBaseSha: acceptanceReport.integratedBaseSha,
            passed: acceptanceReport.passed,
            verifiedCriteriaCount: acceptanceReport.criteriaEvidence.filter(
              (entry) => entry.passed,
            ).length,
            verifiedAt: acceptanceReport.verifiedAt,
          },
        }
      : {}),
    ...(options.degradation !== undefined
      ? { degradation: options.degradation }
      : {}),
    ...(timingSummary !== undefined ? { timingSummary } : {}),
  };
}

async function deliverOrFormatRunDigest(
  auditDigest: AuditDigest,
  auditDigestPath: string | undefined,
  notifier: RunSpecOrchestratorOptions["notifier"],
): Promise<{
  readonly auditDigest: AuditDigest;
  readonly auditDigestMarkdown: string;
  readonly auditDigestPath?: string;
  readonly notificationSent: boolean;
}> {
  const pathField = auditDigestPath !== undefined ? { auditDigestPath } : {};
  if (notifier !== undefined) {
    const delivered = await deliverAuditDigestAndNotify({
      digest: auditDigest,
      notifier,
    });
    return {
      auditDigest,
      auditDigestMarkdown: delivered.markdown,
      ...pathField,
      notificationSent: delivered.notified,
    };
  }
  return {
    auditDigest,
    auditDigestMarkdown: formatAuditDigestMarkdown(auditDigest),
    ...pathField,
    notificationSent: false,
  };
}

export async function buildAndDeliverRunDigest(params: {
  readonly state: OrchestratorMutableState;
  readonly tickets: readonly SchedulerTicketNode[];
  readonly options: RunSpecOrchestratorOptions;
  readonly specStatus: SpecLifecycleStatus;
  readonly finalFrontier: FrontierSelectionResult;
  readonly closeout: SpecCloseoutResult;
  readonly acceptanceReport: CrossTicketAcceptanceReport | undefined;
  readonly now: () => string;
}): Promise<{
  readonly auditDigest: AuditDigest;
  readonly auditDigestMarkdown: string;
  readonly auditDigestPath?: string;
  readonly notificationSent: boolean;
}> {
  const {
    state,
    tickets,
    options,
    specStatus,
    finalFrontier,
    closeout,
    acceptanceReport,
    now,
  } = params;
  const auditDigest = buildAuditDigest({
    runId: options.runId,
    specId: options.snapshot.specId,
    specTitle: options.specTitle,
    generatedAt: now(),
    integratedBaseSha: state.currentBaseSha,
    specStatus,
    automatableFrontierExhausted:
      !state.breakerState.runHalted &&
      !state.pausedDuringRun &&
      !state.externalSideEffectsHalted,
    mergedPrs: state.mergedPrs,
    closedInvestigations: state.closedInvestigations,
    verdictSummaries: state.verdictSummaries,
    tradeoffs: state.tradeoffs,
    residualRisks: state.residualRisks,
    evidenceIssues: state.evidenceIssues,
    circuitBreakers: toCircuitBreakerSummaries(state.breakerState),
    humanQueue: buildHumanQueueItems(
      state,
      tickets,
      options,
      finalFrontier,
      closeout,
    ),
    ...buildOptionalDigestSections(acceptanceReport, options),
  });
  const auditDigestPath = persistRunAuditDigest(
    options.controlPlane,
    options.expectedEpoch,
    auditDigest,
  );
  return deliverOrFormatRunDigest(auditDigest, auditDigestPath, options.notifier);
}
