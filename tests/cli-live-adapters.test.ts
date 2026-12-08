import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  formatSmokeReportMarkdown,
  parseSmokeArgs,
  runSmokeVerification,
} from "../scripts/smoke-herdr-patmat.ts";
import {
  type BranchProtectionQueryResult,
  type GitHubRemotePort,
} from "../src/adapters/github.ts";
import {
  createGhRemoteAdapter,
  isValidRepoSlug,
} from "../src/adapters/live/gh-remote.ts";
import {
  createSpawnLiveRunner,
  DEFAULT_LIVE_COMMAND_TIMEOUT_MS,
  gitLsRemoteHeads,
  gitMergeBase,
  gitRevParse,
  gitStatusPorcelainZ,
  type LiveCommandOptions,
  type LiveCommandResult,
  type LiveCommandRunner,
  runGitCommand,
  summarizeCommandFailure,
} from "../src/adapters/live/runner.ts";
import { type CliIo, formatCliHelp, runCli } from "../src/cli.ts";
import {
  buildDefaultConfigFromClis,
  DEFAULT_RED_LINE_POLICY,
  saveConfigIdempotent,
} from "../src/config/config.ts";
import { isPlainRecord } from "../src/domain/guards.ts";
import {
  landVerifiedPullRequest,
} from "../src/gate/merge-gate.ts";
import {
  recordRoundVerdictsAndFinalize,
  startOrResumeReviewRound,
} from "../src/ledger/ledger.ts";
import {
  DEFAULT_REQUIRED_SKILLS,
  runPreflight,
} from "../src/preflight/probe.ts";
import {
  materializeSplitPlan,
  SPEC_TYPE_LABEL,
  TICKET_TYPE_LABEL,
  validateSplitPlan,
} from "../src/planner/splitter.ts";
import {
  openRunControlPlane,
  StaleLeaseEpochError,
} from "../src/state/checkpoint.ts";
import { ensureRunStateDirs, resolveRunStatePaths } from "../src/state/paths.ts";
import {
  HandoffValidationError,
  parseHandoffSynthesisPayload,
} from "../src/resilience/handoff.ts";
import { parseRetroRemoteEvidenceEntries } from "../src/retro/retro.ts";
import {
  createHerdrPatmatTransport,
  createInMemoryTransport,
} from "../src/transport/index.ts";
import {
  createFakeGh,
  createTempGitRepo,
} from "./helpers/fakes.ts";

const SHA_BASE = "1111111111111111111111111111111111111111";
const SHA_HEAD = "2222222222222222222222222222222222222222";
const SHA_MERGED = "3333333333333333333333333333333333333333";
const BIN_PATH = resolve(process.cwd(), "bin", "linear-mode.ts");

const VALID_GH_PR_VIEW_FIELDS = new Set<string>([
  "additions",
  "assignees",
  "author",
  "autoMergeRequest",
  "baseRefName",
  "baseRefOid",
  "body",
  "changedFiles",
  "closed",
  "closedAt",
  "closingIssuesReferences",
  "comments",
  "commits",
  "createdAt",
  "deletions",
  "files",
  "fullDatabaseId",
  "headRefName",
  "headRefOid",
  "headRepository",
  "headRepositoryOwner",
  "id",
  "isCrossRepository",
  "isDraft",
  "labels",
  "latestReviews",
  "maintainerCanModify",
  "mergeCommit",
  "mergeStateStatus",
  "mergeable",
  "mergedAt",
  "mergedBy",
  "milestone",
  "number",
  "potentialMergeCommit",
  "projectCards",
  "projectItems",
  "reactionGroups",
  "reviewDecision",
  "reviewRequests",
  "reviews",
  "state",
  "statusCheckRollup",
  "title",
  "updatedAt",
  "url",
]);

function assertValidGhPrViewJsonArgs(args: readonly string[]): void {
  const jsonFlagIdx = args.indexOf("--json");
  assert.notEqual(jsonFlagIdx, -1, "Expected --json flag on gh pr view");
  const rawFields = args[jsonFlagIdx + 1] ?? "";
  const fields = rawFields.split(",").filter((f) => f !== "");
  assert.ok(fields.length > 0, "Expected non-empty --json fields");
  assert.equal(
    fields.includes("mergeQueueEntry"),
    false,
    "gh pr view --json must never request invalid mergeQueueEntry field",
  );
  for (const field of fields) {
    assert.ok(
      VALID_GH_PR_VIEW_FIELDS.has(field),
      `Unexpected gh pr view --json field: ${field}`,
    );
  }
}

function extractUntilFlagValues(args: readonly string[]): readonly string[] {
  assert.equal(
    args.includes("--states"),
    false,
    "herdr agent wait must use repeatable --until, never --states",
  );
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const next = args[i + 1];
    if (args[i] === "--until" && next !== undefined) {
      values.push(next);
    }
  }
  return values;
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainRecord(parsed)) {
    throw new Error("Expected JSON object");
  }
  return parsed;
}

function getRecordField(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const value = record[key];
  if (!isPlainRecord(value)) {
    throw new Error(`Expected object property "${key}"`);
  }
  return value;
}

function getRecordArrayField(
  record: Record<string, unknown>,
  key: string,
): readonly Record<string, unknown>[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    throw new Error(`Expected array property "${key}"`);
  }
  const items: Record<string, unknown>[] = [];
  for (const entry of value) {
    if (!isPlainRecord(entry)) {
      throw new Error(`Expected object item in "${key}"`);
    }
    items.push(entry);
  }
  return items;
}

function getStringArrayField(
  record: Record<string, unknown>,
  key: string,
): readonly string[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    throw new Error(`Expected array property "${key}"`);
  }
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw new Error(`Expected string item in "${key}"`);
    }
    items.push(entry);
  }
  return items;
}

function getStringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new Error(`Expected string property "${key}"`);
  }
  return value;
}

function getNumberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number") {
    throw new Error(`Expected number property "${key}"`);
  }
  return value;
}

function getBooleanField(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== "boolean") {
    throw new Error(`Expected boolean property "${key}"`);
  }
  return value;
}

