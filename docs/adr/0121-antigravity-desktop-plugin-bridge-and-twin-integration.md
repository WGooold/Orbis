# ADR-0121：Antigravity Desktop 原生插件桥接与双生会话接入

日期：2026-12-19（America/Los_Angeles）

Status: accepted

关联：[ADR-0022](0022-codex-desktop-daemon-attachment.md)、[ADR-0032](0032-host-owned-agent-state-model.md)、[ADR-0033](0033-claude-code-tui-mods-integration.md)、[ADR-0045](0045-tool-summaries-and-on-demand-content.md)、[ADR-0049](0049-optimistic-send-and-source-reconciliation.md)、[ADR-0055](0055-agent-input-lifecycle-and-state-coverage.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0068](0068-unified-subagent-inventory-and-app-hints.md)、[ADR-0076](0076-deepseek-harness-desktop-integration.md)、[ADR-0086](0086-kimi-code-native-web-integration.md)、[ADR-0099](0099-antigravity-cli-acp-integration.md)、[ADR-0106](0106-unified-cross-platform-agent-catalog.md)。

## 背景与目标

[ADR-0099](0099-antigravity-cli-acp-integration.md) 通过 Host 独占隔离 profile 启动官方 `agy acp` 子进程接入了 `agy`（Antigravity CLI），具备无头会话、模型与思考档选择、工具审批及订阅配额查询能力，但按边界约定不附着用户正在电脑上打开的 Antigravity Desktop（Antigravity App）窗口与原生桌面会话。

与 Codex Desktop（`codex app-server`）不同，Antigravity Desktop 不提供供外部双客户端直连的本地 WebSocket 会话协议，其官方内置的 Web Remote Control 走 Google 账号绑定的私有反向隧道且不对第三方客户端开放；但 Antigravity Desktop 提供了完整的官方全局插件扩展机制（`~/.gemini/config/plugins/<plugin>/`）：

1. **Sidecars（常驻伴生进程）**：由 Antigravity Desktop 托管生命周期（`restart_policy: "always"`、`agent_permissions.allows_user_interactions: true`），注入官方 `agentapi` CLI，支持 `agentapi new-conversation [--model=<model_id>] <prompt>` 与 Sidecar 专属用户身份续聊 `agentapi send-message --as-user [--model=<model_id>] <conversationId> <prompt>` 主动驱动桌面端会话。
2. **Lifecycle Hooks（确定性同步钩子 `hooks.json`）**：在模型推理循环外通过 `stdin`/`stdout` JSON 同步拦截 `SessionStart`、`PreInvocation`、`PostInvocation`、`PreToolUse`、`PostToolUse` 与 `Stop`，均携带 `conversationId`、`rootConversationId`、`cwd`、`workspacePaths`、`transcriptPath`、`modelName` 等上下文元数据，并支持工具审批决策（`allow` / `auto_approve` / `deny` / `ask`）、步骤注入（`injectSteps`）与循环终止（`terminationBehavior: "terminate"`）。
3. **本机结构化持久存储**：桌面端在 `~/.gemini/antigravity/conversation_summaries.db` 维护会话目录摘要，并在 `~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`（回退 `transcript.jsonl`）实时追加结构化轨迹步骤（`USER_INPUT`、`PLANNER_RESPONSE`、`GENERIC`、`SYSTEM_MESSAGE`）。

本 ADR 采用与 `codex` / `codexDesktop` 相同的双生产品分路，在不包装可执行文件、不修改应用签名、不篡改原生数据库的前提下，新增独立 `AgentKind` **`agyDesktop`**，将 Antigravity Desktop 桌面窗口会话的发现、历史回放、新建/续聊、回合内插话（Steer）、忙时排队（Follow-up）、远程停止（Stop）、工具权限审批、`ask_question` 交互问卷、子代理库存与按需拉起体验全面对齐 `codexDesktop`。

## 决策

### 1. 统一目录、双生身份与向后兼容门禁（`AGY-DESKTOP-01`）

