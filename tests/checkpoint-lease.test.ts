import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { Worker } from "node:worker_threads";
import {
  bumpLeaseEpoch,
  CheckpointLockError,
  CheckpointValidationError,
  createCheckpointStore,
  initCheckpoint,
  isPlainRecord,
  loadCheckpoint,
  StaleLeaseEpochError,
  withFileLock,
  withLeaseLock,
  withLeaseWrite,
  writeJsonAtomic,
} from "../src/state/checkpoint.ts";
import {
  ensureRunStateDirs,
  resolveRunStatePaths,
  StatePathError,
} from "../src/state/paths.ts";
import { createFakeGh, createTempGitRepo } from "./helpers/fakes.ts";

function makeTempStateRoot(): { readonly dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "linear-mode-state-"));
  return {
    dir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Persistent state paths outside git worktrees", () => {
  it("resolves checkpoint, lock, intents, ledger, and evidence paths using injectable stateRoot", () => {
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run_2026-12-04.01",
        stateRoot: temp.dir,
      });

      assert.equal(paths.runId, "run_2026-12-04.01");
      assert.equal(paths.stateRoot, resolve(temp.dir));
      assert.equal(paths.runDir, join(paths.stateRoot, "runs", "run_2026-12-04.01"));
      assert.equal(paths.checkpointFile, join(paths.runDir, "checkpoint.json"));
      assert.equal(paths.lockFile, join(paths.runDir, "checkpoint.lock"));
      assert.equal(paths.intentsFile, join(paths.runDir, "pending-intents.json"));
      assert.equal(paths.ledgerDir, join(paths.runDir, "ledger"));
      assert.equal(paths.ledgerFile, join(paths.runDir, "ledger", "run-ledger.json"));
      assert.equal(paths.evidenceDir, join(paths.runDir, "evidence"));

      ensureRunStateDirs(paths);
      // Calling ensureRunStateDirs repeatedly is idempotent
      ensureRunStateDirs(paths);
      assert.equal(existsSync(paths.runDir), true);
      assert.equal(existsSync(paths.ledgerDir), true);
      assert.equal(existsSync(paths.evidenceDir), true);
    } finally {
      temp.cleanup();
    }
  });

  it("respects LINEAR_MODE_STATE_DIR env var and falls back to homeDir default", () => {
    const temp = makeTempStateRoot();
    try {
      const envDir = join(temp.dir, "env-state");
      const fromEnv = resolveRunStatePaths({
        runId: "run-env-1",
        env: { LINEAR_MODE_STATE_DIR: envDir },
        homeDir: join(temp.dir, "unused-home"),
      });
      assert.equal(fromEnv.stateRoot, resolve(envDir));

      const fakeHome = join(temp.dir, "home");
      const fromHome = resolveRunStatePaths({
        runId: "run-home-1",
        env: { LINEAR_MODE_STATE_DIR: "   " },
        homeDir: fakeHome,
      });
      assert.equal(fromHome.stateRoot, resolve(join(fakeHome, ".linear-mode", "state")));

      // Falls back to OS homedir when neither stateRoot, env var, nor homeDir is given
      const defaultHome = resolveRunStatePaths({
        runId: "run-default-home",
        env: {},
      });
      assert.equal(
        defaultHome.stateRoot,
        resolve(join(homedir(), ".linear-mode", "state")),
      );
    } finally {
      temp.cleanup();
    }
  });

  it("rejects unsafe runIds that attempt path traversal or invalid characters", () => {
    const temp = makeTempStateRoot();
    try {
      const invalidRunIds = [
        "",
        "   ",
        ".",
        "..",
        "../escape",
        "run/nested",
        "run\\nested",
        "run..double-dot",
        ".leading-dot",
        "-leading-dash",
        "run with spaces",
        "a".repeat(129),
      ];

      for (const badId of invalidRunIds) {
        assert.throws(
          () => resolveRunStatePaths({ runId: badId, stateRoot: temp.dir }),
          (err: unknown) =>
            err instanceof StatePathError && err.code === "invalid_run_id",
          `expected invalid_run_id for ${JSON.stringify(badId)}`,
        );
      }

      assert.throws(
        () => resolveRunStatePaths({ runId: "valid-run", stateRoot: "   " }),
        (err: unknown) =>
          err instanceof StatePathError && err.code === "invalid_state_root",
      );
    } finally {
      temp.cleanup();
    }
  });

  it("rejects state roots located inside a git repository, linked git worktree, or declared worktree root", () => {
    const repo = createTempGitRepo();
    const temp = makeTempStateRoot();
    try {
      const linkedWorktree = join(repo.rootDir, "wt-ticket-4");
      repo.createWorktree(linkedWorktree, "ticket/4-test");

      // Inside primary git checkout (.git directory)
      assert.throws(
        () =>
          resolveRunStatePaths({
            runId: "run-1",
            stateRoot: join(repo.workDir, ".linear-state"),
          }),
        (err: unknown) =>
          err instanceof StatePathError && err.code === "state_inside_worktree",
      );

      // Inside linked git worktree (.git file)
      assert.throws(
        () =>
          resolveRunStatePaths({
            runId: "run-1",
            stateRoot: join(linkedWorktree, "nested", "state"),
          }),
        (err: unknown) =>
          err instanceof StatePathError && err.code === "state_inside_worktree",
      );

      // Inside an explicitly supplied worktree root (even before .git exists)
      const plannedWorktree = join(temp.dir, "planned-wt");
      mkdirSync(plannedWorktree, { recursive: true });
      assert.throws(
        () =>
          resolveRunStatePaths({
            runId: "run-1",
            stateRoot: plannedWorktree,
            worktreePaths: [plannedWorktree],
          }),
        (err: unknown) =>
          err instanceof StatePathError && err.code === "state_inside_worktree",
      );

      // Sibling path with shared prefix must NOT be falsely blocked
      const siblingState = join(temp.dir, "planned-wt-state");
      const allowed = resolveRunStatePaths({
        runId: "run-1",
        stateRoot: siblingState,
        worktreePaths: [plannedWorktree],
      });
      assert.equal(allowed.stateRoot, resolve(siblingState));

      // State root outside worktrees remains valid even after worktree is removed
      repo.removeWorktree(linkedWorktree);
      assert.equal(existsSync(linkedWorktree), false);
    } finally {
      repo.cleanup();
      temp.cleanup();
    }
  });
});

