# ADR-0136：单轮回复单卡收敛与全卡思考工具单胶囊合一

日期：2026-12-25（Asia/Taipei）

Status: accepted

关联：修订 [ADR-0066](0066-unified-chat-card-presentation.md) §1–§3 的外层内容步骤分卡、卡内思考展示与 `knownStart` 前插锚点规则；沿用 [ADR-0045](0045-tool-summaries-and-on-demand-content.md) 的工具摘要与按需读取、[ADR-0048](0048-online-chat-entry-budget.md) 的超长正文块虚拟化上限、[ADR-0052](0052-turn-file-changes-and-on-demand-diff.md) 的文件变更锚点及 [ADR-0058](0058-shared-interaction-motion.md) 的回复增高与折叠动效。

## Context

[ADR-0066](0066-unified-chat-card-presentation.md) 为统一各后端消息打包粒度，采用“思考 → 正文 → 工具”步骤切分外层助手卡片：一旦工具之后出现新的思考或正文，或正文之后出现新的思考，即强制开始下一张带 Agent 抬头的外层卡片。后续紧凑活动轨迹改造（`6d5ac58b`）在卡内引入 `ChatActivityTrace`，并将工具分卡条件改为 `hasToolsAfterText`，仅对“全程不输出中间正文、最后给出结论”的序列生效。

在真实多步任务（尤其是 Codex / GPT-5 系列）中，该设计暴露了三处直接损害阅读体验的问题：

1. **开场白触发多卡碎裂与孤立思考条**：模型通常在首轮工具调用前先输出一句开场白（preamble `text`），使当前卡立即置为 `hasText = true` 且在首批工具后置为 `hasToolsAfterText = true`。此后模型每进入下一轮“思考（`thinking`）→ 工具调用（`tool_call`）”循环，都会因 `thinking` 命中 `!tool && (hasToolsAfterText || (thinking && hasText))` 而被切成新的外层卡片（即使后续没有任何新正文）；首张卡顶部还会单独挂出一条“思考过程”折叠条，与正文下方的“已完成 N 步操作”胶囊彼此割裂。
2. **流式 `knownStart` 粘性误切 Bug**：ADR-0066 §3 为下拉前插历史（prepend）保留 4 段正文预算边界而引入的 `knownStart`，无差别作用于所有块（包括 `proseCount == 0` 时的 `thinking` 与 `tool_call`）。Codex 流式输出 `reasoning` 时，`item/started` 先以空摘要（`summary: []`）占位（此时块不可见），后续块先成为卡片起点并写入缓存；当前导 `reasoning` 补全摘要变为可见块时，后续块因命中上一帧起点缓存（`knownStart == true`）被粘性锁死，把本应同属一个轨迹胶囊的纯“思考过程”与“已完成 K 步操作”在流式期间硬拆成两张外层卡片，还会引发外框 key 跳变。
3. **非零退出码工具摘要炸裂外层错误卡 Bug**：Codex 等后端以独立 `role == "tool"` + `toolSummary` 上报命令执行结果；当命令以非零状态退出（如 `rg` 未命中返回退出码 `1`）时，源消息带有 `isError = true`。展示投影将其包装为 `role = "assistant"` 工具块载体时保留了消息级 `isError = true`，命中外层错误消息独立成卡分支，把同一轮回复从中劈成三张外层卡片。

## Decision

### 1. 单轮回复默认收敛为单张外层卡片

Android 与 iOS 对所有后端统一取消“工具后出现思考或正文”以及“正文后出现思考”的外层切卡规则（移除 `hasToolsAfterText` 与 `thinking && hasText` 分卡条件）：

