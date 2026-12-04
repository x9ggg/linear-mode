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
  DEFAULT_RED_LINE_POLICY,
  mergeConfigs,
  parseConfig,
  parseRepoOverride,
} from "../src/config/setup.ts";
import type { LinearModeConfig, ModelTierConfig } from "../src/domain/types.ts";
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

function makeTier(
  cli: string,
  model: string,
  extra: Partial<ModelTierConfig> = {},
): ModelTierConfig {
  return {
    cli,
    model,
    reasoningBudget: "high",
    afkArgs: "auto",
    ...extra,
  };
}

function makeValidConfig(): LinearModeConfig {
  return {
    schemaVersion: 1,
    roles: {
      Coordinator: {
        primary: makeTier("claude", "claude-opus-4-6"),
        secondary: makeTier("codex", "gpt-5.4", {
          afkArgs: ["--approval-mode", "full-auto"],
        }),
      },
      Researcher: {
        primary: makeTier("agy", "gemini-2.5-pro", { reasoningBudget: "medium" }),
        secondary: makeTier("codex", "gpt-5.4", { reasoningBudget: "medium" }),
      },
      Implementer: {
        primary: makeTier("codex", "gpt-5.4"),
        secondary: makeTier("claude", "claude-sonnet-4-6", {
          afkArgs: "inherit-parent",
        }),
      },
      Reviewer: [
        {
          seatId: "spec-reviewer",
          primary: makeTier("claude", "claude-opus-4-6"),
          secondary: makeTier("grok", "grok-4"),
        },
        {
          seatId: "security-reviewer",
          primary: makeTier("codex", "gpt-5.4"),
          secondary: makeTier("agy", "gemini-2.5-pro"),
        },
      ],
      Verifier: [
        {
          seatId: "runtime-verifier",
          primary: makeTier("agy", "gemini-2.5-pro", { reasoningBudget: "low" }),
          secondary: makeTier("grok", "grok-4", { reasoningBudget: "low" }),
        },
      ],
    },
    redLine: {
      ...DEFAULT_RED_LINE_POLICY,
      categoryRules: {
        ...DEFAULT_RED_LINE_POLICY.categoryRules,
        production_deploy_pipeline: "always_human",
      },
      absoluteProtectedPaths: [".github/workflows/**", "infra/prod/**"],
      customRules: { billing_ledger: "always_human", public_docs: "require_spec" },
      blockWorkflowChanges: true,
    },
    modelAliases: { opus: "claude-opus-4-6" },
    cliDefaultModels: { codex: "gpt-5.4" },
  };
}

describe("Config boundary parsing & validation", () => {
  it("parses and validates a complete 5-Role dual-tier config with auto, inherit-parent, and custom afkArgs", () => {
    const raw = makeValidConfig();
    const parsed = parseConfig(raw);

    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.value.schemaVersion, 1);
    assert.equal(parsed.value.roles.Reviewer.length, 2);
    assert.equal(parsed.value.roles.Implementer.secondary.afkArgs, "inherit-parent");
    assert.deepEqual(parsed.value.roles.Coordinator.secondary.afkArgs, [
      "--approval-mode",
      "full-auto",
    ]);
    assert.deepEqual(parsed.value.redLine.absoluteProtectedPaths, [
      ".github/workflows/**",
      "infra/prod/**",
    ]);
  });

  it("rejects malformed root, schemaVersion, roles, model tiers, and redLine with structured validation issues", () => {
    const nonObj = parseConfig("not-an-object");
    assert.equal(nonObj.ok, false);

    const invalid = parseConfig({
      schemaVersion: 2,
      roles: {
        Coordinator: {
          primary: {
            cli: " ",
            model: "",
            reasoningBudget: "ultra",
            afkArgs: [""],
            vendor: "",
            quotaPool: 123,
          },
          secondary: null,
        },
        Researcher: "bad",
        Implementer: {
          primary: makeTier("codex", "gpt-5.4", { afkArgs: 42 as unknown as "auto" }),
          secondary: makeTier("claude", "claude-opus-4-6"),
        },
        Reviewer: [],
        Verifier: [
          {
            seatId: "v1",
            primary: makeTier("agy", "gemini-2.5-pro"),
            secondary: makeTier("grok", "grok-4"),
          },
          {
            seatId: "v1",
            primary: makeTier("codex", "gpt-5.4"),
            secondary: makeTier("claude", "claude-opus-4-6"),
          },
        ],
      },
      redLine: {
        categoryRules: {
          auth_permissions_secrets: "invalid_level",
        },
        absoluteProtectedPaths: [""],
        customRules: { "": "always_human", ruleA: "bad" },
        blockWorkflowChanges: "yes",
      },
      modelAliases: { opus: "" },
      cliDefaultModels: "bad",
    });

    assert.equal(invalid.ok, false);
    if (invalid.ok) return;
    const paths = invalid.errors.map((e) => e.path);
    assert.ok(paths.includes("schemaVersion"));
    assert.ok(paths.includes("roles.Coordinator.primary.cli"));
    assert.ok(paths.includes("roles.Coordinator.primary.model"));
    assert.ok(paths.includes("roles.Coordinator.primary.reasoningBudget"));
    assert.ok(paths.includes("roles.Coordinator.primary.afkArgs"));
    assert.ok(paths.includes("roles.Coordinator.primary.vendor"));
    assert.ok(paths.includes("roles.Coordinator.primary.quotaPool"));
    assert.ok(paths.includes("roles.Coordinator.secondary"));
    assert.ok(paths.includes("roles.Reviewer"));
    assert.ok(paths.includes("roles.Verifier[1].seatId"));
    assert.ok(paths.includes("redLine.categoryRules.auth_permissions_secrets"));
    assert.ok(paths.includes("redLine.absoluteProtectedPaths[0]"));
    assert.ok(paths.includes("redLine.blockWorkflowChanges"));
    assert.ok(paths.includes("modelAliases.opus"));
    assert.ok(paths.includes("cliDefaultModels"));
  });

  it("parses valid partial repo overrides and rejects invalid override shapes", () => {
    const okOverride = parseRepoOverride({
      roles: {
        Implementer: {
          primary: makeTier("claude", "claude-opus-4-6"),
          secondary: makeTier("codex", "gpt-5.4"),
        },
      },
      redLine: {
        additionalProtectedPaths: ["payments/**"],
        categoryRules: { auth_permissions_secrets: "always_human" },
      },
    });
    assert.equal(okOverride.ok, true);

    const badOverride = parseRepoOverride({
      redLine: {
        additionalProtectedPaths: [123],
        blockWorkflowChanges: "false",
      },
    });
    assert.equal(badOverride.ok, false);
  });
});