describe("Atomic Run Checkpoint persistence & crash safety", () => {
  it("initializes leaseEpoch 1 outside worktrees, survives worktree deletion, and rejects duplicate init", () => {
    const repo = createTempGitRepo();
    const temp = makeTempStateRoot();
    try {
      const wtPath = join(repo.rootDir, "wt-ephemeral");
      repo.createWorktree(wtPath, "ticket/4-ephemeral");

      const paths = resolveRunStatePaths({
        runId: "run-checkpoint-01",
        stateRoot: temp.dir,
        worktreePaths: [wtPath],
      });
      let tick = 0;
      const store = createCheckpointStore({
        paths,
        now: () => `2026-12-04T12:00:0${tick++}Z`,
      });

      const created = initCheckpoint(store, {
        holderId: "coord-primary",
        paneId: "w1:p1",
        metadata: { specId: "spec-1" },
      });

      assert.equal(created.schemaVersion, 1);
      assert.equal(created.runId, "run-checkpoint-01");
      assert.equal(created.status, "running");
      assert.equal(created.leaseEpoch, 1);
      assert.equal(created.coordinator.holderId, "coord-primary");
      assert.equal(created.coordinator.tier, "primary");
      assert.equal(created.coordinator.paneId, "w1:p1");
      assert.deepEqual(created.metadata, { specId: "spec-1" });
      assert.equal(created.createdAt, "2026-12-04T12:00:00Z");

      // Removing the git worktree must not affect Run Checkpoint persistence
      repo.removeWorktree(wtPath);
      assert.equal(existsSync(wtPath), false);

      const reloaded = loadCheckpoint(store);
      assert.deepEqual(reloaded, created);

      // Re-initializing must fail so leaseEpoch can never be reset
      assert.throws(
        () => initCheckpoint(store, { holderId: "rogue-coord" }),
        (err: unknown) => err instanceof CheckpointValidationError,
      );
    } finally {
      repo.cleanup();
      temp.cleanup();
    }
  });

  it("preserves previous valid checkpoint on mid-write partial crash and pre-rename crash", () => {
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-atomic-crash",
        stateRoot: temp.dir,
      });
      const baseStore = createCheckpointStore({
        paths,
        now: () => "2026-12-04T12:10:00Z",
      });
      const initial = initCheckpoint(baseStore, {
        holderId: "coord-primary",
        metadata: { step: "v1" },
      });

      // Fault 1: Crash mid-write after writing truncated invalid JSON into temp file
      const partialCrashStore = createCheckpointStore({
        paths,
        now: () => "2026-12-04T12:11:00Z",
        atomicWriteOptions: {
          writeTempContent(fd) {
            writeSync(fd, '{"schemaVersion":1,"runId":"trunc', undefined, "utf8");
            throw new Error("SIMULATED_MID_WRITE_CRASH");
          },
        },
      });
      assert.throws(
        () =>
          withLeaseWrite(partialCrashStore, 1, (cp) => ({
            ...cp,
            metadata: { step: "v2-corrupt" },
          })),
        /SIMULATED_MID_WRITE_CRASH/,
      );

      // Previous checkpoint remains completely valid and intact
      assert.deepEqual(loadCheckpoint(baseStore), initial);
      assert.equal(existsSync(paths.lockFile), false);

      // Fault 2: Crash after temp file written & fsynced, right before atomic rename
      const preRenameCrashStore = createCheckpointStore({
        paths,
        now: () => "2026-12-04T12:12:00Z",
        atomicWriteOptions: {
          beforeRename(tempPath) {
            assert.equal(existsSync(tempPath), true);
            throw new Error("SIMULATED_PRE_RENAME_CRASH");
          },
        },
      });
      assert.throws(
        () =>
          withLeaseWrite(preRenameCrashStore, 1, (cp) => ({
            ...cp,
            metadata: { step: "v2-unrenamed" },
          })),
        /SIMULATED_PRE_RENAME_CRASH/,
      );

      assert.deepEqual(loadCheckpoint(baseStore), initial);
      const leftoverTemps = readdirSync(paths.runDir).filter((name: string) =>
        name.includes(".tmp-"),
      );
      assert.deepEqual(leftoverTemps, []);

      // Stray temp file left behind by an external SIGKILL does not break loadCheckpoint
      writeFileSync(join(paths.runDir, "checkpoint.json.tmp-99999-1"), "{broken", "utf8");
      assert.deepEqual(loadCheckpoint(baseStore), initial);
    } finally {
      temp.cleanup();
    }
  });

  it("rejects missing, corrupt, or schema-invalid checkpoint files cleanly", () => {
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-validation",
        stateRoot: temp.dir,
      });
      const store = createCheckpointStore({ paths });

      assert.throws(
        () => loadCheckpoint(store),
        (err: unknown) => err instanceof CheckpointValidationError,
      );

      mkdirSync(paths.runDir, { recursive: true });
      writeFileSync(paths.checkpointFile, "{not-valid-json", "utf8");
      assert.throws(
        () => loadCheckpoint(store),
        (err: unknown) => err instanceof CheckpointValidationError,
      );

      writeJsonAtomic(paths.checkpointFile, ["not-an-object"]);
      assert.throws(
        () => loadCheckpoint(store),
        (err: unknown) => err instanceof CheckpointValidationError,
      );

      writeJsonAtomic(paths.checkpointFile, {
        schemaVersion: 2,
        runId: "run-validation",
      });
      assert.throws(
        () => loadCheckpoint(store),
        (err: unknown) => err instanceof CheckpointValidationError,
      );

      const validBase = {
        schemaVersion: 1,
        runId: "run-validation",
        status: "running",
        leaseEpoch: 1,
        coordinator: {
          holderId: "c1",
          tier: "primary",
          acquiredAt: "2026-12-04T12:00:00Z",
        },
        metadata: {},
        createdAt: "2026-12-04T12:00:00Z",
        updatedAt: "2026-12-04T12:00:00Z",
      };

      const validTierSwitch = {
        role: "Implementer",
        fromTier: "primary",
        toTier: "secondary",
        reason: "quota_exhausted",
        switchedAt: "2026-12-04T12:02:00Z",
        codeFixRoundsAtSwitch: 1,
        techRetriesAtSwitch: 0,
      };
      const validTicketBudget = {
        ticketId: "T-1",
        startedAtMs: 1_000,
        subagentSpawns: 2,
        techRetries: 1,
        codeFixRounds: 0,
        activeTiers: { Implementer: "secondary" },
        tierSwitches: [validTierSwitch],
      };
      const validPauseReason = {
        code: "run_spawn_limit_exceeded",
        message: "Spawn cap hit",
        ticketId: "T-1",
        pausedAt: "2026-12-04T12:03:00Z",
      };
      const validRunningBudget = {
        limits: {
          maxRunWallClockMs: 60_000,
          maxRunSubagentSpawns: 10,
          maxTicketWallClockMs: 30_000,
          maxTicketSubagentSpawns: 4,
        },
        startedAtMs: 0,
        totalSubagentSpawns: 2,
        runStatus: "running",
        tickets: { "T-1": validTicketBudget },
      };

      // Valid optional pauseReason and running/paused budget documents load cleanly
      writeJsonAtomic(paths.checkpointFile, {
        ...validBase,
        pauseReason: validPauseReason,
        budget: validRunningBudget,
      });
      assert.equal(loadCheckpoint(store).budget?.tickets["T-1"]?.subagentSpawns, 2);

      writeJsonAtomic(paths.checkpointFile, {
        ...validBase,
        status: "paused",
        pauseReason: { code: "human_pause", message: "Paused", pausedAt: "2026-12-04T12:04:00Z" },
        budget: { ...validRunningBudget, runStatus: "paused", pauseReason: validPauseReason },
      });
      assert.equal(loadCheckpoint(store).budget?.runStatus, "paused");

      const invalidVariants = [
        { ...validBase, runId: "wrong-run-id" },
        { ...validBase, status: "bogus" },
        { ...validBase, leaseEpoch: 0 },
        { ...validBase, coordinator: "not-an-object" },
        { ...validBase, coordinator: { ...validBase.coordinator, tier: "tertiary" } },
        { ...validBase, coordinator: { ...validBase.coordinator, paneId: "" } },
        { ...validBase, metadata: [] },
        { ...validBase, createdAt: "" },
        { ...validBase, updatedAt: "" },
        // Corrupt pauseReason variants
        { ...validBase, pauseReason: "not-an-object" },
        { ...validBase, pauseReason: { ...validPauseReason, code: "" } },
        { ...validBase, pauseReason: { ...validPauseReason, message: " " } },
        { ...validBase, pauseReason: { ...validPauseReason, pausedAt: "" } },
        { ...validBase, pauseReason: { ...validPauseReason, ticketId: "" } },
        // Corrupt budget variants
        { ...validBase, budget: "not-an-object" },
        { ...validBase, budget: { ...validRunningBudget, limits: null } },
        { ...validBase, budget: { ...validRunningBudget, limits: { ...validRunningBudget.limits, maxRunWallClockMs: 0 } } },
        { ...validBase, budget: { ...validRunningBudget, limits: { ...validRunningBudget.limits, maxRunSubagentSpawns: -1 } } },
        { ...validBase, budget: { ...validRunningBudget, limits: { ...validRunningBudget.limits, maxTicketWallClockMs: 1.5 } } },
        { ...validBase, budget: { ...validRunningBudget, limits: { ...validRunningBudget.limits, maxTicketSubagentSpawns: "4" } } },
        { ...validBase, budget: { ...validRunningBudget, startedAtMs: -1 } },
        { ...validBase, budget: { ...validRunningBudget, startedAtMs: "0" } },
        { ...validBase, budget: { ...validRunningBudget, totalSubagentSpawns: -1 } },
        { ...validBase, budget: { ...validRunningBudget, runStatus: "unknown" } },
        { ...validBase, budget: { ...validRunningBudget, runStatus: "paused" } },
        { ...validBase, budget: { ...validRunningBudget, runStatus: "paused", pauseReason: { ...validPauseReason, code: "" } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: [] } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": null } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, ticketId: "T-OTHER" } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, startedAtMs: -5 } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, subagentSpawns: -1 } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, techRetries: 1.2 } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, codeFixRounds: -1 } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, activeTiers: [] } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, activeTiers: { UnknownRole: "primary" } } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, activeTiers: { Implementer: "tertiary" } } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: "bad" } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [null] } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, role: "Bogus" }] } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, fromTier: "tertiary" }] } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, toTier: "tertiary" }] } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, reason: "" }] } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, switchedAt: "" }] } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, codeFixRoundsAtSwitch: -1 }] } } } },
        { ...validBase, budget: { ...validRunningBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, techRetriesAtSwitch: -1 }] } } } },
      ];

      for (const variant of invalidVariants) {
        writeJsonAtomic(paths.checkpointFile, variant);
        assert.throws(
          () => loadCheckpoint(store),
          (err: unknown) => err instanceof CheckpointValidationError,
        );
      }

      // Default clock in createCheckpointStore generates valid ISO timestamps
      rmSync(paths.checkpointFile);
      const createdWithDefaultClock = initCheckpoint(store, { holderId: "c-default" });
      assert.equal(Number.isNaN(Date.parse(createdWithDefaultClock.createdAt)), false);

      // OS I/O errors (EISDIR, EACCES) must NOT be masked as corrupt JSON CheckpointValidationError
      rmSync(paths.checkpointFile);
      mkdirSync(paths.checkpointFile, { recursive: true });
      assert.throws(
        () => loadCheckpoint(store),
        (err: unknown) =>
          !(err instanceof CheckpointValidationError) &&
          isPlainRecord(err) &&
          err.code === "EISDIR",
      );
      rmSync(paths.checkpointFile, { recursive: true, force: true });

      writeFileSync(paths.checkpointFile, JSON.stringify(validBase), "utf8");
      chmodSync(paths.checkpointFile, 0o000);
      try {
        assert.throws(
          () => loadCheckpoint(store),
          (err: unknown) =>
            !(err instanceof CheckpointValidationError) &&
            isPlainRecord(err) &&
            err.code === "EACCES",
        );
      } finally {
        chmodSync(paths.checkpointFile, 0o600);
      }
    } finally {
      temp.cleanup();
    }
  });
});

