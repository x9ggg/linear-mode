import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  HostSyncValidationError,
  normalizeTargetHosts,
  renderHostAdapterFiles,
  SUPPORTED_HOSTS,
  syncHostAdapters,
} from "../src/adapters/host-sync.ts";
import {
  buildAuditDigest,
  formatAuditDigestMarkdown,
} from "../src/audit/digest.ts";
import { DEFAULT_RED_LINE_POLICY } from "../src/config/config.ts";
import {
  buildStartupGatePrompt,
  freezeRunSnapshot,
} from "../src/preflight/gate.ts";
import type { PreflightReport, RoleAvailability } from "../src/preflight/probe.ts";
import {
  attachDegradationToAuditDigest,
  AUTO_MERGE_REQUIRED_CAPABILITIES,
  buildCapabilityMatrix,
  buildDegradedAuditSection,
  CAPABILITY_KEYS,
  type CapabilityOverrides,
  detectTransportMode,
  dispatchNativeSubagent,
  evaluateAutoMergeEligibility,
  getAutoMergeLockoutReason,
  NativeFallbackValidationError,
  type NativeHostKind,
  resolveCapabilityMatrixFromContext,
  routeCandidatePrForFallback,
  type NativeSubagentRequest,
  type TransportCapabilityContext,
} from "../src/dispatch/native-fallback.ts";
import type {
  ExecutionConfig,
  LinearModeConfig,
} from "../src/domain/types.ts";

interface SampleConfigOverrides {
  readonly roles?: LinearModeConfig["roles"];
  readonly redLine?: LinearModeConfig["redLine"];
  readonly modelAliases?: LinearModeConfig["modelAliases"];
  readonly cliDefaultModels?: LinearModeConfig["cliDefaultModels"];
  readonly execution?: ExecutionConfig;
}

