import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CliCommandResult, CliProbe } from "../../src/adapters/cli-probe.ts";
import type {
  BranchProtectionPolicy,
  BranchProtectionQueryResult,
  CiCheckConclusion,
  ClosePullRequestInput,
  CreatePullRequestInput,
  CreatePullRequestResult,
  GitHubRemotePort,
  MergePrCommand,
  PullRequestSnapshot,
  RemoteMergeExecutionResult,
  RemotePrMergeStatus,
  UpdatePullRequestHeadInput,
} from "../../src/adapters/github.ts";
import type { AgentLifecycleState } from "../../src/domain/types.ts";

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export interface TempGitRepoOptions {
  readonly defaultBranch?: string;
  readonly empty?: boolean;
}

export interface TempGitRepo {
  readonly rootDir: string;
  readonly originDir: string;
  readonly workDir: string;
  readonly defaultBranch: string;
  commitFile(
    relativePath: string,
    content: string,
    message: string,
    repoDir?: string,
  ): string;
  push(branch?: string, repoDir?: string): void;
  headSha(repoDir?: string): string | null;
  createWorktree(
    worktreePath: string,
    branchName: string,
    startPoint?: string,
  ): void;
  removeWorktree(worktreePath: string): void;
  cleanup(): void;
}

export function createTempGitRepo(options: TempGitRepoOptions = {}): TempGitRepo {
  const defaultBranch = options.defaultBranch ?? "main";
  const rootDir = mkdtempSync(join(tmpdir(), "linear-mode-repo-"));
  const originDir = join(rootDir, "origin.git");
  const workDir = join(rootDir, "work");

  mkdirSync(originDir, { recursive: true });
  runGit(originDir, ["init", "--bare", "-b", defaultBranch]);

  runGit(rootDir, ["clone", originDir, workDir]);
  runGit(workDir, ["config", "user.name", "Linear Mode Test"]);
  runGit(workDir, ["config", "user.email", "test@linear-mode.local"]);

  const repo: TempGitRepo = {
    rootDir,
    originDir,
    workDir,
    defaultBranch,
    commitFile(relativePath, content, message, repoDir = workDir) {
      const fullPath = join(repoDir, relativePath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, "utf8");
      runGit(repoDir, ["add", relativePath]);
      runGit(repoDir, ["commit", "-m", message]);
      return runGit(repoDir, ["rev-parse", "HEAD"]);
    },
    push(branch = defaultBranch, repoDir = workDir) {
      runGit(repoDir, ["push", "-u", "origin", branch]);
    },
    headSha(repoDir = workDir) {
      try {
        return runGit(repoDir, ["rev-parse", "HEAD"]);
      } catch {
        return null;
      }
    },
    createWorktree(worktreePath, branchName, startPoint = defaultBranch) {
      runGit(workDir, [
        "worktree",
        "add",
        "-b",
        branchName,
        worktreePath,
        startPoint,
      ]);
    },
    removeWorktree(worktreePath) {
      runGit(workDir, ["worktree", "remove", "--force", worktreePath]);
    },
    cleanup() {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };

  if (!options.empty) {
    repo.commitFile(".gitkeep", "", "chore: initial commit");
    repo.push(defaultBranch);
  }

  return repo;
}

export interface FakeCliEntry {
  readonly path?: string;
  readonly version?: string;
}

export interface FakeCliProbe extends CliProbe {
  readonly probedClis: readonly string[];
}

export function createFakeCliProbe(
  installed: Readonly<Record<string, FakeCliEntry | false>>,
): FakeCliProbe {
  const probedClis: string[] = [];

  return {
    probedClis,
    probe(cliName: string): CliCommandResult {
      probedClis.push(cliName);
      const entry = installed[cliName];
      if (!entry) {
        return { found: false };
      }
      return {
        found: true,
        path: entry.path ?? `/usr/local/bin/${cliName}`,
        ...(entry.version !== undefined ? { version: entry.version } : {}),
      };
    },
  };
}

export interface FakeWorktreeRecord {
  readonly name: string;
  readonly path: string;
  readonly branch: string;
}

export interface FakeHerdrAgent {
  readonly id: string;
  readonly kind: string;
  readonly paneId: string;
  state: AgentLifecycleState;
}

export interface FakeNotification {
  readonly title: string;
  readonly body?: string;
  readonly sound?: "none" | "done" | "request";
}

export interface FakeHerdr {
  readonly worktrees: {
    list(): readonly FakeWorktreeRecord[];
    create(record: FakeWorktreeRecord): void;
    remove(name: string): boolean;
  };
  readonly agents: {
    register(agent: FakeHerdrAgent): void;
    list(): readonly FakeHerdrAgent[];
    get(id: string): FakeHerdrAgent | undefined;
    read(id: string): string;
    setState(id: string, state: AgentLifecycleState): void;
    wait(
      id: string,
      options: { readonly timeoutMs: number },
    ): { readonly state: AgentLifecycleState; readonly timedOut: boolean };
  };
  readonly panes: {
    list(): readonly string[];
    appendOutput(paneId: string, text: string): void;
    read(paneId: string): string;
    close(paneId: string): boolean;
  };
  readonly notifications: {
    show(notification: FakeNotification): void;
    list(): readonly FakeNotification[];
  };
}

export function createFakeHerdr(): FakeHerdr {
  const worktrees = new Map<string, FakeWorktreeRecord>();
  const agents = new Map<string, FakeHerdrAgent>();
  const paneOutputs = new Map<string, string>();
  const notifications: FakeNotification[] = [];

  return {
    worktrees: {
      list: () => [...worktrees.values()],
      create(record) {
        worktrees.set(record.name, record);
      },
      remove: (name) => worktrees.delete(name),
    },
    agents: {
      register(agent) {
        agents.set(agent.id, { ...agent });
        if (!paneOutputs.has(agent.paneId)) {
          paneOutputs.set(agent.paneId, "");
        }
      },
      list: () => [...agents.values()],
      get: (id) => agents.get(id),
      read(id) {
        const agent = agents.get(id);
        return agent ? (paneOutputs.get(agent.paneId) ?? "") : "";
      },
      setState(id, state) {
        const agent = agents.get(id);
        if (agent) {
          agent.state = state;
        }
      },
      wait(id, _options) {
        const agent = agents.get(id);
        const state = agent?.state ?? "unknown";
        const terminal = state === "done" || state === "idle" || state === "blocked";
        return { state, timedOut: !terminal };
      },
    },
    panes: {
      list: () => [...paneOutputs.keys()],
      appendOutput(paneId, text) {
        paneOutputs.set(paneId, (paneOutputs.get(paneId) ?? "") + text);
      },
      read: (paneId) => paneOutputs.get(paneId) ?? "",
      close(paneId) {
        for (const [id, agent] of agents.entries()) {
          if (agent.paneId === paneId) {
            agents.delete(id);
          }
        }
        return paneOutputs.delete(paneId);
      },
    },
    notifications: {
      show(notification) {
        notifications.push(notification);
      },
      list: () => [...notifications],
    },
  };
}

export interface FakePatmatAgent {
  readonly kind: string;
  readonly name: string;
  readonly fullName: string;
  readonly cwd: string;
  readonly role: string;
  readonly creatorPaneId: string;
  readonly paneId: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  doing: string;
}

export interface FakePatmatMessage {
  readonly id: string;
  readonly kind: "ask" | "reply" | "tell";
  readonly from: string;
  readonly target: string;
  readonly subject?: string;
  readonly re?: string;
  readonly body: string;
}

export interface FakePatmat {
  readonly messages: readonly FakePatmatMessage[];
  spawn(options: {
    readonly kind: string;
    readonly name: string;
    readonly fullName: string;
    readonly cwd: string;
    readonly role: string;
    readonly creatorPaneId: string;
    readonly args?: readonly string[];
    readonly env?: Readonly<Record<string, string | undefined>>;
  }): FakePatmatAgent;
  card(options: {
    readonly agent: string;
    readonly name?: string;
    readonly role?: string;
    readonly doing: string;
  }): void;
  who(): readonly FakePatmatAgent[];
  ask(options: {
    readonly from: string;
    readonly target: string;
    readonly subject?: string;
    readonly body: string;
  }): string;
  reply(options: {
    readonly from: string;
    readonly target: string;
    readonly re: string;
    readonly body: string;
  }): void;
  tell(options: {
    readonly from: string;
    readonly target: string;
    readonly body: string;
  }): void;
  dismiss(options: {
    readonly callerPaneId: string;
    readonly fullName: string;
    readonly force?: boolean;
  }): { readonly ok: boolean; readonly error?: string };
}

export function createFakePatmat(): FakePatmat {
  const agents = new Map<string, FakePatmatAgent>();
  const messages: FakePatmatMessage[] = [];
  let nextPaneNumber = 10;
  let nextMsgNumber = 1;

  return {
    messages,
    spawn(options) {
      const paneId = `w1:p${nextPaneNumber++}`;
      const record: FakePatmatAgent = {
        kind: options.kind,
        name: options.name,
        fullName: options.fullName,
        cwd: options.cwd,
        role: options.role,
        creatorPaneId: options.creatorPaneId,
        paneId,
        args: options.args ?? [],
        env: { ...(options.env ?? {}) },
        doing: "",
      };
      agents.set(options.fullName, record);
      return record;
    },
    card(options) {
      const agent = agents.get(options.agent);
      if (agent) {
        agent.doing = options.doing;
      }
    },
    who: () => [...agents.values()],
    ask(options) {
      const id = `ask-${nextMsgNumber++}`;
      messages.push({
        id,
        kind: "ask",
        from: options.from,
        target: options.target,
        ...(options.subject !== undefined ? { subject: options.subject } : {}),
        body: options.body,
      });
      return id;
    },
    reply(options) {
      messages.push({
        id: `msg-${nextMsgNumber++}`,
        kind: "reply",
        from: options.from,
        target: options.target,
        re: options.re,
        body: options.body,
      });
    },
    tell(options) {
      messages.push({
        id: `msg-${nextMsgNumber++}`,
        kind: "tell",
        from: options.from,
        target: options.target,
        body: options.body,
      });
    },
    dismiss(options) {
      const agent = agents.get(options.fullName);
      if (!agent) {
        return { ok: false, error: `Agent not found: ${options.fullName}` };
      }
      if (agent.creatorPaneId !== options.callerPaneId) {
        return {
          ok: false,
          error: `Only creator pane ${agent.creatorPaneId} may dismiss ${options.fullName}`,
        };
      }
      agents.delete(options.fullName);
      return { ok: true };
    },
  };
}

export interface FakeGhIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  state: "OPEN" | "CLOSED";
  labels: string[];
  comments: string[];
  readonly blockedBy: number[];
}

