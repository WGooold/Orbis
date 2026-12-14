# ADR-0099：Antigravity CLI 的 App 客户端接入

日期：2026-11-27 · 状态：AGY-23 恢复 Antigravity 订阅配额查询（复用现有协议与移动端按池展示，改用系统原生凭据读取命令且不引入额外原生 npm 依赖）；部署与用户验收待完成。

历史：2026-11-19 的 ACP 草案（原编号 0090，`f13aab5`）及 AGY-01–03（末端 `028936f`）保存在本地 `archive/agy-acp-20261119`。主线的 ADR-0090 已用于 Linux Headless Host；此 ADR 取代 AGY 旧方案，不改变 Linux ADR。

关联：[Host Agent state](0032-host-owned-agent-state-model.md)、[乐观操作](0049-optimistic-send-and-source-reconciliation.md)、[交互状态](0055-agent-input-lifecycle-and-state-coverage.md)、[协议兼容](0064-protocol-compatibility.md)、[目录与历史](0069-session-catalog-and-bounded-history-loading.md)、[可恢复启动](0072-session-configuration-and-recoverable-launch.md)、[Agent 启停](0094-host-agent-enablement.md)、[Codex 启动](0095-codex-unified-catalog-and-launch-modes.md)。

## 选择与边界

Orbis App 是交互界面。Host 启动本机官方 `agy acp` 子进程，通过 ACP v1 stdio 接入；Relay 继续传输 Orbis 加密消息。手机不直接连接 Google 或 ACP，Host 不开终端、不做镜像、不附着 Antigravity 桌面/TUI 已运行的会话，也不读取私有数据库或包装 `agy -p`。

验证基线沿用 [`agy 1.5.17`][release] 与 [`ACP v1`][schema]。发布记录与隔离握手分别确认版本和能力；不能从版本推断登录、模型或回放已可用。[官方 ACP][acp] 是本机子进程入口。AGY-16 按用户明确产品需求复用官方 CLI 登录，不自行实现 Google OAuth；此工程决策不构成对 Google 条款、订阅资格或第三方接入合规性的判断，相关条款需由产品方另行确认。

### AGY-11｜Host 所有权与启用边界

- Host 进程须经本机策略授权。桌面 Host 的 Agent 页即使 AGY 未启用也提供本机设置入口；手机不能保存凭据，也不能在 Host 未配置认证时远程启用该 Agent。无头 Host 保留显式环境 Key 接入。
- CLI 从 Host 登录环境的 PATH、平台官方安装位置或绝对 `ORBIS_AGY_ENTRY` 发现。要求 `agy >= 1.5.17`、ACP v1、`session/list`/`load` 能力及与所选认证方式相符的原生认证声明；任一检查失败都不发布 ready。
- `agy-acp` 使用 Host 独占 profile 和 owner lock；`--gemini-dir`、`GEMINI_HOME`、缓存、临时目录均限定在该 profile。API Key 只由 Host 受限子进程环境提供，不进入 argv、ACP 请求、Relay/App、Host JSON 配置、诊断或日志。OAuth token 保留在 CLI 自己的实例 profile，不进 Orbis 凭据槽。ACP 输出先按 Key/token 脱敏再解析，原生 stderr 不进入 Host 日志。
- 桌面设置先验证所选认证，再保存 API Key 到 macOS Keychain／Windows DPAPI，或通过 CLI 登录写入隔离的 OAuth profile；失败时保留原认证。重启后状态不向 App 暴露凭据；环境变量模式只读。没有系统 Key 凭据后端时不回退到明文文件。
- 用户完成本机验证后再启用 Agent；ACP ready 时手机才可新建。真实推理仍由 Google 和所选模型决定；认证成功或空 `session/list` 不证明某一次模型调用已成功。
- 2026-11-25 的 API-only 决定由 AGY-16 修订；本 ADR 不声称登录或订阅用量已获任何外部条款批准。启动不安装 CLI、不改全局权限或绕过限制。请求 `--sandbox` 并保留原生权限规则，不把该参数宣称为所有平台已验证的沙盒保证。

