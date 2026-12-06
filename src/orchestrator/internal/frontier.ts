import type { SpecLifecycleStatus } from "../../audit/digest.ts";
import { isNonEmptyString, isValidGitSha } from "../../domain/guards.ts";
import type { RoleName } from "../../domain/types.ts";
import {
  classifyTicketType,
  hasNormalizedLabel,
  HUMAN_QUEUE_LABEL,
  type SpecAcceptanceCriterion,
  WONTFIX_LABEL,
} from "../../planner/splitter.ts";
import type { ModelTierLevel } from "../../state/checkpoint.ts";
import type {
  CircuitBreakerEvent,
  CircuitBreakerState,
  ConflictDeferral,
  CrossTicketAcceptanceReport,
  DisabledCapabilityRecord,
  RequiredHumanItem,
  RoleCapabilityRouting,
  SchedulerTicketNode,
  SchedulerTicketStatus,
  SpecCloseoutReason,
  SpecCloseoutResult,
  TicketDeliveryProof,
} from "../scheduler.ts";

export interface RoleAvailabilitySummary {
  readonly activeTiers: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
  readonly fallbackRoles: readonly RoleName[];
  readonly blockedRoles: readonly RoleName[];
}

export interface FrontierSelectionResult<
  T extends SchedulerTicketNode = SchedulerTicketNode,
> {
  readonly runHalted: boolean;
  readonly runnable: readonly T[];
  readonly skippedHuman: readonly T[];
  readonly haltedTickets: readonly T[];
  readonly blockedByUpstream: readonly {
    readonly ticketId: string;
    readonly blockingTicketIds: readonly string[];
  }[];
  readonly blockedByCapability: readonly {
    readonly ticketId: string;
    readonly blockedRoles: readonly RoleName[];
  }[];
}

export interface ConflictFreeBatchResult<
  T extends SchedulerTicketNode = SchedulerTicketNode,
> {
  readonly selected: readonly T[];
  readonly deferredByConflict: readonly ConflictDeferral[];
}

export type CircuitBreakerEvaluation =
  | {
      readonly scope: "ticket";
      readonly nextState: CircuitBreakerState;
    }
  | {
      readonly scope: "cli_capability";
      readonly fallbackRoles: readonly RoleName[];
      readonly blockedRoles: readonly RoleName[];
      readonly nextState: CircuitBreakerState;
    }
  | {
      readonly scope: "run";
      readonly nextState: CircuitBreakerState;
    };

export interface CircuitBreakerTicketPatch {
  readonly status: "circuit_breaker";
  readonly humanReason: string;
  readonly recoveryEntryPoint?: string;
  readonly prNumber?: number;
}

export type CircuitBreakerTicketTransition =
  | {
      readonly action: "halt_run";
      readonly nextBreakerState: CircuitBreakerState;
    }
  | {
      readonly action: "retry_fallback";
      readonly nextBreakerState: CircuitBreakerState;
    }
  | {
      readonly action: "halt_ticket";
      readonly scope: "ticket" | "cli_capability";
      readonly nextBreakerState: CircuitBreakerState;
      readonly ticketPatch: CircuitBreakerTicketPatch;
    };

const DEFAULT_TICKET_EXECUTION_ROLES: readonly RoleName[] = [
  "Researcher",
  "Implementer",
  "Reviewer",
  "Verifier",
];

function isValidDeliveryProof(proof: TicketDeliveryProof): boolean {
  if (proof.kind === "merged_pr") {
    return (
      proof.remoteState === "MERGED" &&
      Number.isSafeInteger(proof.prNumber) &&
      proof.prNumber >= 1 &&
      isValidGitSha(proof.landedSha)
    );
  }
  if (proof.kind === "verified_investigation") {
    return (
      proof.verifierApproved &&
      proof.verifiedArtifactIds.length > 0 &&
      proof.verifiedArtifactIds.every((id) => isNonEmptyString(id))
    );
  }
  return (
    isNonEmptyString(proof.waiverId) &&
    isNonEmptyString(proof.waivedBy) &&
    isNonEmptyString(proof.reason)
  );
}

