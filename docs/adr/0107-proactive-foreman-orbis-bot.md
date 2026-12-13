# ADR-0107：基于 Pi Core 独立框架的主动式电脑 Agent 领班（Orbis Bot v2）

- 日期：2026-12-04
- 状态：Proposed（实施中）
- 关联：[ADR-0028](0028-host-notification-lifecycle.md)、[ADR-0049](0049-optimistic-send-and-source-reconciliation.md)、[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0052](0052-turn-file-changes-and-on-demand-diff.md)、[ADR-0055](0055-agent-input-lifecycle-and-state-coverage.md)、[ADR-0060](0060-mobile-relay-history-performance.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0070](0070-unified-design-and-interaction.md)、[ADR-0071](0071-apns-wake-notifications.md)、[ADR-0085](0085-external-share-and-document-import.md)、[ADR-0102](0102-host-resident-orbis-bot.md)、[ADR-0104](0104-host-memory-footprint-and-tray-resources.md)、[ADR-0105](0105-provider-lifecycle-curated-presets-and-uiux.md)、[ADR-0106](0106-unified-cross-platform-agent-catalog.md)、[ADR-0110](0110-orthogonal-multi-agent-orchestration-and-progressive-ux.md)、[ADR-0111](0111-project-scoped-multi-bot-and-directory-boundaries.md)、[ADR-0112](0112-orbis-bot-native-coding-tools-and-pi-isolation.md)、[ADR-0114](0114-bot-autonomous-control-and-workbench-decoupling.md)

## 背景与定位收敛

[ADR-0102](0102-host-resident-orbis-bot.md) 将 Orbis Bot 建立在用户本机某个外部编码 Agent CLI（`claude`、`codex`、`pi` Coding Agent 等）之上，通过注入 `AGENTS.md` 与 `./bin/orbis-bot` Shell 脚本约束其充当总管。真实使用中暴露出四项根本缺陷：

1. **底座错位（拿 Coding Agent CLI 当编排总管）**：外部编码 Agent 自带完整文件读写与 `bash` 终端工具，既依赖外部进程启动与 CLI 安装开关，又在对话流中大量暴露 `./bin/orbis-bot` 命令行调用与原始输出，让用户感觉仍在面对一个普通编码终端；同时“选择驱动引擎 + 随引擎变装头套”破坏了唯一总管身份。
2. **被动问答感与双页签割裂**：纯聊天视图在用户未输入前一片空白；而拆分为“简报 | 对话”双页签又把看状态与自然交谈割裂成两套界面，且割裂后容易丢失权限代批状态与记忆沉淀的直观可见性。
3. **过程状态与结论汇报混杂**：系统唤醒通知块、命令行工具噪音与子任务过程变化直接混入聊天记录，冲刷掉真正需要阅读的交卷结论与拍板项。
4. **跨 Agent 历史盲区与全链路闭环断头**：总管只能看到当前在线会话，无法查阅整台电脑上各编码 Agent（Claude、Codex、Pi Coding Agent、DeepSeek Harness、Kimi、OpenCode、Hermes、Antigravity 等）的历史工作目录与离线聊天记录；同时缺少桌面在跑会话接手盯守、锁屏主动唤醒直达、手机截图随手甩单、中途跑偏换将，以及审阅完 Diff 后的原地返工与合入清场闭环。

本 ADR 将 Orbis Bot 的底座与产品定位彻底重构：

- **独立底层框架（`Pi Core` 进程内编排核，绝非 `Pi` Coding Agent CLI）**：`@orbis/host` 直接内嵌独立底层框架 `@earendil-works/pi-agent-core`（`AgentHarness` + `JsonlSessionRepo`）与 `@earendil-works/pi-ai`（多供应商统一模型层 `Models`），在 Host 进程内原生运行总管实例。总管本身**不启动任何外部编码 Agent 子进程**、**不挂载通用改码与 Shell 工具**，仅挂载强类型的领班编排工具集（`HarnessTool`）；`pi` Coding Agent 与 `claude`、`codex` 等平级，仅作为总管向外派活的可选工人之一。
- **主动式电脑 Agent 领班（Proactive Local Agent Foreman）**：不做泛生活问答助手，专注打通从「锁屏触达 / 零输入看现场 → 截图甩单 / 接管盯守 / 跨引擎接力 → 路上拍板 / 中途纠偏 → 看完 Diff 原地返工或合入清场」的完整手机端开发闭环，严格区分“原地演进的 0-Token 状态卡片”与“人话结论短气泡”。

## 核心用户故事

### 故事一：离席或晨间打开手机，零输入掌握电脑现场与权限边界

用户在电脑上开了 Claude 修改代码，昨天还在另一个工作树留有未提交改动；离开工位掏出手机点开 Orbis Bot 时，无需打字询问，首屏顶部已静默呈现当前电脑的实时现场：哪几个外部会话正在跑、哪个工作树停滞未提交、最近在哪个仓库活跃；顶栏副标题区域同时清晰标示当前是否开启了「低风险自动代批」，高敏权限绝不暗箱运行。若整台电脑完全空闲，仅展示一行安静待命状态与基于最近真实历史会话动态生成的续接胶囊；即便首次打开时尚未配置兼容大模型，0-Token 置顶现场卡与外部会话盯守依然立即可用，首次发消息时再顺滑引导一键复用已有供应商。

### 故事二：起身出门，一键把桌面正在跑的会话交给总管盯守

用户在电脑终端启动了长耗时重构或测试，准备出门时在置顶现场卡点一下「交给 Bot 盯」，原终端进程不断连、不重启，直接纳入总管盯守台账并在当前流内生成盯守任务卡。路上若卡在权限审批或选择确认，手机立即收到推送并浮现拍板卡；顺利跑完或报错停下时，总管主动发来简短结论，且完工后保留桌面原始进程不自动关闭。

### 故事三：手机截图或系统分享随手甩活，单步任务过程静默演进

用户在手机上测出 UI 错位直接截图贴入总管输入框，或从聊天软件、浏览器通过系统分享菜单（[ADR-0085](0085-external-share-and-document-import.md)）选中置顶的「交给 Orbis Bot 处理」，附一句口头说明即可甩单，无需自己翻找项目目录与会话。总管定位目标仓库后，通过 `dispatch_worker` 将用户附带的截图与日志文件**原样透传**给新拉起的编码子会话，并在流内当前位置放下一张任务状态卡；从建工作树、改文件到跑单测的全过程均在该卡片上原地更新阶段、耗时与改动文件增删行数，流内零过程气泡、零 `bash` 终端块。

