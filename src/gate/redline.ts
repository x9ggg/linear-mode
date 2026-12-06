import { isNonEmptyString } from "../domain/guards.ts";
import type {
  CircuitBreakerScope,
  RedLineCategory,
  RedLineEnforcement,
  RedLinePolicy,
} from "../domain/types.ts";

export type RedLineCheckpoint = "pre_external_side_effect" | "pre_merge";
export type FileChangeStatus = "added" | "modified" | "deleted" | "renamed";
export type RedLineLayer = "layer_1_high_risk" | "layer_2_absolute_human";
export type RedLineDecisionAction =
  | "allow"
  | "circuit_breaker"
  | "route_to_human_queue";

export interface ChangesetFile {
  readonly status: FileChangeStatus;
  readonly path: string;
  readonly oldPath?: string;
  readonly diffContent?: string;
  readonly declaredCategories?: readonly RedLineCategory[];
  readonly matchedCustomRules?: readonly string[];
}

export interface AbsoluteHumanRule {
  readonly id: string;
  readonly description: string;
  readonly pathPatterns?: readonly string[];
  readonly contentPattern?: RegExp;
}

export interface SpecRedLineAuthorization {
  readonly specId: string;
  readonly specSnapshotHash: string;
  readonly authorizedCategories?: readonly RedLineCategory[];
  readonly authorizedCustomRules?: readonly string[];
}

export interface RedLineEvaluationInput {
  readonly checkpoint: RedLineCheckpoint;
  readonly policy: RedLinePolicy;
  readonly changeset: readonly ChangesetFile[];
  readonly specAuthorization?: SpecRedLineAuthorization;
  readonly absoluteHumanRules?: readonly AbsoluteHumanRule[];
}

export interface RedLineFinding {
  readonly layer: RedLineLayer;
  readonly ruleId: string;
  readonly category?: RedLineCategory;
  readonly filePath: string;
  readonly matchedPath: string;
  readonly changeStatus: FileChangeStatus;
  readonly reason: string;
  readonly authorizedBySpec: boolean;
}

export interface RedLineEvaluationResult {
  readonly checkpoint: RedLineCheckpoint;
  readonly allowed: boolean;
  readonly action: RedLineDecisionAction;
  readonly triggerCircuitBreaker: boolean;
  readonly routeToHumanQueue: boolean;
  readonly circuitBreakerScope?: CircuitBreakerScope;
  readonly blockingFindings: readonly RedLineFinding[];
  readonly authorizedFindings: readonly RedLineFinding[];
  readonly summary: string;
}

export class RedLineValidationError extends Error {
  override readonly name = "RedLineValidationError";

  constructor(message: string) {
    super(message);
  }
}

interface NormalizedChangesetFile {
  readonly status: FileChangeStatus;
  readonly path: string;
  readonly oldPath?: string;
  readonly touchedPaths: readonly string[];
  readonly diffContent: string;
  readonly declaredCategories: readonly RedLineCategory[];
  readonly matchedCustomRules: readonly string[];
}

interface CategoryClassifierRule {
  readonly category: RedLineCategory;
  readonly description: string;
  readonly pathPattern?: RegExp;
  readonly deletedPathPattern?: RegExp;
  readonly contentPattern?: RegExp;
  readonly manifestAddedPattern?: {
    readonly manifestPath: RegExp;
    readonly addedContent: RegExp;
  };
}

const WORKFLOW_PATH_PATTERN =
  /(^|\/)(\.github\/workflows\/|\.gitlab-ci\.ya?ml$|\.circleci\/|\.buildkite\/|Jenkinsfile$)/i;

