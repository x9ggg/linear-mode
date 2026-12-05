import { spawnSync } from "node:child_process";
import type { AgentLifecycleState } from "../domain/types.ts";
import type {
  CiCheckConclusion,
  CiCheckRun,
  MergeGateRemoteAdapter,
  MergePrCommand,
  PullRequestBranchProtection,
  PullRequestSnapshot,
  RemoteMergeExecutionResult,
  RemotePrMergeStatus,
} from "../gate/merge-gate.ts";
import { isNonEmptyString, isValidGitSha } from "../ledger/ledger.ts";
import { redactSensitiveText } from "../ledger/redaction.ts";
import type {
  BranchProtectionPolicy,
  CliProbeHandle,
  CliProbeSpawnRequest,
  CliProbeSpawnResult,
  CliProbeTransport,
  CliProbeWaitResult,
  PreflightBranchProtectionProbe,
  PreflightFinding,
} from "../preflight/probe.ts";
import { isNonNegativeInteger, isPlainRecord } from "../state/checkpoint.ts";

export const DEFAULT_LIVE_COMMAND_TIMEOUT_MS = 10_000;
const CLEANUP_TIMEOUT_MS = 3_000;
const PANE_READ_TIMEOUT_MS = 2_000;
const WAIT_PROCESS_GRACE_MS = 1_000;

const REPO_ID_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const GITHUB_PR_URL_REPO_PATTERN =
  /^https?:\/\/[^/]+\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/\d+/i;
const UNPROTECTED_404_PATTERN = /\b404\b|branch not protected/i;
const PR_NOT_FOUND_PATTERN =
  /\b404\b|could not resolve to a pullrequest|no pull requests found|not found/i;
const AUTH_FAILURE_PATTERN =
  /\b401\b|\b403\b|bad credentials|not logged into|gh auth login|requires authentication|authentication failed|resource not accessible|forbidden/i;
const MERGE_QUEUED_OUTPUT_PATTERN = /merge queue|\bqueued\b/i;
const WAIT_TIMEOUT_OUTPUT_PATTERN = /(?:^|[^-\w])(?:timed?[\s_]?out|timeout)\b/i;

const PR_VIEW_JSON_FIELDS =
  "number,url,headRefName,headRefOid,baseRefName,baseRefOid,state,mergeable,mergeCommit,statusCheckRollup,reviewDecision";
const MERGE_STATUS_JSON_FIELDS =
  "number,url,state,baseRefName,headRefOid,mergeCommit";
const MERGE_QUEUE_GRAPHQL_QUERY =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { mergeQueueEntry { state position } } } }";

const ACK_WAIT_STATES: readonly AgentLifecycleState[] = [
  "working",
  "idle",
  "done",
  "blocked",
];
const REPLY_WAIT_STATES: readonly AgentLifecycleState[] = [
  "done",
  "idle",
  "blocked",
];

const AGENT_STATE_MAP: ReadonlyMap<string, AgentLifecycleState> = new Map([
  ["idle", "idle"],
  ["working", "working"],
  ["blocked", "blocked"],
  ["done", "done"],
  ["unknown", "unknown"],
]);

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

export interface LiveCommandOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly input?: string;
}

export interface LiveCommandResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly errorCode?: string;
}

export type LiveCommandRunner = (
  command: string,
  args: readonly string[],
  options?: LiveCommandOptions,
) => LiveCommandResult;

export type GhBranchProtectionErrorCode =
  | "invalid_repo_id"
  | "auth_failed"
  | "command_failed"
  | "invalid_response";

export interface GhBranchProtectionProbeOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly hasDedicatedApprovalBot?: boolean;
}

export interface HerdrPatmatPreflightTransportOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly defaultTimeoutMs?: number;
}

export interface GhMergeGateRemoteAdapterOptions {
  readonly repoId?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly branchProtectionProbe?: PreflightBranchProtectionProbe;
  readonly hasDedicatedApproverBot?: boolean;
  readonly trustedCheckSources?: readonly string[];
}

