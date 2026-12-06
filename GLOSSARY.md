# Linear Mode

端到端无人值守的软件交付工作流：前置需求经人机对齐收敛为 **Spec** 后，系统在不打断人类的前提下自动完成拆票、调研、实现、多轮独立把关与合并，并将所有必须由人类处理的事项延后至收尾阶段。

## Language

**Linear Mode**:
一套前置人机对齐、中后段全自动单主线收敛的软件交付模式，所有非阻塞自动化工作先跑完，再统一交由人类抽查与纠偏。
_Avoid_: Linear.app 集成、半自动步进模式

**Spec**:
经人与 Agent 充分访谈并定稿的需求规格文档，界定目标、范围、核心边界与验收标准，是后续无人值守执行的唯一事实来源。
_Avoid_: PRD 草稿、临时对话上下文

**Ticket**:
从 **Spec** 拆解出的垂直切片交付单元，声明前置阻塞依赖，独立对应一次可验证、可合并的小粒度变更。
_Avoid_: 水平分层任务、实施步骤清单

**Review**:
在独立上下文中对候选变更执行的静态对抗式审查，聚焦 **Spec** 契合度、设计边界、规范符合性与潜在缺陷，不直接修改代码。
_Avoid_: 作者自审、运行测试、验证

**Verification**:
在独立上下文中针对验收条件执行的运行期实证检查，通过真实执行测试或场景复现产出可核验的硬证据。
_Avoid_: 静态代码审查、仅编译通过

**Circuit Breaker**:
无人值守流程中的硬熔断机制：按单个 **Ticket**、CLI 能力档位或整个运行三档波及范围运作，当触发修复轮次上限、**Spec** 歧义、**Red Line** 或全局凭证失守时禁止合并并转入 **Human Queue**，同时尽量不阻塞无依赖关系的其他 **Ticket**。
_Avoid_: 强行合并、全局死锁

**Human Queue**:
在 **Linear Mode** 运行期间被有意推迟至最后收尾阶段、需要人类介入的事项集合，包括先天需人工操作的任务、被 **Circuit Breaker** 拦截的 **Ticket** 以及事后抽查项。
_Avoid_: 中途弹窗确认、阻塞式人工审批

**Audit Digest**:
一次 **Linear Mode** 运行结束时面向人类生成的结构化抽查简报，汇总全部已合并变更、**Review** 与 **Verification** 结论、争议取舍、残余风险及 **Human Queue**，作为事后抽查与纠偏的入口。
_Avoid_: 原始终端日志、零散聊天记录

**Model Tier**:
为每个 **Role** 配置的两级模型档位，分为默认优先使用的 Primary Tier 与额度耗尽时接力续跑的 Secondary Tier。
_Avoid_: 单一模型写死、手动换模型

**Handoff**:
在模型切换或上下文接力时传递的脱敏交接包，仅携带当前进展状态与既有产物指针（含主动交接与额度硬耗尽后的外部接管两种形态）。
_Avoid_: 复制整段聊天记录

**Merge Gate**:
变更自动合并前的确定性放行门禁，校验精确候选版本已通过所需 **Review** 与 **Verification**、自动化检查全绿且未触发 **Circuit Breaker**。
_Avoid_: 口头确认合并、依赖作者自审批准

**Run Checkpoint**:
记录当前 **Linear Mode** 编排进度的持久化状态快照，用于在总控模型切换或中断后从安全边界无缝续跑。
_Avoid_: 内存临时状态

**Run Ledger**:
独立于工作树之外的本地权威记录，按精确候选版本与轮次持久化各席位的 **Review** 裁决、**Verification** 硬证据及多轮收敛过程，作为 **Merge Gate** 放行与接管续跑的唯一裁决依据。
_Avoid_: GitHub PR 评论、内存临时收敛状态、**Run Checkpoint**

**Push-Right**:
规划与调度原则：通过接口隔离与依赖排布，将所有必须由人类完成的任务与决策尽量推迟至运行最末段，保障主线执行零打断。
_Avoid_: 中途阻塞等待人工

**Playbook**:
按任务类型匹配的标准化执行剧本，界定单个 **Ticket** 从调研、实现到实证收尾的必经阶段。
_Avoid_: 临时即兴步骤、自由发挥提示词

**Red Line**:
触发 **Circuit Breaker** 禁止自动合并的敏感约束集，分为未获 **Spec** 显式授权即熔断的越界规则与始终转入 **Human Queue** 的绝对保护规则。
_Avoid_: 软性建议、忽略风险警告

**Ratchet**:
事后抽查复盘沉淀出的持久约束（包括术语、架构决策、规范基线或 **Playbook** 修订），仅对后续新运行生效，用于防止同类偏差复发。
_Avoid_: 口头提醒、热改在途运行规则

**Preflight**:
启动 **Linear Mode** 前执行的无副作用前置探测，核验目标仓库基线、分支规则、可用 **Role**、模型档位及授权范围，将环境问题阻断在启动闸门。
_Avoid_: 跑到一半再报错

**Lease Epoch**:
单调递增的总控写权代次标识，确保总控切换后旧 **Coordinator** 即使恢复也无法继续执行外部写入或合并。
_Avoid_: 无校验双主写入

**Run Watchdog**:
仅跟随单次 **Linear Mode** 运行存活的轻量外层监控机制，负责检测 **Coordinator** 硬耗尽并递增 **Lease Epoch** 触发二级接管，运行结束或二级亦耗尽时退出。
_Avoid_: 常驻后台守护平台

### Roles

**Role**:
**Linear Mode** 中按职责隔离的逻辑执行身份，各自绑定独立的 **Model Tier** 与权限边界。
_Avoid_: 通用全能 Agent

**Coordinator**:
负责 **Linear Mode** 全局编排的 **Role**，掌管自动拆票、依赖前沿调度、子 Agent 健康监控与降级接管、**Circuit Breaker** 判定及 **Audit Digest** 生成。
_Avoid_: 实现者、单兵 Agent

**Researcher**:
负责只读探索代码库与外部资料、沉淀共享调研笔记与前置接口设计的 **Role**，不直接修改业务代码。
_Avoid_: 边猜边改

**Implementer**:
负责在独立工作区按测试驱动方式实现单个 **Ticket** 并根据 **Review** / **Verification** 反馈修复缺陷的 **Role**。
_Avoid_: 评审员、验证员

**Reviewer**:
组成独立评审团的 **Role**，可配置多个异构模型席位并行盲审候选变更，负责产出 **Review** 结论。
_Avoid_: 自审作者、测试执行器

**Verifier**:
负责在独立上下文中执行运行期实证检查并产出 **Verification** 硬证据的 **Role**。
_Avoid_: 静态代码评审员

