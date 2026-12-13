# ADR-0114: Orbis Bot 自主掌控原则与极简基建架构

- 状态：Accepted
- 日期：2026-12-13
- 关联：ADR-0107（Orbis Bot 常驻总管）、ADR-0110（多 Agent 协同）、ADR-0111（项目范围）、ADR-0112（本地交付边界，已被本 ADR 精简替代）

---

## 背景

在 ADR-0107 / ADR-0110 / ADR-0112 演进过程中，Host 层逐步堆积了多套硬编码状态机与防御性拦截：

1. **二次意图分类与契约拦截**：主 Bot 已完整理解用户上下文，却仍被 `bot-task-intent.ts` 的二次 LLM JSON 预判以「本轮没有明确、有效的用户任务契约」或强制 `stage` 拦截，导致针对上一轮提问的简短回复（「A」「1」「可以」「继续」）无法直通派工。
2. **封闭式托管交付自动机**：`bot-delivery.ts` + `bot-project-tests.ts` 通过 `Grant` / `Delivery` / `decisionEpoch` / 强制 loopback 回执（`workerToken` + `resubmit_receipt`）/ 敏感文件名正则黑名单 / 48KB diff 上限 / 玩具级 `verify.js` 校验尝试由 Host 代替 AI 做决定，结果在真实多语言仓库中频繁卡死，甚至连工作台清空都被未合入/独立工作树状态锁死。
3. **硬编码多 Agent DAG 状态机**：`bot-collab.ts` + `bot-dispatch-topology.ts` 在 Host 内硬编排 16 节点静态图、打回轮次、比稿定标门与排队队列，既僵化又与主 Bot 的动态上下文理解割裂。
4. **配置失败后死锁**：指定 Agent / 模型 / 思考深度遇到名称歧义并由用户澄清后，若原空会话离线、重启或失效，系统禁止原位重建，导致任务彻底卡死。

---

## 核心产品原则

1. **Bot 自主掌控能力是 Orbis 的核心产品原则**。在用户授权范围内，系统向 Bot 提供正交、透明的基建操作能力，而非替 Bot 做决定或堆叠防御性状态机。
2. **99% 自主闭环**：用户只需用自然语言提出需求并验收结果；任务拆解、方案选择、派工、多 Agent 审查与返工、异常恢复、真实命令验证与交付收尾均由 Bot 自主完成。
3. **工作台仅作观察与可选干预**：工作台展示管理与任务结项、代码合入、资源清理彻底解耦，绝不是完成任务的必经步骤。
4. **极简基建 + LLM 自主编排**：信任大模型结合完整上下文的语义理解与动态规划能力；禁止用关键词、正则或二次分类器替代自然语言理解，禁止为假想场景堆叠状态机。

---

## 架构决策

### 1. 拆除重型结构化状态机

移除以下硬编码自动机及其配套状态字段：
- 移除 `bot-delivery.ts`、`bot-project-tests.ts`、`bot-task-intent.ts`、`bot-collab.ts`、`bot-dispatch-topology.ts`。
- 移除 `BotManager` 中的 `Grant` / `Delivery` / `TaskContract` / `decisionEpoch` / 强制回执（`receiptRequired` / `invalidReceipt` / `resubmit_receipt`）/ `queuedDispatches` / `collabGroups` DAG 引擎。
- `decisionMode`（`manual` / `smart` / `full`）保留为用户授权策略配置，直接注入系统提示词约束 Bot 的自主合入与确认边界，不再驱动 Host 封闭交付状态机。

### 2. 收敛为正交基建原语

1. **本地工作区与执行原语（`packages/host/src/bot-coding-tools.ts`）**：
   - `read`、`edit`、`write`、`grep`、`find`、`ls`、`bash`（支持显式 `cwd` 参数）。
   - 合法路径范围覆盖用户绑定的 `projectDirs`、Bot 私有目录以及当前由 Bound Repo 派生的活跃隔离工作树，让 Bot 可直接检查真实 Git diff、运行任意技术栈的真实测试套件并按授权执行合入。
2. **工人会话与工作树生命周期原语（`packages/host/src/bot-tools.ts`、`packages/host/src/bot-manager.ts`）**：
   - `dispatch_worker`：拉起外部编码 Agent（默认在 Git 仓库下创建隔离工作树；支持传 `cwd` 复用已有工作树进行独立审查或同分支接力，支持 `readOnly` 启用 Codex 只读沙箱，支持并行多次调用）。
   - `retry_worker_configuration`：对配置受阻或原空会话失效的未启动任务自主恢复。严格校验证明无重复执行（存在未发出的 `pendingWorkerPrompt` 且从未启动任何 turn）：原空会话存活空闲则原位重配；离线/失效/切换 Agent 则自动清理空会话并在同一 `itemId`、同一 worktree `cwd` 与分支上原位重建。
   - `send_to_worker`：发送答复、追加指导或返工指令；离线/自动释放时自动恢复原会话；自动取消工作台隐藏状态。
   - `stop_worker`：中止工人并持久化 `meta.stopped = true`，防止延迟事件复活已停止任务。
   - `cleanup_worktree`：安全清理已结束任务的隔离工作树（严禁清理运行中任务或主仓库；未提交改动须显式 `force=true`）。