- **对称双生目录（[ADR-0106](0106-unified-cross-platform-agent-catalog.md)）**：在唯一事实源 `shared/agent-catalog.json` 中将 `agy` 与新增的 `agyDesktop` 结为对称双生家族（`family: "agy"`，`families.agy: ["agy", "agyDesktop"]`）：
  - `agy`：`twinKind: "agyDesktop"`，右下角变体角标设为 `"terminal"`，维持既有 `agy:` 前缀与 `ADR-0099` 隔离 ACP 行为不变；
  - `agyDesktop`：`twinKind: "agy"`，变体角标设为 `"desktop"`，`ownsComputerWindow: true`，`viewOnlyClose: true`，关闭影响文案与 `codexDesktop` 一致（`"只退出手机视图，不会停止电脑端的工作。"`），运行态与会话 ID 统一使用 `"agy-desktop:"` 前缀（最长前缀优先匹配），扩展管理目标归入 `extensionTargets.targets.agy.agentKinds`。
- **协议兼容与设备协商门禁（[ADR-0064](0064-protocol-compatibility.md)）**：
  - 保持 `PROTOCOL_VERSION = 19` 及协议 18 互通基线不变；`WIRE_AGENT_KINDS` 严格保留既有 12 项枚举顺序，在末尾追加 `"agyDesktop"`。
  - 新增能力标识 `DEVICE_FEATURE_AGY_DESKTOP = "agent.agyDesktop"`，纳入 `device-agent-visibility.ts` 的 `negotiatedAgents` 位掩码与 `AgentEnablementStore` 暴露过滤。
  - Host 支持桌面接入时在 `device.ready.hostFeatures` 宣告 `"agent.agyDesktop"`；新版 iOS / Android 在 `device.features` 中回传并经 `device.ready.deviceFeatures` 确认后才解锁 `agyDesktop`。
  - 未声明 `"agent.agyDesktop"` 的已发版旧客户端（`v0.1.34`、`android-v0.1.63` 等）在 `device.ready`、`agent.enablement`、`session.list.result`、`catalog`、`backends`、`management`、`diagnostics`、`host.resources` 与 `host.bot` 中完全不可见 `agyDesktop`，且 Host 拒绝未协商设备的 `agyDesktop` 请求。

### 2. 受管全局插件自动装配与所有权边界（`AGY-DESKTOP-02`）

- Host 启用 `agyDesktop` 时，在 `<geminiConfigDir>/plugins/orbis-agy-desktop/`（默认 `~/.gemini/config/plugins/orbis-agy-desktop/`，支持环境变量与测试构造参数隔离覆盖）幂等安装受管全局插件，包含：
  - `plugin.json`：遵循官方 `https://antigravity.google/schemas/v1/plugin.json` 清单规范；
  - `hooks.json`：注册 `SessionStart`、`PreInvocation`、`PostInvocation`、`PreToolUse`（`matcher: "*"`）、`PostToolUse`（`matcher: "*"`）与 `Stop` 六类处理器，统一通过跨平台 `node ./scripts/orbis-hook.mjs` 执行（兼容 macOS/Linux `sh` 与 Windows `cmd.exe`）；
  - `sidecars/bridge/sidecar.json` 与 `sidecars/bridge/bridge.mjs`：声明 `command: "node"`、`args: ["bridge.mjs"]`、`restart_policy: "always"`，不声明静态必填 `arguments` 以免阻塞冷启动；
  - `.orbis-managed.json`：记录 Orbis 管理标记与内容版本。若目标目录已存在且无 `.orbis-managed.json` 标记，Host 拒绝覆盖并报告插件冲突诊断。
- Host 同步以原子写更新 `<geminiConfigDir>/config.json` 中的 `plugins["orbis-agy-desktop"].enabled = true`（完整保留用户原有的 `plugins`、`sidecars`、`userSettings` 等字段）；当用户在 Host 停用 `agyDesktop` 时，将其置为 `false` 并停止回环桥接服务，不终止或重启用户正在使用的 Antigravity Desktop 应用。

### 3. 三平面本地回环桥接与接入状态机（`AGY-DESKTOP-03`）

