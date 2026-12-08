import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { LiveCommandResult } from "../src/adapters/live/runner.ts";
import {
  DEFAULT_RED_LINE_POLICY,
  resolveTierCliArgs,
} from "../src/config/config.ts";
import {
  type CompletionReadinessContext,
  createRoleDispatcher,
  DispatchValidationError,
} from "../src/dispatch/role-dispatch.ts";
import {
  GITHUB_WRITE_TOKEN_ENV_VARS,
  type LinearModeConfig,
} from "../src/domain/types.ts";
import { createSoftHandoff } from "../src/resilience/handoff.ts";
import { createRunBudgetState } from "../src/state/budget.ts";
import { openRunControlPlane } from "../src/state/checkpoint.ts";
import { ensureRunStateDirs } from "../src/state/paths.ts";
import {
  createHerdrPatmatTransport,
  createInMemoryTransport,
  DEFAULT_IN_MEMORY_DAEMON_ENV,
} from "../src/transport/index.ts";

function makeBaseEnv(): Record<string, string | undefined> {
  return {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/test-home",
    GH_TOKEN: "ghp_secret_reviewer_token_12345",
    GITHUB_TOKEN: "github_pat_secret_reviewer_token_12345",
    GH_ENTERPRISE_TOKEN: "ghe_secret_token_12345",
    GITHUB_API_TOKEN: "gh_api_secret_token_12345",
  };
}

function makeDispatcherConfig(
  overrides: Partial<LinearModeConfig["roles"]> = {},
): LinearModeConfig {
  return {
    schemaVersion: 1,
    roles: {
      Coordinator: {
        primary: { cli: "claude", model: "claude-opus-4-6", afkArgs: "auto", reasoningBudget: "auto" },
        secondary: { cli: "codex", model: "gpt-5.4", afkArgs: "auto", reasoningBudget: "auto" },
      },
      Researcher: {
        primary: { cli: "gemini", model: "gemini-2.5-pro", afkArgs: "auto", reasoningBudget: "auto" },
        secondary: { cli: "grok", model: "grok-4", afkArgs: "auto", reasoningBudget: "auto" },
      },
      Implementer: {
        primary: {
          cli: "codex",
          model: "gpt-5.4",
          afkArgs: "auto",
          reasoningBudget: "high",
        },
        secondary: {
          cli: "claude",
          model: "claude-sonnet-4-6",
          afkArgs: "auto",
          reasoningBudget: "medium",
        },
      },
      Reviewer: [
        {
          seatId: "rev-codex",
          primary: {
            cli: "codex",
            model: "gpt-5.4",
            afkArgs: "auto",
            reasoningBudget: "high",
          },
          secondary: { cli: "grok", model: "grok-4", afkArgs: "auto", reasoningBudget: "auto" },
        },
      ],
      Verifier: [
        {
          seatId: "ver-gemini",
          primary: { cli: "gemini", model: "gemini-2.5-pro", afkArgs: "auto", reasoningBudget: "auto" },
          secondary: { cli: "claude", model: "claude-sonnet-4-6", afkArgs: "auto", reasoningBudget: "auto" },
        },
      ],
      ...overrides,
    },
    redLine: DEFAULT_RED_LINE_POLICY,
    modelAliases: { opus: "claude-opus-4-6" },
    cliDefaultModels: { codex: "gpt-5.4" },
  };
}

function makeControlPlane(
  runId: string,
  maxSpawns?: number,
): {
  readonly stateRoot: string;
  readonly controlPlane: ReturnType<typeof openRunControlPlane>;
  readonly cleanup: () => void;
} {
  const stateRoot = mkdtempSync(join(tmpdir(), "lm-role-dispatch-"));
  const controlPlane = openRunControlPlane({
    runId,
    stateRoot,
    now: () => "2026-12-06T10:00:00.000Z",
  });
  ensureRunStateDirs(controlPlane.inspect.paths);
  controlPlane.lifecycle.init({
    holderId: "coord-primary",
    tier: "primary",
    ...(maxSpawns !== undefined
      ? {
          budget: createRunBudgetState({
            limits: {
              maxRunWallClockMs: 600_000,
              maxRunSubagentSpawns: maxSpawns,
              maxTicketWallClockMs: 300_000,
              maxTicketSubagentSpawns: maxSpawns,
            },
            startedAtMs: 1_000,
          }),
        }
      : {}),
  });
  return {
    stateRoot,
    controlPlane,
    cleanup: () => rmSync(stateRoot, { recursive: true, force: true }),
  };
}

