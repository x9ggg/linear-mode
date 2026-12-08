import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  gitRevParse,
  gitStatusPorcelainZ,
  type LiveCommandRunner,
  runGitCommand,
  summarizeCommandFailure,
} from "../adapters/live/runner.ts";
import {
  serializeCanonicalJson,
  writeFileIdempotentAtomic,
} from "../config/config.ts";
import { isNonEmptyString, isPlainRecord } from "../domain/guards.ts";
import {
  type CliShimResult,
  installCliShim,
  installSingleSkillTarget,
  listManagedSkillNames,
  type RemoveCliShimResult,
  type RemoveOutcome,
  type RemoveStatus,
  removeManagedCliShim,
  removeManagedSkillTarget,
  type SkillInstallMode,
  type SkillInstallStatus,
} from "./internal/fs-ops.ts";
import {
  AGENT_SKILL_TARGET_IDS,
  type AgentSkillTargetId,
  defaultTargetsFromDetected,
  detectInstalledAgents,
  getAgentSkillTargetSpec,
  normalizeAgentTargetToken,
  resolveHomeDir,
} from "./targets.ts";

export type { CliShimResult, SkillInstallMode, SkillInstallStatus };

export interface DiscoveredSkill {
  readonly name: string;
  readonly sourceDir: string;
}

export interface InstallManifest {
  readonly schemaVersion: 1;
  readonly installHome: string;
  readonly binDir: string;
  readonly mode: SkillInstallMode;
  readonly agents: readonly AgentSkillTargetId[];
  readonly skills: readonly string[];
  readonly updatedAt: string;
}

export interface InstalledSkillRecord {
  readonly agent: AgentSkillTargetId;
  readonly displayName: string;
  readonly skill: string;
  readonly sourceDir: string;
  readonly destPath: string;
  readonly mode: SkillInstallMode;
  readonly status: SkillInstallStatus;
  readonly message?: string;
}

export interface InstallLinearModeOptions {
  readonly repoRoot: string;
  readonly agents: readonly AgentSkillTargetId[];
  readonly scope?: "global" | "project";
  readonly projectDir?: string;
  readonly homeDir?: string;
  readonly mode?: SkillInstallMode;
  readonly skills?: readonly string[];
  readonly binDir?: string;
  readonly installBin?: boolean;
  readonly manifestPath?: string;
  readonly force?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
}

export type InstallLinearModeResult =
  | {
      readonly ok: true;
      readonly repoRoot: string;
      readonly scope: "global" | "project";
      readonly mode: SkillInstallMode;
      readonly agents: readonly AgentSkillTargetId[];
      readonly skills: readonly string[];
      readonly records: readonly InstalledSkillRecord[];
      readonly shim?: CliShimResult;
      readonly manifestPath?: string;
      readonly conflicts: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason:
        | "missing_repo_skills"
        | "unknown_skill"
        | "no_agents_selected";
      readonly message: string;
    };

export interface UpgradeLinearModeOptions {
  readonly repoDir?: string;
  readonly ref?: string;
  readonly agents?: readonly AgentSkillTargetId[];
  readonly mode?: SkillInstallMode;
  readonly skills?: readonly string[];
  readonly homeDir?: string;
  readonly binDir?: string;
  readonly installBin?: boolean;
  readonly manifestPath?: string;
  readonly skipPull?: boolean;
  readonly force?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly runner?: LiveCommandRunner;
  readonly now?: () => Date;
}

export type UpgradeLinearModeResult =
  | {
      readonly ok: true;
      readonly repoDir: string;
      readonly skippedPull: boolean;
      readonly previousCommit?: string;
      readonly currentCommit?: string;
      readonly repoUpdated: boolean;
      readonly install: Extract<InstallLinearModeResult, { readonly ok: true }>;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "repo_not_found"
        | "dirty_worktree"
        | "git_upgrade_failed"
        | "install_failed";
      readonly message: string;
    };

function readTrimmedEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string | undefined,
): string | undefined {
  if (key === undefined || env === undefined) {
    return undefined;
  }
  const value = env[key]?.trim();
  return value !== undefined && value !== "" ? value : undefined;
}

function resolveManagedPath(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  spec: {
    readonly overrideEnvKey?: string;
    readonly xdgEnvKey?: string;
    readonly fallbackBaseRel: string;
    readonly suffixRel?: string;
  },
): string {
  const direct = readTrimmedEnv(env, spec.overrideEnvKey);
  if (direct !== undefined) {
    return resolve(direct);
  }
  const base =
    readTrimmedEnv(env, spec.xdgEnvKey) ?? join(homeDir, spec.fallbackBaseRel);
  return resolve(
    spec.suffixRel !== undefined ? join(base, spec.suffixRel) : base,
  );
}

