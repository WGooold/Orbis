# ADR-0132：Claude Code 远程交互硬化、零 Node 进程内长轮询审批与 compact-v2 权限/降级守卫

- 日期：2026-12-23
- 状态：Implemented（已合入 `main` @ `083a96f4`，通过 `claude-mod` / `host` / Android / iOS 单元测试，以及 `Claude Code v2.1.352` 零 `node` `PATH` + 第三方网关 + iOS 模拟器端到端实机级回归验证）
- 关联：[ADR-0031](0031-host-permission-management.md)（权限管理契约）、[ADR-0032](0032-host-owned-agent-state-model.md)（统一 Agent 状态模型）、[ADR-0033](0033-claude-code-tui-mods-integration.md)（Claude Code TUI Mods 双向接入）、[ADR-0064](0064-protocol-compatibility.md)（已发版协议兼容边界）、[ADR-0067](0067-host-app-field-transport-rules.md)（`compact-v2` 字段传输与表示降级规则）

## 背景与问题归因

在 `Claude Code v2.1.352` 原生独立二进制环境、第三方 Anthropic 兼容网关以及手机前后台切换（锁屏/切后台重连）实测中，Claude Code 远程审批、竞答问卷（`AskUserQuestion`）与 `compact-v2` 顶部权限胶囊暴露出 5 个环环相扣的可靠性缺口：

1. **外部命令 Hook 强依赖 `PATH` 中的 `node`，且 Mods 单次 HTTP 请求受约 30 秒超时约束**：
   - 既有 `packages/claude-mod/hooks/classic-hooks.json` 通过 `"command": "node \"${CLAUDE_PLUGIN_ROOT}/scripts/claude-hook-bridge.mjs\""` 拉起外部 Node 子进程阻塞等待审批。官方原生独立二进制版 Claude Code（如 `v2.1.352`）本身无需安装 Node.js；在未将 `node` 暴露到 GUI / 终端 `PATH`（如 nvm/fnm 未初始化或纯净机器）的环境下，经典命令 Hook 直接执行失败，手机收不到任何 `PermissionRequest`。
   - 若直接把 `classic.PermissionRequest` 迁入 Mods 进程内（`register.ts`），单次阻塞等待长达 570 秒的 HTTP 请求又会被 Mods 运行时内置请求超时截断，且用户在电脑 TUI 按 `Esc` / 拒绝关闭原生确认框时，旧单次请求缺少即时取消通道，手机卡片会残留到下一事件。
2. **手机短暂锁屏或切后台期间触发的非阻塞审批与竞答问卷被立即丢弃**：
   - `ClaudeHookBridge` 原先对所有交互统一检查 `hasRemoteDevice()`（当前瞬间是否存在活跃设备链路）。只要 Claude 触发 `PermissionRequest` 或 Mods 竞答 `AskUserQuestion` 的瞬间用户手机恰好锁屏或切在后台，`#accept` / `raceQuestion` 立即返回 `passthrough()` 不建挂起项；用户几秒后解锁手机重连时，会话页看不到待批卡片，只能跑回电脑终端处理。
3. **第三方网关下新会话落入仅限本地确认的 `auto` 权限模式，且手动 `auto` 会话缺少切回指引**：
   - 在配置了非官方网关（自定义 `ANTHROPIC_BASE_URL` / `apiBaseUrl` 或协议选择器）且未显式指定 `permissions.defaultMode` 的环境中，新版 Claude Code 启动后可能落入本地分类器 `auto` 权限模式：该模式下的本地确认框不向远程派发可审批的 `PermissionRequest`，导致从手机新建的会话无法在手机审批。
   - 同时，用户在电脑终端手动以 `auto` 模式启动会话并卡在 `waiting_local_interaction` 时，TUI 状态栏与手机端原先仅显示笼统的「等待电脑端处理」，未提示按 `Shift+Tab` 即可切回手机审批模式。
