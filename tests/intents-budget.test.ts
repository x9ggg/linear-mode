import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  type CreateIssuePrecondition,
  type CreatePrPrecondition,
  type MergePrPrecondition,
  type PendingIntentRecord,
  type RemoteIntentReconciler,
} from "../src/state/intents.ts";
import { resolveRunStatePaths } from "../src/state/paths.ts";
import { createFakeGh, createFakeHerdr, type FakeGh } from "./helpers/fakes.ts";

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
              assert.ok(pr?.mergeCommitSha);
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
      assert.equal(mergeReused.remoteRef.mergeCommitSha, "merged-2-sha-t10-head");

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
              const merged = gh.viewPr(pr1.number)!;
              return {
                kind: "merge_pr" as const,
                prNumber: pr1.number,
                mergeCommitSha: merged.mergeCommitSha!,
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
    const herdr = createFakeHerdr();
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

      // Secondary also exhausts -> Watchdog bumps epoch to 3, persists paused state, notifies once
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
      herdr.notifications.show({
        title: "Linear Mode Paused",
        body: paused.pauseReason?.message ?? "",
        sound: "request",
      });

      assert.equal(loadCheckpoint(store).status, "paused");
      assert.equal(loadCheckpoint(store).leaseEpoch, 3);
      assert.equal(herdr.notifications.list().length, 1);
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
          executeIdempotentWrite({
            store,
            expectedEpoch: 1,
            precondition: issuePre,
            executeRemote() {
              return {
                kind: "create_pr",
                prNumber: 7,
                headSha: "sha-7",
              } as unknown as {
                readonly kind: "create_issue";
                readonly issueNumber: number;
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
    assert.ok(t4);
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
});
