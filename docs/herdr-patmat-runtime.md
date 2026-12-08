# Herdr + `patmat` Runtime Invariants (Herdr 0.9.5)

Live-verified runtime constraints for Herdr 0.9.5 and `patmat` relied on by the unified transport (`src/transport/herdr-adapter.ts`, `src/transport/internal/herdr-driver.ts`) and smoke harnesses (`scripts/smoke-herdr-patmat.ts`). See [ADR-0001](./adr/0001-herdr-patmat-first-class-transport.md) for transport architecture and [smoke-evidence.md](./smoke-evidence.md) for captured live verification output.

## Agent-pane requirement & `--full-name` addressing

Run `patmat card` and `patmat ask` inside recognized coding-agent panes spawned via `patmat spawn <kind>` (`codex`, `claude`, `gemini`, `grok`, `kimi`, `agy`) or started via `herdr agent start <fullName> --kind <kind> --pane <pane_id>`. Plain shell panes lack agent identity and fail with `herdr does not see an agent in this pane`.

Pass `--full-name <address>` alongside `--name <label>` on `patmat spawn`: `--name` sets only the sidebar display label (`tokens.short`), whereas `patmat ask <target>`, `patmat tell <target>`, and `patmat dismiss <target>` address the agent's roster `name` (`--full-name`). `patmat tell <target>` reads its message body from stdin and accepts no `-s` subject flag. When dismissing a still-working agent after timeout, retry with `patmat dismiss <target> --force` before falling back to `herdr pane close <pane_id>`. Run live agents inside a pre-trusted `--cwd` directory to avoid CLI directory-trust confirmation prompts.

## `--env` dual-path isolation & Step 2 rollback

Herdr 0.9.5 new tabs inherit the host Herdr daemon environment, and `patmat spawn` has no `--env` flag:

- **Empty `env` (`unset` and `set` empty/omitted)**: Spawn via `patmat spawn <cli> --name <name> --full-name <fullName> --role <role> --cwd <cwd> [-- ...]`, which preserves `tokens.parent` creator-pane ownership.
- **Non-empty `env`**:
  1. Create an isolated tab/pane via `herdr tab create --no-focus --cwd <dir> --label <name> [--env KEY=] [--env KEY=VAL]` (`KEY=` clears inherited daemon variables such as `GH_TOKEN`/`GITHUB_TOKEN` on non-Coordinator roles).
  2. Start the agent in that pane via `herdr agent start <fullName> --kind <cli> --pane <paneId> [--timeout <ms>] [-- ...]` (max `--timeout` `300000` ms).
  3. On any Step 2 failure, timeout, or `"blocked"` status, immediately roll back with `herdr pane close <paneId>` so zero tabs/panes leak. Note that `herdr tab create` + `herdr agent start` omits `tokens.parent`, so reclaim falls back to `herdr pane close <paneId>`.

## Notifications

Deliver notifications via `herdr notification show <TITLE> [--body <TEXT>] [--sound none|done|request]`.

## PTY echo race

`herdr pane run` echoes submitted command text to the PTY immediately, so `herdr pane wait-output --match <TOKEN>` false-matches whenever `<TOKEN>` appears verbatim in the command. Split printed completion markers across shell arguments (for example, `printf 'CARD_%s\n' DONE` when matching `CARD_DONE`), and strip ANSI escapes and echoed `(subject, body)` lines before matching replies.

## `patmat who --json` & `herdr agent wait` schema

Herdr 0.9.5 may nest card metadata (`short`, `name`, `role`, `doing`, `parent`) under `entry.tokens` alongside top-level fields (`name`, `pane_id`, `terminal_id`, `focused`). Read card metadata from `entry.tokens` first, falling back to top-level keys (`name`, `role`, `doing`). `herdr agent wait` JSON returns the agent's lifecycle state under `result.agent.agent_status` (alongside `state`/`status` fallbacks).

## Sandbox & socket access

Direct `herdr` and `patmat` CLI commands talk to the local host Herdr Unix socket and require unsandboxed host execution (or `patmat` MCP tools when exposed by the host).

## Live CLI runtime flags (`codex` 0.174+ & `agy` 1.5+)

- **`codex` (`codex-cli` 0.174+)**: Interactive mode does not accept `--full-auto` or `--reasoning-effort`. Non-Reviewer AFK dispatch passes `-a never -s workspace-write`, reasoning budgets pass `-c model_reasoning_effort=<level>`, and read-only `Reviewer` dispatch passes `-a never -s read-only` (omitting `-a never` defaults to `-a on-request` and stalls headless panes on approval prompts). For unattended MCP `patmat` tool calls inside Codex panes, pre-approve the `patmat` MCP server/tools in host Codex configuration (`~/.codex/config.toml`).
- **`agy` (Antigravity CLI 1.5.26+)**: Non-Reviewer AFK dispatch passes `--dangerously-skip-permissions`, `--effort` accepts `low|medium|high|xhigh|max` (so `reasoningBudget: "none"` omits `--effort`), and read-only `Reviewer` dispatch passes `--mode plan` without `--dangerously-skip-permissions`.
