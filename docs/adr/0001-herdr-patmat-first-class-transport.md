---
status: accepted
---

# Herdr + patmat as First-Class Multi-Agent Transport

We use Herdr (`herdr worktree`, `herdr agent`, `herdr notification`) and `patmat` (`spawn`, `ask`, `reply`, `tell`, `dismiss`, `who`) as the first-class default multi-agent transport and orchestration bus for Linear Mode, while retaining a thin fallback adapter to host-native subagents (Claude Code, Cursor, `.agents/skills`) when running outside Herdr. For Coordinator hard-exhaustion recovery without building a persistent daemon, each run uses a run-scoped Watchdog paired with a monotonic `lease_epoch` single-writer fence.

## Considered Options

- **Host-native subagents only (pstack / matt skills default)**: Simpler zero-dependency setup inside a single IDE/CLI, but cannot span heterogeneous vendor CLIs (e.g., Claude + Codex + Antigravity + Grok) in one panel and cannot externally inspect panes to recover from hard quota exhaustion.
- **Standalone custom orchestrator daemon + multi-identity container sandbox**: Full programmatic process control and OS-level isolation, but heavy setup/maintenance cost that undermines single-developer daily adoption and quick Markdown-based workflow iteration.
- **Herdr + patmat first-class with layered v1 trust, run-scoped Watchdog, and native-subagent fallback (chosen)**: Unlocks cross-CLI heterogeneous review/verification panels, worktree isolation, live pane observability, and deterministic hard-exhaustion takeover while keeping v1 lightweight and Markdown-first.

## Consequences

- **Startup Preflight & trust boundary**: Every run validates dynamic worktree trust, non-interactive AFK flags, and per-CLI spawn→ACK→reply under bounded `herdr agent wait --timeout` before touching external state; worktrees live under a pre-trusted parent directory where supported by the target CLI.
- **Layered v1 trust model**: v1 targets user-trusted local repositories and guards against agent mistakes/overreach rather than hostile OS-level privilege escalation. Implementer and Verifier subagents run with stripped GitHub write tokens (`GH_TOKEN` cleared) and Reviewers run in CLI read-only sandbox modes where supported, keeping merge capability exclusively in the Coordinator/Merge Gate entry point; containerization and dedicated GitHub Apps are deferred to v2.
- **Cross-pane takeover & cleanup**: Because `patmat dismiss` enforces creator-pane ownership, a Secondary Coordinator taking over under an incremented `lease_epoch` closes orphaned child panes via recorded `pane_id` (`herdr pane`/`herdr tab`) or isolates the previous worktree and allocates a fresh one.
- **Fallback degradation**: Outside Herdr, the fallback adapter explicitly declares missing capabilities (such as cross-vendor blind review or pane-level hard-exhaustion takeover) and defaults to producing candidate PRs for the Human Queue rather than promising unattended auto-merge.
- **Live runtime invariants**: Herdr 0.9.5 + `patmat` live adapters and smoke harnesses follow the verified runtime constraints in [docs/herdr-patmat-runtime.md](../herdr-patmat-runtime.md).
