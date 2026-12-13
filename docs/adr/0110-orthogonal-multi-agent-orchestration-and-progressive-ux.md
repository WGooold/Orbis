# ADR-0110：基于四项正交原语与三阶渐进呈现的多 Agent 自由拓扑编排

- 日期：2026-12-09
- 状态：Proposed（实施中）
- 关联：[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0070](0070-unified-design-and-interaction.md)、[ADR-0102](0102-host-resident-orbis-bot.md)、[ADR-0106](0106-unified-cross-platform-agent-catalog.md)、[ADR-0107](0107-proactive-foreman-orbis-bot.md)、[ADR-0111](0111-project-scoped-multi-bot-and-directory-boundaries.md)、[ADR-0114](0114-bot-autonomous-control-and-workbench-decoupling.md)

## 背景与核心矛盾

在 [ADR-0107](0107-proactive-foreman-orbis-bot.md) Phase 4 的初版多 Agent 协作实现中，`BotCollabGroup` 通过必填枚举 `mode: "dag" | "review_loop" | "race"` 将协作形态划分为三种互斥模板。实际推演与交互验证暴露出一对深层矛盾：

1. **底层被互斥模板硬锁死，限制了 AI 的组合上限**：
   - 底层执行基建本质上都是同一套 Git Worktree 进程激活、上下文交接与完成回执，但状态机按 `mode` 做了硬分支隔离：选了 `dag` 就不能在子模块上挂载共享工作树的只读审查回环；选了 `review_loop` 硬编码只绑定首个 `implementer` 与首个 `reviewer`；选了 `race` 跑完多方案选出赢家后就只能整组结束，无法继续衔接下游的集成或回归测试节点。
   - 真实工程任务往往是混合拓扑（例如：先对核心难点跑双模型比稿择优，胜出分支再拆分双端并行实现，每路各自带一轮独立只读审查，最后汇聚集成）。硬编码“三选一填空”人为封死了总管 AI 的编排自由度。
2. **表层若缺乏显性呈现抓手，用户“不知道怎么用就不会用”**：
   - 反过来，如果像传统工作流工具（n8n、Dify）那样把节点参数与连线编辑器暴露给手机小屏用户，上手门槛会陡增；而如果界面只给一个空白聊天输入框，寄希望于用户自己用自然语言说出编排规则，绝大多数用户根本意识不到多 Agent 协作的存在，也不会去触发它。

因此，本 ADR 确立**「底层正交自由、表层易懂渐进」**的架构准则：**将拓扑组装的自由度下沉给四项正交图原语与总管 AI，将原有固定模式上移为用户侧一目了然的渐进式交互抓手。**

## 架构决策一：统一协作图与四项正交底层原语

取消 `mode` 对调度状态机的互斥硬锁。所有协作组统一运行在同一套有向无环正向图 + 局部有界反馈回边的通用状态机（默认 `mode: "graph"`，保留 `"dag" | "review_loop" | "race"` 作为可选语义展示标签与语法糖降维入口）之上，由四项正交原语自由组合任意拓扑：

### 1. 工作区归属与读写约束原语（`workspaceFrom` + `readOnly`）

- **`workspaceFrom: string | null`（缺省 `null`）**：
  - 为 `null` 时，节点启动时在 `worktreeRoot` 下创建独立隔离的 Git Worktree（`bot/<group>-<node>`）。
  - 指向某个上游 `nodeId` 时，节点在解锁启动时直接复用该上游节点已创建的 `cwd` 与 `branch`（同一工作树现场），天然支撑只读代码审查、原位补充测试或换引擎接力修补。
- **`readOnly: boolean`（`role === "reviewer"` 时缺省 `true`）**：
  - 向节点注入只读审查契约，禁止直接改写业务源码，仅审阅当前工作树 Diff、运行验证并通过 `worker-done --verdict <approve|request_changes>` 提交结构化结论。

### 2. 依赖与局部汇聚门控原语（`dependsOn` + `joinMode`）

每个节点通过 `dependsOn: string[]` 声明正向拓扑依赖（正子图强制无环并由 Kahn 算法确定性计算 `layer` 列），通过 `joinMode` 控制解锁门控：

