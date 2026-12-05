import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PlaybookKind } from "../domain/types.ts";
import { isNonEmptyString, isPositiveSafeInt } from "../ledger/ledger.ts";
import {
  type CheckpointStore,
  CheckpointValidationError,
  hasNonEmptyStrings,
  isEnumString,
  isPlainRecord,
  withLeaseLock,
  writeJsonAtomic,
} from "../state/checkpoint.ts";

export const PLAYBOOK_KINDS: readonly PlaybookKind[] = [
  "feature",
  "bug-fix",
  "refactoring",
  "perf-issue",
  "investigation",
] as const;

const VALID_PLAYBOOK_SET = new Set<string>(PLAYBOOK_KINDS);

export type OptionalModeKind = "arena" | "hillclimb";
export type OptionalModeTrigger =
  | "high_risk"
  | "perf_optimization"
  | "divergent_design";

const VALID_OPTIONAL_MODES = new Set<string>(["arena", "hillclimb"]);
const VALID_OPTIONAL_TRIGGERS = new Set<string>([
  "high_risk",
  "perf_optimization",
  "divergent_design",
]);

export interface PlaybookChecklist {
  readonly playbook: PlaybookKind;
  readonly docPath: string;
  readonly requiresCodePr: boolean;
  readonly mandatoryStages: readonly string[];
  readonly checklistItems: readonly string[];
}

const PLAYBOOK_CHECKLISTS: Readonly<Record<PlaybookKind, PlaybookChecklist>> = {
  feature: {
    playbook: "feature",
    docPath: "playbooks/feature.md",
    requiresCodePr: true,
    mandatoryStages: [
      "research_and_interface_design",
      "tdd_vertical_slice_implementation",
      "ub_mode_quality_and_unslop",
      "blind_review_and_clean_verification",
      "sha_bound_merge_gate",
    ],
    checklistItems: [
      "Produce shared research notes and interface boundaries before writing production code",
      "Follow TDD red -> green vertical slices with boundary validation and pure core logic",
      "Run available ub-mode quality tools (or degrade cleanly to principle checks) and complete unslop + redundant comment cleanup",
      "Pass parallel blind Review and clean-checkout Verification pinned to exact headSha before Merge Gate",
    ],
  },
  "bug-fix": {
    playbook: "bug-fix",
    docPath: "playbooks/bug-fix.md",
    requiresCodePr: true,
    mandatoryStages: [
      "root_cause_research_and_reproducer",
      "failing_regression_test_and_root_fix",
      "ub_mode_quality_and_unslop",
      "blind_review_and_clean_verification",
      "sha_bound_merge_gate",
    ],
    checklistItems: [
      "Capture a deterministic failing reproducer before changing production code",
      "Fix the root cause rather than adding a symptom-hiding guard",
      "Keep regression test pinning the failure mode and complete unslop + redundant comment cleanup",
      "Pass parallel blind Review and clean-checkout Verification pinned to exact headSha before Merge Gate",
    ],
  },
  refactoring: {
    playbook: "refactoring",
    docPath: "playbooks/refactoring.md",
    requiresCodePr: true,
    mandatoryStages: [
      "behavior_pinning_research",
      "structural_refactor_with_behavior_lock",
      "ub_mode_quality_and_unslop",
      "blind_review_and_clean_verification",
      "sha_bound_merge_gate",
    ],
    checklistItems: [
      "Pin existing externally observable behavior with tests before altering structure",
      "Deliver structural simplification without behavior drift or scope creep",
      "Verify complexity/duplication/mutation improvements (or principle checks) and complete unslop cleanup",
      "Pass parallel blind Review and clean-checkout Verification pinned to exact headSha before Merge Gate",
    ],
  },
  "perf-issue": {
    playbook: "perf-issue",
    docPath: "playbooks/perf-issue.md",
    requiresCodePr: true,
    mandatoryStages: [
      "baseline_profiling_and_metric_capture",
      "targeted_optimization_and_benchmark",
      "ub_mode_quality_and_unslop",
      "blind_review_and_clean_verification",
      "sha_bound_merge_gate",
    ],
    checklistItems: [
      "Establish baseline measurement and identify the primary bottleneck with reproducible evidence",
      "Apply targeted optimization preserving full behavioral correctness",
      "Record post-change quantitative improvement and complete unslop + redundant comment cleanup",
      "Pass parallel blind Review and clean-checkout Verification pinned to exact headSha before Merge Gate",
    ],
  },
  investigation: {
    playbook: "investigation",
    docPath: "playbooks/investigation.md",
    requiresCodePr: false,
    mandatoryStages: [
      "scoping_and_primary_source_research",
      "verifiable_artifact_synthesis",
      "independent_evidence_verification",
      "artifact_backed_closure_or_pr",
    ],
    checklistItems: [
      "Define explicit investigation questions, scope, and verifiable acceptance criteria",
      "Collect reproducible evidence, measurements, and primary-source citations in persistent research artifacts",
      "Map every acceptance criterion to verifiable research artifacts checked by Verifier",
      "Close non-code investigation tickets directly on verified evidence without forcing an empty PR",
    ],
  },
};

