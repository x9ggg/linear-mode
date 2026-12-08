---
name: setup-linear-mode
description: Initialize and validate Linear Mode configuration across 5 Roles with Primary and Secondary Model Tiers, global defaults, per-repo Red Line tightening overrides, and static self-checks for fake heterogeneity and shared vendor/quota pools.
---

# `/setup-linear-mode`

Configure **Linear Mode** once globally and optionally refine per-repository overrides without weakening global **Red Line** protections.

All domain terms follow `GLOSSARY.md` (`Role`, `Coordinator`, `Researcher`, `Implementer`, `Reviewer`, `Verifier`, `Model Tier`, `Red Line`, `Preflight`, `Human Queue`).

## Step 1: Probe Installed Agent CLIs

1. Probe the local machine for installed Agent CLI executables (`claude` = Claude Code, `codex` = Codex CLI, `gemini` = standalone Gemini CLI, `agy` = Antigravity CLI, `grok` = Grok CLI, `cursor` = Cursor, `kimi` = Kimi CLI, `opencode` = OpenCode, `pi` = Pi, plus any user-supplied CLI names) using `detectInstalledClis` (`src/config/config.ts`, backed by `src/adapters/cli-probe.ts`).
2. Never invoke live model calls or consume API quota during setup probing; only verify executable availability and `--version`.
3. When reporting probe results to the user, always include each CLI's `displayName` and clearly distinguish **CLI executables** from **models**:
   - Multi-model CLIs (`multiModel: true`, such as `agy` / Antigravity CLI, `cursor`, `opencode`, `pi`) can route across multiple model families (for example, `agy` can run both Gemini and Claude models).
   - Never report a missing standalone CLI like `gemini` (Gemini CLI) as if Gemini models were unavailable when a multi-model CLI such as `agy` (Antigravity CLI) is installed; explicitly clarify that `gemini` refers to the standalone Gemini CLI binary, while Gemini models remain configurable via `agy` (or another installed multi-model CLI).
4. If zero Agent CLIs are detected and no explicit configuration is supplied, stop and tell the user which CLI to install before continuing.

## Step 2: Configure the 5 Roles & Dual Model Tiers

Configure all 5 **Roles**, each with both a **Primary Tier** and a **Secondary Tier**:

- `Coordinator`: global orchestration, ticket splitting, health monitoring, **Circuit Breaker** & **Audit Digest**
- `Researcher`: read-only codebase/docs exploration and interface design notes
- `Implementer`: isolated worktree TDD implementation and review/verification fix cycles
- `Reviewer`: heterogeneous array of `PanelSeatConfig` (`seatId`, `primary`, `secondary`); array length controls the number of parallel blind **Review** seats
- `Verifier`: array of 1+ `PanelSeatConfig` seats executing clean-environment runtime **Verification**

Each **Model Tier** defines:
- `cli`: concrete Agent CLI executable identifier (e.g. `claude`, `codex`, `agy`, `gemini`, `grok`), `"auto"`, or `"inherit-parent"` (to run Gemini models through Antigravity, set `cli: "agy"` with a Gemini `model` ID rather than `cli: "gemini"`)
- `model`: concrete model identifier, `"auto"`, or `"inherit-parent"`
- `reasoningBudget`: `"none" | "low" | "medium" | "high" | "xhigh" | "auto" | "inherit-parent"`
- `afkArgs`: `"auto"`, `"inherit-parent"`, or an explicit `string[]` of non-interactive AFK CLI flags
- `vendor` (optional): explicit provider override for cross-vendor checks
- `quotaPool` (optional): explicit shared billing/rate-limit pool identifier

## Step 3: Global Defaults & Per-Repo Overrides (Red Line Guard)

- Persist the global default configuration (e.g. `~/.config/linear-mode/config.json`) and optional per-repository override (e.g. `.linear-mode/config.json`).
- Merge global + per-repo configuration through `mergeConfigs` (`src/config/config.ts`):
  - Per-repo overrides may replace individual **Roles**, add `modelAliases` / `cliDefaultModels`, and **tighten** the global **Red Line** (`allow -> require_spec -> always_human`, add `absoluteProtectedPaths` / `additionalProtectedPaths`, enable `blockWorkflowChanges`, or add/tighten `customRules`).
  - Any per-repo attempt to **relax** a global **Red Line** rule (lowering category/custom enforcement, removing a globally protected path, or disabling `blockWorkflowChanges`) is **rejected by default** with a structured list of violated rules stating that explicit confirmation at the **Linear Mode** Startup Gate is required.

## Step 4: Static Self-Checks

Before writing configuration to disk, run `evaluateConfigWarnings`:

1. **Reviewer Fake Heterogeneity (`reviewer_fake_heterogeneity`)**: resolve `inherit-parent`, `auto` CLI default models, and `modelAliases` (including cross-CLI identical models). Warn whenever 2+ `Reviewer` seats map to the same effective model on either `primary` or `secondary` tiers.
2. **Same Vendor or Quota Pool (`same_vendor_or_quota_pool`)**: warn whenever a **Role** (or panel seat) configures its Primary and Secondary **Model Tiers** on the same vendor (explicit or inferred) or the same `quotaPool`.
3. **Missing Installed CLI (`cli_not_installed`)**: warn whenever a concrete configured CLI executable was not detected locally during probing (including its `displayName` when known).

Present all warnings clearly to the developer so they can adjust tiers before running `/linear-mode`.

## Step 5: Idempotent Persistence

Write validated configuration via `saveConfigIdempotent` (`src/config/config.ts`, orchestrated by `runSetupLinearMode` in `src/config/setup.ts`):
- Serialize canonically with sorted keys and a trailing newline.
- If the existing file is already byte-identical, leave disk untouched (`changed: false`).
- Otherwise write to a sibling temporary file and atomically rename (`changed: true`).
- Re-running `/setup-linear-mode` with the same inputs must produce zero file diff.

## Step 6: Multi-Host Rule & Config Sync

Synchronize the validated 5-**Role** dual **Model Tier** configuration and **Red Line** policy into host-specific artifacts via `syncHostAdapters` (`src/adapters/host-sync.ts`).

Supported target hosts (`SUPPORTED_HOSTS`):
- `claude-code` (`adapters/claude-code.md`):
  - `.claude/linear-mode-rules.md`
  - `.claude/linear-mode-roles.json`
- `cursor` (`adapters/cursor.md`):
  - `.cursor/rules/linear-mode.mdc` (`alwaysApply: true` MDC frontmatter)
  - `.cursor/linear-mode-roles.json`
- `agent-skills` (`adapters/agent-skills.md`, standard `.agents/skills` specification):
  - `.agents/skills/linear-mode-rules.md`
  - `.agents/skills/linear-mode-config.json`

Sync guarantees:
1. Validate selected target hosts and `LinearModeConfig` at entry; reject empty host lists or unknown host identifiers with `HostSyncValidationError`.
2. Render files deterministically in canonical host order with sorted JSON keys and a trailing newline.
3. Write atomically and idempotently: re-running `/setup-linear-mode` with identical config leaves all synced host files untouched (`changed: false`, byte-identical); updating any **Role** tier or **Red Line** rule cleanly updates the generated host files (`changed: true`).
4. Each generated rules file documents the non-Herdr fallback boundary (`adapters/native-fallback.md`): outside Herdr, missing auto-merge prerequisites lock landing mode to `candidate_pr_only` and route verified candidate PRs to the **Human Queue**.