describe("Global + per-repo config merge and Red Line guard", () => {
  it("merges partial role overrides and allows tightening global Red Line rules", () => {
    const globalConfig: LinearModeConfig = {
      ...makeValidConfig(),
      redLine: {
        categoryRules: {
          auth_permissions_secrets: "require_spec",
          destructive_db_migration: "require_spec",
          production_deploy_pipeline: "require_spec",
          breaking_external_api: "allow",
          new_paid_dependency: "require_spec",
        },
        absoluteProtectedPaths: ["infra/prod/**"],
        customRules: { deploy_keys: "require_spec" },
        blockWorkflowChanges: false,
      },
    };

    const result = mergeConfigs(globalConfig, {
      roles: {
        Implementer: {
          primary: makeTier("claude", "claude-opus-4-6"),
          secondary: makeTier("codex", "gpt-5.4"),
        },
      },
      redLine: {
        categoryRules: {
          auth_permissions_secrets: "always_human",
          breaking_external_api: "require_spec",
        },
        additionalProtectedPaths: ["db/migrations/**", "infra/prod/**"],
        customRules: {
          deploy_keys: "always_human",
          billing_core: "always_human",
        },
        blockWorkflowChanges: true,
      },
      modelAliases: { sonnet: "claude-sonnet-4-6" },
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.config.roles.Implementer.primary.cli, "claude");
    assert.equal(result.config.roles.Coordinator.primary.cli, "claude");
    assert.equal(
      result.config.redLine.categoryRules.auth_permissions_secrets,
      "always_human",
    );
    assert.equal(
      result.config.redLine.categoryRules.breaking_external_api,
      "require_spec",
    );
    assert.deepEqual(result.config.redLine.absoluteProtectedPaths, [
      "db/migrations/**",
      "infra/prod/**",
    ]);
    assert.equal(result.config.redLine.customRules.deploy_keys, "always_human");
    assert.equal(result.config.redLine.customRules.billing_core, "always_human");
    assert.equal(result.config.redLine.blockWorkflowChanges, true);
    assert.equal(result.config.modelAliases.opus, "claude-opus-4-6");
    assert.equal(result.config.modelAliases.sonnet, "claude-sonnet-4-6");
  });

  it("rejects per-repo attempts to relax global Red Line rules and requires explicit Startup Gate confirmation", () => {
    const globalConfig = makeValidConfig();

    const result = mergeConfigs(globalConfig, {
      redLine: {
        categoryRules: {
          auth_permissions_secrets: "allow",
          production_deploy_pipeline: "require_spec",
        },
        absoluteProtectedPaths: [".github/workflows/**"], // dropped infra/prod/**
        customRules: {
          billing_ledger: "require_spec",
        },
        blockWorkflowChanges: false,
      },
    });

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.reason, "red_line_relaxation_rejected");
    assert.equal(result.requiresStartupGateConfirmation, true);
    assert.match(result.message, /startup gate/i);

    const violatedRules = result.violations.map((v) => v.rule);
    assert.ok(violatedRules.includes("categoryRules.auth_permissions_secrets"));
    assert.ok(violatedRules.includes("categoryRules.production_deploy_pipeline"));
    assert.ok(violatedRules.includes("absoluteProtectedPaths"));
    assert.ok(violatedRules.includes("customRules.billing_ledger"));
    assert.ok(violatedRules.includes("blockWorkflowChanges"));
  });
});

