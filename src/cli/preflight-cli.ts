import { createGhRemoteAdapter } from "../adapters/live/gh-remote.ts";
import { loadConfigFile } from "../config/config.ts";
import { isNonEmptyString } from "../domain/guards.ts";
import type { LinearModeConfig } from "../domain/types.ts";
import { runPreflight } from "../preflight/probe.ts";
import { createHerdrPatmatTransport } from "../transport/herdr-adapter.ts";
import { createHerdrTransportWithRunner } from "../transport/internal/herdr-driver.ts";
import {
  type CliIo,
  type CliResult,
  parseCsvList,
  type ParsedFlags,
  parseIntegerFlagPair,
  resolveCwd,
  resolveEnv,
} from "./flags.ts";

interface PreflightParsedArgs {
  readonly repoId: string;
  readonly config: LinearModeConfig;
  readonly worktreeParentDir: string;
  readonly trustedWorktreeParents: readonly string[];
  readonly extraSkillDirs: readonly string[];
  readonly repoDir: string;
  readonly baseBranch: string;
  readonly ackTimeoutMs: number;
  readonly replyTimeoutMs: number;
}

function requirePreflightStrings(
  flags: ParsedFlags,
):
  | {
      readonly ok: true;
      readonly repoId: string;
      readonly configPath: string;
      readonly worktreeParentDir: string;
    }
  | { readonly ok: false; readonly error: string } {
  const repoId = flags.values.get("--repo-id");
  const configPath = flags.values.get("--config");
  const worktreeParentDir = flags.values.get("--worktree-parent");
  if (
    !isNonEmptyString(repoId) ||
    !isNonEmptyString(configPath) ||
    !isNonEmptyString(worktreeParentDir)
  ) {
    return {
      ok: false,
      error:
        "Missing required flags for preflight: --repo-id, --config, and --worktree-parent are required",
    };
  }
  return { ok: true, repoId, configPath, worktreeParentDir };
}

function validatePreflightFlags(flags: ParsedFlags):
  | {
      readonly ok: true;
      readonly repoId: string;
      readonly configPath: string;
      readonly worktreeParentDir: string;
      readonly trustedWorktreeParents: readonly string[];
      readonly ackTimeoutMs: number;
      readonly replyTimeoutMs: number;
    }
  | { readonly ok: false; readonly error: string } {
  const req = requirePreflightStrings(flags);
  if (!req.ok) {
    return req;
  }
  const trustedWorktreeParents = (
    flags.multiValues.get("--trusted-parent") ?? []
  ).flatMap(parseCsvList);
  if (trustedWorktreeParents.length === 0) {
    return {
      ok: false,
      error:
        "Missing required flag --trusted-parent <dir> for live CLI probe transport preflight",
    };
  }
  const timeouts = parseIntegerFlagPair(
    flags,
    { name: "--ack-timeout-ms", fallback: 5000, min: 1 },
    { name: "--reply-timeout-ms", fallback: 10000, min: 1 },
  );
  if (!timeouts.ok) {
    return timeouts;
  }
  return {
    ok: true,
    repoId: req.repoId,
    configPath: req.configPath,
    worktreeParentDir: req.worktreeParentDir,
    trustedWorktreeParents,
    ackTimeoutMs: timeouts.first,
    replyTimeoutMs: timeouts.second,
  };
}

function parsePreflightArgs(
  flags: ParsedFlags,
  io: CliIo,
):
  | { readonly ok: true; readonly args: PreflightParsedArgs }
  | { readonly ok: false; readonly error: string } {
  const validated = validatePreflightFlags(flags);
  if (!validated.ok) {
    return validated;
  }
  const parsedConfig = loadConfigFile(validated.configPath);
  if (!parsedConfig.ok) {
    return {
      ok: false,
      error: `Invalid config file "${validated.configPath}": ${JSON.stringify(parsedConfig.errors)}`,
    };
  }
  const repoDirFlag = flags.values.get("--repo-dir");
  const baseBranchFlag = flags.values.get("--base-branch");
  const extraSkillDirs = (flags.multiValues.get("--skills-dir") ?? []).flatMap(
    parseCsvList,
  );
  return {
    ok: true,
    args: {
      repoId: validated.repoId,
      config: parsedConfig.value,
      worktreeParentDir: validated.worktreeParentDir,
      trustedWorktreeParents: validated.trustedWorktreeParents,
      extraSkillDirs,
      repoDir: repoDirFlag !== undefined ? repoDirFlag : resolveCwd(io),
      baseBranch: baseBranchFlag !== undefined ? baseBranchFlag : "main",
      ackTimeoutMs: validated.ackTimeoutMs,
      replyTimeoutMs: validated.replyTimeoutMs,
    },
  };
}

export async function handlePreflight(
  flags: ParsedFlags,
  io: CliIo,
): Promise<CliResult> {
  const parsed = parsePreflightArgs(flags, io);
  if (!parsed.ok) {
    io.stderr(`${parsed.error}\n`);
    return { exitCode: 1, command: "preflight" };
  }
  const cwd = resolveCwd(io);
  const env = resolveEnv(io);
  const transport =
    io.liveCommandRunner !== undefined
      ? createHerdrTransportWithRunner(
          { env, defaultTimeoutMs: parsed.args.ackTimeoutMs },
          io.liveCommandRunner,
        )
      : createHerdrPatmatTransport({
          env,
          defaultTimeoutMs: parsed.args.ackTimeoutMs,
        });
  const branchProtectionProbe = createGhRemoteAdapter(
    { repoId: parsed.args.repoId, cwd: parsed.args.repoDir, env },
    io.liveCommandRunner,
  );
  const report = await runPreflight({
    repoId: parsed.args.repoId,
    repoDir: parsed.args.repoDir,
    baseBranch: parsed.args.baseBranch,
    config: parsed.args.config,
    worktreeParentDir: parsed.args.worktreeParentDir,
    trustedWorktreeParents: parsed.args.trustedWorktreeParents,
    env,
    cwd,
    ...(parsed.args.extraSkillDirs.length > 0
      ? { extraSkillDirs: parsed.args.extraSkillDirs }
      : {}),
    timeouts: {
      ackTimeoutMs: parsed.args.ackTimeoutMs,
      replyTimeoutMs: parsed.args.replyTimeoutMs,
    },
    branchProtectionProbe,
    transport,
  });
  const output = flags.booleans.has("--json")
    ? JSON.stringify(report, null, 2)
    : `Preflight status: ${report.status} (findings: ${report.findings.length})`;
  io.stdout(`${output}\n`);
  return { exitCode: report.status === "blocked" ? 1 : 0, command: "preflight" };
}
