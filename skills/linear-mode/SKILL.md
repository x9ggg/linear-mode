---
name: linear-mode
description: Launch unattended Linear Mode delivery from a finalized Spec by running zero-side-effect Preflight probes and locking an immutable Run Snapshot at the unique front-loaded Startup Gate before any remote writes occur.
---

# `/linear-mode`

Execute unattended end-to-end delivery from a finalized **Spec** with a single front-loaded human gate and zero mid-run interruptions.

All domain terms follow `GLOSSARY.md` (`Linear Mode`, `Spec`, `Ticket`, `Preflight`, `Role`, `Model Tier`, `Red Line`, `Human Queue`, `Merge Gate`, `Circuit Breaker`, `Run Checkpoint`, `Push-Right`, `Audit Digest`). Architectural invariants live in `docs/adr/0001-herdr-patmat-first-class-transport.md` and `docs/adr/0002-per-ticket-pr-and-local-merge-gate.md`.

## Step 1: Zero-Side-Effect Preflight

Run `runPreflight` (`src/preflight/probe.ts`) before performing any external write or dispatching delivery work:

1. **Remote & Baseline Branch**: Verify via read-only remote inspection (`git ls-remote`) that the target repository is non-empty and the default baseline branch resolves to a valid 40-character commit SHA. Block immediately on empty repositories, unreachable remotes, or missing baseline branches.
2. **Branch Protection Compatibility**: Inspect branch protection on the baseline branch. Flag required external human approvals (without a configured dedicated approval bot) and disabled squash merges as blocking `full_auto` auto-merge and eligible only for explicit `candidate_pr_only` degradation (routing verified PRs to the **Human Queue**).
3. **Credentials & Composed Skills**: Verify required credentials exist (never printing secret values) and required composed skills (`grill-with-docs`, `to-spec`, `tdd`, `ub-mode`, `handoff`, `pat-mat`, or repository-configured list) are installed, recording each skill's version/hash for snapshot freezing.
4. **Pre-Trusted Dynamic Worktree Parent**: Verify `worktreeParentDir` is a controlled, non-root, pre-trusted absolute directory. Never modify CLI trust stores or expand directory trust scope.
5. **Bounded `spawn -> ACK -> reply` Connectivity Probe**: For every enabled CLI & **Model Tier** across all 5 **Roles**, run a side-effect-free `spawn -> ACK -> reply` probe inside `worktreeParentDir` with strictly positive finite `ackTimeoutMs` and `replyTimeoutMs` bounds. Always clean up ephemeral probe agents afterward.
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
3. **Preflight Gate Enforcement**: Refuse to freeze whenever `preflight.status === "blocked"` (empty repo, missing base branch, missing credentials/skills, invalid/untrusted worktree parent, invalid timeouts, or any **Role** lacking a healthy tier). When `preflight.status === "degraded"`, refuse `full_auto` and freeze only if the human explicitly opts into `candidate_pr_only` with `degradedModeAcknowledged: true`.
4. **Immutable Frozen Snapshot**: Produce a deeply frozen `FrozenRunSnapshot` carrying a canonical SHA-256 `snapshotHash` before initiating any remote mutation.

**Done when**: `freezeRunSnapshot` returns `{ ok: true, snapshot }` and all subsequent orchestration steps read target repo, baseline SHA, **Spec** hash, authorized writes, **Red Line**, budgets, and model/skill versions exclusively from that frozen snapshot.

## Step 3: Unattended Execution Pipeline

Once the Startup Gate snapshot is frozen, hand control to the **Coordinator** for unattended execution (expanded by downstream workflow components):

- **State & Intent Safety**: Persist **Run Checkpoint**, monotonic **Lease Epoch**, and `pending_intent` journal outside dynamic worktrees (`src/state/`).
- **Splitting & Scheduling**: Produce a prefix-safe **Ticket** DAG mapping 100% of **Spec** acceptance criteria, pushing human-only work right into the **Human Queue** (`src/planner/`, `src/orchestrator/`).
- **Per-Ticket Delivery**: Route each **Ticket** through its **Playbook**, execute independent blind **Review** & clean-environment **Verification**, enforce the SHA-bound **Merge Gate** and two-layer **Red Line**, and emit a redacted **Audit Digest** with Herdr notification upon completion.
