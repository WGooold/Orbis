# ADR-0102：电脑常驻个人总管（Orbis Bot）

- 日期：2026-11-30
- 状态：Accepted（已实现并验证）
- 关联：[ADR-0032](0032-host-owned-agent-state-model.md)、[ADR-0049](0049-optimistic-send-and-source-reconciliation.md)、[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0052](0052-turn-file-changes-and-on-demand-diff.md)、[ADR-0063](0063-mobile-app-language.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0068](0068-unified-subagent-inventory-and-app-hints.md)、[ADR-0070](0070-unified-design-and-interaction.md)、[ADR-0101](0101-unified-skill-and-mcp-management.md)

## 背景与核心目标

Orbis 的产品定位是纯粹的手机端远控（**Nothing But the Remote**）：手机通过 Orbis App 端到端加密连接电脑上的 Orbis Host，观察并操作本机运行的编码 Agent，不接入第三方 IM 软件，也不在公网 Relay 承载任何业务明文。

此前 Orbis 手机端远控的最小单元是绑定在单个目录上的一次性会话（Session）。用户在手机上发起跨项目工作时，需要自行完成「选目录 → 选 Agent → 新建或翻找会话 → 切多个流式窗口盯进度」，且会话结束后跨项目上下文随之离散。

本 ADR 引入 **Orbis Bot（电脑常驻总管）**，核心目标收敛为一件事：在手机 Orbis App 首页提供一个**永远置顶、具备跨项目长期记忆的唯一常驻对话入口**。用户在手机上只需向总管表达意图，由总管在电脑端自动寻址项目、创建隔离 Git Worktree、派发并跟踪底层普通编码会话，最终仅将「完成结论」与「等待拍板项」收拢回手机呈现；需要细看改动时，一键跳入对应子会话的原生流式对话与文件 Diff 审阅视图。

## 决策

### 1. 本质模型：独立主目录上的受管常驻会话与轻量编排核

Orbis Bot 底层直接运行在电脑已就绪的主力编码 Agent 后端之上（如 `claude`、`codex`、`pi`、`dsh` 等），由 Host 赋予五项核心机制：

1. **权威台账与分层记忆主目录**：台账 `<stateDir>/orbis-bot.json`（`0600`，`.tmp` 原子替换，单调 `revision`）保存开关、名称、承载 `agentKind`、`spawnMode`（默认 `auto`）、可选 `worktreeRoot`、`allowApprovalDelegation`、常驻会话 `(agentKind, sessionId, runtimeId)` 与派发任务 `items`（上限 64）；内部运行态 `<stateDir>/bot/internal-state.json` 维护待冲刷通知队列、14 天遗忘防回写墓碑、会话上下文基线、子会话反向鉴权令牌与自动回收计时、排队接力任务及零 Token 等待器。主目录 `<stateDir>/bot/home/` 采用分层记忆体系：`SOUL.md`、`MEMORY.md`（注入上限 120 行并加防注入围栏）、`memory/<topic>.md`、`memory/archive.md` 以及 `memory/journal/YYYY-MM.md`。
2. **接单与施工分离及冷启动寻址**：`HostLoopbackServer` 新增 `127.0.0.1` 鉴权端点 `POST /v1/bot/rpc`，生成 `<stateDir>/bot/home/bin/orbis-bot`（支持 `status`、`look-around`、`sessions`、`repos`、`dispatch`、`keep-open`、`worker-ask`、`worker-done`、`wait`、`waits`、`wait-cancel`、`read`、`send`、`stop`、`close`、`approvals`、`approve`、`deny`、`memory`）。`repos` 与 `look-around` 合并在线会话、各后端历史会话目录（`#catalogWithCache`）、共享工作区根目录与历史派单目录并自动归一到主 Git 仓库根目录。
3. **轻量编排三件套（反向契约信封、零 Token 等待器、`--after` 串联接力）**：
   - **子会话反向契约（`worker-ask` / `worker-done`）**：`dispatch` 自动向子会话首句注入带单任务令牌的轻量契约信封；子会话遇到歧义调 `worker-ask` 可精确置为 `needs_you`（不被回合结束 `idle` 事件误冲掉），完工调 `worker-done` 精准记录交卷结论并默认在闲置约 3 分钟后自动调 `closeRuntime` 回收后台进程（保留历史与 Worktree，可通过 `--keep-open` / `keep-open` 豁免）；若子会话未调 `worker-done` 直接停下，回执会提示总管先 `read` 核对。
   - **零 Token 条件等待（`wait` / `waits` / `wait-cancel`）**：支持纯定时提醒与 `--check "<只读 shell 命令>"` 周期性前置检查；检查期间不调用大模型（0 Token 消耗），仅在退出码归零或到达截止时间时将结果推入总管唤醒队列。
   - **任务卡级串联接力（`dispatch --after <id1,id2>`）**：支持单链与扇入依赖并默认继承前序任务仓库与工作树；前序任务全部 `completed` 时自动注入前序摘要并启动后置子会话，前序 `failed` 时自动熔断取消排队并合并汇报。
