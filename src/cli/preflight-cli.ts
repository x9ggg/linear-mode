import { loadConfigFile } from "../config/config.ts";
import type { LinearModeConfig } from "../domain/types.ts";
import { runPreflight } from "../preflight/probe.ts";
import { createHerdrPatmatTransport } from "../transport/index.ts";
import {
  type CliIo,
  type CliResult,
  type CommandSpec,
  type ParsedCommandArgs,
  resolveCwd,
  resolveEnv,
  resolveGitHubRemote,
} from "./flags.ts";

export const PREFLIGHT_COMMAND_SPEC: CommandSpec = {
  name: "preflight",
  summary: "Run zero-side-effect Preflight checks",
  options: [
    {
      kind: "string",
      flag: "--repo-id",
      placeholder: "<id>",
      description: "GitHub repository slug (owner/name)",
      required: true,
    },
    {
      kind: "string",
      flag: "--config",
      placeholder: "<json>",
      description: "Path to 5-Role config JSON",
      required: true,
    },
    {
      kind: "string",
      flag: "--worktree-parent",
      placeholder: "<dir>",
      description: "Parent directory for Ticket worktrees",
      required: true,
    },
    {
      kind: "csv",
      flag: "--trusted-parent",
      placeholder: "<dir>",
      description: "Trusted worktree parent directory (repeatable)",
      required: true,
      multi: true,
    },
    {
      kind: "string",
      flag: "--repo-dir",
      placeholder: "<dir>",
      description: "Local repository directory (defaults to cwd)",
    },
    {
      kind: "string",
      flag: "--base-branch",
      placeholder: "<branch>",
      description: "Target base branch",
      default: "main",
    },
    {
      kind: "csv",
      flag: "--skills-dir",
      placeholder: "<dir>",
      description: "Additional skills directory (repeatable)",
      multi: true,
    },
    {
      kind: "integer",
      flag: "--ack-timeout-ms",
      placeholder: "<ms>",
      description: "Transport acknowledgement timeout in ms",
      min: 1,
      default: 5000,
    },
    {
      kind: "integer",
      flag: "--reply-timeout-ms",
      placeholder: "<ms>",
      description: "Transport reply timeout in ms",
      min: 1,
      default: 10000,
    },
    {
      kind: "boolean",
      flag: "--json",
      description: "Output JSON instead of summary text",
    },
  ],
};

function resolvePreflightTransport(
  io: CliIo,
  env: Readonly<Record<string, string | undefined>>,
  ackTimeoutMs: number,
) {
  if (io.transport !== undefined) {
    return io.transport;
  }
  return createHerdrPatmatTransport({
    env,
    defaultTimeoutMs: ackTimeoutMs,
    ...(io.liveCommandRunner !== undefined
      ? { runner: io.liveCommandRunner }
      : {}),
  });
}

function buildPreflightConfig(
  args: ParsedCommandArgs,
  io: CliIo,
  config: LinearModeConfig,
) {
  const cwd = resolveCwd(io);
  const env = resolveEnv(io);
  const repoId = args.requireString("--repo-id");
  const repoDir = args.getString("--repo-dir") ?? cwd;
  const ackTimeoutMs = args.requireInteger("--ack-timeout-ms");
  const replyTimeoutMs = args.requireInteger("--reply-timeout-ms");
  const extraSkillDirs = args.getCsv("--skills-dir");
  return {
    repoId,
    repoDir,
    baseBranch: args.requireString("--base-branch"),
    config,
    worktreeParentDir: args.requireString("--worktree-parent"),
    trustedWorktreeParents: args.getCsv("--trusted-parent"),
    env,
    cwd,
    ...(extraSkillDirs.length > 0 ? { extraSkillDirs } : {}),
    timeouts: { ackTimeoutMs, replyTimeoutMs },
    branchProtectionProbe: resolveGitHubRemote(io, {
      repoId,
      cwd: repoDir,
      env,
    }),
    transport: resolvePreflightTransport(io, env, ackTimeoutMs),
    ...(io.liveCommandRunner !== undefined
      ? { commandRunner: io.liveCommandRunner }
      : {}),
  };
}

export async function handlePreflight(
  args: ParsedCommandArgs,
  io: CliIo,
): Promise<CliResult> {
  const configPath = args.requireString("--config");
  const parsedConfig = loadConfigFile(configPath);
  if (!parsedConfig.ok) {
    io.stderr(
      `Invalid config file "${configPath}": ${JSON.stringify(parsedConfig.errors)}\n`,
    );
    return { exitCode: 1, command: "preflight" };
  }
  const report = await runPreflight(
    buildPreflightConfig(args, io, parsedConfig.value),
  );
  const output = args.hasFlag("--json")
    ? JSON.stringify(report, null, 2)
    : `Preflight status: ${report.status} (findings: ${report.findings.length})`;
  io.stdout(`${output}\n`);
  return { exitCode: report.status === "blocked" ? 1 : 0, command: "preflight" };
}
