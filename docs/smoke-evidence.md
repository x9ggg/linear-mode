# Linear Mode E2E Smoke Verification Evidence (Redacted)

This document records verifiable, redacted end-to-end smoke evidence produced by [`scripts/smoke-herdr-patmat.ts`](../scripts/smoke-herdr-patmat.ts) under live Herdr 0.9.5 + `patmat` (`HERDR_ENV=1`) against Node >= 26 native TypeScript with zero paid LLM quota spend and zero remote GitHub writes.

## Execution Scope & Environment Notes

- **Command executed (`HERDR_ENV=1`)**:
  `node scripts/smoke-herdr-patmat.ts --require-live-herdr --output-dir <redacted-output-dir>`
- **Verified live boundaries**:
  - Real Herdr 0.9.5 tab/pane creation (`w8:tJ` / `w8:pJ`), live `git rev-parse HEAD` execution & output match (`matchedHeadSha=true`), tab cleanup, and `herdr tab list` zero-leak check (`zeroLeakedTabs=true`).
  - Real `patmat doctor` (`doctorOk=true`, enforced by the `herdr_patmat_live` gate), `patmat card` -> `patmat who --json` marker verification (`smoke-verify:smoke-run-1`, `verified=true`), and prior card restoration (`priorCardRestored=true`).
  - Real `herdr notification show` delivery (`sent=true`).
  - Real Git bare-origin workflow, real `runSingleTicketLoop` (`routeTicketPlaybook`, `dispatchSubagent`, `buildRoleSpawnSpec` / `buildRoleEnv` write-token stripping and Reviewer read-only args), detached clean-checkout Node execution of `greet('Linear Mode')`, Run Ledger, `executeMergeGate`, `reconcileRemoteMerge`, `runSafePostMergeCleanup`, `buildAuditDigest` + `parseAuditDigest`, 5/5 real `node bin/linear-mode.ts` CLI subcommands, and `/linear-retro` ADR supersede.
- **Controlled local boundaries (zero LLM quota spend / zero remote GitHub writes)**:
  - Production `createHerdrPatmatPreflightTransport` adapter exercised against a controlled local Herdr 0.9.5 command responder (`[real_adapter_zero_quota]`, `spawn -> who(tokens) -> ask -> ACK -> echo-stripped reply -> dismiss`, count=4; pass `--live-patmat-cli <cli>` with `--require-live-herdr` inside `HERDR_ENV=1` to opt into live LLM-backed agent spawn).
  - Deterministic role executors inside the real `HerdrPatmatTransport` / `runSingleTicketLoop` pipeline and local bare `origin.git` PR/merge remote adapter.
- **Redaction guarantee**: Zero local home-directory paths and zero API tokens or credential values appear in this report.

---

## Captured Redacted Smoke Report

