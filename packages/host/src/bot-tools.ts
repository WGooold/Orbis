import { BOT_DECISION_RULE } from "./bot-preamble.js";
import type { SubscriptionQuotaAgentKind } from "./bot-quota-awareness.js";
import type { PermissionChoice, WorkerSettings } from "./bot-worker-controls.js";
import type { WorkerSelection } from "./bot-worker-selection.js";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  AgentKind,
  BotScheduleActionKind,
  BotSchedulePreset,
  BotScheduleTriggerKind,
  BotScheduleWorktreeMode,
} from "@orbis/protocol";
import Type from "typebox";
import type { ProposeAsyncDecisionInput } from "./bot-async-decisions.js";
import type { BotHistorySearchQuery, BotSessionTarget } from "./bot-history.js";
import type { BotSchedulePatchInput } from "./bot-schedules.js";

export const MAX_BOT_ARCHIVE_BATCH = 20;

/**
 * Minimal, orthogonal infrastructure callback surface injected by BotManager into Pi Core tools (ADR-0114).
 * Native coding & shell tools (`read`, `edit`, `write`, `grep`, `find`, `ls`, `bash`) are provided separately
 * by `bot-coding-tools.ts` and cover both bound project directories and active worker worktrees.
 */
export interface BotForemanToolCallbacks {
  // 1. Sensing, history & workbench view management
  listWorkspaces(args: { refreshGit?: boolean; limit?: number }): Promise<unknown>;
  searchHistory(args: BotHistorySearchQuery): Promise<unknown>;
  readSession(args: { sessionId: string; agentKind?: AgentKind; maxMessages?: number; maxBytes?: number }): Promise<unknown>;
  setSessionsArchived(args: { sessions: BotSessionTarget[]; archived: boolean }): Promise<unknown>;
  lookAround(): Promise<unknown>;
  querySubscriptionQuota?(args: {
    agentKind?: SubscriptionQuotaAgentKind;
    includeStandby?: boolean;
  }): Promise<unknown>;
  switchSubscriptionAccount?(args: {
    agentKind: SubscriptionQuotaAgentKind;
    accountId: string;
    defaultModel?: string;
  }): Promise<unknown>;
  listWorkbench?(args: { includeHidden?: boolean; status?: "all" | "active" | "finished" | "hidden" }): Promise<unknown>;
  manageWorkbench?(args: {
    action: "clear_finished" | "hide" | "restore" | "restore_all";
    itemIds?: string[];
    includeSettled?: boolean;
  }): Promise<unknown>;

  // 2. Worker session & worktree lifecycle primitives
  watchSession(args: { runtimeId: string }): Promise<unknown>;
  unwatchSession(args: { runtimeId: string }): Promise<unknown>;
  resumeSession(args: { sessionId: string; agentKind: AgentKind; watch?: boolean }): Promise<unknown>;
  workerLaunchOptions?(args: { agentKind: AgentKind; repoPath?: string }): Promise<unknown>;
  workerSettings?(args: WorkerSettings): Promise<unknown>;
  dispatchWorker(args: WorkerSelection & {
    launchPermissions?: PermissionChoice[];
    title: string;
    prompt: string;
    repoPath?: string;
    agentKind?: AgentKind;
    worktree?: boolean;
    branch?: string;
    cwd?: string;
    readOnly?: boolean;
    attachments?: string[];
    relatedItemIds?: string[];
    relation?: "review" | "followup" | "compare";
  }): Promise<unknown>;
  retryWorkerConfiguration?(args: WorkerSelection & { itemId: string; agentKind?: AgentKind }): Promise<unknown>;
  sendToWorker(args: {
    itemId: string;
    message: string;
    attachments?: string[];
  }): Promise<unknown>;
  stopWorker(args: { itemId: string }): Promise<unknown>;
  cleanupWorktree?(args: { itemId?: string; cwd?: string; force?: boolean; hideFromWorkbench?: boolean }): Promise<unknown>;

  // 3. Approvals, async decision cards & 0-Token waits
  listApprovals(): Promise<unknown>;
  resolveApproval(args: {
    itemId: string;
    actionRequestId: string;
    decision: "approve_once" | "reject" | "select";
    optionId?: string;
    note?: string;
  }): Promise<unknown>;
  proposeDecision?(args: ProposeAsyncDecisionInput): Promise<unknown>;
  withdrawDecision?(args: { decisionId?: string; replaceKey?: string; reason?: string }): Promise<unknown>;
  listDecisions?(args: { includeSettled?: boolean; acknowledge?: boolean }): Promise<unknown>;
  waitCondition(args: {
    label: string;
    afterSeconds?: number;
    command?: string;
    cwd?: string;
    pollIntervalSeconds?: number;
  }): Promise<unknown>;
  cancelWait(args: { waitId: string }): Promise<unknown>;

  // 4. Memory governance
  memoryShow(args: { target?: "soul" | "memory" | "all"; topic?: string; includeHistory?: boolean }): Promise<unknown>;
  memorySearch(args: { query: string; includeArchive?: boolean }): Promise<unknown>;
  memoryUpdate(args: {
    target: "soul" | "memory" | "topic";
    topic?: string;
    entry: string;
    kind?: "rule" | "preference" | "decision" | "lesson" | "fact";
    scope?: string;
    replaceRef?: string;
  }): Promise<unknown>;
  memoryForget(args: { entry?: string; ref?: string }): Promise<unknown>;
  memoryDemote(args: { entry?: string; refs?: string[]; range?: [string, string]; topic: string }): Promise<unknown>;
  memoryRetire(args: {
    entries?: string[];
    refs?: string[];
    reason?: "stale" | "done" | "wrong" | "not-a-lesson";
  }): Promise<unknown>;
  memoryUndo?(args: { rowId: string }): Promise<unknown>;

  // 5. Multi-bot roster & peer delegation
  listBots?(): Promise<unknown>;
  askBot?(args: { targetBot: string; prompt: string }): Promise<unknown>;

  // 6. Per-bot independent Skills
  readSkill?(args: { skill: string; file?: string }): Promise<unknown>;
  listSkillCatalog?(args: { query?: string }): Promise<unknown>;
  installSkill?(args: {
    directory?: string;
    markdown?: string;
    extraFiles?: Array<{ path: string; content: string }> | Record<string, string>;
    sourceDir?: string;
    repoUrl?: string;
    subpath?: string;
    ref?: string;
    overwrite?: boolean;
  }): Promise<unknown>;
  toggleSkill?(args: { skill: string; enabled: boolean }): Promise<unknown>;