- **认证回环桥（`AgyDesktopBridgeServer`）**：Host 在 `127.0.0.1:0` 启动 HTTP JSON 桥接服务，每次启动生成 32 字节 CSPRNG Bearer Token，以 `0600` 权限写入 `<pluginDir>/runtime/bridge-endpoint.json`。所有来自 Hook 与 Sidecar 的请求必须校验 Bearer Token 与回环来源地址。
- **Sidecar 平面**：Antigravity Desktop 运行期间自动拉起 `bridge.mjs`。Sidecar 定期向 `/v1/sidecar/heartbeat` 上报进程存活、`agentapi` 可执行路径（Windows 下优先解包 `<antigravityDataDir>/bin/agentapi.bat` 至底层 `language_server.exe` 以绕开 `cmd.exe` 多行/特殊字符转义，macOS 回退 `<antigravityDataDir>/bin/agentapi` 与应用包内 `language_server`）及分配的 `projectId`，并通过长轮询 `/v1/sidecar/poll` 领取 Host 下发的 `new-conversation` / `send-message --as-user`（均携带可选 `--model=<model_id>`）任务，执行完成后向 `/v1/sidecar/result` 提交退出码与输出。
- **Hooks 平面**：`orbis-hook.mjs` 将每次生命周期事件 POST 至 `/v1/hook`。为应对官方用户级 `PreToolUse` 默认 fail-open（非零退出码、超时或非法 JSON 均会放行）的机制，脚本对一切内部异常均以 `exit 0` 输出明确 JSON：未连接 Host 或无活跃移动端会话接管时立即返回 `{}`（毫秒级直通，零干扰桌面本地操作）；处于移动端审批门禁期间若连接中断，按会话策略安全回退为 `{"decision": "ask"}`（交还桌面弹窗）或 `{"decision": "deny"}`（手机无人值守发起的会话）。
- **接入状态分档（对齐 `codexDesktop`）**：Host 维护并向桌面端 Qt UI 发布精确接入状态 `attached`（Sidecar 心跳在线且 `agentapi` 可用）、`closed`（桌面应用已安装但未运行/Sidecar 未就绪，仍支持离线历史浏览与按需打开）、`notInstalled`（未检测到 Antigravity Desktop 应用与数据目录）、`error`（插件冲突或桥接启动失败，附带具体原因）。

### 4. 离线目录发现、来源过滤与按需启动（`AGY-DESKTOP-04`）

- **只读桌面目录**：Host 使用内置 `node:sqlite`（`DatabaseSync`，`readOnly: true`）只读查询 `<antigravityDataDir>/conversation_summaries.db` 的 `conversation_summaries` 表：
  - 仅接纳顶层桌面会话：`source != 'CORTEX_TRAJECTORY_SOURCE_CLI'`、`nesting_depth = 0`、`parent_conversation_id = ''`、`killed = 0`；
  - 将 `workspace_uris`（JSON 数组内的 `file://` URI）解码为规范本机绝对路径作为 `cwd`（无工作区会话回退至用户主目录或 Hook 实测 `cwd`）；
  - 与实时 Hook 已登记但尚未落入摘要表的内存活跃会话合并去重，生成 `agy-desktop:<conversationId>` 目录项。不跨 `agy` 与 `agyDesktop` 合并路由或改写数据。
- **按需拉起桌面应用**：当手机发起新建会话（`L2`）或向离线桌面会话发送消息（`L1`）而 Sidecar 尚未连接时，Host 自动检测并打开已安装的 Antigravity Desktop（macOS `open -a` 应用包、Windows 默认目录/自定义盘符如 `D:\Antigravity`、`agentapi.bat` 推断路径与注册表 `Uninstall` 项，或 `ORBIS_AGY_DESKTOP_APP`），在有界等待窗口内等待 Sidecar 完成心跳握手后再派发 `agentapi` 命令；若未安装或超时未就绪，明确返回启动失败原因，不伪造空会话。

### 5. 高保真轨迹投影、工具库存与按需详情（`AGY-DESKTOP-05`）

