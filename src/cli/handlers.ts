import { createLocalCliProbe } from "../adapters/cli-probe.ts";
import { syncHostAdapters } from "../adapters/host-sync.ts";
import { createGhMergeGateRemoteAdapter } from "../adapters/live-cli.ts";
import type { MergedPrSummary } from "../audit/digest.ts";
import {
  loadConfigFile,
  runSetupLinearMode,
  type RunSetupOptions,
} from "../config/setup.ts";
import type { RemotePrMergeStatus } from "../gate/merge-gate.ts";
import { isNonEmptyString } from "../ledger/ledger.ts";
import {
  formatRetroContextMarkdown,
  loadRetroContext,
  type LoadRetroContextInput,
  type LoadRetroContextResult,
  type RetroContext,
  type RetroRemoteEvidenceEntry,
} from "../retro/retro.ts";
import {
  bumpLeaseEpoch,
  type CheckpointStore,
  createCheckpointStore,
  initCheckpoint,
  loadCheckpoint,
  type ModelTierLevel,
  type RunCheckpoint,
} from "../state/checkpoint.ts";
import { resolveRunStatePaths } from "../state/paths.ts";
import {
  type CliIo,
  type CliResult,
  expectNonEmptyStringField,
  expectPositiveIntField,
  expectRecord,
  formatUnknownError,
  parseCsvList,
  type ParsedFlags,
  readJsonArgFile,
  resolveCwd,
  resolveEnv,
  resolveStateRootFlag,
} from "./flags.ts";

type CheckpointAction = "init" | "inspect" | "bump-epoch";

const CHECKPOINT_ACTIONS: ReadonlyMap<string, CheckpointAction> = new Map([
  ["init", "init"],
  ["inspect", "inspect"],
  ["bump-epoch", "bump-epoch"],
]);

const TIER_LEVEL_MAP: ReadonlyMap<string, ModelTierLevel> = new Map([
  ["primary", "primary"],
  ["secondary", "secondary"],
]);

export function formatCliHelp(): string {
  return [
    "linear-mode CLI",
    "",
    "Usage: linear-mode <command> [options]",
    "",
    "Commands:",
    "  setup          Detect CLIs and generate/validate 5-Role configuration",
    "                 [--global-config <path>] [--repo-config <path>] [--override <json>] [--hosts <csv> --repo-root <dir>] [--json]",
    "  sync-hosts     Sync deterministic host-native rules and 5-Role configs",
    "                 --config <json> --repo-root <dir> --hosts <csv> [--json]",
    "  preflight      Run zero-side-effect Preflight checks",
    "                 --repo-id <id> --config <json> --worktree-parent <dir> --trusted-parent <dir> [--repo-dir <dir>] [--base-branch <branch>] [--skills-dir <dir>] [--ack-timeout-ms <ms>] [--reply-timeout-ms <ms>] [--json]",
    "  merge-gate     Evaluate or execute deterministic SHA-bound Merge Gate against local checkpoint & Run Ledger",
    "                 --input <json> [--state-root <dir>] [--execute] [--repo-dir <dir>] [--repo-id <id>] [--trusted-check-sources <csv>] [--max-polls <n>] [--poll-interval-ms <ms>] [--json]",
    "  checkpoint     Initialize, inspect, or bump Lease Epoch on a persistent Run Checkpoint",
    "                 --state-root <dir> --run-id <id> --action init|inspect|bump-epoch [--holder <id>] [--tier primary|secondary] [--expected-epoch <n>] [--json]",
    "  health         Classify agent health or synthesize redacted Handoff JSON",
    "                 --input <json> [--synthesize-handoff] [--state-root <dir>] [--workspace-dir <dir>] [--json]",
    "  audit-digest   Build, persist, or render redacted Audit Digest Markdown or JSON",
    "                 (--input <json> [--build] [--state-root <dir>] | --state-root <dir> --run-id <id>) [--json]",
    "  retro          Load /linear-retro inspection context & redacted evidence",
    "                 --state-root <dir> (--run-id <id> | --spec-id <id>) [--remote-pr-evidence <json>] [--fetch-remote-pr] [--repo-dir <dir>] [--repo-id <id>] [--json]",
    "  help           Show this help text",
    "",
  ].join("\n");
}

function loadOptionalOverride(
  overridePath: string | undefined,
  io: CliIo,
):
  | { readonly ok: true; readonly data?: unknown }
  | { readonly ok: false; readonly error: string } {
  if (overridePath === undefined) {
    return { ok: true };
  }
  return readJsonArgFile(overridePath, io);
}

