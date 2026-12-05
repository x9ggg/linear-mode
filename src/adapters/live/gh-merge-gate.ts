import type {
  CiCheckConclusion,
  CiCheckRun,
  MergeGateRemoteAdapter,
  MergePrCommand,
  PullRequestBranchProtection,
  PullRequestSnapshot,
  RemoteMergeExecutionResult,
  RemotePrMergeStatus,
} from "../../gate/merge-gate.ts";
import { isNonEmptyString, isValidGitSha } from "../../ledger/ledger.ts";
import type { PreflightBranchProtectionProbe } from "../../preflight/probe.ts";
import { isPlainRecord } from "../../state/checkpoint.ts";
import {
  createGhBranchProtectionProbe,
  isValidRepoSlug,
} from "./gh-branch-protection.ts";
import {
  firstStringField,
  parseJsonSafe,
  walkRecordPath,
} from "./json-helpers.ts";
import {
  buildCommandOptions,
  createSpawnLiveRunner,
  type LiveCommandOptions,
  type LiveCommandResult,
  type LiveCommandRunner,
  summarizeCommandFailure,
} from "./runner.ts";

const GITHUB_PR_URL_REPO_PATTERN =
  /^https?:\/\/[^/]+\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/\d+/i;
const PR_NOT_FOUND_PATTERN =
  /\b404\b|could not resolve to a pullrequest|no pull requests found|not found/i;
const MERGE_QUEUED_OUTPUT_PATTERN = /merge queue|\bqueued\b/i;

const PR_VIEW_JSON_FIELDS =
  "number,url,headRefName,headRefOid,baseRefName,baseRefOid,state,mergeable,mergeCommit,statusCheckRollup,reviewDecision";
const MERGE_STATUS_JSON_FIELDS =
  "number,url,state,baseRefName,headRefOid,mergeCommit";
const MERGE_QUEUE_GRAPHQL_QUERY =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { mergeQueueEntry { state position } } } }";

const CHECK_CONCLUSION_MAP: ReadonlyMap<string, CiCheckConclusion> = new Map([
  ["SUCCESS", "success"],
  ["PASS", "pass"],
  ["FAILURE", "failure"],
  ["ERROR", "failure"],
  ["ACTION_REQUIRED", "failure"],
  ["STARTUP_FAILURE", "failure"],
  ["SKIPPED", "skipped"],
  ["CANCELLED", "cancelled"],
  ["TIMED_OUT", "timed_out"],
  ["NEUTRAL", "neutral"],
  ["STALE", "neutral"],
  ["PENDING", "pending"],
  ["EXPECTED", "pending"],
  ["QUEUED", "pending"],
  ["IN_PROGRESS", "pending"],
  ["WAITING", "pending"],
  ["REQUESTED", "pending"],
]);

const PR_SNAPSHOT_STATE_MAP: ReadonlyMap<string, PullRequestSnapshot["state"]> =
  new Map([
    ["OPEN", "OPEN"],
    ["QUEUED", "QUEUED"],
    ["MERGED", "MERGED"],
    ["CLOSED", "CLOSED"],
  ]);

const DEQUEUED_QUEUE_STATES = new Set<string>([
  "UNMERGEABLE",
  "DEQUEUED",
  "REMOVED",
]);

export interface GhMergeGateRemoteAdapterOptions {
  readonly repoId?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly branchProtectionProbe?: PreflightBranchProtectionProbe;
  readonly hasDedicatedApproverBot?: boolean;
  readonly trustedCheckSources?: readonly string[];
}

function buildGhRepoArgs(repoId: string | undefined): readonly string[] {
  return isNonEmptyString(repoId) ? ["--repo", repoId.trim()] : [];
}

function isNotFoundGhPrError(result: LiveCommandResult): boolean {
  const combined = `${result.stderr}\n${result.stdout}`;
  return PR_NOT_FOUND_PATTERN.test(combined);
}

