import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../src/cli.ts";
import { DEFAULT_RED_LINE_POLICY } from "../src/config/setup.ts";
import type { LinearModeConfig } from "../src/domain/types.ts";
import {
  type CliProbeHandle,
  type CliProbeSpawnResult,
  type CliProbeTransport,
  createEnvCredentialProbe,
  createFsSkillProbe,
  createFsWorktreeParentProbe,
  createGitPreflightRepoProbe,
  DEFAULT_REQUIRED_SKILLS,
  type PreflightBranchProtectionProbe,
  type PreflightSkillProbe,
  type PreflightWorktreeParentProbe,
  resolveProbeCliArgs,
  runPreflight,
} from "../src/preflight/probe.ts";
import {
  buildCapabilityMatrix,
  detectTransportMode,
  NativeFallbackValidationError,
} from "../src/dispatch/native-fallback.ts";
import {
  buildStartupGatePrompt,
  computeSpecSnapshotHash,
  freezeRunSnapshot,
  type RunBudgetCaps,
} from "../src/preflight/gate.ts";
import {
  createFakeGh,
  createFakeHerdr,
  createFakePatmat,
  createTempGitRepo,
} from "./helpers/fakes.ts";

function makeValidConfig(): LinearModeConfig {
  return {
    schemaVersion: 1,
    roles: {
      Coordinator: {
        primary: {
          cli: "claude",
          model: "claude-opus-4-6",
          reasoningBudget: "high",
          afkArgs: "auto",
          vendor: "anthropic",
        },
        secondary: {
          cli: "codex",
          model: "gpt-5.4",
          reasoningBudget: "high",
          afkArgs: "auto",
          vendor: "openai",
        },
      },
      Researcher: {
        primary: {
          cli: "codex",
          model: "gpt-5.4",
          reasoningBudget: "medium",
          afkArgs: "auto",
          vendor: "openai",
        },
        secondary: {
          cli: "grok",
          model: "grok-4",
          reasoningBudget: "medium",
          afkArgs: "auto",
          vendor: "xai",
        },
      },
      Implementer: {
        primary: {
          cli: "claude",
          model: "claude-opus-4-6",
          reasoningBudget: "high",
          afkArgs: "auto",
          vendor: "anthropic",
        },
        secondary: {
          cli: "codex",
          model: "gpt-5.4",
          reasoningBudget: "high",
          afkArgs: "auto",
          vendor: "openai",
        },
      },
      Reviewer: [
        {
          seatId: "reviewer-1",
          primary: {
            cli: "claude",
            model: "claude-opus-4-6",
            reasoningBudget: "high",
            afkArgs: "auto",
            vendor: "anthropic",
          },
          secondary: {
            cli: "grok",
            model: "grok-4",
            reasoningBudget: "high",
            afkArgs: "auto",
            vendor: "xai",
          },
        },
        {
          seatId: "reviewer-2",
          primary: {
            cli: "codex",
            model: "gpt-5.4",
            reasoningBudget: "high",
            afkArgs: "auto",
            vendor: "openai",
          },
          secondary: {
            cli: "grok",
            model: "grok-4",
            reasoningBudget: "high",
            afkArgs: "auto",
            vendor: "xai",
          },
        },
      ],
      Verifier: [
        {
          seatId: "verifier-1",
          primary: {
            cli: "codex",
            model: "gpt-5.4",
            reasoningBudget: "medium",
            afkArgs: "auto",
            vendor: "openai",
          },
          secondary: {
            cli: "grok",
            model: "grok-4",
            reasoningBudget: "medium",
            afkArgs: "auto",
            vendor: "xai",
          },
        },
      ],
    },
    redLine: DEFAULT_RED_LINE_POLICY,
    modelAliases: {},
    cliDefaultModels: {},
  };
}

function makeAllSkillsPresentProbe(): PreflightSkillProbe {
  return {
    check(skillName) {
      return {
        found: true,
        version: `1.0.0-${skillName}`,
        path: `/skills/${skillName}/SKILL.md`,
      };
    },
  };
}

function makeHealthyWorktreeParentProbe(): PreflightWorktreeParentProbe {
  return {
    inspect() {
      return { status: "trusted" };
    },
  };
}

function makeReadyCliTransport(): CliProbeTransport {
  const tokens = new Map<string, string>();
  let nextId = 1;
  return {
    spawnProbe(req) {
      const id = nextId++;
      return {
        ok: true,
        handle: {
          probeId: req.probeId,
          agentId: `agent-${id}`,
          paneId: `pane-${id}`,
          fullName: `probe-${req.cli}-${id}`,
        },
      };
    },
    sendProbePing(handle, expectedReplyToken) {
      tokens.set(handle.probeId, expectedReplyToken);
    },
    waitForAck() {
      return { state: "idle", timedOut: false, acked: true };
    },
    waitForReply(handle) {
      return {
        state: "done",
        timedOut: false,
        reply: tokens.get(handle.probeId) ?? "",
      };
    },
    cleanupProbe() {
      // no-op
    },
  };
}

function readGitRefsSnapshot(bareRepoDir: string): string {
  return execFileSync("git", ["show-ref"], {
    cwd: bareRepoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("Preflight probe — repository baseline, branch protection, and zero remote writes", () => {
  it("passes on a non-empty git repo with valid base SHA and compatible branch protection while executing zero remote writes", async () => {
    const repo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const expectedSha = repo.headSha();
      assert.ok(expectedSha !== null);
      const refsBefore = readGitRefsSnapshot(repo.originDir);

      const gh = createFakeGh();
      gh.setBranchProtection("main", {
        requiredApprovals: 0,
        allowSquashMerge: true,
        requireMergeQueue: false,
        requiredChecks: ["ci/test"],
      });

      const readOnlyBranchProbe: PreflightBranchProtectionProbe = {
        getBranchProtection(_repoId, branch) {
          return gh.getBranchProtection(branch);
        },
      };

      const report = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "/trusted/worktrees",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: createGitPreflightRepoProbe(repo.workDir),
        branchProtectionProbe: readOnlyBranchProbe,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_redacted_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        cliTransport: makeReadyCliTransport(),
      });

      assert.equal(report.status, "ready");
      assert.equal(report.baseSha, expectedSha);
      assert.equal(report.remoteWritesExecuted, 0);
      assert.equal(report.trustScopeExpanded, false);
      assert.equal(report.canRunFullAuto, true);
      assert.equal(report.canRunCandidatePrOnly, true);
      assert.equal(report.findings.length, 0);
      assert.equal(report.verifiedSkills.length, DEFAULT_REQUIRED_SKILLS.length);
      assert.equal(
        report.verifiedSkills[0]?.path,
        "/skills/grill-with-docs/SKILL.md",
      );
      assert.equal(readGitRefsSnapshot(repo.originDir), refsBefore);
      assert.equal(gh.listIssues({ state: "all" }).length, 0);
      assert.equal(gh.viewPr(1), undefined);
    } finally {
      repo.cleanup();
    }
  });

  it("blocks on an empty remote repository without creating commits or remote refs", async () => {
    const repo = createTempGitRepo({ defaultBranch: "main", empty: true });
    try {
      const report = await runPreflight({
        repoId: "x9ggg/empty-repo",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "/trusted/worktrees",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: createGitPreflightRepoProbe(repo.workDir),
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        cliTransport: makeReadyCliTransport(),
      });

      assert.equal(report.status, "blocked");
      assert.equal(report.baseSha, undefined);
      assert.equal(report.remoteWritesExecuted, 0);
      assert.equal(report.canRunFullAuto, false);
      assert.equal(report.canRunCandidatePrOnly, false);
      const finding = report.findings.find((f) => f.code === "empty_repository");
      assert.ok(finding !== undefined);
      assert.equal(finding.severity, "blocking");
      assert.equal(finding.degradableToCandidatePrOnly, false);
      assert.ok(finding.remediation.length > 0);
      assert.equal(repo.headSha(), null);
    } finally {
      repo.cleanup();
    }
  });

  it("blocks when target base branch is missing or remote is unreachable or SHA is invalid", async () => {
    const repo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const missingBranchReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "release",
        config: makeValidConfig(),
        worktreeParentDir: "/trusted/worktrees",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: createGitPreflightRepoProbe(repo.workDir),
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        cliTransport: makeReadyCliTransport(),
      });

      assert.equal(missingBranchReport.status, "blocked");
      assert.equal(missingBranchReport.canRunCandidatePrOnly, false);
      assert.ok(
        missingBranchReport.findings.some((f) => f.code === "missing_base_branch"),
      );

      const unreachableReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "/trusted/worktrees",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: {
          inspectRemote: () => ({ ok: false, error: "remote origin unreachable" }),
        },
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        cliTransport: makeReadyCliTransport(),
      });

      assert.equal(unreachableReport.status, "blocked");
      assert.ok(
        unreachableReport.findings.some((f) => f.code === "remote_unreachable"),
      );

      const badShaReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "/trusted/worktrees",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: {
          inspectRemote: () => ({
            ok: true,
            isEmpty: false,
            branches: ["main"],
            baseBranchSha: "not-a-valid-sha",
          }),
        },
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        cliTransport: makeReadyCliTransport(),
      });

      assert.equal(badShaReport.status, "blocked");
      assert.ok(badShaReport.findings.some((f) => f.code === "invalid_base_sha"));
    } finally {
      repo.cleanup();
    }
  });

  it("reports actionable blocking findings when branch protection requires external human approvals or disables squash merge", async () => {
    const repo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const gh = createFakeGh();
      gh.setBranchProtection("main", {
        requiredApprovals: 1,
        allowSquashMerge: false,
        requireMergeQueue: false,
        requiredChecks: ["ci/test"],
      });

      const report = await runPreflight({
        repoId: "x9ggg/protected-repo",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "/trusted/worktrees",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: createGitPreflightRepoProbe(repo.workDir),
        branchProtectionProbe: {
          getBranchProtection: (_id, branch) => gh.getBranchProtection(branch),
        },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        cliTransport: makeReadyCliTransport(),
      });

      assert.equal(report.status, "degraded");
      assert.equal(report.canRunFullAuto, false);
      assert.equal(report.canRunCandidatePrOnly, true);
      assert.equal(report.remoteWritesExecuted, 0);

      const approvalFinding = report.findings.find(
        (f) => f.code === "branch_protection_requires_external_approval",
      );
      const squashFinding = report.findings.find(
        (f) => f.code === "branch_protection_squash_disabled",
      );
      assert.ok(approvalFinding !== undefined);
      assert.equal(approvalFinding.severity, "blocking");
      assert.equal(approvalFinding.degradableToCandidatePrOnly, true);
      assert.ok(squashFinding !== undefined);
      assert.equal(squashFinding.severity, "blocking");
      assert.equal(squashFinding.degradableToCandidatePrOnly, true);

      // Single degradable finding (findings.length === 1) still transitions status to "degraded"
      const singleDegraded = await runPreflight({
        repoId: "x9ggg/protected-repo",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "/trusted/worktrees",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: createGitPreflightRepoProbe(repo.workDir),
        branchProtectionProbe: {
          getBranchProtection: () => ({
            requiredApprovals: 0,
            allowSquashMerge: false,
          }),
        },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        cliTransport: makeReadyCliTransport(),
      });
      assert.equal(singleDegraded.findings.length, 1);
      assert.equal(singleDegraded.status, "degraded");
      assert.equal(singleDegraded.canRunFullAuto, false);
      assert.equal(singleDegraded.canRunCandidatePrOnly, true);
    } finally {
      repo.cleanup();
    }
  });

  it("allows required approvals when a dedicated approval bot is configured", async () => {
    const repo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const report = await runPreflight({
        repoId: "x9ggg/bot-approved-repo",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "/trusted/worktrees",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: createGitPreflightRepoProbe(repo.workDir),
        branchProtectionProbe: {
          getBranchProtection: () => ({
            requiredApprovals: 1,
            allowSquashMerge: true,
            hasDedicatedApprovalBot: true,
          }),
        },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        cliTransport: makeReadyCliTransport(),
      });

      assert.equal(report.status, "ready");
      assert.equal(report.canRunFullAuto, true);
      assert.equal(report.findings.length, 0);
    } finally {
      repo.cleanup();
    }
  });
});

