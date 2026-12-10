# ADR-0111：基于项目域与多目录边界的多 Bot 管辖模型

- **状态**：已采纳（Accepted）
- **日期**：2026-12-09
- **关联决策**：
  - [ADR-0051：陶瓷微新拟态视觉与交互规范](./0051-ui-style-motion-and-visual-stability-freeze.md)
  - [ADR-0070：跨平台统一设计与交互基线](./0070-unified-design-and-interaction.md)
  - [ADR-0107：主动式个人总管 Orbis Bot 与多实例架构](./0107-proactive-foreman-orbis-bot.md)
  - [ADR-0110：基于四项正交原语与三阶渐进呈现的多 Agent 自由拓扑编排](./0110-orthogonal-multi-agent-orchestration-and-progressive-ux.md)

## 1. 背景与心智纠偏

在 [ADR-0107](./0107-proactive-foreman-orbis-bot.md) 的早期多 Bot 设计中，新建 Bot 采用了「开发助手 / 代码审查 / 发布与 CI / 问题排查」四类**行为身份模板（Role Templates）**。随着 [ADR-0110](./0110-orthogonal-multi-agent-orchestration-and-progressive-ux.md) 将「写 + 审」「双模型比稿」「拆解并行」沉淀为任意总管均可随时调用的**协作阵型工具**，按行为身份切分 Bot 暴露出明显的心智错位：

1. **动作不是身份**：代码审查、问题排查与多模型比稿是推进同一个项目过程中的阶段性动作，用户不会为了审查一段改动而切去另一个没有当前项目上下文的「代码审查 Bot」重新交代背景。
2. **用户真正需要多 Bot 的核心诉求是「按项目隔离管辖域」**：开发者电脑上通常并存多个独立项目，且单个项目往往横跨多个关联文件夹（例如前端仓 `web-app`、后端仓 `api-server` 与共享协议目录 `shared-specs`）。如果所有项目混在同一个 Bot 中，长期记忆（`MEMORY.md`）、活态工作台与会话历史会相互串味；如果每次对话都要手动口述绝对路径，又会显著增加移动端输入负担。

因此，本 ADR 将多 Bot 的核心心智正式确立为：**一个 Bot 负责把控一个项目域（1 Bot = 1 Project Scope），每个 Bot 可绑定该项目下的 1 至多个文件夹目录（`projectDirs`），以此作为上下文记忆与文件系统访问的硬边界**。

## 2. 核心设计决策

### 2.1 去角色人设化：以项目与目录边界定义 Bot

1. **移除客户端角色模板选择**：新建 Bot 界面不再展示「开发助手 / 代码审查 / 发布与 CI / 问题排查」角色模板卡片；每个项目 Bot 天然具备完整的总管调度与四类协作阵型能力。协议层保留 `templateId` 与 `templates` 可选字段仅作滚动升级向后兼容。
2. **一项目多目录绑定（`projectDirs`）**：
   - 每个 Bot 持久化维护有序去重的目录列表 `projectDirs: string[]`（最多 16 个电脑端绝对目录路径）。
   - **新建项目 Bot**：用户在新建面板直接勾选电脑常用目录或通过远程电脑目录树浏览勾选 1 个或多个项目文件夹；勾选首个文件夹时若名称为空，自动带入该目录末级名称作为默认项目 Bot 名称。
   - **默认初始 `Orbis Bot`（`isDefault: true`）**：首次配对时 `projectDirs` 默认为空数组 `[]`（代表「全部工作区」未限定边界，保障首次唤醒零门槛开箱即用）；用户随时可在 `Bot 设置` 中为其绑定专属项目目录或清空恢复为全工作区。
   - **随时增删管辖目录**：在 `Bot 设置` 中可直接查看当前已绑定的多个文件夹，通过常用工作区快捷勾选或远程目录浏览器随时增删保存。
3. **直观的管辖范围副标题**：
   - 切换 Bot 列表与状态副标题不再摘录空泛的 `SOUL.md` 人设口号，而是直接由 `projectDirs` 派生管辖范围摘要（例如单目录显示 `orbis`，双目录显示 `api-server · web-app`，多目录显示 `api-server · web-app 等 3 个目录`，未限定默认 Bot 显示 `全部工作区`）。