```markdown
# Linear Mode E2E Smoke Report (smoke-run-1)

- Overall Status: **PASS**
- Require Live Herdr: yes
- Spec ID: `spec-1-smoke`
- Base SHA: `26ab03fc33f528fa91581ebfd82a606781ed071a`
- Candidate HEAD SHA: `ee0720305af5f57acc14bce0a2c52e2f63eec53b`
- Landed Main SHA: `067d07966eb027074577f36cb3456688e939522a`
- Herdr CLI Available: yes (herdr 0.9.5)
- Herdr Notification Sent: yes
- patmat CLI Available: yes

## Stage Verification

- [PASS] `preflight`: status=ready, baseSha=26ab03fc33f528fa91581ebfd82a606781ed071a, skillsVerified=6, remoteWrites=0
- [PASS] `startup_gate`: snapshotHash=796910e47add, mode=full_auto
- [PASS] `implementation`: playbook=feature, branch=feat/t1-smoke, headSha=ee0720305af5, spawns=5, coordWriteAuth=true, subagentWriteAuthStripped=true, reviewersReadOnly=true
- [PASS] `review_verification_ledger`: roundStatus=passed, seats=3/3 PASS, nodeVerifierExit=0, blindIsolated=true
- [PASS] `merge_gate_reconcile_cleanup`: landedSha=067d07966eb0, worktree=removed, ledgerIntact=true, evidenceIntact=true
- [PASS] `audit_digest_notify`: specClosed=true, schemaValidated=true, herdrNotificationSent=true
- [PASS] `cli_subcommands`: passed=5/5 (checkpoint inspect:ok, health:ok, merge-gate:ok, audit-digest:ok, retro:ok)
- [PASS] `herdr_patmat_live`: herdrAvailable=true, patmatAvailable=true, patmatDoctorOk=true, herdrEnv=true, tabExercise=tab=w8:tJ, pane=w8:pJ, matchedHeadSha=26ab03fc33f5, tabClosed=true, zeroLeakedTabs=true, patmatCard=marker=smoke-verify:smoke-run-1 verified via patmat who --json, priorCardRestored=true, patmatTransport=createHerdrPatmatPreflightTransport verified spawn/who(tokens)/ask/ACK/reply/dismiss (count=4, zero LLM quota; pass --live-patmat-cli <cli> for live LLM agent spawn), notificationSent=true
- [PASS] `linear_retro_ratchet`: codeTickets=1, ratchets=1, newAdr=0003-require-empty-input-boundary-verification.md, inFlightIsolated=true, futureApplied=true

## Real Live Actions Executed

- Real `runSingleTicketLoop` orchestrator: `routeTicketPlaybook`, `dispatchSubagent`, `buildRoleSpawnSpec` / `buildRoleEnv` (verifying stripped `GH_TOKEN`/`GITHUB_TOKEN` on non-Coordinator roles and Reviewer read-only args), local Run Ledger blind Review, clean detached checkout Node execution of `greet('Linear Mode')`, `executeMergeGate`, `reconcileRemoteMerge`, and `runSafePostMergeCleanup`.
- Real Git repository operations: bare origin init, clone, feature worktree branch/commit/push, detached clean-checkout verification, squash merge to `main`, remote branch deletion, and post-merge worktree cleanup.
- Real Preflight filesystem/git/env probes (`createGitPreflightRepoProbe`, `createFsSkillProbe`, `createFsWorktreeParentProbe`, `createEnvCredentialProbe`), `buildAuditDigest` + `parseAuditDigest` + `deliverAuditDigestAndNotify`, and `/linear-retro` context/Ratchet ADR supersede execution.
- Real `node bin/linear-mode.ts` CLI subcommands with `LINEAR_MODE_STATE_DIR`: `checkpoint inspect` (PASS), `health` (PASS), `merge-gate` (PASS), `audit-digest` (PASS), `retro` (PASS).
- Real Herdr & `patmat` CLI probes: `herdr --version`, `herdr status`, `patmat who --json`, `patmat doctor` (herdrAvailable=true, patmatAvailable=true, doctorOk=true).
- Live Herdr tab/pane round-trip: herdr tab create -> herdr pane run (w8:pJ) "git rev-parse HEAD" -> herdr pane read (matchedHeadSha=true) -> herdr tab close (w8:tJ, closed=true, zeroLeakedTabs=true).
- Live `patmat` card/roster round-trip: patmat card (marker=smoke-verify:smoke-run-1, posted=true) -> patmat who --json (verified=true, priorCardRestored=true).
- Real Herdr notification: `herdr notification show` (sent=true).

## Controlled Local Executors (Zero LLM Quota Spend / Zero Remote GitHub Writes)

- Preflight `patmat` transport verification (zero LLM quota spend): [real_adapter_zero_quota] createHerdrPatmatPreflightTransport verified spawn/who(tokens)/ask/ACK/reply/dismiss (count=4, zero LLM quota; pass --live-patmat-cli <cli> for live LLM agent spawn).
- Role executors for Researcher, Implementer, blind Reviewers, and clean-checkout Verifier ran deterministically inside the real `HerdrPatmatTransport` / `runSingleTicketLoop` pipeline (executing real Git commits and real Node `greet()` assertions with zero LLM quota spend).
- PR snapshot and squash-merge remote adapter (`createGitBackedSingleTicketRemote`) executed against the local bare `origin.git` repository (zero remote GitHub writes).
```

## Captured Redacted Audit Digest

```markdown
# Audit Digest — spec-1-smoke: Linear Mode v1 Controlled Smoke Spec

- Run ID: `smoke-run-1`
- Spec Status: `closed_accepted` (closed: yes)
- Integrated Base SHA: `067d07966eb027074577f36cb3456688e939522a`
- Generated At: `2026-12-04T15:10:00.000Z`

## Merged PRs

- T-1: PR #1 (`067d07966eb027074577f36cb3456688e939522a`) — Add greeting module [Review: PASS, Verification: PASS]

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

- Integrated Base SHA: `067d07966eb027074577f36cb3456688e939522a` | Passed: yes | Criteria verified: 1 | At: `2026-12-04T15:09:00.000Z`
```
