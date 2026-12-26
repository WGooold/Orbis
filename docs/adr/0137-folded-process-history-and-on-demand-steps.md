# ADR-0137：历史同步折叠过程区间摘要化与展开时按需读取步骤

日期：2026-12-25（Asia/Taipei）

Status: accepted

关联：在 [ADR-0136](0136-single-card-turn-and-unified-process-capsule.md) 单轮单卡与顶部唯一过程胶囊的基础上消除展示粒度与分页粒度的错配；沿用 [ADR-0013](0013-bounded-session-sync-and-shared-tree-ingestion.md) 的有界分页与共享树摄取、[ADR-0035](0035-incremental-session-reconcile.md) 的预处理缓存、[ADR-0045](0045-tool-summaries-and-on-demand-content.md) 的摘要优先与按需读取，以及 [ADR-0064](0064-protocol-compatibility.md) 的双向协议兼容。

## Context

[ADR-0136](0136-single-card-turn-and-unified-process-capsule.md) 在展示层将单轮回复的全部思考（`thinking`）与工具调用（`tool_call` / `toolSummary`）收敛进卡片顶部的单个默认折叠胶囊（如「已完成 80 步操作」），使视觉密度大幅降低。然而底层的会话历史同步（`session.sync` `preview` / `history`）与客户端本地分页读取仍按**原始 canonical `RemoteSessionEntry` 条数（默认 30 条）与线路字节上限（目标 32 KiB / 硬上限 64 KiB）**切片：

1. **一轮多步任务耗尽数页额度**：在 Codex、Claude Code、Pi 或 Orbis Bot 的重度编码/排查轮次中，单轮往往包含 50–200 条纯过程条目（思考与工具调用/结果）。虽然过程胶囊在界面上收起为一行，但首屏 `preview` 仅能覆盖最新一轮的尾部 30 步（甚至连该轮的用户提问与开场白都未加载）；用户向上拉动加载更早消息时，每次上拉只把胶囊数字从「已完成 28 步」推进到「55 步」「82 步」，需要连续上拉五六次才能翻过一轮折叠胶囊看到上一条对话。
2. **默认折叠步骤占用绝大部分同步带宽**：绝大多数情况下，用户向上翻阅历史只关注各轮的用户提问与助手正文结论，极少逐一点开十轮之前的百步工具明细；全量同步历史过程条目既浪费无线带宽与 RTT，又挤占自动预取（`SessionHistoryPrefetch` 60 条 / 128 KiB）窗口。
3. **直接删改 canonical 条目会破坏父链与缓存一致性**：Android（`SessionGraphStore`）与 iOS（`SessionHistoryDatabase`）均通过不可变 `entryId -> parentId` 边（`session_entry_edges` / `entry_edges`）验证分支连续性、计算 `verified_depth` / `coverage` 并检测缺口触发 `catchup`。若直接丢弃中间条目而不建立显式桥接，会被客户端判定为 `missing_parent` 缺口并触发死循环补齐；若篡改后续条目的 `parentId`，则违反 canonical 条目不可变契约并在后续按需加载真实步骤时引发 `entry_conflict` / `canonical_entry_modified`。

## Decision

### 1. 首尾书签保留（Bookends）+ 有向折叠桥接摘要（`SessionFoldedProcessSpan`）

当一段连续的纯过程区间 `path[first .. last]`（仅包含非截断 `thinking`、`tool_call`、`role == "tool"` `toolSummary` 或不可显示元数据条目，不含用户消息、实质正文 `text` / `render` / `artifact`、助手级非工具错误、压缩窗口起点 `windowStart` 或独立静默轮次起点 `bot-turn:` / `bot-notice:`）长度 $\ge 4$（即中间至少可省略 2 条内部条目）且实际包含至少 2 个过程项时，`selectPreparedSessionSync`（在 `request.processFold === "fold"` 下）采用**首尾书签保留**策略：

