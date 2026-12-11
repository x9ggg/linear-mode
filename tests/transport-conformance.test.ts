import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  LiveCommandOptions,
  LiveCommandResult,
  LiveCommandRunner,
} from "../src/adapters/live/runner.ts";
import {
  escapeRegExp,
  extractLastJsonObject,
  extractLeadingJsonObject,
  stripTrailingAfterLeadingJsonObject,
} from "../src/domain/text-scan.ts";
import {
  type AgentLifecycleState,
  GITHUB_WRITE_TOKEN_ENV_VARS,
} from "../src/domain/types.ts";
import {
  type AgentHandle,
  type AgentReclaimPort,
  type AgentSession,
  type AgentWaitOptions,
  type AgentWaitResult,
  type AgentWaitTarget,
  type AskEnvelopeScope,
  type AskReceipt,
  type AskRequest,
  type BusQueryPort,
  computeFreshPaneDelta,
  createHerdrPatmatTransport,
  createInMemoryTransport,
  DEFAULT_IN_MEMORY_CALLER_PANE_ID,
  DEFAULT_IN_MEMORY_DAEMON_ENV,
  type EnvPatch,
  extractAskEnvelopeScopes,
  extractFramedPayloadBlock,
  type FramedPayloadBlock,
  type FreshPaneDelta,
  type HerdrPatmatTransport,
  type HerdrPatmatTransportOptions,
  type InMemoryAgentContext,
  type InMemoryAgentHandler,
  type InMemoryAgentMessageContext,
  type InMemoryDismissBehavior,
  type InMemoryNotifyBehavior,
  type InMemoryPaneCloseBehavior,
  type InMemoryRecordedMessage,
  type InMemorySpawnBehavior,
  type InMemorySpawnDecision,
  type InMemoryTransportControl,
  type InMemoryTransportOptions,
  type NotificationPayload,
  type NotificationPort,
  type NotificationResult,
  type NotificationSound,
  type ReadinessResult,
  type ReadPaneOptions,
  type ReadPaneResult,
  type ReclaimMethod,
  type ReclaimRequest,
  type ReclaimResult,
  type RosterEntry,
  type RosterEntryLookupResult,
  type RosterResult,
  type RosterTokens,
  type SessionReclaimOptions,
  type SpawnAgentFailure,
  type SpawnAgentRequest,
  type SpawnAgentResult,
  stripPaneTuiChrome,
  type TellReceipt,
  type TellRequest,
  TransportValidationError,
  type WithAgentOptions,
  type WithAgentResult,
} from "../src/transport/index.ts";
import { createHerdrTransportWithRunner } from "../src/transport/internal/herdr-driver.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACT_FIXTURE_PATH = join(
  REPO_ROOT,
  "tests",
  "fixtures",
  "herdr-patmat-contract.json",
);

interface ContractFixture {
  readonly sampleRosterEntry: Record<string, unknown>;
  readonly sampleHerdrTabCreate: Record<string, unknown>;
  readonly sampleHerdrAgentStart: Record<string, unknown>;
  readonly sampleAgentWaitWorking: Record<string, unknown>;
  readonly sampleAgentWaitIdle: Record<string, unknown>;
  readonly sampleAgentWaitBlocked: Record<string, unknown>;
  readonly sampleDismissStillWorkingError: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readFixture(): ContractFixture {
  const raw: unknown = JSON.parse(readFileSync(CONTRACT_FIXTURE_PATH, "utf8"));
  if (!isRecord(raw)) {
    throw new Error("Contract fixture must be a JSON object");
  }
  const fields = [
    "sampleRosterEntry",
    "sampleHerdrTabCreate",
    "sampleHerdrAgentStart",
    "sampleAgentWaitWorking",
    "sampleAgentWaitIdle",
    "sampleAgentWaitBlocked",
  ] as const;
  for (const field of fields) {
    if (!isRecord(raw[field])) {
      throw new Error(`Missing fixture object field ${field}`);
    }
  }
  if (typeof raw.sampleDismissStillWorkingError !== "string") {
    throw new Error("Missing sampleDismissStillWorkingError");
  }
  const sampleRosterEntry = raw.sampleRosterEntry;
  const sampleHerdrTabCreate = raw.sampleHerdrTabCreate;
  const sampleHerdrAgentStart = raw.sampleHerdrAgentStart;
  const sampleAgentWaitWorking = raw.sampleAgentWaitWorking;
  const sampleAgentWaitIdle = raw.sampleAgentWaitIdle;
  const sampleAgentWaitBlocked = raw.sampleAgentWaitBlocked;
  if (
    !isRecord(sampleRosterEntry) ||
    !isRecord(sampleHerdrTabCreate) ||
    !isRecord(sampleHerdrAgentStart) ||
    !isRecord(sampleAgentWaitWorking) ||
    !isRecord(sampleAgentWaitIdle) ||
    !isRecord(sampleAgentWaitBlocked)
  ) {
    throw new Error("Fixture validation failed");
  }
  return {
    sampleRosterEntry,
    sampleHerdrTabCreate,
    sampleHerdrAgentStart,
    sampleAgentWaitWorking,
    sampleAgentWaitIdle,
    sampleAgentWaitBlocked,
    sampleDismissStillWorkingError: raw.sampleDismissStillWorkingError,
  };
}

const FIXTURE = readFixture();

function okCmd(stdout: string, stderr = ""): LiveCommandResult {
  return { ok: true, exitCode: 0, stdout, stderr, timedOut: false };
}

function failCmd(
  stderr: string,
  opts: {
    readonly exitCode?: number;
    readonly stdout?: string;
    readonly timedOut?: boolean;
    readonly errorCode?: string;
  } = {},
): LiveCommandResult {
  return {
    ok: false,
    exitCode: opts.exitCode ?? 1,
    stdout: opts.stdout ?? "",
    stderr,
    timedOut: opts.timedOut === true,
    ...(opts.errorCode !== undefined ? { errorCode: opts.errorCode } : {}),
  };
}

function makeBaseSpawnRequest(
  overrides: Partial<SpawnAgentRequest> = {},
): SpawnAgentRequest {
  return {
    cli: "codex",
    name: "worker-1",
    fullName: "worker-1",
    role: "Implementer",
    cwd: "/workspace/linear-mode",
    ...overrides,
  };
}

function makeWaitPayloadFromFixture(
  state: AgentLifecycleState,
  paneId: string,
  fullName: string,
  reply?: string,
): Record<string, unknown> {
  const baseFixture =
    state === "working"
      ? FIXTURE.sampleAgentWaitWorking
      : state === "blocked"
        ? FIXTURE.sampleAgentWaitBlocked
        : FIXTURE.sampleAgentWaitIdle;
  const baseResult = isRecord(baseFixture.result) ? baseFixture.result : {};
  const baseAgent = isRecord(baseResult.agent) ? baseResult.agent : {};
  return {
    ...baseFixture,
    result: {
      ...baseResult,
      agent: {
        ...baseAgent,
        agent_status: state,
        name: fullName,
        pane_id: paneId,
        ...(reply !== undefined ? { reply } : {}),
      },
    },
  };
}

interface ConformanceHarness {
  readonly kind: "in-memory" | "herdr-driver";
  readonly transport: HerdrPatmatTransport;
  setReady(result: ReadinessResult): void;
  setNotifyResult(result: NotificationResult): void;
  getNotifications(): readonly NotificationPayload[];
  setStep2Failure(mode: "none" | "fail" | "timeout" | "blocked"): void;
  getOpenPanes(): readonly string[];
  getPaneEnv(
    paneId: string,
  ): Readonly<Record<string, string | undefined>> | undefined;
  setAgentState(fullNameOrPaneId: string, state: AgentLifecycleState): void;
  setWaitReply(fullNameOrPaneId: string, reply: string | undefined): void;
  appendPaneOutput(fullNameOrPaneId: string, text: string): void;
  setDismissMode(mode: "auto" | "still_working" | "fail" | "timeout"): void;
  setPaneCloseMode(mode: "auto" | "fail" | "timeout"): void;
  getDismissCalls(): readonly { readonly fullName: string; readonly force: boolean }[];
  getClosePaneCalls(): readonly string[];
}

function createInMemoryHarness(): ConformanceHarness {
  const { transport, control } = createInMemoryTransport();
  const dismissCalls: { readonly fullName: string; readonly force: boolean }[] = [];
  const closePaneCalls: string[] = [];
  const repliesByKey = new Map<string, string | undefined>();
  const agentHooks = new Map<string, InMemoryAgentContext>();

  const { transport: wiredTransport, control: wiredControl } =
    createInMemoryTransport({
      onSpawn: (ctx) => {
        agentHooks.set(ctx.handle.paneId, ctx);
        agentHooks.set(ctx.handle.fullName, ctx);
      },
    });
  void transport;
  void control;

  return {
    kind: "in-memory",
    transport: wiredTransport,
    setReady: (res) => wiredControl.setReady(res),
    setNotifyResult: (res) => wiredControl.setNotifyResult(res),
    getNotifications: () => wiredControl.getNotifications(),
    setStep2Failure: (mode) => {
      if (mode === "none") {
        wiredControl.setSpawnBehavior({ mode: "ok" });
      } else if (mode === "timeout") {
        wiredControl.setSpawnBehavior({
          mode: "fail_step2",
          code: "timeout",
          timedOut: true,
        });
      } else {
        wiredControl.setSpawnBehavior({
          mode: "fail_step2",
          code: "spawn_failed",
          timedOut: false,
          message:
            mode === "blocked"
              ? "herdr agent start reported blocked state"
              : "Simulated herdr agent start failure",
        });
      }
    },
    getOpenPanes: () => wiredControl.getOpenPanes(),
    getPaneEnv: (paneId) => wiredControl.getPaneEnv(paneId),
    setAgentState: (key, state) => wiredControl.setAgentState(key, state),
    setWaitReply: (key, reply) => {
      repliesByKey.set(key, reply);
      const ctx = agentHooks.get(key);
      if (ctx !== undefined && reply !== undefined) {
        ctx.setReply(reply);
      }
      void repliesByKey;
    },
    appendPaneOutput: (key, text) => wiredControl.appendPaneOutput(key, text),
    setDismissMode: (mode) => {
      if (mode === "auto") {
        wiredControl.setDismissBehavior(undefined);
        return;
      }
      wiredControl.setDismissBehavior((target, opts) => {
        dismissCalls.push({ fullName: target.fullName, force: opts.force });
        if (mode === "still_working" && !opts.force) {
          return {
            ok: false,
            timedOut: false,
            message: FIXTURE.sampleDismissStillWorkingError,
            stillWorkingHint: true,
          };
        }
        if (mode === "still_working" && opts.force) {
          return { ok: true };
        }
        if (mode === "timeout") {
          return { ok: false, timedOut: true, message: "dismiss timed out" };
        }
        return { ok: false, timedOut: false, message: "dismiss failed" };
      });
    },
    setPaneCloseMode: (mode) => {
      if (mode === "auto") {
        wiredControl.setPaneCloseBehavior(undefined);
        return;
      }
      wiredControl.setPaneCloseBehavior((paneId) => {
        closePaneCalls.push(paneId);
        return mode === "timeout"
          ? { ok: false, timedOut: true, message: "pane close timed out" }
          : { ok: false, timedOut: false, message: "pane close failed" };
      });
    },
    getDismissCalls: () => [...dismissCalls],
    getClosePaneCalls: () => [...closePaneCalls],
  };
}

interface SimulatedHerdrAgent {
  readonly fullName: string;
  readonly short: string;
  readonly role: string;
  readonly cwd: string;
  readonly paneId: string;
  readonly parentPaneId: string | undefined;
  state: AgentLifecycleState;
  reply: string | undefined;
}

function readFlagValue(
  args: readonly string[],
  flag: string,
): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function collectFlagValues(
  args: readonly string[],
  flag: string,
): readonly string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const val = args[i + 1];
    if (args[i] === flag && val !== undefined) {
      out.push(val);
    }
  }
  return out;
}

