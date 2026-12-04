---
name: linear-mode
description: Launch unattended Linear Mode delivery from a finalized Spec by running zero-side-effect Preflight probes, locking an immutable Startup Gate snapshot, and autonomously executing single-Ticket Playbook loops with Herdr + patmat layered trust, ub-mode discipline, blind Review/Verification, and SHA-bound Merge Gate landing.
---

# `/linear-mode`

Execute unattended end-to-end delivery from a finalized **Spec** with a single front-loaded human gate and zero mid-run interruptions.

All domain terms follow `GLOSSARY.md` (`Linear Mode`, `Spec`, `Ticket`, `Preflight`, `Role`, `Model Tier`, `Playbook`, `Red Line`, `Human Queue`, `Merge Gate`, `Circuit Breaker`, `Run Checkpoint`, `Lease Epoch`, `Push-Right`, `Audit Digest`). Architectural invariants live in `docs/adr/0001-herdr-patmat-first-class-transport.md` and `docs/adr/0002-per-ticket-pr-and-local-merge-gate.md`.

## Step 1: Zero-Side-Effect Preflight

Run `runPreflight` (`src/preflight/probe.ts`) before performing any external write or dispatching delivery work:

1. **Remote & Baseline Branch**: Verify via read-only remote inspection (`git ls-remote`) that the target repository is non-empty and the default baseline branch resolves to a valid 40-character commit SHA. Block immediately on empty repositories, unreachable remotes, or missing baseline branches.
2. **Branch Protection Compatibility**: Inspect branch protection on the baseline branch. Flag required external human approvals (without a configured dedicated approval bot) and disabled squash merges as blocking `full_auto` auto-merge and eligible only for explicit `candidate_pr_only` degradation (routing verified PRs to the **Human Queue**).
3. **Credentials & Composed Skills**: Verify required credentials exist (never printing secret values) and required composed skills (`grill-with-docs`, `to-spec`, `tdd`, `ub-mode`, `handoff`, `pat-mat`, or repository-configured list) are installed, recording each skill's version/hash for snapshot freezing.
4. **Pre-Trusted Dynamic Worktree Parent**: Verify `worktreeParentDir` is a controlled, non-root, pre-trusted absolute directory. Never modify CLI trust stores or expand directory trust scope.
5. **Bounded `spawn -> ACK -> reply` Connectivity Probe**: For every enabled CLI & **Model Tier** across all 5 **Role**s, run a side-effect-free `spawn -> ACK -> reply` probe inside `worktreeParentDir` with strictly positive finite `ackTimeoutMs` and `replyTimeoutMs` bounds. Always clean up ephemeral probe agents afterward.
   - Classify directory trust confirmation popups (`blocked` state or trust prompt output) as `blocked_trust_prompt` with `trustScopeExpanded: false`.
   - Classify missed deadlines as `timeout_ack` or `timeout_reply` within bound—never hang indefinitely.
   - Never report `"ready"` when any CLI capability is blocked or timed out; report `blockedCapabilities` alongside `unaffectedRoles`, `degradedRoles` (with active fallback tier), and `blockedRoles`.

**Done when**: `PreflightReport` is produced with `remoteWritesExecuted === 0`, `trustScopeExpanded === false`, and every blocking or degraded finding explicitly listed with remediation.

## Step 2: Unique Front-Loaded Startup Gate

Build the consolidated review with `buildStartupGatePrompt` (`src/preflight/gate.ts`) and present all run parameters to the human once:

- Target repository identifier, baseline branch, and verified baseline commit SHA
- **Spec** identifier and deterministic SHA-256 snapshot hash (`computeSpecSnapshotHash`)
- Explicit authorized external write operations (`create_issue`, `update_issue`, `push_branch`, `create_pr`, `comment_pr`, `merge_pr`, `create_release`)
- Effective **Red Line** policy and every attempted per-repo **Red Line** relaxation
- Run budget caps (`runWallClockMs`, `ticketWallClockMs`, `maxSubagentSpawns`, `maxFixRounds`)
- Frozen skill snapshot and per-**Role** CLI/model version snapshot
- Execution mode (`full_auto` vs. `candidate_pr_only`) and integration branch mode (`per_ticket_pr` vs. ADR-0002 `spec_integration_branch`)

