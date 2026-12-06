import {
  type GitHelperOptions,
  gitMergeBase,
  gitRevParse,
  gitStatusPorcelainZ,
  type LiveCommandRunner,
} from "../adapters/live/runner.ts";
import { isNonEmptyString, isPositiveInteger } from "../domain/guards.ts";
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
} from "../dispatch/herdr-patmat.ts";
import type {
  AgentHandle,
  HerdrPatmatTransport,
  ReclaimResult,
} from "../transport/types.ts";
import { redactJsonValue } from "../ledger/redaction.ts";
import type { BudgetBlockCode } from "../state/budget.ts";
import type {
  ModelTierLevel,
  RunCheckpoint,
  RunControlPlane,
  RunStatus,
} from "../state/checkpoint.ts";
import type { ExternalWriteKind, IntentPrecondition } from "../state/intents.ts";
import {
  isolateOrphanedWriter,
  type OrphanedWriterTarget,
  type WorktreeIsolationFallback,
  type WriterIsolationEvidence,
  type WriterIsolationResult,
} from "./isolation.ts";

const MAX_SUMMARY_LENGTH = 2000;
const DEFAULT_HARD_TAKEOVER_SUMMARY =
  "Hard takeover Handoff synthesized from workspace state and intent journal";
const DEFAULT_COORDINATOR_TAKEOVER_SUMMARY =
  "Hard takeover Handoff synthesized from checkpoint, intent journal, and orphan isolation";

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
  readonly runner?: LiveCommandRunner | undefined;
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

export type WorkspaceHardTakeoverHandoffPackage = HandoffPackageBase & {
  readonly mode: "hard_takeover";
  readonly takeoverScope: "workspace";
  readonly workspaceState: WorkspaceGitState;
  readonly inFlightIntents: readonly InFlightIntentSummary[];
  readonly previousWriterIsolated: true;
  readonly writerIsolation: WriterIsolationEvidence;
};

export type CoordinatorHardTakeoverHandoffPackage = HandoffPackageBase & {
  readonly mode: "hard_takeover";
  readonly takeoverScope: "coordinator";
  readonly role: "Coordinator";
  readonly fromTier: "primary";
  readonly toTier: "secondary";
  readonly previousLeaseEpoch: number;
  readonly leaseEpoch: number;
  readonly checkpointRef: string;
  readonly intentJournalRef: string;
  readonly inFlightIntents: readonly InFlightIntentSummary[];
  readonly reclaimedSubagents: readonly WriterIsolationResult[];
};

export type HardTakeoverHandoffPackage =
  | WorkspaceHardTakeoverHandoffPackage
  | CoordinatorHardTakeoverHandoffPackage;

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
  readonly controlPlane: RunControlPlane;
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
  readonly runner?: LiveCommandRunner | undefined;
  readonly createdAt?: string | undefined;
}

export interface SynthesizeCoordinatorTakeoverInput {
  readonly controlPlane: RunControlPlane;
  readonly previousLeaseEpoch: number;
  readonly leaseEpoch: number;
  readonly reason: string;
  readonly reclaimedSubagents: readonly WriterIsolationResult[];
  readonly progressSummary?: string | undefined;
  readonly nextSteps?: readonly string[] | undefined;
  readonly artifactPointers?: readonly HandoffArtifactPointer[] | undefined;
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
      readonly isolateAndAllocateWorktree?: WorktreeIsolationFallback | undefined;
      readonly runner?: LiveCommandRunner | undefined;
    };

export interface ExecuteSubagentTierFallbackOptions {
  readonly controlPlane: RunControlPlane;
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
  readonly orphanedWriter?: {
    readonly fullName?: string | undefined;
    readonly paneId?: string | undefined;
    readonly priorReclaim?: ReclaimResult | undefined;
  } | undefined;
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
  readonly controlPlane: RunControlPlane;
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
  }) => Promise<AgentHandle> | AgentHandle;
}

export interface CoordinatorSoftHandoffResult {
  readonly ok: true;
  readonly handoff: SoftHandoffPackage;
  readonly checkpoint: RunCheckpoint;
  readonly secondaryHandle: AgentHandle;
}

