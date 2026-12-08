<p align="right">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Linear Mode — Unattended multi-agent software delivery workflow: Spec and Startup Gate to Tickets, Blind Review plus Clean Verification, SHA-bound Merge Gate, and Push-Right Human Queue">
</p>

**Linear Mode** is an unattended end-to-end delivery workflow for AI coding agents. Align with your agent to finalize a **Spec**, confirm one front-loaded Startup Gate, and let 5 isolated **Roles** autonomously split **Tickets**, research, implement in isolated worktrees, run cross-vendor blind **Review** and clean-checkout **Verification**, and land verified PRs through a SHA-bound **Merge Gate**—pushing human-only decisions to the **Human Queue** and summarizing the run in a redacted **Audit Digest**.

## Quick Install & Upgrade

Requires **Node.js >= 26** (native TypeScript execution, zero external runtime npm dependencies) and **Git**.

### One-line install (with interactive Agent picker)

```bash
curl -fsSL https://raw.githubusercontent.com/x9ggg/linear-mode/main/install.sh | bash
```

The installer clones Linear Mode into `~/.local/share/linear-mode`, links the `linear-mode` CLI shim into `~/.local/bin`, detects which coding agents are installed on your machine, and lets you select where to install the 3 skills (`linear-mode`, `setup-linear-mode`, `linear-retro`):

```text
Select target Agents for Linear Mode skills (scope: global):
  Use Up/Down (or j/k) to move, Space (or 1-8) to toggle, a for all/detected, Enter to confirm, q to cancel.

 > [x] 1. Claude Code          ~/.claude/skills             [detected: cli+dir]
   [x] 2. Codex CLI            ~/.codex/skills              [detected: cli+dir]
   [ ] 3. Cursor               ~/.cursor/skills             [not detected]
   [x] 4. Antigravity          ~/.gemini/config/skills      [detected: cli+dir]
   [ ] 5. Gemini CLI           ~/.gemini/skills             [not detected]
   [ ] 6. OpenCode             ~/.config/opencode/skills    [not detected]
   [ ] 7. Kimi CLI             ~/.kimi/skills               [not detected]
   [x] 8. Shared Agent Skills  ~/.agents/skills             [detected: dir]
```

Skills are symlinked by default so upgrades apply across every selected agent immediately.

### One-line upgrade

Run the same command again—or call the installed CLI directly:

```bash
# Either re-run the one-liner (pulls latest commits & re-syncs your selected agents)
curl -fsSL https://raw.githubusercontent.com/x9ggg/linear-mode/main/install.sh | bash

# Or upgrade directly with the installed CLI
linear-mode upgrade

# Upgrade and change which agents receive the skills
linear-mode upgrade --reconfigure
```

### Or paste one sentence into your Agent

If you prefer having your coding agent run the installer for you, send it:

> Run `curl -fsSL https://raw.githubusercontent.com/x9ggg/linear-mode/main/install.sh | bash -s -- --yes` to install or upgrade Linear Mode skills for my detected agents, then verify `linear-mode --help`.

<details>
<summary>Non-interactive flags, project-scoped installs, and supported Agent targets</summary>

```bash
# Install non-interactively into specific agents
curl -fsSL https://raw.githubusercontent.com/x9ggg/linear-mode/main/install.sh | bash -s -- --agents claude,codex,agy

# Install into all locally detected agents without prompts
curl -fsSL https://raw.githubusercontent.com/x9ggg/linear-mode/main/install.sh | bash -s -- --yes

# Install into a single repository (copy mode instead of symlink)
linear-mode install --scope project --project-dir /path/to/repo --mode copy --agents claude,cursor

# Inspect detected agents and skill directories without writing to disk
linear-mode install --list-agents

# Pin or upgrade to a specific branch or release tag
linear-mode upgrade --ref v0.2.0
```

| Agent ID | Coding Agent | Global Skills Path | Project Skills Path |
| --- | --- | --- | --- |
| `claude` | Claude Code | `~/.claude/skills/` | `.claude/skills/` |
| `codex` | Codex CLI | `~/.codex/skills/` | `.agents/skills/` |
| `cursor` | Cursor | `~/.cursor/skills/` | `.cursor/skills/` |
| `agy` | Antigravity | `~/.gemini/config/skills/` | `.agents/skills/` |
| `gemini` | Gemini CLI | `~/.gemini/skills/` | `.gemini/skills/` |
| `opencode` | OpenCode | `~/.config/opencode/skills/` | `.opencode/skills/` |
| `kimi` | Kimi CLI | `~/.kimi/skills/` | `.kimi/skills/` |
| `agents` | Shared Agent Skills | `~/.agents/skills/` | `.agents/skills/` |

