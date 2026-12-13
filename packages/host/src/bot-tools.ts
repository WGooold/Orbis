import type { TaskScope } from "./bot-task-intent.js";
import type { WorkerSelection } from "./bot-worker-selection.js";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentKind, BotCollabJoinMode, BotCollabMode, BotCollabRole } from "@orbis/protocol";
import Type from "typebox";
import type { BotHistorySearchQuery, BotSessionTarget } from "./bot-history.js";

export const MAX_BOT_ARCHIVE_BATCH = 20;

export interface BotForemanCollabNodeToolInput extends WorkerSelection {
  nodeId: string;
  title: string;
  role: BotCollabRole;
  agentKind: AgentKind;
  prompt: string;
  dependsOn?: string[];
  joinMode?: BotCollabJoinMode;
  branch?: string;
  workspaceFrom?: string | null;
  readOnly?: boolean;
  reworkToNodeId?: string | null;
  maxReworkRounds?: number;
}

/**
 * Typed callback surface injected by BotManager into the Pi Core foreman tools.
 * Strictly foreman-scoped: zero bash execution and zero arbitrary code-editing tools.
 */
export interface BotForemanToolCallbacks {
  // 1. Sensing & cross-agent history
  listWorkspaces(args: { refreshGit?: boolean; limit?: number }): Promise<unknown>;
  searchHistory(args: BotHistorySearchQuery): Promise<unknown>;
  readSession(args: { sessionId: string; agentKind?: AgentKind; maxMessages?: number; maxBytes?: number }): Promise<unknown>;
  setSessionsArchived(args: { sessions: BotSessionTarget[]; archived: boolean }): Promise<unknown>;
  lookAround(): Promise<unknown>;

  // 2. Watch, dispatch, pipeline, steer, rework
  watchSession(args: { runtimeId: string }): Promise<unknown>;
  unwatchSession(args: { runtimeId: string }): Promise<unknown>;
  resumeSession(args: { sessionId: string; agentKind: AgentKind; watch?: boolean }): Promise<unknown>;
  dispatchWorker(args: WorkerSelection & {
    stage: TaskScope;
    title: string;
    repoPath?: string;
    prompt: string;
    agentKind?: AgentKind;
    branch?: string;
    afterIds?: string[];
    dependencyKind?: "relay" | "review";
    attachments?: string[];
    inheritCwd?: string;
  }): Promise<unknown>;
  retryWorkerConfiguration?(args: WorkerSelection & { itemId: string }): Promise<unknown>;
  sendToWorker(args: {
    stage: TaskScope;
    itemId: string;
    message: string;
    attachments?: string[];
    rework?: boolean;
  }): Promise<unknown>;
  stopWorker(args: { itemId: string }): Promise<unknown>;
  cancelQueuedWorker(args: { itemId: string }): Promise<unknown>;

  // 2b. Orthogonal multi-agent collaborative orchestration (ADR-0110)
  orchestrateCollaboration?(args: {
    title: string;
    mode?: BotCollabMode;
    draft?: boolean;
    repoPath?: string;
    maxRounds?: number;
    initialContract?: string;
    nodes: BotForemanCollabNodeToolInput[];
  }): Promise<unknown>;
  addCollabNode?(
    args: {
      groupId: string;
    } & BotForemanCollabNodeToolInput,
  ): Promise<unknown>;
  selectRaceWinner?(args: { groupId: string; nodeId: string }): Promise<unknown>;
  cancelCollabGroup?(args: { groupId: string }): Promise<unknown>;

  // 3. Approvals & 0-Token waits
  listApprovals(): Promise<unknown>;
  resolveApproval(args: {
    itemId: string;
    actionRequestId: string;
    decision: "approve_once" | "reject" | "select";
    optionId?: string;
    note?: string;
  }): Promise<unknown>;
  waitCondition(args: {
    label: string;
    afterSeconds?: number;
    command?: string;
    cwd?: string;
    pollIntervalSeconds?: number;
  }): Promise<unknown>;
  cancelWait(args: { waitId: string }): Promise<unknown>;

  // 4. Memory governance (Orca-aligned record/history/undo/25%-cap/14-day-guardrails)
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

