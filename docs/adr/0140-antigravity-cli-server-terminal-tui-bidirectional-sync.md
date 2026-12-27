# ADR-0140：Antigravity CLI 共享 `agy server` 与终端 TUI 实时双向同步架构

日期：2026-12-26（Asia/Taipei）

Status: accepted

关联：替代并演进 [ADR-0099](0099-antigravity-cli-acp-integration.md) Antigravity CLI ACP 接入，在 [ADR-0032](0032-codex-terminal-head-and-bidi-sync.md) Codex 终端窗口与实时双向同步、[ADR-0115](0115-unified-session-core-and-bot-session-profiles.md) 受管会话核心、[ADR-0121](0121-antigravity-desktop-plugin-bridge-and-twin-integration.md) Antigravity 桌面孪生桥接以及 [ADR-0137](0137-folded-process-history-and-on-demand-steps.md) 折叠过程历史同步的基础上，将 `AgentKind = "agy"`（`Antigravity CLI`，桌面孪生 `agyDesktop` 的终端侧对应体）全面切换为基于共享 `agy server`（`cli-server`）Connect-RPC 的**终端 TUI 实时双向同步架构**，并彻底移除面向用户的 `agy acp --stdio` 模式。

## 1. 背景与问题陈述 (Context)

在 Orbis 的多端 Agent 体系中，`agyDesktop` 负责桥接桌面端 Antigravity IDE 应用，而 `agy`（`Antigravity CLI`，`variantBadge: "terminal"`）的定位与 `codex`、`opencode`、`claude`、`pi` 一致——即**本机终端 TUI 的实时双向同步运行时**：

1. **旧版 `agy acp --stdio` 与独立 `agy --hub` 的局限**：
   - `agy acp --stdio` 将 CLI 封装为 Host 独占的后台无头子进程，用户在系统终端里直接运行 `agy` 打开的 TUI 会话无法与手机端实时双向同步，手机端新建会话也无法在桌面弹出可交互的终端 TUI 窗口。
   - `agy --hub` 面向浏览器 WebUI（`subclientType: "hub"`），且与 `--server` 互斥（`--server cannot be used with --hub`，退出码 `2`），若在独立隔离目录启动同样无法感知用户在真实 `<HOME>/.gemini/antigravity-cli` 中直接敲 `agy` 的终端 TUI 会话。
2. **Antigravity CLI `1.6.2+`（实测基准 `1.6.4`）原生共享 CLI Server 机制**：
   - `agy server start` 在用户真实 `<HOME>/.gemini/antigravity-cli/daemon/` 下拉起常驻本地回环守护进程，写入 `cli-server.json`（`{ schemaVersion: 1, protocolVersion: 1, pid, port, csrfToken, version, mode: "local" }`）与 `cli_<port>.json`（`{ pid, httpPort, httpsPort: 0, lsVersion, csrfToken, subclientType: "cli" }`）。
   - 该 `cli-server` 暴露完整的 `exa.language_server_pb.LanguageServerService` HTTP/1.1 Connect-RPC 服务（Unary `application/json` + Server-Streaming `application/connect+json` 5 字节包络，鉴权头 `x-codeium-csrf-token`）。
   - 当 `<HOME>/.gemini/antigravity-cli/settings.json` 配置 `"sharedServer": "auto-start"`（合法枚举 `"off" | "attach" | "auto-start"`）后，用户在任意 macOS / Windows 终端直接输入裸命令 `agy`（或 `agy -r <id>`、`agy -c`、`agy agentview`）无需任何额外参数即自动拉起并附着到同一个 `cli-server`。
   - 终端 PTY TUI 与 Connect-RPC 客户端附着同一 `cli-server` 时天然实现毫秒级双向流式同步：终端 TUI 输入的提示词与工具执行实时通过 `JetboxSubscribeToSummaries` 与 `StreamAgentStateUpdates` 推送到 Orbis；Orbis 手机端通过 `SendUserCascadeMessage` 发送的消息（含 0 步新建会话通过 `agy --server --resume <cascadeId>` 挂载的终端窗口）实时流式渲染在打开的终端 TUI 界面中。

## 2. 核心决策 (Decision)

### 2.1 移除面向用户的 ACP 模式，统一基于共享 `agy server` (`cli-server`)

