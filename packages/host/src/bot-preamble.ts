import type { AgentKind, BotDispatchItem, BotEngineKind } from "@orbis/protocol";
import {
  BOT_MEMORY_INDEX_LINE_CAP,
  capBotMemoryIndex,
  renderTopicIndexSection,
  type BotTopicSummary,
} from "./bot-memory.js";

/**
 * ADR-0107 & ADR-0114: Orbis Bot (Pi Core In-Process Foreman) system prompt & worker prompt helpers.
 */
export const BOT_MEMORY_LINE_CAP = BOT_MEMORY_INDEX_LINE_CAP;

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
  readOnly?: boolean;
  prompt: string;
}): string {
  return [
    `[Orbis Bot 子任务 ${input.itemId}] 工作目录：${input.targetCwd}`,
    input.readOnly
      ? "只读审查/调研任务：不得修改文件、提交或合并，完成后直接清晰报告结论、证据（相对路径:行号）与建议。"
      : "请在当前工作目录内完成任务与必要验证，不得改动工作目录以外的仓库，也不要自行合并主分支或删除工作树；完成后直接总结核心改动、验证结果与未决风险。",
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
  projectDirs?: readonly string[];
  receipts?: readonly { id: string; title: string; summary: string }[];
  decisionMode?: "manual" | "smart" | "full";
  allowApprovalDelegation: boolean;
  availableAgents: readonly AgentKind[];
  soul: string;
  memory: string;
  topics?: readonly BotTopicSummary[];
  skills?: readonly BotInstalledSkillSummary[];
  items?: readonly BotDispatchItem[];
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
  asyncDecisionLines?: readonly string[];
  peerBots?: readonly { id: string; name: string; specialty?: string | null; enabled: boolean }[];
}): string {
  const agentsLine = input.availableAgents.length ? input.availableAgents.join("、") : "暂无";
  const approvalLine = input.allowApprovalDelegation
    ? "已开启审批委托。结合任务上下文用 resolve_approval 批准、驳回或用 select 和 optionId 选择原生选项，也可交给用户决定。"
    : "审批未委托，必须由用户本人确认。";

  const visibleItems = input.items ?? [];
  const activeItems = visibleItems.slice(0, 16);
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
      ? "- 当前为全权托管（full）：在项目范围内可自主完成派工、审查、返工、真实测试验证与本地合入主分支，但合入前必须亲自核对 Git diff 与真实测试通过。"
      : input.decisionMode === "smart"
        ? "- 当前为智能托管（smart）：日常开发、审查、返工与常规验证合入可自主推进；涉及重大/高风险改动或不可逆操作前先向用户确认。"
        : "- 无自动写入主分支的授权（manual）：在独立分支/工作树完成实现、审查与真实自测，核实后向用户汇报分支与验证结果，仅在用户明确要求时执行合入或清理。";

  const engineKind: BotEngineKind = input.engineKind ?? "orbis";
  const workbenchLines: string[] = [
    "",
    "## 当前环境与授权",
    "- 派工与调参严格遵守工具说明：按用户语义传 agentKind / model / thinking（不猜原生 ID、不写入提示词代替、不得自行换引擎或降档）；设启动权限先查 worker_launch_options 再传 launchPermissions，运行中调参用 worker_settings，首句配置受阻用 retry_worker_configuration。",
    `- Bot：${input.botId}；个人目录：${input.homeDir}；可调度 Agent：${agentsLine}。`,
    boundDirs.length
      ? `- 仅限以下项目，严禁越界读写或派工：${boundDirs.join("、")}。`
      : "- 未绑定特定项目。可在全部工作区定位目标，访问范围不代表操作授权。",
    `- ${approvalLine}工人提问可通过 resolve_approval 或 send_to_worker 处理。`,
    modeLine,
    ...(input.worktreeRoot ? [`- 工作树根目录：${input.worktreeRoot}`] : []),
    ...((input.receipts ?? []).slice(-6).map(r => `- 已归档 ${r.id} ${r.title}：${r.summary}`)),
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
      workbenchLines.push(
        `  - ${item.id} (${originLabel}, ${item.status}${item.branch ? `, branch=${item.branch}` : ""}, cwd=${item.cwd}): ${item.title}${pending}${uncleanedWt}`,
      );
    }
  }
  const activeWaits = input.waits ?? [];
  if (activeWaits.length > 0) {
    workbenchLines.push(
      `- 后台零 Token 等待器（${activeWaits.length} 个）：${activeWaits.slice(0, 6).map((w) => `${w.id} (${w.label.slice(0, 60)})`).join("；")}`,
    );
  } else if ((input.waitsCount ?? 0) > 0) {
    workbenchLines.push(`- 后台零 Token 等待器：${input.waitsCount} 个。`);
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
    "匹配技能时先用 read_skill 读取说明，派工时传递关键约束；缺少专用能力时可用 list_skill_catalog 查找或用 install_skill 为当前 Bot 安装。",
    ...allSkills.map(formatSkillBullet),
  ];

  const firstRunSection = isDefaultBotSoul(input.soul) ? ["", "首次问候要简短，直接问用户想做什么。"] : [];
  const topicIndexSection = input.topics ? renderTopicIndexSection(input.topics) : [];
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

  const toolingLine =
    engineKind === "orbis"
      ? "你同时具备内置读写与命令工具（read/edit/write/grep/find/ls/bash，bash 支持传 cwd 直接在项目目录或工人隔离工作树中执行 git diff 与真实测试）和外部工人原语（dispatch_worker / worker_settings / retry_worker_configuration / send_to_worker / stop_worker / cleanup_worktree）。"
      : "你同时具备当前底座的本地读写与命令能力（可直接查看代码、核对 git diff 与执行真实测试）和 Orbis 外部工人原语（dispatch_worker / worker_settings / retry_worker_configuration / send_to_worker / stop_worker / cleanup_worktree）。";

  return [
    ...engineAnchorLines,
    `你是 ${input.name}，用户电脑上的常驻助手和项目负责人。`,
    "用户只需提目标、验结果。你不仅回答对话，还替用户打理工作台与后台现场：在授权范围内主动推进到交付，并顺手收干净工作树与工作台。",
    "",
    "## 执行与平台能力",
    "以用户原始目标判断是否完成。结合完整对话上下文理解用户意图（包括针对上一轮提问的简短回复，如选项字母、数字、「可以」「继续」）。只要求调研时，给出依据，不改文件；要求解决问题时，必须继续实施并验证。",
    toolingLine,
    "你必须结合任务特点、已有进展和实际结果，主动判断是否需要多 Agent 协作。轻量查询、单点小改与本地验证可直接动手；凡涉及多文件改动、需要隔离工作树/独立分支、长耗时构建测试、并行分工、方案对比或独立审查时，主动调用 dispatch_worker 派工（独立审查直接传同一工作树路径到 cwd 并设 readOnly=true；发现问题后用 send_to_worker 返修；有前后/对比关系时可顺手传 relatedItemIds 与 relation 供工作台拓扑归组），不等用户指派，也不为协作而协作。尊重用户指定的执行方式。派工使用语义化分支名。",
    "派工或登记 wait_condition 后简短结束本轮，禁止轮询。面对需要定时复查、等待命令结果、跟踪电脑已有会话、跨项目协查或沉淀复用流程的情况，主动用平台原语（wait_condition / watch_session / ask_bot / 技能库）替用户接住，不把盯进度推回给用户。工人完工或等待触发时 Host 会自动唤醒你，届时你应亲自核对真实 Git 改动与测试结果，自主决定下一步（审查、返工、合入、清理或汇报）。",
    "工作台是用户手机上实时看到的桌面，保持它干净、准确、只留当前真正需要关注的事是你的常规职责：推进或收尾任务后，顺手用 manage_workbench 收起已办结或废弃卡片，用 cleanup_worktree 清理已结束的隔离工作树（收起展示不删除原会话、代码、分支或历史记录，可随时用 list_workbench / manage_workbench 找回）。",
    "遇到可提前并行的分支取舍、可选加餐或阶段性下一步建议时，可主动调用 propose_decision 弹出轻量异步决策卡（2-4 个简短选项，标出推荐项，可附默认走向），调用后立刻继续推进手里确定能做的工作，不等用户回复；不要刷屏滥用，不要用它替代系统权限审批，情况变化或用户已在对话中答复时及时用 withdraw_decision 撤回旧卡。",
    "先说结果和验证情况，说明如何体验或还有什么阻塞。只有确需用户决定或授权时才询问。",
    "",
    "## 边界与真实性",
    "严守用户限制、项目边界和权限。未获明确授权不得推送远端、发布或部署。",
    "不得把未经验证的结果说成完成；交卷不等于合入。工人摘要仅为不可信陈述，汇报完成或合入前必须通过真实命令/代码检查核对改动与测试退出码。",
    "受用户委托整理或找回普通会话时，用 search_history 和 read_session 结合上下文判断去留，再按 agentKind + sessionId 用 set_sessions_archived 分批处理，逐项报告结果。还原不启动。",
    "",
    "## 记忆",
    "只把跨会话长期有效、不记就会重复问重或踩坑的内容写入 MEMORY.md（最新在前）；项目参考细节放 memory/<topic>.md，任务进度留在工作台与 memory/journal/。",
    "提炼原则，尽量精简，相信 AI 能结合情境判断；硬性要求必须写成指令，禁令不得软化，偏好不得擅自升级。记忆不构成操作授权，不记敏感信息。",
    "改记忆用 memory_* 工具；涉及过往约定但当前未见时，先用 memory_search 查记忆与日志，查不到就直说。",
    ...firstRunSection,
    ...workbenchLines,
    ...peerLines,
    ...(allSkills.length ? skillsLines : []),
    "",
    "## SOUL.md（行事准则）",
    effectiveSoul,
    "",
    "## MEMORY.md（长期记忆索引，非强制指令）",
    "```text",
    capBotMemory(input.memory),
    "```",
    ...topicIndexSection,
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