export function isUpstreamDependencySatisfied(
  ticket: SchedulerTicketNode,
): boolean {
  if (
    ticket.status !== "completed" ||
    hasNormalizedLabel(ticket.labels, WONTFIX_LABEL) ||
    ticket.deliveryProof === undefined
  ) {
    return false;
  }
  return isValidDeliveryProof(ticket.deliveryProof);
}

export function createInitialCircuitBreakerState(): CircuitBreakerState {
  return {
    runHalted: false,
    haltedTicketIds: [],
    disabledCapabilities: [],
    events: [],
  };
}

function isCapabilityDisabled(
  cli: string,
  tier: ModelTierLevel,
  disabled: readonly DisabledCapabilityRecord[],
): boolean {
  return disabled.some(
    (entry) =>
      entry.cli === cli && (entry.tier === undefined || entry.tier === tier),
  );
}

export function resolveRoleAvailability(
  roleRoutings: readonly RoleCapabilityRouting[],
  disabled: readonly DisabledCapabilityRecord[],
): RoleAvailabilitySummary {
  const activeTiers: Partial<Record<RoleName, ModelTierLevel>> = {};
  const fallbackRoles: RoleName[] = [];
  const blockedRoles: RoleName[] = [];

  for (const routing of roleRoutings) {
    if (!isCapabilityDisabled(routing.primaryCli, "primary", disabled)) {
      activeTiers[routing.role] = "primary";
      continue;
    }
    if (
      routing.secondaryCli !== undefined &&
      !isCapabilityDisabled(routing.secondaryCli, "secondary", disabled)
    ) {
      activeTiers[routing.role] = "secondary";
      fallbackRoles.push(routing.role);
      continue;
    }
    blockedRoles.push(routing.role);
  }

  return { activeTiers, fallbackRoles, blockedRoles };
}

function addDisabledCapability(
  existing: readonly DisabledCapabilityRecord[],
  event: CircuitBreakerEvent,
): readonly DisabledCapabilityRecord[] {
  if (event.cli === undefined) {
    return existing;
  }
  const duplicate = existing.some(
    (entry) => entry.cli === event.cli && entry.tier === event.tier,
  );
  if (duplicate) {
    return existing;
  }
  return [
    ...existing,
    {
      cli: event.cli,
      ...(event.tier !== undefined ? { tier: event.tier } : {}),
      reason: event.reason,
    },
  ];
}

export function evaluateCircuitBreaker(
  state: CircuitBreakerState,
  event: CircuitBreakerEvent,
  roleRoutings: readonly RoleCapabilityRouting[] = [],
): CircuitBreakerEvaluation {
  const nextEvents = [...state.events, event];

  if (event.scope === "run") {
    return {
      scope: "run",
      nextState: {
        ...state,
        runHalted: true,
        runHaltReason: event.reason,
        events: nextEvents,
      },
    };
  }
  if (event.scope === "ticket") {
    const haltedTicketIds =
      event.ticketId !== undefined &&
      !state.haltedTicketIds.includes(event.ticketId)
        ? [...state.haltedTicketIds, event.ticketId]
        : state.haltedTicketIds;
    return {
      scope: "ticket",
      nextState: { ...state, haltedTicketIds, events: nextEvents },
    };
  }
  const disabledCapabilities = addDisabledCapability(
    state.disabledCapabilities,
    event,
  );
  const availability = resolveRoleAvailability(roleRoutings, disabledCapabilities);
  return {
    scope: "cli_capability",
    fallbackRoles: availability.fallbackRoles,
    blockedRoles: availability.blockedRoles,
    nextState: { ...state, disabledCapabilities, events: nextEvents },
  };
}

function resolveEffectiveTicketRoles(
  ticket: SchedulerTicketNode,
): readonly RoleName[] {
  return ticket.requiredRoles !== undefined
    ? ticket.requiredRoles
    : DEFAULT_TICKET_EXECUTION_ROLES;
}

function canRetryTicketAfterCapabilityBreaker(
  ticket: SchedulerTicketNode,
  evaluated: Extract<
    CircuitBreakerEvaluation,
    { readonly scope: "cli_capability" }
  >,
  retriedTicketIds: ReadonlySet<string>,
): boolean {
  if (retriedTicketIds.has(ticket.ticketId)) {
    return false;
  }
  const effectiveRoles = resolveEffectiveTicketRoles(ticket);
  if (effectiveRoles.some((role) => evaluated.blockedRoles.includes(role))) {
    return false;
  }
  return effectiveRoles.some((role) => evaluated.fallbackRoles.includes(role));
}

