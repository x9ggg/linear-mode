import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createHerdrPatmatPreflightTransport,
  createSpawnLiveRunner,
  type LiveCommandRunner,
} from "../src/adapters/live-cli.ts";
import {
  type AuditDigest,
  buildAuditDigest,
  deliverAuditDigestAndNotify,
  type DeliverAuditDigestResult,
  type HerdrNotificationPayload,
  parseAuditDigest,
} from "../src/audit/digest.ts";
import {
  buildDefaultConfigFromClis,
  DEFAULT_RED_LINE_POLICY,
} from "../src/config/setup.ts";
import {
  buildRoleEnv,
  GITHUB_WRITE_TOKEN_ENV_VARS,
  type HerdrPatmatTransport,
  type RoleSpawnSpec,
  type SpawnedSubagentHandle,
} from "../src/dispatch/herdr-patmat.ts";
import { isNonEmptyString, isPlainRecord } from "../src/domain/guards.ts";
import type { LinearModeConfig } from "../src/domain/types.ts";
import {
  inspectGitWorktreeDirty,
  type PullRequestSnapshot,
} from "../src/gate/merge-gate.ts";
import type { ChangesetFile } from "../src/gate/redline.ts";
import { loadRunLedger } from "../src/ledger/ledger.ts";
import {
  optionalRedactedField,
  optionalRedactedObject,
  redactSensitiveText,
  redactStringList,
} from "../src/ledger/redaction.ts";
import {
  runSingleTicketLoop,
  type SingleTicketLoopResult,
  type SingleTicketRemoteAdapter,
  type SingleTicketWorkspaceAdapter,
} from "../src/orchestrator/single-ticket.ts";
import { loadPersistedPlaybookRoutes } from "../src/playbook/router.ts";
import {
  buildStartupGatePrompt,
  freezeRunSnapshot,
  type FrozenRunSnapshot,
} from "../src/preflight/gate.ts";
import {
  type CliProbeHandle,
  type CliProbeTransport,
  createEnvCredentialProbe,
  createFsSkillProbe,
  createFsWorktreeParentProbe,
  createGitPreflightRepoProbe,
  DEFAULT_REQUIRED_SKILLS,
  type PreflightReport,
  runPreflight,
} from "../src/preflight/probe.ts";
import {
  applyRatchetToRepo,
  createRetroOutputs,
  formatRetroContextMarkdown,
  isRatchetApplicableToRun,
  loadRetroContext,
  type RetroOutputBundle,
  saveAuditDigest,
} from "../src/retro/retro.ts";
import { createRunBudgetState } from "../src/state/budget.ts";
import {
  openRunControlPlane,
  type RunControlPlane,
} from "../src/state/checkpoint.ts";
import {
  ensureRunStateDirs,
  type RunStatePaths,
} from "../src/state/paths.ts";

export interface SmokeCommandResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
  readonly errorCode?: string;
}

export type SmokeCommandRunner = (
  command: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs?: number;
    readonly input?: string;
  },
) => SmokeCommandResult;

export interface RunSmokeOptions {
  readonly outputDir?: string;
  readonly runner?: SmokeCommandRunner;
  readonly cliRunner?: SmokeCommandRunner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly liveNotify?: boolean;
  readonly requireLiveHerdr?: boolean;
  readonly livePatmatCli?: string;
  readonly livePatmatModel?: string;
  readonly keepTempDir?: boolean;
}