- Host 直接按字节偏移增量解析 `<antigravityDataDir>/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`（不存在时回退 `transcript.jsonl`），由文件监视与 Hook 事件双路驱动：
  - **用户输入对账（[ADR-0049](0049-optimistic-send-and-source-reconciliation.md)）**：从 `USER_INPUT` 的 `content` 提取 `<USER_REQUEST>...</USER_REQUEST>` 正文（剥离 `<ADDITIONAL_METADATA>` 等宿主包裹块），并与移动端挂起的乐观发送记录核销，保持确定性 `entryId`（`step:<step_index>`），防止重复气泡。
  - **思考、正文与模型/上下文投影**：从 `PLANNER_RESPONSE` 提取 `thinking` 与 `content`，按 [ADR-0099 AGY-21](0099-antigravity-cli-acp-integration.md) 的 4 KiB 与工具边界规则分段推流；实时提取 `model`（或 Hook `modelName`）更新 `RuntimeMetadata.model`，汇总 `input_tokens + cache_read_tokens + output_tokens` 更新 `RuntimeMetadata.contextUsage`。
  - **工具摘要与按需正文读取（[ADR-0045](0045-tool-summaries-and-on-demand-content.md)）**：将 `PLANNER_RESPONSE.tool_calls` 与后续 `GENERIC` 执行输出步骤按序配对，生成标准化 `ToolSummary`（运行中/成功/失败状态、命令或文件路径标题），并将完整参数、输出与错误写入设备私有 `ToolContentStore` 供移动端按需分页检视；对 `write_file` / `edit_file` 提取目标路径供文件变更展示。

### 6. 回合内插话（Steer）、忙时排队（Follow-up）与精确停止（`AGY-DESKTOP-06`）

- **Steer（回合内插话，对齐 `codexDesktop` `turn/steer`）**：当会话处于 `running` 态且收到 `delivery: "steer"` 的用户消息时，Host 登记排队回执（`message.queued`），并在该会话下一次 `PreInvocation` Hook 触发时返回 `{"injectSteps": [{"userMessage": "<文本>"}]}`，使指令在下一步模型推理前原生注入对话轨迹并立即转入已投递态。
- **Follow-up（回合后排队）**：会话忙时收到的 `followUp`（或默认排队）消息存入会话队列，支持手机端随时撤回；当收到 `Stop` Hook（`fullyIdle: true`）或回合结束时，Host 按序通过 Sidecar 调用 `agentapi send-message <conversationId> <prompt>` 启动下一回合。
- **Stop（远程中断回合，对齐 `codexDesktop` `turn/interrupt`）**：收到 `stop` / `abort` 命令时，Host 标记当前回合 `stopping = true`，立即以 `{"decision": "deny", "reason": "已从 Orbis 停止当前回合"}` 释放该会话正在等待的 `PreToolUse` Hook，并在紧随其后的 `PreInvocation` 或 `PostInvocation` Hook 返回 `{"terminationBehavior": "terminate", "injectSteps": [{"errorMessage": {"userMessage": "已从 Orbis 移动端停止当前回合。"}}]}`，在步骤边界终止执行而不影响后续排队控制。

### 7. 远程工具权限审批、会话权限档位与 `ask_question` 交互问卷（`AGY-DESKTOP-07`）

- **会话级工具审批档位（对齐 `AGY-17`）**：复用移动端「当前会话权限」与 `permissions.update`，支持 `ask`（逐次确认，默认）、`acceptEdits`（自动批准 `write_file` / `edit_file`）与 `autoApprove`（自动批准已识别工具操作）。档位切换即时作用于后续 `PreToolUse` Hook。
- **工具审批卡片**：当已附着移动端的会话在 `PreToolUse` 命中需审批工具（文件写入、Shell 执行 `run_command`/`manage_task`、MCP 调用 `call_mcp_tool`/`mcp_*`）时：
  - 若当前档位已覆盖（如 `acceptEdits` 下的文件编辑或 `autoApprove`），直接返回 `{"decision": "auto_approve"}`；
  - 否则当存在在线已协商移动设备时，挂起该 Hook（最长受 Hook `timeout` 保护）并向手机发送标准 `InteractionRequest` 审批卡（支持「允许一次」、「本会话自动允许编辑/工具」、「拒绝」）；
  - 若当前无移动设备在线、用户取消卡片或超时未决，返回 `{}` 无损交还 Antigravity Desktop 原生权限弹窗（对手机发起的无人值守后台会话则在拒绝时返回 `{"decision": "deny"}`）。
