import type { AfkArgs, ReasoningBudget } from "../../domain/types.ts";

const CLI_AUTO_AFK_FLAGS: Readonly<Record<string, readonly string[]>> = {
  codex: ["-a", "never", "-s", "workspace-write"],
  claude: ["--dangerously-skip-permissions"],
  gemini: ["--yolo"],
  agy: ["--dangerously-skip-permissions"],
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

interface CliReasoningBudgetSpec {
  readonly flag: string;
  readonly valuePrefix?: string;
  readonly unsupportedLevels?: ReadonlySet<string>;
}

const CLI_REASONING_BUDGET_SPECS: Readonly<
  Record<string, CliReasoningBudgetSpec>
> = {
  codex: { flag: "-c", valuePrefix: "model_reasoning_effort=" },
  claude: { flag: "--effort" },
  gemini: { flag: "--thinking-budget" },
  agy: { flag: "--effort", unsupportedLevels: new Set<string>(["none"]) },
  grok: { flag: "--reasoning-effort" },
};

const DEFAULT_REASONING_BUDGET_SPEC: CliReasoningBudgetSpec = {
  flag: "--reasoning-effort",
};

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

function formatReasoningBudgetArgs(
  cli: string,
  level: string,
): readonly string[] {
  const spec =
    CLI_REASONING_BUDGET_SPECS[cli.trim().toLowerCase()] ??
    DEFAULT_REASONING_BUDGET_SPEC;
  if (spec.unsupportedLevels?.has(level) === true) {
    return [];
  }
  const value =
    spec.valuePrefix !== undefined ? `${spec.valuePrefix}${level}` : level;
  return [spec.flag, value];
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
  return formatReasoningBudgetArgs(cli, effective);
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
