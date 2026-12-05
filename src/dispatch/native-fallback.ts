import {
  type AuditDigest,
  formatAuditDigestMarkdown,
  type HumanQueueItem,
  redactAuditDigest,
  redactDegradedAuditSection,
  redactHumanQueueItem,
  redactRoutedCandidatePr,
} from "../audit/digest.ts";
import type { RoleName } from "../domain/types.ts";
import { isNonEmptyString, isPositiveSafeInt } from "../ledger/ledger.ts";
import {
  redactSensitiveText,
  redactStringList,
} from "../ledger/redaction.ts";
import {
  buildRoleEnv,
  type DispatchTaskTag,
  formatDispatchTaskTag,
} from "./herdr-patmat.ts";

export const TRANSPORT_MODES = ["herdr-patmat", "host-native-subagent"] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];

export const NATIVE_HOST_KINDS = [
  "claude-code",
  "cursor",
  "agent-skills",
  "generic",
] as const;
export type NativeHostKind = (typeof NATIVE_HOST_KINDS)[number];
export type FallbackHostKind = NativeHostKind;

export const CAPABILITY_KEYS = [
  "crossVendorBlindReview",
  "readOnlySandbox",
  "paneHardExhaustionTakeover",
  "independentProcessCancel",
  "worktreeIsolation",
] as const;
export type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

export const AUTO_MERGE_REQUIRED_CAPABILITIES = [
  "crossVendorBlindReview",
  "paneHardExhaustionTakeover",
  "independentProcessCancel",
] as const;
export type AutoMergeRequiredCapability =
  (typeof AUTO_MERGE_REQUIRED_CAPABILITIES)[number];

export type RequestedLandingMode = "full_auto" | "candidate_pr_only";

export class NativeFallbackValidationError extends Error {
  override readonly name = "NativeFallbackValidationError";

  constructor(message: string) {
    super(message);
  }
}

export interface DetectTransportModeInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forcedMode?: TransportMode;
  readonly explicitHost?: NativeHostKind;
}

export type TransportModeDetection =
  | {
      readonly mode: "herdr-patmat";
      readonly degraded: false;
      readonly host: "herdr";
      readonly reason: string;
    }
  | {
      readonly mode: "host-native-subagent";
      readonly degraded: true;
      readonly host: NativeHostKind;
      readonly reason: string;
    };

export interface TransportCapabilityMatrix {
  readonly crossVendorBlindReview: boolean;
  readonly readOnlySandbox: boolean;
  readonly paneHardExhaustionTakeover: boolean;
  readonly independentProcessCancel: boolean;
  readonly worktreeIsolation: boolean;
}

export type CapabilityOverrides = Readonly<Partial<TransportCapabilityMatrix>>;

export interface TransportCapabilityContext {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly forcedMode?: TransportMode;
  readonly explicitHost?: FallbackHostKind;
  readonly capabilityOverrides?: CapabilityOverrides;
}

export interface BuildCapabilityMatrixInput {
  readonly transport: TransportModeDetection;
  readonly overrides?: CapabilityOverrides;
}

interface CapabilityMatrixDeclarationBase {
  readonly capabilities: TransportCapabilityMatrix;
  readonly missingCapabilities: readonly CapabilityKey[];
  readonly missingAutoMergePrerequisites: readonly AutoMergeRequiredCapability[];
  readonly startupGateMarkdown: string;
}

export type CapabilityMatrixDeclaration =
  | (CapabilityMatrixDeclarationBase & {
      readonly transportMode: "herdr-patmat";
      readonly host: "herdr";
      readonly degraded: false;
    })
  | (CapabilityMatrixDeclarationBase & {
      readonly transportMode: "host-native-subagent";
      readonly host: NativeHostKind;
      readonly degraded: true;
    });

export interface EvaluateAutoMergeEligibilityInput {
  readonly matrix: CapabilityMatrixDeclaration;
  readonly requestedMode: RequestedLandingMode;
}

