import { resolveTierCliArgs } from "../../config/config.ts";
import { isNonEmptyString, isPositiveInteger } from "../../domain/guards.ts";
import {
  type AfkArgs,
  type AgentLifecycleState,
  GITHUB_WRITE_TOKEN_ENV_VARS,
  type ReasoningBudget,
  type RoleName,
} from "../../domain/types.ts";
import {
  computeFreshPaneDelta,
  type FreshPaneDelta,
} from "../../transport/index.ts";
import type {
  AgentHandle,
  AgentSession,
  AgentWaitResult,
  EnvPatch,
  HerdrPatmatTransport,
  ReclaimResult,
  SpawnAgentRequest,
} from "../../transport/types.ts";
import { DispatchValidationError } from "./capability.ts";
import {
  type CreatorPaneReplyQuery,
  type DispatchAskCorrelation,
  extractCreatorPaneLiveReply,
  extractLineAnchoredTaggedReply,
  extractRosterDoneReply,
  hasCreatorPaneAck,
  isAckOrNoiseOnlyReply,
  normalizeCompletionReplyText,
} from "./completion-reply.ts";
import {
  type CompletionReadinessOutcome,
  formatDispatchError,
  type TargetArtifactGate,
  tryCaptureTargetArtifactGate,
  tryReadReadyTargetArtifact,
} from "./target-artifact.ts";

const STRIPPED_TOKEN_SET = new Set<string>(GITHUB_WRITE_TOKEN_ENV_VARS);

const CLI_READ_ONLY_SANDBOX_FLAGS: Readonly<
  Record<string, readonly string[]>
> = {
  codex: ["-a", "never", "-s", "read-only"],
  claude: ["--permission-mode", "plan"],
  agy: ["--mode", "plan"],
  cursor: ["--mode", "read-only"],
};

const DEFAULT_READ_ONLY_SANDBOX_FLAGS: readonly string[] = [
  "--sandbox",
  "read-only",
];
const DEFAULT_COMPLETION_POLL_INTERVAL_MS = 500;
const RESUME_FROM_IDLE_STATES: readonly AgentLifecycleState[] = [
  "working",
  "done",
  "blocked",
];
const RESUME_FROM_DONE_STATES: readonly AgentLifecycleState[] = [
  "working",
  "blocked",
];

export interface DispatchTaskTag {
  readonly runId: string;
  readonly ticketId: string;
  readonly attempt: number;
  readonly seat: string;
}

export interface BuildRoleSpawnSpecInput {
  readonly role: RoleName;
  readonly cli: string;
  readonly model: string;
  readonly afkArgs?: AfkArgs;
  readonly reasoningBudget?: ReasoningBudget;
  readonly parentAfkArgs?: readonly string[];
  readonly parentReasoningBudget?: ReasoningBudget;
  readonly cwd: string;
  readonly creatorPaneId: string;
  readonly taskTag: DispatchTaskTag;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly name?: string;
}

export interface RoleSpawnSpec {
  readonly role: RoleName;
  readonly cli: string;
  readonly model: string;
  readonly name: string;
  readonly fullName: string;
  readonly cwd: string;
  readonly creatorPaneId: string;
  readonly taskTag: DispatchTaskTag;
  readonly formattedTag: string;
  readonly args: readonly string[];
  readonly readOnlySandbox: boolean;
  readonly readOnlySandboxArgs: readonly string[];
  readonly gitHubWriteTokensStripped: boolean;
  readonly env: Readonly<Record<string, string>>;
  readonly envPatch: EnvPatch;
}

export interface DispatchTimeouts {
  readonly ackTimeoutMs: number;
  readonly completionTimeoutMs: number;
  readonly completionPollIntervalMs?: number;
}

export interface CompletionReadinessContext {
  readonly state: AgentLifecycleState;
  readonly reply?: string;
  readonly paneOutput?: string;
  readonly targetArtifactPath?: string;
}

export interface CompletionGateConfig {
  readonly targetArtifactPath?: string;
  readonly isCompletionReady?: (
    context: CompletionReadinessContext,
  ) => boolean | Promise<boolean>;
}

export interface DispatchSubagentInput extends CompletionGateConfig {
  readonly spec: RoleSpawnSpec;
  readonly from: string;
  readonly subject: string;
  readonly prompt: string;
  readonly timeouts: DispatchTimeouts;
  readonly transport: HerdrPatmatTransport;
}