4. **`compact-v2` 统一状态模型未向只读 `permissionManagement` 后端投影 `permissions` 领域**：
   - `ClaudeModsBridge` 原先仅在 `RuntimeMetadata` 中输出 `permissionManagement` 而未填充 `permissions`，且 `AgentStateFacts` 的 `permissionsValue()` 在 `metadata.permissions === undefined` 时直接返回 `null`。切到 `compact-v2` 的客户端从 `permissions` 状态领域渲染会话顶栏胶囊，导致 Claude Code 会话的 `permissions` 领域长期不进入 `ready`，顶栏权限模式胶囊缺失。
5. **未知/离线作用域错误快照与 `launch:` 占位订阅误触发 `compact-v2` 降级**：
   - iOS 在新建会话终端尚未握手前对客户端本地 `launch:<id>` 占位项发起了 `agent.state.request`，而 `HostService` 对未知/离线作用域返回的带 `error` 的 `agent.state.snapshot` 未回显请求的 `stateFormat`。iOS 与 Android 客户端此前将一切 `type == "agent.state.snapshot" && stateFormat == null` 视为不支持 `compact-v2` 的旧版 Host，进而把整条连接的表示格式永久误降级至 `compact-v1` / legacy（Android 还会对带 `error` 的快照尝试执行 `StateDeltas.expand` 触发无谓重刷）。

## 决策摘要

在不提升线协议版本号、保持与已发布 `v0.1.36` 双向兼容的前提下，建立五项跨 `claude-mod`、`host` 与 iOS/Android 客户端的行为契约：

| 契约 ID | 行为契约 |
| --- | --- |
| `CLAUDE-REMOTE-01` | **零 Node 进程内 20s 分片长轮询审批**：内置插件升至 `0.1.15`，清空 `hooks/classic-hooks.json` 的外部命令 Hook，改由 `register.ts` 进程内监听 `classic.PermissionRequest`。插件以 `_orbis_client_id` + `_orbis_poll_ms: 20_000` 发起首窗，超窗收到 `{ orbisPendingRequestId }` 后以 `_orbis_resume_id` 循环续轮询直至总超时（默认 570s）或收到 `allow` / `deny`；Host 维护 `POLL_GAP_GRACE_MS = 10_000` 轮询换窗宽限期，并在 `next.signal` 中止时接收 `_orbis_abort_client_id` 立即销账撤卡。 |
| `CLAUDE-REMOTE-02` | **已配对设备离线期间保留非阻塞审批与竞答问卷**：`ClaudeHookBridge` 区分 `hasRemoteDevice`（当前有活跃链路）与 `canAwaitRemoteDevice`（存在未吊销的已配对设备）。不阻塞原生 TUI 的交互（`PermissionRequest` 与 Mods 竞答 `AskUserQuestion`）以 `canAwaitRemoteDevice` 为准保留在 `#pending` 中，手机解锁重连后经快照同步立即呈现；会阻塞原生界面的旧版非竞答 `PreToolUse` 仍严格要求 `hasRemoteDevice`，离线时立即放行回退本地。 |
| `CLAUDE-REMOTE-03` | **第三方网关启动默认 `--permission-mode manual` 与 `auto` 模式 `Shift+Tab` 双端提示**：`TerminalClaudeLauncher` 通过 `claudeNeedsManualPermissionFallback` 检查用户、项目、worktree 与 managed 各层配置；仅当生效端点为第三方网关且任何配置层均未显式声明 `permissions.defaultMode` 时自动传入 `--permission-mode manual`（显式配置一律原样尊重）。电脑手开 `auto` 会话进入无挂起远程请求的本地等待时，TUI 状态栏与 iOS/Android 会话页统一提示按 `Shift+Tab` 切回手机审批。 |
| `CLAUDE-REMOTE-04` | **只读权限管理适配器的 `compact-v2` `permissions` 领域投影**：`ClaudeModsBridge` 在上报 `permissionManagement` 时同步输出 `permissions: { sandbox: "unknown", approvalPolicy: permissionMode }`；`AgentStateFacts` 在 `permissions` 或 `permissionManagement` 任一存在时均生成 `availability: "ready"` 的 `AgentPermissionsState`（缺省回退 `{ sandbox: "unknown", approvalPolicy: currentValue ?? "unknown" }`），确保 `compact-v2` 正常渲染并实时更新顶栏权限胶囊。 |
| `CLAUDE-REMOTE-05` | **错误快照 `stateFormat` 回显、防误降级守卫与 `launch:` 占位拦截**：`HostService` 在未知/离线作用域返回错误 `agent.state.snapshot` 时原样回显请求 `stateFormat`；iOS `AgentState` 跳过 `launch:` 前缀占位会话的远程状态订阅；iOS 与 Android 仅在 `error == null` 且缺少 `stateFormat` 时才判定旧 Host 表示不支持并执行降级或 `StateDeltas.expand`，彻底消除业务错误快照导致的 `compact-v2` 误降级。 |