### 故事四：多 Agent 受控协作编排、拓扑可视化与零 Token 盯守

用户交代复杂任务时，不再受限于单线串行：总管可按任务结构一次性编排三种受控多 Agent 协作形态——① **并行分治与汇聚集成（扇出-扇入 DAG）**：拆分协议、iOS、Android 三个互不重叠的子模块到各自隔离 worktree 并行开发，全部完成后由集成节点合入跑回归；② **编码与独立审查闭环（有界回环）**：由实现工人写代码、另一个 Codex 或 Codex Desktop 会话在同一 worktree 的只读沙箱中审查，不通过则带结构化意见自动打回原工人修订（设最大轮次上限，如 3 轮），通过才交卷；③ **同题赛马择优（Best-of-N）**：把棘手 Bug 同时派给 2 到 3 个不同引擎在各自隔离 worktree 独立求解，跑完后由底部拍板坞对比耗时、Diff 与单测结果一键择优，落选工作树自动清场。所有协作在顶部活态工作台聚合成单张**协作组卡**（内嵌微缩拓扑状态条），点开即进入交互式**协作拓扑画布**查看连线流向、回环轮次、共享交接包并直达任意节点原会话，对话流全程零重复大卡。

### 故事五：手机锁屏揣在兜里真主动触达，吸底决策卡一键点选闭环

用户把手机锁屏揣在兜里走路时，子会话发起 `worker-ask` 方案二选一、触发工具审批，或长耗时任务落定交卷：系统联动 APNs 锁屏推送（[ADR-0071](0071-apns-wake-notifications.md)）与锁屏实时活动（Live Activity）主动提醒；用户点击锁屏通知后，App **直接进入总管页并自动聚焦到紧贴输入框上方的琥珀色吸底决策卡（或最新交卷气泡）**，而不会迷失在满屏代码的底层子终端里。单手点击 48pt 选项按钮后，Host 走确定性通道毫秒级写回子会话恢复运行，决策卡原地收拢为任务卡下的一行已拍板回执；若电脑端已先一步敲回车处理，手机吸底卡同步消隐并轻提示「已在电脑处理」。

### 故事六：施工中途发现跑偏急停纠偏，配额受限一键换将接棒

用户瞄了一眼流内任务卡上的实时阶段摘要（或点进子会话快速扫了一眼流），发现工人改错了模块方向，可直接在任务卡点「中止」或对总管说「停下，别改协议层，只改客户端视图」，总管立即中止当前回合并注入纠偏指令续跑。若某个编码 Agent 因接口故障或配额限流（429）中途卡死退出，总管在汇报卡点原因的同时给出动作胶囊：「在同一工作树换 Claude 接着跑完剩余改动」，用户一键确认即可无缝换将续接，保留已有代码现场。

### 故事七：审阅完 Diff 后的「原地打回返工」与「合入清场」最后一公里闭环

任务彻底落定后，任务卡定格并亮起「看 Diff」（[ADR-0052](0052-turn-file-changes-and-on-demand-diff.md)），总管发来两三句话结论与后续动作胶囊，支撑完整的交付收尾：

1. **差一点，原地打回返工**：用户看完 Diff 发现漏了边界条件，直接对总管说（或在任务卡点返工补充）「把空数组边界补上再跑一次单测」；无论底层工人进程是否已进入闲置回收，总管均在**原工作树恢复原会话并复用同一张任务卡原地进入第 2 轮施工**，不额外刷出碎片新卡。
2. **满意验收，合入与工作树清场**：用户确认无误后吩咐「提交合回 main（或推送分支提 PR），把临时工作树清掉」；工人完成提交合并后，总管校验该临时 Git Worktree 已无未提交或未合入改动并安全移除目录，彻底避免置顶现场卡堆积总管遗留的陈年脏工作树。

### 故事八：跨周跨 Agent 追忆续接、口头立规矩即时回执与不扰民异常巡检

用户随口追问几天前在哪个目录用 Codex 试过某个方案，或口头立下新规矩「记住以后 Orbis 编译产物一律放 `/private/tmp`，别污染主仓库」：总管跨全机 Agent 离线历史秒级定位上下文，或在更新 `SOUL.md` / `MEMORY.md` 后在气泡上方展示**可点击预览、支持一键撤回的「已记入长期记忆 / 准则」溯源胶囊**。后台定时巡检时，无新异常绝不发气泡；仅当发生新报错退出、超期未收尾脏工作树或等待条件达成时才主动提醒一次，按事件指纹静默去重。

## 双模式产品架构与呈现契约

为彻底消除「Bot 总管」与「普通多会话列表」的导航争抢、状态双份冗余和推送重复，移动端与桌面端统一采用**全局双模式切换（数据底层完全共用，随时无损互切）**：

| 维度 | Bot 模式（总管模式） | 普通模式（直连会话模式） |
|---|---|---|
| **打开首屏** | 直达 **Orbis Bot 单流主界面**（顶部活态工作台 + 中部纯对话流 + 底部拍板坞） | 保持现有多会话首页、目录抽屉与直接新建编码 Agent 会话 |
| **普通会话入口** | **深藏二级入口**：仅在顶部工作台某条目点「打开原会话」钻入，或在顶栏/设置二级抽屉的「电脑全部会话（底层直连）」按需进入，平时不占主导航 | 位于主层级，直接浏览、筛选与切换各编码 Agent 会话 |
| **电脑外部会话** | 默认全部纳入总管顶部工作台视野（无需逐个手动点盯梢，仅提供单会话静音/忽略开关） | 各自独立运行，不经总管汇总 |
| **通知与灵动岛** | **按模式一刀切全量归口 Orbis Bot**：沿用现有单通道通知管道，仅将抬头与点击落点改指向总管（零双发、零逐会话去重） | 原样走各会话独立推送与原会话落点 |
| **系统分享（ADR-0085）** | 默认直接交给 Orbis Bot 处理 | 原样选择目标目录与会话 |

在 **Bot 模式** 下，取消“简报 | 对话”双页签切换，并严格执行**「单一真相源（活态全归顶部工作台，对话流零重复大卡）」**，四类核心载体分工如下：

