import { isNonEmptyString } from "../domain/guards.ts";
import type { RoleName } from "../domain/types.ts";
import {
  createSoftHandoff,
  type HandoffArtifactKind,
  type HandoffArtifactPointer,
  type HandoffPackage,
  type HandoffResumeTarget,
  synthesizeHardTakeoverHandoff,
} from "../resilience/handoff.ts";
import {
  type WriterIsolationEvidence,
  type WriterIsolationMethod,
} from "../resilience/isolation.ts";
import {
  type AgentHealthClassification,
  classifyAgentHealth,
  parseAgentHealthObservation,
} from "../resilience/health.ts";
import {
  type ModelTierLevel,
  openRunControlPlane,
} from "../state/checkpoint.ts";
import {
  type CliIo,
  type CliResult,
  expectArrayField,
  expectMappedEnum,
  expectNonEmptyStringField,
  expectPositiveIntField,
  expectRecord,
  expectStringItem,
  formatUnknownError,
  optionalBooleanField,
  optionalNonEmptyStringField,
  type ParsedFlags,
  readJsonArgFile,
  resolveStateRootFlag,
  TIER_LEVEL_MAP,
} from "./flags.ts";

const ROLE_NAME_MAP: ReadonlyMap<string, RoleName> = new Map([
  ["Coordinator", "Coordinator"],
  ["Researcher", "Researcher"],
  ["Implementer", "Implementer"],
  ["Reviewer", "Reviewer"],
  ["Verifier", "Verifier"],
]);

const ARTIFACT_KIND_MAP: ReadonlyMap<string, HandoffArtifactKind> = new Map([
  ["checkpoint", "checkpoint"],
  ["ledger", "ledger"],
  ["worktree", "worktree"],
  ["pr", "pr"],
  ["research_note", "research_note"],
  ["evidence", "evidence"],
  ["intent_journal", "intent_journal"],
]);

const WRITER_ISOLATION_MAP: ReadonlyMap<string, WriterIsolationMethod> =
  new Map([
    ["patmat_dismiss", "patmat_dismiss"],
    ["pane_close_fallback", "pane_close_fallback"],
    ["worktree_isolation_fallback", "worktree_isolation_fallback"],
  ]);

function parseArtifactPointerItem(
  item: unknown,
  label: string,
): HandoffArtifactPointer {
  const rec = expectRecord(item, label);
  return {
    kind: expectMappedEnum(rec, "kind", ARTIFACT_KIND_MAP, label),
    label: expectNonEmptyStringField(rec, "label", label),
    ref: expectNonEmptyStringField(rec, "ref", label),
  };
}

function parseResumeTargetField(raw: unknown): HandoffResumeTarget {
  const rec = expectRecord(raw, "resumeTarget");
  if (rec.kind === "checkpoint") {
    return {
      kind: "checkpoint",
      checkpointRef: expectNonEmptyStringField(
        rec,
        "checkpointRef",
        "resumeTarget",
      ),
      leaseEpoch: expectPositiveIntField(rec, "leaseEpoch", "resumeTarget"),
    };
  }
  if (rec.kind === "workspace") {
    const branch = optionalNonEmptyStringField(rec, "branch", "resumeTarget");
    const headSha =
      rec.headSha === null
        ? null
        : optionalNonEmptyStringField(rec, "headSha", "resumeTarget");
    const hasUncommittedChanges = optionalBooleanField(
      rec,
      "hasUncommittedChanges",
      "resumeTarget",
    );
    return {
      kind: "workspace",
      workspaceRef: expectNonEmptyStringField(
        rec,
        "workspaceRef",
        "resumeTarget",
      ),
      ...(branch !== undefined ? { branch } : {}),
      ...(headSha !== undefined ? { headSha } : {}),
      ...(hasUncommittedChanges !== undefined ? { hasUncommittedChanges } : {}),
    };
  }
  throw new Error(`Invalid resumeTarget.kind: "${String(rec.kind)}"`);
}