## 详细设计

### 1. `claude-mod@0.1.15` 进程内分片长轮询与即时取消（`CLAUDE-REMOTE-01`）

1. **进程内接管 `classic.PermissionRequest`**：
   - `packages/claude-mod/hooks/classic-hooks.json` 收敛为空表 `{ "hooks": {} }`，`AskUserQuestion` 已由 Mods `tool.call` 双端竞答（[ADR-0033 §21](0033-claude-code-tui-mods-integration.md)）承接，`PermissionRequest` 则由 `register.ts` 的 `on("classic.PermissionRequest", ...)` 在 Claude Code 自身运行时内直接处理，彻底消除对系统 `PATH` 中 `node` 可执行文件的依赖。
   - 保留 `scripts/claude-hook-bridge.mjs` 仅作独立脚本兼容，并为其补充 `~/.pi-remote/loopback.json` 旧状态目录发现回退。
2. **20s 分片窗口 + 10s 换窗宽限期 + `AbortSignal` 联动**：
   - `ClaudeHookBridge.#accept` 检测到 `_orbis_poll_ms`（夹紧至 `50ms..25_000ms`，默认 `20_000ms`）时，创建总生命周期定时器（默认 `570_000ms`）并进入 `#awaitPollWindow`。
   - 单个 20s 轮询窗口到期仍未结算时，HTTP 立即返回 200 `{ orbisPendingRequestId: requestId }`，同时在 `Pending` 上启动 `10_000ms` 的 `pollGapTimer`；插件紧接着携带 `{ _orbis_resume_id: requestId, _orbis_poll_ms: 20_000 }` 续接下一窗口并清除 `pollGapTimer`。若插件进程崩溃或断连超过 10 秒未续轮询，Host 自动以 `"disconnected"` 结算并释放 `waiting_local_interaction` 状态。
   - 若用户在电脑 TUI 原生弹窗先做了决定或按 `Esc` 取消，Mods 触发 `next.signal` 的 `abort` 事件，插件异步发送 `{ _orbis_abort_client_id: clientPollId }`，Host 立即将对应挂起项结算为 `passthrough()` 并广播 `interaction.cancelled`（`reason: "disconnected"`），无任何不可用时延。

### 2. 已配对设备离线挂起保留与阻塞 Hook 区分（`CLAUDE-REMOTE-02`）

- `HostService` 初始化 `ClaudeHookBridge` 时注入：
  - `hasRemoteDevice: () => [...this.#links.values()].some(link => link.active !== undefined)`
  - `canAwaitRemoteDevice: () => this.#store.devices.some(device => !device.revoked)`
- `ClaudeHookBridge` 按交互是否阻塞电脑 TUI 分流：`nonBlocking = parsed.hook === "PermissionRequest" || raced`。非阻塞交互在原生 TUI 上本来就同时开着对话框，电脑随时可答，因此在手机锁屏断连期间安全保留挂起项；而旧版未竞答的 `PreToolUse` 会挂起原生执行且不展示原生问题框，在手机不在线时保持立即 `passthrough()`，绝不卡死本地终端。

### 3. 第三方网关启动权限兜底与 `auto` 模式双端指引（`CLAUDE-REMOTE-03`）

