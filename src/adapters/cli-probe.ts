import { execFileSync } from "node:child_process";
import type { DetectedCli, KnownAgentCli } from "../domain/types.ts";

export interface CliCommandResult {
  readonly found: boolean;
  readonly path?: string;
  readonly version?: string;
}

export interface CliProbe {
  probe(cliName: string): Promise<CliCommandResult> | CliCommandResult;
}

export type CommandExecutor = (
  command: string,
  args: readonly string[],
) => string | undefined;

export interface CliMetadata {
  readonly vendor: string;
  readonly defaultModel: string;
}

export const KNOWN_AGENT_CLI_METADATA: Readonly<
  Record<KnownAgentCli, CliMetadata>
> = {
  claude: { vendor: "anthropic", defaultModel: "claude-opus-4-6" },
  codex: { vendor: "openai", defaultModel: "gpt-5.4" },
  gemini: { vendor: "google", defaultModel: "gemini-2.5-pro" },
  agy: { vendor: "google", defaultModel: "gemini-2.5-pro" },
  grok: { vendor: "xai", defaultModel: "grok-4" },
  cursor: { vendor: "cursor", defaultModel: "auto" },
  kimi: { vendor: "moonshot", defaultModel: "kimi-k2" },
  opencode: { vendor: "opencode", defaultModel: "auto" },
  pi: { vendor: "pi", defaultModel: "auto" },
};

export const DEFAULT_CLI_CANDIDATES: readonly KnownAgentCli[] = [
  "claude",
  "codex",
  "gemini",
  "agy",
  "grok",
  "cursor",
  "kimi",
  "opencode",
  "pi",
];

const MODEL_VENDOR_PREFIXES: readonly (readonly [string, string])[] = [
  ["claude", "anthropic"],
  ["gpt", "openai"],
  ["o1", "openai"],
  ["o3", "openai"],
  ["o4", "openai"],
  ["codex", "openai"],
  ["gemini", "google"],
  ["grok", "xai"],
  ["kimi", "moonshot"],
];

export function getCliMetadata(cli: string): CliMetadata | undefined {
  const key = cli.trim().toLowerCase();
  if (Object.hasOwn(KNOWN_AGENT_CLI_METADATA, key)) {
    return KNOWN_AGENT_CLI_METADATA[key as KnownAgentCli];
  }
  return undefined;
}

export function inferVendorForModel(model: string): string | undefined {
  const normalized = model.trim().toLowerCase();
  for (const [prefix, vendor] of MODEL_VENDOR_PREFIXES) {
    if (normalized.startsWith(prefix)) {
      return vendor;
    }
  }
  return undefined;
}

export function inferVendorForCliOrModel(
  cli: string,
  model: string,
): string | undefined {
  const fromModel = inferVendorForModel(model);
  if (fromModel !== undefined) {
    return fromModel;
  }
  return getCliMetadata(cli)?.vendor;
}

function defaultExec(
  command: string,
  args: readonly string[],
): string | undefined {
  try {
    return execFileSync(command, [...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

function firstNonEmptyLine(text: string | undefined): string | undefined {
  if (text === undefined) {
    return undefined;
  }
  return text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part !== "");
}

export function createLocalCliProbe(
  exec: CommandExecutor = defaultExec,
): CliProbe {
  return {
    probe(cliName: string): CliCommandResult {
      const resolvedPath = firstNonEmptyLine(exec("which", [cliName]));
      if (resolvedPath === undefined) {
        return { found: false };
      }

      const version = firstNonEmptyLine(exec(resolvedPath, ["--version"]));
      return version !== undefined
        ? { found: true, path: resolvedPath, version }
        : { found: true, path: resolvedPath };
    },
  };
}

function buildDetectedCli(
  cli: string,
  result: CliCommandResult,
): DetectedCli {
  const metadata = getCliMetadata(cli);
  const path = result.path !== undefined ? result.path : cli;
  return {
    cli,
    path,
    ...(result.version !== undefined ? { version: result.version } : {}),
    ...(metadata !== undefined
      ? { vendor: metadata.vendor, defaultModel: metadata.defaultModel }
      : {}),
  };
}

export async function detectInstalledClis(
  probe: CliProbe,
  candidates: readonly string[] = DEFAULT_CLI_CANDIDATES,
): Promise<readonly DetectedCli[]> {
  const seen = new Set<string>();
  const detected: DetectedCli[] = [];

  for (const rawCandidate of candidates) {
    const cli = rawCandidate.trim();
    if (cli === "" || seen.has(cli)) {
      continue;
    }
    seen.add(cli);
    const result = await probe.probe(cli);
    if (result.found) {
      detected.push(buildDetectedCli(cli, result));
    }
  }

  return detected;
}
