import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_RED_LINE_POLICY,
  resolveTierCliArgs,
} from "../src/config/config.ts";
import {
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
});
