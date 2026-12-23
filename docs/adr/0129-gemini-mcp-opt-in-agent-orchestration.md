# ADR-0129：Gemini MCP 可选开启的本机 Agent 编排调度能力

日期：2026-12-22（America/Los_Angeles）

Status: accepted

关联：[ADR-0107](0107-proactive-foreman-orbis-bot.md)、[ADR-0114](0114-bot-autonomous-control-and-workbench-decoupling.md)、[ADR-0116](0116-bot-prompt-assembly-and-targeted-memory-architecture.md)、[ADR-0120](0120-lightweight-remote-desktop-and-mcp.md)、[ADR-0126](0126-multi-account-automatic-subscription-switching.md)、[ADR-0127](0127-freefall-aligned-desktop-control-mcp.md)。

## Context

当用户通过 Gemini MCP（端到端加密 TLS 隧道 `/mcp`）直连本机 Orbis Host 时，Gemini 本身即可扮演用户的外部总管（Foreman）。此前 Gemini MCP 仅暴露基础文件、Shell 命令与桌面 GUI 操控工具，无法直接像 Orbis Bot 一样查询本机编码 Agent（Claude Code、Codex、Pi、DeepSeek、OpenCode、Antigravity、Hermes 等）的订阅配额、在隔离 Git Worktree 中拉起与编排多 Agent 协作，或把派发任务同步至桌面与手机端 Orbis 工作台；同时，部分用户仅希望将 Gemini MCP 作为轻量文件/命令行执行器，不希望默认暴露 20+ 编排工具或允许远程拉起编码会话。

## Decision

1. **用户可选独立开关与持久化（默认关闭，按需开启）**：
   - 在 `GeminiMcpStatus` 与桌面端「Gemini MCP」页面新增独立开关 `agentOrchestrationEnabled`（「Agent 编排调度」，默认 `false`），持久化于 `<stateDir>/gemini-mcp/policy.json`（`0o600` 原子写入）并与桌面端 `HostController` 双向同步，重启自动恢复，切换无需断开 TLS 隧道或重新配对 OAuth 客户端。
   - 关闭时：`tools/list` 仅返回原有 20 个基础文件/命令/桌面工具，`initialize.instructions` 不注入编排提示词，防止额外上下文开销；若客户端调用编排工具，明确返回未开启提示。
   - 开启时：`tools/list` 动态追加 **7 个高内聚 `agent_*` 编排工具**（由内置 Bot 的 25 个细粒度原语按外部请求-响应型 MCP 客户端心智收敛而成，完整携带 MCP `annotations`，且首句严禁句内 `.` 截断以兼容宿主延迟工具目录索引），并通过**三重渠道确定性注入工作流 SOP**：（1）写入 `initialize.instructions`（兼容读取服务端指令的客户端），（2）暴露标准 MCP `prompts/list` + `prompts/get`（`agent_orchestration_sop`），（3）在每次 `agent_radar` 调用及 `initialize` / 10 分钟空闲后的首次非 `radar` 工具返回值中自动附带精简 [ADR-0116](0116-bot-prompt-assembly-and-targeted-memory-architecture.md) `playbook` 准则与每步返回值 `nextStep` 状态机路标（兼容多会话共享单一 `/mcp` 隧道及 Gemini App 等延迟展开工具的宿主）。

2. **7 个高内聚 `agent_*` 工具收敛与 `BotFleetManager` / `BotManager` 内核解耦**：
   - 将 25 个细粒度操作零能力损失地收敛为 **7 个生命周期聚合工具**（可选 `botId` 默认指向 `default` 工作台，排除与外部客户端自身记忆/会话冲突的私有 `MEMORY.md` / `propose_decision` / 定时唤醒工具）：
     1. `agent_radar`：**一调预检与首调 SOP 注入**——单次往返并行聚合实时工作台（`lookAround`）、待审批项、活跃 Git 仓库、本机分身列表、目标仓库 `AGENTS.md` / `CLAUDE.md` 开发规范、目标 Agent 原生模型/思考档位/权限目录与实时主备订阅配额。
     2. `agent_dispatch`：**单工人派发与一调多 Agent 协作编队**——既支持单隔离 Git Worktree 工人派发，也支持 `workers: [...]` 数组按 `dependsOnNodes` 拓扑排序一次性拉起「实现 + 跨家族只读独立审查（自动绑定上游隔离 Worktree `cwd`）」「并行方案对比」或 DAG 流水线。
     3. `agent_wait`：**专为请求-响应型 MCP 客户端设计的零轮询等待（`<=45s` 安全网关窗口）**——直接订阅 `BotManager` 状态流，在目标工人进入 `completed`、`failed` 或 `needs_you` 时毫秒级立即返回最新摘要、`diffStat`、待审批请求与 `nextStep` 指引；窗口到点未完时正常返回 `status: "still_running"` 心跳提示续等，杜绝网关断连与 `sleep` 轮询。
     4. `agent_inspect`：**会话记录 + 工作树实时 Unified Git Diff 联合检视与跨 Agent 历史检索**——给定工人 `itemId` 时默认一次返回近期对话记录与工作树 `git status` / `git diff HEAD`，无需额外调用 Shell。
     5. `agent_interact`：**追问返工与审批/提问响应**——统一承载 `send`（自动恢复同工作树会话连续性）与 `resolve_approval`。
     6. `agent_manage`：**生命周期、工作树清理、外部会话纳管与确认后切号**——统一承载 `stop`、`cleanup_worktree`、`settings`、`retry_config`、`watch_session`、`unwatch_session`、`resume_session`、`archive_sessions` / `unarchive_sessions`、`organize_workbench` 与 `switch_account`。
     7. `agent_ask_bot`：**咨询本机已启用的专业分身 Bot**。
   - **内置 Bot 启停解耦与双总管防串扰**：
     - 即使本机 Orbis Bot 处于停用状态（`orbis-bot.json` `enabled = false`），只要用户开启了 Gemini MCP 的 `agentOrchestrationEnabled`，工作台派工、隔离 Git Worktree、状态流转、`dependsOn` 自动接力与手机端工作台实时同步均可独立运行；若中途关闭开关，已启动的在途外部工人仍安全收敛落盘。
     - 当本机 Orbis Bot 同样处于开启状态时，由 Gemini MCP 派发或续派的工人标记 `orchestrator = "gemini_mcp"`：工人回合结束或触发审批时正常更新工作台与唤醒 `agent_wait`，但**不触发** `submitForemanPrompt` 后台唤醒内置 Bot 大模型，杜绝双总管争抢与意外 Token 消耗。
   - **管理员模式进程路由隔离**：即使 Gemini MCP 开启了系统管理员权限（`AdminWorker` 独立提权子进程），所有 Agent 编排工具始终在持有用户登录态、供应商凭据与手机同步链路的 Host 主进程内执行。

