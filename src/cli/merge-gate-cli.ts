import { createGhMergeGateRemoteAdapter } from "../adapters/live-cli.ts";
import {
  evaluateMergeGate,
  type EvaluateMergeGateResult,
  executeMergeGate,
  type ExecuteMergeGateResult,
  isMergeGateCliPayload,
  type MergeGateCliPayload,
  type MergeGateRemoteAdapter,
  reconcileRemoteMerge,
  type ReconcileRemoteMergeResult,
} from "../gate/merge-gate.ts";
import { isNonEmptyString } from "../ledger/ledger.ts";
import {
  type CheckpointStore,
  createCheckpointStore,
} from "../state/checkpoint.ts";
import { resolveRunStatePaths } from "../state/paths.ts";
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
  readonly execution: ExecuteMergeGateResult;
  readonly reconciliation?: ReconcileRemoteMergeResult;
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
  if (result.reconciliation?.status === "merged") {
    return `Merge Gate EXECUTED & MERGED: PR #${result.reconciliation.prNumber} (landedSha=${result.reconciliation.landedSha.slice(0, 12)}, unlockDownstream=true)`;
  }
  if (result.reconciliation !== undefined) {
    return `Merge Gate EXECUTE ${result.execution.status} -> reconcile ${result.reconciliation.status}: ${result.reconciliation.reason}`;
  }
  const detail =
    "reason" in result.execution
      ? result.execution.reason
      : "error" in result.execution
        ? result.execution.error
        : result.execution.status;
  return `Merge Gate EXECUTE ${result.execution.status}: ${detail}`;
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
  if (!isMergeGateCliPayload(loaded.data)) {
    return {
      ok: false,
      error: `Invalid merge-gate input payload in "${inputPath}": expected expectedEpoch, candidate, pr, ci, and redLine`,
    };
  }
  return { ok: true, stateRoot, payload: loaded.data };
}

function shouldReconcileAfterExecute(
  execution: ExecuteMergeGateResult,
): boolean {
  return (
    execution.status === "merge_submitted" ||
    execution.status === "queued" ||
    execution.status === "unreconciled_pending_intent"
  );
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
  return createGhMergeGateRemoteAdapter(repoDir, io.liveCommandRunner, {
    env: resolveEnv(io),
    ...(repoId !== undefined ? { repoId } : {}),
    ...(trustedCheckSources !== undefined ? { trustedCheckSources } : {}),
  });
}

async function runMergeGateExecute(
  flags: ParsedFlags,
  io: CliIo,
  store: CheckpointStore,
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
  const execution = await executeMergeGate({
    store,
    expectedEpoch: payload.expectedEpoch,
    prNumber: payload.pr.prNumber,
    candidate: payload.candidate,
    ci: payload.ci,
    redLine: payload.redLine,
    ...(payload.circuitBreakers !== undefined
      ? { circuitBreakers: payload.circuitBreakers }
      : {}),
    remote,
  });
  const reconciliation = shouldReconcileAfterExecute(execution)
    ? await reconcileRemoteMerge({
        runId: payload.candidate.runId,
        ticketId: payload.candidate.ticketId,
        prNumber: payload.pr.prNumber,
        expectedBaseBranch: payload.candidate.expectedBaseBranch,
        expectedHeadSha: payload.candidate.expectedHeadSha,
        remote,
        maxPolls: pollFlags.first,
        pollIntervalMs: pollFlags.second,
        ...(io.sleep !== undefined ? { sleep: io.sleep } : {}),
        intentFence: { store, expectedEpoch: payload.expectedEpoch },
      })
    : undefined;
  const outputPayload: MergeGateExecuteOutput = {
    mode: "execute",
    execution,
    ...(reconciliation !== undefined ? { reconciliation } : {}),
  };
  io.stdout(
    `${formatMergeGateExecuteOutput(outputPayload, flags.booleans.has("--json"))}\n`,
  );
  return {
    exitCode: reconciliation?.status === "merged" ? 0 : 1,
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
    const paths = resolveRunStatePaths({
      runId: req.payload.candidate.runId,
      stateRoot: req.stateRoot,
    });
    const store = createCheckpointStore({ paths });
    if (flags.booleans.has("--execute")) {
      return await runMergeGateExecute(flags, io, store, req.payload);
    }
    const decision = evaluateMergeGate({
      store,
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
