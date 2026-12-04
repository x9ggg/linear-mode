import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parseConfig, serializeCanonicalJson } from "../config/setup.ts";
import type {
  AfkArgs,
  IdempotentWriteResult,
  LinearModeConfig,
  ModelTierConfig,
  RoleTierPair,
} from "../domain/types.ts";
import { isNonEmptyString } from "../ledger/ledger.ts";

export const SUPPORTED_HOSTS = [
  "claude-code",
  "cursor",
  "agent-skills",
] as const;

export type SupportedHost = (typeof SUPPORTED_HOSTS)[number];

export type HostArtifactFormat = "markdown" | "mdc" | "json";

export class HostSyncValidationError extends Error {
  override readonly name = "HostSyncValidationError";

  constructor(message: string) {
    super(message);
  }
}

export interface HostAdapterFile {
  readonly host: SupportedHost;
  readonly relativePath: string;
  readonly format: HostArtifactFormat;
  readonly content: string;
}

export interface RenderHostAdapterFilesInput {
  readonly config: LinearModeConfig;
  readonly hosts: readonly string[];
}

export interface SyncHostAdaptersInput {
  readonly repoRoot: string;
  readonly config: LinearModeConfig;
  readonly hosts: readonly string[];
}

export interface SyncedHostFile extends IdempotentWriteResult {
  readonly host: SupportedHost;
  readonly relativePath: string;
  readonly format: HostArtifactFormat;
}

export interface SyncHostAdaptersResult {
  readonly hosts: readonly SupportedHost[];
  readonly changed: boolean;
  readonly files: readonly SyncedHostFile[];
}

interface HostArtifactSpec {
  readonly rulesPath: string;
  readonly rulesFormat: "markdown" | "mdc";
  readonly rulesHeader: string;
  readonly configPath: string;
}

const SUPPORTED_HOST_SET = new Set<string>(SUPPORTED_HOSTS);

const HOST_ARTIFACT_SPECS: Readonly<Record<SupportedHost, HostArtifactSpec>> = {
  "claude-code": {
    rulesPath: ".claude/linear-mode-rules.md",
    rulesFormat: "markdown",
    rulesHeader: "# Linear Mode Rules (Claude Code)",
    configPath: ".claude/linear-mode-roles.json",
  },
  cursor: {
    rulesPath: ".cursor/rules/linear-mode.mdc",
    rulesFormat: "mdc",
    rulesHeader: [
      "---",
      "description: Linear Mode 5-Role dual-tier routing and Red Line policy",
      "alwaysApply: true",
      "---",
      "",
      "# Linear Mode Rules (Cursor)",
    ].join("\n"),
    configPath: ".cursor/linear-mode-roles.json",
  },
  "agent-skills": {
    rulesPath: ".agents/skills/linear-mode-rules.md",
    rulesFormat: "markdown",
    rulesHeader: "# Linear Mode Rules (Agent Skills)",
    configPath: ".agents/skills/linear-mode-config.json",
  },
};

function normalizeTargetHosts(hosts: readonly string[]): readonly SupportedHost[] {
  if (hosts.length === 0) {
    throw new HostSyncValidationError(
      `hosts must specify at least one supported host (${SUPPORTED_HOSTS.join(", ")})`,
    );
  }
  const selected = new Set<SupportedHost>();
  for (const rawHost of hosts) {
    const normalized = rawHost.trim().toLowerCase();
    if (!SUPPORTED_HOST_SET.has(normalized)) {
      throw new HostSyncValidationError(
        `Unsupported host target "${rawHost}". Supported hosts: ${SUPPORTED_HOSTS.join(", ")}`,
      );
    }
    selected.add(normalized as SupportedHost);
  }
  return SUPPORTED_HOSTS.filter((host) => selected.has(host));
}

function validateConfigInput(config: LinearModeConfig): LinearModeConfig {
  const parsed = parseConfig(config);
  if (!parsed.ok) {
    const summary = parsed.errors
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join("; ");
    throw new HostSyncValidationError(`Invalid Linear Mode config: ${summary}`);
  }
  return parsed.value;
}

function formatAfkArgs(afkArgs: AfkArgs): string {
  return Array.isArray(afkArgs) ? afkArgs.join(" ") : afkArgs;
}

function formatTierSummary(tier: ModelTierConfig): string {
  return `${tier.cli}/${tier.model} (budget=${tier.reasoningBudget}, afk=${formatAfkArgs(tier.afkArgs)})`;
}

function formatRoleTableRow(label: string, pair: RoleTierPair): string {
  return `| ${label} | ${formatTierSummary(pair.primary)} | ${formatTierSummary(pair.secondary)} |`;
}