- **原生 `ask_question` 问卷卡片（对齐 `codexDesktop` 移动端问答）**：当 `PreToolUse` 捕获 `toolCall.name === "ask_question"` 且存在在线移动设备时，将其 `args.questions`（题干、`options`、`is_multi_select`）投影为 Orbis 移动端 `Questionnaire` 多题表单卡片。用户在手机端提交选择或自由文本后，Hook 以结构化用户答复通过 `{"decision": "deny", "reason": "User answered via Orbis:\n..."}` 即时回传给模型继续后续步骤，避免无人值守的桌面端卡死在原生选择题弹窗；超时或本地取消则回退 `{}` 交由桌面 UI 处理。

### 8. 子代理库存归并、只退视图与原生模型目录联动（`AGY-DESKTOP-08` ~ `AGY-DESKTOP-10`）

- **子代理库存（`AGY-DESKTOP-08`）**：利用 Hook 载荷中的 `rootConversationId` 将子代理工具审批与状态关联至顶层会话，并复用 `AgyAgentTasks` 解析 `invoke_subagent` / `manage_subagents` 轨迹，统一发布至 `execution.tasks`（`AgentTaskInventory`），iOS / Android 后台任务面板零额外特判直接展示。
- **只退手机视图（`AGY-DESKTOP-09`）**：手机端对 `agyDesktop` 执行关闭仅通过 `orbis-exit-view`（`RUNTIME_VIEW_CLOSE_CAPABILITY`）断开移动端实时订阅并记录被动发现抑制标记（直至桌面会话结束当前忙碌回合或手机显式恢复），绝不关闭电脑窗口或停止正在运行的桌面任务。
- **原生模型目录、配额感知默认值与独立回滚安全账本（`AGY-DESKTOP-10`）**：
  - Host 通过本机 `<antigravityDataDir>/daemon/hub_*.json`（回环 Connect-RPC `GetUserStatus` + `x-codeium-csrf-token`）读取当前登录账号的真实模型清单（`clientModelConfigs` 的 `modelId`、`label`、`MODEL_PLACEHOLDER_M*` 映射与 `quotaInfo.remainingFraction`），并结合 `<antigravityDataDir>/antigravity_state.pbtxt` 的 `last_selected_agent_model` 自动选择用户当前选中且有剩余额度的默认模型：
    - 在建会前 `sessionConfiguration` 暴露真实可选 `models` 与 `defaults.model`；
    - 在会话内通过 `/model`（`runtime.capabilities` `select` 选项）支持随时切换后续消息的模型，并经由 `agentapi new-conversation --model=<id>` 与 `agentapi send-message --as-user --model=<id>` 原生生效；
    - 同时将轨迹中的内部代号（如 `MODEL_PLACEHOLDER_M404`）映射为用户可读模型名（如 `Claude Sonnet 5.5 (Medium)`）。
  - 为保障回滚至旧版 Host（如 `v0.1.34`）时不因未知 `AgentKind` 污染共享 `session-configuration.json`，`HostService` 将 `agyDesktop` 的配置与可恢复启动记录独立持久化在 `<stateDir>/agy-desktop-session-configuration.json`。

### 9. 零前置环境兼容与首启引导加固（`AGY-DESKTOP-11`）

