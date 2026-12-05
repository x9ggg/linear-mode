import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  BudgetValidationError,
  canDispatchSubagent,
  createRunBudgetState,
  dispatchSubagentWithBudget,
  recordCodeFixRound,
  recordSubagentSpawn,
  recordTechRetry,
  switchModelTier,
  type BudgetLimits,
} from "../src/state/budget.ts";
import {
  bumpLeaseEpoch,
  createCheckpointStore,
  initCheckpoint,
  isPlainRecord,
  loadCheckpoint,
  StaleLeaseEpochError,
  withLeaseWrite,
  writeJsonAtomic,
} from "../src/state/checkpoint.ts";
import {
  buildIdempotencyKey,
  executeIdempotentWrite,
  IntentValidationError,
  loadIntentJournal,
  PendingIntentUnreconciledError,
  reconcilePendingIntents,
  resolveMatchingRef,
  RunPausedError,
  type CreateIssuePrecondition,
  type CreatePrPrecondition,
  type MergePrPrecondition,
  type PendingIntentRecord,
  type RemoteArtifactRef,
  type RemoteIntentReconciler,
} from "../src/state/intents.ts";
import { resolveRunStatePaths } from "../src/state/paths.ts";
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
        // Scan created PRs via viewPr over reasonable range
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

describe("Durable pending_intent journal & idempotent external writes", () => {
  it("persists pending_intent before remote execution and reuses committed result on repeat calls", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-intent-happy",
        stateRoot: temp.dir,
      });
      let step = 0;
      const store = createCheckpointStore({
        paths,
        now: () => `2026-12-04T13:00:0${step++}Z`,
      });
      initCheckpoint(store, { holderId: "coord-primary" });

      const issuePrecondition: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-4",
        title: "Ticket #4: Checkpoint and Lease",
      };

      let remoteCalls = 0;
      let sawPendingOnDisk = false;
      const first = await executeIdempotentWrite({
        store,
        expectedEpoch: 1,
        holderId: "coord-primary",
        precondition: issuePrecondition,
        executeRemote(intent) {
          remoteCalls += 1;
          const persisted = loadIntentJournal(store).intents.find(
            (item) => item.idempotencyKey === intent.idempotencyKey,
          );
          sawPendingOnDisk = persisted?.status === "pending";
          const issue = gh.createIssue({
            title: issuePrecondition.title,
            body: `Details\n<!-- idempotency-key:${intent.idempotencyKey} -->`,
          });
          return {
            kind: "create_issue" as const,
            issueNumber: issue.number,
          };
        },
      });

      assert.equal(sawPendingOnDisk, true);
      assert.equal(remoteCalls, 1);
      assert.equal(first.outcome, "executed");
      assert.equal(first.intent.status, "committed");
      assert.equal(first.remoteRef.issueNumber, 1);

      // Repeating the same logical write reuses committed ref with 0 remote calls
      const second = await executeIdempotentWrite({
        store,
        expectedEpoch: 1,
        precondition: issuePrecondition,
        executeRemote() {
          remoteCalls += 1;
          throw new Error("Must not execute remote on duplicate write");
        },
      });

      assert.equal(second.outcome, "reused");
      assert.equal(second.remoteRef.issueNumber, 1);
      assert.equal(remoteCalls, 1);
      assert.equal(gh.listIssues({ state: "all" }).length, 1);
      assert.equal(
        buildIdempotencyKey("run-intent-happy", issuePrecondition),
        first.intent.idempotencyKey,
      );
    } finally {
      temp.cleanup();
    }
  });

  it("reconciles crash-after-remote-effect for create_issue, create_pr, and merge_pr without duplicates", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-crash-reconcile",
        stateRoot: temp.dir,
      });
      const store = createCheckpointStore({
        paths,
        now: () => "2026-12-04T13:10:00Z",
      });
      initCheckpoint(store, { holderId: "coord-primary" });

      // 1) create_issue crashes after remote issue creation, before local receipt commit
      const issuePre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-10",
        title: "Create Ticket #10",
      };
      let createIssueCalls = 0;
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: issuePre,
            executeRemote(intent) {
              createIssueCalls += 1;
              const created = gh.createIssue({
                title: issuePre.title,
                body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
              });
              return { kind: "create_issue" as const, issueNumber: created.number };
            },
            onBeforeCommit() {
              throw new Error("CRASH_BEFORE_ISSUE_COMMIT");
            },
          }),
        /CRASH_BEFORE_ISSUE_COMMIT/,
      );

      // Blind replay before reconciliation MUST be blocked
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: issuePre,
            executeRemote() {
              createIssueCalls += 1;
              return { kind: "create_issue" as const, issueNumber: 999 };
            },
          }),
        (err: unknown) => err instanceof PendingIntentUnreconciledError,
      );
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
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: prPre,
            executeRemote(intent) {
              createPrCalls += 1;
              const pr = gh.createPr({
                title: "PR for T-10",
                body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
                headBranch: prPre.headBranch,
                headSha: prPre.headSha,
                baseBranch: prPre.baseBranch,
                baseSha: "sha-main-base",
              });
              return {
                kind: "create_pr" as const,
                prNumber: pr.number,
                headSha: pr.headSha,
              };
            },
            onBeforeCommit() {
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
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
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
              return {
                kind: "merge_pr" as const,
                prNumber: mergePre.prNumber,
                mergeCommitSha: pr.mergeCommitSha,
                state: "MERGED" as const,
              };
            },
            onBeforeCommit() {
              throw new Error("CRASH_BEFORE_MERGE_COMMIT");
            },
          }),
        /CRASH_BEFORE_MERGE_COMMIT/,
      );

      // Crash restart: reconcile all 3 pending intents against FakeGh
      const probedKeys: string[] = [];
      const reconciler = createFakeGhReconciler(gh, probedKeys);
      const summary = await reconcilePendingIntents({
        store,
        expectedEpoch: 1,
        reconciler,
      });

      assert.equal(summary.reconciled.length, 3);
      assert.equal(summary.aborted.length, 0);
      assert.equal(probedKeys.length, 3);

      // Re-running reconciliation is idempotent and makes zero extra remote probes
      const secondReconcile = await reconcilePendingIntents({
        store,
        expectedEpoch: 1,
        reconciler,
      });
      assert.equal(secondReconcile.reconciled.length, 0);
      assert.equal(secondReconcile.aborted.length, 0);
      assert.equal(secondReconcile.unchangedCount, 3);
      assert.equal(probedKeys.length, 3);

      // Subsequent writes reuse reconciled refs with ZERO duplicate remote calls
      const issueReused = await executeIdempotentWrite({
        store,
        expectedEpoch: 1,
        precondition: issuePre,
        executeRemote() {
          createIssueCalls += 1;
          throw new Error("duplicate issue call");
        },
      });
      assert.equal(issueReused.outcome, "reused");
      assert.equal(issueReused.remoteRef.issueNumber, 1);

      const prReused = await executeIdempotentWrite({
        store,
        expectedEpoch: 1,
        precondition: prPre,
        executeRemote() {
          createPrCalls += 1;
          throw new Error("duplicate PR call");
        },
      });
      assert.equal(prReused.outcome, "reused");
      assert.equal(prReused.remoteRef.prNumber, 2);

      const mergeReused = await executeIdempotentWrite({
        store,
        expectedEpoch: 1,
        precondition: mergePre,
        executeRemote() {
          mergeCalls += 1;
          throw new Error("duplicate merge call");
        },
      });
      assert.equal(mergeReused.outcome, "reused");
      assert.equal(mergeReused.remoteRef.state, "MERGED");
      assert.ok(expectedMergeCommitSha.length > 0);
      assert.equal(mergeReused.remoteRef.mergeCommitSha, expectedMergeCommitSha);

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
      const paths = resolveRunStatePaths({
        runId: "run-abort-retry",
        stateRoot: temp.dir,
      });
      const store = createCheckpointStore({
        paths,
        now: () => "2026-12-04T13:20:00Z",
      });
      initCheckpoint(store, { holderId: "coord-primary" });

      const issuePre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-20",
        title: "Ticket #20",
      };

      // Reconcile preserves already-committed intents unchanged while resolving pending ones
      const preCommitted: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-00-committed",
        title: "Already Committed Ticket",
      };
      await executeIdempotentWrite({
        store,
        expectedEpoch: 1,
        precondition: preCommitted,
        executeRemote(intent) {
          const created = gh.createIssue({
            title: preCommitted.title,
            body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
          });
          return { kind: "create_issue" as const, issueNumber: created.number };
        },
      });

      // Crash occurs BEFORE remote call takes effect
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: issuePre,
            executeRemote() {
              throw new Error("NETWORK_DOWN_BEFORE_REMOTE_WRITE");
            },
          }),
        /NETWORK_DOWN_BEFORE_REMOTE_WRITE/,
      );

      // Reconcile proves remote does NOT have the issue, marks intent aborted, and preserves committed intent
      const reconcileResult = await reconcilePendingIntents({
        store,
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

      // After explicit abort, a clean retry succeeds once
      const retry = await executeIdempotentWrite({
        store,
        expectedEpoch: 1,
        precondition: issuePre,
        executeRemote(intent) {
          const created = gh.createIssue({
            title: issuePre.title,
            body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
          });
          return { kind: "create_issue" as const, issueNumber: created.number };
        },
      });
      assert.equal(retry.outcome, "executed");
      assert.equal(retry.remoteRef.issueNumber, 2);
      assert.equal(gh.listIssues({ state: "all" }).length, 2);
    } finally {
      temp.cleanup();
    }
  });

  it("scopes reconcilePendingIntents with filter without touching unrelated pending intents", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-scoped-reconcile",
        stateRoot: temp.dir,
      });
      const store = createCheckpointStore({
        paths,
        now: () => "2026-12-04T13:25:00Z",
      });
      initCheckpoint(store, { holderId: "coord-primary" });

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

      // Leave all three intents in pending state (PR #1 merged on remote before crash, PR #2 & T-3 still in-flight)
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: mergePr1,
            executeRemote() {
              gh.mergePr(pr1.number, { method: "squash", matchHeadCommit: "sha-pr1" });
              const merged = gh.viewPr(pr1.number);
              if (!merged || !merged.mergeCommitSha) {
                throw new Error("expected merged PR with mergeCommitSha");
              }
              return {
                kind: "merge_pr" as const,
                prNumber: pr1.number,
                mergeCommitSha: merged.mergeCommitSha,
                state: "MERGED" as const,
              };
            },
            onBeforeCommit() {
              throw new Error("CRASH_PR1");
            },
          }),
        /CRASH_PR1/,
      );
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: mergePr2,
            executeRemote() {
              throw new Error("IN_FLIGHT_PR2");
            },
          }),
        /IN_FLIGHT_PR2/,
      );
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: createPr3,
            executeRemote() {
              throw new Error("IN_FLIGHT_CREATE_PR3");
            },
          }),
        /IN_FLIGHT_CREATE_PR3/,
      );

      // Scoped reconciliation for PR #1 ONLY must not probe or abort PR #2 or T-3
      const probedKeys: string[] = [];
      const scoped = await reconcilePendingIntents({
        store,
        expectedEpoch: 1,
        filter: (intent) =>
          intent.precondition.kind === "merge_pr" &&
          intent.precondition.prNumber === pr1.number,
        reconciler: createFakeGhReconciler(gh, probedKeys),
      });

      assert.equal(scoped.reconciled.length, 1);
      assert.equal(scoped.aborted.length, 0);
      assert.equal(scoped.unchangedCount, 2);
      assert.deepEqual(probedKeys, [buildIdempotencyKey("run-scoped-reconcile", mergePr1)]);

      const journal = loadIntentJournal(store);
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

  it("enforces Lease Epoch fencing across Coordinator failover, mid-flight takeover, and Secondary exhaustion (Spec #1 Testing Decision #2)", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-failover-e2e",
        stateRoot: temp.dir,
      });
      const store = createCheckpointStore({
        paths,
        now: () => "2026-12-04T13:30:00Z",
      });
      initCheckpoint(store, {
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

      // Primary starts remote create_issue; while in flight, Watchdog bumps Lease Epoch to 2!
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            holderId: "coord-primary",
            precondition: issuePre,
            executeRemote(intent) {
              const created = gh.createIssue({
                title: issuePre.title,
                body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
              });
              // Watchdog bumps epoch while Primary is still returning
              bumpLeaseEpoch(store, {
                nextHolderId: "coord-secondary",
                tier: "secondary",
                paneId: "w1:p2",
                expectedCurrentEpoch: 1,
              });
              return { kind: "create_issue" as const, issueNumber: created.number };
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
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            holderId: "coord-primary",
            precondition: prPre,
            executeRemote() {
              staleRemoteCalls += 1;
              return { kind: "create_pr" as const, prNumber: 99, headSha: "sha-99" };
            },
          }),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );
      assert.equal(staleRemoteCalls, 0);

      // Stale Primary attempting reconcilePendingIntents is also blocked before probing remote
      const staleProbes: string[] = [];
      await assert.rejects(
        () =>
          reconcilePendingIntents({
            store,
            expectedEpoch: 1,
            reconciler: createFakeGhReconciler(gh, staleProbes),
          }),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );
      assert.equal(staleProbes.length, 0);

      // Secondary Coordinator (epoch 2) reconciles pending create_issue and reuses remote issue #1
      const reconciled = await reconcilePendingIntents({
        store,
        expectedEpoch: 2,
        holderId: "coord-secondary",
        reconciler: createFakeGhReconciler(gh),
      });
      assert.equal(reconciled.reconciled.length, 1);
      assert.equal(gh.listIssues({ state: "all" }).length, 1);

      const reused = await executeIdempotentWrite({
        store,
        expectedEpoch: 2,
        holderId: "coord-secondary",
        precondition: issuePre,
        executeRemote() {
          throw new Error("Must reuse reconciled issue");
        },
      });
      assert.equal(reused.outcome, "reused");
      assert.equal(reused.remoteRef.issueNumber, 1);

      // Secondary also exhausts -> Watchdog bumps epoch to 3, persists paused state, and blocks new writes
      const paused = bumpLeaseEpoch(store, {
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
      const persistedPaused = loadCheckpoint(store);
      assert.equal(persistedPaused.status, "paused");
      assert.equal(persistedPaused.leaseEpoch, 3);
      assert.deepEqual(persistedPaused.pauseReason, paused.pauseReason);

      // Stale epoch 2 is rejected even while paused
      let postPauseRemoteCalls = 0;
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 2,
            holderId: "coord-secondary",
            precondition: prPre,
            executeRemote() {
              postPauseRemoteCalls += 1;
              return { kind: "create_pr" as const, prNumber: 100, headSha: "sha-100" };
            },
          }),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );

      // Even with current epoch 3, new pending intents are rejected while checkpoint is paused
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 3,
            holderId: "watchdog",
            precondition: prPre,
            executeRemote() {
              postPauseRemoteCalls += 1;
              return { kind: "create_pr" as const, prNumber: 101, headSha: "sha-101" };
            },
          }),
        (err: unknown) =>
          err instanceof RunPausedError &&
          err.runId === "run-failover-e2e" &&
          err.kind === "create_pr" &&
          err.pauseReason === "Secondary Coordinator exhausted",
      );
      assert.equal(postPauseRemoteCalls, 0);
    } finally {
      temp.cleanup();
    }
  });

  it("rejects new pending intents while paused while allowing reconciliation of existing pending intents and reuse of settled receipts", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-paused-intents",
        stateRoot: temp.dir,
      });
      const store = createCheckpointStore({
        paths,
        now: () => "2026-12-04T13:36:00Z",
      });
      initCheckpoint(store, { holderId: "coord-primary" });

      const settledPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-settled",
        title: "Already settled before pause",
      };
      const pendingPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-inflight",
        title: "In-flight before pause",
      };
      const blockedNewPre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-new-while-paused",
        title: "Must not start while paused",
      };

      await executeIdempotentWrite({
        store,
        expectedEpoch: 1,
        precondition: settledPre,
        executeRemote(intent) {
          const created = gh.createIssue({
            title: settledPre.title,
            body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
          });
          return { kind: "create_issue" as const, issueNumber: created.number };
        },
      });

      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: pendingPre,
            executeRemote(intent) {
              const created = gh.createIssue({
                title: pendingPre.title,
                body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
              });
              return { kind: "create_issue" as const, issueNumber: created.number };
            },
            onBeforeCommit() {
              throw new Error("CRASH_BEFORE_PAUSE");
            },
          }),
        /CRASH_BEFORE_PAUSE/,
      );

      // Pause the run via lease epoch bump
      bumpLeaseEpoch(store, {
        nextHolderId: "human-pause",
        tier: "primary",
        expectedCurrentEpoch: 1,
        status: "paused",
        pauseReason: {
          code: "human_intervention",
          message: "Paused for human inspection",
          pausedAt: "2026-12-04T13:37:00Z",
        },
      });

      // 1. New pending intent MUST be rejected while paused with zero journal mutation & zero remote calls
      let remoteCallsWhilePaused = 0;
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 2,
            precondition: blockedNewPre,
            executeRemote() {
              remoteCallsWhilePaused += 1;
              return { kind: "create_issue" as const, issueNumber: 999 };
            },
          }),
        (err: unknown) =>
          err instanceof RunPausedError &&
          err.pauseReason === "Paused for human inspection",
      );
      assert.equal(remoteCallsWhilePaused, 0);
      assert.equal(loadIntentJournal(store).intents.length, 2);

      // 2. Settled intent can still be reused read-only without executing remote writes
      const reusedWhilePaused = await executeIdempotentWrite({
        store,
        expectedEpoch: 2,
        precondition: settledPre,
        executeRemote() {
          throw new Error("must reuse settled receipt");
        },
      });
      assert.equal(reusedWhilePaused.outcome, "reused");
      assert.equal(reusedWhilePaused.remoteRef.issueNumber, 1);

      // 3. Reconciling existing pending intents MUST STILL WORK while paused
      const reconciledWhilePaused = await reconcilePendingIntents({
        store,
        expectedEpoch: 2,
        reconciler: createFakeGhReconciler(gh),
      });
      assert.equal(reconciledWhilePaused.reconciled.length, 1);
      assert.equal(reconciledWhilePaused.aborted.length, 0);
      assert.equal(reconciledWhilePaused.indeterminate.length, 0);

      // 4. Paused checkpoint without pauseReason also rejects new intents cleanly
      withLeaseWrite(store, 2, (cp) => {
        const { pauseReason: _removed, ...rest } = cp;
        return { ...rest, status: "paused" };
      });
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 2,
            precondition: blockedNewPre,
            executeRemote() {
              remoteCallsWhilePaused += 1;
              return { kind: "create_issue" as const, issueNumber: 1000 };
            },
          }),
        (err: unknown) =>
          err instanceof RunPausedError && err.pauseReason === undefined,
      );
      assert.equal(remoteCallsWhilePaused, 0);

      // 5. Resuming to running allows the previously blocked new intent to execute cleanly
      bumpLeaseEpoch(store, {
        nextHolderId: "coord-resumed",
        tier: "primary",
        expectedCurrentEpoch: 2,
        status: "running",
      });
      const executedAfterResume = await executeIdempotentWrite({
        store,
        expectedEpoch: 3,
        precondition: blockedNewPre,
        executeRemote(intent) {
          const created = gh.createIssue({
            title: blockedNewPre.title,
            body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
          });
          return { kind: "create_issue" as const, issueNumber: created.number };
        },
      });
      assert.equal(executedAfterResume.outcome, "executed");
      assert.equal(executedAfterResume.remoteRef.issueNumber, 3);
    } finally {
      temp.cleanup();
    }
  });

  it("keeps pending intents strictly pending on indeterminate reconcile probes so blind replay remains blocked (Spec #1)", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-indeterminate-reconcile",
        stateRoot: temp.dir,
      });
      const store = createCheckpointStore({
        paths,
        now: () => "2026-12-04T13:38:00Z",
      });
      initCheckpoint(store, { holderId: "coord-primary" });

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
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: unknownOutcomePre,
            executeRemote() {
              throw new Error("TIMEOUT_AMBIGUOUS");
            },
          }),
        /TIMEOUT_AMBIGUOUS/,
      );
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: confirmedMissingPre,
            executeRemote() {
              throw new Error("LOCAL_PRE_SEND_FAIL");
            },
          }),
        /LOCAL_PRE_SEND_FAIL/,
      );
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: confirmedFoundPre,
            executeRemote(intent) {
              const created = gh.createIssue({
                title: confirmedFoundPre.title,
                body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
              });
              return { kind: "create_issue" as const, issueNumber: created.number };
            },
            onBeforeCommit() {
              throw new Error("CRASH_AFTER_FOUND");
            },
          }),
        /CRASH_AFTER_FOUND/,
      );

      const unknownKey = buildIdempotencyKey("run-indeterminate-reconcile", unknownOutcomePre);
      const absentKey = buildIdempotencyKey("run-indeterminate-reconcile", confirmedMissingPre);

      // Reconcile where T-uncertain probe is indeterminate -> MUST remain pending (NOT aborted!)
      const firstPass = await reconcilePendingIntents({
        store,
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

      const afterFirstJournal = loadIntentJournal(store);
      const uncertainEntry = afterFirstJournal.intents.find(
        (entry) => entry.idempotencyKey === unknownKey,
      );
      assert.equal(uncertainEntry?.status, "pending");

      // Blind replay of the indeterminate intent MUST still be refused!
      let blindReplayCalls = 0;
      await assert.rejects(
        () =>
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: unknownOutcomePre,
            executeRemote() {
              blindReplayCalls += 1;
              return { kind: "create_issue" as const, issueNumber: 777 };
            },
          }),
        (err: unknown) => err instanceof PendingIntentUnreconciledError,
      );
      assert.equal(blindReplayCalls, 0);

      // Indeterminate-only reconcile pass leaves the pending intent unchanged without aborting
      const indeterminateOnly = await reconcilePendingIntents({
        store,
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

      // Once remote probe definitively confirms non-execution, intent transitions to aborted and allows clean retry
      const definitivePass = await reconcilePendingIntents({
        store,
        expectedEpoch: 1,
        reconciler: createFakeGhReconciler(gh),
      });
      assert.equal(definitivePass.aborted.length, 1);
      assert.equal(definitivePass.indeterminate.length, 0);

      const cleanRetry = await executeIdempotentWrite({
        store,
        expectedEpoch: 1,
        precondition: unknownOutcomePre,
        executeRemote(intent) {
          const created = gh.createIssue({
            title: unknownOutcomePre.title,
            body: `<!-- idempotency-key:${intent.idempotencyKey} -->`,
          });
          return { kind: "create_issue" as const, issueNumber: created.number };
        },
      });
      assert.equal(cleanRetry.outcome, "executed");
      assert.equal(cleanRetry.remoteRef.issueNumber, 2);
    } finally {
      temp.cleanup();
    }
  });

  it("rejects malformed journal files and mismatched remoteRef kinds cleanly", async () => {
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-intent-invalid",
        stateRoot: temp.dir,
      });
      const store = createCheckpointStore({
        paths,
        now: () => "2026-12-04T13:40:00Z",
      });
      initCheckpoint(store, { holderId: "coord-primary" });

      writeFileSync(paths.intentsFile, "{corrupt-json", "utf8");
      assert.throws(
        () => loadIntentJournal(store),
        (err: unknown) => err instanceof IntentValidationError,
      );

      // OS I/O errors (EISDIR, EACCES) must NOT be masked as invalid JSON IntentValidationError
      rmSync(paths.intentsFile);
      mkdirSync(paths.intentsFile, { recursive: true });
      assert.throws(
        () => loadIntentJournal(store),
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
          () => loadIntentJournal(store),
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
        writeJsonAtomic(paths.intentsFile, badDoc);
        assert.throws(
          () => loadIntentJournal(store),
          (err: unknown) => err instanceof IntentValidationError,
        );
      }

      // Clean journal, then return wrong remoteRef.kind from executeRemote
      rmSync(paths.intentsFile);
      const issuePre: CreateIssuePrecondition = {
        kind: "create_issue",
        specId: "spec-1",
        ticketKey: "T-bad",
        title: "Bad Ref",
      };
      await assert.rejects(
        () =>
          executeIdempotentWrite<RemoteArtifactRef>({
            store,
            expectedEpoch: 1,
            precondition: issuePre,
            executeRemote() {
              return {
                kind: "create_pr",
                prNumber: 7,
                headSha: "sha-7",
              };
            },
          }),
        (err: unknown) => err instanceof IntentValidationError,
      );

      // Reconciler returning wrong remoteRef.kind is also rejected
      await assert.rejects(
        () =>
          reconcilePendingIntents({
            store,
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

      // Mismatched remoteRef.kind is rejected for create_pr and merge_pr as well
      const prPreBad: CreatePrPrecondition = {
        kind: "create_pr",
        ticketId: "T-bad-pr",
        headBranch: "ticket/bad-pr",
        headSha: "sha-bad-pr",
        baseBranch: "main",
      };
      await assert.rejects(
        () =>
          executeIdempotentWrite<RemoteArtifactRef>({
            store,
            expectedEpoch: 1,
            precondition: prPreBad,
            executeRemote() {
              return { kind: "create_issue", issueNumber: 12 };
            },
          }),
        (err: unknown) => err instanceof IntentValidationError,
      );

      const mergePreBad: MergePrPrecondition = {
        kind: "merge_pr",
        ticketId: "T-bad-merge",
        prNumber: 8,
        matchHeadCommit: "sha-bad-merge",
        baseBranch: "main",
        expectedBaseSha: "sha-base",
      };
      await assert.rejects(
        () =>
          executeIdempotentWrite<RemoteArtifactRef>({
            store,
            expectedEpoch: 1,
            precondition: mergePreBad,
            executeRemote() {
              return { kind: "create_pr", prNumber: 8, headSha: "sha-bad-merge" };
            },
          }),
        (err: unknown) => err instanceof IntentValidationError,
      );

      // Direct resolveMatchingRef narrows each valid kind and rejects mismatches
      const matchedIssue = resolveMatchingRef(
        "create_issue",
        { kind: "create_issue", issueNumber: 42 },
        paths.intentsFile,
      );
      assert.equal(matchedIssue.issueNumber, 42);
      const matchedPr = resolveMatchingRef(
        "create_pr",
        { kind: "create_pr", prNumber: 9, headSha: "sha-9" },
        paths.intentsFile,
      );
      assert.equal(matchedPr.prNumber, 9);
      const matchedMerge = resolveMatchingRef(
        "merge_pr",
        { kind: "merge_pr", prNumber: 9, mergeCommitSha: "sha-m9", state: "MERGED" },
        paths.intentsFile,
      );
      assert.equal(matchedMerge.mergeCommitSha, "sha-m9");
      assert.throws(
        () =>
          resolveMatchingRef(
            "create_pr",
            { kind: "merge_pr", prNumber: 9, mergeCommitSha: "sha-m9", state: "MERGED" },
            paths.intentsFile,
          ),
        (err: unknown) => err instanceof IntentValidationError,
      );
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

  it("validates budget limits and start time at boundary", () => {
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

    // Boundary: startedAtMs === 0 is valid
    const zeroStart = createRunBudgetState({
      limits: defaultLimits,
      startedAtMs: 0,
    });
    assert.equal(zeroStart.startedAtMs, 0);
  });

  it("enforces Run-level wall-clock and max subagent spawn caps, transitioning to recoverable paused state", () => {
    let state = createRunBudgetState({
      limits: defaultLimits,
      startedAtMs: 1_000,
    });

    // At 59_999ms elapsed (< 60_000ms), dispatch is still allowed
    assert.deepEqual(
      canDispatchSubagent(state, { ticketId: "T-1", nowMs: 60_999 }),
      { allowed: true },
    );

    // At exactly 60_000ms elapsed, Run wall-clock limit blocks and transitions to paused
    const wallBlocked = recordSubagentSpawn(state, {
      ticketId: "T-1",
      nowMs: 61_000,
      nowIso: "2026-12-04T14:00:00Z",
    });
    assert.equal(wallBlocked.allowed, false);
    if (!wallBlocked.allowed) {
      assert.equal(wallBlocked.code, "run_wall_clock_exceeded");
      assert.equal(wallBlocked.state.runStatus, "paused");
      assert.equal(wallBlocked.state.totalSubagentSpawns, 0);
      assert.equal(wallBlocked.pauseReason.code, "run_wall_clock_exceeded");
      assert.equal(wallBlocked.pauseReason.pausedAt, "2026-12-04T14:00:00Z");
    }

    // Once paused, subsequent dispatch attempts stay deterministically blocked and preserve original pauseReason
    const alreadyPaused = recordSubagentSpawn(wallBlocked.state, {
      ticketId: "T-2",
      nowMs: 62_000,
    });
    assert.equal(alreadyPaused.allowed, false);
    if (!alreadyPaused.allowed) {
      assert.equal(alreadyPaused.code, "run_paused");
      assert.equal(alreadyPaused.pauseReason.code, "run_wall_clock_exceeded");
    }

    // Run max subagent spawns (4 across tickets)
    state = createRunBudgetState({ limits: defaultLimits, startedAtMs: 1_000 });
    for (const ticketId of ["T-1", "T-1", "T-2", "T-2"]) {
      const next = recordSubagentSpawn(state, { ticketId, nowMs: 2_000 });
      assert.equal(next.allowed, true);
      state = next.state;
    }
    assert.equal(state.totalSubagentSpawns, 4);

    // 5th spawn across the run hits run_spawn_limit_exceeded even on fresh ticket T-3
    const runSpawnBlocked = recordSubagentSpawn(state, {
      ticketId: "T-3",
      nowMs: 3_000,
    });
    assert.equal(runSpawnBlocked.allowed, false);
    if (!runSpawnBlocked.allowed) {
      assert.equal(runSpawnBlocked.code, "run_spawn_limit_exceeded");
      assert.equal(runSpawnBlocked.state.runStatus, "paused");
      assert.equal(runSpawnBlocked.state.totalSubagentSpawns, 4);
      assert.equal(
        runSpawnBlocked.pauseReason.pausedAt,
        new Date(3_000).toISOString(),
      );
    }
  });

  it("enforces Ticket-level wall-clock and max subagent spawn caps independently of Run caps", () => {
    let state = createRunBudgetState({
      limits: defaultLimits,
      startedAtMs: 1_000,
    });

    // T-1 starts at t=5_000 with 1 spawn
    const first = recordSubagentSpawn(state, { ticketId: "T-1", nowMs: 5_000 });
    assert.equal(first.allowed, true);
    state = first.state;

    // T-1 at t=24_999 (19_999ms elapsed) is still allowed for spawn #2
    const second = recordSubagentSpawn(state, { ticketId: "T-1", nowMs: 24_999 });
    assert.equal(second.allowed, true);
    state = second.state;
    assert.equal(state.tickets["T-1"]?.subagentSpawns, 2);

    // T-2 is unaffected before pausing, while T-1 hits ticket_spawn_limit_exceeded
    assert.deepEqual(
      canDispatchSubagent(state, { ticketId: "T-2", nowMs: 24_999 }),
      { allowed: true },
    );
    const ticketSpawnBlocked = recordSubagentSpawn(state, {
      ticketId: "T-1",
      nowMs: 24_999,
    });
    assert.equal(ticketSpawnBlocked.allowed, false);
    if (!ticketSpawnBlocked.allowed) {
      assert.equal(ticketSpawnBlocked.code, "ticket_spawn_limit_exceeded");
      assert.equal(ticketSpawnBlocked.state.runStatus, "paused");
      assert.equal(ticketSpawnBlocked.state.tickets["T-1"]?.subagentSpawns, 2);
    }

    // Ticket wall-clock check on a ticket with remaining spawn capacity
    let wallState = createRunBudgetState({
      limits: defaultLimits,
      startedAtMs: 1_000,
    });
    const s1 = recordSubagentSpawn(wallState, { ticketId: "T-9", nowMs: 10_000 });
    assert.equal(s1.allowed, true);
    wallState = s1.state;

    // Run elapsed is 29_000 (< 60_000), but T-9 elapsed is 20_000 (=== maxTicketWallClockMs)
    const ticketWallBlocked = recordSubagentSpawn(wallState, {
      ticketId: "T-9",
      nowMs: 30_000,
    });
    assert.equal(ticketWallBlocked.allowed, false);
    if (!ticketWallBlocked.allowed) {
      assert.equal(ticketWallBlocked.code, "ticket_wall_clock_exceeded");
      assert.equal(ticketWallBlocked.state.runStatus, "paused");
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

    // Downgrade Implementer from primary to secondary -> MUST NOT reset codeFixRounds or techRetries
    state = switchModelTier(state, {
      ticketId: "T-4",
      role: "Implementer",
      toTier: "secondary",
      reason: "Primary quota exhausted after fix round 2",
      nowMs: 7_000,
      nowIso: "2026-12-04T14:10:00Z",
    });

    const t4 = state.tickets["T-4"];
    if (!t4) {
      throw new Error("expected ticket budget state for T-4");
    }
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

    // Next fix round continues from 2 -> 3 (never restarted at 1!)
    state = recordCodeFixRound(state, { ticketId: "T-4", nowMs: 8_000 });
    assert.equal(state.tickets["T-4"]?.codeFixRounds, 3);
    assert.equal(state.tickets["T-4"]?.techRetries, 3);

    // Switching on a brand-new ticket initializes counters at 0 and records default ISO timestamp
    state = switchModelTier(state, {
      ticketId: "T-5",
      role: "Reviewer",
      toTier: "secondary",
      reason: "soft_warning",
      nowMs: 9_000,
    });
    assert.equal(state.tickets["T-5"]?.activeTiers.Reviewer, "secondary");
    assert.equal(state.tickets["T-5"]?.codeFixRounds, 0);
    assert.equal(
      state.tickets["T-5"]?.tierSwitches[0]?.switchedAt,
      new Date(9_000).toISOString(),
    );

    // Subsequent tier switch records accurate fromTier ("secondary") rather than defaulting to "primary"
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

  it("atomically persists paused RunCheckpoint when budget limit is hit under Lease Epoch fence", () => {
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-budget-checkpoint",
        stateRoot: temp.dir,
      });
      const store = createCheckpointStore({
        paths,
        now: () => "2026-12-04T14:20:00Z",
      });
      const initialBudget = createRunBudgetState({
        limits: {
          maxRunWallClockMs: 60_000,
          maxRunSubagentSpawns: 3,
          maxTicketWallClockMs: 30_000,
          maxTicketSubagentSpawns: 1,
        },
        startedAtMs: 1_000,
      });

      initCheckpoint(store, {
        holderId: "coord-primary",
        budget: initialBudget,
      });

      // Spawn #1 for T-1 succeeds and persists budget counters
      const allowed = dispatchSubagentWithBudget({
        store,
        expectedEpoch: 1,
        ticketId: "T-1",
        nowMs: 2_000,
        holderId: "coord-primary",
      });
      assert.equal(allowed.allowed, true);
      assert.equal(loadCheckpoint(store).status, "running");
      assert.equal(loadCheckpoint(store).budget?.totalSubagentSpawns, 1);

      // Spawn #2 for T-1 hits ticket_spawn_limit_exceeded -> blocked AND paused persisted to disk
      const blocked = dispatchSubagentWithBudget({
        store,
        expectedEpoch: 1,
        ticketId: "T-1",
        nowMs: 3_000,
        holderId: "coord-primary",
      });
      assert.equal(blocked.allowed, false);
      if (!blocked.allowed) {
        assert.equal(blocked.code, "ticket_spawn_limit_exceeded");
      }

      const persisted = loadCheckpoint(store);
      assert.equal(persisted.status, "paused");
      assert.equal(persisted.pauseReason?.code, "ticket_spawn_limit_exceeded");
      assert.equal(persisted.pauseReason?.ticketId, "T-1");
      assert.equal(persisted.budget?.runStatus, "paused");
      assert.equal(persisted.budget?.totalSubagentSpawns, 1);

      // Stale epoch is rejected before evaluating budget
      bumpLeaseEpoch(store, {
        nextHolderId: "coord-secondary",
        tier: "secondary",
      });
      assert.throws(
        () =>
          dispatchSubagentWithBudget({
            store,
            expectedEpoch: 1,
            ticketId: "T-2",
            nowMs: 4_000,
          }),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );

      // Checkpoint without initialized budget rejects with BudgetValidationError
      withLeaseWrite(store, 2, (cp) => {
        const { budget: _removed, ...rest } = cp;
        return rest;
      });
      assert.throws(
        () =>
          dispatchSubagentWithBudget({
            store,
            expectedEpoch: 2,
            ticketId: "T-2",
            nowMs: 5_000,
          }),
        (err: unknown) => err instanceof BudgetValidationError,
      );
    } finally {
      temp.cleanup();
    }
  });

  it("refuses dispatching new subagents inside the lock when checkpoint.status is paused even if budget.runStatus is still running", () => {
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-budget-paused-checkpoint",
        stateRoot: temp.dir,
      });
      const store = createCheckpointStore({
        paths,
        now: () => "2026-12-04T14:25:00Z",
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

      initCheckpoint(store, {
        holderId: "coord-primary",
        budget: initialBudget,
      });

      // External pause (e.g., human intervention / watchdog) sets checkpoint.status = "paused" while budget.runStatus remains "running"
      bumpLeaseEpoch(store, {
        nextHolderId: "human-operator",
        tier: "primary",
        expectedCurrentEpoch: 1,
        status: "paused",
        pauseReason: {
          code: "human_intervention",
          message: "Paused by operator for review",
          pausedAt: "2026-12-04T14:25:00Z",
        },
      });

      const blockedWithReason = dispatchSubagentWithBudget({
        store,
        expectedEpoch: 2,
        ticketId: "T-1",
        nowMs: 2_000,
        holderId: "coord-primary",
      });
      assert.equal(blockedWithReason.allowed, false);
      if (!blockedWithReason.allowed) {
        assert.equal(blockedWithReason.code, "run_paused");
        assert.equal(blockedWithReason.message, "Paused by operator for review");
      }
      assert.equal(loadCheckpoint(store).budget?.totalSubagentSpawns, 0);
      assert.equal(loadCheckpoint(store).status, "paused");

      // Paused checkpoint without pauseReason also refuses dispatch with a fallback message
      withLeaseWrite(store, 2, (cp) => {
        const { pauseReason: _removed, ...rest } = cp;
        return { ...rest, status: "paused" };
      });
      const blockedWithoutReason = dispatchSubagentWithBudget({
        store,
        expectedEpoch: 2,
        ticketId: "T-1",
        nowMs: 2_500,
      });
      assert.equal(blockedWithoutReason.allowed, false);
      if (!blockedWithoutReason.allowed) {
        assert.equal(blockedWithoutReason.code, "run_paused");
        assert.match(blockedWithoutReason.message, /paused/i);
      }
      assert.equal(loadCheckpoint(store).budget?.totalSubagentSpawns, 0);

      // Resuming checkpoint back to running allows subagent dispatch again
      bumpLeaseEpoch(store, {
        nextHolderId: "coord-resumed",
        tier: "primary",
        expectedCurrentEpoch: 2,
        status: "running",
      });
      const resumed = dispatchSubagentWithBudget({
        store,
        expectedEpoch: 3,
        ticketId: "T-1",
        nowMs: 3_000,
      });
      assert.equal(resumed.allowed, true);
      assert.equal(loadCheckpoint(store).budget?.totalSubagentSpawns, 1);
    } finally {
      temp.cleanup();
    }
  });
});
