import {
  type CheckpointStore,
  CheckpointValidationError,
  hasNonEmptyStrings,
  isNonEmptyString,
  isPlainRecord,
  isPositiveInteger,
  readOptionalJsonFile,
  withLeaseLock,
  writeJsonAtomic,
} from "./checkpoint.ts";

export type ExternalWriteKind = "create_issue" | "create_pr" | "merge_pr";
export type IntentStatus = "pending" | "reconciled" | "committed" | "aborted";

export interface CreateIssuePrecondition {
  readonly kind: "create_issue";
  readonly specId: string;
  readonly ticketKey: string;
  readonly title: string;
}

export interface CreatePrPrecondition {
  readonly kind: "create_pr";
  readonly ticketId: string;
  readonly headBranch: string;
  readonly headSha: string;
  readonly baseBranch: string;
}

export interface MergePrPrecondition {
  readonly kind: "merge_pr";
  readonly ticketId: string;
  readonly prNumber: number;
  readonly matchHeadCommit: string;
  readonly baseBranch: string;
  readonly expectedBaseSha: string;
}

export type IntentPrecondition =
  | CreateIssuePrecondition
  | CreatePrPrecondition
  | MergePrPrecondition;

export interface CreateIssueRemoteRef {
  readonly kind: "create_issue";
  readonly issueNumber: number;
  readonly url?: string;
}

export interface CreatePrRemoteRef {
  readonly kind: "create_pr";
  readonly prNumber: number;
  readonly headSha: string;
  readonly url?: string;
}

export interface MergePrRemoteRef {
  readonly kind: "merge_pr";
  readonly prNumber: number;
  readonly mergeCommitSha: string;
  readonly state: "MERGED";
}

export type RemoteArtifactRef =
  | CreateIssueRemoteRef
  | CreatePrRemoteRef
  | MergePrRemoteRef;

interface IntentRecordBase {
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly kind: ExternalWriteKind;
  readonly leaseEpoch: number;
  readonly precondition: IntentPrecondition;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type PendingIntent = IntentRecordBase & {
  readonly status: "pending";
};

export type SettledIntent = IntentRecordBase & {
  readonly status: "committed" | "reconciled";
  readonly remoteRef: RemoteArtifactRef;
};

export type CommittedIntent = IntentRecordBase & {
  readonly status: "committed";
  readonly remoteRef: RemoteArtifactRef;
};

export type ReconciledIntent = IntentRecordBase & {
  readonly status: "reconciled";
  readonly remoteRef: RemoteArtifactRef;
};

export type AbortedIntent = IntentRecordBase & {
  readonly status: "aborted";
  readonly abortReason: string;
};

export type PendingIntentRecord =
  | PendingIntent
  | CommittedIntent
  | ReconciledIntent
  | AbortedIntent;

export interface IntentJournal {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly intents: readonly PendingIntentRecord[];
}

export class PendingIntentUnreconciledError extends Error {
  override readonly name = "PendingIntentUnreconciledError";
  readonly idempotencyKey: string;
  readonly kind: ExternalWriteKind;

  constructor(details: {
    readonly idempotencyKey: string;
    readonly kind: ExternalWriteKind;
  }) {
    super(
      `Pending intent "${details.idempotencyKey}" (${details.kind}) must be reconciled against remote state before retrying`,
    );
    this.idempotencyKey = details.idempotencyKey;
    this.kind = details.kind;
  }
}

export class IntentValidationError extends CheckpointValidationError {
  override readonly name = "IntentValidationError";

  constructor(path: string, reason: string) {
    super(path, reason, "intent journal");
  }
}

export class RunPausedError extends Error {
  override readonly name = "RunPausedError";
  readonly runId: string;
  readonly kind: ExternalWriteKind;
  readonly pauseReason?: string;