</details>

## First Run

Once the skills are installed in your agent, run three slash workflows in order:

1. **`/setup-linear-mode`** — Probes installed CLIs (no API calls), generates your 5-**Role** dual **Model Tier** config (Primary + Secondary fallback), checks for fake reviewer heterogeneity or shared quota pools, and syncs host adapter rules (`claude-code`, `cursor`, `agent-skills`).
2. **`/linear-mode`** — Runs zero-side-effect **Preflight**, freezes a single Startup Gate snapshot (repo, baseline SHA, **Spec** hash, authorized writes, **Red Line**, budgets), splits prefix-safe **Tickets**, and executes the delivery loop to completion.
3. **`/linear-retro`** — Walks you through the redacted **Audit Digest** and **Run Ledger** evidence after a run, splitting follow-ups cleanly into **Product Code Correction Tickets** and future-runs-only **Governance Ratchets**.

## Why Linear Mode Is Different

- **One Startup Gate, zero mid-run interruptions**: Human-only work and tripped **Circuit Breakers** are pushed right into the **Human Queue** (**Push-Right**), so independent **Tickets** keep shipping instead of blocking on chat approvals.
- **No self-review, no self-merge**: Non-**Coordinator** **Roles** run with GitHub write tokens stripped. **Reviewer** seats run blind across heterogeneous vendors in read-only sandboxes; **Verifier** runs in a clean detached checkout pinned to the exact PR `headSha`.
- **SHA-bound deterministic Merge Gate**: Merging requires matching the exact approved commit SHA (`--squash --match-head-commit`), backed by an external local **Run Ledger** outside git worktrees—never GitHub PR comment heuristics.
- **Fail-closed outside Herdr**: Full unattended auto-merge requires [Herdr + `patmat`](./docs/adr/0001-herdr-patmat-first-class-transport.md) (`HERDR_ENV=1`). Outside Herdr, Linear Mode automatically falls back to host-native subagents and locks landing to `candidate_pr_only` -> **Human Queue**.
- **Quota & crash resilience**: Dual **Model Tiers** support active Soft **Handoff** and external Hard Takeover via a run-scoped **Run Watchdog** fenced by monotonically increasing **Lease Epochs**, preventing stale coordinators from double-writing.

## Architecture & Trust Boundaries

<p align="center">
  <img src="./assets/readme/architecture.svg" width="100%" alt="Linear Mode layered trust architecture: Trusted Control Plane with Coordinator, Run Checkpoint, Run Ledger, and Merge Gate; Herdr plus patmat transport seam with fail-closed native fallback; and 4 token-stripped isolated Worker Roles">
</p>

- **Trusted Control Plane**: Only **Coordinator** and the **Merge Gate** retain GitHub write/merge permissions. **Run Checkpoint** (`leaseEpoch`, budgets, `pending_intent` journal) and **Run Ledger** (round verdicts and **Verification** evidence) live strictly outside git worktrees so worktree cleanup or worker faults cannot corrupt state.
- **Transport Seam ([ADR-0001](./docs/adr/0001-herdr-patmat-first-class-transport.md))**: Under `HERDR_ENV=1`, worker panes launch with `GH_TOKEN` / `GITHUB_TOKEN` stripped via `herdr tab create --env` + `herdr agent start` and coordinate via `patmat`. Outside Herdr, the Startup Gate declares a provable Capability Matrix and locks missing-prerequisite runs to `candidate_pr_only`.
- **Per-Ticket Small PRs ([ADR-0002](./docs/adr/0002-per-ticket-pr-and-local-merge-gate.md))**: Defaults to prefix-safe vertical-slice PRs merged sequentially through the local **Merge Gate**, with an opt-in `spec_integration_branch` mode when a **Spec** requires all-or-nothing landing.

## Included Skills & CLI

### Skills (`skills/`)