export interface FakeGhCheckRun {
  readonly name: string;
  readonly conclusion: CiCheckConclusion;
  readonly trustedSource?: boolean;
  readonly source?: string;
}

export interface FakeGhBranchProtection {
  readonly requiredApprovals: number;
  readonly allowSquashMerge: boolean;
  readonly requireMergeQueue: boolean;
  readonly requiredChecks: readonly string[];
  readonly hasDedicatedApprovalBot?: boolean;
}

export type FakeGhBranchProtectionError = Extract<
  BranchProtectionQueryResult,
  { readonly status: "auth_failed" | "command_failed" | "invalid_response" }
>;

export interface FakeGhOptions {
  readonly defaultChecks?: readonly FakeGhCheckRun[];
  readonly trustedCheckSources?: readonly string[];
  readonly hasDedicatedApprovalBot?: boolean;
  readonly allowSquashMerge?: boolean;
  readonly defaultBaseSha?: string;
}

export interface FakeGhClosedTicketIssue {
  readonly ticketId: string;
  readonly reason: string;
  readonly artifactIds: readonly string[];
}

export interface FakeGhRemoteOverrides {
  readonly onMerge?: (
    command: MergePrCommand,
  ) => RemoteMergeExecutionResult | undefined | void;
  readonly forceMergeError?: string;
  readonly statusSequence?: readonly (RemotePrMergeStatus | undefined)[];
  readonly omitCloseTicketIssue?: boolean;
  readonly onCreatePullRequest?: (
    input: CreatePullRequestInput,
  ) => CreatePullRequestResult | undefined | void;
  readonly defaultChecks?: readonly FakeGhCheckRun[];
}

