import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type {
  BranchProtectionPolicy,
  BranchProtectionPort,
  BranchProtectionQueryResult,
} from "../adapters/github.ts";
import { type GitHelperOptions, gitLsRemoteHeads } from "../adapters/live/runner.ts";
import { resolveTierCliArgs } from "../dispatch/herdr-patmat.ts";
import type {
  AgentLifecycleState,
  LinearModeConfig,
  ModelTierConfig,
  ParentSessionContext,
  RoleName,
  RolesConfig,
  RoleTierPair,
} from "../domain/types.ts";
import { redactSensitiveText } from "../ledger/redaction.ts";

export const DEFAULT_REQUIRED_SKILLS = [
  "grill-with-docs",
  "to-spec",
  "tdd",
  "ub-mode",
  "handoff",
  "pat-mat",
] as const;

const DEFAULT_REQUIRED_CREDENTIALS = ["GH_TOKEN"] as const;

const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const TRUST_PROMPT_PATTERN =
  /do you trust|trust this folder|trust the authors|trust this directory|trust confirmation|allow access to this directory/i;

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

export type RemoteInspectionResult =
  | { readonly ok: false; readonly error: string }
  | {
      readonly ok: true;
      readonly isEmpty: true;
      readonly branches: readonly string[];
    }
  | {
      readonly ok: true;
      readonly isEmpty: false;
      readonly branches: readonly string[];
      readonly baseBranchSha?: string;
    };

export interface PreflightRepoProbe {
  inspectRemote(
    repoId: string,
    baseBranch: string,
  ): Promise<RemoteInspectionResult> | RemoteInspectionResult;
}

export type {
  BranchProtectionPolicy,
  BranchProtectionPort,
  BranchProtectionQueryResult,
};

export type PreflightBranchProtectionProbe = BranchProtectionPort;

export interface CredentialCheckResult {
  readonly present: boolean;
  readonly detail?: string;
}

export interface PreflightCredentialProbe {
  check(
    credentialName: string,
  ): Promise<CredentialCheckResult> | CredentialCheckResult;
}

export interface SkillCheckResult {
  readonly found: boolean;
  readonly version?: string;
  readonly path?: string;
}

export interface PreflightSkillProbe {
  check(skillName: string): Promise<SkillCheckResult> | SkillCheckResult;
}

export type WorktreeParentInspection =
  | { readonly status: "missing" }
  | { readonly status: "not_directory" }
  | { readonly status: "untrusted" }
  | { readonly status: "trusted" };

export interface PreflightWorktreeParentProbe {
  inspect(
    parentDir: string,
  ): Promise<WorktreeParentInspection> | WorktreeParentInspection;
}

export interface CliProbeHandle {
  readonly probeId: string;
  readonly agentId: string;
  readonly paneId: string;
  readonly fullName: string;
}

export interface CliProbeSpawnRequest {
  readonly probeId: string;
  readonly cli: string;
  readonly model: string;
  readonly afkArgs: readonly string[];
  readonly cwd: string;
}

export type CliProbeSpawnResult =
  | { readonly ok: true; readonly handle: CliProbeHandle }
  | { readonly ok: false; readonly error: string };

export interface CliProbeWaitResult {
  readonly state: AgentLifecycleState;
  readonly timedOut: boolean;
  readonly acked?: boolean;
  readonly reply?: string;
  readonly paneOutput?: string;
}

export interface CliProbeTransport {
  spawnProbe(
    request: CliProbeSpawnRequest,
  ): Promise<CliProbeSpawnResult> | CliProbeSpawnResult;
  sendProbePing(
    handle: CliProbeHandle,
    expectedReplyToken: string,
  ): Promise<void> | void;
  waitForAck(
    handle: CliProbeHandle,
    timeoutMs: number,
  ): Promise<CliProbeWaitResult> | CliProbeWaitResult;
  waitForReply(
    handle: CliProbeHandle,
    timeoutMs: number,
  ): Promise<CliProbeWaitResult> | CliProbeWaitResult;
  cleanupProbe(handle: CliProbeHandle): Promise<void> | void;
}

export interface PreflightTimeouts {
  readonly ackTimeoutMs: number;
  readonly replyTimeoutMs: number;
}