实现：[`agy-auth.ts`](../../packages/host/src/agy-auth.ts)、[`agy-client.ts`](../../packages/host/src/agy-client.ts)、[`acp-client.ts`](../../packages/host/src/acp-client.ts)、[`desktop-runtime.ts`](../../packages/host/src/desktop-runtime.ts)、[`CredentialStore`](../../packages/windows-host/src/CredentialStore.cpp)、[`HostController`](../../packages/windows-host/src/HostController.cpp)、[`agent-enablement.ts`](../../packages/host/src/agent-enablement.ts)、[`host-service.ts`](../../packages/host/src/host-service.ts)。

### AGY-12｜目录、生命周期和交互

| Codex CLI 对照 | AGY 行为 |
| --- | --- |
| 目录和恢复 | `agy` 独立 kind，`agy:<原生 ID>` 是目录及控制身份。只读、限时分页 `session/list`；分页不完整保留已确认行，不把失败当空目录。显式恢复用 `session/load` 读取 ACP 回放，连接代次变化时重建历史 epoch。`session/resume` 不回放，不用它替换历史读取。只显示回放提供的内容，不补造时间或原生条目 ID。 |
| 新建和首句 | 复用现有 `session.launch` / 启动账本，native ID 确认后才通知 App；首句只在匹配的启动已就绪时发送。没有 native ID 的模糊创建只保留未知结果，不自动重建；有原生会话 ID 则按原会话恢复。AGY 不开 TUI。 |
| 发送、停止、排队 | 走 `session/prompt`、`session/cancel`。一个会话同一时刻只提交一个原生 prompt；忙时支持后续排队、撤回以及先停止再立即发送。同一提交 ID 不发第二次；持久 spent 标记只防重，不是送达证明。未确认的回合不继续派发挂起队列。附件沿用 Host 已落地的路径提示，不请求客户端文件能力。 |
| 权限、问题和工具 | 默认通过 App 现有交互卡确认原生一次性权限选项，会话工具审批模式见 AGY-17；取消、超时、关闭或断线清理待确认。支持有界、平坦的必填字符串／枚举／布尔 ACP 表单；不代理 URL、敏感输入或未知请求。流式文本、思考、标题、上下文用量及有界工具摘要按实际 ACP 更新投影；不把任意参数、工具输出或诊断正文放进共享事件。 |
| 模型与深度 | 从原生会话 `configOptions` 生成会话内选择器，只发该会话实际提供的选项；`session/set_config_option` 的结果需要原生读回。新建前无安全可读的模型目录，使用原生默认，不为取目录新建占位会话；App 固定携带的空权限容器不算已选配置。没有实际执行配置事实时不宣称「本轮使用」。 |
| 关闭、历史与不支持项 | 若协商 `session/close`，用运行代次确认并关闭确切会话，历史仍可重新打开。AGY 不提供归档、删除、原生文件差异、原始工具展开、跨会话并行子任务或其它没有验证清楚的原生功能；不把 `/quit`、关闭、回滚或归档互相替代。 |

实现与断言：[`agy-runtime.ts`](../../packages/host/src/agy-runtime.ts)、[`agy-runtime.test.ts`](../../packages/host/src/agy-runtime.test.ts)、[`agy-approval.ts`](../../packages/host/src/agy-approval.ts)、[`agy-elicitation.test.ts`](../../packages/host/src/agy-elicitation.test.ts)、[`agy-submission-fence.test.ts`](../../packages/host/src/agy-submission-fence.test.ts)。

### AGY-13｜App 和桌面入口

iOS／Android 在配对 Host 确认能力后才允许新建与恢复；复用 Agent 拨盘、目录、草稿、历史、模型设置、交互和关闭确认。桌面 Agent 页只用于本机启用、显示接入状态或后台重试，不提供终端入口。旧 Host 不公告 `agent.agy`，新 App 不向它声明或发起 AGY 操作。没有该能力的设备看不到 AGY 启用项、运行态、目录、启动记录或诊断；先过滤再构造目录计数、工作区、分页和增量。换连接或失去能力不重用旧投影；协议版本不变。

实现：[`OrbisStore.swift`](../../ios/Orbis/Orbis/OrbisStore.swift)、[`HostConnection.kt`](../../android/app/src/main/java/com/orbising/orbis/HostConnection.kt)、[`Main.qml`](../../packages/windows-host/src/qml/Main.qml)。测试：[`LaunchLedgerTests.swift`](../../ios/Orbis/Tests/LaunchLedgerTests.swift)、[`AgyIntegrationTest.kt`](../../android/app/src/test/java/com/orbising/orbis/AgyIntegrationTest.kt)、[`OverviewRowHoverTest.cpp`](../../packages/windows-host/src/tests/OverviewRowHoverTest.cpp)。

