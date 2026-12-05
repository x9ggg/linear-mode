import { join } from "node:path";
import {
  buildAuditDigest,
  formatAuditDigestMarkdown,
  parseBuildAuditDigestInput,
} from "../audit/digest.ts";
import { isNonEmptyString } from "../ledger/ledger.ts";
import { loadAuditDigestFile } from "../retro/retro.ts";
import { writeJsonAtomic } from "../state/checkpoint.ts";
import { resolveRunStatePaths } from "../state/paths.ts";
import {
  type CliIo,
  type CliResult,
  formatUnknownError,
  type ParsedFlags,
  readJsonArgFile,
  resolveStateRootFlag,
} from "./flags.ts";

function persistBuiltAuditDigest(
  flags: ParsedFlags,
  io: CliIo,
  runId: string,
  digest: ReturnType<typeof buildAuditDigest>,
): string | undefined {
  const stateRoot = resolveStateRootFlag(flags, io);
  if (!isNonEmptyString(stateRoot)) {
    return undefined;
  }
  try {
    const paths = resolveRunStatePaths({ runId, stateRoot });
    writeJsonAtomic(join(paths.runDir, "audit-digest.json"), digest);
    return undefined;
  } catch (error) {
    return formatUnknownError(error);
  }
}

function handleAuditDigestBuild(flags: ParsedFlags, io: CliIo): CliResult {
  const inputPath = flags.values.get("--input");
  if (!isNonEmptyString(inputPath)) {
    io.stderr("audit-digest --build requires --input <json>\n");
    return { exitCode: 1, command: "audit-digest" };
  }
  const loaded = readJsonArgFile(inputPath, io);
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
  const persistError = persistBuiltAuditDigest(flags, io, digest.runId, digest);
  if (persistError !== undefined) {
    io.stderr(
      `Failed to build Audit Digest from "${inputPath}": ${persistError}\n`,
    );
    return { exitCode: 1, command: "audit-digest" };
  }
  const output = flags.booleans.has("--json")
    ? JSON.stringify(digest, null, 2)
    : formatAuditDigestMarkdown(digest);
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "audit-digest" };
}

function resolveAuditDigestPath(
  flags: ParsedFlags,
  io: CliIo,
):
  | { readonly ok: true; readonly digestPath: string }
  | { readonly ok: false; readonly error: string } {
  const inputPath = flags.values.get("--input");
  if (isNonEmptyString(inputPath)) {
    return { ok: true, digestPath: inputPath };
  }
  const runId = flags.values.get("--run-id");
  const stateRoot = resolveStateRootFlag(flags, io);
  if (!isNonEmptyString(runId) || !isNonEmptyString(stateRoot)) {
    return {
      ok: false,
      error:
        "audit-digest requires --input <file> or both --state-root <dir> and --run-id <id>",
    };
  }
  const paths = resolveRunStatePaths({ runId, stateRoot });
  return { ok: true, digestPath: join(paths.runDir, "audit-digest.json") };
}

export function handleAuditDigest(flags: ParsedFlags, io: CliIo): CliResult {
  if (flags.booleans.has("--build")) {
    return handleAuditDigestBuild(flags, io);
  }
  const resolved = resolveAuditDigestPath(flags, io);
  if (!resolved.ok) {
    io.stderr(`${resolved.error}\n`);
    return { exitCode: 1, command: "audit-digest" };
  }
  const loaded = loadAuditDigestFile(resolved.digestPath);
  if (!loaded.ok) {
    io.stderr(`Failed to load Audit Digest (${loaded.code}): ${loaded.message}\n`);
    return { exitCode: 1, command: "audit-digest" };
  }
  const output = flags.booleans.has("--json")
    ? JSON.stringify(loaded.digest, null, 2)
    : formatAuditDigestMarkdown(loaded.digest);
  io.stdout(`${output}\n`);
  return { exitCode: 0, command: "audit-digest" };
}
