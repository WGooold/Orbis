# ADR-0135：Gemini Web Agent 本机 Chrome MV3 桥接、三层会话账本与 Gemini MCP 工具执行关联

日期：2026-12-23（America/Los_Angeles）

Status: accepted

关联：[ADR-0032](0032-host-owned-agent-state-model.md)、[ADR-0045](0045-tool-summaries-and-on-demand-content.md)、[ADR-0049](0049-optimistic-send-and-source-reconciliation.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0094](0094-host-agent-enablement.md)、[ADR-0097](0097-shared-backend-session-close-alignment.md)、[ADR-0106](0106-unified-cross-platform-agent-catalog.md)、[ADR-0121](0121-antigravity-desktop-plugin-bridge-and-twin-integration.md)、[ADR-0129](0129-gemini-mcp-opt-in-agent-orchestration.md)。

## Context

用户希望在 Orbis 中把电脑 Chrome 浏览器里**已登录的 Gemini 网页（`gemini.google.com`）**作为一等 Agent（`geminiWeb`）接入桌面与移动端，实现手机/桌面双向会话管理、多模态收发、流式思考与正文回显，并由本机已有的 **Gemini MCP（`GeminiMcpService`）** 承担真实文件读写、Shell 命令与编码编排动作。

对照三份公开开源实现与 Chrome MV3 桥接原型，各自存在明确的工程可借鉴点与不可照搬边界：
1. **`gemini-web-agent`（MIT）**：提供了有序 DOM 选择器回退（输入框、发送按钮、回复节点、加载态）与“加载结束 + 连续稳定轮询”两阶段完结检测；但依赖全局单例页面、无会话线程 URL 路由、发送前未快照旧回复（`lastText` 初值为空导致多轮续聊极易误命中上一轮旧回复提前结束）、`Control+a` 在 macOS 失效，且 `textContent()` 丢失 Markdown 与代码块结构。
2. **`gemini-export`（MIT）**：提供了 Gemini 语义节点提取（`user-query`、`model-response`、`model-thoughts`）、结构化 DOM 转 GFM Markdown（保留 `<code-block>` 语言围栏、表格与列表）以及生成图片的非内容图标过滤；但长对话 DOM 虚拟化与节点回收会导致全历史滚动抓取丢帧、200 字符前缀去重误删及媒体与轮次脱节，因此不能把“每次全量扫网页 DOM”当作实时持久层。
3. **`AionUi`（Apache-2.0）**：将平台主键 `conversation_id`、外部 Agent 会话 ID 与单轮 `turn_id` / `msg_id` 三层解耦，终态后以 `turnFinished` 阻断迟到帧，并由本机权威持久层落盘对账，而非信任远端流内存态。

## Decision

1. **一等内置 `geminiWeb` 目录身份与 `v0.1.36` 零泄漏特性协商（`GWEB-01`）**：
   - 在 `shared/agent-catalog.json` 新增 `gemini` 品牌与 `geminiWeb` Agent（`variantBadge: "web"`、`usesSharedRemoteView: true`、`viewOnlyClose: true`、`runtimeIdPrefixes: ["gemini-web:"]`），经 `scripts/generate-agent-catalog.py` 统一生成 TypeScript、Qt/QML、iOS Swift 与 Android Kotlin 四端目录。
   - 维持 `PROTOCOL_VERSION = 19` 不变，新增 `DEVICE_FEATURE_GEMINI_WEB = "agent.geminiWeb"` 与 `GeminiWebAttachSchema`（`disabled | waitingExtension | noGeminiTab | attached | blocked | error`）。`device-agent-visibility.ts` 对未声明 `"agent.geminiWeb"` 的已发版旧客户端全量过滤 `geminiWeb` 字段、目录、会话与运行态，确保 100% 向后兼容。

2. **零外部依赖 Node Loopback 桥与免手动填码的自动配对 Chrome MV3 扩展（`GWEB-02`）**：
   - Host 内置 `GeminiWebBridge`（纯 `node:http`，仅绑定 `127.0.0.1` 动态空闲端口以避免与本机既有服务冲突），强制校验 `Host`、`Origin`（仅限无 `Origin` 本机请求或 32 位 `chrome-extension://` 源，修复 WHATWG `URL.origin` 对非特殊协议返回 `"null"` 的预检陷阱）与 `timingSafeEqual` `X-Bridge-Token`。
   - Host 启动 `geminiWeb` 时在 `<stateDir>/gemini-web/chrome-extension/`（`0o700`）自动物化完整 MV3 扩展与 `bridge-config.json`（`0o600`）。`background.js` 默认自动读取打包目录内的 `bridge-config.json` 并在端口轮转时自愈重读，用户在 `chrome://extensions` 执行一次“加载已解压的扩展程序”即可零粘贴直连，同时保留 Options 页面手动覆盖能力。

