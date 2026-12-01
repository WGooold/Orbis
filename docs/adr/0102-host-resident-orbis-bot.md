# ADR-0102：电脑常驻个人总管（Orbis Bot）

- 日期：2026-11-30
- 状态：Accepted（已实现并验证）（实施中）
- 关联：[ADR-0032](0032-host-owned-agent-state-model.md)、[ADR-0049](0049-optimistic-send-and-source-reconciliation.md)、[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0052](0052-turn-file-changes-and-on-demand-diff.md)、[ADR-0063](0063-mobile-app-language.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0068](0068-unified-subagent-inventory-and-app-hints.md)、[ADR-0070](0070-unified-design-and-interaction.md)、[ADR-0101](0101-unified-skill-and-mcp-management.md)

## 背景与核心目标

Orbis 的产品定位是纯粹的手机端远控（**Nothing But the Remote**）：手机通过 Orbis App 端到端加密连接电脑上的 Orbis Host，观察并操作本机运行的编码 Agent，不接入第三方 IM 软件，也不在公网 Relay 承载任何业务明文。

此前 Orbis 手机端远控的最小单元是绑定在单个目录上的一次性会话（Session）。用户在手机上发起跨项目工作时，需要自行完成「选目录 → 选 Agent → 新建或翻找会话 → 切多个流式窗口盯进度」，且会话结束后跨项目上下文随之离散。

本 ADR 引入 **Orbis Bot（电脑常驻总管）**，核心目标收敛为一件事：在手机 Orbis App 首页提供一个**永远置顶、具备跨项目长期记忆的唯一常驻对话入口**。用户在手机上只需向总管表达意图，由总管在电脑端自动寻址项目、创建隔离 Git Worktree、派发并跟踪底层普通编码会话，最终仅将「完成结论」与「等待拍板项」收拢回手机呈现；需要细看改动时，一键跳入对应子会话的原生流式对话与文件 Diff 审阅视图。

## 决策

### 1. 本质模型：独立主目录上的受管常驻会话

Orbis Bot 底层直接运行在电脑已就绪的主力编码 Agent 后端之上（如 `claude`、`codex`、`pi`、`dsh` 等），由 Host 赋予三项机制：

1. **权威台账与主目录**：台账 `<stateDir>/orbis-bot.json`（`0600`，`.tmp` 原子替换，单调 `revision`）保存开关、名称、承载 `agentKind`、`spawnMode`（默认 `auto`）、可选 `worktreeRoot`、常驻会话 `(agentKind, sessionId, runtimeId)` 与派发任务 `items`（上限 64）。主目录固定为 `<stateDir>/bot/home/`，维护 `SOUL.md` 与 `MEMORY.md`，并在启动或变更时自动合成 `AGENTS.md` 与 `CLAUDE.md`。
2. **接单与施工分离**：`HostLoopbackServer` 新增 `127.0.0.1` 鉴权端点 `POST /v1/bot/rpc`，生成 `<stateDir>/bot/home/bin/orbis-bot`（支持 `status`、`look-around`、`sessions`、`repos`、`dispatch`、`read`、`send`、`stop`、`close`、`approvals`、`approve`、`deny`、`memory`）。`dispatch` 支持指定 `--agent` / `--model` / `--thinking` 并自动创建隔离 Git Worktree 经 Host L2 激活拉起子会话、投递首句后立即返回；`read` / `send` / `stop` / `close` 同时支持总管派发的 `--item` 与电脑上既有外部会话（`--runtime` / `--session`），并禁止操作总管自身会话或删除工作树。
3. **小屏收拢、受控代批与回执唤醒**：`BotManager` 监听子会话运行态与交互审批，审批时标记 `needs_you` 并推送快照；总管可通过 `approvals` / `deny` 查看并带理由单次拒绝子会话权限请求，仅当用户在桌面端或手机端总管设置中显式开启 `allowApprovalDelegation`（默认关闭）后才解锁 `approve`，且严格限制为单次允许（禁止永久授权与人类表单类输入），同时手机端保留先点优先权；子会话落定为 `completed` / `failed` 时更新摘要推送快照，并在总管在线空闲时自动投递回执唤醒总管汇总。

### 2. 协议契约与向后兼容（ADR-0064）