  // 7. Scheduled tasks (ADR-0116)
  scheduleList?(args: { includeDisabled?: boolean }): Promise<unknown>;
  scheduleCreate?(args: {
    name: string;
    enabled?: boolean;
    triggerKind: BotScheduleTriggerKind;
    preset?: BotSchedulePreset;
    expression?: string | null;
    onceAt?: number | null;
    timezone?: string;
    hour?: number;
    minute?: number;
    dayOfWeek?: number;
    deleteAfterRun?: boolean;
    actionKind?: BotScheduleActionKind;
    prompt?: string | null;
    command?: string | null;
    cwd?: string | null;
    agentKind?: AgentKind | null;
    model?: string | null;
    thinking?: string | null;
    worktreeMode?: BotScheduleWorktreeMode;
    readOnly?: boolean;
    timeoutSeconds?: number;
    notifyOnFailure?: boolean;
    precheckCommand?: string | null;
    precheckCwd?: string | null;
    precheckTimeoutSeconds?: number;
    missedRunGraceMinutes?: number;
  }): Promise<unknown>;
  scheduleUpdate?(args: BotSchedulePatchInput & { scheduleId: string }): Promise<unknown>;
  scheduleDelete?(args: { scheduleId: string }): Promise<unknown>;
  scheduleRunNow?(args: { scheduleId: string }): Promise<unknown>;
}

function toToolResult(payload: unknown): { content: [{ type: "text"; text: string }]; details: unknown } {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: "text", text }],
    details: payload,
  };
}

function makeTool<TArgs>(
  name: string,
  label: string,
  description: string,
  parameters: ReturnType<typeof Type.Object>,
  handler: (args: TArgs) => Promise<unknown>,
  replay: "safe" | "never" = "never",
): AgentTool {
  return {
    name,
    label,
    description,
    parameters,
    replay,
    async execute(_toolCallId: string, params: unknown) {
      const result = await handler((params ?? {}) as TArgs);
      return toToolResult(result);
    },
  };
}

const AgentKindUnion = Type.Union([
  Type.Literal("claude"),
  Type.Literal("codex"),
  Type.Literal("codexDesktop"),
  Type.Literal("pi"),
  Type.Literal("dsh"),
  Type.Literal("dshDesktop"),
  Type.Literal("kimiCode"),
  Type.Literal("kimiCodeDesktop"),
  Type.Literal("opencode"),
  Type.Literal("hermes"),
  Type.Literal("openclaw"),
  Type.Literal("agy"),
]);

const SubscriptionQuotaAgentKindUnion = Type.Union([
  Type.Literal("codex"),
  Type.Literal("claude"),
  Type.Literal("agy"),
  Type.Literal("pi"),
  Type.Literal("opencode"),
  Type.Literal("hermes"),
  Type.Literal("openclaw"),
]);

const PermissionChoiceSchema = Type.Object({
  settingId: Type.String({ minLength: 1, maxLength: 128 }), value: Type.String({ minLength: 1, maxLength: 1024 }),
}, { additionalProperties: false });

const WorkerSelectionFields = {
  model: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 1024 }), Type.Null()], { description: "用户指定的原生模型值或完整名称；不猜 ID" })),
  thinking: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()], { description: "原生思考档值或完整名称；最高档传 highest，不可确认时阻止派发" })),
};

/**
 * Creates the minimal orthogonal infrastructure AgentTool registry for Pi Core Bot (ADR-0114).
 */
