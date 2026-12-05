import { isNonEmptyString } from "../ledger/ledger.ts";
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
  formatUnknownError,
  type ParsedFlags,
  parseIntegerFlag,
  resolveStateRootFlag,
  TIER_LEVEL_MAP,
} from "./flags.ts";

type CheckpointAction = "init" | "inspect" | "bump-epoch";

const CHECKPOINT_ACTIONS: ReadonlyMap<string, CheckpointAction> = new Map([
  ["init", "init"],
  ["inspect", "inspect"],
  ["bump-epoch", "bump-epoch"],
]);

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

function parseOptionalExpectedEpoch(flags: ParsedFlags):
  | { readonly ok: true; readonly expectedCurrentEpoch?: number }
  | { readonly ok: false; readonly error: string } {
  if (!flags.values.has("--expected-epoch")) {
    return { ok: true };
  }
  const parsed = parseIntegerFlag(flags, "--expected-epoch", 1, 1);
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, expectedCurrentEpoch: parsed.value };
}

function formatCheckpointOutput(cp: RunCheckpoint, asJson: boolean): string {
  if (asJson) {
    return JSON.stringify(cp, null, 2);
  }
  return `Checkpoint: run=${cp.runId} status=${cp.status} epoch=${cp.leaseEpoch} holder=${cp.coordinator.holderId} (${cp.coordinator.tier})`;
}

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

function parseBumpEpochCommand(
  holderId: string,
  tier: ModelTierLevel,
  flags: ParsedFlags,
):
  | { readonly ok: true; readonly command: CheckpointCommand }
  | { readonly ok: false; readonly error: string } {
  const epochRes = parseOptionalExpectedEpoch(flags);
  if (!epochRes.ok) {
    return epochRes;
  }
  return {
    ok: true,
    command: {
      action: "bump-epoch",
      holderId,
      tier,
      ...(epochRes.expectedCurrentEpoch !== undefined
        ? { expectedCurrentEpoch: epochRes.expectedCurrentEpoch }
        : {}),
    },
  };
}

function parseCheckpointCommand(
  action: CheckpointAction,
  flags: ParsedFlags,
):
  | { readonly ok: true; readonly command: CheckpointCommand }
  | { readonly ok: false; readonly error: string } {
  if (action === "inspect") {
    return { ok: true, command: { action: "inspect" } };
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
      command: { action: "init", holderId, tier: tierRes.tier },
    };
  }
  return parseBumpEpochCommand(holderId, tierRes.tier, flags);
}

function executeCheckpointCommand(
  command: CheckpointCommand,
  store: CheckpointStore,
): RunCheckpoint {
  if (command.action === "inspect") {
    return loadCheckpoint(store);
  }
  if (command.action === "init") {
    return initCheckpoint(store, {
      holderId: command.holderId,
      tier: command.tier,
    });
  }
  return bumpLeaseEpoch(store, {
    nextHolderId: command.holderId,
    tier: command.tier,
    ...(command.expectedCurrentEpoch !== undefined
      ? { expectedCurrentEpoch: command.expectedCurrentEpoch }
      : {}),
  });
}

function requireCheckpointHeader(
  flags: ParsedFlags,
  io: CliIo,
):
  | {
      readonly ok: true;
      readonly stateRoot: string;
      readonly runId: string;
      readonly action: CheckpointAction;
    }
  | { readonly ok: false; readonly error: string } {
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
    return {
      ok: false,
      error:
        "checkpoint requires --state-root <dir> (or LINEAR_MODE_STATE_DIR), --run-id <id>, and --action init|inspect|bump-epoch",
    };
  }
  return { ok: true, stateRoot, runId, action };
}

export function handleCheckpoint(flags: ParsedFlags, io: CliIo): CliResult {
  const header = requireCheckpointHeader(flags, io);
  if (!header.ok) {
    io.stderr(`${header.error}\n`);
    return { exitCode: 1, command: "checkpoint" };
  }
  const commandRes = parseCheckpointCommand(header.action, flags);
  if (!commandRes.ok) {
    io.stderr(`${commandRes.error}\n`);
    return { exitCode: 1, command: "checkpoint" };
  }
  try {
    const paths = resolveRunStatePaths({
      runId: header.runId,
      stateRoot: header.stateRoot,
    });
    const store = createCheckpointStore({ paths });
    const checkpoint = executeCheckpointCommand(commandRes.command, store);
    io.stdout(
      `${formatCheckpointOutput(checkpoint, flags.booleans.has("--json"))}\n`,
    );
    return { exitCode: 0, command: "checkpoint" };
  } catch (error) {
    io.stderr(
      `Checkpoint ${header.action} failed: ${formatUnknownError(error)}\n`,
    );
    return { exitCode: 1, command: "checkpoint" };
  }
}
