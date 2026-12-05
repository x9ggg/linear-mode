import { execFileSync } from "node:child_process";
import type {
  ModelTierConfig,
  ReasoningBudget,
  RoleName,
} from "../domain/types.ts";
import {
  buildRoleSpawnSpec,
  type DispatchSubagentResult,
  type DispatchTimeouts,
  dispatchSubagent,
  type HerdrPatmatTransport,
  type SpawnedSubagentHandle,
} from "../dispatch/herdr-patmat.ts";
import { isNonEmptyString } from "../ledger/ledger.ts";
import {
  optionalRedactedField,
  redactNullableText,
  redactSensitiveText,
  redactStringList,
} from "../ledger/redaction.ts";
import {
  type BudgetBlockCode,
  canDispatchSubagent,
  recordSubagentSpawn,
  switchModelTier,
} from "../state/budget.ts";
import {
  bumpLeaseEpoch,
  type CheckpointStore,
  type ModelTierLevel,
  type RunCheckpoint,
  type RunStatus,
  withLeaseLock,
  writeJsonAtomic,
} from "../state/checkpoint.ts";
import {
  type ExternalWriteKind,
  type IntentPrecondition,
  loadIntentJournal,
} from "../state/intents.ts";

const MAX_SUMMARY_LENGTH = 2000;
const DEFAULT_HARD_TAKEOVER_SUMMARY =
  "Hard takeover Handoff synthesized from workspace state and intent journal";

export type GitCommandRunner = (cwd: string, args: readonly string[]) => string;

export class HandoffValidationError extends Error {
  override readonly name = "HandoffValidationError";

  constructor(message: string) {
    super(message);
  }
}

export interface WorkspaceGitState {
  readonly headSha: string | null;
  readonly branch: string | null;
  readonly baseRef: string | null;
  readonly baseSha: string | null;
  readonly stagedFiles: readonly string[];
  readonly unstagedFiles: readonly string[];
  readonly untrackedFiles: readonly string[];
  readonly untrackedDirectories: readonly string[];
  readonly hasUncommittedChanges: boolean;
}

export interface InspectWorkspaceGitStateOptions {
  readonly workspaceDir: string;
  readonly baseRef?: string | undefined;
  readonly runGit?: GitCommandRunner | undefined;
}

export type HandoffArtifactKind =
  | "checkpoint"
  | "ledger"
  | "worktree"
  | "pr"
  | "research_note"
  | "evidence"
  | "intent_journal";

export interface HandoffArtifactPointer {
  readonly kind: HandoffArtifactKind;
  readonly label: string;
  readonly ref: string;
}

export type HandoffResumeTarget =
  | {
      readonly kind: "workspace";
      readonly workspaceRef: string;
      readonly branch?: string;
      readonly headSha?: string | null;
      readonly hasUncommittedChanges?: boolean;
    }
  | {
      readonly kind: "checkpoint";
      readonly checkpointRef: string;
      readonly leaseEpoch: number;
    };

export interface InFlightIntentSummary {
  readonly idempotencyKey: string;
  readonly kind: ExternalWriteKind;
  readonly leaseEpoch: number;
  readonly precondition: IntentPrecondition;
  readonly createdAt: string;
}

export type WriterIsolationMethod =
  | "patmat_dismiss"
  | "pane_close_fallback"
  | "worktree_isolation_fallback";

export interface WriterIsolationEvidence {
  readonly method: WriterIsolationMethod;
  readonly targetRef: string;
  readonly isolatedAt: string;
  readonly workspaceDir?: string;
  readonly isolatedWorkspaceDir?: string;
}

export type WriterIsolationResult =
  | { readonly isolated: true; readonly evidence: WriterIsolationEvidence }
  | { readonly isolated: false; readonly reason: string };

interface HandoffPackageBase {
  readonly schemaVersion: 1;
  readonly pointerOnly: true;
  readonly runId: string;
  readonly role: RoleName;
  readonly ticketId?: string;
  readonly fromTier: ModelTierLevel;
  readonly toTier: ModelTierLevel;
  readonly reason: string;
  readonly progressSummary: string;
  readonly nextSteps: readonly string[];
  readonly artifactPointers: readonly HandoffArtifactPointer[];
  readonly resumeTarget: HandoffResumeTarget;
  readonly createdAt: string;
}

export type SoftHandoffPackage = HandoffPackageBase & {
  readonly mode: "soft";
};

export type HardTakeoverHandoffPackage = HandoffPackageBase & {
  readonly mode: "hard_takeover";
  readonly workspaceState: WorkspaceGitState;
  readonly inFlightIntents: readonly InFlightIntentSummary[];
  readonly previousWriterIsolated: true;
  readonly writerIsolation: WriterIsolationEvidence;
};

export type HandoffPackage = SoftHandoffPackage | HardTakeoverHandoffPackage;

export interface CreateSoftHandoffInput {
  readonly runId: string;
  readonly role: RoleName;
  readonly ticketId?: string | undefined;
  readonly fromTier: ModelTierLevel;
  readonly toTier: ModelTierLevel;
  readonly reason: string;
  readonly progressSummary: string;
  readonly nextSteps: readonly string[];
  readonly artifactPointers: readonly HandoffArtifactPointer[];
  readonly resumeTarget: HandoffResumeTarget;
  readonly createdAt?: string | undefined;
}

