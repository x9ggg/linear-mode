import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildAuditDigest,
  type BuildAuditDigestInput,
  deliverAuditDigestAndNotify,
  formatAuditDigestMarkdown,
} from "../src/audit/digest.ts";
import {
  buildCapabilityMatrix,
  buildDegradedAuditSection,
  detectTransportMode,
  evaluateAutoMergeEligibility,
} from "../src/dispatch/native-fallback.ts";
import { requestHumanPause } from "../src/orchestrator/pause-resume.ts";
import {
  createInitialCircuitBreakerState,
  evaluateCircuitBreaker,
  evaluateSpecCloseout,
  fetchAllPaginatedIssues,
  isUpstreamDependencySatisfied,
  type RoleCapabilityRouting,
  runMultiTicketScheduler,
  type SchedulerTicketNode,
  selectFrontierTickets,
} from "../src/orchestrator/scheduler.ts";
import {
  AGENT_READY_LABEL,
  classifyTicketType,
  formatSpecTypeMarker,
  HUMAN_QUEUE_LABEL,
  isExecutableTicketIssue,
  materializeSplitPlan,
  SPEC_TYPE_LABEL,
  type SplitPlanInput,
  TICKET_TYPE_LABEL,
  validateSplitPlan,
  WONTFIX_LABEL,
} from "../src/planner/splitter.ts";
import { loadAuditDigestFile } from "../src/retro/retro.ts";
import {
  openRunControlPlane,
  StaleLeaseEpochError,
} from "../src/state/checkpoint.ts";
import { createInMemoryTransport } from "../src/transport/index.ts";
import { createFakeGh } from "./helpers/fakes.ts";

function makeTempStateRoot(): string {
  return mkdtempSync(join(tmpdir(), "linear-mode-ticket9-"));
}

function assertCondition(
  condition: boolean,
  message = "Expected condition to be true",
): asserts condition {
  assert.equal(condition, true, message);
}

function assertDefined<T>(
  value: T | undefined,
  message = "Expected value to be defined",
): asserts value is T {
  assert.notEqual(value, undefined, message);
}

function makeBaseSplitPlan(
  overrides: Partial<SplitPlanInput> = {},
): SplitPlanInput {
  return {
    specId: "spec-1",
    specTitle: "Multi-ticket autonomous pipeline",
    acceptanceCriteria: [
      { id: "AC-1", description: "Prefix-safe core service works" },
      { id: "AC-2", description: "Dependent feature builds on core" },
      { id: "AC-3", description: "Irreversible schema drop runs manually at tail" },
    ],
    tickets: [
      {
        ticketKey: "T1",
        title: "Core service slice",
        body: "Implement core service",
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-1"],
        prefixSafety: "prefix_safe",
        executionClass: "agent",
      },
      {
        ticketKey: "T2",
        title: "Dependent feature slice",
        body: "Build on T1",
        blockedBy: ["T1"],
        acceptanceCriteriaIds: ["AC-2"],
        prefixSafety: "prefix_safe",
        executionClass: "agent",
      },
      {
        ticketKey: "T3",
        title: "Drop legacy table",
        body: "Irreversible DB migration at tail",
        blockedBy: ["T2"],
        acceptanceCriteriaIds: ["AC-3"],
        prefixSafety: "irreversible_migration",
        executionClass: "human",
        humanReason: "Unisolated destructive DB migration must be pushed right",
      },
    ],
    ...overrides,
  };
}