- **零全局 Node 依赖（`PLUGIN_SCHEMA_VERSION = 3`）**：Host 安装插件时将内置 `process.execPath`（`node` / `node.exe`）与检测到的桌面应用路径写入 `runtime/host-node-path.txt` 与 `runtime/host-app-path.txt`，并提供 POSIX `run-hook.sh` / `run-bridge.sh` 与 Windows `run-hook.cmd` / `run-bridge.cmd` 多级回退引导（优先 Host 内置 Node，依次回退系统 `PATH`、Homebrew / nvm / fnm / volta 及桌面端 `ELECTRON_RUN_AS_NODE=1`；Hook 极端无运行时兜底输出 `{}` 绝不阻塞桌面端）。macOS Finder/Dock 启动（仅 `/usr/bin:/bin`）或纯净 Windows 用户机器无需预装 Node.js 即可开箱即用。
- **跨平台自定义安装路径解包**：同时支持 Windows `agentapi.bat`/`.cmd`、注册表 `HKCU/HKLM/WOW6432Node` `Uninstall`、macOS/Linux POSIX `#!/bin/sh` `agentapi` 包装脚本反推 `.app` / 安装根目录及 macOS Spotlight `mdfind`，并直接解包调用底层 `language_server` / `language_server.exe`。
- **首次装插件时桌面端已运行检测、SQLite 锁超时与账号额度友好诊断**：首次写入并启用插件时若检测到 Antigravity 进程已在运行且未热连接，立即在四端状态提示重启一次桌面端（3 秒快失败代替长超时等待）；`conversation_summaries.db` 只读连接配置 `timeout: 2000` 避免 `SQLITE_BUSY`；未登录账号或模型额度耗尽时在 `SessionConfigurationCatalog.notice` 与回合错误中输出明确中文引导。

## 代码指针

- 跨端唯一目录事实源与生成产物：`shared/agent-catalog.json`、`scripts/generate-agent-catalog.py`、`packages/protocol/src/agent-catalog.ts`、`packages/windows-host/src/qml/AgentCatalog.js`、`android/app/src/main/java/com/orbising/orbis/AgentCatalog.kt`、`ios/Orbis/Orbis/AgentCatalog.swift`
- 协议常量与设备可见性门禁：`packages/protocol/src/index.ts`、`packages/host/src/device-agent-visibility.ts`
- 受管全局插件安装与回环桥接：`packages/host/src/agy-desktop-plugin.ts`、`packages/host/src/agy-desktop-bridge.ts`
- 桌面目录、轨迹投影与运行时后端：`packages/host/src/agy-desktop-catalog.ts`、`packages/host/src/agy-desktop-transcript.ts`、`packages/host/src/agy-desktop-runtime.ts`
- Host 服务与桌面 Qt 接线：`packages/host/src/host-service.ts`、`packages/host/src/desktop-runtime.ts`、`packages/windows-host/src/HostController.h`、`packages/windows-host/src/HostController.cpp`、`packages/windows-host/src/qml/Main.qml`
- 移动端能力协商与双生入口：`ios/Orbis/Orbis/Presentation.swift`、`ios/Orbis/Orbis/OrbisStore.swift`、`ios/Orbis/Orbis/SessionViews.swift`、`android/app/src/main/java/com/orbising/orbis/AgentFeatureNegotiation.kt`、`android/app/src/main/java/com/orbising/orbis/RemoteState.kt`、`android/app/src/main/java/com/orbising/orbis/SessionDrawer.kt`

## 9. 双端真机（Windows MCC + macOS Workstation）零配置兼容性加固（`PLUGIN_SCHEMA_VERSION = 4`）

通过 Windows（`D:\Antigravity`）与 macOS（`/Applications/Antigravity.app`）真机全链路联调，补齐以下开箱即用与跨平台兼容保障：