- **`"all"`（缺省）**：全部上游依赖节点处于 `completed`（或被显式容错 `skipped`）时解锁；任一强依赖上游 `failed` 时向下游自动级联熔断为 `skipped`。
- **`"any"`**：任一上游依赖 `completed` 即刻解锁启动。
- **`"pick_one"`（局部多方案择优门）**：
  - 将“赛马”从整张图的死模式解耦为图中任意位置的局部汇聚门。当该节点的全部上游候选节点均已落定（`completed` / `failed` / `skipped`）且尚未选定胜出上游（`selectedUpstreamId == null`）时，协作组自动进入 `needs_you` 待拍板态（0 Token）。
  - 用户在吸底拍板坞或拓扑画布点选任一胜出上游（`select_race_winner`）后，Host 确定性将该胜出节点记入 `selectedUpstreamId`（及组级 `winnerNodeId`），自动关闭并安全清理其余落选兄弟候选节点的临时 Worktree（标记为 `skipped`），随即解锁当前 `pick_one` 下游节点并仅将胜出分支路径与交接包注入其上下文继续向下游流转。
  - 若图中存在 2 个及以上无下游汇聚的终局 `contestant` 节点，全部落定时同样触发同一套择优定标门控。

### 3. 局部有界反馈回边原语（`reworkTarget`）

- 任意审查或验证节点均可声明 **`reworkTarget: { nodeId: string, maxRounds: number } | null`**（要求目标 `nodeId` 为其上游祖先节点，`maxRounds` 强制钳制在 `1..5`，缺省 `3`）。
- 图构建时自动为每条 `reworkTarget` 生成 `kind: "review_feedback"` 的可视化有界回边（不参与正向 Kahn 无环分层，保证拓扑布局始终确定性无交叉）。
- 当带 `reworkTarget` 的节点完工并返回 `verdict: "request_changes"` 时：
  - 若当前节点 `round < reworkTarget.maxRounds`：Host 以 **0-Token 确定性调度**递增轮次，将审查反馈写入 `sharedArtifacts`，将目标上游节点（以及从目标节点到当前审查节点路径上的中间节点）重置为 `queued` 并立即重拉目标上游节点进入下一轮修订。
  - 若已达到 `reworkTarget.maxRounds` 仍未通过：当前审查节点与协作组转入 `needs_you`，在手机吸底拍板坞与画布呈现「强制通过审查（`approve_review_override`）」或「再跑一轮（`retry_collab_node`）」。

### 4. 草稿预览与并发护栏原语（`status: "draft"`）

- `BotCollabGroupStatus` 扩展新增 **`"draft"`（拟定阵型预览态）**；领班工具 `orchestrate_collaboration` 支持 `draft?: boolean`（当用户选择“拆解并行”预设、显式要求先看方案，或单次编排节点数 `>= 4` 时默认以 `draft: true` 创建）。
- 处于 `"draft"` 状态的协作组第 0 秒完整投影全部节点、分层与连线至顶部活态工作台和拓扑画布，但**暂不拉起任何底层子进程、零 Worker Token 消耗**，直至用户点击「开始执行」（`start_collab_group`）。
- 任何处于 `"draft"` 或尚未启动（`status === "queued"`）的节点，均支持用户在客户端执行 **0-Token 原地换将**（`set_collab_node_agent`）与 **0-Token 原地加挂只读审查节点**（`attach_collab_reviewer`）。
- 单组活跃运行子进程受并发上限（默认同时最多运行 `4` 个活跃 Worker 节点，超出部分保持 `queued` 按拓扑序依次递补）保护，杜绝 AI 自由编排导致本机内存与 API 配额瞬时失控。

## 架构决策二：面向用户的三阶渐进呈现逻辑

遵守 [ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md) 与 [ADR-0070](0070-unified-design-and-interaction.md) 规范（新拟态同色材质、`>= 48px/pt` 触控热区、字号 `>= 12px/pt`、界面零感叹号、零 Emoji、不在手机上做连线编辑器），将多 Agent 编排能力拆解到用户最自然的三个交互时机中：