function makeSampleConfig(
  overrides?: SampleConfigOverrides,
): LinearModeConfig {
  const defaultRoles: LinearModeConfig["roles"] = {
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
        afkArgs: ["--full-auto"],
        vendor: "openai",
      },
    },
    Researcher: {
      primary: {
        cli: "gemini",
        model: "gemini-2.5-pro",
        reasoningBudget: "medium",
        afkArgs: "auto",
        vendor: "google",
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
        cli: "codex",
        model: "gpt-5.4",
        reasoningBudget: "high",
        afkArgs: ["--full-auto"],
        vendor: "openai",
      },
      secondary: {
        cli: "claude",
        model: "claude-sonnet-4-6",
        reasoningBudget: "high",
        afkArgs: "auto",
        vendor: "anthropic",
      },
    },
    Reviewer: [
      {
        seatId: "reviewer-claude",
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
        seatId: "reviewer-codex",
        primary: {
          cli: "codex",
          model: "gpt-5.4",
          reasoningBudget: "high",
          afkArgs: ["--sandbox", "read-only"],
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
    Verifier: [
      {
        seatId: "verifier-1",
        primary: {
          cli: "codex",
          model: "gpt-5.4",
          reasoningBudget: "medium",
          afkArgs: "inherit-parent",
          vendor: "openai",
        },
        secondary: {
          cli: "claude",
          model: "claude-sonnet-4-6",
          reasoningBudget: "medium",
          afkArgs: "auto",
          vendor: "anthropic",
        },
      },
    ],
  };

  return {
    schemaVersion: 1,
    roles: overrides?.roles ?? defaultRoles,
    redLine: overrides?.redLine ?? {
      ...DEFAULT_RED_LINE_POLICY,
      absoluteProtectedPaths: ["infra/prod/", "migrations/"],
      customRules: {
        billing_webhook: "always_human",
      },
    },
    modelAliases: overrides?.modelAliases ?? {
      opus: "claude-opus-4-6",
    },
    cliDefaultModels: overrides?.cliDefaultModels ?? {
      codex: "gpt-5.4",
    },
    ...(overrides?.execution !== undefined
      ? { execution: overrides.execution }
      : {}),
  };
}

function parseJsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    assert.fail("Expected parsed JSON to be a plain object");
  }
  return Object.fromEntries(Object.entries(parsed));
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "linear-mode-host-sync-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Multi-host rule & config sync (claude-code, cursor, agent-skills)", () => {
  it("generates deterministic host-specific rules and role configs for all supported hosts", () => {
    assert.deepEqual(SUPPORTED_HOSTS, ["claude-code", "cursor", "agent-skills"]);
    assert.deepEqual(
      normalizeTargetHosts(["Agent-Skills", "CLAUDE-CODE", "cursor", "cursor"]),
      ["claude-code", "cursor", "agent-skills"],
    );

    const config = makeSampleConfig();
    const filesA = renderHostAdapterFiles({
      config,
      hosts: ["agent-skills", "claude-code", "cursor", "cursor"],
    });
    const filesB = renderHostAdapterFiles({
      config,
      hosts: ["claude-code", "cursor", "agent-skills"],
    });

    assert.deepEqual(filesA, filesB);
    assert.deepEqual(
      filesA.map((file) => ({
        host: file.host,
        relativePath: file.relativePath,
        format: file.format,
      })),
      [
        {
          host: "claude-code",
          relativePath: ".claude/linear-mode-rules.md",
          format: "markdown",
        },
        {
          host: "claude-code",
          relativePath: ".claude/linear-mode-roles.json",
          format: "json",
        },
        {
          host: "cursor",
          relativePath: ".cursor/rules/linear-mode.mdc",
          format: "mdc",
        },
        {
          host: "cursor",
          relativePath: ".cursor/linear-mode-roles.json",
          format: "json",
        },
        {
          host: "agent-skills",
          relativePath: ".agents/skills/linear-mode-rules.md",
          format: "markdown",
        },
        {
          host: "agent-skills",
          relativePath: ".agents/skills/linear-mode-config.json",
          format: "json",
        },
      ],
    );

    const claudeRules = filesA.find(
      (f) => f.relativePath === ".claude/linear-mode-rules.md",
    );
    if (claudeRules === undefined) {
      assert.fail("Expected .claude/linear-mode-rules.md");
    }
    assert.match(claudeRules.content, /# Linear Mode Rules \(Claude Code\)/);
    assert.match(claudeRules.content, /Coordinator.*claude\/claude-opus-4-6.*codex\/gpt-5\.4/);
    assert.match(claudeRules.content, /Reviewer\[reviewer-claude\]/);
    assert.match(claudeRules.content, /Reviewer\[reviewer-codex\]/);
    assert.match(claudeRules.content, /Verifier\[verifier-1\]/);
    assert.match(claudeRules.content, /infra\/prod\//);
    assert.match(claudeRules.content, /billing_webhook.*always_human/);
    assert.match(claudeRules.content, /candidate_pr_only/);

    const cursorMdc = filesA.find(
      (f) => f.relativePath === ".cursor/rules/linear-mode.mdc",
    );
    if (cursorMdc === undefined) {
      assert.fail("Expected .cursor/rules/linear-mode.mdc");
    }
    assert.ok(cursorMdc.content.startsWith("---\n"));
    assert.match(cursorMdc.content, /alwaysApply: true/);
    assert.match(cursorMdc.content, /# Linear Mode Rules \(Cursor\)/);

    const agentSkillsFile = filesA.find(
      (f) => f.relativePath === ".agents/skills/linear-mode-config.json",
    );
    if (agentSkillsFile === undefined) {
      assert.fail("Expected .agents/skills/linear-mode-config.json");
    }
    const agentSkillsJson = parseJsonRecord(agentSkillsFile.content);
    assert.equal(agentSkillsJson.schemaVersion, 1);
    assert.equal(agentSkillsJson.host, "agent-skills");
    assert.deepEqual(agentSkillsJson.roles, config.roles);
    assert.deepEqual(agentSkillsJson.redLine, config.redLine);
    assert.deepEqual(agentSkillsJson.modelAliases, config.modelAliases);
    assert.deepEqual(agentSkillsJson.cliDefaultModels, config.cliDefaultModels);

    // Optional execution config is preserved in rendered host JSON when present
    const withExecution = renderHostAdapterFiles({
      config: makeSampleConfig({
        execution: { maxParallelTickets: 3, serializeVerification: true },
      }),
      hosts: ["claude-code"],
    });
    const claudeJsonFile = withExecution.find(
      (f) => f.relativePath === ".claude/linear-mode-roles.json",
    );
    if (claudeJsonFile === undefined) {
      assert.fail("Expected .claude/linear-mode-roles.json");
    }
    const claudeJson = parseJsonRecord(claudeJsonFile.content);
    assert.deepEqual(claudeJson.execution, {
      maxParallelTickets: 3,
      serializeVerification: true,
    });
  });

  it("syncs to disk idempotently on repeat runs and cleanly updates files when config changes", () => {
    withTempDir((repoRoot) => {
      const initialConfig = makeSampleConfig();
      const firstRun = syncHostAdapters({
        repoRoot,
        config: initialConfig,
        hosts: ["claude-code", "cursor", "agent-skills"],
      });

      assert.equal(firstRun.changed, true);
      assert.deepEqual(firstRun.hosts, ["claude-code", "cursor", "agent-skills"]);
      assert.equal(firstRun.files.length, 6);
      assert.ok(firstRun.files.every((f) => f.changed));
      for (const file of firstRun.files) {
        assert.ok(existsSync(file.path));
        assert.equal(readFileSync(file.path, "utf8"), file.content);
      }

      const secondRun = syncHostAdapters({
        repoRoot,
        config: initialConfig,
        hosts: ["claude-code", "cursor", "agent-skills"],
      });
      assert.equal(secondRun.changed, false);
      assert.ok(secondRun.files.every((f) => !f.changed));
      assert.deepEqual(
        secondRun.files.map((f) => f.content),
        firstRun.files.map((f) => f.content),
      );

      const updatedConfig = makeSampleConfig({
        roles: {
          ...initialConfig.roles,
          Implementer: {
            primary: {
              cli: "claude",
              model: "claude-opus-4-6",
              reasoningBudget: "xhigh",
              afkArgs: "auto",
              vendor: "anthropic",
            },
            secondary: {
              cli: "codex",
              model: "gpt-5.4",
              reasoningBudget: "high",
              afkArgs: ["--full-auto"],
              vendor: "openai",
            },
          },
        },
        redLine: {
          ...DEFAULT_RED_LINE_POLICY,
          absoluteProtectedPaths: ["infra/prod/"],
          customRules: {},
          blockWorkflowChanges: false,
        },
      });

      const thirdRun = syncHostAdapters({
        repoRoot,
        config: updatedConfig,
        hosts: ["claude-code", "cursor", "agent-skills"],
      });
      assert.equal(thirdRun.changed, true);
      assert.ok(thirdRun.files.every((f) => f.changed));

      const claudeRulesAfter = readFileSync(
        join(repoRoot, ".claude/linear-mode-rules.md"),
        "utf8",
      );
      assert.match(claudeRulesAfter, /Implementer.*claude\/claude-opus-4-6.*xhigh/);
      assert.match(claudeRulesAfter, /Absolute Protected Paths: infra\/prod\//);
      assert.match(claudeRulesAfter, /Block Workflow Changes: false/);

      const emptyPathsConfig = makeSampleConfig({
        redLine: {
          ...DEFAULT_RED_LINE_POLICY,
          absoluteProtectedPaths: [],
          customRules: {},
        },
      });
      const emptyPathsRun = syncHostAdapters({
        repoRoot,
        config: emptyPathsConfig,
        hosts: ["claude-code"],
      });
      assert.equal(emptyPathsRun.changed, true);
      assert.match(
        readFileSync(join(repoRoot, ".claude/linear-mode-rules.md"), "utf8"),
        /Absolute Protected Paths: \(none\)/,
      );

      const fourthRun = syncHostAdapters({
        repoRoot,
        config: emptyPathsConfig,
        hosts: ["claude-code"],
      });
      assert.equal(fourthRun.changed, false);
    });
  });

  it("rejects empty host lists, unknown host targets, invalid configs, and blank repoRoot", () => {
    const validConfig = makeSampleConfig();

    assert.throws(
      () => renderHostAdapterFiles({ config: validConfig, hosts: [] }),
      (error: unknown) =>
        error instanceof HostSyncValidationError &&
        /at least one supported host/i.test(error.message),
    );

    assert.throws(
      () =>
        renderHostAdapterFiles({
          config: validConfig,
          hosts: ["claude-code", "windsurf"],
        }),
      (error: unknown) =>
        error instanceof HostSyncValidationError &&
        /windsurf/i.test(error.message),
    );

    assert.throws(
      () =>
        renderHostAdapterFiles({
          config: validConfig,
          hosts: ["   "],
        }),
      HostSyncValidationError,
    );

    for (const invalidConfigPayload of [
      JSON.stringify({ schemaVersion: 2 }),
      JSON.stringify({ ...validConfig, roles: null }),
      JSON.stringify({ ...validConfig, redLine: null }),
      JSON.stringify({ ...validConfig, modelAliases: "bad" }),
      JSON.stringify({ ...validConfig, execution: "bad" }),
      JSON.stringify({
        ...validConfig,
        execution: { maxParallelTickets: 0 },
      }),
      JSON.stringify({
        ...validConfig,
        execution: { serializeVerification: "yes" },
      }),
    ]) {
      assert.throws(
        () =>
          renderHostAdapterFiles({
            config: JSON.parse(invalidConfigPayload),
            hosts: ["claude-code"],
          }),
        (error: unknown) =>
          error instanceof HostSyncValidationError &&
          /invalid linear mode config/i.test(error.message),
      );
    }

    assert.throws(
      () =>
        syncHostAdapters({
          repoRoot: "   ",
          config: validConfig,
          hosts: ["claude-code"],
        }),
      (error: unknown) =>
        error instanceof HostSyncValidationError &&
        /repoRoot/i.test(error.message),
    );
  });

  it("rejects invalid reasoningBudget, invalid categoryRules, and duplicate seatIds during syncHostAdapters without writing files", () => {
    const validConfig = makeSampleConfig();
    const invalidCases: readonly {
      readonly label: string;
      readonly payload: string;
      readonly pattern: RegExp;
    }[] = [
      {
        label: "invalid reasoningBudget enum",
        payload: JSON.stringify({
          ...validConfig,
          roles: {
            ...validConfig.roles,
            Coordinator: {
              ...validConfig.roles.Coordinator,
              primary: {
                ...validConfig.roles.Coordinator.primary,
                reasoningBudget: "ultra",
              },
            },
          },
        }),
        pattern: /reasoningBudget/i,
      },
      {
        label: "invalid categoryRules enforcement value",
        payload: JSON.stringify({
          ...validConfig,
          redLine: {
            ...validConfig.redLine,
            categoryRules: {
              ...validConfig.redLine.categoryRules,
              auth_permissions_secrets: "block_forever",
            },
          },
        }),
        pattern: /categoryRules/i,
      },
      {
        label: "unknown categoryRules key",
        payload: JSON.stringify({
          ...validConfig,
          redLine: {
            ...validConfig.redLine,
            categoryRules: {
              ...validConfig.redLine.categoryRules,
              unknown_category: "always_human",
            },
          },
        }),
        pattern: /categoryRules/i,
      },
      {
        label: "missing required categoryRules key",
        payload: JSON.stringify({
          ...validConfig,
          redLine: {
            ...validConfig.redLine,
            categoryRules: {
              auth_permissions_secrets: "require_spec",
            },
          },
        }),
        pattern: /categoryRules/i,
      },
      {
        label: "duplicate Reviewer seatId",
        payload: JSON.stringify({
          ...validConfig,
          roles: {
            ...validConfig.roles,
            Reviewer: [
              { ...validConfig.roles.Reviewer[0], seatId: "dup-seat" },
              { ...validConfig.roles.Reviewer[1], seatId: "dup-seat" },
            ],
          },
        }),
        pattern: /duplicate seatId/i,
      },
      {
        label: "duplicate Verifier seatId",
        payload: JSON.stringify({
          ...validConfig,
          roles: {
            ...validConfig.roles,
            Verifier: [
              { ...validConfig.roles.Verifier[0], seatId: "v-dup" },
              { ...validConfig.roles.Verifier[0], seatId: "v-dup" },
            ],
          },
        }),
        pattern: /duplicate seatId/i,
      },
    ];

    withTempDir((repoRoot) => {
      for (const testCase of invalidCases) {
        assert.throws(
          () =>
            syncHostAdapters({
              repoRoot,
              config: JSON.parse(testCase.payload),
              hosts: ["claude-code"],
            }),
          (error: unknown) =>
            error instanceof HostSyncValidationError &&
            /invalid linear mode config/i.test(error.message) &&
            testCase.pattern.test(error.message),
          `Expected syncHostAdapters to reject ${testCase.label}`,
        );
      }

      assert.equal(
        existsSync(join(repoRoot, ".claude/linear-mode-rules.md")),
        false,
        "Rejected configs must not write host adapter files",
      );
    });
  });
});

describe("Non-Herdr environment detection & Startup Gate Capability Matrix", () => {
  it("selects herdr-patmat under HERDR_ENV=1 and switches to host-native-subagent outside Herdr", () => {
    const herdr = detectTransportMode({ env: { HERDR_ENV: "1" } });
    assert.deepEqual(herdr, {
      mode: "herdr-patmat",
      degraded: false,
      host: "herdr",
      reason: "HERDR_ENV=1 detected; using first-class Herdr + patmat transport.",
    });

    const claudeFallback = detectTransportMode({
      env: { CLAUDECODE: "1" },
    });
    assert.equal(claudeFallback.mode, "host-native-subagent");
    assert.equal(claudeFallback.degraded, true);
    assert.equal(claudeFallback.host, "claude-code");

    const cursorFallback = detectTransportMode({
      env: { HERDR_ENV: "0", CURSOR_TRACE_ID: "trace-123" },
    });
    assert.equal(cursorFallback.mode, "host-native-subagent");
    assert.equal(cursorFallback.degraded, true);
    assert.equal(cursorFallback.host, "cursor");

    const agentSkillsFallback = detectTransportMode({
      env: { AGENT_SKILLS_HOST: "opencode" },
    });
    assert.equal(agentSkillsFallback.mode, "host-native-subagent");
    assert.equal(agentSkillsFallback.host, "agent-skills");

    const genericFallback = detectTransportMode({ env: {} });
    assert.equal(genericFallback.mode, "host-native-subagent");
    assert.equal(genericFallback.host, "generic");

    const forcedNative = detectTransportMode({
      env: { HERDR_ENV: "1" },
      forcedMode: "host-native-subagent",
      explicitHost: "cursor",
    });
    assert.equal(forcedNative.mode, "host-native-subagent");
    assert.equal(forcedNative.degraded, true);
    assert.equal(forcedNative.host, "cursor");
    assert.match(forcedNative.reason, /explicit/i);

    const forcedNativeInferred = detectTransportMode({
      env: { HERDR_ENV: "1", CLAUDECODE: "1" },
      forcedMode: "host-native-subagent",
    });
    assert.equal(forcedNativeInferred.mode, "host-native-subagent");
    assert.equal(forcedNativeInferred.host, "claude-code");

    const forcedHerdrInHerdr = detectTransportMode({
      env: { HERDR_ENV: "1" },
      forcedMode: "herdr-patmat",
    });
    assert.equal(forcedHerdrInHerdr.mode, "herdr-patmat");
  });

  it("rejects forcing herdr-patmat outside Herdr and rejects invalid mode or host values", () => {
    assert.throws(
      () =>
        detectTransportMode({
          env: {},
          forcedMode: "herdr-patmat",
        }),
      (error: unknown) =>
        error instanceof NativeFallbackValidationError &&
        /HERDR_ENV/i.test(error.message),
    );

    assert.throws(
      () =>
        detectTransportMode(
          JSON.parse('{"env":{},"forcedMode":"ssh-tunnel"}'),
        ),
      NativeFallbackValidationError,
    );

    assert.throws(
      () =>
        detectTransportMode(
          JSON.parse('{"env":{},"explicitHost":"vscode-unknown"}'),
        ),
      NativeFallbackValidationError,
    );
  });

  it("declares provable Capability Matrices and Startup Gate Markdown for Herdr and native hosts", () => {
    assert.deepEqual(CAPABILITY_KEYS, [
      "crossVendorBlindReview",
      "readOnlySandbox",
      "paneHardExhaustionTakeover",
      "independentProcessCancel",
      "worktreeIsolation",
    ]);
    assert.deepEqual(AUTO_MERGE_REQUIRED_CAPABILITIES, [
      "crossVendorBlindReview",
      "paneHardExhaustionTakeover",
      "independentProcessCancel",
    ]);

    const herdrMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { HERDR_ENV: "1" } }),
    });
    assert.equal(herdrMatrix.degraded, false);
    assert.deepEqual(herdrMatrix.missingCapabilities, []);
    assert.deepEqual(herdrMatrix.missingAutoMergePrerequisites, []);
    assert.match(herdrMatrix.startupGateMarkdown, /herdr-patmat/);
    assert.match(herdrMatrix.startupGateMarkdown, /crossVendorBlindReview.*supported/);
    assert.match(
      herdrMatrix.startupGateMarkdown,
      /All unattended auto-merge prerequisites are satisfied\./,
    );
    assert.doesNotMatch(herdrMatrix.startupGateMarkdown, /LOCKED OUT/);

    const claudeMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { CLAUDE_CODE: "1" } }),
    });
    assert.equal(claudeMatrix.degraded, true);
    assert.equal(claudeMatrix.capabilities.readOnlySandbox, true);
    assert.equal(claudeMatrix.capabilities.worktreeIsolation, true);
    assert.equal(claudeMatrix.capabilities.crossVendorBlindReview, false);
    assert.equal(claudeMatrix.capabilities.paneHardExhaustionTakeover, false);
    assert.equal(claudeMatrix.capabilities.independentProcessCancel, false);
    assert.deepEqual(claudeMatrix.missingAutoMergePrerequisites, [
      "crossVendorBlindReview",
      "paneHardExhaustionTakeover",
      "independentProcessCancel",
    ]);
    assert.match(claudeMatrix.startupGateMarkdown, /host-native-subagent/);
    assert.match(claudeMatrix.startupGateMarkdown, /crossVendorBlindReview.*MISSING/);
    assert.match(claudeMatrix.startupGateMarkdown, /candidate_pr_only/);

    const cursorMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { CURSOR_AGENT: "1" } }),
    });
    assert.equal(cursorMatrix.capabilities.readOnlySandbox, true);
    assert.equal(cursorMatrix.capabilities.worktreeIsolation, true);
    assert.equal(cursorMatrix.capabilities.paneHardExhaustionTakeover, false);

    const agentSkillsMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { AGENT_SKILLS_HOST: "std" } }),
    });
    assert.deepEqual(agentSkillsMatrix.missingCapabilities, [...CAPABILITY_KEYS]);

    const genericMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: {} }),
    });
    assert.deepEqual(genericMatrix.missingCapabilities, [...CAPABILITY_KEYS]);
  });

  it("resolves capability matrices from TransportCapabilityContext with fallbackEnv precedence and computes auto-merge lockout reasons", () => {
    const fallbackEnv = { CLAUDE_CODE: "1" };
    const fromFallback = resolveCapabilityMatrixFromContext({}, fallbackEnv);
    assert.equal(fromFallback.transportMode, "host-native-subagent");
    assert.equal(fromFallback.host, "claude-code");
    assert.equal(fromFallback.degraded, true);

    const contextEnvWins = resolveCapabilityMatrixFromContext(
      { env: { HERDR_ENV: "1" } },
      fallbackEnv,
    );
    assert.equal(contextEnvWins.transportMode, "herdr-patmat");
    assert.equal(contextEnvWins.host, "herdr");
    assert.equal(contextEnvWins.degraded, false);

    const emptyDefault = resolveCapabilityMatrixFromContext({});
    assert.equal(emptyDefault.transportMode, "host-native-subagent");
    assert.equal(emptyDefault.host, "generic");

    const host: NativeHostKind = "cursor";
    const overrides: CapabilityOverrides = {
      crossVendorBlindReview: true,
      paneHardExhaustionTakeover: true,
      independentProcessCancel: true,
    };
    const forcedContext: TransportCapabilityContext = {
      env: { HERDR_ENV: "1" },
      forcedMode: "host-native-subagent",
      explicitHost: host,
      capabilityOverrides: overrides,
    };
    const forcedMatrix = resolveCapabilityMatrixFromContext(forcedContext);
    assert.equal(forcedMatrix.transportMode, "host-native-subagent");
    assert.equal(forcedMatrix.host, "cursor");
    assert.deepEqual(forcedMatrix.missingAutoMergePrerequisites, []);

    assert.throws(
      () =>
        resolveCapabilityMatrixFromContext(
          { forcedMode: "herdr-patmat" },
          { CLAUDE_CODE: "1" },
        ),
      NativeFallbackValidationError,
    );

    // getAutoMergeLockoutReason: undefined matrix or satisfied prerequisites -> undefined
    assert.equal(getAutoMergeLockoutReason(undefined, "full_auto"), undefined);
    assert.equal(getAutoMergeLockoutReason(contextEnvWins, "full_auto"), undefined);
    assert.equal(
      getAutoMergeLockoutReason(contextEnvWins, "candidate_pr_only"),
      undefined,
    );
    assert.equal(getAutoMergeLockoutReason(forcedMatrix, "full_auto"), undefined);

    // Missing prerequisites -> explicit lockout reason mentioning missing safeguards & candidate_pr_only
    const lockoutFullAuto = getAutoMergeLockoutReason(fromFallback, "full_auto");
    assert.ok(lockoutFullAuto !== undefined);
    assert.match(lockoutFullAuto, /crossVendorBlindReview/);
    assert.match(lockoutFullAuto, /candidate_pr_only/);

    const lockoutCandidateOnly = getAutoMergeLockoutReason(
      fromFallback,
      "candidate_pr_only",
    );
    assert.ok(lockoutCandidateOnly !== undefined);
    assert.match(lockoutCandidateOnly, /candidate_pr_only/);
  });
});