1. **零 `PATH` GUI 启动器与多级 Node 兜底**：`installOrUpdateAgyDesktopPlugin` 记录 Host 内置 `process.execPath`（`runtime/host-node-path.txt`）与探测到的桌面应用路径（`runtime/host-app-path.txt`），生成 `run-hook.sh` / `run-hook.cmd` 与 `run-bridge.sh` / `run-bridge.cmd`，兼容 macOS LaunchServices 默认精简 `PATH`（`/usr/bin:/bin:/usr/sbin:/sbin`）及 `/Applications/OrbisHost.app/Contents/Resources/runtime/node/node` 内嵌二进制布局；极端无 Node 场景下 Hook 先排空 `stdin` 再回退输出 `{}`，避免宿主 `EPIPE`。
2. **工作区 Project 自动绑定与 `realpath` 归一**：Sidecar 在 `new-conversation` 时优先使用宿主注入的 `ANTIGRAVITY_AGENTAPI_EXE`（并过滤应用移动/卸载后残留的失效 `<16 KiB` 包装脚本），按 `realpath` 匹配 `~/.gemini/config/projects/*.json` 中已有非 Sidecar 项目；若目标目录尚未建项，则通过本地 Hub `ResolveFolder` + `CreateProject` 自动注册 `gitFolder` / `folderUri` 项目并以 `ANTIGRAVITY_PROJECT_ID` 启动会话，确保新建会话直接落在用户所选工作区而非 Sidecar 临时 `scratch/` 目录。
3. **Sidecar 在线热升级（`expectedBridgeVersion`）**：`/v1/sidecar/poll` 校验 `bridgeVersion === AGY_DESKTOP_PLUGIN_SCHEMA_VERSION`，版本不一致时触发旧版 Sidecar 退出并利用 Antigravity `"restartPolicy": "always"` 秒级热拉起新版 `bridge.mjs`，升级 Orbis Host 无需重启 Antigravity App。
4. **`ask_question` 真实用户步骤注入（防推理模型提示词注入误判）**：移动端提交问卷卡片后，除结束 `PreToolUse` 挂起外，同步通过紧随其后的 `PreInvocation` 返回 `injectSteps: [{ userMessage }]` 注入真实 `USER_INPUT` 步骤，避免开启扩展思考的模型（如 Claude Sonnet 5.5 Medium）将工具拒绝原因中的答复误判为第三方注入而二次追问。
5. **模型额度感知与均衡默认模型回退**：结合本地 Hub `GetUserStatus` 与 `antigravity_state.pbtxt`，当历史缓存模型失效或额度耗尽（`<= 1%`）时，优先回退到有额度的均衡模型（如 `claude-sonnet-5-5-medium`）而非高消耗 Opus 模型，并在未登录或全模型额度耗尽时下发中文诊断提示。

## 10. 已有会话恢复与跨平台工作区项目归属修复（`PLUGIN_SCHEMA_VERSION = 5`）

针对用户实测反馈的两类兼容问题补齐修复并热升级 Sidecar：

1. **已有会话恢复 `spawnMode` 归一与全量目录回退**：`agyDesktop` 本质为附着桌面窗口会话，Android 恢复会话（`session.activate` `resume`）默认下发 `"spawnMode": "tui"` 时，`HostService` 与 `AgyDesktopRuntime.activate` 统一将其归一为 `"headless"`（同时 Android `HostConnection.activateSession`/`retryLaunch` 与 iOS `OrbisStore` 显式下发 `"headless"`），确保已发版移动端升级 Host 后即可直接进入已有对话；恢复查找改为按主键直查 `conversation_summaries.db` 并兼容 `conversations/<id>.db`/`.pb` 与 `<geminiConfigDir>/projects/<project_id>.json` 工作区路径补全。
2. **Windows 百分号编码 URI 解码、项目重名消歧与 Sidecar 连接保护**：`bridge.mjs` 将 `~/.gemini/config/projects/*.json` 中的 `folderUri`（含 Windows `file:///d%3A/...` 盘符编码、非 ASCII 路径编码及外层 Git 仓库根目录）统一解码为规范本机路径匹配既有非 Sidecar 项目；新建未建项目录时对 `CreateProject` 项目名执行不区分大小写的重名消歧（`basename`、`basename (parent)`、`basename N`），过滤失效 PID 的 `daemon/hub_*.json` 并保留宿主注入的 `ANTIGRAVITY_LS_ADDRESS`，彻底避免因 URI 不匹配或同名冲突静默回退到 `orbis-agy-desktop/bridge` Sidecar 项目。

## 11. 端到端会话归档与桌面标注同步（`7d8ea6fb`，2026-12-27）