function resolveBaseSha(
  cwd: string,
  headSha: string | null,
  baseRef: string | null,
  gitOpts: GitHelperOptions,
): string | null {
  if (baseRef === null) {
    return null;
  }
  if (headSha !== null) {
    const mergeBase = gitMergeBase(cwd, "HEAD", baseRef, gitOpts);
    if (mergeBase.ok) {
      return mergeBase.value;
    }
  }
  const revParse = gitRevParse(cwd, [baseRef], gitOpts);
  return revParse.ok ? revParse.value : null;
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

function readWorkspaceGitStatuses(
  cwd: string,
  gitOpts: GitHelperOptions,
): { readonly fullStdout: string; readonly normalStdout: string } {
  const fullStatus = gitStatusPorcelainZ(cwd, {
    ...gitOpts,
    untrackedMode: "all",
  });
  if (!fullStatus.ok) {
    throw new Error(`git status failed: ${fullStatus.error}`);
  }
  const normalStatus = gitStatusPorcelainZ(cwd, {
    ...gitOpts,
    untrackedMode: "normal",
  });
  if (!normalStatus.ok) {
    throw new Error(`git status failed: ${normalStatus.error}`);
  }
  return { fullStdout: fullStatus.stdout, normalStdout: normalStatus.stdout };
}

export function inspectWorkspaceGitState(
  options: InspectWorkspaceGitStateOptions,
): WorkspaceGitState {
  if (!isNonEmptyString(options.workspaceDir)) {
    throw new HandoffValidationError("workspaceDir must be a non-empty string");
  }
  const gitOpts: GitHelperOptions =
    options.runner !== undefined ? { runner: options.runner } : {};
  const cwd = options.workspaceDir;
  const headRes = gitRevParse(cwd, ["HEAD"], gitOpts);
  const headSha = headRes.ok ? headRes.value : null;
  const branchRes = gitRevParse(cwd, ["--abbrev-ref", "HEAD"], gitOpts);
  const branch = branchRes.ok ? branchRes.value : null;
  const baseRef = isNonEmptyString(options.baseRef)
    ? options.baseRef.trim()
    : null;
  const baseSha = resolveBaseSha(cwd, headSha, baseRef, gitOpts);
  const { fullStdout, normalStdout } = readWorkspaceGitStatuses(cwd, gitOpts);
  const { stagedFiles, unstagedFiles, untrackedFiles } =
    parsePorcelainStatusZ(fullStdout);
  const untrackedDirectories = parseUntrackedDirectoriesZ(normalStdout);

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
  return redactJsonValue(draft);
}

function collectInFlightPendingIntents(
  controlPlane: RunControlPlane,
): readonly InFlightIntentSummary[] {
  const journal = controlPlane.inspect.intents();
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
          runner: input.runner,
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
      input.createdAt !== undefined
        ? input.createdAt
        : input.controlPlane.inspect.now(),
  };
}

export function synthesizeHardTakeoverHandoff(
  input: SynthesizeHardTakeoverInput,
): WorkspaceHardTakeoverHandoffPackage {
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
    runner: input.runner,
  });
  const resumeTarget = resolveHardTakeoverResumeTarget(
    input,
    resumeWorkspaceDir,
    workspaceState,
  );
  const inFlightIntents = collectInFlightPendingIntents(input.controlPlane);
  const artifactPointers = buildHardTakeoverPointers(
    defaults.basePointers,
    inFlightIntents,
    input.controlPlane.inspect.paths.intentsFile,
    isolatedWorkspaceDir,
  );

  const draft: WorkspaceHardTakeoverHandoffPackage = {
    schemaVersion: 1,
    mode: "hard_takeover",
    takeoverScope: "workspace",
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

  return redactJsonValue(draft);
}

function buildCoordinatorTakeoverPointers(
  checkpointFile: string,
  intentsFile: string,
  inFlightIntents: readonly InFlightIntentSummary[],
  callerPointers: readonly HandoffArtifactPointer[],
): readonly HandoffArtifactPointer[] {
  const base: readonly HandoffArtifactPointer[] = [
    {
      kind: "checkpoint",
      label: "run checkpoint",
      ref: checkpointFile,
    },
  ];
  return buildHardTakeoverPointers(
    [...base, ...callerPointers],
    inFlightIntents,
    intentsFile,
  );
}