export type FakeGhRemotePort = GitHubRemotePort & {
  closeTicketIssue(input: FakeGhClosedTicketIssue): void;
};

export type FakeGhControlledRemotePort = GitHubRemotePort & {
  closeTicketIssue?(input: FakeGhClosedTicketIssue): void;
  readonly getPrCalls: number;
  readonly statusCalls: number;
};

export interface FakeGhPr {
  readonly number: number;
  title: string;
  body: string;
  headBranch: string;
  headSha: string;
  baseBranch: string;
  baseSha: string;
  state: "OPEN" | "QUEUED" | "MERGED" | "CLOSED";
  mergeable: boolean;
  approvals: number;
  mergeCommitSha?: string;
  comments: string[];
  checks: FakeGhCheckRun[];
}

export interface FakeGh {
  createIssue(options: {
    readonly title: string;
    readonly body: string;
    readonly labels?: readonly string[];
    readonly blockedBy?: readonly number[];
  }): FakeGhIssue;
  listIssues(options?: {
    readonly state?: "open" | "closed" | "all";
    readonly label?: string;
    readonly page?: number;
    readonly perPage?: number;
  }): readonly FakeGhIssue[];
  viewIssue(number: number): FakeGhIssue | undefined;
  commentIssue(number: number, body: string): void;
  editIssueLabels(
    number: number,
    options: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  ): void;
  closeIssue(number: number): void;
  setBranchProtection(branch: string, policy: FakeGhBranchProtection): void;
  getBranchProtection(branch: string): FakeGhBranchProtection | undefined;
  setRepoAllowSquashMerge(allow: boolean): void;
  setBranchProtectionError(
    branch: string,
    error: FakeGhBranchProtectionError | undefined,
  ): void;
  createPr(options: {
    readonly title: string;
    readonly body: string;
    readonly headBranch: string;
    readonly headSha: string;
    readonly baseBranch: string;
    readonly baseSha: string;
  }): FakeGhPr;
  viewPr(number: number): FakeGhPr | undefined;
  commentPr(number: number, body: string): void;
  setCheckRuns(prNumber: number, checks: readonly FakeGhCheckRun[]): void;
  updatePrHead(prNumber: number, newHeadSha: string): void;
  advanceBase(branch: string, newBaseSha: string): void;
  getBaseSha(branch: string): string | undefined;
  setPrMergeable(prNumber: number, mergeable: boolean): void;
  setPrDequeue(prNumber: number, reason: string): void;
  mergePr(
    prNumber: number,
    options: { readonly method: "squash" | "merge"; readonly matchHeadCommit: string },
  ): { readonly ok: boolean; readonly error?: string; readonly state?: FakeGhPr["state"] };
  completeMergeQueue(prNumber: number, mergeCommitSha: string): void;
  readonly recordedMergeCommands: readonly MergePrCommand[];
  readonly recordedCreatedPrNumbers: readonly number[];
  readonly recordedClosedTicketIssues: readonly FakeGhClosedTicketIssue[];
  readonly remote: FakeGhRemotePort;
  asRemote(overrides?: FakeGhRemoteOverrides): FakeGhControlledRemotePort;
}

