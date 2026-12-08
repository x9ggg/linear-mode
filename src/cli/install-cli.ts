import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findInvalidSkillName,
  installLinearMode,
  type InstallLinearModeOptions,
  type InstallLinearModeResult,
  loadInstallManifest,
  resolveDefaultManifestPath,
  type SkillInstallMode,
  type UninstallLinearModeOptions,
  type UninstallLinearModeResult,
  uninstallLinearMode,
  upgradeLinearMode,
  type UpgradeLinearModeOptions,
  type UpgradeLinearModeResult,
} from "../install/installer.ts";
import { selectAgentsInteractively } from "../install/selector.ts";
import {
  type AgentSkillTargetId,
  defaultTargetsFromDetected,
  type DetectedAgentTarget,
  detectInstalledAgents,
  normalizeAgentTargetToken,
  resolveHomeDir,
  resolveTargetIds,
  validateAgentTargetTokens,
} from "../install/targets.ts";
import {
  type CliIo,
  type CliResult,
  type CommandSpec,
  type ParsedCommandArgs,
  resolveCwd,
  resolveEnv,
} from "./flags.ts";

const INSTALL_SCOPES = ["global", "project"] as const;
const INSTALL_MODES = ["symlink", "copy"] as const;
const DEFAULT_REPO_ROOT = resolve(
  fileURLToPath(new URL("../../", import.meta.url)),
);

export const INSTALL_COMMAND_SPEC: CommandSpec = {
  name: "install",
  summary: "Detect installed Agents and install Linear Mode skills + CLI shim",
  options: [
    {
      kind: "csv",
      flag: "--agents",
      placeholder: "<csv>",
      description:
        "Target agents (claude,codex,cursor,agy,gemini,opencode,kimi,agents,detected,all)",
      multi: true,
    },
    {
      kind: "boolean",
      flag: "--all",
      description: "Install skills into all supported Agents",
    },
    {
      kind: "boolean",
      flag: "--yes",
      description:
        "Non-interactive mode: install into all locally detected Agents",
    },
    {
      kind: "enum",
      flag: "--scope",
      values: INSTALL_SCOPES,
      default: "global",
      description: "Install skills globally or into a single project",
    },
    {
      kind: "string",
      flag: "--project-dir",
      placeholder: "<dir>",
      description: "Project directory when --scope project is set",
    },
    {
      kind: "enum",
      flag: "--mode",
      values: INSTALL_MODES,
      default: "symlink",
      description: "Skill deployment strategy",
    },
    {
      kind: "csv",
      flag: "--skills",
      placeholder: "<csv>",
      description: "Subset of skills to install (default: all repo skills)",
      multi: true,
    },
    {
      kind: "string",
      flag: "--repo-dir",
      placeholder: "<dir>",
      description: "Source Linear Mode repository directory",
    },
    {
      kind: "string",
      flag: "--bin-dir",
      placeholder: "<dir>",
      description: "Directory for the global linear-mode CLI shim",
    },
    {
      kind: "boolean",
      flag: "--no-bin",
      description: "Skip installing the global linear-mode CLI shim",
    },
    {
      kind: "boolean",
      flag: "--force",
      description: "Overwrite existing unmanaged skill folders or CLI shim",
    },
    {
      kind: "boolean",
      flag: "--list-agents",
      description: "List detected Agents and skill paths without modifying disk",
    },
    {
      kind: "boolean",
      flag: "--json",
      description: "Output JSON instead of summary text",
    },
  ],
};

