import {
  firstStringField,
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainRecord,
  isValidGitSha,
  parseJsonSafe,
  walkRecordPath,
} from "../../domain/guards.ts";
import type {
  BranchProtectionPolicy,
  BranchProtectionPort,
  BranchProtectionQueryResult,
  CiCheckConclusion,
  CiCheckRun,
  ClosePullRequestInput,
  CreateIssueInput,
  CreateIssueResult,
  CreatePullRequestInput,
  CreatePullRequestResult,
  GitHubRemotePort,
  IssueLifecyclePort,
  MergePrCommand,
  PullRequestSnapshot,
  RemoteMergeExecutionResult,
  RemotePrMergeStatus,
  UpdatePullRequestHeadInput,
} from "../github.ts";
import {
  buildCommandOptions,
  createSpawnLiveRunner,
  type LiveCommandOptions,
  type LiveCommandResult,
  type LiveCommandRunner,
  summarizeCommandFailure,
} from "./runner.ts";

const REPO_ID_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const GITHUB_PR_URL_REPO_PATTERN =
  /^https?:\/\/[^/]+\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/\d+/i;
const GITHUB_PR_URL_NUMBER_PATTERN = /https?:\/\/[^\s"'<>]+\/pull\/(\d+)/i;
const GITHUB_ISSUE_URL_NUMBER_PATTERN = /https?:\/\/[^\s"'<>]+\/issues\/(\d+)/i;
const LABEL_ALREADY_EXISTS_PATTERN = /already exists/i;

interface LabelMetadata {
  readonly description: string;
  readonly color: string;
}

const KNOWN_LABEL_METADATA: ReadonlyMap<string, LabelMetadata> = new Map([
  [
    "linear-mode:spec",
    { description: "Linear Mode finalized Spec issue", color: "1D76DB" },
  ],
  [
    "linear-mode:ticket",
    { description: "Linear Mode vertical-slice Ticket issue", color: "0E8A16" },
  ],
  [
    "ready-for-agent",
    { description: "Fully specified, ready for an AFK agent", color: "006B75" },
  ],
  [
    "ready-for-human",
    { description: "Requires human implementation or follow-up", color: "D93F0B" },
  ],
  ["wontfix", { description: "Will not be actioned", color: "FFFFFF" }],
]);

const UNPROTECTED_404_PATTERN = /\b404\b|branch not protected/i;
const AUTH_FAILURE_PATTERN =
  /\b401\b|\b403\b|bad credentials|not logged into|gh auth login|requires authentication|authentication failed|resource not accessible|forbidden/i;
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

export interface GhRemoteAdapterOptions {
  readonly repoDir?: string;
  readonly cwd?: string;
  readonly repoId?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly hasDedicatedApprovalBot?: boolean;
  readonly trustedCheckSources?: readonly string[];
  readonly branchProtectionProbe?: BranchProtectionPort;
}

export function isValidRepoSlug(repoId: string): boolean {
  return REPO_ID_PATTERN.test(repoId) && !repoId.includes("..");
}

function buildGhRepoArgs(repoId: string | undefined): readonly string[] {
  return isNonEmptyString(repoId) ? ["--repo", repoId.trim()] : [];
}

function buildAuthStatusCode(detail: string): number | undefined {
  if (/\b401\b/.test(detail)) {
    return 401;
  }
  if (/\b403\b/.test(detail)) {
    return 403;
  }
  return undefined;
}

type BranchProtectionFailureResult = Extract<
  BranchProtectionQueryResult,
  { readonly status: "auth_failed" | "command_failed" | "invalid_response" }
>;

function classifyAuthOrCommandFailure(
  repoId: string,
  commandErrorPrefix: string,
  result: LiveCommandResult,
): BranchProtectionFailureResult {
  const combined = `${result.stderr}\n${result.stdout}`;
  const detail = summarizeCommandFailure(result);
  if (AUTH_FAILURE_PATTERN.test(combined)) {
    const statusCode = buildAuthStatusCode(combined);
    return {
      status: "auth_failed",
      message: `GitHub authentication failed while inspecting branch protection for "${repoId}": ${detail}`,
      ...(statusCode !== undefined ? { statusCode } : {}),
    };
  }
  return {
    status: "command_failed",
    message: `${commandErrorPrefix}: ${detail}`,
    ...(result.timedOut ? { timedOut: true } : {}),
  };
}

function parseRepoAllowSquashMerge(
  rawStdout: string,
  repoId: string,
):
  | { readonly ok: true; readonly value: boolean }
  | { readonly ok: false; readonly failure: BranchProtectionFailureResult } {
  const parsed = parseJsonSafe(rawStdout);
  if (
    parsed.ok &&
    isPlainRecord(parsed.value) &&
    typeof parsed.value.allow_squash_merge === "boolean"
  ) {
    return { ok: true, value: parsed.value.allow_squash_merge };
  }
  return {
    ok: false,
    failure: {
      status: "invalid_response",
      message: `Invalid JSON returned by GitHub repository metadata API for "${repoId}": expected boolean allow_squash_merge`,
    },
  };
}

function resolveAllowSquashMerge(
  doc: Record<string, unknown>,
  repoId: string,
  branch: string,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
):
  | { readonly ok: true; readonly value: boolean }
  | { readonly ok: false; readonly failure: BranchProtectionFailureResult } {
  if (typeof doc.allow_squash_merge === "boolean") {
    return { ok: true, value: doc.allow_squash_merge };
  }
  const repoRes = runner("gh", ["api", `repos/${repoId}`], cmdOpts);
  if (!repoRes.ok) {
    return {
      ok: false,
      failure: classifyAuthOrCommandFailure(
        repoId,
        `Failed to inspect branch protection for "${repoId}@${branch}"`,
        repoRes,
      ),
    };
  }
  return parseRepoAllowSquashMerge(repoRes.stdout, repoId);
}

function extractRequiredApprovals(doc: Record<string, unknown>): number {
  const reviews = doc.required_pull_request_reviews;
  if (
    isPlainRecord(reviews) &&
    isNonNegativeInteger(reviews.required_approving_review_count)
  ) {
    return reviews.required_approving_review_count;
  }
  return 0;
}

function appendCheckContexts(
  entries: readonly unknown[],
  collected: Set<string>,
): void {
  for (const entry of entries) {
    if (isPlainRecord(entry) && isNonEmptyString(entry.context)) {
      collected.add(entry.context.trim());
    }
  }
}

function appendStringContexts(
  entries: readonly unknown[],
  collected: Set<string>,
): void {
  for (const entry of entries) {
    if (isNonEmptyString(entry)) {
      collected.add(entry.trim());
    }
  }
}

function extractRequiredChecks(
  doc: Record<string, unknown>,
): readonly string[] | undefined {
  const statusChecks = doc.required_status_checks;
  if (!isPlainRecord(statusChecks)) {
    return undefined;
  }
  const collected = new Set<string>();
  if (Array.isArray(statusChecks.checks)) {
    appendCheckContexts(statusChecks.checks, collected);
  }
  if (Array.isArray(statusChecks.contexts)) {
    appendStringContexts(statusChecks.contexts, collected);
  }
  return collected.size > 0 ? [...collected] : undefined;
}

function buildUnprotectedResult(
  repoId: string,
  branch: string,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  hasDedicatedApprovalBot: boolean | undefined,
): BranchProtectionQueryResult {
  const squashRes = resolveAllowSquashMerge({}, repoId, branch, runner, cmdOpts);
  if (!squashRes.ok) {
    return squashRes.failure;
  }
  return {
    status: "unprotected",
    policy: {
      requiredApprovals: 0,
      allowSquashMerge: squashRes.value,
      ...(hasDedicatedApprovalBot !== undefined
        ? { hasDedicatedApprovalBot }
        : {}),
    },
  };
}

function buildProtectedResult(
  doc: Record<string, unknown>,
  repoId: string,
  branch: string,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  hasDedicatedApprovalBot: boolean | undefined,
): BranchProtectionQueryResult {
  const squashRes = resolveAllowSquashMerge(doc, repoId, branch, runner, cmdOpts);
  if (!squashRes.ok) {
    return squashRes.failure;
  }
  const requiredChecks = extractRequiredChecks(doc);
  const requireMergeQueue =
    isPlainRecord(doc.merge_queue) || doc.require_merge_queue === true;
  return {
    status: "protected",
    policy: {
      requiredApprovals: extractRequiredApprovals(doc),
      allowSquashMerge: squashRes.value,
      ...(requireMergeQueue ? { requireMergeQueue: true } : {}),
      ...(requiredChecks !== undefined ? { requiredChecks } : {}),
      ...(hasDedicatedApprovalBot !== undefined
        ? { hasDedicatedApprovalBot }
        : {}),
    },
  };
}

function resolveEffectiveTarget(
  repoId: string,
  branch: string,
  options: GhRemoteAdapterOptions,
):
  | {
      readonly ok: true;
      readonly repoId: string;
      readonly branch: string;
    }
  | { readonly ok: false; readonly failure: BranchProtectionQueryResult } {
  const targetRepo = isNonEmptyString(repoId) ? repoId : (options.repoId ?? "");
  const effectiveRepoId = targetRepo.trim();
  const effectiveBranch = branch.trim();
  if (!isValidRepoSlug(effectiveRepoId) || effectiveBranch === "") {
    return {
      ok: false,
      failure: {
        status: "command_failed",
        message: `Invalid GitHub repoId "${repoId}" or branch "${branch}" for branch protection probe`,
      },
    };
  }
  return { ok: true, repoId: effectiveRepoId, branch: effectiveBranch };
}

function handleBranchProtectionCommandFailure(
  repoId: string,
  branch: string,
  res: LiveCommandResult,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  hasDedicatedApprovalBot: boolean | undefined,
): BranchProtectionQueryResult {
  const combined = `${res.stderr}\n${res.stdout}`;
  if (UNPROTECTED_404_PATTERN.test(combined)) {
    return buildUnprotectedResult(
      repoId,
      branch,
      runner,
      cmdOpts,
      hasDedicatedApprovalBot,
    );
  }
  return classifyAuthOrCommandFailure(
    repoId,
    `Failed to inspect branch protection for "${repoId}@${branch}"`,
    res,
  );
}

function queryGhBranchProtection(
  repoId: string,
  branch: string,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  options: GhRemoteAdapterOptions,
): BranchProtectionQueryResult {
  const target = resolveEffectiveTarget(repoId, branch, options);
  if (!target.ok) {
    return target.failure;
  }
  const endpoint = `repos/${target.repoId}/branches/${encodeURIComponent(target.branch)}/protection`;
  const res = runner("gh", ["api", endpoint], cmdOpts);
  if (!res.ok) {
    return handleBranchProtectionCommandFailure(
      target.repoId,
      target.branch,
      res,
      runner,
      cmdOpts,
      options.hasDedicatedApprovalBot,
    );
  }
  const parsed = parseJsonSafe(res.stdout);
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    return {
      status: "invalid_response",
      message: `Invalid JSON returned by GitHub branch protection API for "${target.repoId}@${target.branch}"`,
    };
  }
  return buildProtectedResult(
    parsed.value,
    target.repoId,
    target.branch,
    runner,
    cmdOpts,
    options.hasDedicatedApprovalBot,
  );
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

function readQueueEntryState(entry: Record<string, unknown>): string {
  return firstStringField([entry], ["state"])?.toUpperCase() ?? "";
}

function isDequeuedQueueState(entry: Record<string, unknown>): boolean {
  return DEQUEUED_QUEUE_STATES.has(readQueueEntryState(entry));
}

function resolveSnapshotState(
  doc: Record<string, unknown>,
  mergeQueueEntry: Record<string, unknown> | undefined,
): PullRequestSnapshot["state"] {
  const rawState =
    typeof doc.state === "string" ? doc.state.trim().toUpperCase() : "OPEN";
  if (
    rawState === "OPEN" &&
    mergeQueueEntry !== undefined &&
    !isDequeuedQueueState(mergeQueueEntry)
  ) {
    return "QUEUED";
  }
  return PR_SNAPSHOT_STATE_MAP.get(rawState) ?? "OPEN";
}

function resolveMergeQueueEntryState(entry: Record<string, unknown>): {
  readonly state: RemotePrMergeStatus["state"];
  readonly dequeueReason?: string;
} {
  if (isDequeuedQueueState(entry)) {
    const entryState = readQueueEntryState(entry);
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

function extractMergeCommitSha(
  doc: Record<string, unknown>,
): string | undefined {
  if (isPlainRecord(doc.mergeCommit) && isNonEmptyString(doc.mergeCommit.oid)) {
    return doc.mergeCommit.oid.trim();
  }
  return undefined;
}

function selectBranchProtectionProbe(
  resolvedRepoId: string | undefined,
  selfBranchProtection: BranchProtectionPort,
  options: GhRemoteAdapterOptions,
): BranchProtectionPort | undefined {
  if (options.branchProtectionProbe !== undefined) {
    return options.branchProtectionProbe;
  }
  return resolvedRepoId !== undefined ? selfBranchProtection : undefined;
}

function unwrapBranchProtectionPolicy(
  result: BranchProtectionQueryResult,
  fallbackBot: boolean | undefined,
): BranchProtectionPolicy {
  if (result.status !== "protected" && result.status !== "unprotected") {
    throw new Error(result.message);
  }
  const hasDedicatedApprovalBot =
    result.policy.hasDedicatedApprovalBot ?? fallbackBot;
  return {
    ...result.policy,
    ...(hasDedicatedApprovalBot !== undefined
      ? { hasDedicatedApprovalBot }
      : {}),
  };
}

async function resolvePrBranchProtection(
  doc: Record<string, unknown>,
  baseBranch: string,
  selfBranchProtection: BranchProtectionPort,
  options: GhRemoteAdapterOptions,
): Promise<BranchProtectionPolicy | undefined> {
  const resolvedRepoId = inferRepoIdFromPrDoc(doc, options.repoId);
  const probe = selectBranchProtectionProbe(
    resolvedRepoId,
    selfBranchProtection,
    options,
  );
  if (probe === undefined) {
    return undefined;
  }
  const result = await probe.getBranchProtection(
    resolvedRepoId ?? "",
    baseBranch,
  );
  return unwrapBranchProtectionPolicy(result, options.hasDedicatedApprovalBot);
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
  options: GhRemoteAdapterOptions,
  trustedSources: readonly string[],
  selfBranchProtection: BranchProtectionPort,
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
    selfBranchProtection,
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

interface ParsedCreatedArtifact {
  readonly number: number;
  readonly url?: string;
}

function appendIdempotencyMarker(body: string, idempotencyKey: string): string {
  const marker = `<!-- idempotency-key:${idempotencyKey} -->`;
  return body.includes(marker) ? body : `${body}\n\n${marker}`;
}

function extractArtifactNumberFromUrl(
  rawText: string,
  pattern: RegExp,
): { readonly number: number; readonly url: string } | undefined {
  const match = pattern.exec(rawText);
  if (match === null || match[1] === undefined) {
    return undefined;
  }
  const num = Number(match[1]);
  if (!Number.isInteger(num) || num <= 0) {
    return undefined;
  }
  return { number: num, url: match[0] };
}

function parseCreatedArtifactJson(
  value: Record<string, unknown>,
  urlPattern: RegExp,
): ParsedCreatedArtifact | undefined {
  const url = firstStringField([value], ["url"]);
  const rawNumber = value.number;
  if (
    typeof rawNumber === "number" &&
    Number.isInteger(rawNumber) &&
    rawNumber > 0
  ) {
    return {
      number: rawNumber,
      ...(url !== undefined ? { url } : {}),
    };
  }
  if (url !== undefined) {
    return extractArtifactNumberFromUrl(url, urlPattern);
  }
  return undefined;
}

function parseCreatedArtifactOutput(
  stdout: string,
  urlPattern: RegExp,
  commandLabel: string,
  artifactLabel: string,
): ParsedCreatedArtifact {
  const parsed = parseJsonSafe(stdout);
  if (parsed.ok && isPlainRecord(parsed.value)) {
    const fromJson = parseCreatedArtifactJson(parsed.value, urlPattern);
    if (fromJson !== undefined) {
      return fromJson;
    }
  }
  const fromStdout = extractArtifactNumberFromUrl(stdout, urlPattern);
  if (fromStdout !== undefined) {
    return fromStdout;
  }
  const safeStdout = summarizeCommandFailure({
    ok: false,
    exitCode: 0,
    stdout,
    stderr: "",
    timedOut: false,
  });
  throw new Error(
    `${commandLabel} output did not contain a valid ${artifactLabel} number: ${safeStdout}`,
  );
}

function runGhCreateArtifact(options: {
  readonly subcommand: "pr" | "issue";
  readonly artifactLabel: "PR" | "issue";
  readonly urlPattern: RegExp;
  readonly title: string;
  readonly body: string;
  readonly idempotencyKey: string;
  readonly extraArgs: readonly string[];
  readonly runner: LiveCommandRunner;
  readonly cmdOpts: LiveCommandOptions;
  readonly repoId: string | undefined;
}): ParsedCreatedArtifact {
  const bodyWithKey = appendIdempotencyMarker(
    options.body,
    options.idempotencyKey,
  );
  const args = [
    options.subcommand,
    "create",
    "--title",
    options.title,
    "--body-file",
    "-",
    ...options.extraArgs,
    ...buildGhRepoArgs(options.repoId),
  ];
  const res = options.runner(
    "gh",
    args,
    buildCommandOptions({ ...options.cmdOpts, input: bodyWithKey }),
  );
  if (!res.ok) {
    throw new Error(
      `gh ${options.subcommand} create failed: ${summarizeCommandFailure(res)}`,
    );
  }
  return parseCreatedArtifactOutput(
    res.stdout,
    options.urlPattern,
    `gh ${options.subcommand} create`,
    options.artifactLabel,
  );
}

function createGhPullRequest(
  input: CreatePullRequestInput,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  repoId: string | undefined,
): CreatePullRequestResult {
  const created = runGhCreateArtifact({
    subcommand: "pr",
    artifactLabel: "PR",
    urlPattern: GITHUB_PR_URL_NUMBER_PATTERN,
    title: input.title,
    body: input.body,
    idempotencyKey: input.idempotencyKey,
    extraArgs: ["--head", input.headBranch, "--base", input.baseBranch],
    runner,
    cmdOpts,
    repoId,
  });
  return {
    prNumber: created.number,
    headSha: input.headSha,
    ...(created.url !== undefined ? { url: created.url } : {}),
  };
}

function normalizeUniqueLabels(labels: readonly string[]): readonly string[] {
  const byLower = new Map<string, string>();
  for (const raw of labels) {
    const trimmed = raw.trim();
    const key = trimmed.toLowerCase();
    if (trimmed !== "" && !byLower.has(key)) {
      byLower.set(key, trimmed);
    }
  }
  return [...byLower.values()];
}

function buildLabelCreateArgs(
  label: string,
  repoId: string | undefined,
): readonly string[] {
  const metadata = KNOWN_LABEL_METADATA.get(label.toLowerCase());
  return [
    "label",
    "create",
    label,
    "--force",
    ...(metadata !== undefined
      ? ["--description", metadata.description, "--color", metadata.color]
      : []),
    ...buildGhRepoArgs(repoId),
  ];
}

function isAlreadyExistsLabelError(result: LiveCommandResult): boolean {
  return LABEL_ALREADY_EXISTS_PATTERN.test(`${result.stderr}\n${result.stdout}`);
}

function ensureGhLabels(
  labels: readonly string[],
  ensuredLabels: Set<string>,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  repoId: string | undefined,
): void {
  for (const label of normalizeUniqueLabels(labels)) {
    const cacheKey = label.toLowerCase();
    if (ensuredLabels.has(cacheKey)) {
      continue;
    }
    const res = runner("gh", buildLabelCreateArgs(label, repoId), cmdOpts);
    if (!res.ok && !isAlreadyExistsLabelError(res)) {
      throw new Error(
        `gh label create failed for "${label}": ${summarizeCommandFailure(res)}`,
      );
    }
    ensuredLabels.add(cacheKey);
  }
}

function formatBlockedByArg(
  blockedByIssueNumbers: readonly number[],
): string | undefined {
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const num of blockedByIssueNumbers) {
    if (!Number.isInteger(num) || num <= 0) {
      throw new Error(
        `Invalid blockedBy issue number "${String(num)}" for gh issue create`,
      );
    }
    if (!seen.has(num)) {
      seen.add(num);
      unique.push(num);
    }
  }
  return unique.length > 0 ? unique.join(",") : undefined;
}

function createGhIssue(
  input: CreateIssueInput,
  ensuredLabels: Set<string>,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  repoId: string | undefined,
): CreateIssueResult {
  const labels = normalizeUniqueLabels(input.labels);
  const blockedBy = formatBlockedByArg(input.blockedByIssueNumbers);
  ensureGhLabels(labels, ensuredLabels, runner, cmdOpts, repoId);
  const created = runGhCreateArtifact({
    subcommand: "issue",
    artifactLabel: "issue",
    urlPattern: GITHUB_ISSUE_URL_NUMBER_PATTERN,
    title: input.title,
    body: input.body,
    idempotencyKey: input.idempotencyKey,
    extraArgs: [
      ...labels.flatMap((label) => ["--label", label]),
      ...(blockedBy !== undefined ? ["--blocked-by", blockedBy] : []),
    ],
    runner,
    cmdOpts,
    repoId,
  });
  return {
    issueNumber: created.number,
    ...(created.url !== undefined ? { url: created.url } : {}),
  };
}

function buildPrEditArgs(
  input: UpdatePullRequestHeadInput,
  repoId: string | undefined,
): readonly string[] {
  return [
    "pr",
    "edit",
    String(input.prNumber),
    ...(input.title !== undefined ? ["--title", input.title] : []),
    ...(input.body !== undefined ? ["--body-file", "-"] : []),
    ...(input.baseBranch !== undefined ? ["--base", input.baseBranch] : []),
    ...buildGhRepoArgs(repoId),
  ];
}

function applyPrEditIfNeeded(
  input: UpdatePullRequestHeadInput,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  repoId: string | undefined,
): void {
  if (
    input.title === undefined &&
    input.body === undefined &&
    input.baseBranch === undefined
  ) {
    return;
  }
  const editOpts =
    input.body !== undefined
      ? buildCommandOptions({ ...cmdOpts, input: input.body })
      : cmdOpts;
  const editRes = runner("gh", buildPrEditArgs(input, repoId), editOpts);
  if (!editRes.ok) {
    throw new Error(
      `gh pr edit failed for PR #${input.prNumber}: ${summarizeCommandFailure(editRes)}`,
    );
  }
}

function verifyPrHeadMatch(
  input: UpdatePullRequestHeadInput,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  repoId: string | undefined,
): void {
  const viewRes = runner(
    "gh",
    [
      "pr",
      "view",
      String(input.prNumber),
      "--json",
      "headRefName,headRefOid",
      ...buildGhRepoArgs(repoId),
    ],
    cmdOpts,
  );
  if (!viewRes.ok) {
    throw new Error(
      `gh pr view failed while verifying PR #${input.prNumber} head: ${summarizeCommandFailure(viewRes)}`,
    );
  }
  const parsed = parseJsonSafe(viewRes.stdout);
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    throw new Error(
      `gh pr view returned invalid JSON payload for PR #${input.prNumber}`,
    );
  }
  const actualBranch = firstStringField([parsed.value], ["headRefName"]);
  const actualSha = firstStringField([parsed.value], ["headRefOid"]);
  if (actualBranch !== input.headBranch || actualSha !== input.headSha) {
    throw new Error(
      `PR #${input.prNumber} head mismatch: expected ${input.headBranch}@${input.headSha}, got ${actualBranch ?? "unknown"}@${actualSha ?? "unknown"}`,
    );
  }
}

function updateGhPullRequestHead(
  input: UpdatePullRequestHeadInput,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  repoId: string | undefined,
): void {
  applyPrEditIfNeeded(input, runner, cmdOpts, repoId);
  verifyPrHeadMatch(input, runner, cmdOpts, repoId);
}

function commentGhPullRequest(
  prNumber: number,
  body: string,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  repoId: string | undefined,
): void {
  const args = [
    "pr",
    "comment",
    String(prNumber),
    "--body-file",
    "-",
    ...buildGhRepoArgs(repoId),
  ];
  const res = runner(
    "gh",
    args,
    buildCommandOptions({ ...cmdOpts, input: body }),
  );
  if (!res.ok) {
    throw new Error(
      `gh pr comment failed for PR #${prNumber}: ${summarizeCommandFailure(res)}`,
    );
  }
}

function closeGhPullRequest(
  input: ClosePullRequestInput,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  repoId: string | undefined,
): void {
  const args = [
    "pr",
    "close",
    String(input.prNumber),
    ...(input.comment !== undefined ? ["--comment", input.comment] : []),
    ...(input.deleteBranch === true ? ["--delete-branch"] : []),
    ...buildGhRepoArgs(repoId),
  ];
  const res = runner("gh", args, cmdOpts);
  if (!res.ok) {
    throw new Error(
      `gh pr close failed for PR #${input.prNumber}: ${summarizeCommandFailure(res)}`,
    );
  }
}

export function createGhRemoteAdapter(
  options: GhRemoteAdapterOptions = {},
  runner: LiveCommandRunner = createSpawnLiveRunner(),
): GitHubRemotePort & Required<IssueLifecyclePort> {
  const cwd = options.repoDir ?? options.cwd;
  const cmdOpts = buildCommandOptions({
    ...(cwd !== undefined ? { cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  const trustedSources = normalizeTrustedSources(options.trustedCheckSources);
  const ensuredLabels = new Set<string>();
  const selfBranchProtection: BranchProtectionPort = {
    getBranchProtection: (repoId, branch) =>
      queryGhBranchProtection(repoId, branch, runner, cmdOpts, options),
  };

  return {
    getBranchProtection: selfBranchProtection.getBranchProtection,
    getPullRequest: (prNumber) =>
      fetchGhPullRequest(
        prNumber,
        runner,
        cmdOpts,
        options,
        trustedSources,
        selfBranchProtection,
      ),
    mergePullRequest: (command) =>
      executeGhSquashMerge(command, runner, cmdOpts, options.repoId),
    getMergeStatus: (prNumber) =>
      fetchGhMergeStatus(prNumber, runner, options.repoId, cmdOpts),
    createPullRequest: (input) =>
      createGhPullRequest(input, runner, cmdOpts, options.repoId),
    updatePullRequestHead: (input) =>
      updateGhPullRequestHead(input, runner, cmdOpts, options.repoId),
    commentPullRequest: (prNumber, body) =>
      commentGhPullRequest(prNumber, body, runner, cmdOpts, options.repoId),
    closePullRequest: (input) =>
      closeGhPullRequest(input, runner, cmdOpts, options.repoId),
    createIssue: (input) =>
      createGhIssue(input, ensuredLabels, runner, cmdOpts, options.repoId),
    ensureLabels: (labels) =>
      ensureGhLabels(labels, ensuredLabels, runner, cmdOpts, options.repoId),
  };
}
