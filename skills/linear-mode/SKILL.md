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

All subagent orchestration runs through the unified **Role** dispatcher (`createRoleDispatcher` in `src/dispatch/role-dispatch.ts`) over the unified Herdr + `patmat` transport (`src/transport/index.ts`, ADR-0001):

- **Task Tagging**: Every dispatch carries `[linear-mode run=<runId> ticket=<ticketId> attempt=<attempt> seat=<seat>]` in both subject and prompt body.
- **Strictly Bounded Timeouts & ACK Verification**: Every dispatch enforces strictly positive finite `ackTimeoutMs` and `completionTimeoutMs`, reserves Run/Ticket budgets under the active **Lease Epoch** (`openRunControlPlane(...).lease(...).reserveSpawn`), verifies immediate ACK receipt (`patmat card` update or `patmat reply`) carrying the matching task tag (classifying missing/mismatched/timed-out ACKs as `delivery_unacked`), and reclaims ephemeral handles via `withAgent`.
- **Completion Delivery (`targetArtifactPath` or `patmat reply`)**: Non-Reviewer **Role**s receive a `targetArtifactPath` under `<evidenceDir>/dispatch/`; when writable in the **Role**'s sandbox, write the final structured JSON there, otherwise (e.g., `workspace-write` or **Reviewer** read-only sandboxes) return it via `patmat reply --re <askId>` (or line-anchored `REPLY <tag> <json>`). Completion accepts either a fresh non-empty `targetArtifactPath` or an explicit non-ACK completion reply.
- **v1 Layered Trust Boundary**:
  - Non-**Coordinator** **Role**s (`Researcher`, `Implementer`, `Reviewer`, `Verifier`) strip GitHub write credentials (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_API_TOKEN`) at pane creation via `herdr tab create --env` + `herdr agent start` (see `docs/herdr-patmat-runtime.md`) so subagents cannot execute remote merges directly.
  - `Reviewer` additionally launches with per-CLI read-only sandbox flags (`codex`: `-a never -s read-only`, `claude`: `--permission-mode plan`, `agy`: `--mode plan`, `cursor`: `--mode read-only`, default: `--sandbox read-only`).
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
   - Open the candidate PR via lease-fenced `executeExternalWrite` (`kind: "create_pr"`, `openRunControlPlane` in `src/state/checkpoint.ts`).
4. **Parallel Blind `Reviewer` Seats & Clean-Checkout `Verifier`** (`roles/reviewer.md`, `roles/verifier.md`):
   - Start or resume the locked round contract in the authoritative local **Run Ledger** (`startOrResumeReviewRound` in `src/ledger/ledger.ts`) outside worktrees.
   - Dispatch heterogeneous **Reviewer** seats (blind within round, read-only sandbox, stripped write tokens) and **Verifier** (clean detached checkout validated by `validateVerifierCheckout` pinned to exact `headSha`, stripped write tokens) in parallel.
   - Record strict schema-validated verdicts and advance convergence in `src/ledger/ledger.ts` (`recordRoundVerdictsAndFinalize`, `submitPremiseReflections`), publishing only a redacted read-only mirror to GitHub PR comments: Round-1 all-seat `PASS` proceeds immediately; blocking defects drive up to **3 code-fix rounds** carrying anonymized regression checklists and persisted `ub-mode` **Attack the Premise** records after 2 consecutive same-premise failures on the same gate. Exceeding 3 fix rounds or violating **Red Line** triggers a **Ticket**-level **Circuit Breaker** routing to the **Human Queue**.
5. **Deterministic Merge Gate, Remote Reconciliation & Safe Cleanup** (`src/gate/merge-gate.ts`):
   - Enforce the single 3-condition auto-merge lock policy (`evaluateAutoMergeLockPolicy` in `src/domain/landing-policy.ts`: `executionMode === "full_auto"`, zero missing auto-merge prerequisites in snapshot or runtime capability matrix, and `authorizedWrites.includes("merge_pr")`). When locked to `candidate_pr_only`, stop cleanly after converged `PASS` and route the verified PR to the **Human Queue**.
   - When auto-merge is authorized, evaluate read-only with `evaluateMergeGate` or execute end-to-end landing via `landVerifiedPullRequest` (CLI: `node bin/linear-mode.ts merge-gate --input <json> --state-root <dir> [--execute]`): merges with `--squash --match-head-commit <approvedHeadSha>`, reconciles remote `MERGED` state and landed commit SHA under `pending_intent`, and runs retryable post-merge worktree cleanup confirming external **Run Ledger** and verification evidence remain readable. For multi-ticket runs, `runSingleTicketLoop` also supports `landingPhase: "deferred"` + `landDeferredSingleTicket` to plug directly into `runSpecOrchestrator`'s serial Phase-2 landing seam.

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
   - Create remote issues in topological order (resolving `blockedBy` issue numbers as upstream issues land) via `openRunControlPlane(...).lease(...).executeExternalWrite` (`kind: "create_issue"`), so restarts reuse committed issues without duplicates.

## Step 7: Unified Multi-Ticket Spec Orchestration, Parallelism, Integration Branch & Circuit Breakers

Run the entire multi-**Ticket** pipeline through the single `FrozenRunSnapshot`-driven orchestrator `runSpecOrchestrator` (`src/orchestrator/scheduler.ts`), which unifies serial (`maxParallelTickets = 1`), conflict-free parallel (`maxParallelTickets > 1`), and ADR-0002 `spec_integration_branch` execution:

1. **Full-Pagination Issue Fetching (`fetchAllPaginatedIssues`)**:
   - Always paginate across all pages (`page = 1, 2, ...`, never truncating at GitHub's 30-item default page size), deduplicate by issue number, and filter out parent **Spec** issues via `isExecutableTicketIssue`.
2. **Strict Dependency Unlock & Push-Right Frontier**:
   - Downstream **Ticket**s unlock **only** when every upstream blocker has verified remote landed delivery (`remoteState === "MERGED"` with valid `landedSha`), verified PR-less non-code `investigation` evidence closure, or an explicit `authorized_waiver`. Issues closed as `wontfix`, manually closed without a verified `landedSha`, still `QUEUED` in Merge Queue, marked `ready-for-human`, or tripped by a **Circuit Breaker** NEVER unlock downstream **Ticket**s.
   - Automatically skip all `ready-for-human` **Ticket**s and their blocked downstream subgraphs, completing every independent automatable **Ticket** first without mid-run human prompts.
3. **Orthogonal Parallelism & Serialized Verification Switch**:
   - `maxParallelTickets` (default `1`) and `serializeVerification` read solely from `FrozenRunSnapshot`. When `maxParallelTickets > 1`, batch mutually conflict-free frontier **Ticket**s (`touchedAreas` prefix/wildcard overlap, `conflictWith`, `conflictGroup`) into isolated worktrees for concurrent Phase-1 execution, then land verified candidates strictly sequentially in Phase 2 (re-queuing `base_drifted_requeue` up to a bounded cap before routing to the **Human Queue**).
   - Enable `serializeVerification: true` (`createSerializedVerificationLock` in `src/orchestrator/scheduler.ts`) when a repo shares local DBs, fixture stores, or test ports so concurrent **Verifier** critical sections run strictly one at a time.
4. **ADR-0002 All-or-Nothing Spec Integration Branch Mode**:
   - Activates **only** when `FrozenRunSnapshot` authorizes `integrationBranchMode: "spec_integration_branch"` (orthogonal to `maxParallelTickets`). Child **Ticket**s land strictly onto `integration/<spec>` (blocking any direct default-branch merge attempt), and after all children land and cross-**Ticket** acceptance passes on the integration `HEAD` SHA, the final PR lands to the default branch through **Merge Gate** (`landVerifiedPullRequest`) strictly under `evaluateAutoMergeLockPolicy`.
5. **3-Tier Circuit Breaker & Active-Run Fencing**:
   - **`ticket` scope**: Halts ONLY the offending **Ticket** and its dependent downstream **Ticket**s, routing it to the **Human Queue** while unrelated independent **Ticket**s continue automatically.
   - **`cli_capability` scope**: Disables ONLY the broken CLI/tier capability, retrying once on a healthy Secondary **Model Tier** when available, or blocking only paths dependent on the broken capability.
   - **`run` scope**: On global credential/permission breach or fatal run invariant failure, immediately halts ALL new dispatches and external side effects across the entire run.
   - Active **Lease Epoch** and pause fences (`openRunControlPlane(...).lease(...).checkActive()`) guard every wave dispatch, Phase-2 merge, cross-**Ticket** acceptance, and final closeout (`closeSpecIssue` / integration PR landing).

## Step 8: Redacted Audit Digest, Prioritized Human Queue, Spec Closeout & Herdr Notification

Every exit path of `runSpecOrchestrator` (serial, parallel, `spec_integration_branch`, human pause, failed acceptance, or **Circuit Breaker** halt) runs unified closeout and delivers the **Audit Digest** via `src/audit/digest.ts` (CLI: `node bin/linear-mode.ts audit-digest (--input <json> | --state-root <dir> --run-id <id>)`):

- **Spec Closeout Boundary**: Keep the parent **Spec** **OPEN** (`open_awaiting_human` or `open_halted`) whenever any child **Ticket** or required **Human Queue** item remains incomplete, a pause or `run` **Circuit Breaker** halted execution, or cross-**Ticket** acceptance fails/lacks evidence. Close the parent **Spec** (`closed_accepted`) **only** after 100% of deliverables land and cross-**Ticket** acceptance passes on the exact integrated base SHA with per-criterion evidence for every parent **Spec** acceptance criterion.
- **Mandatory Redaction & Lease-Fenced Persistence (`buildAuditDigest`, `saveAuditDigestWithLease`)**: Pass the full structured digest and formatted Markdown (`formatAuditDigestMarkdown`) through `src/ledger/redaction.ts` (`redactJsonValue`, `redactSensitiveText`) so zero tokens, API keys, auth headers, secret env assignments, or local user paths leak.
- **Complete Audit Inventory & Prioritized Human Queue**: Include run metadata, **Spec** status, merged PRs, closed investigations, **Review** & **Verification** conclusions, trade-offs, residual risks, stale/inaccessible evidence, triggered **Circuit Breaker**s, and an impact-sorted **Human Queue** (including pause recovery and pending cross-**Ticket** acceptance items) with explicit recovery entry points.
- **Herdr Notification (`deliverAuditDigestAndNotify`)**: Send a redacted `herdr notification show` notification (`sound: "request"` when open/halted; `sound: "done"` when accepted and closed).

## Step 9: Human-Initiated Pause & Mandatory Pre-Resume Drift Reconcile

Handle active mid-run human intervention through `src/orchestrator/pause-resume.ts`:

- **Strict Human-Only Trigger (`requestHumanPause`)**: Enter `paused` ONLY when the human actively sends an intervention message (`initiator: "human"`). Reject self-initiated routine confirmation pauses so unattended execution stays zero-interruption.
- **Immediate Blocking & Operation Accounting**: Atomically persist pause intent and pause-time baseline into **Run Checkpoint** under the active **Lease Epoch** fence BEFORE inspecting external work, immediately blocking all new dispatches and **Merge Gate** merges via `ActiveLease.checkActive()`. Query in-flight `pending_intent` entries and active subagents, abort ONLY operations explicitly authorized for abort, and report both the last-landed external operation and every still-in-flight external operation.
- **Mandatory Pre-Resume Reconcile (`reconcileBeforeResume`, `resumeAfterReconcile`)**: Before resuming, deterministically reconcile (a) live **Spec** SHA-256 hash, (b) live base branch commit SHA, and (c) live **Ticket** states against the pause-time **Run Checkpoint** baseline. Refuse blind resume without a completed Reconcile; if ANY drift is detected, surface the structured drift report and require explicit human confirmation covering every detected `driftId` before transitioning back to `running` with refreshed baseline.

## Step 10: Dual-Tier Degradation, Dual-Track Handoff & Run Watchdog Takeover

Protect long unattended runs against quota, rate-limit, and context-window exhaustion across all **Role**s via `src/resilience/{health,handoff,isolation,watchdog}.ts`:

1. **CLI-Specific Health Detection (`classifyAgentHealth` in `src/resilience/health.ts`, or `node bin/linear-mode.ts health --input <json>`)**:
   - Distinguish genuine CLI quota, rate-limit, context exhaustion, and stalled-turn timeouts from target application/test HTTP 429 or slow-test logs so normal test output never causes false degradation.
2. **Track A — Active Soft Handoff (`createSoftHandoff`, `prepareSubagentTierFallback`, `executeCoordinatorSoftHandoff`)**:
   - When a Primary **Model Tier** emits a soft quota or context-window warning while still able to output, generate a bounded, redacted, pointer-only canonical `HandoffPackage` (state summary + external artifact pointers—never raw transcript dumps) and transition cleanly to the Secondary **Model Tier** while preserving `codeFixRounds`.
3. **Track B — External Hard Takeover Handoff (`isolateOrphanedWriter`, `inspectWorkspaceGitState`, `synthesizeHardTakeoverHandoff`)**:
   - When a Primary **Model Tier** hard-exhausts silently or mid-turn, isolate the old writer first through the unified 3-step ladder (`isolateOrphanedWriter` in `src/resilience/isolation.ts`: transport `AgentReclaimPort.reclaim` (`patmat dismiss` -> `herdr pane close` / `tab close`) -> worktree isolation fallback), synthesize a pointer-only `HandoffPackage` directly from workspace Git state, external **Run Checkpoint**, and `pending_intent` journal, and resume on the Secondary **Model Tier**.
4. **Run-Scoped Run Watchdog & `leaseEpoch` (`lease_epoch`) Takeover (`runCoordinatorWatchdog`, or `node bin/linear-mode.ts checkpoint ...`)**:
   - Run the lightweight **Run Watchdog** strictly for the duration of the single run (never as a permanent daemon). On Primary **Coordinator** hard exhaustion, atomically increment **Lease Epoch** via `openRunControlPlane(...).lifecycle.bumpLeaseEpoch` so any resurrected old Primary is deterministically fenced out (`StaleLeaseEpochError`), reclaim orphaned subagents via `isolateOrphanedWriter`, synthesize `synthesizeCoordinatorTakeoverHandoff`, and hand off to the Secondary **Coordinator**.
   - If the Secondary **Coordinator** also exhausts or is unavailable, persist a recoverable `paused` **Run Checkpoint** via `lifecycle.pauseForWatchdog`, emit **exactly one** redacted Herdr notification (`NotificationPort.notify`, `sound: "request"`), and exit with zero respawn loops.

## Step 11: Multi-Host Config Sync & Non-Herdr Host-Native Fallback

Keep **Linear Mode** portable outside Herdr without weakening safety boundaries via `src/adapters/host-sync.ts`, `src/dispatch/role-dispatch.ts`, `src/domain/landing-policy.ts`, `src/preflight/gate.ts`, and `src/audit/digest.ts` (full protocol in `adapters/native-fallback.md`):

1. **Multi-Host Adapter Sync (`syncHostAdapters`, wired via `runSetupLinearMode` & `node bin/linear-mode.ts sync-hosts ...`)**:
   - Deterministically and idempotently render host-native rule and 5-**Role** config artifacts for `claude-code`, `cursor`, and `agent-skills` from the validated effective configuration.
2. **Automatic Transport Detection & Startup Gate Capability Matrix (`resolveCapabilityMatrixFromContext`, `buildStartupGatePrompt`, `freezeRunSnapshot`)**:
   - Use Herdr + `patmat` (`herdr-patmat`, `degraded: false`) whenever `HERDR_ENV=1`. Automatically switch to `host-native-subagent` (`degraded: true`) outside Herdr (`claude-code`, `cursor`, `agent-skills`, or fail-closed `generic`), declaring all 5 provable capabilities (`crossVendorBlindReview`, `readOnlySandbox`, `paneHardExhaustionTakeover`, `independentProcessCancel`, `worktreeIsolation`) and freezing `capabilityMatrix` onto `FrozenRunSnapshot`.
3. **Hard `candidate_pr_only` -> Human Queue Enforcement (`evaluateAutoMergeLockPolicy`, `freezeRunSnapshot`)**:
   - Whenever any auto-merge prerequisite (`crossVendorBlindReview`, `paneHardExhaustionTakeover`, or `independentProcessCancel`) is missing, both `freezeRunSnapshot` and `evaluateAutoMergeLockPolicy` deterministically refuse `full_auto`, enforce `candidate_pr_only`, and route every verified candidate PR into the **Human Queue**.
4. **Redacted Audit Digest Degradation Reporting (`buildDegradedAuditSection`, `buildAuditDigest`, `formatAuditDigestMarkdown`)**:
   - Persist redacted transport mode, host, missing capabilities, auto-merge refusal rationale, and routed candidate PRs directly on `AuditDigest.degradation` and render `## Transport Mode & Degradation Summary` in Markdown. See `adapters/native-fallback.md` for complete transport and redaction guarantees.