  constructor(details: {
    readonly runId: string;
    readonly kind: ExternalWriteKind;
    readonly pauseReason?: string;
  }) {
    const detail =
      details.pauseReason !== undefined ? `: ${details.pauseReason}` : "";
    super(
      `Cannot prepare new pending intent (${details.kind}) while run "${details.runId}" is paused${detail}`,
    );
    this.runId = details.runId;
    this.kind = details.kind;
    if (details.pauseReason !== undefined) {
      this.pauseReason = details.pauseReason;
    }
  }
}

export interface PreconditionByKind {
  readonly create_issue: CreateIssuePrecondition;
  readonly create_pr: CreatePrPrecondition;
  readonly merge_pr: MergePrPrecondition;
}

export interface RemoteRefByKind {
  readonly create_issue: CreateIssueRemoteRef;
  readonly create_pr: CreatePrRemoteRef;
  readonly merge_pr: MergePrRemoteRef;
}

export interface ExecuteIdempotentWriteOptions<TRef extends RemoteArtifactRef> {
  readonly store: CheckpointStore;
  readonly expectedEpoch: number;
  readonly precondition: PreconditionByKind[TRef["kind"]] & {
    readonly kind: TRef["kind"];
  };
  readonly holderId?: string;
  readonly executeRemote: (intent: PendingIntent) => TRef | Promise<TRef>;
  readonly onBeforeCommit?: (remoteRef: TRef) => void;
}

export type ExecuteIdempotentWriteResult<TRef extends RemoteArtifactRef> =
  | {
      readonly outcome: "executed";
      readonly intent: CommittedIntent;
      readonly remoteRef: TRef;
    }
  | {
      readonly outcome: "reused";
      readonly intent: SettledIntent;
      readonly remoteRef: TRef;
    };

export type RemoteReconcileProbeResult =
  | {
      readonly found: true;
      readonly remoteRef: RemoteArtifactRef;
    }
  | {
      readonly found: false;
      readonly indeterminate?: false;
      readonly reason: string;
    }
  | {
      readonly found: false;
      readonly indeterminate: true;
      readonly reason: string;
    };

export interface IndeterminatePendingIntent {
  readonly intent: PendingIntent;
  readonly reason: string;
}

export interface RemoteIntentReconciler {
  probe(
    intent: PendingIntent,
  ): RemoteReconcileProbeResult | Promise<RemoteReconcileProbeResult>;
}

export interface ReconcilePendingIntentsOptions {
  readonly store: CheckpointStore;
  readonly expectedEpoch: number;
  readonly reconciler: RemoteIntentReconciler;
  readonly holderId?: string;
  readonly filter?: (intent: PendingIntentRecord) => boolean;
}

export interface ReconcilePendingIntentsResult {
  readonly reconciled: readonly ReconciledIntent[];
  readonly aborted: readonly AbortedIntent[];
  readonly indeterminate: readonly IndeterminatePendingIntent[];
  readonly unchangedCount: number;
}

export function buildIdempotencyKey(
  runId: string,
  precondition: IntentPrecondition,
): string {
  switch (precondition.kind) {
    case "create_issue":
      return `linear-mode:${runId}:create_issue:${precondition.specId}:${precondition.ticketKey}`;
    case "create_pr":
      return `linear-mode:${runId}:create_pr:${precondition.ticketId}:${precondition.headBranch}:${precondition.baseBranch}`;
    case "merge_pr":
      return `linear-mode:${runId}:merge_pr:${precondition.ticketId}:pr-${precondition.prNumber}:${precondition.matchHeadCommit}`;
  }
}

const VALID_WRITE_KIND_MAP: ReadonlyMap<string, ExternalWriteKind> = new Map([
  ["create_issue", "create_issue"],
  ["create_pr", "create_pr"],
  ["merge_pr", "merge_pr"],
]);

function isOptionalNonEmptyString(value: unknown): boolean {
  return value === undefined || isNonEmptyString(value);
}

const PRECONDITION_REQUIRED_STRINGS: Readonly<
  Record<ExternalWriteKind, readonly string[]>
> = {
  create_issue: ["specId", "ticketKey", "title"],
  create_pr: ["ticketId", "headBranch", "headSha", "baseBranch"],
  merge_pr: ["ticketId", "matchHeadCommit", "baseBranch", "expectedBaseSha"],
};

function isValidPreconditionForKind(
  kind: ExternalWriteKind,
  raw: unknown,
): boolean {
  if (!isPlainRecord(raw) || raw.kind !== kind) {
    return false;
  }
  const hasStrings = hasNonEmptyStrings(raw, PRECONDITION_REQUIRED_STRINGS[kind]);
  return hasStrings && (kind !== "merge_pr" || isPositiveInteger(raw.prNumber));
}

function isValidCreateIssueRef(raw: Record<string, unknown>): boolean {
  return (
    isPositiveInteger(raw.issueNumber) && isOptionalNonEmptyString(raw.url)
  );
}

function isValidCreatePrRef(raw: Record<string, unknown>): boolean {
  return (
    isPositiveInteger(raw.prNumber) &&
    isNonEmptyString(raw.headSha) &&
    isOptionalNonEmptyString(raw.url)
  );
}

function isValidMergePrRef(raw: Record<string, unknown>): boolean {
  return (
    isPositiveInteger(raw.prNumber) &&
    isNonEmptyString(raw.mergeCommitSha) &&
    raw.state === "MERGED"
  );
}

export function isValidRemoteArtifactRef(
  raw: unknown,
): raw is RemoteArtifactRef {
  if (!isPlainRecord(raw)) {
    return false;
  }
  if (raw.kind === "create_issue") {
    return isValidCreateIssueRef(raw);
  }
  if (raw.kind === "create_pr") {
    return isValidCreatePrRef(raw);
  }
  return raw.kind === "merge_pr" && isValidMergePrRef(raw);
}

function resolveValidIntentKind(
  raw: Record<string, unknown>,
  expectedRunId: string,
): ExternalWriteKind | undefined {
  const kind =
    typeof raw.kind === "string" ? VALID_WRITE_KIND_MAP.get(raw.kind) : undefined;
  if (
    kind === undefined ||
    raw.runId !== expectedRunId ||
    !isPositiveInteger(raw.leaseEpoch) ||
    !hasNonEmptyStrings(raw, ["idempotencyKey", "createdAt", "updatedAt"])
  ) {
    return undefined;
  }
  return isValidPreconditionForKind(kind, raw.precondition) ? kind : undefined;
}

function isValidIntentRecord(
  raw: unknown,
  expectedRunId: string,
): raw is PendingIntentRecord {
  if (!isPlainRecord(raw)) {
    return false;
  }
  const kind = resolveValidIntentKind(raw, expectedRunId);
  if (kind === undefined) {
    return false;
  }
  if (raw.status === "pending") {
    return true;
  }
  if (raw.status === "committed" || raw.status === "reconciled") {
    return isValidRemoteArtifactRef(raw.remoteRef) && raw.remoteRef.kind === kind;
  }
  return raw.status === "aborted" && isNonEmptyString(raw.abortReason);
}

function isJournalRecord(
  value: unknown,
  expectedRunId: string,
): value is IntentJournal {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.schemaVersion === 1 &&
    value.runId === expectedRunId &&
    Array.isArray(value.intents) &&
    value.intents.every((entry) => isValidIntentRecord(entry, expectedRunId))
  );
}

