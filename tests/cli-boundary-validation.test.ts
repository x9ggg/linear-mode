import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { GitHubRemotePort } from "../src/adapters/github.ts";
import type { LiveCommandRunner } from "../src/adapters/live/runner.ts";
import { type CliIo, formatCliHelp, runCli } from "../src/cli.ts";
import {
  buildDefaultConfigFromClis,
  DEFAULT_RED_LINE_POLICY,
  saveConfigIdempotent,
} from "../src/config/config.ts";
import { createInMemoryTransport } from "../src/transport/index.ts";
import { createFakeGh, createTempGitRepo } from "./helpers/fakes.ts";

const ALL_SUBCOMMANDS = [
  "install",
  "upgrade",
  "uninstall",
  "setup",
  "sync-hosts",
  "preflight",
  "merge-gate",
  "checkpoint",
  "health",
  "audit-digest",
  "retro",
] as const;

function createCapturedIo(overrides: Partial<CliIo> = {}) {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const io: CliIo = {
    stdout: (text) => stdoutChunks.push(text),
    stderr: (text) => stderrChunks.push(text),
    ...overrides,
  };
  return {
    io,
    getStdout: () => stdoutChunks.join(""),
    getStderr: () => stderrChunks.join(""),
  };
}

function createThrowingSeamGuards() {
  let runnerCalls = 0;
  let remoteCalls = 0;
  let transportCalls = 0;

  const liveCommandRunner: LiveCommandRunner = (cmd, args) => {
    runnerCalls += 1;
    throw new Error(
      `liveCommandRunner(${cmd} ${args.join(" ")}) must not be invoked`,
    );
  };

  const baseGh = createFakeGh();
  const githubRemote: GitHubRemotePort = {
    ...baseGh.remote,
    getBranchProtection: (repoId, branch) => {
      remoteCalls += 1;
      throw new Error(
        `githubRemote.getBranchProtection(${repoId}, ${branch}) must not be invoked`,
      );
    },
    getPullRequest: (prNumber) => {
      remoteCalls += 1;
      throw new Error(
        `githubRemote.getPullRequest(${prNumber}) must not be invoked`,
      );
    },
    mergePullRequest: (command) => {
      remoteCalls += 1;
      throw new Error(
        `githubRemote.mergePullRequest(${command.prNumber}) must not be invoked`,
      );
    },
    getMergeStatus: (prNumber) => {
      remoteCalls += 1;
      throw new Error(
        `githubRemote.getMergeStatus(${prNumber}) must not be invoked`,
      );
    },
  };

  const inMemory = createInMemoryTransport();
  const transport = {
    ...inMemory.transport,
    checkReady: async () => {
      transportCalls += 1;
      throw new Error("transport.checkReady must not be invoked");
    },
  };

  return {
    seams: { liveCommandRunner, githubRemote, transport },
    getCallCounts: () => ({ runnerCalls, remoteCalls, transportCalls }),
  };
}

