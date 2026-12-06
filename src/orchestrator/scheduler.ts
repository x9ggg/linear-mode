import {
  type AuditDigest,
  type AuditRiskEntry,
  type AuditTradeoffEntry,
  buildAuditDigest,
  type CircuitBreakerSummary,
  type ClosedInvestigationSummary,
  deliverAuditDigestAndNotify,
  type EvidenceInventoryEntry,
  formatAuditDigestMarkdown,
  type HumanQueueCategory,
  type HumanQueueItem,
  type MergedPrSummary,
  type SpecLifecycleStatus,
  type TicketVerdictSummary,
} from "../audit/digest.ts";
import type { NotificationPort } from "../transport/types.ts";
import type { DegradedAuditSection } from "../dispatch/native-fallback.ts";
import {
  isNonEmptyString,
  isPositiveInteger,
  isValidGitSha,
} from "../domain/guards.ts";
import type { CircuitBreakerScope, RoleName } from "../domain/types.ts";
import {
  classifyTicketType,
  hasNormalizedLabel,
  HUMAN_QUEUE_LABEL,
  isExecutableTicketIssue,
  type SpecAcceptanceCriterion,
  WONTFIX_LABEL,
} from "../planner/splitter.ts";
import type { ModelTierLevel, RunControlPlane } from "../state/checkpoint.ts";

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
  readonly status: SchedulerTicketStatus;
  readonly deliveryProof?: TicketDeliveryProof;
  readonly humanReason?: string;
  readonly recoveryEntryPoint?: string;
  readonly prNumber?: number;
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

export interface RoleAvailabilitySummary {
  readonly activeTiers: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
  readonly fallbackRoles: readonly RoleName[];
  readonly blockedRoles: readonly RoleName[];
}

export type CircuitBreakerEvaluation =
  | {
      readonly action: "halt_ticket_and_dependents";
      readonly scope: "ticket";
      readonly haltAllSideEffects: boolean;
      readonly routeToHumanQueue: true;
      readonly haltedTicketId?: string;
      readonly nextState: CircuitBreakerState;
    }
  | {
      readonly action:
        | "disable_capability_and_fallback"
        | "block_dependent_paths";
      readonly scope: "cli_capability";
      readonly haltAllSideEffects: boolean;
      readonly routeToHumanQueue: boolean;
      readonly disabledCli?: string;
      readonly fallbackRoles: readonly RoleName[];
      readonly blockedRoles: readonly RoleName[];
      readonly activeTiers: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
      readonly nextState: CircuitBreakerState;
    }
  | {
      readonly action: "halt_entire_run";
      readonly scope: "run";
      readonly haltAllSideEffects: true;
      readonly routeToHumanQueue: true;
      readonly nextState: CircuitBreakerState;
    };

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
  readonly ignoredSpecIds: readonly string[];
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

export interface EvaluateSpecCloseoutInput {
  readonly tickets: readonly SchedulerTicketNode[];
  readonly requiredHumanItems?: readonly RequiredHumanItem[];
  readonly acceptanceCriteria: readonly SpecAcceptanceCriterion[];
  readonly currentBaseSha: string;
  readonly breakerState: CircuitBreakerState;
  readonly acceptanceReport?: CrossTicketAcceptanceReport;
}

export interface SpecCloseoutResult {
  readonly canCloseSpec: boolean;
  readonly specStatus: SpecLifecycleStatus;
  readonly reason: SpecCloseoutReason;
  readonly integratedBaseSha: string;
  readonly incompleteTicketIds: readonly string[];
  readonly incompleteHumanItemIds: readonly string[];
  readonly missingCriteriaIds: readonly string[];
}

export interface TicketExecutionContext {
  readonly activeTiers: Readonly<Partial<Record<RoleName, ModelTierLevel>>>;
  readonly currentBaseSha: string;
  readonly breakerState: CircuitBreakerState;
}

