# ADR-0131：第三方 Agent 双向实时同步扩展架构（ACP 共享会话与公有化 Loopback Bridge）

- 日期：2026-12-31（America/Los_Angeles）
- 状态：Accepted
- 关联：[ADR-0021](0021-codex-terminal-host-attachment.md)、[ADR-0025](0025-native-history-authority-and-versioned-caches.md)、[ADR-0032](0032-host-owned-agent-state-model.md)、[ADR-0033](0033-claude-code-tui-mods-integration.md)、[ADR-0038](0038-wire-payload-truncation.md)、[ADR-0045](0045-tool-summaries-and-on-demand-content.md)、[ADR-0049](0049-optimistic-send-and-source-reconciliation.md)、[ADR-0056](0056-agent-startup-readiness-and-consent.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0094](0094-host-agent-enablement.md)、[ADR-0097](0097-shared-backend-session-close-alignment.md)、[ADR-0099](0099-antigravity-cli-acp-integration.md)、[ADR-0106](0106-unified-cross-platform-agent-catalog.md)。

## 背景与目标

Orbis 已内置 10 个品牌共 14 个官方 `BuiltInAgentKind`，但静态目录生成（`shared/agent-catalog.json`）与封闭枚举使第三方开发者无法在不修改 Orbis 源码、不重发移动端安装包的前提下接入自研 Agent。

与此同时，Orbis 的核心体验并非仅在后台拉起无头子进程进行单向问答，而是**电脑端（终端 TUI / Web / 桌面窗口）与手机端同处一个活会话的双向实时同步**：
1. 电脑端输入提问时，手机端零轮询实时跳出用户气泡并同步流式思考、正文与工具状态；
2. 手机端发送提问、回合内插话（`steer`）或停止（`stop`）时，电脑端界面实时回显并驱动同一原生运行循环，同时以 `clientMessageId` 核销手机端乐观发送记录，杜绝重复气泡（[ADR-0049](0049-optimistic-send-and-source-reconciliation.md)）；
3. 工具权限审批与交互问卷在电脑端和手机端同时呈现，遵循**先答者胜 + 另一端即时消卡（First-Responder Race）**，任一端确认或取消后另一端挂起提示立即收起。

本 ADR 定义一套**单一启停事实源、明确信任边界、不代存影子历史**的双拓扑双向扩展架构，覆盖行业全部主流第三方 Agent 形态。

## 决策

### 1. 一等命名空间身份 `ext.<slug>`、单一启停事实源与向后兼容门禁（`EXT-AGENT-01`）

- **动态身份语法**：将线协议 `AgentKind` 扩展为 `BuiltInAgentKind | ExtAgentKind`，其中第三方扩展身份固定采用 `ext.<slug>`（匹配 `/^ext\.[a-z0-9][a-z0-9-]{0,30}$/`），运行态与会话标识统一采用 `ext.<slug>:<nativeSessionId>` 前缀。
- **单一启停事实源**：`AgentEnablementStore`（`agent-enablement.json`）仅管理 14 个内置 Agent；第三方扩展的注册与 `enabled` 状态以本机 `<stateDir>/custom-agents.json`（`CustomAgentRegistry`）为唯一事实源。扩展的会话启动账本独立落盘于 `<stateDir>/ext-session-configuration.json`，确保降级回 `v0.1.37` / `v0.1.38` 时共享 `session-configuration.json` 零 schema 冲突。
- **单一特性协商与旧端零泄漏过滤（[ADR-0064](0064-protocol-compatibility.md)）**：
  - 维持 `PROTOCOL_VERSION = 19` 与协议 18 互通基线不变，新增单一协商特性 `DEVICE_FEATURE_EXT_AGENTS = "agent.ext.v1"`。
  - `device-agent-visibility.ts` 以 `EXT_AGENTS_HIDDEN_SENTINEL` + `allowsExtAgents(view)` 统一收敛过滤：未在握手中声明 `"agent.ext.v1"` 的已发版旧客户端在 `device.ready`、`runtime.online`、`session.list.result`、`diagnostics`、`host.resources` 与 `host.bot` 中完全不可见任何 `ext.*` 数据，且所有指向 `ext.*` 的请求一律拒绝。
  - 已声明 `"agent.ext.v1"` 的客户端在 `device.ready.customAgents` 接收脱敏 `CustomAgentDescriptor[]`（`kind`、`slug`、`title`、`shortTitle`、`lightHex`、`darkHex`、`monogram`、`variantBadge`、`transport`、`viewOnlyClose`），四端按描述符动态渲染品牌色与双字母徽标。

### 2. 本机单向注册表、信任边界与行业 `agent_servers` 兼容（`EXT-AGENT-02`）

