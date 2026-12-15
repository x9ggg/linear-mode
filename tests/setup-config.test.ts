import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { createLocalCliProbe } from "../src/adapters/cli-probe.ts";
import {
  renderHostAdapterFiles,
  SUPPORTED_HOSTS as HOST_SYNC_SUPPORTED_HOSTS,
  syncHostAdapters,
} from "../src/adapters/host-sync.ts";
import {
  buildDefaultConfigFromClis,
  DEFAULT_EXECUTION_CONFIG,
  DEFAULT_RED_LINE_POLICY,
  detectInstalledClis,
  evaluateConfigWarnings,
  evaluateRoleVendorDiversity,
  formatDetectedCliLabel,
  inferVendorForCliOrModel,
  listRolePairs,
  loadConfigFile,
  mergeConfigs,
  parseConfig,
  parseRepoOverride,
  resolveExecutionConfig,
  resolveModelTier,
  saveConfigIdempotent,
  serializeCanonicalJson,
  writeFileIdempotentAtomic,
} from "../src/config/config.ts";
import { runSetupLinearMode } from "../src/config/setup.ts";
import {
  type LinearModeConfig,
  type ModelTierConfig,
  type SetupWarning,
  SUPPORTED_HOSTS,
} from "../src/domain/types.ts";
import {
  loadPersistedPlaybookRoutes,
  PlaybookRouterValidationError,
} from "../src/playbook/router.ts";
import { openRunControlPlane } from "../src/state/checkpoint.ts";
import { ensureRunStateDirs, resolveRunStatePaths } from "../src/state/paths.ts";
import {
  createFakeCliProbe,
  createTempGitRepo,
} from "./helpers/fakes.ts";

