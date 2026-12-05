# Linear Mode E2E Smoke Verification Evidence (Redacted)

This document records verifiable, redacted end-to-end smoke evidence produced by [`scripts/smoke-herdr-patmat.ts`](../scripts/smoke-herdr-patmat.ts) against Node >= 26 native TypeScript with zero paid LLM quota spend and zero remote GitHub writes.

## Execution Scope & Environment Notes

- **Command executed (sandboxed worker verification)**:
  `node scripts/smoke-herdr-patmat.ts --allow-offline --no-live-notify`
- **Live Herdr + `patmat` refresh command (outside sandbox, `HERDR_ENV=1`)**:
  `node scripts/smoke-herdr-patmat.ts --require-live-herdr --output-dir <redacted-output-dir>`
- **Sandbox note**: Inside the worker execution sandbox, Unix-socket access to `herdr status` / `herdr tab create` returned `PermissionDenied (Operation not permitted)` and `patmat` execution returned `Operation not permitted`. All real Git, `runSingleTicketLoop`, `routeTicketPlaybook`, `dispatchSubagent`, `buildRoleSpawnSpec` / `buildRoleEnv`, detached clean-checkout Node execution, Run Ledger, `executeMergeGate`, `reconcileRemoteMerge`, `runSafePostMergeCleanup`, `buildAuditDigest` + `parseAuditDigest`, `node bin/linear-mode.ts` CLI subcommands, and `/linear-retro` ADR supersede stages ran live and passed cleanly. Final integration outside the sandbox should run `--require-live-herdr` to refresh the live Herdr/`patmat` lines below.
- **Redaction guarantee**: Zero local home-directory paths and zero API tokens or credential values appear in this report.

---

## Captured Redacted Smoke Report

```markdown
# Linear Mode E2E Smoke Report (smoke-run-1)

- Overall Status: **PASS**
- Require Live Herdr: no
- Spec ID: `spec-1-smoke`
- Base SHA: `638889c145c56a2cd7b601edf39c38b19acede96`
- Candidate HEAD SHA: `cc1a8f73242976dee9c708a1eb43658b85fa9b08`
- Landed Main SHA: `70679003537f4c5aa0a7dda401b544165d7e571b`
- Herdr CLI Available: yes (herdr 0.9.5)
- Herdr Notification Sent: no
- patmat CLI Available: no

## Stage Verification

- [PASS] `preflight`: status=ready, baseSha=638889c145c56a2cd7b601edf39c38b19acede96, skillsVerified=6, remoteWrites=0
- [PASS] `startup_gate`: snapshotHash=201b26fe997e, mode=full_auto
- [PASS] `implementation`: playbook=feature, branch=feat/t1-smoke, headSha=cc1a8f732429, spawns=5, coordWriteAuth=true, subagentWriteAuthStripped=true, reviewersReadOnly=true
- [PASS] `review_verification_ledger`: roundStatus=passed, seats=3/3 PASS, nodeVerifierExit=0, blindIsolated=true
- [PASS] `merge_gate_reconcile_cleanup`: landedSha=70679003537f, worktree=removed, ledgerIntact=true, evidenceIntact=true
- [PASS] `audit_digest_notify`: specClosed=true, schemaValidated=true, herdrNotificationSent=false
- [PASS] `cli_subcommands`: passed=5/5 (checkpoint inspect:ok, health:ok, merge-gate:ok, audit-digest:ok, retro:ok)
- [PASS] `herdr_patmat_live`: offline/mock mode (requireLiveHerdr=false); herdrAvailable=true, patmatAvailable=false
- [PASS] `linear_retro_ratchet`: codeTickets=1, ratchets=1, newAdr=0003-require-empty-input-boundary-verification.md, inFlightIsolated=true, futureApplied=true

## Real Live Actions Executed

- Real `runSingleTicketLoop` orchestrator: `routeTicketPlaybook`, `dispatchSubagent`, `buildRoleSpawnSpec` / `buildRoleEnv` (verifying stripped `GH_TOKEN`/`GITHUB_TOKEN` on non-Coordinator roles and Reviewer read-only args), local Run Ledger blind Review, clean detached checkout Node execution of `greet('Linear Mode')`, `executeMergeGate`, `reconcileRemoteMerge`, and `runSafePostMergeCleanup`.
- Real Git repository operations: bare origin init, clone, feature worktree branch/commit/push, detached clean-checkout verification, squash merge to `main`, remote branch deletion, and post-merge worktree cleanup.
- Real Preflight filesystem/git/env probes (`createGitPreflightRepoProbe`, `createFsSkillProbe`, `createFsWorktreeParentProbe`, `createEnvCredentialProbe`), `buildAuditDigest` + `parseAuditDigest` + `deliverAuditDigestAndNotify`, and `/linear-retro` context/Ratchet ADR supersede execution.
- Real `node bin/linear-mode.ts` CLI subcommands with `LINEAR_MODE_STATE_DIR`: `checkpoint inspect` (PASS), `health` (PASS), `merge-gate` (PASS), `audit-digest` (PASS), `retro` (PASS).
- Real Herdr & `patmat` CLI probes: `herdr --version`, `herdr status`, `patmat who --json` (herdrAvailable=true, patmatAvailable=false).
- Live Herdr tab/pane round-trip: Live Herdr tab/pane exercise skipped (requireLiveHerdr=false, HERDR_ENV !== 1, or herdr unavailable).
- Live `patmat` card/roster round-trip: Live `patmat card` -> `patmat who --json` round-trip skipped (requireLiveHerdr=false, HERDR_ENV !== 1, or patmat unavailable).
- Real Herdr notification: `herdr notification show` (sent=false).

## Controlled Local Executors (Zero LLM Quota Spend / Zero Remote GitHub Writes)

- Preflight CLI connectivity probe (`cliTransport`) and branch protection probe ran via local deterministic executors (zero LLM quota spend).
- Role executors for Researcher, Implementer, blind Reviewers, and clean-checkout Verifier ran deterministically inside the real `HerdrPatmatTransport` / `runSingleTicketLoop` pipeline (executing real Git commits and real Node `greet()` assertions with zero LLM quota spend).
- PR snapshot and squash-merge remote adapter (`createGitBackedSingleTicketRemote`) executed against the local bare `origin.git` repository (zero remote GitHub writes).
```
