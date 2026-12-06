import { isNonEmptyString } from "../domain/guards.ts";
import type { AgentLifecycleState } from "../domain/types.ts";
import {
  createTransportFromDriver,
  type DriverClosePaneResult,
  type DriverDismissResult,
  type DriverSpawnResult,
  type DriverWaitResult,
  hasNonEmptyEnvPatch,
  nonEmptyOrUndefined,
  optionalField,
  type TransportDriver,
} from "./driver.ts";
import type {
  AgentHandle,
  AskRequest,
  EnvPatch,
  HerdrPatmatTransport,
  NotificationPayload,
  NotificationResult,
  ReadinessResult,
  ReadPaneOptions,
  ReadPaneResult,
  RosterEntry,
  RosterTokens,
  SpawnAgentRequest,
  TellRequest,
} from "./types.ts";

export const DEFAULT_IN_MEMORY_DAEMON_ENV: Readonly<Record<string, string>> = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/tmp/herdr-daemon-home",
  GH_TOKEN: "ghp_daemon_default_example_token_000",
};

export const DEFAULT_IN_MEMORY_CALLER_PANE_ID = "w1:p0";

export interface InMemoryAgentContext {
  readonly request: SpawnAgentRequest;
  readonly handle: AgentHandle;
  readonly paneEnv: Readonly<Record<string, string | undefined>>;
  setState(state: AgentLifecycleState): void;
  setCard(patch: {
    readonly name?: string;
    readonly role?: string;
    readonly doing?: string;
  }): void;
  appendOutput(text: string): void;
  setReply(reply: string): void;
}

export interface InMemoryAgentMessageContext extends InMemoryAgentContext {
  readonly kind: "ask" | "tell";
  readonly askId?: string;
  readonly from?: string;
  readonly subject?: string;
  readonly body: string;
}

export type InMemoryAgentHandler = (
  ctx: InMemoryAgentMessageContext,
) => Promise<void> | void;

export interface InMemoryTransportOptions {
  readonly daemonEnv?: Readonly<Record<string, string | undefined>>;
  readonly callerPaneId?: string;
  readonly echoPrompts?: boolean;
  readonly onSpawn?: (ctx: InMemoryAgentContext) => Promise<void> | void;
  readonly agentHandler?: InMemoryAgentHandler;
}

export interface InMemoryRecordedMessage {
  readonly kind: "ask" | "tell";
  readonly to: string;
  readonly paneId: string;
  readonly askId?: string;
  readonly from?: string;
  readonly subject?: string;
  readonly body: string;
}

export type InMemorySpawnDecision =
  | { readonly mode: "ok" }
  | {
      readonly mode: "fail_step1";
      readonly code?: "unavailable" | "spawn_failed" | "timeout";
      readonly timedOut?: boolean;
      readonly message?: string;
    }
  | {
      readonly mode: "fail_step2";
      readonly code?: "spawn_failed" | "timeout";
      readonly timedOut?: boolean;
      readonly message?: string;
    }
  | { readonly mode: "delay"; readonly delayMs: number };

export type InMemorySpawnBehavior =
  | InMemorySpawnDecision
  | ((
      request: SpawnAgentRequest,
    ) => Promise<InMemorySpawnDecision> | InMemorySpawnDecision);

export type InMemoryDismissBehavior =
  | DriverDismissResult
  | ((
      target: { readonly fullName: string; readonly callerPaneId?: string },
      options: { readonly force: boolean; readonly timeoutMs: number },
    ) => Promise<DriverDismissResult> | DriverDismissResult);

export type InMemoryPaneCloseBehavior =
  | DriverClosePaneResult
  | ((
      paneId: string,
      timeoutMs: number,
    ) => Promise<DriverClosePaneResult> | DriverClosePaneResult);

export type InMemoryNotifyBehavior =
  | NotificationResult
  | ((
      payload: NotificationPayload,
    ) => Promise<NotificationResult> | NotificationResult);