  // 6. Per-bot independent Skills (strictly scoped to bot:<this.#botId> via ExtensionManager)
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

const TaskStage = Type.Union([Type.Literal("research"), Type.Literal("branch"), Type.Literal("implement")], {
  description: "结合上下文、用户限制与本节点实际任务：research 仅调查/审查；branch 实施但只留分支；implement 完成实施（可先调研）。局部保护不等于只读。这不是授权。",
});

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

const CollabRoleUnion = Type.Union([
  Type.Literal("planner"),
  Type.Literal("implementer"),
  Type.Literal("reviewer"),
  Type.Literal("integrator"),
  Type.Literal("contestant"),
]);

const CollabJoinModeUnion = Type.Union([
  Type.Literal("all"),
  Type.Literal("any"),
  Type.Literal("pick_one"),
]);

// Some providers require every key without making optional properties nullable.
function optionalAncestorId(description: string) {
  return Type.Optional(
    Type.Union([Type.String(), Type.Null()], {
      description: `${description}。根节点或无引用时省略；若必填则传 null 或空字符串。`,
    }),
  );
}

const WorkerSelectionFields = {
  model: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 1024 }), Type.Null()], { description: "用户指定的原生模型值或完整名称；不猜 ID" })),
  thinking: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()], { description: "原生思考档值或完整名称；最高档传 highest，不可确认时阻止派发" })),
};
const CollabNodeToolFields = {
  ...WorkerSelectionFields,
  nodeId: Type.String({ minLength: 1 }),
  title: Type.String({ minLength: 1 }),
  role: CollabRoleUnion,
  agentKind: AgentKindUnion,
  prompt: Type.String({ minLength: 1 }),
  dependsOn: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  joinMode: Type.Optional(CollabJoinModeUnion),
  branch: Type.Optional(Type.String()),
  workspaceFrom: optionalAncestorId("复用指定上游祖先节点的 Git Worktree（常用于只读审查或同分支接力）"),
  readOnly: Type.Optional(Type.Boolean({ description: "是否声明为只读校验/审查节点" })),
  reworkToNodeId: optionalAncestorId("本节点给出 verdict=request_changes 时自动打回的上游祖先节点 ID"),
  maxReworkRounds: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 5,
      description: "有界打回最大轮次（1..5，默认 3），触顶自动暂停交由用户拍板",
    }),
  ),
};