const LABEL_CLASSIFICATION_RULES: readonly (readonly [
  PlaybookKind,
  readonly string[],
])[] = [
  ["investigation", ["investigation", "research", "spike"]],
  ["perf-issue", ["perf-issue", "perf", "performance"]],
  ["refactoring", ["refactoring", "refactor"]],
  ["bug-fix", ["bug-fix", "bug", "defect", "regression"]],
  ["feature", ["feature", "enhancement"]],
];

const TEXT_CLASSIFICATION_RULES: readonly (readonly [PlaybookKind, RegExp])[] = [
  ["investigation", /\b(investigat\w*|research|spike|root cause analysis|rca)\b/i],
  ["perf-issue", /\b(perf|performance|latency|throughput|benchmark|optimi[sz]\w*)\b/i],
  ["refactoring", /\b(refactor\w*|restructur\w*|deduplicat\w*)\b/i],
  ["bug-fix", /\b(bug|crash|regression|defect|broken|fix)\b/i],
];

export interface OptionalModeBudgetCap {
  readonly maxIterations: number;
  readonly maxSubagentSpawns: number;
  readonly maxWallClockMs: number;
}

export interface OptionalModeRequest {
  readonly mode: OptionalModeKind;
  readonly triggers?: readonly OptionalModeTrigger[];
  readonly quantitativeMetric?: string;
  readonly stopCondition?: string;
  readonly budgetCap?: OptionalModeBudgetCap;
}

export type OptionalModeGateResult =
  | {
      readonly enabled: false;
      readonly mode: OptionalModeKind | "none";
      readonly missingRequirements: readonly string[];
      readonly reason: string;
    }
  | {
      readonly enabled: true;
      readonly mode: OptionalModeKind;
      readonly triggers: readonly OptionalModeTrigger[];
      readonly quantitativeMetric: string;
      readonly stopCondition: string;
      readonly budgetCap: OptionalModeBudgetCap;
      readonly reason: string;
    };

export interface TicketRoutingInput {
  readonly ticketId: string;
  readonly title: string;
  readonly body: string;
  readonly labels?: readonly string[];
  readonly explicitPlaybook?: PlaybookKind;
  readonly nonCodeInvestigation?: boolean;
  readonly optionalModeRequest?: OptionalModeRequest;
}

export interface PersistedPlaybookDecision {
  readonly runId: string;
  readonly ticketId: string;
  readonly playbook: PlaybookKind;
  readonly routingReason: string;
  readonly nonCodeInvestigation: boolean;
  readonly checklist: PlaybookChecklist;
  readonly optionalMode: OptionalModeGateResult;
  readonly lockedAt: string;
  readonly lockedAtEpoch: number;
}

export interface PlaybookRouteStoreDocument {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly routes: Readonly<Record<string, PersistedPlaybookDecision>>;
}