### AGY-15｜Host 本机 API Key 设置与连接验证（历史实现）

Agent 页可在尚未启用 AGY 时打开设置卡，输入框使用密码遮蔽和禁预测输入；密钥通过 Qt 私有本机桥交给 Host，不进入 App／Relay wire schema。Host 先请求固定官方 Gemini `models.list` endpoint，随后以临时 HOME/Gemini 目录启动 `agy acp --stdio`，走官方 `authenticate(gemini-api-key)`，再要求 `session/list.sessions` 为数组。认证探测进程退出后清理临时目录；会话进程使用独立、跨 Host 重启保留的 profile。只有完整探测成功才将新密钥原子替换进系统凭据存储并允许启用。请求 deadline、凭据拒绝、网络不可用、CLI 缺失／不匹配分别留在本机 UI；错误正文和 Key 不传给 App。

更换失败时旧密钥仍保留。重试会复验现有密钥；移除先删系统凭据，再让私有 Host 桥清除内存密钥并结束/回收当前 AGY ACP generation，不改变已保存的启用偏好。每次 UI 重启后，从 macOS Keychain／Windows DPAPI 读取并重验；只把 `{source, requiredVersion, installed}` 与有限状态投影到 Qt。环境 Key 模式仅显示来源、不可编辑。Linux/其它没有该 Host 凭据后端的平台不落盘、不降级为明文。

实现：[`agy-credential.ts`](../../packages/host/src/agy-credential.ts)、[`agy-client.ts`](../../packages/host/src/agy-client.ts)、[`desktop-runtime.ts`](../../packages/host/src/desktop-runtime.ts)、[`desktop-bridge.ts`](../../packages/host/src/desktop-bridge.ts)、[`desktop-command-lanes.ts`](../../packages/host/src/desktop-command-lanes.ts)、[`CredentialStore`](../../packages/windows-host/src/CredentialStore.cpp)、[`HostController`](../../packages/windows-host/src/HostController.cpp)、[`Main.qml`](../../packages/windows-host/src/qml/Main.qml)。断言覆盖 Google endpoint/认证探测、secret redaction、系统凭据先提交、失败保留旧值、替换、移除、重启读取、远程 enablement 拒绝及 Host 生命周期隔离；主机本地真实 Key 与推理尚未运行。

### AGY-16｜官方 CLI Google 登录与四种认证

AGY-16 覆盖 AGY-11 原 API-only 认证限制。桌面 Host 默认选择 `oauth-personal`；认证和计费边界如下：

| 方式 | 本机凭据来源 | 计费／额度 |
| --- | --- | --- |
| `oauth-personal`（默认） | 官方 `agy acp --login` 完成 Google 账号登录 | 使用账号订阅；Host 可查询 Google Cloud Code 配额摘要 |
| `oauth-business` | ACP 原生 Google 登录 + GCP project/location | Gemini Enterprise 订阅；Host 可查询 Google Cloud Code 配额摘要 |
| `gemini-api-key` | Gemini Developer API Key，Keychain／DPAPI 槽 | API 计费，不显示订阅配额 |
| `agent-platform` | Vertex/Agent Platform API Key，或明确配置 project/location 并使用本机 ADC | API 计费，不显示订阅配额 |