export function resolveDefaultManifestPath(
  homeDir: string,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  return resolveManagedPath(homeDir, env, {
    xdgEnvKey: "XDG_CONFIG_HOME",
    fallbackBaseRel: ".config",
    suffixRel: "linear-mode/install-manifest.json",
  });
}

function discoverRepoSkills(repoRoot: string): readonly DiscoveredSkill[] {
  const skillsRoot = join(resolve(repoRoot), "skills");
  if (!existsSync(skillsRoot)) {
    return [];
  }
  const entries = readdirSync(skillsRoot, { withFileTypes: true }).sort(
    (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  const discovered: DiscoveredSkill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const sourceDir = join(skillsRoot, entry.name);
    if (existsSync(join(sourceDir, "SKILL.md"))) {
      discovered.push({ name: entry.name, sourceDir });
    }
  }
  return discovered;
}

function toConcreteAgentId(item: unknown): AgentSkillTargetId | undefined {
  if (typeof item !== "string") {
    return undefined;
  }
  const normalized = normalizeAgentTargetToken(item);
  if (
    normalized === undefined ||
    normalized === "all" ||
    normalized === "detected"
  ) {
    return undefined;
  }
  return normalized;
}

function parseManifestAgents(raw: unknown): readonly AgentSkillTargetId[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const agents: AgentSkillTargetId[] = [];
  const seen = new Set<AgentSkillTargetId>();
  for (const item of raw) {
    const concrete = toConcreteAgentId(item);
    if (concrete !== undefined && !seen.has(concrete)) {
      seen.add(concrete);
      agents.push(concrete);
    }
  }
  return agents;
}

const SAFE_SKILL_NAME = /^[A-Za-z0-9._-]+$/;

function isSafeSkillName(name: unknown): name is string {
  if (typeof name !== "string" || !SAFE_SKILL_NAME.test(name)) {
    return false;
  }
  if (name === "." || name === "..") {
    return false;
  }
  const base = resolve("/skills-base");
  return dirname(resolve(base, name)) === base;
}

function parseManifestSkills(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is string => isSafeSkillName(item));
}

function readManifestCoreStrings(raw: Record<string, unknown>):
  | {
      readonly installHome: string;
      readonly binDir: string;
      readonly updatedAt: string;
      readonly mode: SkillInstallMode;
    }
  | undefined {
  const mode = raw.mode;
  if (mode !== "symlink" && mode !== "copy") {
    return undefined;
  }
  if (
    !isNonEmptyString(raw.installHome) ||
    !isNonEmptyString(raw.binDir) ||
    !isNonEmptyString(raw.updatedAt)
  ) {
    return undefined;
  }
  return {
    installHome: raw.installHome,
    binDir: raw.binDir,
    updatedAt: raw.updatedAt,
    mode,
  };
}

function parseManifestObject(raw: unknown): InstallManifest | undefined {
  if (!isPlainRecord(raw) || raw.schemaVersion !== 1) {
    return undefined;
  }
  const core = readManifestCoreStrings(raw);
  if (core === undefined) {
    return undefined;
  }
  const agents = parseManifestAgents(raw.agents);
  if (agents.length === 0) {
    return undefined;
  }
  return {
    schemaVersion: 1,
    ...core,
    agents,
    skills: parseManifestSkills(raw.skills),
  };
}

export function loadInstallManifest(
  manifestPath: string,
): InstallManifest | undefined {
  if (!existsSync(manifestPath)) {
    return undefined;
  }
  try {
    return parseManifestObject(JSON.parse(readFileSync(manifestPath, "utf8")));
  } catch {
    return undefined;
  }
}

function filterRequestedSkills(
  available: readonly DiscoveredSkill[],
  requested: readonly string[] | undefined,
):
  | { readonly ok: true; readonly skills: readonly DiscoveredSkill[] }
  | { readonly ok: false; readonly message: string } {
  if (requested === undefined || requested.length === 0) {
    return { ok: true, skills: available };
  }
  const byName = new Map(available.map((skill) => [skill.name, skill]));
  const selected: DiscoveredSkill[] = [];
  const seen = new Set<string>();
  for (const rawName of requested) {
    const trimmed = rawName.trim();
    const matched = byName.get(trimmed);
    if (matched === undefined) {
      const names = available.map((skill) => skill.name).join(", ");
      return {
        ok: false,
        message: `Unknown skill "${rawName}". Available skills: ${names}`,
      };
    }
    if (!seen.has(matched.name)) {
      seen.add(matched.name);
      selected.push(matched);
    }
  }
  return { ok: true, skills: selected };
}