const CATEGORY_CLASSIFIERS: readonly CategoryClassifierRule[] = [
  {
    category: "auth_permissions_secrets",
    description: "Authentication, permissions, or secrets policy change",
    pathPattern:
      /(^|\/)(auth|rbac|iam|acl|oauth|permissions?|secrets?|credentials?)(\/|[._-]|$)|(^|\/)\.env(\.|$)|(^|\/)CODEOWNERS$/i,
    contentPattern:
      /(AWS_SECRET_ACCESS_KEY|BEGIN\s+[A-Z ]*PRIVATE KEY|bypassAuth|skipAuth|chmod\s+777|permissions:\s*write-all)/i,
  },
  {
    category: "destructive_db_migration",
    description: "Destructive database migration change",
    deletedPathPattern:
      /(^|\/)(migrations?|db\/migrate|prisma\/migrations|alembic\/versions)\//i,
    contentPattern:
      /(\bDROP\s+(TABLE|COLUMN|DATABASE|SCHEMA|INDEX)\b|\bTRUNCATE\s+TABLE\b|\bALTER\s+TABLE\b[\s\S]*\bDROP\b|\b(dropTable|dropColumn|removeColumn)\b)/i,
  },
  {
    category: "production_deploy_pipeline",
    description: "Production deploy or release pipeline change",
    pathPattern:
      /(^|\/)(deploy|deployment|release|terraform|helm|k8s|kubernetes|infra\/prod|charts)\/|(^|\/)(Dockerfile\.prod|docker-compose\.prod\.ya?ml|fly\.toml|vercel\.json|render\.ya?ml|Procfile)$/i,
    contentPattern:
      /(\bnpm\s+publish\b|\bkubectl\s+apply\b|\bterraform\s+apply\b|\bhelm\s+upgrade\b|\bgh\s+release\s+create\b)/i,
  },
  {
    category: "breaking_external_api",
    description: "Breaking external API contract change",
    deletedPathPattern:
      /(^|\/)(openapi|swagger)\.(ya?ml|json)$|\.proto$|schema\.graphql$/i,
    contentPattern: /(\bBREAKING[ _]CHANGE\b|\bBREAKING_API_CHANGE\b)/,
  },
  {
    category: "new_paid_dependency",
    description: "New paid or metered dependency added",
    manifestAddedPattern: {
      manifestPath:
        /(^|\/)(package\.json|Cargo\.toml|pyproject\.toml|requirements.*\.txt|go\.mod|Gemfile|pom\.xml|build\.gradle(\.kts)?)$/i,
      addedContent:
        /^\+.*(["'\s]|^)(stripe|twilio|@?sendgrid|openai|@anthropic-ai\/|@google\/genai|datadog|dd-trace|@?sentry|algoliasearch|auth0|launchdarkly|pagerduty|@?aws-sdk|pinecone|snowflake-sdk)\b/im,
    },
  },
];

export const RED_LINE_CATEGORIES: readonly RedLineCategory[] =
  CATEGORY_CLASSIFIERS.map((rule) => rule.category);

const GLOB_TOKEN_PATTERN = /\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g;

function appendPathSegment(
  segments: string[],
  segment: string,
  rawPath: string,
): void {
  if (segment === "" || segment === ".") {
    return;
  }
  if (segment === "..") {
    if (segments.length === 0) {
      throw new RedLineValidationError(
        `Path "${rawPath}" escapes above repository root`,
      );
    }
    segments.pop();
    return;
  }
  segments.push(segment);
}

function normalizeRepoPath(rawPath: string): string {
  const cleaned = rawPath
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/{2,}/g, "/");
  const hasTrailingSlash = cleaned.endsWith("/");
  const segments: string[] = [];

  for (const segment of cleaned.split("/")) {
    appendPathSegment(segments, segment, rawPath);
  }

  if (segments.length === 0) {
    return "";
  }
  return hasTrailingSlash ? `${segments.join("/")}/` : segments.join("/");
}

function globTokenToRegex(token: string): string {
  if (token === "**/") return "(?:.*/)?";
  if (token === "**") return ".*";
  if (token === "*") return "[^/]*";
  if (token === "?") return "[^/]";
  return `\\${token}`;
}

function matchGlobPath(pattern: string, filePath: string): boolean {
  const normalizedPattern = normalizeRepoPath(pattern);
  const normalizedFile = normalizeRepoPath(filePath);
  const expanded = normalizedPattern.endsWith("/")
    ? `${normalizedPattern}**`
    : normalizedPattern;
  const regexBody = expanded.replace(GLOB_TOKEN_PATTERN, globTokenToRegex);
  return new RegExp(`^${regexBody}$`).test(normalizedFile);
}

function resolveRenamedOldPath(
  file: ChangesetFile,
  normalizedPath: string,
): string | undefined {
  if (file.status !== "renamed") {
    return undefined;
  }
  if (!isNonEmptyString(file.oldPath)) {
    throw new RedLineValidationError(
      `Renamed file "${normalizedPath}" must specify a non-empty oldPath`,
    );
  }
  const normalizedOldPath = normalizeRepoPath(file.oldPath);
  if (!isNonEmptyString(normalizedOldPath)) {
    throw new RedLineValidationError(
      `Renamed file "${normalizedPath}" must specify a non-empty oldPath`,
    );
  }
  return normalizedOldPath;
}

function normalizeChangesetFile(file: ChangesetFile): NormalizedChangesetFile {
  const path = normalizeRepoPath(file.path);
  if (!isNonEmptyString(path)) {
    throw new RedLineValidationError("ChangesetFile.path must be a non-empty path");
  }
  const oldPath = resolveRenamedOldPath(file, path);
  const touchedPaths: string[] = oldPath !== undefined ? [oldPath] : [];
  if (!touchedPaths.includes(path)) {
    touchedPaths.push(path);
  }
  return {
    status: file.status,
    path,
    ...(oldPath !== undefined ? { oldPath } : {}),
    touchedPaths,
    diffContent: file.diffContent !== undefined ? file.diffContent : "",
    declaredCategories:
      file.declaredCategories !== undefined ? file.declaredCategories : [],
    matchedCustomRules:
      file.matchedCustomRules !== undefined ? file.matchedCustomRules : [],
  };
}

interface FindingCollector {
  readonly blocking: RedLineFinding[];
  readonly authorized: RedLineFinding[];
  readonly seenKeys: Set<string>;
}

function recordFinding(
  collector: FindingCollector,
  finding: RedLineFinding,
): void {
  const key = `${finding.layer}|${finding.ruleId}|${finding.filePath}|${finding.matchedPath}`;
  if (collector.seenKeys.has(key)) {
    return;
  }
  collector.seenKeys.add(key);
  if (finding.authorizedBySpec) {
    collector.authorized.push(finding);
  } else {
    collector.blocking.push(finding);
  }
}

function checkProtectedPaths(
  file: NormalizedChangesetFile,
  protectedPaths: readonly string[],
  collector: FindingCollector,
): void {
  for (const pattern of protectedPaths) {
    for (const candidatePath of file.touchedPaths) {
      if (matchGlobPath(pattern, candidatePath)) {
        recordFinding(collector, {
          layer: "layer_2_absolute_human",
          ruleId: `protected_path:${pattern}`,
          filePath: file.path,
          matchedPath: candidatePath,
          changeStatus: file.status,
          reason: `Path "${candidatePath}" matches absolute human-protected pattern "${pattern}"`,
          authorizedBySpec: false,
        });
      }
    }
  }
}

function testStatelessPattern(pattern: RegExp, content: string): boolean {
  if (!pattern.global && !pattern.sticky) {
    return pattern.test(content);
  }
  return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, "")).test(
    content,
  );
}