describe("Auto-merge safety lockout & Human Queue routing under degraded fallback", () => {
  it("refuses unattended auto-merge whenever ANY single auto-merge prerequisite is missing", () => {
    const baseTransport = detectTransportMode({
      env: {},
      explicitHost: "claude-code",
    });

    const missingCases = [
      "crossVendorBlindReview",
      "paneHardExhaustionTakeover",
      "independentProcessCancel",
    ] as const;

    for (const missingCap of missingCases) {
      const matrix = buildCapabilityMatrix({
        transport: baseTransport,
        overrides: {
          crossVendorBlindReview: missingCap !== "crossVendorBlindReview",
          readOnlySandbox: true,
          paneHardExhaustionTakeover:
            missingCap !== "paneHardExhaustionTakeover",
          independentProcessCancel: missingCap !== "independentProcessCancel",
          worktreeIsolation: true,
        },
      });

      assert.match(matrix.startupGateMarkdown, /LOCKED OUT/);
      assert.match(matrix.startupGateMarkdown, new RegExp(missingCap));

      const eligibility = evaluateAutoMergeEligibility({
        matrix,
        requestedMode: "full_auto",
      });

      assert.equal(eligibility.allowed, false);
      assert.equal(eligibility.effectiveLandingMode, "candidate_pr_only");
      assert.equal(eligibility.autoMergeLockedOut, true);
      assert.equal(eligibility.routeVerifiedPrToHumanQueue, true);
      assert.deepEqual(eligibility.missingPrerequisites, [missingCap]);
      assert.match(eligibility.reason, new RegExp(missingCap));
      assert.match(eligibility.reason, /candidate_pr_only/);

      const landing = routeCandidatePrForFallback({
        matrix,
        requestedMode: "full_auto",
        pr: {
          ticketId: "T-11",
          title: "Implement fallback adapter",
          prNumber: 42,
          headSha: "abc1234",
          blockedTicketIds: ["T-12"],
        },
      });

      assert.equal(landing.action, "route_to_human_queue");
      if (landing.action !== "route_to_human_queue") {
        assert.fail("Expected route_to_human_queue landing decision");
      }
      assert.equal(landing.landingMode, "candidate_pr_only");
      assert.equal(landing.humanQueueItem.category, "cli_capability_blocked");
      assert.equal(landing.humanQueueItem.itemId, "T-11");
      assert.equal(landing.humanQueueItem.blockingImpact, 1);
      assert.deepEqual(landing.humanQueueItem.blockedTicketIds, ["T-12"]);
      assert.match(landing.humanQueueItem.reason, new RegExp(missingCap));
      assert.match(landing.humanQueueItem.recoveryEntryPoint, /PR #42/);
      assert.match(landing.humanQueueItem.recoveryEntryPoint, /abc1234/);
    }
  });

  it("allows full_auto only when all 3 prerequisites are satisfied and honors explicit candidate_pr_only", () => {
    const herdrMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { HERDR_ENV: "1" } }),
    });

    const fullAuto = routeCandidatePrForFallback({
      matrix: herdrMatrix,
      requestedMode: "full_auto",
      pr: {
        ticketId: "T-20",
        title: "Safe ticket",
        prNumber: 100,
        headSha: "def5678",
      },
    });
    assert.equal(fullAuto.action, "allow_auto_merge");
    assert.equal(fullAuto.landingMode, "full_auto");
    assert.equal(fullAuto.eligibility.allowed, true);
    assert.equal(fullAuto.eligibility.autoMergeLockedOut, false);
    assert.equal(fullAuto.eligibility.routeVerifiedPrToHumanQueue, false);
    assert.match(fullAuto.eligibility.reason, /full_auto landing is permitted/);

    const explicitCandidateOnly = routeCandidatePrForFallback({
      matrix: herdrMatrix,
      requestedMode: "candidate_pr_only",
      pr: {
        ticketId: "T-21",
        title: "Manual merge requested",
        prNumber: 101,
        headSha: "1112223",
      },
    });
    assert.equal(explicitCandidateOnly.action, "route_to_human_queue");
    if (explicitCandidateOnly.action !== "route_to_human_queue") {
      assert.fail("Expected route_to_human_queue landing decision");
    }
    assert.equal(explicitCandidateOnly.landingMode, "candidate_pr_only");
    assert.equal(explicitCandidateOnly.eligibility.allowed, true);
    assert.equal(explicitCandidateOnly.eligibility.autoMergeLockedOut, false);
    assert.equal(
      explicitCandidateOnly.eligibility.routeVerifiedPrToHumanQueue,
      true,
    );
    assert.match(
      explicitCandidateOnly.eligibility.reason,
      /candidate_pr_only was explicitly requested/,
    );
    assert.equal(
      explicitCandidateOnly.humanQueueItem.category,
      "acceptance_pending",
    );

    const degradedRequestedCandidateOnly = evaluateAutoMergeEligibility({
      matrix: buildCapabilityMatrix({
        transport: detectTransportMode({ env: { CLAUDE_CODE: "1" } }),
      }),
      requestedMode: "candidate_pr_only",
    });
    assert.equal(degradedRequestedCandidateOnly.allowed, false);
    assert.equal(degradedRequestedCandidateOnly.autoMergeLockedOut, true);
    assert.equal(
      degradedRequestedCandidateOnly.effectiveLandingMode,
      "candidate_pr_only",
    );
  });

  it("validates candidate PR fields at the boundary", () => {
    const matrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: {} }),
    });
    assert.throws(
      () =>
        routeCandidatePrForFallback({
          matrix,
          requestedMode: "full_auto",
          pr: {
            ticketId: " ",
            title: "Bad ticket",
            prNumber: 1,
            headSha: "abc1234",
          },
        }),
      NativeFallbackValidationError,
    );
    assert.throws(
      () =>
        routeCandidatePrForFallback({
          matrix,
          requestedMode: "full_auto",
          pr: {
            ticketId: "T-1",
            title: "   ",
            prNumber: 1,
            headSha: "abc1234",
          },
        }),
      NativeFallbackValidationError,
    );
    assert.throws(
      () =>
        routeCandidatePrForFallback({
          matrix,
          requestedMode: "full_auto",
          pr: {
            ticketId: "T-1",
            title: "Valid title",
            prNumber: 1,
            headSha: " ",
          },
        }),
      NativeFallbackValidationError,
    );
    assert.throws(
      () =>
        routeCandidatePrForFallback({
          matrix,
          requestedMode: "full_auto",
          pr: {
            ticketId: "T-1",
            title: "Bad PR number",
            prNumber: 0,
            headSha: "abc1234",
          },
        }),
      NativeFallbackValidationError,
    );
  });
});