function resolveSkillsDirForTarget(
  agent: AgentSkillTargetId,
  scope: "global" | "project",
  homeDir: string,
  projectDir: string,
): string {
  const spec = getAgentSkillTargetSpec(agent);
  return scope === "global"
    ? join(homeDir, spec.globalSkillsDir)
    : join(projectDir, spec.projectSkillsDir);
}

interface CachedPathOutcome {
  readonly status: SkillInstallStatus;
  readonly effectiveMode: SkillInstallMode;
  readonly message?: string;
}

function installOrReuseSkillPath(params: {
  readonly skill: DiscoveredSkill;
  readonly destPath: string;
  readonly mode: SkillInstallMode;
  readonly force: boolean;
  readonly managedByManifest: boolean;
  readonly processedPaths: Map<string, CachedPathOutcome>;
  readonly conflicts: string[];
}): CachedPathOutcome {
  const cached = params.processedPaths.get(params.destPath);
  if (cached !== undefined) {
    return cached;
  }
  const outcome = installSingleSkillTarget({
    skillName: params.skill.name,
    sourceDir: params.skill.sourceDir,
    destPath: params.destPath,
    mode: params.mode,
    force: params.force,
    managedByManifest: params.managedByManifest,
  });
  params.processedPaths.set(params.destPath, outcome);
  if (outcome.status === "conflict" && outcome.message !== undefined) {
    params.conflicts.push(outcome.message);
  }
  return outcome;
}

function installSkillsAcrossAgents(params: {
  readonly agents: readonly AgentSkillTargetId[];
  readonly skills: readonly DiscoveredSkill[];
  readonly scope: "global" | "project";
  readonly homeDir: string;
  readonly projectDir: string;
  readonly mode: SkillInstallMode;
  readonly force: boolean;
  readonly previousManifest: InstallManifest | undefined;
}): {
  readonly records: readonly InstalledSkillRecord[];
  readonly conflicts: readonly string[];
} {
  const records: InstalledSkillRecord[] = [];
  const conflicts: string[] = [];
  const processedPaths = new Map<string, CachedPathOutcome>();
  const prevAgents = new Set(params.previousManifest?.agents ?? []);

  for (const agent of params.agents) {
    const spec = getAgentSkillTargetSpec(agent);
    const targetDir = resolveSkillsDirForTarget(
      agent,
      params.scope,
      params.homeDir,
      params.projectDir,
    );
    for (const skill of params.skills) {
      const destPath = join(targetDir, skill.name);
      const outcome = installOrReuseSkillPath({
        skill,
        destPath,
        mode: params.mode,
        force: params.force,
        managedByManifest: prevAgents.has(agent),
        processedPaths,
        conflicts,
      });
      records.push({
        agent,
        displayName: spec.displayName,
        skill: skill.name,
        sourceDir: skill.sourceDir,
        destPath,
        mode: outcome.effectiveMode,
        status: outcome.status,
        ...(outcome.message !== undefined ? { message: outcome.message } : {}),
      });
    }
  }

  return { records, conflicts };
}

function persistGlobalManifest(params: {
  readonly manifestPath: string;
  readonly repoRoot: string;
  readonly binDir: string;
  readonly mode: SkillInstallMode;
  readonly agents: readonly AgentSkillTargetId[];
  readonly skills: readonly DiscoveredSkill[];
  readonly now: () => Date;
}): string {
  const manifest: InstallManifest = {
    schemaVersion: 1,
    installHome: params.repoRoot,
    binDir: params.binDir,
    mode: params.mode,
    agents: [...params.agents],
    skills: params.skills.map((skill) => skill.name),
    updatedAt: params.now().toISOString(),
  };
  const written = writeFileIdempotentAtomic(
    params.manifestPath,
    serializeCanonicalJson(manifest),
  );
  return written.path;
}

interface ResolvedInstallContext {
  readonly repoRoot: string;
  readonly scope: "global" | "project";
  readonly mode: SkillInstallMode;
  readonly homeDir: string;
  readonly projectDir: string;
  readonly binDir: string;
  readonly manifestPath: string;
  readonly force: boolean;
  readonly installBin: boolean;
  readonly now: () => Date;
}

function resolveInstallContext(
  options: InstallLinearModeOptions,
): ResolvedInstallContext {
  const homeDir = options.homeDir ?? resolveHomeDir(options.env);
  return {
    repoRoot: resolve(options.repoRoot),
    scope: options.scope ?? "global",
    mode: options.mode ?? "symlink",
    homeDir,
    projectDir: resolve(options.projectDir ?? process.cwd()),
    binDir:
      options.binDir ??
      resolveManagedPath(homeDir, options.env, {
        overrideEnvKey: "LINEAR_MODE_BIN_DIR",
        fallbackBaseRel: ".local/bin",
      }),
    manifestPath:
      options.manifestPath ?? resolveDefaultManifestPath(homeDir, options.env),
    force: options.force ?? false,
    installBin: options.installBin !== false,
    now: options.now ?? (() => new Date()),
  };
}