export interface RunPreflightOptions {
  readonly repoId: string;
  readonly baseBranch: string;
  readonly config: LinearModeConfig;
  readonly worktreeParentDir: string;
  readonly timeouts: PreflightTimeouts;
  readonly parentSession?: ParentSessionContext;
  readonly requiredCredentials?: readonly string[];
  readonly requiredSkills?: readonly string[];
  readonly repoProbe: PreflightRepoProbe;
  readonly branchProtectionProbe: PreflightBranchProtectionProbe;
  readonly credentialProbe: PreflightCredentialProbe;
  readonly skillProbe: PreflightSkillProbe;
  readonly worktreeParentProbe: PreflightWorktreeParentProbe;
  readonly cliTransport: CliProbeTransport;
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

export function createGitPreflightRepoProbe(
  repoDir: string,
  remoteName = "origin",
  options: GitHelperOptions = {},
): PreflightRepoProbe {
  return {
    inspectRemote(_repoId: string, baseBranch: string): RemoteInspectionResult {
      const res = gitLsRemoteHeads(repoDir, remoteName, options);
      if (!res.ok) {
        return { ok: false, error: res.error };
      }

      const branches = [...res.refs.keys()].sort();
      if (branches.length === 0) {
        return { ok: true, isEmpty: true, branches };
      }
      const baseBranchSha = res.refs.get(baseBranch);
      return {
        ok: true,
        isEmpty: false,
        branches,
        ...(baseBranchSha !== undefined ? { baseBranchSha } : {}),
      };
    },
  };
}

export function createEnvCredentialProbe(
  env: Readonly<Record<string, string | undefined>>,
): PreflightCredentialProbe {
  return {
    check(credentialName: string): CredentialCheckResult {
      const value = env[credentialName];
      const present = typeof value === "string" && value.trim() !== "";
      return { present };
    },
  };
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

export function createFsSkillProbe(
  searchDirs: readonly string[],
): PreflightSkillProbe {
  return {
    check(skillName: string): SkillCheckResult {
      for (const dir of searchDirs) {
        const skillPath = join(dir, skillName, "SKILL.md");
        if (existsSync(skillPath)) {
          const content = readFileSync(skillPath, "utf8");
          return {
            found: true,
            version: extractSkillVersion(content),
            path: skillPath,
          };
        }
      }
      return { found: false };
    },
  };
}

export function createFsWorktreeParentProbe(
  trustedParents: readonly string[],
): PreflightWorktreeParentProbe {
  const normalizedTrusted = new Set(trustedParents.map((dir) => resolve(dir)));
  return {
    inspect(parentDir: string): WorktreeParentInspection {
      if (!existsSync(parentDir)) {
        return { status: "missing" };
      }
      if (!statSync(parentDir).isDirectory()) {
        return { status: "not_directory" };
      }
      return normalizedTrusted.has(resolve(parentDir))
        ? { status: "trusted" }
        : { status: "untrusted" };
    },
  };
}

function evaluateRemoteInspection(
  inspection: RemoteInspectionResult,
  baseBranch: string,
  findings: PreflightFinding[],
): string | undefined {
  if (!inspection.ok) {
    findings.push({
      code: "remote_unreachable",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: baseBranch,
      summary: `Remote repository could not be inspected: ${inspection.error}`,
      remediation: "Verify network access, remote URL, and read credentials.",
    });
    return undefined;
  }

  if (inspection.isEmpty) {
    findings.push({
      code: "empty_repository",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: baseBranch,
      summary: "Target remote repository is empty and has no commits or branches.",
      remediation: `Push an initial commit to "${baseBranch}" before launching Linear Mode.`,
    });
    return undefined;
  }

  if (inspection.baseBranchSha === undefined) {
    findings.push({
      code: "missing_base_branch",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: baseBranch,
      summary: `Baseline branch "${baseBranch}" does not exist on remote (found: ${inspection.branches.join(", ")}).`,
      remediation: `Create and push "${baseBranch}" or select an existing baseline branch.`,
    });
    return undefined;
  }

  if (!GIT_SHA_PATTERN.test(inspection.baseBranchSha)) {
    findings.push({
      code: "invalid_base_sha",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: baseBranch,
      summary: `Baseline branch "${baseBranch}" resolved to an invalid commit SHA.`,
      remediation: "Inspect remote refs and ensure the baseline branch points to a valid 40-character commit SHA.",
    });
    return undefined;
  }

  return inspection.baseBranchSha;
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

async function checkCredentials(
  requiredCredentials: readonly string[],
  credentialProbe: PreflightCredentialProbe,
  findings: PreflightFinding[],
): Promise<void> {
  for (const name of requiredCredentials) {
    const result = await credentialProbe.check(name);
    if (!result.present) {
      findings.push({
        code: "missing_credential",
        severity: "blocking",
        degradableToCandidatePrOnly: false,
        subject: name,
        summary: `Required credential "${name}" is missing or empty.`,
        remediation: `Configure "${name}" in the environment before launching Linear Mode.`,
      });
    }
  }
}

async function checkWorktreeParent(
  worktreeParentDir: string,
  probe: PreflightWorktreeParentProbe,
  findings: PreflightFinding[],
): Promise<boolean> {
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

  const inspection = await probe.inspect(trimmed);
  if (inspection.status === "missing" || inspection.status === "not_directory") {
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

  if (inspection.status === "untrusted") {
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

async function checkSkills(
  requiredSkills: readonly string[],
  skillProbe: PreflightSkillProbe,
  findings: PreflightFinding[],
): Promise<readonly VerifiedSkillSnapshot[]> {
  const verified: VerifiedSkillSnapshot[] = [];
  for (const skillName of requiredSkills) {
    const result = await skillProbe.check(skillName);
    if (!result.found) {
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
    verified.push({
      name: skillName,
      version: result.version !== undefined ? result.version : "unversioned",
      ...(result.path !== undefined ? { path: result.path } : {}),
    });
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

export interface RolePairDescriptor {
  readonly role: RoleName;
  readonly seatId?: string;
  readonly pair: RoleTierPair;
}

interface CapabilityTarget {
  readonly capabilityKey: string;
  readonly cli: string;
  readonly model: string;
  readonly afkArgs: readonly string[];
  readonly usedBy: RoleTierBinding[];
}

export function listRolePairs(roles: RolesConfig): readonly RolePairDescriptor[] {
  return [
    { role: "Coordinator", pair: roles.Coordinator },
    { role: "Researcher", pair: roles.Researcher },
    { role: "Implementer", pair: roles.Implementer },
    ...roles.Reviewer.map((seat) => ({
      role: "Reviewer" as const,
      seatId: seat.seatId,
      pair: seat,
    })),
    ...roles.Verifier.map((seat) => ({
      role: "Verifier" as const,
      seatId: seat.seatId,
      pair: seat,
    })),
  ];
}

export function resolveProbeCliArgs(
  tier: ModelTierConfig,
  cli: string,
  parent?: ParentSessionContext,
): readonly string[] {
  return resolveTierCliArgs(
    {
      cli,
      afkArgs: tier.afkArgs,
      reasoningBudget: tier.reasoningBudget,
    },
    {
      parentAfkArgs: parent?.afkArgs,
      parentReasoningBudget: parent?.reasoningBudget,
    },
  );
}

export function resolveCapabilityFields(
  tier: ModelTierConfig,
  parent: ParentSessionContext | undefined,
): {
  readonly capabilityKey: string;
  readonly cli: string;
  readonly model: string;
  readonly afkArgs: readonly string[];
} {
  const cli =
    tier.cli === "inherit-parent" && parent !== undefined ? parent.cli : tier.cli;
  const model =
    tier.model === "inherit-parent" && parent !== undefined
      ? parent.model
      : tier.model;
  const afkArgs = resolveProbeCliArgs(tier, cli, parent);
  const capabilityKey = `${cli}::${model}::${afkArgs.join("\0")}`;
  return { capabilityKey, cli, model, afkArgs };
}

function collectCapabilityTargets(
  pairs: readonly RolePairDescriptor[],
  parent: ParentSessionContext | undefined,
): readonly CapabilityTarget[] {
  const targets = new Map<string, CapabilityTarget>();
  for (const descriptor of pairs) {
    for (const tierName of ["primary", "secondary"] as const) {
      const fields = resolveCapabilityFields(descriptor.pair[tierName], parent);
      const binding: RoleTierBinding = {
        role: descriptor.role,
        ...(descriptor.seatId !== undefined ? { seatId: descriptor.seatId } : {}),
        tier: tierName,
      };
      const existing = targets.get(fields.capabilityKey);
      if (existing !== undefined) {
        existing.usedBy.push(binding);
      } else {
        targets.set(fields.capabilityKey, { ...fields, usedBy: [binding] });
      }
    }
  }
  return [...targets.values()];
}

function isTrustPromptBlocked(waitResult: CliProbeWaitResult): boolean {
  return (
    waitResult.state === "blocked" ||
    (waitResult.paneOutput !== undefined &&
      TRUST_PROMPT_PATTERN.test(waitResult.paneOutput))
  );
}

type BoundedTransportOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly timedOut: true }
  | { readonly ok: false; readonly timedOut: false; readonly error: string };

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
  readonly transport: CliProbeTransport;
}

async function runBoundedTransportOp<T>(
  op: () => Promise<T> | T,
  timeoutMs: number,
  onLateResolve?: (value: T) => Promise<void> | void,
): Promise<BoundedTransportOutcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadline = new Promise<BoundedTransportOutcome<T>>((resolveDeadline) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolveDeadline({ ok: false, timedOut: true });
    }, timeoutMs);
  });
  const execution = Promise.resolve()
    .then(op)
    .then(
      (value): BoundedTransportOutcome<T> => {
        if (timedOut && onLateResolve !== undefined) {
          void Promise.resolve()
            .then(() => onLateResolve(value))
            .catch(() => undefined);
        }
        return { ok: true, value };
      },
      (error: unknown): BoundedTransportOutcome<T> => ({
        ok: false,
        timedOut: false,
        error: formatTransportError(error),
      }),
    );
  try {
    return await Promise.race([execution, deadline]);
  } finally {
    clearTimeout(timer);
  }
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

function classifyAckWait(
  ackResult: CliProbeWaitResult,
  spec: ProbeTargetSpec,
): CliCapabilityProbeResult | undefined {
  const { target, cwd, timeouts } = spec;
  if (isTrustPromptBlocked(ackResult)) {
    return buildCliProbeResult(
      spec,
      "blocked_trust_prompt",
      `CLI "${target.cli}" (${target.model}) blocked on directory trust confirmation prompt in "${cwd}" without expanding trust scope.`,
      timeouts.ackTimeoutMs,
    );
  }
  if (ackResult.timedOut || ackResult.acked === false) {
    return buildCliProbeResult(
      spec,
      "timeout_ack",
      `CLI "${target.cli}" (${target.model}) did not ACK probe within ${timeouts.ackTimeoutMs}ms.`,
      timeouts.ackTimeoutMs,
    );
  }
  return undefined;
}

function classifyReplyWait(
  replyResult: CliProbeWaitResult,
  expectedToken: string,
  spec: ProbeTargetSpec,
): CliCapabilityProbeResult {
  const { target, cwd, timeouts } = spec;
  if (isTrustPromptBlocked(replyResult)) {
    return buildCliProbeResult(
      spec,
      "blocked_trust_prompt",
      `CLI "${target.cli}" (${target.model}) blocked on directory trust confirmation prompt in "${cwd}" without expanding trust scope.`,
      timeouts.replyTimeoutMs,
    );
  }
  if (replyResult.timedOut) {
    return buildCliProbeResult(
      spec,
      "timeout_reply",
      `CLI "${target.cli}" (${target.model}) did not reply to probe within ${timeouts.replyTimeoutMs}ms.`,
      timeouts.replyTimeoutMs,
    );
  }
  if (
    replyResult.reply === undefined ||
    !replyResult.reply.includes(expectedToken)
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

async function sendProbePingBounded(
  handle: CliProbeHandle,
  expectedToken: string,
  ctx: ProbeTargetContext,
): Promise<CliCapabilityProbeResult | undefined> {
  const { target, timeouts, transport } = ctx;
  const outcome = await runBoundedTransportOp(
    () => transport.sendProbePing(handle, expectedToken),
    timeouts.ackTimeoutMs,
  );
  if (outcome.ok) {
    return undefined;
  }
  if (outcome.timedOut) {
    return buildCliProbeResult(
      ctx,
      "timeout_ack",
      `CLI "${target.cli}" (${target.model}) timed out sending probe ping within ${timeouts.ackTimeoutMs}ms.`,
      timeouts.ackTimeoutMs,
    );
  }
  return buildCliProbeResult(
    ctx,
    "spawn_failed",
    `Failed to send probe ping to CLI "${target.cli}" (${target.model}): ${outcome.error}`,
    timeouts.ackTimeoutMs,
  );
}

async function awaitProbeWaitStep(
  op: () => Promise<CliProbeWaitResult> | CliProbeWaitResult,
  stepLabel: "ACK" | "reply",
  timeoutMs: number,
  ctx: ProbeTargetContext,
): Promise<
  | { readonly ok: true; readonly waitResult: CliProbeWaitResult }
  | { readonly ok: false; readonly failure: CliCapabilityProbeResult }
> {
  const outcome = await runBoundedTransportOp(op, timeoutMs);
  if (outcome.ok) {
    return { ok: true, waitResult: outcome.value };
  }
  if (outcome.timedOut) {
    return { ok: true, waitResult: { state: "unknown", timedOut: true } };
  }
  return {
    ok: false,
    failure: buildCliProbeResult(
      ctx,
      "spawn_failed",
      `Failed while waiting for ${stepLabel} from CLI "${ctx.target.cli}" (${ctx.target.model}): ${outcome.error}`,
      timeoutMs,
    ),
  };
}

async function executeSpawnedProbe(
  handle: CliProbeHandle,
  expectedToken: string,
  ctx: ProbeTargetContext,
): Promise<CliCapabilityProbeResult> {
  const { timeouts, transport } = ctx;
  const pingFailure = await sendProbePingBounded(handle, expectedToken, ctx);
  if (pingFailure !== undefined) {
    return pingFailure;
  }

  const ackStep = await awaitProbeWaitStep(
    () => transport.waitForAck(handle, timeouts.ackTimeoutMs),
    "ACK",
    timeouts.ackTimeoutMs,
    ctx,
  );
  if (!ackStep.ok) {
    return ackStep.failure;
  }
  const ackFailure = classifyAckWait(ackStep.waitResult, ctx);
  if (ackFailure !== undefined) {
    return ackFailure;
  }

  const replyStep = await awaitProbeWaitStep(
    () => transport.waitForReply(handle, timeouts.replyTimeoutMs),
    "reply",
    timeouts.replyTimeoutMs,
    ctx,
  );
  if (!replyStep.ok) {
    return replyStep.failure;
  }
  return classifyReplyWait(replyStep.waitResult, expectedToken, ctx);
}

function cleanupLateSpawnedHandle(
  spawned: CliProbeSpawnResult,
  ctx: ProbeTargetContext,
): Promise<void> | undefined {
  if (!spawned.ok) {
    return undefined;
  }
  // Spawn resolved after ackTimeoutMs expired; reclaim in background and discard outcome.
  return cleanupProbeBestEffort(
    spawned.handle,
    ctx.transport,
    ctx.timeouts.ackTimeoutMs,
  ).then(() => undefined);
}

async function spawnProbeSafely(
  request: CliProbeSpawnRequest,
  ctx: ProbeTargetContext,
): Promise<
  | { readonly ok: true; readonly handle: CliProbeHandle }
  | { readonly ok: false; readonly result: CliCapabilityProbeResult }
> {
  const { target, timeouts, transport } = ctx;
  const outcome = await runBoundedTransportOp(
    () => transport.spawnProbe(request),
    timeouts.ackTimeoutMs,
    (spawned) => cleanupLateSpawnedHandle(spawned, ctx),
  );
  if (!outcome.ok) {
    const reason = outcome.timedOut
      ? `CLI "${target.cli}" (${target.model}) did not complete spawn within ${timeouts.ackTimeoutMs}ms.`
      : `Failed to spawn CLI "${target.cli}" (${target.model}): ${outcome.error}`;
    return {
      ok: false,
      result: buildCliProbeResult(
        ctx,
        "spawn_failed",
        reason,
        timeouts.ackTimeoutMs,
      ),
    };
  }
  const spawned = outcome.value;
  if (!spawned.ok) {
    return {
      ok: false,
      result: buildCliProbeResult(
        ctx,
        "spawn_failed",
        `Failed to spawn CLI "${target.cli}" (${target.model}): ${spawned.error}`,
        timeouts.ackTimeoutMs,
      ),
    };
  }
  return { ok: true, handle: spawned.handle };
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

async function cleanupProbeBestEffort(
  handle: CliProbeHandle,
  transport: CliProbeTransport,
  timeoutMs: number,
): Promise<ProbeCleanupOutcome> {
  // Best-effort bounded cleanup must never throw or hang sibling probes.
  const outcome = await runBoundedTransportOp(
    () => transport.cleanupProbe(handle),
    timeoutMs,
  );
  if (outcome.ok) {
    return { status: "cleaned" };
  }
  if (outcome.timedOut) {
    return { status: "timed_out", timeoutMs };
  }
  return { status: "failed", error: outcome.error };
}

async function probeCapabilityTarget(
  ctx: ProbeTargetContext,
  probeIndex: number,
): Promise<TargetProbeExecution> {
  const { target, cwd, timeouts, transport } = ctx;
  const probeId = `preflight-${probeIndex}-${target.cli}`;
  const expectedToken = `PONG:${probeId}`;
  const spawned = await spawnProbeSafely(
    {
      probeId,
      cli: target.cli,
      model: target.model,
      afkArgs: target.afkArgs,
      cwd,
    },
    ctx,
  );
  if (!spawned.ok) {
    return { result: spawned.result };
  }

  let result: CliCapabilityProbeResult;
  let cleanup: ProbeCleanupOutcome;
  try {
    result = await executeSpawnedProbe(spawned.handle, expectedToken, ctx);
  } finally {
    cleanup = await cleanupProbeBestEffort(
      spawned.handle,
      transport,
      timeouts.ackTimeoutMs,
    );
  }
  return { result, cleanup };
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
  parent: ParentSessionContext | undefined,
  probesByKey: ReadonlyMap<string, CliCapabilityProbeResult>,
  findings: PreflightFinding[],
): readonly RoleAvailability[] {
  const results: RoleAvailability[] = [];
  for (const descriptor of pairs) {
    const primaryKey = resolveCapabilityFields(
      descriptor.pair.primary,
      parent,
    ).capabilityKey;
    const secondaryKey = resolveCapabilityFields(
      descriptor.pair.secondary,
      parent,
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

async function runCliConnectivityProbes(
  options: RunPreflightOptions,
  findings: PreflightFinding[],
): Promise<{
  readonly cliProbes: readonly CliCapabilityProbeResult[];
  readonly roleAvailability: readonly RoleAvailability[];
}> {
  const pairs = listRolePairs(options.config.roles);
  const targets = collectCapabilityTargets(pairs, options.parentSession);
  const cliProbes: CliCapabilityProbeResult[] = [];
  const probesByKey = new Map<string, CliCapabilityProbeResult>();

  for (const [i, target] of targets.entries()) {
    const ctx: ProbeTargetContext = {
      target,
      cwd: options.worktreeParentDir,
      timeouts: options.timeouts,
      transport: options.cliTransport,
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
        remediation: `Resolve CLI "${result.cli}" (${result.status}) or explicitly acknowledge degraded fallback at the Startup Gate.`,
      });
    }
    if (cleanup !== undefined && cleanup.status !== "cleaned") {
      findings.push(buildCleanupFailedFinding(target, cleanup));
    }
  }

  const roleAvailability = buildRoleAvailabilityReport(
    pairs,
    options.parentSession,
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

  const inspection = await options.repoProbe.inspectRemote(
    options.repoId,
    options.baseBranch,
  );
  const baseSha = evaluateRemoteInspection(
    inspection,
    options.baseBranch,
    findings,
  );

  const protection = await options.branchProtectionProbe.getBranchProtection(
    options.repoId,
    options.baseBranch,
  );
  evaluateBranchProtection(protection, options.baseBranch, findings);

  const requiredCredentials =
    options.requiredCredentials !== undefined
      ? options.requiredCredentials
      : DEFAULT_REQUIRED_CREDENTIALS;
  await checkCredentials(
    requiredCredentials,
    options.credentialProbe,
    findings,
  );

  const requiredSkills =
    options.requiredSkills !== undefined
      ? options.requiredSkills
      : DEFAULT_REQUIRED_SKILLS;
  const verifiedSkills = await checkSkills(
    requiredSkills,
    options.skillProbe,
    findings,
  );

  const worktreeParentValid = await checkWorktreeParent(
    options.worktreeParentDir,
    options.worktreeParentProbe,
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