export type AutoMergeEligibilityDecision =
  | {
      readonly allowed: true;
      readonly requestedMode: RequestedLandingMode;
      readonly effectiveLandingMode: RequestedLandingMode;
      readonly autoMergeLockedOut: false;
      readonly routeVerifiedPrToHumanQueue: boolean;
      readonly missingPrerequisites: readonly [];
      readonly reason: string;
    }
  | {
      readonly allowed: false;
      readonly requestedMode: RequestedLandingMode;
      readonly effectiveLandingMode: "candidate_pr_only";
      readonly autoMergeLockedOut: true;
      readonly routeVerifiedPrToHumanQueue: true;
      readonly missingPrerequisites: readonly AutoMergeRequiredCapability[];
      readonly reason: string;
    };

export interface VerifiedCandidatePrInput {
  readonly ticketId: string;
  readonly title: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly blockedTicketIds?: readonly string[];
}

export interface RouteCandidatePrInput {
  readonly matrix: CapabilityMatrixDeclaration;
  readonly requestedMode: RequestedLandingMode;
  readonly pr: VerifiedCandidatePrInput;
}

export type CandidatePrLandingDecision =
  | {
      readonly action: "allow_auto_merge";
      readonly landingMode: "full_auto";
      readonly prNumber: number;
      readonly headSha: string;
      readonly eligibility: AutoMergeEligibilityDecision;
    }
  | {
      readonly action: "route_to_human_queue";
      readonly landingMode: "candidate_pr_only";
      readonly prNumber: number;
      readonly headSha: string;
      readonly eligibility: AutoMergeEligibilityDecision;
      readonly humanQueueItem: HumanQueueItem;
    };