describe("CLI entry boundary validation before I/O and external probes", () => {
  it("setup rejects invalid --hosts / --repo-root before reading --override or invoking liveCommandRunner", async () => {
    const guards = createThrowingSeamGuards();

    const invalidHostCap = createCapturedIo(guards.seams);
    const invalidHostRes = await runCli(
      [
        "setup",
        "--hosts",
        "invalid-host",
        "--repo-root",
        "/tmp/x",
        "--override",
        "/nonexistent/override.json",
      ],
      invalidHostCap.io,
    );
    assert.equal(invalidHostRes.exitCode, 1);
    assert.equal(invalidHostRes.command, "setup");
    assert.deepEqual(guards.getCallCounts(), {
      runnerCalls: 0,
      remoteCalls: 0,
      transportCalls: 0,
    });
    assert.match(invalidHostCap.getStderr(), /invalid-host/);
    assert.match(invalidHostCap.getStderr(), /claude-code/);
    assert.doesNotMatch(invalidHostCap.getStderr(), /Failed to read JSON file/);

    const mixedCap = createCapturedIo(guards.seams);
    const mixedRes = await runCli(
      [
        "setup",
        "--hosts",
        "claude-code,bogus-host",
        "--repo-root",
        "/tmp/x",
        "--override",
        "/nonexistent/override.json",
      ],
      mixedCap.io,
    );
    assert.equal(mixedRes.exitCode, 1);
    assert.match(mixedCap.getStderr(), /bogus-host/);
    assert.doesNotMatch(mixedCap.getStderr(), /Failed to read JSON file/);

    const blankRootCap = createCapturedIo(guards.seams);
    const blankRootRes = await runCli(
      [
        "setup",
        "--hosts",
        "claude-code",
        "--repo-root",
        "   ",
        "--override",
        "/nonexistent/override.json",
      ],
      blankRootCap.io,
    );
    assert.equal(blankRootRes.exitCode, 1);
    assert.match(blankRootCap.getStderr(), /--repo-root must be non-empty/);
    assert.doesNotMatch(blankRootCap.getStderr(), /Failed to read JSON file/);

    for (const unpairedArgs of [
      ["setup", "--hosts", "claude-code", "--override", "/nonexistent/override.json"],
      ["setup", "--repo-root", "/tmp/x", "--override", "/nonexistent/override.json"],
    ]) {
      const cap = createCapturedIo(guards.seams);
      const res = await runCli(unpairedArgs, cap.io);
      assert.equal(res.exitCode, 1);
      assert.match(cap.getStderr(), /--hosts/);
      assert.doesNotMatch(cap.getStderr(), /Failed to read JSON file/);
    }

    assert.deepEqual(guards.getCallCounts(), {
      runnerCalls: 0,
      remoteCalls: 0,
      transportCalls: 0,
    });
  });

  it("sync-hosts rejects unknown or empty --hosts CSV before loading --config from disk", async () => {
    const invalidHostCap = createCapturedIo();
    const invalidHostRes = await runCli(
      [
        "sync-hosts",
        "--config",
        "/nonexistent/config.json",
        "--repo-root",
        "/tmp/x",
        "--hosts",
        "invalid-host",
      ],
      invalidHostCap.io,
    );

    assert.equal(invalidHostRes.exitCode, 1);
    assert.equal(invalidHostRes.command, "sync-hosts");
    assert.match(invalidHostCap.getStderr(), /Host sync failed/);
    assert.match(invalidHostCap.getStderr(), /invalid-host/);
    assert.doesNotMatch(invalidHostCap.getStderr(), /Invalid config file/);

    const emptyCsvCap = createCapturedIo();
    const emptyCsvRes = await runCli(
      [
        "sync-hosts",
        "--config",
        "/nonexistent/config.json",
        "--repo-root",
        "/tmp/x",
        "--hosts",
        " , ",
      ],
      emptyCsvCap.io,
    );

    assert.equal(emptyCsvRes.exitCode, 1);
    assert.equal(emptyCsvRes.command, "sync-hosts");
    assert.match(emptyCsvCap.getStderr(), /Invalid --hosts/);
    assert.doesNotMatch(emptyCsvCap.getStderr(), /Invalid config file/);

    // Case-insensitive valid host passes entry validation and runtime FS errors still surface cleanly
    const tempDir = mkdtempSync(join(tmpdir(), "linear-cli-sync-boundary-"));
    try {
      const cfgPath = join(tempDir, "config.json");
      saveConfigIdempotent(
        cfgPath,
        buildDefaultConfigFromClis([
          {
            cli: "codex",
            path: "/usr/bin/codex",
            vendor: "openai",
            defaultModel: "gpt-5.4",
          },
        ]),
      );
      const blockingFile = join(tempDir, "not-a-dir");
      writeFileSync(blockingFile, "occupied", "utf8");
      const ioErrCap = createCapturedIo();
      const ioErrRes = await runCli(
        [
          "sync-hosts",
          "--config",
          cfgPath,
          "--repo-root",
          blockingFile,
          "--hosts",
          "CLAUDE-CODE",
        ],
        ioErrCap.io,
      );
      assert.equal(ioErrRes.exitCode, 1);
      assert.match(ioErrCap.getStderr(), /Host sync failed/);
      assert.doesNotMatch(ioErrCap.getStderr(), /Invalid --hosts/);

      // Reordered/duplicate --hosts are canonicalized & deduplicated identically to syncHostAdapters
      const hostRepoRoot = join(tempDir, "host-sync-repo");
      const syncCap = createCapturedIo();
      const syncRes = await runCli(
        [
          "sync-hosts",
          "--config",
          cfgPath,
          "--repo-root",
          hostRepoRoot,
          "--hosts",
          "CURSOR, claude-code, cursor",
          "--json",
        ],
        syncCap.io,
      );
      assert.equal(syncRes.exitCode, 0);
      const syncParsed: unknown = JSON.parse(syncCap.getStdout());
      assert.ok(typeof syncParsed === "object" && syncParsed !== null);
      assert.deepEqual(Reflect.get(syncParsed, "hosts"), [
        "claude-code",
        "cursor",
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preflight validates --trusted-parent and timeout flags before loading --config or invoking external seams", async () => {
    const guards = createThrowingSeamGuards();

    const badAckCap = createCapturedIo(guards.seams);
    const badAckRes = await runCli(
      [
        "preflight",
        "--repo-id",
        "a/b",
        "--config",
        "/nonexistent/config.json",
        "--worktree-parent",
        "/tmp/wt",
        "--trusted-parent",
        "/tmp/wt",
        "--ack-timeout-ms",
        "0",
      ],
      badAckCap.io,
    );
    assert.equal(badAckRes.exitCode, 1);
    assert.equal(badAckRes.command, "preflight");
    assert.match(badAckCap.getStderr(), /Invalid --ack-timeout-ms/);
    assert.doesNotMatch(badAckCap.getStderr(), /Invalid config file/);

    const badReplyCap = createCapturedIo(guards.seams);
    const badReplyRes = await runCli(
      [
        "preflight",
        "--repo-id",
        "a/b",
        "--config",
        "/nonexistent/config.json",
        "--worktree-parent",
        "/tmp/wt",
        "--trusted-parent",
        "/tmp/wt",
        "--reply-timeout-ms",
        "-5",
      ],
      badReplyCap.io,
    );
    assert.equal(badReplyRes.exitCode, 1);
    assert.match(badReplyCap.getStderr(), /Invalid --reply-timeout-ms/);
    assert.doesNotMatch(badReplyCap.getStderr(), /Invalid config file/);

    const noTrustedCap = createCapturedIo(guards.seams);
    const noTrustedRes = await runCli(
      [
        "preflight",
        "--repo-id",
        "a/b",
        "--config",
        "/nonexistent/config.json",
        "--worktree-parent",
        "/tmp/wt",
      ],
      noTrustedCap.io,
    );
    assert.equal(noTrustedRes.exitCode, 1);
    assert.match(noTrustedCap.getStderr(), /--trusted-parent/);
    assert.doesNotMatch(noTrustedCap.getStderr(), /Invalid config file/);

    assert.deepEqual(guards.getCallCounts(), {
      runnerCalls: 0,
      remoteCalls: 0,
      transportCalls: 0,
    });
  });

  it("merge-gate validates flags and --state-root before reading --input or opening controlPlane in both eval and --execute modes", async () => {
    const gitRepo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const insideRepoStateRoot = join(gitRepo.workDir, "nested-state");
      const guards = createThrowingSeamGuards();

      const preIoCases: readonly {
        readonly args: readonly string[];
        readonly expectedErr: RegExp;
      }[] = [
        {
          args: [
            "merge-gate",
            "--input",
            "/nonexistent/mg.json",
            "--state-root",
            insideRepoStateRoot,
            "--max-polls",
            "0",
          ],
          expectedErr: /Invalid --max-polls "0"/,
        },
        {
          args: [
            "merge-gate",
            "--input",
            "/nonexistent/mg.json",
            "--state-root",
            insideRepoStateRoot,
            "--execute",
            "--max-polls",
            "abc",
          ],
          expectedErr: /Invalid --max-polls "abc"/,
        },
        {
          args: [
            "merge-gate",
            "--input",
            "/nonexistent/mg.json",
            "--state-root",
            insideRepoStateRoot,
            "--poll-interval-ms",
            "-1",
          ],
          expectedErr: /Invalid --poll-interval-ms "-1"/,
        },
        {
          args: [
            "merge-gate",
            "--input",
            "/nonexistent/mg.json",
            "--state-root",
            insideRepoStateRoot,
            "--execute",
            "--poll-interval-ms",
            "xyz",
          ],
          expectedErr: /Invalid --poll-interval-ms "xyz"/,
        },
        {
          args: [
            "merge-gate",
            "--input",
            "/nonexistent/mg.json",
            "--state-root",
            insideRepoStateRoot,
            "--trusted-check-sources",
            " , ",
          ],
          expectedErr: /--trusted-check-sources/,
        },
        {
          args: [
            "merge-gate",
            "--input",
            "/nonexistent/mg.json",
            "--state-root",
            insideRepoStateRoot,
            "--execute",
            "--trusted-check-sources",
            " , ",
          ],
          expectedErr: /--trusted-check-sources/,
        },
        {
          args: ["merge-gate", "--input", "/nonexistent/mg.json"],
          expectedErr: /merge-gate requires --state-root/,
        },
        {
          args: ["merge-gate", "--input", "/nonexistent/mg.json", "--execute"],
          expectedErr: /merge-gate requires --state-root/,
        },
        {
          args: [
            "merge-gate",
            "--input",
            "/nonexistent/mg.json",
            "--state-root",
            insideRepoStateRoot,
            "--bogus-flag",
            "1",
          ],
          expectedErr: /Unknown flag "--bogus-flag" for command "merge-gate"/,
        },
        {
          args: [
            "merge-gate",
            "--input",
            "/nonexistent/mg.json",
            "--state-root",
            insideRepoStateRoot,
            "--execute",
            "--build",
          ],
          expectedErr: /Unknown flag "--build" for command "merge-gate"/,
        },
      ];

      for (const testCase of preIoCases) {
        const cap = createCapturedIo({ ...guards.seams, env: {} });
        const res = await runCli(testCase.args, cap.io);
        assert.equal(res.exitCode, 1);
        assert.equal(res.command, "merge-gate");
        assert.match(cap.getStderr(), testCase.expectedErr);
        assert.doesNotMatch(cap.getStderr(), /Failed to read JSON file/);
        assert.doesNotMatch(cap.getStderr(), /must be outside git worktree/);
      }

      assert.deepEqual(guards.getCallCounts(), {
        runnerCalls: 0,
        remoteCalls: 0,
        transportCalls: 0,
      });

      // Control: valid flags proceed to reading --input and opening controlPlane
      const validMgPath = join(gitRepo.rootDir, "valid-mg.json");
      writeFileSync(
        validMgPath,
        JSON.stringify({
          expectedEpoch: 1,
          candidate: {
            runId: "r-mg-ctrl",
            ticketId: "T-1",
            round: 1,
            expectedHeadSha: "1111111111111111111111111111111111111111",
            expectedBaseBranch: "main",
            expectedBaseRefOid: "2222222222222222222222222222222222222222",
          },
          pr: {
            prNumber: 1,
            headBranch: "feat/t-1",
            headSha: "1111111111111111111111111111111111111111",
            baseBranch: "main",
            baseRefOid: "2222222222222222222222222222222222222222",
            state: "OPEN",
            mergeable: true,
            checks: [{ name: "ci/test", conclusion: "success", trustedSource: true }],
          },
          ci: { mode: "required_checks", requiredChecks: ["ci/test"] },
          redLine: {
            policy: DEFAULT_RED_LINE_POLICY,
            changeset: [{ path: "src/app.ts", status: "modified" }],
          },
        }),
        "utf8",
      );
      const controlCap = createCapturedIo({ ...guards.seams, env: {} });
      const controlRes = await runCli(
        [
          "merge-gate",
          "--input",
          validMgPath,
          "--state-root",
          insideRepoStateRoot,
          "--max-polls",
          "2",
          "--poll-interval-ms",
          "0",
          "--trusted-check-sources",
          "github-actions",
          "--execute",
        ],
        controlCap.io,
      );
      assert.equal(controlRes.exitCode, 1);
      assert.match(controlCap.getStderr(), /must be outside git worktree/);
    } finally {
      gitRepo.cleanup();
    }
  });

  it("checkpoint validates --holder, --tier, and --expected-epoch before resolveRunStatePaths inspects --state-root", async () => {
    const gitRepo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const insideRepoStateRoot = join(gitRepo.workDir, "nested-state");

      const cases: readonly {
        readonly args: readonly string[];
        readonly expectedErr: RegExp;
      }[] = [
        {
          args: [
            "checkpoint",
            "--state-root",
            insideRepoStateRoot,
            "--run-id",
            "r1",
            "--action",
            "bump-epoch",
            "--holder",
            "h1",
            "--tier",
            "bogus",
          ],
          expectedErr: /Invalid --tier "bogus"/,
        },
        {
          args: [
            "checkpoint",
            "--state-root",
            insideRepoStateRoot,
            "--run-id",
            "r1",
            "--action",
            "bump-epoch",
            "--holder",
            "h1",
            "--expected-epoch",
            "0",
          ],
          expectedErr: /Invalid --expected-epoch "0"/,
        },
        {
          args: [
            "checkpoint",
            "--state-root",
            insideRepoStateRoot,
            "--run-id",
            "r1",
            "--action",
            "init",
          ],
          expectedErr: /checkpoint --action init requires --holder <id>/,
        },
        {
          args: [
            "checkpoint",
            "--state-root",
            insideRepoStateRoot,
            "--run-id",
            "r1",
            "--action",
            "init",
            "--holder",
            "h1",
            "--tier",
            "tertiary",
          ],
          expectedErr: /Invalid --tier "tertiary"/,
        },
      ];

      for (const testCase of cases) {
        const cap = createCapturedIo();
        const res = await runCli(testCase.args, cap.io);
        assert.equal(res.exitCode, 1);
        assert.equal(res.command, "checkpoint");
        assert.match(cap.getStderr(), testCase.expectedErr);
        assert.doesNotMatch(cap.getStderr(), /must be outside git worktree/);
      }

      // Control: valid action flags proceed to resolveRunStatePaths and reject inside-worktree stateRoot
      const controlCap = createCapturedIo();
      const controlRes = await runCli(
        [
          "checkpoint",
          "--state-root",
          insideRepoStateRoot,
          "--run-id",
          "r1",
          "--action",
          "bump-epoch",
          "--holder",
          "h1",
          "--tier",
          "secondary",
          "--expected-epoch",
          "1",
        ],
        controlCap.io,
      );
      assert.equal(controlRes.exitCode, 1);
      assert.match(controlCap.getStderr(), /must be outside git worktree/);
    } finally {
      gitRepo.cleanup();
    }
  });

  it("health, audit-digest, and retro validate arguments before reading input files or invoking remote seams", async () => {
    const guards = createThrowingSeamGuards();

    // health: blank --workspace-dir / --resume-workspace-dir fail before reading --input
    for (const badHealthArgs of [
      ["health", "--input", "/nonexistent/health.json", "--workspace-dir", "   "],
      [
        "health",
        "--input",
        "/nonexistent/health.json",
        "--resume-workspace-dir",
        "   ",
      ],
    ]) {
      const cap = createCapturedIo(guards.seams);
      const res = await runCli(badHealthArgs, cap.io);
      assert.equal(res.exitCode, 1);
      assert.equal(res.command, "health");
      assert.doesNotMatch(cap.getStderr(), /Failed to read JSON file/);
    }

    // audit-digest: missing --input on --build, or missing both --input and --run-id/--state-root
    for (const badDigestArgs of [
      ["audit-digest", "--build"],
      ["audit-digest"],
      ["audit-digest", "--run-id", "r1"],
    ]) {
      const cap = createCapturedIo({ ...guards.seams, env: {} });
      const res = await runCli(badDigestArgs, cap.io);
      assert.equal(res.exitCode, 1);
      assert.equal(res.command, "audit-digest");
      assert.match(cap.getStderr(), /audit-digest/);
    }

    // retro: missing --state-root ("invalid_query") and missing query id fail BEFORE reading --remote-pr-evidence or calling githubRemote
    for (const badRetroArgs of [
      [
        "retro",
        "--run-id",
        "r1",
        "--remote-pr-evidence",
        "/nonexistent/remote-ev.json",
        "--fetch-remote-pr",
      ],
      [
        "retro",
        "--state-root",
        "/nonexistent/state-root",
        "--remote-pr-evidence",
        "/nonexistent/remote-ev.json",
        "--fetch-remote-pr",
      ],
    ]) {
      const cap = createCapturedIo({ ...guards.seams, env: {} });
      const res = await runCli(badRetroArgs, cap.io);
      assert.equal(res.exitCode, 1);
      assert.equal(res.command, "retro");
      assert.match(cap.getStderr(), /invalid_query/);
      assert.doesNotMatch(cap.getStderr(), /Failed to read JSON file/);
    }

    assert.deepEqual(guards.getCallCounts(), {
      runnerCalls: 0,
      remoteCalls: 0,
      transportCalls: 0,
    });
  });

  it("rejects unknown --flags (including flags from sibling commands) across all 11 subcommands before any I/O", async () => {
    const guards = createThrowingSeamGuards();

    const unknownCases: readonly {
      readonly command: (typeof ALL_SUBCOMMANDS)[number];
      readonly args: readonly string[];
      readonly badFlag: string;
    }[] = [
      {
        command: "setup",
        args: ["setup", "--override", "/nonexistent/override.json", "--execute"],
        badFlag: "--execute",
      },
      {
        command: "sync-hosts",
        args: [
          "sync-hosts",
          "--config",
          "/nonexistent/config.json",
          "--repo-root",
          "/tmp/x",
          "--hosts",
          "claude-code",
          "--bogus-flag",
          "v",
        ],
        badFlag: "--bogus-flag",
      },
      {
        command: "preflight",
        args: [
          "preflight",
          "--repo-id",
          "a/b",
          "--config",
          "/nonexistent/config.json",
          "--worktree-parent",
          "/tmp/wt",
          "--trusted-parent",
          "/tmp/wt",
          "--bogus-flag",
          "v",
        ],
        badFlag: "--bogus-flag",
      },
      {
        command: "merge-gate",
        args: [
          "merge-gate",
          "--input",
          "/nonexistent/mg.json",
          "--state-root",
          "/nonexistent/state",
          "--synthesize-handoff",
        ],
        badFlag: "--synthesize-handoff",
      },
      {
        command: "checkpoint",
        args: [
          "checkpoint",
          "--state-root",
          "/nonexistent/state",
          "--run-id",
          "r1",
          "--action",
          "inspect",
          "--build",
        ],
        badFlag: "--build",
      },
      {
        command: "health",
        args: ["health", "--input", "/nonexistent/health.json", "--execute"],
        badFlag: "--execute",
      },
      {
        command: "audit-digest",
        args: ["audit-digest", "--input", "/nonexistent/digest.json", "--fetch-remote-pr"],
        badFlag: "--fetch-remote-pr",
      },
      {
        command: "retro",
        args: [
          "retro",
          "--state-root",
          "/nonexistent/state",
          "--run-id",
          "r1",
          "--remote-pr-evidence",
          "/nonexistent/ev.json",
          "--unknown-flag",
          "1",
        ],
        badFlag: "--unknown-flag",
      },
      {
        command: "install",
        args: ["install", "--agents", "claude", "--bogus-flag", "v"],
        badFlag: "--bogus-flag",
      },
      {
        command: "upgrade",
        args: ["upgrade", "--bogus-flag", "v"],
        badFlag: "--bogus-flag",
      },
      {
        command: "uninstall",
        args: ["uninstall", "--agents", "claude", "--bogus-flag", "v"],
        badFlag: "--bogus-flag",
      },
    ];

    for (const testCase of unknownCases) {
      const cap = createCapturedIo({ ...guards.seams, env: {} });
      const res = await runCli(testCase.args, cap.io);
      assert.equal(res.exitCode, 1);
      assert.equal(res.command, testCase.command);
      assert.ok(
        cap
          .getStderr()
          .includes(`Unknown flag "${testCase.badFlag}" for command "${testCase.command}"`),
        `Unexpected stderr for ${testCase.command}: ${cap.getStderr()}`,
      );
      assert.doesNotMatch(cap.getStderr(), /Failed to read JSON file/);
      assert.doesNotMatch(cap.getStderr(), /Invalid config file/);
    }

    assert.deepEqual(guards.getCallCounts(), {
      runnerCalls: 0,
      remoteCalls: 0,
      transportCalls: 0,
    });
  });

  it("rejects invalid uninstall flags (--all + --agents, unknown agent, bad scope, unsafe skill, unknown flag) before any I/O", async () => {
    const guards = createThrowingSeamGuards();
    const cases: readonly {
      readonly args: readonly string[];
      readonly expectedErr: RegExp;
    }[] = [
      {
        args: ["uninstall", "--all", "--agents", "claude"],
        expectedErr: /Cannot combine --all with --agents/,
      },
      {
        args: ["uninstall", "--agents", "claude,bogus-agent"],
        expectedErr: /bogus-agent/,
      },
      {
        args: ["uninstall", "--scope", "galaxy"],
        expectedErr: /--scope/,
      },
      {
        args: ["uninstall", "--agents", "claude", "--skills", "../escape"],
        expectedErr: /Invalid skill name/,
      },
      {
        args: ["uninstall", "--agents", "detected", "--skills", "../escape"],
        expectedErr: /Invalid skill name/,
      },
      {
        args: ["uninstall", "--agents", "claude", "--force"],
        expectedErr: /Unknown flag "--force" for command "uninstall"/,
      },
    ];
    for (const testCase of cases) {
      const cap = createCapturedIo({ ...guards.seams, env: {} });
      const res = await runCli(testCase.args, cap.io);
      assert.equal(res.exitCode, 1, testCase.args.join(" "));
      assert.equal(res.command, "uninstall");
      assert.match(cap.getStderr(), testCase.expectedErr);
      assert.equal(cap.getStdout(), "");
    }
    assert.deepEqual(guards.getCallCounts(), {
      runnerCalls: 0,
      remoteCalls: 0,
      transportCalls: 0,
    });
  });

  it("handles <command> --help / -h and help <command> with zero side effects across all 11 subcommands", async () => {
    const guards = createThrowingSeamGuards();

    for (const topHelpArgs of [[], ["help"], ["--help"], ["-h"]]) {
      const cap = createCapturedIo({ ...guards.seams, env: {} });
      const res = await runCli(topHelpArgs, cap.io);
      assert.equal(res.exitCode, 0);
      assert.equal(res.command, "help");
      assert.equal(cap.getStderr(), "");
      assert.equal(cap.getStdout().trimEnd(), formatCliHelp().trimEnd());
      assert.ok(cap.getStdout().includes("linear-mode CLI"));
    }

    for (const command of ALL_SUBCOMMANDS) {
      const expectedHelp = formatCliHelp(command).trimEnd();
      for (const helpArgs of [
        [command, "--help"],
        [command, "-h"],
        [command, "--bogus-flag", "--input", "/nonexistent/file.json", "--help"],
        ["help", command],
      ]) {
        const cap = createCapturedIo({ ...guards.seams, env: {} });
        const res = await runCli(helpArgs, cap.io);
        assert.equal(res.exitCode, 0, `Expected exit 0 for ${helpArgs.join(" ")}`);
        assert.equal(res.command, "help");
        assert.equal(cap.getStderr(), "");
        assert.equal(cap.getStdout().trimEnd(), expectedHelp);
      }
    }

    for (const badHelpArgs of [
      ["help", "nonexistent-cmd"],
      ["nonexistent-cmd", "--help"],
      ["nonexistent-cmd", "-h"],
      ["toString"],
      ["constructor"],
      ["help", "constructor"],
      ["help", "valueOf"],
      ["__proto__", "--help"],
    ]) {
      const cap = createCapturedIo({ ...guards.seams, env: {} });
      const res = await runCli(badHelpArgs, cap.io);
      assert.equal(res.exitCode, 1);
      assert.match(cap.getStderr(), /Unknown command/);
    }

    assert.equal(formatCliHelp("valueOf").trimEnd(), formatCliHelp().trimEnd());
    assert.equal(formatCliHelp("toString").trimEnd(), formatCliHelp().trimEnd());

    assert.deepEqual(guards.getCallCounts(), {
      runnerCalls: 0,
      remoteCalls: 0,
      transportCalls: 0,
    });
  });

  it("rejects --flag=value, empty strings, unsafe/non-integer bounds, duplicate invalid flags, and unreadable merge-gate --input without side effects", async () => {
    const guards = createThrowingSeamGuards();

    const badCases: readonly {
      readonly command: string;
      readonly args: readonly string[];
      readonly expectedErr: RegExp;
    }[] = [
      {
        command: "merge-gate",
        args: ["merge-gate", "--input=/nonexistent/mg.json", "--state-root", "/tmp/s"],
        expectedErr: /Unknown flag "--input=\/nonexistent\/mg\.json"/,
      },
      {
        command: "checkpoint",
        args: ["checkpoint", "--run-id", "", "--action", "inspect"],
        expectedErr: /Invalid --run-id: --run-id must be non-empty/,
      },
      {
        command: "merge-gate",
        args: [
          "merge-gate",
          "--input",
          "/nonexistent/mg.json",
          "--state-root",
          "/tmp/s",
          "--max-polls",
          "1.5",
        ],
        expectedErr: /Invalid --max-polls "1\.5"/,
      },
      {
        command: "merge-gate",
        args: [
          "merge-gate",
          "--input",
          "/nonexistent/mg.json",
          "--state-root",
          "/tmp/s",
          "--max-polls",
          "Infinity",
        ],
        expectedErr: /Invalid --max-polls "Infinity"/,
      },
      {
        command: "merge-gate",
        args: [
          "merge-gate",
          "--input",
          "/nonexistent/mg.json",
          "--state-root",
          "/tmp/s",
          "--max-polls",
          "9007199254740992",
        ],
        expectedErr: /Invalid --max-polls "9007199254740992"/,
      },
      {
        command: "merge-gate",
        args: [
          "merge-gate",
          "--input",
          "/nonexistent/mg.json",
          "--state-root",
          "/tmp/s",
          "--max-polls",
          "0",
          "--max-polls",
          "5",
        ],
        expectedErr: /Invalid --max-polls "0"/,
      },
      {
        command: "preflight",
        args: [
          "preflight",
          "--repo-id",
          "a/b",
          "--config",
          "/nonexistent/config.json",
          "--worktree-parent",
          "/tmp/wt",
          "--trusted-parent",
          "/tmp/wt",
          "--ack-timeout-ms",
          "9007199254740992",
        ],
        expectedErr: /Invalid --ack-timeout-ms "9007199254740992"/,
      },
      {
        command: "merge-gate",
        args: [
          "merge-gate",
          "--execute",
          "--input",
          "/nonexistent/mg.json",
          "--state-root",
          "/tmp/s",
        ],
        expectedErr: /Failed to read JSON file/,
      },
    ];

    for (const testCase of badCases) {
      const cap = createCapturedIo({ ...guards.seams, env: {} });
      const res = await runCli(testCase.args, cap.io);
      assert.equal(res.exitCode, 1);
      assert.equal(res.command, testCase.command);
      assert.match(cap.getStderr(), testCase.expectedErr);
    }

    assert.deepEqual(guards.getCallCounts(), {
      runnerCalls: 0,
      remoteCalls: 0,
      transportCalls: 0,
    });
  });

  it("audit-digest returns exitCode 1 cleanly instead of throwing uncaught StatePathError on inside-worktree --state-root or traversal --run-id", async () => {
    const gitRepo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const insideRepoStateRoot = join(gitRepo.workDir, "nested-state");
      for (const badArgs of [
        ["audit-digest", "--state-root", insideRepoStateRoot, "--run-id", "r1"],
        ["audit-digest", "--state-root", gitRepo.rootDir, "--run-id", "../evil"],
      ]) {
        const cap = createCapturedIo({ env: {} });
        const res = await runCli(badArgs, cap.io);
        assert.equal(res.exitCode, 1);
        assert.equal(res.command, "audit-digest");
        assert.match(cap.getStderr(), /audit-digest|StatePath|worktree|runId/i);
      }
    } finally {
      gitRepo.cleanup();
    }
  });
});
