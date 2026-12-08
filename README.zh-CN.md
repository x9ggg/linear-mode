<p align="right">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Linear Mode — 端到端无人值守多 Agent 软件交付工作流：从 Spec 与启动闸门到拆票、跨厂商盲审与洁净验证、SHA 绑定 Merge Gate，以及 Push-Right Human Queue">
</p>

**Linear Mode** 是一套面向 AI 编码 Agent 的端到端无人值守交付工作流。先与 Agent 对齐定稿 **Spec**，在唯一的前置启动闸门完成一次确认，随后由 5 个职责隔离的 **Role** 自主完成拆票（**Ticket**）、调研、独立 worktree 实现、跨厂商盲审（**Review**）与洁净环境实证（**Verification**），再经由 SHA 绑定的 **Merge Gate** 自动合并；所有必须由人类拍板或接手的事项统一推迟到 **Human Queue**，收尾输出脱敏的 **Audit Digest**。

## 一句话安装与升级

运行依赖：**Node.js >= 26**（原生运行 TypeScript，零外部运行期 npm 依赖）与 **Git**。

### 一句话安装（支持交互勾选已安装的 Agent）

```bash
curl -fsSL https://raw.githubusercontent.com/x9ggg/linear-mode/main/install.sh | bash
```

安装脚本会把 Linear Mode 克隆到 `~/.local/share/linear-mode`，在 `~/.local/bin` 挂载 `linear-mode` 命令，自动扫描本机已安装的编码 Agent，并弹出交互列表让你勾选要把 3 个 Skill（`linear-mode`、`setup-linear-mode`、`linear-retro`）安装到哪些 Agent：

```text
Select target Agents for Linear Mode skills (scope: global):
  Use Up/Down (or j/k) to move, Space (or 1-8) to toggle, a for all/detected, Enter to confirm, q to cancel.

 > [x] 1. Claude Code          ~/.claude/skills             [detected: cli+dir]
   [x] 2. Codex CLI            ~/.codex/skills              [detected: cli+dir]
   [ ] 3. Cursor               ~/.cursor/skills             [not detected]
   [x] 4. Antigravity          ~/.gemini/config/skills      [detected: cli+dir]
   [ ] 5. Gemini CLI           ~/.gemini/skills             [not detected]
   [ ] 6. OpenCode             ~/.config/opencode/skills    [not detected]
   [ ] 7. Kimi CLI             ~/.kimi/skills               [not detected]
   [x] 8. Shared Agent Skills  ~/.agents/skills             [detected: dir]
```

默认采用符号链接（symlink）部署：后续升级代码时，所有已选 Agent 中的 Skill 会同步生效，无需逐个重装。

### 一句话更新升级

再次运行同一条安装命令，或直接调用已装好的 `linear-mode` 命令即可升级：

```bash
# 重新运行同一行命令（自动快进拉取最新提交，并同步已选 Agent 的 Skill）
curl -fsSL https://raw.githubusercontent.com/x9ggg/linear-mode/main/install.sh | bash

# 或直接通过全局 CLI 升级
linear-mode upgrade

# 升级并重新勾选需要安装 Skill 的 Agent
linear-mode upgrade --reconfigure
```

### 也可以直接把一句话发给你的 Agent

如果你想让正在使用的编码 Agent 代劳，直接把下面这句话发给它即可：

> 请运行 `curl -fsSL https://raw.githubusercontent.com/x9ggg/linear-mode/main/install.sh | bash -s -- --yes`，为我本机已安装的 Agent 安装或升级 Linear Mode 的 Skill，并验证 `linear-mode --help` 可正常运行。

<details>
<summary>无交互参数、项目级安装与支持的 Agent 目录对照</summary>

```bash
# 无交互模式：直接安装到指定 Agent
curl -fsSL https://raw.githubusercontent.com/x9ggg/linear-mode/main/install.sh | bash -s -- --agents claude,codex,agy

# 无交互模式：自动安装到本机检测到的全部 Agent
curl -fsSL https://raw.githubusercontent.com/x9ggg/linear-mode/main/install.sh | bash -s -- --yes

# 仅安装到单个项目仓库（改用复制模式而非软链）
linear-mode install --scope project --project-dir /path/to/repo --mode copy --agents claude,cursor

# 只查看本机检测到的 Agent 与 Skill 目录，不写入磁盘
linear-mode install --list-agents

# 升级或固定到指定分支 / 发布标签
linear-mode upgrade --ref v0.2.0
```

