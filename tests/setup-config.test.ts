import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLocalCliProbe,
  detectInstalledClis,
  inferVendorForCliOrModel,
} from "../src/adapters/cli-probe.ts";
import {
  DEFAULT_RED_LINE_POLICY,
  evaluateConfigWarnings,
  loadConfigFile,
  mergeConfigs,
  parseConfig,
  parseRepoOverride,
  runSetupLinearMode,
  saveConfigIdempotent,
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
      "   ",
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

    const minimalProbe = { probe: () => ({ found: true }) };
    const minimalDetected = await detectInstalledClis(minimalProbe, ["codex"]);
    assert.equal(minimalDetected[0]?.path, "codex");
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
        return "/usr/local/bin/custom-tool\n";
      }
      return undefined;
    });

    const result = probe.probe("custom-tool");
    assert.deepEqual(result, {
      found: true,
      path: "/usr/local/bin/custom-tool",
    });

    const emptyPathProbe = createLocalCliProbe(() => "   \n");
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
          afkArgs: ["--approval-mode", "full-auto", "--flag", "a"],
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
    cliDefaultModels: { claude: "claude-opus-4-6", codex: "gpt-5.4" },
  };
}

describe("Config boundary parsing & validation", () => {
  it("parses and validates a complete 5-Role dual-tier config with auto, inherit-parent, and custom afkArgs", () => {
    const raw = {
      ...makeValidConfig(),
      redLine: {
        ...makeValidConfig().redLine,
        absoluteProtectedPaths: ["infra/prod/**", ".github/workflows/**", "infra/prod/**"],
      },
    };
    const parsed = parseConfig(raw);

    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.value.schemaVersion, 1);
    assert.equal(parsed.value.roles.Reviewer.length, 2);
    assert.equal(parsed.value.roles.Implementer.secondary.afkArgs, "inherit-parent");
    assert.deepEqual(parsed.value.roles.Coordinator.secondary.afkArgs, [
      "--approval-mode",
      "full-auto",
      "--flag",
      "a",
    ]);
    assert.deepEqual(parsed.value.redLine.absoluteProtectedPaths, [
      ".github/workflows/**",
      "infra/prod/**",
    ]);

    // Single validation error fails cleanly (catches off-by-one error count checks)
    const singleErr = parseConfig({ ...raw, schemaVersion: 2 });
    assert.equal(singleErr.ok, false);
    if (!singleErr.ok) {
      assert.equal(singleErr.errors.length, 1);
      assert.equal(singleErr.errors[0]?.path, "schemaVersion");
    }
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
          unknown_category: "always_human",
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
    assert.ok(paths.includes("redLine.categoryRules.unknown_category"));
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
        additionalProtectedPaths: ["z-payments/**", "a-secrets/**", "a-secrets/**"],
        categoryRules: { auth_permissions_secrets: "always_human" },
      },
    });
    assert.equal(okOverride.ok, true);
    if (okOverride.ok) {
      assert.equal(okOverride.value.roles?.Implementer?.primary.cli, "claude");
      assert.equal(
        okOverride.value.redLine?.categoryRules?.auth_permissions_secrets,
        "always_human",
      );
      assert.deepEqual(okOverride.value.redLine?.additionalProtectedPaths, [
        "a-secrets/**",
        "z-payments/**",
      ]);
    }

    const badOverride = parseRepoOverride({
      redLine: {
        additionalProtectedPaths: [123],
        blockWorkflowChanges: "false",
      },
    });
    assert.equal(badOverride.ok, false);

    assert.equal(parseRepoOverride(null).ok, false);
    assert.equal(parseRepoOverride({ roles: "bad", redLine: "bad" }).ok, false);

    const fullOverride = parseRepoOverride({
      roles: {
        Reviewer: [
          {
            seatId: "r-override",
            primary: makeTier("claude", "claude-opus-4-6"),
            secondary: makeTier("codex", "gpt-5.4"),
          },
        ],
      },
      redLine: {
        absoluteProtectedPaths: ["infra/prod/**", "billing/**"],
        customRules: { audit_trail: "always_human" },
        blockWorkflowChanges: true,
      },
      modelAliases: { fast: "gpt-5.4" },
      cliDefaultModels: { grok: "grok-4" },
    });
    assert.equal(fullOverride.ok, true);
    if (fullOverride.ok) {
      assert.equal(fullOverride.value.roles?.Reviewer?.[0]?.seatId, "r-override");
      assert.deepEqual(fullOverride.value.redLine?.absoluteProtectedPaths, [
        "billing/**",
        "infra/prod/**",
      ]);
      assert.equal(fullOverride.value.redLine?.customRules?.audit_trail, "always_human");
      assert.equal(fullOverride.value.redLine?.blockWorkflowChanges, true);
      assert.equal(fullOverride.value.modelAliases?.fast, "gpt-5.4");
      assert.equal(fullOverride.value.cliDefaultModels?.grok, "grok-4");
    }

    // Additional boundary cases on parseConfig
    const missingTop = parseConfig({
      schemaVersion: 1,
      roles: null,
      redLine: null,
      modelAliases: { " ": "x" },
    });
    assert.equal(missingTop.ok, false);

    const badSubStructures = parseConfig({
      ...makeValidConfig(),
      roles: {
        ...makeValidConfig().roles,
        Reviewer: ["not-a-seat"],
      },
      redLine: {
        categoryRules: "not-a-map",
        absoluteProtectedPaths: "not-an-array",
        blockWorkflowChanges: true,
      },
    });
    assert.equal(badSubStructures.ok, false);

    // Optional fields omitted default cleanly
    const minimalOptional = parseConfig({
      schemaVersion: 1,
      roles: makeValidConfig().roles,
      redLine: {
        categoryRules: DEFAULT_RED_LINE_POLICY.categoryRules,
        absoluteProtectedPaths: [],
        blockWorkflowChanges: false,
      },
    });
    assert.equal(minimalOptional.ok, true);
    if (minimalOptional.ok) {
      assert.deepEqual(minimalOptional.value.redLine.customRules, {});
      assert.deepEqual(minimalOptional.value.modelAliases, {});
      assert.deepEqual(minimalOptional.value.cliDefaultModels, {});
    }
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
          destructive_db_migration: "require_spec", // equal strictness allowed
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
    assert.equal(result.config.schemaVersion, 1);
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

    // Merging with no redLine override inherits global policy unchanged; superset paths allowed
    const inheritRedLine = mergeConfigs(globalConfig, {
      cliDefaultModels: { grok: "grok-4" },
    });
    assert.equal(inheritRedLine.ok, true);
    if (inheritRedLine.ok) {
      assert.deepEqual(inheritRedLine.config.redLine, globalConfig.redLine);
      assert.equal(inheritRedLine.config.cliDefaultModels.grok, "grok-4");
    }

    const supersetPaths = mergeConfigs(globalConfig, {
      redLine: {
        absoluteProtectedPaths: ["infra/prod/**", "payments/**"],
      },
    });
    assert.equal(supersetPaths.ok, true);
    if (supersetPaths.ok) {
      assert.deepEqual(supersetPaths.config.redLine.absoluteProtectedPaths, [
        "infra/prod/**",
        "payments/**",
      ]);
    }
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