- Orbis 不实现 Google OAuth。`oauth-personal` 使用官方 `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp --login`，过滤显示环境变量，只从 CLI stdout 接受经校验的 Google 登录 URL；用户在浏览器完成授权后把 code 粘贴回 Host。`oauth-business` 使用 ACP 原生 `authenticate`，通过 profile 私有的 `BROWSER` helper 捕获并校验 Google URL，Host UI 提供打开授权页；不把个人 code-flow 混用于 Enterprise。AGY Agent 必须先停用，避免登录进程与运行中的 ACP 同时写 profile。
- 为保留既有 API Key 用户的数据，Key 模式继续使用旧 `stateDir/agy-acp` profile、`~/.gemini` 相对布局和 `orbis-agy` app-data 名称；新认证方式使用 `stateDir/providers/antigravity/<sha256(instanceId)>`，当前单实例身份为 `orbis:agy:default`，目录作为 `GEMINI_HOME`，app-data 为 `antigravity-acp`。Orbis 当前每个 Host 只有一个 AGY 账号槽，不等同于 T3 按多个 provider instance 并存多个账号。个人登录用本地 `SSH_CONNECTION` 标记，引导官方 CLI 将该账号凭据保存在隔离 profile，而不是覆盖共享 OS keyring 项；Enterprise 凭据存储由 CLI 决定。Orbis 不持久化、刷新或跨 profile 转存 OAuth 凭据/code；配额查询会短暂读取 CLI 自有 token 文件或原生 keyring，以内存 access token 直接请求 Google，不把 token/code 放入 Orbis 凭据槽、Host 设置、Relay、日志或诊断。API Key 仍只存系统凭据槽。
- 登录／退出与 ACP 运行共用每 profile 独占 owner lock。退出通过 CLI 公布的 `auth.logout` 能力完成；重启后由 CLI 在原 profile 中验证现有登录。Host 设置仅保存认证方式与非密钥 GCP 参数。
- AGY 子进程仅继承必要的 PATH 和平台变量，清除宿主机 `GEMINI_API_KEY`、`GOOGLE_API_KEY`、`GOOGLE_APPLICATION_CREDENTIALS`、GCP project 等认证／计费环境。只有用户选定 Key 模式才传入对应 Key。Agent Platform 无 Key 模式允许 Google SDK 在本机默认凭据目录发现 ADC，不继承 `GOOGLE_APPLICATION_CREDENTIALS`。
- AGY-16 曾在 Host 实现 Google 账号订阅配额查询，AGY-18 一度撤回，AGY-23 已按最新决策恢复。认证方式、订阅支持状态与配额池继续通过既有 provider/quota 投影传递；未协商 `agent.agy` 的旧客户端仍不接收该 Agent。

实现：[`agy-auth.ts`](../../packages/host/src/agy-auth.ts)、[`agy-login.ts`](../../packages/host/src/agy-login.ts)、[`agy-usage.ts`](../../packages/host/src/agy-usage.ts)、[`agy-client.ts`](../../packages/host/src/agy-client.ts)、[`acp-client.ts`](../../packages/host/src/acp-client.ts)、[`provider-messages.ts`](../../packages/host/src/provider-messages.ts)、[`host-service.ts`](../../packages/host/src/host-service.ts)、[`SubscriptionQuotaSchema`](../../packages/protocol/src/subscription-quota.ts)、[`HostController`](../../packages/windows-host/src/HostController.cpp)、[`Main.qml`](../../packages/windows-host/src/qml/Main.qml)、[`HostState.swift`](../../ios/Orbis/Orbis/HostState.swift)、[`AgentProviders.kt`](../../android/app/src/main/java/com/orbising/orbis/AgentProviders.kt)。Fake CLI 与 mock HTTP 验证不等价于真实 Google 授权、配额服务或推理。

### AGY-14｜验证与交付