export interface InMemoryTransportControl {
  getPaneEnv(paneId: string): Readonly<Record<string, string | undefined>> | undefined;
  getOpenPanes(): readonly string[];
  getSpawnedRequests(): readonly SpawnAgentRequest[];
  getMessages(): readonly InMemoryRecordedMessage[];
  getNotifications(): readonly NotificationPayload[];
  getRoster(): readonly RosterEntry[];
  setReady(result: ReadinessResult): void;
  setSpawnBehavior(behavior: InMemorySpawnBehavior): void;
  setAgentHandler(handler: InMemoryAgentHandler | undefined): void;
  setAgentState(fullNameOrPaneId: string, state: AgentLifecycleState): void;
  setAgentCard(
    fullNameOrPaneId: string,
    patch: {
      readonly name?: string;
      readonly role?: string;
      readonly doing?: string;
    },
  ): void;
  appendPaneOutput(fullNameOrPaneId: string, text: string): void;
  setDismissBehavior(behavior: InMemoryDismissBehavior | undefined): void;
  setPaneCloseBehavior(behavior: InMemoryPaneCloseBehavior | undefined): void;
  setNotifyResult(result: InMemoryNotifyBehavior): void;
}

interface StateWaiter {
  readonly targetStates: ReadonlySet<AgentLifecycleState>;
  readonly onMatch: (state: AgentLifecycleState) => void;
  readonly onClose: () => void;
}

interface InMemoryAgentRecord {
  readonly request: SpawnAgentRequest;
  readonly handle: AgentHandle;
  readonly paneEnv: Readonly<Record<string, string | undefined>>;
  readonly parentPaneId: string | undefined;
  state: AgentLifecycleState;
  cardName: string;
  cardShort: string;
  cardRole: string;
  cardDoing: string | undefined;
  lastReply: string | undefined;
  readonly waiters: Set<StateWaiter>;
}

interface InMemoryRuntimeState {
  readonly daemonEnv: Readonly<Record<string, string | undefined>>;
  readonly callerPaneId: string;
  readonly echoPrompts: boolean;
  readonly onSpawn: ((ctx: InMemoryAgentContext) => Promise<void> | void) | undefined;
  agentHandler: InMemoryAgentHandler | undefined;
  readyResult: ReadinessResult;
  spawnBehavior: InMemorySpawnBehavior;
  dismissBehavior: InMemoryDismissBehavior | undefined;
  paneCloseBehavior: InMemoryPaneCloseBehavior | undefined;
  notifyBehavior: InMemoryNotifyBehavior;
  paneSeq: number;
  askSeq: number;
  readonly openPanes: Set<string>;
  readonly paneEnvs: Map<string, Readonly<Record<string, string | undefined>>>;
  readonly paneOutputs: Map<string, string>;
  readonly agentsByFullName: Map<string, InMemoryAgentRecord>;
  readonly agentsByPaneId: Map<string, InMemoryAgentRecord>;
  readonly spawnedRequests: SpawnAgentRequest[];
  readonly messages: InMemoryRecordedMessage[];
  readonly notifications: NotificationPayload[];
}

function buildPaneEnv(
  daemonEnv: Readonly<Record<string, string | undefined>>,
  env: EnvPatch | undefined,
): Readonly<Record<string, string | undefined>> {
  const next: Record<string, string | undefined> = { ...daemonEnv };
  if (!hasNonEmptyEnvPatch(env)) {
    return next;
  }
  for (const key of env.unset ?? []) {
    delete next[key];
  }
  for (const [key, val] of Object.entries(env.set ?? {})) {
    next[key] = val;
  }
  return next;
}

function findAgent(
  state: InMemoryRuntimeState,
  fullNameOrPaneId: string,
): InMemoryAgentRecord | undefined {
  return (
    state.agentsByPaneId.get(fullNameOrPaneId) ??
    state.agentsByFullName.get(fullNameOrPaneId)
  );
}

function toRosterEntry(agent: InMemoryAgentRecord): RosterEntry {
  const tokens: RosterTokens = {
    short: agent.cardShort,
    name: agent.cardName,
    role: agent.cardRole,
    ...(agent.cardDoing !== undefined ? { doing: agent.cardDoing } : {}),
    ...(agent.parentPaneId !== undefined ? { parent: agent.parentPaneId } : {}),
  };
  return {
    fullName: agent.handle.fullName,
    name: agent.cardName,
    short: agent.cardShort,
    agentId: agent.handle.agentId,
    paneId: agent.handle.paneId,
    role: agent.cardRole,
    ...(agent.cardDoing !== undefined ? { doing: agent.cardDoing } : {}),
    ...(agent.parentPaneId !== undefined
      ? { parentPaneId: agent.parentPaneId }
      : {}),
    agentStatus: agent.state,
    cwd: agent.request.cwd,
    focused: false,
    tokens,
  };
}

