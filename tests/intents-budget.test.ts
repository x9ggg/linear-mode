import assert from "node:assert/strict";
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
import { join } from "node:path";
import { describe, it } from "node:test";
import { isPlainRecord } from "../src/domain/guards.ts";
import {
  type BudgetLimits,
  BudgetValidationError,
  canDispatchSubagent,
  createRunBudgetState,
  recordCodeFixRound,
  recordSubagentSpawn,
  recordTechRetry,
  type RunBudgetState,
  switchModelTier,
} from "../src/state/budget.ts";
import {
  openRunControlPlane,
  StaleLeaseEpochError,
} from "../src/state/checkpoint.ts";
import {
  buildIdempotencyKey,
  type CreateIssuePrecondition,
  type CreatePrPrecondition,
  IntentValidationError,
  isValidRemoteArtifactRef,
  type MergePrPrecondition,
  type PendingIntentRecord,
  type RemoteArtifactRef,
  type RemoteIntentReconciler,
  resolveMatchingRef,
} from "../src/state/intents.ts";
import { openRunControlPlaneWithPort } from "../src/state/internal/control-plane.ts";
import {
  createFaultInjectingPersistencePort,
  createPosixStatePersistencePort,
} from "../src/state/internal/persistence.ts";
import { createFakeGh, type FakeGh } from "./helpers/fakes.ts";