- 同版隔离 Host／Relay／ACP fixture 检查协商、新建、流式消息、历史、密钥更换时的 generation 撤回和同设备能力撤回；另有 ACP 进程 fixture 检查从认证、ready、创建到首条 prompt 的完整顺序及密钥不进入共享文本。夹具不等价于真实模型推理。测试见 [`agy-client.test.ts`](../../packages/host/src/agy-client.test.ts)、[`agy-credential.test.ts`](../../packages/host/src/agy-credential.test.ts)、[`agy-runtime.test.ts`](../../packages/host/src/agy-runtime.test.ts)、[`host-service.test.ts`](../../packages/host/src/host-service.test.ts)。
- 代码验证：本轮完整 `npm test` 为 2,965 通过、22 跳过、9 失败，9 个失败均在 `67a062c` 独立基线复现；AGY 聚焦 Node 文件 [192 项通过、3 项跳过](../../.artifacts/agy-acp-20261125/setup-node-tests-final.log)，最终类型检查、打包和定向 lint 分别记录于 [`setup-node-types-final.log`](../../.artifacts/agy-acp-20261125/setup-node-types-final.log)、[`setup-node-build-final.log`](../../.artifacts/agy-acp-20261125/setup-node-build-final.log)、[`setup-node-lint-final.log`](../../.artifacts/agy-acp-20261125/setup-node-lint-final.log)；临时 ACP profile 清理加固后的补充类型检查、55 项聚焦测试与打包见 [`setup-node-types-hardening.log`](../../.artifacts/agy-acp-20261125/setup-node-types-hardening.log)、[`setup-node-hardening.log`](../../.artifacts/agy-acp-20261125/setup-node-hardening.log)、[`setup-node-build-hardening.log`](../../.artifacts/agy-acp-20261125/setup-node-build-hardening.log)。[iOS Swift](../../.artifacts/agy-acp-20261125/swift-final/run.log) 80 项通过，无签名 Simulator 构建成功；[Android](../../.artifacts/agy-acp-20261125/android-final/run.log) 35 项通过，另有已核验的 [Debug APK](../../.artifacts/agy-acp-20261125/android-debug/artifact-verification.log)；本轮 [Qt/macOS](../../.artifacts/agy-acp-20261125/setup-qt-final-2/run.log) Host live-change、AGY 启动和未启用时设置卡均通过，租约正常释放。旧 Kimi Web UI 断言也在此前 [基线](../../.artifacts/agy-acp-20261125/qt-baseline-kimi/run.log) 失败，未改断言。
- 已发布 Relay `v0.1.24` 的 AGY 加密链路对照仍为通过（[先前证据](../../.artifacts/agy-acp-20261125/relay-release-delivery.log)；本轮重跑见 [`setup-relay-release.log`](../../.artifacts/agy-acp-20261125/setup-relay-release.log)）；不等价于运行旧 iOS／Android 安装包。完整 Node 基准为 2,965 项通过、22 项跳过、9 项失败；在原集成提交 `67a062c` 的独立归档基线中，四个相同测试文件的相同 9 项断言均复现（分别涉及发布站点中点字符、Codex 桌面 CLI 清理、DSH Desktop／OpenClaw 可见性以及两条 Agent Enablement 兼容断言）。对照日志见 [`setup-node-suite.log`](../../.artifacts/agy-acp-20261125/setup-node-suite.log) 和 [`setup-full-baseline.log`](../../.artifacts/agy-acp-20261125/setup-full-baseline.log)；保持失败原样、未改断言。实机 CLI 在无凭据隔离环境确认 `1.5.17`、ACP v1、list/load/close 能力；另证明 ACP 对占位 Key 可报告认证和空会话成功，但官方 Google `models.list` 拒绝该值（[证据](../../.artifacts/agy-acp-20261125/setup-native-auth-proof.log)）。未调用真实模型或使用个人账号。
- [本地证据目录](../../.artifacts/agy-acp-20261125/)保留首次失败、构建租约清理、重跑和对照。本轮 macOS Host 预览包构建和签名完成，但包后 smoke 在必需的 Overview 操作按钮检查上以 exit 44 退出；未将未通过 smoke 的包作为可安装候选。本地候选尚未发布到远端。
- 待用户验证：安装未发布的本地候选，通过 Host UI 录入用户自行管理且获授权的 Gemini Developer API Key，检查真实 Key 的官方复验与 Keychain/DPAPI 往返，再跑首次 AGY 会话和首条真实模型响应、审批允许／拒绝、停止／排队、更换／移除、关闭后重开、断线恢复及旧 App 不出现 AGY。当前无真实 API Key，因此调用、配额、模型权限和端到端实际推理仍未验证；Android/iOS Host 设备矩阵也未完成。未签发、未部署。

### AGY-16 本轮验证与待办