export interface RouteTicketPlaybookOptions {
  readonly store: CheckpointStore;
  readonly expectedEpoch: number;
  readonly ticket: TicketRoutingInput;
  readonly holderId?: string;
}

export type RouteTicketPlaybookRejectionCode =
  | "invalid_input"
  | "playbook_drift_rejected";

export type RouteTicketPlaybookResult =
  | {
      readonly ok: true;
      readonly locked: true;
      readonly idempotent: boolean;
      readonly decision: PersistedPlaybookDecision;
    }
  | {
      readonly ok: false;
      readonly code: RouteTicketPlaybookRejectionCode;
      readonly reason: string;
      readonly lockedDecision?: PersistedPlaybookDecision;
      readonly attemptedPlaybook?: PlaybookKind;
    };

export interface InvestigationArtifactEvidence {
  readonly id: string;
  readonly path: string;
  readonly summary: string;
  readonly verifiableRefs: readonly string[];
}

export interface InvestigationClosureInput {
  readonly ticketId: string;
  readonly playbook: PlaybookKind;
  readonly hasCodeChanges: boolean;
  readonly acceptanceCriteria: readonly string[];
  readonly artifacts: readonly InvestigationArtifactEvidence[];
  readonly evidenceMapping: Readonly<Record<string, readonly string[]>>;
  readonly verifierApproved: boolean;
  readonly verifyArtifactExists?: (artifactPath: string) => boolean;
}

export type InvestigationClosureRejectionCode =
  | "not_investigation_playbook"
  | "code_changes_require_pr"
  | "invalid_research_artifact"
  | "missing_research_artifact"
  | "unverified_acceptance_criteria"
  | "acceptance_not_verified";

export type InvestigationClosureResult =
  | {
      readonly ok: true;
      readonly canCloseWithoutPr: true;
      readonly prRequired: false;
      readonly ticketId: string;
      readonly verifiedArtifactIds: readonly string[];
      readonly verifiedCriteriaCount: number;
      readonly summary: string;
    }
  | {
      readonly ok: false;
      readonly canCloseWithoutPr: false;
      readonly code: InvestigationClosureRejectionCode;
      readonly reason: string;
    };

export class PlaybookRouterValidationError extends CheckpointValidationError {
  override readonly name = "PlaybookRouterValidationError";

  constructor(path: string, reason: string) {
    super(path, reason, "playbook route store");
  }
}

export function getPlaybookChecklist(playbook: PlaybookKind): PlaybookChecklist {
  if (!VALID_PLAYBOOK_SET.has(playbook)) {
    throw new PlaybookRouterValidationError(
      playbook,
      `Unknown playbook "${String(playbook)}"`,
    );
  }
  const template = PLAYBOOK_CHECKLISTS[playbook];
  return {
    ...template,
    mandatoryStages: [...template.mandatoryStages],
    checklistItems: [...template.checklistItems],
  };
}

function isValidBudgetCap(cap: unknown): cap is OptionalModeBudgetCap {
  if (!isPlainRecord(cap)) {
    return false;
  }
  return (
    isPositiveSafeInt(cap.maxIterations) &&
    isPositiveSafeInt(cap.maxSubagentSpawns) &&
    isPositiveSafeInt(cap.maxWallClockMs)
  );
}

function collectValidTriggers(
  triggers: readonly OptionalModeTrigger[] | undefined,
): readonly OptionalModeTrigger[] {
  if (!Array.isArray(triggers)) {
    return [];
  }
  return [...new Set(triggers.filter((entry) => VALID_OPTIONAL_TRIGGERS.has(entry)))];
}

interface ValidatedOptionalModeGuards {
  readonly triggers: readonly OptionalModeTrigger[];
  readonly quantitativeMetric: string;
  readonly stopCondition: string;
  readonly budgetCap: OptionalModeBudgetCap;
}

