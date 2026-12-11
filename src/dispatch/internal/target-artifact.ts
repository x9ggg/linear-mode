import { createHash } from "node:crypto";
import { readFileSync, type Stats, statSync } from "node:fs";
import { isNonEmptyString } from "../../domain/guards.ts";

type TargetArtifactBaseline =
  | { readonly existed: false }
  | {
      readonly existed: true;
      readonly mtimeMs: number;
      readonly size: number;
      readonly ino: number;
      readonly contentSha256: string;
    };

export interface TargetArtifactGate {
  readonly path: string;
  readonly baseline: TargetArtifactBaseline;
}

export type CompletionReadinessOutcome =
  | { readonly ready: false }
  | { readonly ready: true; readonly replyBody: string };

export type TargetArtifactGateCaptureResult =
  | { readonly ok: true; readonly gate: TargetArtifactGate | undefined }
  | { readonly ok: false; readonly reason: string };

export type TargetArtifactEvaluationResult =
  | { readonly ok: true; readonly outcome: CompletionReadinessOutcome }
  | { readonly ok: false; readonly reason: string };

export function formatDispatchError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingPathError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

function hashBufferSha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function statPathOrMissing(filePath: string): Stats | undefined {
  try {
    return statSync(filePath);
  } catch (error) {
    if (isMissingPathError(error)) {
      return undefined;
    }
    throw error;
  }
}

function readFileBufferOrMissing(filePath: string): Buffer | undefined {
  try {
    return readFileSync(filePath);
  } catch (error) {
    if (isMissingPathError(error)) {
      return undefined;
    }
    throw error;
  }
}

function isNonEmptyFileStats(stats: Stats | undefined): stats is Stats {
  return stats !== undefined && stats.isFile() && stats.size > 0;
}

function captureTargetArtifactGate(
  artifactPath: string | undefined,
): TargetArtifactGate | undefined {
  if (!isNonEmptyString(artifactPath)) {
    return undefined;
  }
  const trimmedPath = artifactPath.trim();
  const stats = statPathOrMissing(trimmedPath);
  const raw =
    stats !== undefined && stats.isFile()
      ? readFileBufferOrMissing(trimmedPath)
      : undefined;
  if (stats === undefined || raw === undefined) {
    return { path: trimmedPath, baseline: { existed: false } };
  }
  return {
    path: trimmedPath,
    baseline: {
      existed: true,
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      ino: stats.ino,
      contentSha256: hashBufferSha256(raw),
    },
  };
}

export function tryCaptureTargetArtifactGate(
  artifactPath: string | undefined,
  actorLabel: string,
): TargetArtifactGateCaptureResult {
  try {
    return { ok: true, gate: captureTargetArtifactGate(artifactPath) };
  } catch (error) {
    return {
      ok: false,
      reason: `${actorLabel} failed reading target artifact baseline: ${formatDispatchError(error)}`,
    };
  }
}

function hasArtifactChangedSinceBaseline(
  raw: Buffer,
  stats: Stats,
  baseline: TargetArtifactBaseline,
): boolean {
  if (!baseline.existed) {
    return true;
  }
  if (
    stats.mtimeMs !== baseline.mtimeMs ||
    stats.ino !== baseline.ino ||
    stats.size !== baseline.size
  ) {
    return true;
  }
  return hashBufferSha256(raw) !== baseline.contentSha256;
}

export function tryReadReadyTargetArtifact(
  gate: TargetArtifactGate,
): CompletionReadinessOutcome {
  const stats = statPathOrMissing(gate.path);
  if (!isNonEmptyFileStats(stats)) {
    return { ready: false };
  }
  const raw = readFileBufferOrMissing(gate.path);
  if (
    raw === undefined ||
    !hasArtifactChangedSinceBaseline(raw, stats, gate.baseline)
  ) {
    return { ready: false };
  }
  const replyBody = raw.toString("utf8").trim();
  return replyBody !== "" ? { ready: true, replyBody } : { ready: false };
}

export function tryEvaluateTargetArtifactGate(
  gate: TargetArtifactGate | undefined,
  actorLabel: string,
): TargetArtifactEvaluationResult {
  if (gate === undefined) {
    return { ok: true, outcome: { ready: false } };
  }
  try {
    return { ok: true, outcome: tryReadReadyTargetArtifact(gate) };
  } catch (error) {
    return {
      ok: false,
      reason: `${actorLabel} failed reading target artifact: ${formatDispatchError(error)}`,
    };
  }
}