function matchAbsoluteRulePath(
  file: NormalizedChangesetFile,
  rule: AbsoluteHumanRule,
): string | undefined {
  if (rule.pathPatterns !== undefined) {
    for (const pattern of rule.pathPatterns) {
      const matched = file.touchedPaths.find((p) => matchGlobPath(pattern, p));
      if (matched !== undefined) {
        return matched;
      }
    }
  }
  if (
    rule.contentPattern !== undefined &&
    testStatelessPattern(rule.contentPattern, file.diffContent)
  ) {
    return file.path;
  }
  return undefined;
}

function checkAbsoluteHumanRules(
  file: NormalizedChangesetFile,
  rules: readonly AbsoluteHumanRule[],
  collector: FindingCollector,
): void {
  for (const rule of rules) {
    const matchedPath = matchAbsoluteRulePath(file, rule);
    if (matchedPath !== undefined) {
      recordFinding(collector, {
        layer: "layer_2_absolute_human",
        ruleId: `absolute_rule:${rule.id}`,
        filePath: file.path,
        matchedPath,
        changeStatus: file.status,
        reason: rule.description,
        authorizedBySpec: false,
      });
    }
  }
}

interface CategoryMatch {
  readonly category: RedLineCategory;
  readonly matchedPath: string;
  readonly reason: string;
}