export function loadIntentJournal(store: CheckpointStore): IntentJournal {
  const filePath = store.paths.intentsFile;
  const loaded = readOptionalJsonFile(
    filePath,
    () =>
      new IntentValidationError(filePath, "journal file contains invalid JSON"),
  );
  if (!loaded.found) {
    return {
      schemaVersion: 1,
      runId: store.paths.runId,
      intents: [],
    };
  }

  if (!isJournalRecord(loaded.value, store.paths.runId)) {
    throw new IntentValidationError(
      filePath,
      `journal schemaVersion must be 1, runId must match "${store.paths.runId}", and intents must be an array`,
    );
  }
  return loaded.value;
}

function upsertIntent(
  intents: readonly PendingIntentRecord[],
  record: PendingIntentRecord,
): PendingIntentRecord[] {
  const index = intents.findIndex(
    (entry) => entry.idempotencyKey === record.idempotencyKey,
  );
  if (index === -1) {
    return [...intents, record];
  }
  const updated = [...intents];
  updated[index] = record;
  return updated;
}

function writeJournal(store: CheckpointStore, journal: IntentJournal): void {
  writeJsonAtomic(store.paths.intentsFile, journal, store.atomicWriteOptions);
}

type PrepareWriteDecision =
  | { readonly mode: "reuse"; readonly existing: SettledIntent }
  | { readonly mode: "execute"; readonly pendingIntent: PendingIntent };

