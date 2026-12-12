# ADR-0112：Orbis Bot 原生内置编码工具与独立 Pi CLI 硬隔离契约

- **状态**：已采纳（Accepted）
- **日期**：2026-12-12
- **关联决策**：
  - [ADR-0104：桌面端后台常驻内存收敛与托盘资源占用菜单](./0104-host-memory-footprint-and-tray-resources.md)
  - [ADR-0107：基于 Pi Core 独立框架的主动式电脑 Agent 领班（Orbis Bot v2）](./0107-proactive-foreman-orbis-bot.md)
  - [ADR-0108：Host 跨 Agent Token 用量统计](./0108-host-token-usage-statistics.md)
  - [ADR-0110：基于四项正交原语与三阶渐进呈现的多 Agent 自由拓扑编排](./0110-orthogonal-multi-agent-orchestration-and-progressive-ux.md)
  - [ADR-0111：基于项目域与多目录边界的多 Bot 管辖模型](./0111-project-scoped-multi-bot-and-directory-boundaries.md)

## 1. 背景与问题

[ADR-0107](./0107-proactive-foreman-orbis-bot.md) 早期将 Orbis Bot 严格限定为“只派单、不亲自改码”的纯编排总管。实际使用中发现，对于查代码、读日志、跑单测、定位问题以及小到中等规模的直接修改，每次都为简单操作拉起外部编码 Worker 与独立 Git Worktree 延迟过高、交互繁琐。

与此同时，在为 Orbis Bot 补齐内置本地编码能力（`read` / `edit` / `write` / `grep` / `find` / `ls` / `bash`）时，如果直接引入 `@earendil-works/pi-coding-agent`（Pi Coding Agent SDK）或复用 `~/.pi/agent/*` 配置，会带来四项明确的架构冲突与隐患：

1. **打包红线冲突**：`scripts/package-host-runtime.mjs` 明确禁止将 `@earendil-works/pi-coding-agent` 打入 Host 运行时包——一旦打包进去，会随 Orbis Host 携带一份多余的 Pi CLI 与 `@earendil-works/pi-tui`，不仅显著膨胀体积，还可能被 Host 的 Agent 探测误判为用户本机已安装的 Pi CLI。
2. **工具层隐式触碰 `~/.pi/agent/bin`**：`@earendil-works/pi-coding-agent` 内置的 `grep` / `find` 工具会通过 `tools-manager` 读写 `~/.pi/agent/bin`（缺失 `rg` / `fd` 时自动下载并写入该目录），`bash` 工具的 `getShellEnv()` 也会将 `~/.pi/agent/bin` 前置塞入子进程 `PATH`，导致 Bot 与独立 Pi CLI 共享目录与可执行文件优先级。
3. **凭据与配置耦合风险**：若 `BotManager` 默认回退读取 `~/.pi/agent/{auth,models,settings}.json`，一方面会把用户独立 Pi CLI 的陈旧默认模型带入 Bot，另一方面在复用单次消费型 OAuth Refresh Token 时可能与外部 Pi CLI 发生刷新竞争。
4. **未来演进撞车风险**：若后续误用 `pi-coding-agent` 的 `createAgentSession()` / `SessionManager` / `SettingsManager`，默认就会读写 `~/.pi/agent/sessions` 与 `~/.pi/agent/settings.json`，直接污染用户独立 Pi Agent 的会话历史、扩展与设置。

因此，本 ADR 确立两项核心架构原则：**Orbis Bot 升级为“亲自干活优先 + 按需派单协同”的实战工程 Bot，但全部内置编码工具与运行态配置由 Orbis 自持实现，与独立 Pi Coding Agent 本体彻底硬隔离**。

## 2. 核心设计决策

### 2.1 依赖边界：只用无头底层核，绝不依赖 `pi-coding-agent`

1. **`@orbis/host` 运行时依赖边界**：
   - 允许保留纯无头底层库 `@earendil-works/pi-agent-core`（进程内 `Agent` 循环 + `JsonlSessionRepo`）与 `@earendil-works/pi-ai`（多供应商统一流式模型层），两者本身不读写 `~/.pi/agent/`。
   - **禁止**在 `packages/host/package.json` 的 `dependencies` 中引入 `@earendil-works/pi-coding-agent` 或 `@earendil-works/pi-tui`；根目录 `devDependencies` 中的 `@earendil-works/pi-coding-agent` 仅限测试、开发脚手架与 `pi-extension` 类型对齐，绝不进入 Host 运行时打包产物。
