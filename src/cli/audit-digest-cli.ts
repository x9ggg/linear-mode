import {
  buildAuditDigest,
  formatAuditDigestMarkdown,
  getAuditDigestPath,
  loadAuditDigestFile,
  parseBuildAuditDigestInput,
  saveAuditDigest,
} from "../audit/digest.ts";
import { isNonEmptyString } from "../domain/guards.ts";
import { resolveRunStatePaths } from "../state/paths.ts";
import {
  type CliIo,
  type CliResult,
  type CommandSpec,
  formatUnknownError,
  type ParsedCommandArgs,
  readJsonArgFile,
  resolveStateRoot,
} from "./flags.ts";

export const AUDIT_DIGEST_COMMAND_SPEC: CommandSpec = {
  name: "audit-digest",
  summary: "Build, persist, or render redacted Audit Digest Markdown or JSON",
  usage:
    "(--input <json> [--build] [--state-root <dir>] | --state-root <dir> --run-id <id>) [--json]",
  options: [
    {
      kind: "string",
      flag: "--input",
      placeholder: "<json>",
      description: "Path to Audit Digest input or saved digest JSON",
    },
    {
      kind: "boolean",
      flag: "--build",
      description: "Build redacted Audit Digest from input JSON",
    },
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
      description: "Run identifier for loading persisted Audit Digest",
    },
    {
      kind: "boolean",
      flag: "--json",
      description: "Output JSON instead of Markdown",
    },
  ],
};

function persistBuiltAuditDigest(
  args: ParsedCommandArgs,
  io: CliIo,
  runId: string,
  digest: ReturnType<typeof buildAuditDigest>,
): string | undefined {
  const stateRoot = resolveStateRoot(args, io);
  if (!isNonEmptyString(stateRoot)) {
    return undefined;
  }
  try {
    const paths = resolveRunStatePaths({ runId, stateRoot });
    saveAuditDigest(paths, digest);
    return undefined;
  } catch (error) {
    return formatUnknownError(error);
  }
}

function handleAuditDigestBuild(
  args: ParsedCommandArgs,
  io: CliIo,
): CliResult {
  const inputPath = args.getString("--input");
  if (inputPath === undefined) {
    io.stderr("audit-digest --build requires --input <json>\n");
    return { exitCode: 1, command: "audit-digest" };
  }
  const loaded = readJsonArgFile(inputPath);
  if (!loaded.ok) {
    io.stderr(`${loaded.error}\n`);
    return { exitCode: 1, command: "audit-digest" };
  }
  const parsed = parseBuildAuditDigestInput(loaded.data);
  if (!parsed.ok) {
    io.stderr(
      `Failed to build Audit Digest from "${inputPath}": ${parsed.message}\n`,
    );
    return { exitCode: 1, command: "audit-digest" };
  }
  const digest = buildAuditDigest(parsed.value);
  const persistError = persistBuiltAuditDigest(args, io, digest.runId, digest);
  if (persistError !== undefined) {
    io.stderr(
      `Failed to build Audit Digest from "${inputPath}": ${persistError}\n`,
    );
    return { exitCode: 1, command: "audit-digest" };
  }
  const output = args.hasFlag("--json")
    ? JSON.stringify(digest, null, 2)
    : formatAuditDigestMarkdown(digest);
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "audit-digest" };
}

function resolveAuditDigestPath(
  args: ParsedCommandArgs,
  io: CliIo,
):
  | { readonly ok: true; readonly digestPath: string }
  | { readonly ok: false; readonly error: string } {
  const inputPath = args.getString("--input");
  if (inputPath !== undefined) {
    return { ok: true, digestPath: inputPath };
  }
  const runId = args.getString("--run-id");
  const stateRoot = resolveStateRoot(args, io);
  if (runId === undefined || !isNonEmptyString(stateRoot)) {
    return {
      ok: false,
      error:
        "audit-digest requires --input <file> or both --state-root <dir> and --run-id <id>",
    };
  }
  try {
    const paths = resolveRunStatePaths({ runId, stateRoot });
    return { ok: true, digestPath: getAuditDigestPath(paths) };
  } catch (error) {
    return {
      ok: false,
      error: `Failed to resolve Audit Digest path: ${formatUnknownError(error)}`,
    };
  }
}

export function handleAuditDigest(
  args: ParsedCommandArgs,
  io: CliIo,
): CliResult {
  if (args.hasFlag("--build")) {
    return handleAuditDigestBuild(args, io);
  }
  const resolved = resolveAuditDigestPath(args, io);
  if (!resolved.ok) {
    io.stderr(`${resolved.error}\n`);
    return { exitCode: 1, command: "audit-digest" };
  }
  const loaded = loadAuditDigestFile(resolved.digestPath);
  if (!loaded.ok) {
    io.stderr(
      `Failed to load Audit Digest (${loaded.code}): ${loaded.message}\n`,
    );
    return { exitCode: 1, command: "audit-digest" };
  }
  const output = args.hasFlag("--json")
    ? JSON.stringify(loaded.digest, null, 2)
    : formatAuditDigestMarkdown(loaded.digest);
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "audit-digest" };
}
