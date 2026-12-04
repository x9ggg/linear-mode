import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ModelTierConfig } from "../src/domain/types.ts";
import type {
  HerdrPatmatTransport,
  RoleSpawnSpec,
  SpawnedSubagentHandle,
} from "../src/dispatch/herdr-patmat.ts";
import {
  classifyAgentHealth,
  detectHardExhaustion,
  detectSoftWarning,
  HealthValidationError,
  parseAgentHealthObservation,
} from "../src/resilience/health.ts";
import {
  createSoftHandoff,
  executeCoordinatorSoftHandoff,
  executeSubagentTierFallback,
  formatHandoffPrompt,
  HandoffValidationError,
  inspectWorkspaceGitState,
  synthesizeHardTakeoverHandoff,
} from "../src/resilience/handoff.ts";
import {
  type CoordinatorTakeoverHandoff,
  reclaimOrphanedSubagent,
  runCoordinatorWatchdog,
  WatchdogValidationError,
} from "../src/resilience/watchdog.ts";
import {
  createRunBudgetState,
  recordCodeFixRound,
} from "../src/state/budget.ts";
import {
  createCheckpointStore,
  initCheckpoint,
  loadCheckpoint,
  StaleLeaseEpochError,
  withLeaseWrite,
} from "../src/state/checkpoint.ts";
import { executeIdempotentWrite } from "../src/state/intents.ts";
import { ensureRunStateDirs, resolveRunStatePaths } from "../src/state/paths.ts";
import {
  createFakeHerdr,
  createFakePatmat,
  createTempGitRepo,
} from "./helpers/fakes.ts";

