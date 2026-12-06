import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { LinearModeConfig } from "../src/domain/types.ts";
import {
  buildRoleEnv,
  buildRoleSpawnSpec,
  DispatchValidationError,
  dispatchSubagent,
  formatDispatchTaskTag,
  GITHUB_WRITE_TOKEN_ENV_VARS,
  type HerdrPatmatTransport,
  resolveTierCliArgs,
  type RoleSpawnSpec,
  type SpawnedSubagentHandle,
} from "../src/dispatch/herdr-patmat.ts";
import {
  buildCapabilityMatrix,
  detectTransportMode,
  type NativeSubagentRequest,
  type NativeSubagentRunner,
} from "../src/dispatch/native-fallback.ts";
import { loadRunLedger, openReviewRound } from "../src/ledger/ledger.ts";
import { createSerializedVerificationLock } from "../src/orchestrator/parallel.ts";
import {
  buildUbModeDisciplineContext,
  mergeCumulativeChangeset,
  runSingleTicketLoop,
  type SingleTicketRemoteAdapter,
  type SingleTicketWorkspaceAdapter,
  type UbModeQualityTool,
} from "../src/orchestrator/single-ticket.ts";
import {
  evaluateOptionalModeGate,
  getPlaybookChecklist,
  loadPersistedPlaybookRoutes,
  routeTicketPlaybook,
  validateInvestigationClosure,
} from "../src/playbook/router.ts";
import type { FrozenRunSnapshot } from "../src/preflight/gate.ts";
import { createRunBudgetState } from "../src/state/budget.ts";
import {
  openRunControlPlane,
  type RunControlPlane,
  StaleLeaseEpochError,
} from "../src/state/checkpoint.ts";
import { ensureRunStateDirs } from "../src/state/paths.ts";
import {
  createFakeGh,
  createFakeHerdr,
  createFakePatmat,
  createTempGitRepo,
} from "./helpers/fakes.ts";

function requireDefined<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function parseHandleSeat(fullName: string): string {
  return requireDefined(fullName.split(":")[2], `seatId in "${fullName}"`);
}

function parseHandleAttempt(fullName: string): number {
  return Number(requireDefined(fullName.split(":a")[1], `attempt in "${fullName}"`));
}

function makeBaseEnv(): Record<string, string | undefined> {
  return {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/test-home",
    GH_TOKEN: "ghp_secret_write_token_1234567890",
    GITHUB_TOKEN: "github_pat_secret_write_token_1234567890",
    GH_ENTERPRISE_TOKEN: "ghp_enterprise_secret_1234567890",
    GITHUB_API_TOKEN: "ghp_api_secret_1234567890",
    LINEAR_MODE_LOG: "info",
    EMPTY_UNSET: undefined,
  };
}

function makeFakeTransport(options?: {
  readonly ackMode?: "card" | "reply" | "wrong_tag" | "unacked" | "hang";
  readonly completionMode?: "completed" | "failed" | "timeout" | "hang";
  readonly spawnError?: string;
  readonly replyBody?: string;
}): {
  readonly transport: HerdrPatmatTransport;
  readonly herdr: ReturnType<typeof createFakeHerdr>;
  readonly patmat: ReturnType<typeof createFakePatmat>;
  readonly spawnedSpecs: RoleSpawnSpec[];
  readonly dismissedHandles: SpawnedSubagentHandle[];
  readonly receivedTasks: {
    readonly subject: string;
    readonly body: string;
    readonly formattedTag: string;
  }[];
} {
  const herdr = createFakeHerdr();
  const patmat = createFakePatmat();
  const spawnedSpecs: RoleSpawnSpec[] = [];
  const dismissedHandles: SpawnedSubagentHandle[] = [];
  const receivedTasks: {
    readonly subject: string;
    readonly body: string;
    readonly formattedTag: string;
  }[] = [];
  const ackMode = options?.ackMode ?? "card";
  const completionMode = options?.completionMode ?? "completed";

  const transport: HerdrPatmatTransport = {
    spawn(spec) {
      if (options?.spawnError !== undefined) {
        throw new Error(options.spawnError);
      }
      spawnedSpecs.push(spec);
      const agent = patmat.spawn({
        kind: spec.cli,
        name: spec.name,
        fullName: spec.fullName,
        cwd: spec.cwd,
        role: spec.role,
        creatorPaneId: spec.creatorPaneId,
        args: spec.args,
        env: spec.env,
      });
      herdr.agents.register({
        id: agent.fullName,
        kind: spec.cli,
        paneId: agent.paneId,
        state: "working",
      });
      return {
        agentId: agent.fullName,
        fullName: agent.fullName,
        paneId: agent.paneId,
        creatorPaneId: spec.creatorPaneId,
      };
    },
    sendTask(handle, message) {
      receivedTasks.push({
        subject: message.subject,
        body: message.body,
        formattedTag: message.formattedTag,
      });
      const askId = patmat.ask({
        from: message.from,
        target: handle.fullName,
        subject: message.subject,
        body: message.body,
      });
      if (ackMode === "card") {
        patmat.card({
          agent: handle.fullName,
          doing: `ACK ${message.formattedTag}`,
        });
      } else if (ackMode === "reply") {
        patmat.reply({
          from: handle.fullName,
          target: message.from,
          re: askId,
          body: `ACK ${message.formattedTag}`,
        });
      } else if (ackMode === "wrong_tag") {
        patmat.card({
          agent: handle.fullName,
          doing: "ACK [linear-mode run=other ticket=99 attempt=1 seat=x]",
        });
      }
      return { askId };
    },
    waitForAck(handle, expectedTag, askId, _timeoutMs) {
      if (ackMode === "hang") {
        return new Promise(() => {});
      }
      if (ackMode === "unacked") {
        return { acked: false, timedOut: true };
      }
      const agent = patmat.who().find((a) => a.fullName === handle.fullName);
      if (agent && agent.doing.length > 0) {
        return {
          acked: true,
          source: "patmat_card",
          tagText: agent.doing,
        };
      }
      const reply = patmat.messages.find(
        (m) => m.kind === "reply" && m.re === askId && m.from === handle.fullName,
      );
      if (reply) {
        return {
          acked: true,
          source: "patmat_reply",
          tagText: reply.body,
        };
      }
      return { acked: false, timedOut: true, tagText: expectedTag };
    },
    waitForCompletion(handle, _askId, _timeoutMs) {
      if (completionMode === "hang") {
        return new Promise(() => {});
      }
      if (completionMode === "timeout") {
        return { completed: false, timedOut: true, state: "working" };
      }
      if (completionMode === "failed") {
        herdr.agents.setState(handle.agentId, "blocked");
        return {
          completed: false,
          timedOut: false,
          state: "blocked",
          error: "subagent exited with non-zero status",
        };
      }
      herdr.agents.setState(handle.agentId, "done");
      return {
        completed: true,
        timedOut: false,
        state: "done",
        replyBody: options?.replyBody ?? JSON.stringify({ ok: true }),
      };
    },
    dismiss(handle) {
      dismissedHandles.push(handle);
      patmat.dismiss({
        callerPaneId: handle.creatorPaneId,
        fullName: handle.fullName,
      });
      herdr.panes.close(handle.paneId);
    },
  };

  return {
    transport,
    herdr,
    patmat,
    spawnedSpecs,
    dismissedHandles,
    receivedTasks,
  };
}

describe("Herdr + patmat subagent dispatch & v1 layered trust boundary", () => {
  it("strips GitHub write credentials on non-Coordinator roles and preserves them only on Coordinator", () => {
    const baseEnv = makeBaseEnv();

    for (const role of [
      "Implementer",
      "Verifier",
      "Reviewer",
      "Researcher",
    ] as const) {
      const stripped = buildRoleEnv(role, baseEnv);
      for (const tokenKey of GITHUB_WRITE_TOKEN_ENV_VARS) {
        assert.equal(tokenKey in stripped, false, `${role} must strip ${tokenKey}`);
      }
      assert.equal(stripped.PATH, "/usr/bin:/bin");
      assert.equal(stripped.LINEAR_MODE_LOG, "info");
      assert.equal("EMPTY_UNSET" in stripped, false);
    }

    const coordinatorEnv = buildRoleEnv("Coordinator", baseEnv);
    for (const tokenKey of GITHUB_WRITE_TOKEN_ENV_VARS) {
      assert.equal(coordinatorEnv[tokenKey], baseEnv[tokenKey]);
    }
    assert.equal(baseEnv.GH_TOKEN, "ghp_secret_write_token_1234567890");
  });

  it("builds Reviewer spawn specs with per-CLI read-only sandbox flags and stripped write tokens, while non-Reviewers omit sandbox flags", () => {
    const baseEnv = makeBaseEnv();
    const tag = {
      runId: "run-700",
      ticketId: "ticket-7",
      attempt: 1,
      seat: "rev-1",
    };

    const codexReviewer = buildRoleSpawnSpec({
      role: "Reviewer",
      cli: "codex",
      model: "gpt-5.4",
      afkArgs: ["--full-auto"],
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: tag,
      baseEnv,
    });
    assert.equal(codexReviewer.readOnlySandbox, true);
    assert.equal(codexReviewer.gitHubWriteTokensStripped, true);
    assert.deepEqual(codexReviewer.readOnlySandboxArgs, [
      "--sandbox",
      "read-only",
    ]);
    assert.deepEqual(codexReviewer.args, [
      "--sandbox",
      "read-only",
    ]);
    assert.equal("GH_TOKEN" in codexReviewer.env, false);
    assert.equal(
      codexReviewer.formattedTag,
      "[linear-mode run=run-700 ticket=ticket-7 attempt=1 seat=rev-1]",
    );

    const claudeReviewer = buildRoleSpawnSpec({
      role: "Reviewer",
      cli: "claude",
      model: "claude-opus-4-6",
      afkArgs: "auto",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { ...tag, seat: "rev-2" },
      baseEnv,
    });
    assert.deepEqual(claudeReviewer.readOnlySandboxArgs, [
      "--permission-mode",
      "plan",
    ]);
    assert.deepEqual(claudeReviewer.args, [
      "--permission-mode",
      "plan",
    ]);

    const cursorReviewer = buildRoleSpawnSpec({
      role: "Reviewer",
      cli: "cursor",
      model: "cursor-fast",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { ...tag, seat: "rev-3" },
      baseEnv,
    });
    assert.deepEqual(cursorReviewer.readOnlySandboxArgs, [
      "--mode",
      "read-only",
    ]);

    const genericReviewer = buildRoleSpawnSpec({
      role: "Reviewer",
      cli: "grok",
      model: "grok-4",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { ...tag, seat: "rev-4" },
      baseEnv,
    });
    assert.deepEqual(genericReviewer.readOnlySandboxArgs, [
      "--sandbox",
      "read-only",
    ]);

    const implementer = buildRoleSpawnSpec({
      role: "Implementer",
      cli: "codex",
      model: "gpt-5.4",
      afkArgs: ["--full-auto"],
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { ...tag, seat: "implementer" },
      baseEnv,
    });
    assert.equal(implementer.readOnlySandbox, false);
    assert.equal(implementer.gitHubWriteTokensStripped, true);
    assert.deepEqual(implementer.readOnlySandboxArgs, []);
    assert.deepEqual(implementer.args, ["--full-auto"]);
    assert.equal("GITHUB_TOKEN" in implementer.env, false);

    const coordinator = buildRoleSpawnSpec({
      role: "Coordinator",
      cli: "codex",
      model: "gpt-5.4",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { ...tag, seat: "coordinator" },
      baseEnv,
    });
    assert.equal(coordinator.gitHubWriteTokensStripped, false);
    assert.equal(coordinator.env.GH_TOKEN, baseEnv.GH_TOKEN);
  });

  it("resolves afkArgs ('auto', 'inherit-parent', explicit array) and CLI-aware reasoningBudget in resolveTierCliArgs and buildRoleSpawnSpec", () => {
    // 1. "auto" resolves to per-CLI non-interactive flags + fallback
    assert.deepEqual(resolveTierCliArgs({ cli: "codex", afkArgs: "auto" }), [
      "--full-auto",
    ]);
    assert.deepEqual(resolveTierCliArgs({ cli: "claude", afkArgs: "auto" }), [
      "--dangerously-skip-permissions",
    ]);
    assert.deepEqual(resolveTierCliArgs({ cli: "gemini", afkArgs: "auto" }), [
      "--yolo",
    ]);
    assert.deepEqual(resolveTierCliArgs({ cli: "agy", afkArgs: "auto" }), [
      "--non-interactive",
    ]);
    assert.deepEqual(resolveTierCliArgs({ cli: "grok", afkArgs: "auto" }), [
      "--non-interactive",
    ]);
    assert.deepEqual(resolveTierCliArgs({ cli: "opencode", afkArgs: "auto" }), [
      "--non-interactive",
    ]);

    // 2. "inherit-parent" forwards parentAfkArgs or falls back to []
    assert.deepEqual(
      resolveTierCliArgs(
        { cli: "codex", afkArgs: "inherit-parent" },
        { parentAfkArgs: ["--approval-mode", "full-auto"] },
      ),
      ["--approval-mode", "full-auto"],
    );
    assert.deepEqual(
      resolveTierCliArgs({ cli: "codex", afkArgs: "inherit-parent" }),
      [],
    );

    // 3. Explicit array passes flags verbatim
    assert.deepEqual(
      resolveTierCliArgs({ cli: "codex", afkArgs: ["--yes", "--quiet"] }),
      ["--yes", "--quiet"],
    );

    // 4. reasoningBudget appends CLI-aware effort/budget flags when explicit, inherits parent, and skips 'auto'/undefined
    assert.deepEqual(
      resolveTierCliArgs({
        cli: "codex",
        afkArgs: "auto",
        reasoningBudget: "high",
      }),
      ["--full-auto", "--reasoning-effort", "high"],
    );
    assert.deepEqual(
      resolveTierCliArgs({
        cli: "claude",
        afkArgs: "auto",
        reasoningBudget: "xhigh",
      }),
      ["--dangerously-skip-permissions", "--effort", "xhigh"],
    );
    assert.deepEqual(
      resolveTierCliArgs({
        cli: "gemini",
        afkArgs: "auto",
        reasoningBudget: "medium",
      }),
      ["--yolo", "--thinking-budget", "medium"],
    );
    assert.deepEqual(
      resolveTierCliArgs({
        cli: "agy",
        afkArgs: "auto",
        reasoningBudget: "low",
      }),
      ["--non-interactive", "--reasoning-budget", "low"],
    );
    assert.deepEqual(
      resolveTierCliArgs({
        cli: "opencode",
        afkArgs: "auto",
        reasoningBudget: "none",
      }),
      ["--non-interactive", "--reasoning-effort", "none"],
    );
    assert.deepEqual(
      resolveTierCliArgs({
        cli: "codex",
        afkArgs: "auto",
        reasoningBudget: "auto",
      }),
      ["--full-auto"],
    );
    assert.deepEqual(
      resolveTierCliArgs(
        {
          cli: "codex",
          afkArgs: "inherit-parent",
          reasoningBudget: "inherit-parent",
        },
        {
          parentAfkArgs: ["--parent-afk"],
          parentReasoningBudget: "high",
        },
      ),
      ["--parent-afk", "--reasoning-effort", "high"],
    );
    assert.deepEqual(
      resolveTierCliArgs(
        { cli: "codex", reasoningBudget: "inherit-parent" },
        { parentReasoningBudget: "inherit-parent" },
      ),
      [],
    );

    // 5. buildRoleSpawnSpec propagates resolved afkArgs + reasoningBudget + Reviewer read-only sandbox flags
    const reviewerWithBudget = buildRoleSpawnSpec({
      role: "Reviewer",
      cli: "codex",
      model: "gpt-5.4",
      afkArgs: "auto",
      reasoningBudget: "high",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { runId: "run-700", ticketId: "ticket-7", attempt: 1, seat: "rev-1" },
      baseEnv: makeBaseEnv(),
    });
    assert.deepEqual(reviewerWithBudget.args, [
      "--reasoning-effort",
      "high",
      "--sandbox",
      "read-only",
    ]);

    const inheritedImplementer = buildRoleSpawnSpec({
      role: "Implementer",
      cli: "claude",
      model: "claude-opus-4-6",
      afkArgs: "inherit-parent",
      reasoningBudget: "inherit-parent",
      parentAfkArgs: ["--dangerously-skip-permissions"],
      parentReasoningBudget: "medium",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { runId: "run-700", ticketId: "ticket-7", attempt: 1, seat: "impl" },
      baseEnv: makeBaseEnv(),
    });
    assert.deepEqual(inheritedImplementer.args, [
      "--dangerously-skip-permissions",
      "--effort",
      "medium",
    ]);
  });

  it("validates task tags and spawn spec fields at the boundary", () => {
    assert.throws(
      () =>
        formatDispatchTaskTag({
          runId: "",
          ticketId: "t-7",
          attempt: 1,
          seat: "s-1",
        }),
      DispatchValidationError,
    );
    assert.throws(
      () =>
        formatDispatchTaskTag({
          runId: "run-1",
          ticketId: "t-7",
          attempt: 0,
          seat: "s-1",
        }),
      DispatchValidationError,
    );
    assert.throws(
      () =>
        buildRoleSpawnSpec({
          role: "Implementer",
          cli: " ",
          model: "gpt-5.4",
          cwd: "/tmp/wt",
          creatorPaneId: "w1:p1",
          taskTag: { runId: "r", ticketId: "t", attempt: 1, seat: "impl" },
          baseEnv: {},
        }),
      DispatchValidationError,
    );
  });

  it("rejects non-positive or infinite timeouts before spawning any subagent", async () => {
    const fake = makeFakeTransport();
    const spec = buildRoleSpawnSpec({
      role: "Implementer",
      cli: "codex",
      model: "gpt-5.4",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { runId: "run-1", ticketId: "ticket-7", attempt: 1, seat: "impl" },
      baseEnv: makeBaseEnv(),
    });

    for (const badTimeouts of [
      { ackTimeoutMs: 0, completionTimeoutMs: 100 },
      { ackTimeoutMs: -5, completionTimeoutMs: 100 },
      { ackTimeoutMs: Number.POSITIVE_INFINITY, completionTimeoutMs: 100 },
      { ackTimeoutMs: 50, completionTimeoutMs: 0 },
      { ackTimeoutMs: 50, completionTimeoutMs: Number.NaN },
    ]) {
      const result = await dispatchSubagent({
        spec,
        from: "coordinator",
        subject: "Implement slice",
        prompt: "Do work",
        timeouts: badTimeouts,
        transport: fake.transport,
      });
      assert.equal(result.ok, false);
      assert.equal(result.status, "invalid_timeout");
    }
    assert.equal(fake.spawnedSpecs.length, 0);
  });

  it("tags dispatch, verifies immediate ACK via patmat card or reply, and cleans up handle", async () => {
    const baseEnv = makeBaseEnv();
    const spec = buildRoleSpawnSpec({
      role: "Verifier",
      cli: "codex",
      model: "gpt-5.4",
      cwd: "/tmp/wt/clean",
      creatorPaneId: "w1:p1",
      taskTag: { runId: "run-7", ticketId: "ticket-7", attempt: 2, seat: "ver-1" },
      baseEnv,
    });

    const cardFake = makeFakeTransport({
      ackMode: "card",
      replyBody: '{"verdict":"PASS"}',
    });
    const cardRes = await dispatchSubagent({
      spec,
      from: "coordinator",
      subject: "Verify ticket 7",
      prompt: "Run tests on clean checkout",
      timeouts: { ackTimeoutMs: 1, completionTimeoutMs: 1 },
      transport: cardFake.transport,
    });
    assert.equal(cardRes.ok, true);
    if (cardRes.ok) {
      assert.equal(cardRes.ackSource, "patmat_card");
      assert.equal(cardRes.replyBody, '{"verdict":"PASS"}');
      assert.equal(cardRes.state, "done");
      const firstTask = requireDefined(cardFake.receivedTasks[0], "first task");
      assert.equal(
        firstTask.subject.includes(spec.formattedTag),
        true,
      );
      assert.equal(
        firstTask.body.includes(spec.formattedTag),
        true,
      );
    }
    assert.equal(cardFake.dismissedHandles.length, 1);

    const replyFake = makeFakeTransport({
      ackMode: "reply",
      replyBody: '{"ok":true}',
    });
    const replyRes = await dispatchSubagent({
      spec,
      from: "coordinator",
      subject: "Verify ticket 7",
      prompt: "Run tests",
      timeouts: { ackTimeoutMs: 100, completionTimeoutMs: 200 },
      transport: replyFake.transport,
    });
    assert.equal(replyRes.ok, true);
    if (replyRes.ok) {
      assert.equal(replyRes.ackSource, "patmat_reply");
    }
  });

  it("returns explicit delivery_unacked when ACK is missing, tag-mismatched, or exceeds bounded timeout", async () => {
    const spec = buildRoleSpawnSpec({
      role: "Implementer",
      cli: "codex",
      model: "gpt-5.4",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { runId: "run-7", ticketId: "ticket-7", attempt: 1, seat: "impl" },
      baseEnv: makeBaseEnv(),
    });

    for (const ackMode of ["unacked", "wrong_tag", "hang"] as const) {
      const fake = makeFakeTransport({ ackMode });
      const res = await dispatchSubagent({
        spec,
        from: "coordinator",
        subject: "Implement",
        prompt: "Build feature",
        timeouts: { ackTimeoutMs: 25, completionTimeoutMs: 100 },
        transport: fake.transport,
      });
      assert.equal(res.ok, false, `ackMode=${ackMode} must fail`);
      assert.equal(res.status, "delivery_unacked", `ackMode=${ackMode}`);
      if (!res.ok) {
        assert.equal(
          res.reason.includes(
            ackMode === "wrong_tag"
              ? "matching task tag"
              : "before bounded ACK timeout",
          ),
          true,
          `ackMode=${ackMode} reason=${res.reason}`,
        );
      }
      assert.equal(fake.dismissedHandles.length, 1);
    }
  });

  it("reports spawn_failed, completion_timeout, and execution_failed explicitly within timeout bounds", async () => {
    const spec = buildRoleSpawnSpec({
      role: "Researcher",
      cli: "codex",
      model: "gpt-5.4",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { runId: "run-7", ticketId: "ticket-7", attempt: 1, seat: "res" },
      baseEnv: makeBaseEnv(),
    });

    const spawnFail = makeFakeTransport({ spawnError: "pane limit exceeded" });
    const spawnRes = await dispatchSubagent({
      spec,
      from: "coordinator",
      subject: "Research",
      prompt: "Explore",
      timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 100 },
      transport: spawnFail.transport,
    });
    assert.equal(spawnRes.ok, false);
    assert.equal(spawnRes.status, "spawn_failed");

    const hangComp = makeFakeTransport({ completionMode: "hang" });
    const hangRes = await dispatchSubagent({
      spec,
      from: "coordinator",
      subject: "Research",
      prompt: "Explore",
      timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 25 },
      transport: hangComp.transport,
    });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.status, "completion_timeout");
    assert.equal(hangComp.dismissedHandles.length, 1);

    const execFail = makeFakeTransport({ completionMode: "failed" });
    const failRes = await dispatchSubagent({
      spec,
      from: "coordinator",
      subject: "Research",
      prompt: "Explore",
      timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 100 },
      transport: execFail.transport,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.status, "execution_failed");
    assert.equal(execFail.dismissedHandles.length, 1);
  });
});


function createTestControlPlane(runId: string): {
  readonly stateRoot: string;
  readonly controlPlane: RunControlPlane;
  readonly cleanup: () => void;
} {
  const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-t7-state-"));
  const controlPlane = openRunControlPlane({
    runId,
    stateRoot,
    now: () => "2026-12-04T14:00:00.000Z",
  });
  ensureRunStateDirs(controlPlane.inspect.paths);
  controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
  return {
    stateRoot,
    controlPlane,
    cleanup() {
      rmSync(stateRoot, { recursive: true, force: true });
    },
  };
}

