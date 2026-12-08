import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { LiveCommandRunner } from "../src/adapters/live/runner.ts";
import { type CliIo, runCli } from "../src/cli.ts";
import {
  installLinearMode,
  loadInstallManifest,
  resolveDefaultManifestPath,
  uninstallLinearMode,
  upgradeLinearMode,
} from "../src/install/installer.ts";
import {
  type InteractiveInputStream,
  selectAgentsInteractively,
} from "../src/install/selector.ts";
import {
  detectInstalledAgents,
  getAgentSkillTargetSpec,
  resolveTargetIds,
} from "../src/install/targets.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createFakeWhichRunner(
  installedClis: Readonly<Record<string, string>>,
): LiveCommandRunner {
  return (command, args) => {
    if (command === "which") {
      const target = args[0] ?? "";
      const resolved = installedClis[target];
      if (resolved !== undefined) {
        return {
          ok: true,
          exitCode: 0,
          stdout: `${resolved}\n`,
          stderr: "",
          timedOut: false,
        };
      }
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "not found",
        timedOut: false,
      };
    }
    return {
      ok: true,
      exitCode: 0,
      stdout: "1.0.0\n",
      stderr: "",
      timedOut: false,
    };
  };
}

function createFakeInteractiveStream(options: {
  readonly isTTY: boolean;
  readonly rawModeSupported: boolean;
}) {
  const emitter = new EventEmitter();
  const rawModeCalls: boolean[] = [];
  let paused = false;
  let resumed = false;

  const stream: InteractiveInputStream = {
    isTTY: options.isTTY,
    ...(options.rawModeSupported
      ? {
          setRawMode(mode: boolean) {
            rawModeCalls.push(mode);
          },
        }
      : {}),
    resume() {
      resumed = true;
      paused = false;
    },
    pause() {
      paused = true;
    },
    on(event, listener) {
      emitter.on(event, listener);
    },
    off(event, listener) {
      emitter.off(event, listener);
    },
  };

  return {
    stream,
    emitChunk: (chunk: string | Buffer) => emitter.emit("data", chunk),
    rawModeCalls,
    getState: () => ({ resumed, paused }),
  };
}

function createCapturedCliIo(overrides: Partial<CliIo> = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    ...overrides,
  };
  return {
    io,
    getStdout: () => stdout.join(""),
    getStderr: () => stderr.join(""),
  };
}

function runGitChecked(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Linear Mode Test",
      GIT_AUTHOR_EMAIL: "test@linear-mode.local",
      GIT_COMMITTER_NAME: "Linear Mode Test",
      GIT_COMMITTER_EMAIL: "test@linear-mode.local",
    },
  });
  assert.equal(
    res.status,
    0,
    `git ${args.join(" ")} failed: ${res.stderr || res.stdout}`,
  );
  return res.stdout.trim();
}

function createFixtureSkillRepo(dir: string, extraSkills: readonly string[] = []): void {
  mkdirSync(join(dir, "skills/linear-mode"), { recursive: true });
  mkdirSync(join(dir, "skills/setup-linear-mode"), { recursive: true });
  mkdirSync(join(dir, "skills/linear-retro"), { recursive: true });
  mkdirSync(join(dir, "skills/not-a-skill"), { recursive: true });
  mkdirSync(join(dir, "bin"), { recursive: true });

  writeFileSync(
    join(dir, "skills/linear-mode/SKILL.md"),
    "---\nname: linear-mode\n---\n# Linear Mode\n",
  );
  writeFileSync(
    join(dir, "skills/setup-linear-mode/SKILL.md"),
    "---\nname: setup-linear-mode\n---\n# Setup\n",
  );
  writeFileSync(
    join(dir, "skills/linear-retro/SKILL.md"),
    "---\nname: linear-retro\n---\n# Retro\n",
  );
  writeFileSync(join(dir, "skills/README.txt"), "ignore non-dir\n");
  for (const extra of extraSkills) {
    mkdirSync(join(dir, "skills", extra, "nested"), { recursive: true });
    writeFileSync(
      join(dir, "skills", extra, "SKILL.md"),
      `---\nname: ${extra}\n---\n# ${extra}\n`,
    );
    writeFileSync(join(dir, "skills", extra, "nested/ref.md"), "ref\n");
  }
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "linear-mode", private: true }),
  );
  writeFileSync(
    join(dir, "bin/linear-mode.ts"),
    `#!/usr/bin/env node\nimport { runCli } from ${JSON.stringify(join(REPO_ROOT, "src/cli.ts"))};\nconst r = await runCli(process.argv.slice(2));\nprocess.exitCode = r.exitCode;\n`,
  );
}

function createBareAndWorkingRemoteRepos(rootDir: string) {
  const bareDir = join(rootDir, "remote.git");
  const seedDir = join(rootDir, "seed");
  const managedDir = join(rootDir, "managed");
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });
  runGitChecked(bareDir, ["init", "--bare", "-b", "main"]);
  runGitChecked(seedDir, ["init", "-b", "main"]);
  createFixtureSkillRepo(seedDir);
  runGitChecked(seedDir, ["add", "."]);
  runGitChecked(seedDir, ["commit", "-m", "initial skills"]);
  runGitChecked(seedDir, ["remote", "add", "origin", bareDir]);
  runGitChecked(seedDir, ["push", "-u", "origin", "main"]);
  runGitChecked(rootDir, ["clone", "--branch", "main", bareDir, managedDir]);
  return { bareDir, seedDir, managedDir };
}

