---
name: linear-mode
description: Launch unattended Linear Mode delivery from a finalized Spec by running zero-side-effect Preflight probes, locking an immutable Startup Gate snapshot (including Capability Matrix enforcement), running reviewless machine-validated Spec splitting, executing paginated Push-Right multi-Ticket scheduling (with optional conflict-free parallel frontier, serialized Verification lock, ADR-0002 Spec integration branch mode, human-initiated pause/resume drift Reconcile, dual-tier Soft/Hard Handoff degradation + Run Watchdog Lease Epoch takeover, and non-Herdr host-native fallback), 3-tier Circuit Breakers, Herdr + patmat layered trust, ub-mode discipline, blind Review/Verification, SHA-bound Merge Gate landing, redacted Audit Digest + Herdr notification, and Spec-level cross-ticket acceptance closeout.
---

# `/linear-mode`

Execute unattended end-to-end delivery from a finalized **Spec** with a single front-loaded human gate and zero mid-run interruptions.

All domain terms follow `GLOSSARY.md` (`Linear Mode`, `Spec`, `Ticket`, `Preflight`, `Role`, `Model Tier`, `Playbook`, `Red Line`, `Human Queue`, `Merge Gate`, `Circuit Breaker`, `Run Checkpoint`, `Lease Epoch`, `Push-Right`, `Audit Digest`). Architectural invariants live in `docs/adr/0001-herdr-patmat-first-class-transport.md` and `docs/adr/0002-per-ticket-pr-and-local-merge-gate.md`.

## Step 1: Zero-Side-Effect Preflight

Run `runPreflight` (`src/preflight/probe.ts`) or `node bin/linear-mode.ts preflight ...` (or `linear-mode preflight ...`) before performing any external write or dispatching delivery work:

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
   - In `full_auto` mode, run `executeMergeGate` (or `node bin/linear-mode.ts merge-gate --input <json> --state-root <dir>`) (`--squash --match-head-commit <approvedHeadSha>`), verify remote `MERGED` state and landed commit SHA via `reconcileRemoteMerge`, and only then unlock downstream **Ticket**s and execute `runSafePostMergeCleanup` confirming external Run Ledger and verification evidence remain readable after worktree removal.

## Step 6: Reviewless Auto-Splitting & Spec/Ticket Type Separation

Skip interactive ticket-review Q&A after the unique Startup Gate and validate the split plan deterministically via `src/planner/splitter.ts` before creating any remote issues:

1. **Machine Validation (`validateSplitPlan`)**:
   - **Acyclic DAG**: Reject self-dependencies, unknown blockers, and dependency cycles before any remote write. Produce a deterministic topological creation order placing automatable `agent` slices ahead of tail `human` items.
   - **Prefix-Safety & Push-Right**: Under default `per_ticket_pr` mode, reject unisolated `irreversible_migration`, `external_publish_side_effect`, or `inherent_human_task` slices marked `agent`; classify them as `ready-for-human` and push them to the dependency tail (rejecting any `agent` **Ticket** blocked by a `human` **Ticket**). Unisolated irreversible migrations are exempted only when the Startup Gate explicitly opted into ADR-0002's `spec_integration_branch` exception (external publish side effects still remain `ready-for-human`).
   - **100% Spec Acceptance-Criteria Coverage**: Every acceptance criterion in the parent **Spec** MUST map to at least one child **Ticket** or explicit **Human Queue** item; reject unmapped or unknown criterion IDs.
2. **Explicit Spec vs. Ticket Type Separation (`classifyTicketType`, `isExecutableTicketIssue`)**:
   - Parent **Spec** issues carry `linear-mode:spec` and/or `<!-- linear-mode:type=spec ... -->`; child **Ticket** issues carry `linear-mode:ticket` and `<!-- linear-mode:type=ticket ... -->`.
   - `isExecutableTicketIssue` strictly requires `classifyTicketType(issue) === "ticket"`, open state, `ready-for-agent`, and absence of `ready-for-human`/`wontfix`. A parent **Spec** carrying `ready-for-agent` is NEVER dispatched as an executable **Ticket**.
3. **Crash-Safe Idempotent Materialization (`materializeSplitPlan`)**:
   - Create remote issues in topological order (resolving `blockedBy` issue numbers as upstream issues land) via `executeIdempotentWrite` (`kind: "create_issue"`), so restarts reuse committed issues without duplicates.