function createHerdrFixtureHarness(): ConformanceHarness {
  let paneSeq = 10;
  let askSeq = 0;
  let readyState: ReadinessResult = { ok: true };
  let notifyResult: NotificationResult = { ok: true };
  let step2Failure: "none" | "fail" | "timeout" | "blocked" = "none";
  let dismissMode: "auto" | "still_working" | "fail" | "timeout" = "auto";
  let paneCloseMode: "auto" | "fail" | "timeout" = "auto";

  const openPanes = new Set<string>();
  const paneEnvs = new Map<string, Readonly<Record<string, string | undefined>>>();
  const paneOutputs = new Map<string, string>();
  const agents = new Map<string, SimulatedHerdrAgent>();
  const notifications: NotificationPayload[] = [];
  const dismissCalls: { readonly fullName: string; readonly force: boolean }[] = [];
  const closePaneCalls: string[] = [];

  const findSimAgent = (key: string): SimulatedHerdrAgent | undefined => {
    for (const agent of agents.values()) {
      if (agent.paneId === key || agent.fullName === key) {
        return agent;
      }
    }
    return undefined;
  };

  const applyEnvFlags = (
    envFlags: readonly string[],
  ): Readonly<Record<string, string | undefined>> => {
    const env: Record<string, string | undefined> = {
      ...DEFAULT_IN_MEMORY_DAEMON_ENV,
    };
    for (const entry of envFlags) {
      const eq = entry.indexOf("=");
      if (eq <= 0) continue;
      const key = entry.slice(0, eq);
      const val = entry.slice(eq + 1);
      if (val === "") {
        delete env[key];
      } else {
        env[key] = val;
      }
    }
    return env;
  };

  const runner: LiveCommandRunner = (cmd, args, opts?: LiveCommandOptions) => {
    if (cmd === "herdr" && args[0] === "status") {
      if (!readyState.ok && readyState.code === "herdr_unavailable") {
        return failCmd(readyState.message, { timedOut: readyState.timedOut });
      }
      return okCmd("server: running\n");
    }

    if (cmd === "patmat" && args[0] === "who") {
      if (!readyState.ok && readyState.code === "patmat_unavailable") {
        return failCmd(readyState.message, { timedOut: readyState.timedOut });
      }
      if (!readyState.ok && readyState.code === "invalid_roster") {
        return okCmd("{invalid-roster-json");
      }
      const list = [...agents.values()].map((agent) => ({
        ...FIXTURE.sampleRosterEntry,
        agent_status: agent.state,
        cwd: agent.cwd,
        name: agent.fullName,
        pane_id: agent.paneId,
        tokens: {
          name: agent.fullName,
          role: agent.role,
          short: agent.short,
          ...(agent.parentPaneId !== undefined
            ? { parent: agent.parentPaneId }
            : {}),
        },
      }));
      return okCmd(JSON.stringify(list));
    }

    if (cmd === "herdr" && args[0] === "notification" && args[1] === "show") {
      const title = args[2] ?? "";
      const body = readFlagValue(args, "--body");
      const soundRaw = readFlagValue(args, "--sound");
      const sound: NotificationSound | undefined =
        soundRaw === "none" || soundRaw === "done" || soundRaw === "request"
          ? soundRaw
          : undefined;
      notifications.push({
        title,
        ...(body !== undefined ? { body } : {}),
        ...(sound !== undefined ? { sound } : {}),
      });
      if (!notifyResult.ok) {
        return failCmd(notifyResult.message, { timedOut: notifyResult.timedOut });
      }
      return okCmd("ok\n");
    }

    if (cmd === "patmat" && args[0] === "spawn") {
      paneSeq += 1;
      const paneId = `w8:p${paneSeq}`;
      const short = readFlagValue(args, "--name") ?? "agent";
      const fullName = readFlagValue(args, "--full-name") ?? short;
      const role = readFlagValue(args, "--role") ?? "Implementer";
      const cwd = readFlagValue(args, "--cwd") ?? "/tmp";
      openPanes.add(paneId);
      paneEnvs.set(paneId, { ...DEFAULT_IN_MEMORY_DAEMON_ENV });
      paneOutputs.set(paneId, "");
      agents.set(paneId, {
        fullName,
        short,
        role,
        cwd,
        paneId,
        parentPaneId: DEFAULT_IN_MEMORY_CALLER_PANE_ID,
        state: "idle",
        reply: undefined,
      });
      return okCmd(`Spawned ${fullName}\n`);
    }

    if (cmd === "herdr" && args[0] === "tab" && args[1] === "create") {
      paneSeq += 1;
      const tabId = `w8:t${paneSeq}`;
      const paneId = `w8:p${paneSeq}`;
      const envFlags = collectFlagValues(args, "--env");
      openPanes.add(paneId);
      paneEnvs.set(paneId, applyEnvFlags(envFlags));
      paneOutputs.set(paneId, "");
      const baseResult = isRecord(FIXTURE.sampleHerdrTabCreate.result)
        ? FIXTURE.sampleHerdrTabCreate.result
        : {};
      return okCmd(
        JSON.stringify({
          ...FIXTURE.sampleHerdrTabCreate,
          result: {
            ...baseResult,
            tab: { tab_id: tabId },
            root_pane: { pane_id: paneId },
          },
        }),
      );
    }

    if (cmd === "herdr" && args[0] === "agent" && args[1] === "start") {
      const fullName = args[2] ?? "agent";
      const cli = readFlagValue(args, "--kind") ?? "codex";
      const paneId = readFlagValue(args, "--pane") ?? "";
      if (step2Failure === "timeout") {
        return failCmd("wait timed out", { exitCode: 124, timedOut: true });
      }
      if (step2Failure === "fail") {
        return failCmd("agent start crashed", { exitCode: 1 });
      }
      if (step2Failure === "blocked") {
        return okCmd(
          JSON.stringify(
            makeWaitPayloadFromFixture("blocked", paneId, fullName),
          ),
        );
      }
      agents.set(paneId, {
        fullName,
        short: fullName,
        role: "Implementer",
        cwd: "/workspace/linear-mode",
        paneId,
        parentPaneId: undefined,
        state: "idle",
        reply: undefined,
      });
      const baseResult = isRecord(FIXTURE.sampleHerdrAgentStart.result)
        ? FIXTURE.sampleHerdrAgentStart.result
        : {};
      const baseAgent = isRecord(baseResult.agent) ? baseResult.agent : {};
      return okCmd(
        JSON.stringify({
          ...FIXTURE.sampleHerdrAgentStart,
          result: {
            ...baseResult,
            agent: {
              ...baseAgent,
              agent: cli,
              agent_status: "idle",
              name: fullName,
              pane_id: paneId,
            },
          },
        }),
      );
    }

    if (cmd === "patmat" && (args[0] === "ask" || args[0] === "tell")) {
      const target = args[1] ?? "";
      const agent = findSimAgent(target);
      if (agent === undefined) {
        return failCmd(`unknown agent ${target}`);
      }
      const subject =
        args[0] === "ask" ? readFlagValue(args, "-s") : undefined;
      const body = (opts?.input ?? "").replace(/\n$/, "");
      const header =
        subject !== undefined
          ? `[pat&mat from=caller subject=${JSON.stringify(subject)}]`
          : "[pat&mat from=caller]";
      const prev = paneOutputs.get(agent.paneId) ?? "";
      paneOutputs.set(agent.paneId, `${prev}${header}\n${body}\n`);
      if (args[0] === "ask") {
        askSeq += 1;
        return okCmd(`ask-${askSeq}\n`);
      }
      return okCmd("");
    }

    if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
      const target = args[2] ?? "";
      const agent = findSimAgent(target);
      if (agent === undefined) {
        return failCmd(`unknown agent ${target}`);
      }
      const untilStates = new Set(collectFlagValues(args, "--until"));
      if (!untilStates.has(agent.state)) {
        return failCmd("wait timed out", { exitCode: 124, timedOut: true });
      }
      return okCmd(
        JSON.stringify(
          makeWaitPayloadFromFixture(
            agent.state,
            agent.paneId,
            agent.fullName,
            agent.reply,
          ),
        ),
      );
    }

    if (cmd === "herdr" && args[0] === "pane" && args[1] === "read") {
      const paneId = args[2] ?? "";
      if (!openPanes.has(paneId)) {
        return failCmd(`pane ${paneId} not open`);
      }
      const text = paneOutputs.get(paneId) ?? "";
      const linesArg = readFlagValue(args, "--lines");
      if (linesArg !== undefined) {
        const count = Number(linesArg);
        const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
        const sliced =
          normalized === ""
            ? ""
            : normalized.split(/\r?\n/).slice(-count).join("\n");
        return okCmd(sliced);
      }
      return okCmd(text);
    }

    if (cmd === "patmat" && args[0] === "dismiss") {
      const fullName = args[1] ?? "";
      const force = args.includes("--force");
      dismissCalls.push({ fullName, force });
      if (dismissMode === "timeout") {
        return failCmd("dismiss timed out", { exitCode: 124, timedOut: true });
      }
      if (dismissMode === "fail") {
        return failCmd("dismiss failed");
      }
      if (dismissMode === "still_working" && !force) {
        return failCmd(FIXTURE.sampleDismissStillWorkingError);
      }
      const agent = findSimAgent(fullName);
      if (agent === undefined) {
        return failCmd(`agent ${fullName} not found`);
      }
      if (agent.parentPaneId === undefined && dismissMode === "auto") {
        return failCmd("creator pane mismatch");
      }
      if (!force && agent.state === "working") {
        return failCmd(FIXTURE.sampleDismissStillWorkingError);
      }
      agents.delete(agent.paneId);
      openPanes.delete(agent.paneId);
      return okCmd("Closed\n");
    }

    if (cmd === "herdr" && args[0] === "pane" && args[1] === "close") {
      const paneId = args[2] ?? "";
      closePaneCalls.push(paneId);
      if (paneCloseMode === "timeout") {
        return failCmd("pane close timed out", { exitCode: 124, timedOut: true });
      }
      if (paneCloseMode === "fail") {
        return failCmd("pane close failed");
      }
      if (!openPanes.has(paneId)) {
        return failCmd(`pane ${paneId} not open`);
      }
      openPanes.delete(paneId);
      agents.delete(paneId);
      return okCmd("Closed pane\n");
    }

    return failCmd(`unexpected command: ${cmd} ${args.join(" ")}`);
  };

  return {
    kind: "herdr-driver",
    transport: createHerdrTransportWithRunner({}, runner),
    setReady: (res) => {
      readyState = res;
    },
    setNotifyResult: (res) => {
      notifyResult = res;
    },
    getNotifications: () => [...notifications],
    setStep2Failure: (mode) => {
      step2Failure = mode;
    },
    getOpenPanes: () => [...openPanes],
    getPaneEnv: (paneId) => paneEnvs.get(paneId),
    setAgentState: (key, state) => {
      const agent = findSimAgent(key);
      if (agent !== undefined) {
        agent.state = state;
      }
    },
    setWaitReply: (key, reply) => {
      const agent = findSimAgent(key);
      if (agent !== undefined) {
        agent.reply = reply;
      }
    },
    appendPaneOutput: (key, text) => {
      const agent = findSimAgent(key);
      const paneId = agent !== undefined ? agent.paneId : key;
      paneOutputs.set(paneId, (paneOutputs.get(paneId) ?? "") + text);
    },
    setDismissMode: (mode) => {
      dismissMode = mode;
    },
    setPaneCloseMode: (mode) => {
      paneCloseMode = mode;
    },
    getDismissCalls: () => [...dismissCalls],
    getClosePaneCalls: () => [...closePaneCalls],
  };
}