describe("Static self-check warnings (fake heterogeneity & same vendor/quota pool)", () => {
  it("emits zero warnings for a genuinely heterogeneous cross-vendor configuration", () => {
    const config = makeValidConfig();
    const warnings = evaluateConfigWarnings(config);
    assert.deepEqual(warnings, []);
  });

  it("detects Reviewer fake heterogeneity across aliases, inherit-parent, auto defaults, and cross-CLI same model", () => {
    const base = makeValidConfig();
    const config: LinearModeConfig = {
      ...base,
      modelAliases: {
        opus: "claude-opus-4-6",
        "best-claude": "opus",
      },
      cliDefaultModels: {
        claude: "claude-opus-4-6",
        codex: "gpt-5.4",
      },
      roles: {
        ...base.roles,
        Reviewer: [
          {
            seatId: "seat-alias",
            primary: makeTier("claude", "best-claude"),
            secondary: makeTier("codex", "auto"),
          },
          {
            seatId: "seat-cross-cli",
            primary: makeTier("cursor", "claude-opus-4-6"),
            secondary: makeTier("codex", "gpt-5.4"),
          },
          {
            seatId: "seat-inherited",
            primary: makeTier("inherit-parent", "inherit-parent"),
            secondary: makeTier("grok", "grok-4"),
          },
        ],
      },
    };

    const warnings = evaluateConfigWarnings(config, {
      parentSession: { cli: "claude", model: "claude-opus-4-6" },
    });

    const fakeWarnings = warnings.filter(
      (w) => w.code === "reviewer_fake_heterogeneity",
    );
    assert.equal(fakeWarnings.length, 2);

    const primaryFake = fakeWarnings.find((w) => w.tier === "primary");
    assert.ok(primaryFake);
    assert.equal(primaryFake.effectiveModel, "claude-opus-4-6");
    assert.deepEqual(primaryFake.seatIds, [
      "seat-alias",
      "seat-cross-cli",
      "seat-inherited",
    ]);

    const secondaryFake = fakeWarnings.find((w) => w.tier === "secondary");
    assert.ok(secondaryFake);
    assert.equal(secondaryFake.effectiveModel, "gpt-5.4");
    assert.deepEqual(secondaryFake.seatIds, ["seat-alias", "seat-cross-cli"]);

    // Exactly 2 Reviewer seats resolving to the same model MUST trigger fake heterogeneity
    const twoSeatFake = evaluateConfigWarnings({
      ...base,
      cliDefaultModels: {},
      roles: {
        ...base.roles,
        Reviewer: [
          {
            seatId: "r-a",
            primary: makeTier("claude", "auto"),
            secondary: makeTier("codex", "gpt-5.4"),
          },
          {
            seatId: "r-b",
            primary: makeTier("claude", "claude-opus-4-6"),
            secondary: makeTier("grok", "grok-4"),
          },
        ],
      },
    });
    assert.ok(
      twoSeatFake.some(
        (w) =>
          w.code === "reviewer_fake_heterogeneity" &&
          w.tier === "primary" &&
          w.effectiveModel === "claude-opus-4-6",
      ),
    );
  });

  it("warns when a Role's Primary and Secondary ModelTier share the same vendor or quota pool", () => {
    const base = makeValidConfig();
    const config: LinearModeConfig = {
      ...base,
      roles: {
        ...base.roles,
        Coordinator: {
          // Same inferred vendor (openai)
          primary: makeTier("codex", "gpt-5.4"),
          secondary: makeTier("cursor", "o3-mini"),
        },
        Implementer: {
          // Different vendors, but same explicit quotaPool
          primary: makeTier("claude", "claude-opus-4-6", {
            quotaPool: "corp-gateway",
          }),
          secondary: makeTier("codex", "gpt-5.4", {
            quotaPool: "CORP-GATEWAY",
          }),
        },
        Verifier: [
          {
            seatId: "v-same",
            primary: makeTier("agy", "gemini-2.5-pro", {
              vendor: "google",
              quotaPool: "gcp-team",
            }),
            secondary: makeTier("gemini", "gemini-2.5-flash", {
              vendor: "google",
              quotaPool: "gcp-team",
            }),
          },
        ],
      },
    };

    const warnings = evaluateConfigWarnings(config);
    const poolWarnings = warnings.filter(
      (w) => w.code === "same_vendor_or_quota_pool",
    );

    assert.equal(poolWarnings.length, 3);
    const coordWarn = poolWarnings.find((w) => w.role === "Coordinator");
    assert.equal(coordWarn?.sharedVendor, "openai");
    assert.equal(coordWarn?.sharedQuotaPool, undefined);
    assert.match(coordWarn?.message ?? "", /^Coordinator Primary.*vendor "openai"\.$/);

    const implWarn = poolWarnings.find((w) => w.role === "Implementer");
    assert.equal(implWarn?.sharedVendor, undefined);
    assert.equal(implWarn?.sharedQuotaPool, "corp-gateway");
    assert.match(implWarn?.message ?? "", /^Implementer Primary.*quota pool "corp-gateway"\.$/);

    const verWarn = poolWarnings.find((w) => w.role === "Verifier");
    assert.equal(verWarn?.seatId, "v-same");
    assert.equal(verWarn?.sharedVendor, "google");
    assert.equal(verWarn?.sharedQuotaPool, "gcp-team");
    assert.match(
      verWarn?.message ?? "",
      /^Verifier\[v-same\] Primary.*vendor "google" and quota pool "gcp-team"\.$/,
    );
  });

  it("handles cyclic aliases safely and warns on missing installed CLIs when detectedClis is supplied", () => {
    const base = makeValidConfig();
    const config: LinearModeConfig = {
      ...base,
      modelAliases: { a: "b", b: "a" },
      roles: {
        ...base.roles,
        Reviewer: [
          {
            seatId: "r1",
            primary: makeTier("claude", "a"),
            secondary: makeTier("codex", "gpt-5.4"),
          },
          {
            seatId: "r2",
            primary: makeTier("grok", "grok-4"),
            secondary: makeTier("agy", "gemini-2.5-pro"),
          },
        ],
      },
    };

    const warnings = evaluateConfigWarnings(config, {
      detectedClis: [
        { cli: "codex", path: "/bin/codex", vendor: "openai", defaultModel: "gpt-5.4" },
      ],
    });
    const missingCliWarnings = warnings.filter((w) => w.code === "cli_not_installed");
    assert.ok(
      missingCliWarnings.some(
        (w) => w.role === "Reviewer" && w.seatId === "r1" && w.cli === "claude",
      ),
    );
    assert.ok(missingCliWarnings.some((w) => w.cli === "grok"));
    assert.ok(!missingCliWarnings.some((w) => w.cli === "codex"));
  });

  it("resolves auto models via detectedClis, known CLI metadata, and unknown fallback, and inherits parent vendor/quotaPool", () => {
    const base = makeValidConfig();
    const config: LinearModeConfig = {
      ...base,
      cliDefaultModels: {},
      roles: {
        ...base.roles,
        Coordinator: {
          primary: makeTier("inherit-parent", "inherit-parent"),
          secondary: makeTier("custom-cli", "custom-model", {
            vendor: "acme-ai",
            quotaPool: "shared-pool",
          }),
        },
        Reviewer: [
          {
            seatId: "auto-detected-1",
            primary: makeTier("custom-detected", "auto"),
            secondary: makeTier("claude", "auto"),
          },
          {
            seatId: "auto-detected-2",
            primary: makeTier("custom-detected", "custom-model-v2"),
            secondary: makeTier("claude", "claude-opus-4-6"),
          },
          {
            seatId: "auto-unknown-1",
            primary: makeTier("mystery-cli", "auto"),
            secondary: makeTier("grok", "grok-4"),
          },
          {
            seatId: "auto-unknown-2",
            primary: makeTier("mystery-cli", "auto"),
            secondary: makeTier("codex", "gpt-5.4"),
          },
        ],
      },
    };

    const warnings = evaluateConfigWarnings(config, {
      parentSession: {
        cli: "custom-parent",
        model: "parent-model",
        vendor: "ACME-AI",
        quotaPool: "SHARED-POOL",
      },
      detectedClis: [
        {
          cli: "custom-detected",
          path: "/bin/custom-detected",
          defaultModel: "custom-model-v2",
        },
      ],
    });

    const fakes = warnings.filter((w) => w.code === "reviewer_fake_heterogeneity");
    assert.ok(
      fakes.some(
        (w) =>
          w.tier === "primary" &&
          w.effectiveModel === "custom-model-v2" &&
          w.seatIds.length === 2,
      ),
    );
    assert.ok(
      fakes.some(
        (w) =>
          w.tier === "primary" &&
          w.effectiveModel === "mystery-cli:auto" &&
          w.seatIds.length === 2,
      ),
    );
    assert.ok(
      fakes.some(
        (w) =>
          w.tier === "secondary" &&
          w.effectiveModel === "claude-opus-4-6" &&
          w.seatIds.length === 2,
      ),
    );

    const coordPoolWarn = warnings.find(
      (w) => w.code === "same_vendor_or_quota_pool" && w.role === "Coordinator",
    );
    assert.equal(coordPoolWarn?.sharedVendor, "acme-ai");
    assert.equal(coordPoolWarn?.sharedQuotaPool, "shared-pool");

    // Without parentSession, inherit-parent does NOT throw or inherit vendor/quotaPool;
    // and inheriting only cli (not model) does NOT inherit parent vendor/quotaPool.
    const noParentWarnings = evaluateConfigWarnings({
      ...base,
      roles: {
        ...base.roles,
        Coordinator: {
          primary: makeTier("inherit-parent", "inherit-parent"),
          secondary: makeTier("custom-cli", "custom-model", {
            vendor: "acme-ai",
            quotaPool: "shared-pool",
          }),
        },
        Researcher: {
          primary: makeTier("inherit-parent", "custom-other"),
          secondary: makeTier("custom-cli", "custom-model", {
            vendor: "acme-ai",
            quotaPool: "shared-pool",
          }),
        },
      },
    });
    assert.equal(
      noParentWarnings.some(
        (w) => w.code === "same_vendor_or_quota_pool" && w.role === "Coordinator",
      ),
      false,
    );

    const partialInheritWarnings = evaluateConfigWarnings(
      {
        ...base,
        roles: {
          ...base.roles,
          Researcher: {
            primary: makeTier("inherit-parent", "custom-other"),
            secondary: makeTier("custom-cli", "custom-model", {
              vendor: "acme-ai",
              quotaPool: "shared-pool",
            }),
          },
        },
      },
      {
        parentSession: {
          cli: "claude",
          model: "parent-model",
          vendor: "acme-ai",
          quotaPool: "shared-pool",
        },
        detectedClis: [
          { cli: "codex", path: "/bin/codex", vendor: "openai", defaultModel: "gpt-5.4" },
          { cli: "agy", path: "/bin/agy", vendor: "google", defaultModel: "gemini-2.5-pro" },
          { cli: "grok", path: "/bin/grok", vendor: "xai", defaultModel: "grok-4" },
          { cli: "custom-cli", path: "/bin/custom-cli" },
        ],
      },
    );
    assert.equal(
      partialInheritWarnings.some(
        (w) => w.code === "same_vendor_or_quota_pool" && w.role === "Researcher",
      ),
      false,
    );
    // Inherited CLI ("claude") is resolved and checked against detectedClis
    assert.ok(
      partialInheritWarnings.some(
        (w) =>
          w.code === "cli_not_installed" &&
          w.role === "Researcher" &&
          w.cli === "claude",
      ),
    );
  });
});

