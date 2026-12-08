import { isNonEmptyString } from "../domain/guards.ts";
import type { IntegrationBranchMode } from "../preflight/gate.ts";
import type {
  ActiveLease,
  InactiveRunResult,
  RunControlPlane,
} from "../state/checkpoint.ts";
import type {
  ExecuteExternalWriteResult,
  RemoteArtifactRef,
} from "../state/intents.ts";

export const SPEC_TYPE_LABEL = "linear-mode:spec";
export const TICKET_TYPE_LABEL = "linear-mode:ticket";
export const AGENT_READY_LABEL = "ready-for-agent";
export const HUMAN_QUEUE_LABEL = "ready-for-human";
export const WONTFIX_LABEL = "wontfix";

const SPEC_BODY_MARKER_PATTERN = /<!--\s*linear-mode:type=spec\b[^>]*-->/i;
const TICKET_BODY_MARKER_PATTERN = /<!--\s*linear-mode:type=ticket\b[^>]*-->/i;

export type IssueKind = "spec" | "ticket" | "unknown";

export type PrefixSafetyKind =
  | "prefix_safe"
  | "irreversible_migration"
  | "external_publish_side_effect"
  | "inherent_human_task";

export type TicketExecutionClass = "agent" | "human";

export interface IssueTypeProbe {
  readonly labels?: readonly string[];
  readonly body?: string;
  readonly state?: "OPEN" | "CLOSED";
}

export interface SpecAcceptanceCriterion {
  readonly id: string;
  readonly description: string;
}

export interface SplitPlanTicketDraft {
  readonly ticketKey: string;
  readonly title: string;
  readonly body: string;
  readonly blockedBy: readonly string[];
  readonly acceptanceCriteriaIds: readonly string[];
  readonly prefixSafety: PrefixSafetyKind;
  readonly isolatable?: boolean;
  readonly executionClass: TicketExecutionClass;
  readonly labels?: readonly string[];
  readonly humanReason?: string;
}

export interface HumanQueuePlanItem {
  readonly itemKey: string;
  readonly title: string;
  readonly reason: string;
  readonly acceptanceCriteriaIds: readonly string[];
  readonly blockedBy?: readonly string[];
}

export interface SplitPlanInput {
  readonly specId: string;
  readonly specTitle: string;
  readonly integrationBranchMode?: IntegrationBranchMode;
  readonly acceptanceCriteria: readonly SpecAcceptanceCriterion[];
  readonly tickets: readonly SplitPlanTicketDraft[];
  readonly humanQueueItems?: readonly HumanQueuePlanItem[];
}

export type SplitValidationErrorCode =
  | "invalid_plan_input"
  | "duplicate_ticket_key"
  | "invalid_ticket_type_marker"
  | "self_dependency"
  | "missing_blocker"
  | "cyclic_dependency"
  | "prefix_unsafe_side_effect"
  | "inherent_human_task_must_be_human"
  | "push_right_violation"
  | "unknown_acceptance_criterion"
  | "unmapped_acceptance_criteria";

export interface SplitValidationError {
  readonly code: SplitValidationErrorCode;
  readonly message: string;
  readonly ticketKey?: string;
}

export interface NormalizedSplitTicket {
  readonly ticketKey: string;
  readonly title: string;
  readonly body: string;
  readonly blockedBy: readonly string[];
  readonly acceptanceCriteriaIds: readonly string[];
  readonly prefixSafety: PrefixSafetyKind;
  readonly executionClass: TicketExecutionClass;
  readonly labels: readonly string[];
  readonly humanReason?: string;
}

export interface ValidatedSplitManifest {
  readonly validated: true;
  readonly specId: string;
  readonly specTitle: string;
  readonly integrationBranchMode: IntegrationBranchMode;
  readonly acceptanceCriteria: readonly SpecAcceptanceCriterion[];
  readonly tickets: readonly NormalizedSplitTicket[];
  readonly humanQueueItems: readonly HumanQueuePlanItem[];
  readonly topologicalOrder: readonly string[];
  readonly coverageMap: Readonly<Record<string, readonly string[]>>;
  readonly adr0002Exceptions: readonly string[];
}