function parseWriterIsolationField(raw: unknown): WriterIsolationEvidence {
  const rec = expectRecord(raw, "writerIsolation");
  const workspaceDir = optionalNonEmptyStringField(
    rec,
    "workspaceDir",
    "writerIsolation",
  );
  const isolatedWorkspaceDir = optionalNonEmptyStringField(
    rec,
    "isolatedWorkspaceDir",
    "writerIsolation",
  );
  return {
    method: expectMappedEnum(
      rec,
      "method",
      WRITER_ISOLATION_MAP,
      "writerIsolation",
    ),
    targetRef: expectNonEmptyStringField(rec, "targetRef", "writerIsolation"),
    isolatedAt: expectNonEmptyStringField(rec, "isolatedAt", "writerIsolation"),
    ...(workspaceDir !== undefined ? { workspaceDir } : {}),
    ...(isolatedWorkspaceDir !== undefined ? { isolatedWorkspaceDir } : {}),
  };
}

function synthesizeSoftHandoffFromRecord(
  rec: Record<string, unknown>,
): HandoffPackage {
  const ticketId = optionalNonEmptyStringField(rec, "ticketId", "handoff");
  const createdAt = optionalNonEmptyStringField(rec, "createdAt", "handoff");
  return createSoftHandoff({
    runId: expectNonEmptyStringField(rec, "runId", "handoff"),
    role: expectMappedEnum(rec, "role", ROLE_NAME_MAP, "handoff"),
    ...(ticketId !== undefined ? { ticketId } : {}),
    fromTier: expectMappedEnum(rec, "fromTier", TIER_LEVEL_MAP, "handoff"),
    toTier: expectMappedEnum(rec, "toTier", TIER_LEVEL_MAP, "handoff"),
    reason: expectNonEmptyStringField(rec, "reason", "handoff"),
    progressSummary: expectNonEmptyStringField(
      rec,
      "progressSummary",
      "handoff",
    ),
    nextSteps: expectArrayField(rec, "nextSteps", expectStringItem, "handoff"),
    artifactPointers: expectArrayField(
      rec,
      "artifactPointers",
      parseArtifactPointerItem,
      "handoff",
    ),
    resumeTarget: parseResumeTargetField(rec.resumeTarget),
    ...(createdAt !== undefined ? { createdAt } : {}),
  });
}

function parseOptionalHardHandoffFields(rec: Record<string, unknown>): {
  readonly fromTier?: ModelTierLevel;
  readonly toTier?: ModelTierLevel;
  readonly nextSteps?: readonly string[];
  readonly artifactPointers?: readonly HandoffArtifactPointer[];
} {
  const fromTier =
    rec.fromTier !== undefined
      ? expectMappedEnum(rec, "fromTier", TIER_LEVEL_MAP, "handoff")
      : undefined;
  const toTier =
    rec.toTier !== undefined
      ? expectMappedEnum(rec, "toTier", TIER_LEVEL_MAP, "handoff")
      : undefined;
  const nextSteps =
    rec.nextSteps !== undefined
      ? expectArrayField(rec, "nextSteps", expectStringItem, "handoff")
      : undefined;
  const artifactPointers =
    rec.artifactPointers !== undefined
      ? expectArrayField(
          rec,
          "artifactPointers",
          parseArtifactPointerItem,
          "handoff",
        )
      : undefined;
  return {
    ...(fromTier !== undefined ? { fromTier } : {}),
    ...(toTier !== undefined ? { toTier } : {}),
    ...(nextSteps !== undefined ? { nextSteps } : {}),
    ...(artifactPointers !== undefined ? { artifactPointers } : {}),
  };
}

function resolveOptionalWorkspaceDirFlag(
  flags: ParsedFlags,
  flagName: string,
  rec: Record<string, unknown>,
  fieldName: string,
): string | undefined {
  const fromFlag = flags.values.get(flagName);
  if (fromFlag !== undefined) {
    if (!isNonEmptyString(fromFlag)) {
      throw new Error(`${flagName} must be a non-empty string`);
    }
    return fromFlag;
  }
  return optionalNonEmptyStringField(rec, fieldName, "handoff");
}