- 用户消息（`role == "user"`）独立成行并闭合前后助手卡片。
- 非助手 / 非工具角色消息，以及真正的助手级错误消息（不含纯工具块载体）独立成卡。
- 同一轮用户提问下的全部思考（`thinking`）、开场白与阶段正文（`text` / `render`）、工具调用（`tool_call` / `toolSummary`）与产物卡片（`artifact`）默认归入**同一张**外层助手卡片。
- 仅保留单卡实质正文块预算上限（`CHAT_CARD_PROSE_LIMIT = 4` / `chatCardProseLimit = 4`）作为超长连续正文的懒列表虚拟化安全阀；`thinking`、`tool_call`、后续紧跟过程项的轻量过渡旁白（`Commentary`）、输出文件引用与 `artifact` 均不计入正文块预算，也绝不触发外层切卡。

### 2. 全卡思考、过渡旁白与工具合并进顶部唯一折叠胶囊（Commentary-in-Trace）

`assistantCardSegments` 不再按正文穿插切出多个过程胶囊或独立“思考过程”条，也将后续紧跟过程步骤的轻量过渡旁白（`Commentary`）按真实时序一并收入胶囊，避免“斑马纹多胶囊刷屏”与“十余句过场话污染卡面结论”：

- **过渡旁白入轨判定（`isLightweightCommentaryCandidate` + 逆向线性扫描）**：同轮内凡后续紧跟过程项（`thinking` / `tool_call` / `toolSummary` / `process_summary`，中间无实质重正文间隔）的轻量助手 `text` 块（Unicode 码点 $\le 200$、非空行数 $\le 4$、不含代码块围栏 ```` ``` ```` / `~~~`、Markdown 标题或表格分隔行、非线路截断块且非 4 KiB 续接尾片），按原始发生时序作为 `ChatProcessItem.Commentary` 归入卡片顶部的**唯一一个** `Process` 段落；全部工具结束后的最终答复以及含代码块/表格/标题/附件的阶段性实质长文则保留在紧随其后的唯一 `Prose` 段落。
- **存在工具调用且过程项总数 $\ge 2$（含“思考/旁白 + 单次或多次工具”及“多次工具”）**：顶部仅渲染一个统一活动轨迹胶囊，完成后标题为“已完成 N 步操作”（存在失败工具时标红显示“N 步操作，执行失败”，执行中动态显示“思考中… / 当前工具语义标题 · 第 K 步”及最新旁白摘要）；卡片外层不再单独出现“思考过程”条。点击展开的一层扁平时间轴内，按真实因果时序完整展示每一步过渡旁白、思考（可展开全文）与工具调用（可一键打开输出/参数抽屉）。
- **仅有单次工具且无思考/旁白**：渲染单个紧凑工具折叠条。
- **仅有思考（或旁白 + 思考）且无任何工具调用**：无论包含 1 段还是多段思考，均在卡片顶部收敛为**单个**“思考过程”折叠条（多段思考与旁白在展开的时间轴内逐条展示）。
- **关闭「显示思考与工具调用」（`showToolOutput == false`）**：整张卡片的全部思考与工具过程项一并隐藏，仅保留正文段落；由于开启与关闭状态下均不因工具或思考切分外层卡片，切换开关前后外层卡片数量与阅读锚点保持一致。
- **源消息身份、过程去重与纯享结论复制**：从含思考或工具的混合消息中提取正文切片时，首段切片保留源 `messageId`（仅在同卡出现重复 ID 时追加后缀），确保流式文本标记 `streamingMessageIds` 与单消息内联图片缩略图上限（4 张）不丢失；同卡内若实时与持久化切换短暂并存相同 `toolCallId` 的过程项，按首次位置去重并优先保留带 `ToolSummary` 的项；双端卡片右上角「复制回复」（`assistantCardReplyCopyText`）优先仅提取卡面 `Prose` 段的 `text` 与 `render` 最终可见正文（绝不混入前序过渡旁白、中间思考全文或工具调用行；仅在流式尚未产出最终正文时回退旁白文本）。

### 3. 前插边界收窄与流式卡片身份稳定

- **`knownProseStart` 收窄**：上一帧卡片起点记忆仅在“当前块为实质正文块，且当前累计卡片已包含至少 1 个实质正文块（`proseCount > 0`）”时生效。下拉加载历史（prepend）时既有 4 段正文分卡起点完全不变；流式阶段前导空 `reasoning` 补全文本时因 `proseCount == 0` 绝不触发粘性切卡。
- **流式卡片 key 与折叠状态跨阶段继承**：当流式阶段新变为可见的前导过程块并入已挂载的同轮卡片时，若新首块的 `partKey` 未出现在上一帧卡片 key 集合中，而同卡内后续块的 `partKey` 命中上一帧已挂载且尚未被本轮前序卡片占用的 key，则沿用该既有卡片 key；Android（`cardId`）与 iOS（`tool-group`）在“单条思考”与“多步轨迹胶囊”间共享同一折叠状态槽位，使流式期间无论前导思考补全还是首个工具抵达升级为多步胶囊，均不重播入场动画、不重置用户已展开的抽屉状态。

### 4. 失败工具摘要归入统一轨迹胶囊

`buildConversationPresentation`（Android）与 `chatPresentation`（iOS）将未被 `tool_call` 块代表的 `role == "tool"` `toolSummary` 消息合成为助手工具块载体时，载体消息本身的 `isError` 置为 `false` / `nil`；工具执行失败事实继续由 `summary.isError` 与 `toolResults[toolCallId]?.isError` 精确承载。同时分卡器对纯工具块载体不走助手级错误隔离分支，使返回非零退出码的命令留在当前卡的统一轨迹胶囊内并汇总为失败步骤状态。

### 5. 跨 Agent 多子轮次计时聚合、独立静默轮次边界与截断推理全文入口

- **多子轮次计时合一与流式子轮次间隙连续性（Pi / Claude Code / DSH）**：Pi、Claude Code、DSH 与 `ManagedSessionCore` 在单次用户提问的多次“LLM 调用 + 工具执行”循环中会产生多条原生子轮次 `TurnTiming` / `SessionTurnTiming`。Android 与 iOS 统一通过 `groupTurnTiming` 将同一张卡片覆盖的全部子轮次合并为单条总耗时（从最早 `startedAt` 至最晚结束时刻，任一子轮次未完结时整卡保持进行中；同 `messageId` 锚定多条子轮次时完整保留全部记录）。流式期间若当前活动子轮次（`durationMs == null`）尚未产出首个可见块，只要末尾助手卡尚无已完成计时、或该卡已包含工具活动/正在执行的工具，即把该未绑定活动计时并入尾卡，消除子轮次切换窗口在“已完成耗时”与“已运行读秒”之间的闪烁跳变。
- **无用户气泡分隔的独立后台轮次切卡（Orbis Bot 定时任务 / 连接器静默唤醒 / 后台通知）**：当 Orbis Bot 通过 `silentUserBubble: true`（定时任务、连接器静默触发）或 `bot-notice:` 连续产出多轮无 `role == "user"` 分隔的助手回复时，Host 在每个独立静默轮次的首段助手消息（以及冷待机恢复 `buildSegmentedStandbyEntries` 中非用户前导轮次的首段切片）打上 `bot-turn:` 身份前缀（同轮后续 4 KiB 分段保持普通身份），同时双端投影层对“前序无工具纯正文轮次已完结、后续消息属于更晚的新 `turnId`”识别为独立轮次起点。分卡器据此将各次静默唤醒切为独立卡片与独立耗时（避免合并跨小时空闲时间），同时保证带工具接力的 Pi / Claude / DSH 多子轮次（无论是否开启过程展示）始终收敛为单张卡片，且不贴合未出字的静默后台空轮次（`[[SILENT]]`）。
- **超长推理截断的「查看完整内容」入口保留（ADR-0038 协同）**：`display-entries.ts` 回填条目级 `wireTruncation` 时优先标记可见 `text` 块再回退 `thinking` 块；iOS `ChatMessageRow` 在将 `thinking` 块抽离至顶部 `Process` 胶囊后，对截断标记落在非正文块上的源消息仍按去重后的源 `messageId` 渲染 `TruncatedMessageContent`，确保超长推理或混合消息始终可按需取回完整原文。

### 6. 工具前轻量旁白并入统一过程轨迹（`Commentary-in-Trace`，`4ace3f19`，2026-12-27）

- 通过反向 `O(N)` 扫描识别工具执行前的轻量过渡旁白（`<= 200` Unicode 标量、`<= 4` 非空行，且不含代码块、标题、表格、artifact、wire 截断或 `4 KiB` 溢出尾段），按时间序作为 `Commentary` 条目折入顶部唯一 `Process` 胶囊时间轴。
- 已折叠旁白不计入 `CHAT_CARD_PROSE_LIMIT` 外层卡片拆分预算，且在存在实质最终正文时从卡片级 `Copy Reply` 中排除。
- 在折叠态 `ChatActivityTrace` 副标题中实时透出最新旁白（覆盖工具前思考、执行中与工具间推理），并在最终正文开始流式或回合结束时立即收口；当 `showToolOutput` 为 `false` 时防止仅含工具的隐藏自治轮次跨轮泄漏孤立 `completedMessageIds`。

## Implementation

| 入口 | 职责 |
| --- | --- |
| [MessagePresentation.kt](../../android/app/src/main/java/com/orbising/orbis/MessagePresentation.kt) | Android 单轮单卡收敛、`knownProseStart`、流式卡片 key 继承、失败工具载体归一化及全卡单 `Process` + 单 `Prose` 聚合 |
| [MainActivity.kt](../../android/app/src/main/java/com/orbising/orbis/MainActivity.kt) / [HistoryTreePage.kt](../../android/app/src/main/java/com/orbising/orbis/HistoryTreePage.kt) | Android `AssistantTurnCard` 与 `ChatActivityTrace` 跨单思考/多步胶囊按 `cardId` 共享折叠状态，历史分支预览键对齐 |
| [Presentation.swift](../../ios/Orbis/Orbis/Presentation.swift) / [ChatMessageRow.swift](../../ios/Orbis/Orbis/ChatMessageRow.swift) | iOS `chatPresentation`、`chatRows`、`assistantCardSegments`、`replyCopyText` 与单思考/多步胶囊折叠状态对齐 |
| [chat-card-layout.json](../../ios/Orbis/Tests/Fixtures/chat-card-layout.json) | 跨端五后端打包一致性共用夹具（多步思考 + 开场白/进展正文 + 工具收敛为单卡） |
| [UnifiedChatCardTest.kt](../../android/app/src/test/java/com/orbising/orbis/UnifiedChatCardTest.kt) / [UnifiedChatCardTests.swift](../../ios/Orbis/Tests/UnifiedChatCardTests.swift) | 五后端打包单卡一致性、Codex 开场白多轮循环单胶囊、前导空思考流式补全零分裂与失败工具归并回归 |
| [ChatActivityTraceInstrumentedTest.kt](../../android/app/src/androidTest/java/com/orbising/orbis/ChatActivityTraceInstrumentedTest.kt) / [OrbisUITests.swift](../../ios/Orbis/UITests/OrbisUITests.swift) | Android 与 iOS 真视图层单胶囊（外层零独立“思考过程”条）、展开时间轴与完全隐藏回归 |

## Consequences

- **视觉噪音显著降低**：包含开场白、多轮思考与十余次命令调用的完整回复在双端稳定呈现为**一张**外层卡片与顶部**一个**“已完成 N 步操作”胶囊，不再产生重复 Agent 抬头卡片与散落的独立“思考过程”折叠条。
- **流式零跳变**：唯一过程胶囊固定锚定在卡片顶部槽位（正文上方），流式期间从“思考过程 / 思考中…”平滑演进为“已完成 N 步操作”，下方已输出的开场白正文不发生纵向跳位，也不会出现流式途中的临时分裂再合并。
- **超长正文虚拟化与按需读取保持不变**：连续超过 4 个实质正文块的超长输出仍按 `CHAT_CARD_PROSE_LIMIT` 分段虚拟化并保持历史前插边界稳定；工具完整输出与大参数继续走 ADR-0045 的按需读取抽屉。
