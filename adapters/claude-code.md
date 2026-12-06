# Adapter: Claude Code

Portable host rule & configuration adapter for **Claude Code**, synchronized deterministically by `/setup-linear-mode` (`src/adapters/host-sync.ts`) and backed by the non-Herdr fallback transport (`src/dispatch/role-dispatch.ts`, `src/domain/landing-policy.ts`) when `HERDR_ENV !== "1"`.

All domain terms follow `GLOSSARY.md` (`Linear Mode`, `Role`, `Model Tier`, `Review`, `Verification`, `Merge Gate`, `Red Line`, `Human Queue`, `Audit Digest`) and `docs/adr/0001-herdr-patmat-first-class-transport.md`.

## Generated Artifacts

Running `syncHostAdapters` with target `"claude-code"` writes two deterministic, idempotent files inside the target repository:

| File | Format | Contents |
| --- | --- | --- |
| `.claude/linear-mode-rules.md` | Markdown | 5-**Role** dual **Model Tier** routing table (`Coordinator`, `Researcher`, `Implementer`, `Reviewer[]`, `Verifier[]`), **Red Line** policy summary, and native fallback safety boundary |
| `.claude/linear-mode-roles.json` | Canonical JSON | Sorted-key machine-readable mapping of validated `roles`, `redLine`, `modelAliases`, `cliDefaultModels`, and `transportPolicy` |

- Re-running `/setup-linear-mode` with identical configuration leaves both files untouched (`changed: false`, byte-identical output).
- Updating any **Role** tier or **Red Line** rule cleanly refreshes both files atomically (`changed: true`).

## Environment Detection & Provable Capability Matrix

Outside Herdr (`HERDR_ENV !== "1"`), `resolveCapabilityMatrixFromContext` (`src/dispatch/role-dispatch.ts`) identifies Claude Code via `CLAUDECODE` or `CLAUDE_CODE` (or explicit `explicitHost: "claude-code"`) and declares the following provable Startup Gate **Capability Matrix**:

| Capability | Default Status | Rationale |
| --- | --- | --- |
| `crossVendorBlindReview` | `MISSING` (`false`) | Host-native Claude Code subagents run within a single vendor session and cannot spawn independent cross-vendor CLI blind **Review** panels without Herdr + `patmat` |
| `readOnlySandbox` | `supported` (`true`) | Claude Code supports read-only / plan permission boundaries for **Reviewer** subagents |
| `paneHardExhaustionTakeover` | `MISSING` (`false`) | No external Herdr pane observability or **Run Watchdog** hard-exhaustion takeover |
| `independentProcessCancel` | `MISSING` (`false`) | Native subagents share the parent session lifecycle without external pane termination |
| `worktreeIsolation` | `supported` (`true`) | Claude Code supports isolated git worktrees per task |

## Safety Lockout & Landing Behavior

Because `crossVendorBlindReview`, `paneHardExhaustionTakeover`, and `independentProcessCancel` are missing in Claude Code native fallback:

1. `evaluateAutoMergeLockPolicy` (`src/domain/landing-policy.ts`) **refuses unattended auto-merge** even if `full_auto` is requested.
2. Landing mode is locked to `candidate_pr_only`.
3. Every verified candidate PR is routed into the **Human Queue** (`category: "cli_capability_blocked"`) with explicit recovery instructions.
4. `createRoleDispatcher` (`src/dispatch/role-dispatch.ts`) still enforces the v1 trust boundary by stripping GitHub write tokens (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_API_TOKEN`) on non-**Coordinator** roles.
5. **Audit Digest** embeds a redacted degradation summary via `buildDegradedAuditSection` (`src/audit/digest.ts`, persisted on `AuditDigest.degradation`) listing the degraded transport mode, exact missing capabilities, and why candidate PRs were routed to the **Human Queue**.
