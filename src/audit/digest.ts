import type { DegradedAuditSection } from "../dispatch/native-fallback.ts";
import type { CircuitBreakerScope } from "../domain/types.ts";
import {
  redactSensitiveText,
  redactStructuredObject,
} from "../ledger/redaction.ts";

export type SpecLifecycleStatus =
  | "open_awaiting_human"
  | "open_halted"
  | "closed_accepted";

export type HumanQueueCategory =
  | "run_halted"
  | "circuit_breaker"
  | "cli_capability_blocked"
  | "inherent_human"
  | "acceptance_pending";

export interface MergedPrSummary {
  readonly ticketId: string;
  readonly title: string;
  readonly prNumber: number;
  readonly landedSha: string;
  readonly reviewVerdict: "PASS" | "FAIL";
  readonly verificationVerdict: "PASS" | "FAIL";
}

export interface ClosedInvestigationSummary {
  readonly ticketId: string;
  readonly title: string;
  readonly verifiedArtifactIds: readonly string[];
  readonly summary: string;
}

export interface TicketVerdictSummary {
  readonly ticketId: string;
  readonly prNumber?: number;
  readonly status: string;
  readonly reviewSummary: string;
  readonly verificationSummary: string;
}

export interface AuditTradeoffEntry {
  readonly ticketId: string;
  readonly topic: string;
  readonly decision: string;
  readonly rationale: string;
}

export interface AuditRiskEntry {
  readonly ticketId?: string;
  readonly severity: "low" | "medium" | "high";
  readonly summary: string;
  readonly mitigation?: string;
}

export interface EvidenceInventoryEntry {
  readonly ticketId?: string;
  readonly evidenceRef: string;
  readonly status: "stale" | "inaccessible";
  readonly reason: string;
}

export interface CircuitBreakerSummary {
  readonly scope: CircuitBreakerScope;
  readonly code: string;
  readonly reason: string;
  readonly ticketId?: string;
  readonly cli?: string;
}

export interface HumanQueueItem {
  readonly itemId: string;
  readonly title: string;
  readonly category: HumanQueueCategory;
  readonly reason: string;
  readonly blockingImpact: number;
  readonly blockedTicketIds: readonly string[];
  readonly recoveryEntryPoint: string;
}

export interface SpecAcceptanceDigestSummary {
  readonly integratedBaseSha: string;
  readonly passed: boolean;
  readonly verifiedCriteriaCount: number;
  readonly verifiedAt: string;
}

export interface BuildAuditDigestInput {
  readonly runId: string;
  readonly specId: string;
  readonly specTitle: string;
  readonly generatedAt: string;
  readonly integratedBaseSha: string;
  readonly specStatus: SpecLifecycleStatus;
  readonly automatableFrontierExhausted: boolean;
  readonly mergedPrs: readonly MergedPrSummary[];
  readonly closedInvestigations?: readonly ClosedInvestigationSummary[];
  readonly verdictSummaries: readonly TicketVerdictSummary[];
  readonly tradeoffs: readonly AuditTradeoffEntry[];
  readonly residualRisks: readonly AuditRiskEntry[];
  readonly evidenceIssues: readonly EvidenceInventoryEntry[];
  readonly circuitBreakers: readonly CircuitBreakerSummary[];
  readonly humanQueue: readonly HumanQueueItem[];
  readonly specAcceptance?: SpecAcceptanceDigestSummary;
  readonly degradation?: DegradedAuditSection;
}

export interface AuditDigest {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly specId: string;
  readonly specTitle: string;
  readonly generatedAt: string;
  readonly integratedBaseSha: string;
  readonly specStatus: SpecLifecycleStatus;
  readonly specClosed: boolean;
  readonly automatableFrontierExhausted: boolean;
  readonly mergedPrs: readonly MergedPrSummary[];
  readonly closedInvestigations: readonly ClosedInvestigationSummary[];
  readonly verdictSummaries: readonly TicketVerdictSummary[];
  readonly tradeoffs: readonly AuditTradeoffEntry[];
  readonly residualRisks: readonly AuditRiskEntry[];
  readonly evidenceIssues: readonly EvidenceInventoryEntry[];
  readonly circuitBreakers: readonly CircuitBreakerSummary[];
  readonly humanQueue: readonly HumanQueueItem[];
  readonly specAcceptance?: SpecAcceptanceDigestSummary;
  readonly degradation?: DegradedAuditSection;
}

export interface HerdrNotificationPayload {
  readonly title: string;
  readonly body: string;
  readonly sound: "done" | "request" | "none";
}

export interface HerdrNotifier {
  show(payload: HerdrNotificationPayload): void | Promise<void>;
}

