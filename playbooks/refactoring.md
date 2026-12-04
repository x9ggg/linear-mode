# Playbook: Refactoring (`refactoring`)

Standardized **Linear Mode** **Playbook** for structural simplification while strictly preserving externally observable behavior.

## Entry & Locking Contract

- **Coordinator** locks the **Ticket** once to `refactoring` in `playbook-routes.json` outside worktrees; mid-**Ticket** **Playbook** drift is rejected.
- Lands strictly via isolated branch PR + deterministic **Merge Gate** (`ADR-0002`).

## Mandatory Stages

1. **Behavior-Pinning Research (`Researcher`)**
   - Identify structural smells (high CRAP complexity, duplication >= 0.8, tangled boundaries, dead code) and enumerate every externally observable contract that MUST remain invariant.
   - Record target module seams and behavior-pinning test coverage gaps in shared research notes.
2. **Behavior Lock & Structural Refactor (`Implementer`)**
   - Follow `ub-mode` *Refactoring*: **Pin what the code does -> Change the structure -> Prove the behavior did not change.**
   - Add missing behavioral pinning tests first and confirm green before altering production structure.
   - Subtract unnecessary complexity before adding new abstractions; avoid mixing unrelated feature changes into the refactor PR.
3. **`ub-mode` Quality & Pre-Review Cleanup (`Implementer`)**
   - Verify complexity reduction (`crapper`), duplicate elimination (`dryer`), and mutation strength (`mutator`) when installed, or apply principle checklists when absent without false **Circuit Breaker**.
   - Complete `unslop`, redundant-comment cleanup, action + reason log, and pre-side-effect **Red Line** validation.
4. **Parallel Blind Review & Clean-Checkout Verification (`Reviewer` + `Verifier`)**
   - Blind **Reviewer** seats confirm genuine structural improvement, absence of accidental behavioral changes, and adherence to repo standards / `ub-mode`.
   - Clean-checkout **Verifier** proves zero behavior regression on exact `headSha` with persistent external evidence artifacts.
   - Blocking defects iterate up to 3 code-fix rounds with **Attack the Premise** enforcement before triggering a **Ticket**-level **Circuit Breaker**.
5. **SHA-Bound Merge Gate, Reconciliation & Safe Cleanup (`Coordinator`)**
   - Merge with `--match-head-commit <headSha>`, reconcile remote `MERGED` + landed SHA, and execute safe cleanup while keeping external Run Ledger and evidence intact.

## Mandatory Checklist

- [ ] Existing externally observable behavior pinned by automated tests before structural edits.
- [ ] Structural change delivered without unintended behavior drift or unrelated feature additions.
- [ ] Complexity/duplication/dead-code metrics improved (or principle-audited when tools are absent).
- [ ] `unslop`, redundant-comment cleanup, action + reason log, and **Red Line** checks passed.
- [ ] Exact-SHA blind **Review** + clean **Verification** `PASS` recorded in local Run Ledger before **Merge Gate**.