function parseGhPrJson(
  runner: LiveCommandRunner,
  prNumber: number,
  fields: string,
  repoId: string | undefined,
  cmdOpts: LiveCommandOptions,
): Record<string, unknown> | undefined {
  const args = [
    "pr",
    "view",
    String(prNumber),
    "--json",
    fields,
    ...buildGhRepoArgs(repoId),
  ];
  const res = runner("gh", args, cmdOpts);
  if (!res.ok) {
    if (isNotFoundGhPrError(res)) {
      return undefined;
    }
    throw new Error(
      `gh pr view failed for PR #${prNumber}: ${summarizeCommandFailure(res)}`,
    );
  }
  const parsed = parseJsonSafe(res.stdout);
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    throw new Error(
      `gh pr view returned invalid JSON payload for PR #${prNumber}`,
    );
  }
  return parsed.value;
}

function mapCheckConclusion(entry: Record<string, unknown>): CiCheckConclusion {
  const raw =
    firstStringField([entry], ["conclusion", "state", "status"]) ?? "";
  const mapped = CHECK_CONCLUSION_MAP.get(raw.toUpperCase());
  return mapped !== undefined ? mapped : "failure";
}

function extractCheckSource(entry: Record<string, unknown>): string | undefined {
  const app = isPlainRecord(entry.app) ? entry.app : undefined;
  return firstStringField(
    [app, entry],
    ["slug", "workflowName", "detailsUrl", "targetUrl"],
  );
}

function normalizeTrustedSources(
  trustedSources: readonly string[] | undefined,
): readonly string[] {
  if (trustedSources === undefined) {
    return [];
  }
  return trustedSources
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function isCheckTrusted(
  entry: Record<string, unknown>,
  source: string | undefined,
  trustedSources: readonly string[],
): boolean {
  if (entry.trustedSource === false || trustedSources.length === 0) {
    return false;
  }
  return source !== undefined && trustedSources.includes(source);
}

function mapStatusCheckRollup(
  rawRollup: unknown,
  trustedSources: readonly string[],
): readonly CiCheckRun[] {
  if (!Array.isArray(rawRollup)) {
    return [];
  }
  const checks: CiCheckRun[] = [];
  for (const item of rawRollup) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const name = firstStringField([item], ["name", "context"]);
    if (name === undefined) {
      continue;
    }
    const source = extractCheckSource(item);
    checks.push({
      name,
      conclusion: mapCheckConclusion(item),
      trustedSource: isCheckTrusted(item, source, trustedSources),
      ...(source !== undefined ? { source } : {}),
    });
  }
  return checks;
}

function inferRepoIdFromPrDoc(
  doc: Record<string, unknown>,
  configuredRepoId: string | undefined,
): string | undefined {
  if (isNonEmptyString(configuredRepoId)) {
    return configuredRepoId.trim();
  }
  if (typeof doc.url === "string") {
    const match = GITHUB_PR_URL_REPO_PATTERN.exec(doc.url.trim());
    if (match !== null && match[1] !== undefined) {
      return match[1];
    }
  }
  return undefined;
}

function splitRepoSlug(
  repoId: string | undefined,
): { readonly owner: string; readonly name: string } | undefined {
  if (repoId === undefined || !isValidRepoSlug(repoId)) {
    return undefined;
  }
  const slashIndex = repoId.indexOf("/");
  return {
    owner: repoId.slice(0, slashIndex),
    name: repoId.slice(slashIndex + 1),
  };
}

function parseGraphqlPullRequestNode(
  rawStdout: string,
  prNumber: number,
): Record<string, unknown> {
  const parsed = parseJsonSafe(rawStdout);
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    throw new Error(
      `gh api graphql returned invalid JSON payload for PR #${prNumber} mergeQueueEntry lookup`,
    );
  }
  if (Array.isArray(parsed.value.errors) && parsed.value.errors.length > 0) {
    throw new Error(
      `gh api graphql returned GraphQL errors for PR #${prNumber} mergeQueueEntry lookup`,
    );
  }
  const pullRequest = walkRecordPath(parsed.value, [
    "data",
    "repository",
    "pullRequest",
  ]);
  if (pullRequest === undefined) {
    throw new Error(
      `gh api graphql response for PR #${prNumber} is missing data.repository.pullRequest`,
    );
  }
  return pullRequest;
}