1. **彻底移除用户面 ACP 回退**：
   - `AgentKind = "agy"` 要求 `Antigravity CLI >= 1.6.2`（`AGY_HUB_MIN_VERSION = "1.6.2"`）且使用 Google OAuth 登录态（`oauth-personal` 或 `oauth-business`）。
   - 显式设置 `ORBIS_AGY_TRANSPORT=acp` 或使用非 OAuth 用户凭据（`gemini-api-key` / `agent-platform`）直接失败关闭（Fail-Closed）并返回明确的中文升级/登录指引，不再静默回退到无头 ACP。
   - `AgyAcpRuntime` 仅保留供内部两处隔离场景使用：（a）`BotManagedAgySession.openManagedSession` 在独立物理隔离目录 `${instanceId}:bot-acp` 下按会话动态注入 stdio `mcpServers`；（b）单元测试向 `new AgyRuntime(connect)` 直接注入内存 `AgyConnection` 桩。
2. **非破坏性附着与常驻共享 `cli-server` (`connectOrLaunchAgyCliServer`)**：
   - 默认连接用户真实 `<HOME>/.gemini/antigravity-cli`：启动前通过串行化合并写入 `ensureAgySharedServerSettings` 确保 `settings.json` 包含 `"sharedServer": "auto-start"`（保留用户原有的 `colorScheme`、`vimMode`、`trustedWorkspaces` 等全部个性化字段）。
   - **附着优先（Attach-First）**：先扫描 `daemon/cli-server.json` 与 `daemon/cli_*.json`（`subclientType === "cli"`），通过 `Heartbeat`、`GetServerConfiguration` 与 `GetUserStatus` 验证存活及 Google OAuth 登录态；若尚未运行则自动执行 `agy server start`（优先走原生 OS Keyring `gemini:antigravity`，若无 Keyring 会话则携带 `SSH_CONNECTION=1` 回退读取统一的 `antigravity-oauth-token-unified` 文件凭据）。
   - **非破坏性断开**：Orbis Host 停止或重启时，`conn.stop()` 仅关闭 HTTP/Connect-RPC 客户端与 3 秒 PID 存活探针，**绝不杀死**共享 `cli-server`，保障用户已打开的终端 TUI 零中断继续运行；仅在用户在 Orbis Desktop 显式切换 Google 账号、退出登录或移除当前活跃账号时调用 `stopAgyCliServer`（`agy server stop`）完成账号轮转。
3. **三端 OAuth 凭据与真实 `~/.gemini/antigravity-cli` 对账同步**：
   - 支持解析并同步 `agy 1.6.4` 原生统一令牌文件 `<HOME>/.gemini/antigravity-cli/antigravity-oauth-token-unified`（含顶层 `id_token_email`）、`jetski-standalone-oauth-token` 与 `antigravity-oauth-token`。
   - Desktop Host 启动时若检测到用户本机 `~/.gemini/antigravity-cli` 已通过 `agy login` 登录，自动采纳至多账号管理器；在 Desktop Host 内登录或切换 Google 账号时同步镜像到真实 CLI 目录并轮转 `cli-server`。

### 2.2 对齐 Codex 的终端 TUI 实时双向同步体验

1. **终端 → 手机（零重复弹窗被动实时挂载）**：
   - 用户在任意系统终端直接运行 `agy` 发起或继续会话时，`JetboxSubscribeToSummaries` 推送会话运行态（`isRunning`）或新增/步数递增实时活动（`freshLiveActivity`）。
   - `AgyHubRuntime` 自动在后台以被动挂载模式（`#passiveAutoAttaching`）打开 `StreamAgentStateUpdates` 将该会话实时投射到手机端活跃会话列表，**不额外弹出第二个终端窗口**。
