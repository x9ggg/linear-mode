import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  type AuditDigest,
  buildAuditDigest,
  formatAuditDigestMarkdown,
  parseAuditDigest,
  parseBuildAuditDigestInput,
} from "../src/audit/digest.ts";
import {
  HUMAN_QUEUE_LABEL,
  materializeSplitPlan,
  type SplitPlanInput,
  type ValidatedSplitManifest,
  validateSplitPlan,
} from "../src/planner/splitter.ts";
import { createCheckpointStore, initCheckpoint } from "../src/state/checkpoint.ts";
import { loadIntentJournal } from "../src/state/intents.ts";
import { ensureRunStateDirs, resolveRunStatePaths } from "../src/state/paths.ts";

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

describe("Splitter fail-loud invariants (materializeSplitPlan corrupt manifest guards)", () => {
  function makeValidTwoTicketManifest(): ValidatedSplitManifest {
    const validated = validateSplitPlan({
      specId: "spec-corrupt-guard",
      specTitle: "Fail-loud manifest invariants",
      acceptanceCriteria: [
        { id: "AC-1", description: "Base ticket" },
        { id: "AC-2", description: "Dependent ticket" },
      ],
      tickets: [
        {
          ticketKey: "T-1",
          title: "Base ticket",
          body: "Implements base layer",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "prefix_safe",
          executionClass: "agent",
        },
        {
          ticketKey: "T-2",
          title: "Dependent ticket",
          body: "Builds on T-1",
          blockedBy: ["T-1"],
          acceptanceCriteriaIds: ["AC-2"],
          prefixSafety: "prefix_safe",
          executionClass: "agent",
        },
      ],
    });
    assert.equal(validated.ok, true);
    if (!validated.ok) {
      throw new Error("Expected valid two-ticket manifest");
    }
    return validated.manifest;
  }

  function createTempCheckpointStore(runId: string) {
    const stateRoot = mkdtempSync(join(tmpdir(), "linear-splitter-inv-"));
    const paths = resolveRunStatePaths({ runId, stateRoot });
    ensureRunStateDirs(paths);
    const store = createCheckpointStore({
      paths,
      now: () => "2026-12-05T12:00:00.000Z",
    });
    initCheckpoint(store, { holderId: "coord-1", tier: "primary" });
    return {
      store,
      cleanup: () => rmSync(stateRoot, { recursive: true, force: true }),
    };
  }

  it("throws loudly when topologicalOrder references a missing ticket key instead of silently dropping it", async () => {
    const baseManifest = makeValidTwoTicketManifest();
    const corruptManifest: ValidatedSplitManifest = {
      ...baseManifest,
      topologicalOrder: ["T-1", "T-MISSING", "T-2"],
    };
    const { store, cleanup } = createTempCheckpointStore("run-missing-key");
    const createdKeys: string[] = [];
    try {
      await assert.rejects(
        () =>
          materializeSplitPlan({
            manifest: corruptManifest,
            store,
            expectedEpoch: 1,
            remote: {
              createIssue(input) {
                createdKeys.push(input.ticketKey);
                return { issueNumber: createdKeys.length };
              },
            },
          }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes("T-MISSING") &&
          /topologicalOrder|missing ticket key/i.test(err.message),
      );
      assert.deepEqual(
        createdKeys,
        [],
        "Must fail before materializing any issues when topologicalOrder is corrupt",
      );
    } finally {
      cleanup();
    }
  });

  it("throws loudly when ticket.blockedBy references an unmaterialized blocker instead of silently dropping the dependency", async () => {
    const baseManifest = makeValidTwoTicketManifest();
    const t1 = baseManifest.tickets.find((ticket) => ticket.ticketKey === "T-1");
    const t2 = baseManifest.tickets.find((ticket) => ticket.ticketKey === "T-2");
    assert.ok(t1 !== undefined && t2 !== undefined);

    // Case 1: topologicalOrder inverted so T-2 runs before its blocker T-1 is materialized
    const invertedOrderManifest: ValidatedSplitManifest = {
      ...baseManifest,
      topologicalOrder: ["T-2", "T-1"],
    };
    // Case 2: ticket references a blocker key that never existed (including prototype property name)
    const unknownBlockerManifest: ValidatedSplitManifest = {
      ...baseManifest,
      tickets: [
        { ...t1, blockedBy: ["T-UNKNOWN"] },
        t2,
      ],
    };
    const protoBlockerManifest: ValidatedSplitManifest = {
      ...baseManifest,
      tickets: [
        { ...t1, blockedBy: ["toString"] },
        t2,
      ],
    };

    for (const [label, corruptManifest, expectedBlocker] of [
      ["inverted order", invertedOrderManifest, "T-1"],
      ["unknown blocker", unknownBlockerManifest, "T-UNKNOWN"],
      ["prototype key blocker", protoBlockerManifest, "toString"],
    ] as const) {
      const { store, cleanup } = createTempCheckpointStore(
        `run-unmat-${label.replaceAll(" ", "-")}`,
      );
      const createdKeys: string[] = [];
      try {
        await assert.rejects(
          () =>
            materializeSplitPlan({
              manifest: corruptManifest,
              store,
              expectedEpoch: 1,
              remote: {
                createIssue(input) {
                  createdKeys.push(input.ticketKey);
                  return { issueNumber: createdKeys.length };
                },
              },
            }),
          (err: unknown) =>
            err instanceof Error &&
            err.message.includes(expectedBlocker) &&
            /unmaterialized blocker/i.test(err.message),
          `Expected fail-loud rejection for ${label}`,
        );
        assert.deepEqual(
          createdKeys,
          [],
          `Must not create remote issue with dropped dependency for ${label}`,
        );
      } finally {
        cleanup();
      }
    }
  });

  function makeValidThreeTicketManifest(): ValidatedSplitManifest {
    const validated = validateSplitPlan({
      specId: "spec-corrupt-guard-3",
      specTitle: "Upfront manifest integrity invariants",
      acceptanceCriteria: [
        { id: "AC-1", description: "Base ticket" },
        { id: "AC-2", description: "Middle ticket" },
        { id: "AC-3", description: "Tail ticket" },
      ],
      tickets: [
        {
          ticketKey: "T-1",
          title: "Base ticket",
          body: "Implements base layer",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "prefix_safe",
          executionClass: "agent",
        },
        {
          ticketKey: "T-2",
          title: "Middle ticket",
          body: "Builds on T-1",
          blockedBy: ["T-1"],
          acceptanceCriteriaIds: ["AC-2"],
          prefixSafety: "prefix_safe",
          executionClass: "agent",
        },
        {
          ticketKey: "T-3",
          title: "Tail ticket",
          body: "Builds on T-2",
          blockedBy: ["T-2"],
          acceptanceCriteriaIds: ["AC-3"],
          prefixSafety: "prefix_safe",
          executionClass: "agent",
        },
      ],
    });
    assert.equal(validated.ok, true);
    if (!validated.ok) {
      throw new Error("Expected valid three-ticket manifest");
    }
    return validated.manifest;
  }

  async function assertCorruptManifestRejectedWithZeroRemoteWrites(
    runId: string,
    manifest: ValidatedSplitManifest,
    expectedErrorPredicate: (error: Error) => boolean,
    label: string,
  ): Promise<void> {
    const { store, cleanup } = createTempCheckpointStore(runId);
    let createIssueCalls = 0;
    try {
      await assert.rejects(
        () =>
          materializeSplitPlan({
            manifest,
            store,
            expectedEpoch: 1,
            remote: {
              createIssue() {
                createIssueCalls += 1;
                return { issueNumber: createIssueCalls };
              },
            },
          }),
        (err: unknown) => err instanceof Error && expectedErrorPredicate(err),
        `Expected fail-loud upfront rejection for ${label}`,
      );
      assert.equal(
        createIssueCalls,
        0,
        `Expected 0 remote.createIssue calls for ${label}`,
      );
      assert.deepEqual(
        loadIntentJournal(store).intents,
        [],
        `Expected 0 persisted write intents for ${label}`,
      );
    } finally {
      cleanup();
    }
  }

  it("validates all blockedBy dependencies upfront so a later corrupt, inverted, self-dependent, or cyclic ticket performs zero remote writes", async () => {
    const baseManifest = makeValidThreeTicketManifest();
    const t1 = baseManifest.tickets.find((ticket) => ticket.ticketKey === "T-1");
    const t2 = baseManifest.tickets.find((ticket) => ticket.ticketKey === "T-2");
    const t3 = baseManifest.tickets.find((ticket) => ticket.ticketKey === "T-3");
    assert.ok(t1 !== undefined && t2 !== undefined && t3 !== undefined);

    const cases: readonly {
      readonly label: string;
      readonly manifest: ValidatedSplitManifest;
      readonly expectedTokens: readonly string[];
    }[] = [
      {
        label: "later ticket missing blocker",
        manifest: {
          ...baseManifest,
          tickets: [t1, t2, { ...t3, blockedBy: ["T-2", "T-MISSING"] }],
        },
        expectedTokens: ["T-3", "T-MISSING"],
      },
      {
        label: "later ticket inverted order",
        manifest: {
          ...baseManifest,
          topologicalOrder: ["T-1", "T-3", "T-2"],
        },
        expectedTokens: ["T-3", "T-2"],
      },
      {
        label: "later ticket self-dependency",
        manifest: {
          ...baseManifest,
          tickets: [t1, { ...t2, blockedBy: ["T-1", "T-2"] }, t3],
        },
        expectedTokens: ["T-2"],
      },
      {
        label: "later tickets dependency cycle",
        manifest: {
          ...baseManifest,
          tickets: [
            t1,
            { ...t2, blockedBy: ["T-1", "T-3"] },
            { ...t3, blockedBy: ["T-2"] },
          ],
        },
        expectedTokens: ["T-2", "T-3"],
      },
      {
        label: "later ticket prototype blocker",
        manifest: {
          ...baseManifest,
          tickets: [t1, { ...t2, blockedBy: ["T-1", "constructor"] }, t3],
        },
        expectedTokens: ["T-2", "constructor"],
      },
    ];

    for (const testCase of cases) {
      await assertCorruptManifestRejectedWithZeroRemoteWrites(
        `run-upfront-blocker-${testCase.label.replaceAll(" ", "-")}`,
        testCase.manifest,
        (err) =>
          /unmaterialized blocker/i.test(err.message) &&
          testCase.expectedTokens.every((token) => err.message.includes(token)),
        testCase.label,
      );
    }
  });

  it("rejects manifests when topologicalOrder omits any ticket from manifest.tickets or manifest.tickets has duplicate keys with zero remote writes", async () => {
    const baseManifest = makeValidThreeTicketManifest();
    const t1 = baseManifest.tickets.find((ticket) => ticket.ticketKey === "T-1");
    const t2 = baseManifest.tickets.find((ticket) => ticket.ticketKey === "T-2");
    assert.ok(t1 !== undefined && t2 !== undefined);

    await assertCorruptManifestRejectedWithZeroRemoteWrites(
      "run-omitted-tail",
      {
        ...baseManifest,
        topologicalOrder: ["T-1", "T-2"],
      },
      (err) => /omit/i.test(err.message) && err.message.includes("T-3"),
      "omitted single tail ticket",
    );

    await assertCorruptManifestRejectedWithZeroRemoteWrites(
      "run-omitted-multiple",
      {
        ...baseManifest,
        topologicalOrder: ["T-1"],
      },
      (err) =>
        /omit/i.test(err.message) &&
        err.message.includes("T-2") &&
        err.message.includes("T-3"),
      "omitted multiple tickets",
    );

    await assertCorruptManifestRejectedWithZeroRemoteWrites(
      "run-duplicate-manifest-ticket",
      {
        ...baseManifest,
        tickets: [t1, { ...t1, title: "Duplicate T-1" }, t2],
        topologicalOrder: ["T-1", "T-2"],
      },
      (err) => /duplicate/i.test(err.message) && err.message.includes("T-1"),
      "duplicate ticketKey in manifest.tickets",
    );
  });

  it("rejects manifests when topologicalOrder contains duplicate ticket keys with zero remote writes", async () => {
    const baseManifest = makeValidTwoTicketManifest();

    for (const [label, topologicalOrder] of [
      ["adjacent duplicate key", ["T-1", "T-1", "T-2"]],
      ["trailing duplicate key", ["T-1", "T-2", "T-1"]],
      ["duplicate key matching tickets length", ["T-1", "T-1"]],
    ] as const) {
      await assertCorruptManifestRejectedWithZeroRemoteWrites(
        `run-dup-topo-${label.replaceAll(" ", "-")}`,
        {
          ...baseManifest,
          topologicalOrder,
        },
        (err) =>
          /duplicate/i.test(err.message) &&
          /topologicalOrder/i.test(err.message) &&
          err.message.includes("T-1"),
        label,
      );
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

  it("accepts every valid AuditDigest domain enum variant and rejects unknown enum values at the parser seam", () => {
    const parsedInput = parseBuildAuditDigestInput({
      ...validBaseInput,
      degradation: validDegradation,
    });
    assert.equal(parsedInput.ok, true);
    if (!parsedInput.ok) return;
    const built = buildAuditDigest(parsedInput.value);
    for (const status of ["open_awaiting_human", "open_halted", "closed_accepted"]) {
      assert.equal(parseAuditDigest({ ...built, specStatus: status }).ok, true);
    }
    assert.equal(parseAuditDigest({ ...built, specStatus: "invalid_status" }).ok, false);

    for (const host of ["herdr", "claude-code", "cursor", "agent-skills", "generic"]) {
      const parsed = parseAuditDigest({
        ...built,
        degradation: { ...validDegradation, host },
      });
      assert.equal(parsed.ok, true);
    }
    assert.equal(
      parseAuditDigest({
        ...built,
        degradation: { ...validDegradation, host: "unknown-host" },
      }).ok,
      false,
    );
    assert.equal(
      parseAuditDigest({
        ...built,
        degradation: { ...validDegradation, transportMode: "ssh-tunnel" },
      }).ok,
      false,
    );
    assert.equal(
      parseAuditDigest({
        ...built,
        degradation: { ...validDegradation, effectiveLandingMode: "yolo" },
      }).ok,
      false,
    );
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