2. **明确演进红线**：
   - 后续迭代 Orbis Bot 时，不得将 `BotCoreEngine` 替换为 `pi-coding-agent` 的 `createAgentSession()`、`SessionManager`、`SettingsManager` 或 `DefaultResourceLoader`；会话持久化、压缩、技能加载与工具集均沿 Orbis 自有实现独立演进。

### 2.2 Orbis 原生内置编码工具（`packages/host/src/bot-coding-tools.ts`）

在 `BotManager` 向 `BotCoreEngine` 注入领班编排工具（`createBotForemanTools`）的同时，挂载由 Orbis 独立实现的 7 项原生编码工具（`createBotCodingTools`），零新增第三方依赖（复用 `@orbis/host` 已有的 `typebox` 与 `diff`）：

| 工具 | 核心实现与保护约束 |
|---|---|
| `read` | 基于 `node:fs/promises` 读取文本与常见图片（`png/jpg/jpeg/gif/webp`，单图上限 10MB）；文本支持 1-indexed `offset` / `limit` 分页与 50KB 字节截断保护。 |
| `write` | 自动创建父目录；通过文件级串行变更队列（`withFileMutationQueue`）防止同文件并发写竞争。 |
| `edit` | 支持多段 `edits[]` 与单段 `oldText` / `newText` 简写；强制唯一匹配、拒绝重叠区间、保留原文件 BOM 与 CRLF 行尾，通过 `diff` 返回 unified patch。 |
| `ls` | 规范排序列出目录项，目录后缀 `/`，默认上限 500 项与 50KB 截断。 |
| `find` | 优先通过隔离 `PATH` 探测系统已有 `fd` / `fdfind`，缺失时自动回退纯 Node.js 目录遍历（跳过 `.git`、`node_modules` 等重目录），**绝不下载外部二进制**。 |
| `grep` | 优先通过隔离 `PATH` 探测系统已有 `rg`，缺失时自动回退纯 Node.js 文本扫描（跳过二进制与 >2MB 文件），支持正则/字面量、大小写、glob 与上下文行。 |
| `bash` | 跨平台解析本机 Shell（Unix `/bin/bash` → `bash` → `/bin/sh`；Windows Git Bash → `bash.exe` → PowerShell → `cmd.exe`）；支持 `AbortSignal` 整棵进程树中止、超时保护、流式增量回调与尾部行数/字节截断。 |

协作纪律同步更新至 `packages/host/src/bot-preamble.ts`：
- 查代码、读日志、跑命令/测试与小到中等规模修改，优先直接使用内置 7 项编码工具完成并给出验证结果。
- 涉及大型隔离 Worktree 改造、长耗时后台施工、多模型写审/比稿或用户指定外部 Agent（Codex / Claude / Pi 等）时，仍通过 `dispatch_worker`、`send_to_worker` 或 `orchestrate_collaboration` 派单协同。

### 2.3 与独立 Pi Coding Agent 的六层硬隔离契约

| 隔离维度 | 独立 Pi Coding Agent | Orbis Bot（本决策强制约束） |
|---|---|---|
| **会话记录** | `~/.pi/agent/sessions/<cwd>/*.jsonl` | 默认 Bot：`~/.orbis/bot/home/sessions/`；多 Bot：`~/.orbis/bots/<id>/home/sessions/`。`listPiSessions()` 与 Bot `JsonlSessionRepo` 根目录完全独立。 |
| **凭据与模型** | `~/.pi/agent/{auth,models,settings}.json` | `BotManager` 构造 `BotModelResolver` 时显式传 `piAgentDir: ""`，运行期**不再回退读取** `~/.pi/agent/*`，仅消费 Orbis 自身 `ProviderManager` 配置与 Bot 自持 `~/.orbis/bot/auth.json`。 |
| **工具子进程环境** | 继承 `PI_*` 且将 `~/.pi/agent/bin` 置于 `PATH` 首位 | 全部子进程（`which/where`、`rg`、`fd`、`bash`）统一经过 `buildIsolatedBotToolEnv()`：剥离全部 `PI_*` 环境变量（含 `PI_CODING_AGENT_DIR`、`PI_MANAGED_INSTALL_ROOT`、`PI_OFFLINE`、`PI_SESSION_ID` 等），并从 `PATH` 中剔除 `~/.pi/agent/bin`、`$PI_CODING_AGENT_DIR/bin` 与 `$PI_MANAGED_INSTALL_ROOT/bin`。 |
| **二进制与缓存** | 自动下载 `rg`/`fd` 至 `~/.pi/agent/bin` | 禁止自动下载写入 `~/.pi/agent/bin`，只用系统自有工具或纯 Node.js 回退。 |
| **Skills 与扩展** | `~/.pi/agent/{skills,extensions,mcp.json}` | 独立存放于 `<botHome>/skills`，经 `ExtensionManager` 按 `bot:<botId>` 单独管理，绝不加载 `~/.pi/agent/extensions`。 |
| **Token 统计与路由** | `token-usage.ts` 归入 `pi`；外部子进程走 loopback | `token-usage.ts` 独立归入 `orbisBot`；进程内 `BotForemanBackend` 使用固定 `runtimeId`（`orbis-bot` / `orbis-bot:<id>`），所有按 `agentKind === "pi"` 批量操作的路径必须以 `isBotRuntimeId()` 显式排除。 |

