import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createLocalCliProbe } from "../adapters/cli-probe.ts";
import type { LiveCommandRunner } from "../adapters/live/runner.ts";
import type { CliProbe } from "../domain/types.ts";

export const AGENT_SKILL_TARGET_IDS = [
  "claude",
  "codex",
  "cursor",
  "agy",
  "gemini",
  "opencode",
  "kimi",
  "agents",
] as const;

export type AgentSkillTargetId = (typeof AGENT_SKILL_TARGET_IDS)[number];

export type AgentDetectionSource = "cli" | "dir";

export interface AgentSkillTargetSpec {
  readonly id: AgentSkillTargetId;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly detectClis: readonly string[];
  readonly detectHomePaths: readonly string[];
  readonly globalSkillsDir: string;
  readonly projectSkillsDir: string;
}

export interface DetectedAgentTarget {
  readonly id: AgentSkillTargetId;
  readonly displayName: string;
  readonly detected: boolean;
  readonly detectedBy: readonly AgentDetectionSource[];
  readonly cliPath?: string;
  readonly globalSkillsDir: string;
  readonly projectSkillsDir: string;
}

export interface DetectInstalledAgentsOptions {
  readonly homeDir?: string;
  readonly projectDir?: string;
  readonly cliProbe?: CliProbe;
  readonly runner?: LiveCommandRunner;
}

export type ResolveTargetIdsResult =
  | { readonly ok: true; readonly targets: readonly AgentSkillTargetId[] }
  | { readonly ok: false; readonly error: string };

const AGENT_SKILL_TARGETS: readonly AgentSkillTargetSpec[] = [
  {
    id: "claude",
    displayName: "Claude Code",
    aliases: ["claude-code"],
    detectClis: ["claude"],
    detectHomePaths: [".claude"],
    globalSkillsDir: ".claude/skills",
    projectSkillsDir: ".claude/skills",
  },
  {
    id: "codex",
    displayName: "Codex CLI",
    aliases: ["openai-codex"],
    detectClis: ["codex"],
    detectHomePaths: [".codex"],
    globalSkillsDir: ".codex/skills",
    projectSkillsDir: ".agents/skills",
  },
  {
    id: "cursor",
    displayName: "Cursor",
    aliases: [],
    detectClis: ["cursor"],
    detectHomePaths: [".cursor"],
    globalSkillsDir: ".cursor/skills",
    projectSkillsDir: ".cursor/skills",
  },
  {
    id: "agy",
    displayName: "Antigravity",
    aliases: ["antigravity"],
    detectClis: ["agy"],
    detectHomePaths: [".gemini/config", ".gemini/antigravity-cli"],
    globalSkillsDir: ".gemini/config/skills",
    projectSkillsDir: ".agents/skills",
  },
  {
    id: "gemini",
    displayName: "Gemini CLI",
    aliases: ["gemini-cli"],
    detectClis: ["gemini"],
    detectHomePaths: [".gemini/skills", ".gemini/settings.json"],
    globalSkillsDir: ".gemini/skills",
    projectSkillsDir: ".gemini/skills",
  },
  {
    id: "opencode",
    displayName: "OpenCode",
    aliases: [],
    detectClis: ["opencode"],
    detectHomePaths: [".config/opencode"],
    globalSkillsDir: ".config/opencode/skills",
    projectSkillsDir: ".opencode/skills",
  },
  {
    id: "kimi",
    displayName: "Kimi CLI",
    aliases: ["kimi-cli"],
    detectClis: ["kimi"],
    detectHomePaths: [".kimi"],
    globalSkillsDir: ".kimi/skills",
    projectSkillsDir: ".kimi/skills",
  },
  {
    id: "agents",
    displayName: "Shared Agent Skills",
    aliases: ["agent-skills", "shared"],
    detectClis: [],
    detectHomePaths: [".agents"],
    globalSkillsDir: ".agents/skills",
    projectSkillsDir: ".agents/skills",
  },
];

const TARGET_BY_ID: ReadonlyMap<AgentSkillTargetId, AgentSkillTargetSpec> =
  new Map(AGENT_SKILL_TARGETS.map((spec) => [spec.id, spec]));