function updateAgentState(
  agent: InMemoryAgentRecord,
  nextState: AgentLifecycleState,
): void {
  agent.state = nextState;
  for (const waiter of [...agent.waiters]) {
    if (waiter.targetStates.has(nextState)) {
      agent.waiters.delete(waiter);
      waiter.onMatch(nextState);
    }
  }
}

function appendOutputToPane(
  state: InMemoryRuntimeState,
  paneId: string,
  text: string,
): void {
  const prev = state.paneOutputs.get(paneId) ?? "";
  state.paneOutputs.set(paneId, prev + text);
}

function createAgentContext(
  state: InMemoryRuntimeState,
  agent: InMemoryAgentRecord,
): InMemoryAgentContext {
  return {
    request: agent.request,
    handle: agent.handle,
    paneEnv: agent.paneEnv,
    setState: (nextState) => updateAgentState(agent, nextState),
    setCard: (patch) => {
      if (patch.name !== undefined) {
        agent.cardName = patch.name;
        agent.cardShort = patch.name;
      }
      if (patch.role !== undefined) {
        agent.cardRole = patch.role;
      }
      if (patch.doing !== undefined) {
        agent.cardDoing = patch.doing;
      }
    },
    appendOutput: (text) => appendOutputToPane(state, agent.handle.paneId, text),
    setReply: (reply) => {
      agent.lastReply = reply;
    },
  };
}

function removeAgentAndClosePane(
  state: InMemoryRuntimeState,
  agent: InMemoryAgentRecord,
): void {
  state.agentsByFullName.delete(agent.handle.fullName);
  state.agentsByPaneId.delete(agent.handle.paneId);
  state.openPanes.delete(agent.handle.paneId);
  for (const waiter of [...agent.waiters]) {
    agent.waiters.delete(waiter);
    waiter.onClose();
  }
}

function formatEchoBanner(
  kind: "ask" | "tell",
  from: string | undefined,
  subject: string | undefined,
  body: string,
): string {
  const sender = from ?? "caller";
  const header =
    kind === "ask" && subject !== undefined
      ? `[pat&mat from=${sender} subject=${JSON.stringify(subject)}]`
      : `[pat&mat from=${sender}]`;
  return `${header}\n${body}\n`;
}

function runAgentHandlerNonBlocking(
  state: InMemoryRuntimeState,
  agent: InMemoryAgentRecord,
  msgCtx: InMemoryAgentMessageContext,
): void {
  const handler = state.agentHandler;
  if (handler === undefined) {
    return;
  }
  void (async () => {
    try {
      await handler(msgCtx);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      appendOutputToPane(
        state,
        agent.handle.paneId,
        `\n[agentHandler error] ${msg}\n`,
      );
      updateAgentState(agent, "blocked");
    }
  })();
}

function sliceLastLines(text: string, lines: number | undefined): string {
  if (lines === undefined) {
    return text;
  }
  const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (normalized === "") {
    return "";
  }
  return normalized.split(/\r?\n/).slice(-lines).join("\n");
}

async function resolveSpawnDecision(
  behavior: InMemorySpawnBehavior,
  request: SpawnAgentRequest,
): Promise<InMemorySpawnDecision> {
  return typeof behavior === "function" ? behavior(request) : behavior;
}

function buildFailedSpawnDecision(
  decision: Extract<InMemorySpawnDecision, { readonly mode: "fail_step1" | "fail_step2" }>,
  defaultMessage: string,
): DriverSpawnResult {
  const code = decision.code ?? "spawn_failed";
  return {
    ok: false,
    code,
    timedOut: decision.timedOut ?? code === "timeout",
    message: decision.message ?? defaultMessage,
  };
}

function allocateInMemoryPane(
  state: InMemoryRuntimeState,
  request: SpawnAgentRequest,
): {
  readonly paneId: string;
  readonly paneEnv: Readonly<Record<string, string | undefined>>;
} {
  state.paneSeq += 1;
  const paneId = `w1:p${state.paneSeq}`;
  const paneEnv = buildPaneEnv(state.daemonEnv, request.env);
  state.openPanes.add(paneId);
  state.paneEnvs.set(paneId, paneEnv);
  state.paneOutputs.set(paneId, "");
  return { paneId, paneEnv };
}

