# Linear Mode

Unattended end-to-end software delivery workflow: align with an Agent to finalize a **Spec**, confirm the single startup gate, and let isolated **Roles** autonomously split **Tickets**, research, implement, run independent heterogeneous **Review** and clean **Verification**, and merge through a deterministic SHA-bound **Merge Gate** while pushing human-only work to the **Human Queue** and summarizing results in an **Audit Digest**.

## Domain & Architecture

- Domain vocabulary: [GLOSSARY.md](./GLOSSARY.md)
- Architectural decisions:
  - [ADR-0001: Herdr + patmat as First-Class Multi-Agent Transport](./docs/adr/0001-herdr-patmat-first-class-transport.md)
  - [ADR-0002: Per-Ticket Small PRs with Local SHA-Bound Deterministic Merge Gate](./docs/adr/0002-per-ticket-pr-and-local-merge-gate.md)

## Setup & CLI

- Setup workflow: [skills/setup-linear-mode/SKILL.md](./skills/setup-linear-mode/SKILL.md) (`/setup-linear-mode`)
- Delivery & retrospective workflows: [skills/linear-mode/SKILL.md](./skills/linear-mode/SKILL.md) (`/linear-mode`), [skills/linear-retro/SKILL.md](./skills/linear-retro/SKILL.md) (`/linear-retro`)
- CLI entrypoint (`node bin/linear-mode.ts --help` or `linear-mode <command> --help`):
  - `setup` / `sync-hosts` — initialize 5-**Role** dual **Model Tier** config and sync host adapters (`claude-code`, `cursor`, `agent-skills`)
  - `preflight` — run zero-side-effect **Preflight** checks across Git remote, branch protection, skills, worktree parent, and Herdr+`patmat` transport
  - `merge-gate` — evaluate (`evaluateMergeGate`) or execute (`--execute` → `landVerifiedPullRequest`) SHA-bound **Merge Gate** against local **Run Checkpoint** and **Run Ledger**
  - `checkpoint` / `health` / `audit-digest` / `retro` — manage **Lease Epoch**, classify agent health or synthesize redacted **Handoff** packages, validate/render **Audit Digest**, and load `/linear-retro` evidence

## Development & Quality Checks

Requires Node.js >= 26 (native TypeScript execution, zero external runtime npm dependencies).

```bash
npm run check               # Full quality gate: static-check, typecheck, dry:tests, dry, crap (with test coverage)
npm run check:fast          # Fast local loop: static-check, typecheck, dry
npm run check:live-contract # Verify Herdr 0.9.5 + patmat live CLI contract (-- --require-live)
npm run static-check        # Deterministic checks: import cycles, domain root, unsafe TS escapes, dead exports, test source reads
npm run typecheck           # Offline-first strict TypeScript check (tsc --noEmit)
npm run install-hooks       # Configure Git pre-commit hook (.githooks/pre-commit)
npm test                    # Run behavioral test suite offline
npm run test:coverage       # Run tests with coverage summary
npm run crap                # Enforce CRAP <= 10 on src/ and scripts/
npm run crap:fast           # Enforce CRAP <= 10 on changed files using existing coverage
npm run dry                 # Enforce zero structural duplicates >= 0.8 on src/ and scripts/
npm run mutate              # Run mutation testing on src/
```

- Engineering judgement rules for **Review**: [CODING_STANDARDS.md](./CODING_STANDARDS.md)
- Verified Herdr 0.9.5 + `patmat` runtime invariants & smoke evidence: [docs/herdr-patmat-runtime.md](./docs/herdr-patmat-runtime.md), [docs/smoke-evidence.md](./docs/smoke-evidence.md)
