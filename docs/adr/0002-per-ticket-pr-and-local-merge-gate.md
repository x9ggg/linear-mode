---
status: accepted
---

# Per-Ticket Small PRs with Local SHA-Bound Deterministic Merge Gate

Each prefix-safe vertical-slice Ticket lands via its own small PR directly into the default branch after passing independent Review and Verification, enforced by a local stateless deterministic Merge Gate script backed by a local Run Ledger (outside worktrees) and executed via `gh pr merge --squash --match-head-commit <SHA>`, followed by post-merge reconciliation and a final Spec-level acceptance check once all child Tickets land.

## Considered Options

- **Single long-lived Spec integration branch for every Spec (matt `/implement-spec` style)**: Keeps half-finished work off `main`, but adds rebase/drift overhead against `main` and forces final review onto one large combined diff.
- **GitHub PR approving review (`gh pr review --approve`) & PR comments as Gate input**: GitHub forbids self-approval by the PR author's token, and same-account PR comments can be edited, duplicated, or mixed across rounds without reliably proving which dispatched seat produced each verdict.
- **Per-Ticket small PRs + local Run Ledger + SHA-bound Merge Gate with explicit exceptions (chosen)**: Preserves small diffs for accurate multi-model review, runs real CI against `main`, separates the authoritative local Run Ledger from human-readable GitHub PR comments, and prevents head/base races.

## Consequences

- **Exact candidate binding & reconciliation**: Merge Gate checks required seat verdicts for the exact `(run_id, ticket_id, round, head_sha)`, verifies required CI checks (explicitly distinguishing non-empty required checks from `ci: none` repos) and unchanged `baseRefOid`, passes `--match-head-commit <SHA>` to `gh pr merge`, and reconciles remote `state == MERGED` + landed commit SHA before unlocking downstream Tickets or running branch/worktree cleanup as a separate retryable step.
- **Prefix-safety & explicit exceptions**: Ticket splitting must ensure every merged prefix keeps the default branch safely runnable (deferring unisolatable irreversible migrations/external side effects to the Human Queue). Two explicit exceptions are permitted: (1) **All-or-nothing Specs** identified at the startup gate may opt into a single Spec integration branch; (2) **Non-code Investigation Tickets** may close on verified research artifacts without opening an empty PR.
- **Protected-branch ceiling**: Repositories requiring external human/bot GitHub Approvals without a configured dedicated bot/GitHub App cannot auto-merge under a single user token; Merge Gate detects this at Preflight or halts before merge and routes verified PRs into the Human Queue.
