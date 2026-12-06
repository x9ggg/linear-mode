import { isNonEmptyString } from "../domain/guards.ts";
import {
  createSoftHandoff,
  type HandoffPackage,
  HandoffValidationError,
  parseHandoffSynthesisPayload,
  type ParsedHardTakeoverHandoffInput,
  synthesizeHardTakeoverHandoff,
} from "../resilience/handoff.ts";
import {
  type AgentHealthClassification,
  classifyAgentHealth,
  parseAgentHealthObservation,
} from "../resilience/health.ts";
import { openRunControlPlane } from "../state/checkpoint.ts";
import {
  type CliIo,
  type CliResult,
  type CommandSpec,
  formatUnknownError,
  type ParsedCommandArgs,
  readJsonArgFile,
  resolveStateRoot,
} from "./flags.ts";

export const HEALTH_COMMAND_SPEC: CommandSpec = {
  name: "health",
  summary: "Classify agent health or synthesize redacted Handoff JSON",
  options: [
    {
      kind: "string",
      flag: "--input",
      placeholder: "<json>",
      description: "Path to agent health or Handoff payload JSON",
      required: true,
    },
    {
      kind: "boolean",
      flag: "--synthesize-handoff",
      description: "Synthesize a redacted Handoff package instead of classifying health",
    },
    {
      kind: "string",
      flag: "--state-root",
      placeholder: "<dir>",
      description: "State root directory (or LINEAR_MODE_STATE_DIR)",
    },
    {
      kind: "string",
      flag: "--workspace-dir",
      placeholder: "<dir>",
      description: "Override workspace directory for hard takeover Handoff",
    },
    {
      kind: "string",
      flag: "--resume-workspace-dir",
      placeholder: "<dir>",
      description: "Override resume workspace directory for hard takeover Handoff",
    },
    {
      kind: "boolean",
      flag: "--json",
      description: "Output JSON instead of summary text",
    },
  ],
};

function synthesizeHardTakeoverFromParsed(
  parsed: ParsedHardTakeoverHandoffInput,
  args: ParsedCommandArgs,
  io: CliIo,
): HandoffPackage {
  const stateRoot = resolveStateRoot(args, io);
  const workspaceDir =
    args.getString("--workspace-dir") ?? parsed.workspaceDir;
  if (!isNonEmptyString(stateRoot) || !isNonEmptyString(workspaceDir)) {
    throw new HandoffValidationError(
      "hard_takeover handoff requires --state-root <dir> (or LINEAR_MODE_STATE_DIR) and --workspace-dir <dir> (or payload.workspaceDir)",
    );
  }
  const resumeWorkspaceDir =
    args.getString("--resume-workspace-dir") ?? parsed.resumeWorkspaceDir;
  const controlPlane = openRunControlPlane({ runId: parsed.runId, stateRoot });
  return synthesizeHardTakeoverHandoff({
    ...parsed,
    controlPlane,
    workspaceDir,
    ...(resumeWorkspaceDir !== undefined ? { resumeWorkspaceDir } : {}),
    ...(io.liveCommandRunner !== undefined
      ? { runner: io.liveCommandRunner }
      : {}),
  });
}

function handleHealthSynthesizeHandoff(
  raw: unknown,
  inputPath: string,
  args: ParsedCommandArgs,
  io: CliIo,
): CliResult {
  try {
    const parsed = parseHandoffSynthesisPayload(raw);
    const handoff =
      parsed.mode === "soft"
        ? createSoftHandoff(parsed.input)
        : synthesizeHardTakeoverFromParsed(parsed.input, args, io);
    io.stdout(`${JSON.stringify(handoff, null, 2)}\n`);
    return { exitCode: 0, command: "health" };
  } catch (error) {
    io.stderr(
      `Failed to synthesize Handoff from "${inputPath}": ${formatUnknownError(error)}\n`,
    );
    return { exitCode: 1, command: "health" };
  }
}

function formatHealthOutput(
  classification: AgentHealthClassification,
  asJson: boolean,
): string {
  if (asJson) {
    return JSON.stringify(classification, null, 2);
  }
  if (classification.status === "healthy") {
    return `Agent health: healthy (cli=${classification.cli}, state=${classification.state})`;
  }
  if (classification.status === "soft_warning") {
    return `Agent health: soft_warning (${classification.kind}): ${classification.reason}`;
  }
  return `Agent health: hard_exhausted (${classification.reason}): ${classification.message}`;
}

export function handleHealth(args: ParsedCommandArgs, io: CliIo): CliResult {
  const inputPath = args.requireString("--input");
  const loaded = readJsonArgFile(inputPath);
  if (!loaded.ok) {
    io.stderr(`${loaded.error}\n`);
    return { exitCode: 1, command: "health" };
  }
  if (args.hasFlag("--synthesize-handoff")) {
    return handleHealthSynthesizeHandoff(loaded.data, inputPath, args, io);
  }
  try {
    const observation = parseAgentHealthObservation(loaded.data);
    const classification = classifyAgentHealth(observation);
    io.stdout(
      `${formatHealthOutput(classification, args.hasFlag("--json"))}\n`,
    );
    return {
      exitCode: classification.status === "hard_exhausted" ? 1 : 0,
      command: "health",
    };
  } catch (error) {
    io.stderr(
      `Invalid health input in "${inputPath}": ${formatUnknownError(error)}\n`,
    );
    return { exitCode: 1, command: "health" };
  }
}
