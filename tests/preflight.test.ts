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
  createInMemoryTransport,
  type InMemoryAgentMessageContext,
} from "../src/transport/in-memory.ts";
import type {
  AgentSession,
  HerdrPatmatTransport,
  ReclaimResult,
} from "../src/transport/index.ts";
import {
  createFakeGh,
  createTempGitRepo,
} from "./helpers/fakes.ts";

const UNPROTECTED_BRANCH_PROBE: PreflightBranchProtectionProbe = {
  getBranchProtection: () => ({
    status: "unprotected",
    policy: { requiredApprovals: 0, allowSquashMerge: true },
  }),
};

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

function replyToPreflightPing(ctx: InMemoryAgentMessageContext): void {
  const tokenMatch = /(PONG:\S+)/.exec(ctx.body);
  const token = tokenMatch?.[1] ?? "";
  ctx.setCard({ doing: `ACK ${ctx.handle.fullName}` });
  if (token !== "") {
    ctx.setReply(token);
  }
  ctx.setState("done");
}

function makeReadyPreflightTransport(): HerdrPatmatTransport {
  return createInMemoryTransport({
    agentHandler: replyToPreflightPing,
  }).transport;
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

      const report = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: "/trusted/worktrees",
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        repoProbe: createGitPreflightRepoProbe(repo.workDir),
        branchProtectionProbe: gh.remote,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_redacted_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        transport: makeReadyPreflightTransport(),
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
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        transport: makeReadyPreflightTransport(),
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
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        transport: makeReadyPreflightTransport(),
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
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        transport: makeReadyPreflightTransport(),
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
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        transport: makeReadyPreflightTransport(),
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
        branchProtectionProbe: gh.remote,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        transport: makeReadyPreflightTransport(),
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
            status: "protected",
            policy: {
              requiredApprovals: 0,
              allowSquashMerge: false,
            },
          }),
        },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        transport: makeReadyPreflightTransport(),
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
            status: "protected",
            policy: {
              requiredApprovals: 1,
              allowSquashMerge: true,
              hasDedicatedApprovalBot: true,
            },
          }),
        },
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_test" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        transport: makeReadyPreflightTransport(),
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
      branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
      credentialProbe: createEnvCredentialProbe({
        GH_TOKEN: secretValue,
        OPENAI_API_KEY: "   ",
      }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      transport: makeReadyPreflightTransport(),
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
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: createFsSkillProbe([tempSkillsDir]),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        transport: makeReadyPreflightTransport(),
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
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: createFsSkillProbe([tempSkillsDir]),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        transport: makeReadyPreflightTransport(),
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
      const { transport: countingTransport, control: countingControl } =
        createInMemoryTransport({
          agentHandler: replyToPreflightPing,
        });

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
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: fsProbe,
        transport: countingTransport,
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
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: fsProbe,
        transport: countingTransport,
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
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: fsProbe,
        transport: countingTransport,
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
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: fsProbe,
        transport: countingTransport,
      });
      assert.equal(untrustedReport.status, "blocked");
      assert.equal(untrustedReport.trustScopeExpanded, false);
      assert.ok(
        untrustedReport.findings.some(
          (f) => f.code === "worktree_parent_untrusted",
        ),
      );
      assert.equal(countingControl.getSpawnedRequests().length, 0);

      const trustedReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir: trustedDir,
        timeouts: { ackTimeoutMs: 100, replyTimeoutMs: 100 },
        repoProbe: {
          inspectRemote: () => ({
            ok: true,
            isEmpty: false,
            branches: ["main"],
            baseBranchSha: "c".repeat(40),
          }),
        },
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: fsProbe,
        transport: makeReadyPreflightTransport(),
      });
      assert.equal(trustedReport.status, "ready");
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
    }
  });
});

