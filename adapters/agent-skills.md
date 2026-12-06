# Adapter: Standard Agent Skills (`.agents/skills`)

Portable host rule & configuration adapter conforming to the standard `.agents/skills` specification, synchronized deterministically by `/setup-linear-mode` (`src/adapters/host-sync.ts`) and backed by fail-closed host-native fallback (`src/dispatch/role-dispatch.ts`, `src/domain/landing-policy.ts`).

All domain terms follow `GLOSSARY.md` (`Linear Mode`, `Role`, `Model Tier`, `Review`, `Verification`, `Merge Gate`, `Red Line`, `Human Queue`, `Audit Digest`) and `docs/adr/0001-herdr-patmat-first-class-transport.md`.

## Generated Artifacts

Running `syncHostAdapters` with target `"agent-skills"` writes two deterministic, idempotent files inside the target repository:

| File | Format | Contents |
| --- | --- | --- |
| `.agents/skills/linear-mode-rules.md` | Markdown | Portable 5-**Role** dual **Model Tier** routing table, **Red Line** policy summary, and native fallback safety boundary |
| `.agents/skills/linear-mode-config.json` | Canonical JSON | Sorted-key machine-readable mapping of validated `roles`, `redLine`, `modelAliases`, `cliDefaultModels`, and `transportPolicy` |

- Repeated syncs with identical config produce zero diff (`changed: false`).
- Config updates refresh both files atomically (`changed: true`).

## Environment Detection & Fail-Closed Capability Matrix

Outside Herdr (`HERDR_ENV !== "1"`), `resolveCapabilityMatrixFromContext` (`src/dispatch/role-dispatch.ts`) identifies a standard Agent Skills host via `AGENT_SKILLS_HOST` (or explicit `explicitHost: "agent-skills"`). Because generic `.agents/skills` runtimes vary widely, the matrix defaults **fail-closed** on all 5 capabilities unless a concrete host explicitly proves them via verified overrides:

| Capability | Default Status | Rationale |
| --- | --- | --- |
| `crossVendorBlindReview` | `MISSING` (`false`) | Standard skill spec does not guarantee cross-vendor CLI orchestration |
| `readOnlySandbox` | `MISSING` (`false`) | Host enforcement of read-only sandboxing is not guaranteed by the generic spec |
| `paneHardExhaustionTakeover` | `MISSING` (`false`) | No Herdr pane telemetry or **Run Watchdog** hard-exhaustion takeover |
| `independentProcessCancel` | `MISSING` (`false`) | Host process cancellation semantics are unproven |
| `worktreeIsolation` | `MISSING` (`false`) | Host worktree isolation is unproven |

## Safety Lockout & Honest Enforcement

1. `evaluateAutoMergeLockPolicy` (`src/domain/landing-policy.ts`) refuses unattended `full_auto` merging whenever any prerequisite is missing, locking landing mode to `candidate_pr_only` and routing verified candidate PRs to the **Human Queue**.
2. During host-native dispatch inside `createRoleDispatcher`, **Reviewer** dispatches explicitly report `readOnlyRequested: true` and `readOnlyEnforced: false` whenever `readOnlySandbox` is `false`, so downstream audit records never overstate host isolation.
3. GitHub write credential environment variables remain stripped on all non-**Coordinator** roles.
4. **Audit Digest** renders the complete redacted degradation summary via `buildDegradedAuditSection` (`src/audit/digest.ts`) embedded on `AuditDigest.degradation`.
