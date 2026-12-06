import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createSpawnLiveRunner,
  type LiveCommandResult,
  type LiveCommandRunner,
} from "../src/adapters/live/runner.ts";

export interface HerdrPatmatContractSpec {
  readonly schemaVersion: string;
  readonly patmatHelpRequiredFlags: readonly string[];
  readonly herdrAgentWaitRequiredFlags: readonly string[];
  readonly herdrAgentWaitStates: readonly string[];
  readonly herdrTabCreateRequiredFlags: readonly string[];
  readonly herdrAgentStartRequiredFlags: readonly string[];
  readonly herdrNotificationShowRequiredFlags: readonly string[];
  readonly herdrNotificationSounds: readonly string[];
}

export interface LiveContractCheckOptions {
  readonly requireLive?: boolean;
  readonly contract?: HerdrPatmatContractSpec;
  readonly runner?: LiveCommandRunner;
}

export interface LiveContractCheckResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly exitCode: number;
  readonly violations: readonly string[];
  readonly summary: string;
}

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_CONTRACT_PATH = resolve(
  dirname(SCRIPT_PATH),
  "..",
  "tests",
  "fixtures",
  "herdr-patmat-contract.json",
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringArray(
  record: Record<string, unknown>,
  key: string,
): readonly string[] {
  const value = record[key];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`Invalid contract fixture field "${key}"`);
  }
  return value;
}

export function loadHerdrPatmatContract(
  filePath = DEFAULT_CONTRACT_PATH,
): HerdrPatmatContractSpec {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (!isRecord(parsed) || typeof parsed.schemaVersion !== "string") {
    throw new Error(`Invalid Herdr/patmat contract fixture at ${filePath}`);
  }
  return {
    schemaVersion: parsed.schemaVersion,
    patmatHelpRequiredFlags: readStringArray(parsed, "patmatHelpRequiredFlags"),
    herdrAgentWaitRequiredFlags: readStringArray(
      parsed,
      "herdrAgentWaitRequiredFlags",
    ),
    herdrAgentWaitStates: readStringArray(parsed, "herdrAgentWaitStates"),
    herdrTabCreateRequiredFlags: readStringArray(
      parsed,
      "herdrTabCreateRequiredFlags",
    ),
    herdrAgentStartRequiredFlags: readStringArray(
      parsed,
      "herdrAgentStartRequiredFlags",
    ),
    herdrNotificationShowRequiredFlags: readStringArray(
      parsed,
      "herdrNotificationShowRequiredFlags",
    ),
    herdrNotificationSounds: readStringArray(
      parsed,
      "herdrNotificationSounds",
    ),
  };
}

function findMissingTokens(
  text: string,
  requiredGroups: readonly (readonly string[])[],
  label: string,
): readonly string[] {
  return requiredGroups.flatMap((tokens) =>
    tokens
      .filter((token) => !text.includes(token))
      .map((token) => `${label} missing expected token "${token}"`),
  );
}

type HelpContractValidator = (
  stdout: string,
  contract: HerdrPatmatContractSpec,
) => readonly string[];

function createHelpValidator(
  label: string,
  selectGroups: (
    contract: HerdrPatmatContractSpec,
  ) => readonly (readonly string[])[],
): HelpContractValidator {
  return (stdout, contract) =>
    findMissingTokens(stdout, selectGroups(contract), label);
}

export const validatePatmatHelpContract = createHelpValidator(
  "patmat help",
  (c) => [c.patmatHelpRequiredFlags],
);

export const validateHerdrWaitHelpContract = createHelpValidator(
  "herdr agent wait --help",
  (c) => [c.herdrAgentWaitRequiredFlags, c.herdrAgentWaitStates],
);

export const validateHerdrTabCreateHelpContract = createHelpValidator(
  "herdr tab create --help",
  (c) => [c.herdrTabCreateRequiredFlags],
);

export const validateHerdrAgentStartHelpContract = createHelpValidator(
  "herdr agent start --help",
  (c) => [c.herdrAgentStartRequiredFlags],
);

export const validateHerdrNotificationShowHelpContract = createHelpValidator(
  "herdr notification show --help",
  (c) => [c.herdrNotificationShowRequiredFlags, c.herdrNotificationSounds],
);

function validateRosterEntryShape(
  entry: unknown,
  index: number,
): readonly string[] {
  if (!isRecord(entry)) {
    return [`patmat who --json entry[${index}] must be a JSON object`];
  }
  const issues: string[] = [];
  if (entry.pane_id !== undefined && typeof entry.pane_id !== "string") {
    issues.push(`patmat who --json entry[${index}].pane_id must be a string`);
  }
  if (
    entry.agent_status !== undefined &&
    typeof entry.agent_status !== "string"
  ) {
    issues.push(
      `patmat who --json entry[${index}].agent_status must be a string`,
    );
  }
  if (
    entry.tokens !== undefined &&
    entry.tokens !== null &&
    !isRecord(entry.tokens)
  ) {
    issues.push(
      `patmat who --json entry[${index}].tokens must be an object or null`,
    );
  }
  return issues;
}

