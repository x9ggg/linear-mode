# Linear Mode E2E Smoke Verification Evidence (Redacted)

This document records verifiable, redacted end-to-end smoke evidence produced by [`scripts/smoke-herdr-patmat.ts`](../scripts/smoke-herdr-patmat.ts) under live Herdr 0.9.5 + `patmat` 0.1.0 (`HERDR_ENV=1`) on the v2 architecture (`main` after Spec `#14`) against Node >= 26 native TypeScript with a live LLM-backed `--live-patmat-cli agy` round-trip and zero remote GitHub writes.

## Execution Scope & Environment Notes

- **Command executed (`HERDR_ENV=1`)**:
  `node scripts/smoke-herdr-patmat.ts --require-live-herdr --live-patmat-cli agy --live-patmat-model gemini-4-hydrogen-low --output-dir <redacted-output-dir>`
- **Verified live boundaries**:
  - Real Herdr 0.9.5 tab/pane creation (`w8:t21` / `w8:p21`), live `git rev-parse HEAD` execution & output match (`matchedHeadSha=true`), tab cleanup, and `herdr tab list` zero-leak check (`zeroLeakedTabs=true`).
  - Real `patmat doctor` (`doctorOk=true`, enforced by the `herdr_patmat_live` gate), `patmat card` -> `patmat who --json` marker verification (`smoke-verify:smoke-run-1`, `verified=true`), and prior card restoration (`priorCardRestored=true`).
  - Real live LLM-backed `patmat` agent transport round-trip (`[live_cli]`, `cli=agy`, `--live-patmat-model gemini-4-hydrogen-low`) through production `createHerdrPatmatTransport` (`src/transport/index.ts`): `patmat spawn agy --name smoke-live-smoke-run-1 --full-name smoke-live-smoke-run-1 ... -> patmat who --json -> patmat ask -> herdr agent wait (result.agent.agent_status) -> herdr pane read (echo-stripped verbatim PONG:smoke-live-smoke-run-1) -> patmat dismiss` (`spawned=true`, `askSent=true`, `ackVerified=true`, `replyVerified=true`, `dismissed=true`, zero leaked tabs).
  - Real `herdr notification show` delivery (`sent=true`).
  - Real Git bare-origin workflow, real `runSingleTicketLoop` (`routeTicketPlaybook`, `createRoleDispatcher` enforcing stripped GitHub write tokens on non-Coordinator roles and Reviewer read-only args), detached clean-checkout Node execution of `greet('Linear Mode')`, **Run Ledger**, `landVerifiedPullRequest`, `buildAuditDigest` + `parseAuditDigest` + `deliverAuditDigestAndNotify`, 5/5 real `node bin/linear-mode.ts` CLI subcommands, and `/linear-retro` ADR supersede.
- **Controlled local boundaries (zero remote GitHub writes)**:
  - Preflight stage's multi-CLI matrix connectivity check ran through production `createHerdrPatmatTransport` against a controlled local Herdr 0.9.5 command responder (zero additional LLM spend alongside the dedicated live `agy` transport exercise above).
  - Deterministic role executors inside the real `HerdrPatmatTransport` / `runSingleTicketLoop` pipeline and local bare `origin.git` PR/merge remote adapter.
- **Redaction guarantee**: Zero local home-directory paths and zero API tokens or credential values appear in this report.

---

## Captured Redacted Smoke Report