describe("Preflight probe — credentials, composed skills, and pre-trusted worktree parent", () => {
  it("blocks when required credentials are missing and never leaks present secret values", async () => {
    const secretValue = "ghp_super_secret_token_999";
    const report = await runPreflight({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      config: makeValidConfig(),
      worktreeParentDir: "/trusted/worktrees",
      timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
      requiredCredentials: ["GH_TOKEN", "OPENAI_API_KEY"],
      repoProbe: {
        inspectRemote: () => ({
          ok: true,
          isEmpty: false,
          branches: ["main"],
          baseBranchSha: "a".repeat(40),
        }),
      },
      branchProtectionProbe: { getBranchProtection: () => undefined },
      credentialProbe: createEnvCredentialProbe({
        GH_TOKEN: secretValue,
        OPENAI_API_KEY: "   ",
      }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      cliTransport: makeReadyCliTransport(),
    });

    assert.equal(report.status, "blocked");
    assert.equal(report.canRunCandidatePrOnly, false);
    const credFindings = report.findings.filter(
      (f) => f.code === "missing_credential",
    );
    assert.equal(credFindings.length, 1);
    assert.equal(credFindings[0]?.subject, "OPENAI_API_KEY");
    assert.equal(JSON.stringify(report).includes(secretValue), false);
  });

  it("blocks when any required composed skill is missing and discovers skills via filesystem probe", async () => {
    const tempSkillsDir = mkdtempSync(join(tmpdir(), "linear-mode-skills-"));
    try {
      for (const skill of ["grill-with-docs", "to-spec", "tdd", "ub-mode", "handoff"]) {
        const dir = join(tempSkillsDir, skill);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "SKILL.md"),
          `---\nname: ${skill}\nversion: 2.1.0\n---\n# ${skill}\n`,
          "utf8",
        );
      }

      const missingReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "/trusted/worktrees",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: {
          inspectRemote: () => ({
            ok: true,
            isEmpty: false,
            branches: ["main"],
            baseBranchSha: "b".repeat(40),
          }),
        },
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: createFsSkillProbe([tempSkillsDir]),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        cliTransport: makeReadyCliTransport(),
      });

      assert.equal(missingReport.status, "blocked");
      const missingSkillFinding = missingReport.findings.find(
        (f) => f.code === "missing_skill",
      );
      assert.ok(missingSkillFinding !== undefined);
      assert.equal(missingSkillFinding.subject, "pat-mat");
      assert.equal(missingReport.verifiedSkills.length, 5);
      assert.equal(missingReport.verifiedSkills[0]?.version, "2.1.0");

      const customSkillReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "/trusted/worktrees",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        requiredSkills: ["tdd", "ub-mode"],
        repoProbe: {
          inspectRemote: () => ({
            ok: true,
            isEmpty: false,
            branches: ["main"],
            baseBranchSha: "b".repeat(40),
          }),
        },
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: createFsSkillProbe([tempSkillsDir]),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        cliTransport: makeReadyCliTransport(),
      });

      assert.equal(customSkillReport.status, "ready");
      assert.deepEqual(
        customSkillReport.verifiedSkills.map((s) => s.name),
        ["tdd", "ub-mode"],
      );
    } finally {
      rmSync(tempSkillsDir, { recursive: true, force: true });
    }
  });

  it("blocks on invalid, missing, file, root, or untrusted worktree parent directories without expanding trust", async () => {
    const tempBase = mkdtempSync(join(tmpdir(), "linear-mode-wt-"));
    const trustedDir = join(tempBase, "trusted");
    const untrustedDir = join(tempBase, "untrusted");
    const filePath = join(tempBase, "not-a-dir");
    mkdirSync(trustedDir, { recursive: true });
    mkdirSync(untrustedDir, { recursive: true });
    writeFileSync(filePath, "hello", "utf8");

    try {
      const fsProbe = createFsWorktreeParentProbe([trustedDir]);
      let badDirSpawnCount = 0;
      const countingTransport: CliProbeTransport = {
        ...makeReadyCliTransport(),
        spawnProbe(req) {
          badDirSpawnCount++;
          return makeReadyCliTransport().spawnProbe(req);
        },
      };

      const relativeReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "relative/worktrees",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: {
          inspectRemote: () => ({
            ok: true,
            isEmpty: false,
            branches: ["main"],
            baseBranchSha: "c".repeat(40),
          }),
        },
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: fsProbe,
        cliTransport: countingTransport,
      });
      assert.equal(relativeReport.status, "blocked");
      assert.ok(
        relativeReport.findings.some((f) => f.code === "worktree_parent_invalid"),
      );

      const rootReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "/",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: {
          inspectRemote: () => ({
            ok: true,
            isEmpty: false,
            branches: ["main"],
            baseBranchSha: "c".repeat(40),
          }),
        },
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: fsProbe,
        cliTransport: countingTransport,
      });
      assert.equal(rootReport.status, "blocked");
      assert.ok(
        rootReport.findings.some((f) => f.code === "worktree_parent_invalid"),
      );

      const fileReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: filePath,
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: {
          inspectRemote: () => ({
            ok: true,
            isEmpty: false,
            branches: ["main"],
            baseBranchSha: "c".repeat(40),
          }),
        },
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: fsProbe,
        cliTransport: countingTransport,
      });
      assert.equal(fileReport.status, "blocked");
      assert.ok(
        fileReport.findings.some((f) => f.code === "worktree_parent_invalid"),
      );

      const untrustedReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: untrustedDir,
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: {
          inspectRemote: () => ({
            ok: true,
            isEmpty: false,
            branches: ["main"],
            baseBranchSha: "c".repeat(40),
          }),
        },
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: fsProbe,
        cliTransport: countingTransport,
      });
      assert.equal(untrustedReport.status, "blocked");
      assert.equal(untrustedReport.trustScopeExpanded, false);
      assert.ok(
        untrustedReport.findings.some(
          (f) => f.code === "worktree_parent_untrusted",
        ),
      );
      assert.equal(badDirSpawnCount, 0);

      const trustedReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: trustedDir,
        timeouts: { ackTimeoutMs: 1, replyTimeoutMs: 1 },
        repoProbe: {
          inspectRemote: () => ({
            ok: true,
            isEmpty: false,
            branches: ["main"],
            baseBranchSha: "c".repeat(40),
          }),
        },
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: fsProbe,
        cliTransport: makeReadyCliTransport(),
      });
      assert.equal(trustedReport.status, "ready");
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
    }
  });
});

