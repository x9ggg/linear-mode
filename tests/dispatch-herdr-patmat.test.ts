import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildRoleSpawnSpec,
  dispatchSubagent,
  resolveReadOnlySandboxArgs,
  resolveTierCliArgs,
} from "../src/dispatch/herdr-patmat.ts";
import {
  createInMemoryTransport,
  DEFAULT_IN_MEMORY_DAEMON_ENV,
} from "../src/transport/index.ts";

function makeBaseEnv(): Record<string, string | undefined> {
  return {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/test-home",
    GH_TOKEN: "ghp_secret_reviewer_token_12345",
    GITHUB_TOKEN: "github_pat_secret_reviewer_token_12345",
  };
}

const BASE_TAG = {
  runId: "run-sec-1",
  ticketId: "ticket-7",
  attempt: 1,
  seat: "rev-1",
} as const;

describe("Issue #7 dispatch security: Reviewer read-only sandbox flag enforcement", () => {
  it("omits write-granting AFK flags in 'auto' mode for Reviewer across CLIs while preserving safe non-interactive defaults and reasoning budget", () => {
    const cases = [
      {
        cli: "codex",
        model: "gpt-5.4",
        reasoningBudget: "high" as const,
        expectedArgs: ["--reasoning-effort", "high", "--sandbox", "read-only"],
        forbidden: ["--full-auto"],
      },
      {
        cli: "claude",
        model: "claude-opus-4-6",
        reasoningBudget: "xhigh" as const,
        expectedArgs: ["--effort", "xhigh", "--permission-mode", "plan"],
        forbidden: ["--dangerously-skip-permissions"],
      },
      {
        cli: "gemini",
        model: "gemini-2.5-pro",
        reasoningBudget: "medium" as const,
        expectedArgs: ["--thinking-budget", "medium", "--sandbox", "read-only"],
        forbidden: ["--yolo"],
      },
      {
        cli: "agy",
        model: "gemini-2.5-pro",
        reasoningBudget: "low" as const,
        expectedArgs: [
          "--non-interactive",
          "--reasoning-budget",
          "low",
          "--sandbox",
          "read-only",
        ],
        forbidden: ["--full-auto", "--yolo", "--dangerously-skip-permissions"],
      },
      {
        cli: "grok",
        model: "grok-4",
        reasoningBudget: "auto" as const,
        expectedArgs: ["--non-interactive", "--sandbox", "read-only"],
        forbidden: ["--full-auto", "--yolo", "--dangerously-skip-permissions"],
      },
      {
        cli: "cursor",
        model: "cursor-fast",
        reasoningBudget: "auto" as const,
        expectedArgs: ["--non-interactive", "--mode", "read-only"],
        forbidden: ["--full-auto", "--yolo", "--dangerously-skip-permissions"],
      },
    ];

    for (const testCase of cases) {
      const spec = buildRoleSpawnSpec({
        role: "Reviewer",
        cli: testCase.cli,
        model: testCase.model,
        afkArgs: "auto",
        reasoningBudget: testCase.reasoningBudget,
        cwd: "/tmp/wt/ticket-7",
        creatorPaneId: "w1:p1",
        taskTag: BASE_TAG,
        baseEnv: makeBaseEnv(),
      });

      assert.equal(spec.readOnlySandbox, true);
      assert.equal(spec.gitHubWriteTokensStripped, true);
      assert.equal("GH_TOKEN" in spec.env, false);
      assert.deepEqual(
        spec.readOnlySandboxArgs,
        resolveReadOnlySandboxArgs(testCase.cli),
      );
      assert.deepEqual(spec.args, testCase.expectedArgs);
      for (const flag of testCase.forbidden) {
        assert.equal(
          spec.args.includes(flag),
          false,
          `Reviewer (${testCase.cli}) must never emit ${flag}`,
        );
      }
    }
  });

  it("strips write-granting and sandbox-bypass flags from explicit afkArgs and inherited parentAfkArgs on Reviewer", () => {
    const unsafeExplicit = buildRoleSpawnSpec({
      role: "Reviewer",
      cli: "codex",
      model: "gpt-5.4",
      afkArgs: [
        "--FULL-AUTO",
        "--dangerously-bypass-approvals-and-sandbox",
        "--dangerously-skip-permissions",
        "--allow-dangerously-skip-permissions",
        "--yolo",
        "-y",
        "--auto-approve",
        "--approve-all",
        "--auto-edit",
        "--approval-mode",
        "full-auto",
        "--ask-for-approval=never",
        "-a",
        "never",
        "--sandbox",
        "danger-full-access",
        "-s",
        "workspace-write",
        "--permission-mode",
        "bypassPermissions",
        "--mode=write",
        "--quiet",
      ],
      reasoningBudget: "medium",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: BASE_TAG,
      baseEnv: makeBaseEnv(),
    });

    assert.deepEqual(unsafeExplicit.args, [
      "--quiet",
      "--reasoning-effort",
      "medium",
      "--sandbox",
      "read-only",
    ]);

    const inheritedUnsafe = buildRoleSpawnSpec({
      role: "Reviewer",
      cli: "claude",
      model: "claude-opus-4-6",
      afkArgs: "inherit-parent",
      reasoningBudget: "inherit-parent",
      parentAfkArgs: [
        "--dangerously-skip-permissions",
        "--permission-mode=acceptEdits",
        "--non-interactive",
        "--approval-mode",
        "--verbose",
        "--sandbox",
      ],
      parentReasoningBudget: "high",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { ...BASE_TAG, seat: "rev-2" },
      baseEnv: makeBaseEnv(),
    });

    assert.deepEqual(inheritedUnsafe.args, [
      "--non-interactive",
      "--verbose",
      "--effort",
      "high",
      "--permission-mode",
      "plan",
    ]);
  });

  it("supports readOnlySandbox option in resolveTierCliArgs while preserving non-Reviewer AFK flags", () => {
    assert.deepEqual(
      resolveTierCliArgs(
        { cli: "codex", afkArgs: "auto", reasoningBudget: "high" },
        { readOnlySandbox: true },
      ),
      ["--reasoning-effort", "high"],
    );
    assert.deepEqual(
      resolveTierCliArgs(
        { cli: "gemini", afkArgs: "auto", reasoningBudget: "low" },
        { readOnlySandbox: true },
      ),
      ["--thinking-budget", "low"],
    );
    assert.deepEqual(
      resolveTierCliArgs(
        { cli: "claude", afkArgs: "inherit-parent" },
        {
          parentAfkArgs: ["--dangerously-skip-permissions", "--quiet"],
          readOnlySandbox: true,
        },
      ),
      ["--quiet"],
    );

    // Non-Reviewer roles still receive their normal AFK flags
    const implementer = buildRoleSpawnSpec({
      role: "Implementer",
      cli: "codex",
      model: "gpt-5.4",
      afkArgs: "auto",
      reasoningBudget: "high",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { ...BASE_TAG, seat: "impl-1" },
      baseEnv: makeBaseEnv(),
    });
    assert.equal(implementer.readOnlySandbox, false);
    assert.deepEqual(implementer.args, [
      "--full-auto",
      "--reasoning-effort",
      "high",
    ]);

    const verifier = buildRoleSpawnSpec({
      role: "Verifier",
      cli: "gemini",
      model: "gemini-2.5-pro",
      afkArgs: "auto",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { ...BASE_TAG, seat: "ver-1" },
      baseEnv: makeBaseEnv(),
    });
    assert.equal(verifier.readOnlySandbox, false);
    assert.deepEqual(verifier.args, ["--yolo"]);
  });

  it("delivers sanitized read-only args and strips GH_TOKEN on Reviewer pane while preserving GH_TOKEN on Coordinator pane via createInMemoryTransport", async () => {
    const { transport, control } = createInMemoryTransport({
      agentHandler: (ctx) => {
        const tagMatch = /\[linear-mode[^\]]+\]/.exec(ctx.body);
        ctx.setState("working");
        if (tagMatch !== null) {
          ctx.setCard({ doing: `ACK ${tagMatch[0]}` });
        }
        ctx.setReply('{"verdict":"PASS"}');
        ctx.setState("done");
      },
    });

    const reviewerSpec = buildRoleSpawnSpec({
      role: "Reviewer",
      cli: "claude",
      model: "claude-opus-4-6",
      afkArgs: "auto",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: BASE_TAG,
      baseEnv: makeBaseEnv(),
    });

    const reviewerResult = await dispatchSubagent({
      spec: reviewerSpec,
      from: "coordinator",
      subject: "Review candidate",
      prompt: "Audit diff strictly read-only",
      timeouts: { ackTimeoutMs: 100, completionTimeoutMs: 200 },
      transport,
    });

    assert.equal(reviewerResult.ok, true);
    if (!reviewerResult.ok) return;
    const spawned = control.getSpawnedRequests()[0];
    assert.ok(spawned !== undefined);
    assert.deepEqual(spawned.args, ["--permission-mode", "plan"]);
    const reviewerPaneEnv = control.getPaneEnv(reviewerResult.handle.paneId);
    assert.equal(reviewerPaneEnv?.GH_TOKEN, undefined);
    assert.equal(reviewerPaneEnv?.PATH, DEFAULT_IN_MEMORY_DAEMON_ENV.PATH);

    const coordSpec = buildRoleSpawnSpec({
      role: "Coordinator",
      cli: "claude",
      model: "claude-opus-4-6",
      afkArgs: "auto",
      cwd: "/tmp/wt/ticket-7",
      creatorPaneId: "w1:p1",
      taskTag: { ...BASE_TAG, seat: "coord-1" },
      baseEnv: makeBaseEnv(),
    });

    const coordResult = await dispatchSubagent({
      spec: coordSpec,
      from: "coordinator",
      subject: "Coordinate ticket",
      prompt: "Coordinate remaining work",
      timeouts: { ackTimeoutMs: 100, completionTimeoutMs: 200 },
      transport,
    });

    assert.equal(coordResult.ok, true);
    if (!coordResult.ok) return;
    const coordPaneEnv = control.getPaneEnv(coordResult.handle.paneId);
    assert.equal(coordPaneEnv?.GH_TOKEN, DEFAULT_IN_MEMORY_DAEMON_ENV.GH_TOKEN);
    assert.deepEqual(control.getOpenPanes(), []);
  });
});