describe("Agent health detector: soft warning vs CLI-specific hard exhaustion", () => {
  it("validates observation fields at the boundary", () => {
    assert.throws(
      () =>
        classifyAgentHealth({
          cli: "   ",
          state: "working",
          paneOutput: "",
          elapsedSinceLastProgressMs: 0,
          turnTimeoutMs: 1000,
        }),
      HealthValidationError,
    );

    assert.throws(
      () =>
        classifyAgentHealth({
          cli: "codex",
          state: "invalid" as "working",
          paneOutput: "",
          elapsedSinceLastProgressMs: 0,
          turnTimeoutMs: 1000,
        }),
      HealthValidationError,
    );

    assert.throws(
      () =>
        classifyAgentHealth({
          cli: "codex",
          state: "working",
          paneOutput: "",
          elapsedSinceLastProgressMs: -1,
          turnTimeoutMs: 1000,
        }),
      HealthValidationError,
    );

    assert.throws(
      () =>
        classifyAgentHealth({
          cli: "codex",
          state: "working",
          paneOutput: "",
          elapsedSinceLastProgressMs: 0,
          turnTimeoutMs: 0,
        }),
      HealthValidationError,
    );

    assert.throws(
      () =>
        classifyAgentHealth({
          cli: "codex",
          state: "working",
          paneOutput: "",
          elapsedSinceLastProgressMs: 0,
          turnTimeoutMs: 1000,
          contextUsagePercent: -1,
        }),
      HealthValidationError,
    );

    assert.throws(
      () =>
        classifyAgentHealth({
          cli: "codex",
          state: "working",
          paneOutput: "",
          elapsedSinceLastProgressMs: 0,
          turnTimeoutMs: 1000,
          contextUsagePercent: 101,
        }),
      HealthValidationError,
    );

    assert.throws(
      () =>
        classifyAgentHealth({
          cli: "codex",
          state: "working",
          paneOutput: "",
          elapsedSinceLastProgressMs: 0,
          turnTimeoutMs: 1000,
          softWarningThresholdPercent: 0,
        }),
      HealthValidationError,
    );

    // parseAgentHealthObservation validates unknown JSON inputs strictly without casts
    const validRaw = {
      cli: "codex",
      state: "working",
      paneOutput: "ok",
      cliStderr: "",
      exitCode: null,
      elapsedSinceLastProgressMs: 0,
      turnTimeoutMs: 1000,
      contextUsagePercent: 50,
      softWarningThresholdPercent: 80,
      canStillOutput: true,
    };
    const parsedFull = parseAgentHealthObservation(validRaw);
    assert.equal(parsedFull.cli, "codex");
    assert.equal(parsedFull.exitCode, null);
    assert.equal(parsedFull.contextUsagePercent, 50);
    assert.equal(parsedFull.softWarningThresholdPercent, 80);
    assert.equal(parsedFull.canStillOutput, true);

    const parsedMinimal = parseAgentHealthObservation({
      cli: "claude",
      state: "idle",
      paneOutput: "",
      elapsedSinceLastProgressMs: 10,
      turnTimeoutMs: 500,
    });
    assert.equal(parsedMinimal.cliStderr, undefined);
    assert.equal(parsedMinimal.exitCode, undefined);
    assert.equal(parsedMinimal.canStillOutput, undefined);
    assert.equal(
      parseAgentHealthObservation({ ...validRaw, exitCode: 1 }).exitCode,
      1,
    );
    const parsedLowerBounds = parseAgentHealthObservation({
      ...validRaw,
      contextUsagePercent: 0,
      softWarningThresholdPercent: 1,
    });
    assert.equal(parsedLowerBounds.contextUsagePercent, 0);
    assert.equal(parsedLowerBounds.softWarningThresholdPercent, 1);

    for (const invalidRaw of [
      null,
      [],
      { ...validRaw, cli: "" },
      { ...validRaw, state: 123 },
      { ...validRaw, state: "paused" },
      { ...validRaw, paneOutput: 42 },
      { ...validRaw, elapsedSinceLastProgressMs: "0" },
      { ...validRaw, turnTimeoutMs: "1000" },
      { ...validRaw, cliStderr: 99 },
      { ...validRaw, exitCode: 1.5 },
      { ...validRaw, exitCode: "1" },
      { ...validRaw, canStillOutput: "yes" },
      { ...validRaw, contextUsagePercent: "50" },
      { ...validRaw, softWarningThresholdPercent: "80" },
      { ...validRaw, contextUsagePercent: 101 },
      { ...validRaw, softWarningThresholdPercent: 0 },
    ]) {
      assert.throws(
        () => parseAgentHealthObservation(invalidRaw),
        HealthValidationError,
      );
    }

    // Exact valid boundaries: elapsed=0, turnTimeout=1, context=0/100, softThreshold=1/100
    assert.equal(
      classifyAgentHealth({
        cli: "codex",
        state: "working",
        paneOutput: "",
        elapsedSinceLastProgressMs: 0,
        turnTimeoutMs: 1,
        contextUsagePercent: 0,
        softWarningThresholdPercent: 1,
      }).status,
      "healthy",
    );
    assert.equal(
      classifyAgentHealth({
        cli: "codex",
        state: "working",
        paneOutput: "",
        elapsedSinceLastProgressMs: 0,
        turnTimeoutMs: 1,
        contextUsagePercent: 100,
        softWarningThresholdPercent: 100,
      }).status,
      "soft_warning",
    );
  });

  it("ignores target application HTTP 429 test logs, curl/mock server 429 output, and slow-running tests", () => {
    const app429Logs = [
      "▶ API rate limiter tests",
      "  GET /v1/orders -> HTTP/1.1 429 Too Many Requests",
      "  curl: (22) The requested URL returned error: 429",
      '  mock-server status=429 {"error":"rate_limit_exceeded"}',
      "  [app] HTTP/2 429 rate limit exceeded for test tenant",
      "  PASS tests/rate-limit.test.ts",
      "  ✔ retries after 429 Too Many Requests (45ms)",
    ].join("\n");

    const appLogsResult = classifyAgentHealth({
      cli: "codex",
      state: "working",
      paneOutput: app429Logs,
      elapsedSinceLastProgressMs: 2_000,
      turnTimeoutMs: 30_000,
    });
    assert.equal(appLogsResult.status, "healthy");
    assert.equal(
      detectHardExhaustion({
        cli: "codex",
        state: "blocked",
        paneOutput: app429Logs,
        elapsedSinceLastProgressMs: 2_000,
        turnTimeoutMs: 30_000,
      }).detected,
      false,
    );

    const slowTestResult = classifyAgentHealth({
      cli: "claude",
      state: "working",
      paneOutput: "Running integration tests... 18/25 passing",
      elapsedSinceLastProgressMs: 90_000,
      turnTimeoutMs: 30_000,
    });
    assert.equal(slowTestResult.status, "healthy");

    const doneResult = classifyAgentHealth({
      cli: "gemini",
      state: "done",
      paneOutput: "All tests passed (42/42)",
      elapsedSinceLastProgressMs: 500,
      turnTimeoutMs: 30_000,
    });
    assert.equal(doneResult.status, "healthy");
  });

  it("detects soft warnings via context usage threshold and CLI warning banners when agent can still output", () => {
    const belowThreshold = classifyAgentHealth({
      cli: "codex",
      state: "working",
      paneOutput: "implementing parser",
      elapsedSinceLastProgressMs: 1_000,
      turnTimeoutMs: 30_000,
      contextUsagePercent: 79,
    });
    assert.equal(belowThreshold.status, "healthy");

    const atThreshold = classifyAgentHealth({
      cli: "codex",
      state: "working",
      paneOutput: "implementing parser",
      elapsedSinceLastProgressMs: 1_000,
      turnTimeoutMs: 30_000,
      contextUsagePercent: 80,
    });
    assert.equal(atThreshold.status, "soft_warning");
    assert.equal(atThreshold.kind, "context_window_warning");
    assert.equal(atThreshold.matchedSignal, "context_usage_threshold");

    const customThreshold = classifyAgentHealth({
      cli: "codex",
      state: "working",
      paneOutput: "implementing parser",
      elapsedSinceLastProgressMs: 1_000,
      turnTimeoutMs: 30_000,
      contextUsagePercent: 70,
      softWarningThresholdPercent: 70,
    });
    assert.equal(customThreshold.status, "soft_warning");

    const quotaBanner = detectSoftWarning({
      cli: "claude",
      state: "idle",
      paneOutput: "Warning: approaching your usage limit (90% of your quota used)",
      elapsedSinceLastProgressMs: 1_000,
      turnTimeoutMs: 30_000,
    });
    assert.equal(quotaBanner.detected, true);
    assert.equal(quotaBanner.kind, "quota_warning");
    assert.equal(quotaBanner.matchedSignal, "approaching your usage limit");
    assert.match(quotaBanner.reason, /approaching your usage limit/);

    const contextBanner = detectSoftWarning({
      cli: "agy",
      state: "working",
      paneOutput: "Notice: context window is almost full; handoff recommended",
      elapsedSinceLastProgressMs: 1_000,
      turnTimeoutMs: 30_000,
    });
    assert.equal(contextBanner.detected, true);
    assert.equal(contextBanner.kind, "context_window_warning");
    assert.equal(contextBanner.matchedSignal, "context window is almost full");

    const rateBanner = detectSoftWarning({
      cli: "grok",
      state: "working",
      paneOutput: "Warning: nearing rate limit for current window",
      elapsedSinceLastProgressMs: 1_000,
      turnTimeoutMs: 30_000,
    });
    assert.equal(rateBanner.detected, true);
    assert.equal(rateBanner.kind, "rate_limit_approaching");
    assert.equal(rateBanner.matchedSignal, "nearing rate limit");

    const cannotOutput = detectSoftWarning({
      cli: "codex",
      state: "working",
      paneOutput: "Warning: approaching your usage limit",
      elapsedSinceLastProgressMs: 1_000,
      turnTimeoutMs: 30_000,
      canStillOutput: false,
    });
    assert.equal(cannotOutput.detected, false);

    // Exited process with exitCode=0 cannot emit soft warning and is not non-zero hard exhaustion
    assert.equal(
      detectSoftWarning({
        cli: "codex",
        state: "idle",
        paneOutput: "Warning: approaching your usage limit",
        exitCode: 0,
        elapsedSinceLastProgressMs: 1_000,
        turnTimeoutMs: 30_000,
      }).detected,
      false,
    );
    assert.equal(
      detectHardExhaustion({
        cli: "codex",
        state: "working",
        paneOutput: "Error: insufficient_quota",
        exitCode: 0,
        elapsedSinceLastProgressMs: 1_000,
        turnTimeoutMs: 30_000,
      }).detected,
      false,
    );
  });

  it("classifies real CLI quota, rate-limit, and context hard exhaustion across CLIs and stalled timeouts", () => {
    const cases = [
      {
        cli: "codex",
        state: "blocked" as const,
        cliStderr: "Error: You've hit your usage limit (insufficient_quota).",
        expectedReason: "cli_quota_exhausted" as const,
      },
      {
        cli: "claude",
        state: "unknown" as const,
        paneOutput:
          'Anthropic API Error 429: {"type":"rate_limit_error","message":"rate limit reached"}',
        expectedReason: "cli_rate_limit_exhausted" as const,
      },
      {
        cli: "claude",
        state: "blocked" as const,
        paneOutput: "Error: Credit balance is too low to access the Anthropic API",
        expectedReason: "cli_quota_exhausted" as const,
      },
      {
        cli: "gemini",
        state: "blocked" as const,
        cliStderr:
          "RESOURCE_EXHAUSTED: Quota exceeded for quota metric generativelanguage.googleapis.com",
        expectedReason: "cli_quota_exhausted" as const,
      },
      {
        cli: "agy",
        state: "unknown" as const,
        paneOutput: "[agy] error: model quota exhausted for primary tier",
        expectedReason: "cli_quota_exhausted" as const,
      },
      {
        cli: "grok",
        state: "blocked" as const,
        cliStderr: "xAI API error: insufficient_credits",
        expectedReason: "cli_quota_exhausted" as const,
      },
      {
        cli: "kimi",
        state: "blocked" as const,
        cliStderr: "moonshot error: token_limit_exceeded",
        expectedReason: "cli_context_exhausted" as const,
      },
      {
        cli: "codex",
        state: "working" as const,
        exitCode: 1,
        cliStderr: "openai error: context_length_exceeded",
        expectedReason: "cli_context_exhausted" as const,
      },
      {
        cli: "custom-cli",
        state: "working" as const,
        paneOutput: "custom-cli error: usage_limit_reached",
        elapsedSinceLastProgressMs: 30_000,
        expectedReason: "cli_quota_exhausted" as const,
      },
    ];

    for (const testCase of cases) {
      const result = classifyAgentHealth({
        cli: testCase.cli,
        state: testCase.state,
        paneOutput: testCase.paneOutput ?? "",
        ...(testCase.cliStderr !== undefined
          ? { cliStderr: testCase.cliStderr }
          : {}),
        ...(testCase.exitCode !== undefined
          ? { exitCode: testCase.exitCode }
          : {}),
        elapsedSinceLastProgressMs: testCase.elapsedSinceLastProgressMs ?? 1_000,
        turnTimeoutMs: 30_000,
      });
      assert.equal(
        result.status,
        "hard_exhausted",
        `Expected hard_exhausted for ${testCase.cli}`,
      );
      assert.equal(result.reason, testCase.expectedReason);
      assert.ok(result.matchedSignal.length > 0);
    }

    // Idle agent unable to output with CLI quota error triggers hard_exhausted
    const idleCannotOutput = classifyAgentHealth({
      cli: "codex",
      state: "idle",
      paneOutput: "Error: insufficient_quota",
      elapsedSinceLastProgressMs: 500,
      turnTimeoutMs: 30_000,
      canStillOutput: false,
    });
    assert.equal(idleCannotOutput.status, "hard_exhausted");
    assert.equal(idleCannotOutput.reason, "cli_quota_exhausted");
    assert.equal(idleCannotOutput.matchedSignal, "insufficient_quota");

    const stalledTimeout = classifyAgentHealth({
      cli: "codex",
      state: "unknown",
      paneOutput: "",
      elapsedSinceLastProgressMs: 30_000,
      turnTimeoutMs: 30_000,
    });
    assert.equal(stalledTimeout.status, "hard_exhausted");
    assert.equal(stalledTimeout.reason, "stalled_turn_timeout");

    const justBeforeTimeout = classifyAgentHealth({
      cli: "codex",
      state: "unknown",
      paneOutput: "",
      elapsedSinceLastProgressMs: 29_999,
      turnTimeoutMs: 30_000,
    });
    assert.equal(justBeforeTimeout.status, "healthy");

    const hardOverridesSoft = classifyAgentHealth({
      cli: "codex",
      state: "blocked",
      paneOutput: "Warning: approaching your usage limit",
      cliStderr: "Error: insufficient_quota",
      elapsedSinceLastProgressMs: 1_000,
      turnTimeoutMs: 30_000,
      contextUsagePercent: 95,
    });
    assert.equal(hardOverridesSoft.status, "hard_exhausted");
    assert.equal(hardOverridesSoft.reason, "cli_quota_exhausted");
  });
});

function createTestTransport(options: {
  readonly onSpawn?: (spec: RoleSpawnSpec) => void;
  readonly onPrompt?: (prompt: string, spec: RoleSpawnSpec) => void;
  readonly failDispatch?: boolean;
}): HerdrPatmatTransport {
  let seq = 1;
  let lastSpec: RoleSpawnSpec | undefined;
  return {
    spawn(spec) {
      lastSpec = spec;
      options.onSpawn?.(spec);
      return {
        agentId: `agent-${seq}`,
        fullName: spec.fullName,
        paneId: `w1:p${20 + seq++}`,
        creatorPaneId: spec.creatorPaneId,
      };
    },
    sendTask(_handle, message) {
      if (lastSpec) {
        options.onPrompt?.(message.body, lastSpec);
      }
      return { askId: `ask-${seq}` };
    },
    waitForAck(_handle, expectedTag) {
      return {
        acked: true,
        source: "patmat_card",
        tagText: `working ${expectedTag}`,
      };
    },
    waitForCompletion() {
      if (options.failDispatch) {
        return {
          completed: false,
          timedOut: false,
          state: "blocked",
          error: "secondary tier failed",
        };
      }
      return {
        completed: true,
        timedOut: false,
        state: "done",
        replyBody: "resumed and completed",
      };
    },
  };
}

