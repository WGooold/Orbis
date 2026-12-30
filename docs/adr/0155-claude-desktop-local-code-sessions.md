# ADR-0155 可选接入 Claude Desktop 本地 Code 会话（Windows 与 macOS）

状态：已实现 · 2026-12-30 · `CLAUDE-DESKTOP-LOCAL-01`

关联：[ADR-0033](0033-claude-code-tui-mods-integration.md) Claude Code TUI Mods 与 Hook 桥接、[ADR-0064](0064-protocol-compatibility.md) 跨版本协议兼容、[ADR-0126](0126-multi-account-automatic-subscription-switching.md) 多账号订阅槽位、[ADR-0132](0132-claude-code-remote-interactions-and-compact-v2-hardening.md) 进程内分片长轮询审批

## 背景与目标

Claude Desktop 的 **Code** 页在本地项目模式下直接驱动内嵌的 Claude Code 引擎，与终端 CLI 共享 `~/.claude/projects/<slug>/<sessionId>.jsonl` 对话存储与 `~/.claude` 插件体系，同时在应用数据目录维护 `claude-code-sessions/<account>/<org>/local_<desktopId>.json` 桌面会话记录。

默认情况下，手机从 **Claude Code (`claude`)** 入口打开该类历史记录或新建对话时，Orbis Host 会在电脑上拉起新的终端窗口，而非在 Claude Desktop 原界面继续对话。

本 ADR 提供由环境变量 `ORBIS_CLAUDE_DESKTOP=1` 显式开启的本地桌面接入能力：

- **零移动端协议改动**：手机端与 Relay 继续沿用既有 `claude` 入口与 `ClaudeModsBridge` / `ClaudeHookBridge` 协议，已发版 `v0.1.37` iOS 与 Android 客户端无需升级即可新建、恢复、流式收发消息、中断回合、审批 `PermissionRequest` 并竞答 `AskUserQuestion`。
- **严格锁死本地 Code 边界**：仅覆盖本机 Claude Desktop **Code** 本地目录交互会话（`recordKind: "ccd"` 或无 Cowork/导出标记的原生本地记录）；普通 Chat、Cowork、远程工作区、SSH、WSL 与云端托管会话一律排除。
- **保留终端与后台工人默认行为**：未设置 `ORBIS_CLAUDE_DESKTOP=1` 时行为完全不变；开启后仅将配对设备发起的新建与离线恢复路由至 Claude Desktop，Host 内部 Bot Worker（`deviceId: "host:bot"`）与本机 CLI 配置入口继续走原有 `TerminalClaudeLauncher`，且 `HostService` 独立维护配对设备 `launchable()` 与 Bot Worker `workerLaunchable()` 状态，互不干扰。

## 核心架构与不变量

### 1. 独立本机握手端点与能力零泄漏探测

- `HostLoopbackServer` 新增受 Bearer Token 保护的 `POST /v1/claude/mods/desktop/hello`。
- 插件 `orbis-host-session-link`（`0.1.16`）在识别到桌面候选引擎时，必先发送不含任何会话标识或目录信息的 `{ "type": "probe" }`：
  - 旧版 Host 返回 `404`，未开启 `ORBIS_CLAUDE_DESKTOP=1` 的新版 Host 返回 `503`；插件将该 `loopback.json` 描述符记为不支持桌面接入，停止向该实例重试，且不注册轮询或转发任何事件。
  - 若用户在运行期暂时停用 Claude 接入，Host 返回 `409`（`desktop_unavailable`），拒绝握手但不永久拉黑当前描述符，以便用户重新启用后恢复。

### 2. 双重本地身份交叉核验与进程所有权隔离

Host 收到桌面 `hello` 时，必须同时核实以下本地证据才允许接入 `ClaudeModsBridge`：

1. **配置目录一致性**：`CLAUDE_CONFIG_DIR` 与 Orbis `ProviderManager.activeClaudeConfigDir()` 均指向默认 `~/.claude`（若用户切换到了非默认的受管多账号隔离目录，立即拒绝自动接入，避免跨账号串话），且桌面应用数据目录下仅存在唯一一份 `claude-code-sessions/<accountUuid>/<orgUuid>` 配置目录（Windows 扫描 `AppData/{Local/Claude-3p,Roaming/Claude,Local/Claude}`，macOS 扫描 `Library/Application Support/{Claude-3p,Claude}`）。
2. **存活本地引擎登记**：`~/.claude/sessions/<pid>.json` 存在唯一匹配记录，满足 `pid > 1` 且本机当前用户进程存活（`process.kill(pid, 0)`）、`kind === "interactive"`、`sessionId` / `cwd` / `version` 一致、`hostSessionId` 为合法 `local_<uuid>`，且 `entrypoint` 属于官方桌面本地引擎集合（官方订阅版 `local-agent` / `local_agent` 或第三方网关版 `claude-desktop` / `claude-desktop-3p`）。
3. **原生桌面会话记录**：`<profileDir>/<hostSessionId>.json` 为普通私有单硬链接文件，核对 `sessionId === hostSessionId`、`cliSessionId === hello.sessionId`、`cwd` 一致、属本地 Code 记录（`recordKind === "ccd"`，或旧格式无 `processName` / `sourceSessionDir`），且未归档、无 `sshConfig` / `wslConfig` / `wslConnection` / `remoteTarget` / `isWorkspaceRemote` / `isHosted`。
4. **进程生命周期归属桌面应用**：插件在桌面模式下绝不执行 `node` 子进程探测父 PID，Host 侧也拒绝任何携带 `processId` 或外部 `launchId` 的桌面 `hello`，从而令 `ClaudeModsBridge` 自动隐去远程关闭进程能力，防止手机端误杀整个 Claude Desktop 客户端。