describe("Single-shot persisted 5-Playbook router, optional modes & investigation closure", () => {
  it("routes each of the 5 Playbooks, persists outside worktrees, loads mandatory checklists, and locks against mid-ticket oscillation or drift", () => {
    const env = createTestControlPlane("run-playbook-1");
    try {
      const cases = [
        {
          ticketId: "T-feat",
          title: "Add user export endpoint",
          body: "Deliver CSV export vertical slice",
          labels: ["feature"],
          expected: "feature" as const,
          expectedDoc: "playbooks/feature.md",
          requiresCodePr: true,
        },
        {
          ticketId: "T-bug",
          title: "Crash when parsing empty ledger",
          body: "Reproduce defect and fix root cause",
          labels: ["bug"],
          expected: "bug-fix" as const,
          expectedDoc: "playbooks/bug-fix.md",
          requiresCodePr: true,
        },
        {
          ticketId: "T-ref",
          title: "Refactor state path helper",
          body: "Restructure without behavior change",
          labels: [],
          expected: "refactoring" as const,
          expectedDoc: "playbooks/refactoring.md",
          requiresCodePr: true,
        },
        {
          ticketId: "T-perf",
          title: "Reduce p95 latency in index builder",
          body: "Benchmark throughput bottleneck",
          labels: ["perf-issue"],
          expected: "perf-issue" as const,
          expectedDoc: "playbooks/perf-issue.md",
          requiresCodePr: true,
        },
        {
          ticketId: "T-inv",
          title: "Investigate SQLite WAL contention",
          body: "Produce analysis report with measurements",
          labels: ["investigation"],
          nonCodeInvestigation: true,
          expected: "investigation" as const,
          expectedDoc: "playbooks/investigation.md",
          requiresCodePr: false,
        },
      ];

      for (const tc of cases) {
        const res = routeTicketPlaybook({
          controlPlane: env.controlPlane,
          expectedEpoch: 1,
          ticket: {
            ticketId: tc.ticketId,
            title: tc.title,
            body: tc.body,
            labels: tc.labels,
            ...(tc.nonCodeInvestigation !== undefined
              ? { nonCodeInvestigation: tc.nonCodeInvestigation }
              : {}),
          },
        });
        assert.equal(res.ok, true);
        if (res.ok) {
          assert.equal(res.idempotent, false);
          assert.equal(res.locked, true);
          assert.equal(res.decision.playbook, tc.expected);
          assert.equal(res.decision.checklist.docPath, tc.expectedDoc);
          assert.equal(res.decision.checklist.requiresCodePr, tc.requiresCodePr);
          assert.ok(res.decision.checklist.checklistItems.length >= 3);
        }
      }

      // Re-routing mid-ticket with mutated labels/body returns the locked decision (zero oscillation)
      const reread = routeTicketPlaybook({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticket: {
          ticketId: "T-feat",
          title: "Crash bug regression in export",
          body: "Mutated body attempting to flip to bug-fix",
          labels: ["bug"],
        },
      });
      assert.equal(reread.ok, true);
      if (reread.ok) {
        assert.equal(reread.idempotent, true);
        assert.equal(reread.locked, true);
        assert.equal(reread.decision.playbook, "feature");
      }

      // Explicitly attempting to switch Playbook mid-ticket rejects drift and leaves persisted route untouched
      const drift = routeTicketPlaybook({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticket: {
          ticketId: "T-feat",
          title: "Add user export endpoint",
          body: "Attempt explicit switch",
          explicitPlaybook: "bug-fix",
        },
      });
      assert.equal(drift.ok, false);
      if (!drift.ok) {
        assert.equal(drift.code, "playbook_drift_rejected");
        assert.equal(drift.lockedDecision?.playbook, "feature");
      }

      // Persisted routes file survives outside worktree and matches locked decisions
      const persisted = loadPersistedPlaybookRoutes(env.controlPlane);
      assert.equal(persisted.routes["T-feat"]?.playbook, "feature");
      assert.equal(persisted.routes["T-inv"]?.nonCodeInvestigation, true);

      // Direct checklist lookup covers all 5 Playbooks
      assert.equal(getPlaybookChecklist("perf-issue").playbook, "perf-issue");
    } finally {
      env.cleanup();
    }
  });

  it("keeps arena and hillclimb OFF by default and enables only when trigger + quantitative metric + stop condition + budget cap are all supplied", () => {
    const defaultOff = evaluateOptionalModeGate();
    assert.equal(defaultOff.enabled, false);
    assert.equal(defaultOff.mode, "none");

    const missingTrigger = evaluateOptionalModeGate({
      mode: "arena",
      quantitativeMetric: "error rate %",
      stopCondition: "winner beats baseline by >= 5%",
      budgetCap: { maxIterations: 2, maxSubagentSpawns: 4, maxWallClockMs: 60_000 },
    });
    assert.equal(missingTrigger.enabled, false);
    if (!missingTrigger.enabled) {
      assert.ok(missingTrigger.missingRequirements.includes("explicit_trigger"));
    }

    const missingMetric = evaluateOptionalModeGate({
      mode: "hillclimb",
      triggers: ["perf_optimization"],
      stopCondition: "p95 <= 20ms",
      budgetCap: { maxIterations: 3, maxSubagentSpawns: 6, maxWallClockMs: 60_000 },
    });
    assert.equal(missingMetric.enabled, false);
    if (!missingMetric.enabled) {
      assert.ok(missingMetric.missingRequirements.includes("quantitative_metric"));
    }

    const missingStop = evaluateOptionalModeGate({
      mode: "hillclimb",
      triggers: ["perf_optimization"],
      quantitativeMetric: "p95 latency ms",
      budgetCap: { maxIterations: 3, maxSubagentSpawns: 6, maxWallClockMs: 60_000 },
    });
    assert.equal(missingStop.enabled, false);
    if (!missingStop.enabled) {
      assert.ok(missingStop.missingRequirements.includes("stop_condition"));
    }

    const badBudget = evaluateOptionalModeGate({
      mode: "arena",
      triggers: ["divergent_design"],
      quantitativeMetric: "throughput req/s",
      stopCondition: "2 rounds complete",
      budgetCap: { maxIterations: 0, maxSubagentSpawns: 2, maxWallClockMs: 10_000 },
    });
    assert.equal(badBudget.enabled, false);
    if (!badBudget.enabled) {
      assert.ok(badBudget.missingRequirements.includes("budget_cap"));
    }

    const enabled = evaluateOptionalModeGate({
      mode: "hillclimb",
      triggers: ["perf_optimization", "high_risk"],
      quantitativeMetric: "p95 latency ms",
      stopCondition: "p95 <= 25ms or <1% gain for 2 iterations",
      budgetCap: { maxIterations: 4, maxSubagentSpawns: 8, maxWallClockMs: 120_000 },
    });
    assert.equal(enabled.enabled, true);
    if (enabled.enabled) {
      assert.equal(enabled.mode, "hillclimb");
      assert.equal(enabled.quantitativeMetric, "p95 latency ms");
      assert.equal(enabled.budgetCap.maxIterations, 4);
    }
  });

  it("validates non-code investigation closure on verifiable research evidence without forcing an empty PR", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "linear-mode-inv-art-"));
    try {
      const reportPath = join(tmpDir, "wal-investigation.md");
      writeFileSync(reportPath, "# WAL Contention Analysis\nEvidence...\n", "utf8");

      const valid = validateInvestigationClosure({
        ticketId: "T-inv",
        playbook: "investigation",
        hasCodeChanges: false,
        acceptanceCriteria: ["Identify lock root cause", "Provide mitigation options"],
        artifacts: [
          {
            id: "art-wal-report",
            path: reportPath,
            summary: "Root cause and benchmark traces for WAL lock contention",
            verifiableRefs: ["sqlite3 --version", "evidence/wal-trace.log"],
          },
        ],
        evidenceMapping: {
          "Identify lock root cause": ["art-wal-report"],
          "Provide mitigation options": ["art-wal-report"],
        },
        verifierApproved: true,
        verifyArtifactExists: (p) => existsSync(p),
      });
      assert.equal(valid.ok, true);
      if (valid.ok) {
        assert.equal(valid.canCloseWithoutPr, true);
        assert.equal(valid.prRequired, false);
        assert.deepEqual(valid.verifiedArtifactIds, ["art-wal-report"]);
      }

      // Rejects non-investigation playbook
      const wrongPlaybook = validateInvestigationClosure({
        ticketId: "T-feat",
        playbook: "feature",
        hasCodeChanges: false,
        acceptanceCriteria: ["AC1"],
        artifacts: [
          { id: "a1", path: reportPath, summary: "notes", verifiableRefs: ["ref1"] },
        ],
        evidenceMapping: { AC1: ["a1"] },
        verifierApproved: true,
      });
      assert.equal(wrongPlaybook.ok, false);
      assert.equal(wrongPlaybook.canCloseWithoutPr, false);
      if (!wrongPlaybook.ok) {
        assert.equal(wrongPlaybook.code, "not_investigation_playbook");
      }

      // Rejects investigation ticket that actually has code changes (must open PR)
      const withCode = validateInvestigationClosure({
        ticketId: "T-inv",
        playbook: "investigation",
        hasCodeChanges: true,
        acceptanceCriteria: ["AC1"],
        artifacts: [
          { id: "a1", path: reportPath, summary: "notes", verifiableRefs: ["ref1"] },
        ],
        evidenceMapping: { AC1: ["a1"] },
        verifierApproved: true,
      });
      assert.equal(withCode.ok, false);
      if (!withCode.ok) {
        assert.equal(withCode.code, "code_changes_require_pr");
      }

      // Rejects missing artifact on disk
      const missingFile = validateInvestigationClosure({
        ticketId: "T-inv",
        playbook: "investigation",
        hasCodeChanges: false,
        acceptanceCriteria: ["AC1"],
        artifacts: [
          {
            id: "a1",
            path: join(tmpDir, "missing.md"),
            summary: "notes",
            verifiableRefs: ["ref1"],
          },
        ],
        evidenceMapping: { AC1: ["a1"] },
        verifierApproved: true,
        verifyArtifactExists: (p) => existsSync(p),
      });
      assert.equal(missingFile.ok, false);
      if (!missingFile.ok) {
        assert.equal(missingFile.code, "missing_research_artifact");
      }

      // Rejects unmapped acceptance criteria and unapproved verifier
      const unmapped = validateInvestigationClosure({
        ticketId: "T-inv",
        playbook: "investigation",
        hasCodeChanges: false,
        acceptanceCriteria: ["AC1", "AC2"],
        artifacts: [
          { id: "a1", path: reportPath, summary: "notes", verifiableRefs: ["ref1"] },
        ],
        evidenceMapping: { AC1: ["a1"] },
        verifierApproved: true,
      });
      assert.equal(unmapped.ok, false);
      if (!unmapped.ok) {
        assert.equal(unmapped.code, "unverified_acceptance_criteria");
      }

      const unapproved = validateInvestigationClosure({
        ticketId: "T-inv",
        playbook: "investigation",
        hasCodeChanges: false,
        acceptanceCriteria: ["AC1"],
        artifacts: [
          { id: "a1", path: reportPath, summary: "notes", verifiableRefs: ["ref1"] },
        ],
        evidenceMapping: { AC1: ["a1"] },
        verifierApproved: false,
      });
      assert.equal(unapproved.ok, false);
      if (!unapproved.ok) {
        assert.equal(unapproved.code, "acceptance_not_verified");
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});


function makeTestConfig(): LinearModeConfig {
  return {
    schemaVersion: 1,
    roles: {
      Coordinator: {
        primary: { cli: "codex", model: "gpt-5.4", reasoningBudget: "high", afkArgs: ["--full-auto"], vendor: "openai" },
        secondary: { cli: "claude", model: "claude-opus-4-6", reasoningBudget: "high", afkArgs: "auto", vendor: "anthropic" },
      },
      Researcher: {
        primary: { cli: "codex", model: "gpt-5.4", reasoningBudget: "medium", afkArgs: ["--full-auto"], vendor: "openai" },
        secondary: { cli: "grok", model: "grok-4", reasoningBudget: "medium", afkArgs: "auto", vendor: "xai" },
      },
      Implementer: {
        primary: { cli: "codex", model: "gpt-5.4", reasoningBudget: "high", afkArgs: ["--full-auto"], vendor: "openai" },
        secondary: { cli: "claude", model: "claude-sonnet-4-6", reasoningBudget: "high", afkArgs: "auto", vendor: "anthropic" },
      },
      Reviewer: [
        {
          seatId: "rev-openai",
          primary: { cli: "codex", model: "gpt-5.4", reasoningBudget: "high", afkArgs: ["--full-auto"], vendor: "openai" },
          secondary: { cli: "grok", model: "grok-4", reasoningBudget: "high", afkArgs: "auto", vendor: "xai" },
        },
        {
          seatId: "rev-anthropic",
          primary: { cli: "claude", model: "claude-opus-4-6", reasoningBudget: "high", afkArgs: "auto", vendor: "anthropic" },
          secondary: { cli: "cursor", model: "cursor-fast", reasoningBudget: "medium", afkArgs: "auto", vendor: "cursor" },
        },
      ],
      Verifier: [
        {
          seatId: "ver-clean",
          primary: { cli: "codex", model: "gpt-5.4", reasoningBudget: "medium", afkArgs: ["--full-auto"], vendor: "openai" },
          secondary: { cli: "grok", model: "grok-4", reasoningBudget: "medium", afkArgs: "auto", vendor: "xai" },
        },
      ],
    },
    redLine: {
      categoryRules: {
        auth_permissions_secrets: "require_spec",
        destructive_db_migration: "require_spec",
        production_deploy_pipeline: "require_spec",
        breaking_external_api: "require_spec",
        new_paid_dependency: "require_spec",
      },
      absoluteProtectedPaths: ["secrets/**", ".github/CODEOWNERS"],
      customRules: {},
      blockWorkflowChanges: true,
    },
    modelAliases: {},
    cliDefaultModels: {},
  };
}

function makeFrozenSnapshot(
  config: LinearModeConfig,
  baseSha: string,
  overrides?: Partial<FrozenRunSnapshot>,
): FrozenRunSnapshot {
  return {
    schemaVersion: 1,
    snapshotHash: "a".repeat(64),
    frozenAt: "2026-12-04T14:00:00.000Z",
    repoId: "x9ggg/linear-mode",
    baseBranch: "main",
    baseSha,
    specId: "spec-1",
    specSnapshotHash: "b".repeat(64),
    executionMode: "full_auto",
    integrationBranchMode: "per_ticket_pr",
    degraded: false,
    degradedReasons: [],
    authorizedWrites: ["push_branch", "create_pr", "comment_pr", "merge_pr"],
    effectiveRedLine: config.redLine,
    confirmedRedLineRelaxations: [],
    budgets: {
      runWallClockMs: 600_000,
      ticketWallClockMs: 300_000,
      maxSubagentSpawns: 30,
      maxFixRounds: 3,
    },
    skillSnapshot: [],
    modelSnapshot: [],
    blockedCapabilities: [],
    ...overrides,
  };
}

function makeRemoteAdapter(
  gh: ReturnType<typeof createFakeGh>,
  baseSha: string,
  options?: {
    readonly ciChecks?: readonly {
      readonly name: string;
      readonly conclusion: "success" | "failure" | "skipped" | "pending";
      readonly trustedSource?: boolean;
    }[];
  },
): {
  readonly remote: SingleTicketRemoteAdapter;
  readonly closedIssues: { readonly ticketId: string; readonly artifactIds: readonly string[] }[];
  readonly mergeCommands: { readonly prNumber: number; readonly matchHeadCommit: string }[];
  readonly createdPrNumbers: number[];
} {
  const closedIssues: { readonly ticketId: string; readonly artifactIds: readonly string[] }[] = [];
  const mergeCommands: { readonly prNumber: number; readonly matchHeadCommit: string }[] = [];
  const createdPrNumbers: number[] = [];
  const ciChecks = options?.ciChecks ?? [
    { name: "unit-tests", conclusion: "success" as const, trustedSource: true },
  ];

  const remote: SingleTicketRemoteAdapter = {
    createPullRequest(input) {
      const pr = gh.createPr({
        title: input.title,
        body: input.body,
        headBranch: input.headBranch,
        headSha: input.headSha,
        baseBranch: input.baseBranch,
        baseSha: input.baseSha,
      });
      gh.setCheckRuns(pr.number, ciChecks);
      createdPrNumbers.push(pr.number);
      return {
        prNumber: pr.number,
        headSha: pr.headSha,
        url: `https://github.com/x9ggg/linear-mode/pull/${pr.number}`,
      };
    },
    updatePullRequestHead(input) {
      gh.updatePrHead(input.prNumber, input.headSha);
    },
    commentPullRequest(prNumber, body) {
      gh.commentPr(prNumber, body);
    },
    closeTicketIssue(input) {
      closedIssues.push({ ticketId: input.ticketId, artifactIds: input.artifactIds });
    },
    getPullRequest(prNumber) {
      const pr = gh.viewPr(prNumber);
      if (!pr) return undefined;
      return {
        prNumber: pr.number,
        headBranch: pr.headBranch,
        headSha: pr.headSha,
        baseBranch: pr.baseBranch,
        baseRefOid: gh.getBaseSha(pr.baseBranch) ?? baseSha,
        state: pr.state,
        mergeable: pr.mergeable,
        checks: pr.checks.map((c) => ({
          name: c.name,
          conclusion: c.conclusion,
          trustedSource: c.trustedSource !== false,
        })),
      };
    },
    mergePullRequest(command) {
      mergeCommands.push({
        prNumber: command.prNumber,
        matchHeadCommit: command.matchHeadCommit,
      });
      const res = gh.mergePr(command.prNumber, {
        method: command.method,
        matchHeadCommit: command.matchHeadCommit,
      });
      if (!res.ok) {
        return { ok: false, error: res.error ?? "merge failed" };
      }
      if (res.state === "QUEUED") {
        return { ok: true, state: "QUEUED" };
      }
      const pr = requireDefined(gh.viewPr(command.prNumber), "merged PR");
      return {
        ok: true,
        state: "MERGED",
        mergeCommitSha: requireDefined(pr.mergeCommitSha, "mergeCommitSha"),
      };
    },
    getMergeStatus(prNumber) {
      const pr = gh.viewPr(prNumber);
      if (!pr) return undefined;
      return {
        prNumber: pr.number,
        state: pr.state,
        baseBranch: pr.baseBranch,
        headSha: pr.headSha,
        ...(pr.mergeCommitSha !== undefined
          ? { mergeCommitSha: pr.mergeCommitSha }
          : {}),
      };
    },
  };

  return { remote, closedIssues, mergeCommands, createdPrNumbers };
}

describe("ub-mode discipline & Single-Ticket end-to-end autonomous loop", () => {
  it("enforces repo standards precedence and degrades gracefully when crapper/dryer/mutator are absent without false Circuit Breaker", () => {
    const installedTools = new Set<UbModeQualityTool>(["crapper"]);
    const ctx = buildUbModeDisciplineContext({
      repoExplicitStandards: ["AGENTS.md", "docs/coding-style.md"],
      toolProbe: { isInstalled: (tool) => installedTools.has(tool) },
    });

    assert.deepEqual(ctx.precedence, [
      "repo_explicit_standards",
      "ub_mode_baseline",
    ]);
    assert.deepEqual(ctx.repoExplicitStandards, [
      "AGENTS.md",
      "docs/coding-style.md",
    ]);
    assert.equal(ctx.triggerCircuitBreakerOnMissingTools, false);
    assert.equal(ctx.requireUnslop, true);
    assert.equal(ctx.requireRedundantCommentCleanup, true);
    assert.equal(ctx.requireActionReasonLog, true);
    assert.equal(ctx.landingPolicy, "branch_pr_merge_gate_only");
    assert.equal(ctx.forbidDirectDefaultBranchPush, true);

    const byTool = new Map(ctx.tools.map((t) => [t.tool, t]));
    assert.equal(byTool.get("crapper")?.mode, "run_tool");
    assert.equal(byTool.get("dryer")?.mode, "principle_fallback");
    assert.equal(byTool.get("mutator")?.mode, "principle_fallback");
    for (const resolution of ctx.tools) {
      assert.equal(resolution.triggerCircuitBreaker, false);
    }
  });

  it("runs a full E2E single-ticket loop with Round-1 blocking defect -> Implementer fix -> Round-2 blind Review + clean Verification PASS -> SHA-bound Merge Gate -> MERGED reconcile -> safe worktree cleanup & surviving external ledger/evidence", async () => {
    const repo = createTempGitRepo();
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-e2e-state-"));
    const worktreesDir = mkdtempSync(join(tmpdir(), "linear-mode-e2e-wt-"));
    try {
      const runId = "run-e2e-7";
      const ticketId = "ticket-7";
      const baseSha = requireDefined(repo.headSha(), "repo HEAD sha");
      const config = makeTestConfig();
      const snapshot = makeFrozenSnapshot(config, baseSha);
      const controlPlane = openRunControlPlane({
        runId,
        stateRoot,
        worktreePaths: [repo.workDir, worktreesDir],
        now: () => "2026-12-04T14:10:00.000Z",
      });
      const paths = controlPlane.inspect.paths;
      ensureRunStateDirs(paths);
      controlPlane.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        budget: createRunBudgetState({
          limits: {
            maxRunWallClockMs: 600_000,
            maxRunSubagentSpawns: 30,
            maxTicketWallClockMs: 300_000,
            maxTicketSubagentSpawns: 20,
          },
          startedAtMs: 1_000,
        }),
      });

      const gh = createFakeGh();
      const { remote, mergeCommands } = makeRemoteAdapter(gh, baseSha);
      const herdr = createFakeHerdr();
      const patmat = createFakePatmat();

      let ticketWorktreePath = "";
      let ticketBranchName = "";
      const deletedBranches: string[] = [];

      const workspace: SingleTicketWorkspaceAdapter = {
        repoDir: repo.workDir,
        prepareTicketWorktree({ ticketId: tid, baseBranch }) {
          ticketBranchName = `ticket/${tid}-impl`;
          ticketWorktreePath = join(worktreesDir, `${tid}-wt`);
          repo.createWorktree(ticketWorktreePath, ticketBranchName, baseBranch);
          return {
            worktreePath: ticketWorktreePath,
            branchName: ticketBranchName,
            registeredWorktree: {
              runId,
              worktreePath: ticketWorktreePath,
              ticketId: tid,
            },
          };
        },
        prepareVerifierCheckout({ headSha, round, seatId }) {
          return {
            cwd: join(worktreesDir, `clean-r${round}-${seatId}`),
            checkoutState: {
              checkoutSha: headSha,
              isClean: true,
              stagedFiles: [],
              unstagedFiles: [],
              untrackedFiles: [],
              isImplementerWorktree: false,
            },
          };
        },
        cleanupExecutor: {
          deleteRemoteBranch(branchName) {
            deletedBranches.push(branchName);
            return { ok: true };
          },
          inspectWorktreeDirty() {
            return { dirty: false, entries: [] };
          },
          removeWorktree(wtPath) {
            repo.removeWorktree(wtPath);
            return { ok: true };
          },
        },
      };

      const spawnedSpecs: RoleSpawnSpec[] = [];
      const seenPrompts: {
        readonly role: string;
        readonly seat: string;
        readonly subject: string;
        readonly body: string;
      }[] = [];
      let currentCandidateSha = "";
      let round1Sha = "";
      let round2Sha = "";
      let evidenceFileRound2 = "";

      const transport: HerdrPatmatTransport = {
        spawn(spec) {
          spawnedSpecs.push(spec);
          const agent = patmat.spawn({
            kind: spec.cli,
            name: spec.name,
            fullName: spec.fullName,
            cwd: spec.cwd,
            role: spec.role,
            creatorPaneId: spec.creatorPaneId,
            args: spec.args,
            env: spec.env,
          });
          herdr.agents.register({
            id: agent.fullName,
            kind: spec.cli,
            paneId: agent.paneId,
            state: "working",
          });
          return {
            agentId: agent.fullName,
            fullName: agent.fullName,
            paneId: agent.paneId,
            creatorPaneId: spec.creatorPaneId,
          };
        },
        sendTask(handle, message) {
          const askId = patmat.ask({
            from: message.from,
            target: handle.fullName,
            subject: message.subject,
            body: message.body,
          });
          patmat.card({
            agent: handle.fullName,
            doing: `ACK ${message.formattedTag}`,
          });
          const spec = requireDefined(
            spawnedSpecs.find((s) => s.fullName === handle.fullName),
            `spawn spec for ${handle.fullName}`,
          );
          seenPrompts.push({
            role: spec.role,
            seat: spec.taskTag.seat,
            subject: message.subject,
            body: message.body,
          });
          return { askId };
        },
        waitForAck(handle) {
          const agent = patmat.who().find((a) => a.fullName === handle.fullName);
          return {
            acked: true,
            source: "patmat_card",
            tagText: agent?.doing ?? "",
          };
        },
        waitForCompletion(handle) {
          const spec = requireDefined(
            spawnedSpecs.find((s) => s.fullName === handle.fullName),
            `spawn spec for ${handle.fullName}`,
          );
          herdr.agents.setState(handle.agentId, "done");

          if (spec.role === "Researcher") {
            const notesPath = join(paths.evidenceDir, "research-notes.md");
            writeFileSync(notesPath, "# Research Notes\nInterface design ready.\n", "utf8");
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                researchNotesPath: notesPath,
                interfaceDesignSummary: "Pure router + dispatch transport + loop",
              }),
            };
          }

          if (spec.role === "Implementer") {
            if (spec.taskTag.attempt === 1) {
              round1Sha = repo.commitFile(
                "src/feature.ts",
                "export const answer = 41;\n",
                "feat: initial candidate slice",
                ticketWorktreePath,
              );
              currentCandidateSha = round1Sha;
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  headBranch: ticketBranchName,
                  headSha: round1Sha,
                  changeset: [
                    { status: "added", path: "src/feature.ts", diffContent: "+export const answer = 41;" },
                  ],
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [
                    { action: "implement_initial", reason: "Delivered initial TDD vertical slice" },
                  ],
                }),
              };
            }
            round2Sha = repo.commitFile(
              "src/feature.ts",
              "export const answer = 42;\n",
              "fix: return 42 to satisfy acceptance criterion",
              ticketWorktreePath,
            );
            currentCandidateSha = round2Sha;
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                headBranch: ticketBranchName,
                headSha: round2Sha,
                changeset: [
                  { status: "modified", path: "src/feature.ts", diffContent: "+export const answer = 42;" },
                ],
                unslopCompleted: true,
                redundantCommentsCleaned: true,
                actionLog: [
                  { action: "fix_round_1", reason: "Fixed blocking defect def-1 from Round 1" },
                ],
              }),
            };
          }

          const round = spec.taskTag.attempt;
          if (spec.role === "Reviewer") {
            if (round === 1 && spec.taskTag.seat === "rev-openai") {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId,
                  ticketId,
                  round: 1,
                  headSha: currentCandidateSha,
                  seatId: spec.taskTag.seat,
                  role: "Reviewer",
                  verdict: "FAIL",
                  summary: "Found off-by-one answer (41 instead of 42); leaked GH_TOKEN=ghp_should_redact_12345678",
                  defects: [
                    {
                      id: "def-1",
                      gate: "spec_fit",
                      premise: "answer returns 41",
                      severity: "blocking",
                      summary: "Expected answer to equal 42",
                      filePath: "src/feature.ts",
                      line: 1,
                      recommendation: "Update answer to 42",
                    },
                  ],
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId,
                round,
                headSha: currentCandidateSha,
                seatId: spec.taskTag.seat,
                role: "Reviewer",
                verdict: "PASS",
                summary: `Round ${round} static review passed cleanly`,
                defects: [],
              }),
            };
          }

          const evidencePath = join(paths.evidenceDir, `round-${round}-verify.log`);
          if (round === 2) {
            mkdirSync(dirname(evidencePath), { recursive: true });
            writeFileSync(evidencePath, `round=${round} sha=${currentCandidateSha} OK\n`, "utf8");
            evidenceFileRound2 = evidencePath;
          }
          return {
            completed: true,
            timedOut: false,
            state: "done",
            replyBody: JSON.stringify({
              runId,
              ticketId,
              round,
              headSha: currentCandidateSha,
              seatId: spec.taskTag.seat,
              role: "Verifier",
              verdict: "PASS",
              summary: `Clean checkout verification passed on round ${round}`,
              defects: [],
              evidence: {
                checkoutSha: currentCandidateSha,
                cleanCheckout: true,
                commands: [
                  {
                    command: "node --test tests/feature.test.ts",
                    exitCode: 0,
                    artifactRefs: [evidencePath],
                  },
                ],
              },
            }),
          };
        },
        dismiss(handle) {
          patmat.dismiss({
            callerPaneId: handle.creatorPaneId,
            fullName: handle.fullName,
          });
          herdr.panes.close(handle.paneId);
        },
      };

      const result = await runSingleTicketLoop({
        snapshot,
        config,
        controlPlane,
        expectedEpoch: 1,
        creatorPaneId: "w1:p1",
        baseEnv: makeBaseEnv(),
        ticket: {
          ticketId,
          title: "Add feature answer constant",
          body: "Implement feature vertical slice returning 42",
          labels: ["feature"],
          acceptanceCriteria: ["answer equals 42"],
        },
        ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
        timeouts: { ackTimeoutMs: 100, completionTimeoutMs: 500 },
        transport,
        remote,
        workspace,
        toolProbe: { isInstalled: (tool) => tool !== "mutator" },
        repoExplicitStandards: ["AGENTS.md"],
        nowMs: () => 2_000,
      });

      assert.equal(result.status, "merged");
      if (result.status !== "merged") return;

      assert.equal(result.prCreated, true);
      assert.equal(result.playbook, "feature");
      assert.equal(result.roundsExecuted, 2);
      assert.equal(result.fixRoundsUsed, 1);
      assert.equal(result.headSha, round2Sha);
      assert.equal(result.unlockDownstream, true);
      assert.equal(result.reconciliation.status, "merged");
      assert.equal(result.cleanup.ok, true);
      assert.equal(result.cleanup.worktreeRemoved, true);
      assert.equal(result.cleanup.branchDeleted, true);
      assert.equal(result.cleanup.ledgerIntact, true);
      assert.equal(result.cleanup.evidenceIntact, true);

      // Worktree is actually removed while external ledger & evidence survive!
      assert.equal(existsSync(ticketWorktreePath), false);
      assert.equal(existsSync(paths.ledgerFile), true);
      assert.equal(existsSync(evidenceFileRound2), true);
      assert.deepEqual(deletedBranches, [ticketBranchName]);

      // Merge Gate executed with exact Round-2 headSha (never Round-1 SHA)
      assert.equal(mergeCommands.length, 1);
      assert.equal(
        requireDefined(mergeCommands[0], "first merge command").matchHeadCommit,
        round2Sha,
      );
      assert.notEqual(round1Sha, round2Sha);

      // Authoritative Run Ledger contains both rounds with exact SHAs
      const ledger = loadRunLedger(controlPlane);
      assert.equal(ledger.rounds.length, 2);
      assert.equal(requireDefined(ledger.rounds[0], "round 1").status, "failed");
      assert.equal(requireDefined(ledger.rounds[1], "round 2").status, "passed");

      // Redacted PR comments were mirrored without leaking secrets
      const pr = requireDefined(gh.viewPr(result.prNumber), "created PR");
      assert.equal(pr.comments.length, 2);
      const firstComment = requireDefined(pr.comments[0], "first PR comment");
      assert.equal(firstComment.includes("ghp_should_redact_12345678"), false);
      assert.equal(firstComment.includes("[REDACTED:"), true);

      // Trust boundaries enforced on EVERY subagent spawn
      for (const spec of spawnedSpecs) {
        assert.equal(spec.gitHubWriteTokensStripped, true);
        assert.equal("GH_TOKEN" in spec.env, false);
        assert.equal("GITHUB_TOKEN" in spec.env, false);
        if (spec.role === "Reviewer") {
          assert.equal(spec.readOnlySandbox, true);
          assert.ok(spec.readOnlySandboxArgs.length > 0);
        } else {
          assert.equal(spec.readOnlySandbox, false);
        }
      }

      // Round 2 Reviewer prompt carries prior regression checklist without sibling reviewer IDs
      const round2AnthropicPrompt = requireDefined(
        seenPrompts.find(
          (p) => p.role === "Reviewer" && p.seat === "rev-anthropic" && p.body.includes("attempt=2"),
        ),
        "round 2 rev-anthropic prompt",
      );
      assert.equal(round2AnthropicPrompt.body.includes("def-1"), true);
      assert.equal(round2AnthropicPrompt.body.includes("rev-openai"), false);

      // Playbook persisted outside worktrees, PR url recorded in intent journal, & subjects match attempts
      assert.equal(loadPersistedPlaybookRoutes(controlPlane).routes[ticketId]?.playbook, "feature");
      assert.deepEqual(result.ubModeDiscipline.repoExplicitStandards, ["AGENTS.md"]);
      assert.ok(result.actionLog.length >= 6);
      const createPrIntent = controlPlane.inspect.intents().intents.find(
        (entry) => entry.kind === "create_pr",
      );
      assert.ok(createPrIntent && createPrIntent.status === "committed");
      if (createPrIntent && createPrIntent.status === "committed" && createPrIntent.remoteRef.kind === "create_pr") {
        assert.equal(
          createPrIntent.remoteRef.url,
          `https://github.com/x9ggg/linear-mode/pull/${result.prNumber}`,
        );
      }
      const implPrompts = seenPrompts.filter((p) => p.role === "Implementer");
      assert.equal(implPrompts.length, 2);
      assert.ok(
        requireDefined(implPrompts[0], "first impl prompt").subject.includes(
          "Implement ticket-7",
        ),
      );
      assert.ok(
        requireDefined(implPrompts[1], "second impl prompt").subject.includes(
          "Fix round 1 for ticket-7",
        ),
      );
    } finally {
      repo.cleanup();
      rmSync(stateRoot, { recursive: true, force: true });
      rmSync(worktreesDir, { recursive: true, force: true });
    }
  });

  it("closes non-code investigation tickets on verifiable research evidence with ZERO PR created", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-inv-e2e-"));
    try {
      const runId = "run-inv-1";
      const ticketId = "ticket-inv-1";
      const baseSha = "0".repeat(40);
      const config = makeTestConfig();
      const snapshot = makeFrozenSnapshot(config, baseSha);
      const controlPlane = openRunControlPlane({
        runId,
        stateRoot,
        now: () => "2026-12-04T14:20:00.000Z",
      });
      const paths = controlPlane.inspect.paths;
      ensureRunStateDirs(paths);
      controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

      const gh = createFakeGh();
      const { remote, closedIssues, createdPrNumbers, mergeCommands } =
        makeRemoteAdapter(gh, baseSha);
      const spawnedRoles: string[] = [];
      const reportPath = join(paths.evidenceDir, "investigation-report.md");

      const transport: HerdrPatmatTransport = {
        spawn(spec) {
          spawnedRoles.push(spec.role);
          return {
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p20",
            creatorPaneId: spec.creatorPaneId,
          };
        },
        sendTask() {
          return { askId: "ask-inv" };
        },
        waitForAck(_handle, expectedTag) {
          return { acked: true, source: "patmat_card", tagText: `ACK ${expectedTag}` };
        },
        waitForCompletion(handle) {
          if (handle.fullName.includes(":researcher:")) {
            writeFileSync(reportPath, "# Cache Eviction Findings\n", "utf8");
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                researchNotesPath: reportPath,
                interfaceDesignSummary: "No code changes required; recommendation documented",
                hasCodeChanges: false,
                artifacts: [
                  {
                    id: "art-cache-study",
                    path: reportPath,
                    summary: "Measured eviction latency across 3 workloads",
                    verifiableRefs: ["bench/cache-trace.json"],
                  },
                ],
                evidenceMapping: {
                  "Measure baseline cache hit rate": ["art-cache-study"],
                },
              }),
            };
          }
          return {
            completed: true,
            timedOut: false,
            state: "done",
            replyBody: JSON.stringify({
              approved: true,
              summary: "Verified cache study artifact exists and satisfies criterion",
            }),
          };
        },
      };

      const workspace: SingleTicketWorkspaceAdapter = {
        repoDir: "/tmp/mock-inv-repo",
        prepareTicketWorktree() {
          throw new Error("Non-code investigation must not create code worktree");
        },
        prepareVerifierCheckout() {
          throw new Error("Non-code investigation must not create code checkout");
        },
        verifyArtifactExists: (p) => existsSync(p),
        cleanupExecutor: {
          deleteRemoteBranch: () => ({ ok: true }),
          inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
          removeWorktree: () => ({ ok: true }),
        },
      };

      const result = await runSingleTicketLoop({
        snapshot,
        config,
        controlPlane,
        expectedEpoch: 1,
        creatorPaneId: "w1:p1",
        baseEnv: makeBaseEnv(),
        ticket: {
          ticketId,
          title: "Investigate cache eviction spikes",
          body: "Non-code spike to produce verifiable evidence report",
          labels: ["investigation"],
          nonCodeInvestigation: true,
          acceptanceCriteria: ["Measure baseline cache hit rate"],
        },
        ci: { mode: "none", noCiAccepted: true },
        timeouts: { ackTimeoutMs: 100, completionTimeoutMs: 500 },
        transport,
        remote,
        workspace,
        toolProbe: { isInstalled: () => false },
      });

      assert.equal(result.status, "closed_investigation");
      if (result.status === "closed_investigation") {
        assert.equal(result.prCreated, false);
        assert.equal(result.closure.canCloseWithoutPr, true);
        assert.equal(result.unlockDownstream, true);
      }
      assert.deepEqual(spawnedRoles, ["Researcher", "Verifier"]);
      assert.equal(createdPrNumbers.length, 0);
      assert.equal(mergeCommands.length, 0);
      assert.equal(closedIssues.length, 1);
      assert.equal(requireDefined(closedIssues[0], "closed issue").ticketId, ticketId);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("blocks pre-side-effect Red Line violations, enforces Attack the Premise + max fix cap Circuit Breaker, and supports candidate_pr_only mode", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-guards-"));
    try {
      const baseSha = "0".repeat(40);
      const config = makeTestConfig();

      // 1. Pre-side-effect Red Line violation triggers Ticket Circuit Breaker BEFORE PR creation
      {
        const runId = "run-redline-block";
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-04T14:30:00.000Z",
        });
        ensureRunStateDirs(controlPlane.inspect.paths);
        controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
        const gh = createFakeGh();
        const { remote, createdPrNumbers } = makeRemoteAdapter(gh, baseSha);

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p30",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-rl" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion(handle) {
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "notes.md",
                  interfaceDesignSummary: "design",
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                headBranch: "ticket/t-rl",
                headSha: "1".repeat(40),
                changeset: [
                  {
                    status: "modified",
                    path: "secrets/prod.env",
                    diffContent: "+API_KEY=bad",
                  },
                ],
                unslopCompleted: true,
                redundantCommentsCleaned: true,
                actionLog: [{ action: "edit", reason: "touch secret" }],
              }),
            };
          },
        };

        const res = await runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: "t-rl",
            title: "Update helper",
            body: "Small change",
            acceptanceCriteria: ["done"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 100, completionTimeoutMs: 200 },
          transport,
          remote,
          workspace: {
            repoDir: "/tmp/mock-rl-repo",
            prepareTicketWorktree: () => ({
              worktreePath: "/tmp/wt-rl",
              branchName: "ticket/t-rl",
              registeredWorktree: { runId, worktreePath: "/tmp/wt-rl" },
            }),
            prepareVerifierCheckout: ({ headSha }) => ({
              cwd: "/tmp/ver-rl",
              checkoutState: {
                checkoutSha: headSha,
                isClean: true,
                stagedFiles: [],
                unstagedFiles: [],
                untrackedFiles: [],
                isImplementerWorktree: false,
              },
            }),
            cleanupExecutor: {
              deleteRemoteBranch: () => ({ ok: true }),
              inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
              removeWorktree: () => ({ ok: true }),
            },
          },
          toolProbe: { isInstalled: () => true },
        });

        assert.equal(res.status, "circuit_breaker");
        if (res.status === "circuit_breaker") {
          assert.equal(res.code, "red_line_blocked");
          assert.equal(res.prCreated, false);
          assert.equal(res.routeToHumanQueue, true);
          assert.equal(res.unlockDownstream, false);
          assert.equal(res.roundsExecuted, 0);
          assert.equal(res.fixRoundsUsed, 0);
          assert.ok(res.ubModeDiscipline !== undefined);
        }
        assert.equal(createdPrNumbers.length, 0);
      }

      // 2. Attack the Premise + max fix rounds (3) exceeded -> Ticket Circuit Breaker, ZERO merges
      {
        const runId = "run-max-fix";
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-04T14:35:00.000Z",
        });
        ensureRunStateDirs(controlPlane.inspect.paths);
        controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
        const gh = createFakeGh();
        const { remote, mergeCommands } = makeRemoteAdapter(gh, baseSha);

        const shas = ["a".repeat(40), "b".repeat(40), "c".repeat(40), "d".repeat(40)];
        let currentSha = requireDefined(shas[0], "initial sha");
        let sawPremiseAttackPrompt = false;

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p31",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask(_h, msg) {
            if (msg.body.includes("ATTACK_THE_PREMISE_REQUIRED")) {
              sawPremiseAttackPrompt = true;
            }
            return { askId: "ask-fix" };
          },
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion(handle) {
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "notes.md",
                  interfaceDesignSummary: "design",
                }),
              };
            }
            if (handle.fullName.includes(":implementer:")) {
              const attempt = parseHandleAttempt(handle.fullName);
              currentSha = requireDefined(shas[attempt - 1], `sha for attempt ${attempt}`);
              const needsAttack = attempt === 4;
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  headBranch: "ticket/t-maxfix",
                  headSha: currentSha,
                  changeset: [{ status: "modified", path: "src/app.ts" }],
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [{ action: `attempt-${attempt}`, reason: "fix attempt" }],
                  ...(needsAttack
                    ? {
                        premiseAttacks: [
                          {
                            gate: "spec_fit",
                            premise: "shared mutex solves deadlock",
                            premiseStatement: "Using a shared mutex across writers causes inversion",
                            removalAction: "Replaced shared mutex with isolated per-worker queues",
                            recordedAt: "2026-12-04T14:36:00.000Z",
                          },
                        ],
                      }
                    : {}),
                }),
              };
            }
            const round = parseHandleAttempt(handle.fullName);
            const seatId = parseHandleSeat(handle.fullName);
            if (seatId.startsWith("ver-")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId,
                  ticketId: "t-maxfix",
                  round,
                  headSha: currentSha,
                  seatId,
                  role: "Verifier",
                  verdict: "PASS",
                  summary: "Tests pass",
                  defects: [],
                  evidence: {
                    checkoutSha: currentSha,
                    cleanCheckout: true,
                    commands: [{ command: "node --test", exitCode: 0, artifactRefs: ["ev.log"] }],
                  },
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId: "t-maxfix",
                round,
                headSha: currentSha,
                seatId,
                role: "Reviewer",
                verdict: "FAIL",
                summary: "Deadlock premise remains",
                defects: [
                  {
                    id: `d-${round}`,
                    gate: "spec_fit",
                    premise: "shared mutex solves deadlock",
                    severity: "blocking",
                    summary: "Still deadlocks under contention",
                  },
                ],
              }),
            };
          },
        };

        const res = await runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: "t-maxfix",
            title: "Fix concurrency bug",
            body: "Resolve deadlock",
            labels: ["bug-fix"],
            acceptanceCriteria: ["no deadlock"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 100, completionTimeoutMs: 200 },
          transport,
          remote,
          workspace: {
            repoDir: "/tmp/mock-rl-repo",
            prepareTicketWorktree: () => ({
              worktreePath: "/tmp/wt-maxfix",
              branchName: "ticket/t-maxfix",
              registeredWorktree: { runId, worktreePath: "/tmp/wt-maxfix" },
            }),
            prepareVerifierCheckout: ({ headSha }) => ({
              cwd: "/tmp/ver-maxfix",
              checkoutState: {
                checkoutSha: headSha,
                isClean: true,
                stagedFiles: [],
                unstagedFiles: [],
                untrackedFiles: [],
                isImplementerWorktree: false,
              },
            }),
            cleanupExecutor: {
              deleteRemoteBranch: () => ({ ok: true }),
              inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
              removeWorktree: () => ({ ok: true }),
            },
          },
          toolProbe: { isInstalled: () => false },
        });

        assert.equal(sawPremiseAttackPrompt, true);
        assert.equal(res.status, "circuit_breaker");
        if (res.status === "circuit_breaker") {
          assert.equal(res.code, "max_fix_rounds_exceeded");
          assert.equal(res.prCreated, true);
          assert.equal(res.roundsExecuted, 4);
          assert.equal(res.fixRoundsUsed, 3);
        }
        assert.equal(mergeCommands.length, 0);
      }

      // 3. candidate_pr_only mode stops cleanly after Round-1 PASS without merging
      {
        const runId = "run-candidate-only";
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-04T14:40:00.000Z",
        });
        ensureRunStateDirs(controlPlane.inspect.paths);
        controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
        const gh = createFakeGh();
        const { remote, mergeCommands } = makeRemoteAdapter(gh, baseSha);
        const candidateSha = "e".repeat(40);

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p32",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-cand" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion(handle) {
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "notes.md",
                  interfaceDesignSummary: "design",
                }),
              };
            }
            if (handle.fullName.includes(":implementer:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  headBranch: "ticket/t-cand",
                  headSha: candidateSha,
                  changeset: [{ status: "added", path: "src/ok.ts" }],
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [{ action: "impl", reason: "ok" }],
                }),
              };
            }
            const seatId = parseHandleSeat(handle.fullName);
            if (seatId.startsWith("ver-")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId,
                  ticketId: "t-cand",
                  round: 1,
                  headSha: candidateSha,
                  seatId,
                  role: "Verifier",
                  verdict: "PASS",
                  summary: "pass",
                  defects: [],
                  evidence: {
                    checkoutSha: candidateSha,
                    cleanCheckout: true,
                    commands: [{ command: "node --test", exitCode: 0, artifactRefs: ["ev.log"] }],
                  },
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId: "t-cand",
                round: 1,
                headSha: candidateSha,
                seatId,
                role: "Reviewer",
                verdict: "PASS",
                summary: "pass",
                defects: [],
              }),
            };
          },
        };

        const res = await runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha, {
            executionMode: "candidate_pr_only",
            authorizedWrites: ["push_branch", "create_pr", "comment_pr"],
          }),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: "t-cand",
            title: "Add candidate PR",
            body: "Safe feature",
            acceptanceCriteria: ["works"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 100, completionTimeoutMs: 200 },
          transport,
          remote,
          workspace: {
            repoDir: "/tmp/mock-rl-repo",
            prepareTicketWorktree: () => ({
              worktreePath: "/tmp/wt-cand",
              branchName: "ticket/t-cand",
              registeredWorktree: { runId, worktreePath: "/tmp/wt-cand" },
            }),
            prepareVerifierCheckout: ({ headSha }) => ({
              cwd: "/tmp/ver-cand",
              checkoutState: {
                checkoutSha: headSha,
                isClean: true,
                stagedFiles: [],
                unstagedFiles: [],
                untrackedFiles: [],
                isImplementerWorktree: false,
              },
            }),
            cleanupExecutor: {
              deleteRemoteBranch: () => ({ ok: true }),
              inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
              removeWorktree: () => ({ ok: true }),
            },
          },
          toolProbe: { isInstalled: () => true },
        });

        assert.equal(res.status, "candidate_pr_ready");
        if (res.status === "candidate_pr_ready") {
          assert.equal(res.prCreated, true);
          assert.equal(res.routeToHumanQueue, true);
          assert.equal(res.unlockDownstream, false);
        }
      assert.equal(mergeCommands.length, 0);
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});