3. **发送前基线快照、250ms 流式思考/Markdown 增量与电脑网页被动轮次同步（`GWEB-03`）**：
   - `content.js` 发送前快照当前页既有 `user-query` 数、`model-response` 节点引用、末尾文本与媒体集合；采用跨平台 `DataTransfer` 粘贴事件（回退 `insertText`，禁用 `Control+a`）注入提示词，支持参考图附件上传（`input[type="file"]`）与非致命模型/思考档位切换（`Auto / Fast / Thinking / Pro`）。
   - 生成期间每 `250ms` 提取 `<model-thoughts>` 思考文本与结构化 GFM Markdown（保留 `<code-block>` 语言标签、表格、列表与行内代码），过滤小图标/头像后将 `googleusercontent.com` / `lh*.google.com` 生成图升级为 `=s0` 原图回传 Host，并以“停止按钮与加载态消失 + 连续 3 次签名稳定”判定本轮完结；遇到 Google 登录跳转（`session_expired`）、验证码（`captcha`）或配额限制（`rate_limited`）立即 Fail-Closed 报错，绝不自动重发去向不明的提示词。
   - 空闲态监听已绑定 `/app/<chatId>` 标签页：用户在电脑 Chrome 直接提问并完结后，经 `/api/ext/passive-turn` 持久化对齐至对应 Orbis 会话。

4. **三层会话账本解耦与 `GeminiMcpService` 真实工具执行卡片关联（`GWEB-04`）**：
   - `GeminiWebSessionStore` 将 Orbis 会话主键 `gemini-web:<uuid>`、外部网页线程 `chatUrl` / `geminiChatId`（带 1 对 1 归属防串线校验）与单轮 `turnId` / `clientMessageId`（对齐 [ADR-0049](0049-optimistic-send-and-source-reconciliation.md) 乐观发送消重）三层解耦，原子落盘于 `<stateDir>/gemini-web/sessions/<uuid>.json`（`0o600`），并隔离启动配置于 `gemini-web-session-configuration.json`。
   - 首轮或工作区 `cwd` 变更时仅向网页侧注入轻量 `[Orbis Workspace: <cwd>]` 前缀，Orbis 聊天气泡保持用户输入干净。
   - 在 `LocalGeminiMcpServer` / `GeminiMcpService` 的 `tools/call` 入口增加零侵入 `onToolCallEvent` 观察钩子；当 `geminiWeb` 会话处于活跃回合且工作区匹配时，`GeminiWebRuntime` 将真实的 Gemini MCP 工具调用实时投影为标准 `ToolSummary` 卡片并写入 `ToolContentStore` 供双端按需展开完整输入输出——**仅凭真实 MCP 执行回执建卡，绝不把网页回复里的自然语言“已完成”当作执行凭据**。

5. **优雅降级与多 Agent 零干扰边界（`GWEB-05`）**：
   - Chrome 未打开或扩展未连接时，`GeminiWebRuntime` 依然保持历史目录可浏览、可归档、可恢复，不会阻塞 Host 启动或影响 `codex`、`claude`、`pi`、`agy`、`dsh`、`hermes`、`openclaw`、`opencode` 等任何其他 Agent；发送消息若扩展离线，按需尝试拉起浏览器并在有界等待后立即返回两步加载指引与 `gemini_web_extension_offline` 错误码，不挂起长超时。
   - 在 `BotManager` 调度池中将 `geminiWeb` 排除在默认无头编码回退列表（`availableAgents`）之外，仅在 `attached` 且显式指定 `agentKind: "geminiWeb"` 时允许派发，并在编排指导词中强制要求独立核对磁盘/Git 证据。