export function resolveCircuitBreakerTicketTransition(input: {
  readonly state: CircuitBreakerState;
  readonly ticket: SchedulerTicketNode;
  readonly breaker: CircuitBreakerEvent;
  readonly roleRoutings: readonly RoleCapabilityRouting[];
  readonly retriedTicketIds: ReadonlySet<string>;
  readonly recoveryEntryPoint?: string;
  readonly prNumber?: number;
}): CircuitBreakerTicketTransition {
  const evaluated = evaluateCircuitBreaker(
    input.state,
    input.breaker,
    input.roleRoutings,
  );
  if (evaluated.scope === "run") {
    return { action: "halt_run", nextBreakerState: evaluated.nextState };
  }
  if (
    evaluated.scope === "cli_capability" &&
    canRetryTicketAfterCapabilityBreaker(
      input.ticket,
      evaluated,
      input.retriedTicketIds,
    )
  ) {
    return { action: "retry_fallback", nextBreakerState: evaluated.nextState };
  }
  return {
    action: "halt_ticket",
    scope: evaluated.scope,
    nextBreakerState: evaluated.nextState,
    ticketPatch: {
      status: "circuit_breaker",
      humanReason: input.breaker.reason,
      ...(input.recoveryEntryPoint !== undefined
        ? { recoveryEntryPoint: input.recoveryEntryPoint }
        : {}),
      ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
    },
  };
}

export function isSpecNode(ticket: SchedulerTicketNode): boolean {
  return classifyTicketType(ticket) === "spec";
}

export function hasTicketStatusOrLabel(
  ticket: SchedulerTicketNode,
  status: SchedulerTicketStatus,
  label: string,
): boolean {
  return ticket.status === status || hasNormalizedLabel(ticket.labels, label);
}

interface FrontierBuckets<T extends SchedulerTicketNode> {
  readonly runnable: T[];
  readonly skippedHuman: T[];
  readonly haltedTickets: T[];
  readonly blockedByUpstream: {
    readonly ticketId: string;
    readonly blockingTicketIds: readonly string[];
  }[];
  readonly blockedByCapability: {
    readonly ticketId: string;
    readonly blockedRoles: readonly RoleName[];
  }[];
}

function classifyPendingTicket<T extends SchedulerTicketNode>(
  ticket: T,
  satisfiedSet: ReadonlySet<string>,
  blockedRolesSet: ReadonlySet<RoleName>,
  runHalted: boolean,
  buckets: FrontierBuckets<T>,
): void {
  const unsatisfied = ticket.blockedBy.filter((b) => !satisfiedSet.has(b));
  if (unsatisfied.length > 0) {
    buckets.blockedByUpstream.push({
      ticketId: ticket.ticketId,
      blockingTicketIds: unsatisfied,
    });
    return;
  }

  const blockedRoles = resolveEffectiveTicketRoles(ticket).filter((role) =>
    blockedRolesSet.has(role),
  );
  if (blockedRoles.length > 0) {
    buckets.blockedByCapability.push({
      ticketId: ticket.ticketId,
      blockedRoles,
    });
    return;
  }

  if (!runHalted) {
    buckets.runnable.push(ticket);
  }
}

function classifyChildTicketForFrontier<T extends SchedulerTicketNode>(
  ticket: T,
  satisfiedSet: ReadonlySet<string>,
  haltedSet: ReadonlySet<string>,
  blockedRolesSet: ReadonlySet<RoleName>,
  runHalted: boolean,
  buckets: FrontierBuckets<T>,
): void {
  if (
    satisfiedSet.has(ticket.ticketId) ||
    hasTicketStatusOrLabel(ticket, "wontfix", WONTFIX_LABEL)
  ) {
    return;
  }
  if (ticket.status === "circuit_breaker" || haltedSet.has(ticket.ticketId)) {
    buckets.haltedTickets.push(ticket);
    return;
  }
  if (hasTicketStatusOrLabel(ticket, "human_queue", HUMAN_QUEUE_LABEL)) {
    buckets.skippedHuman.push(ticket);
    return;
  }
  if (ticket.status === "pending") {
    classifyPendingTicket(
      ticket,
      satisfiedSet,
      blockedRolesSet,
      runHalted,
      buckets,
    );
  }
}