export class GhBranchProtectionError extends Error {
  override readonly name = "GhBranchProtectionError";
  readonly code: GhBranchProtectionErrorCode;
  readonly statusCode?: number;
  readonly finding: PreflightFinding;

  constructor(details: {
    readonly code: GhBranchProtectionErrorCode;
    readonly message: string;
    readonly finding: PreflightFinding;
    readonly statusCode?: number;
  }) {
    super(details.message);
    this.code = details.code;
    this.finding = details.finding;
    if (details.statusCode !== undefined) {
      this.statusCode = details.statusCode;
    }
  }
}

function readErrorCode(error: unknown): string | undefined {
  if (isPlainRecord(error) && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function resolveSpawnStderr(rawStderr: unknown, error: unknown): string {
  if (typeof rawStderr === "string" && rawStderr.trim() !== "") {
    return rawStderr;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "";
}

function buildSpawnSyncOptions(
  options: LiveCommandOptions,
  defaultTimeoutMs: number,
) {
  const timeout =
    options.timeoutMs !== undefined ? options.timeoutMs : defaultTimeoutMs;
  const stdinMode: "pipe" | "ignore" =
    options.input !== undefined ? "pipe" : "ignore";
  const stdio: ("pipe" | "ignore")[] = [stdinMode, "pipe", "pipe"];
  return {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: { ...options.env } } : {}),
    ...(options.input !== undefined ? { input: options.input } : {}),
    encoding: "utf8" as const,
    timeout,
    stdio,
  };
}

function normalizeSpawnOutcome(result: {
  readonly status: number | null;
  readonly stdout: unknown;
  readonly stderr: unknown;
  readonly error?: unknown;
}): LiveCommandResult {
  const errorCode = readErrorCode(result.error);
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = resolveSpawnStderr(result.stderr, result.error);
  const exitCode = typeof result.status === "number" ? result.status : 1;
  return {
    ok: result.error === undefined && result.status === 0,
    exitCode,
    stdout,
    stderr,
    timedOut: errorCode === "ETIMEDOUT",
    ...(errorCode !== undefined ? { errorCode } : {}),
  };
}

export function createSpawnLiveRunner(
  defaultTimeoutMs = DEFAULT_LIVE_COMMAND_TIMEOUT_MS,
): LiveCommandRunner {
  return (command, args, options = {}) =>
    normalizeSpawnOutcome(
      spawnSync(
        command,
        [...args],
        buildSpawnSyncOptions(options, defaultTimeoutMs),
      ),
    );
}

function parseJsonSafe(
  raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false };
  }
}

function summarizeCommandFailure(result: LiveCommandResult): string {
  const detail = result.stderr.trim() || result.stdout.trim();
  const safeDetail = redactSensitiveText(detail);
  if (safeDetail !== "") {
    return safeDetail;
  }
  return result.timedOut
    ? "command timed out"
    : `exited with code ${result.exitCode}`;
}

function buildCommandOptions(options: {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly input?: string;
}): LiveCommandOptions {
  return {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.input !== undefined ? { input: options.input } : {}),
  };
}

