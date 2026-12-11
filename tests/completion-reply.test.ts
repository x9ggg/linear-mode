import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { LiveCommandResult } from "../src/adapters/live/runner.ts";
import { DEFAULT_RED_LINE_POLICY } from "../src/config/config.ts";
import {
  createRoleDispatcher,
  type DispatchRoleOutcome,
} from "../src/dispatch/role-dispatch.ts";
import type {
  AgentLifecycleState,
  LinearModeConfig,
} from "../src/domain/types.ts";
import { openRunControlPlane } from "../src/state/checkpoint.ts";
import { ensureRunStateDirs } from "../src/state/paths.ts";
import {
  createHerdrPatmatTransport,
  createInMemoryTransport,
} from "../src/transport/index.ts";

const PROTOCOL_RUN_ID = "run-protocol-boundary";
const PROTOCOL_SEAT = "rev-proto";
const CREATOR_PANE = "w9:p1";
const TURN2_SENTINEL = '{"sentinel":"turn2"}';

function makeTag(ticketId: string): string {
  return `[linear-mode run=${PROTOCOL_RUN_ID} ticket=${ticketId} attempt=1 seat=${PROTOCOL_SEAT}]`;
}

function makeFullName(ticketId: string): string {
  return `${PROTOCOL_RUN_ID}:${ticketId}:${PROTOCOL_SEAT}:a1`;
}

function protocolConfig(): LinearModeConfig {
  const tier = {
    cli: "codex",
    model: "gpt-5.4",
    afkArgs: "auto" as const,
    reasoningBudget: "low" as const,
  };
  const alt = {
    cli: "claude",
    model: "claude-sonnet-4-6",
    afkArgs: "auto" as const,
    reasoningBudget: "low" as const,
  };
  return {
    schemaVersion: 1,
    roles: {
      Coordinator: { primary: alt, secondary: tier },
      Researcher: { primary: tier, secondary: alt },
      Implementer: { primary: tier, secondary: alt },
      Reviewer: [{ seatId: PROTOCOL_SEAT, primary: tier, secondary: alt }],
      Verifier: [{ seatId: "ver-proto", primary: alt, secondary: tier }],
    },
    redLine: DEFAULT_RED_LINE_POLICY,
    modelAliases: {},
    cliDefaultModels: {},
  };
}

async function withProtocolControlPlane<T>(
  run: (
    controlPlane: ReturnType<typeof openRunControlPlane>,
  ) => Promise<T>,
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "lm-completion-proto-"));
  const cp = openRunControlPlane({
    runId: PROTOCOL_RUN_ID,
    stateRoot: root,
    now: () => "2026-12-10T00:00:00.000Z",
  });
  ensureRunStateDirs(cp.inspect.paths);
  cp.lifecycle.init({ holderId: "proto-coord", tier: "primary" });
  try {
    return await run(cp);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

interface TurnWaitFrame {
  readonly state: AgentLifecycleState;
  readonly reply?: string;
}

interface ScriptedHerdrScenario {
  readonly ticketId: string;
  readonly askId?: string;
  readonly ackState?: AgentLifecycleState;
  readonly ackReply?: string;
  readonly doing?: (turn: number, asked: boolean) => string | undefined;
  readonly creatorPane?: (
    turn: number,
    asked: boolean,
  ) => string | LiveCommandResult;
  readonly workerPane?: (
    turn: number,
    asked: boolean,
  ) => string | LiveCommandResult;
  readonly turn1?: TurnWaitFrame;
  readonly turn2?: TurnWaitFrame;
}

function cmdSuccess(stdout: string): LiveCommandResult {
  return { ok: true, exitCode: 0, stdout, stderr: "", timedOut: false };
}

function cmdFailure(stderr: string): LiveCommandResult {
  return { ok: false, exitCode: 1, stdout: "", stderr, timedOut: false };
}

function waitPayloadJson(
  fullName: string,
  paneId: string,
  frame: TurnWaitFrame,
): string {
  return JSON.stringify({
    id: "cli:agent:wait",
    result: {
      agent: {
        agent: "codex",
        agent_status: frame.state,
        name: fullName,
        pane_id: paneId,
        ...(frame.reply !== undefined ? { reply: frame.reply } : {}),
        tokens: {
          name: fullName,
          role: "Reviewer",
          short: `reviewer-${PROTOCOL_SEAT}`,
        },
      },
      type: "agent_info",
    },
  });
}

async function runScriptedHerdrDispatch(
  controlPlane: ReturnType<typeof openRunControlPlane>,
  scenario: ScriptedHerdrScenario,
): Promise<{ readonly outcome: DispatchRoleOutcome; readonly turn: number }> {
  const fullName = makeFullName(scenario.ticketId);
  const paneId = "w9:p20";
  const tabId = "w9:t20";
  const askId = scenario.askId ?? "ask-proto-1";
  const tag = makeTag(scenario.ticketId);
  let asked = false;
  let waitCount = 0;
  let turn = 0;

  const transport = createHerdrPatmatTransport({
    defaultTimeoutMs: 1_500,
    runner: (cmd, args) => {
      if (cmd === "herdr" && args[0] === "status") {
        return cmdSuccess("ok");
      }
      if (cmd === "herdr" && args[0] === "tab" && args[1] === "create") {
        return cmdSuccess(
          JSON.stringify({
            id: "cli:tab:create",
            result: {
              tab: { tab_id: tabId },
              root_pane: { pane_id: paneId },
            },
          }),
        );
      }
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "start") {
        return cmdSuccess(
          JSON.stringify({
            id: "cli:agent:start",
            result: {
              agent: {
                agent: "codex",
                agent_status: "idle",
                name: fullName,
                pane_id: paneId,
              },
              type: "agent_info",
            },
          }),
        );
      }
      if (cmd === "patmat" && args[0] === "ask") {
        asked = true;
        return cmdSuccess(askId);
      }
      if (cmd === "patmat" && args[0] === "who") {
        const doing =
          scenario.doing !== undefined
            ? scenario.doing(turn, asked)
            : `ACK ${tag}`;
        return cmdSuccess(
          JSON.stringify([
            {
              agent: "codex",
              agent_status: "working",
              name: fullName,
              pane_id: paneId,
              tab_id: tabId,
              tokens: {
                name: fullName,
                role: "Reviewer",
                short: `reviewer-${PROTOCOL_SEAT}`,
                ...(doing !== undefined ? { doing } : {}),
              },
            },
          ]),
        );
      }
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
        waitCount += 1;
        if (waitCount === 1) {
          return cmdSuccess(
            waitPayloadJson(fullName, paneId, {
              state: scenario.ackState ?? "working",
              ...(scenario.ackReply !== undefined
                ? { reply: scenario.ackReply }
                : {}),
            }),
          );
        }
        if (waitCount === 2) {
          turn = 1;
          return cmdSuccess(
            waitPayloadJson(
              fullName,
              paneId,
              scenario.turn1 ?? { state: "idle" },
            ),
          );
        }
        if (waitCount === 3) {
          return cmdSuccess(
            waitPayloadJson(fullName, paneId, { state: "working" }),
          );
        }
        turn = 2;
        return cmdSuccess(
          waitPayloadJson(
            fullName,
            paneId,
            scenario.turn2 ?? { state: "done", reply: TURN2_SENTINEL },
          ),
        );
      }
      if (cmd === "herdr" && args[0] === "pane" && args[1] === "read") {
        const readFn =
          args[2] === CREATOR_PANE ? scenario.creatorPane : scenario.workerPane;
        const val = readFn !== undefined ? readFn(turn, asked) : "pane ready";
        return typeof val === "string" ? cmdSuccess(val) : val;
      }
      if (
        (cmd === "patmat" && args[0] === "dismiss") ||
        (cmd === "herdr" && args[0] === "pane" && args[1] === "close")
      ) {
        return cmdSuccess("ok");
      }
      return cmdFailure(`Unexpected command: ${cmd} ${args.join(" ")}`);
    },
  });

  const dispatcher = createRoleDispatcher({
    runId: PROTOCOL_RUN_ID,
    config: protocolConfig(),
    controlPlane,
    expectedEpoch: 1,
    baseEnv: { PATH: "/usr/bin:/bin" },
    timeouts: {
      ackTimeoutMs: 100,
      completionTimeoutMs: 300,
      completionPollIntervalMs: 10,
    },
    transportContext: { env: { HERDR_ENV: "1" } },
    transport,
    creatorPaneId: CREATOR_PANE,
  });

  const outcome = await dispatcher.dispatchRole({
    ticketId: scenario.ticketId,
    role: "Reviewer",
    seatId: PROTOCOL_SEAT,
    attempt: 1,
    cwd: `/tmp/wt/${scenario.ticketId}`,
    subject: `Protocol check ${scenario.ticketId}`,
    prompt: "Execute protocol scenario",
  });
  return { outcome, turn };
}

