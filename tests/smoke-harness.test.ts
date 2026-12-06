import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  createGitBackedSingleTicketRemote,
  formatSmokeReportMarkdown,
  parseSmokeArgs,
  runSmokeVerification,
} from "../scripts/smoke-herdr-patmat.ts";
import {
  createSpawnLiveRunner,
  type LiveCommandResult,
  type LiveCommandRunner,
} from "../src/adapters/live/runner.ts";
import { createTempGitRepo } from "./helpers/fakes.ts";

const FAST_CLI_RUNNER: LiveCommandRunner = () =>
  okCmd(
    JSON.stringify({
      leaseEpoch: 1,
      status: "healthy",
      allowed: true,
      runId: "smoke-run-1",
      specId: "spec-1-smoke",
    }),
  );

function okCmd(stdout: string): LiveCommandResult {
  return { ok: true, exitCode: 0, stdout, stderr: "", timedOut: false };
}

function failCmd(
  stderr: string,
  extra: Partial<Pick<LiveCommandResult, "exitCode" | "stdout" | "timedOut" | "errorCode">> = {},
): LiveCommandResult {
  return {
    ok: false,
    exitCode: extra.exitCode ?? 1,
    stdout: extra.stdout ?? "",
    stderr,
    timedOut: extra.timedOut === true,
    ...(extra.errorCode !== undefined ? { errorCode: extra.errorCode } : {}),
  };
}

function createHealthyLiveHerdrRunner(options: {
  readonly patmatDoctorResult?: LiveCommandResult;
  readonly agentWaitResult?: LiveCommandResult;
  readonly onSpawn?: (args: readonly string[]) => LiveCommandResult | undefined;
  readonly onDismiss?: (args: readonly string[]) => LiveCommandResult | undefined;
  readonly onPaneClose?: (args: readonly string[]) => LiveCommandResult | undefined;
  readonly omitProbePaneId?: boolean;
} = {}): {
  readonly runner: LiveCommandRunner;
  readonly spawnCalls: readonly (readonly string[])[];
} {
  let capturedTabHeadSha = "";
  let askedToken = "";
  let currentCardDoing = "prior-work";
  let tabClosed = false;
  const spawnCalls: (readonly string[])[] = [];

  const runner: LiveCommandRunner = (cmd, args, opts) => {
    if (cmd === "herdr" && args[0] === "--version") {
      return okCmd("herdr 0.9.5\n");
    }
    if (cmd === "herdr" && args[0] === "status") {
      return okCmd("server: running\n");
    }
    if (cmd === "herdr" && args[0] === "tab" && args[1] === "create") {
      const cwdIdx = args.indexOf("--cwd");
      const tabCwd = cwdIdx >= 0 ? args[cwdIdx + 1] : undefined;
      if (tabCwd !== undefined) {
        capturedTabHeadSha = execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: tabCwd,
          encoding: "utf8",
        }).trim();
      }
      tabClosed = false;
      return okCmd(
        JSON.stringify({
          result: { tab: { tab_id: "w1:t10" }, root_pane: { pane_id: "w1:p10" } },
        }),
      );
    }
    if (cmd === "herdr" && args[0] === "pane" && args[1] === "run") {
      return okCmd("");
    }
    if (cmd === "herdr" && args[0] === "pane" && args[1] === "wait-output") {
      return okCmd("");
    }
    if (cmd === "herdr" && args[0] === "pane" && args[1] === "read") {
      return okCmd(`${capturedTabHeadSha}\n${askedToken}\n`);
    }
    if (cmd === "herdr" && args[0] === "pane" && args[1] === "close") {
      const custom = options.onPaneClose?.(args);
      return custom ?? okCmd("closed\n");
    }
    if (cmd === "herdr" && args[0] === "tab" && args[1] === "close") {
      tabClosed = true;
      return okCmd("");
    }
    if (cmd === "herdr" && args[0] === "tab" && args[1] === "list") {
      return okCmd(tabClosed ? "[]\n" : JSON.stringify([{ tab_id: "w1:t10" }]));
    }
    if (cmd === "herdr" && args[0] === "agent" && args[1] === "wait") {
      return options.agentWaitResult ?? okCmd("done");
    }
    if (cmd === "herdr" && args[0] === "notification") {
      return okCmd("notified");
    }
    if (cmd === "patmat" && args[0] === "doctor") {
      return options.patmatDoctorResult ?? okCmd("All set.\n");
    }
    if (cmd === "patmat" && args[0] === "card") {
      const doingIdx = args.indexOf("--doing");
      currentCardDoing = doingIdx >= 0 ? (args[doingIdx + 1] ?? "") : "";
      return okCmd("card ok\n");
    }
    if (cmd === "patmat" && args[0] === "who") {
      return okCmd(
        JSON.stringify([
          {
            ...(options.omitProbePaneId === true ? {} : { pane_id: "w1:p1" }),
            focused: true,
            tokens: {
              short: "smoke-live-smoke-run-1",
              name: "smoke-live-smoke-run-1",
              role: "probe",
              doing: currentCardDoing,
            },
          },
        ]),
      );
    }
    if (cmd === "patmat" && args[0] === "spawn") {
      spawnCalls.push([...args]);
      const custom = options.onSpawn?.(args);
      return custom ?? okCmd("spawned smoke-live-smoke-run-1");
    }
    if (cmd === "patmat" && args[0] === "ask") {
      const match = /PONG:[^\s"']+/.exec(opts?.input ?? "");
      askedToken = match !== null ? match[0] : "";
      return okCmd("ask-1");
    }
    if (cmd === "patmat" && args[0] === "dismiss") {
      const custom = options.onDismiss?.(args);
      return custom ?? okCmd("dismissed");
    }
    return failCmd(`unexpected ${cmd} ${args.join(" ")}`);
  };

  return { runner, spawnCalls };
}