describe("Reviewless auto-splitter, machine validator & Spec/Ticket type separation", () => {
  it("distinguishes parent Spec vs child Ticket via explicit labels/markers and never treats a Spec with ready-for-agent as executable", () => {
    const parentSpecWithAgentLabel = {
      number: 1,
      state: "OPEN" as const,
      labels: [SPEC_TYPE_LABEL, AGENT_READY_LABEL],
      body: `${formatSpecTypeMarker("spec-1")}\nParent spec body`,
    };
    assert.equal(classifyTicketType(parentSpecWithAgentLabel), "spec");
    assert.equal(isExecutableTicketIssue(parentSpecWithAgentLabel), false);

    const markerOnlySpec = {
      number: 2,
      state: "OPEN" as const,
      labels: [AGENT_READY_LABEL],
      body: `${formatSpecTypeMarker("spec-2")}\nSpec without label`,
    };
    assert.equal(classifyTicketType(markerOnlySpec), "spec");
    assert.equal(isExecutableTicketIssue(markerOnlySpec), false);

    const untypedIssue = {
      number: 3,
      state: "OPEN" as const,
      labels: [AGENT_READY_LABEL],
      body: "Legacy untyped spec or misc issue",
    };
    assert.equal(classifyTicketType(untypedIssue), "unknown");
    assert.equal(isExecutableTicketIssue(untypedIssue), false);

    const conflictingIssue = {
      number: 4,
      state: "OPEN" as const,
      labels: [SPEC_TYPE_LABEL, TICKET_TYPE_LABEL, AGENT_READY_LABEL],
      body: "Contradictory markers",
    };
    assert.equal(classifyTicketType(conflictingIssue), "unknown");
    assert.equal(isExecutableTicketIssue(conflictingIssue), false);

    const executableTicket = {
      number: 5,
      state: "OPEN" as const,
      labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
      body: "Child ticket body",
    };
    assert.equal(classifyTicketType(executableTicket), "ticket");
    assert.equal(isExecutableTicketIssue(executableTicket), true);

    const markerExecutableTicket = {
      number: 6,
      state: "OPEN" as const,
      labels: [AGENT_READY_LABEL],
      body: "<!-- linear-mode:type=ticket spec=spec-1 key=T1 -->\nTicket body",
    };
    assert.equal(classifyTicketType(markerExecutableTicket), "ticket");
    assert.equal(isExecutableTicketIssue(markerExecutableTicket), true);

    assert.equal(
      isExecutableTicketIssue({
        state: "OPEN",
        labels: [TICKET_TYPE_LABEL, HUMAN_QUEUE_LABEL, AGENT_READY_LABEL],
        body: "Human queued ticket",
      }),
      false,
    );
    assert.equal(
      isExecutableTicketIssue({
        state: "OPEN",
        labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL, WONTFIX_LABEL],
        body: "Wontfix ticket",
      }),
      false,
    );
    assert.equal(
      isExecutableTicketIssue({
        state: "CLOSED",
        labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
        body: "Closed ticket",
      }),
      false,
    );
    assert.equal(
      isExecutableTicketIssue({
        state: "OPEN",
        labels: [TICKET_TYPE_LABEL],
        body: "Missing ready-for-agent label",
      }),
      false,
    );
  });

  it("validates a prefix-safe Push-Right split plan, enforces 100% AC coverage, computes topological order, and normalizes Ticket markers", () => {
    const result = validateSplitPlan(makeBaseSplitPlan());
    assertCondition(result.ok);
    assert.equal(result.manifest.validated, true);
    assert.deepEqual(result.manifest.topologicalOrder, ["T1", "T2", "T3"]);
    assert.deepEqual(result.manifest.coverageMap, {
      "AC-1": ["T1"],
      "AC-2": ["T2"],
      "AC-3": ["T3"],
    });
    assert.deepEqual(result.manifest.adr0002Exceptions, []);

    const t1 = result.manifest.tickets.find((t) => t.ticketKey === "T1");
    assertDefined(t1);
    assert.equal(t1.labels.includes(TICKET_TYPE_LABEL), true);
    assert.equal(t1.labels.includes(AGENT_READY_LABEL), true);
    assert.equal(t1.labels.includes(HUMAN_QUEUE_LABEL), false);
    assert.equal(t1.humanReason, undefined);
    assert.match(t1.body, /<!-- linear-mode:type=ticket spec=spec-1 key=T1 -->/);

    const t3 = result.manifest.tickets.find((t) => t.ticketKey === "T3");
    assertDefined(t3);
    assert.equal(t3.labels.includes(TICKET_TYPE_LABEL), true);
    assert.equal(t3.labels.includes(HUMAN_QUEUE_LABEL), true);
    assert.equal(t3.labels.includes(AGENT_READY_LABEL), false);
    assert.equal(
      t3.humanReason,
      "Unisolated destructive DB migration must be pushed right",
    );

    // Independent human roots & agent root: Push-Right orders agent before human while preserving deterministic order among human roots
    const orderedAndNormalized = validateSplitPlan({
      specId: "spec-pr-order",
      specTitle: "Push-Right root ordering",
      acceptanceCriteria: [{ id: "AC-1", description: "Single criterion" }],
      tickets: [
        {
          ticketKey: "H1",
          title: "Manual audit at tail",
          body: "Human task",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "inherent_human_task",
          executionClass: "human",
          labels: [AGENT_READY_LABEL, "area:ops", "   "],
        },
        {
          ticketKey: "H2",
          title: "Second manual check at tail",
          body: "Second human task",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "inherent_human_task",
          executionClass: "human",
        },
        {
          ticketKey: "A1",
          title: "Automatable slice",
          body: "Agent task",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "irreversible_migration",
          isolatable: true,
          executionClass: "agent",
          labels: [HUMAN_QUEUE_LABEL, "area:core", ""],
        },
      ],
    });
    assertCondition(orderedAndNormalized.ok);
    assert.deepEqual(orderedAndNormalized.manifest.topologicalOrder, [
      "A1",
      "H1",
      "H2",
    ]);
    assert.deepEqual(orderedAndNormalized.manifest.adr0002Exceptions, []);
    const [a1, h1] = orderedAndNormalized.manifest.tickets;
    assertDefined(a1);
    assert.equal(a1.labels.includes("area:core"), true);
    assert.equal(a1.labels.includes(AGENT_READY_LABEL), true);
    assert.equal(a1.labels.includes(HUMAN_QUEUE_LABEL), false);
    assert.equal(a1.labels.includes(""), false);
    assertDefined(h1);
    assert.equal(h1.labels.includes("area:ops"), true);
    assert.equal(h1.labels.includes(HUMAN_QUEUE_LABEL), true);
    assert.equal(h1.labels.includes(AGENT_READY_LABEL), false);
  });

  it("rejects invalid plan headers, empty or duplicate criteria, and invalid or duplicate ticket drafts", () => {
    const blankSpecId = validateSplitPlan(makeBaseSplitPlan({ specId: "  " }));
    assertCondition(!blankSpecId.ok);
    assert.equal(
      blankSpecId.errors.some((e) => e.code === "invalid_plan_input"),
      true,
    );

    const blankSpecTitle = validateSplitPlan(
      makeBaseSplitPlan({ specTitle: "" }),
    );
    assertCondition(!blankSpecTitle.ok);
    assert.equal(
      blankSpecTitle.errors.some((e) => e.code === "invalid_plan_input"),
      true,
    );

    const emptyCriteria = validateSplitPlan(
      makeBaseSplitPlan({ acceptanceCriteria: [] }),
    );
    assertCondition(!emptyCriteria.ok);
    assert.equal(
      emptyCriteria.errors.some((e) => e.code === "invalid_plan_input"),
      true,
    );

    const invalidCriteria = validateSplitPlan(
      makeBaseSplitPlan({
        acceptanceCriteria: [
          { id: "", description: "Valid desc" },
          { id: "AC-1", description: "   " },
          { id: "AC-2", description: "Valid" },
          { id: "AC-2", description: "Duplicate" },
        ],
      }),
    );
    assertCondition(!invalidCriteria.ok);
    assert.equal(
      invalidCriteria.errors.filter((e) => e.code === "invalid_plan_input")
        .length >= 3,
      true,
    );

    const invalidDrafts = validateSplitPlan({
      specId: "spec-bad-drafts",
      specTitle: "Bad drafts",
      acceptanceCriteria: [{ id: "AC-1", description: "One" }],
      tickets: [
        {
          ticketKey: "",
          title: "Has title",
          body: "Has body",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "prefix_safe",
          executionClass: "agent",
        },
        {
          ticketKey: "K1",
          title: " ",
          body: "Has body",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "prefix_safe",
          executionClass: "agent",
        },
        {
          ticketKey: "K2",
          title: "Has title",
          body: "",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "prefix_safe",
          executionClass: "agent",
        },
        {
          ticketKey: "DUP",
          title: "First",
          body: "First body",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "prefix_safe",
          executionClass: "agent",
        },
        {
          ticketKey: "DUP",
          title: "Second",
          body: "Second body",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "prefix_safe",
          executionClass: "agent",
        },
      ],
    });
    assertCondition(!invalidDrafts.ok);
    assert.equal(
      invalidDrafts.errors.some((e) => e.code === "duplicate_ticket_key"),
      true,
    );
    assert.equal(
      invalidDrafts.errors.filter((e) => e.code === "invalid_plan_input")
        .length >= 3,
      true,
    );
  });

  it("rejects cyclic DAGs, self-dependencies, and missing blockers before creating any remote issues", () => {
    const cyclic = validateSplitPlan(
      makeBaseSplitPlan({
        acceptanceCriteria: [
          { id: "AC-0", description: "Root" },
          { id: "AC-1", description: "One" },
          { id: "AC-2", description: "Two" },
        ],
        tickets: [
          {
            ticketKey: "ROOT",
            title: "Root",
            body: "Root",
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-0"],
            prefixSafety: "prefix_safe",
            executionClass: "agent",
          },
          {
            ticketKey: "A",
            title: "A",
            body: "A",
            blockedBy: ["ROOT", "B"],
            acceptanceCriteriaIds: ["AC-1"],
            prefixSafety: "prefix_safe",
            executionClass: "agent",
          },
          {
            ticketKey: "B",
            title: "B",
            body: "B",
            blockedBy: ["A"],
            acceptanceCriteriaIds: ["AC-2"],
            prefixSafety: "prefix_safe",
            executionClass: "agent",
          },
        ],
      }),
    );
    assertCondition(!cyclic.ok);
    const cyclicErr = cyclic.errors.find((e) => e.code === "cyclic_dependency");
    assertDefined(cyclicErr);
    assert.match(cyclicErr.message, /\bA\b/);
    assert.match(cyclicErr.message, /\bB\b/);
    assert.equal(cyclicErr.message.includes("ROOT"), false);

    const selfDep = validateSplitPlan(
      makeBaseSplitPlan({
        acceptanceCriteria: [{ id: "AC-1", description: "One" }],
        tickets: [
          {
            ticketKey: "A",
            title: "A",
            body: "A",
            blockedBy: ["A"],
            acceptanceCriteriaIds: ["AC-1"],
            prefixSafety: "prefix_safe",
            executionClass: "agent",
          },
        ],
      }),
    );
    assertCondition(!selfDep.ok);
    assert.equal(
      selfDep.errors.some((e) => e.code === "self_dependency"),
      true,
    );

    const missingBlocker = validateSplitPlan(
      makeBaseSplitPlan({
        acceptanceCriteria: [{ id: "AC-1", description: "One" }],
        tickets: [
          {
            ticketKey: "A",
            title: "A",
            body: "A",
            blockedBy: ["NON_EXISTENT"],
            acceptanceCriteriaIds: ["AC-1"],
            prefixSafety: "prefix_safe",
            executionClass: "agent",
          },
        ],
      }),
    );
    assertCondition(!missingBlocker.ok);
    assert.equal(
      missingBlocker.errors.some((e) => e.code === "missing_blocker"),
      true,
    );
  });

  it("rejects unmapped Spec acceptance criteria, unknown criterion ids, and allows Human Queue items to cover criteria", () => {
    const unmapped = validateSplitPlan(
      makeBaseSplitPlan({
        acceptanceCriteria: [
          { id: "AC-1", description: "One" },
          { id: "AC-2", description: "Two" },
        ],
        tickets: [
          {
            ticketKey: "T1",
            title: "Core",
            body: "Core",
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1"],
            prefixSafety: "prefix_safe",
            executionClass: "agent",
          },
        ],
      }),
    );
    assertCondition(!unmapped.ok);
    const unmappedErr = unmapped.errors.find(
      (e) => e.code === "unmapped_acceptance_criteria",
    );
    assertDefined(unmappedErr);
    assert.match(unmappedErr.message, /AC-2/);

    const unknownAc = validateSplitPlan(
      makeBaseSplitPlan({
        acceptanceCriteria: [{ id: "AC-1", description: "One" }],
        tickets: [
          {
            ticketKey: "T1",
            title: "Core",
            body: "Core",
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1", "AC-999"],
            prefixSafety: "prefix_safe",
            executionClass: "agent",
          },
        ],
      }),
    );
    assertCondition(!unknownAc.ok);
    assert.equal(
      unknownAc.errors.some((e) => e.code === "unknown_acceptance_criterion"),
      true,
    );

    const coveredByHumanQueue = validateSplitPlan({
      specId: "spec-hq",
      specTitle: "Spec with explicit Human Queue item",
      acceptanceCriteria: [
        { id: "AC-1", description: "Code slice" },
        { id: "AC-2", description: "External store key rotation" },
      ],
      tickets: [
        {
          ticketKey: "T1",
          title: "Code slice",
          body: "Implement slice",
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          prefixSafety: "prefix_safe",
          executionClass: "agent",
        },
      ],
      humanQueueItems: [
        {
          itemKey: "HQ-1",
          title: "Rotate production key",
          reason: "Requires human vault access",
          acceptanceCriteriaIds: ["AC-2"],
        },
      ],
    });
    assertCondition(coveredByHumanQueue.ok);
    assert.deepEqual(coveredByHumanQueue.manifest.coverageMap["AC-2"], ["HQ-1"]);
  });

  it("enforces prefix-safety, Push-Right tail placement, ADR-0002 integration branch exception, and rejects spec-labeled child drafts", () => {
    const unsafeAgentMigration = validateSplitPlan(
      makeBaseSplitPlan({
        tickets: [
          {
            ticketKey: "T1",
            title: "Drop table directly",
            body: "Unsafe migration",
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1", "AC-2", "AC-3"],
            prefixSafety: "irreversible_migration",
            executionClass: "agent",
          },
        ],
      }),
    );
    assertCondition(!unsafeAgentMigration.ok);
    assert.equal(
      unsafeAgentMigration.errors.some(
        (e) => e.code === "prefix_unsafe_side_effect",
      ),
      true,
    );

    const adr0002Allowed = validateSplitPlan(
      makeBaseSplitPlan({
        integrationBranchMode: "spec_integration_branch",
        tickets: [
          {
            ticketKey: "T1",
            title: "All-or-nothing migration on integration branch",
            body: "Migrates on integration branch",
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1", "AC-2", "AC-3"],
            prefixSafety: "irreversible_migration",
            executionClass: "agent",
          },
        ],
      }),
    );
    assertCondition(adr0002Allowed.ok);
    assert.deepEqual(adr0002Allowed.manifest.adr0002Exceptions, ["T1"]);

    const unsafePublishEvenOnIntegrationBranch = validateSplitPlan(
      makeBaseSplitPlan({
        integrationBranchMode: "spec_integration_branch",
        tickets: [
          {
            ticketKey: "T1",
            title: "Publish npm package",
            body: "External publish",
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1", "AC-2", "AC-3"],
            prefixSafety: "external_publish_side_effect",
            executionClass: "agent",
          },
        ],
      }),
    );
    assertCondition(!unsafePublishEvenOnIntegrationBranch.ok);
    assert.equal(
      unsafePublishEvenOnIntegrationBranch.errors.some(
        (e) => e.code === "prefix_unsafe_side_effect",
      ),
      true,
    );

    const pushRightViolation = validateSplitPlan(
      makeBaseSplitPlan({
        acceptanceCriteria: [
          { id: "AC-1", description: "Migration" },
          { id: "AC-2", description: "Follow-up agent code" },
        ],
        tickets: [
          {
            ticketKey: "T1",
            title: "Human migration placed too early",
            body: "Migration",
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1"],
            prefixSafety: "irreversible_migration",
            executionClass: "human",
          },
          {
            ticketKey: "T2",
            title: "Agent code blocked by human migration",
            body: "Code",
            blockedBy: ["T1"],
            acceptanceCriteriaIds: ["AC-2"],
            prefixSafety: "prefix_safe",
            executionClass: "agent",
          },
        ],
      }),
    );
    assertCondition(!pushRightViolation.ok);
    assert.equal(
      pushRightViolation.errors.some((e) => e.code === "push_right_violation"),
      true,
    );

    const inherentHumanAsAgent = validateSplitPlan(
      makeBaseSplitPlan({
        acceptanceCriteria: [{ id: "AC-1", description: "Manual legal signoff" }],
        tickets: [
          {
            ticketKey: "T1",
            title: "Legal signoff",
            body: "Requires legal team",
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1"],
            prefixSafety: "inherent_human_task",
            executionClass: "agent",
          },
        ],
      }),
    );
    assertCondition(!inherentHumanAsAgent.ok);
    assert.equal(
      inherentHumanAsAgent.errors.some(
        (e) => e.code === "inherent_human_task_must_be_human",
      ),
      true,
    );

    const specMarkerOnChild = validateSplitPlan(
      makeBaseSplitPlan({
        acceptanceCriteria: [{ id: "AC-1", description: "One" }],
        tickets: [
          {
            ticketKey: "T1",
            title: "Badly tagged child",
            body: "Child",
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1"],
            prefixSafety: "prefix_safe",
            executionClass: "agent",
            labels: [SPEC_TYPE_LABEL],
          },
        ],
      }),
    );
    assertCondition(!specMarkerOnChild.ok);
    assert.equal(
      specMarkerOnChild.errors.some(
        (e) => e.code === "invalid_ticket_type_marker",
      ),
      true,
    );
  });

  it("materializes a validated split plan idempotently via executeExternalWrite in topological order with resolved blockers", async () => {
    const stateRoot = makeTempStateRoot();
    try {
      const controlPlane = openRunControlPlane({
        runId: "run-split-1",
        stateRoot,
        now: () => "2026-12-04T15:00:00.000Z",
      });
      controlPlane.lifecycle.init({ holderId: "coord-1" });

      // Provide drafts in reverse dependency order to prove topological creation order
      const plan = makeBaseSplitPlan({
        tickets: [...makeBaseSplitPlan().tickets].reverse(),
      });
      const validated = validateSplitPlan(plan);
      assertCondition(validated.ok);

      const gh = createFakeGh();
      const createdCalls: string[] = [];
      const remote = {
        createIssue(input: {
          readonly ticketKey: string;
          readonly title: string;
          readonly body: string;
          readonly labels: readonly string[];
          readonly blockedByIssueNumbers: readonly number[];
        }) {
          createdCalls.push(input.ticketKey);
          const created = gh.createIssue({
            title: input.title,
            body: input.body,
            labels: input.labels,
            blockedBy: input.blockedByIssueNumbers,
          });
          return {
            issueNumber: created.number,
            ...(input.ticketKey === "T1"
              ? { url: `https://example.test/issues/${created.number}` }
              : {}),
          };
        },
      };

      const first = await materializeSplitPlan({
        manifest: validated.manifest,
        controlPlane,
        expectedEpoch: 1,
        remote,
      });
      assert.deepEqual(createdCalls, ["T1", "T2", "T3"]);
      assert.equal(first.tickets.length, 3);
      assert.equal(first.tickets[0]?.outcome, "executed");
      assert.equal(first.tickets[0]?.issueNumber, 1);
      assert.equal(first.tickets[0]?.url, "https://example.test/issues/1");
      assert.equal(first.tickets[1]?.issueNumber, 2);
      assert.equal(first.tickets[1]?.url, undefined);
      assert.deepEqual(gh.viewIssue(2)?.blockedBy, [1]);
      assert.equal(first.tickets[2]?.issueNumber, 3);
      assert.deepEqual(gh.viewIssue(3)?.blockedBy, [2]);
      assert.equal(gh.viewIssue(3)?.labels.includes(HUMAN_QUEUE_LABEL), true);
      assert.equal(gh.viewIssue(1)?.labels.includes(TICKET_TYPE_LABEL), true);

      // Second invocation reuses committed intents without creating duplicate remote issues
      const second = await materializeSplitPlan({
        manifest: validated.manifest,
        controlPlane,
        expectedEpoch: 1,
        holderId: "coord-1",
        remote,
      });
      assert.deepEqual(createdCalls, ["T1", "T2", "T3"]);
      assert.equal(
        second.tickets.every((t) => t.outcome === "reused"),
        true,
      );
      assert.equal(second.tickets[2]?.issueNumber, 3);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});

describe("Redacted Audit Digest, impact-sorted Human Queue & Herdr notification", () => {
  it("builds a complete redacted Audit Digest with impact-sorted Human Queue and explicit recovery entry points", () => {
    const rawInput: BuildAuditDigestInput = {
      runId: "run-digest-1",
      specId: "spec-1",
      specTitle: "Linear Mode Spec #1",
      generatedAt: "2026-12-04T15:30:00.000Z",
      integratedBaseSha: "abc1234def5678",
      specStatus: "open_awaiting_human",
      automatableFrontierExhausted: true,
      mergedPrs: [
        {
          ticketId: "A",
          title: "Core slice",
          prNumber: 101,
          landedSha: "aaa1111",
          reviewVerdict: "PASS",
          verificationVerdict: "PASS",
        },
        {
          ticketId: "D",
          title: "Independent slice",
          prNumber: 102,
          landedSha: "ddd2222",
          reviewVerdict: "PASS",
          verificationVerdict: "PASS",
        },
      ],
      verdictSummaries: [
        {
          ticketId: "A",
          prNumber: 101,
          status: "completed",
          reviewSummary: "All reviewers PASS; no issues in /Users/alice/secret-repo/src/a.ts",
          verificationSummary: "Clean checkout tests green with GH_TOKEN=ghp_1234567890abcdef",
        },
        {
          ticketId: "INV-1",
          status: "closed_investigation",
          reviewSummary: "Non-code investigation",
          verificationSummary: "Artifact verified",
        },
      ],
      tradeoffs: [
        {
          ticketId: "A",
          topic: "Serialization format",
          decision: "Canonical JSON over YAML",
          rationale: "Zero external deps; verified against /home/bob/config",
        },
      ],
      residualRisks: [
        {
          ticketId: "D",
          severity: "medium",
          summary: "Rate limit burst with Authorization: Bearer supersecret_token_999",
          mitigation: "Monitor retry counters on next run",
        },
        {
          severity: "low",
          summary: "Global cache warmup latency",
        },
      ],
      evidenceIssues: [
        {
          ticketId: "B",
          evidenceRef: "file:///Users/alice/work/old-log.txt",
          status: "stale",
          reason: "Generated against outdated SHA with sk-1234567890abcdef",
        },
        {
          evidenceRef: "s3://private-bucket/artifact",
          status: "inaccessible",
          reason: "Bucket requires human SSO",
        },
      ],
      circuitBreakers: [
        {
          scope: "ticket",
          code: "max_fix_rounds_exceeded",
          ticketId: "B",
          reason: "Failed 3 fix rounds with API_KEY=topsecret_val",
        },
        {
          scope: "cli_capability",
          code: "cli_broken",
          cli: "grok",
          reason: "grok binary missing",
        },
        {
          scope: "run",
          code: "auth_revoked",
          reason: "Global token revoked",
        },
      ],
      humanQueue: [
        {
          itemId: "HQ-low-z",
          title: "Post-merge manual smoke",
          category: "inherent_human",
          reason: "Manual check",
          blockingImpact: 0,
          blockedTicketIds: [],
          recoveryEntryPoint: "Run smoke checklist and close issue #15",
        },
        {
          itemId: "HQ-low-a",
          title: "Second zero-impact human task",
          category: "inherent_human",
          reason: "Alpha tie-break",
          blockingImpact: 0,
          blockedTicketIds: [],
          recoveryEntryPoint: "Run alpha check",
        },
        {
          itemId: "CB-zero",
          title: "Zero-impact circuit breaker",
          category: "circuit_breaker",
          reason: "Higher category priority at equal impact",
          blockingImpact: 0,
          blockedTicketIds: [],
          recoveryEntryPoint: "Fix breaker",
        },
        {
          itemId: "B",
          title: "Auth migration ticket",
          category: "circuit_breaker",
          reason: "Red Line hit in /Users/alice/repo/auth.ts",
          blockingImpact: 3,
          blockedTicketIds: ["C", "E", "F"],
          recoveryEntryPoint: "Review PR #105, land merge commit, then resume /linear-mode run-digest-1",
        },
        {
          itemId: "HQ-mid",
          title: "Vault rotation",
          category: "inherent_human",
          reason: "Needs production token ghp_9999999999abcdef",
          blockingImpact: 1,
          blockedTicketIds: ["G"],
          recoveryEntryPoint: "Rotate secret and label issue #16 verified",
        },
      ],
    };

    const digest = buildAuditDigest(rawInput);
    assert.equal(digest.schemaVersion, 1);
    assert.equal(digest.specStatus, "open_awaiting_human");
    assert.equal(digest.specClosed, false);
    assert.equal(digest.mergedPrs.length, 2);

    // Human Queue sorted by blockingImpact desc, then category priority, then itemId asc
    assert.deepEqual(
      digest.humanQueue.map((item) => item.itemId),
      ["B", "HQ-mid", "CB-zero", "HQ-low-a", "HQ-low-z"],
    );
    assert.equal(digest.humanQueue[0]?.blockingImpact, 3);
    assert.deepEqual(digest.humanQueue[0]?.blockedTicketIds, ["C", "E", "F"]);
    assert.match(digest.humanQueue[0]?.recoveryEntryPoint ?? "", /resume \/linear-mode/);

    // Verify full redaction across digest & Markdown
    const serialized = JSON.stringify(digest);
    const markdown = formatAuditDigestMarkdown(digest);
    for (const leaked of [
      "ghp_1234567890abcdef",
      "ghp_9999999999abcdef",
      "supersecret_token_999",
      "sk-1234567890abcdef",
      "topsecret_val",
      "/Users/alice",
      "/home/bob",
    ]) {
      assert.equal(serialized.includes(leaked), false, `Digest leaked "${leaked}"`);
      assert.equal(markdown.includes(leaked), false, `Markdown leaked "${leaked}"`);
    }

    assert.match(markdown, /# Audit Digest/);
    assert.match(markdown, /PR #101/);
    assert.match(markdown, /aaa1111/);
    assert.match(markdown, /A \(PR #101\) \[completed\]/);
    assert.match(markdown, /- INV-1 \[closed_investigation\]/);
    assert.match(markdown, /Trade-offs & Disputes/);
    assert.match(markdown, /A — Serialization format: Canonical JSON over YAML/);
    assert.match(markdown, /Residual Risks/);
    assert.match(markdown, /\[medium\] \(D\) .* \| Mitigation: Monitor retry counters/);
    assert.match(markdown, /\[low\] Global cache warmup latency$/m);
    assert.match(markdown, /Stale \/ Inaccessible Evidence/);
    assert.match(markdown, /\[stale\] \(B\)/);
    assert.match(markdown, /\[inaccessible\] s3:\/\/private-bucket\/artifact/);
    assert.match(markdown, /\[ticket\] ticket=B max_fix_rounds_exceeded/);
    assert.match(markdown, /\[cli_capability\] cli=grok cli_broken/);
    assert.match(markdown, /\[run\] auth_revoked/);
    assert.match(markdown, /Human Queue/);
    assert.match(markdown, /Blocks 3 ticket\(s\): C, E, F/);
    assert.match(markdown, /Blocks 1 ticket\(s\): G \| Reason/);
    assert.match(markdown, /Blocks 0 ticket\(s\) \| Reason/);
    assert.match(markdown, /Recovery:/);

    // Empty digest renders explicit empty-section placeholders
    const emptyMarkdown = formatAuditDigestMarkdown(
      buildAuditDigest({
        runId: "run-empty",
        specId: "spec-empty",
        specTitle: "Empty",
        generatedAt: "2026-12-04T15:35:00.000Z",
        integratedBaseSha: "0000000",
        specStatus: "open_awaiting_human",
        automatableFrontierExhausted: true,
        mergedPrs: [],
        verdictSummaries: [],
        tradeoffs: [],
        residualRisks: [],
        evidenceIssues: [],
        circuitBreakers: [],
        humanQueue: [],
      }),
    );
    assert.match(emptyMarkdown, /No PRs merged in this run\./);
    assert.match(emptyMarkdown, /No verdict summaries recorded\./);
    assert.match(emptyMarkdown, /All referenced evidence is fresh and accessible\./);
    assert.match(emptyMarkdown, /No Circuit Breakers triggered\./);
    assert.match(emptyMarkdown, /Human Queue is empty\./);
  });

  it("delivers redacted Herdr notifications with request sound when open/halted and done sound when closed_accepted", async () => {
    const { transport, control } = createInMemoryTransport();

    const openDigest = buildAuditDigest({
      runId: "run-notify-1",
      specId: "spec-1",
      specTitle: "Spec One",
      generatedAt: "2026-12-04T15:31:00.000Z",
      integratedBaseSha: "aaa1111",
      specStatus: "open_awaiting_human",
      automatableFrontierExhausted: true,
      mergedPrs: [
        {
          ticketId: "A",
          title: "Slice A",
          prNumber: 11,
          landedSha: "aaa1111",
          reviewVerdict: "PASS",
          verificationVerdict: "PASS",
        },
      ],
      verdictSummaries: [],
      tradeoffs: [],
      residualRisks: [],
      evidenceIssues: [],
      circuitBreakers: [],
      humanQueue: [
        {
          itemId: "B",
          title: "Human item with ghp_secretsecret1234",
          category: "inherent_human",
          reason: "Needs human at /Users/alice/app",
          blockingImpact: 2,
          blockedTicketIds: ["C", "D"],
          recoveryEntryPoint: "Land B then resume",
        },
        {
          itemId: "Z",
          title: "Lower priority item",
          category: "inherent_human",
          reason: "Low priority",
          blockingImpact: 0,
          blockedTicketIds: [],
          recoveryEntryPoint: "Optional check",
        },
      ],
    });

    const openDelivery = await deliverAuditDigestAndNotify({
      digest: openDigest,
      notifier: transport,
    });
    assert.equal(openDelivery.notified, true);
    assert.equal(openDelivery.notification.sound, "request");
    assert.match(openDelivery.notification.title, /^Linear Mode Human Queue: spec-1/);
    const openBody = openDelivery.notification.body ?? "";
    assert.match(openBody, /Top blocker: B /);
    assert.equal(openBody.includes("Top blocker: Z"), false);
    assert.equal(openBody.includes("ghp_secretsecret1234"), false);
    assert.equal(openBody.includes("/Users/alice"), false);

    const haltedEmptyQueueDigest = buildAuditDigest({
      runId: "run-notify-halted",
      specId: "spec-1",
      specTitle: "Spec One",
      generatedAt: "2026-12-04T15:32:00.000Z",
      integratedBaseSha: "aaa1111",
      specStatus: "open_halted",
      automatableFrontierExhausted: false,
      mergedPrs: [],
      verdictSummaries: [],
      tradeoffs: [],
      residualRisks: [],
      evidenceIssues: [],
      circuitBreakers: [],
      humanQueue: [],
    });
    const haltedDelivery = await deliverAuditDigestAndNotify({
      digest: haltedEmptyQueueDigest,
      notifier: transport,
    });
    assert.equal(haltedDelivery.notification.sound, "request");
    assert.match(haltedDelivery.notification.title, /^Linear Mode Halted: spec-1/);
    assert.equal((haltedDelivery.notification.body ?? "").includes("Top blocker:"), false);

    const closedDigest = buildAuditDigest({
      runId: "run-notify-2",
      specId: "spec-1",
      specTitle: "Spec One",
      generatedAt: "2026-12-04T15:40:00.000Z",
      integratedBaseSha: "ccc4444",
      specStatus: "closed_accepted",
      automatableFrontierExhausted: true,
      mergedPrs: [
        {
          ticketId: "A",
          title: "Slice A",
          prNumber: 11,
          landedSha: "aaa1111",
          reviewVerdict: "PASS",
          verificationVerdict: "PASS",
        },
      ],
      verdictSummaries: [],
      tradeoffs: [],
      residualRisks: [],
      evidenceIssues: [],
      circuitBreakers: [],
      humanQueue: [],
    });

    const closedDelivery = await deliverAuditDigestAndNotify({
      digest: closedDigest,
      notifier: transport,
    });
    assert.equal(closedDelivery.notified, true);
    assert.equal(closedDelivery.notification.sound, "done");
    assert.match(closedDelivery.notification.title, /^Linear Mode Complete: spec-1/);
    assert.equal(control.getNotifications().length, 3);
  });
});

describe("Paginated issue fetching & strict dependency unlock semantics", () => {
  it("fetches all pages beyond GitHub's 30-item default page size and excludes parent Specs and non-executable tickets", async () => {
    const gh = createFakeGh();

    // Issue #1: parent Spec carrying ready-for-agent (must NEVER be returned!)
    gh.createIssue({
      title: "Parent Spec #1",
      body: `${formatSpecTypeMarker("spec-1")}\nSpec body`,
      labels: [SPEC_TYPE_LABEL, AGENT_READY_LABEL],
    });

    // Issues #2..#43: 42 executable child Tickets spanning 2+ pages (30 per page)
    for (let i = 1; i <= 42; i += 1) {
      gh.createIssue({
        title: `Executable Ticket ${i}`,
        body: `Ticket ${i} body`,
        labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
      });
    }

    // Issue #44: ready-for-human child Ticket
    gh.createIssue({
      title: "Human Ticket",
      body: "Manual migration",
      labels: [TICKET_TYPE_LABEL, HUMAN_QUEUE_LABEL],
    });

    // Issue #45: untyped issue with ready-for-agent (must NOT be picked as executable)
    gh.createIssue({
      title: "Untyped repo issue",
      body: "Random issue",
      labels: [AGENT_READY_LABEL],
    });

    const executable = await fetchAllPaginatedIssues(gh, {
      state: "open",
      perPage: 30,
    });
    assert.equal(executable.pagesFetched, 2);
    assert.equal(executable.totalFetchedBeforeFilter, 45);
    assert.equal(executable.excludedSpecsCount, 1);
    assert.equal(executable.issues.length, 42);
    assert.equal(
      executable.issues.some((issue) => issue.number === 1),
      false,
    );
    assert.equal(executable.issues[41]?.title, "Executable Ticket 42");

    const allChildTickets = await fetchAllPaginatedIssues(gh, {
      state: "open",
      perPage: 30,
      filter: "tickets",
    });
    assert.equal(allChildTickets.issues.length, 43);
    assert.equal(
      allChildTickets.issues.some((issue) => issue.number === 1),
      false,
    );

    const unfiltered = await fetchAllPaginatedIssues(gh, {
      state: "open",
      perPage: 30,
      filter: "all",
    });
    assert.equal(unfiltered.issues.length, 45);
    assert.equal(unfiltered.excludedSpecsCount, 0);

    const humanOnly = await fetchAllPaginatedIssues(gh, {
      state: "open",
      label: HUMAN_QUEUE_LABEL,
      filter: "tickets",
    });
    assert.equal(humanOnly.issues.length, 1);
    assert.equal(humanOnly.issues[0]?.title, "Human Ticket");

    // Pagination loop guard: stops when a buggy source repeats a full page with 0 new items,
    // and keeps going when a page yields 1 new item alongside 1 duplicate
    const overlappingSource = {
      listIssues(opts: { readonly page: number }) {
        if (opts.page === 1) {
          return [
            {
              number: 1,
              title: "T1",
              body: "",
              state: "OPEN" as const,
              labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
            },
            {
              number: 2,
              title: "T2",
              body: "",
              state: "OPEN" as const,
              labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
            },
          ];
        }
        if (opts.page === 2) {
          return [
            {
              number: 2,
              title: "T2",
              body: "",
              state: "OPEN" as const,
              labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
            },
            {
              number: 3,
              title: "T3",
              body: "",
              state: "OPEN" as const,
              labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
            },
          ];
        }
        return [
          {
            number: 2,
            title: "T2",
            body: "",
            state: "OPEN" as const,
            labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          },
          {
            number: 3,
            title: "T3",
            body: "",
            state: "OPEN" as const,
            labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          },
        ];
      },
    };
    const deduped = await fetchAllPaginatedIssues(overlappingSource, {
      perPage: 2,
    });
    assert.equal(deduped.pagesFetched, 3);
    assert.deepEqual(
      deduped.issues.map((i) => i.number),
      [1, 2, 3],
    );

    await assert.rejects(
      () => fetchAllPaginatedIssues(gh, { perPage: 0 }),
      /perPage/,
    );
  });

  it("never unlocks downstream Ticket C when upstream B is wontfix, manually closed without landedSha, queued, human-queued, or circuit-broken", () => {
    const baseTicketC: SchedulerTicketNode = {
      ticketId: "C",
      title: "Downstream C",
      labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
      blockedBy: ["B"],
      acceptanceCriteriaIds: ["AC-3"],
      status: "pending",
    };

    const nonUnlockingUpstreamCases: readonly SchedulerTicketNode[] = [
      {
        ticketId: "B",
        title: "Closed as wontfix",
        labels: [TICKET_TYPE_LABEL, WONTFIX_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "wontfix",
      },
      {
        ticketId: "B",
        title: "Closed with wontfix label even if proof attached",
        labels: [TICKET_TYPE_LABEL, WONTFIX_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "merged_pr",
          prNumber: 9,
          remoteState: "MERGED",
          landedSha: "abcdef1234",
        },
      },
      {
        ticketId: "B",
        title: "Manually closed without verified landedSha",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "closed_unverified",
      },
      {
        ticketId: "B",
        title: "Merge Queue QUEUED only (not yet MERGED)",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "merged_pr",
          prNumber: 10,
          remoteState: "QUEUED",
          landedSha: "abcdef1234",
        },
      },
      {
        ticketId: "B",
        title: "Invalid landedSha",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "merged_pr",
          prNumber: 11,
          remoteState: "MERGED",
          landedSha: "not-a-sha",
        },
      },
      {
        ticketId: "B",
        title: "Invalid prNumber 0",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "merged_pr",
          prNumber: 0,
          remoteState: "MERGED",
          landedSha: "abcdef1234",
        },
      },
      {
        ticketId: "B",
        title: "Unapproved investigation",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "verified_investigation",
          verifiedArtifactIds: ["art-1"],
          verifierApproved: false,
        },
      },
      {
        ticketId: "B",
        title: "Investigation with zero artifacts",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "verified_investigation",
          verifiedArtifactIds: [],
          verifierApproved: true,
        },
      },
      {
        ticketId: "B",
        title: "Investigation with blank artifact id",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "verified_investigation",
          verifiedArtifactIds: ["   "],
          verifierApproved: true,
        },
      },
      {
        ticketId: "B",
        title: "Waiver with blank waiverId",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "authorized_waiver",
          waiverId: "",
          waivedBy: "lead",
          reason: "ok",
        },
      },
      {
        ticketId: "B",
        title: "Waiver with blank waivedBy",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "authorized_waiver",
          waiverId: "w1",
          waivedBy: " ",
          reason: "ok",
        },
      },
      {
        ticketId: "B",
        title: "Waiver with blank reason",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "authorized_waiver",
          waiverId: "w1",
          waivedBy: "lead",
          reason: "",
        },
      },
      {
        ticketId: "B",
        title: "Human queued",
        labels: [TICKET_TYPE_LABEL, HUMAN_QUEUE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "human_queue",
      },
      {
        ticketId: "B",
        title: "Tripped Circuit Breaker",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "circuit_breaker",
      },
    ];

    for (const upstreamB of nonUnlockingUpstreamCases) {
      assert.equal(
        isUpstreamDependencySatisfied(upstreamB),
        false,
        `Upstream case "${upstreamB.title}" must NOT satisfy dependency`,
      );
      const frontier = selectFrontierTickets(
        [upstreamB, baseTicketC],
        createInitialCircuitBreakerState(),
      );
      assert.deepEqual(
        frontier.runnable.map((t) => t.ticketId),
        [],
        `Downstream C must NOT unlock for "${upstreamB.title}"`,
      );
      assert.equal(frontier.blockedByUpstream.length, 1);
      assert.equal(frontier.blockedByUpstream[0]?.ticketId, "C");
    }

    const unlockingUpstreamCases: readonly SchedulerTicketNode[] = [
      {
        ticketId: "B",
        title: "Verified remote MERGED PR with valid landedSha",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "merged_pr",
          prNumber: 20,
          remoteState: "MERGED",
          landedSha: "1234567abcdef",
        },
      },
      {
        ticketId: "B",
        title: "Verified non-code investigation closure",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "verified_investigation",
          verifiedArtifactIds: ["art-1"],
          verifierApproved: true,
        },
      },
      {
        ticketId: "B",
        title: "Explicit authorized waiver",
        labels: [TICKET_TYPE_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-2"],
        status: "completed",
        deliveryProof: {
          kind: "authorized_waiver",
          waiverId: "waiver-01",
          waivedBy: "tech-lead",
          reason: "Legacy feature retired after human signoff",
        },
      },
    ];

    for (const upstreamB of unlockingUpstreamCases) {
      assert.equal(isUpstreamDependencySatisfied(upstreamB), true);
      const frontier = selectFrontierTickets(
        [upstreamB, baseTicketC],
        createInitialCircuitBreakerState(),
      );
      assert.deepEqual(
        frontier.runnable.map((t) => t.ticketId),
        ["C"],
      );
    }
  });
});

