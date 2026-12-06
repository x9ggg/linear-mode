# Adapter: Cursor

Portable host rule & configuration adapter for **Cursor**, synchronized deterministically by `/setup-linear-mode` (`src/adapters/host-sync.ts`) and paired with the non-Herdr fallback transport (`src/dispatch/role-dispatch.ts`, `src/domain/landing-policy.ts`) when `HERDR_ENV !== "1"`.

All domain terms follow `GLOSSARY.md` (`Linear Mode`, `Role`, `Model Tier`, `Review`, `Verification`, `Merge Gate`, `Red Line`, `Human Queue`, `Audit Digest`) and `docs/adr/0001-herdr-patmat-first-class-transport.md`.

## Generated Artifacts

Running `syncHostAdapters` with target `"cursor"` writes two deterministic, idempotent files inside the target repository:

| File | Format | Contents |
| --- | --- | --- |
| `.cursor/rules/linear-mode.mdc` | Cursor MDC (`alwaysApply: true`) | Frontmatter-tagged rule file mapping all 5 **Role** dual **Model Tier**s, **Red Line** constraints, and fallback safety rules |
| `.cursor/linear-mode-roles.json` | Canonical JSON | Sorted-key machine-readable mapping of validated `roles`, `redLine`, `modelAliases`, `cliDefaultModels`, and `transportPolicy` |

- Re-running `/setup-linear-mode` with identical configuration leaves both files untouched (`changed: false`, byte-identical output).
- Updating configuration cleanly refreshes both artifacts atomically (`changed: true`).

## Environment Detection & Provable Capability Matrix

Outside Herdr (`HERDR_ENV !== "1"`), `resolveCapabilityMatrixFromContext` (`src/dispatch/role-dispatch.ts`) identifies Cursor via `CURSOR_AGENT` or `CURSOR_TRACE_ID` (or explicit `explicitHost: "cursor"`) and declares the following provable Startup Gate **Capability Matrix**:

| Capability | Default Status | Rationale |
| --- | --- | --- |
| `crossVendorBlindReview` | `MISSING` (`false`) | Host-native Cursor subagents do not orchestrate independent external CLI blind **Review** panels via `patmat` |
| `readOnlySandbox` | `supported` (`true`) | Cursor supports read-only subagent modes for **Reviewer** evaluation |
| `paneHardExhaustionTakeover` | `MISSING` (`false`) | No external Herdr pane telemetry or **Run Watchdog** takeover on hard quota exhaustion |
| `independentProcessCancel` | `MISSING` (`false`) | Native subagents share IDE host lifecycle without external pane kill controls |
| `worktreeIsolation` | `supported` (`true`) | Cursor supports isolated git worktree execution |

## Safety Lockout & Landing Behavior

Because `crossVendorBlindReview`, `paneHardExhaustionTakeover`, and `independentProcessCancel` are missing in Cursor native fallback:

1. `evaluateAutoMergeLockPolicy` (`src/domain/landing-policy.ts`) **refuses unattended auto-merge** even when `full_auto` is requested.
2. Effective landing mode is locked to `candidate_pr_only`.
3. Verified candidate PRs are routed into the **Human Queue** (`category: "cli_capability_blocked"`).
4. `createRoleDispatcher` (`src/dispatch/role-dispatch.ts`) strips GitHub write credentials for non-**Coordinator** roles and tags every dispatch with `[linear-mode run=... ticket=... attempt=... seat=...]`.
5. **Audit Digest** explicitly includes the redacted degradation summary via `buildDegradedAuditSection` (`src/audit/digest.ts`, persisted on `AuditDigest.degradation`) explaining missing capabilities and **Human Queue** routing.