- **首尾真实条目原样保留**：区间首条 `p_first = path[first]` 与区间尾条 `p_last = path[last]` 的原始 `RemoteSessionEntry` 及对应 `DisplayEntry` **一字不改**地放入 `snapshot.entries` 与 `snapshot.display.entries`（共占 2 个条目槽位）。
- **中间条目省略并生成精确聚合摘要**：中间条目 `path[first + 1 .. last - 1]` 不随本次分页下发，而是生成一条挂载于 `anchorEntryId = p_last.entryId`、指向 `parentEntryId = p_first.entryId`（最旧省略条目为 `firstEntryId = path[first + 1].entryId`）的 `SessionFoldedProcessSpan`（放入 `snapshot.foldedSpans`）：
  - `entryCount`：省略的内部 canonical 条目数；
  - `toolCount` / `breakdown`：按 `toolCallId` 去重且剔除已在首尾书签 `p_first` / `p_last` 上出现的跨边界 `toolCallId` 后的真实新增工具步数与九类工具语义分类计数（`read` / `edit` / `write` / `search` / `list` / `command` / `web` / `subagent` / `other`），保证客户端「首尾已加载项 + 折叠摘要项」相加后与全量展开态**逐字、逐步、逐分类完全一致**；
  - `thinkingCount`：省略区间内的非空思考块数；
  - `failed` / `durationMs`：省略区间内的工具失败标记与新增工具耗时（含跨边界 `toolResult` 落在省略区间内时的状态与耗时补差）；
  - `turnIds`：省略区间内锚定的最早与最晚子轮次计时 ID（至多 2 个，对应 `RuntimeTurnTiming` 一并随页附带），确保跨子轮次总耗时 `groupTurnTiming` 与文件变更卡片锚定在折叠态下零偏差。

这一书签桥接结构天然满足五项核心图不变量：

1. **零条目篡改与零冲突升级**：所有下发的 `RemoteSessionEntry` 与 `DisplayEntry` 均为原生真值，后续按需展开写入中间条目时无需覆盖或删除任何既有条目。
2. **翻页游标零特判推进**：页首最旧条目恒为 `p_first`，其 `parentId` 指向真实前驱 `e_{first-1}`（或会话根 `null`），客户端 `oldestEntryId` / `beforeEntryId` 与 `hasOlder` 无需任何特判即精确推进到下一轮，杜绝重复折叠或游标停滞。
3. **跨度端点同页原子落盘**：`p_first` 与 `p_last` 恒在同一批 `session.snapshot` 事务内成对选入与修剪（`SessionSyncTasks` `historyWindow` 超限裁剪时若触及 `p_first` 则将整对书签一并裁出），绝不产生悬空桥接。
4. **卡片身份与展开状态稳定**：卡片首条消息（开场白 `a_0` 或首书签 `p_first`）在展开前后始终不变，Android `cardId` 与 iOS `row.id` 折叠状态槽位在中间步骤插入时保持稳定，不重播动画、不发生滚动跳位。
5. **已缓存步骤自动优先**：客户端图遍历（`effectiveParentId`）优先沿本地已存在的真实 `entry.parentId` 回溯，仅当直接父节点尚未落盘时才启用 `foldedSpans[entryId].parentEntryId` 桥接；因此一旦某轮步骤已在本地缓存（例如刚流式执行完的轮次或曾展开过的轮次），离线与重连后均自动直接展示完整步骤。

### 2. 展开胶囊时按需拉取中间步骤（`session.process.read` → `session.process.page`）

客户端默认渲染折叠胶囊抬头（如「已完成 84 步操作 · 读 32 文件 · 搜 21 处 · 跑 15 命令  19.2s」）。仅当用户点击展开包含未加载 `FoldedSummary` 的胶囊时，按需触发步骤读取：

