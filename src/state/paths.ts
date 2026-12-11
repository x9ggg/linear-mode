import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  isNonEmptyString,
  isPlainRecord,
  isPositiveInteger,
  parseJsonSafe,
} from "../domain/guards.ts";
import type { RoleName } from "../domain/types.ts";

const SAFE_RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ARTIFACT_SEGMENT_UNSAFE_PATTERN = /[^A-Za-z0-9._-]+/g;
const TARGET_ARTIFACT_PATH_LINE_PATTERN = /^Target artifact path:[ \t]*(.+)$/m;

export type StatePathErrorCode =
  | "invalid_run_id"
  | "invalid_state_root"
  | "state_inside_worktree"
  | "invalid_artifact_target";

export class StatePathError extends Error {
  readonly code: StatePathErrorCode;

  constructor(code: StatePathErrorCode, message: string) {
    super(message);
    this.name = "StatePathError";
    this.code = code;
  }
}

export interface ResolveStatePathsOptions {
  readonly runId: string;
  readonly stateRoot?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly worktreePaths?: readonly string[];
}

export interface RunStatePaths {
  readonly runId: string;
  readonly stateRoot: string;
  readonly runDir: string;
  readonly checkpointFile: string;
  readonly lockFile: string;
  readonly intentsFile: string;
  readonly ledgerDir: string;
  readonly ledgerFile: string;
  readonly evidenceDir: string;
  readonly dispatchEvidenceDir: string;
  readonly playbookRoutesFile: string;
  readonly auditDigestFile: string;
}

function validateRunId(runId: string): string {
  if (!SAFE_RUN_ID_PATTERN.test(runId) || runId.includes("..")) {
    throw new StatePathError(
      "invalid_run_id",
      `Invalid runId "${runId}": must match ${SAFE_RUN_ID_PATTERN.source} without ".."`,
    );
  }
  return runId;
}

function resolveStateRoot(options: ResolveStatePathsOptions): string {
  const { stateRoot, env = process.env, homeDir = homedir() } = options;
  if (stateRoot !== undefined) {
    const trimmed = stateRoot.trim();
    if (trimmed === "") {
      throw new StatePathError(
        "invalid_state_root",
        "stateRoot must be a non-empty path",
      );
    }
    return resolve(trimmed);
  }

  const fromEnv = env.LINEAR_MODE_STATE_DIR?.trim();
  if (fromEnv) {
    return resolve(fromEnv);
  }

  return resolve(join(homeDir, ".linear-mode", "state"));
}