const TARGET_ALIAS_MAP: ReadonlyMap<string, AgentSkillTargetId> = (() => {
  const map = new Map<string, AgentSkillTargetId>();
  for (const spec of AGENT_SKILL_TARGETS) {
    map.set(spec.id, spec.id);
    for (const alias of spec.aliases) {
      map.set(alias, spec.id);
    }
  }
  return map;
})();

export function getAgentSkillTargetSpec(
  id: AgentSkillTargetId,
): AgentSkillTargetSpec {
  const spec = TARGET_BY_ID.get(id);
  if (spec === undefined) {
    throw new Error(`Unknown agent skill target "${id}"`);
  }
  return spec;
}

export function resolveHomeDir(
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const fromEnv = env?.HOME?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return homedir();
}

export function normalizeAgentTargetToken(
  token: string,
): AgentSkillTargetId | "all" | "detected" | undefined {
  const normalized = token.trim().toLowerCase();
  if (normalized === "all" || normalized === "detected") {
    return normalized;
  }
  return TARGET_ALIAS_MAP.get(normalized);
}

export function validateAgentTargetTokens(
  rawTokens: readonly string[],
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  if (rawTokens.length === 0) {
    return {
      ok: false,
      error: `At least one agent target is required (${AGENT_SKILL_TARGET_IDS.join(", ")}, detected, or all)`,
    };
  }
  for (const raw of rawTokens) {
    if (normalizeAgentTargetToken(raw) === undefined) {
      return {
        ok: false,
        error: `Unknown agent target "${raw}". Supported agents: ${AGENT_SKILL_TARGET_IDS.join(", ")}, detected, all`,
      };
    }
  }
  return { ok: true };
}

export function defaultTargetsFromDetected(
  detected: readonly DetectedAgentTarget[],
): readonly AgentSkillTargetId[] {
  const matched = detected
    .filter((entry) => entry.detected)
    .map((entry) => entry.id);
  return matched.length > 0 ? matched : ["agents"];
}

export function resolveTargetIds(
  rawTokens: readonly string[],
  detected: readonly DetectedAgentTarget[],
): ResolveTargetIdsResult {
  const valid = validateAgentTargetTokens(rawTokens);
  if (!valid.ok) {
    return valid;
  }
  const selected = new Set<AgentSkillTargetId>();
  for (const raw of rawTokens) {
    const token = normalizeAgentTargetToken(raw);
    if (token === "all") {
      for (const id of AGENT_SKILL_TARGET_IDS) {
        selected.add(id);
      }
    } else if (token === "detected") {
      for (const id of defaultTargetsFromDetected(detected)) {
        selected.add(id);
      }
    } else if (token !== undefined) {
      selected.add(token);
    }
  }
  return {
    ok: true,
    targets: AGENT_SKILL_TARGET_IDS.filter((id) => selected.has(id)),
  };
}

async function probeCliPaths(
  clis: readonly string[],
  cliProbe: CliProbe,
): Promise<string | undefined> {
  for (const cli of clis) {
    const probed = await cliProbe.probe(cli);
    if (probed.found) {
      return probed.path ?? cli;
    }
  }
  return undefined;
}

function hasAnyHomePath(homeDir: string, relPaths: readonly string[]): boolean {
  return relPaths.some((rel) => existsSync(join(homeDir, rel)));
}

export async function detectInstalledAgents(
  options: DetectInstalledAgentsOptions = {},
): Promise<readonly DetectedAgentTarget[]> {
  const homeDir = options.homeDir ?? homedir();
  const projectDir = options.projectDir ?? process.cwd();
  const cliProbe = options.cliProbe ?? createLocalCliProbe(options.runner);
  const results: DetectedAgentTarget[] = [];

  for (const spec of AGENT_SKILL_TARGETS) {
    const cliPath = await probeCliPaths(spec.detectClis, cliProbe);
    const hasDir = hasAnyHomePath(homeDir, spec.detectHomePaths);
    const detectedBy: AgentDetectionSource[] = [];
    if (cliPath !== undefined) {
      detectedBy.push("cli");
    }
    if (hasDir) {
      detectedBy.push("dir");
    }
    results.push({
      id: spec.id,
      displayName: spec.displayName,
      detected: detectedBy.length > 0,
      detectedBy,
      ...(cliPath !== undefined ? { cliPath } : {}),
      globalSkillsDir: join(homeDir, spec.globalSkillsDir),
      projectSkillsDir: join(projectDir, spec.projectSkillsDir),
    });
  }

  return results;
}