function matchDeletedPathRule(
  file: NormalizedChangesetFile,
  deletedPathPattern: RegExp | undefined,
): string | undefined {
  if (deletedPathPattern === undefined) {
    return undefined;
  }
  if (file.status === "deleted" && deletedPathPattern.test(file.path)) {
    return file.path;
  }
  if (
    file.status === "renamed" &&
    file.oldPath !== undefined &&
    deletedPathPattern.test(file.oldPath)
  ) {
    return file.oldPath;
  }
  return undefined;
}

function matchPathRule(
  file: NormalizedChangesetFile,
  rule: CategoryClassifierRule,
): string | undefined {
  const { pathPattern } = rule;
  if (pathPattern !== undefined) {
    const hit = file.touchedPaths.find((p) => pathPattern.test(p));
    if (hit !== undefined) {
      return hit;
    }
  }
  return matchDeletedPathRule(file, rule.deletedPathPattern);
}

function matchContentRule(
  file: NormalizedChangesetFile,
  rule: CategoryClassifierRule,
): boolean {
  if (rule.contentPattern?.test(file.diffContent)) {
    return true;
  }
  const manifestRule = rule.manifestAddedPattern;
  if (manifestRule === undefined) {
    return false;
  }
  return (
    file.touchedPaths.some((p) => manifestRule.manifestPath.test(p)) &&
    manifestRule.addedContent.test(file.diffContent)
  );
}

function matchSingleClassifier(
  file: NormalizedChangesetFile,
  rule: CategoryClassifierRule,
): CategoryMatch | undefined {
  const pathHit = matchPathRule(file, rule);
  if (pathHit !== undefined) {
    return { category: rule.category, matchedPath: pathHit, reason: rule.description };
  }
  if (matchContentRule(file, rule)) {
    return { category: rule.category, matchedPath: file.path, reason: rule.description };
  }
  return undefined;
}

function detectFileCategories(
  file: NormalizedChangesetFile,
  policy: RedLinePolicy,
): readonly CategoryMatch[] {
  const matches: CategoryMatch[] = [];

  if (policy.blockWorkflowChanges) {
    const workflowHit = file.touchedPaths.find((p) => WORKFLOW_PATH_PATTERN.test(p));
    if (workflowHit !== undefined) {
      matches.push({
        category: "production_deploy_pipeline",
        matchedPath: workflowHit,
        reason: `Workflow config change on "${workflowHit}"`,
      });
    }
  }

  for (const rule of CATEGORY_CLASSIFIERS) {
    const match = matchSingleClassifier(file, rule);
    if (match !== undefined) {
      matches.push(match);
    }
  }

  for (const category of file.declaredCategories) {
    matches.push({
      category,
      matchedPath: file.path,
      reason: `Declared high-risk category "${category}"`,
    });
  }

  return matches;
}

function applyEnforcement(
  enforcement: RedLineEnforcement,
  authorizedBySpec: boolean,
  base: {
    readonly ruleId: string;
    readonly category?: RedLineCategory;
    readonly filePath: string;
    readonly matchedPath: string;
    readonly changeStatus: FileChangeStatus;
    readonly reason: string;
  },
  collector: FindingCollector,
): void {
  if (enforcement === "allow") {
    return;
  }
  if (enforcement === "always_human") {
    recordFinding(collector, {
      ...base,
      layer: "layer_2_absolute_human",
      authorizedBySpec: false,
    });
    return;
  }
  recordFinding(collector, {
    ...base,
    layer: "layer_1_high_risk",
    authorizedBySpec,
  });
}