async function runNativeNormalization(
  controlPlane: ReturnType<typeof openRunControlPlane>,
  ticketId: string,
  output: string,
): Promise<string> {
  const dispatcher = createRoleDispatcher({
    runId: PROTOCOL_RUN_ID,
    config: protocolConfig(),
    controlPlane,
    expectedEpoch: 1,
    baseEnv: { PATH: "/usr/bin:/bin" },
    timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 150 },
    transportContext: { env: { CLAUDE_CODE: "1" } },
    nativeRunner: {
      invoke: () => ({ ok: true, output }),
    },
  });
  const res = await dispatcher.dispatchRole({
    ticketId,
    role: "Reviewer",
    seatId: PROTOCOL_SEAT,
    attempt: 1,
    cwd: `/tmp/wt/${ticketId}`,
    subject: "Normalize native output",
    prompt: "Emit reply",
  });
  assert.equal(res.status, "completed", `ticket=${ticketId}`);
  return res.status === "completed" ? res.replyBody : "";
}

describe("Dispatch completion-reply protocol (public RoleDispatcher boundary)", () => {
  it("filters ACK-only and TUI-noise wait replies across turns while accepting substantive replies and guarding working->idle commentary ACK", async () => {
    await withProtocolControlPlane(async (cp) => {
      const ignoredTurn1Builders: readonly ((tag: string) => string | undefined)[] =
        [
          () => undefined,
          () => "",
          () => "   \n  ",
          (tag) => `ACK ${tag}`,
          (tag) => `acknowledged ${tag}`,
          (tag) => tag,
          (tag) => `ACK ${tag}\nstatus: idle\n❯`,
          (tag) =>
            `acknowledged ${tag}\n────────\nstatus: 10s · 5k tok\nmode: auto\n? for shortcuts · 92% left\n❯`,
          (tag) => `${tag}\ncodex> \nstatus: working`,
          () => "status: idle\n❯",
          () => "────────\n? for shortcuts · 92% left\n❯",
        ];

      for (const [idx, buildReply] of ignoredTurn1Builders.entries()) {
        const ticketId = `t-ack-noise-${idx}`;
        const reply = buildReply(makeTag(ticketId));
        const { outcome, turn } = await runScriptedHerdrDispatch(cp, {
          ticketId,
          turn1: {
            state: "idle",
            ...(reply !== undefined ? { reply } : {}),
          },
        });
        assert.equal(outcome.status, "completed", `ignoredIdx=${idx}`);
        assert.equal(turn, 2, `ACK/noise case ${idx} must wait for Turn 2`);
        if (outcome.status === "completed") {
          assert.equal(outcome.replyBody, TURN2_SENTINEL);
        }
      }

      const immediateCases: readonly {
        readonly id: string;
        readonly buildReply: (tag: string) => string;
        readonly expected: (tag: string) => string;
      }[] = [
        {
          id: "tag-newline-json",
          buildReply: (tag) => `${tag}\n{"ok":true}`,
          expected: () => '{"ok":true}',
        },
        {
          id: "tag-inline-json",
          buildReply: (tag) => `${tag} {"ok":true}`,
          expected: () => '{"ok":true}',
        },
        {
          id: "ack-inline-json",
          buildReply: (tag) => `ACK ${tag} {"ok":true}`,
          expected: () => '{"ok":true}',
        },
        {
          id: "reply-inline-json",
          buildReply: (tag) => `REPLY ${tag} {"ok":true}`,
          expected: () => '{"ok":true}',
        },
        {
          id: "bare-done",
          buildReply: (tag) => `DONE ${tag}`,
          expected: (tag) => `DONE ${tag}`,
        },
        {
          id: "status-prose",
          buildReply: () => "Status: PASS",
          expected: () => "Status: PASS",
        },
        {
          id: "mode-prose",
          buildReply: () => "Mode: full_auto",
          expected: () => "Mode: full_auto",
        },
        {
          id: "plain-summary",
          buildReply: () => "Plain completion summary",
          expected: () => "Plain completion summary",
        },
      ];

      for (const tc of immediateCases) {
        const ticketId = `t-real-${tc.id}`;
        const tag = makeTag(ticketId);
        const { outcome, turn } = await runScriptedHerdrDispatch(cp, {
          ticketId,
          turn1: { state: "idle", reply: tc.buildReply(tag) },
        });
        assert.equal(outcome.status, "completed", `real=${tc.id}`);
        assert.equal(turn, 1, `real=${tc.id} should complete on Turn 1`);
        if (outcome.status === "completed") {
          assert.equal(outcome.replyBody, tc.expected(tag));
        }
      }

      // Spec A.1: working ACK with commentary + transient idle stays open in both Herdr and in-memory transports
      for (const mode of ["omitted", "echoed", "noise"] as const) {
        const ticketId = `t-work-idle-${mode}`;
        const tag = makeTag(ticketId);
        const ackNote = `ACK ${tag} starting checks`;
        const turn1Reply =
          mode === "omitted"
            ? undefined
            : mode === "echoed"
              ? ackNote
              : `ACK ${tag}\nstatus: idle\n❯`;
        const { outcome, turn } = await runScriptedHerdrDispatch(cp, {
          ticketId,
          ackState: "working",
          ackReply: ackNote,
          doing: () => undefined,
          turn1: {
            state: "idle",
            ...(turn1Reply !== undefined ? { reply: turn1Reply } : {}),
          },
        });
        assert.equal(outcome.status, "completed", `mode=${mode}`);
        assert.equal(turn, 2, `working->idle (${mode}) must wait for Turn 2`);
      }

      // In-memory verification of single-shot done->done vs working commentary ACK -> transient idle -> Turn 2
      const { transport, control } = createInMemoryTransport({
        agentHandler: async (ctx) => {
          const tag = /\[linear-mode[^\]]+\]/.exec(ctx.body)?.[0] ?? "";
          ctx.setReply(`ACK ${tag} starting checks`);
          ctx.setState("working");
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
          ctx.setState("idle");
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
          ctx.setState("working");
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
          ctx.setReply('{"verdict":"PASS","inMemory":true}');
          ctx.setState("idle");
        },
      });
      const memDispatcher = createRoleDispatcher({
        runId: PROTOCOL_RUN_ID,
        config: protocolConfig(),
        controlPlane: cp,
        expectedEpoch: 1,
        baseEnv: { PATH: "/usr/bin:/bin" },
        timeouts: {
          ackTimeoutMs: 100,
          completionTimeoutMs: 350,
          completionPollIntervalMs: 12,
        },
        transportContext: { env: { HERDR_ENV: "1" } },
        transport,
        creatorPaneId: CREATOR_PANE,
      });
      const memRes = await memDispatcher.dispatchRole({
        ticketId: "t-mem-commentary-ack",
        role: "Reviewer",
        seatId: PROTOCOL_SEAT,
        attempt: 1,
        cwd: "/tmp/wt/t-mem-commentary-ack",
        subject: "In-memory commentary ACK",
        prompt: "Keep pane open past transient idle",
      });
      assert.equal(memRes.status, "completed");
      if (memRes.status === "completed") {
        assert.equal(memRes.replyBody, '{"verdict":"PASS","inMemory":true}');
      }
      assert.deepEqual(control.getOpenPanes(), []);
    });
  });

  it("normalizes tagged, multiline ACK-prefixed, and leading-JSON replies through host-native dispatch", async () => {
    await withProtocolControlPlane(async (cp) => {
      const cases: readonly {
        readonly id: string;
        readonly buildInput: (tag: string) => string;
        readonly expected: (tag: string) => string;
      }[] = [
        { id: "empty", buildInput: () => "", expected: () => "" },
        { id: "whitespace", buildInput: () => "   \n  ", expected: () => "" },
        {
          id: "reply-inline",
          buildInput: (tag) => `REPLY ${tag} {"verdict":"PASS"}`,
          expected: () => '{"verdict":"PASS"}',
        },
        {
          id: "done-inline",
          buildInput: (tag) => `DONE ${tag} {"verdict":"PASS"}`,
          expected: () => '{"verdict":"PASS"}',
        },
        {
          id: "reply-multiline-prompt",
          buildInput: (tag) => `REPLY ${tag}\n{"verdict":"PASS"}\n❯`,
          expected: () => '{"verdict":"PASS"}',
        },
        {
          id: "tag-newline",
          buildInput: (tag) => `${tag}\n{"verdict":"PASS"}`,
          expected: () => '{"verdict":"PASS"}',
        },
        {
          id: "ack-newline-footer",
          buildInput: (tag) => `ACK ${tag}\n{"verdict":"PASS"}\nstatus: idle\n❯`,
          expected: () => '{"verdict":"PASS"}',
        },
        {
          id: "tag-inline",
          buildInput: (tag) => `${tag} {"verdict":"PASS"}`,
          expected: () => '{"verdict":"PASS"}',
        },
        {
          id: "ack-inline",
          buildInput: (tag) => `ACK ${tag} {"verdict":"PASS"}`,
          expected: () => '{"verdict":"PASS"}',
        },
        {
          id: "acknowledged-colon",
          buildInput: (tag) =>
            `acknowledged ${tag}: {"verdict":"PASS"}\nstatus: idle\n❯`,
          expected: () => '{"verdict":"PASS"}',
        },
        {
          id: "tag-multiline-json",
          buildInput: (tag) => `${tag} {\n  "verdict": "PASS"\n}\n❯`,
          expected: () => '{\n  "verdict": "PASS"\n}',
        },
        {
          id: "raw-json-footer",
          buildInput: () => `{"verdict":"PASS"}\nstatus: idle\n❯`,
          expected: () => '{"verdict":"PASS"}',
        },
        {
          id: "plain-prose",
          buildInput: () => "  Plain completion summary  ",
          expected: () => "Plain completion summary",
        },
        {
          id: "prefixed-note",
          buildInput: (tag) => `Note: ${tag} {"verdict":"PASS"}`,
          expected: (tag) => `Note: ${tag} {"verdict":"PASS"}`,
        },
      ];

      for (const tc of cases) {
        const ticketId = `t-norm-${tc.id}`;
        const tag = makeTag(ticketId);
        const actual = await runNativeNormalization(
          cp,
          ticketId,
          tc.buildInput(tag),
        );
        assert.equal(actual, tc.expected(tag), `case=${tc.id}`);
      }
    });
  });

  it("extracts line-anchored inline and multiline REPLY/DONE payloads across </hc> frames, TUI footers, and malformed JSON redraws", async () => {
    await withProtocolControlPlane(async (cp) => {
      // Non-anchored mention must NOT complete on Turn 1
      const nonAnchored = await runScriptedHerdrDispatch(cp, {
        ticketId: "t-non-anchored",
        workerPane: (turn) =>
          turn === 0
            ? "worker ready"
            : `worker ready\nPlanning patmat reply --re ask-1\nNote: REPLY ${makeTag("t-non-anchored")} later`,
      });
      assert.equal(nonAnchored.turn, 2);

      const workerCases: readonly {
        readonly id: string;
        readonly buildDelta: (tag: string) => string;
        readonly expected: (tag: string) => string;
        readonly parseJson?: Record<string, unknown>;
      }[] = [
        {
          id: "inline-hc-json",
          buildDelta: (tag) => `REPLY ${tag} {"ok":true}</hc>\ntrailing`,
          expected: () => '{"ok":true}',
        },
        {
          id: "multiline-hc-json",
          buildDelta: (tag) => `REPLY ${tag}\n{"multi":true}</hc>\ntrailing`,
          expected: () => '{"multi":true}',
        },
        {
          id: "inline-hc-empty",
          buildDelta: (tag) => `REPLY ${tag} </hc>\ntrailing`,
          expected: (tag) => `REPLY ${tag} </hc>`,
        },
        {
          id: "bare-done",
          buildDelta: (tag) => `DONE ${tag}`,
          expected: (tag) => `DONE ${tag}`,
        },
        {
          id: "inline-json-literal-hc",
          buildDelta: (tag) =>
            `REPLY ${tag} {"summary":"handles </hc> tags"}</hc>\ntrailing`,
          expected: () => "",
          parseJson: { summary: "handles </hc> tags" },
        },
        {
          id: "inline-multi-json-literal-hc",
          buildDelta: (tag) =>
            `REPLY ${tag} {\n  "summary": "handles </hc> tags"\n}</hc>\ntrailing`,
          expected: () => "",
          parseJson: { summary: "handles </hc> tags" },
        },
        {
          id: "multiline-json-literal-hc",
          buildDelta: (tag) =>
            `REPLY ${tag}\n{\n  "summary": "handles </hc> tags"\n}</hc>\ntrailing`,
          expected: () => "",
          parseJson: { summary: "handles </hc> tags" },
        },
        {
          id: "inline-unpaired-quote",
          buildDelta: (tag) => `REPLY ${tag} {note: 5" wide}</hc>\ntrailing`,
          expected: () => '{note: 5" wide}',
        },
        {
          id: "inline-plain-prose",
          buildDelta: (tag) => `REPLY ${tag} All done</hc>\ntrailing`,
          expected: () => "All done",
        },
        {
          id: "inline-non-json-hc",
          buildDelta: (tag) => `REPLY ${tag} {not json}</hc>\ntrailing`,
          expected: () => "{not json}",
        },
        {
          id: "inline-non-json-footer",
          buildDelta: (tag) => `REPLY ${tag} {not json} note\n────────\n❯`,
          expected: () => "{not json} note",
        },
        {
          id: "multiline-non-json",
          buildDelta: (tag) => `REPLY ${tag}\n{not json} plain prose`,
          expected: () => "{not json} plain prose",
        },
        {
          id: "inline-json-codex-prompt",
          buildDelta: (tag) => `REPLY ${tag} {"verdict":"PASS"} codex> `,
          expected: () => "",
          parseJson: { verdict: "PASS" },
        },
        {
          id: "inline-multiline-codex",
          buildDelta: (tag) =>
            `REPLY ${tag} {\n  "inlineMulti": true\n}\ncodex> `,
          expected: () => "",
          parseJson: { inlineMulti: true },
        },
        {
          id: "multiline-json-codex",
          buildDelta: (tag) =>
            `REPLY ${tag}\n{\n  "verdict": "PASS"\n}\ncodex> `,
          expected: () => "",
          parseJson: { verdict: "PASS" },
        },
        {
          id: "leading-prompt-before-json",
          buildDelta: (tag) => `REPLY ${tag}\n❯\n{"verdict":"PASS"}\n❯`,
          expected: () => '{"verdict":"PASS"}',
        },
        {
          id: "leading-rule-before-json",
          buildDelta: (tag) =>
            `REPLY ${tag}\n────────\n{"verdict":"PASS"}\n────────\n❯`,
          expected: () => '{"verdict":"PASS"}',
        },
        {
          id: "plain-not-clobbered-by-prior-json",
          buildDelta: (tag) =>
            `{"tool":"read_file","ok":true}\nREPLY ${tag}\nAll done, verified manually`,
          expected: () => "All done, verified manually",
        },
        {
          id: "genuine-status-mode-prose",
          buildDelta: (tag) =>
            `REPLY ${tag}\nStatus: PASS\nMode: full_auto\n---\nSummary ok`,
          expected: () => "Status: PASS\nMode: full_auto\n---\nSummary ok",
        },
        {
          id: "status-prose-after-json-noise",
          buildDelta: (tag) => `{"noise":1}\nREPLY ${tag}\nStatus: PASS`,
          expected: () => "Status: PASS",
        },
        {
          id: "plain-with-rule-footer",
          buildDelta: (tag) => `REPLY ${tag}\nAll done\n────────\n❯`,
          expected: () => "All done",
        },
        {
          id: "plain-with-codex-footer",
          buildDelta: (tag) => `REPLY ${tag}\nPlain summary\ncodex> `,
          expected: () => "Plain summary",
        },
      ];

      for (const tc of workerCases) {
        const ticketId = `t-wrk-${tc.id}`;
        const tag = makeTag(ticketId);
        const { outcome, turn } = await runScriptedHerdrDispatch(cp, {
          ticketId,
          workerPane: (curTurn) =>
            curTurn === 0
              ? "worker baseline"
              : `worker baseline\n${tc.buildDelta(tag)}`,
        });
        assert.equal(outcome.status, "completed", `case=${tc.id}`);
        assert.equal(turn, 1, `case=${tc.id} should complete on Turn 1`);
        if (outcome.status === "completed") {
          if (tc.parseJson !== undefined) {
            assert.deepEqual(
              JSON.parse(outcome.replyBody),
              tc.parseJson,
              `json=${tc.id}`,
            );
          } else {
            assert.equal(outcome.replyBody, tc.expected(tag), `text=${tc.id}`);
          }
        }
      }

      // Genuine TUI footers strip cleanly with preceding JSON or bare DONE
      const footers = [
        "codex> ",
        "❯",
        "claude❯ ",
        "kimi> ",
        "cursor❯ ",
        "opencode> ",
        "pi> ",
        "────────\n❯",
        "status: 10s\nmode: auto\n────────\n❯",
        "════════════\nstatus: 12s · 6k tok\nmode: read-only · ❯",
        "? for shortcuts · 92% left\n────────\n❯",
      ];
      for (const [idx, footer] of footers.entries()) {
        const jsonTicket = `t-ftr-json-${idx}`;
        const jsonTag = makeTag(jsonTicket);
        const withJson = await runScriptedHerdrDispatch(cp, {
          ticketId: jsonTicket,
          workerPane: (t) =>
            t === 0
              ? "worker baseline"
              : `worker baseline\n{"verdict":"PASS"}\nDONE ${jsonTag}\n${footer}`,
        });
        assert.equal(withJson.turn, 1, `withJson=${idx}`);
        assert.equal(
          withJson.outcome.status === "completed"
            ? withJson.outcome.replyBody
            : "",
          '{"verdict":"PASS"}',
        );

        const bareTicket = `t-ftr-bare-${idx}`;
        const bareTag = makeTag(bareTicket);
        const bare = await runScriptedHerdrDispatch(cp, {
          ticketId: bareTicket,
          workerPane: (t) =>
            t === 0
              ? "worker baseline"
              : `worker baseline\nDONE ${bareTag}\n${footer}`,
        });
        assert.equal(bare.turn, 1, `bare=${idx}`);
        assert.equal(
          bare.outcome.status === "completed" ? bare.outcome.replyBody : "",
          `DONE ${bareTag}`,
        );
      }

      // Malformed Secondary JSON starting with '{' strips trailing TUI chrome and NEVER resurrects Primary JSON
      const malformedTicket = "t-malformed-sec";
      const malformedTag = makeTag(malformedTicket);
      const malformedRes = await runScriptedHerdrDispatch(cp, {
        ticketId: malformedTicket,
        workerPane: (t) =>
          t === 0
            ? `coord v1\nREPLY ${malformedTag}\n{"from":"primary","verdict":"FAIL"}\n❯`
            : `coord v2\nREPLY ${malformedTag}\n{"from":"primary","verdict":"FAIL"}\nREPLY ${malformedTag}\n{malformed secondary output\n❯`,
      });
      assert.equal(malformedRes.turn, 1);
      assert.equal(malformedRes.outcome.status, "completed");
      if (malformedRes.outcome.status === "completed") {
        assert.equal(
          malformedRes.outcome.replyBody,
          "{malformed secondary output",
        );
      }

      // Spec A.3: stale malformed '{' payload with changing TUI footer on drop-tail redraw deduplicates on Turn 1
      const staleMalformedTicket = "t-stale-malformed-redraw";
      const staleMalformedTag = makeTag(staleMalformedTicket);
      const staleMalformedRes = await runScriptedHerdrDispatch(cp, {
        ticketId: staleMalformedTicket,
        workerPane: (t) => {
          if (t === 0) {
            return `banner\nsession\n● 1 task\nREPLY ${staleMalformedTag}\n{broken payload\nstatus: 10s\n❯`;
          }
          if (t === 1) {
            return `banner\nsession\n● 2 tasks\nREPLY ${staleMalformedTag}\n{broken payload\nstatus: 12s\n❯`;
          }
          return `banner\nsession\n● 2 tasks\nREPLY ${staleMalformedTag}\n{broken payload\nREPLY ${staleMalformedTag}\n{broken payload\nstatus: 14s\n❯`;
        },
        turn2: { state: "idle" },
      });
      assert.equal(staleMalformedRes.turn, 2);
      assert.equal(staleMalformedRes.outcome.status, "completed");
      if (staleMalformedRes.outcome.status === "completed") {
        assert.equal(staleMalformedRes.outcome.replyBody, "{broken payload");
      }

      // Dropped tail with blank lines & indentation inside JSON deduplicates on Turn 1 and preserves exact formatting on creator pane
      const blankTicket = "t-blank-indent-dedup";
      const blankTag = makeTag(blankTicket);
      const jsonBlock = `{\n\n  "verdict": "FAIL"\n\n}`;
      const blankRes = await runScriptedHerdrDispatch(cp, {
        ticketId: blankTicket,
        creatorPane: (t) => {
          if (t === 0) {
            return `banner\nsession\n\n● 1 task\nREPLY ${blankTag} ${jsonBlock}\n\n❯`;
          }
          if (t === 1) {
            return `banner\nsession\n\n● 2 tasks\nREPLY ${blankTag} ${jsonBlock}\n\n❯`;
          }
          return `banner\nsession\n\n● 2 tasks\nREPLY ${blankTag} ${jsonBlock}\n\n❯\nREPLY ${blankTag} ${jsonBlock}\n\n❯`;
        },
        turn2: { state: "idle" },
      });
      assert.equal(blankRes.turn, 2);
      assert.equal(blankRes.outcome.status, "completed");
      if (blankRes.outcome.status === "completed") {
        assert.equal(blankRes.outcome.replyBody, jsonBlock);
      }
    });
  });

  it("routes ask-scoped creator-pane envelopes, validates ACK anchoring, and deduplicates redraws including dynamic footers", async () => {
    await withProtocolControlPlane(async (cp) => {
      // Multi-envelope creator pane routes exact askId cleanly across <hc> forms & attributes
      const routingCases: readonly {
        readonly askId: string;
        readonly expected: Record<string, unknown>;
      }[] = [
        { askId: "ask-1", expected: { seat: "a" } },
        { askId: "ask-2", expected: { seat: "b" } },
        { askId: "ask-3", expected: { seat: "c" } },
        { askId: "ask-attr-1", expected: { seat: "attr-a" } },
        { askId: "ask-attr-2", expected: { seat: "attr-b" } },
      ];
      for (const tc of routingCases) {
        const ticketId = `t-env-${tc.askId}`;
        const tag = makeTag(ticketId);
        const sharedDelta = [
          `<hc>[pat&mat from=a re=ask-1] {"seat":"a"}</hc>`,
          `<hc>`,
          `[pat&mat from=b re=ask-2]`,
          `REPLY ${tag}`,
          `{`,
          `  "seat": "b"`,
          `}`,
          `</hc>`,
          `[pat&mat from=c re=ask-3]`,
          `{"seat":"c"}`,
          `<hc from=worker-1>[pat&mat from=worker-1 re=ask-attr-1] ${tag} {"seat":"attr-a"}</hc>`,
          `<hc from=worker-2 id="7">`,
          `[pat&mat from=worker-2 re=ask-attr-2]`,
          `ACK ${tag} {"seat":"attr-b"}`,
          `</hc>`,
        ].join("\n");
        const { outcome, turn } = await runScriptedHerdrDispatch(cp, {
          ticketId,
          askId: tc.askId,
          creatorPane: (t) =>
            t === 0 ? "coord baseline" : `coord baseline\n${sharedDelta}`,
        });
        assert.equal(turn, 1, `askId=${tc.askId}`);
        assert.equal(outcome.status, "completed");
        if (outcome.status === "completed") {
          assert.deepEqual(JSON.parse(outcome.replyBody), tc.expected);
        }
      }

      // Closed vs unclosed creator envelopes: positive Turn-1 completions
      const creatorPositiveCases: readonly {
        readonly id: string;
        readonly askId: string;
        readonly buildDelta: (tag: string) => string;
        readonly expected: (tag: string) => string;
      }[] = [
        {
          id: "closed-tag-json",
          askId: "ask-c1",
          buildDelta: (tag) =>
            `<hc>[pat&mat from=w re=ask-c1]\n${tag}\n{"verdict":"PASS"}\n</hc>`,
          expected: () => '{"verdict":"PASS"}',
        },
        {
          id: "closed-ack-pretty-json",
          askId: "ask-c1",
          buildDelta: (tag) =>
            `<hc>[pat&mat from=w re=ask-c1]\nACK ${tag}\n\n{\n  "verdict": "PASS"\n}\n</hc>`,
          expected: () => '{\n  "verdict": "PASS"\n}',
        },
        {
          id: "closed-tag-plain",
          askId: "ask-c1",
          buildDelta: (tag) =>
            `<hc>[pat&mat from=w re=ask-c1]\n${tag}\nExplicit closed reply</hc>`,
          expected: (tag) => `${tag}\nExplicit closed reply`,
        },
        {
          id: "unclosed-ack-then-json",
          askId: "ask-c1",
          buildDelta: (tag) =>
            `[pat&mat from=w re=ask-c1]\nACK ${tag}\nstatus: idle\n❯\n[pat&mat from=w re=ask-c1]\n{"verdict":"PASS","turn":2}\n❯`,
          expected: () => '{"verdict":"PASS","turn":2}',
        },
        {
          id: "unclosed-plain-multiline",
          askId: "ask-c1",
          buildDelta: () =>
            `[pat&mat from=w re=ask-c1]\nPlain text summary\nSecond line`,
          expected: () => "Plain text summary\nSecond line",
        },
        {
          id: "unframed-reply-before-next-header",
          askId: "ask-missing",
          buildDelta: (tag) =>
            `REPLY ${tag}\n{\n  "unframed": true\n}\n[pat&mat from=other re=ask-99]\n{"other":true}`,
          expected: () => '{\n  "unframed": true\n}',
        },
        {
          id: "unframed-multiline-hc-empty",
          askId: "ask-missing",
          buildDelta: (tag) => `REPLY ${tag}\n</hc>\ntrailing`,
          expected: (tag) => `REPLY ${tag}`,
        },
      ];
      for (const tc of creatorPositiveCases) {
        const ticketId = `t-cr-pos-${tc.id}`;
        const tag = makeTag(ticketId);
        const { outcome, turn } = await runScriptedHerdrDispatch(cp, {
          ticketId,
          askId: tc.askId,
          creatorPane: (t) =>
            t === 0 ? "coord baseline" : `coord baseline\n${tc.buildDelta(tag)}`,
        });
        assert.equal(turn, 1, `pos=${tc.id}`);
        assert.equal(outcome.status, "completed");
        if (outcome.status === "completed") {
          assert.equal(outcome.replyBody, tc.expected(tag));
        }
      }

      // Creator-pane envelopes that MUST NOT complete Turn 1 (closed ACK, unclosed ACK+noise/non-JSON, empty, cross-seat subject hijack)
      const creatorWaitCases: readonly {
        readonly id: string;
        readonly askId: string;
        readonly buildDelta: (tag: string) => string;
      }[] = [
        {
          id: "closed-ack-only",
          askId: "ask-c1",
          buildDelta: (tag) =>
            `<hc>[pat&mat from=w re=ask-c1]\nACK ${tag}\n</hc>`,
        },
        {
          id: "unclosed-ack-status",
          askId: "ask-c1",
          buildDelta: (tag) =>
            `[pat&mat from=w re=ask-c1]\nACK ${tag}\nstatus: idle\n❯`,
        },
        {
          id: "unclosed-ack-non-json",
          askId: "ask-c1",
          buildDelta: (tag) =>
            `[pat&mat from=w re=ask-c1]\nACK ${tag}\n{not json}\n❯`,
        },
        {
          id: "empty-closed",
          askId: "ask-empty",
          buildDelta: () => `<hc>[pat&mat from=w re=ask-empty]</hc>`,
        },
        {
          id: "subject-re-hijack",
          askId: "ask-1",
          buildDelta: () =>
            `[pat&mat from=rev-b subject="Fix re=ask-1 parsing" re=ask-2]\n{"seatId":"rev-b","verdict":"FAIL"}`,
        },
        {
          id: "subject-re-colon-hijack",
          askId: "ask",
          buildDelta: () =>
            `[pat&mat from=other subject="Re: ask about docs" re=ask-99]\n{"other":true}`,
        },
      ];
      for (const tc of creatorWaitCases) {
        const ticketId = `t-cr-wait-${tc.id}`;
        const tag = makeTag(ticketId);
        const { outcome, turn } = await runScriptedHerdrDispatch(cp, {
          ticketId,
          askId: tc.askId,
          creatorPane: (t) =>
            t === 0 ? "coord baseline" : `coord baseline\n${tc.buildDelta(tag)}`,
        });
        assert.equal(turn, 2, `wait=${tc.id} must NOT complete on Turn 1`);
        assert.equal(outcome.status, "completed");
      }

      // Redraw deduplication: stale Primary reply on dropped tail, top-banner redraw, and unclosed non-JSON dynamic footer
      const redrawCreatorCases: readonly {
        readonly id: string;
        readonly baseline: string;
        readonly turn1: string;
        readonly turn2: string;
        readonly expected: string;
      }[] = [
        {
          id: "dropped-tail-same-fresh",
          baseline: `banner\nsession\n● 1 task\n[pat&mat from=r1:t1:rev-1:a1 re=ask]\n{"from":"primary","verdict":"FAIL"}\n❯`,
          turn1: `banner\nsession\n● 2 tasks\n[pat&mat from=r1:t1:rev-1:a1 re=ask]\n{"from":"primary","verdict":"FAIL"}\n❯`,
          turn2: `banner\nsession\n● 2 tasks\n[pat&mat from=r1:t1:rev-1:a1 re=ask]\n{"from":"primary","verdict":"FAIL"}\n❯\n[pat&mat from=r1:t1:rev-1:a1 re=ask]\n{"from":"primary","verdict":"FAIL"}\n❯`,
          expected: '{"from":"primary","verdict":"FAIL"}',
        },
        {
          id: "top-banner-redraw-distinct",
          baseline: `coord v1\n[pat&mat from=r1:t1:rev-1:a1 re=ask]\n{"from":"primary","verdict":"FAIL"}\n────────\n❯`,
          turn1: `coord v2\n[pat&mat from=r1:t1:rev-1:a1 re=ask]\n{"from":"primary","verdict":"FAIL"}\n────────\n❯`,
          turn2: `coord v2\n[pat&mat from=r1:t1:rev-1:a1 re=ask]\n{"from":"primary","verdict":"FAIL"}\n[pat&mat from=r1:t1:rev-1:a1 re=ask]\n{"from":"secondary","verdict":"PASS"}\n────────\n❯`,
          expected: '{"from":"secondary","verdict":"PASS"}',
        },
        {
          id: "unclosed-non-json-dynamic-footer",
          baseline: `banner\nsession\n● 1 task\n[pat&mat from=r1:t1:rev-1:a1 re=ask]\nPrimary plain summary\nstatus: 10s · 5k tok\n❯`,
          turn1: `banner\nsession\n● 2 tasks\n[pat&mat from=r1:t1:rev-1:a1 re=ask]\nPrimary plain summary\nstatus: 12s · 6k tok\n❯`,
          turn2: `banner\nsession\n● 2 tasks\n[pat&mat from=r1:t1:rev-1:a1 re=ask]\nPrimary plain summary\n[pat&mat from=r1:t1:rev-1:a1 re=ask]\nPrimary plain summary\nstatus: 14s · 7k tok\n❯`,
          expected: "Primary plain summary",
        },
      ];
      for (const tc of redrawCreatorCases) {
        const ticketId = `t-cr-rd-${tc.id}`;
        const { outcome, turn } = await runScriptedHerdrDispatch(cp, {
          ticketId,
          askId: "ask",
          creatorPane: (t) =>
            t === 0 ? tc.baseline : t === 1 ? tc.turn1 : tc.turn2,
          turn2: { state: "idle" },
        });
        assert.equal(turn, 2, `redraw=${tc.id} must reject Turn 1`);
        assert.equal(outcome.status, "completed");
        if (outcome.status === "completed") {
          assert.equal(outcome.replyBody, tc.expected);
        }
      }

      // Creator-pane ACK verification: positive & negative anchoring and baseline count dedup
      const otherTag = "[linear-mode run=other ticket=other attempt=1 seat=x]";
      const ackPositiveBuilders: readonly ((tag: string) => string)[] = [
        (tag) => `[pat&mat from=w re=ask-1]\nACK ${tag}`,
        (tag) => `<hc>[pat&mat from=w re=ask-1]\nACK ${tag}\n</hc>`,
        (tag) => `<hc>[pat&mat from=w re=ask-1]\nStarting task\nACK ${tag}\n</hc>`,
        (tag) => `<hc>[pat&mat from=w re=ask-1] ${tag}</hc>`,
        (tag) => `[pat&mat from=w re=ask-1]\n${tag}\n{"verdict":"PASS"}`,
        (tag) =>
          `[pat&mat from=w subject="fix \\"[foo]\\"" re=ask-1]\nACK ${tag}`,
        (tag) =>
          `[pat&mat from=w re=ask-other]\nACK ${otherTag}\n[pat&mat from=w re=ask-1]\nACK ${tag}\nstatus: idle\n❯`,
      ];
      for (const [idx, buildAck] of ackPositiveBuilders.entries()) {
        const ticketId = `t-ack-pos-${idx}`;
        const tag = makeTag(ticketId);
        const { outcome } = await runScriptedHerdrDispatch(cp, {
          ticketId,
          askId: "ask-1",
          doing: () => undefined,
          creatorPane: (_t, asked) =>
            asked ? `coord baseline\n${buildAck(tag)}` : "coord baseline",
          turn1: { state: "done", reply: '{"ackOk":true}' },
        });
        assert.equal(outcome.status, "completed", `ackPos=${idx}`);
      }

      // Positive fresh ACK duplicating a stale pre-ask ACK on top-banner redraw passes count dedup
      const freshDupAckTag = makeTag("t-ack-dup-fresh");
      const freshDupAck = await runScriptedHerdrDispatch(cp, {
        ticketId: "t-ack-dup-fresh",
        askId: "ask",
        doing: () => undefined,
        creatorPane: (_t, asked) =>
          asked
            ? `coord v2\n[pat&mat from=w re=ask]\nACK ${freshDupAckTag}\n[pat&mat from=w re=ask]\nACK ${freshDupAckTag}\n────────\n❯`
            : `coord v1\n[pat&mat from=w re=ask]\nACK ${freshDupAckTag}\n────────\n❯`,
        turn1: { state: "done", reply: '{"dupAckOk":true}' },
      });
      assert.equal(freshDupAck.outcome.status, "completed");

      const ackNegativeCases: readonly {
        readonly id: string;
        readonly askId?: string;
        readonly buildPanes: (tag: string) => {
          readonly before: string | LiveCommandResult;
          readonly after: string;
        };
      }[] = [
        {
          id: "wrong-ask-id",
          buildPanes: (tag) => ({
            before: "coord",
            after: `coord\n[pat&mat from=w re=ask-2]\nACK ${tag}`,
          }),
        },
        {
          id: "prefix-ask-id",
          buildPanes: (tag) => ({
            before: "coord",
            after: `coord\n[pat&mat from=w re=ask-10]\nACK ${tag}`,
          }),
        },
        {
          id: "missing-re",
          buildPanes: (tag) => ({
            before: "coord",
            after: `coord\n[pat&mat from=w]\nACK ${tag}`,
          }),
        },
        {
          id: "wrong-tag",
          buildPanes: () => ({
            before: "coord",
            after: `coord\n[pat&mat from=w re=ask-1]\nACK ${otherTag}`,
          }),
        },
        {
          id: "tag-only-in-subject",
          buildPanes: (tag) => ({
            before: "coord",
            after: `coord\n[pat&mat from=w subject="${tag}" re=ask-1]\nworking on it`,
          }),
        },
        {
          id: "subject-re-hijack",
          buildPanes: (tag) => ({
            before: "coord",
            after: `coord\n[pat&mat from=rev-b subject="Fix re=ask-1 parsing" re=ask-2]\nACK ${tag}`,
          }),
        },
        {
          id: "subject-re-colon-hijack",
          askId: "ask",
          buildPanes: (tag) => ({
            before: "coord",
            after: `coord\n[pat&mat from=other subject="Re: ask about docs" re=ask-99]\nACK ${tag}`,
          }),
        },
        {
          id: "unclosed-eof-absorption",
          buildPanes: (tag) => ({
            before: "coord",
            after: `coord\n[pat&mat from=w re=ask-1]\nworking on something else\n❯ echo ${tag}`,
          }),
        },
        {
          id: "unframed-line",
          buildPanes: (tag) => ({
            before: "coord",
            after: `coord\nACK ${tag} re=ask-1`,
          }),
        },
        {
          id: "other-envelope-tag",
          buildPanes: (tag) => ({
            before: "coord",
            after: `coord\n[pat&mat from=w re=ask-1]\nworking...\n[pat&mat from=other re=ask-2]\nACK ${tag}`,
          }),
        },
        {
          id: "empty-envelope-body",
          buildPanes: () => ({
            before: "coord",
            after: `coord\n[pat&mat from=w re=ask-1]`,
          }),
        },
        {
          id: "no-delta",
          buildPanes: () => ({ before: "coord", after: "coord" }),
        },
        {
          id: "stale-top-banner-redraw",
          askId: "ask",
          buildPanes: (tag) => ({
            before: `coord v1\n[pat&mat from=w re=ask]\nACK ${tag}\n────────\n❯`,
            after: `coord v2\n[pat&mat from=w re=ask]\nACK ${tag}\n────────\n❯`,
          }),
        },
        {
          id: "stale-drop-tail-redraw",
          askId: "ask",
          buildPanes: (tag) => ({
            before: `banner\nsession\n● 1 task\n[pat&mat from=w re=ask]\nACK ${tag}\n❯`,
            after: `banner\nsession\n● 2 tasks\n[pat&mat from=w re=ask]\nACK ${tag}\n❯`,
          }),
        },
        {
          id: "pre-ask-baseline-read-failed",
          buildPanes: (tag) => ({
            before: cmdFailure("herdr: pane read failed"),
            after: `coord\n[pat&mat from=w re=ask-1]\nACK ${tag}`,
          }),
        },
      ];
      for (const tc of ackNegativeCases) {
        const ticketId = `t-ack-neg-${tc.id}`;
        const tag = makeTag(ticketId);
        const panes = tc.buildPanes(tag);
        const { outcome } = await runScriptedHerdrDispatch(cp, {
          ticketId,
          askId: tc.askId ?? "ask-1",
          doing: () => "working without tag",
          creatorPane: (_t, asked) => (asked ? panes.after : panes.before),
        });
        assert.equal(outcome.status, "failed", `ackNeg=${tc.id}`);
        if (outcome.status === "failed") {
          assert.equal(outcome.code, "delivery_unacked", `ackNeg=${tc.id}`);
        }
      }
    });
  });

  it("extracts roster DONE payloads with inline card, nested worker JSON, plain text, and empty/unavailable worker fallbacks", async () => {
    await withProtocolControlPlane(async (cp) => {
      // 1. Inline DONE <tag> <json> on roster card
      const inlineTicket = "t-ros-inline";
      const inlineTag = makeTag(inlineTicket);
      const inlineRes = await runScriptedHerdrDispatch(cp, {
        ticketId: inlineTicket,
        doing: (t) =>
          t >= 1 ? `DONE ${inlineTag} {"fromCard":true}` : `ACK ${inlineTag}`,
        workerPane: () => "ignored worker log",
      });
      assert.equal(inlineRes.turn, 1);
      assert.equal(inlineRes.outcome.status, "completed");
      if (inlineRes.outcome.status === "completed") {
        assert.equal(inlineRes.outcome.replyBody, '{"fromCard":true}');
      }

      // 2. Bare DONE <tag> extracts last valid nested JSON object from noisy worker logs
      const jsonTicket = "t-ros-worker-json";
      const jsonTag = makeTag(jsonTicket);
      const workerLogs = [
        "Turn 1 log: opening { without close",
        "Checking function foo() { return 1; }",
        '{"step": 1}',
        "{",
        '  "verdict": "PASS",',
        '  "nested": { "ok": true, "escaped": "a}b\\"c" }',
        "}",
        "codex> ",
        "status {idle}",
      ].join("\n");
      const jsonRes = await runScriptedHerdrDispatch(cp, {
        ticketId: jsonTicket,
        doing: (t) => (t >= 1 ? `DONE ${jsonTag}` : `ACK ${jsonTag}`),
        workerPane: (t) =>
          t === 0 ? "worker ready" : `worker ready\n${workerLogs}`,
      });
      assert.equal(jsonRes.turn, 1);
      assert.equal(jsonRes.outcome.status, "completed");
      if (jsonRes.outcome.status === "completed") {
        assert.deepEqual(JSON.parse(jsonRes.outcome.replyBody), {
          verdict: "PASS",
          nested: { ok: true, escaped: 'a}b"c' },
        });
      }

      // 3. Bare DONE <tag> falls back to plain non-JSON worker delta
      const plainTicket = "t-ros-plain";
      const plainTag = makeTag(plainTicket);
      const plainRes = await runScriptedHerdrDispatch(cp, {
        ticketId: plainTicket,
        doing: (t) => (t >= 1 ? `DONE ${plainTag}` : `ACK ${plainTag}`),
        workerPane: (t) =>
          t === 0 ? "worker ready" : "worker ready\nplain non-json output",
      });
      assert.equal(plainRes.turn, 1);
      assert.equal(plainRes.outcome.status, "completed");
      if (plainRes.outcome.status === "completed") {
        assert.equal(plainRes.outcome.replyBody, "plain non-json output");
      }

      // 4. Bare DONE <tag> falls back to marker line when worker delta is empty or pane read fails
      for (const mode of ["empty", "unavailable"] as const) {
        const ticketId = `t-ros-${mode}`;
        const tag = makeTag(ticketId);
        const res = await runScriptedHerdrDispatch(cp, {
          ticketId,
          doing: (t) => (t >= 1 ? `DONE ${tag}` : `ACK ${tag}`),
          workerPane: () =>
            mode === "empty"
              ? "worker ready"
              : cmdFailure("herdr: worker pane read failed"),
        });
        assert.equal(res.turn, 1, `mode=${mode}`);
        assert.equal(res.outcome.status, "completed", `mode=${mode}`);
        if (res.outcome.status === "completed") {
          assert.equal(res.outcome.replyBody, `DONE ${tag}`);
        }
      }

      // 5. Omitted doing or ACK-only doing does NOT trigger roster DONE
      for (const mode of ["omitted", "ack"] as const) {
        const ticketId = `t-ros-no-${mode}`;
        const tag = makeTag(ticketId);
        const res = await runScriptedHerdrDispatch(cp, {
          ticketId,
          ...(mode === "omitted" ? { ackReply: `ACK ${tag}` } : {}),
          doing: () => (mode === "omitted" ? undefined : `ACK ${tag}`),
          workerPane: (t) => (t === 0 ? "worker ready" : "worker ready\nlog"),
        });
        assert.equal(res.turn, 2, `noRosterDone=${mode}`);
      }
    });
  });
});