function createSecondaryTierConfig(): ModelTierConfig {
  return {
    cli: "agy",
    model: "gemini-2.5-pro",
    reasoningBudget: "medium",
    afkArgs: ["--non-interactive"],
    vendor: "google",
    quotaPool: "google-secondary",
  };
}

describe("Dual-track Handoff synthesizer & subagent/Coordinator tier fallback", () => {
  it("builds pointer-only redacted Soft Handoff packages for subagents and Coordinator and rejects oversized or invalid inputs", () => {
    const subagentSoft = createSoftHandoff({
      runId: "run-soft-1",
      role: "Implementer",
      ticketId: "ticket-8",
      fromTier: "primary",
      toTier: "secondary",
      reason: "quota warning with token ghp_SecretToken1234567890",
      progressSummary:
        "Finished parser tests under /Users/alice/work/repo; GH_TOKEN=ghp_LeakedEnv9876543210; Authorization: Bearer abcdef123456",
      nextSteps: ["Fix edge case with key sk-proj1234567890abcdef"],
      artifactPointers: [
        {
          kind: "worktree",
          label: "implementer worktree",
          ref: "/Users/alice/worktrees/ticket-8",
        },
        {
          kind: "evidence",
          label: "test log",
          ref: "/home/bob/.linear-mode/state/runs/run-soft-1/evidence/test.log",
        },
      ],
      resumeTarget: {
        kind: "workspace",
        workspaceRef: "/Users/alice/worktrees/ticket-8",
        branch: "ticket/8-impl",
        headSha: "abc1234",
      },
      createdAt: "2026-12-04T12:00:00.000Z",
    });

    assert.equal(subagentSoft.schemaVersion, 1);
    assert.equal(subagentSoft.mode, "soft");
    assert.equal(subagentSoft.pointerOnly, true);
    assert.equal(subagentSoft.ticketId, "ticket-8");
    assert.equal(subagentSoft.createdAt, "2026-12-04T12:00:00.000Z");
    const serialized = JSON.stringify(subagentSoft);
    assert.equal(serialized.includes("ghp_SecretToken1234567890"), false);
    assert.equal(serialized.includes("ghp_LeakedEnv9876543210"), false);
    assert.equal(serialized.includes("abcdef123456"), false);
    assert.equal(serialized.includes("sk-proj1234567890abcdef"), false);
    assert.equal(serialized.includes("/Users/alice"), false);
    assert.equal(serialized.includes("/home/bob"), false);
    assert.ok(serialized.includes("[REDACTED:PATH]"));
    assert.ok(serialized.includes("[REDACTED:TOKEN]"));

    const promptText = formatHandoffPrompt(subagentSoft);
    assert.ok(promptText.includes("HANDOFF"));
    assert.ok(promptText.includes("mode=soft"));
    assert.ok(promptText.includes("NextSteps:"));
    assert.equal(promptText.includes("/Users/alice"), false);

    // Exact 2000-char summary is accepted, default createdAt populated, no ticketId, empty nextSteps omits NextSteps
    const boundarySoft = createSoftHandoff({
      runId: "run-soft-2",
      role: "Coordinator",
      fromTier: "primary",
      toTier: "secondary",
      reason: "context threshold",
      progressSummary: "x".repeat(2000),
      nextSteps: [],
      artifactPointers: [],
      resumeTarget: { kind: "checkpoint", checkpointRef: "cp.json", leaseEpoch: 1 },
    });
    assert.equal(boundarySoft.ticketId, undefined);
    assert.ok(boundarySoft.createdAt.length > 0);
    assert.equal(formatHandoffPrompt(boundarySoft).includes("NextSteps:"), false);

    // Individual boundary validations
    assert.throws(
      () =>
        createSoftHandoff({
          runId: "  ",
          role: "Implementer",
          fromTier: "primary",
          toTier: "secondary",
          reason: "valid reason",
          progressSummary: "progress",
          nextSteps: [],
          artifactPointers: [],
          resumeTarget: { kind: "workspace", workspaceRef: "wt-1" },
        }),
      HandoffValidationError,
    );
    assert.throws(
      () =>
        createSoftHandoff({
          runId: "run-soft-1",
          role: "Implementer",
          fromTier: "primary",
          toTier: "secondary",
          reason: " ",
          progressSummary: "progress",
          nextSteps: [],
          artifactPointers: [],
          resumeTarget: { kind: "workspace", workspaceRef: "wt-1" },
        }),
      HandoffValidationError,
    );
    assert.throws(
      () =>
        createSoftHandoff({
          runId: "run-soft-1",
          role: "Implementer",
          fromTier: "primary",
          toTier: "secondary",
          reason: "valid",
          progressSummary: " ",
          nextSteps: [],
          artifactPointers: [],
          resumeTarget: { kind: "workspace", workspaceRef: "wt-1" },
        }),
      HandoffValidationError,
    );
    assert.throws(
      () =>
        createSoftHandoff({
          runId: "run-soft-1",
          role: "Implementer",
          fromTier: "primary",
          toTier: "secondary",
          reason: "valid",
          progressSummary: "ok",
          nextSteps: [],
          artifactPointers: [{ kind: "ledger", label: "", ref: "valid" }],
          resumeTarget: { kind: "workspace", workspaceRef: "wt-1" },
        }),
      HandoffValidationError,
    );
    assert.throws(
      () =>
        createSoftHandoff({
          runId: "run-soft-1",
          role: "Implementer",
          fromTier: "primary",
          toTier: "secondary",
          reason: "valid",
          progressSummary: "ok",
          nextSteps: [],
          artifactPointers: [{ kind: "ledger", label: "valid", ref: "" }],
          resumeTarget: { kind: "workspace", workspaceRef: "wt-1" },
        }),
      HandoffValidationError,
    );

    assert.throws(
      () =>
        createSoftHandoff({
          runId: "run-soft-1",
          role: "Implementer",
          fromTier: "primary",
          toTier: "primary",
          reason: "same tier",
          progressSummary: "progress",
          nextSteps: [],
          artifactPointers: [],
          resumeTarget: { kind: "workspace", workspaceRef: "wt-1" },
        }),
      HandoffValidationError,
    );

    assert.throws(
      () =>
        createSoftHandoff({
          runId: "run-soft-1",
          role: "Implementer",
          fromTier: "primary",
          toTier: "secondary",
          reason: "quota warning",
          progressSummary: "x".repeat(2001),
          nextSteps: [],
          artifactPointers: [],
          resumeTarget: { kind: "workspace", workspaceRef: "wt-1" },
        }),
      HandoffValidationError,
    );
  });

  it("captures full git workspace state and in-flight pending_intents on a real temp git repo for Hard Takeover Handoff with redaction", async () => {
    const repo = createTempGitRepo();
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-handoff-state-"));
    try {
      const baseSha = repo.headSha();
      assert.ok(baseSha);

      const wtDir = join(repo.rootDir, "wt-ticket-8");
      repo.createWorktree(wtDir, "ticket/8-hard-takeover", repo.defaultBranch);

      // Clean workspace check (hasUncommittedChanges === false)
      assert.equal(
        inspectWorkspaceGitState({ workspaceDir: wtDir }).hasUncommittedChanges,
        false,
      );

      // Advance main AFTER branching so merge-base HEAD main !== rev-parse main
      const advancedMainSha = repo.commitFile("main-only.txt", "main moved\n", "chore: advance main");
      assert.notEqual(advancedMainSha, baseSha);

      const trackedPath = join(wtDir, "tracked.txt");
      repo.commitFile("old-name.ts", "export const moved = 1;\n", "feat: rename source", wtDir);
      const headSha = repo.commitFile("tracked.txt", "line-1\n", "feat: base tracked", wtDir);

      // Single-category checks for hasUncommittedChanges (staged-only, unstaged-only, untracked-only)
      writeFileSync(join(wtDir, "only-untracked.txt"), "u\n", "utf8");
      assert.equal(
        inspectWorkspaceGitState({ workspaceDir: wtDir }).hasUncommittedChanges,
        true,
      );
      rmSync(join(wtDir, "only-untracked.txt"));

      writeFileSync(trackedPath, "line-1\nunstaged-only\n", "utf8");
      assert.equal(
        inspectWorkspaceGitState({ workspaceDir: wtDir }).hasUncommittedChanges,
        true,
      );
      execFileSync("git", ["checkout", "--", "tracked.txt"], { cwd: wtDir });

      // Staged new file + staged git mv rename
      writeFileSync(join(wtDir, "staged-new.ts"), "export const staged = 1;\n", "utf8");
      execFileSync("git", ["add", "staged-new.ts"], { cwd: wtDir });
      assert.equal(
        inspectWorkspaceGitState({ workspaceDir: wtDir }).hasUncommittedChanges,
        true,
      );
      execFileSync("git", ["mv", "old-name.ts", "renamed-new.ts"], { cwd: wtDir });

      // Unstaged modification on tracked file
      writeFileSync(trackedPath, "line-1\nline-2-uncommitted\n", "utf8");

      // Untracked file at root + untracked directory with nested file
      writeFileSync(join(wtDir, "notes.tmp.md"), "scratch notes\n", "utf8");
      mkdirSync(join(wtDir, "untracked-dir", "nested"), { recursive: true });
      writeFileSync(
        join(wtDir, "untracked-dir", "nested", "marker.txt"),
        "keep-me-uncommitted\n",
        "utf8",
      );

      const gitState = inspectWorkspaceGitState({
        workspaceDir: wtDir,
        baseRef: repo.defaultBranch,
      });

      assert.equal(gitState.headSha, headSha);
      assert.equal(gitState.branch, "ticket/8-hard-takeover");
      assert.equal(gitState.baseRef, repo.defaultBranch);
      assert.equal(gitState.baseSha, baseSha);
      assert.deepEqual(
        [...gitState.stagedFiles].sort(),
        ["old-name.ts -> renamed-new.ts", "staged-new.ts"],
      );
      assert.deepEqual(gitState.unstagedFiles, ["tracked.txt"]);
      assert.deepEqual(
        [...gitState.untrackedFiles].sort(),
        ["notes.tmp.md", "untracked-dir/nested/marker.txt"],
      );
      assert.deepEqual(gitState.untrackedDirectories, ["untracked-dir/"]);
      assert.equal(gitState.hasUncommittedChanges, true);

      // Injectable git seam: unborn HEAD falls back to rev-parse baseRef + handles copy status
      const unbornState = inspectWorkspaceGitState({
        workspaceDir: wtDir,
        baseRef: "main",
        runGit: (_cwd, args) => {
          if (args[0] === "rev-parse" && args[1] === "HEAD") {
            throw new Error("unborn");
          }
          if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
            return "";
          }
          if (args[0] === "rev-parse" && args[1] === "main") {
            return `${advancedMainSha}\n`;
          }
          if (args[0] === "status" && args.includes("-uall")) {
            return "C  copied.ts\0src.ts\0";
          }
          return "";
        },
      });
      assert.equal(unbornState.headSha, null);
      assert.equal(unbornState.branch, null);
      assert.equal(unbornState.baseSha, advancedMainSha);
      assert.deepEqual(unbornState.stagedFiles, ["src.ts -> copied.ts"]);

      assert.throws(
        () => inspectWorkspaceGitState({ workspaceDir: "   " }),
        HandoffValidationError,
      );

      // Prepare checkpoint + pending_intent journal (1 pending + 1 committed)
      const paths = resolveRunStatePaths({
        runId: "run-hard-1",
        stateRoot,
        worktreePaths: [repo.workDir, wtDir],
      });
      ensureRunStateDirs(paths);
      const store = createCheckpointStore({
        paths,
        now: () => "2026-12-04T12:10:00.000Z",
      });
      initCheckpoint(store, { holderId: "coord-primary", tier: "primary" });

      // Committed intent (should NOT appear in inFlightIntents)
      await executeIdempotentWrite({
        store,
        expectedEpoch: 1,
        precondition: {
          kind: "create_issue",
          specId: "spec-1",
          ticketKey: "T1",
          title: "Committed ticket",
        },
        executeRemote: () => ({ kind: "create_issue", issueNumber: 10 }),
      });

      // Synthesize with zero pending intents first to verify defaults & omitted intent_journal pointer
      const emptyIntentHandoff = synthesizeHardTakeoverHandoff({
        store,
        runId: "run-hard-1",
        role: "Implementer",
        workspaceDir: wtDir,
        reason: "codex stalled",
        writerIsolation: {
          method: "pane_close_fallback",
          targetRef: "w1:p11",
          isolatedAt: "2026-12-04T12:10:00.000Z",
        },
        runGit: (_cwd, args) => {
          if (args[0] === "rev-parse") {
            return "";
          }
          return "";
        },
      });
      assert.equal(emptyIntentHandoff.schemaVersion, 1);
      assert.equal(emptyIntentHandoff.pointerOnly, true);
      assert.equal(emptyIntentHandoff.ticketId, undefined);
      assert.equal(emptyIntentHandoff.fromTier, "primary");
      assert.equal(emptyIntentHandoff.toTier, "secondary");
      assert.equal(emptyIntentHandoff.inFlightIntents.length, 0);
      assert.equal(emptyIntentHandoff.artifactPointers.length, 0);
      assert.equal(emptyIntentHandoff.resumeTarget.kind, "workspace");
      assert.equal(emptyIntentHandoff.resumeTarget.branch, undefined);
      assert.equal(emptyIntentHandoff.createdAt, "2026-12-04T12:10:00.000Z");

      assert.throws(
        () =>
          synthesizeHardTakeoverHandoff({
            store,
            runId: "run-hard-1",
            role: "Implementer",
            workspaceDir: wtDir,
            reason: "codex stalled",
            writerIsolation: {
              method: "pane_close_fallback",
              targetRef: "  ",
              isolatedAt: "2026-12-04T12:10:00.000Z",
            },
          }),
        HandoffValidationError,
      );

      // Crash mid-flight leaving a pending_intent containing a sensitive token/path in title
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: {
              kind: "create_issue",
              specId: "spec-1",
              ticketKey: "T2",
              title: "Pending PR for /Users/secret/repo with ghp_PendingSecret123456",
            },
            executeRemote: () => {
              throw new Error("simulated hard exhaustion crash before commit");
            },
          }),
        /simulated hard exhaustion crash/,
      );

      const handoff = synthesizeHardTakeoverHandoff({
        store,
        runId: "run-hard-1",
        role: "Implementer",
        ticketId: "ticket-8",
        workspaceDir: wtDir,
        baseRef: repo.defaultBranch,
        fromTier: "primary",
        toTier: "secondary",
        reason: "codex hit insufficient_quota with API_KEY=sk-secret987654321",
        progressSummary: "Hard takeover from /Users/alice/wt-ticket-8",
        nextSteps: ["Resume implementation and run tests"],
        artifactPointers: [
          { kind: "ledger", label: "run ledger", ref: "/Users/alice/state/run-ledger.json" },
        ],
        writerIsolation: {
          method: "pane_close_fallback",
          targetRef: "w1:p11",
          isolatedAt: "2026-12-04T12:10:00.000Z",
        },
        createdAt: "2026-12-04T12:11:00.000Z",
      });

      assert.equal(handoff.schemaVersion, 1);
      assert.equal(handoff.mode, "hard_takeover");
      assert.equal(handoff.pointerOnly, true);
      assert.equal(handoff.ticketId, "ticket-8");
      assert.equal(handoff.createdAt, "2026-12-04T12:11:00.000Z");
      assert.equal(handoff.previousWriterIsolated, true);
      assert.equal(handoff.resumeTarget.kind, "workspace");
      assert.equal(handoff.resumeTarget.branch, "ticket/8-hard-takeover");
      assert.equal(handoff.workspaceState.headSha, headSha);
      assert.equal(handoff.workspaceState.baseSha, baseSha);
      assert.deepEqual(
        [...handoff.workspaceState.stagedFiles].sort(),
        ["old-name.ts -> renamed-new.ts", "staged-new.ts"],
      );
      assert.deepEqual(handoff.workspaceState.unstagedFiles, ["tracked.txt"]);
      assert.deepEqual(
        [...handoff.workspaceState.untrackedFiles].sort(),
        ["notes.tmp.md", "untracked-dir/nested/marker.txt"],
      );
      assert.deepEqual(handoff.workspaceState.untrackedDirectories, ["untracked-dir/"]);
      assert.equal(handoff.inFlightIntents.length, 1);
      assert.equal(handoff.inFlightIntents[0]?.kind, "create_issue");
      assert.equal(
        handoff.artifactPointers.some((p) => p.kind === "intent_journal"),
        true,
      );

      const serialized = JSON.stringify(handoff);
      assert.equal(serialized.includes("ghp_PendingSecret123456"), false);
      assert.equal(serialized.includes("sk-secret987654321"), false);
      assert.equal(serialized.includes("/Users/secret"), false);
      assert.equal(serialized.includes("/Users/alice"), false);

      // Verify zero uncommitted edits were lost on disk
      assert.equal(readFileSync(trackedPath, "utf8"), "line-1\nline-2-uncommitted\n");
      assert.equal(
        readFileSync(join(wtDir, "untracked-dir", "nested", "marker.txt"), "utf8"),
        "keep-me-uncommitted\n",
      );
    } finally {
      repo.cleanup();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("executes soft and hard subagent fallback while isolating old writer first, preserving codeFixRounds, and enforcing v1 trust", async () => {
    const repo = createTempGitRepo();
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-fallback-state-"));
    try {
      const wtDir = join(repo.rootDir, "wt-subagent");
      repo.createWorktree(wtDir, "ticket/8-subagent", repo.defaultBranch);
      writeFileSync(join(wtDir, "wip.ts"), "export const wip = true;\n", "utf8");

      const paths = resolveRunStatePaths({
        runId: "run-fallback-1",
        stateRoot,
        worktreePaths: [repo.workDir, wtDir],
      });
      ensureRunStateDirs(paths);
      const store = createCheckpointStore({
        paths,
        now: () => "2026-12-04T12:20:00.000Z",
      });

      let budget = createRunBudgetState({
        limits: {
          maxRunWallClockMs: 600_000,
          maxRunSubagentSpawns: 10,
          maxTicketWallClockMs: 300_000,
          maxTicketSubagentSpawns: 5,
        },
        startedAtMs: 1_000,
      });
      // Simulate 2 code-fix rounds already spent on Primary Tier
      budget = recordCodeFixRound(budget, { ticketId: "ticket-8", nowMs: 2_000 });
      budget = recordCodeFixRound(budget, { ticketId: "ticket-8", nowMs: 3_000 });

      initCheckpoint(store, {
        holderId: "coord-primary",
        tier: "primary",
        budget,
      });

      // 1) Hard takeover must abort WITHOUT spawning if writer isolation fails
      let spawnCountWhenIsolationFails = 0;
      const failedIsolation = await executeSubagentTierFallback({
        store,
        expectedEpoch: 1,
        runId: "run-fallback-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 2,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        baseRef: repo.defaultBranch,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin", GH_TOKEN: "ghp_ShouldBeStripped12345" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: createTestTransport({
          onSpawn: () => {
            spawnCountWhenIsolationFails += 1;
          },
        }),
        nowMs: 4_000,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "codex insufficient_quota",
          isolateWriter: () => ({
            isolated: false,
            reason: "pane locked",
          }),
        },
      });
      assert.equal(failedIsolation.ok, false);
      assert.equal(failedIsolation.status, "writer_isolation_failed");
      assert.equal(spawnCountWhenIsolationFails, 0);

      // 2) Successful hard takeover isolates old writer BEFORE spawning Secondary Tier
      const events: string[] = [];
      let spawnedSpec: RoleSpawnSpec | undefined;
      let deliveredPrompt = "";

      const hardResult = await executeSubagentTierFallback({
        store,
        expectedEpoch: 1,
        runId: "run-fallback-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 2,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        baseRef: repo.defaultBranch,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin", GH_TOKEN: "ghp_ShouldBeStripped12345" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: createTestTransport({
          onSpawn: (spec) => {
            events.push("spawn_secondary");
            spawnedSpec = spec;
          },
          onPrompt: (prompt) => {
            deliveredPrompt = prompt;
          },
        }),
        nowMs: 5_000,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "codex insufficient_quota with sk-HardLeak12345678",
          progressSummary: "Working in /Users/dev/wt-subagent",
          isolateWriter: () => {
            events.push("isolate_old_writer");
            return {
              isolated: true,
              evidence: {
                method: "patmat_dismiss",
                targetRef: "run-fallback-1:ticket-8:impl-1:a1",
                isolatedAt: "2026-12-04T12:20:00.000Z",
              },
            };
          },
        },
      });

      assert.equal(hardResult.ok, true);
      assert.deepEqual(events, ["isolate_old_writer", "spawn_secondary"]);
      assert.equal(hardResult.codeFixRoundsPreserved, 2);
      assert.equal(hardResult.checkpoint.budget?.tickets["ticket-8"]?.codeFixRounds, 2);
      assert.equal(
        hardResult.checkpoint.budget?.tickets["ticket-8"]?.activeTiers.Implementer,
        "secondary",
      );
      assert.equal(spawnedSpec?.cwd, wtDir);
      assert.deepEqual(spawnedSpec?.args, [
        "--non-interactive",
        "--reasoning-budget",
        "medium",
      ]);
      assert.equal(spawnedSpec?.gitHubWriteTokensStripped, true);
      assert.equal(spawnedSpec?.env.GH_TOKEN, undefined);
      assert.ok(deliveredPrompt.includes("wip.ts"));
      assert.equal(deliveredPrompt.includes("sk-HardLeak12345678"), false);
      assert.equal(deliveredPrompt.includes("/Users/dev"), false);

      // 3) Soft handoff path for subagent preserves codeFixRounds and resumes in original workspace
      const softEvents: string[] = [];
      const softHandoff = createSoftHandoff({
        runId: "run-fallback-1",
        role: "Implementer",
        ticketId: "ticket-8",
        fromTier: "primary",
        toTier: "secondary",
        reason: "context window 85%",
        progressSummary: "Unit tests green; ready for final cleanup",
        nextSteps: ["Run final checks"],
        artifactPointers: [{ kind: "worktree", label: "wt", ref: wtDir }],
        resumeTarget: { kind: "workspace", workspaceRef: wtDir, branch: "ticket/8-subagent" },
      });

      const softResult = await executeSubagentTierFallback({
        store,
        expectedEpoch: 1,
        runId: "run-fallback-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 3,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: createTestTransport({
          onSpawn: () => {
            softEvents.push("spawn_secondary");
          },
        }),
        nowMs: 6_000,
        mode: {
          track: "soft",
          handoff: softHandoff,
          dismissPrevious: () => {
            softEvents.push("dismiss_primary");
          },
        },
      });
      assert.equal(softResult.ok, true);
      assert.deepEqual(softEvents, ["dismiss_primary", "spawn_secondary"]);
      assert.equal(softResult.codeFixRoundsPreserved, 2);

      // 3b) Soft fallback without dismissPrevious & secondary dispatch failure path
      const dispatchFail = await executeSubagentTierFallback({
        store,
        expectedEpoch: 1,
        runId: "run-fallback-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 4,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: createTestTransport({ failDispatch: true }),
        nowMs: 7_000,
        mode: { track: "soft", handoff: softHandoff },
      });
      assert.equal(dispatchFail.ok, false);
      assert.equal(dispatchFail.status, "secondary_dispatch_failed");

      // 3c) Hard takeover using fresh isolated workspaceDir + budget_exceeded path
      const freshWtDir = join(repo.rootDir, "wt-subagent-fresh");
      repo.createWorktree(freshWtDir, "ticket/8-subagent-fresh", repo.defaultBranch);
      const isolatedResult = await executeSubagentTierFallback({
        store,
        expectedEpoch: 1,
        runId: "run-fallback-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 5,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: createTestTransport({}),
        nowMs: 8_000,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "isolated worktree takeover",
          isolateWriter: () => ({
            isolated: true,
            evidence: {
              method: "worktree_isolation_fallback",
              targetRef: "w1:p25",
              isolatedAt: "2026-12-04T12:25:00.000Z",
              workspaceDir: freshWtDir,
            },
          }),
        },
      });
      assert.equal(isolatedResult.ok, true);
      assert.equal(isolatedResult.workspaceDir, freshWtDir);

      // Exhaust remaining ticket spawn budget (5th spawn succeeds, 6th hits cap!)
      await executeSubagentTierFallback({
        store,
        expectedEpoch: 1,
        runId: "run-fallback-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 6,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: createTestTransport({}),
        nowMs: 8_500,
        mode: { track: "soft", handoff: softHandoff },
      });

      const budgetExceeded = await executeSubagentTierFallback({
        store,
        expectedEpoch: 1,
        runId: "run-fallback-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 7,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: createTestTransport({}),
        nowMs: 9_000,
        mode: { track: "soft", handoff: softHandoff },
      });
      assert.equal(budgetExceeded.ok, false);
      assert.equal(budgetExceeded.status, "budget_exceeded");
      assert.equal(budgetExceeded.code, "ticket_spawn_limit_exceeded");

      // 3d) Checkpoint without budget succeeds with codeFixRoundsPreserved=0
      const noBudgetPaths = resolveRunStatePaths({
        runId: "run-no-budget",
        stateRoot,
        worktreePaths: [repo.workDir, wtDir],
      });
      ensureRunStateDirs(noBudgetPaths);
      const noBudgetStore = createCheckpointStore({
        paths: noBudgetPaths,
        now: () => "2026-12-04T12:20:00.000Z",
      });
      initCheckpoint(noBudgetStore, { holderId: "coord-primary", tier: "primary" });
      const noBudgetResult = await executeSubagentTierFallback({
        store: noBudgetStore,
        expectedEpoch: 1,
        runId: "run-no-budget",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 2,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: createTestTransport({}),
        nowMs: 9_000,
        mode: { track: "soft", handoff: softHandoff },
      });
      assert.equal(noBudgetResult.ok, true);
      assert.equal(noBudgetResult.codeFixRoundsPreserved, 0);

      // 3e) Secondary tier with inherit-parent afkArgs and reasoningBudget forwards parentAfkArgs & parentReasoningBudget
      let inheritedSpec: RoleSpawnSpec | undefined;
      const inheritedResult = await executeSubagentTierFallback({
        store: noBudgetStore,
        expectedEpoch: 1,
        runId: "run-no-budget",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 3,
        secondaryTier: {
          cli: "claude",
          model: "claude-opus-4-6",
          reasoningBudget: "inherit-parent",
          afkArgs: "inherit-parent",
        },
        parentAfkArgs: ["--dangerously-skip-permissions"],
        parentReasoningBudget: "xhigh",
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: createTestTransport({
          onSpawn: (spec) => {
            inheritedSpec = spec;
          },
        }),
        nowMs: 9_500,
        mode: { track: "soft", handoff: softHandoff },
      });
      assert.equal(inheritedResult.ok, true);
      assert.deepEqual(inheritedSpec?.args, [
        "--dangerously-skip-permissions",
        "--effort",
        "xhigh",
      ]);

      // 4) Coordinator soft handoff bumps leaseEpoch and hands off checkpoint pointer
      let receivedEpoch = 0;
      let receivedCoordinatorPrompt = "";
      const coordSoft = await executeCoordinatorSoftHandoff({
        store,
        expectedCurrentEpoch: 1,
        nextHolderId: "coord-secondary",
        nextPaneId: "w1:p99",
        reason: "Coordinator approaching 85% context with ghp_CoordSecret12345",
        progressSummary: "Ticket-8 in review round 2 at /Users/alice/state",
        nextSteps: ["Finish round 2 merge gate"],
        artifactPointers: [
          { kind: "ledger", label: "ledger", ref: paths.ledgerFile },
        ],
        spawnSecondaryCoordinator: ({ leaseEpoch, handoff }) => {
          receivedEpoch = leaseEpoch;
          receivedCoordinatorPrompt = formatHandoffPrompt(handoff);
          return {
            agentId: "coord-sec-1",
            fullName: "coord-secondary",
            paneId: "w1:p99",
            creatorPaneId: "w1:p0",
          } satisfies SpawnedSubagentHandle;
        },
      });

      assert.equal(coordSoft.ok, true);
      assert.equal(coordSoft.checkpoint.leaseEpoch, 2);
      assert.equal(coordSoft.checkpoint.coordinator.tier, "secondary");
      assert.equal(coordSoft.checkpoint.coordinator.paneId, "w1:p99");
      assert.equal(receivedEpoch, 2);
      assert.equal(coordSoft.handoff.resumeTarget.kind, "checkpoint");
      assert.equal(coordSoft.handoff.resumeTarget.leaseEpoch, 2);
      assert.equal(receivedCoordinatorPrompt.includes("ghp_CoordSecret12345"), false);
      assert.equal(receivedCoordinatorPrompt.includes("/Users/alice"), false);

      // Coordinator soft handoff without nextPaneId omits paneId cleanly
      const coordSoftNoPane = await executeCoordinatorSoftHandoff({
        store: noBudgetStore,
        expectedCurrentEpoch: 1,
        nextHolderId: "coord-sec-nopane",
        reason: "context 82%",
        progressSummary: "checkpoint ready",
        nextSteps: [],
        artifactPointers: [],
        spawnSecondaryCoordinator: () => ({
          agentId: "coord-sec-2",
          fullName: "coord-sec-nopane",
          paneId: "w1:p100",
          creatorPaneId: "w1:p0",
        }),
      });
      assert.equal(coordSoftNoPane.checkpoint.coordinator.paneId, undefined);

      // Old epoch is now deterministically rejected
      assert.throws(
        () =>
          withLeaseWrite(store, 1, (cp) => ({
            ...cp,
            metadata: { ...cp.metadata, stale: true },
          })),
        StaleLeaseEpochError,
      );
    } finally {
      repo.cleanup();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});

