import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  type Stats,
  statSync,
  symlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  serializeCanonicalJson,
  writeFileIdempotentAtomic,
} from "../../config/config.ts";
import { isNonEmptyString, isPlainRecord } from "../../domain/guards.ts";

export type SkillInstallMode = "symlink" | "copy";

export type SkillInstallStatus =
  | "installed"
  | "updated"
  | "unchanged"
  | "conflict";

export interface ManagedSkillMarker {
  readonly schemaVersion: 1;
  readonly managedBy: "linear-mode";
  readonly skillName: string;
  readonly sourceDir: string;
  readonly contentHash: string;
}

export interface InstallSingleSkillInput {
  readonly skillName: string;
  readonly sourceDir: string;
  readonly destPath: string;
  readonly mode: SkillInstallMode;
  readonly force: boolean;
  readonly managedByManifest: boolean;
}

export interface InstallSingleSkillOutcome {
  readonly status: SkillInstallStatus;
  readonly effectiveMode: SkillInstallMode;
  readonly message?: string;
}

export interface CliShimResult {
  readonly path: string;
  readonly status: SkillInstallStatus;
  readonly pathConfigured: boolean;
  readonly message?: string;
}

export type RemoveStatus =
  | "removed"
  | "would_remove"
  | "absent"
  | "skipped_unmanaged";

export interface RemoveSkillTargetInput {
  readonly skillName: string;
  readonly destPath: string;
  /** Explicit Linear Mode install-home roots (manifest, env overrides, and default install home). */
  readonly managedInstallHomes: readonly string[];
  readonly dryRun: boolean;
}

export interface RemoveOutcome {
  readonly status: RemoveStatus;
  readonly message?: string;
}

export interface RemoveCliShimResult extends RemoveOutcome {
  readonly path: string;
}

type ManagedClass = "absent" | "managed" | "unmanaged";

const MANAGED_MARKER_FILE = ".linear-mode-managed.json";
const SHIM_MARKER = "# linear-mode-managed-shim";

function collectFilesRecursively(dir: string, prefix = ""): string[] {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === MANAGED_MARKER_FILE) {
      continue;
    }
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursively(full, rel));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