export interface NativeSubagentRequest {
  readonly host: NativeHostKind;
  readonly role: RoleName;
  readonly model: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly taskTag: DispatchTaskTag;
  readonly formattedTag: string;
  readonly readOnlyRequested: boolean;
  readonly readOnlyEnforced: boolean;
  readonly gitHubWriteTokensStripped: boolean;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export interface NativeSubagentRunOutput {
  readonly ok: boolean;
  readonly output?: string;
  readonly error?: string;
  readonly timedOut?: boolean;
}

export interface NativeSubagentRunner {
  invoke(
    request: NativeSubagentRequest,
  ): Promise<NativeSubagentRunOutput> | NativeSubagentRunOutput;
}

export interface DispatchNativeSubagentInput {
  readonly matrix: CapabilityMatrixDeclaration;
  readonly role: RoleName;
  readonly model: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly taskTag: DispatchTaskTag;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
  readonly runner: NativeSubagentRunner;
}

export type DispatchNativeSubagentResult =
  | {
      readonly ok: true;
      readonly status: "completed";
      readonly host: NativeHostKind;
      readonly taskTag: DispatchTaskTag;
      readonly formattedTag: string;
      readonly request: NativeSubagentRequest;
      readonly output: string;
    }
  | {
      readonly ok: false;
      readonly status:
        | "invalid_timeout"
        | "invocation_failed"
        | "timeout"
        | "execution_failed";
      readonly host: NativeHostKind;
      readonly taskTag: DispatchTaskTag;
      readonly formattedTag: string;
      readonly reason: string;
      readonly independentCancelAvailable: boolean;
    };

export interface RoutedCandidatePrSummary {
  readonly ticketId: string;
  readonly prNumber: number;
  readonly headSha: string;
}

export interface DegradedAuditSectionInput {
  readonly matrix: CapabilityMatrixDeclaration;
  readonly eligibility: AutoMergeEligibilityDecision;
  readonly candidatePrsRoutedToHumanQueue?: readonly RoutedCandidatePrSummary[];
  readonly notes?: readonly string[];
}

export interface DegradedAuditSection {
  readonly degraded: boolean;
  readonly transportMode: TransportMode;
  readonly host: TransportModeDetection["host"];
  readonly effectiveLandingMode: RequestedLandingMode;
  readonly autoMergeRefused: boolean;
  readonly missingCapabilities: readonly CapabilityKey[];
  readonly missingAutoMergePrerequisites: readonly AutoMergeRequiredCapability[];
  readonly humanQueueRoutingReason: string;
  readonly candidatePrsRouted: readonly RoutedCandidatePrSummary[];
  readonly notes: readonly string[];
  readonly markdown: string;
}

export interface AuditDigestWithDegradation {
  readonly digest: AuditDigest;
  readonly degradation: DegradedAuditSection;
  readonly markdown: string;
}

const VALID_TRANSPORT_MODES = new Set<string>(TRANSPORT_MODES);
const VALID_NATIVE_HOSTS = new Set<string>(NATIVE_HOST_KINDS);

const DEFAULT_CAPABILITIES_BY_HOST: Readonly<
  Record<TransportModeDetection["host"], TransportCapabilityMatrix>
> = {
  herdr: {
    crossVendorBlindReview: true,
    readOnlySandbox: true,
    paneHardExhaustionTakeover: true,
    independentProcessCancel: true,
    worktreeIsolation: true,
  },
  "claude-code": {
    crossVendorBlindReview: false,
    readOnlySandbox: true,
    paneHardExhaustionTakeover: false,
    independentProcessCancel: false,
    worktreeIsolation: true,
  },
  cursor: {
    crossVendorBlindReview: false,
    readOnlySandbox: true,
    paneHardExhaustionTakeover: false,
    independentProcessCancel: false,
    worktreeIsolation: true,
  },
  "agent-skills": {
    crossVendorBlindReview: false,
    readOnlySandbox: false,
    paneHardExhaustionTakeover: false,
    independentProcessCancel: false,
    worktreeIsolation: false,
  },
  generic: {
    crossVendorBlindReview: false,
    readOnlySandbox: false,
    paneHardExhaustionTakeover: false,
    independentProcessCancel: false,
    worktreeIsolation: false,
  },
};

function hasTruthyEnv(
  env: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
): boolean {
  return keys.some((key) => isNonEmptyString(env[key]));
}

function inferNativeHostFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): NativeHostKind {
  if (hasTruthyEnv(env, ["CLAUDECODE", "CLAUDE_CODE"])) {
    return "claude-code";
  }
  if (hasTruthyEnv(env, ["CURSOR_AGENT", "CURSOR_TRACE_ID"])) {
    return "cursor";
  }
  if (hasTruthyEnv(env, ["AGENT_SKILLS_HOST"])) {
    return "agent-skills";
  }
  return "generic";
}

function resolveNativeHost(input: DetectTransportModeInput): NativeHostKind {
  return input.explicitHost !== undefined
    ? input.explicitHost
    : inferNativeHostFromEnv(input.env);
}

function assertDetectionInputs(input: DetectTransportModeInput): void {
  if (
    input.forcedMode !== undefined &&
    !VALID_TRANSPORT_MODES.has(input.forcedMode)
  ) {
    throw new NativeFallbackValidationError(
      `Unsupported forcedMode "${String(input.forcedMode)}"`,
    );
  }
  if (
    input.explicitHost !== undefined &&
    !VALID_NATIVE_HOSTS.has(input.explicitHost)
  ) {
    throw new NativeFallbackValidationError(
      `Unsupported explicitHost "${String(input.explicitHost)}"`,
    );
  }
}

