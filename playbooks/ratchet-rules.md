<!-- linear-mode:ratchet-id=ratchet-verifier-schema-and-multiturn-wait -->
### Ratchet: Strict Verifier Evidence Schema Enforcement and Artifact/Reply-Driven Multi-Turn Waiting (`ratchet-verifier-schema-and-multiturn-wait@dec346ea8cf9`)

1. Every Verifier Role dispatch prompt MUST explicitly require the exact top-level JSON key `evidence` (with `checkoutSha`, `cleanCheckout: true`, and `commands[].artifactRefs` pointing to readable files under external Run State) and reject alternate keys like `verification` before closing the Verifier pane. 2. For multi-turn CLIs that background long-running checks (`npm run check`, `npm run test:coverage`), Coordinator dispatch loops MUST NOT reclaim a worker pane on the first transient Herdr `settled` event alone; completion MUST be gated on target artifact existence or closed `patmat reply` within the bounded completion timeout.

- **Linked Incident**: Run pilot-uninstall-20261208 / Ticket T1 / PR #41 (d67569d68241): Round 1 Verifier emitted key `verification` instead of `evidence` causing Run Ledger rejection (`missing_verifier_evidence`), and Attempt 1 Implementer was prematurely reclaimed mid-check when Herdr flipped to `settled` while `npm run check` ran in the background.
- **Scope**: Coordinator and Verifier Roles across all Linear Mode runs using Herdr + patmat transport and external Run Ledger verification.
- **Conflict Review**: Checked against GLOSSARY.md, ADR-0001 (Herdr + patmat transport contract), ADR-0002 (local Run Ledger authority), and playbooks/feature.md: strictly strengthens schema adherence and pane lifecycle safety without relaxing any fail-closed or lease-fencing guarantees.
- **Rollback Condition**: Revert or supersede once Herdr native `wait` natively tracks in-flight CLI background tasks across turns AND Verifier output generation is emitted by a typed CLI wrapper instead of freeform prompt JSON.
- **Effective After**: 2026-12-08T12:34:48.714Z (future runs only)
