# Playbook: Performance Issue (`perf-issue`)

Standardized **Linear Mode** **Playbook** for evidence-driven performance optimization backed by quantitative before/after benchmarks and full correctness preservation.

## Entry & Locking Contract

- **Coordinator** locks the **Ticket** once to `perf-issue` in `playbook-routes.json` outside worktrees; mid-**Ticket** **Playbook** oscillation is forbidden.
- Optional `hillclimb` or `arena` exploration remains **OFF by default** and activates only when `evaluateOptionalModeGate` confirms an explicit trigger (`perf_optimization` / `high_risk` / `divergent_design`) plus ALL THREE guards: quantitative metric, stop condition, and positive budget cap (see `playbooks/optional-modes.md`).

## Mandatory Stages

1. **Baseline Profiling & Metric Capture (`Researcher`)**
   - Define the exact quantitative performance metric (e.g., p95 latency, throughput, memory ceiling), workload fixture, and measurement command.
   - Capture reproducible baseline profiling data identifying the primary bottleneck before proposing optimizations.
2. **Targeted Optimization & Benchmark (`Implementer`)**
   - Keep existing correctness tests green throughout; add tests protecting any invariant touched by the optimization.
   - Implement targeted bottleneck reduction rather than speculative micro-optimizations.
   - Re-run the exact same measurement harness and record reproducible before/after numbers.
3. **`ub-mode` Quality & Pre-Review Cleanup (`Implementer`)**
   - Run installed `crapper` / `dryer` / `mutator` tools or apply principle fallback without false **Circuit Breaker**.
   - Ensure optimization did not trade away type safety, boundary validation, or readability; complete `unslop`, redundant-comment cleanup, action + reason log, and pre-side-effect **Red Line** checks.
4. **Parallel Blind Review & Clean-Checkout Verification (`Reviewer` + `Verifier`)**
   - Blind **Reviewer** seats audit correctness invariants, edge cases, complexity, and security/overreach risks.
   - Clean-checkout **Verifier** runs BOTH functional tests AND the benchmark/measurement reproduction on exact `headSha`, recording command, exit code, and persistent external evidence artifacts.
   - Up to 3 code-fix rounds with **Attack the Premise** enforcement; exceeding the cap trips a **Ticket**-level **Circuit Breaker**.
5. **SHA-Bound Merge Gate, Reconciliation & Safe Cleanup (`Coordinator`)**
   - Merge via `--match-head-commit <headSha>`, reconcile remote `MERGED` + landed SHA, and run safe post-merge cleanup preserving Run Ledger and benchmark evidence outside worktrees.

## Mandatory Checklist

- [ ] Reproducible baseline metric and bottleneck evidence recorded before optimization.
- [ ] Quantitative post-change improvement verified under the same benchmark fixture.
- [ ] Zero functional correctness regressions; repo standards and `ub-mode` invariants preserved.
- [ ] Optional `hillclimb`/`arena` mode enabled only if all three guards (metric, stop condition, budget cap) were explicitly approved.
- [ ] Exact-SHA blind **Review** + clean **Verification** `PASS` recorded in local Run Ledger before **Merge Gate**.
