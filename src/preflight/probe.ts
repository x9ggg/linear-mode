import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type {
  BranchProtectionPolicy,
  BranchProtectionPort,
  BranchProtectionQueryResult,
} from "../adapters/github.ts";
import {
  buildCommandOptions,
  createSpawnLiveRunner,
  DEFAULT_LIVE_COMMAND_TIMEOUT_MS,
  gitLsRemoteHeads,
  type LiveCommandOptions,
  type LiveCommandResult,
  type LiveCommandRunner,
} from "../adapters/live/runner.ts";
import {
  listRolePairs,
  resolveModelTier,
  type RolePairDescriptor,
} from "../config/config.ts";
import { isNonEmptyString, isPlainRecord } from "../domain/guards.ts";
import type {
  DetectedCli,
  LinearModeConfig,
  ParentSessionContext,
  RoleName,
} from "../domain/types.ts";
import { redactSensitiveText } from "../ledger/redaction.ts";
import type {
  AgentSession,
  AgentWaitResult,
  HerdrPatmatTransport,
  ReclaimResult,
} from "../transport/types.ts";

export const DEFAULT_REQUIRED_SKILLS = [
  "grill-with-docs",
  "to-spec",
  "tdd",
  "ub-mode",
  "handoff",
  "pat-mat",
] as const;

const DEFAULT_REQUIRED_CREDENTIALS = ["GH_TOKEN"] as const;
const DEFAULT_PREFLIGHT_COMMAND_RUNNER = createSpawnLiveRunner();

const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const TRUST_PROMPT_PATTERN =
  /do you trust|trust this folder|trust the authors|trust this directory|trust confirmation|trust prompt|allow access to this directory|confirmation or question prompt|confirmation prompt|question prompt/i;

export type PreflightFindingCode =
  | "invalid_timeout"
  | "remote_unreachable"
  | "empty_repository"
  | "missing_base_branch"
  | "invalid_base_sha"
  | "branch_protection_requires_external_approval"
  | "branch_protection_squash_disabled"
  | "missing_credential"
  | "missing_skill"
  | "worktree_parent_invalid"
  | "worktree_parent_untrusted"
  | "cli_capability_blocked"
  | "cli_probe_cleanup_failed"
  | "role_has_no_healthy_tier";

export interface PreflightFinding {
  readonly code: PreflightFindingCode;
  readonly severity: "blocking" | "degraded";
  readonly degradableToCandidatePrOnly: boolean;
  readonly summary: string;
  readonly remediation: string;
  readonly subject?: string;
}

export interface PreflightTimeouts {
  readonly ackTimeoutMs: number;
  readonly replyTimeoutMs: number;
}

export interface RunPreflightOptions {
  readonly repoId: string;
  readonly repoDir: string;
  readonly baseBranch: string;
  readonly config: LinearModeConfig;
  readonly worktreeParentDir: string;
  readonly trustedWorktreeParents: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeouts: PreflightTimeouts;
  readonly parentSession?: ParentSessionContext;
  readonly detectedClis?: readonly DetectedCli[];
  readonly requiredCredentials?: readonly string[];
  readonly requiredSkills?: readonly string[];
  readonly extraSkillDirs?: readonly string[];
  readonly cwd?: string;
  readonly remoteName?: string;
  readonly commandRunner?: LiveCommandRunner;
  readonly branchProtectionProbe: BranchProtectionPort;
  readonly transport: HerdrPatmatTransport;
}

export type PreflightStatus = "ready" | "degraded" | "blocked";

export interface VerifiedSkillSnapshot {
  readonly name: string;
  readonly version: string;
  readonly path?: string;
}

export type CliCapabilityProbeStatus =
  | "ready"
  | "blocked_trust_prompt"
  | "timeout_ack"
  | "timeout_reply"
  | "spawn_failed"
  | "invalid_reply";

export interface RoleTierBinding {
  readonly role: RoleName;
  readonly seatId?: string;
  readonly tier: "primary" | "secondary";
}

export interface CliCapabilityProbeResult {
  readonly capabilityKey: string;
  readonly cli: string;
  readonly model: string;
  readonly cwd: string;
  readonly status: CliCapabilityProbeStatus;
  readonly trustScopeExpanded: false;
  readonly reason: string;
  readonly timeoutBoundMs: number;
  readonly usedBy: readonly RoleTierBinding[];
}

export interface RoleAvailability {
  readonly role: RoleName;
  readonly seatId?: string;
  readonly status: "ready" | "degraded" | "blocked";
  readonly primaryStatus: CliCapabilityProbeStatus;
  readonly secondaryStatus: CliCapabilityProbeStatus;
  readonly activeTier?: "primary" | "secondary";
  readonly reason?: string;
}