export function synthesizeCoordinatorTakeoverHandoff(
  input: SynthesizeCoordinatorTakeoverInput,
): CoordinatorHardTakeoverHandoffPackage {
  if (
    !isPositiveInteger(input.previousLeaseEpoch) ||
    !isPositiveInteger(input.leaseEpoch) ||
    input.leaseEpoch <= input.previousLeaseEpoch
  ) {
    throw new HandoffValidationError(
      "Coordinator takeover requires positive safe integer leaseEpoch > previousLeaseEpoch",
    );
  }
  const { paths } = input.controlPlane.inspect;
  const progressSummary =
    input.progressSummary ?? DEFAULT_COORDINATOR_TAKEOVER_SUMMARY;
  const callerPointers = input.artifactPointers ?? [];
  validateHandoffCore({
    runId: paths.runId,
    reason: input.reason,
    progressSummary,
    fromTier: "primary",
    toTier: "secondary",
    artifactPointers: callerPointers,
  });

  const inFlightIntents = collectInFlightPendingIntents(input.controlPlane);
  const draft: CoordinatorHardTakeoverHandoffPackage = {
    schemaVersion: 1,
    mode: "hard_takeover",
    takeoverScope: "coordinator",
    pointerOnly: true,
    runId: paths.runId,
    role: "Coordinator",
    fromTier: "primary",
    toTier: "secondary",
    previousLeaseEpoch: input.previousLeaseEpoch,
    leaseEpoch: input.leaseEpoch,
    reason: input.reason,
    progressSummary,
    nextSteps: input.nextSteps !== undefined ? [...input.nextSteps] : [],
    checkpointRef: paths.checkpointFile,
    intentJournalRef: paths.intentsFile,
    artifactPointers: buildCoordinatorTakeoverPointers(
      paths.checkpointFile,
      paths.intentsFile,
      inFlightIntents,
      callerPointers,
    ),
    resumeTarget: {
      kind: "checkpoint",
      checkpointRef: paths.checkpointFile,
      leaseEpoch: input.leaseEpoch,
    },
    inFlightIntents,
    reclaimedSubagents: [...input.reclaimedSubagents],
    createdAt: input.createdAt ?? input.controlPlane.inspect.now(),
  };

  return redactJsonValue(draft);
}

function appendHardTakeoverPromptLines(
  handoff: HardTakeoverHandoffPackage,
  lines: string[],
): void {
  if (handoff.takeoverScope === "workspace") {
    lines.push(`WorkspaceGitState: ${JSON.stringify(handoff.workspaceState)}`);
    lines.push(`WriterIsolation: ${JSON.stringify(handoff.writerIsolation)}`);
    lines.push(`InFlightIntents: ${JSON.stringify(handoff.inFlightIntents)}`);
    return;
  }
  lines.push(
    `LeaseEpoch: ${handoff.previousLeaseEpoch}->${handoff.leaseEpoch}`,
  );
  lines.push(`CheckpointRef: ${handoff.checkpointRef}`);
  lines.push(`IntentJournalRef: ${handoff.intentJournalRef}`);
  lines.push(
    `ReclaimedSubagents: ${JSON.stringify(handoff.reclaimedSubagents)}`,
  );
  lines.push(`InFlightIntents: ${JSON.stringify(handoff.inFlightIntents)}`);
}

export function formatHandoffPrompt(handoff: HandoffPackage): string {
  const safeHandoff = redactJsonValue(handoff);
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
    appendHardTakeoverPromptLines(safeHandoff, lines);
  }

  return lines.join("\n");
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

function buildFallbackTarget(
  options: ExecuteSubagentTierFallbackOptions,
): OrphanedWriterTarget {
  const orphaned = options.orphanedWriter;
  const fullName =
    orphaned?.fullName !== undefined
      ? orphaned.fullName
      : `${options.runId}:${options.ticketId}:${options.seat}:a${Math.max(1, options.attempt - 1)}`;
  return {
    fullName,
    ...(orphaned?.paneId !== undefined ? { paneId: orphaned.paneId } : {}),
    workspaceDir: options.workspaceDir,
    ticketId: options.ticketId,
  };
}

