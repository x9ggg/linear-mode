import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import {
  createGhBranchProtectionProbe,
  createHerdrPatmatPreflightTransport,
  GhBranchProtectionError,
  type LiveCommandRunner,
} from "../adapters/live-cli.ts";
import { loadConfigFile } from "../config/setup.ts";
import type { LinearModeConfig } from "../domain/types.ts";
import { isNonEmptyString } from "../ledger/ledger.ts";
import {
  type CliProbeTransport,
  createEnvCredentialProbe,
  createFsSkillProbe,
  createFsWorktreeParentProbe,
  createGitPreflightRepoProbe,
  type PreflightBranchProtectionProbe,
  type PreflightCredentialProbe,
  type PreflightFinding,
  type PreflightRepoProbe,
  type PreflightReport,
  type PreflightSkillProbe,
  type PreflightWorktreeParentProbe,
  runPreflight,
} from "../preflight/probe.ts";
import { isPlainRecord } from "../state/checkpoint.ts";
import {
  type CliIo,
  type CliPreflightDeps,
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
  readonly worktreeParentProbe: PreflightWorktreeParentProbe;
  readonly repoDir: string;
  readonly baseBranch: string;
  readonly ackTimeoutMs: number;
  readonly replyTimeoutMs: number;
  readonly deps: CliPreflightDeps;
  readonly cliTransport: CliProbeTransport;
}