describe("Thin host-native subagent dispatch adapter", () => {
  it("dispatches tagged prompts, enforces v1 token stripping, and reports read-only enforcement honestly", async () => {
    const claudeMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { CLAUDE_CODE: "1" } }),
    });
    const captured: NativeSubagentRequest[] = [];

    const reviewerResult = await dispatchNativeSubagent({
      matrix: claudeMatrix,
      role: "Reviewer",
      model: "claude-opus-4-6",
      cwd: "/tmp/worktree-t11",
      prompt: "Review diff for Spec #1 compliance",
      taskTag: {
        runId: "run-11",
        ticketId: "T-11",
        attempt: 1,
        seat: "reviewer-1",
      },
      baseEnv: {
        PATH: "/usr/bin",
        GH_TOKEN: "ghp_secret12345678",
        GITHUB_TOKEN: "ghp_other12345678",
      },
      timeoutMs: 500,
      runner: {
        invoke(request) {
          captured.push(request);
          return { ok: true, output: "VERDICT: PASS" };
        },
      },
    });

    assert.equal(reviewerResult.ok, true);
    if (!reviewerResult.ok) {
      assert.fail("Expected reviewerResult.ok === true");
    }
    assert.equal(reviewerResult.status, "completed");
    assert.equal(reviewerResult.output, "VERDICT: PASS");
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.host, "claude-code");
    assert.equal(captured[0]?.readOnlyRequested, true);
    assert.equal(captured[0]?.readOnlyEnforced, true);
    assert.equal(captured[0]?.gitHubWriteTokensStripped, true);
    assert.equal(captured[0]?.env.GH_TOKEN, undefined);
    assert.equal(captured[0]?.env.GITHUB_TOKEN, undefined);
    assert.equal(captured[0]?.env.PATH, "/usr/bin");
    assert.ok(
      captured[0]?.prompt.startsWith(
        "[linear-mode run=run-11 ticket=T-11 attempt=1 seat=reviewer-1]\n",
      ),
    );

    const genericMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: {} }),
    });
    const unEnforcedReviewer = await dispatchNativeSubagent({
      matrix: genericMatrix,
      role: "Reviewer",
      model: "claude-opus-4-6",
      cwd: "/tmp/worktree-t11",
      prompt: "Review without sandbox",
      taskTag: {
        runId: "run-11",
        ticketId: "T-11",
        attempt: 1,
        seat: "reviewer-generic",
      },
      baseEnv: { GH_TOKEN: "ghp_secret12345678" },
      timeoutMs: 1,
      runner: {
        invoke(request) {
          captured.push(request);
          return { ok: true, output: "PASS" };
        },
      },
    });
    assert.equal(unEnforcedReviewer.ok, true);
    assert.equal(captured[1]?.readOnlyRequested, true);
    assert.equal(captured[1]?.readOnlyEnforced, false);
    assert.equal(captured[1]?.gitHubWriteTokensStripped, true);

    const coordinatorResult = await dispatchNativeSubagent({
      matrix: claudeMatrix,
      role: "Coordinator",
      model: "claude-opus-4-6",
      cwd: "/tmp/worktree-t11",
      prompt: "Coordinate ticket",
      taskTag: {
        runId: "run-11",
        ticketId: "T-11",
        attempt: 1,
        seat: "coord",
      },
      baseEnv: { GH_TOKEN: "ghp_coordtoken12345" },
      timeoutMs: 500,
      runner: {
        invoke(request) {
          captured.push(request);
          return { ok: true };
        },
      },
    });
    assert.equal(coordinatorResult.ok, true);
    if (!coordinatorResult.ok) {
      assert.fail("Expected coordinatorResult.ok === true");
    }
    assert.equal(coordinatorResult.output, "");
    assert.equal(captured[2]?.readOnlyRequested, false);
    assert.equal(captured[2]?.readOnlyEnforced, false);
    assert.equal(captured[2]?.gitHubWriteTokensStripped, false);
    assert.equal(captured[2]?.env.GH_TOKEN, "ghp_coordtoken12345");
  });

  it("handles execution failure, runner exceptions, bounded timeout, invalid timeout, and boundary violations", async () => {
    const claudeMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { CLAUDE_CODE: "1" } }),
    });
    const baseInput = {
      matrix: claudeMatrix,
      role: "Implementer" as const,
      model: "claude-opus-4-6",
      cwd: "/tmp/worktree",
      prompt: "Implement feature",
      taskTag: { runId: "run-1", ticketId: "T-1", attempt: 1, seat: "impl" },
      baseEnv: {},
      timeoutMs: 50,
    };

    const invalidTimeout = await dispatchNativeSubagent({
      ...baseInput,
      timeoutMs: 0,
      runner: { invoke: () => ({ ok: true }) },
    });
    assert.equal(invalidTimeout.ok, false);
    assert.equal(invalidTimeout.status, "invalid_timeout");

    const failed = await dispatchNativeSubagent({
      ...baseInput,
      runner: { invoke: () => ({ ok: false, error: "subagent syntax crash" }) },
    });
    assert.equal(failed.ok, false);
    if (failed.ok) {
      assert.fail("Expected failed.ok === false");
    }
    assert.equal(failed.status, "execution_failed");
    assert.match(failed.reason, /subagent syntax crash/);

    const failedDefaultReason = await dispatchNativeSubagent({
      ...baseInput,
      runner: { invoke: () => ({ ok: false }) },
    });
    assert.equal(failedDefaultReason.ok, false);
    assert.equal(failedDefaultReason.status, "execution_failed");

    const thrown = await dispatchNativeSubagent({
      ...baseInput,
      runner: {
        invoke: () => {
          throw new Error("host bridge disconnected");
        },
      },
    });
    assert.equal(thrown.ok, false);
    if (thrown.ok) {
      assert.fail("Expected thrown.ok === false");
    }
    assert.equal(thrown.status, "invocation_failed");
    assert.match(thrown.reason, /host bridge disconnected/);

    const thrownNonError = await dispatchNativeSubagent({
      ...baseInput,
      runner: {
        invoke() {
          throw "plain string error";
        },
      },
    });
    assert.equal(thrownNonError.ok, false);
    if (thrownNonError.ok) {
      assert.fail("Expected thrownNonError.ok === false");
    }
    assert.equal(thrownNonError.status, "invocation_failed");
    assert.match(thrownNonError.reason, /plain string error/);

    const timedOut = await dispatchNativeSubagent({
      ...baseInput,
      timeoutMs: 15,
      runner: {
        invoke: () =>
          new Promise((resolve) => {
            const handle = setTimeout(
              () => resolve({ ok: true, output: "too late" }),
              200,
            );
            handle.unref();
          }),
      },
    });
    assert.equal(timedOut.ok, false);
    if (timedOut.ok) {
      assert.fail("Expected timedOut.ok === false");
    }
    assert.equal(timedOut.status, "timeout");
    assert.equal(timedOut.independentCancelAvailable, false);
    assert.match(timedOut.reason, /15ms/);

    const herdrMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { HERDR_ENV: "1" } }),
    });
    await assert.rejects(
      () =>
        dispatchNativeSubagent({
          ...baseInput,
          matrix: herdrMatrix,
          runner: { invoke: () => ({ ok: true }) },
        }),
      NativeFallbackValidationError,
    );

    await assert.rejects(
      () =>
        dispatchNativeSubagent({
          ...baseInput,
          prompt: "   ",
          runner: { invoke: () => ({ ok: true }) },
        }),
      NativeFallbackValidationError,
    );
  });
});

