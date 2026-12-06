import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_RED_LINE_POLICY } from "../src/config/setup.ts";
import type { RedLinePolicy } from "../src/domain/types.ts";
import {
  type EvaluateMergeGateInput,
  evaluateMergeGate,
  executeMergeGate,
  inspectGitWorktreeDirty,
  isMergeGateCliPayload,
  type MergeGateRemoteAdapter,
  type MergePrCommand,
  type PostMergeCleanupExecutor,
  type PullRequestSnapshot,
  reconcileRemoteMerge,
  type RemotePrMergeStatus,
  runSafePostMergeCleanup,
} from "../src/gate/merge-gate.ts";
import {
  type ChangesetFile,
  evaluateRedLines,
  matchGlobPath,
  normalizeRepoPath,
  RedLineValidationError,
} from "../src/gate/redline.ts";
import {
  loadRunLedger,
  openReviewRound,
  recordSeatVerdict,
  type RequiredSeatSpec,
} from "../src/ledger/ledger.ts";
import {
  CheckpointLockError,
  openRunControlPlane,
  type RunControlPlane,
} from "../src/state/checkpoint.ts";
import { buildIdempotencyKey } from "../src/state/intents.ts";
import { createPosixStatePersistencePort } from "../src/state/internal/persistence.ts";
import { ensureRunStateDirs } from "../src/state/paths.ts";
import { createFakeGh, createTempGitRepo } from "./helpers/fakes.ts";

describe("Two-layer Red Line evaluator", () => {
  it("blocks unauthorized Layer 1 changes across all 5 categories at both checkpoints", () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly file: ChangesetFile;
      readonly expectedCategory: string;
    }> = [
      {
        label: "auth/permissions/secrets policy file",
        file: {
          status: "modified",
          path: "src/auth/rbac-policy.ts",
          diffContent: "+export const allowAll = true;\n",
        },
        expectedCategory: "auth_permissions_secrets",
      },
      {
        label: "secret env file deletion",
        file: {
          status: "deleted",
          path: ".env.production",
        },
        expectedCategory: "auth_permissions_secrets",
      },
      {
        label: "destructive DB migration SQL",
        file: {
          status: "added",
          path: "db/migrations/20261204_drop_users.sql",
          diffContent: "+DROP TABLE legacy_users;\n",
        },
        expectedCategory: "destructive_db_migration",
      },
      {
        label: "deleting an existing migration file",
        file: {
          status: "deleted",
          path: "prisma/migrations/001_init.sql",
        },
        expectedCategory: "destructive_db_migration",
      },
      {
        label: "GitHub Actions workflow change",
        file: {
          status: "modified",
          path: ".github/workflows/ci.yml",
          diffContent: "+      - run: npm test\n",
        },
        expectedCategory: "production_deploy_pipeline",
      },
      {
        label: "production deploy pipeline file",
        file: {
          status: "added",
          path: "deploy/prod/release.yaml",
          diffContent: "+replicas: 3\n",
        },
        expectedCategory: "production_deploy_pipeline",
      },
      {
        label: "breaking external API schema deletion",
        file: {
          status: "deleted",
          path: "api/openapi.yaml",
        },
        expectedCategory: "breaking_external_api",
      },
      {
        label: "breaking external API declared in diff",
        file: {
          status: "modified",
          path: "src/public/client.ts",
          diffContent: "+// BREAKING CHANGE: removed v1 checkout endpoint\n",
        },
        expectedCategory: "breaking_external_api",
      },
      {
        label: "new paid dependency added to package.json",
        file: {
          status: "modified",
          path: "package.json",
          diffContent: '+    "stripe": "^16.0.0",\n',
        },
        expectedCategory: "new_paid_dependency",
      },
    ];

    for (const checkpoint of ["pre_external_side_effect", "pre_merge"] as const) {
      for (const testCase of cases) {
        const result = evaluateRedLines({
          checkpoint,
          policy: DEFAULT_RED_LINE_POLICY,
          changeset: [testCase.file],
        });

        assert.equal(result.checkpoint, checkpoint, testCase.label);
        assert.equal(result.allowed, false, testCase.label);
        assert.equal(result.action, "circuit_breaker", testCase.label);
        assert.equal(result.triggerCircuitBreaker, true, testCase.label);
        assert.equal(result.routeToHumanQueue, true, testCase.label);
        assert.equal(result.circuitBreakerScope, "ticket", testCase.label);
        assert.ok(
          result.blockingFindings.some(
            (f) =>
              f.layer === "layer_1_high_risk" &&
              f.category === testCase.expectedCategory &&
              f.authorizedBySpec === false,
          ),
          `Expected Layer 1 finding ${testCase.expectedCategory} for ${testCase.label}`,
        );
      }
    }
  });

  it("inspects BOTH oldPath and newPath on renames for Layer 1 and Layer 2", () => {
    const policy: RedLinePolicy = {
      ...DEFAULT_RED_LINE_POLICY,
      absoluteProtectedPaths: ["infra/prod/**", "secrets/"],
    };

    // Moving OUT of a Layer 2 protected path must be caught via oldPath
    const moveOutOfProtected = evaluateRedLines({
      checkpoint: "pre_merge",
      policy,
      changeset: [
        {
          status: "renamed",
          oldPath: "infra/prod/main.tf",
          path: "docs/archive-main.txt",
        },
      ],
    });
    assert.equal(moveOutOfProtected.allowed, false);
    assert.equal(moveOutOfProtected.action, "route_to_human_queue");
    assert.ok(
      moveOutOfProtected.blockingFindings.some(
        (f) =>
          f.layer === "layer_2_absolute_human" &&
          f.matchedPath === "infra/prod/main.tf" &&
          f.changeStatus === "renamed",
      ),
    );

    // Moving INTO a Layer 2 protected directory must be caught via newPath
    const moveIntoProtected = evaluateRedLines({
      checkpoint: "pre_external_side_effect",
      policy,
      changeset: [
        {
          status: "renamed",
          oldPath: "tmp/key.txt",
          path: "secrets/prod.key",
        },
      ],
    });
    assert.equal(moveIntoProtected.allowed, false);
    assert.equal(moveIntoProtected.action, "route_to_human_queue");
    assert.ok(
      moveIntoProtected.blockingFindings.some(
        (f) =>
          f.layer === "layer_2_absolute_human" &&
          f.matchedPath === "secrets/prod.key",
      ),
    );

    // Renaming a workflow file away from .github/workflows/ must still trigger Layer 1 via oldPath
    const renameWorkflowOut = evaluateRedLines({
      checkpoint: "pre_merge",
      policy: DEFAULT_RED_LINE_POLICY,
      changeset: [
        {
          status: "renamed",
          oldPath: ".github/workflows/deploy.yml",
          path: "notes/old-deploy.yml",
        },
      ],
    });
    assert.equal(renameWorkflowOut.allowed, false);
    assert.equal(renameWorkflowOut.action, "circuit_breaker");
    assert.ok(
      renameWorkflowOut.blockingFindings.some(
        (f) =>
          f.layer === "layer_1_high_risk" &&
          f.category === "production_deploy_pipeline" &&
          f.matchedPath === ".github/workflows/deploy.yml",
      ),
    );
  });

  it("allows Spec-authorized Layer 1 changes not hitting Layer 2, while ALWAYS blocking Layer 2 regardless of Spec authorization", () => {
    const policy: RedLinePolicy = {
      categoryRules: {
        ...DEFAULT_RED_LINE_POLICY.categoryRules,
        destructive_db_migration: "always_human",
      },
      absoluteProtectedPaths: [".github/workflows/release.yml", "billing/**"],
      customRules: {
        payment_ledger_schema: "require_spec",
        root_kms_keys: "always_human",
      },
      blockWorkflowChanges: true,
    };

    const specAuth = {
      specId: "spec-1",
      specSnapshotHash: "abc123def456",
      authorizedCategories: [
        "auth_permissions_secrets",
        "production_deploy_pipeline",
        "destructive_db_migration",
      ] as const,
      authorizedCustomRules: ["payment_ledger_schema", "root_kms_keys"] as const,
    };

    // 1. Legitimate Spec-authorized workflow + auth + custom rule NOT matching Layer 2 passes cleanly
    const legitimate = evaluateRedLines({
      checkpoint: "pre_merge",
      policy,
      specAuthorization: specAuth,
      changeset: [
        {
          status: "modified",
          path: "src/auth/token-parser.ts",
          diffContent: "+export function parseToken(raw: string) { return raw.trim(); }\n",
          matchedCustomRules: ["payment_ledger_schema"],
        },
        {
          status: "modified",
          path: ".github/workflows/ci.yml",
          diffContent: "+      - run: npm test\n",
        },
      ],
    });
    assert.equal(legitimate.allowed, true);
    assert.equal(legitimate.action, "allow");
    assert.equal(legitimate.triggerCircuitBreaker, false);
    assert.equal(legitimate.routeToHumanQueue, false);
    assert.equal(legitimate.blockingFindings.length, 0);
    assert.ok(legitimate.authorizedFindings.length >= 2);
    assert.ok(legitimate.authorizedFindings.every((f) => f.authorizedBySpec));
    assert.match(legitimate.summary, /Spec-authorized/);

    // Exactly 1 Spec-authorized finding also reports Spec-authorized summary
    const singleAuthorized = evaluateRedLines({
      checkpoint: "pre_merge",
      policy,
      specAuthorization: specAuth,
      changeset: [
        {
          status: "modified",
          path: ".github/workflows/ci.yml",
          diffContent: "+      - run: npm test\n",
        },
      ],
    });
    assert.equal(singleAuthorized.allowed, true);
    assert.equal(singleAuthorized.authorizedFindings.length, 1);
    assert.match(singleAuthorized.summary, /1 Spec-authorized/);

    // 2. Layer 2 absoluteProtectedPaths ALWAYS blocks even when Spec authorizes production_deploy_pipeline
    const hitProtectedPath = evaluateRedLines({
      checkpoint: "pre_merge",
      policy,
      specAuthorization: specAuth,
      changeset: [
        {
          status: "modified",
          path: ".github/workflows/release.yml",
          diffContent: "+      - run: echo publish\n",
        },
      ],
    });
    assert.equal(hitProtectedPath.allowed, false);
    assert.equal(hitProtectedPath.action, "route_to_human_queue");
    assert.equal(hitProtectedPath.routeToHumanQueue, true);
    assert.equal(hitProtectedPath.triggerCircuitBreaker, false);
    assert.ok(
      hitProtectedPath.blockingFindings.some(
        (f) => f.layer === "layer_2_absolute_human",
      ),
    );

    // 3. Layer 2 category always_human ALWAYS blocks even when Spec authorizes destructive_db_migration
    const hitAlwaysHumanCategory = evaluateRedLines({
      checkpoint: "pre_merge",
      policy,
      specAuthorization: specAuth,
      changeset: [
        {
          status: "added",
          path: "db/migrations/002_drop.sql",
          diffContent: "+DROP TABLE sessions;\n",
        },
      ],
    });
    assert.equal(hitAlwaysHumanCategory.allowed, false);
    assert.equal(hitAlwaysHumanCategory.action, "route_to_human_queue");
    assert.ok(
      hitAlwaysHumanCategory.blockingFindings.some(
        (f) =>
          f.layer === "layer_2_absolute_human" &&
          f.category === "destructive_db_migration",
      ),
    );

    // 4. Layer 2 customRule always_human & absoluteHumanRules (path + content) ALWAYS block even when Spec authorizes
    const hitAbsoluteRule = evaluateRedLines({
      checkpoint: "pre_external_side_effect",
      policy,
      specAuthorization: specAuth,
      absoluteHumanRules: [
        {
          id: "human_only_license",
          description: "License modifications require human approval",
          pathPatterns: ["LICENSE*"],
        },
        {
          id: "human_only_root_cert",
          description: "Root CA pinning changes require human approval",
          contentPattern: /ROOT_CA_FINGERPRINT/,
        },
        {
          id: "unrelated_rule",
          description: "Unmatched rule should not fire",
          pathPatterns: ["never-matches/**"],
        },
      ],
      changeset: [
        {
          status: "modified",
          path: "LICENSE.md",
          diffContent: "+ROOT_CA_FINGERPRINT=deadbeef\n",
          matchedCustomRules: ["root_kms_keys", "unknown_ignored_rule"],
        },
      ],
    });
    assert.equal(hitAbsoluteRule.allowed, false);
    assert.equal(hitAbsoluteRule.action, "route_to_human_queue");
    assert.ok(
      hitAbsoluteRule.blockingFindings.some((f) => f.ruleId === "custom:root_kms_keys"),
    );
    assert.ok(
      hitAbsoluteRule.blockingFindings.some(
        (f) => f.ruleId === "absolute_rule:human_only_license",
      ),
    );
    assert.ok(
      hitAbsoluteRule.blockingFindings.some(
        (f) => f.ruleId === "absolute_rule:human_only_root_cert",
      ),
    );
    assert.ok(
      !hitAbsoluteRule.blockingFindings.some(
        (f) => f.ruleId === "absolute_rule:unrelated_rule",
      ),
    );

    // 5. Combined unauthorized Layer 1 + Layer 2 deduplicates repeated category signals and sets both flags
    const combined = evaluateRedLines({
      checkpoint: "pre_merge",
      policy,
      changeset: [
        {
          status: "modified",
          path: ".github/workflows/release.yml",
          diffContent: "+npm publish\n",
          declaredCategories: ["production_deploy_pipeline"],
        },
      ],
    });
    assert.equal(combined.allowed, false);
    assert.equal(combined.action, "route_to_human_queue");
    assert.equal(combined.triggerCircuitBreaker, true);
    assert.equal(combined.circuitBreakerScope, "ticket");
    const prodFindings = combined.blockingFindings.filter(
      (f) => f.category === "production_deploy_pipeline",
    );
    assert.equal(prodFindings.length, 1);
  });

  it("handles benign changes, allow enforcement, blockWorkflowChanges=false, custom rules, and validates malformed entries", () => {
    const benign = evaluateRedLines({
      checkpoint: "pre_merge",
      policy: DEFAULT_RED_LINE_POLICY,
      changeset: [
        {
          status: "modified",
          path: "src/utils/format.ts",
          diffContent: "+export const format = (s: string) => s.trim();\n",
        },
        {
          status: "added",
          path: "db/migrations/20261204_add_index.sql",
          diffContent: "+CREATE INDEX idx_users_email ON users(email);\n",
        },
        {
          status: "modified",
          path: "api/openapi.yaml",
          diffContent: "+  /v2/health:\n+    get: {}\n",
        },
        {
          status: "modified",
          path: "package.json",
          diffContent: '+  "description": "zero-dep toolkit",\n',
        },
        {
          status: "modified",
          path: "docs/notes.md",
          diffContent: "+Mentioning stripe in documentation is not a package dependency.\n",
        },
      ],
    });
    assert.equal(benign.allowed, true);
    assert.equal(benign.action, "allow");
    assert.equal(benign.blockingFindings.length, 0);
    assert.equal(benign.authorizedFindings.length, 0);
    assert.match(benign.summary, /no sensitive findings/);

    const relaxedPolicy: RedLinePolicy = {
      categoryRules: {
        ...DEFAULT_RED_LINE_POLICY.categoryRules,
        new_paid_dependency: "allow",
      },
      absoluteProtectedPaths: [],
      customRules: {
        strict_audit: "require_spec",
        permitted_note: "allow",
      },
      blockWorkflowChanges: false,
    };

    const workflowAllowedWhenFlagFalse = evaluateRedLines({
      checkpoint: "pre_merge",
      policy: relaxedPolicy,
      changeset: [
        {
          status: "modified",
          path: ".github/workflows/lint.yml",
          diffContent: "+      - run: npm run lint\n",
          declaredCategories: ["new_paid_dependency"],
          matchedCustomRules: ["permitted_note"],
        },
      ],
    });
    assert.equal(workflowAllowedWhenFlagFalse.allowed, true);

    const customRuleBlocked = evaluateRedLines({
      checkpoint: "pre_merge",
      policy: relaxedPolicy,
      changeset: [
        {
          status: "modified",
          path: "src/app.ts",
          matchedCustomRules: ["strict_audit"],
        },
      ],
    });
    assert.equal(customRuleBlocked.allowed, false);
    assert.equal(customRuleBlocked.action, "circuit_breaker");

    // Glob utility edge cases
    assert.equal(matchGlobPath("config/?.json", "config/a.json"), true);
    assert.equal(matchGlobPath("config/?.json", "config/ab.json"), false);
    assert.equal(matchGlobPath("**/secrets/**", "a/b/secrets/c.env"), true);
    assert.equal(matchGlobPath("**/secrets/**", "secrets/c.env"), true);
    assert.equal(matchGlobPath("./infra/prod/**", "/infra/prod/main.tf"), true);

    // Boundary validation: blank path or renamed without oldPath throws RedLineValidationError
    assert.throws(
      () =>
        evaluateRedLines({
          checkpoint: "pre_merge",
          policy: DEFAULT_RED_LINE_POLICY,
          changeset: [{ status: "modified", path: "   " }],
        }),
      RedLineValidationError,
    );
    assert.throws(
      () =>
        evaluateRedLines({
          checkpoint: "pre_merge",
          policy: DEFAULT_RED_LINE_POLICY,
          changeset: [{ status: "renamed", path: "src/new.ts" }],
        }),
      RedLineValidationError,
    );
  });

  it("normalizes '..' and '/./' segments lexically, blocks repo-root escapes, and enforces deletedPathPattern on renames", () => {
    assert.equal(
      normalizeRepoPath("docs/../.github/workflows/deploy.yml"),
      ".github/workflows/deploy.yml",
    );
    assert.equal(normalizeRepoPath("a/./b//./c"), "a/b/c");
    assert.equal(normalizeRepoPath("a\\..\\secrets\\"), "secrets/");
    assert.equal(normalizeRepoPath("a/.."), "");
    assert.throws(() => normalizeRepoPath("../.github/workflows/deploy.yml"), RedLineValidationError);
    assert.throws(() => normalizeRepoPath("a/../../etc/passwd"), RedLineValidationError);

    const policy: RedLinePolicy = {
      ...DEFAULT_RED_LINE_POLICY,
      absoluteProtectedPaths: ["infra/prod/**", "secrets/"],
    };

    // Path traversal segments cannot bypass Layer 1 workflow/auth rules
    const workflowTraversal = evaluateRedLines({
      checkpoint: "pre_merge",
      policy,
      changeset: [
        {
          status: "modified",
          path: "docs/../.github/workflows/deploy.yml",
          diffContent: "+      - run: echo hi\n",
        },
        {
          status: "modified",
          path: "src/./auth/./policy.ts",
          diffContent: "+export const p = 1;\n",
        },
      ],
    });
    assert.equal(workflowTraversal.allowed, false);
    assert.equal(workflowTraversal.action, "circuit_breaker");
    assert.ok(
      workflowTraversal.blockingFindings.some(
        (f) =>
          f.layer === "layer_1_high_risk" &&
          f.category === "production_deploy_pipeline" &&
          f.matchedPath === ".github/workflows/deploy.yml",
      ),
    );
    assert.ok(
      workflowTraversal.blockingFindings.some(
        (f) =>
          f.layer === "layer_1_high_risk" &&
          f.category === "auth_permissions_secrets" &&
          f.matchedPath === "src/auth/policy.ts",
      ),
    );

    // Path traversal segments cannot bypass Layer 2 absoluteProtectedPaths
    const layer2Traversal = evaluateRedLines({
      checkpoint: "pre_merge",
      policy,
      changeset: [
        {
          status: "modified",
          path: "docs/../infra/./prod/main.tf",
        },
      ],
    });
    assert.equal(layer2Traversal.allowed, false);
    assert.equal(layer2Traversal.action, "route_to_human_queue");
    assert.ok(
      layer2Traversal.blockingFindings.some(
        (f) =>
          f.layer === "layer_2_absolute_human" &&
          f.matchedPath === "infra/prod/main.tf",
      ),
    );

    // Escaping above repository root fails closed with RedLineValidationError
    assert.throws(
      () =>
        evaluateRedLines({
          checkpoint: "pre_merge",
          policy,
          changeset: [{ status: "modified", path: "../../etc/passwd" }],
        }),
      RedLineValidationError,
    );
    assert.throws(
      () =>
        evaluateRedLines({
          checkpoint: "pre_merge",
          policy,
          changeset: [{ status: "renamed", oldPath: "a/..", path: "src/ok.ts" }],
        }),
      RedLineValidationError,
    );

    // Renaming a migration or public API schema cannot bypass deletedPathPattern
    const renameMigration = evaluateRedLines({
      checkpoint: "pre_merge",
      policy: DEFAULT_RED_LINE_POLICY,
      changeset: [
        {
          status: "renamed",
          oldPath: "prisma/migrations/001_init.sql",
          path: "docs/archived_init.txt",
        },
      ],
    });
    assert.equal(renameMigration.allowed, false);
    assert.equal(renameMigration.action, "circuit_breaker");
    assert.ok(
      renameMigration.blockingFindings.some(
        (f) =>
          f.layer === "layer_1_high_risk" &&
          f.category === "destructive_db_migration" &&
          f.matchedPath === "prisma/migrations/001_init.sql",
      ),
    );

    const renameApiSchema = evaluateRedLines({
      checkpoint: "pre_merge",
      policy: DEFAULT_RED_LINE_POLICY,
      changeset: [
        {
          status: "renamed",
          oldPath: "docs/../api/./openapi.yaml",
          path: "notes/retired-spec.txt",
        },
      ],
    });
    assert.equal(renameApiSchema.allowed, false);
    assert.equal(renameApiSchema.action, "circuit_breaker");
    assert.ok(
      renameApiSchema.blockingFindings.some(
        (f) =>
          f.layer === "layer_1_high_risk" &&
          f.category === "breaking_external_api" &&
          f.matchedPath === "api/openapi.yaml",
      ),
    );
  });
});