export interface SmokeStageCheck {
  readonly stage: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface HerdrLiveTabExercise {
  readonly executed: boolean;
  readonly tabId?: string;
  readonly paneId?: string;
  readonly matchedHeadSha: boolean;
  readonly tabClosed: boolean;
  readonly zeroLeakedTabs: boolean;
  readonly detail: string;
}

export interface PatmatLiveCardExercise {
  readonly executed: boolean;
  readonly marker: string;
  readonly cardPosted: boolean;
  readonly verifiedInWho: boolean;
  readonly priorCardRestored: boolean;
  readonly detail: string;
}

export interface PatmatLiveTransportExercise {
  readonly mode: "live_cli" | "real_adapter_zero_quota";
  readonly cli?: string;
  readonly spawned: boolean;
  readonly askSent: boolean;
  readonly ackVerified: boolean;
  readonly replyVerified: boolean;
  readonly dismissed: boolean;
  readonly detail: string;
}

export interface SmokeCliCommandResult {
  readonly subcommand: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface SmokeCliExerciseSummary {
  readonly executed: boolean;
  readonly allPassed: boolean;
  readonly results: readonly SmokeCliCommandResult[];
}

export interface SmokeVerificationReport {
  readonly ok: boolean;
  readonly runId: string;
  readonly specId: string;
  readonly requireLiveHerdr: boolean;
  readonly herdrProbe: {
    readonly available: boolean;
    readonly version?: string;
    readonly statusSummary: string;
    readonly notificationSent: boolean;
    readonly liveTabExercise?: HerdrLiveTabExercise;
  };
  readonly patmatProbe: {
    readonly available: boolean;
    readonly doctorOk?: boolean;
    readonly whoSummary: string;
    readonly liveCardExercise?: PatmatLiveCardExercise;
    readonly liveTransportExercise?: PatmatLiveTransportExercise;
  };
  readonly cliExercise?: SmokeCliExerciseSummary;
  readonly baseSha: string;
  readonly candidateHeadSha: string;
  readonly landedSha: string;
  readonly stages: readonly SmokeStageCheck[];
  readonly auditDigestPath?: string;
  readonly writtenFiles: readonly string[];
}

interface HerdrPatmatProbeSummary {
  readonly herdrAvailable: boolean;
  readonly herdrVersion?: string;
  readonly herdrStatus: string;
  readonly patmatAvailable: boolean;
  readonly patmatDoctorOk: boolean;
  readonly patmatWho: string;
  readonly patmatWhoRaw: string;
}

interface PatmatCardSnapshot {
  readonly name: string;
  readonly role: string;
  readonly doing?: string;
}

interface SmokeVerifierOutcome {
  readonly passed: boolean;
  readonly verifiedSha: string;
  readonly exitCode: number;
  readonly output: string;
  readonly command: string;
  readonly evidenceFile: string;
}

interface OrchestratedTicketOutput {
  readonly paths: RunStatePaths;
  readonly controlPlane: RunControlPlane;
  readonly ticketBranch: string;
  readonly candidateHeadSha: string;
  readonly landedSha: string;
  readonly changeset: readonly ChangesetFile[];
  readonly implementationCheck: SmokeStageCheck;
  readonly reviewCheck: SmokeStageCheck;
  readonly mergeCheck: SmokeStageCheck;
}

const SMOKE_SCRIPT_PATH = fileURLToPath(import.meta.url);
const LINEAR_MODE_BIN_PATH = resolve(
  dirname(SMOKE_SCRIPT_PATH),
  "..",
  "bin",
  "linear-mode.ts",
);

export function createExecSmokeRunner(): SmokeCommandRunner {
  const liveRunner = createSpawnLiveRunner(10_000);
  return (command, args, options = {}) => liveRunner(command, args, options);
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeRepoFile(
  repoDir: string,
  relPath: string,
  content: string,
): void {
  const fullPath = join(repoDir, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function createControlledSmokeRepo(baseTempDir: string): {
  readonly originDir: string;
  readonly workDir: string;
  readonly baseSha: string;
} {
  const originDir = join(baseTempDir, "origin.git");
  const workDir = join(baseTempDir, "work");
  mkdirSync(originDir, { recursive: true });
  runGit(originDir, ["init", "--bare", "-b", "main"]);
  runGit(baseTempDir, ["clone", originDir, workDir]);
  runGit(workDir, ["config", "user.name", "Linear Mode Smoke"]);
  runGit(workDir, ["config", "user.email", "smoke@linear-mode.local"]);

  writeRepoFile(
    workDir,
    "GLOSSARY.md",
    "# Linear Mode Smoke Glossary\n\n**Ratchet**: Future-runs-only rule update.\n",
  );
  writeRepoFile(
    workDir,
    "docs/adr/0001-herdr-patmat-first-class-transport.md",
    "---\nstatus: accepted\n---\n\n# Herdr + patmat Transport\n\nFirst-class bus.\n",
  );
  writeRepoFile(
    workDir,
    "docs/adr/0002-per-ticket-pr-and-local-merge-gate.md",
    "---\nstatus: accepted\n---\n\n# Per-Ticket PRs with SHA-Bound Merge Gate\n\nOriginal ADR-0002 policy.\n",
  );
  runGit(workDir, ["add", "."]);
  runGit(workDir, ["commit", "-m", "chore: seed controlled smoke repository"]);
  runGit(workDir, ["push", "-u", "origin", "main"]);
  const baseSha = runGit(workDir, ["rev-parse", "HEAD"]);
  return { originDir, workDir, baseSha };
}

function seedSmokeSkillsDir(baseTempDir: string): string {
  const skillsDir = join(baseTempDir, "smoke-skills");
  for (const skillName of DEFAULT_REQUIRED_SKILLS) {
    writeRepoFile(
      skillsDir,
      `${skillName}/SKILL.md`,
      `---\nname: ${skillName}\nversion: smoke-${skillName}\n---\n\n# ${skillName}\n`,
    );
  }
  return skillsDir;
}

function readNestedRecord(
  parent: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  if (parent === undefined) {
    return undefined;
  }
  const value = parent[key];
  return isPlainRecord(value) ? value : undefined;
}

function readFirstKey(
  records: readonly (Record<string, unknown> | undefined)[],
  key: string,
): string | undefined {
  for (const record of records) {
    if (record !== undefined && isNonEmptyString(record[key])) {
      return record[key].trim();
    }
  }
  return undefined;
}

export function parseHerdrTabCreateIds(stdout: string): {
  readonly tabId?: string;
  readonly paneId?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {};
  }
  const root = isPlainRecord(parsed) ? parsed : undefined;
  const result = readNestedRecord(root, "result");
  const tab = readNestedRecord(result, "tab") ?? readNestedRecord(root, "tab");
  const rootPane = readNestedRecord(result, "root_pane");
  const pane =
    readNestedRecord(result, "pane") ?? readNestedRecord(root, "pane");
  const tabId = readFirstKey([tab, result, root], "tab_id");
  const paneId = readFirstKey([rootPane, pane, result, root], "pane_id");
  return {
    ...(tabId !== undefined ? { tabId } : {}),
    ...(paneId !== undefined ? { paneId } : {}),
  };
}

function summarizeRunnerError(result: SmokeCommandResult): string {
  const detail = redactSensitiveText(result.stderr || result.stdout).trim();
  return detail !== "" ? detail : "unknown error";
}

function executeHerdrPaneRoundTrip(
  runner: SmokeCommandRunner,
  tabId: string,
  paneId: string,
  expectedSha: string,
): { readonly matchedHeadSha: boolean; readonly detail: string } {
  const runRes = runner("herdr", ["pane", "run", paneId, "git rev-parse HEAD"]);
  if (!runRes.ok) {
    return {
      matchedHeadSha: false,
      detail: `herdr pane run failed on ${paneId}: ${summarizeRunnerError(runRes)}`,
    };
  }
  runner("herdr", [
    "pane",
    "wait-output",
    paneId,
    "--match",
    expectedSha,
    "--timeout",
    "5000",
  ]);
  const readRes = runner("herdr", ["pane", "read", paneId, "--lines", "20"]);
  const matchedHeadSha = readRes.ok && readRes.stdout.includes(expectedSha);
  const detail = matchedHeadSha
    ? `tab=${tabId}, pane=${paneId}, matchedHeadSha=${expectedSha.slice(0, 12)}`
    : `herdr pane read on ${paneId} did not include expected HEAD SHA ${expectedSha.slice(0, 12)}`;
  return { matchedHeadSha, detail };
}

function closeHerdrTabSafe(
  runner: SmokeCommandRunner,
  tabId: string | undefined,
): boolean {
  return tabId !== undefined ? runner("herdr", ["tab", "close", tabId]).ok : false;
}

function verifyZeroLeakedTab(
  runner: SmokeCommandRunner,
  tabId: string | undefined,
  paneId: string | undefined,
  tabClosed: boolean,
): boolean {
  if (tabId === undefined || !tabClosed) {
    return false;
  }
  const listRes = runner("herdr", ["tab", "list"]);
  if (!listRes.ok) {
    return false;
  }
  const hasTab = listRes.stdout.includes(tabId);
  const hasPane = paneId !== undefined && listRes.stdout.includes(paneId);
  return !hasTab && !hasPane;
}

function runLiveHerdrTabExercise(
  runner: SmokeCommandRunner,
  workDir: string,
  expectedSha: string,
): HerdrLiveTabExercise {
  const created = runner("herdr", [
    "tab",
    "create",
    "--cwd",
    workDir,
    "--label",
    "linear-mode-smoke",
    "--no-focus",
  ]);
  const { tabId, paneId } = parseHerdrTabCreateIds(created.stdout);
  let matchedHeadSha = false;
  let detail = "";
  let tabClosed = false;
  let zeroLeakedTabs = false;

  try {
    if (created.ok && tabId !== undefined && paneId !== undefined) {
      const roundTrip = executeHerdrPaneRoundTrip(
        runner,
        tabId,
        paneId,
        expectedSha,
      );
      matchedHeadSha = roundTrip.matchedHeadSha;
      detail = roundTrip.detail;
    } else {
      detail = `herdr tab create failed or missing tab/pane id: ${summarizeRunnerError(created)}`;
    }
  } finally {
    tabClosed = closeHerdrTabSafe(runner, tabId);
    zeroLeakedTabs = verifyZeroLeakedTab(runner, tabId, paneId, tabClosed);
  }

  return {
    executed: true,
    ...(tabId !== undefined ? { tabId } : {}),
    ...(paneId !== undefined ? { paneId } : {}),
    matchedHeadSha,
    tabClosed,
    zeroLeakedTabs,
    detail: `${detail}, tabClosed=${String(tabClosed)}, zeroLeakedTabs=${String(zeroLeakedTabs)}`,
  };
}

function parseJsonArrayRecords(
  stdout: string,
): readonly Record<string, unknown>[] {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is Record<string, unknown> =>
      isPlainRecord(item),
    );
  } catch {
    return [];
  }
}

function pickFirstNonEmpty(values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (isNonEmptyString(value)) {
      return value.trim();
    }
  }
  return undefined;
}

function getPatmatEntryTokens(
  entry: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return isPlainRecord(entry.tokens) ? entry.tokens : undefined;
}

function toPatmatCardSnapshot(
  entry: Record<string, unknown>,
): PatmatCardSnapshot | undefined {
  const tokens = getPatmatEntryTokens(entry);
  const name = pickFirstNonEmpty([tokens?.short, tokens?.name, entry.name]);
  const role = pickFirstNonEmpty([tokens?.role, entry.role]);
  if (name === undefined || role === undefined) {
    return undefined;
  }
  const doing = pickFirstNonEmpty([tokens?.doing, entry.doing]);
  return doing !== undefined ? { name, role, doing } : { name, role };
}

function findEntryById(
  entries: readonly Record<string, unknown>[],
  envValue: string | undefined,
  keys: readonly string[],
): Record<string, unknown> | undefined {
  if (!isNonEmptyString(envValue)) {
    return undefined;
  }
  return entries.find((item) => keys.some((key) => item[key] === envValue));
}

function findPriorPatmatCard(
  whoStdout: string,
  env: Readonly<Record<string, string | undefined>>,
): PatmatCardSnapshot | undefined {
  const entries = parseJsonArrayRecords(whoStdout);
  const entry =
    findEntryById(entries, env.HERDR_PANE_ID, ["pane_id", "pane"]) ??
    findEntryById(entries, env.HC_TERMINAL_ID, ["terminal_id"]) ??
    entries.find((item) => item.focused === true);
  return entry !== undefined ? toPatmatCardSnapshot(entry) : undefined;
}

function entryHasCardMarker(
  entry: Record<string, unknown>,
  marker: string,
): boolean {
  const tokenDoing = getPatmatEntryTokens(entry)?.doing;
  if (isNonEmptyString(tokenDoing) && tokenDoing.includes(marker)) {
    return true;
  }
  return isNonEmptyString(entry.doing) && entry.doing.includes(marker);
}

function hasCardMarkerInWho(whoStdout: string, marker: string): boolean {
  return parseJsonArrayRecords(whoStdout).some((entry) =>
    entryHasCardMarker(entry, marker),
  );
}

function restorePriorPatmatCard(
  runner: SmokeCommandRunner,
  prior: PatmatCardSnapshot | undefined,
): boolean {
  if (prior === undefined) {
    return false;
  }
  const args = [
    "card",
    "--name",
    prior.name,
    "--role",
    prior.role,
    ...(prior.doing !== undefined ? ["--doing", prior.doing] : []),
  ];
  return runner("patmat", args).ok;
}

function runLivePatmatCardExercise(
  runner: SmokeCommandRunner,
  runId: string,
  initialWhoStdout: string,
  env: Readonly<Record<string, string | undefined>>,
): PatmatLiveCardExercise {
  const marker = `smoke-verify:${runId}`;
  const prior = findPriorPatmatCard(initialWhoStdout, env);
  let cardPosted = false;
  let verifiedInWho = false;
  let priorCardRestored = false;
  let detail = "";

  try {
    const posted = runner("patmat", [
      "card",
      "--name",
      "lm-smoke",
      "--role",
      "smoke verifier",
      "--doing",
      marker,
    ]);
    cardPosted = posted.ok;
    if (!posted.ok) {
      detail = `patmat card failed: ${summarizeRunnerError(posted)}`;
    } else {
      const whoRes = runner("patmat", ["who", "--json"]);
      verifiedInWho =
        whoRes.ok && hasCardMarkerInWho(whoRes.stdout, marker);
      detail = verifiedInWho
        ? `marker=${marker} verified via patmat who --json`
        : `patmat who --json did not contain marker ${marker}`;
    }
  } finally {
    priorCardRestored = restorePriorPatmatCard(runner, prior);
  }

  return {
    executed: true,
    marker,
    cardPosted,
    verifiedInWho,
    priorCardRestored,
    detail: `${detail}, priorCardRestored=${String(priorCardRestored)}`,
  };
}

function formatProbeText(result: SmokeCommandResult): string {
  const text = (result.ok ? result.stdout : result.stderr).trim();
  return redactSensitiveText(text !== "" ? text : "unavailable");
}

function probeHerdrAndPatmat(
  runner: SmokeCommandRunner,
): HerdrPatmatProbeSummary {
  const ver = runner("herdr", ["--version"]);
  const status = runner("herdr", ["status"]);
  const patmatWho = runner("patmat", ["who", "--json"]);
  const patmatDoctor = runner("patmat", ["doctor"]);
  return {
    herdrAvailable: ver.ok,
    ...(ver.ok ? { herdrVersion: ver.stdout.trim() } : {}),
    herdrStatus: formatProbeText(status),
    patmatAvailable: patmatWho.ok,
    patmatDoctorOk: patmatDoctor.ok,
    patmatWho: formatProbeText(patmatWho),
    patmatWhoRaw: patmatWho.ok ? patmatWho.stdout : "",
  };
}

function runLocalSquashMerge(
  workDir: string,
  headBranch: string,
  matchHeadCommit: string,
): string {
  runGit(workDir, ["checkout", "main"]);
  runGit(workDir, ["fetch", "origin", headBranch]);
  runGit(workDir, ["merge", "--squash", `origin/${headBranch}`]);
  runGit(workDir, [
    "commit",
    "-m",
    `feat(smoke): land PR #1 (${matchHeadCommit.slice(0, 12)})`,
  ]);
  runGit(workDir, ["push", "origin", "main"]);
  return runGit(workDir, ["rev-parse", "HEAD"]);
}

function buildSmokePrSnapshot(
  params: {
    readonly headBranch: string;
    readonly headSha: string;
    readonly baseSha: string;
  },
  prState: PullRequestSnapshot["state"],
): PullRequestSnapshot {
  return {
    prNumber: 1,
    headBranch: params.headBranch,
    headSha: params.headSha,
    baseBranch: "main",
    baseRefOid: params.baseSha,
    state: prState,
    mergeable: true,
    checks: [{ name: "smoke-tests", conclusion: "success", trustedSource: true }],
  };
}

function buildSmokeMergeStatus(
  prNumber: number,
  headSha: string,
  prState: PullRequestSnapshot["state"],
  mergeCommitSha: string | undefined,
) {
  if (prNumber !== 1) {
    return undefined;
  }
  return {
    prNumber: 1,
    state: prState,
    baseBranch: "main",
    headSha,
    ...(mergeCommitSha !== undefined ? { mergeCommitSha } : {}),
  };
}

function createGitBackedSingleTicketRemote(params: {
  readonly workDir: string;
  readonly baseSha: string;
}): {
  readonly remote: SingleTicketRemoteAdapter;
  readonly prComments: readonly string[];
} {
  let prState: PullRequestSnapshot["state"] = "OPEN";
  let prCreated = false;
  let headBranch = "";
  let headSha = "";
  let mergeCommitSha: string | undefined;
  const prComments: string[] = [];

  const remote: SingleTicketRemoteAdapter = {
    createPullRequest(input) {
      prCreated = true;
      headBranch = input.headBranch;
      headSha = input.headSha;
      return {
        prNumber: 1,
        headSha: input.headSha,
        url: "local://origin.git/pull/1",
      };
    },
    updatePullRequestHead(input) {
      headBranch = input.headBranch;
      headSha = input.headSha;
    },
    commentPullRequest(_prNumber, body) {
      prComments.push(body);
    },
    getPullRequest(prNumber) {
      if (!prCreated || prNumber !== 1) {
        return undefined;
      }
      return buildSmokePrSnapshot(
        { headBranch, headSha, baseSha: params.baseSha },
        prState,
      );
    },
    mergePullRequest(command) {
      if (command.prNumber !== 1 || command.matchHeadCommit !== headSha) {
        return { ok: false, error: "PR number or head SHA mismatch" };
      }
      mergeCommitSha = runLocalSquashMerge(
        params.workDir,
        headBranch,
        command.matchHeadCommit,
      );
      prState = "MERGED";
      return { ok: true, state: "MERGED", mergeCommitSha };
    },
    getMergeStatus(prNumber) {
      return prCreated
        ? buildSmokeMergeStatus(prNumber, headSha, prState, mergeCommitSha)
        : undefined;
    },
  };

  return { remote, prComments };
}

function okLiveResult(stdout: string) {
  return { ok: true, exitCode: 0, stdout, stderr: "", timedOut: false };
}

interface SmokePreflightState {
  paneSeq: number;
  readonly activePeers: Map<
    string,
    { readonly paneId: string; readonly name: string }
  >;
  readonly tokenByPane: Map<string, string>;
  readonly stats: { spawned: number; asked: number; dismissed: number };
}

function handleSmokePatmatSpawn(
  args: readonly string[],
  state: SmokePreflightState,
) {
  state.paneSeq += 1;
  const nameIdx = args.indexOf("--name");
  const argName = nameIdx >= 0 ? args[nameIdx + 1] : undefined;
  const fullName = argName !== undefined ? argName : `probe-${state.paneSeq}`;
  const paneId = `w9:p${state.paneSeq}`;
  state.activePeers.set(fullName, { paneId, name: fullName });
  state.stats.spawned += 1;
  return okLiveResult(`spawned ${fullName}`);
}

function handleSmokePatmatAsk(
  args: readonly string[],
  input: string | undefined,
  state: SmokePreflightState,
) {
  const peer = state.activePeers.get(String(args[1]));
  const tokenMatch = /PONG:[^\s"']+/.exec(String(input));
  if (peer !== undefined && tokenMatch !== null) {
    state.tokenByPane.set(peer.paneId, tokenMatch[0]);
  }
  state.stats.asked += 1;
  return okLiveResult("ask-smoke-1");
}

function handleSmokePatmatCommand(
  args: readonly string[],
  input: string | undefined,
  state: SmokePreflightState,
) {
  const sub = args[0];
  if (sub === "spawn") {
    return handleSmokePatmatSpawn(args, state);
  }
  if (sub === "who") {
    const entries = [...state.activePeers.values()].map((peer) => ({
      pane_id: peer.paneId,
      tokens: { short: peer.name, name: peer.name, role: "probe", doing: "ready" },
    }));
    return okLiveResult(JSON.stringify(entries));
  }
  if (sub === "ask") {
    return handleSmokePatmatAsk(args, input, state);
  }
  state.activePeers.delete(args[1] ?? "");
  state.stats.dismissed += 1;
  return okLiveResult("dismissed");
}

function handleSmokeHerdrCommand(
  args: readonly string[],
  state: SmokePreflightState,
) {
  if (args[0] === "pane" && args[1] === "read") {
    const token = state.tokenByPane.get(args[2] ?? "") ?? "";
    const echoed = `Reply verbatim with "${token}" and perform zero file edits.`;
    return okLiveResult(`${echoed}\n${token}\n`);
  }
  if (args[0] === "agent" && args[1] === "wait") {
    return okLiveResult(JSON.stringify({ state: "done" }));
  }
  return okLiveResult("herdr running");
}

function createSmokeHerdrPreflightRunner(): {
  readonly runner: LiveCommandRunner;
  readonly stats: {
    spawned: number;
    asked: number;
    dismissed: number;
  };
} {
  const state: SmokePreflightState = {
    paneSeq: 0,
    activePeers: new Map(),
    tokenByPane: new Map(),
    stats: { spawned: 0, asked: 0, dismissed: 0 },
  };
  const runner: LiveCommandRunner = (command, args, options) =>
    command === "patmat"
      ? handleSmokePatmatCommand(args, options?.input, state)
      : handleSmokeHerdrCommand(args, state);
  return { runner, stats: state.stats };
}

function adaptSmokeRunnerToLive(runner: SmokeCommandRunner): LiveCommandRunner {
  return (command, args, options) => {
    const res = runner(command, args, options);
    return {
      ok: res.ok,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut === true,
      ...(res.errorCode !== undefined ? { errorCode: res.errorCode } : {}),
    };
  };
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isExpectedProbeReply(
  reply: { readonly timedOut: boolean; readonly reply?: string },
  expectedToken: string,
): boolean {
  return (
    !reply.timedOut &&
    reply.reply !== undefined &&
    reply.reply.includes(expectedToken)
  );
}

async function cleanupLiveProbeSafe(
  transport: CliProbeTransport,
  handle: CliProbeHandle,
): Promise<{ readonly dismissed: boolean; readonly error?: string }> {
  try {
    await transport.cleanupProbe(handle);
    return { dismissed: true };
  } catch (error) {
    return { dismissed: false, error: formatErrorMessage(error) };
  }
}

async function runLivePatmatTransportExercise(params: {
  readonly cli: string;
  readonly model?: string;
  readonly probeCwd: string;
  readonly runId: string;
  readonly runner: SmokeCommandRunner;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<PatmatLiveTransportExercise> {
  const transport = createHerdrPatmatPreflightTransport(
    { env: params.env, defaultTimeoutMs: 30_000 },
    adaptSmokeRunnerToLive(params.runner),
  );
  const probeId = `smoke-live-${params.runId}`;
  const expectedToken = `PONG:${probeId}`;
  const model = isNonEmptyString(params.model) ? params.model.trim() : "auto";
  const spawned = await transport.spawnProbe({
    probeId,
    cli: params.cli,
    model,
    afkArgs: [],
    cwd: params.probeCwd,
  });
  if (!spawned.ok) {
    return {
      mode: "live_cli",
      cli: params.cli,
      spawned: false,
      askSent: false,
      ackVerified: false,
      replyVerified: false,
      dismissed: false,
      detail: `patmat spawn ${params.cli} failed: ${spawned.error}`,
    };
  }
  let askSent = false;
  let ackVerified = false;
  let replyVerified = false;
  let detail = "";
  let cleanup: { readonly dismissed: boolean; readonly error?: string } = {
    dismissed: false,
  };
  try {
    await transport.sendProbePing(spawned.handle, expectedToken);
    askSent = true;
    const ack = await transport.waitForAck(spawned.handle, 15_000);
    ackVerified = ack.acked === true && !ack.timedOut;
    const reply = await transport.waitForReply(spawned.handle, 60_000);
    replyVerified = isExpectedProbeReply(reply, expectedToken);
    detail = `cli=${params.cli}, askSent=${String(askSent)}, ackVerified=${String(ackVerified)}, replyVerified=${String(replyVerified)}`;
  } catch (error) {
    detail = formatErrorMessage(error);
  } finally {
    cleanup = await cleanupLiveProbeSafe(transport, spawned.handle);
  }
  const cleanupSuffix =
    cleanup.error !== undefined ? `, cleanupError=${cleanup.error}` : "";
  return {
    mode: "live_cli",
    cli: params.cli,
    spawned: true,
    askSent,
    ackVerified,
    replyVerified,
    dismissed: cleanup.dismissed,
    detail: `${detail}, dismissed=${String(cleanup.dismissed)}${cleanupSuffix}`,
  };
}

async function runPreflightStage(
  baseTempDir: string,
  workDir: string,
  worktreeParentDir: string,
  baseSha: string,
): Promise<{
  readonly config: LinearModeConfig;
  readonly preflightReport: PreflightReport;
  readonly transportExercise: PatmatLiveTransportExercise;
  readonly check: SmokeStageCheck;
}> {
  const skillsDir = seedSmokeSkillsDir(baseTempDir);
  const config = buildDefaultConfigFromClis([
    {
      cli: "codex",
      path: "/usr/bin/codex",
      vendor: "openai",
      defaultModel: "gpt-5.4",
    },
    {
      cli: "claude",
      path: "/usr/bin/claude",
      vendor: "anthropic",
      defaultModel: "claude-opus-4-6",
    },
  ]);
  const smokeTransport = createSmokeHerdrPreflightRunner();
  const preflightReport = await runPreflight({
    repoId: "local/linear-mode-smoke",
    baseBranch: "main",
    config,
    worktreeParentDir,
    timeouts: { ackTimeoutMs: 2000, replyTimeoutMs: 4000 },
    repoProbe: createGitPreflightRepoProbe(workDir),
    branchProtectionProbe: {
      getBranchProtection: () => ({
        requiredApprovals: 0,
        allowSquashMerge: true,
      }),
    },
    credentialProbe: createEnvCredentialProbe({
      GH_TOKEN: "ghp_smoketesttoken1234567890",
    }),
    skillProbe: createFsSkillProbe([skillsDir]),
    worktreeParentProbe: createFsWorktreeParentProbe([worktreeParentDir]),
    cliTransport: createHerdrPatmatPreflightTransport(
      {},
      smokeTransport.runner,
    ),
  });
  const ok =
    preflightReport.status === "ready" &&
    preflightReport.remoteWritesExecuted === 0 &&
    preflightReport.trustScopeExpanded === false &&
    preflightReport.baseSha === baseSha;
  const transportExercise: PatmatLiveTransportExercise = {
    mode: "real_adapter_zero_quota",
    spawned: smokeTransport.stats.spawned > 0,
    askSent: smokeTransport.stats.asked > 0,
    ackVerified: ok,
    replyVerified: ok,
    dismissed: smokeTransport.stats.dismissed === smokeTransport.stats.spawned,
    detail: `createHerdrPatmatPreflightTransport verified spawn/who(tokens)/ask/ACK/reply/dismiss (count=${smokeTransport.stats.spawned}, zero LLM quota; pass --live-patmat-cli <cli> for live LLM agent spawn)`,
  };
  return {
    config,
    preflightReport,
    transportExercise,
    check: {
      stage: "preflight",
      ok,
      detail: `status=${preflightReport.status}, baseSha=${preflightReport.baseSha ?? "none"}, skillsVerified=${preflightReport.verifiedSkills.length}, remoteWrites=${preflightReport.remoteWritesExecuted}`,
    },
  };
}

function runStartupGateStage(
  specId: string,
  config: LinearModeConfig,
  preflightReport: PreflightReport,
): {
  readonly snapshot: FrozenRunSnapshot;
  readonly check: SmokeStageCheck;
} {
  const gateRequest = {
    repoId: "local/linear-mode-smoke",
    baseBranch: "main",
    specId,
    specContent: "# Spec 1 Smoke\n\n- AC-1: Deliver vertical slice greeting module.\n",
    globalConfig: config,
    preflight: preflightReport,
    budgets: {
      runWallClockMs: 600_000,
      ticketWallClockMs: 120_000,
      maxSubagentSpawns: 12,
      maxFixRounds: 3,
    },
    authorizedWrites: [
      "create_issue",
      "push_branch",
      "create_pr",
      "comment_pr",
      "merge_pr",
    ] as const,
  };
  const prompt = buildStartupGatePrompt(gateRequest);
  const frozen = freezeRunSnapshot({
    ...gateRequest,
    frozenAt: "2026-12-04T15:00:00.000Z",
    approval: { specApproved: true },
  });
  if (!frozen.ok) {
    throw new Error(`Startup Gate failed: ${frozen.message}`);
  }
  return {
    snapshot: frozen.snapshot,
    check: {
      stage: "startup_gate",
      ok: prompt.specApprovalImpliesWriteAuth === false,
      detail: `snapshotHash=${frozen.snapshot.snapshotHash.slice(0, 12)}, mode=${frozen.snapshot.executionMode}`,
    },
  };
}

function executeSmokeImplementerWork(
  worktreePath: string,
  ticketBranch: string,
): { readonly headSha: string; readonly changeset: readonly ChangesetFile[] } {
  writeRepoFile(
    worktreePath,
    "src/greeting.ts",
    'export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n',
  );
  runGit(worktreePath, ["add", "src/greeting.ts"]);
  runGit(worktreePath, ["commit", "-m", "feat: add greeting module"]);
  runGit(worktreePath, ["push", "-u", "origin", ticketBranch]);
  const headSha = runGit(worktreePath, ["rev-parse", "HEAD"]);
  return {
    headSha,
    changeset: [{ path: "src/greeting.ts", status: "added" }],
  };
}

function executeSmokeReviewerCheck(
  spec: RoleSpawnSpec,
  promptBody: string,
  candidateHeadSha: string,
): {
  readonly verdict: "PASS" | "FAIL";
  readonly summary: string;
  readonly siblingIsolated: boolean;
} {
  const source = runGit(spec.cwd, [
    "show",
    `${candidateHeadSha}:src/greeting.ts`,
  ]);
  const siblingSeat =
    spec.taskTag.seat === "reviewer-1" ? "reviewer-2" : "reviewer-1";
  const siblingIsolated = !promptBody.includes(siblingSeat);
  const passed = [
    source.includes("export function greet(name: string): string"),
    !source.includes(" as "),
    !source.includes("ghp_"),
    siblingIsolated,
    spec.readOnlySandbox,
  ].every(Boolean);
  return {
    verdict: passed ? "PASS" : "FAIL",
    summary: `Blind read-only review (${spec.cli}) on ${candidateHeadSha.slice(0, 12)}:src/greeting.ts (passed=${String(passed)}, siblingIsolated=${String(siblingIsolated)}, readOnly=${String(spec.readOnlySandbox)}).`,
    siblingIsolated,
  };
}

function executeSmokeVerifierNodeCheck(
  checkoutDir: string,
  evidenceFile: string,
  expectedSha: string,
): SmokeVerifierOutcome {
  const verifiedSha = runGit(checkoutDir, ["rev-parse", "HEAD"]);
  const moduleUrl = pathToFileURL(join(checkoutDir, "src/greeting.ts")).href;
  const script =
    "import(process.argv[1]).then((m) => { const out = m.greet('Linear Mode'); if (out !== 'Hello, Linear Mode!') process.exit(2); process.stdout.write(out); });";
  const nodeRes = createExecSmokeRunner()(
    process.execPath,
    ["-e", script, moduleUrl],
    { cwd: checkoutDir, timeoutMs: 10_000 },
  );
  const output = nodeRes.stdout.trim();
  const passed =
    verifiedSha === expectedSha &&
    nodeRes.ok &&
    output === "Hello, Linear Mode!";
  const command =
    'node -e "greet(\'Linear Mode\') === \'Hello, Linear Mode!\'" src/greeting.ts';
  writeFileSync(
    evidenceFile,
    redactSensitiveText(
      `checkoutSha=${verifiedSha}\nexitCode=${nodeRes.exitCode}\noutput=${output}\npassed=${String(passed)}\n`,
    ),
    "utf8",
  );
  return {
    passed,
    verifiedSha,
    exitCode: nodeRes.exitCode,
    output,
    command,
    evidenceFile,
  };
}

function removeWorktreeForceSafe(workDir: string, wtPath: string): void {
  if (existsSync(wtPath)) {
    runGit(workDir, ["worktree", "remove", "--force", wtPath]);
  }
}

function createSmokeWorkspaceAdapter(params: {
  readonly runId: string;
  readonly workDir: string;
  readonly worktreeParentDir: string;
  readonly ticketBranch: string;
  readonly ticketWorktree: string;
  readonly verifierCheckouts: Set<string>;
}): SingleTicketWorkspaceAdapter {
  return {
    repoDir: params.workDir,
    prepareTicketWorktree({ ticketId, baseBranch }) {
      runGit(params.workDir, [
        "worktree",
        "add",
        "-b",
        params.ticketBranch,
        params.ticketWorktree,
        baseBranch,
      ]);
      return {
        worktreePath: params.ticketWorktree,
        branchName: params.ticketBranch,
        registeredWorktree: {
          runId: params.runId,
          worktreePath: params.ticketWorktree,
          ticketId,
        },
      };
    },
    prepareVerifierCheckout({ round, seatId, headSha }) {
      const checkoutDir = join(
        params.worktreeParentDir,
        `verifier-clean-r${round}-${seatId}`,
      );
      runGit(params.workDir, [
        "worktree",
        "add",
        "--detach",
        checkoutDir,
        headSha,
      ]);
      params.verifierCheckouts.add(checkoutDir);
      const checkoutSha = runGit(checkoutDir, ["rev-parse", "HEAD"]);
      const dirty = inspectGitWorktreeDirty(checkoutDir);
      return {
        cwd: checkoutDir,
        checkoutState: {
          checkoutSha,
          isClean: !dirty.dirty,
          stagedFiles: [],
          unstagedFiles: dirty.entries,
          untrackedFiles: [],
          isImplementerWorktree: false,
        },
      };
    },
    cleanupExecutor: {
      deleteRemoteBranch(branch) {
        runGit(params.workDir, ["push", "origin", "--delete", branch]);
        return { ok: true };
      },
      inspectWorktreeDirty: (wtPath) => inspectGitWorktreeDirty(wtPath),
      removeWorktree(wtPath) {
        runGit(params.workDir, ["worktree", "remove", wtPath]);
        return { ok: true };
      },
    },
  };
}

function buildVerifierCompletionPayload(params: {
  readonly spec: RoleSpawnSpec;
  readonly runId: string;
  readonly paths: RunStatePaths;
  readonly state: {
    candidateHeadSha: string;
    verifierOutcome?: SmokeVerifierOutcome;
  };
}): string {
  const evidenceFile = join(params.paths.evidenceDir, "t1-verifier-round1.log");
  const verified = executeSmokeVerifierNodeCheck(
    params.spec.cwd,
    evidenceFile,
    params.state.candidateHeadSha,
  );
  params.state.verifierOutcome = verified;
  const summary = verified.passed
    ? `Clean detached checkout executed greet('Linear Mode') => '${verified.output}' (exit=0).`
    : `Clean detached checkout verification failed (exit=${verified.exitCode}).`;
  return JSON.stringify({
    runId: params.runId,
    ticketId: params.spec.taskTag.ticketId,
    round: params.spec.taskTag.attempt,
    headSha: params.state.candidateHeadSha,
    seatId: params.spec.taskTag.seat,
    role: "Verifier",
    verdict: verified.passed ? "PASS" : "FAIL",
    summary,
    defects: [],
    evidence: {
      checkoutSha: verified.verifiedSha,
      cleanCheckout: true,
      commands: [
        {
          command: verified.command,
          exitCode: verified.exitCode,
          artifactRefs: [evidenceFile],
        },
      ],
    },
  });
}

function buildRoleCompletionPayload(params: {
  readonly spec: RoleSpawnSpec;
  readonly promptBody: string;
  readonly runId: string;
  readonly ticketBranch: string;
  readonly paths: RunStatePaths;
  readonly state: {
    candidateHeadSha: string;
    changeset: readonly ChangesetFile[];
    verifierOutcome?: SmokeVerifierOutcome;
    allSiblingsIsolated: boolean;
  };
}): string {
  const { spec, paths, state } = params;
  if (spec.role === "Researcher") {
    const notesPath = join(paths.evidenceDir, "t1-research-notes.md");
    writeFileSync(
      notesPath,
      "# T-1 Research Notes\n\nDeliver pure `greet(name: string): string` module.\n",
      "utf8",
    );
    return JSON.stringify({
      researchNotesPath: notesPath,
      interfaceDesignSummary: "Export pure greet(name: string): string in src/greeting.ts",
    });
  }
  if (spec.role === "Implementer") {
    const impl = executeSmokeImplementerWork(spec.cwd, params.ticketBranch);
    state.candidateHeadSha = impl.headSha;
    state.changeset = impl.changeset;
    return JSON.stringify({
      headBranch: params.ticketBranch,
      headSha: impl.headSha,
      changeset: impl.changeset,
      unslopCompleted: true,
      redundantCommentsCleaned: true,
      actionLog: [
        {
          action: "implement_greeting_slice",
          reason: "Deliver AC-1 vertical slice greeting module",
        },
      ],
    });
  }
  if (spec.role === "Reviewer") {
    const review = executeSmokeReviewerCheck(
      spec,
      params.promptBody,
      state.candidateHeadSha,
    );
    state.allSiblingsIsolated =
      state.allSiblingsIsolated && review.siblingIsolated;
    return JSON.stringify({
      runId: params.runId,
      ticketId: spec.taskTag.ticketId,
      round: spec.taskTag.attempt,
      headSha: state.candidateHeadSha,
      seatId: spec.taskTag.seat,
      role: "Reviewer",
      verdict: review.verdict,
      summary: review.summary,
      defects: [],
    });
  }
  return buildVerifierCompletionPayload(params);
}

function createSmokeOrchestratorTransport(params: {
  readonly runId: string;
  readonly workDir: string;
  readonly ticketBranch: string;
  readonly paths: RunStatePaths;
  readonly verifierCheckouts: Set<string>;
  readonly state: {
    candidateHeadSha: string;
    changeset: readonly ChangesetFile[];
    verifierOutcome?: SmokeVerifierOutcome;
    allSiblingsIsolated: boolean;
  };
}): {
  readonly transport: HerdrPatmatTransport;
  readonly spawnedSpecs: readonly RoleSpawnSpec[];
  readonly dismissedHandles: readonly SpawnedSubagentHandle[];
} {
  let seq = 0;
  const spawnedSpecs: RoleSpawnSpec[] = [];
  const dismissedHandles: SpawnedSubagentHandle[] = [];
  const specByName = new Map<string, RoleSpawnSpec>();
  const ackTagByName = new Map<string, string>();
  const promptByName = new Map<string, string>();

  const transport: HerdrPatmatTransport = {
    spawn(spec) {
      seq += 1;
      spawnedSpecs.push(spec);
      specByName.set(spec.fullName, spec);
      return {
        agentId: spec.fullName,
        fullName: spec.fullName,
        paneId: `w1:p-smoke-${seq}`,
        creatorPaneId: spec.creatorPaneId,
      };
    },
    sendTask(handle, message) {
      ackTagByName.set(handle.fullName, message.formattedTag);
      promptByName.set(handle.fullName, message.body);
      return { askId: `ask-${handle.fullName}` };
    },
    waitForAck(handle) {
      const tag = ackTagByName.get(handle.fullName) ?? "";
      return {
        acked: true,
        source: "patmat_card",
        tagText: `ACK ${tag}`,
      };
    },
    waitForCompletion(handle) {
      const spec = specByName.get(handle.fullName);
      if (spec === undefined) {
        return {
          completed: false,
          timedOut: false,
          state: "unknown",
          error: `Unknown spawned spec for ${handle.fullName}`,
        };
      }
      const replyBody = buildRoleCompletionPayload({
        spec,
        promptBody: promptByName.get(handle.fullName) ?? "",
        runId: params.runId,
        ticketBranch: params.ticketBranch,
        paths: params.paths,
        state: params.state,
      });
      return { completed: true, timedOut: false, state: "done", replyBody };
    },
    dismiss(handle) {
      dismissedHandles.push(handle);
      const spec = specByName.get(handle.fullName);
      if (spec !== undefined && params.verifierCheckouts.has(spec.cwd)) {
        removeWorktreeForceSafe(params.workDir, spec.cwd);
        params.verifierCheckouts.delete(spec.cwd);
      }
    },
  };

  return { transport, spawnedSpecs, dismissedHandles };
}

function isSpecTokensStripped(spec: RoleSpawnSpec): boolean {
  return (
    spec.gitHubWriteTokensStripped &&
    GITHUB_WRITE_TOKEN_ENV_VARS.every((key) => !(key in spec.env))
  );
}

function isReviewerReadOnlySpec(spec: RoleSpawnSpec): boolean {
  return [
    spec.readOnlySandbox,
    spec.readOnlySandboxArgs.length > 0,
    !spec.args.includes("--full-auto"),
    !spec.args.includes("--dangerously-skip-permissions"),
  ].every(Boolean);
}

function verifyTrustBoundaries(
  spawnedSpecs: readonly RoleSpawnSpec[],
  coordinatorEnv: Readonly<Record<string, string>>,
): { readonly ok: boolean; readonly detail: string } {
  const coordPreserved = isNonEmptyString(coordinatorEnv.GH_TOKEN);
  const subagentsStripped =
    spawnedSpecs.length === 5 && spawnedSpecs.every(isSpecTokensStripped);
  const reviewerSpecs = spawnedSpecs.filter((spec) => spec.role === "Reviewer");
  const reviewersReadOnly =
    reviewerSpecs.length === 2 && reviewerSpecs.every(isReviewerReadOnlySpec);
  const ok = [coordPreserved, subagentsStripped, reviewersReadOnly].every(
    Boolean,
  );
  return {
    ok,
    detail: `spawns=${spawnedSpecs.length}, coordWriteAuth=${String(coordPreserved)}, subagentWriteAuthStripped=${String(subagentsStripped)}, reviewersReadOnly=${String(reviewersReadOnly)}`,
  };
}

function buildImplementationStageCheck(params: {
  readonly loopResult: Extract<SingleTicketLoopResult, { readonly status: "merged" }>;
  readonly controlPlane: RunControlPlane;
  readonly baseSha: string;
  readonly ticketBranch: string;
  readonly spawnedSpecs: readonly RoleSpawnSpec[];
  readonly dismissedCount: number;
  readonly coordinatorEnv: Readonly<Record<string, string>>;
}): SmokeStageCheck {
  const trust = verifyTrustBoundaries(params.spawnedSpecs, params.coordinatorEnv);
  const playbook =
    loadPersistedPlaybookRoutes(params.controlPlane).routes["T-1"]?.playbook;
  const ok = [
    trust.ok,
    playbook === "feature",
    params.loopResult.headSha !== params.baseSha,
    params.dismissedCount === params.spawnedSpecs.length,
  ].every(Boolean);
  return {
    stage: "implementation",
    ok,
    detail: `playbook=${String(playbook)}, branch=${params.ticketBranch}, headSha=${params.loopResult.headSha.slice(0, 12)}, ${trust.detail}`,
  };
}

function isVerifierOutcomeOk(
  outcome: SmokeVerifierOutcome | undefined,
  headSha: string,
): boolean {
  if (outcome === undefined) {
    return false;
  }
  return [
    outcome.passed,
    outcome.verifiedSha === headSha,
    existsSync(outcome.evidenceFile),
  ].every(Boolean);
}

function buildReviewStageCheck(params: {
  readonly controlPlane: RunControlPlane;
  readonly headSha: string;
  readonly verifierOutcome: SmokeVerifierOutcome | undefined;
  readonly allSiblingsIsolated: boolean;
  readonly prComments: readonly string[];
}): SmokeStageCheck {
  const ledgerRound = loadRunLedger(params.controlPlane).rounds[0];
  const seatCount =
    ledgerRound !== undefined ? Object.keys(ledgerRound.verdicts).length : 0;
  const mirrorPosted = params.prComments.some((body) =>
    body.includes("Review & Verification Mirror"),
  );
  const ok = [
    ledgerRound?.status === "passed",
    seatCount === 3,
    params.allSiblingsIsolated,
    isVerifierOutcomeOk(params.verifierOutcome, params.headSha),
    mirrorPosted,
  ].every(Boolean);
  return {
    stage: "review_verification_ledger",
    ok,
    detail: `roundStatus=${String(ledgerRound?.status)}, seats=${seatCount}/3 PASS, nodeVerifierExit=${String(params.verifierOutcome?.exitCode)}, blindIsolated=${String(params.allSiblingsIsolated)}`,
  };
}

function buildMergeStageCheck(params: {
  readonly loopResult: Extract<SingleTicketLoopResult, { readonly status: "merged" }>;
  readonly ticketWorktree: string;
  readonly ledgerFile: string;
}): SmokeStageCheck {
  const { loopResult } = params;
  const ok = [
    loopResult.mergeResult.status === "merge_submitted",
    loopResult.reconciliation.status === "merged",
    loopResult.reconciliation.unlockDownstream,
    loopResult.cleanup.ok,
    loopResult.cleanup.worktreeRemoved,
    loopResult.cleanup.branchDeleted,
    loopResult.cleanup.ledgerIntact,
    loopResult.cleanup.evidenceIntact,
    !existsSync(params.ticketWorktree),
    existsSync(params.ledgerFile),
  ].every(Boolean);
  return {
    stage: "merge_gate_reconcile_cleanup",
    ok,
    detail: `landedSha=${loopResult.landedSha.slice(0, 12)}, worktree=${loopResult.cleanup.worktreeStatus}, ledgerIntact=${String(loopResult.cleanup.ledgerIntact)}, evidenceIntact=${String(loopResult.cleanup.evidenceIntact)}`,
  };
}

function buildOrchestratedChecks(params: {
  readonly loopResult: Extract<SingleTicketLoopResult, { readonly status: "merged" }>;
  readonly controlPlane: RunControlPlane;
  readonly paths: RunStatePaths;
  readonly baseSha: string;
  readonly ticketBranch: string;
  readonly ticketWorktree: string;
  readonly spawnedSpecs: readonly RoleSpawnSpec[];
  readonly dismissedCount: number;
  readonly coordinatorEnv: Readonly<Record<string, string>>;
  readonly verifierOutcome: SmokeVerifierOutcome | undefined;
  readonly allSiblingsIsolated: boolean;
  readonly prComments: readonly string[];
}): {
  readonly implementationCheck: SmokeStageCheck;
  readonly reviewCheck: SmokeStageCheck;
  readonly mergeCheck: SmokeStageCheck;
} {
  return {
    implementationCheck: buildImplementationStageCheck(params),
    reviewCheck: buildReviewStageCheck({
      controlPlane: params.controlPlane,
      headSha: params.loopResult.headSha,
      verifierOutcome: params.verifierOutcome,
      allSiblingsIsolated: params.allSiblingsIsolated,
      prComments: params.prComments,
    }),
    mergeCheck: buildMergeStageCheck({
      loopResult: params.loopResult,
      ticketWorktree: params.ticketWorktree,
      ledgerFile: params.paths.ledgerFile,
    }),
  };
}

async function runOrchestratedTicketStage(params: {
  readonly runId: string;
  readonly stateRoot: string;
  readonly workDir: string;
  readonly worktreeParentDir: string;
  readonly baseSha: string;
  readonly config: LinearModeConfig;
  readonly snapshot: FrozenRunSnapshot;
}): Promise<OrchestratedTicketOutput> {
  const controlPlane = openRunControlPlane({
    runId: params.runId,
    stateRoot: params.stateRoot,
    worktreePaths: [params.workDir, params.worktreeParentDir],
    now: () => "2026-12-04T15:05:00.000Z",
  });
  const paths = controlPlane.inspect.paths;
  ensureRunStateDirs(paths);
  controlPlane.lifecycle.init({
    holderId: "smoke-coordinator",
    tier: "primary",
    budget: createRunBudgetState({
      limits: {
        maxRunWallClockMs: 600_000,
        maxRunSubagentSpawns: 12,
        maxTicketWallClockMs: 120_000,
        maxTicketSubagentSpawns: 12,
      },
      startedAtMs: 1_000,
    }),
  });

  const ticketBranch = "feat/t1-smoke";
  const ticketWorktree = join(params.worktreeParentDir, "t1-smoke");
  const verifierCheckouts = new Set<string>();
  const state: {
    candidateHeadSha: string;
    changeset: readonly ChangesetFile[];
    verifierOutcome?: SmokeVerifierOutcome;
    allSiblingsIsolated: boolean;
  } = {
    candidateHeadSha: "",
    changeset: [],
    allSiblingsIsolated: true,
  };
  const smokeBaseEnv: Readonly<Record<string, string | undefined>> = {
    PATH: process.env.PATH,
    GH_TOKEN: "ghp_smoketesttoken1234567890",
    GITHUB_TOKEN: "github_pat_smoketesttoken1234567890",
    LINEAR_MODE_SMOKE: "1",
  };
  const coordinatorEnv = buildRoleEnv("Coordinator", smokeBaseEnv);
  const workspace = createSmokeWorkspaceAdapter({
    runId: params.runId,
    workDir: params.workDir,
    worktreeParentDir: params.worktreeParentDir,
    ticketBranch,
    ticketWorktree,
    verifierCheckouts,
  });
  const { remote, prComments } = createGitBackedSingleTicketRemote({
    workDir: params.workDir,
    baseSha: params.baseSha,
  });
  const { transport, spawnedSpecs, dismissedHandles } =
    createSmokeOrchestratorTransport({
      runId: params.runId,
      workDir: params.workDir,
      ticketBranch,
      paths,
      verifierCheckouts,
      state,
    });

  let loopResult: SingleTicketLoopResult;
  try {
    loopResult = await runSingleTicketLoop({
      snapshot: params.snapshot,
      config: params.config,
      controlPlane,
      expectedEpoch: 1,
      creatorPaneId: "w1:p-smoke-coord",
      baseEnv: smokeBaseEnv,
      ticket: {
        ticketId: "T-1",
        title: "Add greeting module",
        body: "Deliver vertical slice greeting module exporting greet(name: string).",
        labels: ["feature"],
        acceptanceCriteria: [
          "Export greet(name) returning 'Hello, <name>!' in src/greeting.ts",
        ],
      },
      ci: { mode: "required_checks", requiredChecks: ["smoke-tests"] },
      timeouts: { ackTimeoutMs: 2_000, completionTimeoutMs: 10_000 },
      transport,
      remote,
      workspace,
      toolProbe: { isInstalled: () => false },
      repoExplicitStandards: ["AGENTS.md"],
      nowMs: () => 2_000,
    });
  } finally {
    for (const dir of verifierCheckouts) {
      removeWorktreeForceSafe(params.workDir, dir);
    }
    verifierCheckouts.clear();
  }

  if (loopResult.status !== "merged") {
    throw new Error(
      `runSingleTicketLoop did not merge cleanly: status=${loopResult.status}`,
    );
  }

  const checks = buildOrchestratedChecks({
    loopResult,
    controlPlane,
    paths,
    baseSha: params.baseSha,
    ticketBranch,
    ticketWorktree,
    spawnedSpecs,
    dismissedCount: dismissedHandles.length,
    coordinatorEnv,
    verifierOutcome: state.verifierOutcome,
    allSiblingsIsolated: state.allSiblingsIsolated,
    prComments,
  });

  return {
    paths,
    controlPlane,
    ticketBranch,
    candidateHeadSha: loopResult.headSha,
    landedSha: loopResult.landedSha,
    changeset: state.changeset,
    ...checks,
  };
}

async function runAuditDigestNotifyStage(params: {
  readonly runId: string;
  readonly specId: string;
  readonly landedSha: string;
  readonly paths: RunStatePaths;
  readonly liveNotify: boolean;
  readonly herdrAvailable: boolean;
  readonly runner: SmokeCommandRunner;
}): Promise<{
  readonly digest: AuditDigest;
  readonly delivered: DeliverAuditDigestResult;
  readonly notificationSent: boolean;
  readonly check: SmokeStageCheck;
}> {
  const digest = buildAuditDigest({
    runId: params.runId,
    specId: params.specId,
    specTitle: "Linear Mode v1 Controlled Smoke Spec",
    generatedAt: "2026-12-04T15:10:00.000Z",
    integratedBaseSha: params.landedSha,
    specStatus: "closed_accepted",
    automatableFrontierExhausted: true,
    mergedPrs: [
      {
        ticketId: "T-1",
        title: "Add greeting module",
        prNumber: 1,
        landedSha: params.landedSha,
        reviewVerdict: "PASS",
        verificationVerdict: "PASS",
      },
    ],
    verdictSummaries: [
      {
        ticketId: "T-1",
        prNumber: 1,
        status: "merged",
        reviewSummary: "2/2 heterogeneous blind read-only reviewers PASS",
        verificationSummary: "Clean detached checkout Node verification PASS",
      },
    ],
    tradeoffs: [
      {
        ticketId: "T-1",
        topic: "Greeting format",
        decision: "Keep pure single-argument formatter",
        rationale: "Minimal vertical slice matching Spec AC-1",
      },
    ],
    residualRisks: [
      {
        ticketId: "T-1",
        severity: "low",
        summary: "Empty name string returns trailing comma",
        mitigation: "Follow-up via /linear-retro Code Correction Ticket",
      },
    ],
    evidenceIssues: [],
    circuitBreakers: [],
    humanQueue: [],
    specAcceptance: {
      integratedBaseSha: params.landedSha,
      passed: true,
      verifiedCriteriaCount: 1,
      verifiedAt: "2026-12-04T15:09:00.000Z",
    },
  });
  const savedDigestPath = saveAuditDigest(params.paths, digest);
  const parsedSaved = parseAuditDigest(
    JSON.parse(readFileSync(savedDigestPath, "utf8")),
  );
  let notificationSent = false;
  const delivered = await deliverAuditDigestAndNotify({
    digest,
    notifier: {
      show: (payload: HerdrNotificationPayload) => {
        if (params.liveNotify && params.herdrAvailable) {
          const notifyRes = params.runner("herdr", [
            "notification",
            "show",
            payload.title,
            "--body",
            payload.body,
            "--sound",
            payload.sound,
          ]);
          notificationSent = notifyRes.ok;
        }
      },
    },
  });
  return {
    digest,
    delivered,
    notificationSent,
    check: {
      stage: "audit_digest_notify",
      ok: delivered.notified && existsSync(savedDigestPath) && parsedSaved.ok,
      detail: `specClosed=${String(digest.specClosed)}, schemaValidated=${String(parsedSaved.ok)}, herdrNotificationSent=${String(notificationSent)}`,
    },
  };
}

function runSingleCliSmokeCheck(
  cliRunner: SmokeCommandRunner,
  subcommand: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  verifyJson: (parsed: Record<string, unknown>) => boolean,
): SmokeCliCommandResult {
  const res = cliRunner(process.execPath, [LINEAR_MODE_BIN_PATH, ...args], {
    env,
    timeoutMs: 10_000,
  });
  if (!res.ok) {
    return {
      subcommand,
      ok: false,
      detail: `exit=${res.exitCode}: ${summarizeRunnerError(res)}`,
    };
  }
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    const matched = isPlainRecord(parsed) && verifyJson(parsed);
    return {
      subcommand,
      ok: matched,
      detail: matched ? "verified JSON output" : "JSON assertion failed",
    };
  } catch {
    return {
      subcommand,
      ok: false,
      detail: "stdout was not valid JSON",
    };
  }
}

function runRealCliSubcommandsStage(params: {
  readonly cliRunner: SmokeCommandRunner;
  readonly baseTempDir: string;
  readonly stateRoot: string;
  readonly runId: string;
  readonly specId: string;
  readonly baseSha: string;
  readonly candidateHeadSha: string;
  readonly ticketBranch: string;
  readonly changeset: readonly ChangesetFile[];
}): {
  readonly cliExercise: SmokeCliExerciseSummary;
  readonly check: SmokeStageCheck;
} {
  const healthFile = join(params.baseTempDir, "cli-health-input.json");
  writeFileSync(
    healthFile,
    JSON.stringify({
      cli: "codex",
      state: "working",
      paneOutput: "Smoke health check OK",
      elapsedSinceLastProgressMs: 500,
      turnTimeoutMs: 60000,
    }),
    "utf8",
  );
  const mergeGateFile = join(params.baseTempDir, "cli-merge-gate-input.json");
  writeFileSync(
    mergeGateFile,
    JSON.stringify({
      expectedEpoch: 1,
      candidate: {
        runId: params.runId,
        ticketId: "T-1",
        round: 1,
        expectedHeadSha: params.candidateHeadSha,
        expectedBaseBranch: "main",
        expectedBaseRefOid: params.baseSha,
      },
      pr: {
        prNumber: 1,
        headBranch: params.ticketBranch,
        headSha: params.candidateHeadSha,
        baseBranch: "main",
        baseRefOid: params.baseSha,
        state: "OPEN",
        mergeable: true,
        checks: [
          { name: "smoke-tests", conclusion: "success", trustedSource: true },
        ],
      },
      ci: { mode: "required_checks", requiredChecks: ["smoke-tests"] },
      redLine: {
        policy: DEFAULT_RED_LINE_POLICY,
        changeset: params.changeset,
      },
    }),
    "utf8",
  );
  const cliEnv: Readonly<Record<string, string | undefined>> = {
    ...process.env,
    LINEAR_MODE_STATE_DIR: params.stateRoot,
  };
  const results: readonly SmokeCliCommandResult[] = [
    runSingleCliSmokeCheck(
      params.cliRunner,
      "checkpoint inspect",
      ["checkpoint", "--run-id", params.runId, "--action", "inspect", "--json"],
      cliEnv,
      (doc) => doc.leaseEpoch === 1,
    ),
    runSingleCliSmokeCheck(
      params.cliRunner,
      "health",
      ["health", "--input", healthFile, "--json"],
      cliEnv,
      (doc) => doc.status === "healthy",
    ),
    runSingleCliSmokeCheck(
      params.cliRunner,
      "merge-gate",
      ["merge-gate", "--input", mergeGateFile, "--json"],
      cliEnv,
      (doc) => doc.allowed === true,
    ),
    runSingleCliSmokeCheck(
      params.cliRunner,
      "audit-digest",
      ["audit-digest", "--run-id", params.runId, "--json"],
      cliEnv,
      (doc) => doc.runId === params.runId,
    ),
    runSingleCliSmokeCheck(
      params.cliRunner,
      "retro",
      ["retro", "--spec-id", params.specId, "--json"],
      cliEnv,
      (doc) => doc.specId === params.specId,
    ),
  ];
  const passedCount = results.filter((entry) => entry.ok).length;
  const allPassed = passedCount === results.length;
  return {
    cliExercise: { executed: true, allPassed, results },
    check: {
      stage: "cli_subcommands",
      ok: allPassed,
      detail: `passed=${passedCount}/${results.length} (${results.map((r) => `${r.subcommand}:${r.ok ? "ok" : "fail"}`).join(", ")})`,
    },
  };
}

function isTransportExerciseReady(
  exercise: PatmatLiveTransportExercise | undefined,
): boolean {
  if (exercise === undefined) {
    return true;
  }
  return [
    exercise.spawned,
    exercise.askSent,
    exercise.ackVerified,
    exercise.replyVerified,
    exercise.dismissed,
  ].every(Boolean);
}

function areLiveExercisesReady(
  inHerdrEnv: boolean,
  liveTabExercise: HerdrLiveTabExercise | undefined,
  liveCardExercise: PatmatLiveCardExercise | undefined,
  liveTransportExercise: PatmatLiveTransportExercise | undefined,
): boolean {
  if (!inHerdrEnv || liveTabExercise === undefined || liveCardExercise === undefined) {
    return false;
  }
  return [
    liveTabExercise.matchedHeadSha,
    liveTabExercise.tabClosed,
    liveTabExercise.zeroLeakedTabs,
    liveCardExercise.cardPosted,
    liveCardExercise.verifiedInWho,
    isTransportExerciseReady(liveTransportExercise),
  ].every(Boolean);
}

function formatOptionalDetail(
  exercise: { readonly detail: string } | undefined,
  fallback: string,
): string {
  return exercise !== undefined ? exercise.detail : fallback;
}

function evaluateOfflineHerdrStage(
  cliProbes: HerdrPatmatProbeSummary,
  liveTransportExercise: PatmatLiveTransportExercise | undefined,
): SmokeStageCheck {
  if (
    liveTransportExercise !== undefined &&
    liveTransportExercise.mode === "live_cli"
  ) {
    return {
      stage: "herdr_patmat_live",
      ok: isTransportExerciseReady(liveTransportExercise),
      detail: `live_cli requested with requireLiveHerdr=false; patmatTransport=${liveTransportExercise.detail}`,
    };
  }
  return {
    stage: "herdr_patmat_live",
    ok: true,
    detail: `offline/mock mode (requireLiveHerdr=false); herdrAvailable=${String(cliProbes.herdrAvailable)}, patmatAvailable=${String(cliProbes.patmatAvailable)}`,
  };
}

function evaluateLiveHerdrStage(params: {
  readonly requireLiveHerdr: boolean;
  readonly inHerdrEnv: boolean;
  readonly liveNotify: boolean;
  readonly cliProbes: HerdrPatmatProbeSummary;
  readonly liveTabExercise: HerdrLiveTabExercise | undefined;
  readonly liveCardExercise: PatmatLiveCardExercise | undefined;
  readonly liveTransportExercise: PatmatLiveTransportExercise | undefined;
  readonly notificationSent: boolean;
}): SmokeStageCheck {
  if (!params.requireLiveHerdr) {
    return evaluateOfflineHerdrStage(
      params.cliProbes,
      params.liveTransportExercise,
    );
  }
  const exercisesOk = areLiveExercisesReady(
    params.inHerdrEnv,
    params.liveTabExercise,
    params.liveCardExercise,
    params.liveTransportExercise,
  );
  const notifyOk = !params.liveNotify || params.notificationSent;
  const liveOk = [
    params.cliProbes.herdrAvailable,
    params.cliProbes.patmatAvailable,
    params.cliProbes.patmatDoctorOk,
    exercisesOk,
    notifyOk,
  ].every(Boolean);
  const tabDetail = formatOptionalDetail(
    params.liveTabExercise,
    "skipped (requires HERDR_ENV=1 and available herdr)",
  );
  const cardDetail = formatOptionalDetail(
    params.liveCardExercise,
    "skipped (requires HERDR_ENV=1 and available patmat)",
  );
  const transportDetail = formatOptionalDetail(
    params.liveTransportExercise,
    "not executed",
  );
  return {
    stage: "herdr_patmat_live",
    ok: liveOk,
    detail: `herdrAvailable=${String(params.cliProbes.herdrAvailable)}, patmatAvailable=${String(params.cliProbes.patmatAvailable)}, patmatDoctorOk=${String(params.cliProbes.patmatDoctorOk)}, herdrEnv=${String(params.inHerdrEnv)}, tabExercise=${tabDetail}, patmatCard=${cardDetail}, patmatTransport=${transportDetail}, notificationSent=${String(params.notificationSent)}`,
  };
}

function buildSmokeRetroOutputs(
  runId: string,
  specId: string,
  landedSha: string,
): RetroOutputBundle {
  const retroOutputs = createRetroOutputs({
    runId,
    specId,
    createdAt: "2026-12-04T16:00:00.000Z",
    codeCorrectionInputs: [
      {
        ticketKey: "retro-fix-greeting-empty-name",
        action: "fix",
        title: "Trim and validate empty name in greet()",
        parentTicketId: "T-1",
        parentPrNumber: 1,
        landedSha,
        incidentSummary: "Spot check found greet('') yields 'Hello, !' in PR #1",
        acceptanceCriteria: ["Reject or default empty name cleanly"],
      },
    ],
    ratchetInputs: [
      {
        ratchetId: "ratchet-smoke-boundary-check",
        target: "adr",
        title: "Require Empty-Input Boundary Verification in Merge Gate",
        adrSlug: "require-empty-input-boundary-verification",
        ruleChange:
          "Every vertical-slice PR must document at least one empty/malformed boundary check in Verification evidence.",
        linkedIncident: `${runId} / T-1 / PR #1 (${landedSha.slice(0, 12)})`,
        scope: "All future Linear Mode runs",
        conflictReview:
          "Checked ADR-0002; supersedes Merge Gate verification baseline explicitly",
        rollbackCondition:
          "Revert if superseded by automated contract fuzzing in v2",
        supersedesAdr: "0002-per-ticket-pr-and-local-merge-gate.md",
      },
    ],
  });
  if (!retroOutputs.ok) {
    throw new Error(
      `Retro outputs failed: ${JSON.stringify(retroOutputs.errors)}`,
    );
  }
  return retroOutputs.output;
}

function resolveAppliedAdrName(
  applied: ReturnType<typeof applyRatchetToRepo>,
): string {
  if (!applied.ok) {
    return "failed";
  }
  return applied.newAdrFilename ?? "none";
}

function verifyAppliedAdrRatchet(
  workDir: string,
  ratchet: RetroOutputBundle["governanceRatchets"][number],
  snapshot: FrozenRunSnapshot,
): SmokeStageCheck {
  const applied = applyRatchetToRepo({ repoDir: workDir, ratchet });
  const oldAdrText = readFileSync(
    join(workDir, "docs/adr/0002-per-ticket-pr-and-local-merge-gate.md"),
    "utf8",
  );
  const isolatedInFlight = !isRatchetApplicableToRun(ratchet, snapshot);
  const appliedFuture = isRatchetApplicableToRun(ratchet, {
    frozenAt: "2026-12-04T16:05:00.000Z",
  });
  const newAdrFilename = resolveAppliedAdrName(applied);
  const expectedAdr = "0003-require-empty-input-boundary-verification.md";
  const allChecksPassed = [
    applied.ok,
    applied.ok ? applied.changed : false,
    newAdrFilename === expectedAdr,
    oldAdrText.includes("status: superseded"),
    oldAdrText.includes(`superseded_by: ${expectedAdr}`),
    isolatedInFlight,
    appliedFuture,
  ].every(Boolean);
  return {
    stage: "linear_retro_ratchet",
    ok: allChecksPassed,
    detail: `codeTickets=1, ratchets=1, newAdr=${newAdrFilename}, inFlightIsolated=${String(isolatedInFlight)}, futureApplied=${String(appliedFuture)}`,
  };
}

function runRetroRatchetStage(params: {
  readonly runId: string;
  readonly specId: string;
  readonly stateRoot: string;
  readonly workDir: string;
  readonly landedSha: string;
  readonly snapshot: FrozenRunSnapshot;
}): {
  readonly retroMarkdown: string;
  readonly retroOutputs: RetroOutputBundle;
  readonly check: SmokeStageCheck;
} {
  const retroLoaded = loadRetroContext({
    stateRoot: params.stateRoot,
    specId: params.specId,
  });
  if (!retroLoaded.ok) {
    throw new Error(`Retro load failed: ${retroLoaded.message}`);
  }
  const retroOutputs = buildSmokeRetroOutputs(
    params.runId,
    params.specId,
    params.landedSha,
  );
  const ratchet = retroOutputs.governanceRatchets[0];
  if (ratchet === undefined) {
    throw new Error("Expected governance ratchet draft in retro outputs");
  }
  return {
    retroMarkdown: formatRetroContextMarkdown(retroLoaded.context),
    retroOutputs,
    check: verifyAppliedAdrRatchet(params.workDir, ratchet, params.snapshot),
  };
}

function formatLiveTabLine(
  exercise: HerdrLiveTabExercise | undefined,
): string {
  if (exercise === undefined) {
    return "Live Herdr tab/pane exercise skipped (requireLiveHerdr=false, HERDR_ENV !== 1, or herdr unavailable)";
  }
  const paneRef = exercise.paneId ?? "n/a";
  const tabRef = exercise.tabId ?? "n/a";
  return `herdr tab create -> herdr pane run (${paneRef}) "git rev-parse HEAD" -> herdr pane read (matchedHeadSha=${String(exercise.matchedHeadSha)}) -> herdr tab close (${tabRef}, closed=${String(exercise.tabClosed)}, zeroLeakedTabs=${String(exercise.zeroLeakedTabs)})`;
}

function formatOptionalExercise<T>(
  exercise: T | undefined,
  fallback: string,
  format: (value: T) => string,
): string {
  return exercise !== undefined ? format(exercise) : fallback;
}

function formatCliExerciseLine(
  cliExercise: SmokeCliExerciseSummary | undefined,
): string {
  if (cliExercise === undefined) {
    return "Real `node bin/linear-mode.ts` subcommands not executed.";
  }
  const parts = cliExercise.results.map(
    (entry) => `\`${entry.subcommand}\` (${entry.ok ? "PASS" : "FAIL"})`,
  );
  return `Real \`node bin/linear-mode.ts\` CLI subcommands with \`LINEAR_MODE_STATE_DIR\`: ${parts.join(", ")}.`;
}

function formatYesNo(flag: boolean): string {
  return flag ? "yes" : "no";
}

function formatReportHeaderLines(
  report: SmokeVerificationReport,
): readonly string[] {
  const versionSuffix =
    report.herdrProbe.version !== undefined
      ? ` (${report.herdrProbe.version})`
      : "";
  return [
    `# Linear Mode E2E Smoke Report (${report.runId})`,
    "",
    `- Overall Status: **${report.ok ? "PASS" : "FAIL"}**`,
    `- Require Live Herdr: ${formatYesNo(report.requireLiveHerdr)}`,
    `- Spec ID: \`${report.specId}\``,
    `- Base SHA: \`${report.baseSha}\``,
    `- Candidate HEAD SHA: \`${report.candidateHeadSha}\``,
    `- Landed Main SHA: \`${report.landedSha}\``,
    `- Herdr CLI Available: ${formatYesNo(report.herdrProbe.available)}${versionSuffix}`,
    `- Herdr Notification Sent: ${formatYesNo(report.herdrProbe.notificationSent)}`,
    `- patmat CLI Available: ${formatYesNo(report.patmatProbe.available)}`,
  ];
}

function formatLiveTransportLines(
  exercise: PatmatLiveTransportExercise | undefined,
): readonly string[] {
  if (exercise === undefined || exercise.mode !== "live_cli") {
    return [];
  }
  return [
    `- Live \`patmat\` transport round-trip: [${exercise.mode}] ${exercise.detail}.`,
  ];
}

function formatControlledTransportLine(
  exercise: PatmatLiveTransportExercise | undefined,
): string {
  if (exercise !== undefined && exercise.mode === "real_adapter_zero_quota") {
    return `- Preflight \`patmat\` transport verification (zero LLM quota spend): [${exercise.mode}] ${exercise.detail}.`;
  }
  return "- Preflight CLI connectivity probe ran through the real `createHerdrPatmatPreflightTransport` adapter against a local Herdr 0.9.5 command responder (zero LLM quota spend; pass `--live-patmat-cli <cli>` to execute live `patmat spawn -> ask -> reply -> dismiss` against a real coding agent CLI).";
}

export function formatSmokeReportMarkdown(
  report: SmokeVerificationReport,
): string {
  const stageLines = report.stages.map(
    (entry) =>
      `- [${entry.ok ? "PASS" : "FAIL"}] \`${entry.stage}\`: ${entry.detail}`,
  );
  return redactSensitiveText(
    [
      ...formatReportHeaderLines(report),
      "",
      "## Stage Verification",
      "",
      ...stageLines,
      "",
      "## Real Live Actions Executed",
      "",
      "- Real `runSingleTicketLoop` orchestrator: `routeTicketPlaybook`, `dispatchSubagent`, `buildRoleSpawnSpec` / `buildRoleEnv` (verifying stripped `GH_TOKEN`/`GITHUB_TOKEN` on non-Coordinator roles and Reviewer read-only args), local Run Ledger blind Review, clean detached checkout Node execution of `greet('Linear Mode')`, `executeMergeGate`, `reconcileRemoteMerge`, and `runSafePostMergeCleanup`.",
      "- Real Git repository operations: bare origin init, clone, feature worktree branch/commit/push, detached clean-checkout verification, squash merge to `main`, remote branch deletion, and post-merge worktree cleanup.",
      "- Real Preflight filesystem/git/env probes (`createGitPreflightRepoProbe`, `createFsSkillProbe`, `createFsWorktreeParentProbe`, `createEnvCredentialProbe`), `buildAuditDigest` + `parseAuditDigest` + `deliverAuditDigestAndNotify`, and `/linear-retro` context/Ratchet ADR supersede execution.",
      `- ${formatCliExerciseLine(report.cliExercise)}`,
      `- Real Herdr & \`patmat\` CLI probes: \`herdr --version\`, \`herdr status\`, \`patmat who --json\`, \`patmat doctor\` (herdrAvailable=${String(report.herdrProbe.available)}, patmatAvailable=${String(report.patmatProbe.available)}, doctorOk=${String(report.patmatProbe.doctorOk ?? false)}).`,
      `- Live Herdr tab/pane round-trip: ${formatLiveTabLine(report.herdrProbe.liveTabExercise)}.`,
      `- Live \`patmat\` card/roster round-trip: ${formatOptionalExercise(
        report.patmatProbe.liveCardExercise,
        "Live `patmat card` -> `patmat who --json` round-trip skipped (requireLiveHerdr=false, HERDR_ENV !== 1, or patmat unavailable)",
        (ex) =>
          `patmat card (marker=${ex.marker}, posted=${String(ex.cardPosted)}) -> patmat who --json (verified=${String(ex.verifiedInWho)}, priorCardRestored=${String(ex.priorCardRestored)})`,
      )}.`,
      ...formatLiveTransportLines(report.patmatProbe.liveTransportExercise),
      `- Real Herdr notification: \`herdr notification show\` (sent=${String(report.herdrProbe.notificationSent)}).`,
      "",
      "## Controlled Local Executors (Zero LLM Quota Spend / Zero Remote GitHub Writes)",
      "",
      formatControlledTransportLine(report.patmatProbe.liveTransportExercise),
      "- Role executors for Researcher, Implementer, blind Reviewers, and clean-checkout Verifier ran deterministically inside the real `HerdrPatmatTransport` / `runSingleTicketLoop` pipeline (executing real Git commits and real Node `greet()` assertions with zero LLM quota spend).",
      "- PR snapshot and squash-merge remote adapter (`createGitBackedSingleTicketRemote`) executed against the local bare `origin.git` repository (zero remote GitHub writes).",
      "",
    ].join("\n"),
  );
}

function redactLiveTabExercise(
  exercise: HerdrLiveTabExercise,
): HerdrLiveTabExercise {
  return {
    executed: exercise.executed,
    ...optionalRedactedField("tabId", exercise.tabId),
    ...optionalRedactedField("paneId", exercise.paneId),
    matchedHeadSha: exercise.matchedHeadSha,
    tabClosed: exercise.tabClosed,
    zeroLeakedTabs: exercise.zeroLeakedTabs,
    detail: redactSensitiveText(exercise.detail),
  };
}

function redactLiveCardExercise(
  exercise: PatmatLiveCardExercise,
): PatmatLiveCardExercise {
  return {
    executed: exercise.executed,
    marker: redactSensitiveText(exercise.marker),
    cardPosted: exercise.cardPosted,
    verifiedInWho: exercise.verifiedInWho,
    priorCardRestored: exercise.priorCardRestored,
    detail: redactSensitiveText(exercise.detail),
  };
}

function redactLiveTransportExercise(
  exercise: PatmatLiveTransportExercise,
): PatmatLiveTransportExercise {
  return {
    mode: exercise.mode,
    ...optionalRedactedField("cli", exercise.cli),
    spawned: exercise.spawned,
    askSent: exercise.askSent,
    ackVerified: exercise.ackVerified,
    replyVerified: exercise.replyVerified,
    dismissed: exercise.dismissed,
    detail: redactSensitiveText(exercise.detail),
  };
}

function redactCliExerciseSummary(
  summary: SmokeCliExerciseSummary,
): SmokeCliExerciseSummary {
  return {
    executed: summary.executed,
    allPassed: summary.allPassed,
    results: summary.results.map((entry) => ({
      subcommand: redactSensitiveText(entry.subcommand),
      ok: entry.ok,
      detail: redactSensitiveText(entry.detail),
    })),
  };
}

function redactSmokeReport(
  report: SmokeVerificationReport,
): SmokeVerificationReport {
  return {
    ok: report.ok,
    runId: redactSensitiveText(report.runId),
    specId: redactSensitiveText(report.specId),
    requireLiveHerdr: report.requireLiveHerdr,
    herdrProbe: {
      available: report.herdrProbe.available,
      ...optionalRedactedField("version", report.herdrProbe.version),
      statusSummary: redactSensitiveText(report.herdrProbe.statusSummary),
      notificationSent: report.herdrProbe.notificationSent,
      ...optionalRedactedObject(
        "liveTabExercise",
        report.herdrProbe.liveTabExercise,
        redactLiveTabExercise,
      ),
    },
    patmatProbe: {
      available: report.patmatProbe.available,
      ...(report.patmatProbe.doctorOk !== undefined
        ? { doctorOk: report.patmatProbe.doctorOk }
        : {}),
      whoSummary: redactSensitiveText(report.patmatProbe.whoSummary),
      ...optionalRedactedObject(
        "liveCardExercise",
        report.patmatProbe.liveCardExercise,
        redactLiveCardExercise,
      ),
      ...optionalRedactedObject(
        "liveTransportExercise",
        report.patmatProbe.liveTransportExercise,
        redactLiveTransportExercise,
      ),
    },
    ...optionalRedactedObject(
      "cliExercise",
      report.cliExercise,
      redactCliExerciseSummary,
    ),
    baseSha: redactSensitiveText(report.baseSha),
    candidateHeadSha: redactSensitiveText(report.candidateHeadSha),
    landedSha: redactSensitiveText(report.landedSha),
    stages: report.stages.map((entry) => ({
      stage: redactSensitiveText(entry.stage),
      ok: entry.ok,
      detail: redactSensitiveText(entry.detail),
    })),
    ...optionalRedactedField("auditDigestPath", report.auditDigestPath),
    writtenFiles: redactStringList(report.writtenFiles),
  };
}

function writeSmokeOutputArtifacts(
  outputDir: string,
  report: SmokeVerificationReport,
  artifacts: {
    readonly digest: AuditDigest;
    readonly deliveredMarkdown: string;
    readonly retroMarkdown: string;
    readonly retroOutputs: RetroOutputBundle;
  },
): SmokeVerificationReport {
  const outDir = resolve(outputDir);
  mkdirSync(outDir, { recursive: true });
  const writtenFiles: string[] = [];
  const filesToWrite: readonly (readonly [string, string])[] = [
    ["audit-digest.json", `${JSON.stringify(artifacts.digest, null, 2)}\n`],
    ["audit-digest.md", `${artifacts.deliveredMarkdown}\n`],
    ["retro-context.md", `${artifacts.retroMarkdown}\n`],
    [
      "retro-outputs.json",
      `${JSON.stringify(artifacts.retroOutputs, null, 2)}\n`,
    ],
    ["smoke-report.md", formatSmokeReportMarkdown(report)],
  ];
  for (const [name, content] of filesToWrite) {
    const dest = join(outDir, name);
    writeFileSync(dest, redactSensitiveText(content), "utf8");
    writtenFiles.push(dest);
  }
  const reportJsonDest = join(outDir, "smoke-report.json");
  writtenFiles.push(reportJsonDest);
  const finalReport: SmokeVerificationReport = redactSmokeReport({
    ...report,
    writtenFiles,
  });
  writeFileSync(
    reportJsonDest,
    `${JSON.stringify(finalReport, null, 2)}\n`,
    "utf8",
  );
  return finalReport;
}

function buildSmokeReport(params: {
  readonly runId: string;
  readonly specId: string;
  readonly requireLiveHerdr: boolean;
  readonly cliProbes: HerdrPatmatProbeSummary;
  readonly notificationSent: boolean;
  readonly liveTabExercise: HerdrLiveTabExercise | undefined;
  readonly liveCardExercise: PatmatLiveCardExercise | undefined;
  readonly liveTransportExercise: PatmatLiveTransportExercise | undefined;
  readonly cliExercise: SmokeCliExerciseSummary;
  readonly baseSha: string;
  readonly candidateHeadSha: string;
  readonly landedSha: string;
  readonly stages: readonly SmokeStageCheck[];
  readonly outputDir: string | undefined;
}): SmokeVerificationReport {
  return redactSmokeReport({
    ok: params.stages.every((entry) => entry.ok),
    runId: params.runId,
    specId: params.specId,
    requireLiveHerdr: params.requireLiveHerdr,
    herdrProbe: {
      available: params.cliProbes.herdrAvailable,
      ...(params.cliProbes.herdrVersion !== undefined
        ? { version: params.cliProbes.herdrVersion }
        : {}),
      statusSummary: params.cliProbes.herdrStatus,
      notificationSent: params.notificationSent,
      ...(params.liveTabExercise !== undefined
        ? { liveTabExercise: params.liveTabExercise }
        : {}),
    },
    patmatProbe: {
      available: params.cliProbes.patmatAvailable,
      doctorOk: params.cliProbes.patmatDoctorOk,
      whoSummary: params.cliProbes.patmatWho,
      ...(params.liveCardExercise !== undefined
        ? { liveCardExercise: params.liveCardExercise }
        : {}),
      ...(params.liveTransportExercise !== undefined
        ? { liveTransportExercise: params.liveTransportExercise }
        : {}),
    },
    cliExercise: params.cliExercise,
    baseSha: params.baseSha,
    candidateHeadSha: params.candidateHeadSha,
    landedSha: params.landedSha,
    stages: params.stages,
    ...(params.outputDir !== undefined
      ? { auditDigestPath: join(resolve(params.outputDir), "audit-digest.json") }
      : {}),
    writtenFiles: [],
  });
}

function resolveSmokeRuntimeConfig(options: RunSmokeOptions) {
  const env = options.env ?? process.env;
  return {
    env,
    runner: options.runner ?? createExecSmokeRunner(),
    cliRunner: options.cliRunner ?? createExecSmokeRunner(),
    liveNotify: options.liveNotify !== false,
    requireLiveHerdr: options.requireLiveHerdr ?? options.runner === undefined,
    livePatmatCli: options.livePatmatCli,
    livePatmatModel: options.livePatmatModel,
    inHerdrEnv: env.HERDR_ENV === "1",
    keepTempDir: options.keepTempDir === true,
  };
}

function collectLivePatmatBlockers(
  cfg: ReturnType<typeof resolveSmokeRuntimeConfig>,
  cliProbes: HerdrPatmatProbeSummary,
): readonly string[] {
  const checks: readonly (readonly [boolean, string])[] = [
    [cfg.requireLiveHerdr, "requireLiveHerdr=false"],
    [cfg.inHerdrEnv, "HERDR_ENV!==1"],
    [cliProbes.herdrAvailable, "herdr unavailable"],
    [cliProbes.patmatAvailable, "patmat unavailable"],
    [cliProbes.patmatDoctorOk, "patmat doctor failed"],
  ];
  return checks.filter(([ok]) => !ok).map(([, reason]) => reason);
}

async function resolveLiveTransportExercise(params: {
  readonly cfg: ReturnType<typeof resolveSmokeRuntimeConfig>;
  readonly cliProbes: HerdrPatmatProbeSummary;
  readonly preflightExercise: PatmatLiveTransportExercise;
  readonly workDir: string;
  readonly runId: string;
}): Promise<PatmatLiveTransportExercise> {
  if (params.cfg.livePatmatCli === undefined) {
    return params.preflightExercise;
  }
  const blockers = collectLivePatmatBlockers(params.cfg, params.cliProbes);
  if (blockers.length > 0) {
    return {
      mode: "live_cli",
      cli: params.cfg.livePatmatCli,
      spawned: false,
      askSent: false,
      ackVerified: false,
      replyVerified: false,
      dismissed: false,
      detail: `live patmat CLI "${params.cfg.livePatmatCli}" could not run: ${blockers.join(", ")}`,
    };
  }
  return runLivePatmatTransportExercise({
    cli: params.cfg.livePatmatCli,
    ...(params.cfg.livePatmatModel !== undefined
      ? { model: params.cfg.livePatmatModel }
      : {}),
    probeCwd: process.cwd(),
    runId: params.runId,
    runner: params.cfg.runner,
    env: params.cfg.env,
  });
}

function maybeRunLiveTabExercise(
  cfg: ReturnType<typeof resolveSmokeRuntimeConfig>,
  herdrAvailable: boolean,
  workDir: string,
  baseSha: string,
): HerdrLiveTabExercise | undefined {
  if (!cfg.requireLiveHerdr || !cfg.inHerdrEnv || !herdrAvailable) {
    return undefined;
  }
  return runLiveHerdrTabExercise(cfg.runner, workDir, baseSha);
}

function maybeRunLivePatmatCardExercise(
  cfg: ReturnType<typeof resolveSmokeRuntimeConfig>,
  cliProbes: HerdrPatmatProbeSummary,
  runId: string,
): PatmatLiveCardExercise | undefined {
  if (!cfg.requireLiveHerdr || !cfg.inHerdrEnv || !cliProbes.patmatAvailable) {
    return undefined;
  }
  return runLivePatmatCardExercise(
    cfg.runner,
    runId,
    cliProbes.patmatWhoRaw,
    cfg.env,
  );
}

export async function runSmokeVerification(
  options: RunSmokeOptions = {},
): Promise<SmokeVerificationReport> {
  const cfg = resolveSmokeRuntimeConfig(options);
  const runId = "smoke-run-1";
  const specId = "spec-1-smoke";
  const baseTempDir = mkdtempSync(join(tmpdir(), "linear-mode-smoke-"));

  try {
    const cliProbes = probeHerdrAndPatmat(cfg.runner);
    const { workDir, baseSha } = createControlledSmokeRepo(baseTempDir);
    const liveTabExercise = maybeRunLiveTabExercise(
      cfg,
      cliProbes.herdrAvailable,
      workDir,
      baseSha,
    );
    const liveCardExercise = maybeRunLivePatmatCardExercise(
      cfg,
      cliProbes,
      runId,
    );
    const worktreeParentDir = join(baseTempDir, "trusted-worktrees");
    const stateRoot = join(baseTempDir, "external-state");
    mkdirSync(worktreeParentDir, { recursive: true });
    mkdirSync(stateRoot, { recursive: true });

    const preflight = await runPreflightStage(
      baseTempDir,
      workDir,
      worktreeParentDir,
      baseSha,
    );
    const liveTransportExercise = await resolveLiveTransportExercise({
      cfg,
      cliProbes,
      preflightExercise: preflight.transportExercise,
      workDir,
      runId,
    });
    const startupGate = runStartupGateStage(
      specId,
      preflight.config,
      preflight.preflightReport,
    );
    const ticket = await runOrchestratedTicketStage({
      runId,
      stateRoot,
      workDir,
      worktreeParentDir,
      baseSha,
      config: preflight.config,
      snapshot: startupGate.snapshot,
    });
    const audit = await runAuditDigestNotifyStage({
      runId,
      specId,
      landedSha: ticket.landedSha,
      paths: ticket.paths,
      liveNotify: cfg.liveNotify,
      herdrAvailable: cliProbes.herdrAvailable,
      runner: cfg.runner,
    });
    const cliStage = runRealCliSubcommandsStage({
      cliRunner: cfg.cliRunner,
      baseTempDir,
      stateRoot,
      runId,
      specId,
      baseSha,
      candidateHeadSha: ticket.candidateHeadSha,
      ticketBranch: ticket.ticketBranch,
      changeset: ticket.changeset,
    });
    const liveHerdrCheck = evaluateLiveHerdrStage({
      requireLiveHerdr: cfg.requireLiveHerdr,
      inHerdrEnv: cfg.inHerdrEnv,
      liveNotify: cfg.liveNotify,
      cliProbes,
      liveTabExercise,
      liveCardExercise,
      liveTransportExercise,
      notificationSent: audit.notificationSent,
    });
    const retro = runRetroRatchetStage({
      runId,
      specId,
      stateRoot,
      workDir,
      landedSha: ticket.landedSha,
      snapshot: startupGate.snapshot,
    });

    const stages: readonly SmokeStageCheck[] = [
      preflight.check,
      startupGate.check,
      ticket.implementationCheck,
      ticket.reviewCheck,
      ticket.mergeCheck,
      audit.check,
      cliStage.check,
      liveHerdrCheck,
      retro.check,
    ];
    const report = buildSmokeReport({
      runId,
      specId,
      requireLiveHerdr: cfg.requireLiveHerdr,
      cliProbes,
      notificationSent: audit.notificationSent,
      liveTabExercise,
      liveCardExercise,
      liveTransportExercise,
      cliExercise: cliStage.cliExercise,
      baseSha,
      candidateHeadSha: ticket.candidateHeadSha,
      landedSha: ticket.landedSha,
      stages,
      outputDir: options.outputDir,
    });

    if (options.outputDir !== undefined) {
      return writeSmokeOutputArtifacts(options.outputDir, report, {
        digest: audit.digest,
        deliveredMarkdown: audit.delivered.markdown,
        retroMarkdown: retro.retroMarkdown,
        retroOutputs: retro.retroOutputs,
      });
    }
    return report;
  } finally {
    if (!cfg.keepTempDir) {
      rmSync(baseTempDir, { recursive: true, force: true });
    }
  }
}

interface MutableSmokeArgs {
  outputDir?: string;
  liveNotify: boolean;
  requireLiveHerdr: boolean;
  livePatmatCli?: string;
  livePatmatModel?: string;
  keepTempDir: boolean;
}

const VALUE_ARG_KEYS = new Map<
  string,
  "outputDir" | "livePatmatCli" | "livePatmatModel"
>([
  ["--output-dir", "outputDir"],
  ["--live-patmat-cli", "livePatmatCli"],
  ["--live-patmat-model", "livePatmatModel"],
]);

const BOOLEAN_ARG_APPLIERS = new Map<
  string,
  (parsed: MutableSmokeArgs) => void
>([
  [
    "--no-live-notify",
    (parsed) => {
      parsed.liveNotify = false;
    },
  ],
  [
    "--allow-offline",
    (parsed) => {
      parsed.requireLiveHerdr = false;
    },
  ],
  [
    "--keep-temp",
    (parsed) => {
      parsed.keepTempDir = true;
    },
  ],
  [
    "--require-live-herdr",
    (parsed) => {
      parsed.requireLiveHerdr = true;
    },
  ],
]);

function isValidSmokeFlagValue(value: string | undefined): value is string {
  if (value === undefined) {
    return false;
  }
  const trimmed = value.trim();
  return trimmed !== "" && !trimmed.startsWith("--");
}

function applySmokeValueArg(
  arg: string,
  next: string | undefined,
  parsed: MutableSmokeArgs,
): boolean {
  const key = VALUE_ARG_KEYS.get(arg);
  if (key === undefined) {
    return false;
  }
  if (!isValidSmokeFlagValue(next)) {
    throw new Error(`Missing value for flag "${arg}"`);
  }
  parsed[key] = next;
  return true;
}

function describeUnexpectedSmokeArg(arg: string): string {
  if (arg.startsWith("--") && arg.includes("=")) {
    return `Unsupported "--flag=value" syntax "${arg}"; pass flag and value as separate arguments`;
  }
  if (arg.startsWith("-")) {
    return `Unknown flag "${arg}"`;
  }
  return `Unexpected positional argument "${arg}"`;
}

function applySmokeBooleanArg(
  arg: string,
  parsed: MutableSmokeArgs,
): void {
  const apply = BOOLEAN_ARG_APPLIERS.get(arg);
  if (apply === undefined) {
    throw new Error(describeUnexpectedSmokeArg(arg));
  }
  apply(parsed);
}

function buildSmokeOptions(parsed: MutableSmokeArgs): RunSmokeOptions {
  if (
    parsed.livePatmatModel !== undefined &&
    parsed.livePatmatCli === undefined
  ) {
    throw new Error(
      'Flag "--live-patmat-model" requires "--live-patmat-cli <cli>"',
    );
  }
  return {
    ...(parsed.outputDir !== undefined ? { outputDir: parsed.outputDir } : {}),
    ...(parsed.livePatmatCli !== undefined
      ? { livePatmatCli: parsed.livePatmatCli }
      : {}),
    ...(parsed.livePatmatModel !== undefined
      ? { livePatmatModel: parsed.livePatmatModel }
      : {}),
    liveNotify: parsed.liveNotify,
    requireLiveHerdr: parsed.requireLiveHerdr,
    keepTempDir: parsed.keepTempDir,
  };
}

export function parseSmokeArgs(argv: readonly string[]): RunSmokeOptions {
  const parsed: MutableSmokeArgs = {
    liveNotify: true,
    requireLiveHerdr: true,
    keepTempDir: false,
  };
  for (let idx = 0; idx < argv.length; idx++) {
    const arg = argv[idx] ?? "";
    if (applySmokeValueArg(arg, argv[idx + 1], parsed)) {
      idx += 1;
    } else {
      applySmokeBooleanArg(arg, parsed);
    }
  }
  return buildSmokeOptions(parsed);
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === SMOKE_SCRIPT_PATH
) {
  let smokeOpts: RunSmokeOptions | undefined;
  try {
    smokeOpts = parseSmokeArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${formatErrorMessage(error)}\n`);
    process.exitCode = 1;
  }
  if (smokeOpts !== undefined) {
    const report = await runSmokeVerification(smokeOpts);
    process.stdout.write(`${formatSmokeReportMarkdown(report)}\n`);
    process.exitCode = report.ok ? 0 : 1;
  }
}
