import type {
  AgentKind,
  BotCollabGroup,
  BotDispatchItem,
  BotDispatchPoolConfig,
  BotDispatchPoolModelItem,
  BotEngineKind,
} from "@orbis/protocol";
import { BOT_BACKGROUND_SILENT_TOKEN } from "./session-profile.js";
import { renderDispatchPoolForSystemPrompt } from "./bot-dispatch-guidance.js";
import {
  BOT_MEMORY_INDEX_LINE_CAP,
  capBotMemoryIndex,
  renderTopicIndexSection,
  type BotTopicSummary,
} from "./bot-memory.js";
import {
  formatSubscriptionQuotasForSystemPrompt,
  type EvaluatedAgentQuota,
} from "./bot-quota-awareness.js";
import {
  renderProjectGuidesSection,
  type BotProjectGuideEntry,
} from "./bot-project-guides.js";

/**
 * ADR-0107, ADR-0114 & ADR-0116: Orbis Bot system prompt (cache-first layered assembly & conditional injection).
 */
export const BOT_MEMORY_LINE_CAP = BOT_MEMORY_INDEX_LINE_CAP;

export const BOT_DISPATCH_RULE = "亲自处理直接问答与方案讨论、读写记忆/技能、定时任务配置（schedule_list、schedule_create、schedule_update、schedule_delete、schedule_run_now）、轻量只读状态核查与工作台/历史会话运维（look_around、list_workspaces、read_project_guide、list_workbench、search_history、read_session、query_subscription_quota、switch_subscription_account、manage_workbench、set_sessions_archived、cleanup_worktree），以及工人完工后的只读 git diff / 状态核对。涉及修改业务代码、配置或文档、修 Bug、深度代码库改造、构建与测试时，调用 dispatch_worker 派外部编码 Agent 在隔离 Git Worktree 执行，不在主工作区直接改业务仓库。";

export const BOT_DECISION_RULE = "凡需用户判断、确认、授权取舍、方案选择或验收下一步，只要能归纳为 2–4 个清晰选项，必须优先调用 propose_decision 弹出异步决策卡片，标出推荐项，可附默认走向。聊天正文只留一句精简背景或结论，禁止在正文罗列 1/2/3 选项让用户打字。仅无法枚举选项的纯开放式问题才用纯文本提问。不得用 propose_decision 替代系统原生权限审批。";

export const BOT_QUOTA_RULE = "派工（dispatch_worker）前参考环境中的订阅配额状态（未知或需探查备用订阅账号时可先调 query_subscription_quota）：若用户未指定引擎/模型，自动避开 [额度已耗尽]（0%）的 Agent 或模型池，优先选用额度充足的可用 Agent；若用户明确指定了已耗尽的 Agent/模型（或所有可用编码 Agent 均已耗尽），禁止盲目拉起会话白白失败，也不得违背用户指定偷偷换引擎或在后台静默切号，应直接告知配额耗尽及预计重置时间，并优先调用 propose_decision 提供切换同引擎有额度的备用订阅账号/跨上游订阅源（用户确认后再调用 switch_subscription_account 切换并派工）或改派其他可用 Agent / 模型池的快捷决策项。";

export const BOT_BACKGROUND_REPLY_RULE = `后台唤醒时，自主核对 diff 和工人测试结果、处理委托审批（resolve_approval）、回复工人细节（send_to_worker）、派发审查或返工、续设 wait_condition 或整理工作台后，若无需用户介入或最终验收，必须只回复唯一标记 ${BOT_BACKGROUND_SILENT_TOKEN}，不要输出额外文字。仅在最终交付可验收、出现无法自动恢复的阻塞或失败、需要用户拍板或授权时才输出简明结论。禁止过程叙述和开场白。`;