function runSharedConformanceSuite(
  label: string,
  createHarness: () => ConformanceHarness,
): void {
  describe(`HerdrPatmatTransport conformance (${label})`, () => {
    it("supports BusQueryPort (checkReady, roster with tokens, readPane ANSI stripping & errors)", async () => {
      const h = createHarness();
      assert.deepEqual(await h.transport.checkReady(), { ok: true });

      h.setReady({
        ok: false,
        code: "herdr_unavailable",
        timedOut: false,
        message: "herdr down",
      });
      const herdrDown = await h.transport.checkReady();
      assert.equal(herdrDown.ok, false);
      if (!herdrDown.ok) {
        assert.equal(herdrDown.code, "herdr_unavailable");
      }

      h.setReady({
        ok: false,
        code: "patmat_unavailable",
        timedOut: true,
        message: "patmat timeout",
      });
      const patmatDown = await h.transport.checkReady();
      assert.equal(patmatDown.ok, false);
      if (!patmatDown.ok) {
        assert.equal(patmatDown.code, "patmat_unavailable");
        assert.equal(patmatDown.timedOut, true);
      }

      h.setReady({
        ok: false,
        code: "invalid_roster",
        timedOut: false,
        message: "bad json",
      });
      const badRoster = await h.transport.checkReady();
      assert.equal(badRoster.ok, false);
      if (!badRoster.ok) {
        assert.equal(badRoster.code, "invalid_roster");
      }

      h.setReady({ ok: true });
      const spawned = await h.transport.spawn(makeBaseSpawnRequest());
      assert.equal(spawned.ok, true);
      if (!spawned.ok) return;

      const rosterRes = await h.transport.roster();
      assert.equal(rosterRes.ok, true);
      if (!rosterRes.ok) return;
      assert.equal(rosterRes.entries.length, 1);
      const entry = rosterRes.entries[0];
      assert.equal(entry?.paneId, spawned.session.handle.paneId);
      assert.equal(entry?.tokens?.short, "worker-1");
      assert.equal(entry?.tokens?.parent, DEFAULT_IN_MEMORY_CALLER_PANE_ID);

      h.appendPaneOutput(
        spawned.session.handle.paneId,
        "\u001b[32mline-1\u001b[0m\n\u001b]0;tab-title\u0007line-2\nline-3\n",
      );
      const readAll = await h.transport.readPane(spawned.session.handle.paneId);
      assert.deepEqual(readAll, {
        ok: true,
        text: "line-1\nline-2\nline-3\n",
      });
      const readTail = await h.transport.readPane(
        spawned.session.handle.paneId,
        { lines: 2 },
      );
      assert.deepEqual(readTail, { ok: true, text: "line-2\nline-3" });

      const missingPane = await h.transport.readPane("w99:p99");
      assert.equal(missingPane.ok, false);

      await spawned.session.reclaim();
    });

    it("supports NotificationPort across none/done/request sounds and failure unions", async () => {
      const h = createHarness();
      for (const sound of ["none", "done", "request"] as const) {
        const res = await h.transport.notify({
          title: `Alert ${sound}`,
          body: `Body for ${sound}`,
          sound,
        });
        assert.deepEqual(res, { ok: true });
      }
      assert.equal(h.getNotifications().length, 3);
      assert.deepEqual(h.getNotifications()[1], {
        title: "Alert done",
        body: "Body for done",
        sound: "done",
      });

      h.setNotifyResult({
        ok: false,
        timedOut: true,
        message: "notification timed out",
      });
      const failRes = await h.transport.notify({ title: "Will fail" });
      assert.equal(failRes.ok, false);
      if (!failRes.ok) {
        assert.equal(failRes.timedOut, true);
        assert.match(failRes.message, /timed out/);
      }
    });

    it("enforces --env dual-path isolation and zero-leak Step 2 rollback", async () => {
      const h = createHarness();

      // Path A: empty env inherits daemonEnv.GH_TOKEN and keeps tokens.parent
      const pathA = await h.transport.spawn(
        makeBaseSpawnRequest({ fullName: "coord-1", name: "coord-1", role: "Coordinator" }),
      );
      assert.equal(pathA.ok, true);
      if (!pathA.ok) return;
      const pathAEnv = h.getPaneEnv(pathA.session.handle.paneId);
      assert.equal(pathAEnv?.GH_TOKEN, DEFAULT_IN_MEMORY_DAEMON_ENV.GH_TOKEN);
      const pathAEntry = await pathA.session.rosterEntry();
      assert.equal(pathAEntry.ok, true);
      if (pathAEntry.ok) {
        assert.equal(
          pathAEntry.entry?.tokens?.parent,
          DEFAULT_IN_MEMORY_CALLER_PANE_ID,
        );
      }
      assert.deepEqual(await pathA.session.reclaim(), {
        ok: true,
        method: "patmat_dismiss",
      });

      // Path A also applies when env is explicitly empty ({ unset: [], set: {} })
      const emptyEnvPathA = await h.transport.spawn(
        makeBaseSpawnRequest({
          fullName: "coord-2",
          name: "coord-2",
          role: "Coordinator",
          env: { unset: [], set: {} },
        }),
      );
      assert.equal(emptyEnvPathA.ok, true);
      if (emptyEnvPathA.ok) {
        assert.equal(
          h.getPaneEnv(emptyEnvPathA.session.handle.paneId)?.GH_TOKEN,
          DEFAULT_IN_MEMORY_DAEMON_ENV.GH_TOKEN,
        );
        await emptyEnvPathA.session.reclaim();
      }

      // Path B: non-empty env clears GITHUB_WRITE_TOKEN_ENV_VARS, preserves PATH/HOME, omits tokens.parent
      const pathB = await h.transport.spawn(
        makeBaseSpawnRequest({
          fullName: "rev-1",
          name: "rev-1",
          role: "Reviewer",
          env: {
            unset: [...GITHUB_WRITE_TOKEN_ENV_VARS],
            set: { LINEAR_MODE_ISOLATED: "yes" },
          },
        }),
      );
      assert.equal(pathB.ok, true);
      if (!pathB.ok) return;
      const pathBEnv = h.getPaneEnv(pathB.session.handle.paneId);
      assert.equal(pathBEnv?.GH_TOKEN, undefined);
      assert.equal(pathBEnv?.PATH, DEFAULT_IN_MEMORY_DAEMON_ENV.PATH);
      assert.equal(pathBEnv?.HOME, DEFAULT_IN_MEMORY_DAEMON_ENV.HOME);
      assert.equal(pathBEnv?.LINEAR_MODE_ISOLATED, "yes");
      const pathBEntry = await pathB.session.rosterEntry();
      assert.equal(pathBEntry.ok, true);
      if (pathBEntry.ok) {
        assert.equal(pathBEntry.entry?.tokens?.parent, undefined);
        assert.equal(pathBEntry.entry?.parentPaneId, undefined);
      }
      // Path B loses creator ownership so reclaim falls back to herdr_pane_close
      const pathBReclaim = await pathB.session.reclaim();
      assert.equal(pathBReclaim.ok, true);
      if (pathBReclaim.ok) {
        assert.equal(pathBReclaim.method, "herdr_pane_close");
      }

      // Step 2 failure & timeout -> immediate herdr pane close zero-leak rollback
      for (const failMode of ["fail", "timeout", "blocked"] as const) {
        h.setStep2Failure(failMode);
        const failed = await h.transport.spawn(
          makeBaseSpawnRequest({
            fullName: `fail-${failMode}`,
            name: `fail-${failMode}`,
            env: { unset: [...GITHUB_WRITE_TOKEN_ENV_VARS] },
          }),
        );
        assert.equal(failed.ok, false);
        if (!failed.ok) {
          assert.equal(
            failed.code,
            failMode === "timeout" ? "timeout" : "spawn_failed",
          );
          assert.equal(failed.timedOut, failMode === "timeout");
        }
        assert.deepEqual(h.getOpenPanes(), []);
      }
      h.setStep2Failure("none");
    });

    it("handles AgentSession ask, tell, wait presets (never treating blocked as satisfied), echo stripping, rosterEntry, and idempotent reclaim", async () => {
      const h = createHarness();
      const spawned = await h.transport.spawn(
        makeBaseSpawnRequest({ fullName: "sess-1", name: "sess-1" }),
      );
      assert.equal(spawned.ok, true);
      if (!spawned.ok) return;
      const { session } = spawned;

      const askRes = await session.ask({
        from: "coord",
        subject: "T-1",
        body: "Check status of repo",
      });
      assert.equal(askRes.ok, true);

      const tellRes = await session.tell({
        from: "coord",
        body: "Keep output concise",
      });
      assert.equal(tellRes.ok, true);

      // wait("active"): working satisfies; blocked NEVER satisfies
      h.setAgentState(session.handle.paneId, "working");
      const activeOk = await session.wait({ until: "active", timeoutMs: 200 });
      assert.deepEqual(activeOk, {
        ok: true,
        state: "working",
        satisfied: true,
        blocked: false,
        timedOut: false,
      });

      h.setAgentState(session.handle.paneId, "blocked");
      const activeBlocked = await session.wait({
        until: "active",
        timeoutMs: 200,
      });
      assert.deepEqual(activeBlocked, {
        ok: true,
        state: "blocked",
        satisfied: false,
        blocked: true,
        timedOut: false,
      });

      const settledBlocked = await session.wait({
        until: "settled",
        timeoutMs: 200,
      });
      assert.deepEqual(settledBlocked, {
        ok: true,
        state: "blocked",
        satisfied: false,
        blocked: true,
        timedOut: false,
      });

      // Custom wait states
      h.setAgentState(session.handle.paneId, "idle");
      const customWait = await session.wait({
        until: ["idle", "idle"],
        timeoutMs: 200,
      });
      assert.equal(customWait.ok, true);
      assert.equal(customWait.satisfied, true);
      assert.equal(customWait.state, "idle");

      // Echo stripping: strips ANSI, framing header (including <hc attr=...> wrappers),
      // explicit subject headers, wrapped body,
      // while NEVER stripping genuine lines containing subject ("T-1") as substring!
      h.appendPaneOutput(
        session.handle.paneId,
        [
          "\u001b[33m<hc from=coord>[pat&mat from=coord subject=\"T-1\"]</hc>\u001b[0m",
          "<hc from=coord>",
          "[pat&mat from=coord subject=\"T-1\"]",
          "subject=\"T-1\"",
          "Subject: T-1",
          "T-1",
          "> Check status",
          "> of repo",
          "</hc>",
          "Ticket T-1 is verified and ready",
          "Review for T-1 passed",
          "",
        ].join("\n"),
      );
      const output = await session.readOutput();
      assert.deepEqual(output, {
        ok: true,
        text: "Ticket T-1 is verified and ready\nReview for T-1 passed",
      });

      // wait().reply strips echo-only reply to undefined, and keeps genuine reply with subject substring
      h.setWaitReply(
        session.handle.paneId,
        "\u001b[32m<hc from=coord>\n[pat&mat from=coord]\n> Check status of repo\n</hc>\u001b[0m",
      );
      const echoOnlyWait = await session.wait({
        until: "settled",
        timeoutMs: 200,
      });
      assert.equal(echoOnlyWait.ok, true);
      if (echoOnlyWait.ok) {
        assert.equal(echoOnlyWait.reply, undefined);
      }

      h.setWaitReply(
        session.handle.paneId,
        "T-1\n> Keep output concise\nSummary for T-1 complete",
      );
      const genuineWait = await session.wait({
        until: "settled",
        timeoutMs: 200,
      });
      assert.equal(genuineWait.ok, true);
      if (genuineWait.ok) {
        assert.equal(genuineWait.reply, "Summary for T-1 complete");
      }

      const entryBefore = await session.rosterEntry();
      assert.equal(entryBefore.ok, true);
      if (entryBefore.ok) {
        assert.equal(entryBefore.entry?.paneId, session.handle.paneId);
      }

      // Concurrent + subsequent reclaim idempotency
      const [r1, r2] = await Promise.all([
        session.reclaim(),
        session.reclaim(),
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      const r3 = await session.reclaim();
      assert.deepEqual(r3, { ok: true, method: "already_reclaimed" });

      const entryAfter = await session.rosterEntry();
      assert.deepEqual(entryAfter, { ok: true, entry: undefined });
    });

    it("executes 3-tier reclaim escalation (dismiss -> --force -> pane close -> failure)", async () => {
      const h = createHarness();

      // Tier 2: still working -> patmat dismiss --force
      const sForce = await h.transport.spawn(
        makeBaseSpawnRequest({ fullName: "reclaim-force", name: "reclaim-force" }),
      );
      assert.equal(sForce.ok, true);
      if (!sForce.ok) return;
      h.setAgentState(sForce.session.handle.paneId, "working");
      h.setDismissMode("still_working");
      const forceRes = await sForce.session.reclaim();
      assert.deepEqual(forceRes, {
        ok: true,
        method: "patmat_dismiss_force",
      });
      assert.deepEqual(h.getDismissCalls(), [
        { fullName: "reclaim-force", force: false },
        { fullName: "reclaim-force", force: true },
      ]);

      // Tier 3: dismiss fails -> herdr pane close
      const sClose = await h.transport.spawn(
        makeBaseSpawnRequest({ fullName: "reclaim-close", name: "reclaim-close" }),
      );
      assert.equal(sClose.ok, true);
      if (!sClose.ok) return;
      h.setDismissMode("fail");
      const closeRes = await sClose.session.reclaim();
      assert.equal(closeRes.ok, true);
      if (closeRes.ok) {
        assert.equal(closeRes.method, "herdr_pane_close");
        assert.ok(closeRes.dismissError !== undefined);
      }

      // All fail via transport.reclaim(...)
      h.setDismissMode("timeout");
      h.setPaneCloseMode("fail");
      const allFail = await h.transport.reclaim({
        fullName: "reclaim-missing",
        paneId: "w9:p99",
      });
      assert.equal(allFail.ok, false);
      if (!allFail.ok) {
        assert.equal(allFail.timedOut, false);
        assert.ok(allFail.dismissError !== undefined);
        assert.ok(allFail.reason.length > 0);
      }
    });

    it("manages lifecycle via withAgent without masking return values, thrown errors, or onReclaim exceptions", async () => {
      const h = createHarness();
      const reclaimEvents: ReclaimResult[] = [];

      const okRes = await h.transport.withAgent(
        makeBaseSpawnRequest({ fullName: "with-ok", name: "with-ok" }),
        async (session) => {
          await session.tell({ body: "do work" });
          return { count: 42 };
        },
        {
          spawnTimeoutMs: 500,
          reclaimTimeoutMs: 500,
          onReclaim: (res) => {
            reclaimEvents.push(res);
            throw new Error("ignored onReclaim boom");
          },
        },
      );
      assert.equal(okRes.ok, true);
      if (okRes.ok) {
        assert.deepEqual(okRes.value, { count: 42 });
        assert.equal(okRes.reclaim.ok, true);
      }
      assert.equal(reclaimEvents.length, 1);
      assert.deepEqual(h.getOpenPanes(), []);

      // Error thrown in run(session) still triggers reclaim and is never masked
      let threwReclaim: ReclaimResult | undefined;
      await assert.rejects(
        () =>
          h.transport.withAgent(
            makeBaseSpawnRequest({ fullName: "with-err", name: "with-err" }),
            async () => {
              throw new Error("run-boom");
            },
            {
              onReclaim: (res) => {
                threwReclaim = res;
              },
            },
          ),
        (err: unknown) => err instanceof Error && err.message === "run-boom",
      );
      assert.equal(threwReclaim?.ok, true);
      assert.deepEqual(h.getOpenPanes(), []);
    });

    it("throws TransportValidationError synchronously/before side effects across all ports and session methods", async () => {
      const h = createHarness();

      await assert.rejects(
        () => h.transport.notify({ title: "  " }),
        TransportValidationError,
      );
      await assert.rejects(
        () => h.transport.notify(JSON.parse('{"title":"ok","sound":"loud"}')),
        TransportValidationError,
      );
      await assert.rejects(
        () => h.transport.reclaim({}),
        TransportValidationError,
      );
      await assert.rejects(
        () => h.transport.reclaim({ fullName: "a", timeoutMs: 0 }),
        TransportValidationError,
      );
      await assert.rejects(
        () => h.transport.readPane(" "),
        TransportValidationError,
      );
      await assert.rejects(
        () => h.transport.readPane("w1:p1", { lines: 0 }),
        TransportValidationError,
      );
      await assert.rejects(
        () => h.transport.readPane("w1:p1", { lines: 1.5 }),
        TransportValidationError,
      );
      await assert.rejects(
        () => h.transport.readPane("w1:p1", { timeoutMs: -1 }),
        TransportValidationError,
      );

      for (const badReq of [
        makeBaseSpawnRequest({ cli: "" }),
        makeBaseSpawnRequest({ name: " " }),
        makeBaseSpawnRequest({ fullName: "" }),
        makeBaseSpawnRequest({ role: "" }),
        makeBaseSpawnRequest({ cwd: "" }),
        makeBaseSpawnRequest({ timeoutMs: Number.NaN }),
        makeBaseSpawnRequest({ env: { unset: ["BAD=KEY"] } }),
        makeBaseSpawnRequest({ env: { unset: [" SPACED "] } }),
        makeBaseSpawnRequest({ env: { unset: ["BAD\0KEY"] } }),
        makeBaseSpawnRequest({ env: { set: { GOOD: "bad\0val" } } }),
        makeBaseSpawnRequest({
          env: { unset: ["GH_TOKEN"], set: { GH_TOKEN: "val" } },
        }),
      ]) {
        await assert.rejects(
          () => h.transport.spawn(badReq),
          TransportValidationError,
        );
        await assert.rejects(
          () => h.transport.withAgent(badReq, () => "ok"),
          TransportValidationError,
        );
      }

      await assert.rejects(
        () =>
          h.transport.withAgent(
            makeBaseSpawnRequest(),
            () => "ok",
            { spawnTimeoutMs: 0 },
          ),
        TransportValidationError,
      );
      await assert.rejects(
        () =>
          h.transport.withAgent(
            makeBaseSpawnRequest(),
            () => "ok",
            { reclaimTimeoutMs: -5 },
          ),
        TransportValidationError,
      );

      const spawned = await h.transport.spawn(makeBaseSpawnRequest());
      assert.equal(spawned.ok, true);
      if (!spawned.ok) return;
      const { session } = spawned;

      await assert.rejects(
        () => session.ask({ subject: "", body: "hi" }),
        TransportValidationError,
      );
      await assert.rejects(
        () => session.ask({ subject: "s", body: " " }),
        TransportValidationError,
      );
      await assert.rejects(
        () => session.ask({ subject: "s", body: "b", timeoutMs: 0 }),
        TransportValidationError,
      );
      await assert.rejects(
        () => session.tell({ body: "" }),
        TransportValidationError,
      );
      await assert.rejects(
        () => session.tell({ body: "b", timeoutMs: Number.POSITIVE_INFINITY }),
        TransportValidationError,
      );
      await assert.rejects(
        () => session.wait({ until: "active", timeoutMs: 0 }),
        TransportValidationError,
      );
      await assert.rejects(
        () => session.wait({ until: [], timeoutMs: 100 }),
        TransportValidationError,
      );
      await assert.rejects(
        () =>
          session.wait({
            until: JSON.parse('["bogus"]'),
            timeoutMs: 100,
          }),
        TransportValidationError,
      );
      await assert.rejects(
        () => session.readOutput({ lines: -1 }),
        TransportValidationError,
      );
      await assert.rejects(
        () => session.reclaim({ timeoutMs: 0 }),
        TransportValidationError,
      );

      await session.reclaim();
    });
  });
}

// Wait: let's make sure zero `as` non-const type assertions exist anywhere in this file!
describe("Public barrel exports & static hygiene", () => {
  it("exercises all public exports from src/transport/index.ts without spawning binaries", async () => {
    const publicTransport = createHerdrPatmatTransport();
    const opts: HerdrPatmatTransportOptions = { defaultTimeoutMs: 1000 };
    const configuredTransport: HerdrPatmatTransport =
      createHerdrPatmatTransport(opts);
    const notifPort: NotificationPort = configuredTransport;
    const reclaimPort: AgentReclaimPort = configuredTransport;
    const busPort: BusQueryPort = configuredTransport;

    // Validation fails before invoking any external binary
    await assert.rejects(
      () => notifPort.notify({ title: "" }),
      TransportValidationError,
    );
    await assert.rejects(
      () => reclaimPort.reclaim({}),
      TransportValidationError,
    );
    await assert.rejects(
      () => busPort.readPane(""),
      TransportValidationError,
    );
    await assert.rejects(
      () => publicTransport.spawn(makeBaseSpawnRequest({ cli: "" })),
      TransportValidationError,
    );

    assert.equal(DEFAULT_IN_MEMORY_CALLER_PANE_ID, "w1:p0");
    assert.ok((DEFAULT_IN_MEMORY_DAEMON_ENV.GH_TOKEN ?? "").length > 0);

    // Type-level coverage for all exported public types in src/transport/index.ts
    const sound: NotificationSound = "none";
    const envPatch: EnvPatch = { unset: ["GH_TOKEN"] };
    const req: SpawnAgentRequest = makeBaseSpawnRequest({ env: envPatch });
    const askReq: AskRequest = { subject: "s", body: "b" };
    const tellReq: TellRequest = { body: "b" };
    const waitTarget: AgentWaitTarget = "settled";
    const waitOpts: AgentWaitOptions = { until: waitTarget, timeoutMs: 100 };
    const readOpts: ReadPaneOptions = { lines: 10 };
    const reclaimReq: ReclaimRequest = { fullName: "a" };
    const sessionReclaimOpts: SessionReclaimOptions = { timeoutMs: 50 };
    const withOpts: WithAgentOptions = { spawnTimeoutMs: 100 };
    const method: ReclaimMethod = "patmat_dismiss";
    const tokens: RosterTokens = { short: "a" };
    const rosterEntry: RosterEntry = { fullName: "a", tokens };
    const handle: AgentHandle = {
      agentId: "a",
      fullName: "a",
      paneId: "w1:p1",
      creatorPaneId: "w1:p0",
    };
    const spawnFail: SpawnAgentFailure = {
      ok: false,
      code: "spawn_failed",
      timedOut: false,
      message: "err",
    };
    const spawnRes: SpawnAgentResult = spawnFail;
    const askRec: AskReceipt = { ok: true, askId: "1" };
    const tellRec: TellReceipt = { ok: true };
    const waitRes: AgentWaitResult = {
      ok: true,
      state: "idle",
      satisfied: true,
      blocked: false,
      timedOut: false,
    };
    const readRes: ReadPaneResult = { ok: true, text: "" };
    const lookupRes: RosterEntryLookupResult = { ok: true, entry: rosterEntry };
    const rosterRes: RosterResult = { ok: true, entries: [rosterEntry] };
    const readyRes: ReadinessResult = { ok: true };
    const notifRes: NotificationResult = { ok: true };
    const reclaimRes: ReclaimResult = { ok: true, method };
    const withRes: WithAgentResult<string> = {
      ok: true,
      value: "ok",
      handle,
      reclaim: reclaimRes,
    };
    const spawnDecision: InMemorySpawnDecision = { mode: "ok" };
    const spawnBehavior: InMemorySpawnBehavior = spawnDecision;
    const dismissBehavior: InMemoryDismissBehavior = { ok: true };
    const closeBehavior: InMemoryPaneCloseBehavior = { ok: true };
    const notifyBehavior: InMemoryNotifyBehavior = { ok: true };
    const recordedMsg: InMemoryRecordedMessage = {
      kind: "tell",
      to: "a",
      paneId: "w1:p1",
      body: "hi",
    };
    const handler: InMemoryAgentHandler = async (
      ctx: InMemoryAgentMessageContext,
    ) => {
      const baseCtx: InMemoryAgentContext = ctx;
      baseCtx.setCard({ doing: "working" });
      baseCtx.setState("done");
    };
    const inMemOpts: InMemoryTransportOptions = {
      agentHandler: handler,
      onSpawn: (ctx: InMemoryAgentContext) => {
        ctx.appendOutput("boot\n");
      },
    };
    const { transport, control } = createInMemoryTransport(inMemOpts);
    const typedControl: InMemoryTransportControl = control;
    typedControl.setSpawnBehavior(spawnBehavior);
    typedControl.setDismissBehavior(dismissBehavior);
    typedControl.setPaneCloseBehavior(closeBehavior);
    typedControl.setNotifyResult(notifyBehavior);

    const s: SpawnAgentResult = await transport.spawn(req);
    assert.equal(s.ok, true);
    if (s.ok) {
      const sess: AgentSession = s.session;
      await sess.ask(askReq);
      await sess.tell(tellReq);
      await sess.wait(waitOpts);
      await sess.readOutput(readOpts);
      await sess.rosterEntry();
      await sess.reclaim(sessionReclaimOpts);
    }
    await transport.reclaim(reclaimReq);
    await transport.notify({ title: "t", sound });
    const withVal = await transport.withAgent(req, () => "done", withOpts);
    assert.equal(withVal.ok, true);

    void [
      spawnRes,
      askRec,
      tellRec,
      waitRes,
      readRes,
      lookupRes,
      rosterRes,
      readyRes,
      notifRes,
      withRes,
      recordedMsg,
    ];
  });
});

runSharedConformanceSuite("createInMemoryTransport", createInMemoryHarness);
runSharedConformanceSuite(
  "createHerdrTransportWithRunner",
  createHerdrFixtureHarness,
);

describe("In-memory adapter async concurrency & late-spawn reclaim", () => {
  it("runs late-spawn background reclaim when withAgent spawnTimeoutMs expires before async spawn resolves", async () => {
    const { transport, control } = createInMemoryTransport();
    control.setSpawnBehavior({ mode: "delay", delayMs: 60 });

    const lateReclaims: ReclaimResult[] = [];
    const res = await transport.withAgent(
      makeBaseSpawnRequest({ fullName: "late-1", name: "late-1" }),
      () => "never-reached",
      {
        spawnTimeoutMs: 15,
        reclaimTimeoutMs: 200,
        onReclaim: (r) => {
          lateReclaims.push(r);
        },
      },
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.stage, "spawn");
      assert.equal(res.error.code, "timeout");
      assert.equal(res.error.timedOut, true);
    }

    // Wait for delayed spawn to finish and trigger background reclaim
    await new Promise<void>((resolveTimer) => {
      setTimeout(resolveTimer, 110);
    });
    assert.equal(lateReclaims.length, 1);
    assert.equal(lateReclaims[0]?.ok, true);
    assert.deepEqual(control.getOpenPanes(), []);
  });

  it("bounds hung reclaim via reclaimTimeoutMs without masking run() result, and retains paneEnv post-close", async () => {
    const { transport, control } = createInMemoryTransport({
      agentHandler: async (ctx) => {
        ctx.setState("working");
        if (ctx.body === "boom") {
          throw new Error("handler failed");
        }
        ctx.setReply("all good");
        ctx.setState("done");
      },
    });
    control.setDismissBehavior(
      () =>
        new Promise(() => {
          // Intentionally hung
        }),
    );

    const res = await transport.withAgent(
      makeBaseSpawnRequest({
        fullName: "hung-reclaim",
        name: "hung-reclaim",
        env: { unset: ["GH_TOKEN"] },
      }),
      async (session) => {
        await session.ask({ subject: "s", body: "work" });
        const waited = await session.wait({ until: "settled", timeoutMs: 200 });
        assert.equal(waited.ok, true);
        if (waited.ok) {
          assert.equal(waited.reply, "all good");
        }
        return "value-preserved";
      },
      { reclaimTimeoutMs: 25 },
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value, "value-preserved");
      assert.equal(res.reclaim.ok, false);
      if (!res.reclaim.ok) {
        assert.equal(res.reclaim.timedOut, true);
      }
      assert.equal(control.getPaneEnv(res.handle.paneId)?.GH_TOKEN, undefined);
    }

    // AgentHandler async error sets state to blocked without unhandledRejection
    control.setDismissBehavior(undefined);
    const errRes = await transport.withAgent(
      makeBaseSpawnRequest({ fullName: "err-handler", name: "err-handler" }),
      async (session) => {
        await session.tell({ body: "boom" });
        return session.wait({ until: "settled", timeoutMs: 200 });
      },
    );
    assert.equal(errRes.ok, true);
    if (errRes.ok) {
      assert.equal(errRes.value.ok, true);
      assert.equal(errRes.value.state, "blocked");
      assert.equal(errRes.value.satisfied, false);
    }
  });

  it("wakes waitRaw asynchronously on state transitions and times out when state never matches", async () => {
    const { transport, control } = createInMemoryTransport();
    const spawned = await transport.spawn(
      makeBaseSpawnRequest({ fullName: "async-wait", name: "async-wait" }),
    );
    assert.equal(spawned.ok, true);
    if (!spawned.ok) return;

    setTimeout(() => {
      control.setAgentState(spawned.session.handle.paneId, "working");
    }, 20);

    const active = await spawned.session.wait({
      until: "active",
      timeoutMs: 300,
    });
    assert.equal(active.ok, true);
    assert.equal(active.state, "working");

    const timedOut = await spawned.session.wait({
      until: "settled",
      timeoutMs: 25,
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.timedOut, true);

    await spawned.session.reclaim();
  });
});

describe("Herdr 0.9.5 driver CLI & schema edge cases", () => {
  it("distinguishes exit-124/ETIMEDOUT/JSON timeouts from exit-2 syntax errors and parses agent_status", async () => {
    for (const timeoutResult of [
      failCmd(
        JSON.stringify({
          ok: false,
          error: { code: "timeout", message: "deadline reached" },
        }),
        { exitCode: 1 },
      ),
      failCmd("Error: wait timed out after 500ms", { exitCode: 1 }),
      failCmd("", { stdout: "request time out", exitCode: 1 }),
      failCmd("", { exitCode: 124 }),
      failCmd("", { errorCode: "ETIMEDOUT", exitCode: 1 }),
    ]) {
      const t = createHerdrTransportWithRunner({}, (cmd, args) => {
        if (cmd === "herdr" && args[0] === "status") return okCmd("ok");
        if (cmd === "patmat" && args[0] === "who") return okCmd("[]");
        if (cmd === "patmat" && args[0] === "spawn") {
          return okCmd(JSON.stringify({ full_name: "p-to", pane_id: "w9:p1" }));
        }
        return timeoutResult;
      });
      const spawned = await t.spawn(
        makeBaseSpawnRequest({ fullName: "p-to", name: "p-to" }),
      );
      assert.equal(spawned.ok, true);
      if (!spawned.ok) continue;
      const waitRes = await spawned.session.wait({
        until: "active",
        timeoutMs: 500,
      });
      assert.equal(waitRes.ok, false);
      assert.equal(waitRes.timedOut, true);
    }

    // Exit code 2 syntax error mentioning --timeout MUST NOT be misclassified as timeout
    const syntaxTransport = createHerdrTransportWithRunner({}, (cmd, args) => {
      if (cmd === "herdr" && args[0] === "status") return okCmd("ok");
      if (cmd === "patmat" && args[0] === "who") return okCmd("[]");
      if (cmd === "patmat" && args[0] === "spawn") {
        return okCmd(JSON.stringify({ full_name: "p-syn", pane_id: "w9:p2" }));
      }
      return failCmd("error: invalid value 'abc' for '--timeout <MS>'", {
        exitCode: 2,
      });
    });
    const synSpawned = await syntaxTransport.spawn(
      makeBaseSpawnRequest({ fullName: "p-syn", name: "p-syn" }),
    );
    assert.equal(synSpawned.ok, true);
    if (synSpawned.ok) {
      const waitRes = await synSpawned.session.wait({
        until: "active",
        timeoutMs: 500,
      });
      assert.equal(waitRes.ok, false);
      assert.equal(waitRes.timedOut, false);
    }

    // Parses result.agent.agent_status, plain-text stdout, and unknown fallback
    let waitIdx = 0;
    const statusTransport = createHerdrTransportWithRunner({}, (cmd, args) => {
      if (cmd === "herdr" && args[0] === "status") return okCmd("ok");
      if (cmd === "patmat" && args[0] === "who") return okCmd("[]");
      if (cmd === "patmat" && args[0] === "spawn") {
        return okCmd(JSON.stringify({ full_name: "p-st", pane_id: "w9:p3" }));
      }
      waitIdx += 1;
      if (waitIdx === 1) {
        return okCmd(JSON.stringify(FIXTURE.sampleAgentWaitWorking));
      }
      if (waitIdx === 2) {
        return okCmd("done\n");
      }
      return okCmd("unrecognized-output\n");
    });
    const stSpawned = await statusTransport.spawn(
      makeBaseSpawnRequest({ fullName: "p-st", name: "p-st" }),
    );
    assert.equal(stSpawned.ok, true);
    if (stSpawned.ok) {
      const w1 = await stSpawned.session.wait({ until: "active", timeoutMs: 200 });
      assert.equal(w1.ok, true);
      assert.equal(w1.state, "working");

      const w2 = await stSpawned.session.wait({ until: "settled", timeoutMs: 200 });
      assert.equal(w2.ok, true);
      assert.equal(w2.state, "done");

      const w3 = await stSpawned.session.wait({ until: "settled", timeoutMs: 200 });
      assert.equal(w3.ok, true);
      assert.equal(w3.state, "unknown");
      assert.equal(w3.satisfied, false);
    }
  });

  it("omits --model for auto/inherit-parent, appends -- only when trailing args exist, and clamps start/wait timeouts", async () => {
    const cases: readonly {
      readonly req: SpawnAgentRequest;
      readonly expectedTrailing: readonly string[];
    }[] = [
      {
        req: makeBaseSpawnRequest({ model: "auto", args: [] }),
        expectedTrailing: [],
      },
      {
        req: makeBaseSpawnRequest({
          model: "inherit-parent",
          args: ["--full-auto"],
        }),
        expectedTrailing: ["--", "--full-auto"],
      },
      {
        req: makeBaseSpawnRequest({
          model: "gpt-5.4",
          args: ["--full-auto"],
        }),
        expectedTrailing: ["--", "--model", "gpt-5.4", "--full-auto"],
      },
    ];

    for (const testCase of cases) {
      let spawnArgs: readonly string[] = [];
      const t = createHerdrTransportWithRunner({}, (cmd, args) => {
        if (cmd === "herdr" && args[0] === "status") return okCmd("ok");
        if (cmd === "patmat" && args[0] === "who") return okCmd("[]");
        if (cmd === "patmat" && args[0] === "spawn") {
          spawnArgs = [...args];
          return okCmd(JSON.stringify({ full_name: "worker-1", pane_id: "w1:p1" }));
        }
        return okCmd("");
      });
      const res = await t.spawn(testCase.req);
      assert.equal(res.ok, true);
      assert.deepEqual(spawnArgs, [
        "spawn",
        "codex",
        "--name",
        "worker-1",
        "--full-name",
        "worker-1",
        "--role",
        "Implementer",
        "--cwd",
        "/workspace/linear-mode",
        ...testCase.expectedTrailing,
      ]);
    }

    // Path B: --model omitted for AUTO, clamped --timeout 300000 for herdr agent start, rounded wait --timeout
    let startArgs: readonly string[] = [];
    let startRunnerTimeout: number | undefined;
    let waitArgs: readonly string[] = [];
    const pathBTransport = createHerdrTransportWithRunner({}, (cmd, args, opts) => {
      if (cmd === "herdr" && args[0] === "status") return okCmd("ok");
      if (cmd === "patmat" && args[0] === "who") return okCmd("[]");
      if (cmd === "herdr" && args[0] === "tab" && args[1] === "create") {
        return okCmd(JSON.stringify(FIXTURE.sampleHerdrTabCreate));
      }
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "start") {
        startArgs = [...args];
        startRunnerTimeout = opts?.timeoutMs;
        return okCmd(JSON.stringify(FIXTURE.sampleHerdrAgentStart));
      }
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
        waitArgs = [...args];
        return okCmd(JSON.stringify(FIXTURE.sampleAgentWaitIdle));
      }
      return okCmd("");
    });

    const bRes = await pathBTransport.spawn(
      makeBaseSpawnRequest({
        model: "AUTO",
        args: ["--yolo"],
        env: { unset: ["GH_TOKEN"] },
        timeoutMs: 999_999,
      }),
    );
    assert.equal(bRes.ok, true);
    assert.deepEqual(startArgs, [
      "agent",
      "start",
      "worker-1",
      "--kind",
      "codex",
      "--pane",
      "w8:p15",
      "--timeout",
      "300000",
      "--",
      "--yolo",
    ]);
    assert.equal(startRunnerTimeout, 301_000);

    if (bRes.ok) {
      await bRes.session.wait({ until: "settled", timeoutMs: 0.4 });
      assert.deepEqual(waitArgs, [
        "agent",
        "wait",
        "w8:p15",
        "--until",
        "done",
        "--until",
        "idle",
        "--until",
        "blocked",
        "--timeout",
        "1",
      ]);
    }
  });

  it("bounds cleanupTimeoutMs by defaultTimeoutMs and caps at 3000ms", async () => {
    const smallCalls: { readonly cmd: string; readonly timeoutMs: number | undefined }[] = [];
    const smallTransport = createHerdrTransportWithRunner(
      { defaultTimeoutMs: 500 },
      (cmd, args, opts) => {
        smallCalls.push({ cmd, timeoutMs: opts?.timeoutMs });
        if (cmd === "patmat" && args[0] === "dismiss") {
          return failCmd("creator mismatch");
        }
        return okCmd("closed");
      },
    );
    await smallTransport.reclaim({ fullName: "p1", paneId: "w7:p8" });
    assert.deepEqual(smallCalls, [
      { cmd: "patmat", timeoutMs: 500 },
      { cmd: "herdr", timeoutMs: 500 },
    ]);

    const largeTimeouts: (number | undefined)[] = [];
    const largeTransport = createHerdrTransportWithRunner(
      { defaultTimeoutMs: 10_000 },
      (_cmd, _args, opts) => {
        largeTimeouts.push(opts?.timeoutMs);
        return okCmd("dismissed");
      },
    );
    await largeTransport.reclaim({ fullName: "p2" });
    assert.deepEqual(largeTimeouts, [3_000]);
  });

  it("handles parseHerdrTabCreateIds edge cases via Path B spawn and cleans up orphan tabs", async () => {
    const calls: string[] = [];
    let mode: "fallback" | "tab_only" | "bad_json" = "fallback";
    const t = createHerdrTransportWithRunner({}, (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "herdr" && args[0] === "status") return okCmd("ok");
      if (cmd === "patmat" && args[0] === "who") return okCmd("[]");
      if (cmd === "herdr" && args[0] === "tab" && args[1] === "create") {
        if (mode === "fallback") {
          return okCmd(
            JSON.stringify({ tab: { tab_id: "t2" }, pane: { pane_id: "p2" } }),
          );
        }
        if (mode === "tab_only") {
          return okCmd(JSON.stringify({ result: { tab: { tab_id: "t-orphan" } } }));
        }
        return okCmd("not-json");
      }
      if (cmd === "herdr" && args[0] === "agent" && args[1] === "start") {
        return okCmd(JSON.stringify(FIXTURE.sampleHerdrAgentStart));
      }
      return okCmd("ok");
    });

    const fallbackSpawn = await t.spawn(
      makeBaseSpawnRequest({ env: { set: { A: "1" } } }),
    );
    assert.equal(fallbackSpawn.ok, true);
    if (fallbackSpawn.ok) {
      assert.equal(fallbackSpawn.session.handle.paneId, "p2");
    }

    mode = "tab_only";
    const tabOnly = await t.spawn(
      makeBaseSpawnRequest({ env: { set: { A: "1" } } }),
    );
    assert.equal(tabOnly.ok, false);
    assert.ok(calls.includes("herdr tab close t-orphan"));

    mode = "bad_json";
    const badJson = await t.spawn(
      makeBaseSpawnRequest({ env: { set: { A: "1" } } }),
    );
    assert.equal(badJson.ok, false);
  });

  it("enforces entry.tokens > top-level > agent_id precedence and catches/redacts runner throws", async () => {
    const precedenceCases: readonly {
      readonly probeId: string;
      readonly entriesPayload: unknown;
      readonly expectedFullName: string;
      readonly expectedPaneId: string;
    }[] = [
      {
        probeId: "probe-prec",
        entriesPayload: [
          {
            pane_id: "w9:p1",
            name: "probe-prec",
            full_name: "stale/probe-prec",
            tokens: { short: "other", name: "other-ws" },
          },
          {
            pane_id: "w9:p2",
            name: "legacy",
            full_name: "legacy/top",
            tokens: { short: "probe-prec", name: "linear-mode" },
          },
        ],
        expectedFullName: "probe-prec",
        expectedPaneId: "w9:p2",
      },
      {
        probeId: "probe-tok-name",
        entriesPayload: {
          agents: [
            {
              pane_id: "w9:p3",
              full_name: "top-level/stale",
              tokens: { short: "alias", name: "linear-mode/probe-tok-name" },
            },
          ],
        },
        expectedFullName: "linear-mode/probe-tok-name",
        expectedPaneId: "w9:p3",
      },
      {
        probeId: "probe-top-fallback",
        entriesPayload: [
          { pane_id: "w9:p0", tokens: null },
          {
            pane_id: "w9:p4",
            full_name: "linear-mode/probe-top-fallback",
            tokens: { role: "Implementer" },
          },
        ],
        expectedFullName: "linear-mode/probe-top-fallback",
        expectedPaneId: "w9:p4",
      },
      {
        probeId: "probe-agent-id",
        entriesPayload: [
          {
            name: "linear-mode",
            agent_id: "probe-agent-id",
            pane_id: "w9:p5",
          },
        ],
        expectedFullName: "probe-agent-id",
        expectedPaneId: "w9:p5",
      },
    ];

    for (const c of precedenceCases) {
      let whoCount = 0;
      const t = createHerdrTransportWithRunner({}, (cmd, args) => {
        if (cmd === "herdr" && args[0] === "status") return okCmd("ok");
        if (cmd === "patmat" && args[0] === "who") {
          whoCount += 1;
          return okCmd(whoCount === 1 ? "[]" : JSON.stringify(c.entriesPayload));
        }
        if (cmd === "patmat" && args[0] === "spawn") {
          return okCmd(`Spawned ${c.probeId}\n`);
        }
        return okCmd("");
      });
      const res = await t.spawn(
        makeBaseSpawnRequest({ fullName: c.probeId, name: c.probeId }),
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.session.handle.fullName, c.expectedFullName);
        assert.equal(res.session.handle.paneId, c.expectedPaneId);
      }
    }

    // Synchronous throw inside runner is caught and redacted (never leaks outside transport)
    const throwingTransport = createHerdrTransportWithRunner({}, () => {
      throw new Error("boom GH_TOKEN=ghp_supersecret1234567890");
    });
    const readyErr = await throwingTransport.checkReady();
    assert.equal(readyErr.ok, false);
    if (!readyErr.ok) {
      assert.equal(readyErr.message.includes("ghp_supersecret1234567890"), false);
    }
  });

  it("addresses --full-name instead of tokens.short when name !== fullName and avoids sibling sidebar-label collisions", async () => {
    const askedTargets: string[] = [];
    const dismissedTargets: string[] = [];
    const t = createHerdrTransportWithRunner({}, (cmd, args) => {
      if (cmd === "herdr" && args[0] === "status") return okCmd("ok");
      if (cmd === "patmat" && args[0] === "spawn") {
        return okCmd("Started sub-agent run1:t2:impl:a1\n");
      }
      if (cmd === "patmat" && args[0] === "who") {
        return okCmd(
          JSON.stringify([
            {
              pane_id: "w8:p10",
              name: "run1:t1:impl:a1",
              tokens: { short: "impl", name: "run1:t1:impl:a1", role: "Implementer" },
            },
            {
              pane_id: "w8:p20",
              name: "run1:t2:impl:a1",
              tokens: { short: "impl", name: "run1:t2:impl:a1", role: "Implementer" },
            },
          ]),
        );
      }
      if (cmd === "patmat" && args[0] === "ask") {
        askedTargets.push(args[1] ?? "");
        return okCmd("ask-id-2");
      }
      if (cmd === "patmat" && args[0] === "dismiss") {
        dismissedTargets.push(args[1] ?? "");
        return okCmd("dismissed");
      }
      return okCmd("ok");
    });

    const spawned = await t.spawn(
      makeBaseSpawnRequest({ name: "impl", fullName: "run1:t2:impl:a1" }),
    );
    assert.equal(spawned.ok, true);
    if (spawned.ok) {
      assert.equal(spawned.session.handle.fullName, "run1:t2:impl:a1");
      assert.equal(spawned.session.handle.paneId, "w8:p20");
      await spawned.session.ask({ subject: "s", body: "b" });
      await spawned.session.reclaim();
    }
    assert.deepEqual(askedTargets, ["run1:t2:impl:a1"]);
    assert.deepEqual(dismissedTargets, ["run1:t2:impl:a1"]);
  });

  it("enforces request.timeoutMs and schedules automatic late-spawn reclaim on transport.spawn() and withAgent()", async () => {
    const { transport, control } = createInMemoryTransport({ callerPaneId: "w1:p1" });
    control.setSpawnBehavior({ mode: "delay", delayMs: 60 });

    const directTimeout = await transport.spawn(
      makeBaseSpawnRequest({ fullName: "late-direct", timeoutMs: 15 }),
    );
    assert.equal(directTimeout.ok, false);
    if (!directTimeout.ok) {
      assert.equal(directTimeout.code, "timeout");
      assert.equal(directTimeout.timedOut, true);
    }
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.deepEqual(control.getOpenPanes(), []);

    const withAgentTimeout = await transport.withAgent(
      makeBaseSpawnRequest({ fullName: "late-with-agent", timeoutMs: 15 }),
      () => "never-reached",
    );
    assert.equal(withAgentTimeout.ok, false);
    if (!withAgentTimeout.ok) {
      assert.equal(withAgentTimeout.stage, "spawn");
      assert.equal(withAgentTimeout.error.code, "timeout");
    }
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.deepEqual(control.getOpenPanes(), []);
  });
});