| 信息载体 | 承载内容 | 呈现位置与视觉形态 | 何时出现（Trigger） | 何时修改（In-Place vs Append） | 何时折叠或退场 | 算力边界 |
|---|---|---|---|---|---|---|
| **顶部活态工作台（Live Workbench）** | **唯一活态容器**：集中承载所有未结项的单任务工作树（`dispatched`）、**多 Agent 协作组卡（`collabGroups`：并行分治 / 审查闭环 / 同题赛马）**、429 换将接棒与电脑外部盯梢会话（`watched`） | 置顶于对话流上方；平时收拢为单行脉冲摘要栏（如 `1 个协作组进行中  1 项待你过目`），展开后协作组聚合成单张组卡并内嵌微缩拓扑带，点开进入交互式拓扑画布 | 进入 Bot 模式第 0 秒直出（先推内存快照，再异步补刷 Git 脏状态） | 节点状态、耗时、回环轮次（`round`）、文件改动统计全部在工作台与拓扑画布内**原地刷新**，绝不往对话流插重复大卡 | 单任务或整组验收点「合回 main」全组清场，或盯梢点「知晓结项」后**立即从工作台移出**，并向下方对话流沉淀一行归档记录 | **0 Token**（Host 确定性聚合在线运行态 + 协作图状态 + 节流 Git 缓存） |
| **吸底拍板坞（Decision Dock）** | 子会话 `worker-ask` 选择题、待单次批准的工具请求、**同题赛马择优卡片**与**审查达轮次上限升级决策**（自由输入类展示「切入原会话处理」） | 紧贴底部输入框上方悬浮（琥珀色左标 + 48pt 一键触控按钮）；锁屏通知点击直达聚焦 | 子会话遇阻、赛马收口或审查达上限第 0 秒由 Host 结构化直推 | 同一任务问题更新时原地替换；多条待拍板支持轻滑切换 | 手机点选后毫秒级撤出；电脑端已处理时轻提示后自动消隐 | 弹出与回传均 **0 Token**（确定性幂等 RPC 直通子会话或协作调度器） |
| **纯对话流与结项单行归档（Stream & Settled Line）** | 用户自然语言提问、总管简短人话结论、记忆/准则可撤销溯源条，以及**已结项任务沉淀的单行归档记录** | 中部主滚动区；派单与盯梢过程不插重复任务大卡，结项后落一行极轻凹陷归档胶囊备查 | 用户提问、总管回复、记忆写入，或用户在顶部工作台点击「合回 / 知晓」结项瞬间 | 对话流严格只追加、不反复改高或重排既有消息，彻底保障 [ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md) 阅读锚点稳定 | 随会话树持久化并受上下文压缩管理 | 结论归纳走 **`Pi Core`（`pi-ai`）**；结项归档与记忆撤销均 **0 Token** |
| **深藏普通会话透视页（Direct Session Drill-Down）** | 单个底层编码 Agent 的完整原生终端/对话流 | 通过顶部工作台「打开原会话」或设置二级入口「电脑全部会话」滑入的二级页面，左上角一键返回总管 | 仅在用户主动需要查看底层细节或应急手操时进入 | 复用既有原生 `ChatView` 增量流与交互能力 | 退出即回到 Bot 主界面 | 原生通道 |

补充交互契约：

1. **顶栏权限透明与设置收纳**：顶栏固定陶瓷方盒形象与总管状态，右侧以轻量胶囊展示当前代批范围（如 `只读代批` / `工作树代批` / `全部我拍板`）；点击设置可切换 `Bot 模式 / 普通模式`、调整 `Pi Core` 模型、查看「电脑全部会话（底层直连）」以及编辑 `SOUL.md` / `MEMORY.md`。
2. **无模型配置时的零门槛降级**：若 `BotModelResolver` 检测到本机尚未配置任何 `pi-ai` 可直连的模型凭据，顶部活态工作台、外部会话盯梢、吸底拍板坞与底层原会话钻入等 **0-Token 能力保持完整可用**；仅在输入框上方展示轻量提示条引导一键复用 `ProviderManager` 预设。
3. **视觉与文案规范对齐**：全面遵守 [ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0070](0070-unified-design-and-interaction.md) 与官方 `tokens.css`（四套同色凹陷新拟态令牌、M25 连续按压深度、M28 绕行弧状态点、S13 48px 触控区与 56px 输入栏、S67 遮罩暗投影浮层、界面文案零 `·` 分隔符）。

## 架构决策与关键技术细节

### 1. 基于 `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai` 的进程内领班引擎（`BotCoreEngine`）

1. **进程内按需懒加载运行核**：`@orbis/host` 直接依赖 `@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai`（与根锁文件同版本线，核对打包 Node 运行时满足引擎最低版本要求），由 `packages/host/src/bot-core-engine.ts` 按需动态加载 `Agent`，通过 `BotSessionStore` 管理 Bot 独立的 v4 JSONL 会话（遵守 [ADR-0112](0112-orbis-bot-native-coding-tools-and-pi-isolation.md) 的 Pi CLI 隔离要求）。
   - 支持崩溃恢复（`suspended` 操作续跑）、忙时插话（`agent.steer`）与后台通知排队（`agent.followUp`）。
   - 沿用 Pi 1.10 的自动压缩：每次请求按当前供应商和模型解析窗口，优先采用供应商清单及其覆盖值，缺失时使用匹配的 Pi 内置模型窗口，仍未知才回退到 256,000 token。上下文超过窗口减 16,384 token 时摘要较早内容，按 20,000 token 预算保留近期消息，不拆散工具调用与结果。摘要检查点追加在原始消息之后，恢复时只向模型提供摘要和保留的消息，聊天记录仍完整可读。溢出后仅在压缩成功时从失败请求前续跑一次，不重新提交用户输入。
   - 通过 `transformContext` 在每次请求前（含工具调用后）动态拼装最新系统提示词、`SOUL.md`、`MEMORY.md`（120 行围栏）、专题记忆索引与当前活跃任务快照，**不再往用户可见聊天消息中拼接 `[Orbis Bot 增量更新]` 文本块**。