function writeSkillStub(skillsRoot: string, skillName: string, version = "1.0.0"): void {
  const dir = join(skillsRoot, skillName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${skillName}\nversion: ${version}\n---\n`,
    "utf8",
  );
}

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createCapturedIo(overrides: Partial<CliIo> = {}) {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const io: CliIo = {
    stdout: (text) => stdoutChunks.push(text),
    stderr: (text) => stderrChunks.push(text),
    ...overrides,
  };
  return {
    io,
    getStdout: () => stdoutChunks.join(""),
    getStderr: () => stderrChunks.join(""),
  };
}

function okCmd(stdout: string, stderr = ""): LiveCommandResult {
  return { ok: true, exitCode: 0, stdout, stderr, timedOut: false };
}

function failCmd(
  stderr: string,
  options: {
    readonly exitCode?: number;
    readonly stdout?: string;
    readonly timedOut?: boolean;
    readonly errorCode?: string;
  } = {},
): LiveCommandResult {
  return {
    ok: false,
    exitCode: options.exitCode !== undefined ? options.exitCode : 1,
    stdout: options.stdout !== undefined ? options.stdout : "",
    stderr,
    timedOut: options.timedOut === true,
    ...(options.errorCode !== undefined ? { errorCode: options.errorCode } : {}),
  };
}

function seedPassingRunLedger(params: {
  readonly stateRoot: string;
  readonly runId: string;
  readonly headSha: string;
}) {
  const controlPlane = openRunControlPlane({
    runId: params.runId,
    stateRoot: params.stateRoot,
    now: () => "2026-12-05T05:00:00.000Z",
  });
  const paths = controlPlane.inspect.paths;
  ensureRunStateDirs(paths);
  controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
  const opened = startOrResumeReviewRound({
    controlPlane,
    expectedEpoch: 1,
    runId: params.runId,
    ticketId: "T-1",
    headSha: params.headSha,
    requiredSeats: [
      { seatId: "reviewer-1", role: "Reviewer", cli: "codex", model: "gpt-5.4" },
      {
        seatId: "verifier-1",
        role: "Verifier",
        cli: "claude",
        model: "claude-opus-4-6",
      },
    ],
    policyVersion: "snap-live-1",
  });
  assert.equal(opened.ok, true);
  const evidenceFile = join(paths.evidenceDir, "t1-verify.log");
  writeFileSync(evidenceFile, "all green\n", "utf8");
  const recorded = recordRoundVerdictsAndFinalize({
    controlPlane,
    expectedEpoch: 1,
    ticketId: "T-1",
    round: 1,
    verdicts: [
      {
        runId: params.runId,
        ticketId: "T-1",
        round: 1,
        headSha: params.headSha,
        seatId: "reviewer-1",
        role: "Reviewer",
        verdict: "PASS",
        summary: "Diff looks clean.",
        defects: [],
      },
      {
        runId: params.runId,
        ticketId: "T-1",
        round: 1,
        headSha: params.headSha,
        seatId: "verifier-1",
        role: "Verifier",
        verdict: "PASS",
        summary: "Verified clean checkout.",
        defects: [],
        evidence: {
          checkoutSha: params.headSha,
          cleanCheckout: true,
          commands: [
            {
              command: "npm test",
              exitCode: 0,
              artifactRefs: [evidenceFile],
            },
          ],
        },
      },
    ],
  });
  assert.equal(recorded.ok, true);
  if (recorded.ok) {
    assert.equal(recorded.roundStatus, "passed");
  }
  return { paths, controlPlane };
}

function buildValidMergeGatePayload(runId: string, prNumber = 42) {
  return {
    expectedEpoch: 1,
    candidate: {
      runId,
      ticketId: "T-1",
      round: 1,
      expectedHeadSha: SHA_HEAD,
      expectedBaseBranch: "main",
      expectedBaseRefOid: SHA_BASE,
    },
    pr: {
      prNumber,
      headBranch: "feat/t-1",
      headSha: SHA_HEAD,
      baseBranch: "main",
      baseRefOid: SHA_BASE,
      state: "OPEN" as const,
      mergeable: true,
      checks: [
        { name: "ci/test", conclusion: "success" as const, trustedSource: true },
      ],
    },
    ci: { mode: "required_checks" as const, requiredChecks: ["ci/test"] },
    redLine: {
      policy: DEFAULT_RED_LINE_POLICY,
      changeset: [{ path: "src/app.ts", status: "modified" as const }],
    },
  };
}

describe("Live stateless subprocess runner & adapters (runner.ts, gh-remote.ts, herdr-patmat-probe.ts)", () => {
  it("runs spawnSync with bounded timeouts, rejects invalid timeouts, redacts failures, and forwards env/cwd/stdin", () => {
    assert.equal(DEFAULT_LIVE_COMMAND_TIMEOUT_MS, 10_000);
    for (const badTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => createSpawnLiveRunner(badTimeout), RangeError);
    }

    const runner = createSpawnLiveRunner(5000);
    for (const badOptTimeout of [0, -5, Number.NaN]) {
      assert.throws(
        () => runner(process.execPath, ["-e", ""], { timeoutMs: badOptTimeout }),
        RangeError,
      );
    }

    const tempDir = createTempDir("linear-live-spawn-");
    try {
      const okRes = runner(
        process.execPath,
        [
          "-e",
          "const fs = require('node:fs'); process.stdout.write(process.env.DEMO_TAG + ':' + fs.readFileSync(0,'utf8').trim());",
        ],
        {
          cwd: tempDir,
          env: { ...process.env, DEMO_TAG: "live-ok" },
          input: "stdin-body\n",
          timeoutMs: 3000,
        },
      );
      assert.equal(okRes.ok, true);
      assert.equal(okRes.exitCode, 0);
      assert.equal(okRes.stdout, "live-ok:stdin-body");
      assert.equal(okRes.timedOut, false);

      const failRes = runner(process.execPath, [
        "-e",
        "process.stderr.write('boom-err'); process.exit(3);",
      ]);
      assert.equal(failRes.ok, false);
      assert.equal(failRes.exitCode, 3);
      assert.equal(failRes.stderr, "boom-err");
      assert.equal(failRes.timedOut, false);

      const missingRes = runner(join(tempDir, "nonexistent-linear-mode-binary-xyz"), [
        "--help",
      ]);
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.errorCode, "ENOENT");
      assert.equal(missingRes.timedOut, false);

      const timeoutRes = runner(
        process.execPath,
        ["-e", "setTimeout(() => {}, 5000);"],
        { timeoutMs: 50 },
      );
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.timedOut, true);
      assert.equal(timeoutRes.errorCode, "ETIMEDOUT");

      // Failure redaction & fallback messages
      const redactedMsg = summarizeCommandFailure(
        failCmd("fatal: auth ghp_secret1234567890abcdef123456 rejected"),
      );
      assert.equal(redactedMsg.includes("ghp_secret1234567890abcdef123456"), false);
      assert.match(redactedMsg, /\[REDACTED/);
      assert.equal(
        summarizeCommandFailure(failCmd("   ", { timedOut: true })),
        "command timed out",
      );
      assert.equal(
        summarizeCommandFailure(failCmd("", { exitCode: 7 })),
        "exited with code 7",
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("runner Git helpers (runGitCommand, gitLsRemoteHeads, gitStatusPorcelainZ, gitRevParse, gitMergeBase) work on real temp repos and handle errors/timeouts", () => {
    const repo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const initialSha = repo.headSha();
      assert.ok(initialSha !== null);

      const lsHeads = gitLsRemoteHeads(repo.workDir, "origin");
      assert.equal(lsHeads.ok, true);
      if (lsHeads.ok) {
        assert.equal(lsHeads.refs.get("main"), initialSha);
      }

      const rawGit = runGitCommand(repo.workDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
      assert.equal(rawGit.ok, true);
      assert.equal(rawGit.stdout.trim(), "main");

      const cleanStatus = gitStatusPorcelainZ(repo.workDir);
      assert.equal(cleanStatus.ok, true);
      if (cleanStatus.ok) {
        assert.deepEqual(cleanStatus.entries, []);
      }

      mkdirSync(join(repo.workDir, "nested"), { recursive: true });
      writeFileSync(join(repo.workDir, "nested", "café file.txt"), "hello", "utf8");
      const allStatus = gitStatusPorcelainZ(repo.workDir, { untrackedMode: "all" });
      assert.equal(allStatus.ok, true);
      if (allStatus.ok) {
        assert.ok(allStatus.entries.some((e) => e.includes("nested/café file.txt")));
      }
      const normalStatus = gitStatusPorcelainZ(repo.workDir, { untrackedMode: "normal" });
      assert.equal(normalStatus.ok, true);
      if (normalStatus.ok) {
        assert.ok(normalStatus.entries.some((e) => e.includes("nested/")));
      }

      const secondSha = repo.commitFile("file2.txt", "v2\n", "feat: second commit");
      const revHead = gitRevParse(repo.workDir, ["HEAD"]);
      assert.deepEqual(revHead, { ok: true, value: secondSha });

      const mergeBase = gitMergeBase(repo.workDir, initialSha, secondSha);
      assert.deepEqual(mergeBase, { ok: true, value: initialSha });

      const missingRef = gitRevParse(repo.workDir, ["nonexistent-ref-xyz"]);
      assert.equal(missingRef.ok, false);
      if (!missingRef.ok) {
        assert.equal(missingRef.timedOut, false);
        assert.ok(missingRef.error.length > 0);
      }

      const emptyOutRes = gitRevParse(repo.workDir, ["HEAD"], {
        runner: () => okCmd("   \n"),
      });
      assert.deepEqual(emptyOutRes, {
        ok: false,
        error: "git command returned empty output",
        timedOut: false,
      });

      const timedOutMergeBase = gitMergeBase(repo.workDir, initialSha, secondSha, {
        runner: () => failCmd("", { timedOut: true }),
      });
      assert.deepEqual(timedOutMergeBase, {
        ok: false,
        error: "command timed out",
        timedOut: true,
      });

      const failedStatus = gitStatusPorcelainZ(repo.workDir, {
        runner: () => failCmd("fatal: ghp_token1234567890abcdef12345"),
      });
      assert.equal(failedStatus.ok, false);
      if (!failedStatus.ok) {
        assert.equal(failedStatus.timedOut, false);
        assert.equal(
          failedStatus.error.includes("ghp_token1234567890abcdef12345"),
          false,
        );
      }

      const failedLsRemote = gitLsRemoteHeads(repo.workDir, "origin", {
        runner: () => failCmd("network down"),
      });
      assert.equal(failedLsRemote.ok, false);
    } finally {
      repo.cleanup();
    }
  });

  it("createGhRemoteAdapter.getBranchProtection returns canonical BranchProtectionQueryResult and maps cleanly in runPreflight", async () => {
    const calls: { readonly cmd: string; readonly args: readonly string[] }[] = [];
    const runner: LiveCommandRunner = (cmd, args) => {
      calls.push({ cmd, args: [...args] });
      const endpoint = args[1] ?? "";
      if (endpoint === "repos/acme/app/branches/release%2Fv1/protection") {
        return okCmd(
          JSON.stringify({
            required_pull_request_reviews: { required_approving_review_count: 2 },
            required_status_checks: {
              checks: [{ context: "ci/build" }, { context: "ci/test" }],
              contexts: ["ci/test", "lint"],
            },
            merge_queue: { enabled: true },
          }),
        );
      }
      if (endpoint === "repos/acme/app") {
        return okCmd(JSON.stringify({ allow_squash_merge: false }));
      }
      if (endpoint === "repos/acme/inline/branches/main/protection") {
        return okCmd(
          JSON.stringify({
            allow_squash_merge: true,
            required_pull_request_reviews: { required_approving_review_count: 0 },
          }),
        );
      }
      if (endpoint === "repos/acme/bot-ok/branches/main/protection") {
        return okCmd(
          JSON.stringify({
            allow_squash_merge: true,
            required_pull_request_reviews: { required_approving_review_count: 1 },
          }),
        );
      }
      if (endpoint === "repos/acme/unprotected/branches/main/protection") {
        return failCmd("gh: Branch not protected (HTTP 404)");
      }
      if (endpoint === "repos/acme/unprotected") {
        return okCmd(JSON.stringify({ allow_squash_merge: true }));
      }
      if (endpoint === "repos/acme/unprotected-nosquash/branches/main/protection") {
        return failCmd("gh: Branch not protected (HTTP 404)");
      }
      if (endpoint === "repos/acme/unprotected-nosquash") {
        return okCmd(JSON.stringify({ allow_squash_merge: false }));
      }
      if (endpoint === "repos/acme/unauth/branches/main/protection") {
        return failCmd("gh: Bad credentials (HTTP 401)");
      }
      if (endpoint === "repos/acme/forbidden/branches/main/protection") {
        return failCmd("gh: Resource not accessible by integration (HTTP 403)");
      }
      if (endpoint === "repos/acme/notlogged/branches/main/protection") {
        return failCmd("To get started with GitHub CLI, please run: gh auth login");
      }
      if (endpoint === "repos/acme/badjson/branches/main/protection") {
        return okCmd("not-json");
      }
      if (endpoint === "repos/acme/repo-auth-fail/branches/main/protection") {
        return okCmd(JSON.stringify({ required_pull_request_reviews: {} }));
      }
      if (endpoint === "repos/acme/repo-auth-fail") {
        return failCmd("HTTP 403 forbidden");
      }
      if (endpoint === "repos/acme/repo-500/branches/main/protection") {
        return okCmd(JSON.stringify({ required_pull_request_reviews: {} }));
      }
      if (endpoint === "repos/acme/repo-500") {
        return failCmd("HTTP 500 internal error");
      }
      if (endpoint === "repos/acme/repo-bad-json/branches/main/protection") {
        return failCmd("gh: Branch not protected (HTTP 404)");
      }
      if (endpoint === "repos/acme/repo-bad-json") {
        return okCmd("{not-json");
      }
      if (endpoint === "repos/acme/repo-no-bool/branches/main/protection") {
        return okCmd(JSON.stringify({}));
      }
      if (endpoint === "repos/acme/repo-no-bool") {
        return okCmd(JSON.stringify({ name: "repo-no-bool" }));
      }
      return failCmd("", { exitCode: 1, timedOut: true });
    };

    const protectedProbe = createGhRemoteAdapter(
      { repoId: "acme/app", hasDedicatedApprovalBot: false, timeoutMs: 3000 },
      runner,
    );
    const protectedRes = await protectedProbe.getBranchProtection("", "release/v1");
    assert.deepEqual(protectedRes, {
      status: "protected",
      policy: {
        requiredApprovals: 2,
        allowSquashMerge: false,
        requireMergeQueue: true,
        requiredChecks: ["ci/build", "ci/test", "lint"],
        hasDedicatedApprovalBot: false,
      },
    });

    // Inline allow_squash_merge skips extra repo endpoint call
    const inlineCountBefore = calls.length;
    const inlineRes = await createGhRemoteAdapter(
      { repoId: "acme/inline" },
      runner,
    ).getBranchProtection("acme/inline", "main");
    assert.equal(inlineRes.status, "protected");
    if (inlineRes.status === "protected") {
      assert.equal(inlineRes.policy.allowSquashMerge, true);
      assert.equal(inlineRes.policy.requiredApprovals, 0);
    }
    assert.equal(calls.length - inlineCountBefore, 1);

    // Unprotected 404 STILL queries repos/<repo> to inspect allow_squash_merge
    const unprotected = await createGhRemoteAdapter(
      { repoId: "acme/unprotected" },
      runner,
    ).getBranchProtection("acme/unprotected", "main");
    assert.deepEqual(unprotected, {
      status: "unprotected",
      policy: {
        requiredApprovals: 0,
        allowSquashMerge: true,
      },
    });

    const unprotectedNoSquash = await createGhRemoteAdapter(
      { repoId: "acme/unprotected-nosquash", hasDedicatedApprovalBot: true },
      runner,
    ).getBranchProtection("acme/unprotected-nosquash", "main");
    assert.deepEqual(unprotectedNoSquash, {
      status: "unprotected",
      policy: {
        requiredApprovals: 0,
        allowSquashMerge: false,
        hasDedicatedApprovalBot: true,
      },
    });

    // Non-auth repo error, invalid JSON, and missing boolean allow_squash_merge fail closed cleanly
    const repo500 = await createGhRemoteAdapter(
      { repoId: "acme/repo-500" },
      runner,
    ).getBranchProtection("acme/repo-500", "main");
    assert.equal(repo500.status, "command_failed");

    const repoBadJson = await createGhRemoteAdapter(
      { repoId: "acme/repo-bad-json" },
      runner,
    ).getBranchProtection("acme/repo-bad-json", "main");
    assert.equal(repoBadJson.status, "invalid_response");

    const repoNoBool = await createGhRemoteAdapter(
      { repoId: "acme/repo-no-bool" },
      runner,
    ).getBranchProtection("acme/repo-no-bool", "main");
    assert.equal(repoNoBool.status, "invalid_response");

    // 401, 403, not-logged-in, and repo-endpoint 403 return structured auth_failed
    for (const [slug, expectedStatus] of [
      ["acme/unauth", 401],
      ["acme/forbidden", 403],
      ["acme/notlogged", undefined],
      ["acme/repo-auth-fail", 403],
    ] as const) {
      const authRes = await createGhRemoteAdapter(
        { repoId: slug },
        runner,
      ).getBranchProtection(slug, "main");
      assert.equal(authRes.status, "auth_failed");
      if (authRes.status === "auth_failed") {
        assert.equal(authRes.statusCode, expectedStatus);
      }
    }

    // Invalid JSON -> invalid_response; timeout -> command_failed (timedOut); invalid repo slug -> command_failed
    const badJsonRes = await createGhRemoteAdapter(
      { repoId: "acme/badjson" },
      runner,
    ).getBranchProtection("acme/badjson", "main");
    assert.equal(badJsonRes.status, "invalid_response");

    const timeoutRes = await createGhRemoteAdapter(
      { repoId: "acme/timeout" },
      runner,
    ).getBranchProtection("acme/timeout", "main");
    assert.equal(timeoutRes.status, "command_failed");
    if (timeoutRes.status === "command_failed") {
      assert.equal(timeoutRes.timedOut, true);
    }

    assert.equal(isValidRepoSlug("bad..repo/x"), false);
    assert.equal(isValidRepoSlug("acme/app"), true);
    const invalidSlugCallsBefore = calls.length;
    const invalidSlugRes = await createGhRemoteAdapter(
      {},
      runner,
    ).getBranchProtection("bad..repo/x", "main");
    assert.equal(invalidSlugRes.status, "command_failed");
    assert.equal(calls.length, invalidSlugCallsBefore);

    // Behavioral mapping through runPreflight for all BranchProtectionQueryResult outcomes
    const worktreeDir = createTempDir("linear-bp-preflight-");
    const repo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const skillsDir = join(worktreeDir, "skills");
      for (const skill of DEFAULT_REQUIRED_SKILLS) {
        writeSkillStub(skillsDir, skill, "1.0.0");
      }
      const cfg = buildDefaultConfigFromClis([
        {
          cli: "codex",
          path: "/usr/bin/codex",
          vendor: "openai",
          defaultModel: "gpt-5.4",
        },
      ]);
      const { transport } = createInMemoryTransport({
        agentHandler: (ctx) => {
          const match = /PONG:[^\s.]+/.exec(ctx.body);
          ctx.setState("working");
          if (match !== null) {
            ctx.setReply(match[0]);
          }
          ctx.setState("done");
        },
      });
      const basePreflightParams = {
        repoDir: repo.workDir,
        baseBranch: "main",
        config: cfg,
        worktreeParentDir: worktreeDir,
        trustedWorktreeParents: [worktreeDir],
        extraSkillDirs: [skillsDir],
        env: { GH_TOKEN: "tok", HOME: worktreeDir },
        timeouts: { ackTimeoutMs: 500, replyTimeoutMs: 500 },
        transport,
      };

      const authReport = await runPreflight({
        ...basePreflightParams,
        repoId: "acme/unauth",
        branchProtectionProbe: createGhRemoteAdapter({ repoId: "acme/unauth" }, runner),
      });
      assert.equal(authReport.status, "blocked");
      assert.ok(authReport.findings.some((f) => f.code === "missing_credential"));

      const unreachableReport = await runPreflight({
        ...basePreflightParams,
        repoId: "acme/timeout",
        branchProtectionProbe: createGhRemoteAdapter({ repoId: "acme/timeout" }, runner),
      });
      assert.equal(unreachableReport.status, "blocked");
      assert.ok(unreachableReport.findings.some((f) => f.code === "remote_unreachable"));

      const invalidRespReport = await runPreflight({
        ...basePreflightParams,
        repoId: "acme/badjson",
        branchProtectionProbe: createGhRemoteAdapter({ repoId: "acme/badjson" }, runner),
      });
      assert.equal(invalidRespReport.status, "blocked");
      assert.ok(invalidRespReport.findings.some((f) => f.code === "remote_unreachable"));

      const noSquashReport = await runPreflight({
        ...basePreflightParams,
        repoId: "acme/unprotected-nosquash",
        branchProtectionProbe: createGhRemoteAdapter(
          { repoId: "acme/unprotected-nosquash" },
          runner,
        ),
      });
      assert.equal(noSquashReport.status, "degraded");
      assert.ok(
        noSquashReport.findings.some(
          (f) => f.code === "branch_protection_squash_disabled",
        ),
      );

      const approvalReport = await runPreflight({
        ...basePreflightParams,
        repoId: "acme/bot-ok",
        branchProtectionProbe: createGhRemoteAdapter({ repoId: "acme/bot-ok" }, runner),
      });
      assert.equal(approvalReport.status, "degraded");
      assert.ok(
        approvalReport.findings.some(
          (f) => f.code === "branch_protection_requires_external_approval",
        ),
      );

      const botReadyReport = await runPreflight({
        ...basePreflightParams,
        repoId: "acme/bot-ok",
        branchProtectionProbe: createGhRemoteAdapter(
          { repoId: "acme/bot-ok", hasDedicatedApprovalBot: true },
          runner,
        ),
      });
      assert.equal(botReadyReport.status, "ready");
    } finally {
      repo.cleanup();
      rmSync(worktreeDir, { recursive: true, force: true });
    }
  });

  it("createGhRemoteAdapter uses valid gh pr view --json fields, GraphQL mergeQueueEntry lookup, and MERGED/QUEUED/DEQUEUED/CLOSED/OPEN reconciliation", async () => {
    let prMerged = false;
    let mergeBehavior: "merged" | "queued_stdout" | "queued_status" | "fail" | "no_sha" =
      "merged";
    let statusOverride: Record<string, unknown> | undefined;
    let graphqlQueueEntry:
      | Record<string, unknown>
      | null
      | "fail"
      | "bad_json"
      | "gql_errors"
      | "missing_pr"
      | "bad_entry" = null;
    let graphqlCalls = 0;

    const runner: LiveCommandRunner = (cmd, args) => {
      if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
        assertValidGhPrViewJsonArgs(args);
        const prNum = Number(args[2]);
        if (prNum === 404) {
          return failCmd("Could not resolve to a PullRequest with the number of 404.");
        }
        if (prNum === 500) {
          return failCmd("gh server failure");
        }
        if (prNum === 501) {
          return okCmd("not-json");
        }
        if (prNum === 502) {
          return okCmd(JSON.stringify({ number: 502 }));
        }
        if (statusOverride !== undefined) {
          return okCmd(JSON.stringify(statusOverride));
        }
        return okCmd(
          JSON.stringify({
            number: prNum,
            url: `https://github.com/acme/repo/pull/${prNum}`,
            headRefName: "feat/t-1",
            headRefOid: SHA_HEAD,
            baseRefName: "main",
            baseRefOid: SHA_BASE,
            state: prMerged ? "MERGED" : "OPEN",
            mergeable: "MERGEABLE",
            mergeCommit: prMerged ? { oid: SHA_MERGED } : null,
            reviewDecision: "",
            statusCheckRollup: [
              {
                name: "ci/test",
                conclusion: "SUCCESS",
                app: { slug: "github-actions" },
              },
              {
                context: "legacy/check",
                state: "PENDING",
                targetUrl: "https://ci.example/1",
              },
              {
                name: "weird/check",
                conclusion: "UNRECOGNIZED",
                trustedSource: false,
              },
              "ignore-non-record",
              { conclusion: "SUCCESS" },
            ],
          }),
        );
      }
      if (cmd === "gh" && args[0] === "api") {
        if (args[1] === "graphql") {
          graphqlCalls += 1;
          assert.ok(args.includes("owner=acme"));
          assert.ok(args.includes("name=repo"));
          assert.ok(args.some((a) => a.includes("mergeQueueEntry")));
          if (graphqlQueueEntry === "fail") {
            return failCmd("GraphQL endpoint unavailable");
          }
          if (graphqlQueueEntry === "bad_json") {
            return okCmd("{not-json");
          }
          if (graphqlQueueEntry === "gql_errors") {
            return okCmd(JSON.stringify({ errors: [{ message: "rate limited" }] }));
          }
          if (graphqlQueueEntry === "missing_pr") {
            return okCmd(JSON.stringify({ data: { repository: {} } }));
          }
          if (graphqlQueueEntry === "bad_entry") {
            return okCmd(
              JSON.stringify({
                data: {
                  repository: {
                    pullRequest: {
                      mergeQueueEntry: "not-an-object",
                    },
                  },
                },
              }),
            );
          }
          const entry =
            mergeBehavior === "queued_status"
              ? { state: "QUEUED", position: 1 }
              : graphqlQueueEntry;
          return okCmd(
            JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    mergeQueueEntry: entry,
                  },
                },
              },
            }),
          );
        }
        if (args[1] === "repos/acme/repo/branches/main/protection") {
          return okCmd(
            JSON.stringify({
              allow_squash_merge: true,
              required_pull_request_reviews: { required_approving_review_count: 1 },
            }),
          );
        }
        return failCmd("HTTP 404");
      }
      if (cmd === "gh" && args[0] === "pr" && args[1] === "merge") {
        assert.ok(args.includes("--squash"));
        assert.ok(args.includes("--match-head-commit"));
        assert.ok(args.includes(SHA_HEAD));
        if (mergeBehavior === "fail") {
          return failCmd("Head branch was modified");
        }
        if (mergeBehavior === "queued_stdout") {
          return okCmd("Pull request #42 has been added to the merge queue\n");
        }
        if (mergeBehavior === "queued_status") {
          return okCmd("ok\n");
        }
        if (mergeBehavior === "no_sha") {
          return okCmd("ok\n");
        }
        prMerged = true;
        return okCmd("Merged pull request #42\n");
      }
      return failCmd(`unexpected ${cmd} ${args.join(" ")}`);
    };

    const adapter = createGhRemoteAdapter(
      { repoDir: "/tmp/repo", trustedCheckSources: ["github-actions"] },
      runner,
    );

    // getPullRequest parses checks, trusted sources, and branchProtection external approval ceiling
    const snapshot = await adapter.getPullRequest(42);
    if (snapshot === undefined) {
      throw new Error("Expected PullRequestSnapshot for PR #42");
    }
    assert.equal(snapshot.prNumber, 42);
    assert.equal(snapshot.state, "OPEN");
    assert.equal(snapshot.mergeable, true);
    assert.equal(snapshot.checks.length, 3);
    assert.equal(snapshot.checks[0]?.conclusion, "success");
    assert.equal(snapshot.checks[0]?.trustedSource, true);
    assert.equal(snapshot.checks[1]?.conclusion, "pending");
    assert.equal(snapshot.checks[1]?.trustedSource, false);
    assert.equal(snapshot.checks[2]?.conclusion, "failure");
    assert.equal(snapshot.checks[2]?.trustedSource, false);
    assert.equal(snapshot.branchProtection?.requiredApprovals, 1);

    // 404 -> undefined; errors -> throw
    assert.equal(await adapter.getPullRequest(404), undefined);
    assert.equal(await adapter.getMergeStatus(404), undefined);
    await assert.rejects(() => Promise.resolve(adapter.getPullRequest(500)));
    await assert.rejects(() => Promise.resolve(adapter.getPullRequest(501)));
    await assert.rejects(() => Promise.resolve(adapter.getPullRequest(502)));

    // ADR-0002 external-approval rejection blocks landVerifiedPullRequest before invoking gh pr merge
    const stateRoot = createTempDir("linear-gh-mg-");
    try {
      const { controlPlane } = seedPassingRunLedger({
        stateRoot,
        runId: "run-gh-1",
        headSha: SHA_HEAD,
      });
      const blocked = await landVerifiedPullRequest({
        controlPlane,
        expectedEpoch: 1,
        prNumber: 42,
        candidate: {
          runId: "run-gh-1",
          ticketId: "T-1",
          round: 1,
          expectedHeadSha: SHA_HEAD,
          expectedBaseBranch: "main",
          expectedBaseRefOid: SHA_BASE,
        },
        ci: { mode: "required_checks", requiredChecks: ["ci/test"] },
        redLine: {
          policy: DEFAULT_RED_LINE_POLICY,
          changeset: [{ path: "src/app.ts", status: "modified" }],
        },
        remote: adapter,
      });
      assert.equal(blocked.status, "rejected");
      if (blocked.status === "rejected") {
        assert.equal(blocked.code, "external_approval_required");
        assert.equal(blocked.gate?.routeToHumanQueue, true);
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }

    // mergePullRequest: MERGED, QUEUED (stdout & status), fail, and missing SHA
    const mergedRes = await adapter.mergePullRequest({
      prNumber: 42,
      method: "squash",
      matchHeadCommit: SHA_HEAD,
      idempotencyKey: "k1",
    });
    assert.deepEqual(mergedRes, {
      ok: true,
      state: "MERGED",
      mergeCommitSha: SHA_MERGED,
    });

    prMerged = false;
    mergeBehavior = "queued_stdout";
    assert.deepEqual(
      await adapter.mergePullRequest({
        prNumber: 42,
        method: "squash",
        matchHeadCommit: SHA_HEAD,
        idempotencyKey: "k2",
      }),
      { ok: true, state: "QUEUED" },
    );

    mergeBehavior = "queued_status";
    const queuedSnap = await adapter.getPullRequest(42);
    assert.equal(queuedSnap?.state, "QUEUED");
    assert.deepEqual(
      await adapter.mergePullRequest({
        prNumber: 42,
        method: "squash",
        matchHeadCommit: SHA_HEAD,
        idempotencyKey: "k3",
      }),
      { ok: true, state: "QUEUED" },
    );

    mergeBehavior = "fail";
    const failedMerge = await adapter.mergePullRequest({
      prNumber: 42,
      method: "squash",
      matchHeadCommit: SHA_HEAD,
      idempotencyKey: "k4",
    });
    assert.equal(failedMerge.ok, false);

    mergeBehavior = "no_sha";
    const noShaMerge = await adapter.mergePullRequest({
      prNumber: 42,
      method: "squash",
      matchHeadCommit: SHA_HEAD,
      idempotencyKey: "k5",
    });
    assert.equal(noShaMerge.ok, false);

    // getMergeStatus transitions: DEQUEUED via GraphQL mergeQueueEntry, DEQUEUED via state, CLOSED, OPEN, graceful GraphQL degradation
    mergeBehavior = "merged";
    statusOverride = {
      number: 42,
      url: "https://github.com/acme/repo/pull/42",
      state: "OPEN",
      baseRefName: "main",
      headRefOid: SHA_HEAD,
    };
    graphqlQueueEntry = { state: "UNMERGEABLE", position: 1 };
    const dequeuedMq = await adapter.getMergeStatus(42);
    assert.equal(dequeuedMq?.state, "DEQUEUED");
    assert.equal(dequeuedMq?.dequeueReason, "Merge Queue entry state: UNMERGEABLE");

    // GraphQL failure, invalid JSON, GraphQL errors, missing pullRequest, or malformed entry MUST fail closed (throw!)
    for (const mode of [
      "fail",
      "bad_json",
      "gql_errors",
      "missing_pr",
      "bad_entry",
    ] as const) {
      graphqlQueueEntry = mode;
      await assert.rejects(
        async () => await adapter.getMergeStatus(42),
        /gh api graphql/,
      );
    }
    graphqlQueueEntry = null;

    // Missing both repoId and PR url skips GraphQL lookup gracefully
    const graphqlBeforeNoRepo = graphqlCalls;
    statusOverride = {
      number: 42,
      state: "OPEN",
      baseRefName: "main",
      headRefOid: SHA_HEAD,
    };
    assert.equal((await adapter.getMergeStatus(42))?.state, "OPEN");
    assert.equal(graphqlCalls, graphqlBeforeNoRepo);

    statusOverride = {
      number: 42,
      state: "DEQUEUED",
      baseRefName: "main",
      headRefOid: SHA_HEAD,
      dequeueReason: "Manually dequeued",
    };
    const dequeuedDirect = await adapter.getMergeStatus(42);
    assert.equal(dequeuedDirect?.state, "DEQUEUED");
    assert.equal(dequeuedDirect?.dequeueReason, "Manually dequeued");

    const graphqlBeforeClosed = graphqlCalls;
    statusOverride = {
      number: 42,
      url: "https://github.com/acme/repo/pull/42",
      state: "CLOSED",
      baseRefName: "main",
      headRefOid: SHA_HEAD,
    };
    assert.equal((await adapter.getMergeStatus(42))?.state, "CLOSED");
    assert.equal(graphqlCalls, graphqlBeforeClosed);

    statusOverride = {
      number: 42,
      url: "https://github.com/acme/repo/pull/42",
      state: "OPEN",
      baseRefName: "main",
      headRefOid: SHA_HEAD,
    };
    assert.equal((await adapter.getMergeStatus(42))?.state, "OPEN");

    // Injected branchProtectionProbe with dedicated bot & omitted trustedCheckSources fails closed (all checks untrusted!)
    const botAdapter = createGhRemoteAdapter(
      {
        repoDir: "/tmp/repo",
        repoId: "acme/repo",
        hasDedicatedApprovalBot: true,
        branchProtectionProbe: {
          getBranchProtection: (): BranchProtectionQueryResult => ({
            status: "protected",
            policy: {
              requiredApprovals: 1,
              allowSquashMerge: true,
            },
          }),
        },
      },
      runner,
    );
    statusOverride = undefined;
    mergeBehavior = "merged";
    const botSnap = await botAdapter.getPullRequest(42);
    if (botSnap === undefined) {
      throw new Error("Expected PullRequestSnapshot for botAdapter PR #42");
    }
    assert.equal(botSnap.branchProtection?.hasDedicatedApprovalBot, true);
    assert.ok(botSnap.checks.length > 0);
    assert.ok(botSnap.checks.every((check) => check.trustedSource === false));

    // Injected branchProtectionProbe returning failure fails closed; PR without url/repoId skips probe
    const failingProbeAdapter = createGhRemoteAdapter(
      {
        repoDir: "/tmp/repo",
        repoId: "acme/repo",
        branchProtectionProbe: {
          getBranchProtection: (): BranchProtectionQueryResult => ({
            status: "command_failed",
            message: "branch protection probe unavailable",
          }),
        },
      },
      runner,
    );
    await assert.rejects(
      async () => await failingProbeAdapter.getPullRequest(42),
      /branch protection probe unavailable/,
    );

    statusOverride = {
      number: 42,
      headRefName: "feat/t-1",
      headRefOid: SHA_HEAD,
      baseRefName: "main",
      baseRefOid: SHA_BASE,
      state: "OPEN",
      mergeable: true,
      statusCheckRollup: [],
    };
    const noRepoBpSnap = await createGhRemoteAdapter(
      { repoDir: "/tmp/repo" },
      runner,
    ).getPullRequest(42);
    assert.equal(noRepoBpSnap?.branchProtection, undefined);
    statusOverride = undefined;

    // Empty trustedCheckSources also fails closed and causes landVerifiedPullRequest to reject with ci_untrusted_source
    const emptyTrustAdapter = createGhRemoteAdapter(
      {
        repoDir: "/tmp/repo",
        repoId: "acme/repo",
        trustedCheckSources: [],
        branchProtectionProbe: {
          getBranchProtection: (): BranchProtectionQueryResult => ({
            status: "unprotected",
            policy: {
              requiredApprovals: 0,
              allowSquashMerge: true,
            },
          }),
        },
      },
      runner,
    );
    const trustStateRoot = createTempDir("linear-gh-untrusted-");
    try {
      const { controlPlane } = seedPassingRunLedger({
        stateRoot: trustStateRoot,
        runId: "run-gh-untrusted",
        headSha: SHA_HEAD,
      });
      const untrustedBlocked = await landVerifiedPullRequest({
        controlPlane,
        expectedEpoch: 1,
        prNumber: 42,
        candidate: {
          runId: "run-gh-untrusted",
          ticketId: "T-1",
          round: 1,
          expectedHeadSha: SHA_HEAD,
          expectedBaseBranch: "main",
          expectedBaseRefOid: SHA_BASE,
        },
        ci: { mode: "required_checks", requiredChecks: ["ci/test"] },
        redLine: {
          policy: DEFAULT_RED_LINE_POLICY,
          changeset: [{ path: "src/app.ts", status: "modified" }],
        },
        remote: emptyTrustAdapter,
      });
      assert.equal(untrustedBlocked.status, "rejected");
      if (untrustedBlocked.status === "rejected") {
        assert.equal(untrustedBlocked.code, "ci_untrusted_source");
      }
    } finally {
      rmSync(trustStateRoot, { recursive: true, force: true });
    }
  });
});