function collectMissingOptionalModeGuardNames(
  hasTrigger: boolean,
  hasMetric: boolean,
  hasStop: boolean,
  hasBudget: boolean,
): readonly string[] {
  const missing: string[] = [];
  if (!hasTrigger) missing.push("explicit_trigger");
  if (!hasMetric) missing.push("quantitative_metric");
  if (!hasStop) missing.push("stop_condition");
  if (!hasBudget) missing.push("budget_cap");
  return missing;
}

function extractOptionalModeGuards(
  request: OptionalModeRequest,
):
  | { readonly ok: true; readonly guards: ValidatedOptionalModeGuards }
  | { readonly ok: false; readonly missing: readonly string[] } {
  const triggers = collectValidTriggers(request.triggers);
  const quantitativeMetric = isNonEmptyString(request.quantitativeMetric)
    ? request.quantitativeMetric
    : undefined;
  const stopCondition = isNonEmptyString(request.stopCondition)
    ? request.stopCondition
    : undefined;
  const budgetCap = isValidBudgetCap(request.budgetCap)
    ? request.budgetCap
    : undefined;
  if (
    triggers.length > 0 &&
    quantitativeMetric !== undefined &&
    stopCondition !== undefined &&
    budgetCap !== undefined
  ) {
    return {
      ok: true,
      guards: {
        triggers,
        quantitativeMetric,
        stopCondition,
        budgetCap: { ...budgetCap },
      },
    };
  }
  return {
    ok: false,
    missing: collectMissingOptionalModeGuardNames(
      triggers.length > 0,
      quantitativeMetric !== undefined,
      stopCondition !== undefined,
      budgetCap !== undefined,
    ),
  };
}

export function evaluateOptionalModeGate(
  request?: OptionalModeRequest,
): OptionalModeGateResult {
  if (request === undefined) {
    return {
      enabled: false,
      mode: "none",
      missingRequirements: [],
      reason: "Optional modes (arena/hillclimb) are disabled by default",
    };
  }
  if (!VALID_OPTIONAL_MODES.has(request.mode)) {
    return {
      enabled: false,
      mode: "none",
      missingRequirements: ["valid_mode"],
      reason: `Unsupported optional mode "${String(request.mode)}"`,
    };
  }

  const guardCheck = extractOptionalModeGuards(request);
  if (!guardCheck.ok) {
    return {
      enabled: false,
      mode: request.mode,
      missingRequirements: guardCheck.missing,
      reason: `Optional mode "${request.mode}" remains OFF because required guards are missing: ${guardCheck.missing.join(", ")}`,
    };
  }

  const { guards } = guardCheck;
  return {
    enabled: true,
    mode: request.mode,
    triggers: guards.triggers,
    quantitativeMetric: guards.quantitativeMetric,
    stopCondition: guards.stopCondition,
    budgetCap: guards.budgetCap,
    reason: `Optional mode "${request.mode}" enabled with metric "${guards.quantitativeMetric}" and explicit stop/budget guards`,
  };
}

function resolveRoutesFilePath(store: CheckpointStore): string {
  return join(store.paths.runDir, "playbook-routes.json");
}

function isNonEmptyArrayOfNonEmptyStrings(
  value: unknown,
): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => isNonEmptyString(entry))
  );
}

function isValidPlaybookChecklist(
  raw: unknown,
  expectedPlaybook: string,
): boolean {
  return (
    isPlainRecord(raw) &&
    raw.playbook === expectedPlaybook &&
    isNonEmptyString(raw.docPath) &&
    typeof raw.requiresCodePr === "boolean" &&
    isNonEmptyArrayOfNonEmptyStrings(raw.mandatoryStages) &&
    isNonEmptyArrayOfNonEmptyStrings(raw.checklistItems)
  );
}

function isValidDisabledOptionalMode(raw: Record<string, unknown>): boolean {
  const validMode =
    raw.mode === "none" || isEnumString(raw.mode, VALID_OPTIONAL_MODES);
  return (
    validMode &&
    Array.isArray(raw.missingRequirements) &&
    raw.missingRequirements.every((item) => isNonEmptyString(item))
  );
}

