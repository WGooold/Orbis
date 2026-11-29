# ADR-0101：跨 Agent 统一 Skill 与 MCP 管理

- 状态：Implemented（自动化验证待闭环；未部署；待用户验收）
- 关联：ADR-0019（Host 供应商管理）、ADR-0032（统一状态投影）、ADR-0061（原生配置外部修改对账）、ADR-0064（协议兼容与能力协商）、ADR-0091（OpenCode 共享服务边界）、ADR-0094（Host Agent 启停策略）

## 决策摘要

由 Host 维护本机用户全局级 Skill 与 MCP Server 的统一权威台账，按目标 Agent 家族投影写入各自原生配置文件与技能目录；桌面端提供完整增删改与导入能力，手机端仅通过端到端加密通道读取脱敏状态投影并切换已登记条目的启停。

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

## 5. 分层安全边界与协议协商（ADR-0064）

1. **桌面端（本机可信 IPC）**：`DesktopRuntime` 与 `desktop-bridge.ts` 暴露完整 CRUD（`extensions.read`、`extensions.mcp.get`、`extensions.mcp.save`、`extensions.mcp.delete`、`extensions.mcp.toggle`、`extensions.skill.install`、`extensions.skill.delete`、`extensions.skill.toggle`、`extensions.deployMode.set`、`extensions.import`、`extensions.resync`）。只读查询走 `background` 通道，写操作走 `exclusive` 通道。
2. **手机端（E2EE 远控边界）**：
   - 保持 `PROTOCOL_VERSION = 19` 不变，新增协商特性 `AGENT_EXTENSIONS_FEATURE = "agent.extensions.v1"`。
   - 未声明 `agent.extensions.v1` 的旧版 App 不会收到任何 `agent.extensions.*` 消息；目标列表与 `agentKinds` 同时遵循设备已协商的 Agent 可见性（如未声明 `agent.agy` 则裁剪 `agy`）。
   - 手机端仅允许 `agent.extensions.read`、`agent.extensions.skill.toggle`、`agent.extensions.mcp.toggle`、`agent.extensions.resync`（均携带 `expectedRevision` 乐观并发控制，冲突返回 `status: "conflict"` 与最新快照）。
   - 手机线协议 `AgentExtensionsSnapshotSchema` 从结构上剥离一切秘钥值：MCP 仅下发 `envKeys`、`headerKeys` 与脱敏 `endpointSummary`（`stdio` 仅保留命令基名不含参数，`http`/`sse` 剥离 URL 凭据、查询串与锚点），严禁在手机端创建或修改任意 `stdio` 命令。

## 6. 代码指针与状态追踪

- 协议契约：`packages/protocol/src/agent-extensions.ts`、`packages/protocol/src/index.ts`
- Host 核心引擎：`packages/host/src/extension-targets.ts`、`packages/host/src/mcp-native.ts`、`packages/host/src/skill-library.ts`、`packages/host/src/extension-importer.ts`、`packages/host/src/extension-manager.ts`
- 服务与桌面桥接：`packages/host/src/host-service.ts`、`packages/host/src/desktop-runtime.ts`、`packages/host/src/desktop-bridge.ts`、`packages/host/src/desktop-command-lanes.ts`
- 状态：
  - 代码实现：进行中
  - 自动化验证：待执行（`npm run typecheck`、`npx vitest run`、`npm run lint`）
  - 部署：未部署（仅本机功能阶段）
  - 用户验收：待验收（本阶段交付 ADR + Protocol + Host 引擎与单测；桌面 Qt 界面与移动端界面留待后续阶段）