4. **小屏收拢、受控代批与可靠唤醒队列**：子会话进入 `needs_you`、发来 `worker-ask`、落定为 `completed` / `failed` 或 `wait` 条件达成时，通知统一进入持久化合并队列（空闲立即唤醒，忙时待回合回到 `idle` 合并冲刷）。总管可通过 `approvals` / `deny` 单次拒绝请求，仅当显式开启 `allowApprovalDelegation`（默认关闭）后解锁单次 `approve`。
5. **会话内热同步与记忆治理**：手机或桌面端修改 `SOUL.md`、`MEMORY.md`、`memory/<topic>.md` 或代批开关后，`HostService` 在下一条发往总管的 `user_message` 前自动注入增量更新块；回合落定自动同步磁盘变更并执行 14 天防回写拦截。`memory` 子命令支持 `show`、`list`、`search`、`add`、`forget`、`demote` 与 `retire`（25% 单次损失上限保护）。

### 2. 协议契约与向后兼容（ADR-0064）

1. 保持 `PROTOCOL_VERSION = 19` 不变，新增能力标识 `HOST_FEATURE_BOT = "host.bot.v1"`。
2. 仅当 Host 启用 `BotManager` 且手机在 `device.features` 声明 `"host.bot.v1"` 时，Host 在 `device.ready.deviceFeatures` 回显该能力并开放 `host.bot.*` 消息通道（`host.bot.read`、`host.bot.open`、`host.bot.configure`、`host.bot.item.dismiss`、`host.bot.reset` -> `host.bot.snapshot`、`host.bot.result`）。旧端不接收任何 `host.bot.*` 消息。
3. `HostService` 与 `device-agent-visibility.ts` 按各设备协商的 `AgentView` 裁剪 `availableAgents` 与 `items`；桌面 QA 模式隔离状态目录，不读取真实 `~/.orbis/bot`。

### 3. 三端交互与视觉规范（ADR-0051 / ADR-0070）

1. **手机端（iOS SwiftUI & Android Compose）**：首页会话列表最上方置顶 `raised-md`、`radius-lg`（24）、内边距 `space-16` 的新拟物总管卡；状态词限定 `空闲 / 运行中 / 等待审批`，数字启用 `tnum` / `.monospacedDigit()`，字号 >= 12，触控命中区 >= 48，无感叹号、无 emoji、无「您」，称宿主机为「电脑」。点击主卡直达或自动激活总管 `ChatView`；嵌套 `surface-lift`（`radius-sm` = 12）列出派发子会话供一键切入查看实时流或 Diff；右侧 `disc-sm` 打开底部面板管理承载 Agent、单次代批开关与 `SOUL.md` / `MEMORY.md`。
2. **电脑端（Qt 6 / QML）**：`desktop-bridge.ts` 新增 `bot.read`（`background` 通道）与 `bot.save`、`bot.resetSession`（`exclusive` 通道），复用 `Card.qml`、`Surface.qml`、`ActionButton.qml` 与 `Theme.qml` 配置总管参数与双层记忆。

## 代码指针

- 协议层：`packages/protocol/src/host-bot.ts`、`packages/protocol/src/index.ts`、`packages/protocol/src/host-bot.test.ts`
- Host 层：`packages/host/src/bot-preamble.ts`、`packages/host/src/bot-memory.ts`、`packages/host/src/bot-manager.ts`、`packages/host/src/loopback-server.ts`、`packages/host/src/host-service.ts`、`packages/host/src/device-agent-visibility.ts`、`packages/host/src/desktop-runtime.ts`、`packages/host/src/desktop-bridge.ts`、`packages/host/src/desktop-command-lanes.ts`
- 桌面端：`packages/windows-host/src/HostController.h`、`packages/windows-host/src/HostController.cpp`、`packages/windows-host/src/qml/Main.qml`、`packages/windows-host/src/qml/OrbisBotPane.qml`
- 移动端与词典：`localization/mobile.json`、`ios/Orbis/Orbis/HostBot.swift`、`ios/Orbis/Orbis/OrbisBotViews.swift`、`android/app/src/main/java/com/orbising/orbis/HostBot.kt`、`android/app/src/main/java/com/orbising/orbis/OrbisBotViews.kt`

## 验证记录

- TypeScript 全栈构建与类型检查：`npm run build` / `npm run typecheck` 通过（exit 0）。
- Protocol 与 Host 单元 / E2E 测试：`npx vitest run packages/protocol/src/host-bot.test.ts packages/host/src/bot-manager.test.ts packages/host/src/bot-e2e.test.ts` 全部通过（覆盖台账、Worktree 派发、跨会话控制、单次代批门控、冷启动仓库发现、待审批主动唤醒与忙时合并队列、子会话 `worker-ask` / `worker-done` 信封与闲置自动回收、零 Token 条件等待器 `wait`、`dispatch --after` 串联与失败熔断、会话内热同步增量注入、月度任务日志及 14 天防回写守卫）。
- 移动端双端多语言词表校验：`python3 scripts/generate-mobile-localizations.py` 全部对齐。
- iOS Swift Package 单测：`xcrun swift test --disable-sandbox --package-path ios/Orbis --filter HostBotTests` 通过（exit 0）。
- 桌面端 Qt 6.8.3 构建与 CTest：`OrbisHost`、`OrbisBotPane.qml`、`host-activation` 与 `overview-row-hover`（`QT_QPA_PLATFORM=offscreen`）全部通过（exit 0）。
- Android Debug 编译与 JVM 单测：`android-build.py` 串行租约执行 `:app:testDebugUnitTest --tests com.orbising.orbis.HostBotTest` 通过（exit 0）。
