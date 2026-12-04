import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  createLocalCliProbe,
  detectInstalledClis,
  inferVendorForCliOrModel,
} from "../src/adapters/cli-probe.ts";
import {
  createFakeCliProbe,
  createFakeGh,
  createFakeHerdr,
  createFakePatmat,
  createTempGitRepo,
} from "./helpers/fakes.ts";

describe("CLI auto-detection adapter", () => {
  it("detects installed Agent CLIs through an injectable probe without live calls", async () => {
    const fakeProbe = createFakeCliProbe({
      claude: { path: "/usr/local/bin/claude", version: "1.2.3" },
      codex: { path: "/usr/local/bin/codex", version: "0.9.0" },
      grok: { path: "/usr/local/bin/grok" },
    });

    const detected = await detectInstalledClis(fakeProbe);

    assert.deepEqual(
      detected.map((d) => ({
        cli: d.cli,
        path: d.path,
        version: d.version,
        vendor: d.vendor,
        defaultModel: d.defaultModel,
      })),
      [
        {
          cli: "claude",
          path: "/usr/local/bin/claude",
          version: "1.2.3",
          vendor: "anthropic",
          defaultModel: "claude-opus-4-6",
        },
        {
          cli: "codex",
          path: "/usr/local/bin/codex",
          version: "0.9.0",
          vendor: "openai",
          defaultModel: "gpt-5.4",
        },
        {
          cli: "grok",
          path: "/usr/local/bin/grok",
          version: undefined,
          vendor: "xai",
          defaultModel: "grok-4",
        },
      ],
    );
    assert.ok(fakeProbe.probedClis.includes("claude"));
    assert.ok(fakeProbe.probedClis.includes("gemini"));
  });

  it("deduplicates candidate CLI names and supports custom unknown CLIs", async () => {
    const fakeProbe = createFakeCliProbe({
      codex: { path: "/bin/codex", version: "1.0" },
      "my-custom-cli": { path: "/opt/bin/my-custom-cli", version: "2.0" },
    });

    const detected = await detectInstalledClis(fakeProbe, [
      "codex",
      "codex",
      "my-custom-cli",
      "missing-cli",
    ]);

    assert.equal(detected.length, 2);
    assert.equal(detected[0]?.cli, "codex");
    assert.equal(detected[1]?.cli, "my-custom-cli");
    assert.equal(detected[1]?.vendor, undefined);
    assert.equal(detected[1]?.defaultModel, undefined);
    assert.deepEqual(fakeProbe.probedClis, [
      "codex",
      "my-custom-cli",
      "missing-cli",
    ]);
  });

  it("local CLI probe finds installed local executables and reports missing binaries cleanly", () => {
    const localProbe = createLocalCliProbe();

    const nodeResult = localProbe.probe("node");
    assert.equal(nodeResult.found, true);
    assert.ok(nodeResult.path && nodeResult.path.length > 0);
    assert.ok(nodeResult.version && nodeResult.version.startsWith("v"));

    const missingResult = localProbe.probe("__linear_mode_nonexistent_cli_xyz__");
    assert.deepEqual(missingResult, { found: false });
  });

  it("local CLI probe handles executables whose --version fails gracefully", () => {
    const probe = createLocalCliProbe((cmd, args) => {
      if (cmd === "which" && args[0] === "custom-tool") {
        return { ok: true, stdout: "/usr/local/bin/custom-tool\n" };
      }
      return { ok: false, stdout: "" };
    });

    const result = probe.probe("custom-tool");
    assert.deepEqual(result, {
      found: true,
      path: "/usr/local/bin/custom-tool",
    });

    const emptyPathProbe = createLocalCliProbe(() => ({
      ok: true,
      stdout: "   \n",
    }));
    assert.deepEqual(emptyPathProbe.probe("blank-tool"), { found: false });
  });

  it("infers vendor consistently from CLI names and model prefixes", () => {
    assert.equal(inferVendorForCliOrModel("claude", "auto"), "anthropic");
    assert.equal(inferVendorForCliOrModel("cursor", "claude-sonnet-4-6"), "anthropic");
    assert.equal(inferVendorForCliOrModel("cursor", "gpt-5.4"), "openai");
    assert.equal(inferVendorForCliOrModel("cursor", "o3-mini"), "openai");
    assert.equal(inferVendorForCliOrModel("agy", "gemini-2.5-pro"), "google");
    assert.equal(inferVendorForCliOrModel("grok", "grok-4"), "xai");
    assert.equal(inferVendorForCliOrModel("kimi", "kimi-k2"), "moonshot");
    assert.equal(inferVendorForCliOrModel("custom-cli", "custom-model"), undefined);
  });
});

