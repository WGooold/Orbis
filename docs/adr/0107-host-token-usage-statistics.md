# ADR-0107：Host 端本地 Token 用量统计架构

- 日期：2026-12-05
- 状态：Accepted（已实现并验证）
- 关联：[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0070](0070-unified-design-and-interaction.md)、[ADR-0104](0104-host-memory-footprint-and-tray-resources.md)、[ADR-0106](0106-unified-cross-platform-agent-catalog.md)

## 背景

Orbis Host 已在同一台电脑上统一承载多个编码 Agent（Claude Code、Codex、Pi、DeepSeek Harness、OpenCode、Kimi Code、Antigravity、OpenClaw、Hermes）。用户在日常多 Agent 协作中需要直观了解各 Agent 与模型的 Token 消耗、缓存命中率、估算费用及时间趋势。

参考 `cc-switch` 的用量统计架构，其核心价值在于**无需开启本地代理路由即可直接扫描各 CLI 的本地会话日志**完成精确统计，并提供时间范围筛选、汇总指标卡片、趋势图、活动热力图及分维度明细表。结合当前需求，首期仅在桌面端 Host 展示统计，不扩展 Relay/移动端 E2EE 协议，确保对既有客户端与 [ADR-0064](0064-protocol-compatibility.md) 零兼容风险。

## 决策

### 1. 范围与零代理本地日志扫描策略（`USAGE-01`）

- 首期仅覆盖桌面端 Host（`@orbis/host` 数据引擎 + `packages/windows-host` Qt6/QML 视图），不新增移动端协议帧或 Relay 转发字段。
- 直接以只读方式增量扫描各 Agent 的本地会话日志，不要求配置本地 API 代理：

| Agent 家族 | 数据来源路径 | 核心解析规则 |
|---|---|---|
| `claude` | `~/.claude/projects/**/*.jsonl` | 提取 `type === "assistant"` 且含 `message.usage` 的记录；按 `message.id` 去重，优先保留含 `stop_reason` 或 `output_tokens` 更大的条目。 |
| `codex` | `~/.codex/sessions/**/*.jsonl` 与 `archived_sessions/**/*.jsonl`（受 `CODEX_HOME` 影响，覆盖 CLI 与 Desktop） | 追踪 `turn_context.payload.model`，对 `event_msg` 中 `token_count` 的 `total_token_usage` 计算相邻增量（或在缺失累计值时采用 `last_token_usage` / `token_usage_record`）；将 `cached_input_tokens` 从 `input_tokens` 扣除后归入 `cacheReadTokens`，避免重复计入新增输入。 |
| `pi` | `~/.pi/agent/sessions/**/*.jsonl` | 提取 `type === "message"` 且 `message.role === "assistant"` 中的 `message.usage`（`input`、`output`、`cacheRead`、`cacheWrite`、`cost.total`、`model`）。 |
| `dsh` | `$DSH_HOME/sessions/*/*/session.v4.jsonl(.zstd)`（默认 `~/.dsh/sessions`，覆盖 Web 与 Desktop） | 对 `.zstd` 文件按 zstd 帧魔数（`0xFD2FB528`）逐帧解压并容忍尾部半帧；解析 `assistant/message` 事件的 `data.usage`（`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens`）与 `data.message.source.model`。 |
| `opencode` | `~/.local/share/opencode/opencode.db` | 使用 Node 22 内置 `node:sqlite` 以只读方式查询，兼容 V1（`message`）与 V2（`session_message`）表结构，提取已完成助手消息的 `tokens`（`input`、`output + reasoning`、`cache.read`、`cache.write`）、`modelID`/`model.id` 与 `cost`。 |
| `kimiCode` | `~/.kimi/sessions/*/*/*/wire.jsonl`（覆盖 CLI 与 Desktop） | 解析主代理 `agent.message.appended` / `human.agent.message.appended` 助手消息及子代理 `context.append_loop_event`（`step.end`）中的 `inputOther`、`output`、`inputCacheRead`、`inputCacheCreation`。 |
| `agy` | `~/.gemini/antigravity/**/*.jsonl`（及会话转录文件） | 提取 `input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_creation_tokens` 与 `model`。 |

- `openclaw` 与 `hermes` 当前本地不落盘统一的 Token 账本，归入不支持列表，在界面 info 弹窗中如实标注。

### 2. 统一 Token 语义与内置费用估算（`USAGE-02`）

所有来源统一归一化为**互斥的新增输入（fresh-input）语义**：

- `inputTokens`：不含缓存的新增输入 Token
- `outputTokens`：输出 Token（含 OpenCode 的 `reasoning` Token）
- `cacheReadTokens`：提示词缓存命中 Token
- `cacheCreationTokens`：提示词缓存写入 Token
- `totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens`
- `cacheHitRate = cacheReadTokens / (inputTokens + cacheCreationTokens + cacheReadTokens)`（分母为 0 时为 `0`）

