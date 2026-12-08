import { statSync } from "node:fs";
import { resolveTierCliArgs } from "../../config/config.ts";
import { isNonEmptyString, isPositiveInteger } from "../../domain/guards.ts";
import {
  type AfkArgs,
  type AgentLifecycleState,
  GITHUB_WRITE_TOKEN_ENV_VARS,
  type ReasoningBudget,
  type RoleName,
} from "../../domain/types.ts";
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

export interface DispatchSubagentInput {
  readonly spec: RoleSpawnSpec;
  readonly from: string;
  readonly subject: string;
  readonly prompt: string;
  readonly timeouts: DispatchTimeouts;
  readonly transport: HerdrPatmatTransport;
  readonly targetArtifactPath?: string;
  readonly isCompletionReady?: (
    context: CompletionReadinessContext,
  ) => boolean | Promise<boolean>;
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

function isTargetArtifactReady(artifactPath: string | undefined): boolean {
  if (!isNonEmptyString(artifactPath)) {
    return false;
  }
  try {
    const stats = statSync(artifactPath);
    return stats.isFile() && stats.size > 0;
  } catch {
    return false;
  }
}

function hasFreshCompletionReply(
  reply: string | undefined,
  ackReply: string | undefined,
): boolean {
  return isNonEmptyString(reply) && reply !== ackReply;
}

type SuccessfulWaitResult = Extract<AgentWaitResult, { readonly ok: true }>;

type ResumeWaitStep =
  | { readonly kind: "return"; readonly result: AgentWaitResult }
  | { readonly kind: "reevaluate"; readonly waitResult: SuccessfulWaitResult }
  | { readonly kind: "poll" };

interface CompletionGateConfig {
  readonly targetArtifactPath?: string;
  readonly isCompletionReady?: (
    context: CompletionReadinessContext,
  ) => boolean | Promise<boolean>;
}

function buildCompletionReadinessContext(
  doneWait: SuccessfulWaitResult,
  paneOutput: string | undefined,
  targetArtifactPath: string | undefined,
): CompletionReadinessContext {
  const ctx: {
    state: AgentLifecycleState;
    reply?: string;
    paneOutput?: string;
    targetArtifactPath?: string;
  } = { state: doneWait.state };
  if (doneWait.reply !== undefined) {
    ctx.reply = doneWait.reply;
  }
  if (paneOutput !== undefined) {
    ctx.paneOutput = paneOutput;
  }
  if (targetArtifactPath !== undefined) {
    ctx.targetArtifactPath = targetArtifactPath;
  }
  return ctx;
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

async function isWorkerCompletionReady(
  session: AgentSession,
  doneWait: SuccessfulWaitResult,
  ackReply: string | undefined,
  gate: CompletionGateConfig,
): Promise<boolean> {
  if (gate.isCompletionReady !== undefined) {
    return (
      isTargetArtifactReady(gate.targetArtifactPath) ||
      (await evaluateCustomReadiness(
        session,
        doneWait,
        gate.isCompletionReady,
        gate.targetArtifactPath,
      ))
    );
  }
  if (isNonEmptyString(gate.targetArtifactPath)) {
    return (
      isTargetArtifactReady(gate.targetArtifactPath) ||
      hasFreshCompletionReply(doneWait.reply, ackReply)
    );
  }
  return (
    doneWait.state === "done" ||
    hasFreshCompletionReply(doneWait.reply, ackReply)
  );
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
  if (!resumeWait.ok) {
    if (!resumeWait.timedOut) {
      return { kind: "return", result: resumeWait };
    }
    const elapsedMs = Date.now() - sliceStartedMs;
    const sleepRemainingMs = Math.min(
      sliceMs - elapsedMs,
      deadlineMs - Date.now(),
    );
    await sleepAsync(sleepRemainingMs);
    return { kind: "poll" };
  }
  if (resumeWait.state === "blocked") {
    return { kind: "return", result: { ...resumeWait, satisfied: false } };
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
  session: AgentSession,
  ackReply: string | undefined,
  timeouts: DispatchTimeouts,
  gate: CompletionGateConfig,
): Promise<AgentWaitResult> {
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
      return doneWait;
    }
    if (await isWorkerCompletionReady(session, doneWait, ackReply, gate)) {
      return doneWait;
    }
    const step = await waitForResumeOrBackoff(
      session,
      doneWait.state,
      deadlineMs,
      pollIntervalMs,
    );
    if (step.kind === "return") {
      return step.result;
    }
    pendingWait = step.kind === "reevaluate" ? step.waitResult : undefined;
  }

  return buildCompletionTimeoutResult(
    session.handle.fullName,
    timeouts.completionTimeoutMs,
  );
}

function formatDispatchError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

async function verifyFormattedTagAck(
  session: AgentSession,
  expectedTag: string,
  ackReply: string | undefined,
): Promise<
  | { readonly valid: true; readonly source: "patmat_card" | "patmat_reply" }
  | { readonly valid: false; readonly reason: string }
> {
  const doing = await readRosterDoing(session);
  if (doing !== undefined && doing.includes(expectedTag)) {
    return { valid: true, source: "patmat_card" };
  }
  if (ackReply !== undefined && ackReply.includes(expectedTag)) {
    return { valid: true, source: "patmat_reply" };
  }
  if (await hasTagInOutput(session, expectedTag)) {
    return { valid: true, source: "patmat_reply" };
  }
  return {
    valid: false,
    reason: `Subagent ACK did not contain matching task tag ${expectedTag}`,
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
  doneWait: AgentWaitResult,
  completionTimeoutMs: number,
): Promise<DispatchSubagentResult> {
  const { handle } = session;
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
  if (!doneWait.satisfied) {
    const suffix = output !== "" ? `: ${output}` : "";
    return buildFailureResult(
      spec,
      "execution_failed",
      `Subagent "${handle.fullName}" failed execution: final state "${doneWait.state}"${suffix}`,
      { handle, askId },
    );
  }
  return {
    ok: true,
    status: "completed",
    taskTag: spec.taskTag,
    formattedTag: spec.formattedTag,
    spawnSpec: spec,
    handle,
    askId,
    ackSource,
    state: doneWait.state,
    replyBody: output,
  };
}

async function runSessionLifecycle(
  input: DispatchSubagentInput,
  session: AgentSession,
): Promise<DispatchSubagentResult> {
  const { spec, timeouts } = input;
  const { handle } = session;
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

  const ackWait = await session.wait({
    until: "active",
    timeoutMs: timeouts.ackTimeoutMs,
  });
  if (!ackWait.ok || !ackWait.satisfied) {
    return buildAckWaitFailure(spec, session, askRes.askId, ackWait);
  }

  const tagCheck = await verifyFormattedTagAck(
    session,
    spec.formattedTag,
    ackWait.reply,
  );
  if (!tagCheck.valid) {
    return buildFailureResult(spec, "delivery_unacked", tagCheck.reason, {
      handle,
      askId: askRes.askId,
    });
  }

  const doneWait = await waitForWorkerCompletion(
    session,
    ackWait.reply,
    timeouts,
    input,
  );
  return buildCompletionOutcome(
    spec,
    session,
    askRes.askId,
    tagCheck.source,
    doneWait,
    timeouts.completionTimeoutMs,
  );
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

  const spawnRequest = buildSpawnAgentRequest(
    input.spec,
    input.timeouts.ackTimeoutMs,
  );

  try {
    const withResult = await input.transport.withAgent(
      spawnRequest,
      (session) => runSessionLifecycle(input, session),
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
