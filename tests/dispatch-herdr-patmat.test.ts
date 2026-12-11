import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

function liveCmdOk(stdout: string): LiveCommandResult {
  return {
    ok: true,
    exitCode: 0,
    stdout,
    stderr: "",
    timedOut: false,
  };
}

function liveCmdFail(
  stderr: string,
  extra: { readonly exitCode?: number; readonly timedOut?: boolean } = {},
): LiveCommandResult {
  return {
    ok: false,
    exitCode: extra.exitCode ?? 1,
    stdout: "",
    stderr,
    timedOut: extra.timedOut ?? false,
  };
}

type ContractAgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

interface ContractAgentIdentity {
  readonly agent: string;
  readonly fullName: string;
  readonly shortName: string;
  readonly role: string;
  readonly paneId: string;
}

function makeContractRosterEntry(
  params: ContractAgentIdentity & {
    readonly agentStatus: ContractAgentStatus;
    readonly tabId: string;
    readonly doing?: string;
  },
): Record<string, unknown> {
  return {
    agent: params.agent,
    agent_status: params.agentStatus,
    cwd: "/workspace/linear-mode",
    focused: false,
    foreground_cwd: "/workspace/linear-mode",
    name: params.fullName,
    pane_id: params.paneId,
    revision: 1,
    state_change_seq: 1029,
    tab_id: params.tabId,
    terminal_id: `term_${params.paneId}`,
    tokens: {
      name: params.fullName,
      role: params.role,
      short: params.shortName,
      ...(params.doing !== undefined ? { doing: params.doing } : {}),
    },
    workspace_id: "w4",
  };
}

function makeContractTabCreateJson(tabId: string, paneId: string): string {
  return JSON.stringify({
    id: "cli:tab:create",
    result: {
      tab: { tab_id: tabId },
      root_pane: { pane_id: paneId },
    },
  });
}

function makeContractAgentStartJson(
  identity: Pick<ContractAgentIdentity, "agent" | "fullName" | "paneId">,
  agentStatus: ContractAgentStatus = "idle",
): string {
  return JSON.stringify({
    id: "cli:agent:start",
    result: {
      agent: {
        agent: identity.agent,
        agent_status: agentStatus,
        name: identity.fullName,
        pane_id: identity.paneId,
      },
      type: "agent_info",
    },
  });
}

function buildAgentWaitJson(
  identity: ContractAgentIdentity,
  agentStatus: ContractAgentStatus,
  reply?: string,
): string {
  return JSON.stringify({
    id: "cli:agent:wait",
    result: {
      agent: {
        agent: identity.agent,
        agent_status: agentStatus,
        name: identity.fullName,
        pane_id: identity.paneId,
        ...(reply !== undefined ? { reply } : {}),
        tokens: {
          name: identity.fullName,
          role: identity.role,
          short: identity.shortName,
        },
      },
      type: "agent_info",
    },
  });
}

function makeContractAgentWaitJson(
  identity: ContractAgentIdentity,
  agentStatus: ContractAgentStatus,
): string {
  return buildAgentWaitJson(identity, agentStatus);
}

function makeNonContractAgentWaitWithReplyJson(
  identity: ContractAgentIdentity,
  agentStatus: ContractAgentStatus,
  reply: string,
): string {
  return buildAgentWaitJson(identity, agentStatus, reply);
}

type ContractWaitJsonFn = (status: ContractAgentStatus) => LiveCommandResult;

function createTwoTurnWaitHandler(options?: {
  readonly turn1Status?: ContractAgentStatus;
  readonly turn2Status?: ContractAgentStatus;
  readonly formatWait?: (
    status: ContractAgentStatus,
    waitJson: ContractWaitJsonFn,
  ) => LiveCommandResult;
}): {
  readonly getTurn: () => number;
  readonly onWait: (
    args: readonly string[],
    callIndex: number,
    waitJson: ContractWaitJsonFn,
  ) => LiveCommandResult;
} {
  let turn = 0;
  const turn1Status = options?.turn1Status ?? "idle";
  const turn2Status = options?.turn2Status ?? "idle";
  const emit = (
    status: ContractAgentStatus,
    waitJson: ContractWaitJsonFn,
  ): LiveCommandResult =>
    options?.formatWait !== undefined
      ? options.formatWait(status, waitJson)
      : waitJson(status);
  return {
    getTurn: () => turn,
    onWait: (_args, callIndex, waitJson) => {
      if (callIndex === 1) {
        return emit("working", waitJson);
      }
      if (callIndex === 2) {
        turn = 1;
        return emit(turn1Status, waitJson);
      }
      if (callIndex === 3) {
        return emit("working", waitJson);
      }
      turn = 2;
      return emit(turn2Status, waitJson);
    },
  };
}

function createContractHerdrTransport(options: {
  readonly identity: ContractAgentIdentity;
  readonly tabId: string;
  readonly doing?: string | (() => string | undefined);
  readonly extraRoster?: readonly Record<string, unknown>[];
  readonly onAsk?: () => string | void;
  readonly onWait: (
    args: readonly string[],
    callIndex: number,
    waitJson: ContractWaitJsonFn,
  ) => LiveCommandResult;
  readonly onReadPane?: (
    paneId: string,
    args: readonly string[],
  ) => string | LiveCommandResult;
  readonly onDismiss?: (target: string) => LiveCommandResult;
}): {
  readonly transport: ReturnType<typeof createHerdrPatmatTransport>;
  readonly commands: string[];
} {
  const { identity } = options;
  const commands: string[] = [];
  let waitCalls = 0;
  const waitJson: ContractWaitJsonFn = (status) =>
    liveCmdOk(makeContractAgentWaitJson(identity, status));
  const transport = createHerdrPatmatTransport({
    defaultTimeoutMs: 2_000,
    runner: (cmd, args) => {
      commands.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "herdr" && args[0] === "status") {
        return liveCmdOk("ok");
      }
      if (cmd === "patmat" && args[0] === "who") {
        const doing =
          typeof options.doing === "function" ? options.doing() : options.doing;
        return liveCmdOk(
          JSON.stringify([
            makeContractRosterEntry({
              ...identity,
              agentStatus: "working",
              tabId: options.tabId,
              ...(doing !== undefined ? { doing } : {}),
            }),
            ...(options.extraRoster ?? []),
          ]),
        );
      }
      if (cmd === "herdr" && args[0] === "tab" && args[1] === "create") {
        return liveCmdOk(
          makeContractTabCreateJson(options.tabId, identity.paneId),
        );
      }
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "start") {
        return liveCmdOk(makeContractAgentStartJson(identity, "idle"));
      }
      if (cmd === "patmat" && args[0] === "ask") {
        const askId = options.onAsk?.();
        return liveCmdOk(typeof askId === "string" ? askId : "ask-herdr-1");
      }
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
        waitCalls += 1;
        return options.onWait(args, waitCalls, waitJson);
      }
      if (cmd === "herdr" && args[0] === "pane" && args[1] === "read") {
        const res = options.onReadPane?.(args[2] ?? "", args) ?? "";
        return typeof res === "string" ? liveCmdOk(res) : res;
      }
      if (cmd === "herdr" && args[0] === "pane" && args[1] === "close") {
        return liveCmdOk("closed");
      }
      if (cmd === "patmat" && args[0] === "dismiss") {
        return options.onDismiss?.(args[1] ?? "") ?? liveCmdOk("dismissed");
      }
      return liveCmdFail(`Unexpected command: ${cmd} ${args.join(" ")}`);
    },
  });
  return { transport, commands };
}

