import { isNonEmptyString, isPlainRecord } from "../../domain/guards.ts";
import {
  type AbortedIntent,
  buildIdempotencyKey,
  type CommittedIntent,
  type ExecuteExternalWriteResult,
  type ExternalWriteKind,
  type IndeterminatePendingIntent,
  type IntentJournal,
  type IntentPrecondition,
  IntentValidationError,
  isValidIntentRecord,
  isValidPreconditionForKind,
  type PendingIntent,
  type PendingIntentRecord,
  type PreconditionByKind,
  type ReconciledIntent,
  type ReconcilePendingIntentsResult,
  type RemoteIntentReconciler,
  type RemoteReconcileProbeResult,
  type RemoteRefByKind,
  type RemoteWriteExecutionOutcome,
  resolveMatchingRef,
  type SettledIntent,
  VALID_WRITE_KIND_MAP,
} from "../intents.ts";
import type { RunStatePaths } from "../paths.ts";
import type { StatePersistencePort } from "./persistence.ts";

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

export function loadIntentJournalFromPort(
  persistence: StatePersistencePort,
  paths: RunStatePaths,
): IntentJournal {
  const filePath = paths.intentsFile;
  const loaded = persistence.readOptionalJson(
    filePath,
    () =>
      new IntentValidationError(filePath, "journal file contains invalid JSON"),
  );
  if (!loaded.found) {
    return {
      schemaVersion: 1,
      runId: paths.runId,
      intents: [],
    };
  }

  if (!isJournalRecord(loaded.value, paths.runId)) {
    throw new IntentValidationError(
      filePath,
      `journal schemaVersion must be 1, runId must match "${paths.runId}", and intents must be an array`,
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

export type PreparePendingIntentOutcome<TKind extends ExternalWriteKind> =
  | {
      readonly mode: "reuse";
      readonly existing: SettledIntent;
      readonly remoteRef: RemoteRefByKind[TKind];
    }
  | {
      readonly mode: "pending_unreconciled";
      readonly idempotencyKey: string;
      readonly existing: PendingIntent;
      readonly reason: string;
    }
  | {
      readonly mode: "execute";
      readonly pendingIntent: PendingIntent;
    };

function assertValidPrecondition(
  precondition: IntentPrecondition,
  filePath: string,
): void {
  const kind = VALID_WRITE_KIND_MAP.get(precondition.kind);
  if (kind === undefined || !isValidPreconditionForKind(kind, precondition)) {
    throw new IntentValidationError(
      filePath,
      `invalid precondition for kind "${String(precondition.kind)}"`,
    );
  }
}

export function preparePendingIntentFromPort<TKind extends ExternalWriteKind>(
  persistence: StatePersistencePort,
  paths: RunStatePaths,
  expectedEpoch: number,
  precondition: PreconditionByKind[TKind] & { readonly kind: TKind },
  nowIso: string,
): PreparePendingIntentOutcome<TKind> {
  assertValidPrecondition(precondition, paths.intentsFile);
  const journal = loadIntentJournalFromPort(persistence, paths);
  const idempotencyKey = buildIdempotencyKey(paths.runId, precondition);
  const existing = journal.intents.find(
    (entry) => entry.idempotencyKey === idempotencyKey,
  );

  if (existing?.status === "committed" || existing?.status === "reconciled") {
    const remoteRef = resolveMatchingRef(
      precondition.kind,
      existing.remoteRef,
      paths.intentsFile,
    );
    return { mode: "reuse", existing, remoteRef };
  }
  if (existing?.status === "pending") {
    return {
      mode: "pending_unreconciled",
      idempotencyKey,
      existing,
      reason: `Pending intent "${idempotencyKey}" (${existing.kind}) must be reconciled against remote state before retrying`,
    };
  }

  const pendingIntent: PendingIntent = {
    idempotencyKey,
    runId: paths.runId,
    kind: precondition.kind,
    leaseEpoch: expectedEpoch,
    precondition,
    status: "pending",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  persistence.writeJsonAtomic(paths.intentsFile, {
    ...journal,
    intents: upsertIntent(journal.intents, pendingIntent),
  });
  return { mode: "execute", pendingIntent };
}

function commitSettledIntentFromPort<TKind extends ExternalWriteKind>(
  persistence: StatePersistencePort,
  paths: RunStatePaths,
  expectedEpoch: number,
  expectedKind: TKind,
  pendingIntent: PendingIntent,
  status: "committed" | "reconciled",
  remoteRef: RemoteRefByKind[TKind],
  nowIso: string,
): ExecuteExternalWriteResult<TKind> {
  const matchedRef = resolveMatchingRef(
    expectedKind,
    remoteRef,
    paths.intentsFile,
  );
  const journal = loadIntentJournalFromPort(persistence, paths);
  const settled: CommittedIntent | ReconciledIntent = {
    idempotencyKey: pendingIntent.idempotencyKey,
    runId: pendingIntent.runId,
    kind: pendingIntent.kind,
    leaseEpoch: expectedEpoch,
    precondition: pendingIntent.precondition,
    status,
    remoteRef: matchedRef,
    createdAt: pendingIntent.createdAt,
    updatedAt: nowIso,
  };
  persistence.writeJsonAtomic(paths.intentsFile, {
    ...journal,
    intents: upsertIntent(journal.intents, settled),
  });
  return {
    active: true,
    outcome: "executed",
    intent: settled,
    remoteRef: matchedRef,
  };
}

function commitRejectedIntentFromPort<TKind extends ExternalWriteKind>(
  persistence: StatePersistencePort,
  paths: RunStatePaths,
  expectedEpoch: number,
  pendingIntent: PendingIntent,
  reason: string,
  abortReason: string | undefined,
  nowIso: string,
): ExecuteExternalWriteResult<TKind> {
  if (abortReason === undefined) {
    return {
      active: true,
      outcome: "rejected",
      intent: pendingIntent,
      reason,
    };
  }
  if (!isNonEmptyString(abortReason)) {
    throw new IntentValidationError(
      paths.intentsFile,
      "abortReason must be a non-empty string",
    );
  }
  const journal = loadIntentJournalFromPort(persistence, paths);
  const aborted: AbortedIntent = {
    idempotencyKey: pendingIntent.idempotencyKey,
    runId: pendingIntent.runId,
    kind: pendingIntent.kind,
    leaseEpoch: expectedEpoch,
    precondition: pendingIntent.precondition,
    status: "aborted",
    abortReason,
    createdAt: pendingIntent.createdAt,
    updatedAt: nowIso,
  };
  persistence.writeJsonAtomic(paths.intentsFile, {
    ...journal,
    intents: upsertIntent(journal.intents, aborted),
  });
  return {
    active: true,
    outcome: "rejected",
    intent: aborted,
    reason,
  };
}

export function settlePendingIntentFromPort<TKind extends ExternalWriteKind>(
  persistence: StatePersistencePort,
  paths: RunStatePaths,
  expectedEpoch: number,
  expectedKind: TKind,
  pendingIntent: PendingIntent,
  outcome: RemoteWriteExecutionOutcome<RemoteRefByKind[TKind]>,
  nowIso: string,
): ExecuteExternalWriteResult<TKind> {
  if (outcome.kind === "committed" || outcome.kind === "reconciled") {
    return commitSettledIntentFromPort(
      persistence,
      paths,
      expectedEpoch,
      expectedKind,
      pendingIntent,
      outcome.kind,
      outcome.remoteRef,
      nowIso,
    );
  }
  if (outcome.kind === "queued") {
    return {
      active: true,
      outcome: "queued",
      intent: pendingIntent,
    };
  }
  return commitRejectedIntentFromPort(
    persistence,
    paths,
    expectedEpoch,
    pendingIntent,
    outcome.reason,
    outcome.abortReason,
    nowIso,
  );
}

function normalizeReconcileReason(reason: unknown, fallback: string): string {
  return isNonEmptyString(reason) ? reason.trim() : fallback;
}

function buildSettledIntentBase(
  entry: PendingIntent,
  expectedEpoch: number,
  now: string,
) {
  return {
    idempotencyKey: entry.idempotencyKey,
    runId: entry.runId,
    kind: entry.kind,
    leaseEpoch: expectedEpoch,
    precondition: entry.precondition,
    createdAt: entry.createdAt,
    updatedAt: now,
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
  if (probeResult.found) {
    const reconciled: ReconciledIntent = {
      ...buildSettledIntentBase(entry, expectedEpoch, now),
      status: "reconciled",
      remoteRef: probeResult.remoteRef,
    };
    buckets.reconciled.push(reconciled);
    return reconciled;
  }
  if (probeResult.indeterminate === true) {
    buckets.indeterminate.push({
      intent: entry,
      reason: normalizeReconcileReason(
        probeResult.reason,
        `Pending ${entry.kind} intent "${entry.idempotencyKey}" remained indeterminate during remote reconciliation`,
      ),
    });
    buckets.unchangedCount += 1;
    return entry;
  }
  const aborted: AbortedIntent = {
    ...buildSettledIntentBase(entry, expectedEpoch, now),
    status: "aborted",
    abortReason: normalizeReconcileReason(
      probeResult.reason,
      `Pending ${entry.kind} intent "${entry.idempotencyKey}" aborted during remote reconciliation (remote artifact not found)`,
    ),
  };
  buckets.aborted.push(aborted);
  return aborted;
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

export async function reconcilePendingIntentsWithPort(options: {
  readonly persistence: StatePersistencePort;
  readonly paths: RunStatePaths;
  readonly expectedEpoch: number;
  readonly reconciler: RemoteIntentReconciler;
  readonly now: () => string;
  readonly runUnderEpochLock: <T>(action: () => T) => T;
  readonly filter?: (intent: PendingIntentRecord) => boolean;
}): Promise<ReconcilePendingIntentsResult> {
  const snapshot = options.runUnderEpochLock(() =>
    loadIntentJournalFromPort(options.persistence, options.paths),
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
        options.paths.intentsFile,
      );
    }
    resolutions.set(pending.idempotencyKey, probeResult);
  }

  return options.runUnderEpochLock(() => {
    const current = loadIntentJournalFromPort(
      options.persistence,
      options.paths,
    );
    const { updatedIntents, result } = applyPendingResolutions(
      current,
      resolutions,
      options.expectedEpoch,
      options.now(),
    );
    if (result.reconciled.length > 0 || result.aborted.length > 0) {
      options.persistence.writeJsonAtomic(options.paths.intentsFile, {
        ...current,
        intents: updatedIntents,
      });
    }
    return result;
  });
}