function createAndRegisterAgent(
  state: InMemoryRuntimeState,
  request: SpawnAgentRequest,
  paneId: string,
  paneEnv: Readonly<Record<string, string | undefined>>,
): InMemoryAgentRecord {
  const isPathB = hasNonEmptyEnvPatch(request.env);
  const parentPaneId = isPathB
    ? undefined
    : nonEmptyOrUndefined(request.creatorPaneId) ?? state.callerPaneId;
  const handle: AgentHandle = {
    agentId: request.fullName,
    fullName: request.fullName,
    paneId,
    creatorPaneId: parentPaneId ?? request.creatorPaneId ?? "",
  };
  const agent: InMemoryAgentRecord = {
    request,
    handle,
    paneEnv,
    parentPaneId,
    state: "idle",
    cardName: request.fullName,
    cardShort: request.name,
    cardRole: request.role,
    cardDoing: undefined,
    lastReply: undefined,
    waiters: new Set(),
  };
  state.agentsByFullName.set(handle.fullName, agent);
  state.agentsByPaneId.set(handle.paneId, agent);
  return agent;
}

async function executeInMemorySpawn(
  state: InMemoryRuntimeState,
  request: SpawnAgentRequest,
): Promise<DriverSpawnResult> {
  state.spawnedRequests.push(request);
  if (!state.readyResult.ok) {
    return {
      ok: false,
      code: "unavailable",
      timedOut: state.readyResult.timedOut,
      message: state.readyResult.message,
    };
  }
  const decision = await resolveSpawnDecision(state.spawnBehavior, request);
  if (decision.mode === "delay") {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, decision.delayMs);
    });
  }
  if (decision.mode === "fail_step1") {
    return buildFailedSpawnDecision(decision, "Simulated spawn step 1 failure");
  }
  const { paneId, paneEnv } = allocateInMemoryPane(state, request);
  if (decision.mode === "fail_step2") {
    state.openPanes.delete(paneId);
    return buildFailedSpawnDecision(
      decision,
      "Simulated herdr agent start failure",
    );
  }
  const agent = createAndRegisterAgent(state, request, paneId, paneEnv);
  if (state.onSpawn !== undefined) {
    await state.onSpawn(createAgentContext(state, agent));
  }
  return { ok: true, handle: agent.handle };
}

function nextAskIdForKind(
  state: InMemoryRuntimeState,
  kind: "ask" | "tell",
): string | undefined {
  if (kind !== "ask") {
    return undefined;
  }
  state.askSeq += 1;
  return `ask-${state.askSeq}`;
}

function deliverInMemoryMessage(
  state: InMemoryRuntimeState,
  handle: AgentHandle,
  kind: "ask" | "tell",
  opts: {
    readonly from?: string;
    readonly subject?: string;
    readonly body: string;
  },
): { readonly ok: true; readonly askId?: string } | { readonly ok: false; readonly message: string } {
  const agent = findAgent(state, handle.paneId) ?? findAgent(state, handle.fullName);
  if (agent === undefined) {
    return { ok: false, message: `Unknown agent "${handle.fullName}"` };
  }
  const askId = nextAskIdForKind(state, kind);
  const optionalProps = {
    ...optionalField("askId", askId),
    ...optionalField("from", opts.from),
    ...optionalField("subject", opts.subject),
  };
  state.messages.push({
    kind,
    to: agent.handle.fullName,
    paneId: agent.handle.paneId,
    ...optionalProps,
    body: opts.body,
  });
  if (state.echoPrompts) {
    appendOutputToPane(
      state,
      agent.handle.paneId,
      formatEchoBanner(kind, opts.from, opts.subject, opts.body),
    );
  }
  const baseCtx = createAgentContext(state, agent);
  runAgentHandlerNonBlocking(state, agent, {
    ...baseCtx,
    kind,
    ...optionalProps,
    body: opts.body,
  });
  return { ok: true, ...optionalField("askId", askId) };
}