export interface SynthesizeHardTakeoverInput {
  readonly store: CheckpointStore;
  readonly runId: string;
  readonly role: RoleName;
  readonly ticketId?: string | undefined;
  readonly workspaceDir: string;
  readonly resumeWorkspaceDir?: string | undefined;
  readonly baseRef?: string | undefined;
  readonly fromTier?: ModelTierLevel | undefined;
  readonly toTier?: ModelTierLevel | undefined;
  readonly reason: string;
  readonly progressSummary?: string | undefined;
  readonly nextSteps?: readonly string[] | undefined;
  readonly artifactPointers?: readonly HandoffArtifactPointer[] | undefined;
  readonly writerIsolation: WriterIsolationEvidence;
  readonly runGit?: GitCommandRunner | undefined;
  readonly createdAt?: string | undefined;
}

export type SubagentFallbackMode =
  | {
      readonly track: "soft";
      readonly handoff: SoftHandoffPackage;
      readonly dismissPrevious?: () => Promise<void> | void;
    }
  | {
      readonly track: "hard_takeover";
      readonly exhaustionReason: string;
      readonly progressSummary?: string | undefined;
      readonly nextSteps?: readonly string[] | undefined;
      readonly artifactPointers?: readonly HandoffArtifactPointer[] | undefined;
      readonly isolateWriter: () =>
        | Promise<WriterIsolationResult>
        | WriterIsolationResult;
      readonly runGit?: GitCommandRunner | undefined;
    };

export interface ExecuteSubagentTierFallbackOptions {
  readonly store: CheckpointStore;
  readonly expectedEpoch: number;
  readonly runId: string;
  readonly ticketId: string;
  readonly role: RoleName;
  readonly seat: string;
  readonly attempt: number;
  readonly secondaryTier: ModelTierConfig;
  readonly parentAfkArgs?: readonly string[] | undefined;
  readonly parentReasoningBudget?: ReasoningBudget | undefined;
  readonly workspaceDir: string;
  readonly baseRef?: string | undefined;
  readonly creatorPaneId: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly timeouts: DispatchTimeouts;
  readonly transport: HerdrPatmatTransport;
  readonly nowMs: number;
  readonly mode: SubagentFallbackMode;
}

export type SubagentFallbackResult =
  | {
      readonly ok: true;
      readonly mode: "soft" | "hard_takeover";
      readonly handoff: HandoffPackage;
      readonly checkpoint: RunCheckpoint;
      readonly dispatch: Extract<DispatchSubagentResult, { readonly ok: true }>;
      readonly workspaceDir: string;
      readonly codeFixRoundsPreserved: number;
    }
  | {
      readonly ok: false;
      readonly status: "run_not_running";
      readonly runStatus: Exclude<RunStatus, "running">;
      readonly reason: string;
      readonly checkpoint: RunCheckpoint;
    }
  | {
      readonly ok: false;
      readonly status: "writer_isolation_failed";
      readonly reason: string;
    }
  | {
      readonly ok: false;
      readonly status: "budget_exceeded";
      readonly code: BudgetBlockCode;
      readonly reason: string;
      readonly handoff?: HandoffPackage;
      readonly checkpoint: RunCheckpoint;
    }
  | {
      readonly ok: false;
      readonly status: "secondary_dispatch_failed";
      readonly handoff: HandoffPackage;
      readonly checkpoint: RunCheckpoint;
      readonly dispatch: Extract<DispatchSubagentResult, { readonly ok: false }>;
      readonly reason: string;
    };

export interface ExecuteCoordinatorSoftHandoffOptions {
  readonly store: CheckpointStore;
  readonly expectedCurrentEpoch: number;
  readonly nextHolderId: string;
  readonly nextPaneId?: string | undefined;
  readonly reason: string;
  readonly progressSummary: string;
  readonly nextSteps: readonly string[];
  readonly artifactPointers: readonly HandoffArtifactPointer[];
  readonly spawnSecondaryCoordinator: (payload: {
    readonly leaseEpoch: number;
    readonly handoff: SoftHandoffPackage;
    readonly checkpoint: RunCheckpoint;
  }) => Promise<SpawnedSubagentHandle> | SpawnedSubagentHandle;
}

export interface CoordinatorSoftHandoffResult {
  readonly ok: true;
  readonly handoff: SoftHandoffPackage;
  readonly checkpoint: RunCheckpoint;
  readonly secondaryHandle: SpawnedSubagentHandle;
}

function defaultRunGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function tryGitTrimmed(
  runGit: GitCommandRunner,
  cwd: string,
  args: readonly string[],
): string | null {
  try {
    const out = runGit(cwd, args).trim();
    return out === "" ? null : out;
  } catch {
    return null;
  }
}

