import {
  hasNonEmptyStrings,
  isNonEmptyString,
  isPlainRecord,
  isPositiveInteger,
} from "../domain/guards.ts";
import { CheckpointValidationError } from "./internal/errors.ts";

export type ExternalWriteKind = "create_issue" | "create_pr" | "merge_pr";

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

export class IntentValidationError extends CheckpointValidationError {
  override readonly name = "IntentValidationError";

  constructor(path: string, reason: string) {
    super(path, reason, "intent journal");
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

export type RemoteWriteExecutionOutcome<TRef extends RemoteArtifactRef> =
  | { readonly kind: "committed"; readonly remoteRef: TRef }
  | { readonly kind: "reconciled"; readonly remoteRef: TRef }
  | { readonly kind: "queued" }
  | {
      readonly kind: "rejected";
      readonly reason: string;
      readonly abortReason?: string;
    };

export interface ExecuteExternalWriteOptions<TKind extends ExternalWriteKind> {
  readonly precondition: PreconditionByKind[TKind] & { readonly kind: TKind };
  readonly executeRemote: (
    intent: PendingIntent,
  ) =>
    | RemoteWriteExecutionOutcome<RemoteRefByKind[TKind]>
    | Promise<RemoteWriteExecutionOutcome<RemoteRefByKind[TKind]>>;
}

export type ExecuteExternalWriteResult<TKind extends ExternalWriteKind> =
  | {
      readonly active: true;
      readonly outcome: "executed";
      readonly intent: CommittedIntent | ReconciledIntent;
      readonly remoteRef: RemoteRefByKind[TKind];
    }
  | {
      readonly active: true;
      readonly outcome: "reused";
      readonly intent: SettledIntent;
      readonly remoteRef: RemoteRefByKind[TKind];
    }
  | {
      readonly active: true;
      readonly outcome: "pending_unreconciled";
      readonly idempotencyKey: string;
      readonly intent: PendingIntent;
      readonly reason: string;
    }
  | {
      readonly active: true;
      readonly outcome: "queued";
      readonly intent: PendingIntent;
    }
  | {
      readonly active: true;
      readonly outcome: "rejected";
      readonly intent: PendingIntent | AbortedIntent;
      readonly reason: string;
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

export const VALID_WRITE_KIND_MAP: ReadonlyMap<string, ExternalWriteKind> =
  new Map([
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

export function isValidPreconditionForKind(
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

export function isValidIntentRecord(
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