function computeDirectoryHash(dirPath: string): string {
  const hash = createHash("sha256");
  const files = collectFilesRecursively(dirPath);
  for (const relPath of files) {
    hash.update(relPath);
    hash.update("\0");
    hash.update(readFileSync(join(dirPath, relPath)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function readManagedMarker(destDir: string): ManagedSkillMarker | undefined {
  const markerPath = join(destDir, MANAGED_MARKER_FILE);
  if (!existsSync(markerPath)) {
    return undefined;
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(markerPath, "utf8"));
    if (
      !isPlainRecord(raw) ||
      raw.managedBy !== "linear-mode" ||
      raw.schemaVersion !== 1 ||
      !isNonEmptyString(raw.skillName) ||
      !isNonEmptyString(raw.sourceDir) ||
      !isNonEmptyString(raw.contentHash)
    ) {
      return undefined;
    }
    return {
      schemaVersion: 1,
      managedBy: "linear-mode",
      skillName: raw.skillName,
      sourceDir: raw.sourceDir,
      contentHash: raw.contentHash,
    };
  } catch {
    return undefined;
  }
}

function safeLstat(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch {
    return undefined;
  }
}

function resolveSymlinkTarget(linkPath: string): string {
  return resolve(dirname(linkPath), readlinkSync(linkPath));
}

function isManagedSymlinkTarget(
  targetPath: string,
  skillName: string,
  managedByManifest: boolean,
): boolean {
  if (managedByManifest) {
    return true;
  }
  const normalized = targetPath.replaceAll("\\", "/");
  return normalized.endsWith(`/skills/${skillName}`);
}

function installAsSymlink(
  input: InstallSingleSkillInput,
): InstallSingleSkillOutcome {
  const resolvedSource = resolve(input.sourceDir);
  const existing = safeLstat(input.destPath);
  if (existing === undefined) {
    mkdirSync(dirname(input.destPath), { recursive: true });
    symlinkSync(resolvedSource, input.destPath, "dir");
    return { status: "installed", effectiveMode: "symlink" };
  }
  if (existing.isSymbolicLink()) {
    const currentTarget = resolveSymlinkTarget(input.destPath);
    if (currentTarget === resolvedSource) {
      return { status: "unchanged", effectiveMode: "symlink" };
    }
    const canReplace =
      input.force ||
      isManagedSymlinkTarget(
        currentTarget,
        input.skillName,
        input.managedByManifest,
      );
    if (!canReplace) {
      return {
        status: "conflict",
        effectiveMode: "symlink",
        message: `Existing symlink at "${input.destPath}" points to "${currentTarget}". Re-run with --force to replace.`,
      };
    }
    rmSync(input.destPath, { force: true });
    symlinkSync(resolvedSource, input.destPath, "dir");
    return { status: "updated", effectiveMode: "symlink" };
  }
  const isManagedCopy =
    existing.isDirectory() && readManagedMarker(input.destPath) !== undefined;
  if (!input.force && !isManagedCopy) {
    return {
      status: "conflict",
      effectiveMode: "symlink",
      message: `Existing unmanaged path at "${input.destPath}". Re-run with --force to replace.`,
    };
  }
  rmSync(input.destPath, { recursive: true, force: true });
  symlinkSync(resolvedSource, input.destPath, "dir");
  return { status: "updated", effectiveMode: "symlink" };
}

function writeManagedCopy(
  skillName: string,
  sourceDir: string,
  destPath: string,
  contentHash: string,
): void {
  mkdirSync(dirname(destPath), { recursive: true });
  rmSync(destPath, { recursive: true, force: true });
  cpSync(sourceDir, destPath, { recursive: true, force: true });
  const marker: ManagedSkillMarker = {
    schemaVersion: 1,
    managedBy: "linear-mode",
    skillName,
    sourceDir: resolve(sourceDir),
    contentHash,
  };
  writeFileIdempotentAtomic(
    join(destPath, MANAGED_MARKER_FILE),
    serializeCanonicalJson(marker),
  );
}

function isReplaceableExistingSymlink(
  input: InstallSingleSkillInput,
): { readonly replaceable: true } | { readonly replaceable: false; readonly target: string } {
  const currentTarget = resolveSymlinkTarget(input.destPath);
  const canReplace =
    input.force ||
    isManagedSymlinkTarget(
      currentTarget,
      input.skillName,
      input.managedByManifest,
    );
  return canReplace ? { replaceable: true } : { replaceable: false, target: currentTarget };
}

function checkExistingCopyDirectory(
  input: InstallSingleSkillInput,
  sourceHash: string,
): "unchanged" | "replace" | string {
  const marker = readManagedMarker(input.destPath);
  if (marker === undefined) {
    return input.force
      ? "replace"
      : `Existing unmanaged directory at "${input.destPath}". Re-run with --force to replace.`;
  }
  const unchanged =
    marker.contentHash === sourceHash &&
    computeDirectoryHash(input.destPath) === sourceHash;
  return unchanged ? "unchanged" : "replace";
}

function checkExistingForCopy(
  existing: Stats,
  input: InstallSingleSkillInput,
  sourceHash: string,
): "unchanged" | "replace" | string {
  if (existing.isDirectory()) {
    return checkExistingCopyDirectory(input, sourceHash);
  }
  if (existing.isSymbolicLink()) {
    const linkCheck = isReplaceableExistingSymlink(input);
    return linkCheck.replaceable
      ? "replace"
      : `Existing unmanaged symlink at "${input.destPath}". Re-run with --force to replace.`;
  }
  return input.force
    ? "replace"
    : `Existing unmanaged file at "${input.destPath}". Re-run with --force to replace.`;
}

function installAsCopy(
  input: InstallSingleSkillInput,
): InstallSingleSkillOutcome {
  const sourceHash = computeDirectoryHash(input.sourceDir);
  const existing = safeLstat(input.destPath);
  if (existing === undefined) {
    writeManagedCopy(
      input.skillName,
      input.sourceDir,
      input.destPath,
      sourceHash,
    );
    return { status: "installed", effectiveMode: "copy" };
  }
  const decision = checkExistingForCopy(existing, input, sourceHash);
  if (decision === "unchanged") {
    return { status: "unchanged", effectiveMode: "copy" };
  }
  if (decision !== "replace") {
    return { status: "conflict", effectiveMode: "copy", message: decision };
  }
  writeManagedCopy(
    input.skillName,
    input.sourceDir,
    input.destPath,
    sourceHash,
  );
  return { status: "updated", effectiveMode: "copy" };
}

export function installSingleSkillTarget(
  input: InstallSingleSkillInput,
): InstallSingleSkillOutcome {
  return input.mode === "symlink"
    ? installAsSymlink(input)
    : installAsCopy(input);
}

function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isDirInPath(binDir: string, rawPath: string | undefined): boolean {
  if (rawPath === undefined || rawPath.trim() === "") {
    return false;
  }
  const normalizedTarget = resolve(binDir);
  return rawPath
    .split(":")
    .filter((entry) => entry.trim() !== "")
    .some((entry) => resolve(entry) === normalizedTarget);
}

function inspectExistingShim(
  shimPath: string,
  expectedContent: string,
  force: boolean,
): "write" | "unchanged" | "conflict" {
  const existing = safeLstat(shimPath);
  if (existing === undefined) {
    return "write";
  }
  const currentText = existing.isFile() ? readFileSync(shimPath, "utf8") : "";
  const isManaged = existing.isFile() && currentText.includes(SHIM_MARKER);
  if (!isManaged && !force) {
    return "conflict";
  }
  if (isManaged && currentText === expectedContent) {
    chmodSync(shimPath, 0o755);
    return "unchanged";
  }
  if (!existing.isFile()) {
    rmSync(shimPath, { recursive: true, force: true });
  }
  return "write";
}

export function installCliShim(options: {
  readonly repoRoot: string;
  readonly binDir: string;
  readonly force: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): CliShimResult {
  const shimPath = join(options.binDir, "linear-mode");
  const entryScript = resolve(options.repoRoot, "bin/linear-mode.ts");
  const expectedContent = [
    "#!/usr/bin/env sh",
    SHIM_MARKER,
    `exec node ${quotePosixShellArg(entryScript)} "$@"`,
    "",
  ].join("\n");
  const pathConfigured = isDirInPath(options.binDir, options.env?.PATH);
  const existedBefore = safeLstat(shimPath) !== undefined;
  const action = inspectExistingShim(shimPath, expectedContent, options.force);
  if (action === "conflict") {
    return {
      path: shimPath,
      status: "conflict",
      pathConfigured,
      message: `Existing non-managed file at "${shimPath}". Re-run with --force to overwrite.`,
    };
  }
  if (action === "unchanged") {
    return { path: shimPath, status: "unchanged", pathConfigured };
  }
  const written = writeFileIdempotentAtomic(shimPath, expectedContent);
  chmodSync(shimPath, 0o755);
  return {
    path: written.path,
    status: existedBefore ? "updated" : "installed",
    pathConfigured,
  };
}


function canonicalizePath(inputPath: string): string {
  let current = resolve(inputPath);
  const missing: string[] = [];
  while (current !== dirname(current)) {
    try {
      return join(realpathSync(current), ...missing.reverse());
    } catch {
      missing.push(basename(current));
      current = dirname(current);
    }
  }
  return join(current, ...missing.reverse());
}

function resolveCanonicalSymlinkTarget(linkPath: string): string {
  return canonicalizePath(
    resolve(canonicalizePath(dirname(linkPath)), readlinkSync(linkPath)),
  );
}

function isRegularFile(filePath: string): boolean {
  return existsSync(filePath) && statSync(filePath).isFile();
}

function hasValidLinearModePackageJson(repoRoot: string): boolean {
  const pkgPath = join(repoRoot, "package.json");
  const pkgStat = safeLstat(pkgPath);
  if (pkgStat === undefined || !pkgStat.isFile()) {
    return false;
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
    return isPlainRecord(raw) && raw.name === "linear-mode";
  } catch {
    return false;
  }
}

function isVerifiedLinearModeRepoSkill(
  canonicalTarget: string,
  skillName: string,
): boolean {
  if (
    basename(canonicalTarget) !== skillName ||
    basename(dirname(canonicalTarget)) !== "skills"
  ) {
    return false;
  }
  const repoRoot = dirname(dirname(canonicalTarget));
  return (
    isRegularFile(join(canonicalTarget, "SKILL.md")) &&
    isRegularFile(join(repoRoot, "bin", "linear-mode.ts")) &&
    hasValidLinearModePackageJson(repoRoot)
  );
}

function isManagedRemovalSymlink(
  destPath: string,
  skillName: string,
  managedInstallHomes: readonly string[],
): boolean {
  const canonicalTarget = resolveCanonicalSymlinkTarget(destPath);
  const matchesKnownHome = managedInstallHomes.some(
    (home) =>
      canonicalTarget ===
      canonicalizePath(resolve(home, "skills", skillName)),
  );
  return (
    matchesKnownHome ||
    isVerifiedLinearModeRepoSkill(canonicalTarget, skillName)
  );
}

function classifyManagedSkillPath(
  destPath: string,
  skillName: string,
  managedInstallHomes: readonly string[],
): ManagedClass {
  const existing = safeLstat(destPath);
  if (existing === undefined) {
    return "absent";
  }
  const managed = existing.isSymbolicLink()
    ? isManagedRemovalSymlink(destPath, skillName, managedInstallHomes)
    : existing.isDirectory() &&
      readManagedMarker(destPath)?.skillName === skillName;
  return managed ? "managed" : "unmanaged";
}

function isManagedShimFile(shimPath: string): boolean {
  try {
    return readFileSync(shimPath, "utf8").includes(SHIM_MARKER);
  } catch {
    return false;
  }
}

function classifyManagedShimPath(shimPath: string): ManagedClass {
  const existing = safeLstat(shimPath);
  if (existing === undefined) {
    return "absent";
  }
  const managed = existing.isFile() && isManagedShimFile(shimPath);
  return managed ? "managed" : "unmanaged";
}

function removeWhenManaged(
  targetPath: string,
  classification: ManagedClass,
  dryRun: boolean,
): RemoveOutcome {
  if (classification === "absent") {
    return { status: "absent" };
  }
  if (classification === "unmanaged") {
    return {
      status: "skipped_unmanaged",
      message: `Unmanaged path left untouched at "${targetPath}".`,
    };
  }
  if (dryRun) {
    return { status: "would_remove" };
  }
  rmSync(targetPath, { recursive: true, force: true });
  return { status: "removed" };
}

export function removeManagedSkillTarget(
  input: RemoveSkillTargetInput,
): RemoveOutcome {
  const classification = classifyManagedSkillPath(
    input.destPath,
    input.skillName,
    input.managedInstallHomes,
  );
  return removeWhenManaged(input.destPath, classification, input.dryRun);
}

export function removeManagedCliShim(options: {
  readonly binDir: string;
  readonly dryRun: boolean;
}): RemoveCliShimResult {
  const shimPath = join(options.binDir, "linear-mode");
  const outcome = removeWhenManaged(
    shimPath,
    classifyManagedShimPath(shimPath),
    options.dryRun,
  );
  return { path: shimPath, ...outcome };
}

export function listManagedSkillNames(
  skillsDir: string,
  managedInstallHomes: readonly string[],
): readonly string[] {
  if (!existsSync(skillsDir) || !statSync(skillsDir).isDirectory()) {
    return [];
  }
  return readdirSync(skillsDir)
    .filter(
      (name) =>
        classifyManagedSkillPath(
          join(skillsDir, name),
          name,
          managedInstallHomes,
        ) === "managed",
    )
    .sort();
}