describe("Controlled behavioral test harness seams (fakes)", () => {
  it("provides isolated temp git repos with bare origin, commits, worktrees, and cleanup", () => {
    const repo = createTempGitRepo();
    let rootDir = repo.rootDir;
    try {
      const sha1 = repo.commitFile("README.md", "# test\n", "docs: add readme");
      repo.push("main");
      assert.equal(repo.headSha(), sha1);

      const wtPath = join(repo.rootDir, "wt-feature");
      repo.createWorktree(wtPath, "feat/slice-1");
      assert.equal(existsSync(join(wtPath, "README.md")), true);
      const sha2 = repo.commitFile("src.txt", "hello\n", "feat: add src", wtPath);
      assert.notEqual(sha2, sha1);

      repo.removeWorktree(wtPath);
      assert.equal(existsSync(wtPath), false);
    } finally {
      repo.cleanup();
    }
    assert.equal(existsSync(rootDir), false);

    const emptyRepo = createTempGitRepo({ empty: true });
    try {
      assert.equal(emptyRepo.headSha(), null);
    } finally {
      emptyRepo.cleanup();
    }
  });

  it("simulates Herdr worktrees, agent states, bounded wait timeouts, panes, and notifications", () => {
    const herdr = createFakeHerdr();
    herdr.worktrees.create({ name: "wt-1", path: "/tmp/wt-1", branch: "feat/1" });
    assert.equal(herdr.worktrees.list().length, 1);

    herdr.agents.register({ id: "agent-1", kind: "codex", paneId: "w1:p2", state: "working" });
    herdr.panes.appendOutput("w1:p2", "compiling...\n");
    assert.equal(herdr.agents.read("agent-1"), "compiling...\n");

    const timedOut = herdr.agents.wait("agent-1", { timeoutMs: 100 });
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.state, "working");

    herdr.agents.setState("agent-1", "done");
    const completed = herdr.agents.wait("agent-1", { timeoutMs: 100 });
    assert.equal(completed.timedOut, false);
    assert.equal(completed.state, "done");

    herdr.notifications.show({ title: "Linear Mode", body: "Digest ready", sound: "done" });
    assert.equal(herdr.notifications.list().length, 1);

    herdr.panes.close("w1:p2");
    herdr.worktrees.remove("wt-1");
    assert.equal(herdr.worktrees.list().length, 0);
  });

  it("simulates patmat spawn, messaging, ACK cards, and creator-pane dismiss ownership", () => {
    const patmat = createFakePatmat();
    const spawned = patmat.spawn({
      kind: "codex",
      name: "impl-1",
      fullName: "impl-1",
      cwd: "/tmp/wt-1",
      role: "Implementer",
      creatorPaneId: "w1:p1",
      env: { GH_TOKEN: undefined },
    });
    assert.equal(spawned.env.GH_TOKEN, undefined);

    patmat.card({ agent: "impl-1", name: "impl-1", role: "Implementer", doing: "ACK ticket #2" });
    assert.equal(patmat.who()[0]?.doing, "ACK ticket #2");

    const askId = patmat.ask({ from: "coord", target: "impl-1", subject: "run", body: "start" });
    patmat.reply({ from: "impl-1", target: "coord", re: askId, body: "ACK" });
    assert.equal(patmat.messages.length, 2);

    const wrongOwner = patmat.dismiss({ callerPaneId: "w1:p9", fullName: "impl-1" });
    assert.equal(wrongOwner.ok, false);

    const rightOwner = patmat.dismiss({ callerPaneId: "w1:p1", fullName: "impl-1" });
    assert.equal(rightOwner.ok, true);
  });

  it("simulates gh pagination (>30 issues), SHA-bound PR merge, and Merge Queue state", () => {
    const gh = createFakeGh();
    for (let i = 1; i <= 35; i++) {
      gh.createIssue({ title: `Ticket ${i}`, body: `Body ${i}`, labels: ["ready-for-agent"] });
    }
    const page1 = gh.listIssues({ state: "open", page: 1 });
    const page2 = gh.listIssues({ state: "open", page: 2 });
    assert.equal(page1.length, 30);
    assert.equal(page2.length, 5);

    gh.setBranchProtection("main", {
      requiredApprovals: 0,
      allowSquashMerge: true,
      requireMergeQueue: true,
      requiredChecks: ["ci/test"],
    });
    const pr = gh.createPr({
      title: "feat: ticket 1",
      body: "Closes #1",
      headBranch: "ticket/1",
      headSha: "sha-aaa",
      baseBranch: "main",
      baseSha: "base-111",
    });
    gh.setCheckRuns(pr.number, [{ name: "ci/test", conclusion: "success" }]);

    const staleMerge = gh.mergePr(pr.number, {
      method: "squash",
      matchHeadCommit: "sha-stale",
    });
    assert.equal(staleMerge.ok, false);

    const queuedMerge = gh.mergePr(pr.number, {
      method: "squash",
      matchHeadCommit: "sha-aaa",
    });
    assert.equal(queuedMerge.ok, true);
    assert.equal(gh.viewPr(pr.number)?.state, "QUEUED");

    gh.completeMergeQueue(pr.number, "landed-sha-999");
    assert.equal(gh.viewPr(pr.number)?.state, "MERGED");
    assert.equal(gh.viewPr(pr.number)?.mergeCommitSha, "landed-sha-999");
  });
});
