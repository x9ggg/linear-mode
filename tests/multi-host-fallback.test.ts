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
  buildDegradedAuditSection,
  formatAuditDigestMarkdown,
  getAuditDigestPath,
  loadAuditDigestFile,
  saveAuditDigest,
  saveAuditDigestWithLease,
} from "../src/audit/digest.ts";
import { DEFAULT_RED_LINE_POLICY } from "../src/config/config.ts";
import {
  createRoleDispatcher,
  DispatchValidationError,
  type NativeSubagentRequest,
  resolveCapabilityMatrixFromContext,
} from "../src/dispatch/role-dispatch.ts";
import { evaluateAutoMergeLockPolicy } from "../src/domain/landing-policy.ts";
import {
  AUTO_MERGE_REQUIRED_CAPABILITIES,
  CAPABILITY_KEYS,
  type CapabilityOverrides,
  type ExecutionConfig,
  type LinearModeConfig,
  type NativeHostKind,
  type TransportCapabilityContext,
} from "../src/domain/types.ts";
import {
  buildStartupGatePrompt,
  freezeRunSnapshot,
} from "../src/preflight/gate.ts";
import type { PreflightReport, RoleAvailability } from "../src/preflight/probe.ts";
import { createRunBudgetState } from "../src/state/budget.ts";
import { openRunControlPlane } from "../src/state/checkpoint.ts";
import { ensureRunStateDirs, resolveRunStatePaths } from "../src/state/paths.ts";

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