function resolveSetupHostSyncFlags(flags: ParsedFlags):
  | {
      readonly ok: true;
      readonly targetHosts?: readonly string[];
      readonly repoRoot?: string;
    }
  | { readonly ok: false; readonly error: string } {
  const hostsRaw = flags.values.get("--hosts");
  const repoRoot = flags.values.get("--repo-root");
  if (hostsRaw === undefined && repoRoot === undefined) {
    return { ok: true };
  }
  if (hostsRaw === undefined || repoRoot === undefined) {
    return {
      ok: false,
      error: "setup host sync requires both --hosts <csv> and --repo-root <dir>",
    };
  }
  const targetHosts = parseCsvList(hostsRaw);
  if (targetHosts.length === 0 || !isNonEmptyString(repoRoot)) {
    return {
      ok: false,
      error:
        "setup --hosts must list at least one host and --repo-root must be non-empty",
    };
  }
  return { ok: true, targetHosts, repoRoot };
}

function formatSetupTextOutput(
  detectedClis: readonly { readonly cli: string }[],
  warningCount: number,
  hostSync:
    | {
        readonly files: readonly unknown[];
        readonly hosts: readonly string[];
        readonly changed: boolean;
      }
    | undefined,
): string {
  const lines = [
    `Detected CLIs: ${detectedClis.map((entry) => entry.cli).join(", ")}`,
    `Warnings: ${warningCount}`,
  ];
  if (hostSync !== undefined) {
    lines.push(
      `Host sync: ${hostSync.files.length} file(s) for hosts [${hostSync.hosts.join(", ")}] (changed: ${hostSync.changed})`,
    );
  }
  return lines.join("\n");
}

function buildSetupOptions(
  flags: ParsedFlags,
  io: CliIo,
  overrideData: unknown,
  hostSyncFlags: {
    readonly targetHosts?: readonly string[];
    readonly repoRoot?: string;
  },
): RunSetupOptions {
  const globalConfigPath = flags.values.get("--global-config");
  const repoConfigPath = flags.values.get("--repo-config");
  return {
    cliProbe: io.cliProbe !== undefined ? io.cliProbe : createLocalCliProbe(),
    ...(overrideData !== undefined ? { repoOverrideInput: overrideData } : {}),
    ...(globalConfigPath !== undefined ? { globalConfigPath } : {}),
    ...(repoConfigPath !== undefined ? { repoConfigPath } : {}),
    ...(hostSyncFlags.targetHosts !== undefined
      ? { targetHosts: hostSyncFlags.targetHosts }
      : {}),
    ...(hostSyncFlags.repoRoot !== undefined
      ? { repoRoot: hostSyncFlags.repoRoot }
      : {}),
  };
}

export async function handleSetup(
  flags: ParsedFlags,
  io: CliIo,
): Promise<CliResult> {
  const override = loadOptionalOverride(flags.values.get("--override"), io);
  if (!override.ok) {
    io.stderr(`${override.error}\n`);
    return { exitCode: 1, command: "setup" };
  }
  const hostSyncFlags = resolveSetupHostSyncFlags(flags);
  if (!hostSyncFlags.ok) {
    io.stderr(`${hostSyncFlags.error}\n`);
    return { exitCode: 1, command: "setup" };
  }

  const result = await runSetupLinearMode(
    buildSetupOptions(flags, io, override.data, hostSyncFlags),
  );

  if (!result.ok) {
    const detail =
      "message" in result ? result.message : JSON.stringify(result.errors);
    io.stderr(`Setup failed (${result.reason}): ${detail}\n`);
    return { exitCode: 1, command: "setup" };
  }

  const output = flags.booleans.has("--json")
    ? JSON.stringify(result, null, 2)
    : formatSetupTextOutput(
        result.detectedClis,
        result.warnings.length,
        result.hostSync,
      );
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "setup" };
}

