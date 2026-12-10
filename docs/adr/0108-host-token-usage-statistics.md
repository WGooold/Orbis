# ADR-0108：Host 端本地 Token 用量统计架构

- 日期：2026-12-06
- 状态：Accepted（已实现并验证）
- 关联：[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0070](0070-unified-design-and-interaction.md)、[ADR-0104](0104-host-memory-footprint-and-tray-resources.md)、[ADR-0106](0106-unified-cross-platform-agent-catalog.md)、[ADR-0107](0107-proactive-foreman-orbis-bot.md)、[ADR-0111](0111-project-scoped-multi-bot-and-directory-boundaries.md)

## 背景

Orbis Host 已在同一台电脑上统一承载多个编码 Agent（Claude Code、Codex、Pi、DeepSeek Harness、OpenCode、Kimi Code、Antigravity、OpenClaw、Hermes）。用户在日常多 Agent 协作中需要直观了解各 Agent 与模型的 Token 消耗、缓存命中率、估算费用及时间趋势。

参考 `cc-switch` 的用量统计架构，其核心价值在于**无需开启本地代理路由即可直接扫描各 CLI 的本地会话日志**完成精确统计，并提供时间范围筛选、汇总指标卡片、趋势图、活动热力图及分维度明细表。结合当前需求，首期仅在桌面端 Host 展示统计，不扩展 Relay/移动端 E2EE 协议，确保对既有客户端与 [ADR-0064](0064-protocol-compatibility.md) 零兼容风险。

## 决策

### 1. 范围与零代理本地日志扫描策略（`USAGE-01`）

- 首期仅覆盖桌面端 Host（`@orbis/host` 数据引擎 + `packages/windows-host` Qt6/QML 视图），不新增移动端协议帧或 Relay 转发字段。
- 直接以只读方式扫描各 Agent 的本地会话日志，不要求配置本地 API 代理：

| Agent 家族 | 数据来源路径 | 核心解析规则 |
|---|---|---|
| `orbisBot` | `<hostStateDir>/bot/home/sessions/**/*.jsonl` 与 `<hostStateDir>/bots/*/home/sessions/**/*.jsonl`（兼容 `<hostStateDir>/bot-home/sessions`，每次同步动态枚举多项目 Bot 目录） | 提取内置 Pi Core（`JsonlSessionRepo` v4）写入的 `type === "message"` 且 `message.role === "assistant"` 中的 `message.usage`（`input`、`output`、`cacheRead`、`cacheWrite`、`cost.total`、`responseModel`/`model`），独立归属为 `Orbis Bot`；其派发的底层编码 Worker 会话则由各编码 Agent 自身日志统计，零双算、零漏算。 |
| `claude` | `~/.claude/projects/**/*.jsonl`（深度覆盖 `subagents/workflows/wf_*`） | 提取 `type === "assistant"` 且含 `message.usage` 的记录；按 `message.id` 去重，终态（含 `stop_reason`）优先于流式半截分片，支持 16MB 分块增量续读超大日志及嵌套 `cache_creation` 计数。 |
| `codex` | `~/.codex/sessions/**/*.jsonl(.zst)` 与 `archived_sessions/**/*.jsonl(.zst)`（受 `CODEX_HOME` 影响，同目录普通形态与 `.zst` 自动去重） | 追踪 `turn_context`、`thread_settings_applied` 与 `token_count` 模型切换；按限额桶签名去重后优先采用 `last_token_usage`（缺失时回退累计高水位差值），兼容顶层 `token_usage_record` 远程压缩记录；将 `cached_input_tokens` 与 `cache_write_input_tokens` 从 `input_tokens` 拆出，去重主键绑定去掉 `.zst` 的逻辑线程标识，确保压缩/解压/归档不双算。 |
| `pi` | `~/.pi/agent/sessions/**/*.jsonl`（受 `PI_CODING_AGENT_DIR` 影响） | 提取 `type === "message"` 且 `message.role === "assistant"` 中的 `message.usage`（`input`、`output`、`cacheRead`、`cacheWrite`、`cost.total`、`responseModel`/`model`）。 |
| `dsh` | `$DSH_HOME/sessions/*/*/session.*.jsonl(.zstd)`（默认 `~/.dsh/sessions`，覆盖 Web 与 Desktop） | 对 `.zstd` 文件按 zstd 帧魔数（`0xFD2FB528`）记录帧尾游标增量解压新增帧并容忍尾部半帧；解析 `assistant/message` 事件的 `data.usage` 与 `data.message.source.model`。 |
| `opencode` | `$OPENCODE_DB` 或 `$XDG_DATA_HOME/opencode/opencode.db`（默认 `~/.local/share/opencode/opencode.db`） | 使用 Node 22 内置 `node:sqlite` 只读查询，同时兼容 V1（`message.data.role`）与 V2（`session_message.type` 列）及混合共存去重，仅导入已终态（`time.completed` 或 compaction `completed`/`failed`）记录，提取 `input`、`output + reasoning`、`cache.read`、`cache.write`、`model` 与 `cost`。 |
| `kimiCode` | `$KIMI_CODE_HOME/sessions/*/*/agents/*/wire.jsonl`（默认 `~/.kimi-code/sessions`，兼容旧 `~/.kimi/sessions`） | 通过 `llm.request`（`kind === "loop"`）与 `step.begin`/`step.end` 索引还原主代理与子代理的真实请求模型（排除合成占位 `agent-loop`），解析主代理助手消息与子代理 `step.end` 中的 `inputOther`、`output`、`inputCacheRead`、`inputCacheCreation`。 |
| `agy` | `~/.gemini/antigravity-cli/brain`、`~/.gemini/antigravity/brain` 及 Orbis 托管 Profile 下的 `<session>/.system_generated/logs/transcript_full.jsonl` | 按 `step_index` 取最新记录，追踪 `USER_INPUT` 中的 `Model Selection` 切换并归一化显示名，仅导入 `type === "PLANNER_RESPONSE"` 且 `status === "DONE"` 的已完成步，提取 `input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_write_tokens`。 |