function normalizeFakeTrustedSources(
  sources: readonly string[] | undefined,
): readonly string[] | undefined {
  if (sources === undefined) {
    return undefined;
  }
  return sources.map((entry) => entry.trim()).filter((entry) => entry !== "");
}

function resolveFakeCheckTrusted(
  check: FakeGhCheckRun,
  trustedSources: readonly string[] | undefined,
): boolean {
  if (trustedSources !== undefined) {
    if (check.trustedSource === false || trustedSources.length === 0) {
      return false;
    }
    return check.source !== undefined && trustedSources.includes(check.source);
  }
  return check.trustedSource ?? true;
}

export function createFakeGh(options: FakeGhOptions = {}): FakeGh {
  const issues = new Map<number, FakeGhIssue>();
  const prs = new Map<number, FakeGhPr>();
  const branchProtection = new Map<string, FakeGhBranchProtection>();
  const branchProtectionErrors = new Map<string, FakeGhBranchProtectionError>();
  const branchHeads = new Map<string, string>();
  const dequeuedReasons = new Map<number, string>();
  const recordedMergeCommands: MergePrCommand[] = [];
  const recordedCreatedPrNumbers: number[] = [];
  const recordedClosedTicketIssues: FakeGhClosedTicketIssue[] = [];
  const trustedSources = normalizeFakeTrustedSources(options.trustedCheckSources);
  let repoAllowSquashMerge = options.allowSquashMerge ?? true;
  let nextNumber = 1;

  function queryBranchProtection(
    _repoId: string,
    branch: string,
  ): BranchProtectionQueryResult {
    const bpError = branchProtectionErrors.get(branch);
    if (bpError !== undefined) {
      return bpError;
    }
    const policy = branchProtection.get(branch);
    if (policy === undefined) {
      return {
        status: "unprotected",
        policy: {
          requiredApprovals: 0,
          allowSquashMerge: repoAllowSquashMerge,
          ...(options.hasDedicatedApprovalBot !== undefined
            ? { hasDedicatedApprovalBot: options.hasDedicatedApprovalBot }
            : {}),
        },
      };
    }
    const hasDedicatedApprovalBot =
      policy.hasDedicatedApprovalBot ?? options.hasDedicatedApprovalBot;
    const resolvedPolicy: BranchProtectionPolicy = {
      requiredApprovals: policy.requiredApprovals,
      allowSquashMerge: policy.allowSquashMerge,
      ...(policy.requireMergeQueue ? { requireMergeQueue: true } : {}),
      ...(policy.requiredChecks.length > 0
        ? { requiredChecks: [...policy.requiredChecks] }
        : {}),
      ...(hasDedicatedApprovalBot !== undefined
        ? { hasDedicatedApprovalBot }
        : {}),
    };
    return {
      status: "protected",
      policy: resolvedPolicy,
    };
  }

  function createPrRecord(prOptions: {
    readonly title: string;
    readonly body: string;
    readonly headBranch: string;
    readonly headSha: string;
    readonly baseBranch: string;
    readonly baseSha: string;
  }): FakeGhPr {
    if (!branchHeads.has(prOptions.baseBranch)) {
      branchHeads.set(
        prOptions.baseBranch,
        prOptions.baseSha || options.defaultBaseSha || prOptions.baseSha,
      );
    }
    const pr: FakeGhPr = {
      number: nextNumber++,
      title: prOptions.title,
      body: prOptions.body,
      headBranch: prOptions.headBranch,
      headSha: prOptions.headSha,
      baseBranch: prOptions.baseBranch,
      baseSha: prOptions.baseSha,
      state: "OPEN",
      mergeable: true,
      approvals: 0,
      comments: [],
      checks: [],
    };
    prs.set(pr.number, pr);
    return pr;
  }

  function mergePrInternal(
    prNumber: number,
    mergeOptions: {
      readonly method: "squash" | "merge";
      readonly matchHeadCommit: string;
    },
  ): {
    readonly ok: boolean;
    readonly error?: string;
    readonly state?: FakeGhPr["state"];
  } {
    const pr = prs.get(prNumber);
    if (!pr) {
      return { ok: false, error: `PR #${prNumber} not found` };
    }
    if (pr.state === "CLOSED" || pr.state === "MERGED") {
      return {
        ok: false,
        error: `Pull request #${prNumber} is already ${pr.state}`,
      };
    }
    if (pr.headSha !== mergeOptions.matchHeadCommit) {
      return {
        ok: false,
        error: `Head SHA mismatch: expected ${mergeOptions.matchHeadCommit}, actual ${pr.headSha}`,
      };
    }
    if (!pr.mergeable) {
      return { ok: false, error: `PR #${prNumber} has merge conflicts` };
    }
    const protection = branchProtection.get(pr.baseBranch);
    const effectiveAllowSquash = protection
      ? protection.allowSquashMerge
      : repoAllowSquashMerge;
    if (mergeOptions.method === "squash" && !effectiveAllowSquash) {
      return {
        ok: false,
        error: "Squash merge is disabled by branch protection",
      };
    }
    const effectiveBot =
      protection?.hasDedicatedApprovalBot ?? options.hasDedicatedApprovalBot;
    if (
      protection &&
      effectiveBot !== true &&
      pr.approvals < protection.requiredApprovals
    ) {
      return { ok: false, error: "Required external approvals not met" };
    }
    if (protection?.requireMergeQueue) {
      pr.state = "QUEUED";
      dequeuedReasons.delete(prNumber);
      return { ok: true, state: "QUEUED" };
    }
    const landedSha = createHash("sha1")
      .update(`merged-${pr.number}-${pr.headSha}`)
      .digest("hex");
    pr.state = "MERGED";
    pr.mergeCommitSha = landedSha;
    dequeuedReasons.delete(prNumber);
    branchHeads.set(pr.baseBranch, landedSha);
    return { ok: true, state: "MERGED" };
  }

  function buildFullRemoteAdapter(
    overrides: FakeGhRemoteOverrides = {},
  ): FakeGhRemotePort & {
    readonly getPrCalls: number;
    readonly statusCalls: number;
  } {
    const state = { getPrCalls: 0, statusCalls: 0 };
    const closeTicketIssue = (input: FakeGhClosedTicketIssue): void => {
      recordedClosedTicketIssues.push(input);
    };

    return {
      get getPrCalls() {
        return state.getPrCalls;
      },
      get statusCalls() {
        return state.statusCalls;
      },
      getBranchProtection: queryBranchProtection,
      getPullRequest(prNumber): PullRequestSnapshot | undefined {
        state.getPrCalls += 1;
        const pr = prs.get(prNumber);
        if (!pr) {
          return undefined;
        }
        const bpResult = queryBranchProtection("", pr.baseBranch);
        if (
          bpResult.status !== "protected" &&
          bpResult.status !== "unprotected"
        ) {
          throw new Error(bpResult.message);
        }
        return {
          prNumber: pr.number,
          headBranch: pr.headBranch,
          headSha: pr.headSha,
          baseBranch: pr.baseBranch,
          baseRefOid:
            branchHeads.get(pr.baseBranch) ??
            pr.baseSha ??
            options.defaultBaseSha ??
            pr.baseSha,
          state: pr.state,
          mergeable: pr.mergeable,
          checks: pr.checks.map((c) => ({
            name: c.name,
            conclusion: c.conclusion,
            trustedSource: resolveFakeCheckTrusted(c, trustedSources),
            ...(c.source !== undefined ? { source: c.source } : {}),
          })),
          branchProtection: bpResult.policy,
        };
      },
      mergePullRequest(command): RemoteMergeExecutionResult {
        recordedMergeCommands.push(command);
        const overrideRes = overrides.onMerge?.(command);
        if (overrideRes !== undefined) {
          return overrideRes;
        }
        if (overrides.forceMergeError !== undefined) {
          return { ok: false, error: overrides.forceMergeError };
        }
        const res = mergePrInternal(command.prNumber, {
          method: command.method,
          matchHeadCommit: command.matchHeadCommit,
        });
        if (!res.ok) {
          return { ok: false, error: res.error ?? "merge failed" };
        }
        if (res.state === "QUEUED") {
          return { ok: true, state: "QUEUED" };
        }
        const pr = prs.get(command.prNumber);
        if (pr === undefined || pr.mergeCommitSha === undefined) {
          return {
            ok: false,
            error: "missing mergeCommitSha after fake merge",
          };
        }
        return {
          ok: true,
          state: "MERGED",
          mergeCommitSha: pr.mergeCommitSha,
        };
      },
      getMergeStatus(prNumber): RemotePrMergeStatus | undefined {
        state.statusCalls += 1;
        if (overrides.statusSequence !== undefined) {
          const idx = Math.min(
            state.statusCalls - 1,
            overrides.statusSequence.length - 1,
          );
          return overrides.statusSequence[idx];
        }
        const pr = prs.get(prNumber);
        if (!pr) {
          return undefined;
        }
        const dequeueReason = dequeuedReasons.get(prNumber);
        if (pr.state === "OPEN" && dequeueReason !== undefined) {
          return {
            prNumber: pr.number,
            state: "DEQUEUED",
            baseBranch: pr.baseBranch,
            headSha: pr.headSha,
            dequeueReason,
          };
        }
        return {
          prNumber: pr.number,
          state: pr.state,
          baseBranch: pr.baseBranch,
          headSha: pr.headSha,
          ...(pr.mergeCommitSha !== undefined
            ? { mergeCommitSha: pr.mergeCommitSha }
            : {}),
        };
      },
      createPullRequest(input): CreatePullRequestResult {
        const overrideRes = overrides.onCreatePullRequest?.(input);
        if (overrideRes !== undefined) {
          recordedCreatedPrNumbers.push(overrideRes.prNumber);
          return overrideRes;
        }
        const marker = `<!-- idempotency-key:${input.idempotencyKey} -->`;
        const body = input.body.includes(marker)
          ? input.body
          : `${input.body}\n\n${marker}`;
        const pr = createPrRecord({
          title: input.title,
          body,
          headBranch: input.headBranch,
          headSha: input.headSha,
          baseBranch: input.baseBranch,
          baseSha: input.baseSha,
        });
        const checksToApply = overrides.defaultChecks ?? options.defaultChecks;
        if (checksToApply !== undefined) {
          pr.checks = [...checksToApply];
        }
        recordedCreatedPrNumbers.push(pr.number);
        return {
          prNumber: pr.number,
          headSha: pr.headSha,
          url: `https://github.com/x9ggg/linear-mode/pull/${pr.number}`,
        };
      },
      updatePullRequestHead(input: UpdatePullRequestHeadInput): void {
        const pr = prs.get(input.prNumber);
        if (!pr) {
          throw new Error(`PR #${input.prNumber} not found`);
        }
        pr.headSha = input.headSha;
        pr.headBranch = input.headBranch;
        if (input.title !== undefined) {
          pr.title = input.title;
        }
        if (input.body !== undefined) {
          pr.body = input.body;
        }
        if (input.baseBranch !== undefined) {
          pr.baseBranch = input.baseBranch;
        }
      },
      commentPullRequest(prNumber: number, body: string): void {
        const pr = prs.get(prNumber);
        if (!pr) {
          throw new Error(`PR #${prNumber} not found`);
        }
        pr.comments.push(body);
      },
      closePullRequest(input: ClosePullRequestInput): void {
        const pr = prs.get(input.prNumber);
        if (!pr) {
          throw new Error(`PR #${input.prNumber} not found`);
        }
        if (input.comment !== undefined) {
          pr.comments.push(input.comment);
        }
        if (pr.state !== "MERGED") {
          pr.state = "CLOSED";
          dequeuedReasons.delete(input.prNumber);
        }
      },
      closeTicketIssue,
    };
  }

  function buildRemoteAdapter(
    overrides: FakeGhRemoteOverrides = {},
  ): FakeGhControlledRemotePort {
    const fullAdapter = buildFullRemoteAdapter(overrides);
    if (overrides.omitCloseTicketIssue !== true) {
      return fullAdapter;
    }
    const { closeTicketIssue: _omitted, ...withoutClose } = fullAdapter;
    return withoutClose;
  }

  const defaultRemote: FakeGhRemotePort = buildFullRemoteAdapter();

  return {
    createIssue(issueOptions) {
      const issue: FakeGhIssue = {
        number: nextNumber++,
        title: issueOptions.title,
        body: issueOptions.body,
        state: "OPEN",
        labels: [...(issueOptions.labels ?? [])],
        comments: [],
        blockedBy: [...(issueOptions.blockedBy ?? [])],
      };
      issues.set(issue.number, issue);
      return issue;
    },
    listIssues(listOptions = {}) {
      const state = listOptions.state ?? "open";
      const page = listOptions.page ?? 1;
      const perPage = listOptions.perPage ?? 30;
      const filtered = [...issues.values()].filter((issue) => {
        const stateOk =
          state === "all" ||
          (state === "open" && issue.state === "OPEN") ||
          (state === "closed" && issue.state === "CLOSED");
        const labelOk =
          listOptions.label === undefined ||
          issue.labels.includes(listOptions.label);
        return stateOk && labelOk;
      });
      const start = (page - 1) * perPage;
      return filtered.slice(start, start + perPage);
    },
    viewIssue: (num) => issues.get(num),
    commentIssue(num, body) {
      issues.get(num)?.comments.push(body);
    },
    editIssueLabels(num, editOptions) {
      const issue = issues.get(num);
      if (!issue) return;
      const removeSet = new Set(editOptions.remove ?? []);
      issue.labels = issue.labels.filter((l) => !removeSet.has(l));
      for (const label of editOptions.add ?? []) {
        if (!issue.labels.includes(label)) {
          issue.labels.push(label);
        }
      }
    },
    closeIssue(num) {
      const issue = issues.get(num);
      if (issue) {
        issue.state = "CLOSED";
      }
    },
    setBranchProtection(branch, policy) {
      branchProtection.set(branch, policy);
      branchProtectionErrors.delete(branch);
    },
    getBranchProtection: (branch) => branchProtection.get(branch),
    setRepoAllowSquashMerge(allow) {
      repoAllowSquashMerge = allow;
    },
    setBranchProtectionError(branch, error) {
      if (error === undefined) {
        branchProtectionErrors.delete(branch);
      } else {
        branchProtectionErrors.set(branch, error);
      }
    },
    createPr: createPrRecord,
    viewPr: (num) => prs.get(num),
    commentPr(num, body) {
      prs.get(num)?.comments.push(body);
    },
    setCheckRuns(prNumber, checks) {
      const pr = prs.get(prNumber);
      if (pr) {
        pr.checks = [...checks];
      }
    },
    updatePrHead(prNumber, newHeadSha) {
      const pr = prs.get(prNumber);
      if (pr) {
        pr.headSha = newHeadSha;
      }
    },
    advanceBase(branch, newBaseSha) {
      branchHeads.set(branch, newBaseSha);
    },
    getBaseSha: (branch) => branchHeads.get(branch),
    setPrMergeable(prNumber, mergeable) {
      const pr = prs.get(prNumber);
      if (pr) {
        pr.mergeable = mergeable;
      }
    },
    setPrDequeue(prNumber, reason) {
      const pr = prs.get(prNumber);
      if (pr) {
        pr.state = "OPEN";
        dequeuedReasons.set(prNumber, reason);
      }
    },
    mergePr: mergePrInternal,
    completeMergeQueue(prNumber, mergeCommitSha) {
      const pr = prs.get(prNumber);
      if (pr && pr.state === "QUEUED") {
        pr.state = "MERGED";
        pr.mergeCommitSha = mergeCommitSha;
        dequeuedReasons.delete(prNumber);
        branchHeads.set(pr.baseBranch, mergeCommitSha);
      }
    },
    recordedMergeCommands,
    recordedCreatedPrNumbers,
    recordedClosedTicketIssues,
    remote: defaultRemote,
    asRemote: buildRemoteAdapter,
  };
}