async function prepareFallbackHandoff(
  options: ExecuteSubagentTierFallbackOptions,
): Promise<PreparedFallback> {
  if (options.mode.track === "soft") {
    if (options.mode.dismissPrevious !== undefined) {
      await options.mode.dismissPrevious();
    }
    return {
      ok: true,
      handoff: redactJsonValue(options.mode.handoff),
      workspaceDir: options.workspaceDir,
    };
  }

  const isolation = await isolateOrphanedWriter({
    target: buildFallbackTarget(options),
    callerPaneId: options.creatorPaneId,
    reclaimPort: options.transport,
    isolateAndAllocateWorktree: options.mode.isolateAndAllocateWorktree,
    priorReclaim: options.orphanedWriter?.priorReclaim,
    now: options.controlPlane.inspect.now,
  });
  if (!isolation.isolated) {
    return { ok: false, reason: isolation.reason };
  }

  const effectiveWorkspaceDir = isolation.workspaceDir;
  const handoff = synthesizeHardTakeoverHandoff({
    controlPlane: options.controlPlane,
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
    runner: options.mode.runner,
  });

  return { ok: true, handoff, workspaceDir: effectiveWorkspaceDir };
}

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

function recordTierSwitchInCheckpoint(
  options: ExecuteSubagentTierFallbackOptions,
  reason: string,
  handoff?: HandoffPackage,
):
  | {
      readonly ok: true;
      readonly checkpoint: RunCheckpoint;
      readonly codeFixRoundsPreserved: number;
    }
  | {
      readonly ok: false;
      readonly failure: Extract<SubagentFallbackResult, { readonly ok: false }>;
    } {
  const result = options.controlPlane
    .lease(options.expectedEpoch, `fallback-${options.role.toLowerCase()}`)
    .switchModelTier({
      ticketId: options.ticketId,
      role: options.role,
      toTier: "secondary",
      reason,
      reserveSpawn: true,
      nowMs: options.nowMs,
    });
  if (!result.active) {
    return {
      ok: false,
      failure: buildRunNotRunningFailure(
        options,
        result.status,
        result.checkpoint,
      ),
    };
  }
  if (!result.allowed) {
    return {
      ok: false,
      failure: {
        ok: false,
        status: "budget_exceeded",
        code: result.code,
        reason: result.message,
        ...(handoff !== undefined ? { handoff } : {}),
        checkpoint: result.checkpoint,
      },
    };
  }
  return {
    ok: true,
    checkpoint: result.checkpoint,
    codeFixRoundsPreserved: result.codeFixRoundsPreserved,
  };
}

function precheckFallbackGate(
  options: ExecuteSubagentTierFallbackOptions,
): Extract<SubagentFallbackResult, { readonly ok: false }> | undefined {
  const precheck = options.controlPlane
    .lease(
      options.expectedEpoch,
      `fallback-precheck-${options.role.toLowerCase()}`,
    )
    .reserveSpawn(options.ticketId, { mode: "precheck", nowMs: options.nowMs });
  if (!precheck.active) {
    return buildRunNotRunningFailure(
      options,
      precheck.status,
      precheck.checkpoint,
    );
  }
  if (precheck.allowed) {
    return undefined;
  }
  const committed = recordTierSwitchInCheckpoint(options, precheck.message);
  return committed.ok ? undefined : committed.failure;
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
    prepared.handoff,
  );
  if (!budgetUpdate.ok) {
    return budgetUpdate.failure;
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

  const { paths } = options.controlPlane.inspect;
  const handoff = createSoftHandoff({
    runId: paths.runId,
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
        ref: paths.checkpointFile,
      },
      ...options.artifactPointers,
    ],
    resumeTarget: {
      kind: "checkpoint",
      checkpointRef: paths.checkpointFile,
      leaseEpoch: options.expectedCurrentEpoch + 1,
    },
    createdAt: options.controlPlane.inspect.now(),
  });

  const checkpoint = options.controlPlane.lifecycle.bumpLeaseEpoch({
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