function makeTempStateRoot(): { readonly dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "linear-mode-intents-"));
  return {
    dir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createSteppingClock(prefix = "2026-12-04T13:00:"): () => string {
  let step = 0;
  return () => `${prefix}${String(step++).padStart(2, "0")}Z`;
}

function createFakeGhReconciler(
  gh: FakeGh,
  probedKeys: string[] = [],
): RemoteIntentReconciler {
  return {
    probe(intent: Extract<PendingIntentRecord, { readonly status: "pending" }>) {
      probedKeys.push(intent.idempotencyKey);
      const marker = `<!-- idempotency-key:${intent.idempotencyKey} -->`;

      if (intent.precondition.kind === "create_issue") {
        const existing = gh
          .listIssues({ state: "all", perPage: 100 })
          .find((issue) => issue.body.includes(marker));
        if (existing) {
          return {
            found: true,
            remoteRef: {
              kind: "create_issue",
              issueNumber: existing.number,
            },
          };
        }
        return { found: false, reason: "Issue not found on remote" };
      }

      if (intent.precondition.kind === "create_pr") {
        for (let num = 1; num <= 50; num++) {
          const pr = gh.viewPr(num);
          if (pr && pr.body.includes(marker)) {
            return {
              found: true,
              remoteRef: {
                kind: "create_pr",
                prNumber: pr.number,
                headSha: pr.headSha,
              },
            };
          }
        }
        return { found: false, reason: "PR not found on remote" };
      }

      const pr = gh.viewPr(intent.precondition.prNumber);
      if (pr && pr.state === "MERGED" && pr.mergeCommitSha) {
        return {
          found: true,
          remoteRef: {
            kind: "merge_pr",
            prNumber: pr.number,
            mergeCommitSha: pr.mergeCommitSha,
            state: "MERGED",
          },
        };
      }
      return { found: false, reason: "PR not yet merged on remote" };
    },
  };
}

function createCommitFailPlane(
  runId: string,
  stateRoot: string,
  errorMessage: string,
) {
  const basePort = createPosixStatePersistencePort();
  let intentsWriteCount = 0;
  const faultPort = createFaultInjectingPersistencePort(basePort, {
    beforeWriteJson(targetPath) {
      if (targetPath.endsWith("pending-intents.json")) {
        intentsWriteCount += 1;
        if (intentsWriteCount === 2) {
          throw new Error(errorMessage);
        }
      }
    },
  });
  return openRunControlPlaneWithPort(
    {
      runId,
      stateRoot,
      now: () => "2026-12-04T13:10:00Z",
    },
    faultPort,
  );
}

describe("Durable pending_intent journal & idempotent external writes", () => {
  it("persists pending_intent before remote execution, handles committed/reconciled/queued/rejected, and reuses settled receipts", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const plane = openRunControlPlane({
        runId: "run-intent-happy",
        stateRoot: temp.dir,
        now: createSteppingClock(),
      });
      plane.lifecycle.init({ holderId: "coord-primary" });
      const lease = plane.lease(1, "coord-primary");

      const issuePre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-4",
        title: "Ticket #4: Checkpoint and Lease",
      };

      let remoteCalls = 0;
      let sawPendingOnDisk = false;
      const first = await lease.executeExternalWrite({
        precondition: issuePre,
        executeRemote(intent) {
          remoteCalls += 1;
          const persisted = plane.inspect.intent(intent.idempotencyKey);
          sawPendingOnDisk = persisted?.status === "pending";
          const issue = gh.createIssue({
            title: issuePre.title,
            body: `Details\n<!-- idempotency-key:${intent.idempotencyKey} -->`,
          });
          return {
            kind: "committed" as const,
            remoteRef: {
              kind: "create_issue" as const,
              issueNumber: issue.number,
            },
          };
        },
      });

      assert.equal(sawPendingOnDisk, true);
      assert.equal(remoteCalls, 1);
      assert.equal(first.active, true);
      if (first.active && first.outcome === "executed") {
        assert.equal(first.intent.status, "committed");
        assert.equal(first.remoteRef.issueNumber, 1);
        assert.equal(
          buildIdempotencyKey("run-intent-happy", issuePre),
          first.intent.idempotencyKey,
        );
      } else {
        assert.fail("expected active executed outcome");
      }

      // Repeat call reuses committed receipt with 0 remote calls
      const second = await lease.executeExternalWrite({
        precondition: issuePre,
        executeRemote() {
          remoteCalls += 1;
          throw new Error("Must not execute remote on duplicate write");
        },
      });
      assert.equal(second.active, true);
      if (second.active && second.outcome === "reused") {
        assert.equal(second.remoteRef.issueNumber, 1);
      } else {
        assert.fail("expected reused outcome");
      }
      assert.equal(remoteCalls, 1);
      assert.equal(gh.listIssues({ state: "all" }).length, 1);

      // Reconciled outcome from executeRemote settles as "reconciled" and is reused on repeat
      const reconciledPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-4-rec",
        title: "Already existed remotely",
      };
      const reconciledExec = await lease.executeExternalWrite({
        precondition: reconciledPre,
        executeRemote(intent) {
          const issue = gh.createIssue({
            title: reconciledPre.title,
            body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
          });
          return {
            kind: "reconciled" as const,
            remoteRef: {
              kind: "create_issue" as const,
              issueNumber: issue.number,
            },
          };
        },
      });
      assert.equal(reconciledExec.active, true);
      if (reconciledExec.active && reconciledExec.outcome === "executed") {
        assert.equal(reconciledExec.intent.status, "reconciled");
        assert.equal(reconciledExec.remoteRef.issueNumber, 2);
      } else {
        assert.fail("expected executed reconciled outcome");
      }

      // Queued outcome leaves intent pending on disk; blind replay returns pending_unreconciled
      const prForQueue = gh.createPr({
        title: "Queued PR",
        body: "body",
        headBranch: "ticket/q",
        headSha: "sha-q",
        baseBranch: "main",
        baseSha: "sha-main",
      });
      const queuedPre: MergePrPrecondition = {
        kind: "merge_pr",
        ticketId: "T-Q",
        prNumber: prForQueue.number,
        matchHeadCommit: "sha-q",
        baseBranch: "main",
        expectedBaseSha: "sha-main",
      };
      const queuedRes = await lease.executeExternalWrite({
        precondition: queuedPre,
        executeRemote() {
          return { kind: "queued" as const };
        },
      });
      assert.equal(queuedRes.active, true);
      if (queuedRes.active && queuedRes.outcome === "queued") {
        assert.equal(queuedRes.intent.status, "pending");
      } else {
        assert.fail("expected queued outcome");
      }
      const queuedReplay = await lease.executeExternalWrite({
        precondition: queuedPre,
        executeRemote() {
          throw new Error("Must not replay pending queued intent");
        },
      });
      assert.equal(queuedReplay.active, true);
      if (queuedReplay.active) {
        assert.equal(queuedReplay.outcome, "pending_unreconciled");
      }

      // Rejected with abortReason persists "aborted" and permits clean retry; rejected without abortReason leaves "pending"
      const rejAbortPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-rej-abort",
        title: "Rejected with abort",
      };
      const rejAbort = await lease.executeExternalWrite({
        precondition: rejAbortPre,
        executeRemote() {
          return {
            kind: "rejected" as const,
            reason: "Validation failed remotely",
            abortReason: "remote_validation_rejected",
          };
        },
      });
      assert.equal(rejAbort.active, true);
      if (rejAbort.active && rejAbort.outcome === "rejected") {
        assert.equal(rejAbort.intent.status, "aborted");
        assert.equal(rejAbort.reason, "Validation failed remotely");
      } else {
        assert.fail("expected rejected aborted outcome");
      }

      // Blank abortReason is rejected with IntentValidationError
      const rejBlankAbortPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-rej-blank",
        title: "Blank abortReason",
      };
      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: rejBlankAbortPre,
            executeRemote() {
              return {
                kind: "rejected" as const,
                reason: "rejected",
                abortReason: "   ",
              };
            },
          }),
        (err: unknown) => err instanceof IntentValidationError,
      );

      // Rejected without abortReason leaves pending on disk
      const rejPendingPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-rej-pending",
        title: "Rejected without abort",
      };
      const rejPending = await lease.executeExternalWrite({
        precondition: rejPendingPre,
        executeRemote() {
          return {
            kind: "rejected" as const,
            reason: "Transient 503",
          };
        },
      });
      assert.equal(rejPending.active, true);
      if (rejPending.active && rejPending.outcome === "rejected") {
        assert.equal(rejPending.intent.status, "pending");
      } else {
        assert.fail("expected rejected pending outcome");
      }
    } finally {
      temp.cleanup();
    }
  });

  it("reconciles crash-after-remote-effect for create_issue, create_pr, and merge_pr without duplicates", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const plane = openRunControlPlane({
        runId: "run-crash-reconcile",
        stateRoot: temp.dir,
        now: () => "2026-12-04T13:10:00Z",
      });
      plane.lifecycle.init({ holderId: "coord-primary" });

      // 1) create_issue crashes on Phase 3 commit write after remote creation via fault-injecting port
      const issuePre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-10",
        title: "Create Ticket #10",
      };
      let createIssueCalls = 0;
      const issueCrashPlane = createCommitFailPlane(
        "run-crash-reconcile",
        temp.dir,
        "CRASH_BEFORE_ISSUE_COMMIT",
      );
      await assert.rejects(
        () =>
          issueCrashPlane.lease(1, "coord-primary").executeExternalWrite({
            precondition: issuePre,
            executeRemote(intent) {
              createIssueCalls += 1;
              const created = gh.createIssue({
                title: issuePre.title,
                body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
              });
              return {
                kind: "committed" as const,
                remoteRef: {
                  kind: "create_issue" as const,
                  issueNumber: created.number,
                },
              };
            },
          }),
        /CRASH_BEFORE_ISSUE_COMMIT/,
      );

      // Blind replay before reconciliation returns "pending_unreconciled" without calling executeRemote
      const replayPending = await plane.lease(1, "coord-primary").executeExternalWrite({
        precondition: issuePre,
        executeRemote() {
          createIssueCalls += 1;
          return {
            kind: "committed" as const,
            remoteRef: { kind: "create_issue" as const, issueNumber: 999 },
          };
        },
      });
      assert.equal(replayPending.active, true);
      if (replayPending.active) {
        assert.equal(replayPending.outcome, "pending_unreconciled");
        if (replayPending.outcome === "pending_unreconciled") {
          assert.equal(
            replayPending.idempotencyKey,
            buildIdempotencyKey("run-crash-reconcile", issuePre),
          );
        }
      }
      assert.equal(createIssueCalls, 1);

      // 2) create_pr crashes after remote PR creation, before local receipt commit
      const prPre: CreatePrPrecondition = {
        kind: "create_pr",
        ticketId: "T-10",
        headBranch: "ticket/10-work",
        headSha: "sha-t10-head",
        baseBranch: "main",
      };
      let createPrCalls = 0;
      await assert.rejects(
        () =>
          plane.lease(1, "coord-primary").executeExternalWrite({
            precondition: prPre,
            executeRemote(intent) {
              createPrCalls += 1;
              gh.createPr({
                title: "PR for T-10",
                body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
                headBranch: prPre.headBranch,
                headSha: prPre.headSha,
                baseBranch: prPre.baseBranch,
                baseSha: "sha-main-base",
              });
              throw new Error("CRASH_BEFORE_PR_COMMIT");
            },
          }),
        /CRASH_BEFORE_PR_COMMIT/,
      );

      // 3) merge_pr crashes after remote merge succeeded, before local receipt commit
      const mergePre: MergePrPrecondition = {
        kind: "merge_pr",
        ticketId: "T-10",
        prNumber: 2,
        matchHeadCommit: "sha-t10-head",
        baseBranch: "main",
        expectedBaseSha: "sha-main-base",
      };
      let mergeCalls = 0;
      let expectedMergeCommitSha = "";
      await assert.rejects(
        () =>
          plane.lease(1, "coord-primary").executeExternalWrite({
            precondition: mergePre,
            executeRemote() {
              mergeCalls += 1;
              const merged = gh.mergePr(mergePre.prNumber, {
                method: "squash",
                matchHeadCommit: mergePre.matchHeadCommit,
              });
              assert.equal(merged.ok, true);
              const pr = gh.viewPr(mergePre.prNumber);
              if (!pr || !pr.mergeCommitSha) {
                throw new Error("expected merged PR with mergeCommitSha");
              }
              expectedMergeCommitSha = pr.mergeCommitSha;
              throw new Error("CRASH_BEFORE_MERGE_COMMIT");
            },
          }),
        /CRASH_BEFORE_MERGE_COMMIT/,
      );

      // Crash restart: reconcile all 3 pending intents against FakeGh
      const probedKeys: string[] = [];
      const reconciler = createFakeGhReconciler(gh, probedKeys);
      const summary = await plane.lifecycle.reconcilePendingIntents({
        expectedEpoch: 1,
        reconciler,
      });

      assert.equal(summary.reconciled.length, 3);
      assert.equal(summary.aborted.length, 0);
      assert.equal(probedKeys.length, 3);

      // Re-running reconciliation is idempotent and makes zero extra remote probes
      const secondReconcile = await plane.lifecycle.reconcilePendingIntents({
        expectedEpoch: 1,
        reconciler,
      });
      assert.equal(secondReconcile.reconciled.length, 0);
      assert.equal(secondReconcile.aborted.length, 0);
      assert.equal(secondReconcile.unchangedCount, 3);
      assert.equal(probedKeys.length, 3);

      // Subsequent writes reuse reconciled refs with ZERO duplicate remote calls
      const lease = plane.lease(1, "coord-primary");
      const issueReused = await lease.executeExternalWrite({
        precondition: issuePre,
        executeRemote() {
          createIssueCalls += 1;
          throw new Error("duplicate issue call");
        },
      });
      assert.equal(issueReused.active, true);
      if (issueReused.active && issueReused.outcome === "reused") {
        assert.equal(issueReused.remoteRef.issueNumber, 1);
      } else {
        assert.fail("expected issue reused");
      }

      const prReused = await lease.executeExternalWrite({
        precondition: prPre,
        executeRemote() {
          createPrCalls += 1;
          throw new Error("duplicate PR call");
        },
      });
      assert.equal(prReused.active, true);
      if (prReused.active && prReused.outcome === "reused") {
        assert.equal(prReused.remoteRef.prNumber, 2);
      } else {
        assert.fail("expected PR reused");
      }

      const mergeReused = await lease.executeExternalWrite({
        precondition: mergePre,
        executeRemote() {
          mergeCalls += 1;
          throw new Error("duplicate merge call");
        },
      });
      assert.equal(mergeReused.active, true);
      if (mergeReused.active && mergeReused.outcome === "reused") {
        assert.equal(mergeReused.remoteRef.state, "MERGED");
        assert.ok(expectedMergeCommitSha.length > 0);
        assert.equal(mergeReused.remoteRef.mergeCommitSha, expectedMergeCommitSha);
      } else {
        assert.fail("expected merge reused");
      }

      assert.equal(createIssueCalls, 1);
      assert.equal(createPrCalls, 1);
      assert.equal(mergeCalls, 1);
      assert.equal(gh.listIssues({ state: "all" }).length, 1);
    } finally {
      temp.cleanup();
    }
  });

  it("aborts unexecuted pending intents on reconcile without blind replay and allows explicit clean retry", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const plane = openRunControlPlane({
        runId: "run-abort-retry",
        stateRoot: temp.dir,
        now: () => "2026-12-04T13:20:00Z",
      });
      plane.lifecycle.init({ holderId: "coord-primary" });
      const lease = plane.lease(1, "coord-primary");

      const issuePre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-20",
        title: "Ticket #20",
      };
      const preCommitted: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-00-committed",
        title: "Already Committed Ticket",
      };
      await lease.executeExternalWrite({
        precondition: preCommitted,
        executeRemote(intent) {
          const created = gh.createIssue({
            title: preCommitted.title,
            body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
          });
          return {
            kind: "committed" as const,
            remoteRef: {
              kind: "create_issue" as const,
              issueNumber: created.number,
            },
          };
        },
      });

      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: issuePre,
            executeRemote() {
              throw new Error("NETWORK_DOWN_BEFORE_REMOTE_WRITE");
            },
          }),
        /NETWORK_DOWN_BEFORE_REMOTE_WRITE/,
      );

      const reconcileResult = await plane.lifecycle.reconcilePendingIntents({
        expectedEpoch: 1,
        reconciler: createFakeGhReconciler(gh),
      });
      assert.equal(reconcileResult.reconciled.length, 0);
      assert.equal(reconcileResult.aborted.length, 1);
      assert.equal(reconcileResult.unchangedCount, 1);
      assert.equal(
        reconcileResult.aborted[0]?.abortReason,
        "Issue not found on remote",
      );
      assert.equal(gh.listIssues({ state: "all" }).length, 1);

      const retry = await lease.executeExternalWrite({
        precondition: issuePre,
        executeRemote(intent) {
          const created = gh.createIssue({
            title: issuePre.title,
            body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
          });
          return {
            kind: "committed" as const,
            remoteRef: {
              kind: "create_issue" as const,
              issueNumber: created.number,
            },
          };
        },
      });
      assert.equal(retry.active, true);
      if (retry.active && retry.outcome === "executed") {
        assert.equal(retry.remoteRef.issueNumber, 2);
      } else {
        assert.fail("expected clean retry executed");
      }
      assert.equal(gh.listIssues({ state: "all" }).length, 2);
    } finally {
      temp.cleanup();
    }
  });

  it("scopes reconcilePendingIntents with filter without touching unrelated pending intents", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const plane = openRunControlPlane({
        runId: "run-scoped-reconcile",
        stateRoot: temp.dir,
        now: () => "2026-12-04T13:25:00Z",
      });
      plane.lifecycle.init({ holderId: "coord-primary" });
      const lease = plane.lease(1, "coord-primary");

      const pr1 = gh.createPr({
        title: "PR 1",
        body: "pr1",
        headBranch: "ticket/1",
        headSha: "sha-pr1",
        baseBranch: "main",
        baseSha: "sha-main",
      });
      const pr2 = gh.createPr({
        title: "PR 2",
        body: "pr2",
        headBranch: "ticket/2",
        headSha: "sha-pr2",
        baseBranch: "main",
        baseSha: "sha-main",
      });

      const mergePr1: MergePrPrecondition = {
        kind: "merge_pr",
        ticketId: "T-1",
        prNumber: pr1.number,
        matchHeadCommit: "sha-pr1",
        baseBranch: "main",
        expectedBaseSha: "sha-main",
      };
      const mergePr2: MergePrPrecondition = {
        kind: "merge_pr",
        ticketId: "T-2",
        prNumber: pr2.number,
        matchHeadCommit: "sha-pr2",
        baseBranch: "main",
        expectedBaseSha: "sha-main",
      };
      const createPr3: CreatePrPrecondition = {
        kind: "create_pr",
        ticketId: "T-3",
        headBranch: "ticket/3",
        headSha: "sha-pr3",
        baseBranch: "main",
      };

      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: mergePr1,
            executeRemote() {
              gh.mergePr(pr1.number, { method: "squash", matchHeadCommit: "sha-pr1" });
              throw new Error("CRASH_PR1");
            },
          }),
        /CRASH_PR1/,
      );
      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: mergePr2,
            executeRemote() {
              throw new Error("IN_FLIGHT_PR2");
            },
          }),
        /IN_FLIGHT_PR2/,
      );
      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: createPr3,
            executeRemote() {
              throw new Error("IN_FLIGHT_CREATE_PR3");
            },
          }),
        /IN_FLIGHT_CREATE_PR3/,
      );

      const probedKeys: string[] = [];
      const scoped = await plane.lifecycle.reconcilePendingIntents({
        expectedEpoch: 1,
        filter: (intent) =>
          intent.precondition.kind === "merge_pr" &&
          intent.precondition.prNumber === pr1.number,
        reconciler: createFakeGhReconciler(gh, probedKeys),
      });

      assert.equal(scoped.reconciled.length, 1);
      assert.equal(scoped.aborted.length, 0);
      assert.equal(scoped.unchangedCount, 2);
      assert.deepEqual(probedKeys, [
        buildIdempotencyKey("run-scoped-reconcile", mergePr1),
      ]);

      const journal = plane.inspect.intents();
      const statusByKey = new Map(
        journal.intents.map((entry) => [entry.idempotencyKey, entry.status]),
      );
      assert.equal(
        statusByKey.get(buildIdempotencyKey("run-scoped-reconcile", mergePr1)),
        "reconciled",
      );
      assert.equal(
        statusByKey.get(buildIdempotencyKey("run-scoped-reconcile", mergePr2)),
        "pending",
      );
      assert.equal(
        statusByKey.get(buildIdempotencyKey("run-scoped-reconcile", createPr3)),
        "pending",
      );
    } finally {
      temp.cleanup();
    }
  });

  it("enforces Lease Epoch fencing across Phase 3 takeover and Secondary exhaustion, and allows reconcile while paused", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const plane = openRunControlPlane({
        runId: "run-failover-e2e",
        stateRoot: temp.dir,
        now: createSteppingClock("2026-12-04T13:30:"),
      });
      plane.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });

      const issuePre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-99",
        title: "Ticket #99",
      };

      // Primary starts remote create_issue; while in flight, Watchdog bumps Lease Epoch to 2 -> Phase 3 throws StaleLeaseEpochError!
      await assert.rejects(
        () =>
          plane.lease(1, "coord-primary").executeExternalWrite({
            precondition: issuePre,
            executeRemote(intent) {
              const created = gh.createIssue({
                title: issuePre.title,
                body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
              });
              plane.lifecycle.bumpLeaseEpoch({
                nextHolderId: "coord-secondary",
                tier: "secondary",
                paneId: "w1:p2",
                expectedCurrentEpoch: 1,
              });
              return {
                kind: "committed" as const,
                remoteRef: {
                  kind: "create_issue" as const,
                  issueNumber: created.number,
                },
              };
            },
          }),
        (err: unknown) =>
          err instanceof StaleLeaseEpochError &&
          err.expectedEpoch === 1 &&
          err.actualEpoch === 2,
      );

      // Revived stale Primary (epoch 1) attempting a new PR write is blocked before remote executes
      let staleRemoteCalls = 0;
      const prPre: CreatePrPrecondition = {
        kind: "create_pr",
        ticketId: "T-99",
        headBranch: "ticket/99",
        headSha: "sha-99",
        baseBranch: "main",
      };
      await assert.rejects(
        () =>
          plane.lease(1, "coord-primary").executeExternalWrite({
            precondition: prPre,
            executeRemote() {
              staleRemoteCalls += 1;
              return {
                kind: "committed" as const,
                remoteRef: { kind: "create_pr" as const, prNumber: 99, headSha: "sha-99" },
              };
            },
          }),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );
      assert.equal(staleRemoteCalls, 0);

      // Stale Primary attempting reconcilePendingIntents is also blocked before probing remote
      const staleProbes: string[] = [];
      await assert.rejects(
        () =>
          plane.lifecycle.reconcilePendingIntents({
            expectedEpoch: 1,
            reconciler: createFakeGhReconciler(gh, staleProbes),
          }),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );
      assert.equal(staleProbes.length, 0);

      // Secondary Coordinator (epoch 2) reconciles pending create_issue and reuses remote issue #1
      const reconciled = await plane.lifecycle.reconcilePendingIntents({
        expectedEpoch: 2,
        holderId: "coord-secondary",
        reconciler: createFakeGhReconciler(gh),
      });
      assert.equal(reconciled.reconciled.length, 1);
      assert.equal(gh.listIssues({ state: "all" }).length, 1);

      const reused = await plane.lease(2, "coord-secondary").executeExternalWrite({
        precondition: issuePre,
        executeRemote() {
          throw new Error("Must reuse reconciled issue");
        },
      });
      assert.equal(reused.active, true);
      if (reused.active && reused.outcome === "reused") {
        assert.equal(reused.remoteRef.issueNumber, 1);
      } else {
        assert.fail("expected reused issue");
      }

      // If run transitions to paused at SAME epoch during Phase 2 executeRemote, Phase 3 still records receipt
      const inFlightPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-inflight-pause",
        title: "In-flight while paused",
      };
      const inFlightRes = await plane.lease(2, "coord-secondary").executeExternalWrite({
        precondition: inFlightPre,
        executeRemote(intent) {
          const created = gh.createIssue({
            title: inFlightPre.title,
            body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
          });
          plane.lifecycle.humanPause.begin({
            expectedEpoch: 2,
            message: "Paused mid-flight",
            baseline: {
              specId: "spec-1",
              specSnapshotHash: "h1",
              baseBranch: "main",
              baseSha: "sha-0",
              tickets: [],
            },
          });
          return {
            kind: "committed" as const,
            remoteRef: {
              kind: "create_issue" as const,
              issueNumber: created.number,
            },
          };
        },
      });
      assert.equal(inFlightRes.active, true);
      if (inFlightRes.active && inFlightRes.outcome === "executed") {
        assert.equal(inFlightRes.remoteRef.issueNumber, 2);
      } else {
        assert.fail("expected in-flight receipt recorded");
      }

      // Secondary exhausts -> Watchdog bumps epoch to 3, persists paused state
      const paused = plane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "watchdog",
        tier: "secondary",
        expectedCurrentEpoch: 2,
        status: "paused",
        pauseReason: {
          code: "secondary_coordinator_exhausted",
          message: "Secondary Coordinator exhausted",
          pausedAt: "2026-12-04T13:35:00Z",
        },
      });
      assert.equal(paused.status, "paused");
      assert.equal(paused.leaseEpoch, 3);

      // Stale epoch 2 is rejected even while paused
      let postPauseRemoteCalls = 0;
      await assert.rejects(
        () =>
          plane.lease(2, "coord-secondary").executeExternalWrite({
            precondition: prPre,
            executeRemote() {
              postPauseRemoteCalls += 1;
              return {
                kind: "committed" as const,
                remoteRef: { kind: "create_pr" as const, prNumber: 100, headSha: "sha-100" },
              };
            },
          }),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );

      // Even with current epoch 3, executeExternalWrite returns InactiveRunResult while paused with 0 remote calls
      const pausedWrite = await plane.lease(3, "watchdog").executeExternalWrite({
        precondition: prPre,
        executeRemote() {
          postPauseRemoteCalls += 1;
          return {
            kind: "committed" as const,
            remoteRef: { kind: "create_pr" as const, prNumber: 101, headSha: "sha-101" },
          };
        },
      });
      assert.equal(pausedWrite.active, false);
      if (!pausedWrite.active) {
        assert.equal(pausedWrite.status, "paused");
        assert.equal(pausedWrite.code, "run_paused");
        assert.equal(pausedWrite.reason, "Secondary Coordinator exhausted");
      }
      assert.equal(postPauseRemoteCalls, 0);

      // Pending intent left in flight before pause can still be reconciled while paused!
      plane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-resumed",
        tier: "primary",
        expectedCurrentEpoch: 3,
        status: "running",
      });
      const crashedBeforePausePre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-pending-paused",
        title: "Pending before second pause",
      };
      await assert.rejects(
        () =>
          plane.lease(4, "coord-resumed").executeExternalWrite({
            precondition: crashedBeforePausePre,
            executeRemote(intent) {
              gh.createIssue({
                title: crashedBeforePausePre.title,
                body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
              });
              throw new Error("CRASH_BEFORE_SECOND_PAUSE");
            },
          }),
        /CRASH_BEFORE_SECOND_PAUSE/,
      );
      plane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "human-pause",
        tier: "primary",
        expectedCurrentEpoch: 4,
        status: "paused",
        pauseReason: {
          code: "human_intervention",
          message: "Paused for review",
          pausedAt: "2026-12-04T13:37:00Z",
        },
      });
      const reconciledWhilePaused = await plane.lifecycle.reconcilePendingIntents({
        expectedEpoch: 5,
        reconciler: createFakeGhReconciler(gh),
      });
      assert.equal(reconciledWhilePaused.reconciled.length, 1);

      // Inspecting settled receipt works lock-free while paused
      const inspected = plane.inspect.intent(
        buildIdempotencyKey("run-failover-e2e", crashedBeforePausePre),
      );
      assert.equal(inspected?.status, "reconciled");

      // Terminal run also returns InactiveRunResult on executeExternalWrite
      plane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-done",
        tier: "primary",
        expectedCurrentEpoch: 5,
        status: "completed",
      });
      const completedWrite = await plane.lease(6, "coord-done").executeExternalWrite({
        precondition: prPre,
        executeRemote() {
          postPauseRemoteCalls += 1;
          return {
            kind: "committed" as const,
            remoteRef: { kind: "create_pr" as const, prNumber: 102, headSha: "sha-102" },
          };
        },
      });
      assert.equal(completedWrite.active, false);
      if (!completedWrite.active) {
        assert.equal(completedWrite.status, "completed");
        assert.equal(completedWrite.code, "run_not_running");
      }
      assert.equal(postPauseRemoteCalls, 0);
    } finally {
      temp.cleanup();
    }
  });

  it("keeps pending intents strictly pending on indeterminate reconcile probes so blind replay remains blocked", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const plane = openRunControlPlane({
        runId: "run-indeterminate-reconcile",
        stateRoot: temp.dir,
        now: () => "2026-12-04T13:38:00Z",
      });
      plane.lifecycle.init({ holderId: "coord-primary" });
      const lease = plane.lease(1, "coord-primary");

      const unknownOutcomePre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-uncertain",
        title: "Uncertain remote outcome",
      };
      const confirmedMissingPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-absent",
        title: "Confirmed not executed",
      };
      const confirmedFoundPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-present",
        title: "Confirmed already executed",
      };

      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: unknownOutcomePre,
            executeRemote() {
              throw new Error("TIMEOUT_AMBIGUOUS");
            },
          }),
        /TIMEOUT_AMBIGUOUS/,
      );
      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: confirmedMissingPre,
            executeRemote() {
              throw new Error("LOCAL_PRE_SEND_FAIL");
            },
          }),
        /LOCAL_PRE_SEND_FAIL/,
      );
      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: confirmedFoundPre,
            executeRemote(intent) {
              gh.createIssue({
                title: confirmedFoundPre.title,
                body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
              });
              throw new Error("CRASH_AFTER_FOUND");
            },
          }),
        /CRASH_AFTER_FOUND/,
      );

      const unknownKey = buildIdempotencyKey("run-indeterminate-reconcile", unknownOutcomePre);
      const absentKey = buildIdempotencyKey("run-indeterminate-reconcile", confirmedMissingPre);

      const firstPass = await plane.lifecycle.reconcilePendingIntents({
        expectedEpoch: 1,
        reconciler: {
          probe(intent) {
            if (intent.idempotencyKey === unknownKey) {
              return {
                found: false,
                indeterminate: true,
                reason: "GitHub API 503 during reconciliation probe",
              };
            }
            if (intent.idempotencyKey === absentKey) {
              return {
                found: false,
                indeterminate: false,
                reason: "Confirmed absent on remote",
              };
            }
            return createFakeGhReconciler(gh).probe(intent);
          },
        },
      });

      assert.equal(firstPass.reconciled.length, 1);
      assert.equal(firstPass.aborted.length, 1);
      assert.equal(firstPass.indeterminate.length, 1);
      assert.equal(firstPass.unchangedCount, 1);
      assert.equal(firstPass.indeterminate[0]?.intent.idempotencyKey, unknownKey);
      assert.equal(
        firstPass.indeterminate[0]?.reason,
        "GitHub API 503 during reconciliation probe",
      );

      assert.equal(plane.inspect.intent(unknownKey)?.status, "pending");

      let blindReplayCalls = 0;
      const blockedReplay = await lease.executeExternalWrite({
        precondition: unknownOutcomePre,
        executeRemote() {
          blindReplayCalls += 1;
          return {
            kind: "committed" as const,
            remoteRef: { kind: "create_issue" as const, issueNumber: 777 },
          };
        },
      });
      assert.equal(blockedReplay.active, true);
      if (blockedReplay.active) {
        assert.equal(blockedReplay.outcome, "pending_unreconciled");
      }
      assert.equal(blindReplayCalls, 0);

      const indeterminateOnly = await plane.lifecycle.reconcilePendingIntents({
        expectedEpoch: 1,
        reconciler: {
          probe() {
            return {
              found: false,
              indeterminate: true,
              reason: "Still rate-limited",
            };
          },
        },
      });
      assert.equal(indeterminateOnly.reconciled.length, 0);
      assert.equal(indeterminateOnly.aborted.length, 0);
      assert.equal(indeterminateOnly.indeterminate.length, 1);
      assert.equal(indeterminateOnly.unchangedCount, 3);

      const definitivePass = await plane.lifecycle.reconcilePendingIntents({
        expectedEpoch: 1,
        reconciler: createFakeGhReconciler(gh),
      });
      assert.equal(definitivePass.aborted.length, 1);
      assert.equal(definitivePass.indeterminate.length, 0);

      const cleanRetry = await lease.executeExternalWrite({
        precondition: unknownOutcomePre,
        executeRemote(intent) {
          const created = gh.createIssue({
            title: unknownOutcomePre.title,
            body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
          });
          return {
            kind: "committed" as const,
            remoteRef: {
              kind: "create_issue" as const,
              issueNumber: created.number,
            },
          };
        },
      });
      assert.equal(cleanRetry.active, true);
      if (cleanRetry.active && cleanRetry.outcome === "executed") {
        assert.equal(cleanRetry.remoteRef.issueNumber, 2);
      } else {
        assert.fail("expected clean retry executed");
      }
    } finally {
      temp.cleanup();
    }
  });

  it("rejects malformed journal files and mismatched remoteRef kinds cleanly", async () => {
    const temp = makeTempStateRoot();
    try {
      const plane = openRunControlPlane({
        runId: "run-intent-invalid",
        stateRoot: temp.dir,
        now: () => "2026-12-04T13:40:00Z",
      });
      plane.lifecycle.init({ holderId: "coord-primary" });
      const paths = plane.inspect.paths;
      const lease = plane.lease(1, "coord-primary");

      writeFileSync(paths.intentsFile, "{corrupt-json", "utf8");
      assert.throws(
        () => plane.inspect.intents(),
        (err: unknown) => err instanceof IntentValidationError,
      );

      rmSync(paths.intentsFile);
      mkdirSync(paths.intentsFile, { recursive: true });
      assert.throws(
        () => plane.inspect.intents(),
        (err: unknown) =>
          !(err instanceof IntentValidationError) &&
          isPlainRecord(err) &&
          err.code === "EISDIR",
      );
      rmSync(paths.intentsFile, { recursive: true, force: true });

      writeFileSync(paths.intentsFile, "{}", "utf8");
      chmodSync(paths.intentsFile, 0o000);
      try {
        assert.throws(
          () => plane.inspect.intents(),
          (err: unknown) =>
            !(err instanceof IntentValidationError) &&
            isPlainRecord(err) &&
            err.code === "EACCES",
        );
      } finally {
        chmodSync(paths.intentsFile, 0o600);
      }

      for (const badDoc of [
        null,
        [],
        { schemaVersion: 1, runId: "wrong-run", intents: [] },
        { schemaVersion: 1, runId: "run-intent-invalid", intents: "not-array" },
        { schemaVersion: 1, runId: "run-intent-invalid", intents: [null] },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "",
              runId: "run-intent-invalid",
              kind: "create_issue",
              leaseEpoch: 1,
              precondition: { kind: "create_issue", specId: "s", ticketKey: "t", title: "x" },
              status: "pending",
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "wrong-run",
              kind: "create_issue",
              leaseEpoch: 1,
              precondition: { kind: "create_issue", specId: "s", ticketKey: "t", title: "x" },
              status: "pending",
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "bogus_kind",
              leaseEpoch: 1,
              precondition: { kind: "bogus_kind" },
              status: "pending",
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "create_issue",
              leaseEpoch: 0,
              precondition: { kind: "create_issue", specId: "s", ticketKey: "t", title: "x" },
              status: "pending",
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "create_issue",
              leaseEpoch: 1,
              precondition: { kind: "create_issue", specId: "", ticketKey: "t", title: "x" },
              status: "pending",
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "create_pr",
              leaseEpoch: 1,
              precondition: { kind: "create_pr", ticketId: "t", headBranch: "", headSha: "a", baseBranch: "main" },
              status: "pending",
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "merge_pr",
              leaseEpoch: 1,
              precondition: { kind: "merge_pr", ticketId: "t", prNumber: 0, matchHeadCommit: "a", baseBranch: "main", expectedBaseSha: "b" },
              status: "pending",
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "create_issue",
              leaseEpoch: 1,
              precondition: { kind: "create_pr", specId: "s", ticketKey: "t", title: "x" },
              status: "pending",
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "create_issue",
              leaseEpoch: 1,
              precondition: { kind: "create_issue", specId: "s", ticketKey: "t", title: "x" },
              status: "committed",
              remoteRef: null,
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "create_issue",
              leaseEpoch: 1,
              precondition: { kind: "create_issue", specId: "s", ticketKey: "t", title: "x" },
              status: "committed",
              remoteRef: { kind: "create_issue", issueNumber: 0 },
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "create_pr",
              leaseEpoch: 1,
              precondition: { kind: "create_pr", ticketId: "t", headBranch: "b", headSha: "a", baseBranch: "main" },
              status: "reconciled",
              remoteRef: { kind: "create_pr", prNumber: 1, headSha: "" },
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "create_pr",
              leaseEpoch: 1,
              precondition: { kind: "create_pr", ticketId: "t", headBranch: "b", headSha: "a", baseBranch: "main" },
              status: "reconciled",
              remoteRef: { kind: "create_pr", prNumber: 1, headSha: "a", url: "" },
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "merge_pr",
              leaseEpoch: 1,
              precondition: { kind: "merge_pr", ticketId: "t", prNumber: 1, matchHeadCommit: "a", baseBranch: "main", expectedBaseSha: "b" },
              status: "committed",
              remoteRef: { kind: "merge_pr", prNumber: 1, mergeCommitSha: "m", state: "OPEN" },
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "create_issue",
              leaseEpoch: 1,
              precondition: { kind: "create_issue", specId: "s", ticketKey: "t", title: "x" },
              status: "committed",
              remoteRef: { kind: "create_pr", prNumber: 1, headSha: "a" },
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "create_issue",
              leaseEpoch: 1,
              precondition: { kind: "create_issue", specId: "s", ticketKey: "t", title: "x" },
              status: "aborted",
              abortReason: "",
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
        {
          schemaVersion: 1,
          runId: "run-intent-invalid",
          intents: [
            {
              idempotencyKey: "k1",
              runId: "run-intent-invalid",
              kind: "create_issue",
              leaseEpoch: 1,
              precondition: { kind: "create_issue", specId: "s", ticketKey: "t", title: "x" },
              status: "bogus_status",
              createdAt: "2026-12-04T13:40:00Z",
              updatedAt: "2026-12-04T13:40:00Z",
            },
          ],
        },
      ]) {
        writeFileSync(paths.intentsFile, `${JSON.stringify(badDoc)}\n`, "utf8");
        assert.throws(
          () => plane.inspect.intents(),
          (err: unknown) => err instanceof IntentValidationError,
        );
      }

      rmSync(paths.intentsFile);
      const issuePre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-bad",
        title: "Bad Ref",
      };
      const mismatchedPrOutcome: {
        readonly kind: "committed";
        readonly remoteRef: RemoteArtifactRef;
      } = {
        kind: "committed",
        remoteRef: { kind: "create_pr", prNumber: 7, headSha: "sha-7" },
      };
      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: issuePre,
            executeRemote: () =>
              // Intentional runtime mismatch check via untyped callback helper
              JSON.parse(JSON.stringify(mismatchedPrOutcome)),
          }),
        (err: unknown) => err instanceof IntentValidationError,
      );

      await assert.rejects(
        () =>
          plane.lifecycle.reconcilePendingIntents({
            expectedEpoch: 1,
            reconciler: {
              probe() {
                return {
                  found: true,
                  remoteRef: {
                    kind: "merge_pr",
                    prNumber: 1,
                    mergeCommitSha: "sha-m",
                    state: "MERGED",
                  },
                };
              },
            },
          }),
        (err: unknown) => err instanceof IntentValidationError,
      );

      // Direct resolveMatchingRef and isValidRemoteArtifactRef checks
      assert.equal(
        isValidRemoteArtifactRef({ kind: "create_issue", issueNumber: 42 }),
        true,
      );
      assert.equal(isValidRemoteArtifactRef({ kind: "unknown" }), false);
      assert.equal(
        resolveMatchingRef(
          "create_issue",
          { kind: "create_issue", issueNumber: 42 },
          paths.intentsFile,
        ).issueNumber,
        42,
      );
      assert.equal(
        resolveMatchingRef(
          "create_pr",
          { kind: "create_pr", prNumber: 9, headSha: "sha-9" },
          paths.intentsFile,
        ).prNumber,
        9,
      );
      assert.equal(
        resolveMatchingRef(
          "merge_pr",
          { kind: "merge_pr", prNumber: 9, mergeCommitSha: "sha-m9", state: "MERGED" },
          paths.intentsFile,
        ).mergeCommitSha,
        "sha-m9",
      );
      assert.throws(
        () =>
          resolveMatchingRef(
            "create_pr",
            { kind: "merge_pr", prNumber: 9, mergeCommitSha: "sha-m9", state: "MERGED" },
            paths.intentsFile,
          ),
        (err: unknown) => err instanceof IntentValidationError,
      );
      assert.throws(
        () =>
          resolveMatchingRef(
            "merge_pr",
            { kind: "create_pr", prNumber: 9, headSha: "sha-9" },
            paths.intentsFile,
          ),
        (err: unknown) => err instanceof IntentValidationError,
      );
      assert.throws(
        () =>
          resolveMatchingRef(
            "create_issue",
            { kind: "create_pr", prNumber: 9, headSha: "sha-9" },
            paths.intentsFile,
          ),
        (err: unknown) => err instanceof IntentValidationError,
      );
    } finally {
      temp.cleanup();
    }
  });

  it("rejects malformed executeExternalWrite preconditions before writing pending-intents.json or calling executeRemote", async () => {
    const temp = makeTempStateRoot();
    try {
      const plane = openRunControlPlane({
        runId: "run-intent-bad-precondition",
        stateRoot: temp.dir,
        now: () => "2026-12-04T13:45:00Z",
      });
      plane.lifecycle.init({ holderId: "coord" });
      const paths = plane.inspect.paths;
      const lease = plane.lease(1, "coord");

      let remoteCalls = 0;
      const executeRemote = () => {
        remoteCalls += 1;
        return {
          kind: "committed" as const,
          remoteRef: { kind: "create_issue" as const, issueNumber: 99 },
        };
      };

      // 1. Fresh run (no pending-intents.json yet): invalid empty title rejects before creating journal file
      await assert.rejects(
        () =>
          lease.executeExternalWrite({
            precondition: JSON.parse(
              JSON.stringify({
                kind: "create_issue",
                specId: "spec-1",
                ticketKey: "T-empty-title",
                title: "",
              }),
            ),
            executeRemote,
          }),
        (err: unknown) => err instanceof IntentValidationError,
      );
      assert.equal(remoteCalls, 0);
      assert.equal(existsSync(paths.intentsFile), false);

      // 2. Seed an existing valid committed intent, then verify invalid preconditions leave the journal untouched
      const validSeed: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-valid-seed",
        title: "Valid issue",
      };
      const seeded = await lease.executeExternalWrite({
        precondition: validSeed,
        executeRemote: () => ({
          kind: "committed" as const,
          remoteRef: { kind: "create_issue" as const, issueNumber: 1 },
        }),
      });
      assert.equal(seeded.active, true);
      const journalSnapshotBefore = readFileSync(paths.intentsFile, "utf8");

      for (const badPrecondition of [
        { kind: "create_issue", specId: "spec-1", ticketKey: "T-bad-title", title: "" },
        {
          kind: "merge_pr",
          ticketId: "T-bad-pr",
          prNumber: 0,
          matchHeadCommit: "sha-1",
          baseBranch: "main",
          expectedBaseSha: "sha-0",
        },
        {
          kind: "create_pr",
          ticketId: "T-bad-branch",
          headBranch: "",
          headSha: "sha-1",
          baseBranch: "main",
        },
      ]) {
        await assert.rejects(
          () =>
            lease.executeExternalWrite({
              precondition: JSON.parse(JSON.stringify(badPrecondition)),
              executeRemote,
            }),
          (err: unknown) => err instanceof IntentValidationError,
        );
      }

      assert.equal(remoteCalls, 0);
      assert.equal(readFileSync(paths.intentsFile, "utf8"), journalSnapshotBefore);
      const intentsAfter = plane.inspect.intents().intents;
      assert.equal(intentsAfter.length, 1);
      assert.equal(intentsAfter[0]?.status, "committed");
    } finally {
      temp.cleanup();
    }
  });

  it("synthesizes non-empty abort and indeterminate reasons when reconciler returns empty, whitespace, or missing reasons so persisted journals reload cleanly", async () => {
    const temp = makeTempStateRoot();
    try {
      const runId = "run-reconcile-blank-reason";
      const plane = openRunControlPlane({
        runId,
        stateRoot: temp.dir,
        now: createSteppingClock("2026-12-08T10:00:"),
      });
      plane.lifecycle.init({ holderId: "coord-primary" });
      const lease = plane.lease(1, "coord-primary");

      const emptyPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-47",
        ticketKey: "T-empty-reason",
        title: "Empty abort reason",
      };
      const blankPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-47",
        ticketKey: "T-blank-reason",
        title: "Whitespace abort reason",
      };
      const missingPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-47",
        ticketKey: "T-missing-reason",
        title: "Missing abort reason",
      };
      const paddedPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-47",
        ticketKey: "T-padded-reason",
        title: "Padded abort reason",
      };
      const indetBlankPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-47",
        ticketKey: "T-indet-blank",
        title: "Blank indeterminate reason",
      };

      for (const precondition of [
        emptyPre,
        blankPre,
        missingPre,
        paddedPre,
        indetBlankPre,
      ]) {
        await assert.rejects(
          () =>
            lease.executeExternalWrite({
              precondition,
              executeRemote() {
                throw new Error(`CRASH_${precondition.ticketKey}`);
              },
            }),
          new RegExp(`CRASH_${precondition.ticketKey}`),
        );
      }

      const emptyKey = buildIdempotencyKey(runId, emptyPre);
      const blankKey = buildIdempotencyKey(runId, blankPre);
      const missingKey = buildIdempotencyKey(runId, missingPre);
      const paddedKey = buildIdempotencyKey(runId, paddedPre);
      const indetBlankKey = buildIdempotencyKey(runId, indetBlankPre);

      const summary = await plane.lifecycle.reconcilePendingIntents({
        expectedEpoch: 1,
        reconciler: {
          probe(intent) {
            if (intent.idempotencyKey === emptyKey) {
              return { found: false, reason: "" };
            }
            if (intent.idempotencyKey === blankKey) {
              return { found: false, reason: "   \t\n  " };
            }
            if (intent.idempotencyKey === missingKey) {
              return JSON.parse('{"found":false}');
            }
            if (intent.idempotencyKey === paddedKey) {
              return { found: false, reason: "  Confirmed absent remotely  " };
            }
            return { found: false, indeterminate: true, reason: "   " };
          },
        },
      });

      assert.equal(summary.reconciled.length, 0);
      assert.equal(summary.aborted.length, 4);
      assert.equal(summary.indeterminate.length, 1);
      assert.equal(summary.unchangedCount, 1);

      const abortedByKey = new Map(
        summary.aborted.map((entry) => [entry.idempotencyKey, entry]),
      );
      for (const key of [emptyKey, blankKey, missingKey]) {
        const entry = abortedByKey.get(key);
        assert.ok(entry !== undefined, `expected aborted entry for ${key}`);
        assert.ok(entry.abortReason.trim().length > 0);
        assert.ok(entry.abortReason.includes(key));
      }
      assert.equal(
        abortedByKey.get(paddedKey)?.abortReason,
        "Confirmed absent remotely",
      );

      const indetEntry = summary.indeterminate[0];
      assert.equal(indetEntry?.intent.idempotencyKey, indetBlankKey);
      assert.ok((indetEntry?.reason.trim().length ?? 0) > 0);
      assert.ok(indetEntry?.reason.includes(indetBlankKey));

      // Fresh controlPlane reload calls loadIntentJournalFromPort and must succeed without IntentValidationError
      const reloaded = openRunControlPlane({
        runId,
        stateRoot: temp.dir,
        now: createSteppingClock("2026-12-08T10:05:"),
      });
      const reloadedJournal = reloaded.inspect.intents();
      assert.equal(reloadedJournal.intents.length, 5);
      for (const key of [emptyKey, blankKey, missingKey, paddedKey]) {
        const entry = reloaded.inspect.intent(key);
        assert.equal(entry?.status, "aborted");
        if (entry?.status === "aborted") {
          assert.equal(entry.abortReason, abortedByKey.get(key)?.abortReason);
        }
      }
      assert.equal(reloaded.inspect.intent(indetBlankKey)?.status, "pending");

      // Aborted intent with synthesized reason can be cleanly retried
      const retry = await reloaded.lease(1, "coord-primary").executeExternalWrite({
        precondition: emptyPre,
        executeRemote() {
          return {
            kind: "committed" as const,
            remoteRef: { kind: "create_issue" as const, issueNumber: 47 },
          };
        },
      });
      assert.equal(retry.active, true);
      if (retry.active && retry.outcome === "executed") {
        assert.equal(retry.remoteRef.issueNumber, 47);
      } else {
        assert.fail("expected clean retry after synthesized abortReason");
      }
    } finally {
      temp.cleanup();
    }
  });
});

