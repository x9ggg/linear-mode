import { isNonEmptyString } from "../../ledger/ledger.ts";
import type {
  BranchProtectionPolicy,
  PreflightBranchProtectionProbe,
  PreflightFinding,
} from "../../preflight/probe.ts";
import { isNonNegativeInteger, isPlainRecord } from "../../state/checkpoint.ts";
import { parseJsonSafe } from "./json-helpers.ts";
import {
  buildCommandOptions,
  createSpawnLiveRunner,
  type LiveCommandOptions,
  type LiveCommandResult,
  type LiveCommandRunner,
  summarizeCommandFailure,
} from "./runner.ts";

const REPO_ID_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export function isValidRepoSlug(repoId: string): boolean {
  return REPO_ID_PATTERN.test(repoId) && !repoId.includes("..");
}

const UNPROTECTED_404_PATTERN = /\b404\b|branch not protected/i;
const AUTH_FAILURE_PATTERN =
  /\b401\b|\b403\b|bad credentials|not logged into|gh auth login|requires authentication|authentication failed|resource not accessible|forbidden/i;

export type GhBranchProtectionErrorCode =
  | "invalid_repo_id"
  | "auth_failed"
  | "command_failed"
  | "invalid_response";

export interface GhBranchProtectionProbeOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly hasDedicatedApprovalBot?: boolean;
}

export class GhBranchProtectionError extends Error {
  override readonly name = "GhBranchProtectionError";
  readonly code: GhBranchProtectionErrorCode;
  readonly statusCode?: number;
  readonly finding: PreflightFinding;

  constructor(details: {
    readonly code: GhBranchProtectionErrorCode;
    readonly message: string;
    readonly finding: PreflightFinding;
    readonly statusCode?: number;
  }) {
    super(details.message);
    this.code = details.code;
    this.finding = details.finding;
    if (details.statusCode !== undefined) {
      this.statusCode = details.statusCode;
    }
  }
}

function buildAuthStatusCode(detail: string): number | undefined {
  if (/\b401\b/.test(detail)) {
    return 401;
  }
  if (/\b403\b/.test(detail)) {
    return 403;
  }
  return undefined;
}

function createAuthBranchProtectionError(
  repoId: string,
  detail: string,
): GhBranchProtectionError {
  const statusCode = buildAuthStatusCode(detail);
  const message = `GitHub authentication failed while inspecting branch protection for "${repoId}": ${detail}`;
  return new GhBranchProtectionError({
    code: "auth_failed",
    message,
    ...(statusCode !== undefined ? { statusCode } : {}),
    finding: {
      code: "missing_credential",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: "GH_TOKEN",
      summary: message,
      remediation:
        "Authenticate GitHub CLI (`gh auth login`) or provide a valid `GH_TOKEN` with repository read access.",
    },
  });
}

function createCommandBranchProtectionError(
  repoId: string,
  branch: string,
  detail: string,
): GhBranchProtectionError {
  const message = `Failed to inspect branch protection for "${repoId}@${branch}": ${detail}`;
  return new GhBranchProtectionError({
    code: "command_failed",
    message,
    finding: {
      code: "remote_unreachable",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: branch,
      summary: message,
      remediation:
        "Verify GitHub CLI availability, network connectivity, and repository access before launching Linear Mode.",
    },
  });
}

function createInvalidResponseBranchProtectionError(
  message: string,
  branch: string,
): GhBranchProtectionError {
  return new GhBranchProtectionError({
    code: "invalid_response",
    message,
    finding: {
      code: "remote_unreachable",
      severity: "blocking",
      degradableToCandidatePrOnly: false,
      subject: branch,
      summary: message,
      remediation:
        "Inspect `gh api` output and GitHub CLI version for malformed JSON responses.",
    },
  });
}

function classifyGhProtectionFailure(
  repoId: string,
  branch: string,
  result: LiveCommandResult,
): "unprotected" {
  const combined = `${result.stderr}\n${result.stdout}`;
  const detail = summarizeCommandFailure(result);
  if (UNPROTECTED_404_PATTERN.test(combined)) {
    return "unprotected";
  }
  if (AUTH_FAILURE_PATTERN.test(combined)) {
    throw createAuthBranchProtectionError(repoId, detail);
  }
  throw createCommandBranchProtectionError(repoId, branch, detail);
}

function extractRequiredApprovals(doc: Record<string, unknown>): number {
  const reviews = doc.required_pull_request_reviews;
  if (
    isPlainRecord(reviews) &&
    isNonNegativeInteger(reviews.required_approving_review_count)
  ) {
    return reviews.required_approving_review_count;
  }
  return 0;
}

function appendCheckContexts(
  checks: readonly unknown[],
  collected: Set<string>,
): void {
  for (const entry of checks) {
    if (isPlainRecord(entry) && isNonEmptyString(entry.context)) {
      collected.add(entry.context.trim());
    }
  }
}

function extractRequiredChecks(
  doc: Record<string, unknown>,
): readonly string[] | undefined {
  const statusChecks = doc.required_status_checks;
  if (!isPlainRecord(statusChecks)) {
    return undefined;
  }
  const collected = new Set<string>();
  if (Array.isArray(statusChecks.checks)) {
    appendCheckContexts(statusChecks.checks, collected);
  }
  if (Array.isArray(statusChecks.contexts)) {
    for (const ctx of statusChecks.contexts) {
      if (isNonEmptyString(ctx)) {
        collected.add(ctx.trim());
      }
    }
  }
  return collected.size > 0 ? [...collected] : undefined;
}