function preparePendingIntent(
  store: CheckpointStore,
  expectedEpoch: number,
  precondition: IntentPrecondition,
  holderId?: string,
): PrepareWriteDecision {
  return withLeaseLock(
    store,
    expectedEpoch,
    (current) => {
      const journal = loadIntentJournal(store);
      const idempotencyKey = buildIdempotencyKey(store.paths.runId, precondition);
      const existing = journal.intents.find(
        (entry) => entry.idempotencyKey === idempotencyKey,
      );

      if (existing?.status === "committed" || existing?.status === "reconciled") {
        return { mode: "reuse", existing };
      }
      if (existing?.status === "pending") {
        throw new PendingIntentUnreconciledError({
          idempotencyKey,
          kind: existing.kind,
        });
      }
      if (current.status === "paused") {
        throw new RunPausedError({
          runId: current.runId,
          kind: precondition.kind,
          ...(current.pauseReason !== undefined
            ? { pauseReason: current.pauseReason.message }
            : {}),
        });
      }

      const now = store.now();
      const pendingIntent: PendingIntent = {
        idempotencyKey,
        runId: store.paths.runId,
        kind: precondition.kind,
        leaseEpoch: expectedEpoch,
        precondition,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      };
      writeJournal(store, {
        ...journal,
        intents: upsertIntent(journal.intents, pendingIntent),
      });
      return { mode: "execute", pendingIntent };
    },
    holderId,
  );
}

function mismatchedRefKindError(
  filePath: string,
  expectedKind: ExternalWriteKind,
  actualKind: ExternalWriteKind,
): IntentValidationError {
  return new IntentValidationError(
    filePath,
    `remote artifact kind "${actualKind}" does not match expected "${expectedKind}"`,
  );
}

const MATCH_REMOTE_REF_BY_KIND: {
  readonly [K in ExternalWriteKind]: (
    remoteRef: RemoteArtifactRef,
    filePath: string,
  ) => RemoteRefByKind[K];
} = {
  create_issue: (remoteRef, filePath) => {
    if (remoteRef.kind === "create_issue") {
      return remoteRef;
    }
    throw mismatchedRefKindError(filePath, "create_issue", remoteRef.kind);
  },
  create_pr: (remoteRef, filePath) => {
    if (remoteRef.kind === "create_pr") {
      return remoteRef;
    }
    throw mismatchedRefKindError(filePath, "create_pr", remoteRef.kind);
  },
  merge_pr: (remoteRef, filePath) => {
    if (remoteRef.kind === "merge_pr") {
      return remoteRef;
    }
    throw mismatchedRefKindError(filePath, "merge_pr", remoteRef.kind);
  },
};

export function resolveMatchingRef<TKind extends ExternalWriteKind>(
  expectedKind: TKind,
  remoteRef: RemoteArtifactRef,
  filePath: string,
): RemoteRefByKind[TKind] {
  return MATCH_REMOTE_REF_BY_KIND[expectedKind](remoteRef, filePath);
}

