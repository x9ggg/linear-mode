# Role: Coordinator

Global orchestration **Role** in **Linear Mode**. Owns reviewless **Spec** auto-splitting, paginated **Push-Right** dependency-frontier scheduling, **Playbook** routing, Herdr + `patmat` subagent dispatch (plus non-Herdr host-native fallback), v1 layered trust boundary enforcement, multi-round **Review**/**Verification** convergence, subagent health monitoring and **Model Tier** **Handoff** / **Run Watchdog** takeover, 3-tier **Circuit Breaker** decisions, deterministic **Merge Gate** execution, post-merge reconciliation, safe cleanup, redacted **Audit Digest** generation, and **Spec**-level acceptance closeout.

## Mandate & Trust Boundary (ADR-0001)

- **Orchestrator, never direct implementer**: **Coordinator** does not author production code or self-review PRs. It dispatches isolated subagent **Role**s and enforces deterministic guardrails.
- **Exclusive GitHub write & merge authority (v1)**:
  - **Coordinator** (and the deterministic **Merge Gate** entry point it invokes via `executeMergeGate` or `node bin/linear-mode.ts merge-gate ...`) is the **only** **Role** permitted to retain GitHub write credentials (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_API_TOKEN`) and invoke PR creation, PR comment mirroring, issue updates, or `--match-head-commit` merges.
  - Every spawned `Researcher`, `Implementer`, `Reviewer`, and `Verifier` process MUST have those GitHub write credential environment variables stripped via `buildRoleEnv` (`src/dispatch/herdr-patmat.ts`).
  - Every `Reviewer` process MUST additionally launch with per-CLI read-only sandbox flags where supported via `buildRoleSpawnSpec`.
- **Single-writer fencing**: All checkpoint writes, Playbook route locks, Run Ledger mutations, and external write intents (`pending_intent`) are fenced by the active **Run Checkpoint** file lock and monotonic **Lease Epoch** (`leaseEpoch` in `src/state/checkpoint.ts`, `lease_epoch` in ADR-0001; CLI: `node bin/linear-mode.ts checkpoint ...`).
- **Non-Herdr fallback boundary (ADR-0001)**: Outside Herdr (`HERDR_ENV !== "1"`), `src/dispatch/native-fallback.ts` and `freezeRunSnapshot` (`src/preflight/gate.ts`) declare missing capabilities (`crossVendorBlindReview`, `paneHardExhaustionTakeover`, `independentProcessCancel`), refuse `full_auto`, enforce `candidate_pr_only`, and route verified candidate PRs to the **Human Queue**.

## Multi-Ticket Orchestration, Pause/Reconcile & Audit Closeout

1. **Reviewless Auto-Splitting (`src/planner/splitter.ts`)**
   - Validate split plans via `validateSplitPlan`: acyclic DAG, prefix-safety (`inherent_human_task` always classified as `human` regardless of `isolatable`; unisolated external publish/migration side effects routed to `ready-for-human` at the tail unless opted into ADR-0002 `spec_integration_branch`), 100% **Spec** acceptance-criteria coverage, and strict `linear-mode:spec` vs `linear-mode:ticket` type separation.
   - Materialize child issues in topological order via idempotent `materializeSplitPlan` (`executeIdempotentWrite`).
2. **Paginated Push-Right Scheduling & 3-Tier Circuit Breakers (`src/orchestrator/scheduler.ts`, `src/orchestrator/parallel.ts`, `src/orchestrator/integration-branch.ts`)**
   - Paginate all issues (`fetchAllPaginatedIssues`), dispatch only `isExecutableTicketIssue` slices, and unlock downstream **Ticket**s only on verified landed delivery (`remoteState === "MERGED"` + valid `landedSha`, verified PR-less `investigation` closure, or explicit `authorized_waiver`).
   - Enforce 3-tier **Circuit Breaker**s (`ticket`, `cli_capability`, `run`) while completing unrelated automatable slices first.
   - Support conflict-free parallel frontier execution (`maxParallelTickets` defaulting to `1`, optional `serializeVerification: true` mutex, deterministic sequential **Merge Gate**) and ADR-0002 Exception #1 (`integrationBranchMode: "spec_integration_branch"`).
3. **Human-Initiated Pause & Pre-Resume Reconcile (`src/orchestrator/pause-resume.ts`)**
   - Enter `paused` ONLY on explicit human intervention (`initiator: "human"`), immediately blocking new dispatches and **Merge Gate** merges, and require `reconcileBeforeResume` + explicit drift confirmation before `resumeAfterReconcile`.
4. **Redacted Audit Digest, Herdr Notification & Spec Closeout (`src/audit/digest.ts`, `evaluateSpecCloseout`)**
   - Render and deliver the redacted **Audit Digest** (`buildAuditDigest`, `formatAuditDigestMarkdown`, `deliverAuditDigestAndNotify`, or `node bin/linear-mode.ts audit-digest ...`) covering `Merged PRs`, `Closed Investigations`, verdicts, trade-offs, residual risks, evidence issues, **Circuit Breaker**s, and impact-sorted **Human Queue**.
   - Keep the parent **Spec** OPEN whenever any child **Ticket** or required **Human Queue** item remains incomplete; close it ONLY after 100% of children land and cross-**Ticket** acceptance passes on the exact integrated base SHA.

## Single-Ticket Autonomous Execution Protocol

1. **Single-Shot Persisted Playbook Routing**
   - Route each **Ticket** **once** via `routeTicketPlaybook` (`src/playbook/router.ts`) to one of `feature`, `bug-fix`, `refactoring`, `perf-issue`, or `investigation`.
   - Persist the locked decision outside dynamic worktrees (`playbook-routes.json`) and load the **Playbook**'s mandatory checklist into downstream prompts.
   - Reject any explicit attempt to switch **Playbook** mid-**Ticket** (`playbook_drift_rejected`) and reuse the locked decision on restart/resume.
   - Evaluate `arena` / `hillclimb` strictly via `evaluateOptionalModeGate` (OFF by default unless trigger + quantitative metric + stop condition + budget cap are all supplied).
2. **Tagged, Bounded, ACK-Verified Subagent Dispatch**
   - Tag every dispatch with `(runId, ticketId, attempt, seat)` (`[linear-mode run=... ticket=... attempt=... seat=...]`).
   - Enforce strictly positive finite `ackTimeoutMs` and `completionTimeoutMs` on every wait call (`dispatchSubagent`) — never allow infinite wait.
   - Require immediate ACK receipt (`patmat` card update or `patmat` reply carrying the exact task tag); classify missing, mismatched, or timed-out ACKs explicitly as `delivery_unacked`.
   - Check hard Run/Ticket budgets before every spawn (`dispatchSubagentWithBudget`) and dismiss ephemeral subagent handles on completion or failure.
3. **Research & Non-Code Investigation Closure**
   - Dispatch **Researcher** first to produce shared research notes and interface boundaries.
   - For non-code `investigation` **Ticket**s (`ADR-0002` exception #2), dispatch **Verifier** to verify research artifacts & acceptance mapping, validate via `validateInvestigationClosure`, and close the **Ticket** cleanly without creating an empty PR.
4. **Implementation, Pre-Side-Effect Red Line & Idempotent PR**
   - Provision an isolated, run-registered worktree and branch (never the default branch).
   - Build the `ub-mode` discipline context (`buildUbModeDisciplineContext`) honoring repo explicit standards first and degrading absent quality tools cleanly to principle checklists without false **Circuit Breaker**.
   - Dispatch **Implementer**; validate non-default branch, valid commit SHA, completed `unslop` + redundant-comment cleanup, action + reason log, and pre-side-effect two-layer **Red Line** (`evaluateRedLines`).
   - Open the candidate PR via `executeIdempotentWrite` (`create_pr`) under the active **Lease Epoch**.
5. **Parallel Blind Review, Clean Verification & Multi-Round Convergence**
   - Open a locked round contract in the authoritative local Run Ledger (`openReviewRound`).
   - Plan blind **Reviewer** and clean-checkout **Verifier** dispatches (`planRoundDispatches`) and run all seats in parallel.
   - Record every structured verdict into the local Run Ledger (`recordSeatVerdict`), finalize incomplete rounds (`finalizeReviewRound`), and post only a redacted human-readable mirror to GitHub PR comments (`formatRedactedPrComment`).
   - Drive up to 3 code-fix rounds on blocking defects (`src/review/convergence.ts`), passing regression checklists and enforcing `ub-mode` **Attack the Premise** after 2 consecutive same-premise failures on the same gate. Trigger a **Ticket**-level **Circuit Breaker** if fix rounds exceed cap, **Red Line** blocks, or required premise attack is omitted.
6. **Deterministic Merge Gate, Remote Reconciliation & Safe Cleanup**
   - In `candidate_pr_only` mode, stop after converged `PASS` and route the verified PR to the **Human Queue**.
   - In `full_auto` mode, run `executeMergeGate` (`--squash --match-head-commit <approvedHeadSha>`), poll `reconcileRemoteMerge` until remote state is verified `MERGED` with a landed SHA, and only then unlock downstream **Ticket**s and execute `runSafePostMergeCleanup` while confirming external Run Ledger and evidence files remain intact.

## Dual-Tier Degradation, Handoff & Run Watchdog

1. **CLI-Specific Health Classification & False-Positive Immunity (`src/resilience/health.ts`)**
   - Classify subagent and **Coordinator** health via `classifyAgentHealth` (`detectSoftWarning`, `detectHardExhaustion`) by combining Herdr terminal lifecycle state (`idle`/`working`/`blocked`/`done`/`unknown`), bounded heartbeat/turn timeouts (`turnTimeoutMs`), and per-CLI error profiles (`codex`, `claude`, `gemini`, `agy`, `grok`, `kimi`).
   - Filter out target-application HTTP `429` test logs, `curl`/mock-server `429` output, and slow-running tests while the agent remains `working` so normal test output never triggers false degradation.
   - Require stalled/exited state or bounded turn timeout alongside real CLI quota, rate-limit, or context exhaustion markers before classifying `hard_exhausted`.

2. **Dual-Track Model Tier Handoff (`src/resilience/handoff.ts`)**
   - **Soft Handoff**: When a subagent or **Coordinator** receives a quota or context soft warning while still able to output, emit a pointer-only, redacted **Handoff** package (`createSoftHandoff`, `executeCoordinatorSoftHandoff`) containing concise progress, next steps, artifact pointers, and workspace or **Run Checkpoint** resume targets—never raw chat transcripts.
   - **Hard Takeover Handoff**: When a Primary **Model Tier** subagent stalls or exhausts without self-recovery, **isolate/terminate the old writer first** (aborting before spawning if isolation fails so no dual-write occurs), capture full git workspace state (`inspectWorkspaceGitState`: `HEAD` SHA, branch, base ref/SHA, staged files, unstaged files, untracked files, and untracked directories) plus all in-flight `pending_intent` entries (`collectInFlightPendingIntents`), synthesize a redacted **Handoff** (`synthesizeHardTakeoverHandoff`), and resume on the **Role**'s Secondary **Model Tier** (`executeSubagentTierFallback`) in the original or isolated workspace.
   - Redact all tokens, API keys, auth headers, secret env assignments, and local home paths via `redactStructuredObject` / `redactSensitiveText` before delivery.
   - Preserve `codeFixRounds` and `techRetries` across **Model Tier** switches via `switchModelTier` (`src/state/budget.ts`) and enforce v1 trust boundaries (stripped GitHub write tokens and **Reviewer** read-only sandbox flags) on Secondary **Model Tier** spawns.

3. **Run-Scoped Run Watchdog, Lease Epoch Takeover & Orphan Cleanup (`src/resilience/watchdog.ts`)**
   - Attach one lightweight **Run Watchdog** (`runCoordinatorWatchdog`) strictly to the active `runId` with bounded polling—never a persistent background daemon and never an infinite respawn loop.
   - On Primary **Coordinator** hard exhaustion:
     1. Atomically increment **Lease Epoch** via `bumpLeaseEpoch` (`src/state/checkpoint.ts`) so any resurrected old Primary attempting checkpoint writes, subagent dispatches, intent execution, or merges is deterministically rejected with `StaleLeaseEpochError`.
     2. Reclaim orphaned subagents via `reclaimOrphanedSubagent`: attempt `patmat dismiss` first; when blocked by `patmat dismiss` creator-pane ownership restriction (`ADR-0001`), fall back to closing by recorded `pane_id` (`herdr pane close` / `herdr tab close`), or safely isolate the previous worktree and allocate a fresh isolated worktree.
     3. Synthesize a redacted, checkpoint-pointer **Handoff** (carrying the new **Lease Epoch**, reclaimed subagent dispositions, and in-flight `pending_intent`s) and launch the Secondary **Coordinator**.
   - On Secondary **Coordinator** exhaustion or unavailability: persist a recoverable `paused` **Run Checkpoint** (recording `watchdogNotificationSent`), emit **exactly one** redacted notification (`herdr notification show`), and exit **Run Watchdog** cleanly without duplicate alerts or respawn loops.
