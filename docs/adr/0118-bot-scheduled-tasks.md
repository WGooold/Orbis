# ADR-0118：Orbis Bot 定时任务、零 Token 前置守卫与错峰调度

- 状态：Implemented（待用户验收）
- 日期：2026-12-18
- 关联：[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0070](0070-unified-design-and-interaction.md)、[ADR-0071](0071-apns-wake-notifications.md)、[ADR-0107](0107-proactive-foreman-orbis-bot.md)、[ADR-0111](0111-project-scoped-multi-bot-and-directory-boundaries.md)、[ADR-0114](0114-bot-autonomous-control-and-workbench-decoupling.md)、[ADR-0115](0115-unified-session-core-and-bot-session-profiles.md)、[ADR-0116](0116-bot-prompt-assembly-and-targeted-memory-architecture.md)

---

## 背景

Orbis Bot 现有的 `wait_condition` 原语仅提供 24 小时内的相对秒数一次性延迟或轮询等待，触发即销毁，缺少跨天周期性日程、IANA 时区语义、休眠唤醒后的错峰补跑策略以及桌面与移动端的可视化启停、立即运行和执行历史管理。

纯本地常驻 Host 与项目域多 Bot 管辖模型（ADR-0111）天然适合承载项目级周期巡检、自动派工与低成本脚本守护：每个项目 Bot 已持有专属 `projectDirs` 目录沙箱、`bot-power.ts` 唤醒与防休眠守卫、订阅配额预检以及后台静默汇报机制（`BOT_BACKGROUND_SILENT_TOKEN`）。

---

## 核心设计决策

### 1. 日程表达与时区墙钟日历（`BOT-SCHED-01`）

每个 Bot 在自身持久化域下独立管理定时任务集合（单 Bot 上限 32 条），支持两类触发器：

1. **周期触发（`triggerKind: "recurring"`）**：
   - `expression` 同时接受标准 5 段 POSIX/vixie Cron（分、时、日、月、周，含步进 `N/step`、范围、枚举、英文缩写及日/周双限时的 OR 匹配语义）与 RFC 5545 `RRULE` 子集（`FREQ=HOURLY|DAILY|WEEKLY`、`BYMINUTE`、`BYHOUR`、`BYDAY`，兼容忽略无副作用的 `INTERVAL=1`、`BYSECOND=0`、`WKST=*`）。
   - `timezone` 保存显式 IANA 时区名称（默认取创建时 Host 本机时区）。日程按该时区的墙钟时间计算：夏令时春季跳空时段顺延至跳空后触发一次，秋季回拨重复时段仅在首次经过时触发一次。
   - Host 统一派生语言无关的 `preset` 描述符（`hourly` | `daily` | `weekdays` | `weekly` | `custom`）及结构化 `hour`、`minute`、`dayOfWeek` 字段，供桌面端与移动端直接渲染本地化摘要与编辑表单。
2. **一次性绝对时间触发（`triggerKind: "once"`）**：
   - `onceAt` 记录目标纪元毫秒时间戳，突破 `wait_condition` 的 24 小时上限。
   - 到期执行后默认保留任务记录并将 `enabled` 置为 `false`（`preset: "once"`），以便用户查阅执行结果或再次启用；若设置 `deleteAfterRun: true`，则在单次运行落定后自动移除。

### 2. 零 Token 前置守卫与电源感知错峰补跑（`BOT-SCHED-02` / `BOT-SCHED-03`）

1. **零 Token 前置守卫（`precheckCommand`）**：
   - 周期或一次性任务可配置可选 `precheckCommand`、`precheckCwd` 与 `precheckTimeoutSeconds`（5–300 秒，默认 60 秒）。
   - **定时触发（`trigger: "scheduled"`）** 时先在沙箱目录内执行 `precheckCommand`：退出码为 `0` 方可进入后续动作；非 `0`、超时或启动失败直接记入运行历史 `status: "skipped_precheck"` 并推进 `nextRunAt`，全程零大模型 Token 消耗。
   - **手动立即运行（`trigger: "manual"`）** 跳过 `precheckCommand` 直接执行目标动作，便于即时验证与人工强制触发。