describe("End-to-end /setup-linear-mode flow & idempotent persistence", () => {
  it("auto-probes CLIs, generates a valid 5-Role config, persists idempotently, and reloads cleanly", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "linear-mode-setup-"));
    const globalPath = join(tempDir, "global", "config.json");
    try {
      const probe = createFakeCliProbe({
        codex: { path: "/usr/local/bin/codex", version: "0.9.0" },
        agy: { path: "/usr/local/bin/agy", version: "1.0.0" },
        grok: { path: "/usr/local/bin/grok", version: "0.4.0" },
      });

      const first = await runSetupLinearMode({
        cliProbe: probe,
        globalConfigPath: globalPath,
      });
      assert.equal(first.ok, true);
      if (!first.ok) return;
      assert.equal(first.detectedClis.length, 3);
      assert.equal(first.effectiveConfig.roles.Coordinator.primary.vendor, "openai");
      assert.equal(first.effectiveConfig.roles.Reviewer.length, 2);
      assert.equal(first.warnings.length, 0);
      assert.equal(first.writes.global?.changed, true);
      assert.equal(first.writes.repo, undefined);

      // Supplying repoConfigPath without repoOverrideInput must NOT write a repo file
      const noOverrideRepoPath = join(tempDir, "repo-unused.json");
      const noOverrideRun = await runSetupLinearMode({
        cliProbe: createFakeCliProbe({
          codex: { path: "/usr/local/bin/codex", version: "0.9.0" },
          agy: { path: "/usr/local/bin/agy", version: "1.0.0" },
        }),
        repoConfigPath: noOverrideRepoPath,
      });
      assert.equal(noOverrideRun.ok, true);
      if (noOverrideRun.ok) {
        assert.equal(noOverrideRun.writes.repo, undefined);
      }
      assert.equal(existsSync(noOverrideRepoPath), false);

      const bytesAfterFirst = readFileSync(globalPath, "utf8");

      // Second identical run is byte-for-byte idempotent
      const second = await runSetupLinearMode({
        cliProbe: createFakeCliProbe({
          codex: { path: "/usr/local/bin/codex", version: "0.9.0" },
          agy: { path: "/usr/local/bin/agy", version: "1.0.0" },
          grok: { path: "/usr/local/bin/grok", version: "0.4.0" },
        }),
        globalConfigPath: globalPath,
      });
      assert.equal(second.ok, true);
      if (!second.ok) return;
      assert.equal(second.writes.global?.changed, false);
      assert.equal(readFileSync(globalPath, "utf8"), bytesAfterFirst);

      // Reload persisted file through boundary validator
      const loaded = loadConfigFile(globalPath);
      assert.equal(loaded.ok, true);
      if (loaded.ok) {
        assert.deepEqual(loaded.value, first.effectiveConfig);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("handles single installed CLI with same-vendor warnings and rejects when zero CLIs are installed", async () => {
    const single = await runSetupLinearMode({
      cliProbe: createFakeCliProbe({
        codex: { path: "/usr/local/bin/codex" },
      }),
    });
    assert.equal(single.ok, true);
    if (single.ok) {
      assert.equal(single.effectiveConfig.roles.Reviewer.length, 1);
      assert.ok(
        single.warnings.some((w) => w.code === "same_vendor_or_quota_pool"),
      );
    }

    const none = await runSetupLinearMode({
      cliProbe: createFakeCliProbe({}),
    });
    assert.equal(none.ok, false);
    if (!none.ok) {
      assert.equal(none.reason, "no_agent_cli_detected");
    }

    // Two same-vendor or custom vendorless CLIs still pick distinct second CLI cleanly
    const sameVendor = await runSetupLinearMode({
      cliProbe: createFakeCliProbe({
        gemini: {},
        agy: {},
      }),
    });
    assert.equal(sameVendor.ok, true);
    if (sameVendor.ok) {
      assert.equal(sameVendor.effectiveConfig.roles.Coordinator.primary.cli, "gemini");
      assert.equal(sameVendor.effectiveConfig.roles.Coordinator.secondary.cli, "agy");
      assert.equal(sameVendor.effectiveConfig.roles.Reviewer.length, 2);
    }

    // Prefer a known distinct-vendor CLI over a vendorless custom CLI for secondary
    const preferKnownDistinctVendor = await runSetupLinearMode({
      cliProbe: createFakeCliProbe({
        codex: {},
        "custom-unknown": {},
        agy: {},
      }),
      candidateClis: ["codex", "custom-unknown", "agy"],
    });
    assert.equal(preferKnownDistinctVendor.ok, true);
    if (preferKnownDistinctVendor.ok) {
      assert.equal(
        preferKnownDistinctVendor.effectiveConfig.roles.Coordinator.secondary.cli,
        "agy",
      );
    }

    const customNoMeta = await runSetupLinearMode({
      cliProbe: createFakeCliProbe({ "custom-a": {}, "custom-b": {} }),
      candidateClis: ["custom-a", "custom-b"],
    });
    assert.equal(customNoMeta.ok, true);
    if (customNoMeta.ok) {
      assert.equal(customNoMeta.effectiveConfig.roles.Coordinator.primary.model, "auto");
      assert.equal(customNoMeta.effectiveConfig.roles.Coordinator.primary.vendor, undefined);
      assert.equal(customNoMeta.effectiveConfig.roles.Coordinator.secondary.cli, "custom-b");
    }

    // runSetupLinearMode passes parentSession into warning evaluation
    const inheritedRun = await runSetupLinearMode({
      cliProbe: createFakeCliProbe({ claude: {}, codex: {}, agy: {}, grok: {} }),
      globalConfigInput: {
        ...makeValidConfig(),
        roles: {
          ...makeValidConfig().roles,
          Reviewer: [
            {
              seatId: "r-parent",
              primary: makeTier("inherit-parent", "inherit-parent"),
              secondary: makeTier("grok", "grok-4"),
            },
            {
              seatId: "r-claude",
              primary: makeTier("claude", "claude-opus-4-6"),
              secondary: makeTier("codex", "gpt-5.4"),
            },
          ],
        },
      },
      parentSession: { cli: "claude", model: "claude-opus-4-6" },
    });
    assert.equal(inheritedRun.ok, true);
    if (inheritedRun.ok) {
      assert.ok(
        inheritedRun.warnings.some(
          (w) => w.code === "reviewer_fake_heterogeneity" && w.tier === "primary",
        ),
      );
    }

    // Invalid explicit inputs return validation_failed
    const badGlobal = await runSetupLinearMode({
      cliProbe: createFakeCliProbe({ codex: {} }),
      globalConfigInput: { schemaVersion: 999 },
    });
    assert.equal(badGlobal.ok, false);
    if (!badGlobal.ok) {
      assert.equal(badGlobal.reason, "validation_failed");
    }

    const badOverride = await runSetupLinearMode({
      cliProbe: createFakeCliProbe({ codex: {} }),
      globalConfigInput: makeValidConfig(),
      repoOverrideInput: { redLine: "not-an-object" },
      parentSession: { cli: "codex", model: "gpt-5.4" },
    });
    assert.equal(badOverride.ok, false);
    if (!badOverride.ok) {
      assert.equal(badOverride.reason, "validation_failed");
    }
  });

  it("runs setup with explicit global config + tightening repo override and rejects Red Line relaxation", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "linear-mode-override-"));
    const globalPath = join(tempDir, "global.json");
    const repoPath = join(tempDir, "repo.json");
    try {
      const probe = createFakeCliProbe({
        claude: {},
        codex: {},
        agy: {},
        grok: {},
      });
      const base = makeValidConfig();

      const okRun = await runSetupLinearMode({
        cliProbe: probe,
        globalConfigInput: base,
        repoOverrideInput: {
          redLine: { additionalProtectedPaths: ["secrets/**"] },
        },
        globalConfigPath: globalPath,
        repoConfigPath: repoPath,
      });
      assert.equal(okRun.ok, true);
      if (!okRun.ok) return;
      assert.ok(
        okRun.effectiveConfig.redLine.absoluteProtectedPaths.includes("secrets/**"),
      );
      assert.equal(okRun.writes.global?.changed, true);
      assert.equal(okRun.writes.repo?.changed, true);

      // Repeat with same override -> idempotent no-op writes
      const repeatRun = await runSetupLinearMode({
        cliProbe: probe,
        globalConfigInput: base,
        repoOverrideInput: {
          redLine: { additionalProtectedPaths: ["secrets/**"] },
        },
        globalConfigPath: globalPath,
        repoConfigPath: repoPath,
      });
      assert.equal(repeatRun.ok, true);
      if (repeatRun.ok) {
        assert.equal(repeatRun.writes.global?.changed, false);
        assert.equal(repeatRun.writes.repo?.changed, false);
      }

      // Attempt Red Line relaxation -> rejected, does not overwrite repo file
      const rejectedRun = await runSetupLinearMode({
        cliProbe: probe,
        globalConfigInput: base,
        repoOverrideInput: {
          redLine: { blockWorkflowChanges: false },
        },
        repoConfigPath: repoPath,
      });
      assert.equal(rejectedRun.ok, false);
      if (!rejectedRun.ok) {
        assert.equal(rejectedRun.reason, "red_line_relaxation_rejected");
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("saveConfigIdempotent produces canonical key order and loadConfigFile reports invalid JSON cleanly", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "linear-mode-idemp-"));
    const filePath = join(tempDir, "cfg.json");
    const badJsonPath = join(tempDir, "bad.json");
    try {
      const cfg = makeValidConfig();
      const w1 = saveConfigIdempotent(filePath, cfg);
      assert.equal(w1.changed, true);
      // Same semantic data with reordered alias keys produces identical serialized output
      const reordered: LinearModeConfig = {
        ...cfg,
        modelAliases: { z: "model-z", a: "model-a" },
      };
      const w2 = saveConfigIdempotent(filePath, reordered);
      assert.equal(w2.changed, true);

      const reorderedSame: LinearModeConfig = {
        ...cfg,
        modelAliases: { a: "model-a", z: "model-z" },
      };
      const w3 = saveConfigIdempotent(filePath, reorderedSame);
      assert.equal(w3.changed, false);

      writeFileSync(badJsonPath, "{not valid json", "utf8");
      const badLoad = loadConfigFile(badJsonPath);
      assert.equal(badLoad.ok, false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("syncs multi-host adapter files idempotently when targetHosts and repoRoot are provided, and validates host sync inputs", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "linear-mode-setup-hosts-"));
    try {
      const probe = createFakeCliProbe({
        claude: { path: "/usr/bin/claude", version: "1.0.0" },
        codex: { path: "/usr/bin/codex", version: "0.9.0" },
      });

      const first = await runSetupLinearMode({
        cliProbe: probe,
        repoRoot: tempDir,
        targetHosts: ["cursor", "claude-code"],
        repoOverrideInput: {
          redLine: { additionalProtectedPaths: ["deploy/**"] },
        },
      });
      assert.equal(first.ok, true);
      if (!first.ok) return;
      assert.ok(first.hostSync);
      assert.deepEqual(first.hostSync.hosts, ["claude-code", "cursor"]);
      assert.equal(first.hostSync.changed, true);
      assert.equal(first.hostSync.files.length, 4);
      assert.equal(existsSync(join(tempDir, ".claude/linear-mode-rules.md")), true);
      assert.equal(existsSync(join(tempDir, ".cursor/rules/linear-mode.mdc")), true);
      assert.match(
        readFileSync(join(tempDir, ".claude/linear-mode-rules.md"), "utf8"),
        /deploy\/\*\*/,
      );

      // Repeat with identical effective config -> idempotent hostSync.changed === false
      const repeat = await runSetupLinearMode({
        cliProbe: probe,
        repoRoot: tempDir,
        targetHosts: ["claude-code", "cursor"],
        repoOverrideInput: {
          redLine: { additionalProtectedPaths: ["deploy/**"] },
        },
      });
      assert.equal(repeat.ok, true);
      if (!repeat.ok) return;
      assert.equal(repeat.hostSync?.changed, false);

      // Omitting repoRoot (or passing blank) when targetHosts is specified -> validation_failed
      for (const badRoot of [undefined, "   "]) {
        const missingRoot = await runSetupLinearMode({
          cliProbe: probe,
          targetHosts: ["claude-code"],
          ...(badRoot !== undefined ? { repoRoot: badRoot } : {}),
        });
        assert.equal(missingRoot.ok, false);
        if (!missingRoot.ok) {
          assert.equal(missingRoot.reason, "validation_failed");
          assert.ok(missingRoot.errors.some((e) => e.path === "repoRoot"));
        }
      }

      // Unsupported or empty targetHosts -> validation_failed cleanly
      for (const badHosts of [[], ["unknown-host"]]) {
        const invalidHost = await runSetupLinearMode({
          cliProbe: probe,
          repoRoot: tempDir,
          targetHosts: badHosts,
        });
        assert.equal(invalidHost.ok, false);
        if (!invalidHost.ok) {
          assert.equal(invalidHost.reason, "validation_failed");
          assert.ok(invalidHost.errors.some((e) => e.path === "targetHosts"));
        }
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});