export function validatePatmatWhoContract(stdout: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return ["patmat who --json did not return valid JSON"];
  }
  if (!Array.isArray(parsed)) {
    return ["patmat who --json root payload must be a JSON array"];
  }
  return parsed.flatMap((entry, index) => validateRosterEntryShape(entry, index));
}

function isUnavailableError(output: LiveCommandResult): boolean {
  if (output.errorCode === "ENOENT" || output.errorCode === "EPERM") {
    return true;
  }
  const detail = `${output.stderr}\n${output.stdout}`;
  return /operation not permitted|permission denied|not inside herdr|socket/i.test(
    detail,
  );
}

function buildSkippedResult(reason: string): LiveContractCheckResult {
  return {
    ok: true,
    skipped: true,
    exitCode: 0,
    violations: [],
    summary: `check:live-contract: skipped (${reason})`,
  };
}

function buildOutcome(
  violations: readonly string[],
  schemaVersion: string,
): LiveContractCheckResult {
  if (violations.length === 0) {
    return {
      ok: true,
      skipped: false,
      exitCode: 0,
      violations: [],
      summary: `check:live-contract: ok (${schemaVersion}, 0 violations)`,
    };
  }
  return {
    ok: false,
    skipped: false,
    exitCode: 1,
    violations,
    summary: `check:live-contract: failed (${violations.length} violation(s))`,
  };
}

function checkCommandResult(
  label: string,
  output: LiveCommandResult,
  validate: (stdout: string) => readonly string[],
): readonly string[] {
  if (!output.ok) {
    const detail = (output.stderr || output.stdout).trim() || "non-zero exit";
    return [`${label} failed: ${detail}`];
  }
  return validate(output.stdout);
}

export function runLiveContractCheck(
  options: LiveContractCheckOptions = {},
): LiveContractCheckResult {
  const contract = options.contract ?? loadHerdrPatmatContract();
  const runner = options.runner ?? createSpawnLiveRunner(5_000);
  const requireLive = options.requireLive === true;

  const patmatHelp = runner("patmat", ["help"]);
  const herdrWaitHelp = runner("herdr", ["agent", "wait", "--help"]);
  const herdrTabCreateHelp = runner("herdr", ["tab", "create", "--help"]);
  const herdrAgentStartHelp = runner("herdr", ["agent", "start", "--help"]);
  const herdrNotifyHelp = runner("herdr", ["notification", "show", "--help"]);
  const patmatWho = runner("patmat", ["who", "--json"]);

  const probes = [
    patmatHelp,
    herdrWaitHelp,
    herdrTabCreateHelp,
    herdrAgentStartHelp,
    herdrNotifyHelp,
    patmatWho,
  ];
  if (!requireLive && probes.some((res) => !res.ok && isUnavailableError(res))) {
    return buildSkippedResult(
      "herdr/patmat CLI or host socket unavailable; pass --require-live outside sandbox to enforce",
    );
  }

  const violations = [
    ...checkCommandResult("patmat help", patmatHelp, (out) =>
      validatePatmatHelpContract(out, contract),
    ),
    ...checkCommandResult("herdr agent wait --help", herdrWaitHelp, (out) =>
      validateHerdrWaitHelpContract(out, contract),
    ),
    ...checkCommandResult(
      "herdr tab create --help",
      herdrTabCreateHelp,
      (out) => validateHerdrTabCreateHelpContract(out, contract),
    ),
    ...checkCommandResult(
      "herdr agent start --help",
      herdrAgentStartHelp,
      (out) => validateHerdrAgentStartHelpContract(out, contract),
    ),
    ...checkCommandResult(
      "herdr notification show --help",
      herdrNotifyHelp,
      (out) => validateHerdrNotificationShowHelpContract(out, contract),
    ),
    ...checkCommandResult("patmat who --json", patmatWho, (out) =>
      validatePatmatWhoContract(out),
    ),
  ];
  return buildOutcome(violations, contract.schemaVersion);
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === SCRIPT_PATH
) {
  const requireLive = process.argv.includes("--require-live");
  const result = runLiveContractCheck({ requireLive });
  if (result.ok) {
    process.stdout.write(`${result.summary}\n`);
  } else {
    process.stderr.write(`${result.summary}\n`);
    for (const violation of result.violations) {
      process.stderr.write(`  - ${violation}\n`);
    }
    process.exitCode = result.exitCode;
  }
}

export const CONTRACT_FIXTURE_PATH = join(
  "tests",
  "fixtures",
  "herdr-patmat-contract.json",
);