function maybeInstallGlobalShim(
  ctx: ResolvedInstallContext,
  env: Readonly<Record<string, string | undefined>> | undefined,
): CliShimResult | undefined {
  if (!ctx.installBin) {
    return undefined;
  }
  return installCliShim({
    repoRoot: ctx.repoRoot,
    binDir: ctx.binDir,
    force: ctx.force,
    ...(env !== undefined ? { env } : {}),
  });
}

function finalizeGlobalInstallExtras(params: {
  readonly ctx: ResolvedInstallContext;
  readonly agents: readonly AgentSkillTargetId[];
  readonly skills: readonly DiscoveredSkill[];
  readonly skillConflicts: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
}): {
  readonly shim?: CliShimResult;
  readonly manifestPath?: string;
  readonly conflicts: readonly string[];
} {
  if (params.ctx.scope !== "global") {
    return { conflicts: params.skillConflicts };
  }
  const conflicts = [...params.skillConflicts];
  const shim = maybeInstallGlobalShim(params.ctx, params.env);
  if (shim?.status === "conflict" && shim.message !== undefined) {
    conflicts.push(shim.message);
  }
  const manifestPath =
    conflicts.length === 0
      ? persistGlobalManifest({
          manifestPath: params.ctx.manifestPath,
          repoRoot: params.ctx.repoRoot,
          binDir: params.ctx.binDir,
          mode: params.ctx.mode,
          agents: params.agents,
          skills: params.skills,
          now: params.ctx.now,
        })
      : undefined;
  return {
    ...(shim !== undefined ? { shim } : {}),
    ...(manifestPath !== undefined ? { manifestPath } : {}),
    conflicts,
  };
}

export function installLinearMode(
  options: InstallLinearModeOptions,
): InstallLinearModeResult {
  if (options.agents.length === 0) {
    return {
      ok: false,
      reason: "no_agents_selected",
      message: "At least one target Agent must be selected for installation.",
    };
  }
  const ctx = resolveInstallContext(options);
  const available = discoverRepoSkills(ctx.repoRoot);
  if (available.length === 0) {
    return {
      ok: false,
      reason: "missing_repo_skills",
      message: `No installable skills (skills/*/SKILL.md) found under "${ctx.repoRoot}".`,
    };
  }
  const filtered = filterRequestedSkills(available, options.skills);
  if (!filtered.ok) {
    return { ok: false, reason: "unknown_skill", message: filtered.message };
  }
  const previousManifest =
    ctx.scope === "global" ? loadInstallManifest(ctx.manifestPath) : undefined;
  const { records, conflicts: skillConflicts } = installSkillsAcrossAgents({
    agents: options.agents,
    skills: filtered.skills,
    scope: ctx.scope,
    homeDir: ctx.homeDir,
    projectDir: ctx.projectDir,
    mode: ctx.mode,
    force: ctx.force,
    previousManifest,
  });
  const extras = finalizeGlobalInstallExtras({
    ctx,
    agents: options.agents,
    skills: filtered.skills,
    skillConflicts,
    env: options.env,
  });
  return {
    ok: true,
    repoRoot: ctx.repoRoot,
    scope: ctx.scope,
    mode: ctx.mode,
    agents: [...options.agents],
    skills: filtered.skills.map((skill) => skill.name),
    records,
    ...(extras.shim !== undefined ? { shim: extras.shim } : {}),
    ...(extras.manifestPath !== undefined
      ? { manifestPath: extras.manifestPath }
      : {}),
    conflicts: extras.conflicts,
  };
}