/**
 * Creates the full ADR-0107 / ADR-0110 typed foreman AgentTool registry for Pi Core Agent.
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
      "读取会话近期消息，建议传检索到的 agentKind 和 sessionId。离线可能只有目录摘要，空消息不表示工作完成。",
      Type.Object({
        sessionId: Type.String({ minLength: 1 }),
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
      "仅按用户委托，用 search_history 返回的准确身份逐项归档（archived=true）或取消归档（false，不启动）。只处理可核验的离线普通会话，逐项返回 changed、unchanged、skipped 或 failed 及原因。",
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
      "巡检当前在途任务、外部活跃会话、待确认请求与停滞脏工作树。",
      Type.Object({}),
      () => cb.lookAround(),
      "safe",
    ),
    makeTool(
      "watch_session",
      "跟踪外部会话",
      "非侵入地将电脑上正在运行的外部编码会话纳入工作台跟踪。",
      Type.Object({ runtimeId: Type.String({ minLength: 1 }) }),
      (args: { runtimeId: string }) => cb.watchSession(args),
    ),
    makeTool(
      "unwatch_session",
      "取消跟踪外部会话",
      "将外部会话移出跟踪列表，不关闭电脑原会话进程。",
      Type.Object({ runtimeId: Type.String({ minLength: 1 }) }),
      (args: { runtimeId: string }) => cb.unwatchSession(args),
    ),
    makeTool(
      "resume_session",
      "恢复历史编码会话",
      "按历史 sessionId 恢复指定编码 Agent 会话，可选直接纳入跟踪列表。",
      Type.Object({
        sessionId: Type.String({ minLength: 1 }),
        agentKind: AgentKindUnion,
        watch: Type.Optional(Type.Boolean()),
      }),
      (args: { sessionId: string; agentKind: AgentKind; watch?: boolean }) => cb.resumeSession(args),
    ),
    makeTool(
      "dispatch_worker",
      "派发编码工人任务",
      "在隔离工作树（或指定 inheritCwd 原工作树换将）拉起编码工人，支持 afterIds 跨引擎串联与 attachments 截图附件透传。凡新任务依赖已有任务的成果，即使上游已完成，也必须通过 afterIds 关联，系统会自动传递上游交卷摘要，无需手动转述。追加只读审查必须传 dependencyKind=review；不要通过提示词或共用目录代替，不会触发合并或返工。",
      Type.Object({
        stage: TaskStage,
        title: Type.String({ minLength: 1 }),
        repoPath: Type.Optional(Type.String({ minLength: 1, description: "仓库或项目目录路径；若当前项目 Bot 已绑定管辖目录可传目录名或省略" })),
        prompt: Type.String({ minLength: 1 }),
        agentKind: Type.Optional(AgentKindUnion),
        ...WorkerSelectionFields,
        branch: Type.Optional(Type.String()),
        afterIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 128 }))),
        dependencyKind: Type.Optional(Type.Union([Type.Literal("relay"), Type.Literal("review")], {
          description: "relay（默认）：等待全部明确的前置任务，传递摘要，不代表合入。review：仅一个被审任务 ID，Host 在其原成果位置启动原生只读审查，不传 branch 或 inheritCwd。",
        })),
        attachments: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        inheritCwd: Type.Optional(Type.String()),
      }),
      (args: WorkerSelection & {
        stage: TaskScope;
        title: string;
        repoPath?: string;
        prompt: string;
        agentKind?: AgentKind;
        branch?: string;
        afterIds?: string[];
        dependencyKind?: "relay" | "review";
        attachments?: string[];
        inheritCwd?: string;
      }) => cb.dispatchWorker(args),
    ),
    ...(cb.retryWorkerConfiguration ? [makeTool(
      "retry_worker_configuration",
      "接续未发首句的 AGY 工人",
      "只对配置受阻的原空会话重试，保留原任务和所有省略的约束。仅按用户明确修改的要求覆盖选项。",
      Type.Object({ itemId: Type.String({ minLength: 1 }), ...WorkerSelectionFields }),
      (args: WorkerSelection & { itemId: string }) => cb.retryWorkerConfiguration!(args),
    )] : []),
    makeTool(
      "send_to_worker",
      "向工人发送纠偏或返工指令",
      "在途追加指导沿用本轮，须等工人按最新指导交卷。明确返工（rework=true）或重开已结束任务进入新一轮。不能切换沙箱；仅核查、复审请用 dispatch_worker 新建只读会话。",
      Type.Object({
        stage: TaskStage,
        itemId: Type.String({ minLength: 1 }),
        message: Type.String({ minLength: 1 }),
        attachments: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        rework: Type.Optional(Type.Boolean()),
      }),
      (args: { stage: TaskScope; itemId: string; message: string; attachments?: string[]; rework?: boolean }) => cb.sendToWorker(args),
    ),
    makeTool(
      "stop_worker",
      "停止运行中的子任务",
      "立即中止指定任务当前正在运行的工人回合。",
      Type.Object({ itemId: Type.String({ minLength: 1 }) }),
      (args: { itemId: string }) => cb.stopWorker(args),
    ),
    makeTool(
      "cancel_queued_worker",
      "取消排队中的后置工序",
      "取消尚未启动的串联接力后置任务。",
      Type.Object({ itemId: Type.String({ minLength: 1 }) }),
      (args: { itemId: string }) => cb.cancelQueuedWorker(args),
    ),
    ...(cb.orchestrateCollaboration
      ? [
          makeTool(
            "orchestrate_collaboration",
            "编排多 Agent 自由协作拓扑图",
            "基于四项正交原语（workspaceFrom 共享工作树、dependsOn + joinMode all/any/pick_one 依赖与局部比稿定标门、reworkToNodeId 有界打回回边、draft 零 Token 草案预览）编排任意多 Agent 协作图并实时投影至工作台画布。当节点数 >= 4 或用户指定拆解并行时请设置 draft=true 供用户先预览确认再启动。",
            Type.Object({
              title: Type.String({ minLength: 1 }),
              mode: Type.Optional(
                Type.Union([
                  Type.Literal("graph"),
                  Type.Literal("dag"),
                  Type.Literal("review_loop"),
                  Type.Literal("race"),
                ]),
              ),
              draft: Type.Optional(
                Type.Boolean({
                  description: "为 true 时仅生成 0 Token 协作草案投影在工作台，等待用户点击开始执行后再真正拉起编码进程",
                }),
              ),
              repoPath: Type.Optional(Type.String({ minLength: 1, description: "仓库或项目目录路径；若当前项目 Bot 已绑定管辖目录可传目录名或省略" })),
              maxRounds: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })),
              initialContract: Type.Optional(Type.String()),
              nodes: Type.Array(Type.Object(CollabNodeToolFields), { minItems: 1, maxItems: 16 }),
            }),
            (args: Parameters<NonNullable<BotForemanToolCallbacks["orchestrateCollaboration"]>>[0]) =>
              cb.orchestrateCollaboration!(args),
          ),
        ]
      : []),
    ...(cb.addCollabNode
      ? [
          makeTool(
            "add_collab_node",
            "向协作组动态加派节点",
            "向草案或运行中的协作组动态追加新的实现、比稿、集成或只读审查节点（支持 workspaceFrom 与 reworkToNodeId）并重算拓扑层级。",
            Type.Object({
              groupId: Type.String({ minLength: 1 }),
              ...CollabNodeToolFields,
            }),
            (args: Parameters<NonNullable<BotForemanToolCallbacks["addCollabNode"]>>[0]) =>
              cb.addCollabNode!(args),
          ),
        ]
      : []),
    ...(cb.selectRaceWinner
      ? [
          makeTool(
            "select_race_winner",
            "选定胜出方案",
            "选定多方案比稿或 pick_one 闸门的胜出节点，仅解锁下游工序，保留全部工作树；不代表已合入。",
            Type.Object({
              groupId: Type.String({ minLength: 1 }),
              nodeId: Type.String({ minLength: 1 }),
            }),
            (args: { groupId: string; nodeId: string }) => cb.selectRaceWinner!(args),
          ),
        ]
      : []),
    ...(cb.cancelCollabGroup
      ? [
          makeTool(
            "cancel_collab_group",
            "停止并取消协作组",
            "中止指定协作组内所有运行中的节点并取消尚未启动的排队节点。",
            Type.Object({ groupId: Type.String({ minLength: 1 }) }),
            (args: { groupId: string }) => cb.cancelCollabGroup!(args),
          ),
        ]
      : []),
    makeTool(
      "list_approvals",
      "查看待确认请求",
      "列出当前所有待审批工具调用与工人提问。",
      Type.Object({}),
      () => cb.listApprovals(),
      "safe",
    ),
    makeTool(
      "resolve_approval",
      "处理审批请求",
      "受控单次放行低风险请求或拒绝越界请求（严禁永久放行）。",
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
      "登记定时提醒或只读命令退出码周期检查（等待期间零大模型消耗）。",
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
      "新增或原子替换准则与长期记忆",
      "将提炼后的精简原则、规则、偏好、决策或持久事实记入 SOUL.md / MEMORY.md / 专题文件（最新在前自动去重）。传 replaceRef（来自 memory_show 的 L<n>#<hash>）可原子替换旧条目。",
      Type.Object({
        target: Type.Union([Type.Literal("soul"), Type.Literal("memory"), Type.Literal("topic")]),
        topic: Type.Optional(Type.String({ description: "target=topic 时的专题名（不含 .md）" })),
        entry: Type.String({ minLength: 1, description: "尽量精简、提炼原则后的单行内容；硬性要求写成指令，禁令不得软化" }),
        kind: Type.Optional(
          Type.Union([
            Type.Literal("rule"),
            Type.Literal("preference"),
            Type.Literal("decision"),
            Type.Literal("lesson"),
            Type.Literal("fact"),
          ], { description: "MEMORY.md 条目类型：rule（硬性规则）/ preference（偏好）/ decision（决策）/ lesson（通用原则教训）/ fact（持久事实）" }),
        ),
        scope: Type.Optional(Type.String({ description: "可选项目或领域标签，如 orbis / ios" })),
        replaceRef: Type.Optional(Type.String({ description: "原子替换 MEMORY.md 中指定 L<n>#<hash> 行（须先 memory_show 获取）" })),
      }),
      (args: {
        target: "soul" | "memory" | "topic";
        topic?: string;
        entry: string;
        kind?: "rule" | "preference" | "decision" | "lesson" | "fact";
        scope?: string;
        replaceRef?: string;
      }) => cb.memoryUpdate(args),
    ),
    makeTool(
      "memory_forget",
      "撤回记忆并写入 14 天防回写墓碑",
      "移除指定 MEMORY.md 条目并写入 14 天防回写墓碑。优先传 ref（来自 memory_show 的 L<n>#<hash>）；传 entry 时须唯一匹配，防止误删多行。",
      Type.Object({
        ref: Type.Optional(Type.String({ description: "优先传入来自 memory_show 的 L<n>#<hash> 行引用" })),
        entry: Type.Optional(Type.String({ minLength: 1, description: "未传 ref 时的精确条目文本（匹配多行时会拒绝）" })),
      }),
      (args: { entry?: string; ref?: string }) => cb.memoryForget(args),
    ),
    makeTool(
      "memory_demote",
      "下沉记忆至专题文件",
      "将 MEMORY.md 中的过细项目条目原词下沉到 memory/<topic>.md（先落盘专题再更新主记忆）。优先传 refs（L<n>#<hash> 数组）或 range（[起Ref, 止Ref]）。",
      Type.Object({
        refs: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "来自 memory_show 的 L<n>#<hash> 列表" })),
        range: Type.Optional(Type.Tuple([Type.String({ minLength: 1 }), Type.String({ minLength: 1 })], { description: "起止行引用 [fromRef, toRef]" })),
        entry: Type.Optional(Type.String({ minLength: 1, description: "兼容单条 L<n>#<hash> 或唯一匹配文本" })),
        topic: Type.String({ minLength: 1, description: "目标专题名（不含 .md，不可为 archive 或 journal）" }),
      }),
      (args: { entry?: string; refs?: string[]; range?: [string, string]; topic: string }) => cb.memoryDemote(args),
    ),
    makeTool(
      "memory_retire",
      "归档过期或非原则记忆（受 25% 上限保护）",
      "将已过时、已办结、被推翻或仅是零散 case 的条目先归档至 memory/archive.md 再从 MEMORY.md 移出，受单次 25% 行数上限保护。优先传 refs（L<n>#<hash> 数组）。",
      Type.Object({
        refs: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "来自 memory_show 的 L<n>#<hash> 列表" })),
        entries: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "兼容 L<n>#<hash> 或精确匹配文本列表" })),
        reason: Type.Optional(
          Type.Union([
            Type.Literal("stale"),
            Type.Literal("done"),
            Type.Literal("wrong"),
            Type.Literal("not-a-lesson"),
          ], { description: "归档原因：stale（过时）/ done（已办结）/ wrong（已推翻）/ not-a-lesson（零散 case 非原则）" }),
        ),
      }),
      (args: {
        entries?: string[];
        refs?: string[];
        reason?: "stale" | "done" | "wrong" | "not-a-lesson";
      }) => cb.memoryRetire(args),
    ),
    ...(cb.memoryUndo
      ? [
          makeTool(
            "memory_undo",
            "撤销一条记忆变更历史",
            "按 memory_show(includeHistory=true) 返回的 rowId 精确撤销某次记忆变更（自动跳过被后续变更覆盖的条目）。",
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
              targetBot: Type.String({ minLength: 1, description: "目标 Bot 名称或 botId" }),
              prompt: Type.String({ minLength: 1, description: "要发送的问题或委派说明" }),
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
            "读取当前 Bot 已启用专属 Skill 的 SKILL.md 完整说明或该技能目录内的附属参考文件。",
            Type.Object({
              skill: Type.String({ minLength: 1, description: "Skill 目录标识或名称" }),
              file: Type.Optional(
                Type.String({
                  minLength: 1,
                  description: "技能目录内的相对文件路径（默认 SKILL.md）",
                }),
              ),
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
            "列出本机中央技能库（~/.agents/skills）中已有的全部 Skill 及当前 Bot 自身的启用状态（已有技能可直接调用 toggle_skill 启用，无需重复安装）。",
            Type.Object({
              query: Type.Optional(
                Type.String({
                  description: "可选搜索关键词（匹配技能目录名、名称或描述）",
                }),
              ),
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
            "将新 Skill 安装入中央技能库（~/.agents/skills）并自动且仅对当前 Bot 自身启用（同步桌面「Skill 与 MCP」页面，不影响其他 Bot 或编码 Agent）。支持三种来源：(1) 直接传入 directory + markdown（+ 可选 extraFiles）编写沉淀新 Skill；(2) 传入 sourceDir 收编本机现成技能目录；(3) 传入 repoUrl（+ 可选 subpath / ref）从 GitHub 仓库浅克隆校验入库。",
            Type.Object({
              directory: Type.Optional(
                Type.String({
                  minLength: 1,
                  maxLength: 128,
                  description: "单段技能目录名（如 release-gate）；直接编写 markdown 时必填，从 sourceDir 或 repoUrl 导入时可省略自动推断",
                }),
              ),
              markdown: Type.Optional(
                Type.String({
                  minLength: 1,
                  description: "直接编写新 Skill 时的 SKILL.md 内容（建议包含 YAML frontmatter 的 name 与 description）",
                }),
              ),
              extraFiles: Type.Optional(
                Type.Array(
                  Type.Object({
                    path: Type.String({
                      minLength: 1,
                      description: "技能目录内相对路径，如 references/spec.md 或 scripts/helper.py",
                    }),
                    content: Type.String({
                      description: "UTF-8 文件内容",
                    }),
                  }),
                  {
                    maxItems: 32,
                    description: "直接编写新 Skill 时的可选附属参考文件列表",
                  },
                ),
              ),
              sourceDir: Type.Optional(
                Type.String({
                  minLength: 1,
                  description: "从本机现成技能目录导入时的绝对路径（目录内须含 SKILL.md）",
                }),
              ),
              repoUrl: Type.Optional(
                Type.String({
                  minLength: 1,
                  description: "从 GitHub / Git 仓库拉取时的 https:// 地址、GitHub /tree/<branch>/<subpath> 链接或 owner/repo 简写",
                }),
              ),
              subpath: Type.Optional(
                Type.String({
                  minLength: 1,
                  description: "多技能 Git 仓库内的技能子目录相对路径（如 skills/skill-creator）",
                }),
              ),
              ref: Type.Optional(
                Type.String({
                  minLength: 1,
                  description: "可选 Git 分支或标签名",
                }),
              ),
              overwrite: Type.Optional(
                Type.Boolean({
                  description: "当中央库已存在同名技能且未被其他 Bot/Agent 启用时，是否允许覆盖更新（默认 false）",
                }),
              ),
            }),
            (
              args: {
                directory?: string;
                markdown?: string;
                extraFiles?: Array<{ path: string; content: string }>;
                sourceDir?: string;
                repoUrl?: string;
                subpath?: string;
                ref?: string;
                overwrite?: boolean;
              },
            ) => cb.installSkill!(args),
          ),
        ]
      : []),
    ...(cb.toggleSkill
      ? [
          makeTool(
            "toggle_skill",
            "开启或停用当前 Bot 专属 Skill",
            "仅开启或停用当前 Bot 自身的指定 Skill（禁止也无法修改其他 Bot 或其他编码 Agent 的开关，操作后立即生效并同步桌面管理页）。",
            Type.Object({
              skill: Type.String({
                minLength: 1,
                description: "目标 Skill 的目录名或名称",
              }),
              enabled: Type.Boolean({
                description: "true 为对当前 Bot 启用，false 为对当前 Bot 停用",
              }),
            }),
            (args: { skill: string; enabled: boolean }) => cb.toggleSkill!(args),
          ),
        ]
      : []),
  ];
}