export function handleSyncHosts(flags: ParsedFlags, io: CliIo): CliResult {
  const configPath = flags.values.get("--config");
  const repoRoot = flags.values.get("--repo-root");
  const hostsRaw = flags.values.get("--hosts");
  if (
    !isNonEmptyString(configPath) ||
    !isNonEmptyString(repoRoot) ||
    !isNonEmptyString(hostsRaw)
  ) {
    io.stderr(
      "Missing required flags for sync-hosts: --config, --repo-root, and --hosts are required\n",
    );
    return { exitCode: 1, command: "sync-hosts" };
  }
  const parsedConfig = loadConfigFile(configPath);
  if (!parsedConfig.ok) {
    io.stderr(
      `Invalid config file "${configPath}": ${JSON.stringify(parsedConfig.errors)}\n`,
    );
    return { exitCode: 1, command: "sync-hosts" };
  }
  try {
    const result = syncHostAdapters({
      repoRoot,
      config: parsedConfig.value,
      hosts: parseCsvList(hostsRaw),
    });
    const output = flags.booleans.has("--json")
      ? JSON.stringify(result, null, 2)
      : `Synced ${result.files.length} file(s) for hosts [${result.hosts.join(", ")}] (changed: ${result.changed})`;
    io.stdout(`${output}\n`);
    return { exitCode: 0, command: "sync-hosts" };
  } catch (error) {
    io.stderr(`Host sync failed: ${formatUnknownError(error)}\n`);
    return { exitCode: 1, command: "sync-hosts" };
  }
}

function parseCheckpointTierFlag(
  flags: ParsedFlags,
  fallback: ModelTierLevel,
):
  | { readonly ok: true; readonly tier: ModelTierLevel }
  | { readonly ok: false; readonly error: string } {
  const raw = flags.values.get("--tier");
  if (raw === undefined) {
    return { ok: true, tier: fallback };
  }
  const tier = TIER_LEVEL_MAP.get(raw);
  if (tier !== undefined) {
    return { ok: true, tier };
  }
  return {
    ok: false,
    error: `Invalid --tier "${raw}": expected "primary" or "secondary"`,
  };
}

function formatCheckpointOutput(cp: RunCheckpoint, asJson: boolean): string {
  if (asJson) {
    return JSON.stringify(cp, null, 2);
  }
  return `Checkpoint: run=${cp.runId} status=${cp.status} epoch=${cp.leaseEpoch} holder=${cp.coordinator.holderId} (${cp.coordinator.tier})`;
}

function executeCheckpointAction(
  action: CheckpointAction,
  store: CheckpointStore,
  flags: ParsedFlags,
):
  | { readonly ok: true; readonly checkpoint: RunCheckpoint }
  | { readonly ok: false; readonly error: string } {
  if (action === "inspect") {
    return { ok: true, checkpoint: loadCheckpoint(store) };
  }
  const holderId = flags.values.get("--holder");
  if (!isNonEmptyString(holderId)) {
    return {
      ok: false,
      error: `checkpoint --action ${action} requires --holder <id>`,
    };
  }
  const tierRes = parseCheckpointTierFlag(
    flags,
    action === "init" ? "primary" : "secondary",
  );
  if (!tierRes.ok) {
    return tierRes;
  }
  if (action === "init") {
    return {
      ok: true,
      checkpoint: initCheckpoint(store, { holderId, tier: tierRes.tier }),
    };
  }
  const expectedRaw = flags.values.get("--expected-epoch");
  return {
    ok: true,
    checkpoint: bumpLeaseEpoch(store, {
      nextHolderId: holderId,
      tier: tierRes.tier,
      ...(expectedRaw !== undefined
        ? { expectedCurrentEpoch: Number(expectedRaw) }
        : {}),
    }),
  };
}

export function handleCheckpoint(flags: ParsedFlags, io: CliIo): CliResult {
  const stateRoot = resolveStateRootFlag(flags, io);
  const runId = flags.values.get("--run-id");
  const actionRaw = flags.values.get("--action");
  const action =
    actionRaw !== undefined ? CHECKPOINT_ACTIONS.get(actionRaw) : undefined;
  if (
    !isNonEmptyString(stateRoot) ||
    !isNonEmptyString(runId) ||
    action === undefined
  ) {
    io.stderr(
      "checkpoint requires --state-root <dir> (or LINEAR_MODE_STATE_DIR), --run-id <id>, and --action init|inspect|bump-epoch\n",
    );
    return { exitCode: 1, command: "checkpoint" };
  }
  try {
    const paths = resolveRunStatePaths({ runId, stateRoot });
    const store = createCheckpointStore({ paths });
    const result = executeCheckpointAction(action, store, flags);
    if (!result.ok) {
      io.stderr(`${result.error}\n`);
      return { exitCode: 1, command: "checkpoint" };
    }
    io.stdout(
      `${formatCheckpointOutput(result.checkpoint, flags.booleans.has("--json"))}\n`,
    );
    return { exitCode: 0, command: "checkpoint" };
  } catch (error) {
    io.stderr(`Checkpoint ${action} failed: ${formatUnknownError(error)}\n`);
    return { exitCode: 1, command: "checkpoint" };
  }
}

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
      : createGhMergeGateRemoteAdapter(repoDir, io.liveCommandRunner, {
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
