import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_RED_LINE_POLICY } from "../src/config/setup.ts";
import type { RedLinePolicy } from "../src/domain/types.ts";
import {
  type ChangesetFile,
  evaluateRedLines,
  matchGlobPath,
  RedLineValidationError,
} from "../src/gate/redline.ts";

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
});
