# Optional Execution Modes: `arena` & `hillclimb`

Optional exploratory execution modes in **Linear Mode** for strictly bounded high-risk design divergence (`arena`) or iterative performance optimization (`hillclimb`).

## Default-OFF Invariant

Both `arena` and `hillclimb` are **OFF by default** for every **Ticket** (`evaluateOptionalModeGate` in `src/playbook/router.ts`). Standard single-path **Playbook** execution is always preferred unless the **Ticket** explicitly justifies bounded exploration.

## Mandatory Activation Gate (All Four Requirements Must Hold)

An optional mode activates **only** when the **Ticket** explicitly requests `"arena"` or `"hillclimb"` **and** satisfies **all** of the following checks:

1. **Explicit Trigger Classification (`triggers`)** — at least one explicit marker:
   - `high_risk`: critical correctness/architecture risk requiring competing approaches.
   - `perf_optimization`: measurable performance bottleneck requiring iterative optimization.
   - `divergent_design`: genuinely competing architectural designs with clear tradeoffs.
2. **Quantitative Metric (`quantitativeMetric`)**:
   - A non-empty, objectively measurable metric (e.g., `p95 latency (ms)`, `allocation bytes/op`, `error rate (%)`, `CRAP max score`). Subjective aesthetics do not qualify.
3. **Explicit Stop Condition (`stopCondition`)**:
   - A clear halting criterion specifying target threshold or diminishing-returns cutoff (e.g., `"p95 <= 25ms or <2% improvement across 2 consecutive iterations"`).
4. **Explicit Positive Budget Cap (`budgetCap`)**:
   - Strictly positive integer caps for all three dimensions:
     - `maxIterations` (>= 1)
     - `maxSubagentSpawns` (>= 1)
     - `maxWallClockMs` (>= 1)

If **any** trigger or guard is omitted, empty, or non-positive, `evaluateOptionalModeGate` deterministically keeps the mode **OFF** (`enabled: false`) and lists every missing requirement in `missingRequirements`.

## Mode Semantics

### `arena` (Competing Implementations)
- Dispatches bounded independent candidate approaches under isolated worktrees/branches using the same **Spec** and behavioral test suite.
- Evaluates candidates against the declared `quantitativeMetric` and **Review**/**Verification** quality criteria.
- Selects **at most one** winning branch to advance into the single-**Ticket** PR + **Merge Gate** pipeline and discards losing candidate branches cleanly.

### `hillclimb` (Iterative Optimization Loop)
- Starts from a verified baseline measurement (`perf-issue` **Playbook**).
- Runs bounded propose -> measure -> keep-or-revert iterations within `budgetCap`, halting immediately when `stopCondition` is reached or `budgetCap` is exhausted.
- Commits only monotonic improvements that preserve 100% functional correctness, then proceeds through normal blind **Review**, clean **Verification**, and the SHA-bound **Merge Gate**.

## Safety Invariants

- Optional mode budget caps NEVER override or expand outer Run/Ticket hard budgets enforced by `openRunControlPlane` (`src/state/checkpoint.ts`).
- Winning candidates NEVER bypass `ub-mode` cleanup, two-layer **Red Line** evaluation, blind **Review**, clean **Verification**, or the SHA-bound **Merge Gate**.
