import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { CliProbe } from "../src/adapters/cli-probe.ts";
import type { LiveCommandRunner } from "../src/adapters/live/runner.ts";
import { type CliIo, runCli } from "../src/cli.ts";
import {
  buildDefaultConfigFromClis,
  saveConfigIdempotent,
} from "../src/config/config.ts";
import { createTempGitRepo } from "./helpers/fakes.ts";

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

describe("CLI entry boundary validation before I/O and external probes", () => {
  it("setup rejects unknown --hosts before reading --override or invoking cliProbe", async () => {
    let probeCalls = 0;
    let overrideReadCalls = 0;
    const throwingProbe: CliProbe = {
      probe(cliName: string) {
        probeCalls += 1;
        throw new Error(
          `cliProbe.probe(${cliName}) must not be invoked on invalid --hosts`,
        );
      },
    };

    const cap = createCapturedIo({
      cliProbe: throwingProbe,
      readTextFile: () => {
        overrideReadCalls += 1;
        throw new Error("readTextFile must not be invoked on invalid --hosts");
      },
    });

    const res = await runCli(
      [
        "setup",
        "--hosts",
        "invalid-host",
        "--repo-root",
        "/tmp/x",
        "--override",
        "/nonexistent/override.json",
      ],
      cap.io,
    );

    assert.equal(res.exitCode, 1);
    assert.equal(res.command, "setup");
    assert.equal(probeCalls, 0);
    assert.equal(overrideReadCalls, 0);
    assert.match(cap.getStderr(), /invalid-host/);
    assert.match(cap.getStderr(), /claude-code/);
    assert.doesNotMatch(cap.getStderr(), /Failed to read JSON file/);

    const mixedCap = createCapturedIo({ cliProbe: throwingProbe });
    const mixedRes = await runCli(
      ["setup", "--hosts", "claude-code,bogus-host", "--repo-root", "/tmp/x"],
      mixedCap.io,
    );
    assert.equal(mixedRes.exitCode, 1);
    assert.equal(probeCalls, 0);
    assert.match(mixedCap.getStderr(), /bogus-host/);

    const blankRootCap = createCapturedIo({ cliProbe: throwingProbe });
    const blankRootRes = await runCli(
      ["setup", "--hosts", "claude-code", "--repo-root", "   "],
      blankRootCap.io,
    );
    assert.equal(blankRootRes.exitCode, 1);
    assert.equal(probeCalls, 0);
    assert.match(blankRootCap.getStderr(), /--repo-root must be non-empty/);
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
    assert.match(emptyCsvCap.getStderr(), /Host sync failed/);
    assert.match(emptyCsvCap.getStderr(), /--hosts/);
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

  it("preflight validates --trusted-parent and timeout flags before loading --config or invoking live probes", async () => {
    let liveRunnerCalls = 0;
    const throwingRunner: LiveCommandRunner = () => {
      liveRunnerCalls += 1;
      throw new Error("liveCommandRunner must not run on invalid preflight flags");
    };

    const badAckCap = createCapturedIo({ liveCommandRunner: throwingRunner });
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
    assert.equal(liveRunnerCalls, 0);
    assert.match(badAckCap.getStderr(), /Invalid --ack-timeout-ms/);
    assert.doesNotMatch(badAckCap.getStderr(), /Invalid config file/);

    const badReplyCap = createCapturedIo({ liveCommandRunner: throwingRunner });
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
    assert.equal(liveRunnerCalls, 0);
    assert.match(badReplyCap.getStderr(), /Invalid --reply-timeout-ms/);
    assert.doesNotMatch(badReplyCap.getStderr(), /Invalid config file/);

    const noTrustedCap = createCapturedIo({ liveCommandRunner: throwingRunner });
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
    assert.equal(liveRunnerCalls, 0);
    assert.match(noTrustedCap.getStderr(), /--trusted-parent/);
    assert.doesNotMatch(noTrustedCap.getStderr(), /Invalid config file/);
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
});
