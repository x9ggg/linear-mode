import { isNonEmptyString, isPositiveInteger } from "../domain/guards.ts";
import type {
  AfkArgs,
  AgentLifecycleState,
  ReasoningBudget,
  RoleName,
} from "../domain/types.ts";
import type {
  AgentHandle,
  AgentSession,
  AgentWaitResult,
  EnvPatch,
  HerdrPatmatTransport,
  SpawnAgentRequest,
  SpawnAgentResult,
} from "../transport/types.ts";

export const GITHUB_WRITE_TOKEN_ENV_VARS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_API_TOKEN",
] as const;

const STRIPPED_TOKEN_SET = new Set<string>(GITHUB_WRITE_TOKEN_ENV_VARS);

const CLI_READ_ONLY_SANDBOX_FLAGS: Readonly<
  Record<string, readonly string[]>
> = {
  codex: ["--sandbox", "read-only"],
  claude: ["--permission-mode", "plan"],
  cursor: ["--mode", "read-only"],
};

const DEFAULT_READ_ONLY_SANDBOX_FLAGS: readonly string[] = [
  "--sandbox",
  "read-only",
];

const CLI_AUTO_AFK_FLAGS: Readonly<Record<string, readonly string[]>> = {
  codex: ["--full-auto"],
  claude: ["--dangerously-skip-permissions"],
  gemini: ["--yolo"],
  agy: ["--non-interactive"],
  grok: ["--non-interactive"],
};

const DEFAULT_AUTO_AFK_FLAGS: readonly string[] = ["--non-interactive"];

const UNSAFE_READ_ONLY_STANDALONE_FLAGS = new Set<string>([
  "--full-auto",
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "--dangerously-bypass-approvals-and-sandbox",
  "--yolo",
  "-y",
  "--auto-approve",
  "--approve-all",
  "--auto-edit",
]);

const UNSAFE_READ_ONLY_VALUE_FLAGS = new Set<string>([
  "--approval-mode",
  "--ask-for-approval",
  "-a",
  "--sandbox",
  "-s",
  "--permission-mode",
  "--mode",
]);

const CLI_REASONING_BUDGET_FLAGS: Readonly<Record<string, string>> = {
  codex: "--reasoning-effort",
  claude: "--effort",
  gemini: "--thinking-budget",
  agy: "--reasoning-budget",
  grok: "--reasoning-effort",
};

const DEFAULT_REASONING_BUDGET_FLAG = "--reasoning-effort";