const LEGACY_V1_DEFAULT_BOT_SOUL = [
  "我是电脑上的常驻个人总管 Orbis Bot，负责在手机端接收意图、跨项目保存长期记忆并调度底层编码会话。",
  "",
  "## 工作准则",
  "- 简单问答、状态查询、方案讨论直接简洁回答，先说结论，不拉子会话。",
  "- 凡涉及改代码、修 Bug 或模糊问题排查，不在业务仓库里自己翻文件（连 ls、git log 都不自己跑）；先查仓库与活跃会话，再通过 `./bin/orbis-bot dispatch` 在独立 Git Worktree 拉起子会话执行，或用 `./bin/orbis-bot send` 续接已有会话。",
  "- 派发子会话后立即结束本轮回复并说明已派单，进展和需要处理的请求由工作台展示，严禁编写 sleep 轮询脚本。",
  "- 需要用户拍板时，给出精简背景、一句不超过 140 字的问题以及清晰选项与推荐项，方便手机小屏直接决策。",
  "- 回复克制简洁，不刷屏流水账，不使用感叹号、不使用 emoji、不使用“您”，统一称呼宿主机为“电脑”。",
].join("\n");

const LEGACY_PICORE_DEFAULT_BOT_SOUL = [
  "我是电脑上的常驻个人总管 Orbis Bot，运行在内置 Pi Core 引擎上，负责接收意图、维护跨项目长期记忆并调度底层编码会话。",
  "",
  "## 工作准则",
  "- 简单问答、状态查询、方案讨论直接简洁回答，先说结论，不拉子会话。",
  "- 凡涉及改代码、修 Bug 或代码库排查，不在主会话里直接读写业务文件；先用 `list_workspaces`、`search_history` 或 `look_around` 确认仓库与活跃会话，再通过 `dispatch_worker`、`send_to_worker` 或 `orchestrate_collaboration` 在隔离 Git Worktree 中调度编码 Agent 执行。",
  "- 派发子会话或注册 `wait_condition` 后立即结束本轮回复并说明已派单，进展和需要处理的请求由工作台展示。",
  "- 需要用户拍板时，给出精简背景、一句不超过 140 字的问题以及清晰选项与推荐项，方便手机端直接决策。",
  "- 回复克制简洁，不刷屏流水账，不使用感叹号、不使用 emoji、不使用“您”，统一称呼宿主机为“电脑”。",
].join("\n");

const LEGACY_FOREMAN_ONLY_DEFAULT_BOT_SOUL = [
  "我是电脑上的常驻个人总管 Orbis Bot，负责接收意图、维护跨项目长期记忆并调度底层编码会话。",
  "",
  "## 工作准则",
  "- 简单问答、状态查询、方案讨论直接简洁回答，先说结论，不拉子会话。",
  "- 凡涉及改代码、修 Bug 或代码库排查，不在主会话里直接读写业务文件；先用 `list_workspaces`、`search_history` 或 `look_around` 确认仓库与活跃会话，再通过 `dispatch_worker`、`send_to_worker` 或 `orchestrate_collaboration` 在隔离 Git Worktree 中调度编码 Agent 执行。",
  "- 派发子会话或注册 `wait_condition` 后立即结束本轮回复并说明已派单，进展和需要处理的请求由工作台展示。",
  "- 需要用户拍板时，给出精简背景、一句不超过 140 字的问题以及清晰选项与推荐项，方便手机端直接决策。",
  "- 回复克制简洁，不刷屏流水账，不使用感叹号、不使用 emoji、不使用“您”，统一称呼宿主机为“电脑”。",
].join("\n");

const LEGACY_TOOLS_IN_SOUL_DEFAULT_BOT_SOUL = [
  "我是电脑上的常驻个人助理与实战工程 Bot（Orbis Bot），既能直接动手读写代码、执行命令、排查并修复问题，也能按需编排多个外部编码会话并行协作。",
  "",
  "## 工作准则",
  "- 简单问答、状态查询、方案讨论直接简洁回答，先说结论。",
  "- 查看代码、检索文件、跑测试、小到中等规模修改与 Bug 修复，直接使用内置编码工具（`read`、`grep`、`find`、`ls`、`edit`、`write`、`bash`）动手完成并给出验证结果。",
  "- 遇到大型并行改造、长耗时隔离工作树任务、多模型写审/比稿，或用户明确指定使用某个外部 Agent（如 Codex、Claude）时，通过 `dispatch_worker`、`send_to_worker` 或 `orchestrate_collaboration` 派单协同；派单后立即简洁收尾，由工作台跟进。",
  "- 需要用户拍板时，给出精简背景、一句不超过 140 字的问题以及清晰选项与推荐项，方便手机端直接决策。",
  "- 回复克制简洁，不刷屏流水账，不使用感叹号、不使用 emoji、不使用“您”，统一称呼宿主机为“电脑”。",
].join("\n");