1. 保持 `PROTOCOL_VERSION = 19` 不变，新增能力标识 `HOST_FEATURE_BOT = "host.bot.v1"`。
2. 仅当 Host 启用 `BotManager` 且手机在 `device.features` 声明 `"host.bot.v1"` 时，Host 在 `device.ready.deviceFeatures` 回显该能力并开放 `host.bot.*` 消息通道（`host.bot.read`、`host.bot.open`、`host.bot.configure`、`host.bot.item.dismiss`、`host.bot.reset` -> `host.bot.snapshot`、`host.bot.result`）。旧端不接收任何 `host.bot.*` 消息。
3. `HostService` 与 `device-agent-visibility.ts` 按各设备协商的 `AgentView` 裁剪 `availableAgents` 与 `items`；桌面 QA 模式隔离状态目录，不读取真实 `~/.orbis/bot`。

### 3. 三端交互与视觉规范（ADR-0051 / ADR-0070）

1. **手机端（iOS SwiftUI & Android Compose）**：首页会话列表最上方置顶 `raised-md`、`radius-lg`（24）、内边距 `space-16` 的新拟物总管卡；状态词限定 `空闲 / 运行中 / 等待审批`，数字启用 `tnum` / `.monospacedDigit()`，字号 >= 12，触控命中区 >= 48，无感叹号、无 emoji、无「您」，称宿主机为「电脑」。点击主卡直达或自动激活总管 `ChatView`；嵌套 `surface-lift`（`radius-sm` = 12）列出派发子会话供一键切入查看实时流或 Diff；右侧 `disc-sm` 打开底部面板管理承载 Agent 与 `SOUL.md` / `MEMORY.md`。
2. **电脑端（Qt 6 / QML）**：`desktop-bridge.ts` 新增 `bot.read`（`background` 通道）与 `bot.save`、`bot.resetSession`（`exclusive` 通道），复用 `Card.qml`、`Surface.qml`、`ActionButton.qml` 与 `Theme.qml` 配置总管参数与双层记忆。

## 代码指针

- 协议层：`packages/protocol/src/host-bot.ts`、`packages/protocol/src/index.ts`、`packages/protocol/src/host-bot.test.ts`
- Host 层：`packages/host/src/bot-preamble.ts`、`packages/host/src/bot-manager.ts`、`packages/host/src/loopback-server.ts`、`packages/host/src/host-service.ts`、`packages/host/src/device-agent-visibility.ts`、`packages/host/src/desktop-runtime.ts`、`packages/host/src/desktop-bridge.ts`、`packages/host/src/desktop-command-lanes.ts`
- 桌面端：`packages/windows-host/src/HostController.h`、`packages/windows-host/src/HostController.cpp`、`packages/windows-host/src/qml/Main.qml`、`packages/windows-host/src/qml/OrbisBotPane.qml`
- 移动端与词典：`localization/mobile.json`、`ios/Orbis/Orbis/HostBot.swift`、`ios/Orbis/Orbis/OrbisBotViews.swift`、`android/app/src/main/java/com/orbising/orbis/HostBot.kt`、`android/app/src/main/java/com/orbising/orbis/OrbisBotViews.kt`


## 验证记录（2026-11-30）

- TypeScript 全栈类型检查：`npm run typecheck` 通过（exit 0）。
- Protocol 与 Host 单元 / E2E 测试：`npx vitest run packages/protocol/src/host-bot.test.ts packages/host/src/bot-manager.test.ts packages/host/src/bot-e2e.test.ts`（3 files, 4 tests 全部通过）。
- 移动端双端多语言词表校验：`python3 scripts/generate-mobile-localizations.py`（2198 条词条与占位符全部对齐）。
- iOS Swift Package 单测：`xcrun swift test --disable-sandbox --package-path ios/Orbis --filter HostBotTests` 通过（exit 0）。
- 桌面端 Qt 6.8.3 构建与 CTest：`OrbisHost`、`OrbisBotPane.qml`、`host-activation` 与 `overview-row-hover`（`QT_QPA_PLATFORM=offscreen`）全部通过（exit 0）。
- Android Debug 编译与 JVM 单测：`android-build.py` 串行租约执行 `:app:testDebugUnitTest --tests com.orbising.orbis.HostBotTest` 通过（exit 0）。
- 证据归档目录：`.artifacts/orbis-bot-20261130/`。