describe("Boundary & failure-path enforcement across dispatch, router, and single-ticket loop", () => {
  it("handles custom spawn names, non-Error spawn throws, dismissOnFinish=false, and default ack/completion metadata", async () => {
    const spec = buildRoleSpawnSpec({
      role: "Verifier",
      cli: "codex",
      model: "gpt-5.4",
      name: "custom-ver",
      cwd: "/tmp/wt/clean",
      creatorPaneId: "w1:p1",
      taskTag: { runId: "run-b1", ticketId: "t-1", attempt: 1, seat: "ver-1" },
      baseEnv: makeBaseEnv(),
    });
    assert.equal(spec.name, "custom-ver");

    // Non-Error throw from spawn
    const nonErrorThrowRes = await dispatchSubagent({
      spec,
      from: "coordinator",
      subject: "Verify",
      prompt: "Run",
      timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 100 },
      transport: {
        spawn() {
          throw "raw-string-spawn-failure";
        },
        sendTask: () => ({ askId: "a1" }),
        waitForAck: () => ({ acked: true, tagText: spec.formattedTag }),
        waitForCompletion: () => ({ completed: true, timedOut: false, state: "done" }),
      },
    });
    assert.equal(nonErrorThrowRes.ok, false);
    if (!nonErrorThrowRes.ok) {
      assert.equal(nonErrorThrowRes.status, "spawn_failed");
      assert.ok(nonErrorThrowRes.reason.includes("raw-string-spawn-failure"));
    }

    // dismissOnFinish: false skips dismiss; omitted ack source defaults to patmat_reply; omitted replyBody defaults to ""
    let dismissed = false;
    const keepOpenRes = await dispatchSubagent({
      spec,
      from: "coordinator",
      subject: "Verify",
      prompt: "Run",
      timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 100 },
      dismissOnFinish: false,
      transport: {
        spawn: () => ({
          agentId: spec.fullName,
          fullName: spec.fullName,
          paneId: "w1:p99",
          creatorPaneId: spec.creatorPaneId,
        }),
        sendTask: () => ({ askId: "a2" }),
        waitForAck: () => ({ acked: true, tagText: spec.formattedTag }),
        waitForCompletion: () => ({ completed: true, timedOut: false, state: "done" }),
        dismiss: () => {
          dismissed = true;
        },
      },
    });
    assert.equal(keepOpenRes.ok, true);
    if (keepOpenRes.ok) {
      assert.equal(keepOpenRes.ackSource, "patmat_reply");
      assert.equal(keepOpenRes.replyBody, "");
    }
    assert.equal(dismissed, false);

    // Failed completion without explicit error string falls back to final state
    const noErrorMsgFail = await dispatchSubagent({
      spec,
      from: "coordinator",
      subject: "Verify",
      prompt: "Run",
      timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 100 },
      transport: {
        spawn: () => ({
          agentId: spec.fullName,
          fullName: spec.fullName,
          paneId: "w1:p98",
          creatorPaneId: spec.creatorPaneId,
        }),
        sendTask: () => ({ askId: "a3" }),
        waitForAck: () => ({ acked: true, source: "patmat_card", tagText: spec.formattedTag }),
        waitForCompletion: () => ({ completed: false, timedOut: false, state: "blocked" }),
      },
    });
    assert.equal(noErrorMsgFail.ok, false);
    if (!noErrorMsgFail.ok) {
      assert.equal(noErrorMsgFail.status, "execution_failed");
      assert.ok(noErrorMsgFail.reason.includes("blocked"));
    }
  });

  it("validates playbook router boundary errors, corrupt route files, optional mode edge inputs, and artifact validation", () => {
    const invalidPlaybook: Parameters<typeof getPlaybookChecklist>[0] =
      JSON.parse('"unknown-playbook"');
    assert.throws(
      () => getPlaybookChecklist(invalidPlaybook),
      /Unknown playbook/,
    );

    const bogusOptionalMode: Parameters<typeof evaluateOptionalModeGate>[0] =
      JSON.parse('{"mode":"bogus"}');
    const unsupportedMode = evaluateOptionalModeGate(bogusOptionalMode);
    assert.equal(unsupportedMode.enabled, false);
    if (!unsupportedMode.enabled) {
      assert.deepEqual(unsupportedMode.missingRequirements, ["valid_mode"]);
    }

    const noBudgetRequest: Parameters<typeof evaluateOptionalModeGate>[0] =
      JSON.parse(
        JSON.stringify({
          mode: "arena",
          triggers: ["high_risk", "high_risk", "invalid"],
          quantitativeMetric: "score",
          stopCondition: "done",
        }),
      );
    const noBudget = evaluateOptionalModeGate(noBudgetRequest);
    assert.equal(noBudget.enabled, false);
    if (!noBudget.enabled) {
      assert.deepEqual(noBudget.missingRequirements, ["budget_cap"]);
    }

    const env = createTestControlPlane("run-router-edge");
    try {
      const blankId = routeTicketPlaybook({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticket: { ticketId: " ", title: "Title", body: "" },
      });
      assert.equal(blankId.ok, false);
      if (!blankId.ok) assert.equal(blankId.code, "invalid_input");

      const badExplicitTicket: Parameters<typeof routeTicketPlaybook>[0]["ticket"] =
        JSON.parse(
          JSON.stringify({
            ticketId: "t-bad",
            title: "Title",
            body: "",
            explicitPlaybook: "nope",
          }),
        );
      const badExplicit = routeTicketPlaybook({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticket: badExplicitTicket,
      });
      assert.equal(badExplicit.ok, false);
      if (!badExplicit.ok) assert.equal(badExplicit.code, "invalid_input");

      const explicitOk = routeTicketPlaybook({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticket: {
          ticketId: "t-explicit",
          title: "Ambiguous title",
          body: "No keywords here",
          explicitPlaybook: "bug-fix",
        },
      });
      assert.equal(explicitOk.ok, true);
      if (explicitOk.ok) {
        assert.equal(explicitOk.decision.playbook, "bug-fix");
        assert.equal(explicitOk.decision.routingReason, "explicit_playbook:bug-fix");
      }

      const defaultFeature = routeTicketPlaybook({
        controlPlane: env.controlPlane,
        expectedEpoch: 1,
        ticket: {
          ticketId: "t-default",
          title: "Add sidebar widget",
          body: "Display summary card",
          nonCodeInvestigation: true,
        },
      });
      assert.equal(defaultFeature.ok, true);
      if (defaultFeature.ok) {
        assert.equal(defaultFeature.decision.playbook, "feature");
        assert.equal(defaultFeature.decision.nonCodeInvestigation, false);
      }

      const validDecision = requireDefined(
        loadPersistedPlaybookRoutes(env.controlPlane).routes["t-default"],
        "persisted route for t-default",
      );
      const validEnabledOptionalMode = {
        enabled: true,
        mode: "hillclimb",
        triggers: ["perf_optimization"],
        quantitativeMetric: "p95_ms",
        stopCondition: "p95 < 50ms",
        budgetCap: {
          maxIterations: 3,
          maxSubagentSpawns: 6,
          maxWallClockMs: 60_000,
        },
        reason: "Enabled for perf ticket",
      };
      const validDisabledMode = {
        enabled: false,
        mode: "arena",
        missingRequirements: ["budget_cap"],
        reason: "Missing budget_cap",
      };

      const routesFile = join(env.controlPlane.inspect.paths.runDir, "playbook-routes.json");
      writeFileSync(
        routesFile,
        JSON.stringify({
          schemaVersion: 1,
          runId: "run-router-edge",
          routes: {
            "t-default": validDecision,
            "t-enabled": {
              ...validDecision,
              ticketId: "t-enabled",
              optionalMode: validEnabledOptionalMode,
            },
            "t-disabled": {
              ...validDecision,
              ticketId: "t-disabled",
              checklist: {
                ...validDecision.checklist,
                mandatoryStages: ["single_stage"],
                checklistItems: ["single_item"],
              },
              optionalMode: validDisabledMode,
            },
          },
        }),
        "utf8",
      );
      assert.equal(
        loadPersistedPlaybookRoutes(env.controlPlane).routes["t-enabled"]?.optionalMode.enabled,
        true,
      );

      writeFileSync(routesFile, "{not-valid-json", "utf8");
      assert.throws(() => loadPersistedPlaybookRoutes(env.controlPlane), /malformed JSON/);

      const wrapRoute = (entry: unknown) => ({
        schemaVersion: 1,
        runId: "run-router-edge",
        routes: { "t-default": entry },
      });

      for (const badDoc of [
        "not-an-object",
        { schemaVersion: 2, runId: "run-router-edge", routes: {} },
        { schemaVersion: 1, runId: "wrong-run", routes: {} },
        { schemaVersion: 1, runId: "run-router-edge", routes: null },
        wrapRoute(null),
        wrapRoute({ ...validDecision, runId: "wrong-run" }),
        wrapRoute({ ...validDecision, ticketId: "wrong-ticket" }),
        wrapRoute({ ...validDecision, playbook: "unknown-playbook" }),
        wrapRoute({ ...validDecision, routingReason: "" }),
        wrapRoute({ ...validDecision, nonCodeInvestigation: "no" }),
        wrapRoute({ ...validDecision, lockedAt: "" }),
        wrapRoute({ ...validDecision, lockedAtEpoch: 0 }),
        wrapRoute({ ...validDecision, checklist: null }),
        wrapRoute({ ...validDecision, checklist: { ...validDecision.checklist, playbook: "bug-fix" } }),
        wrapRoute({ ...validDecision, checklist: { ...validDecision.checklist, docPath: "" } }),
        wrapRoute({ ...validDecision, checklist: { ...validDecision.checklist, requiresCodePr: "yes" } }),
        wrapRoute({ ...validDecision, checklist: { ...validDecision.checklist, mandatoryStages: [] } }),
        wrapRoute({ ...validDecision, checklist: { ...validDecision.checklist, mandatoryStages: [""] } }),
        wrapRoute({ ...validDecision, checklist: { ...validDecision.checklist, checklistItems: [] } }),
        wrapRoute({ ...validDecision, checklist: { ...validDecision.checklist, checklistItems: [" "] } }),
        wrapRoute({ ...validDecision, optionalMode: null }),
        wrapRoute({ ...validDecision, optionalMode: { ...validDisabledMode, reason: "" } }),
        wrapRoute({ ...validDecision, optionalMode: { ...validDisabledMode, enabled: "false" } }),
        wrapRoute({ ...validDecision, optionalMode: { ...validDisabledMode, mode: "bogus" } }),
        wrapRoute({ ...validDecision, optionalMode: { ...validDisabledMode, missingRequirements: "bad" } }),
        wrapRoute({ ...validDecision, optionalMode: { ...validDisabledMode, missingRequirements: [""] } }),
        wrapRoute({ ...validDecision, optionalMode: { ...validEnabledOptionalMode, mode: "none" } }),
        wrapRoute({ ...validDecision, optionalMode: { ...validEnabledOptionalMode, triggers: [] } }),
        wrapRoute({ ...validDecision, optionalMode: { ...validEnabledOptionalMode, triggers: ["bogus_trigger"] } }),
        wrapRoute({ ...validDecision, optionalMode: { ...validEnabledOptionalMode, quantitativeMetric: "" } }),
        wrapRoute({ ...validDecision, optionalMode: { ...validEnabledOptionalMode, stopCondition: "" } }),
        wrapRoute({ ...validDecision, optionalMode: { ...validEnabledOptionalMode, budgetCap: null } }),
        wrapRoute({ ...validDecision, optionalMode: { ...validEnabledOptionalMode, budgetCap: { ...validEnabledOptionalMode.budgetCap, maxIterations: 0 } } }),
      ]) {
        writeFileSync(routesFile, JSON.stringify(badDoc), "utf8");
        assert.throws(() => loadPersistedPlaybookRoutes(env.controlPlane), /schemaVersion 1/);
      }
    } finally {
      env.cleanup();
    }

    // Investigation closure artifact & criteria edge rejections
    for (const badArtifacts of [
      [],
      [{ id: "", path: "p.md", summary: "s", verifiableRefs: ["r"] }],
      [{ id: "a1", path: "", summary: "s", verifiableRefs: ["r"] }],
      [{ id: "a1", path: "p.md", summary: "", verifiableRefs: ["r"] }],
      [{ id: "a1", path: "p.md", summary: "s", verifiableRefs: [] }],
      [{ id: "a1", path: "p.md", summary: "s", verifiableRefs: [" "] }],
      [
        { id: "a1", path: "p1.md", summary: "s1", verifiableRefs: ["r1"] },
        { id: "a1", path: "p2.md", summary: "s2", verifiableRefs: ["r2"] },
      ],
    ]) {
      const res = validateInvestigationClosure({
        ticketId: "t-1",
        playbook: "investigation",
        hasCodeChanges: false,
        acceptanceCriteria: ["AC1"],
        artifacts: badArtifacts,
        evidenceMapping: { AC1: ["a1"] },
        verifierApproved: true,
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.code, "invalid_research_artifact");
    }

    for (const badMapping of [
      { AC1: [] },
      { AC1: ["missing-artifact-id"] },
    ]) {
      const res = validateInvestigationClosure({
        ticketId: "t-1",
        playbook: "investigation",
        hasCodeChanges: false,
        acceptanceCriteria: ["AC1"],
        artifacts: [{ id: "a1", path: "p1.md", summary: "s1", verifiableRefs: ["r1"] }],
        evidenceMapping: badMapping,
        verifierApproved: true,
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.code, "unverified_acceptance_criteria");
    }

    const emptyCriteria = validateInvestigationClosure({
      ticketId: "t-1",
      playbook: "investigation",
      hasCodeChanges: false,
      acceptanceCriteria: [],
      artifacts: [{ id: "a1", path: "p1.md", summary: "s1", verifiableRefs: ["r1"] }],
      evidenceMapping: {},
      verifierApproved: true,
    });
    assert.equal(emptyCriteria.ok, false);
    if (!emptyCriteria.ok) assert.equal(emptyCriteria.code, "unverified_acceptance_criteria");
  });

  it("enforces Implementer discipline failures, missing write auth, budget caps, unacked dispatch, dirty verifier checkouts, missing premise attack, and merge blocks", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-edge-loop-"));
    try {
      const baseSha = "0".repeat(40);
      const config = makeTestConfig();

      async function runScenario(
        runId: string,
        overrides: {
          readonly ticket?: Partial<Parameters<typeof runSingleTicketLoop>[0]["ticket"]>;
          readonly snapshot?: Partial<FrozenRunSnapshot>;
          readonly budgetMaxSpawns?: number;
          readonly preLockedPlaybook?: "feature" | "bug-fix";
          readonly researcherReply?: string | "unacked";
          readonly investigationVerifierReply?: string | "unacked";
          readonly implementerReply?: string | ((attempt: number) => string);
          readonly dirtyVerifierOnce?: boolean;
          readonly ciChecks?: readonly {
            readonly name: string;
            readonly conclusion: "success" | "failure" | "skipped" | "pending";
            readonly trustedSource?: boolean;
          }[];
          readonly requireMergeQueue?: boolean;
          readonly writeRelativeEvidence?: boolean;
          readonly circuitBreakers?: Parameters<typeof runSingleTicketLoop>[0]["circuitBreakers"];
          readonly failReviewerAlways?: boolean;
          readonly forceMergeFailure?: boolean;
          readonly conflictLedgerRound1?: boolean;
          readonly verifyArtifactExists?: (p: string) => boolean;
          readonly omitCloseTicketIssue?: boolean;
          readonly failBranchDeleteOnce?: boolean;
          readonly sleepLog?: number[];
        },
      ) {
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-04T15:00:00.000Z",
        });
        const paths = controlPlane.inspect.paths;
        ensureRunStateDirs(paths);
        controlPlane.lifecycle.init({
          holderId: "coord",
          tier: "primary",
          ...(overrides.budgetMaxSpawns !== undefined
            ? {
                budget: createRunBudgetState({
                  limits: {
                    maxRunWallClockMs: 600_000,
                    maxRunSubagentSpawns: overrides.budgetMaxSpawns,
                    maxTicketWallClockMs: 300_000,
                    maxTicketSubagentSpawns: overrides.budgetMaxSpawns,
                  },
                  startedAtMs: 1_000,
                }),
              }
            : {}),
        });
        if (overrides.conflictLedgerRound1) {
          openReviewRound({
            controlPlane,
            expectedEpoch: 1,
            runId,
            ticketId: overrides.ticket?.ticketId ?? "t-edge",
            round: 1,
            headSha: "1".repeat(40),
            requiredSeats: [
              { seatId: "rev-openai", role: "Reviewer" },
              { seatId: "ver-clean", role: "Verifier" },
            ],
            policyVersion: "old-policy",
          });
        }
        if (overrides.preLockedPlaybook !== undefined) {
          routeTicketPlaybook({
            controlPlane,
            expectedEpoch: 1,
            ticket: {
              ticketId: overrides.ticket?.ticketId ?? "t-edge",
              title: "Initial locked",
              body: "body",
              explicitPlaybook: overrides.preLockedPlaybook,
            },
          });
        }

        const gh = createFakeGh();
        if (overrides.requireMergeQueue) {
          gh.setBranchProtection("main", {
            requiredApprovals: 0,
            allowSquashMerge: true,
            requireMergeQueue: true,
            requiredChecks: ["unit-tests"],
          });
        }
        const { remote } = makeRemoteAdapter(gh, baseSha, {
          ...(overrides.ciChecks !== undefined ? { ciChecks: overrides.ciChecks } : {}),
        });
        const goodSha = "9".repeat(40);
        let verifierCheckedCount = 0;
        let branchDeleteCalls = 0;

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p50",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-edge" }),
          waitForAck(handle, tag) {
            if (
              overrides.researcherReply === "unacked" &&
              handle.fullName.includes(":researcher:")
            ) {
              return { acked: false, timedOut: true };
            }
            if (
              overrides.investigationVerifierReply === "unacked" &&
              handle.fullName.includes(":ver-clean:")
            ) {
              return { acked: false, timedOut: true };
            }
            return { acked: true, source: "patmat_card", tagText: tag };
          },
          waitForCompletion(handle) {
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody:
                  overrides.researcherReply && overrides.researcherReply !== "unacked"
                    ? overrides.researcherReply
                    : JSON.stringify({
                        researchNotesPath: "notes.md",
                        interfaceDesignSummary: "design",
                      }),
              };
            }
            if (
              overrides.ticket?.nonCodeInvestigation &&
              handle.fullName.includes(":ver-clean:")
            ) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody:
                  overrides.investigationVerifierReply &&
                  overrides.investigationVerifierReply !== "unacked"
                    ? overrides.investigationVerifierReply
                    : JSON.stringify({ approved: false, summary: "missing evidence" }),
              };
            }
            if (handle.fullName.includes(":implementer:")) {
              const attempt = parseHandleAttempt(handle.fullName);
              const replyBody =
                typeof overrides.implementerReply === "function"
                  ? overrides.implementerReply(attempt)
                  : overrides.implementerReply ??
                    JSON.stringify({
                      headBranch: "ticket/t-edge",
                      headSha: goodSha,
                      changeset: [{ status: "added", path: "src/edge.ts" }],
                      unslopCompleted: true,
                      redundantCommentsCleaned: true,
                      actionLog: [{ action: "impl", reason: "ok" }],
                    });
              return { completed: true, timedOut: false, state: "done", replyBody };
            }
            const round = parseHandleAttempt(handle.fullName);
            const seatId = parseHandleSeat(handle.fullName);
            if (seatId.startsWith("ver-")) {
              const relEvidence = "evidence/rel-verify.log";
              if (overrides.writeRelativeEvidence) {
                writeFileSync(join(paths.runDir, relEvidence), "OK\n", "utf8");
              }
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId,
                  ticketId: overrides.ticket?.ticketId ?? "t-edge",
                  round,
                  headSha: goodSha,
                  seatId,
                  role: "Verifier",
                  verdict: "PASS",
                  summary: "pass",
                  defects: [],
                  evidence: {
                    checkoutSha: goodSha,
                    cleanCheckout: true,
                    commands: [{ command: "node --test", exitCode: 0, artifactRefs: [relEvidence] }],
                  },
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId: overrides.ticket?.ticketId ?? "t-edge",
                round,
                headSha: goodSha,
                seatId,
                role: "Reviewer",
                verdict: overrides.failReviewerAlways ? "FAIL" : "PASS",
                summary: overrides.failReviewerAlways ? "repeated defect" : "pass",
                defects: overrides.failReviewerAlways
                  ? [
                      {
                        id: `d-${round}`,
                        gate: "spec_fit",
                        premise: "same broken premise",
                        severity: "blocking",
                        summary: "still broken",
                      },
                    ]
                  : [],
              }),
            };
          },
        };

        const baseRemote: SingleTicketRemoteAdapter = overrides.omitCloseTicketIssue
          ? {
              createPullRequest: remote.createPullRequest,
              updatePullRequestHead: remote.updatePullRequestHead,
              commentPullRequest: remote.commentPullRequest,
              getPullRequest: remote.getPullRequest,
              mergePullRequest: remote.mergePullRequest,
              getMergeStatus: remote.getMergeStatus,
            }
          : remote;
        const effectiveRemote: SingleTicketRemoteAdapter = overrides.forceMergeFailure
          ? {
              ...baseRemote,
              mergePullRequest: () => ({ ok: false, error: "remote HTTP 500" }),
            }
          : baseRemote;

        return runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha, overrides.snapshot),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: "t-edge",
            title: "Edge ticket",
            body: "Edge body",
            acceptanceCriteria: ["AC1"],
            ...overrides.ticket,
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
          transport,
          remote: effectiveRemote,
          ...(overrides.circuitBreakers !== undefined
            ? { circuitBreakers: overrides.circuitBreakers }
            : {}),
          workspace: {
            repoDir: "/tmp/mock-rl-repo",
            prepareTicketWorktree: () => ({
              worktreePath: "/tmp/wt-edge",
              branchName: "ticket/t-edge",
              registeredWorktree: { runId, worktreePath: "/tmp/wt-edge" },
            }),
            prepareVerifierCheckout({ headSha }) {
              verifierCheckedCount += 1;
              const isDirty = overrides.dirtyVerifierOnce === true && verifierCheckedCount === 1;
              return {
                cwd: "/tmp/ver-edge",
                checkoutState: {
                  checkoutSha: headSha,
                  isClean: !isDirty,
                  stagedFiles: isDirty ? ["dirty.ts"] : [],
                  unstagedFiles: [],
                  untrackedFiles: [],
                  isImplementerWorktree: false,
                },
              };
            },
            ...(overrides.verifyArtifactExists !== undefined
              ? { verifyArtifactExists: overrides.verifyArtifactExists }
              : {}),
            cleanupExecutor: {
              deleteRemoteBranch() {
                branchDeleteCalls += 1;
                if (overrides.failBranchDeleteOnce && branchDeleteCalls === 1) {
                  return { ok: false, error: "transient remote error" };
                }
                return { ok: true };
              },
              inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
              removeWorktree: () => ({ ok: true }),
            },
          },
          toolProbe: { isInstalled: () => true },
          reconcileMaxPolls: 2,
          reconcilePollIntervalMs: 1,
          sleep: async (ms) => {
            overrides.sleepLog?.push(ms);
          },
          cleanupMaxAttempts: 2,
        });
      }

      // Playbook drift rejected in loop
      const driftRes = await runScenario("run-e-drift", {
        preLockedPlaybook: "feature",
        ticket: { explicitPlaybook: "bug-fix" },
      });
      assert.equal(driftRes.status, "circuit_breaker");
      if (driftRes.status === "circuit_breaker") {
        assert.equal(driftRes.code, "playbook_drift_rejected");
      }

      // Researcher unacked & malformed output
      const unackedRes = await runScenario("run-e-unacked", {
        researcherReply: "unacked",
      });
      assert.equal(unackedRes.status, "circuit_breaker");
      if (unackedRes.status === "circuit_breaker") {
        assert.equal(unackedRes.code, "delivery_unacked");
      }

      for (const [idx, badResearcherReply] of [
        "not-json",
        JSON.stringify({ researchNotesPath: "only-path.md" }),
      ].entries()) {
        const badResOut = await runScenario(`run-e-bad-res-${idx}`, {
          researcherReply: badResearcherReply,
        });
        assert.equal(badResOut.status, "circuit_breaker");
        if (badResOut.status === "circuit_breaker") {
          assert.equal(badResOut.code, "invalid_researcher_output");
        }
      }

      // Non-code investigation closes cleanly even when remote adapter omits closeTicketIssue
      const invNoCloser = await runScenario("run-e-inv-no-closer", {
        ticket: { explicitPlaybook: "investigation", nonCodeInvestigation: true },
        researcherReply: JSON.stringify({
          researchNotesPath: "n.md",
          interfaceDesignSummary: "s",
          artifacts: [{ id: "a1", path: "n.md", summary: "s", verifiableRefs: ["r1"] }],
          evidenceMapping: { AC1: ["a1"] },
        }),
        investigationVerifierReply: JSON.stringify({ approved: true, summary: "ok" }),
        omitCloseTicketIssue: true,
      });
      assert.equal(invNoCloser.status, "closed_investigation");

      // Non-code investigation verifier unacked, invalid JSON, missing file, & verifier rejected
      const invUnacked = await runScenario("run-e-inv-unacked", {
        ticket: { explicitPlaybook: "investigation", nonCodeInvestigation: true },
        investigationVerifierReply: "unacked",
      });
      assert.equal(invUnacked.status, "circuit_breaker");
      if (invUnacked.status === "circuit_breaker") {
        assert.equal(invUnacked.code, "delivery_unacked");
      }

      const invBadJson = await runScenario("run-e-inv-bad-json", {
        ticket: { explicitPlaybook: "investigation", nonCodeInvestigation: true },
        researcherReply: JSON.stringify({
          researchNotesPath: "n.md",
          interfaceDesignSummary: "s",
          artifacts: [{ id: "a1", path: "n.md", summary: "s", verifiableRefs: ["r1"] }],
          evidenceMapping: { AC1: ["a1"] },
        }),
        investigationVerifierReply: "not-json",
      });
      assert.equal(invBadJson.status, "circuit_breaker");
      if (invBadJson.status === "circuit_breaker") {
        assert.equal(invBadJson.code, "acceptance_not_verified");
      }

      const invMissingArtifact = await runScenario("run-e-inv-missing-art", {
        ticket: { explicitPlaybook: "investigation", nonCodeInvestigation: true },
        researcherReply: JSON.stringify({
          researchNotesPath: "n.md",
          interfaceDesignSummary: "s",
          artifacts: [{ id: "a1", path: "/nonexistent/report.md", summary: "s", verifiableRefs: ["r1"] }],
          evidenceMapping: { AC1: ["a1"] },
        }),
        investigationVerifierReply: JSON.stringify({ approved: true, summary: "ok" }),
        verifyArtifactExists: () => false,
      });
      assert.equal(invMissingArtifact.status, "circuit_breaker");
      if (invMissingArtifact.status === "circuit_breaker") {
        assert.equal(invMissingArtifact.code, "missing_research_artifact");
      }

      const invDenied = await runScenario("run-e-inv-denied", {
        ticket: { explicitPlaybook: "investigation", nonCodeInvestigation: true },
        researcherReply: JSON.stringify({
          researchNotesPath: "n.md",
          interfaceDesignSummary: "s",
          artifacts: [{ id: "a1", path: "n.md", summary: "s", verifiableRefs: ["r1"] }],
          evidenceMapping: { AC1: ["a1"] },
        }),
        investigationVerifierReply: JSON.stringify({ approved: false, summary: "no" }),
      });
      assert.equal(invDenied.status, "circuit_breaker");
      if (invDenied.status === "circuit_breaker") {
        assert.equal(invDenied.code, "acceptance_not_verified");
      }

      // Implementer discipline rejections
      const directPush = await runScenario("run-e-direct-push", {
        implementerReply: JSON.stringify({
          headBranch: "main",
          headSha: "1".repeat(40),
          changeset: [],
          unslopCompleted: true,
          redundantCommentsCleaned: true,
          actionLog: [{ action: "a", reason: "r" }],
        }),
      });
      assert.equal(directPush.status, "circuit_breaker");
      if (directPush.status === "circuit_breaker") {
        assert.equal(directPush.code, "direct_default_branch_push_forbidden");
      }

      const badSha = await runScenario("run-e-bad-sha", {
        implementerReply: JSON.stringify({
          headBranch: "ticket/t-edge",
          headSha: "not-a-sha",
          changeset: [],
          unslopCompleted: true,
          redundantCommentsCleaned: true,
          actionLog: [{ action: "a", reason: "r" }],
        }),
      });
      assert.equal(badSha.status, "circuit_breaker");
      if (badSha.status === "circuit_breaker") {
        assert.equal(badSha.code, "invalid_candidate_sha");
      }

      const noUnslop = await runScenario("run-e-no-unslop", {
        implementerReply: JSON.stringify({
          headBranch: "ticket/t-edge",
          headSha: "1".repeat(40),
          changeset: [],
          unslopCompleted: false,
          redundantCommentsCleaned: true,
          actionLog: [{ action: "a", reason: "r" }],
        }),
      });
      assert.equal(noUnslop.status, "circuit_breaker");
      if (noUnslop.status === "circuit_breaker") {
        assert.equal(noUnslop.code, "ub_mode_cleanup_incomplete");
      }

      const emptyLog = await runScenario("run-e-empty-log", {
        implementerReply: JSON.stringify({
          headBranch: "ticket/t-edge",
          headSha: "1".repeat(40),
          changeset: [],
          unslopCompleted: true,
          redundantCommentsCleaned: true,
          actionLog: [],
        }),
      });
      assert.equal(emptyLog.status, "circuit_breaker");
      if (emptyLog.status === "circuit_breaker") {
        assert.equal(emptyLog.code, "missing_action_log");
      }

      const badImplPayloads = [
        "{broken",
        JSON.stringify({ headBranch: "", headSha: "1".repeat(40), changeset: [], unslopCompleted: true, redundantCommentsCleaned: true, actionLog: [] }),
        JSON.stringify({ headBranch: "b", headSha: "", changeset: [], unslopCompleted: true, redundantCommentsCleaned: true, actionLog: [] }),
        JSON.stringify({ headBranch: "b", headSha: "1".repeat(40), changeset: "no", unslopCompleted: true, redundantCommentsCleaned: true, actionLog: [] }),
        JSON.stringify({ headBranch: "b", headSha: "1".repeat(40), changeset: [], unslopCompleted: "yes", redundantCommentsCleaned: true, actionLog: [] }),
        JSON.stringify({ headBranch: "b", headSha: "1".repeat(40), changeset: [], unslopCompleted: true, redundantCommentsCleaned: "yes", actionLog: [] }),
        JSON.stringify({ headBranch: "b", headSha: "1".repeat(40), changeset: [], unslopCompleted: true, redundantCommentsCleaned: true, actionLog: "no" }),
      ];
      for (const [idx, payload] of badImplPayloads.entries()) {
        const badImpl = await runScenario(`run-e-bad-impl-${idx}`, {
          implementerReply: payload,
        });
        assert.equal(badImpl.status, "circuit_breaker");
        if (badImpl.status === "circuit_breaker") {
          assert.equal(badImpl.code, "invalid_implementer_output");
        }
      }

      // Pre-side-effect Red Line honors specAuthorization and enforces absoluteHumanRules
      const specAuthorizedApi = await runScenario("run-e-spec-auth", {
        writeRelativeEvidence: true,
        ticket: {
          specAuthorization: {
            specId: "spec-1",
            specSnapshotHash: "b".repeat(64),
            authorizedCategories: ["breaking_external_api"],
          },
        },
        implementerReply: JSON.stringify({
          headBranch: "ticket/t-edge",
          headSha: "9".repeat(40),
          changeset: [
            {
              status: "modified",
              path: "src/api.ts",
              declaredCategories: ["breaking_external_api"],
            },
          ],
          unslopCompleted: true,
          redundantCommentsCleaned: true,
          actionLog: [{ action: "api", reason: "authorized by spec" }],
        }),
      });
      assert.equal(specAuthorizedApi.status, "merged");

      const absoluteRuleBlocked = await runScenario("run-e-abs-rule", {
        ticket: {
          absoluteHumanRules: [
            { id: "no-prod-key", description: "Protect prod key", pathPatterns: ["prod.key"] },
          ],
        },
        implementerReply: JSON.stringify({
          headBranch: "ticket/t-edge",
          headSha: "9".repeat(40),
          changeset: [{ status: "modified", path: "prod.key" }],
          unslopCompleted: true,
          redundantCommentsCleaned: true,
          actionLog: [{ action: "key", reason: "touch protected key" }],
        }),
      });
      assert.equal(absoluteRuleBlocked.status, "circuit_breaker");
      if (absoluteRuleBlocked.status === "circuit_breaker") {
        assert.equal(absoluteRuleBlocked.code, "red_line_blocked");
      }

      // Missing PR write authorization (push_branch granted, create_pr missing) & budget cap exceeded
      const noWriteAuth = await runScenario("run-e-no-auth", {
        snapshot: { authorizedWrites: ["push_branch"] },
      });
      assert.equal(noWriteAuth.status, "circuit_breaker");
      if (noWriteAuth.status === "circuit_breaker") {
        assert.equal(noWriteAuth.code, "write_not_authorized");
      }

      const budgetExceeded = await runScenario("run-e-budget", {
        budgetMaxSpawns: 1,
      });
      assert.equal(budgetExceeded.status, "circuit_breaker");
      if (budgetExceeded.status === "circuit_breaker") {
        assert.equal(budgetExceeded.code, "budget_exceeded");
      }

      // Dirty verifier checkout on Round 1 finalizes incomplete round -> Round 2 clean checkout succeeds -> merges with relative evidence path & retries transient branch cleanup!
      const dirtyRecovered = await runScenario("run-e-dirty-recover", {
        dirtyVerifierOnce: true,
        writeRelativeEvidence: true,
        failBranchDeleteOnce: true,
      });
      assert.equal(dirtyRecovered.status, "merged");
      if (dirtyRecovered.status === "merged") {
        assert.equal(dirtyRecovered.roundsExecuted, 2);
        assert.equal(dirtyRecovered.fixRoundsUsed, 1);
        assert.equal(dirtyRecovered.cleanup.ok, true);
        assert.equal(dirtyRecovered.cleanup.branchAttempts, 2);
        assert.equal(dirtyRecovered.cleanup.evidenceIntact, true);
      }

      // Merge Gate rejected due to failing CI -> merge_blocked, downstream stays locked
      const ciBlocked = await runScenario("run-e-ci-fail", {
        ciChecks: [{ name: "unit-tests", conclusion: "failure", trustedSource: true }],
      });
      assert.equal(ciBlocked.status, "merge_blocked");
      if (ciBlocked.status === "merge_blocked") {
        assert.equal(ciBlocked.prCreated, true);
        assert.equal(ciBlocked.routeToHumanQueue, true);
        assert.equal(ciBlocked.unlockDownstream, false);
        assert.equal(ciBlocked.mergeResult?.status, "rejected");
      }

      // Merge Queue stays QUEUED -> merge_blocked (not treated as merged!)
      const sleepLog: number[] = [];
      const queuedBlocked = await runScenario("run-e-queued", {
        requireMergeQueue: true,
        sleepLog,
      });
      assert.equal(queuedBlocked.status, "merge_blocked");
      if (queuedBlocked.status === "merge_blocked") {
        assert.equal(queuedBlocked.unlockDownstream, false);
        assert.equal(queuedBlocked.reconciliation?.status, "queued");
        assert.equal(queuedBlocked.reconciliation?.polls, 2);
      }
      assert.deepEqual(sleepLog, [1]);

      // Remote merge failure -> merge_blocked
      const remoteMergeFailed = await runScenario("run-e-merge-err", {
        forceMergeFailure: true,
        ticket: {
          specAuthorization: {
            specId: "spec-1",
            specSnapshotHash: "b".repeat(64),
            authorizedCategories: ["breaking_external_api"],
          },
          absoluteHumanRules: [
            { id: "no-prod-key", description: "Protect prod key", pathPatterns: ["prod.key"] },
          ],
        },
        circuitBreakers: [],
      });
      assert.equal(remoteMergeFailed.status, "merge_blocked");
      if (remoteMergeFailed.status === "merge_blocked") {
        assert.equal(remoteMergeFailed.mergeResult?.status, "merge_failed");
        assert.ok(remoteMergeFailed.reason.includes("remote HTTP 500"));
      }

      // Active circuit breaker blocks Merge Gate
      const activeBreaker = await runScenario("run-e-active-breaker", {
        circuitBreakers: [
          { active: true, scope: "run", reason: "global credential compromised" },
        ],
      });
      assert.equal(activeBreaker.status, "merge_blocked");
      if (activeBreaker.status === "merge_blocked") {
        assert.equal(activeBreaker.mergeResult?.status, "rejected");
      }

      // Triggered Attack the Premise WITHOUT premiseAttacks -> premise_attack_required Circuit Breaker
      const missingAttack = await runScenario("run-e-missing-attack", {
        failReviewerAlways: true,
      });
      assert.equal(missingAttack.status, "circuit_breaker");
      if (missingAttack.status === "circuit_breaker") {
        assert.equal(missingAttack.code, "premise_attack_required");
      }

      // Triggered Attack the Premise with mismatched premise -> premise_not_triggered Circuit Breaker
      const wrongAttack = await runScenario("run-e-wrong-attack", {
        failReviewerAlways: true,
        implementerReply: (attempt) =>
          JSON.stringify({
            headBranch: "ticket/t-edge",
            headSha: "9".repeat(40),
            changeset: [{ status: "modified", path: "src/edge.ts" }],
            unslopCompleted: true,
            redundantCommentsCleaned: true,
            actionLog: [{ action: `fix-${attempt}`, reason: "fix" }],
            ...(attempt === 4
              ? {
                  premiseAttacks: [
                    {
                      gate: "spec_fit",
                      premise: "unrelated premise",
                      premiseStatement: "Wrong premise",
                      removalAction: "None",
                      recordedAt: "2026-12-04T15:05:00.000Z",
                    },
                  ],
                }
              : {}),
          }),
      });
      assert.equal(wrongAttack.status, "circuit_breaker");
      if (wrongAttack.status === "circuit_breaker") {
        assert.equal(wrongAttack.code, "premise_not_triggered");
      }

      // Fix round Implementer failure -> Circuit Breaker
      const fixImplFailed = await runScenario("run-e-fix-fail", {
        failReviewerAlways: true,
        implementerReply: (attempt) =>
          attempt === 1
            ? JSON.stringify({
                headBranch: "ticket/t-edge",
                headSha: "9".repeat(40),
                changeset: [{ status: "added", path: "src/edge.ts" }],
                unslopCompleted: true,
                redundantCommentsCleaned: true,
                actionLog: [{ action: "init", reason: "init" }],
              })
            : "malformed-fix-json",
      });
      assert.equal(fixImplFailed.status, "circuit_breaker");
      if (fixImplFailed.status === "circuit_breaker") {
        assert.equal(fixImplFailed.code, "invalid_implementer_output");
      }

      // Conflicting pre-existing round contract in local Run Ledger -> Circuit Breaker
      const ledgerConflict = await runScenario("run-e-ledger-conflict", {
        conflictLedgerRound1: true,
      });
      assert.equal(ledgerConflict.status, "circuit_breaker");
      if (ledgerConflict.status === "circuit_breaker") {
        assert.equal(ledgerConflict.code, "contract_conflict");
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("handles Reviewer/Verifier delivery_unacked and budget_exceeded explicitly without miscounting codeFixRounds", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-tech-vs-fix-"));
    try {
      const baseSha = "0".repeat(40);
      const goodSha = "7".repeat(40);
      const config = makeTestConfig();

      async function runDispatchFaultScenario(
        runId: string,
        opts: {
          readonly maxSpawns: number;
          readonly unackSeat?: string;
        },
      ) {
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-04T15:40:00.000Z",
        });
        const paths = controlPlane.inspect.paths;
        ensureRunStateDirs(paths);
        controlPlane.lifecycle.init({
          holderId: "coord",
          tier: "primary",
          budget: createRunBudgetState({
            limits: {
              maxRunWallClockMs: 600_000,
              maxRunSubagentSpawns: opts.maxSpawns,
              maxTicketWallClockMs: 300_000,
              maxTicketSubagentSpawns: opts.maxSpawns,
            },
            startedAtMs: 1_000,
          }),
        });

        const gh = createFakeGh();
        const { remote } = makeRemoteAdapter(gh, baseSha);
        let implementerCalls = 0;

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p70",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-tf" }),
          waitForAck(handle, tag) {
            if (opts.unackSeat !== undefined && handle.fullName.includes(`:${opts.unackSeat}:`)) {
              return { acked: false, timedOut: true };
            }
            return { acked: true, source: "patmat_card", tagText: tag };
          },
          waitForCompletion(handle) {
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "notes.md",
                  interfaceDesignSummary: "design",
                }),
              };
            }
            if (handle.fullName.includes(":implementer:")) {
              implementerCalls += 1;
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  headBranch: "ticket/t-tf",
                  headSha: goodSha,
                  changeset: [{ status: "added", path: "src/tf.ts" }],
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [{ action: "impl", reason: "ok" }],
                }),
              };
            }
            const seatId = parseHandleSeat(handle.fullName);
            const round = parseHandleAttempt(handle.fullName);
            if (seatId.startsWith("ver-")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId,
                  ticketId: "t-tf",
                  round,
                  headSha: goodSha,
                  seatId,
                  role: "Verifier",
                  verdict: "PASS",
                  summary: "pass",
                  defects: [],
                  evidence: {
                    checkoutSha: goodSha,
                    cleanCheckout: true,
                    commands: [{ command: "node --test", exitCode: 0, artifactRefs: ["ev.log"] }],
                  },
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId: "t-tf",
                round,
                headSha: goodSha,
                seatId,
                role: "Reviewer",
                verdict: "PASS",
                summary: "pass",
                defects: [],
              }),
            };
          },
        };

        const result = await runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: "t-tf",
            title: "Tech failure vs fix rounds",
            body: "body",
            acceptanceCriteria: ["AC1"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
          transport,
          remote,
          workspace: {
            repoDir: "/tmp/mock-tf-repo",
            prepareTicketWorktree: () => ({
              worktreePath: "/tmp/wt-tf",
              branchName: "ticket/t-tf",
              registeredWorktree: { runId, worktreePath: "/tmp/wt-tf" },
            }),
            prepareVerifierCheckout: ({ headSha }) => ({
              cwd: "/tmp/ver-tf",
              checkoutState: {
                checkoutSha: headSha,
                isClean: true,
                stagedFiles: [],
                unstagedFiles: [],
                untrackedFiles: [],
                isImplementerWorktree: false,
              },
            }),
            cleanupExecutor: {
              deleteRemoteBranch: () => ({ ok: true }),
              inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
              removeWorktree: () => ({ ok: true }),
            },
          },
          toolProbe: { isInstalled: () => true },
          nowMs: () => 2_000,
        });

        return { result, controlPlane, implementerCalls };
      }

      // 1. Reviewer delivery_unacked -> circuit_breaker(delivery_unacked), techRetries >= 1, codeFixRounds === 0, zero fix-round Implementer spawns
      const unackedReviewer = await runDispatchFaultScenario("run-rev-unacked", {
        maxSpawns: 20,
        unackSeat: "rev-openai",
      });
      assert.equal(unackedReviewer.result.status, "circuit_breaker");
      if (unackedReviewer.result.status === "circuit_breaker") {
        assert.equal(unackedReviewer.result.code, "delivery_unacked");
        assert.equal(unackedReviewer.result.fixRoundsUsed, 0);
        assert.equal(unackedReviewer.result.roundsExecuted, 0);
      }
      assert.equal(unackedReviewer.implementerCalls, 1);
      const unackedBudget = unackedReviewer.controlPlane.inspect.checkpoint().budget?.tickets["t-tf"];
      assert.equal(unackedBudget?.codeFixRounds, 0);
      assert.equal(unackedBudget?.techRetries, 1);

      // 2. Verifier hits budget_exceeded (maxSpawns=4: Researcher(1), Impl(2), Rev1(3), Rev2(4) -> Verifier blocked on 5)
      //    MUST return budget_exceeded (even if a Reviewer also fails!) with codeFixRounds === 0 and zero fix-round Implementer spawns!
      const verifierBudget = await runDispatchFaultScenario("run-ver-budget", {
        maxSpawns: 4,
        unackSeat: "rev-openai",
      });
      assert.equal(verifierBudget.result.status, "circuit_breaker");
      if (verifierBudget.result.status === "circuit_breaker") {
        assert.equal(verifierBudget.result.code, "budget_exceeded");
        assert.equal(verifierBudget.result.fixRoundsUsed, 0);
      }
      assert.equal(verifierBudget.implementerCalls, 1);
      const budgetTicket = verifierBudget.controlPlane.inspect.checkpoint().budget?.tickets["t-tf"];
      assert.equal(budgetTicket?.codeFixRounds, 0);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("supports activeTiers, resolveActiveTier, and subagent tierFallback to secondary ModelTier via executeSubagentTierFallback", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-tier-fallback-"));
    try {
      const baseSha = "0".repeat(40);
      const shaR1 = "6".repeat(40);
      const shaR2 = "8".repeat(40);
      const config = makeTestConfig();

      async function runTierScenario(
        runId: string,
        opts: {
          readonly activeTiers?: Parameters<typeof runSingleTicketLoop>[0]["activeTiers"];
          readonly resolveActiveTier?: Parameters<typeof runSingleTicketLoop>[0]["resolveActiveTier"];
          readonly tierFallback?: Parameters<typeof runSingleTicketLoop>[0]["tierFallback"];
          readonly failPrimaryImplementer?: boolean;
          readonly failSecondaryImplementer?: boolean;
          readonly failReviewerRound1?: boolean;
        },
      ) {
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-04T15:45:00.000Z",
        });
        const paths = controlPlane.inspect.paths;
        ensureRunStateDirs(paths);
        controlPlane.lifecycle.init({
          holderId: "coord",
          tier: "primary",
          budget: createRunBudgetState({
            limits: {
              maxRunWallClockMs: 600_000,
              maxRunSubagentSpawns: 30,
              maxTicketWallClockMs: 300_000,
              maxTicketSubagentSpawns: 30,
            },
            startedAtMs: 1_000,
          }),
        });

        const gh = createFakeGh();
        const { remote } = makeRemoteAdapter(gh, baseSha);
        const spawned: RoleSpawnSpec[] = [];
        const evidenceFile = join(paths.evidenceDir, "ver-tier.log");
        writeFileSync(evidenceFile, "PASS\n", "utf8");

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => {
            spawned.push(spec);
            return {
              agentId: `${spec.fullName}|${spec.cli}|${spec.model}`,
              fullName: spec.fullName,
              paneId: "w1:p80",
              creatorPaneId: spec.creatorPaneId,
            };
          },
          sendTask: () => ({ askId: "ask-tier" }),
          waitForAck: (_handle, tag) => ({
            acked: true,
            source: "patmat_card",
            tagText: tag,
          }),
          waitForCompletion(handle) {
            const [, cli] = handle.agentId.split("|");
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "notes.md",
                  interfaceDesignSummary: "design",
                }),
              };
            }
            if (handle.fullName.includes(":implementer:")) {
              const attempt = parseHandleAttempt(handle.fullName);
              if (opts.failPrimaryImplementer && cli === "codex") {
                return {
                  completed: false,
                  timedOut: false,
                  state: "blocked",
                  error: "Error: insufficient_quota (usage_limit_reached)",
                };
              }
              if (opts.failSecondaryImplementer && cli === "claude") {
                return {
                  completed: false,
                  timedOut: false,
                  state: "blocked",
                  error: "secondary also failed",
                };
              }
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  headBranch: "ticket/t-tier",
                  headSha: attempt === 1 ? shaR1 : shaR2,
                  changeset: [{ status: "modified", path: "src/tier.ts" }],
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [{ action: `impl-${cli}-a${attempt}`, reason: "ok" }],
                }),
              };
            }
            const seatId = parseHandleSeat(handle.fullName);
            const round = parseHandleAttempt(handle.fullName);
            const activeSha = round === 1 ? shaR1 : shaR2;
            if (seatId.startsWith("ver-")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId,
                  ticketId: "t-tier",
                  round,
                  headSha: activeSha,
                  seatId,
                  role: "Verifier",
                  verdict: "PASS",
                  summary: "pass",
                  defects: [],
                  evidence: {
                    checkoutSha: activeSha,
                    cleanCheckout: true,
                    commands: [
                      {
                        command: "node --test",
                        exitCode: 0,
                        artifactRefs: [evidenceFile],
                      },
                    ],
                  },
                }),
              };
            }
            const shouldFail =
              opts.failReviewerRound1 === true &&
              round === 1 &&
              seatId === "rev-openai";
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId: "t-tier",
                round,
                headSha: activeSha,
                seatId,
                role: "Reviewer",
                verdict: shouldFail ? "FAIL" : "PASS",
                summary: shouldFail ? "needs fix" : "pass",
                defects: shouldFail
                  ? [
                      {
                        id: "d-1",
                        gate: "spec_fit",
                        premise: "p-1",
                        severity: "blocking",
                        summary: "fix edge case",
                      },
                    ]
                  : [],
              }),
            };
          },
        };

        const result = await runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: "t-tier",
            title: "Tier resolution & fallback",
            body: "body",
            acceptanceCriteria: ["AC1"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
          transport,
          remote,
          workspace: {
            repoDir: "/tmp/mock-tier-repo",
            prepareTicketWorktree: () => ({
              worktreePath: "/tmp/wt-tier",
              branchName: "ticket/t-tier",
              registeredWorktree: { runId, worktreePath: "/tmp/wt-tier" },
            }),
            prepareVerifierCheckout: ({ headSha }) => ({
              cwd: "/tmp/ver-tier",
              checkoutState: {
                checkoutSha: headSha,
                isClean: true,
                stagedFiles: [],
                unstagedFiles: [],
                untrackedFiles: [],
                isImplementerWorktree: false,
              },
            }),
            cleanupExecutor: {
              deleteRemoteBranch: () => ({ ok: true }),
              inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
              removeWorktree: () => ({ ok: true }),
            },
          },
          toolProbe: { isInstalled: () => true },
          nowMs: () => 3_000,
          ...(opts.activeTiers !== undefined ? { activeTiers: opts.activeTiers } : {}),
          ...(opts.resolveActiveTier !== undefined
            ? { resolveActiveTier: opts.resolveActiveTier }
            : {}),
          ...(opts.tierFallback !== undefined
            ? { tierFallback: opts.tierFallback }
            : {}),
        });

        return { result, controlPlane, spawned };
      }

      // 1. activeTiers routes Implementer directly to secondary tier (claude-sonnet-4-6)
      const activeSecondary = await runTierScenario("run-tier-active", {
        activeTiers: { Implementer: "secondary" },
      });
      assert.equal(activeSecondary.result.status, "merged");
      const implSpec = activeSecondary.spawned.find((s) => s.role === "Implementer");
      assert.equal(implSpec?.cli, "claude");
      assert.equal(implSpec?.model, "claude-sonnet-4-6");

      // 2. resolveActiveTier routes a specific Reviewer seat to secondary & reflects it in ledger contract
      const seatResolved = await runTierScenario("run-tier-seat-resolver", {
        resolveActiveTier: ({ role, seatId }) =>
          role === "Reviewer" && seatId === "rev-openai" ? "secondary" : "primary",
      });
      assert.equal(seatResolved.result.status, "merged");
      const revOpenAiSpec = seatResolved.spawned.find(
        (s) => s.taskTag.seat === "rev-openai",
      );
      assert.equal(revOpenAiSpec?.cli, "grok");
      assert.equal(revOpenAiSpec?.model, "grok-4");
      const ledgerSeat = loadRunLedger(seatResolved.controlPlane).rounds[0]?.contract.requiredSeats.find(
        (s) => s.seatId === "rev-openai",
      );
      assert.equal(ledgerSeat?.cli, "grok");
      assert.equal(ledgerSeat?.model, "grok-4");

      // 3. Primary Implementer exhausts -> tierFallback invokes executeSubagentTierFallback -> switches to secondary,
      //    preserves codeFixRounds, stays on secondary for Round-2 fix attempt, and merges cleanly!
      const fallbackMerged = await runTierScenario("run-tier-fallback-ok", {
        failPrimaryImplementer: true,
        failReviewerRound1: true,
        tierFallback: {
          shouldFallback: (trigger) => trigger.role === "Implementer",
          buildMode: (trigger) => ({
            track: "soft",
            handoff: {
              schemaVersion: 1,
              mode: "soft",
              pointerOnly: true,
              runId: "run-tier-fallback-ok",
              role: trigger.role,
              ticketId: "t-tier",
              fromTier: "primary",
              toTier: "secondary",
              reason: trigger.failure.reason,
              progressSummary: "Handing off implementation to secondary",
              nextSteps: ["Complete implementation"],
              artifactPointers: [
                { kind: "worktree", label: "wt", ref: trigger.cwd },
              ],
              resumeTarget: { kind: "workspace", workspaceRef: trigger.cwd },
              createdAt: "2026-12-04T15:45:00.000Z",
            },
          }),
        },
      });
      assert.equal(fallbackMerged.result.status, "merged");
      if (fallbackMerged.result.status === "merged") {
        assert.equal(fallbackMerged.result.roundsExecuted, 2);
        assert.equal(fallbackMerged.result.fixRoundsUsed, 1);
      }
      const implSpawns = fallbackMerged.spawned.filter((s) => s.role === "Implementer");
      assert.deepEqual(
        implSpawns.map((s) => `${s.taskTag.attempt}:${s.cli}`),
        ["1:codex", "1:claude", "2:claude"],
      );
      const switchedTicketBudget = fallbackMerged.controlPlane.inspect.checkpoint().budget?.tickets["t-tier"];
      assert.equal(switchedTicketBudget?.activeTiers.Implementer, "secondary");
      assert.equal(switchedTicketBudget?.techRetries, 1);
      assert.equal(switchedTicketBudget?.codeFixRounds, 1);

      // 4. tierFallback declined by shouldFallback returns original failure without spawning secondary
      const fallbackDeclined = await runTierScenario("run-tier-fallback-skip", {
        failPrimaryImplementer: true,
        tierFallback: {
          shouldFallback: () => false,
          buildMode: () => {
            throw new Error("should not build mode when shouldFallback is false");
          },
        },
      });
      assert.equal(fallbackDeclined.result.status, "circuit_breaker");
      if (fallbackDeclined.result.status === "circuit_breaker") {
        assert.equal(fallbackDeclined.result.code, "cli_quota_exhausted");
      }

      // 5. tierFallback secondary failure propagates cleanly as circuit_breaker
      const fallbackFailed = await runTierScenario("run-tier-fallback-fail", {
        failPrimaryImplementer: true,
        failSecondaryImplementer: true,
        tierFallback: {
          buildMode: (trigger) => ({
            track: "soft",
            handoff: {
              schemaVersion: 1,
              mode: "soft",
              pointerOnly: true,
              runId: "run-tier-fallback-fail",
              role: trigger.role,
              ticketId: "t-tier",
              fromTier: "primary",
              toTier: "secondary",
              reason: trigger.failure.reason,
              progressSummary: "Handing off",
              nextSteps: ["Finish"],
              artifactPointers: [],
              resumeTarget: { kind: "workspace", workspaceRef: trigger.cwd },
              createdAt: "2026-12-04T15:45:00.000Z",
            },
          }),
        },
      });
      assert.equal(fallbackFailed.result.status, "circuit_breaker");
      if (fallbackFailed.result.status === "circuit_breaker") {
        assert.equal(fallbackFailed.result.code, "secondary_dispatch_failed");
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("rejects malformed nested JSON arrays in Researcher and Implementer outputs with strict type guards", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-parse-guards-"));
    try {
      const baseSha = "0".repeat(40);
      const goodSha = "5".repeat(40);
      const config = makeTestConfig();

      async function runPayloadCheck(
        runId: string,
        researcherReply: string,
        implementerReply?: string,
      ) {
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-04T15:50:00.000Z",
        });
        const paths = controlPlane.inspect.paths;
        ensureRunStateDirs(paths);
        controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
        const gh = createFakeGh();
        const { remote } = makeRemoteAdapter(gh, baseSha);
        const evidenceFile = join(paths.evidenceDir, "parse-ver.log");
        writeFileSync(evidenceFile, "PASS\n", "utf8");

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p90",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-p" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion(handle) {
            if (handle.fullName.includes(":researcher:")) {
              return { completed: true, timedOut: false, state: "done", replyBody: researcherReply };
            }
            if (handle.fullName.includes(":implementer:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: implementerReply ?? "{}",
              };
            }
            const seatId = parseHandleSeat(handle.fullName);
            const round = parseHandleAttempt(handle.fullName);
            if (seatId.startsWith("ver-")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId,
                  ticketId: "t-parse",
                  round,
                  headSha: goodSha,
                  seatId,
                  role: "Verifier",
                  verdict: "PASS",
                  summary: "pass",
                  defects: [],
                  evidence: {
                    checkoutSha: goodSha,
                    cleanCheckout: true,
                    commands: [{ command: "node --test", exitCode: 0, artifactRefs: [evidenceFile] }],
                  },
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId: "t-parse",
                round,
                headSha: goodSha,
                seatId,
                role: "Reviewer",
                verdict: "PASS",
                summary: "pass",
                defects: [],
              }),
            };
          },
        };

        return runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: "t-parse",
            title: "Parse guard check",
            body: "body",
            acceptanceCriteria: ["AC1"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
          transport,
          remote,
          workspace: {
            repoDir: "/tmp/mock-parse-repo",
            prepareTicketWorktree: () => ({
              worktreePath: "/tmp/wt-parse",
              branchName: "ticket/t-parse",
              registeredWorktree: { runId, worktreePath: "/tmp/wt-parse" },
            }),
            prepareVerifierCheckout: ({ headSha }) => ({
              cwd: "/tmp/ver-parse",
              checkoutState: {
                checkoutSha: headSha,
                isClean: true,
                stagedFiles: [],
                unstagedFiles: [],
                untrackedFiles: [],
                isImplementerWorktree: false,
              },
            }),
            cleanupExecutor: {
              deleteRemoteBranch: () => ({ ok: true }),
              inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
              removeWorktree: () => ({ ok: true }),
            },
          },
          toolProbe: { isInstalled: () => true },
        });
      }

      const validResearcher = JSON.stringify({
        researchNotesPath: "notes.md",
        interfaceDesignSummary: "design",
      });

      // Malformed Researcher nested fields rejected
      const badResearcherPayloads = [
        JSON.stringify({ researchNotesPath: "n.md", interfaceDesignSummary: "d", artifacts: "bad" }),
        JSON.stringify({ researchNotesPath: "n.md", interfaceDesignSummary: "d", artifacts: [null] }),
        JSON.stringify({ researchNotesPath: "n.md", interfaceDesignSummary: "d", artifacts: [{ id: 1, path: "p", summary: "s", verifiableRefs: [] }] }),
        JSON.stringify({ researchNotesPath: "n.md", interfaceDesignSummary: "d", artifacts: [{ id: "a", path: 1, summary: "s", verifiableRefs: [] }] }),
        JSON.stringify({ researchNotesPath: "n.md", interfaceDesignSummary: "d", artifacts: [{ id: "a", path: "p", summary: 1, verifiableRefs: [] }] }),
        JSON.stringify({ researchNotesPath: "n.md", interfaceDesignSummary: "d", artifacts: [{ id: "a", path: "p", summary: "s", verifiableRefs: [42] }] }),
        JSON.stringify({ researchNotesPath: "n.md", interfaceDesignSummary: "d", evidenceMapping: "bad" }),
        JSON.stringify({ researchNotesPath: "n.md", interfaceDesignSummary: "d", evidenceMapping: { AC1: [123] } }),
      ];
      for (const [idx, payload] of badResearcherPayloads.entries()) {
        const res = await runPayloadCheck(`run-p-res-${idx}`, payload);
        assert.equal(res.status, "circuit_breaker");
        if (res.status === "circuit_breaker") {
          assert.equal(res.code, "invalid_researcher_output");
        }
      }

      // Malformed Implementer nested changeset / actionLog / premiseAttacks elements rejected
      const baseImpl = {
        headBranch: "ticket/t-parse",
        headSha: goodSha,
        changeset: [{ status: "modified", path: "src/ok.ts" }],
        unslopCompleted: true,
        redundantCommentsCleaned: true,
        actionLog: [{ action: "impl", reason: "ok" }],
      };
      const badImplPayloads = [
        { ...baseImpl, changeset: [null] },
        { ...baseImpl, changeset: [{ status: "modified", path: "" }] },
        { ...baseImpl, changeset: [{ status: 123, path: "src/ok.ts" }] },
        { ...baseImpl, changeset: [{ status: "unknown_status", path: "src/ok.ts" }] },
        { ...baseImpl, changeset: [{ status: "renamed", path: "src/ok.ts", oldPath: 42 }] },
        { ...baseImpl, changeset: [{ status: "modified", path: "src/ok.ts", diffContent: 42 }] },
        { ...baseImpl, changeset: [{ status: "modified", path: "src/ok.ts", declaredCategories: ["not_a_category"] }] },
        { ...baseImpl, changeset: [{ status: "modified", path: "src/ok.ts", declaredCategories: [42] }] },
        { ...baseImpl, changeset: [{ status: "modified", path: "src/ok.ts", matchedCustomRules: [42] }] },
        { ...baseImpl, actionLog: [null] },
        { ...baseImpl, actionLog: [{ action: "", reason: "ok" }] },
        { ...baseImpl, actionLog: [{ action: "ok", reason: "" }] },
        { ...baseImpl, premiseAttacks: "not-array" },
        { ...baseImpl, premiseAttacks: [null] },
        { ...baseImpl, premiseAttacks: [{ gate: 1, premise: "p", premiseStatement: "s", removalAction: "r", recordedAt: "t" }] },
        { ...baseImpl, premiseAttacks: [{ gate: "g", premise: 1, premiseStatement: "s", removalAction: "r", recordedAt: "t" }] },
        { ...baseImpl, premiseAttacks: [{ gate: "g", premise: "p", premiseStatement: 1, removalAction: "r", recordedAt: "t" }] },
        { ...baseImpl, premiseAttacks: [{ gate: "g", premise: "p", premiseStatement: "s", removalAction: 1, recordedAt: "t" }] },
        { ...baseImpl, premiseAttacks: [{ gate: "g", premise: "p", premiseStatement: "s", removalAction: "r", recordedAt: 1 }] },
        { ...baseImpl, premiseAttacks: [{ gate: "g", premise: "p", premiseStatement: "s", removalAction: "r", recordedAt: "t", imbalanceActors: [99] }] },
      ];
      for (const [idx, payload] of badImplPayloads.entries()) {
        const res = await runPayloadCheck(
          `run-p-impl-${idx}`,
          validResearcher,
          JSON.stringify(payload),
        );
        assert.equal(res.status, "circuit_breaker", `Expected bad impl #${idx} to fail`);
        if (res.status === "circuit_breaker") {
          assert.equal(res.code, "invalid_implementer_output", `Bad impl #${idx}`);
        }
      }

      // Valid optional fields on changeset & premiseAttacks are preserved and forwarded to Red Line & Convergence
      const validFull = await runPayloadCheck(
        "run-p-valid-full",
        validResearcher,
        JSON.stringify({
          ...baseImpl,
          changeset: [
            {
              status: "renamed",
              oldPath: "src/old.ts",
              path: "src/new.ts",
              diffContent: "+export const ok = 1;\n",
              matchedCustomRules: ["benign_rule"],
            },
          ],
          premiseAttacks: [
            {
              gate: "spec_fit",
              premise: "p",
              premiseStatement: "stmt",
              removalAction: "removed",
              imbalanceActors: ["Implementer"],
              recordedAt: "2026-12-04T15:50:00.000Z",
            },
          ],
        }),
      );
      assert.equal(validFull.status, "merged");

      // Preserved diffContent triggers Red Line (proving diffContent is not dropped)
      const diffContentRedLine = await runPayloadCheck(
        "run-p-diff-rl",
        validResearcher,
        JSON.stringify({
          ...baseImpl,
          changeset: [
            {
              status: "modified",
              path: "src/public/client.ts",
              diffContent: "+// BREAKING CHANGE: removed v1 endpoint\n",
            },
          ],
        }),
      );
      assert.equal(diffContentRedLine.status, "circuit_breaker");
      if (diffContentRedLine.status === "circuit_breaker") {
        assert.equal(diffContentRedLine.code, "red_line_blocked");
      }

      // Preserved unauthorized declaredCategories triggers Red Line (proving declaredCategories is not dropped)
      const declaredCatRedLine = await runPayloadCheck(
        "run-p-declared-rl",
        validResearcher,
        JSON.stringify({
          ...baseImpl,
          changeset: [
            {
              status: "modified",
              path: "src/clean.ts",
              declaredCategories: ["breaking_external_api"],
            },
          ],
        }),
      );
      assert.equal(declaredCatRedLine.status, "circuit_breaker");
      if (declaredCatRedLine.status === "circuit_breaker") {
        assert.equal(declaredCatRedLine.code, "red_line_blocked");
      }

      // Preserved matchedCustomRules triggers Red Line when rule is configured in effectiveRedLine
      const customRulePlane = openRunControlPlane({
        runId: "run-p-custom-rl",
        stateRoot,
        now: () => "2026-12-04T15:51:00.000Z",
      });
      ensureRunStateDirs(customRulePlane.inspect.paths);
      customRulePlane.lifecycle.init({ holderId: "coord", tier: "primary" });
      const customRuleGh = createFakeGh();
      const { remote: customRuleRemote } = makeRemoteAdapter(customRuleGh, baseSha);
      const customRuleRes = await runSingleTicketLoop({
        snapshot: makeFrozenSnapshot(config, baseSha, {
          effectiveRedLine: {
            ...config.redLine,
            customRules: { secret_rule: "require_spec" },
          },
        }),
        config,
        controlPlane: customRulePlane,
        expectedEpoch: 1,
        creatorPaneId: "w1:p1",
        baseEnv: makeBaseEnv(),
        ticket: {
          ticketId: "t-custom-rl",
          title: "Custom rule red line",
          body: "body",
          acceptanceCriteria: ["AC1"],
        },
        ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
        timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
        transport: {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p91",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-cr" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion: (handle) => ({
            completed: true,
            timedOut: false,
            state: "done",
            replyBody: handle.fullName.includes(":researcher:")
              ? validResearcher
              : JSON.stringify({
                  ...baseImpl,
                  changeset: [
                    {
                      status: "modified",
                      path: "src/clean.ts",
                      matchedCustomRules: ["secret_rule"],
                    },
                  ],
                }),
          }),
        },
        remote: customRuleRemote,
        workspace: {
          repoDir: "/tmp/mock-cr-repo",
          prepareTicketWorktree: () => ({
            worktreePath: "/tmp/wt-cr",
            branchName: "ticket/t-cr",
            registeredWorktree: { runId: "run-p-custom-rl", worktreePath: "/tmp/wt-cr" },
          }),
          prepareVerifierCheckout: ({ headSha }) => ({
            cwd: "/tmp/ver-cr",
            checkoutState: {
              checkoutSha: headSha,
              isClean: true,
              stagedFiles: [],
              unstagedFiles: [],
              untrackedFiles: [],
              isImplementerWorktree: false,
            },
          }),
          cleanupExecutor: {
            deleteRemoteBranch: () => ({ ok: true }),
            inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
            removeWorktree: () => ({ ok: true }),
          },
        },
        toolProbe: { isInstalled: () => true },
      });
      assert.equal(customRuleRes.status, "circuit_breaker");
      if (customRuleRes.status === "circuit_breaker") {
        assert.equal(customRuleRes.code, "red_line_blocked");
      }

      // Preserved imbalanceActors: [] on a triggered Attack the Premise is forwarded to recordPremiseAttack and rejected as invalid_premise_attack
      const emptyActorsPlane = openRunControlPlane({
        runId: "run-p-empty-actors",
        stateRoot,
        now: () => "2026-12-04T15:52:00.000Z",
      });
      const emptyActorsPaths = emptyActorsPlane.inspect.paths;
      ensureRunStateDirs(emptyActorsPaths);
      emptyActorsPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
      const emptyActorsGh = createFakeGh();
      const { remote: emptyActorsRemote } = makeRemoteAdapter(emptyActorsGh, baseSha);
      const emptyActorsEvidence = join(emptyActorsPaths.evidenceDir, "ea.log");
      writeFileSync(emptyActorsEvidence, "PASS\n", "utf8");
      const emptyActorsRes = await runSingleTicketLoop({
        snapshot: makeFrozenSnapshot(config, baseSha),
        config,
        controlPlane: emptyActorsPlane,
        expectedEpoch: 1,
        creatorPaneId: "w1:p1",
        baseEnv: makeBaseEnv(),
        ticket: {
          ticketId: "t-ea",
          title: "Empty actors check",
          body: "body",
          acceptanceCriteria: ["AC1"],
        },
        ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
        timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
        transport: {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p92",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-ea" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion: (handle) => {
            if (handle.fullName.includes(":researcher:")) {
              return { completed: true, timedOut: false, state: "done", replyBody: validResearcher };
            }
            if (handle.fullName.includes(":implementer:")) {
              const attempt = parseHandleAttempt(handle.fullName);
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  ...baseImpl,
                  ...(attempt === 4
                    ? {
                        premiseAttacks: [
                          {
                            gate: "spec_fit",
                            premise: "same premise",
                            premiseStatement: "Wrong premise",
                            removalAction: "Removed",
                            imbalanceActors: [],
                            recordedAt: "2026-12-04T15:52:00.000Z",
                          },
                        ],
                      }
                    : {}),
                }),
              };
            }
            const seatId = parseHandleSeat(handle.fullName);
            const round = parseHandleAttempt(handle.fullName);
            if (seatId.startsWith("ver-")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId: "run-p-empty-actors",
                  ticketId: "t-ea",
                  round,
                  headSha: goodSha,
                  seatId,
                  role: "Verifier",
                  verdict: "PASS",
                  summary: "pass",
                  defects: [],
                  evidence: {
                    checkoutSha: goodSha,
                    cleanCheckout: true,
                    commands: [{ command: "node --test", exitCode: 0, artifactRefs: [emptyActorsEvidence] }],
                  },
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId: "run-p-empty-actors",
                ticketId: "t-ea",
                round,
                headSha: goodSha,
                seatId,
                role: "Reviewer",
                verdict: "FAIL",
                summary: "repeated",
                defects: [
                  {
                    id: `d-${round}`,
                    gate: "spec_fit",
                    premise: "same premise",
                    severity: "blocking",
                    summary: "broken",
                  },
                ],
              }),
            };
          },
        },
        remote: emptyActorsRemote,
        workspace: {
          repoDir: "/tmp/mock-ea-repo",
          prepareTicketWorktree: () => ({
            worktreePath: "/tmp/wt-ea",
            branchName: "ticket/t-parse",
            registeredWorktree: { runId: "run-p-empty-actors", worktreePath: "/tmp/wt-ea" },
          }),
          prepareVerifierCheckout: ({ headSha }) => ({
            cwd: "/tmp/ver-ea",
            checkoutState: {
              checkoutSha: headSha,
              isClean: true,
              stagedFiles: [],
              unstagedFiles: [],
              untrackedFiles: [],
              isImplementerWorktree: false,
            },
          }),
          cleanupExecutor: {
            deleteRemoteBranch: () => ({ ok: true }),
            inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
            removeWorktree: () => ({ ok: true }),
          },
        },
        toolProbe: { isInstalled: () => true },
      });
      assert.equal(emptyActorsRes.status, "circuit_breaker");
      if (emptyActorsRes.status === "circuit_breaker") {
        assert.equal(emptyActorsRes.code, "invalid_premise_attack");
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("resolves inherit-parent cli, model, afkArgs, and reasoningBudget from parentSession across primary and secondary tier fallback dispatches", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-single-inherit-"));
    try {
      const baseSha = "1".repeat(40);
      const headSha = "2".repeat(40);
      const baseConfig = makeTestConfig();
      const inheritTier = {
        cli: "inherit-parent",
        model: "inherit-parent",
        reasoningBudget: "inherit-parent" as const,
        afkArgs: "inherit-parent" as const,
      };
      const config: LinearModeConfig = {
        ...baseConfig,
        roles: {
          ...baseConfig.roles,
          Researcher: {
            primary: inheritTier,
            secondary: baseConfig.roles.Researcher.secondary,
          },
          Implementer: {
            primary: {
              ...baseConfig.roles.Implementer.primary,
              cli: "codex",
              model: "gpt-5.4",
            },
            secondary: inheritTier,
          },
          Reviewer: [
            {
              seatId: "rev-1",
              primary: inheritTier,
              secondary: requireDefined(baseConfig.roles.Reviewer[0], "reviewer[0]").secondary,
            },
          ],
          Verifier: [
            {
              seatId: "ver-1",
              primary: inheritTier,
              secondary: requireDefined(baseConfig.roles.Verifier[0], "verifier[0]").secondary,
            },
          ],
        },
      };

      const controlPlane = openRunControlPlane({
        runId: "run-inherit-parent",
        stateRoot,
        now: () => "2026-12-04T16:30:00.000Z",
      });
      const paths = controlPlane.inspect.paths;
      ensureRunStateDirs(paths);
      controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });

      const gh = createFakeGh();
      const { remote } = makeRemoteAdapter(gh, baseSha);
      const evidencePath = join(paths.evidenceDir, "inherit-ver.log");
      writeFileSync(evidencePath, "PASS\n", "utf8");

      const spawnedSpecs: RoleSpawnSpec[] = [];
      let implCalls = 0;

      const res = await runSingleTicketLoop({
        snapshot: makeFrozenSnapshot(config, baseSha, {
          executionMode: "candidate_pr_only",
        }),
        config,
        controlPlane,
        expectedEpoch: 1,
        creatorPaneId: "w1:p1",
        baseEnv: makeBaseEnv(),
        parentSession: {
          cli: "claude",
          model: "claude-opus-4-6",
          afkArgs: ["--dangerously-skip-permissions"],
          reasoningBudget: "xhigh",
        },
        ticket: {
          ticketId: "t-inherit",
          title: "Inherit parent config",
          body: "Verify inherit-parent propagation",
          acceptanceCriteria: ["AC1"],
        },
        ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
        timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
        tierFallback: {
          buildMode: ({ cwd }) => ({
            track: "soft",
            handoff: {
              schemaVersion: 1,
              mode: "soft",
              pointerOnly: true,
              runId: "run-inherit-parent",
              role: "Implementer",
              ticketId: "t-inherit",
              fromTier: "primary",
              toTier: "secondary",
              reason: "primary exhausted",
              progressSummary: "Hand off to secondary",
              nextSteps: ["Finish implementation"],
              artifactPointers: [],
              resumeTarget: { kind: "workspace", workspaceRef: cwd },
              createdAt: "2026-12-04T16:30:00.000Z",
            },
          }),
        },
        transport: {
          spawn: (spec) => {
            spawnedSpecs.push(spec);
            return {
              agentId: spec.fullName,
              fullName: spec.fullName,
              paneId: `w1:p-${spawnedSpecs.length}`,
              creatorPaneId: spec.creatorPaneId,
            };
          },
          sendTask: () => ({ askId: `ask-${spawnedSpecs.length}` }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion: (handle) => {
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "docs/research/t-inherit.md",
                  interfaceDesignSummary: "Clean interface",
                }),
              };
            }
            if (handle.fullName.includes(":implementer:")) {
              implCalls += 1;
              if (implCalls === 1) {
                return {
                  completed: false,
                  timedOut: false,
                  state: "blocked",
                  error: "Error: insufficient_quota (usage_limit_reached)",
                };
              }
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  headBranch: "ticket/t-inherit",
                  headSha,
                  changeset: [{ path: "src/app.ts", status: "modified" }],
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [{ action: "implement", reason: "done" }],
                }),
              };
            }
            if (handle.fullName.includes(":rev-1:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId: "run-inherit-parent",
                  ticketId: "t-inherit",
                  round: 1,
                  headSha,
                  seatId: "rev-1",
                  role: "Reviewer",
                  verdict: "PASS",
                  summary: "Looks good",
                  defects: [],
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId: "run-inherit-parent",
                ticketId: "t-inherit",
                round: 1,
                headSha,
                seatId: "ver-1",
                role: "Verifier",
                verdict: "PASS",
                summary: "Tests pass",
                defects: [],
                evidence: {
                  checkoutSha: headSha,
                  cleanCheckout: true,
                  commands: [
                    { command: "node --test", exitCode: 0, artifactRefs: [evidencePath] },
                  ],
                },
              }),
            };
          },
        },
        remote,
        workspace: {
          repoDir: "/tmp/mock-inherit-repo",
          prepareTicketWorktree: () => ({
            worktreePath: "/tmp/wt-inherit",
            branchName: "ticket/t-inherit",
            registeredWorktree: { runId: "run-inherit-parent", worktreePath: "/tmp/wt-inherit" },
          }),
          prepareVerifierCheckout: ({ headSha: sha }) => ({
            cwd: "/tmp/ver-inherit",
            checkoutState: {
              checkoutSha: sha,
              isClean: true,
              stagedFiles: [],
              unstagedFiles: [],
              untrackedFiles: [],
              isImplementerWorktree: false,
            },
          }),
          cleanupExecutor: {
            deleteRemoteBranch: () => ({ ok: true }),
            inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
            removeWorktree: () => ({ ok: true }),
          },
        },
        toolProbe: { isInstalled: () => true },
      });

      assert.equal(res.status, "candidate_pr_ready");

      // Researcher (primary inherit-parent)
      const resSpec = requireDefined(
        spawnedSpecs.find((s) => s.role === "Researcher"),
        "Researcher spec",
      );
      assert.equal(resSpec.cli, "claude");
      assert.equal(resSpec.model, "claude-opus-4-6");
      assert.deepEqual(resSpec.args, [
        "--dangerously-skip-permissions",
        "--effort",
        "xhigh",
      ]);

      // Implementer attempt 1 (explicit codex/gpt-5.4 must NOT be overwritten)
      const implSpecs = spawnedSpecs.filter((s) => s.role === "Implementer");
      assert.equal(implSpecs.length, 2);
      const implFirst = requireDefined(implSpecs[0], "impl spec 0");
      const implSecond = requireDefined(implSpecs[1], "impl spec 1");
      assert.equal(implFirst.cli, "codex");
      assert.equal(implFirst.model, "gpt-5.4");

      // Implementer attempt 2 (secondary tier fallback inherit-parent)
      assert.equal(implSecond.cli, "claude");
      assert.equal(implSecond.model, "claude-opus-4-6");
      assert.deepEqual(implSecond.args, [
        "--dangerously-skip-permissions",
        "--effort",
        "xhigh",
      ]);

      // Reviewer (inherit-parent + read-only sandbox for resolved claude CLI, unsafe write flags stripped)
      const revSpec = requireDefined(
        spawnedSpecs.find((s) => s.role === "Reviewer"),
        "Reviewer spec",
      );
      assert.equal(revSpec.cli, "claude");
      assert.equal(revSpec.model, "claude-opus-4-6");
      assert.deepEqual(revSpec.args, [
        "--effort",
        "xhigh",
        "--permission-mode",
        "plan",
      ]);

      // Verifier (inherit-parent)
      const verSpec = requireDefined(
        spawnedSpecs.find((s) => s.role === "Verifier"),
        "Verifier spec",
      );
      assert.equal(verSpec.cli, "claude");
      assert.equal(verSpec.model, "claude-opus-4-6");
      assert.deepEqual(verSpec.args, [
        "--dangerously-skip-permissions",
        "--effort",
        "xhigh",
      ]);

      // Run Ledger requiredSeats recorded resolved cli & model (never literal "inherit-parent")
      const ledger = loadRunLedger(controlPlane);
      assert.deepEqual(
        requireDefined(ledger.rounds[0], "round 0").contract.requiredSeats.map((s) => ({
          seatId: s.seatId,
          cli: s.cli,
          model: s.model,
        })),
        [
          { seatId: "rev-1", cli: "claude", model: "claude-opus-4-6" },
          { seatId: "ver-1", cli: "claude", model: "claude-opus-4-6" },
        ],
      );
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("dispatches roles via dispatchNativeSubagent when nativeFallback is provided and enforces candidate_pr_only when auto-merge safeguards are missing", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "lm-single-native-"));
    try {
      const baseSha = "3".repeat(40);
      const headSha = "4".repeat(40);
      const config = makeTestConfig();

      const makeNativeHarness = (
        runId: string,
        matrixOverrides?: Parameters<typeof buildCapabilityMatrix>[0]["overrides"],
        failResearch?: boolean,
      ) => {
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-04T17:00:00.000Z",
        });
        const paths = controlPlane.inspect.paths;
        ensureRunStateDirs(paths);
        controlPlane.lifecycle.init({
          holderId: "coord",
          tier: "primary",
          budget: createRunBudgetState({
            limits: {
              maxRunWallClockMs: 600_000,
              maxRunSubagentSpawns: 20,
              maxTicketWallClockMs: 300_000,
              maxTicketSubagentSpawns: 20,
            },
            startedAtMs: 1_000,
          }),
        });
        const gh = createFakeGh();
        const { remote } = makeRemoteAdapter(gh, baseSha);
        const evidencePath = join(paths.evidenceDir, "native-ver.log");
        writeFileSync(evidencePath, "PASS\n", "utf8");
        const requests: NativeSubagentRequest[] = [];
        const matrix = buildCapabilityMatrix({
          transport: detectTransportMode({ env: { CLAUDECODE: "1" } }),
          ...(matrixOverrides !== undefined ? { overrides: matrixOverrides } : {}),
        });
        const runner: NativeSubagentRunner = {
          invoke: (request) => {
            requests.push(request);
            if (request.role === "Researcher") {
              if (failResearch) {
                return { ok: false, error: "host subagent crashed" };
              }
              return {
                ok: true,
                output: JSON.stringify({
                  researchNotesPath: "docs/research/native.md",
                  interfaceDesignSummary: "Native subagent design",
                }),
              };
            }
            if (request.role === "Implementer") {
              return {
                ok: true,
                output: JSON.stringify({
                  headBranch: `ticket/${runId}`,
                  headSha,
                  changeset: [{ path: "src/native.ts", status: "added" }],
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [{ action: "implement", reason: "native slice" }],
                }),
              };
            }
            if (request.role === "Reviewer") {
              return {
                ok: true,
                output: JSON.stringify({
                  runId,
                  ticketId: "t-native",
                  round: 1,
                  headSha,
                  seatId: request.taskTag.seat,
                  role: "Reviewer",
                  verdict: "PASS",
                  summary: "Review PASS",
                  defects: [],
                }),
              };
            }
            return {
              ok: true,
              output: JSON.stringify({
                runId,
                ticketId: "t-native",
                round: 1,
                headSha,
                seatId: request.taskTag.seat,
                role: "Verifier",
                verdict: "PASS",
                summary: "Verify PASS",
                defects: [],
                evidence: {
                  checkoutSha: headSha,
                  cleanCheckout: true,
                  commands: [
                    { command: "node --test", exitCode: 0, artifactRefs: [evidencePath] },
                  ],
                },
              }),
            };
          },
        };
        const workspace: SingleTicketWorkspaceAdapter = {
          repoDir: "/tmp/mock-native-repo",
          prepareTicketWorktree: () => ({
            worktreePath: `/tmp/wt-${runId}`,
            branchName: `ticket/${runId}`,
            registeredWorktree: { runId, worktreePath: `/tmp/wt-${runId}` },
          }),
          prepareVerifierCheckout: ({ headSha: sha }) => ({
            cwd: `/tmp/ver-${runId}`,
            checkoutState: {
              checkoutSha: sha,
              isClean: true,
              stagedFiles: [],
              unstagedFiles: [],
              untrackedFiles: [],
              isImplementerWorktree: false,
            },
          }),
          cleanupExecutor: {
            deleteRemoteBranch: () => ({ ok: true }),
            inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
            removeWorktree: () => ({ ok: true }),
          },
        };
        return { controlPlane, remote, matrix, runner, requests, workspace };
      };

      // 1. Degraded native host with full_auto requested MUST lock to candidate_pr_only and never merge
      const degraded = makeNativeHarness("run-native-degraded");
      let mergeCalled = false;
      const guardedRemote: SingleTicketRemoteAdapter = {
        ...degraded.remote,
        mergePullRequest: (cmd) => {
          mergeCalled = true;
          return degraded.remote.mergePullRequest(cmd);
        },
      };
      const degradedRes = await runSingleTicketLoop({
        snapshot: makeFrozenSnapshot(config, baseSha, { executionMode: "full_auto" }),
        config,
        controlPlane: degraded.controlPlane,
        expectedEpoch: 1,
        creatorPaneId: "native-host",
        baseEnv: makeBaseEnv(),
        ticket: {
          ticketId: "t-native",
          title: "Native fallback ticket",
          body: "body",
          acceptanceCriteria: ["AC1"],
        },
        ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
        timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
        nativeFallback: { matrix: degraded.matrix, runner: degraded.runner },
        remote: guardedRemote,
        workspace: degraded.workspace,
        toolProbe: { isInstalled: () => true },
        nowMs: () => 2_000,
      });

      assert.equal(degradedRes.status, "candidate_pr_ready");
      assert.equal(mergeCalled, false);
      assert.ok(degraded.requests.length >= 4);
      assert.ok(degraded.requests.every((r) => r.host === "claude-code"));
      assert.ok(degraded.requests.every((r) => r.gitHubWriteTokensStripped && r.env.GH_TOKEN === undefined));
      assert.ok(
        degraded.requests
          .filter((r) => r.role === "Reviewer")
          .every((r) => r.readOnlyRequested && r.readOnlyEnforced),
      );
      assert.ok(
        degradedRes.actionLog.some(
          (entry) =>
            entry.action === "stop_candidate_pr_only" &&
            entry.reason.includes("Unattended auto-merge refused"),
        ),
      );

      // 2. Native subagent execution failure increments techRetries and returns circuit_breaker
      const failing = makeNativeHarness("run-native-fail", undefined, true);
      const failRes = await runSingleTicketLoop({
        snapshot: makeFrozenSnapshot(config, baseSha, { executionMode: "full_auto" }),
        config,
        controlPlane: failing.controlPlane,
        expectedEpoch: 1,
        creatorPaneId: "native-host",
        baseEnv: makeBaseEnv(),
        ticket: {
          ticketId: "t-native",
          title: "Native failure",
          body: "body",
          acceptanceCriteria: ["AC1"],
        },
        ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
        timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
        nativeFallback: { matrix: failing.matrix, runner: failing.runner },
        remote: failing.remote,
        workspace: failing.workspace,
        toolProbe: { isInstalled: () => true },
        nowMs: () => 2_000,
      });
      assert.equal(failRes.status, "circuit_breaker");
      if (failRes.status === "circuit_breaker") {
        assert.equal(failRes.code, "execution_failed");
        assert.equal(failRes.reason, "host subagent crashed");
      }
      assert.equal(
        failing.controlPlane.inspect.checkpoint().budget?.tickets["t-native"]?.techRetries,
        1,
      );

      // 3. Native host with all auto-merge safeguards verified permits full_auto Merge Gate landing
      const eligible = makeNativeHarness("run-native-eligible", {
        crossVendorBlindReview: true,
        paneHardExhaustionTakeover: true,
        independentProcessCancel: true,
      });
      const eligibleRes = await runSingleTicketLoop({
        snapshot: makeFrozenSnapshot(config, baseSha, { executionMode: "full_auto" }),
        config,
        controlPlane: eligible.controlPlane,
        expectedEpoch: 1,
        creatorPaneId: "native-host",
        baseEnv: makeBaseEnv(),
        ticket: {
          ticketId: "t-native",
          title: "Native eligible auto-merge",
          body: "body",
          acceptanceCriteria: ["AC1"],
        },
        ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
        timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
        nativeFallback: { matrix: eligible.matrix, runner: eligible.runner },
        remote: eligible.remote,
        workspace: eligible.workspace,
        toolProbe: { isInstalled: () => true },
        nowMs: () => 2_000,
      });
      assert.equal(eligibleRes.status, "merged");
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});