3. **非阻塞事件唤醒闭环**：
   - 工人回合自然结束（`observeRuntimeUpdate`）、失败、提问或 `wait_condition` 触发时，Host 通过 `submitForemanPrompt`（无后台宿主时降级为通知）主动唤醒主 Bot，附带真实路径、分支、diff 统计与末轮输出摘要。
   - 主 Bot 自主核对真实代码与测试，决定安排审查、发起返工、并行对比、合入或向用户汇报。
4. **工作台展示与数据生命周期彻底解耦**：
   - `PersistedBotLedger.workbenchHidden` 仅控制工作台展示可见性；`list_workbench` / `manage_workbench`（`clear_finished` / `hide` / `restore` / `restore_all`）与 `dismissItem` 绝不删除原会话、代码、分支、工作树或历史记录。
   - 无论已结束任务是否合入、成功或失败、是否存在独立工作树，均可直接清空或按项隐藏并随时找回；运行中与待用户处理项保持可见；隐藏项重新活跃时自动复现。
   - `HostBotSnapshot` 协议与三端 UI（Desktop Qt / iOS / Android）自动保持一致；`managedRuntimeIds` / `managedSessionIds` 基于全量台账计算。
5. **原生配置解析与运行时健壮性**：
   - `bot-worker-selection.ts`：支持大小写不敏感、规范化与唯一子串匹配；计算最高思考深度（`highest`）时忽略中性档位（`auto` / `adaptive` / `default` / `dynamic` / `自动` / `默认`），对未知不透明档位仍拒绝盲猜。
   - `agy-runtime.ts` & `host-service.ts`：保留已确认部分选择，放宽无害 `configRevision` 递增与续聊非首轮校验，启动失败时清理新建 AGY 空会话。
   - `bot-core-engine.ts`、`bot-power.ts`、`bot-fleet.ts`、`bot-background-events.ts`：修复推理模型 `[thinking, text]` 审阅解析、围栏 JSON、AwakeClock 墙钟误判休眠、并发 `askBot` 深度隔离与多语言一次性审批标签识别。

---

## 保留的必要安全与真实性边界

去除多余限制的同时，严格保留与实际风险匹配的边界：
1. **项目目录范围（`projectDirs`）**：编码工具、派工、工作树清理、外部跟踪、等待检查与本地技能导入严格限制在已绑定项目及派生工作树内。
2. **审批委托边界（`allowApprovalDelegation`）**：未开启委托时禁止自动批准原生权限请求；`delegate_mcp_always` 持续授权仅限用户本人确认；Codex 子会话权限预设仅限用户配置并校验目录归属。
3. **历史会话归档边界**：`set_sessions_archived` 仅限用户主动对话轮次调用，后台唤醒不得静默归档普通历史会话。
4. **无重复执行与诚实配置**：配置恢复前必须证明首句从未发出；模型与思考深度不猜 ID、不静默降档。
5. **事实核验原则**：工人文字摘要不作为完工或合入依据；Bot 必须基于真实 Git 状态与命令执行结果汇报和交付。

---

## 代码指针

- BOT-WB-CLOSE-01：移动端单选与多选共用 `host.bot.control/close_workbench_cards`；终态任务与同 ID 回执独立隐藏，跟踪仅解除，派发任务确认停止后隐藏。见 `packages/protocol/src/host-bot.ts`、`packages/host/src/bot-{autonomy,e2e}.test.ts`。
- 核心调度与工作台：`packages/host/src/bot-manager.ts`
- 正交工具定义：`packages/host/src/bot-tools.ts`、`packages/host/src/bot-coding-tools.ts`
- 提示词与模型/思考解析：`packages/host/src/bot-preamble.ts`、`packages/host/src/bot-worker-selection.ts`
- 引擎、调度与运行时：`packages/host/src/bot-core-engine.ts`、`packages/host/src/agy-runtime.ts`、`packages/host/src/bot-power.ts`、`packages/host/src/bot-fleet.ts`、`packages/host/src/bot-background-events.ts`、`packages/host/src/host-service.ts`
- 专项回归测试：`packages/host/src/bot-autonomy.test.ts`