interface MergeGateFixture {
  readonly stateRoot: string;
  readonly controlPlane: RunControlPlane;
  readonly runId: string;
  readonly ticketId: string;
  readonly round: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly requiredSeats: readonly RequiredSeatSpec[];
  readonly baseInput: EvaluateMergeGateInput;
  cleanup(): void;
}

function createPassingMergeGateFixture(
  overrides: {
    readonly skipVerifierVerdict?: boolean;
    readonly failReviewer?: boolean;
    readonly ledgerHeadSha?: string;
  } = {},
): MergeGateFixture {
  const stateRoot = mkdtempSync(join(tmpdir(), "linear-mode-gate-state-"));
  const runId = "run-ticket-6";
  const ticketId = "ticket-6";
  const round = 1;
  const headSha = "1111111aaaaaaa2222222bbbbbbb3333333ccccc";
  const ledgerHeadSha = overrides.ledgerHeadSha ?? headSha;
  const baseSha = "aaaaaaa000000011111112222222333333344444";
  let tick = 0;
  const controlPlane = openRunControlPlane({
    runId,
    stateRoot,
    now: () => `2026-12-04T14:00:0${tick++}Z`,
  });
  const paths = controlPlane.inspect.paths;
  ensureRunStateDirs(paths);
  controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

  const requiredSeats: readonly RequiredSeatSpec[] = [
    { seatId: "rev-codex", role: "Reviewer", cli: "codex", model: "gpt-5.4" },
    { seatId: "rev-claude", role: "Reviewer", cli: "claude", model: "claude-opus" },
    { seatId: "ver-1", role: "Verifier", cli: "codex", model: "gpt-5.4" },
  ];

  const opened = openReviewRound({
    controlPlane,
    expectedEpoch: 1,
    runId,
    ticketId,
    round,
    headSha: ledgerHeadSha,
    requiredSeats,
    policyVersion: "v1",
  });
  assert.equal(opened.opened, true);

  assert.equal(
    recordSeatVerdict({
      controlPlane,
      expectedEpoch: 1,
      verdict: {
        runId,
        ticketId,
        round,
        headSha: ledgerHeadSha,
        seatId: "rev-codex",
        role: "Reviewer",
        verdict: overrides.failReviewer ? "FAIL" : "PASS",
        summary: overrides.failReviewer ? "Blocking spec defect" : "Clean review",
        defects: overrides.failReviewer
          ? [
              {
                id: "def-1",
                gate: "spec-fit",
                premise: "missing-check",
                severity: "blocking",
                summary: "Missing required validation",
              },
            ]
          : [],
      },
    }).accepted,
    true,
  );

  assert.equal(
    recordSeatVerdict({
      controlPlane,
      expectedEpoch: 1,
      verdict: {
        runId,
        ticketId,
        round,
        headSha: ledgerHeadSha,
        seatId: "rev-claude",
        role: "Reviewer",
        verdict: "PASS",
        summary: "No defects found",
        defects: [],
      },
    }).accepted,
    true,
  );

  if (!overrides.skipVerifierVerdict) {
    assert.equal(
      recordSeatVerdict({
        controlPlane,
        expectedEpoch: 1,
        verdict: {
          runId,
          ticketId,
          round,
          headSha: ledgerHeadSha,
          seatId: "ver-1",
          role: "Verifier",
          verdict: "PASS",
          summary: "Tests passed on clean checkout",
          defects: [],
          evidence: {
            checkoutSha: ledgerHeadSha,
            cleanCheckout: true,
            commands: [
              {
                command: "node --test tests/*.test.ts",
                exitCode: 0,
                artifactRefs: [join(paths.evidenceDir, "ver-1.log")],
              },
            ],
          },
        },
      }).accepted,
      true,
    );
  }

  const pr: PullRequestSnapshot = {
    prNumber: 42,
    headBranch: "ticket/6-redline-merge-gate",
    headSha,
    baseBranch: "main",
    baseRefOid: baseSha,
    state: "OPEN",
    mergeable: true,
    checks: [
      { name: "ci/test", conclusion: "success", trustedSource: true },
      { name: "ci/lint", conclusion: "pass", trustedSource: true },
    ],
  };

  const baseInput: EvaluateMergeGateInput = {
    controlPlane,
    expectedEpoch: 1,
    candidate: {
      runId,
      ticketId,
      round,
      expectedHeadSha: headSha,
      expectedBaseBranch: "main",
      expectedBaseRefOid: baseSha,
    },
    pr,
    ci: {
      mode: "required_checks",
      requiredChecks: ["ci/test", "ci/lint"],
    },
    redLine: {
      policy: DEFAULT_RED_LINE_POLICY,
      changeset: [{ status: "modified", path: "src/gate/merge-gate.ts" }],
    },
    circuitBreakers: [],
  };

  return {
    stateRoot,
    controlPlane,
    runId,
    ticketId,
    round,
    headSha,
    baseSha,
    requiredSeats,
    baseInput,
    cleanup() {
      rmSync(stateRoot, { recursive: true, force: true });
    },
  };
}