function commitIntentReceipt(
  store: CheckpointStore,
  expectedEpoch: number,
  pendingIntent: PendingIntent,
  remoteRef: RemoteArtifactRef,
  holderId?: string,
): CommittedIntent {
  return withLeaseLock(
    store,
    expectedEpoch,
    () => {
      const journal = loadIntentJournal(store);
      const committed: CommittedIntent = {
        idempotencyKey: pendingIntent.idempotencyKey,
        runId: pendingIntent.runId,
        kind: pendingIntent.kind,
        leaseEpoch: expectedEpoch,
        precondition: pendingIntent.precondition,
        status: "committed",
        remoteRef,
        createdAt: pendingIntent.createdAt,
        updatedAt: store.now(),
      };
      writeJournal(store, {
        ...journal,
        intents: upsertIntent(journal.intents, committed),
      });
      return committed;
    },
    holderId,
  );
}

export function executeIdempotentWrite(
  options: ExecuteIdempotentWriteOptions<CreateIssueRemoteRef>,
): Promise<ExecuteIdempotentWriteResult<CreateIssueRemoteRef>>;
export function executeIdempotentWrite(
  options: ExecuteIdempotentWriteOptions<CreatePrRemoteRef>,
): Promise<ExecuteIdempotentWriteResult<CreatePrRemoteRef>>;
export function executeIdempotentWrite(
  options: ExecuteIdempotentWriteOptions<MergePrRemoteRef>,
): Promise<ExecuteIdempotentWriteResult<MergePrRemoteRef>>;
export function executeIdempotentWrite<TRef extends RemoteArtifactRef>(
  options: ExecuteIdempotentWriteOptions<TRef>,
): Promise<ExecuteIdempotentWriteResult<RemoteRefByKind[TRef["kind"]]>>;
export async function executeIdempotentWrite<TRef extends RemoteArtifactRef>(
  options: ExecuteIdempotentWriteOptions<TRef>,
): Promise<ExecuteIdempotentWriteResult<RemoteRefByKind[TRef["kind"]]>> {
  const decision = preparePendingIntent(
    options.store,
    options.expectedEpoch,
    options.precondition,
    options.holderId,
  );

  if (decision.mode === "reuse") {
    const matchedRef = resolveMatchingRef(
      options.precondition.kind,
      decision.existing.remoteRef,
      options.store.paths.intentsFile,
    );
    return {
      outcome: "reused",
      intent: decision.existing,
      remoteRef: matchedRef,
    };
  }

  const rawRemoteRef = await options.executeRemote(decision.pendingIntent);
  const remoteRef = resolveMatchingRef(
    options.precondition.kind,
    rawRemoteRef,
    options.store.paths.intentsFile,
  );
  options.onBeforeCommit?.(rawRemoteRef);

  const committed = commitIntentReceipt(
    options.store,
    options.expectedEpoch,
    decision.pendingIntent,
    remoteRef,
    options.holderId,
  );
  return {
    outcome: "executed",
    intent: committed,
    remoteRef,
  };
}

function resolvePendingEntry(
  entry: PendingIntent,
  probeResult: RemoteReconcileProbeResult,
  expectedEpoch: number,
  now: string,
): ReconciledIntent | AbortedIntent | PendingIntent {
  if (!probeResult.found && probeResult.indeterminate === true) {
    return entry;
  }
  const base = {
    idempotencyKey: entry.idempotencyKey,
    runId: entry.runId,
    kind: entry.kind,
    leaseEpoch: expectedEpoch,
    precondition: entry.precondition,
    createdAt: entry.createdAt,
    updatedAt: now,
  };
  if (probeResult.found) {
    return {
      ...base,
      status: "reconciled",
      remoteRef: probeResult.remoteRef,
    };
  }
  return {
    ...base,
    status: "aborted",
    abortReason: probeResult.reason,
  };
}