2. **纯内存强类型领班工具集与原生编码工具边界**（注：Bot 已由 [ADR-0112](0112-orbis-bot-native-coding-tools-and-pi-isolation.md) 扩展挂载 Orbis 自实现的 7 项受控本地编码工具 `read`/`edit`/`write`/`grep`/`find`/`ls`/`bash`，严格遵守 ADR-0111 目录沙箱且绝不依赖 `@earendil-works/pi-coding-agent` 或读写 `~/.pi/agent/*`；以下为领班编排 `HarnessTool` 清单）：
   - 感知与全机历史：`list_workspaces`、`search_history`、`read_session`、`look_around`
   - 纳管、派发与返工清场：
     - `watch_session` / `unwatch_session` / `resume_session`
     - `dispatch_worker`：支持 `afterIds`（单链/扇入串联接力与前序失败自动熔断）、`attachments`（将用户发送的截图与文件透传给工人会话）及在已有工作树上换编码 Agent 接棒（`inheritCwd`）
     - `send_to_worker`：支持在途插话纠偏、携带新增 `attachments`，以及**对已落定或已自动回收进程的 `dispatched` 任务卡原位重开会话进入下一轮返工（`round + 1`）**
     - `stop_worker` / `cancel_queued_worker`：中止正在运行的工人当前回合，或取消尚未启动的后置排队工序
     - `cleanup_worktree`：校验目标工作树确系总管创建、无未提交脏文件且改动已合入目标分支（或经用户明确确认放弃）后，安全执行 `git worktree remove` 并更新任务卡为「已清场」
   - 审批与等待：`list_approvals`、`resolve_approval`、`wait_condition`（支持定时提醒与只读命令退出码 0-Token 周期检查）、`cancel_wait`
   - 记忆治理：`memory_show`、`memory_search`、`memory_update`、`memory_forget`、`memory_demote`、`memory_retire`
   - 专属 Skill 按需加载、官方内置元技能与受控自安装（内置 `.system/skill-creator` 与 `.system/skill-installer` 开箱即用无需手动勾选；自建/导入专属技能严格限定当前 `bot:<botId>` 作用域并实时同步桌面「Skill 与 MCP」页面，支持 `disable-model-invocation: true` 与 `/skill:<name>` 显式调用）：`read_skill`、`list_skill_catalog`、`install_skill`（直接编写 `markdown`+`extraFiles`、本机目录导入 `sourceDir`、GitHub 浅克隆校验 `repoUrl`+`subpath`）、`toggle_skill`
   - `<stateDir>/bot/home/bin/orbis-bot` 裁剪瘦身为**仅供外部派发子会话（Worker）回调使用**的极简信使（仅保留 `worker-ask` 与 `worker-done` 回环上报）。
3. **`Pi Core` 凭据复用与零门槛降级（`BotModelResolver`）**：
   - 统一通过 `BotModelResolver` 复用 `ProviderManager` 已配置的 API Key 与 OAuth 凭据驱动进程内 `Pi Core`（`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`），不再暴露多 Agent 底座切换开关。
   - 若电脑尚未配置大模型凭据，自动平滑降级为 `0-Token` 纯工作台守卫模式（`modelReady: false`），顶部活态工作台、多 Agent 协作画布、无侵入盯守与吸底拍板坞依然完整可用。
4. **接入 Host 加密会话流**：`BotCoreEngine` 在 `HostService` 内注册为专职进程内会话源（固定内部 `runtimeId = "orbis-bot"`），直接将 `AgentHarness` 的流式文本增量、用户附件引用与强类型工具状态投影为标准加密会话帧，天然复用双端 `ChatView` 的乐观发送对账（[ADR-0049](0049-optimistic-send-and-source-reconciliation.md)）、输入打断生命周期（[ADR-0055](0055-agent-input-lifecycle-and-state-coverage.md)）与增量重连同步（[ADR-0060](0060-mobile-relay-history-performance.md)）。
5. **统一陶瓷方盒形象与引擎选择器清理**：桌面端（`OrbisBotPane.qml`）、iOS（`OrbisBotViews.swift`）与 Android（`OrbisBotViews.kt`）彻底移除“承载 Agent / 驱动引擎”选择器、顶栏 Agent 角标与头套变装逻辑，固定为唯一陶瓷方盒 Orbis Bot 形象。

### 2. 全 Agent 历史工作目录与有界离线对话检索（`bot-history.ts`）

在不唤醒任何外部 Agent 守护进程、不阻塞事件循环的前提下，复用 `HostService` 既有目录索引与定长流式读取器（[ADR-0104](0104-host-memory-footprint-and-tray-resources.md)），打通整台电脑所有编码 Agent 的历史上下文：

1. **`list_workspaces`**：合并在线运行态、全后端轻量磁盘索引（Claude `~/.claude/projects`、Codex `~/.codex/sessions` 与归档、Pi `~/.pi/agent/sessions`、DSH 本地历史、Kimi / OpenCode / Hermes / Antigravity 会话目录）与共享工作区，归一到 Git 仓库根目录，返回最近活跃时间、当前分支、限并发异步刷新的未提交文件数（单仓 `git status --porcelain` 1.2s 超时 + 30s TTL）及关联 Agent 集合。
2. **`search_history`**：跨全后端检索历史会话 `sessionId`、`agentKind`、`cwd`、`name`（标题）、`firstMessage` 与 `modifiedAt`，支持仓库路径、Agent 种类与关键词过滤（默认上限 20 条）。
3. **离线增强 `read_session`**：在线会话读内存缓存；离线会话按 `agentKind` 复用定长分块流按需读取底层磁盘会话文件（`ClaudeTranscriptReader`、Codex rollout JSONL、Pi JSONL、DSH zstd 帧等），严格限制尾部消息条数（默认 20 条）与 64KB 字节上界，过滤大体积工具输出。
4. **`resume_session`**：通过目标编码 Agent 的原生 `activate` 通道按历史 `sessionId` 恢复会话，并可选直接挂入 `watched` 盯守台账。

### 3. 外部盯守、屏外主动触达、多模态透传与全生命周期闭环