export type ValidateSplitPlanResult =
  | {
      readonly ok: true;
      readonly manifest: ValidatedSplitManifest;
    }
  | {
      readonly ok: false;
      readonly errors: readonly SplitValidationError[];
    };

export interface MaterializeIssueInput {
  readonly specId: string;
  readonly ticketKey: string;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly blockedByIssueNumbers: readonly number[];
  readonly idempotencyKey: string;
}

export interface SplitPlanRemoteAdapter {
  createIssue(
    input: MaterializeIssueInput,
  ):
    | { readonly issueNumber: number; readonly url?: string }
    | Promise<{ readonly issueNumber: number; readonly url?: string }>;
  ensureLabels?(labels: readonly string[]): void | Promise<void>;
}

export interface MaterializeSplitPlanOptions {
  readonly manifest: ValidatedSplitManifest;
  readonly controlPlane: RunControlPlane;
  readonly expectedEpoch: number;
  readonly holderId?: string;
  readonly remote: SplitPlanRemoteAdapter;
}

export interface MaterializedTicketRecord {
  readonly ticketKey: string;
  readonly issueNumber: number;
  readonly url?: string;
  readonly outcome: "executed" | "reused";
  readonly labels: readonly string[];
  readonly blockedByIssueNumbers: readonly number[];
}

export interface MaterializeSplitPlanResult {
  readonly specId: string;
  readonly tickets: readonly MaterializedTicketRecord[];
  readonly issueNumbersByKey: Readonly<Record<string, number>>;
}

type CreateIssueRemoteRef = Extract<
  RemoteArtifactRef,
  { readonly kind: "create_issue" }
>;

export function formatSpecTypeMarker(specId: string): string {
  return `<!-- linear-mode:type=spec spec=${specId} -->`;
}

export function formatTicketTypeMarker(
  specId: string,
  ticketKey: string,
): string {
  return `<!-- linear-mode:type=ticket spec=${specId} key=${ticketKey} -->`;
}

export function hasNormalizedLabel(
  labels: readonly string[] | undefined,
  target: string,
): boolean {
  if (labels === undefined) {
    return false;
  }
  const lowered = target.toLowerCase();
  return labels.some((label) => label.trim().toLowerCase() === lowered);
}

export function classifyTicketType(issue: IssueTypeProbe): IssueKind {
  const { labels, body = "" } = issue;
  const isSpec =
    hasNormalizedLabel(labels, SPEC_TYPE_LABEL) ||
    SPEC_BODY_MARKER_PATTERN.test(body);
  const isTicket =
    hasNormalizedLabel(labels, TICKET_TYPE_LABEL) ||
    TICKET_BODY_MARKER_PATTERN.test(body);

  if (isSpec && isTicket) {
    return "unknown";
  }
  if (isSpec) {
    return "spec";
  }
  if (isTicket) {
    return "ticket";
  }
  return "unknown";
}

export function isExecutableTicketIssue(issue: IssueTypeProbe): boolean {
  if (classifyTicketType(issue) !== "ticket") {
    return false;
  }
  if (issue.state === "CLOSED") {
    return false;
  }
  return (
    hasNormalizedLabel(issue.labels, AGENT_READY_LABEL) &&
    !hasNormalizedLabel(issue.labels, HUMAN_QUEUE_LABEL) &&
    !hasNormalizedLabel(issue.labels, WONTFIX_LABEL)
  );
}

