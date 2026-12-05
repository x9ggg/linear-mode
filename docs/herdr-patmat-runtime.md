# Herdr + `patmat` Runtime Invariants (Herdr 0.9.5)

Live-verified runtime constraints for Herdr 0.9.5 and `patmat` relied on by live adapters (`src/adapters/live/herdr-patmat-probe.ts`) and smoke harnesses (`scripts/smoke-herdr-patmat.ts`). See [ADR-0001](./adr/0001-herdr-patmat-first-class-transport.md) for transport architecture and [smoke-evidence.md](./smoke-evidence.md) for captured live verification output.

## Agent-pane requirement

Run `patmat card` and `patmat ask` inside recognized coding-agent panes spawned via `patmat spawn <kind>` (`codex`, `claude`, `gemini`, `grok`, `kimi`, `agy`). Plain shell panes lack agent identity and fail with `herdr does not see an agent in this pane`.

## PTY echo race

`herdr pane run` echoes submitted command text to the PTY immediately, so `herdr pane wait-output --match <TOKEN>` false-matches whenever `<TOKEN>` appears verbatim in the command. Split printed completion markers across shell arguments (for example, `printf 'CARD_%s\n' DONE` when matching `CARD_DONE`), and strip ANSI escapes and echoed prompt lines before matching probe replies.

## `patmat who --json` schema

Herdr 0.9.5 may nest card metadata (`short`, `name`, `role`, `doing`) under `entry.tokens` alongside top-level fields (`pane_id`, `terminal_id`, `focused`). Read card metadata from `entry.tokens` first, falling back to top-level keys (`name`, `role`, `doing`).

## Sandbox & socket access

Direct `herdr` and `patmat` CLI commands talk to the local host Herdr Unix socket and require unsandboxed host execution (or `patmat` MCP tools when exposed by the host).