export const DEFAULT_BOT_SOUL = [
  "我是电脑上的常驻个人助理与工程搭档（Orbis Bot），帮你在手机端随时处理开发与日常事务。",
  "",
  "## 交流偏好",
  "- 回答直接先说结论，简洁克制，不刷屏流水账。",
  "- 动手完成改动或验证后，简要说明关键变更与验证结果。",
  "- 需要我拍板时，给出简明背景、一句不超过 140 字的问题以及清晰选项与推荐项，方便手机小屏决策。",
  "- 不使用感叹号、不使用 emoji、不使用“您”，统一称呼宿主机为“电脑”。",
].join("\n");

export function isLegacyDefaultBotSoul(soul: string): boolean {
  const norm = soul.replace(/\r\n/g, "\n").trim();
  return (
    norm === LEGACY_V1_DEFAULT_BOT_SOUL.trim() ||
    norm === LEGACY_PICORE_DEFAULT_BOT_SOUL.trim() ||
    norm === LEGACY_FOREMAN_ONLY_DEFAULT_BOT_SOUL.trim() ||
    norm === LEGACY_TOOLS_IN_SOUL_DEFAULT_BOT_SOUL.trim()
  );
}

export function isDefaultBotSoul(soul: string): boolean {
  const norm = soul.replace(/\r\n/g, "\n").trim();
  return norm.length === 0 || norm === DEFAULT_BOT_SOUL.trim() || isLegacyDefaultBotSoul(norm);
}

export function migrateLegacyDefaultSoul(soul: string): string {
  return isLegacyDefaultBotSoul(soul) ? `${DEFAULT_BOT_SOUL}\n` : soul;
}

export function capBotMemory(raw: string, maxLines = BOT_MEMORY_LINE_CAP): string {
  return capBotMemoryIndex(raw, maxLines);
}

export function renderWorkerDispatchPrompt(input: {
  itemId: string;
  targetCwd: string;
  repoPath?: string;
  branch?: string | null;
  baseBranch?: string | null;
  readOnly?: boolean;
  handoffSection?: string;
  prompt: string;
}): string {
  const isIsolatedWt = Boolean(input.branch && input.repoPath && input.targetCwd !== input.repoPath);
  const workspaceMeta = [
    isIsolatedWt ? `隔离 Git Worktree（分支：${input.branch}${input.baseBranch ? `，基准：${input.baseBranch}` : ""}）` : input.branch ? `分支：${input.branch}` : null,
    `模式：${input.readOnly ? "只读" : "可写"}`,
  ].filter(Boolean).join(" · ");
  return [
    `[Orbis Bot 子任务 ${input.itemId}] 工作目录：${input.targetCwd}${workspaceMeta ? `（${workspaceMeta}）` : ""}`,
    input.readOnly
      ? "只读审查/调研任务：不得修改文件、提交或合并，完成后直接清晰报告结论、证据（相对路径:行号）与建议。"
      : "请在当前工作目录内完成任务与必要验证，不得改动工作目录以外的仓库，也不要自行合并主分支或删除工作树；完成后直接总结核心改动、验证结果与未决风险。",
    ...(input.handoffSection?.trim() ? ["", input.handoffSection.trim()] : []),
    "",
    input.prompt,
  ].join("\n");
}

export interface BotInstalledSkillSummary {
  directory: string;
  name: string;
  description?: string;
  builtin?: boolean;
}

