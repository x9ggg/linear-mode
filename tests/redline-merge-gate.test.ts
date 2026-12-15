import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { MergeGateRemotePort } from "../src/adapters/github.ts";
import { DEFAULT_RED_LINE_POLICY } from "../src/config/config.ts";
import type { RedLinePolicy } from "../src/domain/types.ts";
import {
  type EvaluateMergeGateInput,
  evaluateMergeGate,
  landVerifiedPullRequest,
  type LandVerifiedPullRequestInput,
  parseMergeGateCliPayload,
  type PostMergeCleanupExecutor,
  type PullRequestSnapshot,
} from "../src/gate/merge-gate.ts";
import {
  type ChangesetFile,
  evaluateRedLines,
  RedLineValidationError,
} from "../src/gate/redline.ts";
import { isPlainRecord } from "../src/domain/guards.ts";
import {
  queryRedactedRetroLedgerSummaries,
  recordRoundVerdictsAndFinalize,
  type RequiredSeatSpec,
  startOrResumeReviewRound,
  verifyMergeGateRelease,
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

    // Behavioral glob matching via evaluateRedLines (single-char ?, **/, leading ./)
    const globPolicy: RedLinePolicy = {
      ...DEFAULT_RED_LINE_POLICY,
      absoluteProtectedPaths: ["config/?.json", "**/secrets/**", "./infra/prod/**"],
    };
    const globHit = evaluateRedLines({
      checkpoint: "pre_merge",
      policy: globPolicy,
      changeset: [
        { status: "modified", path: "config/a.json" },
        { status: "modified", path: "a/b/secrets/c.env" },
        { status: "modified", path: "secrets/c.env" },
        { status: "modified", path: "/infra/prod/main.tf" },
      ],
    });
    assert.equal(globHit.allowed, false);
    assert.equal(globHit.action, "route_to_human_queue");
    assert.equal(
      globHit.blockingFindings.filter((f) => f.layer === "layer_2_absolute_human").length,
      4,
    );

    const globMiss = evaluateRedLines({
      checkpoint: "pre_merge",
      policy: globPolicy,
      changeset: [{ status: "modified", path: "config/ab.json" }],
    });
    assert.equal(globMiss.allowed, true);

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
    const policy: RedLinePolicy = {
      ...DEFAULT_RED_LINE_POLICY,
      absoluteProtectedPaths: ["infra/prod/**", "secrets/", "a/b/c"],
    };

    // Normalized backslash, dot-segments, and '..' segments cannot bypass Layer 2
    const backslashAndDot = evaluateRedLines({
      checkpoint: "pre_merge",
      policy,
      changeset: [
        { status: "modified", path: "a\\..\\secrets\\prod.key" },
        { status: "modified", path: "a/./b//./c" },
      ],
    });
    assert.equal(backslashAndDot.allowed, false);
    assert.ok(
      backslashAndDot.blockingFindings.some(
        (f) => f.layer === "layer_2_absolute_human" && f.matchedPath === "secrets/prod.key",
      ),
    );
    assert.ok(
      backslashAndDot.blockingFindings.some(
        (f) => f.layer === "layer_2_absolute_human" && f.matchedPath === "a/b/c",
      ),
    );

    assert.throws(
      () =>
        evaluateRedLines({
          checkpoint: "pre_merge",
          policy,
          changeset: [{ status: "modified", path: "../.github/workflows/deploy.yml" }],
        }),
      RedLineValidationError,
    );
    assert.throws(
      () =>
        evaluateRedLines({
          checkpoint: "pre_merge",
          policy,
          changeset: [{ status: "modified", path: "a/.." }],
        }),
      RedLineValidationError,
    );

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

  it("matches AbsoluteHumanRule contentPattern statelessly across multi-file changesets and repeated evaluateMergeGate calls even with g/y flags", () => {
    const globalRule = {
      id: "global_secret",
      description: "Stateful global regex must still match every file and repeated calls",
      contentPattern: /SECRET_TOKEN/g,
    };
    const stickyRule = {
      id: "sticky_secret",
      description: "Sticky y regex must match non-prefix substrings statelessly",
      contentPattern: /STICKY_KEY/y,
    };

    const multiFile = evaluateRedLines({
      checkpoint: "pre_merge",
      policy: DEFAULT_RED_LINE_POLICY,
      absoluteHumanRules: [globalRule, stickyRule],
      changeset: [
        { status: "modified", path: "src/a.ts", diffContent: "+const a = 'SECRET_TOKEN';" },
        { status: "modified", path: "src/b.ts", diffContent: "+const b = 'SECRET_TOKEN';" },
        { status: "modified", path: "src/c.ts", diffContent: "+prefix STICKY_KEY suffix" },
      ],
    });
    assert.equal(multiFile.allowed, false);
    assert.equal(multiFile.action, "route_to_human_queue");
    assert.deepEqual(
      multiFile.blockingFindings.map((f) => `${f.ruleId}:${f.filePath}`),
      [
        "absolute_rule:global_secret:src/a.ts",
        "absolute_rule:global_secret:src/b.ts",
        "absolute_rule:sticky_secret:src/c.ts",
      ],
    );

    const fixture = createPassingMergeGateFixture();
    try {
      for (const callIdx of [1, 2, 3]) {
        const res = evaluateMergeGate({
          ...fixture.baseInput,
          redLine: {
            policy: DEFAULT_RED_LINE_POLICY,
            absoluteHumanRules: [globalRule, stickyRule],
            changeset: [
              {
                status: "modified",
                path: `src/call-${callIdx}.ts`,
                diffContent: "+  value: 'SECRET_TOKEN'",
              },
            ],
          },
        });
        assert.equal(res.allowed, false, `call ${callIdx} should block`);
        if (!res.allowed) {
          assert.equal(res.code, "red_line_blocked");
        }
      }
    } finally {
      fixture.cleanup();
    }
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

  const opened = startOrResumeReviewRound({
    controlPlane,
    expectedEpoch: 1,
    runId,
    ticketId,
    headSha: ledgerHeadSha,
    requiredSeats,
    policyVersion: "v1",
  });
  assert.equal(opened.ok, true);

  const verdicts: unknown[] = [
    {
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
    {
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
  ];

  if (!overrides.skipVerifierVerdict) {
    verdicts.push({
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
    });
  }

  const recorded = recordRoundVerdictsAndFinalize({
    controlPlane,
    expectedEpoch: 1,
    ticketId,
    round,
    verdicts,
    ...(overrides.skipVerifierVerdict ? { autoFinalize: false } : {}),
  });
  assert.equal(recorded.ok, true);
  if (recorded.ok) {
    assert.deepEqual(recorded.rejectedVerdicts, []);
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

      const forgedSnapshot = await gh.remote.getPullRequest(fakePr.number);
      assert.ok(forgedSnapshot !== undefined);
      const forgedEval = evaluateMergeGate({
        ...incompleteLedgerFixture.baseInput,
        pr: forgedSnapshot,
      });
      assert.equal(forgedEval.allowed, false);
      if (!forgedEval.allowed) {
        assert.equal(forgedEval.code, "ledger_missing_seat");
      }
      const forgedExec = await landVerifiedPullRequest({
        controlPlane: incompleteLedgerFixture.controlPlane,
        expectedEpoch: 1,
        prNumber: fakePr.number,
        candidate: incompleteLedgerFixture.baseInput.candidate,
        ci: incompleteLedgerFixture.baseInput.ci,
        redLine: incompleteLedgerFixture.baseInput.redLine,
        remote: gh.remote,
      });
      assert.equal(forgedExec.status, "rejected");
      if (forgedExec.status === "rejected") {
        assert.equal(forgedExec.code, "ledger_missing_seat");
      }
      assert.equal(gh.recordedMergeCommands.length, 0);
      assert.equal(
        incompleteLedgerFixture.controlPlane.inspect.intents().intents[0]?.status,
        "aborted",
      );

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
      const rawTampered: unknown = JSON.parse(readFileSync(ledgerPath, "utf8"));
      assert.ok(isPlainRecord(rawTampered) && Array.isArray(rawTampered.rounds));
      const firstRound = rawTampered.rounds[0];
      assert.ok(isPlainRecord(firstRound) && isPlainRecord(firstRound.verdicts));
      const codexVerdict = firstRound.verdicts["rev-codex"];
      assert.ok(isPlainRecord(codexVerdict) && Array.isArray(codexVerdict.defects));
      const contradictoryLedger = {
        ...rawTampered,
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
        ...rawTampered,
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
      const rawLedger: unknown = JSON.parse(readFileSync(ledgerPath, "utf8"));
      assert.ok(isPlainRecord(rawLedger) && Array.isArray(rawLedger.rounds));
      const firstRound = rawLedger.rounds[0];
      assert.ok(
        isPlainRecord(firstRound) &&
          isPlainRecord(firstRound.contract) &&
          Array.isArray(firstRound.contract.requiredSeats) &&
          isPlainRecord(firstRound.verdicts),
      );
      const verifierVerdict = firstRound.verdicts["ver-1"];
      assert.ok(
        isPlainRecord(verifierVerdict) &&
          verifierVerdict.role === "Verifier" &&
          isPlainRecord(verifierVerdict.evidence) &&
          Array.isArray(verifierVerdict.evidence.commands),
      );
      const firstCommand = verifierVerdict.evidence.commands[0];
      assert.ok(isPlainRecord(firstCommand));
      const missingArtifactsLedger = {
        ...rawLedger,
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
        ...rawLedger,
        rounds: [
          {
            ...firstRound,
            contract: {
              ...firstRound.contract,
              requiredSeats: firstRound.contract.requiredSeats.filter(
                (seat) => isPlainRecord(seat) && seat.seatId !== "ver-1",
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
          branchProtection: { requiredApprovals: 1, allowSquashMerge: true },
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
            requiredApprovals: 2,
            allowSquashMerge: true,
            hasDedicatedApprovalBot: false,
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
            requiredApprovals: 2,
            allowSquashMerge: true,
            hasDedicatedApprovalBot: true,
          },
        },
      });
      assert.equal(withDedicatedBot.allowed, true);

      // Zero required external approvals -> allowed
      const zeroApprovals = evaluateMergeGate({
        ...fixture.baseInput,
        pr: {
          ...fixture.baseInput.pr,
          branchProtection: { requiredApprovals: 0, allowSquashMerge: true },
        },
      });
      assert.equal(zeroApprovals.allowed, true);

      const unprotectedApprovals = evaluateMergeGate({
        ...fixture.baseInput,
        pr: {
          ...fixture.baseInput.pr,
          branchProtection: { requiredApprovals: 0, allowSquashMerge: true },
        },
      });
      assert.equal(unprotectedApprovals.allowed, true);

      // landVerifiedPullRequest halts before any remote merge call when branchProtection requires external approval
      gh.setBranchProtection("main", {
        requiredApprovals: 1,
        allowSquashMerge: true,
        requireMergeQueue: false,
        requiredChecks: [],
        hasDedicatedApprovalBot: false,
      });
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
      const execHalted = await landVerifiedPullRequest({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        prNumber: pr.number,
        candidate: fixture.baseInput.candidate,
        ci: fixture.baseInput.ci,
        redLine: fixture.baseInput.redLine,
        remote: gh.remote,
      });
      assert.equal(execHalted.status, "rejected");
      if (execHalted.status === "rejected") {
        assert.equal(execHalted.code, "external_approval_required");
        assert.equal(execHalted.gate?.routeToHumanQueue, true);
      }
      assert.equal(gh.recordedMergeCommands.length, 0);
    } finally {
      fixture.cleanup();
    }
  });
});

function seedFakePassingPr(
  gh: ReturnType<typeof createFakeGh>,
  fixture: MergeGateFixture,
  title = "Ticket #6",
  headBranch = "ticket/6",
) {
  const pr = gh.createPr({
    title,
    body: "body",
    headBranch,
    headSha: fixture.headSha,
    baseBranch: "main",
    baseSha: fixture.baseSha,
  });
  gh.setCheckRuns(pr.number, [
    { name: "ci/test", conclusion: "success", trustedSource: true },
    { name: "ci/lint", conclusion: "success", trustedSource: true },
  ]);
  return pr;
}

function buildLandInput(
  fixture: MergeGateFixture,
  prNumber: number,
  remote: MergeGateRemotePort,
  overrides: Partial<LandVerifiedPullRequestInput> = {},
): LandVerifiedPullRequestInput {
  return {
    controlPlane: fixture.controlPlane,
    expectedEpoch: 1,
    prNumber,
    candidate: fixture.baseInput.candidate,
    ci: fixture.baseInput.ci,
    redLine: fixture.baseInput.redLine,
    remote,
    ...overrides,
  };
}

describe("Deepened landVerifiedPullRequest: lease fencing, idempotency, pending recovery, and remote reconciliation", () => {
  it("rejects pre-merge gate failures without calling mergePullRequest and rejects stale/paused checkpoints before any remote call", async () => {
    const fixture = createPassingMergeGateFixture();
    const gh = createFakeGh();
    try {
      const pr = seedFakePassingPr(gh, fixture);

      // 1. Base drift -> getPullRequest runs, mergePullRequest NEVER runs, intent aborted
      gh.advanceBase("main", "eeeeeeee00000001111111222222233333334444");
      const drifted = await landVerifiedPullRequest(buildLandInput(fixture, pr.number, gh.remote));
      assert.equal(drifted.status, "rejected");
      if (drifted.status === "rejected") {
        assert.equal(drifted.code, "base_ref_drifted");
        assert.equal(drifted.gate?.code, "base_ref_drifted");
      }
      assert.equal(drifted.landed, false);
      assert.equal(drifted.unlockDownstream, false);
      assert.equal(drifted.safeToCleanup, false);
      assert.equal(gh.recordedMergeCommands.length, 0);
      assert.equal(fixture.controlPlane.inspect.intents().intents[0]?.status, "aborted");

      // 2. Active Circuit Breaker -> rejected with zero remote merge calls
      const cbBlocked = await landVerifiedPullRequest(
        buildLandInput(fixture, pr.number, gh.remote, {
          circuitBreakers: [{ active: true, scope: "run", reason: "global credentials revoked" }],
        }),
      );
      assert.equal(cbBlocked.status, "rejected");
      if (cbBlocked.status === "rejected") {
        assert.equal(cbBlocked.code, "circuit_breaker_active");
      }
      assert.equal(cbBlocked.unlockDownstream, false);
      assert.equal(cbBlocked.safeToCleanup, false);
      assert.equal(gh.recordedMergeCommands.length, 0);

      // 3. Missing PR -> rejected cleanly as pr_not_found, zero merge calls
      const missingPr = await landVerifiedPullRequest(buildLandInput(fixture, 9999, gh.remote));
      assert.equal(missingPr.status, "rejected");
      if (missingPr.status === "rejected") {
        assert.equal(missingPr.code, "pr_not_found");
        assert.equal(missingPr.gate, undefined);
      }
      assert.equal(gh.recordedMergeCommands.length, 0);

      // 4. Paused checkpoint -> rejected BEFORE any remote call (getPrCalls === 0)
      fixture.controlPlane.lifecycle.humanPause.begin({
        expectedEpoch: 1,
        message: "Paused before merge",
        baseline: {
          specId: "spec-1",
          specSnapshotHash: "hash-1",
          baseBranch: "main",
          baseSha: fixture.baseSha,
          tickets: [],
        },
      });
      const pausedRemote = gh.asRemote();
      const paused = await landVerifiedPullRequest(buildLandInput(fixture, pr.number, pausedRemote));
      assert.equal(paused.status, "rejected");
      if (paused.status === "rejected") {
        assert.equal(paused.code, "checkpoint_not_running");
      }
      assert.equal(pausedRemote.getPrCalls, 0);

      // 5. Stale Lease Epoch -> rejected BEFORE any remote call (getPrCalls === 0)
      fixture.controlPlane.lifecycle.bumpLeaseEpoch({
        nextHolderId: "coord-secondary",
        tier: "secondary",
        status: "running",
      });
      const staleRemote = gh.asRemote();
      const stale = await landVerifiedPullRequest(buildLandInput(fixture, pr.number, staleRemote));
      assert.equal(stale.status, "rejected");
      if (stale.status === "rejected") {
        assert.equal(stale.code, "stale_lease_epoch");
      }
      assert.equal(stale.unlockDownstream, false);
      assert.equal(stale.safeToCleanup, false);
      assert.equal(staleRemote.getPrCalls, 0);
      assert.equal(gh.recordedMergeCommands.length, 0);
    } finally {
      fixture.cleanup();
    }
  });

  it("executes squash merge with exact --match-head-commit SHA, and verifies remote status even when reusing settled intents", async () => {
    const fixture = createPassingMergeGateFixture();
    const gh = createFakeGh();
    try {
      const pr = seedFakePassingPr(gh, fixture);
      const first = await landVerifiedPullRequest(buildLandInput(fixture, pr.number, gh.remote));
      assert.equal(first.status, "merged");
      if (first.status === "merged") {
        assert.equal(first.landed, true);
        assert.equal(first.intentOutcome, "executed");
        assert.equal(first.baseBranch, "main");
        assert.equal(first.headSha, fixture.headSha);
        assert.match(first.landedSha, /^[0-9a-f]{40}$/);
        assert.equal(first.landedSha, gh.viewPr(pr.number)?.mergeCommitSha);
        assert.equal(first.unlockDownstream, true);
        assert.equal(first.safeToCleanup, true);
      }
      assert.equal(gh.recordedMergeCommands.length, 1);
      assert.equal(gh.recordedMergeCommands[0]?.method, "squash");
      assert.equal(gh.recordedMergeCommands[0]?.matchHeadCommit, fixture.headSha);
      assert.equal(fixture.controlPlane.inspect.intents().intents[0]?.status, "committed");

      // Repeating landVerifiedPullRequest reuses settled intent with ZERO duplicate mergePullRequest call,
      // while STILL probing remote.getMergeStatus(prNumber) to verify remote state!
      const repeatRemote = gh.asRemote();
      const repeat = await landVerifiedPullRequest(buildLandInput(fixture, pr.number, repeatRemote));
      assert.equal(repeat.status, "merged");
      if (repeat.status === "merged") {
        assert.equal(repeat.intentOutcome, "reused");
        assert.equal(repeat.unlockDownstream, true);
        assert.equal(repeat.safeToCleanup, true);
      }
      assert.equal(repeatRemote.getPrCalls, 0);
      assert.equal(repeatRemote.statusCalls, 1);
      assert.equal(gh.recordedMergeCommands.length, 1);

      // Reused intent MUST still fail closed if getMergeStatus reports mismatch, invalid SHA, or undefined
      const landedSha = gh.viewPr(pr.number)?.mergeCommitSha ?? "a".repeat(40);
      const reuseMismatchCases: ReadonlyArray<{
        readonly label: string;
        readonly status: Parameters<typeof gh.asRemote>[0];
        readonly expectedStatus: string;
      }> = [
        {
          label: "base_branch_mismatch on reused intent",
          status: {
            statusSequence: [
              {
                prNumber: pr.number,
                state: "MERGED",
                baseBranch: "develop",
                headSha: fixture.headSha,
                mergeCommitSha: landedSha,
              },
            ],
          },
          expectedStatus: "base_branch_mismatch",
        },
        {
          label: "head_sha_mismatch on reused intent",
          status: {
            statusSequence: [
              {
                prNumber: pr.number,
                state: "MERGED",
                baseBranch: "main",
                headSha: "9".repeat(40),
                mergeCommitSha: landedSha,
              },
            ],
          },
          expectedStatus: "head_sha_mismatch",
        },
        {
          label: "missing_landed_sha on reused intent",
          status: {
            statusSequence: [
              {
                prNumber: pr.number,
                state: "MERGED",
                baseBranch: "main",
                headSha: fixture.headSha,
                mergeCommitSha: "not-a-git-sha",
              },
            ],
          },
          expectedStatus: "missing_landed_sha",
        },
        {
          label: "pr_not_found on reused intent",
          status: { statusSequence: [undefined] },
          expectedStatus: "pr_not_found",
        },
      ];
      for (const testCase of reuseMismatchCases) {
        const res = await landVerifiedPullRequest(
          buildLandInput(fixture, pr.number, gh.asRemote(testCase.status)),
        );
        assert.equal(res.status, testCase.expectedStatus, testCase.label);
        assert.equal(res.unlockDownstream, false, testCase.label);
        assert.equal(res.safeToCleanup, false, testCase.label);
      }
      assert.equal(gh.recordedMergeCommands.length, 1);
    } finally {
      fixture.cleanup();
    }
  });

  it("recovers pending_unreconciled merge intents via lease-epoch reconciliation and settles OPEN/DEQUEUED/CLOSED/mismatch outcomes", async () => {
    const validLandedSha = "abcdef1234567890abcdef1234567890abcdef12";

    // 1. Crash after remote merge before journal commit -> next landVerifiedPullRequest hits pending_unreconciled,
    // skips mergePullRequest, reconciles via getMergeStatus, and reuses on subsequent call
    const fixture = createPassingMergeGateFixture();
    const gh = createFakeGh();
    try {
      const pr = seedFakePassingPr(gh, fixture, "Ticket #6 crash");
      const crashingRemote: MergeGateRemotePort = {
        ...gh.remote,
        mergePullRequest: async (cmd) => {
          await gh.remote.mergePullRequest(cmd);
          throw new Error("Simulated crash after remote merge before journal commit");
        },
      };
      await assert.rejects(
        () => landVerifiedPullRequest(buildLandInput(fixture, pr.number, crashingRemote)),
        /Simulated crash/,
      );
      assert.equal(fixture.controlPlane.inspect.intents().intents[0]?.status, "pending");
      assert.equal(gh.recordedMergeCommands.length, 1);

      const probeOnlyRemote = gh.asRemote();
      const recovered = await landVerifiedPullRequest(
        buildLandInput(fixture, pr.number, probeOnlyRemote),
      );
      assert.equal(recovered.status, "merged");
      if (recovered.status === "merged") {
        assert.equal(recovered.intentOutcome, "reconciled");
        assert.equal(recovered.landedSha, gh.viewPr(pr.number)?.mergeCommitSha);
        assert.equal(recovered.unlockDownstream, true);
        assert.equal(recovered.safeToCleanup, true);
      }
      assert.equal(probeOnlyRemote.getPrCalls, 0);
      assert.equal(probeOnlyRemote.statusCalls, 1);
      assert.equal(gh.recordedMergeCommands.length, 1);
      assert.equal(fixture.controlPlane.inspect.intents().intents[0]?.status, "reconciled");

      const reused = await landVerifiedPullRequest(buildLandInput(fixture, pr.number, gh.remote));
      assert.equal(reused.status, "merged");
      if (reused.status === "merged") {
        assert.equal(reused.intentOutcome, "reused");
      }
      assert.equal(gh.recordedMergeCommands.length, 1);
    } finally {
      fixture.cleanup();
    }

    // 2. Seeded pending_unreconciled intent with OPEN after maxPolls -> aborts intent & returns not_merged, unblocking clean retry
    const openFixture = createPassingMergeGateFixture();
    const ghOpen = createFakeGh();
    try {
      const pr = seedFakePassingPr(ghOpen, openFixture, "Ticket #6 open pending");
      await assert.rejects(
        () =>
          openFixture.controlPlane.lease(1, "coord-primary").executeExternalWrite({
            precondition: {
              kind: "merge_pr",
              ticketId: openFixture.ticketId,
              prNumber: pr.number,
              matchHeadCommit: openFixture.headSha,
              baseBranch: "main",
              expectedBaseSha: openFixture.baseSha,
            },
            executeRemote() {
              throw new Error("SIMULATED_CRASH_BEFORE_OPEN");
            },
          }),
        /SIMULATED_CRASH_BEFORE_OPEN/,
      );
      const openProbe = ghOpen.asRemote({
        statusSequence: [
          { prNumber: pr.number, state: "OPEN", baseBranch: "main", headSha: openFixture.headSha },
        ],
      });
      const notMerged = await landVerifiedPullRequest(
        buildLandInput(openFixture, pr.number, openProbe, { maxPolls: 2 }),
      );
      assert.equal(notMerged.status, "not_merged");
      assert.equal(notMerged.unlockDownstream, false);
      assert.equal(notMerged.safeToCleanup, false);
      assert.equal(openProbe.getPrCalls, 0);
      assert.equal(openProbe.statusCalls, 2);
      assert.equal(ghOpen.recordedMergeCommands.length, 0);
      assert.equal(openFixture.controlPlane.inspect.intents().intents[0]?.status, "aborted");

      // Now retry succeeds cleanly via FakeGh
      const retried = await landVerifiedPullRequest(
        buildLandInput(openFixture, pr.number, ghOpen.remote),
      );
      assert.equal(retried.status, "merged");
      assert.equal(ghOpen.recordedMergeCommands.length, 1);
    } finally {
      openFixture.cleanup();
    }

    // 3. Seeded pending_unreconciled -> DEQUEUED (custom & default reason) and CLOSED -> aborts intent
    for (const outcomeCase of [
      {
        label: "DEQUEUED with custom reason",
        status: {
          state: "DEQUEUED" as const,
          dequeueReason: "Merge queue CI check failed",
        },
        expectedStatus: "dequeued",
        expectedReason: /Merge queue CI check failed/,
      },
      {
        label: "DEQUEUED with default reason",
        status: { state: "DEQUEUED" as const },
        expectedStatus: "dequeued",
        expectedReason: /dequeued from Merge Queue/,
      },
      {
        label: "CLOSED unmerged",
        status: { state: "CLOSED" as const },
        expectedStatus: "closed_unmerged",
        expectedReason: /closed without merging/,
      },
    ]) {
      const f = createPassingMergeGateFixture();
      const g = createFakeGh();
      try {
        const pr = seedFakePassingPr(g, f, outcomeCase.label);
        await assert.rejects(
          () =>
            f.controlPlane.lease(1, "coord-primary").executeExternalWrite({
              precondition: {
                kind: "merge_pr",
                ticketId: f.ticketId,
                prNumber: pr.number,
                matchHeadCommit: f.headSha,
                baseBranch: "main",
                expectedBaseSha: f.baseSha,
              },
              executeRemote() {
                throw new Error("SEED_PENDING");
              },
            }),
          /SEED_PENDING/,
        );
        const res = await landVerifiedPullRequest(
          buildLandInput(
            f,
            pr.number,
            g.asRemote({
              statusSequence: [
                {
                  prNumber: pr.number,
                  baseBranch: "main",
                  headSha: f.headSha,
                  ...outcomeCase.status,
                },
              ],
            }),
          ),
        );
        assert.equal(res.status, outcomeCase.expectedStatus, outcomeCase.label);
        if ("reason" in res) {
          assert.match(res.reason, outcomeCase.expectedReason, outcomeCase.label);
        }
        assert.equal(res.unlockDownstream, false, outcomeCase.label);
        assert.equal(f.controlPlane.inspect.intents().intents[0]?.status, "aborted");
        assert.equal(g.recordedMergeCommands.length, 0);
      } finally {
        f.cleanup();
      }
    }

    // 4. pending_unreconciled rejects base_branch_mismatch, head_sha_mismatch (keeps pending!), and invalid mergeCommitSha
    const edgeFixture = createPassingMergeGateFixture();
    const ghEdge = createFakeGh();
    try {
      const pr = seedFakePassingPr(ghEdge, edgeFixture, "Ticket #6 edge");
      await assert.rejects(
        () =>
          edgeFixture.controlPlane.lease(1, "coord-primary").executeExternalWrite({
            precondition: {
              kind: "merge_pr",
              ticketId: edgeFixture.ticketId,
              prNumber: pr.number,
              matchHeadCommit: edgeFixture.headSha,
              baseBranch: "main",
              expectedBaseSha: edgeFixture.baseSha,
            },
            executeRemote() {
              throw new Error("SEED_EDGE_PENDING");
            },
          }),
        /SEED_EDGE_PENDING/,
      );

      const baseMismatch = await landVerifiedPullRequest(
        buildLandInput(
          edgeFixture,
          pr.number,
          ghEdge.asRemote({
            statusSequence: [
              {
                prNumber: pr.number,
                state: "MERGED",
                baseBranch: "develop",
                headSha: edgeFixture.headSha,
                mergeCommitSha: validLandedSha,
              },
            ],
          }),
        ),
      );
      assert.equal(baseMismatch.status, "base_branch_mismatch");
      assert.equal(edgeFixture.controlPlane.inspect.intents().intents[0]?.status, "pending");

      const wrongHeadSha = "f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0";
      const headMismatch = await landVerifiedPullRequest(
        buildLandInput(
          edgeFixture,
          pr.number,
          ghEdge.asRemote({
            statusSequence: [
              {
                prNumber: pr.number,
                state: "MERGED",
                baseBranch: "main",
                headSha: wrongHeadSha,
                mergeCommitSha: validLandedSha,
              },
            ],
          }),
        ),
      );
      assert.equal(headMismatch.status, "head_sha_mismatch");
      if (headMismatch.status === "head_sha_mismatch") {
        assert.ok(headMismatch.reason.includes(wrongHeadSha));
        assert.ok(headMismatch.reason.includes(edgeFixture.headSha));
      }
      assert.equal(edgeFixture.controlPlane.inspect.intents().intents[0]?.status, "pending");

      for (const badSha of ["not-a-git-sha", "12345", "zzzzzzz", "merged-42-abc1234"]) {
        const badShaRes = await landVerifiedPullRequest(
          buildLandInput(
            edgeFixture,
            pr.number,
            ghEdge.asRemote({
              statusSequence: [
                {
                  prNumber: pr.number,
                  state: "MERGED",
                  baseBranch: "main",
                  headSha: edgeFixture.headSha,
                  mergeCommitSha: badSha,
                },
              ],
            }),
          ),
        );
        assert.equal(badShaRes.status, "missing_landed_sha");
        assert.equal(edgeFixture.controlPlane.inspect.intents().intents[0]?.status, "pending");
      }

      // Finally matching MERGED reconciles the pending intent
      const finallyMerged = await landVerifiedPullRequest(
        buildLandInput(
          edgeFixture,
          pr.number,
          ghEdge.asRemote({
            statusSequence: [
              {
                prNumber: pr.number,
                state: "MERGED",
                baseBranch: "main",
                headSha: edgeFixture.headSha,
                mergeCommitSha: validLandedSha,
              },
            ],
          }),
        ),
      );
      assert.equal(finallyMerged.status, "merged");
      if (finallyMerged.status === "merged") {
        assert.equal(finallyMerged.intentOutcome, "reconciled");
        assert.equal(finallyMerged.landedSha, validLandedSha);
      }
      assert.equal(edgeFixture.controlPlane.inspect.intents().intents[0]?.status, "reconciled");
    } finally {
      edgeFixture.cleanup();
    }
  });

  it("probes getMergeStatus when mergePullRequest returns { ok: false, error } and settles or preserves pending intent accurately", async () => {
    const validLandedSha = "abcdef1234567890abcdef1234567890abcdef12";

    // 1. Branch protection rejects squash (PR remains OPEN) -> aborts pending intent so retry succeeds
    const squashFixture = createPassingMergeGateFixture();
    const ghSquash = createFakeGh();
    try {
      ghSquash.setBranchProtection("main", {
        requiredApprovals: 0,
        allowSquashMerge: false,
        requireMergeQueue: false,
        requiredChecks: [],
      });
      const pr = seedFakePassingPr(ghSquash, squashFixture, "Ticket #6 fail");
      const failed = await landVerifiedPullRequest(
        buildLandInput(squashFixture, pr.number, ghSquash.remote),
      );
      assert.equal(failed.status, "merge_failed");
      assert.equal(failed.unlockDownstream, false);
      assert.equal(failed.safeToCleanup, false);
      assert.equal(squashFixture.controlPlane.inspect.intents().intents[0]?.status, "aborted");

      ghSquash.setBranchProtection("main", {
        requiredApprovals: 0,
        allowSquashMerge: true,
        requireMergeQueue: false,
        requiredChecks: [],
      });
      const retried = await landVerifiedPullRequest(
        buildLandInput(squashFixture, pr.number, ghSquash.remote),
      );
      assert.equal(retried.status, "merged");
    } finally {
      squashFixture.cleanup();
    }

    // 2. mergePullRequest returns { ok: false } after remote actually MERGED matching SHA -> settles & returns merged!
    const mergedAfterErrFixture = createPassingMergeGateFixture();
    try {
      const remoteMergedAfterErr: MergeGateRemotePort = {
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
      const recovered = await landVerifiedPullRequest(
        buildLandInput(mergedAfterErrFixture, 42, remoteMergedAfterErr),
      );
      assert.equal(recovered.status, "merged");
      if (recovered.status === "merged") {
        assert.equal(recovered.intentOutcome, "reconciled");
        assert.equal(recovered.landedSha, validLandedSha);
        assert.equal(recovered.unlockDownstream, true);
      }
      assert.equal(
        mergedAfterErrFixture.controlPlane.inspect.intents().intents[0]?.status,
        "reconciled",
      );
    } finally {
      mergedAfterErrFixture.cleanup();
    }

    // 3. mergePullRequest returns { ok: false } and remote MERGED a DIFFERENT headSha -> aborts intent & returns merge_failed
    const diffHeadFixture = createPassingMergeGateFixture();
    try {
      const remoteDiffHead: MergeGateRemotePort = {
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
      const diffHeadRes = await landVerifiedPullRequest(
        buildLandInput(diffHeadFixture, 42, remoteDiffHead),
      );
      assert.equal(diffHeadRes.status, "merge_failed");
      assert.equal(diffHeadFixture.controlPlane.inspect.intents().intents[0]?.status, "aborted");
    } finally {
      diffHeadFixture.cleanup();
    }

    // 4. Ambiguous getMergeStatus after merge error (throws, undefined, QUEUED, invalid SHA) -> leaves intent "pending"
    const ambiguousCases: ReadonlyArray<{
      readonly label: string;
      readonly getMergeStatus: MergeGateRemotePort["getMergeStatus"];
    }> = [
      {
        label: "getMergeStatus throws network error",
        getMergeStatus: () => {
          throw new Error("ECONNRESET");
        },
      },
      { label: "getMergeStatus returns undefined", getMergeStatus: () => undefined },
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
        const ambRemote: MergeGateRemotePort = {
          getPullRequest: () => ambFixture.baseInput.pr,
          mergePullRequest: () => ({ ok: false, error: "ambiguous 504 timeout" }),
          getMergeStatus: testCase.getMergeStatus,
        };
        const failed = await landVerifiedPullRequest(buildLandInput(ambFixture, 42, ambRemote));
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
  });

  it("handles Merge Queue QUEUED -> merged transition, polling bounds, sleep backoff, and parallel/SHA intent isolation", async () => {
    const fixture = createPassingMergeGateFixture();
    const gh = createFakeGh();
    try {
      gh.setBranchProtection("main", {
        requiredApprovals: 0,
        allowSquashMerge: true,
        requireMergeQueue: true,
        requiredChecks: ["ci/test"],
      });
      const pr = seedFakePassingPr(gh, fixture, "Ticket #6 queued");

      // 1. Initial landVerifiedPullRequest submits QUEUED, polls maxPolls=2 with sleep, keeps intent pending
      const sleeps: number[] = [];
      const queuedRes = await landVerifiedPullRequest(
        buildLandInput(fixture, pr.number, gh.remote, {
          maxPolls: 2,
          pollIntervalMs: 1,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }),
      );
      assert.equal(queuedRes.status, "queued");
      assert.equal(queuedRes.unlockDownstream, false);
      assert.equal(queuedRes.safeToCleanup, false);
      if (queuedRes.status === "queued") {
        assert.equal(queuedRes.polls, 2);
      }
      assert.deepEqual(sleeps, [1]);
      assert.equal(fixture.controlPlane.inspect.intents().intents[0]?.status, "pending");

      // 2. Omitted or 0 pollIntervalMs never calls sleep; omitted sleep with pollIntervalMs > 0 uses real timer
      const zeroSleeps: number[] = [];
      const noSleepRes = await landVerifiedPullRequest(
        buildLandInput(fixture, pr.number, gh.remote, {
          maxPolls: 2,
          sleep: async (ms) => {
            zeroSleeps.push(ms);
          },
        }),
      );
      assert.equal(noSleepRes.status, "queued");
      assert.deepEqual<number[]>(zeroSleeps, []);

      const realSleepStart = Date.now();
      const realSleepRes = await landVerifiedPullRequest(
        buildLandInput(fixture, pr.number, gh.remote, {
          maxPolls: 2,
          pollIntervalMs: 15,
        }),
      );
      assert.equal(realSleepRes.status, "queued");
      assert.ok(Date.now() - realSleepStart >= 10);

      // 3. Invalid maxPolls / pollIntervalMs throws RangeError before any remote call
      await assert.rejects(
        () =>
          landVerifiedPullRequest(
            buildLandInput(fixture, pr.number, gh.remote, { maxPolls: Number.NaN }),
          ),
        RangeError,
      );
      await assert.rejects(
        () =>
          landVerifiedPullRequest(
            buildLandInput(fixture, pr.number, gh.remote, { maxPolls: 1, pollIntervalMs: -5 }),
          ),
        RangeError,
      );

      // 4. Unrelated parallel intents (other PR merge_pr, create_pr, and stale headSha on same PR) remain strictly pending
      const staleHeadPre = {
        kind: "merge_pr" as const,
        ticketId: fixture.ticketId,
        prNumber: pr.number,
        matchHeadCommit: "0000000111111122222223333333444444455555",
        baseBranch: "main",
        expectedBaseSha: fixture.baseSha,
      };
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
      for (const pre of [staleHeadPre, unrelatedMergePre, unrelatedCreatePrPre]) {
        await assert.rejects(
          () =>
            fixture.controlPlane.lease(1, "coord-primary").executeExternalWrite({
              precondition: pre,
              executeRemote() {
                throw new Error("SEED_PARALLEL_PENDING");
              },
            }),
          /SEED_PARALLEL_PENDING/,
        );
      }

      // 5. Merge Queue completes PR #1 -> landVerifiedPullRequest reconciles ONLY matching PR+SHA intent
      const landedSha = "fffffff111111122222223333333444444455555";
      gh.completeMergeQueue(pr.number, landedSha);
      const merged = await landVerifiedPullRequest(
        buildLandInput(fixture, pr.number, gh.remote),
      );
      assert.equal(merged.status, "merged");
      if (merged.status === "merged") {
        assert.equal(merged.intentOutcome, "reconciled");
        assert.equal(merged.landedSha, landedSha);
        assert.equal(merged.unlockDownstream, true);
        assert.equal(merged.safeToCleanup, true);
      }
      assert.equal(gh.recordedMergeCommands.length, 1);

      const statusByKey = new Map(
        fixture.controlPlane.inspect.intents().intents.map((entry) => [
          entry.idempotencyKey,
          entry.status,
        ]),
      );
      assert.equal(statusByKey.get(queuedRes.idempotencyKey), "reconciled");
      assert.equal(
        statusByKey.get(buildIdempotencyKey(fixture.runId, staleHeadPre)),
        "pending",
      );
      assert.equal(
        statusByKey.get(buildIdempotencyKey(fixture.runId, unrelatedMergePre)),
        "pending",
      );
      assert.equal(
        statusByKey.get(buildIdempotencyKey(fixture.runId, unrelatedCreatePrPre)),
        "pending",
      );
    } finally {
      fixture.cleanup();
    }
  });
});

describe("Integrated post-merge cleanup inside landVerifiedPullRequest & external artifact preservation", () => {
  it("skips cleanup while PR is QUEUED and retries transient branch/worktree delete failures independently when MERGED", async () => {
    const queuedFixture = createPassingMergeGateFixture();
    const ghQueued = createFakeGh();
    try {
      ghQueued.setBranchProtection("main", {
        requiredApprovals: 0,
        allowSquashMerge: true,
        requireMergeQueue: true,
        requiredChecks: ["ci/test"],
      });
      const pr = seedFakePassingPr(ghQueued, queuedFixture, "Ticket #6 cleanup skipped");
      const calls: string[] = [];
      const executor: PostMergeCleanupExecutor = {
        deleteRemoteBranch(branch) {
          calls.push(`branch:${branch}`);
          return { ok: true };
        },
        removeWorktree(path) {
          calls.push(`worktree:${path}`);
          return { ok: true };
        },
      };
      const queuedResult = await landVerifiedPullRequest(
        buildLandInput(queuedFixture, pr.number, ghQueued.remote, {
          maxPolls: 1,
          cleanup: {
            branchName: "ticket/6-queued",
            worktreePath: "/tmp/wt-ticket-6",
            registeredWorktrees: [{ runId: queuedFixture.runId, worktreePath: "/tmp/wt-ticket-6" }],
            executor,
          },
        }),
      );
      assert.equal(queuedResult.status, "queued");
      assert.equal(queuedResult.safeToCleanup, false);
      assert.equal(calls.length, 0);
    } finally {
      queuedFixture.cleanup();
    }

    // Retryable branch and worktree cleanup on MERGED (using real clean git worktrees)
    const retryRepo = createTempGitRepo();
    const retryWtRoot = mkdtempSync(join(tmpdir(), "linear-mode-retry-wt-"));
    const retryWtPath = join(retryWtRoot, "wt-retry");
    retryRepo.createWorktree(retryWtPath, "ticket/6-retry");
    const retryFixture = createPassingMergeGateFixture();
    const ghRetry = createFakeGh();
    try {
      const pr = seedFakePassingPr(ghRetry, retryFixture, "Ticket #6 retry cleanup");
      writeFileSync(
        join(retryFixture.controlPlane.inspect.paths.evidenceDir, "ver-1.log"),
        "PASS\n",
        "utf8",
      );
      await assert.rejects(
        () =>
          landVerifiedPullRequest(
            buildLandInput(retryFixture, pr.number, ghRetry.remote, {
              cleanup: {
                branchName: "ticket/6",
                worktreePath: retryWtPath,
                registeredWorktrees: [{ runId: retryFixture.runId, worktreePath: retryWtPath }],
                maxAttempts: 0,
                executor: {
                  deleteRemoteBranch: () => ({ ok: true }),
                  removeWorktree: () => ({ ok: true }),
                },
              },
            }),
          ),
        RangeError,
      );
      let branchTries = 0;
      let worktreeTries = 0;
      const retried = await landVerifiedPullRequest(
        buildLandInput(retryFixture, pr.number, ghRetry.remote, {
          cleanup: {
            branchName: "ticket/6",
            worktreePath: retryWtPath,
            registeredWorktrees: [{ runId: retryFixture.runId, worktreePath: retryWtPath }],
            maxAttempts: 3,
            executor: {
              deleteRemoteBranch() {
                branchTries += 1;
                return branchTries < 2
                  ? { ok: false, error: "503 GitHub transient timeout" }
                  : { ok: true };
              },
              removeWorktree() {
                worktreeTries += 1;
                return worktreeTries < 3
                  ? { ok: false, error: "EBUSY transient lock on worktree" }
                  : { ok: true };
              },
            },
          },
        }),
      );
      assert.equal(retried.status, "merged");
      if (retried.status === "merged") {
        assert.equal(retried.cleanup?.ok, true);
        assert.equal(retried.cleanup?.code, "cleaned");
        assert.equal(retried.cleanup?.retryable, false);
        assert.equal(retried.cleanup?.branchDeleted, true);
        assert.equal(retried.cleanup?.branchAttempts, 2);
        assert.equal(retried.cleanup?.worktreeRemoved, true);
        assert.equal(retried.cleanup?.worktreeAttempts, 3);
        assert.deepEqual(retried.cleanup?.errors, []);
      }
    } finally {
      retryFixture.cleanup();
      retryRepo.cleanup();
      rmSync(retryWtRoot, { recursive: true, force: true });
    }

    // Independent step failure (branch fails, worktree succeeds) & exhausted retries keep verified merge intact
    const failRepo = createTempGitRepo();
    const failWtRoot = mkdtempSync(join(tmpdir(), "linear-mode-fail-wt-"));
    const failWtPath = join(failWtRoot, "wt-fail");
    failRepo.createWorktree(failWtPath, "ticket/6-fail");
    const failFixture = createPassingMergeGateFixture();
    const ghFail = createFakeGh();
    try {
      const pr = seedFakePassingPr(ghFail, failFixture, "Ticket #6 fail cleanup");
      writeFileSync(
        join(failFixture.controlPlane.inspect.paths.evidenceDir, "ver-1.log"),
        "PASS\n",
        "utf8",
      );
      const landed = await landVerifiedPullRequest(
        buildLandInput(failFixture, pr.number, ghFail.remote, {
          cleanup: {
            branchName: "ticket/6",
            worktreePath: failWtPath,
            registeredWorktrees: [{ runId: failFixture.runId, worktreePath: failWtPath }],
            maxAttempts: 2,
            executor: {
              deleteRemoteBranch: () => ({ ok: false, error: "502 bad gateway" }),
              removeWorktree: () => ({ ok: false, error: "permission denied" }),
            },
          },
        }),
      );
      assert.equal(landed.status, "merged");
      assert.equal(landed.unlockDownstream, true);
      if (landed.status === "merged") {
        assert.equal(landed.cleanup?.ok, false);
        assert.equal(landed.cleanup?.code, "cleanup_failed");
        assert.equal(landed.cleanup?.retryable, true);
        assert.equal(landed.cleanup?.branchDeleted, false);
        assert.equal(landed.cleanup?.branchAttempts, 2);
        assert.equal(landed.cleanup?.worktreeRemoved, false);
        assert.equal(landed.cleanup?.worktreeAttempts, 2);
        assert.equal(landed.cleanup?.errors.length, 2);
      }
    } finally {
      failFixture.cleanup();
      failRepo.cleanup();
      rmSync(failWtRoot, { recursive: true, force: true });
    }

    // Mid-reconcile Coordinator takeover (epoch bump during getMergeStatus on queued merge) rejects cleanly instead of throwing StaleLeaseEpochError
    const takeoverFixture = createPassingMergeGateFixture();
    const ghTakeover = createFakeGh();
    try {
      ghTakeover.setBranchProtection("main", {
        requiredApprovals: 0,
        allowSquashMerge: true,
        requireMergeQueue: true,
        requiredChecks: ["ci/test"],
      });
      const pr = seedFakePassingPr(ghTakeover, takeoverFixture, "Ticket #6 mid-reconcile takeover");
      let bumped = false;
      const midTakeoverRemote: MergeGateRemotePort = {
        ...ghTakeover.remote,
        async getMergeStatus(prNumber) {
          if (!bumped) {
            bumped = true;
            takeoverFixture.controlPlane.lifecycle.bumpLeaseEpoch({
              expectedCurrentEpoch: 1,
              nextHolderId: "coord-secondary",
              tier: "secondary",
            });
          }
          return {
            prNumber,
            state: "MERGED",
            baseBranch: "main",
            headSha: takeoverFixture.headSha,
            mergeCommitSha: "f".repeat(40),
          };
        },
      };
      const takeoverRes = await landVerifiedPullRequest(
        buildLandInput(takeoverFixture, pr.number, midTakeoverRemote),
      );
      assert.equal(takeoverRes.status, "rejected");
      if (takeoverRes.status === "rejected") {
        assert.equal(takeoverRes.code, "stale_lease_epoch");
      }
    } finally {
      takeoverFixture.cleanup();
    }
  });

  it("protects unregistered, dirty (via real T3 gitStatusPorcelainZ), and state-containing worktrees while preserving Run Ledger and T5 evidence", async () => {
    const repo = createTempGitRepo();
    const worktreesRoot = mkdtempSync(join(tmpdir(), "linear-mode-wt-cleanup-"));
    const cleanWt = join(worktreesRoot, "wt-clean-run");
    const dirtyWt = join(worktreesRoot, "wt-dirty-human");
    const unregisteredWt = join(worktreesRoot, "wt-other-workspace");
    repo.createWorktree(cleanWt, "ticket/6-clean");
    repo.createWorktree(dirtyWt, "ticket/6-dirty");
    repo.createWorktree(unregisteredWt, "human/unregistered");
    const humanNotePath = join(dirtyWt, "HUMAN_WIP.md");
    writeFileSync(humanNotePath, "Do not delete my uncommitted work!\n", "utf8");

    const gh = createFakeGh();
    const fixture = createPassingMergeGateFixture();
    try {
      const fixturePaths = fixture.controlPlane.inspect.paths;
      const evidenceFile = join(fixturePaths.evidenceDir, "ver-1.log");
      writeFileSync(evidenceFile, "PASS: 78 tests passed on clean checkout\n", "utf8");

      const registeredWorktrees = [
        { runId: fixture.runId, worktreePath: cleanWt },
        { runId: fixture.runId, worktreePath: dirtyWt },
        { runId: "different-run-id", worktreePath: unregisteredWt },
      ];
      const deletedBranches: string[] = [];
      // Omit inspectWorktreeDirty so landVerifiedPullRequest executes real T3 gitStatusPorcelainZ!
      const realGitExecutor: PostMergeCleanupExecutor = {
        deleteRemoteBranch(branch) {
          deletedBranches.push(branch);
          return { ok: true };
        },
        removeWorktree(worktreePath) {
          repo.removeWorktree(worktreePath);
          return { ok: true };
        },
      };

      // 1. Unregistered worktree is NEVER deleted
      const prUnreg = seedFakePassingPr(gh, fixture, "Ticket #6 unreg");
      const unregRes = await landVerifiedPullRequest(
        buildLandInput(fixture, prUnreg.number, gh.remote, {
          cleanup: {
            branchName: "human/unregistered",
            worktreePath: unregisteredWt,
            registeredWorktrees,
            executor: realGitExecutor,
          },
        }),
      );
      assert.equal(unregRes.status, "merged");
      if (unregRes.status === "merged") {
        assert.equal(unregRes.cleanup?.ok, true);
        assert.equal(unregRes.cleanup?.code, "worktree_protected");
        assert.equal(unregRes.cleanup?.worktreeStatus, "skipped_unregistered");
        assert.equal(unregRes.cleanup?.worktreeRemoved, false);
      }
      assert.equal(existsSync(unregisteredWt), true);

      // 2. Registered dirty worktree is NEVER deleted (detected by real T3 gitStatusPorcelainZ)
      const prDirty = seedFakePassingPr(gh, fixture, "Ticket #6 dirty");
      const dirtyRes = await landVerifiedPullRequest(
        buildLandInput(fixture, prDirty.number, gh.remote, {
          candidate: {
            ...fixture.baseInput.candidate,
            expectedBaseRefOid: gh.getBaseSha("main") ?? fixture.baseSha,
          },
          cleanup: {
            branchName: "ticket/6-dirty",
            worktreePath: dirtyWt,
            registeredWorktrees,
            executor: realGitExecutor,
          },
        }),
      );
      assert.equal(dirtyRes.status, "merged");
      if (dirtyRes.status === "merged") {
        assert.equal(dirtyRes.cleanup?.ok, true);
        assert.equal(dirtyRes.cleanup?.code, "worktree_protected");
        assert.equal(dirtyRes.cleanup?.worktreeStatus, "skipped_dirty");
        assert.equal(dirtyRes.cleanup?.worktreeRemoved, false);
        assert.ok(dirtyRes.cleanup?.dirtyEntries.some((entry) => entry.includes("HUMAN_WIP.md")));
      }
      assert.equal(existsSync(humanNotePath), true);
      assert.equal(readFileSync(humanNotePath, "utf8"), "Do not delete my uncommitted work!\n");

      // 3. Registered CLEAN worktree IS deleted, and external Run Ledger + T5 evidence remain intact
      const prClean = seedFakePassingPr(gh, fixture, "Ticket #6 clean");
      const cleanRes = await landVerifiedPullRequest(
        buildLandInput(fixture, prClean.number, gh.remote, {
          candidate: {
            ...fixture.baseInput.candidate,
            expectedBaseRefOid: gh.getBaseSha("main") ?? fixture.baseSha,
          },
          cleanup: {
            branchName: "ticket/6-clean",
            worktreePath: cleanWt,
            registeredWorktrees,
            executor: realGitExecutor,
          },
        }),
      );
      assert.equal(cleanRes.status, "merged");
      if (cleanRes.status === "merged") {
        assert.equal(cleanRes.cleanup?.ok, true);
        assert.equal(cleanRes.cleanup?.code, "cleaned");
        assert.equal(cleanRes.cleanup?.branchDeleted, true);
        assert.equal(cleanRes.cleanup?.worktreeStatus, "removed");
        assert.equal(cleanRes.cleanup?.worktreeRemoved, true);
        assert.equal(cleanRes.cleanup?.ledgerIntact, true);
        assert.equal(cleanRes.cleanup?.evidenceIntact, true);
      }
      assert.equal(existsSync(cleanWt), false);
      assert.ok(deletedBranches.includes("ticket/6-clean"));

      const releaseAfterCleanup = verifyMergeGateRelease(fixture.controlPlane, {
        runId: fixture.runId,
        ticketId: fixture.ticketId,
        round: fixture.round,
        headSha: fixture.headSha,
      });
      assert.equal(releaseAfterCleanup.ok, true);
      const summariesAfterCleanup = queryRedactedRetroLedgerSummaries(fixture.controlPlane);
      assert.equal(summariesAfterCleanup.length, 1);
      assert.equal(
        readFileSync(evidenceFile, "utf8"),
        "PASS: 78 tests passed on clean checkout\n",
      );

      // 4. Missing T5 evidence artifact is detected cleanly (artifacts_missing)
      rmSync(evidenceFile);
      const prMissingEv = seedFakePassingPr(gh, fixture, "Ticket #6 missing evidence");
      const missingEvRes = await landVerifiedPullRequest(
        buildLandInput(fixture, prMissingEv.number, gh.remote, {
          candidate: {
            ...fixture.baseInput.candidate,
            expectedBaseRefOid: gh.getBaseSha("main") ?? fixture.baseSha,
          },
          cleanup: { executor: realGitExecutor },
        }),
      );
      assert.equal(missingEvRes.status, "merged");
      if (missingEvRes.status === "merged") {
        assert.equal(missingEvRes.cleanup?.ok, false);
        assert.equal(missingEvRes.cleanup?.code, "artifacts_missing");
        assert.equal(missingEvRes.cleanup?.retryable, false);
        assert.equal(missingEvRes.cleanup?.evidenceIntact, false);
      }
    } finally {
      fixture.cleanup();
    }

    // 5. Safety check: stateRoot located inside target worktreePath is skipped with skipped_contains_state
    const protectedParent = mkdtempSync(join(tmpdir(), "linear-mode-protected-wt-"));
    const stateInsideWt = join(protectedParent, ".state");
    const cpInside = openRunControlPlane({
      runId: "run-inside-wt",
      stateRoot: stateInsideWt,
      now: () => "2026-12-04T14:00:00Z",
    });
    try {
      ensureRunStateDirs(cpInside.inspect.paths);
      cpInside.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
      const insideHead = "5".repeat(40);
      const insideBase = "6".repeat(40);
      const insideSeats: readonly RequiredSeatSpec[] = [
        { seatId: "rev-1", role: "Reviewer", cli: "codex", model: "gpt-5.4" },
        { seatId: "ver-1", role: "Verifier", cli: "codex", model: "gpt-5.4" },
      ];
      startOrResumeReviewRound({
        controlPlane: cpInside,
        expectedEpoch: 1,
        runId: "run-inside-wt",
        ticketId: "t-inside",
        headSha: insideHead,
        requiredSeats: insideSeats,
        policyVersion: "v1",
      });
      const evPath = join(cpInside.inspect.paths.evidenceDir, "ver-inside.log");
      writeFileSync(evPath, "PASS\n", "utf8");
      recordRoundVerdictsAndFinalize({
        controlPlane: cpInside,
        expectedEpoch: 1,
        ticketId: "t-inside",
        round: 1,
        verdicts: [
          {
            runId: "run-inside-wt",
            ticketId: "t-inside",
            round: 1,
            headSha: insideHead,
            seatId: "rev-1",
            role: "Reviewer",
            verdict: "PASS",
            summary: "ok",
            defects: [],
          },
          {
            runId: "run-inside-wt",
            ticketId: "t-inside",
            round: 1,
            headSha: insideHead,
            seatId: "ver-1",
            role: "Verifier",
            verdict: "PASS",
            summary: "ok",
            defects: [],
            evidence: {
              checkoutSha: insideHead,
              cleanCheckout: true,
              commands: [{ command: "node --test", exitCode: 0, artifactRefs: [evPath] }],
            },
          },
        ],
      });
      const ghInside = createFakeGh();
      const prInside = ghInside.createPr({
        title: "Inside state",
        body: "body",
        headBranch: "ticket/inside",
        headSha: insideHead,
        baseBranch: "main",
        baseSha: insideBase,
      });
      ghInside.setCheckRuns(prInside.number, [
        { name: "ci/test", conclusion: "success", trustedSource: true },
      ]);
      const insideRes = await landVerifiedPullRequest({
        controlPlane: cpInside,
        expectedEpoch: 1,
        prNumber: prInside.number,
        candidate: {
          runId: "run-inside-wt",
          ticketId: "t-inside",
          round: 1,
          expectedHeadSha: insideHead,
          expectedBaseBranch: "main",
          expectedBaseRefOid: insideBase,
        },
        ci: { mode: "required_checks", requiredChecks: ["ci/test"] },
        redLine: { policy: DEFAULT_RED_LINE_POLICY, changeset: [] },
        remote: ghInside.remote,
        cleanup: {
          worktreePath: protectedParent,
          registeredWorktrees: [{ runId: "run-inside-wt", worktreePath: protectedParent }],
          executor: {
            deleteRemoteBranch: () => ({ ok: true }),
            removeWorktree: () => {
              throw new Error("must not remove worktree containing state");
            },
          },
        },
      });
      assert.equal(insideRes.status, "merged");
      if (insideRes.status === "merged") {
        assert.equal(insideRes.cleanup?.ok, true);
        assert.equal(insideRes.cleanup?.code, "worktree_protected");
        assert.equal(insideRes.cleanup?.worktreeStatus, "skipped_contains_state");
        assert.equal(insideRes.cleanup?.worktreeRemoved, false);
        assert.equal(insideRes.cleanup?.worktreeAttempts, 0);
      }
      assert.equal(existsSync(stateInsideWt), true);
    } finally {
      repo.cleanup();
      rmSync(worktreesRoot, { recursive: true, force: true });
      rmSync(protectedParent, { recursive: true, force: true });
    }
  });
});

describe("Merge Gate CLI payload boundary validation (parseMergeGateCliPayload)", () => {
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
          requiredApprovals: 1,
          allowSquashMerge: true,
          hasDedicatedApprovalBot: true,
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

    assert.equal(parseMergeGateCliPayload(validBase).ok, true);
    assert.equal(
      parseMergeGateCliPayload({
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
      }).ok,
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
        "missing pr.branchProtection.requiredApprovals",
        {
          ...validBase,
          pr: { ...validBase.pr, branchProtection: { allowSquashMerge: true } },
        },
      ],
      [
        "negative pr.branchProtection.requiredApprovals",
        {
          ...validBase,
          pr: {
            ...validBase.pr,
            branchProtection: { requiredApprovals: -1, allowSquashMerge: true },
          },
        },
      ],
      [
        "non-boolean pr.branchProtection.allowSquashMerge",
        {
          ...validBase,
          pr: {
            ...validBase.pr,
            branchProtection: { requiredApprovals: 0, allowSquashMerge: "yes" },
          },
        },
      ],
      [
        "non-boolean pr.branchProtection.hasDedicatedApprovalBot",
        {
          ...validBase,
          pr: {
            ...validBase.pr,
            branchProtection: {
              requiredApprovals: 0,
              allowSquashMerge: true,
              hasDedicatedApprovalBot: "yes",
            },
          },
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
        "non-object redLine",
        { ...validBase, redLine: null },
      ],
      [
        "non-array absoluteHumanRules",
        { ...validBase, redLine: { ...validBase.redLine, absoluteHumanRules: "bad" } },
      ],
      [
        "non-object absoluteHumanRules item",
        { ...validBase, redLine: { ...validBase.redLine, absoluteHumanRules: [null] } },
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
        "absoluteHumanRules empty contentPattern object",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            absoluteHumanRules: [{ id: "r1", description: "d", contentPattern: {} }],
          },
        },
      ],
      [
        "absoluteHumanRules blank string contentPattern",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            absoluteHumanRules: [{ id: "r1", description: "d", contentPattern: "   " }],
          },
        },
      ],
      [
        "absoluteHumanRules invalid regex string contentPattern",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            absoluteHumanRules: [{ id: "r1", description: "d", contentPattern: "[unclosed" }],
          },
        },
      ],
      [
        "absoluteHumanRules non-string flags contentPattern",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            absoluteHumanRules: [
              { id: "r1", description: "d", contentPattern: { source: "abc", flags: 123 } },
            ],
          },
        },
      ],
      [
        "absoluteHumanRules invalid regex flags contentPattern",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            absoluteHumanRules: [
              { id: "r1", description: "d", contentPattern: { source: "abc", flags: "z" } },
            ],
          },
        },
      ],
      [
        "absoluteHumanRules empty source object contentPattern",
        {
          ...validBase,
          redLine: {
            ...validBase.redLine,
            absoluteHumanRules: [
              { id: "r1", description: "d", contentPattern: { source: "" } },
            ],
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
      parseMergeGateCliPayload({
        ...validBase,
        trustedCheckSources: ["github-actions", "buildkite"],
      }).ok,
      true,
    );

    // JSON-parsed payloads supply string or { source, flags? } contentPattern and compile to stateless RegExp via parseMergeGateCliPayload
    const jsonPayloadRaw: unknown = JSON.parse(
      JSON.stringify({
        ...validBase,
        redLine: {
          ...validBase.redLine,
          absoluteHumanRules: [
            {
              id: "string-pattern",
              description: "String regex pattern from JSON",
              contentPattern: "SECRET_[A-Z]+",
            },
            {
              id: "object-pattern",
              description: "Source+flags regex pattern from JSON (g stripped, i preserved)",
              contentPattern: { source: "billing_key", flags: "gi" },
            },
            {
              id: "sticky-object-pattern",
              description: "Sticky flag normalized to stateless RegExp",
              contentPattern: { source: "sticky_secret", flags: "y" },
            },
          ],
        },
      }),
    );
    const parsedJson = parseMergeGateCliPayload(jsonPayloadRaw);
    assert.equal(parsedJson.ok, true);
    if (parsedJson.ok) {
      const rules = parsedJson.value.redLine.absoluteHumanRules ?? [];
      assert.equal(rules.length, 3);
      assert.ok(rules[0]?.contentPattern instanceof RegExp);
      assert.ok(rules[1]?.contentPattern instanceof RegExp);
      assert.ok(rules[2]?.contentPattern instanceof RegExp);
      assert.equal(rules[1]?.contentPattern?.ignoreCase, true);
      assert.equal(rules[1]?.contentPattern?.global, false);
      assert.equal(rules[2]?.contentPattern?.sticky, false);
      assert.equal(rules[0]?.contentPattern?.test("SECRET_TOKEN"), true);
      assert.equal(rules[1]?.contentPattern?.test("BILLING_KEY=1"), true);
      assert.equal(rules[1]?.contentPattern?.test("billing_key=2"), true);
      assert.equal(rules[2]?.contentPattern?.test("prefix sticky_secret"), true);

      // End-to-end parsed rules with flags "g" and "y" fed into evaluateMergeGate across multi-file + mid-string diffs
      const parsedStateful = parseMergeGateCliPayload(
        JSON.parse(
          JSON.stringify({
            ...validBase,
            redLine: {
              ...validBase.redLine,
              absoluteHumanRules: [
                {
                  id: "cli-global",
                  description: "Global flag from JSON",
                  contentPattern: { source: "SECRET_[0-9]+", flags: "g" },
                },
                {
                  id: "cli-sticky",
                  description: "Sticky flag from JSON",
                  contentPattern: { source: "STICKY_[0-9]+", flags: "y" },
                },
              ],
            },
          }),
        ),
      );
      assert.equal(parsedStateful.ok, true);
      if (parsedStateful.ok) {
        const fixture = createPassingMergeGateFixture();
        try {
          const gateRes = evaluateMergeGate({
            ...fixture.baseInput,
            redLine: {
              ...parsedStateful.value.redLine,
              changeset: [
                { status: "modified", path: "src/a.ts", diffContent: "+x = SECRET_1;" },
                { status: "modified", path: "src/b.ts", diffContent: "+y = SECRET_2;" },
                { status: "modified", path: "src/c.ts", diffContent: "+offset STICKY_3" },
              ],
            },
          });
          assert.equal(gateRes.allowed, false);
          if (!gateRes.allowed) {
            assert.equal(gateRes.code, "red_line_blocked");
            assert.deepEqual(
              gateRes.redLine?.blockingFindings.map((f) => `${f.ruleId}:${f.filePath}`),
              [
                "absolute_rule:cli-global:src/a.ts",
                "absolute_rule:cli-global:src/b.ts",
                "absolute_rule:cli-sticky:src/c.ts",
              ],
            );
          }
        } finally {
          fixture.cleanup();
        }
      }
    }

    for (const [label, candidate] of invalidCases) {
      const parsedErr = parseMergeGateCliPayload(candidate);
      assert.equal(parsedErr.ok, false, `Expected parseMergeGateCliPayload to fail: ${label}`);
    }
  });

  it("enforces bound (headSha, baseRefOid) on post-approval re-verification rounds, blocks superseded Round 1, and routes merge_conflict to Human Queue (#53)", () => {
    const fixture = createPassingMergeGateFixture();
    try {
      const base1 = fixture.baseInput.candidate.expectedBaseRefOid;
      const base2 = "8".repeat(40);
      const head1 = fixture.baseInput.candidate.expectedHeadSha;
      const head2 = "9".repeat(40);

      // merge_conflict explicitly routes to Human Queue
      const conflictGate = evaluateMergeGate({
        ...fixture.baseInput,
        pr: { ...fixture.baseInput.pr, mergeable: false },
      });
      assert.equal(conflictGate.allowed, false);
      if (!conflictGate.allowed) {
        assert.equal(conflictGate.code, "merge_conflict");
        assert.equal(conflictGate.routeToHumanQueue, true);
      }

      // Open Round 2 base_drift_reverify bound to (head2, base2)
      const openedR2 = startOrResumeReviewRound({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        runId: fixture.baseInput.candidate.runId,
        ticketId: fixture.baseInput.candidate.ticketId,
        headSha: head2,
        baseRefOid: base2,
        requiredSeats: [
          { seatId: "rev-1", role: "Reviewer", cli: "claude", model: "claude-opus-4-6" },
          { seatId: "ver-1", role: "Verifier", cli: "codex", model: "gpt-5.4" },
        ],
        policyVersion: "v1",
        mode: "reverify_after_base_drift",
      });
      assert.equal(openedR2.ok, true);

      // Stale Round 1 approval can no longer pass Merge Gate once Round 2 exists
      const staleR1 = evaluateMergeGate(fixture.baseInput);
      assert.equal(staleR1.allowed, false);
      if (!staleR1.allowed) {
        assert.equal(staleR1.code, "ledger_round_superseded");
      }

      const evPath = join(fixture.controlPlane.inspect.paths.evidenceDir, "ver-r2.log");
      writeFileSync(evPath, "PASS\n", "utf8");
      const recR2 = recordRoundVerdictsAndFinalize({
        controlPlane: fixture.controlPlane,
        expectedEpoch: 1,
        ticketId: fixture.baseInput.candidate.ticketId,
        round: 2,
        verdicts: [
          {
            runId: fixture.baseInput.candidate.runId,
            ticketId: fixture.baseInput.candidate.ticketId,
            round: 2,
            headSha: head2,
            seatId: "rev-1",
            role: "Reviewer",
            verdict: "PASS",
            summary: "Approved after rebase",
            defects: [],
          },
          {
            runId: fixture.baseInput.candidate.runId,
            ticketId: fixture.baseInput.candidate.ticketId,
            round: 2,
            headSha: head2,
            seatId: "ver-1",
            role: "Verifier",
            verdict: "PASS",
            summary: "Clean checkout verification on rebased head",
            defects: [],
            evidence: {
              checkoutSha: head2,
              cleanCheckout: true,
              commands: [{ command: "node --test", exitCode: 0, artifactRefs: [evPath] }],
            },
          },
        ],
      });
      assert.equal(recR2.ok, true);

      // Candidate targeting stale base1 against Round 2 bound to base2 fails ledger_base_ref_mismatch
      const baseMismatch = evaluateMergeGate({
        ...fixture.baseInput,
        candidate: {
          ...fixture.baseInput.candidate,
          round: 2,
          expectedHeadSha: head2,
          expectedBaseRefOid: base1,
        },
        pr: { ...fixture.baseInput.pr, headSha: head2, baseRefOid: base1 },
      });
      assert.equal(baseMismatch.allowed, false);
      if (!baseMismatch.allowed) {
        assert.equal(baseMismatch.code, "ledger_base_ref_mismatch");
      }

      // Matching Round 2 (head2, base2) passes Merge Gate cleanly
      const passR2 = evaluateMergeGate({
        ...fixture.baseInput,
        candidate: {
          ...fixture.baseInput.candidate,
          round: 2,
          expectedHeadSha: head2,
          expectedBaseRefOid: base2,
        },
        pr: { ...fixture.baseInput.pr, headSha: head2, baseRefOid: base2 },
      });
      assert.equal(passR2.allowed, true);
      if (passR2.allowed) {
        assert.equal(passR2.round, 2);
        assert.equal(passR2.headSha, head2);
        assert.equal(passR2.baseRefOid, base2);
      }
      assert.notEqual(head1, head2);
    } finally {
      fixture.cleanup();
    }
  });
});