function validateCriteriaDefinitions(
  criteria: readonly SpecAcceptanceCriterion[],
  errors: SplitValidationError[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (criteria.length === 0) {
    errors.push({
      code: "invalid_plan_input",
      message: "acceptanceCriteria must contain at least one Spec criterion",
    });
    return ids;
  }
  for (const criterion of criteria) {
    if (
      !isNonEmptyString(criterion.id) ||
      !isNonEmptyString(criterion.description) ||
      ids.has(criterion.id)
    ) {
      errors.push({
        code: "invalid_plan_input",
        message: `Invalid or duplicate acceptance criterion "${criterion.id}"`,
      });
      continue;
    }
    ids.add(criterion.id);
  }
  return ids;
}

function validatePlanHeader(
  plan: SplitPlanInput,
  errors: SplitValidationError[],
): ReadonlySet<string> {
  if (!isNonEmptyString(plan.specId) || !isNonEmptyString(plan.specTitle)) {
    errors.push({
      code: "invalid_plan_input",
      message: "specId and specTitle must be non-empty strings",
    });
  }
  return validateCriteriaDefinitions(plan.acceptanceCriteria, errors);
}

function validateTicketDrafts(
  tickets: readonly SplitPlanTicketDraft[],
  errors: SplitValidationError[],
): Map<string, SplitPlanTicketDraft> {
  const byKey = new Map<string, SplitPlanTicketDraft>();
  for (const draft of tickets) {
    if (
      !isNonEmptyString(draft.ticketKey) ||
      !isNonEmptyString(draft.title) ||
      !isNonEmptyString(draft.body)
    ) {
      errors.push({
        code: "invalid_plan_input",
        message: "Every ticket draft requires non-empty ticketKey, title, and body",
      });
      continue;
    }
    if (byKey.has(draft.ticketKey)) {
      errors.push({
        code: "duplicate_ticket_key",
        ticketKey: draft.ticketKey,
        message: `Duplicate ticketKey "${draft.ticketKey}" in split plan`,
      });
      continue;
    }
    if (
      hasNormalizedLabel(draft.labels, SPEC_TYPE_LABEL) ||
      SPEC_BODY_MARKER_PATTERN.test(draft.body)
    ) {
      errors.push({
        code: "invalid_ticket_type_marker",
        ticketKey: draft.ticketKey,
        message: `Child ticket "${draft.ticketKey}" must not carry parent Spec marker "${SPEC_TYPE_LABEL}"`,
      });
    }
    byKey.set(draft.ticketKey, draft);
  }
  return byKey;
}

function validateDagEdges(
  tickets: readonly SplitPlanTicketDraft[],
  byKey: ReadonlyMap<string, SplitPlanTicketDraft>,
  errors: SplitValidationError[],
): {
  readonly inDegree: Map<string, number>;
  readonly dependents: Map<string, string[]>;
} {
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const key of byKey.keys()) {
    inDegree.set(key, 0);
    dependents.set(key, []);
  }
  for (const draft of tickets) {
    const startDegree = inDegree.get(draft.ticketKey);
    if (startDegree === undefined) {
      continue;
    }
    let degree = startDegree;
    for (const blocker of new Set(draft.blockedBy)) {
      if (blocker === draft.ticketKey) {
        errors.push({
          code: "self_dependency",
          ticketKey: draft.ticketKey,
          message: `Ticket "${draft.ticketKey}" cannot block itself`,
        });
        continue;
      }
      const blockerDependents = dependents.get(blocker);
      if (blockerDependents === undefined) {
        errors.push({
          code: "missing_blocker",
          ticketKey: draft.ticketKey,
          message: `Ticket "${draft.ticketKey}" references unknown blocker "${blocker}"`,
        });
        continue;
      }
      degree += 1;
      blockerDependents.push(draft.ticketKey);
    }
    inDegree.set(draft.ticketKey, degree);
  }
  return { inDegree, dependents };
}

function dequeueNextReadyKey(
  ready: string[],
  byKey: ReadonlyMap<string, SplitPlanTicketDraft>,
): string | undefined {
  const agentIndex = ready.findIndex(
    (key) => byKey.get(key)?.executionClass === "agent",
  );
  const pickIndex = agentIndex !== -1 ? agentIndex : 0;
  return ready.splice(pickIndex, 1)[0];
}

function releaseDependents(
  current: string,
  dependents: ReadonlyMap<string, readonly string[]>,
  inDegree: Map<string, number>,
  ready: string[],
): void {
  for (const next of dependents.get(current) ?? []) {
    const remaining = (inDegree.get(next) ?? 0) - 1;
    inDegree.set(next, remaining);
    if (remaining === 0) {
      ready.push(next);
    }
  }
}

