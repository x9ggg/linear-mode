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
import { isPlainRecord } from "../src/domain/guards.ts";
import { createRunBudgetState } from "../src/state/budget.ts";
import {
  type ArtifactCodec,
  CheckpointLockError,
  CheckpointValidationError,
  openRunControlPlane,
  type PersistedHumanPauseState,
  type PosixLockRetryOptions,
  type RunCheckpoint,
  StaleLeaseEpochError,
} from "../src/state/checkpoint.ts";
import { openRunControlPlaneWithPort } from "../src/state/internal/control-plane.ts";
import {
  createFaultInjectingPersistencePort,
  createPosixStatePersistencePort,
} from "../src/state/internal/persistence.ts";
import {
  ensureRunStateDirs,
  extractTargetArtifactPathFromPrompt,
  prepareDispatchArtifactPath,
  type PrepareDispatchArtifactPathInput,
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

function createSteppingClock(prefix = "2026-12-04T12:00:"): () => string {
  let step = 0;
  return () => `${prefix}${String(step++).padStart(2, "0")}Z`;
}

function writeRawJsonFile(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function makeSampleHumanPause(
  overrides: Partial<PersistedHumanPauseState> = {},
): PersistedHumanPauseState {
  return {
    pauseId: "pause-1-1",
    pauseSeq: 1,
    reconcileSeq: 0,
    initiator: "human",
    message: "Paused for operator check",
    pausedAt: "2026-12-04T12:05:00Z",
    pausedAtEpoch: 1,
    baseline: {
      specId: "spec-1",
      specSnapshotHash: "hash-spec-v1",
      baseBranch: "main",
      baseSha: "abc1234",
      tickets: [
        {
          ticketId: "T-1",
          status: "in_progress",
          issueState: "OPEN",
          labels: ["ready"],
        },
      ],
    },
    inFlightOperations: [],
    ...overrides,
  };
}

function makeSimpleArtifactCodec(): ArtifactCodec<{ readonly version: number; readonly items: readonly string[] }> {
  return {
    parse(raw, filePath) {
      if (
        !isPlainRecord(raw) ||
        typeof raw.version !== "number" ||
        !Array.isArray(raw.items)
      ) {
        throw new CheckpointValidationError(filePath, "invalid test artifact");
      }
      return {
        version: raw.version,
        items: raw.items.map((item) => String(item)),
      };
    },
    onInvalidJson: (filePath) =>
      new CheckpointValidationError(filePath, "invalid artifact json"),
    onMissing: () => ({ version: 0, items: [] }),
  };
}

describe("Persistent state paths outside git worktrees", () => {
  it("resolves checkpoint, lock, intents, ledger, evidence, playbookRoutes, and auditDigest paths using injectable stateRoot", () => {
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
      assert.equal(
        paths.dispatchEvidenceDir,
        join(paths.evidenceDir, "dispatch"),
      );
      assert.equal(
        paths.playbookRoutesFile,
        join(paths.runDir, "playbook-routes.json"),
      );
      assert.equal(
        paths.auditDigestFile,
        join(paths.runDir, "audit-digest.json"),
      );

      ensureRunStateDirs(paths);
      ensureRunStateDirs(paths);
      assert.equal(existsSync(paths.runDir), true);
      assert.equal(existsSync(paths.ledgerDir), true);
      assert.equal(existsSync(paths.evidenceDir), true);
      assert.equal(existsSync(paths.dispatchEvidenceDir), true);

      const plane = openRunControlPlane({
        runId: "run_2026-12-04.01",
        stateRoot: temp.dir,
      });
      assert.deepEqual(plane.inspect.paths, paths);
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
      assert.equal(
        fromHome.stateRoot,
        resolve(join(fakeHome, ".linear-mode", "state")),
      );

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

  it("rejects state roots inside git repositories/worktrees and reports worktreeSafety on inspect", () => {
    const repo = createTempGitRepo();
    const temp = makeTempStateRoot();
    try {
      const linkedWorktree = join(repo.rootDir, "wt-ticket-4");
      repo.createWorktree(linkedWorktree, "ticket/4-test");

      assert.throws(
        () =>
          openRunControlPlane({
            runId: "run-1",
            stateRoot: join(repo.workDir, ".linear-state"),
          }),
        (err: unknown) =>
          err instanceof StatePathError && err.code === "state_inside_worktree",
      );

      assert.throws(
        () =>
          resolveRunStatePaths({
            runId: "run-1",
            stateRoot: join(linkedWorktree, "nested", "state"),
          }),
        (err: unknown) =>
          err instanceof StatePathError && err.code === "state_inside_worktree",
      );

      const plannedWorktree = join(temp.dir, "planned-wt");
      mkdirSync(plannedWorktree, { recursive: true });
      assert.throws(
        () =>
          openRunControlPlane({
            runId: "run-1",
            stateRoot: plannedWorktree,
            worktreePaths: [plannedWorktree],
          }),
        (err: unknown) =>
          err instanceof StatePathError && err.code === "state_inside_worktree",
      );

      const siblingState = join(temp.dir, "planned-wt-state");
      const plane = openRunControlPlane({
        runId: "run-1",
        stateRoot: siblingState,
        worktreePaths: [plannedWorktree],
      });
      assert.equal(plane.inspect.paths.stateRoot, resolve(siblingState));
      assert.deepEqual(plane.inspect.worktreeSafety([plannedWorktree]), {
        safe: true,
      });

      const unsafeCheck = plane.inspect.worktreeSafety([siblingState]);
      assert.equal(unsafeCheck.safe, false);
      if (!unsafeCheck.safe) {
        assert.equal(unsafeCheck.code, "state_inside_worktree");
      }

      repo.removeWorktree(linkedWorktree);
      assert.equal(existsSync(linkedWorktree), false);
    } finally {
      repo.cleanup();
      temp.cleanup();
    }
  });

  it("prepares sanitized outside-worktree dispatch artifact paths and rejects invalid parameters or worktree targets", () => {
    const repo = createTempGitRepo();
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-dispatch-artifact",
        stateRoot: temp.dir,
      });
      assert.equal(existsSync(paths.dispatchEvidenceDir), false);

      const researcherInput: PrepareDispatchArtifactPathInput = {
        ticketId: "T/12:alpha beta",
        role: "Researcher",
        seatId: "seat/primary 1",
        attempt: 1,
      };
      const firstPath = prepareDispatchArtifactPath(paths, researcherInput);
      assert.equal(existsSync(paths.dispatchEvidenceDir), true);
      assert.equal(
        firstPath,
        join(
          paths.dispatchEvidenceDir,
          "T_12_alpha_beta-researcher-seat_primary_1-a1.json",
        ),
      );

      const suffixedPath = prepareDispatchArtifactPath(paths, {
        ticketId: "ticket-9",
        role: "Verifier",
        seatId: "ver-clean",
        attempt: 2,
        suffix: "investigation / round 1",
      });
      assert.equal(
        suffixedPath,
        join(
          paths.dispatchEvidenceDir,
          "ticket-9-verifier-ver-clean-investigation_round_1-a2.json",
        ),
      );

      const blankSuffixPath = prepareDispatchArtifactPath(paths, {
        ticketId: "ticket-9",
        role: "Implementer",
        seatId: "implementer",
        attempt: 3,
        suffix: "   ",
      });
      assert.equal(
        blankSuffixPath,
        join(
          paths.dispatchEvidenceDir,
          "ticket-9-implementer-implementer-a3.json",
        ),
      );

      for (const badDir of ["", "   "]) {
        assert.throws(
          () =>
            prepareDispatchArtifactPath(
              { dispatchEvidenceDir: badDir },
              {
                ticketId: "T-1",
                role: "Implementer",
                seatId: "implementer",
                attempt: 1,
              },
            ),
          (err: unknown) =>
            err instanceof StatePathError &&
            err.code === "invalid_artifact_target",
        );
      }

      for (const badAttempt of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(
          () =>
            prepareDispatchArtifactPath(paths, {
              ticketId: "T-1",
              role: "Implementer",
              seatId: "implementer",
              attempt: badAttempt,
            }),
          (err: unknown) =>
            err instanceof StatePathError &&
            err.code === "invalid_artifact_target",
        );
      }

      for (const badField of [
        { ticketId: "", seatId: "implementer" },
        { ticketId: "   ", seatId: "implementer" },
        { ticketId: "T-1", seatId: "" },
        { ticketId: "T-1", seatId: "   " },
      ]) {
        assert.throws(
          () =>
            prepareDispatchArtifactPath(paths, {
              ticketId: badField.ticketId,
              role: "Implementer",
              seatId: badField.seatId,
              attempt: 1,
            }),
          (err: unknown) =>
            err instanceof StatePathError &&
            err.code === "invalid_artifact_target",
        );
      }

      const insideGitDir = join(repo.workDir, "illegal-dispatch-evidence");
      assert.throws(
        () =>
          prepareDispatchArtifactPath(
            { dispatchEvidenceDir: insideGitDir },
            {
              ticketId: "T-1",
              role: "Implementer",
              seatId: "implementer",
              attempt: 1,
            },
          ),
        (err: unknown) =>
          err instanceof StatePathError && err.code === "state_inside_worktree",
      );
      assert.equal(existsSync(insideGitDir), false);

      const plannedWorktree = join(temp.dir, "planned-wt");
      const insidePlannedDir = join(plannedWorktree, "dispatch-evidence");
      assert.throws(
        () =>
          prepareDispatchArtifactPath(
            { dispatchEvidenceDir: insidePlannedDir },
            {
              ticketId: "T-1",
              role: "Verifier",
              seatId: "ver-1",
              attempt: 1,
              worktreePaths: [plannedWorktree],
            },
          ),
        (err: unknown) =>
          err instanceof StatePathError && err.code === "state_inside_worktree",
      );
      assert.equal(existsSync(insidePlannedDir), false);
    } finally {
      repo.cleanup();
      temp.cleanup();
    }
  });

  it("extracts targetArtifactPath from tagged JSON prompts, bare JSON payloads, and Secondary handoff text", () => {
    const taggedSingleLine =
      '[linear-mode run=r1 ticket=T-1 attempt=1 seat=researcher]\n{"ticketId":"T-1","targetArtifactPath":" /tmp/state/evidence/dispatch/t1.json "}';
    assert.equal(
      extractTargetArtifactPathFromPrompt(taggedSingleLine),
      "/tmp/state/evidence/dispatch/t1.json",
    );

    const taggedPrettyJson = [
      "[linear-mode run=r1 ticket=T-2 attempt=1 seat=implementer]",
      JSON.stringify(
        {
          ticketId: "T-2",
          targetArtifactPath: "/tmp/state/evidence/dispatch/t2.json",
        },
        null,
        2,
      ),
    ].join("\n");
    assert.equal(
      extractTargetArtifactPathFromPrompt(taggedPrettyJson),
      "/tmp/state/evidence/dispatch/t2.json",
    );

    const barePrettyJson = JSON.stringify(
      { targetArtifactPath: "/tmp/state/evidence/dispatch/bare.json" },
      null,
      2,
    );
    assert.equal(
      extractTargetArtifactPathFromPrompt(barePrettyJson),
      "/tmp/state/evidence/dispatch/bare.json",
    );

    const secondaryHandoff = [
      "[linear-mode run=r1 ticket=T-3 attempt=2 seat=implementer]",
      "Secondary Tier Handoff Summary",
      "",
      "Target artifact path:   /tmp/state/evidence/dispatch/t3 secondary.json  \r",
      "If targetArtifactPath is writable in your sandbox, write the final structured JSON there.",
    ].join("\n");
    assert.equal(
      extractTargetArtifactPathFromPrompt(secondaryHandoff),
      "/tmp/state/evidence/dispatch/t3 secondary.json",
    );

    const negativeCases = [
      "",
      "   ",
      "[linear-mode run=r1 ticket=T-4 attempt=1 seat=rev-1]",
      '[linear-mode run=r1 ticket=T-4 attempt=1 seat=rev-1]\n{"ticketId":"T-4"}',
      '[linear-mode run=r1 ticket=T-4 attempt=1 seat=rev-1]\n{"targetArtifactPath":"   "}',
      '[linear-mode run=r1 ticket=T-4 attempt=1 seat=rev-1]\n{"targetArtifactPath":42}',
      '[linear-mode run=r1 ticket=T-4 attempt=1 seat=rev-1]\n["not","a","record"]',
      "[linear-mode run=r1 ticket=T-4 attempt=1 seat=rev-1]\n{malformed-json",
      "[linear-mode run=r1 ticket=T-4 attempt=1 seat=rev-1]\nPlain prose without artifact line",
      "Target artifact path:\nNext line must never be captured",
      "Target artifact path:   \nNext line must never be captured",
    ];
    for (const sample of negativeCases) {
      assert.equal(
        extractTargetArtifactPathFromPrompt(sample),
        undefined,
        `expected undefined for ${JSON.stringify(sample)}`,
      );
    }
  });
});

describe("Control plane checkpoint persistence, artifacts, and crash safety", () => {
  it("initializes leaseEpoch 1 outside worktrees, survives worktree deletion, and rejects duplicate init", () => {
    const repo = createTempGitRepo();
    const temp = makeTempStateRoot();
    try {
      const wtPath = join(repo.rootDir, "wt-ephemeral");
      repo.createWorktree(wtPath, "ticket/4-ephemeral");

      const plane = openRunControlPlane({
        runId: "run-checkpoint-01",
        stateRoot: temp.dir,
        worktreePaths: [wtPath],
        now: createSteppingClock(),
      });

      assert.equal(plane.inspect.checkpointIfExists(), undefined);
      assert.equal(plane.inspect.now(), "2026-12-04T12:00:00Z");

      const created = plane.lifecycle.init({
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
      assert.equal(created.createdAt, "2026-12-04T12:00:01Z");

      repo.removeWorktree(wtPath);
      assert.equal(existsSync(wtPath), false);

      assert.deepEqual(plane.inspect.checkpoint(), created);
      assert.deepEqual(plane.inspect.checkpointIfExists(), created);

      assert.throws(
        () => plane.lifecycle.init({ holderId: "rogue-coord" }),
        (err: unknown) => err instanceof CheckpointValidationError,
      );
      assert.throws(
        () => plane.lifecycle.init({ holderId: "   " }),
        (err: unknown) => err instanceof CheckpointValidationError,
      );
      assert.throws(
        () => plane.lifecycle.init({ holderId: "ok", paneId: " " }),
        (err: unknown) => err instanceof CheckpointValidationError,
      );
    } finally {
      repo.cleanup();
      temp.cleanup();
    }
  });

  it("supports ActiveLease.writeArtifact, mutateArtifact, updateCoordinatorPane, finish, and offline audit digest", () => {
    const temp = makeTempStateRoot();
    try {
      const plane = openRunControlPlane({
        runId: "run-artifacts-01",
        stateRoot: temp.dir,
        now: createSteppingClock("2026-12-04T12:05:"),
      });
      plane.lifecycle.init({
        holderId: "coord-primary",
        paneId: "w1:p1",
      });

      const codec = makeSimpleArtifactCodec();
      assert.deepEqual(plane.inspect.artifact("playbook_routes", codec), {
        version: 0,
        items: [],
      });

      const initialUpdatedAt = plane.inspect.checkpoint().updatedAt;

      // updateCoordinatorPane no-ops when paneId is unchanged, updates when changed, and validates non-empty
      const lease1 = plane.lease(1, "coord-primary");
      const unchangedPane = lease1.updateCoordinatorPane("w1:p1");
      assert.equal(unchangedPane.active, true);
      if (unchangedPane.active) {
        assert.equal(unchangedPane.checkpoint.updatedAt, initialUpdatedAt);
      }

      const updatedPane = lease1.updateCoordinatorPane("w1:p2");
      assert.equal(updatedPane.active, true);
      if (updatedPane.active) {
        assert.equal(updatedPane.checkpoint.coordinator.paneId, "w1:p2");
        assert.notEqual(updatedPane.checkpoint.updatedAt, initialUpdatedAt);
      }

      assert.throws(
        () => lease1.updateCoordinatorPane("  "),
        (err: unknown) => err instanceof CheckpointValidationError,
      );

      // Active writeArtifact and mutateArtifact succeed
      const wroteRoutes = lease1.writeArtifact("playbook_routes", {
        version: 1,
        items: ["route-a"],
      });
      assert.equal(wroteRoutes.active, true);
      if (wroteRoutes.active) {
        assert.equal(wroteRoutes.filePath, plane.inspect.paths.playbookRoutesFile);
      }
      assert.deepEqual(plane.inspect.artifact("playbook_routes", codec), {
        version: 1,
        items: ["route-a"],
      });

      const mutated = lease1.mutateArtifact(
        "playbook_routes",
        codec,
        (current) => ({
          commit: true,
          nextValue: { version: current.version + 1, items: [...current.items, "route-b"] },
          result: "updated",
        }),
      );
      assert.deepEqual(mutated, { active: true, committed: true, result: "updated" });
      assert.deepEqual(plane.inspect.artifact("playbook_routes", codec), {
        version: 2,
        items: ["route-a", "route-b"],
      });

      const readOnlyMutate = lease1.mutateArtifact(
        "playbook_routes",
        codec,
        (current) => ({
          commit: false,
          result: current.items.length,
        }),
      );
      assert.deepEqual(readOnlyMutate, { active: true, committed: false, result: 2 });

      // Stale epoch rejects writeArtifact and mutateArtifact without touching disk
      const staleLease = plane.lease(1, "stale-coord");
      plane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-secondary",
        tier: "secondary",
      });
      assert.throws(
        () =>
          staleLease.writeArtifact("playbook_routes", {
            version: 99,
            items: ["clobber"],
          }),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );
      assert.throws(
        () =>
          staleLease.mutateArtifact("playbook_routes", codec, () => ({
            commit: true,
            nextValue: { version: 99, items: ["clobber"] },
            result: "bad",
          })),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );
      assert.deepEqual(plane.inspect.artifact("playbook_routes", codec), {
        version: 2,
        items: ["route-a", "route-b"],
      });

      // Pause run -> ActiveLease methods return InactiveRunResult without overwriting artifact or updatedAt
      const pausedCp = plane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "watchdog",
        tier: "secondary",
        expectedCurrentEpoch: 2,
        status: "paused",
        pauseReason: {
          code: "human_pause",
          message: "Paused for inspection",
          pausedAt: "2026-12-04T12:05:10Z",
        },
      });
      const pausedLease = plane.lease(3, "watchdog");
      const pausedWrite = pausedLease.writeArtifact("playbook_routes", {
        version: 99,
        items: ["paused-clobber"],
      });
      assert.equal(pausedWrite.active, false);
      if (!pausedWrite.active) {
        assert.equal(pausedWrite.status, "paused");
        assert.equal(pausedWrite.code, "run_paused");
        assert.equal(pausedWrite.reason, "Paused for inspection");
        assert.equal(pausedWrite.checkpoint.updatedAt, pausedCp.updatedAt);
      }
      assert.deepEqual(plane.inspect.artifact("playbook_routes", codec), {
        version: 2,
        items: ["route-a", "route-b"],
      });

      // Resume then finish -> terminal status also returns InactiveRunResult without rewriting updatedAt
      plane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-resumed",
        tier: "primary",
        expectedCurrentEpoch: 3,
        status: "running",
      });
      const lease4 = plane.lease(4, "coord-resumed");
      const finished = lease4.finish({
        status: "completed",
        metadata: { summary: "all green" },
      });
      assert.equal(finished.active, true);
      if (finished.active) {
        assert.equal(finished.checkpoint.status, "completed");
        assert.equal(finished.checkpoint.pauseReason, undefined);
        assert.equal(finished.checkpoint.metadata.summary, "all green");
      }

      const terminalUpdatedAt = plane.inspect.checkpoint().updatedAt;
      for (const res of [
        lease4.checkActive(),
        lease4.updateCoordinatorPane("w9:p9"),
        lease4.writeArtifact("playbook_routes", { version: 100, items: [] }),
        lease4.mutateArtifact("playbook_routes", codec, () => ({
          commit: true,
          nextValue: { version: 100, items: [] },
          result: "nope",
        })),
        lease4.finish({ status: "failed" }),
      ]) {
        assert.equal(res.active, false);
        if (!res.active) {
          assert.equal(res.status, "completed");
          assert.equal(res.code, "run_not_running");
          assert.equal(res.checkpoint.updatedAt, terminalUpdatedAt);
        }
      }
      assert.equal(plane.inspect.checkpoint().updatedAt, terminalUpdatedAt);

      // Offline audit digest write works even after run is terminal
      const digestPath = plane.lifecycle.writeAuditDigestOffline({
        runId: "run-artifacts-01",
        status: "completed",
      });
      assert.equal(digestPath, plane.inspect.paths.auditDigestFile);
      assert.deepEqual(
        JSON.parse(readFileSync(digestPath, "utf8")),
        { runId: "run-artifacts-01", status: "completed" },
      );
    } finally {
      temp.cleanup();
    }
  });

  it("preserves previous valid checkpoint on mid-write partial crash and pre-rename crash via StatePersistencePort", () => {
    const temp = makeTempStateRoot();
    try {
      const basePort = createPosixStatePersistencePort();
      const basePlane = openRunControlPlaneWithPort(
        {
          runId: "run-atomic-crash",
          stateRoot: temp.dir,
          now: () => "2026-12-04T12:10:00Z",
        },
        basePort,
      );
      const initial = basePlane.lifecycle.init({
        holderId: "coord-primary",
        paneId: "w1:p1",
        metadata: { step: "v1" },
      });

      // Fault 1: Crash mid-write after writing truncated invalid JSON into temp file
      const partialCrashPort = createFaultInjectingPersistencePort(basePort, {
        onWriteTempJson({ fd }) {
          writeSync(fd, '{"schemaVersion":1,"runId":"trunc', undefined, "utf8");
          throw new Error("SIMULATED_MID_WRITE_CRASH");
        },
      });
      const partialCrashPlane = openRunControlPlaneWithPort(
        {
          runId: "run-atomic-crash",
          stateRoot: temp.dir,
          now: () => "2026-12-04T12:11:00Z",
        },
        partialCrashPort,
      );
      assert.throws(
        () => partialCrashPlane.lease(1, "coord-primary").updateCoordinatorPane("w1:p2"),
        /SIMULATED_MID_WRITE_CRASH/,
      );

      assert.deepEqual(basePlane.inspect.checkpoint(), initial);
      assert.equal(existsSync(basePlane.inspect.paths.lockFile), false);

      // Fault 2: Crash after temp file written & fsynced, right before atomic rename
      const preRenameCrashPort = createFaultInjectingPersistencePort(basePort, {
        beforeRenameJson({ tempPath }) {
          assert.equal(existsSync(tempPath), true);
          throw new Error("SIMULATED_PRE_RENAME_CRASH");
        },
      });
      const preRenamePlane = openRunControlPlaneWithPort(
        {
          runId: "run-atomic-crash",
          stateRoot: temp.dir,
          now: () => "2026-12-04T12:12:00Z",
        },
        preRenameCrashPort,
      );
      assert.throws(
        () => preRenamePlane.lease(1, "coord-primary").updateCoordinatorPane("w1:p3"),
        /SIMULATED_PRE_RENAME_CRASH/,
      );

      assert.deepEqual(basePlane.inspect.checkpoint(), initial);
      const leftoverTemps = readdirSync(basePlane.inspect.paths.runDir).filter(
        (name) => name.includes(".tmp-"),
      );
      assert.deepEqual(leftoverTemps, []);

      // Stray temp file left behind by an external SIGKILL does not break inspect.checkpoint()
      writeFileSync(
        join(basePlane.inspect.paths.runDir, "checkpoint.json.tmp-99999-1"),
        "{broken",
        "utf8",
      );
      assert.deepEqual(basePlane.inspect.checkpoint(), initial);
    } finally {
      temp.cleanup();
    }
  });

  it("rejects missing, corrupt, or schema-invalid checkpoint files cleanly", () => {
    const temp = makeTempStateRoot();
    try {
      const plane = openRunControlPlane({
        runId: "run-validation",
        stateRoot: temp.dir,
      });
      const paths = plane.inspect.paths;

      assert.throws(
        () => plane.inspect.checkpoint(),
        (err: unknown) => err instanceof CheckpointValidationError,
      );

      mkdirSync(paths.runDir, { recursive: true });
      writeFileSync(paths.checkpointFile, "{not-valid-json", "utf8");
      assert.throws(
        () => plane.inspect.checkpoint(),
        (err: unknown) => err instanceof CheckpointValidationError,
      );

      writeRawJsonFile(paths.checkpointFile, ["not-an-object"]);
      assert.throws(
        () => plane.inspect.checkpoint(),
        (err: unknown) => err instanceof CheckpointValidationError,
      );

      writeRawJsonFile(paths.checkpointFile, {
        schemaVersion: 2,
        runId: "run-validation",
      });
      assert.throws(
        () => plane.inspect.checkpoint(),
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
      const validBudget = {
        limits: {
          maxRunWallClockMs: 60_000,
          maxRunSubagentSpawns: 10,
          maxTicketWallClockMs: 30_000,
          maxTicketSubagentSpawns: 4,
        },
        startedAtMs: 0,
        totalSubagentSpawns: 2,
        tickets: { "T-1": validTicketBudget },
      };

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
        { ...validBase, pauseReason: "not-an-object" },
        { ...validBase, pauseReason: { ...validPauseReason, code: "" } },
        { ...validBase, pauseReason: { ...validPauseReason, message: " " } },
        { ...validBase, pauseReason: { ...validPauseReason, pausedAt: "" } },
        { ...validBase, pauseReason: { ...validPauseReason, ticketId: "" } },
        { ...validBase, budget: "not-an-object" },
        { ...validBase, budget: { ...validBudget, limits: null } },
        { ...validBase, budget: { ...validBudget, limits: { ...validBudget.limits, maxRunWallClockMs: 0 } } },
        { ...validBase, budget: { ...validBudget, limits: { ...validBudget.limits, maxRunSubagentSpawns: -1 } } },
        { ...validBase, budget: { ...validBudget, limits: { ...validBudget.limits, maxTicketWallClockMs: 1.5 } } },
        { ...validBase, budget: { ...validBudget, limits: { ...validBudget.limits, maxTicketSubagentSpawns: "4" } } },
        { ...validBase, budget: { ...validBudget, startedAtMs: -1 } },
        { ...validBase, budget: { ...validBudget, startedAtMs: "0" } },
        { ...validBase, budget: { ...validBudget, totalSubagentSpawns: -1 } },
        { ...validBase, budget: { ...validBudget, tickets: [] } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": null } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, ticketId: "T-OTHER" } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, startedAtMs: -5 } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, subagentSpawns: -1 } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, techRetries: 1.2 } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, codeFixRounds: -1 } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, activeTiers: [] } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, activeTiers: { UnknownRole: "primary" } } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, activeTiers: { Implementer: "tertiary" } } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: "bad" } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [null] } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, role: "Bogus" }] } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, fromTier: "tertiary" }] } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, toTier: "tertiary" }] } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, reason: "" }] } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, switchedAt: "" }] } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, codeFixRoundsAtSwitch: -1 }] } } } },
        { ...validBase, budget: { ...validBudget, tickets: { "T-1": { ...validTicketBudget, tierSwitches: [{ ...validTierSwitch, techRetriesAtSwitch: -1 }] } } } },
      ];

      for (const variant of invalidVariants) {
        writeRawJsonFile(paths.checkpointFile, variant);
        assert.throws(
          () => plane.inspect.checkpoint(),
          (err: unknown) => err instanceof CheckpointValidationError,
        );
      }

      // Default clock in openRunControlPlane generates valid ISO timestamps
      rmSync(paths.checkpointFile);
      const createdWithDefaultClock = plane.lifecycle.init({
        holderId: "c-default",
      });
      assert.equal(
        Number.isNaN(Date.parse(createdWithDefaultClock.createdAt)),
        false,
      );

      // OS I/O errors (EISDIR, EACCES) must NOT be masked as CheckpointValidationError
      rmSync(paths.checkpointFile);
      mkdirSync(paths.checkpointFile, { recursive: true });
      assert.throws(
        () => plane.inspect.checkpoint(),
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
          () => plane.inspect.checkpoint(),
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

describe("schemaVersion: 1 backward compatibility and conflict rejection", () => {
  it("normalizes legacy metadata.humanPause, metadata.watchdog*, and budget.runStatus while stripping legacy keys", () => {
    const temp = makeTempStateRoot();
    try {
      const plane = openRunControlPlane({
        runId: "run-v1-compat",
        stateRoot: temp.dir,
        now: createSteppingClock("2026-12-04T12:15:"),
      });
      mkdirSync(plane.inspect.paths.runDir, { recursive: true });

      const samplePause = makeSampleHumanPause();
      const budgetBase = createRunBudgetState({
        limits: {
          maxRunWallClockMs: 60_000,
          maxRunSubagentSpawns: 10,
          maxTicketWallClockMs: 30_000,
          maxTicketSubagentSpawns: 4,
        },
        startedAtMs: 0,
      });

      const legacyPauseRecord = {
        code: "human_intervention",
        message: "Legacy budget pause",
        pausedAt: "2026-12-04T12:05:00Z",
      };

      // 1) Legacy metadata.humanPause + metadata.watchdog* + paused budget promotion
      writeRawJsonFile(plane.inspect.paths.checkpointFile, {
        schemaVersion: 1,
        runId: "run-v1-compat",
        status: "paused",
        leaseEpoch: 2,
        coordinator: {
          holderId: "watchdog",
          tier: "secondary",
          acquiredAt: "2026-12-04T12:04:00Z",
        },
        budget: {
          ...budgetBase,
          runStatus: "paused",
          pauseReason: legacyPauseRecord,
        },
        metadata: {
          specId: "spec-1",
          humanPause: samplePause,
          watchdogNotificationSent: true,
          watchdogPauseReason: "secondary_coordinator_exhausted",
        },
        createdAt: "2026-12-04T12:00:00Z",
        updatedAt: "2026-12-04T12:05:00Z",
      });

      const normalizedPaused = plane.inspect.checkpoint();
      assert.equal(normalizedPaused.schemaVersion, 1);
      assert.deepEqual(normalizedPaused.humanPause, samplePause);
      assert.deepEqual(normalizedPaused.watchdog, {
        notificationSent: true,
        pauseReason: "secondary_coordinator_exhausted",
      });
      assert.deepEqual(normalizedPaused.pauseReason, legacyPauseRecord);
      assert.deepEqual(normalizedPaused.metadata, { specId: "spec-1" });
      assert.equal("humanPause" in normalizedPaused.metadata, false);
      assert.equal("watchdogNotificationSent" in normalizedPaused.metadata, false);
      assert.equal("watchdogPauseReason" in normalizedPaused.metadata, false);
      assert.ok(normalizedPaused.budget !== undefined);
      assert.equal("runStatus" in normalizedPaused.budget, false);
      assert.equal("pauseReason" in normalizedPaused.budget, false);

      // 2) Legacy external pause: status="paused" with budget.runStatus="running" normalizes cleanly
      writeRawJsonFile(plane.inspect.paths.checkpointFile, {
        schemaVersion: 1,
        runId: "run-v1-compat",
        status: "paused",
        leaseEpoch: 2,
        coordinator: {
          holderId: "coord-primary",
          tier: "primary",
          acquiredAt: "2026-12-04T12:00:00Z",
        },
        pauseReason: legacyPauseRecord,
        budget: {
          ...budgetBase,
          runStatus: "running",
        },
        metadata: {
          watchdogPauseReason: "secondary_coordinator_unavailable",
        },
        createdAt: "2026-12-04T12:00:00Z",
        updatedAt: "2026-12-04T12:05:00Z",
      });

      const normalizedExternalPause = plane.inspect.checkpoint();
      assert.equal(normalizedExternalPause.status, "paused");
      assert.deepEqual(normalizedExternalPause.pauseReason, legacyPauseRecord);
      assert.deepEqual(normalizedExternalPause.watchdog, {
        notificationSent: false,
        pauseReason: "secondary_coordinator_unavailable",
      });
      assert.deepEqual(normalizedExternalPause.metadata, {});
      assert.ok(normalizedExternalPause.budget !== undefined);
      assert.equal("runStatus" in normalizedExternalPause.budget, false);

      // 3) Matching top-level humanPause + metadata.humanPause with different key order is accepted and stripped
      const reorderedPause = {
        initiator: "human",
        pauseSeq: 1,
        reconcileSeq: 0,
        pauseId: "pause-1-1",
        pausedAtEpoch: 1,
        pausedAt: "2026-12-04T12:05:00Z",
        message: "Paused for operator check",
        inFlightOperations: [],
        baseline: {
          tickets: samplePause.baseline.tickets,
          baseSha: "abc1234",
          baseBranch: "main",
          specSnapshotHash: "hash-spec-v1",
          specId: "spec-1",
        },
      };
      writeRawJsonFile(plane.inspect.paths.checkpointFile, {
        schemaVersion: 1,
        runId: "run-v1-compat",
        status: "running",
        leaseEpoch: 2,
        coordinator: {
          holderId: "coord-primary",
          tier: "primary",
          acquiredAt: "2026-12-04T12:00:00Z",
        },
        humanPause: samplePause,
        budget: { ...budgetBase, runStatus: "running" },
        metadata: {
          specId: "spec-1",
          humanPause: reorderedPause,
        },
        createdAt: "2026-12-04T12:00:00Z",
        updatedAt: "2026-12-04T12:05:00Z",
      });

      const normalizedBoth = plane.inspect.checkpointIfExists();
      assert.ok(normalizedBoth !== undefined);
      assert.deepEqual(normalizedBoth.humanPause, samplePause);
      assert.deepEqual(normalizedBoth.metadata, { specId: "spec-1" });

      // Write-back through control plane persists normalized/stripped v1 checkpoint on disk
      const updated = plane.lease(2, "coord-primary").updateCoordinatorPane("w2:p1");
      assert.equal(updated.active, true);
      const rawPersisted: unknown = JSON.parse(
        readFileSync(plane.inspect.paths.checkpointFile, "utf8"),
      );
      assert.equal(isPlainRecord(rawPersisted), true);
      if (isPlainRecord(rawPersisted)) {
        assert.equal(rawPersisted.schemaVersion, 1);
        assert.equal(
          isPlainRecord(rawPersisted.metadata) && "humanPause" in rawPersisted.metadata,
          false,
        );
        assert.equal(
          isPlainRecord(rawPersisted.budget) && "runStatus" in rawPersisted.budget,
          false,
        );
      }
    } finally {
      temp.cleanup();
    }
  });

  it("rejects conflicting or malformed v1 compatibility fields on read and init", () => {
    const temp = makeTempStateRoot();
    try {
      const plane = openRunControlPlane({
        runId: "run-v1-conflicts",
        stateRoot: temp.dir,
      });
      mkdirSync(plane.inspect.paths.runDir, { recursive: true });

      const samplePause = makeSampleHumanPause();
      const budgetBase = createRunBudgetState({
        limits: {
          maxRunWallClockMs: 60_000,
          maxRunSubagentSpawns: 10,
          maxTicketWallClockMs: 30_000,
          maxTicketSubagentSpawns: 4,
        },
        startedAtMs: 0,
      });
      const pauseRecordA = {
        code: "human_intervention",
        message: "Reason A",
        pausedAt: "2026-12-04T12:05:00Z",
      };
      const pauseRecordB = {
        code: "human_intervention",
        message: "Reason B",
        pausedAt: "2026-12-04T12:06:00Z",
      };
      const base = {
        schemaVersion: 1,
        runId: "run-v1-conflicts",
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

      const conflictCases: ReadonlyArray<{
        readonly label: string;
        readonly doc: Record<string, unknown>;
      }> = [
        {
          label: "conflicting top-level humanPause vs metadata.humanPause",
          doc: {
            ...base,
            humanPause: samplePause,
            metadata: {
              humanPause: makeSampleHumanPause({ message: "Different message" }),
            },
          },
        },
        {
          label: "malformed top-level humanPause",
          doc: { ...base, humanPause: { pauseId: "" } },
        },
        {
          label: "malformed metadata.humanPause",
          doc: { ...base, metadata: { humanPause: "not-an-object" } },
        },
        {
          label: "conflicting watchdog.notificationSent vs metadata.watchdogNotificationSent",
          doc: {
            ...base,
            watchdog: { notificationSent: true, notifiedAt: "2026-12-04T12:01:00Z" },
            metadata: { watchdogNotificationSent: false },
          },
        },
        {
          label: "conflicting watchdog.pauseReason vs metadata.watchdogPauseReason",
          doc: {
            ...base,
            watchdog: {
              notificationSent: true,
              pauseReason: "secondary_coordinator_exhausted",
              notifiedAt: "2026-12-04T12:01:00Z",
            },
            metadata: { watchdogPauseReason: "secondary_coordinator_unavailable" },
          },
        },
        {
          label: "watchdog.notificationSent=false with notifiedAt set",
          doc: {
            ...base,
            watchdog: {
              notificationSent: false,
              notifiedAt: "2026-12-04T12:01:00Z",
            },
          },
        },
        {
          label: "invalid watchdog.pauseReason",
          doc: {
            ...base,
            watchdog: { notificationSent: true, pauseReason: "bogus" },
          },
        },
        {
          label: "invalid watchdog.notifiedAt",
          doc: {
            ...base,
            watchdog: { notificationSent: true, notifiedAt: "  " },
          },
        },
        {
          label: "non-boolean metadata.watchdogNotificationSent",
          doc: {
            ...base,
            metadata: { watchdogNotificationSent: "yes" },
          },
        },
        {
          label: "invalid metadata.watchdogPauseReason",
          doc: {
            ...base,
            metadata: { watchdogPauseReason: "bogus" },
          },
        },
        {
          label: "running checkpoint with budget.runStatus=paused",
          doc: {
            ...base,
            status: "running",
            budget: { ...budgetBase, runStatus: "paused", pauseReason: pauseRecordA },
          },
        },
        {
          label: "completed checkpoint with budget.runStatus=paused",
          doc: {
            ...base,
            status: "completed",
            budget: { ...budgetBase, runStatus: "paused", pauseReason: pauseRecordA },
          },
        },
        {
          label: "failed checkpoint with budget.runStatus=paused",
          doc: {
            ...base,
            status: "failed",
            budget: { ...budgetBase, runStatus: "paused", pauseReason: pauseRecordA },
          },
        },
        {
          label: "paused checkpoint with mismatching pauseReason vs budget.pauseReason",
          doc: {
            ...base,
            status: "paused",
            pauseReason: pauseRecordA,
            budget: { ...budgetBase, runStatus: "paused", pauseReason: pauseRecordB },
          },
        },
        {
          label: "budget.runStatus=running with budget.pauseReason",
          doc: {
            ...base,
            budget: { ...budgetBase, runStatus: "running", pauseReason: pauseRecordA },
          },
        },
        {
          label: "budget.runStatus=paused without budget.pauseReason",
          doc: {
            ...base,
            status: "paused",
            budget: { ...budgetBase, runStatus: "paused" },
          },
        },
        {
          label: "budget.pauseReason without budget.runStatus",
          doc: {
            ...base,
            budget: { ...budgetBase, pauseReason: pauseRecordA },
          },
        },
        {
          label: "budget.runStatus invalid enum",
          doc: {
            ...base,
            budget: { ...budgetBase, runStatus: "unknown" },
          },
        },
      ];

      for (const testCase of conflictCases) {
        writeRawJsonFile(plane.inspect.paths.checkpointFile, testCase.doc);
        assert.throws(
          () => plane.inspect.checkpoint(),
          (err: unknown) => err instanceof CheckpointValidationError,
          `expected CheckpointValidationError for: ${testCase.label}`,
        );
      }

      // Conflicting InitCheckpointOptions.watchdog vs metadata.watchdog* is rejected on init
      rmSync(plane.inspect.paths.checkpointFile);
      assert.throws(
        () =>
          plane.lifecycle.init({
            holderId: "c1",
            watchdog: { notificationSent: true, notifiedAt: "2026-12-04T12:00:00Z" },
            metadata: { watchdogNotificationSent: false },
          }),
        (err: unknown) => err instanceof CheckpointValidationError,
      );
      assert.equal(existsSync(plane.inspect.paths.checkpointFile), false);
    } finally {
      temp.cleanup();
    }
  });
});

describe("O_EXCL file lock, stale/corrupt reclaim, Worker stress, and monotonic Lease Epoch fence", () => {
  it("creates O_EXCL lockfile with owner/epoch metadata, rejects overlapping lock, and recovers corrupt locks", () => {
    const temp = makeTempStateRoot();
    try {
      const port = createPosixStatePersistencePort();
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

      const result = port.withFileLock(paths.lockFile, lockMeta, () => {
        const raw: unknown = JSON.parse(readFileSync(paths.lockFile, "utf8"));
        if (!isPlainRecord(raw)) {
          throw new Error("expected plain record lock metadata");
        }
        assert.equal(raw.holderId, "coord-primary");
        assert.equal(raw.expectedEpoch, 1);
        assert.equal(raw.pid, process.pid);
        assert.equal(raw.hostname, hostname());

        assert.throws(
          () =>
            port.withFileLock(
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
        () => port.withFileLock(paths.lockFile, lockMeta, () => "nope"),
        (err: unknown) =>
          err instanceof CheckpointLockError &&
          err.existingHolder?.holderId === "watchdog-init" &&
          err.existingHolder?.expectedEpoch === null,
      );

      const invalidLockPayloads = [
        "",
        "{truncated",
        "null",
        JSON.stringify({ holderId: 123, expectedEpoch: 1, pid: process.pid, hostname: hostname(), acquiredAt: "2026-12-04T00:00:00Z" }),
        JSON.stringify({ holderId: "c1", expectedEpoch: 0, pid: process.pid, hostname: hostname(), acquiredAt: "2026-12-04T00:00:00Z" }),
        JSON.stringify({ holderId: "c1", expectedEpoch: 1, pid: "bad", hostname: hostname(), acquiredAt: "2026-12-04T00:00:00Z" }),
        JSON.stringify({ holderId: "c1", expectedEpoch: 1, pid: process.pid, hostname: hostname(), acquiredAt: "" }),
      ];
      for (const payload of invalidLockPayloads) {
        writeFileSync(paths.lockFile, payload, "utf8");
        const corruptIno = statSync(paths.lockFile).ino;
        const recovered = port.withFileLock(paths.lockFile, lockMeta, () => {
          assert.notEqual(statSync(paths.lockFile).ino, corruptIno);
          const raw: unknown = JSON.parse(readFileSync(paths.lockFile, "utf8"));
          assert.equal(isPlainRecord(raw) && raw.holderId, "coord-primary");
          return "recovered-corrupt";
        });
        assert.equal(recovered, "recovered-corrupt");
        assert.equal(existsSync(paths.lockFile), false);
        assert.equal(existsSync(`${paths.lockFile}.reclaim`), false);
      }

      mkdirSync(paths.lockFile);
      assert.throws(
        () => port.withFileLock(paths.lockFile, lockMeta, () => "nope"),
        (err: unknown) =>
          err instanceof CheckpointLockError && err.existingHolder === undefined,
      );
      assert.equal(statSync(paths.lockFile).isDirectory(), true);
      rmSync(paths.lockFile, { recursive: true, force: true });

      writeFileSync(paths.lockFile, "", "utf8");
      chmodSync(paths.lockFile, 0o000);
      try {
        assert.throws(
          () => port.withFileLock(paths.lockFile, lockMeta, () => "nope"),
          (err: unknown) =>
            err instanceof CheckpointLockError && err.existingHolder === undefined,
        );
        assert.equal(existsSync(paths.lockFile), true);
      } finally {
        chmodSync(paths.lockFile, 0o600);
        rmSync(paths.lockFile);
      }

      const readOnlyDir = join(temp.dir, "ro-lock-dir");
      mkdirSync(readOnlyDir, { recursive: true });
      chmodSync(readOnlyDir, 0o500);
      try {
        assert.throws(
          () => port.withFileLock(join(readOnlyDir, "checkpoint.lock"), lockMeta, () => "nope"),
          (err: unknown) => !(err instanceof CheckpointLockError),
        );
      } finally {
        chmodSync(readOnlyDir, 0o700);
      }
    } finally {
      temp.cleanup();
    }
  });

  it("stages lock metadata via fault-injecting port so write failures never create lockFile and reclaims only provably stale locks", () => {
    const temp = makeTempStateRoot();
    try {
      const basePort = createPosixStatePersistencePort();
      const basePlane = openRunControlPlaneWithPort(
        {
          runId: "run-lock-recovery",
          stateRoot: temp.dir,
          now: () => "2026-12-04T12:22:00Z",
        },
        basePort,
      );
      const paths = basePlane.inspect.paths;
      basePlane.lifecycle.init({ holderId: "coord-init", paneId: "w1:p1" });

      // Failure during staged temp lock write via createFaultInjectingPersistencePort never creates lockFile
      const lockFailPort = createFaultInjectingPersistencePort(basePort, {
        onWriteTempLock({ lockFile, tempPath }) {
          assert.equal(existsSync(lockFile), false);
          assert.equal(existsSync(tempPath), true);
          throw new Error("SIMULATED_LOCK_WRITE_FAILURE");
        },
      });
      const lockFailPlane = openRunControlPlaneWithPort(
        {
          runId: "run-lock-recovery",
          stateRoot: temp.dir,
          now: () => "2026-12-04T12:22:01Z",
        },
        lockFailPort,
      );
      assert.throws(
        () => lockFailPlane.lease(1, "coord-recovery").updateCoordinatorPane("w1:p2"),
        /SIMULATED_LOCK_WRITE_FAILURE/,
      );
      assert.equal(existsSync(paths.lockFile), false);
      assert.equal(
        readdirSync(paths.runDir).some((entry) => entry.includes(".tmp-")),
        false,
      );

      const localHost = hostname();
      const lockMeta = {
        holderId: "coord-recovery",
        expectedEpoch: 1,
        pid: process.pid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:22:00Z",
      };

      const exitedChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      const deadPid = exitedChild.pid;
      assert.ok(deadPid !== undefined && deadPid > 0);
      assert.throws(
        () => process.kill(deadPid, 0),
        (err: unknown) => isPlainRecord(err) && err.code === "ESRCH",
      );

      // 1. Stale lock held by dead local PID on same host is safely reclaimed by openRunControlPlane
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
      const reclaimed = basePlane
        .lease(1, "coord-recovery")
        .updateCoordinatorPane("w1:p2");
      assert.equal(reclaimed.active, true);
      if (reclaimed.active) {
        assert.equal(reclaimed.checkpoint.coordinator.paneId, "w1:p2");
      }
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
        () => basePlane.lease(1, "coord-recovery").checkActive(),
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
        () => basePort.withFileLock(paths.lockFile, lockMeta, () => "nope"),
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
          () => basePort.withFileLock(paths.lockFile, lockMeta, () => "nope"),
          (err: unknown) =>
            err instanceof CheckpointLockError &&
            err.existingHolder?.holderId === "unsafe-pid-coord",
        );
      }

      // 5. Invalid optional lock metadata fields (empty hostname, non-boolean stale) are treated as corrupt and recovered
      for (const badPayload of [
        JSON.stringify({
          holderId: "bad-host",
          expectedEpoch: 1,
          pid: process.pid,
          hostname: "",
          acquiredAt: "2026-12-04T12:21:00Z",
        }),
        JSON.stringify({
          holderId: "bad-stale",
          expectedEpoch: 1,
          pid: process.pid,
          hostname: localHost,
          stale: "true",
          acquiredAt: "2026-12-04T12:21:00Z",
        }),
      ]) {
        writeFileSync(paths.lockFile, badPayload, "utf8");
        const recovered = basePort.withFileLock(paths.lockFile, lockMeta, () => "recovered-bad-opt");
        assert.equal(recovered, "recovered-bad-opt");
        assert.equal(existsSync(paths.lockFile), false);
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
      const explicitReclaim = basePort.withFileLock(paths.lockFile, lockMeta, () => "explicit-stale-ok");
      assert.equal(explicitReclaim, "explicit-stale-ok");
      assert.equal(existsSync(paths.lockFile), false);
    } finally {
      temp.cleanup();
    }
  });

  it("recovers from crashed/stale or empty .reclaim guards, blocks on live .reclaim, and cleans up reclaim artifacts on errors", () => {
    const temp = makeTempStateRoot();
    try {
      const basePort = createPosixStatePersistencePort();
      const basePlane = openRunControlPlaneWithPort(
        {
          runId: "run-lock-reclaim-edges",
          stateRoot: temp.dir,
          now: () => "2026-12-04T12:26:00Z",
        },
        basePort,
      );
      const paths = basePlane.inspect.paths;
      basePlane.lifecycle.init({ holderId: "coord-init" });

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
        expectedEpoch: 1,
        pid: process.pid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:26:00Z",
      };
      const liveReclaimerMeta = {
        holderId: "live-reclaimer",
        expectedEpoch: 1,
        pid: process.pid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:26:01Z",
      };
      const crashedReclaimerMeta = {
        holderId: "crashed-reclaimer",
        expectedEpoch: 1,
        pid: deadPid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:21:00Z",
      };
      const reclaimFile = `${paths.lockFile}.reclaim`;

      // 1. Live .reclaim guard blocks concurrent reclaimer and stays untouched
      writeFileSync(paths.lockFile, JSON.stringify(staleMeta), "utf8");
      writeFileSync(reclaimFile, JSON.stringify(liveReclaimerMeta), "utf8");
      assert.throws(
        () => basePort.withFileLock(paths.lockFile, writerB, () => "should-not-run"),
        (err: unknown) =>
          err instanceof CheckpointLockError &&
          err.existingHolder?.holderId === "crashed-coord",
      );
      assert.equal(existsSync(paths.lockFile), true);
      assert.equal(existsSync(reclaimFile), true);
      rmSync(reclaimFile);
      rmSync(paths.lockFile);

      // 2. Crashed/stale .reclaim guard (dead PID) is recovered
      writeFileSync(paths.lockFile, JSON.stringify(staleMeta), "utf8");
      writeFileSync(reclaimFile, JSON.stringify(crashedReclaimerMeta), "utf8");
      const recoveredFromStaleReclaim = basePort.withFileLock(
        paths.lockFile,
        writerB,
        () => {
          assert.equal(existsSync(reclaimFile), false);
          return "recovered-from-stale-reclaim";
        },
      );
      assert.equal(recoveredFromStaleReclaim, "recovered-from-stale-reclaim");
      assert.equal(existsSync(paths.lockFile), false);
      assert.equal(existsSync(reclaimFile), false);

      // 3. Empty .reclaim artifact is recovered
      writeFileSync(paths.lockFile, JSON.stringify(staleMeta), "utf8");
      writeFileSync(reclaimFile, "", "utf8");
      assert.equal(
        basePort.withFileLock(paths.lockFile, writerB, () => "recovered-from-empty-reclaim"),
        "recovered-from-empty-reclaim",
      );
      assert.equal(existsSync(paths.lockFile), false);
      assert.equal(existsSync(reclaimFile), false);

      // 4. Non-regular path (directory) at .reclaim fails closed
      writeFileSync(paths.lockFile, JSON.stringify(staleMeta), "utf8");
      mkdirSync(reclaimFile);
      assert.throws(
        () => basePort.withFileLock(paths.lockFile, writerB, () => "nope"),
        CheckpointLockError,
      );
      assert.equal(statSync(reclaimFile).isDirectory(), true);
      rmSync(reclaimFile, { recursive: true, force: true });
      rmSync(paths.lockFile);

      // 5. Corrupt lockFile + live .reclaim guard respects guard, then recovers once guard is gone
      writeFileSync(paths.lockFile, "", "utf8");
      writeFileSync(reclaimFile, JSON.stringify(liveReclaimerMeta), "utf8");
      assert.throws(
        () => basePort.withFileLock(paths.lockFile, writerB, () => "nope"),
        (err: unknown) =>
          err instanceof CheckpointLockError && err.existingHolder === undefined,
      );
      rmSync(reclaimFile);
      assert.equal(
        basePort.withFileLock(paths.lockFile, writerB, () => "recovered-from-empty-lock"),
        "recovered-from-empty-lock",
      );

      // 6. Write failure during pre-staging on stale lock via fault-injecting port leaves stale lock intact & no .reclaim
      writeFileSync(paths.lockFile, JSON.stringify(staleMeta), "utf8");
      const staleInoBeforeFail = statSync(paths.lockFile).ino;
      const failReclaimPort = createFaultInjectingPersistencePort(basePort, {
        onWriteTempLock({ lockFile, tempPath }) {
          assert.equal(existsSync(lockFile), true);
          assert.equal(existsSync(tempPath), true);
          assert.equal(existsSync(reclaimFile), false);
          throw new Error("SIMULATED_RECLAIM_WRITE_FAILURE");
        },
      });
      const failReclaimPlane = openRunControlPlaneWithPort(
        {
          runId: "run-lock-reclaim-edges",
          stateRoot: temp.dir,
          now: () => "2026-12-04T12:26:02Z",
        },
        failReclaimPort,
      );
      assert.throws(
        () => failReclaimPlane.lease(1, "writer-B").updateCoordinatorPane("w2:p2"),
        /SIMULATED_RECLAIM_WRITE_FAILURE/,
      );
      assert.equal(statSync(paths.lockFile).ino, staleInoBeforeFail);
      assert.equal(existsSync(reclaimFile), false);
      assert.equal(
        readdirSync(paths.runDir).some((entry) => entry.includes(".tmp-")),
        false,
      );
      rmSync(paths.lockFile);

      // 7. Non-EEXIST OS error creating .reclaim propagates cleanly
      const roReclaimDir = join(temp.dir, "ro-reclaim-dir");
      mkdirSync(roReclaimDir, { recursive: true });
      const roLockFile = join(roReclaimDir, "checkpoint.lock");
      writeFileSync(roLockFile, JSON.stringify(staleMeta), "utf8");
      chmodSync(roReclaimDir, 0o500);
      try {
        assert.throws(
          () => basePort.withFileLock(roLockFile, writerB, () => "nope"),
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

  it("verifies lockfile inode on release so externally replaced lockfiles are never unlinked", () => {
    const temp = makeTempStateRoot();
    try {
      const port = createPosixStatePersistencePort();
      const paths = resolveRunStatePaths({
        runId: "run-lock-inode-release",
        stateRoot: temp.dir,
      });
      const localHost = hostname();
      const holderA = {
        holderId: "holder-A",
        expectedEpoch: 1,
        pid: process.pid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:27:00Z",
      };
      const replacementMeta = {
        holderId: "replacement-live-holder",
        expectedEpoch: 2,
        pid: process.pid,
        hostname: localHost,
        acquiredAt: "2026-12-04T12:27:01Z",
      };

      let replacementIno = -1;
      const outcome = port.withFileLock(paths.lockFile, holderA, () => {
        const originalIno = statSync(paths.lockFile).ino;
        const swapTemp = join(paths.runDir, "replacement-lock-swap");
        writeFileSync(swapTemp, `${JSON.stringify(replacementMeta)}\n`, "utf8");
        replacementIno = statSync(swapTemp).ino;
        assert.notEqual(replacementIno, originalIno);
        renameSync(swapTemp, paths.lockFile);
        return "finished-after-swap";
      });

      assert.equal(outcome, "finished-after-swap");
      assert.equal(existsSync(paths.lockFile), true);
      assert.equal(statSync(paths.lockFile).ino, replacementIno);
      const afterReturn: unknown = JSON.parse(readFileSync(paths.lockFile, "utf8"));
      assert.equal(
        isPlainRecord(afterReturn) && afterReturn.holderId,
        "replacement-live-holder",
      );
      rmSync(paths.lockFile);

      let throwReplacementIno = -1;
      assert.throws(
        () =>
          port.withFileLock(paths.lockFile, holderA, () => {
            const originalIno = statSync(paths.lockFile).ino;
            const swapTemp = join(paths.runDir, "replacement-lock-swap-err");
            writeFileSync(swapTemp, `${JSON.stringify(replacementMeta)}\n`, "utf8");
            throwReplacementIno = statSync(swapTemp).ino;
            assert.notEqual(throwReplacementIno, originalIno);
            renameSync(swapTemp, paths.lockFile);
            throw new Error("ACTION_FAILED_AFTER_SWAP");
          }),
        /ACTION_FAILED_AFTER_SWAP/,
      );
      assert.equal(existsSync(paths.lockFile), true);
      assert.equal(statSync(paths.lockFile).ino, throwReplacementIno);
      rmSync(paths.lockFile);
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
      const staleIno = statSync(paths.lockFile).ino;

      const workerCount = 4;
      const sharedBuffer = new SharedArrayBuffer(16);
      const signal = new Int32Array(sharedBuffer);
      const checkpointModuleUrl = new URL(
        "../src/state/checkpoint.ts",
        import.meta.url,
      ).href;
      const persistenceModuleUrl = new URL(
        "../src/state/internal/persistence.ts",
        import.meta.url,
      ).href;

      const workerCode = [
        'import { existsSync, readFileSync, statSync } from "node:fs";',
        'import { parentPort, workerData } from "node:worker_threads";',
        "const signal = new Int32Array(workerData.sharedBuffer);",
        "const cpMod = await import(workerData.checkpointModuleUrl);",
        "const persistMod = await import(workerData.persistenceModuleUrl);",
        "const port = persistMod.createPosixStatePersistencePort();",
        "Atomics.add(signal, 2, 1);",
        "Atomics.notify(signal, 2);",
        "Atomics.wait(signal, 0, 0, 5000);",
        "try {",
        "  const value = port.withFileLock(workerData.lockFile, workerData.metadata, () => {",
        "    const deadline = Date.now() + 3000;",
        "    while (Atomics.load(signal, 1) < workerData.expectedLosers && Date.now() < deadline) {",
        "      Atomics.wait(signal, 1, Atomics.load(signal, 1), 20);",
        "    }",
        "    const liveExists = existsSync(workerData.lockFile);",
        "    const liveIno = liveExists ? statSync(workerData.lockFile).ino : -1;",
        "    const liveHolder = liveExists ? JSON.parse(readFileSync(workerData.lockFile, 'utf8')).holderId : undefined;",
        "    const reclaimExists = existsSync(workerData.lockFile + '.reclaim');",
        "    return { liveExists, liveIno, liveHolder, reclaimExists };",
        "  });",
        "  parentPort?.postMessage({ ok: true, holderId: workerData.metadata.holderId, value });",
        "} catch (error) {",
        "  Atomics.add(signal, 1, 1);",
        "  Atomics.notify(signal, 1);",
        "  const isLockErr = error instanceof cpMod.CheckpointLockError;",
        "  parentPort?.postMessage({ ok: false, isLockErr, holderId: workerData.metadata.holderId, existingHolderId: isLockErr ? error.existingHolder?.holderId : undefined });",
        "}",
      ].join("\n");

      const workers: Worker[] = [];
      const resultPromises: Promise<{
        readonly ok: boolean;
        readonly holderId: string;
        readonly isLockErr?: boolean;
        readonly existingHolderId?: string;
        readonly value?: {
          readonly liveExists: boolean;
          readonly liveIno: number;
          readonly liveHolder: string | undefined;
          readonly reclaimExists: boolean;
        };
      }>[] = [];

      for (let i = 0; i < workerCount; i += 1) {
        const worker = new Worker(workerCode, {
          eval: true,
          workerData: {
            sharedBuffer,
            checkpointModuleUrl,
            persistenceModuleUrl,
            lockFile: paths.lockFile,
            expectedLosers: workerCount - 1,
            metadata: {
              holderId: `reclaimer-${i}`,
              expectedEpoch: 2,
              pid: process.pid,
              hostname: localHost,
              acquiredAt: `2026-12-04T12:25:0${i}Z`,
            },
          },
        });
        workers.push(worker);
        resultPromises.push(
          new Promise((resolvePromise, rejectPromise) => {
            worker.once("message", (msg) => resolvePromise(msg));
            worker.once("error", rejectPromise);
          }),
        );
      }

      const readyDeadline = Date.now() + 5000;
      while (Atomics.load(signal, 2) < workerCount && Date.now() < readyDeadline) {
        Atomics.wait(signal, 2, Atomics.load(signal, 2), 20);
      }
      assert.equal(Atomics.load(signal, 2), workerCount);

      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);

      const results = await Promise.all(resultPromises);
      await Promise.all(workers.map((worker) => worker.terminate()));

      const winners = results.filter((entry) => entry.ok);
      const losers = results.filter((entry) => !entry.ok);
      assert.equal(winners.length, 1);
      assert.equal(losers.length, workerCount - 1);
      const winner = winners[0];
      assert.ok(winner?.value !== undefined);
      assert.equal(winner.value.liveExists, true);
      assert.notEqual(winner.value.liveIno, staleIno);
      assert.equal(winner.value.liveHolder, winner.holderId);
      assert.equal(winner.value.reclaimExists, false);
      for (const loser of losers) {
        assert.equal(loser.isLockErr, true);
      }
      assert.equal(existsSync(paths.lockFile), false);
      assert.equal(existsSync(`${paths.lockFile}.reclaim`), false);
      assert.deepEqual(readdirSync(paths.runDir), []);
    } finally {
      temp.cleanup();
    }
  });

  it("never clobbers a live lock across concurrent stale/corrupt reclaim and fresh acquisition workers", async () => {
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-lock-non-clobber-stress",
        stateRoot: temp.dir,
      });
      mkdirSync(paths.runDir, { recursive: true });
      const localHost = hostname();
      const exitedChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      const deadPid = exitedChild.pid;
      assert.ok(deadPid !== undefined && deadPid > 0);

      const workerCount = 6;
      const rounds = 12;
      const sharedBuffer = new SharedArrayBuffer(32);
      const signal = new Int32Array(sharedBuffer);
      const checkpointModuleUrl = new URL(
        "../src/state/checkpoint.ts",
        import.meta.url,
      ).href;
      const persistenceModuleUrl = new URL(
        "../src/state/internal/persistence.ts",
        import.meta.url,
      ).href;

      const workerCode = [
        'import { existsSync, readFileSync, statSync } from "node:fs";',
        'import { parentPort, workerData } from "node:worker_threads";',
        "const signal = new Int32Array(workerData.sharedBuffer);",
        "const cpMod = await import(workerData.checkpointModuleUrl);",
        "const persistMod = await import(workerData.persistenceModuleUrl);",
        "const port = persistMod.createPosixStatePersistencePort();",
        "for (let round = 1; round <= workerData.rounds; round += 1) {",
        "  Atomics.add(signal, 1, 1);",
        "  Atomics.notify(signal, 1);",
        "  while (Atomics.load(signal, 0) < round) {",
        "    Atomics.wait(signal, 0, Atomics.load(signal, 0), 50);",
        "  }",
        "  const holderId = `${workerData.workerId}-r${round}`;",
        "  const metadata = { ...workerData.baseMetadata, holderId };",
        "  for (let attempt = 0; attempt < workerData.attemptsPerRound; attempt += 1) {",
        "    try {",
        "      port.withFileLock(workerData.lockFile, metadata, () => {",
        "        const prevActive = Atomics.add(signal, 3, 1);",
        "        if (prevActive !== 0) Atomics.add(signal, 4, 1);",
        "        Atomics.add(signal, 7, 1);",
        "        const enterExists = existsSync(workerData.lockFile);",
        "        const enterIno = enterExists ? statSync(workerData.lockFile).ino : -1;",
        "        const enterHolder = enterExists ? JSON.parse(readFileSync(workerData.lockFile, 'utf8')).holderId : undefined;",
        "        const holdUntil = performance.now() + 1.5;",
        "        while (performance.now() < holdUntil) {}",
        "        const exitExists = existsSync(workerData.lockFile);",
        "        const exitIno = exitExists ? statSync(workerData.lockFile).ino : -1;",
        "        const exitHolder = exitExists ? JSON.parse(readFileSync(workerData.lockFile, 'utf8')).holderId : undefined;",
        "        if (!enterExists || !exitExists || enterIno !== exitIno || enterHolder !== holderId || exitHolder !== holderId) {",
        "          Atomics.add(signal, 5, 1);",
        "        }",
        "        Atomics.sub(signal, 3, 1);",
        "      });",
        "    } catch (error) {",
        "      if (!(error instanceof cpMod.CheckpointLockError)) {",
        "        Atomics.add(signal, 6, 1);",
        "      }",
        "    }",
        "  }",
        "  Atomics.add(signal, 2, 1);",
        "  Atomics.notify(signal, 2);",
        "}",
        'parentPort?.postMessage({ ok: true });',
      ].join("\n");

      const workers: Worker[] = [];
      const workerDonePromises: Promise<unknown>[] = [];
      for (let i = 0; i < workerCount; i += 1) {
        const worker = new Worker(workerCode, {
          eval: true,
          workerData: {
            sharedBuffer,
            checkpointModuleUrl,
            persistenceModuleUrl,
            lockFile: paths.lockFile,
            workerId: `stress-worker-${i}`,
            rounds,
            attemptsPerRound: i < 3 ? 5 : 8,
            baseMetadata: {
              expectedEpoch: 3,
              pid: process.pid,
              hostname: localHost,
              acquiredAt: "2026-12-04T12:28:00Z",
            },
          },
        });
        workers.push(worker);
        workerDonePromises.push(
          new Promise((resolvePromise, rejectPromise) => {
            worker.once("message", resolvePromise);
            worker.once("error", rejectPromise);
          }),
        );
      }

      try {
        for (let round = 1; round <= rounds; round += 1) {
          const readyTarget = round * workerCount;
          const readyDeadline = Date.now() + 5000;
          while (Atomics.load(signal, 1) < readyTarget && Date.now() < readyDeadline) {
            Atomics.wait(signal, 1, Atomics.load(signal, 1), 20);
          }
          assert.equal(Atomics.load(signal, 1), readyTarget);

          if (round % 3 === 1) {
            writeFileSync(
              paths.lockFile,
              JSON.stringify({
                holderId: `stale-round-${round}`,
                expectedEpoch: 2,
                pid: deadPid,
                hostname: localHost,
                acquiredAt: "2026-12-04T12:20:00Z",
              }),
              "utf8",
            );
          } else if (round % 3 === 2) {
            writeFileSync(paths.lockFile, "", "utf8");
          } else {
            writeFileSync(paths.lockFile, '{"holderId":"truncated', "utf8");
          }

          Atomics.store(signal, 7, 0);
          Atomics.store(signal, 0, round);
          Atomics.notify(signal, 0);

          const doneTarget = round * workerCount;
          const doneDeadline = Date.now() + 10_000;
          while (Atomics.load(signal, 2) < doneTarget && Date.now() < doneDeadline) {
            Atomics.wait(signal, 2, Atomics.load(signal, 2), 20);
          }
          assert.equal(Atomics.load(signal, 2), doneTarget);
          assert.ok(
            Atomics.load(signal, 7) >= 1,
            `round ${round} must acquire lock at least once`,
          );
          assert.equal(existsSync(paths.lockFile), false);
          assert.equal(existsSync(`${paths.lockFile}.reclaim`), false);
          assert.deepEqual(readdirSync(paths.runDir), []);
        }

        await Promise.all(workerDonePromises);
      } finally {
        await Promise.all(workers.map((worker) => worker.terminate()));
      }

      assert.equal(Atomics.load(signal, 4), 0, "must never allow overlapping lock holders");
      assert.equal(Atomics.load(signal, 5), 0, "must never clobber a live lock inode or holder");
      assert.equal(Atomics.load(signal, 6), 0, "must never throw non-CheckpointLockError");
      assert.deepEqual(readdirSync(paths.runDir), []);
    } finally {
      temp.cleanup();
    }
  });

  it("retries bounded jittered lock contention across concurrent Worker threads without CheckpointLockError", async () => {
    const temp = makeTempStateRoot();
    try {
      const retryOpts: PosixLockRetryOptions = {
        lockRetryTimeoutMs: 1_500,
        lockRetryBaseDelayMs: 5,
        lockRetryMaxDelayMs: 30,
      };
      const plane = openRunControlPlane({
        runId: "run-lock-retry-workers",
        stateRoot: temp.dir,
        now: () => "2026-12-08T15:00:00.000Z",
        ...retryOpts,
      });
      plane.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        budget: createRunBudgetState({
          limits: {
            maxRunWallClockMs: 600_000,
            maxRunSubagentSpawns: 10,
            maxTicketWallClockMs: 300_000,
            maxTicketSubagentSpawns: 10,
          },
          startedAtMs: 1_000,
        }),
      });

      const workerCount = 4;
      const barrier = new SharedArrayBuffer(16);
      const barrierView = new Int32Array(barrier);
      const checkpointModuleUrl = new URL(
        "../src/state/checkpoint.ts",
        import.meta.url,
      ).href;
      const persistenceModuleUrl = new URL(
        "../src/state/internal/persistence.ts",
        import.meta.url,
      ).href;

      const workerScript = [
        'import { hostname } from "node:os";',
        'import { parentPort, workerData } from "node:worker_threads";',
        "const sync = new Int32Array(workerData.barrier);",
        "const cp = await import(workerData.checkpointModuleUrl);",
        "const persist = await import(workerData.persistenceModuleUrl);",
        "const holdSleep = new Int32Array(new SharedArrayBuffer(4));",
        "const port = persist.createPosixStatePersistencePort(workerData.retryOpts);",
        "const workerPlane = cp.openRunControlPlane({",
        "  runId: workerData.runId,",
        "  stateRoot: workerData.stateRoot,",
        "  now: () => '2026-12-08T15:00:01.000Z',",
        "  ...workerData.retryOpts,",
        "});",
        "Atomics.add(sync, 1, 1);",
        "Atomics.notify(sync, 1);",
        "Atomics.wait(sync, 0, 0, 5000);",
        "try {",
        "  port.withFileLock(",
        "    workerPlane.inspect.paths.lockFile,",
        "    {",
        "      holderId: workerData.holderId,",
        "      expectedEpoch: 1,",
        "      pid: process.pid,",
        "      hostname: hostname(),",
        "      acquiredAt: '2026-12-08T15:00:01.000Z',",
        "    },",
        "    () => {",
        "      const prev = Atomics.add(sync, 2, 1);",
        "      if (prev !== 0) Atomics.add(sync, 3, 1);",
        "      Atomics.wait(holdSleep, 0, 0, 15);",
        "      Atomics.sub(sync, 2, 1);",
        "    },",
        "  );",
        "  const reserved = workerPlane",
        "    .lease(1, workerData.holderId)",
        "    .reserveSpawn('ticket-parallel', { mode: 'reserve', nowMs: 2000 });",
        "  parentPort?.postMessage({ ok: true, reservedActive: reserved.active, reservedAllowed: reserved.active ? reserved.allowed : false });",
        "} catch (error) {",
        "  parentPort?.postMessage({ ok: false, errorName: error instanceof Error ? error.name : String(error), errorMessage: error instanceof Error ? error.message : String(error) });",
        "}",
      ].join("\n");

      const workers: Worker[] = [];
      const outcomes: Promise<{
        readonly ok: boolean;
        readonly reservedActive?: boolean;
        readonly reservedAllowed?: boolean;
        readonly errorName?: string;
        readonly errorMessage?: string;
      }>[] = [];

      for (let i = 0; i < workerCount; i += 1) {
        const worker = new Worker(workerScript, {
          eval: true,
          workerData: {
            barrier,
            checkpointModuleUrl,
            persistenceModuleUrl,
            runId: "run-lock-retry-workers",
            stateRoot: temp.dir,
            holderId: `parallel-seat-${i}`,
            retryOpts,
          },
        });
        workers.push(worker);
        outcomes.push(
          new Promise((resolvePromise, rejectPromise) => {
            worker.once("message", (msg) => resolvePromise(msg));
            worker.once("error", rejectPromise);
          }),
        );
      }

      try {
        const readyDeadline = Date.now() + 5_000;
        while (
          Atomics.load(barrierView, 1) < workerCount &&
          Date.now() < readyDeadline
        ) {
          Atomics.wait(barrierView, 1, Atomics.load(barrierView, 1), 20);
        }
        assert.equal(Atomics.load(barrierView, 1), workerCount);

        Atomics.store(barrierView, 0, 1);
        Atomics.notify(barrierView, 0);

        const settled = await Promise.all(outcomes);
        for (const entry of settled) {
          assert.deepEqual(entry, {
            ok: true,
            reservedActive: true,
            reservedAllowed: true,
          });
        }
      } finally {
        await Promise.all(workers.map((worker) => worker.terminate()));
      }

      assert.equal(Atomics.load(barrierView, 3), 0, "mutex must remain mutually exclusive");
      const finalBudget = plane.inspect.checkpoint().budget;
      assert.equal(finalBudget?.totalSubagentSpawns, workerCount);
      assert.equal(
        finalBudget?.tickets["ticket-parallel"]?.subagentSpawns,
        workerCount,
      );
      assert.equal(existsSync(plane.inspect.paths.lockFile), false);
      assert.equal(
        readdirSync(plane.inspect.paths.runDir).some((name) => name.includes(".tmp-")),
        false,
      );
    } finally {
      temp.cleanup();
    }
  });

  it("enforces bounded lock retry timeouts, preserves retry config across fault injection, fails fast on non-regular/unreadable locks, and still reclaims stale locks", () => {
    const temp = makeTempStateRoot();
    try {
      const paths = resolveRunStatePaths({
        runId: "run-lock-retry-bounds",
        stateRoot: temp.dir,
      });
      ensureRunStateDirs(paths);
      const localHost = hostname();
      const holderA = {
        holderId: "persistent-live-holder",
        expectedEpoch: 1,
        pid: process.pid,
        hostname: localHost,
        acquiredAt: "2026-12-08T15:01:00.000Z",
      };
      const holderB = {
        holderId: "waiting-contender",
        expectedEpoch: 1,
        pid: process.pid,
        hostname: localHost,
        acquiredAt: "2026-12-08T15:01:01.000Z",
      };

      // 1. Bounded timeout on persistent live lock waits ~lockRetryTimeoutMs then fails closed
      const boundedPort = createPosixStatePersistencePort({
        lockRetryTimeoutMs: 60,
        lockRetryBaseDelayMs: 5,
        lockRetryMaxDelayMs: 15,
      });
      const wrappedPort = createFaultInjectingPersistencePort(boundedPort, {});
      writeFileSync(paths.lockFile, `${JSON.stringify(holderA)}\n`, "utf8");
      const boundedStart = performance.now();
      assert.throws(
        () => wrappedPort.withFileLock(paths.lockFile, holderB, () => "nope"),
        (err: unknown) =>
          err instanceof CheckpointLockError &&
          err.existingHolder?.holderId === "persistent-live-holder",
      );
      const boundedElapsed = performance.now() - boundedStart;
      assert.ok(
        boundedElapsed >= 45,
        `expected bounded retry to wait near 60ms (actual ${boundedElapsed.toFixed(1)}ms)`,
      );

      // 2. lockRetryTimeoutMs: 0 disables retry and fails immediately
      const zeroRetryPort = createPosixStatePersistencePort({
        lockRetryTimeoutMs: 0,
      });
      const zeroStart = performance.now();
      assert.throws(
        () => zeroRetryPort.withFileLock(paths.lockFile, holderB, () => "nope"),
        (err: unknown) =>
          err instanceof CheckpointLockError &&
          err.existingHolder?.holderId === "persistent-live-holder",
      );
      assert.ok(performance.now() - zeroStart < 100);
      rmSync(paths.lockFile);

      // 3. Permanent non-lock filesystem errors (directory / chmod 000) fail fast without burning a long retry window
      const longRetryPort = createPosixStatePersistencePort({
        lockRetryTimeoutMs: 2_000,
        lockRetryBaseDelayMs: 50,
        lockRetryMaxDelayMs: 200,
      });
      mkdirSync(paths.lockFile);
      const dirStart = performance.now();
      assert.throws(
        () => longRetryPort.withFileLock(paths.lockFile, holderB, () => "nope"),
        (err: unknown) =>
          err instanceof CheckpointLockError && err.existingHolder === undefined,
      );
      assert.ok(performance.now() - dirStart < 250);
      rmSync(paths.lockFile, { recursive: true, force: true });

      writeFileSync(paths.lockFile, "", "utf8");
      chmodSync(paths.lockFile, 0o000);
      try {
        const unreadableStart = performance.now();
        assert.throws(
          () => longRetryPort.withFileLock(paths.lockFile, holderB, () => "nope"),
          (err: unknown) =>
            err instanceof CheckpointLockError && err.existingHolder === undefined,
        );
        assert.ok(performance.now() - unreadableStart < 250);
      } finally {
        chmodSync(paths.lockFile, 0o600);
        rmSync(paths.lockFile);
      }

      // 4. Non-finite/negative retry options normalize safely and stale-lock reclaim still succeeds
      const normalizedPort = createPosixStatePersistencePort({
        lockRetryTimeoutMs: Number.NaN,
        lockRetryBaseDelayMs: -5,
        lockRetryMaxDelayMs: Number.POSITIVE_INFINITY,
      });
      const exitedChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      const deadPid = exitedChild.pid;
      assert.ok(deadPid !== undefined && deadPid > 0);
      writeFileSync(
        paths.lockFile,
        JSON.stringify({
          holderId: "stale-dead-holder",
          expectedEpoch: 1,
          pid: deadPid,
          hostname: localHost,
          acquiredAt: "2026-12-08T14:00:00.000Z",
        }),
        "utf8",
      );
      const reclaimed = normalizedPort.withFileLock(
        paths.lockFile,
        holderB,
        () => "reclaimed-ok",
      );
      assert.equal(reclaimed, "reclaimed-ok");
      assert.equal(existsSync(paths.lockFile), false);
    } finally {
      temp.cleanup();
    }
  });

  it("increments Lease Epoch monotonically via openRunControlPlane and enforces active-status gating and stale-epoch fencing", async () => {
    const temp = makeTempStateRoot();
    const gh = createFakeGh();
    try {
      const plane = openRunControlPlane({
        runId: "run-lease-fence",
        stateRoot: temp.dir,
        now: createSteppingClock("2026-12-04T12:30:"),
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
      const cp1 = plane.lifecycle.init({
        holderId: "coord-primary",
        tier: "primary",
        paneId: "w1:p1",
      });
      assert.equal(cp1.leaseEpoch, 1);

      const lease1 = plane.lease(1, "coord-primary");
      const active1 = lease1.checkActive();
      assert.equal(active1.active, true);

      // Watchdog bumps Lease Epoch to 2 for Secondary
      const cp2 = plane.lifecycle.bumpLeaseEpoch({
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
          plane.lifecycle.bumpLeaseEpoch({
            nextHolderId: "coord-tertiary",
            tier: "secondary",
            expectedCurrentEpoch: 1,
          }),
        (err: unknown) =>
          err instanceof StaleLeaseEpochError &&
          err.expectedEpoch === 1 &&
          err.actualEpoch === 2,
      );

      // Revived stale Primary Coordinator (epoch 1) is fenced across ActiveLease operations
      assert.throws(
        () => lease1.checkActive(),
        (err: unknown) =>
          err instanceof StaleLeaseEpochError &&
          err.expectedEpoch === 1 &&
          err.actualEpoch === 2 &&
          err.holderId === "coord-secondary",
      );
      assert.throws(
        () => lease1.updateCoordinatorPane("w1:hijack"),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );
      await assert.rejects(
        () =>
          lease1.executeExternalWrite({
            precondition: {
              kind: "merge_pr",
              ticketId: "T-4",
              prNumber: pr.number,
              matchHeadCommit: "sha-ticket-4",
              baseBranch: "main",
              expectedBaseSha: "sha-main-0",
            },
            executeRemote() {
              gh.mergePr(pr.number, {
                method: "squash",
                matchHeadCommit: "sha-ticket-4",
              });
              const merged = gh.viewPr(pr.number);
              return {
                kind: "committed" as const,
                remoteRef: {
                  kind: "merge_pr" as const,
                  prNumber: pr.number,
                  mergeCommitSha: merged?.mergeCommitSha ?? "missing",
                  state: "MERGED" as const,
                },
              };
            },
          }),
        (err: unknown) => err instanceof StaleLeaseEpochError,
      );
      assert.equal(gh.viewPr(pr.number)?.state, "OPEN");

      // Active Secondary Coordinator (epoch 2) succeeds at merging under lease fence
      const lease2 = plane.lease(2, "coord-secondary");
      const mergeOutcome = await lease2.executeExternalWrite({
        precondition: {
          kind: "merge_pr",
          ticketId: "T-4",
          prNumber: pr.number,
          matchHeadCommit: "sha-ticket-4",
          baseBranch: "main",
          expectedBaseSha: "sha-main-0",
        },
        executeRemote() {
          const merged = gh.mergePr(pr.number, {
            method: "squash",
            matchHeadCommit: "sha-ticket-4",
          });
          assert.equal(merged.ok, true);
          const viewed = gh.viewPr(pr.number);
          return {
            kind: "committed" as const,
            remoteRef: {
              kind: "merge_pr" as const,
              prNumber: pr.number,
              mergeCommitSha: viewed?.mergeCommitSha ?? "missing",
              state: "MERGED" as const,
            },
          };
        },
      });
      assert.equal(mergeOutcome.active, true);
      assert.equal(gh.viewPr(pr.number)?.state, "MERGED");

      // Invalid non-positive / fractional epoch or blank holderId is rejected at boundary
      for (const badEpoch of [0, -1, 1.5]) {
        assert.throws(
          () => plane.lease(badEpoch, "coord-secondary"),
          (err: unknown) => err instanceof CheckpointValidationError,
        );
      }
      assert.throws(
        () => plane.lease(2, "   "),
        (err: unknown) => err instanceof CheckpointValidationError,
      );
      assert.throws(
        () =>
          plane.lifecycle.bumpLeaseEpoch({
            nextHolderId: "coord-bad-epoch",
            tier: "secondary",
            expectedCurrentEpoch: 0,
          }),
        (err: unknown) => err instanceof CheckpointValidationError,
      );
      assert.throws(
        () =>
          plane.lifecycle.bumpLeaseEpoch({
            nextHolderId: "  ",
            tier: "secondary",
          }),
        (err: unknown) => err instanceof CheckpointValidationError,
      );
      assert.throws(
        () =>
          plane.lifecycle.bumpLeaseEpoch({
            nextHolderId: "coord-bad-pane",
            tier: "secondary",
            paneId: " ",
          }),
        (err: unknown) => err instanceof CheckpointValidationError,
      );

      // Watchdog bumps epoch to 3 when Secondary exhausts and pauses run cleanly
      const cp3 = plane.lifecycle.bumpLeaseEpoch({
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
      assert.equal(plane.inspect.checkpoint().leaseEpoch, 3);

      // Paused status gates ActiveLease without rewriting updatedAt
      const pausedAt = cp3.updatedAt;
      const pausedLease3 = plane.lease(3, "watchdog");
      const pausedCheck = pausedLease3.checkActive();
      assert.equal(pausedCheck.active, false);
      if (!pausedCheck.active) {
        assert.equal(pausedCheck.status, "paused");
        assert.equal(pausedCheck.code, "run_paused");
        assert.equal(
          pausedCheck.reason,
          "Secondary Coordinator hit hard quota exhaustion",
        );
        assert.equal(pausedCheck.checkpoint.updatedAt, pausedAt);
      }

      // Bumping while staying paused preserves existing pauseReason
      const cp4 = plane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "watchdog-still-paused",
        tier: "secondary",
        expectedCurrentEpoch: 3,
      });
      assert.equal(cp4.leaseEpoch, 4);
      assert.equal(cp4.status, "paused");
      assert.equal(cp4.pauseReason?.code, "secondary_coordinator_exhausted");

      // Transitioning from paused back to running without a new pauseReason clears stale pauseReason
      const cp5 = plane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-resumed",
        tier: "primary",
        expectedCurrentEpoch: 4,
        status: "running",
      });
      assert.equal(cp5.leaseEpoch, 5);
      assert.equal(cp5.status, "running");
      assert.equal(cp5.pauseReason, undefined);
      assert.equal("pauseReason" in cp5, false);
      const reloadedResumed: RunCheckpoint = plane.inspect.checkpoint();
      assert.equal(reloadedResumed.status, "running");
      assert.equal(reloadedResumed.pauseReason, undefined);
      assert.equal("pauseReason" in reloadedResumed, false);

      // Transitioning from paused to failed via bumpLeaseEpoch clears stale pauseReason and gates ActiveLease
      plane.lifecycle.bumpLeaseEpoch({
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
      const cp7 = plane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-failed",
        tier: "primary",
        expectedCurrentEpoch: 6,
        status: "failed",
      });
      assert.equal(cp7.status, "failed");
      assert.equal(cp7.pauseReason, undefined);
      assert.equal("pauseReason" in cp7, false);

      const failedCheck = plane.lease(7, "coord-failed").checkActive();
      assert.equal(failedCheck.active, false);
      if (!failedCheck.active) {
        assert.equal(failedCheck.status, "failed");
        assert.equal(failedCheck.code, "run_not_running");
        assert.equal(failedCheck.checkpoint.updatedAt, cp7.updatedAt);
      }
    } finally {
      temp.cleanup();
    }
  });
});