Freeze the run configuration through `freezeRunSnapshot` (`src/preflight/gate.ts`), enforcing four hard invariants:

1. **Explicit Write Authorization Boundary**: Approving the **Spec** (`specApproved: true`) never implicitly authorizes `push_branch`, `create_pr`, `merge_pr`, or `create_release`. Require explicit `authorizedWrites` covering the selected execution mode (`full_auto` requires `push_branch`, `create_pr`, and `merge_pr`; `candidate_pr_only` requires `push_branch` and `create_pr`).
2. **Red Line Relaxation Confirmation**: When per-repo config attempts to relax any global **Red Line** rule, highlight every attempted relaxation (`rule`, `globalValue -> attemptedValue`) and require exact confirmation of every single relaxed rule; reject relaxation otherwise.
3. **Preflight Gate Enforcement**: Refuse to freeze whenever `preflight.status === "blocked"`. When `preflight.status === "degraded"`, refuse `full_auto` and freeze only if the human explicitly opts into `candidate_pr_only` with `degradedModeAcknowledged: true`.
4. **Immutable Frozen Snapshot**: Produce a deeply frozen `FrozenRunSnapshot` carrying a canonical SHA-256 `snapshotHash` before initiating any remote mutation.

**Done when**: `freezeRunSnapshot` returns `{ ok: true, snapshot }` and all subsequent orchestration reads target repo, baseline SHA, **Spec** hash, authorized writes, **Red Line**, budgets, and model/skill versions exclusively from that frozen snapshot.

## Step 3: Herdr + `patmat` Transport & v1 Layered Trust Boundary

All subagent orchestration uses `src/dispatch/herdr-patmat.ts` (ADR-0001):

