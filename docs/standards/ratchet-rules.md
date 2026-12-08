<!-- linear-mode:ratchet-id=ratchet-cli-override-test-isolation -->
### Ratchet: CLI Override Tests Must Use Non-Default Distinct Targets and Assert Structured Output (`ratchet-cli-override-test-isolation@70c12e1e405d`)

Whenever a test verifies a CLI override flag (such as --bin-dir, --project-dir, --state-root, --repo-dir, or --config), the test fixture MUST pass a value strictly distinct from both the built-in default and any persisted manifest/config fallback, assert that the default/fallback location remains untouched, and when --json is passed, parse stdout and assert the overridden target fields directly. Reviewers MUST treat override tests that reuse default paths as a defect.

- **Linked Incident**: Run pilot-uninstall-20261208 / Ticket T2 / PR #42 (61ae8583229f): both blind Reviewers flagged that tests/install-upgrade.test.ts passed default ctx.binDir to --bin-dir and ignored stdout JSON, so deleting binDir forwarding would not fail the test.
- **Scope**: All repositories using Linear Mode; applies to Implementer and Reviewer Roles for every CLI flag or override test in feature, bug-fix, and refactoring Playbooks.
- **Conflict Review**: Checked against GLOSSARY.md, CODING_STANDARDS.md, ADR-0001, and ADR-0002: reinforces TDD behavioral verification and mutation-resilient tests with zero conflict against existing Red Line or Playbook rules.
- **Rollback Condition**: Revert or supersede if automated mutation testing runs on every PR across tests/ and catches 100% of flag-forwarding omission mutants without false positives.
- **Effective After**: 2026-12-08T12:34:48.714Z (future runs only)