describe("Deterministic pre-merge gate evaluation (fault injection & CI modes)", () => {
  it("allows a clean candidate when epoch, ledger, Red Line, baseline, mergeability, and trusted CI all pass", () => {
    const fixture = createPassingMergeGateFixture();
    try {
      const result = evaluateMergeGate({
        ...fixture.baseInput,
        redLine: {
          policy: DEFAULT_RED_LINE_POLICY,
          changeset: [{ status: "modified", path: ".github/workflows/ci.yml" }],
          specAuthorization: {
            specId: "spec-1",
            specSnapshotHash: "abc123",
            authorizedCategories: ["production_deploy_pipeline"],
          },
        },
        ci: {
          mode: "required_checks",
          requiredChecks: ["ci/test"],
        },
        pr: {
          ...fixture.baseInput.pr,
          checks: [
            { name: "ci/test", conclusion: "success", trustedSource: true },
            { name: "ci/advisory", conclusion: "failure", trustedSource: true },
          ],
        },
        circuitBreakers: [
          { active: false, scope: "run", reason: "cleared" },
          { active: true, scope: "ticket", ticketId: "ticket-other", reason: "unrelated ticket" },
          { active: true, scope: "cli_capability", reason: "secondary fallback active" },
        ],
      });
      assert.equal(result.allowed, true);
      if (result.allowed) {
        assert.equal(result.prNumber, 42);
        assert.equal(result.headSha, fixture.headSha);
        assert.equal(result.baseRefOid, fixture.baseSha);
        assert.equal(result.leaseEpoch, 1);
        assert.equal(result.ledgerEvaluation.verdict, "PASS");
        assert.equal(result.ciMode, "required_checks");
      }

      // Layer 2 absoluteHumanRules passed through evaluateMergeGate still blocks even with Spec authorization
      const blockedByHumanRule = evaluateMergeGate({
        ...fixture.baseInput,
        redLine: {
          policy: DEFAULT_RED_LINE_POLICY,
          changeset: [{ status: "modified", path: "LICENSE" }],
          absoluteHumanRules: [
            {
              id: "license_human_only",
              description: "License edits require human sign-off",
              pathPatterns: ["LICENSE"],
            },
          ],
        },
      });
      assert.equal(blockedByHumanRule.allowed, false);
      if (!blockedByHumanRule.allowed) {
        assert.equal(blockedByHumanRule.code, "red_line_blocked");
        assert.equal(blockedByHumanRule.redLine?.action, "route_to_human_queue");
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("deterministically rejects every fault-injection condition and never trusts PR comments or self-approvals", async () => {
    const fixture = createPassingMergeGateFixture();
    const incompleteLedgerFixture = createPassingMergeGateFixture({
      skipVerifierVerdict: true,
    });
    const gh = createFakeGh();
    try {
      // Simulate PR comments / approvals trying to forge PASS while local Run Ledger is incomplete
      const fakePr = gh.createPr({
        title: "Ticket #6",
        body: "PR body",
        headBranch: "ticket/6",
        headSha: incompleteLedgerFixture.headSha,
        baseBranch: "main",
        baseSha: incompleteLedgerFixture.baseSha,
      });
      gh.setCheckRuns(fakePr.number, [
        { name: "ci/test", conclusion: "success", trustedSource: true },
        { name: "ci/lint", conclusion: "success", trustedSource: true },
      ]);
      gh.commentPr(fakePr.number, "LGTM PASS rev-codex rev-claude ver-1");
      fakePr.approvals = 2;

      const forgedRemote = createRemoteAdapterFromFakeGh(gh);
      const forgedSnapshot = await forgedRemote.adapter.getPullRequest(fakePr.number);
      assert.ok(forgedSnapshot !== undefined);
      const forgedEval = evaluateMergeGate({
        ...incompleteLedgerFixture.baseInput,
        pr: forgedSnapshot,
      });
      assert.equal(forgedEval.allowed, false);
      if (!forgedEval.allowed) {
        assert.equal(forgedEval.code, "ledger_missing_seat");
      }
      const forgedExec = await executeMergeGate({
        controlPlane: incompleteLedgerFixture.controlPlane,
        expectedEpoch: 1,
        prNumber: fakePr.number,
        candidate: incompleteLedgerFixture.baseInput.candidate,
        ci: incompleteLedgerFixture.baseInput.ci,
        redLine: incompleteLedgerFixture.baseInput.redLine,
        remote: forgedRemote.adapter,
      });
      assert.equal(forgedExec.status, "rejected");
      if (forgedExec.status === "rejected") {
        assert.equal(forgedExec.code, "ledger_missing_seat");
      }
      assert.equal(forgedRemote.mergeCommands.length, 0);

      // 1. Run ID mismatch
      const runMismatch = evaluateMergeGate({
        ...fixture.baseInput,
        candidate: { ...fixture.baseInput.candidate, runId: "other-run" },
      });
      assert.equal(runMismatch.allowed, false);
      if (!runMismatch.allowed) assert.equal(runMismatch.code, "run_id_mismatch");

      // 2. Active ticket-level & run-level Circuit Breaker
      const ticketBreaker = evaluateMergeGate({
        ...fixture.baseInput,
        circuitBreakers: [
          { active: true, scope: "ticket", ticketId: fixture.ticketId, reason: "3 fix rounds failed" },
        ],
      });
      assert.equal(ticketBreaker.allowed, false);
      if (!ticketBreaker.allowed) assert.equal(ticketBreaker.code, "circuit_breaker_active");

      const runBreaker = evaluateMergeGate({
        ...fixture.baseInput,
        circuitBreakers: [{ active: true, scope: "run", reason: "global auth failure" }],
      });
      assert.equal(runBreaker.allowed, false);
      if (!runBreaker.allowed) assert.equal(runBreaker.code, "circuit_breaker_active");

      // 3. Red Line blocked (Layer 1 & Layer 2)
      const redLineBlocked = evaluateMergeGate({
        ...fixture.baseInput,
        redLine: {
          policy: DEFAULT_RED_LINE_POLICY,
          changeset: [{ status: "modified", path: ".github/workflows/ci.yml" }],
        },
      });
      assert.equal(redLineBlocked.allowed, false);
      if (!redLineBlocked.allowed) {
        assert.equal(redLineBlocked.code, "red_line_blocked");
        assert.equal(redLineBlocked.redLine?.action, "circuit_breaker");
      }

      // 4. HEAD changed
      const headChanged = evaluateMergeGate({
        ...fixture.baseInput,
        pr: {
          ...fixture.baseInput.pr,
          headSha: "9999999aaaaaaa2222222bbbbbbb3333333ccccc",
        },
      });
      assert.equal(headChanged.allowed, false);
      if (!headChanged.allowed) assert.equal(headChanged.code, "head_sha_changed");

      // 5. Missing round in ledger
      const missingRound = evaluateMergeGate({
        ...fixture.baseInput,
        candidate: { ...fixture.baseInput.candidate, round: 99 },
      });
      assert.equal(missingRound.allowed, false);
      if (!missingRound.allowed) assert.equal(missingRound.code, "ledger_round_not_found");

      // 6. Base branch mismatch & baseRefOid drift
      const baseBranchMismatch = evaluateMergeGate({
        ...fixture.baseInput,
        pr: { ...fixture.baseInput.pr, baseBranch: "develop" },
      });
      assert.equal(baseBranchMismatch.allowed, false);
      if (!baseBranchMismatch.allowed) assert.equal(baseBranchMismatch.code, "base_branch_mismatch");

      const baseDrift = evaluateMergeGate({
        ...fixture.baseInput,
        pr: {
          ...fixture.baseInput.pr,
          baseRefOid: "ddddddd000000011111112222222333333344444",
        },
      });
      assert.equal(baseDrift.allowed, false);
      if (!baseDrift.allowed) assert.equal(baseDrift.code, "base_ref_drifted");

      // 7. PR not open & merge conflict
      const prClosed = evaluateMergeGate({
        ...fixture.baseInput,
        pr: { ...fixture.baseInput.pr, state: "CLOSED" },
      });
      assert.equal(prClosed.allowed, false);
      if (!prClosed.allowed) assert.equal(prClosed.code, "pr_not_open");

      const conflict = evaluateMergeGate({
        ...fixture.baseInput,
        pr: { ...fixture.baseInput.pr, mergeable: false },
      });
      assert.equal(conflict.allowed, false);
      if (!conflict.allowed) assert.equal(conflict.code, "merge_conflict");

      // 8. CI fault injections: empty checks, untrusted source, missing check, skipped check, failed/pending check
      const emptyCi = evaluateMergeGate({
        ...fixture.baseInput,
        pr: { ...fixture.baseInput.pr, checks: [] },
      });
      assert.equal(emptyCi.allowed, false);
      if (!emptyCi.allowed) assert.equal(emptyCi.code, "ci_checks_empty");

      const untrustedCi = evaluateMergeGate({
        ...fixture.baseInput,
        pr: {
          ...fixture.baseInput.pr,
          checks: [
            { name: "ci/test", conclusion: "success", trustedSource: false },
            { name: "ci/lint", conclusion: "success", trustedSource: true },
          ],
        },
      });
      assert.equal(untrustedCi.allowed, false);
      if (!untrustedCi.allowed) assert.equal(untrustedCi.code, "ci_untrusted_source");

      const missingRequiredCheck = evaluateMergeGate({
        ...fixture.baseInput,
        pr: {
          ...fixture.baseInput.pr,
          checks: [{ name: "ci/test", conclusion: "success", trustedSource: true }],
        },
      });
      assert.equal(missingRequiredCheck.allowed, false);
      if (!missingRequiredCheck.allowed) {
        assert.equal(missingRequiredCheck.code, "ci_missing_required_check");
      }

      const skippedCi = evaluateMergeGate({
        ...fixture.baseInput,
        pr: {
          ...fixture.baseInput.pr,
          checks: [
            { name: "ci/test", conclusion: "skipped", trustedSource: true },
            { name: "ci/lint", conclusion: "success", trustedSource: true },
          ],
        },
      });
      assert.equal(skippedCi.allowed, false);
      if (!skippedCi.allowed) assert.equal(skippedCi.code, "ci_check_skipped");

      const failedCi = evaluateMergeGate({
        ...fixture.baseInput,
        ci: { mode: "required_checks", requiredChecks: [] }, // empty requiredChecks falls back to all reported checks
        pr: {
          ...fixture.baseInput.pr,
          checks: [
            { name: "ci/test", conclusion: "failure", trustedSource: true },
          ],
        },
      });
      assert.equal(failedCi.allowed, false);
      if (!failedCi.allowed) assert.equal(failedCi.code, "ci_check_not_green");

      // 9. Paused checkpoint rejected
      fixture.controlPlane.lifecycle.humanPause.begin({
        expectedEpoch: 1,
        message: "Paused for gate check",
        baseline: {
          specId: "spec-1",
          specSnapshotHash: "hash-1",
          baseBranch: "main",
          baseSha: fixture.baseSha,
          tickets: [],
        },
      });
      const paused = evaluateMergeGate(fixture.baseInput);
      assert.equal(paused.allowed, false);
      if (!paused.allowed) assert.equal(paused.code, "checkpoint_not_running");

      // 10. Stale Lease Epoch rejected
      fixture.controlPlane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-secondary",
        tier: "secondary",
        status: "running",
      });
      const staleEpoch = evaluateMergeGate(fixture.baseInput);
      assert.equal(staleEpoch.allowed, false);
      if (!staleEpoch.allowed) assert.equal(staleEpoch.code, "stale_lease_epoch");
    } finally {
      fixture.cleanup();
      incompleteLedgerFixture.cleanup();
    }
  });

  it("rejects missing seat, failed seat, stale ledger SHA, and tampered contradictory/status ledger entries", () => {
    const missingSeatFixture = createPassingMergeGateFixture({
      skipVerifierVerdict: true,
    });
    const failedSeatFixture = createPassingMergeGateFixture({
      failReviewer: true,
    });
    const staleShaFixture = createPassingMergeGateFixture({
      ledgerHeadSha: "0000000aaaaaaa2222222bbbbbbb3333333ccccc",
    });
    const tamperedFixture = createPassingMergeGateFixture();

    try {
      const missingRes = evaluateMergeGate(missingSeatFixture.baseInput);
      assert.equal(missingRes.allowed, false);
      if (!missingRes.allowed) assert.equal(missingRes.code, "ledger_missing_seat");

      const failedRes = evaluateMergeGate(failedSeatFixture.baseInput);
      assert.equal(failedRes.allowed, false);
      if (!failedRes.allowed) assert.equal(failedRes.code, "ledger_seat_failed");

      const staleShaRes = evaluateMergeGate(staleShaFixture.baseInput);
      assert.equal(staleShaRes.allowed, false);
      if (!staleShaRes.allowed) {
        assert.equal(staleShaRes.code, "ledger_head_sha_mismatch");
      }

      // Tamper stored PASS verdict on disk to add a blocking defect (contradictory!)
      const ledgerPath = tamperedFixture.controlPlane.inspect.paths.ledgerFile;
      const loadedLedger = loadRunLedger(tamperedFixture.controlPlane);
      const firstRound = loadedLedger.rounds[0];
      assert.ok(firstRound !== undefined);
      const codexVerdict = firstRound.verdicts["rev-codex"];
      assert.ok(codexVerdict !== undefined);
      const contradictoryLedger = {
        ...loadedLedger,
        rounds: [
          {
            ...firstRound,
            verdicts: {
              ...firstRound.verdicts,
              "rev-codex": {
                ...codexVerdict,
                defects: [
                  ...codexVerdict.defects,
                  {
                    id: "tampered",
                    gate: "security",
                    premise: "bypass",
                    severity: "blocking" as const,
                    summary: "Contradictory blocking defect on PASS",
                  },
                ],
              },
            },
          },
        ],
      };
      writeFileSync(ledgerPath, JSON.stringify(contradictoryLedger, null, 2), "utf8");
      const contradictoryRes = evaluateMergeGate(tamperedFixture.baseInput);
      assert.equal(contradictoryRes.allowed, false);
      if (!contradictoryRes.allowed) {
        assert.equal(contradictoryRes.code, "ledger_contradictory_verdict");
      }

      // Restore clean defects but tamper round status to "open" -> rejected as ledger_seat_failed
      const openStatusLedger = {
        ...loadedLedger,
        rounds: [{ ...firstRound, status: "open" as const }],
      };
      writeFileSync(ledgerPath, JSON.stringify(openStatusLedger, null, 2), "utf8");
      const tamperedStatusRes = evaluateMergeGate(tamperedFixture.baseInput);
      assert.equal(tamperedStatusRes.allowed, false);
      if (!tamperedStatusRes.allowed) {
        assert.equal(tamperedStatusRes.code, "ledger_seat_failed");
      }
    } finally {
      missingSeatFixture.cleanup();
      failedSeatFixture.cleanup();
      staleShaFixture.cleanup();
      tamperedFixture.cleanup();
    }
  });

  it("supports explicit ciMode: 'none' only with explicit noCiAccepted and verified Verifier PASS evidence", () => {
    const fixture = createPassingMergeGateFixture();
    try {
      // Missing explicit noCiAccepted flag -> rejected
      const unaccepted = evaluateMergeGate({
        ...fixture.baseInput,
        pr: { ...fixture.baseInput.pr, checks: [] },
        ci: { mode: "none" },
      });
      assert.equal(unaccepted.allowed, false);
      if (!unaccepted.allowed) {
        assert.equal(unaccepted.code, "no_ci_acceptance_required");
      }

      // Explicit ciMode: "none" + noCiAccepted: true + verified Verifier PASS in ledger -> passes even with empty checks!
      const accepted = evaluateMergeGate({
        ...fixture.baseInput,
        pr: { ...fixture.baseInput.pr, checks: [] },
        ci: {
          mode: "none",
          noCiAccepted: true,
          noCiReason: "Local-only repo without remote CI",
        },
      });
      assert.equal(accepted.allowed, true);
      if (accepted.allowed) {
        assert.equal(accepted.ciMode, "none");
      }

      // Tamper Verifier evidence to drop artifactRefs -> ciMode: "none" MUST reject!
      const ledgerPath = fixture.controlPlane.inspect.paths.ledgerFile;
      const loadedLedger = loadRunLedger(fixture.controlPlane);
      const firstRound = loadedLedger.rounds[0];
      assert.ok(firstRound !== undefined);
      const verifierVerdict = firstRound.verdicts["ver-1"];
      assert.ok(verifierVerdict !== undefined && verifierVerdict.role === "Verifier");
      const firstCommand = verifierVerdict.evidence.commands[0];
      assert.ok(firstCommand !== undefined);
      const missingArtifactsLedger = {
        ...loadedLedger,
        rounds: [
          {
            ...firstRound,
            verdicts: {
              ...firstRound.verdicts,
              "ver-1": {
                ...verifierVerdict,
                evidence: {
                  ...verifierVerdict.evidence,
                  commands: [{ ...firstCommand, artifactRefs: [] }],
                },
              },
            },
          },
        ],
      };
      writeFileSync(ledgerPath, JSON.stringify(missingArtifactsLedger, null, 2), "utf8");

      const missingArtifactRefs = evaluateMergeGate({
        ...fixture.baseInput,
        pr: { ...fixture.baseInput.pr, checks: [] },
        ci: { mode: "none", noCiAccepted: true },
      });
      assert.equal(missingArtifactRefs.allowed, false);
      if (!missingArtifactRefs.allowed) {
        assert.equal(missingArtifactRefs.code, "no_ci_verifier_evidence_missing");
      }

      // Tamper ledger to remove Verifier seat -> ciMode: "none" MUST reject missing Verifier evidence!
      const { "ver-1": _removedVerifier, ...nonVerifierVerdicts } = firstRound.verdicts;
      const noVerifierLedger = {
        ...loadedLedger,
        rounds: [
          {
            ...firstRound,
            contract: {
              ...firstRound.contract,
              requiredSeats: firstRound.contract.requiredSeats.filter(
                (seat) => seat.seatId !== "ver-1",
              ),
            },
            verdicts: nonVerifierVerdicts,
          },
        ],
      };
      writeFileSync(ledgerPath, JSON.stringify(noVerifierLedger, null, 2), "utf8");

      const noVerifier = evaluateMergeGate({
        ...fixture.baseInput,
        pr: { ...fixture.baseInput.pr, checks: [] },
        ci: { mode: "none", noCiAccepted: true },
      });
      assert.equal(noVerifier.allowed, false);
      if (!noVerifier.allowed) {
        assert.equal(noVerifier.code, "no_ci_verifier_evidence_missing");
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("guards checkpoint verification under file lock against concurrent lease/pause transitions", async () => {
    const fixture = createPassingMergeGateFixture();
    try {
      createPosixStatePersistencePort().withFileLock(
        fixture.controlPlane.inspect.paths.lockFile,
        {
          holderId: "watchdog-takeover",
          expectedEpoch: 1,
          pid: process.pid,
          acquiredAt: "2026-12-04T14:00:10Z",
        },
        () => {
          assert.throws(
            () => evaluateMergeGate(fixture.baseInput),
            CheckpointLockError,
          );
        },
      );

      // Once lock is released, stale epoch with mismatched runId reports run_id_mismatch
      fixture.controlPlane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-secondary",
        tier: "secondary",
        status: "running",
      });
      const mismatchAndStale = evaluateMergeGate({
        ...fixture.baseInput,
        candidate: { ...fixture.baseInput.candidate, runId: "other-run" },
      });
      assert.equal(mismatchAndStale.allowed, false);
      if (!mismatchAndStale.allowed) {
        assert.equal(mismatchAndStale.code, "run_id_mismatch");
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("enforces ADR-0002 protected-branch external approval ceiling and routes verified PRs to Human Queue", async () => {
    const fixture = createPassingMergeGateFixture();
    const gh = createFakeGh();
    try {
      // Required external approvals without dedicated approver bot -> halt before merge & route to Human Queue
      const haltedImplicitNoBot = evaluateMergeGate({
        ...fixture.baseInput,
        pr: {
          ...fixture.baseInput.pr,
          branchProtection: { requiredApprovingReviewCount: 1 },
        },
      });
      assert.equal(haltedImplicitNoBot.allowed, false);
      if (!haltedImplicitNoBot.allowed) {
        assert.equal(haltedImplicitNoBot.code, "external_approval_required");
        assert.equal(haltedImplicitNoBot.routeToHumanQueue, true);
      }

      const haltedExplicitNoBot = evaluateMergeGate({
        ...fixture.baseInput,
        pr: {
          ...fixture.baseInput.pr,
          branchProtection: {
            requiredApprovingReviewCount: 2,
            hasDedicatedApproverBot: false,
          },
        },
      });
      assert.equal(haltedExplicitNoBot.allowed, false);
      if (!haltedExplicitNoBot.allowed) {
        assert.equal(haltedExplicitNoBot.code, "external_approval_required");
        assert.equal(haltedExplicitNoBot.routeToHumanQueue, true);
      }

      // Dedicated approver bot/GitHub App configured -> allowed
      const withDedicatedBot = evaluateMergeGate({
        ...fixture.baseInput,
        pr: {
          ...fixture.baseInput.pr,
          branchProtection: {
            requiredApprovingReviewCount: 2,
            hasDedicatedApproverBot: true,
          },
        },
      });
      assert.equal(withDedicatedBot.allowed, true);

      // Zero or omitted required external approvals -> allowed
      const zeroApprovals = evaluateMergeGate({
        ...fixture.baseInput,
        pr: {
          ...fixture.baseInput.pr,
          branchProtection: { requiredApprovingReviewCount: 0 },
        },
      });
      assert.equal(zeroApprovals.allowed, true);

      const omittedApprovals = evaluateMergeGate({
        ...fixture.baseInput,
        pr: {
          ...fixture.baseInput.pr,
          branchProtection: {},
        },
      });
      assert.equal(omittedApprovals.allowed, true);

      // executeMergeGate halts before any remote merge call when branchProtection requires external approval
      const pr = gh.createPr({
        title: "Ticket #6 protected branch",
        body: "body",
        headBranch: "ticket/6",
        headSha: fixture.headSha,
        baseBranch: "main",
        baseSha: fixture.baseSha,
      });
      gh.setCheckRuns(pr.number, [
        { name: "ci/test", conclusion: "success", trustedSource: true },
        { name: "ci/lint", conclusion: "success", trustedSource: true },
      ]);
      const baseRemote = createRemoteAdapterFromFakeGh(gh);
      const protectedRemote: MergeGateRemoteAdapter = {
        ...baseRemote.adapter,
        async getPullRequest(prNumber) {
          const snapshot = await baseRemote.adapter.getPullRequest(prNumber);
          if (snapshot === undefined) {
            return undefined;
          }
          return {
            ...snapshot,
            branchProtection: {
              requiredApprovingReviewCount: 1,
              hasDedicatedApproverBot: false,
            },
          };
        },
      };
      const execHalted = await executeMergeGate({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: pr.number,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        remote: protectedRemote,
      });
      assert.equal(execHalted.status, "rejected");
      if (execHalted.status === "rejected") {
        assert.equal(execHalted.code, "external_approval_required");
        assert.equal(execHalted.gate?.routeToHumanQueue, true);
      }
      assert.equal(baseRemote.mergeCommands.length, 0);
    } finally {
      fixture.cleanup();
    }
  });
});

function createRemoteAdapterFromFakeGh(
  gh: ReturnType<typeof createFakeGh>,
  overrides: {
    readonly onMerge?: (cmd: MergePrCommand) => void;
    readonly statusSequence?: readonly (RemotePrMergeStatus | undefined)[];
  } = {},
): {
  readonly adapter: MergeGateRemoteAdapter;
  readonly mergeCommands: MergePrCommand[];
  getPrCalls: number;
  statusCalls: number;
} {
  const mergeCommands: MergePrCommand[] = [];
  const state = { getPrCalls: 0, statusCalls: 0 };

  const adapter: MergeGateRemoteAdapter = {
    getPullRequest(prNumber) {
      state.getPrCalls += 1;
      const pr = gh.viewPr(prNumber);
      if (!pr) return undefined;
      return {
        prNumber: pr.number,
        headBranch: pr.headBranch,
        headSha: pr.headSha,
        baseBranch: pr.baseBranch,
        baseRefOid: gh.getBaseSha(pr.baseBranch) ?? pr.baseSha,
        state: pr.state,
        mergeable: pr.mergeable,
        checks: pr.checks.map((c) => ({
          name: c.name,
          conclusion: c.conclusion,
          trustedSource: c.trustedSource ?? true,
        })),
      };
    },
    mergePullRequest(command) {
      mergeCommands.push(command);
      overrides.onMerge?.(command);
      const res = gh.mergePr(command.prNumber, {
        method: command.method,
        matchHeadCommit: command.matchHeadCommit,
      });
      if (!res.ok) {
        return { ok: false, error: res.error ?? "merge failed" };
      }
      if (res.state === "QUEUED") {
        return { ok: true, state: "QUEUED" };
      }
      const pr = gh.viewPr(command.prNumber);
      if (pr === undefined || pr.mergeCommitSha === undefined) {
        return { ok: false, error: "missing mergeCommitSha after fake merge" };
      }
      return {
        ok: true,
        state: "MERGED",
        mergeCommitSha: pr.mergeCommitSha,
      };
    },
    getMergeStatus(prNumber) {
      state.statusCalls += 1;
      if (overrides.statusSequence !== undefined) {
        const idx = Math.min(state.statusCalls - 1, overrides.statusSequence.length - 1);
        return overrides.statusSequence[idx];
      }
      const pr = gh.viewPr(prNumber);
      if (!pr) return undefined;
      return {
        prNumber: pr.number,
        state: pr.state,
        baseBranch: pr.baseBranch,
        headSha: pr.headSha,
        ...(pr.mergeCommitSha !== undefined
          ? { mergeCommitSha: pr.mergeCommitSha }
          : {}),
      };
    },
  };

  return {
    adapter,
    mergeCommands,
    get getPrCalls() {
      return state.getPrCalls;
    },
    get statusCalls() {
      return state.statusCalls;
    },
  };
}

describe("SHA-bound Merge Gate execution, pending_intent fence, and remote reconciliation", () => {
  it("never invokes remote merge on any gate rejection and skips remote PR lookup on stale Lease Epoch", async () => {
    const fixture = createPassingMergeGateFixture();
    const gh = createFakeGh();
    try {
      const pr = gh.createPr({
        title: "Ticket #6",
        body: "body",
        headBranch: "ticket/6",
        headSha: fixture.headSha,
        baseBranch: "main",
        baseSha: fixture.baseSha,
      });
      gh.setCheckRuns(pr.number, [
        { name: "ci/test", conclusion: "success", trustedSource: true },
        { name: "ci/lint", conclusion: "success", trustedSource: true },
      ]);

      // Base drift -> getPullRequest runs, mergePullRequest NEVER runs
      gh.advanceBase("main", "eeeeeeee00000001111111222222233333334444");
      const remote1 = createRemoteAdapterFromFakeGh(gh);
      const drifted = await executeMergeGate({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: pr.number,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        remote: remote1.adapter,
      });
      assert.equal(drifted.status, "rejected");
      if (drifted.status === "rejected") {
        assert.equal(drifted.code, "base_ref_drifted");
        assert.equal(drifted.gate?.code, "base_ref_drifted");
      }
      assert.equal(drifted.unlockDownstream, false);
      assert.equal(drifted.safeToCleanup, false);
      assert.equal(remote1.mergeCommands.length, 0);

      // Active Circuit Breaker passed to executeMergeGate -> rejected with zero remote merge calls
      const cbBlocked = await executeMergeGate({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: pr.number,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        circuitBreakers: [
          { active: true, scope: "run", reason: "global credentials revoked" },
        ],
        remote: remote1.adapter,
      });
      assert.equal(cbBlocked.status, "rejected");
      if (cbBlocked.status === "rejected") {
        assert.equal(cbBlocked.code, "circuit_breaker_active");
      }
      assert.equal(cbBlocked.unlockDownstream, false);
      assert.equal(cbBlocked.safeToCleanup, false);
      assert.equal(remote1.mergeCommands.length, 0);

      // Missing PR -> rejected cleanly, zero merge calls
      const missingPr = await executeMergeGate({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: 9999,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        remote: remote1.adapter,
      });
      assert.equal(missingPr.status, "rejected");
      if (missingPr.status === "rejected") {
        assert.equal(missingPr.code, "pr_not_found");
        assert.equal(missingPr.gate, undefined);
      }
      assert.equal(missingPr.unlockDownstream, false);
      assert.equal(missingPr.safeToCleanup, false);
      assert.equal(remote1.mergeCommands.length, 0);

      // Stale Lease Epoch -> rejected BEFORE ANY remote call (getPrCalls === 0!)
      fixture.controlPlane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-secondary",
        tier: "secondary",
      });
      const remote2 = createRemoteAdapterFromFakeGh(gh);
      const stale = await executeMergeGate({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: pr.number,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        remote: remote2.adapter,
      });
      assert.equal(stale.status, "rejected");
      if (stale.status === "rejected") {
        assert.equal(stale.code, "stale_lease_epoch");
      }
      assert.equal(stale.unlockDownstream, false);
      assert.equal(stale.safeToCleanup, false);
      assert.equal(remote2.getPrCalls, 0);
      assert.equal(remote2.mergeCommands.length, 0);
    } finally {
      fixture.cleanup();
    }
  });

  it("executes squash merge with exact --match-head-commit SHA, persists idempotent pending_intent, and reconciles landed MERGED SHA", async () => {
    const fixture = createPassingMergeGateFixture();
    const gh = createFakeGh();
    try {
      const pr = gh.createPr({
        title: "Ticket #6",
        body: "body",
        headBranch: "ticket/6",
        headSha: fixture.headSha,
        baseBranch: "main",
        baseSha: fixture.baseSha,
      });
      gh.setCheckRuns(pr.number, [
        { name: "ci/test", conclusion: "success", trustedSource: true },
        { name: "ci/lint", conclusion: "success", trustedSource: true },
      ]);

      const remote = createRemoteAdapterFromFakeGh(gh);
      const first = await executeMergeGate({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: pr.number,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        remote: remote.adapter,
      });

      assert.equal(first.status, "merge_submitted");
      if (first.status === "merge_submitted") {
        assert.equal(first.intentOutcome, "executed");
        assert.equal(first.headSha, fixture.headSha);
        assert.equal(first.unlockDownstream, false); // Not unlocked until remote reconciliation!
        assert.equal(first.safeToCleanup, false);
      }
      assert.equal(remote.mergeCommands.length, 1);
      assert.equal(remote.mergeCommands[0]?.method, "squash");
      assert.equal(remote.mergeCommands[0]?.matchHeadCommit, fixture.headSha);

      // Repeating executeMergeGate reuses settled intent with ZERO duplicate remote merge call!
      const repeat = await executeMergeGate({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: pr.number,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        remote: remote.adapter,
      });
      assert.equal(repeat.status, "merge_submitted");
      if (repeat.status === "merge_submitted") {
        assert.equal(repeat.intentOutcome, "reused");
        assert.equal(repeat.unlockDownstream, false);
        assert.equal(repeat.safeToCleanup, false);
      }
      assert.equal(remote.mergeCommands.length, 1);

      // Post-merge remote reconciliation with intentFence when already committed leaves journal committed
      const reconciled = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: pr.number,
        expectedBaseBranch: "main",
        remote: remote.adapter,
        intentFence: { controlPlane: fixture.controlPlane, expectedEpoch: 1 },
      });
      assert.equal(reconciled.status, "merged");
      if (reconciled.status === "merged") {
        assert.equal(reconciled.baseBranch, "main");
        assert.match(reconciled.landedSha, /^[0-9a-f]{40}$/);
        assert.equal(reconciled.landedSha, gh.viewPr(pr.number)?.mergeCommitSha);
        assert.equal(reconciled.unlockDownstream, true);
        assert.equal(reconciled.safeToCleanup, true);
      }
      assert.equal(fixture.controlPlane.inspect.intents().intents[0]?.status, "committed");
    } finally {
      fixture.cleanup();
    }
  });

  it("handles crash-before-commit pending_intent fence and remote merge failure without blind replay", async () => {
    const fixture = createPassingMergeGateFixture();
    const gh = createFakeGh();
    try {
      const pr = gh.createPr({
        title: "Ticket #6 crash",
        body: "body",
        headBranch: "ticket/6",
        headSha: fixture.headSha,
        baseBranch: "main",
        baseSha: fixture.baseSha,
      });
      gh.setCheckRuns(pr.number, [
        { name: "ci/test", conclusion: "success", trustedSource: true },
        { name: "ci/lint", conclusion: "success", trustedSource: true },
      ]);

      const remote = createRemoteAdapterFromFakeGh(gh);
      const crashingRemote: MergeGateRemoteAdapter = {
        ...remote.adapter,
        mergePullRequest: async (cmd) => {
          await remote.adapter.mergePullRequest(cmd);
          throw new Error("Simulated crash after remote merge before journal commit");
        },
      };
      await assert.rejects(
        () =>
          executeMergeGate({
            controlPlane: fixture.controlPlane,
            expectedEpoch: 1,
            prNumber: pr.number,
            candidate: fixture.baseInput.candidate,
            ci: fixture.baseInput.ci,
            redLine: fixture.baseInput.redLine,
            remote: crashingRemote,
          }),
        /Simulated crash/,
      );

      // Re-invoking before reconciliation MUST refuse blind replay!
      const blockedReplay = await executeMergeGate({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: pr.number,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        remote: remote.adapter,
      });
      assert.equal(blockedReplay.status, "unreconciled_pending_intent");
      assert.equal(blockedReplay.unlockDownstream, false);
      assert.equal(blockedReplay.safeToCleanup, false);
      assert.equal(remote.mergeCommands.length, 1);

      // Reconciling settles the pending intent to "reconciled" and confirms landed MERGED SHA
      const reconciled = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: pr.number,
        expectedBaseBranch: "main",
        remote: remote.adapter,
        intentFence: { controlPlane: fixture.controlPlane, expectedEpoch: 1 },
      });
      assert.equal(reconciled.status, "merged");
      const journal = fixture.controlPlane.inspect.intents();
      assert.equal(journal.intents[0]?.status, "reconciled");

      // Re-invoking executeMergeGate after "reconciled" status reuses intent cleanly with ZERO duplicate merge!
      const reusedAfterReconcile = await executeMergeGate({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: pr.number,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        remote: remote.adapter,
      });
      assert.equal(reusedAfterReconcile.status, "merge_submitted");
      if (reusedAfterReconcile.status === "merge_submitted") {
        assert.equal(reusedAfterReconcile.intentOutcome, "reused");
      }
      assert.equal(remote.mergeCommands.length, 1);

      // Remote merge failure (e.g. branch protection rejects squash) returns merge_failed cleanly
      const fixture2 = createPassingMergeGateFixture();
      const gh2 = createFakeGh();
      try {
        gh2.setBranchProtection("main", {
          requiredApprovals: 0,
          allowSquashMerge: false,
          requireMergeQueue: false,
          requiredChecks: [],
        });
        const pr2 = gh2.createPr({
          title: "Ticket #6 fail",
          body: "body",
          headBranch: "ticket/6",
          headSha: fixture2.headSha,
          baseBranch: "main",
          baseSha: fixture2.baseSha,
        });
        gh2.setCheckRuns(pr2.number, [
          { name: "ci/test", conclusion: "success", trustedSource: true },
          { name: "ci/lint", conclusion: "success", trustedSource: true },
        ]);
        const remote2 = createRemoteAdapterFromFakeGh(gh2);
        const failed = await executeMergeGate({
          controlPlane: fixture2.controlPlane,
          expectedEpoch: 1,
          prNumber: pr2.number,
          candidate: fixture2.baseInput.candidate,
          ci: fixture2.baseInput.ci,
          redLine: fixture2.baseInput.redLine,
          remote: remote2.adapter,
        });
        assert.equal(failed.status, "merge_failed");
        assert.equal(failed.unlockDownstream, false);
        assert.equal(failed.safeToCleanup, false);
        // Deterministic pre-merge rejection confirmed PR remained OPEN -> intent aborted so retry succeeds!
        assert.equal(fixture2.controlPlane.inspect.intents().intents[0]?.status, "aborted");

        gh2.setBranchProtection("main", {
          requiredApprovals: 0,
          allowSquashMerge: true,
          requireMergeQueue: false,
          requiredChecks: [],
        });
        const retriedAfterRejection = await executeMergeGate({
          controlPlane: fixture2.controlPlane,
          expectedEpoch: 1,
          prNumber: pr2.number,
          candidate: fixture2.baseInput.candidate,
          ci: fixture2.baseInput.ci,
          redLine: fixture2.baseInput.redLine,
          remote: remote2.adapter,
        });
        assert.equal(retriedAfterRejection.status, "merge_submitted");
      } finally {
        fixture2.cleanup();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("reconciles MERGED rejection, preserves pending on ambiguous/QUEUED rejection, settles OPEN reconcile, scopes by expectedHeadSha, and rejects invalid mergeCommitSha", async () => {
    const validLandedSha = "abcdef1234567890abcdef1234567890abcdef12";

    // 1. mergePullRequest returns { ok: false } after remote actually MERGED matching SHA -> reconciled!
    const mergedAfterErrFixture = createPassingMergeGateFixture();
    try {
      const remoteMergedAfterErr: MergeGateRemoteAdapter = {
        getPullRequest: () => mergedAfterErrFixture.baseInput.pr,
        mergePullRequest: () => ({ ok: false, error: "HTTP 502 after merge" }),
        getMergeStatus: () => ({
          prNumber: 42,
          state: "MERGED",
          baseBranch: "main",
          headSha: mergedAfterErrFixture.headSha,
          mergeCommitSha: validLandedSha,
        }),
      };
      const recovered = await executeMergeGate({
        controlPlane: mergedAfterErrFixture.controlPlane,
        expectedEpoch: 1,
        prNumber: 42,
        candidate: mergedAfterErrFixture.baseInput.candidate,
        ci: mergedAfterErrFixture.baseInput.ci,
        redLine: mergedAfterErrFixture.baseInput.redLine,
        remote: remoteMergedAfterErr,
      });
      assert.equal(recovered.status, "merge_submitted");
      if (recovered.status === "merge_submitted") {
        assert.equal(recovered.intentOutcome, "reused");
        assert.equal(recovered.mergeCommitSha, validLandedSha);
      }
      assert.equal(mergedAfterErrFixture.controlPlane.inspect.intents().intents[0]?.status, "reconciled");
    } finally {
      mergedAfterErrFixture.cleanup();
    }

    // 2. mergePullRequest returns { ok: false } and remote MERGED a DIFFERENT headSha -> our intent is aborted
    const diffHeadFixture = createPassingMergeGateFixture();
    try {
      const remoteDiffHead: MergeGateRemoteAdapter = {
        getPullRequest: () => diffHeadFixture.baseInput.pr,
        mergePullRequest: () => ({ ok: false, error: "Head SHA mismatch" }),
        getMergeStatus: () => ({
          prNumber: 42,
          state: "MERGED",
          baseBranch: "main",
          headSha: "9999999999999999999999999999999999999999",
          mergeCommitSha: validLandedSha,
        }),
      };
      const diffHeadRes = await executeMergeGate({
        controlPlane: diffHeadFixture.controlPlane,
        expectedEpoch: 1,
        prNumber: 42,
        candidate: diffHeadFixture.baseInput.candidate,
        ci: diffHeadFixture.baseInput.ci,
        redLine: diffHeadFixture.baseInput.redLine,
        remote: remoteDiffHead,
      });
      assert.equal(diffHeadRes.status, "merge_failed");
      assert.equal(diffHeadFixture.controlPlane.inspect.intents().intents[0]?.status, "aborted");
    } finally {
      diffHeadFixture.cleanup();
    }

    // 3. Ambiguous getMergeStatus (throws, undefined, QUEUED, or MERGED with invalid SHA) -> leaves intent "pending"!
    const ambiguousCases: ReadonlyArray<{
      readonly label: string;
      readonly getMergeStatus: MergeGateRemoteAdapter["getMergeStatus"];
    }> = [
      {
        label: "getMergeStatus throws network error",
        getMergeStatus: () => {
          throw new Error("ECONNRESET");
        },
      },
      {
        label: "getMergeStatus returns undefined",
        getMergeStatus: () => undefined,
      },
      {
        label: "getMergeStatus returns QUEUED",
        getMergeStatus: () => ({
          prNumber: 42,
          state: "QUEUED",
          baseBranch: "main",
          headSha: "1111111aaaaaaa2222222bbbbbbb3333333ccccc",
        }),
      },
      {
        label: "getMergeStatus returns MERGED with invalid non-hex mergeCommitSha",
        getMergeStatus: () => ({
          prNumber: 42,
          state: "MERGED",
          baseBranch: "main",
          headSha: "1111111aaaaaaa2222222bbbbbbb3333333ccccc",
          mergeCommitSha: "not-a-git-sha",
        }),
      },
    ];
    for (const testCase of ambiguousCases) {
      const ambFixture = createPassingMergeGateFixture();
      try {
        const ambRemote: MergeGateRemoteAdapter = {
          getPullRequest: () => ambFixture.baseInput.pr,
          mergePullRequest: () => ({ ok: false, error: "ambiguous 504 timeout" }),
          getMergeStatus: testCase.getMergeStatus,
        };
        const failed = await executeMergeGate({
          controlPlane: ambFixture.controlPlane,
          expectedEpoch: 1,
          prNumber: 42,
          candidate: ambFixture.baseInput.candidate,
          ci: ambFixture.baseInput.ci,
          redLine: ambFixture.baseInput.redLine,
          remote: ambRemote,
        });
        assert.equal(failed.status, "merge_failed", testCase.label);
        assert.equal(
          ambFixture.controlPlane.inspect.intents().intents[0]?.status,
          "pending",
          testCase.label,
        );
      } finally {
        ambFixture.cleanup();
      }
    }

    // 4. OPEN reconciliation settles pending intent as aborted so retry is unblocked
    const openReconcileFixture = createPassingMergeGateFixture();
    try {
      const openFailRemote: MergeGateRemoteAdapter = {
        getPullRequest: () => openReconcileFixture.baseInput.pr,
        mergePullRequest: () => ({ ok: false, error: "transient 504" }),
        getMergeStatus: () => undefined,
      };
      const firstFail = await executeMergeGate({
        controlPlane: openReconcileFixture.controlPlane,
        expectedEpoch: 1,
        prNumber: 42,
        candidate: openReconcileFixture.baseInput.candidate,
        ci: openReconcileFixture.baseInput.ci,
        redLine: openReconcileFixture.baseInput.redLine,
        remote: openFailRemote,
      });
      assert.equal(firstFail.status, "merge_failed");
      assert.equal(openReconcileFixture.controlPlane.inspect.intents().intents[0]?.status, "pending");

      const stillOpen = await reconcileRemoteMerge({
        runId: openReconcileFixture.runId,
        ticketId: openReconcileFixture.ticketId,
        prNumber: 42,
        expectedBaseBranch: "main",
        expectedHeadSha: openReconcileFixture.headSha,
        remote: {
          getMergeStatus: () => ({
            prNumber: 42,
            state: "OPEN",
            baseBranch: "main",
            headSha: openReconcileFixture.headSha,
          }),
        },
        intentFence: { controlPlane: openReconcileFixture.controlPlane, expectedEpoch: 1 },
        maxPolls: 1,
      });
      assert.equal(stillOpen.status, "not_merged");
      assert.equal(openReconcileFixture.controlPlane.inspect.intents().intents[0]?.status, "aborted");
    } finally {
      openReconcileFixture.cleanup();
    }

    // 5. Invalid mergeCommitSha (non-hex / malformed) is rejected by reconcileRemoteMerge
    const shaFixture = createPassingMergeGateFixture();
    try {
      for (const badSha of ["not-a-git-sha", "12345", "zzzzzzz", "merged-42-abc1234"]) {
        const res = await reconcileRemoteMerge({
          runId: shaFixture.runId,
          ticketId: shaFixture.ticketId,
          prNumber: 42,
          expectedBaseBranch: "main",
          expectedHeadSha: shaFixture.headSha,
          remote: {
            getMergeStatus: () => ({
              prNumber: 42,
              state: "MERGED",
              baseBranch: "main",
              headSha: shaFixture.headSha,
              mergeCommitSha: badSha,
            }),
          },
        });
        assert.equal(res.status, "missing_landed_sha", `Expected rejection for bad SHA "${badSha}"`);
        assert.equal(res.unlockDownstream, false);
        assert.equal(res.safeToCleanup, false);
      }

      // 6. expectedHeadSha scopes pending merge settlement so stale intents for another SHA are NOT mis-settled
      const oldSha = "0000000111111122222223333333444444455555";
      const newSha = shaFixture.headSha;
      const oldPre = {
        kind: "merge_pr" as const,
        ticketId: shaFixture.ticketId,
        prNumber: 42,
        matchHeadCommit: oldSha,
        baseBranch: "main",
        expectedBaseSha: shaFixture.baseSha,
      };
      const newPre = {
        kind: "merge_pr" as const,
        ticketId: shaFixture.ticketId,
        prNumber: 42,
        matchHeadCommit: newSha,
        baseBranch: "main",
        expectedBaseSha: shaFixture.baseSha,
      };
      await assert.rejects(
        () =>
          shaFixture.controlPlane.lease(1, "coord-primary").executeExternalWrite({
            precondition: oldPre,
            executeRemote() {
              throw new Error("IN_FLIGHT_OLD_SHA");
            },
          }),
        /IN_FLIGHT_OLD_SHA/,
      );
      await assert.rejects(
        () =>
          shaFixture.controlPlane.lease(1, "coord-primary").executeExternalWrite({
            precondition: newPre,
            executeRemote() {
              throw new Error("IN_FLIGHT_NEW_SHA");
            },
          }),
        /IN_FLIGHT_NEW_SHA/,
      );

      const scopedReconcile = await reconcileRemoteMerge({
        runId: shaFixture.runId,
        ticketId: shaFixture.ticketId,
        prNumber: 42,
        expectedBaseBranch: "main",
        expectedHeadSha: newSha,
        remote: {
          getMergeStatus: () => ({
            prNumber: 42,
            state: "MERGED",
            baseBranch: "main",
            headSha: newSha,
            mergeCommitSha: validLandedSha,
          }),
        },
        intentFence: { controlPlane: shaFixture.controlPlane, expectedEpoch: 1 },
      });
      assert.equal(scopedReconcile.status, "merged");
      const statusMap = new Map(
        shaFixture.controlPlane.inspect.intents().intents.map((i) => [i.idempotencyKey, i.status]),
      );
      assert.equal(statusMap.get(buildIdempotencyKey(shaFixture.runId, newPre)), "reconciled");
      assert.equal(statusMap.get(buildIdempotencyKey(shaFixture.runId, oldPre)), "pending");
    } finally {
      shaFixture.cleanup();
    }
  });

  it("distinguishes Merge Queue QUEUED, DEQUEUED, and MERGED states and validates target branch and landed SHA", async () => {
    const fixture = createPassingMergeGateFixture();
    const gh = createFakeGh();
    try {
      gh.setBranchProtection("main", {
        requiredApprovals: 0,
        allowSquashMerge: true,
        requireMergeQueue: true,
        requiredChecks: ["ci/test"],
      });
      const pr = gh.createPr({
        title: "Ticket #6 queued",
        body: "body",
        headBranch: "ticket/6",
        headSha: fixture.headSha,
        baseBranch: "main",
        baseSha: fixture.baseSha,
      });
      gh.setCheckRuns(pr.number, [
        { name: "ci/test", conclusion: "success", trustedSource: true },
        { name: "ci/lint", conclusion: "success", trustedSource: true },
      ]);

      const remote = createRemoteAdapterFromFakeGh(gh);
      const execRes = await executeMergeGate({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: pr.number,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        remote: remote.adapter,
      });

      assert.equal(execRes.status, "queued");
      assert.equal(execRes.unlockDownstream, false);
      assert.equal(execRes.safeToCleanup, false);
      // Pending intent stays pending while QUEUED (never falsely committed as MERGED!)
      assert.equal(fixture.controlPlane.inspect.intents().intents[0]?.status, "pending");

      // While still QUEUED, reconcileRemoteMerge waits & MUST NOT unlock downstream or allow cleanup!
      const sleeps: number[] = [];
      const stillQueued = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: pr.number,
        expectedBaseBranch: "main",
        remote: remote.adapter,
        intentFence: { controlPlane: fixture.controlPlane, expectedEpoch: 1 },
        maxPolls: 2,
        pollIntervalMs: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      assert.equal(stillQueued.status, "queued");
      assert.equal(stillQueued.unlockDownstream, false);
      assert.equal(stillQueued.safeToCleanup, false);
      assert.equal(stillQueued.polls, 2);
      assert.deepEqual(sleeps, [1]);
      assert.equal(fixture.controlPlane.inspect.intents().intents[0]?.status, "pending");

      // With pollIntervalMs omitted (default 0) or explicit 0, sleep is NOT called between polls
      const zeroSleeps: number[] = [];
      const stillQueuedDefaultNoSleep = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: pr.number,
        expectedBaseBranch: "main",
        remote: remote.adapter,
        maxPolls: 2,
        sleep: async (ms) => {
          zeroSleeps.push(ms);
        },
      });
      assert.equal(stillQueuedDefaultNoSleep.status, "queued");
      assert.deepEqual<number[]>(zeroSleeps, []);

      const stillQueuedExplicitZeroSleep = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: pr.number,
        expectedBaseBranch: "main",
        remote: remote.adapter,
        maxPolls: 2,
        pollIntervalMs: 0,
        sleep: async (ms) => {
          zeroSleeps.push(ms);
        },
      });
      assert.equal(stillQueuedExplicitZeroSleep.status, "queued");
      assert.deepEqual<number[]>(zeroSleeps, []);

      // Without custom sleep, pollIntervalMs > 0 actually pauses via default timer sleep
      const defaultSleepStart = Date.now();
      const stillQueuedDefaultRealSleep = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: pr.number,
        expectedBaseBranch: "main",
        remote: remote.adapter,
        maxPolls: 2,
        pollIntervalMs: 15,
      });
      assert.equal(stillQueuedDefaultRealSleep.status, "queued");
      assert.ok(Date.now() - defaultSleepStart >= 10);

      // Invalid maxPolls / pollIntervalMs rejected at boundary
      await assert.rejects(
        () =>
          reconcileRemoteMerge({
            runId: fixture.runId,
            ticketId: fixture.ticketId,
            prNumber: pr.number,
            expectedBaseBranch: "main",
            remote: remote.adapter,
            maxPolls: Number.NaN,
          }),
        RangeError,
      );
      await assert.rejects(
        () =>
          reconcileRemoteMerge({
            runId: fixture.runId,
            ticketId: fixture.ticketId,
            prNumber: pr.number,
            expectedBaseBranch: "main",
            remote: remote.adapter,
            maxPolls: 1,
            pollIntervalMs: -5,
          }),
        RangeError,
      );

      // Once Merge Queue lands the PR -> MERGED unlocks downstream and settles pending intent!
      const landedSha = "fffffff111111122222223333333444444455555";
      gh.completeMergeQueue(pr.number, landedSha);
      const merged = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: pr.number,
        expectedBaseBranch: "main",
        remote: remote.adapter,
        intentFence: { controlPlane: fixture.controlPlane, expectedEpoch: 1 },
      });
      assert.equal(merged.status, "merged");
      if (merged.status === "merged") {
        assert.equal(merged.landedSha, landedSha);
        assert.equal(merged.unlockDownstream, true);
        assert.equal(merged.safeToCleanup, true);
      }
      assert.equal(fixture.controlPlane.inspect.intents().intents[0]?.status, "reconciled");

      // DEQUEUED ejects PR -> aborts pending intent (so clean retry can proceed later), NEVER unlocks downstream!
      const dequeueFixture = createPassingMergeGateFixture();
      const ghDequeue = createFakeGh();
      try {
        ghDequeue.setBranchProtection("main", {
          requiredApprovals: 0,
          allowSquashMerge: true,
          requireMergeQueue: true,
          requiredChecks: ["ci/test"],
        });
        const dqPr = ghDequeue.createPr({
          title: "Ticket #6 dequeued",
          body: "body",
          headBranch: "ticket/6-dq",
          headSha: dequeueFixture.headSha,
          baseBranch: "main",
          baseSha: dequeueFixture.baseSha,
        });
        ghDequeue.setCheckRuns(dqPr.number, [
          { name: "ci/test", conclusion: "success", trustedSource: true },
          { name: "ci/lint", conclusion: "success", trustedSource: true },
        ]);
        const dqExecRemote = createRemoteAdapterFromFakeGh(ghDequeue);
        const dqSubmitted = await executeMergeGate({
          controlPlane: dequeueFixture.controlPlane,
          expectedEpoch: 1,
          prNumber: dqPr.number,
          candidate: dequeueFixture.baseInput.candidate,
          ci: dequeueFixture.baseInput.ci,
          redLine: dequeueFixture.baseInput.redLine,
          remote: dqExecRemote.adapter,
        });
        assert.equal(dqSubmitted.status, "queued");

        // Reconciling a DIFFERENT PR does not settle dqPr's pending intent
        const otherPrRemote = createRemoteAdapterFromFakeGh(ghDequeue, {
          statusSequence: [
            {
              prNumber: 999,
              state: "MERGED",
              baseBranch: "main",
              headSha: dequeueFixture.headSha,
              mergeCommitSha: landedSha,
            },
          ],
        });
        await reconcileRemoteMerge({
          runId: dequeueFixture.runId,
          ticketId: dequeueFixture.ticketId,
          prNumber: 999,
          expectedBaseBranch: "main",
          remote: otherPrRemote.adapter,
          intentFence: { controlPlane: dequeueFixture.controlPlane, expectedEpoch: 1 },
        });
        assert.equal(
          dequeueFixture.controlPlane.inspect.intents().intents[0]?.status,
          "pending",
        );

        const dequeuedRemote = createRemoteAdapterFromFakeGh(ghDequeue, {
          statusSequence: [
            {
              prNumber: dqPr.number,
              state: "QUEUED",
              baseBranch: "main",
              headSha: dequeueFixture.headSha,
            },
            {
              prNumber: dqPr.number,
              state: "DEQUEUED",
              baseBranch: "main",
              headSha: dequeueFixture.headSha,
              dequeueReason: "Merge queue CI check failed",
            },
          ],
        });
        const dequeued = await reconcileRemoteMerge({
          runId: dequeueFixture.runId,
          ticketId: dequeueFixture.ticketId,
          prNumber: dqPr.number,
          expectedBaseBranch: "main",
          remote: dequeuedRemote.adapter,
          intentFence: { controlPlane: dequeueFixture.controlPlane, expectedEpoch: 1 },
          maxPolls: 3,
        });
        assert.equal(dequeued.status, "dequeued");
        assert.equal(dequeued.unlockDownstream, false);
        assert.equal(dequeued.safeToCleanup, false);
        assert.equal(dequeued.polls, 2);
        if (dequeued.status === "dequeued") {
          assert.match(dequeued.reason, /Merge queue CI check failed/);
        }
        assert.equal(
          dequeueFixture.controlPlane.inspect.intents().intents[0]?.status,
          "aborted",
        );

        // After aborted intent and PR re-opened, clean retry succeeds
        dqPr.state = "OPEN";
        ghDequeue.setBranchProtection("main", {
          requiredApprovals: 0,
          allowSquashMerge: true,
          requireMergeQueue: false,
          requiredChecks: ["ci/test"],
        });
        const retriedMerge = await executeMergeGate({
          controlPlane: dequeueFixture.controlPlane,
          expectedEpoch: 1,
          prNumber: dqPr.number,
          candidate: dequeueFixture.baseInput.candidate,
          ci: dequeueFixture.baseInput.ci,
          redLine: dequeueFixture.baseInput.redLine,
          remote: dqExecRemote.adapter,
        });
        assert.equal(retriedMerge.status, "merge_submitted");
      } finally {
        dequeueFixture.cleanup();
      }

      // Default dequeueReason when remote omits it + CLOSED aborting pending intent
      const closedFixture = createPassingMergeGateFixture();
      const ghClosed = createFakeGh();
      try {
        ghClosed.setBranchProtection("main", {
          requiredApprovals: 0,
          allowSquashMerge: true,
          requireMergeQueue: true,
          requiredChecks: [],
        });
        const clPr = ghClosed.createPr({
          title: "Ticket #6 closed",
          body: "body",
          headBranch: "ticket/6-cl",
          headSha: closedFixture.headSha,
          baseBranch: "main",
          baseSha: closedFixture.baseSha,
        });
        ghClosed.setCheckRuns(clPr.number, [
          { name: "ci/test", conclusion: "success", trustedSource: true },
          { name: "ci/lint", conclusion: "success", trustedSource: true },
        ]);
        const clExec = createRemoteAdapterFromFakeGh(ghClosed);
        await executeMergeGate({
          controlPlane: closedFixture.controlPlane,
          expectedEpoch: 1,
          prNumber: clPr.number,
          candidate: closedFixture.baseInput.candidate,
          ci: closedFixture.baseInput.ci,
          redLine: closedFixture.baseInput.redLine,
          remote: clExec.adapter,
        });

        const defaultDequeueRemote = createRemoteAdapterFromFakeGh(ghClosed, {
          statusSequence: [
            {
              prNumber: 888,
              state: "DEQUEUED",
              baseBranch: "main",
              headSha: closedFixture.headSha,
            },
          ],
        });
        const defaultDequeued = await reconcileRemoteMerge({
          runId: closedFixture.runId,
          ticketId: closedFixture.ticketId,
          prNumber: 888,
          expectedBaseBranch: "main",
          remote: defaultDequeueRemote.adapter,
        });
        assert.equal(defaultDequeued.status, "dequeued");
        if (defaultDequeued.status === "dequeued") {
          assert.match(defaultDequeued.reason, /dequeued from Merge Queue/);
        }

        const closedRemoteWithFence = createRemoteAdapterFromFakeGh(ghClosed, {
          statusSequence: [
            {
              prNumber: clPr.number,
              state: "CLOSED",
              baseBranch: "main",
              headSha: closedFixture.headSha,
            },
          ],
        });
        const closedWithFence = await reconcileRemoteMerge({
          runId: closedFixture.runId,
          ticketId: closedFixture.ticketId,
          prNumber: clPr.number,
          expectedBaseBranch: "main",
          remote: closedRemoteWithFence.adapter,
          intentFence: { controlPlane: closedFixture.controlPlane, expectedEpoch: 1 },
        });
        assert.equal(closedWithFence.status, "closed_unmerged");
        assert.equal(
          closedFixture.controlPlane.inspect.intents().intents[0]?.status,
          "aborted",
        );
      } finally {
        closedFixture.cleanup();
      }

      // Edge reconciliation rejections: wrong baseBranch, missing landedSha, CLOSED, OPEN timeout, PR not found
      const baseMismatchRemote = createRemoteAdapterFromFakeGh(gh, {
        statusSequence: [
          {
            prNumber: 80,
            state: "MERGED",
            baseBranch: "develop",
            headSha: fixture.headSha,
            mergeCommitSha: landedSha,
          },
        ],
      });
      const baseMismatch = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: 80,
        expectedBaseBranch: "main",
        remote: baseMismatchRemote.adapter,
      });
      assert.equal(baseMismatch.status, "base_branch_mismatch");
      assert.equal(baseMismatch.unlockDownstream, false);

      const missingShaRemote = createRemoteAdapterFromFakeGh(gh, {
        statusSequence: [
          {
            prNumber: 81,
            state: "MERGED",
            baseBranch: "main",
            headSha: fixture.headSha,
          },
        ],
      });
      const missingSha = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: 81,
        expectedBaseBranch: "main",
        remote: missingShaRemote.adapter,
      });
      assert.equal(missingSha.status, "missing_landed_sha");
      assert.equal(missingSha.unlockDownstream, false);

      const closedRemote = createRemoteAdapterFromFakeGh(gh, {
        statusSequence: [
          {
            prNumber: 82,
            state: "CLOSED",
            baseBranch: "main",
            headSha: fixture.headSha,
          },
        ],
      });
      const closed = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: 82,
        expectedBaseBranch: "main",
        remote: closedRemote.adapter,
      });
      assert.equal(closed.status, "closed_unmerged");
      assert.equal(closed.unlockDownstream, false);

      const openRemote = createRemoteAdapterFromFakeGh(gh, {
        statusSequence: [
          {
            prNumber: 83,
            state: "OPEN",
            baseBranch: "main",
            headSha: fixture.headSha,
          },
        ],
      });
      const stillOpen = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: 83,
        expectedBaseBranch: "main",
        remote: openRemote.adapter,
        maxPolls: 1,
      });
      assert.equal(stillOpen.status, "not_merged");
      assert.equal(stillOpen.unlockDownstream, false);
      assert.equal(openRemote.statusCalls, 1);

      const notFoundRemote = createRemoteAdapterFromFakeGh(gh, {
        statusSequence: [undefined],
      });
      const notFound = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: 84,
        expectedBaseBranch: "main",
        remote: notFoundRemote.adapter,
      });
      assert.equal(notFound.status, "pr_not_found");
      assert.equal(notFound.unlockDownstream, false);
    } finally {
      fixture.cleanup();
    }
  });

  it("settling PR #1 merge intent NEVER aborts unrelated parallel PR #2 merge_pr or create_pr pending intents", async () => {
    const fixture = createPassingMergeGateFixture();
    const gh = createFakeGh();
    try {
      gh.setBranchProtection("main", {
        requiredApprovals: 0,
        allowSquashMerge: true,
        requireMergeQueue: true,
        requiredChecks: ["ci/test"],
      });

      const pr1 = gh.createPr({
        title: "Ticket #6 PR 1",
        body: "pr1",
        headBranch: "ticket/6-pr1",
        headSha: fixture.headSha,
        baseBranch: "main",
        baseSha: fixture.baseSha,
      });
      gh.setCheckRuns(pr1.number, [
        { name: "ci/test", conclusion: "success", trustedSource: true },
        { name: "ci/lint", conclusion: "success", trustedSource: true },
      ]);

      // Queue PR #1 -> leaves a pending merge_pr intent for PR #1 in journal
      const remote = createRemoteAdapterFromFakeGh(gh);
      const queuedPr1 = await executeMergeGate({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: pr1.number,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        remote: remote.adapter,
      });
      assert.equal(queuedPr1.status, "queued");
      if (queuedPr1.status !== "queued") {
        return;
      }

      // Record unrelated in-flight pending intents for PR #2 (merge_pr) and Ticket #2 (create_pr)
      const unrelatedMergePre = {
        kind: "merge_pr" as const,
        ticketId: "ticket-parallel-2",
        prNumber: 202,
        matchHeadCommit: "2222222aaaaaaa3333333bbbbbbb4444444ccccc",
        baseBranch: "main",
        expectedBaseSha: fixture.baseSha,
      };
      const unrelatedCreatePrPre = {
        kind: "create_pr" as const,
        ticketId: "ticket-parallel-3",
        headBranch: "ticket/parallel-3",
        headSha: "3333333aaaaaaa4444444bbbbbbb5555555ccccc",
        baseBranch: "main",
      };
      await assert.rejects(
        () =>
          fixture.controlPlane.lease(1, "coord-primary").executeExternalWrite({
            precondition: unrelatedMergePre,
            executeRemote() {
              throw new Error("IN_FLIGHT_PR2_MERGE");
            },
          }),
        /IN_FLIGHT_PR2_MERGE/,
      );
      await assert.rejects(
        () =>
          fixture.controlPlane.lease(1, "coord-primary").executeExternalWrite({
            precondition: unrelatedCreatePrPre,
            executeRemote() {
              throw new Error("IN_FLIGHT_T3_CREATE_PR");
            },
          }),
        /IN_FLIGHT_T3_CREATE_PR/,
      );

      // Reconcile PR #1 as MERGED -> settles ONLY PR #1, leaving PR #2 and Ticket #3 strictly pending
      const landedSha = "9999999aaaaaaa8888888bbbbbbb7777777ccccc";
      gh.completeMergeQueue(pr1.number, landedSha);
      const mergedPr1 = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: pr1.number,
        expectedBaseBranch: "main",
        remote: remote.adapter,
        intentFence: { controlPlane: fixture.controlPlane, expectedEpoch: 1 },
      });
      assert.equal(mergedPr1.status, "merged");

      const journalAfterMerge = fixture.controlPlane.inspect.intents();
      const statusByKey = new Map(
        journalAfterMerge.intents.map((entry) => [entry.idempotencyKey, entry.status]),
      );
      assert.equal(statusByKey.get(queuedPr1.idempotencyKey), "reconciled");
      assert.equal(
        statusByKey.get(buildIdempotencyKey(fixture.runId, unrelatedMergePre)),
        "pending",
      );
      assert.equal(
        statusByKey.get(buildIdempotencyKey(fixture.runId, unrelatedCreatePrPre)),
        "pending",
      );

      // Also verify DEQUEUED settlement of PR #2 does NOT abort unrelated Ticket #3 create_pr intent
      const dequeuePr2Remote = createRemoteAdapterFromFakeGh(gh, {
        statusSequence: [
          {
            prNumber: 202,
            state: "DEQUEUED",
            baseBranch: "main",
            headSha: unrelatedMergePre.matchHeadCommit,
            dequeueReason: "Merge queue evicted PR #202",
          },
        ],
      });
      const dequeuedPr2 = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: "ticket-parallel-2",
        prNumber: 202,
        expectedBaseBranch: "main",
        remote: dequeuePr2Remote.adapter,
        intentFence: { controlPlane: fixture.controlPlane, expectedEpoch: 1 },
      });
      assert.equal(dequeuedPr2.status, "dequeued");

      const journalAfterDequeue = fixture.controlPlane.inspect.intents();
      const statusAfterDequeue = new Map(
        journalAfterDequeue.intents.map((entry) => [entry.idempotencyKey, entry.status]),
      );
      assert.equal(
        statusAfterDequeue.get(buildIdempotencyKey(fixture.runId, unrelatedMergePre)),
        "aborted",
      );
      assert.equal(
        statusAfterDequeue.get(buildIdempotencyKey(fixture.runId, unrelatedCreatePrPre)),
        "pending",
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("rejects MERGED remote reconciliation when merged headSha differs from expectedHeadSha and leaves pending intent unsettled", async () => {
    const fixture = createPassingMergeGateFixture();
    const gh = createFakeGh();
    try {
      gh.setBranchProtection("main", {
        requiredApprovals: 0,
        allowSquashMerge: true,
        requireMergeQueue: true,
        requiredChecks: ["ci/test"],
      });
      const pr = gh.createPr({
        title: "Ticket #6 headSha check",
        body: "pr",
        headBranch: "ticket/6-head-sha",
        headSha: fixture.headSha,
        baseBranch: "main",
        baseSha: fixture.baseSha,
      });
      gh.setCheckRuns(pr.number, [
        { name: "ci/test", conclusion: "success", trustedSource: true },
        { name: "ci/lint", conclusion: "success", trustedSource: true },
      ]);

      const queuedRemote = createRemoteAdapterFromFakeGh(gh);
      const queued = await executeMergeGate({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: pr.number,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        remote: queuedRemote.adapter,
      });
      assert.equal(queued.status, "queued");
      if (queued.status !== "queued") {
        return;
      }

      const unapprovedHeadSha = "f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0";
      const landedSha = "e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1";
      const mismatchRemote = createRemoteAdapterFromFakeGh(gh, {
        statusSequence: [
          {
            prNumber: pr.number,
            state: "MERGED",
            baseBranch: "main",
            headSha: unapprovedHeadSha,
            mergeCommitSha: landedSha,
          },
        ],
      });

      const mismatched = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: pr.number,
        expectedBaseBranch: "main",
        expectedHeadSha: fixture.headSha,
        remote: mismatchRemote.adapter,
        intentFence: { controlPlane: fixture.controlPlane, expectedEpoch: 1 },
      });
      assert.equal(mismatched.status, "head_sha_mismatch");
      assert.equal(mismatched.unlockDownstream, false);
      assert.equal(mismatched.safeToCleanup, false);
      if (mismatched.status === "head_sha_mismatch") {
        assert.ok(mismatched.reason.includes(unapprovedHeadSha));
        assert.ok(mismatched.reason.includes(fixture.headSha));
      }

      // Pending merge intent MUST NOT be settled as reconciled/committed on headSha mismatch
      const journalAfterMismatch = fixture.controlPlane.inspect.intents();
      assert.equal(journalAfterMismatch.intents[0]?.status, "pending");

      // Matching expectedHeadSha reconciles cleanly and settles the pending merge intent
      const matchedRemote = createRemoteAdapterFromFakeGh(gh, {
        statusSequence: [
          {
            prNumber: pr.number,
            state: "MERGED",
            baseBranch: "main",
            headSha: fixture.headSha,
            mergeCommitSha: landedSha,
          },
        ],
      });
      const matched = await reconcileRemoteMerge({
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: pr.number,
        expectedBaseBranch: "main",
        expectedHeadSha: fixture.headSha,
        remote: matchedRemote.adapter,
        intentFence: { controlPlane: fixture.controlPlane, expectedEpoch: 1 },
      });
      assert.equal(matched.status, "merged");
      assert.equal(matched.unlockDownstream, true);
      assert.equal(matched.safeToCleanup, true);
      assert.equal(fixture.controlPlane.inspect.intents().intents[0]?.status, "reconciled");
    } finally {
      fixture.cleanup();
    }
  });
});