describe("Run & Ticket hard budgets, separated retry/fix counters, and Model Tier downgrade", () => {
  const defaultLimits: BudgetLimits = {
    maxRunWallClockMs: 60_000,
    maxRunSubagentSpawns: 4,
    maxTicketWallClockMs: 20_000,
    maxTicketSubagentSpawns: 2,
  };

  it("validates budget limits and start time at boundary with zero runStatus/pauseReason on RunBudgetState", () => {
    const invalidCases: Array<{
      readonly limits: BudgetLimits;
      readonly startedAtMs: number;
    }> = [
      { limits: { ...defaultLimits, maxRunWallClockMs: 0 }, startedAtMs: 1000 },
      { limits: { ...defaultLimits, maxRunSubagentSpawns: -1 }, startedAtMs: 1000 },
      { limits: { ...defaultLimits, maxTicketWallClockMs: 1.5 }, startedAtMs: 1000 },
      { limits: { ...defaultLimits, maxTicketSubagentSpawns: 0 }, startedAtMs: 1000 },
      { limits: defaultLimits, startedAtMs: -5 },
      { limits: defaultLimits, startedAtMs: Number.NaN },
    ];

    for (const invalid of invalidCases) {
      assert.throws(
        () => createRunBudgetState(invalid),
        (err: unknown) => err instanceof BudgetValidationError,
      );
    }

    const zeroStart: RunBudgetState = createRunBudgetState({
      limits: defaultLimits,
      startedAtMs: 0,
    });
    assert.equal(zeroStart.startedAtMs, 0);
    assert.equal("runStatus" in zeroStart, false);
    assert.equal("pauseReason" in zeroStart, false);
  });

  it("enforces Run-level and Ticket-level wall-clock and max subagent spawn caps cleanly", () => {
    let state = createRunBudgetState({
      limits: defaultLimits,
      startedAtMs: 1_000,
    });

    assert.deepEqual(
      canDispatchSubagent(state, { ticketId: "T-1", nowMs: 60_999 }),
      { allowed: true },
    );

    // At exactly 60_000ms elapsed, Run wall-clock limit blocks without mutating RunBudgetState
    const wallBlocked = recordSubagentSpawn(state, {
      ticketId: "T-1",
      nowMs: 61_000,
      nowIso: "2026-12-04T14:00:00Z",
    });
    assert.equal(wallBlocked.allowed, false);
    if (!wallBlocked.allowed) {
      assert.equal(wallBlocked.code, "run_wall_clock_exceeded");
      assert.equal(wallBlocked.state.totalSubagentSpawns, 0);
      assert.equal("runStatus" in wallBlocked.state, false);
      assert.equal(wallBlocked.pauseReason.code, "run_wall_clock_exceeded");
      assert.equal(wallBlocked.pauseReason.pausedAt, "2026-12-04T14:00:00Z");
    }

    // Run max subagent spawns (4 across tickets)
    state = createRunBudgetState({ limits: defaultLimits, startedAtMs: 1_000 });
    for (const ticketId of ["T-1", "T-1", "T-2", "T-2"]) {
      const next = recordSubagentSpawn(state, { ticketId, nowMs: 2_000 });
      assert.equal(next.allowed, true);
      state = next.state;
    }
    assert.equal(state.totalSubagentSpawns, 4);

    const runSpawnBlocked = recordSubagentSpawn(state, {
      ticketId: "T-3",
      nowMs: 3_000,
    });
    assert.equal(runSpawnBlocked.allowed, false);
    if (!runSpawnBlocked.allowed) {
      assert.equal(runSpawnBlocked.code, "run_spawn_limit_exceeded");
      assert.equal(runSpawnBlocked.state.totalSubagentSpawns, 4);
      assert.equal(
        runSpawnBlocked.pauseReason.pausedAt,
        new Date(3_000).toISOString(),
      );
    }

    // Ticket-level limits independent of Run caps
    let ticketState = createRunBudgetState({
      limits: defaultLimits,
      startedAtMs: 1_000,
    });
    const first = recordSubagentSpawn(ticketState, { ticketId: "T-1", nowMs: 5_000 });
    assert.equal(first.allowed, true);
    ticketState = first.state;

    const second = recordSubagentSpawn(ticketState, { ticketId: "T-1", nowMs: 24_999 });
    assert.equal(second.allowed, true);
    ticketState = second.state;
    assert.equal(ticketState.tickets["T-1"]?.subagentSpawns, 2);

    assert.deepEqual(
      canDispatchSubagent(ticketState, { ticketId: "T-2", nowMs: 24_999 }),
      { allowed: true },
    );
    const ticketSpawnBlocked = recordSubagentSpawn(ticketState, {
      ticketId: "T-1",
      nowMs: 24_999,
    });
    assert.equal(ticketSpawnBlocked.allowed, false);
    if (!ticketSpawnBlocked.allowed) {
      assert.equal(ticketSpawnBlocked.code, "ticket_spawn_limit_exceeded");
      assert.equal(ticketSpawnBlocked.state.tickets["T-1"]?.subagentSpawns, 2);
    }

    // Ticket wall-clock check
    let wallState = createRunBudgetState({
      limits: defaultLimits,
      startedAtMs: 1_000,
    });
    const s1 = recordSubagentSpawn(wallState, { ticketId: "T-9", nowMs: 10_000 });
    assert.equal(s1.allowed, true);
    wallState = s1.state;

    const ticketWallBlocked = recordSubagentSpawn(wallState, {
      ticketId: "T-9",
      nowMs: 30_000,
    });
    assert.equal(ticketWallBlocked.allowed, false);
    if (!ticketWallBlocked.allowed) {
      assert.equal(ticketWallBlocked.code, "ticket_wall_clock_exceeded");
    }
  });

  it("tracks techRetries and codeFixRounds separately and preserves both across switchModelTier", () => {
    let state = createRunBudgetState({
      limits: defaultLimits,
      startedAtMs: 1_000,
    });

    state = recordTechRetry(state, { ticketId: "T-4", nowMs: 2_000 });
    state = recordTechRetry(state, { ticketId: "T-4", nowMs: 3_000 });
    state = recordTechRetry(state, { ticketId: "T-4", nowMs: 4_000 });
    assert.equal(state.tickets["T-4"]?.techRetries, 3);
    assert.equal(state.tickets["T-4"]?.codeFixRounds, 0);
    assert.equal(state.tickets["T-4"]?.subagentSpawns, 0);

    state = recordCodeFixRound(state, { ticketId: "T-4", nowMs: 5_000 });
    state = recordCodeFixRound(state, { ticketId: "T-4", nowMs: 6_000 });
    assert.equal(state.tickets["T-4"]?.techRetries, 3);
    assert.equal(state.tickets["T-4"]?.codeFixRounds, 2);

    state = switchModelTier(state, {
      ticketId: "T-4",
      role: "Implementer",
      toTier: "secondary",
      reason: "Primary quota exhausted after fix round 2",
      nowMs: 7_000,
      nowIso: "2026-12-04T14:10:00Z",
    });

    const t4 = state.tickets["T-4"];
    assert.ok(t4 !== undefined);
    assert.equal(t4.codeFixRounds, 2);
    assert.equal(t4.techRetries, 3);
    assert.equal(t4.activeTiers.Implementer, "secondary");
    assert.equal(t4.tierSwitches.length, 1);
    assert.deepEqual(t4.tierSwitches[0], {
      role: "Implementer",
      fromTier: "primary",
      toTier: "secondary",
      reason: "Primary quota exhausted after fix round 2",
      switchedAt: "2026-12-04T14:10:00Z",
      codeFixRoundsAtSwitch: 2,
      techRetriesAtSwitch: 3,
    });

    state = recordCodeFixRound(state, { ticketId: "T-4", nowMs: 8_000 });
    assert.equal(state.tickets["T-4"]?.codeFixRounds, 3);
    assert.equal(state.tickets["T-4"]?.techRetries, 3);

    state = switchModelTier(state, {
      ticketId: "T-5",
      role: "Reviewer",
      toTier: "secondary",
      reason: "soft_warning",
      nowMs: 9_000,
    });
    assert.equal(state.tickets["T-5"]?.activeTiers.Reviewer, "secondary");
    assert.equal(
      state.tickets["T-5"]?.tierSwitches[0]?.switchedAt,
      new Date(9_000).toISOString(),
    );

    state = switchModelTier(state, {
      ticketId: "T-5",
      role: "Reviewer",
      toTier: "primary",
      reason: "quota_recovered",
      nowMs: 10_000,
      nowIso: "2026-12-04T14:15:00Z",
    });
    assert.equal(state.tickets["T-5"]?.tierSwitches[1]?.fromTier, "secondary");
    assert.equal(state.tickets["T-5"]?.tierSwitches[1]?.toTier, "primary");
  });

  it("enforces reserveSpawn (reserve/precheck), switchModelTier, and recordTicketCounter under ActiveLease", () => {
    const temp = makeTempStateRoot();
    try {
      let currentNowMs = 1_500;
      const plane = openRunControlPlane({
        runId: "run-budget-checkpoint",
        stateRoot: temp.dir,
        now: createSteppingClock("2026-12-04T14:20:"),
        nowMs: () => currentNowMs,
      });
      const initialBudget = createRunBudgetState({
        limits: {
          maxRunWallClockMs: 60_000,
          maxRunSubagentSpawns: 5,
          maxTicketWallClockMs: 30_000,
          maxTicketSubagentSpawns: 1,
        },
        startedAtMs: 1_000,
      });

      plane.lifecycle.init({
        holderId: "coord-primary",
        budget: initialBudget,
      });
      const lease1 = plane.lease(1, "coord-primary");

      // Precheck allows without mutating disk or updatedAt
      const precheckBefore = lease1.reserveSpawn("T-1", {
        mode: "precheck",
        nowMs: 2_000,
      });
      assert.equal(precheckBefore.active, true);
      if (precheckBefore.active && precheckBefore.allowed) {
        assert.equal(precheckBefore.hasBudget, true);
        assert.equal(precheckBefore.checkpoint.budget?.totalSubagentSpawns, 0);
      } else {
        assert.fail("expected precheck allowed");
      }

      // Record tech retry and code fix round via lease
      const techRes = lease1.recordTicketCounter({
        ticketId: "T-1",
        counter: "techRetries",
        nowMs: 1_600,
      });
      assert.equal(techRes.active, true);
      if (techRes.active) {
        assert.equal(techRes.updated, true);
        assert.equal(techRes.checkpoint.budget?.tickets["T-1"]?.techRetries, 1);
      }
      const fixRes = lease1.recordTicketCounter({
        ticketId: "T-1",
        counter: "codeFixRounds",
        nowMs: 1_700,
      });
      assert.equal(fixRes.active, true);
      if (fixRes.active) {
        assert.equal(fixRes.updated, true);
        assert.equal(fixRes.checkpoint.budget?.tickets["T-1"]?.codeFixRounds, 1);
      }

      // switchModelTier with reserveSpawn: true reserves spawn #1 and preserves codeFixRounds
      const switched = lease1.switchModelTier({
        ticketId: "T-1",
        role: "Implementer",
        toTier: "secondary",
        reason: "soft_warning",
        reserveSpawn: true,
        nowMs: 2_000,
      });
      assert.equal(switched.active, true);
      if (switched.active && switched.allowed) {
        assert.equal(switched.codeFixRoundsPreserved, 1);
        assert.equal(switched.checkpoint.budget?.totalSubagentSpawns, 1);
        assert.equal(
          switched.checkpoint.budget?.tickets["T-1"]?.activeTiers.Implementer,
          "secondary",
        );
      } else {
        assert.fail("expected switchModelTier allowed");
      }

      // Precheck after spawn #1 reports ticket_spawn_limit_exceeded WITHOUT pausing checkpoint yet
      const precheckBlocked = lease1.reserveSpawn("T-1", {
        mode: "precheck",
        nowMs: 2_500,
      });
      assert.equal(precheckBlocked.active, true);
      if (precheckBlocked.active && !precheckBlocked.allowed) {
        assert.equal(precheckBlocked.code, "ticket_spawn_limit_exceeded");
      } else {
        assert.fail("expected precheck blocked");
      }
      assert.equal(plane.inspect.checkpoint().status, "running");

      // Reserve spawn #2 for T-1 hits ticket_spawn_limit_exceeded -> pauses checkpoint atomically
      const blocked = lease1.reserveSpawn("T-1", {
        mode: "reserve",
        nowMs: 3_000,
      });
      assert.equal(blocked.active, true);
      if (blocked.active && !blocked.allowed) {
        assert.equal(blocked.code, "ticket_spawn_limit_exceeded");
        assert.equal(blocked.pauseReason?.code, "ticket_spawn_limit_exceeded");
      } else {
        assert.fail("expected reserve blocked");
      }

      const persisted = plane.inspect.checkpoint();
      assert.equal(persisted.status, "paused");
      assert.equal(persisted.pauseReason?.code, "ticket_spawn_limit_exceeded");
      assert.equal(persisted.pauseReason?.ticketId, "T-1");
      assert.ok(persisted.budget !== undefined);
      assert.equal("runStatus" in persisted.budget, false);
      assert.equal("pauseReason" in persisted.budget, false);
      assert.equal(persisted.budget.totalSubagentSpawns, 1);

      // Resume via epoch bump, then switchModelTier with reserveSpawn: true on exhausted T-1 also triggers pause
      plane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-secondary",
        tier: "secondary",
        expectedCurrentEpoch: 1,
        status: "running",
      });
      const lease2 = plane.lease(2, "coord-secondary");
      const switchBlocked = lease2.switchModelTier({
        ticketId: "T-1",
        role: "Reviewer",
        toTier: "secondary",
        reason: "exhausted",
        reserveSpawn: true,
        nowMs: 4_000,
      });
      assert.equal(switchBlocked.active, true);
      if (switchBlocked.active && !switchBlocked.allowed) {
        assert.equal(switchBlocked.code, "ticket_spawn_limit_exceeded");
        assert.equal(switchBlocked.checkpoint.status, "paused");
      } else {
        assert.fail("expected switchModelTier reserveSpawn blocked");
      }

      // Stale epoch is rejected before evaluating budget
      assert.throws(
        () => lease1.reserveSpawn("T-2", { nowMs: 4_500 }),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );

      // Checkpoint without budget returns hasBudget: false / updated: false / codeFixRoundsPreserved: 0
      const noBudgetPlane = openRunControlPlane({
        runId: "run-no-budget",
        stateRoot: temp.dir,
        now: createSteppingClock("2026-12-04T14:22:"),
      });
      noBudgetPlane.lifecycle.init({ holderId: "coord-no-budget" });
      const noBudgetLease = noBudgetPlane.lease(1, "coord-no-budget");
      const noBudgetReserve = noBudgetLease.reserveSpawn("T-1");
      assert.equal(noBudgetReserve.active, true);
      if (noBudgetReserve.active && noBudgetReserve.allowed) {
        assert.equal(noBudgetReserve.hasBudget, false);
      }
      const noBudgetSwitch = noBudgetLease.switchModelTier({
        ticketId: "T-1",
        role: "Implementer",
        toTier: "secondary",
        reason: "no-budget",
      });
      assert.equal(noBudgetSwitch.active, true);
      if (noBudgetSwitch.active && noBudgetSwitch.allowed) {
        assert.equal(noBudgetSwitch.codeFixRoundsPreserved, 0);
      }
      const noBudgetCounter = noBudgetLease.recordTicketCounter({
        ticketId: "T-1",
        counter: "techRetries",
      });
      assert.equal(noBudgetCounter.active, true);
      if (noBudgetCounter.active) {
        assert.equal(noBudgetCounter.updated, false);
      }
    } finally {
      temp.cleanup();
    }
  });

  it("gates budget operations when paused and restores running dispatch cleanly on resume", () => {
    const temp = makeTempStateRoot();
    try {
      const plane = openRunControlPlane({
        runId: "run-budget-pause-resume",
        stateRoot: temp.dir,
        now: createSteppingClock("2026-12-04T14:25:"),
        nowMs: () => 2_000,
      });
      const initialBudget = createRunBudgetState({
        limits: {
          maxRunWallClockMs: 60_000,
          maxRunSubagentSpawns: 5,
          maxTicketWallClockMs: 30_000,
          maxTicketSubagentSpawns: 3,
        },
        startedAtMs: 1_000,
      });

      plane.lifecycle.init({
        holderId: "coord-primary",
        budget: initialBudget,
      });

      // Pause via humanPause lifecycle
      const beginPause = plane.lifecycle.humanPause.begin({
        expectedEpoch: 1,
        message: "Paused by operator for review",
        baseline: {
          specId: "spec-1",
          specSnapshotHash: "h1",
          baseBranch: "main",
          baseSha: "sha-0",
          tickets: [],
        },
      });
      assert.equal(beginPause.accepted, true);
      const pausedAt = plane.inspect.checkpoint().updatedAt;

      const lease1 = plane.lease(1, "coord-primary");
      for (const res of [
        lease1.reserveSpawn("T-1", { nowMs: 2_000 }),
        lease1.switchModelTier({
          ticketId: "T-1",
          role: "Implementer",
          toTier: "secondary",
          reason: "paused",
        }),
        lease1.recordTicketCounter({ ticketId: "T-1", counter: "techRetries" }),
      ]) {
        assert.equal(res.active, false);
        if (!res.active) {
          assert.equal(res.status, "paused");
          assert.equal(res.code, "run_paused");
          assert.equal(res.reason, "Paused by operator for review");
          assert.equal(res.checkpoint.updatedAt, pausedAt);
        }
      }
      assert.equal(plane.inspect.checkpoint().budget?.totalSubagentSpawns, 0);

      // Reconcile and resume via humanPause lifecycle -> restores running dispatch with zero budget desync
      const reconciled = plane.lifecycle.humanPause.reconcile({
        expectedEpoch: 1,
        liveSpecSnapshotHash: "h1",
        liveBaseSha: "sha-0",
        liveTickets: [],
      });
      assert.equal(reconciled.ok, true);
      const resumedPause = plane.lifecycle.humanPause.resume({
        expectedEpoch: 1,
      });
      assert.equal(resumedPause.resumed, true);

      const postResume = lease1.reserveSpawn("T-1", { nowMs: 3_000 });
      assert.equal(postResume.active, true);
      if (postResume.active && postResume.allowed) {
        assert.equal(postResume.hasBudget, true);
        assert.equal(postResume.checkpoint.status, "running");
        assert.equal(postResume.checkpoint.budget?.totalSubagentSpawns, 1);
      } else {
        assert.fail("expected dispatch allowed after resume");
      }
    } finally {
      temp.cleanup();
    }
  });
});