### 3. 深链接新建/恢复与未认领种子回滚

- **信任与插件版本前置，绝不越权改写配置**：`unavailable()` 与 `launch()` 只读核验 `~/.claude/settings.json`（及项目 `.claude/settings*.json`）已启用 `orbis-host-session-link@orbis-host` 且未设置 `disableAllHooks` / `SAFE_MODE` / `SIMPLE`，同时核验 `~/.claude/plugins/installed_plugins.json` 中对应 `installPath` 已安装 `>= 0.1.16` 桌面版插件（无 CLI 且未安装插件的机器不会虚报 `launchableAgents`）；新建与查看目录配置时只读核验 `~/.claude.json` 中目标目录的 `hasTrustDialogAccepted === true`（且无重定向 `grantLeadsTo`），不代用户写入信任授权、不篡改原生配置、失败时不回退拉起终端。
- **新建会话**：在已初始化且受信任的 `~/.claude/projects/<slug>/<sessionId>.jsonl` 以 `wx`（`0o600`）独占写入 `system` 与 `custom-title` 两条种子记录，登记内存关联意图后通过无 Shell 参数矢量唤起 `claude://resume?session=<sessionId>`（Windows 调用 `%LOCALAPPDATA%\Microsoft\WindowsApps\claude-desktop.exe`，macOS 调用 `/usr/bin/open -a <Claude.app>`）。若唤起调用失败，Host 在校验文件标识与字节长度未变后立即清理该空种子文件，避免污染会话列表。
- **恢复会话与跨重启对账**：要求 `<sessionId>.jsonl` 与未归档本地 `local_<desktopId>.json` 均唯一匹配，唤起 `claude://code/continue?session=local_<desktopId>`（桌面 ID 允许与 `cliSessionId` 不同）；绝不拿 `claude://resume` 把纯终端历史静默导入桌面应用。若新建深链接发出后 Host 在首句入账前重启，`SessionConfigurationStore` 恢复流程与 `resume` 入口均通过已认领的唯一 `local_<desktopId>.json` + 单链接 `.jsonl` 找回原会话，不重复创建，也不放行未被桌面认领的裸种子文件；若自然桌面 `hello` 在唤起前的异步预检窗口内已先行上线，启动器在深链接返回后立即核销关联并返回已上线实例。

### 4. 插件代次隔离、`/clear` 会话轮转与即时停用收敛

- `claude-mod` 以单调递增的 `sessionEpoch` 统管 `pollingTimer` 与桌面启动退避定时器 `probeTimer`（应对 SDK 引擎在 `session.start` 时 `surface === null` 的延迟初始化），每次 `session.start` 先彻底取消旧定时器与在途连接。
- 桌面会话内执行 `/clear` 等不触发 `session.start` 的同进程 `sessionId` 轮转时，连接解析、在途长轮询返回及命令落地前均实时校验 `$.session.id()`，杜绝旧会话在途消息串入新会话，并自动执行新 `sessionId` 的桌面 `probe` 与 `hello`。
- 延迟初始化的桌面候选会话在首步已开始流式输出后才完成首次握手时，在补发 `turn.start` 的同时绑定尚未归属任何远端代次的当前步骤并冲刷前序缓冲分片；若 Host 在回合中途异常离线，连接错误全部收敛为未连接态，绝不阻断原生 `session.append` 或在 `turn.complete` 残留 `activeTurnId`。
- `classic.PermissionRequest` 与 `AskUserQuestion` 在桌面模式下每次转发前均重新发送轻量 `{ "type": "probe" }` 核对最新描述符与桌面接入开关；用户在运行期（不重启 Host）关闭 Claude 接入时，Host 立即吊销已验证的桌面代次并结算挂起交互（不影响普通终端会话），未决审批与提问立即留在电脑本地处理。

## 已知边界（非目标）

- 依赖 Claude Desktop 本地磁盘布局与 `claude://` 深链接协议；若桌面端未响应已发出的深链接（例如停留在登录页或弹窗阻塞），超时后磁盘上可能保留尚未产生对话的种子记录，Host 在深链接已交由系统后不再跨进程删除磁盘文件。
- 多账号/多组织并存多份 `claude-code-sessions` 目录，或启用了非 `~/.claude` 隔离目录时，按安全优先原则拒绝自动选择。