describe("CLI live upgrades, LINEAR_MODE_STATE_DIR fix & subcommands (src/cli.ts & bin/linear-mode.ts)", () => {
  it("honors process.env.LINEAR_MODE_STATE_DIR in both runCli (without io.env) and real node bin/linear-mode.ts", async () => {
    const stateRoot = createTempDir("linear-env-dir-");
    const prevEnv = process.env.LINEAR_MODE_STATE_DIR;
    try {
      seedPassingRunLedger({
        stateRoot,
        runId: "run-env-fix",
        headSha: SHA_HEAD,
      });

      process.env.LINEAR_MODE_STATE_DIR = stateRoot;
      const cap = createCapturedIo();
      const res = await runCli(
        ["checkpoint", "--run-id", "run-env-fix", "--action", "inspect", "--json"],
        cap.io,
      );
      assert.equal(res.exitCode, 0);
      const parsed = parseJsonRecord(cap.getStdout());
      assert.equal(getStringField(parsed, "runId"), "run-env-fix");
      assert.equal(getNumberField(parsed, "leaseEpoch"), 1);

      // Real bin/linear-mode.ts subprocess honors LINEAR_MODE_STATE_DIR without --state-root
      const binOut = execFileSync(
        process.execPath,
        [
          BIN_PATH,
          "checkpoint",
          "--run-id",
          "run-env-fix",
          "--action",
          "inspect",
          "--json",
        ],
        {
          encoding: "utf8",
          env: { ...process.env, LINEAR_MODE_STATE_DIR: stateRoot },
        },
      );
      const binParsed = parseJsonRecord(binOut);
      assert.equal(getStringField(binParsed, "runId"), "run-env-fix");
      assert.equal(getNumberField(binParsed, "leaseEpoch"), 1);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.LINEAR_MODE_STATE_DIR;
      } else {
        process.env.LINEAR_MODE_STATE_DIR = prevEnv;
      }
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("wires live gh branch-protection and Herdr+patmat adapters as defaults in preflight when io.transport/io.githubRemote are omitted", async () => {
    const tempDir = createTempDir("linear-cli-preflight-live-");
    const gitRepo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const worktreeParent = join(tempDir, "worktrees");
      const skillsDir = join(tempDir, "skills");
      mkdirSync(worktreeParent, { recursive: true });
      for (const skill of [
        "grill-with-docs",
        "to-spec",
        "tdd",
        "ub-mode",
        "handoff",
        "pat-mat",
      ]) {
        const dir = join(skillsDir, skill);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "SKILL.md"),
          `---\nname: ${skill}\nversion: 1.0.0\n---\n`,
          "utf8",
        );
      }

      const configPath = join(tempDir, "config.json");
      saveConfigIdempotent(
        configPath,
        buildDefaultConfigFromClis([
          {
            cli: "codex",
            path: "/usr/bin/codex",
            vendor: "openai",
            defaultModel: "gpt-5.4",
          },
        ]),
      );

      let pingToken = "";
      let bpMode:
        | "unprotected"
        | "unprotected_no_squash"
        | "approvals"
        | "auth_error" = "unprotected";
      const fakeLiveRunner: LiveCommandRunner = (cmd, args, opts) => {
        if (cmd === "gh" && args[0] === "api") {
          const endpoint = args[1] ?? "";
          if (bpMode === "unprotected") {
            if (endpoint === "repos/acme/app") {
              return okCmd(JSON.stringify({ allow_squash_merge: true }));
            }
            return failCmd("gh: Branch not protected (HTTP 404)");
          }
          if (bpMode === "unprotected_no_squash") {
            if (endpoint === "repos/acme/app") {
              return okCmd(JSON.stringify({ allow_squash_merge: false }));
            }
            return failCmd("gh: Branch not protected (HTTP 404)");
          }
          if (bpMode === "approvals") {
            return okCmd(
              JSON.stringify({
                allow_squash_merge: true,
                required_pull_request_reviews: {
                  required_approving_review_count: 1,
                },
              }),
            );
          }
          return failCmd("gh: Bad credentials (HTTP 401)");
        }
        if (cmd === "herdr" && args[0] === "status") {
          return okCmd("running");
        }
        if (cmd === "patmat" && args[0] === "who") {
          return okCmd("[]");
        }
        if (cmd === "patmat" && args[0] === "spawn") {
          const fullNameIdx = args.indexOf("--full-name");
          const spawnedFullName =
            fullNameIdx >= 0 && args[fullNameIdx + 1] !== undefined
              ? args[fullNameIdx + 1]
              : "preflight-0-codex";
          return okCmd(
            JSON.stringify({
              full_name: spawnedFullName,
              pane_id: "w1:p1",
            }),
          );
        }
        if (cmd === "patmat" && args[0] === "ask") {
          const match = /PONG:[^\s]+/.exec(opts?.input ?? "");
          pingToken = match !== null ? match[0] : "";
          return okCmd("ask-1");
        }
        if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
          const untilStates = extractUntilFlagValues(args);
          const isAck = untilStates.includes("working");
          return okCmd(
            JSON.stringify({
              result: {
                agent: { agent_status: isAck ? "working" : "done" },
              },
            }),
          );
        }
        if (cmd === "herdr" && args[0] === "pane" && args[1] === "read") {
          return okCmd(`${pingToken}\n`);
        }
        if (cmd === "patmat" && args[0] === "dismiss") {
          return okCmd("dismissed");
        }
        return okCmd("");
      };

      // 1. Ready path with zero injected preflightDeps
      const readyCap = createCapturedIo({
        cwd: tempDir,
        env: { GH_TOKEN: "ghp_livepreflighttoken123456", HOME: tempDir },
        liveCommandRunner: fakeLiveRunner,
      });
      const readyRes = await runCli(
        [
          "preflight",
          "--repo-dir",
          gitRepo.workDir,
          "--repo-id",
          "acme/app",
          "--config",
          configPath,
          "--worktree-parent",
          worktreeParent,
          "--trusted-parent",
          worktreeParent,
          "--json",
        ],
        readyCap.io,
      );
      assert.equal(readyRes.exitCode, 0);
      const readyReport = parseJsonRecord(readyCap.getStdout());
      assert.equal(getStringField(readyReport, "status"), "ready");
      assert.equal(getBooleanField(readyReport, "canRunFullAuto"), true);

      // 1b. Unprotected branch with allow_squash_merge: false -> degraded (branch_protection_squash_disabled)
      bpMode = "unprotected_no_squash";
      const noSquashCap = createCapturedIo({
        cwd: tempDir,
        env: { GH_TOKEN: "ghp_livepreflighttoken123456", HOME: tempDir },
        liveCommandRunner: fakeLiveRunner,
      });
      const noSquashRes = await runCli(
        [
          "preflight",
          "--repo-dir",
          gitRepo.workDir,
          "--repo-id",
          "acme/app",
          "--config",
          configPath,
          "--worktree-parent",
          worktreeParent,
          "--trusted-parent",
          worktreeParent,
          "--json",
        ],
        noSquashCap.io,
      );
      assert.equal(noSquashRes.exitCode, 0);
      const noSquashReport = parseJsonRecord(noSquashCap.getStdout());
      assert.equal(getStringField(noSquashReport, "status"), "degraded");
      assert.equal(getBooleanField(noSquashReport, "canRunFullAuto"), false);
      assert.equal(getBooleanField(noSquashReport, "canRunCandidatePrOnly"), true);
      assert.ok(
        getRecordArrayField(noSquashReport, "findings").some(
          (f) => getStringField(f, "code") === "branch_protection_squash_disabled",
        ),
      );

      // 2. Protected branch requiring external approvals -> degraded (candidate-PR-only)
      bpMode = "approvals";
      const degCap = createCapturedIo({
        cwd: tempDir,
        env: { GH_TOKEN: "ghp_livepreflighttoken123456", HOME: tempDir },
        liveCommandRunner: fakeLiveRunner,
      });
      const degRes = await runCli(
        [
          "preflight",
          "--repo-dir",
          gitRepo.workDir,
          "--repo-id",
          "acme/app",
          "--config",
          configPath,
          "--worktree-parent",
          worktreeParent,
          "--trusted-parent",
          worktreeParent,
          "--json",
        ],
        degCap.io,
      );
      assert.equal(degRes.exitCode, 0);
      const degReport = parseJsonRecord(degCap.getStdout());
      assert.equal(getStringField(degReport, "status"), "degraded");
      assert.equal(getBooleanField(degReport, "canRunFullAuto"), false);
      assert.equal(getBooleanField(degReport, "canRunCandidatePrOnly"), true);
      assert.ok(
        getRecordArrayField(degReport, "findings").some(
          (f) =>
            getStringField(f, "code") ===
            "branch_protection_requires_external_approval",
        ),
      );

      // 3. Auth failure on gh api -> merged structured blocking finding -> blocked (exit 1)
      bpMode = "auth_error";
      const authCap = createCapturedIo({
        cwd: tempDir,
        env: { GH_TOKEN: "ghp_expiredtoken123456789", HOME: tempDir },
        liveCommandRunner: fakeLiveRunner,
      });
      const authRes = await runCli(
        [
          "preflight",
          "--repo-dir",
          gitRepo.workDir,
          "--repo-id",
          "acme/app",
          "--config",
          configPath,
          "--worktree-parent",
          worktreeParent,
          "--trusted-parent",
          worktreeParent,
          "--json",
        ],
        authCap.io,
      );
      assert.equal(authRes.exitCode, 1);
      const authReport = parseJsonRecord(authCap.getStdout());
      assert.equal(getStringField(authReport, "status"), "blocked");
      assert.ok(
        getRecordArrayField(authReport, "findings").some(
          (f) => getStringField(f, "code") === "missing_credential",
        ),
      );
    } finally {
      gitRepo.cleanup();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("discovers composed skills from standard user skill directories (~/.agents/skills, ~/.gemini/config/skills, ~/.claude/skills) and --skills-dir / LINEAR_MODE_SKILLS_DIRS", async () => {
    const tempDir = createTempDir("linear-cli-preflight-skills-");
    const gitRepo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const emptyCwd = join(tempDir, "repo-without-copied-skills");
      const worktreeParent = join(tempDir, "worktrees");
      const fakeHome = join(tempDir, "home");
      mkdirSync(emptyCwd, { recursive: true });
      mkdirSync(worktreeParent, { recursive: true });
      mkdirSync(fakeHome, { recursive: true });

      const configPath = join(tempDir, "config.json");
      saveConfigIdempotent(
        configPath,
        buildDefaultConfigFromClis([
          {
            cli: "codex",
            path: "/usr/bin/codex",
            vendor: "openai",
            defaultModel: "gpt-5.4",
          },
        ]),
      );

      const realGitRunner = createSpawnLiveRunner();
      let pingToken = "";
      const liveRunner: LiveCommandRunner = (cmd, args, opts) => {
        if (cmd === "git") {
          return realGitRunner(cmd, args, opts);
        }
        if (cmd === "gh" && args[0] === "api") {
          if (args[1] === "repos/acme/app") {
            return okCmd(JSON.stringify({ allow_squash_merge: true }));
          }
          return failCmd("gh: Branch not protected (HTTP 404)");
        }
        if (cmd === "herdr" && args[0] === "status") {
          return okCmd("running");
        }
        if (cmd === "patmat" && args[0] === "who") {
          return okCmd("[]");
        }
        if (cmd === "patmat" && args[0] === "spawn") {
          const fullNameIdx = args.indexOf("--full-name");
          const spawnedFullName =
            fullNameIdx >= 0 && args[fullNameIdx + 1] !== undefined
              ? args[fullNameIdx + 1]
              : "preflight-0-codex";
          return okCmd(
            JSON.stringify({ full_name: spawnedFullName, pane_id: "w1:p1" }),
          );
        }
        if (cmd === "patmat" && args[0] === "ask") {
          const match = /PONG:[^\s]+/.exec(opts?.input ?? "");
          pingToken = match !== null ? match[0] : "";
          return okCmd("ask-1");
        }
        if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
          const isAck = extractUntilFlagValues(args).includes("working");
          return okCmd(
            JSON.stringify({
              result: {
                agent: { agent_status: isAck ? "working" : "done" },
              },
            }),
          );
        }
        if (cmd === "herdr" && args[0] === "pane" && args[1] === "read") {
          return okCmd(`${pingToken}\n`);
        }
        if (cmd === "patmat" && args[0] === "dismiss") {
          return okCmd("dismissed");
        }
        return okCmd("");
      };

      const basePreflightArgs = [
        "preflight",
        "--repo-dir",
        gitRepo.workDir,
        "--repo-id",
        "acme/app",
        "--config",
        configPath,
        "--worktree-parent",
        worktreeParent,
        "--trusted-parent",
        worktreeParent,
        "--json",
      ];

      // 1. Empty cwd/skills + empty HOME -> 6 missing_skill blockers
      const missingCap = createCapturedIo({
        cwd: emptyCwd,
        env: { GH_TOKEN: "ghp_skilltest1234567890", HOME: fakeHome },
        liveCommandRunner: liveRunner,
      });
      const missingRes = await runCli(basePreflightArgs, missingCap.io);
      assert.equal(missingRes.exitCode, 1);
      const missingReport = parseJsonRecord(missingCap.getStdout());
      assert.equal(getStringField(missingReport, "status"), "blocked");
      assert.equal(
        getRecordArrayField(missingReport, "findings").filter(
          (f) => getStringField(f, "code") === "missing_skill",
        ).length,
        6,
      );

      // 2. Populating standard user dirs under HOME resolves all 6 upstream skills without repo copies
      writeSkillStub(join(fakeHome, ".agents", "skills"), "grill-with-docs", "1.1.0");
      writeSkillStub(join(fakeHome, ".agents", "skills"), "to-spec", "1.2.0");
      writeSkillStub(join(fakeHome, ".agents", "skills"), "tdd", "1.3.0");
      writeSkillStub(join(fakeHome, ".agents", "skills"), "pat-mat", "1.4.0");
      writeSkillStub(join(fakeHome, ".gemini", "config", "skills"), "ub-mode", "2.0.0");
      writeSkillStub(join(fakeHome, ".claude", "skills"), "handoff", "3.0.0");

      const homeCap = createCapturedIo({
        cwd: emptyCwd,
        env: { GH_TOKEN: "ghp_skilltest1234567890", HOME: fakeHome },
        liveCommandRunner: liveRunner,
      });
      const homeRes = await runCli(basePreflightArgs, homeCap.io);
      assert.equal(homeRes.exitCode, 0);
      const homeReport = parseJsonRecord(homeCap.getStdout());
      const homeSkills = getRecordArrayField(homeReport, "verifiedSkills");
      assert.equal(getStringField(homeReport, "status"), "ready");
      assert.equal(homeSkills.length, 6);
      assert.ok(
        homeSkills.some(
          (s) =>
            getStringField(s, "name") === "ub-mode" &&
            typeof s.path === "string" &&
            s.path.includes(".gemini"),
        ),
      );
      assert.ok(
        homeSkills.some(
          (s) =>
            getStringField(s, "name") === "handoff" &&
            typeof s.path === "string" &&
            s.path.includes(".claude"),
        ),
      );

      // 3. Explicit --skills-dir (repeated + CSV) overrides default dirs and works with empty HOME
      const customA = join(tempDir, "custom-a");
      const customB = join(tempDir, "custom-b");
      const customC = join(tempDir, "custom-c");
      const emptyHome = join(tempDir, "empty-home");
      mkdirSync(emptyHome, { recursive: true });
      writeSkillStub(customA, "grill-with-docs", "9.0.0");
      writeSkillStub(customA, "to-spec", "9.0.0");
      writeSkillStub(customB, "tdd", "9.0.0");
      writeSkillStub(customB, "ub-mode", "9.0.0");
      writeSkillStub(customC, "handoff", "9.0.0");
      writeSkillStub(customC, "pat-mat", "9.0.0");

      const flagCap = createCapturedIo({
        cwd: emptyCwd,
        env: { GH_TOKEN: "ghp_skilltest1234567890", HOME: emptyHome },
        liveCommandRunner: liveRunner,
      });
      const flagRes = await runCli(
        [
          ...basePreflightArgs,
          "--skills-dir",
          `${customA},${customB}`,
          "--skills-dir",
          customC,
        ],
        flagCap.io,
      );
      assert.equal(flagRes.exitCode, 0);
      const flagReport = parseJsonRecord(flagCap.getStdout());
      assert.equal(getStringField(flagReport, "status"), "ready");
      assert.ok(
        getRecordArrayField(flagReport, "verifiedSkills").every(
          (s) => getStringField(s, "version") === "9.0.0",
        ),
      );

      // 4. LINEAR_MODE_SKILLS_DIRS env + EACCES skip in earlier search dir falls through cleanly
      const restrictedDir = join(tempDir, "restricted-skills");
      writeSkillStub(restrictedDir, "tdd", "0.0.0");
      const restrictedSkillFile = join(restrictedDir, "tdd", "SKILL.md");
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        chmodSync(restrictedSkillFile, 0o000);
      }
      try {
        const envCap = createCapturedIo({
          cwd: emptyCwd,
          env: {
            GH_TOKEN: "ghp_skilltest1234567890",
            USERPROFILE: emptyHome,
            LINEAR_MODE_SKILLS_DIRS: `${restrictedDir},${customA},${customB},${customC}`,
          },
          liveCommandRunner: liveRunner,
        });
        const envRes = await runCli(basePreflightArgs, envCap.io);
        assert.equal(envRes.exitCode, 0);
        const envReport = parseJsonRecord(envCap.getStdout());
        assert.equal(getStringField(envReport, "status"), "ready");
        if (typeof process.getuid === "function" && process.getuid() !== 0) {
          const tddSkill = getRecordArrayField(envReport, "verifiedSkills").find(
            (s) => getStringField(s, "name") === "tdd",
          );
          if (tddSkill === undefined) {
            throw new Error("Expected verified tdd skill");
          }
          assert.equal(getStringField(tddSkill, "version"), "9.0.0");
        }
      } finally {
        chmodSync(restrictedSkillFile, 0o600);
      }

      // 5. Non-permission I/O error (SKILL.md is a directory -> EISDIR) is not swallowed
      const eisdirSkillsDir = join(tempDir, "eisdir-skills");
      mkdirSync(join(eisdirSkillsDir, "grill-with-docs", "SKILL.md"), {
        recursive: true,
      });
      const eisdirCap = createCapturedIo({
        cwd: emptyCwd,
        env: { GH_TOKEN: "ghp_skilltest1234567890", HOME: emptyHome },
        liveCommandRunner: liveRunner,
      });
      await assert.rejects(
        () =>
          runCli(
            [...basePreflightArgs, "--skills-dir", eisdirSkillsDir],
            eisdirCap.io,
          ),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          "code" in err &&
          err.code === "EISDIR",
      );
    } finally {
      gitRepo.cleanup();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supports merge-gate --execute with landVerifiedPullRequest via injected remote or default live gh adapter", async () => {
    const tempDir = createTempDir("linear-cli-mg-exec-");
    try {
      const stateRoot = join(tempDir, "state");
      seedPassingRunLedger({
        stateRoot,
        runId: "run-mg-exec",
        headSha: SHA_HEAD,
      });
      const payloadPath = join(tempDir, "mg.json");
      writeFileSync(
        payloadPath,
        JSON.stringify(buildValidMergeGatePayload("run-mg-exec", 42)),
        "utf8",
      );

      // 1. Default evaluation-only mode does NOT invoke githubRemote
      let remoteTouched = false;
      const evalGh = createFakeGh();
      const evalRemote: GitHubRemotePort = {
        ...evalGh.remote,
        getPullRequest: (prNumber) => {
          remoteTouched = true;
          return evalGh.remote.getPullRequest(prNumber);
        },
        mergePullRequest: (command) => {
          remoteTouched = true;
          return evalGh.remote.mergePullRequest(command);
        },
      };
      const evalCap = createCapturedIo({ githubRemote: evalRemote });
      const evalRes = await runCli(
        ["merge-gate", "--input", payloadPath, "--state-root", stateRoot],
        evalCap.io,
      );
      assert.equal(evalRes.exitCode, 0);
      assert.equal(remoteTouched, false);

      // 2. --execute via default createGhRemoteAdapter (driven by liveCommandRunner)
      let mergedFlag = false;
      const ghRunner: LiveCommandRunner = (cmd, args) => {
        if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
          return okCmd(
            JSON.stringify({
              number: 42,
              url: "https://github.com/acme/repo/pull/42",
              headRefName: "feat/t-1",
              headRefOid: SHA_HEAD,
              baseRefName: "main",
              baseRefOid: SHA_BASE,
              state: mergedFlag ? "MERGED" : "OPEN",
              mergeable: "MERGEABLE",
              mergeCommit: mergedFlag ? { oid: SHA_MERGED } : null,
              statusCheckRollup: [
                {
                  name: "ci/test",
                  conclusion: "SUCCESS",
                  app: { slug: "github-actions" },
                },
              ],
            }),
          );
        }
        if (cmd === "gh" && args[0] === "api") {
          if (args[1] === "graphql") {
            return okCmd(
              JSON.stringify({
                data: {
                  repository: {
                    pullRequest: {
                      mergeQueueEntry: null,
                    },
                  },
                },
              }),
            );
          }
          if (args[1] === "repos/acme/repo") {
            return okCmd(JSON.stringify({ allow_squash_merge: true }));
          }
          return failCmd("HTTP 404");
        }
        if (cmd === "gh" && args[0] === "pr" && args[1] === "merge") {
          mergedFlag = true;
          return okCmd("Merged\n");
        }
        return failCmd("unexpected");
      };

      // 2a. Fail-closed: omitting --trusted-check-sources AND payload.trustedCheckSources rejects with ci_untrusted_source
      const noTrustCap = createCapturedIo({
        cwd: tempDir,
        liveCommandRunner: ghRunner,
      });
      const noTrustRes = await runCli(
        [
          "merge-gate",
          "--input",
          payloadPath,
          "--state-root",
          stateRoot,
          "--repo-id",
          "acme/repo",
          "--execute",
          "--json",
        ],
        noTrustCap.io,
      );
      assert.equal(noTrustRes.exitCode, 1);
      const noTrustJson = parseJsonRecord(noTrustCap.getStdout());
      const noTrustLanding = getRecordField(noTrustJson, "landing");
      assert.equal(getStringField(noTrustLanding, "status"), "rejected");
      assert.equal(getStringField(noTrustLanding, "code"), "ci_untrusted_source");

      // 2b. Empty --trusted-check-sources fails closed with exitCode 1
      const emptyTrustFlagCap = createCapturedIo({
        cwd: tempDir,
        liveCommandRunner: ghRunner,
      });
      const emptyTrustFlagRes = await runCli(
        [
          "merge-gate",
          "--input",
          payloadPath,
          "--state-root",
          stateRoot,
          "--repo-id",
          "acme/repo",
          "--trusted-check-sources",
          " , ",
          "--execute",
        ],
        emptyTrustFlagCap.io,
      );
      assert.equal(emptyTrustFlagRes.exitCode, 1);
      assert.ok(emptyTrustFlagCap.getStderr().includes("--trusted-check-sources"));

      // 2c. Explicit --trusted-check-sources github-actions allows merge & reconciliation
      const execCap = createCapturedIo({
        cwd: tempDir,
        liveCommandRunner: ghRunner,
      });
      const execRes = await runCli(
        [
          "merge-gate",
          "--input",
          payloadPath,
          "--state-root",
          stateRoot,
          "--repo-id",
          "acme/repo",
          "--trusted-check-sources",
          "github-actions",
          "--execute",
          "--json",
        ],
        execCap.io,
      );
      assert.equal(execRes.exitCode, 0);
      const execJson = parseJsonRecord(execCap.getStdout());
      assert.equal(getStringField(execJson, "mode"), "execute");
      const execLanding = getRecordField(execJson, "landing");
      assert.equal(getStringField(execLanding, "status"), "merged");
      assert.equal(getStringField(execLanding, "intentOutcome"), "executed");
      assert.equal(getStringField(execLanding, "landedSha"), SHA_MERGED);

      // 2d. Payload trustedCheckSources also works cleanly without CLI flag
      seedPassingRunLedger({
        stateRoot,
        runId: "run-mg-payload-trust",
        headSha: SHA_HEAD,
      });
      const payloadTrustPath = join(tempDir, "mg-payload-trust.json");
      writeFileSync(
        payloadTrustPath,
        JSON.stringify({
          ...buildValidMergeGatePayload("run-mg-payload-trust", 42),
          trustedCheckSources: ["github-actions"],
        }),
        "utf8",
      );
      mergedFlag = false;
      const payloadTrustCap = createCapturedIo({
        cwd: tempDir,
        liveCommandRunner: ghRunner,
      });
      const payloadTrustRes = await runCli(
        [
          "merge-gate",
          "--input",
          payloadTrustPath,
          "--state-root",
          stateRoot,
          "--repo-id",
          "acme/repo",
          "--execute",
          "--json",
        ],
        payloadTrustCap.io,
      );
      assert.equal(payloadTrustRes.exitCode, 0);
      const payloadTrustJson = parseJsonRecord(payloadTrustCap.getStdout());
      assert.equal(
        getStringField(getRecordField(payloadTrustJson, "landing"), "status"),
        "merged",
      );
      assert.equal(
        getStringField(getRecordField(payloadTrustJson, "landing"), "landedSha"),
        SHA_MERGED,
      );

      // Text output on idempotent repeat (already committed intent -> reused -> reconcile merged)
      const repeatCap = createCapturedIo({
        cwd: tempDir,
        liveCommandRunner: ghRunner,
      });
      const repeatRes = await runCli(
        [
          "merge-gate",
          "--input",
          payloadPath,
          "--state-root",
          stateRoot,
          "--trusted-check-sources",
          "github-actions",
          "--execute",
        ],
        repeatCap.io,
      );
      assert.equal(repeatRes.exitCode, 0);
      assert.ok(repeatCap.getStdout().includes("EXECUTED & MERGED"));

      // 3. --execute queued -> reconciles queued -> exitCode 1
      seedPassingRunLedger({
        stateRoot,
        runId: "run-mg-queued",
        headSha: SHA_HEAD,
      });
      const queuedPath = join(tempDir, "mg-queued.json");
      writeFileSync(
        queuedPath,
        JSON.stringify(buildValidMergeGatePayload("run-mg-queued", 43)),
        "utf8",
      );
      const queuedGh = createFakeGh();
      queuedGh.createPr({
        title: "PR 43",
        body: "body",
        headBranch: "feat/t-1",
        headSha: SHA_HEAD,
        baseBranch: "main",
        baseSha: SHA_BASE,
      });
      const queuedRemote = queuedGh.asRemote({
        onMerge: () => ({ ok: true, state: "QUEUED" }),
        statusSequence: [
          {
            prNumber: 1,
            state: "QUEUED",
            baseBranch: "main",
            headSha: SHA_HEAD,
          },
        ],
      });
      const queuedRemoteMapped: GitHubRemotePort = {
        ...queuedRemote,
        getPullRequest: () => ({
          prNumber: 43,
          headBranch: "feat/t-1",
          headSha: SHA_HEAD,
          baseBranch: "main",
          baseRefOid: SHA_BASE,
          state: "OPEN",
          mergeable: true,
          checks: [{ name: "ci/test", conclusion: "success", trustedSource: true }],
        }),
        getMergeStatus: () => ({
          prNumber: 43,
          state: "QUEUED",
          baseBranch: "main",
          headSha: SHA_HEAD,
        }),
      };
      const queuedSleeps: number[] = [];
      const queuedCap = createCapturedIo({
        githubRemote: queuedRemoteMapped,
        sleep: async (ms) => {
          queuedSleeps.push(ms);
        },
      });
      const queuedRes = await runCli(
        [
          "merge-gate",
          "--input",
          queuedPath,
          "--state-root",
          stateRoot,
          "--execute",
          "--max-polls",
          "2",
          "--poll-interval-ms",
          "25",
        ],
        queuedCap.io,
      );
      assert.equal(queuedRes.exitCode, 1);
      assert.ok(queuedCap.getStdout().includes("Merge Gate EXECUTE queued:"));
      assert.deepEqual(queuedSleeps, [25]);

      // 3b. Invalid numeric flags (--max-polls / --poll-interval-ms) fail at CLI boundary before executing merge
      let mergeCalledOnBadFlag = false;
      const badFlagGh = createFakeGh();
      const badFlagRemote = badFlagGh.asRemote({
        onMerge: () => {
          mergeCalledOnBadFlag = true;
          return { ok: false, error: "must not run" };
        },
      });
      for (const badArgs of [
        ["--max-polls", "abc"],
        ["--max-polls", "0"],
        ["--poll-interval-ms", "-1"],
      ]) {
        const badFlagCap = createCapturedIo({ githubRemote: badFlagRemote });
        const badFlagRes = await runCli(
          [
            "merge-gate",
            "--input",
            queuedPath,
            "--state-root",
            stateRoot,
            "--execute",
            ...badArgs,
          ],
          badFlagCap.io,
        );
        assert.equal(badFlagRes.exitCode, 1);
        assert.match(badFlagCap.getStderr(), /Invalid --(?:max-polls|poll-interval-ms)/);
      }
      assert.equal(mergeCalledOnBadFlag, false);

      // 4. --execute on existing pending intent reconciles pr_not_found -> exitCode 1
      const missingRemote = createFakeGh().remote;
      const pendingRejCap = createCapturedIo({ githubRemote: missingRemote });
      const pendingRejRes = await runCli(
        [
          "merge-gate",
          "--input",
          queuedPath,
          "--state-root",
          stateRoot,
          "--execute",
        ],
        pendingRejCap.io,
      );
      assert.equal(pendingRejRes.exitCode, 1);
      assert.ok(
        pendingRejCap
          .getStdout()
          .includes("Merge Gate EXECUTE pr_not_found:"),
      );

      // 5. --execute rejected cleanly (fresh run, PR not found) -> skips merge, exitCode 1
      seedPassingRunLedger({
        stateRoot,
        runId: "run-mg-missing",
        headSha: SHA_HEAD,
      });
      const missingPath = join(tempDir, "mg-missing.json");
      writeFileSync(
        missingPath,
        JSON.stringify(buildValidMergeGatePayload("run-mg-missing", 44)),
        "utf8",
      );
      const rejCap = createCapturedIo({ githubRemote: missingRemote });
      const rejRes = await runCli(
        [
          "merge-gate",
          "--input",
          missingPath,
          "--state-root",
          stateRoot,
          "--execute",
        ],
        rejCap.io,
      );
      assert.equal(rejRes.exitCode, 1);
      assert.ok(rejCap.getStdout().includes("Merge Gate EXECUTE rejected (pr_not_found):"));

      // 6. --execute with active circuitBreakers rejects before landing
      seedPassingRunLedger({
        stateRoot,
        runId: "run-mg-exec-breaker",
        headSha: SHA_HEAD,
      });
      const breakerGh = createFakeGh();
      const breakerPr = breakerGh.createPr({
        title: "PR breaker",
        body: "body",
        headBranch: "feat/t-1",
        headSha: SHA_HEAD,
        baseBranch: "main",
        baseSha: SHA_BASE,
      });
      breakerGh.setCheckRuns(breakerPr.number, [
        { name: "ci/test", conclusion: "success", trustedSource: true },
      ]);
      const breakerExecPath = join(tempDir, "mg-exec-breaker.json");
      writeFileSync(
        breakerExecPath,
        JSON.stringify({
          ...buildValidMergeGatePayload("run-mg-exec-breaker", breakerPr.number),
          circuitBreakers: [{ active: true, scope: "run", reason: "halted" }],
        }),
        "utf8",
      );
      const breakerExecCap = createCapturedIo({ githubRemote: breakerGh.remote });
      const breakerExecRes = await runCli(
        [
          "merge-gate",
          "--input",
          breakerExecPath,
          "--state-root",
          stateRoot,
          "--execute",
          "--json",
        ],
        breakerExecCap.io,
      );
      assert.equal(breakerExecRes.exitCode, 1);
      assert.equal(
        getStringField(
          getRecordField(parseJsonRecord(breakerExecCap.getStdout()), "landing"),
          "code",
        ),
        "circuit_breaker_active",
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supports health --synthesize-handoff for soft and hard_takeover modes with redaction and boundary validation", async () => {
    const tempDir = createTempDir("linear-cli-handoff-");
    const gitRepo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const stateRoot = join(tempDir, "state");
      const { controlPlane } = seedPassingRunLedger({
        stateRoot,
        runId: "run-ho-1",
        headSha: SHA_HEAD,
      });

      // Record a pending intent to verify hard takeover captures inFlightIntents
      await assert.rejects(() =>
        controlPlane.lease(1, "coord-primary").executeExternalWrite({
          precondition: {
            kind: "merge_pr",
            ticketId: "T-1",
            prNumber: 9,
            matchHeadCommit: SHA_HEAD,
            baseBranch: "main",
            expectedBaseSha: SHA_BASE,
          },
          executeRemote: () => {
            throw new Error("simulated crash");
          },
        }),
      );

      // Dirty the temp git workspace
      writeFileSync(join(gitRepo.workDir, "untracked-note.txt"), "wip\n", "utf8");

      // 1. Soft handoff mode
      const softInputPath = join(tempDir, "soft-handoff.json");
      writeFileSync(
        softInputPath,
        JSON.stringify({
          mode: "soft",
          runId: "run-ho-1",
          role: "Implementer",
          ticketId: "T-1",
          fromTier: "primary",
          toTier: "secondary",
          reason: "Approaching context window with GH_TOKEN=ghp_supersecret123456",
          progressSummary: "Tests pass locally; ready for final cleanup",
          nextSteps: ["Run npm test", "Open PR"],
          artifactPointers: [
            { kind: "worktree", label: "impl-wt", ref: gitRepo.workDir },
          ],
          resumeTarget: {
            kind: "workspace",
            workspaceRef: gitRepo.workDir,
            branch: "main",
            headSha: null,
            hasUncommittedChanges: true,
          },
          createdAt: "2026-12-05T05:10:00.000Z",
        }),
        "utf8",
      );
      const softCap = createCapturedIo();
      const softRes = await runCli(
        ["health", "--input", softInputPath, "--synthesize-handoff"],
        softCap.io,
      );
      assert.equal(softRes.exitCode, 0);
      assert.ok(!softCap.getStdout().includes("ghp_supersecret123456"));
      const softPkg = parseJsonRecord(softCap.getStdout());
      assert.equal(getStringField(softPkg, "mode"), "soft");
      assert.equal(getBooleanField(softPkg, "pointerOnly"), true);
      assert.ok(getStringField(softPkg, "reason").includes("[REDACTED:"));
      const softResume = getRecordField(softPkg, "resumeTarget");
      assert.equal(getBooleanField(softResume, "hasUncommittedChanges"), true);

      // Soft handoff with checkpoint resumeTarget
      const softCkptPath = join(tempDir, "soft-ckpt.json");
      writeFileSync(
        softCkptPath,
        JSON.stringify({
          mode: "soft",
          runId: "run-ho-1",
          role: "Coordinator",
          fromTier: "primary",
          toTier: "secondary",
          reason: "Soft quota warning",
          progressSummary: "Dispatched T-1",
          nextSteps: ["Resume scheduling"],
          artifactPointers: [
            { kind: "checkpoint", label: "ckpt", ref: "state/checkpoint.json" },
          ],
          resumeTarget: {
            kind: "checkpoint",
            checkpointRef: "state/checkpoint.json",
            leaseEpoch: 2,
          },
        }),
        "utf8",
      );
      const softCkptCap = createCapturedIo();
      const softCkptRes = await runCli(
        ["health", "--input", softCkptPath, "--synthesize-handoff"],
        softCkptCap.io,
      );
      assert.equal(softCkptRes.exitCode, 0);

      // 2. Hard takeover handoff mode (default mode) with --state-root & --workspace-dir
      const hardInputPath = join(tempDir, "hard-handoff.json");
      writeFileSync(
        hardInputPath,
        JSON.stringify({
          runId: "run-ho-1",
          role: "Implementer",
          ticketId: "T-1",
          baseRef: "main",
          fromTier: "primary",
          toTier: "secondary",
          reason: "CLI quota exhausted with Bearer secret_abc1234567890",
          progressSummary: "Hard takeover after exhaustion",
          nextSteps: ["Reconcile pending merge intent"],
          artifactPointers: [
            { kind: "ledger", label: "ledger", ref: "state/ledger.json" },
          ],
          writerIsolation: {
            method: "pane_close_fallback",
            targetRef: "w1:p9",
            isolatedAt: "2026-12-05T05:11:00.000Z",
            workspaceDir: gitRepo.workDir,
          },
          createdAt: "2026-12-05T05:12:00.000Z",
        }),
        "utf8",
      );
      const hardCap = createCapturedIo();
      const hardRes = await runCli(
        [
          "health",
          "--input",
          hardInputPath,
          "--synthesize-handoff",
          "--state-root",
          stateRoot,
          "--workspace-dir",
          gitRepo.workDir,
        ],
        hardCap.io,
      );
      assert.equal(hardRes.exitCode, 0);
      assert.ok(!hardCap.getStdout().includes("secret_abc1234567890"));
      const hardPkg = parseJsonRecord(hardCap.getStdout());
      assert.equal(getStringField(hardPkg, "mode"), "hard_takeover");
      assert.equal(getBooleanField(hardPkg, "previousWriterIsolated"), true);
      const wsState = getRecordField(hardPkg, "workspaceState");
      assert.equal(getBooleanField(wsState, "hasUncommittedChanges"), true);
      assert.ok(
        getStringArrayField(wsState, "untrackedFiles").includes(
          "untracked-note.txt",
        ),
      );
      assert.equal(getRecordArrayField(hardPkg, "inFlightIntents").length, 1);

      // Minimal hard takeover payload (omits optional fromTier/toTier/nextSteps/artifactPointers, uses payload.workspaceDir)
      const minimalHardPath = join(tempDir, "hard-minimal.json");
      writeFileSync(
        minimalHardPath,
        JSON.stringify({
          runId: "run-ho-1",
          role: "Implementer",
          workspaceDir: gitRepo.workDir,
          reason: "Minimal hard takeover",
          writerIsolation: {
            method: "patmat_dismiss",
            targetRef: "impl-1",
            isolatedAt: "2026-12-05T05:13:00.000Z",
          },
        }),
        "utf8",
      );
      const minHardCap = createCapturedIo({
        env: { LINEAR_MODE_STATE_DIR: stateRoot },
      });
      const minHardRes = await runCli(
        ["health", "--input", minimalHardPath, "--synthesize-handoff"],
        minHardCap.io,
      );
      assert.equal(minHardRes.exitCode, 0);

      // 2b. worktree_isolation_fallback forwards isolatedWorkspaceDir and --resume-workspace-dir
      const freshResumeDir = join(tempDir, "fresh-resume-wt");
      gitRepo.createWorktree(freshResumeDir, "ticket/fresh-resume");
      const isolatedHardPath = join(tempDir, "hard-isolated.json");
      writeFileSync(
        isolatedHardPath,
        JSON.stringify({
          runId: "run-ho-1",
          role: "Implementer",
          ticketId: "T-1",
          workspaceDir: gitRepo.workDir,
          reason: "Worktree isolation fallback",
          writerIsolation: {
            method: "worktree_isolation_fallback",
            targetRef: "wt-isolated",
            isolatedAt: "2026-12-05T05:14:00.000Z",
            workspaceDir: freshResumeDir,
            isolatedWorkspaceDir: gitRepo.workDir,
          },
        }),
        "utf8",
      );
      const isoCap = createCapturedIo({
        env: { LINEAR_MODE_STATE_DIR: stateRoot },
      });
      const isoRes = await runCli(
        [
          "health",
          "--input",
          isolatedHardPath,
          "--synthesize-handoff",
          "--resume-workspace-dir",
          freshResumeDir,
        ],
        isoCap.io,
      );
      assert.equal(isoRes.exitCode, 0);
      const isoPkg = parseJsonRecord(isoCap.getStdout());
      const isoResume = getRecordField(isoPkg, "resumeTarget");
      assert.equal(getBooleanField(isoResume, "hasUncommittedChanges"), false);
      const isoWriter = getRecordField(isoPkg, "writerIsolation");
      assert.ok(typeof isoWriter.isolatedWorkspaceDir === "string");
      const isoPointers = getRecordArrayField(isoPkg, "artifactPointers");
      assert.ok(
        isoPointers.some((entry) => entry.label === "isolated_workspace_dir"),
      );

      // 3. Validation errors: bad mode, missing state/workspace, invalid resumeTarget kind, non-object
      for (const badDoc of [
        "not-an-object",
        { mode: "bogus" },
        { runId: "run-ho-1", role: "Implementer", reason: "x", writerIsolation: { method: "patmat_dismiss", targetRef: "p1", isolatedAt: "t" } },
        {
          mode: "soft",
          runId: "run-ho-1",
          role: "Implementer",
          fromTier: "primary",
          toTier: "secondary",
          reason: "x",
          progressSummary: "p",
          nextSteps: [],
          artifactPointers: [],
          resumeTarget: { kind: "unknown" },
        },
        {
          mode: "soft",
          runId: "run-ho-1",
          role: "Implementer",
          fromTier: "primary",
          toTier: "secondary",
          reason: "x",
          progressSummary: "p",
          nextSteps: [123],
          artifactPointers: [],
          resumeTarget: { kind: "workspace", workspaceRef: "/tmp" },
        },
      ]) {
        const badPath = join(tempDir, "bad-ho.json");
        writeFileSync(badPath, JSON.stringify(badDoc), "utf8");
        const badCap = createCapturedIo({ env: {} });
        const badRes = await runCli(
          ["health", "--input", badPath, "--synthesize-handoff"],
          badCap.io,
        );
        assert.equal(badRes.exitCode, 1);
        assert.ok(badCap.getStderr().includes("Failed to synthesize Handoff"));
      }
    } finally {
      gitRepo.cleanup();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supports audit-digest --build with redaction, impact sorting, optional atomic persistence, and strict schema validation", async () => {
    const tempDir = createTempDir("linear-cli-digest-build-");
    try {
      const stateRoot = join(tempDir, "state");
      const buildInputPath = join(tempDir, "digest-build-input.json");
      writeFileSync(
        buildInputPath,
        JSON.stringify({
          runId: "run-build-1",
          specId: "spec-build-1",
          specTitle: "Build CLI Audit Digest",
          generatedAt: "2026-12-05T05:15:00.000Z",
          integratedBaseSha: SHA_MERGED,
          specStatus: "open_awaiting_human",
          automatableFrontierExhausted: true,
          mergedPrs: [
            {
              ticketId: "T-1",
              title: "Add live CLI adapters",
              prNumber: 77,
              landedSha: SHA_MERGED,
              reviewVerdict: "PASS",
              verificationVerdict: "PASS",
            },
          ],
          closedInvestigations: [
            {
              ticketId: "INV-1",
              title: "Transport spike",
              verifiedArtifactIds: ["art-1"],
              summary: "Verified Herdr transport",
            },
          ],
          verdictSummaries: [
            {
              ticketId: "T-1",
              prNumber: 77,
              status: "merged",
              reviewSummary: "All seats PASS with GH_TOKEN=ghp_leakedsecret123456",
              verificationSummary: "Clean checkout PASS",
            },
          ],
          tradeoffs: [
            {
              ticketId: "T-1",
              topic: "Runner",
              decision: "Use spawnSync with bounded timeout",
              rationale: "Zero external dependencies",
            },
          ],
          residualRisks: [
            {
              ticketId: "T-1",
              severity: "low",
              summary: "Requires gh CLI",
              mitigation: "Checked in preflight",
            },
          ],
          evidenceIssues: [
            {
              ticketId: "T-1",
              evidenceRef: "pr-77",
              status: "stale",
              reason: "Refreshed",
            },
          ],
          circuitBreakers: [
            {
              scope: "cli_capability",
              code: "cli_blocked",
              reason: "Missing claude",
              cli: "claude",
            },
          ],
          humanQueue: [
            {
              itemId: "T-low",
              title: "Minor check",
              category: "inherent_human",
              reason: "DNS",
              blockingImpact: 1,
              blockedTicketIds: [],
              recoveryEntryPoint: "Run DNS update",
            },
            {
              itemId: "T-high",
              title: "Major blocker",
              category: "circuit_breaker",
              reason: "External approval",
              blockingImpact: 5,
              blockedTicketIds: ["T-2", "T-3"],
              recoveryEntryPoint: "Approve PR #78",
            },
          ],
          specAcceptance: {
            integratedBaseSha: SHA_MERGED,
            passed: true,
            verifiedCriteriaCount: 3,
            verifiedAt: "2026-12-05T05:14:00.000Z",
          },
          degradation: {
            degraded: true,
            transportMode: "host-native-subagent",
            host: "claude-code",
            effectiveLandingMode: "candidate_pr_only",
            autoMergeRefused: true,
            missingCapabilities: ["crossVendorBlindReview"],
            missingAutoMergePrerequisites: ["crossVendorBlindReview"],
            humanQueueRoutingReason: "No Herdr",
            candidatePrsRouted: [
              { ticketId: "T-2", prNumber: 78, headSha: SHA_HEAD },
            ],
            notes: ["Native fallback active"],
            markdown: "## Transport Mode & Degradation Summary",
          },
        }),
        "utf8",
      );

      // 1. Build + persist atomically with --state-root and --json
      const jsonCap = createCapturedIo();
      const jsonRes = await runCli(
        [
          "audit-digest",
          "--build",
          "--input",
          buildInputPath,
          "--state-root",
          stateRoot,
          "--json",
        ],
        jsonCap.io,
      );
      assert.equal(jsonRes.exitCode, 0);
      assert.ok(!jsonCap.getStdout().includes("ghp_leakedsecret123456"));
      const built = parseJsonRecord(jsonCap.getStdout());
      assert.equal(getNumberField(built, "schemaVersion"), 1);
      // Human Queue sorted by blockingImpact descending
      const humanQueue = getRecordArrayField(built, "humanQueue");
      assert.equal(
        humanQueue[0] !== undefined ? getStringField(humanQueue[0], "itemId") : "",
        "T-high",
      );
      assert.equal(
        humanQueue[1] !== undefined ? getStringField(humanQueue[1], "itemId") : "",
        "T-low",
      );

      const persistedPath = join(stateRoot, "runs", "run-build-1", "audit-digest.json");
      assert.equal(existsSync(persistedPath), true);

      // 2. Subsequent audit-digest load reads the atomically persisted digest cleanly
      const readBackCap = createCapturedIo();
      const readBackRes = await runCli(
        ["audit-digest", "--state-root", stateRoot, "--run-id", "run-build-1"],
        readBackCap.io,
      );
      assert.equal(readBackRes.exitCode, 0);
      assert.ok(readBackCap.getStdout().includes("# Audit Digest — spec-build-1"));
      assert.ok(readBackCap.getStdout().includes("PR #77"));

      // 3. Build Markdown without --state-root (does not write to disk)
      const mdCap = createCapturedIo({ env: {} });
      const mdRes = await runCli(
        ["audit-digest", "--build", "--input", buildInputPath],
        mdCap.io,
      );
      assert.equal(mdRes.exitCode, 0);
      assert.ok(mdCap.getStdout().includes("## Prioritized Human Queue"));

      // 3b. Unsafe runId fails cleanly when --state-root persistence is requested
      const unsafeRunIdPath = join(tempDir, "unsafe-runid-digest-in.json");
      writeFileSync(
        unsafeRunIdPath,
        JSON.stringify({
          runId: "../escape",
          specId: "s1",
          specTitle: "t",
          generatedAt: "2026-12-05T05:15:00.000Z",
          integratedBaseSha: SHA_BASE,
          specStatus: "closed_accepted",
          automatableFrontierExhausted: true,
          mergedPrs: [],
          verdictSummaries: [],
          tradeoffs: [],
          residualRisks: [],
          evidenceIssues: [],
          circuitBreakers: [],
          humanQueue: [],
        }),
        "utf8",
      );
      const unsafeCap = createCapturedIo();
      const unsafeRes = await runCli(
        [
          "audit-digest",
          "--build",
          "--input",
          unsafeRunIdPath,
          "--state-root",
          stateRoot,
        ],
        unsafeCap.io,
      );
      assert.equal(unsafeRes.exitCode, 1);
      assert.ok(unsafeCap.getStderr().includes("Failed to build Audit Digest"));

      // 4. Error paths: missing --input, unreadable file, schema errors
      const noInCap = createCapturedIo();
      assert.equal(
        (await runCli(["audit-digest", "--build"], noInCap.io)).exitCode,
        1,
      );
      assert.ok(noInCap.getStderr().includes("--build requires --input"));

      const missingCap = createCapturedIo();
      assert.equal(
        (
          await runCli(
            ["audit-digest", "--build", "--input", join(tempDir, "missing.json")],
            missingCap.io,
          )
        ).exitCode,
        1,
      );

      for (const badDoc of [
        { runId: "" },
        {
          runId: "r1",
          specId: "s1",
          specTitle: "t",
          generatedAt: "g",
          integratedBaseSha: SHA_BASE,
          specStatus: "invalid",
          automatableFrontierExhausted: true,
          mergedPrs: [],
          verdictSummaries: [],
          tradeoffs: [],
          residualRisks: [],
          evidenceIssues: [],
          circuitBreakers: [],
          humanQueue: [],
        },
        {
          runId: "r1",
          specId: "s1",
          specTitle: "t",
          generatedAt: "g",
          integratedBaseSha: SHA_BASE,
          specStatus: "closed_accepted",
          automatableFrontierExhausted: "not-bool",
          mergedPrs: [],
          verdictSummaries: [],
          tradeoffs: [],
          residualRisks: [],
          evidenceIssues: [],
          circuitBreakers: [],
          humanQueue: [],
        },
        {
          runId: "r1",
          specId: "s1",
          specTitle: "t",
          generatedAt: "g",
          integratedBaseSha: SHA_BASE,
          specStatus: "closed_accepted",
          automatableFrontierExhausted: true,
          mergedPrs: "not-array",
          verdictSummaries: [],
          tradeoffs: [],
          residualRisks: [],
          evidenceIssues: [],
          circuitBreakers: [],
          humanQueue: [],
        },
        {
          runId: "r1",
          specId: "s1",
          specTitle: "t",
          generatedAt: "g",
          integratedBaseSha: SHA_BASE,
          specStatus: "closed_accepted",
          automatableFrontierExhausted: true,
          mergedPrs: [
            {
              ticketId: "T-1",
              title: "x",
              prNumber: 0,
              landedSha: SHA_BASE,
              reviewVerdict: "PASS",
              verificationVerdict: "PASS",
            },
          ],
          verdictSummaries: [],
          tradeoffs: [],
          residualRisks: [],
          evidenceIssues: [],
          circuitBreakers: [],
          humanQueue: [],
        },
        {
          runId: "r1",
          specId: "s1",
          specTitle: "t",
          generatedAt: "g",
          integratedBaseSha: SHA_BASE,
          specStatus: "closed_accepted",
          automatableFrontierExhausted: true,
          mergedPrs: [],
          verdictSummaries: [],
          tradeoffs: [],
          residualRisks: [{ severity: "low", summary: "s", ticketId: "" }],
          evidenceIssues: [],
          circuitBreakers: [],
          humanQueue: [],
        },
        {
          runId: "r1",
          specId: "s1",
          specTitle: "t",
          generatedAt: "g",
          integratedBaseSha: SHA_BASE,
          specStatus: "closed_accepted",
          automatableFrontierExhausted: true,
          mergedPrs: [],
          verdictSummaries: [],
          tradeoffs: [],
          residualRisks: [],
          evidenceIssues: [],
          circuitBreakers: [],
          humanQueue: [
            {
              itemId: "q1",
              title: "t",
              category: "run_halted",
              reason: "r",
              blockingImpact: -1,
              blockedTicketIds: [],
              recoveryEntryPoint: "go",
            },
          ],
        },
        {
          runId: "r1",
          specId: "s1",
          specTitle: "t",
          generatedAt: "g",
          integratedBaseSha: SHA_BASE,
          specStatus: "closed_accepted",
          automatableFrontierExhausted: true,
          mergedPrs: [],
          verdictSummaries: [],
          tradeoffs: [],
          residualRisks: [],
          evidenceIssues: [],
          circuitBreakers: [],
          humanQueue: [],
          degradation: {
            degraded: true,
            transportMode: "host-native-subagent",
            host: "claude-code",
            effectiveLandingMode: "candidate_pr_only",
            autoMergeRefused: true,
            missingCapabilities: ["unknownCap"],
            missingAutoMergePrerequisites: [],
            humanQueueRoutingReason: "r",
            candidatePrsRouted: [],
            notes: [],
            markdown: "m",
          },
        },
      ]) {
        const badPath = join(tempDir, "bad-digest-in.json");
        writeFileSync(badPath, JSON.stringify(badDoc), "utf8");
        const badCap = createCapturedIo();
        const badRes = await runCli(
          ["audit-digest", "--build", "--input", badPath],
          badCap.io,
        );
        assert.equal(badRes.exitCode, 1);
        assert.ok(badCap.getStderr().includes("Failed to build Audit Digest"));
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("wires setup --hosts --repo-root host sync and retro --remote-pr-evidence / --fetch-remote-pr cleanly", async () => {
    const tempDir = createTempDir("linear-cli-setup-retro-");
    try {
      // Help text documents the new flags
      const helpText = formatCliHelp();
      assert.ok(helpText.includes("--hosts <csv>"));
      assert.ok(helpText.includes("--repo-root <dir>"));
      assert.ok(helpText.includes("--trusted-check-sources <csv>"));
      assert.ok(helpText.includes("--remote-pr-evidence <json>"));
      assert.ok(helpText.includes("--fetch-remote-pr"));

      // 1. setup --hosts + --repo-root forwards targetHosts & repoRoot into runSetupLinearMode via liveCommandRunner
      const repoRoot = join(tempDir, "host-sync-repo");
      mkdirSync(repoRoot, { recursive: true });
      const probeRunner: LiveCommandRunner = (cmd, args) => {
        if (cmd === "which" && (args[0] === "codex" || args[0] === "claude")) {
          return okCmd(`/usr/bin/${args[0]}\n`);
        }
        if ((cmd === "/usr/bin/codex" || cmd === "/usr/bin/claude") && args[0] === "--version") {
          return okCmd("1.0.0\n");
        }
        return failCmd("not found");
      };

      const setupJsonCap = createCapturedIo({ liveCommandRunner: probeRunner });
      const setupJsonRes = await runCli(
        [
          "setup",
          "--hosts",
          "claude-code,cursor",
          "--repo-root",
          repoRoot,
          "--json",
        ],
        setupJsonCap.io,
      );
      assert.equal(setupJsonRes.exitCode, 0);
      const setupOut = parseJsonRecord(setupJsonCap.getStdout());
      assert.equal(getBooleanField(setupOut, "ok"), true);
      const hostSync = getRecordField(setupOut, "hostSync");
      assert.deepEqual(getStringArrayField(hostSync, "hosts"), [
        "claude-code",
        "cursor",
      ]);
      assert.equal(getBooleanField(hostSync, "changed"), true);
      assert.ok(getRecordArrayField(hostSync, "files").length >= 2);

      // Text output on idempotent second run shows Host sync summary with changed: false
      const setupTextCap = createCapturedIo({ liveCommandRunner: probeRunner });
      const setupTextRes = await runCli(
        ["setup", "--hosts", "claude-code,cursor", "--repo-root", repoRoot],
        setupTextCap.io,
      );
      assert.equal(setupTextRes.exitCode, 0);
      assert.ok(setupTextCap.getStdout().includes("Host sync:"));
      assert.ok(setupTextCap.getStdout().includes("changed: false"));

      // Incomplete / invalid --hosts & --repo-root pairs are rejected explicitly
      for (const badSetupArgs of [
        ["setup", "--hosts", "claude-code"],
        ["setup", "--repo-root", repoRoot],
        ["setup", "--hosts", " , ", "--repo-root", repoRoot],
      ]) {
        const badCap = createCapturedIo({ liveCommandRunner: probeRunner });
        const badRes = await runCli(badSetupArgs, badCap.io);
        assert.equal(badRes.exitCode, 1);
        assert.ok(badCap.getStderr().includes("--hosts"));
      }

      // 2. retro --remote-pr-evidence & --fetch-remote-pr
      const stateRoot = join(tempDir, "retro-state");
      const digestInPath = join(tempDir, "retro-digest-in.json");
      writeFileSync(
        digestInPath,
        JSON.stringify({
          runId: "run-retro-remote",
          specId: "spec-retro-remote",
          specTitle: "Retro Remote PR Evidence",
          generatedAt: "2026-12-05T06:00:00.000Z",
          integratedBaseSha: SHA_MERGED,
          specStatus: "open_awaiting_human",
          automatableFrontierExhausted: true,
          mergedPrs: [
            {
              ticketId: "T-1",
              title: "Land PR 77",
              prNumber: 77,
              landedSha: SHA_MERGED,
              reviewVerdict: "PASS",
              verificationVerdict: "PASS",
            },
            {
              ticketId: "T-2",
              title: "Land PR 78",
              prNumber: 78,
              landedSha: SHA_HEAD,
              reviewVerdict: "PASS",
              verificationVerdict: "PASS",
            },
          ],
          verdictSummaries: [],
          tradeoffs: [],
          residualRisks: [],
          evidenceIssues: [],
          circuitBreakers: [],
          humanQueue: [],
        }),
        "utf8",
      );
      const buildCap = createCapturedIo();
      const buildRes = await runCli(
        [
          "audit-digest",
          "--build",
          "--input",
          digestInPath,
          "--state-root",
          stateRoot,
        ],
        buildCap.io,
      );
      assert.equal(buildRes.exitCode, 0);

      // 2a. --remote-pr-evidence JSON file (with secret redaction)
      const remoteEvPath = join(tempDir, "remote-evidence.json");
      writeFileSync(
        remoteEvPath,
        JSON.stringify([
          {
            prNumber: 77,
            ref: "pr#77/review-thread-1",
            summary: "Approved after fixing GH_TOKEN=ghp_retrosecret1234567890",
          },
          {
            ref: "issue#10/note",
            summary: "Follow-up tracked cleanly",
          },
        ]),
        "utf8",
      );
      const retroFileCap = createCapturedIo();
      const retroFileRes = await runCli(
        [
          "retro",
          "--state-root",
          stateRoot,
          "--run-id",
          "run-retro-remote",
          "--remote-pr-evidence",
          remoteEvPath,
          "--json",
        ],
        retroFileCap.io,
      );
      assert.equal(retroFileRes.exitCode, 0);
      assert.ok(!retroFileCap.getStdout().includes("ghp_retrosecret1234567890"));
      const retroFileJson = parseJsonRecord(retroFileCap.getStdout());
      const fileRemoteEntries = getRecordArrayField(
        retroFileJson,
        "remoteEvidence",
      );
      assert.equal(fileRemoteEntries.length, 2);
      assert.equal(
        fileRemoteEntries[0] !== undefined
          ? getNumberField(fileRemoteEntries[0], "prNumber")
          : 0,
        77,
      );
      assert.ok(
        fileRemoteEntries[0] !== undefined &&
          getStringField(fileRemoteEntries[0], "summary").includes("[REDACTED:"),
      );

      // 2b. --fetch-remote-pr fetches live PR status via createGhRemoteAdapter (and combines with file evidence)
      let failGhRetro = false;
      const retroGhRunner: LiveCommandRunner = (cmd, args) => {
        if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
          if (failGhRetro) {
            return failCmd("gh rate limited");
          }
          if (args[2] === "77") {
            return okCmd(
              JSON.stringify({
                number: 77,
                url: "https://github.com/acme/repo/pull/77",
                state: "MERGED",
                baseRefName: "main",
                headRefOid: SHA_HEAD,
                mergeCommit: { oid: SHA_MERGED },
              }),
            );
          }
          return failCmd("Could not resolve to a PullRequest with the number of 78.");
        }
        return failCmd("unexpected");
      };
      const retroFetchCap = createCapturedIo({
        cwd: tempDir,
        liveCommandRunner: retroGhRunner,
      });
      const retroFetchRes = await runCli(
        [
          "retro",
          "--state-root",
          stateRoot,
          "--run-id",
          "run-retro-remote",
          "--remote-pr-evidence",
          remoteEvPath,
          "--fetch-remote-pr",
          "--repo-id",
          "acme/repo",
          "--json",
        ],
        retroFetchCap.io,
      );
      assert.equal(retroFetchRes.exitCode, 0);
      const retroFetchJson = parseJsonRecord(retroFetchCap.getStdout());
      const combinedEntries = getRecordArrayField(
        retroFetchJson,
        "remoteEvidence",
      );
      assert.equal(combinedEntries.length, 4);
      assert.ok(
        combinedEntries.some(
          (entry) =>
            getStringField(entry, "ref") === `pr#77@${SHA_MERGED}` &&
            getStringField(entry, "summary").includes("state=MERGED"),
        ),
      );
      assert.ok(
        combinedEntries.some(
          (entry) =>
            getStringField(entry, "ref") === "pr#78" &&
            getStringField(entry, "summary").includes("not found"),
        ),
      );

      // 2c. --fetch-remote-pr via injected githubRemote (Markdown mode) and gh failure path
      const retroFakeGh = createFakeGh();
      const retroMdCap = createCapturedIo({
        githubRemote: {
          ...retroFakeGh.remote,
          getMergeStatus: (num) => ({
            prNumber: num,
            state: "OPEN",
            baseBranch: "main",
            headSha: SHA_HEAD,
          }),
        },
      });
      const retroMdRes = await runCli(
        [
          "retro",
          "--state-root",
          stateRoot,
          "--spec-id",
          "spec-retro-remote",
          "--fetch-remote-pr",
        ],
        retroMdCap.io,
      );
      assert.equal(retroMdRes.exitCode, 0);
      assert.ok(retroMdCap.getStdout().includes("## Remote Evidence Summary"));
      assert.ok(retroMdCap.getStdout().includes("PR #77"));

      failGhRetro = true;
      const retroFetchFailCap = createCapturedIo({
        cwd: tempDir,
        liveCommandRunner: retroGhRunner,
      });
      const retroFetchFailRes = await runCli(
        [
          "retro",
          "--state-root",
          stateRoot,
          "--run-id",
          "run-retro-remote",
          "--fetch-remote-pr",
          "--repo-id",
          "acme/repo",
        ],
        retroFetchFailCap.io,
      );
      assert.equal(retroFetchFailRes.exitCode, 1);
      assert.ok(
        retroFetchFailCap.getStderr().includes("Retro remote PR fetch failed"),
      );

      // 2d. Invalid --remote-pr-evidence inputs fail closed cleanly
      const missingEvCap = createCapturedIo();
      assert.equal(
        (
          await runCli(
            [
              "retro",
              "--state-root",
              stateRoot,
              "--run-id",
              "run-retro-remote",
              "--remote-pr-evidence",
              join(tempDir, "missing-ev.json"),
            ],
            missingEvCap.io,
          )
        ).exitCode,
        1,
      );
      for (const badEvidence of [
        { not: "array" },
        ["not-an-object"],
        [{ ref: "", summary: "ok" }],
        [{ ref: "pr#1", summary: "" }],
        [{ prNumber: 0, ref: "pr#1", summary: "ok" }],
      ]) {
        const badEvPath = join(tempDir, "bad-ev.json");
        writeFileSync(badEvPath, JSON.stringify(badEvidence), "utf8");
        const badEvCap = createCapturedIo();
        const badEvRes = await runCli(
          [
            "retro",
            "--state-root",
            stateRoot,
            "--run-id",
            "run-retro-remote",
            "--remote-pr-evidence",
            badEvPath,
          ],
          badEvCap.io,
        );
        assert.equal(badEvRes.exitCode, 1);
        assert.ok(
          badEvCap.getStderr().includes("Invalid remote PR evidence"),
        );
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Smoke harness helper stages & real bin/linear-mode.ts exercise (scripts/smoke-herdr-patmat.ts)", () => {
  it("parses smoke CLI flags, Herdr tab/pane JSON shapes, and runs createSpawnLiveRunner cleanly", () => {
    assert.deepEqual(parseSmokeArgs([]), {
      liveNotify: true,
      requireLiveHerdr: true,
      keepTempDir: false,
    });
    assert.deepEqual(
      parseSmokeArgs([
        "--output-dir",
        "/tmp/smoke-out",
        "--no-live-notify",
        "--allow-offline",
        "--keep-temp",
      ]),
      {
        outputDir: "/tmp/smoke-out",
        liveNotify: false,
        requireLiveHerdr: false,
        keepTempDir: true,
      },
    );
    assert.equal(
      parseSmokeArgs(["--allow-offline", "--require-live-herdr"]).requireLiveHerdr,
      true,
    );

    const execRunner = createSpawnLiveRunner();
    const okExec = execRunner(process.execPath, [
      "-e",
      "process.stdout.write('smoke-runner-ok')",
    ]);
    assert.equal(okExec.ok, true);
    assert.equal(okExec.stdout, "smoke-runner-ok");

    const badExec = execRunner(process.execPath, ["-e", "process.exit(2)"]);
    assert.equal(badExec.ok, false);
    assert.equal(badExec.exitCode, 2);
  });

  it("exercises all 5 real node bin/linear-mode.ts subcommands in runSmokeVerification and reports live vs controlled boundaries", async () => {
    const offlineRunner: LiveCommandRunner = () => ({
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: "offline",
      timedOut: false,
    });
    const report = await runSmokeVerification({
      runner: offlineRunner,
      requireLiveHerdr: false,
      liveNotify: false,
    });
    assert.equal(report.ok, true);
    assert.equal(report.cliExercise?.executed, true);
    assert.equal(report.cliExercise?.allPassed, true);
    assert.deepEqual(
      report.cliExercise?.results.map((r) => r.subcommand),
      ["checkpoint inspect", "health", "merge-gate", "audit-digest", "retro"],
    );
    assert.ok(report.cliExercise?.results.every((r) => r.ok));
    const cliStage = report.stages.find((s) => s.stage === "cli_subcommands");
    assert.equal(cliStage?.ok, true);

    const md = formatSmokeReportMarkdown(report);
    assert.ok(md.includes("## Real Live Actions Executed"));
    assert.ok(md.includes("node bin/linear-mode.ts"));
    assert.ok(md.includes("LINEAR_MODE_STATE_DIR"));
    assert.ok(md.includes("## Controlled Local Executors"));

    // Failing / invalid-JSON cliRunner surfaces cleanly in cli_subcommands stage
    let callIdx = 0;
    const brokenCliRunner: LiveCommandRunner = () => {
      callIdx += 1;
      if (callIdx === 1) {
        return { ok: false, exitCode: 1, stdout: "", stderr: "cli failed", timedOut: false };
      }
      if (callIdx === 2) {
        return { ok: true, exitCode: 0, stdout: "not-json", stderr: "", timedOut: false };
      }
      return { ok: true, exitCode: 0, stdout: "{}", stderr: "", timedOut: false };
    };
    const failedCliReport = await runSmokeVerification({
      runner: offlineRunner,
      cliRunner: brokenCliRunner,
      requireLiveHerdr: false,
      liveNotify: false,
    });
    assert.equal(failedCliReport.ok, false);
    assert.equal(failedCliReport.cliExercise?.allPassed, false);
    const failedCliStage = failedCliReport.stages.find(
      (s) => s.stage === "cli_subcommands",
    );
    assert.equal(failedCliStage?.ok, false);

    // Failing herdr tab create inside HERDR_ENV=1 covers tab-create failure branch cleanly
    const failedTabCreateReport = await runSmokeVerification({
      requireLiveHerdr: true,
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: (cmd, args) => {
        if (cmd === "herdr" && (args[0] === "--version" || args[0] === "status")) {
          return { ok: true, exitCode: 0, stdout: "herdr 1.0.0\n", stderr: "", timedOut: false };
        }
        if (cmd === "patmat" && args[0] === "who") {
          return { ok: true, exitCode: 0, stdout: "[]\n", stderr: "", timedOut: false };
        }
        return { ok: false, exitCode: 1, stdout: "", stderr: "tab create failed", timedOut: false };
      },
    });
    assert.equal(failedTabCreateReport.ok, false);
    assert.equal(failedTabCreateReport.herdrProbe.liveTabExercise?.tabClosed, false);

    // Format report without cliExercise covers fallback line cleanly
    const { cliExercise: _omitted, ...reportWithoutCli } = report;
    const fallbackMd = formatSmokeReportMarkdown(reportWithoutCli);
    assert.ok(fallbackMd.includes("not executed"));

    // parseSmokeArgs parses --live-patmat-cli cleanly
    assert.equal(
      parseSmokeArgs(["--live-patmat-cli", "codex"]).livePatmatCli,
      "codex",
    );

    // livePatmatCli path exercises real createHerdrTransportWithRunner spawn -> ask -> ACK -> reply -> dismiss
    let liveAskedToken = "";
    let liveTabHeadSha = "";
    const liveCliSmokeReport = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "codex",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: (cmd, args, opts) => {
        if (cmd === "herdr" && args[0] === "--version") return okCmd("herdr 0.9.5\n");
        if (cmd === "herdr" && args[0] === "status") return okCmd("running\n");
        if (cmd === "herdr" && args[0] === "tab" && args[1] === "create") {
          const cwdIdx = args.indexOf("--cwd");
          const tabCwd = cwdIdx >= 0 ? args[cwdIdx + 1] : undefined;
          if (tabCwd !== undefined) {
            liveTabHeadSha = execFileSync("git", ["rev-parse", "HEAD"], {
              cwd: tabCwd,
              encoding: "utf8",
            }).trim();
          }
          return okCmd(JSON.stringify({ result: { tab: { tab_id: "w1:tZ" }, root_pane: { pane_id: "w1:pZ" } } }));
        }
        if (cmd === "herdr" && args[0] === "tab" && (args[1] === "close" || args[1] === "list")) {
          return okCmd("[]\n");
        }
        if (cmd === "herdr" && args[0] === "pane" && args[1] === "run") return okCmd("");
        if (cmd === "herdr" && args[0] === "pane" && args[1] === "wait-output") return okCmd("");
        if (cmd === "herdr" && args[0] === "pane" && args[1] === "read") {
          return okCmd(`${liveTabHeadSha}\n${liveAskedToken}\n`);
        }
        if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") return okCmd("done");
        if (cmd === "patmat" && args[0] === "doctor") return okCmd("All set.\n");
        if (cmd === "patmat" && args[0] === "card") return okCmd("card ok\n");
        if (cmd === "patmat" && args[0] === "who") {
          return okCmd(
            JSON.stringify([
              {
                pane_id: "w1:pS",
                focused: true,
                tokens: {
                  short: "smoke-live-smoke-run-1",
                  name: "smoke-live-smoke-run-1",
                  role: "probe",
                  doing: "smoke-verify:smoke-run-1",
                },
              },
            ]),
          );
        }
        if (cmd === "patmat" && args[0] === "spawn") return okCmd("spawned smoke-live-smoke-run-1");
        if (cmd === "patmat" && args[0] === "ask") {
          const match = /PONG:[^\s"']+/.exec(opts?.input ?? "");
          liveAskedToken = match !== null ? match[0] : "";
          return okCmd("ask-1");
        }
        if (cmd === "patmat" && args[0] === "dismiss") return okCmd("dismissed");
        return failCmd(`unexpected ${cmd} ${args.join(" ")}`);
      },
    });
    assert.equal(liveCliSmokeReport.ok, true);
    assert.equal(liveCliSmokeReport.patmatProbe.doctorOk, true);
    assert.equal(liveCliSmokeReport.patmatProbe.liveTransportExercise?.mode, "live_cli");
    assert.equal(liveCliSmokeReport.patmatProbe.liveTransportExercise?.replyVerified, true);
    assert.equal(liveCliSmokeReport.patmatProbe.liveTransportExercise?.dismissed, true);

    // livePatmatCli spawn failure & ask failure paths fail closed cleanly without hanging
    const liveCliSpawnFail = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "codex",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: (cmd, args) => {
        if (cmd === "herdr" && (args[0] === "--version" || args[0] === "status")) return okCmd("ok");
        if (cmd === "patmat" && (args[0] === "who" || args[0] === "doctor" || args[0] === "card")) return okCmd("[]");
        return failCmd("spawn denied");
      },
    });
    assert.equal(liveCliSpawnFail.ok, false);
    assert.equal(liveCliSpawnFail.patmatProbe.liveTransportExercise?.spawned, false);

    const liveCliAskFail = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "codex",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: (cmd, args) => {
        if (cmd === "herdr" && (args[0] === "--version" || args[0] === "status")) return okCmd("ok");
        if (cmd === "patmat" && args[0] === "spawn") return okCmd(JSON.stringify({ full_name: "p", pane_id: "w1:p1" }));
        if (cmd === "patmat" && args[0] === "ask") return failCmd("ask refused");
        if (cmd === "patmat" && (args[0] === "who" || args[0] === "doctor" || args[0] === "card" || args[0] === "dismiss")) return okCmd("[]");
        return failCmd("tab err");
      },
    });
    assert.equal(liveCliAskFail.ok, false);
    assert.equal(liveCliAskFail.patmatProbe.liveTransportExercise?.askSent, false);
    assert.equal(liveCliAskFail.patmatProbe.liveTransportExercise?.dismissed, true);
  });

  it("rejects invalid numeric flags on preflight/checkpoint and invalid workspace fields on health CLI", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "linear-mode-cli-bounds-"));
    try {
      const cfgPath = join(tempDir, "config.json");
      const cfg = buildDefaultConfigFromClis([
        { cli: "codex", path: "/usr/bin/codex", vendor: "openai", defaultModel: "gpt-5.4" },
      ]);
      saveConfigIdempotent(cfgPath, cfg);
      const wtDir = join(tempDir, "wt");
      mkdirSync(wtDir, { recursive: true });

      const badAckCap = createCapturedIo();
      const badAckRes = await runCli(
        [
          "preflight",
          "--repo-id",
          "acme/app",
          "--config",
          cfgPath,
          "--worktree-parent",
          wtDir,
          "--trusted-parent",
          wtDir,
          "--ack-timeout-ms",
          "abc",
        ],
        badAckCap.io,
      );
      assert.equal(badAckRes.exitCode, 1);
      assert.match(badAckCap.getStderr(), /Invalid --ack-timeout-ms/);

      const badReplyCap = createCapturedIo();
      const badReplyRes = await runCli(
        [
          "preflight",
          "--repo-id",
          "acme/app",
          "--config",
          cfgPath,
          "--worktree-parent",
          wtDir,
          "--trusted-parent",
          wtDir,
          "--reply-timeout-ms",
          "0",
        ],
        badReplyCap.io,
      );
      assert.equal(badReplyRes.exitCode, 1);
      assert.match(badReplyCap.getStderr(), /Invalid --reply-timeout-ms/);

      const stateRoot = join(tempDir, "state");
      mkdirSync(stateRoot, { recursive: true });
      const paths = resolveRunStatePaths({ runId: "run-ep-1", stateRoot });
      ensureRunStateDirs(paths);
      openRunControlPlane({ runId: "run-ep-1", stateRoot }).lifecycle.init({
        holderId: "c1",
        tier: "primary",
      });
      const badEpochCap = createCapturedIo();
      const badEpochRes = await runCli(
        [
          "checkpoint",
          "--state-root",
          stateRoot,
          "--run-id",
          "run-ep-1",
          "--action",
          "bump-epoch",
          "--holder",
          "c2",
          "--expected-epoch",
          "not-a-number",
        ],
        badEpochCap.io,
      );
      assert.equal(badEpochRes.exitCode, 1);
      assert.match(badEpochCap.getStderr(), /Invalid --expected-epoch/);

      // Invalid non-boolean hasUncommittedChanges and whitespace-only --resume-workspace-dir on health CLI
      const badBoolPath = join(tempDir, "bad-bool.json");
      writeFileSync(
        badBoolPath,
        JSON.stringify({
          mode: "soft",
          runId: "run-ep-1",
          role: "Implementer",
          fromTier: "primary",
          toTier: "secondary",
          reason: "soft",
          progressSummary: "p",
          nextSteps: ["n"],
          artifactPointers: [],
          resumeTarget: {
            kind: "workspace",
            workspaceRef: wtDir,
            hasUncommittedChanges: "yes",
          },
        }),
        "utf8",
      );
      const badBoolCap = createCapturedIo();
      const badBoolRes = await runCli(
        ["health", "--input", badBoolPath, "--synthesize-handoff"],
        badBoolCap.io,
      );
      assert.equal(badBoolRes.exitCode, 1);
      assert.match(badBoolCap.getStderr(), /hasUncommittedChanges must be a boolean/);

      const emptyResumePath = join(tempDir, "empty-resume.json");
      writeFileSync(
        emptyResumePath,
        JSON.stringify({
          runId: "run-ep-1",
          role: "Implementer",
          workspaceDir: wtDir,
          reason: "hard",
          writerIsolation: {
            method: "patmat_dismiss",
            targetRef: "p1",
            isolatedAt: "2026-12-05T00:00:00Z",
          },
        }),
        "utf8",
      );
      const emptyResumeCap = createCapturedIo({
        env: { LINEAR_MODE_STATE_DIR: stateRoot },
      });
      const emptyResumeRes = await runCli(
        [
          "health",
          "--input",
          emptyResumePath,
          "--synthesize-handoff",
          "--resume-workspace-dir",
          "   ",
        ],
        emptyResumeCap.io,
      );
      assert.equal(emptyResumeRes.exitCode, 1);
      assert.match(emptyResumeCap.getStderr(), /Invalid --resume-workspace-dir/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("lands and reconciles live adapter merge result cleanly through landVerifiedPullRequest", async () => {
    let mergeSubmitted = false;
    let statusPoll = 0;
    const runner: LiveCommandRunner = (cmd, args) => {
      if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
        assertValidGhPrViewJsonArgs(args);
        if (!mergeSubmitted) {
          return okCmd(
            JSON.stringify({
              number: 99,
              url: "https://github.com/acme/repo/pull/99",
              headRefName: "feat/t-1",
              headRefOid: SHA_HEAD,
              baseRefName: "main",
              baseRefOid: SHA_BASE,
              state: "OPEN",
              mergeable: "MERGEABLE",
              statusCheckRollup: [
                {
                  name: "ci/test",
                  conclusion: "SUCCESS",
                  app: { slug: "github-actions" },
                },
              ],
            }),
          );
        }
        statusPoll += 1;
        if (statusPoll === 1) {
          return okCmd(
            JSON.stringify({
              number: 99,
              url: "https://github.com/acme/repo/pull/99",
              state: "OPEN",
              baseRefName: "main",
              headRefOid: SHA_HEAD,
            }),
          );
        }
        return okCmd(
          JSON.stringify({
            number: 99,
            url: "https://github.com/acme/repo/pull/99",
            state: "MERGED",
            baseRefName: "main",
            headRefOid: SHA_HEAD,
            mergeCommit: { oid: SHA_MERGED },
          }),
        );
      }
      if (cmd === "gh" && args[0] === "pr" && args[1] === "merge") {
        mergeSubmitted = true;
        return okCmd("Pull request #99 has been added to the merge queue\n");
      }
      if (cmd === "gh" && args[0] === "api") {
        if (args[1] === "graphql") {
          return okCmd(
            JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    mergeQueueEntry: mergeSubmitted
                      ? { state: "QUEUED", position: 1 }
                      : null,
                  },
                },
              },
            }),
          );
        }
        if (args[1] === "repos/acme/repo") {
          return okCmd(JSON.stringify({ allow_squash_merge: true }));
        }
        return failCmd("HTTP 404");
      }
      return failCmd(`unexpected ${cmd} ${args.join(" ")}`);
    };
    const stateRoot = createTempDir("linear-gh-land-");
    try {
      const { controlPlane } = seedPassingRunLedger({
        stateRoot,
        runId: "run-rec-1",
        headSha: SHA_HEAD,
      });
      const remote = createGhRemoteAdapter(
        { repoDir: "/tmp/repo", trustedCheckSources: ["github-actions"] },
        runner,
      );
      const landed = await landVerifiedPullRequest({
        controlPlane,
        expectedEpoch: 1,
        prNumber: 99,
        candidate: {
          runId: "run-rec-1",
          ticketId: "T-1",
          round: 1,
          expectedHeadSha: SHA_HEAD,
          expectedBaseBranch: "main",
          expectedBaseRefOid: SHA_BASE,
        },
        ci: { mode: "required_checks", requiredChecks: ["ci/test"] },
        redLine: {
          policy: DEFAULT_RED_LINE_POLICY,
          changeset: [{ path: "src/app.ts", status: "modified" }],
        },
        remote,
        maxPolls: 3,
      });
      assert.equal(landed.status, "merged");
      if (landed.status === "merged") {
        assert.equal(landed.landedSha, SHA_MERGED);
        assert.equal(landed.intentOutcome, "reconciled");
        assert.equal(landed.polls, 2);
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("createGhRemoteAdapter implements createPullRequest, updatePullRequestHead, commentPullRequest, closePullRequest, and maintains parity with createFakeGh().remote", async () => {
    interface SimPr {
      readonly number: number;
      title: string;
      body: string;
      headBranch: string;
      headSha: string;
      baseBranch: string;
      baseSha: string;
      state: "OPEN" | "QUEUED" | "MERGED" | "CLOSED";
      mergeable: boolean;
      mergeCommitSha?: string;
      comments: string[];
    }
    const simPrs = new Map<number, SimPr>();
    let nextSimPr = 1;
    let simMode:
      | "normal"
      | "create_fail"
      | "create_bad_out"
      | "create_json_out"
      | "edit_fail"
      | "view_mismatch"
      | "view_bad_json"
      | "comment_fail"
      | "close_fail" = "normal";
    const recordedCalls: {
      readonly args: readonly string[];
      readonly input?: string;
    }[] = [];

    const simRunner: LiveCommandRunner = (cmd, args, opts) => {
      assert.equal(cmd, "gh");
      recordedCalls.push({
        args: [...args],
        ...(opts?.input !== undefined ? { input: opts.input } : {}),
      });
      if (args[0] === "pr" && args[1] === "create") {
        if (simMode === "create_fail") {
          return failCmd("ghp_create_secret_1234567890abcd forbidden");
        }
        if (simMode === "create_bad_out") {
          return okCmd("created without url");
        }
        const num = nextSimPr++;
        const title = args[args.indexOf("--title") + 1] ?? "";
        const headBranch = args[args.indexOf("--head") + 1] ?? "";
        const baseBranch = args[args.indexOf("--base") + 1] ?? "";
        const body = opts?.input ?? "";
        const url = `https://github.com/acme/repo/pull/${num}`;
        simPrs.set(num, {
          number: num,
          title,
          body,
          headBranch,
          headSha: SHA_HEAD,
          baseBranch,
          baseSha: SHA_BASE,
          state: "OPEN",
          mergeable: true,
          comments: [],
        });
        if (simMode === "create_json_out") {
          return okCmd(JSON.stringify({ number: num, url }));
        }
        return okCmd(`${url}\n`);
      }
      if (args[0] === "pr" && args[1] === "edit") {
        if (simMode === "edit_fail") {
          return failCmd("edit rejected");
        }
        const prNum = Number(args[2]);
        const pr = simPrs.get(prNum);
        if (!pr) {
          return failCmd("not found");
        }
        const titleIdx = args.indexOf("--title");
        if (titleIdx >= 0 && args[titleIdx + 1] !== undefined) {
          pr.title = args[titleIdx + 1] ?? pr.title;
        }
        const baseIdx = args.indexOf("--base");
        if (baseIdx >= 0 && args[baseIdx + 1] !== undefined) {
          pr.baseBranch = args[baseIdx + 1] ?? pr.baseBranch;
        }
        if (args.includes("--body-file") && opts?.input !== undefined) {
          pr.body = opts.input;
        }
        return okCmd("edited\n");
      }
      if (args[0] === "pr" && args[1] === "view") {
        const prNum = Number(args[2]);
        const pr = simPrs.get(prNum);
        if (!pr) {
          return failCmd("Could not resolve to a PullRequest");
        }
        if (simMode === "view_bad_json") {
          return okCmd("{bad");
        }
        if (simMode === "view_mismatch") {
          return okCmd(
            JSON.stringify({
              headRefName: pr.headBranch,
              headRefOid: "0000000000000000000000000000000000000000",
            }),
          );
        }
        return okCmd(
          JSON.stringify({
            number: pr.number,
            url: `https://github.com/acme/repo/pull/${pr.number}`,
            headRefName: pr.headBranch,
            headRefOid: pr.headSha,
            baseRefName: pr.baseBranch,
            baseRefOid: pr.baseSha,
            state: pr.state,
            mergeable: pr.mergeable ? "MERGEABLE" : "CONFLICTING",
            mergeCommit:
              pr.mergeCommitSha !== undefined ? { oid: pr.mergeCommitSha } : null,
            statusCheckRollup: [
              {
                name: "ci/test",
                conclusion: "SUCCESS",
                app: { slug: "github-actions" },
              },
            ],
          }),
        );
      }
      if (args[0] === "pr" && args[1] === "comment") {
        if (simMode === "comment_fail") {
          return failCmd("comment denied");
        }
        const prNum = Number(args[2]);
        const pr = simPrs.get(prNum);
        if (!pr) {
          return failCmd("not found");
        }
        pr.comments.push(opts?.input ?? "");
        return okCmd("commented\n");
      }
      if (args[0] === "pr" && args[1] === "close") {
        if (simMode === "close_fail") {
          return failCmd("close denied");
        }
        const prNum = Number(args[2]);
        const pr = simPrs.get(prNum);
        if (!pr) {
          return failCmd("not found");
        }
        const commentIdx = args.indexOf("--comment");
        if (commentIdx >= 0 && args[commentIdx + 1] !== undefined) {
          pr.comments.push(args[commentIdx + 1] ?? "");
        }
        pr.state = "CLOSED";
        return okCmd("closed\n");
      }
      if (args[0] === "pr" && args[1] === "merge") {
        const prNum = Number(args[2]);
        const pr = simPrs.get(prNum);
        if (!pr) {
          return failCmd("not found");
        }
        pr.state = "MERGED";
        pr.mergeCommitSha = SHA_MERGED;
        return okCmd("merged\n");
      }
      if (args[0] === "api" && args[1] === "graphql") {
        return okCmd(
          JSON.stringify({
            data: { repository: { pullRequest: { mergeQueueEntry: null } } },
          }),
        );
      }
      if (args[0] === "api" && args[1] === "repos/acme/repo/branches/main/protection") {
        return okCmd(
          JSON.stringify({
            allow_squash_merge: true,
            required_pull_request_reviews: { required_approving_review_count: 1 },
          }),
        );
      }
      return failCmd(`unexpected ${args.join(" ")}`);
    };

    const liveAdapter = createGhRemoteAdapter(
      {
        repoDir: "/tmp/repo",
        repoId: "acme/repo",
        trustedCheckSources: ["github-actions"],
        hasDedicatedApprovalBot: true,
      },
      simRunner,
    );
    const fakeGh = createFakeGh({
      defaultChecks: [
        {
          name: "ci/test",
          conclusion: "success",
          source: "github-actions",
        },
      ],
      trustedCheckSources: ["github-actions"],
      hasDedicatedApprovalBot: true,
    });
    fakeGh.setBranchProtection("main", {
      requiredApprovals: 1,
      allowSquashMerge: true,
      requireMergeQueue: false,
      requiredChecks: [],
    });

    // 1. Parity across createPullRequest -> getPullRequest -> commentPullRequest -> updatePullRequestHead -> mergePullRequest -> closePullRequest
    const createInput = {
      ticketId: "T-17",
      title: "feat: unify gh remote",
      body: "Summary",
      headBranch: "feat/t-17",
      headSha: SHA_HEAD,
      baseBranch: "main",
      baseSha: SHA_BASE,
      idempotencyKey: "idem-17",
    };
    const liveCreated = await liveAdapter.createPullRequest(createInput);
    const fakeCreated = await fakeGh.remote.createPullRequest(createInput);
    assert.equal(liveCreated.prNumber, 1);
    assert.equal(fakeCreated.prNumber, 1);
    assert.equal(liveCreated.headSha, fakeCreated.headSha);
    assert.ok(simPrs.get(1)?.body.includes("<!-- idempotency-key:idem-17 -->"));
    assert.ok(fakeGh.viewPr(1)?.body.includes("<!-- idempotency-key:idem-17 -->"));

    const liveSnap = await liveAdapter.getPullRequest(1);
    const fakeSnap = await fakeGh.remote.getPullRequest(1);
    assert.deepEqual(liveSnap, fakeSnap);
    assert.equal(liveSnap?.branchProtection?.hasDedicatedApprovalBot, true);

    await liveAdapter.commentPullRequest(1, "Round 1 verdict");
    await fakeGh.remote.commentPullRequest(1, "Round 1 verdict");
    assert.deepEqual(simPrs.get(1)?.comments, ["Round 1 verdict"]);
    assert.deepEqual(fakeGh.viewPr(1)?.comments, ["Round 1 verdict"]);

    // Verify updatePullRequestHead with title/body/baseBranch + head SHA verification
    const sha2 = "4444444444444444444444444444444444444444";
    const simPr1 = simPrs.get(1);
    if (simPr1) {
      simPr1.headSha = sha2;
    }
    await liveAdapter.updatePullRequestHead({
      prNumber: 1,
      headBranch: "feat/t-17",
      headSha: sha2,
      title: "feat: updated title",
      body: "Updated body",
      baseBranch: "main",
    });
    await fakeGh.remote.updatePullRequestHead({
      prNumber: 1,
      headBranch: "feat/t-17",
      headSha: sha2,
      title: "feat: updated title",
      body: "Updated body",
      baseBranch: "main",
    });
    assert.equal(simPrs.get(1)?.title, "feat: updated title");
    assert.equal(fakeGh.viewPr(1)?.title, "feat: updated title");
    assert.equal(simPrs.get(1)?.body, "Updated body");
    assert.equal(fakeGh.viewPr(1)?.body, "Updated body");

    // Verify mergePullRequest bypasses requiredApprovals=1 when hasDedicatedApprovalBot=true
    const liveMerged = await liveAdapter.mergePullRequest({
      prNumber: 1,
      method: "squash",
      matchHeadCommit: sha2,
      idempotencyKey: "merge-17",
    });
    const fakeMerged = await fakeGh.remote.mergePullRequest({
      prNumber: 1,
      method: "squash",
      matchHeadCommit: sha2,
      idempotencyKey: "merge-17",
    });
    assert.equal(liveMerged.ok, true);
    assert.equal(fakeMerged.ok, true);
    if (liveMerged.ok && fakeMerged.ok) {
      assert.equal(liveMerged.state, "MERGED");
      assert.equal(fakeMerged.state, "MERGED");
    }

    // 2. createPullRequest JSON output & duplicate idempotency-key preservation
    simMode = "create_json_out";
    const jsonCreated = await liveAdapter.createPullRequest({
      ...createInput,
      body: "Body\n\n<!-- idempotency-key:idem-17 -->",
    });
    assert.equal(jsonCreated.prNumber, 2);
    const pr2Body = simPrs.get(2)?.body ?? "";
    assert.equal(
      pr2Body.indexOf("<!-- idempotency-key:idem-17 -->"),
      pr2Body.lastIndexOf("<!-- idempotency-key:idem-17 -->"),
    );

    // 3. closePullRequest with --comment and --delete-branch
    simMode = "normal";
    await liveAdapter.closePullRequest({
      prNumber: 2,
      comment: "Closing superseded PR",
      deleteBranch: true,
    });
    await fakeGh.remote.createPullRequest(createInput);
    await fakeGh.remote.closePullRequest({
      prNumber: 2,
      comment: "Closing superseded PR",
      deleteBranch: true,
    });
    assert.equal(simPrs.get(2)?.state, "CLOSED");
    assert.equal(fakeGh.viewPr(2)?.state, "CLOSED");
    assert.ok(
      recordedCalls.some(
        (c) =>
          c.args[0] === "pr" &&
          c.args[1] === "close" &&
          c.args.includes("--comment") &&
          c.args.includes("--delete-branch"),
      ),
    );

    // 4. Error & fail-closed boundaries & JSON/URL fallback variants on lifecycle methods
    simMode = "create_fail";
    assert.throws(
      () => liveAdapter.createPullRequest(createInput),
      (err: unknown) =>
        err instanceof Error &&
        !err.message.includes("ghp_create_secret_1234567890abcd"),
    );
    simMode = "create_bad_out";
    assert.throws(() => liveAdapter.createPullRequest(createInput), /valid PR number/);

    // parseCreatePrJson variants: number-only JSON, url-only JSON, invalid JSON fields
    const numOnlyCreate = createGhRemoteAdapter(
      { repoId: "acme/repo" },
      () => okCmd(JSON.stringify({ number: 11 })),
    ).createPullRequest(createInput);
    assert.deepEqual(numOnlyCreate, { prNumber: 11, headSha: SHA_HEAD });

    const urlOnlyCreate = createGhRemoteAdapter(
      { repoId: "acme/repo" },
      () => okCmd(JSON.stringify({ url: "https://github.com/acme/repo/pull/12" })),
    ).createPullRequest(createInput);
    assert.deepEqual(urlOnlyCreate, {
      prNumber: 12,
      headSha: SHA_HEAD,
      url: "https://github.com/acme/repo/pull/12",
    });

    assert.throws(
      () =>
        createGhRemoteAdapter(
          { repoId: "acme/repo" },
          () => okCmd(JSON.stringify({ number: 0, url: "not-a-pr-url" })),
        ).createPullRequest(createInput),
      /valid PR number/,
    );
    assert.throws(
      () =>
        createGhRemoteAdapter(
          { repoId: "acme/repo" },
          () => okCmd("https://github.com/acme/repo/pull/0"),
        ).createPullRequest(createInput),
      /valid PR number/,
    );

    simMode = "edit_fail";
    assert.throws(
      () =>
        liveAdapter.updatePullRequestHead({
          prNumber: 1,
          headBranch: "feat/t-17",
          headSha: sha2,
          title: "boom",
        }),
      /gh pr edit failed/,
    );
    simMode = "view_mismatch";
    assert.throws(
      () =>
        liveAdapter.updatePullRequestHead({
          prNumber: 1,
          headBranch: "feat/t-17",
          headSha: sha2,
        }),
      /head mismatch/,
    );
    simMode = "view_bad_json";
    assert.throws(
      () =>
        liveAdapter.updatePullRequestHead({
          prNumber: 1,
          headBranch: "feat/t-17",
          headSha: sha2,
        }),
      /invalid JSON/,
    );

    // verifyPrHeadMatch: gh pr view command failure & missing head fields ("unknown@unknown")
    assert.throws(
      () =>
        createGhRemoteAdapter(
          { repoId: "acme/repo" },
          () => failCmd("pr view failed"),
        ).updatePullRequestHead({
          prNumber: 1,
          headBranch: "feat/t-17",
          headSha: sha2,
        }),
      /gh pr view failed while verifying PR #1 head/,
    );
    assert.throws(
      () =>
        createGhRemoteAdapter(
          { repoId: "acme/repo" },
          () => okCmd(JSON.stringify({})),
        ).updatePullRequestHead({
          prNumber: 1,
          headBranch: "feat/t-17",
          headSha: sha2,
        }),
      /got unknown@unknown/,
    );
    simMode = "comment_fail";
    assert.throws(
      () => liveAdapter.commentPullRequest(1, "msg"),
      /gh pr comment failed/,
    );
    simMode = "close_fail";
    assert.throws(
      () => liveAdapter.closePullRequest({ prNumber: 1 }),
      /gh pr close failed/,
    );

    // FakeGh fail-closed parity on unknown PR numbers
    assert.throws(
      () =>
        fakeGh.remote.updatePullRequestHead({
          prNumber: 999,
          headBranch: "x",
          headSha: sha2,
        }),
      /PR #999 not found/,
    );
    assert.throws(
      () => fakeGh.remote.commentPullRequest(999, "msg"),
      /PR #999 not found/,
    );
    assert.throws(
      () => fakeGh.remote.closePullRequest({ prNumber: 999 }),
      /PR #999 not found/,
    );

    // 5. Differential parity regressions:
    // 5a. FakeGh.remote.mergePullRequest rejects already CLOSED and already MERGED PRs
    const closedMergeRes = await fakeGh.remote.mergePullRequest({
      prNumber: 2,
      method: "squash",
      matchHeadCommit: SHA_HEAD,
      idempotencyKey: "merge-closed-2",
    });
    assert.deepEqual(closedMergeRes, {
      ok: false,
      error: "Pull request #2 is already CLOSED",
    });
    const mergedAgainRes = await fakeGh.remote.mergePullRequest({
      prNumber: 1,
      method: "squash",
      matchHeadCommit: sha2,
      idempotencyKey: "merge-merged-1",
    });
    assert.deepEqual(mergedAgainRes, {
      ok: false,
      error: "Pull request #1 is already MERGED",
    });

    // 5b. Dequeued GraphQL mergeQueueEntry states (UNMERGEABLE/DEQUEUED/REMOVED):
    //     getPullRequest returns state: "OPEN" (not "QUEUED") while getMergeStatus returns state: "DEQUEUED",
    //     matching FakeGh.setPrDequeue parity.
    for (const mqState of ["UNMERGEABLE", "DEQUEUED", "REMOVED"] as const) {
      const dqRunner: LiveCommandRunner = (cmd, args) => {
        if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
          return okCmd(
            JSON.stringify({
              number: 77,
              url: "https://github.com/acme/repo/pull/77",
              headRefName: "feat/t-dq",
              headRefOid: SHA_HEAD,
              baseRefName: "main",
              baseRefOid: SHA_BASE,
              state: "OPEN",
              mergeable: "MERGEABLE",
              mergeCommit: null,
              statusCheckRollup: [],
            }),
          );
        }
        if (cmd === "gh" && args[0] === "api" && args[1] === "graphql") {
          return okCmd(
            JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    mergeQueueEntry: { state: mqState, position: 1 },
                  },
                },
              },
            }),
          );
        }
        if (cmd === "gh" && args[0] === "api") {
          return failCmd("gh: Branch not protected (HTTP 404)");
        }
        return failCmd(`unexpected ${cmd} ${args.join(" ")}`);
      };
      const dqLive = createGhRemoteAdapter(
        {
          repoId: "acme/repo",
          branchProtectionProbe: {
            getBranchProtection: () => ({
              status: "unprotected",
              policy: { requiredApprovals: 0, allowSquashMerge: true },
            }),
          },
        },
        dqRunner,
      );
      const liveDqSnap = await dqLive.getPullRequest(77);
      const liveDqStatus = await dqLive.getMergeStatus(77);
      assert.equal(liveDqSnap?.state, "OPEN", `getPullRequest for ${mqState}`);
      assert.equal(liveDqStatus?.state, "DEQUEUED", `getMergeStatus for ${mqState}`);
      assert.equal(
        liveDqStatus?.dequeueReason,
        `Merge Queue entry state: ${mqState}`,
      );
    }

    const dqFakeGh = createFakeGh();
    const dqFakePr = dqFakeGh.createPr({
      title: "Dequeued PR",
      body: "body",
      headBranch: "feat/t-dq",
      headSha: SHA_HEAD,
      baseBranch: "main",
      baseSha: SHA_BASE,
    });
    dqFakeGh.setPrDequeue(dqFakePr.number, "Merge Queue entry state: UNMERGEABLE");
    assert.equal((await dqFakeGh.remote.getPullRequest(dqFakePr.number))?.state, "OPEN");
    assert.deepEqual(await dqFakeGh.remote.getMergeStatus(dqFakePr.number), {
      prNumber: dqFakePr.number,
      state: "DEQUEUED",
      baseBranch: "main",
      headSha: SHA_HEAD,
      dequeueReason: "Merge Queue entry state: UNMERGEABLE",
    });
  });

  it("createGhRemoteAdapter implements idempotent ensureLabels and createIssue with markers, repeatable --label, --blocked-by, and fail-closed validation", async () => {
    const calls: {
      readonly args: readonly string[];
      readonly input?: string;
    }[] = [];
    let labelMode: "ok" | "already_exists" | "fail_secret" = "ok";
    let issueMode: "url" | "json" | "num_only" | "url_only" | "bad_out" | "fail_secret" = "url";
    let nextIssue = 100;

    const runner: LiveCommandRunner = (cmd, args, opts) => {
      assert.equal(cmd, "gh");
      calls.push({
        args: [...args],
        ...(opts?.input !== undefined ? { input: opts.input } : {}),
      });
      if (args[0] === "label" && args[1] === "create") {
        if (labelMode === "fail_secret") {
          return failCmd("HTTP 403 ghp_label_secret_1234567890abcd forbidden");
        }
        if (labelMode === "already_exists") {
          return failCmd(`label "${args[2]}" already exists`);
        }
        return okCmd(`Label "${args[2]}" created\n`);
      }
      if (args[0] === "issue" && args[1] === "create") {
        if (issueMode === "fail_secret") {
          return failCmd("HTTP 403 ghp_issue_secret_1234567890abcd forbidden");
        }
        if (issueMode === "bad_out") {
          return okCmd("created without issue url");
        }
        const num = nextIssue++;
        const url = `https://github.com/acme/repo/issues/${num}`;
        if (issueMode === "json") {
          return okCmd(JSON.stringify({ number: num, url }));
        }
        if (issueMode === "num_only") {
          return okCmd(JSON.stringify({ number: num }));
        }
        if (issueMode === "url_only") {
          return okCmd(JSON.stringify({ url }));
        }
        return okCmd(`${url}\n`);
      }
      return failCmd(`unexpected ${args.join(" ")}`);
    };

    const adapter = createGhRemoteAdapter(
      { repoDir: "/tmp/repo", repoId: "acme/repo" },
      runner,
    );

    // 1. ensureLabels trims, case-insensitively deduplicates, skips blanks, attaches metadata for known labels, and caches ensured labels
    await adapter.ensureLabels([
      " linear-mode:spec ",
      "LINEAR-MODE:SPEC",
      "",
      "   ",
      "linear-mode:ticket",
      "custom-team-label",
    ]);
    const firstLabelCalls = calls.filter(
      (c) => c.args[0] === "label" && c.args[1] === "create",
    );
    assert.equal(firstLabelCalls.length, 3);
    assert.equal(
      firstLabelCalls.every((c) => !c.args.includes("--force")),
      true,
      "gh label create must NOT pass --force so existing custom label colors/descriptions are preserved",
    );
    assert.deepEqual(firstLabelCalls[0]?.args.slice(0, 3), [
      "label",
      "create",
      "linear-mode:spec",
    ]);
    assert.ok(firstLabelCalls[0]?.args.includes("--description"));
    assert.ok(firstLabelCalls[0]?.args.includes("--color"));
    assert.ok(firstLabelCalls[0]?.args.includes("--repo"));
    assert.ok(firstLabelCalls[0]?.args.includes("acme/repo"));
    assert.deepEqual(firstLabelCalls[2]?.args, [
      "label",
      "create",
      "custom-team-label",
      "--repo",
      "acme/repo",
    ]);

    // Repeat call for already-ensured labels (including case variant) runs zero extra gh commands
    await adapter.ensureLabels(["linear-mode:spec", "CUSTOM-TEAM-LABEL"]);
    assert.equal(calls.length, 3);

    // "already exists" stderr is treated as idempotent success without --force and cached
    labelMode = "already_exists";
    await adapter.ensureLabels(["ready-for-agent"]);
    assert.equal(calls.length, 4);
    assert.equal(calls[3]?.args.includes("--force"), false);
    await adapter.ensureLabels(["ready-for-agent"]);
    assert.equal(calls.length, 4);

    // Real failure throws redacted error and does NOT cache the failed label
    labelMode = "fail_secret";
    assert.throws(
      () => adapter.ensureLabels(["ready-for-human"]),
      (err: unknown) =>
        err instanceof Error &&
        /gh label create failed for "ready-for-human"/.test(err.message) &&
        !err.message.includes("ghp_label_secret_1234567890abcd"),
    );
    labelMode = "ok";
    await adapter.ensureLabels(["ready-for-human"]);
    assert.equal(
      calls.filter((c) => c.args[2] === "ready-for-human").length,
      2,
    );

    // 2. createIssue skips already-ensured labels, auto-ensures uncached labels once, embeds idempotency marker, passes --label & --blocked-by
    const beforeIssueCalls = calls.length;
    const created1 = await adapter.createIssue({
      specId: "spec-47",
      ticketKey: "T1",
      title: "Ticket T1: Live issue creation",
      body: "Implements issue creation",
      labels: ["linear-mode:ticket", "ready-for-agent", "new-area-label"],
      blockedByIssueNumbers: [12, 12, 15],
      idempotencyKey: "linear-mode:run-47:create_issue:spec-47:T1",
    });
    assert.deepEqual(created1, {
      issueNumber: 100,
      url: "https://github.com/acme/repo/issues/100",
    });

    const newCalls = calls.slice(beforeIssueCalls);
    // Only "new-area-label" needed gh label create; linear-mode:ticket & ready-for-agent were cached
    assert.equal(newCalls.length, 2);
    assert.deepEqual(newCalls[0]?.args, [
      "label",
      "create",
      "new-area-label",
      "--repo",
      "acme/repo",
    ]);
    assert.deepEqual(newCalls[1]?.args, [
      "issue",
      "create",
      "--title",
      "Ticket T1: Live issue creation",
      "--body-file",
      "-",
      "--label",
      "linear-mode:ticket",
      "--label",
      "ready-for-agent",
      "--label",
      "new-area-label",
      "--blocked-by",
      "12,15",
      "--repo",
      "acme/repo",
    ]);
    assert.equal(
      newCalls[1]?.input,
      "Implements issue creation\n\n<!-- idempotency-key:linear-mode:run-47:create_issue:spec-47:T1 -->",
    );

    // 3. JSON output modes, marker deduplication, and zero-label / zero-blocker calls
    issueMode = "json";
    const createdJson = await adapter.createIssue({
      specId: "spec-47",
      ticketKey: "T2",
      title: "Ticket T2",
      body: "Already marked\n\n<!-- idempotency-key:idem-t2 -->",
      labels: [],
      blockedByIssueNumbers: [],
      idempotencyKey: "idem-t2",
    });
    assert.deepEqual(createdJson, {
      issueNumber: 101,
      url: "https://github.com/acme/repo/issues/101",
    });
    const t2Call = calls.at(-1);
    assert.equal(t2Call?.args.includes("--label"), false);
    assert.equal(t2Call?.args.includes("--blocked-by"), false);
    assert.equal(
      t2Call?.input?.indexOf("<!-- idempotency-key:idem-t2 -->"),
      t2Call?.input?.lastIndexOf("<!-- idempotency-key:idem-t2 -->"),
    );

    issueMode = "num_only";
    assert.deepEqual(
      await adapter.createIssue({
        specId: "spec-47",
        ticketKey: "T3",
        title: "Num only",
        body: "Body",
        labels: [],
        blockedByIssueNumbers: [],
        idempotencyKey: "idem-t3",
      }),
      { issueNumber: 102 },
    );

    issueMode = "url_only";
    assert.deepEqual(
      await adapter.createIssue({
        specId: "spec-47",
        ticketKey: "T4",
        title: "Url only",
        body: "Body",
        labels: [],
        blockedByIssueNumbers: [],
        idempotencyKey: "idem-t4",
      }),
      {
        issueNumber: 103,
        url: "https://github.com/acme/repo/issues/103",
      },
    );

    // 4. Fail-closed boundaries: invalid blockedBy, gh failure redaction, malformed output
    assert.throws(
      () =>
        adapter.createIssue({
          specId: "spec-47",
          ticketKey: "T-bad-blocker",
          title: "Bad blocker",
          body: "Body",
          labels: [],
          blockedByIssueNumbers: [0],
          idempotencyKey: "idem-bad-blocker",
        }),
      /Invalid blockedBy issue number/,
    );

    issueMode = "fail_secret";
    assert.throws(
      () =>
        adapter.createIssue({
          specId: "spec-47",
          ticketKey: "T-fail",
          title: "Fail",
          body: "Body",
          labels: [],
          blockedByIssueNumbers: [],
          idempotencyKey: "idem-fail",
        }),
      (err: unknown) =>
        err instanceof Error &&
        /gh issue create failed/.test(err.message) &&
        !err.message.includes("ghp_issue_secret_1234567890abcd"),
    );

    issueMode = "bad_out";
    assert.throws(
      () =>
        adapter.createIssue({
          specId: "spec-47",
          ticketKey: "T-bad-out",
          title: "Bad out",
          body: "Body",
          labels: [],
          blockedByIssueNumbers: [],
          idempotencyKey: "idem-bad-out",
        }),
      /valid issue number/,
    );
  });

  it("wires createGhRemoteAdapter directly into materializeSplitPlan to ensure labels upfront, create dependent issues, reuse intents, and fence corrupt/stale/paused runs", async () => {
    const stateRoot = createTempDir("linear-split-live-adapter-");
    try {
      const validated = validateSplitPlan({
        specId: "spec-47-wire",
        specTitle: "Direct gh adapter split wiring",
        acceptanceCriteria: [
          { id: "AC-1", description: "Base ticket" },
          { id: "AC-2", description: "Dependent ticket" },
          { id: "AC-3", description: "Human follow-up" },
        ],
        tickets: [
          {
            ticketKey: "T2",
            title: "Ticket T2",
            body: "Depends on T1",
            blockedBy: ["T1"],
            acceptanceCriteriaIds: ["AC-2"],
            prefixSafety: "prefix_safe",
            executionClass: "agent",
            labels: ["area:retro", "  "],
          },
          {
            ticketKey: "T1",
            title: "Ticket T1",
            body: "Base slice",
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1"],
            prefixSafety: "prefix_safe",
            executionClass: "agent",
          },
          {
            ticketKey: "T3",
            title: "Ticket T3",
            body: "Human verification",
            blockedBy: ["T2"],
            acceptanceCriteriaIds: ["AC-3"],
            prefixSafety: "inherent_human_task",
            executionClass: "human",
            humanReason: "Manual sign-off",
          },
        ],
      });
      assert.equal(validated.ok, true);
      if (!validated.ok) {
        assert.fail("Expected valid split plan");
      }

      const calls: { readonly args: readonly string[]; readonly input?: string }[] =
        [];
      let nextNum = 201;
      const runner: LiveCommandRunner = (cmd, args, opts) => {
        assert.equal(cmd, "gh");
        calls.push({
          args: [...args],
          ...(opts?.input !== undefined ? { input: opts.input } : {}),
        });
        if (args[0] === "label" && args[1] === "create") {
          return okCmd(`created ${args[2]}\n`);
        }
        if (args[0] === "issue" && args[1] === "create") {
          const num = nextNum++;
          return okCmd(`https://github.com/acme/repo/issues/${num}\n`);
        }
        return failCmd(`unexpected ${args.join(" ")}`);
      };

      const controlPlane = openRunControlPlane({
        runId: "run-split-direct-47",
        stateRoot,
        now: () => "2026-12-08T11:00:00Z",
      });
      controlPlane.lifecycle.init({ holderId: "coord-1" });

      const adapter = createGhRemoteAdapter(
        { repoDir: "/tmp/repo", repoId: "acme/repo" },
        runner,
      );

      // Direct zero-glue wiring into materializeSplitPlan
      const first = await materializeSplitPlan({
        manifest: validated.manifest,
        controlPlane,
        expectedEpoch: 1,
        remote: adapter,
      });

      assert.deepEqual(first.issueNumbersByKey, { T1: 201, T2: 202, T3: 203 });
      assert.equal(first.tickets[0]?.url, "https://github.com/acme/repo/issues/201");
      assert.deepEqual(first.tickets[1]?.blockedByIssueNumbers, [201]);
      assert.deepEqual(first.tickets[2]?.blockedByIssueNumbers, [202]);

      const firstIssueIdx = calls.findIndex(
        (c) => c.args[0] === "issue" && c.args[1] === "create",
      );
      const labelCalls = calls.filter(
        (c) => c.args[0] === "label" && c.args[1] === "create",
      );
      const issueCalls = calls.filter(
        (c) => c.args[0] === "issue" && c.args[1] === "create",
      );
      // All 5 unique labels ensured upfront BEFORE the first issue create, with 0 duplicates and no --force overwrite
      assert.equal(firstIssueIdx, 5);
      assert.equal(labelCalls.length, 5);
      assert.equal(
        labelCalls.every((c) => !c.args.includes("--force")),
        true,
      );
      assert.deepEqual(
        labelCalls.map((c) => c.args[2]),
        [
          SPEC_TYPE_LABEL,
          TICKET_TYPE_LABEL,
          "ready-for-agent",
          "area:retro",
          "ready-for-human",
        ],
      );
      assert.equal(issueCalls.length, 3);
      assert.equal(issueCalls[0]?.args.includes("--blocked-by"), false);
      assert.equal(
        issueCalls[1]?.args[issueCalls[1].args.indexOf("--blocked-by") + 1],
        "201",
      );
      assert.equal(
        issueCalls[2]?.args[issueCalls[2].args.indexOf("--blocked-by") + 1],
        "202",
      );
      assert.ok(
        issueCalls[0]?.input?.includes(
          "<!-- idempotency-key:linear-mode:run-split-direct-47:create_issue:spec-47-wire:T1 -->",
        ),
      );

      // Second invocation reuses committed intents with zero additional gh commands
      const countAfterFirst = calls.length;
      const second = await materializeSplitPlan({
        manifest: validated.manifest,
        controlPlane,
        expectedEpoch: 1,
        remote: adapter,
      });
      assert.equal(calls.length, countAfterFirst);
      assert.equal(
        second.tickets.every((t) => t.outcome === "reused"),
        true,
      );

      // Corrupt manifest, paused run, and stale Lease Epoch must make zero gh calls (including gh label create)
      const guardCalls: string[][] = [];
      const guardAdapter = createGhRemoteAdapter(
        { repoId: "acme/repo" },
        (_cmd, args) => {
          guardCalls.push([...args]);
          return okCmd("https://github.com/acme/repo/issues/999\n");
        },
      );

      await assert.rejects(
        () =>
          materializeSplitPlan({
            manifest: {
              ...validated.manifest,
              topologicalOrder: ["T2", "T1", "T3"],
            },
            controlPlane,
            expectedEpoch: 1,
            remote: guardAdapter,
          }),
        /unmaterialized blocker/i,
      );
      assert.equal(guardCalls.length, 0);

      // Empty manifest makes zero remote calls
      const emptyResult = await materializeSplitPlan({
        manifest: {
          ...validated.manifest,
          tickets: [],
          topologicalOrder: [],
        },
        controlPlane,
        expectedEpoch: 1,
        remote: guardAdapter,
      });
      assert.deepEqual(emptyResult.tickets, []);
      assert.equal(guardCalls.length, 0);

      // Paused run blocks before ensureLabels
      const pausedPlane = openRunControlPlane({
        runId: "run-split-paused-47",
        stateRoot,
        now: () => "2026-12-08T11:05:00Z",
      });
      pausedPlane.lifecycle.init({ holderId: "coord-1" });
      pausedPlane.lifecycle.bumpLeaseEpoch({
        expectedCurrentEpoch: 1,
        nextHolderId: "coord-2",
        tier: "secondary",
        status: "paused",
        pauseReason: {
          code: "watchdog_secondary_exhausted",
          message: "Paused for test",
          pausedAt: "2026-12-08T11:05:00Z",
        },
      });
      await assert.rejects(
        () =>
          materializeSplitPlan({
            manifest: validated.manifest,
            controlPlane: pausedPlane,
            expectedEpoch: 2,
            remote: guardAdapter,
          }),
        /Cannot materialize ticket "T1"/,
      );
      assert.equal(guardCalls.length, 0);

      // Stale epoch blocks before ensureLabels
      await assert.rejects(
        () =>
          materializeSplitPlan({
            manifest: validated.manifest,
            controlPlane: pausedPlane,
            expectedEpoch: 1,
            remote: guardAdapter,
          }),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );
      assert.equal(guardCalls.length, 0);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});

describe("Slim CliIo external seams, declarative help parity, and relocated domain payload parsers", () => {
  it("routes preflight through injected io.transport and io.githubRemote and forwards runner via createHerdrPatmatTransport", async () => {
    const tempDir = createTempDir("linear-cli-slim-seams-");
    const gitRepo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const worktreeParent = join(tempDir, "worktrees");
      const skillsDir = join(tempDir, "skills");
      mkdirSync(worktreeParent, { recursive: true });
      for (const skill of DEFAULT_REQUIRED_SKILLS) {
        writeSkillStub(skillsDir, skill, "1.0.0");
      }

      const configPath = join(tempDir, "config.json");
      saveConfigIdempotent(
        configPath,
        buildDefaultConfigFromClis([
          {
            cli: "codex",
            path: "/usr/bin/codex",
            vendor: "openai",
            defaultModel: "gpt-5.4",
          },
        ]),
      );

      let pingSeen = false;
      const inMemory = createInMemoryTransport({
        agentHandler: (ctx) => {
          pingSeen = true;
          const match = /PONG:[^\s.]+/.exec(ctx.body);
          ctx.setState("working");
          if (match !== null) {
            ctx.setReply(match[0]);
          }
          ctx.setState("done");
        },
      });

      const fakeGh = createFakeGh({ allowSquashMerge: true });
      fakeGh.setBranchProtection("main", {
        requiredApprovals: 0,
        allowSquashMerge: true,
        requireMergeQueue: false,
        requiredChecks: [],
      });

      const realGitRunner = createSpawnLiveRunner();
      const spawnedBinaries: string[] = [];
      const gitOnlyRunner: LiveCommandRunner = (cmd, args, opts) => {
        spawnedBinaries.push(cmd);
        if (cmd === "git") {
          return realGitRunner(cmd, args, opts);
        }
        return failCmd(`Unexpected non-git binary ${cmd}`);
      };

      const cap = createCapturedIo({
        cwd: tempDir,
        env: { GH_TOKEN: "ghp_slimseamtoken1234567890", HOME: tempDir },
        transport: inMemory.transport,
        githubRemote: fakeGh.remote,
        liveCommandRunner: gitOnlyRunner,
      });

      const res = await runCli(
        [
          "preflight",
          "--repo-dir",
          gitRepo.workDir,
          "--repo-id",
          "acme/slim",
          "--config",
          configPath,
          "--worktree-parent",
          worktreeParent,
          "--trusted-parent",
          worktreeParent,
          "--skills-dir",
          skillsDir,
          "--json",
        ],
        cap.io,
      );
      assert.equal(res.exitCode, 0);
      assert.equal(pingSeen, true);
      assert.equal(spawnedBinaries.includes("herdr"), false);
      assert.equal(spawnedBinaries.includes("patmat"), false);
      assert.equal(spawnedBinaries.includes("gh"), false);

      // Verify createHerdrPatmatTransport accepts runner option through public barrel
      const runnerCalls: string[] = [];
      const publicTransport = createHerdrPatmatTransport({
        env: { HERDR_ENV: "1" },
        defaultTimeoutMs: 1000,
        runner: (cmd, args) => {
          runnerCalls.push(`${cmd} ${args.join(" ")}`);
          if (cmd === "herdr" && args[0] === "status") {
            return okCmd("running");
          }
          if (cmd === "patmat" && args[0] === "who") {
            return okCmd("[]");
          }
          return failCmd("not ready");
        },
      });
      const readiness = await publicTransport.checkReady();
      assert.equal(readiness.ok, true);
      assert.ok(runnerCalls.some((c) => c.startsWith("herdr status")));
      assert.ok(runnerCalls.some((c) => c.startsWith("patmat who")));
    } finally {
      gitRepo.cleanup();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps formatCliHelp() and formatCliHelp(command) in sync with CLI dispatch across all 11 commands", async () => {
    const globalHelp = formatCliHelp();
    assert.ok(globalHelp.includes("linear-mode CLI"));
    const commands = [
      "install",
      "upgrade",
      "uninstall",
      "setup",
      "sync-hosts",
      "preflight",
      "merge-gate",
      "checkpoint",
      "health",
      "audit-digest",
      "retro",
    ] as const;

    for (const cmd of commands) {
      assert.ok(globalHelp.includes(cmd), `Global help missing ${cmd}`);
      const perCmdHelp = formatCliHelp(cmd);
      assert.ok(perCmdHelp.includes(cmd), `Per-command help missing ${cmd}`);
      const cap = createCapturedIo();
      const res = await runCli([cmd, "--help"], cap.io);
      assert.equal(res.exitCode, 0);
      assert.equal(cap.getStdout().trimEnd(), perCmdHelp.trimEnd());
    }
  });

  it("validates Handoff synthesis payloads directly via parseHandoffSynthesisPayload across soft and hard_takeover variants", () => {
    // 1. Valid soft handoff with checkpoint resumeTarget & optional fields
    const softCkpt = parseHandoffSynthesisPayload({
      mode: "soft",
      runId: "run-1",
      role: "Coordinator",
      ticketId: "T-1",
      fromTier: "primary",
      toTier: "secondary",
      reason: "Context near limit",
      progressSummary: "2/3 tickets done",
      nextSteps: ["Resume T-3"],
      artifactPointers: [
        { kind: "checkpoint", label: "ckpt", ref: "state/checkpoint.json" },
        { kind: "research_note", label: "notes", ref: "notes.md" },
        { kind: "evidence", label: "ev", ref: "ev.log" },
        { kind: "pr", label: "pr", ref: "PR #12" },
      ],
      resumeTarget: {
        kind: "checkpoint",
        checkpointRef: "state/checkpoint.json",
        leaseEpoch: 3,
      },
      createdAt: "2026-12-06T00:00:00.000Z",
    });
    assert.equal(softCkpt.mode, "soft");
    if (softCkpt.mode === "soft") {
      assert.equal(softCkpt.input.role, "Coordinator");
      assert.equal(softCkpt.input.ticketId, "T-1");
      assert.equal(softCkpt.input.resumeTarget.kind, "checkpoint");
    }

    // 2. Valid soft handoff with workspace resumeTarget (headSha: string, null, omitted)
    const softWs = parseHandoffSynthesisPayload({
      mode: "soft",
      runId: "run-1",
      role: "Researcher",
      fromTier: "secondary",
      toTier: "primary",
      reason: "Quota",
      progressSummary: "Done",
      nextSteps: [],
      artifactPointers: [],
      resumeTarget: {
        kind: "workspace",
        workspaceRef: "/tmp/wt-1",
        branch: "feat/x",
        headSha: SHA_HEAD,
        hasUncommittedChanges: false,
      },
    });
    assert.equal(softWs.mode, "soft");
    if (softWs.mode === "soft" && softWs.input.resumeTarget.kind === "workspace") {
      assert.equal(softWs.input.resumeTarget.headSha, SHA_HEAD);
      assert.equal(softWs.input.resumeTarget.branch, "feat/x");
    }

    const softWsMinimal = parseHandoffSynthesisPayload({
      mode: "soft",
      runId: "run-1",
      role: "Verifier",
      fromTier: "primary",
      toTier: "secondary",
      reason: "Quota",
      progressSummary: "Done",
      nextSteps: [],
      artifactPointers: [],
      resumeTarget: {
        kind: "workspace",
        workspaceRef: "/tmp/wt-2",
        headSha: null,
      },
    });
    assert.equal(softWsMinimal.mode, "soft");

    // 3. Valid hard_takeover (default omitted mode & explicit mode, full & minimal optional fields)
    const hardFull = parseHandoffSynthesisPayload({
      mode: "hard_takeover",
      runId: "run-2",
      role: "Reviewer",
      ticketId: "T-2",
      workspaceDir: "/tmp/wt-2",
      resumeWorkspaceDir: "/tmp/wt-2-resume",
      baseRef: "main",
      fromTier: "primary",
      toTier: "secondary",
      reason: "Exhausted",
      progressSummary: "Partial review",
      nextSteps: ["Re-run review"],
      artifactPointers: [
        { kind: "ledger", label: "ledger", ref: "state/ledger.json" },
        { kind: "intent_journal", label: "intents", ref: "state/intents.json" },
      ],
      writerIsolation: {
        method: "worktree_isolation_fallback",
        targetRef: "wt-2",
        isolatedAt: "2026-12-06T00:00:00.000Z",
        workspaceDir: "/tmp/wt-2",
        isolatedWorkspaceDir: "/tmp/wt-2-iso",
      },
      createdAt: "2026-12-06T00:01:00.000Z",
    });
    assert.equal(hardFull.mode, "hard_takeover");
    if (hardFull.mode === "hard_takeover") {
      assert.equal(hardFull.input.role, "Reviewer");
      assert.equal(hardFull.input.resumeWorkspaceDir, "/tmp/wt-2-resume");
    }

    const hardMinimal = parseHandoffSynthesisPayload({
      runId: "run-3",
      role: "Implementer",
      reason: "Crash",
      writerIsolation: {
        method: "patmat_dismiss",
        targetRef: "impl-1",
        isolatedAt: "2026-12-06T00:02:00.000Z",
      },
    });
    assert.equal(hardMinimal.mode, "hard_takeover");

    // 4. Invalid payloads throw HandoffValidationError
    const invalidPayloads: readonly unknown[] = [
      null,
      [],
      "not-an-object",
      { mode: "unknown" },
      { mode: "soft" },
      {
        mode: "soft",
        runId: "",
        role: "Implementer",
        fromTier: "primary",
        toTier: "secondary",
        reason: "r",
        progressSummary: "p",
        nextSteps: [],
        artifactPointers: [],
        resumeTarget: { kind: "workspace", workspaceRef: "/tmp" },
      },
      {
        mode: "soft",
        runId: "r1",
        role: "UnknownRole",
        fromTier: "primary",
        toTier: "secondary",
        reason: "r",
        progressSummary: "p",
        nextSteps: [],
        artifactPointers: [],
        resumeTarget: { kind: "workspace", workspaceRef: "/tmp" },
      },
      {
        mode: "soft",
        runId: "r1",
        role: "Implementer",
        ticketId: "",
        fromTier: "primary",
        toTier: "secondary",
        reason: "r",
        progressSummary: "p",
        nextSteps: [],
        artifactPointers: [],
        resumeTarget: { kind: "workspace", workspaceRef: "/tmp" },
      },
      {
        mode: "soft",
        runId: "r1",
        role: "Implementer",
        fromTier: "tertiary",
        toTier: "secondary",
        reason: "r",
        progressSummary: "p",
        nextSteps: [],
        artifactPointers: [],
        resumeTarget: { kind: "workspace", workspaceRef: "/tmp" },
      },
      {
        mode: "soft",
        runId: "r1",
        role: "Implementer",
        fromTier: "primary",
        toTier: "secondary",
        reason: "r",
        progressSummary: "p",
        nextSteps: "not-array",
        artifactPointers: [],
        resumeTarget: { kind: "workspace", workspaceRef: "/tmp" },
      },
      {
        mode: "soft",
        runId: "r1",
        role: "Implementer",
        fromTier: "primary",
        toTier: "secondary",
        reason: "r",
        progressSummary: "p",
        nextSteps: [""],
        artifactPointers: [],
        resumeTarget: { kind: "workspace", workspaceRef: "/tmp" },
      },
      {
        mode: "soft",
        runId: "r1",
        role: "Implementer",
        fromTier: "primary",
        toTier: "secondary",
        reason: "r",
        progressSummary: "p",
        nextSteps: [],
        artifactPointers: [null],
        resumeTarget: { kind: "workspace", workspaceRef: "/tmp" },
      },
      {
        mode: "soft",
        runId: "r1",
        role: "Implementer",
        fromTier: "primary",
        toTier: "secondary",
        reason: "r",
        progressSummary: "p",
        nextSteps: [],
        artifactPointers: [{ kind: "bad", label: "x", ref: "y" }],
        resumeTarget: { kind: "workspace", workspaceRef: "/tmp" },
      },
      {
        mode: "soft",
        runId: "r1",
        role: "Implementer",
        fromTier: "primary",
        toTier: "secondary",
        reason: "r",
        progressSummary: "p",
        nextSteps: [],
        artifactPointers: [],
        resumeTarget: null,
      },
      {
        mode: "soft",
        runId: "r1",
        role: "Implementer",
        fromTier: "primary",
        toTier: "secondary",
        reason: "r",
        progressSummary: "p",
        nextSteps: [],
        artifactPointers: [],
        resumeTarget: { kind: "checkpoint", checkpointRef: "c", leaseEpoch: 0 },
      },
      {
        mode: "soft",
        runId: "r1",
        role: "Implementer",
        fromTier: "primary",
        toTier: "secondary",
        reason: "r",
        progressSummary: "p",
        nextSteps: [],
        artifactPointers: [],
        resumeTarget: {
          kind: "workspace",
          workspaceRef: "/tmp",
          hasUncommittedChanges: "yes",
        },
      },
      {
        mode: "soft",
        runId: "r1",
        role: "Implementer",
        fromTier: "primary",
        toTier: "secondary",
        reason: "r",
        progressSummary: "p",
        nextSteps: [],
        artifactPointers: [],
        resumeTarget: {
          kind: "workspace",
          workspaceRef: "/tmp",
          headSha: 123,
        },
      },
      {
        mode: "hard_takeover",
        runId: "r1",
        role: "Implementer",
        reason: "r",
        writerIsolation: "not-object",
      },
      {
        mode: "hard_takeover",
        runId: "r1",
        role: "Implementer",
        reason: "r",
        writerIsolation: {
          method: "invalid_method",
          targetRef: "t",
          isolatedAt: "2026-12-06T00:00:00Z",
        },
      },
      {
        mode: "hard_takeover",
        runId: "r1",
        role: "Implementer",
        reason: "r",
        writerIsolation: {
          method: "pane_close_fallback",
          targetRef: "",
          isolatedAt: "2026-12-06T00:00:00Z",
        },
      },
    ];
    for (const badPayload of invalidPayloads) {
      assert.throws(
        () => parseHandoffSynthesisPayload(badPayload),
        HandoffValidationError,
      );
    }
  });

  it("validates Retro remote evidence payloads directly via parseRetroRemoteEvidenceEntries", () => {
    const emptyRes = parseRetroRemoteEvidenceEntries([]);
    assert.deepEqual(emptyRes, { ok: true, value: [] });

    const validRes = parseRetroRemoteEvidenceEntries([
      { prNumber: 77, ref: "pr#77", summary: "Merged cleanly" },
      { ref: "issue#12", summary: "Follow-up note" },
    ]);
    assert.equal(validRes.ok, true);
    if (validRes.ok) {
      assert.equal(validRes.value.length, 2);
      assert.equal(validRes.value[0]?.prNumber, 77);
      assert.equal(validRes.value[1]?.prNumber, undefined);
    }

    for (const nonArray of [{}, null, "str", 42]) {
      const res = parseRetroRemoteEvidenceEntries(nonArray);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.errors[0]?.path, "$");
      }
    }

    const badItemsRes = parseRetroRemoteEvidenceEntries([
      null,
      [],
      { prNumber: 0, ref: "pr#0", summary: "bad pr" },
      { prNumber: "77", ref: "", summary: "" },
    ]);
    assert.equal(badItemsRes.ok, false);
    if (!badItemsRes.ok) {
      assert.ok(badItemsRes.errors.some((e) => e.path === "remotePrEvidence[0]"));
      assert.ok(badItemsRes.errors.some((e) => e.path === "remotePrEvidence[1]"));
      assert.ok(
        badItemsRes.errors.some((e) => e.path === "remotePrEvidence[2].prNumber"),
      );
      assert.ok(badItemsRes.errors.some((e) => e.path === "remotePrEvidence[3].ref"));
      assert.ok(
        badItemsRes.errors.some((e) => e.path === "remotePrEvidence[3].summary"),
      );
    }
  });
});
