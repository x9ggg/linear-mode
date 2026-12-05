import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AUTO_MERGE_PREREQ_MAP,
  type AuditDigest,
  BREAKER_SCOPE_MAP,
  buildAuditDigest,
  CAPABILITY_KEY_MAP,
  DEGRADATION_HOST_MAP,
  EVIDENCE_STATUS_MAP,
  formatAuditDigestMarkdown,
  HUMAN_QUEUE_CATEGORY_MAP,
  LANDING_MODE_MAP,
  parseAuditDigest,
  parseBuildAuditDigestInput,
  RISK_SEVERITY_MAP,
  SPEC_STATUS_MAP,
  TRANSPORT_MODE_MAP,
  VERDICT_MAP,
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

describe("Unified AuditDigest schema parsers & canonical enum maps (src/audit/digest.ts)", () => {
  const validBaseInput = {
    runId: "run-parse-1",
    specId: "spec-parse-1",
    specTitle: "Unified AuditDigest Validation",
    generatedAt: "2026-12-05T08:00:00.000Z",
    integratedBaseSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
    specStatus: "open_awaiting_human",
    automatableFrontierExhausted: true,
    mergedPrs: [
      {
        ticketId: "T-1",
        title: "Consolidate digest validation",
        prNumber: 42,
        landedSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        reviewVerdict: "PASS",
        verificationVerdict: "PASS",
      },
    ],
    verdictSummaries: [
      {
        ticketId: "T-1",
        prNumber: 42,
        status: "merged",
        reviewSummary: "All seats PASS",
        verificationSummary: "Clean checkout PASS",
      },
      {
        ticketId: "T-2",
        status: "queued",
        reviewSummary: "Pending",
        verificationSummary: "Pending",
      },
    ],
    tradeoffs: [
      {
        ticketId: "T-1",
        topic: "Schema ownership",
        decision: "Keep canonical parser in src/audit/digest.ts",
        rationale: "Single source of truth across retro and CLI",
      },
    ],
    residualRisks: [
      {
        ticketId: "T-1",
        severity: "low",
        summary: "Minor latency overhead",
        mitigation: "Monitor in smoke harness",
      },
      {
        severity: "high",
        summary: "Run-wide operator action required",
      },
    ],
    evidenceIssues: [
      {
        ticketId: "T-1",
        evidenceRef: "evidence/r1.log",
        status: "stale",
        reason: "Superseded by r2",
      },
      {
        evidenceRef: "evidence/global.log",
        status: "inaccessible",
        reason: "Offline host",
      },
    ],
    circuitBreakers: [
      {
        scope: "ticket",
        code: "max_fix_rounds",
        reason: "Exceeded fix budget",
        ticketId: "T-2",
      },
      {
        scope: "cli_capability",
        code: "cli_blocked",
        reason: "CLI trust prompt",
        cli: "claude",
      },
      {
        scope: "run",
        code: "wall_clock",
        reason: "Run timeout",
      },
    ],
    humanQueue: [
      {
        itemId: "T-2",
        title: "Resolve blocker",
        category: "circuit_breaker",
        reason: "Fix cap exceeded",
        blockingImpact: 0,
        blockedTicketIds: [],
        recoveryEntryPoint: "/linear-mode resume --run run-parse-1",
      },
    ],
  };

  const validDegradation = {
    degraded: true,
    transportMode: "host-native-subagent",
    host: "claude-code",
    effectiveLandingMode: "candidate_pr_only",
    autoMergeRefused: true,
    missingCapabilities: ["crossVendorBlindReview", "independentProcessCancel"],
    missingAutoMergePrerequisites: ["crossVendorBlindReview"],
    humanQueueRoutingReason: "Missing auto-merge prerequisites",
    candidatePrsRouted: [
      {
        ticketId: "T-2",
        prNumber: 43,
        headSha: "f0e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d",
      },
    ],
    notes: ["Running under host-native fallback"],
    markdown: "## Transport Mode & Degradation Summary",
  };

  it("exports canonical enum maps covering every AuditDigest domain union", () => {
    assert.deepEqual(
      [...SPEC_STATUS_MAP.keys()],
      ["open_awaiting_human", "open_halted", "closed_accepted"],
    );
    assert.deepEqual([...VERDICT_MAP.keys()], ["PASS", "FAIL"]);
    assert.deepEqual([...RISK_SEVERITY_MAP.keys()], ["low", "medium", "high"]);
    assert.deepEqual([...EVIDENCE_STATUS_MAP.keys()], ["stale", "inaccessible"]);
    assert.deepEqual(
      [...BREAKER_SCOPE_MAP.keys()],
      ["ticket", "cli_capability", "run"],
    );
    assert.deepEqual([...HUMAN_QUEUE_CATEGORY_MAP.keys()], [
      "run_halted",
      "circuit_breaker",
      "cli_capability_blocked",
      "inherent_human",
      "acceptance_pending",
    ]);
    assert.deepEqual(
      [...TRANSPORT_MODE_MAP.keys()],
      ["herdr-patmat", "host-native-subagent"],
    );
    assert.deepEqual(
      [...DEGRADATION_HOST_MAP.keys()],
      ["herdr", "claude-code", "cursor", "agent-skills", "generic"],
    );
    assert.deepEqual(
      [...LANDING_MODE_MAP.keys()],
      ["full_auto", "candidate_pr_only"],
    );
    assert.deepEqual([...CAPABILITY_KEY_MAP.keys()], [
      "crossVendorBlindReview",
      "readOnlySandbox",
      "paneHardExhaustionTakeover",
      "independentProcessCancel",
      "worktreeIsolation",
    ]);
    assert.deepEqual([...AUTO_MERGE_PREREQ_MAP.keys()], [
      "crossVendorBlindReview",
      "paneHardExhaustionTakeover",
      "independentProcessCancel",
    ]);
  });

  it("parses minimal and full BuildAuditDigestInput and round-trips through buildAuditDigest and parseAuditDigest", () => {
    const minimalParsed = parseBuildAuditDigestInput(validBaseInput);
    assert.equal(minimalParsed.ok, true);
    if (!minimalParsed.ok) return;
    assert.equal(minimalParsed.value.closedInvestigations, undefined);
    assert.equal(minimalParsed.value.specAcceptance, undefined);
    assert.equal(minimalParsed.value.degradation, undefined);

    const builtMinimal = buildAuditDigest(minimalParsed.value);
    const parsedMinimalDigest = parseAuditDigest(builtMinimal);
    assert.equal(parsedMinimalDigest.ok, true);
    if (parsedMinimalDigest.ok) {
      assert.deepEqual(parsedMinimalDigest.value, builtMinimal);
    }

    const fullInput = {
      ...validBaseInput,
      closedInvestigations: [
        {
          ticketId: "INV-1",
          title: "Spike analysis",
          verifiedArtifactIds: ["art-1"],
          summary: "Verified",
        },
      ],
      specAcceptance: {
        integratedBaseSha: validBaseInput.integratedBaseSha,
        passed: true,
        verifiedCriteriaCount: 2,
        verifiedAt: "2026-12-05T08:01:00.000Z",
      },
      degradation: validDegradation,
    };
    const fullParsed = parseBuildAuditDigestInput(fullInput);
    assert.equal(fullParsed.ok, true);
    if (!fullParsed.ok) return;

    const builtFull = buildAuditDigest(fullParsed.value);
    const parsedFullDigest = parseAuditDigest(builtFull);
    assert.equal(parsedFullDigest.ok, true);
    if (parsedFullDigest.ok) {
      assert.deepEqual(parsedFullDigest.value, builtFull);
    }
  });

  it("rejects malformed AuditDigest and BuildAuditDigestInput edge cases with field-specific errors", () => {
    for (const nonObj of [null, undefined, "str", 123, []]) {
      assert.equal(parseBuildAuditDigestInput(nonObj).ok, false);
      assert.equal(parseAuditDigest(nonObj).ok, false);
    }

    // closedInvestigations is optional for BuildAuditDigestInput but required for AuditDigest
    const digestMissingClosedInv = {
      schemaVersion: 1,
      specClosed: false,
      ...validBaseInput,
    };
    const missingClosedRes = parseAuditDigest(digestMissingClosedInv);
    assert.equal(missingClosedRes.ok, false);
    if (!missingClosedRes.ok) {
      assert.match(missingClosedRes.message, /closedInvestigations/);
    }

    const validDigest = {
      schemaVersion: 1,
      specClosed: false,
      ...validBaseInput,
      closedInvestigations: [],
    };

    const baseVerdictSummary = {
      ticketId: "T-1",
      status: "merged",
      reviewSummary: "All seats PASS",
      verificationSummary: "Clean checkout PASS",
    };
    const badDigestCases: readonly [unknown, RegExp][] = [
      [{ ...validDigest, schemaVersion: 2 }, /schemaVersion/],
      [{ ...validDigest, specClosed: "no" }, /specClosed/],
      [{ ...validDigest, specStatus: 42 }, /specStatus/],
      [{ ...validDigest, automatableFrontierExhausted: 1 }, /automatableFrontierExhausted/],
      [{ ...validDigest, mergedPrs: "not-array" }, /mergedPrs/],
      [{ ...validDigest, verdictSummaries: [{ ...baseVerdictSummary, prNumber: 0 }] }, /prNumber/],
      [{ ...validDigest, verdictSummaries: [{ ...baseVerdictSummary, prNumber: "42" }] }, /prNumber/],
      [{ ...validDigest, residualRisks: [{ severity: "low", summary: "ok", ticketId: "" }] }, /ticketId/],
      [{ ...validDigest, residualRisks: [{ severity: "low", summary: "ok", mitigation: 123 }] }, /mitigation/],
      [{ ...validDigest, evidenceIssues: [{ evidenceRef: "e1", status: "stale", reason: "r", ticketId: "   " }] }, /ticketId/],
      [{ ...validDigest, circuitBreakers: [{ scope: "run", code: "c", reason: "r", cli: "" }] }, /cli/],
      [{ ...validDigest, specAcceptance: "bad" }, /specAcceptance/],
      [{ ...validDigest, degradation: "bad" }, /degradation/],
      [{ ...validDigest, degradation: { ...validDegradation, missingCapabilities: "bad" } }, /missingCapabilities/],
      [{ ...validDigest, degradation: { ...validDegradation, missingCapabilities: [123] } }, /missingCapabilities\[0\]/],
      [{ ...validDigest, degradation: { ...validDegradation, candidatePrsRouted: ["not-obj"] } }, /candidatePrsRouted\[0\]/],
    ];

    for (const [doc, pattern] of badDigestCases) {
      const res = parseAuditDigest(doc);
      assert.equal(res.ok, false, `Expected parseAuditDigest failure matching ${pattern}`);
      if (!res.ok) {
        assert.match(res.message, pattern);
      }
    }

    const badBuildInput = parseBuildAuditDigestInput({
      ...validBaseInput,
      closedInvestigations: "invalid",
    });
    assert.equal(badBuildInput.ok, false);
    if (!badBuildInput.ok) {
      assert.match(badBuildInput.message, /closedInvestigations/);
    }
  });
});