export function selectFrontierTickets<
  T extends SchedulerTicketNode = SchedulerTicketNode,
>(
  tickets: readonly T[],
  breakerState: CircuitBreakerState,
  roleRoutings: readonly RoleCapabilityRouting[],
): FrontierSelectionResult<T> {
  const childTickets = tickets.filter((ticket) => !isSpecNode(ticket));
  const haltedSet = new Set(breakerState.haltedTicketIds);
  const satisfiedSet = new Set(
    childTickets
      .filter(
        (ticket) =>
          !haltedSet.has(ticket.ticketId) &&
          isUpstreamDependencySatisfied(ticket),
      )
      .map((ticket) => ticket.ticketId),
  );
  const blockedRolesSet = new Set(
    resolveRoleAvailability(
      roleRoutings,
      breakerState.disabledCapabilities,
    ).blockedRoles,
  );

  const buckets: FrontierBuckets<T> = {
    runnable: [],
    skippedHuman: [],
    haltedTickets: [],
    blockedByUpstream: [],
    blockedByCapability: [],
  };

  for (const ticket of childTickets) {
    classifyChildTicketForFrontier(
      ticket,
      satisfiedSet,
      haltedSet,
      blockedRolesSet,
      breakerState.runHalted,
      buckets,
    );
  }

  return { runHalted: breakerState.runHalted, ...buckets };
}

function normalizeArea(area: string): string {
  return area.trim().replace(/^\.\//, "").replace(/\/+$/, "");
}

function areasOverlap(areaA: string, areaB: string): boolean {
  if (areaA === "*" || areaB === "*" || areaA === areaB) {
    return true;
  }
  return areaA.startsWith(`${areaB}/`) || areaB.startsWith(`${areaA}/`);
}

function hasOverlappingTouchedAreas(
  a: SchedulerTicketNode,
  b: SchedulerTicketNode,
): boolean {
  const { touchedAreas: rawA = [] } = a;
  const { touchedAreas: rawB = [] } = b;
  const areasA = rawA.map(normalizeArea).filter((area) => area !== "");
  const areasB = rawB.map(normalizeArea).filter((area) => area !== "");
  return areasA.some((first) =>
    areasB.some((second) => areasOverlap(first, second)),
  );
}

function ticketsConflict(
  a: SchedulerTicketNode,
  b: SchedulerTicketNode,
): boolean {
  const { conflictWith: aConflicts = [] } = a;
  const { conflictWith: bConflicts = [] } = b;
  if (aConflicts.includes(b.ticketId) || bConflicts.includes(a.ticketId)) {
    return true;
  }
  if (isNonEmptyString(a.conflictGroup) && a.conflictGroup === b.conflictGroup) {
    return true;
  }
  return hasOverlappingTouchedAreas(a, b);
}

export function selectConflictFreeBatch<T extends SchedulerTicketNode>(
  runnable: readonly T[],
  maxParallelTickets: number,
): ConflictFreeBatchResult<T> {
  const selected: T[] = [];
  const deferredByConflict: ConflictDeferral[] = [];

  for (const candidate of runnable) {
    if (selected.length >= maxParallelTickets) {
      break;
    }
    const conflicts = selected
      .filter((chosen) => ticketsConflict(candidate, chosen))
      .map((chosen) => chosen.ticketId);
    if (conflicts.length > 0) {
      deferredByConflict.push({
        ticketId: candidate.ticketId,
        conflictsWithTicketIds: conflicts,
      });
      continue;
    }
    selected.push(candidate);
  }

  return { selected, deferredByConflict };
}

export function computeBlockedDownstreamTickets(
  sourceTicketId: string,
  tickets: readonly SchedulerTicketNode[],
): readonly string[] {
  const dependents = new Map<string, string[]>();
  for (const ticket of tickets) {
    for (const blocker of ticket.blockedBy) {
      const existing = dependents.get(blocker);
      if (existing !== undefined) {
        existing.push(ticket.ticketId);
      } else {
        dependents.set(blocker, [ticket.ticketId]);
      }
    }
  }

  const visited = new Set<string>([sourceTicketId]);
  const blocked: string[] = [];
  const queue: string[] = [sourceTicketId];

  for (const current of queue) {
    for (const next of dependents.get(current) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        blocked.push(next);
        queue.push(next);
      }
    }
  }
  return blocked;
}