2. **唤醒静默期与错峰单次补跑（`run_once_within_grace`）**：
   - 调度循环复用 `bot-power.ts` 的 `BackgroundRunPower`：电脑处于 Dark Wake 或刚唤醒未满 `WAKE_SETTLE_MS`（2 分钟）时挂起待触发任务，并将挂起等待时长（上限 `WAKE_SETTLE_MS + 60s`）计入宽限期补偿。
   - 唤醒稳定后对照最近一次应触发时刻 `scheduledFor` 与 `missedRunGraceMinutes`（5–1440 分钟，默认 120 分钟）：在宽限期内无论休眠期间错过了多少个周期，**最多合并补跑 1 次**，随后将 `nextRunAt` 推进至当前时刻之后；超出宽限期则记录一条 `status: "missed"` 历史并推进 `nextRunAt`。
3. **单任务串行防重入与连续失败熔断**：
   - 每条定时任务拥有独立串行执行通道（Lane）与防休眠锁（`watchBackgroundRun`）；若上一轮尚未结束而新周期到达，不并发叠跑。
   - 排除主机休眠打断（`watch.slept()`）与 `skipped_precheck` 后，同一周期任务连续失败达到 5 次时自动置为 `enabled: false`、写入 `autoDisabledReason` 并向用户发出阻塞提醒，防止异常任务无限空转。

### 3. 三类执行动作与项目目录硬沙箱（`BOT-SCHED-04`）

所有涉及工作目录的参数（`cwd`、`precheckCwd`）在保存与实际执行前均强制校验 `isWithinProjectScope`（绑定非空 `projectDirs` 时禁止越界访问其他目录；单目录 Bot 未填 `cwd` 时自动解析为 `projectDirs[0]`）：

1. **唤醒总管（`actionKind: "foreman"`，默认）**：向所属 Bot 主会话投递结构化定时触发上下文与 `prompt`。总管遵循后台回复准则：无需用户介入或无新异常时仅输出 `[[SILENT]]`（不产生打扰气泡或推送），有实质结论、待验收交付或异常阻塞时生成简明汇报并联动现有通知通道触达手机。
2. **直派编码工人（`actionKind: "worker"`）**：按指定的 `agentKind`（省略时按可用工人与订阅配额自动择优）、可选 `model` / `thinking`、`worktreeMode`（`"isolated"` 每次新建隔离 Git Worktree | `"existing"` 复用目标目录）及 `readOnly` 直接调用派工通道拉起子会话，自动挂载顶部活态工作台并在运行记录中关联 `itemId` 与 `sessionId`。
3. **零 Token 脚本命令（`actionKind: "command"`）**：在目标沙箱目录内直接执行 `command`（超时 `timeoutSeconds` 5–3600 秒，默认 300 秒），记录退出码与尾部输出摘要（`<= 512` 字符），全程不启动任何 Agent；当 `notifyOnFailure !== false` 且退出码非 `0` 时自动唤醒总管或发出失败提醒。

### 4. Bot 原生自管理工具集（`BOT-SCHED-05`）

在内置 `BotCoreEngine` 工具集与外部底座 `orbis-bot` / `orbis_bot` MCP 服务中同步暴露 5 项工具：
- `schedule_list`：列出当前 Bot 的全部定时任务、下次运行时间与近期执行摘要。
- `schedule_create`：通过自然语言转化创建周期或一次性定时任务（支持预设或 Cron / `RRULE`、`timezone`、`precheckCommand` 及三类动作）。
- `schedule_update`：按 `scheduleId` 修改日程、提示词、前置检查或启停状态，保留原有运行历史。
- `schedule_delete`：删除指定定时任务。
- `schedule_run_now`：立即触发一次手动运行（跳过 `precheckCommand`）。

后台定时唤醒轮次中禁止通过工具新建额外周期任务，防止模型自增殖定时规则。

### 5. 跨版本协议兼容与三端交互规范（`BOT-SCHED-06`）