2. **手机 / 桌面 → 终端（自动拉起或复用可见终端 TUI 窗口）**：
   - 移除 iOS（`OrbisStore.swift`）与 Android（`SessionConfiguration.kt`、`HostConnection.kt`）针对 `"agy"` 的强制 `"headless"` 覆写（仅保留桌面孪生 `"agyDesktop"` 为 `"headless"`）。
   - 当手机端以 `spawnMode: "tui"` 或默认 `"auto"` 在拥有图形桌面会话的 macOS / Windows Host（且未设置 `ORBIS_AGY_HEAD=0`）新建或恢复 `"agy"` 会话时：
     - 先将目标 `cwd` 非破坏性写入 `settings.json` 的 `trustedWorkspaces`（避免终端 TUI 卡在首次目录信任确认弹窗）；
     - 检查本机进程表（`listLiveAgyTerminalTuis`）是否已有附着于该 `<cascadeId>` 的交互式 `agy` TUI 终端进程；若无，则在 macOS（`Terminal.app` via `openMacAgentTerminal`）或 Windows（`openWindowsConsole`）打开可见终端窗口执行 `agy --server --resume <cascadeId>`。
   - Desktop Host 概览页与详情页在 `Antigravity CLI` 就绪后与 `OpenCode` 一致展示 `「打开终端」` 按钮，选择工作区后通过 `openAgent("agy", "tui", cwd)` 直接拉起附着共享 `cli-server` 的交互式终端窗口。
3. **终端窗口退出感知与原生 `RUNTIME_CLOSE_CAPABILITY` (`orbis-close`) 闭环**：
   - `AgyHubRuntime` 以 5 秒周期巡检由 Host 拉起的 `#headWindows` 终端进程：一旦检测到用户在桌面关闭了处于空闲态的终端窗口，自动卸载活跃运行时视图并回归离线历史目录。
   - 统一声明 `RUNTIME_CLOSE_CAPABILITY`（`"orbis-close"`，与 `HostService`、iOS `Models.swift`、Android `RuntimeClose.kt` 的终端类 Agent 关闭契约完全对齐，并保留 `/quit` 快捷指令兼容）：手机端关闭会话时，若会话正在运行则先调用 `CancelCascadeInvocation`，精准向附着该 `<cascadeId>` 的终端 TUI 进程发送 `SIGTERM` / `taskkill`（绝不误杀共享 `cli-server` 或其他会话的终端窗口），并卸载活跃订阅流。
   - iOS 端同步对 `"agy"` 开放原生会话归档操作（调用 `UpdateConversationAnnotations` 与 `cli-server` 双向同步归档状态）。

## 3. Connect-RPC 协议投影与交互能力

- **全类型 `gemini_coder.Step` 投影与过程折叠**：同时兼容具名字段（`userInput`、`plannerResponse`、`runCommand`、`shellExec`、`commandStatus`、`viewFile`、`codeAction`、`fileChange`、`writeToFile`、`grepSearch`、`find`、`codeSearch`、`listDirectory`、`mcpTool`、`askQuestion`、`invokeSubagent`、`searchWeb`、`readUrlContent`、`errorMessage`）与 `CORTEX_STEP_TYPE_GENERIC` + `metadata.toolCall` 双形态，完整对接 `ToolContentReader` 按需分页读取与 [ADR-0137](0137-folded-process-history-and-on-demand-steps.md) 过程折叠胶囊。
- **权限审批与问卷交互 (`HandleCascadeUserInteraction`)**：支持命令、文件权限（跨工作区 `BLOCK_REASON_OUTSIDE_WORKSPACE` 强制人工确认、严禁自动放行）、MCP 权限与多题单选/多选/自由输入 `askQuestion` 问卷双向同步；任一端（终端 TUI 或手机端）完成审批后另一端实时消解待决卡片。
- **动态模型配额目录、排队撤回、防双回复插话与会话分叉**：通过 `GetUserStatus` / `GetCascadeModelConfigData` 动态暴露模型家族、思考档位与剩余配额比例；支持 `MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE` 排队与 `DeleteQueuedUserInputStep` 撤回、FIFO 收敛后投递的 `steer` 中途插话以及 `ForkConversation` 会话分叉。

## 4. 影响与后果 (Consequences)

- **真正的终端 TUI ↔ 手机端实时双向同步**：用户在电脑终端里随手敲 `agy` 即可在手机上无缝接力查看、审批和追问；在手机上发起会话也能在电脑桌面同步弹出真实的 `agy` 终端 TUI 窗口，体验与 `Codex` 完全一致。
- **架构收敛与单库安全**：移除用户面 `agy acp --stdio` 消除了双传输层版本错位与能力割裂；所有终端 TUI 与 Orbis Host 统一收敛至单一共享 `cli-server` 守护进程，配合 `:bot-acp` 独立目录物理隔离，彻底杜绝多 `language_server` 并发写入同一 SQLite 会话库的竞态风险。