| Agent ID | 编码 Agent | 全局 Skill 目录 | 项目级 Skill 目录 |
| --- | --- | --- | --- |
| `claude` | Claude Code | `~/.claude/skills/` | `.claude/skills/` |
| `codex` | Codex CLI | `~/.codex/skills/` | `.agents/skills/` |
| `cursor` | Cursor | `~/.cursor/skills/` | `.cursor/skills/` |
| `agy` | Antigravity | `~/.gemini/config/skills/` | `.agents/skills/` |
| `gemini` | Gemini CLI | `~/.gemini/skills/` | `.gemini/skills/` |
| `opencode` | OpenCode | `~/.config/opencode/skills/` | `.opencode/skills/` |
| `kimi` | Kimi CLI | `~/.kimi/skills/` | `.kimi/skills/` |
| `agents` | Shared Agent Skills | `~/.agents/skills/` | `.agents/skills/` |

</details>

## 首次使用流程

安装完成后，在你的 Agent 中依次运行三个斜杠工作流即可上手：

1. **`/setup-linear-mode`** —— 无 API 消耗探测本机 CLI，生成 5 个 **Role** 的双档 **Model Tier** 配置（Primary 主档 + Secondary 兜底档），静态排查假异构审查与共享配额池风险，并同步各宿主适配器规则（`claude-code`、`cursor`、`agent-skills`）。
2. **`/linear-mode`** —— 执行无副作用 **Preflight** 探测，在唯一启动闸门冻结运行快照（目标仓库、基线 SHA、**Spec** 哈希、授权写操作、**Red Line** 规则与预算上限），自动拆分前缀安全的 **Ticket** 并跑完整个交付主线。
3. **`/linear-retro`** —— 运行结束后加载脱敏的 **Audit Digest** 与 **Run Ledger** 证据，引导你逐项抽查已合并变更，并将后续动作严格分流为**产品代码修正 Ticket**与仅对未来运行生效的**治理 Ratchet**。

## 核心差异与设计机制

- **一次启动确认，中途零打断**：先天需人工介入的事项与触发 **Circuit Breaker** 的票据统一右推到 **Human Queue**（**Push-Right**），其余无依赖 **Ticket** 照常推进，不会因为某一处人工审批卡死整条交付线。
- **严禁自审与自合并**：非 **Coordinator** 的所有 **Role** 启动时均剥离 GitHub 写入凭证；多个 **Reviewer** 席位在只读沙箱中跨厂商盲审，**Verifier** 则在绑定精确 PR `headSha` 的洁净 detached checkout 中执行运行期验证。
- **SHA 绑定的确定性 Merge Gate**：合并前强校验批准版本与当前远端提交完全一致（`--squash --match-head-commit`），裁决完全以 worktree 之外的本地 **Run Ledger** 为唯一权威，绝不轻信 PR 评论文本。
- **离开 Herdr 自动 fail-closed 降级**：全自动合并要求运行在 [Herdr + `patmat`](./docs/adr/0001-herdr-patmat-first-class-transport.md) 环境（`HERDR_ENV=1`）。离开 Herdr 后，系统自动切回宿主原生子 Agent，并强制将落盘模式锁定为 `candidate_pr_only`，所有已验证候选 PR 统一转入 **Human Queue**。
- **额度耗尽与崩溃自愈**：双档 **Model Tier** 支持主动软交接（Soft **Handoff**）与外部硬接管（Hard Takeover）；随单次运行存活的 **Run Watchdog** 会递增 **Lease Epoch** 封禁失联旧总控，杜绝双主并发写入。

## 架构与信任边界

<p align="center">
  <img src="./assets/readme/architecture.svg" width="100%" alt="Linear Mode 分层信任架构：受控控制面（Coordinator、Run Checkpoint、Run Ledger、Merge Gate）、Herdr + patmat 传输接缝与 fail-closed 原生降级、以及剥离写入凭证的 4 个隔离工作 Role">
</p>

- **受控控制面（Trusted Control Plane）**：只有 **Coordinator** 与 **Merge Gate** 保留 GitHub 写入和合并权限。**Run Checkpoint**（含 `leaseEpoch`、预算计数、`pending_intent` 日志）与 **Run Ledger**（每轮评审裁决与 **Verification** 硬证据）均持久化在 git worktree 之外，工作树清理或子 Agent 异常都不会损坏权威状态。
- **传输接缝（[ADR-0001](./docs/adr/0001-herdr-patmat-first-class-transport.md)）**：在 `HERDR_ENV=1` 下，所有工作 pane 经 `herdr tab create --env` 与 `herdr agent start` 剥离 `GH_TOKEN` / `GITHUB_TOKEN` 启动，并通过 `patmat` 通信协调；脱离 Herdr 时，启动闸门如实声明能力矩阵，只要缺失自动合并前置条件便锁定为 `candidate_pr_only`。
- **单票小 PR 与可选集成分支（[ADR-0002](./docs/adr/0002-per-ticket-pr-and-local-merge-gate.md)）**：默认按前缀安全原则拆分垂直切片小 PR，经本地 **Merge Gate** 顺序合入主干；若某个 **Spec** 要求整体原子落盘，可在启动闸门显式启用 `spec_integration_branch` 模式。