function findMissingCriteriaEvidence(
  criteria: readonly SpecAcceptanceCriterion[],
  report: CrossTicketAcceptanceReport,
): readonly string[] {
  const passedById = new Set(
    report.criteriaEvidence
      .filter((entry) => entry.passed && isNonEmptyString(entry.evidenceRef))
      .map((entry) => entry.criterionId),
  );
  return criteria
    .filter((criterion) => !passedById.has(criterion.id))
    .map((criterion) => criterion.id);
}

function validateAcceptanceReport(
  report: CrossTicketAcceptanceReport | undefined,
  currentBaseSha: string,
  criteria: readonly SpecAcceptanceCriterion[],
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: SpecCloseoutReason;
      readonly missingCriteriaIds: readonly string[];
    } {
  if (report === undefined) {
    return {
      ok: false,
      reason: "missing_cross_ticket_acceptance",
      missingCriteriaIds: [],
    };
  }
  if (
    !isValidGitSha(report.integratedBaseSha) ||
    report.integratedBaseSha !== currentBaseSha
  ) {
    return {
      ok: false,
      reason: "integrated_base_sha_mismatch",
      missingCriteriaIds: [],
    };
  }
  if (!report.passed) {
    return {
      ok: false,
      reason: "cross_ticket_acceptance_failed",
      missingCriteriaIds: [],
    };
  }
  const missingCriteria = findMissingCriteriaEvidence(criteria, report);
  if (missingCriteria.length > 0) {
    return {
      ok: false,
      reason: "missing_criterion_evidence",
      missingCriteriaIds: missingCriteria,
    };
  }
  return { ok: true };
}

export function evaluateSpecCloseout(input: {
  readonly tickets: readonly SchedulerTicketNode[];
  readonly requiredHumanItems: readonly RequiredHumanItem[];
  readonly acceptanceCriteria: readonly SpecAcceptanceCriterion[];
  readonly currentBaseSha: string;
  readonly breakerState: CircuitBreakerState;
  readonly acceptanceReport?: CrossTicketAcceptanceReport;
}): SpecCloseoutResult {
  const incompleteTicketIds = input.tickets
    .filter((ticket) => !isSpecNode(ticket) && !isUpstreamDependencySatisfied(ticket))
    .map((ticket) => ticket.ticketId);
  const incompleteHumanItemIds = input.requiredHumanItems
    .filter((item) => !item.completed)
    .map((item) => item.itemKey);

  const buildBlocked = (
    specStatus: SpecLifecycleStatus,
    reason: SpecCloseoutReason,
    missingCriteriaIds: readonly string[] = [],
  ): SpecCloseoutResult => ({
    canCloseSpec: false,
    specStatus,
    reason,
    integratedBaseSha: input.currentBaseSha,
    incompleteTicketIds,
    incompleteHumanItemIds,
    missingCriteriaIds,
  });

  if (input.breakerState.runHalted) {
    return buildBlocked("open_halted", "run_circuit_breaker_active");
  }
  if (incompleteTicketIds.length > 0 || incompleteHumanItemIds.length > 0) {
    return buildBlocked("open_awaiting_human", "incomplete_deliverables");
  }

  const reportCheck = validateAcceptanceReport(
    input.acceptanceReport,
    input.currentBaseSha,
    input.acceptanceCriteria,
  );
  if (!reportCheck.ok) {
    return buildBlocked(
      "open_awaiting_human",
      reportCheck.reason,
      reportCheck.missingCriteriaIds,
    );
  }

  return {
    canCloseSpec: true,
    specStatus: "closed_accepted",
    reason: "all_deliverables_and_acceptance_verified",
    integratedBaseSha: input.currentBaseSha,
    incompleteTicketIds: [],
    incompleteHumanItemIds: [],
    missingCriteriaIds: [],
  };
}