1. **本地缓存优先**：先在本地 SQLite（`SessionGraphStore` / `SessionHistoryWorker`）检查 `anchorEntryId.parentId` 至 `parentEntryId` 的真实链条是否已完整存在；若已命中本地缓存，直接投影并原地替换折叠占位行，零网络请求。
2. **独立按需读取通道**：本地未命中时发送只读命令 `session.process.read`（携带 `requestId`、`sessionId`、`anchorEntryId`、`firstEntryId`、`targetLeafId`），由 Host 复用各后端统一的 `SessionSyncPreparer`（`range: "history"`, `beforeEntryId: anchorEntryId`, `stopAtEntryId: firstEntryId`, `processFold: "expand"`）单点切片并以私享事件 `session.process.page` 回传请求设备。
   - 全部 16 种后端（Codex、Codex Desktop、Claude Code、Pi、DSH、DSH Desktop、Antigravity CLI/Desktop、Gemini Web、Kimi Code/Desktop、OpenCode、OpenClaw、Hermes 与 Orbis Bot 全引擎）零后端特判统一生效。
   - 该通道独立于聊天顶部下拉的 `SessionSyncTasks` 与 `SessionHistoryPrefetch`，不改写 `oldestEntryId` / `hasOlder` / `historyPageRevision`，不阻塞也不取消正在进行的顶部历史翻页。
3. **超大区间分页闭合（`remainingSpan`）**：若单轮包含数百步过程且超出单页 `SESSION_SYNC_TARGET_PAGE_BYTES`（32 KiB / 硬上限 64 KiB），`session.process.page` 先返回最新一段真实步骤，并自动附带锚定在该批最旧条目 `entries[0]` 上的剩余桥接摘要 `remainingSpan`（`entries[0] -> parentEntryId`）。客户端在单笔 SQLite 事务内写入该批步骤并更新 `folded_spans`，使任意中间态的父链始终 100% 闭合，并在已展开时间轴顶部继续自动/一键加载剩余步骤。
4. **工具详情二级按需读取保持不变**：展开后的每一步工具行均携带完整 `ToolSummary` 与 `ToolLocator`，点击查看具体命令输出或大参数时继续走 [ADR-0045](0045-tool-summaries-and-on-demand-content.md) 的 `session.tool.content.read`。

### 3. 双向协议与回环兼容（ADR-0064）

- **App ↔ Host 按连接能力协商**：Host 在既有的 `session.history.capabilities` 响应中新增可选字段 `processFold: "v1"`。
  - **旧 App + 新 Host**：旧 App 忽略 `processFold: "v1"` 且不会在 `session.sync` 中携带 `processFold` 字段，Host 原样返回未折叠的经典分页，行为 100% 不变。
  - **新 App + 旧 Host**：旧 Host 返回不含 `processFold` 的 `session.history.capabilities`，新 App 保持 `processFoldSupported = false`，绝不发送 `processFold`、`stopAtEntryId` 或 `session.process.read`。
  - **多设备并存**：新旧手机同时连接同一台 Host 时，实时 `session.patch` 保持未折叠的 `DISPLAY_PROJECTION_VERSION = 4` 原格式（升级不清空既有本地历史库），各自 `session.sync` 按请求是否声明 `processFold` 独立响应。
- **Host ↔ 本机 Pi 扩展回环协商**：新版 `@orbis/pi-extension` 在 loopback WebSocket upgrade 请求头携带 `X-Orbis-Process-Fold: 1`（Host 响应头同步回显）；若本机仍有未重启的旧版 Pi 进程连接在新 Host 上，`LoopbackServer` 自动在转发给该旧 Pi socket 前剥除 `processFold` 与 `stopAtEntryId` 并回退为经典分页，杜绝严格 schema 拒收。

## Consequences

- **首屏与单次上拉信息量提升一个数量级**：包含数十至上百步工具调用的多轮长会话中，首屏 `preview`（30 条预算）从原本「不足半轮」提升为直接呈现**最近 6–10 轮完整对话**；后台自动预取（60 条预算）可静默缓存 **15–20 轮完整对话**；用户每次上拉即可翻过数轮历史，彻底消除「步骤看起来收起来了却要拉很多次」的阻滞感。
- **折叠态信息零损、展开态完全可逆**：折叠胶囊的步数、分类统计、失败标红、总耗时、轮次耗时与文件变更卡片与全量加载态严格一致；点击展开后中间步骤按需落盘到客户端 SQLite，二次展开及离线查看零额外请求。