1. **能力协商与 `v0.1.34` 严格兼容（遵循 ADR-0064）**：
   - 新增能力标识 `HOST_FEATURE_BOT_SCHEDULES = "host.bot.schedules.v1"`，由启用了 Bot 的 Host 在 `device.ready.hostFeatures` 中通告，新版 iOS 与 Android 客户端在 `device.features` 中协商确认。
   - `HostBotSnapshotSchema` 新增可选字段 `schedules?: BotSchedule[]`（每条附带最近 10 条 `recentRuns`）。**仅当对端设备已协商 `host.bot.schedules.v1` 时**，Host 才在发往该设备的 `host.bot.snapshot` / `host.bot.result` 中保留 `schedules`（并按 `deviceAgentView` 过滤不可见 `agentKind`）；未声明该能力的已发版客户端（如 `v0.1.34` 严格 schema 校验端与旧版 App）收到的快照完全剥离 `schedules`，保持双向零破坏互通。
   - 新版移动端连接未通告 `host.bot.schedules.v1` 的旧版 Host 时隐藏定时任务管理面板，不发送未知 `host.bot.control` 动作。
   - `HostBotControlSchema` 新增 `upsert_schedule`、`toggle_schedule`、`delete_schedule`、`run_schedule_now` 四项动作，桌面端通过 `desktop-bridge` 的 `bot.control` 共用同一套校验与持久化逻辑。
2. **三端低干扰陶瓷微新拟态 UI（遵循 ADR-0051 / ADR-0070）**：
   - 桌面端（`OrbisBotPane.qml`）、iOS（`OrbisBotViews.swift`）与 Android（`OrbisBotViews.kt`）在当前 Bot 设置/抽屉内提供一致的「定时任务」管理区：展示任务名称、频率与下次运行时间摘要、最近一次运行状态徽标及独立启停开关（触控热区 `>= 48pt/dp`），点击任务可展开查看近期运行记录、立即运行、编辑或删除。
   - 新建/编辑面板支持预设频率（每小时、每天、工作日、每周、单次、自定义 Cron）、执行方式（唤醒总管、直派工人、脚本命令）与折叠式高级前置检查命令（`precheck`），界面零冗余说明段落、零 `·` 分隔符。

---

## 代码指针

- 协议契约与校验：`packages/protocol/src/host-bot.ts`、`packages/protocol/src/host-bot.test.ts`
- 日程解析与时区日历：`packages/host/src/bot-schedule-calendar.ts`、`packages/host/src/bot-schedule-calendar.test.ts`
- Host 定时调度器、持久化与运行台账：`packages/host/src/bot-schedules.ts`、`packages/host/src/bot-schedules.test.ts`
- Bot 编排接入、原生工具与能力裁剪：`packages/host/src/bot-manager.ts`、`packages/host/src/bot-fleet.ts`、`packages/host/src/bot-tools.ts`、`packages/host/src/bot-engine.ts`、`packages/host/src/bot-mcp-server.ts`、`packages/host/src/bot-preamble.ts`、`packages/host/src/device-agent-visibility.ts`、`packages/host/src/host-service.ts`
- 桌面端：`packages/windows-host/src/HostController.h`、`packages/windows-host/src/HostController.cpp`、`packages/windows-host/src/qml/OrbisBotPane.qml`、`packages/windows-host/src/tests/OrbisBotDesktopTest.cpp`
- iOS 客户端：`ios/Orbis/Orbis/Presentation.swift`、`ios/Orbis/Orbis/OrbisStore.swift`、`ios/Orbis/Orbis/HostBot.swift`、`ios/Orbis/Orbis/OrbisBotViews.swift`、`ios/Orbis/Tests/HostBotTests.swift`
- Android 客户端：`android/app/src/main/java/com/orbising/orbis/AgentFeatureNegotiation.kt`、`android/app/src/main/java/com/orbising/orbis/HostConnection.kt`、`android/app/src/main/java/com/orbising/orbis/HostBot.kt`、`android/app/src/main/java/com/orbising/orbis/OrbisBotViews.kt`、`android/app/src/test/java/com/orbising/orbis/HostBotTest.kt`
- 多语言目录：`localization/mobile.json`

## 验证与交付状态

- 自动验证：Protocol schema 单测、Cron/RRULE/DST 时区与错峰补跑单测、Host `faux` 引擎端到端与 `v0.1.34` 跨版本互通测试、Swift Package 单测、Android JUnit 单测、macOS Desktop CMake/CTest 测试（证据见本任务 `.artifacts/bot-scheduled-tasks/`）。
- 手动与 UI 验证：Desktop 宿主界面、iOS 模拟器与 Android 模拟器实机交互测试。
- 部署与用户验收：当前在独立工作树验证，待用户最终验收。