describe("Run-scoped Run Watchdog, Lease Epoch takeover & orphaned subagent reclamation", () => {
  it("handles patmat dismiss creator-pane restriction by falling back to recorded pane_id close or safe worktree isolation", async () => {
    const herdr = createFakeHerdr();
    const patmat = createFakePatmat();

    const child = patmat.spawn({
      kind: "codex",
      name: "impl-1",
      fullName: "run-w1:t8:impl-1:a1",
      cwd: "/tmp/wt-old-1",
      role: "Implementer",
      creatorPaneId: "w1:p1",
    });
    herdr.agents.register({
      id: "agent-child-1",
      kind: "codex",
      paneId: child.paneId,
      state: "blocked",
    });

    // 1) Creator pane itself can dismiss directly via patmat
    const child2 = patmat.spawn({
      kind: "codex",
      name: "impl-2",
      fullName: "run-w1:t8:impl-2:a1",
      cwd: "/tmp/wt-old-2",
      role: "Implementer",
      creatorPaneId: "w1:p1",
    });
    const directDismiss = await reclaimOrphanedSubagent({
      subagent: {
        fullName: child2.fullName,
        paneId: child2.paneId,
        creatorPaneId: child2.creatorPaneId,
        workspaceDir: child2.cwd,
        ticketId: "t8",
      },
      callerPaneId: "w1:p1",
      dismissByPatmat: (args) => patmat.dismiss(args),
      closePaneById: (paneId) => herdr.panes.close(paneId),
    });
    assert.equal(directDismiss.reclaimed, true);
    assert.equal(directDismiss.strategy, "patmat_dismiss");
    assert.equal(directDismiss.isolatedOldWorkspace, false);

    // Boundary validation on reclaimOrphanedSubagent (each field checked independently)
    const baseSubagent = {
      fullName: "run-w1:t8:impl-x:a1",
      paneId: "w1:p50",
      creatorPaneId: "w1:p1",
      workspaceDir: "/tmp/wt-x",
    };
    await assert.rejects(
      () => reclaimOrphanedSubagent({ subagent: { ...baseSubagent, fullName: " " }, callerPaneId: "w1:p2" }),
      WatchdogValidationError,
    );
    await assert.rejects(
      () => reclaimOrphanedSubagent({ subagent: { ...baseSubagent, paneId: " " }, callerPaneId: "w1:p2" }),
      WatchdogValidationError,
    );
    await assert.rejects(
      () => reclaimOrphanedSubagent({ subagent: { ...baseSubagent, workspaceDir: " " }, callerPaneId: "w1:p2" }),
      WatchdogValidationError,
    );
    await assert.rejects(
      () => reclaimOrphanedSubagent({ subagent: baseSubagent, callerPaneId: " " }),
      WatchdogValidationError,
    );

    // 2) Secondary Coordinator (callerPaneId "w1:p2") hits patmat creator restriction -> falls back to herdr pane close by recorded pane_id
    const paneFallback = await reclaimOrphanedSubagent({
      subagent: {
        fullName: child.fullName,
        paneId: child.paneId,
        creatorPaneId: child.creatorPaneId,
        workspaceDir: child.cwd,
        ticketId: "t8",
      },
      callerPaneId: "w1:p2",
      dismissByPatmat: (args) => patmat.dismiss(args),
      closePaneById: (paneId) => herdr.panes.close(paneId),
    });
    assert.equal(paneFallback.reclaimed, true);
    assert.equal(paneFallback.strategy, "pane_close_fallback");
    assert.equal(paneFallback.isolatedOldWorkspace, false);
    assert.match(paneFallback.patmatError ?? "", /Only creator pane/);
    assert.equal(herdr.panes.list().includes(child.paneId), false);

    // 3) When pane close also fails/unavailable, safely isolates old worktree and allocates a fresh isolated worktree
    const child3 = patmat.spawn({
      kind: "codex",
      name: "impl-3",
      fullName: "run-w1:t8:impl-3:a1",
      cwd: "/tmp/wt-old-3",
      role: "Implementer",
      creatorPaneId: "w1:p1",
    });
    let receivedTicketId: string | undefined;
    const worktreeFallback = await reclaimOrphanedSubagent({
      subagent: {
        fullName: child3.fullName,
        paneId: child3.paneId,
        creatorPaneId: child3.creatorPaneId,
        workspaceDir: child3.cwd,
        ticketId: "t8",
      },
      callerPaneId: "w1:p2",
      dismissByPatmat: (args) => patmat.dismiss(args),
      closePaneById: () => false,
      isolateAndAllocateWorktree: ({ oldWorkspaceDir, ticketId }) => {
        receivedTicketId = ticketId;
        return {
          ok: true,
          newWorkspaceDir: `${oldWorkspaceDir}-isolated-fresh`,
        };
      },
    });
    assert.equal(worktreeFallback.reclaimed, true);
    assert.equal(worktreeFallback.strategy, "worktree_isolation_fallback");
    assert.equal(worktreeFallback.isolatedOldWorkspace, true);
    assert.equal(worktreeFallback.previousWorkspaceDir, "/tmp/wt-old-3");
    assert.equal(worktreeFallback.workspaceDir, "/tmp/wt-old-3-isolated-fresh");
    assert.equal(receivedTicketId, "t8");
    assert.match(worktreeFallback.patmatError ?? "", /Only creator pane/);

    // 4) Explicit failure when all cleanup strategies fail or no fallback hooks exist
    const allFailed = await reclaimOrphanedSubagent({
      subagent: {
        fullName: child3.fullName,
        paneId: child3.paneId,
        creatorPaneId: child3.creatorPaneId,
        workspaceDir: child3.cwd,
      },
      callerPaneId: "w1:p2",
      dismissByPatmat: (args) => patmat.dismiss(args),
      closePaneById: () => false,
      isolateAndAllocateWorktree: ({ ticketId }) => {
        assert.equal(ticketId, undefined);
        return {
          ok: false,
          reason: "disk full",
        };
      },
    });
    assert.equal(allFailed.reclaimed, false);
    assert.equal(allFailed.strategy, "failed");
    assert.match(allFailed.reason, /disk full/);
    assert.match(allFailed.patmatError ?? "", /Only creator pane/);

    const noHooksFailed = await reclaimOrphanedSubagent({
      subagent: baseSubagent,
      callerPaneId: "w1:p2",
    });
    assert.equal(noHooksFailed.reclaimed, false);
    assert.equal(noHooksFailed.strategy, "failed");
    assert.equal(noHooksFailed.patmatError, undefined);
    assert.match(noHooksFailed.reason, /Unable to dismiss/);

    const patmatOnlyFailed = await reclaimOrphanedSubagent({
      subagent: {
        fullName: child3.fullName,
        paneId: child3.paneId,
        creatorPaneId: child3.creatorPaneId,
        workspaceDir: child3.cwd,
      },
      callerPaneId: "w1:p2",
      dismissByPatmat: (args) => patmat.dismiss(args),
    });
    assert.equal(patmatOnlyFailed.reclaimed, false);
    assert.match(patmatOnlyFailed.reason, /Only creator pane/);
    assert.match(patmatOnlyFailed.patmatError ?? "", /Only creator pane/);
  });

  it("bumps Lease Epoch on Primary hard exhaustion, rejects resurrected old Primary writes/merges, reclaims orphans, and finishes cleanly on Secondary completion", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-watchdog-takeover-"));
    const herdr = createFakeHerdr();
    const patmat = createFakePatmat();

    try {
      const paths = resolveRunStatePaths({ runId: "run-wd-1", stateRoot });
      ensureRunStateDirs(paths);
      const store = createCheckpointStore({
        paths,
        now: () => "2026-12-04T13:00:00.000Z",
      });
      initCheckpoint(store, {
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });

      // Spawn an orphaned subagent owned by Primary pane w1:p1
      const orphan = patmat.spawn({
        kind: "codex",
        name: "impl-orphan",
        fullName: "run-wd-1:t8:impl:a1",
        cwd: "/Users/alice/worktrees/t8",
        role: "Implementer",
        creatorPaneId: "w1:p1",
      });
      herdr.agents.register({
        id: "orphan-agent",
        kind: "codex",
        paneId: orphan.paneId,
        state: "blocked",
      });

      // Leave an in-flight pending_intent from Primary before hard crash
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: {
              kind: "merge_pr",
              ticketId: "t8",
              prNumber: 88,
              matchHeadCommit: "deadbeef",
              baseBranch: "main",
              expectedBaseSha: "cafebabe",
            },
            executeRemote: () => {
              throw new Error("primary crashed mid-merge");
            },
          }),
        /primary crashed mid-merge/,
      );

      let capturedHandoff: CoordinatorTakeoverHandoff | undefined;
      let spawnedSecondaryEpoch = 0;
      const observedPaneIds: (string | undefined)[] = [];

      const outcome = await runCoordinatorWatchdog({
        store,
        maxPolls: 5,
        secondaryHolderId: "coord-secondary",
        secondaryPaneId: "w1:p2",
        observeCoordinator: ({ tier, leaseEpoch, paneId }) => {
          observedPaneIds.push(paneId);
          if (tier === "primary") {
            return {
              cli: "codex",
              state: "blocked",
              paneOutput: "",
              cliStderr: "Error: insufficient_quota for GH_TOKEN=ghp_LeakedCoord12345",
              elapsedSinceLastProgressMs: 1_000,
              turnTimeoutMs: 30_000,
            };
          }
          // Secondary takes over at epoch 2 and finishes the run cleanly
          assert.equal(leaseEpoch, 2);
          withLeaseWrite(
            store,
            leaseEpoch,
            (cp) => ({ ...cp, status: "completed" }),
            "coord-secondary",
          );
          return {
            cli: "agy",
            state: "done",
            paneOutput: "Run completed",
            elapsedSinceLastProgressMs: 100,
            turnTimeoutMs: 30_000,
          };
        },
        listActiveSubagents: () => [
          {
            fullName: orphan.fullName,
            paneId: orphan.paneId,
            creatorPaneId: orphan.creatorPaneId,
            workspaceDir: orphan.cwd,
            ticketId: "t8",
          },
        ],
        reclaimHooks: {
          dismissByPatmat: (args) => patmat.dismiss(args),
          closePaneById: (paneId) => herdr.panes.close(paneId),
        },
        spawnSecondaryCoordinator: ({ leaseEpoch, handoff, checkpoint }) => {
          spawnedSecondaryEpoch = leaseEpoch;
          capturedHandoff = handoff;
          assert.equal(checkpoint.coordinator.paneId, "w1:p2");
          return { ok: true, paneId: "w1:p2" };
        },
        notify: (n) => herdr.notifications.show(n),
      });

      assert.deepEqual(observedPaneIds, ["w1:p1", "w1:p2"]);
      assert.equal(outcome.status, "run_finished");
      assert.equal(outcome.finalRunStatus, "completed");
      assert.equal(outcome.takeoverOccurred, true);
      assert.equal(outcome.leaseEpoch, 2);
      assert.equal(outcome.notificationsSent, 0);
      assert.equal(outcome.reclaimedSubagents[0]?.strategy, "pane_close_fallback");
      assert.equal(herdr.notifications.list().length, 0);
      assert.equal(spawnedSecondaryEpoch, 2);
      assert.ok(capturedHandoff);
      assert.equal(capturedHandoff.schemaVersion, 1);
      assert.equal(capturedHandoff.pointerOnly, true);
      assert.equal(capturedHandoff.leaseEpoch, 2);
      assert.equal(capturedHandoff.previousLeaseEpoch, 1);
      assert.equal(capturedHandoff.inFlightIntents.length, 1);
      assert.equal(capturedHandoff.reclaimedSubagents[0]?.strategy, "pane_close_fallback");
      assert.equal(JSON.stringify(capturedHandoff).includes("ghp_LeakedCoord12345"), false);
      assert.equal(JSON.stringify(capturedHandoff).includes("/Users/alice"), false);

      // Resurrected old Primary (still holding stale epoch 1) attempting write or merge MUST be rejected!
      assert.throws(
        () =>
          withLeaseWrite(
            store,
            1,
            (cp) => ({ ...cp, metadata: { ...cp.metadata, rogue: true } }),
            "coord-primary",
          ),
        StaleLeaseEpochError,
      );
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: {
              kind: "merge_pr",
              ticketId: "t9",
              prNumber: 99,
              matchHeadCommit: "1111111",
              baseBranch: "main",
              expectedBaseSha: "2222222",
            },
            executeRemote: () => ({
              kind: "merge_pr",
              prNumber: 99,
              mergeCommitSha: "3333333",
              state: "MERGED",
            }),
          }),
        StaleLeaseEpochError,
      );
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("persists recoverable paused state, emits EXACTLY ONE notification, and exits without respawn loops when Secondary Coordinator exhausts or is unavailable", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-watchdog-both-"));
    const herdr = createFakeHerdr();

    try {
      // Case A: Primary exhausts -> Secondary spawns -> Secondary also exhausts
      const pathsA = resolveRunStatePaths({ runId: "run-wd-both-a", stateRoot });
      ensureRunStateDirs(pathsA);
      const storeA = createCheckpointStore({
        paths: pathsA,
        now: () => "2026-12-04T13:10:00.000Z",
      });
      initCheckpoint(storeA, {
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });

      let secondarySpawnAttempts = 0;
      const outcomeA = await runCoordinatorWatchdog({
        store: storeA,
        maxPolls: 10,
        secondaryHolderId: "coord-secondary",
        secondaryPaneId: "w1:p2",
        observeCoordinator: ({ tier }) =>
          tier === "primary"
            ? {
                cli: "codex",
                state: "blocked",
                paneOutput: "",
                cliStderr: "Error: insufficient_quota",
                elapsedSinceLastProgressMs: 1_000,
                turnTimeoutMs: 30_000,
              }
            : {
                cli: "agy",
                state: "blocked",
                paneOutput: "[agy] error: model quota exhausted with token sk-SecLeak123456",
                elapsedSinceLastProgressMs: 1_000,
                turnTimeoutMs: 30_000,
              },
        spawnSecondaryCoordinator: () => {
          secondarySpawnAttempts += 1;
          return { ok: true, paneId: "w1:p2" };
        },
        notify: (n) => herdr.notifications.show(n),
      });

      assert.equal(outcomeA.status, "paused_both_tiers_exhausted");
      assert.equal(outcomeA.reason, "secondary_coordinator_exhausted");
      assert.equal(outcomeA.notificationsSent, 1);
      assert.equal(secondarySpawnAttempts, 1);
      assert.equal(herdr.notifications.list().length, 1);
      assert.equal(
        herdr.notifications.list()[0]?.body?.includes("sk-SecLeak123456"),
        false,
      );

      const persistedA = loadCheckpoint(storeA);
      assert.equal(persistedA.status, "paused");
      assert.equal(persistedA.pauseReason?.code, "secondary_coordinator_exhausted");
      assert.equal(persistedA.metadata.watchdogNotificationSent, true);
      assert.equal(persistedA.leaseEpoch, 3);

      // Re-running Watchdog on the already-paused run MUST exit immediately with 0 extra notifications & 0 respawns!
      const rerunOutcome = await runCoordinatorWatchdog({
        store: storeA,
        maxPolls: 5,
        secondaryHolderId: "coord-secondary",
        observeCoordinator: () => {
          throw new Error("should not observe already-paused run");
        },
        spawnSecondaryCoordinator: () => {
          secondarySpawnAttempts += 1;
          return { ok: true };
        },
        notify: (n) => herdr.notifications.show(n),
      });
      assert.equal(rerunOutcome.status, "run_finished");
      assert.equal(rerunOutcome.finalRunStatus, "paused");
      assert.equal(rerunOutcome.pollsExecuted, 0);
      assert.equal(rerunOutcome.notificationsSent, 0);
      assert.equal(herdr.notifications.list().length, 1);
      assert.equal(secondarySpawnAttempts, 1);

      // Case B: Primary exhausts -> Secondary spawn throws (unavailable) -> pauses cleanly with exactly 1 notification
      const herdrB = createFakeHerdr();
      const pathsB = resolveRunStatePaths({ runId: "run-wd-both-b", stateRoot });
      ensureRunStateDirs(pathsB);
      const storeB = createCheckpointStore({
        paths: pathsB,
        now: () => "2026-12-04T13:20:00.000Z",
      });
      initCheckpoint(storeB, {
        holderId: "coord-primary",
        tier: "primary",
      });

      let observedUndefinedPane = false;
      const outcomeB = await runCoordinatorWatchdog({
        store: storeB,
        maxPolls: 5,
        secondaryHolderId: "coord-secondary",
        observeCoordinator: ({ paneId }) => {
          observedUndefinedPane = paneId === undefined;
          return {
            cli: "codex",
            state: "unknown",
            paneOutput: "",
            elapsedSinceLastProgressMs: 30_000,
            turnTimeoutMs: 30_000,
          };
        },
        listActiveSubagents: () => [
          {
            fullName: "run-wd-both-b:t1:impl:a1",
            paneId: "w1:p77",
            creatorPaneId: "w1:p1",
            workspaceDir: "/tmp/wt-b",
          },
        ],
        spawnSecondaryCoordinator: ({ checkpoint }) => {
          assert.equal(checkpoint.coordinator.paneId, undefined);
          throw new Error("secondary CLI binary not reachable at /Users/bob/bin/agy");
        },
        notify: (n) => herdrB.notifications.show(n),
      });

      assert.equal(observedUndefinedPane, true);
      assert.equal(outcomeB.status, "paused_both_tiers_exhausted");
      assert.equal(outcomeB.reason, "secondary_coordinator_unavailable");
      assert.equal(outcomeB.takeoverOccurred, true);
      assert.equal(outcomeB.notificationsSent, 1);
      assert.equal(outcomeB.reclaimedSubagents[0]?.reclaimed, false);
      assert.equal(herdrB.notifications.list().length, 1);
      assert.equal(
        herdrB.notifications.list()[0]?.body?.includes("/Users/bob"),
        false,
      );
      assert.equal(loadCheckpoint(storeB).status, "paused");

      // Case C: Primary soft warning hook + Secondary soft warning ignored + bounded poll_limit_reached
      const pathsC = resolveRunStatePaths({ runId: "run-wd-soft-c", stateRoot });
      ensureRunStateDirs(pathsC);
      const storeC = createCheckpointStore({
        paths: pathsC,
        now: () => "2026-12-04T13:30:00.000Z",
      });
      initCheckpoint(storeC, {
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });

      const observedPolls: number[] = [];
      const waitedPolls: number[] = [];
      let softHookCalls = 0;

      const softPollOutcome = await runCoordinatorWatchdog({
        store: storeC,
        maxPolls: 3,
        secondaryHolderId: "coord-secondary",
        observeCoordinator: ({ tier, pollNumber }) => {
          observedPolls.push(pollNumber);
          if (pollNumber === 1) {
            return {
              cli: "codex",
              state: "working",
              paneOutput: "Warning: approaching your usage limit",
              elapsedSinceLastProgressMs: 100,
              turnTimeoutMs: 30_000,
            };
          }
          if (pollNumber === 2) {
            return {
              cli: "codex",
              state: "working",
              paneOutput: "Notice: context window is almost full",
              elapsedSinceLastProgressMs: 100,
              turnTimeoutMs: 30_000,
            };
          }
          // Poll 3 runs on Secondary Tier and emits soft_warning, which must NOT trigger onPrimarySoftWarning
          assert.equal(tier, "secondary");
          return {
            cli: "agy",
            state: "working",
            paneOutput: "Warning: nearing rate limit",
            elapsedSinceLastProgressMs: 100,
            turnTimeoutMs: 30_000,
          };
        },
        onPrimarySoftWarning: async ({ checkpoint }) => {
          softHookCalls += 1;
          if (softHookCalls === 1) {
            return { handedOff: false };
          }
          await executeCoordinatorSoftHandoff({
            store: storeC,
            expectedCurrentEpoch: checkpoint.leaseEpoch,
            nextHolderId: "coord-secondary",
            nextPaneId: "w1:p2",
            reason: "primary soft handoff",
            progressSummary: "moving cleanly to secondary",
            nextSteps: ["continue"],
            artifactPointers: [],
            spawnSecondaryCoordinator: () => ({
              agentId: "sec-c",
              fullName: "coord-secondary",
              paneId: "w1:p2",
              creatorPaneId: "w1:p0",
            }),
          });
          return { handedOff: true };
        },
        onPollWait: (poll) => {
          waitedPolls.push(poll);
        },
        spawnSecondaryCoordinator: () => ({ ok: true }),
        notify: () => {
          throw new Error("should not notify during soft handoff or poll limit");
        },
      });

      assert.deepEqual(observedPolls, [1, 2, 3]);
      assert.deepEqual(waitedPolls, [1, 2]);
      assert.equal(softHookCalls, 2);
      assert.equal(softPollOutcome.status, "poll_limit_reached");
      assert.equal(softPollOutcome.activeTier, "secondary");
      assert.equal(softPollOutcome.pollsExecuted, 3);
      assert.equal(softPollOutcome.takeoverOccurred, true);
      assert.equal(softPollOutcome.notificationsSent, 0);

      // Pure healthy poll_limit_reached verifies takeoverOccurred stays false
      const pathsD = resolveRunStatePaths({ runId: "run-wd-healthy-d", stateRoot });
      ensureRunStateDirs(pathsD);
      const storeD = createCheckpointStore({
        paths: pathsD,
        now: () => "2026-12-04T13:35:00.000Z",
      });
      initCheckpoint(storeD, { holderId: "coord-primary", tier: "primary" });
      const healthyLimit = await runCoordinatorWatchdog({
        store: storeD,
        maxPolls: 1,
        secondaryHolderId: "coord-secondary",
        observeCoordinator: () => ({
          cli: "codex",
          state: "working",
          paneOutput: "all good",
          elapsedSinceLastProgressMs: 50,
          turnTimeoutMs: 30_000,
        }),
        spawnSecondaryCoordinator: () => ({ ok: true }),
        notify: () => {},
      });
      assert.equal(healthyLimit.status, "poll_limit_reached");
      assert.equal(healthyLimit.takeoverOccurred, false);
      assert.equal(healthyLimit.pollsExecuted, 1);

      // Validation guards: maxPolls must be positive integer and secondaryHolderId non-empty
      await assert.rejects(
        () =>
          runCoordinatorWatchdog({
            store: storeB,
            maxPolls: 0,
            secondaryHolderId: "coord-secondary",
            observeCoordinator: () => ({
              cli: "codex",
              state: "working",
              paneOutput: "",
              elapsedSinceLastProgressMs: 0,
              turnTimeoutMs: 1_000,
            }),
            spawnSecondaryCoordinator: () => ({ ok: true }),
            notify: () => {},
          }),
        WatchdogValidationError,
      );
      await assert.rejects(
        () =>
          runCoordinatorWatchdog({
            store: storeB,
            maxPolls: 1,
            secondaryHolderId: "   ",
            observeCoordinator: () => ({
              cli: "codex",
              state: "working",
              paneOutput: "",
              elapsedSinceLastProgressMs: 0,
              turnTimeoutMs: 1_000,
            }),
            spawnSecondaryCoordinator: () => ({ ok: true }),
            notify: () => {},
          }),
        WatchdogValidationError,
      );
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});