- `claudeNeedsManualPermissionFallback` 按优先级聚合 `<configDir>/settings.json`、`<cwd>/.claude/settings.json`、`<cwd>/.claude/settings.local.json`、非 Windows 下 `claudeWorkspaceTrustRoot` 的 `.claude/settings.local.json`、系统 `managed-settings.json` 以及启动进程 `env`：
  - 任一层定义了非空 `permissions.defaultMode` -> 返回 `false`（绝不覆盖用户或项目显式偏好）；
  - 未定义 `defaultMode`，且 `ANTHROPIC_BASE_URL` / `apiBaseUrl` 指向非 `https://api.anthropic.com` 地址，或任一 `claudeProtocolSelectors` 为 `"1"` / `"true"` -> 返回 `true`，由 `TerminalClaudeLauncher` 自动追加 `--permission-mode manual`。
- 手动启动的 `auto` 模式会话在 `nativeWaitingDialog && pendingInteractions === 0` 时：
  - TUI 状态栏展示：`Orbis：自动模式的本地确认不会发往手机；按 Shift+Tab 切换权限模式即可在手机审批`；
  - iOS（`RuntimeSummary.claudeLocalWaitMessage`）与 Android（`RuntimeSummary.claudeLocalWaitMessage()`）根据 `permissionManagement` 中 `mode == "auto"` 展示多语言本地化提示（`localization/mobile.json` 唯一事实源生成）。

### 4. `compact-v2` 权限领域投影与错误快照不降级契约（`CLAUDE-REMOTE-04` / `CLAUDE-REMOTE-05`）

- **权限领域合成**：`AgentStateFacts` 的 `permissionsValue(metadata)` 改为当 `metadata.permissions !== undefined || metadata.permissionManagement !== undefined` 时返回完整 `AgentPermissionsState`，使只具备只读 `permissionManagement` 的后端在统一模型中同样发布 `availability: "ready"` 的 `permissions` 领域。
- **错误快照与占位隔离**：
  - `HostService` 对未知 `scope` 返回的错误快照补齐 `...(request.stateFormat === undefined ? {} : { stateFormat: request.stateFormat })`。
  - iOS `AgentState.subscribe` 增加 `!runtime.runtimeId.hasPrefix("launch:")` 与 `!session.hasPrefix("launch:")` 前置守卫，避免尚未真正建连的客户端草稿占位请求触发未知作用域错误。
  - iOS `AgentState.consume` 与 Android `AgentStateRead.needsLegacyRetry`、`RemoteState.withAgentStateSnapshot`、`HostConnection` 统一限定：携带 `error` 的 `agent.state.snapshot` 即使未带 `stateFormat`（例如连接旧版 `v0.1.36` Host 查询离线会话）也直接记录该作用域错误，**不触发** `compact-v2 -> compact-v1 -> legacy` 表示格式降级，也**不进入** `StateDeltas.expand`。

## 协议与兼容性影响（ADR-0064）

- **加密设备线协议无破坏性变更**：`PROTOCOL_VERSION` 不变，未新增必填线协议字段。
  - 新 App 连接旧 `v0.1.36` Host：查询离线/未知会话收到不带 `stateFormat` 的错误快照时，新 App 正确记录错误且保持 `compact-v2` 不误降级；连接真正不支持 `compact-v2` 的更早期 Host 时，成功快照缺少 `stateFormat`（`error == null`）或返回 `protocol.error` 仍按原规则逐级降级。
  - 旧 `v0.1.36` App 连接新 Host：未知作用域错误快照回显请求自身的 `stateFormat`（旧 App 请求什么格式就收到什么格式，legacy 请求不请求则不附带），`permissions` 与 `permissionManagement` 同时就绪，兼容旧端元数据与新端领域读取。
- **本机 Loopback Hook 兼容**：
  - 新 Host 同时兼容旧插件（单次长连接无 `_orbis_poll_ms`）与新插件 `0.1.15`（20s 分片长轮询 `_orbis_poll_ms` / `_orbis_resume_id` / `_orbis_abort_client_id`）。
  - 若新插件 `0.1.15` 连接到未升级的旧 Host：旧 Host 把带 `_orbis_poll_ms` 的首包当作普通 `PermissionRequest` 同步等待并返回决策；若旧 Host 返回无法识别的空包或异常，插件 `register.ts` 自动 `return await next(event)` 无缝交回原生 TUI 对话框裁决。

## 代码指针