function selectPendingEntries(
  intents: readonly PendingIntentRecord[],
  filter?: (intent: PendingIntentRecord) => boolean,
): PendingIntent[] {
  return intents.filter(
    (entry): entry is PendingIntent =>
      entry.status === "pending" && (filter === undefined || filter(entry)),
  );
}

interface PendingResolutionBuckets {
  readonly reconciled: ReconciledIntent[];
  readonly aborted: AbortedIntent[];
  readonly indeterminate: IndeterminatePendingIntent[];
  unchangedCount: number;
}

function recordResolvedPendingEntry(
  entry: PendingIntent,
  probeResult: RemoteReconcileProbeResult,
  expectedEpoch: number,
  now: string,
  buckets: PendingResolutionBuckets,
): PendingIntentRecord {
  const resolved = resolvePendingEntry(entry, probeResult, expectedEpoch, now);
  if (resolved.status === "reconciled") {
    buckets.reconciled.push(resolved);
  } else if (resolved.status === "aborted") {
    buckets.aborted.push(resolved);
  } else {
    buckets.indeterminate.push({
      intent: resolved,
      reason: probeResult.found ? "" : probeResult.reason,
    });
    buckets.unchangedCount += 1;
  }
  return resolved;
}

function applyPendingResolutions(
  current: IntentJournal,
  resolutions: ReadonlyMap<string, RemoteReconcileProbeResult>,
  expectedEpoch: number,
  now: string,
): {
  readonly updatedIntents: PendingIntentRecord[];
  readonly result: ReconcilePendingIntentsResult;
} {
  const buckets: PendingResolutionBuckets = {
    reconciled: [],
    aborted: [],
    indeterminate: [],
    unchangedCount: 0,
  };

  const updatedIntents = current.intents.map((entry): PendingIntentRecord => {
    if (entry.status !== "pending") {
      buckets.unchangedCount += 1;
      return entry;
    }
    const probeResult = resolutions.get(entry.idempotencyKey);
    if (!probeResult) {
      buckets.unchangedCount += 1;
      return entry;
    }
    return recordResolvedPendingEntry(
      entry,
      probeResult,
      expectedEpoch,
      now,
      buckets,
    );
  });

  return {
    updatedIntents,
    result: {
      reconciled: buckets.reconciled,
      aborted: buckets.aborted,
      indeterminate: buckets.indeterminate,
      unchangedCount: buckets.unchangedCount,
    },
  };
}

export async function reconcilePendingIntents(
  options: ReconcilePendingIntentsOptions,
): Promise<ReconcilePendingIntentsResult> {
  const snapshot = withLeaseLock(
    options.store,
    options.expectedEpoch,
    () => loadIntentJournal(options.store),
    options.holderId,
  );

  const pendingEntries = selectPendingEntries(snapshot.intents, options.filter);
  if (pendingEntries.length === 0) {
    return {
      reconciled: [],
      aborted: [],
      indeterminate: [],
      unchangedCount: snapshot.intents.length,
    };
  }

  const resolutions = new Map<string, RemoteReconcileProbeResult>();
  for (const pending of pendingEntries) {
    const probeResult = await options.reconciler.probe(pending);
    if (probeResult.found) {
      resolveMatchingRef(
        pending.kind,
        probeResult.remoteRef,
        options.store.paths.intentsFile,
      );
    }
    resolutions.set(pending.idempotencyKey, probeResult);
  }

  return withLeaseLock(
    options.store,
    options.expectedEpoch,
    () => {
      const current = loadIntentJournal(options.store);
      const { updatedIntents, result } = applyPendingResolutions(
        current,
        resolutions,
        options.expectedEpoch,
        options.store.now(),
      );
      if (result.reconciled.length > 0 || result.aborted.length > 0) {
        writeJournal(options.store, {
          ...current,
          intents: updatedIntents,
        });
      }
      return result;
    },
    options.holderId,
  );
}
