export interface BranchProtectionPolicy {
  readonly requiredApprovals: number;
  readonly allowSquashMerge: boolean;
  readonly requireMergeQueue?: boolean;
  readonly requiredChecks?: readonly string[];
  readonly hasDedicatedApprovalBot?: boolean;
}

export type BranchProtectionQueryResult =
  | {
      readonly status: "protected";
      readonly policy: BranchProtectionPolicy;
    }
  | {
      readonly status: "unprotected";
      readonly policy: BranchProtectionPolicy;
    }
  | {
      readonly status: "auth_failed";
      readonly message: string;
      readonly statusCode?: number;
    }
  | {
      readonly status: "command_failed";
      readonly message: string;
      readonly timedOut?: boolean;
    }
  | {
      readonly status: "invalid_response";
      readonly message: string;
    };

export type CiCheckConclusion =
  | "success"
  | "pass"
  | "failure"
  | "skipped"
  | "pending"
  | "cancelled"
  | "timed_out"
  | "neutral";

export interface CiCheckRun {
  readonly name: string;
  readonly conclusion: CiCheckConclusion;
  readonly trustedSource: boolean;
  readonly source?: string;
}

export interface PullRequestSnapshot {
  readonly prNumber: number;
  readonly headBranch: string;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly baseRefOid: string;
  readonly state: "OPEN" | "QUEUED" | "MERGED" | "CLOSED";
  readonly mergeable: boolean;
  readonly checks: readonly CiCheckRun[];
  readonly branchProtection?: BranchProtectionPolicy;
}

export interface MergePrCommand {
  readonly prNumber: number;
  readonly method: "squash";
  readonly matchHeadCommit: string;
  readonly idempotencyKey: string;
}

export type RemoteMergeExecutionResult =
  | {
      readonly ok: true;
      readonly state: "MERGED";
      readonly mergeCommitSha: string;
    }
  | {
      readonly ok: true;
      readonly state: "QUEUED";
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface RemotePrMergeStatus {
  readonly prNumber: number;
  readonly state: "OPEN" | "QUEUED" | "DEQUEUED" | "MERGED" | "CLOSED";
  readonly baseBranch: string;
  readonly headSha: string;
  readonly mergeCommitSha?: string;
  readonly dequeueReason?: string;
}

export interface CreatePullRequestInput {
  readonly ticketId: string;
  readonly title: string;
  readonly body: string;
  readonly headBranch: string;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly idempotencyKey: string;
}

export interface CreatePullRequestResult {
  readonly prNumber: number;
  readonly headSha: string;
  readonly url?: string;
}

export interface UpdatePullRequestHeadInput {
  readonly prNumber: number;
  readonly headBranch: string;
  readonly headSha: string;
  readonly title?: string;
  readonly body?: string;
  readonly baseBranch?: string;
}

export interface ClosePullRequestInput {
  readonly prNumber: number;
  readonly comment?: string;
  readonly deleteBranch?: boolean;
}

export interface CreateIssueInput {
  readonly specId: string;
  readonly ticketKey: string;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly blockedByIssueNumbers: readonly number[];
  readonly idempotencyKey: string;
}

export interface CreateIssueResult {
  readonly issueNumber: number;
  readonly url?: string;
}

export interface BranchProtectionPort {
  getBranchProtection(
    repoId: string,
    branch: string,
  ): Promise<BranchProtectionQueryResult> | BranchProtectionQueryResult;
}

export interface MergeGateRemotePort {
  getPullRequest(
    prNumber: number,
  ): Promise<PullRequestSnapshot | undefined> | PullRequestSnapshot | undefined;
  mergePullRequest(
    command: MergePrCommand,
  ): Promise<RemoteMergeExecutionResult> | RemoteMergeExecutionResult;
  getMergeStatus(
    prNumber: number,
  ): Promise<RemotePrMergeStatus | undefined> | RemotePrMergeStatus | undefined;
}

export interface PullRequestLifecyclePort {
  createPullRequest(
    input: CreatePullRequestInput,
  ): Promise<CreatePullRequestResult> | CreatePullRequestResult;
  updatePullRequestHead(
    input: UpdatePullRequestHeadInput,
  ): Promise<void> | void;
  commentPullRequest(prNumber: number, body: string): Promise<void> | void;
  closePullRequest(input: ClosePullRequestInput): Promise<void> | void;
}

export interface IssueLifecyclePort {
  createIssue(
    input: CreateIssueInput,
  ): Promise<CreateIssueResult> | CreateIssueResult;
  ensureLabels?(labels: readonly string[]): Promise<void> | void;
}

export type GitHubRemotePort = BranchProtectionPort &
  MergeGateRemotePort &
  PullRequestLifecyclePort;