function extractGraphqlMergeQueueEntry(
  rawStdout: string,
  prNumber: number,
): Record<string, unknown> | undefined {
  const pullRequest = parseGraphqlPullRequestNode(rawStdout, prNumber);
  const entry = pullRequest.mergeQueueEntry;
  if (entry === null || entry === undefined) {
    return undefined;
  }
  if (!isPlainRecord(entry)) {
    throw new Error(
      `gh api graphql returned malformed mergeQueueEntry for PR #${prNumber}`,
    );
  }
  return entry;
}

function fetchGhMergeQueueEntry(
  prNumber: number,
  doc: Record<string, unknown>,
  runner: LiveCommandRunner,
  repoId: string | undefined,
  cmdOpts: LiveCommandOptions,
): Record<string, unknown> | undefined {
  if (isPlainRecord(doc.mergeQueueEntry)) {
    return doc.mergeQueueEntry;
  }
  const rawState =
    typeof doc.state === "string" ? doc.state.trim().toUpperCase() : "";
  if (rawState !== "OPEN") {
    return undefined;
  }
  const slug = splitRepoSlug(inferRepoIdFromPrDoc(doc, repoId));
  if (slug === undefined) {
    return undefined;
  }
  const res = runner(
    "gh",
    [
      "api",
      "graphql",
      "-f",
      `query=${MERGE_QUEUE_GRAPHQL_QUERY}`,
      "-f",
      `owner=${slug.owner}`,
      "-f",
      `name=${slug.name}`,
      "-F",
      `number=${prNumber}`,
    ],
    cmdOpts,
  );
  if (!res.ok) {
    throw new Error(
      `gh api graphql mergeQueueEntry lookup failed for PR #${prNumber}: ${summarizeCommandFailure(res)}`,
    );
  }
  return extractGraphqlMergeQueueEntry(res.stdout, prNumber);
}

function resolveSnapshotState(
  doc: Record<string, unknown>,
  mergeQueueEntry: Record<string, unknown> | undefined,
): PullRequestSnapshot["state"] {
  const rawState =
    typeof doc.state === "string" ? doc.state.trim().toUpperCase() : "OPEN";
  if (rawState === "OPEN" && mergeQueueEntry !== undefined) {
    return "QUEUED";
  }
  return PR_SNAPSHOT_STATE_MAP.get(rawState) ?? "OPEN";
}

function resolveMergeQueueEntryState(entry: Record<string, unknown>): {
  readonly state: RemotePrMergeStatus["state"];
  readonly dequeueReason?: string;
} {
  const entryState =
    firstStringField([entry], ["state"])?.toUpperCase() ?? "";
  if (DEQUEUED_QUEUE_STATES.has(entryState)) {
    const reason =
      firstStringField([entry], ["dequeueReason", "reason"]) ??
      `Merge Queue entry state: ${entryState}`;
    return { state: "DEQUEUED", dequeueReason: reason };
  }
  return { state: "QUEUED" };
}

function resolveMergeStatusState(
  doc: Record<string, unknown>,
  mergeQueueEntry: Record<string, unknown> | undefined,
): {
  readonly state: RemotePrMergeStatus["state"];
  readonly dequeueReason?: string;
} {
  const rawState =
    typeof doc.state === "string" ? doc.state.trim().toUpperCase() : "OPEN";
  if (rawState === "MERGED" || rawState === "CLOSED") {
    return { state: rawState };
  }
  if (rawState === "DEQUEUED") {
    const reason = firstStringField([doc], ["dequeueReason"]);
    return {
      state: "DEQUEUED",
      ...(reason !== undefined ? { dequeueReason: reason } : {}),
    };
  }
  if (mergeQueueEntry !== undefined) {
    return resolveMergeQueueEntryState(mergeQueueEntry);
  }
  return { state: rawState === "QUEUED" ? "QUEUED" : "OPEN" };
}