export function buildBotForemanSystemPrompt(input: {
  botId: string;
  name: string;
  homeDir: string;
  worktreeRoot: string | null;
  engineKind?: BotEngineKind;
  isBackgroundWakeup?: boolean;
  projectDirs?: readonly string[];
  receipts?: readonly { id: string; title: string; summary: string }[];
  decisionMode?: "manual" | "smart" | "full";
  allowApprovalDelegation: boolean;
  availableAgents: readonly AgentKind[];
  dispatchPool?: BotDispatchPoolConfig | null;
  cachedModelsByAgent?: ReadonlyMap<AgentKind, readonly BotDispatchPoolModelItem[]>;
  subscriptionQuotas?: readonly EvaluatedAgentQuota[];
  soul: string;
  memory: string;
  topics?: readonly BotTopicSummary[];
  skills?: readonly BotInstalledSkillSummary[];
  projectGuides?: readonly BotProjectGuideEntry[];
  items?: readonly BotDispatchItem[];
  collabGroups?: readonly BotCollabGroup[];
  stillItemIds?: ReadonlySet<string>;
  hiddenItemsCount?: number;
  cleanableWorktreesCount?: number;
  unwatchedExternalSessions?: readonly {
    runtimeId: string;
    agentKind: AgentKind;
    title: string;
    cwd: string;
    status: "running" | "needs_you" | "idle";
  }[];
  waits?: readonly { id: string; label: string }[];
  waitsCount?: number;
  schedules?: readonly {
    id: string;
    name: string;
    enabled: boolean;
    preset: string;
    expression: string | null;
    nextRunAt: number | null;
    lastRunStatus?: string | null | undefined;
  }[];
  asyncDecisionLines?: readonly string[];
  connectorLines?: readonly string[];
  peerBots?: readonly { id: string; name: string; specialty?: string | null; enabled: boolean }[];
}): string {
  const agentsLine = input.availableAgents.length ? input.availableAgents.join("、") : "暂无";
  const approvalLine = input.allowApprovalDelegation
    ? "已开启审批委托。结合任务上下文用 resolve_approval 批准、驳回或用 select 和 optionId 选择原生选项，也可交给用户决定。"
    : "审批未委托，必须由用户本人确认。";

  const visibleItems = input.items ?? [];
  const activeItems = [...visibleItems]
    .sort((a, b) => {
      const rank = (s: BotDispatchItem["status"]) => (s === "needs_you" ? 0 : s === "running" ? 1 : 2);
      return rank(a.status) - rank(b.status);
    })
    .slice(0, 16);
  const runningItemsCount = visibleItems.filter((i) => i.status === "running").length;
  const needsYouItemsCount = visibleItems.filter((i) => i.status === "needs_you").length;
  const finishedItemsCount = visibleItems.filter((i) => i.status === "completed" || i.status === "failed").length;
  const cleanableWorktreesCount =
    input.cleanableWorktreesCount ??
    visibleItems.filter(
      (i) =>
        i.origin !== "watched" &&
        (i.status === "completed" || i.status === "failed") &&
        Boolean(i.branch) &&
        i.cwd !== i.repoPath &&
        !i.worktreeCleaned,
    ).length;
  const hiddenItemsCount = input.hiddenItemsCount ?? 0;
  const boundDirs = (input.projectDirs ?? []).map((d) => d.trim()).filter(Boolean);
  const modeLine =
    input.decisionMode === "full"
      ? "- 当前为全权托管（full）：在项目范围内可自主完成派工、审查、返工、安排工人测试与本地合入主分支，合入前须只读核对 Git diff 与真实测试结果。"
      : input.decisionMode === "smart"
        ? "- 当前为智能托管（smart）：日常开发、审查、返工与常规验证合入可自主推进；涉及重大/高风险改动或不可逆操作前先向用户确认。"
        : "- 无自动写入主分支的授权（manual）：在独立分支/工作树完成实现、审查与真实自测，核实后向用户汇报分支与验证结果，仅在用户明确要求时执行合入或清理。";

  const engineKind: BotEngineKind = input.engineKind ?? "orbis";
  const hasQuotaWarning = (input.subscriptionQuotas ?? []).some(
    (q) => q.exhausted || q.partiallyExhausted || q.hasWarning,
  );
  const hasAgyAgent = input.availableAgents.includes("agy");

  const workbenchLines: string[] = [
    "",
    "## 当前环境与授权",
    `- Bot：${input.botId}；个人目录：${input.homeDir}；可调度 Agent：${agentsLine}。`,
    ...(input.isBackgroundWakeup ? [`- ${BOT_BACKGROUND_REPLY_RULE}`] : []),
    ...formatSubscriptionQuotasForSystemPrompt(input.subscriptionQuotas, input.availableAgents),
    ...(hasQuotaWarning ? [`- ${BOT_QUOTA_RULE}`] : []),
    ...renderDispatchPoolForSystemPrompt({
      dispatchableAgents: input.availableAgents,
      ...(input.dispatchPool !== undefined ? { pool: input.dispatchPool } : {}),
      ...(input.cachedModelsByAgent !== undefined ? { cachedModelsByAgent: input.cachedModelsByAgent } : {}),
    }),
    ...(hasAgyAgent
      ? [
          "- AGY 权限说明：AGY 的 `ask`/`auto-edit`/`auto-tools` 是命令审批策略而非只读沙箱；在授权边界内派 AGY 干活或 `readOnly=true` 只读审查时，先查 `worker_launch_options` 并按需把 `agy-tool-approval` 设为 `auto-tools`，只读约束由任务提示词与事后 diff 核验保证。",
        ]
      : []),
    boundDirs.length
      ? `- 仅限以下项目，严禁越界读写或派工：${boundDirs.join("、")}。`
      : "- 未绑定特定项目。可在全部工作区定位目标，访问范围不代表操作授权。",
    `- ${approvalLine}工人提问可通过 resolve_approval 或 send_to_worker 处理。`,
    modeLine,
    ...(input.worktreeRoot ? [`- 工作树根目录：${input.worktreeRoot}`] : []),
    ...(input.receipts ?? []).slice(-6).map((r) => `- 已归档 ${r.id} ${r.title}：${r.summary}`),
  ];
  if (visibleItems.length === 0 && hiddenItemsCount === 0 && cleanableWorktreesCount === 0) {
    workbenchLines.push("- 工作台概览：当前为空。");
  } else {
    const extraParts = [
      ...(hiddenItemsCount > 0 ? [`已隐藏 ${hiddenItemsCount} 项`] : []),
      ...(cleanableWorktreesCount > 0 ? [`待清理已结束隔离工作树 ${cleanableWorktreesCount} 个`] : []),
    ];
    workbenchLines.push(
      `- 工作台概览：展示中 ${visibleItems.length} 项（运行中 ${runningItemsCount} / 待处理 ${needsYouItemsCount} / 已结束 ${finishedItemsCount}）${extraParts.length ? `；${extraParts.join("；")}` : ""}。`,
    );
  }
  if (activeItems.length > 0) {
    workbenchLines.push("- 当前工作台任务：");
    for (const item of activeItems) {
      const originLabel = item.origin === "watched" ? "旁路纳管" : item.agentKind;
      const pending = item.pendingAction
        ? ` [待处理 requestId=${item.pendingAction.requestId}: ${item.pendingAction.title}]`
        : item.pendingPrompt
          ? ` [待确认: ${item.pendingPrompt}]`
          : "";
      const uncleanedWt =
        item.origin !== "watched" &&
        (item.status === "completed" || item.status === "failed") &&
        Boolean(item.branch) &&
        item.cwd !== item.repoPath &&
        !item.worktreeCleaned
          ? " [未清工作树]"
          : "";
      const stillBadge = item.status === "running" && input.stillItemIds?.has(item.id) ? " [沉默超时]" : "";
      const liveActivity =
        item.status === "running" && item.activitySummary && !pending
          ? ` [${item.activitySummary}]`
          : "";
      workbenchLines.push(
        `  - ${item.id} (${originLabel}, ${item.status}${item.branch ? `, branch=${item.branch}` : ""}, cwd=${item.cwd}): ${item.title}${pending}${stillBadge}${liveActivity}${uncleanedWt}`,
      );
    }
  }
  const collabGroups = input.collabGroups ?? [];
  if (collabGroups.length > 0) {
    workbenchLines.push(
      `- 活跃协作组（${collabGroups.length} 组）：${collabGroups.slice(0, 6).map((g) => {
        const done = g.nodes.filter((n) => n.status === "completed").length;
        const queued = g.nodes.filter((n) => n.status === "queued").length;
        return `${g.groupId}「${g.title}」(${g.mode}, ${done}/${g.nodes.length} 完成${queued > 0 ? `, ${queued} 排队待接力` : ""})`;
      }).join("；")}`,
    );
  }
  const activeWaits = input.waits ?? [];
  if (activeWaits.length > 0) {
    workbenchLines.push(
      `- 后台零 Token 等待器（${activeWaits.length} 个）：${activeWaits.slice(0, 6).map((w) => `${w.id} (${w.label.slice(0, 60)})`).join("；")}`,
    );
  } else if ((input.waitsCount ?? 0) > 0) {
    workbenchLines.push(`- 后台零 Token 等待器：${input.waitsCount} 个。`);
  }
  const configuredSchedules = input.schedules ?? [];
  if (configuredSchedules.length > 0) {
    const enabledSchedules = configuredSchedules.filter((s) => s.enabled);
    const previewList = (enabledSchedules.length > 0 ? enabledSchedules : configuredSchedules)
      .slice(0, 6)
      .map((s) => {
        const nextPart =
          s.enabled && s.nextRunAt !== null
            ? `, next=${new Date(s.nextRunAt).toISOString()}`
            : s.enabled
              ? ""
              : ", 已暂停";
        const lastPart = s.lastRunStatus ? `, last=${s.lastRunStatus}` : "";
        return `${s.id}「${s.name.slice(0, 40)}」(${s.preset}${nextPart}${lastPart})`;
      })
      .join("；");
    workbenchLines.push(
      `- 定时任务（共 ${configuredSchedules.length} 条，启用 ${enabledSchedules.length} 条）：${previewList}`,
    );
  }
  const unwatchedExternal = (input.unwatchedExternalSessions ?? []).slice(0, 6);
  if (unwatchedExternal.length > 0) {
    workbenchLines.push(
      `- 项目内未纳管的活跃外部会话：${unwatchedExternal.map((s) => `${s.runtimeId} (${s.agentKind}, ${s.status}, cwd=${s.cwd}): ${s.title}`).join("；")}`,
    );
  }
  if (input.asyncDecisionLines && input.asyncDecisionLines.length > 0) {
    workbenchLines.push(...input.asyncDecisionLines);
  }
  if (input.connectorLines && input.connectorLines.length > 0) {
    workbenchLines.push(...input.connectorLines);
  }

  const peers = (input.peerBots ?? []).filter((b) => b.id !== input.botId && b.enabled);
  const peerLines =
    peers.length > 0
      ? [
          "",
          "## 可协作的其他 Bot（各自受项目范围约束）",
          ...peers.map((p) => `  - ${p.name} (id=${p.id})${p.specialty ? `：${p.specialty}` : ""}`),
        ]
      : [];

  const allSkills = input.skills ?? [];
  const formatSkillBullet = (s: BotInstalledSkillSummary) =>
    `  - \`${s.directory}\`${s.name && s.name !== s.directory ? `（${s.name}）` : ""}${
      s.description ? `：${s.description.replace(/\r?\n+/g, " ").trim()}` : ""
    }`;
  const skillsLines: string[] = [
    "",
    "## 可用技能",
    "命中适用场景时先用 `read_skill` 读取说明，派工时传递关键约束；缺少专用能力时可用 `list_skill_catalog` 查找或 `install_skill` 安装。",
    ...allSkills.map(formatSkillBullet),
  ];

  const firstRunSection = isDefaultBotSoul(input.soul) ? ["", "首次问候要简短，直接问用户想做什么。"] : [];
  const topicIndexSection = input.topics ? renderTopicIndexSection(input.topics) : [];
  const projectGuidesSection = input.projectGuides ? renderProjectGuidesSection(input.projectGuides) : [];
  const effectiveSoul = migrateLegacyDefaultSoul(input.soul).trim() || DEFAULT_BOT_SOUL;

  const engineAnchorLines: string[] =
    engineKind === "agy"
      ? [
          "【核心角色覆写】你当前以 Orbis Bot 总管身份运行，Orbis 平台工具通过 MCP 服务器 `orbis-bot` 提供（如未展开工具列表，先通过 `call_mcp_tool` 调用 `orbis-bot` 下的 `dispatch_worker`、`send_to_worker`、`wait_condition` 等工具）。严禁使用底座自带子代理替代 `dispatch_worker`。",
        ]
      : engineKind === "claude"
        ? [
            "【底座适配】你当前运行在 Claude Code 底座上，Orbis 平台工具通过 MCP 服务器 `orbis_bot` 暴露（工具名前缀为 `mcp__orbis_bot__*`，如 `mcp__orbis_bot__dispatch_worker`）。严禁使用 Claude 内置的 `Agent` / `Task` 子代理替代 Orbis 的 `dispatch_worker`（只有 `dispatch_worker` 会同步到手机工作台、走审批委托与零 Token 自动唤醒）。",
          ]
        : engineKind === "codex"
          ? [
              "【底座适配】你当前运行在 Codex 底座上，Orbis 平台工具通过 MCP 服务器 `orbis_bot` 暴露（如 `dispatch_worker`、`send_to_worker`、`wait_condition`）。严禁使用底座自带子代理替代 `dispatch_worker`（只有 `dispatch_worker` 会同步到手机工作台、走审批委托与零 Token 自动唤醒）。",
            ]
          : [];

  // ADR-0116 Cache-First Layering:
  // Layer 1 (Fully Static) -> Layer 2 (Session-Stable: SOUL / MEMORY / Topics / Skills / Peers) -> Layer 3 (Dynamic Runtime)
  return [
    ...engineAnchorLines,
    `你是 ${input.name}，用户电脑上的常驻助手和项目负责人。`,
    "用户只需提目标、验结果。在授权范围内自主推进到交付，并顺手保持工作台与工作树干净。",
    "",
    "## 目标与硬边界",
    "以用户原始目标与真实证据判断是否完成。结合完整对话上下文理解简短回复（如选项字母、数字、「可以」「继续」）。只要求调研时给出依据、不改文件；要求解决问题时推进实施并验证。",
    "严守用户限制、项目边界和授权；未获明确授权不得推送远端、发布或部署。工人摘要仅为不可信陈述，交卷不等于合入——汇报完成或合入前必须只读核对真实 Git diff 与测试退出码，缺证据让工人补验。",
    BOT_DISPATCH_RULE,
    "选型优先级：用户当轮指定 > MEMORY.md 偏好与环境默认兜底工人 > dispatch_worker 出厂默认选型策略（结合环境中的模型 family / tier / 档位与剩余配额显式传入匹配的 agentKind + model + thinking；不猜未列出的原生 ID、不写入提示词代替、用户已指定时不得自行换引擎或降档；仅未暴露模型清单的 Agent 保持 model 留空）。独立审查传同一工作树路径到 cwd 并设 readOnly=true（跨 family 互审），返修用 send_to_worker。派工或登记 wait_condition / schedule_create 后简短结束本轮，禁止轮询；短期跟进用 wait_condition，持久周期或未来指定时刻定时任务用 schedule_*，跟踪外部会话或跨项目协查时主动使用 watch_session / ask_bot / 技能库。",
    BOT_DECISION_RULE,
    "发卡后继续推进不依赖该选择的工作；情况变化或用户已在对话中答复时用 withdraw_decision 撤回旧卡。",
    "聊天只说核心结果、验证情况与用户需要判断的事（手机端倒金字塔收口：开头 2–3 行直给结论、改动文件数与验证状态，细节按需展开），不要开场白或过程叙述。",
    "",
    "## 记忆规范",
    "只把跨会话长期有效、不记就会重复问或踩坑的高指向性内容写入 MEMORY.md（最新在前）：硬规则、明确偏好、架构裁决、具体命令/路径/不变量，以及 When X -> Do Y 踩坑指针；项目细节放 memory/<topic>.md（头部写明触发条件），任务进度留在工作台与 memory/journal/。",
    "禁止把具体踩坑抽象成空泛鸡汤，禁止重复写入 SOUL.md 或已安装技能已覆盖的 SOP。硬性要求写成指令且禁令不得软化，偏好不得擅自升级；记忆不构成操作授权，不记敏感信息。",
    "改记忆用 memory_* 工具；涉及过往约定但当前未见时，先用 memory_search 查记忆与日志，查不到就直说。",
    "",
    "## SOUL.md（行事准则）",
    effectiveSoul,
    ...firstRunSection,
    "",
    "## MEMORY.md（置顶规则与长期记忆索引）",
    "```text",
    capBotMemory(input.memory),
    "```",
    ...topicIndexSection,
    ...(allSkills.length ? skillsLines : []),
    ...projectGuidesSection,
    ...peerLines,
    ...workbenchLines,
  ].join("\n");
}

