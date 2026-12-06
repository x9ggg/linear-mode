import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ModelTierConfig } from "../src/domain/types.ts";
import {
  type AgentHandle,
  type BusQueryPort,
  createInMemoryTransport,
  type HerdrPatmatTransport,
  type NotificationPayload,
  type NotificationPort,
  type NotificationResult,
  type RosterEntry,
  type SpawnAgentRequest,
} from "../src/transport/index.ts";
import {
  classifyAgentHealth,
  HealthValidationError,
  parseAgentHealthObservation,
} from "../src/resilience/health.ts";
import {
  type CoordinatorHardTakeoverHandoffPackage,
  createSoftHandoff,
  executeCoordinatorSoftHandoff,
  executeSubagentTierFallback,
  formatHandoffPrompt,
  HandoffValidationError,
  inspectWorkspaceGitState,
  synthesizeCoordinatorTakeoverHandoff,
  synthesizeHardTakeoverHandoff,
} from "../src/resilience/handoff.ts";
import {
  isolateOrphanedWriter,
  type OrphanedWriterTarget,
  WriterIsolationValidationError,
} from "../src/resilience/isolation.ts";
import {
  runCoordinatorWatchdog,
  WatchdogValidationError,
} from "../src/resilience/watchdog.ts";
import {
  createRunBudgetState,
  recordCodeFixRound,
} from "../src/state/budget.ts";
import {
  CheckpointValidationError,
  openRunControlPlane,
  type RunControlPlane,
  StaleLeaseEpochError,
} from "../src/state/checkpoint.ts";
import { ensureRunStateDirs } from "../src/state/paths.ts";
import { createTempGitRepo } from "./helpers/fakes.ts";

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
        classifyAgentHealth(
          JSON.parse(
            '{"cli":"codex","state":"invalid","paneOutput":"","elapsedSinceLastProgressMs":0,"turnTimeoutMs":1000}',
          ),
        ),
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
      classifyAgentHealth({
        cli: "codex",
        state: "blocked",
        paneOutput: app429Logs,
        elapsedSinceLastProgressMs: 2_000,
        turnTimeoutMs: 30_000,
      }).status,
      "healthy",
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
    if (atThreshold.status !== "soft_warning") {
      throw new Error("Expected soft_warning");
    }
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

    const quotaBanner = classifyAgentHealth({
      cli: "claude",
      state: "idle",
      paneOutput: "Warning: approaching your usage limit (90% of your quota used)",
      elapsedSinceLastProgressMs: 1_000,
      turnTimeoutMs: 30_000,
    });
    assert.equal(quotaBanner.status, "soft_warning");
    if (quotaBanner.status !== "soft_warning") {
      throw new Error("Expected quotaBanner soft_warning");
    }
    assert.equal(quotaBanner.kind, "quota_warning");
    assert.equal(quotaBanner.matchedSignal, "approaching your usage limit");
    assert.match(quotaBanner.reason, /approaching your usage limit/);

    const contextBanner = classifyAgentHealth({
      cli: "agy",
      state: "working",
      paneOutput: "Notice: context window is almost full; handoff recommended",
      elapsedSinceLastProgressMs: 1_000,
      turnTimeoutMs: 30_000,
    });
    assert.equal(contextBanner.status, "soft_warning");
    if (contextBanner.status !== "soft_warning") {
      throw new Error("Expected contextBanner soft_warning");
    }
    assert.equal(contextBanner.kind, "context_window_warning");
    assert.equal(contextBanner.matchedSignal, "context window is almost full");

    const rateBanner = classifyAgentHealth({
      cli: "grok",
      state: "working",
      paneOutput: "Warning: nearing rate limit for current window",
      elapsedSinceLastProgressMs: 1_000,
      turnTimeoutMs: 30_000,
    });
    assert.equal(rateBanner.status, "soft_warning");
    if (rateBanner.status !== "soft_warning") {
      throw new Error("Expected rateBanner soft_warning");
    }
    assert.equal(rateBanner.kind, "rate_limit_approaching");
    assert.equal(rateBanner.matchedSignal, "nearing rate limit");

    const cannotOutput = classifyAgentHealth({
      cli: "codex",
      state: "working",
      paneOutput: "Warning: approaching your usage limit",
      elapsedSinceLastProgressMs: 1_000,
      turnTimeoutMs: 30_000,
      canStillOutput: false,
    });
    assert.equal(cannotOutput.status, "healthy");

    // Exited process with exitCode=0 cannot emit soft warning and is not non-zero hard exhaustion
    assert.equal(
      classifyAgentHealth({
        cli: "codex",
        state: "idle",
        paneOutput: "Warning: approaching your usage limit",
        exitCode: 0,
        elapsedSinceLastProgressMs: 1_000,
        turnTimeoutMs: 30_000,
      }).status,
      "healthy",
    );
    assert.equal(
      classifyAgentHealth({
        cli: "codex",
        state: "working",
        paneOutput: "Error: insufficient_quota",
        exitCode: 0,
        elapsedSinceLastProgressMs: 1_000,
        turnTimeoutMs: 30_000,
      }).status,
      "healthy",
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
      if (result.status !== "hard_exhausted") {
        throw new Error(`Expected hard_exhausted for ${testCase.cli}`);
      }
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
    if (idleCannotOutput.status !== "hard_exhausted") {
      throw new Error("Expected idleCannotOutput hard_exhausted");
    }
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
    if (stalledTimeout.status !== "hard_exhausted") {
      throw new Error("Expected stalledTimeout hard_exhausted");
    }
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
    if (hardOverridesSoft.status !== "hard_exhausted") {
      throw new Error("Expected hardOverridesSoft hard_exhausted");
    }
    assert.equal(hardOverridesSoft.reason, "cli_quota_exhausted");
  });
});

function createControlledTestTransport(options: {
  readonly callerPaneId?: string;
  readonly onSpawn?: (req: SpawnAgentRequest) => void;
  readonly onPrompt?: (prompt: string, req: SpawnAgentRequest) => void;
  readonly failDispatch?: boolean;
}) {
  return createInMemoryTransport({
    ...(options.callerPaneId !== undefined
      ? { callerPaneId: options.callerPaneId }
      : {}),
    onSpawn: (ctx) => {
      options.onSpawn?.(ctx.request);
    },
    agentHandler: (ctx) => {
      options.onPrompt?.(ctx.body, ctx.request);
      const tagMatch = /\[linear-mode[^\]]+\]/.exec(ctx.body);
      ctx.setState("working");
      if (tagMatch !== null) {
        ctx.setCard({ doing: `working ${tagMatch[0]}` });
      }
      if (options.failDispatch) {
        ctx.setState("blocked");
        return;
      }
      ctx.setReply("resumed and completed");
      ctx.setState("done");
    },
  });
}

function createTestTransport(options: {
  readonly onSpawn?: (req: SpawnAgentRequest) => void;
  readonly onPrompt?: (prompt: string, req: SpawnAgentRequest) => void;
  readonly failDispatch?: boolean;
}): HerdrPatmatTransport {
  return createControlledTestTransport(options).transport;
}