function extractMergeCommitSha(doc: Record<string, unknown>): string | undefined {
  if (isPlainRecord(doc.mergeCommit) && isNonEmptyString(doc.mergeCommit.oid)) {
    return doc.mergeCommit.oid.trim();
  }
  return undefined;
}

function selectBranchProtectionProbe(
  resolvedRepoId: string | undefined,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  options: GhMergeGateRemoteAdapterOptions,
): PreflightBranchProtectionProbe | undefined {
  if (options.branchProtectionProbe !== undefined) {
    return options.branchProtectionProbe;
  }
  if (resolvedRepoId === undefined) {
    return undefined;
  }
  return createGhBranchProtectionProbe(resolvedRepoId, runner, {
    ...cmdOpts,
    ...(options.hasDedicatedApproverBot !== undefined
      ? { hasDedicatedApprovalBot: options.hasDedicatedApproverBot }
      : {}),
  });
}

async function resolvePrBranchProtection(
  doc: Record<string, unknown>,
  baseBranch: string,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  options: GhMergeGateRemoteAdapterOptions,
): Promise<PullRequestBranchProtection | undefined> {
  const resolvedRepoId = inferRepoIdFromPrDoc(doc, options.repoId);
  const probe = selectBranchProtectionProbe(
    resolvedRepoId,
    runner,
    cmdOpts,
    options,
  );
  if (probe === undefined) {
    return undefined;
  }
  const policy = await probe.getBranchProtection(
    resolvedRepoId ?? "",
    baseBranch,
  );
  if (policy === undefined) {
    return undefined;
  }
  const hasBot =
    policy.hasDedicatedApprovalBot ?? options.hasDedicatedApproverBot;
  return {
    requiredApprovingReviewCount: policy.requiredApprovals,
    ...(hasBot !== undefined ? { hasDedicatedApproverBot: hasBot } : {}),
  };
}

function requirePrStringField(
  doc: Record<string, unknown>,
  field: string,
  prNumber: number,
): string {
  const value = firstStringField([doc], [field]);
  if (value === undefined) {
    throw new Error(
      `gh pr view response for PR #${prNumber} is missing required field "${field}"`,
    );
  }
  return value;
}

function buildRemoteMergeStatus(
  doc: Record<string, unknown>,
  prNumber: number,
  mergeQueueEntry: Record<string, unknown> | undefined,
): RemotePrMergeStatus {
  const baseBranch = requirePrStringField(doc, "baseRefName", prNumber);
  const headSha = requirePrStringField(doc, "headRefOid", prNumber);
  const resolvedState = resolveMergeStatusState(doc, mergeQueueEntry);
  const mergeCommitSha = extractMergeCommitSha(doc);
  return {
    prNumber: typeof doc.number === "number" ? doc.number : prNumber,
    state: resolvedState.state,
    baseBranch,
    headSha,
    ...(mergeCommitSha !== undefined ? { mergeCommitSha } : {}),
    ...(resolvedState.dequeueReason !== undefined
      ? { dequeueReason: resolvedState.dequeueReason }
      : {}),
  };
}

function fetchGhMergeStatus(
  prNumber: number,
  runner: LiveCommandRunner,
  repoId: string | undefined,
  cmdOpts: LiveCommandOptions,
): RemotePrMergeStatus | undefined {
  const doc = parseGhPrJson(
    runner,
    prNumber,
    MERGE_STATUS_JSON_FIELDS,
    repoId,
    cmdOpts,
  );
  if (doc === undefined) {
    return undefined;
  }
  const mergeQueueEntry = fetchGhMergeQueueEntry(
    prNumber,
    doc,
    runner,
    repoId,
    cmdOpts,
  );
  return buildRemoteMergeStatus(doc, prNumber, mergeQueueEntry);
}