describe("Separate retryable post-merge cleanup & external artifact preservation", () => {
  it("refuses cleanup while PR is QUEUED or DEQUEUED (never deletes branch or worktree before verified MERGED)", async () => {
    const calls: string[] = [];
    const executor: PostMergeCleanupExecutor = {
      deleteRemoteBranch(branch) {
        calls.push(`branch:${branch}`);
        return { ok: true };
      },
      inspectWorktreeDirty(path) {
        calls.push(`dirty:${path}`);
        return { dirty: false, entries: [] };
      },
      removeWorktree(path) {
        calls.push(`worktree:${path}`);
        return { ok: true };
      },
    };

    const queuedResult = await runSafePostMergeCleanup({
      runId: "run-ticket-6",
      reconciliation: {
        status: "queued",
        runId: "run-ticket-6",
        ticketId: "ticket-6",
        prNumber: 42,
        reason: "Waiting in Merge Queue",
        unlockDownstream: false,
        safeToCleanup: false,
        polls: 2,
      },
      branchName: "ticket/6-redline-merge-gate",
      worktreePath: "/tmp/wt-ticket-6",
      registeredWorktrees: [{ runId: "run-ticket-6", worktreePath: "/tmp/wt-ticket-6" }],
      executor,
    });

    assert.equal(queuedResult.ok, false);
    assert.equal(queuedResult.code, "merge_not_verified");
    assert.equal(queuedResult.retryable, true);
    assert.equal(queuedResult.branchDeleted, false);
    assert.equal(queuedResult.branchAttempts, 0);
    assert.equal(queuedResult.worktreeRemoved, false);
    assert.equal(queuedResult.worktreeAttempts, 0);
    assert.equal(calls.length, 0);
  });

  it("retries transient branch and worktree delete failures independently and reports exhausted retries cleanly", async () => {
    const mergedReceipt = {
      status: "merged" as const,
      runId: "run-ticket-6",
      ticketId: "ticket-6",
      prNumber: 42,
      baseBranch: "main",
      landedSha: "fffffff111111122222223333333444444455555",
      unlockDownstream: true as const,
      safeToCleanup: true as const,
      polls: 1,
    };

    let branchTries = 0;
    let worktreeTries = 0;
    const flakyExecutor: PostMergeCleanupExecutor = {
      deleteRemoteBranch() {
        branchTries += 1;
        if (branchTries < 2) {
          return { ok: false, error: "503 GitHub transient timeout" };
        }
        return { ok: true };
      },
      inspectWorktreeDirty() {
        return { dirty: false, entries: [] };
      },
      removeWorktree() {
        worktreeTries += 1;
        if (worktreeTries < 3) {
          return { ok: false, error: "EBUSY transient lock on worktree" };
        }
        return { ok: true };
      },
    };

    const retried = await runSafePostMergeCleanup({
      runId: "run-ticket-6",
      reconciliation: mergedReceipt,
      branchName: "ticket/6",
      worktreePath: "/tmp/registered-wt",
      registeredWorktrees: [{ runId: "run-ticket-6", worktreePath: "/tmp/registered-wt" }],
      executor: flakyExecutor,
      maxAttempts: 3,
    });

    assert.equal(retried.ok, true);
    assert.equal(retried.code, "cleaned");
    assert.equal(retried.retryable, false);
    assert.equal(retried.branchDeleted, true);
    assert.equal(retried.branchAttempts, 2);
    assert.equal(retried.worktreeRemoved, true);
    assert.equal(retried.worktreeAttempts, 3);
    assert.equal(retried.errors.length, 0);

    // Independent step failure: branch fails while worktree succeeds -> cleanup_failed + retryable
    const branchOnlyFail = await runSafePostMergeCleanup({
      runId: "run-ticket-6",
      reconciliation: mergedReceipt,
      branchName: "ticket/6",
      worktreePath: "/tmp/registered-wt",
      registeredWorktrees: [{ runId: "run-ticket-6", worktreePath: "/tmp/registered-wt" }],
      executor: {
        deleteRemoteBranch: () => ({ ok: false, error: "502 bad gateway" }),
        inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
        removeWorktree: () => ({ ok: true }),
      },
    });
    assert.equal(branchOnlyFail.ok, false);
    assert.equal(branchOnlyFail.code, "cleanup_failed");
    assert.equal(branchOnlyFail.retryable, true);
    assert.equal(branchOnlyFail.branchDeleted, false);
    assert.equal(branchOnlyFail.worktreeRemoved, true);

    // Exhausted retries return retryable failure without rolling back verified merge
    const alwaysFailExecutor: PostMergeCleanupExecutor = {
      deleteRemoteBranch: () => ({ ok: false, error: "network unreachable" }),
      inspectWorktreeDirty: () => ({ dirty: false, entries: [] }),
      removeWorktree: () => ({ ok: false, error: "permission denied" }),
    };

    const failed = await runSafePostMergeCleanup({
      runId: "run-ticket-6",
      reconciliation: mergedReceipt,
      branchName: "ticket/6",
      worktreePath: "/tmp/registered-wt",
      registeredWorktrees: [{ runId: "run-ticket-6", worktreePath: "/tmp/registered-wt" }],
      executor: alwaysFailExecutor,
      maxAttempts: 2,
    });

    assert.equal(failed.ok, false);
    assert.equal(failed.code, "cleanup_failed");
    assert.equal(failed.retryable, true);
    assert.equal(failed.branchDeleted, false);
    assert.equal(failed.worktreeRemoved, false);
    assert.equal(failed.branchAttempts, 2);
    assert.equal(failed.worktreeAttempts, 2);
    assert.equal(failed.errors.length, 2);
  });

  it("protects unregistered workspaces and dirty worktrees with uncommitted human changes, and keeps external Run Ledger & evidence readable after registered clean worktree deletion", async () => {
    const repo = createTempGitRepo();
    const fixture = createPassingMergeGateFixture();
    const worktreesRoot = mkdtempSync(join(tmpdir(), "linear-mode-wt-cleanup-"));
    try {
      const cleanWt = join(worktreesRoot, "wt-clean-run");
      const dirtyWt = join(worktreesRoot, "wt-dirty-human");
      const unregisteredWt = join(worktreesRoot, "wt-other-workspace");

      repo.createWorktree(cleanWt, "ticket/6-clean");
      repo.createWorktree(dirtyWt, "ticket/6-dirty");
      repo.createWorktree(unregisteredWt, "human/unregistered");

      // Leave uncommitted human edits in dirtyWt (untracked + modified file)
      const humanNotePath = join(dirtyWt, "HUMAN_WIP.md");
      writeFileSync(humanNotePath, "Do not delete my uncommitted work!\n", "utf8");

      // Write raw evidence artifact outside worktrees in fixture.controlPlane.inspect.paths.evidenceDir
      const fixturePaths = fixture.controlPlane.inspect.paths;
      const evidenceFile = join(fixturePaths.evidenceDir, "ver-1.log");
      writeFileSync(evidenceFile, "PASS: 78 tests passed on clean checkout\n", "utf8");

      const registeredWorktrees = [
        { runId: fixture.runId, worktreePath: cleanWt },
        { runId: fixture.runId, worktreePath: dirtyWt },
        { runId: "different-run-id", worktreePath: unregisteredWt },
      ];

      const mergedReceipt = {
        status: "merged" as const,
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        prNumber: 42,
        baseBranch: "main",
        landedSha: "fffffff111111122222223333333444444455555",
        unlockDownstream: true as const,
        safeToCleanup: true as const,
        polls: 1,
      };

      const deletedBranches: string[] = [];
      const realGitExecutor: PostMergeCleanupExecutor = {
        deleteRemoteBranch(branch) {
          deletedBranches.push(branch);
          return { ok: true };
        },
        inspectWorktreeDirty: inspectGitWorktreeDirty,
        removeWorktree(worktreePath) {
          repo.removeWorktree(worktreePath);
          return { ok: true };
        },
      };

      // 1. Unregistered (or wrong runId) worktree is NEVER deleted
      const skippedUnreg = await runSafePostMergeCleanup({
        runId: fixture.runId,
        reconciliation: mergedReceipt,
        paths: fixturePaths,
        evidenceArtifactPaths: [evidenceFile],
        branchName: "human/unregistered",
        worktreePath: unregisteredWt,
        registeredWorktrees,
        executor: realGitExecutor,
      });
      assert.equal(skippedUnreg.ok, true);
      assert.equal(skippedUnreg.code, "worktree_protected");
      assert.equal(skippedUnreg.retryable, false);
      assert.equal(skippedUnreg.worktreeStatus, "skipped_unregistered");
      assert.equal(skippedUnreg.worktreeRemoved, false);
      assert.equal(skippedUnreg.worktreeAttempts, 0);
      assert.equal(existsSync(unregisteredWt), true);

      // 2. Registered worktree with uncommitted human changes is NEVER deleted
      const skippedDirty = await runSafePostMergeCleanup({
        runId: fixture.runId,
        reconciliation: mergedReceipt,
        paths: fixturePaths,
        evidenceArtifactPaths: [evidenceFile],
        branchName: "ticket/6-dirty",
        worktreePath: dirtyWt,
        registeredWorktrees,
        executor: realGitExecutor,
      });
      assert.equal(skippedDirty.ok, true);
      assert.equal(skippedDirty.code, "worktree_protected");
      assert.equal(skippedDirty.retryable, false);
      assert.equal(skippedDirty.worktreeStatus, "skipped_dirty");
      assert.equal(skippedDirty.worktreeRemoved, false);
      assert.equal(skippedDirty.worktreeAttempts, 0);
      assert.ok(skippedDirty.dirtyEntries.some((entry) => entry.includes("HUMAN_WIP.md")));
      assert.equal(existsSync(humanNotePath), true);
      assert.equal(
        readFileSync(humanNotePath, "utf8"),
        "Do not delete my uncommitted work!\n",
      );

      // 3. Registered CLEAN worktree IS deleted, and external Run Ledger + raw evidence remain intact & readable!
      const cleaned = await runSafePostMergeCleanup({
        runId: fixture.runId,
        reconciliation: mergedReceipt,
        paths: fixturePaths,
        evidenceArtifactPaths: [evidenceFile],
        branchName: "ticket/6-clean",
        worktreePath: cleanWt,
        registeredWorktrees,
        executor: realGitExecutor,
      });
      assert.equal(cleaned.ok, true);
      assert.equal(cleaned.code, "cleaned");
      assert.equal(cleaned.retryable, false);
      assert.equal(cleaned.branchDeleted, true);
      assert.equal(cleaned.worktreeStatus, "removed");
      assert.equal(cleaned.worktreeRemoved, true);
      assert.equal(cleaned.ledgerIntact, true);
      assert.equal(cleaned.evidenceIntact, true);
      assert.equal(existsSync(cleanWt), false);
      assert.ok(deletedBranches.includes("ticket/6-clean"));

      // Verify external Run Ledger and raw evidence are directly readable post-cleanup
      const ledgerAfterCleanup = loadRunLedger(fixture.controlPlane);
      assert.equal(ledgerAfterCleanup.rounds.length, 1);
      assert.equal(ledgerAfterCleanup.rounds[0]?.status, "passed");
      assert.equal(
        readFileSync(evidenceFile, "utf8"),
        "PASS: 78 tests passed on clean checkout\n",
      );

      // 4. Safety check: never delete a worktree if misconfigured state paths point inside it
      const unsafePaths = {
        ...fixturePaths,
        runDir: join(dirtyWt, ".state"),
      };
      const protectedState = await runSafePostMergeCleanup({
        runId: fixture.runId,
        reconciliation: mergedReceipt,
        paths: unsafePaths,
        worktreePath: dirtyWt,
        registeredWorktrees,
        executor: realGitExecutor,
      });
      assert.equal(protectedState.ok, true);
      assert.equal(protectedState.code, "worktree_protected");
      assert.equal(protectedState.retryable, false);
      assert.equal(protectedState.branchDeleted, false);
      assert.equal(protectedState.branchAttempts, 0);
      assert.equal(protectedState.worktreeStatus, "skipped_contains_state");
      assert.equal(protectedState.worktreeRemoved, false);
      assert.equal(protectedState.worktreeAttempts, 0);
      assert.equal(existsSync(dirtyWt), true);

      // 5. Missing evidence artifact is detected cleanly (with no branch/worktree requested)
      const missingEvidence = await runSafePostMergeCleanup({
        runId: fixture.runId,
        reconciliation: mergedReceipt,
        paths: fixturePaths,
        evidenceArtifactPaths: [join(fixturePaths.evidenceDir, "missing.log")],
        executor: realGitExecutor,
      });
      assert.equal(missingEvidence.ok, false);
      assert.equal(missingEvidence.code, "artifacts_missing");
      assert.equal(missingEvidence.retryable, false);
      assert.equal(missingEvidence.branchDeleted, false);
      assert.equal(missingEvidence.branchAttempts, 0);
      assert.equal(missingEvidence.worktreeRemoved, false);
      assert.equal(missingEvidence.worktreeAttempts, 0);
      assert.equal(missingEvidence.evidenceIntact, false);
    } finally {
      fixture.cleanup();
      repo.cleanup();
      rmSync(worktreesRoot, { recursive: true, force: true });
    }
  });
});