- `openclaw` 与 `hermes` 当前本地不落盘统一的 Token 账本，归入不支持列表，在界面 info 面板中如实标注。

### 2. 统一 Token 语义与内置费用估算（`USAGE-02`）

所有来源统一归一化为**互斥的新增输入（fresh-input）语义**：

- `inputTokens`：不含缓存的新增输入 Token
- `outputTokens`：输出 Token（含 OpenCode 的 `reasoning` Token）
- `cacheReadTokens`：提示词缓存命中 Token
- `cacheCreationTokens`：提示词缓存写入 Token
- `totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens`
- `cacheHitRate = cacheReadTokens / (inputTokens + cacheCreationTokens + cacheReadTokens)`（分母为 0 时为 `0`）

费用估算采用内置模型单价表（`packages/host/src/token-usage-pricing.ts`），对模型名称做小写归一化、供应商与云厂商前缀剥离（如 `anthropic/`、`global.anthropic.`）、`@` 档位转换及日期/推理档位后缀回退匹配。若会话日志自带正数 `cost`（如 Pi、OpenCode）且内置表未命中，则回退使用日志上报费用；仍无法匹配定价的模型标记 `priced = false`，界面显示「未定价」；内置定价表扩充时在库初始化阶段自动对历史 `priced = 0` 记录执行补算回填。

### 3. 本地 SQLite 增量持久化与独立后台通道（`USAGE-03`）

- 复用 Node 22 内置 `node:sqlite`（`DatabaseSync`，WAL 模式）与 `node:zlib`（`zstdDecompressSync`），在 `<hostStateDir>/token-usage.db` 维护两张表：
  - `usage_records`：以全局唯一 `request_id` 为主键存储归一化单条请求记录与终态标记 `is_final`，建 `(timestamp_ms)` 与 `(agent_kind, timestamp_ms)` 索引。
  - `usage_file_cursors`：记录各日志文件的 `(file_path, agent_kind, mtime_ms, file_size, byte_offset)`；文件未变时直接跳过，追加写入时按字节/帧断点增量读取，截断或重写时自动回退重扫。