| 交互时机 | 解决的痛点 | 呈现载体与具体交互（Android & iOS 一致） | 算力与协议路径 |
|---|---|---|---|
| **1. 发消息前**<br>（意图显性化） | 空白输入框不知道能派多 Agent、不想手写编排提示词 | **① 输入框上方「协作阵型胶囊栏」**：常驻轻量单行胶囊 `自动`（默认）、`写 + 审`、`双模型比稿`、`拆解并行`（配微缩几何拓扑图标）。选中非自动档发送消息时，自动携带结构化阵型意图前缀并在发送后复位回 `自动`，避免误伤后续普通追问。<br>**② 空会话带图场景卡**：新会话空态页展示 3 张可点击的编排场景卡，点击即点亮对应阵型胶囊并聚焦输入框。 | 发送前纯客户端本地状态；发送时随标准用户消息进入 `BotCoreEngine`，由系统提示词约束编译为原语图 |
| **2. 接单预览与运行中**<br>（看图点选微调） | 从零画图太难，但完全黑盒派单又缺乏掌控感 | **① 工作台草稿预览卡**：`status == "draft"` 的协作组在顶部工作台自动展开，直接提供 `调整阵型` 与 `开始执行` 按钮，同时在吸底拍板坞同步浮现一键开跑提示。<br>**② 拓扑画布一键换将与加审查**：三端拓扑画布统一按 `layer` 绘制正向贝塞尔曲线与虚线返工回环；点击任意未启动节点，在下方节点检视器直接点选可用编码引擎胶囊**一键换将**，或点 **`+ 加道审查`** 原地挂上共享工作树的只读审查回环。 | 全程 **0 Token**（直走 `host.bot.control`：`start_collab_group`、`set_collab_node_agent`、`attach_collab_reviewer`） |
| **3. 查看任务与后续协作**（BOT-CARD-01/02） | 查看原会话，或请 Bot 再安排审查、模型对比 | 工作台整卡（含留白）打开对应会话，桌面沿用原会话与 Diff 预览。无目标时只展示内容；审批、跟踪、停止、活动与拓扑控件独立响应。完成卡不再提供手动升级操作。由总管显式派发接力、汇聚或只读复核后，单卡转为可继续追加的拓扑卡，不重派原工人。 | 沿用运行时或原会话标识，不以任务 ID 创建会话。审查、比稿由 Bot 按对话语义编排，既有协作协议不变。 |

## 协议与工具契约变更

由于 `host.bot.v2` 及 `collabGroups` 尚未包含在任何已发布 Git Release Tag 中（遵循仓库发布标签兼容边界规则），直接在 `host.bot.v2` 契约内一步到位收敛，同时保持对已发布 `host.bot.v1` 客户端的完整字段裁剪兼容（[ADR-0064](0064-protocol-compatibility.md)）：

1. **`packages/protocol/src/host-bot.ts`**：
   - `BotCollabModeSchema` 扩展为 `z.enum(["graph", "dag", "review_loop", "race"])`（统一图默认 `"graph"`，保留后三者供表层徽标展示与预设识别）。
   - `BotCollabGroupStatusSchema` 扩展为 `z.enum(["draft", "running", "needs_you", "completed", "failed", "cancelled"])`。
   - `BotCollabJoinModeSchema` 扩展为 `z.enum(["all", "any", "pick_one"])`。
   - `BotCollabNodeSchema` 新增可选正交原语字段：
     - `workspaceFrom: NonEmptyIdSchema.nullable().optional()`
     - `readOnly: z.boolean().optional()`
     - `reworkTarget: z.strictObject({ nodeId: NonEmptyIdSchema, maxRounds: z.number().int().min(1).max(5) }).nullable().optional()`
     - `selectedUpstreamId: NonEmptyIdSchema.nullable().optional()`
   - `HostBotControlActionSchema` 新增 5 项确定性 0-Token 动作：
     - `"start_collab_group"`（启动 `"draft"` 预览协作组）
     - `"set_collab_node_agent"`（修改 `"draft"` 或 `"queued"` 节点的 `agentKind`）
     - `"attach_collab_reviewer"`（为指定实现节点动态加挂共享工作树的只读审查回环节点）
     - `"upgrade_item_review"`（将已完工单任务原地升级为“实现 + 审查”协作组并立即开审）
     - `"upgrade_item_compare"`（将已完工单任务原地升级为“双模型比稿”协作组并立即拉起对比方案）
   - `HostBotControlSchema` 新增可选参数 `agentKind: AgentKindSchema.optional()`（供换将或指定审查/对比引擎使用，缺省由 Host 自动挑选互补可用引擎）。
2. **`packages/host/src/bot-tools.ts`**：
   - `orchestrate_collaboration` 工具参数将 `mode` 设为可选（默认 `"graph"`），节点参数开放 `workspaceFrom`、`readOnly`、`joinMode: "all" | "any" | "pick_one"`、`reworkToNodeId` / `maxReworkRounds`，顶层开放 `draft?: boolean`。
   - `add_collab_node` 同步开放上述节点级正交原语参数。

## 增量派工：先派一个，再接力或补审

