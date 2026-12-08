import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildAuditDigest,
  type BuildAuditDigestInput,
  buildDegradedAuditSection,
  deliverAuditDigestAndNotify,
  formatAuditDigestMarkdown,
  loadAuditDigestFile,
} from "../src/audit/digest.ts";
import { resolveCapabilityMatrixFromContext } from "../src/dispatch/role-dispatch.ts";
import { evaluateAutoMergeLockPolicy } from "../src/domain/landing-policy.ts";
import { requestHumanPause } from "../src/orchestrator/pause-resume.ts";
import {
  fetchAllPaginatedIssues,
  type RoleCapabilityRouting,
  runSpecOrchestrator,
  type SchedulerTicketNode,
  SchedulerValidationError,
  type TicketExecutionContext,
  type TicketLandingInput,
  type TicketLandingOutcome,
  type TicketPhase1Outcome,
} from "../src/orchestrator/scheduler.ts";
import {
  computeSpecSnapshotHash,
  type FrozenRunSnapshot,
} from "../src/preflight/gate.ts";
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

const DEFAULT_BASE_SHA = "0000000000000000000000000000000000000000";

function makeOrchestratorSnapshot(
  overrides: Partial<FrozenRunSnapshot> = {},
): FrozenRunSnapshot {
  return {
    schemaVersion: 1,
    snapshotHash: "a".repeat(64),
    frozenAt: "2026-12-04T16:00:00.000Z",
    repoId: "x9ggg/linear-mode",
    baseBranch: "main",
    baseSha: DEFAULT_BASE_SHA,
    specId: "spec-1",
    specSnapshotHash: computeSpecSnapshotHash("# Spec\nAutonomous delivery\n"),
    executionMode: "full_auto",
    integrationBranchMode: "per_ticket_pr",
    degraded: false,
    degradedReasons: [],
    authorizedWrites: ["push_branch", "create_pr", "comment_pr", "merge_pr"],
    effectiveRedLine: {
      categoryRules: {
        auth_permissions_secrets: "require_spec",
        destructive_db_migration: "require_spec",
        production_deploy_pipeline: "require_spec",
        breaking_external_api: "require_spec",
        new_paid_dependency: "require_spec",
      },
      absoluteProtectedPaths: [],
      customRules: {},
      blockWorkflowChanges: true,
    },
    confirmedRedLineRelaxations: [],
    budgets: {
      runWallClockMs: 600_000,
      ticketWallClockMs: 300_000,
      maxSubagentSpawns: 30,
      maxFixRounds: 3,
    },
    skillSnapshot: [],
    modelSnapshot: [],
    blockedCapabilities: [],
    ...overrides,
  };
}

function makePendingNode(
  ticketId: string,
  overrides: Partial<SchedulerTicketNode> = {},
): SchedulerTicketNode {
  return {
    ticketId,
    title: `Ticket ${ticketId}`,
    labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL],
    blockedBy: [],
    acceptanceCriteriaIds: ["AC-1"],
    status: "pending",
    ...overrides,
  };
}

function allocateTmpWorktree(input: { readonly ticketId: string }) {
  return {
    worktreePath: `/tmp/wt-sched/${input.ticketId}`,
    branchName: `ticket/${input.ticketId}`,
  };
}

function makeReadyToLandOutcome(
  ctx: TicketExecutionContext,
  prNumber: number,
  headSha = "1".repeat(40),
): TicketPhase1Outcome {
  return {
    status: "ready_to_land",
    prNumber,
    targetBranch: ctx.targetBranch,
    headBranch: ctx.worktree.branchName,
    headSha,
    reviewSummary: "All seats PASS",
    verificationSummary: "Clean checkout PASS",
  };
}