export interface PreflightReport {
  readonly status: PreflightStatus;
  readonly repoId: string;
  readonly baseBranch: string;
  readonly baseSha?: string;
  readonly worktreeParentDir: string;
  readonly remoteWritesExecuted: 0;
  readonly trustScopeExpanded: false;
  readonly canRunFullAuto: boolean;
  readonly canRunCandidatePrOnly: boolean;
  readonly findings: readonly PreflightFinding[];
  readonly verifiedSkills: readonly VerifiedSkillSnapshot[];
  readonly cliProbes: readonly CliCapabilityProbeResult[];
  readonly roleAvailability: readonly RoleAvailability[];
  readonly degradedRoles: readonly RoleAvailability[];
  readonly unaffectedRoles: readonly RoleAvailability[];
  readonly blockedRoles: readonly RoleAvailability[];
  readonly blockedCapabilities: readonly CliCapabilityProbeResult[];
}

function inspectGitRemote(
  options: RunPreflightOptions,
  findings: PreflightFinding[],
): string | undefined {
  const res = gitLsRemoteHeads(
    options.repoDir,
    options.remoteName ?? "origin",
  );
  if (!res.ok) {
    findings.push({
      code: "remote_unreachable",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: options.baseBranch,
      summary: `Remote repository could not be inspected: ${res.error}`,
      remediation: "Verify network access, remote URL, and read credentials.",
    });
    return undefined;
  }

  const branches = [...res.refs.keys()].sort();
  if (branches.length === 0) {
    findings.push({
      code: "empty_repository",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: options.baseBranch,
      summary: "Target remote repository is empty and has no commits or branches.",
      remediation: `Push an initial commit to "${options.baseBranch}" before launching Linear Mode.`,
    });
    return undefined;
  }

  const baseBranchSha = res.refs.get(options.baseBranch);
  if (baseBranchSha === undefined) {
    findings.push({
      code: "missing_base_branch",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: options.baseBranch,
      summary: `Baseline branch "${options.baseBranch}" does not exist on remote (found: ${branches.join(", ")}).`,
      remediation: `Create and push "${options.baseBranch}" or select an existing baseline branch.`,
    });
    return undefined;
  }

  if (!GIT_SHA_PATTERN.test(baseBranchSha)) {
    findings.push({
      code: "invalid_base_sha",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: options.baseBranch,
      summary: `Baseline branch "${options.baseBranch}" resolved to an invalid commit SHA.`,
      remediation:
        "Inspect remote refs and ensure the baseline branch points to a valid 40-character commit SHA.",
    });
    return undefined;
  }

  return baseBranchSha;
}

function evaluateProtectionPolicy(
  policy: BranchProtectionPolicy,
  baseBranch: string,
  findings: PreflightFinding[],
): void {
  if (policy.requiredApprovals > 0 && policy.hasDedicatedApprovalBot !== true) {
    findings.push({
      code: "branch_protection_requires_external_approval",
      severity: "blocking",
      degradableToCandidatePrOnly: true,
      subject: baseBranch,
      summary: `Branch "${baseBranch}" requires ${policy.requiredApprovals} external approval(s), blocking single-token unattended auto-merge.`,
      remediation:
        "Configure a dedicated approval bot/GitHub App, relax required approvals, or opt into candidate-PR-only mode at the Startup Gate.",
    });
  }
  if (!policy.allowSquashMerge) {
    findings.push({
      code: "branch_protection_squash_disabled",
      severity: "blocking",
      degradableToCandidatePrOnly: true,
      subject: baseBranch,
      summary: `Branch "${baseBranch}" disables squash merges required by Merge Gate.`,
      remediation:
        "Enable squash merges on the repository or opt into candidate-PR-only mode at the Startup Gate.",
    });
  }
}

function evaluateBranchProtection(
  result: BranchProtectionQueryResult,
  baseBranch: string,
  findings: PreflightFinding[],
): void {
  if (result.status === "auth_failed") {
    findings.push({
      code: "missing_credential",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: "GH_TOKEN",
      summary: result.message,
      remediation:
        "Authenticate GitHub CLI (`gh auth login`) or provide a valid `GH_TOKEN` with repository read access.",
    });
    return;
  }
  if (result.status === "command_failed") {
    findings.push({
      code: "remote_unreachable",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: baseBranch,
      summary: result.message,
      remediation:
        "Verify GitHub CLI availability, network connectivity, and repository access before launching Linear Mode.",
    });
    return;
  }
  if (result.status === "invalid_response") {
    findings.push({
      code: "remote_unreachable",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: baseBranch,
      summary: result.message,
      remediation:
        "Inspect `gh api` output and GitHub CLI version for malformed JSON responses.",
    });
    return;
  }
  evaluateProtectionPolicy(result.policy, baseBranch, findings);
}

function isGitHubTokenCredential(name: string): boolean {
  return name === "GH_TOKEN" || name === "GITHUB_TOKEN";
}

function runPreflightCommandSafe(
  runner: LiveCommandRunner,
  command: string,
  args: readonly string[],
  options: LiveCommandOptions,
): LiveCommandResult {
  try {
    return runner(command, args, options);
  } catch {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: "",
      timedOut: false,
      errorCode: "RUNNER_ERROR",
    };
  }
}

function buildGhAuthProbeOptions(options: RunPreflightOptions): LiveCommandOptions {
  const timeoutMs = isPositiveFiniteMs(options.timeouts.ackTimeoutMs)
    ? options.timeouts.ackTimeoutMs
    : DEFAULT_LIVE_COMMAND_TIMEOUT_MS;
  return buildCommandOptions({
    cwd: options.repoDir,
    env: options.env,
    timeoutMs,
  });
}