- **本机控制面所有权与存储边界（[ADR-0056](0056-agent-startup-readiness-and-consent.md)）**：扩展注册表持久化于 `<stateDir>/custom-agents.json`（目录 `0o700`、文件权限 `0o600`、`.tmp` 原子替换，与本机用户 `~/.ssh` / `~/.config` 处于同一 OS 用户信任域）。环境变量与自定义请求头仅留在 Host 本地用于启动受管进程或连接目标端点，绝不写入共享线协议或下发至手机端。
- **兼容行业通用 `agent_servers` 配置**：支持导入 Zed / JetBrains 通用的 `{ "agent_servers": { "<name>": { "command": "...", "args": [...], "env": {...} } } }` 结构（同名异目标自动加后缀避让，不静默覆盖用户既有配置与启停开关）。

### 3. 双拓扑双向实时同步契约（`EXT-AGENT-03` & `EXT-AGENT-04`）

| 拓扑通道 | 适用架构 | 传输与信任域边界 | 双向实时同步与关闭语义 |
|---|---|---|---|
| **拓扑 A：标准 ACP（`acp-ws` / `acp-stdio`）** | 前后端分离 Daemon 型或无头工人型 | 本机 `acp-stdio` 与环回 `ws://127.0.0.1` / `ws://[::1]` / `ws://localhost` 共享本机 OS 用户信任域，默认提供限定于会话 `cwd` 真实路径的异步 `fs/*` 与 `terminal/*` 能力；远程端点强制要求 `wss://` 且硬性关闭本机 `fs`/`terminal` | 遵循 ACP v1 JSON-RPC 2.0：电脑前端与 Host 共订同一 `sessionId`；`acp-ws` 默认 `viewOnlyClose: true`（只退手机视图），`acp-stdio` 支持按需冷启动（含手机与 Bot 派单） |
| **拓扑 B：公有化 Loopback Bridge（`loopback`）** | 单进程一体 TUI / 桌面窗口型 | 公开包 `@orbis/runtime-bridge` 提供 `ExtAgentBridge`（支持 Host 重启自动重读 `loopback.json` 重连），以 `ext.<slug>:<id>` 注册上线 | 双端输入实时互推、审批竞答即时消卡；`viewOnlyClose` 由 Host 注册表统一裁决，支持通过 `ORBIS_LAUNCH_ID` 从手机与 Bot 拉起进程 |

### 4. 双向实时同步不变量

1. **被动回合感知与多片用户消息原地聚合**：`ExtAcpBackend` 与 `ExtLoopbackBackend` 直接消费电脑端主动回合事件；连续 `user_message_chunk` 在实时流与 `session/load` 历史回放中原地聚合进同一条 `RemoteSessionEntry`。
2. **手机输入回显与乐观发送消重（[ADR-0049](0049-optimistic-send-and-source-reconciliation.md)）**：手机 `user_message` 携带的 `clientMessageId` 经 `_meta.clientMessageId` 或 `ExtAgentBridge` 回显核销；`ExtAcpBackend` 统一以 `session/prompt` JSON-RPC 响应作为手机回合完成判据。
3. **双端交互竞答与即时消卡**：任一端先响应权限或问卷，另一端立即收到取消/已解决事件并收起卡片。
4. **锁屏实时活动隔离（`LA-COMPAT-01`）**：全局 APNs `LiveActivity` 保持覆盖 14 个内置 `BuiltInAgentKind`，不混入 `ext.*` 计数，确保同账号下未协商旧设备不会出现幽灵计数。

## 代码指针

- 协议身份与描述符契约：`packages/protocol/src/agent-kind.ts`、`packages/protocol/src/custom-agents.ts`、`packages/protocol/src/index.ts`
- 设备能力可见性过滤：`packages/host/src/device-agent-visibility.ts`
- 本机扩展注册表与 `agent_servers` 导入：`packages/host/src/custom-agent-registry.ts`
- 拓扑 A（ACP WebSocket + Stdio 传输与异步工作区工具）：`packages/host/src/acp-ws-client.ts`、`packages/host/src/ext-acp-backend.ts`
- 拓扑 B（公有化 `@orbis/runtime-bridge` `ExtAgentBridge` SDK 与 Host Loopback 后端）：`packages/runtime-bridge/src/ext-agent-bridge.ts`、`packages/host/src/ext-loopback-backend.ts`
- Host 服务与桌面桥装配：`packages/host/src/host-service.ts`、`packages/host/src/desktop-runtime.ts`
- 端到端双向同步与旧客户端隔离验证：`packages/host/src/third-party-agent-extensions.test.ts`
