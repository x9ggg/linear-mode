import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { BranchProtectionPort } from "../src/adapters/github.ts";
import type {
  LiveCommandResult,
  LiveCommandRunner,
} from "../src/adapters/live/runner.ts";
import { runCli } from "../src/cli.ts";
import { DEFAULT_RED_LINE_POLICY, resolveModelTier } from "../src/config/config.ts";
import type { LinearModeConfig } from "../src/domain/types.ts";
import {
  DEFAULT_REQUIRED_SKILLS,
  runPreflight,
  type RunPreflightOptions,
} from "../src/preflight/probe.ts";
import {
  DispatchValidationError,
  resolveCapabilityMatrixFromContext,
} from "../src/dispatch/role-dispatch.ts";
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

const UNPROTECTED_BRANCH_PROBE: BranchProtectionPort = {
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

function writeSkillFile(
  skillsRoot: string,
  skillName: string,
  content: string,
): string {
  const dir = join(skillsRoot, skillName);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, "SKILL.md");
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

function populateRequiredSkills(
  skillsRoot: string,
  skills: readonly string[] = DEFAULT_REQUIRED_SKILLS,
  versionPrefix = "1.0.0",
): void {
  for (const skill of skills) {
    writeSkillFile(
      skillsRoot,
      skill,
      `---\nname: ${skill}\nversion: ${versionPrefix}-${skill}\n---\n# ${skill}\n`,
    );
  }
}

interface PreflightFixture {
  readonly repo: ReturnType<typeof createTempGitRepo>;
  readonly baseDir: string;
  readonly worktreeParentDir: string;
  readonly skillsDir: string;
  readonly emptyHome: string;
  readonly defaultEnv: Readonly<Record<string, string | undefined>>;
  options(overrides?: Partial<RunPreflightOptions>): RunPreflightOptions;
  cleanup(): void;
}

function createPreflightFixture(
  options: { readonly emptyRepo?: boolean } = {},
): PreflightFixture {
  const repo = createTempGitRepo({
    defaultBranch: "main",
    ...(options.emptyRepo !== undefined ? { empty: options.emptyRepo } : {}),
  });
  const baseDir = mkdtempSync(join(tmpdir(), "linear-mode-preflight-fx-"));
  const worktreeParentDir = join(baseDir, "worktrees");
  const skillsDir = join(baseDir, "skills");
  const emptyHome = join(baseDir, "home");
  mkdirSync(worktreeParentDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(emptyHome, { recursive: true });
  populateRequiredSkills(skillsDir);
  const defaultEnv: Readonly<Record<string, string | undefined>> = {
    GH_TOKEN: "ghp_redacted_test",
    HOME: emptyHome,
  };
  return {
    repo,
    baseDir,
    worktreeParentDir,
    skillsDir,
    emptyHome,
    defaultEnv,
    options(overrides: Partial<RunPreflightOptions> = {}): RunPreflightOptions {
      return {
        repoId: "x9ggg/linear-mode",
        repoDir: repo.workDir,
        baseBranch: "main",
        config: makeValidConfig(),
        worktreeParentDir,
        trustedWorktreeParents: [worktreeParentDir],
        extraSkillDirs: [skillsDir],
        env: defaultEnv,
        timeouts: { ackTimeoutMs: 250, replyTimeoutMs: 500 },
        branchProtectionProbe: UNPROTECTED_BRANCH_PROBE,
        transport: makeReadyPreflightTransport(),
        ...overrides,
      };
    },
    cleanup() {
      repo.cleanup();
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

async function withPreflightFixture<T>(
  fn: (fx: PreflightFixture) => Promise<T>,
  options: { readonly emptyRepo?: boolean } = {},
): Promise<T> {
  const fx = createPreflightFixture(options);
  try {
    return await fn(fx);
  } finally {
    fx.cleanup();
  }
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
    await withPreflightFixture(async (fx) => {
      const expectedSha = fx.repo.headSha();
      assert.ok(expectedSha !== null);
      const refsBefore = readGitRefsSnapshot(fx.repo.originDir);

      const gh = createFakeGh();
      gh.setBranchProtection("main", {
        requiredApprovals: 0,
        allowSquashMerge: true,
        requireMergeQueue: false,
        requiredChecks: ["ci/test"],
      });

      const report = await runPreflight(
        fx.options({
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
          branchProtectionProbe: gh.remote,
        }),
      );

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
        join(fx.skillsDir, "grill-with-docs", "SKILL.md"),
      );
      assert.equal(readGitRefsSnapshot(fx.repo.originDir), refsBefore);
      assert.equal(gh.listIssues({ state: "all" }).length, 0);
      assert.equal(gh.viewPr(1), undefined);
    });
  });

  it("blocks on an empty remote repository without creating commits or remote refs", async () => {
    await withPreflightFixture(
      async (fx) => {
        const report = await runPreflight(
          fx.options({
            repoId: "x9ggg/empty-repo",
            timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
          }),
        );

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
        assert.equal(fx.repo.headSha(), null);
      },
      { emptyRepo: true },
    );
  });

  it("blocks when target base branch is missing or remote is unreachable or SHA is invalid", async () => {
    await withPreflightFixture(async (fx) => {
      const missingBranchReport = await runPreflight(
        fx.options({
          baseBranch: "release",
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        }),
      );

      assert.equal(missingBranchReport.status, "blocked");
      assert.equal(missingBranchReport.canRunCandidatePrOnly, false);
      assert.ok(
        missingBranchReport.findings.some((f) => f.code === "missing_base_branch"),
      );

      const unreachableReport = await runPreflight(
        fx.options({
          remoteName: "nonexistent-remote",
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        }),
      );

      assert.equal(unreachableReport.status, "blocked");
      assert.ok(
        unreachableReport.findings.some((f) => f.code === "remote_unreachable"),
      );

      const sha256Base = mkdtempSync(join(tmpdir(), "linear-mode-sha256-"));
      try {
        const sha256Origin = join(sha256Base, "origin.git");
        const sha256Work = join(sha256Base, "work");
        execFileSync("git", ["init", "--bare", "--object-format=sha256", sha256Origin], {
          stdio: "pipe",
        });
        execFileSync("git", ["init", "--object-format=sha256", "-b", "main", sha256Work], {
          stdio: "pipe",
        });
        execFileSync("git", ["-C", sha256Work, "config", "user.email", "test@linear-mode.local"], {
          stdio: "pipe",
        });
        execFileSync("git", ["-C", sha256Work, "config", "user.name", "Test"], {
          stdio: "pipe",
        });
        execFileSync("git", ["-C", sha256Work, "commit", "--allow-empty", "-m", "init"], {
          stdio: "pipe",
        });
        execFileSync("git", ["-C", sha256Work, "remote", "add", "origin", sha256Origin], {
          stdio: "pipe",
        });
        execFileSync("git", ["-C", sha256Work, "push", "origin", "main"], {
          stdio: "pipe",
        });

        const badShaReport = await runPreflight(
          fx.options({
            repoDir: sha256Work,
            timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
          }),
        );

        assert.equal(badShaReport.status, "blocked");
        assert.ok(badShaReport.findings.some((f) => f.code === "invalid_base_sha"));
      } finally {
        rmSync(sha256Base, { recursive: true, force: true });
      }
    });
  });

  it("reports actionable blocking findings when branch protection requires external human approvals or disables squash merge", async () => {
    await withPreflightFixture(async (fx) => {
      const gh = createFakeGh();
      gh.setBranchProtection("main", {
        requiredApprovals: 1,
        allowSquashMerge: false,
        requireMergeQueue: false,
        requiredChecks: ["ci/test"],
      });

      const report = await runPreflight(
        fx.options({
          repoId: "x9ggg/protected-repo",
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
          branchProtectionProbe: gh.remote,
        }),
      );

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
      const singleDegraded = await runPreflight(
        fx.options({
          repoId: "x9ggg/protected-repo",
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
          branchProtectionProbe: {
            getBranchProtection: () => ({
              status: "protected",
              policy: {
                requiredApprovals: 0,
                allowSquashMerge: false,
              },
            }),
          },
        }),
      );
      assert.equal(singleDegraded.findings.length, 1);
      assert.equal(singleDegraded.status, "degraded");
      assert.equal(singleDegraded.canRunFullAuto, false);
      assert.equal(singleDegraded.canRunCandidatePrOnly, true);
    });
  });

  it("allows required approvals when a dedicated approval bot is configured", async () => {
    await withPreflightFixture(async (fx) => {
      const report = await runPreflight(
        fx.options({
          repoId: "x9ggg/bot-approved-repo",
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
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
        }),
      );

      assert.equal(report.status, "ready");
      assert.equal(report.canRunFullAuto, true);
      assert.equal(report.findings.length, 0);
    });
  });
});

describe("Preflight probe — credentials, composed skills, and pre-trusted worktree parent", () => {
  it("blocks when required credentials are missing and never leaks present secret values", async () => {
    await withPreflightFixture(async (fx) => {
      const secretValue = "ghp_super_secret_token_999";
      const report = await runPreflight(
        fx.options({
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
          requiredCredentials: ["GH_TOKEN", "OPENAI_API_KEY"],
          env: {
            GH_TOKEN: secretValue,
            OPENAI_API_KEY: "   ",
            HOME: fx.emptyHome,
          },
        }),
      );

      assert.equal(report.status, "blocked");
      assert.equal(report.canRunCandidatePrOnly, false);
      const credFindings = report.findings.filter(
        (f) => f.code === "missing_credential",
      );
      assert.equal(credFindings.length, 1);
      assert.equal(credFindings[0]?.subject, "OPENAI_API_KEY");
      assert.equal(JSON.stringify(report).includes(secretValue), false);
    });
  });

  it("satisfies GH_TOKEN via GITHUB_TOKEN env or read-only gh auth fallback without leaking raw tokens or mutating remote state", async () => {
    await withPreflightFixture(async (fx) => {
      const cmdOk = (stdout: string): LiveCommandResult => ({
        ok: true,
        exitCode: 0,
        stdout,
        stderr: "",
        timedOut: false,
      });
      const cmdFail = (
        stderr: string,
        extra: { readonly timedOut?: boolean; readonly errorCode?: string } = {},
      ): LiveCommandResult => ({
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr,
        timedOut: extra.timedOut ?? false,
        ...(extra.errorCode !== undefined ? { errorCode: extra.errorCode } : {}),
      });

      // 1. env.GITHUB_TOKEN satisfies GH_TOKEN without spawning gh
      const githubTokenSecret = "github_pat_env_only_secret_12345";
      const envCalls: string[] = [];
      const envRunner: LiveCommandRunner = (cmd, args) => {
        envCalls.push(`${cmd} ${args.join(" ")}`);
        return cmdFail("should not run");
      };
      const githubTokenReport = await runPreflight(
        fx.options({
          env: { GITHUB_TOKEN: githubTokenSecret, HOME: fx.emptyHome },
          commandRunner: envRunner,
        }),
      );
      assert.equal(githubTokenReport.status, "ready");
      assert.equal(githubTokenReport.remoteWritesExecuted, 0);
      assert.deepEqual(envCalls, []);
      assert.equal(JSON.stringify(githubTokenReport).includes(githubTokenSecret), false);

      // 2. Missing GH_TOKEN & GITHUB_TOKEN falls back to read-only `gh auth token` (caches across duplicate GH names & never leaks stdout)
      const keychainSecret = "gho_keychain_secret_987654321";
      const recordedTokenCalls: { readonly cmd: string; readonly args: readonly string[] }[] = [];
      const tokenRunner: LiveCommandRunner = (cmd, args) => {
        recordedTokenCalls.push({ cmd, args: [...args] });
        if (cmd === "gh" && args[0] === "auth" && args[1] === "token") {
          return cmdOk(`${keychainSecret}\n`);
        }
        return cmdFail("unexpected call");
      };
      const tokenFallbackReport = await runPreflight(
        fx.options({
          requiredCredentials: ["GH_TOKEN", "GITHUB_TOKEN"],
          env: { HOME: fx.emptyHome },
          commandRunner: tokenRunner,
        }),
      );
      assert.equal(tokenFallbackReport.status, "ready");
      assert.equal(tokenFallbackReport.remoteWritesExecuted, 0);
      assert.equal(recordedTokenCalls.length, 1);
      assert.deepEqual(recordedTokenCalls[0], {
        cmd: "gh",
        args: ["auth", "token"],
      });
      assert.equal(
        JSON.stringify(tokenFallbackReport).includes(keychainSecret),
        false,
      );

      // 3. When `gh auth token` returns empty/error (non-ENOENT), falls back to read-only `gh auth status`
      const statusCalls: string[] = [];
      const statusFallbackRunner: LiveCommandRunner = (cmd, args) => {
        statusCalls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "gh" && args[0] === "auth" && args[1] === "token") {
          return cmdOk("   \n");
        }
        if (cmd === "gh" && args[0] === "auth" && args[1] === "status") {
          return cmdOk("Logged in to github.com account octocat\n");
        }
        return cmdFail("unexpected call");
      };
      const statusFallbackReport = await runPreflight(
        fx.options({
          env: { HOME: fx.emptyHome },
          commandRunner: statusFallbackRunner,
        }),
      );
      assert.equal(statusFallbackReport.status, "ready");
      assert.deepEqual(statusCalls, ["gh auth token", "gh auth status"]);

      // 4. Both `gh auth token` and `gh auth status` fail -> blocking missing_credential with actionable remediation
      const unauthCalls: string[] = [];
      const unauthRunner: LiveCommandRunner = (cmd, args) => {
        unauthCalls.push(`${cmd} ${args.join(" ")}`);
        return cmdFail("You are not logged into any GitHub hosts");
      };
      const unauthReport = await runPreflight(
        fx.options({
          env: { HOME: fx.emptyHome },
          commandRunner: unauthRunner,
        }),
      );
      assert.equal(unauthReport.status, "blocked");
      assert.deepEqual(unauthCalls, ["gh auth token", "gh auth status"]);
      const ghMissing = unauthReport.findings.find(
        (f) => f.code === "missing_credential",
      );
      assert.equal(ghMissing?.subject, "GH_TOKEN");
      assert.match(ghMissing?.remediation ?? "", /GH_TOKEN/);
      assert.match(ghMissing?.remediation ?? "", /GITHUB_TOKEN/);
      assert.match(ghMissing?.remediation ?? "", /gh auth login/);

      // 5. ENOENT or timeout or runner throw fails closed immediately without a redundant `gh auth status` call
      for (const failureMode of ["enoent", "timeout", "throw"] as const) {
        const calls: string[] = [];
        const runner: LiveCommandRunner = (cmd, args) => {
          calls.push(`${cmd} ${args.join(" ")}`);
          if (failureMode === "throw") {
            throw new Error("gh spawn crash with gho_leaked_secret_000");
          }
          if (failureMode === "enoent") {
            return cmdFail("spawnSync gh ENOENT", { errorCode: "ENOENT" });
          }
          return cmdFail("timed out", { timedOut: true, errorCode: "ETIMEDOUT" });
        };
        const report = await runPreflight(
          fx.options({
            env: { HOME: fx.emptyHome },
            commandRunner: runner,
          }),
        );
        assert.equal(report.status, "blocked");
        assert.deepEqual(calls, ["gh auth token"]);
        assert.equal(JSON.stringify(report).includes("gho_leaked_secret_000"), false);
      }

      // 5b. Invalid ackTimeoutMs still uses bounded default timeout for gh auth probe (never throws RangeError)
      const observedTimeouts: (number | undefined)[] = [];
      const badTimeoutReport = await runPreflight(
        fx.options({
          timeouts: { ackTimeoutMs: 0, replyTimeoutMs: 500 },
          env: { HOME: fx.emptyHome },
          commandRunner: (cmd, args, opts) => {
            observedTimeouts.push(opts?.timeoutMs);
            if (cmd === "gh" && args[0] === "auth" && args[1] === "token") {
              return cmdOk("gho_valid_on_bad_timeout\n");
            }
            return cmdFail("unexpected");
          },
        }),
      );
      assert.equal(badTimeoutReport.status, "blocked");
      assert.ok(badTimeoutReport.findings.some((f) => f.code === "invalid_timeout"));
      assert.equal(
        badTimeoutReport.findings.some((f) => f.code === "missing_credential"),
        false,
      );
      assert.equal(observedTimeouts.length, 1);
      assert.ok(
        typeof observedTimeouts[0] === "number" && observedTimeouts[0] > 0,
      );

      // 6. CLI `preflight` wires `io.liveCommandRunner` into `runPreflight({ commandRunner })`
      const cliConfigPath = join(fx.baseDir, "cli-gh-auth-config.json");
      writeFileSync(cliConfigPath, JSON.stringify(makeValidConfig(), null, 2), "utf8");
      const cliGhCalls: string[] = [];
      let cliStdout = "";
      const cliRes = await runCli(
        [
          "preflight",
          "--repo-dir",
          fx.repo.workDir,
          "--repo-id",
          "x9ggg/linear-mode",
          "--config",
          cliConfigPath,
          "--worktree-parent",
          fx.worktreeParentDir,
          "--trusted-parent",
          fx.worktreeParentDir,
          "--skills-dir",
          fx.skillsDir,
          "--json",
        ],
        {
          cwd: fx.baseDir,
          env: { HOME: fx.emptyHome },
          stdout: (chunk) => {
            cliStdout += chunk;
          },
          stderr: () => {},
          transport: makeReadyPreflightTransport(),
          githubRemote: createFakeGh().remote,
          liveCommandRunner: (cmd, args) => {
            cliGhCalls.push(`${cmd} ${args.join(" ")}`);
            if (cmd === "gh" && args[0] === "auth" && args[1] === "token") {
              return cmdOk("gho_cli_wired_secret_42\n");
            }
            return cmdFail(`unexpected: ${cmd} ${args.join(" ")}`);
          },
        },
      );
      assert.equal(cliRes.exitCode, 0);
      assert.deepEqual(cliGhCalls, ["gh auth token"]);
      assert.equal(cliStdout.includes("gho_cli_wired_secret_42"), false);
      const cliReport: unknown = JSON.parse(cliStdout);
      assert.ok(typeof cliReport === "object" && cliReport !== null);
      assert.equal(Reflect.get(cliReport, "status"), "ready");
    });
  });

  it("blocks when any required composed skill is missing and discovers skills across extraSkillDirs, env, repoDir, HOME, and EACCES/EISDIR", async () => {
    await withPreflightFixture(async (fx) => {
      const partialSkillsDir = join(fx.baseDir, "partial-skills");
      populateRequiredSkills(
        partialSkillsDir,
        ["grill-with-docs", "to-spec", "tdd", "ub-mode", "handoff"],
        "2.1.0",
      );

      const missingReport = await runPreflight(
        fx.options({
          extraSkillDirs: [partialSkillsDir],
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        }),
      );

      assert.equal(missingReport.status, "blocked");
      const missingSkillFinding = missingReport.findings.find(
        (f) => f.code === "missing_skill",
      );
      assert.ok(missingSkillFinding !== undefined);
      assert.equal(missingSkillFinding.subject, "pat-mat");
      assert.equal(missingReport.verifiedSkills.length, 5);
      assert.equal(missingReport.verifiedSkills[0]?.version, "2.1.0-grill-with-docs");

      const customSkillReport = await runPreflight(
        fx.options({
          extraSkillDirs: [partialSkillsDir],
          requiredSkills: ["tdd", "ub-mode"],
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        }),
      );

      assert.equal(customSkillReport.status, "ready");
      assert.deepEqual(
        customSkillReport.verifiedSkills.map((s) => s.name),
        ["tdd", "ub-mode"],
      );

      // Search order: env.LINEAR_MODE_SKILLS_DIRS + repoDir/skills + env.HOME (.agents, .gemini, .claude)
      const homeScoped = join(fx.baseDir, "home-scoped");
      const envDir = join(fx.baseDir, "env-skills");
      writeSkillFile(envDir, "grill-with-docs", "---\nversion: env-1.0\n---\n");
      writeSkillFile(join(fx.repo.workDir, "skills"), "to-spec", "---\nversion: repo-1.0\n---\n");
      writeSkillFile(join(homeScoped, ".agents", "skills"), "tdd", "---\nversion: agents-1.0\n---\n");
      writeSkillFile(join(homeScoped, ".gemini", "config", "skills"), "ub-mode", "---\nversion: gemini-1.0\n---\n");
      writeSkillFile(join(homeScoped, ".claude", "skills"), "handoff", "---\nversion: claude-1.0\n---\n");
      writeSkillFile(envDir, "pat-mat", "# un-frontmattered skill\n");

      const multiSearchReport = await runPreflight(
        fx.options({
          extraSkillDirs: [],
          env: {
            GH_TOKEN: "ghp_ok",
            HOME: homeScoped,
            LINEAR_MODE_SKILLS_DIRS: envDir,
          },
        }),
      );
      assert.equal(multiSearchReport.status, "ready");
      const patMat = multiSearchReport.verifiedSkills.find((s) => s.name === "pat-mat");
      assert.match(patMat?.version ?? "", /^sha256:[0-9a-f]{12}$/);
      assert.equal(patMat?.path, join(envDir, "pat-mat", "SKILL.md"));

      // EACCES tolerance skips unreadable earlier dir and resolves from fallback dir; EISDIR propagates
      const unreadableDir = join(fx.baseDir, "unreadable-skills");
      const unreadableFile = writeSkillFile(
        unreadableDir,
        "tdd",
        "---\nversion: unreadable\n---\n",
      );
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        chmodSync(unreadableFile, 0o000);
        try {
          const fallbackReport = await runPreflight(
            fx.options({
              extraSkillDirs: [unreadableDir, fx.skillsDir],
              requiredSkills: ["tdd"],
            }),
          );
          assert.equal(fallbackReport.status, "ready");
          assert.equal(fallbackReport.verifiedSkills[0]?.version, "1.0.0-tdd");
        } finally {
          chmodSync(unreadableFile, 0o600);
        }
      }

      const eisdirDir = join(fx.baseDir, "eisdir-skills");
      mkdirSync(join(eisdirDir, "tdd", "SKILL.md"), { recursive: true });
      await assert.rejects(
        () =>
          runPreflight(
            fx.options({
              extraSkillDirs: [eisdirDir],
              requiredSkills: ["tdd"],
            }),
          ),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          "code" in err &&
          err.code === "EISDIR",
      );
    });
  });

  it("blocks on invalid, missing, file, root, or untrusted worktree parent directories without expanding trust", async () => {
    await withPreflightFixture(async (fx) => {
      const trustedDir = join(fx.baseDir, "trusted");
      const untrustedDir = join(fx.baseDir, "untrusted");
      const filePath = join(fx.baseDir, "not-a-dir");
      mkdirSync(trustedDir, { recursive: true });
      mkdirSync(untrustedDir, { recursive: true });
      writeFileSync(filePath, "hello", "utf8");

      const { transport: countingTransport, control: countingControl } =
        createInMemoryTransport({
          agentHandler: replyToPreflightPing,
        });

      const relativeReport = await runPreflight(
        fx.options({
          worktreeParentDir: "relative/worktrees",
          trustedWorktreeParents: [trustedDir],
          transport: countingTransport,
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        }),
      );
      assert.equal(relativeReport.status, "blocked");
      assert.ok(
        relativeReport.findings.some((f) => f.code === "worktree_parent_invalid"),
      );

      const rootReport = await runPreflight(
        fx.options({
          worktreeParentDir: "/",
          trustedWorktreeParents: [trustedDir],
          transport: countingTransport,
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        }),
      );
      assert.equal(rootReport.status, "blocked");
      assert.ok(
        rootReport.findings.some((f) => f.code === "worktree_parent_invalid"),
      );

      const fileReport = await runPreflight(
        fx.options({
          worktreeParentDir: filePath,
          trustedWorktreeParents: [trustedDir],
          transport: countingTransport,
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        }),
      );
      assert.equal(fileReport.status, "blocked");
      assert.ok(
        fileReport.findings.some((f) => f.code === "worktree_parent_invalid"),
      );

      const untrustedReport = await runPreflight(
        fx.options({
          worktreeParentDir: untrustedDir,
          trustedWorktreeParents: [trustedDir],
          transport: countingTransport,
          timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 1000 },
        }),
      );
      assert.equal(untrustedReport.status, "blocked");
      assert.equal(untrustedReport.trustScopeExpanded, false);
      assert.ok(
        untrustedReport.findings.some(
          (f) => f.code === "worktree_parent_untrusted",
        ),
      );
      assert.equal(countingControl.getSpawnedRequests().length, 0);

      const trustedReport = await runPreflight(
        fx.options({
          worktreeParentDir: trustedDir,
          trustedWorktreeParents: [trustedDir],
          timeouts: { ackTimeoutMs: 100, replyTimeoutMs: 100 },
        }),
      );
      assert.equal(trustedReport.status, "ready");
    });
  });
});