function shouldSkipGhAuthStatusFallback(tokenRes: LiveCommandResult): boolean {
  return (
    tokenRes.timedOut ||
    tokenRes.errorCode === "ENOENT" ||
    tokenRes.errorCode === "RUNNER_ERROR"
  );
}

function probeGhAuthReadOnly(options: RunPreflightOptions): boolean {
  const runner = options.commandRunner ?? DEFAULT_PREFLIGHT_COMMAND_RUNNER;
  const cmdOpts = buildGhAuthProbeOptions(options);
  const tokenRes = runPreflightCommandSafe(
    runner,
    "gh",
    ["auth", "token"],
    cmdOpts,
  );
  if (tokenRes.ok && isNonEmptyString(tokenRes.stdout)) {
    return true;
  }
  if (shouldSkipGhAuthStatusFallback(tokenRes)) {
    return false;
  }
  return runPreflightCommandSafe(runner, "gh", ["auth", "status"], cmdOpts).ok;
}

function buildMissingCredentialFinding(name: string): PreflightFinding {
  if (isGitHubTokenCredential(name)) {
    return {
      code: "missing_credential",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: name,
      summary: `Required GitHub credential "${name}" is missing (neither GH_TOKEN/GITHUB_TOKEN nor an authenticated \`gh auth login\` session was found).`,
      remediation:
        "Set `GH_TOKEN` or `GITHUB_TOKEN` in the environment, or authenticate GitHub CLI via `gh auth login` before launching Linear Mode.",
    };
  }
  return {
    code: "missing_credential",
    severity: "blocking",
    degradableToCandidatePrOnly: false,
    subject: name,
    summary: `Required credential "${name}" is missing or empty.`,
    remediation: `Configure "${name}" in the environment before launching Linear Mode.`,
  };
}

function checkCredentials(
  requiredCredentials: readonly string[],
  options: RunPreflightOptions,
  findings: PreflightFinding[],
): void {
  let cachedGhAuth: boolean | undefined;
  const hasGhAuth = (): boolean => {
    cachedGhAuth ??= probeGhAuthReadOnly(options);
    return cachedGhAuth;
  };
  for (const name of requiredCredentials) {
    const present = isGitHubTokenCredential(name)
      ? isNonEmptyString(options.env.GH_TOKEN) ||
        isNonEmptyString(options.env.GITHUB_TOKEN) ||
        hasGhAuth()
      : isNonEmptyString(options.env[name]);
    if (!present) {
      findings.push(buildMissingCredentialFinding(name));
    }
  }
}

function checkWorktreeParent(
  worktreeParentDir: string,
  trustedWorktreeParents: readonly string[],
  findings: PreflightFinding[],
): boolean {
  const trimmed = worktreeParentDir.trim();
  if (!isAbsolute(trimmed) || resolve(trimmed) === "/") {
    findings.push({
      code: "worktree_parent_invalid",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: worktreeParentDir,
      summary: `Worktree parent directory "${worktreeParentDir}" must be a controlled non-root absolute path.`,
      remediation:
        "Configure a dedicated pre-trusted absolute directory for dynamic Linear Mode worktrees.",
    });
    return false;
  }

  if (!existsSync(trimmed) || !statSync(trimmed).isDirectory()) {
    findings.push({
      code: "worktree_parent_invalid",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: trimmed,
      summary: `Worktree parent directory "${trimmed}" does not exist or is not a directory.`,
      remediation: `Create directory "${trimmed}" and pre-trust it before launching Linear Mode.`,
    });
    return false;
  }

  const resolvedTrustedSet = new Set(
    trustedWorktreeParents
      .filter((dir) => dir.trim() !== "")
      .map((dir) => resolve(dir)),
  );
  if (!resolvedTrustedSet.has(resolve(trimmed))) {
    findings.push({
      code: "worktree_parent_untrusted",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: trimmed,
      summary: `Worktree parent directory "${trimmed}" is not pre-trusted; Preflight will not expand trust scope.`,
      remediation: `Explicitly trust "${trimmed}" in your Agent CLI(s) without expanding trust to broader parent directories.`,
    });
    return false;
  }

  return true;
}

function extractSkillVersion(content: string): string {
  const fmMatch = /^---\r?\n[\s\S]*?\r?\n---/.exec(content);
  const verMatch =
    fmMatch !== null ? /^version:\s*(\S.*)$/m.exec(fmMatch[0]) : null;
  const version = verMatch?.[1];
  if (version !== undefined) {
    return version.trim();
  }
  const digest = createHash("sha256").update(content).digest("hex");
  return `sha256:${digest.slice(0, 12)}`;
}