- `npm run typecheck` 与 AGY auth/login/client/desktop-runtime 定向 Vitest 在当前工作树执行；HostService 定向套件的两条既有 Codex 目录断言本轮仍失败，未改断言。Qt 6.8.3 构建成功，`HostLiveChangeTest` 的本机 Key／Google 登录用例及 `OverviewRowHoverTest` 的 AGY 设置卡用例通过；租约完成释放。
- `npm run typecheck`、定向 ESLint 与 24 项 AGY／provider-quota Vitest 通过；Qt `HostLiveChangeTest` 的 API Key、个人 Google code 与 Enterprise browser-helper 用例以及设置卡用例通过（[证据](../../.artifacts/antigravity-google-auth/qt-final/run.log)）。iOS `HostStateTests`／`ProviderDialGeometryTests` 36 项通过并完成无签名 Simulator build（[证据](../../.artifacts/antigravity-google-auth/ios-final/run.log)）；Android `SubscriptionQuotaTest`／`AgentDialStateTest` 通过（[证据](../../.artifacts/antigravity-google-auth/android-final/run.log)）。构建租约均按归属清理；Xcode 留存的 `ibtoold` 完全退出后已定向恢复残留租约（[恢复记录](../../.artifacts/antigravity-google-auth/ios-final-recovery.json)）。
- 配额按池解析、认证模式 gating、encrypted provider 路由与双端 UI 已有源级覆盖；本轮仍未使用真实 Google 账号／OAuth token／配额服务，真实授权与真实 quota 响应待验证。
- 待用户验证：Host 上停用 AGY 后完成默认 Google 登录，检查取消、退出、Host 重启后的 CLI profile 恢复；分别核对 Gemini Enterprise project/location、Gemini API Key、Agent Platform Key/ADC。真实授权、模型响应、Windows DPAPI 和实际手机展示均待验证。

### AGY-17｜当前会话的工具审批模式

- 实现（2026-11-28）：复用 iOS／Android「当前会话权限」和既有 `permissions.update`。默认逐次确认，可切为自动批准编辑或自动批准已识别的工具操作（含命令）。Host 发布生效值；切换影响后续审批，不要求重启 CLI，也不替用户处理已显示的卡片。
- 自动决策只使用原生本次请求唯一的 `allow_once`，不修改 CLI 沙盒配置，也不自动回答提问或原生警告。设置限当前打开的会话：App 重连同一 Host 会话可读回；关闭后重开或 CLI 断开后恢复逐次确认。实现见 [`agy-permissions.ts`](../../packages/host/src/agy-permissions.ts)、[`agy-approval.ts`](../../packages/host/src/agy-approval.ts)、[`agy-runtime.ts`](../../packages/host/src/agy-runtime.ts)。
- 自动验证：[`agy-runtime.test.ts`](../../packages/host/src/agy-runtime.test.ts) 覆盖运行中切换、回退和会话隔离；[`host-service.test.ts`](../../packages/host/src/host-service.test.ts) 在隔离 ACP 下验证同版及 `v0.1.26` Relay 的权限读写、App 重连和能力撤回。证据保留于 [本轮 `.artifacts`](../../.artifacts/agy-session-permissions/)。
- 部署与用户验收：未部署、未替换正在运行的 Host 或 ACP。真实 AGY 调用和手机验收待验证。

### AGY-18｜撤回内部订阅配额查询

- Host 不为配额读取 CLI 的 OAuth 文件或系统凭据库，不再请求 Google 内部服务。`provider.list` 和 Host `providers` 状态均保持 AGY 认证、供应商信息，明确返回 `subscriptionSupported: false`。
- 保留 `provider.subscription` 的请求与响应格式；缓存旧能力的已协商客户端收到带原 `requestId` 的不支持响应。登录、ACP 会话和其他 Agent 的订阅配额行为不变。
- 自动验证：[`host-service.test.ts`](../../packages/host/src/host-service.test.ts) 的加密供应商用例覆盖同版和 `v0.1.27` Relay 对照；AGY 拒绝旧请求，Claude 配额保留成功正对照。发布与用户验收：待完成。

### AGY-19｜残留 Profile 锁回收与本机设置错误分类

- `owner.lock` 记录所属 Host PID、唯一锁标识及未确认退出时的保留子进程 `childPid`。仅当锁文件不属于当前进程活动锁且对应进程确认不存在（`ESRCH`）时，通过独占 `.recover` 守卫重验并回收旧文本锁或已退出的保留子进程锁；存活进程继续受保护并返回 `profileBusy`。文件系统异常统一脱敏，不向外暴露本机路径。
- 桌面私有桥将 `agy.setup.*` 异常映射为封闭状态码集合（`profileBusy`、`agentEnabled`、`loginBusy`、`cliMissing`、`cliIncompatible`、`loginStartFailed`、`loginExpired`、`invalidCode`、`invalid`、`rejected`、`unavailable`、`loginFailed`、`applyError`），Qt 按白名单接收错误码并展示对应本地原因，不传递原始异常正文。实现见 [`agy-client.ts`](../../packages/host/src/agy-client.ts)、[`agy-login.ts`](../../packages/host/src/agy-login.ts)、[`agy-setup-error.ts`](../../packages/host/src/agy-setup-error.ts)、[`desktop-bridge.ts`](../../packages/host/src/desktop-bridge.ts)、[`desktop-runtime.ts`](../../packages/host/src/desktop-runtime.ts)、[`HostController.cpp`](../../packages/windows-host/src/HostController.cpp)、[`Main.qml`](../../packages/windows-host/src/qml/Main.qml)。
- 自动验证：[`agy-client.test.ts`](../../packages/host/src/agy-client.test.ts)、[`agy-login.test.ts`](../../packages/host/src/agy-login.test.ts)、[`agy-setup-error.test.ts`](../../packages/host/src/agy-setup-error.test.ts) 及 Qt [`HostLiveChangeTest.cpp`](../../packages/windows-host/src/tests/HostLiveChangeTest.cpp)、[`OverviewRowHoverTest.cpp`](../../packages/windows-host/src/tests/OverviewRowHoverTest.cpp) 通过。部署与用户验收：待完成。

