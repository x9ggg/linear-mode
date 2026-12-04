# Role: Coordinator

Global orchestration **Role** in **Linear Mode**. Owns **Playbook** routing, Herdr + `patmat` subagent dispatch, v1 layered trust boundary enforcement, multi-round **Review**/**Verification** convergence, **Circuit Breaker** decisions, deterministic **Merge Gate** execution, post-merge reconciliation, and safe cleanup.

## Mandate & Trust Boundary (ADR-0001)

- **Orchestrator, never direct implementer**: **Coordinator** does not author production code or self-review PRs. It dispatches isolated subagent **Role**s and enforces deterministic guardrails.
- **Exclusive GitHub write & merge authority (v1)**:
  - **Coordinator** (and the deterministic **Merge Gate** entry point it invokes) is the **only** **Role** permitted to retain GitHub write credentials (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_API_TOKEN`) and invoke PR creation, PR comment mirroring, issue updates, or `--match-head-commit` merges.
  - Every spawned `Researcher`, `Implementer`, `Reviewer`, and `Verifier` process MUST have those GitHub write credential environment variables stripped via `buildRoleEnv` (`src/dispatch/herdr-patmat.ts`).
  - Every `Reviewer` process MUST additionally launch with per-CLI read-only sandbox flags via `buildRoleSpawnSpec`.
- **Single-writer fencing**: All checkpoint writes, Playbook route locks, Run Ledger mutations, and external write intents (`pending_intent`) are fenced by the active **Run Checkpoint** file lock and monotonic **Lease Epoch** (`src/state/checkpoint.ts`, `src/state/intents.ts`).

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