1. **「盯着（`origin: "watched"`）」的精确语义契约与非侵入红线**：
   「盯着」是指将用户在电脑上自行开启的外部编码会话（Claude、Codex、Pi、DSH 等）以**只读观察 + 审批代理**的方式挂载到 Orbis Bot 的值守台账中——核心原则是**只看、传话、叫你，绝不替你乱插手、绝不动 Git 现场、绝不私自关进程**。
   - **盯守期间严格执行 5 项职责**：
     1. *保活防休眠*：只要台账中仍有运行中的 `watched` 会话，联动 `bot-power.ts` 持有系统防休眠锁，合盖离席不中断。
     2. *零 Token 静默追踪*：监听原会话运行态、阶段变化、节流文件改动数（`3s–5s` 合并窗口）与回合结束信号，仅原地刷新顶部工作台，过程零气泡、零大模型 Token 消耗。
     3. *阻塞拍板代理与锁屏唤醒*：原会话弹出工具审批、`confirm` 或 `select` 阻塞时，若满足低风险单次代批策略则自动放行，否则立即触发 APNs 锁屏推送并在总管底部浮出拍板坞，用户点选后通过幂等 RPC 原路写回电脑原会话恢复运行（若电脑端先处理则手机自动消隐）。
     4. *完工 / 异常主动报信*：原会话当前回合落定（`live.turn.outcome = completed`）或异常报错退出时，将顶部工作台状态切为「待过目」并推送锁屏提醒，仅只读尾部输出提炼简短结论，不向原会话回写任何内容。
     5. *通知归口去重*：纳入 `watched` 后抑制该外部会话原有的独立系统通知，统一归口至 Orbis Bot，杜绝同一事件重复弹两条推送。
   - **四条非侵入红线（绝不做）**：
     1. *绝不擅自插话*：除非用户明确口头指令总管转发，绝不主动向原会话发送指令、追问或修改方向。
     2. *绝不碰 Git 与工作树*：不为其新建临时 worktree，不提供「合回 main」或「清理目录」动作，绝不修改用户电脑主目录的分支与文件现场。
     3. *绝不回收或关闭原进程*：豁免 `dispatched` 子会话的 3 分钟闲置 `closeRuntime` 回收；完工后或用户点击「知晓结项 / 取消盯守」时，仅将其从总管顶部工作台移出，电脑端原会话窗口与进程原样保留。
     4. *绝不制造双份冗余*：随手点击开关挂入 `watched` 时直接进入顶部工作台、不往对话流插入任务大卡；仅当用户点击「知晓结项」后，才在对话流末尾落一条单行归档记录备查（与 `dispatched` 派单任务共用「活态全归顶部工作台、结项落单行归档」的单一真相源规则，两者仅在收尾动作上区分：派单提供 `Diff / 合回 main`，盯梢提供 `打开原会话 / 知晓结项`）。
   - **完整状态流转**：`未纳管外部会话` → `盯梢中（顶部工作台）` →（若遇阻）`待拍板（底部拍板坞 + 锁屏推送）` → `已跑完待过目（顶部工作台 + 锁屏推送）` →（点「知晓结项」或「取消盯守」）`移出顶部工作台 + 对话流落单行归档（电脑原会话保留）`。
2. **零 Token 现场脉冲、一键直通拍板与双端幂等消隐**：Host 两阶段合成 `deskDigest`（首帧直推内存索引，后台补刷 Git 脏状态）驱动顶部工作台；`dispatched` 会话的 `worker-ask` / 原生审批与 `watched` 会话的原生 `confirm` / `select` 交互统一投影为结构化 `pendingAction` 直推吸底决策卡。手机端点击按钮通过带 `(itemId, requestId)` 幂等键的 `host.bot.respond` 0-Token 写回子会话；若电脑端已先一步处理，返回 `already_resolved` 由客户端平滑提示消隐。
3. **按模式一刀切的单通道通知归口（联动 ADR-0028 / ADR-0071，零双发）**：Bot 不另起第二套独立的审批/完工通知发射管道，全系统始终只保留现有原会话那唯一一条通知管道（离线 APNs、在线本地通知与 Live Activity 灵动岛计数）。在 **Bot 模式** 下，仅在通知组装处按全局模式判断：① 若审批已被 Bot 自动代批放行，Host 直接消解不触发通知；② 若需人工拍板或回合完工，仍由原事件触发唯一一条通知，只将抬头改写为 `Orbis Bot`、点击落点指向总管页（底部拍板坞或顶部工作台）。在 **普通模式** 下原样走各会话通知与原会话落点。由此彻底避免双发、避免逐会话所有权去重竞态，且灵动岛天然只按底层真实会话计一次数。
4. **多模态附件透传与系统分享置顶（联动 ADR-0085）**：用户在总管会话上传的截图与文档持久化于电脑接收目录，路径引用自动注入当前回合上下文供 `dispatch_worker` / `send_to_worker` 透传给目标工人会话；移动端外部共享导入面板默认置顶 Orbis Bot 目标。
5. **中途急停换将、原地返工与临时 Worktree 安全清场**：顶部工作台任务支持一键触发 0-Token `stop` 中止当前回合；工人配额受限失败时支持在同一 `cwd` 切换 `agentKind` 接力；已完结的 `dispatched` 任务收到用户返工指令时原位递增 `round` 恢复原会话继续在顶部工作台演进；合入后调用 `cleanup_worktree` 安全回收临时工作树、移出顶部工作台并在对话流落单行归档记录。
6. **事件跃迁指纹锁（`notifiedFingerprints`）**：后台巡检先在 Host 层做 0-Token 信号比对，仅当出现未记录指纹的新异常或超期脏工作树时才唤醒 `Pi Core` 发出单条提醒气泡。

### 4. 受控多 Agent 协作编排（正交原语图 + 有界回环）与跨端渐进呈现

> 注：本节的多 Agent 编排模型已由 [ADR-0110](0110-orthogonal-multi-agent-orchestration-and-progressive-ux.md) 进一步收敛升级——将早期互斥的 `mode: "dag" | "review_loop" | "race"` 解耦为**四项正交图原语**（`workspaceFrom` 工作区共享、`joinMode: "all" | "any" | "pick_one"` 局部汇聚择优门、`reworkTarget` 局部有界反馈回边、`status: "draft"` 草稿预览护栏），并在客户端配套「发消息前阵型胶囊 + 派单草稿点选换将/加审查 + 单任务完工顺手升级」的三阶渐进呈现逻辑。以下保留总体边界约束，具体原语 Schema 与 0-Token 升级动作以 [ADR-0110](0110-orthogonal-multi-agent-orchestration-and-progressive-ux.md) 为准。

针对本地代码仓库强依赖文件所有权、手机竖屏空间有限以及需防 Token 失控的工程现实，Orbis Bot v2 **不做无界网状群聊（Unbounded Mesh / Swarm）与多层子主管层级树**，而是以**「受控正向 DAG + 局部有界回环 + 共享交接包」**一套统一内核覆盖任意非线性混合协作，并原生配套三端拓扑可视化。