function makeMergedLandingOutcome(
  input: TicketLandingInput,
  landedSha = "2".repeat(40),
): TicketLandingOutcome {
  return {
    status: "merged",
    prNumber: input.prNumber,
    landedSha,
  };
}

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

  it("never unlocks downstream Ticket C when upstream B is wontfix, unverified, queued, human-queued, or halted, and ignores spec/pre-halted/blocked nodes", async () => {
    const baseTicketC = makePendingNode("C", {
      title: "Downstream C",
      blockedBy: ["B"],
      acceptanceCriteriaIds: ["AC-3"],
    });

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
      const res = await runSpecOrchestrator({
        runId: "run-dep-lock",
        snapshot: makeOrchestratorSnapshot(),
        specTitle: "Dependency Lock Check",
        acceptanceCriteria: [{ id: "AC-3", description: "Downstream C" }],
        tickets: [
          upstreamB,
          baseTicketC,
          makePendingNode("SPEC-BODY", {
            body: formatSpecTypeMarker("spec-1"),
            labels: [AGENT_READY_LABEL],
            acceptanceCriteriaIds: [],
          }),
          makePendingNode("HALT-BY-STATE"),
          makePendingNode("HALT-BY-STATUS", { status: "circuit_breaker" }),
          makePendingNode("HUMAN-BY-LABEL", { labels: [TICKET_TYPE_LABEL, HUMAN_QUEUE_LABEL] }),
          makePendingNode("HUMAN-BY-STATUS", { labels: [TICKET_TYPE_LABEL], status: "human_queue" }),
          makePendingNode("CAP-BLOCKED", { requiredRoles: ["Verifier"] }),
        ],
        roleRoutings: [{ role: "Verifier", primaryCli: "grok" }],
        initialBreakerState: {
          runHalted: false,
          haltedTicketIds: ["HALT-BY-STATE"],
          disabledCapabilities: [{ cli: "grok", reason: "down" }],
          events: [],
        },
        allocateWorktree: allocateTmpWorktree,
        executeTicket: (ticket) => {
          throw new Error(`Unexpected dispatch of ${ticket.ticketId} for "${upstreamB.title}"`);
        },
        landTicket: () => {
          throw new Error("Unexpected landTicket");
        },
      });
      assert.deepEqual(
        res.dispatchedTicketIds,
        [],
        `Downstream C must NOT unlock for "${upstreamB.title}"`,
      );
      assert.equal(res.specClosed, false);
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
      const res = await runSpecOrchestrator({
        runId: "run-dep-unlock",
        snapshot: makeOrchestratorSnapshot(),
        specTitle: "Dependency Unlock Check",
        acceptanceCriteria: [
          { id: "AC-2", description: "Upstream" },
          { id: "AC-3", description: "Downstream" },
        ],
        tickets: [upstreamB, baseTicketC],
        allocateWorktree: allocateTmpWorktree,
        executeTicket: (_t, ctx) => makeReadyToLandOutcome(ctx, 200),
        landTicket: (input) => makeMergedLandingOutcome(input),
        runCrossTicketAcceptance: (input) => ({
          integratedBaseSha: input.integratedBaseSha,
          passed: true,
          verifiedAt: "2026-12-04T16:00:00Z",
          criteriaEvidence: input.acceptanceCriteria.map((c) => ({
            criterionId: c.id,
            passed: true,
            evidenceRef: `ev/${c.id}.log`,
            summary: "ok",
          })),
        }),
      });
      assert.deepEqual(res.dispatchedTicketIds, ["C"]);
      assert.equal(res.specClosed, true);
    }
  });

  it("validates upfront orchestrator options via SchedulerValidationError before any dispatch or side effect", async () => {
    const baseOpts = {
      runId: "run-val",
      snapshot: makeOrchestratorSnapshot(),
      specTitle: "Valid Spec",
      acceptanceCriteria: [{ id: "AC-1", description: "One" }],
      tickets: [makePendingNode("V-1")],
      allocateWorktree: () => {
        throw new Error("Should not allocate on validation failure");
      },
      executeTicket: () => {
        throw new Error("Should not execute on validation failure");
      },
      landTicket: () => {
        throw new Error("Should not land on validation failure");
      },
    };

    const invalidCases = [
      { ...baseOpts, runId: "  " },
      { ...baseOpts, specTitle: "" },
      { ...baseOpts, snapshot: makeOrchestratorSnapshot({ specId: " " }) },
      { ...baseOpts, snapshot: makeOrchestratorSnapshot({ baseBranch: "" }) },
      { ...baseOpts, initialBaseSha: "not-a-sha" },
      { ...baseOpts, snapshot: makeOrchestratorSnapshot({ maxParallelTickets: 0 }) },
      { ...baseOpts, maxRequeuePerTicket: 0 },
      { ...baseOpts, tickets: [makePendingNode("DUP"), makePendingNode("DUP")] },
    ];
    for (const bad of invalidCases) {
      await assert.rejects(() => runSpecOrchestrator(bad), SchedulerValidationError);
    }

    const stateRoot = makeTempStateRoot();
    try {
      const controlPlane = openRunControlPlane({
        runId: "run-val-cp",
        stateRoot,
        now: () => "2026-12-04T16:00:00Z",
      });
      controlPlane.lifecycle.init({ holderId: "coord", tier: "primary" });
      await assert.rejects(
        () => runSpecOrchestrator({ ...baseOpts, controlPlane }),
        SchedulerValidationError,
      );
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});

describe("Multi-Ticket Push-Right Spec Orchestrator, 3-Tier Circuit Breaker & Spec Closeout", () => {
  it("runs 4-ticket DAG (A and D land, B -> Human Queue / breaker, C blocked by B), keeps Spec OPEN, emits redacted Digest + Herdr notification, then finishes C and closes Spec after B lands + cross-ticket acceptance passes", async () => {
    const { transport, control } = createInMemoryTransport();
    const specCriteria = [
      { id: "AC-A", description: "Slice A behavior" },
      { id: "AC-B", description: "Slice B behavior" },
      { id: "AC-C", description: "Slice C behavior" },
      { id: "AC-D", description: "Slice D behavior" },
    ] as const;

    const initialTickets: readonly SchedulerTicketNode[] = [
      makePendingNode("A", { issueNumber: 11, title: "Prefix-safe A", acceptanceCriteriaIds: ["AC-A"] }),
      makePendingNode("B", { issueNumber: 12, title: "Risky B (blocks C)", acceptanceCriteriaIds: ["AC-B"] }),
      makePendingNode("C", { issueNumber: 13, title: "Dependent C (blocked by B)", blockedBy: ["B"], acceptanceCriteriaIds: ["AC-C"] }),
      makePendingNode("D", { issueNumber: 14, title: "Independent D", acceptanceCriteriaIds: ["AC-D"] }),
    ];

    let specCloseCalls = 0;
    let acceptanceCalls = 0;

    // Pass 1: A and D merge; B triggers Ticket-level Circuit Breaker; C must NOT be dispatched; Spec stays OPEN
    const pass1 = await runSpecOrchestrator({
      runId: "run-dag-4",
      snapshot: makeOrchestratorSnapshot({ baseSha: "0000000aaaa" }),
      specTitle: "4-Ticket Push-Right Spec",
      acceptanceCriteria: specCriteria,
      tickets: initialTickets,
      notifier: transport,
      now: () => "2026-12-04T16:00:00.000Z",
      allocateWorktree: allocateTmpWorktree,
      executeTicket: (ticket, ctx) => {
        if (ticket.ticketId === "A") {
          return {
            status: "ready_to_land",
            prNumber: 101,
            targetBranch: ctx.targetBranch,
            headBranch: ctx.worktree.branchName,
            headSha: "1111111aaaa",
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
            status: "ready_to_land",
            prNumber: 104,
            targetBranch: ctx.targetBranch,
            headBranch: ctx.worktree.branchName,
            headSha: "4444444dddd",
            reviewSummary: "D blind review PASS",
            verificationSummary: "D clean checkout PASS",
          };
        }
        throw new Error(`Unexpected dispatch of ${ticket.ticketId}`);
      },
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        landedSha: input.ticket.ticketId === "A" ? "aaaa1111111" : "dddd4444444",
      }),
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
    assert.equal(pass1.mainBranchMerged, false);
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

    const pass2 = await runSpecOrchestrator({
      runId: "run-dag-4-resume",
      snapshot: makeOrchestratorSnapshot({ baseSha: "bbbb2222222" }),
      specTitle: "4-Ticket Push-Right Spec",
      acceptanceCriteria: specCriteria,
      tickets: resumedTickets,
      notifier: transport,
      now: () => "2026-12-04T16:30:00.000Z",
      allocateWorktree: allocateTmpWorktree,
      executeTicket: (ticket, ctx) => {
        assert.equal(ticket.ticketId, "C");
        return {
          status: "ready_to_land",
          prNumber: 103,
          targetBranch: ctx.targetBranch,
          headBranch: ctx.worktree.branchName,
          headSha: "3333333cccc",
          reviewSummary: "C blind review PASS",
          verificationSummary: "C clean checkout PASS",
        };
      },
      landTicket: (input) => ({
        status: "merged",
        prNumber: input.prNumber,
        landedSha: "cccc3333333",
      }),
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
    assert.equal(pass2.mainBranchMerged, true);
    assert.equal(pass2.specStatus, "closed_accepted");
    assert.equal(pass2.auditDigest.specClosed, true);
    assert.equal(pass2.auditDigest.specAcceptance?.integratedBaseSha, "cccc3333333");
    assert.equal(pass2.auditDigest.specAcceptance?.verifiedCriteriaCount, 4);
    assert.equal(control.getNotifications().length, 2);
    assert.equal(control.getNotifications()[1]?.sound, "done");
  });

  it("enforces all 3 Circuit Breaker scopes: ticket isolates subgraph, cli_capability falls back or blocks unfallbackable role, and run halts all external side effects immediately", async () => {
    const roleRoutings: readonly RoleCapabilityRouting[] = [
      { role: "Implementer", primaryCli: "codex", secondaryCli: "claude" },
      { role: "Verifier", primaryCli: "grok" },
    ];

    const fallbackAttempts: string[] = [];
    const cliCapResult = await runSpecOrchestrator({
      runId: "run-cb-cli",
      snapshot: makeOrchestratorSnapshot({ specId: "spec-cb", baseSha: "aaaa0000" }),
      specTitle: "CLI Capability Circuit Breaker",
      acceptanceCriteria: [
        { id: "AC-1", description: "T1" },
        { id: "AC-2", description: "T2" },
        { id: "AC-3", description: "T3" },
      ],
      roleRoutings,
      tickets: [
        makePendingNode("T1", { title: "Needs Implementer (has fallback)", acceptanceCriteriaIds: ["AC-1"], requiredRoles: ["Implementer"] }),
        makePendingNode("T2", { title: "Needs Verifier (no fallback)", acceptanceCriteriaIds: ["AC-2"], requiredRoles: ["Verifier"] }),
        makePendingNode("T3", { title: "Unrelated ticket using Implementer secondary", acceptanceCriteriaIds: ["AC-3"], requiredRoles: ["Implementer"] }),
      ],
      allocateWorktree: allocateTmpWorktree,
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
        return makeReadyToLandOutcome(ctx, ticket.ticketId === "T1" ? 201 : 203, "11112222");
      },
      landTicket: (input) => makeMergedLandingOutcome(
        input,
        input.ticket.ticketId === "T1" ? "bbbb1111" : "cccc3333",
      ),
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

    // Whole-CLI disable (tier omitted) disables both primary and secondary when same CLI
    const wholeCliDispatched: string[] = [];
    const wholeCliResult = await runSpecOrchestrator({
      runId: "run-cb-whole-cli",
      snapshot: makeOrchestratorSnapshot({ specId: "spec-whole-cli", baseSha: "aaaa0000" }),
      specTitle: "Whole CLI Disable",
      acceptanceCriteria: [{ id: "AC-1", description: "One" }],
      roleRoutings: [{ role: "Verifier", primaryCli: "grok", secondaryCli: "grok" }],
      tickets: [
        makePendingNode("W1", { requiredRoles: ["Verifier"] }),
        makePendingNode("W2", { requiredRoles: ["Verifier"] }),
      ],
      allocateWorktree: allocateTmpWorktree,
      executeTicket: (ticket) => {
        wholeCliDispatched.push(ticket.ticketId);
        return {
          status: "circuit_breaker",
          breaker: {
            id: "cb-grok-all",
            scope: "cli_capability",
            code: "binary_removed",
            cli: "grok",
            reason: "grok uninstalled",
            triggeredAt: "2026-12-04T17:05:00.000Z",
          },
          recoveryEntryPoint: "Install grok",
        };
      },
      landTicket: () => {
        throw new Error("Should not land");
      },
    });
    assert.deepEqual(wholeCliDispatched, ["W1"]);
    assert.equal(wholeCliResult.tickets.find((t) => t.ticketId === "W1")?.status, "circuit_breaker");
    assert.equal(
      wholeCliResult.auditDigest.humanQueue.find((h) => h.itemId === "W2")?.category,
      "cli_capability_blocked",
    );

    // Run-level Circuit Breaker: global credential breach immediately halts ALL new dispatches and external side effects!
    const dispatchedAfterRunBreaker: string[] = [];
    let specClosedOnRunBreaker = false;
    const runBreakerResult = await runSpecOrchestrator({
      runId: "run-cb-global",
      snapshot: makeOrchestratorSnapshot({ specId: "spec-global", baseSha: "aaaa0000" }),
      specTitle: "Run-level Circuit Breaker",
      acceptanceCriteria: [
        { id: "AC-1", description: "First" },
        { id: "AC-2", description: "Second" },
      ],
      tickets: [
        makePendingNode("R1", { title: "Hits global auth breach", acceptanceCriteriaIds: ["AC-1"] }),
        makePendingNode("R2", { title: "Must never run after global halt", acceptanceCriteriaIds: ["AC-2"] }),
      ],
      allocateWorktree: allocateTmpWorktree,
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
      landTicket: () => {
        throw new Error("Must not land on run breaker");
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
  });

  it("handles investigation closures, routed_human outcomes, pre-blocked capability/human items, initial runHalted state, and omitted closeSpecIssue", async () => {
    const roleRoutings: readonly RoleCapabilityRouting[] = [
      { role: "Verifier", primaryCli: "grok" },
    ];

    const mixed = await runSpecOrchestrator({
      runId: "run-mixed",
      snapshot: makeOrchestratorSnapshot({ specId: "spec-mixed", baseSha: "aaaa1111" }),
      specTitle: "Mixed outcomes",
      acceptanceCriteria: [
        { id: "AC-1", description: "Investigation" },
        { id: "AC-2", description: "Follow-up" },
        { id: "AC-3", description: "Routed human" },
      ],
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
        makePendingNode("INV", { title: "Research spike", acceptanceCriteriaIds: ["AC-1"], requiredRoles: ["Researcher"] }),
        makePendingNode("AFTER-INV", { title: "Uses investigation findings", blockedBy: ["INV"], acceptanceCriteriaIds: ["AC-2"], requiredRoles: ["Implementer"] }),
        makePendingNode("ROUTE-1", { title: "Routed human with defaults", acceptanceCriteriaIds: ["AC-3"], requiredRoles: ["Implementer"] }),
        makePendingNode("ROUTE-2", { title: "Routed human with PR and summaries", acceptanceCriteriaIds: ["AC-3"], requiredRoles: ["Implementer"] }),
        {
          ticketId: "PRE-HUMAN",
          title: "Pre-existing human_queue without custom reason",
          labels: [TICKET_TYPE_LABEL, HUMAN_QUEUE_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-3"],
          status: "human_queue",
        },
        makePendingNode("PRE-CAP-BLOCKED", { title: "Pre-blocked by Verifier capability", acceptanceCriteriaIds: ["AC-3"], requiredRoles: ["Verifier"] }),
        makePendingNode("BREAKER-NO-ROLES", { title: "Hits ticket breaker without PR", acceptanceCriteriaIds: ["AC-3"], requiredRoles: ["Implementer"] }),
      ],
      allocateWorktree: allocateTmpWorktree,
      executeTicket: (ticket, ctx) => {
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
          return makeReadyToLandOutcome(ctx, 301, "1111aaaa");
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
      landTicket: (input) => makeMergedLandingOutcome(input, "2222bbbb"),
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
    const preHalted = await runSpecOrchestrator({
      runId: "run-prehalted",
      snapshot: makeOrchestratorSnapshot({ specId: "spec-prehalted", baseSha: "aaaa1111" }),
      specTitle: "Pre-halted run",
      acceptanceCriteria: [{ id: "AC-1", description: "One" }],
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
        makePendingNode("PENDING", { title: "Still pending" }),
      ],
      allocateWorktree: allocateTmpWorktree,
      executeTicket: () => {
        throw new Error("Must not execute any ticket when runHalted is true");
      },
      landTicket: () => {
        throw new Error("Must not land any ticket when runHalted is true");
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
    const noCloseHook = await runSpecOrchestrator({
      runId: "run-no-hook",
      snapshot: makeOrchestratorSnapshot({ specId: "spec-no-hook", baseSha: "aaaa1111" }),
      specTitle: "No close hook",
      acceptanceCriteria: [{ id: "AC-1", description: "One" }],
      tickets: [makePendingNode("ONLY", { title: "Only ticket" })],
      allocateWorktree: allocateTmpWorktree,
      executeTicket: (_t, ctx) => makeReadyToLandOutcome(ctx, 401, "11112222"),
      landTicket: (input) => makeMergedLandingOutcome(input, "bbbb2222"),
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

  it("refuses to close parent Spec when tickets or human items remain, acceptance report is missing/failed, SHA drifted, or any criterion lacks evidence", async () => {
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

    let closeCalls = 0;
    const baseOpts = {
      runId: "run-closeout-fail",
      snapshot: makeOrchestratorSnapshot({ specId: "spec-close-fail", baseSha: "aaaa1111" }),
      specTitle: "Closeout Failure Checks",
      acceptanceCriteria: criteria,
      allocateWorktree: allocateTmpWorktree,
      executeTicket: (_t: SchedulerTicketNode, ctx: TicketExecutionContext) =>
        makeReadyToLandOutcome(ctx, 11),
      landTicket: (input: TicketLandingInput) => makeMergedLandingOutcome(input, "aaaa1111"),
      closeSpecIssue: () => {
        closeCalls += 1;
      },
    };

    const incompleteTicket = await runSpecOrchestrator({
      ...baseOpts,
      tickets: [
        completedTicket,
        {
          ticketId: "B",
          title: "Still human_queue",
          labels: [TICKET_TYPE_LABEL, HUMAN_QUEUE_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-2"],
          status: "human_queue",
        },
      ],
    });
    assert.equal(incompleteTicket.closeout.canCloseSpec, false);
    assert.equal(incompleteTicket.closeout.reason, "incomplete_deliverables");
    assert.deepEqual(incompleteTicket.closeout.incompleteTicketIds, ["B"]);
    assert.deepEqual(incompleteTicket.closeout.incompleteHumanItemIds, []);

    const missingHumanItem = await runSpecOrchestrator({
      ...baseOpts,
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
      runCrossTicketAcceptance: () => {
        throw new Error("Must not run acceptance while human item incomplete");
      },
    });
    assert.equal(missingHumanItem.closeout.canCloseSpec, false);
    assert.equal(missingHumanItem.closeout.reason, "incomplete_deliverables");
    assert.deepEqual(missingHumanItem.closeout.incompleteHumanItemIds, ["HQ-1"]);

    const missingReport = await runSpecOrchestrator({
      ...baseOpts,
      tickets: [completedTicket],
    });
    assert.equal(missingReport.closeout.canCloseSpec, false);
    assert.equal(missingReport.closeout.reason, "missing_cross_ticket_acceptance");
    assert.equal(
      missingReport.auditDigest.humanQueue.find(
        (h) => h.itemId === "spec-acceptance:spec-close-fail",
      )?.category,
      "acceptance_pending",
    );

    const shaMismatch = await runSpecOrchestrator({
      ...baseOpts,
      tickets: [completedTicket],
      runCrossTicketAcceptance: () => ({
        integratedBaseSha: "bbbb2222",
        passed: true,
        verifiedAt: "2026-12-04T18:00:00.000Z",
        criteriaEvidence: [
          { criterionId: "AC-1", passed: true, evidenceRef: "e1", summary: "ok" },
          { criterionId: "AC-2", passed: true, evidenceRef: "e2", summary: "ok" },
        ],
      }),
    });
    assert.equal(shaMismatch.closeout.canCloseSpec, false);
    assert.equal(shaMismatch.closeout.reason, "integrated_base_sha_mismatch");

    const failedAcceptance = await runSpecOrchestrator({
      ...baseOpts,
      tickets: [completedTicket],
      runCrossTicketAcceptance: () => ({
        integratedBaseSha: "aaaa1111",
        passed: false,
        verifiedAt: "2026-12-04T18:00:00.000Z",
        criteriaEvidence: [
          { criterionId: "AC-1", passed: true, evidenceRef: "e1", summary: "ok" },
          { criterionId: "AC-2", passed: true, evidenceRef: "e2", summary: "ok" },
        ],
      }),
    });
    assert.equal(failedAcceptance.closeout.canCloseSpec, false);
    assert.equal(failedAcceptance.closeout.reason, "cross_ticket_acceptance_failed");
    assert.equal(
      failedAcceptance.auditDigest.humanQueue.find(
        (h) => h.itemId === "spec-acceptance:spec-close-fail",
      )?.category,
      "acceptance_pending",
    );

    const missingCriterionEvidence = await runSpecOrchestrator({
      ...baseOpts,
      tickets: [completedTicket],
      runCrossTicketAcceptance: () => ({
        integratedBaseSha: "aaaa1111",
        passed: true,
        verifiedAt: "2026-12-04T18:00:00.000Z",
        criteriaEvidence: [
          { criterionId: "AC-1", passed: true, evidenceRef: "e1", summary: "ok" },
          { criterionId: "AC-2", passed: true, evidenceRef: "   ", summary: "blank ref" },
        ],
      }),
    });
    assert.equal(missingCriterionEvidence.closeout.canCloseSpec, false);
    assert.equal(missingCriterionEvidence.closeout.reason, "missing_criterion_evidence");
    assert.deepEqual(missingCriterionEvidence.closeout.missingCriteriaIds, ["AC-2"]);
    assert.match(
      missingCriterionEvidence.auditDigest.humanQueue.find(
        (h) => h.itemId === "spec-acceptance:spec-close-fail",
      )?.reason ?? "",
      /AC-2/,
    );
    assert.equal(closeCalls, 0);
  });

  it("halts frontier dispatch and closeout immediately when paused or inactive via controlPlane without closing Spec", async () => {
    const stateRoot = makeTempStateRoot();
    try {
      const controlPlane = openRunControlPlane({
        runId: "run-sched-paused",
        stateRoot,
        now: () => "2026-12-04T18:10:00.000Z",
      });
      controlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

      // 1. Pre-paused controlPlane -> dispatches 0 tickets and surfaces pause item in Human Queue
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

      const prePaused = await runSpecOrchestrator({
        runId: "run-sched-paused",
        snapshot: makeOrchestratorSnapshot({ specId: "spec-pause", baseSha: "1".repeat(40) }),
        specTitle: "Paused Spec",
        acceptanceCriteria: [{ id: "AC-1", description: "One" }],
        controlPlane,
        expectedEpoch: 1,
        tickets: [makePendingNode("P1", { title: "Should not run while paused" })],
        allocateWorktree: allocateTmpWorktree,
        executeTicket: () => {
          throw new Error("Must not dispatch tickets while paused");
        },
        landTicket: () => {
          throw new Error("Must not land while paused");
        },
      });

      assert.equal(prePaused.pausedDuringRun, true);
      assert.equal(prePaused.externalSideEffectsHalted, true);
      assert.deepEqual(prePaused.dispatchedTicketIds, []);
      assert.equal(prePaused.specClosed, false);
      assert.equal(prePaused.auditDigest.automatableFrontierExhausted, false);
      const prePauseHq = prePaused.auditDigest.humanQueue.find(
        (h) => h.itemId === "pause:run-sched-paused",
      );
      assertDefined(prePauseHq, "Expected pause recovery item in Human Queue");
      assert.deepEqual(prePauseHq.blockedTicketIds, ["P1"]);

      // 2. Mid-run pause via controlPlane after M1 lands -> halts before M2 with M2 in Human Queue
      const midControlPlane = openRunControlPlane({
        runId: "run-sched-mid-pause",
        stateRoot,
        now: () => "2026-12-04T18:11:00.000Z",
      });
      midControlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });

      const midPaused = await runSpecOrchestrator({
        runId: "run-sched-mid-pause",
        snapshot: makeOrchestratorSnapshot({ specId: "spec-pause-mid", baseSha: "1".repeat(40) }),
        specTitle: "Mid-Paused Spec",
        acceptanceCriteria: [
          { id: "AC-1", description: "One" },
          { id: "AC-2", description: "Two" },
        ],
        controlPlane: midControlPlane,
        expectedEpoch: 1,
        tickets: [
          makePendingNode("M1", { title: "First ticket", acceptanceCriteriaIds: ["AC-1"] }),
          makePendingNode("M2", { title: "Second ticket blocked by pause", acceptanceCriteriaIds: ["AC-2"] }),
        ],
        allocateWorktree: allocateTmpWorktree,
        executeTicket: (ticket, ctx) => {
          assert.equal(ticket.ticketId, "M1");
          return makeReadyToLandOutcome(ctx, 301, "a".repeat(40));
        },
        landTicket: async (input) => {
          const outcome = makeMergedLandingOutcome(input, "2".repeat(40));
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
          return outcome;
        },
      });

      assert.equal(midPaused.pausedDuringRun, true);
      assert.equal(midPaused.externalSideEffectsHalted, true);
      assert.deepEqual(midPaused.dispatchedTicketIds, ["M1"]);
      assert.equal(midPaused.tickets.find((t) => t.ticketId === "M2")?.status, "pending");
      assert.deepEqual(
        midPaused.auditDigest.humanQueue.find((h) => h.itemId === "pause:run-sched-mid-pause")
          ?.blockedTicketIds,
        ["M2"],
      );

      // 3. Control-plane pause right as the last ticket finishes skips cross-ticket acceptance & closeSpecIssue
      const tailControlPlane = openRunControlPlane({
        runId: "run-sched-tail-pause",
        stateRoot,
        now: () => "2026-12-04T18:12:00.000Z",
      });
      tailControlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
      let acceptanceCalled = false;
      let closeCalled = false;
      const tailPaused = await runSpecOrchestrator({
        runId: "run-sched-tail-pause",
        snapshot: makeOrchestratorSnapshot({ specId: "spec-pause-tail", baseSha: "1".repeat(40) }),
        specTitle: "Tail-Paused Spec",
        acceptanceCriteria: [{ id: "AC-1", description: "One" }],
        controlPlane: tailControlPlane,
        expectedEpoch: 1,
        tickets: [makePendingNode("L1", { title: "Only ticket" })],
        allocateWorktree: allocateTmpWorktree,
        executeTicket: (_t, ctx) => makeReadyToLandOutcome(ctx, 302, "b".repeat(40)),
        landTicket: async (input) => {
          const outcome = makeMergedLandingOutcome(input, "3".repeat(40));
          await requestHumanPause({
            controlPlane: tailControlPlane,
            expectedEpoch: 1,
            initiator: "human",
            message: "Pause before cross-ticket acceptance",
            baseline: {
              specId: "spec-pause-tail",
              specSnapshotHash: "a".repeat(64),
              baseBranch: "main",
              baseSha: "3".repeat(40),
              tickets: [],
            },
          });
          return outcome;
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
      assert.equal(
        tailPaused.auditDigest.humanQueue.some((h) => h.itemId === "pause:run-sched-tail-pause"),
        true,
      );

      // 4. Control-plane pause DURING cross-ticket acceptance in per_ticket_pr mode fences out closeSpecIssue
      const accPauseControlPlane = openRunControlPlane({
        runId: "run-sched-acc-pause",
        stateRoot,
        now: () => "2026-12-04T18:13:00.000Z",
      });
      accPauseControlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
      let accCloseCalled = false;
      const pausedDuringAcceptance = await runSpecOrchestrator({
        runId: "run-sched-acc-pause",
        snapshot: makeOrchestratorSnapshot({ specId: "spec-pause-acc", baseSha: "1".repeat(40) }),
        specTitle: "Paused During Acceptance Spec",
        acceptanceCriteria: [{ id: "AC-1", description: "One" }],
        controlPlane: accPauseControlPlane,
        expectedEpoch: 1,
        tickets: [makePendingNode("A1", { title: "Completed before acceptance pause" })],
        allocateWorktree: allocateTmpWorktree,
        executeTicket: (_t, ctx) => makeReadyToLandOutcome(ctx, 303, "c".repeat(40)),
        landTicket: (input) => makeMergedLandingOutcome(input, "4".repeat(40)),
        runCrossTicketAcceptance: async (input) => {
          await requestHumanPause({
            controlPlane: accPauseControlPlane,
            expectedEpoch: 1,
            initiator: "human",
            message: "Pause during acceptance before closeSpecIssue",
            baseline: {
              specId: "spec-pause-acc",
              specSnapshotHash: "a".repeat(64),
              baseBranch: "main",
              baseSha: input.integratedBaseSha,
              tickets: [],
            },
          });
          return {
            integratedBaseSha: input.integratedBaseSha,
            passed: true,
            criteriaEvidence: [
              { criterionId: "AC-1", passed: true, evidenceRef: "ev/ac-1", summary: "ok" },
            ],
            verifiedAt: "2026-12-04T18:13:00.000Z",
          };
        },
        closeSpecIssue: () => {
          accCloseCalled = true;
          throw new Error("Must not call closeSpecIssue after run paused during acceptance");
        },
      });
      assert.equal(pausedDuringAcceptance.pausedDuringRun, true);
      assert.equal(pausedDuringAcceptance.externalSideEffectsHalted, true);
      assert.equal(pausedDuringAcceptance.mainBranchMerged, false);
      assert.equal(pausedDuringAcceptance.specClosed, false);
      assert.equal(accCloseCalled, false);
      assert.equal(
        pausedDuringAcceptance.auditDigest.humanQueue.some(
          (h) => h.itemId === "pause:run-sched-acc-pause",
        ),
        true,
      );

      // 5. Non-paused inactive (failed) controlPlane halts before dispatch and populates Human Queue
      const failedControlPlane = openRunControlPlane({
        runId: "run-sched-failed-cp",
        stateRoot,
        now: () => "2026-12-04T18:14:00.000Z",
      });
      failedControlPlane.lifecycle.init({ holderId: "coord-primary", tier: "primary" });
      failedControlPlane.lease(1, "coord-primary").finish({ status: "failed" });
      const inactiveResult = await runSpecOrchestrator({
        runId: "run-sched-failed-cp",
        snapshot: makeOrchestratorSnapshot({ specId: "spec-inactive", baseSha: "1".repeat(40) }),
        specTitle: "Inactive Checkpoint Spec",
        acceptanceCriteria: [{ id: "AC-1", description: "One" }],
        controlPlane: failedControlPlane,
        expectedEpoch: 1,
        tickets: [makePendingNode("I1", { title: "Blocked by failed checkpoint" })],
        allocateWorktree: allocateTmpWorktree,
        executeTicket: () => {
          throw new Error("Must not execute when checkpoint is already failed");
        },
        landTicket: () => {
          throw new Error("Must not land when checkpoint is already failed");
        },
      });
      assert.equal(inactiveResult.pausedDuringRun, false);
      assert.equal(inactiveResult.externalSideEffectsHalted, true);
      const inactiveHq = inactiveResult.auditDigest.humanQueue.find(
        (h) => h.itemId === "pause:run-sched-failed-cp",
      );
      assertDefined(inactiveHq, "Expected halted recovery item in Human Queue");
      assert.deepEqual(inactiveHq.blockedTicketIds, ["I1"]);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("checks default execution roles and bounds capability retries when requiredRoles is omitted so orchestrator never spins infinitely", async () => {
    const roleRoutings: readonly RoleCapabilityRouting[] = [
      { role: "Implementer", primaryCli: "codex", secondaryCli: "claude" },
      { role: "Verifier", primaryCli: "grok" },
    ];

    // 1. Pre-blocked Verifier disables a ticket omitting requiredRoles via default execution roles
    const preBlocked = await runSpecOrchestrator({
      runId: "run-omit-preblocked",
      snapshot: makeOrchestratorSnapshot({ specId: "spec-omit-pre", baseSha: "a".repeat(40) }),
      specTitle: "Omitted requiredRoles pre-blocked",
      acceptanceCriteria: [{ id: "AC-1", description: "One" }],
      roleRoutings,
      initialBreakerState: {
        runHalted: false,
        haltedTicketIds: [],
        disabledCapabilities: [{ cli: "grok", reason: "grok offline" }],
        events: [],
      },
      tickets: [makePendingNode("OMIT-1", { title: "Omits requiredRoles" })],
      allocateWorktree: allocateTmpWorktree,
      executeTicket: () => {
        throw new Error("Must not dispatch OMIT-1 when default Verifier role is blocked");
      },
      landTicket: () => {
        throw new Error("Must not land OMIT-1");
      },
    });
    assert.deepEqual(preBlocked.dispatchedTicketIds, []);
    assert.equal(preBlocked.auditDigest.humanQueue[0]?.itemId, "OMIT-1");
    assert.equal(preBlocked.auditDigest.humanQueue[0]?.category, "cli_capability_blocked");

    // 2. OMIT-OK retries once on fallback, OMIT-REPEAT bounds at 2 attempts, OMIT-BLOCKED routes immediately on attempt 1
    const counts = new Map<string, number>();
    const res = await runSpecOrchestrator({
      runId: "run-omit-roles-cap",
      snapshot: makeOrchestratorSnapshot({ specId: "spec-omit-roles", baseSha: "a".repeat(40) }),
      specTitle: "Omitted requiredRoles capability safety",
      acceptanceCriteria: [
        { id: "AC-1", description: "One" },
        { id: "AC-2", description: "Two" },
        { id: "AC-3", description: "Three" },
      ],
      roleRoutings,
      tickets: [
        makePendingNode("OMIT-OK", { title: "Fallback works without explicit requiredRoles", acceptanceCriteriaIds: ["AC-1"] }),
        makePendingNode("OMIT-REPEAT", { title: "Repeats cli_capability even after fallback", acceptanceCriteriaIds: ["AC-2"] }),
        makePendingNode("OMIT-BLOCKED", { title: "Trips unfallbackable Verifier breaker while Implementer fallback is active", acceptanceCriteriaIds: ["AC-3"] }),
      ],
      allocateWorktree: allocateTmpWorktree,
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
        return makeReadyToLandOutcome(ctx, 401, "b".repeat(40));
      },
      landTicket: (input) => makeMergedLandingOutcome(input, "c".repeat(40)),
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

  it("propagates optional degradation section from runSpecOrchestrator into Audit Digest and Markdown", async () => {
    const matrix = resolveCapabilityMatrixFromContext({
      env: { CLAUDECODE: "1" },
    });
    const policy = evaluateAutoMergeLockPolicy({
      requestedMode: "full_auto",
      capabilityMatrix: matrix,
    });
    const degradation = buildDegradedAuditSection({
      matrix,
      policy,
      candidatePrsRoutedToHumanQueue: [
        { ticketId: "D1", prNumber: 55, headSha: "d".repeat(40) },
      ],
      notes: ["Running outside Herdr with host-native subagent fallback"],
    });

    const result = await runSpecOrchestrator({
      runId: "run-sched-degraded",
      snapshot: makeOrchestratorSnapshot({ specId: "spec-degraded", baseSha: "a".repeat(40) }),
      specTitle: "Degraded transport scheduler run",
      acceptanceCriteria: [{ id: "AC-1", description: "Candidate PR routed" }],
      degradation,
      tickets: [makePendingNode("D1", { title: "Deliver candidate PR" })],
      allocateWorktree: allocateTmpWorktree,
      executeTicket: () => ({
        status: "routed_human",
        reason: policy.reason,
        recoveryEntryPoint: "Merge PR #55 via Human Queue",
        prNumber: 55,
      }),
      landTicket: () => {
        throw new Error("Should not land routed_human");
      },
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
    const result = await runSpecOrchestrator({
      runId: "run-hq-completeness",
      snapshot: makeOrchestratorSnapshot({ specId: "spec-hq", baseSha: "a".repeat(40) }),
      specTitle: "Human Queue Completeness",
      acceptanceCriteria: [
        { id: "AC-1", description: "Automatable slice" },
        { id: "AC-2", description: "Human labeled pending task" },
        { id: "AC-3", description: "Wontfix upstream blocking downstream" },
        { id: "AC-4", description: "Pending wontfix labeled ticket" },
        { id: "AC-5", description: "Closed unverified ticket" },
      ],
      tickets: [
        makePendingNode("AUTO-1", { title: "Automatable slice", acceptanceCriteriaIds: ["AC-1"] }),
        makePendingNode("HUMAN-PENDING", { title: "Manual vault cutover", labels: [TICKET_TYPE_LABEL, HUMAN_QUEUE_LABEL], acceptanceCriteriaIds: ["AC-2"] }),
        {
          ticketId: "WONTFIX-UP",
          title: "Retired legacy migration",
          labels: [TICKET_TYPE_LABEL, WONTFIX_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-3"],
          status: "wontfix",
        },
        makePendingNode("BLOCKED-BY-WONTFIX", { title: "Downstream stuck behind wontfix", blockedBy: ["WONTFIX-UP"], acceptanceCriteriaIds: ["AC-3"] }),
        makePendingNode("WONTFIX-LABELED-PENDING", { title: "Pending ticket carrying wontfix label", labels: [TICKET_TYPE_LABEL, AGENT_READY_LABEL, WONTFIX_LABEL], acceptanceCriteriaIds: ["AC-4"] }),
        {
          ticketId: "CLOSED-UNVERIFIED",
          title: "Closed without verified landedSha",
          labels: [TICKET_TYPE_LABEL],
          blockedBy: [],
          acceptanceCriteriaIds: ["AC-5"],
          status: "closed_unverified",
        },
        makePendingNode("DANGLING-UPSTREAM", { title: "Blocked by missing external ticket", blockedBy: ["EXT-MISSING-99"], acceptanceCriteriaIds: ["AC-5"] }),
      ],
      allocateWorktree: allocateTmpWorktree,
      executeTicket: (ticket, ctx) => {
        dispatched.push(ticket.ticketId);
        return makeReadyToLandOutcome(ctx, 501, "1".repeat(40));
      },
      landTicket: (input) => makeMergedLandingOutcome(input, "2".repeat(40)),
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

      const result = await runSpecOrchestrator({
        runId: "run-persist-digest",
        snapshot: makeOrchestratorSnapshot({ specId: "spec-persist", baseSha: "a".repeat(40) }),
        specTitle: "Persist Audit Digest",
        acceptanceCriteria: [{ id: "AC-1", description: "Verify capability breaker PR & persistence" }],
        controlPlane,
        expectedEpoch: 1,
        roleRoutings: [{ role: "Verifier", primaryCli: "grok" }],
        now: () => "2026-12-04T19:05:00.000Z",
        tickets: [
          makePendingNode("CAP-PR", {
            title: "Hits unfallbackable Verifier breaker with candidate PR",
            requiredRoles: ["Verifier"],
          }),
        ],
        allocateWorktree: allocateTmpWorktree,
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
        landTicket: () => {
          throw new Error("Should not land breaker");
        },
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
      const pausedRes = await runSpecOrchestrator({
        runId: "run-paused-no-digest",
        snapshot: makeOrchestratorSnapshot({ specId: "spec-paused", baseSha: "a".repeat(40) }),
        specTitle: "Paused Digest Guard",
        acceptanceCriteria: [{ id: "AC-1", description: "guard" }],
        controlPlane: pausedPlane,
        expectedEpoch: 1,
        tickets: [],
        allocateWorktree: allocateTmpWorktree,
        executeTicket: (_t, ctx) => makeReadyToLandOutcome(ctx, 1, "b".repeat(40)),
        landTicket: (input) => makeMergedLandingOutcome(input, "b".repeat(40)),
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
          runSpecOrchestrator({
            runId: "run-stale-no-digest",
            snapshot: makeOrchestratorSnapshot({ specId: "spec-stale", baseSha: "a".repeat(40) }),
            specTitle: "Stale Digest Guard",
            acceptanceCriteria: [{ id: "AC-1", description: "guard" }],
            controlPlane: stalePlane,
            expectedEpoch: 1,
            tickets: [makePendingNode("STALE-1", { title: "Bumps epoch mid-flight" })],
            allocateWorktree: allocateTmpWorktree,
            executeTicket: (_t, ctx) => {
              stalePlane.lifecycle.bumpLeaseEpoch({
                expectedCurrentEpoch: 1,
                nextHolderId: "coord-secondary",
                tier: "secondary",
              });
              return makeReadyToLandOutcome(ctx, 9, "c".repeat(40));
            },
            landTicket: (input) => makeMergedLandingOutcome(input, "c".repeat(40)),
          }),
        StaleLeaseEpochError,
      );
      assert.equal(existsSync(stalePlane.inspect.paths.auditDigestFile), false);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("rejects blank or empty investigation artifact IDs as unlock proofs and batches disjoint conflictGroups concurrently", async () => {
    const baseSha = "d".repeat(40);
    const badArtifactsRun = await runSpecOrchestrator({
      runId: "run-bad-investigation-proof",
      snapshot: makeOrchestratorSnapshot({
        specId: "spec-inv-proof",
        baseSha,
        maxParallelTickets: 2,
      }),
      specTitle: "Investigation Proof Guard",
      acceptanceCriteria: [{ id: "AC-1", description: "requires real artifacts" }],
      tickets: [
        makePendingNode("INV-BLANK", {
          title: "Blank artifact ID",
          status: "completed",
          deliveryProof: {
            kind: "verified_investigation",
            verifierApproved: true,
            verifiedArtifactIds: ["   "],
          },
        }),
        makePendingNode("INV-EMPTY", {
          title: "Empty artifact IDs",
          status: "completed",
          deliveryProof: {
            kind: "verified_investigation",
            verifierApproved: true,
            verifiedArtifactIds: [],
          },
        }),
        makePendingNode("DOWN-BLANK", {
          title: "Blocked by blank artifact proof",
          blockedBy: ["INV-BLANK"],
        }),
        makePendingNode("DOWN-EMPTY", {
          title: "Blocked by empty artifact proof",
          blockedBy: ["INV-EMPTY"],
        }),
        makePendingNode("PAR-A", {
          title: "Parallel group db",
          conflictGroup: "db",
          touchedAreas: ["src/db/**"],
        }),
        makePendingNode("PAR-B", {
          title: "Parallel group ui",
          conflictGroup: "ui",
          touchedAreas: ["src/ui/**"],
        }),
      ],
      allocateWorktree: allocateTmpWorktree,
      executeTicket: (ticket, ctx) => {
        const idx = ticket.ticketId === "PAR-A" ? 1 : 2;
        return makeReadyToLandOutcome(ctx, idx, idx === 1 ? "e".repeat(40) : "f".repeat(40));
      },
      landTicket: (input) =>
        makeMergedLandingOutcome(
          input,
          input.ticket.ticketId === "PAR-A" ? "e".repeat(40) : "f".repeat(40),
        ),
    });

    assert.equal(badArtifactsRun.dispatchedTicketIds.includes("DOWN-BLANK"), false);
    assert.equal(badArtifactsRun.dispatchedTicketIds.includes("DOWN-EMPTY"), false);
    assert.equal(badArtifactsRun.batches.length, 1);
    assert.deepEqual(badArtifactsRun.batches[0]?.ticketIds, ["PAR-A", "PAR-B"]);
  });
});