describe("Redacted Audit Digest degradation section", () => {
  it("renders degraded transport mode, exact missing capabilities, Human Queue reason, and redacts secrets/paths", () => {
    const matrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { CURSOR_AGENT: "1" } }),
    });
    const eligibility = evaluateAutoMergeEligibility({
      matrix,
      requestedMode: "full_auto",
    });
    const landing = routeCandidatePrForFallback({
      matrix,
      requestedMode: "full_auto",
      pr: {
        ticketId: "T-11",
        title: "Add native fallback",
        prNumber: 77,
        headSha: "999aaaa",
        blockedTicketIds: ["T-12"],
      },
    });
    assert.equal(landing.action, "route_to_human_queue");
    if (landing.action !== "route_to_human_queue") {
      assert.fail("Expected route_to_human_queue landing decision");
    }

    const degradation = buildDegradedAuditSection({
      matrix,
      eligibility,
      candidatePrsRoutedToHumanQueue: [
        { ticketId: "T-11", prNumber: 77, headSha: "999aaaa" },
      ],
      notes: [
        "Local path /Users/alice/secret-repo/token.txt with GH_TOKEN=ghp_supersecret12345 and sk-liveapikey987654",
        "Header Bearer abcdef1234567890 rejected in C:\\Users\\alice\\repo",
      ],
    });

    assert.equal(degradation.degraded, true);
    assert.equal(degradation.transportMode, "host-native-subagent");
    assert.equal(degradation.host, "cursor");
    assert.equal(degradation.effectiveLandingMode, "candidate_pr_only");
    assert.equal(degradation.autoMergeRefused, true);
    assert.deepEqual(degradation.missingAutoMergePrerequisites, [
      "crossVendorBlindReview",
      "paneHardExhaustionTakeover",
      "independentProcessCancel",
    ]);
    assert.match(degradation.markdown, /## Transport Mode & Degradation Summary/);
    assert.match(degradation.markdown, /host-native-subagent/);
    assert.match(degradation.markdown, /cursor/);
    assert.match(degradation.markdown, /crossVendorBlindReview/);
    assert.match(degradation.markdown, /paneHardExhaustionTakeover/);
    assert.match(degradation.markdown, /independentProcessCancel/);
    assert.match(degradation.markdown, /PR #77/);
    assert.doesNotMatch(degradation.markdown, /\/Users\/alice/);
    assert.doesNotMatch(degradation.markdown, /C:\\Users\\alice/);
    assert.doesNotMatch(degradation.markdown, /ghp_supersecret12345/);
    assert.doesNotMatch(degradation.markdown, /sk-liveapikey987654/);
    assert.doesNotMatch(degradation.markdown, /abcdef1234567890/);
    assert.match(degradation.markdown, /\[REDACTED:PATH\]/);
    assert.match(degradation.markdown, /\[REDACTED:ENV\]/);
    assert.match(degradation.markdown, /\[REDACTED:API_KEY\]/);
    assert.match(degradation.markdown, /\[REDACTED:AUTH\]/);

    const digest = buildAuditDigest({
      runId: "run-11",
      specId: "#1",
      specTitle: "Linear Mode v1",
      generatedAt: "2026-12-04T15:00:00Z",
      integratedBaseSha: "e359bb0",
      specStatus: "open_awaiting_human",
      automatableFrontierExhausted: true,
      mergedPrs: [],
      verdictSummaries: [
        {
          ticketId: "T-11",
          prNumber: 77,
          status: "candidate_pr_ready",
          reviewSummary: "Host-native single-vendor PASS (degraded)",
          verificationSummary: "All unit tests passed",
        },
      ],
      tradeoffs: [],
      residualRisks: [],
      evidenceIssues: [],
      circuitBreakers: [],
      humanQueue: [landing.humanQueueItem],
    });

    const combined = attachDegradationToAuditDigest(digest, degradation);
    assert.match(combined.markdown, /# Audit Digest — #1: Linear Mode v1/);
    assert.match(combined.markdown, /## Prioritized Human Queue/);
    assert.match(combined.markdown, /## Transport Mode & Degradation Summary/);
    assert.match(combined.markdown, /candidate_pr_only/);
    assert.doesNotMatch(combined.markdown, /ghp_supersecret12345/);

    const singleMissingMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { CLAUDE_CODE: "1" } }),
      overrides: {
        crossVendorBlindReview: false,
        readOnlySandbox: true,
        paneHardExhaustionTakeover: true,
        independentProcessCancel: true,
        worktreeIsolation: true,
      },
    });
    const singleMissingEligibility = evaluateAutoMergeEligibility({
      matrix: singleMissingMatrix,
      requestedMode: "full_auto",
    });
    const singleMissingSection = buildDegradedAuditSection({
      matrix: singleMissingMatrix,
      eligibility: singleMissingEligibility,
      notes: ["Single note about fallback"],
    });
    assert.match(
      singleMissingSection.markdown,
      /Missing Capabilities: crossVendorBlindReview/,
    );
    assert.match(
      singleMissingSection.markdown,
      /Missing Auto-Merge Prerequisites: crossVendorBlindReview/,
    );
    assert.match(singleMissingSection.markdown, /### Degradation Notes/);
    assert.match(singleMissingSection.markdown, /Single note about fallback/);
    assert.doesNotMatch(
      singleMissingSection.markdown,
      /### Candidate PRs Routed to Human Queue/,
    );

    const nonDegradedMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { HERDR_ENV: "1" } }),
    });
    const nonDegradedEligibility = evaluateAutoMergeEligibility({
      matrix: nonDegradedMatrix,
      requestedMode: "full_auto",
    });
    const nonDegradedSection = buildDegradedAuditSection({
      matrix: nonDegradedMatrix,
      eligibility: nonDegradedEligibility,
    });
    assert.equal(nonDegradedSection.degraded, false);
    assert.equal(nonDegradedSection.autoMergeRefused, false);
    assert.match(nonDegradedSection.markdown, /Degraded Mode: no/);
    assert.match(nonDegradedSection.markdown, /Missing Capabilities: none/);
    assert.match(
      nonDegradedSection.markdown,
      /Missing Auto-Merge Prerequisites: none/,
    );
    assert.doesNotMatch(
      nonDegradedSection.markdown,
      /### Candidate PRs Routed to Human Queue/,
    );
    assert.doesNotMatch(nonDegradedSection.markdown, /### Degradation Notes/);
  });

  it("wires optional degradation directly into buildAuditDigest and formatAuditDigestMarkdown with full redaction", () => {
    const matrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { CLAUDE_CODE: "1" } }),
    });
    const eligibility = evaluateAutoMergeEligibility({
      matrix,
      requestedMode: "full_auto",
    });
    const degradation = buildDegradedAuditSection({
      matrix,
      eligibility,
      candidatePrsRoutedToHumanQueue: [
        { ticketId: "T-11", prNumber: 88, headSha: "abc1234" },
      ],
      notes: ["Secret GH_TOKEN=ghp_secretvalue12345678 in /Users/bob/project"],
    });

    const digestWithDegradation = buildAuditDigest({
      runId: "run-degraded-1",
      specId: "#1",
      specTitle: "Linear Mode v1",
      generatedAt: "2026-12-04T15:00:00Z",
      integratedBaseSha: "e359bb0",
      specStatus: "open_awaiting_human",
      automatableFrontierExhausted: true,
      mergedPrs: [],
      verdictSummaries: [],
      tradeoffs: [],
      residualRisks: [],
      evidenceIssues: [],
      circuitBreakers: [],
      humanQueue: [],
      degradation,
    });

    assert.ok(digestWithDegradation.degradation);
    if (digestWithDegradation.degradation === undefined) {
      assert.fail("Expected degradation section on AuditDigest");
    }
    assert.equal(digestWithDegradation.degradation.degraded, true);
    assert.equal(digestWithDegradation.degradation.transportMode, "host-native-subagent");
    assert.equal(digestWithDegradation.degradation.host, "claude-code");
    assert.equal(digestWithDegradation.degradation.effectiveLandingMode, "candidate_pr_only");
    assert.deepEqual(digestWithDegradation.degradation.missingAutoMergePrerequisites, [
      "crossVendorBlindReview",
      "paneHardExhaustionTakeover",
      "independentProcessCancel",
    ]);
    assert.doesNotMatch(digestWithDegradation.degradation.notes[0] ?? "", /ghp_secretvalue12345678/);
    assert.doesNotMatch(digestWithDegradation.degradation.notes[0] ?? "", /\/Users\/bob/);

    const directMarkdown = formatAuditDigestMarkdown(digestWithDegradation);
    assert.match(directMarkdown, /# Audit Digest — #1: Linear Mode v1/);
    assert.match(directMarkdown, /## Transport Mode & Degradation Summary/);
    assert.match(directMarkdown, /host-native-subagent/);
    assert.match(directMarkdown, /crossVendorBlindReview/);
    assert.match(directMarkdown, /PR #88/);
    assert.doesNotMatch(directMarkdown, /ghp_secretvalue12345678/);
    assert.doesNotMatch(directMarkdown, /\/Users\/bob/);

    // Without degradation, section is omitted cleanly
    const plainDigest = buildAuditDigest({
      runId: "run-plain-1",
      specId: "#1",
      specTitle: "Linear Mode v1",
      generatedAt: "2026-12-04T15:00:00Z",
      integratedBaseSha: "e359bb0",
      specStatus: "closed_accepted",
      automatableFrontierExhausted: true,
      mergedPrs: [],
      verdictSummaries: [],
      tradeoffs: [],
      residualRisks: [],
      evidenceIssues: [],
      circuitBreakers: [],
      humanQueue: [],
    });
    assert.equal(plainDigest.degradation, undefined);
    assert.doesNotMatch(
      formatAuditDigestMarkdown(plainDigest),
      /## Transport Mode & Degradation Summary/,
    );
  });
});