const EXPLICIT_REASONING_BUDGETS = new Set<string>([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export interface TierCliArgsInput {
  readonly cli: string;
  readonly afkArgs?: AfkArgs | undefined;
  readonly reasoningBudget?: ReasoningBudget | undefined;
}

export interface ResolveTierCliArgsOptions {
  readonly parentAfkArgs?: readonly string[] | undefined;
  readonly parentReasoningBudget?: ReasoningBudget | undefined;
  readonly readOnlySandbox?: boolean | undefined;
}

export class DispatchValidationError extends Error {
  override readonly name = "DispatchValidationError";

  constructor(message: string) {
    super(message);
  }
}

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
}

export interface DispatchSubagentInput {
  readonly spec: RoleSpawnSpec;
  readonly from: string;
  readonly subject: string;
  readonly prompt: string;
  readonly timeouts: DispatchTimeouts;
  readonly transport: HerdrPatmatTransport;
  readonly dismissOnFinish?: boolean;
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

export function resolveReadOnlySandboxArgs(cli: string): readonly string[] {
  const custom = CLI_READ_ONLY_SANDBOX_FLAGS[cli.trim().toLowerCase()];
  return custom !== undefined ? [...custom] : [...DEFAULT_READ_ONLY_SANDBOX_FLAGS];
}

function parseFlagToken(token: string): {
  readonly name: string;
  readonly hasInlineValue: boolean;
} {
  const eqIndex = token.indexOf("=");
  if (eqIndex === -1) {
    return { name: token.trim().toLowerCase(), hasInlineValue: false };
  }
  return {
    name: token.slice(0, eqIndex).trim().toLowerCase(),
    hasInlineValue: true,
  };
}

function hasFollowingFlagValue(
  hasInlineValue: boolean,
  nextToken: string | undefined,
): boolean {
  return (
    !hasInlineValue &&
    nextToken !== undefined &&
    !nextToken.startsWith("-")
  );
}

function unsafeArgSkipCount(
  token: string,
  nextToken: string | undefined,
): number {
  const { name, hasInlineValue } = parseFlagToken(token);
  if (UNSAFE_READ_ONLY_STANDALONE_FLAGS.has(name)) {
    return 1;
  }
  if (UNSAFE_READ_ONLY_VALUE_FLAGS.has(name)) {
    return hasFollowingFlagValue(hasInlineValue, nextToken) ? 2 : 1;
  }
  return 0;
}

function stripUnsafeReadOnlyArgs(
  args: readonly string[],
): readonly string[] {
  const safe: string[] = [];
  let skipNext = false;
  for (const [index, token] of args.entries()) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    const skip = unsafeArgSkipCount(token, args[index + 1]);
    if (skip === 0) {
      safe.push(token);
    } else {
      skipNext = skip === 2;
    }
  }
  return safe;
}

function resolveRawAfkArgs(
  cli: string,
  afkArgs: AfkArgs | undefined,
  parentAfkArgs: readonly string[] | undefined,
): readonly string[] {
  if (afkArgs === undefined) {
    return [];
  }
  if (Array.isArray(afkArgs)) {
    return [...afkArgs];
  }
  if (afkArgs === "inherit-parent") {
    return parentAfkArgs !== undefined ? [...parentAfkArgs] : [];
  }
  const autoFlags = CLI_AUTO_AFK_FLAGS[cli.trim().toLowerCase()];
  return autoFlags !== undefined ? [...autoFlags] : [...DEFAULT_AUTO_AFK_FLAGS];
}

function resolveAfkArgs(
  cli: string,
  afkArgs: AfkArgs | undefined,
  options: ResolveTierCliArgsOptions | undefined,
): readonly string[] {
  const resolved = resolveRawAfkArgs(cli, afkArgs, options?.parentAfkArgs);
  return options?.readOnlySandbox === true
    ? stripUnsafeReadOnlyArgs(resolved)
    : resolved;
}

function resolveReasoningBudgetArgs(
  cli: string,
  reasoningBudget: ReasoningBudget | undefined,
  parentReasoningBudget: ReasoningBudget | undefined,
): readonly string[] {
  const effective =
    reasoningBudget === "inherit-parent"
      ? parentReasoningBudget
      : reasoningBudget;
  if (effective === undefined || !EXPLICIT_REASONING_BUDGETS.has(effective)) {
    return [];
  }
  const customFlag = CLI_REASONING_BUDGET_FLAGS[cli.trim().toLowerCase()];
  const flag =
    customFlag !== undefined ? customFlag : DEFAULT_REASONING_BUDGET_FLAG;
  return [flag, effective];
}

export function resolveTierCliArgs(
  tier: TierCliArgsInput,
  options?: ResolveTierCliArgsOptions,
): readonly string[] {
  return [
    ...resolveAfkArgs(tier.cli, tier.afkArgs, options),
    ...resolveReasoningBudgetArgs(
      tier.cli,
      tier.reasoningBudget,
      options?.parentReasoningBudget,
    ),
  ];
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

  const doneWait = await session.wait({
    until: "settled",
    timeoutMs: timeouts.completionTimeoutMs,
  });
  return buildCompletionOutcome(
    spec,
    session,
    askRes.askId,
    tagCheck.source,
    doneWait,
    timeouts.completionTimeoutMs,
  );
}

async function spawnSessionDirect(
  transport: HerdrPatmatTransport,
  request: SpawnAgentRequest,
): Promise<
  | { readonly ok: true; readonly session: AgentSession }
  | { readonly ok: false; readonly message: string }
> {
  try {
    const res = await transport.spawn(request);
    return res.ok
      ? { ok: true, session: res.session }
      : { ok: false, message: res.message };
  } catch (error) {
    return { ok: false, message: formatDispatchError(error) };
  }
}

export async function dispatchSubagent(
  input: DispatchSubagentInput,
): Promise<DispatchSubagentResult> {
  if (
    !isValidTimeoutMs(input.timeouts.ackTimeoutMs) ||
    !isValidTimeoutMs(input.timeouts.completionTimeoutMs)
  ) {
    return buildFailureResult(
      input.spec,
      "invalid_timeout",
      "ackTimeoutMs and completionTimeoutMs must be strictly positive finite numbers",
    );
  }

  const spawnRequest = buildSpawnAgentRequest(
    input.spec,
    input.timeouts.ackTimeoutMs,
  );
  if (input.dismissOnFinish === false) {
    const spawned = await spawnSessionDirect(input.transport, spawnRequest);
    if (!spawned.ok) {
      return buildFailureResult(
        input.spec,
        "spawn_failed",
        `Failed to spawn subagent "${input.spec.fullName}": ${spawned.message}`,
      );
    }
    return runSessionLifecycle(input, spawned.session);
  }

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
    return withResult.value;
  } catch (error) {
    return buildFailureResult(
      input.spec,
      "spawn_failed",
      `Failed to spawn subagent "${input.spec.fullName}": ${formatDispatchError(error)}`,
    );
  }
}