function waitInMemoryAgent(
  state: InMemoryRuntimeState,
  handle: AgentHandle,
  states: readonly AgentLifecycleState[],
  timeoutMs: number,
): Promise<DriverWaitResult> {
  const agent = findAgent(state, handle.paneId) ?? findAgent(state, handle.fullName);
  if (agent === undefined) {
    return Promise.resolve({
      ok: false,
      timedOut: false,
      message: `Unknown agent "${handle.fullName}"`,
    });
  }
  const targetStates = new Set(states);
  if (targetStates.has(agent.state)) {
    return Promise.resolve({
      ok: true,
      state: agent.state,
      ...(agent.lastReply !== undefined ? { reply: agent.lastReply } : {}),
    });
  }

  return new Promise<DriverWaitResult>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waiter: StateWaiter = {
      targetStates,
      onMatch: (matchedState) => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        resolve({
          ok: true,
          state: matchedState,
          ...(agent.lastReply !== undefined ? { reply: agent.lastReply } : {}),
        });
      },
      onClose: () => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        resolve({
          ok: false,
          timedOut: false,
          message: `Agent "${handle.fullName}" was closed while waiting`,
        });
      },
    };
    agent.waiters.add(waiter);
    timer = setTimeout(() => {
      agent.waiters.delete(waiter);
      resolve({
        ok: false,
        timedOut: true,
        message: `Timed out waiting for ${handle.fullName} after ${timeoutMs}ms`,
      });
    }, timeoutMs);
  });
}

function validateDefaultDismissTarget(
  agent: InMemoryAgentRecord | undefined,
  fullName: string,
  effectiveCaller: string,
  force: boolean,
): DriverDismissResult | undefined {
  if (agent === undefined) {
    return {
      ok: false,
      timedOut: false,
      message: `patmat: agent "${fullName}" not found`,
    };
  }
  if (agent.parentPaneId === undefined || agent.parentPaneId !== effectiveCaller) {
    return {
      ok: false,
      timedOut: false,
      message: `patmat: cannot dismiss "${fullName}" from "${effectiveCaller}" (creator pane mismatch)`,
    };
  }
  if (!force && agent.state === "working") {
    return {
      ok: false,
      timedOut: false,
      message: `patmat: ${fullName} is still working. Wait for it to stop before dismissing, or add --force if you mean to abort it.`,
      stillWorkingHint: true,
    };
  }
  return undefined;
}

async function dismissInMemoryAgent(
  state: InMemoryRuntimeState,
  target: { readonly fullName: string; readonly callerPaneId?: string },
  options: { readonly force: boolean; readonly timeoutMs: number },
): Promise<DriverDismissResult> {
  const agent = findAgent(state, target.fullName);
  if (state.dismissBehavior !== undefined) {
    const custom =
      typeof state.dismissBehavior === "function"
        ? await state.dismissBehavior(target, options)
        : state.dismissBehavior;
    if (!custom.ok) {
      return custom;
    }
    if (agent !== undefined) {
      removeAgentAndClosePane(state, agent);
    }
    return { ok: true };
  }
  const effectiveCaller =
    nonEmptyOrUndefined(target.callerPaneId) ?? state.callerPaneId;
  const rejection = validateDefaultDismissTarget(
    agent,
    target.fullName,
    effectiveCaller,
    options.force,
  );
  if (rejection !== undefined) {
    return rejection;
  }
  if (agent !== undefined) {
    removeAgentAndClosePane(state, agent);
  }
  return { ok: true };
}

async function closeInMemoryPane(
  state: InMemoryRuntimeState,
  paneId: string,
  timeoutMs: number,
): Promise<DriverClosePaneResult> {
  if (state.paneCloseBehavior !== undefined) {
    const custom =
      typeof state.paneCloseBehavior === "function"
        ? await state.paneCloseBehavior(paneId, timeoutMs)
        : state.paneCloseBehavior;
    if (!custom.ok) {
      return custom;
    }
    const existing = state.agentsByPaneId.get(paneId);
    if (existing !== undefined) {
      removeAgentAndClosePane(state, existing);
    } else {
      state.openPanes.delete(paneId);
    }
    return { ok: true };
  }
  if (!state.openPanes.has(paneId)) {
    return {
      ok: false,
      timedOut: false,
      message: `herdr: pane "${paneId}" is not open`,
    };
  }
  const agent = state.agentsByPaneId.get(paneId);
  if (agent !== undefined) {
    removeAgentAndClosePane(state, agent);
  } else {
    state.openPanes.delete(paneId);
  }
  return { ok: true };
}

