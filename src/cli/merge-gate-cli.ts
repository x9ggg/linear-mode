import { isNonEmptyString } from "../domain/guards.ts";
import {
  evaluateMergeGate,
  type EvaluateMergeGateResult,
  landVerifiedPullRequest,
  type LandVerifiedPullRequestResult,
  type MergeGateCliPayload,
  parseMergeGateCliPayload,
} from "../gate/merge-gate.ts";
import {
  openRunControlPlane,
  type RunControlPlane,
} from "../state/checkpoint.ts";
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

export const MERGE_GATE_COMMAND_SPEC: CommandSpec = {
  name: "merge-gate",
  summary:
    "Evaluate or execute deterministic SHA-bound Merge Gate against local checkpoint & Run Ledger",
  options: [
    {
      kind: "string",
      flag: "--input",
      placeholder: "<json>",
      description: "Path to Merge Gate input JSON",
      required: true,
    },
    {
      kind: "string",
      flag: "--state-root",
      placeholder: "<dir>",
      description: "State root directory (or LINEAR_MODE_STATE_DIR)",
    },
    {
      kind: "boolean",
      flag: "--execute",
      description: "Execute PR merge via GitHub remote adapter",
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
      kind: "csv",
      flag: "--trusted-check-sources",
      placeholder: "<csv>",
      description: "Trusted CI check source names (repeatable)",
      multi: true,
    },
    {
      kind: "integer",
      flag: "--max-polls",
      placeholder: "<n>",
      description: "Maximum merge queue status polls",
      min: 1,
      default: 5,
    },
    {
      kind: "integer",
      flag: "--poll-interval-ms",
      placeholder: "<ms>",
      description: "Poll interval in milliseconds",
      min: 0,
      default: 0,
    },
    {
      kind: "boolean",
      flag: "--json",
      description: "Output JSON instead of summary text",
    },
  ],
};

interface MergeGateExecuteOutput {
  readonly mode: "execute";
  readonly landing: LandVerifiedPullRequestResult;
}

function formatMergeGateOutput(
  decision: EvaluateMergeGateResult,
  asJson: boolean,
): string {
  if (asJson) {
    return JSON.stringify(decision, null, 2);
  }
  return decision.allowed
    ? `Merge Gate ALLOWED: PR #${decision.prNumber} (${decision.ticketId}, head=${decision.headSha.slice(0, 12)}, epoch=${decision.leaseEpoch})`
    : `Merge Gate REJECTED (${decision.code}): ${decision.reason}`;
}

function formatMergeGateExecuteOutput(
  result: MergeGateExecuteOutput,
  asJson: boolean,
): string {
  if (asJson) {
    return JSON.stringify(result, null, 2);
  }
  const { landing } = result;
  if (landing.status === "merged") {
    return `Merge Gate EXECUTED & MERGED: PR #${landing.prNumber} (landedSha=${landing.landedSha.slice(0, 12)}, unlockDownstream=true)`;
  }
  if (landing.status === "rejected") {
    return `Merge Gate EXECUTE rejected (${landing.code}): ${landing.reason}`;
  }
  return `Merge Gate EXECUTE ${landing.status}: ${landing.reason}`;
}

function loadMergeGatePayload(inputPath: string):
  | { readonly ok: true; readonly payload: MergeGateCliPayload }
  | { readonly ok: false; readonly error: string } {
  const loaded = readJsonArgFile(inputPath);
  if (!loaded.ok) {
    return loaded;
  }
  const parsed = parseMergeGateCliPayload(loaded.data);
  if (!parsed.ok) {
    return {
      ok: false,
      error: `Invalid merge-gate input payload in "${inputPath}": expected expectedEpoch, candidate, pr, ci, and redLine`,
    };
  }
  return { ok: true, payload: parsed.value };
}

function buildMergeGateExecuteOptions(
  args: ParsedCommandArgs,
  io: CliIo,
  controlPlane: RunControlPlane,
  payload: MergeGateCliPayload,
) {
  const trustedCheckSources = args.hasCsvFlag("--trusted-check-sources")
    ? args.getCsv("--trusted-check-sources")
    : payload.trustedCheckSources;
  const repoDir = args.getString("--repo-dir") ?? resolveCwd(io);
  const repoId = args.getString("--repo-id");
  const remote = resolveGitHubRemote(io, {
    repoDir,
    env: resolveEnv(io),
    ...(repoId !== undefined ? { repoId } : {}),
    ...(trustedCheckSources !== undefined ? { trustedCheckSources } : {}),
  });
  return {
    controlPlane,
    expectedEpoch: payload.expectedEpoch,
    prNumber: payload.pr.prNumber,
    candidate: payload.candidate,
    ci: payload.ci,
    redLine: payload.redLine,
    ...(payload.circuitBreakers !== undefined
      ? { circuitBreakers: payload.circuitBreakers }
      : {}),
    remote,
    maxPolls: args.requireInteger("--max-polls"),
    pollIntervalMs: args.requireInteger("--poll-interval-ms"),
    ...(io.sleep !== undefined ? { sleep: io.sleep } : {}),
  };
}

async function runMergeGateExecute(
  args: ParsedCommandArgs,
  io: CliIo,
  controlPlane: RunControlPlane,
  payload: MergeGateCliPayload,
): Promise<CliResult> {
  const landing = await landVerifiedPullRequest(
    buildMergeGateExecuteOptions(args, io, controlPlane, payload),
  );
  const outputPayload: MergeGateExecuteOutput = { mode: "execute", landing };
  io.stdout(
    `${formatMergeGateExecuteOutput(outputPayload, args.hasFlag("--json"))}\n`,
  );
  return {
    exitCode: landing.status === "merged" ? 0 : 1,
    command: "merge-gate",
  };
}

export async function handleMergeGate(
  args: ParsedCommandArgs,
  io: CliIo,
): Promise<CliResult> {
  const stateRoot = resolveStateRoot(args, io);
  if (!isNonEmptyString(stateRoot)) {
    io.stderr(
      "merge-gate requires --state-root <dir> (or LINEAR_MODE_STATE_DIR)\n",
    );
    return { exitCode: 1, command: "merge-gate" };
  }
  const inputPath = args.requireString("--input");
  const loaded = loadMergeGatePayload(inputPath);
  if (!loaded.ok) {
    io.stderr(`${loaded.error}\n`);
    return { exitCode: 1, command: "merge-gate" };
  }
  try {
    const controlPlane = openRunControlPlane({
      runId: loaded.payload.candidate.runId,
      stateRoot,
    });
    if (args.hasFlag("--execute")) {
      return await runMergeGateExecute(args, io, controlPlane, loaded.payload);
    }
    const decision = evaluateMergeGate({
      controlPlane,
      expectedEpoch: loaded.payload.expectedEpoch,
      candidate: loaded.payload.candidate,
      pr: loaded.payload.pr,
      ci: loaded.payload.ci,
      redLine: loaded.payload.redLine,
      ...(loaded.payload.circuitBreakers !== undefined
        ? { circuitBreakers: loaded.payload.circuitBreakers }
        : {}),
    });
    io.stdout(`${formatMergeGateOutput(decision, args.hasFlag("--json"))}\n`);
    return { exitCode: decision.allowed ? 0 : 1, command: "merge-gate" };
  } catch (error) {
    io.stderr(`Merge Gate evaluation failed: ${formatUnknownError(error)}\n`);
    return { exitCode: 1, command: "merge-gate" };
  }
}