async function fetchGhPullRequest(
  prNumber: number,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  options: GhMergeGateRemoteAdapterOptions,
  trustedSources: readonly string[],
): Promise<PullRequestSnapshot | undefined> {
  const doc = parseGhPrJson(
    runner,
    prNumber,
    PR_VIEW_JSON_FIELDS,
    options.repoId,
    cmdOpts,
  );
  if (doc === undefined) {
    return undefined;
  }
  const headBranch = requirePrStringField(doc, "headRefName", prNumber);
  const headSha = requirePrStringField(doc, "headRefOid", prNumber);
  const baseBranch = requirePrStringField(doc, "baseRefName", prNumber);
  const baseRefOid = requirePrStringField(doc, "baseRefOid", prNumber);
  const mergeQueueEntry = fetchGhMergeQueueEntry(
    prNumber,
    doc,
    runner,
    options.repoId,
    cmdOpts,
  );
  const branchProtection = await resolvePrBranchProtection(
    doc,
    baseBranch,
    runner,
    cmdOpts,
    options,
  );
  return {
    prNumber: typeof doc.number === "number" ? doc.number : prNumber,
    headBranch,
    headSha,
    baseBranch,
    baseRefOid,
    state: resolveSnapshotState(doc, mergeQueueEntry),
    mergeable: doc.mergeable === "MERGEABLE" || doc.mergeable === true,
    checks: mapStatusCheckRollup(doc.statusCheckRollup, trustedSources),
    ...(branchProtection !== undefined ? { branchProtection } : {}),
  };
}

function classifyPostMergeStatus(
  prNumber: number,
  status: RemotePrMergeStatus | undefined,
): RemoteMergeExecutionResult {
  if (status?.state === "MERGED" && isValidGitSha(status.mergeCommitSha)) {
    return {
      ok: true,
      state: "MERGED",
      mergeCommitSha: status.mergeCommitSha,
    };
  }
  if (status?.state === "QUEUED") {
    return { ok: true, state: "QUEUED" };
  }
  return {
    ok: false,
    error: `gh pr merge succeeded for PR #${prNumber} but remote status is "${status?.state ?? "unknown"}" without a valid mergeCommitSha`,
  };
}

function executeGhSquashMerge(
  command: MergePrCommand,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  repoId: string | undefined,
): RemoteMergeExecutionResult {
  const mergeArgs = [
    "pr",
    "merge",
    String(command.prNumber),
    "--squash",
    "--match-head-commit",
    command.matchHeadCommit,
    ...buildGhRepoArgs(repoId),
  ];
  const res = runner("gh", mergeArgs, cmdOpts);
  if (!res.ok) {
    return { ok: false, error: summarizeCommandFailure(res) };
  }
  if (MERGE_QUEUED_OUTPUT_PATTERN.test(`${res.stdout}\n${res.stderr}`)) {
    return { ok: true, state: "QUEUED" };
  }
  return classifyPostMergeStatus(
    command.prNumber,
    fetchGhMergeStatus(command.prNumber, runner, repoId, cmdOpts),
  );
}

export function createGhMergeGateRemoteAdapter(
  repoDir: string,
  runner: LiveCommandRunner = createSpawnLiveRunner(),
  options: GhMergeGateRemoteAdapterOptions = {},
): MergeGateRemoteAdapter {
  const cmdOpts = buildCommandOptions({
    cwd: repoDir,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  const trustedSources = normalizeTrustedSources(options.trustedCheckSources);

  return {
    getPullRequest: (prNumber) =>
      fetchGhPullRequest(prNumber, runner, cmdOpts, options, trustedSources),
    mergePullRequest: (command) =>
      executeGhSquashMerge(command, runner, cmdOpts, options.repoId),
    getMergeStatus: (prNumber) =>
      fetchGhMergeStatus(prNumber, runner, options.repoId, cmdOpts),
  };
}