function computeTopologicalOrder(
  tickets: readonly SplitPlanTicketDraft[],
  byKey: ReadonlyMap<string, SplitPlanTicketDraft>,
  errors: SplitValidationError[],
): readonly string[] {
  const { inDegree, dependents } = validateDagEdges(tickets, byKey, errors);
  const ready: string[] = [];
  for (const [key, degree] of inDegree.entries()) {
    if (degree === 0) {
      ready.push(key);
    }
  }

  const order: string[] = [];
  let current = dequeueNextReadyKey(ready, byKey);
  while (current !== undefined) {
    order.push(current);
    releaseDependents(current, dependents, inDegree, ready);
    current = dequeueNextReadyKey(ready, byKey);
  }

  if (order.length < byKey.size) {
    const cyclicKeys = [...byKey.keys()].filter((key) => !order.includes(key));
    errors.push({
      code: "cyclic_dependency",
      message: `Dependency cycle detected involving ticket(s): ${cyclicKeys.join(", ")}`,
    });
  }
  return order;
}

function checkTicketPrefixSafety(
  draft: SplitPlanTicketDraft,
  mode: IntegrationBranchMode,
  errors: SplitValidationError[],
  adr0002Exceptions: string[],
): void {
  if (draft.executionClass === "human") {
    return;
  }
  if (draft.prefixSafety === "inherent_human_task") {
    errors.push({
      code: "inherent_human_task_must_be_human",
      ticketKey: draft.ticketKey,
      message: `Inherent human task "${draft.ticketKey}" must be classified as executionClass "human" (${HUMAN_QUEUE_LABEL})`,
    });
    return;
  }
  if (draft.isolatable === true) {
    return;
  }
  if (draft.prefixSafety === "external_publish_side_effect") {
    errors.push({
      code: "prefix_unsafe_side_effect",
      ticketKey: draft.ticketKey,
      message: `Unisolated external publish side effect "${draft.ticketKey}" must be routed to ${HUMAN_QUEUE_LABEL} at the tail`,
    });
    return;
  }
  if (draft.prefixSafety === "irreversible_migration") {
    if (mode === "spec_integration_branch") {
      adr0002Exceptions.push(draft.ticketKey);
      return;
    }
    errors.push({
      code: "prefix_unsafe_side_effect",
      ticketKey: draft.ticketKey,
      message: `Unisolated irreversible migration "${draft.ticketKey}" violates prefix-safety under per_ticket_pr mode; classify as ${HUMAN_QUEUE_LABEL} or opt into ADR-0002 spec_integration_branch`,
    });
  }
}

function validatePrefixSafetyAndPushRight(
  tickets: readonly SplitPlanTicketDraft[],
  byKey: ReadonlyMap<string, SplitPlanTicketDraft>,
  mode: IntegrationBranchMode,
  errors: SplitValidationError[],
): readonly string[] {
  const adr0002Exceptions: string[] = [];
  for (const draft of tickets) {
    checkTicketPrefixSafety(draft, mode, errors, adr0002Exceptions);
    if (draft.executionClass !== "agent") {
      continue;
    }
    const humanBlocker = draft.blockedBy.find(
      (blocker) => byKey.get(blocker)?.executionClass === "human",
    );
    if (humanBlocker !== undefined) {
      errors.push({
        code: "push_right_violation",
        ticketKey: draft.ticketKey,
        message: `Agent ticket "${draft.ticketKey}" depends on human ticket "${humanBlocker}"; Push-Right requires human tasks at the dependency tail`,
      });
    }
  }
  return adr0002Exceptions;
}

function recordCriteriaMapping(
  ownerKey: string,
  criteriaIds: readonly string[],
  coverage: Map<string, string[]>,
  errors: SplitValidationError[],
): void {
  for (const criterionId of new Set(criteriaIds)) {
    const owners = coverage.get(criterionId);
    if (owners === undefined) {
      errors.push({
        code: "unknown_acceptance_criterion",
        ticketKey: ownerKey,
        message: `"${ownerKey}" references unknown Spec acceptance criterion "${criterionId}"`,
      });
      continue;
    }
    owners.push(ownerKey);
  }
}

