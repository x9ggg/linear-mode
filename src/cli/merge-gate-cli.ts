import { createGhRemoteAdapter } from "../adapters/live/gh-remote.ts";
import { isNonEmptyString } from "../domain/guards.ts";
import {
  evaluateMergeGate,
  type EvaluateMergeGateResult,
  landVerifiedPullRequest,
  type LandVerifiedPullRequestResult,
  type MergeGateCliPayload,
  type MergeGateRemoteAdapter,
  parseMergeGateCliPayload,
} from "../gate/merge-gate.ts";
import {
  openRunControlPlane,
  type RunControlPlane,
} from "../state/checkpoint.ts";
import {
  type CliIo,
  type CliResult,
  formatUnknownError,
  parseCsvList,
  type ParsedFlags,
  parseIntegerFlagPair,
  readJsonArgFile,
  resolveCwd,
  resolveEnv,
  resolveStateRootFlag,
} from "./flags.ts";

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

function loadMergeGateRequest(
  flags: ParsedFlags,
  io: CliIo,
):
  | {
      readonly ok: true;
      readonly stateRoot: string;
      readonly payload: MergeGateCliPayload;
    }
  | { readonly ok: false; readonly error: string } {
  const inputPath = flags.values.get("--input");
  const stateRoot = resolveStateRootFlag(flags, io);
  if (!isNonEmptyString(inputPath) || !isNonEmptyString(stateRoot)) {
    return {
      ok: false,
      error:
        "merge-gate requires --input <json> and --state-root <dir> (or LINEAR_MODE_STATE_DIR)",
    };
  }
  const loaded = readJsonArgFile(inputPath, io);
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
  return { ok: true, stateRoot, payload: parsed.value };
}

function resolveTrustedCheckSources(
  flags: ParsedFlags,
  payload: MergeGateCliPayload,
):
  | { readonly ok: true; readonly trustedCheckSources?: readonly string[] }
  | { readonly ok: false; readonly error: string } {
  const rawFlags = flags.multiValues.get("--trusted-check-sources");
  if (rawFlags !== undefined) {
    const parsed = rawFlags.flatMap(parseCsvList);
    if (parsed.length === 0) {
      return {
        ok: false,
        error:
          "--trusted-check-sources requires at least one non-empty CI source name",
      };
    }
    return { ok: true, trustedCheckSources: parsed };
  }
  if (payload.trustedCheckSources !== undefined) {
    return { ok: true, trustedCheckSources: payload.trustedCheckSources };
  }
  return { ok: true };
}

function createMergeGateRemote(
  flags: ParsedFlags,
  io: CliIo,
  trustedCheckSources: readonly string[] | undefined,
): MergeGateRemoteAdapter {
  if (io.mergeGateRemote !== undefined) {
    return io.mergeGateRemote;
  }
  const repoDir = flags.values.get("--repo-dir") ?? resolveCwd(io);
  const repoId = flags.values.get("--repo-id");
  return createGhRemoteAdapter(
    {
      repoDir,
      env: resolveEnv(io),
      ...(repoId !== undefined ? { repoId } : {}),
      ...(trustedCheckSources !== undefined ? { trustedCheckSources } : {}),
    },
    io.liveCommandRunner,
  );
}

async function runMergeGateExecute(
  flags: ParsedFlags,
  io: CliIo,
  controlPlane: RunControlPlane,
  payload: MergeGateCliPayload,
): Promise<CliResult> {
  const trustedRes = resolveTrustedCheckSources(flags, payload);
  if (!trustedRes.ok) {
    io.stderr(`${trustedRes.error}\n`);
    return { exitCode: 1, command: "merge-gate" };
  }
  const pollFlags = parseIntegerFlagPair(
    flags,
    { name: "--max-polls", fallback: 5, min: 1 },
    { name: "--poll-interval-ms", fallback: 0, min: 0 },
  );
  if (!pollFlags.ok) {
    io.stderr(`${pollFlags.error}\n`);
    return { exitCode: 1, command: "merge-gate" };
  }
  const remote = createMergeGateRemote(
    flags,
    io,
    trustedRes.trustedCheckSources,
  );
  const landing = await landVerifiedPullRequest({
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
    maxPolls: pollFlags.first,
    pollIntervalMs: pollFlags.second,
    ...(io.sleep !== undefined ? { sleep: io.sleep } : {}),
  });
  const outputPayload: MergeGateExecuteOutput = {
    mode: "execute",
    landing,
  };
  io.stdout(
    `${formatMergeGateExecuteOutput(outputPayload, flags.booleans.has("--json"))}\n`,
  );
  return {
    exitCode: landing.status === "merged" ? 0 : 1,
    command: "merge-gate",
  };
}

export async function handleMergeGate(
  flags: ParsedFlags,
  io: CliIo,
): Promise<CliResult> {
  const req = loadMergeGateRequest(flags, io);
  if (!req.ok) {
    io.stderr(`${req.error}\n`);
    return { exitCode: 1, command: "merge-gate" };
  }
  try {
    const controlPlane = openRunControlPlane({
      runId: req.payload.candidate.runId,
      stateRoot: req.stateRoot,
    });
    if (flags.booleans.has("--execute")) {
      return await runMergeGateExecute(flags, io, controlPlane, req.payload);
    }
    const decision = evaluateMergeGate({
      controlPlane,
      expectedEpoch: req.payload.expectedEpoch,
      candidate: req.payload.candidate,
      pr: req.payload.pr,
      ci: req.payload.ci,
      redLine: req.payload.redLine,
      ...(req.payload.circuitBreakers !== undefined
        ? { circuitBreakers: req.payload.circuitBreakers }
        : {}),
    });
    io.stdout(
      `${formatMergeGateOutput(decision, flags.booleans.has("--json"))}\n`,
    );
    return { exitCode: decision.allowed ? 0 : 1, command: "merge-gate" };
  } catch (error) {
    io.stderr(`Merge Gate evaluation failed: ${formatUnknownError(error)}\n`);
    return { exitCode: 1, command: "merge-gate" };
  }
}