function makeHerdrTestDispatcher(options: {
  readonly runId: string;
  readonly controlPlane: ReturnType<typeof openRunControlPlane>;
  readonly transport: NonNullable<
    Parameters<typeof createRoleDispatcher>[0]["transport"]
  >;
  readonly config?: LinearModeConfig;
  readonly timeouts?: Parameters<typeof createRoleDispatcher>[0]["timeouts"];
  readonly creatorPaneId?: string;
  readonly tierFallback?: Parameters<
    typeof createRoleDispatcher
  >[0]["tierFallback"];
}) {
  return createRoleDispatcher({
    runId: options.runId,
    config: options.config ?? makeDispatcherConfig(),
    controlPlane: options.controlPlane,
    expectedEpoch: 1,
    baseEnv: makeBaseEnv(),
    timeouts: options.timeouts ?? {
      ackTimeoutMs: 100,
      completionTimeoutMs: 300,
      completionPollIntervalMs: 10,
    },
    transportContext: { env: { HERDR_ENV: "1" } },
    transport: options.transport,
    creatorPaneId: options.creatorPaneId ?? "w4:p1",
    ...(options.tierFallback !== undefined
      ? { tierFallback: options.tierFallback }
      : {}),
  });
}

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
            ctx.setCard({ doing: `ACK ${tagMatch[0]}` });
          }
          ctx.setReply('{"verdict":"PASS"}');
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

  it("waits across Turn-1 PTY logs on live Herdr until explicit patmat reply and falls back to herdr pane close on dismiss rejection", async () => {
    const spawnedFullName = "run-reclaim-herdr:t-9:impl-1:a1";
    const externalFullName = "herdr-pane-spawn-worker";
    const tag = "[linear-mode run=run-reclaim-herdr ticket=t-9 attempt=1 seat=impl-1]";
    const turns = createTwoTurnWaitHandler();

    const { transport, commands } = createContractHerdrTransport({
      identity: {
        agent: "codex",
        fullName: spawnedFullName,
        shortName: "implementer-impl-1",
        role: "Implementer",
        paneId: "w4:p11",
      },
      tabId: "w4:t11",
      doing: `ACK ${tag}`,
      extraRoster: [
        makeContractRosterEntry({
          agent: "gemini",
          agentStatus: "idle",
          fullName: externalFullName,
          shortName: "herdr-spawned",
          role: "Verifier",
          paneId: "w4:p22",
          tabId: "w4:t22",
        }),
      ],
      onWait: turns.onWait,
      onReadPane: (paneId) => {
        if (paneId === "w4:p11") {
          return turns.getTurn() >= 1
            ? "Reading src/foo.ts...\nStarting background npm run check..."
            : "";
        }
        if (paneId === "w4:p1") {
          return turns.getTurn() >= 2
            ? `[pat&mat from=${spawnedFullName} re=ask-herdr-1]\n{"ok":true}`
            : "";
        }
        return "";
      },
      onDismiss: (target) =>
        liveCmdFail(
          `patmat: cannot dismiss "${target}" (pane was not spawned via patmat spawn)`,
        ),
    });

    const cp = makeControlPlane("run-reclaim-herdr");
    try {
      const dispatcher = makeHerdrTestDispatcher({
        runId: "run-reclaim-herdr",
        controlPlane: cp.controlPlane,
        transport,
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
      if (dispatched.status === "completed") {
        assert.equal(dispatched.replyBody, '{"ok":true}');
      }
      assert.equal(
        turns.getTurn(),
        2,
        "Turn-1 PTY logs + transient idle must NOT prematurely complete before Turn-2 patmat reply",
      );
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

      // Live worker pane REPLY <tag> and roster DONE <tag> signals also complete cleanly after Turn-1 logs
      const runLiveSignalCase = async (
        ticketId: string,
        mode: "pane_reply_tag" | "roster_done_tag",
      ) => {
        const caseTurns = createTwoTurnWaitHandler({ turn1Status: "done" });
        const fullName = `run-reclaim-herdr:${ticketId}:rev-codex:a1`;
        const marker = `[linear-mode run=run-reclaim-herdr ticket=${ticketId} attempt=1 seat=rev-codex]`;
        const { transport: caseTransport } = createContractHerdrTransport({
          identity: {
            agent: "codex",
            fullName,
            shortName: "reviewer-rev-codex",
            role: "Reviewer",
            paneId: "w4:p12",
          },
          tabId: "w4:t12",
          doing: () =>
            mode === "roster_done_tag" && caseTurns.getTurn() >= 2
              ? `DONE ${marker}`
              : `ACK ${marker}`,
          onWait: caseTurns.onWait,
          onReadPane: (paneId) => {
            if (paneId !== "w4:p12") return "";
            if (caseTurns.getTurn() < 2) {
              return "Inspecting diff...\nRunning static check...";
            }
            return mode === "pane_reply_tag"
              ? `Inspecting diff...\nREPLY ${marker} {"verdict":"PASS"}`
              : '{"verdict":"PASS"}';
          },
        });
        const caseDispatcher = makeHerdrTestDispatcher({
          runId: "run-reclaim-herdr",
          controlPlane: cp.controlPlane,
          transport: caseTransport,
        });
        const res = await caseDispatcher.dispatchRole({
          ticketId,
          role: "Reviewer",
          seatId: "rev-codex",
          attempt: 1,
          cwd: `/tmp/wt/${ticketId}`,
          subject: `Read-only review ${mode}`,
          prompt: "Review diff",
        });
        assert.equal(res.status, "completed", `mode=${mode}`);
        if (res.status === "completed") {
          assert.equal(res.replyBody, '{"verdict":"PASS"}');
        }
        assert.equal(
          caseTurns.getTurn(),
          2,
          `Turn-1 logs must not short-circuit ${mode}`,
        );
      };
      await runLiveSignalCase("t-9b", "pane_reply_tag");
      await runLiveSignalCase("t-9c", "roster_done_tag");
    } finally {
      cp.cleanup();
    }
  });

  it("keeps multi-turn workers alive across transient idle and transient done events until fresh patmat reply completes", async () => {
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

      const dispatcher = makeHerdrTestDispatcher({
        runId: "run-multiturn-reply",
        controlPlane: cp.controlPlane,
        timeouts: {
          ackTimeoutMs: 100,
          completionTimeoutMs: 400,
          completionPollIntervalMs: 15,
        },
        transport,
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

      // Transient done with Turn-1 PTY progress logs must NOT reclaim pane prematurely
      let paneOpenDuringTransientDone = false;
      control.setAgentHandler(async (ctx) => {
        const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
        ctx.setState("working");
        ctx.setCard({ doing: `ACK ${tag}` });
        await sleep(10);
        ctx.appendOutput("Turn 1: starting background npm run check...\n");
        ctx.setState("done");
        await sleep(30);
        paneOpenDuringTransientDone = control
          .getOpenPanes()
          .includes(ctx.handle.paneId);
        ctx.setState("working");
        await sleep(10);
        ctx.setReply('{"verdict":"PASS","afterTransientDone":true}');
        ctx.setState("done");
      });

      const transientDoneOutcome = await dispatcher.dispatchRole({
        ticketId: "t-mt-done",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-mt-done",
        subject: "Implement transient-done multi-turn",
        prompt: "Background check triggers transient done before final reply",
      });
      assert.equal(transientDoneOutcome.status, "completed");
      if (transientDoneOutcome.status === "completed") {
        assert.equal(
          transientDoneOutcome.replyBody,
          '{"verdict":"PASS","afterTransientDone":true}',
        );
      }
      assert.equal(
        paneOpenDuringTransientDone,
        true,
        "worker pane must NOT be reclaimed on transient done with Turn-1 PTY logs",
      );
      assert.deepEqual(control.getOpenPanes(), []);

      // ACK-only reply reaching transient done during ackWait must NOT short-circuit via single-shot completion
      let ackDonePaneStillOpen = false;
      control.setAgentHandler(async (ctx) => {
        const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
        ctx.setReply(`ACK ${tag}`);
        ctx.setState("done");
        await sleep(30);
        ackDonePaneStillOpen = control
          .getOpenPanes()
          .includes(ctx.handle.paneId);
        ctx.setState("working");
        await sleep(10);
        ctx.setReply('{"verdict":"PASS","afterAckDone":true}');
        ctx.setState("done");
      });

      const ackDoneOutcome = await dispatcher.dispatchRole({
        ticketId: "t-mt-ack-done",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-mt-ack-done",
        subject: "Implement ack-done multi-turn",
        prompt: "Transient done during ACK-only reply must wait for real completion reply",
      });
      assert.equal(ackDoneOutcome.status, "completed");
      if (ackDoneOutcome.status === "completed") {
        assert.equal(
          ackDoneOutcome.replyBody,
          '{"verdict":"PASS","afterAckDone":true}',
        );
      }
      assert.equal(
        ackDonePaneStillOpen,
        true,
        "ACK-only reply with transient done during ackWait must NOT short-circuit completion",
      );
      assert.deepEqual(control.getOpenPanes(), []);

      // Stale ACK reply carried over into transient idle/done must NOT satisfy completion prematurely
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

      // Working-state ACK with commentary carried over into transient idle must NOT short-circuit completion
      let commentaryAckPaneStillOpen = false;
      control.setAgentHandler(async (ctx) => {
        const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
        ctx.setReply(`ACK ${tag} starting checks`);
        ctx.setState("working");
        await sleep(10);
        ctx.setState("idle");
        await sleep(25);
        commentaryAckPaneStillOpen = control
          .getOpenPanes()
          .includes(ctx.handle.paneId);
        ctx.setState("working");
        await sleep(10);
        ctx.setReply('{"verdict":"PASS","afterCommentaryAck":true}');
        ctx.setState("idle");
      });

      const commentaryAckOutcome = await dispatcher.dispatchRole({
        ticketId: "t-mt-commentary-ack",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-mt-commentary-ack",
        subject: "Commentary ACK transient idle",
        prompt: "ACK with commentary while working, then finish after transient idle",
      });
      assert.equal(commentaryAckOutcome.status, "completed");
      if (commentaryAckOutcome.status === "completed") {
        assert.equal(
          commentaryAckOutcome.replyBody,
          '{"verdict":"PASS","afterCommentaryAck":true}',
        );
      }
      assert.equal(
        commentaryAckPaneStillOpen,
        true,
        "working ACK with commentary followed by transient idle must keep worker pane open",
      );
      assert.deepEqual(control.getOpenPanes(), []);
    } finally {
      cp.cleanup();
    }
  });

  it("gates completion on fresh non-empty targetArtifactPath or custom isCompletionReady with honest timer polling", async () => {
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
          // Background check starts -> transient idle + 0-byte/whitespace placeholder + ACK-only reply + PTY logs must NOT short-circuit
          writeFileSync(artifactPath, "", "utf8");
          ctx.appendOutput("Turn 1: running background checks...\n");
          ctx.setReply(`ACK ${tag}`);
          ctx.setState("idle");
          await sleep(20);
          writeFileSync(artifactPath, "   \n\t  ", "utf8");
          ctx.setState("done");
          await sleep(20);
          paneOpenBeforeArtifact = control
            .getOpenPanes()
            .includes(ctx.handle.paneId);
          ctx.appendOutput("evidence written\n");
          writeFileSync(
            artifactPath,
            JSON.stringify({ evidence: { checkoutSha: "abc123", cleanCheckout: true } }),
            "utf8",
          );
          ctx.setReply('{"evidence":{"checkoutSha":"abc123","cleanCheckout":true}}');
          ctx.setState("idle");
        },
      });

      const dispatcher = makeHerdrTestDispatcher({
        runId: "run-multiturn-artifact",
        controlPlane: cp.controlPlane,
        timeouts: {
          ackTimeoutMs: 100,
          completionTimeoutMs: 400,
          completionPollIntervalMs: 15,
        },
        transport,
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
      assert.equal(
        paneOpenBeforeArtifact,
        true,
        "pane must stay open across interim reply and transient idle/done until targetArtifactPath is non-empty",
      );
      assert.equal(
        "evidence" in JSON.parse(readFileSync(artifactPath, "utf8")),
        true,
      );
      assert.deepEqual(control.getOpenPanes(), []);

      // Passing BOTH non-empty wrong-schema targetArtifactPath ("verification") AND isCompletionReady must keep pane alive until valid "evidence" JSON is written
      const seenContexts: CompletionReadinessContext[] = [];
      const schemaArtifactPath = join(
        artifactDir,
        "verifier-schema-artifact.json",
      );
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
        ctx.setReply(
          '{"evidence":{"checkoutSha":"def456","cleanCheckout":true}}',
        );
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

      // Custom isCompletionReady without targetArtifactPath or patmat reply falls back to normalized pane output
      control.setAgentHandler(async (ctx) => {
        const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
        ctx.setState("working");
        ctx.setCard({ doing: `ACK ${tag}` });
        await sleep(10);
        ctx.appendOutput("CUSTOM_SIGNAL_COMPLETE");
        ctx.setState("idle");
      });
      const customOnlyOutcome = await dispatcher.dispatchRole({
        ticketId: "t-art-custom-only",
        role: "Verifier",
        seatId: "ver-gemini",
        attempt: 1,
        cwd: "/tmp/wt/t-art-custom-only",
        subject: "Verify custom predicate fallback",
        prompt: "Signal via pane output",
        isCompletionReady: (readiness) =>
          readiness.paneOutput?.includes("CUSTOM_SIGNAL_COMPLETE") === true,
      });
      assert.equal(customOnlyOutcome.status, "completed");
      if (customOnlyOutcome.status === "completed") {
        assert.match(customOnlyOutcome.replyBody, /CUSTOM_SIGNAL_COMPLETE/);
      }
      assert.deepEqual(control.getOpenPanes(), []);

      // Pre-existing stale artifact from prior failed attempt / Primary tier must NOT short-circuit completion
      const staleArtifactPath = join(artifactDir, "stale-prior-artifact.json");
      writeFileSync(
        staleArtifactPath,
        JSON.stringify({ stale: true, from: "prior-attempt" }),
        "utf8",
      );
      let paneOpenDuringStaleArtifact = false;
      control.setAgentHandler(async (ctx) => {
        const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
        ctx.setState("working");
        ctx.setCard({ doing: `ACK ${tag}` });
        await sleep(10);
        ctx.appendOutput("Turn 1: running checks while stale artifact exists\n");
        ctx.setReply(`ACK ${tag}`);
        ctx.setState("idle");
        await sleep(25);
        paneOpenDuringStaleArtifact = control
          .getOpenPanes()
          .includes(ctx.handle.paneId);
        writeFileSync(
          staleArtifactPath,
          JSON.stringify({ fresh: true, from: "current-attempt" }),
          "utf8",
        );
        ctx.setState("idle");
      });
      const staleOutcome = await dispatcher.dispatchRole({
        ticketId: "t-art-stale",
        role: "Verifier",
        seatId: "ver-gemini",
        attempt: 2,
        cwd: "/tmp/wt/t-art-stale",
        subject: "Verify baselined artifact gate",
        prompt: "Overwrite stale artifact with fresh evidence",
        targetArtifactPath: staleArtifactPath,
      });
      assert.equal(staleOutcome.status, "completed");
      assert.equal(
        paneOpenDuringStaleArtifact,
        true,
        "pre-existing non-empty targetArtifactPath must NOT short-circuit before current dispatch overwrites it",
      );
      if (staleOutcome.status === "completed") {
        assert.equal(
          staleOutcome.replyBody,
          JSON.stringify({ fresh: true, from: "current-attempt" }),
        );
      }
      assert.deepEqual(control.getOpenPanes(), []);

      // Primary -> Secondary tier fallback reuses targetArtifactPath: Secondary must receive the path in its handoff prompt and wait until it overwrites Primary's stale file
      const fallbackArtifactPath = join(
        artifactDir,
        "primary-secondary-artifact.json",
      );
      let secondarySawTargetPath = false;
      let secondaryPaneOpenDuringStale = false;
      const fallbackDispatcher = makeHerdrTestDispatcher({
        runId: "run-multiturn-artifact",
        controlPlane: cp.controlPlane,
        timeouts: {
          ackTimeoutMs: 100,
          completionTimeoutMs: 400,
          completionPollIntervalMs: 15,
        },
        transport,
        creatorPaneId: "w1:p1",
        tierFallback: {
          shouldFallback: (trigger) =>
            trigger.failureStatus === "execution_failed",
          buildMode: (trigger) => ({
            track: "soft",
            handoff: createSoftHandoff({
              runId: "run-multiturn-artifact",
              role: trigger.role,
              ticketId: "t-art-fallback",
              fromTier: "primary",
              toTier: "secondary",
              reason: trigger.reason,
              progressSummary: "Primary tier exhausted after partial artifact write",
              nextSteps: ["Overwrite target artifact with verified evidence"],
              artifactPointers: [],
              resumeTarget: { kind: "workspace", workspaceRef: trigger.cwd },
              createdAt: "2026-12-06T10:00:00.000Z",
            }),
          }),
        },
      });
      control.setAgentHandler(async (ctx) => {
        const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
        ctx.setState("working");
        ctx.setCard({ doing: `ACK ${tag}` });
        await sleep(10);
        if (ctx.request.cli === "gemini") {
          writeFileSync(
            fallbackArtifactPath,
            JSON.stringify({ partial: true, tier: "primary" }),
            "utf8",
          );
          ctx.setReply("Error: insufficient_quota (usage_limit_reached)");
          ctx.setState("blocked");
          return;
        }
        secondarySawTargetPath = ctx.body.includes(
          `Target artifact path: ${fallbackArtifactPath}`,
        );
        ctx.setState("idle");
        await sleep(25);
        secondaryPaneOpenDuringStale = control
          .getOpenPanes()
          .includes(ctx.handle.paneId);
        writeFileSync(
          fallbackArtifactPath,
          JSON.stringify({ verified: true, tier: "secondary" }),
          "utf8",
        );
        ctx.setState("idle");
      });
      const fallbackOutcome = await fallbackDispatcher.dispatchRole({
        ticketId: "t-art-fallback",
        role: "Verifier",
        seatId: "ver-gemini",
        attempt: 1,
        cwd: "/tmp/wt/t-art-fallback",
        subject: "Verify fallback artifact baseline",
        prompt: "Write fresh verifier artifact",
        targetArtifactPath: fallbackArtifactPath,
      });
      assert.equal(fallbackOutcome.status, "completed");
      assert.equal(secondarySawTargetPath, true);
      assert.equal(
        secondaryPaneOpenDuringStale,
        true,
        "Secondary tier must NOT short-circuit on Primary tier's stale targetArtifactPath",
      );
      if (fallbackOutcome.status === "completed") {
        assert.equal(fallbackOutcome.downgraded, true);
        assert.equal(
          fallbackOutcome.replyBody,
          JSON.stringify({ verified: true, tier: "secondary" }),
        );
      }
      assert.deepEqual(control.getOpenPanes(), []);

      // Synchronous Herdr runner returning immediate timeout OR { ok: true, state: "unknown", satisfied: false } on resume-wait still backs off via real setTimeout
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
        const { transport: syncTransport } = createContractHerdrTransport({
          identity: {
            agent: "gemini",
            fullName,
            shortName: "verifier-ver-gemini",
            role: "Verifier",
            paneId: "w5:p5",
          },
          tabId: "w5:t5",
          doing: `ACK ${tag}`,
          onWait: (args, _callIndex, waitJson) => {
            const wantsIdle = args.includes("idle");
            if (!wantsIdle && resumePollCount === 0) {
              resumePollCount += 1;
              return waitJson("working");
            }
            if (!wantsIdle) {
              resumePollCount += 1;
              return resumeMode === "unknown_unsatisfied"
                ? waitJson("unknown")
                : liveCmdFail("timed out", { exitCode: 124, timedOut: true });
            }
            return waitJson("idle");
          },
          onReadPane: () => "evidence written",
        });
        const timer = setTimeout(() => {
          writeFileSync(syncArtifactPath, '{"evidence":{"ok":true}}', "utf8");
        }, 35);
        try {
          const syncDispatcher = makeHerdrTestDispatcher({
            runId: "run-multiturn-artifact",
            controlPlane: cp.controlPlane,
            transport: syncTransport,
            creatorPaneId: "w5:p1",
            timeouts: {
              ackTimeoutMs: 100,
              completionTimeoutMs: 300,
              completionPollIntervalMs: 15,
            },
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

  it("handles fast live replies, parallel creator-pane envelope isolation, Turn-1 --re mentions, and roster_done_tag JSON extraction", async () => {
    const cp = makeControlPlane("run-live-framing");
    const makeLiveDispatcher = (
      transport: ReturnType<typeof createHerdrPatmatTransport>,
      configOverrides: Partial<LinearModeConfig["roles"]> = {},
    ) =>
      makeHerdrTestDispatcher({
        runId: "run-live-framing",
        config: makeDispatcherConfig(configOverrides),
        controlPlane: cp.controlPlane,
        timeouts: {
          ackTimeoutMs: 100,
          completionTimeoutMs: 250,
          completionPollIntervalMs: 10,
        },
        transport,
      });

    try {
      // 1. Fast live reply arriving during ask / before ackWait & verifyFormattedTagAck completes
      let fastReplied = false;
      const fastTag = "[linear-mode run=run-live-framing ticket=t-fast attempt=1 seat=rev-codex]";
      const fastFullName = "run-live-framing:t-fast:rev-codex:a1";
      const { transport: fastTransport } = createContractHerdrTransport({
        identity: {
          agent: "codex",
          fullName: fastFullName,
          shortName: "reviewer-rev-codex",
          role: "Reviewer",
          paneId: "w4:p31",
        },
        tabId: "w4:t31",
        doing: `ACK ${fastTag}`,
        onAsk: () => {
          fastReplied = true;
          return "ask-fast-1";
        },
        onWait: (_args, _callIndex, waitJson) => waitJson("done"),
        onReadPane: (paneId) => {
          if (paneId === "w4:p1") {
            return fastReplied
              ? `coord ready\n[pat&mat from=${fastFullName} re=ask-fast-1]\n{"verdict":"PASS","fast":true}`
              : "coord ready";
          }
          return "codex ready";
        },
      });
      const fastRes = await makeLiveDispatcher(fastTransport).dispatchRole({
        ticketId: "t-fast",
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: "/tmp/wt/t-fast",
        subject: "Fast review",
        prompt: "Review fast",
      });
      assert.equal(fastRes.status, "completed");
      if (fastRes.status === "completed") {
        assert.deepEqual(JSON.parse(fastRes.replyBody), {
          verdict: "PASS",
          fast: true,
        });
      }

      // 2. Two parallel blind Reviewers sharing creatorPaneId isolate [pat&mat ... re=<askId>] envelopes cleanly
      const seatConfig: Record<
        string,
        {
          readonly seat: string;
          readonly agent: string;
          readonly askId: string;
        }
      > = {
        "run-live-framing:t-par:rev-a:a1": {
          seat: "rev-a",
          agent: "codex",
          askId: "ask-rev-1",
        },
        "run-live-framing:t-par:rev-b:a1": {
          seat: "rev-b",
          agent: "claude",
          askId: "ask-rev-10",
        },
      };
      const paneToTabId = new Map<string, string>();
      const paneToIdentity = new Map<string, ContractAgentIdentity>();
      const fullNameToIdentity = new Map<string, ContractAgentIdentity>();
      const waitTargets: string[] = [];
      const askedFullNames = new Set<string>();
      let nextTabIdx = 0;
      const orderedTabs = [
        { tabId: "w4:t41", paneId: "w4:p41" },
        { tabId: "w4:t42", paneId: "w4:p42" },
      ];
      const sharedCreatorPane = [
        `<hc>[pat&mat from=run-live-framing:t-par:rev-a:a1 subject="[linear-mode run=run-live-framing ticket=t-par attempt=1 seat=rev-a] Review" re=ask-rev-1]`,
        `{"seatId":"rev-a","verdict":"PASS","defects":[]}`,
        `</hc>`,
        `coordinator> waiting for sibling seat...`,
        `[pat&mat from=run-live-framing:t-par:rev-b:a1 re=ask-rev-10]`,
        `{"seatId":"rev-b","verdict":"FAIL","defects":[{"id":"d1"}]}`,
      ].join("\n");
      const readCliFlag = (args: readonly string[], flag: string): string => {
        const idx = args.indexOf(flag);
        return (idx >= 0 ? args[idx + 1] : undefined) ?? "";
      };
      const parallelTransport = createHerdrPatmatTransport({
        defaultTimeoutMs: 2_000,
        runner: (cmd, args) => {
          if (cmd === "herdr" && args[0] === "status") {
            return liveCmdOk("ok");
          }
          if (cmd === "herdr" && args[0] === "tab" && args[1] === "create") {
            const slot = orderedTabs[nextTabIdx];
            nextTabIdx += 1;
            if (slot === undefined) {
              return liveCmdFail("No tab slot remaining");
            }
            paneToTabId.set(slot.paneId, slot.tabId);
            return liveCmdOk(makeContractTabCreateJson(slot.tabId, slot.paneId));
          }
          if (cmd === "herdr" && args[0] === "agent" && args[1] === "start") {
            const fullName = args[2] ?? "";
            const seatInfo = seatConfig[fullName];
            const paneId = readCliFlag(args, "--pane");
            const agent = readCliFlag(args, "--kind") || seatInfo?.agent || "";
            if (seatInfo === undefined || paneId === "" || agent === "") {
              return liveCmdFail(`Invalid agent start args: ${args.join(" ")}`);
            }
            const identity: ContractAgentIdentity = {
              agent,
              fullName,
              shortName: `reviewer-${seatInfo.seat}`,
              role: "Reviewer",
              paneId,
            };
            paneToIdentity.set(paneId, identity);
            fullNameToIdentity.set(fullName, identity);
            return liveCmdOk(makeContractAgentStartJson(identity, "idle"));
          }
          if (cmd === "patmat" && args[0] === "ask") {
            const target = args[1] ?? "";
            askedFullNames.add(target);
            return liveCmdOk(seatConfig[target]?.askId ?? "ask-unknown");
          }
          if (cmd === "patmat" && args[0] === "who") {
            return liveCmdOk(
              JSON.stringify(
                [...paneToIdentity.values()].map((identity) => {
                  const seat = seatConfig[identity.fullName]?.seat ?? "unknown";
                  return makeContractRosterEntry({
                    ...identity,
                    tabId: paneToTabId.get(identity.paneId) ?? "w4:t0",
                    agentStatus: "done",
                    doing: `ACK [linear-mode run=run-live-framing ticket=t-par attempt=1 seat=${seat}]`,
                  });
                }),
              ),
            );
          }
          if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
            const target = args[2] ?? "";
            waitTargets.push(target);
            const identity =
              paneToIdentity.get(target) ?? fullNameToIdentity.get(target);
            if (identity === undefined) {
              return liveCmdFail(`Unknown agent wait target: ${target}`);
            }
            return liveCmdOk(makeContractAgentWaitJson(identity, "done"));
          }
          if (cmd === "herdr" && args[0] === "pane" && args[1] === "read") {
            if (args[2] === "w4:p1") {
              return liveCmdOk(
                askedFullNames.size > 0
                  ? `coord baseline\n${sharedCreatorPane}`
                  : "coord baseline",
              );
            }
            return liveCmdOk("worker ready");
          }
          if (
            (cmd === "patmat" && args[0] === "dismiss") ||
            (cmd === "herdr" && args[0] === "pane" && args[1] === "close")
          ) {
            return liveCmdOk("ok");
          }
          return liveCmdFail(`Unexpected command: ${cmd} ${args.join(" ")}`);
        },
      });
      const parallelDispatcher = makeLiveDispatcher(parallelTransport, {
        Reviewer: [
          {
            seatId: "rev-a",
            primary: { cli: "codex", model: "gpt-5.4", afkArgs: "auto", reasoningBudget: "high" },
            secondary: { cli: "grok", model: "grok-4", afkArgs: "auto", reasoningBudget: "auto" },
          },
          {
            seatId: "rev-b",
            primary: { cli: "claude", model: "claude-opus-4-6", afkArgs: "auto", reasoningBudget: "high" },
            secondary: { cli: "grok", model: "grok-4", afkArgs: "auto", reasoningBudget: "auto" },
          },
        ],
      });
      const [revARes, revBRes] = await Promise.all([
        parallelDispatcher.dispatchRole({
          ticketId: "t-par",
          role: "Reviewer",
          seatId: "rev-a",
          attempt: 1,
          cwd: "/tmp/wt/t-par",
          subject: "Review A",
          prompt: "Audit A",
        }),
        parallelDispatcher.dispatchRole({
          ticketId: "t-par",
          role: "Reviewer",
          seatId: "rev-b",
          attempt: 1,
          cwd: "/tmp/wt/t-par",
          subject: "Review B",
          prompt: "Audit B",
        }),
      ]);
      assert.equal(revARes.status, "completed");
      assert.equal(revBRes.status, "completed");
      assert.equal(
        fullNameToIdentity.get("run-live-framing:t-par:rev-a:a1")?.agent,
        "codex",
      );
      assert.equal(
        fullNameToIdentity.get("run-live-framing:t-par:rev-b:a1")?.agent,
        "claude",
      );
      assert.equal(
        waitTargets.every((target) => paneToIdentity.has(target)),
        true,
        "herdr agent wait must address real pane_id handles",
      );
      if (revARes.status === "completed" && revBRes.status === "completed") {
        assert.notEqual(revARes.paneId, revBRes.paneId);
        assert.deepEqual(JSON.parse(revARes.replyBody), {
          seatId: "rev-a",
          verdict: "PASS",
          defects: [],
        });
        assert.deepEqual(JSON.parse(revBRes.replyBody), {
          seatId: "rev-b",
          verdict: "FAIL",
          defects: [{ id: "d1" }],
        });
      }

      // 3. Turn-1 --re <askId> mention, bare/unclosed ACK + trailing status/prompt, & Turn-2 shell echo never short-circuit
      for (const [ackIdx, ackMode] of [
        "bare_ack",
        "unclosed_ack_with_prompt",
      ].entries()) {
        const reTurns = createTwoTurnWaitHandler();
        const ticketId = ackMode === "bare_ack" ? "t-re" : "t-re-unclosed";
        const askId = ackMode === "bare_ack" ? "ask-re-9" : "ask-re-10";
        const paneId = ackMode === "bare_ack" ? "w4:p51" : "w4:p52";
        const tabId = ackMode === "bare_ack" ? "w4:t51" : "w4:t52";
        const reTag = `[linear-mode run=run-live-framing ticket=${ticketId} attempt=1 seat=impl-1]`;
        const reFullName = `run-live-framing:${ticketId}:impl-1:a1`;
        const turn1AckEnvelope =
          ackMode === "bare_ack"
            ? `[pat&mat from=${reFullName} re=${askId}]\nACK ${reTag}`
            : `[pat&mat from=${reFullName} re=${askId}]\nACK ${reTag}\nstatus: idle\n❯`;
        const { transport: reTransport } = createContractHerdrTransport({
          identity: {
            agent: "codex",
            fullName: reFullName,
            shortName: "implementer-impl-1",
            role: "Implementer",
            paneId,
          },
          tabId,
          doing: `ACK ${reTag}`,
          onAsk: () => askId,
          onWait: reTurns.onWait,
          onReadPane: (targetPaneId) => {
            const turn = reTurns.getTurn();
            if (targetPaneId === paneId) {
              if (turn === 1) {
                return `Plan: after tests finish I will call patmat reply --re ${askId} '<json>'`;
              }
              if (turn >= 2) {
                return `Plan: after tests finish I will call patmat reply --re ${askId} '<json>'\n$ patmat reply --re ${askId} '{"ok":true,"turn":2}'\nReplied.`;
              }
              return "codex started";
            }
            if (targetPaneId === "w4:p1") {
              if (turn === 1) {
                return turn1AckEnvelope;
              }
              if (turn >= 2) {
                return `${turn1AckEnvelope}\n[pat&mat from=${reFullName} re=${askId}]\n{"ok":true,"turn":2,"case":${ackIdx}}\n❯`;
              }
            }
            return "";
          },
        });
        const reRes = await makeLiveDispatcher(reTransport).dispatchRole({
          ticketId,
          role: "Implementer",
          seatId: "impl-1",
          attempt: 1,
          cwd: `/tmp/wt/${ticketId}`,
          subject: "Implement with --re mention",
          prompt: "Run tests then patmat reply",
        });
        assert.equal(reRes.status, "completed");
        assert.equal(
          reTurns.getTurn(),
          2,
          `Turn-1 (${ackMode}) must NOT complete early before Turn 2 reply arrives`,
        );
        if (reRes.status === "completed") {
          assert.deepEqual(JSON.parse(reRes.replyBody), {
            ok: true,
            turn: 2,
            case: ackIdx,
          });
        }
      }

      // 4. roster_done_tag with preceding Turn-1 PTY logs + final JSON line extracts clean parseable JSON
      const rosterTurns = createTwoTurnWaitHandler({ turn1Status: "done" });
      const rosterTag = "[linear-mode run=run-live-framing ticket=t-roster attempt=1 seat=rev-codex]";
      const rosterFullName = "run-live-framing:t-roster:rev-codex:a1";
      const { transport: rosterTransport } = createContractHerdrTransport({
        identity: {
          agent: "codex",
          fullName: rosterFullName,
          shortName: "reviewer-rev-codex",
          role: "Reviewer",
          paneId: "w4:p61",
        },
        tabId: "w4:t61",
        doing: () =>
          rosterTurns.getTurn() >= 2 ? `DONE ${rosterTag}` : `ACK ${rosterTag}`,
        onWait: rosterTurns.onWait,
        onReadPane: (paneId) => {
          if (paneId !== "w4:p61") return "";
          const turn = rosterTurns.getTurn();
          if (turn === 0) return "codex ready";
          const turn1Logs =
            "Inspecting diff...\nChecking function foo() { return 1; }\nRunning static checks...";
          return turn >= 2
            ? `${turn1Logs}\n{"verdict":"PASS","nested":{"ok":true}}`
            : turn1Logs;
        },
      });
      const rosterRes = await makeLiveDispatcher(rosterTransport).dispatchRole({
        ticketId: "t-roster",
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: "/tmp/wt/t-roster",
        subject: "Review roster done JSON",
        prompt: "Inspect diff",
      });
      assert.equal(rosterRes.status, "completed");
      assert.equal(rosterTurns.getTurn(), 2);
      if (rosterRes.status === "completed") {
        assert.deepEqual(JSON.parse(rosterRes.replyBody), {
          verdict: "PASS",
          nested: { ok: true },
        });
      }
    } finally {
      cp.cleanup();
    }
  });

  it("completes single-shot patmat_reply payloads immediately, allows patmat reply fallback over stale targetArtifactPath, and propagates non-ENOENT artifact I/O errors", async () => {
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });
    const cp = makeControlPlane("run-reply-artifact-edge");
    const artifactDir = mkdtempSync(join(tmpdir(), "lm-edge-artifact-"));
    try {
      const { transport, control } = createInMemoryTransport({});
      const dispatcher = makeHerdrTestDispatcher({
        runId: "run-reply-artifact-edge",
        controlPlane: cp.controlPlane,
        transport,
        creatorPaneId: "w1:p1",
      });

      // 5a. Single-shot patmat_reply carrying <tag> + full payload (without patmat_card) completes immediately
      control.setAgentHandler((ctx) => {
        const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
        ctx.setReply(`${tag}\n{"verdict":"PASS","singleShot":true}`);
        ctx.setState("done");
      });
      const singleShotRes = await dispatcher.dispatchRole({
        ticketId: "t-ss-1",
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: "/tmp/wt/t-ss-1",
        subject: "Single-shot reply",
        prompt: "Reply with tag and JSON",
      });
      assert.equal(singleShotRes.status, "completed");
      if (singleShotRes.status === "completed") {
        assert.deepEqual(JSON.parse(singleShotRes.replyBody), {
          verdict: "PASS",
          singleShot: true,
        });
      }

      // 5b. ACK-only patmat_reply variants ("acknowledged <tag>", "<tag>") + transient done still wait for real payload
      for (const [idx, buildAck] of [
        (tag: string) => `acknowledged ${tag}`,
        (tag: string) => tag,
      ].entries()) {
        let stayedOpen = false;
        control.setAgentHandler(async (ctx) => {
          const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
          ctx.setReply(buildAck(tag));
          ctx.setState("done");
          await sleep(25);
          stayedOpen = control.getOpenPanes().includes(ctx.handle.paneId);
          ctx.setState("working");
          await sleep(10);
          ctx.setReply(`{"verdict":"PASS","ackVariant":${idx}}`);
          ctx.setState("done");
        });
        const ackRes = await dispatcher.dispatchRole({
          ticketId: `t-ack-var-${idx}`,
          role: "Reviewer",
          seatId: "rev-codex",
          attempt: 1,
          cwd: `/tmp/wt/t-ack-var-${idx}`,
          subject: "ACK variant",
          prompt: "Wait after ACK",
        });
        assert.equal(ackRes.status, "completed");
        assert.equal(stayedOpen, true, `ACK variant ${idx} must wait for real reply`);
        if (ackRes.status === "completed") {
          assert.equal(ackRes.replyBody, `{"verdict":"PASS","ackVariant":${idx}}`);
        }
      }

      // 6a. targetArtifactPath set with stale Primary artifact + workspace-write Codex unable to write file completes via patmat reply (never returning stale artifact)
      const staleFallbackPath = join(artifactDir, "stale-primary-unwritable.json");
      const staleContent = JSON.stringify({ stale: true, from: "primary-tier" });
      writeFileSync(staleFallbackPath, staleContent, "utf8");
      let paneOpenBeforeReply = false;
      control.setAgentHandler(async (ctx) => {
        const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
        ctx.setState("working");
        ctx.setCard({ doing: `ACK ${tag}` });
        await sleep(10);
        ctx.appendOutput("Cannot write targetArtifactPath outside workspace-write sandbox\n");
        ctx.setState("idle");
        await sleep(25);
        paneOpenBeforeReply = control.getOpenPanes().includes(ctx.handle.paneId);
        ctx.setReply('{"fresh":true,"via":"patmat_reply"}');
        ctx.setState("done");
      });
      const replyFallbackRes = await dispatcher.dispatchRole({
        ticketId: "t-art-reply-fb",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-art-reply-fb",
        subject: "Workspace-write fallback",
        prompt: "Complete via patmat reply when targetArtifactPath is outside sandbox",
        targetArtifactPath: staleFallbackPath,
      });
      assert.equal(replyFallbackRes.status, "completed");
      assert.equal(paneOpenBeforeReply, true);
      if (replyFallbackRes.status === "completed") {
        assert.equal(
          replyFallbackRes.replyBody,
          '{"fresh":true,"via":"patmat_reply"}',
        );
      }
      assert.equal(readFileSync(staleFallbackPath, "utf8"), staleContent);

      // 6b. Live Herdr creator-pane patmat reply fallback when stale targetArtifactPath is untouched
      const liveStalePath = join(artifactDir, "live-stale-primary.json");
      writeFileSync(liveStalePath, staleContent, "utf8");
      let liveFallbackSent = false;
      const liveFbTag = "[linear-mode run=run-reply-artifact-edge ticket=t-live-fb attempt=1 seat=impl-1]";
      const liveFbName = "run-reply-artifact-edge:t-live-fb:impl-1:a1";
      const { transport: liveFbTransport } = createContractHerdrTransport({
        identity: {
          agent: "codex",
          fullName: liveFbName,
          shortName: "implementer-impl-1",
          role: "Implementer",
          paneId: "w4:p71",
        },
        tabId: "w4:t71",
        doing: `ACK ${liveFbTag}`,
        onAsk: () => {
          liveFallbackSent = true;
          return "ask-live-fb-1";
        },
        onWait: (_args, _callIndex, waitJson) => waitJson("done"),
        onReadPane: (paneId) =>
          paneId === "w4:p1" && liveFallbackSent
            ? `[pat&mat from=${liveFbName} re=ask-live-fb-1]\n{"fresh":true,"via":"live_creator_reply"}`
            : "",
      });
      const liveFbRes = await makeHerdrTestDispatcher({
        runId: "run-reply-artifact-edge",
        controlPlane: cp.controlPlane,
        timeouts: {
          ackTimeoutMs: 100,
          completionTimeoutMs: 250,
          completionPollIntervalMs: 10,
        },
        transport: liveFbTransport,
      }).dispatchRole({
        ticketId: "t-live-fb",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-live-fb",
        subject: "Live Herdr reply fallback",
        prompt: "Return via patmat reply",
        targetArtifactPath: liveStalePath,
      });
      assert.equal(liveFbRes.status, "completed");
      if (liveFbRes.status === "completed") {
        assert.equal(
          liveFbRes.replyBody,
          '{"fresh":true,"via":"live_creator_reply"}',
        );
      }

      // 7. Non-ENOENT I/O error (EACCES) on targetArtifactPath: post-write fails cleanly, and pre-existing EACCES fails fast with 0 spawns
      if (process.getuid?.() !== 0) {
        const unreadablePath = join(artifactDir, "unreadable-artifact.json");
        const preUnreadablePath = join(artifactDir, "pre-unreadable-artifact.json");
        try {
          control.setAgentHandler(async (ctx) => {
            const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
            ctx.setState("working");
            ctx.setCard({ doing: `ACK ${tag}` });
            await sleep(10);
            ctx.appendOutput("interim pane log that must never be returned\n");
            writeFileSync(unreadablePath, '{"hidden":true}', "utf8");
            chmodSync(unreadablePath, 0o000);
            ctx.setState("idle");
          });
          const ioErrRes = await dispatcher.dispatchRole({
            ticketId: "t-art-eacces",
            role: "Verifier",
            seatId: "ver-gemini",
            attempt: 1,
            cwd: "/tmp/wt/t-art-eacces",
            subject: "Unreadable artifact",
            prompt: "Write artifact",
            targetArtifactPath: unreadablePath,
          });
          assert.equal(ioErrRes.status, "failed");
          if (ioErrRes.status === "failed") {
            assert.equal(ioErrRes.code, "execution_failed");
            assert.match(ioErrRes.reason, /EACCES|permission denied/i);
          }
          assert.deepEqual(control.getOpenPanes(), []);

          writeFileSync(preUnreadablePath, '{"stale":true}', "utf8");
          chmodSync(preUnreadablePath, 0o000);
          const { transport: preErrTransport, commands: preErrCommands } =
            createContractHerdrTransport({
              identity: {
                agent: "gemini",
                fullName: "run-reply-artifact-edge:t-art-eacces-pre:ver-gemini:a1",
                shortName: "verifier-ver-gemini",
                role: "Verifier",
                paneId: "w4:p72",
              },
              tabId: "w4:t72",
              onWait: (_args, _callIndex, waitJson) => waitJson("done"),
            });
          const preErrRes = await makeHerdrTestDispatcher({
            runId: "run-reply-artifact-edge",
            controlPlane: cp.controlPlane,
            transport: preErrTransport,
          }).dispatchRole({
            ticketId: "t-art-eacces-pre",
            role: "Verifier",
            seatId: "ver-gemini",
            attempt: 1,
            cwd: "/tmp/wt/t-art-eacces-pre",
            subject: "Pre-existing unreadable artifact",
            prompt: "Must fail before spawning pane",
            targetArtifactPath: preUnreadablePath,
          });
          assert.equal(preErrRes.status, "failed");
          if (preErrRes.status === "failed") {
            assert.equal(preErrRes.code, "execution_failed");
            assert.match(preErrRes.reason, /EACCES|permission denied/i);
          }
          assert.deepEqual(
            preErrCommands,
            [],
            "pre-existing EACCES on targetArtifactPath must fail before any herdr tab/agent spawn",
          );
        } finally {
          for (const locked of [unreadablePath, preUnreadablePath]) {
            try {
              chmodSync(locked, 0o644);
            } catch {
              // File may not exist if test failed before creation.
            }
          }
        }
      }
    } finally {
      rmSync(artifactDir, { recursive: true, force: true });
      cp.cleanup();
    }
  });

  it("strips trailing CLI prompts around live JSON, blocks stale Primary REPLY on TUI redraw/scrollback, and honors targetArtifactPath in host-native dispatch", async () => {
    const cp = makeControlPlane("run-prompt-redraw-native");
    const artifactDir = mkdtempSync(join(tmpdir(), "lm-native-artifact-"));
    const makeLiveDispatcher = (
      transport: ReturnType<typeof createHerdrPatmatTransport>,
    ) =>
      makeHerdrTestDispatcher({
        runId: "run-prompt-redraw-native",
        controlPlane: cp.controlPlane,
        transport,
      });

    try {
      // A. Unclosed [pat&mat ...] + trailing ❯ prompt, static TUI footer, multiline REPLY, bare DONE + prompt, roster_done_tag, and scrollback/header redraw
      const promptScenarios: readonly {
        readonly id: string;
        readonly ticketId: string;
        readonly askId: string;
        readonly expected: Record<string, unknown>;
        readonly rosterDoneAfterAsk?: boolean;
        readonly buildPanes: (ctx: {
          readonly fullName: string;
          readonly askId: string;
          readonly tag: string;
          readonly json: string;
          readonly prettyJson: string;
        }) => {
          readonly beforeCreator?: string;
          readonly afterCreator?: string;
          readonly afterWorker?: string;
        };
      }[] = [
        {
          id: "creator_unclosed",
          ticketId: "t-pr-env",
          askId: "ask-pr-1",
          expected: { verdict: "PASS", source: "unclosed-envelope" },
          buildPanes: ({ fullName, askId, prettyJson }) => ({
            afterCreator: [
              "coord ready",
              `[pat&mat from=${fullName} re=${askId}]`,
              prettyJson,
              "❯ ",
              "status: idle · 3k tok",
            ].join("\n"),
          }),
        },
        {
          id: "worker_multiline",
          ticketId: "t-pr-ml",
          askId: "ask-pr-2",
          expected: { verdict: "PASS", source: "multiline-reply" },
          buildPanes: ({ tag, prettyJson }) => ({
            afterWorker: [
              "codex ready",
              `REPLY ${tag}`,
              prettyJson,
              "codex> ",
            ].join("\n"),
          }),
        },
        {
          id: "roster_prompt",
          ticketId: "t-pr-roster",
          askId: "ask-pr-3",
          expected: { verdict: "PASS", source: "roster-done" },
          rosterDoneAfterAsk: true,
          buildPanes: ({ prettyJson }) => ({
            afterWorker: [
              "codex ready",
              "Turn 1: scanning diff { not json }",
              prettyJson,
              "codex> ",
            ].join("\n"),
          }),
        },
        {
          id: "creator_scrollback_prompt",
          ticketId: "t-pr-redraw-prompt",
          askId: "ask-pr-4",
          expected: { verdict: "PASS", source: "scrollback-prompt" },
          buildPanes: ({ fullName, askId, json }) => ({
            beforeCreator: "coord banner\nold-1\nold-2\n❯",
            afterCreator: [
              "[herdr top banner]",
              `[pat&mat from=${fullName} re=${askId}]`,
              json,
              "❯",
            ].join("\n"),
          }),
        },
        {
          id: "creator_static_footer",
          ticketId: "t-pr-static-footer",
          askId: "ask-pr-5",
          expected: { verdict: "PASS", source: "static-footer" },
          buildPanes: ({ fullName, askId, json }) => ({
            beforeCreator: "coord ready\n────────\n❯",
            afterCreator: [
              "coord ready",
              `[pat&mat from=${fullName} re=${askId}]`,
              json,
              "────────",
              "❯",
            ].join("\n"),
          }),
        },
        {
          id: "creator_static_footer_banner",
          ticketId: "t-pr-static-footer-banner",
          askId: "ask-pr-6",
          expected: { verdict: "PASS", source: "static-footer-banner" },
          buildPanes: ({ fullName, askId, json }) => ({
            beforeCreator: "coord ready\n────────\n❯",
            afterCreator: [
              "coord v2",
              `[pat&mat from=${fullName} re=${askId}]`,
              json,
              "────────",
              "❯",
            ].join("\n"),
          }),
        },
        {
          id: "worker_bare_done_codex",
          ticketId: "t-pr-done-codex",
          askId: "ask-pr-7",
          expected: { verdict: "PASS", source: "bare-done-codex" },
          buildPanes: ({ tag, json }) => ({
            afterWorker: ["codex ready", json, `DONE ${tag}`, "codex> "].join(
              "\n",
            ),
          }),
        },
        {
          id: "worker_bare_done_prompt",
          ticketId: "t-pr-done-prompt",
          askId: "ask-pr-8",
          expected: { verdict: "PASS", source: "bare-done-prompt" },
          buildPanes: ({ tag, json }) => ({
            afterWorker: ["codex ready", json, `DONE ${tag}`, "❯"].join("\n"),
          }),
        },
      ];

      for (const [idx, scenario] of promptScenarios.entries()) {
        let asked = false;
        const paneId = `w4:p${81 + idx}`;
        const tag = `[linear-mode run=run-prompt-redraw-native ticket=${scenario.ticketId} attempt=1 seat=rev-codex]`;
        const fullName = `run-prompt-redraw-native:${scenario.ticketId}:rev-codex:a1`;
        const panes = scenario.buildPanes({
          fullName,
          askId: scenario.askId,
          tag,
          json: JSON.stringify(scenario.expected),
          prettyJson: JSON.stringify(scenario.expected, null, 2),
        });
        const { transport } = createContractHerdrTransport({
          identity: {
            agent: "codex",
            fullName,
            shortName: "reviewer-rev-codex",
            role: "Reviewer",
            paneId,
          },
          tabId: `w4:t${81 + idx}`,
          doing: () =>
            scenario.rosterDoneAfterAsk === true && asked
              ? `DONE ${tag}`
              : `ACK ${tag}`,
          onAsk: () => {
            asked = true;
            return scenario.askId;
          },
          onWait: (_args, _callIndex, waitJson) => waitJson("done"),
          onReadPane: (targetPaneId) => {
            if (!asked) {
              return targetPaneId === "w4:p1"
                ? (panes.beforeCreator ?? "coord ready")
                : "codex ready";
            }
            if (targetPaneId === "w4:p1") {
              return panes.afterCreator ?? "coord ready";
            }
            return targetPaneId === paneId
              ? (panes.afterWorker ?? "codex ready")
              : "codex ready";
          },
        });
        const res = await makeLiveDispatcher(transport).dispatchRole({
          ticketId: scenario.ticketId,
          role: "Reviewer",
          seatId: "rev-codex",
          attempt: 1,
          cwd: `/tmp/wt/${scenario.ticketId}`,
          subject: `Prompt strip ${scenario.id}`,
          prompt: "Return JSON",
        });
        assert.equal(res.status, "completed");
        if (res.status === "completed") {
          assert.deepEqual(JSON.parse(res.replyBody), scenario.expected);
        }
      }

      // B. Stale Primary REPLY <tag> in creator/worker pane survives TUI scrollback/footer redraw (incl. static 2-line & 3-line footers) without short-circuiting Secondary on Turn 1
      const redrawCases: readonly {
        readonly id: string;
        readonly target: "creator" | "worker";
        readonly buildPanes: (ctx: {
          readonly fullName: string;
          readonly askId: string;
          readonly tag: string;
          readonly stalePrimaryBlock: string;
        }) => readonly [string, string, string];
      }[] = [
        {
          id: "scrollback_footer",
          target: "creator",
          buildPanes: ({ tag, stalePrimaryBlock }) => {
            const turn1 = `${stalePrimaryBlock}\nfooter: 12s\nfooter: 2k tok`;
            return [
              `top-scroll-0\n${stalePrimaryBlock}\nfooter: 10s\nfooter: 1k tok`,
              turn1,
              `${turn1}\nREPLY ${tag}\n{"from":"secondary","turn":2}\n❯ `,
            ];
          },
        },
        {
          id: "full_reflow",
          target: "creator",
          buildPanes: ({ tag, stalePrimaryBlock }) => {
            const turn1 = `rewritten-header\n${stalePrimaryBlock}\nrewritten-a\nrewritten-b\nrewritten-c`;
            return [
              `top-scroll-0\n${stalePrimaryBlock}\nfooter: 10s\nfooter: 1k tok`,
              turn1,
              `${turn1}\nREPLY ${tag}\n{"from":"secondary","turn":2}\n❯ `,
            ];
          },
        },
        {
          id: "three_line_footer",
          target: "creator",
          buildPanes: ({ fullName, askId, stalePrimaryBlock }) => [
            `top-scroll-0\n${stalePrimaryBlock}\nfooter-1: 10s\nfooter-2: 1k tok\nfooter-3: ❯`,
            `[herdr header]\n${stalePrimaryBlock}\nfooter-1: 12s\nfooter-2: 2k tok\nfooter-3: ❯`,
            `[herdr header]\n${stalePrimaryBlock}\n[pat&mat from=${fullName} re=${askId}]\n{"from":"secondary","turn":2}\nfooter-1: 15s\nfooter-2: 3k tok\nfooter-3: ❯`,
          ],
        },
        {
          id: "static_footer_inline",
          target: "creator",
          buildPanes: ({ fullName, askId, tag }) => [
            `coord v1\nREPLY ${tag} old\n────────\n❯`,
            `coord v2\nREPLY ${tag} old\n────────\n❯`,
            `coord v2\nREPLY ${tag} old\n[pat&mat from=${fullName} re=${askId}]\n{"from":"secondary","turn":2}\n────────\n❯`,
          ],
        },
        {
          id: "worker_stale_inline",
          target: "worker",
          buildPanes: ({ tag }) => [
            `claude v1\nREPLY ${tag} old\n────────\n❯`,
            `claude v2\nREPLY ${tag} old\n────────\n❯`,
            `claude v2\nREPLY ${tag} old\nREPLY ${tag} {"from":"secondary","turn":2}\n────────\n❯`,
          ],
        },
      ];

      for (const [redrawIdx, scenario] of redrawCases.entries()) {
        const turns = createTwoTurnWaitHandler();
        const ticketId = `t-redraw-${scenario.id}`;
        const askId = `ask-sec-${scenario.id}`;
        const tag = `[linear-mode run=run-prompt-redraw-native ticket=${ticketId} attempt=1 seat=impl-1]`;
        const fullName = `run-prompt-redraw-native:${ticketId}:impl-1:a1`;
        const paneId = `w4:p${91 + redrawIdx}`;
        const panes = scenario.buildPanes({
          fullName,
          askId,
          tag,
          stalePrimaryBlock: `REPLY ${tag}\n{"from":"primary","stale":true}`,
        });
        const { transport } = createContractHerdrTransport({
          identity: {
            agent: "claude",
            fullName,
            shortName: "implementer-impl-1",
            role: "Implementer",
            paneId,
          },
          tabId: `w4:t${91 + redrawIdx}`,
          doing: `ACK ${tag}`,
          onAsk: () => askId,
          onWait: turns.onWait,
          onReadPane: (targetPaneId) => {
            const activePaneId =
              scenario.target === "creator" ? "w4:p1" : paneId;
            if (targetPaneId !== activePaneId) {
              return targetPaneId === "w4:p1" ? "coord ready" : "claude ready";
            }
            return panes[turns.getTurn()] ?? panes[0];
          },
        });
        const secRes = await makeLiveDispatcher(transport).dispatchRole({
          ticketId,
          role: "Implementer",
          seatId: "impl-1",
          attempt: 1,
          cwd: `/tmp/wt/${ticketId}`,
          subject: "Secondary after TUI redraw",
          prompt: "Implement cleanly",
        });
        assert.equal(secRes.status, "completed");
        assert.equal(
          turns.getTurn(),
          2,
          `${scenario.id} must NOT short-circuit Secondary on Turn 1 with stale Primary REPLY`,
        );
        if (secRes.status === "completed") {
          assert.deepEqual(JSON.parse(secRes.replyBody), {
            from: "secondary",
            turn: 2,
          });
        }
      }

      // D. Stale ACK in optional non-contract doneWait.reply still waits on Turn 1 and falls through to detectLivePatmatReply on Turn 2
      const staleAckChannels: readonly {
        readonly channel: string;
        readonly rosterDoneOnTurn2?: boolean;
        readonly buildTurn2Creator?: (ctx: {
          readonly fullName: string;
          readonly askId: string;
          readonly json: string;
        }) => string;
        readonly buildTurn2Worker?: (ctx: {
          readonly tag: string;
          readonly json: string;
        }) => string;
      }[] = [
        {
          channel: "creator_envelope",
          buildTurn2Creator: ({ fullName, askId, json }) =>
            `coord ready\n[pat&mat from=${fullName} re=${askId}]\n${json}\n────────\n❯`,
        },
        {
          channel: "worker_reply_tag",
          buildTurn2Worker: ({ tag, json }) =>
            `codex ready\n${json}\nDONE ${tag}\ncodex> `,
        },
        {
          channel: "roster_done_tag",
          rosterDoneOnTurn2: true,
          buildTurn2Worker: ({ json }) => `codex ready\n${json}\ncodex> `,
        },
      ];

      for (const [ackChannelIdx, spec] of staleAckChannels.entries()) {
        const ticketId = `t-stale-ack-${spec.channel}`;
        const tag = `[linear-mode run=run-prompt-redraw-native ticket=${ticketId} attempt=1 seat=rev-codex]`;
        const fullName = `run-prompt-redraw-native:${ticketId}:rev-codex:a1`;
        const paneId = `w4:p${101 + ackChannelIdx}`;
        const askId = `ask-stale-ack-${ackChannelIdx}`;
        const expected = { verdict: "PASS", channel: spec.channel, turn: 2 };
        const json = JSON.stringify(expected);
        const identity: ContractAgentIdentity = {
          agent: "codex",
          fullName,
          shortName: "reviewer-rev-codex",
          role: "Reviewer",
          paneId,
        };
        const ackTurns = createTwoTurnWaitHandler({
          formatWait: (status) =>
            liveCmdOk(
              makeNonContractAgentWaitWithReplyJson(identity, status, `ACK ${tag}`),
            ),
        });
        const { transport } = createContractHerdrTransport({
          identity,
          tabId: `w4:t${101 + ackChannelIdx}`,
          doing: () =>
            spec.rosterDoneOnTurn2 === true && ackTurns.getTurn() >= 2
              ? `DONE ${tag}`
              : `ACK ${tag}`,
          onAsk: () => askId,
          onWait: ackTurns.onWait,
          onReadPane: (targetPaneId) => {
            if (targetPaneId === "w4:p1") {
              return ackTurns.getTurn() >= 2 && spec.buildTurn2Creator !== undefined
                ? spec.buildTurn2Creator({ fullName, askId, json })
                : "coord ready\n────────\n❯";
            }
            if (ackTurns.getTurn() < 2) {
              return "codex ready\nTurn 1: running checks...";
            }
            return spec.buildTurn2Worker !== undefined
              ? spec.buildTurn2Worker({ tag, json })
              : `codex ready\n${json}\ncodex> `;
          },
        });
        const ackRes = await makeLiveDispatcher(transport).dispatchRole({
          ticketId,
          role: "Reviewer",
          seatId: "rev-codex",
          attempt: 1,
          cwd: `/tmp/wt/${ticketId}`,
          subject: `Stale ACK fallthrough ${spec.channel}`,
          prompt: "Return JSON after Turn 2",
        });
        assert.equal(ackRes.status, "completed", `channel=${spec.channel}`);
        assert.equal(
          ackTurns.getTurn(),
          2,
          `stale ACK in doneWait.reply must wait on Turn 1 before completing via ${spec.channel}`,
        );
        if (ackRes.status === "completed") {
          assert.deepEqual(JSON.parse(ackRes.replyBody), expected);
        }
      }

      // C. Host-native role dispatch honors targetArtifactPath (fresh artifact > summary prose; stale artifact ignored; EACCES fails cleanly)
      let nativeHandler: () => { readonly ok: true; readonly output: string } = () => ({
        ok: true,
        output: "",
      });
      const nativeDispatcher = createRoleDispatcher({
        runId: "run-prompt-redraw-native",
        config: makeDispatcherConfig(),
        controlPlane: cp.controlPlane,
        expectedEpoch: 1,
        baseEnv: makeBaseEnv(),
        timeouts: { ackTimeoutMs: 100, completionTimeoutMs: 300 },
        transportContext: { env: { CLAUDE_CODE: "1" } },
        nativeRunner: {
          invoke: () => nativeHandler(),
        },
      });

      const freshNativePath = join(artifactDir, "native-fresh.json");
      nativeHandler = () => {
        writeFileSync(
          freshNativePath,
          JSON.stringify({ headSha: "a".repeat(40), fromArtifact: true }),
          "utf8",
        );
        return {
          ok: true,
          output: "Implementation complete; wrote structured JSON artifact.",
        };
      };
      const nativeFreshRes = await nativeDispatcher.dispatchRole({
        ticketId: "t-nat-fresh",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-nat-fresh",
        subject: "Native artifact",
        prompt: "Write targetArtifactPath",
        targetArtifactPath: freshNativePath,
      });
      assert.equal(nativeFreshRes.status, "completed");
      if (nativeFreshRes.status === "completed") {
        assert.equal(nativeFreshRes.mode, "host-native-subagent");
        assert.deepEqual(JSON.parse(nativeFreshRes.replyBody), {
          headSha: "a".repeat(40),
          fromArtifact: true,
        });
      }

      const staleNativePath = join(artifactDir, "native-stale.json");
      writeFileSync(staleNativePath, '{"stale":true}', "utf8");
      nativeHandler = () => ({
        ok: true,
        output: '{"fresh":true,"via":"native_output"}',
      });
      const nativeStaleRes = await nativeDispatcher.dispatchRole({
        ticketId: "t-nat-stale",
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: "/tmp/wt/t-nat-stale",
        subject: "Native stale fallback",
        prompt: "Return direct JSON",
        targetArtifactPath: staleNativePath,
      });
      assert.equal(nativeStaleRes.status, "completed");
      if (nativeStaleRes.status === "completed") {
        assert.deepEqual(JSON.parse(nativeStaleRes.replyBody), {
          fresh: true,
          via: "native_output",
        });
      }

      // Host-native subagent tagged / ACK-prefixed replies normalize cleanly to JSON
      const nativeNormCases: readonly {
        readonly id: string;
        readonly formatOutput: (tag: string, json: string) => string;
        readonly withStaleArtifact?: boolean;
      }[] = [
        {
          id: "reply_inline",
          formatOutput: (tag, json) => `REPLY ${tag} ${json}`,
        },
        {
          id: "tag_newline",
          formatOutput: (tag, json) => `${tag}\n${json}`,
        },
        {
          id: "tag_inline",
          formatOutput: (tag, json) => `${tag} ${json}`,
        },
        {
          id: "ack_inline",
          formatOutput: (tag, json) => `ACK ${tag} ${json}`,
        },
        {
          id: "stale_artifact_reply",
          formatOutput: (tag, json) => `REPLY ${tag} ${json}`,
          withStaleArtifact: true,
        },
      ];
      for (const tc of nativeNormCases) {
        const ticketId = `t-nat-norm-${tc.id}`;
        const expected = { verdict: "PASS", nativeCase: tc.id };
        const tag = `[linear-mode run=run-prompt-redraw-native ticket=${ticketId} attempt=1 seat=rev-codex]`;
        nativeHandler = () => ({
          ok: true,
          output: tc.formatOutput(tag, JSON.stringify(expected)),
        });
        const normRes = await nativeDispatcher.dispatchRole({
          ticketId,
          role: "Reviewer",
          seatId: "rev-codex",
          attempt: 1,
          cwd: `/tmp/wt/${ticketId}`,
          subject: `Native normalize ${tc.id}`,
          prompt: "Return structured verdict",
          ...(tc.withStaleArtifact === true
            ? { targetArtifactPath: staleNativePath }
            : {}),
        });
        assert.equal(normRes.status, "completed", `case=${tc.id}`);
        if (normRes.status === "completed") {
          assert.deepEqual(JSON.parse(normRes.replyBody), expected);
        }
      }

      if (process.getuid?.() !== 0) {
        const postErrPath = join(artifactDir, "native-post-eacces.json");
        const preErrPath = join(artifactDir, "native-pre-eacces.json");
        try {
          nativeHandler = () => {
            writeFileSync(postErrPath, '{"secret":true}', "utf8");
            chmodSync(postErrPath, 0o000);
            return { ok: true, output: "summary prose" };
          };
          const postErrRes = await nativeDispatcher.dispatchRole({
            ticketId: "t-nat-eacces-post",
            role: "Verifier",
            seatId: "ver-gemini",
            attempt: 1,
            cwd: "/tmp/wt/t-nat-eacces-post",
            subject: "Native post EACCES",
            prompt: "Write artifact",
            targetArtifactPath: postErrPath,
          });
          assert.equal(postErrRes.status, "failed");
          if (postErrRes.status === "failed") {
            assert.equal(postErrRes.code, "execution_failed");
            assert.match(postErrRes.reason, /EACCES|permission denied/i);
          }

          writeFileSync(preErrPath, '{"stale":true}', "utf8");
          chmodSync(preErrPath, 0o000);
          nativeHandler = () => ({ ok: true, output: '{"never":"called"}' });
          const preErrRes = await nativeDispatcher.dispatchRole({
            ticketId: "t-nat-eacces-pre",
            role: "Verifier",
            seatId: "ver-gemini",
            attempt: 1,
            cwd: "/tmp/wt/t-nat-eacces-pre",
            subject: "Native pre EACCES",
            prompt: "Write artifact",
            targetArtifactPath: preErrPath,
          });
          assert.equal(preErrRes.status, "failed");
          if (preErrRes.status === "failed") {
            assert.equal(preErrRes.code, "execution_failed");
            assert.match(preErrRes.reason, /EACCES|permission denied/i);
          }
        } finally {
          for (const locked of [postErrPath, preErrPath]) {
            try {
              chmodSync(locked, 0o644);
            } catch {
              // Ignore if file was not created.
            }
          }
        }
      }
    } finally {
      rmSync(artifactDir, { recursive: true, force: true });
      cp.cleanup();
    }
  });

  it("completes immediately when Secondary emits the exact same REPLY after scrollback/footer alignment strips Primary baseline", async () => {
    const cp = makeControlPlane("run-aligned-identical-reply");
    try {
      const ticketId = "t-aligned-same-reply";
      const tag = `[linear-mode run=run-aligned-identical-reply ticket=${ticketId} attempt=1 seat=rev-codex]`;
      const fullName = `run-aligned-identical-reply:${ticketId}:rev-codex:a1`;
      const replyLine = `REPLY ${tag} {"verdict":"FAIL"}`;
      let phase: "pre_primary" | "primary_blocked" | "secondary_replied" =
        "pre_primary";
      let askCount = 0;
      let secondarySettledWaits = 0;

      const { transport } = createContractHerdrTransport({
        identity: {
          agent: "codex",
          fullName,
          shortName: "reviewer-rev-codex",
          role: "Reviewer",
          paneId: "w4:p110",
        },
        tabId: "w4:t110",
        doing: `ACK ${tag}`,
        onAsk: () => {
          askCount += 1;
          return `ask-aligned-${askCount}`;
        },
        onWait: (_args, callIndex, waitJson) => {
          if (callIndex === 1) return waitJson("working");
          if (callIndex === 2) {
            phase = "primary_blocked";
            return waitJson("blocked");
          }
          if (callIndex === 3) return waitJson("working");
          if (callIndex === 4) {
            secondarySettledWaits += 1;
            phase = "secondary_replied";
            return waitJson("idle");
          }
          secondarySettledWaits += 1;
          return liveCmdFail("wait timed out", { exitCode: 124, timedOut: true });
        },
        onReadPane: (paneId) => {
          if (paneId !== "w4:p1") {
            return phase === "primary_blocked"
              ? "Error: insufficient_quota"
              : "reviewer ready";
          }
          if (phase === "pre_primary") {
            return "old-scroll\ncoord banner\n────────\n❯";
          }
          if (phase === "primary_blocked") {
            return `old-scroll\ncoord banner\n${replyLine}\n────────\n❯`;
          }
          return `coord banner\n${replyLine}\n${replyLine}\n────────\n❯`;
        },
      });

      const dispatcher = makeHerdrTestDispatcher({
        runId: "run-aligned-identical-reply",
        controlPlane: cp.controlPlane,
        timeouts: {
          ackTimeoutMs: 100,
          completionTimeoutMs: 250,
          completionPollIntervalMs: 15,
        },
        transport,
        tierFallback: {
          shouldFallback: (trigger) =>
            trigger.failureStatus === "execution_failed",
          buildMode: (trigger) => ({
            track: "soft",
            handoff: createSoftHandoff({
              runId: "run-aligned-identical-reply",
              role: trigger.role,
              ticketId,
              fromTier: "primary",
              toTier: "secondary",
              reason: trigger.reason,
              progressSummary: "Primary left REPLY above TUI footer before quota block",
              nextSteps: ["Re-run blind review and emit verdict"],
              artifactPointers: [],
              resumeTarget: { kind: "workspace", workspaceRef: trigger.cwd },
              createdAt: "2026-12-06T10:00:00.000Z",
            }),
          }),
        },
      });

      const creatorOutcome = await dispatcher.dispatchRole({
        ticketId,
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: `/tmp/wt/${ticketId}`,
        subject: "Blind review fallback",
        prompt: "Audit diff and emit verdict",
      });
      assert.equal(creatorOutcome.status, "completed");
      assert.equal(secondarySettledWaits, 1);
      if (creatorOutcome.status === "completed") {
        assert.equal(creatorOutcome.downgraded, true);
        assert.equal(creatorOutcome.replyBody, '{"verdict":"FAIL"}');
      }

      // Worker pane scrollback/footer alignment also avoids double-filtering identical REPLY
      const workerTicketId = "t-aligned-worker-same-reply";
      const workerTag = `[linear-mode run=run-aligned-identical-reply ticket=${workerTicketId} attempt=1 seat=impl-1]`;
      const workerReplyLine = `REPLY ${workerTag} {"verdict":"FAIL"}`;
      let workerReplied = false;
      let workerSettledWaits = 0;
      const { transport: workerTransport } = createContractHerdrTransport({
        identity: {
          agent: "claude",
          fullName: `run-aligned-identical-reply:${workerTicketId}:impl-1:a1`,
          shortName: "implementer-impl-1",
          role: "Implementer",
          paneId: "w4:p111",
        },
        tabId: "w4:t111",
        doing: `ACK ${workerTag}`,
        onAsk: () => "ask-worker-aligned-1",
        onWait: (_args, callIndex, waitJson) => {
          if (callIndex === 1) return waitJson("working");
          workerSettledWaits += 1;
          if (callIndex === 2) {
            workerReplied = true;
            return waitJson("idle");
          }
          return liveCmdFail("wait timed out", { exitCode: 124, timedOut: true });
        },
        onReadPane: (paneId) => {
          if (paneId === "w4:p1") return "coord ready";
          return workerReplied
            ? `worker banner\n${workerReplyLine}\n${workerReplyLine}\n────────\n❯`
            : `old-scroll\nworker banner\n${workerReplyLine}\n────────\n❯`;
        },
      });

      const workerOutcome = await makeHerdrTestDispatcher({
        runId: "run-aligned-identical-reply",
        controlPlane: cp.controlPlane,
        timeouts: {
          ackTimeoutMs: 100,
          completionTimeoutMs: 250,
          completionPollIntervalMs: 15,
        },
        transport: workerTransport,
      }).dispatchRole({
        ticketId: workerTicketId,
        role: "Implementer",
        seatId: "impl-1",
        attempt: 1,
        cwd: `/tmp/wt/${workerTicketId}`,
        subject: "Worker aligned identical reply",
        prompt: "Return structured verdict",
      });
      assert.equal(workerOutcome.status, "completed");
      assert.equal(workerSettledWaits, 1);
      if (workerOutcome.status === "completed") {
        assert.equal(workerOutcome.replyBody, '{"verdict":"FAIL"}');
      }
    } finally {
      cp.cleanup();
    }
  });

  it("blocks stale REPLY in unstripped dropped tails and recurring scrolled footers on Turn 1, then completes on Turn 2", async () => {
    const cp = makeControlPlane("run-delta-partition-regressions");
    try {
      const cases = [
        {
          id: "dropped-tail-creator",
          target: "creator" as const,
          buildPanes: (replyLine: string) => [
            `banner\nsession\n● 1 task\n${replyLine}\n❯`,
            `banner\nsession\n● 2 tasks\n${replyLine}\n❯`,
            `banner\nsession\n● 2 tasks\n${replyLine}\n${replyLine}\n❯`,
          ],
        },
        {
          id: "dropped-tail-worker",
          target: "worker" as const,
          buildPanes: (replyLine: string) => [
            `banner\nsession\n● 1 task\n${replyLine}\n❯`,
            `banner\nsession\n● 2 tasks\n${replyLine}\n❯`,
            `banner\nsession\n● 2 tasks\n${replyLine}\n${replyLine}\n❯`,
          ],
        },
        {
          id: "recurring-footer-creator",
          target: "creator" as const,
          buildPanes: (replyLine: string) => [
            `older\n────────\n❯\n${replyLine}\n────────\n❯`,
            `────────\n❯\n${replyLine}\nTurn 1...\n────────\n❯`,
            `────────\n❯\n${replyLine}\nTurn 1...\n${replyLine}\n────────\n❯`,
          ],
        },
        {
          id: "recurring-footer-worker",
          target: "worker" as const,
          buildPanes: (replyLine: string) => [
            `older\n────────\n❯\n${replyLine}\n────────\n❯`,
            `────────\n❯\n${replyLine}\nTurn 1...\n────────\n❯`,
            `────────\n❯\n${replyLine}\nTurn 1...\n${replyLine}\n────────\n❯`,
          ],
        },
      ];

      for (const [idx, scenario] of cases.entries()) {
        const ticketId = `t-${scenario.id}`;
        const tag = `[linear-mode run=run-delta-partition-regressions ticket=${ticketId} attempt=1 seat=impl-1]`;
        const replyLine = `REPLY ${tag} {"verdict":"FAIL"}`;
        const panes = scenario.buildPanes(replyLine);
        const workerPaneId = `w4:p${120 + idx}`;
        const turns = createTwoTurnWaitHandler();

        const { transport } = createContractHerdrTransport({
          identity: {
            agent: "claude",
            fullName: `run-delta-partition-regressions:${ticketId}:impl-1:a1`,
            shortName: "implementer-impl-1",
            role: "Implementer",
            paneId: workerPaneId,
          },
          tabId: `w4:t${120 + idx}`,
          doing: `ACK ${tag}`,
          onAsk: () => `ask-${scenario.id}`,
          onWait: turns.onWait,
          onReadPane: (paneId) => {
            const activePaneId =
              scenario.target === "creator" ? "w4:p1" : workerPaneId;
            if (paneId !== activePaneId) {
              return "idle pane";
            }
            return panes[turns.getTurn()] ?? panes[0] ?? "";
          },
        });

        const outcome = await makeHerdrTestDispatcher({
          runId: "run-delta-partition-regressions",
          controlPlane: cp.controlPlane,
          timeouts: {
            ackTimeoutMs: 100,
            completionTimeoutMs: 250,
            completionPollIntervalMs: 15,
          },
          transport,
        }).dispatchRole({
          ticketId,
          role: "Implementer",
          seatId: "impl-1",
          attempt: 1,
          cwd: `/tmp/wt/${ticketId}`,
          subject: `Partition regression ${scenario.id}`,
          prompt: "Emit structured verdict",
        });

        assert.equal(outcome.status, "completed");
        assert.equal(
          turns.getTurn(),
          2,
          `${scenario.id} must NOT falsely complete on Turn 1`,
        );
        if (outcome.status === "completed") {
          assert.equal(outcome.replyBody, '{"verdict":"FAIL"}');
        }
      }
    } finally {
      cp.cleanup();
    }
  });

  it("accepts live creator-pane patmat reply ACK without patmat card or worker-pane tag and rejects mismatched/unframed/pre-ask creator ACKs", async () => {
    const cp = makeControlPlane("run-creator-pane-ack");
    try {
      // Positive 1: 2-turn live Herdr 0.9.5 flow with omitted roster doing, no ackWait.reply, no worker-pane tag, and creator-pane ACK envelope
      let asked = false;
      const turns = createTwoTurnWaitHandler();
      const ticketId = "t-creator-ack-ok";
      const askId = "ask-creator-ack-1";
      const tag = `[linear-mode run=run-creator-pane-ack ticket=${ticketId} attempt=1 seat=rev-codex]`;
      const fullName = `run-creator-pane-ack:${ticketId}:rev-codex:a1`;
      const { transport: positiveTransport } = createContractHerdrTransport({
        identity: {
          agent: "codex",
          fullName,
          shortName: "reviewer-rev-codex",
          role: "Reviewer",
          paneId: "w4:p130",
        },
        tabId: "w4:t130",
        onAsk: () => {
          asked = true;
          return askId;
        },
        onWait: turns.onWait,
        onReadPane: (paneId) => {
          if (paneId === "w4:p130") {
            return asked
              ? "Calling MCP patmat reply...\nRunning static audit..."
              : "codex ready";
          }
          if (paneId === "w4:p1") {
            if (!asked) {
              return "coord ready\n────────\n❯";
            }
            const ackEnvelope = `[pat&mat from=${fullName} re=${askId}]\nACK ${tag}`;
            if (turns.getTurn() < 2) {
              return `coord ready\n${ackEnvelope}\n────────\n❯`;
            }
            return `coord ready\n${ackEnvelope}\n[pat&mat from=${fullName} re=${askId}]\n{"verdict":"PASS","ackVia":"creator_pane"}\n────────\n❯`;
          }
          return "";
        },
      });
      const okOutcome = await makeHerdrTestDispatcher({
        runId: "run-creator-pane-ack",
        controlPlane: cp.controlPlane,
        transport: positiveTransport,
      }).dispatchRole({
        ticketId,
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: `/tmp/wt/${ticketId}`,
        subject: "Creator-pane ACK two-turn",
        prompt: "ACK via patmat reply then return verdict",
      });
      assert.equal(okOutcome.status, "completed");
      assert.equal(
        turns.getTurn(),
        2,
        "Turn-1 creator-pane ACK-only envelope must NOT short-circuit completion",
      );
      if (okOutcome.status === "completed") {
        assert.deepEqual(JSON.parse(okOutcome.replyBody), {
          verdict: "PASS",
          ackVia: "creator_pane",
        });
      }

      // Positive 2: single-shot creator-pane reply with unrelated roster doing and no worker-pane tag
      let singleShotAsked = false;
      const ssTicket = "t-creator-ack-ss";
      const ssAskId = "ask-creator-ack-ss";
      const ssTag = `[linear-mode run=run-creator-pane-ack ticket=${ssTicket} attempt=1 seat=rev-codex]`;
      const ssFullName = `run-creator-pane-ack:${ssTicket}:rev-codex:a1`;
      const { transport: ssTransport } = createContractHerdrTransport({
        identity: {
          agent: "codex",
          fullName: ssFullName,
          shortName: "reviewer-rev-codex",
          role: "Reviewer",
          paneId: "w4:p131",
        },
        tabId: "w4:t131",
        doing: "idle",
        onAsk: () => {
          singleShotAsked = true;
          return ssAskId;
        },
        onWait: (_args, _callIndex, waitJson) => waitJson("done"),
        onReadPane: (paneId) => {
          if (paneId === "w4:p1") {
            return singleShotAsked
              ? `coord ready\n[pat&mat from=${ssFullName} re=${ssAskId}]\n${ssTag}\n{"verdict":"PASS","singleShotCreator":true}\n❯`
              : "coord ready";
          }
          return "codex ready";
        },
      });
      const ssOutcome = await makeHerdrTestDispatcher({
        runId: "run-creator-pane-ack",
        controlPlane: cp.controlPlane,
        transport: ssTransport,
      }).dispatchRole({
        ticketId: ssTicket,
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: `/tmp/wt/${ssTicket}`,
        subject: "Creator-pane single-shot ACK",
        prompt: "Reply once via patmat reply",
      });
      assert.equal(ssOutcome.status, "completed");
      if (ssOutcome.status === "completed") {
        assert.deepEqual(JSON.parse(ssOutcome.replyBody), {
          verdict: "PASS",
          singleShotCreator: true,
        });
      }

      // Negative cases: wrong askId, mismatched tag, unframed text, or pre-ask stale envelope all fail delivery_unacked
      const negativeCases: readonly {
        readonly id: string;
        readonly askIdOverride?: string;
        readonly buildCreatorPanes: (ctx: {
          readonly fullName: string;
          readonly askId: string;
          readonly tag: string;
        }) => { readonly before: string; readonly after: string };
      }[] = [
        {
          id: "wrong_ask_id",
          buildCreatorPanes: ({ fullName, tag: t }) => ({
            before: "coord ready",
            after: `coord ready\n[pat&mat from=${fullName} re=ask-wrong-id]\nACK ${t}`,
          }),
        },
        {
          id: "mismatched_tag",
          buildCreatorPanes: ({ fullName, askId: a }) => ({
            before: "coord ready",
            after: `coord ready\n[pat&mat from=${fullName} re=${a}]\nACK [linear-mode run=other ticket=x attempt=1 seat=y]`,
          }),
        },
        {
          id: "unframed_ack",
          buildCreatorPanes: ({ tag: t }) => ({
            before: "coord ready",
            after: `coord ready\nACK ${t}`,
          }),
        },
        {
          id: "pre_ask_stale_ack_top_banner_redraw",
          askIdOverride: "ask",
          buildCreatorPanes: ({ fullName, askId: a, tag: t }) => ({
            before: `coord v1\n[pat&mat from=${fullName} re=${a}]\nACK ${t}\n────────\n❯`,
            after: `coord v2\n[pat&mat from=${fullName} re=${a}]\nACK ${t}\n────────\n❯`,
          }),
        },
        {
          id: "pre_ask_stale_ack_dropped_tail",
          askIdOverride: "ask",
          buildCreatorPanes: ({ fullName, askId: a, tag: t }) => ({
            before: `banner\nsession\n● 1 task\n[pat&mat from=${fullName} re=${a}]\nACK ${t}\n❯`,
            after: `banner\nsession\n● 2 tasks\n[pat&mat from=${fullName} re=${a}]\nACK ${t}\n❯`,
          }),
        },
        {
          id: "unclosed_ack_eof_absorption",
          buildCreatorPanes: ({ fullName, askId: a, tag: t }) => ({
            before: "coord ready",
            after: `coord ready\n[pat&mat from=${fullName} re=${a}]\nworking on something else\n❯ echo ${t}`,
          }),
        },
      ];

      for (const [idx, neg] of negativeCases.entries()) {
        let negAsked = false;
        const negTicket = `t-creator-ack-neg-${neg.id}`;
        const negAskId = neg.askIdOverride ?? `ask-creator-neg-${idx}`;
        const negTag = `[linear-mode run=run-creator-pane-ack ticket=${negTicket} attempt=1 seat=rev-codex]`;
        const negFullName = `run-creator-pane-ack:${negTicket}:rev-codex:a1`;
        const panes = neg.buildCreatorPanes({
          fullName: negFullName,
          askId: negAskId,
          tag: negTag,
        });
        const { transport: negTransport } = createContractHerdrTransport({
          identity: {
            agent: "codex",
            fullName: negFullName,
            shortName: "reviewer-rev-codex",
            role: "Reviewer",
            paneId: `w4:p${132 + idx}`,
          },
          tabId: `w4:t${132 + idx}`,
          doing: "working without tag",
          onAsk: () => {
            negAsked = true;
            return negAskId;
          },
          onWait: (_args, _callIndex, waitJson) => waitJson("working"),
          onReadPane: (paneId) =>
            paneId === "w4:p1"
              ? negAsked
                ? panes.after
                : panes.before
              : "codex ready",
        });
        const negRes = await makeHerdrTestDispatcher({
          runId: "run-creator-pane-ack",
          controlPlane: cp.controlPlane,
          transport: negTransport,
        }).dispatchRole({
          ticketId: negTicket,
          role: "Reviewer",
          seatId: "rev-codex",
          attempt: 1,
          cwd: `/tmp/wt/${negTicket}`,
          subject: `Creator-pane ACK negative ${neg.id}`,
          prompt: "Verify ACK validation",
        });
        assert.equal(negRes.status, "failed", `case=${neg.id}`);
        if (negRes.status === "failed") {
          assert.equal(negRes.code, "delivery_unacked", `case=${neg.id}`);
        }
      }

      // Stale pre-ask Primary reply envelope with colliding askId ("ask") on dropped-tail redraw waits on Turn 1 and completes on Turn 2
      const staleReplyTurns = createTwoTurnWaitHandler();
      const staleReplyTicket = "t-creator-stale-reply-redraw";
      const staleReplyTag = `[linear-mode run=run-creator-pane-ack ticket=${staleReplyTicket} attempt=1 seat=rev-codex]`;
      const staleReplyFullName = `run-creator-pane-ack:${staleReplyTicket}:rev-codex:a1`;
      const { transport: staleReplyTransport } = createContractHerdrTransport({
        identity: {
          agent: "codex",
          fullName: staleReplyFullName,
          shortName: "reviewer-rev-codex",
          role: "Reviewer",
          paneId: "w4:p138",
        },
        tabId: "w4:t138",
        doing: `ACK ${staleReplyTag}`,
        onAsk: () => "ask",
        onWait: staleReplyTurns.onWait,
        onReadPane: (paneId) => {
          if (paneId !== "w4:p1") {
            return "codex ready";
          }
          const primaryEnv = `[pat&mat from=${staleReplyFullName} re=ask]\n{"from":"primary","verdict":"FAIL"}`;
          if (staleReplyTurns.getTurn() === 0) {
            return `banner\nsession\n● 1 task\n${primaryEnv}\n❯`;
          }
          if (staleReplyTurns.getTurn() === 1) {
            return `banner\nsession\n● 2 tasks\n${primaryEnv}\n❯`;
          }
          return `banner\nsession\n● 2 tasks\n${primaryEnv}\n[pat&mat from=${staleReplyFullName} re=ask]\n{"from":"secondary","verdict":"PASS"}\n❯`;
        },
      });
      const staleReplyOutcome = await makeHerdrTestDispatcher({
        runId: "run-creator-pane-ack",
        controlPlane: cp.controlPlane,
        transport: staleReplyTransport,
      }).dispatchRole({
        ticketId: staleReplyTicket,
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: `/tmp/wt/${staleReplyTicket}`,
        subject: "Stale primary reply envelope redraw",
        prompt: "Wait for fresh secondary reply",
      });
      assert.equal(staleReplyOutcome.status, "completed");
      assert.equal(staleReplyTurns.getTurn(), 2);
      if (staleReplyOutcome.status === "completed") {
        assert.deepEqual(JSON.parse(staleReplyOutcome.replyBody), {
          from: "secondary",
          verdict: "PASS",
        });
      }

      // Same-pane guard (creatorPaneId === workerPaneId): skips creator-pane ACK and creator-pane envelope completion
      const samePaneAckTicket = "t-same-pane-ack";
      const samePaneAckTag = `[linear-mode run=run-creator-pane-ack ticket=${samePaneAckTicket} attempt=1 seat=rev-codex]`;
      const samePaneAckFullName = `run-creator-pane-ack:${samePaneAckTicket}:rev-codex:a1`;
      let samePaneAsked = false;
      const { transport: samePaneAckTransport, commands: samePaneAckCommands } =
        createContractHerdrTransport({
          identity: {
            agent: "codex",
            fullName: samePaneAckFullName,
            shortName: "reviewer-rev-codex",
            role: "Reviewer",
            paneId: "w4:p1",
          },
          tabId: "w4:t139",
          doing: "working without tag",
          onAsk: () => {
            samePaneAsked = true;
            return "ask-same-pane-ack";
          },
          onWait: (_args, _callIndex, waitJson) => waitJson("working"),
          onReadPane: (_paneId, args) => {
            if (args.includes("--lines")) {
              return "last 40 lines without task tag";
            }
            return samePaneAsked
              ? `[pat&mat from=${samePaneAckFullName} re=ask-same-pane-ack]\nACK ${samePaneAckTag}`
              : "codex ready";
          },
        });
      const samePaneAckRes = await makeHerdrTestDispatcher({
        runId: "run-creator-pane-ack",
        controlPlane: cp.controlPlane,
        transport: samePaneAckTransport,
        creatorPaneId: "w4:p1",
      }).dispatchRole({
        ticketId: samePaneAckTicket,
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: `/tmp/wt/${samePaneAckTicket}`,
        subject: "Same-pane ACK guard",
        prompt: "Must not treat worker pane as distinct creator pane",
      });
      assert.equal(samePaneAckRes.status, "failed");
      if (samePaneAckRes.status === "failed") {
        assert.equal(samePaneAckRes.code, "delivery_unacked");
      }
      assert.equal(
        samePaneAckCommands.filter((c) => c === "herdr pane read w4:p1").length,
        1,
        "only pre-ask worker baseline should read full w4:p1; creator-pane baseline & ACK read must be skipped",
      );

      const samePaneCompTurns = createTwoTurnWaitHandler();
      const samePaneCompTicket = "t-same-pane-completion";
      const samePaneCompTag = `[linear-mode run=run-creator-pane-ack ticket=${samePaneCompTicket} attempt=1 seat=rev-codex]`;
      const samePaneCompFullName = `run-creator-pane-ack:${samePaneCompTicket}:rev-codex:a1`;
      const { transport: samePaneCompTransport } = createContractHerdrTransport({
        identity: {
          agent: "codex",
          fullName: samePaneCompFullName,
          shortName: "reviewer-rev-codex",
          role: "Reviewer",
          paneId: "w4:p1",
        },
        tabId: "w4:t140",
        doing: `ACK ${samePaneCompTag}`,
        onAsk: () => "ask-same-pane-comp",
        onWait: samePaneCompTurns.onWait,
        onReadPane: () => {
          if (samePaneCompTurns.getTurn() === 0) {
            return "codex ready";
          }
          if (samePaneCompTurns.getTurn() === 1) {
            return `codex ready\n[pat&mat from=${samePaneCompFullName} re=ask-same-pane-comp]\n{"hijacked":"same_pane"}`;
          }
          return `codex ready\nREPLY ${samePaneCompTag} {"verified":"turn2"}`;
        },
      });
      const samePaneCompRes = await makeHerdrTestDispatcher({
        runId: "run-creator-pane-ack",
        controlPlane: cp.controlPlane,
        transport: samePaneCompTransport,
        creatorPaneId: "w4:p1",
      }).dispatchRole({
        ticketId: samePaneCompTicket,
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: `/tmp/wt/${samePaneCompTicket}`,
        subject: "Same-pane completion guard",
        prompt: "Skip creator-pane envelope extraction when creatorPaneId === workerPaneId",
      });
      assert.equal(samePaneCompRes.status, "completed");
      assert.equal(samePaneCompTurns.getTurn(), 2);
      if (samePaneCompRes.status === "completed") {
        assert.deepEqual(JSON.parse(samePaneCompRes.replyBody), {
          verified: "turn2",
        });
      }
    } finally {
      cp.cleanup();
    }
  });

  it("normalizes REPLY/DONE/tag-prefixed wait replies in resolveFreshWaitReply so downstream JSON.parse succeeds", async () => {
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });
    const cp = makeControlPlane("run-normalize-wait-reply");
    try {
      const { transport, control } = createInMemoryTransport({});
      const dispatcher = makeHerdrTestDispatcher({
        runId: "run-normalize-wait-reply",
        controlPlane: cp.controlPlane,
        transport,
        creatorPaneId: "w1:p1",
      });

      const cases: readonly {
        readonly id: string;
        readonly singleShot: boolean;
        readonly buildReply: (tag: string, json: string) => string;
      }[] = [
        {
          id: "inline_reply_single_shot",
          singleShot: true,
          buildReply: (tag, json) => `REPLY ${tag} ${json}`,
        },
        {
          id: "inline_reply_multi_turn",
          singleShot: false,
          buildReply: (tag, json) => `REPLY ${tag} ${json}`,
        },
        {
          id: "tag_newline_multi_turn",
          singleShot: false,
          buildReply: (tag, json) => `${tag}\n${json}`,
        },
        {
          id: "done_multiline_with_prompt",
          singleShot: false,
          buildReply: (tag, json) => `DONE ${tag}\n${json}\n❯`,
        },
      ];

      for (const spec of cases) {
        const expected = { verdict: "PASS", case: spec.id };
        const json = JSON.stringify(expected);
        control.setAgentHandler(async (ctx) => {
          const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
          if (spec.singleShot) {
            ctx.setReply(spec.buildReply(tag, json));
            ctx.setState("done");
            return;
          }
          ctx.setState("working");
          ctx.setCard({ doing: `ACK ${tag}` });
          await sleep(10);
          ctx.setReply(spec.buildReply(tag, json));
          ctx.setState("done");
        });
        const res = await dispatcher.dispatchRole({
          ticketId: `t-norm-${spec.id}`,
          role: "Reviewer",
          seatId: "rev-codex",
          attempt: 1,
          cwd: `/tmp/wt/t-norm-${spec.id}`,
          subject: `Normalize wait reply ${spec.id}`,
          prompt: "Return tagged JSON reply",
        });
        assert.equal(res.status, "completed", `case=${spec.id}`);
        if (res.status === "completed") {
          assert.deepEqual(JSON.parse(res.replyBody), expected);
        }
      }

      // Non-contract herdr-parse.ts doneWait.reply carrying REPLY <tag> <json> also normalizes cleanly
      const waitReplyTicket = "t-norm-herdr-wait-reply";
      const waitReplyTag = `[linear-mode run=run-normalize-wait-reply ticket=${waitReplyTicket} attempt=1 seat=rev-codex]`;
      const waitReplyIdentity: ContractAgentIdentity = {
        agent: "codex",
        fullName: `run-normalize-wait-reply:${waitReplyTicket}:rev-codex:a1`,
        shortName: "reviewer-rev-codex",
        role: "Reviewer",
        paneId: "w4:p140",
      };
      const expectedWaitReply = { verdict: "PASS", via: "wait_reply" };
      const { transport: waitReplyTransport } = createContractHerdrTransport({
        identity: waitReplyIdentity,
        tabId: "w4:t140",
        doing: `ACK ${waitReplyTag}`,
        onWait: (_args, callIndex, waitJson) =>
          callIndex === 1
            ? waitJson("working")
            : liveCmdOk(
                makeNonContractAgentWaitWithReplyJson(
                  waitReplyIdentity,
                  "done",
                  `REPLY ${waitReplyTag} ${JSON.stringify(expectedWaitReply)}`,
                ),
              ),
        onReadPane: () => "codex ready",
      });
      const waitReplyRes = await makeHerdrTestDispatcher({
        runId: "run-normalize-wait-reply",
        controlPlane: cp.controlPlane,
        transport: waitReplyTransport,
      }).dispatchRole({
        ticketId: waitReplyTicket,
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: `/tmp/wt/${waitReplyTicket}`,
        subject: "Normalize non-contract wait reply",
        prompt: "Return tagged JSON in wait reply",
      });
      assert.equal(waitReplyRes.status, "completed");
      if (waitReplyRes.status === "completed") {
        assert.deepEqual(JSON.parse(waitReplyRes.replyBody), expectedWaitReply);
      }

      // Single-shot resolveFreshWaitReply transitions: done->idle, done->done(omitted reply), working->done(same reply)
      const singleShotEdgeCases: readonly {
        readonly id: string;
        readonly ackState: ContractAgentStatus;
        readonly doneState: ContractAgentStatus;
        readonly omitDoneReply?: boolean;
      }[] = [
        { id: "done_to_idle_same", ackState: "done", doneState: "idle" },
        {
          id: "done_to_done_omitted",
          ackState: "done",
          doneState: "done",
          omitDoneReply: true,
        },
        { id: "working_to_done_same", ackState: "working", doneState: "done" },
      ];
      for (const [idx, edge] of singleShotEdgeCases.entries()) {
        const edgeTicket = `t-ss-edge-${edge.id}`;
        const edgeTag = `[linear-mode run=run-normalize-wait-reply ticket=${edgeTicket} attempt=1 seat=rev-codex]`;
        const edgeExpected = { verdict: "PASS", edge: edge.id };
        const edgeReply = `${edgeTag}\n${JSON.stringify(edgeExpected)}`;
        const edgeIdentity: ContractAgentIdentity = {
          agent: "codex",
          fullName: `run-normalize-wait-reply:${edgeTicket}:rev-codex:a1`,
          shortName: "reviewer-rev-codex",
          role: "Reviewer",
          paneId: `w4:p${141 + idx}`,
        };
        const { transport: edgeTransport } = createContractHerdrTransport({
          identity: edgeIdentity,
          tabId: `w4:t${141 + idx}`,
          onWait: (_args, callIndex, waitJson) => {
            if (callIndex === 1) {
              return liveCmdOk(
                makeNonContractAgentWaitWithReplyJson(
                  edgeIdentity,
                  edge.ackState,
                  edgeReply,
                ),
              );
            }
            if (edge.omitDoneReply === true) {
              return waitJson(edge.doneState);
            }
            return liveCmdOk(
              makeNonContractAgentWaitWithReplyJson(
                edgeIdentity,
                edge.doneState,
                edgeReply,
              ),
            );
          },
          onReadPane: () => "codex ready",
        });
        const edgeRes = await makeHerdrTestDispatcher({
          runId: "run-normalize-wait-reply",
          controlPlane: cp.controlPlane,
          transport: edgeTransport,
        }).dispatchRole({
          ticketId: edgeTicket,
          role: "Reviewer",
          seatId: "rev-codex",
          attempt: 1,
          cwd: `/tmp/wt/${edgeTicket}`,
          subject: `Single-shot wait edge ${edge.id}`,
          prompt: "Return single-shot wait reply",
        });
        assert.equal(edgeRes.status, "completed", `edge=${edge.id}`);
        if (edgeRes.status === "completed") {
          assert.deepEqual(JSON.parse(edgeRes.replyBody), edgeExpected);
        }
      }

      // ACK + TUI chrome noise in doneWait.reply MUST NOT prematurely complete Turn 1
      const ackNoiseTicket = "t-wait-reply-ack-noise";
      const ackNoiseTag = `[linear-mode run=run-normalize-wait-reply ticket=${ackNoiseTicket} attempt=1 seat=rev-codex]`;
      const ackNoiseIdentity: ContractAgentIdentity = {
        agent: "codex",
        fullName: `run-normalize-wait-reply:${ackNoiseTicket}:rev-codex:a1`,
        shortName: "reviewer-rev-codex",
        role: "Reviewer",
        paneId: "w4:p145",
      };
      const ackNoiseExpected = { verdict: "PASS", afterAckNoise: true };
      const ackNoiseTurns = createTwoTurnWaitHandler({
        formatWait: (status) =>
          liveCmdOk(
            makeNonContractAgentWaitWithReplyJson(
              ackNoiseIdentity,
              status,
              ackNoiseTurns.getTurn() < 2
                ? `ACK ${ackNoiseTag}\nstatus: idle\n❯`
                : `ACK ${ackNoiseTag} ${JSON.stringify(ackNoiseExpected)}`,
            ),
          ),
      });
      const { transport: ackNoiseTransport } = createContractHerdrTransport({
        identity: ackNoiseIdentity,
        tabId: "w4:t145",
        doing: `ACK ${ackNoiseTag}`,
        onWait: ackNoiseTurns.onWait,
        onReadPane: () => "codex ready",
      });
      const ackNoiseRes = await makeHerdrTestDispatcher({
        runId: "run-normalize-wait-reply",
        controlPlane: cp.controlPlane,
        transport: ackNoiseTransport,
      }).dispatchRole({
        ticketId: ackNoiseTicket,
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: `/tmp/wt/${ackNoiseTicket}`,
        subject: "Reject ACK plus TUI noise wait reply",
        prompt: "Wait for Turn 2 real reply",
      });
      assert.equal(ackNoiseRes.status, "completed");
      assert.equal(ackNoiseTurns.getTurn(), 2);
      if (ackNoiseRes.status === "completed") {
        assert.deepEqual(JSON.parse(ackNoiseRes.replyBody), ackNoiseExpected);
      }

      // Working ACK with commentary + transient idle (omitted, echoed, or ACK+noise doneWait.reply) MUST wait for Turn 2
      for (const [idx, turn1Mode] of [
        "omitted",
        "echoed_ack",
        "ack_noise",
      ].entries()) {
        const ticketId = `t-commentary-idle-${turn1Mode}`;
        const tag = `[linear-mode run=run-normalize-wait-reply ticket=${ticketId} attempt=1 seat=rev-codex]`;
        const identity: ContractAgentIdentity = {
          agent: "codex",
          fullName: `run-normalize-wait-reply:${ticketId}:rev-codex:a1`,
          shortName: "reviewer-rev-codex",
          role: "Reviewer",
          paneId: `w4:p${146 + idx}`,
        };
        const ackWithNote = `ACK ${tag} starting checks`;
        const expected = { verdict: "PASS", mode: turn1Mode, turn: 2 };
        const turns = createTwoTurnWaitHandler({
          formatWait: (status, waitJson) => {
            if (status === "working") {
              return liveCmdOk(
                makeNonContractAgentWaitWithReplyJson(
                  identity,
                  "working",
                  ackWithNote,
                ),
              );
            }
            if (turns.getTurn() < 2) {
              if (turn1Mode === "omitted") {
                return waitJson("idle");
              }
              return liveCmdOk(
                makeNonContractAgentWaitWithReplyJson(
                  identity,
                  "idle",
                  turn1Mode === "echoed_ack"
                    ? ackWithNote
                    : `ACK ${tag}\nstatus: idle\n❯`,
                ),
              );
            }
            return liveCmdOk(
              makeNonContractAgentWaitWithReplyJson(
                identity,
                "idle",
                JSON.stringify(expected),
              ),
            );
          },
        });
        const { transport: noteTransport } = createContractHerdrTransport({
          identity,
          tabId: `w4:t${146 + idx}`,
          onWait: turns.onWait,
          onReadPane: () => "codex ready",
        });
        const noteRes = await makeHerdrTestDispatcher({
          runId: "run-normalize-wait-reply",
          controlPlane: cp.controlPlane,
          transport: noteTransport,
        }).dispatchRole({
          ticketId,
          role: "Reviewer",
          seatId: "rev-codex",
          attempt: 1,
          cwd: `/tmp/wt/${ticketId}`,
          subject: `Commentary ACK transient idle ${turn1Mode}`,
          prompt: "Wait past transient idle",
        });
        assert.equal(noteRes.status, "completed", `mode=${turn1Mode}`);
        assert.equal(
          turns.getTurn(),
          2,
          `mode=${turn1Mode} must stay alive through Turn-1 transient idle`,
        );
        if (noteRes.status === "completed") {
          assert.deepEqual(JSON.parse(noteRes.replyBody), expected);
        }
      }
    } finally {
      cp.cleanup();
    }
  });

  it("never degrades failed pane reads to empty baselines and deduplicates dynamic TUI footers on unclosed/malformed redraws", async () => {
    const cp = makeControlPlane("run-pane-read-and-footer-dedup");
    try {
      // 1. Pre-ask creator-pane read failure marks baseline unavailable so stale pre-ask ACK cannot pass verification
      const unavailAckTicket = "t-unavail-creator-ack";
      const unavailAckTag = `[linear-mode run=run-pane-read-and-footer-dedup ticket=${unavailAckTicket} attempt=1 seat=rev-codex]`;
      const unavailAckName = `run-pane-read-and-footer-dedup:${unavailAckTicket}:rev-codex:a1`;
      let unavailAckAsked = false;
      const { transport: unavailAckTransport } = createContractHerdrTransport({
        identity: {
          agent: "codex",
          fullName: unavailAckName,
          shortName: "reviewer-rev-codex",
          role: "Reviewer",
          paneId: "w4:p160",
        },
        tabId: "w4:t160",
        doing: "working without tag",
        onAsk: () => {
          unavailAckAsked = true;
          return "ask-unavail-ack";
        },
        onWait: (_args, _callIndex, waitJson) => waitJson("working"),
        onReadPane: (paneId) => {
          if (paneId === "w4:p1") {
            return unavailAckAsked
              ? `coord ready\n[pat&mat from=${unavailAckName} re=ask-unavail-ack]\nACK ${unavailAckTag}`
              : liveCmdFail("herdr: transient socket error");
          }
          return "codex ready";
        },
      });
      const unavailAckRes = await makeHerdrTestDispatcher({
        runId: "run-pane-read-and-footer-dedup",
        controlPlane: cp.controlPlane,
        transport: unavailAckTransport,
      }).dispatchRole({
        ticketId: unavailAckTicket,
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: `/tmp/wt/${unavailAckTicket}`,
        subject: "Unavailable creator baseline ACK",
        prompt: "Must not treat stale creator ACK as fresh when baseline failed",
      });
      assert.equal(unavailAckRes.status, "failed");
      if (unavailAckRes.status === "failed") {
        assert.equal(unavailAckRes.code, "delivery_unacked");
      }

      // 2. Pre-ask creator-pane read failure ignores stale creator reply while worker-pane REPLY completes on Turn 2
      const unavailReplyTurns = createTwoTurnWaitHandler();
      const unavailReplyTicket = "t-unavail-creator-reply";
      const unavailReplyTag = `[linear-mode run=run-pane-read-and-footer-dedup ticket=${unavailReplyTicket} attempt=1 seat=rev-codex]`;
      const unavailReplyName = `run-pane-read-and-footer-dedup:${unavailReplyTicket}:rev-codex:a1`;
      const { transport: unavailReplyTransport } = createContractHerdrTransport(
        {
          identity: {
            agent: "codex",
            fullName: unavailReplyName,
            shortName: "reviewer-rev-codex",
            role: "Reviewer",
            paneId: "w4:p161",
          },
          tabId: "w4:t161",
          doing: `ACK ${unavailReplyTag}`,
          onAsk: () => "ask-unavail-reply",
          onWait: unavailReplyTurns.onWait,
          onReadPane: (paneId) => {
            if (paneId === "w4:p1") {
              return unavailReplyTurns.getTurn() === 0
                ? liveCmdFail("herdr: pane read failed")
                : `[pat&mat from=${unavailReplyName} re=ask-unavail-reply]\n{"stale":true}`;
            }
            return unavailReplyTurns.getTurn() >= 2
              ? `codex ready\nREPLY ${unavailReplyTag} {"fresh":true,"via":"worker"}`
              : "codex ready";
          },
        },
      );
      const unavailReplyRes = await makeHerdrTestDispatcher({
        runId: "run-pane-read-and-footer-dedup",
        controlPlane: cp.controlPlane,
        transport: unavailReplyTransport,
      }).dispatchRole({
        ticketId: unavailReplyTicket,
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: `/tmp/wt/${unavailReplyTicket}`,
        subject: "Unavailable creator baseline reply",
        prompt: "Must ignore stale creator reply when baseline failed",
      });
      assert.equal(unavailReplyRes.status, "completed");
      assert.equal(unavailReplyTurns.getTurn(), 2);
      if (unavailReplyRes.status === "completed") {
        assert.deepEqual(JSON.parse(unavailReplyRes.replyBody), {
          fresh: true,
          via: "worker",
        });
      }

      // 3. Transient Turn-1 pane read failure recovers cleanly on Turn 2; unavailable worker baseline falls through to roster DONE
      const transientReadTurns = createTwoTurnWaitHandler();
      const transientTicket = "t-transient-pane-read";
      const transientTag = `[linear-mode run=run-pane-read-and-footer-dedup ticket=${transientTicket} attempt=1 seat=rev-codex]`;
      const transientName = `run-pane-read-and-footer-dedup:${transientTicket}:rev-codex:a1`;
      const { transport: transientTransport } = createContractHerdrTransport({
        identity: {
          agent: "codex",
          fullName: transientName,
          shortName: "reviewer-rev-codex",
          role: "Reviewer",
          paneId: "w4:p162",
        },
        tabId: "w4:t162",
        doing: () =>
          transientReadTurns.getTurn() >= 2
            ? `DONE ${transientTag}`
            : `ACK ${transientTag}`,
        onAsk: () => "ask-transient-read",
        onWait: transientReadTurns.onWait,
        onReadPane: (paneId) => {
          const turn = transientReadTurns.getTurn();
          if (paneId === "w4:p1") {
            if (turn === 0) return "coord ready";
            if (turn === 1) return liveCmdFail("herdr: transient read timeout");
            return `coord ready\n[pat&mat from=${transientName} re=ask-transient-read]\n{"recovered":true}`;
          }
          return turn === 0
            ? liveCmdFail("herdr: worker pane warming up")
            : `REPLY ${transientTag} {"stale_worker":true}`;
        },
      });
      const transientRes = await makeHerdrTestDispatcher({
        runId: "run-pane-read-and-footer-dedup",
        controlPlane: cp.controlPlane,
        transport: transientTransport,
      }).dispatchRole({
        ticketId: transientTicket,
        role: "Reviewer",
        seatId: "rev-codex",
        attempt: 1,
        cwd: `/tmp/wt/${transientTicket}`,
        subject: "Transient pane read recovery",
        prompt: "Recover cleanly on Turn 2",
      });
      assert.equal(transientRes.status, "completed");
      assert.equal(transientReadTurns.getTurn(), 2);
      if (transientRes.status === "completed") {
        assert.deepEqual(JSON.parse(transientRes.replyBody), {
          recovered: true,
        });
      }

      // 4. Unclosed non-JSON envelope & malformed '{' multiline REPLY with changing TUI footer deduplicate across drop-tail redraw
      const dynamicFooterCases: readonly {
        readonly id: string;
        readonly target: "creator" | "worker";
        readonly buildPanes: (ctx: {
          readonly fullName: string;
          readonly tag: string;
          readonly askId: string;
        }) => readonly [string, string, string];
        readonly expected: string;
      }[] = [
        {
          id: "unclosed-non-json-envelope",
          target: "creator",
          buildPanes: ({ fullName, askId }) => [
            `banner\nsession\n● 1 task\n[pat&mat from=${fullName} re=${askId}]\nPlain summary from primary\nstatus: 10s · 5k tok\n❯`,
            `banner\nsession\n● 2 tasks\n[pat&mat from=${fullName} re=${askId}]\nPlain summary from primary\nstatus: 12s · 6k tok\n❯`,
            `banner\nsession\n● 2 tasks\n[pat&mat from=${fullName} re=${askId}]\nPlain summary from primary\n[pat&mat from=${fullName} re=${askId}]\nPlain summary from secondary\nstatus: 15s · 7k tok\n❯`,
          ],
          expected: "Plain summary from secondary",
        },
        {
          id: "malformed-brace-multiline-reply",
          target: "worker",
          buildPanes: ({ tag }) => [
            `banner\nsession\n● 1 task\nREPLY ${tag}\n{malformed primary output\nstatus: 10s\n❯`,
            `banner\nsession\n● 2 tasks\nREPLY ${tag}\n{malformed primary output\nstatus: 12s\n❯`,
            `banner\nsession\n● 2 tasks\nREPLY ${tag}\n{malformed primary output\nREPLY ${tag}\n{malformed secondary output\nstatus: 15s\n❯`,
          ],
          expected: "{malformed secondary output",
        },
      ];

      for (const [idx, scenario] of dynamicFooterCases.entries()) {
        const turns = createTwoTurnWaitHandler();
        const ticketId = `t-dyn-footer-${scenario.id}`;
        const tag = `[linear-mode run=run-pane-read-and-footer-dedup ticket=${ticketId} attempt=1 seat=rev-codex]`;
        const fullName = `run-pane-read-and-footer-dedup:${ticketId}:rev-codex:a1`;
        const askId = "ask";
        const workerPaneId = `w4:p${165 + idx}`;
        const panes = scenario.buildPanes({ fullName, tag, askId });
        const { transport } = createContractHerdrTransport({
          identity: {
            agent: "codex",
            fullName,
            shortName: "reviewer-rev-codex",
            role: "Reviewer",
            paneId: workerPaneId,
          },
          tabId: `w4:t${165 + idx}`,
          doing: `ACK ${tag}`,
          onAsk: () => askId,
          onWait: turns.onWait,
          onReadPane: (paneId) => {
            const active =
              scenario.target === "creator" ? "w4:p1" : workerPaneId;
            if (paneId !== active) {
              return "idle pane";
            }
            return panes[turns.getTurn()] ?? panes[0];
          },
        });
        const res = await makeHerdrTestDispatcher({
          runId: "run-pane-read-and-footer-dedup",
          controlPlane: cp.controlPlane,
          transport,
        }).dispatchRole({
          ticketId,
          role: "Reviewer",
          seatId: "rev-codex",
          attempt: 1,
          cwd: `/tmp/wt/${ticketId}`,
          subject: `Dynamic footer dedup ${scenario.id}`,
          prompt: "Deduplicate stale reply across dynamic footer redraw",
        });
        assert.equal(res.status, "completed", `case=${scenario.id}`);
        assert.equal(
          turns.getTurn(),
          2,
          `${scenario.id} must reject stale reply with mutated TUI footer on Turn 1`,
        );
        if (res.status === "completed") {
          assert.equal(res.replyBody, scenario.expected);
        }
      }
    } finally {
      cp.cleanup();
    }
  });
});