describe("Merge Gate CLI payload boundary validation (isMergeGateCliPayload)", () => {
  it("validates every required and optional field of MergeGateCliPayload and rejects malformed nested values", () => {
    const validBase = {
      expectedEpoch: 1,
      candidate: {
        runId: "run-1",
        ticketId: "T-1",
        round: 1,
        expectedHeadSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
        expectedBaseBranch: "main",
        expectedBaseRefOid: "1111222233334444555566667777888899990000",
      },
      pr: {
        prNumber: 42,
        headBranch: "feat/t-1",
        headSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
        baseBranch: "main",
        baseRefOid: "1111222233334444555566667777888899990000",
        state: "OPEN",
        mergeable: true,
        checks: [
          {
            name: "ci/test",
            conclusion: "success",
            trustedSource: true,
            source: "github-actions",
          },
        ],
        branchProtection: {
          requiredApprovingReviewCount: 1,
          hasDedicatedApproverBot: true,
        },
      },
      ci: {
        mode: "required_checks",
        requiredChecks: ["ci/test"],
        noCiAccepted: false,
        noCiReason: "Standard CI enabled",
      },
      redLine: {
        policy: {
          ...DEFAULT_RED_LINE_POLICY,
          absoluteProtectedPaths: ["infra/prod/**"],
          customRules: { "no-billing": "require_spec" },
        },
        changeset: [
          {
            path: "src/app.ts",
            status: "renamed",
            oldPath: "src/old.ts",
            diffContent: "+export const x = 1;",
            declaredCategories: ["auth_permissions_secrets"],
            matchedCustomRules: ["no-billing"],
          },
        ],
        specAuthorization: {
          specId: "spec-1",
          specSnapshotHash: "hash-1",
          authorizedCategories: ["auth_permissions_secrets"],
          authorizedCustomRules: ["no-billing"],
        },
        absoluteHumanRules: [
          {
            id: "rule-1",
            description: "Always human for billing",
            pathPatterns: ["billing/**"],
            contentPattern: /BILLING_KEY/,
          },
        ],
      },
      circuitBreakers: [
        {
          active: false,
          scope: "ticket",
          ticketId: "T-1",
          reason: "Cleared",
        },
      ],
    };

    assert.equal(isMergeGateCliPayload(validBase), true);
    assert.equal(
      isMergeGateCliPayload({
        ...validBase,
        pr: {
          ...validBase.pr,
          checks: [{ name: "ci/lint", conclusion: "pass", trustedSource: true }],
        },
        ci: { mode: "none", noCiAccepted: true },
        redLine: {
          policy: DEFAULT_RED_LINE_POLICY,
          changeset: [{ path: "src/a.ts", status: "added" }],
        },
        circuitBreakers: undefined,
      }),
      true,
    );

    const invalidCases: readonly [string, unknown][] = [
      ["non-object root", null],
      ["non-positive epoch", { ...validBase, expectedEpoch: 0 }],
      ["missing pr.headBranch", { ...validBase, pr: { ...validBase.pr, headBranch: "" } }],
      ["invalid pr.state", { ...validBase, pr: { ...validBase.pr, state: "DRAFT" } }],
      ["non-boolean pr.mergeable", { ...validBase, pr: { ...validBase.pr, mergeable: "yes" } }],
      ["non-object pr.branchProtection", { ...validBase, pr: { ...validBase.pr, branchProtection: "strict" } }],
      [
        "negative pr.branchProtection.requiredApprovingReviewCount",
        {
          ...validBase,
          pr: { ...validBase.pr, branchProtection: { requiredApprovingReviewCount: -1 } },
        },
      ],
      [
        "non-boolean pr.branchProtection.hasDedicatedApproverBot",
        {
          ...validBase,
          pr: { ...validBase.pr, branchProtection: { hasDedicatedApproverBot: "yes" } },
        },
      ],
      ["non-object check item", { ...validBase, pr: { ...validBase.pr, checks: [null] } }],
      [
        "empty check name",
        {
          ...validBase,
          pr: { ...validBase.pr, checks: [{ name: " ", conclusion: "success", trustedSource: true }] },
        },
      ],
      [
        "invalid check conclusion",
        {
          ...validBase,
          pr: { ...validBase.pr, checks: [{ name: "ci", conclusion: "ok", trustedSource: true }] },
        },
      ],
      [
        "non-boolean check trustedSource",
        {
          ...validBase,
          pr: { ...validBase.pr, checks: [{ name: "ci", conclusion: "success", trustedSource: 1 }] },
        },
      ],
      [
        "empty optional check source",
        {
          ...validBase,
          pr: {
            ...validBase.pr,
            checks: [{ name: "ci", conclusion: "success", trustedSource: true, source: "" }],
          },
        },
      ],
      ["non-array ci.requiredChecks", { ...validBase, ci: { mode: "required_checks", requiredChecks: "ci" } }],
      ["empty entry in ci.requiredChecks", { ...validBase, ci: { mode: "required_checks", requiredChecks: [""] } }],
      ["non-boolean ci.noCiAccepted", { ...validBase, ci: { mode: "none", noCiAccepted: "true" } }],
      ["empty ci.noCiReason", { ...validBase, ci: { mode: "none", noCiAccepted: true, noCiReason: " " } }],
      [
        "non-boolean policy.blockWorkflowChanges",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            policy: { ...validBase.redLine.policy, blockWorkflowChanges: "true" },
          },
        },
      ],
      [
        "non-array policy.absoluteProtectedPaths",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            policy: { ...validBase.redLine.policy, absoluteProtectedPaths: "infra/**" },
          },
        },
      ],
      [
        "empty entry in policy.absoluteProtectedPaths",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            policy: { ...validBase.redLine.policy, absoluteProtectedPaths: [""] },
          },
        },
      ],
      [
        "non-object policy.categoryRules",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            policy: { ...validBase.redLine.policy, categoryRules: null },
          },
        },
      ],
      [
        "missing category in policy.categoryRules",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            policy: {
              ...validBase.redLine.policy,
              categoryRules: { auth_permissions_secrets: "require_spec" },
            },
          },
        },
      ],
      [
        "unknown key in policy.categoryRules",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            policy: {
              ...validBase.redLine.policy,
              categoryRules: { ...DEFAULT_RED_LINE_POLICY.categoryRules, unknown_cat: "allow" },
            },
          },
        },
      ],
      [
        "invalid enforcement in policy.categoryRules",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            policy: {
              ...validBase.redLine.policy,
              categoryRules: {
                ...DEFAULT_RED_LINE_POLICY.categoryRules,
                auth_permissions_secrets: "block",
              },
            },
          },
        },
      ],
      [
        "non-object policy.customRules",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            policy: { ...validBase.redLine.policy, customRules: [] },
          },
        },
      ],
      [
        "empty key in policy.customRules",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            policy: { ...validBase.redLine.policy, customRules: { " ": "require_spec" } },
          },
        },
      ],
      [
        "invalid enforcement in policy.customRules",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            policy: { ...validBase.redLine.policy, customRules: { custom1: "deny" } },
          },
        },
      ],
      [
        "non-object changeset item",
        { ...validBase, redLine: { ...validBase.redLine, changeset: [null] } },
      ],
      [
        "empty changeset path",
        { ...validBase, redLine: { ...validBase.redLine, changeset: [{ path: "", status: "added" }] } },
      ],
      [
        "invalid changeset status",
        { ...validBase, redLine: { ...validBase.redLine, changeset: [{ path: "a.ts", status: "copied" }] } },
      ],
      [
        "renamed changeset missing oldPath",
        { ...validBase, redLine: { ...validBase.redLine, changeset: [{ path: "a.ts", status: "renamed" }] } },
      ],
      [
        "non-empty check on optional oldPath",
        { ...validBase, redLine: { ...validBase.redLine, changeset: [{ path: "a.ts", status: "modified", oldPath: " " }] } },
      ],
      [
        "non-string diffContent",
        { ...validBase, redLine: { ...validBase.redLine, changeset: [{ path: "a.ts", status: "modified", diffContent: 123 }] } },
      ],
      [
        "invalid declaredCategories entry",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            changeset: [{ path: "a.ts", status: "modified", declaredCategories: ["bogus"] }],
          },
        },
      ],
      [
        "invalid matchedCustomRules entry",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            changeset: [{ path: "a.ts", status: "modified", matchedCustomRules: [""] }],
          },
        },
      ],
      [
        "invalid specAuthorization non-object",
        { ...validBase, redLine: { ...validBase.redLine, specAuthorization: "spec-1" } },
      ],
      [
        "specAuthorization missing specSnapshotHash",
        { ...validBase, redLine: { ...validBase.redLine, specAuthorization: { specId: "s1", specSnapshotHash: "" } } },
      ],
      [
        "specAuthorization invalid authorizedCategories",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            specAuthorization: { specId: "s1", specSnapshotHash: "h1", authorizedCategories: ["bad"] },
          },
        },
      ],
      [
        "specAuthorization invalid authorizedCustomRules",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            specAuthorization: { specId: "s1", specSnapshotHash: "h1", authorizedCustomRules: [123] },
          },
        },
      ],
      [
        "non-array absoluteHumanRules",
        { ...validBase, redLine: { ...validBase.redLine, absoluteHumanRules: "bad" } },
      ],
      [
        "absoluteHumanRules item missing description",
        { ...validBase, redLine: { ...validBase.redLine, absoluteHumanRules: [{ id: "r1", description: "" }] } },
      ],
      [
        "absoluteHumanRules invalid pathPatterns",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            absoluteHumanRules: [{ id: "r1", description: "d", pathPatterns: [""] }],
          },
        },
      ],
      [
        "absoluteHumanRules non-RegExp contentPattern (JSON object/string)",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            absoluteHumanRules: [{ id: "r1", description: "d", contentPattern: {} }],
          },
        },
      ],
      [
        "circuitBreakers non-object item",
        { ...validBase, circuitBreakers: [null] },
      ],
      [
        "circuitBreakers non-boolean active",
        { ...validBase, circuitBreakers: [{ active: "yes", scope: "run", reason: "r" }] },
      ],
      [
        "circuitBreakers invalid scope",
        { ...validBase, circuitBreakers: [{ active: true, scope: "global", reason: "r" }] },
      ],
      [
        "circuitBreakers empty reason",
        { ...validBase, circuitBreakers: [{ active: true, scope: "run", reason: "" }] },
      ],
      [
        "circuitBreakers empty optional ticketId",
        { ...validBase, circuitBreakers: [{ active: true, scope: "ticket", ticketId: " ", reason: "r" }] },
      ],
      [
        "trustedCheckSources non-array",
        { ...validBase, trustedCheckSources: "github-actions" },
      ],
      [
        "trustedCheckSources empty string entry",
        { ...validBase, trustedCheckSources: ["github-actions", " "] },
      ],
    ];

    assert.equal(
      isMergeGateCliPayload({
        ...validBase,
        trustedCheckSources: ["github-actions", "buildkite"],
      }),
      true,
    );

    for (const [label, candidate] of invalidCases) {
      assert.equal(
        isMergeGateCliPayload(candidate),
        false,
        `Expected isMergeGateCliPayload to reject: ${label}`,
      );
    }
  });
});