export function detectTransportMode(
  input: DetectTransportModeInput,
): TransportModeDetection {
  assertDetectionInputs(input);
  const inHerdr = input.env.HERDR_ENV === "1";

  if (input.forcedMode === "host-native-subagent") {
    const host = resolveNativeHost(input);
    return {
      mode: "host-native-subagent",
      degraded: true,
      host,
      reason: `Host-native subagent transport explicitly selected (host=${host}).`,
    };
  }

  if (input.forcedMode === "herdr-patmat" && !inHerdr) {
    throw new NativeFallbackValidationError(
      'Cannot force herdr-patmat transport outside Herdr (HERDR_ENV !== "1").',
    );
  }

  if (inHerdr) {
    return {
      mode: "herdr-patmat",
      degraded: false,
      host: "herdr",
      reason: "HERDR_ENV=1 detected; using first-class Herdr + patmat transport.",
    };
  }

  const host = resolveNativeHost(input);
  return {
    mode: "host-native-subagent",
    degraded: true,
    host,
    reason: `HERDR_ENV !== "1"; automatically switched to host-native subagent fallback (host=${host}).`,
  };
}

function renderStartupGateCapabilityMarkdown(
  transport: TransportModeDetection,
  capabilities: TransportCapabilityMatrix,
  missingPrerequisites: readonly AutoMergeRequiredCapability[],
): string {
  const rows = CAPABILITY_KEYS.map(
    (key) => `| \`${key}\` | ${capabilities[key] ? "supported" : "MISSING"} |`,
  );
  const landingNote =
    missingPrerequisites.length > 0
      ? `Unattended auto-merge is LOCKED OUT (missing: ${missingPrerequisites.join(", ")}); landing mode is forced to \`candidate_pr_only\` -> Human Queue.`
      : "All unattended auto-merge prerequisites are satisfied.";

  return [
    "## Startup Gate Capability Matrix",
    "",
    `- Transport Mode: \`${transport.mode}\``,
    `- Host: \`${transport.host}\``,
    `- Degraded: ${transport.degraded ? "yes" : "no"}`,
    `- Landing Policy: ${landingNote}`,
    "",
    "| Capability | Status |",
    "| --- | --- |",
    ...rows,
  ].join("\n");
}

export function buildCapabilityMatrix(
  input: BuildCapabilityMatrixInput,
): CapabilityMatrixDeclaration {
  const defaults = DEFAULT_CAPABILITIES_BY_HOST[input.transport.host];
  const capabilities: TransportCapabilityMatrix = {
    ...defaults,
    ...input.overrides,
  };
  const missingCapabilities = CAPABILITY_KEYS.filter(
    (key) => !capabilities[key],
  );
  const missingAutoMergePrerequisites = AUTO_MERGE_REQUIRED_CAPABILITIES.filter(
    (key) => !capabilities[key],
  );
  const base: CapabilityMatrixDeclarationBase = {
    capabilities,
    missingCapabilities,
    missingAutoMergePrerequisites,
    startupGateMarkdown: renderStartupGateCapabilityMarkdown(
      input.transport,
      capabilities,
      missingAutoMergePrerequisites,
    ),
  };

  if (input.transport.mode === "herdr-patmat") {
    return {
      ...base,
      transportMode: "herdr-patmat",
      host: "herdr",
      degraded: false,
    };
  }

  return {
    ...base,
    transportMode: "host-native-subagent",
    host: input.transport.host,
    degraded: true,
  };
}

export function resolveCapabilityMatrixFromContext(
  context: TransportCapabilityContext,
  fallbackEnv?: Readonly<Record<string, string | undefined>>,
): CapabilityMatrixDeclaration {
  const env = context.env ?? fallbackEnv ?? {};
  const transport = detectTransportMode({
    env,
    ...(context.forcedMode !== undefined
      ? { forcedMode: context.forcedMode }
      : {}),
    ...(context.explicitHost !== undefined
      ? { explicitHost: context.explicitHost }
      : {}),
  });
  return buildCapabilityMatrix({
    transport,
    ...(context.capabilityOverrides !== undefined
      ? { overrides: context.capabilityOverrides }
      : {}),
  });
}

