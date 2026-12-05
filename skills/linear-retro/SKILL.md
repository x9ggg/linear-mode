---
name: linear-retro
description: Run post-run spot-check retrospective and progressive governance convergence (/linear-retro) by loading a run's Audit Digest and redacted Review/Verification evidence, walking the human through merged changes, trade-offs, residual risks, and Circuit Breakers, strictly separating Product Code Correction Tickets from Governance Ratchets, enforcing explicit ADR supersede semantics, and preserving future-runs-only isolation.
---

# `/linear-retro`

Conduct a structured post-run spot-check retrospective on a completed or halted **Linear Mode** run and convert human findings into two strictly separated, durable output tracks.

All domain terms follow `GLOSSARY.md` (`Linear Mode`, `Spec`, `Ticket`, `Audit Digest`, `Review`, `Verification`, `Circuit Breaker`, `Human Queue`, `Ratchet`, `Playbook`, `Model Tier`, `Red Line`, `Run Checkpoint`). Architectural invariants live in `docs/adr/0001-herdr-patmat-first-class-transport.md` and `docs/adr/0002-per-ticket-pr-and-local-merge-gate.md`.

## Step 1: Load Audit Digest & Redacted Evidence

Invoke `loadRetroContext` (`src/retro/retro.ts`) or `node bin/linear-mode.ts retro --state-root <dir> (--run-id <id> | --spec-id <id>)` (or `linear-mode retro ...`) with either a **Spec** reference (`specId`) or a run identifier (`runId`):

1. **Resolve Target Run**: Load `<stateRoot>/runs/<runId>/audit-digest.json` directly when `runId` is specified, or select the latest run matching `specId` when `specId` is specified.
2. **Load Redacted Evidence**: Load the external local Run Ledger (`ledger/run-ledger.json` outside worktrees), list surviving local evidence files in `evidence/`, and merge any supplied remote PR evidence summaries. Pass all loaded text through `src/ledger/redaction.ts` so secrets, tokens, auth headers, and local home paths never appear in retrospective notes.
3. **Generate Structured Inspection Checklist**: Present `formatRetroContextMarkdown(context)` covering every category requiring human scrutiny:
   - Merged PRs (`ticketId`, PR number, exact landed SHA, **Review** & **Verification** verdicts)
   - Recorded trade-offs & disputes
   - Residual risks & mitigations
   - Stale or inaccessible evidence items
   - Triggered **Circuit Breaker**s (`ticket`, `cli_capability`, or `run` scope)
   - Prioritized **Human Queue** items

**Done when**: The human sees the complete redacted inspection checklist and knows every merged change, trade-off, risk, and breaker from the run.

## Step 2: Guided Human Spot-Check Discussion

Walk through the inspection checklist item by item with the human:

1. Ask the human to flag any merged behavior, design boundary, or implementation detail that is defective, overly complex, or misaligned with the **Spec**.
2. Ask the human to flag any **Review** blind spot, missing **Verification** check, **Playbook** gap, **Model Tier** misconfiguration, or terminology/architecture ambiguity that allowed the defect or unnecessary **Circuit Breaker** to happen.
3. For every flagged issue, classify its remediation explicitly before drafting outputs:
   - Needs a product code fix or revert -> **Path 1: Product Code Correction Ticket**
   - Needs a durable workflow/rule/glossary/ADR constraint -> **Path 2: Governance Ratchet**
   - Never combine code remediation and governance rule updates into a single artifact.

## Step 3: Strict Dual-Path Output Generation

Generate retrospective outputs through `createRetroOutputs` (`src/retro/retro.ts`), which validates Path 1 and Path 2 independently and rejects cross-contamination (`mixed_output_path_rejected`):

### Path 1 — Product Code Correction Tickets (`createCodeCorrectionTickets`)

