# ADR-0115: 统一会话内核与 Bot 可插拔特性配置（SessionProfile）

- 状态：Accepted（Phase 0–1 已实施；Phase 2–5 按本决策演进）
- 日期：2026-12-14
- 关联：ADR-0038（线路截断与取全文）、ADR-0045（工具摘要与按需读取）、ADR-0064（协议兼容边界）、ADR-0107（Orbis Bot 常驻总管）、ADR-0111（项目范围多 Bot）、ADR-0114（Bot 自主掌控与极简基建）

---

## 背景

在多引擎 Bot 演进过程中，Host 侧针对 AGY、Claude Code、Codex 与 Pi 平行重写了四套独立的 `BotEngineAdapter`（合计 7,000 余行协议解析、流式拼装、工具跟踪、审批与重试逻辑），并经由极窄的 `BotCoreStreamEvent` 汇总到 `BotForemanBackend` 自行重建 `RecoverableSessionSource` 与消息流。

这种平行实现导致普通会话与 Bot 会话在底层彻底割裂：

1. **能力持续脱节**：普通会话已具备的单轮大输出分段防截断（如 AGY `assistantSegment`）、上下文占用（`contextUsage`）、后台子任务清单（`execution.tasks`）、压缩与重试活动（`execution.activity`）、工具完整输出按需读取（`tool.content.request`）、回合文件变更 Diff（`turn.changes`）、富交互问卷（`questionnaire` / `multi-select`）、结构化附件与缩略图、原生 `steer` 以及重启后完整工具历史回放，在 Bot 中无法自动同步，每补一项都要在多套适配器中重复手搬。
2. **身份与裁剪靠分散特判**：普通会话与 Bot 会话在功能本质上共享同一套引擎执行模型，差别只在于哪些能力开启、哪些能力关闭（例如目录可见性、单目录 Git 分支、历史分支树、Orbis MCP 自动放行）。在缺少声明式策略的情况下，Host 与移动端都堆积了大量硬编码分支。

---

## 架构决策

### 1. 单一事实源引擎层（Single Source of Truth）

每种 Agent 引擎在 Host 中只保留一套标准运行时实现（`AgyRuntime`、`CodexRuntime`、`ClaudeModsBridge` / Claude 后端、Pi 后端，以及内置无外部依赖的 `OrbisCoreBackend`）。普通会话与 Bot 会话均运行在相同的标准会话状态机之上，不再平行维护第二套 `bot-engine-*.ts` 协议客户端。

### 2. 声明式会话特性配置（`SessionProfile` / `SessionFeatureFlags`）

会话的差异通过显式、可组合的 `SessionProfile` 表达，而非靠复制引擎代码实现：

| 特性开关 | 普通会话默认 | Bot 主会话默认 | 说明 |
|---|---|---|---|
| `catalogVisible` | `true` | `false` | 是否出现在普通会话目录；关闭时自动从目录列表隐藏底层原生会话 ID |
| `workingBranch` | `true` | `false` | 是否追踪单目录 Git 分支（Bot 以多项目 `projectDirs` 为边界） |
| `historyTree` | `true` | `false` | 是否开放历史分支树与回溯（Bot 默认保持线性主对话心智） |
| `turnFileChanges` | `true` | `true` | 是否按轮次追踪工作区文件变更 Diff |
| `nativeSlashCommands` | `true` | `true` | 是否暴露引擎原生 slash 命令；Bot 通过 `allowedNativeSlashCommands` 白名单保留 `model` / `thinking` / `compact` 等安全命令 |
| `allowSessionClose` | `true` | `false` | 是否向移动端暴露主动关闭会话能力（Bot 生命周期由 Bot 设置托管） |
| `contextUsage` | `true` | `true` | 是否上报上下文长度与窗口占用 |
| `backgroundTasks` | `true` | `true` | 是否上报 `execution.tasks` 后台子 Agent 与命令清单 |
| `executionActivity` | `true` | `true` | 是否上报上下文压缩与自动重试状态 |
| `toolContentOnDemand` | `true` | `true` | 是否支持按需取回工具完整输出 |
| `wireSegmentation` | `true` | `true` | 是否启用长轮次输出分段防截断 |
| `richInteractions` | `true` | `true` | 是否支持多选与问卷交互审批 |
| `artifactsAndThumbnails` | `true` | `true` | 是否保留结构化附件块与缩略图 |
| `autoApproveOrbisMcp` | `false` | `true` | 是否自动放行 Orbis Foreman MCP 工具，其余工具仍走标准审批策略 |