describe("Multi-Ticket Push-Right Scheduler, 3-Tier Circuit Breaker & Spec Closeout (Testing Decision #4)", () => {
  it("runs 4-ticket DAG (A merges, B -> Human Queue / breaker, C blocked by B, D independent merges), keeps Spec OPEN, emits redacted Digest + Herdr notification, then finishes C and closes Spec after B lands + cross-ticket acceptance passes", async () => {
    const { transport, control } = createInMemoryTransport();
    const specCriteria = [
      { id: "AC-A", description: "Slice A behavior" },
      { id: "AC-B", description: "Slice B behavior" },
      { id: "AC-C", description: "Slice C behavior" },
      { id: "AC-D", description: "Slice D behavior" },
    ] as const;

    const initialTickets: readonly SchedulerTicketNode[] = [
      {
        ticketId: "A",
        issueNumber: 11,
        title: "Prefix-safe A",
        labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-A"],
        status: "pending",
      },
      {
        ticketId: "B",
        issueNumber: 12,
        title: "Risky B (blocks C)",
        labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-B"],
        status: "pending",
      },
      {
        ticketId: "C",
        issueNumber: 13,
        title: "Dependent C (blocked by B)",
        labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
        blockedBy: ["B"],
        acceptanceCriteriaIds: ["AC-C"],
        status: "pending",
      },
      {
        ticketId: "D",
        issueNumber: 14,
        title: "Independent D",
        labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
        blockedBy: [],
        acceptanceCriteriaIds: ["AC-D"],
        status: "pending",
      },
    ];

    let specCloseCalls = 0;
    let acceptanceCalls = 0;

    // Pass 1: A and D merge; B triggers Ticket-level Circuit Breaker; C must NOT be dispatched; Spec stays OPEN
    const pass1 = await runMultiTicketScheduler({
      runId: "run-dag-4",
      specId: "spec-1",
      specTitle: "4-Ticket Push-Right Spec",
      acceptanceCriteria: specCriteria,
      baseBranch: "main",
      initialBaseSha: "0000000aaaa",
      tickets: initialTickets,
      notifier: transport,
      now: () => "2026-12-04T16:00:00.000Z",
      executeTicket: (ticket) => {
        if (ticket.ticketId === "A") {
          return {
            status: "merged",
            prNumber: 101,
            headSha: "1111111aaaa",
            landedSha: "aaaa1111111",
            reviewSummary: "A blind review PASS",
            verificationSummary: "A clean checkout PASS",
            tradeoffs: [
              {
                ticketId: "A",
                topic: "Retry backoff",
                decision: "Bounded exponential",
                rationale: "Deterministic ceiling",
              },
            ],
          };
        }
        if (ticket.ticketId === "B") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: "cb-b",
              scope: "ticket",
              code: "red_line_auth_change",
              ticketId: "B",
              reason: "Touched auth policy at /Users/dev/repo/auth.ts with ghp_secret12345678",
              triggeredAt: "2026-12-04T16:00:05.000Z",
            },
            recoveryEntryPoint:
              "Review B PR #102, merge manually, then resume /linear-mode run-dag-4",
            prNumber: 102,
            reviewSummary: "Halted by Layer 1 Red Line",
            verificationSummary: "Not merged due to Red Line",
            residualRisks: [
              {
                ticketId: "B",
                severity: "high",
                summary: "Auth migration deferred to human review",
              },
            ],
          };
        }
        if (ticket.ticketId === "D") {
          return {
            status: "merged",
            prNumber: 104,
            headSha: "4444444dddd",
            landedSha: "dddd4444444",
            reviewSummary: "D blind review PASS",
            verificationSummary: "D clean checkout PASS",
          };
        }
        throw new Error(`Unexpected dispatch of ${ticket.ticketId}`);
      },
      runCrossTicketAcceptance: () => {
        acceptanceCalls += 1;
        throw new Error("Cross-ticket acceptance must not run while B and C are incomplete");
      },
      closeSpecIssue: () => {
        specCloseCalls += 1;
      },
    });

    assert.deepEqual(pass1.dispatchedTicketIds, ["A", "B", "D"]);
    assert.equal(pass1.dispatchedTicketIds.includes("C"), false);
    assert.equal(pass1.specClosed, false);
    assert.equal(pass1.specStatus, "open_awaiting_human");
    assert.equal(specCloseCalls, 0);
    assert.equal(acceptanceCalls, 0);
    assert.deepEqual(
      pass1.auditDigest.mergedPrs.map((pr) => pr.ticketId),
      ["A", "D"],
    );
    assert.equal(pass1.auditDigest.humanQueue.length, 1);
    assert.equal(pass1.auditDigest.humanQueue[0]?.itemId, "B");
    assert.equal(pass1.auditDigest.humanQueue[0]?.blockingImpact, 1);
    assert.deepEqual(pass1.auditDigest.humanQueue[0]?.blockedTicketIds, ["C"]);
    assert.equal(
      pass1.tickets.find((t) => t.ticketId === "B")?.prNumber,
      102,
    );
    assert.equal(
      pass1.auditDigest.verdictSummaries.find((v) => v.ticketId === "B")
        ?.prNumber,
      102,
    );
    assert.equal(
      pass1.auditDigestMarkdown.includes("ghp_secret12345678"),
      false,
    );
    assert.equal(pass1.auditDigestMarkdown.includes("/Users/dev"), false);
    assert.equal(pass1.notificationSent, true);
    assert.equal(control.getNotifications().length, 1);
    assert.equal(control.getNotifications()[0]?.sound, "request");

    // Pass 2: Human resolves and lands B with verified MERGED + landedSha; now C unlocks, merges, cross-ticket acceptance passes on integrated SHA, and Spec closes!
    const resumedTickets: readonly SchedulerTicketNode[] = pass1.tickets.map(
      (ticket) =>
        ticket.ticketId === "B"
          ? {
              ...ticket,
              labels: [TICKET_TYPE_LABEL],
              status: "completed",
              deliveryProof: {
                kind: "merged_pr",
                prNumber: 102,
                remoteState: "MERGED",
                landedSha: "bbbb2222222",
              },
            }
          : ticket,
    );

    const observedAcceptanceShas: string[] = [];
    const closedSpecPayloads: { specId: string; integratedBaseSha: string }[] = [];

    const pass2 = await runMultiTicketScheduler({
      runId: "run-dag-4-resume",
      specId: "spec-1",
      specTitle: "4-Ticket Push-Right Spec",
      acceptanceCriteria: specCriteria,
      baseBranch: "main",
      initialBaseSha: "bbbb2222222",
      tickets: resumedTickets,
      notifier: transport,
      now: () => "2026-12-04T16:30:00.000Z",
      executeTicket: (ticket) => {
        assert.equal(ticket.ticketId, "C");
        return {
          status: "merged",
          prNumber: 103,
          headSha: "3333333cccc",
          landedSha: "cccc3333333",
          reviewSummary: "C blind review PASS",
          verificationSummary: "C clean checkout PASS",
        };
      },
      runCrossTicketAcceptance: (input) => {
        acceptanceCalls += 1;
        observedAcceptanceShas.push(input.integratedBaseSha);
        return {
          integratedBaseSha: input.integratedBaseSha,
          passed: true,
          command: "node --test tests/*.test.ts",
          verifiedAt: "2026-12-04T16:31:00.000Z",
          criteriaEvidence: input.acceptanceCriteria.map((criterion) => ({
            criterionId: criterion.id,
            passed: true,
            evidenceRef: `evidence/${criterion.id}.log`,
            summary: `${criterion.id} verified on ${input.integratedBaseSha}`,
          })),
        };
      },
      closeSpecIssue: (payload) => {
        specCloseCalls += 1;
        closedSpecPayloads.push({
          specId: payload.specId,
          integratedBaseSha: payload.integratedBaseSha,
        });
      },
    });

    assert.deepEqual(pass2.dispatchedTicketIds, ["C"]);
    assert.equal(acceptanceCalls, 1);
    assert.deepEqual(observedAcceptanceShas, ["cccc3333333"]);
    assert.equal(specCloseCalls, 1);
    assert.deepEqual(closedSpecPayloads, [
      { specId: "spec-1", integratedBaseSha: "cccc3333333" },
    ]);
    assert.equal(pass2.specClosed, true);
    assert.equal(pass2.specStatus, "closed_accepted");
    assert.equal(pass2.auditDigest.specClosed, true);
    assert.equal(pass2.auditDigest.specAcceptance?.integratedBaseSha, "cccc3333333");
    assert.equal(pass2.auditDigest.specAcceptance?.verifiedCriteriaCount, 4);
    assert.equal(control.getNotifications().length, 2);
    assert.equal(control.getNotifications()[1]?.sound, "done");
  });

  it("enforces all 3 Circuit Breaker scopes: ticket isolates subgraph, cli_capability falls back or limits impact, and run halts all external side effects immediately", async () => {
    const roleRoutings: readonly RoleCapabilityRouting[] = [
      { role: "Implementer", primaryCli: "codex", secondaryCli: "claude" },
      { role: "Verifier", primaryCli: "grok" },
    ];

    // 1. cli_capability with healthy Secondary fallback -> switches to secondary and completes T1;
    //    cli_capability with NO secondary on Verifier -> blocks only T2 (needs Verifier), while T3 (doesn't need Verifier) still finishes!
    const fallbackAttempts: string[] = [];
    const cliCapResult = await runMultiTicketScheduler({
      runId: "run-cb-cli",
      specId: "spec-cb",
      specTitle: "CLI Capability Circuit Breaker",
      acceptanceCriteria: [
        { id: "AC-1", description: "T1" },
        { id: "AC-2", description: "T2" },
        { id: "AC-3", description: "T3" },
      ],
      baseBranch: "main",
      initialBaseSha: "aaaa0000",
      roleRoutings,
      tickets: [
        {
          ticketId: "T1",
          title: "Needs Implementer (has fallback)",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          requiredRoles: ["Implementer"],
          status: "pending",
        },
        {
          ticketId: "T2",
          title: "Needs Verifier (no fallback)",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-2"],
          requiredRoles: ["Verifier"],
          status: "pending",
        },
        {
          ticketId: "T3",
          title: "Unrelated ticket using Implementer secondary",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-3"],
          requiredRoles: ["Implementer"],
          status: "pending",
        },
      ],
      executeTicket: (ticket, ctx) => {
        const primaryRole = ticket.requiredRoles?.[0];
        assertDefined(primaryRole);
        fallbackAttempts.push(
          `${ticket.ticketId}:${primaryRole}=${ctx.activeTiers[primaryRole] ?? "none"}`,
        );
        if (
          ticket.ticketId === "T1" &&
          ctx.activeTiers.Implementer !== "secondary"
        ) {
          return {
            status: "circuit_breaker",
            breaker: {
              id: "cb-codex",
              scope: "cli_capability",
              code: "cli_quota_exhausted",
              cli: "codex",
              tier: "primary",
              role: "Implementer",
              reason: "codex primary CLI unavailable",
              triggeredAt: "2026-12-04T17:00:00.000Z",
            },
            recoveryEntryPoint: "Restore codex primary quota",
          };
        }
        if (ticket.ticketId === "T2") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: "cb-grok",
              scope: "cli_capability",
              code: "cli_binary_broken",
              cli: "grok",
              tier: "primary",
              role: "Verifier",
              reason: "grok CLI crashed with no secondary",
              triggeredAt: "2026-12-04T17:01:00.000Z",
            },
            recoveryEntryPoint: "Fix grok CLI or configure secondary Verifier",
          };
        }
        return {
          status: "merged",
          prNumber: ticket.ticketId === "T1" ? 201 : 203,
          headSha: "11112222",
          landedSha: ticket.ticketId === "T1" ? "bbbb1111" : "cccc3333",
          reviewSummary: "PASS",
          verificationSummary: "PASS",
        };
      },
    });

    assert.deepEqual(fallbackAttempts, [
      "T1:Implementer=primary",
      "T1:Implementer=secondary",
      "T2:Verifier=primary",
      "T3:Implementer=secondary",
    ]);
    assert.equal(cliCapResult.breakerState.runHalted, false);
    assert.equal(cliCapResult.notificationSent, false);
    assert.equal(cliCapResult.auditDigest.automatableFrontierExhausted, true);
    assert.deepEqual(
      cliCapResult.auditDigest.mergedPrs.map((p) => p.ticketId),
      ["T1", "T3"],
    );
    assert.equal(cliCapResult.specClosed, false);
    assert.equal(
      cliCapResult.auditDigest.humanQueue.some((item) => item.itemId === "T2"),
      true,
    );
    assert.equal(
      cliCapResult.auditDigest.circuitBreakers.some(
        (b) => b.scope === "cli_capability" && b.cli === "codex",
      ),
      true,
    );

    // 2. Run-level Circuit Breaker: global credential breach immediately halts ALL new dispatches and external side effects!
    const dispatchedAfterRunBreaker: string[] = [];
    let specClosedOnRunBreaker = false;
    const runBreakerResult = await runMultiTicketScheduler({
      runId: "run-cb-global",
      specId: "spec-global",
      specTitle: "Run-level Circuit Breaker",
      acceptanceCriteria: [
        { id: "AC-1", description: "First" },
        { id: "AC-2", description: "Second" },
      ],
      baseBranch: "main",
      initialBaseSha: "aaaa0000",
      tickets: [
        {
          ticketId: "R1",
          title: "Hits global auth breach",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          status: "pending",
        },
        {
          ticketId: "R2",
          title: "Must never run after global halt",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-2"],
          status: "pending",
        },
      ],
      executeTicket: (ticket) => {
        dispatchedAfterRunBreaker.push(ticket.ticketId);
        return {
          status: "circuit_breaker",
          breaker: {
            id: "cb-run",
            scope: "run",
            code: "global_credentials_compromised",
            reason: "GitHub token revoked mid-run",
            triggeredAt: "2026-12-04T17:10:00.000Z",
          },
          recoveryEntryPoint: "Rotate GitHub token and re-run preflight",
        };
      },
      closeSpecIssue: () => {
        specClosedOnRunBreaker = true;
      },
    });

    assert.deepEqual(dispatchedAfterRunBreaker, ["R1"]);
    assert.equal(runBreakerResult.breakerState.runHalted, true);
    assert.equal(runBreakerResult.externalSideEffectsHalted, true);
    assert.equal(runBreakerResult.auditDigest.automatableFrontierExhausted, false);
    assert.equal(runBreakerResult.specStatus, "open_halted");
    assert.equal(runBreakerResult.specClosed, false);
    assert.equal(specClosedOnRunBreaker, false);
    assert.equal(runBreakerResult.auditDigest.humanQueue[0]?.category, "run_halted");
    assert.deepEqual(runBreakerResult.auditDigest.humanQueue[0]?.blockedTicketIds, [
      "R1",
      "R2",
    ]);
    assert.equal(
      runBreakerResult.auditDigest.humanQueue[0]?.recoveryEntryPoint,
      "Rotate GitHub token and re-run preflight",
    );

    // Direct evaluateCircuitBreaker & selectFrontierTickets pure contract checks across all 3 scopes
    const initial = createInitialCircuitBreakerState();
    const ticketEval = evaluateCircuitBreaker(initial, {
      id: "e1",
      scope: "ticket",
      code: "fix_cap",
      ticketId: "X1",
      reason: "3 fix rounds exhausted",
      triggeredAt: "2026-12-04T17:20:00.000Z",
    });
    assertCondition(ticketEval.scope === "ticket");
    assert.equal(ticketEval.action, "halt_ticket_and_dependents");
    assert.equal(ticketEval.haltAllSideEffects, false);
    assert.equal(ticketEval.routeToHumanQueue, true);
    assert.equal(ticketEval.haltedTicketId, "X1");
    assert.deepEqual(ticketEval.nextState.haltedTicketIds, ["X1"]);

    // Duplicate ticketId and missing ticketId keep haltedTicketIds clean
    const dupTicketEval = evaluateCircuitBreaker(ticketEval.nextState, {
      id: "e1b",
      scope: "ticket",
      code: "fix_cap",
      ticketId: "X1",
      reason: "repeat",
      triggeredAt: "2026-12-04T17:20:01.000Z",
    });
    assert.deepEqual(dupTicketEval.nextState.haltedTicketIds, ["X1"]);
    const noIdTicketEval = evaluateCircuitBreaker(ticketEval.nextState, {
      id: "e1c",
      scope: "ticket",
      code: "fix_cap",
      reason: "no ticket id",
      triggeredAt: "2026-12-04T17:20:02.000Z",
    });
    assertCondition(noIdTicketEval.scope === "ticket");
    assert.equal(noIdTicketEval.haltedTicketId, undefined);
    assert.deepEqual(noIdTicketEval.nextState.haltedTicketIds, ["X1"]);

    // cli_capability fallback vs blocked vs whole-CLI disable (tier undefined) & dedup
    const capFallback = evaluateCircuitBreaker(
      initial,
      {
        id: "c1",
        scope: "cli_capability",
        code: "quota",
        cli: "codex",
        tier: "primary",
        reason: "codex primary down",
        triggeredAt: "2026-12-04T17:20:10.000Z",
      },
      roleRoutings,
    );
    assertCondition(capFallback.scope === "cli_capability");
    assert.equal(capFallback.action, "disable_capability_and_fallback");
    assert.equal(capFallback.routeToHumanQueue, false);
    assert.equal(capFallback.disabledCli, "codex");
    assert.deepEqual(capFallback.fallbackRoles, ["Implementer"]);
    assert.deepEqual(capFallback.blockedRoles, []);
    assert.equal(capFallback.nextState.disabledCapabilities[0]?.tier, "primary");

    const capDup = evaluateCircuitBreaker(
      capFallback.nextState,
      {
        id: "c1-dup",
        scope: "cli_capability",
        code: "quota",
        cli: "codex",
        tier: "primary",
        reason: "duplicate",
        triggeredAt: "2026-12-04T17:20:11.000Z",
      },
      roleRoutings,
    );
    assert.equal(capDup.nextState.disabledCapabilities.length, 1);

    const capDiffTier = evaluateCircuitBreaker(
      capFallback.nextState,
      {
        id: "c1-sec",
        scope: "cli_capability",
        code: "quota",
        cli: "codex",
        tier: "secondary",
        reason: "codex secondary down",
        triggeredAt: "2026-12-04T17:20:12.000Z",
      },
      roleRoutings,
    );
    assert.equal(capDiffTier.nextState.disabledCapabilities.length, 2);

    const capNoCli = evaluateCircuitBreaker(
      capFallback.nextState,
      {
        id: "c-none",
        scope: "cli_capability",
        code: "unknown",
        reason: "no cli provided",
        triggeredAt: "2026-12-04T17:20:13.000Z",
      },
      roleRoutings,
    );
    assertCondition(capNoCli.scope === "cli_capability");
    assert.equal(capNoCli.disabledCli, undefined);
    assert.equal(capNoCli.nextState.disabledCapabilities.length, 1);

    // Disabling whole CLI (tier omitted) disables both primary and secondary when same CLI
    const capWholeCli = evaluateCircuitBreaker(
      initial,
      {
        id: "c-all",
        scope: "cli_capability",
        code: "binary_removed",
        cli: "grok",
        reason: "grok uninstalled",
        triggeredAt: "2026-12-04T17:20:14.000Z",
      },
      [{ role: "Verifier", primaryCli: "grok", secondaryCli: "grok" }],
    );
    assertCondition(capWholeCli.scope === "cli_capability");
    assert.equal(capWholeCli.action, "block_dependent_paths");
    assert.equal(capWholeCli.routeToHumanQueue, true);
    assert.deepEqual(capWholeCli.blockedRoles, ["Verifier"]);
    assert.equal(capWholeCli.nextState.disabledCapabilities[0]?.tier, undefined);

    const runEval = evaluateCircuitBreaker(ticketEval.nextState, {
      id: "e2",
      scope: "run",
      code: "token_revoked",
      reason: "Global token invalid",
      triggeredAt: "2026-12-04T17:21:00.000Z",
    });
    assert.equal(runEval.action, "halt_entire_run");
    assert.equal(runEval.haltAllSideEffects, true);
    assert.equal(runEval.routeToHumanQueue, true);
    assert.equal(runEval.nextState.runHalted, true);

    // selectFrontierTickets isolates body-marked Specs, haltedTicketIds, status=circuit_breaker, labeled human, status=human_queue, and single blocked capability
    const frontierCheck = selectFrontierTickets(
      [
        {
          ticketId: "SPEC-BODY",
          title: "Parent spec by body marker only",
          body: formatSpecTypeMarker("spec-1"),
          labels: [AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: [],
          status: "pending",
        },
        {
          ticketId: "HALT-BY-STATE",
          title: "Pending but in haltedTicketIds",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          status: "pending",
        },
        {
          ticketId: "HALT-BY-STATUS",
          title: "Marked circuit_breaker directly",
          labels: [TICKET_TYPE_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          status: "circuit_breaker",
        },
        {
          ticketId: "HUMAN-BY-LABEL",
          title: "Pending but has ready-for-human label",
          labels: [TICKET_TYPE_LABEL, HUMAN_QUEUE_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          status: "pending",
        },
        {
          ticketId: "HUMAN-BY-STATUS",
          title: "Marked human_queue without label",
          labels: [TICKET_TYPE_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          status: "human_queue",
        },
        {
          ticketId: "CAP-BLOCKED",
          title: "Blocked by Verifier capability",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          requiredRoles: ["Verifier"],
          status: "pending",
        },
      ],
      {
        runHalted: false,
        haltedTicketIds: ["HALT-BY-STATE"],
        disabledCapabilities: [{ cli: "grok", reason: "down" }],
        events: [],
      },
      { roleRoutings },
    );
    assert.deepEqual(frontierCheck.ignoredSpecIds, ["SPEC-BODY"]);
    assert.deepEqual(
      frontierCheck.haltedTickets.map((t) => t.ticketId),
      ["HALT-BY-STATE", "HALT-BY-STATUS"],
    );
    assert.deepEqual(
      frontierCheck.skippedHuman.map((t) => t.ticketId),
      ["HUMAN-BY-LABEL", "HUMAN-BY-STATUS"],
    );
    assert.equal(frontierCheck.blockedByCapability.length, 1);
    assert.equal(frontierCheck.blockedByCapability[0]?.ticketId, "CAP-BLOCKED");
    assert.deepEqual(frontierCheck.runnable, []);
  });

  it("handles investigation closures, routed_human outcomes, pre-blocked capability/human items, initial runHalted state, and optional closeSpecIssue", async () => {
    const roleRoutings: readonly RoleCapabilityRouting[] = [
      { role: "Verifier", primaryCli: "grok" },
    ];

    // Scenario A: investigation unlocks downstream, routed_human (with & without PR/summaries) + pre-existing human/cap/requiredHumanItems
    const mixed = await runMultiTicketScheduler({
      runId: "run-mixed",
      specId: "spec-mixed",
      specTitle: "Mixed outcomes",
      acceptanceCriteria: [
        { id: "AC-1", description: "Investigation" },
        { id: "AC-2", description: "Follow-up" },
        { id: "AC-3", description: "Routed human" },
      ],
      baseBranch: "main",
      initialBaseSha: "aaaa1111",
      roleRoutings,
      initialBreakerState: {
        runHalted: false,
        haltedTicketIds: [],
        disabledCapabilities: [{ cli: "grok", reason: "grok offline" }],
        events: [],
      },
      requiredHumanItems: [
        {
          itemKey: "HQ-DONE",
          title: "Already completed human item",
          reason: "Done",
          completed: true,
          recoveryEntryPoint: "None",
        },
        {
          itemKey: "HQ-PENDING",
          title: "Pending human item",
          reason: "Needs ops",
          completed: false,
          blockedTicketIds: ["T-AFTER"],
          recoveryEntryPoint: "Run ops script",
        },
        {
          itemKey: "HQ-PENDING-NO-DEPS",
          title: "Pending leaf human item",
          reason: "Needs signoff",
          completed: false,
          recoveryEntryPoint: "Sign off",
        },
      ],
      tickets: [
        {
          ticketId: "INV",
          title: "Research spike",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          requiredRoles: ["Researcher"],
          status: "pending",
        },
        {
          ticketId: "AFTER-INV",
          title: "Uses investigation findings",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: ["INV"],
          acceptanceCriteriaIds: ["AC-2"],
          requiredRoles: ["Implementer"],
          status: "pending",
        },
        {
          ticketId: "ROUTE-1",
          title: "Routed human with defaults",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-3"],
          requiredRoles: ["Implementer"],
          status: "pending",
        },
        {
          ticketId: "ROUTE-2",
          title: "Routed human with PR and summaries",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-3"],
          requiredRoles: ["Implementer"],
          status: "pending",
        },
        {
          ticketId: "PRE-HUMAN",
          title: "Pre-existing human_queue without custom reason",
          labels: [TICKET_TYPE_LABEL, HUMAN_QUEUE_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-3"],
          status: "human_queue",
        },
        {
          ticketId: "PRE-CAP-BLOCKED",
          title: "Pre-blocked by Verifier capability",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-3"],
          requiredRoles: ["Verifier"],
          status: "pending",
        },
        {
          ticketId: "BREAKER-NO-ROLES",
          title: "Hits ticket breaker without PR",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-3"],
          requiredRoles: ["Implementer"],
          status: "pending",
        },
      ],
      executeTicket: (ticket) => {
        if (ticket.ticketId === "INV") {
          return {
            status: "closed_investigation",
            verifiedArtifactIds: ["doc-1"],
            verifierApproved: true,
            verificationSummary: "Research doc verified",
            evidenceIssues: [
              {
                ticketId: "INV",
                evidenceRef: "docs/old.md",
                status: "stale",
                reason: "Superseded draft",
              },
            ],
          };
        }
        if (ticket.ticketId === "AFTER-INV") {
          return {
            status: "merged",
            prNumber: 301,
            headSha: "1111aaaa",
            landedSha: "2222bbbb",
            reviewSummary: "PASS",
            verificationSummary: "PASS",
          };
        }
        if (ticket.ticketId === "ROUTE-1") {
          return {
            status: "routed_human",
            reason: "Needs product decision",
            recoveryEntryPoint: "Decide and resume",
          };
        }
        if (ticket.ticketId === "ROUTE-2") {
          return {
            status: "routed_human",
            reason: "Candidate PR ready for human approval",
            recoveryEntryPoint: "Approve PR #302",
            prNumber: 302,
            reviewSummary: "All seats PASS",
            verificationSummary: "Clean tests PASS",
          };
        }
        return {
          status: "circuit_breaker",
          breaker: {
            id: "cb-t-nopr",
            scope: "ticket",
            code: "spec_ambiguity",
            ticketId: "BREAKER-NO-ROLES",
            reason: "Ambiguous edge case",
            triggeredAt: "2026-12-04T17:31:00.000Z",
          },
          recoveryEntryPoint: "Clarify spec",
        };
      },
    });
    assert.deepEqual(mixed.dispatchedTicketIds, [
      "INV",
      "AFTER-INV",
      "ROUTE-1",
      "ROUTE-2",
      "BREAKER-NO-ROLES",
    ]);
    assert.equal(mixed.auditDigest.closedInvestigations.length, 1);
    assert.equal(mixed.auditDigest.evidenceIssues.length, 1);
    const route1Summary = mixed.auditDigest.verdictSummaries.find(
      (v) => v.ticketId === "ROUTE-1",
    );
    assertDefined(route1Summary);
    assert.equal(route1Summary.prNumber, undefined);
    assert.equal(route1Summary.reviewSummary, "Routed to Human Queue");
    const route2Summary = mixed.auditDigest.verdictSummaries.find(
      (v) => v.ticketId === "ROUTE-2",
    );
    assertDefined(route2Summary);
    assert.equal(route2Summary.prNumber, 302);
    assert.equal(route2Summary.reviewSummary, "All seats PASS");
    assert.equal(
      mixed.tickets.find((t) => t.ticketId === "ROUTE-1")?.prNumber,
      undefined,
    );
    assert.equal(
      mixed.tickets.find((t) => t.ticketId === "ROUTE-2")?.prNumber,
      302,
    );
    assert.equal(
      mixed.tickets.find((t) => t.ticketId === "BREAKER-NO-ROLES")?.prNumber,
      undefined,
    );
    const breakerSummary = mixed.auditDigest.verdictSummaries.find(
      (v) => v.ticketId === "BREAKER-NO-ROLES" && v.status === "circuit_breaker:ticket",
    );
    assertDefined(breakerSummary);
    assert.equal(breakerSummary.prNumber, undefined);
    assert.equal(breakerSummary.reviewSummary, "Ambiguous edge case");
    assert.equal(breakerSummary.verificationSummary, "Tripped spec_ambiguity");
    assert.equal(
      mixed.auditDigest.circuitBreakers.some(
        (b) => b.scope === "ticket" && b.ticketId === "BREAKER-NO-ROLES",
      ),
      true,
    );
    assert.equal(
      mixed.auditDigest.humanQueue.some((h) => h.itemId === "HQ-DONE"),
      false,
    );
    const preCapItem = mixed.auditDigest.humanQueue.find(
      (h) => h.itemId === "PRE-CAP-BLOCKED",
    );
    assertDefined(preCapItem);
    assert.equal(preCapItem.category, "cli_capability_blocked");
    assert.match(preCapItem.reason, /Verifier/);
    assert.match(preCapItem.recoveryEntryPoint, /resume \/linear-mode run-mixed/);
    const preHumanItem = mixed.auditDigest.humanQueue.find(
      (h) => h.itemId === "PRE-HUMAN",
    );
    assertDefined(preHumanItem);
    assert.equal(preHumanItem.category, "inherent_human");
    assert.equal(preHumanItem.reason, "Requires human intervention");
    const hqPending = mixed.auditDigest.humanQueue.find(
      (h) => h.itemId === "HQ-PENDING",
    );
    assertDefined(hqPending);
    assert.equal(hqPending.blockingImpact, 1);
    const hqLeaf = mixed.auditDigest.humanQueue.find(
      (h) => h.itemId === "HQ-PENDING-NO-DEPS",
    );
    assertDefined(hqLeaf);
    assert.equal(hqLeaf.blockingImpact, 0);

    // Scenario B: pre-halted run with default reason/recovery and mix of spec, completed, and incomplete tickets
    const preHalted = await runMultiTicketScheduler({
      runId: "run-prehalted",
      specId: "spec-prehalted",
      specTitle: "Pre-halted run",
      acceptanceCriteria: [{ id: "AC-1", description: "One" }],
      baseBranch: "main",
      initialBaseSha: "aaaa1111",
      initialBreakerState: {
        runHalted: true,
        haltedTicketIds: [],
        disabledCapabilities: [],
        events: [],
      },
      tickets: [
        {
          ticketId: "PARENT",
          title: "Spec node",
          labels: [SPEC_TYPE_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: [],
          status: "pending",
        },
        {
          ticketId: "DONE",
          title: "Already done",
          labels: [TICKET_TYPE_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          status: "completed",
          deliveryProof: {
            kind: "merged_pr",
            prNumber: 1,
            remoteState: "MERGED",
            landedSha: "aaaa1111",
          },
        },
        {
          ticketId: "PENDING",
          title: "Still pending",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          status: "pending",
        },
      ],
      executeTicket: () => {
        throw new Error("Must not execute any ticket when runHalted is true");
      },
    });
    assert.equal(preHalted.dispatchedTicketIds.length, 0);
    assert.equal(preHalted.auditDigest.humanQueue[0]?.category, "run_halted");
    assert.deepEqual(preHalted.auditDigest.humanQueue[0]?.blockedTicketIds, [
      "PENDING",
    ]);
    assert.equal(
      preHalted.auditDigest.humanQueue[0]?.reason,
      "Run-level Circuit Breaker active",
    );
    assert.match(
      preHalted.auditDigest.humanQueue[0]?.recoveryEntryPoint ?? "",
      /run-prehalted/,
    );

    // Scenario C: Spec closeout works cleanly when closeSpecIssue callback is omitted
    const noCloseHook = await runMultiTicketScheduler({
      runId: "run-no-hook",
      specId: "spec-no-hook",
      specTitle: "No close hook",
      acceptanceCriteria: [{ id: "AC-1", description: "One" }],
      baseBranch: "main",
      initialBaseSha: "aaaa1111",
      tickets: [
        {
          ticketId: "ONLY",
          title: "Only ticket",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          status: "pending",
        },
      ],
      executeTicket: () => ({
        status: "merged",
        prNumber: 401,
        headSha: "11112222",
        landedSha: "bbbb2222",
        reviewSummary: "PASS",
        verificationSummary: "PASS",
      }),
      runCrossTicketAcceptance: (input) => ({
        integratedBaseSha: input.integratedBaseSha,
        passed: true,
        verifiedAt: "2026-12-04T17:40:00.000Z",
        criteriaEvidence: [
          { criterionId: "AC-1", passed: true, evidenceRef: "ev-1", summary: "ok" },
        ],
      }),
    });
    assert.equal(noCloseHook.specClosed, true);
    assert.equal(noCloseHook.specStatus, "closed_accepted");
  });

  it("refuses to close parent Spec when tickets or human items remain, acceptance report is missing/failed, SHA drifted, or any criterion lacks evidence", () => {
    const completedTicket: SchedulerTicketNode = {
      ticketId: "A",
      title: "Done A",
      labels: [TICKET_TYPE_LABEL],
      blockedBy: [],
      acceptanceCriteriaIds: ["AC-1", "AC-2"],
      status: "completed",
      deliveryProof: {
        kind: "merged_pr",
        prNumber: 1,
        remoteState: "MERGED",
        landedSha: "aaaa1111",
      },
    };
    const criteria = [
      { id: "AC-1", description: "One" },
      { id: "AC-2", description: "Two" },
    ] as const;

    const singleIncompleteTicket = evaluateSpecCloseout({
      tickets: [
        completedTicket,
        {
          ticketId: "B",
          title: "Still pending",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-2"],
          status: "pending",
        },
      ],
      acceptanceCriteria: criteria,
      currentBaseSha: "aaaa1111",
      breakerState: createInitialCircuitBreakerState(),
    });
    assert.equal(singleIncompleteTicket.canCloseSpec, false);
    assert.equal(singleIncompleteTicket.reason, "incomplete_deliverables");
    assert.deepEqual(singleIncompleteTicket.incompleteTicketIds, ["B"]);
    assert.deepEqual(singleIncompleteTicket.incompleteHumanItemIds, []);

    const missingHumanItem = evaluateSpecCloseout({
      tickets: [completedTicket],
      requiredHumanItems: [
        {
          itemKey: "HQ-1",
          title: "Manual DNS flip",
          reason: "Requires Cloudflare admin",
          completed: false,
          recoveryEntryPoint: "Complete DNS flip",
        },
      ],
      acceptanceCriteria: criteria,
      currentBaseSha: "aaaa1111",
      breakerState: createInitialCircuitBreakerState(),
      acceptanceReport: {
        integratedBaseSha: "aaaa1111",
        passed: true,
        verifiedAt: "2026-12-04T18:00:00.000Z",
        criteriaEvidence: [
          { criterionId: "AC-1", passed: true, evidenceRef: "e1", summary: "ok" },
          { criterionId: "AC-2", passed: true, evidenceRef: "e2", summary: "ok" },
        ],
      },
    });
    assert.equal(missingHumanItem.canCloseSpec, false);
    assert.equal(missingHumanItem.reason, "incomplete_deliverables");
    assert.deepEqual(missingHumanItem.incompleteHumanItemIds, ["HQ-1"]);

    const missingReport = evaluateSpecCloseout({
      tickets: [completedTicket],
      acceptanceCriteria: criteria,
      currentBaseSha: "aaaa1111",
      breakerState: createInitialCircuitBreakerState(),
    });
    assert.equal(missingReport.canCloseSpec, false);
    assert.equal(missingReport.reason, "missing_cross_ticket_acceptance");

    const shaMismatch = evaluateSpecCloseout({
      tickets: [completedTicket],
      acceptanceCriteria: criteria,
      currentBaseSha: "aaaa1111",
      breakerState: createInitialCircuitBreakerState(),
      acceptanceReport: {
        integratedBaseSha: "bbbb2222",
        passed: true,
        verifiedAt: "2026-12-04T18:00:00.000Z",
        criteriaEvidence: [
          { criterionId: "AC-1", passed: true, evidenceRef: "e1", summary: "ok" },
          { criterionId: "AC-2", passed: true, evidenceRef: "e2", summary: "ok" },
        ],
      },
    });
    assert.equal(shaMismatch.canCloseSpec, false);
    assert.equal(shaMismatch.reason, "integrated_base_sha_mismatch");

    const failedAcceptance = evaluateSpecCloseout({
      tickets: [completedTicket],
      acceptanceCriteria: criteria,
      currentBaseSha: "aaaa1111",
      breakerState: createInitialCircuitBreakerState(),
      acceptanceReport: {
        integratedBaseSha: "aaaa1111",
        passed: false,
        verifiedAt: "2026-12-04T18:00:00.000Z",
        criteriaEvidence: [
          { criterionId: "AC-1", passed: true, evidenceRef: "e1", summary: "ok" },
          { criterionId: "AC-2", passed: true, evidenceRef: "e2", summary: "ok" },
        ],
      },
    });
    assert.equal(failedAcceptance.canCloseSpec, false);
    assert.equal(failedAcceptance.reason, "cross_ticket_acceptance_failed");

    const missingCriterionEvidence = evaluateSpecCloseout({
      tickets: [completedTicket],
      acceptanceCriteria: criteria,
      currentBaseSha: "aaaa1111",
      breakerState: createInitialCircuitBreakerState(),
      acceptanceReport: {
        integratedBaseSha: "aaaa1111",
        passed: true,
        verifiedAt: "2026-12-04T18:00:00.000Z",
        criteriaEvidence: [
          { criterionId: "AC-1", passed: true, evidenceRef: "e1", summary: "ok" },
          { criterionId: "AC-2", passed: true, evidenceRef: "   ", summary: "blank ref" },
        ],
      },
    });
    assert.equal(missingCriterionEvidence.canCloseSpec, false);
    assert.equal(missingCriterionEvidence.reason, "missing_criterion_evidence");
    assert.deepEqual(missingCriterionEvidence.missingCriteriaIds, ["AC-2"]);
  });

  it("halts frontier dispatch immediately when paused via controlPlane or checkPaused without closing Spec", async () => {
    const stateRoot = makeTempStateRoot();
    try {
      const controlPlane = openRunControlPlane({
        runId: "run-sched-paused",
        stateRoot,
        now: () => "2026-12-04T18:10:00.000Z",
      });
      controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

      // 1. Pre-paused controlPlane -> dispatches 0 tickets
      await requestHumanPause({
        controlPlane,
        expectedEpoch: 1,
        initiator: "human",
        message: "Pause before scheduling",
        baseline: {
          specId: "spec-pause",
          specSnapshotHash: "a".repeat(64),
          baseBranch: "main",
          baseSha: "1".repeat(40),
          tickets: [],
        },
      });

      const prePaused = await runMultiTicketScheduler({
        runId: "run-sched-paused",
        specId: "spec-pause",
        specTitle: "Paused Spec",
        acceptanceCriteria: [{ id: "AC-1", description: "One" }],
        baseBranch: "main",
        initialBaseSha: "1".repeat(40),
        controlPlane,
        expectedEpoch: 1,
        tickets: [
          {
            ticketId: "P1",
            title: "Should not run while paused",
            labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1"],
            status: "pending",
          },
        ],
        executeTicket: () => {
          throw new Error("Must not dispatch tickets while paused");
        },
      });

      assert.equal(prePaused.pausedDuringRun, true);
      assert.equal(prePaused.externalSideEffectsHalted, true);
      assert.deepEqual(prePaused.dispatchedTicketIds, []);
      assert.equal(prePaused.specClosed, false);
      assert.equal(prePaused.auditDigest.automatableFrontierExhausted, false);

      // 2. Mid-run pause via controlPlane after T1 lands -> halts before T2
      const midControlPlane = openRunControlPlane({
        runId: "run-sched-mid-pause",
        stateRoot,
        now: () => "2026-12-04T18:11:00.000Z",
      });
      midControlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

      const midPaused = await runMultiTicketScheduler({
        runId: "run-sched-mid-pause",
        specId: "spec-pause-mid",
        specTitle: "Mid-Paused Spec",
        acceptanceCriteria: [
          { id: "AC-1", description: "One" },
          { id: "AC-2", description: "Two" },
        ],
        baseBranch: "main",
        initialBaseSha: "1".repeat(40),
        controlPlane: midControlPlane,
        expectedEpoch: 1,
        tickets: [
          {
            ticketId: "M1",
            title: "First ticket",
            labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1"],
            status: "pending",
          },
          {
            ticketId: "M2",
            title: "Second ticket blocked by pause",
            labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-2"],
            status: "pending",
          },
        ],
        executeTicket: async (ticket) => {
          assert.equal(ticket.ticketId, "M1");
          await requestHumanPause({
            controlPlane: midControlPlane,
            expectedEpoch: 1,
            initiator: "human",
            message: "Pause after M1",
            baseline: {
              specId: "spec-pause-mid",
              specSnapshotHash: "a".repeat(64),
              baseBranch: "main",
              baseSha: "2".repeat(40),
              tickets: [],
            },
          });
          return {
            status: "merged",
            prNumber: 301,
            headSha: "a".repeat(40),
            landedSha: "2".repeat(40),
            reviewSummary: "PASS",
            verificationSummary: "PASS",
          };
        },
      });

      assert.equal(midPaused.pausedDuringRun, true);
      assert.equal(midPaused.externalSideEffectsHalted, true);
      assert.deepEqual(midPaused.dispatchedTicketIds, ["M1"]);
      assert.equal(midPaused.tickets.find((t) => t.ticketId === "M2")?.status, "pending");

      // 3. checkPaused flipping true right as the last ticket finishes skips cross-ticket acceptance & closeSpecIssue
      let pausedFlag = false;
      let acceptanceCalled = false;
      let closeCalled = false;
      const tailPaused = await runMultiTicketScheduler({
        runId: "run-sched-tail-pause",
        specId: "spec-pause-tail",
        specTitle: "Tail-Paused Spec",
        acceptanceCriteria: [{ id: "AC-1", description: "One" }],
        baseBranch: "main",
        initialBaseSha: "1".repeat(40),
        checkPaused: () => pausedFlag,
        tickets: [
          {
            ticketId: "L1",
            title: "Only ticket",
            labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1"],
            status: "pending",
          },
        ],
        executeTicket: () => {
          pausedFlag = true;
          return {
            status: "merged",
            prNumber: 302,
            headSha: "b".repeat(40),
            landedSha: "3".repeat(40),
            reviewSummary: "PASS",
            verificationSummary: "PASS",
          };
        },
        runCrossTicketAcceptance: () => {
          acceptanceCalled = true;
          throw new Error("Must not run cross-ticket acceptance while paused");
        },
        closeSpecIssue: () => {
          closeCalled = true;
        },
      });

      assert.equal(tailPaused.pausedDuringRun, true);
      assert.equal(tailPaused.externalSideEffectsHalted, true);
      assert.equal(acceptanceCalled, false);
      assert.equal(closeCalled, false);
      assert.equal(tailPaused.specClosed, false);
      assert.equal(tailPaused.auditDigest.automatableFrontierExhausted, false);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("checks default execution roles and bounds capability retries when requiredRoles is omitted so scheduler never spins infinitely", async () => {
    const roleRoutings: readonly RoleCapabilityRouting[] = [
      { role: "Implementer", primaryCli: "codex", secondaryCli: "claude" },
      { role: "Verifier", primaryCli: "grok" },
    ];

    // 1. selectFrontierTickets blocks a ticket omitting requiredRoles when a default execution role (Verifier) is blocked
    const frontier = selectFrontierTickets(
      [
        {
          ticketId: "OMIT-1",
          title: "Omits requiredRoles",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          status: "pending",
        },
      ],
      {
        runHalted: false,
        haltedTicketIds: [],
        disabledCapabilities: [{ cli: "grok", reason: "grok offline" }],
        events: [],
      },
      { roleRoutings },
    );
    assert.deepEqual(frontier.runnable, []);
    assert.equal(frontier.blockedByCapability.length, 1);
    assert.equal(frontier.blockedByCapability[0]?.ticketId, "OMIT-1");
    assert.deepEqual(frontier.blockedByCapability[0]?.blockedRoles, ["Verifier"]);

    // 2. Ticket omitting requiredRoles hits cli_capability with healthy secondary (retried once -> succeeds),
    //    second omitting ticket hits repeated cli_capability even with fallback active -> bounded at 2 attempts (no infinite loop),
    //    third omitting ticket hits Verifier cli_capability with no secondary -> immediately routed to human_queue on attempt 1!
    const counts = new Map<string, number>();
    const res = await runMultiTicketScheduler({
      runId: "run-omit-roles-cap",
      specId: "spec-omit-roles",
      specTitle: "Omitted requiredRoles capability safety",
      acceptanceCriteria: [
        { id: "AC-1", description: "One" },
        { id: "AC-2", description: "Two" },
        { id: "AC-3", description: "Three" },
      ],
      baseBranch: "main",
      initialBaseSha: "a".repeat(40),
      roleRoutings,
      tickets: [
        {
          ticketId: "OMIT-OK",
          title: "Fallback works without explicit requiredRoles",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          status: "pending",
        },
        {
          ticketId: "OMIT-REPEAT",
          title: "Repeats cli_capability even after fallback",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-2"],
          status: "pending",
        },
        {
          ticketId: "OMIT-BLOCKED",
          title: "Trips unfallbackable Verifier breaker while Implementer fallback is active",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-3"],
          status: "pending",
        },
      ],
      executeTicket: (ticket, ctx) => {
        const count = (counts.get(ticket.ticketId) ?? 0) + 1;
        counts.set(ticket.ticketId, count);
        if (count > 3) {
          throw new Error(`INFINITE_SPIN on ${ticket.ticketId}`);
        }
        if (ticket.ticketId === "OMIT-OK" && ctx.activeTiers.Implementer !== "secondary") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: "cb-omit-codex",
              scope: "cli_capability",
              code: "cli_quota_exhausted",
              cli: "codex",
              tier: "primary",
              reason: "codex primary exhausted",
              triggeredAt: "2026-12-04T18:00:00Z",
            },
            recoveryEntryPoint: "Fallback to claude",
          };
        }
        if (ticket.ticketId === "OMIT-REPEAT") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: `cb-omit-repeat-${count}`,
              scope: "cli_capability",
              code: "cli_quota_exhausted",
              cli: "codex",
              tier: "primary",
              reason: "repeated capability error",
              triggeredAt: "2026-12-04T18:01:00Z",
            },
            recoveryEntryPoint: "Check Implementer CLIs",
          };
        }
        if (ticket.ticketId === "OMIT-BLOCKED") {
          return {
            status: "circuit_breaker",
            breaker: {
              id: "cb-omit-grok",
              scope: "cli_capability",
              code: "cli_binary_broken",
              cli: "grok",
              tier: "primary",
              reason: "grok broken with no secondary",
              triggeredAt: "2026-12-04T18:02:00Z",
            },
            recoveryEntryPoint: "Restore Verifier",
          };
        }
        return {
          status: "merged",
          prNumber: 401,
          headSha: "b".repeat(40),
          landedSha: "c".repeat(40),
          reviewSummary: "PASS",
          verificationSummary: "PASS",
        };
      },
    });

    assert.equal(counts.get("OMIT-OK"), 2);
    assert.equal(counts.get("OMIT-REPEAT"), 2);
    assert.equal(counts.get("OMIT-BLOCKED"), 1);
    assert.equal(res.tickets.find((t) => t.ticketId === "OMIT-OK")?.status, "completed");
    assert.equal(res.tickets.find((t) => t.ticketId === "OMIT-REPEAT")?.status, "circuit_breaker");
    assert.equal(res.tickets.find((t) => t.ticketId === "OMIT-BLOCKED")?.status, "circuit_breaker");
    assert.equal(
      res.auditDigest.humanQueue.find((item) => item.itemId === "OMIT-REPEAT")?.category,
      "cli_capability_blocked",
    );
    assert.equal(
      res.auditDigest.humanQueue.find((item) => item.itemId === "OMIT-BLOCKED")?.category,
      "cli_capability_blocked",
    );
  });

  it("propagates optional degradation section from runMultiTicketScheduler into Audit Digest and Markdown", async () => {
    const transport = detectTransportMode({ env: { CLAUDECODE: "1" } });
    const matrix = buildCapabilityMatrix({ transport });
    const eligibility = evaluateAutoMergeEligibility({
      matrix,
      requestedMode: "full_auto",
    });
    const degradation = buildDegradedAuditSection({
      matrix,
      eligibility,
      candidatePrsRoutedToHumanQueue: [
        { ticketId: "D1", prNumber: 55, headSha: "d".repeat(40) },
      ],
      notes: ["Running outside Herdr with host-native subagent fallback"],
    });

    const result = await runMultiTicketScheduler({
      runId: "run-sched-degraded",
      specId: "spec-degraded",
      specTitle: "Degraded transport scheduler run",
      acceptanceCriteria: [{ id: "AC-1", description: "Candidate PR routed" }],
      baseBranch: "main",
      initialBaseSha: "a".repeat(40),
      degradation,
      tickets: [
        {
          ticketId: "D1",
          title: "Deliver candidate PR",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          status: "pending",
        },
      ],
      executeTicket: () => ({
        status: "routed_human",
        reason: eligibility.reason,
        recoveryEntryPoint: "Merge PR #55 via Human Queue",
        prNumber: 55,
      }),
    });

    assertDefined(result.auditDigest.degradation);
    assert.equal(result.auditDigest.degradation.degraded, true);
    assert.equal(result.auditDigest.degradation.transportMode, "host-native-subagent");
    assert.equal(result.auditDigest.degradation.host, "claude-code");
    assert.equal(result.auditDigest.degradation.effectiveLandingMode, "candidate_pr_only");
    assert.match(result.auditDigestMarkdown, /## Transport Mode & Degradation Summary/);
    assert.match(result.auditDigestMarkdown, /PR #55/);
  });

  it("includes ready-for-human pending tickets, wontfix tickets (and downstream blocked impact), and closed_unverified tickets in Audit Digest humanQueue without dispatching them", async () => {
    const dispatched: string[] = [];
    const result = await runMultiTicketScheduler({
      runId: "run-hq-completeness",
      specId: "spec-hq",
      specTitle: "Human Queue Completeness",
      acceptanceCriteria: [
        { id: "AC-1", description: "Automatable slice" },
        { id: "AC-2", description: "Human labeled pending task" },
        { id: "AC-3", description: "Wontfix upstream blocking downstream" },
        { id: "AC-4", description: "Pending wontfix labeled ticket" },
        { id: "AC-5", description: "Closed unverified ticket" },
      ],
      baseBranch: "main",
      initialBaseSha: "a".repeat(40),
      tickets: [
        {
          ticketId: "AUTO-1",
          title: "Automatable slice",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-1"],
          status: "pending",
        },
        {
          ticketId: "HUMAN-PENDING",
          title: "Manual vault cutover",
          labels: [TICKET_TYPE_LABEL, HUMAN_QUEUE_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-2"],
          status: "pending",
        },
        {
          ticketId: "WONTFIX-UP",
          title: "Retired legacy migration",
          labels: [TICKET_TYPE_LABEL, WONTFIX_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-3"],
          status: "wontfix",
        },
        {
          ticketId: "BLOCKED-BY-WONTFIX",
          title: "Downstream stuck behind wontfix",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: ["WONTFIX-UP"],
          acceptanceCriteriaIds: ["AC-3"],
          status: "pending",
        },
        {
          ticketId: "WONTFIX-LABELED-PENDING",
          title: "Pending ticket carrying wontfix label",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL, WONTFIX_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-4"],
          status: "pending",
        },
        {
          ticketId: "CLOSED-UNVERIFIED",
          title: "Closed without verified landedSha",
          labels: [TICKET_TYPE_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-5"],
          status: "closed_unverified",
        },
        {
          ticketId: "DANGLING-UPSTREAM",
          title: "Blocked by missing external ticket",
          labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
          blockedBy: ["EXT-MISSING-99"],
          acceptanceCriteriaIds: ["AC-5"],
          status: "pending",
        },
      ],
      executeTicket: (ticket) => {
        dispatched.push(ticket.ticketId);
        return {
          status: "merged",
          prNumber: 501,
          headSha: "1".repeat(40),
          landedSha: "2".repeat(40),
          reviewSummary: "PASS",
          verificationSummary: "PASS",
        };
      },
    });

    assert.deepEqual(dispatched, ["AUTO-1"]);
    assert.equal(result.specClosed, false);
    assert.equal(result.specStatus, "open_awaiting_human");

    const queue = result.auditDigest.humanQueue;
    const wontfixUp = queue.find((item) => item.itemId === "WONTFIX-UP");
    assertDefined(wontfixUp, "Expected wontfix upstream ticket in humanQueue");
    assert.equal(wontfixUp.blockingImpact, 1);
    assert.deepEqual(wontfixUp.blockedTicketIds, ["BLOCKED-BY-WONTFIX"]);
    assert.match(wontfixUp.reason, /wontfix/i);
    assert.match(wontfixUp.reason, /BLOCKED-BY-WONTFIX/);
    assert.match(wontfixUp.recoveryEntryPoint, /waiver|dependencies/i);

    // Impact-sorted: WONTFIX-UP (blocks 1 downstream) ranks before zero-impact items
    assert.equal(queue[0]?.itemId, "WONTFIX-UP");

    const humanPending = queue.find((item) => item.itemId === "HUMAN-PENDING");
    assertDefined(humanPending, "Expected ready-for-human pending ticket in humanQueue");
    assert.equal(humanPending.category, "inherent_human");
    assert.equal(humanPending.blockingImpact, 0);

    const wontfixLabeled = queue.find((item) => item.itemId === "WONTFIX-LABELED-PENDING");
    assertDefined(wontfixLabeled, "Expected wontfix-labeled pending ticket in humanQueue");
    assert.match(wontfixLabeled.reason, /wontfix/i);

    const closedUnverified = queue.find((item) => item.itemId === "CLOSED-UNVERIFIED");
    assertDefined(closedUnverified, "Expected closed_unverified ticket in humanQueue");
    assert.match(closedUnverified.reason, /unverified|proof/i);

    const dangling = queue.find((item) => item.itemId === "DANGLING-UPSTREAM");
    assertDefined(dangling, "Expected ticket with missing upstream in humanQueue");
    assert.match(dangling.reason, /EXT-MISSING-99/);
  });

  it("atomically persists redacted audit-digest.json when controlPlane is provided and preserves prNumber on cli_capability breakers", async () => {
    const stateRoot = makeTempStateRoot();
    try {
      const controlPlane = openRunControlPlane({
        runId: "run-persist-digest",
        stateRoot,
        now: () => "2026-12-04T19:00:00.000Z",
      });
      controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

      const result = await runMultiTicketScheduler({
        runId: "run-persist-digest",
        specId: "spec-persist",
        specTitle: "Persist Audit Digest",
        acceptanceCriteria: [{ id: "AC-1", description: "Verify capability breaker PR & persistence" }],
        baseBranch: "main",
        initialBaseSha: "a".repeat(40),
        controlPlane,
        expectedEpoch: 1,
        roleRoutings: [{ role: "Verifier", primaryCli: "grok" }],
        now: () => "2026-12-04T19:05:00.000Z",
        tickets: [
          {
            ticketId: "CAP-PR",
            title: "Hits unfallbackable Verifier breaker with candidate PR",
            labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
            blockedBy: [],
            acceptanceCriteriaIds: ["AC-1"],
            requiredRoles: ["Verifier"],
            status: "pending",
          },
        ],
        executeTicket: () => ({
          status: "circuit_breaker",
          breaker: {
            id: "cb-grok-pr",
            scope: "cli_capability",
            code: "cli_binary_broken",
            cli: "grok",
            tier: "primary",
            role: "Verifier",
            reason: "grok failed with token ghp_secret1234567890 at /Users/alice/repo",
            triggeredAt: "2026-12-04T19:04:00.000Z",
          },
          recoveryEntryPoint: "Inspect PR #777 and restore grok",
          prNumber: 777,
        }),
      });

      const capTicket = result.tickets.find((t) => t.ticketId === "CAP-PR");
      assert.equal(capTicket?.status, "circuit_breaker");
      assert.equal(capTicket?.prNumber, 777);
      const capHq = result.auditDigest.humanQueue.find((h) => h.itemId === "CAP-PR");
      assert.equal(capHq?.category, "cli_capability_blocked");

      const expectedDigestFile = controlPlane.inspect.paths.auditDigestFile;
      assert.equal(result.auditDigestPath, expectedDigestFile);
      assert.equal(existsSync(expectedDigestFile), true);

      const rawText = readFileSync(expectedDigestFile, "utf8");
      assert.equal(rawText.includes("ghp_secret1234567890"), false);
      assert.equal(rawText.includes("/Users/alice"), false);

      const loaded = loadAuditDigestFile(expectedDigestFile);
      assert.equal(loaded.ok, true);
      if (loaded.ok) {
        assert.equal(loaded.digest.runId, "run-persist-digest");
        assert.equal(loaded.digest.specId, "spec-persist");
        assert.equal(loaded.digest.humanQueue[0]?.itemId, "CAP-PR");
        assert.equal(loaded.digest.humanQueue[0]?.category, "cli_capability_blocked");
      }

      // Paused run refuses to overwrite audit-digest.json under ActiveLease
      const pausedPlane = openRunControlPlane({
        runId: "run-paused-no-digest",
        stateRoot,
        now: () => "2026-12-04T19:10:00.000Z",
      });
      pausedPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
      pausedPlane.lifecycle.humanPause.begin({
        expectedEpoch: 1,
        message: "pause before digest",
        baseline: {
          specId: "spec-paused",
          specSnapshotHash: "a".repeat(64),
          baseBranch: "main",
          baseSha: "a".repeat(40),
          tickets: [],
        },
      });
      const pausedRes = await runMultiTicketScheduler({
        runId: "run-paused-no-digest",
        specId: "spec-paused",
        specTitle: "Paused Digest Guard",
        acceptanceCriteria: [{ id: "AC-1", description: "guard" }],
        baseBranch: "main",
        initialBaseSha: "a".repeat(40),
        controlPlane: pausedPlane,
        expectedEpoch: 1,
        tickets: [],
        executeTicket: () => ({
          status: "merged",
          prNumber: 1,
          headSha: "b".repeat(40),
          landedSha: "b".repeat(40),
          reviewSummary: "ok",
          verificationSummary: "ok",
        }),
      });
      assert.equal(pausedRes.auditDigestPath, undefined);
      assert.equal(existsSync(pausedPlane.inspect.paths.auditDigestFile), false);

      // Stale Lease Epoch throws StaleLeaseEpochError without clobbering audit-digest.json
      const stalePlane = openRunControlPlane({
        runId: "run-stale-no-digest",
        stateRoot,
        now: () => "2026-12-04T19:15:00.000Z",
      });
      stalePlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
      await assert.rejects(
        () =>
          runMultiTicketScheduler({
            runId: "run-stale-no-digest",
            specId: "spec-stale",
            specTitle: "Stale Digest Guard",
            acceptanceCriteria: [{ id: "AC-1", description: "guard" }],
            baseBranch: "main",
            initialBaseSha: "a".repeat(40),
            controlPlane: stalePlane,
            expectedEpoch: 1,
            tickets: [
              {
                ticketId: "STALE-1",
                title: "Bumps epoch mid-flight",
                labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
                blockedBy: [],
                acceptanceCriteriaIds: ["AC-1"],
                status: "pending",
              },
            ],
            executeTicket: () => {
              stalePlane.lifecycle.bumpLeaseEpoch({
                expectedCurrentEpoch: 1,
                nextHolderId: "coord-secondary",
                tier: "secondary",
              });
              return {
                status: "merged",
                prNumber: 9,
                headSha: "c".repeat(40),
                landedSha: "c".repeat(40),
                reviewSummary: "ok",
                verificationSummary: "ok",
              };
            },
          }),
        StaleLeaseEpochError,
      );
      assert.equal(existsSync(stalePlane.inspect.paths.auditDigestFile), false);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