function isValidEnabledOptionalMode(raw: Record<string, unknown>): boolean {
  return (
    isEnumString(raw.mode, VALID_OPTIONAL_MODES) &&
    Array.isArray(raw.triggers) &&
    raw.triggers.length > 0 &&
    raw.triggers.every((entry) => isEnumString(entry, VALID_OPTIONAL_TRIGGERS)) &&
    hasNonEmptyStrings(raw, ["quantitativeMetric", "stopCondition"]) &&
    isValidBudgetCap(raw.budgetCap)
  );
}

function isValidOptionalModeGateResult(raw: unknown): boolean {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.reason)) {
    return false;
  }
  if (raw.enabled === false) {
    return isValidDisabledOptionalMode(raw);
  }
  return raw.enabled === true && isValidEnabledOptionalMode(raw);
}

function isValidPersistedPlaybookDecision(
  raw: unknown,
  expectedRunId: string,
  expectedTicketId: string,
): boolean {
  return (
    isPlainRecord(raw) &&
    raw.runId === expectedRunId &&
    raw.ticketId === expectedTicketId &&
    isEnumString(raw.playbook, VALID_PLAYBOOK_SET) &&
    hasNonEmptyStrings(raw, ["routingReason", "lockedAt"]) &&
    typeof raw.nonCodeInvestigation === "boolean" &&
    isPositiveSafeInt(raw.lockedAtEpoch) &&
    isValidPlaybookChecklist(raw.checklist, raw.playbook) &&
    isValidOptionalModeGateResult(raw.optionalMode)
  );
}

function isPlaybookRouteStoreDocument(
  raw: unknown,
  expectedRunId: string,
): raw is PlaybookRouteStoreDocument {
  if (
    !isPlainRecord(raw) ||
    raw.schemaVersion !== 1 ||
    raw.runId !== expectedRunId ||
    !isPlainRecord(raw.routes)
  ) {
    return false;
  }
  return Object.entries(raw.routes).every(([ticketId, entry]) =>
    isValidPersistedPlaybookDecision(entry, expectedRunId, ticketId),
  );
}

function isEnoentError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function readPlaybookRoutesText(routesPath: string): string | undefined {
  try {
    return readFileSync(routesPath, "utf8");
  } catch (error) {
    if (isEnoentError(error)) {
      return undefined;
    }
    throw error;
  }
}

function parsePlaybookRoutesJson(content: string, routesPath: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new PlaybookRouterValidationError(
        routesPath,
        "malformed JSON in playbook routes file",
      );
    }
    throw error;
  }
}

export function loadPersistedPlaybookRoutes(
  store: CheckpointStore,
): PlaybookRouteStoreDocument {
  const routesPath = resolveRoutesFilePath(store);
  const content = readPlaybookRoutesText(routesPath);
  if (content === undefined) {
    return {
      schemaVersion: 1,
      runId: store.paths.runId,
      routes: {},
    };
  }
  const raw = parsePlaybookRoutesJson(content, routesPath);
  if (!isPlaybookRouteStoreDocument(raw, store.paths.runId)) {
    throw new PlaybookRouterValidationError(
      routesPath,
      "playbook route store must have schemaVersion 1, matching runId, and valid routes record",
    );
  }
  return raw;
}

function classifyByLabels(
  labels: readonly string[] | undefined,
): PlaybookKind | undefined {
  if (!labels) {
    return undefined;
  }
  const normalized = new Set(labels.map((label) => label.trim().toLowerCase()));
  for (const [playbook, synonyms] of LABEL_CLASSIFICATION_RULES) {
    if (synonyms.some((tag) => normalized.has(tag))) {
      return playbook;
    }
  }
  return undefined;
}

function classifyByText(text: string): PlaybookKind {
  for (const [playbook, pattern] of TEXT_CLASSIFICATION_RULES) {
    if (pattern.test(text)) {
      return playbook;
    }
  }
  return "feature";
}