- 插件进程内 `PermissionRequest` 长轮询与 `auto` 状态栏指引：`packages/claude-mod/src/register.ts`、`packages/claude-mod/hooks/classic-hooks.json`、`packages/claude-mod/scripts/claude-hook-bridge.mjs`、`packages/claude-mod/.claude-plugin/plugin.json`
- Host 分片长轮询、10s 宽限期、客户端 abort 与离线配对设备挂起保留：`packages/host/src/claude-hook-bridge.ts`、`packages/host/src/host-service.ts`
- 第三方网关 `--permission-mode manual` 启动检测：`packages/host/src/claude-startup.ts`（`claudeNeedsManualPermissionFallback`）、`packages/host/src/claude-launcher.ts`
- `compact-v2` `permissions` 领域投影与错误快照 `stateFormat` 回显：`packages/host/src/claude-mods-bridge.ts`、`packages/host/src/agent-state-facts.ts`、`packages/host/src/host-service.ts`
- Android / iOS `compact-v2` 防误降级、`launch:` 占位过滤与 `auto` 模式本地等待提示：
  - Android：`android/app/src/main/java/com/orbising/orbis/AgentModelState.kt`、`HostConnection.kt`、`ModelInterests.kt`、`OperationKinds.kt`、`LocalizationCatalog.kt`
  - iOS：`ios/Orbis/Orbis/AgentState.swift`、`Models.swift`、`ChatScreenPublications.swift`、`LocalizationCatalog.swift`
  - 共享词条源：`localization/mobile.json`

## 验证记录

- **`claude-mod` 插件单元测试**：`packages/claude-mod/tests/permissions.test.ts`、`packages/claude-mod/tests/send-now.test.ts` 通过——覆盖无外部 Node 子进程的进程内 `classic.PermissionRequest` 转发、跨 20s 轮询窗口的 `orbisPendingRequestId -> _orbis_resume_id` 续接、`updatedPermissions`（`acceptEdits`）回传，以及 Host 空透传时回退原生 TUI。
- **Host 单元测试**：`packages/host/src/claude-hook-bridge.test.ts`、`claude-startup.test.ts`、`claude-launcher.test.ts`、`agent-state-facts.test.ts` 通过——覆盖配对手机离线期间保留 `PermissionRequest` 与竞答 `AskUserQuestion` 且不阻塞旧 `PreToolUse`、20s 分片轮询窗口与 `_orbis_abort_client_id` 即时撤卡、第三方网关无 `defaultMode` 自动传 `--permission-mode manual`（显式配置不覆盖），以及只读 `permissionManagement` 的 `permissions` 领域 `ready` 投影。
- **Android / iOS 单元测试**：`AgentModelConsumerTest.kt`（`claudeLocalWaitYieldsToApprovalsAndClearsOnResume`）与 `AgentStateTests.swift`（`claudeLocalWait`、`launchPlaceholdersAndUnknownScopeErrorsPreserveCompactV2Format`）通过。
- **真实 `Claude Code v2.1.352`（`PATH` 零 `node`）+ 第三方网关 + iOS 模拟器端到端回归**：`ios/Orbis/UITests/OrbisUITests.swift`（`testClaudeRemoteControlLiveManualRegression`，证据归档于 worktree `.artifacts/manual-regression-ios/live-evidence/`）通过——在彻底剔除 `node` 的隔离 `PATH` 与模拟第三方网关下，经真实 `RelayServer` + `HostService` + `TerminalClaudeLauncher` 启动 `Claude Code v2.1.352` TUI，完整验证：
  1. 新建会话默认以 `manual` 权限启动，聊天顶栏正常渲染 `compact-v2` 权限胶囊与权限说明面板；
  2. 手机切后台断连期间触发工具审批，切回前台重连后立即弹出审批面板，点选「允许并自动接受本会话的后续编辑」后顶栏胶囊实时切换为 `acceptEdits` 且后续写入免批通过；
  3. 远程竞答 `AskUserQuestion` 问卷在手机端选择答案后准确回填至原生会话并继续执行；
  4. 电脑端手动以 `--permission-mode auto` 启动并停在本地确认框的会话，首页显示等待角标、会话页准确呈现 `Shift+Tab` 切回手机审批提示。
