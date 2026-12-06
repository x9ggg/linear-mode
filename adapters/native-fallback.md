# Non-Herdr Native Subagent Fallback Protocol

This document defines the portable fallback protocol implemented in `src/dispatch/role-dispatch.ts` and `src/domain/landing-policy.ts` per `docs/adr/0001-herdr-patmat-first-class-transport.md`.

## 1. Automatic Transport Detection (`resolveCapabilityMatrixFromContext`)

- **First-class default**: When `HERDR_ENV === "1"` (and host-native fallback is not explicitly forced), **Linear Mode** runs on Herdr + `patmat` (`mode: "herdr-patmat"`, `degraded: false`).
- **Automatic fallback**: Whenever `HERDR_ENV !== "1"` (missing, `"0"`, etc.), **Linear Mode** automatically switches to `mode: "host-native-subagent"` (`degraded: true`) and identifies the active host:
  - `CLAUDECODE` / `CLAUDE_CODE` -> `claude-code`
  - `CURSOR_AGENT` / `CURSOR_TRACE_ID` -> `cursor`
  - `AGENT_SKILLS_HOST` -> `agent-skills`
  - Otherwise -> `generic` (fail-closed)
- **Explicit selection**: Callers may explicitly select `forcedMode: "host-native-subagent"` (even inside Herdr). Attempting to force `forcedMode: "herdr-patmat"` when `HERDR_ENV !== "1"` is rejected at entry.

## 2. Provable Startup Gate Capability Matrix (`resolveCapabilityMatrixFromContext`)

At the Startup Gate, `resolveCapabilityMatrixFromContext` (`src/dispatch/role-dispatch.ts`) emits a deterministic `CapabilityMatrixDeclaration` (and `startupGateMarkdown`) explicitly declaring five provable boolean capabilities:

1. `crossVendorBlindReview` — independent cross-vendor heterogeneous **Reviewer** blind panel
2. `readOnlySandbox` — host-enforced read-only sandbox for **Reviewer** execution
3. `paneHardExhaustionTakeover` — external pane monitoring and **Run Watchdog** hard-exhaustion takeover
4. `independentProcessCancel` — external cancellation/termination of stalled subagent processes
5. `worktreeIsolation` — isolated git worktrees per **Ticket**

Hosts never claim capabilities they cannot prove. Unknown (`generic`) and generic `.agents/skills` (`agent-skills`) hosts default fail-closed (`false` for all five).

## 3. Hard Auto-Merge Lockout (`evaluateAutoMergeLockPolicy`)

Three capabilities are **hard prerequisites** for unattended `full_auto` merging (`AUTO_MERGE_REQUIRED_CAPABILITIES` in `src/domain/types.ts`):

- `crossVendorBlindReview`
- `paneHardExhaustionTakeover`
- `independentProcessCancel`

Whenever **ANY** of these three capabilities is `false` (in either the frozen Startup Gate snapshot or the runtime capability matrix):

- `evaluateAutoMergeLockPolicy` (`src/domain/landing-policy.ts`) and `freezeRunSnapshot` (`src/preflight/gate.ts`) **refuse unattended auto-merge** (`allowAutoMerge: false`, `effectiveLandingMode: "candidate_pr_only"`) even if the caller requests `full_auto`.
- Every verified candidate PR is routed into the **Human Queue** (`category: "cli_capability_blocked"` / `human_queue`) with exact missing prerequisites and a concrete manual review/merge recovery entry point.
- Unattended auto-merge is **never** bypassed in degraded mode.

## 4. Thin Host-Native Dispatch & v1 Trust Boundary (`createRoleDispatcher`)

- `createRoleDispatcher` (`src/dispatch/role-dispatch.ts`) transparently routes non-Herdr matrices to its internal host-native executor.
- Prefixes every prompt with the canonical dispatch tag `[linear-mode run=... ticket=... attempt=... seat=...]`.
- Enforces the v1 layered trust boundary by stripping `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, and `GITHUB_API_TOKEN` for all non-**Coordinator** roles.
- Honestly separates `readOnlyRequested` (`role === "Reviewer"`) from `readOnlyEnforced` (`readOnlyRequested && capabilities.readOnlySandbox`).
- Bounds every host-native invocation with a strictly positive finite `timeoutMs`, classifies failures through `classifyAgentHealth`, and explicitly surfaces `independentCancelAvailable` on failures/timeouts.

## 5. Redacted Audit Digest Degradation Summary (`buildDegradedAuditSection`)

At run completion, the **Audit Digest** (`src/audit/digest.ts`) embeds a redacted `## Transport Mode & Degradation Summary` section via `buildDegradedAuditSection` passed into `buildAuditDigest` (`AuditDigest.degradation`) that clearly records:

- Active transport mode (`host-native-subagent`) and host identifier
- Degraded mode flag and effective landing mode (`candidate_pr_only`)
- Complete 5-capability matrix (`supported` vs `MISSING`)
- Exact missing auto-merge prerequisites and why verified candidate PRs were routed to the **Human Queue**
- Candidate PRs routed to the **Human Queue** and any degradation notes

All text and structured fields pass through `redactSensitiveText` / `redactJsonValue` (`src/ledger/redaction.ts`) so local home paths, tokens, API keys, and auth headers are never leaked.