function classifyTicketPlaybook(ticket: TicketRoutingInput): {
  readonly playbook: PlaybookKind;
  readonly routingReason: string;
} {
  if (ticket.explicitPlaybook !== undefined) {
    return {
      playbook: ticket.explicitPlaybook,
      routingReason: `explicit_playbook:${ticket.explicitPlaybook}`,
    };
  }
  const fromLabels = classifyByLabels(ticket.labels);
  if (fromLabels !== undefined) {
    return {
      playbook: fromLabels,
      routingReason: `label_match:${fromLabels}`,
    };
  }
  const fromText = classifyByText(`${ticket.title}\n${ticket.body}`);
  return {
    playbook: fromText,
    routingReason: `keyword_classification:${fromText}`,
  };
}

function validateTicketRoutingInput(
  ticket: TicketRoutingInput,
): string | undefined {
  if (!isNonEmptyString(ticket.ticketId) || !isNonEmptyString(ticket.title)) {
    return "ticketId and title must be non-empty strings";
  }
  if (
    ticket.explicitPlaybook !== undefined &&
    !VALID_PLAYBOOK_SET.has(ticket.explicitPlaybook)
  ) {
    return `explicitPlaybook "${String(ticket.explicitPlaybook)}" is not a supported Playbook`;
  }
  return undefined;
}

export function routeTicketPlaybook(
  options: RouteTicketPlaybookOptions,
): RouteTicketPlaybookResult {
  const inputError = validateTicketRoutingInput(options.ticket);
  if (inputError !== undefined) {
    return { ok: false, code: "invalid_input", reason: inputError };
  }

  return withLeaseLock(
    options.store,
    options.expectedEpoch,
    () => {
      const storeDoc = loadPersistedPlaybookRoutes(options.store);
      const existing = storeDoc.routes[options.ticket.ticketId];
      if (existing !== undefined) {
        if (
          options.ticket.explicitPlaybook !== undefined &&
          options.ticket.explicitPlaybook !== existing.playbook
        ) {
          return {
            ok: false,
            code: "playbook_drift_rejected",
            reason: `Ticket "${options.ticket.ticketId}" is locked to playbook "${existing.playbook}" and cannot switch to "${options.ticket.explicitPlaybook}" mid-ticket`,
            lockedDecision: existing,
            attemptedPlaybook: options.ticket.explicitPlaybook,
          };
        }
        return {
          ok: true,
          locked: true,
          idempotent: true,
          decision: existing,
        };
      }

      const classified = classifyTicketPlaybook(options.ticket);
      const decision: PersistedPlaybookDecision = {
        runId: options.store.paths.runId,
        ticketId: options.ticket.ticketId,
        playbook: classified.playbook,
        routingReason: classified.routingReason,
        nonCodeInvestigation:
          classified.playbook === "investigation" &&
          options.ticket.nonCodeInvestigation === true,
        checklist: getPlaybookChecklist(classified.playbook),
        optionalMode: evaluateOptionalModeGate(
          options.ticket.optionalModeRequest,
        ),
        lockedAt: options.store.now(),
        lockedAtEpoch: options.expectedEpoch,
      };

      const nextDoc: PlaybookRouteStoreDocument = {
        ...storeDoc,
        routes: {
          ...storeDoc.routes,
          [options.ticket.ticketId]: decision,
        },
      };
      writeJsonAtomic(
        resolveRoutesFilePath(options.store),
        nextDoc,
        options.store.atomicWriteOptions,
      );

      return {
        ok: true,
        locked: true,
        idempotent: false,
        decision,
      };
    },
    options.holderId,
  );
}

function rejectInvestigation(
  code: InvestigationClosureRejectionCode,
  reason: string,
): InvestigationClosureResult {
  return { ok: false, canCloseWithoutPr: false, code, reason };
}

function isValidResearchArtifact(artifact: InvestigationArtifactEvidence): boolean {
  return (
    isNonEmptyString(artifact.id) &&
    isNonEmptyString(artifact.path) &&
    isNonEmptyString(artifact.summary) &&
    isNonEmptyArrayOfNonEmptyStrings(artifact.verifiableRefs)
  );
}