1. **统一协作图数据模型（`BotCollabGroup`）**：
   - 协议层在 `HostBotSnapshot` 新增 `collabGroups: BotCollabGroup[]`（`host.bot.v2` 专有，v1 自动裁剪），每组包含：`groupId`、`title`、`mode`（`"dag"` 并行分治汇聚 | `"review_loop"` 编码审查闭环 | `"race"` 同题赛马择优）、`status`（`"running"` | `"needs_you"` | `"completed"` | `"failed"` | `"cancelled"`）、`maxRounds`（审查回环上限，默认 3，最大 5）、`currentRound`、`winnerNodeId`（赛马胜出节点）、`nodes`、`edges` 与 `sharedArtifacts`。
   - **全量节点即时投影（含 `queued` 节点）**：所有尚未解锁的下游节点在编排创建第 0 秒即以 `status: "queued"` 投影到 `collabGroups[].nodes` 与拓扑画布（不再隐藏于 Host 私有队列），包含 `nodeId`、`itemId`（已启动时关联 `BotDispatchItem`）、`role`（`"implementer"` | `"reviewer"` | `"integrator"` | `"contestant"` | `"planner"`）、`agentKind`、`layer`（确定性拓扑层级列）、`dependsOn`、`joinMode`（`"all"` | `"any"`）、`branch`、`cwd`、`activitySummary` 与 `verdict`（`"approve"` | `"request_changes"`）。
   - **结构化共享交接包（Shared Blackboard Artifacts）**：协作组维护一份受控的 JSON 交接包（`sharedArtifacts[]`，记录设计契约、涉及文件路径、单测退出码、Diff 统计与审查意见条目），由 Host 在节点切换或回环打回时确定性注入下一节点提示词上下文，并供画布节点检视器只读展示，避免工人之间靠零散摘要盲传。
2. **三种协作模式的调度规则与 Git Worktree 策略**：
   - **并行分治与汇聚集成（`mode: "dag"`）**：扇出阶段各并行工人强制分配独立隔离 worktree（`bot/<group>-<node>`）与互不重叠的模块职责；当 `joinMode: "all"` 的全部上游节点绿灯后，自动解锁 `integrator` 节点在专用集成 worktree 按拓扑序合入上游分支并执行全量测试（若出现合并冲突则停在 `needs_you` 交由总管或人工介入）。最终用户仅需对集成产物审阅一次 Diff 并执行「合回 main 并全组清场」，一次性安全回收该组全部临时 worktree。
   - **编码与独立审查闭环（`mode: "review_loop"`）**：`implementer` 与 `reviewer` **共享同一工作树**；`reviewer` 必须以独立的 Codex / Codex Desktop 只读沙箱启动（禁止修改业务源码，仅审阅 Diff、运行验证并经 `orbis-bot worker-done` 返回结构化结论 `approve` 或 `request_changes` + 缺陷列表）。收到 `request_changes` 且 `currentRound < maxRounds` 时，Host 以 **0-Token 确定性调度**自动递增轮次并将审查意见注入原 `implementer` 继续修订；收到 `approve` 时整组转入待验收；达到 `maxRounds` 仍未通过则自动冻结并在底部拍板坞向用户升级（「再给 1 轮 / 强制验收 / 终止」）。
   - **同题赛马择优（`mode: "race"`）**：同一问题同步派给 2 到 3 个不同引擎（如 Codex、Claude、Pi）在各自隔离 worktree 并行求解，互不可见；全部完成（或任一先跑通且用户主动提前锁定）后，底部拍板坞自动呈现 0-Token 赛马对比卡（展示各选手耗时、Diff 增删行数与测试结果）。用户点击「采用某方案」后，Host 确定性保留胜出分支待合回，其余落选分支与临时 worktree 一键安全清场并标记为 `skipped`。
3. **领班编排工具与 0-Token 干预动作**：
   - `BotCoreEngine` 领班工具集新增 `orchestrate_collaboration`（原子声明整张 DAG / 审查闭环 / 赛马图）、`add_collab_node`（运行中动态挂载新支援节点或补充检查节点）、`select_race_winner` 与 `cancel_collab_group`；
   - `host.bot.control` 扩展 0-Token 组级与节点级动作：`stop_collab_group`、`retry_collab_node`、`skip_collab_node`、`approve_review_override`、`select_race_winner` 与 `cleanup_collab_group`。
4. **跨端协作拓扑可视化交互规范（保持方案 A 零重复与陶瓷新拟态）**：
   - **三级渐进信息密度**：① 顶部脉冲条合并呈现（如 `1 个协作组进行中  并行 2/3`）；② 展开顶部活态工作台后，整组折叠为单张**协作组卡**，展示模式胶囊、进度摘要与**内嵌微缩拓扑带**（节点状态圆点 + 简化连线/回环指示，绝不把所有子节点铺满工作台，也不往对话流插卡）；③ 点击微缩拓扑带或「打开拓扑画布」，在手机端弹出 S67 全高上滑画布 Sheet、在桌面端展开右侧/浮层交互画布。
   - **确定性分层排布与节点检视器**：由于采用受控 DAG + 有界回环，三端（SwiftUI `Canvas` / Jetpack Compose `Canvas` / Qt Quick `Canvas`）按 `layer` 确定性分层排布（桌面横向泳道、手机竖向层级自适应），无乱线交叉；活跃传递连线以虚线脉冲标示，审查打回以底部回环弧线叠加当前轮次胶囊（如 `打回修订 第 2 轮`）。点选任意节点即在画布下方联动刷新**节点检视器**（展示所属引擎、分支/worktree、Diff 增删行数、交接包摘要），支持一键「打开原会话」「看 Diff」「急停/重跑」或「采用此方案」。

#### Codex 子会话启动权限（ADR-0072）