function createInMemoryDriver(state: InMemoryRuntimeState): TransportDriver {
  return {
    checkReady: async () => state.readyResult,
    listRoster: async () => ({
      ok: true,
      entries: [...state.agentsByPaneId.values()].map(toRosterEntry),
    }),
    readPaneRaw: async (paneId, readOpts: ReadPaneOptions): Promise<ReadPaneResult> => {
      if (!state.openPanes.has(paneId)) {
        return {
          ok: false,
          timedOut: false,
          message: `herdr: pane "${paneId}" is not open`,
        };
      }
      const raw = state.paneOutputs.get(paneId) ?? "";
      return { ok: true, text: sliceLastLines(raw, readOpts.lines) };
    },
    notify: async (payload) => {
      state.notifications.push(payload);
      return typeof state.notifyBehavior === "function"
        ? state.notifyBehavior(payload)
        : state.notifyBehavior;
    },
    spawnRaw: (request) => executeInMemorySpawn(state, request),
    askRaw: async (handle, request: AskRequest) => {
      const res = deliverInMemoryMessage(state, handle, "ask", {
        ...(request.from !== undefined ? { from: request.from } : {}),
        subject: request.subject,
        body: request.body,
      });
      if (!res.ok) {
        return { ok: false, timedOut: false, message: res.message };
      }
      return { ok: true, askId: res.askId ?? "ask" };
    },
    tellRaw: async (handle, request: TellRequest) => {
      const res = deliverInMemoryMessage(state, handle, "tell", {
        ...(request.from !== undefined ? { from: request.from } : {}),
        body: request.body,
      });
      return res.ok
        ? { ok: true }
        : { ok: false, timedOut: false, message: res.message };
    },
    waitRaw: (handle, states, timeoutMs) =>
      waitInMemoryAgent(state, handle, states, timeoutMs),
    dismissRaw: (target, options) => dismissInMemoryAgent(state, target, options),
    closePaneRaw: (paneId, timeoutMs) => closeInMemoryPane(state, paneId, timeoutMs),
  };
}

function createInMemoryControl(
  state: InMemoryRuntimeState,
): InMemoryTransportControl {
  return {
    getPaneEnv: (paneId) => state.paneEnvs.get(paneId),
    getOpenPanes: () => [...state.openPanes],
    getSpawnedRequests: () => [...state.spawnedRequests],
    getMessages: () => [...state.messages],
    getNotifications: () => [...state.notifications],
    getRoster: () => [...state.agentsByPaneId.values()].map(toRosterEntry),
    setReady: (result) => {
      state.readyResult = result;
    },
    setSpawnBehavior: (behavior) => {
      state.spawnBehavior = behavior;
    },
    setAgentHandler: (handler) => {
      state.agentHandler = handler;
    },
    setAgentState: (fullNameOrPaneId, nextState) => {
      const agent = findAgent(state, fullNameOrPaneId);
      if (agent !== undefined) {
        updateAgentState(agent, nextState);
      }
    },
    setAgentCard: (fullNameOrPaneId, patch) => {
      const agent = findAgent(state, fullNameOrPaneId);
      if (agent !== undefined) {
        createAgentContext(state, agent).setCard(patch);
      }
    },
    appendPaneOutput: (fullNameOrPaneId, text) => {
      const agent = findAgent(state, fullNameOrPaneId);
      const paneId = agent !== undefined ? agent.handle.paneId : fullNameOrPaneId;
      appendOutputToPane(state, paneId, text);
    },
    setDismissBehavior: (behavior) => {
      state.dismissBehavior = behavior;
    },
    setPaneCloseBehavior: (behavior) => {
      state.paneCloseBehavior = behavior;
    },
    setNotifyResult: (result) => {
      state.notifyBehavior = result;
    },
  };
}

export function createInMemoryTransport(
  options: InMemoryTransportOptions = {},
): {
  readonly transport: HerdrPatmatTransport;
  readonly control: InMemoryTransportControl;
} {
  const state: InMemoryRuntimeState = {
    daemonEnv: options.daemonEnv ?? DEFAULT_IN_MEMORY_DAEMON_ENV,
    callerPaneId: options.callerPaneId ?? DEFAULT_IN_MEMORY_CALLER_PANE_ID,
    echoPrompts: options.echoPrompts !== false,
    onSpawn: options.onSpawn,
    agentHandler: options.agentHandler,
    readyResult: { ok: true },
    spawnBehavior: { mode: "ok" },
    dismissBehavior: undefined,
    paneCloseBehavior: undefined,
    notifyBehavior: { ok: true },
    paneSeq: 0,
    askSeq: 0,
    openPanes: new Set(),
    paneEnvs: new Map(),
    paneOutputs: new Map(),
    agentsByFullName: new Map(),
    agentsByPaneId: new Map(),
    spawnedRequests: [],
    messages: [],
    notifications: [],
  };

  return {
    transport: createTransportFromDriver(createInMemoryDriver(state)),
    control: createInMemoryControl(state),
  };
}