费用估算采用内置模型单价表（`packages/host/src/token-usage-pricing.ts`），对模型名称做小写归一化、供应商前缀剥离（如 `anthropic/`、`openai/`）及日期/推理档位后缀回退匹配。若会话日志自带正数 `cost`（如 Pi、OpenCode）且内置表未命中，则回退使用日志上报费用；仍无法匹配定价的模型标记 `priced = false`，界面显示「未定价」且不强行虚构费用。

### 3. 本地 SQLite 增量持久化与独立后台通道（`USAGE-03`）

- 复用 Node 22 内置 `node:sqlite`（`DatabaseSync`，WAL 模式）与 `node:zlib`（`zstdDecompressSync`），在 `<hostStateDir>/token-usage.db` 维护两张表：
  - `usage_records`：以全局唯一 `request_id` 为主键存储归一化单条请求记录，建 `(timestamp_ms)` 与 `(agent_kind, timestamp_ms)` 索引。
  - `usage_file_cursors`：记录各日志文件的 `(file_path, agent_kind, mtime_ms, file_size, byte_offset)`；文件未变时直接跳过，追加写入时仅读取增量区间，截断或重写时自动回退重扫。
- 在 `packages/host/src/desktop-command-lanes.ts` 中新增独立 `usage` 通道承载 `usage.read` 与 `usage.sync`，并在 `HostController::isBackgroundRequest()` 中声明为后台请求，确保日志扫描完全脱离 Qt 主线程且不阻塞 `resources.read`、`extensions.read`、Bot 或启停控制。
- 并发触发的 `usage.sync` 合并为单次在途扫描任务，防止重复 I/O。

### 4. Desktop Bridge RPC 契约（`USAGE-04`）

- `usage.read`：参数 `{ range, agent, model, sync, forceSync }`，按需执行增量同步后返回聚合快照。
- `usage.sync`：参数 `{ range, agent, model, force }`，执行本地日志扫描并返回最新聚合快照。
- 快照结构包含：`range`（`today` / `24h` / `7d` / `14d` / `30d` / `all`）、`agent`、`model`、`lastSyncedAt`、`syncDurationMs`、`filesScanned`、`recordsImported`、`summary`、`availableAgents`、`availableModels`、`trend`（`today`/`24h` 按小时分桶，其余按天分桶）、`heatmap`（近 24 周每日活跃度 0–4 级）、`byAgent`、`byModel`、`recentRequests`（最近 50 条）、`supportedAgents`、`unsupportedAgents`。

### 5. Host 桌面端 UI 规范（`USAGE-05`）

- 严格遵循 [ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md) 与 [ADR-0070](0070-unified-design-and-interaction.md) 的拟态视觉令牌（`Card`、`Surface`、`ActionButton`、`AgentMark`、`SymbolIcon`、`Theme`），字号不小于 `12px`，禁用感叹号、emoji 与敬称「您」，界面不堆砌解释性段落文案，数据来源与不支持 Agent 说明收敛至页头低干扰 info 弹窗。
- 在 `Main.qml` 侧边栏新增 `page 9`（「用量」），纳入 `sidebarPageOrder`；切入该页时触发一次增量同步，页面可见且窗口活跃期间每 60 秒自动刷新，离开页面或隐藏窗口时停止轮询。
- 页面层次：顶部筛选栏（时间范围 + Agent 筛选）→ 4 张核心汇总卡片（总消耗 Tokens 含输入/输出/缓存分项、估算费用、请求次数、缓存命中率）→ 使用趋势图（支持 Tokens / 费用 / 请求 指标切换与悬停提示）→ 近 24 周活动热力图 → 详细数据分栏（按 Agent / 按模型 / 最近请求）。

## 代码指针

- 模型定价与归一化：`packages/host/src/token-usage-pricing.ts`
- 日志扫描、SQLite 持久化与聚合：`packages/host/src/token-usage.ts`
- 单元测试：`packages/host/src/token-usage.test.ts`
- 桌面桥接与通道隔离：`packages/host/src/desktop-command-lanes.ts`、`packages/host/src/desktop-runtime.ts`、`packages/host/src/desktop-bridge.ts`
- Qt6 控制器与桌面视图：`packages/windows-host/src/HostController.h`、`packages/windows-host/src/HostController.cpp`、`packages/windows-host/src/qml/TokenUsagePane.qml`、`packages/windows-host/src/qml/Main.qml`
- 桌面集成测试：`packages/windows-host/src/tests/TokenUsageDesktopTest.cpp`