export type DispatchFailureStatus =
  | "invalid_timeout"
  | "spawn_failed"
  | "delivery_unacked"
  | "completion_timeout"
  | "execution_failed";

export type DispatchSubagentResult =
  | {
      readonly ok: true;
      readonly status: "completed";
      readonly taskTag: DispatchTaskTag;
      readonly formattedTag: string;
      readonly spawnSpec: RoleSpawnSpec;
      readonly handle: AgentHandle;
      readonly askId: string;
      readonly ackSource: "patmat_card" | "patmat_reply";
      readonly state: AgentLifecycleState;
      readonly replyBody: string;
    }
  | {
      readonly ok: false;
      readonly status: DispatchFailureStatus;
      readonly taskTag: DispatchTaskTag;
      readonly formattedTag: string;
      readonly spawnSpec: RoleSpawnSpec;
      readonly handle?: AgentHandle;
      readonly askId?: string;
      readonly reclaim?: ReclaimResult;
      readonly reason: string;
    };

export function formatDispatchTaskTag(tag: DispatchTaskTag): string {
  if (
    !isNonEmptyString(tag.runId) ||
    !isNonEmptyString(tag.ticketId) ||
    !isPositiveInteger(tag.attempt) ||
    !isNonEmptyString(tag.seat)
  ) {
    throw new DispatchValidationError(
      "DispatchTaskTag requires non-empty runId, ticketId, seat, and positive integer attempt",
    );
  }
  return `[linear-mode run=${tag.runId} ticket=${tag.ticketId} attempt=${tag.attempt} seat=${tag.seat}]`;
}

function resolveReadOnlySandboxArgs(cli: string): readonly string[] {
  const custom = CLI_READ_ONLY_SANDBOX_FLAGS[cli.trim().toLowerCase()];
  return custom !== undefined ? [...custom] : [...DEFAULT_READ_ONLY_SANDBOX_FLAGS];
}