- **接口**：`dispatch_worker(afterIds: [A, …], dependencyKind: "relay" | "review")`。默认 `relay` 去重后等待所有直接前置成功；已经成功则立即派发。允许先派 A、再排 B，随后基于 B 排 C；分叉和多父汇聚使用同一套 ID。摘要仅是交接材料，不是已合入证明、授权或依赖发现手段。没有 `afterIds` 的旧单卡不会按 `chainId`、首个父节点、时间、标题、目录或提示词归组。
- **审查边界**：`review` 只接受一个明确上游，不能传 `branch` 或 `inheritCwd`。手动交付下由 Host 在交卷时记录干净 Git 工作区的真实位置、公共 Git 目录、分支和提交，启动前、登记前和收取成功结论时再核实。缺失原始记录、目录失效、工作区已变动或引擎不支持原生只读沙箱则拒绝，不能以提示词替代。只读审查必须明确交付 `approve` 或 `request_changes`；该意见不授权合入、代批或自动返工。需要有界返工沿用原生协作图；托管交付沿用原写审核验路径。接力不继承源工作树，显式换将仍受已有目录授权限制；模型、思考档和原生确认沿用派工通道。
- **存储与重启**：同一 Bot 的排队记录保存完整父集和类型，启动前持久化领取标志；在任务账本内同时登记子任务及其 `dispatchLinks` 后才移除队列领取。重启遇到已登记项只去重，不确定是否已激活时明确失败，不重启上游。失败或取消中断后续派发。交卷坐标和依赖随保留的任务裁剪，不把历史摘要恢复成活会话。范围变化、ID 冲突、父项缺失或其他仓库不会补画猜测边。
- **读模型**：`bot-dispatch-topology.ts` 仅对当前可见任务计算连通分量和分层，复用严格的 `collabGroups`、`nodes`、`depends_on`。`dispatch:` 前缀表示投影，节点 ID 在排队和执行间保持一致；未启动时 `itemId`、`cwd` 为空，绝不创建占位会话。一个原生组可扩展其画布，保留原调度拥有者，投影不写 `pipelineGroupId`，不创建真实协作组，不参与协作回环、选优、清理或审批。多原生组冲突、循环、超出旧协议容量（16 组、每组 16 点/48 边）时保留原组和单卡，不截断成虚假的局部 DAG。旧协议仍按原规则裁剪，不新增严格报文字段。
- **三端**：工作台用组节点 `itemId` 归属成员，不重复计算单卡；画布选中节点后，整张详情卡按唯一成员和 Agent 打开原会话（电脑端含 Diff 预览）。排队、身份歧义、缺失会话或错配均不可跳转。投影节点没有原生调度按钮，不增设手动找人审查、换模型对比或独立跳转入口。

回归入口：`bot-manager.test.ts` 的 `incremental dispatch topology`、`bot-dispatch-topology.test.ts`、三端 `HostBotTests` / `HostBotTest` / `OrbisBotDesktopTest`。覆盖单卡转组、排队可见、重启去重、已完成追加、原地只读审查、分叉汇聚、取消和失败、原生成员扩展及原会话定位。

## 代码指针

- 协议层：`packages/protocol/src/host-bot.ts`、`packages/protocol/src/host-bot.test.ts`
- Host 编排内核与领班工具：`packages/host/src/bot-collab.ts`、`packages/host/src/bot-collab.test.ts`、`packages/host/src/bot-tools.ts`、`packages/host/src/bot-manager.ts`、`packages/host/src/bot-fleet.ts`、`packages/host/src/bot-preamble.ts`、`packages/host/src/host-service.ts`
- Android 客户端：`android/app/src/main/java/com/orbising/orbis/HostBot.kt`、`android/app/src/main/java/com/orbising/orbis/OrbisBotCollabCanvas.kt`、`android/app/src/main/java/com/orbising/orbis/OrbisBotViews.kt`、`android/app/src/main/java/com/orbising/orbis/MainActivity.kt`、`android/app/src/main/java/com/orbising/orbis/HostConnection.kt`、`android/app/src/main/java/com/orbising/orbis/RemoteViewModel.kt`、`android/app/src/test/java/com/orbising/orbis/HostBotTest.kt`
- iOS 客户端：`ios/Orbis/Orbis/HostBot.swift`、`ios/Orbis/Orbis/OrbisBotCollabCanvas.swift`、`ios/Orbis/Orbis/OrbisBotViews.swift`、`ios/Orbis/Orbis/ChatComposerView.swift`、`ios/Orbis/Orbis/ChatTranscriptView.swift`、`ios/Orbis/Orbis/OrbisStore.swift`、`ios/Orbis/Orbis/OrbisHub.swift`
