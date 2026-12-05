import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type AfkArgs,
  type HostAdapterFile,
  type HostArtifactFormat,
  type LinearModeConfig,
  type ModelTierConfig,
  type RoleTierPair,
  SUPPORTED_HOSTS,
  type SupportedHost,
  type SyncedHostFile,
  type SyncHostAdaptersResult,
} from "../domain/types.ts";
import { isNonEmptyString, isPositiveSafeInt } from "../ledger/ledger.ts";

export {
  SUPPORTED_HOSTS,
  type HostAdapterFile,
  type HostArtifactFormat,
  type SupportedHost,
  type SyncedHostFile,
  type SyncHostAdaptersResult,
};

export class HostSyncValidationError extends Error {
  override readonly name = "HostSyncValidationError";

  constructor(message: string) {
    super(message);
  }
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

interface HostArtifactSpec {
  readonly rulesPath: string;
  readonly rulesFormat: "markdown" | "mdc";
  readonly rulesHeader: string;
  readonly configPath: string;
}

const SUPPORTED_HOST_MAP: ReadonlyMap<string, SupportedHost> = new Map(
  SUPPORTED_HOSTS.map((host) => [host, host]),
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeJsonValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function serializeCanonicalJson(value: unknown): string {
  return `${JSON.stringify(canonicalizeJsonValue(value), null, 2)}\n`;
}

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
    const matched = SUPPORTED_HOST_MAP.get(normalized);
    if (matched === undefined) {
      throw new HostSyncValidationError(
        `Unsupported host target "${rawHost}". Supported hosts: ${SUPPORTED_HOSTS.join(", ")}`,
      );
    }
    selected.add(matched);
  }
  return SUPPORTED_HOSTS.filter((host) => selected.has(host));
}

function isValidAfkArgs(value: unknown): boolean {
  return (
    value === "auto" ||
    value === "inherit-parent" ||
    (Array.isArray(value) && value.every((item) => isNonEmptyString(item)))
  );
}

function isValidTier(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value.cli) &&
    isNonEmptyString(value.model) &&
    isNonEmptyString(value.reasoningBudget) &&
    isValidAfkArgs(value.afkArgs)
  );
}

function isValidRolePair(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isValidTier(value.primary) &&
    isValidTier(value.secondary)
  );
}

function isValidPanelSeats(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (seat) =>
        isPlainObject(seat) &&
        isNonEmptyString(seat.seatId) &&
        isValidRolePair(seat),
    )
  );
}

function isValidRoles(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isValidRolePair(value.Coordinator) &&
    isValidRolePair(value.Researcher) &&
    isValidRolePair(value.Implementer) &&
    isValidPanelSeats(value.Reviewer) &&
    isValidPanelSeats(value.Verifier)
  );
}

function isValidRedLine(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isPlainObject(value.categoryRules) &&
    Array.isArray(value.absoluteProtectedPaths) &&
    value.absoluteProtectedPaths.every((entry) => isNonEmptyString(entry)) &&
    isPlainObject(value.customRules) &&
    typeof value.blockWorkflowChanges === "boolean"
  );
}

function isValidExecution(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (!isPlainObject(value)) {
    return false;
  }
  const validMax =
    value.maxParallelTickets === undefined ||
    isPositiveSafeInt(value.maxParallelTickets);
  const validSerialize =
    value.serializeVerification === undefined ||
    typeof value.serializeVerification === "boolean";
  return validMax && validSerialize;
}

function isValidConfigMetadata(raw: Record<string, unknown>): boolean {
  return (
    isPlainObject(raw.modelAliases) &&
    isPlainObject(raw.cliDefaultModels) &&
    isValidExecution(raw.execution)
  );
}

function validateConfigInput(config: LinearModeConfig): LinearModeConfig {
  const raw: unknown = config;
  if (
    !isPlainObject(raw) ||
    raw.schemaVersion !== 1 ||
    !isValidRoles(raw.roles) ||
    !isValidRedLine(raw.redLine) ||
    !isValidConfigMetadata(raw)
  ) {
    throw new HostSyncValidationError(
      "Invalid Linear Mode config: expected schemaVersion 1 with valid roles, redLine, model maps, and optional execution settings",
    );
  }
  return config;
}

function formatAfkArgs(afkArgs: AfkArgs): string {
  return typeof afkArgs === "string" ? afkArgs : afkArgs.join(" ");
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

function compareAsciiKeys(
  [a]: readonly [string, unknown],
  [b]: readonly [string, unknown],
): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function renderRedLineLines(config: LinearModeConfig): readonly string[] {
  const { redLine } = config;
  const lines: string[] = [
    `- Block Workflow Changes: ${redLine.blockWorkflowChanges}`,
    `- Absolute Protected Paths: ${redLine.absoluteProtectedPaths.length > 0 ? redLine.absoluteProtectedPaths.join(", ") : "(none)"}`,
  ];
  for (const [category, level] of Object.entries(redLine.categoryRules).sort(
    compareAsciiKeys,
  )) {
    lines.push(`- Category \`${category}\`: ${level}`);
  }
  for (const [ruleKey, level] of Object.entries(redLine.customRules).sort(
    compareAsciiKeys,
  )) {
    lines.push(`- Custom Rule \`${ruleKey}\`: ${level}`);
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
    ...(config.execution !== undefined ? { execution: config.execution } : {}),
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
