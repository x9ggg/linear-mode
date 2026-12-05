# Playbook: Bug Fix (`bug-fix`)

Standardized **Linear Mode** **Playbook** for diagnosing and eliminating defects at their root cause without introducing symptom-hiding guards.

## Entry & Locking Contract

- **Coordinator** locks the **Ticket** once to `bug-fix` in `playbook-routes.json` outside dynamic worktrees; no mid-**Ticket** **Playbook** oscillation is allowed.
- Lands strictly via isolated branch PR + deterministic **Merge Gate** (`ADR-0002`).

## Mandatory Stages

1. **Root-Cause Research & Reproducer (`Researcher`)**
   - Trace the defect to its concrete triggering path, failing invariant, and domain boundary.
   - Document exact reproduction steps, affected files, and candidate root-cause hypothesis in shared research notes.
2. **Failing Regression Test & Root-Cause Fix (`Implementer`)**
   - Write a deterministic failing behavioral test reproducing the defect **before** modifying production code, and observe it fail for the expected reason.
   - Fix the underlying root cause (`ub-mode`: *Fix Root Causes* — a defensive guard that merely hides a crash is not a fix).
   - Keep diff strictly scoped to the defect and its regression coverage.
3. **`ub-mode` Quality & Pre-Review Cleanup (`Implementer`)**
   - Run installed `crapper` / `dryer` / `mutator` checks or degrade cleanly to principle checklists without false **Circuit Breaker**.
   - Complete `unslop` and redundant-comment cleanup, record action + reason log, and pass pre-side-effect **Red Line** evaluation before PR creation.
4. **Parallel Blind Review & Clean-Checkout Verification (`Reviewer` + `Verifier`)**
   - Blind **Reviewer** panel verifies root-cause soundness, absence of symptom-hiding guards, `ub-mode`/repo standards, and security boundaries.
   - Clean-checkout **Verifier** runs the new regression test and full relevant test suite on exact `headSha`, storing persistent evidence outside worktrees.
   - On blocking defects, run up to 3 code-fix rounds; enforce `ub-mode` **Attack the Premise** if 2 consecutive fix attempts fail the same gate on the same premise.
5. **SHA-Bound Merge Gate, Reconciliation & Safe Cleanup (`Coordinator`)**
   - Merge via `--match-head-commit <headSha>`, reconcile remote `MERGED` + landed SHA, then run safe retryable cleanup preserving external ledger and evidence.

## Mandatory Checklist

- [ ] Deterministic failing reproducer captured before production code changes.
- [ ] Root cause fixed directly (no crash-hiding workaround or silent error swallowing).
- [ ] Regression test pins the root failure mode at a public behavioral seam.
- [ ] `unslop`, redundant-comment cleanup, action + reason log, and **Red Line** checks completed.
- [ ] Exact-SHA blind **Review** + clean **Verification** `PASS` recorded in local Run Ledger before **Merge Gate**.