function isValidRepoSlug(repoId: string): boolean {
  return REPO_ID_PATTERN.test(repoId) && !repoId.includes("..");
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

function createAuthBranchProtectionError(
  repoId: string,
  detail: string,
): GhBranchProtectionError {
  const statusCode = buildAuthStatusCode(detail);
  const message = `GitHub authentication failed while inspecting branch protection for "${repoId}": ${detail}`;
  return new GhBranchProtectionError({
    code: "auth_failed",
    message,
    ...(statusCode !== undefined ? { statusCode } : {}),
    finding: {
      code: "missing_credential",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: "GH_TOKEN",
      summary: message,
      remediation:
        "Authenticate GitHub CLI (`gh auth login`) or provide a valid `GH_TOKEN` with repository read access.",
    },
  });
}

function createCommandBranchProtectionError(
  repoId: string,
  branch: string,
  detail: string,
): GhBranchProtectionError {
  const message = `Failed to inspect branch protection for "${repoId}@${branch}": ${detail}`;
  return new GhBranchProtectionError({
    code: "command_failed",
    message,
    finding: {
      code: "remote_unreachable",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: branch,
      summary: message,
      remediation:
        "Verify GitHub CLI availability, network connectivity, and repository access before launching Linear Mode.",
    },
  });
}

function classifyGhProtectionFailure(
  repoId: string,
  branch: string,
  result: LiveCommandResult,
): "unprotected" {
  const combined = `${result.stderr}\n${result.stdout}`;
  const detail = summarizeCommandFailure(result);
  if (UNPROTECTED_404_PATTERN.test(combined)) {
    return "unprotected";
  }
  if (AUTH_FAILURE_PATTERN.test(combined)) {
    throw createAuthBranchProtectionError(repoId, detail);
  }
  throw createCommandBranchProtectionError(repoId, branch, detail);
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
  checks: readonly unknown[],
  collected: Set<string>,
): void {
  for (const entry of checks) {
    if (isPlainRecord(entry) && isNonEmptyString(entry.context)) {
      collected.add(entry.context.trim());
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
    for (const ctx of statusChecks.contexts) {
      if (isNonEmptyString(ctx)) {
        collected.add(ctx.trim());
      }
    }
  }
  return collected.size > 0 ? [...collected] : undefined;
}

function resolveAllowSquashMerge(
  doc: Record<string, unknown>,
  repoId: string,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
): boolean {
  if (typeof doc.allow_squash_merge === "boolean") {
    return doc.allow_squash_merge;
  }
  const repoRes = runner("gh", ["api", `repos/${repoId}`], cmdOpts);
  if (!repoRes.ok) {
    const combined = `${repoRes.stderr}\n${repoRes.stdout}`;
    if (AUTH_FAILURE_PATTERN.test(combined)) {
      throw createAuthBranchProtectionError(
        repoId,
        summarizeCommandFailure(repoRes),
      );
    }
    return true;
  }
  const parsedRepo = parseJsonSafe(repoRes.stdout);
  if (
    parsedRepo.ok &&
    isPlainRecord(parsedRepo.value) &&
    typeof parsedRepo.value.allow_squash_merge === "boolean"
  ) {
    return parsedRepo.value.allow_squash_merge;
  }
  return true;
}

function parseBranchProtectionResponse(
  rawStdout: string,
  repoId: string,
  branch: string,
): Record<string, unknown> {
  const parsed = parseJsonSafe(rawStdout);
  if (parsed.ok && isPlainRecord(parsed.value)) {
    return parsed.value;
  }
  const message = `Invalid JSON returned by GitHub branch protection API for "${repoId}@${branch}"`;
  throw new GhBranchProtectionError({
    code: "invalid_response",
    message,
    finding: {
      code: "remote_unreachable",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: branch,
      summary: message,
      remediation:
        "Inspect `gh api` output and GitHub CLI version for malformed JSON responses.",
    },
  });
}

function validateRepoAndBranch(repoId: string, branch: string): {
  readonly effectiveRepoId: string;
  readonly effectiveBranch: string;
} {
  const effectiveRepoId = repoId.trim();
  const effectiveBranch = branch.trim();
  if (!isValidRepoSlug(effectiveRepoId) || effectiveBranch === "") {
    const message = `Invalid GitHub repoId "${repoId}" or branch "${branch}" for branch protection probe`;
    throw new GhBranchProtectionError({
      code: "invalid_repo_id",
      message,
      finding: {
        code: "remote_unreachable",
        severity: "blocking",
        degradableToCandidatePrOnly: false,
        subject: effectiveBranch || branch,
        summary: message,
        remediation:
          'Provide a valid GitHub repository slug in "<owner>/<repo>" format and non-empty branch name.',
      },
    });
  }
  return { effectiveRepoId, effectiveBranch };
}

export function createGhBranchProtectionProbe(
  defaultRepoId: string,
  runner: LiveCommandRunner = createSpawnLiveRunner(),
  options: GhBranchProtectionProbeOptions = {},
): PreflightBranchProtectionProbe {
  const cmdOpts = buildCommandOptions(options);
  return {
    getBranchProtection(
      repoId: string,
      branch: string,
    ): BranchProtectionPolicy | undefined {
      const targetRepo = isNonEmptyString(repoId) ? repoId : defaultRepoId;
      const { effectiveRepoId, effectiveBranch } = validateRepoAndBranch(
        targetRepo,
        branch,
      );
      const endpoint = `repos/${effectiveRepoId}/branches/${encodeURIComponent(effectiveBranch)}/protection`;
      const res = runner("gh", ["api", endpoint], cmdOpts);
      if (!res.ok) {
        classifyGhProtectionFailure(effectiveRepoId, effectiveBranch, res);
        return undefined;
      }
      const doc = parseBranchProtectionResponse(
        res.stdout,
        effectiveRepoId,
        effectiveBranch,
      );
      const requiredChecks = extractRequiredChecks(doc);
      const requireMergeQueue =
        isPlainRecord(doc.merge_queue) || doc.require_merge_queue === true;
      return {
        requiredApprovals: extractRequiredApprovals(doc),
        allowSquashMerge: resolveAllowSquashMerge(
          doc,
          effectiveRepoId,
          runner,
          cmdOpts,
        ),
        ...(requireMergeQueue ? { requireMergeQueue: true } : {}),
        ...(requiredChecks !== undefined ? { requiredChecks } : {}),
        ...(options.hasDedicatedApprovalBot !== undefined
          ? { hasDedicatedApprovalBot: options.hasDedicatedApprovalBot }
          : {}),
      };
    },
  };
}

function firstStringField(
  records: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): string | undefined {
  for (const record of records) {
    if (record === undefined) {
      continue;
    }
    for (const key of keys) {
      const value = record[key];
      if (isNonEmptyString(value)) {
        return value.trim();
      }
    }
  }
  return undefined;
}

function walkRecordPath(
  root: unknown,
  path: readonly string[],
): Record<string, unknown> | undefined {
  let current: unknown = root;
  for (const key of path) {
    if (!isPlainRecord(current)) {
      return undefined;
    }
    current = current[key];
  }
  return isPlainRecord(current) ? current : undefined;
}

function extractRosterEntries(rosterValue: unknown): readonly unknown[] {
  if (Array.isArray(rosterValue)) {
    return rosterValue;
  }
  if (isPlainRecord(rosterValue)) {
    for (const key of ["agents", "peers", "members", "roster"]) {
      const candidate = rosterValue[key];
      if (Array.isArray(candidate)) {
        return candidate;
      }
    }
  }
  return [];
}

function matchesHandleCandidate(
  value: string,
  candidates: ReadonlySet<string>,
): boolean {
  const trimmed = value.trim();
  if (candidates.has(trimmed)) {
    return true;
  }
  const slashIndex = trimmed.lastIndexOf("/");
  return slashIndex !== -1 && candidates.has(trimmed.slice(slashIndex + 1));
}

function entryMatchesHandleName(
  entry: Record<string, unknown>,
  candidates: ReadonlySet<string>,
): boolean {
  for (const key of ["full_name", "fullName", "name", "agent_id", "agentId"]) {
    const value = entry[key];
    if (isNonEmptyString(value) && matchesHandleCandidate(value, candidates)) {
      return true;
    }
  }
  return false;
}

function findRosterEntry(
  rosterValue: unknown,
  candidates: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  for (const entry of extractRosterEntries(rosterValue)) {
    if (isPlainRecord(entry) && entryMatchesHandleName(entry, candidates)) {
      return entry;
    }
  }
  return undefined;
}

function extractSpawnRecordLayers(
  spawnStdout: string,
): readonly (Record<string, unknown> | undefined)[] {
  const parsed = parseJsonSafe(spawnStdout);
  const root =
    parsed.ok && isPlainRecord(parsed.value) ? parsed.value : undefined;
  const nested =
    root !== undefined && isPlainRecord(root.result) ? root.result : undefined;
  return [nested, root];
}

function lookupPostSpawnRosterEntry(
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
  candidates: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const postWho = runner("patmat", ["who", "--json"], cmdOpts);
  if (!postWho.ok) {
    return undefined;
  }
  const parsed = parseJsonSafe(postWho.stdout);
  return parsed.ok ? findRosterEntry(parsed.value, candidates) : undefined;
}

function parseSpawnedProbeHandle(
  request: CliProbeSpawnRequest,
  spawnStdout: string,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
): CliProbeHandle {
  const records = extractSpawnRecordLayers(spawnStdout);
  const parsedFullName = firstStringField(records, [
    "full_name",
    "fullName",
    "name",
  ]);
  const parsedAgentId = firstStringField(records, ["agent_id", "agentId"]);
  const parsedPaneId = firstStringField(records, ["pane_id", "paneId"]);
  const initialName = parsedFullName ?? request.probeId;
  const rosterEntry =
    parsedPaneId === undefined
      ? lookupPostSpawnRosterEntry(
          runner,
          cmdOpts,
          new Set([initialName, request.probeId]),
        )
      : undefined;
  const fullName =
    parsedFullName ??
    firstStringField([rosterEntry], ["full_name", "fullName", "name"]) ??
    request.probeId;
  const agentId =
    parsedAgentId ??
    firstStringField([rosterEntry], ["agent_id", "agentId"]) ??
    fullName;
  const paneId =
    parsedPaneId ??
    firstStringField([rosterEntry], ["pane_id", "paneId"]) ??
    "";
  return {
    probeId: request.probeId,
    agentId,
    paneId,
    fullName,
  };
}

function checkHerdrAndPatmatReady(
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const herdrStatus = runner("herdr", ["status"], cmdOpts);
  if (!herdrStatus.ok) {
    return {
      ok: false,
      error: `herdr unavailable: ${summarizeCommandFailure(herdrStatus)}`,
    };
  }
  const patmatWho = runner("patmat", ["who", "--json"], cmdOpts);
  if (!patmatWho.ok) {
    return {
      ok: false,
      error: `patmat unavailable: ${summarizeCommandFailure(patmatWho)}`,
    };
  }
  const parsedRoster = parseJsonSafe(patmatWho.stdout);
  if (!parsedRoster.ok) {
    return {
      ok: false,
      error: "patmat who --json returned invalid JSON",
    };
  }
  return { ok: true };
}

function parseAgentWaitPayload(stdout: string): {
  readonly state: AgentLifecycleState;
  readonly reply?: string;
} {
  const parsed = parseJsonSafe(stdout);
  if (parsed.ok && isPlainRecord(parsed.value)) {
    const nested = walkRecordPath(parsed.value, ["result"]);
    const agent = walkRecordPath(parsed.value, ["result", "agent"]);
    const rawState = firstStringField(
      [agent, nested, parsed.value],
      ["state", "status"],
    );
    const reply = firstStringField(
      [agent, nested, parsed.value],
      ["reply", "body"],
    );
    const mapped =
      rawState !== undefined
        ? AGENT_STATE_MAP.get(rawState.toLowerCase())
        : undefined;
    return {
      state: mapped !== undefined ? mapped : "unknown",
      ...(reply !== undefined ? { reply } : {}),
    };
  }
  const normalized = stdout.trim().toLowerCase();
  const mapped = AGENT_STATE_MAP.get(normalized);
  return { state: mapped !== undefined ? mapped : "unknown" };
}

function isHerdrWaitTimedOut(result: LiveCommandResult): boolean {
  if (result.timedOut || result.errorCode === "ETIMEDOUT") {
    return true;
  }
  if (result.ok || result.exitCode === 2) {
    return false;
  }
  if (result.exitCode === 124) {
    return true;
  }
  return WAIT_TIMEOUT_OUTPUT_PATTERN.test(`${result.stderr}\n${result.stdout}`);
}

function buildAgentWaitArgs(
  target: string,
  states: readonly AgentLifecycleState[],
  timeoutMs: number,
): readonly string[] {
  const untilFlags = states.flatMap((state) => ["--until", state]);
  return [
    "agent",
    "wait",
    target,
    ...untilFlags,
    "--timeout",
    String(timeoutMs),
  ];
}

function readPaneOutputSafe(
  runner: LiveCommandRunner,
  paneId: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  lines: number,
): string | undefined {
  if (!isNonEmptyString(paneId)) {
    return undefined;
  }
  const res = runner(
    "herdr",
    ["pane", "read", paneId, "--lines", String(lines)],
    buildCommandOptions({
      ...(env !== undefined ? { env } : {}),
      timeoutMs: PANE_READ_TIMEOUT_MS,
    }),
  );
  if (!res.ok || res.stdout.trim() === "") {
    return undefined;
  }
  return res.stdout;
}

function runAgentStateWait(
  runner: LiveCommandRunner,
  handle: CliProbeHandle,
  states: readonly AgentLifecycleState[],
  timeoutMs: number,
  env: Readonly<Record<string, string | undefined>> | undefined,
): LiveCommandResult {
  const target = isNonEmptyString(handle.paneId)
    ? handle.paneId
    : handle.fullName;
  return runner(
    "herdr",
    buildAgentWaitArgs(target, states, timeoutMs),
    buildCommandOptions({
      ...(env !== undefined ? { env } : {}),
      timeoutMs: timeoutMs + WAIT_PROCESS_GRACE_MS,
    }),
  );
}

function spawnHerdrPatmatProbe(
  request: CliProbeSpawnRequest,
  runner: LiveCommandRunner,
  baseOpts: LiveCommandOptions,
): CliProbeSpawnResult {
  const readiness = checkHerdrAndPatmatReady(runner, baseOpts);
  if (!readiness.ok) {
    return readiness;
  }
  const spawnArgs = [
    "spawn",
    request.cli,
    "--name",
    request.probeId,
    "--role",
    "preflight-probe",
    "--cwd",
    request.cwd,
    "--",
    "--model",
    request.model,
    ...request.afkArgs,
  ];
  const spawnRes = runner("patmat", spawnArgs, {
    ...baseOpts,
    cwd: request.cwd,
  });
  if (!spawnRes.ok) {
    return {
      ok: false,
      error: `patmat spawn failed: ${summarizeCommandFailure(spawnRes)}`,
    };
  }
  return {
    ok: true,
    handle: parseSpawnedProbeHandle(request, spawnRes.stdout, runner, baseOpts),
  };
}

function waitForHerdrAck(
  handle: CliProbeHandle,
  timeoutMs: number,
  runner: LiveCommandRunner,
  env: Readonly<Record<string, string | undefined>> | undefined,
): CliProbeWaitResult {
  const waitRes = runAgentStateWait(
    runner,
    handle,
    ACK_WAIT_STATES,
    timeoutMs,
    env,
  );
  if (isHerdrWaitTimedOut(waitRes)) {
    return { state: "unknown", timedOut: true, acked: false };
  }
  const parsed = parseAgentWaitPayload(waitRes.stdout);
  if (!waitRes.ok || parsed.state === "blocked") {
    const paneOutput = readPaneOutputSafe(runner, handle.paneId, env, 40);
    return {
      state: parsed.state === "blocked" ? "blocked" : "unknown",
      timedOut: false,
      acked: false,
      ...(paneOutput !== undefined ? { paneOutput } : {}),
    };
  }
  return { state: parsed.state, timedOut: false, acked: true };
}

function waitForHerdrReply(
  handle: CliProbeHandle,
  timeoutMs: number,
  runner: LiveCommandRunner,
  env: Readonly<Record<string, string | undefined>> | undefined,
): CliProbeWaitResult {
  const waitRes = runAgentStateWait(
    runner,
    handle,
    REPLY_WAIT_STATES,
    timeoutMs,
    env,
  );
  if (isHerdrWaitTimedOut(waitRes)) {
    return { state: "unknown", timedOut: true };
  }
  const parsed = parseAgentWaitPayload(waitRes.stdout);
  const paneOutput = readPaneOutputSafe(runner, handle.paneId, env, 80);
  if (!waitRes.ok || parsed.state === "blocked") {
    return {
      state: parsed.state === "blocked" ? "blocked" : "unknown",
      timedOut: false,
      ...(paneOutput !== undefined ? { paneOutput } : {}),
    };
  }
  const reply = parsed.reply !== undefined ? parsed.reply : paneOutput;
  return {
    state: parsed.state,
    timedOut: false,
    ...(reply !== undefined ? { reply } : {}),
    ...(paneOutput !== undefined ? { paneOutput } : {}),
  };
}

function cleanupHerdrProbe(
  handle: CliProbeHandle,
  runner: LiveCommandRunner,
  env: Readonly<Record<string, string | undefined>> | undefined,
): void {
  const cleanupOpts = buildCommandOptions({
    ...(env !== undefined ? { env } : {}),
    timeoutMs: CLEANUP_TIMEOUT_MS,
  });
  const dismissRes = runner("patmat", ["dismiss", handle.fullName], cleanupOpts);
  if (!dismissRes.ok && isNonEmptyString(handle.paneId)) {
    runner("herdr", ["pane", "close", handle.paneId], cleanupOpts);
  }
}

export function createHerdrPatmatPreflightTransport(
  options: HerdrPatmatPreflightTransportOptions = {},
  runner: LiveCommandRunner = createSpawnLiveRunner(),
): CliProbeTransport {
  const defaultTimeoutMs =
    options.defaultTimeoutMs !== undefined
      ? options.defaultTimeoutMs
      : DEFAULT_LIVE_COMMAND_TIMEOUT_MS;
  const baseOpts = buildCommandOptions({
    ...(options.env !== undefined ? { env: options.env } : {}),
    timeoutMs: defaultTimeoutMs,
  });

  return {
    spawnProbe: (request) => spawnHerdrPatmatProbe(request, runner, baseOpts),
    sendProbePing: (handle, expectedReplyToken) => {
      runner(
        "patmat",
        ["ask", handle.fullName, "-s", `preflight-probe ${handle.probeId}`],
        {
          ...baseOpts,
          input: `Reply verbatim with ${expectedReplyToken} and perform zero file edits.\n`,
        },
      );
    },
    waitForAck: (handle, timeoutMs) =>
      waitForHerdrAck(handle, timeoutMs, runner, options.env),
    waitForReply: (handle, timeoutMs) =>
      waitForHerdrReply(handle, timeoutMs, runner, options.env),
    cleanupProbe: (handle) => cleanupHerdrProbe(handle, runner, options.env),
  };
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

function isCheckTrusted(
  entry: Record<string, unknown>,
  source: string | undefined,
  trustedSources: readonly string[] | undefined,
): boolean {
  if (entry.trustedSource === false) {
    return false;
  }
  if (trustedSources === undefined) {
    return true;
  }
  return source !== undefined && trustedSources.includes(source);
}

function mapStatusCheckRollup(
  rawRollup: unknown,
  trustedSources: readonly string[] | undefined,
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

function extractGraphqlMergeQueueEntry(
  rawStdout: string,
): Record<string, unknown> | undefined {
  const parsed = parseJsonSafe(rawStdout);
  if (!parsed.ok) {
    return undefined;
  }
  return walkRecordPath(parsed.value, [
    "data",
    "repository",
    "pullRequest",
    "mergeQueueEntry",
  ]);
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
    return undefined;
  }
  return extractGraphqlMergeQueueEntry(res.stdout);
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
    checks: mapStatusCheckRollup(
      doc.statusCheckRollup,
      options.trustedCheckSources,
    ),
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

  return {
    getPullRequest: (prNumber) =>
      fetchGhPullRequest(prNumber, runner, cmdOpts, options),
    mergePullRequest: (command) =>
      executeGhSquashMerge(command, runner, cmdOpts, options.repoId),
    getMergeStatus: (prNumber) =>
      fetchGhMergeStatus(prNumber, runner, options.repoId, cmdOpts),
  };
}