describe("Transport wire framing and pane delta", () => {
  it("computes fresh pane deltas across exact prefix, empty inputs, single-line baselines, and scrollback alignment", () => {
    const exactDelta: FreshPaneDelta = computeFreshPaneDelta("old\nnew", "old");
    assert.deepEqual(exactDelta, {
      delta: "new",
      unstrippedBaseline: undefined,
    });
    assert.deepEqual(computeFreshPaneDelta("old\r\nnew", "old"), {
      delta: "new",
      unstrippedBaseline: undefined,
    });
    assert.deepEqual(computeFreshPaneDelta("old\nnew", "old\n"), {
      delta: "new",
      unstrippedBaseline: undefined,
    });
    assert.deepEqual(computeFreshPaneDelta("old\r\nnew", "old\r"), {
      delta: "new",
      unstrippedBaseline: undefined,
    });
    assert.deepEqual(computeFreshPaneDelta("", "old"), {
      delta: "",
      unstrippedBaseline: undefined,
    });
    assert.deepEqual(computeFreshPaneDelta("same", "same"), {
      delta: "",
      unstrippedBaseline: undefined,
    });
    assert.deepEqual(computeFreshPaneDelta("fresh", ""), {
      delta: "fresh",
      unstrippedBaseline: undefined,
    });
    assert.deepEqual(computeFreshPaneDelta("rotated", "old"), {
      delta: "rotated",
      unstrippedBaseline: "old",
    });
    assert.deepEqual(computeFreshPaneDelta("   \n  ", "baseline"), {
      delta: "   \n  ",
      unstrippedBaseline: "baseline",
    });
    assert.deepEqual(computeFreshPaneDelta("fresh", "   \n  "), {
      delta: "fresh",
      unstrippedBaseline: "   \n  ",
    });

    // Single-line baseline aligns only at index 0 when current has additional lines
    assert.deepEqual(computeFreshPaneDelta(`❯\n{"ok":true}`, `❯ `), {
      delta: '{"ok":true}',
      unstrippedBaseline: undefined,
    });
    assert.deepEqual(computeFreshPaneDelta(`❯`, `❯ `), {
      delta: "❯",
      unstrippedBaseline: "❯ ",
    });
    assert.deepEqual(
      computeFreshPaneDelta(`[pat&mat from=w re=ask-1]\n{"ok":true}\n❯`, `❯`),
      {
        delta: `[pat&mat from=w re=ask-1]\n{"ok":true}\n❯`,
        unstrippedBaseline: "❯",
      },
    );

    // Scrollback shift strips matched prefix and records unstripped dropped tail
    const baselineWithFooter = [
      "coord banner",
      "line-1",
      "line-2",
      "status: 10s · 5k tok",
    ].join("\n");
    assert.deepEqual(
      computeFreshPaneDelta(
        ["line-1", "line-2", "status: 10s · 5k tok", "new line"].join("\n"),
        baselineWithFooter,
      ),
      { delta: "new line", unstrippedBaseline: undefined },
    );
    assert.deepEqual(
      computeFreshPaneDelta(
        ["line-1", "line-2", "status: 12s · 6k tok"].join("\n"),
        baselineWithFooter,
      ),
      {
        delta: "status: 12s · 6k tok",
        unstrippedBaseline: "status: 10s · 5k tok",
      },
    );
    const topBannerRedraw = [
      "[herdr top banner]",
      "line-1",
      "line-2",
      "status: 12s · 6k tok",
    ].join("\n");
    assert.deepEqual(
      computeFreshPaneDelta(topBannerRedraw, baselineWithFooter),
      { delta: topBannerRedraw, unstrippedBaseline: baselineWithFooter },
    );

    // Recurring bottom prompts/pairs after top-banner redraw never slice live content
    const repeatedBottomCurrent =
      "[banner]\nline-a\nline-b\n[pat&mat from=w re=ask-1]\n{\"ok\":true}\nline-a\nline-b";
    assert.deepEqual(
      computeFreshPaneDelta(repeatedBottomCurrent, "line-a\nline-b"),
      { delta: repeatedBottomCurrent, unstrippedBaseline: "line-a\nline-b" },
    );
  });

  it("prefers longer LCP, handles recurring-footer ties >4 lines, and preserves indentation and blank lines in droppedTail", () => {
    const tag = "[linear-mode run=r1 ticket=t1 attempt=1 seat=s1]";
    // Recurring 2-line footer scrolled 1 line prefers longer overlap (len=3, drop=2) over len=2
    const recurringBaseline = `older\n────────\n❯\nREPLY ${tag} {"verdict":"FAIL"}\n────────\n❯`;
    const recurringCurrent = `────────\n❯\nREPLY ${tag} {"verdict":"FAIL"}\nTurn 1...\n────────\n❯`;
    assert.deepEqual(
      computeFreshPaneDelta(recurringCurrent, recurringBaseline),
      {
        delta: "Turn 1...\n────────\n❯",
        unstrippedBaseline: "────────\n❯",
      },
    );

    // Equal recurring-footer overlap prefers larger dropped tail, including >4 lines
    const deepBaseline = [
      "────────",
      "❯",
      "● 1 task",
      `REPLY ${tag} {`,
      '  "verdict": "FAIL"',
      "}",
      "status: 10s",
      "mode: auto",
      "────────",
      "❯",
    ].join("\n");
    const deepCurrent = deepBaseline.replace("● 1 task", "● 2 tasks");
    assert.deepEqual(computeFreshPaneDelta(deepCurrent, deepBaseline), {
      delta: deepCurrent.split("\n").slice(2).join("\n"),
      unstrippedBaseline: deepBaseline.split("\n").slice(2).join("\n"),
    });

    // Preserves raw indentation and blank lines in unstrippedBaseline droppedTail
    const jsonBlock = '{\n\n  "verdict": "FAIL"\n\n}';
    const blankBaseline = `banner\nsession\n\n● 1 task\nREPLY ${tag} ${jsonBlock}\n\n❯`;
    const blankCurrent = `banner\nsession\n\n● 2 tasks\nREPLY ${tag} ${jsonBlock}\n\n❯`;
    assert.deepEqual(computeFreshPaneDelta(blankCurrent, blankBaseline), {
      delta: `● 2 tasks\nREPLY ${tag} ${jsonBlock}\n\n❯`,
      unstrippedBaseline: `● 1 task\nREPLY ${tag} ${jsonBlock}\n\n❯`,
    });
  });

  it("guards computeFreshPaneDelta startsWith fast path against mid-line slicing", () => {
    const tag = "[linear-mode run=r1 ticket=t1 attempt=1 seat=s1]";

    const hcMidLineCurrent =
      'coord\n<hc>[pat&mat from=w re=ask-1]\n{"verdict":"PASS"}\n</hc>';
    const hcMidLineDelta = computeFreshPaneDelta(hcMidLineCurrent, "coord\n<");
    assert.deepEqual(hcMidLineDelta, {
      delta: hcMidLineCurrent,
      unstrippedBaseline: "coord\n<",
    });
    assert.deepEqual(extractAskEnvelopeScopes(hcMidLineDelta.delta, "ask-1"), [
      {
        body: '{"verdict":"PASS"}',
        anchoredAckText: '{"verdict":"PASS"}',
        hasDelimitedMultilineBody: true,
      },
    ]);

    const bracketMidLineCurrent =
      'coord\n[pat&mat from=w re=ask-1]\n{"verdict":"PASS"}';
    const bracketMidLineDelta = computeFreshPaneDelta(
      bracketMidLineCurrent,
      "coord\n[",
    );
    assert.deepEqual(bracketMidLineDelta, {
      delta: bracketMidLineCurrent,
      unstrippedBaseline: "coord\n[",
    });
    assert.deepEqual(
      extractAskEnvelopeScopes(bracketMidLineDelta.delta, "ask-1"),
      [
        {
          body: '{"verdict":"PASS"}',
          anchoredAckText: '{"verdict":"PASS"}',
          hasDelimitedMultilineBody: false,
        },
      ],
    );

    const replyMidLineBaseline = `coord ready\nREPLY ${tag}`;
    const replyMidLineCurrent = `coord ready\nREPLY ${tag} {"verdict":"PASS"}`;
    assert.deepEqual(
      computeFreshPaneDelta(replyMidLineCurrent, replyMidLineBaseline),
      {
        delta: replyMidLineCurrent,
        unstrippedBaseline: replyMidLineBaseline,
      },
    );

    // 2+ complete lines before a partial last line align those complete lines without slicing the partial line
    const partialAfterAnchorCurrent =
      'line-1\nline-2\n<hc>[pat&mat from=w re=ask-1]\n{"verdict":"PASS"}\n</hc>';
    assert.deepEqual(
      computeFreshPaneDelta(partialAfterAnchorCurrent, "line-1\nline-2\n<"),
      {
        delta: '<hc>[pat&mat from=w re=ask-1]\n{"verdict":"PASS"}\n</hc>',
        unstrippedBaseline: "<",
      },
    );

    // Single-line mid-word continuation does not slice into suffix fragment
    assert.deepEqual(computeFreshPaneDelta("older", "old"), {
      delta: "older",
      unstrippedBaseline: "old",
    });
  });

  it("extracts leading and trailing JSON objects while ignoring stray braces, arrays, and escaped quotes", () => {
    const complexJson = [
      "{",
      '  "verdict": "PASS",',
      '  "note": "brace } quote \\" slash \\\\ ok",',
      '  "items": [1, {"nested": "a]b"}]',
      "}",
    ].join("\n");
    assert.equal(
      extractLeadingJsonObject(`${complexJson}\n❯\nstatus: idle`),
      complexJson,
    );
    assert.equal(extractLeadingJsonObject("plain text"), undefined);
    assert.equal(extractLeadingJsonObject('["array"]'), undefined);
    assert.equal(extractLeadingJsonObject("{unclosed"), undefined);
    assert.equal(extractLeadingJsonObject("{not: json}"), undefined);

    assert.equal(
      stripTrailingAfterLeadingJsonObject('  {"ok":true} codex> '),
      '{"ok":true}',
    );
    assert.equal(
      stripTrailingAfterLeadingJsonObject("  {not json} plain prose  "),
      "{not json} plain prose",
    );

    const mixedLog = [
      "Turn 1 log: opening { without close",
      "Checking function foo() { return 1; }",
      '{foo: 5" wide}',
      '{"step": 1}',
      complexJson,
      "codex> ",
      "status {idle}",
    ].join("\n");
    assert.equal(extractLastJsonObject(mixedLog), complexJson);
    assert.equal(extractLastJsonObject("no json {here"), undefined);
  });

  it("extracts framed payload blocks across </hc>, JSON strings, unpaired quotes, and envelope/custom boundaries", () => {
    // Valid JSON objects & arrays protect literal </hc> inside strings (inline and multiline)
    const inlineObjBlock: FramedPayloadBlock = extractFramedPayloadBlock(
      '{"verdict":"FAIL","summary":"splits on </hc> inside json"}</hc> extra',
      ["ignored trailing"],
    );
    assert.deepEqual(inlineObjBlock, {
      inline: '{"verdict":"FAIL","summary":"splits on </hc> inside json"}',
      combined: '{"verdict":"FAIL","summary":"splits on </hc> inside json"}',
      trailing: "",
    });
    assert.deepEqual(
      extractFramedPayloadBlock(
        '{"verdict":"FAIL","summary":"splits on </hc> inside json"}',
        ["</hc>", "ignored"],
      ),
      {
        inline: '{"verdict":"FAIL","summary":"splits on </hc> inside json"}',
        combined: '{"verdict":"FAIL","summary":"splits on </hc> inside json"}',
        trailing: "",
      },
    );
    assert.deepEqual(
      extractFramedPayloadBlock(
        '{"verdict":"FAIL","summary":"splits on </hc> inside json"}',
        [],
      ),
      {
        inline: '{"verdict":"FAIL","summary":"splits on </hc> inside json"}',
        combined: '{"verdict":"FAIL","summary":"splits on </hc> inside json"}',
        trailing: "",
      },
    );

    const prettyTrailing = [
      "{",
      '  "verdict": "FAIL",',
      '  "summary": "splits on \\"</hc>\\" inside json"',
      "}</hc>",
      "after close",
    ];
    assert.deepEqual(extractFramedPayloadBlock("", prettyTrailing), {
      inline: "",
      combined:
        '{\n  "verdict": "FAIL",\n  "summary": "splits on \\"</hc>\\" inside json"\n}',
      trailing:
        '{\n  "verdict": "FAIL",\n  "summary": "splits on \\"</hc>\\" inside json"\n}',
    });

    // Preserves raw indentation and internal blank lines in trailing while trimming combined
    assert.deepEqual(
      extractFramedPayloadBlock("", [
        "  {",
        "",
        '    "summary": "crlf </hc> inside"\r',
        "  }\r",
        "</HC>",
        "after",
      ]),
      {
        inline: "",
        combined: '{\n\n    "summary": "crlf </hc> inside"\r\n  }',
        trailing: '  {\n\n    "summary": "crlf </hc> inside"\r\n  }\r\n',
      },
    );

    // Top-level and multiline JSON arrays protect literal </hc> inside strings
    assert.deepEqual(
      extractFramedPayloadBlock("", ['["</hc>"]', "</hc>", "after"]),
      {
        inline: "",
        combined: '["</hc>"]',
        trailing: '["</hc>"]\n',
      },
    );
    assert.deepEqual(extractFramedPayloadBlock('["</hc>"]', []), {
      inline: '["</hc>"]',
      combined: '["</hc>"]',
      trailing: "",
    });
    assert.deepEqual(
      extractFramedPayloadBlock("", [
        "[",
        '  "a </hc> b",',
        '  {"nested": "</hc>"}',
        "]</hc>",
        "after",
      ]),
      {
        inline: "",
        combined: '[\n  "a </hc> b",\n  {"nested": "</hc>"}\n]',
        trailing: '[\n  "a </hc> b",\n  {"nested": "</hc>"}\n]',
      },
    );

    // Inline opening brace merges across bounded following lines until </hc> outside JSON string
    assert.deepEqual(
      extractFramedPayloadBlock("{", [
        '  "summary": "handles </hc> tags"',
        "}</hc>",
        "after",
      ]),
      {
        inline: "{",
        combined: '{\n  "summary": "handles </hc> tags"\n}',
        trailing: "",
      },
    );

    // Non-JSON prose and malformed brace blocks with unpaired " close at literal </hc>
    assert.deepEqual(
      extractFramedPayloadBlock("", [
        'In foo() { it is 5" wide </hc>',
        "status: idle",
      ]),
      {
        inline: "",
        combined: 'In foo() { it is 5" wide',
        trailing: 'In foo() { it is 5" wide ',
      },
    );
    assert.deepEqual(
      extractFramedPayloadBlock("", [
        'In foo() { note: "5 wide </hc>',
        "status: idle",
      ]),
      {
        inline: "",
        combined: 'In foo() { note: "5 wide',
        trailing: 'In foo() { note: "5 wide ',
      },
    );
    assert.deepEqual(
      extractFramedPayloadBlock('{note: 5" wide}</hc>', ["after"]),
      {
        inline: '{note: 5" wide}',
        combined: '{note: 5" wide}',
        trailing: "",
      },
    );
    assert.deepEqual(
      extractFramedPayloadBlock('{note: "5 wide}</hc>', ["after"]),
      {
        inline: '{note: "5 wide}',
        combined: '{note: "5 wide}',
        trailing: "",
      },
    );
    assert.deepEqual(
      extractFramedPayloadBlock("", [
        "{",
        '  note: "unclosed </hc>',
        "}",
        "status: idle",
      ]),
      {
        inline: "",
        combined: '{\n  note: "unclosed',
        trailing: '{\n  note: "unclosed ',
      },
    );

    // Earlier closed JSON string containing </hc> stays protected when a later quote is unclosed
    assert.deepEqual(
      extractFramedPayloadBlock("", [
        '{"summary":"has </hc>"} {note: "unclosed',
        "</hc>",
        "after",
      ]),
      {
        inline: "",
        combined: '{"summary":"has </hc>"} {note: "unclosed',
        trailing: '{"summary":"has </hc>"} {note: "unclosed\n',
      },
    );
    assert.deepEqual(
      extractFramedPayloadBlock(
        '{"summary":"has </hc>"} {note: "unclosed </hc>',
        ["after"],
      ),
      {
        inline: '{"summary":"has </hc>"} {note: "unclosed',
        combined: '{"summary":"has </hc>"} {note: "unclosed',
        trailing: "",
      },
    );

    // Simple inline/empty close cases
    assert.deepEqual(extractFramedPayloadBlock('It is 5" wide</hc>', ["next"]), {
      inline: 'It is 5" wide',
      combined: 'It is 5" wide',
      trailing: "",
    });
    assert.deepEqual(extractFramedPayloadBlock("All done</hc>", ["next"]), {
      inline: "All done",
      combined: "All done",
      trailing: "",
    });
    assert.deepEqual(extractFramedPayloadBlock("</hc>", ["should not leak"]), {
      inline: "",
      combined: "",
      trailing: "",
    });
    assert.deepEqual(extractFramedPayloadBlock("", ["plain without close"]), {
      inline: "",
      combined: "plain without close",
      trailing: "plain without close",
    });
    assert.deepEqual(extractFramedPayloadBlock("   ", []), {
      inline: "",
      combined: "",
      trailing: "",
    });

    // Envelope boundaries (<hc>, <hc from=w>, [pat&mat ...]) and custom boundaries terminate block collection
    assert.deepEqual(
      extractFramedPayloadBlock("", [
        "plain line",
        "<hc>",
        "[pat&mat from=w re=ask-2]",
        "next envelope",
      ]),
      {
        inline: "",
        combined: "plain line",
        trailing: "plain line",
      },
    );
    assert.deepEqual(
      extractFramedPayloadBlock("", [
        "line-a",
        "<hc from=w>",
        "next envelope",
      ]),
      {
        inline: "",
        combined: "line-a",
        trailing: "line-a",
      },
    );
    assert.deepEqual(
      extractFramedPayloadBlock("", [
        "line-a",
        "[pat&mat from=w re=ask-1]",
        "next envelope",
      ]),
      {
        inline: "",
        combined: "line-a",
        trailing: "line-a",
      },
    );
    assert.deepEqual(
      extractFramedPayloadBlock(
        "",
        ["line-a", "REPLY [tag] next", "line-b"],
        (line) => line.startsWith("REPLY "),
      ),
      {
        inline: "",
        combined: "line-a",
        trailing: "line-a",
      },
    );
  });

  it("parses patmat envelopes across inline, multiline, quoted/unclosed headers, arrays, and prose quotes", () => {
    const expectSingleAskScope = (
      stream: string,
      askId: string,
      body: string,
      closedByHc: boolean,
    ): void => {
      const firstLine =
        body
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line !== "") ?? "";
      assert.deepEqual(extractAskEnvelopeScopes(stream, askId), [
        {
          body,
          anchoredAckText: closedByHc ? body : firstLine,
          hasDelimitedMultilineBody: closedByHc,
        },
      ]);
    };

    const basicStream = [
      '<hc>[pat&mat from=a re=ask-1] {"seat":"a"}</hc>',
      "<hc from=b id=\"7\">",
      "[pat&mat from=b re=ask-2]",
      '{"seat":"b"}',
      "</hc>",
      "[pat&mat from=c re=ask-3]",
      '{"seat":"c"}',
      "<hc>",
      "[pat&mat from=d re=ask-4]",
      "plain body",
    ].join("\n");
    expectSingleAskScope(basicStream, "ask-1", '{"seat":"a"}', true);
    expectSingleAskScope(basicStream, "ask-2", '{"seat":"b"}', true);
    expectSingleAskScope(basicStream, "ask-3", '{"seat":"c"}', false);
    expectSingleAskScope(basicStream, "ask-4", "plain body", false);

    // </hc> inside JSON objects, prefixed JSON (REPLY/DONE/ACK <tag> {...}), and top-level JSON arrays stays intact
    const tag = "[linear-mode run=r1 ticket=t1 attempt=1 seat=s1]";
    const hcInJsonStream = [
      "<hc>[pat&mat from=rev re=ask-hc-1]",
      '{"verdict":"FAIL","summary":"splits on </hc> inside json"}',
      "</hc>",
      "<hc>[pat&mat from=rev re=ask-hc-2]",
      "{",
      '  "verdict": "FAIL",',
      '  "summary": "splits on \\"</hc>\\" inside json"',
      "}</hc>",
      '<hc>[pat&mat from=rev re=ask-hc-3] {"verdict":"FAIL","summary":"inline </hc> inside json"}</hc>',
      "<hc>[pat&mat from=rev re=ask-hc-4]",
      '["</hc>"]',
      "</hc>",
      "<hc>[pat&mat from=rev re=ask-hc-5]",
      `REPLY ${tag} {"summary":"handles </hc> tags"}`,
      "</hc>",
      "<hc>[pat&mat from=rev re=ask-hc-6]",
      `REPLY ${tag} {`,
      '  "summary": "handles </hc> tags"',
      "}",
      "</hc>",
      `<hc>[pat&mat from=rev re=ask-hc-7] REPLY ${tag} {"summary":"handles </hc> tags"}</hc>`,
      `<hc>[pat&mat from=rev re=ask-hc-8] ACK ${tag} {"summary":"handles </hc> tags"}</hc>`,
      "<hc>[pat&mat from=rev re=ask-hc-9]",
      '{"summary":"has </hc>"} {note: "unclosed',
      "</hc>",
    ].join("\n");
    const expectedHcInJson: readonly [string, string][] = [
      ["ask-hc-1", '{"verdict":"FAIL","summary":"splits on </hc> inside json"}'],
      [
        "ask-hc-2",
        '{\n  "verdict": "FAIL",\n  "summary": "splits on \\"</hc>\\" inside json"\n}',
      ],
      ["ask-hc-3", '{"verdict":"FAIL","summary":"inline </hc> inside json"}'],
      ["ask-hc-4", '["</hc>"]'],
      ["ask-hc-5", `REPLY ${tag} {"summary":"handles </hc> tags"}`],
      ["ask-hc-6", `REPLY ${tag} {\n  "summary": "handles </hc> tags"\n}`],
      ["ask-hc-7", `REPLY ${tag} {"summary":"handles </hc> tags"}`],
      ["ask-hc-8", `ACK ${tag} {"summary":"handles </hc> tags"}`],
      ["ask-hc-9", '{"summary":"has </hc>"} {note: "unclosed'],
    ];
    for (const [askId, expectedBody] of expectedHcInJson) {
      expectSingleAskScope(hcInJsonStream, askId, expectedBody, true);
    }

    // Unpaired " inside non-JSON prose or malformed {note: ...} still closes at </hc>
    const unpairedProseStream = [
      "<hc>[pat&mat from=w re=ask-p1]",
      'In foo() { it is 5" wide </hc>',
      "status: idle",
      "❯",
      '<hc>[pat&mat from=w re=ask-p2] {note: 5" wide}</hc>',
      '<hc>[pat&mat from=w re=ask-p3] {note: "5 wide}</hc>',
      '<hc>[pat&mat from=w re=ask-p4]\nIt is 5" wide</hc>',
    ].join("\n");
    expectSingleAskScope(
      unpairedProseStream,
      "ask-p1",
      'In foo() { it is 5" wide',
      true,
    );
    expectSingleAskScope(unpairedProseStream, "ask-p2", '{note: 5" wide}', true);
    expectSingleAskScope(unpairedProseStream, "ask-p3", '{note: "5 wide}', true);
    expectSingleAskScope(unpairedProseStream, "ask-p4", 'It is 5" wide', true);

    // Header quotes (double, single, escaped, mid-token, unclosed quote, unclosed header)
    const headerEdgeCases: readonly {
      readonly raw: string;
      readonly askId: string;
      readonly body: string;
      readonly closedByHc: boolean;
    }[] = [
      {
        raw: '[pat&mat from=w subject="fix \\"[foo]\\"" re=ask-1]\n{"ok":1}',
        askId: "ask-1",
        body: '{"ok":1}',
        closedByHc: false,
      },
      {
        raw: '<hc>[pat&mat from=w subject="slash \\\\" re=ask-2] {"ok":2}</hc>',
        askId: "ask-2",
        body: '{"ok":2}',
        closedByHc: true,
      },
      {
        raw: `<hc>[pat&mat from=w subject='fix ] bug' re=ask-3] {"ok":3}</hc>`,
        askId: "ask-3",
        body: '{"ok":3}',
        closedByHc: true,
      },
      {
        raw: `<hc>[pat&mat from=w subject='it\\'s ] fine \\\\' re=ask-4] {"ok":4}</hc>`,
        askId: "ask-4",
        body: '{"ok":4}',
        closedByHc: true,
      },
      {
        raw: '<hc>[pat&mat from=w subject=5" wide re=ask-5] {"ok":5}</hc>',
        askId: "ask-5",
        body: '{"ok":5}',
        closedByHc: true,
      },
      {
        raw: `<hc>[pat&mat from=w subject=it's fine re=ask-6] {"ok":6}</hc>`,
        askId: "ask-6",
        body: '{"ok":6}',
        closedByHc: true,
      },
      {
        raw: '<hc>[pat&mat from=w subject="unclosed re=ask-7] {"ok":7,"note":"a]b"}</hc>',
        askId: "ask-7",
        body: '{"ok":7,"note":"a]b"}',
        closedByHc: true,
      },
      {
        raw: '<hc>[pat&mat from=w subject="unclosed re=ask-7] ["ok"]</hc>',
        askId: "ask-7",
        body: '["ok"]',
        closedByHc: true,
      },
      {
        raw: '<hc>[pat&mat from=w subject="unclosed re=ask-7] {"items":["ok"]}</hc>',
        askId: "ask-7",
        body: '{"items":["ok"]}',
        closedByHc: true,
      },
      {
        raw: '<hc>[pat&mat from=w subject="unclosed re=ask-7] [""]</hc>',
        askId: "ask-7",
        body: '[""]',
        closedByHc: true,
      },
      {
        raw: '<hc>[pat&mat from=w subject="unclosed re=ask-7] [" a"]</hc>',
        askId: "ask-7",
        body: '[" a"]',
        closedByHc: true,
      },
      {
        raw: `<hc>[pat&mat from=w subject='unclosed re=ask-7] ['ok']</hc>`,
        askId: "ask-7",
        body: `['ok']`,
        closedByHc: true,
      },
      {
        raw: `<hc>[pat&mat from=w subject='unclosed [x] re=ask-8] {"ok":8}</hc>`,
        askId: "ask-8",
        body: '{"ok":8}',
        closedByHc: true,
      },
      {
        raw: '[pat&mat from=w subject="tab"\tre=ask-tab] {"ok":10}',
        askId: "ask-tab",
        body: '{"ok":10}',
        closedByHc: false,
      },
      {
        raw: '<hc>[pat&mat from=w re=ask-end subject="tail"] {"ok":11}</hc>',
        askId: "ask-end",
        body: '{"ok":11}',
        closedByHc: true,
      },
      {
        raw: '[pat&mat from=w re=ask-unclosed\n{"ok":9}',
        askId: "ask-unclosed",
        body: '{"ok":9}',
        closedByHc: false,
      },
    ];
    for (const tc of headerEdgeCases) {
      expectSingleAskScope(tc.raw, tc.askId, tc.body, tc.closedByHc);
    }

    assert.equal(
      escapeRegExp("a[b](c).*+?^${}|\\"),
      "a\\[b\\]\\(c\\)\\.\\*\\+\\?\\^\\$\\{\\}\\|\\\\",
    );
  });

  it("strips pane TUI chrome lines and stabilizes unclosed envelopes and ask scopes across TUI footer redraws", () => {
    // stripPaneTuiChrome removes CLI prompts, horizontal rules, shortcut hints, and status/mode footers
    assert.equal(
      stripPaneTuiChrome(
        [
          "  Status: PASS",
          "  Mode: full_auto",
          "  ---",
          "",
          "  Summary ok",
          "────────",
          "════════",
          "status: 10s · 5k tok",
          "mode: auto",
          "mode: read-only · ❯",
          "? for shortcuts · 92% left",
          "codex> ",
          "claude❯ ",
          "❯",
        ].join("\n"),
      ),
      "Status: PASS\n  Mode: full_auto\n  ---\n\n  Summary ok",
    );
    assert.equal(
      stripPaneTuiChrome("────────\nstatus: idle\n? for shortcuts\n❯\n"),
      "",
    );

    // Unclosed envelopes strip trailing dynamic TUI footers and blank lines identically across redraws
    const unclosedTurn1 = [
      "[pat&mat from=w re=ask-redraw]",
      "Plain completion summary",
      "Second line",
      "",
      "────────",
      "status: 10s · 5k tok",
      "mode: auto",
      "? for shortcuts · 92% left",
      "❯",
    ].join("\n");
    const unclosedTurn2 = unclosedTurn1.replace(
      "status: 10s · 5k tok",
      "status: 12s · 6k tok",
    );

    const scopesTurn1: readonly AskEnvelopeScope[] = extractAskEnvelopeScopes(
      unclosedTurn1,
      "ask-redraw",
    );
    const scopesTurn2 = extractAskEnvelopeScopes(unclosedTurn2, "ask-redraw");
    assert.deepEqual(scopesTurn1, [
      {
        body: "Plain completion summary\nSecond line",
        anchoredAckText: "Plain completion summary",
        hasDelimitedMultilineBody: false,
      },
    ]);
    assert.deepEqual(scopesTurn2, scopesTurn1);

    // Malformed JSON inside an unclosed envelope stabilizes across footer redraws
    const malformedTurn1 = [
      "[pat&mat from=w re=ask-mal]",
      "{",
      '  "verdict": "FAIL",',
      "  broken",
      "status: 10s · 5k tok",
      "❯",
    ].join("\n");
    const malformedTurn2 = malformedTurn1.replace(
      "status: 10s · 5k tok",
      "status: 14s · 7k tok",
    );
    assert.deepEqual(
      extractAskEnvelopeScopes(malformedTurn1, "ask-mal"),
      extractAskEnvelopeScopes(malformedTurn2, "ask-mal"),
    );
    assert.deepEqual(extractAskEnvelopeScopes(malformedTurn1, "ask-mal"), [
      {
        body: '{\n  "verdict": "FAIL",\n  broken',
        anchoredAckText: "{",
        hasDelimitedMultilineBody: false,
      },
    ]);

    // Genuine prose at the tail of an unclosed envelope is preserved while only trailing TUI chrome is stripped
    const proseUnclosed = [
      "[pat&mat from=w re=ask-prose]",
      "Status: PASS",
      "Mode: full_auto",
      "---",
      "status: working",
      "❯",
    ].join("\n");
    assert.deepEqual(extractAskEnvelopeScopes(proseUnclosed, "ask-prose"), [
      {
        body: "Status: PASS\nMode: full_auto\n---",
        anchoredAckText: "Status: PASS",
        hasDelimitedMultilineBody: false,
      },
    ]);

    // Unclosed envelope containing only TUI chrome flushes to empty body & anchoredAckText
    assert.deepEqual(
      extractAskEnvelopeScopes(
        "[pat&mat from=w re=ask-noise]\nstatus: idle\n❯",
        "ask-noise",
      ),
      [
        {
          body: "",
          anchoredAckText: "",
          hasDelimitedMultilineBody: false,
        },
      ],
    );

    // Closed </hc> envelopes retain full multiline body as authoritative anchoredAckText
    const closedMulti = [
      "<hc>[pat&mat from=w re=ask-closed]",
      "Starting task",
      "ACK [tag]",
      "status: idle",
      "</hc>",
    ].join("\n");
    assert.deepEqual(extractAskEnvelopeScopes(closedMulti, "ask-closed"), [
      {
        body: "Starting task\nACK [tag]\nstatus: idle",
        anchoredAckText: "Starting task\nACK [tag]\nstatus: idle",
        hasDelimitedMultilineBody: true,
      },
    ]);

    // Unclosed header quote with inline JSON array/object retains full body and ask-7 routing
    assert.deepEqual(
      extractAskEnvelopeScopes(
        '<hc>[pat&mat from=w subject="unclosed re=ask-7] ["ok"]</hc>',
        "ask-7",
      ),
      [
        {
          body: '["ok"]',
          anchoredAckText: '["ok"]',
          hasDelimitedMultilineBody: true,
        },
      ],
    );
    assert.deepEqual(
      extractAskEnvelopeScopes(
        '<hc>[pat&mat from=w subject="unclosed re=ask-7] {"items":["ok"]}</hc>',
        "ask-7",
      ),
      [
        {
          body: '{"items":["ok"]}',
          anchoredAckText: '{"items":["ok"]}',
          hasDelimitedMultilineBody: true,
        },
      ],
    );

    // Subject hijacking and empty inputs return empty scopes
    assert.deepEqual(
      extractAskEnvelopeScopes(
        '[pat&mat from=rev-b subject="Fix re=ask-1 parsing" re=ask-2]\n{"ok":true}',
        "ask-1",
      ),
      [],
    );
    assert.deepEqual(extractAskEnvelopeScopes("", "ask-1"), []);
    assert.deepEqual(
      extractAskEnvelopeScopes('[pat&mat from=w re=ask-1]\n{"ok":true}', "  "),
      [],
    );
  });

  it("matches explicit ask-reply references while blocking quoted subject attribute hijacking", () => {
    const matchesAskHeader = (header: string, askId: string): boolean =>
      extractAskEnvelopeScopes(
        header === "" ? "" : `${header}\n{"ok":true}`,
        askId,
      ).length === 1;

    // Quoted subject attribute hijacking counterexamples MUST return false
    assert.equal(
      matchesAskHeader(
        '[pat&mat from=rev-b subject="Fix re=ask-1 parsing" re=ask-2]',
        "ask-1",
      ),
      false,
    );
    assert.equal(
      matchesAskHeader(
        '[pat&mat from=rev-b subject="Fix re=ask-1 parsing" re=ask-2]',
        "ask-2",
      ),
      true,
    );
    assert.equal(
      matchesAskHeader(
        '[pat&mat from=other subject="Re: ask about docs" re=ask-99]',
        "ask",
      ),
      false,
    );
    assert.equal(
      matchesAskHeader(
        '[pat&mat from=other subject="Re: ask about docs" re=ask-99]',
        "ask-99",
      ),
      true,
    );
    assert.equal(
      matchesAskHeader(
        "[pat&mat from=rev-b subject='Fix re=ask-1 --re ask-1' re=ask-2]",
        "ask-1",
      ),
      false,
    );
    assert.equal(
      matchesAskHeader(
        '[pat&mat from=rev-b subject="quote \\" re=ask-1 \\"" re=ask-2]',
        "ask-1",
      ),
      false,
    );

    // Valid explicit ask-reply forms return true
    const validHeaders = [
      "[pat&mat from=w re=ask-1]",
      '[pat&mat from=w re="ask-1"]',
      "[pat&mat from=w re='ask-1']",
      "[pat&mat from=w re:ask-1]",
      '[pat&mat from=w re:"ask-1"]',
      "[pat&mat from=w re:'ask-1']",
      "[pat&mat from=w re: ask-1]",
      "[pat&mat from=w --re ask-1]",
      '[pat&mat from=w --re "ask-1"]',
      "[pat&mat from=w --re 'ask-1']",
      "[pat&mat from=w --re=ask-1]",
      '[pat&mat from=w --re="ask-1"]',
      "[pat&mat from=w RE=ASK-1,]",
      '[pat&mat from=w subject=5" wide re=ask-1]',
      '[pat&mat from=w subject="unclosed re=ask-1]',
      "[pat&mat from=w re=ask-1",
      '[pat&mat from=w "standalone" re=ask-1]',
    ];
    for (const header of validHeaders) {
      assert.equal(
        matchesAskHeader(header, "ask-1"),
        true,
        `expected true for: ${header}`,
      );
    }

    // Mismatched / non-explicit forms return false
    const invalidHeaders = [
      "[pat&mat from=w re=ask-10]",
      '[pat&mat from=w re="ask-1 extra"]',
      '[pat&mat from=w re="" ask-1]',
      "[pat&mat from=w --re subject=ask-1]",
      "[pat&mat from=w --re]",
      "[pat&mat from=w xre=ask-1]",
      '[pat&mat from=w "re=ask-1"]',
      '[pat&mat from=w "unclosed]',
      "[pat&mat from=w]",
      "",
    ];
    for (const header of invalidHeaders) {
      assert.equal(
        matchesAskHeader(header, "ask-1"),
        false,
        `expected false for: ${header}`,
      );
    }
    assert.equal(matchesAskHeader("[pat&mat re=ask-1]", ""), false);
    assert.equal(matchesAskHeader("[pat&mat re=ask-1]", "   "), false);
  });
});