6. **默认任务模式、全链路模型切换与当前电脑 / 指定 MCP 自动 `@` 挂载（`GWEB-06`）**：
   - `GeminiWebSession` 持久化 `mode: "task" | "chat"`（默认 `"task"` 任务模式）与 `mcpAttachment`（默认 `"current"`，自动由 Host 名称解析为 `@Orbis <Host>`，如 `@Orbis MCC`、`@Orbis Workstation`、`@Orbis WIN 9RVK58I9KJU`，亦支持 `"none"` 或指定一个/多个 `@` MCP 名称），通过 `SessionConfigurationCatalog.permissions`（`geminiWeb.mode`、`geminiWeb.mcp`）与 `RuntimeMetadata.permissionManagement` 在新建会话卡片和活跃会话底部权限胶囊（如 `任务模式 · @Orbis MCC`）统一暴露。
   - 同时支持新建会话与活跃会话内实时切换模型（`/model`：`Auto / Fast / Thinking / Pro`）、思考深度（`/thinking`：`默认 / 标准 / 深度`）、执行模式（`permissions.update` / `/mode`）与附带 MCP（`permissions.update` / `/mcp`），并补齐 `GeminiWebRuntime.directoryEntries()` 使 `device.ready` 始终保留活跃 `gemini-web:*` 会话不丢焦点。
   - Chrome `content.js` 发送前非致命对齐网页端任务模式开关（防反向误关）与新版模型胶囊选择器，通过 `@` 自动补全列表挂载真实 MCP 扩展芯片（无弹窗时优雅回退 `@<Handle> ` 文本前缀，且自动对用户已手写的 `@` 提及去重、对被动同步剥离注入前缀），并将网页回复严格收敛至 `message-content .markdown` 语义根节点以输出完整 GFM 表格分隔行、代码块语言标签与 LaTeX 公式。

7. **多账号感知与本地上下文交接、`v1.6.5` 扩展路由与链路硬化（`GWEB-07`，2026-12-25 – 12-28）**：
   - **扩展安装向导与持久化配对（`62bd86fe`、`a48bccb5`）**：提供 2 步浏览器扩展安装向导（高亮父目录）、扩展热重载与多 Chromium 浏览器路由；持久化已配对浏览器，并在会话激活时自动预热标签页/窗口。
   - **`/agent` 任务模式路由与工作区侧边栏（`9f5f5fde`、`9dc4f581`）**：将任务模式路由至 `/agent` 并提供 `composer_unavailable` 回退，自动发现所有自定义 MCP、注入工作区条并提供按目录分组的网页侧边栏。
   - **链路截断修复、历史与版本校验（`89b697d5`、`7cd53271`）**：消除 `8 KiB` 实时传输截断、误报的 iOS 截断横幅与回合中断线；防止 bot/home CWD 冲突，支持线性历史并检测过期扩展。
   - **多账号感知与本地上下文交接（`098b5668`，`GEMINI_WEB_EXTENSION_VERSION` 在 `a84136d2` 中合入为 `"1.6.5"`）**：在 `GeminiWebSession` 与扩展心跳中记录并归一化 Google 账号（`normalizeGeminiAccount`、`accountSlotFromUrl`）；检测到浏览器当前账号与会话绑定账号不一致或存在 `pendingHandoff` 时，在新 Gemini 对话中注入 `buildAccountHandoffPrefix`（裁剪摘要后接管原 Orbis 会话），同时按账号作用域处理网页侧删除与绑定，避免跨账号串线。

## Code Pointers

- 目录与协议：`shared/agent-catalog.json`、`packages/protocol/src/host-model-domains.ts`、`packages/protocol/src/index.ts`、`packages/host/src/device-agent-visibility.ts`
- Host 桥与运行时：`packages/host/src/gemini-web-types.ts`、`packages/host/src/gemini-web-extension.ts`、`packages/host/src/gemini-web-bridge.ts`、`packages/host/src/gemini-web-store.ts`、`packages/host/src/gemini-web-runtime.ts`、`packages/host/src/gemini-mcp/http-handler.ts`、`packages/host/src/gemini-mcp/service.ts`
- 客户端：桌面端 `packages/windows-host/src/HostController.{h,cpp}` & `qml/Main.qml`；iOS `ios/Orbis/Orbis/{OrbisHub,OrbisStore,Models,Presentation,SessionViews,StatusViews}.swift`；Android `android/app/src/main/java/com/orbising/orbis/{AgentFeatureNegotiation,RemoteState,HostConnection,AgentModelProjection,AgentDialState,SessionDraft,SessionDrawer}.kt`
- 测试：`packages/host/src/gemini-web.test.ts`、`packages/host/src/device-agent-visibility.test.ts`、`ios/Orbis/Tests/AgentIdentityTests.swift`、`android/app/src/test/java/com/orbising/orbis/GeminiWebIntegrationTest.kt`