- **Task Tagging**: Every dispatch carries `[linear-mode run=<runId> ticket=<ticketId> attempt=<attempt> seat=<seat>]` in both subject and prompt body.
- **Strictly Bounded Timeouts & ACK Verification**: `dispatchSubagent` requires strictly positive finite `ackTimeoutMs` and `completionTimeoutMs` (never infinite waits) and verifies immediate ACK receipt (`patmat card` update or `patmat reply`) containing the matching task tag. Missing, mismatched, or timed-out ACKs return explicit `delivery_unacked` failure rather than silently hanging.
- **v1 Layered Trust Boundary**:
  - `buildRoleEnv` strips GitHub write credential variables (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_API_TOKEN`) from `Researcher`, `Implementer`, `Reviewer`, and `Verifier` spawn environments so subagents cannot execute remote merges directly.
  - `buildRoleSpawnSpec` launches `Reviewer` with per-CLI read-only sandbox flags (`codex`: `--sandbox read-only`, `claude`: `--permission-mode plan`, `cursor`: `--mode read-only`, default: `--sandbox read-only`) in addition to stripped write tokens.
  - Only **Coordinator** (`roles/coordinator.md`) and the deterministic **Merge Gate** entry point retain GitHub write and merge credentials.

## Step 4: Single-Shot Persisted Playbook Routing & Optional Modes

Before dispatching any **Role** on a **Ticket**, **Coordinator** runs `routeTicketPlaybook` (`src/playbook/router.ts`):

- **5 Core Playbooks**: Routes each **Ticket** **once** to `feature` (`playbooks/feature.md`), `bug-fix` (`playbooks/bug-fix.md`), `refactoring` (`playbooks/refactoring.md`), `perf-issue` (`playbooks/perf-issue.md`), or `investigation` (`playbooks/investigation.md`).
- **Anti-Oscillation Persistence**: Persists the locked decision outside dynamic worktrees (`playbook-routes.json`, fenced by **Lease Epoch**) and injects the **Playbook**'s mandatory checklist (`getPlaybookChecklist`) into execution prompts. Re-routing mid-**Ticket** returns the locked decision idempotently; explicit mid-**Ticket** switch attempts are rejected (`playbook_drift_rejected`).
- **Optional Modes (`arena` / `hillclimb`)**: Default **OFF** (`playbooks/optional-modes.md`). `evaluateOptionalModeGate` enables them **only** when the **Ticket** explicitly declares a trigger (`high_risk`, `perf_optimization`, or `divergent_design`) AND supplies ALL THREE required guards: `quantitativeMetric`, `stopCondition`, and strictly positive `budgetCap` (`maxIterations`, `maxSubagentSpawns`, `maxWallClockMs`).
- **Non-Code Investigation Exception (ADR-0002 #2)**: Non-code `investigation` **Ticket**s validate verifiable research artifacts and 100% acceptance criterion mapping via `validateInvestigationClosure` + independent **Verifier** sign-off and close cleanly **without opening an empty PR**.

## Step 5: Single-Ticket Autonomous Loop & `ub-mode` Integration

`runSingleTicketLoop` (`src/orchestrator/single-ticket.ts`) executes the complete autonomous delivery pipeline for a **Ticket**:

1. **Playbook Lock & `Researcher`** (`roles/researcher.md`): Lock the **Playbook** once and dispatch **Researcher** to produce shared research notes and interface boundaries (or verifiable research artifacts for non-code `investigation`).
2. **Non-Code Investigation Short-Circuit**: If locked as a non-code `investigation`, verify artifacts with **Verifier** + `validateInvestigationClosure` and close cleanly with zero PR created.
3. **`Implementer` & `ub-mode` Discipline** (`roles/implementer.md`):
   - Build `ub-mode` discipline context (`buildUbModeDisciplineContext`): repository explicit coding standards take top precedence over default `ub-mode` baseline (`First Make it Work -> Then Make it Right -> Follow Practice`).
   - Probe `crapper`, `dryer`, and `mutator`: run installed tools; cleanly degrade absent tools to principle checklists **without** triggering a false **Circuit Breaker**.
   - Enforce isolated branch worktrees (forbidding direct push to the default branch), mandatory pre-review `unslop` and redundant-comment cleanup, action + reason logs, and pre-external-side-effect two-layer **Red Line** validation (`src/gate/redline.ts`).
   - Open the candidate PR via idempotent `executeIdempotentWrite` (`create_pr`, `src/state/intents.ts`).
4. **Parallel Blind `Reviewer` Seats & Clean-Checkout `Verifier`** (`roles/reviewer.md`, `roles/verifier.md`):
   - Lock the round contract in the authoritative local Run Ledger (`src/ledger/ledger.ts`) outside worktrees.
   - Dispatch heterogeneous **Reviewer** seats (blind within round, read-only sandbox, stripped write tokens) and **Verifier** (clean detached checkout pinned to exact `headSha`, stripped write tokens) in parallel.
   - Record strict schema-validated verdicts in the Run Ledger and publish only a redacted read-only mirror to GitHub PR comments.
   - Converge via `src/review/convergence.ts`: Round-1 all-seat `PASS` proceeds immediately; blocking defects drive up to **3 code-fix rounds** carrying anonymized regression checklists and enforcing `ub-mode` **Attack the Premise** after 2 consecutive same-premise failures on the same gate. Exceeding 3 fix rounds or violating **Red Line** triggers a **Ticket**-level **Circuit Breaker** routing to the **Human Queue**.
5. **Deterministic Merge Gate, Remote Reconciliation & Safe Cleanup** (`src/gate/merge-gate.ts`):
   - In `candidate_pr_only` mode, stop cleanly after converged `PASS` and route the verified PR to the **Human Queue**.
   - In `full_auto` mode, run `executeMergeGate` (`--squash --match-head-commit <approvedHeadSha>`), verify remote `MERGED` state and landed commit SHA via `reconcileRemoteMerge`, and only then unlock downstream **Ticket**s and execute `runSafePostMergeCleanup` confirming external Run Ledger and verification evidence remain readable after worktree removal.