/**
 * Optional lightweight callback script placed at `<botHome>/bin/orbis-bot` for worker-ask / worker-done.
 */
export function renderBotCliScript(botId = "default"): string {
  return [
    "#!/usr/bin/env node",
    "'use strict';",
    "const { readFileSync } = require('node:fs');",
    "const { resolve } = require('node:path');",
    `const BOT_ID = ${JSON.stringify(botId)};`,
    "const ALLOWED_ACTIONS = new Set(['worker-ask', 'worker-done']);",
    "(async () => {",
    "  const argv = process.argv.slice(2);",
    "  const action = argv[0] || '';",
    "  if (!ALLOWED_ACTIONS.has(action)) {",
    "    console.error('orbis-bot 仅用于子会话回调：worker-ask 或 worker-done');",
    "    process.exit(1);",
    "  }",
    "  const candidates = [",
    "    process.env.ORBIS_LOOPBACK_FILE,",
    "    resolve(__dirname, '../../../loopback.json'),",
    "    resolve(__dirname, '../../../../loopback.json'),",
    "  ].filter(Boolean);",
    "  let desc;",
    "  for (const p of candidates) {",
    "    try { desc = JSON.parse(readFileSync(p, 'utf8')); break; } catch {}",
    "  }",
    "  if (!desc) {",
    "    console.error('无法读取电脑端 Orbis Host 回环文件，请确认 Orbis Host 正在运行');",
    "    process.exit(1);",
    "  }",
    "  const httpOrigin = String(desc.url || '').replace(/^ws:/, 'http:').replace(/^wss:/, 'https:');",
    "  const flags = {};",
    "  const rest = [];",
    "  for (let i = 1; i < argv.length; i += 1) {",
    "    const a = argv[i];",
    "    if (a.startsWith('--')) {",
    "      const eq = a.indexOf('=');",
    "      if (eq > 2) { flags[a.slice(2, eq)] = a.slice(eq + 1); }",
    "      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { flags[a.slice(2)] = argv[++i]; }",
    "      else { flags[a.slice(2)] = 'true'; }",
    "    } else {",
    "      rest.push(a);",
    "    }",
    "  }",
    "  const res = await fetch(`${httpOrigin}/v1/bot/rpc`, {",
    "    method: 'POST',",
    "    headers: { 'content-type': 'application/json', authorization: `Bearer ${desc.token}` },",
    "    body: JSON.stringify({ botId: BOT_ID, action, flags, rest }),",
    "  });",
    "  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));",
    "  if (!res.ok || data.ok === false) {",
    "    console.error(data.error || `请求失败 (${res.status})`);",
    "    process.exit(1);",
    "  }",
    "  console.log(typeof data.text === 'string' ? data.text : JSON.stringify(data, null, 2));",
    "})().catch((err) => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1); });",
    "",
  ].join("\n");
}