describe("Preflight probe — bounded spawn->ACK->reply, trust popup blocks, and timeouts", () => {
  it("rejects zero, negative, or non-finite wait timeout bounds without spawning any probes", async () => {
    const { transport, control } = createInMemoryTransport({
      agentHandler: replyToPreflightPing,
    });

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
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: makeAllSkillsPresentProbe(),
        worktreeParentProbe: makeHealthyWorktreeParentProbe(),
        transport,
      });

      assert.equal(report.status, "blocked");
      assert.equal(report.canRunFullAuto, false);
      assert.equal(report.canRunCandidatePrOnly, false);
      assert.ok(report.findings.some((f) => f.code === "invalid_timeout"));
    }

    assert.equal(control.getSpawnedRequests().length, 0);
  });

  it("executes bounded spawn->ACK->reply per enabled CLI/tier via createInMemoryTransport() and cleans up probe agents", async () => {
    const { transport: baseTransport, control } = createInMemoryTransport({
      agentHandler: replyToPreflightPing,
    });
    const observedTimeouts: number[] = [];
    const transport: HerdrPatmatTransport = {
      ...baseTransport,
      withAgent(req, run, opts) {
        return baseTransport.withAgent(
          req,
          (session) =>
            run({
              ...session,
              wait(waitOpts) {
                observedTimeouts.push(waitOpts.timeoutMs);
                return session.wait(waitOpts);
              },
            }),
          opts,
        );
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
      branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      transport,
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
    const spawned = control.getSpawnedRequests();
    assert.equal(spawned.length, 5);
    assert.ok(spawned.every((req) => req.cwd === "/trusted/worktrees"));
    assert.ok(observedTimeouts.every((ms) => ms > 0));
    assert.equal(report.unaffectedRoles.length, 6);
    assert.equal(report.degradedRoles.length, 0);
    assert.equal(report.blockedRoles.length, 0);
    assert.equal(control.getRoster().length, 0);
    assert.equal(control.getOpenPanes().length, 0);
  });

  it("detects trust confirmation popup blocks on a single CLI without expanding trust or falsely reporting ready, and cleanly separates unaffected and degraded paths", async () => {
    const { transport, control } = createInMemoryTransport({
      onSpawn(ctx) {
        if (ctx.request.cli === "codex") {
          ctx.setState("blocked");
          ctx.appendOutput(
            "Do you trust the authors of the files in this folder? [y/N]",
          );
        }
      },
      agentHandler(ctx) {
        if (ctx.request.cli === "codex") {
          return;
        }
        replyToPreflightPing(ctx);
      },
    });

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
      branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      transport,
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
    assert.equal(control.getRoster().length, 0);
  });

  it("detects ACK and reply wait timeouts within bounded deadlines and blocks when a Role loses both tiers", async () => {
    const cleanedUp: string[] = [];
    const startedAt = Date.now();
    const { transport: baseTransport, control } = createInMemoryTransport({
      agentHandler(ctx) {
        if (ctx.request.cli === "claude") {
          return;
        }
        if (ctx.request.cli === "codex") {
          ctx.setState("working");
          return;
        }
        ctx.setReply("wrong-token");
        ctx.setState("done");
      },
    });
    const transport: HerdrPatmatTransport = {
      ...baseTransport,
      withAgent(req, run, opts) {
        return baseTransport.withAgent(req, run, {
          ...opts,
          onReclaim: async (result) => {
            cleanedUp.push(req.fullName);
            await opts?.onReclaim?.(result);
          },
        });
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
      branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      transport,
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
    assert.equal(control.getRoster().length, 0);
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

    const { transport, control } = createInMemoryTransport({
      agentHandler: replyToPreflightPing,
    });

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
      branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      transport,
    });

    assert.equal(report.status, "ready");
    const probeRequests = control.getSpawnedRequests();
    assert.ok(
      probeRequests.some(
        (req) =>
          req.cli === "codex" &&
          JSON.stringify(req.args) ===
            JSON.stringify(["--parent-auto", "--reasoning-effort", "xhigh"]),
      ),
    );
    assert.ok(
      probeRequests.some(
        (req) =>
          req.cli === "gemini" &&
          JSON.stringify(req.args) ===
            JSON.stringify(["--yolo", "--thinking-budget", "medium"]),
      ),
    );
    assert.ok(
      probeRequests.some(
        (req) =>
          req.cli === "codex" &&
          JSON.stringify(req.args) === JSON.stringify(["--custom-afk"]),
      ),
    );
    assert.ok(
      probeRequests.some(
        (req) =>
          req.cli === "claude" &&
          JSON.stringify(req.args) ===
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

  it("isolates single-CLI throws, rejections, and timeouts across spawn, ask, wait, and reclaim so sibling CLIs still complete", async () => {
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
      branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
    };

    type ProbeFault =
      | "spawn_throw"
      | "spawn_reject"
      | "spawn_hang"
      | "ask_timeout"
      | "ask_reject_non_error"
      | "ack_reject"
      | "reply_reject"
      | "cleanup_failed_redacted"
      | "cleanup_reject"
      | "cleanup_hang";

    function makeFaultyClaudeTransport(
      fault: ProbeFault,
      cleanedUpClis: string[],
    ): HerdrPatmatTransport {
      const claudePanes = new Set<string>();
      const { transport: base, control } = createInMemoryTransport({
        onSpawn(ctx) {
          if (ctx.request.cli === "claude") {
            claudePanes.add(ctx.handle.paneId);
          }
        },
        agentHandler: replyToPreflightPing,
      });
      if (fault === "spawn_hang") {
        control.setSpawnBehavior((req) =>
          req.cli === "claude" ? { mode: "delay", delayMs: 80 } : { mode: "ok" },
        );
      }
      if (fault === "cleanup_failed_redacted") {
        control.setDismissBehavior((target) =>
          target.fullName.includes("-claude")
            ? { ok: false, timedOut: false, message: "dismiss refused" }
            : { ok: true },
        );
        control.setPaneCloseBehavior((paneId) =>
          claudePanes.has(paneId)
            ? {
                ok: false,
                timedOut: false,
                message:
                  "cleanup pane already gone at /Users/alice/private-repo with GH_TOKEN=ghp_cleanupsecret1234",
              }
            : { ok: true },
        );
      }
      if (fault === "cleanup_reject") {
        control.setDismissBehavior((target) =>
          target.fullName.includes("-claude")
            ? { ok: false, timedOut: false, message: "dismiss refused" }
            : { ok: true },
        );
        control.setPaneCloseBehavior((paneId) =>
          claudePanes.has(paneId)
            ? Promise.reject(new Error("async cleanup failure"))
            : { ok: true },
        );
      }
      if (fault === "cleanup_hang") {
        control.setDismissBehavior(async (target) => {
          if (target.fullName.includes("-claude")) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 90);
            });
          }
          return { ok: true };
        });
      }

      return {
        ...base,
        withAgent(req, run, opts) {
          if (req.cli === "claude" && fault === "spawn_throw") {
            throw new Error("claude binary crashed during spawn");
          }
          if (req.cli === "claude" && fault === "spawn_reject") {
            return Promise.reject(new Error("claude async spawn failure"));
          }
          return base.withAgent(
            req,
            (session) => {
              const wrappedSession: AgentSession = {
                ...session,
                ask(askReq) {
                  if (req.cli === "claude" && fault === "ask_timeout") {
                    return Promise.resolve({
                      ok: false,
                      timedOut: true,
                      message: "ask timed out after 30ms",
                    });
                  }
                  if (req.cli === "claude" && fault === "ask_reject_non_error") {
                    return Promise.reject("raw string ping rejection");
                  }
                  return session.ask(askReq);
                },
                wait(waitOpts) {
                  if (
                    req.cli === "claude" &&
                    fault === "ack_reject" &&
                    waitOpts.until === "active"
                  ) {
                    return Promise.reject(new Error("herdr socket closed during ACK"));
                  }
                  if (
                    req.cli === "claude" &&
                    fault === "reply_reject" &&
                    waitOpts.until === "settled"
                  ) {
                    return Promise.reject(new Error("herdr socket closed during reply"));
                  }
                  return session.wait(waitOpts);
                },
              };
              return run(wrappedSession);
            },
            {
              ...opts,
              onReclaim: async (result) => {
                cleanedUpClis.push(req.fullName);
                await opts?.onReclaim?.(result);
              },
            },
          );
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
        expectedReasonPattern: /timed out after 30ms/i,
      },
      {
        fault: "ask_timeout",
        expectedClaudeStatus: "timeout_ack",
        expectedReportStatus: "degraded",
        expectClaudeCleanup: true,
        expectedReasonPattern: /timed out|30ms/i,
      },
      {
        fault: "ask_reject_non_error",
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
        expectedReasonPattern: /herdr socket closed during ACK/,
      },
      {
        fault: "reply_reject",
        expectedClaudeStatus: "spawn_failed",
        expectedReportStatus: "degraded",
        expectClaudeCleanup: true,
        expectedReasonPattern: /herdr socket closed during reply/,
      },
      {
        fault: "cleanup_failed_redacted",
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
        transport: makeFaultyClaudeTransport(testCase.fault, cleanedUp),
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
      if (testCase.fault !== "spawn_hang") {
        assert.equal(
          cleanedUp.length,
          testCase.expectClaudeCleanup ? 5 : 4,
          `Unexpected cleanup call count for ${testCase.fault}`,
        );
      }
      if (testCase.fault === "spawn_hang" || testCase.fault === "cleanup_hang") {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 100);
        });
      }
    }
  });

  it("cleans up a late-resolved spawn agent in the background after ackTimeoutMs expires without unhandled rejections", async () => {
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
      branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
    };

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    async function waitWithTimeout<T>(
      promise: Promise<T>,
      fallback: T,
      timeoutMs = 500,
    ): Promise<T> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<T>((resolve) => {
            timer = setTimeout(() => resolve(fallback), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    async function runDeferredClaudeSpawn(
      configureControl?: (
        control: ReturnType<typeof createInMemoryTransport>["control"],
      ) => void,
    ): Promise<{
      readonly report: Awaited<ReturnType<typeof runPreflight>>;
      readonly control: ReturnType<typeof createInMemoryTransport>["control"];
      readonly reclaimedTargets: string[];
      readonly onLateReclaim: Promise<{ readonly fullName: string; readonly result: ReclaimResult }>;
      readonly resolveLateSpawn: (decision: { readonly mode: "ok" } | { readonly mode: "fail_step1"; readonly message: string }) => void;
    }> {
      let resolveLateSpawn:
        | ((decision: { readonly mode: "ok" } | { readonly mode: "fail_step1"; readonly message: string }) => void)
        | undefined;
      let resolveLateReclaim:
        | ((entry: { readonly fullName: string; readonly result: ReclaimResult }) => void)
        | undefined;
      const onLateReclaim = new Promise<{
        readonly fullName: string;
        readonly result: ReclaimResult;
      }>((resolve) => {
        resolveLateReclaim = resolve;
      });
      const reclaimedTargets: string[] = [];
      const { transport: base, control } = createInMemoryTransport({
        agentHandler: replyToPreflightPing,
      });
      control.setSpawnBehavior((req) => {
        if (req.cli === "claude") {
          return new Promise((resolve) => {
            resolveLateSpawn = resolve;
          });
        }
        return { mode: "ok" };
      });
      configureControl?.(control);

      const transport: HerdrPatmatTransport = {
        ...base,
        withAgent(req, run, opts) {
          return base.withAgent(req, run, {
            ...opts,
            onReclaim: async (result) => {
              reclaimedTargets.push(req.fullName);
              if (req.cli === "claude") {
                resolveLateReclaim?.({ fullName: req.fullName, result });
              }
              await opts?.onReclaim?.(result);
            },
          });
        },
      };

      const report = await runPreflight({
        ...basePreflightInputs,
        transport,
      });
      assert.ok(resolveLateSpawn !== undefined);
      return { report, control, reclaimedTargets, onLateReclaim, resolveLateSpawn };
    }

    try {
      // 1. Late spawn completion triggers bounded background reclaim
      const lateSuccess = await runDeferredClaudeSpawn();

      assert.equal(lateSuccess.report.status, "degraded");
      const claudeProbe = lateSuccess.report.cliProbes.find(
        (p) => p.cli === "claude",
      );
      assert.equal(claudeProbe?.status, "spawn_failed");
      assert.match(claudeProbe?.reason ?? "", /timed out after 30ms/i);
      assert.equal(lateSuccess.reclaimedTargets.length, 4);

      lateSuccess.resolveLateSpawn({ mode: "ok" });
      const lateReclaim = await waitWithTimeout(
        lateSuccess.onLateReclaim,
        undefined,
      );
      assert.equal(lateReclaim?.result.ok, true);
      assert.equal(lateSuccess.control.getRoster().length, 0);
      assert.equal(lateSuccess.control.getOpenPanes().length, 0);

      // 2. Late reclaim failure is absorbed without crashing or emitting unhandledRejection
      const lateFailing = await runDeferredClaudeSpawn((control) => {
        control.setDismissBehavior((target) =>
          target.fullName.includes("-claude")
            ? { ok: false, timedOut: false, message: "dismiss refused" }
            : { ok: true },
        );
        control.setPaneCloseBehavior(() =>
          Promise.reject(new Error("late cleanup socket closed")),
        );
      });

      lateFailing.resolveLateSpawn({ mode: "ok" });
      const failedLateReclaim = await waitWithTimeout(
        lateFailing.onLateReclaim,
        undefined,
      );
      assert.equal(failedLateReclaim?.result.ok, false);

      // 3. Late failed spawn does not trigger reclaim
      const lateError = await runDeferredClaudeSpawn();
      lateError.resolveLateSpawn({
        mode: "fail_step1",
        message: "spawn eventually failed",
      });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 30);
      });
      assert.equal(lateError.reclaimedTargets.length, 4);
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
            branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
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
    branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
    credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
    skillProbe: makeAllSkillsPresentProbe(),
    worktreeParentProbe: makeHealthyWorktreeParentProbe(),
    transport: makeReadyPreflightTransport(),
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
      branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      transport: makeReadyPreflightTransport(),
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
      branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
      credentialProbe: createEnvCredentialProbe({}),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      transport: makeReadyPreflightTransport(),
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
          status: "protected",
          policy: {
            requiredApprovals: 1,
            allowSquashMerge: false,
          },
        }),
      },
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      transport: makeReadyPreflightTransport(),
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
          branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
          credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
          skillProbe: createFsSkillProbe([skillDir]),
          worktreeParentProbe: createFsWorktreeParentProbe([tempBase]),
          transport: makeReadyPreflightTransport(),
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

      const { transport: edgeTransport, control: edgeControl } =
        createInMemoryTransport({
          onSpawn(ctx) {
            if (ctx.request.cli === "grok") {
              ctx.setState("blocked");
              ctx.appendOutput("Trust this directory before continuing?");
            }
          },
          agentHandler(ctx) {
            if (ctx.request.cli === "claude" || ctx.request.cli === "grok") {
              return;
            }
            replyToPreflightPing(ctx);
          },
        });
      edgeControl.setSpawnBehavior((req) =>
        req.cli === "codex"
          ? { mode: "fail_step1", message: "binary crashed on startup" }
          : { mode: "ok" },
      );

      const edgeReport = await runPreflight({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        config: inheritConfig,
        parentSession: { cli: "agy", model: "gemini-2.5-pro" },
        worktreeParentDir: tempBase,
        timeouts: { ackTimeoutMs: 100, replyTimeoutMs: 100 },
        requiredSkills: ["minimal-skill"],
        repoProbe: {
          inspectRemote: () => ({
            ok: true,
            isEmpty: false,
            branches: ["main"],
            baseBranchSha: "2".repeat(40),
          }),
        },
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
        skillProbe: { check: () => ({ found: true }) },
        worktreeParentProbe: createFsWorktreeParentProbe([tempBase]),
        transport: edgeTransport,
      });

      assert.equal(edgeReport.verifiedSkills[0]?.version, "unversioned");
      assert.equal(edgeReport.verifiedSkills[0]?.path, undefined);
      const seenRequests = edgeControl.getSpawnedRequests();
      const agyReq = seenRequests.find((r) => r.cli === "agy");
      assert.ok(agyReq !== undefined);
      assert.equal(agyReq.model, "gemini-2.5-pro");
      assert.deepEqual(agyReq.args, [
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

  it("isolates a single CLI ask error during Preflight instead of aborting remaining probes", async () => {
    const cleanedUp: string[] = [];
    const { transport: base, control } = createInMemoryTransport({
      agentHandler: replyToPreflightPing,
    });
    const transport: HerdrPatmatTransport = {
      ...base,
      withAgent(req, run, opts) {
        return base.withAgent(
          req,
          (session) =>
            run({
              ...session,
              ask(askReq) {
                if (req.cli === "claude") {
                  throw new Error(
                    `patmat ask failed for preflight probe "${req.fullName}": peer closed`,
                  );
                }
                return session.ask(askReq);
              },
            }),
          {
            ...opts,
            onReclaim: async (result) => {
              cleanedUp.push(req.cli);
              await opts?.onReclaim?.(result);
            },
          },
        );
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
      branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
      credentialProbe: createEnvCredentialProbe({ GH_TOKEN: "ghp_ok" }),
      skillProbe: makeAllSkillsPresentProbe(),
      worktreeParentProbe: makeHealthyWorktreeParentProbe(),
      transport,
    });

    assert.equal(report.status, "degraded");
    const claudeProbe = report.cliProbes.find((p) => p.cli === "claude");
    const codexProbe = report.cliProbes.find((p) => p.cli === "codex");
    assert.equal(claudeProbe?.status, "spawn_failed");
    assert.match(claudeProbe?.reason ?? "", /patmat ask failed/);
    assert.equal(codexProbe?.status, "ready");
    assert.equal(cleanedUp.includes("claude"), true);
    assert.equal(cleanedUp.includes("codex"), true);
    assert.equal(report.blockedRoles.length, 0);
    assert.equal(control.getRoster().length, 0);
  });
});