describe("Unified RoleDispatcher security & Herdr+patmat behavioral conformance", () => {
  it("enforces Reviewer read-only sandbox flags across CLIs, strips write tokens on non-Coordinators, and preserves Coordinator tokens", async () => {
    const cases = [
      {
        cli: "codex",
        model: "gpt-5.4",
        reasoningBudget: "high" as const,
        expectedArgs: [
          "-c",
          "model_reasoning_effort=high",
          "-a",
          "never",
          "-s",
          "read-only",
        ],
        forbidden: [
          "--full-auto",
          "--reasoning-effort",
          "workspace-write",
          "--dangerously-bypass-approvals-and-sandbox",
        ],
      },
      {
        cli: "claude",
        model: "opus",
        expectedModel: "claude-opus-4-6",
        reasoningBudget: "xhigh" as const,
        expectedArgs: ["--effort", "xhigh", "--permission-mode", "plan"],
        forbidden: ["--dangerously-skip-permissions"],
      },
      {
        cli: "gemini",
        model: "gemini-2.5-pro",
        reasoningBudget: "medium" as const,
        expectedArgs: ["--thinking-budget", "medium", "--sandbox", "read-only"],
        forbidden: ["--yolo"],
      },
      {
        cli: "agy",
        model: "gemini-2.5-pro",
        reasoningBudget: "low" as const,
        expectedArgs: ["--effort", "low", "--mode", "plan"],
        forbidden: [
          "--full-auto",
          "--yolo",
          "--dangerously-skip-permissions",
          "--sandbox",
        ],
      },
      {
        cli: "agy",
        model: "gemini-2.5-pro",
        reasoningBudget: "none" as const,
        expectedArgs: ["--mode", "plan"],
        forbidden: [
          "--effort",
          "none",
          "--full-auto",
          "--yolo",
          "--dangerously-skip-permissions",
          "--sandbox",
        ],
      },
      {
        cli: "grok",
        model: "grok-4",
        reasoningBudget: "auto" as const,
        expectedArgs: ["--non-interactive", "--sandbox", "read-only"],
        forbidden: ["--full-auto", "--yolo", "--dangerously-skip-permissions"],
      },
      {
        cli: "cursor",
        model: "cursor-fast",
        reasoningBudget: "auto" as const,
        expectedArgs: ["--non-interactive", "--mode", "read-only"],
        forbidden: ["--full-auto", "--yolo", "--dangerously-skip-permissions"],
      },
    ];

    const cp = makeControlPlane("run-sec-1");
    try {
      const observedPaneEnvs: {
        readonly seatId: string;
        readonly env: Readonly<Record<string, string | undefined>> | undefined;
      }[] = [];

      const { transport, control } = createInMemoryTransport({
        onSpawn: (ctx) => {
          observedPaneEnvs.push({
            seatId: ctx.handle.fullName,
            env: control.getPaneEnv(ctx.handle.paneId),
          });
        },
        agentHandler: (ctx) => {
          const tagMatch = /\[linear-mode[^\]]+\]/.exec(ctx.body);
          ctx.setState("working");
          if (tagMatch !== null) {
            ctx.setCard({ doing: `ACK ${tagMatch[0]}` });
          }
          ctx.setReply('{"verdict":"PASS"}');
          ctx.setState("done");
        },
      });

      const config = makeDispatcherConfig({
        Reviewer: cases.map((c, idx) => ({
          seatId: `rev-${idx}`,
          primary: {
            cli: c.cli,
            model: c.model,
            afkArgs: "auto",
            reasoningBudget: c.reasoningBudget,
          },
          secondary: { cli: "grok", model: "grok-4", afkArgs: "auto", reasoningBudget: "auto" },
        })),
      });

      const dispatcher = createRoleDispatcher({
        runId: "run-sec-1",
        config,
        controlPlane: cp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: { ackTimeoutMs: 100, completionTimeoutMs: 200 },
        transportContext: { env: { HERDR_ENV: "1" } },
        transport,
        creatorPaneId: "w1:p1",
      });

      assert.equal(dispatcher.mode, "herdr-patmat");
      assert.equal(dispatcher.capabilityMatrix.degraded, false);

      for (const [idx, testCase] of cases.entries()) {
        const res = await dispatcher.dispatchRole({
          ticketId: "ticket-7",
          role: "Reviewer",
          seatId: `rev-${idx}`,
          attempt: 1,
          cwd: "/tmp/wt/ticket-7",
          subject: "Review candidate",
          prompt: "Audit diff strictly read-only",
        });
        assert.equal(res.status, "completed");
        const spawned = control.getSpawnedRequests()[idx];
        assert.ok(spawned !== undefined);
        assert.equal(spawned.model, testCase.expectedModel ?? testCase.model);
        assert.deepEqual(spawned.args, testCase.expectedArgs);
        assert.deepEqual(spawned.env?.unset, [...GITHUB_WRITE_TOKEN_ENV_VARS]);
        for (const flag of testCase.forbidden) {
          assert.equal(
            (spawned.args ?? []).includes(flag),
            false,
            `Reviewer (${testCase.cli}) must never emit ${flag}`,
          );
        }
        assert.equal(observedPaneEnvs[idx]?.env?.GH_TOKEN, undefined);
        assert.equal(observedPaneEnvs[idx]?.env?.PATH, DEFAULT_IN_MEMORY_DAEMON_ENV.PATH);
      }

      // Non-Reviewer roles keep their normal AFK flags while still stripping write tokens
      const implRes = await dispatcher.dispatchRole({
        ticketId: "ticket-7",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/ticket-7",
        subject: "Implement slice",
        prompt: "Implement feature",
      });
      assert.equal(implRes.status, "completed");
      const implSpawn = control.getSpawnedRequests()[cases.length];
      assert.deepEqual(implSpawn?.args, [
        "-a",
        "never",
        "-s",
        "workspace-write",
        "-c",
        "model_reasoning_effort=high",
      ]);
      assert.equal(observedPaneEnvs[cases.length]?.env?.GH_TOKEN, undefined);

      // Coordinator preserves write tokens in pane env
      const coordRes = await dispatcher.dispatchRole({
        ticketId: "ticket-7",
        role: "Coordinator",
        seatId: "coord-1",
        attempt: 1,
        cwd: "/tmp/wt/ticket-7",
        subject: "Coordinate ticket",
        prompt: "Coordinate remaining work",
      });
      assert.equal(coordRes.status, "completed");
      const coordSpawn = control.getSpawnedRequests()[cases.length + 1];
      assert.deepEqual(coordSpawn?.env, {});
      assert.equal(
        observedPaneEnvs[cases.length + 1]?.env?.GH_TOKEN,
        DEFAULT_IN_MEMORY_DAEMON_ENV.GH_TOKEN,
      );
      assert.deepEqual(control.getOpenPanes(), []);
    } finally {
      cp.cleanup();
    }
  });

  it("strips unsafe explicit and inherited parent AFK flags on Reviewer while resolving T4 inherit-parent", async () => {
    const cp = makeControlPlane("run-sec-strip");
    try {
      const { transport, control } = createInMemoryTransport({
        agentHandler: (ctx) => {
          const tagMatch = /\[linear-mode[^\]]+\]/.exec(ctx.body);
          ctx.setState("working");
          if (tagMatch !== null) {
            ctx.setReply(`ACK ${tagMatch[0]}`);
          }
          ctx.setState("done");
        },
      });

      const config = makeDispatcherConfig({
        Reviewer: [
          {
            seatId: "rev-explicit-unsafe",
            primary: {
              cli: "codex",
              model: "gpt-5.4",
              reasoningBudget: "medium",
              afkArgs: [
                "--FULL-AUTO",
                "--dangerously-bypass-approvals-and-sandbox",
                "--dangerously-skip-permissions",
                "--allow-dangerously-skip-permissions",
                "--yolo",
                "-y",
                "--auto-approve",
                "--approve-all",
                "--auto-edit",
                "--approval-mode",
                "full-auto",
                "--ask-for-approval=never",
                "-a",
                "never",
                "--sandbox",
                "danger-full-access",
                "-s",
                "workspace-write",
                "--permission-mode",
                "bypassPermissions",
                "--mode=write",
                "--quiet",
              ],
            },
            secondary: { cli: "grok", model: "grok-4", afkArgs: "auto", reasoningBudget: "auto" },
          },
          {
            seatId: "rev-inherit-unsafe",
            primary: {
              cli: "claude",
              model: "claude-opus-4-6",
              afkArgs: "inherit-parent",
              reasoningBudget: "inherit-parent",
            },
            secondary: { cli: "grok", model: "grok-4", afkArgs: "auto", reasoningBudget: "auto" },
          },
        ],
      });

      const dispatcher = createRoleDispatcher({
        runId: "run-sec-strip",
        config,
        controlPlane: cp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: { ackTimeoutMs: 100, completionTimeoutMs: 200 },
        transportContext: { env: { HERDR_ENV: "1" } },
        parentSession: {
          cli: "claude",
          model: "claude-opus-4-6",
          afkArgs: [
            "--dangerously-skip-permissions",
            "--permission-mode=acceptEdits",
            "--non-interactive",
            "--approval-mode",
            "--verbose",
            "--sandbox",
          ],
          reasoningBudget: "high",
        },
        transport,
        creatorPaneId: "w1:p1",
      });

      const explicitRes = await dispatcher.dispatchRole({
        ticketId: "ticket-7",
        role: "Reviewer",
        seatId: "rev-explicit-unsafe",
        attempt: 1,
        cwd: "/tmp/wt/ticket-7",
        subject: "Review explicit",
        prompt: "Check diff",
      });
      assert.equal(explicitRes.status, "completed");
      assert.deepEqual(control.getSpawnedRequests()[0]?.args, [
        "--quiet",
        "-c",
        "model_reasoning_effort=medium",
        "-a",
        "never",
        "-s",
        "read-only",
      ]);

      const inheritRes = await dispatcher.dispatchRole({
        ticketId: "ticket-7",
        role: "Reviewer",
        seatId: "rev-inherit-unsafe",
        attempt: 1,
        cwd: "/tmp/wt/ticket-7",
        subject: "Review inherit",
        prompt: "Check diff",
      });
      assert.equal(inheritRes.status, "completed");
      assert.deepEqual(control.getSpawnedRequests()[1]?.args, [
        "--non-interactive",
        "--verbose",
        "--effort",
        "high",
        "--permission-mode",
        "plan",
      ]);
    } finally {
      cp.cleanup();
    }
  });

  it("supports readOnlySandbox option in resolveTierCliArgs while preserving non-Reviewer AFK flags", () => {
    assert.deepEqual(
      resolveTierCliArgs(
        { cli: "codex", afkArgs: "auto", reasoningBudget: "high" },
        { readOnlySandbox: true },
      ),
      ["-c", "model_reasoning_effort=high"],
    );
    assert.deepEqual(
      resolveTierCliArgs(
        { cli: "gemini", afkArgs: "auto", reasoningBudget: "low" },
        { readOnlySandbox: true },
      ),
      ["--thinking-budget", "low"],
    );
    assert.deepEqual(
      resolveTierCliArgs(
        { cli: "claude", afkArgs: "inherit-parent" },
        {
          parentAfkArgs: ["--dangerously-skip-permissions", "--quiet"],
          readOnlySandbox: true,
        },
      ),
      ["--quiet"],
    );
    assert.deepEqual(
      resolveTierCliArgs({ cli: "codex", afkArgs: "auto", reasoningBudget: "high" }),
      [
        "-a",
        "never",
        "-s",
        "workspace-write",
        "-c",
        "model_reasoning_effort=high",
      ],
    );
    assert.deepEqual(
      resolveTierCliArgs({ cli: "gemini", afkArgs: "auto" }),
      ["--yolo"],
    );
    assert.deepEqual(
      resolveTierCliArgs(
        { cli: "agy", afkArgs: "auto", reasoningBudget: "low" },
        { readOnlySandbox: true },
      ),
      ["--effort", "low"],
    );
    assert.deepEqual(
      resolveTierCliArgs(
        { cli: "agy", afkArgs: "auto", reasoningBudget: "none" },
        { readOnlySandbox: true },
      ),
      [],
    );
    assert.deepEqual(
      resolveTierCliArgs({ cli: "agy", afkArgs: "auto", reasoningBudget: "none" }),
      ["--dangerously-skip-permissions"],
    );
    assert.deepEqual(
      resolveTierCliArgs({ cli: "agy", afkArgs: "auto", reasoningBudget: "high" }),
      ["--dangerously-skip-permissions", "--effort", "high"],
    );
  });

  it("verifies task-tag ACK, records techRetries on failures, enforces T1 lease/budget fences, and executes T7 health-gated Primary->Secondary handoff", async () => {
    const cp = makeControlPlane("run-fb-dispatch", 4);
    try {
      let attemptMode: "unacked" | "quota" | "ok" = "unacked";
      const { transport, control } = createInMemoryTransport({
        agentHandler: (ctx) => {
          if (attemptMode === "unacked") {
            ctx.setState("working");
            ctx.setCard({ doing: "working without tag" });
            return;
          }
          const tagMatch = /\[linear-mode[^\]]+\]/.exec(ctx.body);
          ctx.setState("working");
          if (tagMatch !== null) {
            ctx.setCard({ doing: `ACK ${tagMatch[0]}` });
          }
          if (attemptMode === "quota" && ctx.request.cli === "codex") {
            ctx.setReply("Error: insufficient_quota (usage_limit_reached)");
            ctx.setState("blocked");
            return;
          }
          ctx.setReply('{"ok":true,"tier":"secondary"}');
          ctx.setState("done");
        },
      });

      const dispatcher = createRoleDispatcher({
        runId: "run-fb-dispatch",
        config: makeDispatcherConfig(),
        controlPlane: cp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: { ackTimeoutMs: 25, completionTimeoutMs: 100 },
        transportContext: { env: { HERDR_ENV: "1" } },
        transport,
        creatorPaneId: "w1:p1",
        nowMs: () => 2_000,
        observeSubagentHealth: (ctx) => {
          if (ctx.reason.includes("insufficient_quota")) {
            return {
              cli: ctx.tier.cli,
              state: "blocked",
              paneOutput: ctx.reason,
              cliStderr: "insufficient_quota",
              exitCode: 1,
              elapsedSinceLastProgressMs: 10,
              turnTimeoutMs: 100,
            };
          }
          return undefined;
        },
        tierFallback: {
          buildMode: (trigger) => ({
            track: "soft",
            handoff: createSoftHandoff({
              runId: "run-fb-dispatch",
              role: trigger.role,
              ticketId: "t-1",
              fromTier: "primary",
              toTier: "secondary",
              reason:
                trigger.health?.status === "hard_exhausted"
                  ? trigger.health.message
                  : trigger.reason,
              progressSummary: "Handing off to secondary tier",
              nextSteps: ["Complete implementation"],
              artifactPointers: [],
              resumeTarget: { kind: "workspace", workspaceRef: trigger.cwd },
              createdAt: "2026-12-06T10:00:00.000Z",
            }),
          }),
        },
      });

      // Missing panel seat fails before spawning without recording techRetry
      const missingSeat = await dispatcher.dispatchRole({
        ticketId: "t-1",
        role: "Reviewer",
        seatId: "nonexistent-seat",
        attempt: 1,
        cwd: "/tmp/wt/t-1",
        subject: "Review",
        prompt: "Review",
      });
      assert.equal(missingSeat.status, "failed");
      if (missingSeat.status === "failed") {
        assert.equal(missingSeat.code, "missing_panel_seat");
        assert.equal(missingSeat.techRetryRecorded, false);
      }

      // Unacked dispatch fails and records techRetries in checkpoint
      const unacked = await dispatcher.dispatchRole({
        ticketId: "t-1",
        role: "Verifier",
        seatId: "ver-gemini",
        attempt: 1,
        cwd: "/tmp/wt/t-1",
        subject: "Verify",
        prompt: "Run tests",
      });
      assert.equal(unacked.status, "failed");
      if (unacked.status === "failed") {
        assert.equal(unacked.code, "delivery_unacked");
        assert.equal(unacked.techRetryRecorded, true);
      }
      assert.equal(
        cp.controlPlane.inspect.checkpoint().budget?.tickets["t-1"]?.techRetries,
        1,
      );

      // Hard quota exhaustion triggers capability-gated Primary -> Secondary handoff
      attemptMode = "quota";
      const handedOff = await dispatcher.dispatchRole({
        ticketId: "t-1",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-1",
        subject: "Implement",
        prompt: "Build slice",
      });
      assert.equal(handedOff.status, "completed");
      if (handedOff.status === "completed") {
        assert.equal(handedOff.mode, "herdr-patmat");
        assert.equal(handedOff.tierUsed, "secondary");
        assert.equal(handedOff.downgraded, true);
        assert.equal(handedOff.fallbackMode, "soft");
        assert.equal(handedOff.replyBody, '{"ok":true,"tier":"secondary"}');
      }
      assert.equal(dispatcher.getActiveTier("Implementer", "impl-1"), "secondary");
      const seats = dispatcher.resolveRequiredSeats();
      assert.equal(seats.find((s) => s.role === "Reviewer")?.cli, "codex");
      assert.equal(
        control.getMessages().some((m) =>
          m.body.includes("[linear-mode run=run-fb-dispatch ticket=t-1 attempt=1 seat=impl-1]"),
        ),
        true,
      );

      // Subsequent dispatches exhaust budget -> budget_exhausted, and pause -> lease_inactive
      attemptMode = "ok";
      const overBudget1 = await dispatcher.dispatchRole({
        ticketId: "t-1",
        role: "Verifier",
        seatId: "ver-gemini",
        attempt: 2,
        cwd: "/tmp/wt/t-1",
        subject: "Verify",
        prompt: "Run",
      });
      assert.equal(overBudget1.status, "completed");

      const budgetHit = await dispatcher.dispatchRole({
        ticketId: "t-1",
        role: "Verifier",
        seatId: "ver-gemini",
        attempt: 3,
        cwd: "/tmp/wt/t-1",
        subject: "Verify",
        prompt: "Run",
      });
      assert.equal(budgetHit.status, "budget_exhausted");

      const paused = await dispatcher.dispatchRole({
        ticketId: "t-1",
        role: "Verifier",
        seatId: "ver-gemini",
        attempt: 4,
        cwd: "/tmp/wt/t-1",
        subject: "Verify",
        prompt: "Run",
      });
      assert.equal(paused.status, "lease_inactive");
      if (paused.status === "lease_inactive") {
        assert.equal(paused.code, "run_paused");
      }

      // Validation errors at dispatcher boundary
      assert.throws(
        () =>
          createRoleDispatcher({
            runId: "run-missing-pane",
            config: makeDispatcherConfig(),
            controlPlane: cp.controlPlane,
            expectedEpoch: 1,
            baseEnv: {},
            timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 100 },
            transportContext: { env: { HERDR_ENV: "1" } },
            transport,
            creatorPaneId: " ",
          }),
        DispatchValidationError,
      );
      assert.throws(
        () =>
          createRoleDispatcher({
            runId: "run-bad-force",
            config: makeDispatcherConfig(),
            controlPlane: cp.controlPlane,
            expectedEpoch: 1,
            baseEnv: {},
            timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 100 },
            transportContext: { env: {}, forcedMode: "herdr-patmat" },
            transport,
            creatorPaneId: "w1:p1",
          }),
        DispatchValidationError,
      );

      // Invalid timeouts return failed(invalid_timeout) without spawning
      const freshCp = makeControlPlane("run-bad-timeout");
      try {
        const beforeSpawns = control.getSpawnedRequests().length;
        const badTimeoutOutcome = await createRoleDispatcher({
          runId: "run-bad-timeout",
          config: makeDispatcherConfig(),
          controlPlane: freshCp.controlPlane,
          expectedEpoch: 1,
          baseEnv: {},
          timeouts: { ackTimeoutMs: 0, completionTimeoutMs: 100 },
          transportContext: { env: { HERDR_ENV: "1" } },
          transport,
          creatorPaneId: "w1:p1",
        }).dispatchRole({
          ticketId: "t-1",
          role: "Implementer",
          seatId: "impl-1",
          attempt: 1,
          cwd: "/tmp/wt",
          subject: "x",
          prompt: "y",
        });
        assert.equal(badTimeoutOutcome.status, "failed");
        if (badTimeoutOutcome.status === "failed") {
          assert.equal(badTimeoutOutcome.code, "invalid_timeout");
        }
        assert.equal(control.getSpawnedRequests().length, beforeSpawns);
      } finally {
        freshCp.cleanup();
      }
    } finally {
      cp.cleanup();
    }
  });

  it("maps fallback budget_exceeded and run_not_running (paused/completed) outcomes cleanly inside dispatchRole", async () => {
    async function runFallbackFailureCase(
      runId: string,
      maxSpawns: number,
      onBuildMode?: (cp: ReturnType<typeof makeControlPlane>["controlPlane"]) => void,
    ) {
      const cp = makeControlPlane(runId, maxSpawns);
      try {
        const { transport } = createInMemoryTransport({
          agentHandler: (ctx) => {
            const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
            ctx.setState("working");
            ctx.setCard({ doing: `ACK ${tag}` });
            ctx.setReply("Error: insufficient_quota (usage_limit_reached)");
            ctx.setState("blocked");
          },
        });
        const dispatcher = createRoleDispatcher({
          runId,
          config: makeDispatcherConfig(),
          controlPlane: cp.controlPlane,
          expectedEpoch: 1,
          baseEnv: makeBaseEnv(),
          timeouts: { ackTimeoutMs: 25, completionTimeoutMs: 100 },
          transportContext: { env: { HERDR_ENV: "1" } },
          transport,
          creatorPaneId: "w1:p1",
          nowMs: () => 2_000,
          tierFallback: {
            shouldFallback: () => true,
            buildMode: (trigger) => {
              onBuildMode?.(cp.controlPlane);
              return {
                track: "soft",
                handoff: createSoftHandoff({
                  runId,
                  role: trigger.role,
                  ticketId: "t-fb",
                  fromTier: "primary",
                  toTier: "secondary",
                  reason: trigger.reason,
                  progressSummary: "Handing off",
                  nextSteps: ["Finish"],
                  artifactPointers: [],
                  resumeTarget: { kind: "workspace", workspaceRef: trigger.cwd },
                  createdAt: "2026-12-06T10:00:00.000Z",
                }),
              };
            },
          },
        });
        return await dispatcher.dispatchRole({
          ticketId: "t-fb",
          role: "Implementer",
          seatId: "impl-1",
          attempt: 1,
          cwd: "/tmp/wt/t-fb",
          subject: "Impl",
          prompt: "Build",
        });
      } finally {
        cp.cleanup();
      }
    }

    const budgetFallback = await runFallbackFailureCase("run-fb-budget", 1);
    assert.equal(budgetFallback.status, "budget_exhausted");

    const pausedFallback = await runFallbackFailureCase(
      "run-fb-paused",
      5,
      (controlPlane) => {
        controlPlane.lifecycle.humanPause.begin({
          expectedEpoch: 1,
          message: "Paused before fallback",
          baseline: {
            specId: "s1",
            specSnapshotHash: "h1",
            baseBranch: "main",
            baseSha: "0".repeat(40),
            tickets: [],
          },
        });
      },
    );
    assert.equal(pausedFallback.status, "lease_inactive");
    if (pausedFallback.status === "lease_inactive") {
      assert.equal(pausedFallback.code, "run_paused");
    }

    const secondaryFailed = await runFallbackFailureCase("run-fb-sec-fail", 5);
    assert.equal(secondaryFailed.status, "failed");
    if (secondaryFailed.status === "failed") {
      assert.equal(secondaryFailed.code, "secondary_dispatch_failed");
      assert.equal(secondaryFailed.techRetryRecorded, true);
    }

    const completedFallback = await runFallbackFailureCase(
      "run-fb-completed",
      5,
      (controlPlane) => {
        controlPlane.lease(1, "coord-primary").finish({ status: "completed" });
      },
    );
    assert.equal(completedFallback.status, "lease_inactive");
    if (completedFallback.status === "lease_inactive") {
      assert.equal(completedFallback.code, "run_not_running");
    }

    // Mid-dispatch pause caught by recordTechRetry returns lease_inactive instead of faking techRetryRecorded: true
    const midPauseCp = makeControlPlane("run-mid-pause-retry", 5);
    try {
      const { transport: midPauseTransport } = createInMemoryTransport({
        agentHandler: (ctx) => {
          const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
          ctx.setState("working");
          ctx.setCard({ doing: `ACK ${tag}` });
          midPauseCp.controlPlane.lifecycle.humanPause.begin({
            expectedEpoch: 1,
            message: "Human paused mid-dispatch",
            baseline: {
              specId: "s1",
              specSnapshotHash: "h1",
              baseBranch: "main",
              baseSha: "0".repeat(40),
              tickets: [],
            },
          });
          ctx.setReply("Error: failed after pause");
          ctx.setState("blocked");
        },
      });
      const midPauseOutcome = await createRoleDispatcher({
        runId: "run-mid-pause-retry",
        config: makeDispatcherConfig(),
        controlPlane: midPauseCp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: { ackTimeoutMs: 25, completionTimeoutMs: 100 },
        transportContext: { env: { HERDR_ENV: "1" } },
        transport: midPauseTransport,
        creatorPaneId: "w1:p1",
        nowMs: () => 2_000,
      }).dispatchRole({
        ticketId: "t-mid-pause",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-mid-pause",
        subject: "Impl",
        prompt: "Build",
      });
      assert.equal(midPauseOutcome.status, "lease_inactive");
      if (midPauseOutcome.status === "lease_inactive") {
        assert.equal(midPauseOutcome.code, "run_paused");
      }
    } finally {
      midPauseCp.cleanup();
    }

    // Subagent entering blocked state before ACK surfaces delivery_unacked with blocked output
    const blockedAckCp = makeControlPlane("run-blocked-ack", 3);
    try {
      const { transport: blockedAckTransport } = createInMemoryTransport({
        agentHandler: (ctx) => {
          ctx.setReply("Do you trust this directory?");
          ctx.setState("blocked");
        },
      });
      const blockedAck = await createRoleDispatcher({
        runId: "run-blocked-ack",
        config: makeDispatcherConfig(),
        controlPlane: blockedAckCp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: { ackTimeoutMs: 25, completionTimeoutMs: 100 },
        transportContext: { env: { HERDR_ENV: "1" } },
        transport: blockedAckTransport,
        creatorPaneId: "w1:p1",
        nowMs: () => 2_000,
      }).dispatchRole({
        ticketId: "t-blocked-ack",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-blocked-ack",
        subject: "Impl",
        prompt: "Build",
      });
      assert.equal(blockedAck.status, "failed");
      if (blockedAck.status === "failed") {
        assert.equal(blockedAck.code, "delivery_unacked");
        assert.match(blockedAck.reason, /blocked before ACK.*Do you trust this directory/);
      }

      // Silent blocked before ACK and silent ACK timeout also report delivery_unacked
      const { transport: silentBlockedTransport } = createInMemoryTransport({
        agentHandler: (ctx) => {
          ctx.setState("blocked");
        },
      });
      const silentBlocked = await createRoleDispatcher({
        runId: "run-blocked-ack",
        config: makeDispatcherConfig(),
        controlPlane: blockedAckCp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: { ackTimeoutMs: 25, completionTimeoutMs: 100 },
        transportContext: { env: { HERDR_ENV: "1" } },
        transport: silentBlockedTransport,
        creatorPaneId: "w1:p1",
        nowMs: () => 2_100,
      }).dispatchRole({
        ticketId: "t-blocked-ack",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 2,
        cwd: "/tmp/wt/t-blocked-ack",
        subject: "Impl",
        prompt: "Build",
      });
      assert.equal(silentBlocked.status, "failed");
      if (silentBlocked.status === "failed") {
        assert.equal(silentBlocked.code, "delivery_unacked");
      }

      const { transport: silentTimeoutTransport } = createInMemoryTransport({
        agentHandler: () => {
          // Stay idle without ACK until ackTimeoutMs expires
        },
      });
      const silentTimeout = await createRoleDispatcher({
        runId: "run-blocked-ack",
        config: makeDispatcherConfig(),
        controlPlane: blockedAckCp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: { ackTimeoutMs: 15, completionTimeoutMs: 100 },
        transportContext: { env: { HERDR_ENV: "1" } },
        transport: silentTimeoutTransport,
        creatorPaneId: "w1:p1",
        nowMs: () => 2_200,
      }).dispatchRole({
        ticketId: "t-blocked-ack",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 3,
        cwd: "/tmp/wt/t-blocked-ack",
        subject: "Impl",
        prompt: "Build",
      });
      assert.equal(silentTimeout.status, "failed");
      if (silentTimeout.status === "failed") {
        assert.equal(silentTimeout.code, "delivery_unacked");
      }
    } finally {
      blockedAckCp.cleanup();
    }
  });

  it("falls back to herdr pane close when patmat dismiss rejects herdr-spawned panes (both with and without explicit paneId)", async () => {
    const commands: string[] = [];
    const ok = (stdout: string): LiveCommandResult => ({
      ok: true,
      exitCode: 0,
      stdout,
      stderr: "",
      timedOut: false,
    });
    const fail = (stderr: string): LiveCommandResult => ({
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr,
      timedOut: false,
    });

    const spawnedFullName = "run-reclaim-herdr:t-9:impl-1:a1";
    const externalFullName = "herdr-pane-spawn-worker";
    const tag = "[linear-mode run=run-reclaim-herdr ticket=t-9 attempt=1 seat=impl-1]";
    let waitCalls = 0;

    const transport = createHerdrPatmatTransport({
      defaultTimeoutMs: 2_000,
      runner: (cmd, args) => {
        commands.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "herdr" && args[0] === "status") {
          return ok("ok");
        }
        if (cmd === "patmat" && args[0] === "who") {
          return ok(
            JSON.stringify([
              {
                name: spawnedFullName,
                pane_id: "w4:p11",
                agent_status: "working",
                tokens: {
                  short: "implementer-impl-1",
                  name: spawnedFullName,
                  role: "Implementer",
                  doing: `ACK ${tag}`,
                },
              },
              {
                name: externalFullName,
                pane_id: "w4:p22",
                agent_status: "idle",
                tokens: {
                  short: "herdr-spawned",
                  name: externalFullName,
                  role: "Verifier",
                },
              },
            ]),
          );
        }
        if (cmd === "herdr" && args[0] === "tab" && args[1] === "create") {
          return ok(
            JSON.stringify({
              id: "cli:tab:create",
              result: {
                tab: { tab_id: "w4:t11" },
                root_pane: { pane_id: "w4:p11" },
              },
            }),
          );
        }
        if (cmd === "herdr" && args[0] === "agent" && args[1] === "start") {
          return ok(
            JSON.stringify({
              id: "cli:agent:start",
              result: {
                agent: {
                  agent: "codex",
                  agent_status: "idle",
                  name: spawnedFullName,
                  pane_id: "w4:p11",
                },
              },
            }),
          );
        }
        if (cmd === "patmat" && args[0] === "ask") {
          return ok("ask-herdr-1");
        }
        if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
          waitCalls += 1;
          if (waitCalls === 1) {
            return ok(
              JSON.stringify({
                id: "cli:agent:wait",
                result: {
                  agent: {
                    agent_status: "working",
                    name: spawnedFullName,
                    pane_id: "w4:p11",
                  },
                },
              }),
            );
          }
          return ok(
            JSON.stringify({
              id: "cli:agent:wait",
              result: {
                agent: {
                  agent_status: "done",
                  name: spawnedFullName,
                  pane_id: "w4:p11",
                  reply: '{"ok":true}',
                },
              },
            }),
          );
        }
        if (cmd === "patmat" && args[0] === "dismiss") {
          return fail(
            `patmat: cannot dismiss "${args[1] ?? ""}" (pane was not spawned via patmat spawn)`,
          );
        }
        if (cmd === "herdr" && args[0] === "pane" && args[1] === "close") {
          return ok("closed");
        }
        return fail(`Unexpected command: ${cmd} ${args.join(" ")}`);
      },
    });

    const cp = makeControlPlane("run-reclaim-herdr");
    try {
      const dispatcher = createRoleDispatcher({
        runId: "run-reclaim-herdr",
        config: makeDispatcherConfig(),
        controlPlane: cp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: { ackTimeoutMs: 100, completionTimeoutMs: 200 },
        transportContext: { env: { HERDR_ENV: "1" } },
        transport,
        creatorPaneId: "w4:p1",
      });

      const dispatched = await dispatcher.dispatchRole({
        ticketId: "t-9",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-9",
        subject: "Implement slice",
        prompt: "Implement feature",
      });
      assert.equal(dispatched.status, "completed");
      assert.ok(
        commands.includes(`patmat dismiss ${spawnedFullName}`),
        "must try patmat dismiss first",
      );
      assert.ok(
        commands.includes("herdr pane close w4:p11"),
        "must fall back to herdr pane close for Path B herdr-spawned pane",
      );

      // Direct reclaim by fullName only (pane spawned externally via `herdr pane spawn`) resolves paneId from roster
      const externalReclaim = await transport.reclaim({
        fullName: externalFullName,
      });
      assert.equal(externalReclaim.ok, true);
      if (externalReclaim.ok) {
        assert.equal(externalReclaim.method, "herdr_pane_close");
        assert.match(externalReclaim.dismissError ?? "", /not spawned via patmat/);
      }
      assert.ok(
        commands.includes("herdr pane close w4:p22"),
        "must resolve paneId from roster and close via herdr pane close",
      );
    } finally {
      cp.cleanup();
    }
  });

  it("keeps multi-turn workers alive across transient idle events until fresh patmat reply completes", async () => {
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });
    const cp = makeControlPlane("run-multiturn-reply");
    try {
      let paneOpenDuringTransientIdle = false;
      const { transport, control } = createInMemoryTransport({
        agentHandler: async (ctx) => {
          const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
          ctx.setState("working");
          ctx.setCard({ doing: `ACK ${tag}` });
          await sleep(10);
          // Turn 1 ends while background check runs -> transient idle without reply
          ctx.setState("idle");
          await sleep(30);
          paneOpenDuringTransientIdle = control
            .getOpenPanes()
            .includes(ctx.handle.paneId);
          // Turn 2 resumes after background check and emits final patmat reply
          ctx.setState("working");
          await sleep(10);
          ctx.setReply('{"verdict":"PASS","turn":2}');
          ctx.setState("idle");
        },
      });

      const dispatcher = createRoleDispatcher({
        runId: "run-multiturn-reply",
        config: makeDispatcherConfig(),
        controlPlane: cp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: {
          ackTimeoutMs: 100,
          completionTimeoutMs: 400,
          completionPollIntervalMs: 15,
        },
        transportContext: { env: { HERDR_ENV: "1" } },
        transport,
        creatorPaneId: "w1:p1",
      });

      const cardAckOutcome = await dispatcher.dispatchRole({
        ticketId: "t-mt-1",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-mt-1",
        subject: "Implement multi-turn",
        prompt: "Run checks in background then reply",
      });
      assert.equal(cardAckOutcome.status, "completed");
      if (cardAckOutcome.status === "completed") {
        assert.equal(cardAckOutcome.replyBody, '{"verdict":"PASS","turn":2}');
      }
      assert.equal(
        paneOpenDuringTransientIdle,
        true,
        "worker pane must NOT be reclaimed on first transient idle",
      );
      assert.deepEqual(control.getOpenPanes(), []);

      // Stale ACK reply carried over into transient idle must NOT satisfy completion prematurely
      let staleAckPaneStillOpen = false;
      control.setAgentHandler(async (ctx) => {
        const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
        ctx.setState("working");
        ctx.setReply(`ACK ${tag}`);
        await sleep(10);
        ctx.setState("idle");
        await sleep(25);
        staleAckPaneStillOpen = control
          .getOpenPanes()
          .includes(ctx.handle.paneId);
        ctx.setReply('{"verdict":"PASS","fresh":true}');
        ctx.setState("done");
      });

      const replyAckOutcome = await dispatcher.dispatchRole({
        ticketId: "t-mt-2",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-mt-2",
        subject: "Implement reply-ack multi-turn",
        prompt: "Run checks then send fresh reply",
      });
      assert.equal(replyAckOutcome.status, "completed");
      if (replyAckOutcome.status === "completed") {
        assert.equal(
          replyAckOutcome.replyBody,
          '{"verdict":"PASS","fresh":true}',
        );
      }
      assert.equal(staleAckPaneStillOpen, true);
      assert.deepEqual(control.getOpenPanes(), []);
    } finally {
      cp.cleanup();
    }
  });

  it("gates completion on non-empty targetArtifactPath or custom isCompletionReady with honest timer polling", async () => {
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });
    const cp = makeControlPlane("run-multiturn-artifact");
    const artifactDir = mkdtempSync(join(tmpdir(), "lm-artifact-gate-"));
    try {
      const artifactPath = join(artifactDir, "verifier-evidence.json");
      let paneOpenBeforeArtifact = false;

      const { transport, control } = createInMemoryTransport({
        agentHandler: async (ctx) => {
          const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
          ctx.setState("working");
          ctx.setCard({ doing: `ACK ${tag}` });
          await sleep(10);
          // Background check starts -> transient idle + 0-byte placeholder file must NOT complete yet
          writeFileSync(artifactPath, "", "utf8");
          ctx.setState("idle");
          await sleep(30);
          paneOpenBeforeArtifact = control
            .getOpenPanes()
            .includes(ctx.handle.paneId);
          ctx.appendOutput("evidence written\n");
          writeFileSync(
            artifactPath,
            JSON.stringify({ evidence: { checkoutSha: "abc123", cleanCheckout: true } }),
            "utf8",
          );
        },
      });

      const dispatcher = createRoleDispatcher({
        runId: "run-multiturn-artifact",
        config: makeDispatcherConfig(),
        controlPlane: cp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: {
          ackTimeoutMs: 100,
          completionTimeoutMs: 400,
          completionPollIntervalMs: 15,
        },
        transportContext: { env: { HERDR_ENV: "1" } },
        transport,
        creatorPaneId: "w1:p1",
      });

      const artifactOutcome = await dispatcher.dispatchRole({
        ticketId: "t-art-1",
        role: "Verifier",
        seatId: "ver-gemini",
        attempt: 1,
        cwd: "/tmp/wt/t-art-1",
        subject: "Verify artifact",
        prompt: "Write verifier evidence artifact",
        targetArtifactPath: artifactPath,
      });
      assert.equal(artifactOutcome.status, "completed");
      assert.equal(paneOpenBeforeArtifact, true);
      assert.deepEqual(control.getOpenPanes(), []);

      // Passing BOTH non-empty wrong-schema targetArtifactPath ("verification") AND isCompletionReady must keep pane alive until valid "evidence" JSON is written
      const seenContexts: CompletionReadinessContext[] = [];
      const schemaArtifactPath = join(artifactDir, "verifier-schema-artifact.json");
      let paneOpenDuringWrongSchema = false;
      let seenWrongSchemaArtifact = false;
      control.setAgentHandler(async (ctx) => {
        const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
        ctx.setState("working");
        ctx.setCard({ doing: `ACK ${tag}` });
        await sleep(10);
        // Write non-empty wrong-schema JSON before transient idle (no reply yet), then done with wrong-schema reply
        writeFileSync(
          schemaArtifactPath,
          JSON.stringify({ verification: { ok: true } }),
          "utf8",
        );
        ctx.setState("idle");
        await sleep(25);
        ctx.setReply('{"verification":{"ok":true}}');
        ctx.setState("done");
        await sleep(25);
        paneOpenDuringWrongSchema = control
          .getOpenPanes()
          .includes(ctx.handle.paneId);
        // Rewrite artifact with valid top-level "evidence" schema
        writeFileSync(
          schemaArtifactPath,
          JSON.stringify({
            evidence: { checkoutSha: "def456", cleanCheckout: true },
          }),
          "utf8",
        );
        ctx.setReply('{"evidence":{"checkoutSha":"def456","cleanCheckout":true}}');
        ctx.setState("working");
        await sleep(10);
        ctx.setState("done");
      });

      const schemaOutcome = await dispatcher.dispatchRole({
        ticketId: "t-art-2",
        role: "Verifier",
        seatId: "ver-gemini",
        attempt: 1,
        cwd: "/tmp/wt/t-art-2",
        subject: "Verify schema",
        prompt: "Emit top-level evidence key",
        targetArtifactPath: schemaArtifactPath,
        isCompletionReady: (readiness) => {
          seenContexts.push(readiness);
          if (readiness.targetArtifactPath === undefined) {
            return false;
          }
          try {
            const parsed: unknown = JSON.parse(
              readFileSync(readiness.targetArtifactPath, "utf8"),
            );
            if (typeof parsed === "object" && parsed !== null) {
              if ("verification" in parsed && !("evidence" in parsed)) {
                seenWrongSchemaArtifact = true;
              }
              return "evidence" in parsed;
            }
          } catch {
            return false;
          }
          return false;
        },
      });
      assert.equal(schemaOutcome.status, "completed");
      if (schemaOutcome.status === "completed") {
        assert.match(schemaOutcome.replyBody, /"evidence"/);
      }
      assert.equal(
        paneOpenDuringWrongSchema,
        true,
        "pane must stay open when non-empty targetArtifactPath fails custom isCompletionReady schema check",
      );
      assert.equal(
        seenWrongSchemaArtifact,
        true,
        "isCompletionReady must evaluate the initial wrong-schema artifact rather than short-circuiting",
      );
      assert.ok(
        seenContexts.some(
          (entry) => entry.targetArtifactPath === schemaArtifactPath,
        ),
      );
      assert.equal(
        "evidence" in JSON.parse(readFileSync(schemaArtifactPath, "utf8")),
        true,
      );
      assert.deepEqual(control.getOpenPanes(), []);

      // Synchronous Herdr runner returning immediate timeout OR { ok: true, state: "unknown", satisfied: false } on resume-wait still backs off via real setTimeout
      const syncOk = (stdout: string): LiveCommandResult => ({
        ok: true,
        exitCode: 0,
        stdout,
        stderr: "",
        timedOut: false,
      });
      for (const resumeMode of ["timed_out", "unknown_unsatisfied"] as const) {
        const ticketId =
          resumeMode === "timed_out" ? "t-art-3" : "t-art-4";
        const syncArtifactPath = join(
          artifactDir,
          `sync-herdr-${resumeMode}.json`,
        );
        const fullName = `run-multiturn-artifact:${ticketId}:ver-gemini:a1`;
        const tag = `[linear-mode run=run-multiturn-artifact ticket=${ticketId} attempt=1 seat=ver-gemini]`;
        let resumePollCount = 0;
        const syncTransport = createHerdrPatmatTransport({
          defaultTimeoutMs: 2_000,
          runner: (cmd, args) => {
            if (cmd === "herdr" && args[0] === "status") return syncOk("ok");
            if (cmd === "patmat" && args[0] === "who") {
              return syncOk(
                JSON.stringify([
                  {
                    name: fullName,
                    pane_id: "w5:p5",
                    tokens: { name: fullName, doing: `ACK ${tag}` },
                  },
                ]),
              );
            }
            if (cmd === "herdr" && args[0] === "tab") {
              return syncOk(
                JSON.stringify({
                  result: {
                    tab: { tab_id: "w5:t5" },
                    root_pane: { pane_id: "w5:p5" },
                  },
                }),
              );
            }
            if (cmd === "herdr" && args[0] === "agent" && args[1] === "start") {
              return syncOk(
                JSON.stringify({
                  result: {
                    agent: {
                      agent_status: "idle",
                      name: fullName,
                      pane_id: "w5:p5",
                    },
                  },
                }),
              );
            }
            if (cmd === "patmat" && args[0] === "ask") return syncOk("ask-sync-1");
            if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
              const wantsIdle = args.includes("idle");
              if (!wantsIdle && resumePollCount === 0) {
                resumePollCount += 1;
                return syncOk(
                  JSON.stringify({
                    result: {
                      agent: {
                        agent_status: "working",
                        name: fullName,
                        pane_id: "w5:p5",
                      },
                    },
                  }),
                );
              }
              if (!wantsIdle) {
                resumePollCount += 1;
                if (resumeMode === "unknown_unsatisfied") {
                  return syncOk(
                    JSON.stringify({
                      result: {
                        agent: {
                          agent_status: "unknown",
                          name: fullName,
                          pane_id: "w5:p5",
                        },
                      },
                    }),
                  );
                }
                return {
                  ok: false,
                  exitCode: 124,
                  stdout: "",
                  stderr: "timed out",
                  timedOut: true,
                };
              }
              return syncOk(
                JSON.stringify({
                  result: {
                    agent: {
                      agent_status: "idle",
                      name: fullName,
                      pane_id: "w5:p5",
                    },
                  },
                }),
              );
            }
            if (cmd === "herdr" && args[0] === "pane") return syncOk("ok");
            if (cmd === "patmat" && args[0] === "dismiss") return syncOk("ok");
            return syncOk("");
          },
        });
        const timer = setTimeout(() => {
          writeFileSync(syncArtifactPath, '{"evidence":{"ok":true}}', "utf8");
        }, 35);
        try {
          const syncDispatcher = createRoleDispatcher({
            runId: "run-multiturn-artifact",
            config: makeDispatcherConfig(),
            controlPlane: cp.controlPlane,
            expectedEpoch: 1,
            baseEnv: makeBaseEnv(),
            timeouts: {
              ackTimeoutMs: 100,
              completionTimeoutMs: 300,
              completionPollIntervalMs: 15,
            },
            transportContext: { env: { HERDR_ENV: "1" } },
            transport: syncTransport,
            creatorPaneId: "w5:p1",
          });
          const syncStart = performance.now();
          const syncOutcome = await syncDispatcher.dispatchRole({
            ticketId,
            role: "Verifier",
            seatId: "ver-gemini",
            attempt: 1,
            cwd: `/tmp/wt/${ticketId}`,
            subject: `Verify sync runner backoff (${resumeMode})`,
            prompt: "Wait for async artifact",
            targetArtifactPath: syncArtifactPath,
          });
          const syncElapsed = performance.now() - syncStart;
          assert.equal(syncOutcome.status, "completed", `mode=${resumeMode}`);
          assert.ok(
            syncElapsed >= 25,
            `expected timer backoff >= 25ms for ${resumeMode} (got ${syncElapsed.toFixed(1)}ms)`,
          );
          assert.ok(
            resumePollCount <= 10,
            `expected honest timer backoff without busy spin for ${resumeMode} (polls=${resumePollCount})`,
          );
        } finally {
          clearTimeout(timer);
        }
      }
    } finally {
      rmSync(artifactDir, { recursive: true, force: true });
      cp.cleanup();
    }
  });

  it("times out transient idle cleanly within completionTimeoutMs, surfaces blocked-on-resume, and rejects invalid completionPollIntervalMs", async () => {
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });
    const cp = makeControlPlane("run-multiturn-timeout");
    try {
      const { transport, control } = createInMemoryTransport({
        agentHandler: async (ctx) => {
          const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
          ctx.setState("working");
          ctx.setCard({ doing: `ACK ${tag}` });
          await sleep(10);
          // Permanently stalls in transient idle with no reply or artifact
          ctx.setState("idle");
        },
      });

      const observedFailures: string[] = [];
      const dispatcher = createRoleDispatcher({
        runId: "run-multiturn-timeout",
        config: makeDispatcherConfig(),
        controlPlane: cp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: {
          ackTimeoutMs: 100,
          completionTimeoutMs: 80,
          completionPollIntervalMs: 15,
        },
        transportContext: { env: { HERDR_ENV: "1" } },
        transport,
        creatorPaneId: "w1:p1",
        observeSubagentHealth: (ctx) => {
          observedFailures.push(ctx.failureStatus);
          return undefined;
        },
      });

      const timeoutStart = performance.now();
      const timedOut = await dispatcher.dispatchRole({
        ticketId: "t-to-1",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-to-1",
        subject: "Stall in transient idle",
        prompt: "Never reply",
      });
      const elapsed = performance.now() - timeoutStart;
      assert.equal(timedOut.status, "failed");
      if (timedOut.status === "failed") {
        assert.equal(timedOut.code, "stalled_turn_timeout");
        assert.equal(timedOut.classification?.status, "hard_exhausted");
      }
      assert.deepEqual(observedFailures, ["completion_timeout"]);
      assert.ok(elapsed >= 60, `expected bounded wait >= 60ms (got ${elapsed.toFixed(1)}ms)`);
      assert.deepEqual(control.getOpenPanes(), []);

      // Becoming blocked while waiting through transient idle fails as execution_failed (never completed)
      control.setAgentHandler(async (ctx) => {
        const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
        ctx.setState("working");
        ctx.setCard({ doing: `ACK ${tag}` });
        await sleep(10);
        ctx.setState("idle");
        await sleep(20);
        ctx.setReply("Stopped at confirmation prompt");
        ctx.setState("blocked");
      });

      const blockedResume = await dispatcher.dispatchRole({
        ticketId: "t-to-2",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-to-2",
        subject: "Block after idle",
        prompt: "Hit blocked state",
      });
      assert.equal(blockedResume.status, "failed");
      if (blockedResume.status === "failed") {
        assert.equal(blockedResume.code, "execution_failed");
        assert.match(blockedResume.reason, /final state "blocked"/);
      }
      assert.deepEqual(control.getOpenPanes(), []);

      // External pane close while waiting through transient idle surfaces execution_failed immediately
      control.setAgentHandler(async (ctx) => {
        const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
        ctx.setState("working");
        ctx.setCard({ doing: `ACK ${tag}` });
        await sleep(10);
        ctx.setState("idle");
        await sleep(15);
        await transport.reclaim({ paneId: ctx.handle.paneId });
      });

      const closedWhileIdle = await dispatcher.dispatchRole({
        ticketId: "t-to-closed",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-to-closed",
        subject: "Closed while idle",
        prompt: "Pane closes mid-wait",
      });
      assert.equal(closedWhileIdle.status, "failed");
      if (closedWhileIdle.status === "failed") {
        assert.equal(closedWhileIdle.code, "execution_failed");
      }
      assert.deepEqual(control.getOpenPanes(), []);

      // Invalid completionPollIntervalMs rejected before spawning
      const beforeSpawns = control.getSpawnedRequests().length;
      const invalidPoll = await createRoleDispatcher({
        runId: "run-multiturn-timeout",
        config: makeDispatcherConfig(),
        controlPlane: cp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: {
          ackTimeoutMs: 50,
          completionTimeoutMs: 100,
          completionPollIntervalMs: 0,
        },
        transportContext: { env: { HERDR_ENV: "1" } },
        transport,
        creatorPaneId: "w1:p1",
      }).dispatchRole({
        ticketId: "t-to-3",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-to-3",
        subject: "Invalid poll",
        prompt: "Should fail fast",
      });
      assert.equal(invalidPoll.status, "failed");
      if (invalidPoll.status === "failed") {
        assert.equal(invalidPoll.code, "invalid_timeout");
      }
      assert.equal(control.getSpawnedRequests().length, beforeSpawns);
    } finally {
      cp.cleanup();
    }
  });
});