describe("Non-Herdr Capability Matrix resolution & unified Auto-Merge Lock Policy", () => {
  it("resolves capability matrices from TransportCapabilityContext across Herdr and native hosts and validates invalid modes/hosts", () => {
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

    const herdr = resolveCapabilityMatrixFromContext({ env: { HERDR_ENV: "1" } });
    assert.equal(herdr.transportMode, "herdr-patmat");
    assert.equal(herdr.degraded, false);
    assert.equal(herdr.host, "herdr");
    assert.deepEqual(herdr.missingCapabilities, []);
    assert.deepEqual(herdr.missingAutoMergePrerequisites, []);
    assert.match(herdr.startupGateMarkdown, /herdr-patmat/);
    assert.match(
      herdr.startupGateMarkdown,
      /All unattended auto-merge prerequisites are satisfied\./,
    );
    assert.doesNotMatch(herdr.startupGateMarkdown, /LOCKED OUT/);

    const claudeMatrix = resolveCapabilityMatrixFromContext(
      {},
      { CLAUDE_CODE: "1" },
    );
    assert.equal(claudeMatrix.transportMode, "host-native-subagent");
    assert.equal(claudeMatrix.degraded, true);
    assert.equal(claudeMatrix.host, "claude-code");
    assert.equal(claudeMatrix.capabilities.readOnlySandbox, true);
    assert.equal(claudeMatrix.capabilities.worktreeIsolation, true);
    assert.deepEqual(claudeMatrix.missingAutoMergePrerequisites, [
      "crossVendorBlindReview",
      "paneHardExhaustionTakeover",
      "independentProcessCancel",
    ]);
    assert.match(claudeMatrix.startupGateMarkdown, /LOCKED OUT/);
    assert.match(claudeMatrix.startupGateMarkdown, /crossVendorBlindReview.*MISSING/);

    const cursorMatrix = resolveCapabilityMatrixFromContext({
      env: { HERDR_ENV: "0", CURSOR_TRACE_ID: "trace-123" },
    });
    assert.equal(cursorMatrix.host, "cursor");
    assert.equal(cursorMatrix.capabilities.readOnlySandbox, true);
    assert.equal(cursorMatrix.capabilities.worktreeIsolation, true);

    const agentSkillsMatrix = resolveCapabilityMatrixFromContext({
      env: { AGENT_SKILLS_HOST: "opencode" },
    });
    assert.equal(agentSkillsMatrix.host, "agent-skills");
    assert.deepEqual(agentSkillsMatrix.missingCapabilities, [...CAPABILITY_KEYS]);

    const genericMatrix = resolveCapabilityMatrixFromContext({});
    assert.equal(genericMatrix.host, "generic");
    assert.deepEqual(genericMatrix.missingCapabilities, [...CAPABILITY_KEYS]);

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
      (error: unknown) =>
        error instanceof DispatchValidationError &&
        /HERDR_ENV/i.test(error.message),
    );
    assert.throws(
      () =>
        resolveCapabilityMatrixFromContext(
          JSON.parse('{"env":{},"forcedMode":"ssh-tunnel"}'),
        ),
      DispatchValidationError,
    );
    assert.throws(
      () =>
        resolveCapabilityMatrixFromContext(
          JSON.parse('{"env":{},"explicitHost":"vscode-unknown"}'),
        ),
      DispatchValidationError,
    );
  });

  it("enforces all 3 auto-merge prerequisites uniformly in evaluateAutoMergeLockPolicy", () => {
    const herdrMatrix = resolveCapabilityMatrixFromContext({
      env: { HERDR_ENV: "1" },
    });

    // Missing ANY single capability prerequisite locks out auto-merge
    for (const missingCap of AUTO_MERGE_REQUIRED_CAPABILITIES) {
      const matrix = resolveCapabilityMatrixFromContext({
        env: {},
        explicitHost: "claude-code",
        capabilityOverrides: {
          crossVendorBlindReview: missingCap !== "crossVendorBlindReview",
          readOnlySandbox: true,
          paneHardExhaustionTakeover:
            missingCap !== "paneHardExhaustionTakeover",
          independentProcessCancel: missingCap !== "independentProcessCancel",
          worktreeIsolation: true,
        },
      });
      const decision = evaluateAutoMergeLockPolicy({
        requestedMode: "full_auto",
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        capabilityMatrix: matrix,
      });
      assert.equal(decision.allowAutoMerge, false);
      assert.equal(decision.effectiveLandingMode, "candidate_pr_only");
      assert.equal(decision.routeToHumanQueue, true);
      assert.equal(decision.autoMergeLockedOut, true);
      assert.deepEqual(decision.missingAutoMergePrerequisites, [missingCap]);
      assert.equal(decision.missingMergeAuthorization, false);
      assert.match(decision.reason, new RegExp(missingCap));
      assert.match(decision.reason, /candidate_pr_only/);
    }

    // Missing "merge_pr" in authorizedWrites locks out auto-merge even in Herdr + full_auto
    const missingMergeAuth = evaluateAutoMergeLockPolicy({
      snapshot: {
        executionMode: "full_auto",
        authorizedWrites: ["push_branch", "create_pr"],
        capabilityMatrix: herdrMatrix,
      },
    });
    assert.equal(missingMergeAuth.allowAutoMerge, false);
    assert.equal(missingMergeAuth.effectiveLandingMode, "candidate_pr_only");
    assert.equal(missingMergeAuth.routeToHumanQueue, true);
    assert.equal(missingMergeAuth.autoMergeLockedOut, true);
    assert.equal(missingMergeAuth.missingMergeAuthorization, true);
    assert.match(missingMergeAuth.reason, /merge_pr/);

    // Explicit candidate_pr_only locks out auto-merge even when capabilities & merge_pr hold
    const explicitCandidateOnly = evaluateAutoMergeLockPolicy({
      snapshot: {
        executionMode: "candidate_pr_only",
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        capabilityMatrix: herdrMatrix,
      },
    });
    assert.equal(explicitCandidateOnly.allowAutoMerge, false);
    assert.equal(explicitCandidateOnly.effectiveLandingMode, "candidate_pr_only");
    assert.equal(explicitCandidateOnly.routeToHumanQueue, true);
    assert.equal(explicitCandidateOnly.autoMergeLockedOut, true);
    assert.equal(explicitCandidateOnly.missingMergeAuthorization, false);

    // Degraded snapshot.capabilityMatrix must NOT be bypassed by a full-Herdr runtime capabilityMatrix
    const degradedSnapshotOverridden = evaluateAutoMergeLockPolicy({
      snapshot: {
        executionMode: "full_auto",
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        capabilityMatrix: resolveCapabilityMatrixFromContext({
          env: { CLAUDECODE: "1" },
        }),
      },
      capabilityMatrix: herdrMatrix,
    });
    assert.equal(degradedSnapshotOverridden.allowAutoMerge, false);
    assert.equal(degradedSnapshotOverridden.effectiveLandingMode, "candidate_pr_only");
    assert.equal(degradedSnapshotOverridden.autoMergeLockedOut, true);
    assert.ok(degradedSnapshotOverridden.missingAutoMergePrerequisites.length > 0);

    // Only when all 3 prerequisites hold is full_auto permitted
    const allowed = evaluateAutoMergeLockPolicy({
      snapshot: {
        executionMode: "full_auto",
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        capabilityMatrix: herdrMatrix,
      },
    });
    assert.equal(allowed.allowAutoMerge, true);
    assert.equal(allowed.effectiveLandingMode, "full_auto");
    assert.equal(allowed.routeToHumanQueue, false);
    assert.equal(allowed.autoMergeLockedOut, false);
    assert.equal(allowed.missingMergeAuthorization, false);
    assert.deepEqual(allowed.missingAutoMergePrerequisites, []);
  });
});

