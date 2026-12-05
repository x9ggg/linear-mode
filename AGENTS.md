## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues for `x9ggg/linear-mode` (using the `gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role triage label vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at repo root). See `docs/agents/domain.md`.

## Engineering & runtime

- **Code review**: Read `CODING_STANDARDS.md` when reviewing code (engineering judgement calls beyond automated gates).
- **Quality gates**: Run `npm run check:fast` while iterating and `npm run check` before committing.
- **Herdr/`patmat` runtime**: Read `docs/herdr-patmat-runtime.md` when changing Herdr/`patmat` live adapters or the smoke harness.