function resolveBaseSha(
  runGit: GitCommandRunner,
  cwd: string,
  headSha: string | null,
  baseRef: string | null,
): string | null {
  if (baseRef === null) {
    return null;
  }
  if (headSha !== null) {
    const mergeBase = tryGitTrimmed(runGit, cwd, ["merge-base", "HEAD", baseRef]);
    if (mergeBase !== null) {
      return mergeBase;
    }
  }
  return tryGitTrimmed(runGit, cwd, ["rev-parse", baseRef]);
}

interface StatusBuckets {
  readonly stagedFiles: string[];
  readonly unstagedFiles: string[];
  readonly untrackedFiles: string[];
}

function classifyPorcelainEntry(
  indexStatus: string,
  worktreeStatus: string,
  fileLabel: string,
  buckets: StatusBuckets,
): void {
  if (indexStatus === "?") {
    buckets.untrackedFiles.push(fileLabel);
    return;
  }
  if (indexStatus !== " ") {
    buckets.stagedFiles.push(fileLabel);
  }
  if (worktreeStatus !== " ") {
    buckets.unstagedFiles.push(fileLabel);
  }
}

function parsePorcelainStatusZ(raw: string): StatusBuckets {
  const buckets: StatusBuckets = {
    stagedFiles: [],
    unstagedFiles: [],
    untrackedFiles: [],
  };
  let pendingRename:
    | {
        readonly indexStatus: string;
        readonly worktreeStatus: string;
        readonly dest: string;
      }
    | undefined;

  for (const entry of raw.split("\0")) {
    if (pendingRename !== undefined) {
      classifyPorcelainEntry(
        pendingRename.indexStatus,
        pendingRename.worktreeStatus,
        `${entry} -> ${pendingRename.dest}`,
        buckets,
      );
      pendingRename = undefined;
      continue;
    }
    const indexStatus = entry[0];
    const worktreeStatus = entry[1];
    if (
      indexStatus === undefined ||
      worktreeStatus === undefined ||
      entry[2] !== " "
    ) {
      continue;
    }
    const filePath = entry.slice(3);
    if (indexStatus === "R" || indexStatus === "C") {
      pendingRename = { indexStatus, worktreeStatus, dest: filePath };
      continue;
    }
    classifyPorcelainEntry(indexStatus, worktreeStatus, filePath, buckets);
  }

  return buckets;
}

function parseUntrackedDirectoriesZ(raw: string): readonly string[] {
  const dirs: string[] = [];
  for (const entry of raw.split("\0")) {
    if (entry.startsWith("?? ") && entry.endsWith("/")) {
      dirs.push(entry.slice(3));
    }
  }
  return dirs;
}