[acp]: https://antigravity.google/docs/ide/extensions/acp/
[release]: https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.17
[schema]: https://agentclientprotocol.com/protocol/schema
[models-api]: https://ai.google.dev/api/models

### AGY-20｜长回合和单请求隔离

`session/prompt` 等待回合结束，不设总时长或静默时长；长工具和等待期间仍可同步、停止。`session/load` 仅由目标会话的 `session/update` 续期。控制请求超时只取消对应 ID 并报告未确认，不重发、不关闭共享进程。确认关闭会话时释放其未结 prompt；进程退出、协议损坏或显式停机仍清理整条连接。验证：`agy-long-turn.test.ts`、`agy-runtime.test.ts`。

### AGY-21｜长回合分段显示

[`agy-runtime.ts`](../../packages/host/src/agy-runtime.ts) 在思考与正文切换、开始工具调用或单段达到 4 KiB 时，将已输出的段落移入历史；工具完成后归入历史。回放沿用相同分段。分段不结束原生回合，也不放行排队消息。自动验证：[`agy-runtime.test.ts`](../../packages/host/src/agy-runtime.test.ts)、[`agy-long-turn.test.ts`](../../packages/host/src/agy-long-turn.test.ts)。部署与用户验收待完成。

## 2026-12-13 补充：Bot 工人首句前的配置屏障

AGY 仍没有建会前模型目录。不得为了探测而另建会话、借用活跃会话或改全局配置。仅在 Bot 要求模型或思考深度时，Host 在 `session/new` 得到的真实空会话上读取 `configOptions`。`AgyRuntime.prepareWorker` 独占该会话的配置阶段，按以下顺序完成：

1. 只认原生 `select` 的选项值或唯一完整名称，保留原生 selector ID。指定模型时等待该次 `session/set_config_option` 的 JSON-RPC 响应，核对当前连接、会话对象、代际、配置修订和返回的选择。通知不能替代响应；与通知冲突的旧响应不覆盖新状态。
2. 只从模型确认后的新目录解析思考档。`highest` 是 Bot 侧语义请求，不是 ACP ID。仅对全部选项均可确定等级且有唯一最高有效档的原生词表取最大值；不按位置、数字后缀或默认值猜测。设置后重新验证模型和档位，防止第二条命令撤销第一条选择。
3. 先持久登记工人，再次核对代际、修订和选择；异步提交围栏之后、发出 `session/prompt` 之前再检查一次。不把 `dispatchCommand` 的 `handled` 当作送达。`modelSelection` 表示选择，`currentTurnConfigurationSupported: false` 仍然成立。

选项缺失、歧义、拒绝或未确认时保留未发送的任务，提供原因及有界目录。单次选项写等待 15 秒；超时只隔离该工人，不让通用 ACP 超时逻辑终止共享连接。迟到响应不放行任务，原 RPC 未结束不得重试。仅在同一代际、同一目录、仍为空的原会话可用 `retry_worker_configuration` 接续。连接或身份丢失须人工核对，禁止自动重建、盲发或按目录清理会话。普通 App 和没有配置要求的工人不走选项写入路径。

### AGY-22｜子代理库存投影