function splitMarkdownSections(markdown: string): {
  readonly liveSection: string;
  readonly controlledSection: string;
} {
  const liveHeader = "## Real Live Actions Executed";
  const controlledHeader = "## Controlled Local Executors";
  const liveStart = markdown.indexOf(liveHeader);
  const controlledStart = markdown.indexOf(controlledHeader);
  assert.ok(liveStart >= 0, "Expected Real Live Actions Executed heading");
  assert.ok(
    controlledStart > liveStart,
    "Expected Controlled Local Executors heading after Real Live Actions Executed",
  );
  return {
    liveSection: markdown.slice(liveStart, controlledStart),
    controlledSection: markdown.slice(controlledStart),
  };
}

describe("Smoke harness live gate, timeout propagation, cleanup honesty, and Markdown boundary", () => {
  it("fails herdr_patmat_live under requireLiveHerdr when patmat doctor exits non-zero", async () => {
    const failingDoctor = createHealthyLiveHerdrRunner({
      patmatDoctorResult: failCmd("patmat socket unhealthy"),
    });
    const failedReport = await runSmokeVerification({
      requireLiveHerdr: true,
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: failingDoctor.runner,
      cliRunner: FAST_CLI_RUNNER,
    });

    assert.equal(failedReport.ok, false);
    assert.equal(failedReport.patmatProbe.doctorOk, false);
    const failedStage = failedReport.stages.find(
      (stage) => stage.stage === "herdr_patmat_live",
    );
    assert.ok(failedStage);
    assert.equal(failedStage.ok, false);
    assert.match(failedStage.detail, /patmatDoctorOk=false/);

    const healthy = createHealthyLiveHerdrRunner();
    const okReport = await runSmokeVerification({
      requireLiveHerdr: true,
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: healthy.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(okReport.ok, true);
    assert.equal(okReport.patmatProbe.doctorOk, true);
    assert.equal(
      okReport.stages.find((stage) => stage.stage === "herdr_patmat_live")?.ok,
      true,
    );
  });

  it("preserves timedOut and errorCode in createSpawnLiveRunner and propagates them through createHerdrPatmatPreflightTransport", async () => {
    const execRunner = createSpawnLiveRunner();
    const timedOutRes = execRunner(
      process.execPath,
      ["-e", "setTimeout(() => {}, 5000)"],
      { timeoutMs: 50 },
    );
    assert.equal(timedOutRes.ok, false);
    assert.equal(timedOutRes.timedOut, true);
    assert.equal(timedOutRes.errorCode, "ETIMEDOUT");

    const missingBinRes = execRunner(
      join(tmpdir(), "linear-mode-nonexistent-binary-xyz"),
      [],
    );
    assert.equal(missingBinRes.ok, false);
    assert.equal(missingBinRes.timedOut, false);
    assert.equal(missingBinRes.errorCode, "ENOENT");

    // Verify timedOut=true propagates into createHerdrTransportWithRunner:
    // even if stdout looks like "done" with ok=true, timedOut=true must be treated as timed out.
    const timedOutWait = createHealthyLiveHerdrRunner({
      agentWaitResult: {
        ok: true,
        exitCode: 0,
        stdout: "done",
        stderr: "",
        timedOut: true,
        errorCode: "ETIMEDOUT",
      },
    });
    const timedOutReport = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "codex",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: timedOutWait.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(timedOutReport.ok, false);
    assert.equal(
      timedOutReport.patmatProbe.liveTransportExercise?.ackVerified,
      false,
    );
    assert.equal(
      timedOutReport.patmatProbe.liveTransportExercise?.replyVerified,
      false,
    );

    // Also verify errorCode="ETIMEDOUT" alone (with timedOut=false) propagates cleanly.
    const errorCodeOnlyWait = createHealthyLiveHerdrRunner({
      agentWaitResult: {
        ok: true,
        exitCode: 0,
        stdout: "done",
        stderr: "",
        timedOut: false,
        errorCode: "ETIMEDOUT",
      },
    });
    const errorCodeReport = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "codex",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: errorCodeOnlyWait.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(errorCodeReport.ok, false);
    assert.equal(
      errorCodeReport.patmatProbe.liveTransportExercise?.ackVerified,
      false,
    );
    assert.equal(
      errorCodeReport.patmatProbe.liveTransportExercise?.replyVerified,
      false,
    );
  });

  it("supports --live-patmat-model flag and reports cleanupProbe failures honestly without false dismissed=true", async () => {
    assert.equal(
      parseSmokeArgs([
        "--live-patmat-cli",
        "claude",
        "--live-patmat-model",
        "sonnet",
      ]).livePatmatModel,
      "sonnet",
    );
    assert.equal(
      parseSmokeArgs(["--live-patmat-cli", "claude"]).livePatmatModel,
      undefined,
    );

    const defaultModelHarness = createHealthyLiveHerdrRunner();
    const defaultModelReport = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "codex",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: defaultModelHarness.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(defaultModelReport.ok, true);
    assert.equal(defaultModelHarness.spawnCalls.length, 1);
    const defaultSpawnArgs = defaultModelHarness.spawnCalls[0] ?? [];
    const defaultModelIdx = defaultSpawnArgs.indexOf("--model");
    assert.equal(defaultModelIdx, -1);

    const customModelHarness = createHealthyLiveHerdrRunner();
    const customModelReport = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "codex",
      livePatmatModel: "gpt-5.4",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: customModelHarness.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(customModelReport.ok, true);
    assert.equal(customModelHarness.spawnCalls.length, 1);
    const customSpawnArgs = customModelHarness.spawnCalls[0] ?? [];
    const customModelIdx = customSpawnArgs.indexOf("--model");
    assert.ok(customModelIdx >= 0);
    assert.equal(customSpawnArgs[customModelIdx + 1], "gpt-5.4");

    // Cleanup failure must set dismissed=false, append error to detail, and fail herdr_patmat_live without crashing
    const failedCleanupHarness = createHealthyLiveHerdrRunner({
      omitProbePaneId: true,
      agentWaitResult: okCmd(
        JSON.stringify({ state: "done", reply: "PONG:smoke-live-smoke-run-1" }),
      ),
      onDismiss: () => {
        throw new Error("dismiss socket closed");
      },
    });
    const failedCleanupReport = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "codex",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: failedCleanupHarness.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(failedCleanupReport.ok, false);
    const exercise = failedCleanupReport.patmatProbe.liveTransportExercise;
    assert.equal(exercise?.mode, "live_cli");
    assert.equal(exercise?.spawned, true);
    assert.equal(exercise?.dismissed, false);
    assert.match(exercise?.detail ?? "", /dismissed=false/);
    assert.match(exercise?.detail ?? "", /dismiss socket closed/);
    assert.equal(
      failedCleanupReport.stages.find(
        (stage) => stage.stage === "herdr_patmat_live",
      )?.ok,
      false,
    );

    // Real subprocess non-zero cleanup (patmat dismiss + herdr pane close both return { ok: false } without throwing)
    const nonZeroBothCleanupHarness = createHealthyLiveHerdrRunner({
      onDismiss: () => failCmd("dismiss exited non-zero", { exitCode: 1 }),
      onPaneClose: () => failCmd("pane close refused", { exitCode: 1 }),
    });
    const nonZeroBothReport = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "codex",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: nonZeroBothCleanupHarness.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(nonZeroBothReport.ok, false);
    const nonZeroBothExercise =
      nonZeroBothReport.patmatProbe.liveTransportExercise;
    assert.equal(nonZeroBothExercise?.mode, "live_cli");
    assert.equal(nonZeroBothExercise?.spawned, true);
    assert.equal(nonZeroBothExercise?.dismissed, false);
    assert.match(nonZeroBothExercise?.detail ?? "", /dismissed=false/);
    assert.match(nonZeroBothExercise?.detail ?? "", /pane close refused/);
    assert.equal(
      nonZeroBothReport.stages.find(
        (stage) => stage.stage === "herdr_patmat_live",
      )?.ok,
      false,
    );

    // Real subprocess non-zero patmat dismiss with empty paneId returns { ok: false } without throwing
    const nonZeroEmptyPaneHarness = createHealthyLiveHerdrRunner({
      omitProbePaneId: true,
      agentWaitResult: okCmd(
        JSON.stringify({ state: "done", reply: "PONG:smoke-live-smoke-run-1" }),
      ),
      onDismiss: () => failCmd("dismiss failed with no pane", { exitCode: 1 }),
    });
    const nonZeroEmptyPaneReport = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "codex",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: nonZeroEmptyPaneHarness.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(nonZeroEmptyPaneReport.ok, false);
    const nonZeroEmptyPaneExercise =
      nonZeroEmptyPaneReport.patmatProbe.liveTransportExercise;
    assert.equal(nonZeroEmptyPaneExercise?.mode, "live_cli");
    assert.equal(nonZeroEmptyPaneExercise?.spawned, true);
    assert.equal(nonZeroEmptyPaneExercise?.dismissed, false);
    assert.match(
      nonZeroEmptyPaneExercise?.detail ?? "",
      /dismiss failed with no pane/,
    );
    assert.equal(
      nonZeroEmptyPaneReport.stages.find(
        (stage) => stage.stage === "herdr_patmat_live",
      )?.ok,
      false,
    );
  });

  it("fails closed when --live-patmat-cli is requested without requireLiveHerdr or live Herdr preconditions", async () => {
    const healthy = createHealthyLiveHerdrRunner();

    // 1. livePatmatCli with requireLiveHerdr=false (--allow-offline) must FAIL rather than falling back to zero-quota mock
    const offlineLiveCliReport = await runSmokeVerification({
      requireLiveHerdr: false,
      livePatmatCli: "claude",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: healthy.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(offlineLiveCliReport.ok, false);
    assert.equal(
      offlineLiveCliReport.patmatProbe.liveTransportExercise?.mode,
      "live_cli",
    );
    assert.equal(
      offlineLiveCliReport.patmatProbe.liveTransportExercise?.cli,
      "claude",
    );
    assert.equal(
      offlineLiveCliReport.patmatProbe.liveTransportExercise?.spawned,
      false,
    );
    assert.match(
      offlineLiveCliReport.patmatProbe.liveTransportExercise?.detail ?? "",
      /requireLiveHerdr=false/,
    );
    assert.equal(
      offlineLiveCliReport.stages.find(
        (stage) => stage.stage === "herdr_patmat_live",
      )?.ok,
      false,
    );

    // 2. livePatmatCli outside HERDR_ENV=1 must FAIL as live_cli instead of falling back to real_adapter_zero_quota
    const outsideHerdrLiveCliReport = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "claude",
      env: {},
      liveNotify: false,
      runner: healthy.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(outsideHerdrLiveCliReport.ok, false);
    assert.equal(
      outsideHerdrLiveCliReport.patmatProbe.liveTransportExercise?.mode,
      "live_cli",
    );
    assert.equal(
      outsideHerdrLiveCliReport.patmatProbe.liveTransportExercise?.spawned,
      false,
    );
    assert.match(
      outsideHerdrLiveCliReport.patmatProbe.liveTransportExercise?.detail ?? "",
      /HERDR_ENV/,
    );
    assert.equal(
      outsideHerdrLiveCliReport.stages.find(
        (stage) => stage.stage === "herdr_patmat_live",
      )?.ok,
      false,
    );

    // 3. livePatmatCli when herdr and patmat are unavailable must FAIL with both blockers explained
    const unavailableReport = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "claude",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: () => failCmd("command not found", { exitCode: 127 }),
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(unavailableReport.ok, false);
    assert.equal(
      unavailableReport.patmatProbe.liveTransportExercise?.mode,
      "live_cli",
    );
    assert.equal(
      unavailableReport.patmatProbe.liveTransportExercise?.spawned,
      false,
    );
    assert.match(
      unavailableReport.patmatProbe.liveTransportExercise?.detail ?? "",
      /herdr unavailable/,
    );
    assert.match(
      unavailableReport.patmatProbe.liveTransportExercise?.detail ?? "",
      /patmat unavailable/,
    );

    // 4. livePatmatCli when patmat doctor fails must FAIL closed without spawning patmat
    const failingDoctorLiveCli = createHealthyLiveHerdrRunner({
      patmatDoctorResult: failCmd("patmat socket unhealthy"),
    });
    const failingDoctorLiveCliReport = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "codex",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: failingDoctorLiveCli.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(failingDoctorLiveCliReport.ok, false);
    assert.equal(failingDoctorLiveCliReport.patmatProbe.doctorOk, false);
    assert.equal(failingDoctorLiveCli.spawnCalls.length, 0);
    assert.equal(
      failingDoctorLiveCliReport.patmatProbe.liveTransportExercise?.mode,
      "live_cli",
    );
    assert.equal(
      failingDoctorLiveCliReport.patmatProbe.liveTransportExercise?.cli,
      "codex",
    );
    assert.equal(
      failingDoctorLiveCliReport.patmatProbe.liveTransportExercise?.spawned,
      false,
    );
    assert.match(
      failingDoctorLiveCliReport.patmatProbe.liveTransportExercise?.detail ?? "",
      /patmat doctor failed/,
    );
    assert.equal(
      failingDoctorLiveCliReport.stages.find(
        (stage) => stage.stage === "herdr_patmat_live",
      )?.ok,
      false,
    );
  });

  it("places real_adapter_zero_quota strictly under Controlled Local Executors and live_cli under Real Live Actions Executed", async () => {
    // Default zero-quota mode
    const zeroQuotaHarness = createHealthyLiveHerdrRunner();
    const zeroQuotaReport = await runSmokeVerification({
      requireLiveHerdr: true,
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: zeroQuotaHarness.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(
      zeroQuotaReport.patmatProbe.liveTransportExercise?.mode,
      "real_adapter_zero_quota",
    );
    const zeroQuotaSections = splitMarkdownSections(
      formatSmokeReportMarkdown(zeroQuotaReport),
    );
    assert.equal(
      zeroQuotaSections.liveSection.includes("real_adapter_zero_quota"),
      false,
    );
    assert.equal(
      zeroQuotaSections.liveSection.includes("transport round-trip"),
      false,
    );
    assert.ok(
      zeroQuotaSections.controlledSection.includes("[real_adapter_zero_quota]"),
    );
    assert.ok(
      zeroQuotaSections.controlledSection.includes(
        "HerdrPatmatTransport",
      ),
    );

    // Live CLI mode
    const liveCliHarness = createHealthyLiveHerdrRunner();
    const liveCliReport = await runSmokeVerification({
      requireLiveHerdr: true,
      livePatmatCli: "codex",
      env: { HERDR_ENV: "1" },
      liveNotify: false,
      runner: liveCliHarness.runner,
      cliRunner: FAST_CLI_RUNNER,
    });
    assert.equal(
      liveCliReport.patmatProbe.liveTransportExercise?.mode,
      "live_cli",
    );
    const liveCliSections = splitMarkdownSections(
      formatSmokeReportMarkdown(liveCliReport),
    );
    assert.ok(liveCliSections.liveSection.includes("[live_cli]"));
    assert.ok(liveCliSections.liveSection.includes("transport round-trip"));
    assert.equal(liveCliSections.controlledSection.includes("[live_cli]"), false);
    assert.equal(
      liveCliSections.controlledSection.includes("[real_adapter_zero_quota]"),
      false,
    );

    // Report with undefined liveTransportExercise omits live transport bullet cleanly
    const { liveTransportExercise: _omitted, ...patmatProbeWithoutTransport } =
      zeroQuotaReport.patmatProbe;
    const withoutTransportSections = splitMarkdownSections(
      formatSmokeReportMarkdown({
        ...zeroQuotaReport,
        patmatProbe: patmatProbeWithoutTransport,
      }),
    );
    assert.equal(
      withoutTransportSections.liveSection.includes("transport round-trip"),
      false,
    );
    assert.ok(
      withoutTransportSections.controlledSection.includes(
        "HerdrPatmatTransport",
      ),
    );
  });

  it("fails closed on missing, blank, flag-like, unknown, --flag=value, positional, and orphan model args in parseSmokeArgs and CLI entrypoint", () => {
    assert.deepEqual(
      parseSmokeArgs([
        "--live-patmat-model",
        "gpt-5.4",
        "--live-patmat-cli",
        "codex",
        "--no-live-notify",
        "--allow-offline",
        "--keep-temp",
        "--require-live-herdr",
        "--output-dir",
        "/tmp/smoke-out",
      ]),
      {
        outputDir: "/tmp/smoke-out",
        livePatmatCli: "codex",
        livePatmatModel: "gpt-5.4",
        liveNotify: false,
        requireLiveHerdr: true,
        keepTempDir: true,
      },
    );

    const invalidArgCases: readonly {
      readonly argv: readonly string[];
      readonly expectedMessage: RegExp;
    }[] = [
      {
        argv: ["--live-patmat-cli"],
        expectedMessage: /^Missing value for flag "--live-patmat-cli"$/,
      },
      {
        argv: ["--live-patmat-cli", "--allow-offline"],
        expectedMessage: /^Missing value for flag "--live-patmat-cli"$/,
      },
      {
        argv: ["--live-patmat-cli", "   "],
        expectedMessage: /^Missing value for flag "--live-patmat-cli"$/,
      },
      {
        argv: ["--live-patmat-cli", " --foo"],
        expectedMessage: /^Missing value for flag "--live-patmat-cli"$/,
      },
      {
        argv: ["--live-patmat-model"],
        expectedMessage: /^Missing value for flag "--live-patmat-model"$/,
      },
      {
        argv: ["--live-patmat-cli", "codex", "--live-patmat-model", "--keep-temp"],
        expectedMessage: /^Missing value for flag "--live-patmat-model"$/,
      },
      {
        argv: ["--live-patmat-cli", "codex", "--live-patmat-model", " --foo"],
        expectedMessage: /^Missing value for flag "--live-patmat-model"$/,
      },
      {
        argv: ["--output-dir"],
        expectedMessage: /^Missing value for flag "--output-dir"$/,
      },
      {
        argv: ["--output-dir", ""],
        expectedMessage: /^Missing value for flag "--output-dir"$/,
      },
      {
        argv: ["--output-dir", "--allow-offline"],
        expectedMessage: /^Missing value for flag "--output-dir"$/,
      },
      {
        argv: ["--output-dir", " --out"],
        expectedMessage: /^Missing value for flag "--output-dir"$/,
      },
      {
        argv: ["--unknown"],
        expectedMessage: /Unknown flag "--unknown"/,
      },
      {
        argv: ["-x"],
        expectedMessage: /Unknown flag "-x"/,
      },
      {
        argv: ["--live-patmat-cli=codex"],
        expectedMessage: /--live-patmat-cli=codex/,
      },
      {
        argv: ["--allow-offline=true"],
        expectedMessage: /--allow-offline=true/,
      },
      {
        argv: ["unexpected-positional"],
        expectedMessage: /Unexpected positional argument "unexpected-positional"/,
      },
      {
        argv: ["--allow-offline", "extra-arg"],
        expectedMessage: /Unexpected positional argument "extra-arg"/,
      },
      {
        argv: ["--live-patmat-model", "gpt-5.4"],
        expectedMessage: /--live-patmat-model.*--live-patmat-cli/,
      },
      {
        argv: ["--allow-offline", "--live-patmat-model", "gpt-5.4"],
        expectedMessage: /--live-patmat-model.*--live-patmat-cli/,
      },
    ];

    for (const testCase of invalidArgCases) {
      assert.throws(
        () => parseSmokeArgs(testCase.argv),
        (err: unknown) =>
          err instanceof Error && testCase.expectedMessage.test(err.message),
      );
    }

    const smokeScriptPath = resolve(
      process.cwd(),
      "scripts",
      "smoke-herdr-patmat.ts",
    );
    const execRunner = createSpawnLiveRunner();
    for (const cliCase of [
      {
        argv: ["--live-patmat-cli"],
        expectedMessage: /Missing value for flag "--live-patmat-cli"/,
      },
      {
        argv: ["--live-patmat-cli", "--allow-offline"],
        expectedMessage: /Missing value for flag "--live-patmat-cli"/,
      },
      {
        argv: ["--live-patmat-cli", " --foo"],
        expectedMessage: /Missing value for flag "--live-patmat-cli"/,
      },
      {
        argv: ["--output-dir"],
        expectedMessage: /Missing value for flag "--output-dir"/,
      },
      {
        argv: ["--unknown"],
        expectedMessage: /Unknown flag "--unknown"/,
      },
      {
        argv: ["--live-patmat-cli=codex"],
        expectedMessage: /--live-patmat-cli=codex/,
      },
      {
        argv: ["extra-arg"],
        expectedMessage: /Unexpected positional argument "extra-arg"/,
      },
      {
        argv: ["--live-patmat-model", "gpt-5.4"],
        expectedMessage: /--live-patmat-model.*--live-patmat-cli/,
      },
    ]) {
      const res = execRunner(
        process.execPath,
        [smokeScriptPath, ...cliCase.argv],
        {
          env: { PATH: process.env.PATH },
          timeoutMs: 10_000,
        },
      );
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 1);
      assert.equal(res.stdout, "");
      assert.match(res.stderr, cliCase.expectedMessage);
      assert.equal(res.stderr.includes("\n    at "), false);
    }
  });

  it("createGitBackedSingleTicketRemote handles closePullRequest across uncreated, unknown PR, open with/without comment, and merged PRs", async () => {
    const repo = createTempGitRepo({ defaultBranch: "main" });
    try {
      const baseSha = repo.headSha();
      assert.ok(baseSha !== null);

      // 1. Uncreated PR & unknown PR number remain safe no-ops; open PR closes with and without comment
      const openHarness = createGitBackedSingleTicketRemote({
        workDir: repo.workDir,
        baseSha,
      });
      await openHarness.remote.closePullRequest({ prNumber: 1 });
      assert.equal(await openHarness.remote.getPullRequest(1), undefined);

      const createdOpen = await openHarness.remote.createPullRequest({
        ticketId: "T-smoke-close",
        title: "Smoke close test",
        body: "body",
        headBranch: "feat/smoke-close",
        headSha: baseSha,
        baseBranch: "main",
        baseSha,
        idempotencyKey: "smoke-close-1",
      });
      assert.equal(createdOpen.prNumber, 1);

      // Unknown PR #99 does not close PR #1
      await openHarness.remote.closePullRequest({ prNumber: 99 });
      assert.equal((await openHarness.remote.getPullRequest(1))?.state, "OPEN");
      assert.deepEqual(openHarness.prComments, []);

      // Close PR #1 without comment
      await openHarness.remote.closePullRequest({ prNumber: 1 });
      assert.equal((await openHarness.remote.getPullRequest(1))?.state, "CLOSED");
      assert.deepEqual(openHarness.prComments, []);

      // Close PR #1 with comment records comment
      await openHarness.remote.closePullRequest({
        prNumber: 1,
        comment: "Closing superseded smoke PR",
      });
      assert.equal((await openHarness.remote.getPullRequest(1))?.state, "CLOSED");
      assert.deepEqual(openHarness.prComments, ["Closing superseded smoke PR"]);

      // 2. Merged PR stays MERGED when closePullRequest is called
      execFileSync("git", ["checkout", "-b", "feat/smoke-merge"], {
        cwd: repo.workDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const featureSha = repo.commitFile("smoke.txt", "ok\n", "feat: smoke");
      repo.push("feat/smoke-merge");
      execFileSync("git", ["checkout", "main"], {
        cwd: repo.workDir,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const mergedHarness = createGitBackedSingleTicketRemote({
        workDir: repo.workDir,
        baseSha,
      });
      await mergedHarness.remote.createPullRequest({
        ticketId: "T-smoke-merged",
        title: "Smoke merged test",
        body: "body",
        headBranch: "feat/smoke-merge",
        headSha: featureSha,
        baseBranch: "main",
        baseSha,
        idempotencyKey: "smoke-merge-1",
      });
      const mergedRes = await mergedHarness.remote.mergePullRequest({
        prNumber: 1,
        method: "squash",
        matchHeadCommit: featureSha,
        idempotencyKey: "smoke-merge-exec",
      });
      assert.equal(mergedRes.ok, true);
      assert.equal((await mergedHarness.remote.getPullRequest(1))?.state, "MERGED");

      await mergedHarness.remote.closePullRequest({
        prNumber: 1,
        comment: "Post-merge note",
      });
      assert.equal((await mergedHarness.remote.getPullRequest(1))?.state, "MERGED");
      assert.deepEqual(mergedHarness.prComments, ["Post-merge note"]);
    } finally {
      repo.cleanup();
    }
  });
});
