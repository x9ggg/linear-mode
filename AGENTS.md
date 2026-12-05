## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues for `x9ggg/linear-mode` (using the `gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role triage label vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at repo root). See `docs/agents/domain.md`.

## Engineering & runtime

- **Code review**: Read `CODING_STANDARDS.md` when reviewing code (engineering judgement calls beyond automated gates).
- **Quality gates**: Wire `.githooks` once per clone via `npm run install-hooks`; iterate with `npm run check:fast` + affected tests (`node --test tests/<file>.test.ts`), and run `npm run check` before committing.
- **Herdr/`patmat` runtime**: Read `docs/herdr-patmat-runtime.md` when changing or reviewing Herdr/`patmat` live adapters or the smoke harness; verify live adapter changes with `npm run check:live-contract` and `--live-patmat-cli`.