describe("Preflight probe — bounded spawn->ACK->reply, trust popup blocks, and timeouts", () => {
  it("rejects zero, negative, or non-finite wait timeout bounds without spawning any probes", async () => {
    await withPreflightFixture(async (fx) => {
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
        const report = await runPreflight(
          fx.options({
            timeouts: badTimeouts,
            transport,
          }),
        );

        assert.equal(report.status, "blocked");
        assert.equal(report.canRunFullAuto, false);
        assert.equal(report.canRunCandidatePrOnly, false);
        assert.ok(report.findings.some((f) => f.code === "invalid_timeout"));
      }

      assert.equal(control.getSpawnedRequests().length, 0);
    });
  });

  it("executes bounded spawn->ACK->reply per enabled CLI/tier via createInMemoryTransport() and cleans up probe agents", async () => {
    await withPreflightFixture(async (fx) => {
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

      const report = await runPreflight(
        fx.options({
          timeouts: { ackTimeoutMs: 400, replyTimeoutMs: 800 },
          transport,
        }),
      );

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
      assert.ok(spawned.every((req) => req.cwd === fx.worktreeParentDir));
      assert.ok(observedTimeouts.every((ms) => ms > 0));
      assert.equal(report.unaffectedRoles.length, 6);
      assert.equal(report.degradedRoles.length, 0);
      assert.equal(report.blockedRoles.length, 0);
      assert.equal(control.getRoster().length, 0);
      assert.equal(control.getOpenPanes().length, 0);
    });
  });

  it("detects trust confirmation popup blocks on a single CLI without expanding trust or falsely reporting ready, and cleanly separates unaffected and degraded paths", async () => {
    await withPreflightFixture(async (fx) => {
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

      const report = await runPreflight(
        fx.options({
          timeouts: { ackTimeoutMs: 250, replyTimeoutMs: 500 },
          transport,
        }),
      );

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
  });

  it("classifies patmat ask, wait, thrown, and spawn confirmation/question/trust prompt blockers as blocked_trust_prompt with actionable remediation", async () => {
    await withPreflightFixture(async (fx) => {
      interface TrustProbeOverrides {
        readonly name: string;
        readonly paneOutput?: string;
        readonly spawnFailMessage?: string;
        readonly askResult?: {
          readonly timedOut: boolean;
          readonly message: (fullName: string) => string;
        };
        readonly askThrowMessage?: (fullName: string) => string;
        readonly ackWait?:
          | { readonly ok: false; readonly timedOut: boolean; readonly message: string }
          | { readonly ok: true; readonly state: "idle"; readonly satisfied: false };
        readonly replyWait?: {
          readonly ok: false;
          readonly timedOut: boolean;
          readonly message: string;
        };
      }

      const waitFail = (timedOut: boolean, message: string) => ({
        ok: false as const,
        state: "unknown" as const,
        satisfied: false as const,
        blocked: false as const,
        timedOut,
        message,
      });

      const makeWrappedTransport = (overrides: TrustProbeOverrides) => {
        const { transport: base, control } = createInMemoryTransport({
          onSpawn(ctx) {
            if (ctx.request.cli === "codex" && overrides.paneOutput !== undefined) {
              ctx.appendOutput(overrides.paneOutput);
            }
          },
          agentHandler: replyToPreflightPing,
        });
        if (overrides.spawnFailMessage !== undefined) {
          const message = overrides.spawnFailMessage;
          control.setSpawnBehavior((req) =>
            req.cli === "codex"
              ? { mode: "fail_step1", message }
              : { mode: "ok" },
          );
        }
        const transport: HerdrPatmatTransport = {
          ...base,
          withAgent(req, run, opts) {
            return base.withAgent(
              req,
              (session) =>
                run({
                  ...session,
                  ask(askReq) {
                    if (req.cli === "codex" && overrides.askThrowMessage !== undefined) {
                      return Promise.reject(
                        new Error(overrides.askThrowMessage(req.fullName)),
                      );
                    }
                    if (req.cli === "codex" && overrides.askResult !== undefined) {
                      return Promise.resolve({
                        ok: false,
                        timedOut: overrides.askResult.timedOut,
                        message: overrides.askResult.message(req.fullName),
                      });
                    }
                    return session.ask(askReq);
                  },
                  wait(waitOpts) {
                    if (
                      req.cli === "codex" &&
                      waitOpts.until === "active" &&
                      overrides.ackWait !== undefined
                    ) {
                      const ack = overrides.ackWait;
                      return Promise.resolve(
                        ack.ok
                          ? {
                              ok: true,
                              state: ack.state,
                              satisfied: ack.satisfied,
                              blocked: false,
                              timedOut: false,
                            }
                          : waitFail(ack.timedOut, ack.message),
                      );
                    }
                    if (
                      req.cli === "codex" &&
                      waitOpts.until === "settled" &&
                      overrides.replyWait !== undefined
                    ) {
                      return Promise.resolve(
                        waitFail(
                          overrides.replyWait.timedOut,
                          overrides.replyWait.message,
                        ),
                      );
                    }
                    return session.wait(waitOpts);
                  },
                }),
              opts,
            );
          },
        };
        return { transport, control };
      };

      const trustPane = "Do you trust this folder? [y/N]";
      const trustCases: readonly TrustProbeOverrides[] = [
        {
          name: "ask_failed_prompt",
          askResult: {
            timedOut: false,
            message: (fullName) =>
              `patmat ask failed for "${fullName}": stopped at a confirmation or question prompt (blocked)`,
          },
        },
        {
          name: "ask_failed_pane_trust",
          paneOutput: trustPane,
          askResult: {
            timedOut: false,
            message: (fullName) =>
              `patmat ask failed for "${fullName}": target blocked`,
          },
        },
        {
          name: "ask_timed_out_pane_trust",
          paneOutput: trustPane,
          askResult: {
            timedOut: true,
            message: (fullName) =>
              `patmat ask timed out for "${fullName}" after 100ms`,
          },
        },
        {
          name: "ask_timed_out_error_trust",
          askResult: {
            timedOut: true,
            message: (fullName) =>
              `patmat ask timed out for "${fullName}": stopped at a confirmation prompt`,
          },
        },
        {
          name: "ask_throw_prompt",
          askThrowMessage: (fullName) =>
            `patmat ask failed for "${fullName}": stopped at a confirmation or question prompt (blocked)`,
        },
        {
          name: "ack_wait_failed_prompt",
          ackWait: {
            ok: false,
            timedOut: false,
            message: "stopped at a confirmation prompt (blocked)",
          },
        },
        {
          name: "ack_wait_timed_out_pane_trust",
          paneOutput: trustPane,
          ackWait: {
            ok: false,
            timedOut: true,
            message: "herdr agent wait timed out after 100ms",
          },
        },
        {
          name: "ack_wait_timed_out_error_trust",
          ackWait: {
            ok: false,
            timedOut: true,
            message: "herdr agent wait timed out at trust confirmation prompt",
          },
        },
        {
          name: "ack_wait_unsatisfied_pane_trust",
          paneOutput: trustPane,
          ackWait: { ok: true, state: "idle", satisfied: false },
        },
        {
          name: "reply_wait_failed_prompt",
          replyWait: {
            ok: false,
            timedOut: false,
            message: "stopped at a question prompt (blocked)",
          },
        },
        {
          name: "reply_wait_timed_out_pane_trust",
          paneOutput: trustPane,
          replyWait: {
            ok: false,
            timedOut: true,
            message: "herdr agent wait timed out after 200ms",
          },
        },
        {
          name: "reply_wait_timed_out_error_trust",
          replyWait: {
            ok: false,
            timedOut: true,
            message: "herdr agent wait timed out at question prompt",
          },
        },
        {
          name: "spawn_failed_prompt",
          spawnFailMessage:
            "stopped at a confirmation or question prompt (blocked)",
        },
      ];

      for (const scenario of trustCases) {
        const mode = scenario.name;
        const { transport, control } = makeWrappedTransport(scenario);
        const report = await runPreflight(
          fx.options({
            timeouts: { ackTimeoutMs: 100, replyTimeoutMs: 200 },
            transport,
          }),
        );

        assert.equal(report.status, "degraded", `mode=${mode}`);
        assert.equal(report.trustScopeExpanded, false, `mode=${mode}`);
        const codexProbes = report.cliProbes.filter((p) => p.cli === "codex");
        assert.equal(codexProbes.length, 2, `mode=${mode}`);
        for (const probe of codexProbes) {
          assert.equal(
            probe.status,
            "blocked_trust_prompt",
            `Expected blocked_trust_prompt for mode=${mode}, got ${probe.status}`,
          );
          assert.equal(probe.trustScopeExpanded, false, `mode=${mode}`);
          assert.match(probe.reason, /--add-dir/);
        }
        assert.ok(
          report.cliProbes
            .filter((p) => p.cli !== "codex")
            .every((p) => p.status === "ready"),
          `Sibling CLIs must stay ready for mode=${mode}`,
        );
        const trustFindings = report.findings.filter(
          (f) =>
            f.code === "cli_capability_blocked" &&
            (f.subject ?? "").startsWith("codex:"),
        );
        assert.equal(trustFindings.length, 2, `mode=${mode}`);
        for (const finding of trustFindings) {
          assert.ok(
            finding.remediation.includes(fx.worktreeParentDir),
            `Remediation should name worktree parent for mode=${mode}: ${finding.remediation}`,
          );
          assert.match(finding.remediation, /pre-trust/i);
          assert.match(finding.remediation, /--add-dir/);
          assert.match(finding.remediation, /without expanding/i);
        }
        assert.equal(control.getRoster().length, 0, `mode=${mode}`);
      }

      // Non-trust failures and normal timeouts without trust text keep their original statuses (no false positives)
      const genericCases: readonly {
        readonly scenario: TrustProbeOverrides;
        readonly expectedStatus: "spawn_failed" | "timeout_ack" | "timeout_reply";
      }[] = [
        {
          scenario: {
            name: "ask_failed_generic",
            askResult: {
              timedOut: false,
              message: (fullName) =>
                `patmat ask failed for "${fullName}": target pane closed`,
            },
          },
          expectedStatus: "spawn_failed",
        },
        {
          scenario: {
            name: "ask_timed_out_generic",
            askResult: {
              timedOut: true,
              message: (fullName) =>
                `patmat ask timed out for "${fullName}" after 100ms`,
            },
          },
          expectedStatus: "timeout_ack",
        },
        {
          scenario: {
            name: "ack_wait_timed_out_generic",
            ackWait: {
              ok: false,
              timedOut: true,
              message: "herdr agent wait timed out after 100ms",
            },
          },
          expectedStatus: "timeout_ack",
        },
        {
          scenario: {
            name: "reply_wait_timed_out_generic",
            replyWait: {
              ok: false,
              timedOut: true,
              message: "herdr agent wait timed out after 200ms",
            },
          },
          expectedStatus: "timeout_reply",
        },
      ];

      for (const { scenario, expectedStatus } of genericCases) {
        const mode = scenario.name;
        const generic = makeWrappedTransport(scenario);
        const genericReport = await runPreflight(
          fx.options({
            timeouts: { ackTimeoutMs: 100, replyTimeoutMs: 200 },
            transport: generic.transport,
          }),
        );
        const genericCodex = genericReport.cliProbes.filter(
          (p) => p.cli === "codex",
        );
        assert.equal(genericCodex.length, 2, `mode=${mode}`);
        assert.ok(
          genericCodex.every((p) => p.status === expectedStatus),
          `Expected ${expectedStatus} for mode=${mode}, got ${genericCodex.map((p) => p.status).join(",")}`,
        );
        if (mode === "ask_failed_generic") {
          assert.match(genericCodex[0]?.reason ?? "", /target pane closed/);
        }
        assert.equal(generic.control.getRoster().length, 0, `mode=${mode}`);
      }
    });
  });

  it("detects ACK and reply wait timeouts within bounded deadlines and blocks when a Role loses both tiers", async () => {
    await withPreflightFixture(async (fx) => {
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

      const report = await runPreflight(
        fx.options({
          timeouts: { ackTimeoutMs: 30, replyTimeoutMs: 40 },
          transport,
        }),
      );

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
  });

  it("propagates resolved 'auto', cliDefaultModels, modelAliases, 'inherit-parent', explicit afkArgs, and reasoningBudget identically to resolveModelTier and StartupGate", async () => {
    await withPreflightFixture(async (fx) => {
      const config = makeValidConfig();
      const customConfig: LinearModeConfig = {
        ...config,
        cliDefaultModels: { gemini: "gemini-alias" },
        modelAliases: { "gemini-alias": "gemini-2.5-pro-custom" },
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
              model: "auto",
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
      const parentSession = {
        cli: "codex",
        model: "gpt-5.4",
        afkArgs: ["--parent-auto"],
        reasoningBudget: "xhigh" as const,
      };

      const report = await runPreflight(
        fx.options({
          config: customConfig,
          parentSession,
          transport,
        }),
      );

      assert.equal(report.status, "ready");
      const probeRequests = control.getSpawnedRequests();
      const expectedCoordPrimary = resolveModelTier(
        customConfig.roles.Coordinator.primary,
        customConfig,
        { parentSession },
      );
      const expectedCoordSecondary = resolveModelTier(
        customConfig.roles.Coordinator.secondary,
        customConfig,
        { parentSession },
      );
      assert.ok(
        probeRequests.some(
          (req) =>
            req.cli === expectedCoordPrimary.cli &&
            req.model === expectedCoordPrimary.model &&
            JSON.stringify(req.args) === JSON.stringify(expectedCoordPrimary.cliArgs),
        ),
      );
      assert.ok(
        probeRequests.some(
          (req) =>
            req.cli === expectedCoordSecondary.cli &&
            req.model === expectedCoordSecondary.model &&
            req.model === "gemini-2.5-pro-custom" &&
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

      // StartupGate freezes the matching resolved snapshot
      const gatePrompt = buildStartupGatePrompt({
        repoId: "x9ggg/linear-mode",
        baseBranch: "main",
        specId: "#1",
        specContent: "# Spec\n",
        globalConfig: customConfig,
        preflight: report,
        budgets: makeDefaultBudgets(),
        parentSession,
      });
      const coordSnapshot = gatePrompt.modelSnapshot.find(
        (m) => m.role === "Coordinator",
      );
      assert.equal(coordSnapshot?.primary.cli, expectedCoordPrimary.cli);
      assert.equal(coordSnapshot?.primary.model, expectedCoordPrimary.model);
      assert.equal(coordSnapshot?.primary.probeStatus, "ready");
      assert.equal(coordSnapshot?.secondary.cli, expectedCoordSecondary.cli);
      assert.equal(coordSnapshot?.secondary.model, "gemini-2.5-pro-custom");
      assert.equal(coordSnapshot?.secondary.probeStatus, "ready");
    });
  });

  it("isolates single-CLI throws, rejections, and timeouts across spawn, ask, wait, and reclaim so sibling CLIs still complete", async () => {
    await withPreflightFixture(async (fx) => {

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
      const report = await runPreflight(
        fx.options({
          timeouts: { ackTimeoutMs: 30, replyTimeoutMs: 60 },
          transport: makeFaultyClaudeTransport(testCase.fault, cleanedUp),
        }),
      );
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
  });

  it("cleans up a late-resolved spawn agent in the background after ackTimeoutMs expires without unhandled rejections", async () => {
    await withPreflightFixture(async (fx) => {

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

      const report = await runPreflight(
        fx.options({
          timeouts: { ackTimeoutMs: 30, replyTimeoutMs: 60 },
          transport,
        }),
      );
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
  });

  it("forwards --ack-timeout-ms as defaultTimeoutMs to the default live preflight transport runner", async () => {
    await withPreflightFixture(async (fx) => {
      const configPath = join(fx.baseDir, "config.json");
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
          "--repo-dir",
          fx.repo.workDir,
          "--repo-id",
          "x9ggg/linear-mode",
          "--config",
          configPath,
          "--worktree-parent",
          fx.worktreeParentDir,
          "--trusted-parent",
          fx.worktreeParentDir,
          "--skills-dir",
          fx.skillsDir,
          "--ack-timeout-ms",
          "1234",
          "--reply-timeout-ms",
          "2345",
          "--json",
        ],
        {
          cwd: fx.baseDir,
          env: {
            GH_TOKEN: "ghp_cli_timeout_test",
            HERDR_ENV: "1",
            HOME: fx.emptyHome,
          },
          stdout: (chunk) => {
            stdout += chunk;
          },
          stderr: (chunk) => {
            stderr += chunk;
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
            if (command === "gh" && args[0] === "api") {
              if (args[1] === "repos/x9ggg/linear-mode") {
                return ok(JSON.stringify({ allow_squash_merge: true }));
              }
              return {
                ok: false,
                exitCode: 1,
                stdout: "",
                stderr: "gh: Branch not protected (HTTP 404)",
                timedOut: false,
              };
            }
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
    });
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
  return withPreflightFixture((fx) => runPreflight(fx.options()));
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
    assert.match(preflight.baseSha ?? "", /^[0-9a-f]{40}$/i);
    assert.equal(prompt.baseSha, preflight.baseSha);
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
    assert.ok(prompt.summaryMarkdown.includes(preflight.baseSha ?? ""));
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
    const blockedPreflight = await withPreflightFixture(
      (fx) =>
        runPreflight(
          fx.options({
            repoId: "x9ggg/empty-repo",
          }),
        ),
      { emptyRepo: true },
    );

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
    const { report: missingCredPreflight, expectedBaseSha } = await withPreflightFixture(
      async (fx) => ({
        report: await runPreflight(
          fx.options({
            env: { HOME: fx.emptyHome },
          }),
        ),
        expectedBaseSha: fx.repo.headSha(),
      }),
    );
    assert.equal(missingCredPreflight.baseSha, expectedBaseSha);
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
    const degradedPreflight = await withPreflightFixture((fx) =>
      runPreflight(
        fx.options({
          repoId: "x9ggg/protected-repo",
          branchProtectionProbe: {
            getBranchProtection: () => ({
              status: "protected",
              policy: {
                requiredApprovals: 1,
                allowSquashMerge: false,
              },
            }),
          },
        }),
      ),
    );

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

  it("handles git probe errors, skills without frontmatter, missing worktree dir, inherit-parent afkArgs, spawn failures, and reply-phase trust prompts", async () => {
    await withPreflightFixture(async (fx) => {
      const skillDir = join(fx.baseDir, "custom-skills");
      writeSkillFile(
        skillDir,
        "tdd",
        "---\nname: tdd\ndescription: test first\n---\n# TDD\nversion: 9.9.9\n",
      );
      writeSkillFile(skillDir, "ub-mode", "# ub-mode without frontmatter\n");
      const minimalSkillPath = writeSkillFile(
        skillDir,
        "minimal-skill",
        "Minimal skill instructions without YAML frontmatter.\n",
      );
      const missingDir = join(fx.baseDir, "does-not-exist");

      const badRemoteReport = await runPreflight(
        fx.options({
          worktreeParentDir: missingDir,
          trustedWorktreeParents: [fx.baseDir],
          requiredSkills: ["tdd", "ub-mode"],
          extraSkillDirs: [skillDir],
          remoteName: "nonexistent-remote",
        }),
      );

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

      const edgeReport = await runPreflight(
        fx.options({
          config: inheritConfig,
          parentSession: { cli: "agy", model: "gemini-2.5-pro" },
          timeouts: { ackTimeoutMs: 100, replyTimeoutMs: 100 },
          requiredSkills: ["minimal-skill"],
          extraSkillDirs: [skillDir],
          transport: edgeTransport,
        }),
      );

      assert.match(edgeReport.verifiedSkills[0]?.version ?? "", /^sha256:[0-9a-f]{12}$/);
      assert.equal(edgeReport.verifiedSkills[0]?.path, minimalSkillPath);
      const seenRequests = edgeControl.getSpawnedRequests();
      const agyReq = seenRequests.find((r) => r.cli === "agy");
      assert.ok(agyReq !== undefined);
      assert.equal(agyReq.model, "gemini-2.5-pro");
      assert.deepEqual(agyReq.args, [
        "--yes",
        "--non-interactive",
        "--effort",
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
    });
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
    const explicitHerdr = resolveCapabilityMatrixFromContext({
      env: { HERDR_ENV: "1" },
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
      DispatchValidationError,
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

    const report = await withPreflightFixture((fx) =>
      runPreflight(
        fx.options({
          timeouts: { ackTimeoutMs: 50, replyTimeoutMs: 50 },
          transport,
        }),
      ),
    );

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

  it("distinguishes Transport cross-vendor capability from Configured & Post-Fallback role vendor diversity at Startup Gate without blocking single-vendor runs (#55)", async () => {
    const baseConfig = makeValidConfig();
    const agyMedium = {
      cli: "agy",
      model: "gemini-4-neon",
      reasoningBudget: "medium" as const,
      afkArgs: "auto" as const,
      vendor: "google",
    };
    const agyXhigh = {
      cli: "agy",
      model: "gemini-4-neon",
      reasoningBudget: "xhigh" as const,
      afkArgs: "auto" as const,
      vendor: "google",
    };
    const singleVendorConfig: LinearModeConfig = {
      ...baseConfig,
      roles: {
        ...baseConfig.roles,
        Implementer: { primary: agyMedium, secondary: agyXhigh },
        Reviewer: [
          { seatId: "rev-1", primary: agyXhigh, secondary: agyMedium },
        ],
      },
    };

    const preflight = await withPreflightFixture((fx) =>
      runPreflight(
        fx.options({
          config: singleVendorConfig,
        }),
      ),
    );
    assert.equal(preflight.status, "ready");

    const prompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#55",
      specContent: "# Spec #55\n",
      globalConfig: singleVendorConfig,
      preflight,
      budgets: makeDefaultBudgets(),
      transportContext: { env: { HERDR_ENV: "1" } },
      authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
    });
    assert.equal(prompt.capabilityMatrix?.capabilities.crossVendorBlindReview, true);
    assert.equal(prompt.vendorDiversity.transportCrossVendorCapable, true);
    assert.equal(prompt.vendorDiversity.configuredCrossVendorDiversity, false);
    assert.equal(prompt.vendorDiversity.effectiveCrossVendorDiversity, false);
    assert.equal(prompt.vendorDiversity.differsOnlyByReasoningEffort, true);
    assert.equal(prompt.vendorDiversity.warningOnly, true);
    assert.equal(
      prompt.configWarnings.some((w) => w.code === "implementer_reviewer_same_vendor"),
      true,
    );
    assert.match(prompt.summaryMarkdown, /Role Vendor Diversity Diagnostic \(Warning-Only\)/);
    assert.match(prompt.summaryMarkdown, /Transport Cross-Vendor Capability: supported/);
    assert.match(prompt.summaryMarkdown, /Configured Cross-Vendor Diversity \(Primary\): NO/);

    // Warning-only: freezeRunSnapshot MUST still allow full_auto without blocking or overriding model selection
    const frozen = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#55",
      specContent: "# Spec #55\n",
      globalConfig: singleVendorConfig,
      preflight,
      budgets: makeDefaultBudgets(),
      transportContext: { env: { HERDR_ENV: "1" } },
      approval: {
        specApproved: true,
        executionMode: "full_auto",
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      },
    });
    assert.equal(frozen.ok, true);
    if (!frozen.ok) return;
    assert.equal(frozen.snapshot.degraded, false);
    assert.equal(frozen.snapshot.executionMode, "full_auto");
    assert.equal(frozen.snapshot.vendorDiversity?.configuredCrossVendorDiversity, false);
    const frozenRev = frozen.snapshot.modelSnapshot.find((m) => m.role === "Reviewer");
    assert.equal(frozenRev?.primary.cli, "agy");
    assert.equal(frozenRev?.primary.model, "gemini-4-neon");

    // Preflight probe-derived fallback: Implementer primary blocked -> secondary collapses to Reviewer's vendor
    const fallbackConfig: LinearModeConfig = {
      ...baseConfig,
      roles: {
        ...baseConfig.roles,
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
            seatId: "rev-openai",
            primary: {
              cli: "codex",
              model: "gpt-5.4",
              reasoningBudget: "high",
              afkArgs: "auto",
              vendor: "openai",
            },
            secondary: {
              cli: "gemini",
              model: "gemini-2.5-pro",
              reasoningBudget: "high",
              afkArgs: "auto",
              vendor: "google",
            },
          },
        ],
      },
    };
    const degradedPreflight = await withPreflightFixture((fx) => {
      const { transport } = createInMemoryTransport({
        agentHandler: (ctx) => {
          if (ctx.request.cli === "claude") {
            ctx.setCard({ doing: "Waiting on trust prompt" });
            ctx.setReply("Do you trust this folder? [y/N]");
            ctx.setState("blocked");
            return;
          }
          replyToPreflightPing(ctx);
        },
      });
      return runPreflight(
        fx.options({
          config: fallbackConfig,
          transport,
          timeouts: { ackTimeoutMs: 50, replyTimeoutMs: 80 },
        }),
      );
    });
    const fallbackPrompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#55-fallback",
      specContent: "# Spec #55 fallback\n",
      globalConfig: fallbackConfig,
      preflight: degradedPreflight,
      budgets: makeDefaultBudgets(),
      transportContext: { env: { HERDR_ENV: "1" } },
      authorizedWrites: ["push_branch", "create_pr"],
      requestedExecutionMode: "candidate_pr_only",
    });
    assert.equal(fallbackPrompt.vendorDiversity.configuredCrossVendorDiversity, true);
    assert.equal(fallbackPrompt.vendorDiversity.effectiveCrossVendorDiversity, false);
    assert.equal(fallbackPrompt.vendorDiversity.configuredImplementer.vendor, "anthropic");
    assert.equal(fallbackPrompt.vendorDiversity.implementer.vendor, "openai");
    assert.equal(fallbackPrompt.vendorDiversity.activeFallbacks[0]?.role, "Implementer");
    const effectiveWarning = fallbackPrompt.configWarnings.find(
      (w) => w.code === "implementer_reviewer_same_vendor" && w.tier === "effective",
    );
    assert.ok(effectiveWarning !== undefined);
    assert.match(effectiveWarning.message, /active fallback routing collapsed/i);
    assert.doesNotMatch(effectiveWarning.message, /no configured cross-vendor/i);
    assert.match(effectiveWarning.message, /Active fallback\(s\): Implementer=/);

    // Secondary probeStatus === "not_probed" must NOT auto-activate probe fallback
    const unprobedSecondaryPreflight = {
      ...degradedPreflight,
      cliProbes: degradedPreflight.cliProbes.filter(
        (probe) => !probe.capabilityKey.startsWith("codex::"),
      ),
    };
    const unprobedPrompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#55-unprobed-secondary",
      specContent: "# Spec #55 unprobed\n",
      globalConfig: fallbackConfig,
      preflight: unprobedSecondaryPreflight,
      budgets: makeDefaultBudgets(),
      transportContext: { env: { HERDR_ENV: "1" } },
      authorizedWrites: ["push_branch", "create_pr"],
      requestedExecutionMode: "candidate_pr_only",
    });
    assert.equal(unprobedPrompt.vendorDiversity.activeFallbacks.length, 0);
    assert.equal(unprobedPrompt.vendorDiversity.effectiveCrossVendorDiversity, true);

    // Effective warning wording accuracy: (1) host-native (transportCrossVendorCapable=false),
    // (2) unknown transport capability, (3) primary already same-vendor with fallback + redacted snapshot reason
    const hostNativeFallbackPrompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#55-host-native-fallback",
      specContent: "# Spec #55 host-native\n",
      globalConfig: fallbackConfig,
      preflight: degradedPreflight,
      budgets: makeDefaultBudgets(),
      transportContext: { env: {} },
      activeFallbacks: [
        { role: "Implementer", activeTier: "secondary", reason: "secret=ghp_SnapshotLeak99999999" },
      ],
      authorizedWrites: ["push_branch", "create_pr"],
      requestedExecutionMode: "candidate_pr_only",
    });
    assert.equal(hostNativeFallbackPrompt.vendorDiversity.transportCrossVendorCapable, false);
    const hostNativeWarn = hostNativeFallbackPrompt.configWarnings.find(
      (w) => w.code === "implementer_reviewer_same_vendor" && w.tier === "effective",
    );
    assert.ok(hostNativeWarn !== undefined);
    assert.match(hostNativeWarn.message, /host transport lacks cross-vendor capability/i);
    assert.doesNotMatch(hostNativeWarn.message, /despite transport/i);
    assert.doesNotMatch(hostNativeWarn.message, /ghp_SnapshotLeak99999999/);
    assert.doesNotMatch(
      hostNativeFallbackPrompt.vendorDiversity.activeFallbacks[0]?.reason ?? "",
      /ghp_SnapshotLeak99999999/,
    );

    const unknownTransportFallbackPrompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#55-unknown-transport-fallback",
      specContent: "# Spec #55 unknown transport\n",
      globalConfig: singleVendorConfig,
      preflight,
      budgets: makeDefaultBudgets(),
      activeFallbacks: [
        { role: "Implementer", activeTier: "secondary", reason: "primary_quota_exhausted" },
      ],
      authorizedWrites: ["push_branch", "create_pr"],
      requestedExecutionMode: "candidate_pr_only",
    });
    const retainedSameVendorWarn = unknownTransportFallbackPrompt.configWarnings.find(
      (w) => w.code === "implementer_reviewer_same_vendor" && w.tier === "effective",
    );
    assert.ok(retainedSameVendorWarn !== undefined);
    assert.match(retainedSameVendorWarn.message, /configured primary was already same-vendor/i);
    assert.match(retainedSameVendorWarn.message, /transport cross-vendor capability unknown/i);
    assert.doesNotMatch(retainedSameVendorWarn.message, /collapsed/i);

    // Optional absolute wall-clock ceilings in Startup Gate RunBudgetCaps (#54)
    const absBudgets = {
      ...makeDefaultBudgets(),
      runAbsoluteWallClockMs: 7_200_000,
      ticketAbsoluteWallClockMs: 1_800_000,
    };
    const absPrompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#54-abs-budgets",
      specContent: "# Spec #54\n",
      globalConfig: singleVendorConfig,
      preflight,
      budgets: absBudgets,
      authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
    });
    assert.match(
      absPrompt.summaryMarkdown,
      /runAbsolute=7200000ms, ticketAbsolute=1800000ms/,
    );
    const badAbsFrozen = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#54-bad-abs",
      specContent: "# Spec #54\n",
      globalConfig: singleVendorConfig,
      preflight,
      budgets: {
        ...makeDefaultBudgets(),
        runAbsoluteWallClockMs: 100,
      },
      approval: {
        specApproved: true,
        executionMode: "candidate_pr_only",
        authorizedWrites: ["push_branch", "create_pr"],
      },
    });
    assert.equal(badAbsFrozen.ok, false);
    if (!badAbsFrozen.ok) {
      assert.equal(badAbsFrozen.reason, "invalid_budgets");
    }
    const badTicketAbsFrozen = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#54-bad-ticket-abs",
      specContent: "# Spec #54\n",
      globalConfig: singleVendorConfig,
      preflight,
      budgets: {
        ...makeDefaultBudgets(),
        runAbsoluteWallClockMs: 4_000_000,
        ticketAbsoluteWallClockMs: 5_000_000,
      },
      approval: {
        specApproved: true,
        executionMode: "candidate_pr_only",
        authorizedWrites: ["push_branch", "create_pr"],
      },
    });
    assert.equal(badTicketAbsFrozen.ok, false);
    if (!badTicketAbsFrozen.ok) {
      assert.equal(badTicketAbsFrozen.reason, "invalid_budgets");
    }
    const fractionalAbsFrozen = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#54-fractional-abs",
      specContent: "# Spec #54\n",
      globalConfig: singleVendorConfig,
      preflight,
      budgets: {
        ...makeDefaultBudgets(),
        runAbsoluteWallClockMs: 7_200_000.5,
      },
      approval: {
        specApproved: true,
        executionMode: "candidate_pr_only",
        authorizedWrites: ["push_branch", "create_pr"],
      },
    });
    assert.equal(fractionalAbsFrozen.ok, false);
    if (!fractionalAbsFrozen.ok) {
      assert.equal(fractionalAbsFrozen.reason, "invalid_budgets");
    }
  });
});
