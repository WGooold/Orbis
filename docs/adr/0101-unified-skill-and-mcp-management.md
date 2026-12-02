# ADR-0101：跨 Agent 统一 Skill 与 MCP 管理

- 状态：Implemented（自动化验证已通过；未部署；待用户验收）
- 关联：ADR-0019（Host 供应商管理）、ADR-0032（统一状态投影）、ADR-0051（视觉与动效基线）、ADR-0061（原生配置外部修改对账）、ADR-0064（协议兼容与能力协商）、ADR-0091（OpenCode 共享服务边界）、ADR-0094（Host Agent 启停策略）

## 决策摘要

由 Host 维护本机用户全局级 Skill 与 MCP Server 的统一权威台账，按目标 Agent 家族投影写入各自原生配置文件与技能目录。产品交互入口收敛至桌面端（紧凑目标矩阵与右侧固定检查器提供完整增删改、启停同步与导入能力）；手机端端到端加密脱敏协议契约（`agent.extensions.v1`）与 Android / iOS 客户端实现仅在代码库静态留存，不在生产运行态挂载界面入口，也不在默认连接握手中声明该特性。

## 1. 权威存储与目录共治

1. **状态台账**：Host 在 `<stateDir>/agent-extensions.json`（权限 `0600`，`.tmp` 原子替换）维护 `version: 1`、单调递增 `revision`、`skillDeployMode`（`auto | symlink | copy`，默认 `auto`）、托管 `mcpServers` 与托管 `skills` 映射。
2. **Skill 物理存储（SSOT）**：默认采用 `~/.agents/skills/<directory>`（支持测试或配置注入覆盖），与本机 `cc-switch` 共用同一中央技能目录；每个技能须为单段目录名（禁止空值、`.`、`..`、前导 `.` 及路径分隔符）且包含 `SKILL.md`。
3. **首次写入备份**：首次改写任一 Agent 原生 MCP 配置文件前，在同一目录生成 `<filename>.orbis.bak` 备份（已存在则不覆盖），保留用户原始手工配置可恢复基线。

## 2. 目标 Agent 家族与原生投影契约

12 个协议层 `AgentKind` 按底层共享配置与目录归并为 9 个扩展目标家族（`AgentExtensionTarget`）：

| 扩展目标 (`target`) | 关联 `AgentKind` | 原生 MCP 路径与格式规则 | 原生 Skill 目录 | MCP / Skill 生效时机 |
|---|---|---|---|---|
| `pi` | `pi` | `~/.pi/agent/mcp.json`（JSON5 `mcpServers`；拒绝 `sse`；ID 限 `[A-Za-z0-9_-]+` 且 `-`/`_` 视为同名冲突；停用保留原生扩展字段并写 `enabled: false`） | `~/.pi/agent/skills` | `next_session` / `next_session` |
| `claude` | `claude` | `~/.claude.json`（JSON5 顶层 `mcpServers`，剔除 UI 元数据字段） | `~/.claude/skills` | `next_session` / `next_session` |
| `codex` | `codex`, `codexDesktop` | `~/.codex/config.toml`（AST 保注释写 `[mcp_servers.<id>]` 并清理遗留 `[mcp.servers.<id>]`；严禁写 `type`、`timeout`、`autoApprove`；严格隔离 `stdio` 与 `http_headers` 传输字段） | `~/.codex/skills` | `restart_required` / `next_session` |
| `dsh` | `dsh`, `dshDesktop` | `~/.dsh/profiles/{web,desktop[,headless,acp]}/cordis.patch.yml`（文件锁保护；拒绝 `sse`；ID 限 1–32 位 `[A-Za-z0-9_-]`；拒绝改写含 `!!js` / YAML 锚点别名或多 profile 分叉条目） | `~/.dsh/skills` | `restart_required` / `next_session` |
| `opencode` | `opencode` | `~/.config/opencode/opencode.jsonc`（优先）或 `opencode.json`（JSON5 `mcp` 键；映射 `local` / `remote`；遵守 ADR-0091 不重启共享服务） | `~/.config/opencode/skills` | `restart_required` / `next_session` |
| `kimiCode` | `kimiCode`, `kimiCodeDesktop` | `<KIMI_CODE_HOME>/mcp.json`（默认 `~/.kimi-code/mcp.json`，保留 `deferred` / `toolTimeoutMs` 等非传输字段；`sse` 写 `transport: "sse"` + `enabled: true`） | `<KIMI_CODE_HOME>/skills` | `restart_required` / `next_session` |
| `hermes` | `hermes` | `~/.hermes/config.yaml`（YAML 1.1 `mcp_servers`；不写 `type`；合并保留 `tools`/`sampling`/`roots`/`auth` 等原生字段；配置了远程 SSH Gateway 时标记 `remote_skipped`） | `~/.hermes/skills` | `restart_required` / `next_session` |
| `agy` | `agy` | `~/.gemini/config/mcp_config.json`（兼容 0 字节空文件；拒绝 `sse`；剥离 `type`/`enabled`/`serverUrl`，启停写 `disabled: false/true`） | `~/.gemini/config/skills` | `next_session` / `next_session` |
| `openclaw` | `openclaw` | `unsupported`（不改写 Gateway 配置） | `~/.openclaw/skills`（仅只读发现为 `unmanaged`，永不自动覆盖或清理） | `restart_required` / `next_session` |

当目标 Agent 的原生根目录在本机尚不存在时，不凭空创建隐藏目录，状态投影报告 `target_missing`。

## 3. 外部修改对账与冲突保护（ADR-0061）