function parseSkillDirList(raw: string): readonly string[] {
  return raw
    .split(delimiter)
    .flatMap((part) => part.split(","))
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function resolveHomeDir(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (isNonEmptyString(env.HOME)) {
    return env.HOME.trim();
  }
  if (isNonEmptyString(env.USERPROFILE)) {
    return env.USERPROFILE.trim();
  }
  const fallback = homedir();
  return isNonEmptyString(fallback) ? fallback : undefined;
}

function resolveSkillSearchDirs(options: RunPreflightOptions): readonly string[] {
  const baseCwd = options.cwd ?? options.repoDir;
  const extraDirs = (options.extraSkillDirs ?? [])
    .map((dir) => dir.trim())
    .filter((dir) => dir !== "")
    .map((dir) => resolve(baseCwd, dir));
  const envRaw = options.env.LINEAR_MODE_SKILLS_DIRS;
  const envDirs = isNonEmptyString(envRaw)
    ? parseSkillDirList(envRaw).map((dir) => resolve(baseCwd, dir))
    : [];
  const home = resolveHomeDir(options.env);
  const homeDirs =
    home !== undefined
      ? [
          join(home, ".agents", "skills"),
          join(home, ".gemini", "config", "skills"),
          join(home, ".claude", "skills"),
        ]
      : [];
  return [
    ...new Set([
      ...extraDirs,
      ...envDirs,
      resolve(baseCwd, "skills"),
      resolve(options.repoDir, "skills"),
      ...homeDirs.map((dir) => resolve(dir)),
    ]),
  ];
}

function isIgnorableSkillReadError(error: unknown): boolean {
  if (!isPlainRecord(error) || typeof error.code !== "string") {
    return false;
  }
  return (
    error.code === "ENOENT" ||
    error.code === "ENOTDIR" ||
    error.code === "EACCES" ||
    error.code === "EPERM"
  );
}

function findSkillInDirs(
  skillName: string,
  searchDirs: readonly string[],
): VerifiedSkillSnapshot | undefined {
  for (const dir of searchDirs) {
    const skillPath = join(dir, skillName, "SKILL.md");
    try {
      const content = readFileSync(skillPath, "utf8");
      return {
        name: skillName,
        version: extractSkillVersion(content),
        path: skillPath,
      };
    } catch (error) {
      if (!isIgnorableSkillReadError(error)) {
        throw error;
      }
    }
  }
  return undefined;
}

function checkSkills(
  requiredSkills: readonly string[],
  searchDirs: readonly string[],
  findings: PreflightFinding[],
): readonly VerifiedSkillSnapshot[] {
  const verified: VerifiedSkillSnapshot[] = [];
  for (const skillName of requiredSkills) {
    const found = findSkillInDirs(skillName, searchDirs);
    if (found === undefined) {
      findings.push({
        code: "missing_skill",
        severity: "blocking",
        degradableToCandidatePrOnly: false,
        subject: skillName,
        summary: `Required composed skill "${skillName}" is not installed.`,
        remediation: `Install the "${skillName}" skill before launching Linear Mode.`,
      });
      continue;
    }
    verified.push(found);
  }
  return verified.sort((a, b) => a.name.localeCompare(b.name));
}

function isPositiveFiniteMs(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function validateTimeouts(
  timeouts: PreflightTimeouts,
  findings: PreflightFinding[],
): boolean {
  const ackValid = isPositiveFiniteMs(timeouts.ackTimeoutMs);
  const replyValid = isPositiveFiniteMs(timeouts.replyTimeoutMs);
  if (!ackValid || !replyValid) {
    findings.push({
      code: "invalid_timeout",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: "timeouts",
      summary:
        "Preflight wait timeouts (ackTimeoutMs, replyTimeoutMs) must be positive finite numbers.",
      remediation:
        "Provide strictly positive finite timeout bounds in milliseconds so no wait can hang indefinitely.",
    });
    return false;
  }
  return true;
}

interface CapabilityTarget {
  readonly capabilityKey: string;
  readonly cli: string;
  readonly model: string;
  readonly cliArgs: readonly string[];
  readonly usedBy: RoleTierBinding[];
}

function collectCapabilityTargets(
  pairs: readonly RolePairDescriptor[],
  options: RunPreflightOptions,
): readonly CapabilityTarget[] {
  const targets = new Map<string, CapabilityTarget>();
  const tierOptions = {
    parentSession: options.parentSession,
    detectedClis: options.detectedClis,
  };
  for (const descriptor of pairs) {
    for (const tierName of ["primary", "secondary"] as const) {
      const resolved = resolveModelTier(
        descriptor.pair[tierName],
        options.config,
        tierOptions,
      );
      const binding: RoleTierBinding = {
        role: descriptor.role,
        ...(descriptor.seatId !== undefined ? { seatId: descriptor.seatId } : {}),
        tier: tierName,
      };
      const existing = targets.get(resolved.capabilityKey);
      if (existing !== undefined) {
        existing.usedBy.push(binding);
      } else {
        targets.set(resolved.capabilityKey, {
          capabilityKey: resolved.capabilityKey,
          cli: resolved.cli,
          model: resolved.model,
          cliArgs: resolved.cliArgs,
          usedBy: [binding],
        });
      }
    }
  }
  return [...targets.values()];
}

function formatProbePingInstruction(expectedToken: string): string {
  return `Reply verbatim with ${expectedToken} and perform zero file edits.`;
}

function hasTrustPromptText(text: string | undefined): boolean {
  return text !== undefined && TRUST_PROMPT_PATTERN.test(text);
}

function formatTransportError(error: unknown): string {
  return redactSensitiveText(
    error instanceof Error ? error.message : String(error),
  );
}

interface ProbeTargetSpec {
  readonly target: CapabilityTarget;
  readonly cwd: string;
  readonly timeouts: PreflightTimeouts;
}

interface ProbeTargetContext extends ProbeTargetSpec {
  readonly transport: HerdrPatmatTransport;
}

function buildCliProbeResult(
  spec: ProbeTargetSpec,
  status: CliCapabilityProbeStatus,
  reason: string,
  timeoutBoundMs: number,
): CliCapabilityProbeResult {
  const { target, cwd } = spec;
  return {
    capabilityKey: target.capabilityKey,
    cli: target.cli,
    model: target.model,
    cwd,
    status,
    trustScopeExpanded: false,
    reason,
    timeoutBoundMs,
    usedBy: target.usedBy,
  };
}

function buildTrustBlockedResult(
  spec: ProbeTargetSpec,
  timeoutBoundMs: number,
): CliCapabilityProbeResult {
  const { target, cwd } = spec;
  return buildCliProbeResult(
    spec,
    "blocked_trust_prompt",
    `CLI "${target.cli}" (${target.model}) blocked on directory trust confirmation prompt in "${cwd}" without expanding trust scope; pre-trust "${cwd}" or pass "--add-dir".`,
    timeoutBoundMs,
  );
}

async function safeReadProbeOutput(
  session: AgentSession,
  lines: number,
): Promise<string | undefined> {
  try {
    const res = await session.readOutput({ lines });
    return res.ok ? res.text : undefined;
  } catch {
    return undefined;
  }
}

async function isTrustBlockedError(
  session: AgentSession,
  errorMessage: string | undefined,
  outputLines: number,
): Promise<boolean> {
  if (hasTrustPromptText(errorMessage)) {
    return true;
  }
  const paneOutput = await safeReadProbeOutput(session, outputLines);
  return hasTrustPromptText(paneOutput);
}

async function evaluateAckWait(
  session: AgentSession,
  ackWait: AgentWaitResult,
  spec: ProbeTargetSpec,
): Promise<CliCapabilityProbeResult | undefined> {
  const { target, timeouts } = spec;
  if (ackWait.ok && ackWait.satisfied) {
    return undefined;
  }
  if (ackWait.blocked) {
    return buildTrustBlockedResult(spec, timeouts.ackTimeoutMs);
  }
  const detail = ackWait.ok ? ackWait.reply : ackWait.message;
  if (await isTrustBlockedError(session, detail, 40)) {
    return buildTrustBlockedResult(spec, timeouts.ackTimeoutMs);
  }
  if (ackWait.timedOut || ackWait.ok) {
    return buildCliProbeResult(
      spec,
      "timeout_ack",
      `CLI "${target.cli}" (${target.model}) did not ACK probe within ${timeouts.ackTimeoutMs}ms.`,
      timeouts.ackTimeoutMs,
    );
  }
  return buildCliProbeResult(
    spec,
    "spawn_failed",
    `Failed while waiting for ACK from CLI "${target.cli}" (${target.model}): ${ackWait.message}`,
    timeouts.ackTimeoutMs,
  );
}

interface FailedProbeStepConfig {
  readonly timeoutStatus: "timeout_ack" | "timeout_reply";
  readonly timeoutBoundMs: number;
  readonly timeoutReason: string;
  readonly failureReason: string;
  readonly outputLines: number;
}

async function evaluateFailedProbeStep(
  session: AgentSession,
  failure: { readonly timedOut: boolean; readonly message: string },
  spec: ProbeTargetSpec,
  config: FailedProbeStepConfig,
): Promise<CliCapabilityProbeResult> {
  if (await isTrustBlockedError(session, failure.message, config.outputLines)) {
    return buildTrustBlockedResult(spec, config.timeoutBoundMs);
  }
  if (failure.timedOut) {
    return buildCliProbeResult(
      spec,
      config.timeoutStatus,
      config.timeoutReason,
      config.timeoutBoundMs,
    );
  }
  return buildCliProbeResult(
    spec,
    "spawn_failed",
    config.failureReason,
    config.timeoutBoundMs,
  );
}

function hasExpectedReplyToken(
  replyText: string | undefined,
  paneOutput: string | undefined,
  expectedToken: string,
): boolean {
  return (
    (replyText !== undefined && replyText.includes(expectedToken)) ||
    (paneOutput !== undefined && paneOutput.includes(expectedToken))
  );
}

async function evaluateReplyWait(
  session: AgentSession,
  replyWait: AgentWaitResult,
  expectedToken: string,
  spec: ProbeTargetSpec,
): Promise<CliCapabilityProbeResult> {
  const { target, timeouts } = spec;
  if (replyWait.blocked) {
    return buildTrustBlockedResult(spec, timeouts.replyTimeoutMs);
  }
  if (!replyWait.ok) {
    return evaluateFailedProbeStep(session, replyWait, spec, {
      timeoutStatus: "timeout_reply",
      timeoutBoundMs: timeouts.replyTimeoutMs,
      timeoutReason: `CLI "${target.cli}" (${target.model}) did not reply to probe within ${timeouts.replyTimeoutMs}ms.`,
      failureReason: `Failed while waiting for reply from CLI "${target.cli}" (${target.model}): ${replyWait.message}`,
      outputLines: 80,
    });
  }
  if (hasTrustPromptText(replyWait.reply)) {
    return buildTrustBlockedResult(spec, timeouts.replyTimeoutMs);
  }
  const paneOutput = await safeReadProbeOutput(session, 80);
  if (hasTrustPromptText(paneOutput)) {
    return buildTrustBlockedResult(spec, timeouts.replyTimeoutMs);
  }
  if (
    !replyWait.satisfied ||
    !hasExpectedReplyToken(replyWait.reply, paneOutput, expectedToken)
  ) {
    return buildCliProbeResult(
      spec,
      "invalid_reply",
      `CLI "${target.cli}" (${target.model}) replied without matching probe token "${expectedToken}".`,
      timeouts.replyTimeoutMs,
    );
  }
  return buildCliProbeResult(
    spec,
    "ready",
    `CLI "${target.cli}" (${target.model}) completed spawn -> ACK -> reply within timeout bounds.`,
    timeouts.replyTimeoutMs,
  );
}

async function evaluateProbeException(
  session: AgentSession,
  error: unknown,
  spec: ProbeTargetSpec,
): Promise<CliCapabilityProbeResult> {
  const { target, timeouts } = spec;
  const errorMessage = formatTransportError(error);
  if (await isTrustBlockedError(session, errorMessage, 40)) {
    return buildTrustBlockedResult(spec, timeouts.ackTimeoutMs);
  }
  return buildCliProbeResult(
    spec,
    "spawn_failed",
    `Preflight probe failed for CLI "${target.cli}" (${target.model}): ${errorMessage}`,
    timeouts.ackTimeoutMs,
  );
}

async function executeSpawnedProbe(
  session: AgentSession,
  probeId: string,
  expectedToken: string,
  ctx: ProbeTargetContext,
): Promise<CliCapabilityProbeResult> {
  const { target, timeouts } = ctx;
  try {
    const askRes = await session.ask({
      subject: `preflight-probe ${probeId}`,
      body: formatProbePingInstruction(expectedToken),
      timeoutMs: timeouts.ackTimeoutMs,
    });
    if (!askRes.ok) {
      return await evaluateFailedProbeStep(session, askRes, ctx, {
        timeoutStatus: "timeout_ack",
        timeoutBoundMs: timeouts.ackTimeoutMs,
        timeoutReason: `CLI "${target.cli}" (${target.model}) timed out sending probe ping within ${timeouts.ackTimeoutMs}ms.`,
        failureReason: `Failed to send probe ping to CLI "${target.cli}" (${target.model}): ${askRes.message}`,
        outputLines: 40,
      });
    }

    const ackWait = await session.wait({
      until: "active",
      timeoutMs: timeouts.ackTimeoutMs,
    });
    const ackFailure = await evaluateAckWait(session, ackWait, ctx);
    if (ackFailure !== undefined) {
      return ackFailure;
    }

    const replyWait = await session.wait({
      until: "settled",
      timeoutMs: timeouts.replyTimeoutMs,
    });
    return await evaluateReplyWait(session, replyWait, expectedToken, ctx);
  } catch (error) {
    return await evaluateProbeException(session, error, ctx);
  }
}

type ProbeCleanupOutcome =
  | { readonly status: "cleaned" }
  | { readonly status: "timed_out"; readonly timeoutMs: number }
  | { readonly status: "failed"; readonly error: string };

type ProbeCleanupFailure = Exclude<
  ProbeCleanupOutcome,
  { readonly status: "cleaned" }
>;

interface TargetProbeExecution {
  readonly result: CliCapabilityProbeResult;
  readonly cleanup?: ProbeCleanupOutcome;
}

function toCleanupOutcome(
  reclaim: ReclaimResult,
  timeoutMs: number,
): ProbeCleanupOutcome {
  if (reclaim.ok) {
    return { status: "cleaned" };
  }
  if (reclaim.timedOut) {
    return { status: "timed_out", timeoutMs };
  }
  return { status: "failed", error: redactSensitiveText(reclaim.reason) };
}

function buildCleanupFailedFinding(
  target: CapabilityTarget,
  failure: ProbeCleanupFailure,
): PreflightFinding {
  const detail =
    failure.status === "timed_out"
      ? `timed out after ${failure.timeoutMs}ms`
      : `failed: ${failure.error}`;
  return {
    code: "cli_probe_cleanup_failed",
    severity: "degraded",
    degradableToCandidatePrOnly: true,
    subject: `${target.cli}:${target.model}`,
    summary: `Preflight probe cleanup for CLI "${target.cli}" (${target.model}) ${detail}.`,
    remediation: `Inspect and close any leftover preflight probe pane for "${target.cli}" (${target.model}) before launching Linear Mode.`,
  };
}

function buildSpawnFailureExecution(
  spec: ProbeTargetSpec,
  errorMessage: string,
): TargetProbeExecution {
  const { target, timeouts } = spec;
  if (hasTrustPromptText(errorMessage)) {
    return { result: buildTrustBlockedResult(spec, timeouts.ackTimeoutMs) };
  }
  return {
    result: buildCliProbeResult(
      spec,
      "spawn_failed",
      `Failed to spawn CLI "${target.cli}" (${target.model}): ${errorMessage}`,
      timeouts.ackTimeoutMs,
    ),
  };
}

async function probeCapabilityTarget(
  ctx: ProbeTargetContext,
  probeIndex: number,
): Promise<TargetProbeExecution> {
  const { target, cwd, timeouts, transport } = ctx;
  const probeId = `preflight-${probeIndex}-${target.cli}`;
  const expectedToken = `PONG:${probeId}`;
  let probeSettled = false;
  let cleanup: ProbeCleanupOutcome | undefined;

  try {
    const withResult = await transport.withAgent(
      {
        cli: target.cli,
        model: target.model,
        args: target.cliArgs,
        name: probeId,
        fullName: probeId,
        role: "preflight-probe",
        cwd,
        timeoutMs: timeouts.ackTimeoutMs,
      },
      (session) => executeSpawnedProbe(session, probeId, expectedToken, ctx),
      {
        spawnTimeoutMs: timeouts.ackTimeoutMs,
        reclaimTimeoutMs: timeouts.ackTimeoutMs,
        onReclaim: (reclaim) => {
          if (!probeSettled) {
            cleanup = toCleanupOutcome(reclaim, timeouts.ackTimeoutMs);
          }
        },
      },
    );
    if (!withResult.ok) {
      return buildSpawnFailureExecution(ctx, withResult.error.message);
    }
    const finalCleanup =
      cleanup ?? toCleanupOutcome(withResult.reclaim, timeouts.ackTimeoutMs);
    return { result: withResult.value, cleanup: finalCleanup };
  } catch (error) {
    return buildSpawnFailureExecution(ctx, formatTransportError(error));
  } finally {
    probeSettled = true;
  }
}

function evaluateSingleRoleAvailability(
  descriptor: RolePairDescriptor,
  primaryStatus: CliCapabilityProbeStatus,
  secondaryStatus: CliCapabilityProbeStatus,
): RoleAvailability {
  const base = {
    role: descriptor.role,
    ...(descriptor.seatId !== undefined ? { seatId: descriptor.seatId } : {}),
    primaryStatus,
    secondaryStatus,
  };
  if (primaryStatus === "ready" && secondaryStatus === "ready") {
    return { ...base, status: "ready", activeTier: "primary" };
  }
  if (primaryStatus === "ready") {
    return {
      ...base,
      status: "degraded",
      activeTier: "primary",
      reason: `Secondary tier unavailable (${secondaryStatus}); fallback degraded.`,
    };
  }
  if (secondaryStatus === "ready") {
    return {
      ...base,
      status: "degraded",
      activeTier: "secondary",
      reason: `Primary tier unavailable (${primaryStatus}); degraded to Secondary tier.`,
    };
  }
  return {
    ...base,
    status: "blocked",
    reason: `Both Primary (${primaryStatus}) and Secondary (${secondaryStatus}) tiers are unavailable.`,
  };
}

function resolveProbeStatus(
  probesByKey: ReadonlyMap<string, CliCapabilityProbeResult>,
  capabilityKey: string,
): CliCapabilityProbeStatus {
  return probesByKey.get(capabilityKey)?.status ?? "spawn_failed";
}

function buildRoleAvailabilityReport(
  pairs: readonly RolePairDescriptor[],
  options: RunPreflightOptions,
  probesByKey: ReadonlyMap<string, CliCapabilityProbeResult>,
  findings: PreflightFinding[],
): readonly RoleAvailability[] {
  const results: RoleAvailability[] = [];
  const tierOptions = {
    parentSession: options.parentSession,
    detectedClis: options.detectedClis,
  };
  for (const descriptor of pairs) {
    const primaryKey = resolveModelTier(
      descriptor.pair.primary,
      options.config,
      tierOptions,
    ).capabilityKey;
    const secondaryKey = resolveModelTier(
      descriptor.pair.secondary,
      options.config,
      tierOptions,
    ).capabilityKey;
    const primaryStatus = resolveProbeStatus(probesByKey, primaryKey);
    const secondaryStatus = resolveProbeStatus(probesByKey, secondaryKey);
    const availability = evaluateSingleRoleAvailability(
      descriptor,
      primaryStatus,
      secondaryStatus,
    );
    results.push(availability);
    if (availability.status === "blocked") {
      const targetName =
        descriptor.seatId !== undefined
          ? `${descriptor.role}[${descriptor.seatId}]`
          : descriptor.role;
      findings.push({
        code: "role_has_no_healthy_tier",
        severity: "blocking",
        degradableToCandidatePrOnly: false,
        subject: targetName,
        summary: `Role ${targetName} has no healthy Model Tier (${availability.reason}).`,
        remediation: `Resolve at least one CLI/Model Tier issue for ${targetName} before launching Linear Mode.`,
      });
    }
  }
  return results;
}

function buildCliProbeRemediation(result: CliCapabilityProbeResult): string {
  if (result.status === "blocked_trust_prompt") {
    return `Pre-trust worktree parent "${result.cwd}" in "${result.cli}" (or pass "--add-dir" where supported) without expanding broader parent trust scope, or explicitly acknowledge degraded fallback at the Startup Gate.`;
  }
  return `Resolve CLI "${result.cli}" (${result.status}) or explicitly acknowledge degraded fallback at the Startup Gate.`;
}

async function runCliConnectivityProbes(
  options: RunPreflightOptions,
  findings: PreflightFinding[],
): Promise<{
  readonly cliProbes: readonly CliCapabilityProbeResult[];
  readonly roleAvailability: readonly RoleAvailability[];
}> {
  const pairs = listRolePairs(options.config.roles);
  const targets = collectCapabilityTargets(pairs, options);
  const cliProbes: CliCapabilityProbeResult[] = [];
  const probesByKey = new Map<string, CliCapabilityProbeResult>();

  for (const [i, target] of targets.entries()) {
    const ctx: ProbeTargetContext = {
      target,
      cwd: options.worktreeParentDir,
      timeouts: options.timeouts,
      transport: options.transport,
    };
    const { result, cleanup } = await probeCapabilityTarget(ctx, i);
    cliProbes.push(result);
    probesByKey.set(result.capabilityKey, result);
    if (result.status !== "ready") {
      findings.push({
        code: "cli_capability_blocked",
        severity: "degraded",
        degradableToCandidatePrOnly: true,
        subject: `${result.cli}:${result.model}`,
        summary: result.reason,
        remediation: buildCliProbeRemediation(result),
      });
    }
    if (cleanup !== undefined && cleanup.status !== "cleaned") {
      findings.push(buildCleanupFailedFinding(target, cleanup));
    }
  }

  const roleAvailability = buildRoleAvailabilityReport(
    pairs,
    options,
    probesByKey,
    findings,
  );
  return { cliProbes, roleAvailability };
}

function summarizePreflightStatus(
  findings: readonly PreflightFinding[],
): {
  readonly status: PreflightStatus;
  readonly canRunFullAuto: boolean;
  readonly canRunCandidatePrOnly: boolean;
} {
  const hasHardBlocker = findings.some(
    (f) => f.severity === "blocking" && !f.degradableToCandidatePrOnly,
  );
  if (hasHardBlocker) {
    return {
      status: "blocked",
      canRunFullAuto: false,
      canRunCandidatePrOnly: false,
    };
  }
  if (findings.length > 0) {
    return {
      status: "degraded",
      canRunFullAuto: false,
      canRunCandidatePrOnly: true,
    };
  }
  return {
    status: "ready",
    canRunFullAuto: true,
    canRunCandidatePrOnly: true,
  };
}

export async function runPreflight(
  options: RunPreflightOptions,
): Promise<PreflightReport> {
  const findings: PreflightFinding[] = [];
  const timeoutsValid = validateTimeouts(options.timeouts, findings);

  const baseSha = inspectGitRemote(options, findings);

  const protection = await options.branchProtectionProbe.getBranchProtection(
    options.repoId,
    options.baseBranch,
  );
  evaluateBranchProtection(protection, options.baseBranch, findings);

  const requiredCredentials =
    options.requiredCredentials ?? DEFAULT_REQUIRED_CREDENTIALS;
  checkCredentials(requiredCredentials, options, findings);

  const requiredSkills = options.requiredSkills ?? DEFAULT_REQUIRED_SKILLS;
  const verifiedSkills = checkSkills(
    requiredSkills,
    resolveSkillSearchDirs(options),
    findings,
  );

  const worktreeParentValid = checkWorktreeParent(
    options.worktreeParentDir,
    options.trustedWorktreeParents,
    findings,
  );

  const connectivity =
    timeoutsValid && worktreeParentValid
      ? await runCliConnectivityProbes(options, findings)
      : { cliProbes: [], roleAvailability: [] };

  const blockedCapabilities = connectivity.cliProbes.filter(
    (p) => p.status !== "ready",
  );
  const unaffectedRoles = connectivity.roleAvailability.filter(
    (r) => r.status === "ready",
  );
  const degradedRoles = connectivity.roleAvailability.filter(
    (r) => r.status === "degraded",
  );
  const blockedRoles = connectivity.roleAvailability.filter(
    (r) => r.status === "blocked",
  );

  const summary = summarizePreflightStatus(findings);

  return {
    status: summary.status,
    repoId: options.repoId,
    baseBranch: options.baseBranch,
    ...(baseSha !== undefined ? { baseSha } : {}),
    worktreeParentDir: options.worktreeParentDir,
    remoteWritesExecuted: 0,
    trustScopeExpanded: false,
    canRunFullAuto: summary.canRunFullAuto,
    canRunCandidatePrOnly: summary.canRunCandidatePrOnly,
    findings,
    verifiedSkills,
    cliProbes: connectivity.cliProbes,
    roleAvailability: connectivity.roleAvailability,
    degradedRoles,
    unaffectedRoles,
    blockedRoles,
    blockedCapabilities,
  };
}