export function inspectWorkspaceGitState(
  options: InspectWorkspaceGitStateOptions,
): WorkspaceGitState {
  if (!isNonEmptyString(options.workspaceDir)) {
    throw new HandoffValidationError("workspaceDir must be a non-empty string");
  }
  const runGit = options.runGit !== undefined ? options.runGit : defaultRunGit;
  const cwd = options.workspaceDir;
  const headSha = tryGitTrimmed(runGit, cwd, ["rev-parse", "HEAD"]);
  const branch = tryGitTrimmed(runGit, cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const baseRef = isNonEmptyString(options.baseRef)
    ? options.baseRef.trim()
    : null;
  const baseSha = resolveBaseSha(runGit, cwd, headSha, baseRef);

  const fullStatus = runGit(cwd, ["status", "--porcelain=v1", "-uall", "-z"]);
  const normalStatus = runGit(cwd, ["status", "--porcelain=v1", "-unormal", "-z"]);
  const { stagedFiles, unstagedFiles, untrackedFiles } =
    parsePorcelainStatusZ(fullStatus);
  const untrackedDirectories = parseUntrackedDirectoriesZ(normalStatus);

  return {
    headSha,
    branch,
    baseRef,
    baseSha,
    stagedFiles,
    unstagedFiles,
    untrackedFiles,
    untrackedDirectories,
    hasUncommittedChanges:
      stagedFiles.length > 0 ||
      unstagedFiles.length > 0 ||
      untrackedFiles.length > 0,
  };
}

function validateArtifactPointers(
  pointers: readonly HandoffArtifactPointer[],
): void {
  for (const pointer of pointers) {
    if (!isNonEmptyString(pointer.label) || !isNonEmptyString(pointer.ref)) {
      throw new HandoffValidationError(
        "Each Handoff artifactPointer requires non-empty label and ref",
      );
    }
  }
}

function validateHandoffCore(input: {
  readonly runId: string;
  readonly reason: string;
  readonly progressSummary: string;
  readonly fromTier: ModelTierLevel;
  readonly toTier: ModelTierLevel;
  readonly artifactPointers: readonly HandoffArtifactPointer[];
}): void {
  if (!isNonEmptyString(input.runId) || !isNonEmptyString(input.reason)) {
    throw new HandoffValidationError(
      "Handoff requires non-empty runId and reason",
    );
  }
  if (
    !isNonEmptyString(input.progressSummary) ||
    input.progressSummary.length > MAX_SUMMARY_LENGTH
  ) {
    throw new HandoffValidationError(
      `Handoff progressSummary must be non-empty and concise (<= ${MAX_SUMMARY_LENGTH} chars)`,
    );
  }
  if (input.fromTier === input.toTier) {
    throw new HandoffValidationError(
      `Handoff requires distinct tiers (received ${input.fromTier} -> ${input.toTier})`,
    );
  }
  validateArtifactPointers(input.artifactPointers);
}

function redactArtifactPointer(
  pointer: HandoffArtifactPointer,
): HandoffArtifactPointer {
  return {
    kind: pointer.kind,
    label: redactSensitiveText(pointer.label),
    ref: redactSensitiveText(pointer.ref),
  };
}

function redactResumeTarget(target: HandoffResumeTarget): HandoffResumeTarget {
  if (target.kind === "checkpoint") {
    return {
      kind: "checkpoint",
      checkpointRef: redactSensitiveText(target.checkpointRef),
      leaseEpoch: target.leaseEpoch,
    };
  }
  return {
    kind: "workspace",
    workspaceRef: redactSensitiveText(target.workspaceRef),
    ...optionalRedactedField("branch", target.branch),
    ...(target.headSha !== undefined
      ? { headSha: redactNullableText(target.headSha) }
      : {}),
    ...(target.hasUncommittedChanges !== undefined
      ? { hasUncommittedChanges: target.hasUncommittedChanges }
      : {}),
  };
}

function redactWorkspaceGitState(state: WorkspaceGitState): WorkspaceGitState {
  return {
    headSha: redactNullableText(state.headSha),
    branch: redactNullableText(state.branch),
    baseRef: redactNullableText(state.baseRef),
    baseSha: redactNullableText(state.baseSha),
    stagedFiles: redactStringList(state.stagedFiles),
    unstagedFiles: redactStringList(state.unstagedFiles),
    untrackedFiles: redactStringList(state.untrackedFiles),
    untrackedDirectories: redactStringList(state.untrackedDirectories),
    hasUncommittedChanges: state.hasUncommittedChanges,
  };
}

function redactIntentPrecondition(
  precondition: IntentPrecondition,
): IntentPrecondition {
  if (precondition.kind === "create_issue") {
    return {
      kind: "create_issue",
      specId: redactSensitiveText(precondition.specId),
      ticketKey: redactSensitiveText(precondition.ticketKey),
      title: redactSensitiveText(precondition.title),
    };
  }
  if (precondition.kind === "create_pr") {
    return {
      kind: "create_pr",
      ticketId: redactSensitiveText(precondition.ticketId),
      headBranch: redactSensitiveText(precondition.headBranch),
      headSha: redactSensitiveText(precondition.headSha),
      baseBranch: redactSensitiveText(precondition.baseBranch),
    };
  }
  return {
    kind: "merge_pr",
    ticketId: redactSensitiveText(precondition.ticketId),
    prNumber: precondition.prNumber,
    matchHeadCommit: redactSensitiveText(precondition.matchHeadCommit),
    baseBranch: redactSensitiveText(precondition.baseBranch),
    expectedBaseSha: redactSensitiveText(precondition.expectedBaseSha),
  };
}

export function redactInFlightIntentSummary(
  intent: InFlightIntentSummary,
): InFlightIntentSummary {
  return {
    idempotencyKey: redactSensitiveText(intent.idempotencyKey),
    kind: intent.kind,
    leaseEpoch: intent.leaseEpoch,
    precondition: redactIntentPrecondition(intent.precondition),
    createdAt: redactSensitiveText(intent.createdAt),
  };
}

function redactWriterIsolationEvidence(
  evidence: WriterIsolationEvidence,
): WriterIsolationEvidence {
  return {
    method: evidence.method,
    targetRef: redactSensitiveText(evidence.targetRef),
    isolatedAt: redactSensitiveText(evidence.isolatedAt),
    ...optionalRedactedField("workspaceDir", evidence.workspaceDir),
    ...optionalRedactedField(
      "isolatedWorkspaceDir",
      evidence.isolatedWorkspaceDir,
    ),
  };
}

function redactHandoffBase(handoff: HandoffPackageBase): HandoffPackageBase {
  return {
    schemaVersion: 1,
    pointerOnly: true,
    runId: redactSensitiveText(handoff.runId),
    role: handoff.role,
    ...optionalRedactedField("ticketId", handoff.ticketId),
    fromTier: handoff.fromTier,
    toTier: handoff.toTier,
    reason: redactSensitiveText(handoff.reason),
    progressSummary: redactSensitiveText(handoff.progressSummary),
    nextSteps: redactStringList(handoff.nextSteps),
    artifactPointers: handoff.artifactPointers.map(redactArtifactPointer),
    resumeTarget: redactResumeTarget(handoff.resumeTarget),
    createdAt: redactSensitiveText(handoff.createdAt),
  };
}

function redactSoftHandoff(handoff: SoftHandoffPackage): SoftHandoffPackage {
  return {
    ...redactHandoffBase(handoff),
    mode: "soft",
  };
}

function redactHardTakeoverHandoff(
  handoff: HardTakeoverHandoffPackage,
): HardTakeoverHandoffPackage {
  return {
    ...redactHandoffBase(handoff),
    mode: "hard_takeover",
    workspaceState: redactWorkspaceGitState(handoff.workspaceState),
    inFlightIntents: handoff.inFlightIntents.map(redactInFlightIntentSummary),
    previousWriterIsolated: true,
    writerIsolation: redactWriterIsolationEvidence(handoff.writerIsolation),
  };
}

function redactHandoffPackage(handoff: HandoffPackage): HandoffPackage {
  return handoff.mode === "soft"
    ? redactSoftHandoff(handoff)
    : redactHardTakeoverHandoff(handoff);
}

export function createSoftHandoff(
  input: CreateSoftHandoffInput,
): SoftHandoffPackage {
  validateHandoffCore(input);
  const draft: SoftHandoffPackage = {
    schemaVersion: 1,
    mode: "soft",
    pointerOnly: true,
    runId: input.runId,
    role: input.role,
    ...(input.ticketId !== undefined ? { ticketId: input.ticketId } : {}),
    fromTier: input.fromTier,
    toTier: input.toTier,
    reason: input.reason,
    progressSummary: input.progressSummary,
    nextSteps: [...input.nextSteps],
    artifactPointers: input.artifactPointers.map((item) => ({ ...item })),
    resumeTarget: { ...input.resumeTarget },
    createdAt:
      input.createdAt !== undefined ? input.createdAt : new Date().toISOString(),
  };
  return redactSoftHandoff(draft);
}

export function collectInFlightPendingIntents(
  store: CheckpointStore,
): readonly InFlightIntentSummary[] {
  const journal = loadIntentJournal(store);
  const pending: InFlightIntentSummary[] = [];
  for (const entry of journal.intents) {
    if (entry.status === "pending") {
      pending.push({
        idempotencyKey: entry.idempotencyKey,
        kind: entry.kind,
        leaseEpoch: entry.leaseEpoch,
        precondition: entry.precondition,
        createdAt: entry.createdAt,
      });
    }
  }
  return pending;
}

function buildHardTakeoverPointers(
  basePointers: readonly HandoffArtifactPointer[],
  inFlightIntents: readonly InFlightIntentSummary[],
  intentsFile: string,
  isolatedWorkspaceDir?: string,
): readonly HandoffArtifactPointer[] {
  const pointers: HandoffArtifactPointer[] = basePointers.map((item) => ({
    ...item,
  }));
  if (isolatedWorkspaceDir !== undefined) {
    pointers.push({
      kind: "worktree",
      label: "isolated_workspace_dir",
      ref: isolatedWorkspaceDir,
    });
  }
  if (inFlightIntents.length > 0) {
    pointers.push({
      kind: "intent_journal",
      label: "in-flight pending intents",
      ref: intentsFile,
    });
  }
  return pointers;
}

function buildWorkspaceResumeTarget(
  workspaceDir: string,
  workspaceState: WorkspaceGitState,
): HandoffResumeTarget {
  return {
    kind: "workspace",
    workspaceRef: workspaceDir,
    ...(workspaceState.branch !== null ? { branch: workspaceState.branch } : {}),
    headSha: workspaceState.headSha,
    hasUncommittedChanges: workspaceState.hasUncommittedChanges,
  };
}

function resolveResumeWorkspaceDir(
  input: SynthesizeHardTakeoverInput,
): string {
  if (input.resumeWorkspaceDir === undefined) {
    return input.workspaceDir;
  }
  if (!isNonEmptyString(input.resumeWorkspaceDir)) {
    throw new HandoffValidationError(
      "resumeWorkspaceDir must be a non-empty string",
    );
  }
  return input.resumeWorkspaceDir;
}

function resolveHardTakeoverResumeTarget(
  input: SynthesizeHardTakeoverInput,
  resumeWorkspaceDir: string,
  workspaceState: WorkspaceGitState,
): HandoffResumeTarget {
  const targetState =
    resumeWorkspaceDir === input.workspaceDir
      ? workspaceState
      : inspectWorkspaceGitState({
          workspaceDir: resumeWorkspaceDir,
          baseRef: input.baseRef,
          runGit: input.runGit,
        });
  return buildWorkspaceResumeTarget(resumeWorkspaceDir, targetState);
}

function resolveWriterIsolationEvidence(
  evidence: WriterIsolationEvidence,
  isolatedWorkspaceDir: string | undefined,
): WriterIsolationEvidence {
  if (
    isolatedWorkspaceDir === undefined ||
    evidence.isolatedWorkspaceDir !== undefined
  ) {
    return { ...evidence };
  }
  return { ...evidence, isolatedWorkspaceDir };
}

function normalizeHardTakeoverDefaults(input: SynthesizeHardTakeoverInput): {
  readonly fromTier: ModelTierLevel;
  readonly toTier: ModelTierLevel;
  readonly progressSummary: string;
  readonly basePointers: readonly HandoffArtifactPointer[];
  readonly nextSteps: readonly string[];
  readonly createdAt: string;
} {
  return {
    fromTier: input.fromTier !== undefined ? input.fromTier : "primary",
    toTier: input.toTier !== undefined ? input.toTier : "secondary",
    progressSummary:
      input.progressSummary !== undefined
        ? input.progressSummary
        : DEFAULT_HARD_TAKEOVER_SUMMARY,
    basePointers:
      input.artifactPointers !== undefined ? input.artifactPointers : [],
    nextSteps: input.nextSteps !== undefined ? [...input.nextSteps] : [],
    createdAt:
      input.createdAt !== undefined ? input.createdAt : input.store.now(),
  };
}

export function synthesizeHardTakeoverHandoff(
  input: SynthesizeHardTakeoverInput,
): HardTakeoverHandoffPackage {
  const defaults = normalizeHardTakeoverDefaults(input);
  validateHandoffCore({
    runId: input.runId,
    reason: input.reason,
    progressSummary: defaults.progressSummary,
    fromTier: defaults.fromTier,
    toTier: defaults.toTier,
    artifactPointers: defaults.basePointers,
  });
  if (!isNonEmptyString(input.writerIsolation.targetRef)) {
    throw new HandoffValidationError(
      "writerIsolation.targetRef must be a non-empty string",
    );
  }

  const resumeWorkspaceDir = resolveResumeWorkspaceDir(input);
  const isolatedWorkspaceDir =
    resumeWorkspaceDir !== input.workspaceDir ? input.workspaceDir : undefined;
  const workspaceState = inspectWorkspaceGitState({
    workspaceDir: input.workspaceDir,
    baseRef: input.baseRef,
    runGit: input.runGit,
  });
  const resumeTarget = resolveHardTakeoverResumeTarget(
    input,
    resumeWorkspaceDir,
    workspaceState,
  );
  const inFlightIntents = collectInFlightPendingIntents(input.store);
  const artifactPointers = buildHardTakeoverPointers(
    defaults.basePointers,
    inFlightIntents,
    input.store.paths.intentsFile,
    isolatedWorkspaceDir,
  );

  const draft: HardTakeoverHandoffPackage = {
    schemaVersion: 1,
    mode: "hard_takeover",
    pointerOnly: true,
    runId: input.runId,
    role: input.role,
    ...(input.ticketId !== undefined ? { ticketId: input.ticketId } : {}),
    fromTier: defaults.fromTier,
    toTier: defaults.toTier,
    reason: input.reason,
    progressSummary: defaults.progressSummary,
    nextSteps: defaults.nextSteps,
    artifactPointers,
    resumeTarget,
    workspaceState,
    inFlightIntents,
    previousWriterIsolated: true,
    writerIsolation: resolveWriterIsolationEvidence(
      input.writerIsolation,
      isolatedWorkspaceDir,
    ),
    createdAt: defaults.createdAt,
  };

  return redactHardTakeoverHandoff(draft);
}

export function formatHandoffPrompt(handoff: HandoffPackage): string {
  const safeHandoff = redactHandoffPackage(handoff);
  const ticketSegment = safeHandoff.ticketId
    ? ` | Ticket: ${safeHandoff.ticketId}`
    : "";
  const lines: string[] = [
    `# HANDOFF (mode=${safeHandoff.mode} role=${safeHandoff.role} tier=${safeHandoff.fromTier}->${safeHandoff.toTier})`,
    `Run: ${safeHandoff.runId}${ticketSegment}`,
    `Reason: ${safeHandoff.reason}`,
    `Progress: ${safeHandoff.progressSummary}`,
    `ResumeTarget: ${JSON.stringify(safeHandoff.resumeTarget)}`,
    `Artifacts: ${JSON.stringify(safeHandoff.artifactPointers)}`,
  ];

  if (safeHandoff.nextSteps.length > 0) {
    lines.push(`NextSteps: ${safeHandoff.nextSteps.join(" ; ")}`);
  }

  if (safeHandoff.mode === "hard_takeover") {
    lines.push(`WorkspaceGitState: ${JSON.stringify(safeHandoff.workspaceState)}`);
    lines.push(`InFlightIntents: ${JSON.stringify(safeHandoff.inFlightIntents)}`);
  }

  return redactSensitiveText(lines.join("\n"));
}

type PreparedFallback =
  | {
      readonly ok: true;
      readonly handoff: HandoffPackage;
      readonly workspaceDir: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

async function prepareFallbackHandoff(
  options: ExecuteSubagentTierFallbackOptions,
): Promise<PreparedFallback> {
  if (options.mode.track === "soft") {
    if (options.mode.dismissPrevious !== undefined) {
      await options.mode.dismissPrevious();
    }
    return {
      ok: true,
      handoff: redactSoftHandoff(options.mode.handoff),
      workspaceDir: options.workspaceDir,
    };
  }

  const isolation = await options.mode.isolateWriter();
  if (!isolation.isolated) {
    return { ok: false, reason: isolation.reason };
  }

  const effectiveWorkspaceDir =
    isolation.evidence.workspaceDir !== undefined
      ? isolation.evidence.workspaceDir
      : options.workspaceDir;
  const handoff = synthesizeHardTakeoverHandoff({
    store: options.store,
    runId: options.runId,
    role: options.role,
    ticketId: options.ticketId,
    workspaceDir: options.workspaceDir,
    ...(effectiveWorkspaceDir !== options.workspaceDir
      ? { resumeWorkspaceDir: effectiveWorkspaceDir }
      : {}),
    baseRef: options.baseRef,
    reason: options.mode.exhaustionReason,
    progressSummary: options.mode.progressSummary,
    nextSteps: options.mode.nextSteps,
    artifactPointers: options.mode.artifactPointers,
    writerIsolation: isolation.evidence,
    runGit: options.mode.runGit,
  });

  return { ok: true, handoff, workspaceDir: effectiveWorkspaceDir };
}

type FallbackFencePrecheck =
  | { readonly status: "ok" }
  | {
      readonly status: "run_not_running";
      readonly runStatus: Exclude<RunStatus, "running">;
      readonly checkpoint: RunCheckpoint;
    }
  | {
      readonly status: "budget_exceeded";
      readonly code: BudgetBlockCode;
      readonly message: string;
    };

type TierSwitchCommitResult =
  | {
      readonly status: "allowed";
      readonly checkpoint: RunCheckpoint;
      readonly codeFixRoundsPreserved: number;
    }
  | {
      readonly status: "run_not_running";
      readonly runStatus: Exclude<RunStatus, "running">;
      readonly checkpoint: RunCheckpoint;
    }
  | {
      readonly status: "budget_exceeded";
      readonly blockCode: BudgetBlockCode;
      readonly blockMessage: string;
      readonly checkpoint: RunCheckpoint;
    };

function buildRunNotRunningFailure(
  options: ExecuteSubagentTierFallbackOptions,
  runStatus: Exclude<RunStatus, "running">,
  checkpoint: RunCheckpoint,
): Extract<SubagentFallbackResult, { readonly status: "run_not_running" }> {
  return {
    ok: false,
    status: "run_not_running",
    runStatus,
    reason: `Cannot execute ${options.role} tier fallback while run "${options.runId}" is "${runStatus}"`,
    checkpoint,
  };
}

function evaluateFallbackPrecheck(
  current: RunCheckpoint,
  options: ExecuteSubagentTierFallbackOptions,
): FallbackFencePrecheck {
  if (current.status !== "running") {
    return {
      status: "run_not_running",
      runStatus: current.status,
      checkpoint: current,
    };
  }
  if (current.budget === undefined) {
    return { status: "ok" };
  }
  const check = canDispatchSubagent(current.budget, {
    ticketId: options.ticketId,
    nowMs: options.nowMs,
  });
  if (!check.allowed) {
    return {
      status: "budget_exceeded",
      code: check.code,
      message: check.message,
    };
  }
  return { status: "ok" };
}

function commitCheckpointMutation(
  store: CheckpointStore,
  checkpoint: RunCheckpoint,
): RunCheckpoint {
  writeJsonAtomic(
    store.paths.checkpointFile,
    checkpoint,
    store.atomicWriteOptions,
  );
  return checkpoint;
}

function evaluateAndCommitTierSwitch(
  current: RunCheckpoint,
  options: ExecuteSubagentTierFallbackOptions,
  reason: string,
): TierSwitchCommitResult {
  if (current.status !== "running") {
    return {
      status: "run_not_running",
      runStatus: current.status,
      checkpoint: current,
    };
  }
  if (current.budget === undefined) {
    return {
      status: "allowed",
      checkpoint: current,
      codeFixRoundsPreserved: 0,
    };
  }

  const nowIso = options.store.now();
  const spawnOutcome = recordSubagentSpawn(current.budget, {
    ticketId: options.ticketId,
    nowMs: options.nowMs,
    nowIso,
  });
  if (!spawnOutcome.allowed) {
    const committed = commitCheckpointMutation(options.store, {
      ...current,
      status: "paused",
      pauseReason: spawnOutcome.pauseReason,
      budget: spawnOutcome.state,
      updatedAt: nowIso,
    });
    return {
      status: "budget_exceeded",
      blockCode: spawnOutcome.code,
      blockMessage: spawnOutcome.message,
      checkpoint: committed,
    };
  }

  const switchedBudget = switchModelTier(spawnOutcome.state, {
    ticketId: options.ticketId,
    role: options.role,
    toTier: "secondary",
    reason,
    nowMs: options.nowMs,
    nowIso,
  });
  const committed = commitCheckpointMutation(options.store, {
    ...current,
    budget: switchedBudget,
    updatedAt: nowIso,
  });
  const ticketBudget = switchedBudget.tickets[options.ticketId];
  return {
    status: "allowed",
    checkpoint: committed,
    codeFixRoundsPreserved:
      ticketBudget !== undefined ? ticketBudget.codeFixRounds : 0,
  };
}

function recordTierSwitchInCheckpoint(
  options: ExecuteSubagentTierFallbackOptions,
  reason: string,
): TierSwitchCommitResult {
  return withLeaseLock(
    options.store,
    options.expectedEpoch,
    (current) => evaluateAndCommitTierSwitch(current, options, reason),
    `fallback-${options.role.toLowerCase()}`,
  );
}

function mapBlockedCommit(
  options: ExecuteSubagentTierFallbackOptions,
  commit: Exclude<TierSwitchCommitResult, { readonly status: "allowed" }>,
  handoff?: HandoffPackage,
): Extract<SubagentFallbackResult, { readonly ok: false }> {
  if (commit.status === "run_not_running") {
    return buildRunNotRunningFailure(
      options,
      commit.runStatus,
      commit.checkpoint,
    );
  }
  return {
    ok: false,
    status: "budget_exceeded",
    code: commit.blockCode,
    reason: commit.blockMessage,
    ...(handoff !== undefined ? { handoff } : {}),
    checkpoint: commit.checkpoint,
  };
}

function precheckFallbackGate(
  options: ExecuteSubagentTierFallbackOptions,
): Extract<SubagentFallbackResult, { readonly ok: false }> | undefined {
  const precheck = withLeaseLock(
    options.store,
    options.expectedEpoch,
    (current) => evaluateFallbackPrecheck(current, options),
    `fallback-precheck-${options.role.toLowerCase()}`,
  );
  if (precheck.status === "ok") {
    return undefined;
  }
  if (precheck.status === "run_not_running") {
    return buildRunNotRunningFailure(
      options,
      precheck.runStatus,
      precheck.checkpoint,
    );
  }
  const committed = recordTierSwitchInCheckpoint(options, precheck.message);
  return committed.status === "allowed"
    ? undefined
    : mapBlockedCommit(options, committed);
}

export async function executeSubagentTierFallback(
  options: ExecuteSubagentTierFallbackOptions,
): Promise<SubagentFallbackResult> {
  const precheckFailure = precheckFallbackGate(options);
  if (precheckFailure !== undefined) {
    return precheckFailure;
  }

  const prepared = await prepareFallbackHandoff(options);
  if (!prepared.ok) {
    return {
      ok: false,
      status: "writer_isolation_failed",
      reason: prepared.reason,
    };
  }

  const budgetUpdate = recordTierSwitchInCheckpoint(
    options,
    prepared.handoff.reason,
  );
  if (budgetUpdate.status !== "allowed") {
    return mapBlockedCommit(options, budgetUpdate, prepared.handoff);
  }

  const spawnSpec = buildRoleSpawnSpec({
    role: options.role,
    cli: options.secondaryTier.cli,
    model: options.secondaryTier.model,
    afkArgs: options.secondaryTier.afkArgs,
    reasoningBudget: options.secondaryTier.reasoningBudget,
    ...(options.parentAfkArgs !== undefined
      ? { parentAfkArgs: options.parentAfkArgs }
      : {}),
    ...(options.parentReasoningBudget !== undefined
      ? { parentReasoningBudget: options.parentReasoningBudget }
      : {}),
    cwd: prepared.workspaceDir,
    creatorPaneId: options.creatorPaneId,
    taskTag: {
      runId: options.runId,
      ticketId: options.ticketId,
      attempt: options.attempt,
      seat: options.seat,
    },
    baseEnv: options.baseEnv,
  });

  const dispatch = await dispatchSubagent({
    spec: spawnSpec,
    from: "Coordinator",
    subject: `Secondary Tier Handoff (${prepared.handoff.mode})`,
    prompt: formatHandoffPrompt(prepared.handoff),
    timeouts: options.timeouts,
    transport: options.transport,
  });

  if (!dispatch.ok) {
    return {
      ok: false,
      status: "secondary_dispatch_failed",
      handoff: prepared.handoff,
      checkpoint: budgetUpdate.checkpoint,
      dispatch,
      reason: dispatch.reason,
    };
  }

  return {
    ok: true,
    mode: prepared.handoff.mode,
    handoff: prepared.handoff,
    checkpoint: budgetUpdate.checkpoint,
    dispatch,
    workspaceDir: prepared.workspaceDir,
    codeFixRoundsPreserved: budgetUpdate.codeFixRoundsPreserved,
  };
}

export async function executeCoordinatorSoftHandoff(
  options: ExecuteCoordinatorSoftHandoffOptions,
): Promise<CoordinatorSoftHandoffResult> {
  if (!isNonEmptyString(options.nextHolderId)) {
    throw new HandoffValidationError("nextHolderId must be a non-empty string");
  }

  const handoff = createSoftHandoff({
    runId: options.store.paths.runId,
    role: "Coordinator",
    fromTier: "primary",
    toTier: "secondary",
    reason: options.reason,
    progressSummary: options.progressSummary,
    nextSteps: options.nextSteps,
    artifactPointers: [
      {
        kind: "checkpoint",
        label: "run checkpoint",
        ref: options.store.paths.checkpointFile,
      },
      ...options.artifactPointers,
    ],
    resumeTarget: {
      kind: "checkpoint",
      checkpointRef: options.store.paths.checkpointFile,
      leaseEpoch: options.expectedCurrentEpoch + 1,
    },
    createdAt: options.store.now(),
  });

  const checkpoint = bumpLeaseEpoch(options.store, {
    nextHolderId: options.nextHolderId,
    tier: "secondary",
    ...(options.nextPaneId !== undefined ? { paneId: options.nextPaneId } : {}),
    expectedCurrentEpoch: options.expectedCurrentEpoch,
  });

  const secondaryHandle = await options.spawnSecondaryCoordinator({
    leaseEpoch: checkpoint.leaseEpoch,
    handoff,
    checkpoint,
  });

  return {
    ok: true,
    handoff,
    checkpoint,
    secondaryHandle,
  };
}