## Step 7: Paginated Multi-Ticket Push-Right Scheduling & 3-Tier Circuit Breaker

Run the multi-**Ticket** pipeline through `src/orchestrator/scheduler.ts`:

1. **Full-Pagination Issue Fetching (`fetchAllPaginatedIssues`)**:
   - Always paginate across all pages (`page = 1, 2, ...`, never truncating at GitHub's 30-item default page size), deduplicate by issue number, and filter out parent **Spec** issues via `isExecutableTicketIssue`.
2. **Strict Dependency Unlock Semantics (`isUpstreamDependencySatisfied`)**:
   - Downstream **Ticket**s unlock **only** when every upstream blocker has verified remote landed delivery (`remoteState === "MERGED"` with valid `landedSha`), verified PR-less non-code `investigation` evidence closure, or an explicit `authorized_waiver`.
   - Upstream issues closed as `wontfix`, manually closed without a verified `landedSha`, still `QUEUED` in Merge Queue, marked `ready-for-human`, or tripped by a **Circuit Breaker** NEVER unlock downstream **Ticket**s.
3. **Push-Right Frontier Execution (`selectFrontierTickets`, `runMultiTicketScheduler`)**:
   - Automatically skip all `ready-for-human` **Ticket**s and their blocked downstream subgraphs, completing every independent automatable **Ticket** first without mid-run human prompts.
4. **3-Tier Circuit Breaker (`evaluateCircuitBreaker`)**:
   - **`ticket` scope**: Halts ONLY the offending **Ticket** and its dependent downstream **Ticket**s, routing it to the **Human Queue** while unrelated independent **Ticket**s continue automatically.
   - **`cli_capability` scope**: Disables ONLY the broken CLI/tier capability, falling back to a healthy Secondary **Model Tier** when available, or blocking only paths dependent on the broken capability while unrelated paths keep moving.
   - **`run` scope**: On global credential/permission breach or fatal run invariant failure, IMMEDIATELY halts ALL new dispatches and external side effects across the entire run.

## Step 8: Redacted Audit Digest, Prioritized Human Queue & Herdr Notification

When the automatable frontier drains (or a `run` **Circuit Breaker** halts execution), generate and deliver the **Audit Digest** via `src/audit/digest.ts` (or render via `node bin/linear-mode.ts audit-digest (--input <json> | --state-root <dir> --run-id <id>)`):

- **Mandatory Redaction (`buildAuditDigest`)**: Pass the entire structured digest and formatted Markdown (`formatAuditDigestMarkdown`) through `src/ledger/redaction.ts` so no tokens, API keys, auth headers, secret env assignments, or local user paths leak.
- **Complete Audit Inventory**: Include run metadata and **Spec** status (`open_awaiting_human`, `open_halted`, or `closed_accepted`), all merged PRs (PR #, landed SHA, **Ticket** ID), closed non-code investigations, **Review** & **Verification** conclusions, key trade-offs/disputes, residual risks, stale or inaccessible evidence inventory, triggered **Circuit Breaker**s, and a prioritized **Human Queue** sorted by blocking impact descending (how many downstream **Ticket**s each item blocks) with explicit recovery/resume entry points.
- **Herdr Notification (`deliverAuditDigestAndNotify`)**: Send a redacted `herdr notification show` notification (`sound: "request"` when the **Spec** stays open for human action or run halt; `sound: "done"` when the **Spec** is accepted and closed).

## Step 9: Spec-Level Cross-Ticket Integration Acceptance & Closeout

Strictly separate "automatable frontier exhausted" from "parent **Spec** accepted & closed" (`evaluateSpecCloseout`):

- Keep the parent **Spec** **OPEN** whenever any child **Ticket** or required **Human Queue** item remains incomplete or a `run` **Circuit Breaker** is active.
- Close the parent **Spec** **ONLY** after ALL child **Ticket**s and required human items have verified landed delivery AND a cross-**Ticket** integration acceptance check passes on the exact integrated base SHA with passing per-criterion evidence for 100% of parent **Spec** acceptance criteria.

## Step 10: Human-Initiated Pause & Mandatory Pre-Resume Drift Reconcile

Handle active mid-run human intervention through `src/orchestrator/pause-resume.ts`:

- **Strict Human-Only Trigger (`requestHumanPause`)**: Enter `paused` ONLY when the human actively sends an intervention message (`initiator: "human"`). Reject self-initiated routine confirmation pauses so unattended execution stays zero-interruption.
- **Immediate Blocking & Operation Accounting**: Atomically persist pause intent and pause-time baseline into **Run Checkpoint** under the active **Lease Epoch** fence BEFORE inspecting external work, immediately blocking all new dispatches (`isRunPaused`) and all new **Merge Gate** merges (`checkpoint_not_running`). Query in-flight `pending_intent` entries and active subagents, abort ONLY operations explicitly authorized for abort, and report both the last-landed external operation and every still-in-flight external operation.
- **Mandatory Pre-Resume Reconcile (`reconcileBeforeResume`, `resumeAfterReconcile`)**: Before resuming, deterministically reconcile (a) live **Spec** SHA-256 hash, (b) live base branch commit SHA, and (c) live **Ticket** states against the pause-time **Run Checkpoint** baseline. Refuse blind resume without a completed Reconcile; if ANY drift is detected, surface the structured drift report and require explicit human confirmation covering every detected `driftId` before transitioning back to `running` with refreshed baseline.

## Step 11: Configurable Parallel Frontier & Serialized Verification Switch

Scale throughput safely on multi-slice **Spec**s via `src/orchestrator/parallel.ts`:

- **Conflict-Free Parallel Batching (`selectConflictFreeBatch`, `runParallelFrontier`)**: Default `maxParallelTickets` is `1`. When configured `> 1`, select up to `maxParallelTickets` mutually conflict-free frontier **Ticket**s (checking `touchedAreas` prefix/wildcard overlap, explicit `conflictWith`, and `conflictGroup`) and assign each its own isolated worktree (rejecting duplicate worktree paths).
- **Deterministic Sequential Merge Gate**: Execute independent worktrees concurrently, then land verified candidate PRs strictly sequentially in deterministic batch order so `baseRefOid` progression stays race-free (re-queuing base-drifted candidates up to a bounded retry cap before routing to the **Human Queue**). Respect `isRunPaused` and **Circuit Breaker** halts before every batch dispatch and before every sequential merge.
- **Serialized Verification Switch (`serializeVerification` / `createSerializedVerificationLock`)**: For repositories sharing a local database, fixture store, or test ports, enable `serializeVerification: true` so concurrent **Verifier** executions acquire the FIFO verification mutex strictly one at a time (zero overlap) while **Implementer** worktrees continue running in parallel.

## Step 12: ADR-0002 All-or-Nothing Spec Integration Branch Mode

Apply ADR-0002 Exception #1 through `src/orchestrator/integration-branch.ts`:

- **Startup Gate Authorization Only (`createIntegrationBranchPlan`)**: Activate ONLY when the frozen Startup Gate snapshot explicitly authorizes `integrationBranchMode: "spec_integration_branch"` (all-or-nothing **Spec**). Reject activation under default `per_ticket_pr` runs and require an integration branch name distinct from the default branch.
- **Child Landing Isolation (`runIntegrationBranchMode`)**: Land every child **Ticket** after independent **Review** and **Verification** via **Merge Gate** strictly into the single `integration/<spec>` branch—never directly into the default main branch.
- **Final Default-Branch Merge Gate (`executeFinalIntegrationMerge`)**: Reject any attempt to merge into the default branch while any child **Ticket** or required human item remains unfinished or before integrated cross-**Ticket** acceptance passes with 100% criterion evidence on the exact integration branch `HEAD` SHA. Once all children land and integrated acceptance passes, execute the final deterministic SHA-bound **Merge Gate** (`--squash --match-head-commit`) into the default branch and reconcile remote `MERGED` status + landed SHA.

## Step 13: Dual-Tier Degradation, Dual-Track Handoff & Run Watchdog Takeover

Protect long unattended runs against quota, rate-limit, and context-window exhaustion across all **Role**s via `src/resilience/health.ts`, `src/resilience/handoff.ts`, and `src/resilience/watchdog.ts`:

1. **CLI-Specific Health Detection (`classifyAgentHealth`, `detectSoftWarning`, `detectHardExhaustion`, or `node bin/linear-mode.ts health --input <json>`)**:
   - Distinguish genuine CLI quota, rate-limit, context exhaustion, and stalled-turn timeouts from target application/test HTTP 429 or slow-test logs so normal test output never causes false degradation.
2. **Track A — Active Soft Handoff (`createSoftHandoff`, `executeSubagentTierFallback`, `executeCoordinatorSoftHandoff`)**:
   - When a Primary **Model Tier** emits a soft quota or context-window warning while still able to output, generate a bounded, redacted, pointer-only **Handoff** package (state summary + external artifact pointers—never raw transcript dumps) and transition cleanly to the Secondary **Model Tier** while preserving `codeFixRounds`.
3. **Track B — External Hard Takeover Handoff (`inspectWorkspaceGitState`, `collectInFlightPendingIntents`, `synthesizeHardTakeoverHandoff`)**:
   - When a Primary **Model Tier** hard-exhausts silently or mid-turn, isolate the old writer first (`patmat dismiss` -> recorded `pane_id` close -> fresh isolated worktree fallback), synthesize a pointer-only **Handoff** directly from workspace Git state, external **Run Checkpoint**, and `pending_intent` journal, and resume on the Secondary **Model Tier**.
4. **Run-Scoped Run Watchdog & `leaseEpoch` (`lease_epoch`) Takeover (`runCoordinatorWatchdog`, `reclaimOrphanedSubagent`, or `node bin/linear-mode.ts checkpoint ...`)**:
   - Run the lightweight **Run Watchdog** strictly for the duration of the single run (never as a permanent daemon). On Primary **Coordinator** hard exhaustion, atomically increment **Lease Epoch** (`leaseEpoch` in **Run Checkpoint**, `lease_epoch` in ADR-0001) so any resurrected old Primary is deterministically fenced out of external writes and **Merge Gate**, reclaim orphaned subagents safely, and hand off to the Secondary **Coordinator**.
   - If the Secondary **Coordinator** also exhausts or is unavailable, persist a recoverable `paused` **Run Checkpoint**, emit **exactly one** Herdr notification (`sound: "request"`), and exit with zero respawn loops.

## Step 14: Multi-Host Config Sync & Non-Herdr Host-Native Fallback

Keep **Linear Mode** portable outside Herdr without weakening safety boundaries via `src/adapters/host-sync.ts`, `src/dispatch/native-fallback.ts`, `src/preflight/gate.ts`, and `src/audit/digest.ts` (full protocol in `adapters/native-fallback.md`):

1. **Multi-Host Adapter Sync (`syncHostAdapters`, wired via `runSetupLinearMode` & `node bin/linear-mode.ts sync-hosts ...` / `linear-mode sync-hosts ...`)**:
   - Deterministically and idempotently render host-native rule and 5-**Role** config artifacts for `claude-code`, `cursor`, and `agent-skills` from the validated effective configuration.
2. **Automatic Transport Detection (`detectTransportMode`)**:
   - Use Herdr + `patmat` (`herdr-patmat`, `degraded: false`) whenever `HERDR_ENV=1`. Automatically switch to `host-native-subagent` (`degraded: true`) outside Herdr, classifying `claude-code`, `cursor`, `agent-skills`, or fail-closed `generic`.
3. **Startup Gate Capability Matrix Declaration (`buildCapabilityMatrix`, `buildStartupGatePrompt`, `freezeRunSnapshot`)**:
   - Declare all 5 provable capabilities (`crossVendorBlindReview`, `readOnlySandbox`, `paneHardExhaustionTakeover`, `independentProcessCancel`, `worktreeIsolation`) at the Startup Gate and freeze `capabilityMatrix` onto `FrozenRunSnapshot`.
4. **Hard `candidate_pr_only` -> Human Queue Enforcement (`evaluateAutoMergeEligibility`, `routeCandidatePrForFallback`, `freezeRunSnapshot`)**:
   - Whenever any auto-merge prerequisite (`crossVendorBlindReview`, `paneHardExhaustionTakeover`, or `independentProcessCancel`) is missing, `freezeRunSnapshot` deterministically refuses `full_auto` even if requested (`capability_matrix_blocks_full_auto`), enforces `candidate_pr_only`, and routes every verified candidate PR into the **Human Queue**.
5. **Redacted Audit Digest Degradation Reporting (`buildDegradedAuditSection`, `buildAuditDigest`, `formatAuditDigestMarkdown`)**:
   - Persist redacted transport mode, host, missing capabilities, auto-merge refusal rationale, and routed candidate PRs directly on `AuditDigest.degradation` and render `## Transport Mode & Degradation Summary` in Markdown. See `adapters/native-fallback.md` for complete transport and redaction guarantees.
