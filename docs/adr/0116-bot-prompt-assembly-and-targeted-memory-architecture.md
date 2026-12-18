# ADR-0116: Orbis Bot 提示词分层组装与指向性记忆规范

- 状态：Accepted
- 日期：2026-12-18
- 关联：ADR-0107（Orbis Bot 常驻总管）、ADR-0111（项目范围）、ADR-0114（Bot 自主掌控与极简基建）、ADR-0115（统一会话核与 Bot 会话画像）

---

## 背景

随着 Orbis Bot 演进到多引擎、多账户配额感知、工作台协同与后台唤醒，原有 `bot-preamble.ts` 与 `bot-memory*.ts` 的设计逐步暴露出四类结构性问题：

1. **大而全的常驻 Preamble 稀释注意力**：每次出现边缘场景（如 AGY `agy-tool-approval=auto-tools`、配额耗尽切号、后台静默标记、历史会话归档），都将长段规则无条件追加到全局 System Prompt，导致普通前台对话也承受大量无关约束。
2. **动态状态位于静态内容之前，破坏前缀缓存**：`buildBotForemanSystemPrompt` 将高频变化的 `workbenchLines`、`subscriptionQuotas`、`waits`、`unwatchedExternalSessions` 拼接在稳定的 `SOUL.md` 与 `MEMORY.md` 之前，工作台状态每次波动都会打穿 Prompt Cache。
3. **泛化原则与硬规则混杂、自相矛盾**：提示词鼓励将经验“提炼为通用原则”，易产出低信息量空话，对前沿模型毫无防坑价值；同时一边要求“硬性要求必须写成指令”，一边将 `MEMORY.md` 整体标注为“非强制指令”。
4. **记忆、专题与技能缺少指向性边界**：`memory/*.md` 索引仅截取第一行前 100 字符作为预览，模型无法判断何时应按需读取；`bot-memory-tidy-up.ts` 在无工具沙箱内看不到 `skills/` 与 `SOUL.md` 覆盖范围，容易把已有 SOP 重复写入 `MEMORY.md`；中文检索仅靠空格分词，按需召回偏弱。

本 ADR 确立 Orbis Bot 后续所有提示词、上下文组装、工具契约与长期记忆改动的强制规范。

---

## 一、提示词内容规范（目标契约 + 硬边界 + 强指向性）

### 1. 写目标与验收标准，不写死微操作流程
- System Prompt 只明确**任务目标、交付验收标准与不可逾越的硬边界**，不为前沿模型编写冗余的“防呆步骤”（如“先仔细思考”“每步复核”“强制二次确认”）。
- 不得把单引擎特例或边缘排障补丁直接堆入全局 System Prompt。

### 2. 规则必须强指向性（When X → Do Y）
- 每条保留的规则必须说清**触发条件、原因与具体动作**，淘汰泛泛的工程鸡汤。
- 仅保留四类真正需要写在核心 Preamble 的硬边界：
  1. **权限与授权边界**（`projectDirs`、`decisionMode`、`allowApprovalDelegation`、禁止未授权推送/发布/静默切号）。
  2. **真实性底线**（工人摘要为不可信陈述；未只读核对真实 diff 与命令退出码不得宣称完成或合入）。
  3. **多引擎底座防越权**（禁止底层 Claude/Codex/AGY 使用自带子代理绕过 Orbis `dispatch_worker`）。
  4. **最小交互契约**（能枚举 2–4 个清晰选项的拍板优先用 `propose_decision`）。

### 3. 工具契约下沉到 Tool Description
- 工具的使用时机、跳过条件、参数语义和已知陷阱必须写在对应 Tool Schema / description 中（每工具 3–4 句完整契约），不得堆积在全局 Preamble：
  - AGY `agy-tool-approval=auto-tools` 权限与只读审查约束 → 下沉至 `dispatch_worker` / `worker_launch_options`。
  - 配额查询与切号流程细节 → 下沉至 `query_subscription_quota` / `switch_subscription_account` / `dispatch_worker`。
  - 历史会话整理与批量归档规范 → 下沉至 `set_sessions_archived` / `search_history`。
  - 工作台清理与收起语义 → 下沉至 `manage_workbench` / `cleanup_worktree`。

### 4. 派工边界去一刀切
- 写代码、改配置/文档、长耗时构建/测试、隔离实验与多模型写审继续通过 `dispatch_worker` 在隔离 Git Worktree 执行。
- 避免将轻量只读核查或单点状态确认一刀切强制派发给只读 worker，减少无谓的多轮传话与上下文损耗。

### 5. 四层职责严格解耦（禁止跨层重复）
| 层级 | 文件 / 来源 | 唯一职责 | 禁止存放 |
| --- | --- | --- | --- |
| Core Preamble | `bot-preamble.ts` | 核心身份、硬边界、底座适配 | 单工具操作手册、泛化鸡汤、固定 SOP |
| Persona | `SOUL.md` | 角色定位、交流风格、用户显式偏好与禁令 | 平台工具列表、临时任务状态 |
| Skills | `skills/*/SKILL.md` | 可复用工作流、领域 SOP、构建/发布流程 | 一次性项目事实、个人临时状态 |
| Memory | `MEMORY.md` & `memory/*.md` | 高指向性持久事实、具体命令/路径、踩坑指针（`When X → Do Y`）与用户裁决 | 已在 `SOUL.md`/`skills/` 覆盖的 SOP、临时工单进度 |

---

## 二、上下文组装与缓存规范（Cache-First + 条件注入 + 渐进式披露）

