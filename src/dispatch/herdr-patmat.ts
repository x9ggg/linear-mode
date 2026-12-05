import type {
  AfkArgs,
  AgentLifecycleState,
  ReasoningBudget,
  RoleName,
} from "../domain/types.ts";
import { isNonEmptyString, isPositiveSafeInt } from "../ledger/ledger.ts";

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
}

export interface DispatchTimeouts {
  readonly ackTimeoutMs: number;
  readonly completionTimeoutMs: number;
}

export interface SpawnedSubagentHandle {
  readonly agentId: string;
  readonly fullName: string;
  readonly paneId: string;
  readonly creatorPaneId: string;
}

export type AckReceiptResult =
  | {
      readonly acked: true;
      readonly source?: "patmat_card" | "patmat_reply";
      readonly tagText?: string;
    }
  | {
      readonly acked: false;
      readonly timedOut?: boolean;
      readonly tagText?: string;
    };

export interface SubagentCompletionResult {
  readonly completed: boolean;
  readonly timedOut: boolean;
  readonly state: AgentLifecycleState;
  readonly replyBody?: string;
  readonly error?: string;
}

export interface DispatchTaskMessage {
  readonly from: string;
  readonly subject: string;
  readonly body: string;
  readonly taskTag: DispatchTaskTag;
  readonly formattedTag: string;
}

export interface HerdrPatmatTransport {
  spawn(
    spec: RoleSpawnSpec,
  ): Promise<SpawnedSubagentHandle> | SpawnedSubagentHandle;
  sendTask(
    handle: SpawnedSubagentHandle,
    message: DispatchTaskMessage,
  ): Promise<{ readonly askId: string }> | { readonly askId: string };
  waitForAck(
    handle: SpawnedSubagentHandle,
    expectedTag: string,
    askId: string,
    timeoutMs: number,
  ): Promise<AckReceiptResult> | AckReceiptResult;
  waitForCompletion(
    handle: SpawnedSubagentHandle,
    askId: string,
    timeoutMs: number,
  ): Promise<SubagentCompletionResult> | SubagentCompletionResult;
  dismiss?(handle: SpawnedSubagentHandle): Promise<void> | void;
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
      readonly handle: SpawnedSubagentHandle;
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
      readonly handle?: SpawnedSubagentHandle;
      readonly askId?: string;
      readonly reason: string;
    };

export function formatDispatchTaskTag(tag: DispatchTaskTag): string {
  if (
    !isNonEmptyString(tag.runId) ||
    !isNonEmptyString(tag.ticketId) ||
    !isPositiveSafeInt(tag.attempt) ||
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

export function stripUnsafeReadOnlyArgs(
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
  };
}

function isValidTimeoutMs(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function buildFailureResult(
  spec: RoleSpawnSpec,
  status: DispatchFailureStatus,
  reason: string,
  extra?: {
    readonly handle?: SpawnedSubagentHandle;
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

async function raceWithTimeout<T>(
  operation: () => Promise<T> | T,
  timeoutMs: number,
  onTimeout: () => T,
): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<T>((resolveTimeout) => {
    timerId = setTimeout(() => {
      resolveTimeout(onTimeout());
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(operation), timeoutPromise]);
  } finally {
    clearTimeout(timerId);
  }
}

function verifyAckReceipt(
  receipt: AckReceiptResult,
  expectedTag: string,
): { readonly valid: true; readonly source: "patmat_card" | "patmat_reply" } | { readonly valid: false; readonly reason: string } {
  if (!receipt.acked) {
    return {
      valid: false,
      reason: `Subagent did not ACK dispatch ${expectedTag} before bounded ACK timeout`,
    };
  }
  if (receipt.tagText === undefined || !receipt.tagText.includes(expectedTag)) {
    return {
      valid: false,
      reason: `Subagent ACK did not contain matching task tag ${expectedTag}`,
    };
  }
  return {
    valid: true,
    source: receipt.source !== undefined ? receipt.source : "patmat_reply",
  };
}

function classifyCompletion(
  spec: RoleSpawnSpec,
  handle: SpawnedSubagentHandle,
  askId: string,
  ackSource: "patmat_card" | "patmat_reply",
  completion: SubagentCompletionResult,
  timeoutMs: number,
): DispatchSubagentResult {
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
      state: completion.state,
      replyBody:
        completion.replyBody !== undefined ? completion.replyBody : "",
    };
  }
  if (completion.timedOut) {
    return buildFailureResult(
      spec,
      "completion_timeout",
      `Subagent "${handle.fullName}" exceeded bounded completion timeout (${timeoutMs}ms)`,
      { handle, askId },
    );
  }
  const detail =
    completion.error !== undefined
      ? completion.error
      : `final state "${completion.state}"`;
  return buildFailureResult(
    spec,
    "execution_failed",
    `Subagent "${handle.fullName}" failed execution: ${detail}`,
    { handle, askId },
  );
}

async function runSpawnedLifecycle(
  input: DispatchSubagentInput,
  handle: SpawnedSubagentHandle,
): Promise<DispatchSubagentResult> {
  const { spec, timeouts, transport } = input;
  const taggedSubject = `${spec.formattedTag} ${input.subject}`;
  const taggedBody = `${spec.formattedTag}\n${input.prompt}`;
  const { askId } = await transport.sendTask(handle, {
    from: input.from,
    subject: taggedSubject,
    body: taggedBody,
    taskTag: spec.taskTag,
    formattedTag: spec.formattedTag,
  });

  const ackReceipt = await raceWithTimeout<AckReceiptResult>(
    () =>
      transport.waitForAck(
        handle,
        spec.formattedTag,
        askId,
        timeouts.ackTimeoutMs,
      ),
    timeouts.ackTimeoutMs,
    () => ({ acked: false }),
  );
  const ackCheck = verifyAckReceipt(ackReceipt, spec.formattedTag);
  if (!ackCheck.valid) {
    return buildFailureResult(spec, "delivery_unacked", ackCheck.reason, {
      handle,
      askId,
    });
  }

  const completion = await raceWithTimeout(
    () =>
      transport.waitForCompletion(handle, askId, timeouts.completionTimeoutMs),
    timeouts.completionTimeoutMs,
    () => ({ completed: false, timedOut: true, state: "unknown" as const }),
  );
  return classifyCompletion(
    spec,
    handle,
    askId,
    ackCheck.source,
    completion,
    timeouts.completionTimeoutMs,
  );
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

  let handle: SpawnedSubagentHandle;
  try {
    handle = await input.transport.spawn(input.spec);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return buildFailureResult(
      input.spec,
      "spawn_failed",
      `Failed to spawn subagent "${input.spec.fullName}": ${message}`,
    );
  }

  try {
    return await runSpawnedLifecycle(input, handle);
  } finally {
    if (input.dismissOnFinish !== false && input.transport.dismiss) {
      await input.transport.dismiss(handle);
    }
  }
}