`agy acp`（验证版本 `1.5.20`）未提供子代理清单 RPC 或状态通知，子会话步骤除待确认权限外也不经 ACP 推送。为对齐 Claude／Codex／DSH 在 App 的展示，`AgyRuntime` 只读观察当前隔离 profile 下的官方对话日志（`<brain>/<conversationId>/.system_generated/logs/transcript.jsonl`，遇到截断字段时回退 `transcript_full.jsonl`），并结合实时 ACP 子代理审批前缀（`<childId>:<stepId>`），复用既有协议 19 `execution.tasks` / `AgentTaskInventory` 投影至 `execution` 域；不修改协议版本，不读私有数据库，不修改 `hooks.json`，协议 18 沿用原有过滤路径。

- 仅提取有界显示字段（`id`、嵌套 `parentId`、`title <= 80`、`kind <= 48`、`status`），剥离 prompt、正文与工具输出；`shell`／`monitor` 类型名归一化为 `subagent`，避免误归类为后台命令。
- 仅按配对的 `invoke_subagent`／`manage_subagents` 工具调用及 `CHECKPOINT` 摘要识别子代理与终止关系，忽略普通命令输出中的同名文本；未暴露子会话身份的 `swarm`／`run_workflow`、不可读或超限日志诚实标记部分清单（`availability: "unknown", truncated: true`）；连接前遗留的未完成步骤标记 `unknown`，不误报运行中；断线时保留最后已知列表并标记 `availability: "unknown", truncated: false`。
- 实现与断言：[`agy-agent-tasks.ts`](../../packages/host/src/agy-agent-tasks.ts)、[`agy-agent-tasks.test.ts`](../../packages/host/src/agy-agent-tasks.test.ts)、[`agy-runtime.ts`](../../packages/host/src/agy-runtime.ts)、[`agy-runtime.test.ts`](../../packages/host/src/agy-runtime.test.ts)、[`agy-approval.ts`](../../packages/host/src/agy-approval.ts)、[`agy-auth.ts`](../../packages/host/src/agy-auth.ts)、[`agy-client.ts`](../../packages/host/src/agy-client.ts)、[`agent-state-facts.test.ts`](../../packages/host/src/agent-state-facts.test.ts)。双端既有 `BackgroundTasksView`／`BackgroundTasksPanel` 与首页摘要无 `agentKind` 限制，无需改动 App（iOS Live Activity 白名单涉及已发版校验兼容，暂不在本项改动）。
- 自动验证：`npm run typecheck`、改动文件 ESLint 及 11 个 Host 定向测试套件（185 项用例，含协议 18/19 兼容）通过；并对真实 `agy 1.5.20` 隔离 profile 会话日志做离线只读回放核验通过。部署与用户验收：尚未覆盖安装本机 `/Applications/OrbisHost.app`，待用户确认后部署并真机验收。

### AGY-23｜恢复 Antigravity 订阅配额查询

- 恢复 [`agy-usage.ts`](../../packages/host/src/agy-usage.ts) 与 `DesktopRuntime`／`HostService` 的 AGY 订阅配额查询接线：`oauth-personal` 与 `oauth-business` 经验证后通过 `provider.list` 和 `providers` 域通告 `subscriptionSupported: true`，并响应 `provider.subscription`；API Key 与 Agent Platform 继续返回不支持，不伪装为订阅额度。
- 仍只读取 CLI 隔离 profile 的 `antigravity-oauth-token`（`oauth-business` 缺失文件时按需只读原生 keyring 的 `gemini:antigravity`），不持久化、不刷新、不复制 OAuth 凭据；改用平台自带命令（macOS `/usr/bin/security` 且遵循 `ORBIS_NO_KEYCHAIN=1`、Linux `secret-tool`、Windows PowerShell 只读 `CredReadW`/`CredFree`）替代 `@napi-rs/keyring` 与 `ffi-rs`，不引入额外原生 npm 依赖。
- 复用既有 `SubscriptionQuotaSchema`（含可选 `pools`）及 iOS／Android 现有按池展示，不修改协议版本。
- 实现与断言：[`agy-usage.ts`](../../packages/host/src/agy-usage.ts)、[`agy-usage.test.ts`](../../packages/host/src/agy-usage.test.ts)、[`desktop-runtime.ts`](../../packages/host/src/desktop-runtime.ts)、[`host-service.ts`](../../packages/host/src/host-service.ts)、[`host-service.test.ts`](../../packages/host/src/host-service.test.ts)。部署与用户验收：待完成。
