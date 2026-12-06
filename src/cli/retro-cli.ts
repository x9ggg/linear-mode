import { createGhRemoteAdapter } from "../adapters/live/gh-remote.ts";
import type { MergedPrSummary } from "../audit/digest.ts";
import type { RemotePrMergeStatus } from "../gate/merge-gate.ts";
import {
  formatRetroContextMarkdown,
  loadRetroContext,
  type LoadRetroContextInput,
  type LoadRetroContextResult,
  type RetroContext,
  type RetroRemoteEvidenceEntry,
} from "../retro/retro.ts";
import {
  type CliIo,
  type CliResult,
  expectNonEmptyStringField,
  expectPositiveIntField,
  expectRecord,
  formatUnknownError,
  type ParsedFlags,
  readJsonArgFile,
  resolveCwd,
  resolveEnv,
  resolveStateRootFlag,
} from "./flags.ts";

function parseRemotePrEvidenceItem(
  item: unknown,
  label: string,
): RetroRemoteEvidenceEntry {
  const rec = expectRecord(item, label);
  const prNumber =
    rec.prNumber !== undefined
      ? expectPositiveIntField(rec, "prNumber", label)
      : undefined;
  return {
    ...(prNumber !== undefined ? { prNumber } : {}),
    ref: expectNonEmptyStringField(rec, "ref", label),
    summary: expectNonEmptyStringField(rec, "summary", label),
  };
}

function loadRemotePrEvidenceFile(
  filePath: string | undefined,
  io: CliIo,
):
  | { readonly ok: true; readonly entries?: readonly RetroRemoteEvidenceEntry[] }
  | { readonly ok: false; readonly error: string } {
  if (filePath === undefined) {
    return { ok: true };
  }
  const loaded = readJsonArgFile(filePath, io);
  if (!loaded.ok) {
    return loaded;
  }
  if (!Array.isArray(loaded.data)) {
    return {
      ok: false,
      error: `Invalid remote PR evidence in "${filePath}": expected a JSON array`,
    };
  }
  try {
    const entries = loaded.data.map((item, idx) =>
      parseRemotePrEvidenceItem(item, `remotePrEvidence[${idx}]`),
    );
    return { ok: true, entries };
  } catch (error) {
    return {
      ok: false,
      error: `Invalid remote PR evidence in "${filePath}": ${formatUnknownError(error)}`,
    };
  }
}

function formatFetchedPrEvidence(
  prNumber: number,
  digestLandedSha: string,
  status: RemotePrMergeStatus | undefined,
): RetroRemoteEvidenceEntry {
  if (status === undefined) {
    return {
      prNumber,
      ref: `pr#${prNumber}`,
      summary: `Remote PR #${prNumber} not found (digest landedSha=${digestLandedSha.slice(0, 12)})`,
    };
  }
  const shaRef = status.mergeCommitSha ?? status.headSha;
  const mergePart =
    status.mergeCommitSha !== undefined
      ? `, mergeCommit=${status.mergeCommitSha.slice(0, 12)}`
      : "";
  return {
    prNumber: status.prNumber,
    ref: `pr#${status.prNumber}@${shaRef}`,
    summary: `state=${status.state}, base=${status.baseBranch}, head=${status.headSha.slice(0, 12)}${mergePart}`,
  };
}

async function fetchRemoteEvidenceForMergedPrs(
  mergedPrs: readonly MergedPrSummary[],
  flags: ParsedFlags,
  io: CliIo,
): Promise<readonly RetroRemoteEvidenceEntry[]> {
  const repoDir = flags.values.get("--repo-dir") ?? resolveCwd(io);
  const repoId = flags.values.get("--repo-id");
  const remote =
    io.mergeGateRemote !== undefined
      ? io.mergeGateRemote
      : createGhRemoteAdapter(
          {
            repoDir,
            env: resolveEnv(io),
            ...(repoId !== undefined ? { repoId } : {}),
          },
          io.liveCommandRunner,
        );
  const entries: RetroRemoteEvidenceEntry[] = [];
  for (const pr of mergedPrs) {
    const status = await remote.getMergeStatus(pr.prNumber);
    entries.push(formatFetchedPrEvidence(pr.prNumber, pr.landedSha, status));
  }
  return entries;
}

function buildRetroBaseQuery(
  flags: ParsedFlags,
  io: CliIo,
): LoadRetroContextInput {
  const resolvedRoot = resolveStateRootFlag(flags, io);
  const stateRoot = resolvedRoot !== undefined ? resolvedRoot : "";
  const runId = flags.values.get("--run-id");
  const specId = flags.values.get("--spec-id");
  return {
    stateRoot,
    ...(runId !== undefined ? { runId } : {}),
    ...(specId !== undefined ? { specId } : {}),
  };
}

function mapRetroLoadResult(
  loaded: LoadRetroContextResult,
):
  | { readonly ok: true; readonly context: RetroContext }
  | { readonly ok: false; readonly error: string } {
  if (loaded.ok) {
    return { ok: true, context: loaded.context };
  }
  return {
    ok: false,
    error: `Retro load failed (${loaded.code}): ${loaded.message}`,
  };
}

async function resolveRetroContext(
  flags: ParsedFlags,
  io: CliIo,
  fileEntries: readonly RetroRemoteEvidenceEntry[] | undefined,
): Promise<
  | { readonly ok: true; readonly context: RetroContext }
  | { readonly ok: false; readonly error: string }
> {
  const baseQuery = buildRetroBaseQuery(flags, io);
  const initial = mapRetroLoadResult(
    loadRetroContext({
      ...baseQuery,
      ...(fileEntries !== undefined ? { remoteEvidence: fileEntries } : {}),
    }),
  );
  if (!initial.ok || !flags.booleans.has("--fetch-remote-pr")) {
    return initial;
  }
  try {
    const fetched = await fetchRemoteEvidenceForMergedPrs(
      initial.context.digest.mergedPrs,
      flags,
      io,
    );
    return mapRetroLoadResult(
      loadRetroContext({
        ...baseQuery,
        remoteEvidence: [...(fileEntries ?? []), ...fetched],
      }),
    );
  } catch (error) {
    return {
      ok: false,
      error: `Retro remote PR fetch failed: ${formatUnknownError(error)}`,
    };
  }
}

export async function handleRetro(
  flags: ParsedFlags,
  io: CliIo,
): Promise<CliResult> {
  const fileEvidenceRes = loadRemotePrEvidenceFile(
    flags.values.get("--remote-pr-evidence"),
    io,
  );
  if (!fileEvidenceRes.ok) {
    io.stderr(`${fileEvidenceRes.error}\n`);
    return { exitCode: 1, command: "retro" };
  }
  const resolved = await resolveRetroContext(
    flags,
    io,
    fileEvidenceRes.entries,
  );
  if (!resolved.ok) {
    io.stderr(`${resolved.error}\n`);
    return { exitCode: 1, command: "retro" };
  }
  const output = flags.booleans.has("--json")
    ? JSON.stringify(resolved.context, null, 2)
    : formatRetroContextMarkdown(resolved.context);
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "retro" };
}