function validateArtifacts(
  artifacts: readonly InvestigationArtifactEvidence[],
  verifyArtifactExists?: (artifactPath: string) => boolean,
):
  | { readonly ok: true; readonly verifiedIds: readonly string[] }
  | { readonly ok: false; readonly rejection: InvestigationClosureResult } {
  if (artifacts.length === 0) {
    return {
      ok: false,
      rejection: rejectInvestigation(
        "invalid_research_artifact",
        "Investigation closure requires at least one verifiable research artifact",
      ),
    };
  }
  const seenIds = new Set<string>();
  const verifiedIds: string[] = [];
  for (const artifact of artifacts) {
    if (!isValidResearchArtifact(artifact) || seenIds.has(artifact.id)) {
      return {
        ok: false,
        rejection: rejectInvestigation(
          "invalid_research_artifact",
          `Research artifact "${artifact.id}" must have unique id, path, summary, and non-empty verifiableRefs`,
        ),
      };
    }
    if (verifyArtifactExists !== undefined && !verifyArtifactExists(artifact.path)) {
      return {
        ok: false,
        rejection: rejectInvestigation(
          "missing_research_artifact",
          `Research artifact "${artifact.id}" does not exist at "${artifact.path}"`,
        ),
      };
    }
    seenIds.add(artifact.id);
    verifiedIds.push(artifact.id);
  }
  return { ok: true, verifiedIds };
}

function findUnmappedCriteria(
  criteria: readonly string[],
  evidenceMapping: Readonly<Record<string, readonly string[]>>,
  validArtifactIds: ReadonlySet<string>,
): readonly string[] {
  return criteria.filter((criterion) => {
    const mapped = evidenceMapping[criterion];
    return (
      !Array.isArray(mapped) ||
      mapped.length === 0 ||
      !mapped.every((artifactId) => validArtifactIds.has(artifactId))
    );
  });
}

export function validateInvestigationClosure(
  input: InvestigationClosureInput,
): InvestigationClosureResult {
  if (input.playbook !== "investigation") {
    return rejectInvestigation(
      "not_investigation_playbook",
      `Ticket "${input.ticketId}" uses playbook "${input.playbook}"; PR-less closure applies only to "investigation" tickets`,
    );
  }
  if (input.hasCodeChanges) {
    return rejectInvestigation(
      "code_changes_require_pr",
      `Investigation ticket "${input.ticketId}" contains code changes and must land via PR + Merge Gate`,
    );
  }
  const artifactCheck = validateArtifacts(
    input.artifacts,
    input.verifyArtifactExists,
  );
  if (!artifactCheck.ok) {
    return artifactCheck.rejection;
  }
  if (
    input.acceptanceCriteria.length === 0 ||
    input.acceptanceCriteria.some((c) => !isNonEmptyString(c))
  ) {
    return rejectInvestigation(
      "unverified_acceptance_criteria",
      "Investigation closure requires non-empty acceptanceCriteria",
    );
  }
  const validIdSet = new Set(artifactCheck.verifiedIds);
  const missingCriteria = findUnmappedCriteria(
    input.acceptanceCriteria,
    input.evidenceMapping,
    validIdSet,
  );
  if (missingCriteria.length > 0) {
    return rejectInvestigation(
      "unverified_acceptance_criteria",
      `Unmapped acceptance criteria: ${missingCriteria.join(", ")}`,
    );
  }
  if (!input.verifierApproved) {
    return rejectInvestigation(
      "acceptance_not_verified",
      "Independent acceptance verification of research evidence is required before closing without PR",
    );
  }
  return {
    ok: true,
    canCloseWithoutPr: true,
    prRequired: false,
    ticketId: input.ticketId,
    verifiedArtifactIds: artifactCheck.verifiedIds,
    verifiedCriteriaCount: input.acceptanceCriteria.length,
    summary: `Investigation ticket "${input.ticketId}" verified with ${artifactCheck.verifiedIds.length} artifact(s) across ${input.acceptanceCriteria.length} criterion/criteria; closing cleanly without empty PR`,
  };
}