function validateAcceptanceCoverage(
  plan: SplitPlanInput,
  validCriteriaIds: ReadonlySet<string>,
  errors: SplitValidationError[],
): Readonly<Record<string, readonly string[]>> {
  const { humanQueueItems = [] } = plan;
  const coverage = new Map<string, string[]>();
  for (const id of validCriteriaIds) {
    coverage.set(id, []);
  }
  for (const draft of plan.tickets) {
    recordCriteriaMapping(
      draft.ticketKey,
      draft.acceptanceCriteriaIds,
      coverage,
      errors,
    );
  }
  for (const hq of humanQueueItems) {
    recordCriteriaMapping(
      hq.itemKey,
      hq.acceptanceCriteriaIds,
      coverage,
      errors,
    );
  }

  const unmapped = [...coverage.entries()]
    .filter(([, owners]) => owners.length === 0)
    .map(([id]) => id);
  if (unmapped.length > 0) {
    errors.push({
      code: "unmapped_acceptance_criteria",
      message: `Spec acceptance criteria must be 100% mapped; unmapped: ${unmapped.join(", ")}`,
    });
  }

  const coverageRecord: Record<string, readonly string[]> = {};
  for (const [id, owners] of coverage.entries()) {
    coverageRecord[id] = owners;
  }
  return coverageRecord;
}

function normalizeTicketDraft(
  specId: string,
  draft: SplitPlanTicketDraft,
): NormalizedSplitTicket {
  const { labels = [] } = draft;
  const desiredReadyLabel =
    draft.executionClass === "agent" ? AGENT_READY_LABEL : HUMAN_QUEUE_LABEL;
  const excludedReadyLabel =
    draft.executionClass === "agent" ? HUMAN_QUEUE_LABEL : AGENT_READY_LABEL;

  const normalizedLabels = new Set<string>([TICKET_TYPE_LABEL, desiredReadyLabel]);
  for (const label of labels) {
    const trimmed = label.trim();
    const lowered = trimmed.toLowerCase();
    if (trimmed !== "" && lowered !== excludedReadyLabel) {
      normalizedLabels.add(trimmed);
    }
  }

  const marker = formatTicketTypeMarker(specId, draft.ticketKey);
  const body = TICKET_BODY_MARKER_PATTERN.test(draft.body)
    ? draft.body
    : `${marker}\n\n${draft.body}`;

  return {
    ticketKey: draft.ticketKey,
    title: draft.title,
    body,
    blockedBy: [...new Set(draft.blockedBy)],
    acceptanceCriteriaIds: [...new Set(draft.acceptanceCriteriaIds)],
    prefixSafety: draft.prefixSafety,
    executionClass: draft.executionClass,
    labels: [...normalizedLabels],
    ...(draft.humanReason !== undefined ? { humanReason: draft.humanReason } : {}),
  };
}

function requireMapEntry<T>(
  entries: ReadonlyMap<string, T>,
  key: string,
  errorMessage: string,
): T {
  const value = entries.get(key);
  if (value === undefined) {
    throw new Error(errorMessage);
  }
  return value;
}