function renderRoleTableLines(config: LinearModeConfig): readonly string[] {
  const rows: string[] = [
    "| Role | Primary Model Tier | Secondary Model Tier |",
    "| --- | --- | --- |",
    formatRoleTableRow("Coordinator", config.roles.Coordinator),
    formatRoleTableRow("Researcher", config.roles.Researcher),
    formatRoleTableRow("Implementer", config.roles.Implementer),
  ];
  for (const seat of config.roles.Reviewer) {
    rows.push(formatRoleTableRow(`Reviewer[${seat.seatId}]`, seat));
  }
  for (const seat of config.roles.Verifier) {
    rows.push(formatRoleTableRow(`Verifier[${seat.seatId}]`, seat));
  }
  return rows;
}

function renderRedLineLines(config: LinearModeConfig): readonly string[] {
  const { redLine } = config;
  const lines: string[] = [
    `- Block Workflow Changes: ${redLine.blockWorkflowChanges}`,
    `- Absolute Protected Paths: ${redLine.absoluteProtectedPaths.length > 0 ? redLine.absoluteProtectedPaths.join(", ") : "(none)"}`,
  ];
  for (const category of Object.keys(redLine.categoryRules).sort()) {
    const level =
      redLine.categoryRules[category as keyof typeof redLine.categoryRules];
    lines.push(`- Category \`${category}\`: ${level}`);
  }
  for (const ruleKey of Object.keys(redLine.customRules).sort()) {
    lines.push(`- Custom Rule \`${ruleKey}\`: ${redLine.customRules[ruleKey]}`);
  }
  return lines;
}

function renderRulesDocument(
  host: SupportedHost,
  config: LinearModeConfig,
): string {
  const spec = HOST_ARTIFACT_SPECS[host];
  const lines = [
    spec.rulesHeader,
    "",
    "Generated deterministically by `/setup-linear-mode`. Re-run setup after changing Role tiers or Red Line policy.",
    "",
    "## 5-Role Dual Model Tier Routing",
    "",
    ...renderRoleTableLines(config),
    "",
    "## Red Line Policy",
    "",
    ...renderRedLineLines(config),
    "",
    "## Native Fallback Safety Boundary",
    "",
    "- Default first-class transport is Herdr + `patmat` (`HERDR_ENV=1`).",
    "- Outside Herdr, Linear Mode switches to host-native subagents and declares a Startup Gate Capability Matrix.",
    "- Whenever cross-vendor blind Review, pane hard-exhaustion takeover, or independent process cancellation is missing, landing mode is locked to `candidate_pr_only` and verified candidate PRs are routed to the Human Queue.",
  ];
  return `${lines.join("\n")}\n`;
}

function renderConfigJson(host: SupportedHost, config: LinearModeConfig): string {
  return serializeCanonicalJson({
    schemaVersion: 1,
    host,
    generatedBy: "setup-linear-mode",
    roles: config.roles,
    redLine: config.redLine,
    modelAliases: config.modelAliases,
    cliDefaultModels: config.cliDefaultModels,
    transportPolicy: {
      defaultTransport: "herdr-patmat",
      fallbackTransport: "host-native-subagent",
      fallbackLandingMode: "candidate_pr_only",
    },
  });
}

function renderFilesForHost(
  host: SupportedHost,
  config: LinearModeConfig,
): readonly HostAdapterFile[] {
  const spec = HOST_ARTIFACT_SPECS[host];
  return [
    {
      host,
      relativePath: spec.rulesPath,
      format: spec.rulesFormat,
      content: renderRulesDocument(host, config),
    },
    {
      host,
      relativePath: spec.configPath,
      format: "json",
      content: renderConfigJson(host, config),
    },
  ];
}

export function renderHostAdapterFiles(
  input: RenderHostAdapterFilesInput,
): readonly HostAdapterFile[] {
  const validatedConfig = validateConfigInput(input.config);
  const targets = normalizeTargetHosts(input.hosts);
  return targets.flatMap((host) => renderFilesForHost(host, validatedConfig));
}

function syncSingleHostFile(
  repoRoot: string,
  file: HostAdapterFile,
): SyncedHostFile {
  const fullPath = join(repoRoot, file.relativePath);
  const unchanged =
    existsSync(fullPath) && readFileSync(fullPath, "utf8") === file.content;
  if (!unchanged) {
    mkdirSync(dirname(fullPath), { recursive: true });
    const tempPath = `${fullPath}.tmp.${process.pid}`;
    writeFileSync(tempPath, file.content, "utf8");
    renameSync(tempPath, fullPath);
  }
  return {
    host: file.host,
    relativePath: file.relativePath,
    format: file.format,
    path: fullPath,
    changed: !unchanged,
    content: file.content,
  };
}

export function syncHostAdapters(
  input: SyncHostAdaptersInput,
): SyncHostAdaptersResult {
  if (!isNonEmptyString(input.repoRoot)) {
    throw new HostSyncValidationError("repoRoot must be a non-empty path");
  }
  const validatedConfig = validateConfigInput(input.config);
  const targets = normalizeTargetHosts(input.hosts);
  const rendered = targets.flatMap((host) =>
    renderFilesForHost(host, validatedConfig),
  );
  const files = rendered.map((file) => syncSingleHostFile(input.repoRoot, file));
  return {
    hosts: targets,
    changed: files.some((file) => file.changed),
    files,
  };
}
