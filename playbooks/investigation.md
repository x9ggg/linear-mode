# Playbook: Investigation (`investigation`)

Standardized **Linear Mode** **Playbook** for technical spikes, root-cause investigations, architecture evaluations, and evidence-backed research **Ticket**s, supporting ADR-0002 exception #2 (clean closure without forcing an empty PR when no code changes are produced).

## Entry & Locking Contract

- **Coordinator** locks the **Ticket** once to `investigation` in `playbook-routes.json` outside worktrees; mid-**Ticket** **Playbook** oscillation is forbidden.
- **ADR-0002 Exception #2**: A **non-code** `investigation` **Ticket** (`nonCodeInvestigation: true`, `hasCodeChanges: false`) closes cleanly on independently verified research artifacts **without opening an empty PR** and without invoking the code **Merge Gate**.
- If an `investigation` **Ticket** actually produces code changes (`hasCodeChanges: true`), PR-less closure is deterministically rejected (`code_changes_require_pr`) and the **Ticket** MUST land through the full branch PR + blind **Review** + clean **Verification** + **Merge Gate** pipeline.

## Mandatory Stages

1. **Scoping & Primary-Source Research (`Researcher`)**
   - Define concrete investigation questions, hypotheses, scope limits, and acceptance criteria.
   - Gather primary-source evidence: reproducible commands, traces, measurements, code/spec citations, and explicit tradeoffs.
   - Write persistent, redacted research artifact(s) into the run's external evidence directory or designated research output path.
2. **Verifiable Artifact Synthesis (`Researcher`)**
   - Every artifact MUST declare unique `id`, readable `path`, concise `summary`, and non-empty `verifiableRefs` (reproduction commands, log files, primary references).
   - Produce an explicit `evidenceMapping` mapping **100% of the Ticket's acceptance criteria** to verified artifact IDs.
3. **Independent Evidence Verification (`Verifier`)**
   - Dispatch **Verifier** with stripped GitHub write tokens to independently inspect each artifact, verify file existence and reproducibility claims, and confirm every acceptance criterion is satisfied.
   - Run `validateInvestigationClosure` (`src/playbook/router.ts`) enforcing:
     - `playbook === "investigation"`
     - `hasCodeChanges === false`
     - Non-empty, valid, existing research artifacts with `verifiableRefs`
     - 100% acceptance criterion coverage in `evidenceMapping`
     - `verifierApproved === true`
4. **Artifact-Backed Closure (`Coordinator`)**
   - When `validateInvestigationClosure` returns `{ ok: true, canCloseWithoutPr: true, prRequired: false }`, close the **Ticket** with links/summaries of the verified artifact IDs (redacted for any sensitive tokens/paths) and unlock downstream dependent **Ticket**s.
   - If verification fails or evidence is incomplete, trigger a **Ticket**-level **Circuit Breaker** routing the **Ticket** to the **Human Queue** without opening an empty PR.

## Mandatory Checklist

- [ ] Investigation scope, questions, and acceptance criteria explicitly listed.
- [ ] Primary-source evidence, commands, or measurements persisted in verifiable research artifacts.
- [ ] Every acceptance criterion mapped to at least one existing verified artifact ID.
- [ ] Independent **Verifier** confirmed acceptance evidence (`verifierApproved: true`).
- [ ] Non-code closure confirmed zero code changes (`hasCodeChanges: false`) and created zero empty PRs.