describe("CLI auto-detection adapter", () => {
  it("detects installed Agent CLIs through an injectable probe without live calls", async () => {
    const fakeProbe = createFakeCliProbe({
      claude: { path: "/usr/local/bin/claude", version: "1.2.3" },
      codex: { path: "/usr/local/bin/codex", version: "0.9.0" },
      agy: { path: "/usr/local/bin/agy", version: "1.5.26" },
      grok: { path: "/usr/local/bin/grok" },
    });

    const detected = await detectInstalledClis(fakeProbe);

    assert.deepEqual(
      detected.map((d) => ({
        cli: d.cli,
        path: d.path,
        displayName: d.displayName,
        multiModel: d.multiModel,
        version: d.version,
        vendor: d.vendor,
        defaultModel: d.defaultModel,
      })),
      [
        {
          cli: "claude",
          path: "/usr/local/bin/claude",
          displayName: "Claude Code",
          multiModel: undefined,
          version: "1.2.3",
          vendor: "anthropic",
          defaultModel: "claude-opus-4-6",
        },
        {
          cli: "codex",
          path: "/usr/local/bin/codex",
          displayName: "Codex CLI",
          multiModel: undefined,
          version: "0.9.0",
          vendor: "openai",
          defaultModel: "gpt-5.4",
        },
        {
          cli: "agy",
          path: "/usr/local/bin/agy",
          displayName: "Antigravity CLI",
          multiModel: true,
          version: "1.5.26",
          vendor: "google",
          defaultModel: "gemini-2.5-pro",
        },
        {
          cli: "grok",
          path: "/usr/local/bin/grok",
          displayName: "Grok CLI",
          multiModel: undefined,
          version: undefined,
          vendor: "xai",
          defaultModel: "grok-4",
        },
      ],
    );
    const [claudeCli, , agyCli] = detected;
    assert.ok(claudeCli !== undefined);
    assert.ok(agyCli !== undefined);
    assert.equal(formatDetectedCliLabel(claudeCli), "claude (Claude Code)");
    assert.equal(
      formatDetectedCliLabel(agyCli),
      "agy (Antigravity CLI, multi-model)",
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
    const customCli = detected[1];
    assert.ok(customCli !== undefined);
    assert.equal(customCli.cli, "my-custom-cli");
    assert.equal(customCli.displayName, undefined);
    assert.equal(customCli.multiModel, undefined);
    assert.equal(customCli.vendor, undefined);
    assert.equal(customCli.defaultModel, undefined);
    assert.equal(formatDetectedCliLabel(customCli), "my-custom-cli");
    assert.deepEqual(fakeProbe.probedClis, [
      "codex",
      "my-custom-cli",
      "missing-cli",
    ]);

    const minimalProbe = { probe: () => ({ found: true }) };
    const minimalDetected = await detectInstalledClis(minimalProbe, ["codex"]);
    assert.equal(minimalDetected[0]?.path, "codex");
  });

  it("local CLI probe finds installed local executables and reports missing binaries cleanly", async () => {
    const localProbe = createLocalCliProbe();

    const nodeResult = await localProbe.probe("node");
    assert.equal(nodeResult.found, true);
    assert.ok(nodeResult.path && nodeResult.path.length > 0);
    assert.ok(nodeResult.version && nodeResult.version.startsWith("v"));

    const missingResult = await localProbe.probe("__linear_mode_nonexistent_cli_xyz__");
    assert.deepEqual(missingResult, { found: false });
  });

  it("local CLI probe handles executables whose --version fails gracefully", async () => {
    const probe = createLocalCliProbe((cmd, args) => {
      if (cmd === "which" && args[0] === "custom-tool") {
        return {
          ok: true,
          exitCode: 0,
          stdout: "/usr/local/bin/custom-tool\n",
          stderr: "",
          timedOut: false,
        };
      }
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "version failed",
        timedOut: false,
      };
    });

    const result = await probe.probe("custom-tool");
    assert.deepEqual(result, {
      found: true,
      path: "/usr/local/bin/custom-tool",
    });

    const emptyPathProbe = createLocalCliProbe(() => ({
      ok: true,
      exitCode: 0,
      stdout: "   \n",
      stderr: "",
      timedOut: false,
    }));
    assert.deepEqual(await emptyPathProbe.probe("blank-tool"), { found: false });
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

describe("Real CLI probe, setup defaults, host-sync decoupling, and router I/O safety", () => {
  it("throws a clear error from buildDefaultConfigFromClis when detectedClis is empty", () => {
    assert.throws(
      () => buildDefaultConfigFromClis([]),
      /requires at least one detected Agent CLI/i,
    );
  });

  it("probes via createLocalCliProbe and syncs host adapters inside a real temp git repo without mutating git history", async () => {
    const repo = createTempGitRepo();
    try {
      const headBefore = repo.headSha();
      const probe = createLocalCliProbe((cmd, args) => {
        if (cmd === "which" && args[0] === "claude") {
          return {
            ok: true,
            exitCode: 0,
            stdout: "/usr/local/bin/claude\n",
            stderr: "",
            timedOut: false,
          };
        }
        if (cmd === "/usr/local/bin/claude" && args[0] === "--version") {
          return {
            ok: true,
            exitCode: 0,
            stdout: "claude 2.1.0\n",
            stderr: "",
            timedOut: false,
          };
        }
        if (cmd === "which" && args[0] === "codex") {
          return {
            ok: true,
            exitCode: 0,
            stdout: "/usr/local/bin/codex\n",
            stderr: "",
            timedOut: false,
          };
        }
        if (cmd === "/usr/local/bin/codex" && args[0] === "--version") {
          return {
            ok: true,
            exitCode: 0,
            stdout: "codex 0.42.0\n",
            stderr: "",
            timedOut: false,
          };
        }
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: "not found",
          timedOut: false,
        };
      });

      const detected = await detectInstalledClis(probe, ["claude", "codex", "missing"]);
      assert.deepEqual(
        detected.map((entry) => ({
          cli: entry.cli,
          version: entry.version,
          vendor: entry.vendor,
        })),
        [
          { cli: "claude", version: "claude 2.1.0", vendor: "anthropic" },
          { cli: "codex", version: "codex 0.42.0", vendor: "openai" },
        ],
      );

      const repoConfigPath = join(repo.workDir, ".linear-mode", "config.json");
      const setup = await runSetupLinearMode({
        cliProbe: probe,
        candidateClis: ["claude", "codex"],
        repoRoot: repo.workDir,
        repoConfigPath,
        repoOverrideInput: {
          execution: { maxParallelTickets: 2, serializeVerification: true },
        },
        targetHosts: ["claude-code", "cursor", "agent-skills"],
      });

      assert.equal(setup.ok, true);
      if (!setup.ok) return;
      assert.equal(setup.effectiveConfig.roles.Coordinator.primary.cli, "claude");
      assert.equal(setup.effectiveConfig.roles.Coordinator.secondary.cli, "codex");
      assert.deepEqual(setup.effectiveConfig.execution, {
        maxParallelTickets: 2,
        serializeVerification: true,
      });
      assert.equal(existsSync(repoConfigPath), true);
      assert.equal(existsSync(join(repo.workDir, ".claude/linear-mode-rules.md")), true);
      assert.equal(existsSync(join(repo.workDir, ".cursor/rules/linear-mode.mdc")), true);
      assert.equal(
        existsSync(join(repo.workDir, ".agents/skills/linear-mode-config.json")),
        true,
      );
      assert.equal(repo.headSha(), headBefore);
    } finally {
      repo.cleanup();
    }
  });

  it("enforces full config validation and canonical JSON determinism through host-sync for all supported hosts", () => {
    assert.deepEqual(HOST_SYNC_SUPPORTED_HOSTS, SUPPORTED_HOSTS);
    assert.equal(
      serializeCanonicalJson({ b: 2, a: [{ z: 1, y: undefined, x: 3 }] }),
      '{\n  "a": [\n    {\n      "x": 3,\n      "z": 1\n    }\n  ],\n  "b": 2\n}\n',
    );
    assert.equal(
      serializeCanonicalJson({ b: 2, a: 1 }),
      '{\n  "a": 1,\n  "b": 2\n}\n',
    );
    const rendered = renderHostAdapterFiles({
      config: makeValidConfig(),
      hosts: [...SUPPORTED_HOSTS],
    });
    assert.equal(rendered.length, 6);
    const badSeatConfig = makeValidConfig();
    const firstSeat = badSeatConfig.roles.Reviewer[0];
    assert.ok(firstSeat !== undefined);
    const invalidCfg: LinearModeConfig = {
      ...badSeatConfig,
      roles: {
        ...badSeatConfig.roles,
        Reviewer: [firstSeat, firstSeat],
      },
    };
    assert.throws(() =>
      renderHostAdapterFiles({
        config: invalidCfg,
        hosts: ["claude-code"],
      }),
    );
  });

  it("propagates OS I/O errors from loadPersistedPlaybookRoutes instead of masking them as corrupt JSON", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "linear-mode-router-io-"));
    try {
      const paths = resolveRunStatePaths({
        runId: "run-router-io",
        stateRoot: tempDir,
      });
      ensureRunStateDirs(paths);
      const controlPlane = openRunControlPlane({
        runId: "run-router-io",
        stateRoot: tempDir,
      });

      // Missing routes file (ENOENT) returns empty store cleanly
      const empty = loadPersistedPlaybookRoutes(controlPlane);
      assert.deepEqual(empty, {
        schemaVersion: 1,
        runId: "run-router-io",
        routes: {},
      });

      // Directory at playbook-routes.json triggers real OS EISDIR error, NOT PlaybookRouterValidationError
      const routesPath = join(paths.runDir, "playbook-routes.json");
      mkdirSync(routesPath);
      assert.throws(
        () => loadPersistedPlaybookRoutes(controlPlane),
        (error: unknown) => {
          assert.equal(error instanceof PlaybookRouterValidationError, false);
          return (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "EISDIR"
          );
        },
      );
      rmSync(routesPath, { recursive: true, force: true });

      // Malformed JSON still raises PlaybookRouterValidationError
      writeFileSync(routesPath, "{not-valid-json", "utf8");
      assert.throws(
        () => loadPersistedPlaybookRoutes(controlPlane),
        (error: unknown) =>
          error instanceof PlaybookRouterValidationError &&
          /malformed JSON/.test(error.message),
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

interface TierOverrides {
  readonly reasoningBudget?: ModelTierConfig["reasoningBudget"];
  readonly afkArgs?: ModelTierConfig["afkArgs"];
  readonly vendor?: string;
  readonly quotaPool?: string;
}

function makeTier(
  cli: string,
  model: string,
  extra: TierOverrides = {},
): ModelTierConfig {
  return {
    cli,
    model,
    reasoningBudget: extra.reasoningBudget ?? "high",
    afkArgs: extra.afkArgs ?? "auto",
    ...(extra.vendor !== undefined ? { vendor: extra.vendor } : {}),
    ...(extra.quotaPool !== undefined ? { quotaPool: extra.quotaPool } : {}),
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
          primary: { ...makeTier("codex", "gpt-5.4"), afkArgs: 42 },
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
      assert.equal(minimalOptional.value.execution, undefined);
      assert.deepEqual(
        resolveExecutionConfig(minimalOptional.value.execution),
        DEFAULT_EXECUTION_CONFIG,
      );
    }
  });

  it("parses, validates, and merges execution.maxParallelTickets and execution.serializeVerification with safe defaults", () => {
    const parsedWithExec = parseConfig({
      ...makeValidConfig(),
      execution: {
        maxParallelTickets: 3,
        serializeVerification: true,
      },
    });
    assert.equal(parsedWithExec.ok, true);
    if (!parsedWithExec.ok) return;
    assert.deepEqual(parsedWithExec.value.execution, {
      maxParallelTickets: 3,
      serializeVerification: true,
    });
    assert.deepEqual(resolveExecutionConfig(parsedWithExec.value.execution), {
      maxParallelTickets: 3,
      serializeVerification: true,
    });

    // Rejects invalid execution shapes and values
    for (const badExec of [
      "parallel",
      { maxParallelTickets: 0 },
      { maxParallelTickets: -1 },
      { maxParallelTickets: 2.5 },
      { maxParallelTickets: Number.NaN },
      { maxParallelTickets: Number.MAX_SAFE_INTEGER + 1 },
      { maxParallelTickets: "3" },
      { serializeVerification: "true" },
    ]) {
      const badCfg = parseConfig({ ...makeValidConfig(), execution: badExec });
      assert.equal(badCfg.ok, false);
      const badOv = parseRepoOverride({ execution: badExec });
      assert.equal(badOv.ok, false);
    }

    // Repo override merges execution fields selectively over global config
    const globalWithExec: LinearModeConfig = {
      ...makeValidConfig(),
      execution: { maxParallelTickets: 2, serializeVerification: false },
    };
    const mergedPartial = mergeConfigs(globalWithExec, {
      execution: { serializeVerification: true },
    });
    assert.equal(mergedPartial.ok, true);
    if (!mergedPartial.ok) return;
    assert.deepEqual(mergedPartial.config.execution, {
      maxParallelTickets: 2,
      serializeVerification: true,
    });

    const mergedFromDefault = mergeConfigs(makeValidConfig(), {
      execution: { maxParallelTickets: 4 },
    });
    assert.equal(mergedFromDefault.ok, true);
    if (!mergedFromDefault.ok) return;
    assert.deepEqual(resolveExecutionConfig(mergedFromDefault.config.execution), {
      maxParallelTickets: 4,
      serializeVerification: false,
    });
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

  it("rejects per-repo attempts to relax global Red Line rules while returning candidate config + warnings for Startup Gate confirmation", () => {
    const globalConfig = makeValidConfig();

    const result = mergeConfigs(
      globalConfig,
      {
        roles: {
          Reviewer: [
            {
              seatId: "r-dup-1",
              primary: makeTier("claude", "claude-opus-4-6"),
              secondary: makeTier("codex", "gpt-5.4"),
            },
            {
              seatId: "r-dup-2",
              primary: makeTier("cursor", "claude-opus-4-6"),
              secondary: makeTier("grok", "grok-4"),
            },
          ],
        },
        redLine: {
          categoryRules: {
            auth_permissions_secrets: "allow",
            production_deploy_pipeline: "require_spec",
          },
          absoluteProtectedPaths: [".github/workflows/**"], // dropped infra/prod/**
          additionalProtectedPaths: ["deploy/**"],
          customRules: {
            billing_ledger: "require_spec",
          },
          blockWorkflowChanges: false,
        },
      },
      {
        detectedClis: [{ cli: "codex", path: "/bin/codex" }],
      },
    );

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

    // Candidate config + warnings are returned on ok: false for Startup Gate reuse
    assert.equal(result.config.redLine.categoryRules.auth_permissions_secrets, "allow");
    assert.equal(result.config.redLine.blockWorkflowChanges, false);
    assert.deepEqual(result.config.redLine.absoluteProtectedPaths, [
      ".github/workflows/**",
      "deploy/**",
    ]);
    assert.ok(
      result.warnings.some((w) => w.code === "reviewer_fake_heterogeneity"),
    );
    assert.ok(result.warnings.some((w) => w.code === "cli_not_installed"));

    // Baseline absoluteProtectedPaths + additionalProtectedPaths are preserved when relaxing other rules
    const preserveBaseline = mergeConfigs(globalConfig, {
      redLine: {
        customRules: { billing_ledger: "require_spec" },
        additionalProtectedPaths: ["secrets/**"],
      },
    });
    assert.equal(preserveBaseline.ok, false);
    if (!preserveBaseline.ok) {
      assert.deepEqual(preserveBaseline.config.redLine.absoluteProtectedPaths, [
        ".github/workflows/**",
        "infra/prod/**",
        "secrets/**",
      ]);
    }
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
      (
        w,
      ): w is Extract<
        SetupWarning,
        { readonly code: "reviewer_fake_heterogeneity" }
      > => w.code === "reviewer_fake_heterogeneity",
    );
    assert.equal(fakeWarnings.length, 2);

    const primaryFake = fakeWarnings.find((w) => w.tier === "primary");
    assert.ok(primaryFake !== undefined);
    assert.equal(primaryFake.effectiveModel, "claude-opus-4-6");
    assert.deepEqual(primaryFake.seatIds, [
      "seat-alias",
      "seat-cross-cli",
      "seat-inherited",
    ]);

    const secondaryFake = fakeWarnings.find((w) => w.tier === "secondary");
    assert.ok(secondaryFake !== undefined);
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
      (
        w,
      ): w is Extract<
        SetupWarning,
        { readonly code: "same_vendor_or_quota_pool" }
      > => w.code === "same_vendor_or_quota_pool",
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
            primary: makeTier("gemini", "gemini-2.5-pro"),
            secondary: makeTier("custom-missing", "custom-model"),
          },
        ],
      },
    };

    const warnings = evaluateConfigWarnings(config, {
      detectedClis: [
        { cli: "codex", path: "/bin/codex", vendor: "openai", defaultModel: "gpt-5.4" },
      ],
    });
    const missingCliWarnings = warnings.filter(
      (
        w,
      ): w is Extract<SetupWarning, { readonly code: "cli_not_installed" }> =>
        w.code === "cli_not_installed",
    );
    assert.ok(
      missingCliWarnings.some(
        (w) => w.role === "Reviewer" && w.seatId === "r1" && w.cli === "claude",
      ),
    );
    const geminiWarning = missingCliWarnings.find((w) => w.cli === "gemini");
    assert.ok(geminiWarning !== undefined);
    assert.ok(geminiWarning.message.includes('"gemini" (Gemini CLI)'));
    const customWarning = missingCliWarnings.find(
      (w) => w.cli === "custom-missing",
    );
    assert.ok(customWarning !== undefined);
    assert.ok(customWarning.message.includes('"custom-missing" for'));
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

    const fakes = warnings.filter(
      (
        w,
      ): w is Extract<
        SetupWarning,
        { readonly code: "reviewer_fake_heterogeneity" }
      > => w.code === "reviewer_fake_heterogeneity",
    );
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
      (
        w,
      ): w is Extract<
        SetupWarning,
        { readonly code: "same_vendor_or_quota_pool" }
      > => w.code === "same_vendor_or_quota_pool" && w.role === "Coordinator",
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
        if (missingRoot.ok || missingRoot.reason !== "validation_failed") {
          assert.fail("Expected validation_failed when repoRoot is missing or blank");
        }
        assert.ok(missingRoot.errors.some((e) => e.path === "repoRoot"));
      }

      // Unsupported or empty targetHosts -> validation_failed cleanly
      for (const badHosts of [[], ["unknown-host"]]) {
        const invalidHost = await runSetupLinearMode({
          cliProbe: probe,
          repoRoot: tempDir,
          targetHosts: badHosts,
        });
        assert.equal(invalidHost.ok, false);
        if (invalidHost.ok || invalidHost.reason !== "validation_failed") {
          assert.fail("Expected validation_failed for invalid targetHosts");
        }
        assert.ok(invalidHost.errors.some((e) => e.path === "targetHosts"));
      }

      // OS I/O error during host sync (repoRoot points to a regular file) returns distinct host_sync_io_error, NOT validation_failed
      const fileAsRepoRoot = join(tempDir, "not-a-directory");
      writeFileSync(fileAsRepoRoot, "regular file", "utf8");
      const ioFailure = await runSetupLinearMode({
        cliProbe: probe,
        repoRoot: fileAsRepoRoot,
        targetHosts: ["claude-code"],
      });
      assert.equal(ioFailure.ok, false);
      if (ioFailure.ok || ioFailure.reason !== "host_sync_io_error") {
        assert.fail(
          `Expected host_sync_io_error, received ${ioFailure.ok ? "ok" : ioFailure.reason}`,
        );
      }
      assert.ok(ioFailure.errorCode !== undefined && ioFailure.errorCode.length > 0);
      assert.match(ioFailure.message, /I\/O error/i);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Unified 5-Role enumeration, Model Tier resolution, and atomic idempotent writes", () => {
  it("enumerates all 5 Roles in canonical order with listRolePairs", () => {
    const cfg = makeValidConfig();
    const pairs = listRolePairs(cfg.roles);
    assert.deepEqual(
      pairs.map((p) => ({ role: p.role, seatId: p.seatId })),
      [
        { role: "Coordinator", seatId: undefined },
        { role: "Researcher", seatId: undefined },
        { role: "Implementer", seatId: undefined },
        { role: "Reviewer", seatId: "spec-reviewer" },
        { role: "Reviewer", seatId: "security-reviewer" },
        { role: "Verifier", seatId: "runtime-verifier" },
      ],
    );
    assert.equal(pairs[0]?.pair, cfg.roles.Coordinator);
    assert.equal(pairs[3]?.pair, cfg.roles.Reviewer[0]);
  });

  it("resolves ModelTier fields (inherit-parent, auto precedence, aliases + cycles, vendor, quotaPool, afkArgs, reasoningBudget, cliArgs) in one pass", () => {
    const baseCfg = {
      cliDefaultModels: { Codex: "Custom-GPT-5" },
      modelAliases: {
        "Custom-GPT-5": "Custom-Aliased-Model",
        "loop-a": "loop-b",
        "loop-b": "loop-a",
      },
    };

    // 1. auto precedence: cliDefaultModels > detectedClis > known CLI metadata > ${cli}:auto
    const fromCliDefaults = resolveModelTier(makeTier("codex", "auto"), baseCfg, {
      detectedClis: [
        { cli: "codex", path: "/bin/codex", defaultModel: "detected-codex" },
      ],
    });
    assert.equal(fromCliDefaults.model, "Custom-Aliased-Model");
    assert.equal(fromCliDefaults.effectiveModel, "custom-aliased-model");
    assert.equal(fromCliDefaults.vendor, "openai");
    assert.deepEqual(fromCliDefaults.cliArgs, [
      "-a",
      "never",
      "-s",
      "workspace-write",
      "-c",
      "model_reasoning_effort=high",
    ]);
    assert.equal(
      fromCliDefaults.capabilityKey,
      `codex::Custom-Aliased-Model::${fromCliDefaults.cliArgs.join("\0")}`,
    );

    const fromDetected = resolveModelTier(
      makeTier("custom-cli", "auto"),
      { cliDefaultModels: {}, modelAliases: {} },
      {
        detectedClis: [
          { cli: "CUSTOM-CLI", path: "/bin/custom", defaultModel: "custom-v3" },
        ],
      },
    );
    assert.equal(fromDetected.model, "custom-v3");

    const fromMetadata = resolveModelTier(
      makeTier("claude", "auto"),
      { cliDefaultModels: {}, modelAliases: {} },
    );
    assert.equal(fromMetadata.model, "claude-opus-4-6");
    assert.equal(fromMetadata.vendor, "anthropic");

    const fromFallback = resolveModelTier(
      makeTier("Mystery", "auto"),
      { cliDefaultModels: {}, modelAliases: {} },
    );
    assert.equal(fromFallback.model, "auto");
    assert.equal(fromFallback.effectiveModel, "mystery:auto");
    assert.equal(fromFallback.vendor, undefined);

    const fromFallbackAliased = resolveModelTier(
      makeTier("Mystery", "auto"),
      { cliDefaultModels: {}, modelAliases: { "mystery:auto": "Mystery-V2" } },
    );
    assert.equal(fromFallbackAliased.model, "Mystery-V2");
    assert.equal(fromFallbackAliased.effectiveModel, "mystery-v2");

    // 2. inherit-parent full vs partial
    const inherited = resolveModelTier(
      {
        cli: "inherit-parent",
        model: "inherit-parent",
        reasoningBudget: "inherit-parent",
        afkArgs: "inherit-parent",
      },
      baseCfg,
      {
        parentSession: {
          cli: "codex",
          model: "gpt-5.4",
          vendor: "OpenAI-Proxy",
          quotaPool: "Pool-A",
          afkArgs: ["--full-auto", "--parent-flag"],
          reasoningBudget: "xhigh",
        },
      },
    );
    assert.equal(inherited.cli, "codex");
    assert.equal(inherited.model, "gpt-5.4");
    assert.equal(inherited.vendor, "openai-proxy");
    assert.equal(inherited.quotaPool, "pool-a");
    assert.deepEqual(inherited.afkArgs, ["--full-auto", "--parent-flag"]);
    assert.equal(inherited.reasoningBudget, "xhigh");
    assert.deepEqual(inherited.cliArgs, [
      "--full-auto",
      "--parent-flag",
      "-c",
      "model_reasoning_effort=xhigh",
    ]);

    // 3. Cycle guard terminates cleanly
    const cyclic = resolveModelTier(makeTier("claude", "loop-a"), baseCfg);
    assert.equal(cyclic.model, "loop-b");
    assert.equal(cyclic.effectiveModel, "loop-b");
  });

  it("maps codex 0.174+ AFK/config reasoning flags and omits unsupported agy --effort none", () => {
    const emptyCfg = { cliDefaultModels: {}, modelAliases: {} };

    // codex interactive mode: -a never -s workspace-write + -c model_reasoning_effort=<level>
    for (const level of ["none", "low", "medium", "high", "xhigh"] as const) {
      const resolved = resolveModelTier(
        {
          cli: "codex",
          model: "gpt-5.4",
          afkArgs: "auto",
          reasoningBudget: level,
        },
        emptyCfg,
      );
      assert.deepEqual(resolved.cliArgs, [
        "-a",
        "never",
        "-s",
        "workspace-write",
        "-c",
        `model_reasoning_effort=${level}`,
      ]);
      assert.equal(resolved.cliArgs.includes("--full-auto"), false);
      assert.equal(resolved.cliArgs.includes("--reasoning-effort"), false);
    }

    const codexAutoBudget = resolveModelTier(
      {
        cli: "codex",
        model: "gpt-5.4",
        afkArgs: "auto",
        reasoningBudget: "auto",
      },
      emptyCfg,
    );
    assert.deepEqual(codexAutoBudget.cliArgs, [
      "-a",
      "never",
      "-s",
      "workspace-write",
    ]);

    // agy 1.5.26+: --effort accepts low|medium|high|xhigh|max, never "none"
    const agyNoneDirect = resolveModelTier(
      {
        cli: "agy",
        model: "gemini-2.5-pro",
        afkArgs: "auto",
        reasoningBudget: "none",
      },
      emptyCfg,
    );
    assert.deepEqual(agyNoneDirect.cliArgs, ["--dangerously-skip-permissions"]);
    assert.equal(agyNoneDirect.cliArgs.includes("--effort"), false);

    const agyNoneInherited = resolveModelTier(
      {
        cli: "agy",
        model: "gemini-2.5-pro",
        afkArgs: "auto",
        reasoningBudget: "inherit-parent",
      },
      emptyCfg,
      {
        parentSession: {
          cli: "agy",
          model: "gemini-2.5-pro",
          reasoningBudget: "none",
        },
      },
    );
    assert.deepEqual(agyNoneInherited.cliArgs, [
      "--dangerously-skip-permissions",
    ]);

    for (const level of ["low", "medium", "high", "xhigh"] as const) {
      const agyValid = resolveModelTier(
        {
          cli: "agy",
          model: "gemini-2.5-pro",
          afkArgs: "auto",
          reasoningBudget: level,
        },
        emptyCfg,
      );
      assert.deepEqual(agyValid.cliArgs, [
        "--dangerously-skip-permissions",
        "--effort",
        level,
      ]);
    }

    // Unknown CLI keeps default fallback flags
    const customCli = resolveModelTier(
      {
        cli: "custom-cli",
        model: "custom-model",
        afkArgs: "auto",
        reasoningBudget: "medium",
      },
      emptyCfg,
    );
    assert.deepEqual(customCli.cliArgs, [
      "--non-interactive",
      "--reasoning-effort",
      "medium",
    ]);
  });

  it("writes config and host files via atomic rename with zero leftover .tmp-* files", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "linear-mode-atomic-"));
    try {
      const nestedDir = join(tempDir, "nested");
      const targetPath = join(nestedDir, "sample.txt");

      const first = writeFileIdempotentAtomic(targetPath, "hello\n", 0o600);
      assert.equal(first.changed, true);
      assert.equal(readFileSync(targetPath, "utf8"), "hello\n");
      assert.equal(statSync(targetPath).mode & 0o777, 0o600);
      assert.deepEqual(
        readdirSync(nestedDir).filter((name) => name.includes(".tmp-")),
        [],
      );

      const repeat = writeFileIdempotentAtomic(targetPath, "hello\n", 0o600);
      assert.equal(repeat.changed, false);

      const cfgDir = join(tempDir, "cfg");
      const cfgPath = join(cfgDir, "config.json");
      const saved = saveConfigIdempotent(cfgPath, makeValidConfig());
      assert.equal(saved.changed, true);
      assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
      assert.deepEqual(
        readdirSync(cfgDir).filter((name) => name.includes(".tmp-")),
        [],
      );

      const hostRepo = join(tempDir, "host-repo");
      const hostRes = syncHostAdapters({
        repoRoot: hostRepo,
        config: makeValidConfig(),
        hosts: ["claude-code", "cursor", "agent-skills"],
      });
      assert.equal(hostRes.changed, true);
      for (const dir of [
        join(hostRepo, ".claude"),
        join(hostRepo, ".cursor"),
        join(hostRepo, ".cursor", "rules"),
        join(hostRepo, ".agents", "skills"),
      ]) {
        assert.deepEqual(
          readdirSync(dir).filter((name) => name.includes(".tmp-")),
          [],
        );
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Role vendor diversity diagnostic & setup warnings (#55)", () => {
  it("flags single-Reviewer same-vendor and multi-effort same-vendor as warning-only without false cross-vendor heterogeneity", () => {
    const base = makeValidConfig();
    const agyMedium: ModelTierConfig = {
      cli: "agy",
      model: "gemini-4-neon",
      reasoningBudget: "medium",
      afkArgs: "auto",
      vendor: "google",
    };
    const agyXhigh: ModelTierConfig = {
      cli: "agy",
      model: "gemini-4-neon",
      reasoningBudget: "xhigh",
      afkArgs: "auto",
      vendor: "google",
    };
    const singleSameVendor: LinearModeConfig = {
      ...base,
      roles: {
        ...base.roles,
        Implementer: { primary: agyMedium, secondary: agyXhigh },
        Reviewer: [
          { seatId: "rev-single", primary: agyXhigh, secondary: agyMedium },
        ],
      },
    };

    const warnings = evaluateConfigWarnings(singleSameVendor);
    const sameVendorWarning = warnings.find(
      (
        w,
      ): w is Extract<
        SetupWarning,
        { readonly code: "implementer_reviewer_same_vendor" }
      > => w.code === "implementer_reviewer_same_vendor",
    );
    assert.ok(sameVendorWarning !== undefined);
    assert.equal(sameVendorWarning.tier, "primary");
    assert.equal(sameVendorWarning.implementer.vendor, "google");
    assert.equal(sameVendorWarning.implementer.reasoningBudget, "medium");
    assert.equal(sameVendorWarning.reviewerSeats.length, 1);
    assert.equal(sameVendorWarning.reviewerSeats[0]?.vendor, "google");
    assert.equal(sameVendorWarning.reviewerSeats[0]?.reasoningBudget, "xhigh");
    assert.equal(sameVendorWarning.differsOnlyByReasoningEffort, true);
    assert.match(sameVendorWarning.message, /reasoning effort/i);
    assert.match(sameVendorWarning.message, /transport cross-vendor capability/i);

    const report = evaluateRoleVendorDiversity(singleSameVendor, {
      transportCrossVendorCapable: true,
    });
    assert.equal(report.transportCrossVendorCapable, true);
    assert.equal(report.configuredCrossVendorDiversity, false);
    assert.equal(report.effectiveCrossVendorDiversity, false);
    assert.equal(report.differsOnlyByReasoningEffort, true);
    assert.equal(report.warningOnly, true);
    assert.match(report.summaryMarkdown, /Transport Cross-Vendor Capability: supported/);
    assert.match(report.summaryMarkdown, /Configured Cross-Vendor Diversity \(Primary\): NO/);

    // Multi-seat same-vendor with a DIFFERENT model on the same vendor is still same-vendor,
    // but differsOnlyByReasoningEffort is false (models differ, not only reasoning effort)
    const multiSeatSameVendor: LinearModeConfig = {
      ...singleSameVendor,
      roles: {
        ...singleSameVendor.roles,
        Reviewer: [
          { seatId: "rev-med", primary: agyMedium, secondary: agyXhigh },
          {
            seatId: "rev-pro-xhigh",
            primary: { ...agyXhigh, model: "gemini-2.5-pro" },
            secondary: agyMedium,
          },
        ],
      },
    };
    const multiReport = evaluateRoleVendorDiversity(multiSeatSameVendor, {
      transportCrossVendorCapable: true,
    });
    assert.equal(multiReport.configuredCrossVendorDiversity, false);
    assert.equal(multiReport.effectiveCrossVendorDiversity, false);
    assert.equal(multiReport.differsOnlyByReasoningEffort, false);
    assert.deepEqual(multiReport.distinctConfiguredReviewerVendors, ["google"]);
  });

  it("infers omitted vendors, treats unknown vendors conservatively, and prioritizes exact seatId fallbacks", () => {
    const base = makeValidConfig();
    const inferredConfig: LinearModeConfig = {
      ...base,
      roles: {
        ...base.roles,
        Implementer: {
          primary: { cli: "claude", model: "claude-opus-4-6", reasoningBudget: "high", afkArgs: "auto" },
          secondary: { cli: "codex", model: "gpt-5.4", reasoningBudget: "high", afkArgs: "auto" },
        },
        Reviewer: [
          {
            seatId: "rev-inferred-same",
            primary: { cli: "claude", model: "claude-sonnet-4-6", reasoningBudget: "xhigh", afkArgs: "auto" },
            secondary: { cli: "gemini", model: "gemini-2.5-pro", reasoningBudget: "high", afkArgs: "auto" },
          },
        ],
      },
    };
    const inferredReport = evaluateRoleVendorDiversity(inferredConfig, {
      transportCrossVendorCapable: true,
    });
    assert.equal(inferredReport.configuredCrossVendorDiversity, false);
    assert.equal(inferredReport.configuredImplementer.vendor, "anthropic");

    // Primary same-vendor -> Fallback cross-vendor: markdown must cite configured primary vendor (anthropic), NOT effective (openai)
    const promotedByFallback = evaluateRoleVendorDiversity(inferredConfig, {
      transportCrossVendorCapable: true,
      activeFallbacks: [
        { role: "Implementer", activeTier: "secondary", reason: "token=ghp_SecretToken12345678" },
      ],
    });
    assert.equal(promotedByFallback.configuredCrossVendorDiversity, false);
    assert.equal(promotedByFallback.effectiveCrossVendorDiversity, true);
    assert.equal(promotedByFallback.configuredImplementer.vendor, "anthropic");
    assert.equal(promotedByFallback.implementer.vendor, "openai");
    assert.match(
      promotedByFallback.summaryMarkdown,
      /Configured Cross-Vendor Diversity \(Primary\): NO \(all configured Reviewer seat\(s\) share Implementer vendor "anthropic"\)/,
    );
    assert.match(promotedByFallback.summaryMarkdown, /configured primary: `claude`/);
    assert.doesNotMatch(promotedByFallback.summaryMarkdown, /ghp_SecretToken12345678/);
    assert.match(promotedByFallback.summaryMarkdown, /\[REDACTED:/);
    // Structured report & activeFallbacks MUST also store redacted fallbackReason at entry
    assert.doesNotMatch(
      promotedByFallback.implementer.fallbackReason ?? "",
      /ghp_SecretToken12345678/,
    );
    assert.match(promotedByFallback.implementer.fallbackReason ?? "", /\[REDACTED:/);
    assert.doesNotMatch(
      promotedByFallback.activeFallbacks[0]?.reason ?? "",
      /ghp_SecretToken12345678/,
    );
    assert.match(promotedByFallback.activeFallbacks[0]?.reason ?? "", /\[REDACTED:/);

    // Case-insensitive CLI comparison in differsOnlyByEffort
    const mixedCaseCliConfig: LinearModeConfig = {
      ...inferredConfig,
      roles: {
        ...inferredConfig.roles,
        Implementer: {
          primary: { cli: "AGY", model: "gemini-4-neon", reasoningBudget: "medium", afkArgs: "auto", vendor: "google" },
          secondary: { cli: "agy", model: "gemini-4-neon", reasoningBudget: "xhigh", afkArgs: "auto", vendor: "google" },
        },
        Reviewer: [
          {
            seatId: "rev-lower",
            primary: { cli: "agy", model: "gemini-4-neon", reasoningBudget: "xhigh", afkArgs: "auto", vendor: "google" },
            secondary: { cli: "agy", model: "gemini-4-neon", reasoningBudget: "medium", afkArgs: "auto", vendor: "google" },
          },
        ],
      },
    };
    const mixedCaseReport = evaluateRoleVendorDiversity(mixedCaseCliConfig);
    assert.equal(mixedCaseReport.differsOnlyByReasoningEffort, true);
    assert.equal(mixedCaseReport.implementer.vendorResolved, true);

    // Unknown/unresolved vendors must NOT be counted as proven cross-vendor diversity
    const unknownConfig: LinearModeConfig = {
      ...base,
      roles: {
        ...base.roles,
        Implementer: {
          primary: { cli: "custom-a", model: "opaque-a", reasoningBudget: "high", afkArgs: "auto" },
          secondary: { cli: "custom-a", model: "opaque-a", reasoningBudget: "high", afkArgs: "auto" },
        },
        Reviewer: [
          {
            seatId: "rev-unknown",
            primary: { cli: "custom-b", model: "opaque-b", reasoningBudget: "high", afkArgs: "auto" },
            secondary: { cli: "custom-b", model: "opaque-b", reasoningBudget: "high", afkArgs: "auto" },
          },
        ],
      },
    };
    const unknownReport = evaluateRoleVendorDiversity(unknownConfig);
    assert.equal(unknownReport.configuredCrossVendorDiversity, false);
    assert.equal(unknownReport.effectiveCrossVendorDiversity, false);
    assert.match(unknownReport.summaryMarkdown, /unresolved vendor/i);
    const unknownWarn = evaluateConfigWarnings(unknownConfig).find(
      (w) => w.code === "implementer_reviewer_same_vendor",
    );
    assert.ok(unknownWarn !== undefined);
    assert.match(unknownWarn.message, /unresolved vendor/i);

    // Mixed multi-seat Reviewer (1 same-vendor + 1 cross-vendor) establishes cross-vendor diversity,
    // and exact seatId fallback wins over an earlier wildcard fallback entry
    const mixedConfig: LinearModeConfig = {
      ...base,
      roles: {
        ...base.roles,
        Implementer: {
          primary: { cli: "claude", model: "claude-opus-4-6", reasoningBudget: "high", afkArgs: "auto", vendor: "anthropic" },
          secondary: { cli: "codex", model: "gpt-5.4", reasoningBudget: "high", afkArgs: "auto", vendor: "openai" },
        },
        Reviewer: [
          {
            seatId: "rev-a",
            primary: { cli: "claude", model: "claude-opus-4-6", reasoningBudget: "xhigh", afkArgs: "auto", vendor: "anthropic" },
            secondary: { cli: "gemini", model: "gemini-2.5-pro", reasoningBudget: "high", afkArgs: "auto", vendor: "google" },
          },
          {
            seatId: "rev-b",
            primary: { cli: "codex", model: "gpt-5.4", reasoningBudget: "high", afkArgs: "auto", vendor: "openai" },
            secondary: { cli: "claude", model: "claude-opus-4-6", reasoningBudget: "high", afkArgs: "auto", vendor: "anthropic" },
          },
        ],
      },
    };
    const mixedReport = evaluateRoleVendorDiversity(mixedConfig, {
      activeFallbacks: [
        { role: "Reviewer", activeTier: "secondary", reason: "wildcard_fallback" },
        { role: "Reviewer", seatId: "rev-a", activeTier: "primary", reason: "exact_seat_override" },
      ],
    });
    assert.equal(mixedReport.configuredCrossVendorDiversity, true);
    assert.equal(mixedReport.effectiveCrossVendorDiversity, false);
    assert.equal(mixedReport.reviewers[0]?.activeTier, "primary");
    assert.equal(mixedReport.reviewers[1]?.activeTier, "secondary");
  });

  it("renders implementer_reviewer_same_vendor warnings in setup CLI text output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lm-setup-cli-vendor-"));
    try {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const res = await runCli(
        [
          "setup",
          "--global-config",
          join(dir, "global.json"),
          "--repo-config",
          join(dir, "repo.json"),
        ],
        {
          stdout: (t) => stdout.push(t),
          stderr: (t) => stderr.push(t),
          liveCommandRunner: (cmd, args) => {
            if (cmd === "which" && args[0] === "claude") {
              return { ok: true, exitCode: 0, stdout: "/usr/local/bin/claude\n", stderr: "", timedOut: false };
            }
            if (cmd === "/usr/local/bin/claude" && args[0] === "--version") {
              return { ok: true, exitCode: 0, stdout: "claude 1.0.0\n", stderr: "", timedOut: false };
            }
            return { ok: false, exitCode: 1, stdout: "", stderr: "not found", timedOut: false };
          },
        },
      );
      assert.equal(res.exitCode, 0, stderr.join(""));
      assert.match(stdout.join(""), /- \[implementer_reviewer_same_vendor\] /);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports true cross-vendor diversity cleanly and tracks post-fallback effective vendor collapse & preservation", () => {
    const base = makeValidConfig();
    const claudePrimary: ModelTierConfig = {
      cli: "claude",
      model: "claude-opus-4-6",
      reasoningBudget: "high",
      afkArgs: "auto",
      vendor: "anthropic",
    };
    const codexPrimary: ModelTierConfig = {
      cli: "codex",
      model: "gpt-5.4",
      reasoningBudget: "high",
      afkArgs: "auto",
      vendor: "openai",
    };
    const geminiSecondary: ModelTierConfig = {
      cli: "gemini",
      model: "gemini-2.5-pro",
      reasoningBudget: "high",
      afkArgs: "auto",
      vendor: "google",
    };
    const crossVendorConfig: LinearModeConfig = {
      ...base,
      roles: {
        ...base.roles,
        Implementer: { primary: claudePrimary, secondary: codexPrimary },
        Reviewer: [
          {
            seatId: "rev-openai",
            primary: codexPrimary,
            secondary: geminiSecondary,
          },
        ],
      },
    };

    // True cross-vendor: zero implementer_reviewer_same_vendor warning
    assert.equal(
      evaluateConfigWarnings(crossVendorConfig).some(
        (w) => w.code === "implementer_reviewer_same_vendor",
      ),
      false,
    );
    const healthy = evaluateRoleVendorDiversity(crossVendorConfig, {
      transportCrossVendorCapable: true,
    });
    assert.equal(healthy.configuredCrossVendorDiversity, true);
    assert.equal(healthy.effectiveCrossVendorDiversity, true);
    assert.equal(healthy.activeFallbacks.length, 0);
    assert.equal(healthy.implementer.vendor, "anthropic");
    assert.deepEqual(healthy.distinctEffectiveReviewerVendors, ["openai"]);

    // Post-fallback collapse: Implementer falls back to secondary (openai) matching Reviewer (openai)
    const collapsed = evaluateRoleVendorDiversity(crossVendorConfig, {
      transportCrossVendorCapable: true,
      activeFallbacks: [
        { role: "Implementer", activeTier: "secondary", reason: "primary_quota_exhausted" },
      ],
    });
    assert.equal(collapsed.configuredCrossVendorDiversity, true);
    assert.equal(collapsed.effectiveCrossVendorDiversity, false);
    assert.equal(collapsed.implementer.vendor, "openai");
    assert.equal(collapsed.implementer.fallbackActive, true);
    assert.equal(collapsed.activeFallbacks.length, 1);
    assert.match(collapsed.summaryMarkdown, /Configured Cross-Vendor Diversity \(Primary\): yes/);
    assert.match(collapsed.summaryMarkdown, /Effective Cross-Vendor Diversity \(Post-Fallback\): NO/);
    assert.match(collapsed.summaryMarkdown, /Implementer -> `secondary` \(reason: primary_quota_exhausted\)/);

    // Post-fallback preservation: Reviewer falls back to secondary (google) while Implementer stays anthropic
    const preserved = evaluateRoleVendorDiversity(crossVendorConfig, {
      transportCrossVendorCapable: false,
      activeFallbacks: [
        {
          role: "Reviewer",
          seatId: "rev-openai",
          activeTier: "secondary",
          reason: "primary_timeout_ack",
        },
      ],
    });
    assert.equal(preserved.transportCrossVendorCapable, false);
    assert.equal(preserved.configuredCrossVendorDiversity, true);
    assert.equal(preserved.effectiveCrossVendorDiversity, true);
    assert.deepEqual(preserved.distinctEffectiveReviewerVendors, ["google"]);
    assert.match(preserved.summaryMarkdown, /Transport Cross-Vendor Capability: MISSING/);
  });
});