### 2.4 ADR-0111 项目目录硬边界延续

`createBotCodingTools` 完整继承 [ADR-0111](./0111-project-scoped-multi-bot-and-directory-boundaries.md) 的 `projectDirs` 沙箱边界：

1. **动态工作目录解析（`resolveEffectiveCwd`）**：每次工具调用实时读取当前 Bot 绑定的 `projectDirs`；非空时默认以首个存在的绑定目录为 `cwd`，空数组（默认全工作区 Bot）回退用户主目录或 `botHomeDir`。
2. **文件工具越界与软链防逃逸（`assertPathInScope`）**：当 `projectDirs` 非空时，`read`、`write`、`edit`、`ls`、`find`、`grep` 均会对目标路径（含尚未创建的嵌套路径最近存在祖先）做 `realpathSync` 规范化，仅允许访问已绑定 `projectDirs` 及其子路径或该 Bot 私有 `botHomeDir`，指向边界外的符号链接一律拦截报错。
3. **`bash` 环境变量提示**：当 `projectDirs` 非空时，通过 `ORBIS_BOT_PROJECT_DIRS` 向子进程暴露当前管辖目录列表。

## 3. 影响与权衡

- **收益**：
  - Bot 具备直接动手读写与调试能力，常见查改任务从“拉外部 Agent + 建 worktree”的数十秒降至秒级直出。
  - 彻底消除 Host 运行时打包误带 `pi-coding-agent` 的隐患，以及与用户独立 Pi CLI 在会话、凭据、`PATH`、`~/.pi/agent/bin` 上的全部潜在冲突。
- **权衡**：
  - `bot-coding-tools.ts` 需由 Orbis 自主维护 7 项基础编码工具；由于依赖面极薄（仅 Node 标准库 + `typebox` + `diff`），维护成本低且更易于按 Orbis 的权限审批、目录沙箱与 UI 工具摘要需求定制。
  - `BotManager` 显式关闭 `piAgentDir` 隐式回退后，若用户仅在外部 Pi CLI 配置了凭据但未在 Orbis Host「供应商」页面导入/启用，Bot 将走 `0-Token` 降级提示用户在 Orbis 供应商页面启用，而非静默借用 `~/.pi/agent/auth.json`（保留 `BotModelResolver` 可选入参 `piAgentDir` 仅用于单测与显式调用）。

## 4. 代码指针与验证

- 核心实现：`packages/host/src/bot-coding-tools.ts`、`packages/host/src/bot-manager.ts`、`packages/host/src/bot-core-engine.ts`、`packages/host/src/bot-foreman-backend.ts`、`packages/host/src/bot-preamble.ts`、`packages/host/src/bot-model-resolver.ts`、`packages/host/package.json`
- 打包守卫：`scripts/package-host-runtime.mjs`
- 自动化验证：
  - `packages/host/src/bot-coding-tools.test.ts`（覆盖 7 项编码工具执行、`projectDirs` 越界与 symlink 防逃逸拦截、`buildIsolatedBotToolEnv` 剥离 `PI_*` 及剔除 `~/.pi/agent/bin`）
  - `npx vitest run packages/host/src/bot-*.test.ts`（8 文件 / 33 用例通过）
  - `npm run typecheck` 与定向 `eslint` 通过
