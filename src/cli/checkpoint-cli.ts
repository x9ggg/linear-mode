import { isNonEmptyString } from "../domain/guards.ts";
import { summarizeRunTimingObservability } from "../state/budget.ts";
import {
  type ModelTierLevel,
  openRunControlPlane,
  type RunCheckpoint,
  type RunControlPlane,
} from "../state/checkpoint.ts";
import {
  type CliIo,
  type CliResult,
  type CommandSpec,
  formatUnknownError,
  type ParsedCommandArgs,
  resolveStateRoot,
} from "./flags.ts";

const CHECKPOINT_ACTIONS = ["init", "inspect", "bump-epoch"] as const;
type CheckpointAction = (typeof CHECKPOINT_ACTIONS)[number];

const MODEL_TIER_LEVELS: readonly ModelTierLevel[] = ["primary", "secondary"];

export const CHECKPOINT_COMMAND_SPEC: CommandSpec = {
  name: "checkpoint",
  summary:
    "Initialize, inspect, or bump Lease Epoch on a persistent Run Checkpoint",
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
      description: "Run identifier",
      required: true,
    },
    {
      kind: "enum",
      flag: "--action",
      values: CHECKPOINT_ACTIONS,
      description: "Checkpoint lifecycle action",
      required: true,
    },
    {
      kind: "string",
      flag: "--holder",
      placeholder: "<id>",
      description:
        "Coordinator lease holder identifier (required for init and bump-epoch)",
    },
    {
      kind: "enum",
      flag: "--tier",
      values: MODEL_TIER_LEVELS,
      description: "Model tier for lease holder",
    },
    {
      kind: "integer",
      flag: "--expected-epoch",
      placeholder: "<n>",
      description: "Expected current Lease Epoch for CAS bump",
      min: 1,
    },
    {
      kind: "boolean",
      flag: "--json",
      description: "Output JSON instead of summary text",
    },
  ],
};

type CheckpointCommand =
  | { readonly action: "inspect" }
  | {
      readonly action: "init";
      readonly holderId: string;
      readonly tier: ModelTierLevel;
    }
  | {
      readonly action: "bump-epoch";
      readonly holderId: string;
      readonly tier: ModelTierLevel;
      readonly expectedCurrentEpoch?: number;
    };

function buildCheckpointCommand(
  action: CheckpointAction,
  args: ParsedCommandArgs,
):
  | { readonly ok: true; readonly command: CheckpointCommand }
  | { readonly ok: false; readonly error: string } {
  if (action === "inspect") {
    return { ok: true, command: { action: "inspect" } };
  }
  const holderId = args.getString("--holder");
  if (holderId === undefined) {
    return {
      ok: false,
      error: `checkpoint --action ${action} requires --holder <id>`,
    };
  }
  const tier =
    args.getEnum("--tier", MODEL_TIER_LEVELS) ??
    (action === "init" ? "primary" : "secondary");
  if (action === "init") {
    return { ok: true, command: { action: "init", holderId, tier } };
  }
  const expectedCurrentEpoch = args.getInteger("--expected-epoch");
  return {
    ok: true,
    command: {
      action: "bump-epoch",
      holderId,
      tier,
      ...(expectedCurrentEpoch !== undefined ? { expectedCurrentEpoch } : {}),
    },
  };
}

function executeCheckpointCommand(
  command: CheckpointCommand,
  controlPlane: RunControlPlane,
): RunCheckpoint {
  if (command.action === "inspect") {
    return controlPlane.inspect.checkpoint();
  }
  if (command.action === "init") {
    return controlPlane.lifecycle.init({
      holderId: command.holderId,
      tier: command.tier,
    });
  }
  return controlPlane.lifecycle.bumpLeaseEpoch({
    nextHolderId: command.holderId,
    tier: command.tier,
    ...(command.expectedCurrentEpoch !== undefined
      ? { expectedCurrentEpoch: command.expectedCurrentEpoch }
      : {}),
  });
}

function formatColdBuildInspectSuffix(
  timing: ReturnType<typeof summarizeRunTimingObservability>,
): string {
  if (timing.firstVerificationElapsedMs === undefined) {
    return "";
  }
  return ` firstVerifyMs=${timing.firstVerificationElapsedMs} maxFirstVerifyMs=${String(timing.maxFirstVerificationElapsedMs)}(${String(timing.coldBuildTicketId)})`;
}

function formatCheckpointOutput(
  cp: RunCheckpoint,
  asJson: boolean,
  liveNowMs: number,
): string {
  if (asJson) {
    return JSON.stringify(cp, null, 2);
  }
  const base = `Checkpoint: run=${cp.runId} status=${cp.status} epoch=${cp.leaseEpoch} holder=${cp.coordinator.holderId} (${cp.coordinator.tier})`;
  if (cp.budget === undefined) {
    return base;
  }
  const timing = summarizeRunTimingObservability(
    cp.budget,
    Math.max(cp.budget.lastTimingTransitionAtMs, liveNowMs),
  );
  const coldVerify = formatColdBuildInspectSuffix(timing);
  return `${base} activeMs=${timing.activeExecutionMs} pausedMs=${timing.pausedDurationMs} queuedMs=${timing.queuedDurationMs} wallMs=${timing.absoluteWallClockMs}${coldVerify}`;
}

export function handleCheckpoint(
  args: ParsedCommandArgs,
  io: CliIo,
): CliResult {
  const action = args.requireEnum("--action", CHECKPOINT_ACTIONS);
  const stateRoot = resolveStateRoot(args, io);
  if (!isNonEmptyString(stateRoot)) {
    io.stderr(
      "checkpoint requires --state-root <dir> (or LINEAR_MODE_STATE_DIR)\n",
    );
    return { exitCode: 1, command: "checkpoint" };
  }
  const commandRes = buildCheckpointCommand(action, args);
  if (!commandRes.ok) {
    io.stderr(`${commandRes.error}\n`);
    return { exitCode: 1, command: "checkpoint" };
  }
  const runId = args.requireString("--run-id");
  try {
    const controlPlane = openRunControlPlane({
      runId,
      stateRoot,
      ...(io.nowMs !== undefined ? { nowMs: io.nowMs } : {}),
    });
    const checkpoint = executeCheckpointCommand(
      commandRes.command,
      controlPlane,
    );
    io.stdout(
      `${formatCheckpointOutput(checkpoint, args.hasFlag("--json"), io.nowMs?.() ?? Date.now())}\n`,
    );
    return { exitCode: 0, command: "checkpoint" };
  } catch (error) {
    io.stderr(`Checkpoint ${action} failed: ${formatUnknownError(error)}\n`);
    return { exitCode: 1, command: "checkpoint" };
  }
}