describe("Host-native RoleDispatcher behavior (env, read-only, failures, no pane takeover)", () => {
  it("dispatches tagged prompts via nativeRunner, strips write tokens on non-Coordinator, reports readOnlyEnforced honestly, and records techRetries", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-native-dispatch-"));
    try {
      const config = makeSampleConfig();
      const controlPlane = openRunControlPlane({
        runId: "run-native-1",
        stateRoot,
        now: () => "2026-12-06T10:30:00.000Z",
      });
      ensureRunStateDirs(controlPlane.inspect.paths);
      controlPlane.lifecycle.init({
        holderId: "coord",
        tier: "primary",
        budget: createRunBudgetState({
          limits: {
            maxRunWallClockMs: 600_000,
            maxRunSubagentSpawns: 20,
            maxTicketWallClockMs: 300_000,
            maxTicketSubagentSpawns: 20,
          },
          startedAtMs: 1_000,
        }),
      });

      const captured: NativeSubagentRequest[] = [];
      let runnerMode: "ok" | "fail" | "throw" | "timeout" = "ok";
      let fallbackCalls = 0;

      const claudeDispatcher = createRoleDispatcher({
        runId: "run-native-1",
        config,
        controlPlane,
        expectedEpoch: 1,
        baseEnv: {
          PATH: "/usr/bin",
          GH_TOKEN: "ghp_secret12345678",
          GITHUB_TOKEN: "ghp_other12345678",
        },
        timeouts: { ackTimeoutMs: 20, completionTimeoutMs: 25 },
        transportContext: { env: { CLAUDE_CODE: "1" } },
        nowMs: () => 2_000,
        nativeRunner: {
          invoke: (request) => {
            captured.push(request);
            if (runnerMode === "fail") {
              return { ok: false, error: "insufficient_quota: host crash" };
            }
            if (runnerMode === "throw") {
              throw new Error("host bridge disconnected");
            }
            if (runnerMode === "timeout") {
              return new Promise((resolve) => {
                const handle = setTimeout(
                  () => resolve({ ok: true, output: "too late" }),
                  150,
                );
                handle.unref();
              });
            }
            return {
              ok: true,
              output: request.role === "Reviewer" ? "VERDICT: PASS" : "",
            };
          },
        },
        tierFallback: {
          shouldFallback: () => {
            fallbackCalls += 1;
            return true;
          },
          buildMode: () => {
            fallbackCalls += 1;
            throw new Error("host-native mode must never attempt pane takeover");
          },
        },
      });

      assert.equal(claudeDispatcher.mode, "host-native-subagent");
      assert.equal(claudeDispatcher.capabilityMatrix.host, "claude-code");

      const revOutcome = await claudeDispatcher.dispatchRole({
        ticketId: "T-11",
        role: "Reviewer",
        seatId: "reviewer-claude",
        attempt: 1,
        cwd: "/tmp/worktree-t11",
        subject: "Review diff",
        prompt: "Review diff for Spec #1 compliance",
      });
      assert.equal(revOutcome.status, "completed");
      if (revOutcome.status === "completed") {
        assert.equal(revOutcome.mode, "host-native-subagent");
        assert.equal(revOutcome.replyBody, "VERDICT: PASS");
      }
      assert.equal(captured[0]?.host, "claude-code");
      assert.equal(captured[0]?.readOnlyRequested, true);
      assert.equal(captured[0]?.readOnlyEnforced, true);
      assert.equal(captured[0]?.gitHubWriteTokensStripped, true);
      assert.equal(captured[0]?.env.GH_TOKEN, undefined);
      assert.equal(captured[0]?.env.GITHUB_TOKEN, undefined);
      assert.equal(captured[0]?.env.PATH, "/usr/bin");
      assert.ok(
        captured[0]?.prompt.startsWith(
          "[linear-mode run=run-native-1 ticket=T-11 attempt=1 seat=reviewer-claude]\n",
        ),
      );

      const coordOutcome = await claudeDispatcher.dispatchRole({
        ticketId: "T-11",
        role: "Coordinator",
        seatId: "coord-1",
        attempt: 1,
        cwd: "/tmp/worktree-t11",
        subject: "Coordinate",
        prompt: "Coordinate ticket",
      });
      assert.equal(coordOutcome.status, "completed");
      assert.equal(captured[1]?.readOnlyRequested, false);
      assert.equal(captured[1]?.readOnlyEnforced, false);
      assert.equal(captured[1]?.gitHubWriteTokensStripped, false);
      assert.equal(captured[1]?.env.GH_TOKEN, "ghp_secret12345678");

      // Failure, runner throw, and timeout all record techRetries and NEVER invoke pane takeover
      runnerMode = "fail";
      const failOutcome = await claudeDispatcher.dispatchRole({
        ticketId: "T-11",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/worktree-t11",
        subject: "Impl",
        prompt: "Implement feature",
      });
      assert.equal(failOutcome.status, "failed");
      if (failOutcome.status === "failed") {
        assert.equal(failOutcome.techRetryRecorded, true);
        assert.match(failOutcome.reason, /insufficient_quota/);
        assert.equal(failOutcome.classification?.status, "hard_exhausted");
        if (failOutcome.classification?.status === "hard_exhausted") {
          assert.equal(failOutcome.classification.reason, "cli_quota_exhausted");
        }
      }

      runnerMode = "throw";
      const throwOutcome = await claudeDispatcher.dispatchRole({
        ticketId: "T-11",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 2,
        cwd: "/tmp/worktree-t11",
        subject: "Impl",
        prompt: "Implement feature",
      });
      assert.equal(throwOutcome.status, "failed");
      if (throwOutcome.status === "failed") {
        assert.equal(throwOutcome.code, "invocation_failed");
        assert.match(throwOutcome.reason, /host bridge disconnected/);
      }

      runnerMode = "timeout";
      const timeoutOutcome = await claudeDispatcher.dispatchRole({
        ticketId: "T-11",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 3,
        cwd: "/tmp/worktree-t11",
        subject: "Impl",
        prompt: "Implement feature",
      });
      assert.equal(timeoutOutcome.status, "failed");
      if (timeoutOutcome.status === "failed") {
        assert.equal(timeoutOutcome.code, "timeout");
        assert.match(timeoutOutcome.reason, /25ms/);
        assert.equal(timeoutOutcome.classification?.status, "hard_exhausted");
        if (timeoutOutcome.classification?.status === "hard_exhausted") {
          assert.equal(timeoutOutcome.classification.reason, "stalled_turn_timeout");
        }
      }

      assert.equal(fallbackCalls, 0);
      assert.equal(
        controlPlane.inspect.checkpoint().budget?.tickets["T-11"]?.techRetries,
        3,
      );

      // Mid-dispatch pause on native runner surfaces lease_inactive cleanly via recordTechRetry
      const pausedCp = openRunControlPlane({
        runId: "run-native-paused",
        stateRoot,
        now: () => "2026-12-06T10:35:00.000Z",
      });
      ensureRunStateDirs(pausedCp.inspect.paths);
      pausedCp.lifecycle.init({ holderId: "coord", tier: "primary" });
      const pausedNativeOutcome = await createRoleDispatcher({
        runId: "run-native-paused",
        config,
        controlPlane: pausedCp,
        expectedEpoch: 1,
        baseEnv: { GH_TOKEN: "ghp_secret12345678" },
        timeouts: { ackTimeoutMs: 20, completionTimeoutMs: 25 },
        transportContext: { env: { CLAUDECODE: "1" } },
        nowMs: () => 2_500,
        nativeRunner: {
          invoke: () => {
            pausedCp.lifecycle.humanPause.begin({
              expectedEpoch: 1,
              message: "Paused during native execution",
              baseline: {
                specId: "s1",
                specSnapshotHash: "h1",
                baseBranch: "main",
                baseSha: "0".repeat(40),
                tickets: [],
              },
            });
            return { ok: false, error: "aborted after pause" };
          },
        },
      }).dispatchRole({
        ticketId: "T-11",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 4,
        cwd: "/tmp/worktree-t11",
        subject: "Impl",
        prompt: "Implement feature",
      });
      assert.equal(pausedNativeOutcome.status, "lease_inactive");
      if (pausedNativeOutcome.status === "lease_inactive") {
        assert.equal(pausedNativeOutcome.code, "run_paused");
      }

      // Generic host honestly reports readOnlyEnforced: false for Reviewer
      const genericCaptured: NativeSubagentRequest[] = [];
      const genericDispatcher = createRoleDispatcher({
        runId: "run-native-1",
        config,
        controlPlane,
        expectedEpoch: 1,
        baseEnv: { GH_TOKEN: "ghp_secret12345678" },
        timeouts: { ackTimeoutMs: 20, completionTimeoutMs: 50 },
        transportContext: { env: {} },
        nowMs: () => 2_000,
        nativeRunner: {
          invoke: (req) => {
            genericCaptured.push(req);
            return { ok: true, output: "PASS" };
          },
        },
      });
      const genericRev = await genericDispatcher.dispatchRole({
        ticketId: "T-11",
        role: "Reviewer",
        seatId: "reviewer-claude",
        attempt: 1,
        cwd: "/tmp/worktree-t11",
        subject: "Review",
        prompt: "Review without sandbox",
      });
      assert.equal(genericRev.status, "completed");
      assert.equal(genericCaptured[0]?.readOnlyRequested, true);
      assert.equal(genericCaptured[0]?.readOnlyEnforced, false);
      assert.equal(genericCaptured[0]?.gitHubWriteTokensStripped, true);

      // Missing nativeRunner in host-native mode rejects at boundary
      assert.throws(
        () =>
          createRoleDispatcher({
            runId: "run-native-1",
            config,
            controlPlane,
            expectedEpoch: 1,
            baseEnv: {},
            timeouts: { ackTimeoutMs: 20, completionTimeoutMs: 50 },
            transportContext: { env: {} },
          }),
        DispatchValidationError,
      );
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});

describe("Consolidated Audit Digest degradation rendering, redaction & persistence (src/audit/digest.ts)", () => {
  it("renders degraded section via buildDegradedAuditSection, redacts secrets/paths, and round-trips through saveAuditDigest / loadAuditDigestFile", () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-audit-digest-"));
    try {
      const matrix = resolveCapabilityMatrixFromContext({
        env: { CURSOR_AGENT: "1" },
      });
      const policy = evaluateAutoMergeLockPolicy({
        requestedMode: "full_auto",
        authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
        capabilityMatrix: matrix,
      });

      const degradation = buildDegradedAuditSection({
        matrix,
        policy,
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
      assert.match(degradation.markdown, /PR #77/);
      assert.doesNotMatch(degradation.markdown, /\/Users\/alice/);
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
        generatedAt: "2026-12-06T11:00:00Z",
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
        humanQueue: [
          {
            itemId: "T-11",
            title: "Add native fallback",
            category: "cli_capability_blocked",
            reason: policy.reason,
            blockingImpact: 1,
            blockedTicketIds: ["T-12"],
            recoveryEntryPoint: "Review and merge PR #77 via Human Queue",
          },
        ],
        degradation,
      });

      const md = formatAuditDigestMarkdown(digest);
      assert.match(md, /# Audit Digest — #1: Linear Mode v1/);
      assert.match(md, /## Prioritized Human Queue/);
      assert.match(md, /## Transport Mode & Degradation Summary/);
      assert.match(md, /candidate_pr_only/);
      assert.doesNotMatch(md, /ghp_supersecret12345/);

      const paths = resolveRunStatePaths({ runId: "run-11", stateRoot });
      ensureRunStateDirs(paths);
      const expectedPath = getAuditDigestPath(paths);
      assert.equal(expectedPath, paths.auditDigestFile);
      const savedPath = saveAuditDigest(paths, digest);
      assert.equal(savedPath, expectedPath);
      const loaded = loadAuditDigestFile(savedPath);
      assert.equal(loaded.ok, true);
      if (loaded.ok) {
        assert.deepEqual(loaded.digest, digest);
      }

      // Lease-fenced write via saveAuditDigestWithLease
      const cp = openRunControlPlane({
        runId: "run-11-lease",
        stateRoot,
        now: () => "2026-12-06T11:05:00Z",
      });
      ensureRunStateDirs(cp.inspect.paths);
      cp.lifecycle.init({ holderId: "coord", tier: "primary" });
      const leaseDigest = buildAuditDigest({
        runId: "run-11-lease",
        specId: "#1",
        specTitle: "Linear Mode v1",
        generatedAt: "2026-12-06T11:05:00Z",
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
      assert.equal(leaseDigest.degradation, undefined);
      assert.doesNotMatch(
        formatAuditDigestMarkdown(leaseDigest),
        /## Transport Mode & Degradation Summary/,
      );
      const leaseSavedPath = saveAuditDigestWithLease(
        cp,
        1,
        "coord",
        leaseDigest,
      );
      assert.equal(leaseSavedPath, cp.inspect.paths.auditDigestFile);
      const loadedLease = loadAuditDigestFile(cp.inspect.paths.auditDigestFile);
      assert.equal(loadedLease.ok, true);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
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

    const degradedMatrix = resolveCapabilityMatrixFromContext({
      env: { CLAUDE_CODE: "1" },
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
      prompt.degradedReasons.some(
        (reason) =>
          reason.includes("crossVendorBlindReview") &&
          reason.includes("candidate_pr_only"),
      ),
    );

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

    const herdrMatrix = resolveCapabilityMatrixFromContext({
      env: { HERDR_ENV: "1" },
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

  it("enforces evaluateAutoMergeLockPolicy write-scope boundaries when snapshot is omitted", () => {
    const herdrMatrix = resolveCapabilityMatrixFromContext({
      env: { HERDR_ENV: "1" },
    });

    // No snapshot and no authorizedWrites: capability-only evaluation permits full_auto
    const capabilityOnly = evaluateAutoMergeLockPolicy({
      requestedMode: "full_auto",
      capabilityMatrix: herdrMatrix,
    });
    assert.equal(capabilityOnly.allowAutoMerge, true);
    assert.equal(capabilityOnly.effectiveLandingMode, "full_auto");
    assert.equal(capabilityOnly.missingMergeAuthorization, false);

    // No snapshot, explicit authorizedWrites missing merge_pr: locks to candidate_pr_only
    const missingMergeAuth = evaluateAutoMergeLockPolicy({
      requestedMode: "full_auto",
      capabilityMatrix: herdrMatrix,
      authorizedWrites: ["push_branch", "create_pr"],
    });
    assert.equal(missingMergeAuth.allowAutoMerge, false);
    assert.equal(missingMergeAuth.effectiveLandingMode, "candidate_pr_only");
    assert.equal(missingMergeAuth.missingMergeAuthorization, true);

    // No snapshot, explicit authorizedWrites containing merge_pr: permits full_auto
    const explicitMergeAuth = evaluateAutoMergeLockPolicy({
      requestedMode: "full_auto",
      capabilityMatrix: herdrMatrix,
      authorizedWrites: ["push_branch", "create_pr", "merge_pr"],
    });
    assert.equal(explicitMergeAuth.allowAutoMerge, true);
    assert.equal(explicitMergeAuth.missingMergeAuthorization, false);

    // Omitting both requestedMode and snapshot defaults safely to candidate_pr_only without throwing
    const emptyDefault = evaluateAutoMergeLockPolicy({});
    assert.equal(emptyDefault.allowAutoMerge, false);
    assert.equal(emptyDefault.effectiveLandingMode, "candidate_pr_only");
    assert.equal(emptyDefault.missingMergeAuthorization, false);
  });
});