- 手机或桌面端 **Bot 设置 → Codex 子会话权限** 按 Bot 保存，仅能由用户经 `host.bot.configure` 或桌面设置提交当前修订。无可派发的 Codex 后端时不展示。字段缺省保留，空对象清除；不向领班工具、协作图或工人 RPC 开放。与运行中的单次审批代办相互独立。
- 新派单、排队接力和协作节点在**实际启动时**读取当前预设。Codex / Codex Desktop 新建实施任务在**从未设置预设**时默认请求完全访问（`dangerFullAccess`，可读写当前账户能访问的文件并联网），不是已生效的承诺。显式 `{}` 表示跟随原生默认；已有预设不补齐缺省字段。可指定受支持的原生值，或显式沿用同一 Codex 来源、供应商绑定和实际工作目录下保存的新建设置。无记录不覆盖，工作树不回退到父仓库；不继承模型或思考档位。只读调研、只读节点和审查者强制请求 `readOnly`；实施中的局部保护与仅留分支不等于只读。原生管理策略、实际配置确认、项目范围与审批独立生效；不提供 `never`，不通过完全访问开启代批，不适用的保存值拒绝启动。
- Host 沿用原生启动配置校验与确认，确认前不发送首句；不修改既有、恢复或旁路盯守的会话，也不写全局配置。`send_to_worker` 无法核验或切换沙箱，故拒绝只读续派，需以 `dispatch_worker` 另建只读会话。只读阶段（含接力、协作和升级审查）不支持仅靠提示限制写入的后端；没有支持只读沙箱的 Agent 时拒绝启动，而非改用可写会话。

### 5. 跨版本协议兼容契约（严格遵循 ADR-0064）

1. 保持 `PROTOCOL_VERSION = 19` 与 `"host.bot.v1"` 严格对象（`z.strictObject`）兼容：对仅声明 `"host.bot.v1"` 的已发版客户端，Host 裁剪掉全部 v2 新增字段（含 `collabGroups`），并在 `HostBotActivatedTarget`、底层 `RuntimeSummary` 与 `v1` 快照上为 `runtimeId = "orbis-bot"` 提供始终可见的合法兼容 `agentKind` 回填（如 `"pi"`，且不受设备端单引擎拨盘停用屏蔽），确保旧客户端激活、同步与收流不断流，同时忽略旧端 `configure.agentKind` 入参。
2. 对声明 `"host.bot.v2"` 的新客户端，识别 `runtimeId = "orbis-bot"` 固定渲染陶瓷总管形象，开放扩展快照字段（`modelLabel`、`modelReady`、`deskDigest`、`collabGroups`、任务 `origin` / `pipelineGroupId` / `round` / `worktreeCleaned` / `activitySummary` / `changedFilesCount` / `diffAdditions` / `diffDeletions` / `pendingAction`）以及直通确定性动作消息（`host.bot.watch`、`host.bot.respond`、`host.bot.control` 支持 0-Token 中止任务、取消排队、协作组干预与一键撤销刚写入的记忆条目）。

### 6. ADR-0102 核心能力无损继承清单（防退化红线）

重构底层引擎与单流界面期间，以下已在 [ADR-0102](0102-host-resident-orbis-bot.md) 验证落地的核心治理能力必须完整保留、不得退化：

1. **分层记忆治理与防误删 / 防回写护栏**：保留 `bot-memory.ts` 的 `SOUL.md`、`MEMORY.md`（120 行注入围栏与防提示注入包裹）、`memory/<topic>.md` 与 `memory/archive.md` 体系；保留后台 `autoTidyUp` 自动整理、专题下沉 `demote`、单次 `retire` **不超过 25% 行数损失上限保护**，以及用户手动删除或一键撤销记忆后 **14 天内禁止总管擅自写回的墓碑机制（`forgotten`）**。条目相似度仅用于拦截重复写回，不能从用户提及、否定引用、模型或后台文本推断用户允许恢复。在保护期内，只有用户经设置明确补回对应条目才能解除其墓碑。
2. **电脑合盖 / 休眠电源守卫与巡检失败熔断**：保留 `bot-power.ts` 与 `BotBackgroundScheduler` 调度护栏，电脑睡眠刚唤醒窗口内抑制过期任务扎堆补跑；后台整理或巡检连续失败达到阈值时自动熔断关闭对应开关并推送快照，杜绝死循环空耗。
3. **月度工作日志自动沉淀（`memory/journal/YYYY-MM.md`）**：任务卡在合入清场或从台账移除时，自动向月度工作日志追加结构化完成摘要，支撑跨周、跨月工作复盘检索。
4. **受控单次代批底线（`allowApprovalDelegation`）**：默认关闭；未开启时总管仅可拒绝明显越界请求，开启后亦仅限对常规低风险请求执行单次批准（严禁永久授权），且代批开关状态在手机与桌面端显著可见。

## 实施分期

1. **Phase 1（`Pi Core` 进程内引擎 + 全机历史、盯守与全工具集底座）**：在 `@orbis/host` 按需引入 `@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai`，实现 `BotCoreEngine`、`BotModelResolver`（含无模型 0-Token 降级）、完整领班 `HarnessTool` 集（含串联接力、附件透传、原地返工与工作树安全清场）、`bot-history.ts` 全 Agent 离线历史读取、`watch` 非侵入盯守、v1 无损继承护栏及 `host.bot.v2` 兼容裁剪。
2. **Phase 2（双模式架构、深藏普通会话入口与顶部零重复工作台）**：移除三端“驱动引擎”选择器并统一陶瓷领班形象，落地全局 `Bot 模式 / 普通模式` 无损切换；在 Bot 模式下隐藏普通会话主导航（收拢至顶部工作台「打开原会话」与设置二级入口「电脑全部会话」），落地顶部活态工作台、纯对话流与结项单行归档、可一键撤销记忆的溯源胶囊、吸底拍板坞及系统分享菜单默认置顶入口。
3. **Phase 3（锁屏主动触达联动、交卷调优与全栈验证）**：打通纳管任务到 APNs 推送 / Live Activity 的直达总管聚焦路由，调优领班短气泡汇报准则与巡检事件指纹锁，完成 Protocol / Host（含 `faux` 模型端到端确定性测试）/ iOS / Android / Desktop CTest 全量验证。
4. **Phase 4（多 Agent 受控协作编排与跨端拓扑可视化）**：扩展 `host.bot.v2` 协作图快照（`collabGroups`、即时 `queued` 节点与共享交接包），落地 Host 编排调度器（并行分治扇出扇入、编码-审查有界回环、同题赛马择优与全组 worktree 清场）以及 iOS / Android / Desktop 协作组卡微缩拓扑带与交互式分层拓扑画布。

## 代码指针