策略拦截统一由 `packages/host/src/session-profile.ts` 在三处边界执行：
- **事件出口**（`shouldForwardSessionEvent`）：按 `backgroundTasks`、`executionActivity` 等开关过滤发往设备的 `RuntimeEvent`。
- **元数据出口**（`applySessionMetadataPolicy`）：按 `contextUsage` 等开关裁剪，并叠加 Bot 身份（`name`、`sessionName`、`botRole: "foreman"`、`cwd`）。
- **能力清单出口**（`applySessionCapabilitiesPolicy`）：按 `allowSessionClose` 与 `allowedNativeSlashCommands` 过滤原生命令，并叠加 Bot 的 `skill:*` 与自定义命令。

### 3. 统一托管会话句柄（`ManagedSessionHandle`）与 0-Token 懒启动

标准后端通过 `openManagedSession(...)` 返回 `ManagedSessionHandle`，直接复用其标准 `Active` 会话状态机，对外呈现固定的 `publicRuntimeId`（如 `orbis-bot` / `orbis-bot:<botId>`），同时对内维护原生会话 ID 映射：

- **0-Token 冷启动**：Host 启动或切换到 Bot 时不唤醒外部 CLI；未发消息前由 `BotForemanBackend` 提供轻量的本地缓存与待机元数据。
- **按需无缝接管**：首条用户消息、后台唤醒或在线配置变更触发 `openManagedSession(...)`，拉起或加载底层原生会话（`session/load`），随后所有 `RuntimeCommand`（`session.sync`、`user_message`、`user_message.cancel`、`stop`、`slash.execute`、`permissions.update`、`interaction.respond`）、`readSessionEntry`、`announce` 与 `syncNotifications` 直接路由到标准后端会话。
- **业务叠加层解耦**：`BotManager` 仅负责 Soul / Memory 提示词注入、所有权轮次上下文（Owner Turn）、MCP 工具鉴权与服务、多项目目录边界、Workbench 台账与后台通知（`BotNotice`），不再解析任何底层引擎帧协议。
- **断线保活**：底层引擎连接断开时仅通知托管会话退回待机并保留已提交历史，不将 Bot 自身标为离线；下一轮对话自动重连并恢复持久化原生会话 ID。

### 4. 协议与移动端兼容性

本架构不新增或破坏任何既有线路协议字段（ADR-0064）。普通会话已使用的 `RuntimeMetadata.contextUsage`、`execution.tasks`、`execution.activity`、`interaction.requested`（含 `questionnaire`）、分段 `ChatMessage` 与 `session.entry.request` 直接复用于 Bot 的 `orbis-bot` / `orbis-bot:<botId>` 运行时，已发版 Android / iOS 客户端无需升级即可生效。

---

## 分阶段演进路线

- **Phase 0（骨架与策略契约）**：落地 `session-profile.ts`（`SessionFeatureFlags`、`SessionProfile`、`ManagedSessionHandle` 及策略过滤器）并在 `BotForemanBackend` 接入通用托管会话路由。
- **Phase 1（AGY 率先统一）**：在 `AgyRuntime` 提供 `openManagedSession(...)` 复用标准 `Active` 会话路径，删除 `bot-engine-agy.ts` 与 `openExternalSession` 平行通道；AGY Bot 同步获得单轮分段防截断、`contextUsage`、`execution.tasks`、问卷审批、`session/load` 完整工具回放与 `readSessionEntry`。
- **Phase 2（Codex 统一）**：在 `CodexRuntime` 提供 `openManagedSession(...)`，移除 `bot-engine-codex.ts`，同步原生 `steer`、`execution.activity`、工具按需详情与富问卷。
- **Phase 3（Claude Code 统一）**：统一无头 Claude 会话通道，移除 `bot-engine-claude.ts`。
- **Phase 4（Pi 统一与 `OrbisCore` 标准化）**：统一 Pi 会话通道并移除 `bot-engine-pi.ts`；将内置 `BotCoreEngine` 对齐标准 `ManagedSessionHandle`（补齐压缩活动、工具全文按需读取与结构化附件）。
- **Phase 5（移动端去特判收口）**：清理 Android / iOS 中不属于 Bot 壳层的 `isBotMainChat` 分叉，改为由后端下发域与能力驱动。

---

## 代码指针

- 策略契约与托管会话接口：`packages/host/src/session-profile.ts`
- AGY 统一会话入口与审批自动放行：`packages/host/src/agy-runtime.ts`、`packages/host/src/agy-approval.ts`
- Bot 托管会话路由与 AGY 待机桥接：`packages/host/src/bot-foreman-backend.ts`、`packages/host/src/bot-manager.ts`、`packages/host/src/bot-managed-agy.ts`
- 专项回归测试：`packages/host/src/session-profile.test.ts`、`packages/host/src/agy-runtime.test.ts`、`packages/host/src/bot-managed-agy.test.ts`、`packages/host/src/bot-foreman-backend.test.ts`、`packages/host/src/bot-multi-engine.test.ts`