export function evaluateAutoMergeEligibility(
  input: EvaluateAutoMergeEligibilityInput,
): AutoMergeEligibilityDecision {
  const missingPrerequisites = AUTO_MERGE_REQUIRED_CAPABILITIES.filter(
    (key) => !input.matrix.capabilities[key],
  );

  if (missingPrerequisites.length > 0) {
    return {
      allowed: false,
      requestedMode: input.requestedMode,
      effectiveLandingMode: "candidate_pr_only",
      autoMergeLockedOut: true,
      routeVerifiedPrToHumanQueue: true,
      missingPrerequisites,
      reason: `Unattended auto-merge refused because required safeguard(s) are missing: ${missingPrerequisites.join(", ")}. Landing mode is locked to candidate_pr_only and verified candidate PRs must be routed to the Human Queue.`,
    };
  }

  return {
    allowed: true,
    requestedMode: input.requestedMode,
    effectiveLandingMode: input.requestedMode,
    autoMergeLockedOut: false,
    routeVerifiedPrToHumanQueue: input.requestedMode === "candidate_pr_only",
    missingPrerequisites: [],
    reason:
      input.requestedMode === "full_auto"
        ? "All unattended auto-merge prerequisites are verified; full_auto landing is permitted."
        : "All auto-merge prerequisites are verified, but candidate_pr_only was explicitly requested.",
  };
}

export function getAutoMergeLockoutReason(
  matrix: CapabilityMatrixDeclaration | undefined,
  requestedMode: RequestedLandingMode,
): string | undefined {
  if (matrix === undefined) {
    return undefined;
  }
  const eligibility = evaluateAutoMergeEligibility({
    matrix,
    requestedMode,
  });
  return eligibility.autoMergeLockedOut ? eligibility.reason : undefined;
}

function assertCandidatePrInput(pr: VerifiedCandidatePrInput): void {
  if (
    !isNonEmptyString(pr.ticketId) ||
    !isNonEmptyString(pr.title) ||
    !isNonEmptyString(pr.headSha) ||
    !isPositiveSafeInt(pr.prNumber)
  ) {
    throw new NativeFallbackValidationError(
      "Verified candidate PR requires non-empty ticketId, title, headSha, and positive integer prNumber.",
    );
  }
}

export function routeCandidatePrForFallback(
  input: RouteCandidatePrInput,
): CandidatePrLandingDecision {
  assertCandidatePrInput(input.pr);
  const eligibility = evaluateAutoMergeEligibility({
    matrix: input.matrix,
    requestedMode: input.requestedMode,
  });

  if (eligibility.effectiveLandingMode === "full_auto") {
    return {
      action: "allow_auto_merge",
      landingMode: "full_auto",
      prNumber: input.pr.prNumber,
      headSha: input.pr.headSha,
      eligibility,
    };
  }

  const blockedTicketIds =
    input.pr.blockedTicketIds !== undefined
      ? [...input.pr.blockedTicketIds]
      : [];
  const humanQueueItem: HumanQueueItem = redactHumanQueueItem({
    itemId: input.pr.ticketId,
    title: input.pr.title,
    category: eligibility.autoMergeLockedOut
      ? "cli_capability_blocked"
      : "acceptance_pending",
    reason: eligibility.reason,
    blockingImpact: blockedTicketIds.length,
    blockedTicketIds,
    recoveryEntryPoint: `Review and merge candidate PR #${input.pr.prNumber} at ${input.pr.headSha} via Human Queue.`,
  });

  return {
    action: "route_to_human_queue",
    landingMode: "candidate_pr_only",
    prNumber: input.pr.prNumber,
    headSha: input.pr.headSha,
    eligibility,
    humanQueueItem,
  };
}

function assertNativeDispatchInput(
  input: DispatchNativeSubagentInput,
): NativeHostKind {
  if (input.matrix.transportMode !== "host-native-subagent") {
    throw new NativeFallbackValidationError(
      "dispatchNativeSubagent requires a host-native-subagent CapabilityMatrixDeclaration.",
    );
  }
  const requiredFields = [input.model, input.cwd, input.prompt];
  if (requiredFields.some((field) => !isNonEmptyString(field))) {
    throw new NativeFallbackValidationError(
      "Native subagent dispatch requires non-empty model, cwd, and prompt.",
    );
  }
  return input.matrix.host;
}