- `DesktopRuntime.close()` 在桥接退出时显式关闭 `TokenUsageStore` SQLite 连接。
- 在 `packages/host/src/desktop-command-lanes.ts` 中新增独立 `usage` 通道承载 `usage.read` 与 `usage.sync`，并在 `HostController::isBackgroundRequest()` 中声明为后台请求，确保日志扫描完全脱离 Qt 主线程且不阻塞 `resources.read`、`extensions.read`、Bot 或启停控制。

### 4. Desktop Bridge RPC 契约与本地日历对齐（`USAGE-04`）

- `usage.read`：参数 `{ range, agent, model, sync, forceSync }`，按需执行增量同步后返回聚合快照。
- `usage.sync`：参数 `{ range, agent, model, force }`，执行本地日志扫描并返回最新聚合快照。
- 快照结构包含：`range`（`today` / `24h` / `7d` / `14d` / `30d` / `all`）、`agent`、`model`、`lastSyncedAt`、`syncDurationMs`、`filesScanned`、`recordsImported`、`summary`、`availableAgents`、`availableModels`、`trend`（`today`/`24h` 按小时分桶，其余按本地自然日历分桶，避免夏令时跨日偏移）、`heatmap`（近 24 周每日活跃度 0–4 级）、`byAgent`、`byModel`、`recentRequests`（最近 50 条）、`supportedAgents`、`unsupportedAgents`。

### 5. Host 桌面端 UI 规范（`USAGE-05`）

- 严格遵循 [ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md) 与 [ADR-0070](0070-unified-design-and-interaction.md) 的拟态视觉令牌（`Card`、`Surface`、`ActionButton`、`AgentMark`、`SymbolIcon`、`Theme`），全界面（含 Canvas 坐标文字）字号不小于 `12px`，禁用感叹号、emoji 与敬称「您」，数据来源与不支持 Agent 说明收敛至页头低干扰 info 面板。
- 将 `page 8`（「用量」）收归 `Agent`（`page 2`）二级页（与 `Skill 与 MCP` 平级，不占用左侧一级侧边栏），由 Agent 页顶部「用量统计」按钮进入、页头「返回 Agent」按钮返回，且处于用量子页时侧边栏保持高亮 `Agent`；保持筛选状态（时间范围、Agent、模型、指标与明细页签）跨页面切换不丢失；切入该页时优先秒开本地 SQLite 缓存并按冷却间隔触发增量同步，页面可见期间每 60 秒自动增量刷新。
- 页面层次：顶部统一筛选与同步控制卡（第一行 6 档内凹分段轨道 + 同步时间 / info / 立即同步；第二行 Agent 与带实时搜索的模型下拉选择器 + 一键重置筛选）→ 4 张核心汇总卡片（总消耗 Tokens 含可展开 4 色比例条分项、估算费用、请求次数、缓存命中率）→ 使用趋势图（支持 Tokens / 费用 / 请求 内凹分段切换与悬停提示）→ 近 24 周活动热力图 → 详细数据分栏（按 Agent / 按模型 / 最近请求，支持点击表格行快速下钻筛选）。

## 代码指针

- 模型定价与归一化：`packages/host/src/token-usage-pricing.ts`
- 日志扫描、SQLite 持久化与聚合：`packages/host/src/token-usage.ts`
- 单元测试：`packages/host/src/token-usage.test.ts`
- 桌面桥接与通道隔离：`packages/host/src/desktop-command-lanes.ts`、`packages/host/src/desktop-runtime.ts`、`packages/host/src/desktop-bridge.ts`
- Qt6 控制器与桌面视图：`packages/windows-host/src/HostController.h`、`packages/windows-host/src/HostController.cpp`、`packages/windows-host/src/qml/TokenUsagePane.qml`、`packages/windows-host/src/qml/Main.qml`
- 桌面集成测试：`packages/windows-host/src/tests/TokenUsageDesktopTest.cpp`
