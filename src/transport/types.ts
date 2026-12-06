import type { AgentLifecycleState } from "../domain/types.ts";

export class TransportValidationError extends Error {
  override readonly name = "TransportValidationError";

  constructor(message: string) {
    super(message);
  }
}

export interface EnvPatch {
  readonly unset?: readonly string[];
  readonly set?: Readonly<Record<string, string>>;
}

export type NotificationSound = "none" | "done" | "request";

export interface NotificationPayload {
  readonly title: string;
  readonly body?: string;
  readonly sound?: NotificationSound;
}

export type NotificationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly timedOut: boolean; readonly message: string };

export interface NotificationPort {
  notify(payload: NotificationPayload): Promise<NotificationResult>;
}

export interface ReclaimRequest {
  readonly fullName?: string;
  readonly paneId?: string;
  readonly callerPaneId?: string;
  readonly timeoutMs?: number;
}

export type ReclaimMethod =
  | "patmat_dismiss"
  | "patmat_dismiss_force"
  | "herdr_pane_close"
  | "already_reclaimed";

export type ReclaimResult =
  | {
      readonly ok: true;
      readonly method: ReclaimMethod;
      readonly dismissError?: string;
    }
  | {
      readonly ok: false;
      readonly timedOut: boolean;
      readonly reason: string;
      readonly dismissError?: string;
    };

export interface AgentReclaimPort {
  reclaim(request: ReclaimRequest): Promise<ReclaimResult>;
}

export type ReadinessResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "herdr_unavailable" | "patmat_unavailable" | "invalid_roster";
      readonly timedOut: boolean;
      readonly message: string;
    };

export interface RosterTokens {
  readonly short?: string;
  readonly name?: string;
  readonly role?: string;
  readonly doing?: string;
  readonly parent?: string;
}

export interface RosterEntry {
  readonly fullName?: string;
  readonly name?: string;
  readonly short?: string;
  readonly agentId?: string;
  readonly paneId?: string;
  readonly terminalId?: string;
  readonly role?: string;
  readonly doing?: string;
  readonly parentPaneId?: string;
  readonly agentStatus?: AgentLifecycleState;
  readonly cwd?: string;
  readonly focused?: boolean;
  readonly tokens?: RosterTokens;
}

export type RosterResult =
  | { readonly ok: true; readonly entries: readonly RosterEntry[] }
  | { readonly ok: false; readonly timedOut: boolean; readonly message: string };

export interface ReadPaneOptions {
  readonly lines?: number;
  readonly timeoutMs?: number;
}

export type ReadPaneResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly timedOut: boolean; readonly message: string };

export interface BusQueryPort {
  checkReady(): Promise<ReadinessResult>;
  roster(): Promise<RosterResult>;
  readPane(paneId: string, options?: ReadPaneOptions): Promise<ReadPaneResult>;
}

export interface AgentHandle {
  readonly agentId: string;
  readonly fullName: string;
  readonly paneId: string;
  readonly creatorPaneId: string;
}

export interface SpawnAgentRequest {
  readonly cli: string;
  readonly model?: string;
  readonly args?: readonly string[];
  readonly name: string;
  readonly fullName: string;
  readonly role: string;
  readonly cwd: string;
  readonly creatorPaneId?: string;
  readonly env?: EnvPatch;
  readonly timeoutMs?: number;
}

export interface AskRequest {
  readonly from?: string;
  readonly subject: string;
  readonly body: string;
  readonly timeoutMs?: number;
}

export type AskReceipt =
  | { readonly ok: true; readonly askId: string }
  | { readonly ok: false; readonly timedOut: boolean; readonly message: string };

export interface TellRequest {
  readonly from?: string;
  readonly body: string;
  readonly timeoutMs?: number;
}

export type TellReceipt =
  | { readonly ok: true }
  | { readonly ok: false; readonly timedOut: boolean; readonly message: string };

export type AgentWaitTarget =
  | "active"
  | "settled"
  | readonly AgentLifecycleState[];

export interface AgentWaitOptions {
  readonly until: AgentWaitTarget;
  readonly timeoutMs: number;
}

export type AgentWaitResult =
  | {
      readonly ok: true;
      readonly state: AgentLifecycleState;
      readonly satisfied: boolean;
      readonly blocked: boolean;
      readonly timedOut: false;
      readonly reply?: string;
    }
  | {
      readonly ok: false;
      readonly state: "unknown";
      readonly satisfied: false;
      readonly blocked: false;
      readonly timedOut: boolean;
      readonly message: string;
    };

export type RosterEntryLookupResult =
  | { readonly ok: true; readonly entry: RosterEntry | undefined }
  | { readonly ok: false; readonly timedOut: boolean; readonly message: string };

export interface SessionReclaimOptions {
  readonly timeoutMs?: number;
  readonly callerPaneId?: string;
}

export interface AgentSession {
  readonly handle: AgentHandle;
  ask(request: AskRequest): Promise<AskReceipt>;
  tell(request: TellRequest): Promise<TellReceipt>;
  wait(options: AgentWaitOptions): Promise<AgentWaitResult>;
  readOutput(options?: ReadPaneOptions): Promise<ReadPaneResult>;
  rosterEntry(): Promise<RosterEntryLookupResult>;
  reclaim(options?: SessionReclaimOptions): Promise<ReclaimResult>;
}

export type SpawnAgentFailure = {
  readonly ok: false;
  readonly code: "unavailable" | "spawn_failed" | "timeout";
  readonly timedOut: boolean;
  readonly message: string;
};

export type SpawnAgentResult =
  | { readonly ok: true; readonly session: AgentSession }
  | SpawnAgentFailure;

export interface WithAgentOptions {
  readonly spawnTimeoutMs?: number;
  readonly reclaimTimeoutMs?: number;
  readonly onReclaim?: (result: ReclaimResult) => Promise<void> | void;
}

export type WithAgentResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly handle: AgentHandle;
      readonly reclaim: ReclaimResult;
    }
  | {
      readonly ok: false;
      readonly stage: "spawn";
      readonly error: SpawnAgentFailure;
    };

export interface HerdrPatmatTransport
  extends NotificationPort,
    AgentReclaimPort,
    BusQueryPort {
  spawn(request: SpawnAgentRequest): Promise<SpawnAgentResult>;
  withAgent<T>(
    request: SpawnAgentRequest,
    run: (session: AgentSession) => Promise<T> | T,
    options?: WithAgentOptions,
  ): Promise<WithAgentResult<T>>;
}