function pullGitRepoToRef(
  repoDir: string,
  ref: string | undefined,
  gitOpts: {
    readonly runner?: LiveCommandRunner;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  const fetchRes = runGitCommand(
    repoDir,
    ["fetch", "--tags", "origin"],
    gitOpts,
  );
  if (!fetchRes.ok) {
    return {
      ok: false,
      message: `git fetch failed: ${summarizeCommandFailure(fetchRes)}`,
    };
  }
  if (ref === undefined) {
    const pullRes = runGitCommand(repoDir, ["pull", "--ff-only"], gitOpts);
    return pullRes.ok
      ? { ok: true }
      : {
          ok: false,
          message: `git pull --ff-only failed: ${summarizeCommandFailure(pullRes)}`,
        };
  }
  const remoteBranch = gitRevParse(
    repoDir,
    ["--verify", `refs/remotes/origin/${ref}`],
    gitOpts,
  );
  const checkoutArgs = remoteBranch.ok
    ? ["checkout", "-B", ref, `refs/remotes/origin/${ref}`]
    : ["checkout", "--detach", ref];
  const checkoutRes = runGitCommand(repoDir, checkoutArgs, gitOpts);
  return checkoutRes.ok
    ? { ok: true }
    : {
        ok: false,
        message: `git checkout "${ref}" failed: ${summarizeCommandFailure(checkoutRes)}`,
      };
}

interface GitRunnerOptions {
  readonly runner?: LiveCommandRunner;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function verifyCleanGitRepo(
  repoDir: string,
  gitOpts: GitRunnerOptions,
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "repo_not_found" | "dirty_worktree" | "git_upgrade_failed";
      readonly message: string;
    } {
  if (!existsSync(join(repoDir, ".git"))) {
    return {
      ok: false,
      reason: "repo_not_found",
      message: `Managed git repository not found at "${repoDir}". Run the one-line installer first or pass --repo-dir <dir>.`,
    };
  }
  const status = gitStatusPorcelainZ(repoDir, gitOpts);
  if (!status.ok) {
    return {
      ok: false,
      reason: "git_upgrade_failed",
      message: `Failed to inspect git status in "${repoDir}": ${status.error}`,
    };
  }
  if (status.entries.length > 0) {
    return {
      ok: false,
      reason: "dirty_worktree",
      message: `Repository at "${repoDir}" has uncommitted changes. Commit or stash them before running upgrade.`,
    };
  }
  return { ok: true };
}

function updateManagedGitRepo(
  repoDir: string,
  ref: string | undefined,
  options: UpgradeLinearModeOptions,
):
  | {
      readonly ok: true;
      readonly previousCommit: string;
      readonly currentCommit: string;
    }
  | {
      readonly ok: false;
      readonly reason: "repo_not_found" | "dirty_worktree" | "git_upgrade_failed";
      readonly message: string;
    } {
  const gitOpts: GitRunnerOptions = {
    ...(options.runner !== undefined ? { runner: options.runner } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  };
  const cleanCheck = verifyCleanGitRepo(repoDir, gitOpts);
  if (!cleanCheck.ok) {
    return cleanCheck;
  }
  const before = gitRevParse(repoDir, ["HEAD"], gitOpts);
  if (!before.ok) {
    return {
      ok: false,
      reason: "git_upgrade_failed",
      message: `Failed to read current HEAD commit: ${before.error}`,
    };
  }
  const pulled = pullGitRepoToRef(repoDir, ref, gitOpts);
  if (!pulled.ok) {
    return { ok: false, reason: "git_upgrade_failed", message: pulled.message };
  }
  const after = gitRevParse(repoDir, ["HEAD"], gitOpts);
  if (!after.ok) {
    return {
      ok: false,
      reason: "git_upgrade_failed",
      message: `Failed to read updated HEAD commit: ${after.error}`,
    };
  }
  return { ok: true, previousCommit: before.value, currentCommit: after.value };
}

async function resolveUpgradeAgents(
  options: UpgradeLinearModeOptions,
  manifest: InstallManifest | undefined,
  homeDir: string,
): Promise<readonly AgentSkillTargetId[]> {
  if (options.agents !== undefined && options.agents.length > 0) {
    return options.agents;
  }
  if (manifest !== undefined && manifest.agents.length > 0) {
    return manifest.agents;
  }
  const detected = await detectInstalledAgents({
    homeDir,
    ...(options.runner !== undefined ? { runner: options.runner } : {}),
  });
  return defaultTargetsFromDetected(detected);
}

function resolveUpgradeRepoDir(
  options: UpgradeLinearModeOptions,
  manifest: InstallManifest | undefined,
  homeDir: string,
): string {
  const candidate =
    options.repoDir ??
    manifest?.installHome ??
    resolveManagedPath(homeDir, options.env, {
      overrideEnvKey: "LINEAR_MODE_HOME",
      xdgEnvKey: "XDG_DATA_HOME",
      fallbackBaseRel: ".local/share",
      suffixRel: "linear-mode",
    });
  return resolve(candidate);
}

function resolveManagedBinDir(
  options: {
    readonly binDir?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
  manifest: InstallManifest | undefined,
  homeDir: string,
): string {
  return (
    options.binDir ??
    manifest?.binDir ??
    resolveManagedPath(homeDir, options.env, {
      overrideEnvKey: "LINEAR_MODE_BIN_DIR",
      fallbackBaseRel: ".local/bin",
    })
  );
}

function resolveUpgradePaths(options: UpgradeLinearModeOptions): {
  readonly homeDir: string;
  readonly manifestPath: string;
  readonly manifest: InstallManifest | undefined;
  readonly repoDir: string;
  readonly binDir: string;
  readonly mode: SkillInstallMode;
} {
  const homeDir = options.homeDir ?? resolveHomeDir(options.env);
  const manifestPath =
    options.manifestPath ?? resolveDefaultManifestPath(homeDir, options.env);
  const manifest = loadInstallManifest(manifestPath);
  return {
    homeDir,
    manifestPath,
    manifest,
    repoDir: resolveUpgradeRepoDir(options, manifest, homeDir),
    binDir: resolveManagedBinDir(options, manifest, homeDir),
    mode: options.mode ?? manifest?.mode ?? "symlink",
  };
}

function buildUpgradeInstallOptions(
  paths: ReturnType<typeof resolveUpgradePaths>,
  agents: readonly AgentSkillTargetId[],
  options: UpgradeLinearModeOptions,
): InstallLinearModeOptions {
  return {
    repoRoot: paths.repoDir,
    agents,
    scope: "global",
    homeDir: paths.homeDir,
    mode: paths.mode,
    binDir: paths.binDir,
    manifestPath: paths.manifestPath,
    ...(options.skills !== undefined ? { skills: options.skills } : {}),
    ...(options.installBin !== undefined
      ? { installBin: options.installBin }
      : {}),
    ...(options.force !== undefined ? { force: options.force } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  };
}

export async function upgradeLinearMode(
  options: UpgradeLinearModeOptions = {},
): Promise<UpgradeLinearModeResult> {
  const paths = resolveUpgradePaths(options);
  const skippedPull = options.skipPull === true;
  const gitRes = skippedPull
    ? undefined
    : updateManagedGitRepo(paths.repoDir, options.ref, options);
  if (gitRes !== undefined && !gitRes.ok) {
    return gitRes;
  }

  const agents = await resolveUpgradeAgents(
    options,
    paths.manifest,
    paths.homeDir,
  );
  const installRes = installLinearMode(
    buildUpgradeInstallOptions(paths, agents, options),
  );
  if (!installRes.ok) {
    return { ok: false, reason: "install_failed", message: installRes.message };
  }

  return {
    ok: true,
    repoDir: paths.repoDir,
    skippedPull,
    ...(gitRes !== undefined
      ? {
          previousCommit: gitRes.previousCommit,
          currentCommit: gitRes.currentCommit,
        }
      : {}),
    repoUpdated:
      gitRes !== undefined && gitRes.previousCommit !== gitRes.currentCommit,
    install: installRes,
  };
}

export interface UninstallLinearModeOptions {
  readonly scope?: "global" | "project";
  readonly projectDir?: string;
  readonly homeDir?: string;
  readonly agents?: readonly AgentSkillTargetId[];
  readonly skills?: readonly string[];
  readonly binDir?: string;
  readonly keepBin?: boolean;
  readonly dryRun?: boolean;
  readonly manifestPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
}

export interface UninstalledSkillRecord {
  readonly agent: AgentSkillTargetId;
  readonly displayName: string;
  readonly skill: string;
  readonly destPath: string;
  readonly status: RemoveStatus;
  readonly message?: string;
}

export type UninstallLinearModeResult =
  | {
      readonly ok: true;
      readonly scope: "global" | "project";
      readonly dryRun: boolean;
      readonly agents: readonly AgentSkillTargetId[];
      readonly skills: readonly string[];
      readonly records: readonly UninstalledSkillRecord[];
      readonly shim?: RemoveCliShimResult;
      readonly manifestPath?: string;
      readonly manifestRemoved: boolean;
      readonly manifestUpdated: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "no_agents_selected" | "invalid_skill";
      readonly message: string;
    };

export function findInvalidSkillName(
  requested: readonly string[] | undefined,
): string | undefined {
  return (requested ?? []).find((name) => !isSafeSkillName(name.trim()));
}

function resolveManagedInstallHomes(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  manifest: InstallManifest | undefined,
): readonly string[] {
  const candidates = [
    manifest?.installHome,
    readTrimmedEnv(env, "LINEAR_MODE_INSTALL_HOME"),
    readTrimmedEnv(env, "LINEAR_MODE_HOME"),
    resolveManagedPath(homeDir, env, {
      xdgEnvKey: "XDG_DATA_HOME",
      fallbackBaseRel: ".local/share",
      suffixRel: "linear-mode",
    }),
    join(homeDir, ".local/share/linear-mode"),
  ];
  const homes = new Set<string>();
  for (const candidate of candidates) {
    if (candidate !== undefined) {
      homes.add(resolve(candidate));
    }
  }
  return [...homes];
}

function resolveUninstallSkills(
  requested: readonly string[] | undefined,
  manifest: InstallManifest | undefined,
  targetDirs: readonly string[],
  managedInstallHomes: readonly string[],
): readonly string[] {
  const explicit = (requested ?? []).map((name) => name.trim());
  const names =
    explicit.length > 0
      ? explicit
      : manifest !== undefined && manifest.skills.length > 0
        ? manifest.skills
        : targetDirs.flatMap((dir) =>
            listManagedSkillNames(dir, managedInstallHomes),
          );
  return [...new Set(names)];
}

function uninstallSkillsAcrossAgents(params: {
  readonly agents: readonly AgentSkillTargetId[];
  readonly skills: readonly string[];
  readonly scope: "global" | "project";
  readonly homeDir: string;
  readonly projectDir: string;
  readonly dryRun: boolean;
  readonly managedInstallHomes: readonly string[];
}): readonly UninstalledSkillRecord[] {
  const records: UninstalledSkillRecord[] = [];
  const processedPaths = new Map<string, RemoveOutcome>();
  for (const agent of params.agents) {
    const targetDir = resolveSkillsDirForTarget(
      agent,
      params.scope,
      params.homeDir,
      params.projectDir,
    );
    for (const skill of params.skills) {
      const destPath = join(targetDir, skill);
      const outcome =
        processedPaths.get(destPath) ??
        removeManagedSkillTarget({
          skillName: skill,
          destPath,
          managedInstallHomes: params.managedInstallHomes,
          dryRun: params.dryRun,
        });
      processedPaths.set(destPath, outcome);
      records.push({
        agent,
        displayName: getAgentSkillTargetSpec(agent).displayName,
        skill,
        destPath,
        status: outcome.status,
        ...(outcome.message !== undefined ? { message: outcome.message } : {}),
      });
    }
  }
  return records;
}

function remainingManifestAgents(
  manifest: InstallManifest,
  records: readonly UninstalledSkillRecord[],
): readonly AgentSkillTargetId[] {
  // skipped_unmanaged paths are user-owned, not managed installs, so a
  // touched agent has no remaining managed content.
  const touched = new Set(records.map((record) => record.agent));
  return manifest.agents.filter((agent) => !touched.has(agent));
}

function persistUninstallManifest(params: {
  readonly manifest: InstallManifest;
  readonly manifestPath: string;
  readonly remaining: readonly AgentSkillTargetId[];
  readonly full: boolean;
  readonly partial: boolean;
  readonly now: () => Date;
}): void {
  if (params.full) {
    rmSync(params.manifestPath, { force: true });
  }
  if (params.partial) {
    writeFileIdempotentAtomic(
      params.manifestPath,
      serializeCanonicalJson({
        ...params.manifest,
        agents: params.remaining,
        updatedAt: params.now().toISOString(),
      }),
    );
  }
}

interface GlobalUninstallExtras {
  readonly shim?: RemoveCliShimResult;
  readonly manifestRemoved: boolean;
  readonly manifestUpdated: boolean;
}

function finalizeGlobalUninstall(params: {
  readonly manifest: InstallManifest;
  readonly manifestPath: string;
  readonly records: readonly UninstalledSkillRecord[];
  readonly skillsSubset: boolean;
  readonly dryRun: boolean;
  readonly now: () => Date;
}): GlobalUninstallExtras & { readonly full: boolean } {
  const remaining = remainingManifestAgents(params.manifest, params.records);
  const full = !params.skillsSubset && remaining.length === 0;
  const partial =
    !params.skillsSubset &&
    remaining.length > 0 &&
    remaining.length < params.manifest.agents.length;
  if (!params.dryRun) {
    persistUninstallManifest({ ...params, remaining, full, partial });
  }
  return {
    full,
    manifestRemoved: !params.dryRun && full,
    manifestUpdated: !params.dryRun && partial,
  };
}

function otherGlobalAgentsHoldManagedSkills(
  ctx: UninstallContext,
  targetAgents: readonly AgentSkillTargetId[],
): boolean {
  const targeted = new Set(targetAgents);
  return AGENT_SKILL_TARGET_IDS.some(
    (agent) =>
      !targeted.has(agent) &&
      listManagedSkillNames(
        resolveSkillsDirForTarget(agent, "global", ctx.homeDir, ctx.projectDir),
        ctx.managedInstallHomes,
      ).length > 0,
  );
}

function shouldRemoveGlobalShim(
  options: UninstallLinearModeOptions,
  ctx: UninstallContext,
  agents: readonly AgentSkillTargetId[],
  manifestFull: boolean | undefined,
): boolean {
  if (ctx.scope !== "global" || options.keepBin === true) {
    return false;
  }
  if ((options.skills?.length ?? 0) > 0) {
    return false;
  }
  return manifestFull ?? !otherGlobalAgentsHoldManagedSkills(ctx, agents);
}

function resolveUninstallAgents(
  requested: readonly AgentSkillTargetId[] | undefined,
  manifest: InstallManifest | undefined,
): readonly AgentSkillTargetId[] {
  return requested !== undefined && requested.length > 0
    ? requested
    : (manifest?.agents ?? []);
}

interface UninstallContext {
  readonly scope: "global" | "project";
  readonly homeDir: string;
  readonly projectDir: string;
  readonly manifestPath: string;
  readonly manifest: InstallManifest | undefined;
  readonly managedInstallHomes: readonly string[];
  readonly dryRun: boolean;
}

function loadUninstallContext(
  options: UninstallLinearModeOptions,
): UninstallContext {
  const scope = options.scope ?? "global";
  const homeDir = options.homeDir ?? resolveHomeDir(options.env);
  const manifestPath =
    options.manifestPath ?? resolveDefaultManifestPath(homeDir, options.env);
  const manifest =
    scope === "global" ? loadInstallManifest(manifestPath) : undefined;
  return {
    scope,
    homeDir,
    manifestPath,
    projectDir: resolve(options.projectDir ?? process.cwd()),
    manifest,
    managedInstallHomes: resolveManagedInstallHomes(
      homeDir,
      options.env,
      manifest,
    ),
    dryRun: options.dryRun ?? false,
  };
}

function finalizeManifestPart(
  options: UninstallLinearModeOptions,
  ctx: UninstallContext,
  records: readonly UninstalledSkillRecord[],
): (GlobalUninstallExtras & { readonly full: boolean }) | undefined {
  return ctx.manifest === undefined
    ? undefined
    : finalizeGlobalUninstall({
        manifest: ctx.manifest,
        manifestPath: ctx.manifestPath,
        records,
        skillsSubset: (options.skills?.length ?? 0) > 0,
        dryRun: ctx.dryRun,
        now: options.now ?? (() => new Date()),
      });
}

function finalizeUninstallExtras(
  options: UninstallLinearModeOptions,
  ctx: UninstallContext,
  agents: readonly AgentSkillTargetId[],
  records: readonly UninstalledSkillRecord[],
): GlobalUninstallExtras {
  const manifestPart = finalizeManifestPart(options, ctx, records);
  const shim = shouldRemoveGlobalShim(options, ctx, agents, manifestPart?.full)
    ? removeManagedCliShim({
        binDir: resolveManagedBinDir(options, ctx.manifest, ctx.homeDir),
        dryRun: ctx.dryRun,
      })
    : undefined;
  return {
    ...(shim !== undefined ? { shim } : {}),
    manifestRemoved: manifestPart?.manifestRemoved ?? false,
    manifestUpdated: manifestPart?.manifestUpdated ?? false,
  };
}

export function uninstallLinearMode(
  options: UninstallLinearModeOptions = {},
): UninstallLinearModeResult {
  const invalidSkill = findInvalidSkillName(options.skills);
  if (invalidSkill !== undefined) {
    return {
      ok: false,
      reason: "invalid_skill",
      message: `Invalid skill name ${JSON.stringify(invalidSkill)}: must be a single path segment.`,
    };
  }
  const ctx = loadUninstallContext(options);
  const agents = resolveUninstallAgents(options.agents, ctx.manifest);
  if (agents.length === 0) {
    return {
      ok: false,
      reason: "no_agents_selected",
      message: "At least one target Agent must be selected for uninstall.",
    };
  }
  const targetDirs = agents.map((agent) =>
    resolveSkillsDirForTarget(agent, ctx.scope, ctx.homeDir, ctx.projectDir),
  );
  const skills = resolveUninstallSkills(
    options.skills,
    ctx.manifest,
    targetDirs,
    ctx.managedInstallHomes,
  );
  const records = uninstallSkillsAcrossAgents({
    agents,
    skills,
    scope: ctx.scope,
    homeDir: ctx.homeDir,
    projectDir: ctx.projectDir,
    dryRun: ctx.dryRun,
    managedInstallHomes: ctx.managedInstallHomes,
  });
  const extras = finalizeUninstallExtras(options, ctx, agents, records);
  return {
    ok: true,
    scope: ctx.scope,
    dryRun: ctx.dryRun,
    agents: [...agents],
    skills,
    records,
    ...(extras.shim !== undefined ? { shim: extras.shim } : {}),
    ...(ctx.manifest !== undefined ? { manifestPath: ctx.manifestPath } : {}),
    manifestRemoved: extras.manifestRemoved,
    manifestUpdated: extras.manifestUpdated,
  };
}