export function buildRoleEnv(
  role: RoleName,
  baseEnv: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const stripWriteTokens = role !== "Coordinator";
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (stripWriteTokens && STRIPPED_TOKEN_SET.has(key)) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

function assertSpawnTextFields(input: BuildRoleSpawnSpecInput): void {
  const fields = [input.cli, input.model, input.cwd, input.creatorPaneId];
  if (fields.some((field) => !isNonEmptyString(field))) {
    throw new DispatchValidationError(
      "Role spawn spec requires non-empty cli, model, cwd, and creatorPaneId",
    );
  }
}

export function buildRoleSpawnSpec(
  input: BuildRoleSpawnSpecInput,
): RoleSpawnSpec {
  assertSpawnTextFields(input);
  const formattedTag = formatDispatchTaskTag(input.taskTag);
  const readOnlySandbox = input.role === "Reviewer";
  const readOnlySandboxArgs = readOnlySandbox
    ? resolveReadOnlySandboxArgs(input.cli)
    : [];
  const tierArgs = resolveTierCliArgs(
    {
      cli: input.cli,
      afkArgs: input.afkArgs,
      reasoningBudget: input.reasoningBudget,
    },
    {
      parentAfkArgs: input.parentAfkArgs,
      parentReasoningBudget: input.parentReasoningBudget,
      readOnlySandbox,
    },
  );
  const name = isNonEmptyString(input.name)
    ? input.name
    : `${input.role.toLowerCase()}-${input.taskTag.seat}`;
  const fullName = `${input.taskTag.runId}:${input.taskTag.ticketId}:${input.taskTag.seat}:a${input.taskTag.attempt}`;

  const envPatch: EnvPatch =
    input.role === "Coordinator"
      ? {}
      : { unset: [...GITHUB_WRITE_TOKEN_ENV_VARS] };

  return {
    role: input.role,
    cli: input.cli,
    model: input.model,
    name,
    fullName,
    cwd: input.cwd,
    creatorPaneId: input.creatorPaneId,
    taskTag: { ...input.taskTag },
    formattedTag,
    args: [...tierArgs, ...readOnlySandboxArgs],
    readOnlySandbox,
    readOnlySandboxArgs,
    gitHubWriteTokensStripped: input.role !== "Coordinator",
    env: buildRoleEnv(input.role, input.baseEnv),
    envPatch,
  };
}

function isValidTimeoutMs(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function hasValidDispatchTimeouts(timeouts: DispatchTimeouts): boolean {
  if (
    !isValidTimeoutMs(timeouts.ackTimeoutMs) ||
    !isValidTimeoutMs(timeouts.completionTimeoutMs)
  ) {
    return false;
  }
  return (
    timeouts.completionPollIntervalMs === undefined ||
    isValidTimeoutMs(timeouts.completionPollIntervalMs)
  );
}

function sleepAsync(delayMs: number): Promise<void> {
  if (delayMs <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

type SuccessfulWaitResult = Extract<AgentWaitResult, { readonly ok: true }>;

type TrimmedPaneRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false };

type PaneBaselineSnapshot =
  | { readonly kind: "captured"; readonly text: string }
  | { readonly kind: "unavailable" };

interface PreAskPaneBaseline {
  readonly workerPane: PaneBaselineSnapshot;
  readonly creatorPane: PaneBaselineSnapshot;
}

interface AskSessionContext {
  readonly session: AgentSession;
  readonly transport: HerdrPatmatTransport;
  readonly creatorPaneId: string;
  readonly correlation: DispatchAskCorrelation;
  readonly preAskPanes: PreAskPaneBaseline;
}

interface DispatchCompletionBaseline {
  readonly ackState: AgentLifecycleState;
  readonly ackReply: string | undefined;
}

interface WorkerCompletionGate {
  readonly askContext: AskSessionContext;
  readonly baseline: DispatchCompletionBaseline;
  readonly targetArtifact?: TargetArtifactGate;
  readonly targetArtifactPath?: string;
  readonly isCompletionReady?: CompletionGateConfig["isCompletionReady"];
}

type WorkerCompletionWaitOutcome =
  | {
      readonly completed: true;
      readonly waitResult: SuccessfulWaitResult;
      readonly replyBody: string;
    }
  | {
      readonly completed: false;
      readonly waitResult: AgentWaitResult;
    };

type ResumeWaitStep =
  | { readonly kind: "return"; readonly result: AgentWaitResult }
  | { readonly kind: "reevaluate"; readonly waitResult: SuccessfulWaitResult }
  | { readonly kind: "poll" };

async function readTrimmedPaneOutput(
  session: AgentSession,
): Promise<TrimmedPaneRead> {
  const outputRes = await session.readOutput();
  return outputRes.ok
    ? { ok: true, text: outputRes.text.trim() }
    : { ok: false };
}

async function readTrimmedTransportPane(
  transport: HerdrPatmatTransport,
  paneId: string,
): Promise<TrimmedPaneRead> {
  const outputRes = await transport.readPane(paneId);
  return outputRes.ok
    ? { ok: true, text: outputRes.text.trim() }
    : { ok: false };
}

function toPaneBaselineSnapshot(read: TrimmedPaneRead): PaneBaselineSnapshot {
  return read.ok
    ? { kind: "captured", text: read.text }
    : { kind: "unavailable" };
}

function hasDistinctCreatorPane(
  creatorPaneId: string | undefined,
  workerPaneId: string,
): creatorPaneId is string {
  return isNonEmptyString(creatorPaneId) && creatorPaneId !== workerPaneId;
}

function computeSnapshotPaneDelta(
  current: TrimmedPaneRead,
  baseline: PaneBaselineSnapshot,
): FreshPaneDelta | undefined {
  if (!current.ok || baseline.kind !== "captured") {
    return undefined;
  }
  return computeFreshPaneDelta(current.text, baseline.text);
}

async function readDistinctCreatorPaneDelta(
  askContext: AskSessionContext,
): Promise<FreshPaneDelta | undefined> {
  if (
    !hasDistinctCreatorPane(
      askContext.creatorPaneId,
      askContext.session.handle.paneId,
    ) ||
    askContext.preAskPanes.creatorPane.kind !== "captured"
  ) {
    return undefined;
  }
  const current = await readTrimmedTransportPane(
    askContext.transport,
    askContext.creatorPaneId,
  );
  return computeSnapshotPaneDelta(current, askContext.preAskPanes.creatorPane);
}

async function readWorkerPaneDelta(
  askContext: AskSessionContext,
): Promise<FreshPaneDelta | undefined> {
  if (askContext.preAskPanes.workerPane.kind !== "captured") {
    return undefined;
  }
  const current = await readTrimmedPaneOutput(askContext.session);
  return computeSnapshotPaneDelta(current, askContext.preAskPanes.workerPane);
}

function buildCreatorPaneQuery(
  askContext: AskSessionContext,
  paneDelta: FreshPaneDelta,
): CreatorPaneReplyQuery {
  return {
    paneDelta,
    correlation: askContext.correlation,
  };
}

function isSubstantiveWaitReply(
  reply: string | undefined,
  formattedTag: string,
): reply is string {
  return isNonEmptyString(reply) && !isAckOrNoiseOnlyReply(reply, formattedTag);
}

function canReuseBaselineAckReply(
  doneWait: SuccessfulWaitResult,
  baseline: DispatchCompletionBaseline,
): boolean {
  if (baseline.ackState === "done") {
    return true;
  }
  return (
    doneWait.state === "done" &&
    (doneWait.reply === undefined || doneWait.reply === baseline.ackReply)
  );
}

function selectCandidateWaitReply(
  doneWait: SuccessfulWaitResult,
  baseline: DispatchCompletionBaseline,
  formattedTag: string,
): string | undefined {
  if (
    isSubstantiveWaitReply(doneWait.reply, formattedTag) &&
    doneWait.reply !== baseline.ackReply
  ) {
    return doneWait.reply;
  }
  if (
    isSubstantiveWaitReply(baseline.ackReply, formattedTag) &&
    canReuseBaselineAckReply(doneWait, baseline)
  ) {
    return baseline.ackReply;
  }
  return undefined;
}

function resolveFreshWaitReply(
  doneWait: SuccessfulWaitResult,
  gate: WorkerCompletionGate,
): string | undefined {
  const { formattedTag } = gate.askContext.correlation;
  const candidate = selectCandidateWaitReply(
    doneWait,
    gate.baseline,
    formattedTag,
  );
  if (candidate === undefined) {
    return undefined;
  }
  const normalized = normalizeCompletionReplyText(candidate, formattedTag);
  return isNonEmptyString(normalized) ? normalized : undefined;
}

async function readCreatorPaneLiveReply(
  askContext: AskSessionContext,
): Promise<string | undefined> {
  const fresh = await readDistinctCreatorPaneDelta(askContext);
  return fresh !== undefined
    ? extractCreatorPaneLiveReply(buildCreatorPaneQuery(askContext, fresh))
    : undefined;
}

async function detectLivePatmatReply(
  gate: WorkerCompletionGate,
): Promise<CompletionReadinessOutcome> {
  const { askContext } = gate;
  const { formattedTag } = askContext.correlation;
  const creatorReply = await readCreatorPaneLiveReply(askContext);
  if (creatorReply !== undefined) {
    return { ready: true, replyBody: creatorReply };
  }
  const workerFresh = await readWorkerPaneDelta(askContext);
  if (workerFresh !== undefined) {
    const workerReply = extractLineAnchoredTaggedReply(
      workerFresh,
      formattedTag,
    );
    if (workerReply !== undefined) {
      return { ready: true, replyBody: workerReply };
    }
  }
  const doing = await readRosterDoing(askContext.session);
  const rosterReply = extractRosterDoneReply(
    doing,
    workerFresh?.delta,
    formattedTag,
  );
  if (rosterReply !== undefined) {
    return { ready: true, replyBody: rosterReply };
  }
  return { ready: false };
}

function buildCompletionReadinessContext(
  doneWait: SuccessfulWaitResult,
  paneOutput: string | undefined,
  targetArtifactPath: string | undefined,
): CompletionReadinessContext {
  return {
    state: doneWait.state,
    ...(doneWait.reply !== undefined ? { reply: doneWait.reply } : {}),
    ...(paneOutput !== undefined ? { paneOutput } : {}),
    ...(targetArtifactPath !== undefined ? { targetArtifactPath } : {}),
  };
}

async function evaluateCustomReadiness(
  session: AgentSession,
  doneWait: SuccessfulWaitResult,
  check: (context: CompletionReadinessContext) => boolean | Promise<boolean>,
  targetArtifactPath: string | undefined,
): Promise<boolean> {
  const outputRes = await session.readOutput();
  const paneOutput = outputRes.ok ? outputRes.text : undefined;
  const ready = await check(
    buildCompletionReadinessContext(doneWait, paneOutput, targetArtifactPath),
  );
  return ready === true;
}

async function resolveReadyCompletionOutcome(
  doneWait: SuccessfulWaitResult,
  gate: WorkerCompletionGate,
): Promise<CompletionReadinessOutcome> {
  if (gate.targetArtifact !== undefined) {
    const artifact = tryReadReadyTargetArtifact(gate.targetArtifact);
    if (artifact.ready) {
      return artifact;
    }
  }
  const waitReply = resolveFreshWaitReply(doneWait, gate);
  if (waitReply !== undefined) {
    return { ready: true, replyBody: waitReply };
  }
  return detectLivePatmatReply(gate);
}

async function evaluateWorkerCompletionReadiness(
  doneWait: SuccessfulWaitResult,
  gate: WorkerCompletionGate,
): Promise<CompletionReadinessOutcome> {
  const { askContext } = gate;
  if (gate.isCompletionReady !== undefined) {
    const customReady = await evaluateCustomReadiness(
      askContext.session,
      doneWait,
      gate.isCompletionReady,
      gate.targetArtifactPath,
    );
    if (!customReady) {
      return { ready: false };
    }
  }
  const detected = await resolveReadyCompletionOutcome(doneWait, gate);
  if (detected.ready || gate.isCompletionReady === undefined) {
    return detected;
  }
  const fallbackRaw = await resolveSessionReplyOrOutput(
    askContext.session,
    doneWait.reply,
  );
  return {
    ready: true,
    replyBody: normalizeCompletionReplyText(
      fallbackRaw,
      askContext.correlation.formattedTag,
    ),
  };
}

function buildCompletionTimeoutResult(
  fullName: string,
  completionTimeoutMs: number,
): AgentWaitResult {
  return {
    ok: false,
    state: "unknown",
    satisfied: false,
    blocked: false,
    timedOut: true,
    message: `Subagent "${fullName}" did not produce completion reply or target artifact within ${completionTimeoutMs}ms`,
  };
}

async function classifyResumeWaitResult(
  resumeWait: AgentWaitResult,
  sliceStartedMs: number,
  sliceMs: number,
  deadlineMs: number,
): Promise<ResumeWaitStep> {
  if (!resumeWait.ok && !resumeWait.timedOut) {
    return { kind: "return", result: resumeWait };
  }
  if (resumeWait.ok && resumeWait.state === "blocked") {
    return { kind: "return", result: { ...resumeWait, satisfied: false } };
  }
  if (!resumeWait.ok || !resumeWait.satisfied) {
    const now = Date.now();
    const sleepRemainingMs = Math.min(
      sliceMs - (now - sliceStartedMs),
      deadlineMs - now,
    );
    await sleepAsync(sleepRemainingMs);
    return { kind: "poll" };
  }
  if (resumeWait.state === "done") {
    return { kind: "reevaluate", waitResult: resumeWait };
  }
  return { kind: "poll" };
}

async function waitForResumeOrBackoff(
  session: AgentSession,
  currentState: AgentLifecycleState,
  deadlineMs: number,
  pollIntervalMs: number,
): Promise<ResumeWaitStep> {
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    return { kind: "poll" };
  }
  const sliceMs = Math.max(1, Math.min(pollIntervalMs, remainingMs));
  const resumeStates =
    currentState === "done"
      ? RESUME_FROM_DONE_STATES
      : RESUME_FROM_IDLE_STATES;
  const sliceStartedMs = Date.now();
  const resumeWait = await session.wait({
    until: resumeStates,
    timeoutMs: sliceMs,
  });
  return classifyResumeWaitResult(
    resumeWait,
    sliceStartedMs,
    sliceMs,
    deadlineMs,
  );
}

function shouldContinueCompletionWait(
  pendingWait: SuccessfulWaitResult | undefined,
  deadlineMs: number,
): boolean {
  return pendingWait !== undefined || Date.now() < deadlineMs;
}

async function resolveNextSettledWait(
  session: AgentSession,
  pendingWait: SuccessfulWaitResult | undefined,
  remainingMs: number,
): Promise<AgentWaitResult> {
  if (pendingWait !== undefined) {
    return pendingWait;
  }
  return session.wait({ until: "settled", timeoutMs: remainingMs });
}

async function waitForWorkerCompletion(
  gate: WorkerCompletionGate,
  timeouts: DispatchTimeouts,
): Promise<WorkerCompletionWaitOutcome> {
  const { session } = gate.askContext;
  const deadlineMs = Date.now() + timeouts.completionTimeoutMs;
  const pollIntervalMs =
    timeouts.completionPollIntervalMs ?? DEFAULT_COMPLETION_POLL_INTERVAL_MS;
  let pendingWait: SuccessfulWaitResult | undefined;

  while (shouldContinueCompletionWait(pendingWait, deadlineMs)) {
    const remainingMs = Math.max(1, deadlineMs - Date.now());
    const doneWait = await resolveNextSettledWait(
      session,
      pendingWait,
      remainingMs,
    );
    pendingWait = undefined;

    if (!doneWait.ok || !doneWait.satisfied) {
      return { completed: false, waitResult: doneWait };
    }
    const readiness = await evaluateWorkerCompletionReadiness(doneWait, gate);
    if (readiness.ready) {
      return {
        completed: true,
        waitResult: doneWait,
        replyBody: readiness.replyBody,
      };
    }
    const step = await waitForResumeOrBackoff(
      session,
      doneWait.state,
      deadlineMs,
      pollIntervalMs,
    );
    if (step.kind === "return") {
      return { completed: false, waitResult: step.result };
    }
    pendingWait = step.kind === "reevaluate" ? step.waitResult : undefined;
  }

  return {
    completed: false,
    waitResult: buildCompletionTimeoutResult(
      session.handle.fullName,
      timeouts.completionTimeoutMs,
    ),
  };
}

function buildFailureResult(
  spec: RoleSpawnSpec,
  status: DispatchFailureStatus,
  reason: string,
  extra?: {
    readonly handle?: AgentHandle;
    readonly askId?: string;
  },
): DispatchSubagentResult {
  return {
    ok: false,
    status,
    taskTag: spec.taskTag,
    formattedTag: spec.formattedTag,
    spawnSpec: spec,
    ...(extra?.handle !== undefined ? { handle: extra.handle } : {}),
    ...(extra?.askId !== undefined ? { askId: extra.askId } : {}),
    reason,
  };
}

function buildSpawnAgentRequest(
  spec: RoleSpawnSpec,
  ackTimeoutMs: number,
): SpawnAgentRequest {
  return {
    cli: spec.cli,
    model: spec.model,
    args: spec.args,
    name: spec.name,
    fullName: spec.fullName,
    role: spec.role,
    cwd: spec.cwd,
    creatorPaneId: spec.creatorPaneId,
    env: spec.envPatch,
    timeoutMs: ackTimeoutMs,
  };
}

async function readRosterDoing(
  session: AgentSession,
): Promise<string | undefined> {
  const rosterRes = await session.rosterEntry();
  if (!rosterRes.ok || rosterRes.entry === undefined) {
    return undefined;
  }
  return rosterRes.entry.doing ?? rosterRes.entry.tokens?.doing;
}

async function hasTagInOutput(
  session: AgentSession,
  expectedTag: string,
): Promise<boolean> {
  const outputRes = await session.readOutput({ lines: 40 });
  return outputRes.ok && outputRes.text.includes(expectedTag);
}

async function hasTagInCreatorPaneAck(
  askContext: AskSessionContext,
): Promise<boolean> {
  const fresh = await readDistinctCreatorPaneDelta(askContext);
  return (
    fresh !== undefined &&
    hasCreatorPaneAck(buildCreatorPaneQuery(askContext, fresh))
  );
}

async function hasPatmatReplyAck(
  askContext: AskSessionContext,
  ackReply: string | undefined,
): Promise<boolean> {
  const { formattedTag } = askContext.correlation;
  if (ackReply !== undefined && ackReply.includes(formattedTag)) {
    return true;
  }
  if (await hasTagInOutput(askContext.session, formattedTag)) {
    return true;
  }
  return hasTagInCreatorPaneAck(askContext);
}

async function verifyFormattedTagAck(
  askContext: AskSessionContext,
  ackReply: string | undefined,
): Promise<
  | { readonly valid: true; readonly source: "patmat_card" | "patmat_reply" }
  | { readonly valid: false; readonly reason: string }
> {
  const { formattedTag } = askContext.correlation;
  const doing = await readRosterDoing(askContext.session);
  if (doing !== undefined && doing.includes(formattedTag)) {
    return { valid: true, source: "patmat_card" };
  }
  if (await hasPatmatReplyAck(askContext, ackReply)) {
    return { valid: true, source: "patmat_reply" };
  }
  return {
    valid: false,
    reason: `Subagent ACK did not contain matching task tag ${formattedTag}`,
  };
}

async function resolveSessionReplyOrOutput(
  session: AgentSession,
  reply: string | undefined,
): Promise<string> {
  if (reply !== undefined && reply !== "") {
    return reply;
  }
  const outputRes = await session.readOutput();
  return outputRes.ok ? outputRes.text : "";
}

async function buildAckWaitFailure(
  spec: RoleSpawnSpec,
  session: AgentSession,
  askId: string,
  ackWait: AgentWaitResult,
): Promise<DispatchSubagentResult> {
  const { handle } = session;
  if (!ackWait.ok) {
    return buildFailureResult(spec, "delivery_unacked", ackWait.message, {
      handle,
      askId,
    });
  }
  if (ackWait.blocked) {
    const output = await resolveSessionReplyOrOutput(session, ackWait.reply);
    const suffix = output !== "" ? `: ${output}` : "";
    return buildFailureResult(
      spec,
      "delivery_unacked",
      `Subagent "${handle.fullName}" blocked before ACK for ${spec.formattedTag}${suffix}`,
      { handle, askId },
    );
  }
  return buildFailureResult(
    spec,
    "delivery_unacked",
    `Subagent did not ACK dispatch ${spec.formattedTag} before bounded ACK timeout`,
    { handle, askId },
  );
}

async function buildCompletionOutcome(
  spec: RoleSpawnSpec,
  session: AgentSession,
  askId: string,
  ackSource: "patmat_card" | "patmat_reply",
  completion: WorkerCompletionWaitOutcome,
  completionTimeoutMs: number,
): Promise<DispatchSubagentResult> {
  const { handle } = session;
  if (completion.completed) {
    return {
      ok: true,
      status: "completed",
      taskTag: spec.taskTag,
      formattedTag: spec.formattedTag,
      spawnSpec: spec,
      handle,
      askId,
      ackSource,
      state: completion.waitResult.state,
      replyBody: completion.replyBody,
    };
  }
  const doneWait = completion.waitResult;
  if (!doneWait.ok && doneWait.timedOut) {
    return buildFailureResult(
      spec,
      "completion_timeout",
      `Subagent "${handle.fullName}" exceeded bounded completion timeout (${completionTimeoutMs}ms)`,
      { handle, askId },
    );
  }
  if (!doneWait.ok) {
    return buildFailureResult(
      spec,
      "execution_failed",
      `Subagent "${handle.fullName}" failed execution: ${doneWait.message}`,
      { handle, askId },
    );
  }
  const output = await resolveSessionReplyOrOutput(session, doneWait.reply);
  const suffix = output !== "" ? `: ${output}` : "";
  return buildFailureResult(
    spec,
    "execution_failed",
    `Subagent "${handle.fullName}" failed execution: final state "${doneWait.state}"${suffix}`,
    { handle, askId },
  );
}

async function capturePreAskPaneBaseline(
  input: DispatchSubagentInput,
  session: AgentSession,
): Promise<PreAskPaneBaseline> {
  const workerPane = toPaneBaselineSnapshot(
    await readTrimmedPaneOutput(session),
  );
  const creatorPane: PaneBaselineSnapshot = hasDistinctCreatorPane(
    input.spec.creatorPaneId,
    session.handle.paneId,
  )
    ? toPaneBaselineSnapshot(
        await readTrimmedTransportPane(
          input.transport,
          input.spec.creatorPaneId,
        ),
      )
    : { kind: "unavailable" };
  return { workerPane, creatorPane };
}

function buildWorkerCompletionGate(
  askContext: AskSessionContext,
  ackWait: SuccessfulWaitResult,
  targetArtifact: TargetArtifactGate | undefined,
  input: DispatchSubagentInput,
): WorkerCompletionGate {
  return {
    askContext,
    baseline: {
      ackState: ackWait.state,
      ackReply: ackWait.reply,
    },
    ...(targetArtifact !== undefined ? { targetArtifact } : {}),
    ...(input.targetArtifactPath !== undefined
      ? { targetArtifactPath: input.targetArtifactPath }
      : {}),
    ...(input.isCompletionReady !== undefined
      ? { isCompletionReady: input.isCompletionReady }
      : {}),
  };
}

async function executeSessionLifecycle(
  input: DispatchSubagentInput,
  session: AgentSession,
  targetArtifact: TargetArtifactGate | undefined,
  onAskId: (askId: string) => void,
): Promise<DispatchSubagentResult> {
  const { spec, timeouts } = input;
  const { handle } = session;
  const preAskPanes = await capturePreAskPaneBaseline(input, session);
  const taggedSubject = `${spec.formattedTag} ${input.subject}`;
  const taggedBody = `${spec.formattedTag}\n${input.prompt}`;
  const askRes = await session.ask({
    from: input.from,
    subject: taggedSubject,
    body: taggedBody,
    timeoutMs: timeouts.ackTimeoutMs,
  });
  if (!askRes.ok) {
    return buildFailureResult(spec, "delivery_unacked", askRes.message, {
      handle,
    });
  }
  onAskId(askRes.askId);

  const ackWait = await session.wait({
    until: "active",
    timeoutMs: timeouts.ackTimeoutMs,
  });
  if (!ackWait.ok || !ackWait.satisfied) {
    return buildAckWaitFailure(spec, session, askRes.askId, ackWait);
  }

  const askContext: AskSessionContext = {
    session,
    transport: input.transport,
    creatorPaneId: spec.creatorPaneId,
    correlation: {
      formattedTag: spec.formattedTag,
      askId: askRes.askId,
    },
    preAskPanes,
  };
  const tagCheck = await verifyFormattedTagAck(askContext, ackWait.reply);
  if (!tagCheck.valid) {
    return buildFailureResult(spec, "delivery_unacked", tagCheck.reason, {
      handle,
      askId: askRes.askId,
    });
  }

  const completion = await waitForWorkerCompletion(
    buildWorkerCompletionGate(askContext, ackWait, targetArtifact, input),
    timeouts,
  );
  return buildCompletionOutcome(
    spec,
    session,
    askRes.askId,
    tagCheck.source,
    completion,
    timeouts.completionTimeoutMs,
  );
}

async function runSessionLifecycle(
  input: DispatchSubagentInput,
  session: AgentSession,
  targetArtifact: TargetArtifactGate | undefined,
): Promise<DispatchSubagentResult> {
  let askId: string | undefined;
  try {
    return await executeSessionLifecycle(input, session, targetArtifact, (id) => {
      askId = id;
    });
  } catch (error) {
    return buildFailureResult(
      input.spec,
      "execution_failed",
      `Subagent "${session.handle.fullName}" failed execution: ${formatDispatchError(error)}`,
      {
        handle: session.handle,
        ...(askId !== undefined ? { askId } : {}),
      },
    );
  }
}

export async function dispatchSubagentInternal(
  input: DispatchSubagentInput,
): Promise<DispatchSubagentResult> {
  if (!hasValidDispatchTimeouts(input.timeouts)) {
    return buildFailureResult(
      input.spec,
      "invalid_timeout",
      "ackTimeoutMs, completionTimeoutMs, and optional completionPollIntervalMs must be strictly positive finite numbers",
    );
  }

  const gateCapture = tryCaptureTargetArtifactGate(
    input.targetArtifactPath,
    `Subagent "${input.spec.fullName}"`,
  );
  if (!gateCapture.ok) {
    return buildFailureResult(
      input.spec,
      "execution_failed",
      gateCapture.reason,
    );
  }

  const spawnRequest = buildSpawnAgentRequest(
    input.spec,
    input.timeouts.ackTimeoutMs,
  );

  try {
    const withResult = await input.transport.withAgent(
      spawnRequest,
      (session) => runSessionLifecycle(input, session, gateCapture.gate),
      {
        spawnTimeoutMs: input.timeouts.ackTimeoutMs,
        reclaimTimeoutMs: input.timeouts.ackTimeoutMs,
      },
    );
    if (!withResult.ok) {
      return buildFailureResult(
        input.spec,
        "spawn_failed",
        `Failed to spawn subagent "${input.spec.fullName}": ${withResult.error.message}`,
      );
    }
    if (!withResult.value.ok) {
      return {
        ...withResult.value,
        reclaim: withResult.reclaim,
      };
    }
    return withResult.value;
  } catch (error) {
    return buildFailureResult(
      input.spec,
      "spawn_failed",
      `Failed to spawn subagent "${input.spec.fullName}": ${formatDispatchError(error)}`,
    );
  }
}