function synthesizeHardHandoffFromRecord(
  rec: Record<string, unknown>,
  flags: ParsedFlags,
  io: CliIo,
): HandoffPackage {
  const stateRoot = resolveStateRootFlag(flags, io);
  const workspaceDir = resolveOptionalWorkspaceDirFlag(
    flags,
    "--workspace-dir",
    rec,
    "workspaceDir",
  );
  if (!isNonEmptyString(stateRoot) || !isNonEmptyString(workspaceDir)) {
    throw new Error(
      "hard_takeover handoff requires --state-root <dir> (or LINEAR_MODE_STATE_DIR) and --workspace-dir <dir> (or payload.workspaceDir)",
    );
  }
  const resumeWorkspaceDir = resolveOptionalWorkspaceDirFlag(
    flags,
    "--resume-workspace-dir",
    rec,
    "resumeWorkspaceDir",
  );
  const runId = expectNonEmptyStringField(rec, "runId", "handoff");
  const controlPlane = openRunControlPlane({ runId, stateRoot });
  const optional = parseOptionalHardHandoffFields(rec);
  return synthesizeHardTakeoverHandoff({
    controlPlane,
    runId,
    role: expectMappedEnum(rec, "role", ROLE_NAME_MAP, "handoff"),
    ticketId: optionalNonEmptyStringField(rec, "ticketId", "handoff"),
    workspaceDir,
    ...(resumeWorkspaceDir !== undefined ? { resumeWorkspaceDir } : {}),
    baseRef: optionalNonEmptyStringField(rec, "baseRef", "handoff"),
    fromTier: optional.fromTier,
    toTier: optional.toTier,
    reason: expectNonEmptyStringField(rec, "reason", "handoff"),
    progressSummary: optionalNonEmptyStringField(
      rec,
      "progressSummary",
      "handoff",
    ),
    nextSteps: optional.nextSteps,
    artifactPointers: optional.artifactPointers,
    writerIsolation: parseWriterIsolationField(rec.writerIsolation),
    ...(io.liveCommandRunner !== undefined
      ? { runner: io.liveCommandRunner }
      : {}),
    createdAt: optionalNonEmptyStringField(rec, "createdAt", "handoff"),
  });
}

function handleHealthSynthesizeHandoff(
  raw: unknown,
  inputPath: string,
  flags: ParsedFlags,
  io: CliIo,
): CliResult {
  try {
    const rec = expectRecord(raw, "handoff");
    const mode = rec.mode !== undefined ? rec.mode : "hard_takeover";
    if (mode !== "soft" && mode !== "hard_takeover") {
      throw new Error(
        `Invalid handoff.mode "${String(mode)}": expected "soft" or "hard_takeover"`,
      );
    }
    const handoff =
      mode === "soft"
        ? synthesizeSoftHandoffFromRecord(rec)
        : synthesizeHardHandoffFromRecord(rec, flags, io);
    io.stdout(`${JSON.stringify(handoff, null, 2)}\n`);
    return { exitCode: 0, command: "health" };
  } catch (error) {
    io.stderr(
      `Failed to synthesize Handoff from "${inputPath}": ${formatUnknownError(error)}\n`,
    );
    return { exitCode: 1, command: "health" };
  }
}

function formatHealthOutput(
  classification: AgentHealthClassification,
  asJson: boolean,
): string {
  if (asJson) {
    return JSON.stringify(classification, null, 2);
  }
  if (classification.status === "healthy") {
    return `Agent health: healthy (cli=${classification.cli}, state=${classification.state})`;
  }
  if (classification.status === "soft_warning") {
    return `Agent health: soft_warning (${classification.kind}): ${classification.reason}`;
  }
  return `Agent health: hard_exhausted (${classification.reason}): ${classification.message}`;
}

export function handleHealth(flags: ParsedFlags, io: CliIo): CliResult {
  const inputPath = flags.values.get("--input");
  if (!isNonEmptyString(inputPath)) {
    io.stderr("health requires --input <json>\n");
    return { exitCode: 1, command: "health" };
  }
  const loaded = readJsonArgFile(inputPath, io);
  if (!loaded.ok) {
    io.stderr(`${loaded.error}\n`);
    return { exitCode: 1, command: "health" };
  }
  if (flags.booleans.has("--synthesize-handoff")) {
    return handleHealthSynthesizeHandoff(loaded.data, inputPath, flags, io);
  }
  try {
    const observation = parseAgentHealthObservation(loaded.data);
    const classification = classifyAgentHealth(observation);
    io.stdout(
      `${formatHealthOutput(classification, flags.booleans.has("--json"))}\n`,
    );
    return {
      exitCode: classification.status === "hard_exhausted" ? 1 : 0,
      command: "health",
    };
  } catch (error) {
    io.stderr(
      `Invalid health input in "${inputPath}": ${formatUnknownError(error)}\n`,
    );
    return { exitCode: 1, command: "health" };
  }
}