function evaluateFileRules(
  file: NormalizedChangesetFile,
  input: RedLineEvaluationInput,
  authCategories: ReadonlySet<RedLineCategory>,
  authCustomRules: ReadonlySet<string>,
  collector: FindingCollector,
): void {
  checkProtectedPaths(file, input.policy.absoluteProtectedPaths, collector);
  if (input.absoluteHumanRules !== undefined) {
    checkAbsoluteHumanRules(file, input.absoluteHumanRules, collector);
  }

  for (const match of detectFileCategories(file, input.policy)) {
    const enforcement = input.policy.categoryRules[match.category];
    applyEnforcement(
      enforcement,
      authCategories.has(match.category),
      {
        ruleId: `category:${match.category}`,
        category: match.category,
        filePath: file.path,
        matchedPath: match.matchedPath,
        changeStatus: file.status,
        reason: match.reason,
      },
      collector,
    );
  }

  for (const customRule of file.matchedCustomRules) {
    const enforcement = input.policy.customRules[customRule];
    if (enforcement !== undefined) {
      applyEnforcement(
        enforcement,
        authCustomRules.has(customRule),
        {
          ruleId: `custom:${customRule}`,
          filePath: file.path,
          matchedPath: file.path,
          changeStatus: file.status,
          reason: `Matched custom Red Line rule "${customRule}"`,
        },
        collector,
      );
    }
  }
}

function buildEvaluationResult(
  checkpoint: RedLineCheckpoint,
  collector: FindingCollector,
): RedLineEvaluationResult {
  const hasLayer2 = collector.blocking.some(
    (f) => f.layer === "layer_2_absolute_human",
  );
  const hasLayer1 = collector.blocking.some(
    (f) => f.layer === "layer_1_high_risk",
  );

  if (hasLayer2) {
    return {
      checkpoint,
      allowed: false,
      action: "route_to_human_queue",
      triggerCircuitBreaker: hasLayer1,
      routeToHumanQueue: true,
      ...(hasLayer1 ? { circuitBreakerScope: "ticket" as const } : {}),
      blockingFindings: collector.blocking,
      authorizedFindings: collector.authorized,
      summary: `Blocked by Layer 2 absolute human-protection scope (${collector.blocking.length} finding(s))`,
    };
  }

  if (hasLayer1) {
    return {
      checkpoint,
      allowed: false,
      action: "circuit_breaker",
      triggerCircuitBreaker: true,
      routeToHumanQueue: true,
      circuitBreakerScope: "ticket",
      blockingFindings: collector.blocking,
      authorizedFindings: collector.authorized,
      summary: `Blocked by unauthorized Layer 1 high-risk Red Line (${collector.blocking.length} finding(s))`,
    };
  }

  return {
    checkpoint,
    allowed: true,
    action: "allow",
    triggerCircuitBreaker: false,
    routeToHumanQueue: false,
    blockingFindings: [],
    authorizedFindings: collector.authorized,
    summary:
      collector.authorized.length > 0
        ? `Passed Red Line check with ${collector.authorized.length} Spec-authorized finding(s)`
        : "Passed Red Line check with no sensitive findings",
  };
}

export function evaluateRedLines(
  input: RedLineEvaluationInput,
): RedLineEvaluationResult {
  const authCategories = new Set<RedLineCategory>(
    input.specAuthorization?.authorizedCategories,
  );
  const authCustomRules = new Set<string>(
    input.specAuthorization?.authorizedCustomRules,
  );
  const collector: FindingCollector = {
    blocking: [],
    authorized: [],
    seenKeys: new Set<string>(),
  };

  for (const rawFile of input.changeset) {
    const file = normalizeChangesetFile(rawFile);
    evaluateFileRules(file, input, authCategories, authCustomRules, collector);
  }

  return buildEvaluationResult(input.checkpoint, collector);
}