## 内置 Skill 与 CLI 一览

### Skill 清单（`skills/`）

| Skill | 职责说明 | 定义文件 |
| --- | --- | --- |
| `/setup-linear-mode` | 探测本机 CLI，配置 5 **Role** 双档 **Model Tier**，守护全局 **Red Line**，同步宿主适配器 | [skills/setup-linear-mode/SKILL.md](./skills/setup-linear-mode/SKILL.md) |
| `/linear-mode` | 执行 **Preflight**、冻结启动闸门、无问答 DAG 拆票、单票与多票交付循环、**Merge Gate** 与 **Audit Digest** | [skills/linear-mode/SKILL.md](./skills/linear-mode/SKILL.md) |
| `/linear-retro` | 事后抽查复盘，严格拆分代码修正 **Ticket** 与仅作用于后续运行的治理 **Ratchet** | [skills/linear-retro/SKILL.md](./skills/linear-retro/SKILL.md) |

### CLI 子命令（`linear-mode <command> --help`）

| 命令 | 用途 |
| --- | --- |
| `install` | 检测本机已安装 Agent，交互式勾选目标并安装 Skill 与全局 CLI shim |
| `upgrade` | 快进拉取托管仓库最新更新（可选 `--ref`），自动同步所有已选 Agent 的 Skill |
| `uninstall` | 移除受管 Skill 与 CLI shim（支持 `--agents`、`--all`、`--scope`、`--skills`、`--keep-bin`、`--dry-run`），绝不触碰非受管文件 |
| `setup` | 探测 Agent CLI，生成并校验 5-**Role** 双档 **Model Tier** 配置 |
| `sync-hosts` | 幂等渲染宿主原生规则与角色配置（`claude-code`、`cursor`、`agent-skills`） |
| `preflight` | 无副作用核验 Git 远端、分支保护、依赖 Skill、受信任 worktree 目录及 Herdr + `patmat` |
| `merge-gate` | 只读评估（`evaluateMergeGate`）或执行（`--execute`）SHA 绑定的 **Merge Gate** 合并 |
| `checkpoint` | 查看 **Run Checkpoint**、递增 **Lease Epoch** 或执行暂停与漂移对账 |
| `health` | 判别 CLI 额度/上下文健康状态，或合成脱敏 **Handoff** 交接包 |
| `audit-digest` | 校验、脱敏、渲染并投递 **Audit Digest** |
| `retro` | 加载 **Audit Digest** 与脱敏 **Run Ledger** 证据供 `/linear-retro` 使用 |

## 运行要求、边界与质量门禁

- **运行环境**：Node.js `>= 26.0.0`、Git，零外部运行期 npm 依赖（`package.json` 不含 `dependencies`）。
- **全自动合并前提**：需要在已配置 `patmat` 与 `gh` 的 Herdr 环境（`HERDR_ENV=1`）中运行；脱离 Herdr 后会自动诚实降级为 `candidate_pr_only`。
- **当前交付边界**：仓库已包含全部核心深模块、3 个可安装 Agent Skill 以及 11 个 CLI 子命令（`install`、`upgrade`、`uninstall`、`setup`、`sync-hosts`、`preflight`、`merge-gate`、`checkpoint`、`health`、`audit-digest`、`retro`）。端到端编排由你的 **Coordinator** Agent 遵循 Skill 指南并调用确定性 CLI 门禁驱动。

### 本地研发质量检查

```bash
npm run install-hooks       # 每份克隆执行一次，挂载 .githooks/pre-commit
npm run check:fast          # 快速校验：static-check、typecheck、dry
npm run check               # 全量门禁：static-check、typecheck、dry:tests、dry、crap（CRAP <= 10）
npm test                    # 运行离线行为测试套件
npm run test:coverage       # 带行/分支/函数覆盖率阈值的测试运行
npm run check:live-contract # 核验 Herdr 0.9.5 + patmat 实机 CLI 契约（-- --require-live）
npm run mutate              # 对 src/ 执行变异测试
```

## 延伸阅读

- 领域词汇表：[GLOSSARY.md](./GLOSSARY.md)
- 架构决策记录：[ADR-0001](./docs/adr/0001-herdr-patmat-first-class-transport.md)、[ADR-0002](./docs/adr/0002-per-ticket-pr-and-local-merge-gate.md)
- 工程规范与角色定义：[CODING_STANDARDS.md](./CODING_STANDARDS.md)、[`roles/`](./roles/)、[`playbooks/`](./playbooks/)、[`adapters/`](./adapters/)
- 已验证的 Herdr + `patmat` 运行契约与实机冒烟证据：[docs/herdr-patmat-runtime.md](./docs/herdr-patmat-runtime.md)、[docs/smoke-evidence.md](./docs/smoke-evidence.md)

## 开源协议

[MIT](./LICENSE)
