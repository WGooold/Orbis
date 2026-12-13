# Bot 工人会话配置：能力核对与回执边界

核对范围是本仓库的 Orbis 接入，不是每种 CLI 独立运行时可能拥有的全部功能。种类以 `packages/protocol/src/agent-catalog.ts` 的 `WIRE_AGENT_KINDS` 为准。下表仅作代码索引，**执行时没有按这张表构造原生选项**。

## 从普通会话到 Bot

- iOS `ios/Orbis/Orbis/OrbisStore.swift`：新建的 `session.configuration.read/save`、`session.launch` 和 `session.launch.read`；`canUpdatePermission` 校验菜单、禁用原因与待办，`updatePermission` 发 `permissions.update`。模型与深度走 `slash.execute`，`sendCommand` 加入当前分页目录 ID；`stopRuntime` 单独发送 `stop`。
- Android `android/app/src/main/java/com/orbising/orbis/HostConnection.kt`：新建读取与启动账本；`createConfig` 与 `executeSlashCommand` 使用命令 ID 及 `optionCatalogId`，`updatePermissions` 要求权限域 ready。`RelayClient.kt` 编码原生命令，`RemoteState.kt` 处理配置和启动回执。两端都区分所选值与实际执行请求；参见 ADR-0072。
- 协议 `packages/protocol/src/{session-configuration,index,runtime-input-policy}.ts`：`SessionConfigurationCatalog` 按模型列出思考选项，`RuntimeMetadata.permissionManagement` 有原生字段、当前值、禁用理由和选项；`modelSelection` 是菜单值，`currentTurnConfiguration` 是独立、本轮可缺失的证据。`configurationMutationError` 不一概拒绝运行中配置，最终由后端准入。
- `packages/host/src/host-service.ts` 的 `#handleSessionConfiguration`、`#routeRuntimeCommand`、`#publishRuntimeEvent` 和 `agent-state-facts.ts` 是普通会话路径。Bot 复用 `sessionConfiguration`、`validateSessionConfiguration`、未做手机分页的实时 capabilities、同一 `dispatchCommand`、`command.result` 和最新元数据。只读取内建配置命令，不执行同名 skill、扩展提示或任意斜杠命令。**不调用偏好保存，不修改设备或新建默认值。**

## 各原生路径

每格顺序为 **启动 / 空闲 / 运行中**。`参数` 指随原生创建指定，`首句前` 指需要先得到原生身份，再配置确认，并非原生启动参数；`选` 只在本会话原生目录声明、值唯一且当前可写时可选；`后续` 指保存后续选择，不声称改变正在执行的请求。`—` 是 Orbis 适配器没有该写入口，不等于原生产品永久不支持。Host 源文件均相对 `packages/host/src/`。

| AgentKind | 权限 | 模型 | 思考档 | 依据与限制 |
| --- | --- | --- | --- | --- |
| `codex`、`codexDesktop` | 参数 / 选 / 下轮 | 参数 / 选 / 下轮 | 参数 / 选 / 下轮 | `codex-runtime.ts` 的 `sessionConfiguration`、`activate`、`#updatePermissions`、`#executeSlash`。`thread/start` 指定沙箱、网络、审批、处理者、模型、推理强度；受管理员要求、桌面恢复状态限制。`thread/settings/update` 要 RPC 成功并收到匹配的有效设置通知，未变化时后端可直接确认。模型和深度是 `turn/start` 的覆盖，实际轮次看原生 turn ID。`codex-permissions.ts` 的工人限制仍适用，包括不开放 `never`。 |
| `agy` | — / 选 / 实时 | 首句前 / 选 / 等空闲 | 首句前 / 选 / 等空闲 | `agy-runtime.ts`、`agy-session-options.ts`、`agy-permissions.ts`。`session/new` 后才能读取 `configOptions`；`session/set_config_option` 要验证响应、当前值及代际，有活跃轮或队列时不接受。`agy-tool-approval` 是当前打开会话的 Host 策略，立即作用于**新**工具请求，不是 CLI 沙箱，不回答既有审批。 |
| `claude` | 参数 / 只读 / 只读 | 参数 / 选 / 后续 | 参数及首句前 / 选 / 下轮 | `session-configuration-probe.ts`、`claude-launcher.ts`、`agent-backend.ts` 的 Claude 确认、`claude-mods-bridge.ts`、`packages/claude-mod/src/register.ts`。`--permission-mode`（default 对应 manual）、`--model`、`--effort`；同参数探测，Auto 需实测模式。运行时权限菜单禁用，不用改启动默认的接口冒充。模型走 `config.set`，深度走 `effort` 和后续 `turn.step`；依赖桥接版本及原生回读。 |
| `pi` | — / — / — | 参数 / 选 / 后续 | 参数 / 选 / 后续 | `spawner.ts` 的 `--model provider/id`、`--thinking`，`agent-backend.ts` 上线核对；`packages/pi-extension/src/{slash-commands,turn-configuration}.ts` 使用已授权且在范围内的原生模型、该模型支持的档位和 session setter，不请求持久化默认值。实际路由以原生 assistant 事实为准。 |
| `dsh` Web、`dshDesktop` | 首句前 / 选 / 可保存，工具生效点未知 | 首句前 / 选 / 后续 | 首句前 / 选 / 后续 | `dsh-web-runtime.ts` 的 `#configureLaunch`、`#slash`、`#permissionProjection`、`#modelSelectionProjection`。`session/selectModel` 检查 selected；`permission-preset` 用原生 `/permission` 且回读 `session/projections`。`next` 与 `lastUsed` 不混用。运行中的预设只能证明保存，不能证明某工具已改用新权限。Bot 读取目录不触发 `session/initializeDefaultModel`。 |
| `dsh` ACP | — / — / — | 首句前 / 选 / 后续 | 首句前 / 选 / 后续 | `dsh-runtime.ts` 的 `dsh-acp` 分支。`session/new` 后才有选项；`model`、`reasoning_effort` 用 `session/set_config_option` 对账；不报告本轮实际模型。 |
| `kimiCode`、`kimiCodeDesktop` | — / — / — | — / — / — | — / — / — | `kimi-runtime.ts` 的 `sessionConfiguration`、`activate`、`dispatchCommand`。原生启动标识不等于配置能力，可能读到模型/深度，没有写命令。两种变体均不在 Bot 派工池。 |
| `opencode` | — / — / — | 首句前 / 选 / 后续 | 首句前 / 选 / 后续 | `opencode-backend.ts` 的 `#select`、`#switchModel`，`opencode-commands.ts` 的 `selectionCommands`。模型和 variant 是一组，用 `session.switchModel` 并 `session.get` 验证；单次审批不是权限模式。 |
| `hermes` | — / — / — | 条件参数 / 条件选 / 等空闲 | — / — / — | `hermes-agent-backend.ts` 的 `#supportsModelCreate`、`#confirmModel`、`#mutateModel`，`hermes-session-configuration.ts`。Gateway 能力和 `model.options` 决定是否可选；复核快照空闲、无 pending，再按 revision/generation 调用 `session.mutate`。显示思考事实不代表可以设置。 |
| `openclaw` | — / — / — | — / — / — | — / — / — | `openclaw-backend.ts` 的 `sessionConfiguration`、`activate`、`dispatchCommand`；只有默认创建，无运行态写接口，不在 Bot 派工池。 |