function resolveRealPathPrefix(inputPath: string): string {
  let current = resolve(inputPath);
  const missingSegments: string[] = [];
  while (!existsSync(current)) {
    missingSegments.push(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...missingSegments.reverse());
}

function isSameOrSubpath(candidate: string, ancestor: string): boolean {
  const rel = relative(ancestor, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`));
}

function findGitWorktreeAncestor(startDir: string): string | undefined {
  let current = resolve(startDir);
  while (true) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

export function assertOutsideWorktrees(
  targetPath: string,
  worktreePaths: readonly string[] = [],
): void {
  const canonicalTarget = resolveRealPathPrefix(targetPath);

  for (const worktreePath of worktreePaths) {
    const canonicalWorktree = resolveRealPathPrefix(worktreePath);
    if (isSameOrSubpath(canonicalTarget, canonicalWorktree)) {
      throw new StatePathError(
        "state_inside_worktree",
        `Persistent state path "${targetPath}" must be outside worktree "${worktreePath}"`,
      );
    }
  }

  const gitAncestor = findGitWorktreeAncestor(canonicalTarget);
  if (gitAncestor !== undefined) {
    throw new StatePathError(
      "state_inside_worktree",
      `Persistent state path "${targetPath}" must be outside git worktree "${gitAncestor}"`,
    );
  }
}

export function resolveRunStatePaths(
  options: ResolveStatePathsOptions,
): RunStatePaths {
  const runId = validateRunId(options.runId);
  const stateRoot = resolveStateRoot(options);
  const runDir = resolve(stateRoot, "runs", runId);

  assertOutsideWorktrees(runDir, options.worktreePaths);

  const ledgerDir = join(runDir, "ledger");
  const evidenceDir = join(runDir, "evidence");
  return {
    runId,
    stateRoot,
    runDir,
    checkpointFile: join(runDir, "checkpoint.json"),
    lockFile: join(runDir, "checkpoint.lock"),
    intentsFile: join(runDir, "pending-intents.json"),
    ledgerDir,
    ledgerFile: join(ledgerDir, "run-ledger.json"),
    evidenceDir,
    dispatchEvidenceDir: join(evidenceDir, "dispatch"),
    playbookRoutesFile: join(runDir, "playbook-routes.json"),
    auditDigestFile: join(runDir, "audit-digest.json"),
  };
}

export interface PrepareDispatchArtifactPathInput {
  readonly ticketId: string;
  readonly role: Exclude<RoleName, "Reviewer">;
  readonly seatId: string;
  readonly attempt: number;
  readonly suffix?: string;
  readonly worktreePaths?: readonly string[];
}

function sanitizeArtifactSegment(value: string): string {
  return value.trim().replace(ARTIFACT_SEGMENT_UNSAFE_PATTERN, "_");
}

function requireArtifactSegment(value: string, fieldName: string): string {
  if (!isNonEmptyString(value)) {
    throw new StatePathError(
      "invalid_artifact_target",
      `${fieldName} must be a non-empty string`,
    );
  }
  return sanitizeArtifactSegment(value);
}

export function prepareDispatchArtifactPath(
  paths: Pick<RunStatePaths, "dispatchEvidenceDir">,
  input: PrepareDispatchArtifactPathInput,
): string {
  if (!isNonEmptyString(paths.dispatchEvidenceDir)) {
    throw new StatePathError(
      "invalid_artifact_target",
      "dispatchEvidenceDir must be a non-empty path",
    );
  }
  if (!isPositiveInteger(input.attempt)) {
    throw new StatePathError(
      "invalid_artifact_target",
      `Invalid dispatch artifact attempt "${String(input.attempt)}": must be a positive integer`,
    );
  }
  const ticketSegment = requireArtifactSegment(input.ticketId, "ticketId");
  const seatSegment = requireArtifactSegment(input.seatId, "seatId");
  const suffixTag = isNonEmptyString(input.suffix)
    ? `-${sanitizeArtifactSegment(input.suffix)}`
    : "";
  const evidenceDir = resolve(paths.dispatchEvidenceDir.trim());
  assertOutsideWorktrees(evidenceDir, input.worktreePaths);
  mkdirSync(evidenceDir, { recursive: true });
  return join(
    evidenceDir,
    `${ticketSegment}-${input.role.toLowerCase()}-${seatSegment}${suffixTag}-a${input.attempt}.json`,
  );
}

function extractPromptJsonCandidate(promptBody: string): string {
  const trimmed = promptBody.trim();
  if (trimmed.startsWith("{")) {
    return trimmed;
  }
  const nlIdx = trimmed.indexOf("\n");
  return nlIdx !== -1 ? trimmed.slice(nlIdx + 1).trim() : "";
}

function parseTargetArtifactPathFromJson(candidate: string): string | undefined {
  if (!candidate.startsWith("{")) {
    return undefined;
  }
  const parsed = parseJsonSafe(candidate);
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    return undefined;
  }
  const raw = parsed.value.targetArtifactPath;
  return isNonEmptyString(raw) ? raw.trim() : undefined;
}

export function extractTargetArtifactPathFromPrompt(
  promptBody: string,
): string | undefined {
  const fromJson = parseTargetArtifactPathFromJson(
    extractPromptJsonCandidate(promptBody),
  );
  if (fromJson !== undefined) {
    return fromJson;
  }
  const rawLine = TARGET_ARTIFACT_PATH_LINE_PATTERN.exec(promptBody)?.[1];
  return isNonEmptyString(rawLine) ? rawLine.trim() : undefined;
}

export function ensureRunStateDirs(paths: RunStatePaths): void {
  mkdirSync(paths.runDir, { recursive: true });
  mkdirSync(paths.ledgerDir, { recursive: true });
  mkdirSync(paths.evidenceDir, { recursive: true });
  mkdirSync(paths.dispatchEvidenceDir, { recursive: true });
}
