import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type AuditDigest,
  buildAuditDigest,
  formatAuditDigestMarkdown,
} from "../src/audit/digest.ts";
import {
  HUMAN_QUEUE_LABEL,
  type SplitPlanInput,
  validateSplitPlan,
} from "../src/planner/splitter.ts";

function makeInherentHumanPlan(
  overrides: Partial<SplitPlanInput> = {},
): SplitPlanInput {
  return {
    specId: "spec-prefix-1",
    specTitle: "Prefix safety enforcement for inherent human tasks",
    acceptanceCriteria: [
      { id: "AC-1", description: "Manual signoff handled by human queue" },
    ],
    tickets: [
      {
        ticketKey: "H-1",
        title: "Manual legal and compliance signoff",
        body: "Requires human compliance review before release",
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-1"],
        prefixSafety: "inherent_human_task",
        isolatable: true,
        executionClass: "agent",
      },
    ],
    ...overrides,
  };
}

describe("Planner prefix-safety fix (inherent_human_task with isolatable: true)", () => {
  it("rejects inherent_human_task with executionClass 'agent' even when isolatable is true under both branch modes", () => {
    for (const integrationBranchMode of [
      "per_ticket_pr",
      "spec_integration_branch",
    ] as const) {
      const result = validateSplitPlan(
        makeInherentHumanPlan({ integrationBranchMode }),
      );
      assert.equal(
        result.ok,
        false,
        `Expected inherent_human_task to be rejected under ${integrationBranchMode}`,
      );
      if (!result.ok) {
        const error = result.errors.find(
          (entry) => entry.code === "inherent_human_task_must_be_human",
        );
        assert.ok(error !== undefined);
        assert.equal(error.ticketKey, "H-1");
        assert.match(error.message, new RegExp(HUMAN_QUEUE_LABEL));
      }
    }
  });

  it("allows inherent_human_task when executionClass is 'human' regardless of isolatable", () => {
    const result = validateSplitPlan({
      specId: "spec-prefix-2",
      specTitle: "Human classified inherent task",
      acceptanceCriteria: [
        { id: "AC-1", description: "Manual signoff at tail" },
      ],
      tickets: [
        {
          ticketKey: "H-1",
          title: "Manual legal signoff",
          body: "Must be executed by a human",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "inherent_human_task",
          isolatable: true,
          executionClass: "human",
          humanReason: "Inherent human approval",
        },
      ],
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.manifest.tickets[0]?.executionClass, "human");
      assert.equal(
        result.manifest.tickets[0]?.labels.includes(HUMAN_QUEUE_LABEL),
        true,
      );
    }
  });

  it("still allows isolatable: true to bypass external_publish_side_effect and irreversible_migration for agent tickets", () => {
    const result = validateSplitPlan({
      specId: "spec-prefix-3",
      specTitle: "Isolatable side effects allowed for agent",
      acceptanceCriteria: [
        { id: "AC-1", description: "Dry-run publish isolated behind flag" },
        { id: "AC-2", description: "Expand-contract migration isolated" },
      ],
      tickets: [
        {
          ticketKey: "PUB-1",
          title: "Isolated dry-run publish pipeline",
          body: "Uses sandboxed dry-run registry",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "external_publish_side_effect",
          isolatable: true,
          executionClass: "agent",
        },
        {
          ticketKey: "MIG-1",
          title: "Isolated backward-compatible migration step",
          body: "Expand-phase additive column migration",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-2"],
          prefixSafety: "irreversible_migration",
          isolatable: true,
          executionClass: "agent",
        },
      ],
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(result.manifest.adr0002Exceptions, []);
      assert.deepEqual(result.manifest.topologicalOrder, ["PUB-1", "MIG-1"]);
    }
  });
});

describe("Audit Digest Markdown rendering for Closed Investigations (ADR-0002 Exception #2)", () => {
  it("renders Closed Investigations with ticketId, title, verified artifact refs, and redacted verifier summary", () => {
    const digest = buildAuditDigest({
      runId: "run-inv-1",
      specId: "spec-inv",
      specTitle: "Investigation & delivery mix",
      generatedAt: "2026-12-05T00:00:00.000Z",
      integratedBaseSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      specStatus: "closed_accepted",
      automatableFrontierExhausted: true,
      mergedPrs: [],
      closedInvestigations: [
        {
          ticketId: "INV-10",
          title: "Audit transport latency in /Users/alice/private-repo",
          verifiedArtifactIds: ["art-latency-report", "evidence/bench-1.log"],
          summary:
            "Verified 100% criteria against GH_TOKEN=ghp_supersecret12345678 and Bearer secret_bearer_token_99",
        },
        {
          ticketId: "INV-11",
          title: "Zero-artifact fallback formatting check",
          verifiedArtifactIds: [],
          summary: "Confirmed via external trace sk-secretapikey98765432",
        },
      ],
      verdictSummaries: [],
      tradeoffs: [],
      residualRisks: [],
      evidenceIssues: [],
      circuitBreakers: [],
      humanQueue: [],
    });

    const markdown = formatAuditDigestMarkdown(digest);
    assert.match(markdown, /## Closed Investigations/);
    assert.match(markdown, /INV-10/);
    assert.match(markdown, /art-latency-report, evidence\/bench-1\.log/);
    assert.match(markdown, /Verified 100% criteria/);
    assert.match(markdown, /INV-11/);
    assert.match(markdown, /\[Artifacts: none\]/);

    for (const secret of [
      "/Users/alice/private-repo",
      "ghp_supersecret12345678",
      "secret_bearer_token_99",
      "sk-secretapikey98765432",
    ]) {
      assert.equal(
        markdown.includes(secret),
        false,
        `Closed Investigations Markdown leaked sensitive text "${secret}"`,
      );
    }
  });

  it("redacts Closed Investigations even when formatAuditDigestMarkdown receives an unredacted AuditDigest directly", () => {
    const rawDigest: AuditDigest = {
      schemaVersion: 1,
      runId: "run-inv-raw",
      specId: "spec-inv-raw",
      specTitle: "Direct raw digest formatting",
      generatedAt: "2026-12-05T00:05:00.000Z",
      integratedBaseSha: "f0e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d",
      specStatus: "open_awaiting_human",
      specClosed: false,
      automatableFrontierExhausted: true,
      mergedPrs: [],
      closedInvestigations: [
        {
          ticketId: "INV-20",
          title: "Spike with API_KEY=raw_inline_secret_value",
          verifiedArtifactIds: ["/home/bob/evidence/report.md"],
          summary: "Verifier checked token ghp_directrawtoken9999",
        },
      ],
      verdictSummaries: [],
      tradeoffs: [],
      residualRisks: [],
      evidenceIssues: [],
      circuitBreakers: [],
      humanQueue: [],
    };

    const markdown = formatAuditDigestMarkdown(rawDigest);
    assert.match(markdown, /## Closed Investigations/);
    assert.match(markdown, /INV-20/);
    assert.equal(markdown.includes("raw_inline_secret_value"), false);
    assert.equal(markdown.includes("/home/bob/evidence/report.md"), false);
    assert.equal(markdown.includes("ghp_directrawtoken9999"), false);
    assert.match(markdown, /\[REDACTED:/);
  });

  it("renders explicit empty placeholder in Closed Investigations when none were closed", () => {
    const emptyDigest = buildAuditDigest({
      runId: "run-inv-empty",
      specId: "spec-inv-empty",
      specTitle: "No investigations",
      generatedAt: "2026-12-05T00:10:00.000Z",
      integratedBaseSha: "1111111111111111111111111111111111111111",
      specStatus: "closed_accepted",
      automatableFrontierExhausted: true,
      mergedPrs: [],
      closedInvestigations: [],
      verdictSummaries: [],
      tradeoffs: [],
      residualRisks: [],
      evidenceIssues: [],
      circuitBreakers: [],
      humanQueue: [],
    });

    const markdown = formatAuditDigestMarkdown(emptyDigest);
    assert.match(markdown, /## Closed Investigations/);
    assert.match(markdown, /No non-code investigations closed in this run\./);
  });
});