describe("O_EXCL file lock and monotonic Lease Epoch single-writer fence", () => {
  it("creates O_EXCL lockfile with owner/epoch metadata, rejects overlapping lock, and releases on exit", () => {
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-lock-01",
        stateRoot: temp.dir,
      });
      const lockMeta = {
        holderId: "coord-primary",
        expectedEpoch: 1,
        pid: process.pid,
        acquiredAt: "2026-12-04T12:20:00Z",
      };

      const result = withFileLock(paths.lockFile, lockMeta, () => {
        const raw: unknown = JSON.parse(readFileSync(paths.lockFile, "utf8"));
        if (!isPlainRecord(raw)) {
          throw new Error("expected plain record lock metadata");
        }
        assert.equal(raw.holderId, "coord-primary");
        assert.equal(raw.expectedEpoch, 1);
        assert.equal(raw.pid, process.pid);
        assert.equal(raw.hostname, hostname());

        // Concurrent lock attempt while held must fail deterministically
        assert.throws(
          () =>
            withFileLock(
              paths.lockFile,
              { ...lockMeta, holderId: "coord-competing" },
              () => "should-not-run",
            ),
          (err: unknown) =>
            err instanceof CheckpointLockError &&
            err.existingHolder?.holderId === "coord-primary" &&
            err.existingHolder?.expectedEpoch === 1,
        );
        return "locked-ok";
      });

      assert.equal(result, "locked-ok");
      assert.equal(existsSync(paths.lockFile), false);

      // Lockfile with expectedEpoch: null (e.g. init/unconditional bump) is parsed as valid holder
      writeFileSync(
        paths.lockFile,
        JSON.stringify({
          holderId: "watchdog-init",
          expectedEpoch: null,
          pid: 42,
          acquiredAt: "2026-12-04T12:21:00Z",
        }),
        "utf8",
      );
      assert.throws(
        () => withFileLock(paths.lockFile, lockMeta, () => "nope"),
        (err: unknown) =>
          err instanceof CheckpointLockError &&
          err.existingHolder?.holderId === "watchdog-init" &&
          err.existingHolder?.expectedEpoch === null,
      );

      // Corrupt, empty, or schema-invalid lockfiles still block acquisition safely
      const invalidLockPayloads = [
        "",
        "null",
        JSON.stringify({ holderId: 123, expectedEpoch: 1, pid: 1, acquiredAt: "2026-12-04T00:00:00Z" }),
        JSON.stringify({ holderId: "c1", expectedEpoch: 0, pid: 1, acquiredAt: "2026-12-04T00:00:00Z" }),
        JSON.stringify({ holderId: "c1", expectedEpoch: 1, pid: "bad", acquiredAt: "2026-12-04T00:00:00Z" }),
        JSON.stringify({ holderId: "c1", expectedEpoch: 1, pid: 1, acquiredAt: "" }),
      ];
      for (const payload of invalidLockPayloads) {
        writeFileSync(paths.lockFile, payload, "utf8");
        assert.throws(
          () => withFileLock(paths.lockFile, lockMeta, () => "nope"),
          (err: unknown) =>
            err instanceof CheckpointLockError && err.existingHolder === undefined,
        );
      }
      rmSync(paths.lockFile);

      // Non-EEXIST filesystem error (e.g. EACCES on read-only dir) propagates cleanly
      const readOnlyDir = join(temp.dir, "ro-lock-dir");
      mkdirSync(readOnlyDir, { recursive: true });
      chmodSync(readOnlyDir, 0o500);
      try {
        assert.throws(
          () => withFileLock(join(readOnlyDir, "checkpoint.lock"), lockMeta, () => "nope"),
          (err: unknown) => !(err instanceof CheckpointLockError),
        );
      } finally {
        chmodSync(readOnlyDir, 0o700);
      }
    } finally {
      temp.cleanup();
    }
  });

  it("unlinks lockfile when write/fsync fails after O_EXCL creation and safely reclaims only provably stale locks", () => {
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-lock-recovery",
        stateRoot: temp.dir,
      });
      const localHost = hostname();
      const lockMeta = {
        holderId: "coord-recovery",
        expectedEpoch: 1,
        pid: process.pid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:22:00Z",
      };

      // Failure during write/fsync after O_EXCL creation must unlink the lockfile so it cannot leak
      assert.throws(
        () =>
          withFileLock(
            paths.lockFile,
            lockMeta,
            () => "should-not-run",
            {
              writeLockContent() {
                assert.equal(existsSync(paths.lockFile), true);
                throw new Error("SIMULATED_LOCK_WRITE_FAILURE");
              },
            },
          ),
        /SIMULATED_LOCK_WRITE_FAILURE/,
      );
      assert.equal(existsSync(paths.lockFile), false);

      // Spawn and wait for a real short-lived process to obtain a provably dead local PID
      const exitedChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      const deadPid = exitedChild.pid;
      assert.equal(typeof deadPid, "number");
      assert.ok(deadPid !== undefined && deadPid > 0);
      assert.throws(
        () => process.kill(deadPid, 0),
        (err: unknown) => isPlainRecord(err) && err.code === "ESRCH",
      );

      // 1. Stale lock held by dead local PID on same host is safely reclaimed
      mkdirSync(paths.runDir, { recursive: true });
      writeFileSync(
        paths.lockFile,
        JSON.stringify({
          holderId: "crashed-coord",
          expectedEpoch: 1,
          pid: deadPid,
          hostname: localHost,
          acquiredAt: "2026-12-04T12:20:00Z",
        }),
        "utf8",
      );
      const reclaimed = withFileLock(paths.lockFile, lockMeta, () => {
        const raw: unknown = JSON.parse(readFileSync(paths.lockFile, "utf8"));
        if (!isPlainRecord(raw)) {
          throw new Error("expected plain record after reclaim");
        }
        assert.equal(raw.holderId, "coord-recovery");
        assert.equal(raw.pid, process.pid);
        return "reclaimed-ok";
      });
      assert.equal(reclaimed, "reclaimed-ok");
      assert.equal(existsSync(paths.lockFile), false);

      // 2. Lock held by a LIVE local PID is NEVER stolen
      writeFileSync(
        paths.lockFile,
        JSON.stringify({
          holderId: "live-coord",
          expectedEpoch: 1,
          pid: process.pid,
          hostname: localHost,
          acquiredAt: "2026-12-04T12:21:00Z",
        }),
        "utf8",
      );
      assert.throws(
        () => withFileLock(paths.lockFile, lockMeta, () => "nope"),
        (err: unknown) =>
          err instanceof CheckpointLockError &&
          err.existingHolder?.holderId === "live-coord",
      );

      // 3. Foreign-host lock with locally dead PID is NEVER stolen
      writeFileSync(
        paths.lockFile,
        JSON.stringify({
          holderId: "foreign-coord",
          expectedEpoch: 1,
          pid: deadPid,
          hostname: "other-machine.invalid",
          acquiredAt: "2026-12-04T12:21:00Z",
        }),
        "utf8",
      );
      assert.throws(
        () => withFileLock(paths.lockFile, lockMeta, () => "nope"),
        (err: unknown) =>
          err instanceof CheckpointLockError &&
          err.existingHolder?.holderId === "foreign-coord",
      );

      // 4. Non-positive PID (0 or -1) on local host is NEVER stolen or signalled
      for (const unsafePid of [0, -1]) {
        writeFileSync(
          paths.lockFile,
          JSON.stringify({
            holderId: "unsafe-pid-coord",
            expectedEpoch: 1,
            pid: unsafePid,
            hostname: localHost,
            acquiredAt: "2026-12-04T12:21:00Z",
          }),
          "utf8",
        );
        assert.throws(
          () => withFileLock(paths.lockFile, lockMeta, () => "nope"),
          (err: unknown) =>
            err instanceof CheckpointLockError &&
            err.existingHolder?.holderId === "unsafe-pid-coord",
        );
      }

      // 5. Invalid optional lock metadata fields (empty hostname, non-boolean stale) still block safely
      for (const badPayload of [
        JSON.stringify({
          holderId: "bad-host",
          expectedEpoch: 1,
          pid: deadPid,
          hostname: "",
          acquiredAt: "2026-12-04T12:21:00Z",
        }),
        JSON.stringify({
          holderId: "bad-stale",
          expectedEpoch: 1,
          pid: deadPid,
          hostname: localHost,
          stale: "true",
          acquiredAt: "2026-12-04T12:21:00Z",
        }),
      ]) {
        writeFileSync(paths.lockFile, badPayload, "utf8");
        assert.throws(
          () => withFileLock(paths.lockFile, lockMeta, () => "nope"),
          (err: unknown) =>
            err instanceof CheckpointLockError && err.existingHolder === undefined,
        );
      }

      // 6. Foreign-host lock explicitly marked stale: true IS reclaimed safely
      writeFileSync(
        paths.lockFile,
        JSON.stringify({
          holderId: "foreign-explicit-stale",
          expectedEpoch: 1,
          pid: deadPid,
          hostname: "other-machine.invalid",
          stale: true,
          acquiredAt: "2026-12-04T12:21:00Z",
        }),
        "utf8",
      );
      const explicitReclaim = withFileLock(paths.lockFile, lockMeta, () => "explicit-stale-ok");
      assert.equal(explicitReclaim, "explicit-stale-ok");
      assert.equal(existsSync(paths.lockFile), false);
    } finally {
      temp.cleanup();
    }
  });

  it("prevents concurrent stale-lock reclaim TOCTOU races from unlinking a winner's live lock", async () => {
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-lock-reclaim-race",
        stateRoot: temp.dir,
      });
      mkdirSync(paths.runDir, { recursive: true });
      const localHost = hostname();
      const exitedChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      const deadPid = exitedChild.pid;
      assert.ok(deadPid !== undefined && deadPid > 0);

      const staleLockPayload = {
        holderId: "crashed-coord",
        expectedEpoch: 1,
        pid: deadPid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:20:00Z",
      };
      writeFileSync(paths.lockFile, JSON.stringify(staleLockPayload), "utf8");
      const staleIno = statSync(paths.lockFile).ino;

      const sharedBuffer = new SharedArrayBuffer(16);
      const signal = new Int32Array(sharedBuffer);
      const checkpointModuleUrl = new URL("../src/state/checkpoint.ts", import.meta.url).href;
      const winnerMeta = {
        holderId: "reclaimer-B",
        expectedEpoch: 2,
        pid: process.pid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:25:00Z",
      };
      const loserMeta = {
        holderId: "reclaimer-C",
        expectedEpoch: 2,
        pid: process.pid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:25:01Z",
      };

      const workerCode = [
        'import { parentPort, workerData } from "node:worker_threads";',
        "const signal = new Int32Array(workerData.sharedBuffer);",
        "const mod = await import(workerData.checkpointModuleUrl);",
        "Atomics.wait(signal, 0, 0, 5000);",
        "try {",
        "  const value = mod.withFileLock(workerData.lockFile, workerData.metadata, () => {",
        "    Atomics.store(signal, 0, 2);",
        "    Atomics.notify(signal, 0);",
        "    Atomics.wait(signal, 0, 2, 5000);",
        '    return "winner-B";',
        "  });",
        "  parentPort?.postMessage({ ok: true, value });",
        "} catch (error) {",
        "  Atomics.store(signal, 0, -1);",
        "  Atomics.notify(signal, 0);",
        "  parentPort?.postMessage({ ok: false, message: String(error) });",
        "}",
      ].join("\n");

      const worker = new Worker(workerCode, {
        eval: true,
        workerData: {
          sharedBuffer,
          checkpointModuleUrl,
          lockFile: paths.lockFile,
          metadata: winnerMeta,
        },
      });
      const workerResultPromise = new Promise<{
        readonly ok: boolean;
        readonly value?: string;
        readonly message?: string;
      }>((resolvePromise, rejectPromise) => {
        worker.once("message", (msg: { ok: boolean; value?: string; message?: string }) =>
          resolvePromise(msg),
        );
        worker.once("error", rejectPromise);
      });

      let winnerIno: number | undefined;
      let loserEntered = false;
      try {
        assert.throws(
          () =>
            withFileLock(
              paths.lockFile,
              loserMeta,
              () => {
                loserEntered = true;
                return "loser-C";
              },
              {
                beforeStaleReclaim() {
                  Atomics.store(signal, 0, 1);
                  Atomics.notify(signal, 0);
                  const waitResult = Atomics.wait(signal, 0, 1, 5000);
                  assert.notEqual(waitResult, "timed-out");
                  assert.equal(Atomics.load(signal, 0), 2);
                  winnerIno = statSync(paths.lockFile).ino;
                  assert.notEqual(winnerIno, staleIno);
                },
              },
            ),
          (err: unknown) =>
            err instanceof CheckpointLockError &&
            err.existingHolder?.holderId === "reclaimer-B",
        );

        assert.equal(loserEntered, false);
        assert.equal(existsSync(paths.lockFile), true);
        assert.equal(statSync(paths.lockFile).ino, winnerIno);
        const liveRaw: unknown = JSON.parse(readFileSync(paths.lockFile, "utf8"));
        assert.equal(isPlainRecord(liveRaw) && liveRaw.holderId, "reclaimer-B");
        assert.equal(existsSync(`${paths.lockFile}.reclaim`), false);
      } finally {
        Atomics.store(signal, 0, 3);
        Atomics.notify(signal, 0);
      }

      const workerResult = await workerResultPromise;
      await worker.terminate();
      assert.deepEqual(workerResult, { ok: true, value: "winner-B" });
      assert.equal(existsSync(paths.lockFile), false);
      assert.equal(existsSync(`${paths.lockFile}.reclaim`), false);
    } finally {
      temp.cleanup();
    }
  });

  it("fails closed on reclaim contention, vanished or replaced stale locks, and cleans up reclaim artifacts on errors", () => {
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-lock-reclaim-edges",
        stateRoot: temp.dir,
      });
      mkdirSync(paths.runDir, { recursive: true });
      const localHost = hostname();
      const exitedChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      const deadPid = exitedChild.pid;
      assert.ok(deadPid !== undefined && deadPid > 0);

      const staleMeta = {
        holderId: "crashed-coord",
        expectedEpoch: 1,
        pid: deadPid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:20:00Z",
      };
      const writerB = {
        holderId: "writer-B",
        expectedEpoch: 2,
        pid: process.pid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:26:00Z",
      };
      const writerC = {
        holderId: "writer-C",
        expectedEpoch: 2,
        pid: process.pid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:26:01Z",
      };
      const reclaimFile = `${paths.lockFile}.reclaim`;

      // 1. Concurrent reclaimer hitting EEXIST on .reclaim fails closed while winner completes
      writeFileSync(paths.lockFile, JSON.stringify(staleMeta), "utf8");
      let contenderEntered = false;
      const winnerOutcome = withFileLock(
        paths.lockFile,
        writerB,
        () => {
          assert.equal(existsSync(reclaimFile), false);
          return "winner-B-completed";
        },
        {
          onReclaimLockAcquired(activeReclaimFile) {
            assert.equal(activeReclaimFile, reclaimFile);
            assert.equal(existsSync(reclaimFile), true);
            assert.throws(
              () =>
                withFileLock(paths.lockFile, writerC, () => {
                  contenderEntered = true;
                  return "should-not-run";
                }),
              (err: unknown) =>
                err instanceof CheckpointLockError &&
                err.existingHolder?.holderId === "crashed-coord",
            );
            assert.equal(existsSync(reclaimFile), true);
          },
        },
      );
      assert.equal(winnerOutcome, "winner-B-completed");
      assert.equal(contenderEntered, false);
      assert.equal(existsSync(paths.lockFile), false);
      assert.equal(existsSync(reclaimFile), false);

      // 2. Concurrent .reclaim EEXIST when lockFile is momentarily absent falls back to stale holder
      writeFileSync(paths.lockFile, JSON.stringify(staleMeta), "utf8");
      assert.throws(
        () =>
          withFileLock(paths.lockFile, writerC, () => "nope", {
            beforeStaleReclaim() {
              writeFileSync(reclaimFile, "", "utf8");
              rmSync(paths.lockFile);
            },
          }),
        (err: unknown) =>
          err instanceof CheckpointLockError &&
          err.existingHolder?.holderId === "crashed-coord",
      );
      assert.equal(existsSync(reclaimFile), true);
      rmSync(reclaimFile);

      // 3. Stale lock disappeared before .reclaim verification -> fail closed without creating lock
      writeFileSync(paths.lockFile, JSON.stringify(staleMeta), "utf8");
      assert.throws(
        () =>
          withFileLock(paths.lockFile, writerC, () => "nope", {
            beforeStaleReclaim() {
              assert.equal(
                withFileLock(paths.lockFile, writerB, () => "b-ran-and-released"),
                "b-ran-and-released",
              );
              assert.equal(existsSync(paths.lockFile), false);
            },
          }),
        (err: unknown) =>
          err instanceof CheckpointLockError && err.existingHolder === undefined,
      );
      assert.equal(existsSync(paths.lockFile), false);
      assert.equal(existsSync(reclaimFile), false);

      // 4a. Stale lock overwritten in-place (same inode, different holder) -> refuse to unlink
      writeFileSync(paths.lockFile, JSON.stringify(staleMeta), "utf8");
      assert.throws(
        () =>
          withFileLock(paths.lockFile, writerC, () => "nope", {
            beforeStaleReclaim() {
              writeFileSync(
                paths.lockFile,
                JSON.stringify({ ...staleMeta, holderId: "other-crashed-coord" }),
                "utf8",
              );
            },
          }),
        (err: unknown) =>
          err instanceof CheckpointLockError &&
          err.existingHolder?.holderId === "other-crashed-coord",
      );
      assert.equal(existsSync(paths.lockFile), true);
      assert.equal(existsSync(reclaimFile), false);
      rmSync(paths.lockFile);

      // 4b. Stale lock atomically replaced with a new inode carrying identical stale metadata -> refuse to unlink
      writeFileSync(paths.lockFile, JSON.stringify(staleMeta), "utf8");
      assert.throws(
        () =>
          withFileLock(paths.lockFile, writerC, () => "nope", {
            beforeStaleReclaim() {
              const replacementPath = `${paths.lockFile}.replacement`;
              writeFileSync(replacementPath, JSON.stringify(staleMeta), "utf8");
              renameSync(replacementPath, paths.lockFile);
            },
          }),
        (err: unknown) =>
          err instanceof CheckpointLockError &&
          err.existingHolder?.holderId === "crashed-coord",
      );
      assert.equal(existsSync(paths.lockFile), true);
      assert.equal(existsSync(reclaimFile), false);
      rmSync(paths.lockFile);

      // 5. Stale lock replaced with empty/corrupt file -> refuse to unlink and fail closed
      writeFileSync(paths.lockFile, JSON.stringify(staleMeta), "utf8");
      assert.throws(
        () =>
          withFileLock(paths.lockFile, writerC, () => "nope", {
            beforeStaleReclaim() {
              writeFileSync(paths.lockFile, "", "utf8");
            },
          }),
        (err: unknown) =>
          err instanceof CheckpointLockError && err.existingHolder === undefined,
      );
      assert.equal(existsSync(paths.lockFile), true);
      assert.equal(existsSync(reclaimFile), false);
      rmSync(paths.lockFile);

      // 6. Write failure during stale-lock reclaim cleans up BOTH lockFile and .reclaim
      writeFileSync(paths.lockFile, JSON.stringify(staleMeta), "utf8");
      assert.throws(
        () =>
          withFileLock(paths.lockFile, writerB, () => "nope", {
            writeLockContent() {
              assert.equal(existsSync(paths.lockFile), true);
              assert.equal(existsSync(reclaimFile), true);
              throw new Error("SIMULATED_RECLAIM_WRITE_FAILURE");
            },
          }),
        /SIMULATED_RECLAIM_WRITE_FAILURE/,
      );
      assert.equal(existsSync(paths.lockFile), false);
      assert.equal(existsSync(reclaimFile), false);

      // 7. Non-EEXIST OS error opening .reclaim propagates cleanly without masking as CheckpointLockError
      const roReclaimDir = join(temp.dir, "ro-reclaim-dir");
      mkdirSync(roReclaimDir, { recursive: true });
      const roLockFile = join(roReclaimDir, "checkpoint.lock");
      writeFileSync(roLockFile, JSON.stringify(staleMeta), "utf8");
      chmodSync(roReclaimDir, 0o500);
      try {
        assert.throws(
          () => withFileLock(roLockFile, writerB, () => "nope"),
          (err: unknown) => !(err instanceof CheckpointLockError),
        );
      } finally {
        chmodSync(roReclaimDir, 0o700);
      }
      assert.equal(existsSync(roLockFile), true);
    } finally {
      temp.cleanup();
    }
  });

  it("increments Lease Epoch monotonically and deterministically rejects stale Coordinator writes and merges", () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-lease-fence",
        stateRoot: temp.dir,
      });
      let minute = 0;
      const store = createCheckpointStore({
        paths,
        now: () => `2026-12-04T12:3${minute++}:00Z`,
      });

      const pr = gh.createPr({
        title: "Ticket #4 PR",
        body: "Body",
        headBranch: "ticket/4",
        headSha: "sha-ticket-4",
        baseBranch: "main",
        baseSha: "sha-main-0",
      });

      // Primary Coordinator starts at Lease Epoch 1
      const cp1 = initCheckpoint(store, {
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });
      assert.equal(cp1.leaseEpoch, 1);

      // Primary Coordinator writes validly at epoch 1
      const cp1Updated = withLeaseWrite(
        store,
        1,
        (cp) => ({
          ...cp,
          metadata: { ...cp.metadata, activeTicket: "T-4" },
        }),
        "coord-primary",
      );
      assert.equal(cp1Updated.leaseEpoch, 1);
      assert.equal(cp1Updated.metadata.activeTicket, "T-4");

      // Watchdog detects Primary hard exhaustion and bumps Lease Epoch to 2 for Secondary
      const cp2 = bumpLeaseEpoch(store, {
        nextHolderId: "coord-secondary",
        tier: "secondary",
        paneId: "w1:p2",
        expectedCurrentEpoch: 1,
      });
      assert.equal(cp2.leaseEpoch, 2);
      assert.equal(cp2.coordinator.holderId, "coord-secondary");
      assert.equal(cp2.coordinator.tier, "secondary");
      assert.equal(cp2.coordinator.paneId, "w1:p2");

      // Stale Watchdog bump expecting epoch 1 must be rejected
      assert.throws(
        () =>
          bumpLeaseEpoch(store, {
            nextHolderId: "coord-tertiary",
            tier: "secondary",
            expectedCurrentEpoch: 1,
          }),
        (err: unknown) =>
          err instanceof StaleLeaseEpochError &&
          err.expectedEpoch === 1 &&
          err.actualEpoch === 2,
      );

      // Revived stale Primary Coordinator (epoch 1) tries to mutate state -> REJECTED before mutator runs
      let staleMutatorCalled = false;
      assert.throws(
        () =>
          withLeaseWrite(
            store,
            1,
            (cp) => {
              staleMutatorCalled = true;
              return { ...cp, metadata: { ...cp.metadata, hijacked: true } };
            },
            "coord-primary",
          ),
        (err: unknown) =>
          err instanceof StaleLeaseEpochError &&
          err.expectedEpoch === 1 &&
          err.actualEpoch === 2 &&
          err.holderId === "coord-secondary",
      );
      assert.equal(staleMutatorCalled, false);

      // Revived stale Primary Coordinator (epoch 1) tries to execute PR merge -> REJECTED before merge executes
      let staleMergeCalled = false;
      assert.throws(
        () =>
          withLeaseLock(
            store,
            1,
            () => {
              staleMergeCalled = true;
              return gh.mergePr(pr.number, {
                method: "squash",
                matchHeadCommit: "sha-ticket-4",
              });
            },
            "coord-primary",
          ),
        (err: unknown) =>
          err instanceof StaleLeaseEpochError &&
          err.expectedEpoch === 1 &&
          err.actualEpoch === 2,
      );
      assert.equal(staleMergeCalled, false);
      assert.equal(gh.viewPr(pr.number)?.state, "OPEN");

      // Active Secondary Coordinator (epoch 2) succeeds at merging under lease fence
      const mergeOutcome = withLeaseLock(
        store,
        2,
        () =>
          gh.mergePr(pr.number, {
            method: "squash",
            matchHeadCommit: "sha-ticket-4",
          }),
        "coord-secondary",
      );
      assert.equal(mergeOutcome.ok, true);
      assert.equal(gh.viewPr(pr.number)?.state, "MERGED");

      // Mutator attempting to tamper with leaseEpoch, runId, or schemaVersion is rejected
      assert.throws(
        () => withLeaseWrite(store, 2, (cp) => ({ ...cp, leaseEpoch: 99 })),
        (err: unknown) => err instanceof CheckpointValidationError,
      );
      assert.throws(
        () => withLeaseWrite(store, 2, (cp) => ({ ...cp, runId: "other-run" })),
        (err: unknown) => err instanceof CheckpointValidationError,
      );
      assert.throws(
        () =>
          withLeaseWrite(store, 2, (cp) =>
            JSON.parse(JSON.stringify({ ...cp, schemaVersion: 2 })),
          ),
        (err: unknown) => err instanceof CheckpointValidationError,
      );

      // Invalid non-positive / fractional epoch is rejected at boundary
      assert.throws(
        () => withLeaseWrite(store, 0, (cp) => cp),
        (err: unknown) => err instanceof CheckpointValidationError,
      );
      assert.throws(
        () => withLeaseWrite(store, 1.5, (cp) => cp),
        (err: unknown) => err instanceof CheckpointValidationError,
      );
      assert.throws(
        () =>
          bumpLeaseEpoch(store, {
            nextHolderId: "coord-bad-epoch",
            tier: "secondary",
            expectedCurrentEpoch: 0,
          }),
        (err: unknown) => err instanceof CheckpointValidationError,
      );

      // Watchdog bumps epoch to 3 when Secondary also exhausts and pauses run cleanly
      const cp3 = bumpLeaseEpoch(store, {
        nextHolderId: "watchdog",
        tier: "secondary",
        status: "paused",
        pauseReason: {
          code: "secondary_coordinator_exhausted",
          message: "Secondary Coordinator hit hard quota exhaustion",
          pausedAt: "2026-12-04T12:35:00Z",
        },
      });
      assert.equal(cp3.leaseEpoch, 3);
      assert.equal(cp3.status, "paused");
      assert.equal(cp3.pauseReason?.code, "secondary_coordinator_exhausted");
      assert.equal(loadCheckpoint(store).leaseEpoch, 3);

      // Bumping while staying paused preserves existing pauseReason
      const cp4 = bumpLeaseEpoch(store, {
        nextHolderId: "watchdog-still-paused",
        tier: "secondary",
        expectedCurrentEpoch: 3,
      });
      assert.equal(cp4.leaseEpoch, 4);
      assert.equal(cp4.status, "paused");
      assert.equal(cp4.pauseReason?.code, "secondary_coordinator_exhausted");

      // Transitioning from paused back to running without a new pauseReason clears stale pauseReason
      const cp5 = bumpLeaseEpoch(store, {
        nextHolderId: "coord-resumed",
        tier: "primary",
        expectedCurrentEpoch: 4,
        status: "running",
      });
      assert.equal(cp5.leaseEpoch, 5);
      assert.equal(cp5.status, "running");
      assert.equal(cp5.pauseReason, undefined);
      assert.equal("pauseReason" in cp5, false);
      const reloadedResumed = loadCheckpoint(store);
      assert.equal(reloadedResumed.status, "running");
      assert.equal(reloadedResumed.pauseReason, undefined);
      assert.equal("pauseReason" in reloadedResumed, false);

      // Transitioning from paused to completed also clears stale pauseReason
      bumpLeaseEpoch(store, {
        nextHolderId: "watchdog-re-paused",
        tier: "secondary",
        expectedCurrentEpoch: 5,
        status: "paused",
        pauseReason: {
          code: "human_pause",
          message: "Human paused run",
          pausedAt: "2026-12-04T12:38:00Z",
        },
      });
      const cp7 = bumpLeaseEpoch(store, {
        nextHolderId: "coord-completed",
        tier: "primary",
        expectedCurrentEpoch: 6,
        status: "completed",
      });
      assert.equal(cp7.status, "completed");
      assert.equal(cp7.pauseReason, undefined);
      assert.equal("pauseReason" in cp7, false);
    } finally {
      temp.cleanup();
    }
  });
});