export const UPGRADE_COMMAND_SPEC: CommandSpec = {
  name: "upgrade",
  summary: "Pull latest Linear Mode updates and re-sync installed Agent skills",
  options: [
    {
      kind: "string",
      flag: "--repo-dir",
      placeholder: "<dir>",
      description: "Managed Linear Mode repository directory",
    },
    {
      kind: "string",
      flag: "--ref",
      placeholder: "<ref>",
      description: "Optional branch or tag to upgrade to",
    },
    {
      kind: "csv",
      flag: "--agents",
      placeholder: "<csv>",
      description: "Override target Agents during upgrade",
      multi: true,
    },
    {
      kind: "boolean",
      flag: "--reconfigure",
      description: "Re-open interactive Agent selection during upgrade",
    },
    {
      kind: "enum",
      flag: "--mode",
      values: INSTALL_MODES,
      description: "Override skill deployment strategy (symlink or copy)",
    },
    {
      kind: "csv",
      flag: "--skills",
      placeholder: "<csv>",
      description: "Subset of skills to sync",
      multi: true,
    },
    {
      kind: "string",
      flag: "--bin-dir",
      placeholder: "<dir>",
      description: "Directory for the global linear-mode CLI shim",
    },
    {
      kind: "boolean",
      flag: "--no-bin",
      description: "Skip refreshing the global linear-mode CLI shim",
    },
    {
      kind: "boolean",
      flag: "--skip-pull",
      description: "Skip git fetch/pull and only re-sync skills and CLI shim",
    },
    {
      kind: "boolean",
      flag: "--force",
      description: "Overwrite existing unmanaged skill folders or CLI shim",
    },
    {
      kind: "boolean",
      flag: "--json",
      description: "Output JSON instead of summary text",
    },
  ],
};

export const UNINSTALL_COMMAND_SPEC: CommandSpec = {
  name: "uninstall",
  summary: "Remove managed Linear Mode skills and CLI shim from Agents",
  options: [
    {
      kind: "csv",
      flag: "--agents",
      placeholder: "<csv>",
      description:
        "Target agents (claude,codex,cursor,agy,gemini,opencode,kimi,agents,detected,all)",
      multi: true,
    },
    {
      kind: "boolean",
      flag: "--all",
      description: "Uninstall skills from all supported Agents",
    },
    {
      kind: "enum",
      flag: "--scope",
      values: INSTALL_SCOPES,
      default: "global",
      description: "Uninstall skills globally or from a single project",
    },
    {
      kind: "string",
      flag: "--project-dir",
      placeholder: "<dir>",
      description: "Project directory when --scope project is set",
    },
    {
      kind: "csv",
      flag: "--skills",
      placeholder: "<csv>",
      description: "Subset of skills to uninstall (default: all managed skills)",
      multi: true,
    },
    {
      kind: "string",
      flag: "--bin-dir",
      placeholder: "<dir>",
      description: "Directory containing the global linear-mode CLI shim",
    },
    {
      kind: "boolean",
      flag: "--keep-bin",
      description: "Keep the global linear-mode CLI shim",
    },
    {
      kind: "boolean",
      flag: "--dry-run",
      description: "Preview uninstall actions without modifying disk",
    },
    {
      kind: "boolean",
      flag: "--json",
      description: "Output JSON instead of summary text",
    },
  ],
};