### 2.2 Host 层目录硬沙箱与免报路径派单

`projectDirs` 不仅是 UI 标签，更是 `@orbis/host`（`BotManager`）强制执行的访问与派工边界。当某个 Bot 配置了非空 `projectDirs` 时：

1. **路径归属判定（`isWithinProjectScope`）**：
   - 对所有待访问路径同时解析字面规范路径与符号链接真实路径（`realpath`，兼容 macOS `/tmp` 与 `/private/tmp` 等软链）。
   - 目标路径必须等于某个已绑定 `projectDir`、位于其子目录层级内，或属于该 Bot 已派发任务在 `worktreeRoot` 下创建的衍生 Git Worktree 目录；否则一律判定为越界。
2. **工作区感知与巡检自动收敛**：
   - `list_workspaces` 与 `deskDigest`（`look_around`、外部活跃会话、最近工作区）仅返回位于 `projectDirs` 范围内的目录与外部会话，并将已绑定但尚无历史会话的 `projectDirs` 直接纳入工作区清单，确保新建项目 Bot 首轮对话即掌握全部管辖目录的 Git 状态。
   - `search_history`、`watch_session`、`resume_session` 自动过滤或拦截范围外的其他项目会话，杜绝跨项目记忆污染。
3. **派工硬拦截与零路径自动解析**：
   - `dispatch_worker` 与 `orchestrate_collaboration` 支持省略 `repoPath`（当绑定单目录时自动取 `projectDirs[0]`）或直接传入末级目录名（如 `"api-server"` 自动匹配已绑定的完整路径），让用户在手机上交代任务无需输入路径。
   - 若总管尝试向 `projectDirs` 之外的仓库或目录派发任务，Host 直接拦截并返回明确的越界错误提示。

### 2.3 协议契约扩展（`@orbis/protocol`）

在不破坏现有 `host.bot.*` 消息兼容性的前提下增量扩展以下可选字段：

```typescript
// HostBotCreate & HostBotConfigure
projectDirs?: string[]; // 1..4096 字符绝对路径，最多 16 项

// BotSummary
projectDirs?: string[];

// HostBotSnapshot
projectDirs?: string[];
knownDirectories?: string[]; // Host 已发现的电脑常用项目目录（排除内部 bot/home 与临时 worktrees），供客户端一键多选
```

## 3. 跨端交互规范（Android / iOS / Desktop）

1. **双入口多目录选择器**：
   - **已选目录区**：以陶瓷微新拟态列表卡片展示当前已绑定的每个项目文件夹（目录名 + 路径摘要 + 独立的移除按钮，触控热区 `>= 48dp/pt`）。
   - **电脑常用目录快捷多选**：直接展示 `snapshot.knownDirectories` 与 `recentWorkspaces` 去重后的候选目录，点选即可勾选或取消勾选。
   - **浏览电脑目录树**：复用现有的端到端加密远程目录浏览器（iOS `DownloadBrowserView(onSelectPath:)`、Android `DownloadFileSheet(onSelectPath =)`），支持深入电脑任意磁盘层级挑选任意子文件夹加入当前项目的 `projectDirs`。
2. **材质与字号合规**：严格遵守 [ADR-0051](./0051-ui-style-motion-and-visual-stability-freeze.md) 与 [ADR-0070](./0070-unified-design-and-interaction.md)，所有可点击目录项与操作按钮高度 `>= 48dp/pt`，路径副标题字号 `>= 12sp/pt`，不引入硬边框或未注册字号。

## 4. 影响与权衡

- **收益**：用户一眼就能理解「为什么要有多个 Bot」——一个项目一个总管，多个关联文件夹一次绑好，聊天免输路径，不同项目记忆与工作台彻底隔离且不会越界误改其他仓库。
- **兼容性**：老版本持久化的 `orbis-bot.json` 缺少 `projectDirs` 字段时自动回退为空数组 `[]`（保持原有可见范围），新旧客户端通过可选字段平滑演进。
