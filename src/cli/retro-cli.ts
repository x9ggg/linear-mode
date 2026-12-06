import type { RemotePrMergeStatus } from "../adapters/github.ts";
import type { MergedPrSummary } from "../audit/digest.ts";
import { isNonEmptyString } from "../domain/guards.ts";
import {
  formatRetroContextMarkdown,
  loadRetroContext,
  type LoadRetroContextInput,
  type LoadRetroContextResult,
  parseRetroRemoteEvidenceEntries,
  type RetroContext,
  type RetroRemoteEvidenceEntry,
} from "../retro/retro.ts";
import {
  type CliIo,
  type CliResult,
  type CommandSpec,
  formatUnknownError,
  type ParsedCommandArgs,
  readJsonArgFile,
  resolveCwd,
  resolveEnv,
  resolveGitHubRemote,
  resolveStateRoot,
} from "./flags.ts";

export const RETRO_COMMAND_SPEC: CommandSpec = {
  name: "retro",
  summary: "Load /linear-retro inspection context & redacted evidence",
  usage:
    "[--state-root <dir>] (--run-id <id> | --spec-id <id>) [--remote-pr-evidence <json>] [--fetch-remote-pr] [--repo-dir <dir>] [--repo-id <id>] [--json]",
  options: [
    {
      kind: "string",
      flag: "--state-root",
      placeholder: "<dir>",
      description: "State root directory (or LINEAR_MODE_STATE_DIR)",
    },
    {
      kind: "string",
      flag: "--run-id",
      placeholder: "<id>",
      description: "Run identifier to inspect",
    },
    {
      kind: "string",
      flag: "--spec-id",
      placeholder: "<id>",
      description: "Spec identifier to inspect (newest matching run)",
    },
    {
      kind: "string",
      flag: "--remote-pr-evidence",
      placeholder: "<json>",
      description: "Path to remote PR evidence JSON array",
    },
    {
      kind: "boolean",
      flag: "--fetch-remote-pr",
      description: "Fetch live PR merge status via GitHub remote adapter",
    },
    {
      kind: "string",
      flag: "--repo-dir",
      placeholder: "<dir>",
      description: "Local repository directory (defaults to cwd)",
    },
    {
      kind: "string",
      flag: "--repo-id",
      placeholder: "<id>",
      description: "GitHub repository slug (owner/name)",
    },
    {
      kind: "boolean",
      flag: "--json",
      description: "Output JSON instead of Markdown",
    },
  ],
};

function validateRetroBaseQuery(
  args: ParsedCommandArgs,
  io: CliIo,
):
  | { readonly ok: true; readonly query: LoadRetroContextInput }
  | { readonly ok: false; readonly error: string } {
  const stateRoot = resolveStateRoot(args, io);
  if (!isNonEmptyString(stateRoot)) {
    return {
      ok: false,
      error:
        "Retro load failed (invalid_query): stateRoot must be a non-empty directory path",
    };
  }
  const runId = args.getString("--run-id");
  const specId = args.getString("--spec-id");
  if (runId === undefined && specId === undefined) {
    return {
      ok: false,
      error:
        "Retro load failed (invalid_query): Either runId or specId must be provided to load Retro context",
    };
  }
  return {
    ok: true,
    query: {
      stateRoot,
      ...(runId !== undefined ? { runId } : {}),
      ...(specId !== undefined ? { specId } : {}),
    },
  };
}

function loadRemotePrEvidenceFile(filePath: string | undefined):
  | { readonly ok: true; readonly entries?: readonly RetroRemoteEvidenceEntry[] }
  | { readonly ok: false; readonly error: string } {
  if (filePath === undefined) {
    return { ok: true };
  }
  const loaded = readJsonArgFile(filePath);
  if (!loaded.ok) {
    return loaded;
  }
  const parsed = parseRetroRemoteEvidenceEntries(loaded.data);
  if (!parsed.ok) {
    const details = parsed.errors
      .map((entry) => `${entry.path}: ${entry.message}`)
      .join("; ");
    return {
      ok: false,
      error: `Invalid remote PR evidence in "${filePath}": ${details}`,
    };
  }
  return { ok: true, entries: parsed.value };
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
  args: ParsedCommandArgs,
  io: CliIo,
): Promise<readonly RetroRemoteEvidenceEntry[]> {
  const repoDir = args.getString("--repo-dir") ?? resolveCwd(io);
  const repoId = args.getString("--repo-id");
  const remote = resolveGitHubRemote(io, {
    repoDir,
    env: resolveEnv(io),
    ...(repoId !== undefined ? { repoId } : {}),
  });
  const entries: RetroRemoteEvidenceEntry[] = [];
  for (const pr of mergedPrs) {
    const status = await remote.getMergeStatus(pr.prNumber);
    entries.push(formatFetchedPrEvidence(pr.prNumber, pr.landedSha, status));
  }
  return entries;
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
  baseQuery: LoadRetroContextInput,
  args: ParsedCommandArgs,
  io: CliIo,
  fileEntries: readonly RetroRemoteEvidenceEntry[] | undefined,
): Promise<
  | { readonly ok: true; readonly context: RetroContext }
  | { readonly ok: false; readonly error: string }
> {
  const initial = mapRetroLoadResult(
    loadRetroContext({
      ...baseQuery,
      ...(fileEntries !== undefined ? { remoteEvidence: fileEntries } : {}),
    }),
  );
  if (!initial.ok || !args.hasFlag("--fetch-remote-pr")) {
    return initial;
  }
  try {
    const fetched = await fetchRemoteEvidenceForMergedPrs(
      initial.context.digest.mergedPrs,
      args,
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
  args: ParsedCommandArgs,
  io: CliIo,
): Promise<CliResult> {
  const baseQueryRes = validateRetroBaseQuery(args, io);
  if (!baseQueryRes.ok) {
    io.stderr(`${baseQueryRes.error}\n`);
    return { exitCode: 1, command: "retro" };
  }
  const fileEvidenceRes = loadRemotePrEvidenceFile(
    args.getString("--remote-pr-evidence"),
  );
  if (!fileEvidenceRes.ok) {
    io.stderr(`${fileEvidenceRes.error}\n`);
    return { exitCode: 1, command: "retro" };
  }
  const resolved = await resolveRetroContext(
    baseQueryRes.query,
    args,
    io,
    fileEvidenceRes.entries,
  );
  if (!resolved.ok) {
    io.stderr(`${resolved.error}\n`);
    return { exitCode: 1, command: "retro" };
  }
  const output = args.hasFlag("--json")
    ? JSON.stringify(resolved.context, null, 2)
    : formatRetroContextMarkdown(resolved.context);
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "retro" };
}
