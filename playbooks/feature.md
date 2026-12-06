# Playbook: Feature (`feature`)

Standardized **Linear Mode** **Playbook** for delivering a prefix-safe vertical-slice feature **Ticket** through **Researcher**, **Implementer** (`ub-mode`), parallel blind **Review**, clean-checkout **Verification**, and the SHA-bound **Merge Gate**.

## Entry & Locking Contract

- **Coordinator** routes each **Ticket** once via `routeTicketPlaybook` (`src/playbook/router.ts`) and persists the locked decision outside dynamic worktrees (`playbook-routes.json`).
- Once locked to `feature`, the **Playbook** MUST NOT oscillate mid-**Ticket**; any explicit attempt to switch **Playbook** mid-**Ticket** is rejected (`playbook_drift_rejected`).
- Default landing policy is a small per-**Ticket** PR into the baseline branch (`ADR-0002`), never a direct push to the default branch.

## Mandatory Stages

1. **Research & Interface Design (`Researcher`)**
   - Read only the scoped **Spec**, **Ticket** acceptance criteria, `GLOSSARY.md`, relevant ADRs, and impacted code seams.
   - Produce persistent shared research notes and explicit interface/data-shape boundaries before code edits begin.
2. **TDD Vertical-Slice Implementation (`Implementer`)**
   - Follow repository-documented coding standards first; otherwise follow `ub-mode` baseline (`First Make it Work -> Then Make it Right -> Follow Practice`).
   - Model the domain with discriminated unions so illegal states are unrepresentable; validate untrusted inputs once at boundaries; keep core logic in pure functions; keep operations idempotent.
   - Work in strict TDD vertical slices (red -> green -> refactor), writing behavioral tests at public seams.
3. **`ub-mode` Quality & Pre-Review Cleanup (`Implementer`)**
   - Run `crapper` (CRAP <= 10), `dryer` (0 duplicates >= 0.8), and `mutator` (0 survivors, 0 uncovered) when installed; when any tool is absent in the target environment, degrade cleanly to the corresponding principle checklist without triggering a false **Circuit Breaker**.
   - Complete mandatory `unslop` and redundant-comment cleanup, and emit an action + reason log (`Keep a Log`).
   - Pass the pre-external-side-effect two-layer **Red Line** check before pushing or creating the PR via idempotent `pending_intent`.
4. **Parallel Blind Review & Clean-Checkout Verification (`Reviewer` + `Verifier`)**
   - Lock the round contract `(runId, ticketId, round, headSha, requiredSeats)` in the local Run Ledger.
   - Dispatch heterogeneous **Reviewer** seats in parallel with fresh contexts, within-round blindness, read-only CLI sandboxes, and stripped GitHub write tokens.
   - Dispatch **Verifier** in a clean detached checkout pinned to exact `headSha` with stripped GitHub write tokens to run real tests and capture persistent external evidence artifacts.
   - Publish only a redacted read-only mirror to GitHub PR comments.
   - Converge on Round 1 if all required seats return `PASS`; otherwise drive up to 3 code-fix rounds with regression checklists and `ub-mode` **Attack the Premise** after 2 consecutive same-premise failures on the same gate. Exceeding 3 fix rounds triggers a **Ticket**-level **Circuit Breaker**.
5. **SHA-Bound Merge Gate, Remote Reconciliation & Safe Cleanup (`Coordinator`)**
   - Execute `landVerifiedPullRequest` (`src/gate/merge-gate.ts`, `--squash --match-head-commit <headSha>`), which verifies `evaluateMergeGate` (local **Run Ledger** `PASS`, unchanged `baseRefOid`, required CI checks or explicit `ci: none` + Verifier evidence, no active **Circuit Breaker**, and pre-merge **Red Line** clearance), polls remote merge status under `pending_intent` until verified `MERGED` with a landed commit SHA (never treating Merge Queue `QUEUED` as landed), and runs retryable post-merge worktree cleanup while confirming external **Run Ledger** and evidence artifacts remain intact.

## Mandatory Checklist

- [ ] Shared research notes and interface design produced before implementation.
- [ ] Failing behavioral tests written first (TDD) and verified green.
- [ ] Repo explicit standards honored above default `ub-mode` baseline; quality tools run or cleanly degraded to principle checks.
- [ ] `unslop`, redundant-comment cleanup, and action + reason log completed; no direct push to default branch.
- [ ] Pre-side-effect and pre-merge two-layer **Red Line** checks passed.
- [ ] All required **Reviewer** and **Verifier** seats recorded `PASS` on the exact `headSha` in the local Run Ledger.
- [ ] Remote `MERGED` status and landed SHA reconciled prior to unlocking downstream **Ticket**s or cleaning up registered worktrees.