function formatDetectedAgentsText(
  detected: readonly DetectedAgentTarget[],
  scope: "global" | "project",
): string {
  const lines = [`Detected Agents (scope: ${scope}):`];
  for (const target of detected) {
    const badge = target.detected
      ? `detected (${target.detectedBy.join("+")})`
      : "not detected";
    const dir =
      scope === "global" ? target.globalSkillsDir : target.projectSkillsDir;
    lines.push(
      `  ${target.id.padEnd(10)} ${target.displayName.padEnd(20)} ${dir} [${badge}]`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatInstallSuccessText(
  result: Extract<InstallLinearModeResult, { readonly ok: true }>,
): string {
  const lines = [
    `Linear Mode skills synced (${result.scope}, mode: ${result.mode})`,
    `Skills: ${result.skills.join(", ")}`,
    `Agents: ${result.agents.join(", ")}`,
  ];
  for (const rec of result.records) {
    lines.push(`  [${rec.status}] ${rec.agent}/${rec.skill} -> ${rec.destPath}`);
  }
  if (result.shim !== undefined) {
    lines.push(`CLI shim: [${result.shim.status}] ${result.shim.path}`);
    if (!result.shim.pathConfigured) {
      lines.push(
        `PATH hint: add "${resolve(result.shim.path, "..")}" to your PATH (e.g. export PATH="$HOME/.local/bin:$PATH")`,
      );
    }
  }
  if (result.conflicts.length === 0) {
    lines.push(
      "Next: run /setup-linear-mode in your Agent, or run `linear-mode upgrade` anytime to stay up to date.",
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatShortSha(sha: string | undefined): string {
  return sha !== undefined ? sha.slice(0, 7) : "unknown";
}

function formatUpgradeSuccessText(
  result: Extract<UpgradeLinearModeResult, { readonly ok: true }>,
): string {
  const lines: string[] = [];
  if (result.skippedPull) {
    lines.push(`Linear Mode re-synced from ${result.repoDir} (git pull skipped)`);
  } else if (result.repoUpdated) {
    lines.push(
      `Linear Mode upgraded: ${formatShortSha(result.previousCommit)} -> ${formatShortSha(result.currentCommit)}`,
    );
  } else {
    lines.push(
      `Linear Mode is already up to date (${formatShortSha(result.currentCommit)})`,
    );
  }
  lines.push(formatInstallSuccessText(result.install).trimEnd());
  return `${lines.join("\n")}\n`;
}

function validateExclusiveAgentsFlag(
  args: ParsedCommandArgs,
  exclusiveFlag: string,
): string | undefined {
  if (args.hasFlag(exclusiveFlag) && args.hasCsvFlag("--agents")) {
    return `Cannot combine ${exclusiveFlag} with --agents`;
  }
  if (args.hasCsvFlag("--agents")) {
    const valid = validateAgentTargetTokens(args.getCsv("--agents"));
    if (!valid.ok) {
      return valid.error;
    }
  }
  return undefined;
}

type AgentChoiceResult =
  | { readonly ok: true; readonly agents: readonly AgentSkillTargetId[] }
  | { readonly ok: false; readonly cancelled: boolean; readonly error?: string };

function resolveExplicitAgents(
  tokens: readonly string[],
  detected: readonly DetectedAgentTarget[],
): AgentChoiceResult {
  const resolved = resolveTargetIds(tokens, detected);
  return resolved.ok
    ? { ok: true, agents: resolved.targets }
    : { ok: false, cancelled: false, error: resolved.error };
}

async function resolveInstallAgents(params: {
  readonly args: ParsedCommandArgs;
  readonly detected: readonly DetectedAgentTarget[];
  readonly scope: "global" | "project";
  readonly homeDir: string;
  readonly io: CliIo;
}): Promise<AgentChoiceResult> {
  if (params.args.hasFlag("--all")) {
    return resolveExplicitAgents(["all"], params.detected);
  }
  if (params.args.hasCsvFlag("--agents")) {
    return resolveExplicitAgents(params.args.getCsv("--agents"), params.detected);
  }
  if (params.args.hasFlag("--yes") || params.args.hasFlag("--json")) {
    return { ok: true, agents: defaultTargetsFromDetected(params.detected) };
  }
  const picked = await selectAgentsInteractively({
    detected: params.detected,
    scope: params.scope,
    homeDir: params.homeDir,
    ...(params.io.stdin !== undefined ? { stdin: params.io.stdin } : {}),
    stdout: params.io.stdout,
  });
  return picked.ok
    ? { ok: true, agents: picked.selected }
    : { ok: false, cancelled: true };
}

function reportConflictsAndFinish(
  command: "install" | "upgrade",
  conflicts: readonly string[],
  io: CliIo,
): CliResult {
  for (const conflict of conflicts) {
    io.stderr(`Conflict: ${conflict}\n`);
  }
  return { exitCode: conflicts.length > 0 ? 1 : 0, command };
}

function emitInstallOutcome(
  result: InstallLinearModeResult,
  asJson: boolean,
  io: CliIo,
): CliResult {
  if (!result.ok) {
    io.stderr(`Install failed (${result.reason}): ${result.message}\n`);
    return { exitCode: 1, command: "install" };
  }
  io.stdout(
    asJson
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatInstallSuccessText(result),
  );
  return reportConflictsAndFinish("install", result.conflicts, io);
}

function buildInstallOptionsFromArgs(params: {
  readonly args: ParsedCommandArgs;
  readonly agents: readonly AgentSkillTargetId[];
  readonly scope: "global" | "project";
  readonly projectDir: string;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): InstallLinearModeOptions {
  const mode: SkillInstallMode = params.args.requireEnum("--mode", INSTALL_MODES);
  const binDir = params.args.getString("--bin-dir");
  const skills = params.args.hasCsvFlag("--skills")
    ? params.args.getCsv("--skills")
    : undefined;
  return {
    repoRoot: params.args.getString("--repo-dir") ?? DEFAULT_REPO_ROOT,
    agents: params.agents,
    scope: params.scope,
    projectDir: params.projectDir,
    homeDir: params.homeDir,
    mode,
    env: params.env,
    installBin: !params.args.hasFlag("--no-bin"),
    force: params.args.hasFlag("--force"),
    ...(binDir !== undefined ? { binDir } : {}),
    ...(skills !== undefined ? { skills } : {}),
  };
}

export async function handleInstall(
  args: ParsedCommandArgs,
  io: CliIo,
): Promise<CliResult> {
  const preError = validateExclusiveAgentsFlag(args, "--all");
  if (preError !== undefined) {
    io.stderr(`Install failed: ${preError}\n`);
    return { exitCode: 1, command: "install" };
  }
  const env = resolveEnv(io);
  const homeDir = resolveHomeDir(env);
  const scope = args.requireEnum("--scope", INSTALL_SCOPES);
  const projectDir = args.getString("--project-dir") ?? resolveCwd(io);
  const detected = await detectAgentsForIo(io, { homeDir, projectDir });

  if (args.hasFlag("--list-agents")) {
    const text = args.hasFlag("--json")
      ? `${JSON.stringify({ scope, agents: detected }, null, 2)}\n`
      : formatDetectedAgentsText(detected, scope);
    io.stdout(text);
    return { exitCode: 0, command: "install" };
  }

  const chosen = await resolveInstallAgents({
    args,
    detected,
    scope,
    homeDir,
    io,
  });
  if (!chosen.ok) {
    io.stderr(
      chosen.cancelled
        ? "Install cancelled by user.\n"
        : `Install failed: ${chosen.error ?? "no agents selected"}\n`,
    );
    return { exitCode: 1, command: "install" };
  }

  const result = installLinearMode(
    buildInstallOptionsFromArgs({
      args,
      agents: chosen.agents,
      scope,
      projectDir,
      homeDir,
      env,
    }),
  );
  return emitInstallOutcome(result, args.hasFlag("--json"), io);
}

async function promptReconfigureAgents(params: {
  readonly detected: readonly DetectedAgentTarget[];
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly io: CliIo;
}): Promise<AgentChoiceResult> {
  const manifest = loadInstallManifest(
    resolveDefaultManifestPath(params.homeDir, params.env),
  );
  const picked = await selectAgentsInteractively({
    detected: params.detected,
    scope: "global",
    homeDir: params.homeDir,
    ...(manifest !== undefined ? { initialSelected: manifest.agents } : {}),
    ...(params.io.stdin !== undefined ? { stdin: params.io.stdin } : {}),
    stdout: params.io.stdout,
  });
  return picked.ok
    ? { ok: true, agents: picked.selected }
    : { ok: false, cancelled: true };
}

async function resolveUpgradeSelectedAgents(params: {
  readonly args: ParsedCommandArgs;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly io: CliIo;
}): Promise<
  | { readonly ok: true; readonly agents?: readonly AgentSkillTargetId[] }
  | { readonly ok: false; readonly cancelled: boolean; readonly error?: string }
> {
  const hasAgents = params.args.hasCsvFlag("--agents");
  if (!hasAgents && !params.args.hasFlag("--reconfigure")) {
    return { ok: true };
  }
  const detected = await detectAgentsForIo(params.io, {
    homeDir: params.homeDir,
  });
  if (hasAgents) {
    return resolveExplicitAgents(params.args.getCsv("--agents"), detected);
  }
  return promptReconfigureAgents({
    detected,
    homeDir: params.homeDir,
    env: params.env,
    io: params.io,
  });
}

function collectUpgradePathOverrides(
  args: ParsedCommandArgs,
): Pick<UpgradeLinearModeOptions, "repoDir" | "ref" | "mode" | "binDir"> {
  const repoDir = args.getString("--repo-dir");
  const ref = args.getString("--ref");
  const mode = args.getEnum("--mode", INSTALL_MODES);
  const binDir = args.getString("--bin-dir");
  return {
    ...(repoDir !== undefined ? { repoDir } : {}),
    ...(ref !== undefined ? { ref } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(binDir !== undefined ? { binDir } : {}),
  };
}

function buildUpgradeOptionsFromArgs(params: {
  readonly args: ParsedCommandArgs;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly agents: readonly AgentSkillTargetId[] | undefined;
  readonly io: CliIo;
}): UpgradeLinearModeOptions {
  const skills = params.args.hasCsvFlag("--skills")
    ? params.args.getCsv("--skills")
    : undefined;
  return {
    homeDir: params.homeDir,
    env: params.env,
    skipPull: params.args.hasFlag("--skip-pull"),
    installBin: !params.args.hasFlag("--no-bin"),
    force: params.args.hasFlag("--force"),
    ...collectUpgradePathOverrides(params.args),
    ...(params.agents !== undefined ? { agents: params.agents } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(params.io.liveCommandRunner !== undefined
      ? { runner: params.io.liveCommandRunner }
      : {}),
  };
}

function emitUpgradeOutcome(
  result: UpgradeLinearModeResult,
  asJson: boolean,
  io: CliIo,
): CliResult {
  if (!result.ok) {
    io.stderr(`Upgrade failed (${result.reason}): ${result.message}\n`);
    return { exitCode: 1, command: "upgrade" };
  }
  io.stdout(
    asJson
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatUpgradeSuccessText(result),
  );
  return reportConflictsAndFinish("upgrade", result.install.conflicts, io);
}

export async function handleUpgrade(
  args: ParsedCommandArgs,
  io: CliIo,
): Promise<CliResult> {
  const preError = validateExclusiveAgentsFlag(args, "--reconfigure");
  if (preError !== undefined) {
    io.stderr(`Upgrade failed: ${preError}\n`);
    return { exitCode: 1, command: "upgrade" };
  }
  const env = resolveEnv(io);
  const homeDir = resolveHomeDir(env);
  const chosen = await resolveUpgradeSelectedAgents({
    args,
    homeDir,
    env,
    io,
  });
  if (!chosen.ok) {
    io.stderr(
      chosen.cancelled
        ? "Upgrade cancelled by user.\n"
        : `Upgrade failed: ${chosen.error ?? "invalid agent selection"}\n`,
    );
    return { exitCode: 1, command: "upgrade" };
  }
  const result = await upgradeLinearMode(
    buildUpgradeOptionsFromArgs({
      args,
      homeDir,
      env,
      agents: chosen.agents,
      io,
    }),
  );
  return emitUpgradeOutcome(result, args.hasFlag("--json"), io);
}

type UninstallSuccess = Extract<
  UninstallLinearModeResult,
  { readonly ok: true }
>;

function formatUninstallManifestLine(
  result: UninstallSuccess,
): string | undefined {
  if (result.manifestPath === undefined) {
    return undefined;
  }
  if (result.dryRun) {
    return `Manifest: [dry-run] ${result.manifestPath} left untouched`;
  }
  const status = result.manifestRemoved
    ? "removed"
    : result.manifestUpdated
      ? "updated"
      : "kept";
  return `Manifest: [${status}] ${result.manifestPath}`;
}

function formatUninstallSuccessText(result: UninstallSuccess): string {
  const badge = result.dryRun ? " [dry-run]" : "";
  const lines = [
    `Linear Mode uninstall (${result.scope})${badge}`,
    `Agents: ${result.agents.join(", ")}`,
  ];
  for (const rec of result.records) {
    const note = rec.message !== undefined ? ` (${rec.message})` : "";
    lines.push(
      `  [${rec.status}] ${rec.agent}/${rec.skill} -> ${rec.destPath}${note}`,
    );
  }
  if (result.shim !== undefined) {
    lines.push(`CLI shim: [${result.shim.status}] ${result.shim.path}`);
  }
  const manifestLine = formatUninstallManifestLine(result);
  if (manifestLine !== undefined) {
    lines.push(manifestLine);
  }
  return `${lines.join("\n")}\n`;
}

type UninstallFailureReason =
  | Extract<UninstallLinearModeResult, { readonly ok: false }>["reason"]
  | "invalid_agents";

function emitUninstallFailure(
  reason: UninstallFailureReason,
  message: string,
  io: CliIo,
): CliResult {
  io.stderr(`Uninstall failed (${reason}): ${message}\n`);
  return { exitCode: 1, command: "uninstall" };
}

function validateUninstallPreconditions(
  args: ParsedCommandArgs,
):
  | { readonly reason: UninstallFailureReason; readonly message: string }
  | undefined {
  const preError = validateExclusiveAgentsFlag(args, "--all");
  if (preError !== undefined) {
    return { reason: "invalid_agents", message: preError };
  }
  const invalidSkill = findInvalidSkillName(
    args.hasCsvFlag("--skills") ? args.getCsv("--skills") : undefined,
  );
  if (invalidSkill !== undefined) {
    return {
      reason: "invalid_skill",
      message: `Invalid skill name ${JSON.stringify(invalidSkill)}: must be a single path segment.`,
    };
  }
  return undefined;
}

function emitUninstallOutcome(
  result: UninstallLinearModeResult,
  asJson: boolean,
  io: CliIo,
): CliResult {
  if (!result.ok) {
    return emitUninstallFailure(result.reason, result.message, io);
  }
  io.stdout(
    asJson
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatUninstallSuccessText(result),
  );
  return { exitCode: 0, command: "uninstall" };
}

async function detectAgentsForIo(
  io: CliIo,
  params: { readonly homeDir: string; readonly projectDir?: string },
): Promise<readonly DetectedAgentTarget[]> {
  return detectInstalledAgents({
    homeDir: params.homeDir,
    ...(params.projectDir !== undefined ? { projectDir: params.projectDir } : {}),
    ...(io.liveCommandRunner !== undefined ? { runner: io.liveCommandRunner } : {}),
  });
}

async function resolveUninstallAgentTargets(params: {
  readonly args: ParsedCommandArgs;
  readonly homeDir: string;
  readonly projectDir: string;
  readonly io: CliIo;
}): Promise<AgentChoiceResult> {
  const { args, io } = params;
  if (args.hasFlag("--all")) {
    return resolveExplicitAgents(["all"], []);
  }
  if (!args.hasCsvFlag("--agents")) {
    return { ok: true, agents: [] };
  }
  const tokens = args.getCsv("--agents");
  const detected = tokens.some(
    (token) => normalizeAgentTargetToken(token) === "detected",
  )
    ? await detectAgentsForIo(io, {
        homeDir: params.homeDir,
        projectDir: params.projectDir,
      })
    : [];
  return resolveExplicitAgents(tokens, detected);
}

function buildUninstallOptionsFromArgs(params: {
  readonly args: ParsedCommandArgs;
  readonly agents: readonly AgentSkillTargetId[];
  readonly projectDir: string;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): UninstallLinearModeOptions {
  const { args } = params;
  const binDir = args.getString("--bin-dir");
  return {
    scope: args.requireEnum("--scope", INSTALL_SCOPES),
    projectDir: params.projectDir,
    homeDir: params.homeDir,
    env: params.env,
    keepBin: args.hasFlag("--keep-bin"),
    dryRun: args.hasFlag("--dry-run"),
    ...(params.agents.length > 0 ? { agents: params.agents } : {}),
    ...(args.hasCsvFlag("--skills") ? { skills: args.getCsv("--skills") } : {}),
    ...(binDir !== undefined ? { binDir } : {}),
  };
}

export async function handleUninstall(
  args: ParsedCommandArgs,
  io: CliIo,
): Promise<CliResult> {
  const preFailure = validateUninstallPreconditions(args);
  if (preFailure !== undefined) {
    return emitUninstallFailure(preFailure.reason, preFailure.message, io);
  }
  const env = resolveEnv(io);
  const homeDir = resolveHomeDir(env);
  const projectDir = args.getString("--project-dir") ?? resolveCwd(io);
  const chosen = await resolveUninstallAgentTargets({
    args,
    homeDir,
    projectDir,
    io,
  });
  if (!chosen.ok) {
    return emitUninstallFailure(
      "invalid_agents",
      chosen.error ?? "invalid agent selection",
      io,
    );
  }
  const result = uninstallLinearMode(
    buildUninstallOptionsFromArgs({
      args,
      agents: chosen.agents,
      projectDir,
      homeDir,
      env,
    }),
  );
  return emitUninstallOutcome(result, args.hasFlag("--json"), io);
}