function parseRepoAllowSquashMerge(
  rawStdout: string,
  repoId: string,
  branch: string,
): boolean {
  const parsedRepo = parseJsonSafe(rawStdout);
  if (
    parsedRepo.ok &&
    isPlainRecord(parsedRepo.value) &&
    typeof parsedRepo.value.allow_squash_merge === "boolean"
  ) {
    return parsedRepo.value.allow_squash_merge;
  }
  throw createInvalidResponseBranchProtectionError(
    `Invalid JSON returned by GitHub repository metadata API for "${repoId}": expected boolean allow_squash_merge`,
    branch,
  );
}

function resolveAllowSquashMerge(
  doc: Record<string, unknown>,
  repoId: string,
  branch: string,
  runner: LiveCommandRunner,
  cmdOpts: LiveCommandOptions,
): boolean {
  if (typeof doc.allow_squash_merge === "boolean") {
    return doc.allow_squash_merge;
  }
  const repoRes = runner("gh", ["api", `repos/${repoId}`], cmdOpts);
  if (!repoRes.ok) {
    const combined = `${repoRes.stderr}\n${repoRes.stdout}`;
    const detail = summarizeCommandFailure(repoRes);
    if (AUTH_FAILURE_PATTERN.test(combined)) {
      throw createAuthBranchProtectionError(repoId, detail);
    }
    throw createCommandBranchProtectionError(repoId, branch, detail);
  }
  return parseRepoAllowSquashMerge(repoRes.stdout, repoId, branch);
}

function parseBranchProtectionResponse(
  rawStdout: string,
  repoId: string,
  branch: string,
): Record<string, unknown> {
  const parsed = parseJsonSafe(rawStdout);
  if (parsed.ok && isPlainRecord(parsed.value)) {
    return parsed.value;
  }
  throw createInvalidResponseBranchProtectionError(
    `Invalid JSON returned by GitHub branch protection API for "${repoId}@${branch}"`,
    branch,
  );
}

function validateRepoAndBranch(repoId: string, branch: string): {
  readonly effectiveRepoId: string;
  readonly effectiveBranch: string;
} {
  const effectiveRepoId = repoId.trim();
  const effectiveBranch = branch.trim();
  if (!isValidRepoSlug(effectiveRepoId) || effectiveBranch === "") {
    const message = `Invalid GitHub repoId "${repoId}" or branch "${branch}" for branch protection probe`;
    throw new GhBranchProtectionError({
      code: "invalid_repo_id",
      message,
      finding: {
        code: "remote_unreachable",
        severity: "blocking",
        degradableToCandidatePrOnly: false,
        subject: effectiveBranch || branch,
        summary: message,
        remediation:
          'Provide a valid GitHub repository slug in "<owner>/<repo>" format and non-empty branch name.',
      },
    });
  }
  return { effectiveRepoId, effectiveBranch };
}

export function createGhBranchProtectionProbe(
  defaultRepoId: string,
  runner: LiveCommandRunner = createSpawnLiveRunner(),
  options: GhBranchProtectionProbeOptions = {},
): PreflightBranchProtectionProbe {
  const cmdOpts = buildCommandOptions(options);
  return {
    getBranchProtection(
      repoId: string,
      branch: string,
    ): BranchProtectionPolicy {
      const targetRepo = isNonEmptyString(repoId) ? repoId : defaultRepoId;
      const { effectiveRepoId, effectiveBranch } = validateRepoAndBranch(
        targetRepo,
        branch,
      );
      const endpoint = `repos/${effectiveRepoId}/branches/${encodeURIComponent(effectiveBranch)}/protection`;
      const res = runner("gh", ["api", endpoint], cmdOpts);
      if (!res.ok) {
        classifyGhProtectionFailure(effectiveRepoId, effectiveBranch, res);
        return {
          requiredApprovals: 0,
          allowSquashMerge: resolveAllowSquashMerge(
            {},
            effectiveRepoId,
            effectiveBranch,
            runner,
            cmdOpts,
          ),
          ...(options.hasDedicatedApprovalBot !== undefined
            ? { hasDedicatedApprovalBot: options.hasDedicatedApprovalBot }
            : {}),
        };
      }
      const doc = parseBranchProtectionResponse(
        res.stdout,
        effectiveRepoId,
        effectiveBranch,
      );
      const requiredChecks = extractRequiredChecks(doc);
      const requireMergeQueue =
        isPlainRecord(doc.merge_queue) || doc.require_merge_queue === true;
      return {
        requiredApprovals: extractRequiredApprovals(doc),
        allowSquashMerge: resolveAllowSquashMerge(
          doc,
          effectiveRepoId,
          effectiveBranch,
          runner,
          cmdOpts,
        ),
        ...(requireMergeQueue ? { requireMergeQueue: true } : {}),
        ...(requiredChecks !== undefined ? { requiredChecks } : {}),
        ...(options.hasDedicatedApprovalBot !== undefined
          ? { hasDedicatedApprovalBot: options.hasDedicatedApprovalBot }
          : {}),
      };
    },
  };
}