describe("Startup Gate integration with non-Herdr Capability Matrix", () => {
  function makeReadyPreflight(): PreflightReport {
    const readyRoles: readonly RoleAvailability[] = [
      {
        role: "Coordinator",
        status: "ready",
        primaryStatus: "ready",
        secondaryStatus: "ready",
        activeTier: "primary",
      },
      {
        role: "Researcher",
        status: "ready",
        primaryStatus: "ready",
        secondaryStatus: "ready",
        activeTier: "primary",
      },
      {
        role: "Implementer",
        status: "ready",
        primaryStatus: "ready",
        secondaryStatus: "ready",
        activeTier: "primary",
      },
      {
        role: "Reviewer",
        seatId: "reviewer-claude",
        status: "ready",
        primaryStatus: "ready",
        secondaryStatus: "ready",
        activeTier: "primary",
      },
      {
        role: "Reviewer",
        seatId: "reviewer-codex",
        status: "ready",
        primaryStatus: "ready",
        secondaryStatus: "ready",
        activeTier: "primary",
      },
      {
        role: "Verifier",
        seatId: "verifier-1",
        status: "ready",
        primaryStatus: "ready",
        secondaryStatus: "ready",
        activeTier: "primary",
      },
    ];
    return {
      status: "ready",
      canRunFullAuto: true,
      canRunCandidatePrOnly: true,
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      baseSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      worktreeParentDir: "/trusted/worktrees",
      remoteWritesExecuted: 0,
      trustScopeExpanded: false,
      findings: [],
      verifiedSkills: [{ name: "tdd", version: "1.0.0" }],
      cliProbes: [],
      blockedCapabilities: [],
      roleAvailability: readyRoles,
      unaffectedRoles: readyRoles,
      degradedRoles: [],
      blockedRoles: [],
    };
  }

  it("displays Capability Matrix in Startup Gate prompt, refuses full_auto when prerequisites are missing, and freezes candidate_pr_only snapshot", () => {
    const config = makeSampleConfig();
    const preflight = makeReadyPreflight();
    const budgets = {
      runWallClockMs: 600_000,
      ticketWallClockMs: 120_000,
      maxSubagentSpawns: 10,
      maxFixRounds: 3,
    };

    const degradedMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { CLAUDE_CODE: "1" } }),
    });

    const prompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec 1\n",
      globalConfig: config,
      preflight,
      budgets,
      authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      requestedExecutionMode: "full_auto",
      capabilityMatrix: degradedMatrix,
    });

    assert.equal(prompt.capabilityMatrix, degradedMatrix);
    assert.match(prompt.summaryMarkdown, /## Startup Gate Capability Matrix/);
    assert.match(prompt.summaryMarkdown, /host-native-subagent/);
    assert.match(prompt.summaryMarkdown, /crossVendorBlindReview.*MISSING/);
    assert.match(prompt.summaryMarkdown, /LOCKED OUT/);
    assert.ok(
      prompt.degradedReasons.some((reason) =>
        reason.includes("crossVendorBlindReview") && reason.includes("candidate_pr_only"),
      ),
    );

    // Requesting full_auto MUST be refused even though preflight is ready and merge_pr is authorized
    const refusedFullAuto = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec 1\n",
      globalConfig: config,
      preflight,
      budgets,
      authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      requestedExecutionMode: "full_auto",
      capabilityMatrix: degradedMatrix,
      approval: {
        specApproved: true,
        executionMode: "full_auto",
        degradedModeAcknowledged: true,
      },
    });
    assert.equal(refusedFullAuto.ok, false);
    if (!refusedFullAuto.ok) {
      assert.equal(refusedFullAuto.reason, "capability_matrix_blocks_full_auto");
      assert.match(refusedFullAuto.message, /candidate_pr_only/);
      assert.match(refusedFullAuto.message, /crossVendorBlindReview/);
    }

    // Opting into candidate_pr_only succeeds and freezes capabilityMatrix + degraded=true onto snapshot
    const frozenCandidateOnly = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec 1\n",
      globalConfig: config,
      preflight,
      budgets,
      authorizedWrites: ["push_branch", "create_pr"],
      capabilityMatrix: degradedMatrix,
      frozenAt: "2026-12-04T15:00:00.000Z",
      approval: {
        specApproved: true,
        executionMode: "candidate_pr_only",
      },
    });
    assert.equal(frozenCandidateOnly.ok, true);
    if (!frozenCandidateOnly.ok) return;
    assert.equal(frozenCandidateOnly.snapshot.executionMode, "candidate_pr_only");
    assert.equal(frozenCandidateOnly.snapshot.degraded, true);
    assert.ok(
      frozenCandidateOnly.snapshot.degradedReasons.some((reason) =>
        reason.includes("candidate_pr_only"),
      ),
    );
    assert.deepEqual(frozenCandidateOnly.snapshot.capabilityMatrix, degradedMatrix);
    assert.equal(Object.isFrozen(frozenCandidateOnly.snapshot.capabilityMatrix), true);

    // Full Herdr Capability Matrix allows full_auto and freezes capabilityMatrix with degraded=false
    const herdrMatrix = buildCapabilityMatrix({
      transport: detectTransportMode({ env: { HERDR_ENV: "1" } }),
    });
    const herdrPrompt = buildStartupGatePrompt({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec 1\n",
      globalConfig: config,
      preflight,
      budgets,
      authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      requestedExecutionMode: "full_auto",
      capabilityMatrix: herdrMatrix,
    });
    assert.equal(herdrPrompt.degradedReasons.length, 0);
    assert.match(herdrPrompt.summaryMarkdown, /herdr-patmat/);

    const frozenHerdr = freezeRunSnapshot({
      repoId: "x9ggg/linear-mode",
      baseBranch: "main",
      specId: "#1",
      specContent: "# Spec 1\n",
      globalConfig: config,
      preflight,
      budgets,
      authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
      requestedExecutionMode: "full_auto",
      capabilityMatrix: herdrMatrix,
      frozenAt: "2026-12-04T15:00:00.000Z",
      approval: {
        specApproved: true,
      },
    });
    assert.equal(frozenHerdr.ok, true);
    if (!frozenHerdr.ok) return;
    assert.equal(frozenHerdr.snapshot.executionMode, "full_auto");
    assert.equal(frozenHerdr.snapshot.degraded, false);
    assert.deepEqual(frozenHerdr.snapshot.capabilityMatrix, herdrMatrix);
    assert.equal(Object.isFrozen(frozenHerdr.snapshot.capabilityMatrix), true);
  });
});