export interface DeliverAuditDigestOptions {
  readonly digest: AuditDigest;
  readonly notifier: HerdrNotifier;
}

export interface DeliverAuditDigestResult {
  readonly digest: AuditDigest;
  readonly markdown: string;
  readonly notification: HerdrNotificationPayload;
  readonly notified: true;
}

const CATEGORY_PRIORITY: Readonly<Record<HumanQueueCategory, number>> = {
  run_halted: 0,
  circuit_breaker: 1,
  cli_capability_blocked: 2,
  inherent_human: 3,
  acceptance_pending: 4,
};

export function sortHumanQueueByImpact(
  items: readonly HumanQueueItem[],
): readonly HumanQueueItem[] {
  return [...items].sort((a, b) => {
    if (b.blockingImpact !== a.blockingImpact) {
      return b.blockingImpact - a.blockingImpact;
    }
    const priorityDelta =
      CATEGORY_PRIORITY[a.category] - CATEGORY_PRIORITY[b.category];
    if (priorityDelta !== 0) {
      return priorityDelta;
    }
    return a.itemId.localeCompare(b.itemId);
  });
}

export function buildAuditDigest(input: BuildAuditDigestInput): AuditDigest {
  const { closedInvestigations = [] } = input;
  const sortedQueue = sortHumanQueueByImpact(input.humanQueue);
  const rawDigest: AuditDigest = {
    schemaVersion: 1,
    runId: input.runId,
    specId: input.specId,
    specTitle: input.specTitle,
    generatedAt: input.generatedAt,
    integratedBaseSha: input.integratedBaseSha,
    specStatus: input.specStatus,
    specClosed: input.specStatus === "closed_accepted",
    automatableFrontierExhausted: input.automatableFrontierExhausted,
    mergedPrs: [...input.mergedPrs],
    closedInvestigations: [...closedInvestigations],
    verdictSummaries: [...input.verdictSummaries],
    tradeoffs: [...input.tradeoffs],
    residualRisks: [...input.residualRisks],
    evidenceIssues: [...input.evidenceIssues],
    circuitBreakers: [...input.circuitBreakers],
    humanQueue: sortedQueue,
    ...(input.specAcceptance !== undefined
      ? { specAcceptance: input.specAcceptance }
      : {}),
    ...(input.degradation !== undefined
      ? { degradation: input.degradation }
      : {}),
  };
  return redactStructuredObject(rawDigest);
}

function formatBulletSection(
  heading: string,
  lines: readonly string[],
  emptyLine: string,
): string {
  const body =
    lines.length > 0
      ? lines.map((line) => `- ${line}`).join("\n")
      : `- ${emptyLine}`;
  return `## ${heading}\n\n${body}`;
}

function formatClosedInvestigationLine(
  investigation: ClosedInvestigationSummary,
): string {
  const artifacts =
    investigation.verifiedArtifactIds.length > 0
      ? investigation.verifiedArtifactIds.join(", ")
      : "none";
  return `${investigation.ticketId}: ${investigation.title} [Artifacts: ${artifacts}] — ${investigation.summary}`;
}

function formatHumanQueueLine(item: HumanQueueItem): string {
  const blockedSuffix =
    item.blockedTicketIds.length > 0
      ? `Blocks ${item.blockingImpact} ticket(s): ${item.blockedTicketIds.join(", ")}`
      : `Blocks ${item.blockingImpact} ticket(s)`;
  return `[${item.category}] ${item.itemId} (${item.title}) — ${blockedSuffix} | Reason: ${item.reason} | Recovery: ${item.recoveryEntryPoint}`;
}

function formatRiskLine(risk: AuditRiskEntry): string {
  const scope = risk.ticketId !== undefined ? ` (${risk.ticketId})` : "";
  const mitigation =
    risk.mitigation !== undefined ? ` | Mitigation: ${risk.mitigation}` : "";
  return `[${risk.severity}]${scope} ${risk.summary}${mitigation}`;
}

function formatBreakerLine(breaker: CircuitBreakerSummary): string {
  const target =
    breaker.ticketId !== undefined
      ? ` ticket=${breaker.ticketId}`
      : breaker.cli !== undefined
        ? ` cli=${breaker.cli}`
        : "";
  return `[${breaker.scope}]${target} ${breaker.code}: ${breaker.reason}`;
}