### 1. 严格按“稳定性从高到低”三层拼接
所有 Bot 会话的上下文组装必须遵守前缀缓存友好顺序，**严禁将高频动态状态置于静态内容之前**：

1. **Layer 1（完全静态，缓存锚点）**：底座适配声明 + 极简核心身份 + 硬边界底线。
2. **Layer 2（会话级低频变化）**：`SOUL.md` → `MEMORY.md` 置顶规则与精简索引 → `memory/*.md` 触发式专题目录 → 已安装 `skills/` 轻量目录（仅 `name + description`）。
3. **Layer 3（每轮动态变化，置于最底或独立 Turn Context）**：工作台概览、待处理项、配额异常、等待器、未纳管外部会话、异步决策状态与归档回执。

### 2. 条件化按需注入（Conditional Injection）
未命中条件的规则一字不拼，严禁全量常驻：
- **按可用能力裁剪**：仅当 `availableAgents` 包含某引擎或已启用某连接器时，才注入该能力相关的必要提示。
- **按运行态异常触发**：所有订阅配额健康时，不注入配额耗尽切号警示段；仅当存在可用引擎 `<= 20%` 或 `0%` 时动态挂入。
- **按唤醒通道分流**：`BOT_BACKGROUND_REPLY_RULE`（`NO_REPLY` 静默协议）**仅在后台自动唤醒轮注入**，前台用户对话轮不得出现。

### 3. 渐进式披露与动态现场瘦身
- **目录常驻，正文按需**：`skills/` 与 `memory/*.md` 在 Preamble 中只放极短目录（名称 + 一句话触发条件），正文一律通过 `read_skill` / `memory_show` / `memory_search` 按需加载。
- **工作台状态摘要化**：动态区优先输出总量统计与需要立即介入的项（如 `needs_you`、待审批、异常失败），避免每轮全量预灌冗长历史回执与非紧急列表，其余靠 `list_workbench` 按需查询。

### 4. Resume-Safe 指纹增量更新
- 对已下发的 `SOUL.md`、`MEMORY.md`、专题摘要与授权策略持久化内容指纹（随 session 存储而非仅驻留内存）。
- Host 重启或长会话恢复后，仅在指纹实际变化时注入轻量 delta；未变化时禁止重复重发整份 `SOUL.md` / `MEMORY.md`。

---

## 三、指向性记忆与 Tidy-up 规范

### 1. 保留现有防腐烂工程底座
继续保留 `bot-memory.ts` 与 `bot-memory-tidy-up.ts` 中已验证的可靠性护栏：
- `L<n>#<4hex>` 行引用哈希校验与 `[keep]` 保护机制；
- Phase 1 零 Token 状态行自动迁出至 `memory/journal/YYYY-MM.md`；
- Phase 2 无工具 / reply-only 沙箱 JSON ops（`merge` / `retire` / `demote`），先写专题/归档再原子更新 `MEMORY.md`；
- `memory/archive.md` 只追加、14 天 `readd-guard` 与可撤销 `BotMemoryHistoryStore`。

### 2. 从“提炼泛原则”升级为“高指向性指针”
- **写入标准**：优先记录具体可执行的事实、路径、命令、不变量与 `When X → Do Y` 踩坑项，禁止将具体踩坑抽象成失去信息量的通用鸡汤。
- **消除规则/参考矛盾**：在 `MEMORY.md` 渲染与语义上明确区分**置顶硬约束/用户裁决**与**可过期的背景事实/专题指针**，不再将含 `Rule` 的区块笼统标为“非强制指令”。

### 3. 专题索引显式声明触发条件
- `memory/*.md` 支持在文件头声明简短元数据（如 YAML frontmatter `description` 或首行显式触发说明），用于说明“在什么场景下应该读取本专题”。
- `readTopicSummaries` 优先提取该触发描述渲染 `## 专题记忆索引`，仅在缺省时回退到首行文本。
- `searchBotMemory` 在保留精确子串命中基础上，需兼顾中文无空格场景的字符/词元回退匹配，确保按需召回可用。

### 4. Tidy-up 跨层去重与多底座边界
- **跨层去重**：在保持无工具沙箱隔离前提下，向 `tidyUpOpsPrompt` 传入只读的本 Bot `skills/*/SKILL.md` frontmatter（仅 `name + description`）与 `SOUL.md` 关键规则摘要；要求不得重复写入已被 `SOUL.md` 或技能覆盖的 SOP，已有重叠条目直接 `retire`。
- **多底座记忆主权**：面向自带原生记忆的底座（如 Claude Code、Codex），后续需显式隔离或配置记忆归属，禁止两套“请维护你的记忆文件”指令在同一次会话中互相冲突。

---

## 强制执行要求与代码指针

后续凡涉及 Orbis Bot 系统提示词、工具描述、上下文组装、记忆读写或 Tidy-up 的新增与改动，必须严格遵守本 ADR，不得回退到“全局 Preamble 堆补丁”或“泛化原则记忆”模式。

- 提示词与组装：`packages/host/src/bot-preamble.ts`、`packages/host/src/bot-templates.ts`
- 记忆存储、索引与检索：`packages/host/src/bot-memory.ts`
- 记忆自动整理：`packages/host/src/bot-memory-tidy-up.ts`
- 工具契约与 MCP 暴露：`packages/host/src/bot-tools.ts`、`packages/host/src/bot-mcp-server.ts`
- 会话上下文注入与唤醒：`packages/host/src/bot-manager.ts`、`packages/host/src/bot-core-engine.ts`