```markdown
# Linear Mode E2E Smoke Report (smoke-run-1)

- Overall Status: **PASS**
- Require Live Herdr: yes
- Spec ID: `spec-1-smoke`
- Base SHA: `3f47bd82909f4d9507d770593b25cd9658b9af29`
- Candidate HEAD SHA: `44f9b4849416a7167375b625081506738edba1f6`
- Landed Main SHA: `a747cb4b7c7034242588a12497c72af03123b950`
- Herdr CLI Available: yes (herdr 0.9.5)
- Herdr Notification Sent: yes
- patmat CLI Available: yes

## Stage Verification

- [PASS] `preflight`: status=ready, baseSha=3f47bd82909f4d9507d770593b25cd9658b9af29, skillsVerified=6, remoteWrites=0
- [PASS] `startup_gate`: snapshotHash=c031cb77b596, mode=full_auto
- [PASS] `implementation`: playbook=feature, branch=feat/t1-smoke, headSha=44f9b4849416, spawns=5, coordWriteAuth=true, subagentWriteAuthStripped=true, reviewersReadOnly=true
- [PASS] `review_verification_ledger`: roundStatus=passed, seats=3/3 PASS, nodeVerifierExit=0, blindIsolated=true
- [PASS] `merge_gate_reconcile_cleanup`: landedSha=a747cb4b7c70, worktree=removed, ledgerIntact=true, evidenceIntact=true
- [PASS] `audit_digest_notify`: specClosed=true, schemaValidated=true, herdrNotificationSent=true
- [PASS] `cli_subcommands`: passed=5/5 (checkpoint inspect:ok, health:ok, merge-gate:ok, audit-digest:ok, retro:ok)
- [PASS] `herdr_patmat_live`: herdrAvailable=true, patmatAvailable=true, patmatDoctorOk=true, herdrEnv=true, tabExercise=tab=w8:t21, pane=w8:p21, matchedHeadSha=3f47bd82909f, tabClosed=true, zeroLeakedTabs=true, patmatCard=marker=smoke-verify:smoke-run-1 verified via patmat who --json, priorCardRestored=true, patmatTransport=cli=agy, askSent=true, ackVerified=true, replyVerified=true, dismissed=true, notificationSent=true
- [PASS] `linear_retro_ratchet`: codeTickets=1, ratchets=1, newAdr=0003-require-empty-input-boundary-verification.md, inFlightIsolated=true, futureApplied=true

## Real Live Actions Executed

- Real `runSingleTicketLoop` orchestrator: `routeTicketPlaybook`, `createRoleDispatcher` (enforcing stripped `GH_TOKEN`/`GITHUB_TOKEN` on non-Coordinator roles and Reviewer read-only args), local Run Ledger blind Review, clean detached checkout Node execution of `greet('Linear Mode')`, and `landVerifiedPullRequest`.
- Real Git repository operations: bare origin init, clone, feature worktree branch/commit/push, detached clean-checkout verification, squash merge to `main`, remote branch deletion, and post-merge worktree cleanup.
- Real Preflight filesystem/git/env checks (via `runPreflight` with `gitLsRemoteHeads`, skill discovery, trusted worktree parent, and env credentials), `buildAuditDigest` + `parseAuditDigest` + `deliverAuditDigestAndNotify`, and `/linear-retro` context/Ratchet ADR supersede execution.
- Real `node bin/linear-mode.ts` CLI subcommands with `LINEAR_MODE_STATE_DIR`: `checkpoint inspect` (PASS), `health` (PASS), `merge-gate` (PASS), `audit-digest` (PASS), `retro` (PASS).
- Real Herdr & `patmat` CLI probes: `herdr --version`, `herdr status`, `patmat who --json`, `patmat doctor` (herdrAvailable=true, patmatAvailable=true, doctorOk=true).
- Live Herdr tab/pane round-trip: herdr tab create -> herdr pane run (w8:p21) "git rev-parse HEAD" -> herdr pane read (matchedHeadSha=true) -> herdr tab close (w8:t21, closed=true, zeroLeakedTabs=true).
- Live `patmat` card/roster round-trip: patmat card (marker=smoke-verify:smoke-run-1, posted=true) -> patmat who --json (verified=true, priorCardRestored=true).
- Live `patmat` transport round-trip: [live_cli] cli=agy, askSent=true, ackVerified=true, replyVerified=true, dismissed=true.
- Real Herdr notification: `herdr notification show` (sent=true).

## Controlled Local Executors (Zero LLM Quota Spend / Zero Remote GitHub Writes)

- Preflight CLI connectivity probe ran through the real `HerdrPatmatTransport` adapter against a local Herdr 0.9.5 command responder (zero LLM quota spend; pass `--live-patmat-cli <cli>` to execute live `patmat spawn -> ask -> reply -> dismiss` against a real coding agent CLI).
- Role executors for Researcher, Implementer, blind Reviewers, and clean-checkout Verifier ran deterministically inside the real `HerdrPatmatTransport` / `runSingleTicketLoop` pipeline (executing real Git commits and real Node `greet()` assertions with zero LLM quota spend).
- PR snapshot and squash-merge remote adapter (`createGitBackedSingleTicketRemote`) executed against the local bare `origin.git` repository (zero remote GitHub writes).
```

## Captured Redacted Audit Digest

```markdown
# Audit Digest — spec-1-smoke: Linear Mode v1 Controlled Smoke Spec

- Run ID: `smoke-run-1`
- Spec Status: `closed_accepted` (closed: yes)
- Integrated Base SHA: `a747cb4b7c7034242588a12497c72af03123b950`
- Generated At: `2026-12-04T15:10:00.000Z`

## Merged PRs

- T-1: PR #1 (`a747cb4b7c7034242588a12497c72af03123b950`) — Add greeting module [Review: PASS, Verification: PASS]

## Closed Investigations

- No non-code investigations closed in this run.

## Review & Verification Conclusions

- T-1 (PR #1) [merged] — Review: 2/2 heterogeneous blind read-only reviewers PASS | Verification: Clean detached checkout Node verification PASS

## Trade-offs & Disputes

- T-1 — Greeting format: Keep pure single-argument formatter (Rationale: Minimal vertical slice matching Spec AC-1)

## Residual Risks

- [low] (T-1) Empty name string returns trailing comma | Mitigation: Follow-up via /linear-retro Code Correction Ticket

## Stale / Inaccessible Evidence

- All referenced evidence is fresh and accessible.

## Circuit Breakers

- No Circuit Breakers triggered.

## Prioritized Human Queue

- Human Queue is empty.

## Cross-Ticket Spec Acceptance

- Integrated Base SHA: `a747cb4b7c7034242588a12497c72af03123b950` | Passed: yes | Criteria verified: 1 | At: `2026-12-04T15:09:00.000Z`
```