- Create small, vertical-slice `fix` or `rollback` **Ticket** drafts queued for the next **Linear Mode** run (`queuedForNextRun: true`).
- Tag every draft with `linear-mode:ticket` and `ready-for-agent` (never `linear-mode:spec`), and embed the machine marker `<!-- linear-mode:type=ticket spec=<specId> key=<ticketKey> -->`.
- Bind every draft to parent provenance (`parentRunId`, `parentSpecId`, `parentTicketId`, and `parentPrNumber` and/or `landedSha`) plus concise, testable acceptance criteria.

### Path 2 — Governance Ratchets (`draftGovernanceRatchets`)

- Draft persistent rule updates targeting exactly one governance surface:
  - `glossary` (`GLOSSARY.md`)
  - `adr` (`docs/adr/`)
  - `standard_or_test` (coding standards or test baselines)
  - `playbook_or_model` (`playbooks/` or **Role** / **Model Tier** mapping)
- Enforce **ALL FOUR mandatory Ratchet fields** (reject any draft if any field is missing or blank):
  1. `linkedIncident`: Run ID, **Ticket** ID, and/or PR reference that motivated the rule.
  2. `scope`: Which repositories, **Ticket** types, **Playbook**s, or **Role**s the rule governs.
  3. `conflictReview`: Explicit check against existing `GLOSSARY.md` terms, accepted ADRs, and **Red Line** / **Playbook** rules.
  4. `rollbackCondition`: Concrete, observable criteria under which the **Ratchet** should be reverted or superseded.

## Step 4: Explicit ADR Supersede Protocol

When applying a **Ratchet** to the repository via `applyRatchetToRepo` (`src/retro/retro.ts`):

- **Modifying an Existing `status: accepted` ADR**:
  1. Never silently edit the body of an accepted ADR in place.
  2. Create a new sequentially numbered ADR (`docs/adr/NNNN-<slug>.md`) with frontmatter `status: accepted`, `supersedes: <old-adr-filename>`, `ratchet_id`, `ratchet_version`, and `effective_after`, embedding all four mandatory **Ratchet** governance metadata fields.
  3. Update the existing ADR's frontmatter from `status: accepted` to `status: superseded` with `superseded_by: <new-adr-filename>`, preserving the original historical decision body verbatim.
  4. Reject attempts to supersede an ADR that is not currently `status: accepted` (`adr_not_accepted`), while keeping repeat application of the same `ratchetId` idempotent (`changed: false`).
- **Non-ADR Ratchets (`glossary`, `standard_or_test`, `playbook_or_model`)**:
  - Append a redacted, `ratchetId`-keyed governance section containing all four mandatory fields idempotently without duplicating existing entries.

## Step 5: Future-Runs-Only Isolation

Every **Ratchet** carries an immutable `effectiveAfterIso` timestamp, a content-addressed `ratchetVersion`, and `appliesToInFlightRuns: false`:

- Evaluate applicability strictly through `isRatchetApplicableToRun(ratchet, snapshot)` and `filterApplicableRatchetsForRun(ratchets, snapshot)`:
  - Any in-flight run whose frozen `FrozenRunSnapshot` satisfies `snapshot.frozenAt <= ratchet.effectiveAfterIso` is strictly unaffected (`false`).
  - Any run whose frozen snapshot pins an explicit `pinnedRatchetVersions` set only observes pinned versions.
  - New runs initiated strictly after `effectiveAfterIso` automatically pick up the new **Ratchet** at their Startup Gate snapshot freeze.
- **Never** hot-modify the rules, prompts, or frozen snapshots of any in-flight **Linear Mode** run.

## Step 6: Verification & Redaction Closeout

Before ending `/linear-retro`:

1. Confirm `summaryMarkdown`, generated **Ticket** bodies, and persisted **Ratchet** files contain zero unredacted secrets, credentials, or local user home paths.
2. Review any Path 1 Code Correction **Ticket**s queued for the next run and commit accepted Path 2 **Ratchet** updates cleanly on a dedicated governance branch/PR.