function resolveWorktreeParentProbe(
  flags: ParsedFlags,
  deps: CliPreflightDeps,
):
  | { readonly ok: true; readonly probe: PreflightWorktreeParentProbe }
  | { readonly ok: false; readonly error: string } {
  if (deps.worktreeParentProbe !== undefined) {
    return { ok: true, probe: deps.worktreeParentProbe };
  }
  const trustedRaw = flags.values.get("--trusted-parent");
  const trustedParents =
    trustedRaw !== undefined ? parseCsvList(trustedRaw) : [];
  if (trustedParents.length === 0) {
    return {
      ok: false,
      error:
        "Missing required flag --trusted-parent <dir> for live CLI probe transport preflight (or inject preflightDeps.worktreeParentProbe)",
    };
  }
  return { ok: true, probe: createFsWorktreeParentProbe(trustedParents) };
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

function validatePreflightFlags(
  flags: ParsedFlags,
  deps: CliPreflightDeps,
):
  | {
      readonly ok: true;
      readonly repoId: string;
      readonly configPath: string;
      readonly worktreeParentDir: string;
      readonly worktreeParentProbe: PreflightWorktreeParentProbe;
      readonly ackTimeoutMs: number;
      readonly replyTimeoutMs: number;
    }
  | { readonly ok: false; readonly error: string } {
  const req = requirePreflightStrings(flags);
  if (!req.ok) {
    return req;
  }
  const worktreeProbe = resolveWorktreeParentProbe(flags, deps);
  if (!worktreeProbe.ok) {
    return worktreeProbe;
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
    worktreeParentProbe: worktreeProbe.probe,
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
  const deps: CliPreflightDeps =
    io.preflightDeps !== undefined ? io.preflightDeps : {};
  const validated = validatePreflightFlags(flags, deps);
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
  const cliTransport =
    deps.cliTransport !== undefined
      ? deps.cliTransport
      : createHerdrPatmatPreflightTransport(
          {
            env: resolveEnv(io),
            defaultTimeoutMs: validated.ackTimeoutMs,
          },
          io.liveCommandRunner,
        );
  const repoDirFlag = flags.values.get("--repo-dir");
  const baseBranchFlag = flags.values.get("--base-branch");
  return {
    ok: true,
    args: {
      repoId: validated.repoId,
      config: parsedConfig.value,
      worktreeParentDir: validated.worktreeParentDir,
      worktreeParentProbe: validated.worktreeParentProbe,
      repoDir: repoDirFlag !== undefined ? repoDirFlag : resolveCwd(io),
      baseBranch: baseBranchFlag !== undefined ? baseBranchFlag : "main",
      ackTimeoutMs: validated.ackTimeoutMs,
      replyTimeoutMs: validated.replyTimeoutMs,
      deps,
      cliTransport,
    },
  };
}

function createSafeLiveBranchProtectionProbe(
  repoId: string,
  repoDir: string,
  env: Readonly<Record<string, string | undefined>>,
  runner: LiveCommandRunner | undefined,
  extraFindings: PreflightFinding[],
): PreflightBranchProtectionProbe {
  const liveProbe = createGhBranchProtectionProbe(repoId, runner, {
    cwd: repoDir,
    env,
  });
  return {
    async getBranchProtection(targetRepoId: string, branch: string) {
      try {
        return await liveProbe.getBranchProtection(targetRepoId, branch);
      } catch (error) {
        if (error instanceof GhBranchProtectionError) {
          extraFindings.push(error.finding);
          return undefined;
        }
        throw error;
      }
    },
  };
}

function buildRemoteProbes(
  repoId: string,
  repoDir: string,
  env: Readonly<Record<string, string | undefined>>,
  deps: CliPreflightDeps,
  runner: LiveCommandRunner | undefined,
  extraFindings: PreflightFinding[],
): {
  readonly repoProbe: PreflightRepoProbe;
  readonly branchProtectionProbe: PreflightBranchProtectionProbe;
} {
  return {
    repoProbe:
      deps.repoProbe !== undefined
        ? deps.repoProbe
        : createGitPreflightRepoProbe(repoDir),
    branchProtectionProbe:
      deps.branchProtectionProbe !== undefined
        ? deps.branchProtectionProbe
        : createSafeLiveBranchProtectionProbe(
            repoId,
            repoDir,
            env,
            runner,
            extraFindings,
          ),
  };
}

function resolveHomeDir(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (isNonEmptyString(env.HOME)) {
    return env.HOME.trim();
  }
  if (isNonEmptyString(env.USERPROFILE)) {
    return env.USERPROFILE.trim();
  }
  const fallback = homedir();
  return isNonEmptyString(fallback) ? fallback : undefined;
}

function resolvePreflightSkillSearchDirs(
  flags: ParsedFlags,
  cwd: string,
  repoDir: string,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const explicitFromFlags = (
    flags.multiValues.get("--skills-dir") ?? []
  ).flatMap(parseCsvList);
  const envSkillsRaw = env.LINEAR_MODE_SKILLS_DIRS;
  const explicitFromEnv = isNonEmptyString(envSkillsRaw)
    ? envSkillsRaw.split(delimiter).flatMap(parseCsvList)
    : [];
  const home = resolveHomeDir(env);
  const homeSkillDirs =
    home !== undefined
      ? [
          join(home, ".agents", "skills"),
          join(home, ".gemini", "config", "skills"),
          join(home, ".claude", "skills"),
        ]
      : [];
  const candidates = [
    ...explicitFromFlags.map((dir) => resolve(cwd, dir)),
    ...explicitFromEnv.map((dir) => resolve(cwd, dir)),
    resolve(cwd, "skills"),
    resolve(repoDir, "skills"),
    ...homeSkillDirs.map((dir) => resolve(dir)),
  ];
  return [...new Set(candidates)];
}

function isReadPermissionError(error: unknown): boolean {
  return (
    isPlainRecord(error) &&
    (error.code === "EACCES" || error.code === "EPERM")
  );
}

function createResilientFsSkillProbe(
  searchDirs: readonly string[],
): PreflightSkillProbe {
  const probes = searchDirs.map((dir) => createFsSkillProbe([dir]));
  return {
    async check(skillName: string) {
      for (const probe of probes) {
        try {
          const result = await probe.check(skillName);
          if (result.found) {
            return result;
          }
        } catch (error) {
          if (!isReadPermissionError(error)) {
            throw error;
          }
        }
      }
      return { found: false };
    },
  };
}

function buildLocalProbes(
  cwd: string,
  repoDir: string,
  env: Readonly<Record<string, string | undefined>>,
  flags: ParsedFlags,
  deps: CliPreflightDeps,
  worktreeParentProbe: PreflightWorktreeParentProbe,
): {
  readonly credentialProbe: PreflightCredentialProbe;
  readonly skillProbe: PreflightSkillProbe;
  readonly worktreeParentProbe: PreflightWorktreeParentProbe;
} {
  return {
    credentialProbe:
      deps.credentialProbe !== undefined
        ? deps.credentialProbe
        : createEnvCredentialProbe(env),
    skillProbe:
      deps.skillProbe !== undefined
        ? deps.skillProbe
        : createResilientFsSkillProbe(
            resolvePreflightSkillSearchDirs(flags, cwd, repoDir, env),
          ),
    worktreeParentProbe,
  };
}

function mergeExtraPreflightFindings(
  report: PreflightReport,
  extraFindings: readonly PreflightFinding[],
): PreflightReport {
  if (extraFindings.length === 0) {
    return report;
  }
  const findings = [...report.findings, ...extraFindings];
  const hasHardBlocker = findings.some(
    (entry) =>
      entry.severity === "blocking" && !entry.degradableToCandidatePrOnly,
  );
  const status = hasHardBlocker ? "blocked" : "degraded";
  return {
    ...report,
    status,
    canRunFullAuto: false,
    canRunCandidatePrOnly: !hasHardBlocker,
    findings,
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
  const extraFindings: PreflightFinding[] = [];
  const remoteProbes = buildRemoteProbes(
    parsed.args.repoId,
    parsed.args.repoDir,
    env,
    parsed.args.deps,
    io.liveCommandRunner,
    extraFindings,
  );
  const localProbes = buildLocalProbes(
    cwd,
    parsed.args.repoDir,
    env,
    flags,
    parsed.args.deps,
    parsed.args.worktreeParentProbe,
  );
  const rawReport = await runPreflight({
    repoId: parsed.args.repoId,
    baseBranch: parsed.args.baseBranch,
    config: parsed.args.config,
    worktreeParentDir: parsed.args.worktreeParentDir,
    timeouts: {
      ackTimeoutMs: parsed.args.ackTimeoutMs,
      replyTimeoutMs: parsed.args.replyTimeoutMs,
    },
    ...remoteProbes,
    ...localProbes,
    cliTransport: parsed.args.cliTransport,
  });
  const report = mergeExtraPreflightFindings(rawReport, extraFindings);
  const output = flags.booleans.has("--json")
    ? JSON.stringify(report, null, 2)
    : `Preflight status: ${report.status} (findings: ${report.findings.length})`;
  io.stdout(`${output}\n`);
  return { exitCode: report.status === "blocked" ? 1 : 0, command: "preflight" };
}