3. **端到端 UI 来源标识、状态联动与专属实时任务面板**：
   - **协议透传与工作台来源微标（桌面端 + Android + iOS）**：在 `BotDispatchItemSchema` 新增可选 `orchestrator: "bot" | "gemini_mcp"` 并跨重启持久化；桌面端 `OrbisBotPane`（工作台卡片、协作拓扑组、顶部待确认决策坞与原会话 Diff 预览弹窗）以及 iOS / Android 工作台卡片均对外部编排任务展示轻量的 **`Gemini MCP`** 来源标识。
   - **内置 Bot 关闭时的全局活跃感知**：当内置 Orbis Bot 未启用（`enabled = false`），但存在由 Gemini MCP 调度的运行中或待审批（`needs_you`）工人时，`BotManager` 快照状态、桌面端左侧边栏入口与顶栏状态、以及 iOS / Android 抽屉与顶栏分身状态均如实点亮 `running` / `needs_you`（如「`1 项进行中 · MCP`」「`1 个等待审批 · MCP`」），空闲后再回到 `offline`（「未启用」），消除审批盲区。
   - **桌面端「Gemini MCP」页实时编排任务面板（`geminiMcpOrchestrationCard`）**：开启编排或存在外部编排记录时，在「Gemini MCP」页面直接呈现「MCP 编排任务」实时卡片（汇总待确认/执行中计数、Agent 图标、分支、`+N / -M` Diff 与进度摘要），支持一键跳转工作台确认审批或直达对应工人的原会话与改动 Diff 预览。

## 代码指针

- 协议模型扩展（`BotItemOrchestratorSchema` / `BotDispatchItemSchema`）：`packages/protocol/src/host-bot.ts`
- Gemini MCP 编排工具定义、Schema、MCP `annotations` 与 `BotFleetManager` 桥接：`packages/host/src/gemini-mcp/agent-orchestration-tools.ts`
- Gemini MCP 策略持久化、动态 `tools/list` / `initialize` 与进程内路由：`packages/host/src/gemini-mcp/service.ts`、`packages/host/src/gemini-mcp/http-handler.ts`、`packages/host/src/gemini-mcp/mcp-tools.ts`
- 工作台外部编排生命周期解耦、`orchestrator` 归属隔离、事件驱动 `waitWorkers` 与跨符号链接会话/Diff 预览：`packages/host/src/bot-manager.ts`、`packages/host/src/bot-fleet.ts`、`packages/host/src/bot-history.ts`、`packages/host/src/host-service.ts`
- Host 桌面运行时、桥接命令通道与 Qt 6.8 QML UI（开关、实时编排任务面板、侧边栏联动与工作台来源微标）：`packages/host/src/desktop-runtime.ts`、`packages/host/src/desktop-bridge.ts`、`packages/host/src/desktop-command-lanes.ts`、`packages/windows-host/src/HostController.h`、`packages/windows-host/src/HostController.cpp`、`packages/windows-host/src/qml/Main.qml`、`packages/windows-host/src/qml/OrbisBotPane.qml`
- 移动端（Android / iOS）工作台来源标识与启停状态联动：`android/app/src/main/java/com/orbising/orbis/HostBot.kt`、`android/app/src/main/java/com/orbising/orbis/OrbisBotViews.kt`、`ios/Orbis/Orbis/HostBot.swift`、`ios/Orbis/Orbis/OrbisBotViews.swift`

## Verification

- 编排开关默认关闭、`policy.json` 持久化、内置 Bot 关闭下的完整隔离 Worktree 派工 / `wait_workers` 事件唤醒 / `resolve_approval` / diff 统计 / 清理、内置 Bot 开启下的零误唤醒隔离及 `AdminWorker` 提权模式进程内路由单测：`packages/host/src/gemini-mcp/agent-orchestration.test.ts`
- Gemini MCP 既有 TLS / OAuth / 桌面工具与命令通道回归：`packages/host/src/gemini-mcp/gemini-mcp.test.ts`、`packages/host/src/gemini-mcp/desktop-mcp.test.ts`、`packages/host/src/desktop-command-lanes.test.ts`、`packages/host/src/desktop-runtime.test.ts`
- Qt 6.8 桌面端「Gemini MCP → Agent 编排调度」开关交互与持久化回归：`packages/windows-host/src/tests/OrbisBotDesktopTest.cpp`