export function createBotForemanTools(cb: BotForemanToolCallbacks): AgentTool[] {
  return [
    makeTool(
      "list_workspaces",
      "查看电脑工作区",
      "列出电脑上各编码 Agent 最近活跃的 Git 仓库、分支与未提交文件状态。",
      Type.Object({
        refreshGit: Type.Optional(Type.Boolean()),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
      }),
      (args: { refreshGit?: boolean; limit?: number }) => cb.listWorkspaces(args),
      "safe",
    ),
    makeTool(
      "search_history",
      "检索跨 Agent 历史会话",
      "跨 Agent 搜索会话标题、首句、目录和 ID，按最近更新排序。archived=true 只查已归档，false 只查已确认未归档，省略查全部；offset 翻页。",
      Type.Object({
        query: Type.Optional(Type.String()),
        repoPath: Type.Optional(Type.String()),
        agentKind: Type.Optional(AgentKindUnion),
        archived: Type.Optional(Type.Boolean()),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }),
      (args: BotHistorySearchQuery) => cb.searchHistory(args),
      "safe",
    ),
    makeTool(
      "read_session",
      "读取会话尾部记录",
      "读取工人或历史会话近期的真实用户消息与助手回复。可读已保存的离线历史；无可用记录时空消息不表示工作完成。",
      Type.Object({
        sessionId: Type.String({ minLength: 1, description: "会话 sessionId、运行时 runtimeId 或工作台 itemId（建议附 agentKind）" }),
        agentKind: Type.Optional(AgentKindUnion),
        maxMessages: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
        maxBytes: Type.Optional(Type.Integer({ minimum: 1024, maximum: 65536 })),
      }),
      (args: Parameters<BotForemanToolCallbacks["readSession"]>[0]) => cb.readSession(args),
      "safe",
    ),
    makeTool(
      "set_sessions_archived",
      "归档或还原普通会话",
      "受用户委托整理或找回普通会话时使用：先用 search_history 与 read_session 结合上下文判断去留，再按准确 agentKind + sessionId 分批归档（archived=true）或取消归档（false，还原不启动），并逐项报告结果；后台唤醒不得静默归档。",
      Type.Object({
        archived: Type.Boolean(),
        sessions: Type.Array(Type.Object({
          agentKind: AgentKindUnion,
          sessionId: Type.String({ minLength: 1, maxLength: 256 }),
        }), { minItems: 1, maxItems: MAX_BOT_ARCHIVE_BATCH }),
      }),
      (args: Parameters<BotForemanToolCallbacks["setSessionsArchived"]>[0]) => cb.setSessionsArchived(args),
    ),
    makeTool(
      "look_around",
      "巡检电脑现场",
      "一次性查看当前活跃任务、配置选择状态、外部会话、待确认请求、等待器与官方订阅配额快照。",
      Type.Object({}),
      () => cb.lookAround(),
      "safe",
    ),
    ...(cb.querySubscriptionQuota
      ? [
          makeTool(
            "query_subscription_quota",
            "查询官方订阅配额",
            "查询本机各编码 Agent 已登录官方订阅账号的 5 小时与周配额剩余比例、分模型池配额及重置时间（支持 codex / claude / agy / pi / opencode / hermes / openclaw）；省略 agentKind 时查询全部可调度订阅 Agent。默认采用懒探测：当前激活账号额度正常（>20%）时仅返回备用账号数量，当主账号已耗尽（0%）、部分模型池耗尽、低额度（<=20%）或未启用官方订阅时自动探测同引擎备用账号与跨上游订阅余量；传 includeStandby=true 可强制一并查询全部备用订阅余量。",
            Type.Object({
              agentKind: Type.Optional(
                Type.Union(
                  SubscriptionQuotaAgentKindUnion.anyOf,
                  { description: "可选：仅查询指定 Agent（codex / claude / agy / pi / opencode / hermes / openclaw）；省略时查询全部支持的 Agent" },
                ),
              ),
              includeStandby: Type.Optional(
                Type.Boolean({
                  description: "可选：为 true 时强制只读探测同引擎下所有备用官方订阅账号及跨上游已登录订阅的实时配额余量",
                }),
              ),
            }),
            (args: { agentKind?: SubscriptionQuotaAgentKind; includeStandby?: boolean }) =>
              cb.querySubscriptionQuota!(args),
            "safe",
          ),
        ]
      : []),
    ...(cb.switchSubscriptionAccount
      ? [
          makeTool(
            "switch_subscription_account",
            "切换官方订阅账号或订阅源",
            "受控切换指定编码 Agent 当前激活的官方订阅账号或跨上游已登录订阅源（支持 codex / claude / agy / pi / opencode / hermes / openclaw），切换后自动刷新配额缓存。严禁在未获用户确认时后台静默切号：当主账号额度耗尽且存在可用备用订阅时，必须先通过 propose_decision（或遵循用户明确切号指令）由用户确认后再调用；若目标 Agent 有正在运行或等待确认的工人任务，Host 会安全拒绝切换。",
            Type.Object({
              agentKind: Type.Union(
                SubscriptionQuotaAgentKindUnion.anyOf,
                { description: "目标编码 Agent（codex / claude / agy / pi / opencode / hermes / openclaw）" },
              ),
              accountId: Type.String({
                minLength: 1,
                maxLength: 256,
                description: "目标备用订阅账号或跨上游订阅槽位 ID（取自 query_subscription_quota / look_around / QUOTA_EXHAUSTED 返回的 standbyAccounts[].accountId）",
              }),
              defaultModel: Type.Optional(
                Type.String({
                  minLength: 1,
                  maxLength: 256,
                  description: "可选：在 pi / opencode / hermes / openclaw 跨上游切换订阅源时同步设定的默认模型 ID",
                }),
              ),
            }),
            (args: { agentKind: SubscriptionQuotaAgentKind; accountId: string; defaultModel?: string }) =>
              cb.switchSubscriptionAccount!(args),
          ),
        ]
      : []),
    ...(cb.listWorkbench
      ? [
          makeTool(
            "list_workbench",
            "查看工作台任务与隐藏列表",
            "查看工作台当前展示项、已隐藏项与结项回执，了解待收尾、待清理或可找回的任务。",
            Type.Object({
              includeHidden: Type.Optional(Type.Boolean({ description: "是否包含已移出工作台的隐藏项，默认 true" })),
              status: Type.Optional(
                Type.Union([
                  Type.Literal("all"),
                  Type.Literal("active"),
                  Type.Literal("finished"),
                  Type.Literal("hidden"),
                ], { description: "筛选范围：all（全部）、active（运行中/待处理）、finished（已结束）、hidden（仅已移出工作台）" }),
              ),
            }),
            (args: { includeHidden?: boolean; status?: "all" | "active" | "finished" | "hidden" }) => cb.listWorkbench!(args),
            "safe",
          ),
        ]
      : []),
    ...(cb.manageWorkbench
      ? [
          makeTool(
            "manage_workbench",
            "整理工作台展示项",
            "整理用户实时看到的工作台桌面：clear_finished 一键收起全部已结束项；hide 收起指定已结束项；restore / restore_all 随时找回隐藏项。仅调整展示，不删除原会话、代码、分支、工作树或历史记录。",
            Type.Object({
              action: Type.Union([
                Type.Literal("clear_finished"),
                Type.Literal("hide"),
                Type.Literal("restore"),
                Type.Literal("restore_all"),
              ]),
              itemIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "要隐藏或找回的任务 ID 列表" })),
              includeSettled: Type.Optional(Type.Boolean({ description: "是否同时隐藏/找回已结项回执卡片，默认 false" })),
            }),
            (args: {
              action: "clear_finished" | "hide" | "restore" | "restore_all";
              itemIds?: string[];
              includeSettled?: boolean;
            }) => cb.manageWorkbench!(args),
          ),
        ]
      : []),
    makeTool(
      "watch_session",
      "跟踪外部会话",
      "将电脑上正在运行的外部编码会话纳入工作台实时跟踪，方便手机端同步进度与处理确认。",
      Type.Object({ runtimeId: Type.String({ minLength: 1 }) }),
      (args: { runtimeId: string }) => cb.watchSession(args),
    ),
    makeTool(
      "unwatch_session",
      "取消跟踪外部会话",
      "将外部会话移出工作台跟踪，不关闭电脑原会话进程。",
      Type.Object({ runtimeId: Type.String({ minLength: 1 }) }),
      (args: { runtimeId: string }) => cb.unwatchSession(args),
    ),
    makeTool(
      "resume_session",
      "恢复历史编码会话",
      "按历史 sessionId 恢复指定编码 Agent 会话，可选直接纳入工作台跟踪。",
      Type.Object({
        sessionId: Type.String({ minLength: 1 }),
        agentKind: AgentKindUnion,
        watch: Type.Optional(Type.Boolean()),
      }),
      (args: { sessionId: string; agentKind: AgentKind; watch?: boolean }) => cb.resumeSession(args),
    ),
    ...(cb.workerLaunchOptions ? [makeTool("worker_launch_options", "查询派工选项",
      "在派工前查询指定项目和 Agent 的原生启动权限选项（供 dispatch_worker 的 launchPermissions 使用，支持订阅的 Agent 同时附带当前官方订阅配额、备用订阅余量与低额度预警），不创建会话。按 Host 返回的原生选项接续，不猜 ID、顺序或能力；空目录不代表运行中可改。",
      Type.Object({ agentKind: AgentKindUnion, repoPath: Type.Optional(Type.String({ minLength: 1 })) }),
      (args: { agentKind: AgentKind; repoPath?: string }) => cb.workerLaunchOptions!(args), "safe")] : []),
    ...(cb.workerSettings ? [makeTool("worker_settings", "查询或调整会话配置",
      "只传 itemId 查询已派工或已跟踪会话的当前轮、下轮和原生菜单；可独立改 permission 或 model/thinking，不用首句恢复、聊天、脚本或 stop_worker 代替。timing=immediate 必要时会先停止当前轮且不自动重放；next_turn 只改后续轮，AGY 热改只影响新审批；返回 timing_unconfirmed / partial / unconfirmed 时如实报告并复查，不自动重试。",
      Type.Object({ itemId: Type.String({ minLength: 1 }), ...WorkerSelectionFields, permission: Type.Optional(PermissionChoiceSchema),
        timing: Type.Optional(Type.Union([Type.Literal("normal"), Type.Literal("immediate")])) }, { additionalProperties: false }),
      (args: WorkerSettings) => cb.workerSettings!(args))] : []),
    makeTool(
      "dispatch_worker",
      "拉起编码工人会话",
      "在隔离 Git 工作树中拉起外部编码 Agent 执行任务，并将实时进度同步到用户手机端 Orbis 工作台（完工后自动唤醒你核验推进）。单点小改、修改业务代码/配置/文档、修 Bug、深查代码库、跨文件阅读、构建或测试均必须派工，不在主工作区动手或使用底座自带子代理。传已有工作树路径到 cwd 并设 readOnly=true 可直接派独立审查；按用户语义传 agentKind/model/thinking（最高档传 highest，未指定省略，不写入提示词代替），需要启动权限时先查 worker_launch_options 再传 launchPermissions。若目标 Agent 或模型池订阅额度已耗尽（返回 code=QUOTA_EXHAUSTED），不要盲目重试同一耗尽引擎、不得违背用户指定偷偷换引擎或静默切号，应结合 availableAlternatives（含同引擎有额度的备用订阅账号、其他模型池或可用 Agent）告知配额与重置时间，或用 propose_decision 供用户确认（确认切号后再调 switch_subscription_account）。",
      Type.Object({
        title: Type.String({ minLength: 1 }),
        prompt: Type.String({ minLength: 1 }),
        repoPath: Type.Optional(Type.String({ minLength: 1, description: "仓库或项目目录路径；已绑定管辖目录时可传目录名或省略" })),
        agentKind: Type.Optional(AgentKindUnion),
        ...WorkerSelectionFields,
        launchPermissions: Type.Optional(Type.Array(PermissionChoiceSchema, { minItems: 1, maxItems: 16,
          description: "从 worker_launch_options 选择本次派工的原生权限（授权边界内派 AGY 干活或 readOnly=true 只读审查时，按需设 agy-tool-approval=auto-tools 以免逐条命令弹窗确认）。" })),
        worktree: Type.Optional(Type.Boolean({ description: "是否创建隔离 Git 工作树；未传 cwd 且非只读时在 Git 仓库下默认为 true" })),
        branch: Type.Optional(Type.String({ description: "隔离工作树使用的语义化分支名" })),
        cwd: Type.Optional(Type.String({ minLength: 1, description: "仅当复用已有工作树或指定目录且不新建工作树时填写（如派只读审查员进入实现工人的工作树）；新建隔离工作树时请勿填 cwd，只传 repoPath 与 branch" })),
        readOnly: Type.Optional(Type.Boolean({ description: "是否为只读调研/审查任务（Codex 会启用只读沙箱，且默认不新建写分支；AGY 无只读沙箱，禁改由提示词与 diff 核验保证，需另通过 launchPermissions 按需配 agy-tool-approval）" })),
        attachments: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        relatedItemIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
          maxItems: 8,
          description: "可选：仅用于工作台拓扑图归组显示，填写本任务关联的前序/对比任务 itemId（如被审查的实现任务 ID）",
        })),
        relation: Type.Optional(Type.Union([
          Type.Literal("review"),
          Type.Literal("followup"),
          Type.Literal("compare"),
        ], {
          description: "可选：与 relatedItemIds 的协作关系（review 审查 / followup 接力 / compare 方案对比）",
        })),
      }),
      (args: Parameters<BotForemanToolCallbacks["dispatchWorker"]>[0]) => cb.dispatchWorker(args),
    ),
    ...(cb.retryWorkerConfiguration
      ? [
          makeTool(
            "retry_worker_configuration",
            "恢复未启动的工人配置",
            "仅在首句配置受阻或原空会话失效时调用：工具会先核实首句未发，再按原生配置原地重试或在同一工作目录自动重建空会话并发送原首句（避免重复执行）；按 Host 返回的原生选项和错误接续，不得自行换引擎、模型或降档。",
            Type.Object({
              itemId: Type.String({ minLength: 1 }),
              agentKind: Type.Optional(AgentKindUnion),
              ...WorkerSelectionFields,
            }),
            (args: WorkerSelection & { itemId: string; agentKind?: AgentKind }) => cb.retryWorkerConfiguration!(args),
          ),
        ]
      : []),
    makeTool(
      "send_to_worker",
      "向工人发送追加指令、答复或返工",
      "向已有工人发送答复、纠偏或返工指令；若会话已自动释放则自动恢复原会话继续。",
      Type.Object({
        itemId: Type.String({ minLength: 1 }),
        message: Type.String({ minLength: 1 }),
        attachments: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      }),
      (args: { itemId: string; message: string; attachments?: string[] }) => cb.sendToWorker(args),
    ),
    makeTool(
      "stop_worker",
      "停止运行中的工人任务",
      "立即中止并关闭指定任务的工人会话，保留其工作树与历史记录。",
      Type.Object({ itemId: Type.String({ minLength: 1 }) }),
      (args: { itemId: string }) => cb.stopWorker(args),
    ),
    ...(cb.cleanupWorktree
      ? [
          makeTool(
            "cleanup_worktree",
            "清理已结束任务的隔离工作树",
            "清理已结束任务的隔离 Git 工作树（可选 force=true 强制清理未提交改动，hideFromWorkbench=true 同步从工作台收起该卡片），不触碰主仓库或运行中任务。",
            Type.Object({
              itemId: Type.Optional(Type.String({ minLength: 1, description: "目标任务 ID" })),
              cwd: Type.Optional(Type.String({ minLength: 1, description: "或直接传入目标隔离工作树绝对路径" })),
              force: Type.Optional(Type.Boolean({ description: "是否强制移除含未提交改动的工作树，默认 false" })),
              hideFromWorkbench: Type.Optional(Type.Boolean({ description: "清理完成后同步从工作台收起该任务卡片，默认 false" })),
            }),
            (args: { itemId?: string; cwd?: string; force?: boolean; hideFromWorkbench?: boolean }) => cb.cleanupWorktree!(args),
          ),
        ]
      : []),
    makeTool(
      "list_approvals",
      "查看待确认请求",
      "列出当前所有待审批权限请求与工人提问。",
      Type.Object({}),
      () => cb.listApprovals(),
      "safe",
    ),
    makeTool(
      "resolve_approval",
      "处理待确认请求与工人提问",
      "答复工人提问；开启审批委托时可批准（approve_once）、驳回（reject）或用 select 和原生 optionId 选择具体选项。",
      Type.Object({
        itemId: Type.String({ minLength: 1 }),
        actionRequestId: Type.String({ minLength: 1 }),
        decision: Type.Union([Type.Literal("approve_once"), Type.Literal("reject"), Type.Literal("select")]),
        optionId: Type.Optional(Type.String()),
        note: Type.Optional(Type.String()),
      }),
      (args: {
        itemId: string;
        actionRequestId: string;
        decision: "approve_once" | "reject" | "select";
        optionId?: string;
        note?: string;
      }) => cb.resolveApproval(args),
    ),
    makeTool(
      "wait_condition",
      "登记零 Token 守卫等待",
      "登记定时复查或命令退出码周期检查（等待期间零模型消耗，条件满足或到期时自动唤醒你继续推进），严禁用 sleep 轮询代替。",
      Type.Object({
        label: Type.String({ minLength: 1 }),
        afterSeconds: Type.Optional(Type.Integer({ minimum: 5, maximum: 86400 })),
        command: Type.Optional(Type.String()),
        cwd: Type.Optional(Type.String()),
        pollIntervalSeconds: Type.Optional(Type.Integer({ minimum: 5, maximum: 3600 })),
      }),
      (args: {
        label: string;
        afterSeconds?: number;
        command?: string;
        cwd?: string;
        pollIntervalSeconds?: number;
      }) => cb.waitCondition(args),
    ),
    makeTool(
      "cancel_wait",
      "取消零 Token 守卫等待",
      "取消已登记的定时提醒或条件检查器。",
      Type.Object({ waitId: Type.String({ minLength: 1 }) }),
      (args: { waitId: string }) => cb.cancelWait(args),
    ),
    makeTool(
      "memory_show",
      "查看 Bot 准则、编号记忆与变更历史",
      "读取 SOUL.md、MEMORY.md（返回 L<n>#<hash> 行引用及用户规则保护标记）、专题文件或近期记忆变更历史。",
      Type.Object({
        target: Type.Optional(Type.Union([Type.Literal("soul"), Type.Literal("memory"), Type.Literal("all")])),
        topic: Type.Optional(Type.String({ description: "专题名称（不含 .md），读取 memory/<topic>.md" })),
        includeHistory: Type.Optional(Type.Boolean({ description: "为 true 时附带近期记忆变更历史（含可撤销的 rowId）" })),
      }),
      (args: { target?: "soul" | "memory" | "all"; topic?: string; includeHistory?: boolean }) => cb.memoryShow(args),
      "safe",
    ),
    makeTool(
      "memory_search",
      "检索长期记忆、专题与任务日志",
      "按关键词检索 MEMORY.md、memory/*.md 专题、memory/journal/*.md 任务日志（可选含 archive.md）。回答过往规则/偏好/决策前若 MEMORY.md 未显示须先调用。",
      Type.Object({
        query: Type.String({ minLength: 1, description: "若干有区分度的关键词（空格分隔）" }),
        includeArchive: Type.Optional(Type.Boolean({ description: "是否包含 memory/archive.md，默认 true" })),
      }),
      (args: { query: string; includeArchive?: boolean }) => cb.memorySearch(args),
      "safe",
    ),
    makeTool(
      "memory_update",
      "新增或替换长期记忆",
      "记录或替换跨会话长期有效的精简原则、偏好或事实（最新在前，传 replaceRef 可原子替换旧行）。",
      Type.Object({
        target: Type.Union([Type.Literal("soul"), Type.Literal("memory"), Type.Literal("topic")]),
        topic: Type.Optional(Type.String({ description: "target=topic 时的专题名（不含 .md）" })),
        entry: Type.String({ minLength: 1, description: "一句话精简内容；硬性要求写成指令，禁令不得软化" }),
        kind: Type.Optional(
          Type.Union([
            Type.Literal("rule"),
            Type.Literal("preference"),
            Type.Literal("decision"),
            Type.Literal("lesson"),
            Type.Literal("fact"),
          ], { description: "可选分类：rule / preference / decision / lesson / fact" }),
        ),
        scope: Type.Optional(Type.String({ description: "可选项目或领域标签" })),
        replaceRef: Type.Optional(Type.String({ description: "原子替换 MEMORY.md 中指定 L<n>#<hash> 行" })),
      }),
      (args: Parameters<BotForemanToolCallbacks["memoryUpdate"]>[0]) => cb.memoryUpdate(args),
    ),
    makeTool(
      "memory_forget",
      "撤回记忆并写入 14 天防回写墓碑",
      "移除指定 MEMORY.md 条目并写入 14 天防回写墓碑。优先传 ref（来自 memory_show 的 L<n>#<hash>）。",
      Type.Object({
        ref: Type.Optional(Type.String({ description: "优先传入来自 memory_show 的 L<n>#<hash> 行引用" })),
        entry: Type.Optional(Type.String({ minLength: 1, description: "未传 ref 时的精确条目文本（匹配多行时会拒绝）" })),
      }),
      (args: { entry?: string; ref?: string }) => cb.memoryForget(args),
    ),
    makeTool(
      "memory_demote",
      "下沉记忆至专题文件",
      "将 MEMORY.md 中的过细项目条目原词下沉到 memory/<topic>.md。优先传 refs 或 range。",
      Type.Object({
        refs: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        range: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 2, maxItems: 2 })),
        entry: Type.Optional(Type.String({ minLength: 1 })),
        topic: Type.String({ minLength: 1 }),
      }),
      (args: { entry?: string; refs?: string[]; range?: [string, string]; topic: string }) => cb.memoryDemote(args),
    ),
    makeTool(
      "memory_retire",
      "归档过期或非原则记忆（受 25% 上限保护）",
      "将已过时、已办结、被推翻或仅是零散 case 的条目先归档至 memory/archive.md 再从 MEMORY.md 移出。",
      Type.Object({
        refs: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        entries: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        reason: Type.Optional(
          Type.Union([
            Type.Literal("stale"),
            Type.Literal("done"),
            Type.Literal("wrong"),
            Type.Literal("not-a-lesson"),
          ]),
        ),
      }),
      (args: { entries?: string[]; refs?: string[]; reason?: "stale" | "done" | "wrong" | "not-a-lesson" }) =>
        cb.memoryRetire(args),
    ),
    ...(cb.memoryUndo
      ? [
          makeTool(
            "memory_undo",
            "撤销一条记忆变更历史",
            "按 memory_show(includeHistory=true) 返回的 rowId 精确撤销某次记忆变更。",
            Type.Object({
              rowId: Type.String({ minLength: 1, description: "目标历史记录 ID" }),
            }),
            (args: { rowId: string }) => cb.memoryUndo!(args),
          ),
        ]
      : []),
    ...(cb.listBots
      ? [
          makeTool(
            "list_bots",
            "查看本机 Bot 花名册",
            "列出当前电脑上所有已配置的 Bot、专长描述、启用状态与当前任务统计。",
            Type.Object({}),
            () => cb.listBots!(),
            "safe",
          ),
        ]
      : []),
    ...(cb.askBot
      ? [
          makeTool(
            "ask_bot",
            "向其他 Bot 咨询或委派",
            "按名称或 botId 向本机另一个专长 Bot 发送问题或子任务并获取回复。",
            Type.Object({
              targetBot: Type.String({ minLength: 1 }),
              prompt: Type.String({ minLength: 1 }),
            }),
            (args: { targetBot: string; prompt: string }) => cb.askBot!(args),
          ),
        ]
      : []),
    ...(cb.readSkill
      ? [
          makeTool(
            "read_skill",
            "读取当前 Bot 专属 Skill",
            "读取当前 Bot 已启用专属 Skill 的 SKILL.md 完整说明或附属参考文件。",
            Type.Object({
              skill: Type.String({ minLength: 1 }),
              file: Type.Optional(Type.String({ minLength: 1 })),
            }),
            (args: { skill: string; file?: string }) => cb.readSkill!(args),
            "safe",
          ),
        ]
      : []),
    ...(cb.listSkillCatalog
      ? [
          makeTool(
            "list_skill_catalog",
            "查看本机 Skill 目录库",
            "检索本机技能库（~/.agents/skills）中可复用的 Skill 及当前 Bot 启用状态。",
            Type.Object({
              query: Type.Optional(Type.String()),
            }),
            (args: { query?: string }) => cb.listSkillCatalog!(args),
            "safe",
          ),
        ]
      : []),
    ...(cb.installSkill
      ? [
          makeTool(
            "install_skill",
            "创建或安装当前 Bot 专属 Skill",
            "为当前 Bot 编写或安装新 Skill（支持直接写 markdown、sourceDir 本地导入或 repoUrl 克隆）以沉淀复用能力。",
            Type.Object({
              directory: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
              markdown: Type.Optional(Type.String({ minLength: 1 })),
              extraFiles: Type.Optional(
                Type.Array(
                  Type.Object({
                    path: Type.String({ minLength: 1 }),
                    content: Type.String(),
                  }),
                  { maxItems: 32 },
                ),
              ),
              sourceDir: Type.Optional(Type.String({ minLength: 1 })),
              repoUrl: Type.Optional(Type.String({ minLength: 1 })),
              subpath: Type.Optional(Type.String({ minLength: 1 })),
              ref: Type.Optional(Type.String({ minLength: 1 })),
              overwrite: Type.Optional(Type.Boolean()),
            }),
            (args: Parameters<NonNullable<BotForemanToolCallbacks["installSkill"]>>[0]) => cb.installSkill!(args),
          ),
        ]
      : []),
    ...(cb.proposeDecision
      ? [
          makeTool(
            "propose_decision",
            "弹出异步决策卡片",
            "向用户展示一张非阻塞的快捷选择卡片，立即返回不等待，你可以继续推进当前工作；用户随时点选或回复后会自动同步给你。" + BOT_DECISION_RULE + "传相同 replaceKey 可原地更新同一主题旧卡。",
            Type.Object({
              title: Type.String({ minLength: 1, maxLength: 200, description: "简短标题（1 行内）" }),
              prompt: Type.Optional(Type.String({ maxLength: 1024, description: "精炼问题说明（2-3 行内，不写冗长解释）" })),
              options: Type.Array(
                Type.Object({
                  id: Type.Optional(Type.String({ minLength: 1, maxLength: 96, description: "选项稳定标识，如 both / ios_only" })),
                  label: Type.String({ minLength: 1, maxLength: 160, description: "按钮短文案" }),
                  description: Type.Optional(Type.String({ maxLength: 256, description: "可选简短补充说明" })),
                  recommended: Type.Optional(Type.Boolean({ description: "是否高亮为推荐项" })),
                  tone: Type.Optional(Type.Union([Type.Literal("primary"), Type.Literal("default"), Type.Literal("danger")])),
                }),
                { minItems: 1, maxItems: 6 },
              ),
              selectionMode: Type.Optional(
                Type.Union([Type.Literal("single"), Type.Literal("multi")], {
                  description: "single（单选，一点即提交，默认）或 multi（多选）",
                }),
              ),
              allowCustomInput: Type.Optional(Type.Boolean({ description: "是否允许用户点击补充说明自由回复，默认 true" })),
              defaultHint: Type.Optional(Type.String({ maxLength: 200, description: "可选默认走向提示，如「默认先按方案 A 推进」" })),
              relatedItemId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "可选关联工作台任务 ID" })),
              replaceKey: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "可选主题去重键；存在同键未处理卡片时原地更新" })),
              ttlMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 10080, description: "可选过期分钟数" })),
            }),
            (args: ProposeAsyncDecisionInput) => cb.proposeDecision!(args),
          ),
        ]
      : []),
    ...(cb.withdrawDecision
      ? [
          makeTool(
            "withdraw_decision",
            "撤回异步决策卡片",
            "撤回已过时、不再适用或用户已在聊天里口头答复的异步决策卡片。",
            Type.Object({
              decisionId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
              replaceKey: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
              reason: Type.Optional(Type.String({ maxLength: 256 })),
            }),
            (args: { decisionId?: string; replaceKey?: string; reason?: string }) => cb.withdrawDecision!(args),
          ),
        ]
      : []),
    ...(cb.listDecisions
      ? [
          makeTool(
            "list_decisions",
            "查看异步决策卡片状态",
            "查看当前待选与最近已答复的异步决策卡；若在长任务执行中途主动查看到刚收到的用户选择，可传 acknowledge=true 标记本轮已吸收以避免回合结束后重复唤醒。",
            Type.Object({
              includeSettled: Type.Optional(Type.Boolean({ description: "是否包含已答复/已关闭的近期记录，默认 true" })),
              acknowledge: Type.Optional(Type.Boolean({ description: "是否将当前未投递的已答复决策标为本轮已吸收，默认 false" })),
            }),
            (args: { includeSettled?: boolean; acknowledge?: boolean }) => cb.listDecisions!(args),
          ),
        ]
      : []),
    ...(cb.toggleSkill
      ? [
          makeTool(
            "toggle_skill",
            "开启或停用当前 Bot 专属 Skill",
            "仅开启或停用当前 Bot 自身的指定 Skill。",
            Type.Object({
              skill: Type.String({ minLength: 1 }),
              enabled: Type.Boolean(),
            }),
            (args: { skill: string; enabled: boolean }) => cb.toggleSkill!(args),
          ),
        ]
      : []),
    ...(cb.scheduleList
      ? [
          makeTool(
            "schedule_list",
            "查看定时任务列表",
            "列出当前 Bot 管理的全部周期或单次定时任务、下次运行时间与近期执行历史摘要。",
            Type.Object({
              includeDisabled: Type.Optional(
                Type.Boolean({ description: "是否包含已停用的定时任务，默认 true" }),
              ),
            }),
            (args: { includeDisabled?: boolean }) => cb.scheduleList!(args),
            "safe",
          ),
        ]
      : []),
    ...(cb.scheduleCreate
      ? [
          makeTool(
            "schedule_create",
            "创建定时任务",
            "为当前 Bot 创建跨天周期（5 段 Cron 或 RRULE + IANA 时区）或未来绝对时间单次定时任务。支持可选 precheckCommand 零 Token 前置守卫（定时触发仅退出码为 0 才执行动作）及三类动作：foreman（唤醒总管，默认）、worker（直派编码工人）、command（零 Token 脚本命令）。后台定时唤醒轮次中禁止新建周期任务；24 小时内跟进当前任务请用 wait_condition。",
            Type.Object({
              name: Type.String({ minLength: 1, maxLength: 128, description: "定时任务名称" }),
              enabled: Type.Optional(Type.Boolean({ description: "是否立即启用，默认 true" })),
              triggerKind: Type.Union(
                [Type.Literal("recurring"), Type.Literal("once")],
                { description: "触发类型：recurring（周期）或 once（单次绝对时间）" },
              ),
              preset: Type.Optional(
                Type.Union(
                  [
                    Type.Literal("hourly"),
                    Type.Literal("daily"),
                    Type.Literal("weekdays"),
                    Type.Literal("weekly"),
                    Type.Literal("once"),
                    Type.Literal("custom"),
                  ],
                  { description: "预设频率；传 hourly/daily/weekdays/weekly 时可结合 hour/minute/dayOfWeek 自动生成 Cron" },
                ),
              ),
              expression: Type.Optional(
                Type.Union([Type.String({ maxLength: 512 }), Type.Null()], {
                  description: "5 段 POSIX Cron（如 '0 9 * * 1-5'）或 RFC 5545 RRULE（如 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0'）",
                }),
              ),
              onceAt: Type.Optional(
                Type.Union([Type.Integer({ minimum: 0 }), Type.Null()], {
                  description: "triggerKind=once 时的目标纪元毫秒时间戳（Epoch ms）",
                }),
              ),
              timezone: Type.Optional(
                Type.String({
                  minLength: 1,
                  maxLength: 64,
                  description: "IANA 时区（如 Asia/Shanghai、America/Los_Angeles），默认取电脑本机时区",
                }),
              ),
              hour: Type.Optional(Type.Integer({ minimum: 0, maximum: 23, description: "预设小时 (0-23)" })),
              minute: Type.Optional(Type.Integer({ minimum: 0, maximum: 59, description: "预设分钟 (0-59)" })),
              dayOfWeek: Type.Optional(
                Type.Integer({ minimum: 0, maximum: 6, description: "weekly 预设星期 (0=周日, 1=周一, ..., 6=周六)" }),
              ),
              deleteAfterRun: Type.Optional(
                Type.Boolean({ description: "单次任务执行完成后是否自动删除，默认 false（保留历史并置为已停用）" }),
              ),
              actionKind: Type.Optional(
                Type.Union(
                  [Type.Literal("foreman"), Type.Literal("worker"), Type.Literal("command")],
                  { description: "执行方式：foreman（唤醒总管，默认）、worker（直派编码工人）或 command（零 Token 脚本命令）" },
                ),
              ),
              prompt: Type.Optional(
                Type.Union([Type.String({ maxLength: 8192 }), Type.Null()], {
                  description: "actionKind 为 foreman 或 worker 时的任务指令",
                }),
              ),
              command: Type.Optional(
                Type.Union([Type.String({ maxLength: 4096 }), Type.Null()], {
                  description: "actionKind=command 时在沙箱目录内执行的脚本命令",
                }),
              ),
              cwd: Type.Optional(
                Type.Union([Type.String({ maxLength: 4096 }), Type.Null()], {
                  description: "工作目录（须在当前 Bot 管辖目录内；单项目 Bot 省略时默认取首个绑定项目目录）",
                }),
              ),
              agentKind: Type.Optional(Type.Union([AgentKindUnion, Type.Null()])),
              model: Type.Optional(Type.Union([Type.String({ maxLength: 160 }), Type.Null()])),
              thinking: Type.Optional(Type.Union([Type.String({ maxLength: 32 }), Type.Null()])),
              worktreeMode: Type.Optional(
                Type.Union([Type.Literal("isolated"), Type.Literal("existing")], {
                  description: "worker 工作树模式：isolated（每次新建隔离 Git Worktree，默认）或 existing（复用目标目录）",
                }),
              ),
              readOnly: Type.Optional(Type.Boolean()),
              timeoutSeconds: Type.Optional(Type.Integer({ minimum: 5, maximum: 3600 })),
              notifyOnFailure: Type.Optional(Type.Boolean()),
              precheckCommand: Type.Optional(
                Type.Union([Type.String({ maxLength: 2048 }), Type.Null()], {
                  description: "可选零 Token 前置守卫命令：定时触发时仅退出码为 0 才继续执行后续动作",
                }),
              ),
              precheckCwd: Type.Optional(Type.Union([Type.String({ maxLength: 4096 }), Type.Null()])),
              precheckTimeoutSeconds: Type.Optional(Type.Integer({ minimum: 5, maximum: 300 })),
              missedRunGraceMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 1440 })),
            }),
            (args: Parameters<NonNullable<BotForemanToolCallbacks["scheduleCreate"]>>[0]) =>
              cb.scheduleCreate!(args),
          ),
        ]
      : []),
    ...(cb.scheduleUpdate
      ? [
          makeTool(
            "schedule_update",
            "更新或启停定时任务",
            "按 scheduleId 修改已有定时任务的频率、时间、提示词、命令、前置检查或 enabled 启停状态，保留原有执行历史并重置连续失败计数。",
            Type.Object({
              scheduleId: Type.String({ minLength: 1, maxLength: 128, description: "目标定时任务 ID" }),
              name: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
              enabled: Type.Optional(Type.Boolean()),
              triggerKind: Type.Optional(Type.Union([Type.Literal("recurring"), Type.Literal("once")])),
              preset: Type.Optional(
                Type.Union([
                  Type.Literal("hourly"),
                  Type.Literal("daily"),
                  Type.Literal("weekdays"),
                  Type.Literal("weekly"),
                  Type.Literal("once"),
                  Type.Literal("custom"),
                ]),
              ),
              expression: Type.Optional(Type.Union([Type.String({ maxLength: 512 }), Type.Null()])),
              onceAt: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
              timezone: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
              hour: Type.Optional(Type.Integer({ minimum: 0, maximum: 23 })),
              minute: Type.Optional(Type.Integer({ minimum: 0, maximum: 59 })),
              dayOfWeek: Type.Optional(Type.Integer({ minimum: 0, maximum: 6 })),
              deleteAfterRun: Type.Optional(Type.Boolean()),
              actionKind: Type.Optional(
                Type.Union([Type.Literal("foreman"), Type.Literal("worker"), Type.Literal("command")]),
              ),
              prompt: Type.Optional(Type.Union([Type.String({ maxLength: 8192 }), Type.Null()])),
              command: Type.Optional(Type.Union([Type.String({ maxLength: 4096 }), Type.Null()])),
              cwd: Type.Optional(Type.Union([Type.String({ maxLength: 4096 }), Type.Null()])),
              agentKind: Type.Optional(Type.Union([AgentKindUnion, Type.Null()])),
              model: Type.Optional(Type.Union([Type.String({ maxLength: 160 }), Type.Null()])),
              thinking: Type.Optional(Type.Union([Type.String({ maxLength: 32 }), Type.Null()])),
              worktreeMode: Type.Optional(Type.Union([Type.Literal("isolated"), Type.Literal("existing")])),
              readOnly: Type.Optional(Type.Boolean()),
              timeoutSeconds: Type.Optional(Type.Integer({ minimum: 5, maximum: 3600 })),
              notifyOnFailure: Type.Optional(Type.Boolean()),
              precheckCommand: Type.Optional(Type.Union([Type.String({ maxLength: 2048 }), Type.Null()])),
              precheckCwd: Type.Optional(Type.Union([Type.String({ maxLength: 4096 }), Type.Null()])),
              precheckTimeoutSeconds: Type.Optional(Type.Integer({ minimum: 5, maximum: 300 })),
              missedRunGraceMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 1440 })),
            }),
            (args: BotSchedulePatchInput & { scheduleId: string }) => cb.scheduleUpdate!(args),
          ),
        ]
      : []),
    ...(cb.scheduleDelete
      ? [
          makeTool(
            "schedule_delete",
            "删除定时任务",
            "按 scheduleId 删除当前 Bot 的指定定时任务。",
            Type.Object({
              scheduleId: Type.String({ minLength: 1, maxLength: 128, description: "要删除的定时任务 ID" }),
            }),
            (args: { scheduleId: string }) => cb.scheduleDelete!(args),
          ),
        ]
      : []),
    ...(cb.scheduleRunNow
      ? [
          makeTool(
            "schedule_run_now",
            "立即手动运行定时任务",
            "立即手动触发一次指定定时任务（跳过 precheckCommand 前置守卫，直接执行目标动作并记入运行历史）。",
            Type.Object({
              scheduleId: Type.String({ minLength: 1, maxLength: 128, description: "要立即运行的定时任务 ID" }),
            }),
            (args: { scheduleId: string }) => cb.scheduleRunNow!(args),
          ),
        ]
      : []),
  ];
}