interface TicketAuditContributions {
  readonly tradeoffs?: readonly AuditTradeoffEntry[];
  readonly residualRisks?: readonly AuditRiskEntry[];
  readonly evidenceIssues?: readonly EvidenceInventoryEntry[];
}

export type TicketExecutionOutcome =
  | (TicketAuditContributions & {
      readonly status: "merged";
      readonly prNumber: number;
      readonly headSha: string;
      readonly landedSha: string;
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

export interface RunMultiTicketSchedulerOptions {
  readonly runId: string;
  readonly specId: string;
  readonly specTitle: string;
  readonly acceptanceCriteria: readonly SpecAcceptanceCriterion[];
  readonly baseBranch: string;
  readonly initialBaseSha: string;
  readonly tickets: readonly SchedulerTicketNode[];
  readonly requiredHumanItems?: readonly RequiredHumanItem[];
  readonly roleRoutings?: readonly RoleCapabilityRouting[];
  readonly initialBreakerState?: CircuitBreakerState;
  readonly staleOrInaccessibleEvidence?: readonly EvidenceInventoryEntry[];
  readonly executeTicket: (
    ticket: SchedulerTicketNode,
    context: TicketExecutionContext,
  ) => TicketExecutionOutcome | Promise<TicketExecutionOutcome>;
  readonly runCrossTicketAcceptance?: (input: {
    readonly specId: string;
    readonly integratedBaseSha: string;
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
  readonly checkPaused?: () => boolean;
  readonly degradation?: DegradedAuditSection;
}

export interface SchedulerRunResult {
  readonly runId: string;
  readonly specId: string;
  readonly specStatus: SpecLifecycleStatus;
  readonly specClosed: boolean;
  readonly pausedDuringRun: boolean;
  readonly externalSideEffectsHalted: boolean;
  readonly integratedBaseSha: string;
  readonly dispatchedTicketIds: readonly string[];
  readonly tickets: readonly SchedulerTicketNode[];
  readonly breakerState: CircuitBreakerState;
  readonly closeout: SpecCloseoutResult;
  readonly auditDigest: AuditDigest;
  readonly auditDigestMarkdown: string;
  readonly auditDigestPath?: string;
  readonly notificationSent: boolean;
}

class SchedulerValidationError extends Error {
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

function isValidDeliveryProof(proof: TicketDeliveryProof): boolean {
  if (proof.kind === "merged_pr") {
    return (
      proof.remoteState === "MERGED" &&
      isPositiveInteger(proof.prNumber) &&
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

function applyTicketScopeBreaker(
  state: CircuitBreakerState,
  event: CircuitBreakerEvent,
  nextEvents: readonly CircuitBreakerEvent[],
): CircuitBreakerEvaluation {
  const haltedTicketIds =
    event.ticketId !== undefined &&
    !state.haltedTicketIds.includes(event.ticketId)
      ? [...state.haltedTicketIds, event.ticketId]
      : state.haltedTicketIds;
  return {
    action: "halt_ticket_and_dependents",
    scope: "ticket",
    haltAllSideEffects: state.runHalted,
    routeToHumanQueue: true,
    ...(event.ticketId !== undefined ? { haltedTicketId: event.ticketId } : {}),
    nextState: {
      ...state,
      haltedTicketIds,
      events: nextEvents,
    },
  };
}

function applyCapabilityScopeBreaker(
  state: CircuitBreakerState,
  event: CircuitBreakerEvent,
  nextEvents: readonly CircuitBreakerEvent[],
  roleRoutings: readonly RoleCapabilityRouting[],
): CircuitBreakerEvaluation {
  const disabledCapabilities = addDisabledCapability(
    state.disabledCapabilities,
    event,
  );
  const availability = resolveRoleAvailability(roleRoutings, disabledCapabilities);
  const blocksPaths = availability.blockedRoles.length > 0;
  return {
    action: blocksPaths
      ? "block_dependent_paths"
      : "disable_capability_and_fallback",
    scope: "cli_capability",
    haltAllSideEffects: state.runHalted,
    routeToHumanQueue: blocksPaths,
    ...(event.cli !== undefined ? { disabledCli: event.cli } : {}),
    fallbackRoles: availability.fallbackRoles,
    blockedRoles: availability.blockedRoles,
    activeTiers: availability.activeTiers,
    nextState: {
      ...state,
      disabledCapabilities,
      events: nextEvents,
    },
  };
}

export function evaluateCircuitBreaker(
  state: CircuitBreakerState,
  event: CircuitBreakerEvent,
  roleRoutings: readonly RoleCapabilityRouting[] = [],
): CircuitBreakerEvaluation {
  const nextEvents = [...state.events, event];

  if (event.scope === "run") {
    return {
      action: "halt_entire_run",
      scope: "run",
      haltAllSideEffects: true,
      routeToHumanQueue: true,
      nextState: {
        ...state,
        runHalted: true,
        runHaltReason: event.reason,
        events: nextEvents,
      },
    };
  }
  if (event.scope === "ticket") {
    return applyTicketScopeBreaker(state, event, nextEvents);
  }
  return applyCapabilityScopeBreaker(state, event, nextEvents, roleRoutings);
}

function computeBlockedDownstreamTickets(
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
    const children = dependents.get(current);
    if (children === undefined) {
      continue;
    }
    for (const next of children) {
      if (!visited.has(next)) {
        visited.add(next);
        blocked.push(next);
        queue.push(next);
      }
    }
  }
  return blocked;
}

function isSpecNode(ticket: SchedulerTicketNode): boolean {
  return classifyTicketType(ticket) === "spec";
}

function hasTicketStatusOrLabel(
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

const DEFAULT_TICKET_EXECUTION_ROLES: readonly RoleName[] = [
  "Researcher",
  "Implementer",
  "Reviewer",
  "Verifier",
];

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
  const ticketBlocked = effectiveRoles.some((role) =>
    evaluated.blockedRoles.includes(role),
  );
  if (ticketBlocked) {
    return false;
  }
  return effectiveRoles.some((role) => evaluated.fallbackRoles.includes(role));
}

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

function classifyPendingTicket<T extends SchedulerTicketNode>(
  ticket: T,
  satisfiedSet: ReadonlySet<string>,
  blockedRolesSet: ReadonlySet<RoleName>,
  runHalted: boolean,
  buckets: FrontierBuckets<T>,
): void {
  const effectiveRoles = resolveEffectiveTicketRoles(ticket);
  const unsatisfied = ticket.blockedBy.filter((b) => !satisfiedSet.has(b));
  if (unsatisfied.length > 0) {
    buckets.blockedByUpstream.push({
      ticketId: ticket.ticketId,
      blockingTicketIds: unsatisfied,
    });
    return;
  }

  const blockedRoles = effectiveRoles.filter((role) =>
    blockedRolesSet.has(role),
  );
  if (blockedRoles.length > 0) {
    buckets.blockedByCapability.push({ ticketId: ticket.ticketId, blockedRoles });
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
  options: { readonly roleRoutings?: readonly RoleCapabilityRouting[] } = {},
): FrontierSelectionResult<T> {
  const { roleRoutings = [] } = options;
  const ignoredSpecIds = tickets
    .filter((ticket) => isSpecNode(ticket))
    .map((ticket) => ticket.ticketId);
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

  return {
    runHalted: breakerState.runHalted,
    ...buckets,
    ignoredSpecIds,
  };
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

export function evaluateSpecCloseout(
  input: EvaluateSpecCloseoutInput,
): SpecCloseoutResult {
  const { requiredHumanItems = [] } = input;
  const incompleteTicketIds = input.tickets
    .filter((ticket) => !isSpecNode(ticket) && !isUpstreamDependencySatisfied(ticket))
    .map((ticket) => ticket.ticketId);
  const incompleteHumanItemIds = requiredHumanItems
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

interface SchedulerMutableState {
  tickets: SchedulerTicketNode[];
  breakerState: CircuitBreakerState;
  currentBaseSha: string;
  pausedDuringRun: boolean;
  externalSideEffectsHalted: boolean;
  runHaltRecoveryEntryPoint?: string;
  readonly dispatchedTicketIds: string[];
  readonly mergedPrs: MergedPrSummary[];
  readonly closedInvestigations: ClosedInvestigationSummary[];
  readonly verdictSummaries: TicketVerdictSummary[];
  readonly tradeoffs: AuditTradeoffEntry[];
  readonly residualRisks: AuditRiskEntry[];
  readonly evidenceIssues: EvidenceInventoryEntry[];
  readonly capabilityFallbackRetried: Set<string>;
  readonly capabilityBlockedTicketIds: Set<string>;
}

function appendAuditContributions(
  state: SchedulerMutableState,
  outcome: TicketAuditContributions,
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

function replaceTicketNode(
  tickets: readonly SchedulerTicketNode[],
  updated: SchedulerTicketNode,
): SchedulerTicketNode[] {
  return tickets.map((ticket) =>
    ticket.ticketId === updated.ticketId ? updated : ticket,
  );
}

function applyMergedOutcome(
  state: SchedulerMutableState,
  ticket: SchedulerTicketNode,
  outcome: Extract<TicketExecutionOutcome, { readonly status: "merged" }>,
): void {
  state.tickets = replaceTicketNode(state.tickets, {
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
  state.currentBaseSha = outcome.landedSha;
  state.mergedPrs.push({
    ticketId: ticket.ticketId,
    title: ticket.title,
    prNumber: outcome.prNumber,
    landedSha: outcome.landedSha,
    reviewVerdict: "PASS",
    verificationVerdict: "PASS",
  });
  state.verdictSummaries.push({
    ticketId: ticket.ticketId,
    prNumber: outcome.prNumber,
    status: "merged",
    reviewSummary: outcome.reviewSummary,
    verificationSummary: outcome.verificationSummary,
  });
}

function applyInvestigationOutcome(
  state: SchedulerMutableState,
  ticket: SchedulerTicketNode,
  outcome: Extract<
    TicketExecutionOutcome,
    { readonly status: "closed_investigation" }
  >,
): void {
  state.tickets = replaceTicketNode(state.tickets, {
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
}

function applyRoutedHumanOutcome(
  state: SchedulerMutableState,
  ticket: SchedulerTicketNode,
  outcome: Extract<TicketExecutionOutcome, { readonly status: "routed_human" }>,
): void {
  const {
    reviewSummary = "Routed to Human Queue",
    verificationSummary = outcome.reason,
  } = outcome;
  state.tickets = replaceTicketNode(state.tickets, {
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
    reviewSummary,
    verificationSummary,
  });
}

function applyCircuitBreakerOutcome(
  state: SchedulerMutableState,
  ticket: SchedulerTicketNode,
  outcome: Extract<TicketExecutionOutcome, { readonly status: "circuit_breaker" }>,
  roleRoutings: readonly RoleCapabilityRouting[],
): void {
  const {
    reviewSummary = outcome.breaker.reason,
    verificationSummary = `Tripped ${outcome.breaker.code}`,
  } = outcome;
  state.verdictSummaries.push({
    ticketId: ticket.ticketId,
    ...(outcome.prNumber !== undefined ? { prNumber: outcome.prNumber } : {}),
    status: `circuit_breaker:${outcome.breaker.scope}`,
    reviewSummary,
    verificationSummary,
  });

  const transition = resolveCircuitBreakerTicketTransition({
    state: state.breakerState,
    ticket,
    breaker: outcome.breaker,
    roleRoutings,
    retriedTicketIds: state.capabilityFallbackRetried,
    recoveryEntryPoint: outcome.recoveryEntryPoint,
    ...(outcome.prNumber !== undefined ? { prNumber: outcome.prNumber } : {}),
  });
  state.breakerState = transition.nextBreakerState;

  if (transition.action === "halt_run") {
    state.externalSideEffectsHalted = true;
    state.runHaltRecoveryEntryPoint = outcome.recoveryEntryPoint;
    return;
  }
  if (transition.action === "retry_fallback") {
    state.capabilityFallbackRetried.add(ticket.ticketId);
    return;
  }
  if (transition.scope === "cli_capability") {
    state.capabilityBlockedTicketIds.add(ticket.ticketId);
  }
  state.tickets = replaceTicketNode(state.tickets, {
    ...ticket,
    ...transition.ticketPatch,
  });
}

function applyTicketOutcome(
  state: SchedulerMutableState,
  ticket: SchedulerTicketNode,
  outcome: TicketExecutionOutcome,
  roleRoutings: readonly RoleCapabilityRouting[],
): void {
  appendAuditContributions(state, outcome);

  if (outcome.status === "merged") {
    applyMergedOutcome(state, ticket, outcome);
    return;
  }
  if (outcome.status === "closed_investigation") {
    applyInvestigationOutcome(state, ticket, outcome);
    return;
  }
  if (outcome.status === "routed_human") {
    applyRoutedHumanOutcome(state, ticket, outcome);
    return;
  }
  applyCircuitBreakerOutcome(state, ticket, outcome, roleRoutings);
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
  state: SchedulerMutableState,
  runId: string,
): HumanQueueItem {
  const { runHaltReason = "Run-level Circuit Breaker active" } =
    state.breakerState;
  const {
    runHaltRecoveryEntryPoint = `Resolve global failure and re-run Preflight for ${runId}`,
  } = state;
  const incompleteIds = state.tickets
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
  state: SchedulerMutableState,
  runId: string,
  blockedCapMap: ReadonlyMap<string, readonly RoleName[]>,
  haltedSet: ReadonlySet<string>,
): HumanQueueItem {
  const blockedDownstream = computeBlockedDownstreamTickets(
    ticket.ticketId,
    state.tickets,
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
  state: SchedulerMutableState,
  finalFrontier: FrontierSelectionResult,
  runId: string,
): void {
  const ticketById = new Map(state.tickets.map((t) => [t.ticketId, t]));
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
      state.tickets,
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

function buildHumanQueueItems(
  state: SchedulerMutableState,
  options: RunMultiTicketSchedulerOptions,
  finalFrontier: FrontierSelectionResult,
): readonly HumanQueueItem[] {
  const { requiredHumanItems = [] } = options;
  const items: HumanQueueItem[] = [];
  const seenIds = new Set<string>();

  if (state.breakerState.runHalted) {
    const haltedItem = buildRunHaltedHumanItem(state, options.runId);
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

  for (const ticket of state.tickets) {
    if (
      ticketNeedsHumanQueue(ticket, haltedSet, blockedCapMap) &&
      !seenIds.has(ticket.ticketId)
    ) {
      items.push(
        buildTicketHumanQueueItem(
          ticket,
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
    state,
    finalFrontier,
    options.runId,
  );
  appendRequiredHumanItems(items, seenIds, requiredHumanItems);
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

function isSchedulerPaused(options: RunMultiTicketSchedulerOptions): boolean {
  if (options.checkPaused !== undefined && options.checkPaused()) {
    return true;
  }
  if (
    options.controlPlane === undefined ||
    options.expectedEpoch === undefined
  ) {
    return false;
  }
  return !options.controlPlane
    .lease(options.expectedEpoch, "scheduler")
    .checkActive().active;
}

async function runFrontierLoop(
  state: SchedulerMutableState,
  options: RunMultiTicketSchedulerOptions,
  roleRoutings: readonly RoleCapabilityRouting[],
): Promise<void> {
  while (!state.breakerState.runHalted) {
    if (isSchedulerPaused(options)) {
      state.pausedDuringRun = true;
      state.externalSideEffectsHalted = true;
      return;
    }
    const frontier = selectFrontierTickets(state.tickets, state.breakerState, {
      roleRoutings,
    });
    const [nextTicket] = frontier.runnable;
    if (nextTicket === undefined) {
      return;
    }
    state.dispatchedTicketIds.push(nextTicket.ticketId);

    const availability = resolveRoleAvailability(
      roleRoutings,
      state.breakerState.disabledCapabilities,
    );
    const outcome = await options.executeTicket(nextTicket, {
      activeTiers: availability.activeTiers,
      currentBaseSha: state.currentBaseSha,
      breakerState: state.breakerState,
    });
    applyTicketOutcome(state, nextTicket, outcome, roleRoutings);
  }
}

async function maybeRunCrossTicketAcceptance(
  state: SchedulerMutableState,
  options: RunMultiTicketSchedulerOptions,
  preCheckReason: SpecCloseoutReason,
): Promise<CrossTicketAcceptanceReport | undefined> {
  if (
    state.pausedDuringRun ||
    preCheckReason !== "missing_cross_ticket_acceptance" ||
    options.runCrossTicketAcceptance === undefined
  ) {
    return undefined;
  }
  return options.runCrossTicketAcceptance({
    specId: options.specId,
    integratedBaseSha: state.currentBaseSha,
    acceptanceCriteria: options.acceptanceCriteria,
    landedTickets: state.tickets.filter((t) => isUpstreamDependencySatisfied(t)),
  });
}

async function resolveSpecAcceptanceAndCloseout(
  state: SchedulerMutableState,
  options: RunMultiTicketSchedulerOptions,
): Promise<{
  readonly closeout: SpecCloseoutResult;
  readonly specClosed: boolean;
  readonly acceptanceReport?: CrossTicketAcceptanceReport;
}> {
  const { requiredHumanItems = [] } = options;
  const baseInput: EvaluateSpecCloseoutInput = {
    tickets: state.tickets,
    requiredHumanItems,
    acceptanceCriteria: options.acceptanceCriteria,
    currentBaseSha: state.currentBaseSha,
    breakerState: state.breakerState,
  };
  const preCheck = evaluateSpecCloseout(baseInput);
  const acceptanceReport = await maybeRunCrossTicketAcceptance(
    state,
    options,
    preCheck.reason,
  );
  const closeout = evaluateSpecCloseout({
    ...baseInput,
    ...(acceptanceReport !== undefined ? { acceptanceReport } : {}),
  });

  let specClosed = false;
  if (closeout.canCloseSpec) {
    await options.closeSpecIssue?.({
      specId: options.specId,
      integratedBaseSha: state.currentBaseSha,
      evidenceSummary: `All ${options.acceptanceCriteria.length} Spec acceptance criteria verified on ${state.currentBaseSha}`,
    });
    specClosed = true;
  }

  return {
    closeout,
    specClosed,
    ...(acceptanceReport !== undefined ? { acceptanceReport } : {}),
  };
}

function persistRunAuditDigest(
  controlPlane: RunControlPlane | undefined,
  expectedEpoch: number | undefined,
  auditDigest: AuditDigest,
): string | undefined {
  if (controlPlane === undefined || expectedEpoch === undefined) {
    return undefined;
  }
  const written = controlPlane
    .lease(expectedEpoch, "scheduler")
    .writeArtifact("audit_digest", auditDigest);
  return written.active ? written.filePath : undefined;
}

async function buildAndDeliverRunDigest(
  state: SchedulerMutableState,
  options: RunMultiTicketSchedulerOptions,
  closeout: SpecCloseoutResult,
  finalFrontier: FrontierSelectionResult,
  acceptanceReport: CrossTicketAcceptanceReport | undefined,
): Promise<{
  readonly auditDigest: AuditDigest;
  readonly auditDigestMarkdown: string;
  readonly auditDigestPath?: string;
  readonly notificationSent: boolean;
}> {
  const { now = () => new Date().toISOString() } = options;
  const auditDigest = buildAuditDigest({
    runId: options.runId,
    specId: options.specId,
    specTitle: options.specTitle,
    generatedAt: now(),
    integratedBaseSha: state.currentBaseSha,
    specStatus: closeout.specStatus,
    automatableFrontierExhausted:
      !state.breakerState.runHalted && !state.pausedDuringRun,
    mergedPrs: state.mergedPrs,
    closedInvestigations: state.closedInvestigations,
    verdictSummaries: state.verdictSummaries,
    tradeoffs: state.tradeoffs,
    residualRisks: state.residualRisks,
    evidenceIssues: state.evidenceIssues,
    circuitBreakers: toCircuitBreakerSummaries(state.breakerState),
    humanQueue: buildHumanQueueItems(state, options, finalFrontier),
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
  });

  const auditDigestPath = persistRunAuditDigest(
    options.controlPlane,
    options.expectedEpoch,
    auditDigest,
  );

  if (options.notifier !== undefined) {
    const delivered = await deliverAuditDigestAndNotify({
      digest: auditDigest,
      notifier: options.notifier,
    });
    return {
      auditDigest,
      auditDigestMarkdown: delivered.markdown,
      ...(auditDigestPath !== undefined ? { auditDigestPath } : {}),
      notificationSent: delivered.notified,
    };
  }

  return {
    auditDigest,
    auditDigestMarkdown: formatAuditDigestMarkdown(auditDigest),
    ...(auditDigestPath !== undefined ? { auditDigestPath } : {}),
    notificationSent: false,
  };
}

export async function runMultiTicketScheduler(
  options: RunMultiTicketSchedulerOptions,
): Promise<SchedulerRunResult> {
  if (
    options.controlPlane !== undefined &&
    !isPositiveInteger(options.expectedEpoch)
  ) {
    throw new SchedulerValidationError(
      `expectedEpoch must be a positive safe integer when controlPlane is provided, received ${String(options.expectedEpoch)}`,
    );
  }

  const {
    roleRoutings = [],
    initialBreakerState = createInitialCircuitBreakerState(),
    staleOrInaccessibleEvidence = [],
  } = options;

  const state: SchedulerMutableState = {
    tickets: options.tickets.map((t) => ({ ...t })),
    breakerState: initialBreakerState,
    currentBaseSha: options.initialBaseSha,
    pausedDuringRun: false,
    externalSideEffectsHalted: initialBreakerState.runHalted,
    dispatchedTicketIds: [],
    mergedPrs: [],
    closedInvestigations: [],
    verdictSummaries: [],
    tradeoffs: [],
    residualRisks: [],
    evidenceIssues: [...staleOrInaccessibleEvidence],
    capabilityFallbackRetried: new Set(),
    capabilityBlockedTicketIds: new Set(),
  };

  await runFrontierLoop(state, options, roleRoutings);
  const finalFrontier = selectFrontierTickets(state.tickets, state.breakerState, {
    roleRoutings,
  });
  const { closeout, specClosed, acceptanceReport } =
    await resolveSpecAcceptanceAndCloseout(state, options);
  const digestDelivery = await buildAndDeliverRunDigest(
    state,
    options,
    closeout,
    finalFrontier,
    acceptanceReport,
  );

  return {
    runId: options.runId,
    specId: options.specId,
    specStatus: closeout.specStatus,
    specClosed,
    pausedDuringRun: state.pausedDuringRun,
    externalSideEffectsHalted: state.externalSideEffectsHalted,
    integratedBaseSha: state.currentBaseSha,
    dispatchedTicketIds: state.dispatchedTicketIds,
    tickets: state.tickets,
    breakerState: state.breakerState,
    closeout,
    ...digestDelivery,
  };
}