## 执行与授权

1. `worker_launch_options` 查询项目原生启动选项。`dispatch_worker.launchPermissions` 是 `[{settingId, value}]`，只覆盖本次明确指定的字段，保留 Bot 的 Codex 默认、同目录偏好语义、模型与深度及只读保护。没有启动权限目录就拒绝，不把参数写入首句。新身份和原生设置均确认后才允许发送首句。
   - `bot-manager.ts` 将显式授权约束与待发首句一起保存在内部状态。`retry_worker_configuration` 仅本人可沿用这类授权；按 Bot、任务、原文、Agent、真实目录、工作树、项目范围、只读、预设和原生目录 binding 复核。原地重试及离线重建都保留原权限，首次发送和重试都在 Host 再读同一在线工人的原生有效值；Codex 在文件变更捕获之后、`turn/start` 之前再检查一次。仅明确未提交时保留重试入口，回执不明不重放。
   - 改引擎（含桌面变体）、换范围、目录或默认变化、记录不完整、仍需解析可变 `saved` 偏好等不能安全沿用的情形，拒绝自动迁移。由本人重新查询目标 `worker_launch_options`，指定 `launchPermissions` 派单并确认；不能去掉参数重试。
2. 用 `list_workbench` 找到明确 `itemId`；`worker_settings` 仅传该 ID 查询，可附 `model` 和/或 `thinking`，或者单项 `permission`。派工与已跟踪会话均核对 Fleet 可见性、活动设备范围、项目真实路径、Agent、会话及运行时；不自动恢复离线对象。`retry_worker_configuration` 仍只处理未发首句。模型更换后复核新菜单和实际档位，不猜替代值；只成功一部分时返回 `partial`。
3. 权限操作须由 `promptFromOwner` 来源的下一条用户原文逐字确认 Host 给出的操作句，三分钟、一次性、仅当前 Bot，`confirm_worker_change` 无参数。委派及后台路径没有 owner 资格；确认时重验范围、目标及原生状态。只读任务禁止改权限，普通跟踪会话没有 Bot 停止权。
4. Codex `timing=immediate` 只是请求，不是授权。用绑定当前 turn ID 的独立确认句，拒绝带排队消息的中断。只发送 `stop`（`turn/interrupt`），等原生报告该轮 `interrupted` 且同一会话空闲再写入。`codex-runtime.ts` 的 `pendingStops` 绑定命令和轮次，RPC 返回不是成功；`turn/completed` 或原生快照须有匹配 ID 和中断终态，单独 idle、缺失 ID、自然完成均不作成功。写前再核对最近中断、队列和新轮启动状态。不关闭、不删工作树、不重发任务。`next_turn` 不等于本轮；`timing_unconfirmed` 仅表示已保存但工具生效时点未知。不同 runtime、命令 ID、代际、迟到回执、超时或掉线不能确认成功。
5. 测试索引：`bot-worker-controls.test.ts` 覆盖准入、回执、掉线及模型联动；`bot-manager.test.ts` 覆盖本人确认、跟踪范围、只读和后台来源；`bot-e2e.test.ts` 用 faux 对话工具、真实 Host 适配器和模拟 Codex/AGY/DSH 对端验证执行链，含 AGY 权限热改后直接使用原模型/档位 binding 续派。未对用户的真实账号、会话或外部服务执行测试。