| Skill | Workflow | Definition |
| --- | --- | --- |
| `/setup-linear-mode` | Probe CLIs, configure 5 **Roles** + dual **Model Tiers**, guard global **Red Lines**, sync host adapters | [skills/setup-linear-mode/SKILL.md](./skills/setup-linear-mode/SKILL.md) |
| `/linear-mode` | **Preflight**, Startup Gate freeze, reviewless DAG split, autonomous **Ticket** loop, **Merge Gate**, **Audit Digest** | [skills/linear-mode/SKILL.md](./skills/linear-mode/SKILL.md) |
| `/linear-retro` | Post-run spot-check retrospective, strictly separating code fix **Tickets** from **Governance Ratchets** | [skills/linear-retro/SKILL.md](./skills/linear-retro/SKILL.md) |

### CLI Reference (`linear-mode <command> --help`)

| Command | Purpose |
| --- | --- |
| `install` | Detect installed agents, interactively select targets, install skills and global CLI shim |
| `upgrade` | Fast-forward the managed clone (`--ref` optional) and re-sync all installed agent skills |
| `uninstall` | Remove managed skills and the CLI shim (`--agents`, `--all`, `--scope`, `--skills`, `--keep-bin`, `--dry-run`); unmanaged files are never touched |
| `setup` | Detect agent CLIs and generate/validate 5-**Role** dual **Model Tier** configuration |
| `sync-hosts` | Render deterministic host-native rules & configs (`claude-code`, `cursor`, `agent-skills`) |
| `preflight` | Run zero-side-effect checks across Git remote, branch protection, skills, worktree parent, and Herdr + `patmat` |
| `merge-gate` | Evaluate (`evaluateMergeGate`) or execute (`--execute`) SHA-bound **Merge Gate** landing |
| `checkpoint` | Inspect **Run Checkpoint**, manage **Lease Epoch**, or pause/reconcile |
| `health` | Classify CLI quota/context health or synthesize redacted **Handoff** packages |
| `audit-digest` | Validate, redact, render, and deliver **Audit Digest** |
| `retro` | Load **Audit Digest** and redacted **Run Ledger** evidence for `/linear-retro` |

## Requirements, Limits & Quality Gates

- **Runtime**: Node.js `>= 26.0.0`, Git, zero external runtime npm dependencies (`package.json` has no `dependencies`).
- **Unattended auto-merge**: Requires running inside Herdr (`HERDR_ENV=1`) with `patmat` and `gh` configured; outside Herdr, runs degrade honestly to `candidate_pr_only`.
- **Current scope**: Linear Mode ships all core deep modules, 3 installable agent skills, and 11 CLI commands (`install`, `upgrade`, `uninstall`, `setup`, `sync-hosts`, `preflight`, `merge-gate`, `checkpoint`, `health`, `audit-digest`, `retro`). Orchestration is driven by your **Coordinator** agent following the skills and calling the deterministic CLI gates.

### Local development checks

```bash
npm run install-hooks       # Wire .githooks/pre-commit once per clone
npm run check:fast          # Fast loop: static-check, typecheck, dry
npm run check               # Full gate: static-check, typecheck, dry:tests, dry, crap (CRAP <= 10)
npm test                    # Run offline behavioral test suite
npm run test:coverage       # Run tests with line/branch/function coverage gates
npm run check:live-contract # Verify Herdr 0.9.5 + patmat live CLI contract (-- --require-live)
npm run mutate              # Run mutation testing on src/
```

## Further Reading

- Domain vocabulary: [GLOSSARY.md](./GLOSSARY.md)
- Architectural decisions: [ADR-0001](./docs/adr/0001-herdr-patmat-first-class-transport.md), [ADR-0002](./docs/adr/0002-per-ticket-pr-and-local-merge-gate.md)
- Engineering standards & role prompts: [CODING_STANDARDS.md](./CODING_STANDARDS.md), [`roles/`](./roles/), [`playbooks/`](./playbooks/), [`adapters/`](./adapters/)
- Verified Herdr + `patmat` runtime contract & smoke evidence: [docs/herdr-patmat-runtime.md](./docs/herdr-patmat-runtime.md), [docs/smoke-evidence.md](./docs/smoke-evidence.md)

## License

[MIT](./LICENSE)
