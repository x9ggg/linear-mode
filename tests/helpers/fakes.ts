import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CliCommandResult, CliProbe } from "../../src/adapters/cli-probe.ts";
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
  readonly conclusion: "success" | "failure" | "skipped" | "pending";
  readonly trustedSource?: boolean;
}

export interface FakeGhBranchProtection {
  readonly requiredApprovals: number;
  readonly allowSquashMerge: boolean;
  readonly requireMergeQueue: boolean;
  readonly requiredChecks: readonly string[];
}

export interface FakeGhPr {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly headBranch: string;
  headSha: string;
  readonly baseBranch: string;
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
  mergePr(
    prNumber: number,
    options: { readonly method: "squash" | "merge"; readonly matchHeadCommit: string },
  ): { readonly ok: boolean; readonly error?: string; readonly state?: FakeGhPr["state"] };
  completeMergeQueue(prNumber: number, mergeCommitSha: string): void;
}

export function createFakeGh(): FakeGh {
  const issues = new Map<number, FakeGhIssue>();
  const prs = new Map<number, FakeGhPr>();
  const branchProtection = new Map<string, FakeGhBranchProtection>();
  const branchHeads = new Map<string, string>();
  let nextNumber = 1;

  return {
    createIssue(options) {
      const issue: FakeGhIssue = {
        number: nextNumber++,
        title: options.title,
        body: options.body,
        state: "OPEN",
        labels: [...(options.labels ?? [])],
        comments: [],
        blockedBy: [...(options.blockedBy ?? [])],
      };
      issues.set(issue.number, issue);
      return issue;
    },
    listIssues(options = {}) {
      const state = options.state ?? "open";
      const page = options.page ?? 1;
      const perPage = options.perPage ?? 30;
      const filtered = [...issues.values()].filter((issue) => {
        const stateOk =
          state === "all" ||
          (state === "open" && issue.state === "OPEN") ||
          (state === "closed" && issue.state === "CLOSED");
        const labelOk =
          options.label === undefined || issue.labels.includes(options.label);
        return stateOk && labelOk;
      });
      const start = (page - 1) * perPage;
      return filtered.slice(start, start + perPage);
    },
    viewIssue: (num) => issues.get(num),
    commentIssue(num, body) {
      issues.get(num)?.comments.push(body);
    },
    editIssueLabels(num, options) {
      const issue = issues.get(num);
      if (!issue) return;
      const removeSet = new Set(options.remove ?? []);
      issue.labels = issue.labels.filter((l) => !removeSet.has(l));
      for (const label of options.add ?? []) {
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
    },
    getBranchProtection: (branch) => branchProtection.get(branch),
    createPr(options) {
      if (!branchHeads.has(options.baseBranch)) {
        branchHeads.set(options.baseBranch, options.baseSha);
      }
      const pr: FakeGhPr = {
        number: nextNumber++,
        title: options.title,
        body: options.body,
        headBranch: options.headBranch,
        headSha: options.headSha,
        baseBranch: options.baseBranch,
        baseSha: options.baseSha,
        state: "OPEN",
        mergeable: true,
        approvals: 0,
        comments: [],
        checks: [],
      };
      prs.set(pr.number, pr);
      return pr;
    },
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
    mergePr(prNumber, options) {
      const pr = prs.get(prNumber);
      if (!pr) {
        return { ok: false, error: `PR #${prNumber} not found` };
      }
      if (pr.headSha !== options.matchHeadCommit) {
        return {
          ok: false,
          error: `Head SHA mismatch: expected ${options.matchHeadCommit}, actual ${pr.headSha}`,
        };
      }
      if (!pr.mergeable) {
        return { ok: false, error: `PR #${prNumber} has merge conflicts` };
      }
      const protection = branchProtection.get(pr.baseBranch);
      if (protection && options.method === "squash" && !protection.allowSquashMerge) {
        return { ok: false, error: "Squash merge is disabled by branch protection" };
      }
      if (protection && pr.approvals < protection.requiredApprovals) {
        return { ok: false, error: "Required external approvals not met" };
      }
      if (protection?.requireMergeQueue) {
        pr.state = "QUEUED";
        return { ok: true, state: "QUEUED" };
      }
      const landedSha = createHash("sha1")
        .update(`merged-${pr.number}-${pr.headSha}`)
        .digest("hex");
      pr.state = "MERGED";
      pr.mergeCommitSha = landedSha;
      branchHeads.set(pr.baseBranch, landedSha);
      return { ok: true, state: "MERGED" };
    },
    completeMergeQueue(prNumber, mergeCommitSha) {
      const pr = prs.get(prNumber);
      if (pr && pr.state === "QUEUED") {
        pr.state = "MERGED";
        pr.mergeCommitSha = mergeCommitSha;
        branchHeads.set(pr.baseBranch, mergeCommitSha);
      }
    },
  };
}