describe("Wave-2 Issue #7 fixes: lease/pause fencing, dynamic base, wiring, cumulative changeset, and crash safety", () => {
  it("enforces Lease Epoch and paused/stopped checkpoint status even without budget before subagent dispatch and before closeTicketIssue/updatePullRequestHead/commentPullRequest", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-wave2-fence-"));
    try {
      const baseSha = "0".repeat(40);
      const shaR1 = "1".repeat(40);
      const shaR2 = "2".repeat(40);
      const config = makeTestConfig();

      function setupNoBudgetRun(runId: string) {
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-05T06:00:00.000Z",
        });
        const paths = controlPlane.inspect.paths;
        ensureRunStateDirs(paths);
        controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
        const evidenceFile = join(paths.evidenceDir, "ver.log");
        writeFileSync(evidenceFile, "OK\n", "utf8");
        return { paths, controlPlane, evidenceFile };
      }

      function pauseRun(controlPlane: RunControlPlane, message: string) {
        controlPlane.lifecycle.humanPause.begin({
          expectedEpoch: 1,
          holderId: "human-controller",
          message,
          baseline: {
            specId: "s",
            specSnapshotHash: "h",
            baseBranch: "main",
            baseSha: "0".repeat(40),
            tickets: [],
          },
        });
      }

      function markRunStatus(
        controlPlane: RunControlPlane,
        status: "completed" | "failed",
      ) {
        controlPlane.lease(1, "coord-primary").finish({ status });
      }

      function makeSimpleWorkspace(runId: string): SingleTicketWorkspaceAdapter {
        return {
          repoDir: "/tmp/mock-fence-repo",
          prepareTicketWorktree: () => ({
            worktreePath: `/tmp/wt-${runId}`,
            branchName: `ticket/${runId}`,
            registeredWorktree: { runId, worktreePath: `/tmp/wt-${runId}` },
          }),
          prepareVerifierCheckout: ({ headSha }) => ({
            cwd: `/tmp/ver-${runId}`,
            checkoutState: {
              checkoutSha: headSha,
              isClean: true,
              stagedFiles: [],
              unstagedFiles: [],
              untrackedFiles: [],
              isImplementerWorktree: false,
            },
          }),
          cleanupExecutor: {
            deleteRemoteBranch: () => ({ ok: true }),
            inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
            removeWorktree: () => ({ ok: true }),
          },
        };
      }

      // 1a. Paused without budget before Implementer dispatch halts cleanly without spawning Implementer
      {
        const runId = "run-fence-pause-nobudget";
        const { controlPlane } = setupNoBudgetRun(runId);
        const gh = createFakeGh();
        const { remote } = makeRemoteAdapter(gh, baseSha);
        const spawnedRoles: string[] = [];

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => {
            spawnedRoles.push(spec.role);
            return {
              agentId: spec.fullName,
              fullName: spec.fullName,
              paneId: "w1:p10",
              creatorPaneId: spec.creatorPaneId,
            };
          },
          sendTask: () => ({ askId: "ask-1" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion: (handle) => {
            if (handle.fullName.includes(":researcher:")) {
              pauseRun(controlPlane, "Human requested pause after research");
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "docs/research/p.md",
                  interfaceDesignSummary: "summary",
                }),
              };
            }
            throw new Error(`Unexpected dispatch after pause: ${handle.fullName}`);
          },
        };

        const res = await runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: "t-pause-nobudget",
            title: "Pause without budget",
            body: "body",
            acceptanceCriteria: ["AC1"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
          transport,
          remote,
          workspace: makeSimpleWorkspace(runId),
          toolProbe: { isInstalled: () => true },
        });

        assert.equal(res.status, "paused");
        if (res.status === "paused") {
          assert.equal(res.runStatus, "paused");
          assert.equal(res.code, "run_paused");
          assert.equal(res.unlockDownstream, false);
          assert.equal(res.routeToHumanQueue, false);
          assert.ok(res.reason.includes("Human requested pause after research"));
        }
        assert.deepEqual(spawnedRoles, ["Researcher"]);
      }

      // 1b. Completed / failed checkpoint without budget halts cleanly as stopped before any dispatch
      for (const terminalStatus of ["completed", "failed"] as const) {
        const runId = `run-fence-${terminalStatus}`;
        const { controlPlane } = setupNoBudgetRun(runId);
        markRunStatus(controlPlane, terminalStatus);
        const gh = createFakeGh();
        const { remote } = makeRemoteAdapter(gh, baseSha);
        let spawns = 0;

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => {
            spawns += 1;
            return {
              agentId: spec.fullName,
              fullName: spec.fullName,
              paneId: "w1:p11",
              creatorPaneId: spec.creatorPaneId,
            };
          },
          sendTask: () => ({ askId: "ask-1" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion: () => ({ completed: true, timedOut: false, state: "done", replyBody: "{}" }),
        };

        const res = await runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: `t-${terminalStatus}`,
            title: "Stopped run",
            body: "body",
            acceptanceCriteria: ["AC1"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
          transport,
          remote,
          workspace: makeSimpleWorkspace(runId),
          toolProbe: { isInstalled: () => true },
        });

        assert.equal(res.status, "stopped");
        if (res.status === "stopped") {
          assert.equal(res.runStatus, terminalStatus);
          assert.equal(res.code, "run_not_running");
          assert.equal(res.unlockDownstream, false);
        }
        assert.equal(spawns, 0);
      }

      // 1c. Stale Lease Epoch without budget throws StaleLeaseEpochError before Implementer dispatch
      {
        const runId = "run-fence-epoch-nobudget";
        const { controlPlane } = setupNoBudgetRun(runId);
        const gh = createFakeGh();
        const { remote } = makeRemoteAdapter(gh, baseSha);
        const spawnedRoles: string[] = [];

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => {
            spawnedRoles.push(spec.role);
            return {
              agentId: spec.fullName,
              fullName: spec.fullName,
              paneId: "w1:p12",
              creatorPaneId: spec.creatorPaneId,
            };
          },
          sendTask: () => ({ askId: "ask-1" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion: (handle) => {
            if (handle.fullName.includes(":researcher:")) {
              controlPlane.lifecycle.bumpLeaseEpoch({
                nextHolderId: "coord-secondary",
                tier: "secondary",
                expectedCurrentEpoch: 1,
              });
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "docs/research/e.md",
                  interfaceDesignSummary: "summary",
                }),
              };
            }
            throw new Error(`Unexpected dispatch after epoch bump: ${handle.fullName}`);
          },
        };

        await assert.rejects(
          () =>
            runSingleTicketLoop({
              snapshot: makeFrozenSnapshot(config, baseSha),
              config,
              controlPlane,
              expectedEpoch: 1,
              creatorPaneId: "w1:p1",
              baseEnv: makeBaseEnv(),
              ticket: {
                ticketId: "t-epoch-nobudget",
                title: "Epoch without budget",
                body: "body",
                acceptanceCriteria: ["AC1"],
              },
              ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
              timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
              transport,
              remote,
              workspace: makeSimpleWorkspace(runId),
              toolProbe: { isInstalled: () => true },
            }),
          StaleLeaseEpochError,
        );
        assert.deepEqual(spawnedRoles, ["Researcher"]);
      }

      // 2a. Fenced closeTicketIssue: paused or stale epoch after investigation Verifier approves MUST NOT close issue
      for (const mode of ["pause", "stale_epoch"] as const) {
        const runId = `run-fence-close-${mode}`;
        const { controlPlane } = setupNoBudgetRun(runId);
        const gh = createFakeGh();
        const { remote, closedIssues } = makeRemoteAdapter(gh, baseSha);

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p13",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-inv" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion: (handle) => {
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "docs/research/inv.md",
                  interfaceDesignSummary: "investigation only",
                  hasCodeChanges: false,
                  artifacts: [
                    {
                      id: "art-1",
                      path: "docs/research/inv.md",
                      summary: "findings",
                      verifiableRefs: ["ref-1"],
                    },
                  ],
                  evidenceMapping: { AC1: ["art-1"] },
                }),
              };
            }
            if (mode === "pause") {
              pauseRun(controlPlane, "Paused before closing investigation issue");
            } else {
              controlPlane.lifecycle.bumpLeaseEpoch({
                nextHolderId: "coord-secondary",
                tier: "secondary",
                expectedCurrentEpoch: 1,
              });
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({ approved: true, summary: "verified" }),
            };
          },
        };

        const runInv = () =>
          runSingleTicketLoop({
            snapshot: makeFrozenSnapshot(config, baseSha),
            config,
            controlPlane,
            expectedEpoch: 1,
            creatorPaneId: "w1:p1",
            baseEnv: makeBaseEnv(),
            ticket: {
              ticketId: `t-inv-${mode}`,
              title: "Investigation ticket",
              body: "Research only",
              acceptanceCriteria: ["AC1"],
              explicitPlaybook: "investigation",
              nonCodeInvestigation: true,
            },
            ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
            timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
            transport,
            remote,
            workspace: makeSimpleWorkspace(runId),
            toolProbe: { isInstalled: () => true },
          });

        if (mode === "pause") {
          const res = await runInv();
          assert.equal(res.status, "paused");
          assert.equal(closedIssues.length, 0);
        } else {
          await assert.rejects(runInv, StaleLeaseEpochError);
          assert.equal(closedIssues.length, 0);
        }
      }

      // 2b. Fenced updatePullRequestHead: paused or stale epoch right before PR head update MUST NOT push update
      for (const mode of ["pause", "stale_epoch"] as const) {
        const runId = `run-fence-update-pr-${mode}`;
        const { controlPlane, evidenceFile } = setupNoBudgetRun(runId);
        const gh = createFakeGh();
        const { remote: baseRemote } = makeRemoteAdapter(gh, baseSha);
        let updateHeadCalls = 0;
        const guardedRemote: SingleTicketRemoteAdapter = {
          ...baseRemote,
          updatePullRequestHead(input) {
            updateHeadCalls += 1;
            return baseRemote.updatePullRequestHead(input);
          },
        };

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p14",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-upd" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion: (handle) => {
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "docs/research/u.md",
                  interfaceDesignSummary: "design",
                }),
              };
            }
            if (handle.fullName.includes(":implementer:")) {
              const isFix = handle.fullName.endsWith(":a2");
              if (isFix) {
                if (mode === "pause") {
                  pauseRun(controlPlane, "Paused right before updatePullRequestHead");
                } else {
                  controlPlane.lifecycle.bumpLeaseEpoch({
                    nextHolderId: "coord-secondary",
                    tier: "secondary",
                    expectedCurrentEpoch: 1,
                  });
                }
              }
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  headBranch: `ticket/${runId}`,
                  headSha: isFix ? shaR2 : shaR1,
                  changeset: [{ status: "modified", path: "src/app.ts" }],
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [{ action: "impl", reason: "ok" }],
                }),
              };
            }
            const parts = handle.fullName.split(":");
            const seatId = parts[2] ?? "";
            if (seatId.startsWith("ver-")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId,
                  ticketId: `t-upd-${mode}`,
                  round: 1,
                  headSha: shaR1,
                  seatId,
                  role: "Verifier",
                  verdict: "PASS",
                  summary: "pass",
                  defects: [],
                  evidence: {
                    checkoutSha: shaR1,
                    cleanCheckout: true,
                    commands: [
                      { command: "node --test", exitCode: 0, artifactRefs: [evidenceFile] },
                    ],
                  },
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId: `t-upd-${mode}`,
                round: 1,
                headSha: shaR1,
                seatId,
                role: "Reviewer",
                verdict: seatId === "rev-openai" ? "FAIL" : "PASS",
                summary: seatId === "rev-openai" ? "needs fix" : "pass",
                defects:
                  seatId === "rev-openai"
                    ? [
                        {
                          id: "d-1",
                          gate: "spec_fit",
                          premise: "p-1",
                          severity: "blocking",
                          summary: "fix required",
                        },
                      ]
                    : [],
              }),
            };
          },
        };

        const runFix = () =>
          runSingleTicketLoop({
            snapshot: makeFrozenSnapshot(config, baseSha),
            config,
            controlPlane,
            expectedEpoch: 1,
            creatorPaneId: "w1:p1",
            baseEnv: makeBaseEnv(),
            ticket: {
              ticketId: `t-upd-${mode}`,
              title: "Fenced PR head update",
              body: "body",
              acceptanceCriteria: ["AC1"],
            },
            ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
            timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
            transport,
            remote: guardedRemote,
            workspace: makeSimpleWorkspace(runId),
            toolProbe: { isInstalled: () => true },
          });

        if (mode === "pause") {
          const res = await runFix();
          assert.equal(res.status, "paused");
          assert.equal(res.prCreated, true);
          assert.equal(updateHeadCalls, 0);
        } else {
          await assert.rejects(runFix, StaleLeaseEpochError);
          assert.equal(updateHeadCalls, 0);
        }
      }

      // 2c. Fenced commentPullRequest & submitGateMerge: pausing right before PR comment or Merge Gate halts cleanly with zero remote writes
      for (const stage of ["before_create_pr", "before_comment_pr", "before_merge"] as const) {
        const runId = `run-fence-${stage}`;
        const { controlPlane, evidenceFile } = setupNoBudgetRun(runId);
        const gh = createFakeGh();
        const { remote: baseRemote, createdPrNumbers, mergeCommands } = makeRemoteAdapter(
          gh,
          baseSha,
        );
        let commentCalls = 0;
        const guardedRemote: SingleTicketRemoteAdapter = {
          ...baseRemote,
          commentPullRequest(prNumber, body) {
            commentCalls += 1;
            if (stage === "before_merge") {
              pauseRun(controlPlane, "Paused right before Merge Gate");
            }
            return baseRemote.commentPullRequest(prNumber, body);
          },
        };

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p15",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-stage" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion: (handle) => {
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "docs/research/st.md",
                  interfaceDesignSummary: "design",
                }),
              };
            }
            if (handle.fullName.includes(":implementer:")) {
              if (stage === "before_create_pr") {
                pauseRun(controlPlane, "Paused right before createPullRequest");
              }
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  headBranch: `ticket/${runId}`,
                  headSha: shaR1,
                  changeset: [{ status: "added", path: "src/st.ts" }],
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [{ action: "impl", reason: "ok" }],
                }),
              };
            }
            const seatId = parseHandleSeat(handle.fullName);
            if (seatId.startsWith("ver-")) {
              if (stage === "before_comment_pr") {
                pauseRun(controlPlane, "Paused right before commentPullRequest");
              }
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId,
                  ticketId: `t-${stage}`,
                  round: 1,
                  headSha: shaR1,
                  seatId,
                  role: "Verifier",
                  verdict: "PASS",
                  summary: "pass",
                  defects: [],
                  evidence: {
                    checkoutSha: shaR1,
                    cleanCheckout: true,
                    commands: [
                      { command: "node --test", exitCode: 0, artifactRefs: [evidenceFile] },
                    ],
                  },
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId: `t-${stage}`,
                round: 1,
                headSha: shaR1,
                seatId,
                role: "Reviewer",
                verdict: "PASS",
                summary: "pass",
                defects: [],
              }),
            };
          },
        };

        const res = await runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: `t-${stage}`,
            title: `Fenced ${stage}`,
            body: "body",
            acceptanceCriteria: ["AC1"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
          transport,
          remote: guardedRemote,
          workspace: makeSimpleWorkspace(runId),
          toolProbe: { isInstalled: () => true },
        });

        assert.equal(res.status, "paused");
        if (stage === "before_create_pr") {
          assert.equal(createdPrNumbers.length, 0);
        }
        if (stage === "before_comment_pr") {
          assert.equal(commentCalls, 0);
        }
        assert.equal(mergeCommands.length, 0);
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("honors dynamic targetBaseBranch and targetBaseSha for worktree, PR creation, Merge Gate, reconciliation, and direct-push guard", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-wave2-dynbase-"));
    try {
      const startupBaseSha = "0".repeat(40);
      const liveBaseSha = "a".repeat(40);
      const headSha = "b".repeat(40);
      const config = makeTestConfig();

      const runId = "run-dynamic-base";
      const controlPlane = openRunControlPlane({
        runId,
        stateRoot,
        now: () => "2026-12-05T06:10:00.000Z",
      });
      const paths = controlPlane.inspect.paths;
      ensureRunStateDirs(paths);
      controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
      const evidenceFile = join(paths.evidenceDir, "dyn-ver.log");
      writeFileSync(evidenceFile, "PASS\n", "utf8");

      const gh = createFakeGh();
      gh.advanceBase("integration/spec-42", liveBaseSha);
      const { remote: baseRemote } = makeRemoteAdapter(gh, startupBaseSha);

      const capturedPrBases: { readonly baseBranch: string; readonly baseSha: string }[] = [];
      let worktreeBaseBranch = "";
      const remote: SingleTicketRemoteAdapter = {
        ...baseRemote,
        createPullRequest(input) {
          capturedPrBases.push({ baseBranch: input.baseBranch, baseSha: input.baseSha });
          return baseRemote.createPullRequest(input);
        },
      };

      const transport: HerdrPatmatTransport = {
        spawn: (spec) => ({
          agentId: spec.fullName,
          fullName: spec.fullName,
          paneId: "w1:p20",
          creatorPaneId: spec.creatorPaneId,
        }),
        sendTask: () => ({ askId: "ask-dyn" }),
        waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
        waitForCompletion: (handle) => {
          if (handle.fullName.includes(":researcher:")) {
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                researchNotesPath: "docs/research/dyn.md",
                interfaceDesignSummary: "dynamic base design",
              }),
            };
          }
          if (handle.fullName.includes(":implementer:")) {
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                headBranch: "ticket/t-dyn",
                headSha,
                changeset: [{ status: "added", path: "src/dyn.ts" }],
                unslopCompleted: true,
                redundantCommentsCleaned: true,
                actionLog: [{ action: "impl", reason: "ok" }],
              }),
            };
          }
          const seatId = handle.fullName.split(":")[2] ?? "";
          if (seatId.startsWith("ver-")) {
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId: "t-dyn",
                round: 1,
                headSha,
                seatId,
                role: "Verifier",
                verdict: "PASS",
                summary: "pass",
                defects: [],
                evidence: {
                  checkoutSha: headSha,
                  cleanCheckout: true,
                  commands: [
                    { command: "node --test", exitCode: 0, artifactRefs: [evidenceFile] },
                  ],
                },
              }),
            };
          }
          return {
            completed: true,
            timedOut: false,
            state: "done",
            replyBody: JSON.stringify({
              runId,
              ticketId: "t-dyn",
              round: 1,
              headSha,
              seatId,
              role: "Reviewer",
              verdict: "PASS",
              summary: "pass",
              defects: [],
            }),
          };
        },
      };

      const res = await runSingleTicketLoop({
        snapshot: makeFrozenSnapshot(config, startupBaseSha, { baseBranch: "main" }),
        targetBaseBranch: "integration/spec-42",
        targetBaseSha: liveBaseSha,
        config,
        controlPlane,
        expectedEpoch: 1,
        creatorPaneId: "w1:p1",
        baseEnv: makeBaseEnv(),
        ticket: {
          ticketId: "t-dyn",
          title: "Dynamic base ticket",
          body: "body",
          acceptanceCriteria: ["AC1"],
        },
        ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
        timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
        transport,
        remote,
        workspace: {
          repoDir: "/tmp/mock-dyn-repo",
          prepareTicketWorktree: ({ baseBranch }) => {
            worktreeBaseBranch = baseBranch;
            return {
              worktreePath: "/tmp/wt-dyn",
              branchName: "ticket/t-dyn",
              registeredWorktree: { runId, worktreePath: "/tmp/wt-dyn" },
            };
          },
          prepareVerifierCheckout: ({ headSha: sha }) => ({
            cwd: "/tmp/ver-dyn",
            checkoutState: {
              checkoutSha: sha,
              isClean: true,
              stagedFiles: [],
              unstagedFiles: [],
              untrackedFiles: [],
              isImplementerWorktree: false,
            },
          }),
          cleanupExecutor: {
            deleteRemoteBranch: () => ({ ok: true }),
            inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
            removeWorktree: () => ({ ok: true }),
          },
        },
        toolProbe: { isInstalled: () => true },
      });

      assert.equal(res.status, "merged");
      assert.equal(worktreeBaseBranch, "integration/spec-42");
      assert.deepEqual(capturedPrBases, [
        { baseBranch: "integration/spec-42", baseSha: liveBaseSha },
      ]);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("serializes Verifier runs through verificationLock across concurrent tickets and investigation closure", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-wave2-vlock-"));
    try {
      const baseSha = "0".repeat(40);
      const headSha = "c".repeat(40);
      const config = makeTestConfig();
      const sharedLock = createSerializedVerificationLock({ enabled: true });

      async function runWithLock(runId: string, ticketId: string, delayMs: number) {
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-05T06:20:00.000Z",
        });
        const paths = controlPlane.inspect.paths;
        ensureRunStateDirs(paths);
        controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
        const evidenceFile = join(paths.evidenceDir, "ver.log");
        writeFileSync(evidenceFile, "OK\n", "utf8");
        const gh = createFakeGh();
        const { remote } = makeRemoteAdapter(gh, baseSha);

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p30",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-vlock" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion: async (handle) => {
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "docs/research/vl.md",
                  interfaceDesignSummary: "design",
                }),
              };
            }
            if (handle.fullName.includes(":implementer:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  headBranch: `ticket/${ticketId}`,
                  headSha,
                  changeset: [{ status: "added", path: `src/${ticketId}.ts` }],
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [{ action: "impl", reason: "ok" }],
                }),
              };
            }
            const seatId = handle.fullName.split(":")[2] ?? "";
            if (seatId.startsWith("ver-")) {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId,
                  ticketId,
                  round: 1,
                  headSha,
                  seatId,
                  role: "Verifier",
                  verdict: "PASS",
                  summary: "pass",
                  defects: [],
                  evidence: {
                    checkoutSha: headSha,
                    cleanCheckout: true,
                    commands: [
                      { command: "node --test", exitCode: 0, artifactRefs: [evidenceFile] },
                    ],
                  },
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId,
                round: 1,
                headSha,
                seatId,
                role: "Reviewer",
                verdict: "PASS",
                summary: "pass",
                defects: [],
              }),
            };
          },
        };

        return runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha, { serializeVerification: true }),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId,
            title: `Ticket ${ticketId}`,
            body: "body",
            acceptanceCriteria: ["AC1"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 500 },
          transport,
          remote,
          verificationLock: sharedLock,
          workspace: {
            repoDir: "/tmp/mock-vlock-repo",
            prepareTicketWorktree: () => ({
              worktreePath: `/tmp/wt-${ticketId}`,
              branchName: `ticket/${ticketId}`,
              registeredWorktree: { runId, worktreePath: `/tmp/wt-${ticketId}` },
            }),
            prepareVerifierCheckout: ({ headSha: sha }) => ({
              cwd: `/tmp/ver-${ticketId}`,
              checkoutState: {
                checkoutSha: sha,
                isClean: true,
                stagedFiles: [],
                unstagedFiles: [],
                untrackedFiles: [],
                isImplementerWorktree: false,
              },
            }),
            cleanupExecutor: {
              deleteRemoteBranch: () => ({ ok: true }),
              inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
              removeWorktree: () => ({ ok: true }),
            },
          },
          toolProbe: { isInstalled: () => true },
        });
      }

      const [resA, resB] = await Promise.all([
        runWithLock("run-vlock-a", "t-vlock-a", 40),
        runWithLock("run-vlock-b", "t-vlock-b", 40),
      ]);
      assert.equal(resA.status, "merged");
      assert.equal(resB.status, "merged");

      const metrics = sharedLock.getMetrics();
      assert.equal(metrics.totalAcquisitions, 2);
      assert.equal(metrics.maxObservedConcurrency, 1);
      assert.ok(metrics.serializedWaitCount >= 1);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("classifies subagent failures/timeouts via classifyAgentHealth, routes hard exhaustion to tierFallback, avoids false fallback on healthy app-log 429s, and classifies unrecovered exhaustion", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-wave2-health-"));
    try {
      const baseSha = "0".repeat(40);
      const headSha = "d".repeat(40);
      const config = makeTestConfig();

      async function runHealthScenario(
        runId: string,
        opts: {
          readonly primaryMode:
            | "quota_error"
            | "timeout"
            | "app_429_error"
            | "app_429_rate_limit_error"
            | "ordinary_error"
            | "delivery_unacked";
          readonly observeHealth?: Parameters<typeof runSingleTicketLoop>[0]["observeSubagentHealth"];
          readonly enableFallback: boolean;
        },
      ) {
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-05T06:25:00.000Z",
        });
        const paths = controlPlane.inspect.paths;
        ensureRunStateDirs(paths);
        controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
        const evidenceFile = join(paths.evidenceDir, "ver-h.log");
        writeFileSync(evidenceFile, "OK\n", "utf8");
        const gh = createFakeGh();
        const { remote } = makeRemoteAdapter(gh, baseSha);
        const observedTriggers: {
          readonly role: string;
          readonly healthStatus?: string;
          readonly healthReason?: string;
        }[] = [];

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => ({
            agentId: `${spec.fullName}|${spec.cli}`,
            fullName: spec.fullName,
            paneId: "w1:p40",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-health" }),
          waitForAck: (handle, tag) => {
            const cli = handle.agentId.split("|")[1] ?? "";
            if (
              opts.primaryMode === "delivery_unacked" &&
              handle.fullName.includes(":implementer:") &&
              cli === "codex"
            ) {
              return { acked: false, timedOut: true };
            }
            return { acked: true, source: "patmat_card", tagText: tag };
          },
          waitForCompletion: (handle) => {
            const cli = handle.agentId.split("|")[1] ?? "";
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "docs/research/h.md",
                  interfaceDesignSummary: "design",
                }),
              };
            }
            if (handle.fullName.includes(":implementer:") && cli === "codex") {
              if (opts.primaryMode === "timeout") {
                return { completed: false, timedOut: true, state: "unknown" };
              }
              if (opts.primaryMode === "quota_error") {
                return {
                  completed: false,
                  timedOut: false,
                  state: "blocked",
                  error: "insufficient_quota: usage_limit_reached",
                };
              }
              if (opts.primaryMode === "ordinary_error") {
                return {
                  completed: false,
                  timedOut: false,
                  state: "blocked",
                  error: "TypeError: cannot read properties of undefined in parser.ts",
                };
              }
              if (opts.primaryMode === "app_429_rate_limit_error") {
                return {
                  completed: false,
                  timedOut: false,
                  state: "blocked",
                  error:
                    '[app] mock-server HTTP/1.1 429 {"type":"rate_limit_error","message":"rate limit reached"}',
                };
              }
              return {
                completed: false,
                timedOut: false,
                state: "blocked",
                error: "HTTP/1.1 429 Too Many Requests from mock-server",
              };
            }
            if (handle.fullName.includes(":implementer:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  headBranch: `ticket/${runId}`,
                  headSha,
                  changeset: [{ status: "added", path: "src/h.ts" }],
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [{ action: "impl", reason: "secondary completed" }],
                }),
              };
            }
            const seatId = handle.fullName.split(":")[2] ?? "";
            if (seatId.startsWith("ver-")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId,
                  ticketId: "t-health",
                  round: 1,
                  headSha,
                  seatId,
                  role: "Verifier",
                  verdict: "PASS",
                  summary: "pass",
                  defects: [],
                  evidence: {
                    checkoutSha: headSha,
                    cleanCheckout: true,
                    commands: [
                      { command: "node --test", exitCode: 0, artifactRefs: [evidenceFile] },
                    ],
                  },
                }),
              };
            }
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId: "t-health",
                round: 1,
                headSha,
                seatId,
                role: "Reviewer",
                verdict: "PASS",
                summary: "pass",
                defects: [],
              }),
            };
          },
        };

        const result = await runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: "t-health",
            title: "Health classification wiring",
            body: "body",
            acceptanceCriteria: ["AC1"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
          transport,
          remote,
          ...(opts.observeHealth !== undefined
            ? { observeSubagentHealth: opts.observeHealth }
            : {}),
          ...(opts.enableFallback
            ? {
                tierFallback: {
                  buildMode: (trigger) => {
                    observedTriggers.push({
                      role: trigger.role,
                      ...(trigger.health !== undefined
                        ? {
                            healthStatus: trigger.health.status,
                            healthReason: trigger.health.reason,
                          }
                        : {}),
                    });
                    return {
                      track: "soft",
                      handoff: {
                        schemaVersion: 1,
                        mode: "soft",
                        pointerOnly: true,
                        runId,
                        role: trigger.role,
                        ticketId: "t-health",
                        fromTier: "primary",
                        toTier: "secondary",
                        reason:
                          trigger.health?.status === "hard_exhausted"
                            ? trigger.health.message
                            : trigger.failure.reason,
                        progressSummary: "Handing off after health classification",
                        nextSteps: ["Finish implementation"],
                        artifactPointers: [],
                        resumeTarget: { kind: "workspace", workspaceRef: trigger.cwd },
                        createdAt: "2026-12-05T06:25:00.000Z",
                      },
                    };
                  },
                },
              }
            : {}),
          workspace: {
            repoDir: "/tmp/mock-health-repo",
            prepareTicketWorktree: () => ({
              worktreePath: `/tmp/wt-${runId}`,
              branchName: `ticket/${runId}`,
              registeredWorktree: { runId, worktreePath: `/tmp/wt-${runId}` },
            }),
            prepareVerifierCheckout: ({ headSha: sha }) => ({
              cwd: `/tmp/ver-${runId}`,
              checkoutState: {
                checkoutSha: sha,
                isClean: true,
                stagedFiles: [],
                unstagedFiles: [],
                untrackedFiles: [],
                isImplementerWorktree: false,
              },
            }),
            cleanupExecutor: {
              deleteRemoteBranch: () => ({ ok: true }),
              inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
              removeWorktree: () => ({ ok: true }),
            },
          },
          toolProbe: { isInstalled: () => true },
        });
        return { result, observedTriggers };
      }

      // 1. Hard quota exhaustion via observeSubagentHealth routes to tierFallback with classified health
      const hardQuota = await runHealthScenario("run-health-quota", {
        primaryMode: "quota_error",
        enableFallback: true,
        observeHealth: ({ tier }) => ({
          cli: tier.cli,
          state: "blocked",
          paneOutput: "Error: usage_limit_reached",
          cliStderr: "insufficient_quota",
          exitCode: 1,
          elapsedSinceLastProgressMs: 50,
          turnTimeoutMs: 200,
        }),
      });
      assert.equal(hardQuota.result.status, "merged");
      assert.equal(hardQuota.observedTriggers.length, 1);
      assert.equal(hardQuota.observedTriggers[0]?.healthStatus, "hard_exhausted");
      assert.equal(hardQuota.observedTriggers[0]?.healthReason, "cli_quota_exhausted");

      // 2. Completion timeout without explicit observer synthesizes stalled_turn_timeout and routes to tierFallback
      const timeoutFallback = await runHealthScenario("run-health-timeout", {
        primaryMode: "timeout",
        enableFallback: true,
      });
      assert.equal(timeoutFallback.result.status, "merged");
      assert.equal(timeoutFallback.observedTriggers.length, 1);
      assert.equal(timeoutFallback.observedTriggers[0]?.healthStatus, "hard_exhausted");
      assert.equal(timeoutFallback.observedTriggers[0]?.healthReason, "stalled_turn_timeout");

      // 3. Explicit observer returning healthy (app HTTP 429 test log) does NOT spuriously trigger tierFallback
      const falseAlarm = await runHealthScenario("run-health-false-alarm", {
        primaryMode: "app_429_error",
        enableFallback: true,
        observeHealth: ({ tier }) => ({
          cli: tier.cli,
          state: "working",
          paneOutput: "HTTP/1.1 429 Too Many Requests [app] mock-server",
          elapsedSinceLastProgressMs: 10,
          turnTimeoutMs: 200,
        }),
      });
      assert.equal(falseAlarm.result.status, "circuit_breaker");
      assert.equal(falseAlarm.observedTriggers.length, 0);

      // 4. Hard exhaustion without tierFallback returns structured cli_quota_exhausted code instead of opaque failure
      const noFallback = await runHealthScenario("run-health-no-fb", {
        primaryMode: "quota_error",
        enableFallback: false,
      });
      assert.equal(noFallback.result.status, "circuit_breaker");
      if (noFallback.result.status === "circuit_breaker") {
        assert.equal(noFallback.result.code, "cli_quota_exhausted");
      }

      // 5. App-log HTTP 429 WITHOUT observeSubagentHealth synthesizes healthy and MUST NOT trigger false fallback
      const syntheticApp429 = await runHealthScenario("run-health-synth-429", {
        primaryMode: "app_429_error",
        enableFallback: true,
      });
      assert.equal(syntheticApp429.result.status, "circuit_breaker");
      if (syntheticApp429.result.status === "circuit_breaker") {
        assert.equal(syntheticApp429.result.code, "execution_failed");
      }
      assert.equal(syntheticApp429.observedTriggers.length, 0);

      // 5b. App-log HTTP 429 containing "rate_limit_error" WITHOUT observeSubagentHealth must still be filtered (never bypass via cliStderr)
      const syntheticApp429RateLimit = await runHealthScenario(
        "run-health-synth-429-rl",
        {
          primaryMode: "app_429_rate_limit_error",
          enableFallback: true,
        },
      );
      assert.equal(syntheticApp429RateLimit.result.status, "circuit_breaker");
      if (syntheticApp429RateLimit.result.status === "circuit_breaker") {
        assert.equal(syntheticApp429RateLimit.result.code, "execution_failed");
      }
      assert.equal(syntheticApp429RateLimit.observedTriggers.length, 0);

      // 6. Ordinary execution_failed WITHOUT observeSubagentHealth synthesizes healthy and MUST NOT trigger false fallback
      const syntheticOrdinary = await runHealthScenario("run-health-synth-err", {
        primaryMode: "ordinary_error",
        enableFallback: true,
      });
      assert.equal(syntheticOrdinary.result.status, "circuit_breaker");
      if (syntheticOrdinary.result.status === "circuit_breaker") {
        assert.equal(syntheticOrdinary.result.code, "execution_failed");
      }
      assert.equal(syntheticOrdinary.observedTriggers.length, 0);

      // 7. delivery_unacked WITHOUT observeSubagentHealth (no health classification) MUST NOT trigger false fallback
      const unackedNoFallback = await runHealthScenario("run-health-unacked", {
        primaryMode: "delivery_unacked",
        enableFallback: true,
      });
      assert.equal(unackedNoFallback.result.status, "circuit_breaker");
      if (unackedNoFallback.result.status === "circuit_breaker") {
        assert.equal(unackedNoFallback.result.code, "delivery_unacked");
      }
      assert.equal(unackedNoFallback.observedTriggers.length, 0);

      // 8. Real CLI quota exhaustion WITHOUT observeSubagentHealth synthesizes hard_exhausted and triggers fallback
      const syntheticQuota = await runHealthScenario("run-health-synth-quota", {
        primaryMode: "quota_error",
        enableFallback: true,
      });
      assert.equal(syntheticQuota.result.status, "merged");
      assert.equal(syntheticQuota.observedTriggers.length, 1);
      assert.equal(syntheticQuota.observedTriggers[0]?.healthStatus, "hard_exhausted");
      assert.equal(syntheticQuota.observedTriggers[0]?.healthReason, "cli_quota_exhausted");
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("auto-detects nativeFallback capability matrix via detectTransportMode + buildCapabilityMatrix when transportContext is provided without matrix", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-wave2-tc-"));
    try {
      const baseSha = "0".repeat(40);
      const headSha = "e".repeat(40);
      const config = makeTestConfig();

      async function runAutoMatrix(
        runId: string,
        transportContext: Parameters<typeof runSingleTicketLoop>[0]["transportContext"],
      ) {
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-05T06:30:00.000Z",
        });
        const paths = controlPlane.inspect.paths;
        ensureRunStateDirs(paths);
        controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
        const evidenceFile = join(paths.evidenceDir, "tc-ver.log");
        writeFileSync(evidenceFile, "OK\n", "utf8");
        const gh = createFakeGh();
        const { remote: baseRemote } = makeRemoteAdapter(gh, baseSha);
        let mergeCalled = false;
        const remote: SingleTicketRemoteAdapter = {
          ...baseRemote,
          mergePullRequest: (cmd) => {
            mergeCalled = true;
            return baseRemote.mergePullRequest(cmd);
          },
        };
        const seenHosts: string[] = [];
        const runner: NativeSubagentRunner = {
          invoke: (request) => {
            seenHosts.push(request.host);
            if (request.role === "Researcher") {
              return {
                ok: true,
                output: JSON.stringify({
                  researchNotesPath: "docs/research/tc.md",
                  interfaceDesignSummary: "auto matrix design",
                }),
              };
            }
            if (request.role === "Implementer") {
              return {
                ok: true,
                output: JSON.stringify({
                  headBranch: `ticket/${runId}`,
                  headSha,
                  changeset: [{ status: "added", path: "src/tc.ts" }],
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [{ action: "impl", reason: "ok" }],
                }),
              };
            }
            if (request.role === "Reviewer") {
              return {
                ok: true,
                output: JSON.stringify({
                  runId,
                  ticketId: "t-tc",
                  round: 1,
                  headSha,
                  seatId: request.taskTag.seat,
                  role: "Reviewer",
                  verdict: "PASS",
                  summary: "pass",
                  defects: [],
                }),
              };
            }
            return {
              ok: true,
              output: JSON.stringify({
                runId,
                ticketId: "t-tc",
                round: 1,
                headSha,
                seatId: request.taskTag.seat,
                role: "Verifier",
                verdict: "PASS",
                summary: "pass",
                defects: [],
                evidence: {
                  checkoutSha: headSha,
                  cleanCheckout: true,
                  commands: [
                    { command: "node --test", exitCode: 0, artifactRefs: [evidenceFile] },
                  ],
                },
              }),
            };
          },
        };

        const result = await runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha, { executionMode: "full_auto" }),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "native-host",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: "t-tc",
            title: "Auto transport detection",
            body: "body",
            acceptanceCriteria: ["AC1"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
          ...(transportContext !== undefined ? { transportContext } : {}),
          nativeFallback: { runner },
          remote,
          workspace: {
            repoDir: "/tmp/mock-tc-repo",
            prepareTicketWorktree: () => ({
              worktreePath: `/tmp/wt-${runId}`,
              branchName: `ticket/${runId}`,
              registeredWorktree: { runId, worktreePath: `/tmp/wt-${runId}` },
            }),
            prepareVerifierCheckout: ({ headSha: sha }) => ({
              cwd: `/tmp/ver-${runId}`,
              checkoutState: {
                checkoutSha: sha,
                isClean: true,
                stagedFiles: [],
                unstagedFiles: [],
                untrackedFiles: [],
                isImplementerWorktree: false,
              },
            }),
            cleanupExecutor: {
              deleteRemoteBranch: () => ({ ok: true }),
              inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
              removeWorktree: () => ({ ok: true }),
            },
          },
          toolProbe: { isInstalled: () => true },
        });
        return { result, seenHosts, mergeCalled };
      }

      // 1. CLAUDECODE env auto-detects claude-code host and locks full_auto to candidate_pr_only
      const claudeAuto = await runAutoMatrix("run-tc-claude", {
        env: { CLAUDECODE: "1" },
      });
      assert.equal(claudeAuto.result.status, "candidate_pr_ready");
      assert.equal(claudeAuto.mergeCalled, false);
      assert.ok(claudeAuto.seenHosts.length >= 4);
      assert.ok(claudeAuto.seenHosts.every((host) => host === "claude-code"));

      // 2. explicitHost=cursor with full auto-merge capabilityOverrides permits full_auto merge
      const cursorFull = await runAutoMatrix("run-tc-cursor", {
        env: {},
        explicitHost: "cursor",
        capabilityOverrides: {
          crossVendorBlindReview: true,
          paneHardExhaustionTakeover: true,
          independentProcessCancel: true,
        },
      });
      assert.equal(cursorFull.result.status, "merged");
      assert.equal(cursorFull.mergeCalled, true);
      assert.ok(cursorFull.seenHosts.every((host) => host === "cursor"));

      // 3. forcedMode=host-native-subagent overrides HERDR_ENV=1 via detectTransportMode
      const forcedNative = await runAutoMatrix("run-tc-forced", {
        env: { HERDR_ENV: "1" },
        forcedMode: "host-native-subagent",
        explicitHost: "claude-code",
      });
      assert.equal(forcedNative.result.status, "candidate_pr_ready");
      assert.equal(forcedNative.mergeCalled, false);
      assert.ok(forcedNative.seenHosts.every((host) => host === "claude-code"));

      // 4. Omitting transportContext falls back to baseEnv auto-detection (generic host -> candidate_pr_only)
      const baseEnvFallback = await runAutoMatrix("run-tc-baseenv", undefined);
      assert.equal(baseEnvFallback.result.status, "candidate_pr_ready");
      assert.equal(baseEnvFallback.mergeCalled, false);
      assert.ok(baseEnvFallback.seenHosts.every((host) => host === "generic"));
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("retains cumulative Red Line changeset across fix rounds and supports git-derived resolveChangeset before PR head updates and Merge Gate", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-wave2-changeset-"));
    try {
      const baseSha = "0".repeat(40);
      const shaR1 = "3".repeat(40);
      const shaR2 = "4".repeat(40);
      const config = makeTestConfig();

      async function runChangesetScenario(
        runId: string,
        opts: {
          readonly round1Changeset: readonly {
            readonly status: "added" | "modified" | "deleted" | "renamed";
            readonly path: string;
            readonly oldPath?: string;
            readonly diffContent?: string;
          }[];
          readonly round2Changeset: readonly {
            readonly status: "added" | "modified" | "deleted" | "renamed";
            readonly path: string;
            readonly oldPath?: string;
            readonly diffContent?: string;
          }[];
          readonly resolveChangeset?: Parameters<typeof runSingleTicketLoop>[0]["resolveChangeset"];
        },
      ) {
        const controlPlane = openRunControlPlane({
          runId,
          stateRoot,
          now: () => "2026-12-05T06:35:00.000Z",
        });
        const paths = controlPlane.inspect.paths;
        ensureRunStateDirs(paths);
        controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
        const evidenceFile = join(paths.evidenceDir, "cs-ver.log");
        writeFileSync(evidenceFile, "OK\n", "utf8");
        const gh = createFakeGh();
        const { remote: baseRemote } = makeRemoteAdapter(gh, baseSha);
        let updateHeadCalls = 0;
        const remote: SingleTicketRemoteAdapter = {
          ...baseRemote,
          updatePullRequestHead(input) {
            updateHeadCalls += 1;
            return baseRemote.updatePullRequestHead(input);
          },
        };

        const transport: HerdrPatmatTransport = {
          spawn: (spec) => ({
            agentId: spec.fullName,
            fullName: spec.fullName,
            paneId: "w1:p55",
            creatorPaneId: spec.creatorPaneId,
          }),
          sendTask: () => ({ askId: "ask-cs" }),
          waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
          waitForCompletion: (handle) => {
            if (handle.fullName.includes(":researcher:")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  researchNotesPath: "docs/research/cs.md",
                  interfaceDesignSummary: "design",
                }),
              };
            }
            if (handle.fullName.includes(":implementer:")) {
              const isFix = handle.fullName.endsWith(":a2");
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  headBranch: `ticket/${runId}`,
                  headSha: isFix ? shaR2 : shaR1,
                  changeset: isFix ? opts.round2Changeset : opts.round1Changeset,
                  unslopCompleted: true,
                  redundantCommentsCleaned: true,
                  actionLog: [{ action: isFix ? "fix" : "impl", reason: "ok" }],
                }),
              };
            }
            const parts = handle.fullName.split(":");
            const seatId = parts[2] ?? "";
            const round = Number((parts[3] ?? "a1").slice(1));
            const activeSha = round === 1 ? shaR1 : shaR2;
            if (seatId.startsWith("ver-")) {
              return {
                completed: true,
                timedOut: false,
                state: "done",
                replyBody: JSON.stringify({
                  runId,
                  ticketId: "t-cs",
                  round,
                  headSha: activeSha,
                  seatId,
                  role: "Verifier",
                  verdict: "PASS",
                  summary: "pass",
                  defects: [],
                  evidence: {
                    checkoutSha: activeSha,
                    cleanCheckout: true,
                    commands: [
                      { command: "node --test", exitCode: 0, artifactRefs: [evidenceFile] },
                    ],
                  },
                }),
              };
            }
            const failRound1 = round === 1 && seatId === "rev-openai";
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId: "t-cs",
                round,
                headSha: activeSha,
                seatId,
                role: "Reviewer",
                verdict: failRound1 ? "FAIL" : "PASS",
                summary: failRound1 ? "needs fix" : "pass",
                defects: failRound1
                  ? [
                      {
                        id: "d-cs-1",
                        gate: "spec_fit",
                        premise: "p-cs",
                        severity: "blocking",
                        summary: "fix required",
                      },
                    ]
                  : [],
              }),
            };
          },
        };

        const result = await runSingleTicketLoop({
          snapshot: makeFrozenSnapshot(config, baseSha),
          config,
          controlPlane,
          expectedEpoch: 1,
          creatorPaneId: "w1:p1",
          baseEnv: makeBaseEnv(),
          ticket: {
            ticketId: "t-cs",
            title: "Cumulative changeset integrity",
            body: "body",
            acceptanceCriteria: ["AC1"],
          },
          ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
          timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
          transport,
          remote,
          ...(opts.resolveChangeset !== undefined
            ? { resolveChangeset: opts.resolveChangeset }
            : {}),
          workspace: {
            repoDir: "/tmp/mock-cs-repo",
            prepareTicketWorktree: () => ({
              worktreePath: `/tmp/wt-${runId}`,
              branchName: `ticket/${runId}`,
              registeredWorktree: { runId, worktreePath: `/tmp/wt-${runId}` },
            }),
            prepareVerifierCheckout: ({ headSha: sha }) => ({
              cwd: `/tmp/ver-${runId}`,
              checkoutState: {
                checkoutSha: sha,
                isClean: true,
                stagedFiles: [],
                unstagedFiles: [],
                untrackedFiles: [],
                isImplementerWorktree: false,
              },
            }),
            cleanupExecutor: {
              deleteRemoteBranch: () => ({ ok: true }),
              inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
              removeWorktree: () => ({ ok: true }),
            },
          },
          toolProbe: { isInstalled: () => true },
        });
        return { result, updateHeadCalls };
      }

      // 1. Cumulative reported diff across rounds catches split ALTER TABLE (round 1) + DROP CONSTRAINT (round 2)
      //    BEFORE updatePullRequestHead can push!
      const cumulativeCatch = await runChangesetScenario("run-cs-cumulative", {
        round1Changeset: [
          {
            status: "modified",
            path: "src/migrate.ts",
            diffContent: "+ ALTER TABLE users",
          },
          {
            status: "deleted",
            path: "docs/obsolete.md",
          },
        ],
        round2Changeset: [
          {
            status: "modified",
            path: "src/migrate.ts",
            diffContent: "+   DROP CONSTRAINT legacy_fk;",
          },
        ],
      });
      assert.equal(cumulativeCatch.result.status, "circuit_breaker");
      if (cumulativeCatch.result.status === "circuit_breaker") {
        assert.equal(cumulativeCatch.result.code, "red_line_blocked");
      }
      assert.equal(cumulativeCatch.updateHeadCalls, 0);

      // 2. Git-derived resolveChangeset catches Red Line workflow file omitted by Implementer JSON in round 2
      const resolverCalls: { readonly headSha: string; readonly round: number; readonly reportedCount: number }[] = [];
      const gitDerivedCatch = await runChangesetScenario("run-cs-resolver", {
        round1Changeset: [{ status: "added", path: "src/safe.ts" }],
        round2Changeset: [{ status: "modified", path: "src/safe.ts" }],
        resolveChangeset: ({ headSha, round, reported }) => {
          resolverCalls.push({ headSha, round, reportedCount: reported.length });
          if (round === 2) {
            return [
              ...reported,
              { status: "modified", path: ".github/workflows/ci.yml" },
            ];
          }
          return reported;
        },
      });
      assert.equal(gitDerivedCatch.result.status, "circuit_breaker");
      if (gitDerivedCatch.result.status === "circuit_breaker") {
        assert.equal(gitDerivedCatch.result.code, "red_line_blocked");
      }
      assert.equal(gitDerivedCatch.updateHeadCalls, 0);
      assert.deepEqual(resolverCalls, [
        { headSha: shaR1, round: 1, reportedCount: 1 },
        { headSha: shaR2, round: 2, reportedCount: 1 },
      ]);

      // 3. Cumulative merger retains modified/deleted/renamed entries, oldPath, diffContent, declaredCategories, and matchedCustomRules
      const merged = mergeCumulativeChangeset(
        [
          {
            status: "modified",
            path: "src/auth/login.ts",
            diffContent: "+ tokenCheck()",
            declaredCategories: ["auth_permissions_secrets"],
            matchedCustomRules: ["rule-a"],
          },
          {
            status: "deleted",
            path: "db/migrations/001.sql",
          },
          {
            status: "renamed",
            oldPath: ".github/workflows/ci.yml",
            path: "docs/ci.txt",
          },
        ],
        [
          {
            status: "modified",
            path: "src/auth/login.ts",
            diffContent: "+ tokenCheck()",
            declaredCategories: ["breaking_external_api"],
            matchedCustomRules: ["rule-b"],
          },
          {
            status: "modified",
            path: "src/feature.ts",
            diffContent: "+ const ok = true;",
          },
        ],
      );
      assert.equal(merged.length, 4);
      const authEntry = merged.find((e) => e.path === "src/auth/login.ts");
      assert.equal(authEntry?.diffContent, "+ tokenCheck()");
      assert.deepEqual(authEntry?.declaredCategories, [
        "auth_permissions_secrets",
        "breaking_external_api",
      ]);
      assert.deepEqual(authEntry?.matchedCustomRules, ["rule-a", "rule-b"]);
      assert.ok(merged.some((e) => e.status === "deleted" && e.path === "db/migrations/001.sql"));
      assert.ok(
        merged.some(
          (e) =>
            e.status === "renamed" &&
            e.oldPath === ".github/workflows/ci.yml" &&
            e.path === "docs/ci.txt",
        ),
      );
      assert.ok(merged.some((e) => e.path === "src/feature.ts"));
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("handles empty Verifier seat configuration cleanly without crashing during investigation closure", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-wave2-nover-"));
    try {
      const baseSha = "0".repeat(40);
      const baseConfig = makeTestConfig();
      const emptyVerifierConfig: LinearModeConfig = {
        ...baseConfig,
        roles: {
          ...baseConfig.roles,
          Verifier: [],
        },
      };
      const runId = "run-empty-verifier";
      const controlPlane = openRunControlPlane({
        runId,
        stateRoot,
        now: () => "2026-12-05T06:40:00.000Z",
      });
      ensureRunStateDirs(controlPlane.inspect.paths);
      controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
      const gh = createFakeGh();
      const { remote, closedIssues } = makeRemoteAdapter(gh, baseSha);

      const transport: HerdrPatmatTransport = {
        spawn: (spec) => ({
          agentId: spec.fullName,
          fullName: spec.fullName,
          paneId: "w1:p60",
          creatorPaneId: spec.creatorPaneId,
        }),
        sendTask: () => ({ askId: "ask-nover" }),
        waitForAck: (_h, tag) => ({ acked: true, source: "patmat_card", tagText: tag }),
        waitForCompletion: () => ({
          completed: true,
          timedOut: false,
          state: "done",
          replyBody: JSON.stringify({
            researchNotesPath: "docs/research/nover.md",
            interfaceDesignSummary: "findings",
            hasCodeChanges: false,
            artifacts: [
              {
                id: "art-1",
                path: "docs/research/nover.md",
                summary: "findings",
                verifiableRefs: ["ref-1"],
              },
            ],
            evidenceMapping: { AC1: ["art-1"] },
          }),
        }),
      };

      const res = await runSingleTicketLoop({
        snapshot: makeFrozenSnapshot(emptyVerifierConfig, baseSha),
        config: emptyVerifierConfig,
        controlPlane,
        expectedEpoch: 1,
        creatorPaneId: "w1:p1",
        baseEnv: makeBaseEnv(),
        ticket: {
          ticketId: "t-nover",
          title: "Investigation without Verifier seats",
          body: "Research only",
          acceptanceCriteria: ["AC1"],
          explicitPlaybook: "investigation",
          nonCodeInvestigation: true,
        },
        ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
        timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
        transport,
        remote,
        workspace: {
          repoDir: "/tmp/mock-nover-repo",
          prepareTicketWorktree: () => ({
            worktreePath: "/tmp/wt-nover",
            branchName: "ticket/t-nover",
            registeredWorktree: { runId, worktreePath: "/tmp/wt-nover" },
          }),
          prepareVerifierCheckout: ({ headSha }) => ({
            cwd: "/tmp/ver-nover",
            checkoutState: {
              checkoutSha: headSha,
              isClean: true,
              stagedFiles: [],
              unstagedFiles: [],
              untrackedFiles: [],
              isImplementerWorktree: false,
            },
          }),
          cleanupExecutor: {
            deleteRemoteBranch: () => ({ ok: true }),
            inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
            removeWorktree: () => ({ ok: true }),
          },
        },
        toolProbe: { isInstalled: () => true },
      });

      assert.equal(res.status, "circuit_breaker");
      if (res.status === "circuit_breaker") {
        assert.equal(res.code, "missing_verifier_seat");
        assert.equal(res.prCreated, false);
        assert.equal(res.routeToHumanQueue, true);
      }
      assert.equal(closedIssues.length, 0);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("forwards approvedHeadSha as expectedHeadSha to reconcileRemoteMerge so pending merge_pr intent settlement scopes strictly to the approved head SHA", async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-reconcile-sha-"));
    try {
      const baseSha = "0".repeat(40);
      const staleSha = "9".repeat(40);
      const approvedSha = "a".repeat(40);
      const landedSha = "f".repeat(40);
      const config = makeTestConfig();
      const runId = "run-reconcile-head-sha";
      const controlPlane = openRunControlPlane({
        runId,
        stateRoot,
        now: () => "2026-12-05T13:00:00.000Z",
      });
      const paths = controlPlane.inspect.paths;
      ensureRunStateDirs(paths);
      controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
      const evidenceFile = join(paths.evidenceDir, "ver-sha.log");
      writeFileSync(evidenceFile, "OK\n", "utf8");

      // Seed an unrelated stale pending merge_pr intent on PR #1 for an older head SHA
      await assert.rejects(
        () =>
          controlPlane.lease(1, "coord").executeExternalWrite({
            precondition: {
              kind: "merge_pr",
              ticketId: "t-sha",
              prNumber: 1,
              matchHeadCommit: staleSha,
              baseBranch: "main",
              expectedBaseSha: baseSha,
            },
            executeRemote: () => {
              throw new Error("simulated crash on stale head SHA");
            },
          }),
        /simulated crash on stale head SHA/,
      );

      const gh = createFakeGh();
      const { remote: baseRemote } = makeRemoteAdapter(gh, baseSha);
      let statusPolls = 0;
      const remote: SingleTicketRemoteAdapter = {
        ...baseRemote,
        mergePullRequest: (cmd) => {
          assert.equal(cmd.prNumber, 1);
          assert.equal(cmd.matchHeadCommit, approvedSha);
          return { ok: true, state: "QUEUED" };
        },
        getMergeStatus: (prNumber) => {
          statusPolls += 1;
          return {
            prNumber,
            state: "MERGED",
            baseBranch: "main",
            headSha: approvedSha,
            mergeCommitSha: landedSha,
          };
        },
      };

      const transport: HerdrPatmatTransport = {
        spawn: (spec) => ({
          agentId: spec.fullName,
          fullName: spec.fullName,
          paneId: "w1:p70",
          creatorPaneId: spec.creatorPaneId,
        }),
        sendTask: () => ({ askId: "ask-sha" }),
        waitForAck: (_h, tag) => ({
          acked: true,
          source: "patmat_card",
          tagText: tag,
        }),
        waitForCompletion: (handle) => {
          if (handle.fullName.includes(":researcher:")) {
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                researchNotesPath: "docs/research/sha.md",
                interfaceDesignSummary: "design",
              }),
            };
          }
          if (handle.fullName.includes(":implementer:")) {
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                headBranch: "ticket/t-sha",
                headSha: approvedSha,
                changeset: [{ status: "added", path: "src/sha.ts" }],
                unslopCompleted: true,
                redundantCommentsCleaned: true,
                actionLog: [{ action: "impl", reason: "approved head" }],
              }),
            };
          }
          const seatId = parseHandleSeat(handle.fullName);
          if (seatId.startsWith("ver-")) {
            return {
              completed: true,
              timedOut: false,
              state: "done",
              replyBody: JSON.stringify({
                runId,
                ticketId: "t-sha",
                round: 1,
                headSha: approvedSha,
                seatId,
                role: "Verifier",
                verdict: "PASS",
                summary: "pass",
                defects: [],
                evidence: {
                  checkoutSha: approvedSha,
                  cleanCheckout: true,
                  commands: [
                    { command: "node --test", exitCode: 0, artifactRefs: [evidenceFile] },
                  ],
                },
              }),
            };
          }
          return {
            completed: true,
            timedOut: false,
            state: "done",
            replyBody: JSON.stringify({
              runId,
              ticketId: "t-sha",
              round: 1,
              headSha: approvedSha,
              seatId,
              role: "Reviewer",
              verdict: "PASS",
              summary: "pass",
              defects: [],
            }),
          };
        },
      };

      const res = await runSingleTicketLoop({
        snapshot: makeFrozenSnapshot(config, baseSha),
        config,
        controlPlane,
        expectedEpoch: 1,
        creatorPaneId: "w1:p1",
        baseEnv: makeBaseEnv(),
        ticket: {
          ticketId: "t-sha",
          title: "Forward approvedHeadSha to reconcileRemoteMerge",
          body: "body",
          acceptanceCriteria: ["AC1"],
        },
        ci: { mode: "required_checks", requiredChecks: ["unit-tests"] },
        timeouts: { ackTimeoutMs: 50, completionTimeoutMs: 200 },
        transport,
        remote,
        workspace: {
          repoDir: "/tmp/mock-sha-repo",
          prepareTicketWorktree: () => ({
            worktreePath: "/tmp/wt-sha",
            branchName: "ticket/t-sha",
            registeredWorktree: { runId, worktreePath: "/tmp/wt-sha" },
          }),
          prepareVerifierCheckout: ({ headSha }) => ({
            cwd: "/tmp/ver-sha",
            checkoutState: {
              checkoutSha: headSha,
              isClean: true,
              stagedFiles: [],
              unstagedFiles: [],
              untrackedFiles: [],
              isImplementerWorktree: false,
            },
          }),
          cleanupExecutor: {
            deleteRemoteBranch: () => ({ ok: true }),
            inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
            removeWorktree: () => ({ ok: true }),
          },
        },
        toolProbe: { isInstalled: () => true },
      });

      assert.equal(res.status, "merged");
      if (res.status === "merged") {
        assert.equal(res.landedSha, landedSha);
      }
      assert.equal(statusPolls, 1);

      const mergeIntents = controlPlane.inspect.intents().intents.filter(
        (entry) => entry.precondition.kind === "merge_pr",
      );
      const staleIntent = mergeIntents.find(
        (entry) =>
          entry.precondition.kind === "merge_pr" &&
          entry.precondition.matchHeadCommit === staleSha,
      );
      const approvedIntent = mergeIntents.find(
        (entry) =>
          entry.precondition.kind === "merge_pr" &&
          entry.precondition.matchHeadCommit === approvedSha,
      );
      assert.equal(approvedIntent?.status, "reconciled");
      assert.equal(staleIntent?.status, "pending");
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