- 协议层：`packages/protocol/src/host-bot.ts`、`packages/protocol/src/host-bot.test.ts`
- Host 核心、`Pi Core` 引擎与协作编排：`packages/host/package.json`、`packages/host/src/bot-core-engine.ts`（`AgentHarness` 进程内运行核）、`packages/host/src/bot-coding-tools.ts`（Orbis 原生内置编码工具与 Pi 隔离环境，见 [ADR-0112](0112-orbis-bot-native-coding-tools-and-pi-isolation.md)）、`packages/host/src/bot-model-resolver.ts`（`ProviderManager` -> `pi-ai` 凭据桥接与降级）、`packages/host/src/bot-tools.ts`（领班 `HarnessTool` 集与协作建图工具）、`packages/host/src/bot-collab.ts`（受控 DAG / 有界审查回环 / 赛马择优调度与共享交接包）、`packages/host/src/bot-history.ts`（全 Agent 离线历史与两阶段现场脉冲）、`packages/host/src/bot-manager.ts`、`packages/host/src/bot-memory.ts`、`packages/host/src/bot-power.ts`、`packages/host/src/bot-background-scheduler.ts`、`packages/host/src/bot-preamble.ts`、`packages/host/src/live-activity.ts`、`packages/host/src/push-wake.ts`、`packages/host/src/device-agent-visibility.ts`、`packages/host/src/host-service.ts`
- 桌面端：`packages/windows-host/src/qml/OrbisBotPane.qml`、`packages/windows-host/src/qml/OrbisBotCollabCanvas.qml`、`packages/windows-host/src/qml/OrbisBotMascot.qml`、`packages/windows-host/src/qml/Main.qml`
- iOS 客户端：`ios/Orbis/Orbis/HostBot.swift`、`ios/Orbis/Orbis/OrbisBotViews.swift`、`ios/Orbis/Orbis/OrbisBotCollabCanvas.swift`、`ios/Orbis/Orbis/OrbisStore.swift`、`ios/Orbis/Orbis/ChatView.swift`、`ios/Orbis/Orbis/ExternalImport.swift`、`ios/Orbis/Tests/HostBotTests.swift`
- Android 客户端：`android/app/src/main/java/com/orbising/orbis/HostBot.kt`、`android/app/src/main/java/com/orbising/orbis/OrbisBotViews.kt`、`android/app/src/main/java/com/orbising/orbis/OrbisBotCollabCanvas.kt`、`android/app/src/main/java/com/orbising/orbis/MainActivity.kt`、`android/app/src/main/java/com/orbising/orbis/ExternalImport.kt`、`android/app/src/test/java/com/orbising/orbis/HostBotTest.kt`

### BOT-LONG-01｜显式命令时长

内置 bash 按指定秒数执行，不将较长的显式预算截为 30 分钟；未指定不加总时限，用户中止仍生效。验证：`bot-coding-tools.test.ts`。

## 2026-12-13 补充：工人级原生模型和思考约束

总管依据用户语义在 `dispatch_worker`、`orchestrate_collaboration.nodes[]` 和 `add_collab_node` 上逐项填写 `agentKind`、`model`、`thinking`。模型、思考为可选字符串，严格工具提供商可用 `null` 表示省略；`thinking: "highest"` 要求验证最高档。禁止按用户文本关键词选模型、把选项拼进工人 prompt、推断虚构 ID 或在不可用时静默改派。未指定 Agent 保留原选择策略；指定 Agent 不可用则报告可用来源。未指定模型和思考时不额外读取目录或写入选择。权限预设、项目范围、审批和授权独立校验。

接入示例（仅为工具参数，不保证本机提供相关模型）：

```json
{"title":"实现功能","prompt":"按需求实现并自测","agentKind":"agy","model":"Neon","thinking":"highest"}
```

- 普通、已满足 `afterIds` 和待接力派工使用同一启动路径。队列保存请求而非当前目录快照；重启后重查前置和作用域，先保存启动占位，已有占位但无可靠交付记录时拒绝再建。协作初建和追加均将选择放在私有 `nodeMeta`，新一轮重用节点请求，不把实现者配置强加给审查者。原位复审、返工、补交和追问使用 `itemMeta` 的绑定，发送前复核原会话，不自动重配已运行会话。
- `look_around.workerSelections` 分开报告 `requested`、`confirmed` 和 `actualTurn`。前两项是请求和会话选择，不保证后端单轮路由；只有同一工人和当前 turn ID 的原生执行事实可填第三项，缺失为 `null`。AGY 失败返回原 `itemId`、原因和选项；用户澄清后用 `retry_worker_configuration({itemId, model?, thinking?})`，省略项沿用原请求，仅提交原首句。已发生不确定发送时不得自动重放。
- 后续拓扑编辑器应复用节点字段和反馈，不从显示文本或跨节点默认值推导配置。本次不增加公开协议字段、不改工作台布局。见 [ADR-0099](0099-antigravity-cli-acp-integration.md)。

| 可派发 Agent | 模型 | 思考档与限制 |
| --- | --- | --- |
| Codex / Codex Desktop | 当前后端、供应商和 cwd 的 `model/list` | 对应模型的 `supportedReasoningEfforts`，等待线程设置确认 |
| Pi | 原生 provider/model | 仅目录提供的 `thinkingLevelMap` 档位；核对 runtime |
| Claude Code | 原生目录和已确认别名 | 模型声明的 effort，需支持原生 turn 配置的插件 |
| DeepSeek Harness Web / Desktop | provider 与模型组合 | 原生 reasoning efforts，核对会话选择 |
| DeepSeek 旧 ACP | 新会话 `model` | 新目录 `reasoning_effort`，原生值按既有合同编码 |
| OpenCode | provider 与模型组合 | 模型自己的 variant；自定义无序名称不推断最高 |
| Hermes | 当前已认证供应商的原生选项 | 仅模型；拒绝显式思考要求 |
| Antigravity CLI | 仅新会话模型选择器 | 按模型刷新后的 `thought_level`；不声明本轮执行证据 |

思考单独指定时，建会前目录须能唯一确认默认模型，不能用列表第一项代替；无默认时返回选项要求明确模型。`highest` 只识别原生语义明确的等级（如 low / medium / high / xhigh / max），混合未知、同级最高冲突及仅关闭思考均拒绝。OpenClaw 与两种 Kimi 不属于本合同的可派发工人。目录和能力随实际引擎而变，表格不是本机可用性声明。

回归入口：`bot-e2e.test.ts`（真实工具、Host 和 runtime，模拟前端模型与 ACP / Codex app-server）、`agy-runtime.test.ts`、`dsh-runtime.test.ts`、`bot-worker-selection.test.ts`、`bot-manager.test.ts` 和 `bot-collab.test.ts`。这些 fixture 不证明真实账户有某模型或服务端按所选模型执行。