1. **被动读取零覆盖**：`read()` 实时比对托管基线指纹（`baselineFingerprint` / `deployedHash`）与磁盘原生状态。若原生条目被外部手工修改或移除，绝不在读取路径静默覆盖，而是标记 `drifted`（外部变更）或 `conflict`（同名冲突 / 非托管目录占用 / 不安全 YAML）。
2. **Skill 目录归属校验**：启用或停用某 Agent 的 Skill 前，校验 `<target_skills>/<dir>` 必须是直指中央库 `<ssot>/<dir>` 的符号链接，或完整目录树哈希（含隐藏文件与符号链接目标）与中央库一致的托管副本；否则返回 `conflict` 并保留现场。
3. **显式重同步与收编**：用户可通过 `resync` 将托管定义重新投射至原生配置，或在桌面端通过原生导入收编外部配置。

## 4. 一键导入（原生 Agent 与 `cc-switch`）

1. **原生扫描导入**：扫描上述各 Agent 原生 MCP 配置与 `skills` 目录（以及 `~/.agents/skills` 与 `.skill-lock.json`），将有效条目合并入 `<stateDir>/agent-extensions.json` 与 `~/.agents/skills`，同名条目不覆盖已有托管秘钥，仅补充目标启用关系。
2. **`cc-switch` 导入**：使用 Node 内置 `node:sqlite`（`DatabaseSync` 只读模式）读取 `~/.cc-switch/cc-switch.db` 的 `mcp_servers` 与 `skills` 表，结合 `~/.agents/skills` 与 `~/.cc-switch/skills` 物理目录完成无损导入，并按 `~/.pi/agent/skills/<dir>` 实况补齐 Pi 技能启用态。

## 5. 分层安全边界、交互落点与移动端留存策略（ADR-0064）

1. **桌面端（唯一激活的产品交互入口，本机可信 IPC）**：
   - `DesktopRuntime` 与 `desktop-bridge.ts` 暴露完整 CRUD（`extensions.read`、`extensions.mcp.get`、`extensions.mcp.save`、`extensions.mcp.delete`、`extensions.mcp.toggle`、`extensions.skill.install`、`extensions.skill.delete`、`extensions.skill.toggle`、`extensions.deployMode.set`、`extensions.import`、`extensions.resync`）。只读查询走 `background` 通道，写操作走 `exclusive` 通道。
   - 桌面界面 `ExtensionsPane.qml` 采用左侧紧凑单行目标矩阵与右侧固定上下文检查器主从布局，默认隐藏 Agent 内置扩展，将导入、部署模式与重同步收拢至顶部更多菜单。
2. **手机端（代码静态留存，生产运行态不启用）**：
   - 协议契约保留 `PROTOCOL_VERSION = 19` 下的可选协商特性 `AGENT_EXTENSIONS_FEATURE = "agent.extensions.v1"`：线协议 `AgentExtensionsSnapshotSchema` 剥离秘钥明文与命令参数（仅保留 `envKeys`、`headerKeys` 与脱敏 `endpointSummary`），仅定义带 `expectedRevision` 乐观并发控制的读取、启停切换与重同步消息；目标列表与 `agentKinds` 同时遵循设备已协商的 Agent 可见性。
   - Android 与 iOS 客户端在代码库静态保留脱敏快照解析、Store 状态对账与自适应双模式弹层组件，但通过客户端特性开关（`mobileAgentExtensionsEnabled = false`）在生产运行态隐藏设置页与 Agent 页入口，且默认不在 `device.features` 握手中声明 `agent.extensions.v1`。未声明该特性的移动设备不会触发 Host 扩展扫描或接收任何 `agent.extensions.*` 消息。

## 6. 代码指针与状态追踪

- 协议契约：`packages/protocol/src/agent-extensions.ts`、`packages/protocol/src/index.ts`
- Host 核心引擎：`packages/host/src/extension-targets.ts`、`packages/host/src/mcp-native.ts`、`packages/host/src/skill-library.ts`、`packages/host/src/extension-importer.ts`、`packages/host/src/extension-manager.ts`
- 服务与桌面桥接：`packages/host/src/host-service.ts`、`packages/host/src/desktop-runtime.ts`、`packages/host/src/desktop-bridge.ts`、`packages/host/src/desktop-command-lanes.ts`
- 桌面端界面与测试：`packages/windows-host/src/qml/ExtensionsPane.qml`、`packages/windows-host/src/tests/OverviewRowHoverTest.cpp`
- 移动端静态留存实现（生产运行态关闭入口与默认协商）：
  - Android：`android/app/src/main/java/com/orbising/orbis/AgentFeatureNegotiation.kt`、`android/app/src/main/java/com/orbising/orbis/KimiCode.kt`、`android/app/src/main/java/com/orbising/orbis/AgentExtensionsState.kt`、`android/app/src/main/java/com/orbising/orbis/AgentExtensionsScreen.kt`、`android/app/src/main/java/com/orbising/orbis/DesignSettings.kt`、`android/app/src/main/java/com/orbising/orbis/MainActivity.kt`
  - iOS：`ios/Orbis/Orbis/Presentation.swift`、`ios/Orbis/Orbis/OrbisStore.swift`、`ios/Orbis/Orbis/StatusViews.swift`
- 状态：
  - 代码实现：已完成（Host 引擎与桌面端主从矩阵界面已启用；Android / iOS 端扩展管理代码静态留存并关闭生产运行态入口与默认协商）
  - 自动化验证：已通过（Host / Protocol 单测、桌面端 QML 测试、Android 单元测试与仪器测试编译、iOS Swift 单元测试与 UI 测试构建校验）
  - 部署：未部署
  - 用户验收：待验收