function makeCallbackNotifier(
  onNotify: (payload: NotificationPayload) => NotificationResult | void,
): NotificationPort {
  return {
    async notify(payload) {
      const res = onNotify(payload);
      return res ?? { ok: true };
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

    // Regression: formatHandoffPrompt must keep valid JSON on Artifacts: even when nested fields contain KEY=secret
    const unredactedArtifactPrompt = formatHandoffPrompt({
      schemaVersion: 1,
      mode: "soft",
      pointerOnly: true,
      runId: "run-soft-json",
      role: "Implementer",
      fromTier: "primary",
      toTier: "secondary",
      reason: "context threshold",
      progressSummary: "ready",
      nextSteps: [],
      artifactPointers: [
        {
          kind: "evidence",
          label: "env API_KEY=sk-ArtifactSecret123456",
          ref: "GH_TOKEN=ghp_ArtifactToken123456",
        },
      ],
      resumeTarget: { kind: "workspace", workspaceRef: "/Users/alice/wt-json" },
      createdAt: "2026-12-04T12:00:00.000Z",
    });
    const artifactsLine = unredactedArtifactPrompt
      .split("\n")
      .find((line) => line.startsWith("Artifacts: "));
    assert.ok(artifactsLine !== undefined);
    const parsedArtifacts = JSON.parse(
      artifactsLine.slice("Artifacts: ".length),
    );
    assert.deepEqual(parsedArtifacts, [
      {
        kind: "evidence",
        label: "env API_KEY=[REDACTED:ENV]",
        ref: "GH_TOKEN=[REDACTED:ENV]",
      },
    ]);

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
        runner: (_cmd, args) => {
          if (args[0] === "rev-parse" && args[1] === "HEAD") {
            return {
              ok: false,
              exitCode: 128,
              stdout: "",
              stderr: "unborn",
              timedOut: false,
            };
          }
          if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
            return { ok: true, exitCode: 0, stdout: "", stderr: "", timedOut: false };
          }
          if (args[0] === "rev-parse" && args[1] === "main") {
            return {
              ok: true,
              exitCode: 0,
              stdout: `${advancedMainSha}\n`,
              stderr: "",
              timedOut: false,
            };
          }
          if (args[0] === "status" && args.includes("-uall")) {
            return {
              ok: true,
              exitCode: 0,
              stdout: "C  copied.ts\0src.ts\0",
              stderr: "",
              timedOut: false,
            };
          }
          return { ok: true, exitCode: 0, stdout: "", stderr: "", timedOut: false };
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
      const controlPlane = openRunControlPlane({
        runId: "run-hard-1",
        stateRoot,
        worktreePaths: [repo.workDir, wtDir],
        now: () => "2026-12-04T12:10:00.000Z",
      });
      ensureRunStateDirs(controlPlane.inspect.paths);
      controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

      // Committed intent (should NOT appear in inFlightIntents)
      await controlPlane.lease(1, "coord-primary").executeExternalWrite({
        precondition: {
          kind: "create_issue",
          specId: "spec-1",
          ticketKey: "T1",
          title: "Committed ticket",
        },
        executeRemote: () => ({
          kind: "committed" as const,
          remoteRef: { kind: "create_issue" as const, issueNumber: 10 },
        }),
      });

      // Synthesize with zero pending intents first to verify defaults & omitted intent_journal pointer
      const emptyIntentHandoff = synthesizeHardTakeoverHandoff({
        controlPlane,
        runId: "run-hard-1",
        role: "Implementer",
        workspaceDir: wtDir,
        reason: "codex stalled",
        writerIsolation: {
          method: "pane_close_fallback",
          targetRef: "w1:p11",
          isolatedAt: "2026-12-04T12:10:00.000Z",
        },
        runner: () => ({
          ok: true,
          exitCode: 0,
          stdout: "",
          stderr: "",
          timedOut: false,
        }),
      });
      assert.equal(emptyIntentHandoff.schemaVersion, 1);
      assert.equal(emptyIntentHandoff.pointerOnly, true);
      assert.equal(emptyIntentHandoff.ticketId, undefined);
      assert.equal(emptyIntentHandoff.fromTier, "primary");
      assert.equal(emptyIntentHandoff.toTier, "secondary");
      assert.equal(emptyIntentHandoff.inFlightIntents.length, 0);
      assert.equal(emptyIntentHandoff.artifactPointers.length, 0);
      assert.equal(emptyIntentHandoff.resumeTarget.kind, "workspace");
      if (emptyIntentHandoff.resumeTarget.kind !== "workspace") {
        throw new Error("Expected workspace resumeTarget");
      }
      assert.equal(emptyIntentHandoff.resumeTarget.branch, undefined);
      assert.equal(emptyIntentHandoff.createdAt, "2026-12-04T12:10:00.000Z");

      assert.throws(
        () =>
          synthesizeHardTakeoverHandoff({
            controlPlane,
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
          controlPlane.lease(1, "coord-primary").executeExternalWrite({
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
        controlPlane,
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
      if (handoff.resumeTarget.kind !== "workspace") {
        throw new Error("Expected workspace resumeTarget");
      }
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

      const controlPlane = openRunControlPlane({
        runId: "run-fallback-1",
        stateRoot,
        worktreePaths: [repo.workDir, wtDir],
        now: () => "2026-12-04T12:20:00.000Z",
      });
      const paths = controlPlane.inspect.paths;
      ensureRunStateDirs(paths);

      let budget = createRunBudgetState({
        limits: {
          maxRunWallClockMs: 600_000,
          maxRunSubagentSpawns: 12,
          maxTicketWallClockMs: 300_000,
          maxTicketSubagentSpawns: 8,
        },
        startedAtMs: 1_000,
      });
      // Simulate 2 code-fix rounds already spent on Primary Tier
      budget = recordCodeFixRound(budget, { ticketId: "ticket-8", nowMs: 2_000 });
      budget = recordCodeFixRound(budget, { ticketId: "ticket-8", nowMs: 3_000 });

      controlPlane.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        budget,
      });

      // 1) Hard takeover must abort BEFORE switchModelTier or Secondary spawn when transport reclaim and worktree isolation fail (or worktree fallback omitted)
      const failIsoTransport = createControlledTestTransport({
        callerPaneId: "w1:p1",
        onSpawn: () => {
          spawnCountWhenIsolationFails += 1;
        },
      });
      let spawnCountWhenIsolationFails = 0;
      failIsoTransport.control.setDismissBehavior({
        ok: false,
        timedOut: false,
        message: "dismiss failed",
      });
      failIsoTransport.control.setPaneCloseBehavior({
        ok: false,
        timedOut: false,
        message: "pane close failed",
      });
      const failedIsolation = await executeSubagentTierFallback({
        controlPlane,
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
        orphanedWriter: {
          fullName: "run-fallback-1:ticket-8:impl-1:a1",
          paneId: "w1:p90",
        },
        baseEnv: { PATH: "/usr/bin", GH_TOKEN: "ghp_ShouldBeStripped12345" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: failIsoTransport.transport,
        nowMs: 4_000,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "codex insufficient_quota",
          isolateAndAllocateWorktree: () => ({
            ok: false,
            reason: "pane locked",
          }),
        },
      });
      assert.equal(failedIsolation.ok, false);
      if (failedIsolation.ok) {
        throw new Error("Expected writer_isolation_failed");
      }
      assert.equal(failedIsolation.status, "writer_isolation_failed");
      assert.equal(failedIsolation.reason, "pane locked");
      assert.equal(spawnCountWhenIsolationFails, 0);
      assert.equal(
        controlPlane.inspect.checkpoint().budget?.tickets["ticket-8"]?.activeTiers.Implementer,
        undefined,
      );

      // Omitting isolateAndAllocateWorktree when transport reclaim fails also returns writer_isolation_failed before Secondary spawn
      const failedWithoutFallback = await executeSubagentTierFallback({
        controlPlane,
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
        orphanedWriter: {
          fullName: "run-fallback-1:ticket-8:impl-1:a1",
          paneId: "w1:p90",
        },
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: failIsoTransport.transport,
        nowMs: 4_100,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "codex insufficient_quota",
        },
      });
      assert.equal(failedWithoutFallback.ok, false);
      if (failedWithoutFallback.ok) {
        throw new Error("Expected writer_isolation_failed without worktree fallback");
      }
      assert.equal(failedWithoutFallback.status, "writer_isolation_failed");
      assert.equal(spawnCountWhenIsolationFails, 0);

      // 2) Step 1 (patmat_dismiss): matching creator pane dismisses orphaned writer BEFORE spawning Secondary Tier
      const events: string[] = [];
      let spawnedReq: SpawnAgentRequest | undefined;
      let deliveredPrompt = "";
      const dismissTransport = createControlledTestTransport({
        callerPaneId: "w1:p1",
        onSpawn: (req) => {
          if (req.cli === "agy") {
            events.push("spawn_secondary");
            spawnedReq = req;
          }
        },
        onPrompt: (prompt) => {
          deliveredPrompt = prompt;
        },
      });
      const orphanRes = await dismissTransport.transport.spawn({
        cli: "codex",
        model: "gpt-5.4",
        name: "impl-1",
        fullName: "run-fallback-1:ticket-8:impl-1:a1",
        cwd: wtDir,
        role: "Implementer",
        creatorPaneId: "w1:p1",
      });
      assert.equal(orphanRes.ok, true);
      if (!orphanRes.ok) {
        throw new Error("Expected orphan spawn ok");
      }
      const orphanHandle = orphanRes.session.handle;
      dismissTransport.control.setAgentState(orphanHandle.paneId, "blocked");

      const hardResult = await executeSubagentTierFallback({
        controlPlane,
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
        orphanedWriter: {
          fullName: orphanHandle.fullName,
          paneId: orphanHandle.paneId,
        },
        baseEnv: { PATH: "/usr/bin", GH_TOKEN: "ghp_ShouldBeStripped12345" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: dismissTransport.transport,
        nowMs: 5_000,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "codex insufficient_quota with sk-HardLeak12345678",
          progressSummary: "Working in /Users/dev/wt-subagent",
          isolateAndAllocateWorktree: () => {
            throw new Error("worktree fallback must not run when patmat_dismiss succeeds");
          },
        },
      });

      assert.equal(hardResult.ok, true);
      if (!hardResult.ok) {
        throw new Error("Expected hardResult ok");
      }
      assert.deepEqual(events, ["spawn_secondary"]);
      assert.equal(hardResult.handoff.mode, "hard_takeover");
      if (
        hardResult.handoff.mode !== "hard_takeover" ||
        hardResult.handoff.takeoverScope !== "workspace"
      ) {
        throw new Error("Expected workspace hard_takeover handoff");
      }
      assert.equal(hardResult.handoff.writerIsolation.method, "patmat_dismiss");
      assert.deepEqual(dismissTransport.control.getOpenPanes(), []);
      assert.equal(hardResult.codeFixRoundsPreserved, 2);
      assert.equal(hardResult.checkpoint.budget?.tickets["ticket-8"]?.codeFixRounds, 2);
      assert.equal(
        hardResult.checkpoint.budget?.tickets["ticket-8"]?.activeTiers.Implementer,
        "secondary",
      );
      assert.equal(spawnedReq?.cwd, wtDir);
      assert.deepEqual(spawnedReq?.args, [
        "--non-interactive",
        "--reasoning-budget",
        "medium",
      ]);
      assert.equal(spawnedReq?.env?.unset?.includes("GH_TOKEN"), true);
      assert.ok(deliveredPrompt.includes("wip.ts"));
      assert.equal(deliveredPrompt.includes("sk-HardLeak12345678"), false);
      assert.equal(deliveredPrompt.includes("/Users/dev"), false);

      // 2b) Step 2 (pane_close_fallback): creator-pane mismatch triggers herdr pane close without calling worktree fallback
      const paneCloseTransport = createControlledTestTransport({
        callerPaneId: "w1:p1",
      });
      const mismatchedOrphanRes = await paneCloseTransport.transport.spawn({
        cli: "codex",
        model: "gpt-5.4",
        name: "impl-mismatch",
        fullName: "run-fallback-1:ticket-8:impl-mismatch:a1",
        cwd: wtDir,
        role: "Implementer",
        creatorPaneId: "w1:p99",
      });
      assert.equal(mismatchedOrphanRes.ok, true);
      if (!mismatchedOrphanRes.ok) {
        throw new Error("Expected mismatchedOrphanRes ok");
      }
      const mismatchedOrphan = mismatchedOrphanRes.session.handle;
      const paneCloseFallbackRes = await executeSubagentTierFallback({
        controlPlane,
        expectedEpoch: 1,
        runId: "run-fallback-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-mismatch",
        attempt: 2,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        baseRef: repo.defaultBranch,
        creatorPaneId: "w1:p1",
        orphanedWriter: {
          fullName: mismatchedOrphan.fullName,
          paneId: mismatchedOrphan.paneId,
        },
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: paneCloseTransport.transport,
        nowMs: 5_200,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "creator pane mismatch fallback",
          isolateAndAllocateWorktree: () => {
            throw new Error("worktree fallback must not run when pane_close_fallback succeeds");
          },
        },
      });
      assert.equal(paneCloseFallbackRes.ok, true);
      if (!paneCloseFallbackRes.ok) {
        throw new Error("Expected paneCloseFallbackRes ok");
      }
      if (
        paneCloseFallbackRes.handoff.mode !== "hard_takeover" ||
        paneCloseFallbackRes.handoff.takeoverScope !== "workspace"
      ) {
        throw new Error("Expected workspace hard_takeover handoff");
      }
      assert.equal(
        paneCloseFallbackRes.handoff.writerIsolation.method,
        "pane_close_fallback",
      );
      assert.equal(
        paneCloseFallbackRes.handoff.writerIsolation.targetRef,
        mismatchedOrphan.paneId,
      );
      assert.deepEqual(paneCloseTransport.control.getOpenPanes(), []);

      // 2c) priorReclaim reuse: skips redundant transport reclaim when priorReclaim is provided
      const priorReclaimTransport = createControlledTestTransport({
        callerPaneId: "w1:p1",
      });
      priorReclaimTransport.control.setDismissBehavior(() => {
        throw new Error("reclaim must not be re-invoked when priorReclaim is supplied");
      });
      priorReclaimTransport.control.setPaneCloseBehavior(() => {
        throw new Error("pane close must not be re-invoked when priorReclaim is supplied");
      });
      const priorReclaimOkRes = await executeSubagentTierFallback({
        controlPlane,
        expectedEpoch: 1,
        runId: "run-fallback-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-prior",
        attempt: 2,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        baseRef: repo.defaultBranch,
        creatorPaneId: "w1:p1",
        orphanedWriter: {
          fullName: "run-fallback-1:ticket-8:impl-prior:a1",
          paneId: "w1:p55",
          priorReclaim: { ok: true, method: "patmat_dismiss" },
        },
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: priorReclaimTransport.transport,
        nowMs: 5_400,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "prior reclaim succeeded",
          isolateAndAllocateWorktree: () => {
            throw new Error("worktree fallback must not run when priorReclaim.ok is true");
          },
        },
      });
      assert.equal(priorReclaimOkRes.ok, true);
      if (
        !priorReclaimOkRes.ok ||
        priorReclaimOkRes.handoff.mode !== "hard_takeover" ||
        priorReclaimOkRes.handoff.takeoverScope !== "workspace"
      ) {
        throw new Error("Expected priorReclaimOkRes workspace hard_takeover");
      }
      assert.equal(
        priorReclaimOkRes.handoff.writerIsolation.method,
        "patmat_dismiss",
      );

      // 2d) Default orphanedWriter fallback identity (orphanedWriter omitted -> derives fullName from runId/ticketId/seat/attempt)
      const omittedOrphanTransport = createControlledTestTransport({
        callerPaneId: "w1:p1",
      });
      omittedOrphanTransport.control.setDismissBehavior({
        ok: false,
        timedOut: false,
        message: "agent not found",
      });
      const omittedOrphanRes = await executeSubagentTierFallback({
        controlPlane,
        expectedEpoch: 1,
        runId: "run-fallback-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-omitted",
        attempt: 2,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        baseRef: repo.defaultBranch,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: omittedOrphanTransport.transport,
        nowMs: 5_500,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "derived orphan identity",
          isolateAndAllocateWorktree: ({ fullName }) => {
            assert.equal(fullName, "run-fallback-1:ticket-8:impl-omitted:a1");
            return { ok: true, newWorkspaceDir: wtDir };
          },
        },
      });
      assert.equal(omittedOrphanRes.ok, true);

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
        controlPlane,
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
      if (!softResult.ok) {
        throw new Error("Expected softResult ok");
      }
      assert.deepEqual(softEvents, ["dismiss_primary", "spawn_secondary"]);
      assert.equal(softResult.codeFixRoundsPreserved, 2);

      // 3b) Soft fallback without dismissPrevious & secondary dispatch failure path
      const dispatchFail = await executeSubagentTierFallback({
        controlPlane,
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
      if (dispatchFail.ok) {
        throw new Error("Expected secondary_dispatch_failed");
      }
      assert.equal(dispatchFail.status, "secondary_dispatch_failed");

      // 3c) Step 3 (worktree_isolation_fallback): runs ONLY when transport reclaim fails (e.g. failed priorReclaim or dismiss+paneClose failure)
      const freshWtDir = join(repo.rootDir, "wt-subagent-fresh");
      repo.createWorktree(freshWtDir, "ticket/8-subagent-fresh", repo.defaultBranch);
      const worktreeFallbackTransport = createControlledTestTransport({
        callerPaneId: "w1:p1",
      });
      worktreeFallbackTransport.control.setDismissBehavior({
        ok: false,
        timedOut: false,
        message: "dismiss failed",
      });
      worktreeFallbackTransport.control.setPaneCloseBehavior({
        ok: false,
        timedOut: false,
        message: "pane close failed",
      });
      const isolatedResult = await executeSubagentTierFallback({
        controlPlane,
        expectedEpoch: 1,
        runId: "run-fallback-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 5,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        orphanedWriter: {
          fullName: "run-fallback-1:ticket-8:impl-1:a4",
          paneId: "w1:p25",
        },
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: worktreeFallbackTransport.transport,
        nowMs: 8_000,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "isolated worktree takeover",
          isolateAndAllocateWorktree: () => ({
            ok: true,
            newWorkspaceDir: freshWtDir,
          }),
        },
      });
      assert.equal(isolatedResult.ok, true);
      if (!isolatedResult.ok) {
        throw new Error("Expected isolatedResult ok");
      }
      assert.equal(isolatedResult.workspaceDir, freshWtDir);

      // Exhaust remaining ticket spawn budget (7th spawn succeeds, 8th hits cap!)
      await executeSubagentTierFallback({
        controlPlane,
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
        controlPlane,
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
      if (budgetExceeded.ok || budgetExceeded.status !== "budget_exceeded") {
        throw new Error("Expected budget_exceeded");
      }
      assert.equal(budgetExceeded.code, "ticket_spawn_limit_exceeded");

      // 3d) Checkpoint without budget succeeds with codeFixRoundsPreserved=0
      const noBudgetPlane = openRunControlPlane({
        runId: "run-no-budget",
        stateRoot,
        worktreePaths: [repo.workDir, wtDir],
        now: () => "2026-12-04T12:20:00.000Z",
      });
      ensureRunStateDirs(noBudgetPlane.inspect.paths);
      noBudgetPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
      const noBudgetResult = await executeSubagentTierFallback({
        controlPlane: noBudgetPlane,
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
      if (!noBudgetResult.ok) {
        throw new Error("Expected noBudgetResult ok");
      }
      assert.equal(noBudgetResult.codeFixRoundsPreserved, 0);

      // 3e) Secondary tier with inherit-parent afkArgs and reasoningBudget forwards parentAfkArgs & parentReasoningBudget
      let inheritedSpec: SpawnAgentRequest | undefined;
      const inheritedResult = await executeSubagentTierFallback({
        controlPlane: noBudgetPlane,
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
          onSpawn: (req) => {
            inheritedSpec = req;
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
        controlPlane,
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
          } satisfies AgentHandle;
        },
      });

      assert.equal(coordSoft.ok, true);
      assert.equal(coordSoft.checkpoint.leaseEpoch, 2);
      assert.equal(coordSoft.checkpoint.coordinator.tier, "secondary");
      assert.equal(coordSoft.checkpoint.coordinator.paneId, "w1:p99");
      assert.equal(receivedEpoch, 2);
      assert.equal(coordSoft.handoff.resumeTarget.kind, "checkpoint");
      if (coordSoft.handoff.resumeTarget.kind !== "checkpoint") {
        throw new Error("Expected checkpoint resumeTarget");
      }
      assert.equal(coordSoft.handoff.resumeTarget.leaseEpoch, 2);
      assert.equal(receivedCoordinatorPrompt.includes("ghp_CoordSecret12345"), false);
      assert.equal(receivedCoordinatorPrompt.includes("/Users/alice"), false);

      // Coordinator soft handoff without nextPaneId omits paneId cleanly
      const coordSoftNoPane = await executeCoordinatorSoftHandoff({
        controlPlane: noBudgetPlane,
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
        () => controlPlane.lease(1).checkActive(),
        StaleLeaseEpochError,
      );
    } finally {
      repo.cleanup();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("inspects the exhausted writer's old dirty worktree (not the fresh isolated worktree) for Hard Takeover Handoff while spawning Secondary in the fresh worktree", async () => {
    const repo = createTempGitRepo();
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-hard-wt-"));
    try {
      const oldWtDir = join(repo.rootDir, "wt-dirty-primary");
      repo.createWorktree(oldWtDir, "ticket/8-dirty", repo.defaultBranch);
      const oldHeadSha = repo.commitFile(
        "tracked.txt",
        "base\n",
        "feat: seed tracked",
        oldWtDir,
      );

      // Populate staged, unstaged, and untracked changes ONLY in oldWtDir
      writeFileSync(join(oldWtDir, "staged.ts"), "export const s = 1;\n", "utf8");
      execFileSync("git", ["add", "staged.ts"], { cwd: oldWtDir });
      writeFileSync(join(oldWtDir, "tracked.txt"), "base\nunstaged-edit\n", "utf8");
      writeFileSync(join(oldWtDir, "wip.ts"), "export const wip = 1;\n", "utf8");
      mkdirSync(join(oldWtDir, "scratch-dir"), { recursive: true });
      writeFileSync(join(oldWtDir, "scratch-dir", "note.txt"), "keep\n", "utf8");

      // Create a completely clean fresh worktree for Secondary subagent
      const freshWtDir = join(repo.rootDir, "wt-clean-secondary");
      repo.createWorktree(freshWtDir, "ticket/8-clean-sec", repo.defaultBranch);
      const freshState = inspectWorkspaceGitState({ workspaceDir: freshWtDir });
      assert.equal(freshState.hasUncommittedChanges, false);
      assert.notEqual(freshState.headSha, oldHeadSha);

      const controlPlane = openRunControlPlane({
        runId: "run-hard-wt-1",
        stateRoot,
        worktreePaths: [repo.workDir, oldWtDir, freshWtDir],
        now: () => "2026-12-05T10:00:00.000Z",
      });
      ensureRunStateDirs(controlPlane.inspect.paths);
      controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

      let spawnedSpec: SpawnAgentRequest | undefined;
      let deliveredPrompt = "";
      const dirtyTakeoverTransport = createControlledTestTransport({
        callerPaneId: "w1:p1",
        onSpawn: (spec) => {
          spawnedSpec = spec;
        },
        onPrompt: (prompt) => {
          deliveredPrompt = prompt;
        },
      });
      dirtyTakeoverTransport.control.setDismissBehavior({
        ok: false,
        timedOut: false,
        message: "dismiss failed",
      });
      dirtyTakeoverTransport.control.setPaneCloseBehavior({
        ok: false,
        timedOut: false,
        message: "pane close failed",
      });

      const result = await executeSubagentTierFallback({
        controlPlane,
        expectedEpoch: 1,
        runId: "run-hard-wt-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 2,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: oldWtDir,
        baseRef: repo.defaultBranch,
        creatorPaneId: "w1:p1",
        orphanedWriter: {
          fullName: "run-hard-wt-1:ticket-8:impl-1:a1",
          paneId: "w1:p25",
        },
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: dirtyTakeoverTransport.transport,
        nowMs: 1_000,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "primary writer pane locked",
          isolateAndAllocateWorktree: () => ({
            ok: true,
            newWorkspaceDir: freshWtDir,
          }),
        },
      });

      if (!result.ok) {
        throw new Error(`Expected ok fallback result, got ${result.status}`);
      }
      assert.equal(result.workspaceDir, freshWtDir);
      assert.equal(spawnedSpec?.cwd, freshWtDir);
      assert.equal(result.handoff.mode, "hard_takeover");
      if (
        result.handoff.mode !== "hard_takeover" ||
        result.handoff.takeoverScope !== "workspace"
      ) {
        throw new Error("Expected workspace hard_takeover handoff");
      }
      assert.equal(result.handoff.workspaceState.branch, "ticket/8-dirty");
      assert.equal(result.handoff.workspaceState.headSha, oldHeadSha);
      assert.equal(result.handoff.workspaceState.hasUncommittedChanges, true);
      assert.deepEqual(result.handoff.workspaceState.stagedFiles, ["staged.ts"]);
      assert.deepEqual(result.handoff.workspaceState.unstagedFiles, ["tracked.txt"]);
      assert.deepEqual(
        [...result.handoff.workspaceState.untrackedFiles].sort(),
        ["scratch-dir/note.txt", "wip.ts"],
      );
      assert.deepEqual(result.handoff.workspaceState.untrackedDirectories, [
        "scratch-dir/",
      ]);
      assert.equal(result.handoff.resumeTarget.kind, "workspace");
      if (result.handoff.resumeTarget.kind !== "workspace") {
        throw new Error("Expected workspace resumeTarget");
      }
      assert.equal(result.handoff.resumeTarget.workspaceRef, freshWtDir);
      assert.equal(result.handoff.resumeTarget.branch, "ticket/8-clean-sec");
      assert.equal(result.handoff.resumeTarget.headSha, freshState.headSha);
      assert.equal(result.handoff.resumeTarget.hasUncommittedChanges, false);
      assert.equal(result.handoff.writerIsolation.workspaceDir, freshWtDir);
      assert.equal(result.handoff.writerIsolation.isolatedWorkspaceDir, oldWtDir);
      assert.deepEqual(
        result.handoff.artifactPointers.find(
          (pointer) => pointer.label === "isolated_workspace_dir",
        ),
        {
          kind: "worktree",
          label: "isolated_workspace_dir",
          ref: oldWtDir,
        },
      );
      assert.ok(deliveredPrompt.includes(`"workspaceRef":"${freshWtDir}"`));
      assert.ok(deliveredPrompt.includes("isolated_workspace_dir"));
      assert.ok(deliveredPrompt.includes(oldWtDir));
      assert.ok(deliveredPrompt.includes("staged.ts"));
      assert.ok(deliveredPrompt.includes("tracked.txt"));
      assert.ok(deliveredPrompt.includes("wip.ts"));

      // Direct synthesizeHardTakeoverHandoff validates resumeWorkspaceDir and preserves explicit isolatedWorkspaceDir
      assert.throws(
        () =>
          synthesizeHardTakeoverHandoff({
            controlPlane,
            runId: "run-hard-wt-1",
            role: "Implementer",
            workspaceDir: oldWtDir,
            resumeWorkspaceDir: "   ",
            reason: "invalid resume dir",
            writerIsolation: {
              method: "worktree_isolation_fallback",
              targetRef: "w1:p25",
              isolatedAt: "2026-12-05T10:00:00.000Z",
              workspaceDir: freshWtDir,
            },
          }),
        HandoffValidationError,
      );

      const directIsolated = synthesizeHardTakeoverHandoff({
        controlPlane,
        runId: "run-hard-wt-1",
        role: "Implementer",
        workspaceDir: oldWtDir,
        resumeWorkspaceDir: freshWtDir,
        baseRef: repo.defaultBranch,
        reason: "direct isolated synthesis",
        writerIsolation: {
          method: "worktree_isolation_fallback",
          targetRef: "w1:p25",
          isolatedAt: "2026-12-05T10:00:00.000Z",
          workspaceDir: freshWtDir,
          isolatedWorkspaceDir: oldWtDir,
        },
      });
      assert.equal(directIsolated.resumeTarget.kind, "workspace");
      if (directIsolated.resumeTarget.kind !== "workspace") {
        throw new Error("Expected workspace resumeTarget");
      }
      assert.equal(directIsolated.resumeTarget.workspaceRef, freshWtDir);
      assert.equal(directIsolated.resumeTarget.branch, "ticket/8-clean-sec");
      assert.equal(directIsolated.writerIsolation.isolatedWorkspaceDir, oldWtDir);
    } finally {
      repo.cleanup();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("enforces Lease Epoch, running status, and budget fence BEFORE side effects in executeSubagentTierFallback, validates executeCoordinatorSoftHandoff before bumping epoch, and ignores malformed porcelain lines", async () => {
    const repo = createTempGitRepo();
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-fence-state-"));
    try {
      const wtDir = join(repo.rootDir, "wt-fence");
      repo.createWorktree(wtDir, "ticket/8-fence", repo.defaultBranch);

      // 1) Malformed/truncated porcelain status lines do not crash without ! assertions
      const malformedGit = inspectWorkspaceGitState({
        workspaceDir: wtDir,
        runner: (_cmd, args) => {
          if (args[0] === "status" && args.includes("-uall")) {
            return {
              ok: true,
              exitCode: 0,
              stdout: "x\0xy\0ABno-space\0 M valid.ts\0",
              stderr: "",
              timedOut: false,
            };
          }
          return { ok: true, exitCode: 0, stdout: "", stderr: "", timedOut: false };
        },
      });
      assert.deepEqual(malformedGit.stagedFiles, []);
      assert.deepEqual(malformedGit.unstagedFiles, ["valid.ts"]);
      assert.deepEqual(malformedGit.untrackedFiles, []);

      const controlPlane = openRunControlPlane({
        runId: "run-fence-1",
        stateRoot,
        worktreePaths: [repo.workDir, wtDir],
        now: () => "2026-12-05T10:10:00.000Z",
      });
      ensureRunStateDirs(controlPlane.inspect.paths);
      const tightBudget = createRunBudgetState({
        limits: {
          maxRunWallClockMs: 600_000,
          maxRunSubagentSpawns: 1,
          maxTicketWallClockMs: 300_000,
          maxTicketSubagentSpawns: 1,
        },
        startedAtMs: 1_000,
      });
      controlPlane.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        budget: tightBudget,
      });

      const softHandoff = createSoftHandoff({
        runId: "run-fence-1",
        role: "Implementer",
        ticketId: "ticket-8",
        fromTier: "primary",
        toTier: "secondary",
        reason: "approaching limit",
        progressSummary: "ready to hand off",
        nextSteps: ["finish"],
        artifactPointers: [],
        resumeTarget: { kind: "workspace", workspaceRef: wtDir },
      });

      // 2) executeCoordinatorSoftHandoff must NOT bump Lease Epoch when inputs fail validation
      let coordSpawnCalls = 0;
      for (const badInput of [
        { nextHolderId: "   ", reason: "ok", progressSummary: "ok", artifactPointers: [] },
        { nextHolderId: "coord-sec", reason: "  ", progressSummary: "ok", artifactPointers: [] },
        { nextHolderId: "coord-sec", reason: "ok", progressSummary: "", artifactPointers: [] },
        {
          nextHolderId: "coord-sec",
          reason: "ok",
          progressSummary: "x".repeat(2001),
          artifactPointers: [],
        },
        {
          nextHolderId: "coord-sec",
          reason: "ok",
          progressSummary: "ok",
          artifactPointers: [{ kind: "ledger" as const, label: "", ref: "x" }],
        },
      ]) {
        await assert.rejects(
          () =>
            executeCoordinatorSoftHandoff({
              controlPlane,
              expectedCurrentEpoch: 1,
              nextHolderId: badInput.nextHolderId,
              reason: badInput.reason,
              progressSummary: badInput.progressSummary,
              nextSteps: [],
              artifactPointers: badInput.artifactPointers,
              spawnSecondaryCoordinator: () => {
                coordSpawnCalls += 1;
                return {
                  agentId: "s",
                  fullName: "s",
                  paneId: "w1:p2",
                  creatorPaneId: "w1:p1",
                };
              },
            }),
          HandoffValidationError,
        );
      }
      assert.equal(controlPlane.inspect.checkpoint().leaseEpoch, 1);
      assert.equal(controlPlane.inspect.checkpoint().coordinator.tier, "primary");
      assert.equal(coordSpawnCalls, 0);

      // 3) Stale Lease Epoch in executeSubagentTierFallback must throw BEFORE isolation / dismissPrevious / spawn
      let sideEffects = 0;
      const staleEpochTransport = createControlledTestTransport({
        callerPaneId: "w1:p1",
        onSpawn: () => {
          sideEffects += 1;
        },
      });
      staleEpochTransport.control.setDismissBehavior(() => {
        sideEffects += 1;
        return { ok: false, timedOut: false, message: "should not run" };
      });
      await assert.rejects(
        () =>
          executeSubagentTierFallback({
            controlPlane,
            expectedEpoch: 99,
            runId: "run-fence-1",
            ticketId: "ticket-8",
            role: "Implementer",
            seat: "impl-1",
            attempt: 2,
            secondaryTier: createSecondaryTierConfig(),
            workspaceDir: wtDir,
            creatorPaneId: "w1:p1",
            baseEnv: { PATH: "/usr/bin" },
            timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
            transport: staleEpochTransport.transport,
            nowMs: 2_000,
            mode: {
              track: "hard_takeover",
              exhaustionReason: "quota hit",
              isolateAndAllocateWorktree: () => {
                sideEffects += 1;
                return { ok: true, newWorkspaceDir: wtDir };
              },
            },
          }),
        StaleLeaseEpochError,
      );
      assert.equal(sideEffects, 0);

      // 4) Budget exceeded on pre-check must abort BEFORE isolation / dismissPrevious / spawn
      // Consume the single allowed spawn first
      const firstSpawn = await executeSubagentTierFallback({
        controlPlane,
        expectedEpoch: 1,
        runId: "run-fence-1",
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
        nowMs: 2_000,
        mode: { track: "soft", handoff: softHandoff },
      });
      assert.equal(firstSpawn.ok, true);

      let budgetSideEffects = 0;
      const budgetPrecheckTransport = createControlledTestTransport({
        callerPaneId: "w1:p1",
        onSpawn: () => {
          budgetSideEffects += 1;
        },
      });
      budgetPrecheckTransport.control.setDismissBehavior(() => {
        budgetSideEffects += 1;
        return { ok: false, timedOut: false, message: "should not run" };
      });
      const blockedByBudget = await executeSubagentTierFallback({
        controlPlane,
        expectedEpoch: 1,
        runId: "run-fence-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 3,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: budgetPrecheckTransport.transport,
        nowMs: 3_000,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "quota hit",
          isolateAndAllocateWorktree: () => {
            budgetSideEffects += 1;
            return { ok: true, newWorkspaceDir: wtDir };
          },
        },
      });
      assert.equal(blockedByBudget.ok, false);
      if (blockedByBudget.ok || blockedByBudget.status !== "budget_exceeded") {
        throw new Error("Expected budget_exceeded");
      }
      assert.equal(blockedByBudget.code, "run_spawn_limit_exceeded");
      assert.equal(budgetSideEffects, 0);
      assert.equal(controlPlane.inspect.checkpoint().status, "paused");

      // 5) Non-running checkpoint status ("paused", "completed") must abort BEFORE dismissPrevious / isolation
      let pausedSideEffects = 0;
      const blockedWhenPaused = await executeSubagentTierFallback({
        controlPlane,
        expectedEpoch: 1,
        runId: "run-fence-1",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 4,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: createTestTransport({
          onSpawn: () => {
            pausedSideEffects += 1;
          },
        }),
        nowMs: 4_000,
        mode: {
          track: "soft",
          handoff: softHandoff,
          dismissPrevious: () => {
            pausedSideEffects += 1;
          },
        },
      });
      assert.equal(blockedWhenPaused.ok, false);
      if (blockedWhenPaused.ok || blockedWhenPaused.status !== "run_not_running") {
        throw new Error("Expected run_not_running");
      }
      assert.equal(blockedWhenPaused.runStatus, "paused");
      assert.equal(pausedSideEffects, 0);

      // 6) Concurrent pause DURING isolation is still caught before spawning Secondary
      const racePlane = openRunControlPlane({
        runId: "run-fence-race",
        stateRoot,
        worktreePaths: [repo.workDir, wtDir],
        now: () => "2026-12-05T10:15:00.000Z",
      });
      ensureRunStateDirs(racePlane.inspect.paths);
      racePlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

      let raceSpawnCalls = 0;
      const racePauseTransport = createControlledTestTransport({
        callerPaneId: "w1:p1",
        onSpawn: () => {
          raceSpawnCalls += 1;
        },
      });
      racePauseTransport.control.setDismissBehavior({
        ok: false,
        timedOut: false,
        message: "dismiss failed",
      });
      racePauseTransport.control.setPaneCloseBehavior({
        ok: false,
        timedOut: false,
        message: "pane close failed",
      });
      const racedPause = await executeSubagentTierFallback({
        controlPlane: racePlane,
        expectedEpoch: 1,
        runId: "run-fence-race",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 2,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        orphanedWriter: { fullName: "run-fence-race:ticket-8:impl-1:a1", paneId: "w1:p9" },
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: racePauseTransport.transport,
        nowMs: 5_000,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "quota hit",
          isolateAndAllocateWorktree: () => {
            // Simulate concurrent run completion while isolating writer
            racePlane.lease(1, "coord-primary").finish({ status: "completed" });
            return { ok: true, newWorkspaceDir: wtDir };
          },
        },
      });
      assert.equal(racedPause.ok, false);
      if (racedPause.ok || racedPause.status !== "run_not_running") {
        throw new Error("Expected run_not_running after concurrent completion");
      }
      assert.equal(racedPause.runStatus, "completed");
      assert.equal(raceSpawnCalls, 0);

      // 7) Concurrent budget exhaustion DURING isolation is caught at commit before spawning Secondary
      const budgetRacePlane = openRunControlPlane({
        runId: "run-budget-race",
        stateRoot,
        worktreePaths: [repo.workDir, wtDir],
        now: () => "2026-12-05T10:16:00.000Z",
      });
      ensureRunStateDirs(budgetRacePlane.inspect.paths);
      budgetRacePlane.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        budget: createRunBudgetState({
          limits: {
            maxRunWallClockMs: 600_000,
            maxRunSubagentSpawns: 1,
            maxTicketWallClockMs: 300_000,
            maxTicketSubagentSpawns: 1,
          },
          startedAtMs: 1_000,
        }),
      });

      let budgetRaceSpawnCalls = 0;
      const budgetRaceTransport = createControlledTestTransport({
        callerPaneId: "w1:p1",
        onSpawn: () => {
          budgetRaceSpawnCalls += 1;
        },
      });
      budgetRaceTransport.control.setDismissBehavior({
        ok: false,
        timedOut: false,
        message: "dismiss failed",
      });
      budgetRaceTransport.control.setPaneCloseBehavior({
        ok: false,
        timedOut: false,
        message: "pane close failed",
      });
      const racedBudget = await executeSubagentTierFallback({
        controlPlane: budgetRacePlane,
        expectedEpoch: 1,
        runId: "run-budget-race",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 2,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        orphanedWriter: { fullName: "run-budget-race:ticket-8:impl-1:a1", paneId: "w1:p9" },
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: budgetRaceTransport.transport,
        nowMs: 5_000,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "quota hit",
          isolateAndAllocateWorktree: () => {
            // Another worker consumes the final spawn slot while worktree isolation runs
            budgetRacePlane
              .lease(1, "other-worker")
              .reserveSpawn("ticket-other", { nowMs: 4_000 });
            return { ok: true, newWorkspaceDir: wtDir };
          },
        },
      });
      assert.equal(racedBudget.ok, false);
      if (racedBudget.ok || racedBudget.status !== "budget_exceeded") {
        throw new Error("Expected budget_exceeded after concurrent spawn cap race");
      }
      assert.equal(racedBudget.code, "run_spawn_limit_exceeded");
      assert.ok(racedBudget.handoff !== undefined);
      assert.equal(budgetRaceSpawnCalls, 0);
    } finally {
      repo.cleanup();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("never rewrites checkpoint or updatedAt when executeSubagentTierFallback encounters a paused or non-running checkpoint", async () => {
    const repo = createTempGitRepo();
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-handoff-no-rewrite-"));
    try {
      const wtDir = join(repo.rootDir, "wt-no-rewrite");
      repo.createWorktree(wtDir, "ticket/8-no-rewrite", repo.defaultBranch);

      // 1) Concurrent pause during isolation hits recordTierSwitchInCheckpoint and must NOT rewrite checkpoint/updatedAt
      let raceClock = "2026-12-05T12:00:00.000Z";
      const racePlane = openRunControlPlane({
        runId: "run-no-rewrite-race",
        stateRoot,
        worktreePaths: [repo.workDir, wtDir],
        now: () => raceClock,
      });
      const racePaths = racePlane.inspect.paths;
      ensureRunStateDirs(racePaths);
      racePlane.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        budget: createRunBudgetState({
          limits: {
            maxRunWallClockMs: 600_000,
            maxRunSubagentSpawns: 5,
            maxTicketWallClockMs: 300_000,
            maxTicketSubagentSpawns: 5,
          },
          startedAtMs: 1_000,
        }),
      });

      const pausedAt = "2026-12-05T12:01:00.000Z";
      let rawPausedBytes = "";
      const noRewriteTransport = createControlledTestTransport({
        callerPaneId: "w1:p1",
      });
      noRewriteTransport.control.setDismissBehavior({
        ok: false,
        timedOut: false,
        message: "dismiss failed",
      });
      noRewriteTransport.control.setPaneCloseBehavior({
        ok: false,
        timedOut: false,
        message: "pane close failed",
      });
      const pausedRaceResult = await executeSubagentTierFallback({
        controlPlane: racePlane,
        expectedEpoch: 1,
        runId: "run-no-rewrite-race",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 2,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        orphanedWriter: { fullName: "run-no-rewrite-race:ticket-8:impl-1:a1", paneId: "w1:p9" },
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: noRewriteTransport.transport,
        nowMs: 2_000,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "quota hit",
          isolateAndAllocateWorktree: () => {
            raceClock = pausedAt;
            const current = racePlane.inspect.checkpoint();
            writeFileSync(
              racePaths.checkpointFile,
              JSON.stringify({
                ...current,
                status: "paused",
                pauseReason: {
                  code: "human_pause",
                  message: "Human paused run",
                  pausedAt,
                },
                updatedAt: pausedAt,
              }),
              "utf8",
            );
            rawPausedBytes = readFileSync(racePaths.checkpointFile, "utf8");
            // Advance clock BEFORE recordTierSwitchInCheckpoint runs
            raceClock = "2026-12-05T12:09:00.000Z";
            return { ok: true, newWorkspaceDir: wtDir };
          },
        },
      });
      assert.equal(pausedRaceResult.ok, false);
      if (pausedRaceResult.ok || pausedRaceResult.status !== "run_not_running") {
        throw new Error("Expected run_not_running on concurrent pause");
      }
      assert.equal(pausedRaceResult.runStatus, "paused");
      assert.equal(pausedRaceResult.checkpoint.updatedAt, pausedAt);
      assert.equal(racePlane.inspect.checkpoint().updatedAt, pausedAt);
      assert.equal(readFileSync(racePaths.checkpointFile, "utf8"), rawPausedBytes);

      // 2) Already-paused checkpoint caught at precheck also never rewrites checkpoint/updatedAt
      raceClock = "2026-12-05T12:15:00.000Z";
      const precheckPaused = await executeSubagentTierFallback({
        controlPlane: racePlane,
        expectedEpoch: 1,
        runId: "run-no-rewrite-race",
        ticketId: "ticket-8",
        role: "Implementer",
        seat: "impl-1",
        attempt: 3,
        secondaryTier: createSecondaryTierConfig(),
        workspaceDir: wtDir,
        creatorPaneId: "w1:p1",
        baseEnv: { PATH: "/usr/bin" },
        timeouts: { ackTimeoutMs: 500, completionTimeoutMs: 500 },
        transport: noRewriteTransport.transport,
        nowMs: 3_000,
        mode: {
          track: "hard_takeover",
          exhaustionReason: "quota hit",
          isolateAndAllocateWorktree: () => {
            throw new Error("should not isolate paused run");
          },
        },
      });
      assert.equal(precheckPaused.ok, false);
      if (precheckPaused.ok || precheckPaused.status !== "run_not_running") {
        throw new Error("Expected run_not_running on already-paused run");
      }
      assert.equal(precheckPaused.checkpoint.updatedAt, pausedAt);
      assert.equal(racePlane.inspect.checkpoint().updatedAt, pausedAt);
      assert.equal(readFileSync(racePaths.checkpointFile, "utf8"), rawPausedBytes);

      // 3) Running checkpoint without budget commits no checkpoint mutation and leaves updatedAt untouched
      let noBudgetClock = "2026-12-05T12:20:00.000Z";
      const noBudgetPlane = openRunControlPlane({
        runId: "run-no-rewrite-nobudget",
        stateRoot,
        worktreePaths: [repo.workDir, wtDir],
        now: () => noBudgetClock,
      });
      const noBudgetPaths = noBudgetPlane.inspect.paths;
      ensureRunStateDirs(noBudgetPaths);
      noBudgetPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
      const rawNoBudgetBefore = readFileSync(noBudgetPaths.checkpointFile, "utf8");
      noBudgetClock = "2026-12-05T12:25:00.000Z";
      const softHandoff = createSoftHandoff({
        runId: "run-no-rewrite-nobudget",
        role: "Implementer",
        ticketId: "ticket-8",
        fromTier: "primary",
        toTier: "secondary",
        reason: "context warning",
        progressSummary: "ready",
        nextSteps: ["finish"],
        artifactPointers: [],
        resumeTarget: { kind: "workspace", workspaceRef: wtDir },
      });
      const noBudgetRes = await executeSubagentTierFallback({
        controlPlane: noBudgetPlane,
        expectedEpoch: 1,
        runId: "run-no-rewrite-nobudget",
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
        nowMs: 4_000,
        mode: { track: "soft", handoff: softHandoff },
      });
      assert.equal(noBudgetRes.ok, true);
      assert.equal(noBudgetPlane.inspect.checkpoint().updatedAt, "2026-12-05T12:20:00.000Z");
      assert.equal(readFileSync(noBudgetPaths.checkpointFile, "utf8"), rawNoBudgetBefore);
    } finally {
      repo.cleanup();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});

describe("Run-scoped Run Watchdog, Lease Epoch takeover & 3-step orphan writer isolation", () => {
  it("validates OrphanedWriterTarget boundaries and executes the 3-step isolation ladder (patmat_dismiss -> pane_close_fallback -> worktree_isolation_fallback) plus priorReclaim reuse", async () => {
    const { transport, control } = createInMemoryTransport({
      callerPaneId: "w1:p1",
    });

    const childRes = await transport.spawn({
      cli: "codex",
      name: "impl-1",
      fullName: "run-w1:t8:impl-1:a1",
      cwd: "/tmp/wt-old-1",
      role: "Implementer",
      creatorPaneId: "w1:p1",
    });
    assert.equal(childRes.ok, true);
    if (!childRes.ok) return;
    const child = childRes.session.handle;
    control.setAgentState(child.paneId, "blocked");

    // 1) Creator pane itself can dismiss directly via patmat (and --force when working)
    const child2Res = await transport.spawn({
      cli: "codex",
      name: "impl-2",
      fullName: "run-w1:t8:impl-2:a1",
      cwd: "/tmp/wt-old-2",
      role: "Implementer",
      creatorPaneId: "w1:p1",
    });
    assert.equal(child2Res.ok, true);
    if (!child2Res.ok) return;
    const child2 = child2Res.session.handle;
    control.setAgentState(child2.paneId, "working");

    const directDismiss = await isolateOrphanedWriter({
      target: {
        fullName: child2.fullName,
        paneId: child2.paneId,
        workspaceDir: "/tmp/wt-old-2",
        ticketId: "t8",
      },
      callerPaneId: "w1:p1",
      reclaimPort: transport,
      now: () => "2026-12-06T09:00:00.000Z",
    });
    assert.equal(directDismiss.isolated, true);
    if (!directDismiss.isolated) {
      throw new Error("Expected directDismiss isolated");
    }
    assert.equal(directDismiss.strategy, "patmat_dismiss");
    assert.equal(directDismiss.isolatedOldWorkspace, false);
    assert.equal(directDismiss.evidence.method, "patmat_dismiss");
    assert.equal(directDismiss.evidence.targetRef, child2.fullName);
    assert.equal(directDismiss.evidence.isolatedAt, "2026-12-06T09:00:00.000Z");

    // Boundary validation on isolateOrphanedWriter (each field checked independently)
    const baseTarget: OrphanedWriterTarget = {
      fullName: "run-w1:t8:impl-x:a1",
      paneId: "w1:p50",
      workspaceDir: "/tmp/wt-x",
    };
    await assert.rejects(
      () =>
        isolateOrphanedWriter({
          target: { ...baseTarget, fullName: " " },
          callerPaneId: "w1:p2",
        }),
      WriterIsolationValidationError,
    );
    await assert.rejects(
      () =>
        isolateOrphanedWriter({
          target: { ...baseTarget, paneId: " " },
          callerPaneId: "w1:p2",
        }),
      WriterIsolationValidationError,
    );
    await assert.rejects(
      () =>
        isolateOrphanedWriter({
          target: { ...baseTarget, workspaceDir: " " },
          callerPaneId: "w1:p2",
        }),
      WriterIsolationValidationError,
    );
    await assert.rejects(
      () =>
        isolateOrphanedWriter({
          target: baseTarget,
          callerPaneId: " ",
        }),
      WriterIsolationValidationError,
    );
    await assert.rejects(
      () =>
        isolateOrphanedWriter({
          target: { workspaceDir: "/tmp/wt-x" },
          callerPaneId: "w1:p2",
        }),
      WriterIsolationValidationError,
    );

    // 2) Secondary Coordinator (callerPaneId "w1:p2") hits patmat creator restriction -> falls back to herdr pane close by recorded pane_id
    const paneFallback = await isolateOrphanedWriter({
      target: {
        fullName: child.fullName,
        paneId: child.paneId,
        workspaceDir: "/tmp/wt-old-1",
        ticketId: "t8",
      },
      callerPaneId: "w1:p2",
      reclaimPort: transport,
    });
    assert.equal(paneFallback.isolated, true);
    if (!paneFallback.isolated || paneFallback.strategy !== "pane_close_fallback") {
      throw new Error("Expected pane_close_fallback");
    }
    assert.equal(paneFallback.isolatedOldWorkspace, false);
    assert.equal(paneFallback.evidence.targetRef, child.paneId);
    assert.match(paneFallback.patmatError ?? "", /creator pane mismatch/);
    assert.equal(control.getOpenPanes().includes(child.paneId), false);

    // Pane-only target (fullName omitted) normalizes effectiveFullName = paneId
    const paneOnlySpawn = await transport.spawn({
      cli: "codex",
      name: "impl-pane-only",
      fullName: "run-w1:t8:impl-pane-only:a1",
      cwd: "/tmp/wt-pane-only",
      role: "Implementer",
      creatorPaneId: "w1:p1",
    });
    assert.equal(paneOnlySpawn.ok, true);
    if (!paneOnlySpawn.ok) return;
    const paneOnlyRes = await isolateOrphanedWriter({
      target: {
        paneId: paneOnlySpawn.session.handle.paneId,
        workspaceDir: "/tmp/wt-pane-only",
      },
      callerPaneId: "w1:p2",
      reclaimPort: transport,
    });
    assert.equal(paneOnlyRes.isolated, true);
    if (!paneOnlyRes.isolated) return;
    assert.equal(paneOnlyRes.strategy, "pane_close_fallback");
    assert.equal(paneOnlyRes.fullName, paneOnlySpawn.session.handle.paneId);

    // 3) When pane close also fails/unavailable, safely isolates old worktree and allocates a fresh isolated worktree
    const child3Res = await transport.spawn({
      cli: "codex",
      name: "impl-3",
      fullName: "run-w1:t8:impl-3:a1",
      cwd: "/tmp/wt-old-3",
      role: "Implementer",
      creatorPaneId: "w1:p1",
    });
    assert.equal(child3Res.ok, true);
    if (!child3Res.ok) return;
    const child3 = child3Res.session.handle;

    control.setPaneCloseBehavior({
      ok: false,
      timedOut: false,
      message: "pane close failed",
    });
    let receivedTicketId: string | undefined;
    const worktreeFallback = await isolateOrphanedWriter({
      target: {
        fullName: child3.fullName,
        paneId: child3.paneId,
        workspaceDir: "/tmp/wt-old-3",
        ticketId: "t8",
      },
      callerPaneId: "w1:p2",
      reclaimPort: transport,
      isolateAndAllocateWorktree: ({ oldWorkspaceDir, ticketId }) => {
        receivedTicketId = ticketId;
        return {
          ok: true,
          newWorkspaceDir: `${oldWorkspaceDir}-isolated-fresh`,
        };
      },
    });
    assert.equal(worktreeFallback.isolated, true);
    if (
      !worktreeFallback.isolated ||
      worktreeFallback.strategy !== "worktree_isolation_fallback"
    ) {
      throw new Error("Expected worktree_isolation_fallback");
    }
    assert.equal(worktreeFallback.isolatedOldWorkspace, true);
    assert.equal(worktreeFallback.previousWorkspaceDir, "/tmp/wt-old-3");
    assert.equal(worktreeFallback.workspaceDir, "/tmp/wt-old-3-isolated-fresh");
    assert.equal(receivedTicketId, "t8");
    assert.match(worktreeFallback.patmatError ?? "", /creator pane mismatch/);

    // priorReclaim reuse (ok: true & ok: false) skips redundant reclaimPort.reclaim calls
    let reclaimCallsOnPrior = 0;
    const trackingTransport: HerdrPatmatTransport = {
      ...transport,
      reclaim: async (req) => {
        reclaimCallsOnPrior += 1;
        return transport.reclaim(req);
      },
    };
    const priorOk = await isolateOrphanedWriter({
      target: {
        fullName: "run-w1:t8:prior-ok:a1",
        workspaceDir: "/tmp/wt-prior",
      },
      callerPaneId: "w1:p2",
      reclaimPort: trackingTransport,
      priorReclaim: { ok: true, method: "already_reclaimed" },
    });
    assert.equal(priorOk.isolated, true);
    assert.equal(priorOk.strategy, "patmat_dismiss");
    assert.equal(reclaimCallsOnPrior, 0);

    const priorFailed = await isolateOrphanedWriter({
      target: {
        fullName: "run-w1:t8:prior-fail:a1",
        paneId: "w1:p77",
        workspaceDir: "/tmp/wt-prior-fail",
      },
      callerPaneId: "w1:p2",
      reclaimPort: trackingTransport,
      priorReclaim: {
        ok: false,
        timedOut: false,
        reason: "prior reclaim failed",
        dismissError: "prior dismiss error",
      },
      isolateAndAllocateWorktree: ({ oldWorkspaceDir }) => ({
        ok: true,
        newWorkspaceDir: `${oldWorkspaceDir}-fresh`,
      }),
    });
    assert.equal(priorFailed.isolated, true);
    assert.equal(priorFailed.strategy, "worktree_isolation_fallback");
    assert.equal(priorFailed.patmatError, "prior dismiss error");
    assert.equal(reclaimCallsOnPrior, 0);

    // Pane-less worktree fallback without reclaimPort (covers no-paneId / no-patmatError branches)
    const noPaneWorktree = await isolateOrphanedWriter({
      target: {
        fullName: "run-w1:t8:no-pane:a1",
        workspaceDir: "/tmp/wt-no-pane",
      },
      callerPaneId: "w1:p2",
      isolateAndAllocateWorktree: ({ oldWorkspaceDir }) => ({
        ok: true,
        newWorkspaceDir: `${oldWorkspaceDir}-fresh`,
      }),
    });
    assert.equal(noPaneWorktree.isolated, true);
    if (!noPaneWorktree.isolated) return;
    assert.equal(noPaneWorktree.paneId, undefined);
    assert.equal(noPaneWorktree.patmatError, undefined);
    assert.equal(noPaneWorktree.evidence.targetRef, "run-w1:t8:no-pane:a1");

    // Pane-less target with reclaimPort (dismiss fails without paneId -> fails cleanly without pane_close_fallback)
    const noPaneReclaimFailed = await isolateOrphanedWriter({
      target: {
        fullName: "run-w1:t8:no-pane-missing:a1",
        workspaceDir: "/tmp/wt-no-pane-2",
      },
      callerPaneId: "w1:p2",
      reclaimPort: transport,
    });
    assert.equal(noPaneReclaimFailed.isolated, false);
    if (noPaneReclaimFailed.isolated) return;
    assert.equal(noPaneReclaimFailed.paneId, undefined);
    assert.match(noPaneReclaimFailed.reason, /not found/);

    // 4) Explicit failure when worktree returns empty dir, fails, or no fallback hooks exist
    const emptyDirFailed = await isolateOrphanedWriter({
      target: {
        fullName: child3.fullName,
        paneId: child3.paneId,
        workspaceDir: "/tmp/wt-old-3",
      },
      callerPaneId: "w1:p2",
      reclaimPort: transport,
      isolateAndAllocateWorktree: () => ({
        ok: true,
        newWorkspaceDir: "   ",
      }),
    });
    assert.equal(emptyDirFailed.isolated, false);
    assert.match(emptyDirFailed.isolated ? "" : emptyDirFailed.reason, /empty newWorkspaceDir/);

    const allFailed = await isolateOrphanedWriter({
      target: {
        fullName: child3.fullName,
        paneId: child3.paneId,
        workspaceDir: "/tmp/wt-old-3",
      },
      callerPaneId: "w1:p2",
      reclaimPort: transport,
      isolateAndAllocateWorktree: ({ ticketId }) => {
        assert.equal(ticketId, undefined);
        return {
          ok: false,
          reason: "disk full",
        };
      },
    });
    assert.equal(allFailed.isolated, false);
    if (allFailed.isolated) {
      throw new Error("Expected allFailed not isolated");
    }
    assert.equal(allFailed.strategy, "failed");
    assert.match(allFailed.reason, /disk full/);
    assert.match(allFailed.patmatError ?? "", /creator pane mismatch/);

    const noHooksFailed = await isolateOrphanedWriter({
      target: baseTarget,
      callerPaneId: "w1:p2",
    });
    assert.equal(noHooksFailed.isolated, false);
    if (noHooksFailed.isolated) {
      throw new Error("Expected noHooksFailed not isolated");
    }
    assert.equal(noHooksFailed.strategy, "failed");
    assert.equal(noHooksFailed.patmatError, undefined);
    assert.match(noHooksFailed.reason, /Unable to dismiss/);

    const patmatOnlyFailed = await isolateOrphanedWriter({
      target: {
        fullName: child3.fullName,
        paneId: child3.paneId,
        workspaceDir: "/tmp/wt-old-3",
      },
      callerPaneId: "w1:p2",
      reclaimPort: transport,
    });
    assert.equal(patmatOnlyFailed.isolated, false);
    if (patmatOnlyFailed.isolated) {
      throw new Error("Expected patmatOnlyFailed not isolated");
    }
    assert.match(patmatOnlyFailed.reason, /creator pane mismatch/);
    assert.match(patmatOnlyFailed.patmatError ?? "", /creator pane mismatch/);
  });

  it("bumps Lease Epoch on Primary hard exhaustion, rejects resurrected old Primary writes/merges, reclaims orphans, and finishes cleanly on Secondary completion", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-watchdog-takeover-"));
    const { transport, control } = createInMemoryTransport({
      callerPaneId: "w1:p1",
    });

    try {
      const controlPlane = openRunControlPlane({
        runId: "run-wd-1",
        stateRoot,
        now: () => "2026-12-04T13:00:00.000Z",
      });
      ensureRunStateDirs(controlPlane.inspect.paths);
      controlPlane.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });

      // Spawn an orphaned subagent owned by Primary pane w1:p1
      const orphanRes = await transport.spawn({
        cli: "codex",
        name: "impl-orphan",
        fullName: "run-wd-1:t8:impl:a1",
        cwd: "/Users/alice/worktrees/t8",
        role: "Implementer",
        creatorPaneId: "w1:p1",
      });
      assert.equal(orphanRes.ok, true);
      if (!orphanRes.ok) return;
      const orphan = orphanRes.session.handle;
      control.setAgentState(orphan.paneId, "blocked");

      // Leave an in-flight pending_intent from Primary before hard crash
      await assert.rejects(
        () =>
          controlPlane.lease(1, "coord-primary").executeExternalWrite({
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

      let capturedHandoff: CoordinatorHardTakeoverHandoffPackage | undefined;
      let spawnedSecondaryEpoch = 0;
      const observedPaneIds: (string | undefined)[] = [];

      const outcome = await runCoordinatorWatchdog({
        controlPlane,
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
          controlPlane.lease(leaseEpoch, "coord-secondary").finish({
            status: "completed",
          });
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
            workspaceDir: "/Users/alice/worktrees/t8",
            ticketId: "t8",
          },
        ],
        reclaimPort: transport,
        spawnSecondaryCoordinator: ({ leaseEpoch, handoff, checkpoint }) => {
          spawnedSecondaryEpoch = leaseEpoch;
          capturedHandoff = handoff;
          assert.equal(checkpoint.coordinator.paneId, "w1:p2");
          return { ok: true, paneId: "w1:p2" };
        },
        notifier: transport,
      });

      assert.deepEqual(observedPaneIds, ["w1:p1", "w1:p2"]);
      assert.equal(outcome.status, "run_finished");
      if (outcome.status !== "run_finished") {
        throw new Error("Expected run_finished");
      }
      assert.equal(outcome.finalRunStatus, "completed");
      assert.equal(outcome.takeoverOccurred, true);
      assert.equal(outcome.leaseEpoch, 2);
      assert.equal(outcome.notificationsSent, 0);
      assert.equal(outcome.reclaimedSubagents[0]?.strategy, "pane_close_fallback");
      assert.equal(control.getNotifications().length, 0);
      assert.equal(spawnedSecondaryEpoch, 2);
      assert.ok(capturedHandoff);
      if (capturedHandoff === undefined) {
        throw new Error("Expected capturedHandoff");
      }
      assert.equal(capturedHandoff.schemaVersion, 1);
      assert.equal(capturedHandoff.mode, "hard_takeover");
      assert.equal(capturedHandoff.takeoverScope, "coordinator");
      assert.equal(capturedHandoff.pointerOnly, true);
      assert.equal(capturedHandoff.leaseEpoch, 2);
      assert.equal(capturedHandoff.previousLeaseEpoch, 1);
      assert.equal(capturedHandoff.inFlightIntents.length, 1);
      assert.equal(capturedHandoff.reclaimedSubagents[0]?.strategy, "pane_close_fallback");
      assert.equal(JSON.stringify(capturedHandoff).includes("ghp_LeakedCoord12345"), false);
      assert.equal(JSON.stringify(capturedHandoff).includes("/Users/alice"), false);

      const coordinatorPrompt = formatHandoffPrompt(capturedHandoff);
      assert.ok(coordinatorPrompt.includes("mode=hard_takeover role=Coordinator tier=primary->secondary"));
      assert.ok(coordinatorPrompt.includes("LeaseEpoch: 1->2"));
      assert.ok(coordinatorPrompt.includes("CheckpointRef:"));
      assert.ok(coordinatorPrompt.includes("IntentJournalRef:"));
      assert.ok(coordinatorPrompt.includes("ReclaimedSubagents:"));
      assert.ok(coordinatorPrompt.includes("InFlightIntents:"));
      assert.equal(coordinatorPrompt.includes("ghp_LeakedCoord12345"), false);
      assert.equal(coordinatorPrompt.includes("/Users/alice"), false);

      // synthesizeCoordinatorTakeoverHandoff rejects non-monotonic or invalid epochs
      assert.throws(
        () =>
          synthesizeCoordinatorTakeoverHandoff({
            controlPlane,
            previousLeaseEpoch: 2,
            leaseEpoch: 2,
            reason: "non-monotonic epoch",
            reclaimedSubagents: [],
          }),
        HandoffValidationError,
      );

      // Resurrected old Primary (still holding stale epoch 1) attempting write or merge MUST be rejected!
      assert.throws(
        () => controlPlane.lease(1, "coord-primary").checkActive(),
        StaleLeaseEpochError,
      );
      await assert.rejects(
        () =>
          controlPlane.lease(1, "coord-primary").executeExternalWrite({
            precondition: {
              kind: "merge_pr",
              ticketId: "t9",
              prNumber: 99,
              matchHeadCommit: "1111111",
              baseBranch: "main",
              expectedBaseSha: "2222222",
            },
            executeRemote: () => ({
              kind: "committed" as const,
              remoteRef: {
                kind: "merge_pr" as const,
                prNumber: 99,
                mergeCommitSha: "3333333",
                state: "MERGED" as const,
              },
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
    const { transport, control } = createInMemoryTransport();

    try {
      // Case A: Primary exhausts -> Secondary spawns -> Secondary also exhausts
      const planeA = openRunControlPlane({
        runId: "run-wd-both-a",
        stateRoot,
        now: () => "2026-12-04T13:10:00.000Z",
      });
      ensureRunStateDirs(planeA.inspect.paths);
      planeA.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });

      let secondarySpawnAttempts = 0;
      const outcomeA = await runCoordinatorWatchdog({
        controlPlane: planeA,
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
        notifier: transport,
      });

      assert.equal(outcomeA.status, "paused_both_tiers_exhausted");
      if (outcomeA.status !== "paused_both_tiers_exhausted") {
        throw new Error("Expected paused_both_tiers_exhausted");
      }
      assert.equal(outcomeA.reason, "secondary_coordinator_exhausted");
      assert.equal(outcomeA.notificationsSent, 1);
      assert.equal(secondarySpawnAttempts, 1);
      assert.equal(control.getNotifications().length, 1);
      assert.equal(
        control.getNotifications()[0]?.body?.includes("sk-SecLeak123456"),
        false,
      );

      const persistedA = planeA.inspect.checkpoint();
      assert.equal(persistedA.status, "paused");
      assert.equal(persistedA.pauseReason?.code, "secondary_coordinator_exhausted");
      assert.equal(persistedA.watchdog?.notificationSent, true);
      assert.equal(persistedA.watchdog?.pauseReason, "secondary_coordinator_exhausted");
      assert.equal(persistedA.leaseEpoch, 3);

      // Re-running Watchdog on the already-paused run MUST exit immediately with 0 extra notifications & 0 respawns!
      const rerunOutcome = await runCoordinatorWatchdog({
        controlPlane: planeA,
        maxPolls: 5,
        secondaryHolderId: "coord-secondary",
        observeCoordinator: () => {
          throw new Error("should not observe already-paused run");
        },
        spawnSecondaryCoordinator: () => {
          secondarySpawnAttempts += 1;
          return { ok: true };
        },
        notifier: transport,
      });
      assert.equal(rerunOutcome.status, "run_finished");
      if (rerunOutcome.status !== "run_finished") {
        throw new Error("Expected run_finished");
      }
      assert.equal(rerunOutcome.finalRunStatus, "paused");
      assert.equal(rerunOutcome.pollsExecuted, 0);
      assert.equal(rerunOutcome.notificationsSent, 0);
      assert.equal(control.getNotifications().length, 1);
      assert.equal(secondarySpawnAttempts, 1);

      // Case B: Primary exhausts -> Secondary spawn throws (unavailable) -> pauses cleanly with exactly 1 notification
      const { transport: transportB, control: controlB } = createInMemoryTransport();
      const planeB = openRunControlPlane({
        runId: "run-wd-both-b",
        stateRoot,
        now: () => "2026-12-04T13:20:00.000Z",
      });
      ensureRunStateDirs(planeB.inspect.paths);
      planeB.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
      });

      let observedUndefinedPane = false;
      const outcomeB = await runCoordinatorWatchdog({
        controlPlane: planeB,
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
            workspaceDir: "/tmp/wt-b",
          },
        ],
        spawnSecondaryCoordinator: ({ checkpoint }) => {
          assert.equal(checkpoint.coordinator.paneId, undefined);
          throw new Error("secondary CLI binary not reachable at /Users/bob/bin/agy");
        },
        notifier: transportB,
      });

      assert.equal(observedUndefinedPane, true);
      assert.equal(outcomeB.status, "paused_both_tiers_exhausted");
      if (outcomeB.status !== "paused_both_tiers_exhausted") {
        throw new Error("Expected paused_both_tiers_exhausted");
      }
      assert.equal(outcomeB.reason, "secondary_coordinator_unavailable");
      assert.equal(outcomeB.takeoverOccurred, true);
      assert.equal(outcomeB.notificationsSent, 1);
      assert.equal(outcomeB.reclaimedSubagents[0]?.isolated, false);
      assert.equal(controlB.getNotifications().length, 1);
      assert.equal(
        controlB.getNotifications()[0]?.body?.includes("/Users/bob"),
        false,
      );
      assert.equal(planeB.inspect.checkpoint().status, "paused");

      // Case C: Primary soft warning hook + Secondary soft warning ignored + bounded poll_limit_reached
      const planeC = openRunControlPlane({
        runId: "run-wd-soft-c",
        stateRoot,
        now: () => "2026-12-04T13:30:00.000Z",
      });
      ensureRunStateDirs(planeC.inspect.paths);
      planeC.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });

      const observedPolls: number[] = [];
      const waitedPolls: number[] = [];
      let softHookCalls = 0;

      const softPollOutcome = await runCoordinatorWatchdog({
        controlPlane: planeC,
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
            controlPlane: planeC,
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
        notifier: makeCallbackNotifier(() => {
          throw new Error("should not notify during soft handoff or poll limit");
        }),
      });

      assert.deepEqual(observedPolls, [1, 2, 3]);
      assert.deepEqual(waitedPolls, [1, 2]);
      assert.equal(softHookCalls, 2);
      assert.equal(softPollOutcome.status, "poll_limit_reached");
      if (softPollOutcome.status !== "poll_limit_reached") {
        throw new Error("Expected poll_limit_reached");
      }
      assert.equal(softPollOutcome.activeTier, "secondary");
      assert.equal(softPollOutcome.pollsExecuted, 3);
      assert.equal(softPollOutcome.takeoverOccurred, true);
      assert.equal(softPollOutcome.notificationsSent, 0);

      // Pure healthy poll_limit_reached verifies takeoverOccurred stays false
      const planeD = openRunControlPlane({
        runId: "run-wd-healthy-d",
        stateRoot,
        now: () => "2026-12-04T13:35:00.000Z",
      });
      ensureRunStateDirs(planeD.inspect.paths);
      planeD.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
      const healthyLimit = await runCoordinatorWatchdog({
        controlPlane: planeD,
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
        notifier: makeCallbackNotifier(() => {}),
      });
      assert.equal(healthyLimit.status, "poll_limit_reached");
      assert.equal(healthyLimit.takeoverOccurred, false);
      assert.equal(healthyLimit.pollsExecuted, 1);

      // Validation guards: maxPolls must be positive integer and secondaryHolderId non-empty
      await assert.rejects(
        () =>
          runCoordinatorWatchdog({
            controlPlane: planeB,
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
            notifier: makeCallbackNotifier(() => {}),
          }),
        WatchdogValidationError,
      );
      await assert.rejects(
        () =>
          runCoordinatorWatchdog({
            controlPlane: planeB,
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
            notifier: makeCallbackNotifier(() => {}),
          }),
        WatchdogValidationError,
      );
      for (const badSecondaryPaneId of ["   ", ""]) {
        let observeCallsOnBadPane = 0;
        await assert.rejects(
          () =>
            runCoordinatorWatchdog({
              controlPlane: planeD,
              maxPolls: 1,
              secondaryHolderId: "coord-secondary",
              secondaryPaneId: badSecondaryPaneId,
              observeCoordinator: () => {
                observeCallsOnBadPane += 1;
                return {
                  cli: "codex",
                  state: "working",
                  paneOutput: "",
                  elapsedSinceLastProgressMs: 0,
                  turnTimeoutMs: 1_000,
                };
              },
              spawnSecondaryCoordinator: () => ({ ok: true }),
              notifier: makeCallbackNotifier(() => {}),
            }),
          WatchdogValidationError,
        );
        assert.equal(observeCallsOnBadPane, 0);
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("discards stale observations when Lease Epoch or Coordinator tier changes during observeCoordinator", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-watchdog-race-"));
    try {
      // Scenario A: Primary completes soft handoff to Secondary DURING observeCoordinator while returning stale Primary hard_exhausted
      const planeA = openRunControlPlane({
        runId: "run-wd-race-a",
        stateRoot,
        now: () => "2026-12-05T11:00:00.000Z",
      });
      ensureRunStateDirs(planeA.inspect.paths);
      planeA.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });

      let spawnCallsA = 0;
      let notifyCallsA = 0;
      const seenPollsA: { readonly tier: string; readonly epoch: number }[] = [];

      const outcomeA = await runCoordinatorWatchdog({
        controlPlane: planeA,
        maxPolls: 4,
        secondaryHolderId: "coord-secondary",
        secondaryPaneId: "w1:p2",
        observeCoordinator: async ({ tier, leaseEpoch, pollNumber }) => {
          seenPollsA.push({ tier, epoch: leaseEpoch });
          if (pollNumber === 1) {
            // Primary finishes soft handoff to Secondary while being observed
            await executeCoordinatorSoftHandoff({
              controlPlane: planeA,
              expectedCurrentEpoch: 1,
              nextHolderId: "coord-secondary",
              nextPaneId: "w1:p2",
              reason: "proactive soft handoff",
              progressSummary: "handed off cleanly",
              nextSteps: ["finish run"],
              artifactPointers: [],
              spawnSecondaryCoordinator: () => ({
                agentId: "sec-soft",
                fullName: "coord-secondary",
                paneId: "w1:p2",
                creatorPaneId: "w1:p0",
              }),
            });
            // Stale Primary failure observation arrives after epoch/tier already changed!
            return {
              cli: "codex",
              state: "blocked",
              paneOutput: "",
              cliStderr: "Error: insufficient_quota",
              elapsedSinceLastProgressMs: 1_000,
              turnTimeoutMs: 30_000,
            };
          }
          // Poll 2 observes the healthy Secondary and completes cleanly
          assert.equal(tier, "secondary");
          assert.equal(leaseEpoch, 2);
          planeA.lease(2, "coord-secondary").finish({ status: "completed" });
          return {
            cli: "agy",
            state: "done",
            paneOutput: "All tickets merged",
            elapsedSinceLastProgressMs: 50,
            turnTimeoutMs: 30_000,
          };
        },
        spawnSecondaryCoordinator: () => {
          spawnCallsA += 1;
          return { ok: true };
        },
        notifier: makeCallbackNotifier(() => {
          notifyCallsA += 1;
        }),
      });

      if (outcomeA.status !== "run_finished") {
        throw new Error(`Expected run_finished, got ${outcomeA.status}`);
      }
      assert.equal(outcomeA.finalRunStatus, "completed");
      assert.equal(outcomeA.leaseEpoch, 2);
      assert.equal(outcomeA.pollsExecuted, 2);
      assert.equal(outcomeA.notificationsSent, 0);
      assert.equal(spawnCallsA, 0);
      assert.equal(notifyCallsA, 0);
      assert.deepEqual(seenPollsA, [
        { tier: "primary", epoch: 1 },
        { tier: "secondary", epoch: 2 },
      ]);

      // Scenario B: Epoch bumped with same tier during observeCoordinator discards stale observation
      const planeB = openRunControlPlane({
        runId: "run-wd-race-b",
        stateRoot,
        now: () => "2026-12-05T11:05:00.000Z",
      });
      ensureRunStateDirs(planeB.inspect.paths);
      planeB.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

      let spawnCallsB = 0;
      const outcomeB = await runCoordinatorWatchdog({
        controlPlane: planeB,
        maxPolls: 3,
        secondaryHolderId: "coord-secondary",
        observeCoordinator: ({ pollNumber }) => {
          if (pollNumber === 1) {
            planeB.lifecycle.bumpLeaseEpoch({
              nextHolderId: "coord-primary-restarted",
              tier: "primary",
              expectedCurrentEpoch: 1,
            });
            return {
              cli: "codex",
              state: "blocked",
              paneOutput: "",
              cliStderr: "Error: insufficient_quota",
              elapsedSinceLastProgressMs: 1_000,
              turnTimeoutMs: 30_000,
            };
          }
          planeB.lease(2, "coord-primary-restarted").finish({ status: "completed" });
          return {
            cli: "codex",
            state: "done",
            paneOutput: "ok",
            elapsedSinceLastProgressMs: 10,
            turnTimeoutMs: 30_000,
          };
        },
        spawnSecondaryCoordinator: () => {
          spawnCallsB += 1;
          return { ok: true };
        },
        notifier: makeCallbackNotifier(() => {}),
      });
      assert.equal(outcomeB.status, "run_finished");
      assert.equal(spawnCallsB, 0);

      // Scenario C: Tier changed in-place during observeCoordinator discards stale observation
      const planeC = openRunControlPlane({
        runId: "run-wd-race-c",
        stateRoot,
        now: () => "2026-12-05T11:06:00.000Z",
      });
      ensureRunStateDirs(planeC.inspect.paths);
      planeC.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

      let notifyCallsC = 0;
      const outcomeC = await runCoordinatorWatchdog({
        controlPlane: planeC,
        maxPolls: 3,
        secondaryHolderId: "coord-secondary",
        observeCoordinator: ({ pollNumber }) => {
          if (pollNumber === 1) {
            const current = planeC.inspect.checkpoint();
            writeFileSync(
              planeC.inspect.paths.checkpointFile,
              JSON.stringify({
                ...current,
                coordinator: { ...current.coordinator, tier: "secondary" },
              }),
              "utf8",
            );
            return {
              cli: "codex",
              state: "blocked",
              paneOutput: "",
              cliStderr: "Error: insufficient_quota",
              elapsedSinceLastProgressMs: 1_000,
              turnTimeoutMs: 30_000,
            };
          }
          planeC.lease(1, "coord-primary").finish({ status: "completed" });
          return {
            cli: "agy",
            state: "done",
            paneOutput: "ok",
            elapsedSinceLastProgressMs: 10,
            turnTimeoutMs: 30_000,
          };
        },
        spawnSecondaryCoordinator: () => ({ ok: true }),
        notifier: makeCallbackNotifier(() => {
          notifyCallsC += 1;
        }),
      });
      assert.equal(outcomeC.status, "run_finished");
      assert.equal(notifyCallsC, 0);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("persists watchdog.notificationSent ONLY after notify succeeds and skips duplicate notify when already sent (including legacy v1 metadata)", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-watchdog-notify-order-"));
    try {
      // 1) During notify(), checkpoint is paused but watchdog.notificationSent is NOT yet true; after notify() succeeds it IS true
      const planeOk = openRunControlPlane({
        runId: "run-wd-notify-ok",
        stateRoot,
        now: () => "2026-12-05T11:10:00.000Z",
      });
      ensureRunStateDirs(planeOk.inspect.paths);
      planeOk.lifecycle.init({ holderId: "coord-secondary", tier: "secondary" });

      let sentFlagDuringNotify: boolean | undefined;
      let statusDuringNotify: string | undefined;
      const okOutcome = await runCoordinatorWatchdog({
        controlPlane: planeOk,
        maxPolls: 3,
        secondaryHolderId: "coord-secondary",
        observeCoordinator: () => ({
          cli: "agy",
          state: "blocked",
          paneOutput: "[agy] error: model quota exhausted",
          elapsedSinceLastProgressMs: 1_000,
          turnTimeoutMs: 30_000,
        }),
        spawnSecondaryCoordinator: () => ({ ok: true }),
        notifier: makeCallbackNotifier(() => {
          const snap = planeOk.inspect.checkpoint();
          statusDuringNotify = snap.status;
          sentFlagDuringNotify = snap.watchdog?.notificationSent;
        }),
      });
      assert.equal(statusDuringNotify, "paused");
      assert.equal(sentFlagDuringNotify, false);
      assert.equal(okOutcome.status, "paused_both_tiers_exhausted");
      assert.equal(okOutcome.notificationsSent, 1);
      assert.equal(planeOk.inspect.checkpoint().watchdog?.notificationSent, true);
      assert.equal(
        planeOk.inspect.checkpoint().watchdog?.pauseReason,
        "secondary_coordinator_exhausted",
      );

      // 2) If notify() throws, checkpoint stays paused AND watchdog.notificationSent MUST NOT be persisted as true
      const planeFail = openRunControlPlane({
        runId: "run-wd-notify-fail",
        stateRoot,
        now: () => "2026-12-05T11:15:00.000Z",
      });
      ensureRunStateDirs(planeFail.inspect.paths);
      planeFail.lifecycle.init({ holderId: "coord-secondary", tier: "secondary" });

      await assert.rejects(
        () =>
          runCoordinatorWatchdog({
            controlPlane: planeFail,
            maxPolls: 3,
            secondaryHolderId: "coord-secondary",
            observeCoordinator: () => ({
              cli: "agy",
              state: "blocked",
              paneOutput: "[agy] error: model quota exhausted",
              elapsedSinceLastProgressMs: 1_000,
              turnTimeoutMs: 30_000,
            }),
            spawnSecondaryCoordinator: () => ({ ok: true }),
            notifier: makeCallbackNotifier(() => {
              throw new Error("herdr notification bus down");
            }),
          }),
        /herdr notification bus down/,
      );
      const afterFail = planeFail.inspect.checkpoint();
      assert.equal(afterFail.status, "paused");
      assert.equal(afterFail.watchdog?.notificationSent, false);

      // 3) Legacy v1 metadata.watchdogNotificationSent: true normalizes to watchdog.notificationSent: true and skips duplicate notify()
      const planeDup = openRunControlPlane({
        runId: "run-wd-notify-dup",
        stateRoot,
        now: () => "2026-12-05T11:20:00.000Z",
      });
      ensureRunStateDirs(planeDup.inspect.paths);
      const dupInit = planeDup.lifecycle.init({
        holderId: "coord-secondary",
        tier: "secondary",
        metadata: { watchdogNotificationSent: true },
      });
      assert.equal(dupInit.watchdog?.notificationSent, true);
      assert.equal("watchdogNotificationSent" in dupInit.metadata, false);

      let dupNotifyCalls = 0;
      const dupOutcome = await runCoordinatorWatchdog({
        controlPlane: planeDup,
        maxPolls: 3,
        secondaryHolderId: "coord-secondary",
        observeCoordinator: () => ({
          cli: "agy",
          state: "blocked",
          paneOutput: "[agy] error: model quota exhausted",
          elapsedSinceLastProgressMs: 1_000,
          turnTimeoutMs: 30_000,
        }),
        spawnSecondaryCoordinator: () => ({ ok: true }),
        notifier: makeCallbackNotifier(() => {
          dupNotifyCalls += 1;
        }),
      });
      assert.equal(dupNotifyCalls, 0);
      assert.equal(dupOutcome.status, "paused_both_tiers_exhausted");
      assert.equal(dupOutcome.notificationsSent, 0);
      const persistedDup = planeDup.inspect.checkpoint();
      assert.equal(persistedDup.status, "paused");
      assert.equal(persistedDup.watchdog?.notificationSent, true);
      assert.equal("watchdogNotificationSent" in persistedDup.metadata, false);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("persists spawned.paneId into checkpoint.coordinator.paneId when secondaryPaneId is omitted or updated by spawnSecondaryCoordinator", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-watchdog-spawn-pane-"));
    try {
      // 1) options.secondaryPaneId omitted, spawnSecondaryCoordinator returns paneId "w2:p99"
      const planeA = openRunControlPlane({
        runId: "run-wd-pane-a",
        stateRoot,
        now: () => "2026-12-05T12:30:00.000Z",
      });
      ensureRunStateDirs(planeA.inspect.paths);
      planeA.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });

      const observedA: { readonly tier: string; readonly paneId?: string }[] = [];
      let checkpointPaneOnPoll2: string | undefined;
      const outcomeA = await runCoordinatorWatchdog({
        controlPlane: planeA,
        maxPolls: 4,
        secondaryHolderId: "coord-secondary",
        observeCoordinator: ({ tier, paneId, leaseEpoch }) => {
          observedA.push({ tier, ...(paneId !== undefined ? { paneId } : {}) });
          if (tier === "primary") {
            return {
              cli: "codex",
              state: "blocked",
              paneOutput: "",
              cliStderr: "Error: insufficient_quota",
              elapsedSinceLastProgressMs: 1_000,
              turnTimeoutMs: 30_000,
            };
          }
          checkpointPaneOnPoll2 = planeA.inspect.checkpoint().coordinator.paneId;
          planeA.lease(leaseEpoch, "coord-secondary").finish({ status: "completed" });
          return {
            cli: "agy",
            state: "done",
            paneOutput: "completed",
            elapsedSinceLastProgressMs: 100,
            turnTimeoutMs: 30_000,
          };
        },
        spawnSecondaryCoordinator: ({ checkpoint }) => {
          assert.equal(checkpoint.coordinator.paneId, undefined);
          return { ok: true, paneId: "w2:p99" };
        },
        notifier: makeCallbackNotifier(() => {
          throw new Error("should not notify on healthy secondary completion");
        }),
      });

      assert.equal(outcomeA.status, "run_finished");
      assert.deepEqual(observedA, [
        { tier: "primary", paneId: "w1:p1" },
        { tier: "secondary", paneId: "w2:p99" },
      ]);
      assert.equal(checkpointPaneOnPoll2, "w2:p99");
      assert.equal(planeA.inspect.checkpoint().coordinator.paneId, "w2:p99");

      // 2) options.secondaryPaneId provided as stale/provisional "w1:p2", spawn returns real "w2:p100"
      const planeB = openRunControlPlane({
        runId: "run-wd-pane-b",
        stateRoot,
        now: () => "2026-12-05T12:35:00.000Z",
      });
      ensureRunStateDirs(planeB.inspect.paths);
      planeB.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });

      const observedPanesB: (string | undefined)[] = [];
      const outcomeB = await runCoordinatorWatchdog({
        controlPlane: planeB,
        maxPolls: 4,
        secondaryHolderId: "coord-secondary",
        secondaryPaneId: "w1:p2",
        observeCoordinator: ({ tier, paneId, leaseEpoch }) => {
          observedPanesB.push(paneId);
          if (tier === "primary") {
            return {
              cli: "codex",
              state: "blocked",
              paneOutput: "",
              cliStderr: "Error: insufficient_quota",
              elapsedSinceLastProgressMs: 1_000,
              turnTimeoutMs: 30_000,
            };
          }
          planeB.lease(leaseEpoch, "coord-secondary").finish({ status: "completed" });
          return {
            cli: "agy",
            state: "done",
            paneOutput: "completed",
            elapsedSinceLastProgressMs: 100,
            turnTimeoutMs: 30_000,
          };
        },
        spawnSecondaryCoordinator: () => ({ ok: true, paneId: "w2:p100" }),
        notifier: makeCallbackNotifier(() => {}),
      });

      assert.equal(outcomeB.status, "run_finished");
      assert.deepEqual(observedPanesB, ["w1:p1", "w2:p100"]);
      assert.equal(planeB.inspect.checkpoint().coordinator.paneId, "w2:p100");

      // 3) options.secondaryPaneId omitted and spawn omits paneId -> remains undefined cleanly
      const planeC = openRunControlPlane({
        runId: "run-wd-pane-c",
        stateRoot,
        now: () => "2026-12-05T12:40:00.000Z",
      });
      ensureRunStateDirs(planeC.inspect.paths);
      planeC.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
      });

      const observedPanesC: (string | undefined)[] = [];
      const outcomeC = await runCoordinatorWatchdog({
        controlPlane: planeC,
        maxPolls: 4,
        secondaryHolderId: "coord-secondary",
        observeCoordinator: ({ tier, paneId, leaseEpoch }) => {
          observedPanesC.push(paneId);
          if (tier === "primary") {
            return {
              cli: "codex",
              state: "blocked",
              paneOutput: "",
              cliStderr: "Error: insufficient_quota",
              elapsedSinceLastProgressMs: 1_000,
              turnTimeoutMs: 30_000,
            };
          }
          planeC.lease(leaseEpoch, "coord-secondary").finish({ status: "completed" });
          return {
            cli: "agy",
            state: "done",
            paneOutput: "completed",
            elapsedSinceLastProgressMs: 100,
            turnTimeoutMs: 30_000,
          };
        },
        spawnSecondaryCoordinator: () => ({ ok: true }),
        notifier: makeCallbackNotifier(() => {}),
      });

      assert.equal(outcomeC.status, "run_finished");
      assert.deepEqual(observedPanesC, [undefined, undefined]);
      assert.equal(planeC.inspect.checkpoint().coordinator.paneId, undefined);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("redacts secrets and local paths across all reclaimed subagent strategies and in-flight intent kinds in Coordinator takeover handoff", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-watchdog-redact-"));
    try {
      const controlPlane = openRunControlPlane({
        runId: "run-wd-redact",
        stateRoot,
        now: () => "2026-12-05T07:00:00.000Z",
      });
      ensureRunStateDirs(controlPlane.inspect.paths);
      controlPlane.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });

      const lease = controlPlane.lease(1, "coord-primary");
      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: {
              kind: "create_issue",
              specId: "spec-1",
              ticketKey: "T-1",
              title: "Fix GH_TOKEN=ghp_SecretIssue12345",
            },
            executeRemote: () => {
              throw new Error("simulated crash before commit");
            },
          }),
        /simulated crash before commit/,
      );
      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: {
              kind: "create_pr",
              ticketId: "T-2",
              headBranch: "feat/Users/alice/secret",
              headSha: "1111111111111111111111111111111111111111",
              baseBranch: "main",
            },
            executeRemote: () => {
              throw new Error("simulated crash before commit");
            },
          }),
        /simulated crash before commit/,
      );
      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: {
              kind: "merge_pr",
              ticketId: "T-3",
              prNumber: 77,
              matchHeadCommit: "2222222222222222222222222222222222222222",
              baseBranch: "main",
              expectedBaseSha: "3333333333333333333333333333333333333333",
            },
            executeRemote: () => {
              throw new Error("simulated crash before commit");
            },
          }),
        /simulated crash before commit/,
      );

      const { transport: redactTransport, control: redactControl } =
        createInMemoryTransport({ callerPaneId: "w1:p1" });
      redactControl.setDismissBehavior(({ fullName }) =>
        fullName === "impl-1"
          ? { ok: true }
          : {
              ok: false,
              timedOut: false,
              message: "dismiss failed with sk-secretKey123456",
            },
      );
      redactControl.setPaneCloseBehavior((paneId) =>
        paneId === "w1:p11"
          ? { ok: true }
          : {
              ok: false,
              timedOut: false,
              message: "pane close failed at /Users/alice/pane",
            },
      );

      let capturedHandoff: CoordinatorHardTakeoverHandoffPackage | undefined;
      const outcome = await runCoordinatorWatchdog({
        controlPlane,
        maxPolls: 4,
        secondaryHolderId: "coord-secondary",
        secondaryPaneId: "w1:p2",
        observeCoordinator: ({ tier, leaseEpoch }) => {
          if (tier === "primary") {
            return {
              cli: "codex",
              state: "blocked",
              paneOutput: "",
              cliStderr: "Error: insufficient_quota",
              elapsedSinceLastProgressMs: 1_000,
              turnTimeoutMs: 30_000,
            };
          }
          controlPlane.lease(leaseEpoch, "coord-secondary").finish({
            status: "completed",
          });
          return {
            cli: "agy",
            state: "done",
            paneOutput: "completed",
            elapsedSinceLastProgressMs: 100,
            turnTimeoutMs: 30_000,
          };
        },
        listActiveSubagents: () => [
          {
            fullName: "impl-1",
            paneId: "w1:p10",
            workspaceDir: "/Users/alice/wt-1",
            ticketId: "T-1",
          },
          {
            fullName: "impl-2",
            paneId: "w1:p11",
            workspaceDir: "/Users/alice/wt-2",
            ticketId: "T-2",
          },
          {
            fullName: "impl-3",
            paneId: "w1:p12",
            workspaceDir: "/Users/alice/wt-3",
            ticketId: "T-3",
          },
          {
            fullName: "impl-4",
            paneId: "w1:p13",
            workspaceDir: "/Users/alice/wt-4",
            ticketId: "T-4",
          },
        ],
        reclaimPort: redactTransport,
        isolateAndAllocateWorktree: ({ fullName }) =>
          fullName === "impl-3"
            ? {
                ok: true,
                newWorkspaceDir: "/Users/alice/wt-3-isolated",
              }
            : {
                ok: false,
                reason: "disk full at /Users/alice/disk",
              },
        spawnSecondaryCoordinator: ({ handoff }) => {
          capturedHandoff = handoff;
          return { ok: true, paneId: "w1:p2" };
        },
        notifier: redactTransport,
      });

      assert.equal(outcome.status, "run_finished");
      assert.ok(capturedHandoff !== undefined);
      assert.equal(capturedHandoff.mode, "hard_takeover");
      assert.equal(capturedHandoff.takeoverScope, "coordinator");
      assert.equal(capturedHandoff.inFlightIntents.length, 3);
      assert.deepEqual(
        capturedHandoff.reclaimedSubagents.map((r) => r.strategy),
        [
          "patmat_dismiss",
          "pane_close_fallback",
          "worktree_isolation_fallback",
          "failed",
        ],
      );
      const serialized = JSON.stringify(capturedHandoff);
      assert.equal(serialized.includes("ghp_SecretIssue12345"), false);
      assert.equal(serialized.includes("sk-secretKey123456"), false);
      assert.equal(serialized.includes("/Users/alice"), false);
      assert.ok(serialized.includes("[REDACTED:ENV]"));
      assert.ok(serialized.includes("[REDACTED:API_KEY]"));
      assert.ok(serialized.includes("[REDACTED:PATH]"));
      const redactedPrompt = formatHandoffPrompt(capturedHandoff);
      assert.equal(redactedPrompt.includes("ghp_SecretIssue12345"), false);
      assert.equal(redactedPrompt.includes("sk-secretKey123456"), false);
      assert.equal(redactedPrompt.includes("/Users/alice"), false);
      for (const prefix of [
        "Artifacts: ",
        "ReclaimedSubagents: ",
        "InFlightIntents: ",
      ]) {
        const line = redactedPrompt
          .split("\n")
          .find((entry) => entry.startsWith(prefix));
        assert.ok(line !== undefined, `Missing ${prefix} line`);
        assert.doesNotThrow(() => JSON.parse(line.slice(prefix.length)));
      }
      // Regression: unredacted KEY=secret inside reclaimedSubagents & artifactPointers preserves valid JSON after redaction
      const rawCoordPrompt = formatHandoffPrompt({
        ...capturedHandoff,
        artifactPointers: [
          {
            kind: "evidence",
            label: "API_KEY=sk-CoordArtifact123456",
            ref: "/Users/alice/artifact.log",
          },
        ],
        reclaimedSubagents: [
          {
            isolated: false,
            strategy: "failed",
            fullName: "impl-raw",
            reason: "GH_TOKEN=ghp_ReclaimSecret123456",
            patmatError: "API_KEY=sk-PatmatSecret123456",
          },
        ],
      });
      const rawArtifactsLine = rawCoordPrompt
        .split("\n")
        .find((entry) => entry.startsWith("Artifacts: "));
      const rawReclaimedLine = rawCoordPrompt
        .split("\n")
        .find((entry) => entry.startsWith("ReclaimedSubagents: "));
      assert.ok(rawArtifactsLine !== undefined);
      assert.ok(rawReclaimedLine !== undefined);
      assert.deepEqual(JSON.parse(rawArtifactsLine.slice("Artifacts: ".length)), [
        {
          kind: "evidence",
          label: "API_KEY=[REDACTED:ENV]",
          ref: "[REDACTED:PATH]",
        },
      ]);
      assert.deepEqual(
        JSON.parse(rawReclaimedLine.slice("ReclaimedSubagents: ".length)),
        [
          {
            isolated: false,
            strategy: "failed",
            fullName: "impl-raw",
            reason: "GH_TOKEN=[REDACTED:ENV]",
            patmatError: "API_KEY=[REDACTED:ENV]",
          },
        ],
      );
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("discovers orphaned subagents via bus.roster() fallback while excluding Coordinator, other-parent, and malformed entries and degrading cleanly on roster failure", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-wd-bus-roster-"));
    try {
      const runTakeoverWithBus = async (
        runId: string,
        bus: BusQueryPort,
        secondaryPaneId: string,
        reclaimPort: HerdrPatmatTransport,
      ): Promise<CoordinatorHardTakeoverHandoffPackage> => {
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-06T08:40:00.000Z",
        });
        ensureRunStateDirs(controlPlane.inspect.paths);
        controlPlane.lifecycle.init({
          holderId: "coord-primary",
          tier: "primary",
          paneId: "w1:p1",
        });
        let capturedHandoff: CoordinatorHardTakeoverHandoffPackage | undefined;
        const outcome = await runCoordinatorWatchdog({
          controlPlane,
          maxPolls: 4,
          secondaryHolderId: "coord-secondary",
          secondaryPaneId,
          observeCoordinator: ({ tier, leaseEpoch }) => {
            if (tier === "primary") {
              return {
                cli: "codex",
                state: "blocked",
                paneOutput: "",
                cliStderr: "Error: insufficient_quota",
                elapsedSinceLastProgressMs: 1_000,
                turnTimeoutMs: 30_000,
              };
            }
            controlPlane.lease(leaseEpoch, "coord-secondary").finish({
              status: "completed",
            });
            return {
              cli: "agy",
              state: "done",
              paneOutput: "completed",
              elapsedSinceLastProgressMs: 100,
              turnTimeoutMs: 30_000,
            };
          },
          bus,
          reclaimPort,
          spawnSecondaryCoordinator: ({ handoff }) => {
            capturedHandoff = handoff;
            return { ok: true, paneId: secondaryPaneId };
          },
          notifier: reclaimPort,
        });
        assert.equal(outcome.status, "run_finished");
        assert.ok(capturedHandoff !== undefined);
        return capturedHandoff;
      };

      const { transport, control } = createInMemoryTransport({
        callerPaneId: "w1:p1",
      });
      const spawnAgent = async (
        req: SpawnAgentRequest,
      ): Promise<AgentHandle> => {
        const res = await transport.spawn(req);
        if (!res.ok) {
          throw new Error(res.message);
        }
        return res.session.handle;
      };

      await spawnAgent({
        cli: "claude",
        model: "claude-opus-4-6",
        name: "coord-role",
        fullName: "coord-role",
        role: "Coordinator",
        cwd: "/tmp/wt-coord-role",
        creatorPaneId: "w1:p1",
      });
      const secondaryHandle = await spawnAgent({
        cli: "agy",
        model: "gemini-2.5-pro",
        name: "coord-sec",
        fullName: "coord-sec",
        role: "Reviewer",
        cwd: "/tmp/wt-coord-sec",
        creatorPaneId: "w1:p1",
      });
      await spawnAgent({
        cli: "codex",
        model: "gpt-5.4",
        name: "other-parent-sub",
        fullName: "other-parent-sub",
        role: "Implementer",
        cwd: "/tmp/wt-other-parent",
        creatorPaneId: "w9:p9",
      });
      await spawnAgent({
        cli: "codex",
        model: "gpt-5.4",
        name: "sub-path-a",
        fullName: "sub-path-a",
        role: "Implementer",
        cwd: "/tmp/wt-path-a",
        creatorPaneId: "w1:p1",
      });
      await spawnAgent({
        cli: "claude",
        model: "claude-opus-4-6",
        name: "sub-path-b",
        fullName: "sub-path-b",
        role: "Reviewer",
        cwd: "/tmp/wt-path-b",
        env: { unset: ["GH_TOKEN"] },
      });

      const syntheticEntries: readonly RosterEntry[] = [
        {
          name: "no-pane-entry",
          fullName: "no-pane-entry",
          role: "Implementer",
          agentStatus: "idle",
        },
        {
          name: "primary-pane-entry",
          fullName: "primary-pane-entry",
          paneId: "w1:p1",
          role: "Implementer",
          agentStatus: "idle",
        },
        {
          name: "token-coord-entry",
          fullName: "token-coord-entry",
          paneId: "w1:p88",
          tokens: { role: "Coordinator", parent: "w1:p1" },
          agentStatus: "idle",
        },
        {
          name: "path-b-no-cwd",
          fullName: "path-b-no-cwd",
          paneId: "w1:p99",
          role: "Verifier",
          agentStatus: "idle",
        },
      ];
      const rosterBus: BusQueryPort = {
        ...transport,
        roster: async () => {
          const base = await transport.roster();
          if (!base.ok) {
            return base;
          }
          return { ok: true, entries: [...base.entries, ...syntheticEntries] };
        },
      };

      const reclaimPort: HerdrPatmatTransport = {
        ...transport,
        reclaim: (req) =>
          req.fullName === "path-b-no-cwd"
            ? Promise.resolve({ ok: true, method: "patmat_dismiss" })
            : transport.reclaim(req),
      };

      const handoff = await runTakeoverWithBus(
        "run-wd-bus-ok",
        rosterBus,
        secondaryHandle.paneId,
        reclaimPort,
      );
      assert.deepEqual(
        handoff.reclaimedSubagents.map((r) => r.fullName),
        ["sub-path-a", "sub-path-b", "path-b-no-cwd"],
      );
      assert.ok(handoff.reclaimedSubagents.every((r) => r.isolated));
      const pathAReclaim = handoff.reclaimedSubagents.find(
        (r) => r.fullName === "sub-path-a",
      );
      const pathBReclaim = handoff.reclaimedSubagents.find(
        (r) => r.fullName === "sub-path-b",
      );
      const noCwdReclaim = handoff.reclaimedSubagents.find(
        (r) => r.fullName === "path-b-no-cwd",
      );
      assert.equal(
        pathAReclaim?.isolated ? pathAReclaim.workspaceDir : undefined,
        "/tmp/wt-path-a",
      );
      assert.equal(
        pathBReclaim?.isolated ? pathBReclaim.workspaceDir : undefined,
        "/tmp/wt-path-b",
      );
      assert.equal(
        noCwdReclaim?.isolated ? noCwdReclaim.workspaceDir : undefined,
        "(unknown-cwd)",
      );
      assert.deepEqual(
        control.getRoster().map((entry) => entry.name),
        ["coord-role", "coord-sec", "other-parent-sub"],
      );

      const failingBus: BusQueryPort = {
        ...transport,
        roster: async () => ({
          ok: false,
          timedOut: false,
          message: "patmat roster command failed",
        }),
      };
      const failedRosterHandoff = await runTakeoverWithBus(
        "run-wd-bus-fail",
        failingBus,
        secondaryHandle.paneId,
        transport,
      );
      assert.deepEqual(failedRosterHandoff.reclaimedSubagents, []);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});