describe("Preflight probe — bounded spawn->ACK->reply, trust popup blocks, and timeouts", () => {
  it("rejects zero, negative, or non-finite wait timeout bounds without spawning any probes", async () => {
    let spawnCount = 0;
    const transport: CliProbeTransport = {
      spawnProbe() {
        spawnCount++;
        return { ok: false, error: "should never spawn" };
      },
      sendProbePing() {},
      waitForAck: () => ({ state: "idle", timedOut: false, acked: true }),
      waitForReply: () => ({ state: "done", timedOut: false, reply: "" }),
      cleanupProbe() {},
    };

    for (const badTimeouts of [
      { ackTimeoutMs: 0, replyTimeoutMs: 1000 },
      { ackTimeoutMs: -50, replyTimeoutMs: 1000 },
      { ackTimeoutMs: Number.NaN, replyTimeoutMs: 1000 },
      { ackTimeoutMs: 500, replyTimeoutMs: Number.POSITIVE_INFINITY },
      { ackTimeoutMs: 500, replyTimeoutMs: 0 },
    ]) {
      const report = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "/trusted/worktrees",
        timeouts: badTimeouts,
        repoProbe: {
          inspectRemote: () => ({
            ok: true,
            isEmpty: false,
            branches: ["main"],
            baseBranchSha: "d".repeat(40),
          }),
        },
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        cliTransport: transport,
      });

      assert.equal(report.status, "blocked");
      assert.equal(report.canRunFullAuto, false);
      assert.equal(report.canRunCandidatePrOnly, false);
      assert.ok(report.findings.some((f) => f.code === "invalid_timeout"));
    }

    assert.equal(spawnCount, 0);
  });

  it("executes bounded spawn->ACK->reply per enabled CLI/tier via FakeHerdr + FakePatmat and cleans up probe agents", async () => {
    const herdr = createFakeHerdr();
    const patmat = createFakePatmat();
    const creatorPaneId = "w1:p1";
    const observedTimeouts: number[] = [];
    const spawnedCwds: string[] = [];

    const transport: CliProbeTransport = {
      spawnProbe(req) {
        spawnedCwds.push(req.cwd);
        const agent = patmat.spawn({
          kind: req.cli,
          name: `p-${req.cli}`,
          fullName: `probe-${req.probeId}`,
          cwd: req.cwd,
          role: "PreflightProbe",
          creatorPaneId,
          args: req.afkArgs,
        });
        herdr.agents.register({
          id: agent.fullName,
          kind: req.cli,
          paneId: agent.paneId,
          state: "idle",
        });
        return {
          ok: true,
          handle: {
            probeId: req.probeId,
            agentId: agent.fullName,
            paneId: agent.paneId,
            fullName: agent.fullName,
          },
        };
      },
      sendProbePing(handle, expectedReplyToken) {
        const askId = patmat.ask({
          from: "Coordinator",
          target: handle.fullName,
          subject: "preflight-ping",
          body: `Reply with ${expectedReplyToken}`,
        });
        patmat.card({
          agent: handle.fullName,
          doing: `ACK ${handle.probeId}`,
        });
        patmat.reply({
          from: handle.fullName,
          target: "Coordinator",
          re: askId,
          body: expectedReplyToken,
        });
        herdr.agents.setState(handle.agentId, "done");
      },
      waitForAck(handle, timeoutMs) {
        observedTimeouts.push(timeoutMs);
        const waited = herdr.agents.wait(handle.agentId, { timeoutMs });
        const agent = patmat.who().find((a) => a.fullName === handle.fullName);
        return {
          state: waited.state,
          timedOut: waited.timedOut,
          acked: agent?.doing.includes("ACK") === true,
          paneOutput: herdr.agents.read(handle.agentId),
        };
      },
      waitForReply(handle, timeoutMs) {
        observedTimeouts.push(timeoutMs);
        const waited = herdr.agents.wait(handle.agentId, { timeoutMs });
        const replyMsg = patmat.messages.find(
          (m) => m.kind === "reply" && m.from === handle.fullName,
        );
        return {
          state: waited.state,
          timedOut: waited.timedOut,
          ...(replyMsg !== undefined ? { reply: replyMsg.body } : {}),
          paneOutput: herdr.agents.read(handle.agentId),
        };
      },
      cleanupProbe(handle) {
        patmat.dismiss({ callerPaneId: creatorPaneId, fullName: handle.fullName });
        herdr.panes.close(handle.paneId);
      },
    };

    const report = await runPreflight({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      config: makeValidConfig(),
      worktreeParentDir: "/trusted/worktrees",
      timeouts: { ackTimeoutMs: 400, replyTimeoutMs: 800 },
      repoProbe: {
        inspectRemote: () => ({
          ok: true,
          isEmpty: false,
          branches: ["main"],
          baseBranchSha: "e".repeat(40),
        }),
      },
      branchProtectionProbe: { getBranchProtection: () => undefined },
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      cliTransport: transport,
    });

    assert.equal(report.status, "ready");
    assert.equal(report.cliProbes.length, 5);
    assert.ok(report.cliProbes.every((p) => p.status === "ready"));
    assert.ok(report.cliProbes.every((p) => p.trustScopeExpanded === false));
    const claudeProbe = report.cliProbes.find((p) => p.cli === "claude");
    assert.ok(
      claudeProbe?.usedBy.some(
        (b) => b.role === "Coordinator" && b.seatId === undefined,
      ),
    );
    assert.ok(
      claudeProbe?.usedBy.some(
        (b) => b.role === "Reviewer" && b.seatId === "reviewer-1",
      ),
    );
    assert.ok(spawnedCwds.every((cwd) => cwd === "/trusted/worktrees"));
    assert.ok(observedTimeouts.every((ms) => ms > 0));
    assert.equal(report.unaffectedRoles.length, 6);
    assert.equal(report.degradedRoles.length, 0);
    assert.equal(report.blockedRoles.length, 0);
    assert.equal(patmat.who().length, 0);
    assert.equal(herdr.agents.list().length, 0);
  });

  it("detects trust confirmation popup blocks on a single CLI without expanding trust or falsely reporting ready, and cleanly separates unaffected and degraded paths", async () => {
    const herdr = createFakeHerdr();
    const patmat = createFakePatmat();
    const creatorPaneId = "w1:p1";
    const tokens = new Map<string, string>();

    const transport: CliProbeTransport = {
      spawnProbe(req) {
        const agent = patmat.spawn({
          kind: req.cli,
          name: `p-${req.cli}`,
          fullName: `probe-${req.probeId}`,
          cwd: req.cwd,
          role: "PreflightProbe",
          creatorPaneId,
          args: req.afkArgs,
        });
        const blocked = req.cli === "codex";
        herdr.agents.register({
          id: agent.fullName,
          kind: req.cli,
          paneId: agent.paneId,
          state: blocked ? "blocked" : "idle",
        });
        if (blocked) {
          herdr.panes.appendOutput(
            agent.paneId,
            "Do you trust the authors of the files in this folder? [y/N]",
          );
        }
        return {
          ok: true,
          handle: {
            probeId: req.probeId,
            agentId: agent.fullName,
            paneId: agent.paneId,
            fullName: agent.fullName,
          },
        };
      },
      sendProbePing(handle, expectedReplyToken) {
        tokens.set(handle.probeId, expectedReplyToken);
      },
      waitForAck(handle, timeoutMs) {
        const waited = herdr.agents.wait(handle.agentId, { timeoutMs });
        return {
          state: waited.state,
          timedOut: waited.timedOut,
          acked: waited.state !== "blocked",
          paneOutput: herdr.agents.read(handle.agentId),
        };
      },
      waitForReply(handle, timeoutMs) {
        const waited = herdr.agents.wait(handle.agentId, { timeoutMs });
        return {
          state: waited.state,
          timedOut: waited.timedOut,
          reply: tokens.get(handle.probeId) ?? "",
          paneOutput: herdr.agents.read(handle.agentId),
        };
      },
      cleanupProbe(handle) {
        patmat.dismiss({ callerPaneId: creatorPaneId, fullName: handle.fullName });
        herdr.panes.close(handle.paneId);
      },
    };

    const report = await runPreflight({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      config: makeValidConfig(),
      worktreeParentDir: "/trusted/worktrees",
      timeouts: { ackTimeoutMs: 250, replyTimeoutMs: 500 },
      repoProbe: {
        inspectRemote: () => ({
          ok: true,
          isEmpty: false,
          branches: ["main"],
          baseBranchSha: "f".repeat(40),
        }),
      },
      branchProtectionProbe: { getBranchProtection: () => undefined },
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      cliTransport: transport,
    });

    assert.equal(report.status, "degraded");
    assert.notEqual(report.status, "ready");
    assert.equal(report.canRunFullAuto, false);
    assert.equal(report.canRunCandidatePrOnly, true);
    assert.equal(report.trustScopeExpanded, false);
    assert.equal(report.remoteWritesExecuted, 0);

    assert.equal(report.blockedCapabilities.length, 2);
    assert.ok(report.blockedCapabilities.every((p) => p.cli === "codex"));
    assert.equal(report.blockedCapabilities[0]?.status, "blocked_trust_prompt");
    assert.equal(report.blockedCapabilities[0]?.trustScopeExpanded, false);
    const cliBlockedFinding = report.findings.find(
      (f) => f.code === "cli_capability_blocked",
    );
    assert.equal(cliBlockedFinding?.degradableToCandidatePrOnly, true);

    const cliDegradedPrompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: makeValidConfig(),
      preflight: report,
      budgets: makeDefaultBudgets(),
    });
    assert.equal(cliDegradedPrompt.blockingReasons.length, 0);
    assert.equal(cliDegradedPrompt.degradedReasons.length, 2);

    // Reviewer[reviewer-1] uses claude + grok, so it is completely unaffected!
    assert.equal(report.unaffectedRoles.length, 1);
    assert.equal(report.unaffectedRoles[0]?.role, "Reviewer");
    assert.equal(report.unaffectedRoles[0]?.seatId, "reviewer-1");

    // Coordinator & Implementer keep Primary (claude); Researcher, Reviewer[reviewer-2], Verifier[verifier-1] degrade to Secondary (grok)
    assert.equal(report.degradedRoles.length, 5);
    const researcher = report.degradedRoles.find((r) => r.role === "Researcher");
    assert.equal(researcher?.activeTier, "secondary");
    const coordinator = report.degradedRoles.find(
      (r) => r.role === "Coordinator",
    );
    assert.equal(coordinator?.activeTier, "primary");
    assert.equal(report.blockedRoles.length, 0);
    assert.equal(patmat.who().length, 0);
  });

  it("detects ACK and reply wait timeouts within bounded deadlines (including hanging async promises) and blocks when a Role loses both tiers", async () => {
    const cleanedUp: string[] = [];
    const startedAt = Date.now();

    const transport: CliProbeTransport = {
      spawnProbe(req) {
        return {
          ok: true,
          handle: {
            probeId: req.probeId,
            agentId: `a-${req.cli}`,
            paneId: `p-${req.cli}`,
            fullName: `f-${req.cli}`,
          },
        };
      },
      sendProbePing() {},
      waitForAck(handle) {
        if (handle.agentId === "a-claude") {
          // Simulate an async wait that hangs forever unless bounded by timeout
          return new Promise(() => {});
        }
        return { state: "idle", timedOut: false, acked: true };
      },
      waitForReply(handle) {
        if (handle.agentId === "a-codex") {
          return { state: "working", timedOut: true };
        }
        return { state: "done", timedOut: false, reply: "wrong-token" };
      },
      cleanupProbe(handle) {
        cleanedUp.push(handle.fullName);
      },
    };

    const report = await runPreflight({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      config: makeValidConfig(),
      worktreeParentDir: "/trusted/worktrees",
      timeouts: { ackTimeoutMs: 30, replyTimeoutMs: 40 },
      repoProbe: {
        inspectRemote: () => ({
          ok: true,
          isEmpty: false,
          branches: ["main"],
          baseBranchSha: "1".repeat(40),
        }),
      },
      branchProtectionProbe: { getBranchProtection: () => undefined },
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      cliTransport: transport,
    });

    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 2000, `Expected bounded completion, took ${elapsedMs}ms`);
    assert.equal(report.status, "blocked");
    assert.equal(report.canRunFullAuto, false);
    assert.equal(report.canRunCandidatePrOnly, false);

    const claudeProbe = report.cliProbes.find((p) => p.cli === "claude");
    const codexProbe = report.cliProbes.find((p) => p.cli === "codex");
    const grokProbe = report.cliProbes.find((p) => p.cli === "grok");
    assert.equal(claudeProbe?.status, "timeout_ack");
    assert.equal(codexProbe?.status, "timeout_reply");
    assert.equal(grokProbe?.status, "invalid_reply");

    assert.equal(report.blockedRoles.length, 6);
    const roleBlockedFindings = report.findings.filter(
      (f) => f.code === "role_has_no_healthy_tier",
    );
    assert.equal(roleBlockedFindings.length, 6);
    assert.ok(roleBlockedFindings.some((f) => f.subject === "Coordinator"));
    assert.ok(
      roleBlockedFindings.some((f) => f.subject === "Reviewer[reviewer-1]"),
    );
    assert.ok(
      roleBlockedFindings.every((f) => f.degradableToCandidatePrOnly === false),
    );
    assert.equal(cleanedUp.length, 5);
  });

  it("propagates resolved 'auto', 'inherit-parent', explicit afkArgs, and reasoningBudget flags into Preflight CLI probes", async () => {
    const config = makeValidConfig();
    const customConfig: LinearModeConfig = {
      ...config,
      roles: {
        ...config.roles,
        Coordinator: {
          primary: {
            cli: "inherit-parent",
            model: "inherit-parent",
            reasoningBudget: "inherit-parent",
            afkArgs: "inherit-parent",
          },
          secondary: {
            cli: "gemini",
            model: "gemini-2.5-pro",
            reasoningBudget: "medium",
            afkArgs: "auto",
          },
        },
        Researcher: {
          primary: {
            cli: "codex",
            model: "gpt-5.4",
            reasoningBudget: "auto",
            afkArgs: ["--custom-afk"],
          },
          secondary: {
            cli: "claude",
            model: "claude-opus-4-6",
            reasoningBudget: "high",
            afkArgs: "auto",
          },
        },
      },
    };

    const probeRequests: { readonly cli: string; readonly afkArgs: readonly string[] }[] = [];
    const baseTransport = makeReadyCliTransport();
    const recordingTransport: CliProbeTransport = {
      ...baseTransport,
      spawnProbe(req) {
        probeRequests.push({ cli: req.cli, afkArgs: req.afkArgs });
        return baseTransport.spawnProbe(req);
      },
    };

    const report = await runPreflight({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      config: customConfig,
      parentSession: {
        cli: "codex",
        model: "gpt-5.4",
        afkArgs: ["--parent-auto"],
        reasoningBudget: "xhigh",
      },
      worktreeParentDir: "/trusted/worktrees",
      timeouts: { ackTimeoutMs: 250, replyTimeoutMs: 500 },
      repoProbe: {
        inspectRemote: () => ({
          ok: true,
          isEmpty: false,
          branches: ["main"],
          baseBranchSha: "a".repeat(40),
        }),
      },
      branchProtectionProbe: { getBranchProtection: () => undefined },
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      cliTransport: recordingTransport,
    });

    assert.equal(report.status, "ready");
    assert.ok(
      probeRequests.some(
        (req) =>
          req.cli === "codex" &&
          JSON.stringify(req.afkArgs) ===
            JSON.stringify(["--parent-auto", "--reasoning-effort", "xhigh"]),
      ),
    );
    assert.ok(
      probeRequests.some(
        (req) =>
          req.cli === "gemini" &&
          JSON.stringify(req.afkArgs) ===
            JSON.stringify(["--yolo", "--thinking-budget", "medium"]),
      ),
    );
    assert.ok(
      probeRequests.some(
        (req) =>
          req.cli === "codex" &&
          JSON.stringify(req.afkArgs) === JSON.stringify(["--custom-afk"]),
      ),
    );
    assert.ok(
      probeRequests.some(
        (req) =>
          req.cli === "claude" &&
          JSON.stringify(req.afkArgs) ===
            JSON.stringify(["--dangerously-skip-permissions", "--effort", "high"]),
      ),
    );
    assert.deepEqual(
      resolveProbeCliArgs(
        customConfig.roles.Coordinator.secondary,
        "gemini",
        undefined,
      ),
      ["--yolo", "--thinking-budget", "medium"],
    );
  });

  it("isolates single-CLI throws, rejections, and hangs across spawnProbe, sendProbePing, waitForAck, waitForReply, and cleanupProbe so sibling CLIs still complete", async () => {
    const basePreflightInputs = {
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      config: makeValidConfig(),
      worktreeParentDir: "/trusted/worktrees",
      timeouts: { ackTimeoutMs: 30, replyTimeoutMs: 60 },
      repoProbe: {
        inspectRemote: () => ({
          ok: true as const,
          isEmpty: false as const,
          branches: ["main"],
          baseBranchSha: "a".repeat(40),
        }),
      },
      branchProtectionProbe: { getBranchProtection: () => undefined },
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
    };

    type ProbeFault =
      | "spawn_throw"
      | "spawn_reject"
      | "spawn_hang"
      | "ping_hang"
      | "ping_reject_non_error"
      | "ack_reject"
      | "reply_reject"
      | "cleanup_throw"
      | "cleanup_reject"
      | "cleanup_hang";

    function makeFaultyClaudeTransport(
      fault: ProbeFault,
      cleanedUpClis: string[],
    ): CliProbeTransport {
      const base = makeReadyCliTransport();
      return {
        spawnProbe(req) {
          if (req.cli === "claude" && fault === "spawn_throw") {
            throw new Error("claude binary crashed during spawn");
          }
          if (req.cli === "claude" && fault === "spawn_reject") {
            return Promise.reject(new Error("claude async spawn failure"));
          }
          if (req.cli === "claude" && fault === "spawn_hang") {
            return new Promise(() => {});
          }
          return base.spawnProbe(req);
        },
        sendProbePing(handle, expectedReplyToken) {
          if (handle.fullName.includes("-claude-") && fault === "ping_hang") {
            return new Promise<void>(() => {});
          }
          if (
            handle.fullName.includes("-claude-") &&
            fault === "ping_reject_non_error"
          ) {
            return Promise.reject("raw string ping rejection");
          }
          return base.sendProbePing(handle, expectedReplyToken);
        },
        waitForAck(handle, timeoutMs) {
          if (handle.fullName.includes("-claude-") && fault === "ack_reject") {
            return Promise.reject(new Error("herdr socket closed during ACK"));
          }
          return base.waitForAck(handle, timeoutMs);
        },
        waitForReply(handle, timeoutMs) {
          if (handle.fullName.includes("-claude-") && fault === "reply_reject") {
            return Promise.reject(new Error("herdr socket closed during reply"));
          }
          return base.waitForReply(handle, timeoutMs);
        },
        cleanupProbe(handle) {
          cleanedUpClis.push(handle.fullName);
          if (handle.fullName.includes("-claude-") && fault === "cleanup_throw") {
            throw new Error(
              "cleanup pane already gone at /Users/alice/private-repo with GH_TOKEN=ghp_cleanupsecret1234",
            );
          }
          if (
            handle.fullName.includes("-claude-") &&
            fault === "cleanup_reject"
          ) {
            return Promise.reject(new Error("async cleanup failure"));
          }
          if (handle.fullName.includes("-claude-") && fault === "cleanup_hang") {
            return new Promise<void>(() => {});
          }
          return base.cleanupProbe(handle);
        },
      };
    }

    const faultCases: readonly {
      readonly fault: ProbeFault;
      readonly expectedClaudeStatus: "spawn_failed" | "timeout_ack" | "ready";
      readonly expectedReportStatus: "degraded" | "ready";
      readonly expectClaudeCleanup: boolean;
      readonly expectedReasonPattern: RegExp;
      readonly expectedCleanupFindingPattern?: RegExp;
    }[] = [
      {
        fault: "spawn_throw",
        expectedClaudeStatus: "spawn_failed",
        expectedReportStatus: "degraded",
        expectClaudeCleanup: false,
        expectedReasonPattern: /claude binary crashed during spawn/,
      },
      {
        fault: "spawn_reject",
        expectedClaudeStatus: "spawn_failed",
        expectedReportStatus: "degraded",
        expectClaudeCleanup: false,
        expectedReasonPattern: /claude async spawn failure/,
      },
      {
        fault: "spawn_hang",
        expectedClaudeStatus: "spawn_failed",
        expectedReportStatus: "degraded",
        expectClaudeCleanup: false,
        expectedReasonPattern: /did not complete spawn within 30ms/,
      },
      {
        fault: "ping_hang",
        expectedClaudeStatus: "timeout_ack",
        expectedReportStatus: "degraded",
        expectClaudeCleanup: true,
        expectedReasonPattern: /timed out|30ms/i,
      },
      {
        fault: "ping_reject_non_error",
        expectedClaudeStatus: "spawn_failed",
        expectedReportStatus: "degraded",
        expectClaudeCleanup: true,
        expectedReasonPattern: /raw string ping rejection/,
      },
      {
        fault: "ack_reject",
        expectedClaudeStatus: "spawn_failed",
        expectedReportStatus: "degraded",
        expectClaudeCleanup: true,
        expectedReasonPattern: /ACK.*herdr socket closed during ACK/,
      },
      {
        fault: "reply_reject",
        expectedClaudeStatus: "spawn_failed",
        expectedReportStatus: "degraded",
        expectClaudeCleanup: true,
        expectedReasonPattern: /reply.*herdr socket closed during reply/,
      },
      {
        fault: "cleanup_throw",
        expectedClaudeStatus: "ready",
        expectedReportStatus: "degraded",
        expectClaudeCleanup: true,
        expectedReasonPattern: /completed spawn -> ACK -> reply/,
        expectedCleanupFindingPattern:
          /cleanup pane already gone at \[REDACTED:PATH\] with GH_TOKEN=\[REDACTED:ENV\]/,
      },
      {
        fault: "cleanup_reject",
        expectedClaudeStatus: "ready",
        expectedReportStatus: "degraded",
        expectClaudeCleanup: true,
        expectedReasonPattern: /completed spawn -> ACK -> reply/,
        expectedCleanupFindingPattern: /async cleanup failure/,
      },
      {
        fault: "cleanup_hang",
        expectedClaudeStatus: "ready",
        expectedReportStatus: "degraded",
        expectClaudeCleanup: true,
        expectedReasonPattern: /completed spawn -> ACK -> reply/,
        expectedCleanupFindingPattern: /timed out.*30ms/i,
      },
    ];

    for (const testCase of faultCases) {
      const cleanedUp: string[] = [];
      const startedAt = Date.now();
      const report = await runPreflight({
        ...basePreflightInputs,
        cliTransport: makeFaultyClaudeTransport(testCase.fault, cleanedUp),
      });
      const elapsedMs = Date.now() - startedAt;

      assert.ok(
        elapsedMs < 1500,
        `Expected bounded completion for ${testCase.fault}, took ${elapsedMs}ms`,
      );
      assert.equal(
        report.status,
        testCase.expectedReportStatus,
        `Unexpected report status for ${testCase.fault}`,
      );
      assert.equal(
        report.cliProbes.length,
        5,
        `All 5 capability targets must be probed despite ${testCase.fault}`,
      );

      const claudeProbe = report.cliProbes.find((p) => p.cli === "claude");
      assert.ok(claudeProbe !== undefined);
      assert.equal(
        claudeProbe.status,
        testCase.expectedClaudeStatus,
        `Unexpected claude probe status for ${testCase.fault}`,
      );
      assert.match(claudeProbe.reason, testCase.expectedReasonPattern);

      const cleanupFindings = report.findings.filter(
        (f) => f.code === "cli_probe_cleanup_failed",
      );
      if (testCase.expectedCleanupFindingPattern !== undefined) {
        assert.equal(
          cleanupFindings.length,
          1,
          `Expected one cli_probe_cleanup_failed finding for ${testCase.fault}`,
        );
        const cleanupFinding = cleanupFindings[0];
        assert.ok(cleanupFinding !== undefined);
        assert.equal(cleanupFinding.severity, "degraded");
        assert.equal(cleanupFinding.degradableToCandidatePrOnly, true);
        assert.equal(cleanupFinding.subject, "claude:claude-opus-4-6");
        assert.match(
          cleanupFinding.summary,
          testCase.expectedCleanupFindingPattern,
        );
        assert.equal(
          cleanupFinding.summary.includes("ghp_cleanupsecret1234"),
          false,
        );
        assert.equal(cleanupFinding.summary.includes("/Users/alice"), false);
        assert.match(cleanupFinding.remediation, /pane/i);
        assert.equal(report.canRunFullAuto, false);
        assert.equal(report.canRunCandidatePrOnly, true);
      } else {
        assert.equal(
          cleanupFindings.length,
          0,
          `Expected no cli_probe_cleanup_failed finding for ${testCase.fault}`,
        );
      }

      const siblingProbes = report.cliProbes.filter((p) => p.cli !== "claude");
      assert.equal(siblingProbes.length, 4);
      assert.ok(
        siblingProbes.every((p) => p.status === "ready"),
        `All sibling codex/grok probes must finish ready despite ${testCase.fault}`,
      );
      assert.equal(
        cleanedUp.length,
        testCase.expectClaudeCleanup ? 5 : 4,
        `Unexpected cleanup call count for ${testCase.fault}`,
      );
    }
  });

  it("cleans up a late-resolved spawnProbe handle in the background after ackTimeoutMs expires without unhandled rejections", async () => {
    const basePreflightInputs = {
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      config: makeValidConfig(),
      worktreeParentDir: "/trusted/worktrees",
      timeouts: { ackTimeoutMs: 30, replyTimeoutMs: 60 },
      repoProbe: {
        inspectRemote: () => ({
          ok: true as const,
          isEmpty: false as const,
          branches: ["main"],
          baseBranchSha: "a".repeat(40),
        }),
      },
      branchProtectionProbe: { getBranchProtection: () => undefined },
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
    };

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      // 1. Late { ok: true, handle } resolution triggers bounded cleanupProbe(handle)
      let resolveLateSpawn: ((res: CliProbeSpawnResult) => void) | undefined;
      let lateProbeId = "";
      let resolveLateCleanup: ((handle: CliProbeHandle) => void) | undefined;
      const lateCleanupPromise = new Promise<CliProbeHandle>((resolve) => {
        resolveLateCleanup = resolve;
      });
      const cleanedUpHandles: CliProbeHandle[] = [];
      const baseReady = makeReadyCliTransport();

      const lateSuccessReport = await runPreflight({
        ...basePreflightInputs,
        cliTransport: {
          ...baseReady,
          spawnProbe(req) {
            if (req.cli === "claude") {
              lateProbeId = req.probeId;
              return new Promise<CliProbeSpawnResult>((resolve) => {
                resolveLateSpawn = resolve;
              });
            }
            return baseReady.spawnProbe(req);
          },
          cleanupProbe(handle) {
            cleanedUpHandles.push(handle);
            if (handle.probeId === lateProbeId) {
              resolveLateCleanup?.(handle);
            }
            return baseReady.cleanupProbe(handle);
          },
        },
      });

      assert.equal(lateSuccessReport.status, "degraded");
      const claudeProbe = lateSuccessReport.cliProbes.find(
        (p) => p.cli === "claude",
      );
      assert.equal(claudeProbe?.status, "spawn_failed");
      assert.match(claudeProbe?.reason ?? "", /did not complete spawn within 30ms/);
      assert.equal(cleanedUpHandles.length, 4);
      assert.ok(resolveLateSpawn !== undefined);

      const lateHandle: CliProbeHandle = {
        probeId: lateProbeId,
        agentId: "late-agent-claude",
        paneId: "w8:pLate",
        fullName: "probe-claude-late",
      };
      resolveLateSpawn({ ok: true, handle: lateHandle });

      const cleanedLateHandle = await Promise.race([
        lateCleanupPromise,
        new Promise<undefined>((resolve) => {
          setTimeout(() => resolve(undefined), 500);
        }),
      ]);
      assert.deepEqual(cleanedLateHandle, lateHandle);

      // 2. Late cleanup rejection is absorbed without crashing or emitting unhandledRejection
      let resolveFailingLateSpawn: ((res: CliProbeSpawnResult) => void) | undefined;
      let failingLateCleanupInvoked: (() => void) | undefined;
      const failingLateCleanupPromise = new Promise<boolean>((resolve) => {
        failingLateCleanupInvoked = () => resolve(true);
      });
      const baseFailing = makeReadyCliTransport();
      const lateRejectHandle: CliProbeHandle = {
        probeId: "preflight-0-claude",
        agentId: "late-agent-reject",
        paneId: "w8:pReject",
        fullName: "probe-claude-late-reject",
      };

      await runPreflight({
        ...basePreflightInputs,
        cliTransport: {
          ...baseFailing,
          spawnProbe(req) {
            if (req.cli === "claude") {
              return new Promise<CliProbeSpawnResult>((resolve) => {
                resolveFailingLateSpawn = resolve;
              });
            }
            return baseFailing.spawnProbe(req);
          },
          cleanupProbe(handle) {
            if (handle.agentId === lateRejectHandle.agentId) {
              failingLateCleanupInvoked?.();
              return Promise.reject(new Error("late cleanup socket closed"));
            }
            return baseFailing.cleanupProbe(handle);
          },
        },
      });

      assert.ok(resolveFailingLateSpawn !== undefined);
      resolveFailingLateSpawn({ ok: true, handle: lateRejectHandle });
      const invoked = await Promise.race([
        failingLateCleanupPromise,
        new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(false), 500);
        }),
      ]);
      assert.equal(invoked, true);

      // 3. Late { ok: false, error } resolution does not call cleanupProbe
      let resolveErrLateSpawn: ((res: CliProbeSpawnResult) => void) | undefined;
      const errCaseCleanups: string[] = [];
      const baseErr = makeReadyCliTransport();

      await runPreflight({
        ...basePreflightInputs,
        cliTransport: {
          ...baseErr,
          spawnProbe(req) {
            if (req.cli === "claude") {
              return new Promise<CliProbeSpawnResult>((resolve) => {
                resolveErrLateSpawn = resolve;
              });
            }
            return baseErr.spawnProbe(req);
          },
          cleanupProbe(handle) {
            errCaseCleanups.push(handle.fullName);
            return baseErr.cleanupProbe(handle);
          },
        },
      });

      assert.ok(resolveErrLateSpawn !== undefined);
      resolveErrLateSpawn({ ok: false, error: "spawn eventually failed" });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 30);
      });
      assert.equal(errCaseCleanups.length, 4);
      assert.equal(unhandledRejections.length, 0);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("forwards --ack-timeout-ms as defaultTimeoutMs to the default live preflight transport runner", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "linear-mode-preflight-cli-"));
    try {
      const worktreeParentDir = join(tempDir, "worktrees");
      mkdirSync(worktreeParentDir, { recursive: true });
      const configPath = join(tempDir, "config.json");
      writeFileSync(configPath, JSON.stringify(makeValidConfig(), null, 2), "utf8");

      const recordedCalls: {
        readonly command: string;
        readonly args: readonly string[];
        readonly timeoutMs: number | undefined;
        readonly herdrEnv: string | undefined;
      }[] = [];
      const tokenByPane = new Map<string, string>();
      const paneByName = new Map<string, string>();

      let stdout = "";
      let stderr = "";
      const cliResult = await runCli(
        [
          "preflight",
          "--repo-id",
          "x9ggg/linear-mode",
          "--config",
          configPath,
          "--worktree-parent",
          worktreeParentDir,
          "--trusted-parent",
          worktreeParentDir,
          "--ack-timeout-ms",
          "1234",
          "--reply-timeout-ms",
          "2345",
          "--json",
        ],
        {
          cwd: tempDir,
          env: { GH_TOKEN: "ghp_cli_timeout_test", HERDR_ENV: "1" },
          stdout: (chunk) => {
            stdout += chunk;
          },
          stderr: (chunk) => {
            stderr += chunk;
          },
          preflightDeps: {
            repoProbe: {
              inspectRemote: () => ({
                ok: true,
                isEmpty: false,
                branches: ["main"],
                baseBranchSha: "a".repeat(40),
              }),
            },
            branchProtectionProbe: { getBranchProtection: () => undefined },
            skillProbe: makeAllSkillsPresentProbe(),
          },
          liveCommandRunner: (command, args, options) => {
            recordedCalls.push({
              command,
              args: [...args],
              timeoutMs: options?.timeoutMs,
              herdrEnv: options?.env?.HERDR_ENV,
            });
            const ok = (out: string) => ({
              ok: true,
              exitCode: 0,
              stdout: out,
              stderr: "",
              timedOut: false,
            });
            if (command === "herdr" && args[0] === "status") {
              return ok("running\n");
            }
            if (command === "patmat" && args[0] === "who") {
              return ok("[]\n");
            }
            if (command === "patmat" && args[0] === "spawn") {
              const nameIdx = args.indexOf("--name");
              const probeId = nameIdx >= 0 ? (args[nameIdx + 1] ?? "probe") : "probe";
              const paneId = `w8:p-${probeId}`;
              paneByName.set(probeId, paneId);
              return ok(
                JSON.stringify({
                  full_name: probeId,
                  agent_id: `agent-${probeId}`,
                  pane_id: paneId,
                }),
              );
            }
            if (command === "patmat" && args[0] === "ask") {
              const targetName = args[1] ?? "";
              const paneId = paneByName.get(targetName) ?? "";
              const tokenMatch = /PONG:[^\s"']+/.exec(options?.input ?? "");
              if (tokenMatch !== null) {
                tokenByPane.set(paneId, tokenMatch[0]);
              }
              return ok("ask-1\n");
            }
            if (command === "herdr" && args[0] === "agent" && args[1] === "wait") {
              return ok(args.includes("working") ? "working\n" : "done\n");
            }
            if (command === "herdr" && args[0] === "pane" && args[1] === "read") {
              const paneId = args[2] ?? "";
              return ok(`${tokenByPane.get(paneId) ?? ""}\n`);
            }
            if (command === "patmat" && args[0] === "dismiss") {
              return ok("dismissed\n");
            }
            return {
              ok: false,
              exitCode: 1,
              stdout: "",
              stderr: `unexpected command: ${command} ${args.join(" ")}`,
              timedOut: false,
            };
          },
        },
      );

      assert.equal(cliResult.exitCode, 0, `stderr was: ${stderr}`);
      assert.equal(stderr, "");
      const parsedReport: unknown = JSON.parse(stdout);
      assert.ok(typeof parsedReport === "object" && parsedReport !== null);
      assert.equal(Reflect.get(parsedReport, "status"), "ready");

      const defaultTimeoutCalls = recordedCalls.filter(
        (call) =>
          (call.command === "herdr" && call.args[0] === "status") ||
          (call.command === "patmat" &&
            (call.args[0] === "who" ||
              call.args[0] === "spawn" ||
              call.args[0] === "ask")),
      );
      assert.ok(defaultTimeoutCalls.length >= 20);
      for (const call of defaultTimeoutCalls) {
        assert.equal(
          call.timeoutMs,
          1234,
          `Expected ${call.command} ${call.args[0]} to receive --ack-timeout-ms (1234), got ${String(call.timeoutMs)}`,
        );
        assert.equal(call.herdrEnv, "1");
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

function makeDefaultBudgets(): RunBudgetCaps {
  return {
    runWallClockMs: 3_600_000,
    ticketWallClockMs: 900_000,
    maxSubagentSpawns: 40,
    maxFixRounds: 3,
  };
}

async function makeHealthyPreflightReport() {
  return runPreflight({
    repoId: "x9ggg/linear-mode",
    baseBranch: "main",
    config: makeValidConfig(),
    worktreeParentDir: "/trusted/worktrees",
    timeouts: { ackTimeoutMs: 250, replyTimeoutMs: 500 },
    repoProbe: {
      inspectRemote: () => ({
        ok: true,
        isEmpty: false,
        branches: ["main"],
        baseBranchSha: "a".repeat(40),
      }),
    },
    branchProtectionProbe: { getBranchProtection: () => undefined },
    credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
    skillProbe: makeAllSkillsPresentProbe(),
    worktreeParentProbe: makeHealthyWorktreeParentProbe(),
    cliTransport: makeReadyCliTransport(),
  });
}

describe("Startup Gate — prompt builder, explicit write authorization, Red Line relaxation, and snapshot freezing", () => {
  it("builds a complete Startup Gate review prompt and freezes a deterministic immutable Run Snapshot when explicitly authorized", async () => {
    const preflight = await makeHealthyPreflightReport();
    const specContent = "# Spec #1\n\nDeliver Linear Mode v1.\n";
    const expectedSpecHash = computeSpecSnapshotHash(specContent);

    const prompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent,
      globalConfig: makeValidConfig(),
      preflight,
      budgets: makeDefaultBudgets(),
      authorizedWrites: [
        "merge_pr",
        "create_issue",
        "push_branch",
        "create_pr",
        "push_branch",
      ],
      detectedClis: [
        { cli: "claude", path: "/bin/claude", version: "2.0.1" },
        { cli: "codex", path: "/bin/codex", version: "0.42.0" },
        { cli: "grok", path: "/bin/grok", version: "1.3.0" },
      ],
    });

    assert.equal(prompt.repoId, "x9ggg/linear-mode");
    assert.equal(prompt.baseBranch, "main");
    assert.equal(prompt.baseSha, "a".repeat(40));
    assert.equal(prompt.specSnapshotHash, expectedSpecHash);
    assert.equal(prompt.specApprovalImpliesWriteAuth, false);
    assert.deepEqual(prompt.authorizedWrites, [
      "create_issue",
      "create_pr",
      "merge_pr",
      "push_branch",
    ]);
    assert.equal(prompt.missingWritesForMode.length, 0);
    assert.equal(prompt.requiresRedLineRelaxationConfirmation, false);
    assert.equal(prompt.skillSnapshot.length, DEFAULT_REQUIRED_SKILLS.length);
    assert.equal(prompt.modelSnapshot.length, 6);
    assert.equal(prompt.modelSnapshot[0]?.seatId, undefined);
    assert.equal(prompt.modelSnapshot[0]?.primary.cliVersion, "2.0.1");
    assert.equal(
      prompt.modelSnapshot.find((m) => m.role === "Reviewer")?.seatId,
      "reviewer-1",
    );
    assert.ok(prompt.summaryMarkdown.includes(expectedSpecHash));
    assert.ok(prompt.summaryMarkdown.includes("x9ggg/linear-mode"));
    assert.ok(prompt.summaryMarkdown.includes("a".repeat(40)));
    assert.ok(prompt.summaryMarkdown.includes("create_issue, create_pr, merge_pr, push_branch"));
    assert.equal(prompt.summaryMarkdown.includes("RED LINE RELAXATION"), false);

    const frozenA = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent,
      globalConfig: makeValidConfig(),
      preflight,
      budgets: makeDefaultBudgets(),
      frozenAt: "2026-12-04T12:00:00Z",
      approval: {
        specApproved: true,
        authorizedWrites: ["create_issue", "push_branch", "create_pr", "merge_pr"],
      },
    });
    const frozenB = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent,
      globalConfig: makeValidConfig(),
      preflight,
      budgets: makeDefaultBudgets(),
      frozenAt: "2026-12-04T12:00:00Z",
      authorizedWrites: ["merge_pr", "create_pr", "push_branch", "create_issue"],
      approval: {
        specApproved: true,
      },
    });

    assert.equal(frozenA.ok, true);
    assert.equal(frozenB.ok, true);
    if (!frozenA.ok || !frozenB.ok) return;

    assert.equal(frozenA.snapshot.schemaVersion, 1);
    assert.equal(frozenA.snapshot.snapshotHash, frozenB.snapshot.snapshotHash);
    assert.equal(frozenA.snapshot.specSnapshotHash, expectedSpecHash);
    assert.equal(frozenA.snapshot.executionMode, "full_auto");
    assert.equal(frozenA.snapshot.degraded, false);
    assert.equal(Object.isFrozen(frozenA.snapshot), true);
    assert.equal(Object.isFrozen(frozenA.snapshot.authorizedWrites), true);
    assert.equal(Object.isFrozen(frozenA.snapshot.effectiveRedLine), true);

    const frozenDefaultTimestamp = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent,
      globalConfig: makeValidConfig(),
      preflight,
      budgets: {
        runWallClockMs: 1,
        ticketWallClockMs: 1,
        maxSubagentSpawns: 1,
        maxFixRounds: 1,
      },
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });
    assert.equal(frozenDefaultTimestamp.ok, true);
    if (!frozenDefaultTimestamp.ok) return;
    assert.match(frozenDefaultTimestamp.snapshot.frozenAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  it("never equates Spec approval with external push/merge/release authorization", async () => {
    const preflight = await makeHealthyPreflightReport();
    const specContent = "# Spec #1\nApproved requirements only.\n";

    const prompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent,
      globalConfig: makeValidConfig(),
      preflight,
      budgets: makeDefaultBudgets(),
    });

    assert.deepEqual(prompt.authorizedWrites, []);
    assert.deepEqual(prompt.missingWritesForMode, [
      "create_pr",
      "merge_pr",
      "push_branch",
    ]);
    assert.equal(prompt.specApprovalImpliesWriteAuth, false);
    assert.ok(prompt.summaryMarkdown.includes("(none"));

    const noWriteAuth = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent,
      globalConfig: makeValidConfig(),
      preflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
      },
    });

    assert.equal(noWriteAuth.ok, false);
    if (noWriteAuth.ok) return;
    assert.equal(noWriteAuth.reason, "external_write_authorization_required");
    assert.deepEqual(noWriteAuth.missingWrites, [
      "create_pr",
      "merge_pr",
      "push_branch",
    ]);

    const pushOnlyNoMerge = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent,
      globalConfig: makeValidConfig(),
      preflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr"],
      },
    });

    assert.equal(pushOnlyNoMerge.ok, false);
    if (pushOnlyNoMerge.ok) return;
    assert.equal(pushOnlyNoMerge.reason, "external_write_authorization_required");
    assert.deepEqual(pushOnlyNoMerge.missingWrites, ["merge_pr"]);

    const notApproved = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent,
      globalConfig: makeValidConfig(),
      preflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: false,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });
    assert.equal(notApproved.ok, false);
    if (notApproved.ok) return;
    assert.equal(notApproved.reason, "spec_not_approved");
  });

  it("highlights every attempted per-repo Red Line relaxation, rejects unconfirmed or partial confirmation, and freezes only after exact confirmation", async () => {
    const preflight = await makeHealthyPreflightReport();
    const globalConfig: LinearModeConfig = {
      ...makeValidConfig(),
      redLine: {
        ...DEFAULT_RED_LINE_POLICY,
        absoluteProtectedPaths: ["infra/prod/**", "secrets/**"],
      },
    };
    const relaxingOverride = {
      redLine: {
        categoryRules: {
          auth_permissions_secrets: "allow" as const,
        },
        absoluteProtectedPaths: ["secrets/**"],
        blockWorkflowChanges: false,
      },
    };

    const prompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig,
      repoOverride: relaxingOverride,
      preflight,
      budgets: makeDefaultBudgets(),
      authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
    });

    assert.equal(prompt.requiresRedLineRelaxationConfirmation, true);
    assert.equal(prompt.redLineRelaxations.length, 3);
    assert.ok(
      prompt.summaryMarkdown.includes("RED LINE RELAXATION"),
    );
    assert.ok(
      prompt.summaryMarkdown.includes("categoryRules.auth_permissions_secrets"),
    );
    assert.ok(prompt.summaryMarkdown.includes("absoluteProtectedPaths"));
    assert.ok(prompt.summaryMarkdown.includes("blockWorkflowChanges"));

    // Unconfirmed relaxation is rejected
    const unconfirmed = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig,
      repoOverride: relaxingOverride,
      preflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });

    assert.equal(unconfirmed.ok, false);
    if (unconfirmed.ok) return;
    assert.equal(unconfirmed.reason, "red_line_relaxation_unconfirmed");
    assert.equal(unconfirmed.unconfirmedRelaxations?.length, 3);

    // Partial confirmation is STILL rejected
    const partial = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig,
      repoOverride: relaxingOverride,
      preflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        confirmedRedLineRelaxations: [
          {
            rule: "blockWorkflowChanges",
            globalValue: "true",
            attemptedValue: "false",
          },
        ],
      },
    });

    assert.equal(partial.ok, false);
    if (partial.ok) return;
    assert.equal(partial.reason, "red_line_relaxation_unconfirmed");
    assert.equal(partial.unconfirmedRelaxations?.length, 2);

    // Mismatched globalValue or attemptedValue confirmation is rejected
    const wrongValues = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig,
      repoOverride: relaxingOverride,
      preflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        confirmedRedLineRelaxations: [
          {
            rule: "categoryRules.auth_permissions_secrets",
            globalValue: "always_human",
            attemptedValue: "allow",
          },
          {
            rule: "absoluteProtectedPaths",
            globalValue: "infra/prod/**, secrets/**",
            attemptedValue: "wrong/**",
          },
          {
            rule: "blockWorkflowChanges",
            globalValue: "true",
            attemptedValue: "false",
          },
        ],
      },
    });
    assert.equal(wrongValues.ok, false);
    if (wrongValues.ok) return;
    assert.equal(wrongValues.reason, "red_line_relaxation_unconfirmed");
    assert.equal(wrongValues.unconfirmedRelaxations?.length, 2);

    // Exact confirmation of ALL attempted relaxations succeeds and records audit trail
    const confirmed = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig,
      repoOverride: relaxingOverride,
      preflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        confirmedRedLineRelaxations: prompt.redLineRelaxations.map((r) => ({
          rule: r.rule,
          globalValue: r.globalValue,
          attemptedValue: r.attemptedValue,
        })),
      },
    });

    assert.equal(confirmed.ok, true);
    if (!confirmed.ok) return;
    assert.equal(
      confirmed.snapshot.effectiveRedLine.categoryRules.auth_permissions_secrets,
      "allow",
    );
    assert.deepEqual(
      confirmed.snapshot.effectiveRedLine.absoluteProtectedPaths,
      ["secrets/**"],
    );
    assert.equal(confirmed.snapshot.effectiveRedLine.blockWorkflowChanges, false);
    assert.equal(confirmed.snapshot.confirmedRedLineRelaxations.length, 3);
  });

  it("refuses to freeze when blocking Preflight checks failed, and only allows degraded candidate-PR-only mode when supported and explicitly opted in", async () => {
    const blockedPreflight = await runPreflight({
      repoId: "x9ggg/empty-repo",
      baseBranch: "main",
      config: makeValidConfig(),
      worktreeParentDir: "/trusted/worktrees",
      timeouts: { ackTimeoutMs: 250, replyTimeoutMs: 500 },
      repoProbe: {
        inspectRemote: () => ({ ok: true, isEmpty: true, branches: [] }),
      },
      branchProtectionProbe: { getBranchProtection: () => undefined },
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      cliTransport: makeReadyCliTransport(),
    });

    const blockedFreeze = freezeRunSnapshot({
      repoId: "x9ggg/empty-repo",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: makeValidConfig(),
      preflight: blockedPreflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr"],
        executionMode: "candidate_pr_only",
        degradedModeAcknowledged: true,
      },
    });
    assert.equal(blockedFreeze.ok, false);
    if (blockedFreeze.ok) return;
    assert.equal(blockedFreeze.reason, "preflight_blocked");
    assert.ok((blockedFreeze.blockingFindings?.length ?? 0) > 0);

    // Blocked preflight that still resolved a valid baseSha (e.g. missing credential) must also be refused
    const missingCredPreflight = await runPreflight({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      config: makeValidConfig(),
      worktreeParentDir: "/trusted/worktrees",
      timeouts: { ackTimeoutMs: 250, replyTimeoutMs: 500 },
      repoProbe: {
        inspectRemote: () => ({
          ok: true,
          isEmpty: false,
          branches: ["main"],
          baseBranchSha: "a".repeat(40),
        }),
      },
      branchProtectionProbe: { getBranchProtection: () => undefined },
      credentialProbe: createEnvCredentialProbe({}),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      cliTransport: makeReadyCliTransport(),
    });
    assert.equal(missingCredPreflight.baseSha, "a".repeat(40));
    const missingCredFreeze = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: makeValidConfig(),
      preflight: missingCredPreflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });
    assert.equal(missingCredFreeze.ok, false);
    if (missingCredFreeze.ok) return;
    assert.equal(missingCredFreeze.reason, "preflight_blocked");

    // Branch protection incompatible -> full_auto refused, candidate_pr_only requires explicit opt-in & acknowledgement
    const degradedPreflight = await runPreflight({
      repoId: "x9ggg/protected-repo",
      baseBranch: "main",
      config: makeValidConfig(),
      worktreeParentDir: "/trusted/worktrees",
      timeouts: { ackTimeoutMs: 250, replyTimeoutMs: 500 },
      repoProbe: {
        inspectRemote: () => ({
          ok: true,
          isEmpty: false,
          branches: ["main"],
          baseBranchSha: "b".repeat(40),
        }),
      },
      branchProtectionProbe: {
        getBranchProtection: () => ({
          requiredApprovals: 1,
          allowSquashMerge: false,
        }),
      },
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      cliTransport: makeReadyCliTransport(),
    });

    const refusedFullAuto = freezeRunSnapshot({
      repoId: "x9ggg/protected-repo",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: makeValidConfig(),
      preflight: degradedPreflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        executionMode: "full_auto",
        degradedModeAcknowledged: true,
      },
    });
    assert.equal(refusedFullAuto.ok, false);
    if (refusedFullAuto.ok) return;
    assert.equal(refusedFullAuto.reason, "preflight_blocks_full_auto");

    const unacknowledgedDegraded = freezeRunSnapshot({
      repoId: "x9ggg/protected-repo",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: makeValidConfig(),
      preflight: degradedPreflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr"],
        executionMode: "candidate_pr_only",
        degradedModeAcknowledged: false,
      },
    });
    assert.equal(unacknowledgedDegraded.ok, false);
    if (unacknowledgedDegraded.ok) return;
    assert.equal(
      unacknowledgedDegraded.reason,
      "preflight_degraded_unacknowledged",
    );

    const optedInCandidatePr = freezeRunSnapshot({
      repoId: "x9ggg/protected-repo",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: makeValidConfig(),
      preflight: degradedPreflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr"],
        executionMode: "candidate_pr_only",
        degradedModeAcknowledged: true,
      },
    });
    assert.equal(optedInCandidatePr.ok, true);
    if (!optedInCandidatePr.ok) return;
    assert.equal(optedInCandidatePr.snapshot.executionMode, "candidate_pr_only");
    assert.equal(optedInCandidatePr.snapshot.degraded, true);
    assert.equal(optedInCandidatePr.snapshot.degradedReasons.length, 2);
    assert.deepEqual(optedInCandidatePr.snapshot.authorizedWrites, [
      "create_pr",
      "push_branch",
    ]);

    const degradedPrompt = buildStartupGatePrompt({
      repoId: "x9ggg/protected-repo",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: makeValidConfig(),
      preflight: degradedPreflight,
      budgets: makeDefaultBudgets(),
      requestedExecutionMode: "candidate_pr_only",
    });
    assert.equal(degradedPrompt.blockingReasons.length, 0);
    assert.equal(degradedPrompt.degradedReasons.length, 2);
  });

  it("handles git probe errors, unversioned skills, missing worktree dir, inherit-parent afkArgs, spawn failures, and reply-phase trust prompts", async () => {
    const tempBase = mkdtempSync(join(tmpdir(), "linear-mode-edge-"));
    const skillDir = join(tempBase, "skills");
    mkdirSync(join(skillDir, "tdd"), { recursive: true });
    writeFileSync(
      join(skillDir, "tdd", "SKILL.md"),
      "---\nname: tdd\ndescription: test first\n---\n# TDD\nversion: 9.9.9\n",
      "utf8",
    );
    mkdirSync(join(skillDir, "ub-mode"), { recursive: true });
    writeFileSync(
      join(skillDir, "ub-mode", "SKILL.md"),
      "# ub-mode without frontmatter\n",
      "utf8",
    );
    const missingDir = join(tempBase, "does-not-exist");

    try {
      const repo = createTempGitRepo({ defaultBranch: "main" });
      try {
        const badRemoteReport = await runPreflight({
          repoId: "x9ggg/linear-mode",
          baseBranch: "main",
          config: makeValidConfig(),
          worktreeParentDir: missingDir,
          timeouts: { ackTimeoutMs: 250, replyTimeoutMs: 500 },
          requiredSkills: ["tdd", "ub-mode"],
          repoProbe: createGitPreflightRepoProbe(repo.workDir, "nonexistent-remote"),
          branchProtectionProbe: { getBranchProtection: () => undefined },
          credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
          skillProbe: createFsSkillProbe([skillDir]),
          worktreeParentProbe: createFsWorktreeParentProbe([tempBase]),
          cliTransport: makeReadyCliTransport(),
        });

        assert.equal(badRemoteReport.status, "blocked");
        assert.ok(
          badRemoteReport.findings.some((f) => f.code === "remote_unreachable"),
        );
        assert.ok(
          badRemoteReport.findings.some((f) => f.code === "worktree_parent_invalid"),
        );
        assert.match(badRemoteReport.verifiedSkills[0]?.version ?? "", /^sha256:[0-9a-f]{12}$/);
        assert.match(badRemoteReport.verifiedSkills[1]?.version ?? "", /^sha256:[0-9a-f]{12}$/);

        const inheritWarningConfig: LinearModeConfig = {
          ...makeValidConfig(),
          roles: {
            ...makeValidConfig().roles,
            Reviewer: [
              {
                seatId: "reviewer-1",
                primary: {
                  cli: "inherit-parent",
                  model: "inherit-parent",
                  reasoningBudget: "high",
                  afkArgs: "auto",
                },
                secondary: {
                  cli: "grok",
                  model: "grok-4",
                  reasoningBudget: "high",
                  afkArgs: "auto",
                },
              },
              {
                seatId: "reviewer-2",
                primary: {
                  cli: "claude",
                  model: "claude-opus-4-6",
                  reasoningBudget: "high",
                  afkArgs: "auto",
                },
                secondary: {
                  cli: "codex",
                  model: "gpt-5.4",
                  reasoningBudget: "high",
                  afkArgs: "auto",
                },
              },
            ],
          },
        };

        const promptOnBlocked = buildStartupGatePrompt({
          repoId: "x9ggg/linear-mode",
          baseBranch: "main",
          specId: "#1",
          specContent: "# Spec\n",
          globalConfig: inheritWarningConfig,
          preflight: badRemoteReport,
          budgets: makeDefaultBudgets(),
          integrationBranchMode: "spec_integration_branch",
          parentSession: { cli: "claude", model: "claude-opus-4-6" },
          detectedClis: [{ cli: "claude", path: "/bin/claude", version: "2.0.1" }],
        });
        assert.equal(promptOnBlocked.baseSha, undefined);
        assert.equal(promptOnBlocked.integrationBranchMode, "spec_integration_branch");
        assert.ok(promptOnBlocked.blockingReasons.length >= 2);
        assert.equal(promptOnBlocked.degradedReasons.length, 0);
        assert.equal(promptOnBlocked.modelSnapshot[0]?.primary.probeStatus, "not_probed");
        assert.ok(promptOnBlocked.summaryMarkdown.includes("unresolved"));
        assert.ok(
          promptOnBlocked.configWarnings.some(
            (w) => w.code === "reviewer_fake_heterogeneity",
          ),
        );
        assert.ok(
          promptOnBlocked.configWarnings.some(
            (w) => w.code === "cli_not_installed",
          ),
        );
      } finally {
        repo.cleanup();
      }

      const inheritConfig: LinearModeConfig = {
        ...makeValidConfig(),
        roles: {
          ...makeValidConfig().roles,
          Coordinator: {
            primary: {
              cli: "inherit-parent",
              model: "inherit-parent",
              reasoningBudget: "high",
              afkArgs: ["--yes", "--non-interactive"],
            },
            secondary: {
              cli: "grok",
              model: "grok-4",
              reasoningBudget: "high",
              afkArgs: "auto",
            },
          },
        },
      };

      const seenRequests: { cli: string; model: string; afkArgs: readonly string[] }[] = [];
      const edgeTransport: CliProbeTransport = {
        spawnProbe(req) {
          seenRequests.push({
            cli: req.cli,
            model: req.model,
            afkArgs: req.afkArgs,
          });
          if (req.cli === "codex") {
            return { ok: false, error: "binary crashed on startup" };
          }
          return {
            ok: true,
            handle: {
              probeId: req.probeId,
              agentId: `a-${req.cli}`,
              paneId: `p-${req.cli}`,
              fullName: `f-${req.cli}`,
            },
          };
        },
        sendProbePing() {},
        waitForAck(handle) {
          if (handle.agentId === "a-claude") {
            return { state: "idle", timedOut: false, acked: false };
          }
          return { state: "idle", timedOut: false, acked: true };
        },
        waitForReply(handle) {
          if (handle.agentId === "a-grok") {
            return {
              state: "working",
              timedOut: false,
              paneOutput: "Trust this directory before continuing?",
            };
          }
          return {
            state: "done",
            timedOut: false,
            reply: `PONG:${handle.probeId}`,
          };
        },
        cleanupProbe() {},
      };

      const edgeReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: inheritConfig,
        parentSession: { cli: "agy", model: "gemini-2.5-pro" },
        worktreeParentDir: tempBase,
        timeouts: { ackTimeoutMs: 200, replyTimeoutMs: 200 },
        requiredSkills: ["minimal-skill"],
        repoProbe: {
          inspectRemote: () => ({
            ok: true,
            isEmpty: false,
            branches: ["main"],
            baseBranchSha: "2".repeat(40),
          }),
        },
        branchProtectionProbe: { getBranchProtection: () => undefined },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: { check: () => ({ found: true }) },
        worktreeParentProbe: createFsWorktreeParentProbe([tempBase]),
        cliTransport: edgeTransport,
      });

      assert.equal(edgeReport.verifiedSkills[0]?.version, "unversioned");
      assert.equal(edgeReport.verifiedSkills[0]?.path, undefined);
      const agyReq = seenRequests.find((r) => r.cli === "agy");
      assert.ok(agyReq !== undefined);
      assert.equal(agyReq.model, "gemini-2.5-pro");
      assert.deepEqual(agyReq.afkArgs, [
        "--yes",
        "--non-interactive",
        "--reasoning-budget",
        "high",
      ]);
      const codexReq = seenRequests.find((r) => r.cli === "codex");
      assert.equal(codexReq?.model, "gpt-5.4");

      assert.equal(
        edgeReport.cliProbes.find((p) => p.cli === "codex")?.status,
        "spawn_failed",
      );
      assert.equal(
        edgeReport.cliProbes.find((p) => p.cli === "claude")?.status,
        "timeout_ack",
      );
      assert.equal(
        edgeReport.cliProbes.find((p) => p.cli === "grok")?.status,
        "blocked_trust_prompt",
      );
      assert.equal(
        edgeReport.cliProbes.find((p) => p.cli === "agy")?.status,
        "ready",
      );
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
    }
  });

  it("validates Startup Gate inputs, budgets, preflight target matching, and preserves baseline paths plus additionalProtectedPaths on confirmed relaxation", async () => {
    const preflight = await makeHealthyPreflightReport();
    const globalConfig: LinearModeConfig = {
      ...makeValidConfig(),
      redLine: {
        ...DEFAULT_RED_LINE_POLICY,
        absoluteProtectedPaths: ["secrets/**"],
        customRules: { billing: "always_human" },
      },
    };

    const blankInput = freezeRunSnapshot({
      repoId: "   ",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig,
      preflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });
    assert.equal(blankInput.ok, false);
    if (!blankInput.ok) assert.equal(blankInput.reason, "invalid_input");

    for (const badBudgets of [
      { ...makeDefaultBudgets(), runWallClockMs: 0 },
      { ...makeDefaultBudgets(), runWallClockMs: -10 },
      { ...makeDefaultBudgets(), runWallClockMs: Number.POSITIVE_INFINITY },
      { ...makeDefaultBudgets(), ticketWallClockMs: 0 },
      { ...makeDefaultBudgets(), ticketWallClockMs: 5_000_000 },
      { ...makeDefaultBudgets(), maxSubagentSpawns: 0 },
      { ...makeDefaultBudgets(), maxFixRounds: 1.5 },
    ]) {
      const badBudgetRes = freezeRunSnapshot({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        specId: "#1",
        specContent: "# Spec\n",
        globalConfig,
        preflight,
        budgets: badBudgets,
        approval: {
          specApproved: true,
          authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        },
      });
      assert.equal(badBudgetRes.ok, false);
      if (!badBudgetRes.ok) assert.equal(badBudgetRes.reason, "invalid_budgets");
    }

    const mismatch = freezeRunSnapshot({
      repoId: "x9ggg/other-repo",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig,
      preflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) assert.equal(mismatch.reason, "preflight_target_mismatch");

    const singleRelaxPrompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig,
      repoOverride: {
        redLine: {
          customRules: { billing: "require_spec" },
          additionalProtectedPaths: ["deploy/**"],
        },
      },
      preflight,
      budgets: makeDefaultBudgets(),
      authorizedWrites: ["push_branch"],
    });
    assert.equal(singleRelaxPrompt.requiresRedLineRelaxationConfirmation, true);
    assert.equal(singleRelaxPrompt.redLineRelaxations.length, 1);
    assert.ok(singleRelaxPrompt.summaryMarkdown.includes("RED LINE RELAXATION"));
    assert.ok(singleRelaxPrompt.summaryMarkdown.includes("push_branch"));

    const singleUnconfirmed = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig,
      repoOverride: {
        redLine: {
          customRules: { billing: "require_spec" },
        },
      },
      preflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });
    assert.equal(singleUnconfirmed.ok, false);
    if (!singleUnconfirmed.ok) {
      assert.equal(singleUnconfirmed.reason, "red_line_relaxation_unconfirmed");
      assert.equal(singleUnconfirmed.unconfirmedRelaxations?.length, 1);
    }

    const customRelax = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig,
      repoOverride: {
        redLine: {
          customRules: { billing: "require_spec" },
          additionalProtectedPaths: ["deploy/**"],
        },
      },
      preflight,
      budgets: makeDefaultBudgets(),
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        confirmedRedLineRelaxations: [
          {
            rule: "customRules.billing",
            globalValue: "always_human",
            attemptedValue: "require_spec",
          },
        ],
      },
    });
    assert.equal(customRelax.ok, true);
    if (!customRelax.ok) return;
    assert.deepEqual(customRelax.snapshot.effectiveRedLine.absoluteProtectedPaths, [
      "deploy/**",
      "secrets/**",
    ]);
    assert.equal(
      customRelax.snapshot.effectiveRedLine.customRules.billing,
      "require_spec",
    );
    assert.equal(customRelax.snapshot.effectiveRedLine.blockWorkflowChanges, true);
  });

  it("resolves and freezes maxParallelTickets and serializeVerification defaults, overrides, and rejects invalid execution settings", async () => {
    const preflight = await makeHealthyPreflightReport();
    const baseConfig = makeValidConfig();

    // Defaults: maxParallelTickets=1, serializeVerification=false when execution is omitted
    const defaultPrompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: baseConfig,
      preflight,
      budgets: makeDefaultBudgets(),
      authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
    });
    assert.equal(defaultPrompt.maxParallelTickets, 1);
    assert.equal(defaultPrompt.serializeVerification, false);
    assert.match(
      defaultPrompt.summaryMarkdown,
      /maxParallelTickets=1, serializeVerification=false/,
    );

    const defaultFrozen = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: baseConfig,
      preflight,
      budgets: makeDefaultBudgets(),
      frozenAt: "2026-12-05T00:00:00Z",
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });
    assert.equal(defaultFrozen.ok, true);
    if (!defaultFrozen.ok) return;
    assert.equal(defaultFrozen.snapshot.maxParallelTickets, 1);
    assert.equal(defaultFrozen.snapshot.serializeVerification, false);

    // Global + repo override execution settings merge and freeze into snapshotHash
    const configuredGlobal: LinearModeConfig = {
      ...baseConfig,
      execution: {
        maxParallelTickets: 2,
        serializeVerification: false,
      },
    };
    const configuredFrozen = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: configuredGlobal,
      repoOverride: {
        execution: {
          maxParallelTickets: 4,
          serializeVerification: true,
        },
        redLine: {
          blockWorkflowChanges: false,
        },
      },
      preflight,
      budgets: makeDefaultBudgets(),
      frozenAt: "2026-12-05T00:00:00Z",
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        confirmedRedLineRelaxations: [
          {
            rule: "blockWorkflowChanges",
            globalValue: "true",
            attemptedValue: "false",
          },
        ],
      },
    });
    assert.equal(configuredFrozen.ok, true);
    if (!configuredFrozen.ok) return;
    assert.equal(configuredFrozen.snapshot.maxParallelTickets, 4);
    assert.equal(configuredFrozen.snapshot.serializeVerification, true);
    assert.notEqual(
      configuredFrozen.snapshot.snapshotHash,
      defaultFrozen.snapshot.snapshotHash,
    );

    // Rejects invalid execution settings passed directly to freezeRunSnapshot
    for (const badExecution of [
      { maxParallelTickets: 0 },
      { maxParallelTickets: -2 },
      { maxParallelTickets: 1.5 },
      { maxParallelTickets: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const rejected = freezeRunSnapshot({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        specId: "#1",
        specContent: "# Spec\n",
        globalConfig: {
          ...baseConfig,
          execution: badExecution,
        },
        preflight,
        budgets: makeDefaultBudgets(),
        approval: {
          specApproved: true,
          authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        },
      });
      assert.equal(rejected.ok, false);
      if (!rejected.ok) {
        assert.equal(rejected.reason, "invalid_input");
      }
    }
  });

  it("auto-detects non-Herdr and Herdr capability matrices from transportContext in Startup Gate without manual matrix construction", async () => {
    const preflight = await makeHealthyPreflightReport();
    const config = makeValidConfig();

    // Non-Herdr environment auto-detected from transportContext.env
    const nonHerdrPrompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: config,
      preflight,
      budgets: makeDefaultBudgets(),
      authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      transportContext: {
        env: { CLAUDE_CODE: "1" },
      },
    });
    assert.equal(nonHerdrPrompt.capabilityMatrix?.transportMode, "host-native-subagent");
    assert.equal(nonHerdrPrompt.capabilityMatrix?.host, "claude-code");
    assert.equal(nonHerdrPrompt.capabilityMatrix?.degraded, true);
    assert.match(nonHerdrPrompt.summaryMarkdown, /## Startup Gate Capability Matrix/);
    assert.match(nonHerdrPrompt.summaryMarkdown, /LOCKED OUT/);
    assert.ok(
      nonHerdrPrompt.degradedReasons.some((r) => r.includes("candidate_pr_only")),
    );

    // Auto-detected non-Herdr matrix blocks full_auto in freezeRunSnapshot
    const blockedFullAuto = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: config,
      preflight,
      budgets: makeDefaultBudgets(),
      transportContext: {
        env: { CLAUDE_CODE: "1" },
      },
      approval: {
        specApproved: true,
        executionMode: "full_auto",
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });
    assert.equal(blockedFullAuto.ok, false);
    if (!blockedFullAuto.ok) {
      assert.equal(blockedFullAuto.reason, "capability_matrix_blocks_full_auto");
    }

    // Opting into candidate_pr_only with transportContext freezes detected capabilityMatrix and degraded=true
    const degradedFrozen = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: config,
      preflight,
      budgets: makeDefaultBudgets(),
      transportContext: {
        env: { CURSOR_AGENT: "1" },
        explicitHost: "cursor",
        capabilityOverrides: { readOnlySandbox: true },
      },
      approval: {
        specApproved: true,
        executionMode: "candidate_pr_only",
        authorizedWrites: ["push_branch", "create_pr"],
      },
    });
    assert.equal(degradedFrozen.ok, true);
    if (!degradedFrozen.ok) return;
    assert.equal(degradedFrozen.snapshot.degraded, true);
    assert.equal(degradedFrozen.snapshot.executionMode, "candidate_pr_only");
    assert.equal(
      degradedFrozen.snapshot.capabilityMatrix?.transportMode,
      "host-native-subagent",
    );
    assert.equal(degradedFrozen.snapshot.capabilityMatrix?.host, "cursor");
    assert.equal(Object.isFrozen(degradedFrozen.snapshot.capabilityMatrix), true);

    // Herdr environment auto-detected from transportContext allows full_auto
    const herdrFrozen = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: config,
      preflight,
      budgets: makeDefaultBudgets(),
      transportContext: {
        env: { HERDR_ENV: "1" },
        forcedMode: "herdr-patmat",
      },
      approval: {
        specApproved: true,
        executionMode: "full_auto",
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });
    assert.equal(herdrFrozen.ok, true);
    if (!herdrFrozen.ok) return;
    assert.equal(herdrFrozen.snapshot.degraded, false);
    assert.equal(herdrFrozen.snapshot.executionMode, "full_auto");
    assert.equal(
      herdrFrozen.snapshot.capabilityMatrix?.transportMode,
      "herdr-patmat",
    );

    // Explicit capabilityMatrix takes precedence over transportContext
    const explicitHerdr = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { HERDR_ENV: "1" } }),
    });
    const explicitWins = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: config,
      preflight,
      budgets: makeDefaultBudgets(),
      capabilityMatrix: explicitHerdr,
      transportContext: { env: {} },
      approval: {
        specApproved: true,
        executionMode: "full_auto",
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });
    assert.equal(explicitWins.ok, true);
    if (!explicitWins.ok) return;
    assert.equal(explicitWins.snapshot.capabilityMatrix?.transportMode, "herdr-patmat");

    // Invalid transportContext (forcing herdr-patmat outside Herdr) is rejected cleanly
    assert.throws(
      () =>
        buildStartupGatePrompt({
          repoId: "x9ggg/linear-mode",
          baseBranch: "main",
          specId: "#1",
          specContent: "# Spec\n",
          globalConfig: config,
          preflight,
          budgets: makeDefaultBudgets(),
          transportContext: { env: {}, forcedMode: "herdr-patmat" },
        }),
      NativeFallbackValidationError,
    );
    const invalidTransportFrozen = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec\n",
      globalConfig: config,
      preflight,
      budgets: makeDefaultBudgets(),
      transportContext: { env: {}, forcedMode: "herdr-patmat" },
      approval: {
        specApproved: true,
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });
    assert.equal(invalidTransportFrozen.ok, false);
    if (!invalidTransportFrozen.ok) {
      assert.equal(invalidTransportFrozen.reason, "invalid_input");
      assert.match(invalidTransportFrozen.message, /HERDR_ENV/);
    }
  });

  it("isolates a single CLI sendProbePing error during Preflight instead of aborting remaining probes", async () => {
    const cleanedUp: string[] = [];
    const tokens = new Map<string, string>();
    const transport: CliProbeTransport = {
      spawnProbe(req) {
        return {
          ok: true,
          handle: {
            probeId: req.probeId,
            agentId: `a-${req.cli}`,
            paneId: `p-${req.cli}`,
            fullName: `f-${req.cli}`,
          },
        };
      },
      sendProbePing(handle, expectedReplyToken) {
        if (handle.agentId === "a-claude") {
          throw new Error('patmat ask failed for preflight probe "f-claude": peer closed');
        }
        tokens.set(handle.probeId, expectedReplyToken);
      },
      waitForAck() {
        return { state: "working", timedOut: false, acked: true };
      },
      waitForReply(handle) {
        return { state: "done", timedOut: false, reply: tokens.get(handle.probeId) ?? "" };
      },
      cleanupProbe(handle) {
        cleanedUp.push(handle.fullName);
      },
    };

    const report = await runPreflight({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      config: makeValidConfig(),
      worktreeParentDir: "/trusted/worktrees",
      timeouts: { ackTimeoutMs: 50, replyTimeoutMs: 50 },
      repoProbe: {
        inspectRemote: () => ({
          ok: true,
          isEmpty: false,
          branches: ["main"],
          baseBranchSha: "1".repeat(40),
        }),
      },
      branchProtectionProbe: { getBranchProtection: () => undefined },
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      cliTransport: transport,
    });

    assert.equal(report.status, "degraded");
    const claudeProbe = report.cliProbes.find((p) => p.cli === "claude");
    const codexProbe = report.cliProbes.find((p) => p.cli === "codex");
    assert.equal(claudeProbe?.status, "spawn_failed");
    assert.match(claudeProbe?.reason ?? "", /patmat ask failed/);
    assert.equal(codexProbe?.status, "ready");
    assert.equal(cleanedUp.includes("f-claude"), true);
    assert.equal(cleanedUp.includes("f-codex"), true);
    assert.equal(report.blockedRoles.length, 0);
  });
});