async function invokeNativeRunnerWithDeadline(
  runner: NativeSubagentRunner,
  request: NativeSubagentRequest,
): Promise<
  | { readonly kind: "output"; readonly value: NativeSubagentRunOutput }
  | { readonly kind: "error"; readonly message: string }
> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{
    readonly kind: "output";
    readonly value: NativeSubagentRunOutput;
  }>((resolve) => {
    timer = setTimeout(() => {
      resolve({ kind: "output", value: { ok: false, timedOut: true } });
    }, request.timeoutMs);
  });

  const execution = Promise.resolve()
    .then(() => runner.invoke(request))
    .then(
      (value) => ({ kind: "output" as const, value }),
      (error: unknown) => ({
        kind: "error" as const,
        message: error instanceof Error ? error.message : String(error),
      }),
    );

  try {
    return await Promise.race([execution, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function buildNativeFailure(
  host: NativeHostKind,
  input: DispatchNativeSubagentInput,
  formattedTag: string,
  status: "invalid_timeout" | "invocation_failed" | "timeout" | "execution_failed",
  reason: string,
): DispatchNativeSubagentResult {
  return {
    ok: false,
    status,
    host,
    taskTag: { ...input.taskTag },
    formattedTag,
    reason,
    independentCancelAvailable: input.matrix.capabilities.independentProcessCancel,
  };
}

function classifyNativeRunOutput(
  host: NativeHostKind,
  input: DispatchNativeSubagentInput,
  formattedTag: string,
  request: NativeSubagentRequest,
  output: NativeSubagentRunOutput,
): DispatchNativeSubagentResult {
  if (output.ok) {
    return {
      ok: true,
      status: "completed",
      host,
      taskTag: { ...input.taskTag },
      formattedTag,
      request,
      output: output.output !== undefined ? output.output : "",
    };
  }

  if (output.timedOut) {
    return buildNativeFailure(
      host,
      input,
      formattedTag,
      "timeout",
      `Host-native subagent exceeded bounded timeout (${input.timeoutMs}ms; independentProcessCancel=${input.matrix.capabilities.independentProcessCancel}).`,
    );
  }

  const reason = isNonEmptyString(output.error)
    ? output.error
    : "Host-native subagent returned unsuccessful status.";
  return buildNativeFailure(host, input, formattedTag, "execution_failed", reason);
}

export async function dispatchNativeSubagent(
  input: DispatchNativeSubagentInput,
): Promise<DispatchNativeSubagentResult> {
  const host = assertNativeDispatchInput(input);
  const formattedTag = formatDispatchTaskTag(input.taskTag);

  if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
    return buildNativeFailure(
      host,
      input,
      formattedTag,
      "invalid_timeout",
      "timeoutMs must be a strictly positive finite number.",
    );
  }

  const readOnlyRequested = input.role === "Reviewer";
  const request: NativeSubagentRequest = {
    host,
    role: input.role,
    model: input.model,
    cwd: input.cwd,
    prompt: `${formattedTag}\n${input.prompt}`,
    taskTag: { ...input.taskTag },
    formattedTag,
    readOnlyRequested,
    readOnlyEnforced:
      readOnlyRequested && input.matrix.capabilities.readOnlySandbox,
    gitHubWriteTokensStripped: input.role !== "Coordinator",
    env: buildRoleEnv(input.role, input.baseEnv),
    timeoutMs: input.timeoutMs,
  };

  const outcome = await invokeNativeRunnerWithDeadline(input.runner, request);
  if (outcome.kind === "error") {
    return buildNativeFailure(
      host,
      input,
      formattedTag,
      "invocation_failed",
      `Host-native subagent invocation failed: ${outcome.message}`,
    );
  }

  return classifyNativeRunOutput(
    host,
    input,
    formattedTag,
    request,
    outcome.value,
  );
}

function formatListOrNone(items: readonly string[]): string {
  return items.length > 0 ? items.join(", ") : "none";
}

function formatOptionalAuditSubsection(
  heading: string,
  items: readonly string[],
): readonly string[] {
  if (items.length === 0) {
    return [];
  }
  return ["", `### ${heading}`, "", ...items.map((item) => `- ${item}`)];
}

function renderDegradedAuditMarkdown(
  section: Omit<DegradedAuditSection, "markdown">,
  capabilities: TransportCapabilityMatrix,
): string {
  const routedLines = section.candidatePrsRouted.map(
    (pr) => `${pr.ticketId}: PR #${pr.prNumber} (\`${pr.headSha}\`) -> Human Queue`,
  );

  const lines: string[] = [
    "## Transport Mode & Degradation Summary",
    "",
    `- Transport Mode: \`${section.transportMode}\` (host: \`${section.host}\`)`,
    `- Degraded Mode: ${section.degraded ? "yes" : "no"}`,
    `- Effective Landing Mode: \`${section.effectiveLandingMode}\` (auto-merge refused: ${section.autoMergeRefused ? "yes" : "no"})`,
    `- Missing Capabilities: ${formatListOrNone(section.missingCapabilities)}`,
    `- Missing Auto-Merge Prerequisites: ${formatListOrNone(section.missingAutoMergePrerequisites)}`,
    `- Human Queue Routing Reason: ${section.humanQueueRoutingReason}`,
    "",
    "### Capability Matrix",
    "",
    ...CAPABILITY_KEYS.map(
      (key) => `- \`${key}\`: ${capabilities[key] ? "supported" : "MISSING"}`,
    ),
    ...formatOptionalAuditSubsection(
      "Candidate PRs Routed to Human Queue",
      routedLines,
    ),
    ...formatOptionalAuditSubsection("Degradation Notes", section.notes),
  ];

  return redactSensitiveText(lines.join("\n"));
}

export function buildDegradedAuditSection(
  input: DegradedAuditSectionInput,
): DegradedAuditSection {
  const candidatePrsRouted =
    input.candidatePrsRoutedToHumanQueue !== undefined
      ? input.candidatePrsRoutedToHumanQueue.map(redactRoutedCandidatePr)
      : [];
  const notes =
    input.notes !== undefined ? redactStringList(input.notes) : [];
  const base: Omit<DegradedAuditSection, "markdown"> = {
    degraded: input.matrix.degraded,
    transportMode: input.matrix.transportMode,
    host: input.matrix.host,
    effectiveLandingMode: input.eligibility.effectiveLandingMode,
    autoMergeRefused: input.eligibility.autoMergeLockedOut,
    missingCapabilities: [...input.matrix.missingCapabilities],
    missingAutoMergePrerequisites: [...input.eligibility.missingPrerequisites],
    humanQueueRoutingReason: redactSensitiveText(input.eligibility.reason),
    candidatePrsRouted,
    notes,
  };

  return {
    ...base,
    markdown: renderDegradedAuditMarkdown(base, input.matrix.capabilities),
  };
}

export function attachDegradationToAuditDigest(
  digest: AuditDigest,
  degradation: DegradedAuditSection,
): AuditDigestWithDegradation {
  const redactedDigest = redactAuditDigest(digest);
  const redactedDegradation = redactDegradedAuditSection(degradation);
  const baseMarkdown = formatAuditDigestMarkdown(redactedDigest);
  const combinedMarkdown = redactSensitiveText(
    `${baseMarkdown}\n\n${redactedDegradation.markdown}`,
  );
  return {
    digest: redactedDigest,
    degradation: redactedDegradation,
    markdown: combinedMarkdown,
  };
}