describe("Agent detection and target resolution", () => {
  it("detects installed Agents via CLI and home directories without false-positive Gemini for Antigravity", async () => {
    const home = makeTempDir("lm-detect-home-");
    const project = makeTempDir("lm-detect-proj-");
    try {
      mkdirSync(join(home, ".claude"), { recursive: true });
      mkdirSync(join(home, ".gemini/config"), { recursive: true });
      mkdirSync(join(home, ".agents"), { recursive: true });

      const detected = await detectInstalledAgents({
        homeDir: home,
        projectDir: project,
        runner: createFakeWhichRunner({
          claude: "/usr/local/bin/claude",
          codex: "/usr/local/bin/codex",
        }),
      });

      const byId = new Map(detected.map((entry) => [entry.id, entry]));
      assert.deepEqual(byId.get("claude")?.detectedBy, ["cli", "dir"]);
      assert.equal(byId.get("claude")?.cliPath, "/usr/local/bin/claude");
      assert.deepEqual(byId.get("codex")?.detectedBy, ["cli"]);
      assert.deepEqual(byId.get("agy")?.detectedBy, ["dir"]);
      assert.equal(byId.get("gemini")?.detected, false);
      assert.deepEqual(byId.get("agents")?.detectedBy, ["dir"]);
      assert.equal(byId.get("cursor")?.detected, false);

      assert.equal(
        byId.get("agy")?.globalSkillsDir,
        join(home, ".gemini/config/skills"),
      );
      assert.equal(
        byId.get("agy")?.projectSkillsDir,
        join(project, ".agents/skills"),
      );

      const resolvedAliases = resolveTargetIds(
        ["claude-code", "antigravity", "agent-skills"],
        detected,
      );
      assert.deepEqual(resolvedAliases, {
        ok: true,
        targets: ["claude", "agy", "agents"],
      });

      const resolvedDetected = resolveTargetIds(["detected"], detected);
      assert.deepEqual(resolvedDetected, {
        ok: true,
        targets: ["claude", "codex", "agy", "agents"],
      });

      const resolvedAll = resolveTargetIds(["all"], detected);
      assert.equal(resolvedAll.ok, true);
      if (resolvedAll.ok) {
        assert.equal(resolvedAll.targets.length, 8);
      }

      const invalid = resolveTargetIds(["unknown-agent"], detected);
      assert.equal(invalid.ok, false);
      const empty = resolveTargetIds([], detected);
      assert.equal(empty.ok, false);
      assert.equal(getAgentSkillTargetSpec("claude").displayName, "Claude Code");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("Interactive Agent selector (raw mode, line mode, and non-TTY)", () => {
  it("supports raw-mode keyboard navigation, toggling, empty guard, all-toggle, and cancel", async () => {
    const home = makeTempDir("lm-sel-home-");
    try {
      mkdirSync(join(home, ".claude"), { recursive: true });
      const detected = await detectInstalledAgents({
        homeDir: home,
        runner: createFakeWhichRunner({}),
      });

      const raw = createFakeInteractiveStream({
        isTTY: true,
        rawModeSupported: true,
      });
      const out: string[] = [];
      const pending = selectAgentsInteractively({
        detected,
        scope: "global",
        homeDir: home,
        stdin: raw.stream,
        stdout: (text) => out.push(text),
      });

      // Deselect claude (index 0) and try submitting empty -> warning notice
      raw.emitChunk(" ");
      raw.emitChunk("\r");
      // Toggle all on, then back to detected, move down to codex (1) and cursor (2), toggle with Space and number key
      raw.emitChunk("a");
      raw.emitChunk("a");
      raw.emitChunk("\u001b[B");
      raw.emitChunk(" ");
      raw.emitChunk("k");
      raw.emitChunk("\u001b[A");
      raw.emitChunk("4");
      raw.emitChunk("x"); // noop
      raw.emitChunk(Buffer.from("\r", "utf8"));

      const res = await pending;
      assert.deepEqual(res, {
        ok: true,
        selected: ["claude", "codex", "agy"],
        interactive: true,
      });
      assert.deepEqual(raw.rawModeCalls, [true, false]);
      assert.equal(raw.getState().paused, true);
      assert.ok(out.join("").includes("Select at least one Agent"));

      // Coalesced raw chunk regression (e.g. fast typing or SSH packet batching: Down + Space + '3' + Enter)
      const coalesced = createFakeInteractiveStream({
        isTTY: true,
        rawModeSupported: true,
      });
      const coalescedPromise = selectAgentsInteractively({
        detected,
        scope: "global",
        homeDir: home,
        stdin: coalesced.stream,
        stdout: () => {},
      });
      coalesced.emitChunk("\u001b[B 3\r");
      assert.deepEqual(await coalescedPromise, {
        ok: true,
        selected: ["claude", "codex", "cursor"],
        interactive: true,
      });

      // Cancel flow with q
      const cancelStream = createFakeInteractiveStream({
        isTTY: true,
        rawModeSupported: true,
      });
      const cancelPromise = selectAgentsInteractively({
        detected,
        scope: "project",
        homeDir: home,
        stdin: cancelStream.stream,
        stdout: () => {},
      });
      cancelStream.emitChunk("q");
      assert.deepEqual(await cancelPromise, { ok: false, cancelled: true });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("supports line-mode fallback and non-TTY automatic defaults", async () => {
    const home = makeTempDir("lm-line-home-");
    try {
      const detected = await detectInstalledAgents({
        homeDir: home,
        runner: createFakeWhichRunner({}),
      });

      // Non-TTY falls back to shared agents when nothing detected
      const nonTty = await selectAgentsInteractively({
        detected,
        scope: "global",
        homeDir: home,
        stdout: () => {},
      });
      assert.deepEqual(nonTty, {
        ok: true,
        selected: ["agents"],
        interactive: false,
      });

      // Line mode: invalid input then valid number + alias
      const lineTty = createFakeInteractiveStream({
        isTTY: true,
        rawModeSupported: false,
      });
      const out: string[] = [];
      const linePromise = selectAgentsInteractively({
        detected,
        scope: "global",
        homeDir: home,
        initialSelected: ["claude"],
        stdin: lineTty.stream,
        stdout: (text) => out.push(text),
      });
      lineTty.emitChunk("bogus\n");
      await new Promise((r) => setTimeout(r, 10));
      lineTty.emitChunk("1, antigravity\n");
      assert.deepEqual(await linePromise, {
        ok: true,
        selected: ["claude", "agy"],
        interactive: true,
      });
      assert.ok(out.join("").includes('Unknown selection "bogus"'));

      // Line mode empty enter accepts defaults, and q cancels
      const defaultTty = createFakeInteractiveStream({
        isTTY: true,
        rawModeSupported: false,
      });
      const defaultPromise = selectAgentsInteractively({
        detected,
        scope: "global",
        homeDir: home,
        initialSelected: ["codex"],
        stdin: defaultTty.stream,
        stdout: () => {},
      });
      defaultTty.emitChunk("\n");
      assert.deepEqual(await defaultPromise, {
        ok: true,
        selected: ["codex"],
        interactive: true,
      });

      const cancelTty = createFakeInteractiveStream({
        isTTY: true,
        rawModeSupported: false,
      });
      const cancelPromise = selectAgentsInteractively({
        detected,
        scope: "global",
        homeDir: home,
        stdin: cancelTty.stream,
        stdout: () => {},
      });
      cancelTty.emitChunk("quit\n");
      assert.deepEqual(await cancelPromise, { ok: false, cancelled: true });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Skill installer (symlink, copy, conflicts, project dedup, CLI shim)", () => {
  it("installs symlinks + executable CLI shim + manifest idempotently and protects unmanaged targets", () => {
    const root = makeTempDir("lm-inst-");
    const home = join(root, "home");
    const repo = join(root, "repo");
    const binDir = join(home, ".local/bin");
    try {
      mkdirSync(home, { recursive: true });
      createFixtureSkillRepo(repo);

      const first = installLinearMode({
        repoRoot: repo,
        agents: ["claude", "agy"],
        homeDir: home,
        binDir,
        env: { HOME: home, PATH: "/usr/bin:/bin" },
        now: () => new Date("2026-12-07T00:00:00.000Z"),
      });
      assert.equal(first.ok, true);
      if (!first.ok) {
        return;
      }
      assert.equal(first.conflicts.length, 0);
      assert.equal(first.records.length, 6);
      assert.ok(first.records.every((rec) => rec.status === "installed"));
      assert.equal(first.shim?.status, "installed");
      assert.equal(first.shim?.pathConfigured, false);

      const claudeLink = join(home, ".claude/skills/linear-mode");
      assert.equal(lstatSync(claudeLink).isSymbolicLink(), true);
      assert.equal(
        resolve(dirname(claudeLink), readlinkSync(claudeLink)),
        resolve(repo, "skills/linear-mode"),
      );

      // Verify generated CLI shim actually runs
      const shimRun = spawnSync(join(binDir, "linear-mode"), ["--help"], {
        encoding: "utf8",
      });
      assert.equal(shimRun.status, 0, shimRun.stderr);
      assert.ok(shimRun.stdout.includes("install"));
      assert.ok(shimRun.stdout.includes("upgrade"));

      // Manifest persisted cleanly
      const manifestPath = resolveDefaultManifestPath(home);
      const manifest = loadInstallManifest(manifestPath);
      assert.deepEqual(manifest?.agents, ["claude", "agy"]);
      assert.equal(manifest?.mode, "symlink");

      // Re-run is completely idempotent
      const second = installLinearMode({
        repoRoot: repo,
        agents: ["claude", "agy"],
        homeDir: home,
        binDir,
        env: { HOME: home, PATH: `${binDir}:/usr/bin` },
      });
      assert.equal(second.ok, true);
      if (second.ok) {
        assert.ok(second.records.every((rec) => rec.status === "unchanged"));
        assert.equal(second.shim?.status, "unchanged");
        assert.equal(second.shim?.pathConfigured, true);
      }

      // Unmanaged directory + unmanaged symlink + unmanaged shim conflict without --force
      const cursorSkillDir = join(home, ".cursor/skills/linear-mode");
      mkdirSync(cursorSkillDir, { recursive: true });
      writeFileSync(join(cursorSkillDir, "custom.md"), "mine");
      const codexSkillLink = join(home, ".codex/skills/linear-mode");
      mkdirSync(dirname(codexSkillLink), { recursive: true });
      const foreignDir = join(root, "foreign-custom");
      mkdirSync(foreignDir, { recursive: true });
      symlinkSync(foreignDir, codexSkillLink, "dir");
      writeFileSync(join(binDir, "linear-mode"), "#!/bin/sh\necho custom\n");

      const conflicted = installLinearMode({
        repoRoot: repo,
        agents: ["cursor", "codex"],
        skills: ["linear-mode"],
        homeDir: home,
        binDir,
        env: { HOME: home },
      });
      assert.equal(conflicted.ok, true);
      if (conflicted.ok) {
        assert.equal(conflicted.conflicts.length, 3);
        assert.equal(conflicted.manifestPath, undefined);
      }

      // With --force, all conflicts are replaced cleanly
      const forced = installLinearMode({
        repoRoot: repo,
        agents: ["cursor", "codex"],
        skills: ["linear-mode"],
        homeDir: home,
        binDir,
        force: true,
        env: { HOME: home },
      });
      assert.equal(forced.ok, true);
      if (forced.ok) {
        assert.equal(forced.conflicts.length, 0);
        assert.ok(forced.records.every((rec) => rec.status === "updated"));
        assert.equal(forced.shim?.status, "updated");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports copy mode change tracking, project scope deduplication, and validation errors", () => {
    const root = makeTempDir("lm-copy-");
    const home = join(root, "home");
    const project = join(root, "project");
    const repo = join(root, "repo");
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(project, { recursive: true });
      createFixtureSkillRepo(repo, ["extra-skill"]);

      // Project scope deduplicates shared .agents/skills path across codex + agy + agents
      const copyFirst = installLinearMode({
        repoRoot: repo,
        agents: ["codex", "agy", "agents"],
        scope: "project",
        projectDir: project,
        homeDir: home,
        mode: "copy",
        skills: ["extra-skill"],
      });
      assert.equal(copyFirst.ok, true);
      if (!copyFirst.ok) {
        return;
      }
      assert.equal(copyFirst.shim, undefined);
      assert.equal(copyFirst.manifestPath, undefined);
      assert.equal(copyFirst.records.length, 3);
      assert.ok(copyFirst.records.every((rec) => rec.status === "installed"));
      assert.equal(
        existsSync(join(project, ".agents/skills/extra-skill/nested/ref.md")),
        true,
      );

      // Repeat copy is unchanged
      const copyRepeat = installLinearMode({
        repoRoot: repo,
        agents: ["agents"],
        scope: "project",
        projectDir: project,
        homeDir: home,
        mode: "copy",
        skills: ["extra-skill"],
      });
      assert.equal(copyRepeat.ok, true);
      if (copyRepeat.ok) {
        assert.equal(copyRepeat.records[0]?.status, "unchanged");
      }

      // Modify source file -> copy detects hash change and updates
      writeFileSync(
        join(repo, "skills/extra-skill/nested/ref.md"),
        "updated-ref\n",
      );
      const copyUpdated = installLinearMode({
        repoRoot: repo,
        agents: ["agents"],
        scope: "project",
        projectDir: project,
        homeDir: home,
        mode: "copy",
        skills: ["extra-skill"],
      });
      assert.equal(copyUpdated.ok, true);
      if (copyUpdated.ok) {
        assert.equal(copyUpdated.records[0]?.status, "updated");
        assert.equal(
          readFileSync(
            join(project, ".agents/skills/extra-skill/nested/ref.md"),
            "utf8",
          ),
          "updated-ref\n",
        );
      }

      // Switching managed copy -> symlink automatically replaces without --force
      const toSymlink = installLinearMode({
        repoRoot: repo,
        agents: ["agents"],
        scope: "project",
        projectDir: project,
        homeDir: home,
        mode: "symlink",
        skills: ["extra-skill"],
      });
      assert.equal(toSymlink.ok, true);
      if (toSymlink.ok) {
        assert.equal(toSymlink.records[0]?.status, "updated");
      }

      // Switching managed symlink -> copy automatically replaces without --force
      const backToCopy = installLinearMode({
        repoRoot: repo,
        agents: ["agents"],
        scope: "project",
        projectDir: project,
        homeDir: home,
        mode: "copy",
        skills: ["extra-skill"],
      });
      assert.equal(backToCopy.ok, true);
      if (backToCopy.ok) {
        assert.equal(backToCopy.records[0]?.status, "updated");
      }

      // Unmanaged file conflict in copy mode
      const fileConflictPath = join(project, ".claude/skills/extra-skill");
      mkdirSync(dirname(fileConflictPath), { recursive: true });
      writeFileSync(fileConflictPath, "not-a-dir");
      const fileConflict = installLinearMode({
        repoRoot: repo,
        agents: ["claude"],
        scope: "project",
        projectDir: project,
        homeDir: home,
        mode: "copy",
        skills: ["extra-skill"],
      });
      assert.equal(fileConflict.ok, true);
      if (fileConflict.ok) {
        assert.equal(fileConflict.conflicts.length, 1);
      }

      // Validation errors
      assert.equal(
        installLinearMode({ repoRoot: repo, agents: [] }).ok,
        false,
      );
      assert.equal(
        installLinearMode({ repoRoot: join(root, "empty"), agents: ["claude"] })
          .ok,
        false,
      );
      assert.equal(
        installLinearMode({
          repoRoot: repo,
          agents: ["claude"],
          skills: ["does-not-exist"],
        }).ok,
        false,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

type InstalledFixtureCtx = {
  readonly home: string;
  readonly repo: string;
  readonly binDir: string;
  readonly manifestPath: string;
};

function setupInstalledFixture(
  root: string,
  mode: "symlink" | "copy",
  agents: readonly ("claude" | "agy" | "codex")[],
): InstalledFixtureCtx {
  const home = join(root, "home");
  const repo = join(root, "repo");
  const binDir = join(home, ".local/bin");
  mkdirSync(home, { recursive: true });
  createFixtureSkillRepo(repo);
  const installed = installLinearMode({
    repoRoot: repo,
    agents,
    mode,
    homeDir: home,
    binDir,
    env: { HOME: home },
  });
  assert.equal(installed.ok, true);
  return {
    home,
    repo,
    binDir,
    manifestPath: resolveDefaultManifestPath(home, { HOME: home }),
  };
}

function withInstalledFixture(
  mode: "symlink" | "copy",
  agents: readonly ("claude" | "agy" | "codex")[],
  run: (ctx: InstalledFixtureCtx) => void,
): void {
  const root = makeTempDir("lm-uninst-");
  try {
    run(setupInstalledFixture(root, mode, agents));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function withInstalledFixtureAsync(
  mode: "symlink" | "copy",
  agents: readonly ("claude" | "agy" | "codex")[],
  run: (ctx: InstalledFixtureCtx) => Promise<void>,
): Promise<void> {
  const root = makeTempDir("lm-uninst-");
  try {
    await run(setupInstalledFixture(root, mode, agents));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Managed-only uninstall engine", () => {
  it("removes managed symlinks, shim, and manifest in global scope with zero writes on dry-run", () => {
    withInstalledFixture("symlink", ["claude", "agy"], (ctx) => {
      const env = { HOME: ctx.home };
      const dry = uninstallLinearMode({ homeDir: ctx.home, env, dryRun: true });
      assert.equal(dry.ok, true);
      if (!dry.ok) {
        return;
      }
      assert.equal(dry.records.length, 6);
      assert.ok(dry.records.every((rec) => rec.status === "would_remove"));
      assert.equal(dry.shim?.status, "would_remove");
      assert.equal(dry.manifestRemoved, false);
      assert.ok(existsSync(ctx.manifestPath));
      assert.ok(existsSync(join(ctx.binDir, "linear-mode")));
      assert.ok(lstatSync(join(ctx.home, ".claude/skills/linear-mode")).isSymbolicLink());

      const real = uninstallLinearMode({ homeDir: ctx.home, env });
      assert.equal(real.ok, true);
      if (!real.ok) {
        return;
      }
      assert.ok(real.records.every((rec) => rec.status === "removed"));
      assert.equal(real.shim?.status, "removed");
      assert.equal(real.manifestRemoved, true);
      assert.equal(existsSync(ctx.manifestPath), false);
      assert.equal(existsSync(join(ctx.binDir, "linear-mode")), false);
      assert.equal(existsSync(join(ctx.home, ".claude/skills/linear-mode")), false);

      const again = uninstallLinearMode({
        homeDir: ctx.home,
        env,
        agents: ["claude"],
        skills: ["linear-mode"],
      });
      assert.equal(again.ok && again.records[0]?.status, "absent");
    });
  });

  it("removes managed copies, keeps the shim with keepBin, skips unmanaged paths, and cleans the manifest", () => {
    withInstalledFixture("copy", ["claude"], (ctx) => {
      const env = { HOME: ctx.home };
      const skillsDir = join(ctx.home, ".claude/skills");
      rmSync(join(skillsDir, "linear-retro"), { recursive: true });
      mkdirSync(join(skillsDir, "linear-retro"));
      writeFileSync(join(skillsDir, "linear-retro/mine.txt"), "mine");
      rmSync(join(skillsDir, "setup-linear-mode"), { recursive: true });
      writeFileSync(join(skillsDir, "setup-linear-mode"), "file");

      const result = uninstallLinearMode({
        homeDir: ctx.home,
        env,
        keepBin: true,
      });
      assert.equal(result.ok, true);
      if (!result.ok) {
        return;
      }
      const byName = Object.fromEntries(
        result.records.map((rec) => [rec.skill, rec.status]),
      );
      assert.deepEqual(byName, {
        "linear-mode": "removed",
        "linear-retro": "skipped_unmanaged",
        "setup-linear-mode": "skipped_unmanaged",
      });
      assert.equal(result.shim, undefined);
      assert.equal(result.manifestRemoved, true);
      assert.equal(existsSync(ctx.manifestPath), false);
      assert.ok(existsSync(join(skillsDir, "linear-retro/mine.txt")));
      assert.ok(existsSync(join(ctx.binDir, "linear-mode")));
    });
  });

  it("skips an unmanaged CLI binary and foreign symlinks while a manifest-less run needs agents", () => {
    withInstalledFixture("symlink", ["claude"], (ctx) => {
      const env = { HOME: ctx.home };
      const foreign = join(ctx.home, "foreign");
      mkdirSync(foreign);
      const link = join(ctx.home, ".claude/skills/linear-mode");
      rmSync(link);
      symlinkSync(foreign, link, "dir");
      writeFileSync(join(ctx.binDir, "linear-mode"), "#!/bin/sh\necho mine\n");
      rmSync(ctx.manifestPath);

      const none = uninstallLinearMode({ homeDir: ctx.home, env });
      assert.equal(none.ok, false);
      assert.equal(!none.ok && none.reason, "no_agents_selected");

      const result = uninstallLinearMode({
        homeDir: ctx.home,
        env,
        agents: ["claude"],
      });
      assert.equal(result.ok, true);
      if (!result.ok) {
        return;
      }
      assert.deepEqual(
        result.records.map((rec) => [rec.skill, rec.status]),
        [["linear-retro", "removed"], ["setup-linear-mode", "removed"]],
      );
      assert.ok(lstatSync(link).isSymbolicLink());
      assert.equal(result.manifestPath, undefined);
    });
  });

  it("leaves an unmanaged CLI binary untouched while removing managed skills and manifest", () => {
    withInstalledFixture("symlink", ["claude"], (ctx) => {
      writeFileSync(join(ctx.binDir, "linear-mode"), "#!/bin/sh\necho mine\n");
      const result = uninstallLinearMode({
        homeDir: ctx.home,
        env: { HOME: ctx.home },
      });
      assert.equal(result.ok && result.shim?.status, "skipped_unmanaged");
      assert.equal(result.ok && result.manifestRemoved, true);
      assert.equal(
        readFileSync(join(ctx.binDir, "linear-mode"), "utf8"),
        "#!/bin/sh\necho mine\n",
      );
    });
  });

  it("updates the manifest for partial agent uninstall and preserves it for skill subsets", () => {
    withInstalledFixture("symlink", ["claude", "agy"], (ctx) => {
      const env = { HOME: ctx.home };
      const subset = uninstallLinearMode({
        homeDir: ctx.home,
        env,
        skills: ["linear-retro"],
        now: () => new Date("2026-12-08T00:00:00.000Z"),
      });
      assert.equal(subset.ok && subset.manifestRemoved, false);
      assert.equal(subset.ok && subset.manifestUpdated, false);
      assert.equal(subset.ok && subset.shim, undefined);
      assert.equal(loadInstallManifest(ctx.manifestPath)?.agents.length, 2);

      const partial = uninstallLinearMode({
        homeDir: ctx.home,
        env,
        agents: ["claude"],
        now: () => new Date("2026-12-08T00:00:00.000Z"),
      });
      assert.equal(partial.ok && partial.manifestUpdated, true);
      assert.equal(partial.ok && partial.shim, undefined);
      const manifest = loadInstallManifest(ctx.manifestPath);
      assert.deepEqual(manifest?.agents, ["agy"]);
      assert.equal(manifest?.updatedAt, "2026-12-08T00:00:00.000Z");
      assert.ok(existsSync(join(ctx.binDir, "linear-mode")));
    });
  });

  it("deduplicates shared project targets and never touches the global shim or manifest", () => {
    withInstalledFixture("copy", ["codex"], (ctx) => {
      const project = join(ctx.home, "proj");
      const repo = join(ctx.home, "repo2");
      createFixtureSkillRepo(repo);
      const agents = ["codex", "agy"] as const;
      const installed = installLinearMode({
        repoRoot: repo,
        agents,
        scope: "project",
        projectDir: project,
        mode: "copy",
        homeDir: ctx.home,
      });
      assert.equal(installed.ok, true);

      const result = uninstallLinearMode({
        scope: "project",
        projectDir: project,
        homeDir: ctx.home,
        agents,
      });
      assert.equal(result.ok, true);
      if (!result.ok) {
        return;
      }
      assert.equal(result.records.length, 6);
      assert.deepEqual(
        result.records.map((rec) => rec.status),
        ["removed", "removed", "removed", "removed", "removed", "removed"],
      );
      assert.equal(result.shim, undefined);
      assert.equal(result.manifestRemoved, false);
      assert.equal(existsSync(join(project, ".agents/skills/linear-mode")), false);
      assert.ok(existsSync(ctx.manifestPath));
      assert.ok(existsSync(join(ctx.binDir, "linear-mode")));
    });
  });

  it("preserves foreign and unknown-origin dangling symlinks, and removes manifest-matched dangling ones", () => {
    withInstalledFixture("symlink", ["claude"], (ctx) => {
      const skillsDir = join(ctx.home, ".claude/skills");
      const foreignSkill = join(ctx.home, "other-repo/skills/linear-retro");
      mkdirSync(foreignSkill, { recursive: true });
      writeFileSync(join(foreignSkill, "SKILL.md"), "# foreign skill\n");
      rmSync(join(skillsDir, "linear-retro"));
      symlinkSync(foreignSkill, join(skillsDir, "linear-retro"), "dir");

      // Manifest-matched dangling symlink: remove the installed repo skill target itself.
      rmSync(join(ctx.repo, "skills/setup-linear-mode"), { recursive: true });

      // Unknown-origin dangling symlink with /skills/<name> suffix must fail closed.
      rmSync(join(skillsDir, "linear-mode"));
      symlinkSync(
        join(ctx.home, "gone/skills/linear-mode"),
        join(skillsDir, "linear-mode"),
        "dir",
      );

      const result = uninstallLinearMode({
        homeDir: ctx.home,
        env: { HOME: ctx.home },
      });
      assert.equal(result.ok, true);
      if (!result.ok) {
        return;
      }
      const byName = Object.fromEntries(
        result.records.map((rec) => [rec.skill, rec.status]),
      );
      assert.deepEqual(byName, {
        "linear-mode": "skipped_unmanaged",
        "linear-retro": "skipped_unmanaged",
        "setup-linear-mode": "removed",
      });
      assert.ok(lstatSync(join(skillsDir, "linear-retro")).isSymbolicLink());
      assert.ok(lstatSync(join(skillsDir, "linear-mode")).isSymbolicLink());
      assert.equal(existsSync(join(skillsDir, "setup-linear-mode")), false);
      assert.equal(result.manifestRemoved, true);
      assert.equal(result.shim?.status, "removed");
      assert.equal(existsSync(join(ctx.binDir, "linear-mode")), false);
    });
  });

  it("verifies Linear Mode checkout provenance and rejects foreign repos with matching /skills/<name> suffix", () => {
    const root = makeTempDir("lm-prov-repo-");
    try {
      const home = join(root, "home");
      const skillsDir = join(home, ".claude/skills");
      mkdirSync(skillsDir, { recursive: true });

      const validRepo = join(root, "valid-lm");
      createFixtureSkillRepo(validRepo);
      writeFileSync(
        join(validRepo, "package.json"),
        JSON.stringify({ name: "linear-mode" }),
      );
      symlinkSync(
        join(validRepo, "skills/linear-mode"),
        join(skillsDir, "linear-mode"),
        "dir",
      );
      // Renamed symlink pointing to a different skill inside a valid checkout must fail closed.
      symlinkSync(
        join(validRepo, "skills/linear-mode"),
        join(skillsDir, "renamed-skill"),
        "dir",
      );

      const otherRepo = join(root, "other-repo");
      mkdirSync(join(otherRepo, "skills/other-skill"), { recursive: true });
      writeFileSync(join(otherRepo, "skills/other-skill/SKILL.md"), "# foreign\n");
      symlinkSync(
        join(otherRepo, "skills/other-skill"),
        join(skillsDir, "other-skill"),
        "dir",
      );

      const wrongPkgRepo = join(root, "wrong-pkg");
      createFixtureSkillRepo(wrongPkgRepo, ["wrong-pkg-skill"]);
      writeFileSync(
        join(wrongPkgRepo, "package.json"),
        JSON.stringify({ name: "other-tool" }),
      );
      symlinkSync(
        join(wrongPkgRepo, "skills/wrong-pkg-skill"),
        join(skillsDir, "wrong-pkg-skill"),
        "dir",
      );

      const badPkgRepo = join(root, "bad-pkg");
      createFixtureSkillRepo(badPkgRepo, ["bad-pkg-skill"]);
      writeFileSync(join(badPkgRepo, "package.json"), "{not-valid-json");
      symlinkSync(
        join(badPkgRepo, "skills/bad-pkg-skill"),
        join(skillsDir, "bad-pkg-skill"),
        "dir",
      );

      // Repo with bin/linear-mode.ts and skills/<name>/SKILL.md but missing package.json MUST fail closed.
      const missingPkgRepo = join(root, "missing-pkg");
      createFixtureSkillRepo(missingPkgRepo, ["missing-pkg-skill"]);
      rmSync(join(missingPkgRepo, "package.json"));
      symlinkSync(
        join(missingPkgRepo, "skills/missing-pkg-skill"),
        join(skillsDir, "missing-pkg-skill"),
        "dir",
      );

      // Repo where package.json is a directory (not a regular file) MUST fail closed.
      const dirPkgRepo = join(root, "dir-pkg");
      createFixtureSkillRepo(dirPkgRepo, ["dir-pkg-skill"]);
      rmSync(join(dirPkgRepo, "package.json"));
      mkdirSync(join(dirPkgRepo, "package.json"));
      symlinkSync(
        join(dirPkgRepo, "skills/dir-pkg-skill"),
        join(skillsDir, "dir-pkg-skill"),
        "dir",
      );

      symlinkSync(
        "/nonexistent-linear-mode-origin/skills/unknown-root-dangling",
        join(skillsDir, "unknown-root-dangling"),
        "dir",
      );

      const result = uninstallLinearMode({
        homeDir: home,
        env: { HOME: home },
        agents: ["claude"],
        skills: [
          "linear-mode",
          "renamed-skill",
          "other-skill",
          "wrong-pkg-skill",
          "bad-pkg-skill",
          "missing-pkg-skill",
          "dir-pkg-skill",
          "unknown-root-dangling",
        ],
      });
      assert.equal(result.ok, true);
      if (!result.ok) {
        return;
      }
      const byName = Object.fromEntries(
        result.records.map((rec) => [rec.skill, rec.status]),
      );
      assert.deepEqual(byName, {
        "linear-mode": "removed",
        "renamed-skill": "skipped_unmanaged",
        "other-skill": "skipped_unmanaged",
        "wrong-pkg-skill": "skipped_unmanaged",
        "bad-pkg-skill": "skipped_unmanaged",
        "missing-pkg-skill": "skipped_unmanaged",
        "dir-pkg-skill": "skipped_unmanaged",
        "unknown-root-dangling": "skipped_unmanaged",
      });
      assert.equal(existsSync(join(skillsDir, "linear-mode")), false);
      for (const kept of [
        "renamed-skill",
        "other-skill",
        "wrong-pkg-skill",
        "bad-pkg-skill",
        "missing-pkg-skill",
        "dir-pkg-skill",
        "unknown-root-dangling",
      ]) {
        assert.ok(lstatSync(join(skillsDir, kept)).isSymbolicLink(), kept);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes dangling symlinks matching managed install homes across symlinked roots and ignores foreign sibling skills", () => {
    const root = makeTempDir("lm-prov-homes-");
    try {
      const realBase = join(root, "real-base");
      const aliasBase = join(root, "alias-base");
      mkdirSync(realBase, { recursive: true });
      symlinkSync(realBase, aliasBase, "dir");

      const home = join(realBase, "home");
      const binDir = join(home, ".local/bin");
      const claudeSkills = join(home, ".claude/skills");
      const agySkills = join(home, ".gemini/config/skills");
      const foreignDir = join(realBase, "other-repo/skills/foreign-skill");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(claudeSkills, { recursive: true });
      mkdirSync(agySkills, { recursive: true });
      mkdirSync(foreignDir, { recursive: true });
      writeFileSync(join(foreignDir, "SKILL.md"), "# foreign\n");
      writeFileSync(
        join(binDir, "linear-mode"),
        "#!/usr/bin/env sh\n# linear-mode-managed-shim\nexec node /tmp/x\n",
      );

      // Configured LINEAR_MODE_INSTALL_HOME via aliasBase while symlink targets realBase (canonicalization check).
      const installHomeAlias = join(aliasBase, "custom-install-home");
      const installHomeReal = join(realBase, "custom-install-home");
      const lmHome = join(realBase, "lm-home");
      const xdgData = join(realBase, "xdg-data");

      symlinkSync(
        join(installHomeReal, "skills/linear-mode"),
        join(claudeSkills, "linear-mode"),
        "dir",
      );
      symlinkSync(
        join(lmHome, "skills/setup-linear-mode"),
        join(claudeSkills, "setup-linear-mode"),
        "dir",
      );
      symlinkSync(
        join(xdgData, "linear-mode/skills/linear-retro"),
        join(claudeSkills, "linear-retro"),
        "dir",
      );
      symlinkSync(
        join(home, ".local/share/linear-mode/skills/default-home-skill"),
        join(claudeSkills, "default-home-skill"),
        "dir",
      );
      symlinkSync(foreignDir, join(claudeSkills, "foreign-skill"), "dir");
      symlinkSync(
        join(home, "gone/skills/unknown-dangling"),
        join(claudeSkills, "unknown-dangling"),
        "dir",
      );
      // Sibling agent holds only a foreign symlink -> must NOT block shim removal.
      symlinkSync(foreignDir, join(agySkills, "foreign-skill"), "dir");

      const env = {
        HOME: home,
        LINEAR_MODE_INSTALL_HOME: installHomeAlias,
        LINEAR_MODE_HOME: lmHome,
        XDG_DATA_HOME: xdgData,
      };
      const result = uninstallLinearMode({
        homeDir: home,
        env,
        agents: ["claude"],
      });
      assert.equal(result.ok, true);
      if (!result.ok) {
        return;
      }
      assert.deepEqual(
        result.records.map((rec) => [rec.skill, rec.status]),
        [
          ["default-home-skill", "removed"],
          ["linear-mode", "removed"],
          ["linear-retro", "removed"],
          ["setup-linear-mode", "removed"],
        ],
      );
      assert.ok(lstatSync(join(claudeSkills, "foreign-skill")).isSymbolicLink());
      assert.ok(lstatSync(join(claudeSkills, "unknown-dangling")).isSymbolicLink());
      assert.equal(result.shim?.status, "removed");
      assert.equal(existsSync(join(binDir, "linear-mode")), false);

      // Explicitly targeting the remaining foreign & unknown-dangling links fails closed.
      const explicit = uninstallLinearMode({
        homeDir: home,
        env,
        agents: ["claude"],
        skills: ["foreign-skill", "unknown-dangling"],
      });
      assert.equal(explicit.ok, true);
      if (!explicit.ok) {
        return;
      }
      assert.deepEqual(
        explicit.records.map((rec) => [rec.skill, rec.status]),
        [
          ["foreign-skill", "skipped_unmanaged"],
          ["unknown-dangling", "skipped_unmanaged"],
        ],
      );
      assert.ok(lstatSync(join(claudeSkills, "foreign-skill")).isSymbolicLink());
      assert.ok(lstatSync(join(claudeSkills, "unknown-dangling")).isSymbolicLink());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid skill names before any disk mutation", () => {
    withInstalledFixture("symlink", ["claude"], (ctx) => {
      for (const bad of ["", "   ", ".", "..", "../evil", "a/b", "a\\b"]) {
        const result = uninstallLinearMode({
          homeDir: ctx.home,
          env: { HOME: ctx.home },
          skills: ["linear-mode", bad],
        });
        assert.equal(result.ok, false);
        assert.equal(!result.ok && result.reason, "invalid_skill");
      }
      assert.ok(existsSync(ctx.manifestPath));
      assert.ok(existsSync(join(ctx.binDir, "linear-mode")));
      assert.ok(
        lstatSync(join(ctx.home, ".claude/skills/linear-mode")).isSymbolicLink(),
      );
    });
  });

  it("ignores unsafe skill names recorded in the manifest", () => {
    withInstalledFixture("symlink", ["claude"], (ctx) => {
      const manifest = JSON.parse(readFileSync(ctx.manifestPath, "utf8"));
      manifest.skills = ["../evil", "linear-mode"];
      writeFileSync(ctx.manifestPath, JSON.stringify(manifest));
      assert.deepEqual(loadInstallManifest(ctx.manifestPath)?.skills, [
        "linear-mode",
      ]);
    });
  });

  it("removes the managed shim on manifest-less global uninstall but keeps unmanaged binaries", () => {
    withInstalledFixture("symlink", ["claude"], (ctx) => {
      rmSync(ctx.manifestPath);
      const result = uninstallLinearMode({
        homeDir: ctx.home,
        env: { HOME: ctx.home },
        agents: ["claude"],
      });
      assert.equal(result.ok && result.shim?.status, "removed");
      assert.equal(existsSync(join(ctx.binDir, "linear-mode")), false);
    });
    withInstalledFixture("symlink", ["claude"], (ctx) => {
      rmSync(ctx.manifestPath);
      writeFileSync(join(ctx.binDir, "linear-mode"), "#!/bin/sh\necho mine\n");
      const result = uninstallLinearMode({
        homeDir: ctx.home,
        env: { HOME: ctx.home },
        agents: ["claude"],
      });
      assert.equal(result.ok && result.shim?.status, "skipped_unmanaged");
      assert.ok(existsSync(join(ctx.binDir, "linear-mode")));
    });
  });

  it("keeps the shim on manifest-less uninstall while another agent still holds managed skills", () => {
    withInstalledFixture("symlink", ["claude", "agy"], (ctx) => {
      rmSync(ctx.manifestPath);
      const result = uninstallLinearMode({
        homeDir: ctx.home,
        env: { HOME: ctx.home },
        agents: ["claude"],
      });
      assert.equal(result.ok && result.shim, undefined);
      assert.ok(existsSync(join(ctx.binDir, "linear-mode")));
    });
  });

  it("keeps the global shim on full manifest uninstall when another non-manifest global agent still holds managed skills", () => {
    withInstalledFixture("symlink", ["claude"], (ctx) => {
      const env = { HOME: ctx.home };
      const extraInstall = installLinearMode({
        repoRoot: ctx.repo,
        agents: ["agy"],
        mode: "symlink",
        homeDir: ctx.home,
        installBin: false,
        manifestPath: join(ctx.home, "non-default-manifest.json"),
        env,
      });
      assert.equal(extraInstall.ok, true);
      // A foreign symlink in a third agent must not be treated as managed ownership.
      const foreignDir = join(ctx.home, "other-repo/skills/linear-mode");
      mkdirSync(foreignDir, { recursive: true });
      writeFileSync(join(foreignDir, "SKILL.md"), "# foreign\n");
      mkdirSync(join(ctx.home, ".codex/skills"), { recursive: true });
      symlinkSync(
        foreignDir,
        join(ctx.home, ".codex/skills/linear-mode"),
        "dir",
      );

      const first = uninstallLinearMode({ homeDir: ctx.home, env });
      assert.equal(first.ok, true);
      if (!first.ok) {
        return;
      }
      assert.deepEqual(first.agents, ["claude"]);
      assert.equal(first.manifestRemoved, true);
      assert.equal(existsSync(ctx.manifestPath), false);
      assert.equal(first.shim, undefined);
      assert.equal(existsSync(join(ctx.binDir, "linear-mode")), true);
      assert.equal(existsSync(join(ctx.home, ".claude/skills/linear-mode")), false);
      assert.equal(existsSync(join(ctx.home, ".gemini/config/skills/linear-mode")), true);

      // Once the last remaining managed global agent is uninstalled, the shim is removed
      // even though codex still holds a foreign symlink.
      const second = uninstallLinearMode({
        homeDir: ctx.home,
        env,
        agents: ["agy"],
      });
      assert.equal(second.ok, true);
      if (!second.ok) {
        return;
      }
      assert.equal(second.shim?.status, "removed");
      assert.equal(existsSync(join(ctx.binDir, "linear-mode")), false);
      assert.ok(lstatSync(join(ctx.home, ".codex/skills/linear-mode")).isSymbolicLink());
    });
  });

  it("updates and removes a corrupted empty-skills manifest using resolved agents", () => {
    withInstalledFixture("copy", ["claude", "agy"], (ctx) => {
      const env = { HOME: ctx.home };
      rmSync(join(ctx.home, ".claude/skills"), { recursive: true, force: true });
      rmSync(join(ctx.home, ".gemini/config/skills"), {
        recursive: true,
        force: true,
      });
      const rawManifest = JSON.parse(readFileSync(ctx.manifestPath, "utf8"));
      rawManifest.skills = [];
      writeFileSync(ctx.manifestPath, JSON.stringify(rawManifest));
      assert.deepEqual(loadInstallManifest(ctx.manifestPath)?.skills, []);

      const partial = uninstallLinearMode({
        homeDir: ctx.home,
        env,
        agents: ["claude"],
        now: () => new Date("2026-12-08T00:00:00.000Z"),
      });
      assert.equal(partial.ok, true);
      if (!partial.ok) {
        return;
      }
      assert.deepEqual(partial.records, []);
      assert.equal(partial.manifestUpdated, true);
      assert.equal(partial.manifestRemoved, false);
      assert.equal(partial.shim, undefined);
      assert.deepEqual(loadInstallManifest(ctx.manifestPath)?.agents, ["agy"]);
      assert.equal(existsSync(join(ctx.binDir, "linear-mode")), true);

      const full = uninstallLinearMode({ homeDir: ctx.home, env });
      assert.equal(full.ok, true);
      if (!full.ok) {
        return;
      }
      assert.deepEqual(full.agents, ["agy"]);
      assert.deepEqual(full.records, []);
      assert.equal(full.manifestRemoved, true);
      assert.equal(existsSync(ctx.manifestPath), false);
      assert.equal(full.shim?.status, "removed");
      assert.equal(existsSync(join(ctx.binDir, "linear-mode")), false);
    });
  });

  it("preserves a renamed copy whose marker names a different skill", () => {
    withInstalledFixture("copy", ["claude"], (ctx) => {
      const skillsDir = join(ctx.home, ".claude/skills");
      rmSync(join(skillsDir, "linear-retro"), { recursive: true });
      cpSync(join(skillsDir, "linear-mode"), join(skillsDir, "linear-retro"), {
        recursive: true,
      });
      const result = uninstallLinearMode({
        homeDir: ctx.home,
        env: { HOME: ctx.home },
      });
      const byName = Object.fromEntries(
        (result.ok ? result.records : []).map((rec) => [rec.skill, rec.status]),
      );
      assert.equal(byName["linear-retro"], "skipped_unmanaged");
      assert.ok(existsSync(join(skillsDir, "linear-retro")));
    });
  });

  it("makes zero disk changes for project-scope dry-run", () => {
    withInstalledFixture("copy", ["codex"], (ctx) => {
      const project = join(ctx.home, "proj");
      const repo = join(ctx.home, "repo2");
      createFixtureSkillRepo(repo);
      const installed = installLinearMode({
        repoRoot: repo,
        agents: ["codex"],
        scope: "project",
        projectDir: project,
        mode: "copy",
        homeDir: ctx.home,
      });
      assert.equal(installed.ok, true);
      const before = readFileSync(
        join(project, ".agents/skills/linear-mode/.linear-mode-managed.json"),
        "utf8",
      );
      const result = uninstallLinearMode({
        scope: "project",
        projectDir: project,
        homeDir: ctx.home,
        agents: ["codex"],
        dryRun: true,
      });
      assert.ok(
        result.ok && result.records.every((r) => r.status === "would_remove"),
      );
      assert.equal(
        readFileSync(
          join(project, ".agents/skills/linear-mode/.linear-mode-managed.json"),
          "utf8",
        ),
        before,
      );
      assert.ok(existsSync(ctx.manifestPath));
      assert.ok(existsSync(join(ctx.binDir, "linear-mode")));
    });
  });
});

describe("Upgrade engine, CLI commands, and install.sh end-to-end", () => {
  it("pulls latest git commits, syncs newly added skills to saved agents, supports --ref, and blocks dirty worktrees", async () => {
    const root = makeTempDir("lm-upg-");
    const home = join(root, "home");
    const binDir = join(home, ".local/bin");
    try {
      mkdirSync(home, { recursive: true });
      const { seedDir, managedDir } = createBareAndWorkingRemoteRepos(root);

      const initial = installLinearMode({
        repoRoot: managedDir,
        agents: ["claude", "codex"],
        mode: "copy",
        homeDir: home,
        binDir,
        env: { HOME: home },
      });
      assert.equal(initial.ok, true);

      // Push a new skill + tag to origin
      mkdirSync(join(seedDir, "skills/new-helper"), { recursive: true });
      writeFileSync(
        join(seedDir, "skills/new-helper/SKILL.md"),
        "---\nname: new-helper\n---\n# New Helper\n",
      );
      runGitChecked(seedDir, ["add", "."]);
      runGitChecked(seedDir, ["commit", "-m", "add new-helper skill"]);
      runGitChecked(seedDir, ["tag", "v0.2.0"]);
      runGitChecked(seedDir, ["push", "origin", "main", "--tags"]);

      const upgraded = await upgradeLinearMode({
        homeDir: home,
        env: { HOME: home },
      });
      assert.equal(upgraded.ok, true);
      if (!upgraded.ok) {
        return;
      }
      assert.equal(upgraded.repoUpdated, true);
      assert.notEqual(upgraded.previousCommit, upgraded.currentCommit);
      assert.equal(
        existsSync(join(home, ".claude/skills/new-helper/SKILL.md")),
        true,
      );
      assert.equal(
        existsSync(join(home, ".codex/skills/new-helper/SKILL.md")),
        true,
      );

      // Re-running upgrade is up to date
      const upToDate = await upgradeLinearMode({
        homeDir: home,
        env: { HOME: home },
      });
      assert.equal(upToDate.ok, true);
      if (upToDate.ok) {
        assert.equal(upToDate.repoUpdated, false);
      }

      // Upgrading to explicit tag ref works cleanly
      const byTag = await upgradeLinearMode({
        ref: "v0.2.0",
        homeDir: home,
        env: { HOME: home },
      });
      assert.equal(byTag.ok, true);

      // Upgrading back to branch ref works cleanly
      const byBranch = await upgradeLinearMode({
        ref: "main",
        homeDir: home,
        env: { HOME: home },
      });
      assert.equal(byBranch.ok, true);

      // Dirty worktree is rejected safely
      writeFileSync(join(managedDir, "dirty.txt"), "uncommitted");
      const dirty = await upgradeLinearMode({
        homeDir: home,
        env: { HOME: home },
      });
      assert.equal(dirty.ok, false);
      if (!dirty.ok) {
        assert.equal(dirty.reason, "dirty_worktree");
      }

      // Missing git repo is rejected safely
      const missingRepo = await upgradeLinearMode({
        repoDir: join(root, "no-such-repo"),
        homeDir: home,
        env: { HOME: home },
      });
      assert.equal(missingRepo.ok, false);
      if (!missingRepo.ok) {
        assert.equal(missingRepo.reason, "repo_not_found");
      }

      // Exercise default homeDir resolution, explicit manifestPath/mode, and git failure paths
      const customManifest = join(root, "custom-manifest.json");
      const viaEnv = await upgradeLinearMode({
        repoDir: managedDir,
        skipPull: true,
        mode: "symlink",
        manifestPath: customManifest,
        env: { HOME: home },
      });
      assert.equal(viaEnv.ok, true);

      const failPull = await upgradeLinearMode({
        repoDir: managedDir,
        ref: "nonexistent-ref-xyz",
        homeDir: home,
        env: { HOME: home },
        runner: (cmd, args) => {
          if (cmd === "git" && args[0] === "status") {
            return { ok: true, exitCode: 0, stdout: "", stderr: "", timedOut: false };
          }
          if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD") {
            return { ok: true, exitCode: 0, stdout: "abc1234\n", stderr: "", timedOut: false };
          }
          return { ok: false, exitCode: 1, stdout: "", stderr: "ref not found", timedOut: false };
        },
      });
      assert.equal(failPull.ok, false);
      if (!failPull.ok) {
        assert.equal(failPull.reason, "git_upgrade_failed");
      }

      const failRevParse = await upgradeLinearMode({
        repoDir: managedDir,
        homeDir: home,
        env: { HOME: home },
        runner: (cmd, args) => {
          if (cmd === "git" && args[0] === "status") {
            return { ok: true, exitCode: 0, stdout: "", stderr: "", timedOut: false };
          }
          return { ok: false, exitCode: 1, stdout: "", stderr: "bad HEAD", timedOut: false };
        },
      });
      assert.equal(failRevParse.ok, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces CLI pre-I/O validation and executes install/upgrade subcommands via runCli", async () => {
    const root = makeTempDir("lm-cli-");
    const home = join(root, "home");
    const binDir = join(home, ".local/bin");
    try {
      mkdirSync(join(home, ".claude"), { recursive: true });
      const { managedDir } = createBareAndWorkingRemoteRepos(root);

      let probeCalls = 0;
      const throwingRunner: LiveCommandRunner = () => {
        probeCalls += 1;
        throw new Error("should not be called before flag validation");
      };

      // Pre-I/O rejections
      for (const badArgs of [
        ["install", "--all", "--agents", "claude"],
        ["install", "--agents", "nonexistent-agent"],
        ["upgrade", "--reconfigure", "--agents", "claude"],
        ["upgrade", "--agents", "nonexistent-agent"],
      ]) {
        const cap = createCapturedCliIo({ liveCommandRunner: throwingRunner });
        const res = await runCli(badArgs, cap.io);
        assert.equal(res.exitCode, 1);
      }
      assert.equal(probeCalls, 0);

      // --list-agents (text + json)
      const listCap = createCapturedCliIo({
        env: { HOME: home },
        liveCommandRunner: createFakeWhichRunner({}),
      });
      const listRes = await runCli(["install", "--list-agents"], listCap.io);
      assert.equal(listRes.exitCode, 0);
      assert.ok(listCap.getStdout().includes("Claude Code"));

      const listJsonCap = createCapturedCliIo({
        env: { HOME: home },
        liveCommandRunner: createFakeWhichRunner({}),
      });
      const listJsonRes = await runCli(
        ["install", "--list-agents", "--json"],
        listJsonCap.io,
      );
      assert.equal(listJsonRes.exitCode, 0);
      assert.ok(listJsonCap.getStdout().includes('"scope": "global"'));

      // Non-interactive install via --yes
      const installCap = createCapturedCliIo({
        env: { HOME: home, PATH: "/usr/bin" },
        liveCommandRunner: createFakeWhichRunner({}),
      });
      const installRes = await runCli(
        [
          "install",
          "--yes",
          "--repo-dir",
          managedDir,
          "--bin-dir",
          binDir,
        ],
        installCap.io,
      );
      assert.equal(installRes.exitCode, 0, installCap.getStderr());
      assert.ok(installCap.getStdout().includes("PATH hint:"));

      // Upgrade via --reconfigure with fake interactive TTY stream
      const tty = createFakeInteractiveStream({
        isTTY: true,
        rawModeSupported: true,
      });
      const upgCap = createCapturedCliIo({
        env: { HOME: home, PATH: binDir },
        stdin: tty.stream,
        liveCommandRunner: createFakeWhichRunner({}),
      });
      const upgPromise = runCli(
        ["upgrade", "--skip-pull", "--reconfigure", "--repo-dir", managedDir],
        upgCap.io,
      );
      await new Promise((r) => setTimeout(r, 15));
      tty.emitChunk("4"); // also select agy
      tty.emitChunk("\r");
      const upgRes = await upgPromise;
      assert.equal(upgRes.exitCode, 0, upgCap.getStderr());
      assert.equal(
        existsSync(join(home, ".gemini/config/skills/linear-mode/SKILL.md")),
        true,
      );

      // Upgrade with --json
      const jsonUpgCap = createCapturedCliIo({
        env: { HOME: home, PATH: binDir },
      });
      const jsonUpgRes = await runCli(
        ["upgrade", "--skip-pull", "--agents", "claude", "--json"],
        jsonUpgCap.io,
      );
      assert.equal(jsonUpgRes.exitCode, 0, jsonUpgCap.getStderr());
      assert.ok(jsonUpgCap.getStdout().includes('"skippedPull": true'));

      // Install with --all --json, --agents, interactive cancel, conflict, and missing repo skills
      const allCap = createCapturedCliIo({
        env: { HOME: home, XDG_CONFIG_HOME: join(root, "xdg-cfg") },
        liveCommandRunner: createFakeWhichRunner({}),
      });
      const allRes = await runCli(
        ["install", "--all", "--skills", "linear-mode", "--repo-dir", managedDir, "--bin-dir", binDir, "--json"],
        allCap.io,
      );
      assert.equal(allRes.exitCode, 0, allCap.getStderr());
      assert.ok(allCap.getStdout().includes('"opencode"'));

      const agentsCap = createCapturedCliIo({
        env: { HOME: home },
        liveCommandRunner: createFakeWhichRunner({}),
      });
      const agentsRes = await runCli(
        ["install", "--agents", "claude", "--repo-dir", managedDir, "--no-bin"],
        agentsCap.io,
      );
      assert.equal(agentsRes.exitCode, 0, agentsCap.getStderr());

      const cancelInstallTty = createFakeInteractiveStream({
        isTTY: true,
        rawModeSupported: true,
      });
      const cancelInstallCap = createCapturedCliIo({
        env: { HOME: home },
        stdin: cancelInstallTty.stream,
        liveCommandRunner: createFakeWhichRunner({}),
      });
      const cancelInstallPromise = runCli(
        ["install", "--repo-dir", managedDir],
        cancelInstallCap.io,
      );
      await new Promise((r) => setTimeout(r, 15));
      cancelInstallTty.emitChunk("q");
      assert.equal((await cancelInstallPromise).exitCode, 1);
      assert.ok(cancelInstallCap.getStderr().includes("cancelled"));

      // Conflict exit code 1 + invalid skill exit code 1
      const badSkillCap = createCapturedCliIo({
        env: { HOME: home },
        liveCommandRunner: createFakeWhichRunner({}),
      });
      const badSkillRes = await runCli(
        ["install", "--agents", "claude", "--skills", "missing-skill", "--repo-dir", managedDir],
        badSkillCap.io,
      );
      assert.equal(badSkillRes.exitCode, 1);

      const conflictDir = join(home, ".kimi/skills/linear-mode");
      rmSync(conflictDir, { recursive: true, force: true });
      mkdirSync(conflictDir, { recursive: true });
      writeFileSync(join(conflictDir, "local.md"), "unmanaged");
      const conflictCap = createCapturedCliIo({
        env: { HOME: home },
        liveCommandRunner: createFakeWhichRunner({}),
      });
      const conflictRes = await runCli(
        ["install", "--agents", "kimi", "--skills", "linear-mode", "--repo-dir", managedDir, "--no-bin"],
        conflictCap.io,
      );
      assert.equal(conflictRes.exitCode, 1);
      assert.ok(conflictCap.getStderr().includes("Conflict:"));

      // Upgrade failure & cancel & corrupted manifest fallback
      const corruptManifest = resolveDefaultManifestPath(home, {
        HOME: home,
        XDG_CONFIG_HOME: join(root, "corrupt-cfg"),
      });
      mkdirSync(dirname(corruptManifest), { recursive: true });
      writeFileSync(corruptManifest, "{not-valid-json");
      assert.equal(loadInstallManifest(corruptManifest), undefined);
      writeFileSync(corruptManifest, JSON.stringify({ schemaVersion: 1, installHome: "x", binDir: "y", mode: "invalid", updatedAt: "z", agents: ["claude"] }));
      assert.equal(loadInstallManifest(corruptManifest), undefined);
      writeFileSync(corruptManifest, JSON.stringify({ schemaVersion: 1, installHome: "", binDir: "y", mode: "symlink", updatedAt: "z", agents: ["claude"] }));
      assert.equal(loadInstallManifest(corruptManifest), undefined);
      writeFileSync(corruptManifest, JSON.stringify({ schemaVersion: 1, installHome: "x", binDir: "y", mode: "symlink", updatedAt: "z", agents: ["all", 42] }));
      assert.equal(loadInstallManifest(corruptManifest), undefined);

      const failUpgCap = createCapturedCliIo({
        env: { HOME: home, XDG_DATA_HOME: join(root, "xdg-data") },
      });
      const failUpgRes = await runCli(
        ["upgrade", "--repo-dir", join(root, "missing-repo")],
        failUpgCap.io,
      );
      assert.equal(failUpgRes.exitCode, 1);
      assert.ok(failUpgCap.getStderr().includes("Upgrade failed"));

      const cancelUpgTty = createFakeInteractiveStream({
        isTTY: true,
        rawModeSupported: true,
      });
      const cancelUpgCap = createCapturedCliIo({
        env: { HOME: home },
        stdin: cancelUpgTty.stream,
        liveCommandRunner: createFakeWhichRunner({}),
      });
      const cancelUpgPromise = runCli(
        ["upgrade", "--skip-pull", "--reconfigure", "--repo-dir", managedDir],
        cancelUpgCap.io,
      );
      await new Promise((r) => setTimeout(r, 15));
      cancelUpgTty.emitChunk("\u0003");
      assert.equal((await cancelUpgPromise).exitCode, 1);
      assert.ok(cancelUpgCap.getStderr().includes("cancelled"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs install.sh end-to-end for one-line fresh install and one-line repeat upgrade", () => {
    const root = makeTempDir("lm-sh-");
    const home = join(root, "home");
    const installHome = join(root, "share/linear-mode");
    const binDir = join(root, "bin");
    const xdgConfig = join(root, "config");
    try {
      mkdirSync(home, { recursive: true });
      const { bareDir, seedDir } = createBareAndWorkingRemoteRepos(root);
      const env = {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: xdgConfig,
        LINEAR_MODE_REPO_URL: bareDir,
        LINEAR_MODE_HOME: installHome,
        LINEAR_MODE_BIN_DIR: binDir,
        LINEAR_MODE_REF: "main",
      };

      const helpRun = spawnSync(
        "bash",
        [join(REPO_ROOT, "install.sh"), "--help"],
        { encoding: "utf8", env },
      );
      assert.equal(helpRun.status, 0);
      assert.ok(helpRun.stdout.includes("Linear Mode one-line installer"));

      // First run: fresh clone + install into selected agents
      const firstInstall = spawnSync(
        "bash",
        [join(REPO_ROOT, "install.sh"), "--agents", "claude,agy"],
        { encoding: "utf8", env },
      );
      assert.equal(
        firstInstall.status,
        0,
        `${firstInstall.stdout}\n${firstInstall.stderr}`,
      );
      assert.equal(
        existsSync(join(home, ".claude/skills/linear-mode/SKILL.md")),
        true,
      );
      assert.equal(
        existsSync(join(home, ".gemini/config/skills/linear-mode/SKILL.md")),
        true,
      );
      assert.equal(existsSync(join(binDir, "linear-mode")), true);

      // Push a new skill upstream and re-run the exact same install.sh with no args -> upgrades seamlessly
      mkdirSync(join(seedDir, "skills/release-check"), { recursive: true });
      writeFileSync(
        join(seedDir, "skills/release-check/SKILL.md"),
        "---\nname: release-check\n---\n# Release Check\n",
      );
      runGitChecked(seedDir, ["add", "."]);
      runGitChecked(seedDir, ["commit", "-m", "add release-check"]);
      runGitChecked(seedDir, ["push", "origin", "main"]);

      const repeatUpgrade = spawnSync("bash", [join(REPO_ROOT, "install.sh")], {
        encoding: "utf8",
        env,
      });
      assert.equal(
        repeatUpgrade.status,
        0,
        `${repeatUpgrade.stdout}\n${repeatUpgrade.stderr}`,
      );
      assert.ok(repeatUpgrade.stdout.includes("Updated repository:"));
      assert.equal(
        existsSync(join(home, ".claude/skills/release-check/SKILL.md")),
        true,
      );
      assert.equal(
        existsSync(join(home, ".gemini/config/skills/release-check/SKILL.md")),
        true,
      );

      // Headless piped stdin without a controlling /dev/tty falls back cleanly instead of ENXIO
      const headlessHome = join(root, "headless-home");
      const headlessInstall = join(root, "headless-share");
      const headlessBin = join(root, "headless-bin");
      mkdirSync(join(headlessHome, ".claude"), { recursive: true });
      const pipedRes = spawnSync("bash", [], {
        input: readFileSync(join(REPO_ROOT, "install.sh"), "utf8"),
        encoding: "utf8",
        env: {
          ...env,
          HOME: headlessHome,
          XDG_CONFIG_HOME: join(root, "headless-config"),
          LINEAR_MODE_HOME: headlessInstall,
          LINEAR_MODE_BIN_DIR: headlessBin,
        },
      });
      assert.equal(
        pipedRes.status,
        0,
        `${pipedRes.stdout}\n${pipedRes.stderr}`,
      );
      assert.equal(
        existsSync(join(headlessHome, ".claude/skills/linear-mode/SKILL.md")),
        true,
      );

      // Dirty worktree blocks install.sh upgrade safely
      writeFileSync(join(installHome, "untracked.tmp"), "dirty");
      const dirtyRun = spawnSync("bash", [join(REPO_ROOT, "install.sh")], {
        encoding: "utf8",
        env,
      });
      assert.notEqual(dirtyRun.status, 0);
      assert.ok(dirtyRun.stderr.includes("uncommitted changes"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("uninstall subcommand end-to-end via runCli", () => {
  async function runUninstall(
    home: string,
    args: readonly string[],
    overrides: Partial<CliIo> = {},
  ) {
    const cap = createCapturedCliIo({ env: { HOME: home }, ...overrides });
    const res = await runCli(["uninstall", ...args], cap.io);
    return { res, cap };
  }

  it("uninstalls from the manifest, with zero mutations on --dry-run and a stable --json payload", async () => {
    await withInstalledFixtureAsync("symlink", ["claude", "agy"], async (ctx) => {
      const skillPath = join(ctx.home, ".claude/skills/linear-mode");

      const dry = await runUninstall(ctx.home, ["--dry-run"]);
      assert.equal(dry.res.exitCode, 0);
      assert.equal(dry.res.command, "uninstall");
      assert.match(dry.cap.getStdout(), /\[dry-run\]/);
      assert.match(dry.cap.getStdout(), /\[would_remove\] claude\/linear-mode/);
      assert.match(dry.cap.getStdout(), /CLI shim: \[would_remove\]/);
      assert.ok(existsSync(ctx.manifestPath));
      assert.ok(existsSync(join(ctx.binDir, "linear-mode")));
      assert.ok(lstatSync(skillPath).isSymbolicLink());

      const json = await runUninstall(ctx.home, ["--json"]);
      assert.equal(json.res.exitCode, 0);
      const payload: {
        ok: boolean;
        scope: string;
        dryRun: boolean;
        agents: string[];
        records: { status: string }[];
        shim: { status: string };
        manifestRemoved: boolean;
      } = JSON.parse(json.cap.getStdout());
      assert.equal(payload.ok, true);
      assert.equal(payload.scope, "global");
      assert.equal(payload.dryRun, false);
      assert.deepEqual(payload.agents, ["claude", "agy"]);
      assert.equal(payload.records.length, 6);
      assert.ok(payload.records.every((rec) => rec.status === "removed"));
      assert.equal(payload.shim.status, "removed");
      assert.equal(payload.manifestRemoved, true);
      assert.equal(existsSync(skillPath), false);
      assert.equal(existsSync(ctx.manifestPath), false);
      assert.equal(existsSync(join(ctx.binDir, "linear-mode")), false);
    });
  });

  it("keeps the shim with --keep-bin and prints a human-readable summary", async () => {
    await withInstalledFixtureAsync("copy", ["claude"], async (ctx) => {
      const { res, cap } = await runUninstall(ctx.home, ["--keep-bin"]);
      assert.equal(res.exitCode, 0);
      assert.match(cap.getStdout(), /Linear Mode uninstall \(global\)/);
      assert.match(cap.getStdout(), /Manifest: \[removed\]/);
      assert.doesNotMatch(cap.getStdout(), /CLI shim:/);
      assert.ok(existsSync(join(ctx.binDir, "linear-mode")));
      assert.equal(existsSync(join(ctx.home, ".claude/skills/linear-mode")), false);
    });
  });

  it("supports --all, --agents, and --skills subsets without probing agents", async () => {
    await withInstalledFixtureAsync("symlink", ["claude", "agy", "codex"], async (ctx) => {
      let probeCalls = 0;
      const liveCommandRunner: LiveCommandRunner = () => {
        probeCalls += 1;
        throw new Error("detection must not run for explicit agents");
      };

      const subset = await runUninstall(
        ctx.home,
        ["--agents", "codex", "--skills", "linear-retro"],
        { liveCommandRunner },
      );
      assert.equal(subset.res.exitCode, 0);
      assert.equal(existsSync(join(ctx.home, ".codex/skills/linear-retro")), false);
      assert.ok(existsSync(join(ctx.home, ".codex/skills/linear-mode")));
      assert.ok(existsSync(join(ctx.binDir, "linear-mode")));

      const agentsOnly = await runUninstall(ctx.home, ["--agents", "claude"], {
        liveCommandRunner,
      });
      assert.equal(agentsOnly.res.exitCode, 0);
      assert.equal(existsSync(join(ctx.home, ".claude/skills/linear-mode")), false);

      const all = await runUninstall(ctx.home, ["--all"], { liveCommandRunner });
      assert.equal(all.res.exitCode, 0);
      assert.equal(existsSync(join(ctx.home, ".codex/skills/linear-mode")), false);
      assert.equal(probeCalls, 0);
    });
  });

  it("resolves --agents detected through the injected runner", async () => {
    await withInstalledFixtureAsync("copy", ["claude"], async (ctx) => {
      const { res } = await runUninstall(ctx.home, ["--agents", "detected"], {
        liveCommandRunner: createFakeWhichRunner({}),
      });
      assert.equal(res.exitCode, 0);
      assert.equal(existsSync(join(ctx.home, ".claude/skills/linear-mode")), false);
    });
  });

  it("treats --agents DETECTED case-insensitively and runs detection", async () => {
    await withInstalledFixtureAsync("copy", ["claude"], async (ctx) => {
      let probeCalls = 0;
      const inner = createFakeWhichRunner({});
      const liveCommandRunner: LiveCommandRunner = (command, args, opts) => {
        probeCalls += 1;
        return inner(command, args, opts);
      };
      const { res } = await runUninstall(ctx.home, ["--agents", "DETECTED"], {
        liveCommandRunner,
      });
      assert.equal(res.exitCode, 0);
      assert.ok(probeCalls > 0);
      assert.equal(existsSync(join(ctx.home, ".claude/skills/linear-mode")), false);
    });
  });

  it("detects agents via CLI probe and honors --bin-dir override", async () => {
    const root = makeTempDir("lm-uninst-bindir-");
    try {
      const home = join(root, "home");
      const repo = join(root, "repo");
      const defaultBinDir = join(home, ".local/bin");
      const manifestBinDir = join(home, "manifest-bin");
      const customBinDir = join(home, "custom-bin");
      mkdirSync(home, { recursive: true });
      createFixtureSkillRepo(repo);
      const installed = installLinearMode({
        repoRoot: repo,
        agents: ["codex"],
        mode: "copy",
        homeDir: home,
        binDir: manifestBinDir,
        env: { HOME: home },
      });
      assert.equal(installed.ok, true);
      mkdirSync(defaultBinDir, { recursive: true });
      mkdirSync(customBinDir, { recursive: true });
      cpSync(
        join(manifestBinDir, "linear-mode"),
        join(defaultBinDir, "linear-mode"),
      );
      cpSync(
        join(manifestBinDir, "linear-mode"),
        join(customBinDir, "linear-mode"),
      );
      rmSync(join(home, ".codex"), { recursive: true, force: true });

      const { res, cap } = await runUninstall(
        home,
        ["--agents", "detected", "--bin-dir", customBinDir, "--json"],
        {
          liveCommandRunner: createFakeWhichRunner({
            codex: "/usr/local/bin/codex",
          }),
        },
      );
      assert.equal(res.exitCode, 0, cap.getStderr());
      assert.equal(existsSync(join(customBinDir, "linear-mode")), false);
      assert.equal(existsSync(join(manifestBinDir, "linear-mode")), true);
      assert.equal(existsSync(join(defaultBinDir, "linear-mode")), true);
      const payload: {
        ok: boolean;
        agents: string[];
        shim: { path: string; status: string };
        manifestRemoved: boolean;
      } = JSON.parse(cap.getStdout());
      assert.equal(payload.ok, true);
      assert.deepEqual(payload.agents, ["codex"]);
      assert.equal(payload.shim.path, join(customBinDir, "linear-mode"));
      assert.equal(payload.shim.status, "removed");
      assert.equal(payload.manifestRemoved, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uninstalls project scope via --scope project --project-dir", async () => {
    const root = makeTempDir("lm-uninst-proj-");
    const home = join(root, "home");
    const repo = join(root, "repo");
    const project = join(root, "proj");
    try {
      mkdirSync(home, { recursive: true });
      mkdirSync(project, { recursive: true });
      createFixtureSkillRepo(repo);
      const installed = installLinearMode({
        repoRoot: repo,
        agents: ["claude"],
        scope: "project",
        projectDir: project,
        mode: "copy",
        homeDir: home,
        installBin: false,
        env: { HOME: home },
      });
      assert.equal(installed.ok, true);
      const target = join(project, ".claude/skills/linear-mode");
      assert.ok(existsSync(target));

      const missing = await runUninstall(home, ["--scope", "project", "--project-dir", project]);
      assert.equal(missing.res.exitCode, 1);
      assert.match(missing.cap.getStderr(), /Uninstall failed \(no_agents_selected\)/);

      const { res } = await runUninstall(home, [
        "--scope",
        "project",
        "--project-dir",
        project,
        "--agents",
        "claude",
      ]);
      assert.equal(res.exitCode, 0);
      assert.equal(existsSync(target), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports skipped_unmanaged with exit 0 and leaves unmanaged files and a foreign shim intact", async () => {
    await withInstalledFixtureAsync("copy", ["claude"], async (ctx) => {
      const skillsDir = join(ctx.home, ".claude/skills");
      rmSync(join(skillsDir, "linear-retro"), { recursive: true });
      mkdirSync(join(skillsDir, "linear-retro"));
      writeFileSync(join(skillsDir, "linear-retro/mine.txt"), "mine");
      writeFileSync(join(ctx.binDir, "linear-mode"), "#!/bin/sh\necho foreign\n");

      const { res, cap } = await runUninstall(ctx.home, []);
      assert.equal(res.exitCode, 0);
      assert.match(cap.getStdout(), /\[skipped_unmanaged\] claude\/linear-retro/);
      assert.match(cap.getStdout(), /CLI shim: \[skipped_unmanaged\]/);
      assert.equal(readFileSync(join(skillsDir, "linear-retro/mine.txt"), "utf8"), "mine");
      assert.match(readFileSync(join(ctx.binDir, "linear-mode"), "utf8"), /foreign/);
    });
  });

  it("returns exit 1 with no_agents_selected when nothing is installed and rejects unsafe skills", async () => {
    const root = makeTempDir("lm-uninst-none-");
    try {
      const none = await runUninstall(root, []);
      assert.equal(none.res.exitCode, 1);
      assert.match(none.cap.getStderr(), /Uninstall failed \(no_agents_selected\)/);
      assert.equal(none.cap.getStdout(), "");

      const bad = await runUninstall(root, ["--skills", "../x", "--agents", "claude"]);
      assert.equal(bad.res.exitCode, 1);
      assert.match(bad.cap.getStderr(), /Uninstall failed \(invalid_skill\)/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("emits unified reason-coded stderr prefixes across uninstall pre-validation failures", async () => {
    const root = makeTempDir("lm-uninst-stderr-");
    try {
      let probeCalls = 0;
      const liveCommandRunner: LiveCommandRunner = () => {
        probeCalls += 1;
        throw new Error("pre-validation must not probe CLIs");
      };
      const cases: readonly {
        readonly args: readonly string[];
        readonly pattern: RegExp;
      }[] = [
        {
          args: ["--all", "--agents", "claude"],
          pattern:
            /^Uninstall failed \(invalid_agents\): Cannot combine --all with --agents\n$/,
        },
        {
          args: ["--agents", "claude,bogus-agent"],
          pattern:
            /^Uninstall failed \(invalid_agents\): Unknown agent target "bogus-agent"/,
        },
        {
          args: ["--agents", "claude", "--skills", "../escape"],
          pattern:
            /^Uninstall failed \(invalid_skill\): Invalid skill name "\.\.\/escape"/,
        },
      ];
      for (const testCase of cases) {
        const { res, cap } = await runUninstall(root, testCase.args, {
          liveCommandRunner,
        });
        assert.equal(res.exitCode, 1, testCase.args.join(" "));
        assert.equal(res.command, "uninstall");
        assert.equal(cap.getStdout(), "");
        assert.match(cap.getStderr(), testCase.pattern);
      }
      assert.equal(probeCalls, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
