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
   - 开启时：`tools/list` 动态追加 25 个 Agent 编排工具（完整携带 MCP `annotations` 只读/破坏性提示），`initialize.instructions` 按 [ADR-0116](0116-bot-prompt-assembly-and-targeted-memory-architecture.md) 追加精简 `When X -> Do Y` 编排指引。

2. **复用 `BotFleetManager` / `BotManager` 工作台内核并解耦内置 Bot 开关与唤醒**：
   - 暴露 25 个正交编排原语：`list_workspaces`、`read_project_guide`、`look_around`、`search_history`、`read_session`、`set_sessions_archived`、`query_subscription_quota`、`switch_subscription_account`、`list_workbench`、`manage_workbench`、`watch_session`、`unwatch_session`、`resume_session`、`worker_launch_options`、`worker_settings`、`dispatch_worker`、`wait_workers`、`retry_worker_configuration`、`send_to_worker`、`stop_worker`、`cleanup_worktree`、`list_approvals`、`resolve_approval`、`list_bots`、`ask_bot`（可选 `botId` 默认指向 `default` 工作台，且刻意排除与客户端自身记忆/会话机制冲突的 Bot 私有 `MEMORY.md` / `propose_decision` / 定时唤醒工具）。
   - **专为外部请求-响应型 MCP 客户端设计的零轮询等待原语 `wait_workers`**：直接订阅 `BotManager` 状态流，在目标工人进入 `completed`、`failed` 或 `needs_you`（待审批/工人提问）时毫秒级立即返回最新摘要、Git diff 统计与待处理请求，消除 `run_command("sleep ...")` 轮询。
   - **内置 Bot 启停解耦与双总管防串扰**：
     - 即使本机 Orbis Bot 处于停用状态（`orbis-bot.json` `enabled = false`），只要用户开启了 Gemini MCP 的 `agentOrchestrationEnabled`，工作台派工、隔离 Git Worktree、状态流转、`dependsOn` 自动接力与手机端工作台实时同步均可独立运行（同时保持内置 Bot 定时巡检、Cron 与 IM 连接器不启动、零额外模型消耗）。
     - 当本机 Orbis Bot 同样处于开启状态时，由 Gemini MCP 派发或续派的工人标记 `orchestrator = "gemini_mcp"`：工人回合结束或触发审批时正常更新工作台与唤醒 `wait_workers`，但**不触发** `submitForemanPrompt` 后台唤醒内置 Bot 大模型，杜绝双总管争抢与意外 Token 消耗。
   - **管理员模式进程路由隔离**：即使 Gemini MCP 开启了系统管理员权限（`AdminWorker` 独立提权子进程），所有 Agent 编排工具始终在持有用户登录态、供应商凭据与手机同步链路的 Host 主进程内执行。

## 代码指针

- Gemini MCP 编排工具定义、Schema、MCP `annotations` 与 `BotFleetManager` 桥接：`packages/host/src/gemini-mcp/agent-orchestration-tools.ts`
- Gemini MCP 策略持久化、动态 `tools/list` / `initialize` 与进程内路由：`packages/host/src/gemini-mcp/service.ts`、`packages/host/src/gemini-mcp/http-handler.ts`、`packages/host/src/gemini-mcp/mcp-tools.ts`
- 工作台外部编排生命周期解耦、`orchestrator` 归属隔离与事件驱动 `waitWorkers`：`packages/host/src/bot-manager.ts`、`packages/host/src/bot-fleet.ts`
- Host 桌面运行时、桥接命令通道与 Qt 6.8 QML「Gemini MCP」开关界面：`packages/host/src/desktop-runtime.ts`、`packages/host/src/desktop-bridge.ts`、`packages/host/src/desktop-command-lanes.ts`、`packages/windows-host/src/HostController.h`、`packages/windows-host/src/HostController.cpp`、`packages/windows-host/src/qml/Main.qml`

## Verification

- 编排开关默认关闭、`policy.json` 持久化、内置 Bot 关闭下的完整隔离 Worktree 派工 / `wait_workers` 事件唤醒 / `resolve_approval` / diff 统计 / 清理、内置 Bot 开启下的零误唤醒隔离及 `AdminWorker` 提权模式进程内路由单测：`packages/host/src/gemini-mcp/agent-orchestration.test.ts`
- Gemini MCP 既有 TLS / OAuth / 桌面工具与命令通道回归：`packages/host/src/gemini-mcp/gemini-mcp.test.ts`、`packages/host/src/gemini-mcp/desktop-mcp.test.ts`、`packages/host/src/desktop-command-lanes.test.ts`、`packages/host/src/desktop-runtime.test.ts`
- Qt 6.8 桌面端「Gemini MCP → Agent 编排调度」开关交互与持久化回归：`packages/windows-host/src/tests/OrbisBotDesktopTest.cpp`
