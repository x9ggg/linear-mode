# Coding Standards

Mechanical checks run automatically via `npm run check` (`static-check`, `typecheck`, `dry`, and `crap` with full test coverage) covering syntax, strict types, import cycles, dead exports, unsafe TS escapes, test source reads, CRAP, and DRY.
**Review** focuses strictly on the engineering judgement calls below; apply every rule alongside [roles/reviewer.md](./roles/reviewer.md).

## Module layering

Keep `src/domain/types.ts` as the zero-dependency domain root for cross-module types and enum constants. Business modules (`audit/`, `dispatch/`, `orchestrator/`, `cli/`, `state/`) depend strictly downward toward domain types and lower-level primitives.

## Crash-safe locking & state guards

Persist lock and stale-reclaim guard holder metadata atomically via temp file + `fsync` + `linkSync`/`renameSync`, paired with stale-holder recovery (as in `src/state/checkpoint.ts`). Every lock or reclaim guard carries recoverable holder metadata rather than a metadata-less sentinel file that deadlocks after a crash.

## Per-target fault isolation

Multi-target probes—such as **Preflight** per-CLI checks—capture per-target transport or execution errors into structured findings and continue probing remaining targets rather than aborting sibling probes.

## Signal channel hygiene

Route unclassified or synthetic failure text through filtered output channels (`paneOutput`), reserving privileged unfiltered CLI-only channels (`cliStderr`) exclusively for genuine CLI stderr so synthetic messages cannot bypass output filtering.

## Polling & CLI boundary honesty

Wire async polling parameters (such as `pollIntervalMs`) to a real default timer backoff whenever an injected `sleep` callback is omitted. Validate CLI numeric and enum flags at entry before any filesystem, Git, or transport side effect runs.

## Behavioral testing

Verify public contracts and runtime behavior at module seams using real fixtures and concurrency setups. Keep public option interfaces free of test-only lifecycle hooks when real fixtures or concurrency work, and assert observable outputs rather than internal structures or raw source text. When reviewing live adapter changes (`src/adapters/live/*`), verify mocked CLI flags and JSON payloads match captured runtime schemas in [docs/herdr-patmat-runtime.md](./docs/herdr-patmat-runtime.md) and `tests/fixtures/herdr-patmat-contract.json` rather than simplified synthetic shapes.

## Runtime baseline & vocabulary

Target Node.js >= 26 native TypeScript with zero external runtime npm dependencies. Name domain concepts using [GLOSSARY.md](./GLOSSARY.md) vocabulary and verify conformance with accepted ADRs in [`docs/adr/`](./docs/adr/).