export function validateSplitPlan(
  plan: SplitPlanInput,
): ValidateSplitPlanResult {
  const {
    integrationBranchMode = "per_ticket_pr",
    humanQueueItems = [],
  } = plan;
  const errors: SplitValidationError[] = [];
  const validCriteriaIds = validatePlanHeader(plan, errors);
  const byKey = validateTicketDrafts(plan.tickets, errors);
  const topologicalOrder = computeTopologicalOrder(plan.tickets, byKey, errors);
  const adr0002Exceptions = validatePrefixSafetyAndPushRight(
    plan.tickets,
    byKey,
    integrationBranchMode,
    errors,
  );
  const coverageMap = validateAcceptanceCoverage(plan, validCriteriaIds, errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const normalizedTickets = topologicalOrder.map((key) =>
    normalizeTicketDraft(
      plan.specId,
      requireMapEntry(
        byKey,
        key,
        `Split plan invariant violated for spec "${plan.specId}": topologicalOrder references missing ticket key "${key}"`,
      ),
    ),
  );
  return {
    ok: true,
    manifest: {
      validated: true,
      specId: plan.specId,
      specTitle: plan.specTitle,
      integrationBranchMode,
      acceptanceCriteria: [...plan.acceptanceCriteria],
      tickets: normalizedTickets,
      humanQueueItems: [...humanQueueItems],
      topologicalOrder,
      coverageMap,
      adr0002Exceptions,
    },
  };
}

function indexManifestTickets(
  manifest: ValidatedSplitManifest,
): Map<string, NormalizedSplitTicket> {
  const ticketMap = new Map<string, NormalizedSplitTicket>();
  for (const ticket of manifest.tickets) {
    if (ticketMap.has(ticket.ticketKey)) {
      throw new Error(
        `Corrupt split manifest for spec "${manifest.specId}": manifest.tickets contains duplicate ticket key "${ticket.ticketKey}"`,
      );
    }
    ticketMap.set(ticket.ticketKey, ticket);
  }
  return ticketMap;
}

function validateOrderedManifestDependencies(
  specId: string,
  orderedTickets: readonly NormalizedSplitTicket[],
): void {
  const precedingKeys = new Set<string>();
  for (const ticket of orderedTickets) {
    for (const blockerKey of ticket.blockedBy) {
      if (!precedingKeys.has(blockerKey)) {
        throw new Error(
          `Corrupt split manifest for spec "${specId}": ticket "${ticket.ticketKey}" references unmaterialized blocker "${blockerKey}"`,
        );
      }
    }
    precedingKeys.add(ticket.ticketKey);
  }
}

function resolveOrderedManifestTickets(
  manifest: ValidatedSplitManifest,
): readonly NormalizedSplitTicket[] {
  const ticketMap = indexManifestTickets(manifest);
  const seenKeys = new Set<string>();
  const orderedTickets: NormalizedSplitTicket[] = [];

  for (const key of manifest.topologicalOrder) {
    if (seenKeys.has(key)) {
      throw new Error(
        `Corrupt split manifest for spec "${manifest.specId}": topologicalOrder contains duplicate ticket key "${key}"`,
      );
    }
    const ticket = requireMapEntry(
      ticketMap,
      key,
      `Corrupt split manifest for spec "${manifest.specId}": topologicalOrder references missing ticket key "${key}"`,
    );
    seenKeys.add(key);
    orderedTickets.push(ticket);
  }

  if (seenKeys.size !== ticketMap.size) {
    const omittedKeys = [...ticketMap.keys()].filter((key) => !seenKeys.has(key));
    throw new Error(
      `Corrupt split manifest for spec "${manifest.specId}": topologicalOrder omits ticket key(s): ${omittedKeys.join(", ")}`,
    );
  }

  validateOrderedManifestDependencies(manifest.specId, orderedTickets);
  return orderedTickets;
}

function formatUnsettledIssueWriteFailure(
  ticketKey: string,
  writeResult: Exclude<
    ExecuteExternalWriteResult<"create_issue">,
    { readonly outcome: "executed" | "reused" }
  >,
): Error {
  const detail =
    writeResult.outcome === "queued"
      ? "remote write queued without issueNumber"
      : writeResult.reason;
  return new Error(
    `Cannot materialize ticket "${ticketKey}": ${detail} (${writeResult.outcome})`,
  );
}

function unwrapSettledIssueWrite(
  ticketKey: string,
  writeResult: ExecuteExternalWriteResult<"create_issue">,
): {
  readonly outcome: "executed" | "reused";
  readonly remoteRef: CreateIssueRemoteRef;
} {
  if (writeResult.outcome === "executed" || writeResult.outcome === "reused") {
    return {
      outcome: writeResult.outcome,
      remoteRef: writeResult.remoteRef,
    };
  }
  throw formatUnsettledIssueWriteFailure(ticketKey, writeResult);
}

function formatInactiveMaterializationError(
  ticketKey: string,
  inactive: InactiveRunResult,
): Error {
  return new Error(
    `Cannot materialize ticket "${ticketKey}": ${inactive.reason} (${inactive.code})`,
  );
}

function unwrapMaterializedIssueWrite(
  ticketKey: string,
  writeResult: ExecuteExternalWriteResult<"create_issue"> | InactiveRunResult,
): {
  readonly outcome: "executed" | "reused";
  readonly remoteRef: CreateIssueRemoteRef;
} {
  if (!writeResult.active) {
    throw formatInactiveMaterializationError(ticketKey, writeResult);
  }
  return unwrapSettledIssueWrite(ticketKey, writeResult);
}

function collectManifestLabelsToEnsure(
  orderedTickets: readonly NormalizedSplitTicket[],
): readonly string[] {
  const unique = new Map<string, string>();
  for (const raw of [
    SPEC_TYPE_LABEL,
    TICKET_TYPE_LABEL,
    ...orderedTickets.flatMap((ticket) => ticket.labels),
  ]) {
    const label = raw.trim();
    const lowered = label.toLowerCase();
    if (label !== "" && !unique.has(lowered)) {
      unique.set(lowered, label);
    }
  }
  return [...unique.values()];
}

async function ensureManifestLabelsIfNeeded(
  orderedTickets: readonly NormalizedSplitTicket[],
  lease: ActiveLease,
  remote: SplitPlanRemoteAdapter,
): Promise<void> {
  const firstTicket = orderedTickets[0];
  if (firstTicket === undefined || remote.ensureLabels === undefined) {
    return;
  }
  const activeCheck = lease.checkActive();
  if (!activeCheck.active) {
    throw formatInactiveMaterializationError(firstTicket.ticketKey, activeCheck);
  }
  await remote.ensureLabels(collectManifestLabelsToEnsure(orderedTickets));
}

export async function materializeSplitPlan(
  options: MaterializeSplitPlanOptions,
): Promise<MaterializeSplitPlanResult> {
  const { holderId = "split-planner" } = options;
  const orderedTickets = resolveOrderedManifestTickets(options.manifest);
  const lease = options.controlPlane.lease(options.expectedEpoch, holderId);
  await ensureManifestLabelsIfNeeded(orderedTickets, lease, options.remote);
  const issueNumbersByKey: Record<string, number> = {};
  const issueNumberMap = new Map<string, number>();
  const materialized: MaterializedTicketRecord[] = [];

  for (const ticket of orderedTickets) {
    const blockedByIssueNumbers = ticket.blockedBy.map((blockerKey) =>
      requireMapEntry(
        issueNumberMap,
        blockerKey,
        `Corrupt split manifest for spec "${options.manifest.specId}": ticket "${ticket.ticketKey}" references unmaterialized blocker "${blockerKey}"`,
      ),
    );

    const writeResult = await lease.executeExternalWrite({
      precondition: {
        kind: "create_issue",
        specId: options.manifest.specId,
        ticketKey: ticket.ticketKey,
        title: ticket.title,
      },
      executeRemote: async (pendingIntent) => {
        const created = await options.remote.createIssue({
          specId: options.manifest.specId,
          ticketKey: ticket.ticketKey,
          title: ticket.title,
          body: ticket.body,
          labels: ticket.labels,
          blockedByIssueNumbers,
          idempotencyKey: pendingIntent.idempotencyKey,
        });
        return {
          kind: "committed",
          remoteRef: {
            kind: "create_issue",
            issueNumber: created.issueNumber,
            ...(created.url !== undefined ? { url: created.url } : {}),
          },
        };
      },
    });

    const settled = unwrapMaterializedIssueWrite(ticket.ticketKey, writeResult);
    issueNumbersByKey[ticket.ticketKey] = settled.remoteRef.issueNumber;
    issueNumberMap.set(ticket.ticketKey, settled.remoteRef.issueNumber);
    materialized.push({
      ticketKey: ticket.ticketKey,
      issueNumber: settled.remoteRef.issueNumber,
      ...(settled.remoteRef.url !== undefined
        ? { url: settled.remoteRef.url }
        : {}),
      outcome: settled.outcome,
      labels: ticket.labels,
      blockedByIssueNumbers,
    });
  }

  return {
    specId: options.manifest.specId,
    tickets: materialized,
    issueNumbersByKey,
  };
}