- 跨 `@orbis/protocol`、`packages/host`（`agy-desktop-catalog.ts`、`agy-desktop-runtime.ts`、`host-service.ts`）、Android（`AgentFeatureNegotiation.kt`、`RemoteState.kt`、`SessionDrawer.kt`、`HomeUiSnapshot.kt`）与 iOS（`OrbisStore.swift`、`Presentation.swift`、`SessionViews.swift`、`ChatConfigurationViews.swift`）落地 `agyDesktop` 端到端会话归档与取消归档及桌面标注同步（22 文件，+1944/-109），配套 `agy-desktop.test.ts`、`bot-e2e.test.ts`、`SessionArchiveSelectionInstrumentedTest.kt`、`OrbisUITests.swift` 回归验证。

## 12. 纯本地回合直通、实时可达交还、非变更工具豁免与两级原生权限对齐

针对桌面端无独立 `PermissionRequest` Hook、仅提供全量 `PreToolUse` Hook 引发的纯本地操作阻塞、非变更内置工具误拦截及与原生权限档位脱节问题，按第一性原理收口四项不变量（保持 `AGY_DESKTOP_PLUGIN_SCHEMA_VERSION` 不变）：

1. **回合控制权归属与纯本地直通**：仅当当前回合已实际受远端控制（`remoteTurnActive`：由 `#dispatchTurnViaSidecar` 发起，或由 `PreInvocation` 实际向模型注入远端 `steer` 后原子激活；尚未注入的排队 `pendingSteers` 不提前拦截当前本地步骤，撤回后无残留；前序 `Stop` 丢失后若桌面端发起新一轮 `PreInvocation` `invocationNum === 0` 则仅降级 `remoteTurnActive` 而不伪造 `turn.finished` 或抢发 `followUpQueue`）时才由 Orbis 接管 `PreToolUse`；纯本地发起的桌面回合不因旁观状态订阅而挂起电脑端弹窗，直接返回 `{}` 交由电脑端原生处理。
2. **实时控制可达性（`hasReachablePath`）与在途挂起即时交还**：`HostService.hasConnectedAgyDesktopDevice` 改为基于 `DeviceLink.hasReachablePath`（而非保留 E2EE 会话的 `link.active`），当 Relay 回报 `device_offline`（`markPeerAbsent("relay")`）、路径断开、能力撤回或设备解绑导致无实时可达设备时，立即调用 `handleRemoteDevicesUnreachable()` 将所有在途挂起的审批与问卷结算回 `{}` 交还电脑端，避免等待 120s 超时。
3. **非变更/状态类内置工具白名单**：`READ_ONLY_TOOLS` 扩展纳入 `list_plugin_accounts`、`search_marketplace`、`command_status`、`read_terminal`、`exit_plan_mode`、`enter_plan_mode`、`update_focus`、`update_steps`、`task_boundary` 与 `notify_user`；`classifyDesktopTool` 将只读查询 `manage_task`（`list`/`status`）与 `manage_subagents`（`list`）归为 `"read"`，`kill` 等变更动作仍按有效审批档位门控。
4. **显式继承态（`"native"`，`binding: "agy-desktop-v2"`）与两级异步原生权限对齐**：`agy-tool-approval` 新增默认继承选项 `"native"`（跟随电脑端设置），从根源分离「继承原生默认」与「会话显式覆盖」（`ask | auto-edit | auto-tools`），兼容已发版 `v0.1.37` iOS/Android `session.launch` 完整配置回传与 `SessionConfigurationStore` 工作区持久化；原生档位按「会话级 `annotations/<id>.pbtxt` `permission_preset` → 全局 `config.json` `userSettings`（`AGENT_PERMISSION_PRESET_TURBO` 或无明确非 Turbo 预设且 `CASCADE_COMMANDS_AUTO_EXECUTION_EAGER`）」两级异步缓存解析，配置瞬时读/解析异常保留最近一次已验证快照并记录诊断，不阻塞 Hook 热路径也不误广播降级；原生处于 Turbo 时对自动放行的 `edit`/`execute` 返回 `{}` 原生直通，保留远端 `ask_question` 交互问卷与 `stop` 中断。