export function formatAuditDigestMarkdown(digest: AuditDigest): string {
  const header = [
    `# Audit Digest — ${digest.specId}: ${digest.specTitle}`,
    "",
    `- Run ID: \`${digest.runId}\``,
    `- Spec Status: \`${digest.specStatus}\` (closed: ${digest.specClosed ? "yes" : "no"})`,
    `- Integrated Base SHA: \`${digest.integratedBaseSha}\``,
    `- Generated At: ${digest.generatedAt}`,
  ].join("\n");

  const sections = [
    header,
    formatBulletSection(
      "Merged PRs",
      digest.mergedPrs.map(
        (pr) =>
          `${pr.ticketId}: PR #${pr.prNumber} (\`${pr.landedSha}\`) — ${pr.title} [Review: ${pr.reviewVerdict}, Verification: ${pr.verificationVerdict}]`,
      ),
      "No PRs merged in this run.",
    ),
    formatBulletSection(
      "Closed Investigations",
      digest.closedInvestigations.map(formatClosedInvestigationLine),
      "No non-code investigations closed in this run.",
    ),
    formatBulletSection(
      "Review & Verification Conclusions",
      digest.verdictSummaries.map((entry) => {
        const prTag =
          entry.prNumber !== undefined ? ` (PR #${entry.prNumber})` : "";
        return `${entry.ticketId}${prTag} [${entry.status}] — Review: ${entry.reviewSummary} | Verification: ${entry.verificationSummary}`;
      }),
      "No verdict summaries recorded.",
    ),
    formatBulletSection(
      "Trade-offs & Disputes",
      digest.tradeoffs.map(
        (entry) =>
          `${entry.ticketId} — ${entry.topic}: ${entry.decision} (Rationale: ${entry.rationale})`,
      ),
      "None recorded.",
    ),
    formatBulletSection(
      "Residual Risks",
      digest.residualRisks.map(formatRiskLine),
      "None recorded.",
    ),
    formatBulletSection(
      "Stale / Inaccessible Evidence",
      digest.evidenceIssues.map((entry) => {
        const scope = entry.ticketId !== undefined ? ` (${entry.ticketId})` : "";
        return `[${entry.status}]${scope} ${entry.evidenceRef}: ${entry.reason}`;
      }),
      "All referenced evidence is fresh and accessible.",
    ),
    formatBulletSection(
      "Circuit Breakers",
      digest.circuitBreakers.map(formatBreakerLine),
      "No Circuit Breakers triggered.",
    ),
    formatBulletSection(
      "Prioritized Human Queue",
      digest.humanQueue.map(formatHumanQueueLine),
      "Human Queue is empty.",
    ),
  ];

  if (digest.specAcceptance !== undefined) {
    const acc = digest.specAcceptance;
    sections.push(
      formatBulletSection(
        "Cross-Ticket Spec Acceptance",
        [
          `Integrated Base SHA: \`${acc.integratedBaseSha}\` | Passed: ${acc.passed ? "yes" : "no"} | Criteria verified: ${acc.verifiedCriteriaCount} | At: ${acc.verifiedAt}`,
        ],
        "Not run.",
      ),
    );
  }

  if (digest.degradation !== undefined) {
    sections.push(digest.degradation.markdown);
  }

  return redactSensitiveText(sections.join("\n\n"));
}

export function buildHerdrNotificationPayload(
  digest: AuditDigest,
): HerdrNotificationPayload {
  if (digest.specStatus === "closed_accepted") {
    return {
      title: redactSensitiveText(
        `Linear Mode Complete: ${digest.specId} closed`,
      ),
      body: redactSensitiveText(
        `Merged ${digest.mergedPrs.length} PR(s) at ${digest.integratedBaseSha}. Spec accepted and closed.`,
      ),
      sound: "done",
    };
  }

  const topItem = digest.humanQueue[0];
  const topHint =
    topItem !== undefined
      ? ` Top blocker: ${topItem.itemId} (${topItem.title}, blocks ${topItem.blockingImpact}). Next: ${topItem.recoveryEntryPoint}`
      : "";
  const titlePrefix =
    digest.specStatus === "open_halted"
      ? `Linear Mode Halted: ${digest.specId}`
      : `Linear Mode Human Queue: ${digest.specId}`;

  return {
    title: redactSensitiveText(titlePrefix),
    body: redactSensitiveText(
      `Merged ${digest.mergedPrs.length} PR(s); ${digest.humanQueue.length} item(s) awaiting human action.${topHint}`,
    ),
    sound: "request",
  };
}

export async function deliverAuditDigestAndNotify(
  options: DeliverAuditDigestOptions,
): Promise<DeliverAuditDigestResult> {
  const markdown = formatAuditDigestMarkdown(options.digest);
  const notification = buildHerdrNotificationPayload(options.digest);
  await options.notifier.show(notification);
  return {
    digest: options.digest,
    markdown,
    notification,
    notified: true,
  };
}
