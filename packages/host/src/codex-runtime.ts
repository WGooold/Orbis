/**
 * Codex 虚拟 runtime（spec §7.4 的 M4 接入）。
 *
 * Codex 没有像 Pi 那样自己往 loopback 上注册——Host 里的这个类**扮演 runtime**：
 * 对手机来说它就是一个普通的本机 agent 进程（`runtime.online` → `runtime.command`
 * → `runtime.event`），只是事件由 app-server 的 thread/turn/item 流映射而来。
 *
 * 映射表（app-server v2 → runtime 协议）：
 * - `thread/list`            → `session.list.result` 的 codex 部分（AgentSessionSummary）
 * - `thread/resume|start`    → 会话激活（一个 runtime 同时只有一个活跃 thread，同 Pi 语义）
 * - `turn/start`             ← `user_message` 命令（带 `clientUserMessageId` = App 的 messageId，
 *                              app-server 在 userMessage item 的 clientId 原样带回——用户气泡
 *                              的唯一上屏事件就是 item/started(UserMessage)，不本地合成回显）；
 *                              `turn/interrupt` ← `stop`
 * - `item/agentMessage/delta` → `message.delta`（text）
 * - `item/started|completed`  → `message.*` + `tool.*` + 条目图（session.snapshot 用）
 * - 命令/文件/权限批准、用户输入和 MCP elicitation → `interaction.requested`；
 *   `interaction.respond` 按各 RPC 的响应类型回传，`serverRequest/resolved` 确认结束。
 *   expiresAt 内没有响应时按各接口的拒绝格式回复，避免挂住 turn。
 * - `thread/turns/list` 的完整历史 → 条目图回放
 *
 * Codex reasoning 的原生 itemId 可能跨回合复用；Orbis 用 turnId 和 itemId
 * 生成条目与消息 ID。其余项目仍直接使用原生 ID。
 */
import { agentPowerShellScript } from "./agent-command.js";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { displayBatchFor, NotificationSource, SessionSyncPreparer, SESSION_SYNC_PAGE_BYTES, SESSION_SYNC_WRAPPER_BYTES, ToolInventorySource,
  WireTruncator, projectWireLive, toolContentLocatorId } from "@orbis/protocol";
import { orbisEnvironment, messageInputDecision, canDispatchMessage, inputMutationError, configurationMutationError, type RuntimeInputState } from "@orbis/protocol";
import { ToolContentCapture, ToolContentReadError, type ToolContentReader, type ToolContentStore } from "@orbis/runtime-bridge";
import { CodexToolContentReader } from "./codex-tool-content-reader.js";
import { CodexAgentTasks, codexChildThread } from "./codex-agent-tasks.js";
import { hasActiveAgentTasks } from "./agent-tasks.js";
import { CodexTaskRegistry } from "./codex-task-registry.js";
import { readCodexTurnConfiguration } from "./codex-turn-configuration.js";
import { codexToolContents, codexToolContentText, codexToolSummary, isCodexToolItem as isToolItem,
  type CodexToolProjectionContext } from "./codex-tool-projection.js";

import type {
  AgentSessionSummary,
  ChatMessage,
  PromptSuggestion,
  RemoteContent,
  RemoteSessionEntry,
  RuntimeCapabilities,
  RuntimeCommand,
  RuntimeCommandStatus,
  RuntimeEvent,
  RuntimeMetadata,
  RuntimePermissions,
  RuntimeModelInfo,
  RuntimeSlashCommand,
  RuntimeSlashCommandOption,
  RuntimeStatus,
  SessionLiveMessage,
  SessionLiveState,
  SessionLiveTurn,
  SessionLiveTool,
  SessionCheckpoint,
  SessionSourceEpoch,
  ToolSummary,
  ToolContentLocator,
  ToolContentReadRequest,
  SessionConfigurationCatalog,
  SessionConfigurationValues,
  SpawnMode,
  TurnConfiguration,
} from "@orbis/protocol";

import type {
  AgentActivateTarget,
  AgentActivateContext,
  AgentBackend,
  BackendActivation,
  CommandDispatch,
} from "./agent-backend.js";
import { clipTranscriptText, transcriptMessage, type NativeTranscript, type TranscriptMessage } from "./bot-transcript.js";
import { codexTranscriptItem, isCodexSubagentSource, projectCodexRollout, readCodexRolloutTranscript } from "./codex-bot-transcript.js";
import { sameWorkspaceCwd } from "./workspace-path.js";
import type { CodexHotAuth } from "./provider-manager.js";
import { CODEX_DESKTOP_RUNTIME_ID, CODEX_RUNTIME_ID, CodexAppServer, CodexRequestError, isDesktopAppServer, type CodexCommand, type CodexServerRequest } from "./codex-daemon.js";
import { describeError } from "./describe-error.js";
import { openWindowsConsole, type WindowsConsoleRequest } from "./windows-console.js";
import { CODEX_STARTUP_ARGS, prepareCodexWorkspace, codexWorkspaceTrustConfig } from "./agent-startup.js";
import { localHostname } from "./sessions.js";
import { CODEX_MCP_REQUEST, codexDecline, object, prepareCodexInteraction, type CodexInteraction } from "./codex-interactions.js";
import { CodexAsyncInputs, codexAsyncQuestionText, codexQuestionReplyText } from "./codex-async-input.js";
import { CODEX_PERMISSION_COMMANDS, codexPermissionSettings, codexErrorMessage, codexPermissionSelectionMatches, codexPermissionUpdate, codexPermissions } from "./codex-permissions.js";
import { codexPermissionManagement } from "./permission-management.js";
import { SessionArchiveError } from "./session-archive.js";
import { CodexClientRefreshCoordinator, FileCodexRefreshJournal, type CodexRefreshResult } from "./codex-client-refresh.js";
import { CodexDesktopRefreshDriver, desktopHistoryRevision, type CodexDesktopRefreshOptions } from "./codex-desktop-refresh.js";
import { ActivationError, hasDesktopSession } from "./spawner.js";
import { CodexNotificationBuffer, type CodexBufferedNotification } from "./codex-notification-buffer.js";
import { openMacCodexTerminal, listMacCodexTuisByEndpoint, closeMacCodexTuis } from "./codex-terminal-macos.js";
import { codexTerminalEndpoints, codexTerminalRemotePattern, createCodexTerminalConnection, type CodexTerminalConnection, type CodexTerminalConnectionInput } from "./codex-terminal-connection.js";
import {
  applySessionCapabilitiesPolicy,
  applySessionMetadataPolicy,
  createStandardSessionProfile,
  filterMessageForSessionProfile,
  normalizeBackgroundAssistantText,
  shouldForwardSessionEvent,
  type ManagedSessionHandle,
  type ManagedSessionPreparedPrompt,
  type ManagedSessionPromptRequest,
  type ManagedSessionTurnOutcome,
  type SessionProfile,
} from "./session-profile.js";
import { withUserAttachments } from "./user-attachment-references.js";
import { CodexComposerPredictions } from "./codex-composer-predictions.js";

/** 审批窗口。手机在 expiresAt 前不响应就按 decline 处理，防止 turn 挂死。 */
const APPROVAL_TTL_MS = 5 * 60 * 1_000;
/**
 * 终端启动登记的存活时间。官方 TUI 建 thread 之前可能先问「是否信任这个目录」，
 * 用户答复前不会发出 `thread/started`；登记过早过期就等于静默放弃收编。
 * 每个登记有独立的端点，未连接的登记到期后释放。
 */
const TERMINAL_LAUNCH_TTL_MS = 30 * 60 * 1_000;

/**
 * Codex 后端对外声明的 Slash 命令子集（spec §9.1 / §13.3）。
 *
 * 目标是 Pi 的接口形式：命令词表来自 runtime 自己发布的 `capabilities`，APP 不硬编码
 * agentKind。codex app-server 没有 Pi 那样的一等 slash 命令，所以这里只声明**能一一
 * 映射到 app-server RPC 的那个子集**——声明即承诺（未声明的不出现在手机菜单里）。
 *
 * `/model` 与 `/thinking` 这里的 `argument` 只是**降级形态**（纯文本）。真实选项来自
 * `model/list`，由 `capabilities()` 在运行时替换成 `kind: "select"` + options——
 * APP 只在 select 时才渲染二级菜单，所以缓存没就绪前它们只能手打。
 *
 * `/tree` 与 codex TUI 里「编辑过去的消息」同一套语义：`thread/revert` 原地把历史截断到某一轮
 * 之前，不派生新会话。选项由 `capabilities()` 按当前 thread 动态生成，和 `/model`、`/thinking`
 * 一样是运行时事实。
 *
 * 未纳入（app-server 拿不出或语义不等价）：`copy`/`clone`/`reload`。
 * 它们在 Pi 里是本体会话操作，app-server 侧没有对应 RPC，硬接只会造出假承诺。
 *
 * `/quit` 是例外：app-server 同样没有「关闭 TUI」的 RPC，但它的语义可以由 Host 直接
 * 兑现——结束本机 attach 到本 app-server 的 codex TUI 进程（见 #quitThread）。Pi 的
 * `/quit` 请求进程自己退出，这里等价的是「关掉电脑上那个 TUI 窗口」，手机侧表现一致：
 * 该 runtime 下线。
 */
const CODEX_SLASH_COMMANDS: readonly RuntimeSlashCommand[] = [
  ...CODEX_PERMISSION_COMMANDS,
  { name: "model", description: "Select the model for this Codex session", source: "builtin", argument: { kind: "text", required: true, hint: "<model-id>" } },
  { name: "thinking", description: "Set the reasoning effort for this Codex session", source: "builtin", argument: { kind: "text", required: true, hint: "<effort>" } },
  { name: "name", description: "Show or set the Codex session display name", source: "builtin", argument: { kind: "text", required: false, hint: "[name]" } },
  { name: "new", description: "Start a new Codex session", source: "builtin" },
  { name: "resume", description: "Resume a different Codex session", source: "builtin", argument: { kind: "text", required: true, hint: "<session-id>" } },
  { name: "fork", description: "Fork this Codex session into a new one", source: "builtin" },
  { name: "compact", description: "Compact the Codex session context", source: "builtin" },
  { name: "tree", description: "Browse this session's history and rewind to a point", source: "builtin", argument: { kind: "tree", required: false, options: [] } },
  { name: "quit", description: "Quit Codex (close the TUI window on the computer)", source: "builtin" },
];

export const CODEX_SOURCE_COALESCE_MS = 100;
const MODEL_LIST_FAILURE_COOLDOWN_MS = 30_000;

/** Codex refuses a second writer for one thread (`thread … already has an active writer`, -32600). */
export function isCodexWriterConflict(error: unknown): boolean {
  return error instanceof Error && /already has an active writer/iu.test(error.message);
}
export const CODEX_WRITER_BUSY = "这个会话正被另一个 Codex 进程使用（终端里的 codex、另一个 Codex 窗口或仍在运行的旧后端），暂时无法在这里继续。请先在那里结束或关闭它，再重试。";

export type CodexRuntimeOptions = {
  server: CodexAppServer;
  /** Run every phone-created Codex thread through app-server without opening a local TUI. */
  headless?: boolean;
  /** Host-owned producer store shared by all this backend's sessions; explicit detail reads only. */
  toolContentStore?: ToolContentStore;
  /** ADR-0035 §15：完整 live patch 的发布窗口；0 保留同步发布。 */
  sourceCoalesceMs?: number;
  runtimeId?: string;
  log?: (line: string) => void;
  /** Invoked when a live `codex app-server` exits unexpectedly (including across provider reloads). */
  onUnexpectedServerExit?: () => void;
  /**
   * 事件出口：Host 包一层 per-thread runtimeId（`codex:<threadId>`）后广播给设备
   * （同 loopback 的 onRuntimeEvent）。threadId 未知的罕见事件落到裸 runtimeId 上。
   */
  onEvent: (event: RuntimeEvent, threadId: string | undefined) => void;
  /**
   * 激活后在电脑上开有头终端窗口（官方 TUI attach 到本 app-server，双同步）。
   * Windows 经系统默认终端开控制台窗口，macOS 使用原生 Terminal；测试可注入 no-op。
   */
  openHeadWindow?: (input: { sessionId: string; cwd: string; endpoint: string; codexCommand?: CodexCommand }) => void | Promise<void>;
  /** rollout 根目录（缺省 `~/.codex/sessions`）；测试注入临时目录。 */
  rolloutRoot?: string;
  /**
   * 有头窗口看门狗的进程轮询注入（测试用）。Windows 使用 PowerShell，
   * macOS 使用 ps；按原生 TUI / 等待脚本及 `--remote <endpoint>` 核对。
   */
  pollTuiProcesses?: (endpoint: string) => Promise<Set<string>>;
  /**
   * `/quit` 结束 TUI 进程的操作（测试注入）。生产缺省走 PowerShell：结束命令行同时
   * 命中 `resume <sessionId>` 与 `--remote <endpoint>` 的 codex/node 进程，以及还没
   * attach、只在 `-EncodedCommand` 里含该命令的等待窗口。返回是否结束了至少一个进程。
   */
  killTuiProcesses?: (input: { sessionId: string; endpoint: string }) => Promise<boolean>;
  /** Private terminal transport; tests inject an observed selection connection. */
  createTerminalConnection?: (input: CodexTerminalConnectionInput) => Promise<CodexTerminalConnection>;
  /** Windows wrapper evidence and the Host-owned durable recovery journal. */
  desktopRefresh?: CodexDesktopRefreshOptions;
  /**
   * ADR-0096: called once when resuming hits another native writer. Returns true when something that
   * could hold it (an orphaned Desktop backend) was stopped, so the resume is worth one retry.
   */
  resolveWriterConflict?: () => Promise<boolean>;
  /** ADR-0115: Declarative session profile for managed Bot sessions hosted on CodexRuntime. */
  profile?: SessionProfile;
};

export interface CodexManagedSessionOptions {
  readonly cwd: string;
  readonly sessionId?: string | null | undefined;
  readonly developerInstructions?: string | undefined;
  readonly initialModel?: string | null | undefined;
  readonly initialThinking?: string | null | undefined;
  readonly initialSandbox?: "read-only" | "workspace-write" | "danger-full-access" | undefined;
  readonly initialApprovalPolicy?: "on-request" | "never" | undefined;
  readonly initialNotices?: readonly ChatMessage[] | undefined;
  readonly normalizeMessage?: ((message: ChatMessage) => ChatMessage | null) | undefined;
  readonly onPreferencesChanged?: ((prefs: {
    model?: string | undefined;
    thinking?: string | undefined;
    permissions?: RuntimePermissions | undefined;
  }) => void) | undefined;
  readonly onDisconnect?: ((reason: string) => void) | undefined;
}

/** 只读 rollout 文件头部找 meta 和第一条用户消息；指令前导很长，128KB 足够覆盖。 */
const ROLLOUT_HEAD_BYTES = 128 * 1_024;
const ROLLOUT_SCAN_CONCURRENCY = 16;
const CODEX_CATALOG_PAGE_SIZE = 200;

type NativeCatalogPages = { pages: AgentSessionSummary[][]; complete: boolean; reusable: boolean };

/** One Host catalog collection only. No connection-local titles, ownership or draft decisions are cached. */
export class CodexCatalogBatch {
  readonly native = new Map<string, { current: () => boolean; read: Promise<NativeCatalogPages> }>();
  readonly disk = new Map<string, Promise<RolloutSummaryResult[]>>();
}

type PendingApproval = {
  serverRequest: CodexServerRequest;
  interaction: CodexInteraction;
  turnId: string | undefined;
  blocking: boolean;
  submitted: { fingerprint: string; commandIds: Set<string> } | undefined;
  timer: NodeJS.Timeout;
};

type ManagedCodexTurn = {
  readonly messageId: string;
  readonly commandId?: string | undefined;
  readonly displayText: string;
  readonly promptText: string;
  readonly images?: ManagedSessionPromptRequest["images"];
  readonly silentUserBubble: boolean;
  readonly settle: (outcome: ManagedSessionTurnOutcome) => void;
  readonly assistantTexts: string[];
  lastAssistantId?: string;
  readonly onTurnStart?: (() => void) | undefined;
  readonly prepare?: (() => Promise<ManagedSessionPreparedPrompt>) | undefined;
  releaseScope?: () => void;
  scopeDone?: Promise<unknown>;
};

/** 排队中的消息（turn 进行中收到 followUp/steer）。语义对齐 runtime-bridge 的队列投影。 */
type QueuedTurn = {
  messageId: string;
  text: string;
  attachments?: readonly string[];
  delivery: "steer" | "followUp";
  interruptOnNextTurn?: boolean;
  silentUserBubble?: boolean;
  managedTurn?: ManagedCodexTurn;
};

type PersistedMessageMapping = {
  messageId: string;
  entryId: string;
};

type DynamicSlashCommand = RuntimeSlashCommand & {
  kind: "skill" | "mcp";
  skillPath?: string;
  mcpServer?: string;
  mcpTool?: string;
};

type IntegrationCatalog = {
  commands: DynamicSlashCommand[];
};

/**
 * 一个活跃 thread 的全部状态。Codex 的 app-server 是常驻进程、可同时挂多个
 * thread——对手机来说**每个活跃 thread 就是一条独立的进程**（同 Pi 一会话一进程），
 * 以 `codex:<threadId>` 作为它的 runtimeId。
 */
type ThreadState = {
  id: string;
  /** Per-thread, never reuse the cwd-based slash command cache for permission scope. */
  appsToolOwners?: Map<string, string>;
  cwd: string;
  name: string | undefined;
  spawnMode: "tui" | "headless";
  /** 条目图（回放给 session.sync）。 */
  entries: RemoteSessionEntry[];
  historyError?: string;
  rolloutPath?: string;
  rolloutRevision?: string;
  /** Discovered Desktop cards can outlive our subscription. Explicit App sessions own theirs. */
  desktopSubscription?: "passive" | "released";
  desktopRelease?: Promise<void>;
  /** TUI-created threads need a Host subscription before their events/settings are visible. */
  tuiAttachPending?: boolean;
  tuiAttachPromise?: Promise<void>;
  tuiAttachNotifications?: CodexNotificationBuffer;
  itemOrder: string[];
  committedItemCount: number;
  completedItems: Map<string, { item: Record<string, unknown>; turnId: string | undefined }>;
  /**
   * entryId → 所属 turn id。
   *
   * app-server 的历史回退只能按 **turn** 边界（`thread/revert` 的 `beforeTurnId`），
   * 而手机历史树上的节点是 **message** 粒度，所以「从这条继续」必须先换算成轮次。
   * 三条回放路径都会写入：turns 骨架（`#replayTurns`）、实时 item 事件（带 turnId）、
   * 磁盘 rollout（`turn_context` / `task_started` 划出边界）。
   */
  entryTurns: Map<string, string>;
  /** 轮次顺序（turn id，按时间）。助手回复要往后保留一轮时靠它找下一轮。 */
  turnOrder: string[];
  pendingReview?: { item: Record<string, unknown>; turnId: string };
  turnInProgress: boolean;
  turnId: string | undefined;
  turnStartedAt: number | undefined;
  /** 最近一次已结束回合；保留在 live checkpoint 中供终态展示。 */
  lastTurn: SessionLiveTurn | undefined;
  /** ADR-0154: 当前已结束回合对应的单次输入提示（新回合开始或用户发消息时立即清空）。 */
  promptSuggestion?: PromptSuggestion;
  streamingMessageId: string | undefined;
  /** turn 进行中排队的后续消息（followUp 追加、steer 插队）。 */
  queue: QueuedTurn[];
  queueResults: Map<string, Extract<RuntimeEvent, { type: "message.queued" }>>;
  closing?: boolean;
  closingInterruptPromise?: Promise<unknown>;
  sessionChanging?: boolean;
  compactStartPending?: boolean;
  compactStartTimer?: ReturnType<typeof setTimeout>;
  stopping?: boolean;
  pendingStops: Map<string, string>;
  observedPhoneMessages: Set<string>;
  steerInterruptTurnId?: string;
  /** 当前 turn 中 Runtime 已确认的 live id -> Codex entry id。 */
  persistedMessageMappings: PersistedMessageMapping[];
  /** 活跃 Codex tool 的名称，供没有 item payload 的 progress/output 通知复用。 */
  toolNames: Map<string, string>;
  /** 会话级模型覆盖（`/model` 命令写入，随后每个 turn 带上）。 */
  model: string | undefined;
  /** 会话实际使用的模型供应商（由 thread/start|resume 返回）。 */
  modelProvider: string | undefined;
  /** 会话级 reasoning effort 覆盖（`/thinking` 命令写入，随后每个 turn 带上）。 */
  effort: string | undefined;
  /** App 明确选择的下一轮覆盖：空 TUI 尚不能订阅确认时也必须允许选型（ADR-0061）。 */
  modelOverride?: string;
  effortOverride?: string;
  /** 最近实际观察到的原生值；权限完整快照可能原样重复，不能当作新切模。 */
  nativeModel?: string;
  nativeEffort?: string | null;
  currentTurnConfiguration?: TurnConfiguration;
  configurationReadPromise?: Promise<void>;
  configurationReadAt?: number;
  configurationReroutedTurn?: string;
  /**
   * app-server `thread/tokenUsage/updated` 报的当前上下文占用（`last.inputTokens` /
   * `modelContextWindow`）。`total.inputTokens` 是线程累计输入量，不能用于上下文窗口
   * 进度。没收到过就没有——APP 侧 contextUsage 为 null 时不显示占用条。
   */
  contextUsage: { tokens: number; window: number } | undefined;
  /**
   * 会话实际使用的模型 id（app-server 的 thread 快照不带 model，只能来自 `/model` 覆盖，
   * 或 `model/list` 里 `isDefault` 那条的 id）。
   */
  modelId: string | undefined;
  /** 模型显示名（`model/list` 的 displayName，如 "GPT-5.5"）；APP 优先用它而不是美化 id。 */
  modelName: string | undefined;
  permissions: RuntimePermissions | undefined;
  permissionSettingsRevision?: number;
  permissionRecoveryPromise?: Promise<void>;
  permissionRecoveryAt?: number;
  permissionWritePromise?: Promise<unknown>;
  approvalItems: Map<string, Record<string, unknown>>;
  asyncInputs: CodexAsyncInputs;
  tasks: CodexAgentTasks;
  lastError: { message: string; willRetry: boolean; turnId?: string } | undefined;
  activity: Extract<RuntimeEvent, { type: "execution.activity" }>;
  /** Native owner identities are kept untruncated; delayed item completions cannot settle a newer compaction. */
  compactionOwner?: { itemId?: string; turnId?: string };
  /** Active managed-session turn waiter (ADR-0115). */
  managedTurn?: ManagedCodexTurn;
  managedScopeSettling?: boolean;
  managedReceipts?: Map<string, { fingerprint: string; status: "pending" | "success" | "failure" | "cancelled" | "unconfirmed" }>;
  managedUserDisplay?: Map<string, { displayText: string; silentUserBubble: boolean }>;
  managedCallbacks?: {
    normalizeMessage?: CodexManagedSessionOptions["normalizeMessage"];
    onPreferencesChanged?: CodexManagedSessionOptions["onPreferencesChanged"];
    onDisconnect?: CodexManagedSessionOptions["onDisconnect"];
  };
  settledCompactions: Set<string>;
  notifications: NotificationSource;
  sandboxGeneration: number;
  waitingForApproval: boolean;
  /**
   * Monotonic guard for native-history reconciliation. A completed list request may only
   * commit when it still belongs to the latest generation for this thread.
   */
  reconcileGeneration: number;
  reconcilePromise: Promise<void> | undefined;
  reconcileNotifications: CodexNotificationBuffer;
  reconcileDraining: boolean;
  retiredTurnIds: Set<string>;
  retiredItemIds: Set<string>;
  nativeMutationPromise: Promise<void> | undefined;
  turnStartPending: boolean;
  revertOperations: Map<string, Promise<void>>;
  sourceBatchDepth: number;
  sourceDirty: boolean;
  nativeCheckPromise: Promise<void> | undefined;
  nativeHistorySignature: string | undefined;
  nativeSourceDirty: boolean;
  lastNativeCheckAt: number;
  /** Source-side checkpoint identity; independent from transport sequence numbers. */
  sourceEpoch: string;
  sourceSeq: number;
  /** Bot RPC reads can span live text patches, but not changes to the underlying history. */
  botHistoryRevision: number;
  /** 分页预处理缓存（ADR-0035 §10）。条目集变化时 invalidate。 */
  preparer: SessionSyncPreparer;
  sourceReady: boolean;
  sourceCommittedEntries: RemoteSessionEntry[];
  liveMessages: Map<string, SessionLiveMessage>;
  liveTools: Map<string, SessionLiveTool>;
};

export class CodexRuntime implements AgentBackend {
  readonly runtimeId: string;
  readonly #options: CodexRuntimeOptions;
  #server: CodexAppServer;
  /** 活跃 thread 表。codex 的 thread/resume 返回完整 turns，激活即拿到历史。 */
  readonly #generatedImages = new Map<string, string>();
  readonly #threads = new Map<string, ThreadState>();
  // Do not subsequently treat an unverified disk copy as authoritative after seeing a native boundary.
  // A positive fingerprint can only disable an unverified fallback. Unlike the
  // per-thread ordering LRU, these bounded eviction bits are never cleared.
  readonly #evictedBotAuthority = new Uint8Array(8192);
  readonly #botHistory = new Map<string, { issued: number; observed: number }>();
  readonly #taskRegistries = new WeakMap<CodexAppServer, CodexTaskRegistry>();
  readonly #taskChecks = new WeakMap<ThreadState, Promise<void>>();
  readonly #capabilitiesSignatures = new WeakMap<ThreadState, string>();
  readonly #sourcePublishTimers = new Map<ThreadState, ReturnType<typeof setTimeout>>();
  /** 审批窗口（键 = 独立生成的手机 requestId）。超时按接口对应的拒绝格式回复。 */
  readonly #approvals = new Map<string, PendingApproval & { threadId: string }>();
  readonly #observedSettings = new Map<string, RuntimePermissions>();
  readonly #effectiveSettings = new Map<string, Record<string, unknown>>();
  readonly #permissionUpdates = new Map<string, {
    selections: readonly { name: string; value: string }[];
    resolve: () => void;
    reject: (error: Error) => void;
  }>();
  readonly #permissionUnconfirmed = new Map<string, readonly { name: string; value: string }[]>();
  #started = false;
  #reloading = false;
  #reloadTask: Promise<void> | undefined;
  #stopping: Promise<void> | undefined;
  #eventSink: ((event: RuntimeEvent, threadId: string | undefined) => void) | undefined;
  /**
   * `model/list` 的缓存：app-server 的 thread 快照不带 model，只有这里能问出
   * 默认模型 id / displayName / 默认思考深度。启动时探一次（失败保持 undefined，metadata 就不带 model）。
   * 同时供 `/model`（可选模型）与 `/thinking`（该模型支持的 reasoning effort）的
   * 二级菜单选项——这两项都是 app-server 的运行时事实，不能写死在命令词表里。
   */
  #modelListCache: {
    defaultId: string | undefined;
    byId: Map<string, { provider: string; displayName: string | undefined; defaultReasoningEffort: string | undefined }>;
    /** `/model` 的备选（已滤掉 hidden）。 */
    models: RuntimeSlashCommandOption[];
    /** 模型 id → 该模型支持的 reasoning effort 选项（`/thinking` 用）。 */
    effortsByModel: Map<string, RuntimeSlashCommandOption[]>;
  } | undefined;
  #modelListInFlight: Promise<void> | undefined;
  #modelListFailedAt: number | undefined;
  #integrationCatalog = new Map<string, IntegrationCatalog>();
  /** Each TUI has a private endpoint. Its successful selection response binds
   * the current thread to that endpoint for both monitoring and close. */
  readonly #headWindows = new Set<string>();
  readonly #headWindowSeen = new Set<string>();
  readonly #terminalConnections = new Map<string, { connection: CodexTerminalConnection; expectedThreadId?: string; timer?: NodeJS.Timeout }>();
  readonly #terminalConnectionClosures = new Set<Promise<void>>();
  /** threadId → private terminal connection key. */
  readonly #windowKeyByThread = new Map<string, string>();
  readonly #desktopThreads = new Set<string>();
  readonly #desktopKnown = new Set<string>();
  readonly #desktopSuppressed = new Map<string, "active" | "idle">();
  readonly #legacyDesktopProbes = new Map<string, unknown>();
  #desktopWatcher: NodeJS.Timeout | undefined;
  #nativeWatcher: NodeJS.Timeout | undefined;
  #polling = false;
  #desktopRefreshing = false;
  #desktopRefreshPending = false;
  readonly #desktopClientProtected = new Set<string>();
  readonly #desktopClientPending = new Map<string, string>();
  readonly #desktopClientProblems = new Map<string, string>();
  #desktopClientRefresh: CodexClientRefreshCoordinator | undefined;
  #desktopClientRecovery: Promise<void> | undefined;
  #desktopClientWatcher: NodeJS.Timeout | undefined;
  #desktopClientRecovering = false;
  /** Host 自己的 thread/start|resume|fork 在途计数：>0 时收到的广播先宽限，不当成 TUI 切换。 */
  #activating = 0;
  // Unknown native homes are isolated per connection, including after a replacement.
  #catalogConnection = randomUUID();
  #watcher: NodeJS.Timeout | undefined;
  /**
   * 元数据（cwd/状态/审批）变了就喊一声：Host 借它重播 runtime.online，
   * 让手机主页面那些 Codex 卡片保持如实。在 #publishMetadataEvent 里触发。
   * 做成实例字段（而非 options）是因为 Host 在 create 之后才挂上它。
   */
  /** Awaited at actual queue execution, before turn/start can write any files. */
  beforeFileChangeTurn: ((runtimeId: string) => Promise<void>) | undefined;
  fileChangeTurnFailed: ((runtimeId: string) => Promise<void>) | undefined;
  onFileChangeEvidence: ((runtimeId: string, evidence: import("./codex-turn-file-changes.js").CodexFileChangeEvidence) => void) | undefined;
  fileChangeTurnUnconfirmed: ((runtimeId: string) => Promise<void>) | undefined;
  onMetadataChange: (() => void) | undefined;
  onCatalogChange: (() => void) | undefined;
  onArchiveChange: ((sessionId: string, archived: boolean) => void) | undefined;
  onDesktopThread: ((threadId: string) => void) | undefined;
  /**
   * app-server 子进程退出时的通知（Host 借它向手机广播 runtime.offline）。
   * 第二个参数是退出前仍活跃的 thread 目录——thread 状态已随进程消失，
   * Host 必须用这份快照逐个广播 offline。同 onMetadataChange：create 之后才挂上。
   */
  onOffline: ((reason: string, runtimes: RuntimeMetadata[]) => void) | undefined;
  readonly #toolContentReaders = new Map<string, CodexToolContentReader>();
  #toolStore: ToolContentStore | undefined;
  #toolCapture: ToolContentCapture | undefined;
  #toolHostId = "local";
  readonly #toolInventories = new Map<string, ToolInventorySource>();
  readonly #profile: SessionProfile;
  readonly #predictions: CodexComposerPredictions;
  #hotAuthRefresher: ((params: { reason: string | null; previousAccountId: string | null }) => Promise<{ accessToken: string; chatgptAccountId: string; chatgptPlanType: string | null } | null>) | undefined;

  setHotAuthRefresher(
    refresher: ((params: { reason: string | null; previousAccountId: string | null }) => Promise<{ accessToken: string; chatgptAccountId: string; chatgptPlanType: string | null } | null>) | undefined,
  ): void {
    this.#hotAuthRefresher = refresher;
  }

  get pid(): number | undefined { return this.#server.pid; }

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    if (this.#toolStore && this.#toolStore !== store) throw new Error("tool_store_already_attached");
    this.#toolStore = store; this.#toolHostId = hostId;
    this.#toolCapture ??= new ToolContentCapture(store);
  }

  #toolLocator(thread: ThreadState, toolCallId: string, part: ToolContentLocator["part"]): ToolContentLocator {
    return { projectionVersion: 1, tool: { agent: { hostId: this.#toolHostId, agentKind: this.kind,
      sessionId: this.#publicSessionId(thread.id) }, toolCallId }, part };
  }

  #toolCaptureFor(): ToolContentCapture | undefined { return this.#profile.features.toolContentOnDemand ? this.#toolCapture : undefined; }

  /** Current capture source watermark by tool part; kept separate from its stored content identity. */
  readonly #toolCaptureReadEpochs = new Map<string, { epoch: string; expiresAt: number }>();
  #toolCaptureReadKey(request: ToolContentReadRequest): string | undefined {
    return request.read === null ? undefined : JSON.stringify([toolContentLocatorId(request.locator), request.read.readId]);
  }
  #toolCaptureReadEpoch(request: ToolContentReadRequest): string | undefined {
    const now = Date.now();
    for (const [key, record] of this.#toolCaptureReadEpochs) if (record.expiresAt <= now) this.#toolCaptureReadEpochs.delete(key);
    const key = this.#toolCaptureReadKey(request);
    return key === undefined ? undefined : this.#toolCaptureReadEpochs.get(key)?.epoch;
  }
  #rememberToolCaptureRead(request: ToolContentReadRequest, epoch: string, readId: string): void {
    const now = Date.now(), key = JSON.stringify([toolContentLocatorId(request.locator), readId]);
    for (const [entry, record] of this.#toolCaptureReadEpochs) if (record.expiresAt <= now) this.#toolCaptureReadEpochs.delete(entry);
    this.#toolCaptureReadEpochs.delete(key); this.#toolCaptureReadEpochs.set(key, { epoch, expiresAt: now + 30_000 });
    while (this.#toolCaptureReadEpochs.size > 128) this.#toolCaptureReadEpochs.delete(this.#toolCaptureReadEpochs.keys().next().value!);
  }

  // ADR-0045 §1/§4：先采集到有界私有存储，再产生不含原文的 live、事件和历史投影。
  #projectToolItem(thread: ThreadState, item: Record<string, unknown>, phase: ToolSummary["phase"], turnId?: string,
    captureNotification = false): Record<string, unknown> {
    if (!this.#profile.features.toolCalls || !isToolItem(item) || item.orbisToolSummary !== undefined) return item;
    this.#noteItem(thread, item);
    const output = this.#toolLocator(thread, String(item.id), "output");
    const final = phase === "finished" || phase === "cancelled";
    const streamsOutput = item.type === "commandExecution" || item.type === "fileChange" || item.type === "mcpToolCall";
    const parts = [...codexToolContents(item)];
    const capture = captureNotification ? this.#toolCaptureFor() : undefined;
    if (capture && typeof item.id === "string") {
      if (streamsOutput && !final && !capture.has(output)) capture.replace(output, "text", "", false);
      for (const part of parts) {
        try { capture.replace(this.#toolLocator(thread, item.id, part.part), part.format, codexToolContentText(part), final); }
        catch { /* An unrepresentable part stays unavailable; it never becomes an empty successful result. */ }
      }
      if (final) capture.finish(output);
    }
    const contentSources: CodexToolProjectionContext["contentSources"] =
      this.#toolStore ? Object.fromEntries(parts.map(part => [part.part,
        { availability: "readable", readCapability: final ? "whole-source" : "range" }])) : undefined;
    // A completed row describes the source's read capability, not the state of
    // the temporary cache. For streamed-only output, the private read checks
    // availability; cache expiry or retirement cannot rewrite canonical history.
    if (contentSources && streamsOutput && !contentSources.output) {
      contentSources.output = { availability: "readable", readCapability: "range" };
    }
    const summary = codexToolSummary({ agent: output.tool.agent, phase, order: thread.itemOrder.indexOf(String(item.id)),
      ...(turnId === undefined ? {} : { turnId }), entryId: String(item.id) + ":result",
      ...(contentSources === undefined ? {} : { contentSources }) }, item);
    return { id: item.id, type: item.type, orbisToolSummary: summary };
  }
  readonly toolContents: ToolContentReader = {
    read: async (owner, request, signal) => {
      const store = this.#toolStore;
      const thread = [...this.#threads.values()].find(value => this.runtimeIdFor(value.id) === request.runtimeId);
      if (!this.#profile.features.toolContentOnDemand || !store || !thread) throw new ToolContentReadError("content_unavailable");
      if (request.locator.tool.agent.agentKind !== this.kind || request.locator.tool.agent.sessionId !== this.#publicSessionId(thread.id)) {
        throw new ToolContentReadError("scope_mismatch");
      }
      if (!thread.sourceReady) throw new ToolContentReadError("content_unavailable");
      const toolCallId = request.locator.tool.toolCallId;
      const committedEntry = thread.entries.find(entry => entry.entryId === toolCallId + ":result");
      const knownTool = committedEntry !== undefined || thread.liveTools.has(toolCallId) || thread.completedItems.has(toolCallId);
      if (!knownTool) throw new ToolContentReadError("content_unavailable");
      const committedSummary = object(object(committedEntry?.data.message).toolSummary) as unknown as ToolSummary | undefined;
      const capturedOutput = request.locator.part === "output" && committedSummary?.contents?.some(part => part.part === "output" && part.readCapability === "range");
      const pinnedCaptureEpoch = this.#toolCaptureReadEpoch(request);
      if (pinnedCaptureEpoch !== undefined && pinnedCaptureEpoch !== thread.sourceEpoch) throw new ToolContentReadError("content_version_invalid");
      if ((!committedEntry || capturedOutput) && this.#toolCapture?.has(request.locator)) {
        const epoch = thread.sourceEpoch;
        try {
          const page = await this.#toolCapture.read(owner, request, signal);
          if (!thread.sourceReady || thread.sourceEpoch !== epoch || this.#threads.get(thread.id) !== thread) throw new ToolContentReadError("content_version_invalid");
          this.#rememberToolCaptureRead(request, epoch, page.read.readId);
          return page;
        } catch (error) {
          if (request.read !== null || !(error instanceof ToolContentReadError) ||
            !["content_expired", "content_unavailable"].includes(error.reason)) throw error;
        }
      }
      await this.#toolCapture?.flush();
      let reader = this.#toolContentReaders.get(thread.id);
      if (!reader) {
        if (this.#toolContentReaders.size >= 32) throw new ToolContentReadError("busy");
        reader = CodexToolContentReader.attach({ server: this.#server, agent: request.locator.tool.agent, runtimeId: request.runtimeId, nativeThreadId: thread.id,
          source: () => ({ epoch: thread.sourceEpoch, ready: this.#threads.get(thread.id) === thread && thread.sourceReady }),
          isCommitted: id => thread.entries.some(entry => entry.entryId === id + ":result"),
        }, store);
        this.#toolContentReaders.set(thread.id, reader);
      }
      return reader.read(owner, request, signal);
    },
    cancel: async (owner, readId) => { await this.#toolStore?.cancel(owner, readId); },
  };

  constructor(options: CodexRuntimeOptions) {
    this.runtimeId = options.runtimeId ?? (isDesktopAppServer(options.server) ? CODEX_DESKTOP_RUNTIME_ID : CODEX_RUNTIME_ID);
    this.#options = options;
    this.#profile = options.profile ?? createStandardSessionProfile();
    if (options.toolContentStore) this.setToolContentStore(options.toolContentStore, "local");
    this.#eventSink = options.onEvent;
    this.#server = options.server;
    this.#predictions = new CodexComposerPredictions({
      server: {
        request: (method, params, timeoutMs, requestOptions) =>
          this.#server.request(method, params, timeoutMs, requestOptions),
      },
      canSampleTurn: (threadId, turnId) => {
        const thread = this.#threads.get(threadId);
        return (
          this.#started &&
          thread !== undefined &&
          !thread.closing &&
          !thread.stopping &&
          !thread.turnInProgress &&
          !thread.turnStartPending &&
          thread.queue.length === 0 &&
          thread.desktopSubscription !== "released" &&
          thread.lastTurn?.turnId === turnId &&
          thread.lastTurn.outcome === "completed" &&
          thread.promptSuggestion === undefined
        );
      },
      onSuggestion: (threadId, suggestion) => {
        const thread = this.#threads.get(threadId);
        if (!thread || thread.closing || thread.turnInProgress || thread.turnStartPending || thread.queue.length > 0) {
          return;
        }
        if (thread.lastTurn?.turnId !== suggestion.turnId) return;
        thread.promptSuggestion = suggestion;
        this.#publishMetadataEvent(thread);
      },
      ...(options.log === undefined ? {} : { log: options.log }),
    });
    if (isDesktopAppServer(options.server) && options.desktopRefresh !== undefined) {
      const driver = new CodexDesktopRefreshDriver({
        ...options.desktopRefresh, server: options.server,
        revision: async threadId => desktopHistoryRevision(await this.#listAllTurns(threadId)),
        localBusy: threadId => {
          const thread = this.#threads.get(threadId);
          return thread !== undefined && (thread.turnInProgress || thread.turnStartPending || thread.waitingForApproval || thread.queue.length > 0)
            || [...this.#approvals.values()].some(a => a.threadId === threadId);
        },
        isSubscribed: threadId => {
          const thread = this.#threads.get(threadId);
          return thread !== undefined && thread.desktopSubscription !== "released";
        },
        protect: threadId => { this.#desktopClientProtected.add(threadId); },
        restored: (threadId, snapshot) => {
          const thread = this.#threads.get(threadId);
          if (thread !== undefined) {
            if (typeof snapshot.path === "string") thread.rolloutPath = snapshot.path;
            else delete thread.rolloutPath;
            this.#desktopSuppressed.delete(threadId);
          }
        },
      });
      this.#desktopClientRefresh = new CodexClientRefreshCoordinator(new FileCodexRefreshJournal(options.desktopRefresh.journalDirectory), driver);
    }
    this.#attachServer(options.server);
  }

  #attachServer(server: CodexAppServer): void {
    this.#predictions.resetServerSupport();
    const options = { ...this.#options, server };
    let exited = false;
    options.server.onNotification = (method: string, params: unknown) => {
      if (exited || this.#server !== server) return;
      void this.#handleNotification(method, params).catch((error: unknown) => {
        options.log?.(`处理 app-server 通知 ${method} 失败：${describeError(error)}`);
      });
    };
    options.server.onServerRequest = (request: CodexServerRequest) => {
      if (exited || this.#server !== server) return;
      this.#handleServerRequest(request);
    };
    options.server.onDiagnostic = (message) => {
      if (exited || this.#server !== server) return;
      for (const thread of this.#threads.values()) {
        if (thread.turnInProgress) this.#sandboxProblem(thread, message);
      }
    };
    options.server.onExit = (code: number | null) => {
      if (exited || this.#server !== server) return;
      exited = true;
      // 子进程意外退出：取消设备侧进行中的审批和未确认提交，排队
      // 消息与 thread 状态一并作废（内存 thread 已随进程消失）。offline 广播需要
      // 退出前的目录快照，所以在清空之前取好交给上层。
      // stop() has already set #started=false. Capture the bindings directly so an
      // intentional shutdown still invalidates every session in the Host model.
      const runtimes = [...this.#threads.values()].map(thread => this.threadMetadata(thread));
      for (const [requestId, approval] of this.#approvals) {
        clearTimeout(approval.timer);
        this.#emit(approval.threadId, { type: "interaction.cancelled", requestId, reason: "disconnected" });
        for (const commandId of approval.submitted?.commandIds ?? []) {
          this.#commandResult(approval.threadId, commandId, false, "Codex 已断开，回答结果未确认", "unconfirmed");
        }
      }
      this.#approvals.clear();
      const disconnectedManaged: Array<{ cb: ((reason: string) => void) | undefined }> = [];
      for (const thread of this.#threads.values()) {
        clearTimeout(thread.compactStartTimer);
        if (thread.managedTurn) {
          const mt = thread.managedTurn;
          delete thread.managedTurn;
          this.#finishManagedTurn(thread, mt, { ok: false, outcome: "error", text: mt.assistantTexts.join("\n\n"), errorMessage: "Codex 已断开" }, false);
        }
        for (const item of thread.queue.splice(0)) {
          if (!item.silentUserBubble) {
            this.#queueEvent(thread, { type: "message.queued", queueId: item.messageId,
              text: item.text, delivery: item.delivery, state: "rejected", error: "Codex 已断开，消息尚未提交" });
          }
          const receipt = thread.managedReceipts?.get(item.messageId);
          if (receipt) receipt.status = "failure";
          item.managedTurn?.settle({ ok: false, outcome: "error", text: "", errorMessage: "Codex 已断开，消息尚未提交" });
        }
        if (thread.managedCallbacks?.onDisconnect) {
          disconnectedManaged.push({ cb: thread.managedCallbacks.onDisconnect });
        }
        this.#setCompaction(thread, "unavailable");
        thread.asyncInputs.close("disconnected");
        this.#emit(thread.id, { type: "execution.tasks", tasks: thread.tasks.stale() });
      }
      for (const pending of this.#permissionUpdates.values()) pending.reject(new Error("Codex 已断开，无法确认权限设置"));
      this.#permissionUpdates.clear();
      this.#permissionUnconfirmed.clear();
      this.#effectiveSettings.clear();
      this.#observedSettings.clear();
      for (const timer of this.#sourcePublishTimers.values()) clearTimeout(timer);
      this.#sourcePublishTimers.clear();
      for (const reader of this.#toolContentReaders.values()) void reader.dispose();
      this.#toolContentReaders.clear();
      for (const thread of this.#threads.values()) this.#toolCapture?.invalidate(this.#publicSessionId(thread.id));
      this.#toolCaptureReadEpochs.clear();
      this.#toolInventories.clear();
      this.#predictions.reset();
      this.#threads.clear();
      this.#generatedImages.clear();
      this.#headWindows.clear();
      this.#headWindowSeen.clear();
      this.#windowKeyByThread.clear();
      for (const key of this.#terminalConnections.keys()) this.#releaseTerminalConnection(key);
      this.#stopHeadWatcher();
      if (this.#desktopWatcher !== undefined) clearInterval(this.#desktopWatcher);
      this.#desktopWatcher = undefined;
      if (this.#nativeWatcher !== undefined) clearInterval(this.#nativeWatcher);
      this.#nativeWatcher = undefined;
      if (this.#desktopClientWatcher !== undefined) clearInterval(this.#desktopClientWatcher);
      this.#desktopClientWatcher = undefined;
      this.#modelListInFlight = undefined;
      this.#desktopThreads.clear();
      this.#desktopSuppressed.clear();
      this.#legacyDesktopProbes.clear();
      this.#desktopRefreshPending = false;
      this.#started = false;
      const reason = `codex app-server 已退出（code=${code ?? "signal"}）`;
      options.log?.(reason);
      for (const item of disconnectedManaged) {
        try { item.cb?.(reason); } catch { /* ignore managed disconnect listener errors */ }
      }
      this.onOffline?.(reason, runtimes);
    };
  }

  get handlesRequests(): boolean {
    return this.#started;
  }

  get isReloading(): boolean {
    return this.#reloading;
  }

  get appServer(): CodexAppServer {
    return this.#server;
  }

  assertProviderSwitchReady(): void {
    if (isDesktopAppServer(this.#server)) {
      throw new Error("Codex Desktop 正在使用共享后端；请先结束 Desktop 连接，再切换供应商，避免更改运行中的配置");
    }
    if (this.#activating > 0 || this.#permissionUpdates.size > 0 || [...this.#threads.values()].some(thread => this.#statusOf(thread) !== "idle" || thread.queue.length > 0)) {
      throw new Error("Codex 正在工作或等待审批，请结束当前任务后切换供应商");
    }
  }

  /**
   * Hot-swaps official ChatGPT OAuth or API-key credentials in-process inside the live
   * `codex app-server` (including `Codex Desktop`'s shared app-server) without stopping
   * any process, disconnecting attached TUIs, or closing active threads.
   */
  async applyHotAuth(auth: CodexHotAuth): Promise<boolean> {
    this.#modelListCache = undefined;
    this.#modelListInFlight = undefined;
    this.#modelListFailedAt = undefined;
    if (this.#stopping) return false;
    if (!this.#started) return true;
    await this.#server.request("account/login/start", auth, 10_000);
    void this.#loadModelList().catch(() => undefined);
    return true;
  }

  reloadProviderConfiguration(current = (): boolean => true): Promise<void> {
    const previous = this.#reloadTask ?? Promise.resolve();
    const run = previous.then(() => this.#reloadProviderConfigurationOnce(current));
    const tracked: Promise<void> = run.then(
      () => {
        if (this.#reloadTask === tracked) this.#reloadTask = undefined;
      },
      () => {
        if (this.#reloadTask === tracked) this.#reloadTask = undefined;
      },
    );
    this.#reloadTask = tracked;
    return run;
  }

  async #reloadProviderConfigurationOnce(current: () => boolean): Promise<void> {
    this.#modelListCache = undefined;
    this.#modelListInFlight = undefined;
    this.#modelListFailedAt = undefined;
    if (!this.#started || !current() || this.#stopping || isDesktopAppServer(this.#server) || this.#activating > 0
      || this.#permissionUpdates.size > 0 || this.#terminalConnections.size > 0
      || [...this.#threads.values()].some(thread => this.#statusOf(thread) !== "idle" || thread.queue.length > 0)) {
      return;
    }
    const old = this.#server;
    this.#reloading = true;
    try {
      await old.stop();
      old.onExit?.(0);
      if (!current() || this.#stopping || old !== this.#server) {
        return;
      }
      let server: CodexAppServer;
      try {
        server = await CodexAppServer.create({
          ...(this.#options.log ? { log: this.#options.log } : {}),
          ...(this.#options.onUnexpectedServerExit ? { onExit: () => this.#options.onUnexpectedServerExit?.() } : {}),
        });
      } catch (error) {
        this.#reloading = false;
        if (!this.#stopping && current()) this.#options.onUnexpectedServerExit?.();
        throw error;
      }
      if (!current() || this.#stopping || old !== this.#server) {
        await server.stop();
        return;
      }
      this.#server = server;
      this.#catalogConnection = randomUUID();
      this.#attachServer(server);
      this.markStarted();
    } finally {
      this.#reloading = false;
    }
  }

  isIdleForReload(): boolean {
    return !isDesktopAppServer(this.#server)
      && this.#activating === 0
      && this.#permissionUpdates.size === 0
      && this.#terminalConnections.size === 0
      && ![...this.#threads.values()].some(thread =>
        this.#statusOf(thread) !== "idle" || thread.queue.length > 0 || hasActiveAgentTasks(thread.tasks.snapshot()));
  }

  stop(): Promise<void> {
    return this.#stopping ??= this.#stop();
  }

  async #stop(): Promise<void> {
    this.#started = false;
    this.#predictions.stop();
    if (this.#desktopWatcher !== undefined) clearInterval(this.#desktopWatcher);
    this.#desktopWatcher = undefined;
    if (this.#nativeWatcher !== undefined) clearInterval(this.#nativeWatcher);
    this.#nativeWatcher = undefined;
    if (this.#desktopClientWatcher !== undefined) clearInterval(this.#desktopClientWatcher);
    this.#desktopClientWatcher = undefined;
    await Promise.all([this.#server.stop(), this.#toolCapture?.dispose()]);
    this.#toolCapture = undefined;
    this.#toolInventories.clear(); this.#toolCaptureReadEpochs.clear();
    this.#server.onExit?.(0);
    await Promise.all(this.#terminalConnectionClosures);
  }

  setPredictionInterest(threadId: string, interested: boolean): void {
    this.#predictions.setInterest(threadId, interested);
  }

  syncPredictionInterests(interestedRuntimeIds: ReadonlySet<string>, allInterested = false): void {
    const interestedThreadIds = new Set<string>();
    for (const thread of this.#threads.values()) {
      if (allInterested || interestedRuntimeIds.has(this.runtimeIdFor(thread.id))) {
        interestedThreadIds.add(thread.id);
      }
    }
    this.#predictions.syncInterests(interestedThreadIds);
  }

  #clearPromptSuggestion(thread: ThreadState, publish = false): void {
    this.#predictions.handleTurnStartedOrUserActivity(thread.id);
    if (thread.promptSuggestion !== undefined) {
      delete thread.promptSuggestion;
      if (publish) this.#publishMetadataEvent(thread);
    }
  }

  /** 是否挂着活跃 thread：Host 的进程目录只在这时收录 Codex（§8.1）。 */
  get hasActiveThread(): boolean {
    return this.#threads.size > 0;
  }

  /** 某 thread 的对外 runtimeId（每个活跃 thread 一条独立进程卡；托管会话映射为固定 publicRuntimeId）。 */
  runtimeIdFor(threadId: string): string {
    return this.#profile.publicRuntimeId ?? `${this.runtimeId}:${threadId}`;
  }

  generatedImagePath(runtimeId: string, itemId: string): string | undefined {
    return this.#generatedImages.get(JSON.stringify([runtimeId, itemId]));
  }

  #publicSessionId(threadId: string): string {
    if (this.#profile.publicRuntimeId) return this.#profile.publicRuntimeId;
    return isDesktopAppServer(this.#server) ? `${CODEX_DESKTOP_RUNTIME_ID}:${threadId}` : threadId;
  }

  seedDesktopThreads(ids: Iterable<string>): void {
    for (const id of ids) this.#desktopKnown.add(id);
  }

  #rememberDesktopThread(id: string): void {
    if (!isDesktopAppServer(this.#server) || this.#desktopKnown.has(id)) return;
    this.#desktopKnown.add(id);
    this.onDesktopThread?.(id);
  }

  #nativeSessionId(sessionId: string): string {
    return isDesktopAppServer(this.#server) ? sessionId.slice(CODEX_DESKTOP_RUNTIME_ID.length + 1) : sessionId;
  }

  nativeHistoryId(sessionId: string): string { return this.#nativeSessionId(sessionId); }

  /** 新建 ThreadState（三处构造点共用，避免漏字段）。 */
  #newThreadState(id: string, cwd: string, overrides?: Partial<Pick<ThreadState, "name" | "model" | "effort" | "spawnMode">>): ThreadState {
    return {
      id,
      cwd,
      name: overrides?.name,
      spawnMode: overrides?.spawnMode ?? (isDesktopAppServer(this.#server) ? "headless" : "tui"),
      entries: [],
      itemOrder: [],
      committedItemCount: 0,
      completedItems: new Map(),
      entryTurns: new Map(),
      turnOrder: [],
      turnInProgress: false,
      turnId: undefined,
      turnStartedAt: undefined,
      lastTurn: undefined,
      streamingMessageId: undefined,
      queue: [],
      queueResults: new Map(),
      pendingStops: new Map(),
      observedPhoneMessages: new Set(),
      persistedMessageMappings: [],
      toolNames: new Map(),
      model: overrides?.model,
      modelProvider: undefined,
      effort: overrides?.effort,
      contextUsage: undefined,
      modelId: undefined,
      modelName: undefined,
      permissions: this.#observedSettings.get(id),
      approvalItems: new Map(),
      asyncInputs: new CodexAsyncInputs(this.runtimeIdFor(id), event => this.#emit(id, event)),
      tasks: new CodexAgentTasks(id),
      lastError: undefined,
      activity: { type: "execution.activity", retry: "unavailable", compaction: "unavailable" },
      settledCompactions: new Set(),
      notifications: new NotificationSource(randomUUID(), this.#publicSessionId(id), event => this.#emit(id, event)),
      sandboxGeneration: 0,
      waitingForApproval: false,
      reconcileGeneration: 0,
      reconcilePromise: undefined,
      reconcileNotifications: new CodexNotificationBuffer(),
      reconcileDraining: false,
      retiredTurnIds: new Set(),
      retiredItemIds: new Set(),
      nativeMutationPromise: undefined,
      turnStartPending: false,
      revertOperations: new Map(),
      sourceBatchDepth: 0,
      sourceDirty: false,
      nativeCheckPromise: undefined,
      nativeHistorySignature: undefined,
      nativeSourceDirty: false,
      lastNativeCheckAt: Date.now(),
      sourceEpoch: randomUUID(),
      sourceSeq: 0,
      botHistoryRevision: 0,
      preparer: new SessionSyncPreparer(),
      sourceReady: false,
      sourceCommittedEntries: [],
      liveMessages: new Map(),
      liveTools: new Map(),
    };
  }

  #rememberSettings(id: string, result: Record<string, unknown>): void {
    // start/resume/fork can return the entire conversation alongside the settings.
    const settings = { ...result };
    delete settings.thread;
    this.#effectiveSettings.set(id, settings);
  }

  /**
   * model / effort 用于下一次 turn/start，native* 只记录源端观测基线（ADR-0061）。
   * 权限通知、resume 和首次订阅可能重复旧原生值，不能因此撤销 App 已选的覆盖。
   * 原生体现所选值，或相对已知基线发生变化，才交还对应字段；两字段独立处理。
   * Codex 0.166.0 首次输入前线程未物化，Host resume 会失败；此时 settings/update
   * 虽可返回成功，未订阅的 Host 仍收不到确认通知，不能强制走该更新路径。
   */
  #applyNativeSettings(thread: ThreadState, value: unknown): void {
    const settings = object(value);
    thread.permissionSettingsRevision = (thread.permissionSettingsRevision ?? 0) + 1;
    const uncertain = this.#permissionUnconfirmed.get(thread.id);
    if (uncertain && uncertain.every((item) => codexPermissionSelectionMatches(settings, item.name, item.value))) {
      this.#permissionUnconfirmed.delete(thread.id);
      this.#scheduleQueue(thread);
    }
    const model = settings.model;
    if (typeof model === "string" && model.length > 0) {
      if (model === thread.modelOverride || thread.nativeModel !== undefined && model !== thread.nativeModel) {
        delete thread.modelOverride;
      }
      thread.nativeModel = model;
      thread.model = thread.modelOverride ?? model;
    }
    const provider = settings.modelProvider;
    if (typeof provider === "string" && provider.length > 0) thread.modelProvider = provider;
    const effort = settings.effort !== undefined ? settings.effort : settings.reasoningEffort;
    if (typeof effort === "string" || effort === null) {
      if (effort === thread.effortOverride || thread.nativeEffort !== undefined && effort !== thread.nativeEffort) {
        delete thread.effortOverride;
      }
      thread.nativeEffort = effort;
      thread.effort = thread.effortOverride ?? effort ?? undefined;
    }
  }

  /** 单个 thread 的 runtime 元数据。 */
  threadMetadata(thread: ThreadState): RuntimeMetadata {
    const model = this.#modelInfoFor(thread);
    const thinkingLevel = thread.effort ?? (
      model === undefined ? undefined : this.#modelListCache?.byId.get(model.id)?.defaultReasoningEffort
    );
    const contextUsage = thread.contextUsage === undefined ? undefined : {
      tokens: Math.round(thread.contextUsage.tokens),
      contextWindow: Math.round(thread.contextUsage.window),
      percent: thread.contextUsage.window > 0
        ? (thread.contextUsage.tokens / thread.contextUsage.window) * 100
        : null,
    };
    const raw: RuntimeMetadata = {
      runtimeId: this.runtimeIdFor(thread.id),
      name: "Codex",
      cwd: thread.cwd,
      hostname: localHostname(),
      status: this.#statusOf(thread),
      sessionId: this.#publicSessionId(thread.id),
      ...(thread.name === undefined ? {} : { sessionName: thread.name }),
      sessionGraphSync: true,
      sessionLeafId: thread.entries.at(-1)?.entryId ?? null,
      ...(model === undefined ? {} : { model }),
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      currentTurnConfiguration: this.#currentTurnConfiguration(thread),
      ...(contextUsage === undefined ? {} : { contextUsage }),
      permissions: thread.permissions ?? { sandbox: "unknown", approvalPolicy: "unknown" },
      permissionManagement: codexPermissionManagement(thread.permissions, this.#permissionUnconfirmed.has(thread.id)
        ? "权限设置尚未确认，请稍后重试"
        : this.#permissionUpdates.has(thread.id) || thread.permissionWritePromise !== undefined || thread.sessionChanging === true || this.#desktopClientProtected.has(thread.id)),
      ...(thread.promptSuggestion === undefined ? {} : { promptSuggestion: thread.promptSuggestion }),
    };
    return applySessionMetadataPolicy(raw, this.#profile);
  }

  #currentTurnConfiguration(thread: ThreadState): TurnConfiguration | null {
    if (!thread.turnInProgress || !thread.turnId) return null;
    const current = thread.currentTurnConfiguration?.turnId === thread.turnId
      ? thread.currentTurnConfiguration : { turnId: thread.turnId };
    const name = current.model && this.#modelListCache?.byId.get(current.model.id)?.displayName;
    return name ? { ...current, model: { ...current.model!, name } } : current;
  }

  #refreshTurnConfiguration(thread: ThreadState): void {
    const turnId = thread.turnId;
    const path = thread.rolloutPath;
    const current = this.#currentTurnConfiguration(thread);
    if (!current || !turnId || !path || thread.configurationReadPromise || thread.configurationReroutedTurn === turnId
      || current.model && Object.hasOwn(current, "thinkingLevel")
      || Date.now() - (thread.configurationReadAt ?? 0) < 1_000) return;
    thread.configurationReadAt = Date.now();
    thread.configurationReadPromise = readCodexTurnConfiguration(path, thread.id, turnId).then(observed => {
      if (!observed || this.#threads.get(thread.id) !== thread || !thread.turnInProgress
        || thread.turnId !== turnId || thread.rolloutPath !== path || thread.configurationReroutedTurn === turnId) return;
      thread.currentTurnConfiguration = observed;
      this.#publishMetadataEvent(thread);
    }).catch(() => { /* Native context may not be flushed yet; retain unknown and retry on reconciliation. */ })
      .finally(() => {
        delete thread.configurationReadPromise;
        if (thread.turnId !== turnId) this.#refreshTurnConfiguration(thread);
      });
  }

  /**
   * 这个 thread 的模型信息。优先使用 thread/start|resume 返回的会话模型；
   * 没有显式模型时才回退到 app-server 的默认模型。
   * displayName 优先（"GPT-5.5" 比美化过的 id 更准），没有就交给 APP 美化 id。
   */
  #modelInfoFor(thread: ThreadState): RuntimeModelInfo | undefined {
    const id = thread.model ?? this.#modelListCache?.defaultId;
    if (id === undefined) return undefined;
    const cached = this.#modelListCache?.byId.get(id);
    return {
      provider: thread.modelProvider ?? cached?.provider ?? "openai",
      id,
      ...(cached?.displayName === undefined ? {} : { name: cached.displayName }),
    };
  }

  /** 进程目录条目：每个挂着活跃 thread 的会话一条进程（空壳不进目录，§8.1）。 */
  directoryEntries(): RuntimeMetadata[] {
    if (!this.#started) return [];
    return [...this.#threads.values()].map((thread) => this.threadMetadata(thread));
  }

  /** Register one terminal endpoint before the official TUI selects its first thread. */
  async prepareTerminalLaunch(cwd: string): Promise<{ endpoint: string; command: string; prefixArgs: readonly string[] }> {
    if (!this.#started) throw new Error("Codex 后端尚未就绪");
    const endpoint = this.#server.endpoint;
    const command = this.#server.codexCommand;
    if (endpoint === undefined || command === undefined) throw new Error("Codex remote 端点不可用");
    await prepareCodexWorkspace(this.#server, cwd);
    const { key, connection } = await this.#createTerminalConnection();
    const timer = setTimeout(() => {
      if (this.#terminalConnections.get(key)?.timer === timer) this.#releaseTerminalConnection(key);
    }, TERMINAL_LAUNCH_TTL_MS);
    timer.unref?.();
    this.#terminalConnections.get(key)!.timer = timer;
    this.#options.log?.(`已登记 Codex 终端启动（cwd=${cwd}）`);
    // Keep the TUI's project directory; the endpoint, rather than cwd, identifies its window.
    return { endpoint: connection.endpoint, command: command.command, prefixArgs: [...command.prefixArgs, "-C", cwd] };
  }

  async #createTerminalConnection(expectedThreadId?: string): Promise<{ key: string; connection: CodexTerminalConnection }> {
    const upstreamEndpoint = this.#server.endpoint;
    if (upstreamEndpoint === undefined) throw new Error("Codex remote 端点不可用");
    const key = `terminal:${randomUUID()}`;
    const server = this.#server;
    const connection = await (this.#options.createTerminalConnection ?? createCodexTerminalConnection)({
      upstreamEndpoint,
      onThread: snapshot => {
        const window = this.#terminalConnections.get(key);
        if (!window || this.#server !== server || !this.#started) return;
        clearTimeout(window.timer); delete window.timer;
        this.#headWindowSeen.add(key);
        this.#startHeadWatcher();
        // Bind synchronously before history I/O. A later real selection can then
        // invalidate an earlier hydration without waiting for its native reply.
        void this.#adoptTerminalSelection(key, snapshot).catch(error => {
          this.#options.log?.(`接入 Codex 终端会话失败：${describeError(error)}`);
        });
      },
    });
    if (!this.#started || this.#server !== server) { await connection.close(); throw new Error("Codex 后端已断开"); }
    this.#terminalConnections.set(key, { connection, ...(expectedThreadId === undefined ? {} : { expectedThreadId }) });
    return { key, connection };
  }

  #releaseTerminalConnection(key: string): void {
    const window = this.#terminalConnections.get(key);
    if (!window) return;
    this.#terminalConnections.delete(key);
    clearTimeout(window.timer);
    const closing = window.connection.close().catch(error => this.#options.log?.(`关闭 Codex 终端连接失败：${describeError(error)}`));
    this.#terminalConnectionClosures.add(closing);
    void closing.finally(() => this.#terminalConnectionClosures.delete(closing));
  }

  /** 标记已就绪（host-service 在 server 握手成功后调用）。 */
  markStarted(): void {
    this.#started = true;
    this.#modelListFailedAt = undefined;
    if (this.#desktopClientRefresh !== undefined && this.#desktopClientRecovery === undefined) {
      this.#desktopClientRecovery = this.#initializeDesktopRefreshRecovery().catch(error => {
        this.#options.log?.(`Codex 桌面刷新恢复记录无法读取：${describeError(error)}`);
        // Do not enable fresh lifecycle mutations over a corrupt/ambiguous journal.
        this.#desktopClientRefresh = undefined;
      });
      this.#desktopClientWatcher = setInterval(() => { void this.#recoverDesktopClients().catch(error => {
        this.#options.log?.(`Codex 桌面刷新恢复失败：${describeError(error)}`);
      }); }, 2_000);
      this.#desktopClientWatcher.unref?.();
    }
    if (this.#nativeWatcher === undefined) {
      this.#nativeWatcher = setInterval(async () => {
        // Don't materialize several histories at once on the same app-server.
        if (this.#polling) return;
        this.#polling = true;
        try {
          for (const thread of this.#threads.values()) {
            if (!this.#started) break;
            await this.#pollNativeSource(thread).catch(() => undefined);
          }
        } finally { this.#polling = false; }
      }, 15_000);
      this.#nativeWatcher.unref?.();
    }
    void this.#loadModelList().catch(() => undefined);
    if (isDesktopAppServer(this.#server) && this.#desktopWatcher === undefined) {
      void this.#refreshDesktopThreads().catch(error => this.#options.log?.(`Codex 桌面会话发现失败：${describeError(error)}`));
      this.#desktopWatcher = setInterval(() => {
        void this.#refreshDesktopThreads().catch(error => this.#options.log?.(`Codex 桌面会话发现失败：${describeError(error)}`));
      }, 2_000);
      this.#desktopWatcher.unref();
    }
  }

  async #refreshDesktopThreads(): Promise<void> {
    await this.#desktopClientRecovery;
    if (!this.#started || !isDesktopAppServer(this.#server)) return;
    if (this.#desktopRefreshing) {
      this.#desktopRefreshPending = true;
      return;
    }
    this.#desktopRefreshing = true;
    try {
      // An App activation can finish while loaded/list is in flight. Do not
      // detach a thread that did not exist when this snapshot was requested.
      const previouslyAttached = new Map([...this.#desktopThreads].map(id => [id, this.#threads.get(id)]));
      const result = object(await this.#server.request("thread/loaded/list", {}));
      if (!this.#started) return;
      if (!Array.isArray(result.data)) throw new Error("thread/loaded/list 响应缺少 data");
      const loaded = new Set(result.data.filter((id): id is string => typeof id === "string"));
      for (const id of this.#desktopSuppressed.keys()) {
        if (!loaded.has(id)) this.#desktopSuppressed.delete(id);
      }
      for (const id of this.#legacyDesktopProbes.keys()) if (!loaded.has(id)) this.#legacyDesktopProbes.delete(id);
      for (const [id, thread] of previouslyAttached) {
        if (this.#threads.get(id) === thread && !loaded.has(id) && !this.#desktopClientProtected.has(id)) {
          this.#deactivateThread(id, "Codex 桌面会话已卸载");
        }
      }
      const children: Record<string, unknown>[] = [];
      const idleCandidates: Array<[string, Record<string, unknown>]> = [];
      for (const id of loaded) {
        if (this.#desktopClientProtected.has(id)) continue;
        const attached = this.#threads.get(id);
        if (attached && !attached.tuiAttachPending && attached.desktopSubscription !== "released") {
          if (attached.desktopSubscription === "passive") this.#releaseDesktopSubscription(attached);
          continue;
        }
        let snapshot: Record<string, unknown>;
        try {
          const result = object(await this.#server.request("thread/read", { threadId: id, includeTurns: false }, 5_000));
          snapshot = object(result.thread);
        } catch { continue; } // A thread may close between loaded/list and read.
        if (!this.#started) return;
        if (snapshot.id !== id) continue;
        if (isCodexSubagentSource(snapshot.source, snapshot.parentThreadId)) { children.push(snapshot); continue; }
        if (snapshot.ephemeral === true || typeof snapshot.cwd !== "string"
          || (typeof snapshot.path === "string" && snapshot.path.split(/[\\/]/).includes("archived_sessions"))) continue;
        const status = object(snapshot.status);
        if (status.type !== "active" && status.type !== "idle") continue;
        // The explicit launch/resume/fork path owns its in-flight native thread.
        if (this.#activating > 0) continue;
        const suppressed = this.#desktopSuppressed.get(id);
        if (suppressed !== undefined) {
          if (status.type === "idle") this.#desktopSuppressed.set(id, "idle");
          if (status.type !== "active" || suppressed !== "idle") continue;
          this.#desktopSuppressed.delete(id);
        }
        if (attached?.desktopSubscription === "released" && this.#threads.get(id) === attached) {
          const name = codexObservedThreadName(snapshot) ?? attached.name;
          if (attached.name !== name || attached.cwd !== snapshot.cwd) {
            attached.cwd = snapshot.cwd;
            if (name !== undefined) attached.name = name;
            this.#publishMetadataEvent(attached);
            this.onCatalogChange?.();
          }
          if (status.type === "idle") continue;
        }
        if (status.type === "idle" && !this.#threads.has(id)) idleCandidates.push([id, snapshot]);
        else await this.#adoptDesktopThread(id, snapshot);
      }
      if (idleCandidates.length > 0) {
        const listed = await this.#listedDesktopThreads();
        for (const [id, snapshot] of idleCandidates) {
          if (!this.#started) return;
          if (this.#threads.has(id) || this.#desktopSuppressed.has(id) || this.#desktopClientProtected.has(id)) continue;
          // A loaded desktop draft (even one with a rollout path) is not yet a
          // conversation. A catalog hit or a real turn qualifies the same ID,
          // regardless of whether Desktop reuses it or creates a second thread.
          if (!listed.has(id) && !await this.#desktopThreadHasTurn(id, snapshot.updatedAt)) continue;
          if (!this.#started) return;
          if (this.#activating === 0 && !this.#threads.has(id) && !this.#desktopSuppressed.has(id)
            && !this.#desktopClientProtected.has(id)) await this.#adoptDesktopThread(id, snapshot);
        }
      }
      // loaded/list can place a nested child before its root. Adopt roots first, then
      // resolve only proven ancestry; missing/unloaded children never clear tasks.
      let pending = children;
      while (pending.length) {
        const remaining: Record<string, unknown>[] = [];
        for (const child of pending) {
          this.#observeChildNotification("thread/started", { thread: child });
          if (![...this.#threads.values()].some(root => typeof child.id === "string" && root.tasks.has(child.id))) remaining.push(child);
        }
        if (remaining.length === pending.length) break;
        pending = remaining;
      }
    } finally {
      this.#desktopRefreshing = false;
      if (this.#desktopRefreshPending && this.#started) {
        this.#desktopRefreshPending = false;
        void this.#refreshDesktopThreads().catch(error => this.#options.log?.(`Codex 桌面会话发现失败：${describeError(error)}`));
      }
    }
  }

  async #listedDesktopThreads(): Promise<Set<string>> {
    try {
      const page = object(await this.#server.request("thread/list", { limit: 200, modelProviders: [] }, 5_000));
      return new Set(Array.isArray(page.data) ? page.data.flatMap(value => {
        const thread = object(value);
        return typeof thread.id === "string" && thread.ephemeral !== true
          && !isCodexSubagentSource(thread.source, thread.parentThreadId) ? [thread.id] : [];
      }) : []);
    } catch {
      // A failed or partial catalog is not proof that the thread is empty.
      return new Set();
    }
  }

  async #desktopThreadHasTurn(id: string, updatedAt: unknown): Promise<boolean> {
    if (this.#legacyDesktopProbes.has(id) && this.#legacyDesktopProbes.get(id) === updatedAt) return false;
    try {
      const page = object(await this.#server.request("thread/turns/list", {
        threadId: id, itemsView: "summary", sortDirection: "asc", limit: 1,
      }, 5_000));
      return Array.isArray(page.data) && page.data.some(turn => typeof object(turn).id === "string");
    } catch (error) {
      if (!/code=-32601|method not found|unknown (?:rpc )?method/iu.test(describeError(error))) return false;
      try {
        const result = object(await this.#server.request("thread/read", { threadId: id, includeTurns: true }, 5_000,
          { maxResponseBytes: 4 * 1024 * 1024 }));
        const thread = object(result.thread);
        if (thread.id === id && Array.isArray(thread.turns) && thread.turns.some(turn => typeof object(turn).id === "string")) return true;
      } catch { /* A failed legacy probe can retry when the revision changes. */ }
      // Adoption may be deferred by an activation. Only cache negative probes.
      this.#legacyDesktopProbes.set(id, updatedAt);
      return false;
    }
  }

  // loaded/list includes our own subscriptions. Keep the card while Desktop has
  // it loaded, but let the native idle scheduler release the last writer.
  #releaseDesktopSubscription(thread: ThreadState): void {
    if (this.#activating || thread.tuiAttachPromise || thread.nativeMutationPromise || thread.turnId || thread.queue.length
      || !canDispatchMessage({ ...this.#inputState(thread), reconciling: !!thread.reconcilePromise })
      || [...this.#approvals.values()].some(a => a.threadId === thread.id)) return;
    this.#predictions.cancelInFlight(thread.id);
    thread.desktopSubscription = "released";
    thread.desktopRelease = this.#server.request("thread/unsubscribe", { threadId: thread.id }).then(() => {}, error => {
      if (thread.desktopSubscription === "released") thread.desktopSubscription = "passive";
      this.#options.log?.(`Codex 桌面会话解除订阅失败：${describeError(error)}`);
    }).finally(() => { delete thread.desktopRelease; });
  }

  #needsDesktopResume(thread: ThreadState): boolean {
    return thread.desktopSubscription === "released" || thread.tuiAttachPending === true && isDesktopAppServer(this.#server);
  }

  async #resumeDesktopSubscription(thread: ThreadState): Promise<void> {
    if (thread.desktopSubscription === "released") {
      thread.desktopSubscription = "passive";
      thread.tuiAttachPending = true;
    }
    await this.#attachTuiThread(thread);
    if (this.#threads.get(thread.id) !== thread || thread.tuiAttachPending) throw new Error("Codex 桌面会话尚未接入");
  }

  /** Unified catalog activation can reuse an online card without calling activateNative. */
  async retainDesktopSubscription(threadId: string): Promise<void> {
    const thread = this.#threads.get(threadId);
    if (!thread || !isDesktopAppServer(this.#server)) return;
    // Claim the card before yielding, even while the previous unsubscribe is in flight.
    const previous = thread.desktopSubscription;
    const previousPending = thread.tuiAttachPending === true;
    delete thread.desktopSubscription;
    if (previous === "released") thread.tuiAttachPending = true;
    if (!thread.tuiAttachPending) return;
    try { await this.#resumeDesktopSubscription(thread); }
    catch (error) {
      if (this.#threads.get(thread.id) === thread && previous) {
        thread.desktopSubscription = previous;
        if (previous === "released") thread.tuiAttachPending = previousPending;
      }
      throw error;
    }
  }

  async #adoptDesktopThread(id: string, snapshot: Record<string, unknown>): Promise<void> {
    if (isCodexSubagentSource(snapshot.source, snapshot.parentThreadId)) {
      this.#options.log?.(`忽略 Codex 子代理线程：${id}`);
      return;
    }
    this.#legacyDesktopProbes.delete(id);
    const existing = this.#threads.get(id);
    if (existing) {
      if (existing.desktopSubscription === "released") await this.#resumeDesktopSubscription(existing);
      else if (existing.tuiAttachPending) await this.#attachTuiThread(existing);
      return;
    }
    const cwd = snapshot.cwd;
    if (typeof cwd !== "string") return;
    const thread = this.#newThreadState(id, cwd, { name: codexObservedThreadName(snapshot) });
    thread.desktopSubscription = "passive";
    this.#threads.set(id, thread);
    this.#desktopThreads.add(id);
    this.#rememberDesktopThread(id);
    await this.#initializeTuiThread(thread, snapshot);
    if (this.#threads.get(id) === thread) this.onCatalogChange?.();
    this.#options.log?.(`Codex 桌面会话已接入：thread=${id}`);
  }

  /**
   * 启动时探一次 `model/list`，缓存默认模型 id 与 displayName。app-server 的 thread
   * 快照不带 model，`thread/list` 也只有 modelProvider——离开这份缓存就没法告诉手机
   * 「你正在用哪个模型」。失败静默（metadata 就不带 model，APP 自然降级）。
   */
  #loadModelList(): Promise<void> {
    if (this.#modelListInFlight) return this.#modelListInFlight;
    if (
      this.#modelListCache === undefined &&
      this.#modelListFailedAt !== undefined &&
      Date.now() - this.#modelListFailedAt < MODEL_LIST_FAILURE_COOLDOWN_MS
    ) {
      return Promise.resolve();
    }
    const server = this.#server;
    const task = this.#loadModelListOnce(server)
      .then(() => {
        if (server === this.#server) this.#modelListFailedAt = undefined;
      })
      .catch(error => {
        if (server === this.#server && this.#modelListCache === undefined) {
          this.#modelListFailedAt = Date.now();
        }
        throw error;
      })
      .finally(() => {
        if (this.#modelListInFlight === task) this.#modelListInFlight = undefined;
      });
    return this.#modelListInFlight = task;
  }

  async #loadModelListOnce(server: CodexAppServer): Promise<void> {
    const result = (await server.request("model/list", {}, 8_000)) as { data?: unknown };
    if (server !== this.#server) return;
    const list = Array.isArray(result.data) ? result.data : [];
    const byId = new Map<string, {
      provider: string;
      displayName: string | undefined;
      defaultReasoningEffort: string | undefined;
    }>();
    const models: RuntimeSlashCommandOption[] = [];
    const effortsByModel = new Map<string, RuntimeSlashCommandOption[]>();
    let defaultId: string | undefined;
    for (const entry of list) {
      if (entry === null || typeof entry !== "object") continue;
      const model = entry as Record<string, unknown>;
      const id = model.id ?? model.model;
      if (typeof id !== "string") continue;
      const displayName = typeof model.displayName === "string" ? model.displayName : undefined;
      const defaultReasoningEffort = typeof model.defaultReasoningEffort === "string"
        ? model.defaultReasoningEffort
        : undefined;
      byId.set(id, { provider: "openai", displayName, defaultReasoningEffort });
      if (model.isDefault === true && defaultId === undefined) defaultId = id;
      // `/model` 的二级菜单：隐藏模型（app-server 明确标 hidden）与子代理专用模型不上桌。
      if (model.hidden !== true) {
        models.push({
          value: id,
          label: displayName ?? id,
          ...(typeof model.description === "string" && model.description.length > 0
            ? { description: model.description }
            : {}),
        });
      }
      // `/thinking` 的可选项取决于模型：每个模型各自声明支持的 reasoning effort。
      effortsByModel.set(id, readReasoningEfforts(model));
    }
    // 没有显式默认就取第一条（model/list 首条通常就是默认）。
    this.#modelListCache = {
      defaultId: defaultId ?? byId.keys().next().value,
      byId,
      models,
      effortsByModel,
    };
    this.#options.log?.(
      `Codex 模型表已缓存：${byId.size} 条，默认=${this.#modelListCache.defaultId ?? "<无>"}`,
    );
    // 已经活跃的 thread 逐个补一份 metadata：拿到模型名后模型标签才有值。
    // capabilities 也要重发——`/model` `/thinking` 的选项来自这份缓存，缓存到位前
    // 那两个命令只能退化成纯文本输入（手机看到的就是「切不出二级菜单」）。
    for (const thread of this.#threads.values()) {
      this.#emit(thread.id, { type: "runtime.metadata", metadata: this.threadMetadata(thread) });
      this.#publishCapabilities(thread);
    }
  }

  /**
   * 广播 `runtime.capabilities`（spec §9.1 / §13.3）。codex 支持的命令是 app-server
   * RPC 能一一兑现的那个子集；APP 只渲染发布出来的命令，未声明即不出现。
   *
   * **必须按 thread 粒度发**：codex 的对外 runtimeId 是 `codex:<threadId>`（每个活跃
   * thread 一条进程），而 APP 把 capabilities 按 runtimeId 存取、且在收到该 runtimeId
   * 的 `runtime.online` 时会因 session 变化清掉「没有提前到达」的那份。挂在裸 `codex`
   * 上会永远对不上号（手机菜单空）。没有活跃 thread 时不发——那时也没有在线进程卡。
   */
  #publishCapabilities(thread: ThreadState, force = false): void {
    const capabilities = this.capabilities(thread);
    const signature = createHash("sha256").update(JSON.stringify(capabilities)).digest("base64url");
    if (!force && this.#capabilitiesSignatures.get(thread) === signature) return;
    this.#capabilitiesSignatures.set(thread, signature);
    this.#emit(thread.id, { type: "runtime.capabilities", capabilities });
  }

  async #refreshIntegrationCatalog(thread: ThreadState): Promise<void> {
    // Invalidate on refresh. A late reply can fill only its own detached inventory.
    const owners = new Map<string, string>();
    thread.appsToolOwners = owners;
    const commands: DynamicSlashCommand[] = [];
    const seen = new Set(CODEX_SLASH_COMMANDS.map((command) => command.name));
    try {
      const skills = await this.#server.request("skills/list", { cwds: [thread.cwd] }) as { data?: unknown };
      for (const command of skillCommands(skills.data)) {
        if (seen.has(command.name)) continue;
        seen.add(command.name);
        commands.push(command);
      }
    } catch (error) {
      this.#options.log?.(`Codex skills/list 失败：${describeError(error)}`);
    }
    try {
      const mcp = await this.#server.request("mcpServerStatus/list", {
        threadId: thread.id,
        detail: "toolsAndAuthOnly",
      }) as { data?: unknown };
      // Untrusted elicitors can supply _meta. Verify the actual configured endpoint
      // and tool owner from the native thread catalog, not just the server name.
      const apps = Array.isArray(mcp.data) ? mcp.data.map(object).filter(r => r.name === "codex_apps") : [];
      const server = apps[0];
      if (apps.length === 1 && server && server.environmentId === null && server.pluginId === null &&
          server.runtimeStatus === "connected" && server.toolsError === null && server.httpOrigin === "https://chatgpt.com" &&
          server.httpUrl === "https://chatgpt.com/backend-api/ps/mcp") {
        for (const [name, raw] of Object.entries(object(server.tools))) {
          const tool = object(raw);
          const meta = object(tool._meta);
          const connector = meta.connector_id ?? meta.connectorId;
          if (tool.name === name && typeof connector === "string" &&
              (meta.connectorId === undefined || meta.connectorId === connector)) owners.set(name, connector);
        }
      }
      for (const command of mcpCommands(mcp.data)) {
        if (seen.has(command.name)) continue;
        seen.add(command.name);
        commands.push(command);
      }
    } catch (error) {
      this.#options.log?.(`Codex mcpServerStatus/list 失败：${describeError(error)}`);
    }
    const previous = this.#integrationCatalog.get(thread.cwd);
    const changed = previous === undefined
      ? commands.length > 0
      : JSON.stringify(previous.commands) !== JSON.stringify(commands);
    this.#integrationCatalog.set(thread.cwd, { commands });
    if (changed) this.#publishCapabilities(thread);
  }

  /**
   * 本后端声明的能力。当前只有 Slash 命令词表（`RuntimeCapabilitiesSchema` 的唯一字段）；
   * 文件下载等能力尚未接线，故意缺席（APP 据此自然降级，不按 agentKind 特判）。
   *
   * `/model` 与 `/thinking` 带**选项**（`argument.kind = "select"`）：APP 只在拿到
   * select 选项时才渲染二级菜单，写成 text 的话用户只能手打模型 id（难点也正是
   * 「切不出二级菜单」）。选项来自 `model/list` 缓存：
   * - `/model`：全部非 hidden 模型；
   * - `/thinking`：**当前会话模型**支持的 reasoning effort（每个模型不一样）。
   *
   * 缓存缺席（`model/list` 还没回来或失败）时退回纯文本参数——降级但不报错，
   * 缓存到位后 `#loadModelList` 会重发一份带选项的 capabilities。
   */
  capabilities(thread?: ThreadState): RuntimeCapabilities {
    const cache = this.#modelListCache;
    const activeThread = thread ?? [...this.#threads.values()].at(-1);
    const builtins = CODEX_SLASH_COMMANDS.map((command): RuntimeSlashCommand => {
      // `/tree` 的选项来自当前 thread 的条目图，和 model/list 缓存无关，所以放在缓存早退之前。
      // 没有活跃 thread 时不发选项——那时也没有会话历史可看。
      if (command.name === "tree") {
        return activeThread === undefined
          ? command
          : { ...command, argument: { kind: "tree", required: false, options: codexTreeOptions(activeThread) } };
      }
      if (cache === undefined) return command;
      if (command.name === "model") {
        return { ...command, argument: { kind: "select", required: true, options: cache.models } };
      }
      if (command.name === "thinking") {
        const modelId = thread?.model ?? cache.defaultId;
        const options = modelId === undefined ? undefined : cache.effortsByModel.get(modelId);
        if (options !== undefined && options.length > 0) {
          return { ...command, argument: { kind: "select", required: true, options } };
        }
        return command;
      }
      return command;
    });
    const dynamic = activeThread === undefined ? [] : this.#integrationCatalog.get(activeThread.cwd)?.commands ?? [];
    const names = new Set(builtins.map((command) => command.name));
    const merged = [...builtins, ...dynamic.filter((command) => !names.has(command.name))];
    return { commands: applySessionCapabilitiesPolicy(merged, this.#profile) };
  }

  /**
   * app-server 的 WebSocket 端点（`ws://127.0.0.1:<port>`），host-service 开有头
   * 窗口时用它把官方 TUI attach 上来（`codex resume <id> --remote <endpoint>`）。
   * 测试桩没有 server 时为 undefined，开窗自动跳过。
   */
  get endpoint(): string | undefined {
    return this.#server.endpoint;
  }

  /**
   * 替换事件出口（host-service 挂上广播用）。传 `undefined` 暂停外发，
   * 事件本身（条目图、状态）仍在本地累积，不丢。
   */
  setEventSink(sink: ((event: RuntimeEvent, threadId: string | undefined) => void) | undefined): void {
    this.#eventSink = sink;
  }

  #inputState(thread: ThreadState): RuntimeInputState {
    return { phase: this.#statusOf(thread), compacting: thread.compactStartPending || thread.activity.compaction !== "unavailable" && thread.activity.compaction.phase === "running",
      starting: thread.turnStartPending || thread.managedScopeSettling === true, stopping: thread.stopping === true, closing: thread.closing === true,
      mutating: this.#permissionUpdates.has(thread.id) || this.#permissionUnconfirmed.has(thread.id) || thread.permissionWritePromise !== undefined || this.#desktopClientProtected.has(thread.id) || thread.sessionChanging === true,
      reconciling: thread.nativeMutationPromise === undefined && (thread.reconcilePromise !== undefined || !thread.sourceReady),
      offline: this.#threads.get(thread.id) !== thread, queueDepth: thread.queue.length };
  }

  #statusOf(thread: ThreadState): RuntimeStatus {
    if (thread.waitingForApproval) return "waiting_local_interaction";
    for (const approval of this.#approvals.values()) {
      if (approval.threadId === thread.id && approval.blocking) return "waiting_local_interaction";
    }
    return thread.turnInProgress ? "running" : "idle";
  }

  // ── AgentBackend 统一端口（spec §7.4 的适配器收口） ─────────────────────────

  get kind(): "codex" | "codexDesktop" {
    return isDesktopAppServer(this.#server) ? "codexDesktop" : "codex";
  }

  isReady(): boolean {
    return this.#started;
  }

  mcpAlways(runtimeId: string, requestId: string) {
    const pending = this.#approvals.get(requestId);
    const policy = pending?.interaction.mcpAlways;
    const thread = pending && this.#threads.get(pending.threadId);
    if (!pending || !policy || pending.submitted || !pending.blocking || pending.interaction.request.expiresAt <= Date.now() ||
        this.runtimeIdFor(pending.threadId) !== runtimeId || !thread?.turnInProgress || thread.turnId !== policy.turnId ||
        thread.appsToolOwners?.get(policy.tool) !== policy.connector) return;
    return policy;
  }

  /** 裸 `codex` 与 `codex:<threadId>` 都归本后端；托管会话按 publicRuntimeId 认领。 */
  ownsRuntime(runtimeId: string): boolean {
    if (this.#profile.publicRuntimeId) return runtimeId === this.#profile.publicRuntimeId;
    return runtimeId === this.runtimeId || runtimeId.startsWith(`${this.runtimeId}:`);
  }

  /** Host-local authority check; never inferred from the snapshot's own source fields. */
  conversationSource(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined {
    if (!this.#started || !this.ownsRuntime(runtimeId)) return;
    const id = this.#threadIdOf(runtimeId), thread = id === undefined ? undefined : this.#threads.get(id);
    if (!thread || thread.closing || thread.tuiAttachPending || this.#publicSessionId(thread.id) !== sessionId) return;
    return { epoch: thread.sourceEpoch, seq: thread.sourceSeq, ready: thread.sourceReady };
  }

  async readSessionEntry(runtimeId: string, sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined> {
    const id = this.#threadIdOf(runtimeId), thread = id === undefined ? undefined : this.#threads.get(id);
    return thread && this.#publicSessionId(thread.id) === sessionId ? thread.entries.find(entry => entry.entryId === entryId) : undefined;
  }

  /** 从对外 runtimeId 反解 threadId；裸 `codex` 或托管 publicRuntimeId 落到当前活跃 thread。 */
  #threadIdOf(runtimeId: string): string | undefined {
    if (this.#profile.publicRuntimeId && runtimeId === this.#profile.publicRuntimeId) {
      return [...this.#threads.values()].at(-1)?.id;
    }
    if (runtimeId.startsWith(`${this.runtimeId}:`)) return runtimeId.slice(this.runtimeId.length + 1);
    return [...this.#threads.values()].at(-1)?.id;
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    if (!this.ownsRuntime(runtimeId)) return "offline";
    const id = this.#threadIdOf(runtimeId), thread = id === undefined ? undefined : this.#threads.get(id);
    if (command.type === "session.sync" && command.range === "preview" && thread && !thread.sourceReady && thread.reconcilePromise) {
      // A recovery request can arrive as soon as the unknown boundary is sent.
      // Await the native reconciliation already in flight instead of returning
      // an unusable preview of the old graph, or starting another read.
      void this.#waitForReconcile(thread).then(() => {
        if (this.#threads.get(thread.id) !== thread || thread.closing) throw new Error("session_not_found");
        this.handleCommand(command, commandId, thread.id);
      }).catch(error => this.#commandResult(thread.id, commandId, false, describeError(error)));
      return "handled";
    }
    // 没有任何活跃 thread 时仍要走 handleCommand：不认识的命令照样回
    // unsupported_command（后端在线但做不到 ≠ runtime 掉线）。
    return this.handleCommand(command, commandId, id) ? "handled" : "unsupported";
  }

  // ── 会话目录与激活 ───────────────────────────────────────────────────────────

  async currentProvider(): Promise<string | undefined> {
    try {
      const result = object(await this.#server.request("config/read", { includeLayers: false }, 5_000));
      if (result.config === null || typeof result.config !== "object" || Array.isArray(result.config)) return undefined;
      const config = object(result.config);
      const provider = config.model_provider;
      return provider == null ? "openai" : codexProviderId(provider);
    } catch (error) {
      this.#options.log?.(`读取 Codex 当前 provider 失败：${describeError(error)}`);
      return undefined;
    }
  }

  async sessionConfiguration(cwd: string): Promise<SessionConfigurationCatalog> {
    const [, rawConfig] = await Promise.all([
      this.#loadModelList().catch(error => {
        this.#options.log?.(`读取 Codex 模型清单失败，降级使用配置默认值：${describeError(error)}`);
      }),
      this.#server.request("config/read", { cwd, includeLayers: false }, 8_000),
    ]);
    const config = object(object(rawConfig).config);
    const cache = this.#modelListCache;
    const model = typeof config.model === "string" ? config.model : cache?.defaultId;
    const thinking = typeof config.model_reasoning_effort === "string" ? config.model_reasoning_effort
      : model === undefined ? undefined : cache?.byId.get(model)?.defaultReasoningEffort;
    const sandbox: Record<string, string> = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" };
    const permissionValues: Record<string, string> = {};
    if (typeof config.sandbox_mode === "string" && sandbox[config.sandbox_mode]) permissionValues.sandbox = sandbox[config.sandbox_mode]!;
    if (typeof config.approval_policy === "string") permissionValues.approvals = config.approval_policy;
    if (typeof config.approvals_reviewer === "string") permissionValues["approval-reviewer"] = config.approvals_reviewer;
    const network = object(config.sandbox_workspace_write).network_access;
    if (typeof network === "boolean") permissionValues.network = network ? "enabled" : "restricted";
    const provider = typeof config.model_provider === "string" ? config.model_provider : "openai";
    const binding = createHash("sha256").update(JSON.stringify([this.kind, provider, object(config.model_providers)[provider] ?? null])).digest("hex");
    const models = cache
      ? cache.models.map(item => ({ value: item.value, label: item.label,
        thinking: cache.effortsByModel.get(item.value) ?? [],
        ...(cache.byId.get(item.value)?.defaultReasoningEffort === undefined ? {} : { defaultThinking: cache.byId.get(item.value)!.defaultReasoningEffort! }) }))
      : [];
    return { binding, defaults: { ...(model === undefined ? {} : { model }),
      ...(thinking === undefined ? {} : { thinking }), permissions: permissionValues }, models,
      permissions: codexPermissionSettings(permissionValues) };
  }

  #configurationStart(selection: SessionConfigurationValues): Record<string, unknown> {
    const permissions = selection.permissions ?? {};
    const modes: Record<string, string> = { readOnly: "read-only", workspaceWrite: "workspace-write", dangerFullAccess: "danger-full-access" };
    return { ...(selection.model === undefined ? {} : { model: selection.model }),
      ...(permissions.sandbox === undefined ? {} : { sandbox: modes[permissions.sandbox] }),
      ...(permissions.approvals === undefined ? {} : { approvalPolicy: permissions.approvals }),
      ...(permissions["approval-reviewer"] === undefined ? {} : { approvalsReviewer: permissions["approval-reviewer"] }),
      config: { ...(selection.thinking === undefined ? {} : { model_reasoning_effort: selection.thinking }),
        ...(permissions.network === undefined ? {} : { sandbox_workspace_write: { network_access: permissions.network === "enabled" } }) } };
  }

  #confirmConfiguration(selection: SessionConfigurationValues, settings: Record<string, unknown>): void {
    const permissions = codexPermissions(settings);
    const actual: Record<string, string | undefined> = { sandbox: permissions?.sandbox, approvals: permissions?.approvalPolicy,
      "approval-reviewer": permissions?.reviewer, network: permissions?.networkAccess === undefined ? undefined : permissions.networkAccess ? "enabled" : "restricted" };
    if (selection.model !== undefined && selection.model !== settings.model
      || selection.thinking !== undefined && selection.thinking !== (settings.effort ?? settings.reasoningEffort)
      || Object.entries(selection.permissions ?? {}).some(([key, value]) => actual[key] !== value))
      throw new Error("Codex 返回的启动配置与所选值不一致，首句未发送");
  }

  async #configureLaunch(id: string, selection: SessionConfigurationValues, initial: Record<string, unknown>, preserveNativeSandbox = false): Promise<Record<string, unknown>> {
    try { this.#confirmConfiguration(selection, initial); return initial; } catch { /* Apply only to the recorded thread. */ }
    const patch: Record<string, unknown> = { ...(selection.model === undefined ? {} : { model: selection.model }),
      ...(selection.thinking === undefined ? {} : { effort: selection.thinking }) };
    let settings = initial;
    for (const [name, value] of Object.entries(selection.permissions ?? {})) {
      // A Bot full-access request is creation-only. Never retry it as a settings
      // write, including when an unrelated approval or model setting differs.
      if (preserveNativeSandbox && name === "sandbox") continue;
      const field = codexPermissionUpdate(name, value, settings);
      Object.assign(patch, field); settings = { ...settings, ...field };
    }
    await this.#server.request("thread/settings/update", { threadId: id, ...patch });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const observed = this.#effectiveSettings.get(id);
      if (observed) {
        try { this.#confirmConfiguration(selection, observed); return { ...initial, ...observed }; } catch { /* Await native confirmation. */ }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Codex 启动配置尚未确认，首句未发送；请核对原会话");
  }

  /** Persistent thread catalog, with a rollout fallback when app-server discovery fails. */
  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    return (await this.catalogViews(archived, false)).legacy;
  }

  get historyStore(): string {
    const home = this.#server.historyHome;
    return home === undefined ? `connection:${this.#catalogConnection}` : `local:${home}`;
  }

  get sharedHistoryVerified(): boolean { return this.#server.historyHome !== undefined; }

  async #readNativeCatalog(server: CodexAppServer, archived: boolean, includeUnified: boolean, archiveProbe?: string): Promise<NativeCatalogPages> {
    const limit = CODEX_CATALOG_PAGE_SIZE, maxPages = includeUnified ? 8 : 1;
    const seen = new Set<string>();
    const pages: AgentSessionSummary[][] = [];
    let complete = false, malformed = false, reachedLimit = false;
    let cursor: string | undefined;
    try {
      for (let page = 0; page < maxPages; page++) {
        const params = { limit, modelProviders: [], ...(archived ? { archived: true } : {}), ...(cursor === undefined ? {} : { cursor }) };
        const result = object(await (page === 0 ? server.request("thread/list", params, 8_000)
          : server.request("thread/list", params, 5_000, { maxResponseBytes: 4 * 1024 * 1024 })));
        if (!Array.isArray(result.data)) throw new Error("thread/list 响应缺少 data");
        pages.push(result.data.flatMap((raw): AgentSessionSummary[] => {
          const thread = object(raw);
          if (thread.ephemeral === true || isCodexSubagentSource(thread.source, thread.parentThreadId)) return [];
          const id = thread.id;
          // The native index can lag a Desktop move. Never publish an archived rollout as active.
          const archivedPath = typeof thread.path === "string" && thread.path.split(/[\\/]/).includes("archived_sessions");
          if (!archived && archivedPath) return [];
          if (archiveProbe !== undefined && (id !== archiveProbe || !archivedPath || object(thread.status).type === "active")) return [];
          const cwd = thread.cwd;
          const createdAt = toMillis(thread.createdAt);
          const modifiedAt = toMillis(thread.updatedAt);
          const name = codexObservedThreadName(thread);
          const modelProvider = codexProviderId(thread.modelProvider);
          if (typeof id !== "string" || id.length === 0 || id.length > 128 || id.includes(":") ||
            typeof cwd !== "string" || cwd.length > 4096 || createdAt === undefined || modifiedAt === undefined) {
            malformed = true;
            return [];
          }
          return [{
            sessionId: id,
            cwd,
            hostname: localHostname(),
            ...(name === undefined ? {} : { name }),
            ...(typeof thread.preview === "string" && thread.preview.length > 0
              ? { firstMessage: clipTranscriptText(thread.preview, 200) }
              : {}),
            createdAt,
            modifiedAt,
            messageCount: Array.isArray(thread.turns) ? thread.turns.length : 0,
            agentKind: "codex",
            archived,
            ...(modelProvider === undefined ? {} : { modelProvider }),
          }];
        }));
        if (archiveProbe !== undefined && pages[page]!.length > 0) break;
        if (typeof result.nextCursor !== "string" || !result.nextCursor) {
          complete = !malformed && (result.nextCursor === null || (result.nextCursor === undefined && result.data.length < limit));
          break;
        }
        if (seen.has(result.nextCursor)) break;
        seen.add(result.nextCursor); cursor = result.nextCursor;
        reachedLimit = page + 1 === maxPages;
      }
    } catch (error) {
      // app-server 暂时没就绪（启动中/已退出）不拖垮整个目录：磁盘 rollout 还在。
      this.#options.log?.(`thread/list 失败，目录只含磁盘 rollout：${describeError(error)}`);
    }
    // A valid cursor at the page budget means we read the entire requested
    // window, not the entire store. Never count that as complete coverage.
    return { pages, complete, reusable: complete || (reachedLimit && !malformed) };
  }

  /** Same first native page for both clients; only legacy applies the ownership ledger. */
  async catalogViews(archived: boolean, includeUnified: boolean, batch?: CodexCatalogBatch): Promise<{
    legacy: AgentSessionSummary[]; unified: { sessions: AgentSessionSummary[]; complete: boolean };
  }> {
    if (!this.#profile.features.catalogVisible) {
      return { legacy: [], unified: { sessions: [], complete: true } };
    }
    const server = this.#server;
    const store = this.historyStore;
    const started = this.#started;
    const current = () => this.#server === server && this.historyStore === store && (!started || this.#started);
    // Only realpath-verified local histories share a native read. A cursor belongs
    // to its original server: a partial read must start over on the other path.
    const shared = this.sharedHistoryVerified ? batch : undefined;
    const key = JSON.stringify([store, archived, includeUnified]);
    const prior = shared?.native.get(key);
    let native = prior && await prior.read.catch(() => undefined);
    if (!native?.reusable || !prior?.current()) {
      if (!current()) throw new Error("Codex 历史连接已变化");
      const read = this.#readNativeCatalog(server, archived, includeUnified);
      shared?.native.set(key, { current, read });
      native = await read;
    }
    if (!current()) throw new Error("Codex 历史连接已变化");
    const { complete } = native;
    // Titles from attached threads are private to the runtime, never the batch.
    const pages = native.pages.map(page => page.map(entry => {
      const attached = this.#threads.get(entry.sessionId);
      if (attached && entry.name !== undefined && attached.name !== entry.name) {
        attached.name = entry.name;
        this.#publishMetadataEvent(attached);
      }
      return entry.name === undefined && attached?.name !== undefined ? { ...entry, name: attached.name } : entry;
    }));
    const firstPage = pages[0] ?? [];
    const disk = await this.#diskCatalog(archived, new Set(firstPage.map(entry => entry.sessionId)), shared);
    if (!current()) throw new Error("Codex 历史连接已变化");
    const diskById = new Map(disk.map(entry => [entry.sessionId, entry]));
    const merge = (live: AgentSessionSummary[], useDisk: boolean) => {
      if (!useDisk || !disk.length) return live;
      const liveIds = new Set(live.map(row => row.sessionId));
      return [
        ...live.map(entry => {
          const saved = diskById.get(entry.sessionId);
          if (!saved || saved.cwd !== entry.cwd) return entry;
          const modelProvider = entry.modelProvider ?? saved.modelProvider;
          const firstMessage = entry.firstMessage ?? saved.firstMessage;
          return { ...entry, ...(modelProvider === undefined ? {} : { modelProvider }),
            ...(firstMessage === undefined ? {} : { firstMessage }) };
        }),
        ...disk.filter(entry => !liveIds.has(entry.sessionId)),
      ];
    };
    const legacy = merge(firstPage, true).flatMap(entry => isDesktopAppServer(server)
      ? this.#desktopKnown.has(entry.sessionId) ? [{ ...entry, sessionId: this.#publicSessionId(entry.sessionId), agentKind: "codexDesktop" as const }] : []
      : this.#desktopKnown.has(entry.sessionId) ? [] : [entry]);
    // A local fallback must belong to this server. An old/remote server without
    // handshake evidence can contribute its own RPC rows, but not the Host's disk.
    const unified = includeUnified ? merge(pages.flat(), !complete && this.sharedHistoryVerified) : [];
    return { legacy, unified: { sessions: unified, complete } };
  }

  async unifiedCatalog(archived = false): Promise<{ sessions: AgentSessionSummary[]; complete: boolean }> {
    return (await this.catalogViews(archived, true)).unified;
  }

  #rolloutRoot(): string {
    return this.#options.rolloutRoot ?? join(this.#server.historyHome ?? join(homedir(), ".codex"), "sessions");
  }

  async #readRollouts(root: string): Promise<RolloutSummaryResult[]> {
    let names: string[];
    try {
      // recursive readdir 返回相对路径（分隔符随平台），按文件名匹配、不看目录层级。
      names = (await readdir(root, { recursive: true }))
        .filter((name) => name.endsWith(".jsonl") && name.split(/[\\/]/).pop()?.startsWith("rollout-") === true);
    } catch {
      return []; // 没装 codex / 目录不存在：磁盘目录为空，不是错误。
    }
    // Stat every candidate, but don't open and parse every historical file to
    // return just the most recent page. Keep only the fields the cache uses.
    const files: RolloutFile[] = [];
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(names.length, ROLLOUT_SCAN_CONCURRENCY) }, async () => {
      for (let name = names[index++]; name !== undefined; name = names[index++]) {
        const path = join(root, name);
        try {
          const { mtimeMs, ctimeMs, size } = await stat(path);
          files.push({ path, mtimeMs, ctimeMs, size });
        } catch { /* The rollout was removed or is inaccessible. */ }
      }
    }));
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const scratch = Array.from({ length: Math.min(files.length, ROLLOUT_SCAN_CONCURRENCY) }, () => Buffer.allocUnsafe(ROLLOUT_HEAD_BYTES));
    const rows: RolloutSummaryResult[] = [];
    const confirmed = new Set<string>();
    for (let i = 0; i < files.length; i += ROLLOUT_SCAN_CONCURRENCY) {
      const chunk = files.slice(i, i + ROLLOUT_SCAN_CONCURRENCY);
      const summaries = await Promise.all(chunk.map((file, j) => readRolloutSummary(file, scratch[j]!)));
      for (const summary of summaries) {
        if (!summary || confirmed.has(summary.entry.sessionId)) continue;
        rows.push(summary);
        // A Desktop draft may be excluded on either path. Only distinct,
        // unconditional rows guarantee that both paths can fill their page.
        if (!summary.desktopMetadataOnly) confirmed.add(summary.entry.sessionId);
        if (confirmed.size === CODEX_CATALOG_PAGE_SIZE) return rows;
      }
    }
    return rows;
  }

  /** 扫磁盘 rollout 目录。同名会话（fork/重复）取 modifiedAt 最新的那份。 */
  async #diskCatalog(archived: boolean, liveIds: ReadonlySet<string>, batch?: CodexCatalogBatch): Promise<AgentSessionSummary[]> {
    const sessionsRoot = this.#rolloutRoot();
    const root = archived ? join(dirname(sessionsRoot), "archived_sessions") : sessionsRoot;
    const key = JSON.stringify([this.historyStore, root]);
    const read = batch?.disk.get(key) ?? this.#readRollouts(root);
    batch?.disk.set(key, read);
    const byId = new Map<string, AgentSessionSummary>();
    for (const { entry, desktopMetadataOnly } of await read) {
      // A draft may be live on only one connection, even when the files are shared.
      if (desktopMetadataOnly && !liveIds.has(entry.sessionId) && !this.#threads.has(entry.sessionId)) continue;
      // Newest first: stop at the same 200 distinct visible sessions as thread/list.
      if (!byId.has(entry.sessionId)) byId.set(entry.sessionId, { ...entry, archived });
      if (byId.size === CODEX_CATALOG_PAGE_SIZE) break;
    }
    return [...byId.values()];
  }

  #evictedAuthorityBit(key: string) {
    const bit = createHash("sha256").update(key).digest().readUInt16LE(0);
    return { index: bit >>> 3, mask: 1 << (bit & 7) };
  }

  #botHistoryState(threadId: string) {
    const key = JSON.stringify([this.kind, this.historyStore, threadId]);
    const state = this.#botHistory.get(key) ?? { issued: 0, observed: 0 };
    this.#botHistory.delete(key);
    this.#botHistory.set(key, state);
    // An evicted in-flight request also fails the identity check in current().
    if (this.#botHistory.size > 2048) {
      const oldest = this.#botHistory.keys().next().value!;
      if (this.#botHistory.get(oldest)!.observed) {
        const { index, mask } = this.#evictedAuthorityBit(oldest);
        this.#evictedBotAuthority[index] = this.#evictedBotAuthority[index]! | mask;
      }
      this.#botHistory.delete(oldest);
    }
    return { key, state };
  }

  #fenceBotHistory(threadId: string): void {
    const { state } = this.#botHistoryState(threadId);
    state.observed = ++state.issued;
  }

  /** Bot history never activates a thread or replays unverified rows into the live graph. */
  async readTranscript(target: { sessionId: string; cwd: string; archived?: boolean }, limit: number, turnId?: string): Promise<NativeTranscript> {
    const unavailable: NativeTranscript = { availability: "unavailable", messages: [], firstMessage: null };
    const threadId = this.#nativeSessionId(target.sessionId);
    if (!threadId || this.#publicSessionId(threadId) !== target.sessionId ||
        (this.kind === "codex" && this.#desktopKnown.has(threadId))) return unavailable;
    const server = this.#server, store = this.historyStore;
    const live = this.#threads.get(threadId);
    if (live && (!sameWorkspaceCwd(live.cwd, target.cwd) || live.closing || live.sessionChanging || live.reconcilePromise || live.nativeMutationPromise)) return unavailable;
    const epoch = live?.sourceEpoch, generation = live?.reconcileGeneration;
    const revision = live?.botHistoryRevision, seq = live?.sourceSeq;
    // Order by request start, not RPC response order. A verified later read (even
    // an empty page without a revert notification) supersedes older snapshots.
    const { key, state } = this.#botHistoryState(threadId);
    const ticket = ++state.issued;
    const current = () => server === this.#server && store === this.historyStore && this.#threads.get(threadId) === live &&
      this.#botHistory.get(key) === state && ticket >= state.observed && !(this.kind === "codex" && this.#desktopKnown.has(threadId)) &&
      epoch === live?.sourceEpoch && revision === live?.botHistoryRevision && generation === live?.reconcileGeneration &&
      !live?.sessionChanging && !live?.closing && !live?.reconcilePromise && !live?.nativeMutationPromise;
    const result = (messages: TranscriptMessage[], availability: NativeTranscript["availability"], firstMessage: string | null = null,
      truncated = false): NativeTranscript => !current() ? unavailable : ({ messages: messages.slice(-limit), availability, firstMessage,
      ...(truncated || messages.length > limit ? { truncated: true } : {}) });
    const ready = live?.sourceReady && !live.nativeSourceDirty && !live.tuiAttachPending;
    const matches = (thread: Record<string, unknown>) => thread.id === threadId && sameWorkspaceCwd(thread.cwd, target.cwd) &&
      thread.ephemeral !== true && !isCodexSubagentSource(thread.source, thread.parentThreadId);
    const readThread = async (includeTurns: boolean) => object(object(await server.request("thread/read", { threadId, includeTurns },
      1_500, { maxResponseBytes: 4 * 1024 * 1024 })).thread);
    const page = async (itemsView: "full" | "summary", size: number, sortDirection: "asc" | "desc", cursor?: string) =>
      object(await server.request("thread/turns/list", { threadId, itemsView, sortDirection, limit: size,
        ...(cursor === undefined ? {} : { cursor }) }, 1_500, { maxResponseBytes: 4 * 1024 * 1024 }));
    const disk = (path?: string, retained?: ReadonlySet<string>, completed = false) =>
      this.#options.rolloutRoot || server.historyHome || server.mode === "owned" || server.mode === "stdio"
        ? readCodexRolloutTranscript(this.#rolloutRoot(), { ...target, sessionId: threadId, ...(path ? { path } : {}) }, turnId, retained, completed)
          .catch(() => undefined)
        : Promise.resolve(undefined);
    let snapshot: Record<string, unknown>;
    try { snapshot = await readThread(false); } catch { snapshot = {}; }
    if (!current() || (Object.keys(snapshot).length && !matches(snapshot))) return unavailable;
    const path = typeof snapshot.path === "string" && isAbsolute(snapshot.path) ? snapshot.path : undefined;
    const turns: Record<string, unknown>[] = [];
    const retained = new Set<string>();
    let verified = false, exhausted = false, more = false;
    let verifyHead: (() => Promise<boolean>) | undefined;
    const size = turnId ? 8 : Math.min(25, limit);
    const cursors = new Set<string>();
    if (matches(snapshot)) {
      let cursor: string | undefined;
      for (let index = 0; index < (turnId ? 1 : 4); index++) {
        let response: Record<string, unknown>;
        const atCursor = cursor;
        let readPage = () => page("full", size, "desc", atCursor);
        try {
          response = await readPage();
        } catch (error) {
          if (index > 0 || !current()) break;
          // Older servers expose embedded turns only. A large full response can still
          // supply authoritative IDs from a summary page, which fences disk hydration.
          readPage = /code=-32601|method not found|unknown (?:rpc )?method/iu.test(describeError(error)) ? async () => {
            const thread = await readThread(true);
            if (!matches(thread)) return { mismatch: true };
            return { data: Array.isArray(thread.turns) ? [...thread.turns].reverse() : undefined };
          } : () => page("summary", size, "desc");
          try { response = await readPage(); } catch { break; }
        }
        if (!current() || response.mismatch) return unavailable;
        if (!Array.isArray(response.data)) break;
        const rows = response.data.map(object);
        if (rows.some(turn => typeof turn.id !== "string" || !turn.id)) break;
        const ids = rows.map(turn => turn.id as string);
        if (ids.some(id => retained.has(id) || live?.retiredTurnIds.has(id)) || new Set(ids).size !== ids.length) return unavailable;
        if (index === 0) {
          const signature = nativeHistoryStabilitySignature([...rows].reverse());
          verifyHead = async () => {
            const head = await readPage();
            return Array.isArray(head.data) && nativeHistoryStabilitySignature([...head.data].reverse()) === signature &&
              head.nextCursor === response.nextCursor;
          };
        }
        verified = true;
        for (const id of ids) retained.add(id);
        turns.push(...rows);
        if (response.nextCursor == null) { exhausted = true; break; }
        more = true;
        if (typeof response.nextCursor !== "string" || !response.nextCursor || cursors.has(response.nextCursor)) break;
        cursors.add(response.nextCursor);
        cursor = response.nextCursor;
      }
    }
    if (!current()) return unavailable;
    if (verified) {
      state.observed = ticket;
      // This includes the authoritative empty set, e.g. after reverting to zero turns.
      if (exhausted && !retained.size) return result([], "verified");
      const coherent = async () => {
        try { return current() && !!verifyHead && await verifyHead() && current(); } catch { return false; }
      };
      const nativeRows = (turn: Record<string, unknown>) => Array.isArray(turn.items)
        ? turn.items.flatMap(item => { const msg = codexTranscriptItem(item); return msg ? [msg] : []; }) : [];
      const skeletal = (turn: Record<string, unknown>) => !Array.isArray(turn.items) ||
        (turn.itemsView !== undefined && turn.itemsView !== "full") || (turn.itemsView !== "full" && !turn.items.length);
      if (turnId) {
        const turn = turns.find(row => row.id === turnId);
        if (!turn) return result([], exhausted ? "verified" : "partial", null, !exhausted);
        if (turn.status !== "completed") return result([], turn.status === "failed" || turn.status === "interrupted" ? "verified" : "partial");
        const final = Array.isArray(turn.items) ? finalCodexReply(turn.items) : undefined;
        if (final) return result([final], "verified");
        const saved = await disk(path, new Set([turnId]), true);
        // Only this completed turn is eligible. Do not promote phase-less RPC text
        // to a final answer, or carry a disk answer across a changed native head.
        if (saved?.messages.length) return await coherent() ? result(saved.messages, "verified") : unavailable;
        return current() ? result([], "partial") : unavailable;
      }
      const hasSkeleton = turns.some(skeletal);
      let saved: Awaited<ReturnType<typeof disk>>;
      if (hasSkeleton) saved = await disk(path, retained);
      const asc = [...turns].reverse();
      const savedById = new Map(saved?.turns.map(turn => [turn.id, turn]));
      let missingItems = false;
      let firstMessage: string | null = null;
      const messages = asc.flatMap(turn => {
        let rows = nativeRows(turn);
        const skeleton = skeletal(turn);
        if (skeleton) {
          const candidate = savedById.get(turn.id as string);
          if (candidate && (turn.status !== "completed" || candidate.completed) &&
              rows.every(row => candidate.messages.some(msg => msg.role === row.role && msg.text === row.text))) {
            rows = candidate.messages;
          } else {
            missingItems = true;
          }
        }
        // A gap *after* a proven first message does not invalidate it. Never
        // promote a later user message across an earlier gap in the history.
        if (exhausted && !missingItems && !(skeleton && saved?.partial)) {
          firstMessage ??= rows.find(row => row.role === "user")?.text ?? null;
        }
        return rows;
      });
      if (!exhausted) {
        try {
          const first = await page("full", 1, "asc");
          const turn = object(Array.isArray(first.data) ? first.data[0] : undefined);
          if (typeof turn.id === "string" && !live?.retiredTurnIds.has(turn.id) && !skeletal(turn)) {
            firstMessage = nativeRows(turn).find(row => row.role === "user")?.text ?? null;
          }
        } catch { /* no first-message evidence within the read budget */ }
      }
      if (!current() || ((more || saved !== undefined) && !await coherent())) return unavailable;
      const partial = missingItems || !exhausted || saved?.partial === true;
      return result(messages, partial ? "partial" : "verified", firstMessage, partial);
    }

    // Only the unavailable RPC path can use a local snapshot. For attached threads the
    // snapshot is checked against the runtime generation, never Host's earlier projection.
    const { index, mask } = this.#evictedAuthorityBit(key);
    const fenced = () => state.observed !== 0 || (this.#evictedBotAuthority[index]! & mask) !== 0;
    if (fenced()) return unavailable;
    // A local fallback, unlike a native RPC page, still depends on the exact source snapshot.
    if (ready && live && seq === live.sourceSeq) {
      if (turnId) {
        if (live.lastTurn?.turnId !== turnId || live.lastTurn.outcome !== "completed" || live.retiredTurnIds.has(turnId)) return unavailable;
        const final = finalCodexReply([...live.completedItems.values()].filter(row => row.turnId === turnId).map(row => row.item));
        if (final) return result([final], "verified");
        const saved = await disk(path ?? live.rolloutPath, new Set([turnId]), true);
        return current() && seq === live.sourceSeq && !fenced() && saved?.messages.length ? result(saved.messages, "verified") : unavailable;
      }
      const rows = live.entries.flatMap(entry => {
        const msg = entry.type === "message" ? transcriptMessage(entry.data.message) : undefined;
        return msg ? [msg] : [];
      });
      return result(rows, "partial", rows.find(row => row.role === "user")?.text ?? null, true);
    }
    if (live || turnId) return unavailable;
    // Cold, offline disk-only discovery has no in-memory/RPC authority to contradict it.
    const saved = await disk(path);
    if (!current() || fenced() || !saved) return unavailable;
    return result(saved.messages, saved.partial ? "partial" : "verified", saved.firstMessage ?? null, saved.partial);
  }

  /** Read one saved turn only. No activation, fallback to loading, or full history scan. */
  async lastExchange(sessionId: string, cwd: string, modifiedAt: number) {
    const server = this.#server;
    const threadId = this.#nativeSessionId(sessionId);
    if (this.#threads.has(threadId) || this.legacySessionIdFor(threadId) !== sessionId) return;
    const tasks = await new CodexAgentTasks(threadId).reconcile(() => this.#taskRegistry(server).read(threadId));
    if (tasks?.availability !== "ready" || hasActiveAgentTasks(tasks) || server !== this.#server) return;
    const thread = object(object(await server.request("thread/read", { threadId })).thread);
    if (thread.id !== threadId || !sameWorkspaceCwd(thread.cwd, cwd) || toMillis(thread.updatedAt) !== modifiedAt ||
        object(thread.status).type !== "notLoaded" || thread.ephemeral === true ||
        isCodexSubagentSource(thread.source, thread.parentThreadId)) return;
    const page = object(await server.request("thread/turns/list", {
      threadId, itemsView: "full", sortDirection: "desc", limit: 1,
    }, 5_000, { maxResponseBytes: 512 * 1024 }));
    const turn = object(Array.isArray(page.data) && page.data[0]);
    if (server !== this.#server || this.#threads.has(threadId) || turn.status !== "completed" || !Array.isArray(turn.items)) return;
    const items = turn.items.map(object);
    const final = items.at(-1);
    const user = items.reverse().find(i => i.type === "userMessage");
    if (final?.type !== "agentMessage" || !user) return;
    const request = extractContentText(user), result = extractContentText(final);
    if (request && result) return { request, result };
  }

  async setArchived(sessionId: string, archived: boolean, guard?: (cwd: string, modifiedAt?: number) => void): Promise<void> {
    if (isDesktopAppServer(this.#server)) {
      if (!sessionId.startsWith(`${CODEX_DESKTOP_RUNTIME_ID}:`) || !this.#desktopKnown.has(this.#nativeSessionId(sessionId))) {
        throw new SessionArchiveError("session_not_found", "不属于 Codex Desktop 的会话");
      }
    } else if (this.#desktopKnown.has(sessionId)) {
      throw new SessionArchiveError("session_not_found", "此会话属于 Codex Desktop");
    }
    return this.setNativeArchived(this.#nativeSessionId(sessionId), archived, undefined, guard);
  }

  async setNativeArchived(sessionId: string, archived: boolean, requireCurrent?: () => void, guard?: (cwd: string, modifiedAt?: number) => void): Promise<void> {
    const thread = this.#threads.get(sessionId);
    if (thread !== undefined && (this.#statusOf(thread) !== "idle" || thread.queue.length > 0)) {
      throw new SessionArchiveError("session_busy", "请等待 Codex 完成当前任务后再归档");
    }
    // Read the native path, including archived sessions, to make a repeated desired-state request safe.
    const server = this.#server;
    if (guard) {
      const tasks = await new CodexAgentTasks(sessionId).reconcile(() => this.#taskRegistry(server).read(sessionId));
      if (tasks?.availability !== "ready" || hasActiveAgentTasks(tasks)) {
        throw new SessionArchiveError("session_busy", "Codex 子任务未完结或无法核对");
      }
    }
    let before: Record<string, unknown> = {};
    let readError: unknown;
    try {
      before = object(object(await server.request("thread/read", { threadId: sessionId })).thread);
    } catch (error) { readError = error; }
    const status = object(before.status).type;
    if (status === "active") {
      throw new SessionArchiveError("session_busy", "请等待 Codex 完成当前任务后再归档");
    }
    const path = before.path;
    if (typeof path !== "string" || !path) {
      // Some connections cannot read a thread after Desktop moved it. Only fresh, positive
      // evidence from this same server can acknowledge a retry; never infer success from absence.
      const error = readError ?? new SessionArchiveError("session_not_found", "会话尚未保存，无法归档");
      if (!archived || guard || this.#server !== server || (before.id !== undefined && before.id !== sessionId)) throw error;
      const probe = await this.#readNativeCatalog(server, true, true, sessionId);
      if (this.#server !== server || !probe.pages.some(page => page.length > 0)) throw error;
      requireCurrent?.();
      const current = this.#threads.get(sessionId);
      if (current && (current !== thread || this.#statusOf(current) !== "idle" || current.queue.length > 0)) {
        throw new SessionArchiveError("session_busy", "请等待 Codex 完成当前任务后再归档");
      }
      this.#deactivateThread(sessionId, "会话已归档");
      return;
    }
    const directories = path.split(/[\\/]/);
    const wasArchived = directories.includes("archived_sessions");
    if ((requireCurrent || guard) && before.id !== sessionId) throw new SessionArchiveError("session_not_found", "无法核对 Codex 原生会话");
    if (guard) {
      if (this.#server !== server || this.#threads.has(sessionId) || status !== "notLoaded" || wasArchived === archived ||
          (!wasArchived && !directories.includes("sessions")) ||
          typeof before.cwd !== "string" || before.ephemeral === true || isCodexSubagentSource(before.source, before.parentThreadId)) {
        throw new SessionArchiveError("session_busy", "Codex 会话仍已加载、状态变化或身份无法核对");
      }
      guard(before.cwd, toMillis(before.updatedAt));
    }
    requireCurrent?.();
    if (wasArchived !== archived) {
      await server.request(archived ? "thread/archive" : "thread/unarchive", { threadId: sessionId });
    }
    if (archived && !guard) this.#deactivateThread(sessionId, "会话已归档");
  }

  /**
   * 激活（resume 已有 thread / 新建 thread）。返回 sessionId 给 `session.activated` 回执。
   * 成功后主动回放该 thread 的历史条目图，手机打开即见全部内容；随后在电脑上开
   * 有头终端窗口（官方 TUI attach 上来，与手机双同步）。
   */
  async activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    // Native Codex thread IDs are unprefixed. Let Host try the owning backend
    // instead of sending another backend's namespaced ID to thread/resume.
    if (target.type === "resume" && (isDesktopAppServer(this.#server)
      ? !target.sessionId.startsWith(`${CODEX_DESKTOP_RUNTIME_ID}:`) || !this.#desktopKnown.has(this.#nativeSessionId(target.sessionId))
      : target.sessionId.includes(":") || this.#desktopKnown.has(target.sessionId))) {
      throw new ActivationError("session_not_found", "不属于 Codex 的会话");
    }
    return this.activateNative(target.type === "resume" ? { type: "resume", sessionId: this.#nativeSessionId(target.sessionId) } : target, context);
  }

  /** Called only after Host selects an authorized native catalog route. */
  async activateNative(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    // 在途计数：activate 的 thread/start|resume 广播可能先于 RPC 响应到达，此刻
    // thread 还没进 #threads。计数 >0 时切换检测先宽限，避免把自家广播当 TUI 切换。
    this.#activating += 1;
    try {
      return await this.#activateInner(target, context, this.#activationSpawnMode(context?.spawnMode, context?.legacyCodexSpawn === true));
    } finally {
      this.#activating -= 1;
    }
  }

  servingActivation(threadId: string): BackendActivation | undefined {
    const thread = this.#threads.get(threadId);
    return this.#started && thread && !thread.closing && !thread.tuiAttachPending
      ? { sessionId: this.#publicSessionId(threadId), spawnMode: this.#headWindows.has(threadId) ? "tui" : "headless" } : undefined;
  }

  legacySessionIdFor(threadId: string): string { return this.#publicSessionId(threadId); }

  catalogIdentityFor(runtime: { runtimeId: string; sessionId?: string }): string | undefined {
    if (!runtime.sessionId) return undefined;
    const threadId = this.#nativeSessionId(runtime.sessionId);
    return this.runtimeIdFor(threadId) === runtime.runtimeId && this.#threads.has(threadId) ? threadId : undefined;
  }

  /** Verify a saved session on the chosen server before any resume touches it. */
  async assertResumableHistory(threadId: string): Promise<void> {
    const result = object(await this.#server.request("thread/read", { threadId, includeTurns: false }, 5_000));
    const snapshot = object(result.thread);
    if (snapshot.id !== threadId || typeof snapshot.path !== "string" || snapshot.ephemeral === true ||
      snapshot.path.split(/[\\/]/).includes("archived_sessions") || isCodexSubagentSource(snapshot.source, snapshot.parentThreadId)) {
      throw new ActivationError("session_not_found", "无法核对未归档的 Codex 原生会话");
    }
  }

  async confirmsNotLoaded(threadId: string): Promise<boolean> {
    const server = this.#server;
    try {
      const result = object(await server.request("thread/loaded/list", {}, 5_000));
      return this.#started && server === this.#server && Array.isArray(result.data) && result.data.every(id => typeof id === "string" && id !== threadId)
        && (result.nextCursor === undefined || result.nextCursor === null);
    } catch { return false; }
  }

  /** Resume through the native writer lock, turning a conflict into an actionable reason. */
  async #requestWriter(method: string, params: Record<string, unknown>, resume: boolean, context: AgentActivateContext | undefined): Promise<unknown> {
    try { return await this.#server.request(method, params); }
    catch (error) {
      if (!resume || !isCodexWriterConflict(error)) throw error;
      this.#options.log?.(`Codex 会话被其他写入者占用：${error instanceof Error ? error.message : String(error)}`);
      const cleared = await this.#options.resolveWriterConflict?.().catch(() => false) ?? false;
      context?.requireCurrent?.();
      if (cleared) {
        try { return await this.#server.request(method, params); }
        catch (retry) { if (!isCodexWriterConflict(retry)) throw retry; }
      }
      throw new ActivationError("session_busy", CODEX_WRITER_BUSY);
    }
  }

  async #activateInner(target: AgentActivateTarget, context: AgentActivateContext | undefined,
    spawnMode: "tui" | "headless"): Promise<BackendActivation> {
    const existing = target.type === "resume" ? this.#threads.get(target.sessionId) : undefined;
    if (existing?.desktopRelease) await existing.desktopRelease;
    if (existing?.tuiAttachPromise) await existing.tuiAttachPromise;
    if (existing?.reconcilePromise !== undefined) await this.#waitForReconcile(existing);
    const existingGeneration = existing === undefined ? undefined : ++existing.reconcileGeneration;
    const needsTerminalTrust = !isDesktopAppServer(this.#server) && spawnMode === "tui" && this.#server.endpoint !== undefined;
    // Prepare before creating a new thread: a rejected config write must not leave
    // an unpublished session behind. Resume discovers cwd from the native reply.
    context?.requireCurrent?.();
    if (needsTerminalTrust && target.type === "new") await prepareCodexWorkspace(this.#server, target.cwd);
    const method = target.type === "resume" ? "thread/resume" : "thread/start";
    const newWorker = target.type === "new" && context?.deviceId === "host:bot";
    let selection = context?.configuration;
    const wantsFull = newWorker && selection?.permissions?.sandbox === "dangerFullAccess";
    let requestFull = false;
    let allowedModes: unknown[] | undefined;
    if (wantsFull) {
      // Read the same app-server's effective MDM/requirements allowlist before creation.
      // A failed or unsupported policy read is not consent to unrestricted access.
      if (!context?.requireRestrictedSandbox) {
        const response = await this.#server.request("configRequirements/read", {}, 5_000).catch(() => null);
        const requirements = object(response).requirements;
        const policy = object(requirements);
        if (Array.isArray(policy.allowedSandboxModes)) allowedModes = policy.allowedSandboxModes;
        requestFull = requirements === null || (typeof requirements === "object" && !Array.isArray(requirements)
          && (policy.allowedSandboxModes == null || allowedModes?.includes("danger-full-access") === true)
          && policy.network == null);
      }
      if (!requestFull) {
        const permissions = { ...selection?.permissions };
        delete permissions.sandbox;
        selection = { ...selection, permissions };
      }
    }
    const initial = selection === undefined ? {} : this.#configurationStart(selection);
    const initialConfig = object(initial.config);
    const params = target.type === "resume" ? { threadId: target.sessionId }
      : {
          cwd: target.cwd,
          ...initial,
          config: {
            ...initialConfig,
            projects: { ...object(initialConfig.projects), ...codexWorkspaceTrustConfig(target.cwd).projects },
          },
        };
    context?.requireCurrent?.();
    let result = (await this.#requestWriter(method, params, target.type === "resume", context).catch(error => {
      if (!requestFull) throw error;
      // No second thread/start: a lost response is not evidence of non-creation.
      throw new Error(`Codex 未确认完全访问，首句未发送。请改选受限模式：${describeError(error)}`);
    })) as {
      thread?: Record<string, unknown>;
      model?: unknown;
      modelProvider?: unknown;
    };
    const threadJson = result.thread;
    const id = threadJson?.id;
    const cwd = threadJson?.cwd;
    if (typeof id !== "string" || typeof cwd !== "string") {
      throw new Error(`app-server 的 ${method} 响应缺少 thread.id/cwd`);
    }
    if (target.type === "resume" && target.sessionId !== id) throw new ActivationError("session_not_found", "Codex 未恢复请求中的原生会话");
    if (isCodexSubagentSource(threadJson?.source, threadJson?.parentThreadId)) {
      throw new ActivationError("session_not_found", "不属于 Codex 的用户会话");
    }
    if (isDesktopAppServer(this.#server)) {
      this.#desktopSuppressed.delete(id);
      // A newer projection may supersede the snapshot, not the native subscription.
      if (existing) {
        delete existing.desktopSubscription;
        existing.tuiAttachPending = false;
      }
    }
    if (newWorker) {
      // Reject aliases of existing or passively attached threads *before* any settings write.
      if ((cwd !== target.cwd && await realpath(cwd) !== await realpath(target.cwd))
        || this.#threads.has(id) || this.#desktopClientProtected.has(id)
        || (Array.isArray(threadJson?.turns) && threadJson.turns.length > 0)) {
        throw new ActivationError("session_not_found", "Codex 未返回指定目录下的新子会话，首句未发送");
      }
      context.requireCurrent?.();
    }
    // thread/resume is the first title authority. Some Desktop/app-server builds
    // omit name from that snapshot; make one exact per-thread read before falling
    // back to the last confirmed name or the first user message.
    let nativeName = codexObservedThreadName(threadJson ?? {});
    if (target.type === "resume" && nativeName === undefined && isDesktopAppServer(this.#server)) {
      try {
        const read = object(await this.#server.request("thread/read", { threadId: id, includeTurns: false }, 5_000));
        const snapshot = object(read.thread);
        if (snapshot.id === id) nativeName = codexObservedThreadName(snapshot);
      } catch (error) {
        this.#options.log?.(`Codex 会话标题补读失败：${describeError(error)}`);
      }
    }
    const desktop = isDesktopAppServer(this.#server);
    const actualSpawnMode = desktop ? "headless" : spawnMode;
    // Record the exact App-created Desktop identity before configuring it. A
    // failed configuration can then resume this ID without passive discovery.
    if (desktop && target.type === "new") this.#rememberDesktopThread(id);
    await context?.onCreated?.({ sessionId: this.#publicSessionId(id), spawnMode: actualSpawnMode });
    if (newWorker) context.requireCurrent?.();
    let workerPermissionNotice: string | undefined;
    const verifyNativeSandbox = wantsFull || (newWorker && context.requireRestrictedSandbox === true && !selection?.permissions?.sandbox);
    if (verifyNativeSandbox) {
      // A managed backend may accept thread/start but narrow the sandbox. Keep
      // the exact native policy, not a reconstructed set of filesystem roots.
      const native = this.#effectiveSettings.get(id) ?? object(result);
      const sandbox = codexPermissions(native)?.sandbox;
      if (sandbox === "readOnly" || sandbox === "workspaceWrite") {
        if (allowedModes && !allowedModes.includes(sandbox === "readOnly" ? "read-only" : "workspace-write")) {
          throw new Error("Codex 返回的沙箱不符合管理员要求，首句未发送");
        }
        workerPermissionNotice = sandbox === "readOnly" ? "完全访问未生效，实际只读" : "完全访问未生效，实际为工作区可写";
        selection = { ...selection, permissions: { ...selection?.permissions, sandbox } };
      } else if (!requestFull || sandbox !== "dangerFullAccess") {
        throw new Error("Codex 未确认符合策略的沙箱，首句未发送");
      }
      result = { ...result, ...native };
    }
    if (selection !== undefined) result = await this.#configureLaunch(id, selection, object(result), verifyNativeSandbox);
    if (existing !== undefined && !this.#isCurrentReconcile(existing, existingGeneration!)) {
      // A native turn/revert observed while resume was pending owns the newer projection.
      await this.#waitForReconcile(existing);
      return { sessionId: this.#publicSessionId(id), spawnMode: actualSpawnMode };
    }
    if (needsTerminalTrust && target.type === "resume") await prepareCodexWorkspace(this.#server, cwd);
    // Resuming an attached thread keeps its source sequence, pending interactions and queue.
    // Native replay announces a new epoch itself if the verified history was rewritten.
    const thread: ThreadState = existing ?? this.#newThreadState(id, cwd, {
      name: codexObservedThreadName(threadJson ?? {}),
      model: typeof result.model === "string" ? result.model : undefined,
      spawnMode: actualSpawnMode,
    });
    thread.cwd = cwd;
    if (actualSpawnMode === "tui") thread.spawnMode = "tui";
    // A missing name is not a rename-to-empty. Preserve the last native title
    // until an explicit thread/name/updated clear notification arrives.
    if (nativeName !== undefined) thread.name = nativeName;
    this.#applyNativeSettings(thread, result);
    thread.permissions = codexPermissions(result) ?? thread.permissions;
    if (codexPermissions(result)) this.#rememberSettings(id, object(result));
    this.#threads.set(id, thread);
    if (isDesktopAppServer(this.#server)) {
      this.#desktopThreads.add(id);
      this.#rememberDesktopThread(id);
    }
    void this.#checkSandboxReadiness(thread);
    void this.#refreshIntegrationCatalog(thread);
    await this.#queueReconcile(thread, generation =>
      this.#hydrateNativeHistory(thread, threadJson, generation));
    await this.#waitForReconcile(thread);
    // A replay/rollout failure is an unresolved source state. Keep the thread visible so
    // the adapter can retry, but never publish a ready checkpoint for an unverified graph.
    thread.sourceReady = thread.historyError === undefined;
    // #publishMetadataEvent 里会一并补发 capabilities（按 thread 粒度），无需重复。
    this.#publishMetadataEvent(thread);
    if (existing !== undefined) this.#touchSource(thread);
    // 历史由设备的有界 session.sync 请求加载，metadata 不附带无人请求的整图。
    try { await this.#openHeadWindow(id, cwd, actualSpawnMode, context?.requireCurrent); }
    catch (error) {
      // A failed local window must not leave a new idle subscription holding the writer lock.
      // Existing/running work keeps its native lifecycle and is never interrupted by this cleanup.
      if (existing === undefined && thread.queue.length === 0 && canDispatchMessage(this.#inputState(thread))) {
        this.#deactivateThread(id, "Codex 终端窗口启动失败");
      }
      throw error;
    }
    if (newWorker && selection) {
      // A native settings notification during hydration can supersede thread/start.
      context.requireCurrent?.();
      this.#confirmConfiguration(selection, this.#effectiveSettings.get(id) ?? object(result));
    }
    this.#options.log?.(`Codex 会话已激活：${id}（cwd=${cwd}）`);
    return { sessionId: this.#publicSessionId(id), spawnMode: actualSpawnMode,
      ...(workerPermissionNotice ? { workerPermissionNotice } : {}) };
  }

  #activationSpawnMode(requested: SpawnMode | undefined, legacyCodexSpawn: boolean): "tui" | "headless" {
    if (isDesktopAppServer(this.#server)) return "headless";
    const canOpenWindow = (process.platform === "win32" || process.platform === "darwin") && hasDesktopSession();
    if (requested === "tui" && !legacyCodexSpawn) {
      if (this.#options.headless === true) {
        throw new ActivationError("spawn_failed", "此 Linux CLI Host 仅支持无头 Codex 会话；请更新手机 App 使用自动启动模式");
      }
      if (orbisEnvironment(process.env, "CODEX_HEAD") === "0") {
        throw new ActivationError("spawn_failed", "Codex TUI 已由 Host 配置关闭；请使用自动或无头启动模式");
      }
      if (!canOpenWindow) throw new ActivationError("spawn_failed", "此 Host 没有可用的 Codex 终端窗口；请使用自动或无头启动模式");
      return "tui";
    }
    if (requested === "headless" || this.#options.headless === true
      || orbisEnvironment(process.env, "CODEX_HEAD") === "0") return "headless";
    if (requested === "auto" || legacyCodexSpawn) return canOpenWindow ? "tui" : "headless";
    // Keep the legacy default for callers that do not send spawnMode.
    return "tui";
  }

  /**
   * 在电脑上开一个可见终端跑官方 codex TUI（`--remote` attach 到本 app-server）。
   * 实测（2026-09-14）：`--remote` 不绕过本地 session 解析——rollout 首轮对话才落盘，
   * 所以窗口先开、内嵌等待循环轮询 rollout，一落盘立即自动 attach。
   * endpoint 未知（测试桩 / app-server 未就绪）时静默跳过；`ORBIS_CODEX_HEAD=0` 关掉。
   */
  async #openHeadWindow(sessionId: string, cwd: string, spawnMode?: "tui" | "headless", requireCurrent?: () => void): Promise<void> {
    // 桌面版那条后端自己就是「有头」：Codex Desktop GUI 就是它的窗口。再开一个终端 TUI
    // 会在用户那里凭空多出一个客户端，而且存活检测靠轮询 `--remote <端点>` 的 TUI 进程
    // ——GUI 永远不会出现在那份名单里，窗口“消失”后还会把会话误标成离线。
    if (isDesktopAppServer(this.#server)) return;
    if (this.#options.headless === true || spawnMode === "headless") return;
    if (orbisEnvironment(process.env, "CODEX_HEAD") === "0") return;
    const endpoint = this.#server.endpoint;
    if (endpoint === undefined) return;
    const opener = this.#options.openHeadWindow ?? defaultOpenHeadWindow;
    const codexCommand = this.#server.codexCommand;
    let window: { key: string; connection: CodexTerminalConnection } | undefined;
    try {
      window = await this.#createTerminalConnection(sessionId);
      requireCurrent?.();
      await opener({ sessionId, cwd, endpoint: window.connection.endpoint, ...(codexCommand === undefined ? {} : { codexCommand }) });
    }
    catch (error) {
      if (window !== undefined) this.#releaseTerminalConnection(window.key);
      throw new ActivationError("spawn_failed", `无法打开 Codex 终端窗口：${describeError(error)}`);
    }
    const { key, connection } = window;
    this.#options.log?.(
      `Codex 终端启动请求已受理（等待 TUI attach）：sessionId=${sessionId} cwd=${cwd} endpoint=${endpoint}`,
    );
    // 看门狗只跟「生产开窗」：endpoint 未定义（测试桩 / app-server 未就绪）或
    // 显式关掉 HEAD 时不启。开窗的启动器建好窗口就退出，没法靠 child.on("exit")
    // ——只能轮询真正的 codex/node TUI 进程。
    // Selection may complete while Terminal is opening. Never overwrite a newer binding.
    if (connection.selectedThreadId === undefined || connection.selectedThreadId === sessionId) this.#trackHeadWindow(sessionId, key);
  }

  #trackHeadWindow(sessionId: string, windowKey: string, respectSetting = true): void {
    if (respectSetting && orbisEnvironment(process.env, "CODEX_HEAD") === "0") return;
    this.#windowKeyByThread.set(sessionId, windowKey);
    this.#headWindows.add(sessionId);
    this.#startHeadWatcher();
  }

  #startHeadWatcher(): void {
    if (this.#watcher !== undefined) return;
    this.#watcher = setInterval(() => {
      void this.#checkHeadWindows().catch((error: unknown) => {
        this.#options.log?.(`Codex 有头窗口看门狗出错：${describeError(error)}`);
      });
    }, 5_000);
    this.#watcher.unref?.();
  }

  #stopHeadWatcher(): void {
    if (this.#watcher === undefined) return;
    clearInterval(this.#watcher);
    this.#watcher = undefined;
  }

  /**
   * 轮询本机进程，找出「attach 到本 app-server 的 codex TUI」。开窗的启动器建好窗口
   * 就退了，所以只认真正的 TUI 进程（codex.exe / 跑 codex.js
   * 的 node.exe）——它们的命令行里有 `--remote <本端点>`。powershell 宿主不算（它即便
   * 在 codex 退出后还会因 -NoExit 留着，不能拿来当「会话还活着」）。
   */
  async #checkHeadWindows(): Promise<void> {
    if (this.#headWindows.size === 0 && this.#terminalConnections.size === 0) {
      this.#stopHeadWatcher();
      return;
    }
    const tracked = [...this.#headWindows].map(id => ({ id, key: this.#windowKeyByThread.get(id) }));
    const connections = new Map(this.#terminalConnections);
    const endpoints = [...this.#terminalConnections.values()].map(window => window.connection.endpoint);
    const alive = await this.#pollTuiProcesses(endpoints);
    for (const { id, key } of tracked) {
      const window = key === undefined ? undefined : this.#terminalConnections.get(key);
      if (!window || key === undefined) continue;
      // A poll can finish after this window has switched or closed.
      if (this.#windowKeyByThread.get(id) !== key || this.#terminalConnections.get(key) !== window) continue;
      if (alive.has(window.connection.endpoint)) {
        this.#headWindowSeen.add(key);
        const thread = this.#threads.get(id);
        if (thread?.tuiAttachPending) void this.#attachTuiThread(thread);
        continue;
      }
      if (!this.#headWindowSeen.has(key)) continue; // Native terminal startup has not been observed yet.
      this.#deactivateThread(id, "Codex TUI 窗口已关闭");
    }
    // A duplicate view of the same native thread, or a terminal switched to a
    // Desktop-owned thread, has no separate card but still owns its listener.
    for (const [key, window] of connections) {
      if (this.#terminalConnections.get(key) !== window || !this.#headWindowSeen.has(key)
        || alive.has(window.connection.endpoint) || [...this.#windowKeyByThread.values()].includes(key)) continue;
      this.#headWindowSeen.delete(key);
      this.#releaseTerminalConnection(key);
    }
  }

  async #pollTuiProcesses(endpoints: readonly string[]): Promise<Set<string>> {
    if (this.#options.pollTuiProcesses !== undefined) {
      const poll = this.#options.pollTuiProcesses;
      const results = await Promise.all(endpoints.map(async endpoint => (await poll(endpoint)).size > 0 ? endpoint : undefined));
      return new Set(results.filter((endpoint): endpoint is string => endpoint !== undefined));
    }
    if (process.platform === "darwin") {
      return new Set([...(await listMacCodexTuisByEndpoint(endpoints))].filter(([, items]) => items.length > 0).map(([endpoint]) => endpoint));
    }
    return new Promise((resolve, reject) => {
      const script = `Get-CimInstance Win32_Process -Filter "Name='codex.exe' OR Name='node.exe'" -Property CommandLine | ForEach-Object { $_.CommandLine }`;
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
      });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
      child.on("error", reject);
      child.on("exit", code => {
        if (code !== 0) { reject(new Error(`无法核对 Codex 终端进程（code=${code ?? "signal"}）`)); return; }
        resolve(codexTerminalEndpoints(out, endpoints));
      });
    });
  }

  /**
   * 单 thread 因 TUI 关闭而下线：从活跃表移除、清掉它的审批（按拒绝回，别挂 turn）、
   * 退出口径广播 offline 让手机删卡。onOffline 复用 app-server 整体退出那条路径——
   * 对 Host 而言都是「这几个 runtimeId 掉线了，逐个广播」。
   */
  #deactivateThread(threadId: string, reason: string, preserveApproval = false, preserveTerminalConnection = false): void {
    const thread = this.#threads.get(threadId);
    if (thread === undefined) return;
    thread.closing = true; clearTimeout(thread.compactStartTimer);
    if (thread.managedTurn) {
      const mt = thread.managedTurn;
      delete thread.managedTurn;
      this.#finishManagedTurn(thread, mt, { ok: false, outcome: "aborted", text: mt.assistantTexts.join("\n\n") }, false);
    }
    for (const item of thread.queue.splice(0)) {
      if (!item.silentUserBubble) {
        this.#queueEvent(thread, { type: "message.queued", queueId: item.messageId,
          text: item.text, delivery: item.delivery, state: "rejected", error: reason });
      }
      const receipt = thread.managedReceipts?.get(item.messageId);
      if (receipt) receipt.status = "failure";
      item.managedTurn?.settle({ ok: false, outcome: "error", text: "", errorMessage: reason });
    }
    for (const item of thread.queueResults.values()) if (item.state === "accepted") this.#queueEvent(thread, { ...item, state: "unconfirmed", error: reason });
    for (const id of thread.pendingStops.keys()) this.#commandResult(thread.id, id, false, reason, "unconfirmed");
    thread.pendingStops.clear();
    this.#cancelSourcePublish(thread);
    this.#toolCapture?.invalidate(this.#publicSessionId(threadId));
    this.#toolInventories.delete(threadId);
    const toolReader = this.#toolContentReaders.get(threadId);
    this.#toolContentReaders.delete(threadId); if (toolReader) void toolReader.dispose();
    const metadata = this.threadMetadata(thread);
    this.#setCompaction(thread, "unavailable");
    thread.asyncInputs.close("owner_closed");
    this.#permissionUpdates.get(threadId)?.reject(new Error(reason));
    this.#permissionUnconfirmed.delete(threadId);
    this.#effectiveSettings.delete(threadId);
    this.#observedSettings.delete(threadId);
    for (const [requestId, approval] of this.#approvals) {
      if (approval.threadId !== threadId) continue;
      clearTimeout(approval.timer);
      if (approval.submitted === undefined && !preserveApproval) approval.serverRequest.respond(approval.interaction.decline);
      this.#emit(threadId, { type: "interaction.cancelled", requestId, reason: "owner_closed" });
      for (const commandId of approval.submitted?.commandIds ?? []) this.#commandResult(threadId, commandId, false, reason, "unconfirmed");
      this.#approvals.delete(requestId);
    }
    this.#predictions.forgetThread(threadId);
    this.#threads.delete(threadId);
    this.#desktopThreads.delete(threadId);
    // A pending resume can subscribe this connection after the window has gone away.
    // Release only once that request has settled, so it cannot reattach a closed view.
    void (async () => {
      try { await thread.tuiAttachPromise; } catch { /* The subscription may still have succeeded. */ }
      if (thread.desktopRelease) await thread.desktopRelease;
      if (thread.permissionRecoveryPromise) await thread.permissionRecoveryPromise;
      if (thread.closingInterruptPromise) await thread.closingInterruptPromise;
      if (thread.desktopSubscription !== "released" && !this.#threads.has(threadId)) await this.#server.request("thread/unsubscribe", { threadId });
    })().catch(error => {
      this.#options.log?.(`Codex 会话解除订阅失败（thread=${threadId}）：${describeError(error)}`);
    });
    this.#headWindows.delete(threadId);
    const windowKey = this.#windowKeyByThread.get(threadId);
    this.#windowKeyByThread.delete(threadId);
    if (windowKey === undefined) {
      this.#headWindowSeen.delete(threadId);
    } else {
      this.#headWindowSeen.delete(windowKey);
      if (!preserveTerminalConnection) this.#releaseTerminalConnection(windowKey);
    }
    this.#options.log?.(`Codex 会话已下线：${threadId}（${reason}）`);
    this.onMetadataChange?.();
    this.onOffline?.(reason, [metadata]);
  }

  /** Resume/start/fork subscribe and supply settings, but their item IDs are view-local.
   * Only full turns/list (also used by reconciliation and revert) can seed canonical IDs.
   * Caller buffers notifications and owns the generation throughout this native read.
   */
  async #hydrateNativeHistory(thread: ThreadState, snapshot: Record<string, unknown> | undefined,
    generation: number): Promise<void> {
    try {
      if (typeof snapshot?.path === "string" && isAbsolute(snapshot.path)) thread.rolloutPath = snapshot.path;
      const revision = await this.#rolloutRevision(thread);
      const turns = await this.#listAllTurns(thread.id);
      if (!this.#isCurrentReconcile(thread, generation)) return;
      if (this.#nativeReadLagsStream(thread, turns)) return;
      thread.rolloutRevision = revision;
      this.#replayTurns(thread, turns);
      // Legacy rollouts can have no native items. Never use the synthesized resume view
      // as fallback; full native items always take precedence over on-disk history.
      if (thread.historyError === undefined && thread.itemOrder.length === 0 && turns.length > 0) {
        await this.#replayFromRollout(thread, new Set(turns.map(turn => object(turn).id as string)));
      }
    } catch (error) {
      if (!this.#isCurrentReconcile(thread, generation)) return;
      this.#setCompaction(thread, "unavailable");
      thread.historyError = describeError(error);
      thread.sourceReady = false;
      this.#options.log?.(`Codex 原生历史加载失败（thread=${thread.id}）：${thread.historyError}`);
    }
  }

  /** Rebuild from full native turns, including after revert. Previous Entries are only
   * an invalidation baseline; they never supply the current parent edges or order.
   */
  #replayTurns(thread: ThreadState, turns: unknown[], epochStarted = false): boolean {
    const canonicalIds = new Set<string>();
    for (const value of turns) {
      const turn = object(value);
      if (!Array.isArray(turn.items)) continue;
      const idsInTurn = new Set<string>();
      for (const value of turn.items) {
        const item = object(value);
        if (typeof item.id !== "string") continue;
        const id = codexEntryItemId(item.id, item.type, turn.id);
        if (idsInTurn.has(item.id) || canonicalIds.has(id)) {
          thread.historyError = "codex_native_history_invalid";
          return false;
        }
        idsInTurn.add(item.id);
        canonicalIds.add(id);
      }
    }
    // The previous graph is only an invalidation baseline. It must never contribute parent
    // edges or ordering to the new graph; those come exclusively from the current native turns.
    const previous = new Map(thread.entries.map((entry) => [entry.entryId, entry]));
    const prior = {
      entries: thread.entries,
      sourceCommittedEntries: thread.sourceCommittedEntries,
      itemOrder: thread.itemOrder,
      committedItemCount: thread.committedItemCount,
      completedItems: thread.completedItems,
      entryTurns: thread.entryTurns,
      turnOrder: thread.turnOrder,
      liveMessages: thread.liveMessages,
      liveTools: thread.liveTools,
      historyError: thread.historyError,
      pendingReview: thread.pendingReview,
      turnInProgress: thread.turnInProgress,
      turnId: thread.turnId,
      turnStartedAt: thread.turnStartedAt,
      lastTurn: thread.lastTurn,
      streamingMessageId: thread.streamingMessageId,
      persistedMessageMappings: thread.persistedMessageMappings,
    };
    thread.entries = [];
    thread.sourceCommittedEntries = [];
    delete thread.historyError;
    thread.itemOrder = [];
    // Replace mutable indexes instead of clearing them in place. `prior` keeps the old Map
    // for conflict rollback; mutating it here would make rollback lose completed-item state.
    thread.completedItems = new Map();
    delete thread.pendingReview;
    thread.committedItemCount = 0;
    thread.entryTurns = new Map();
    thread.turnOrder = [];
    // A replay replaces the native source projection, including its running lifecycle. Do not
    // carry the previous turn identity into a reverted/resumed history: a later completion event
    // must be accepted only for the turn represented by this snapshot.
    thread.turnInProgress = false;
    thread.turnId = undefined;
    thread.turnStartedAt = undefined;
    thread.lastTurn = epochStarted ? undefined : prior.lastTurn;
    thread.streamingMessageId = undefined;
    thread.persistedMessageMappings = [];
    thread.liveMessages = new Map();
    thread.liveTools = new Map();
    for (const turn of turns) {
      if (turn === null || typeof turn !== "object") continue;
      const turnRecord = turn as Record<string, unknown>;
      const turnStatus = turnRecord.status;
      const turnRunning = turnStatus === "inProgress" || turnStatus === "in_progress";
      const activeTurnId = turnRecord.id;
      if (turnRunning) thread.turnInProgress = true;
      if (turnRunning && typeof activeTurnId === "string" && activeTurnId.length > 0) {
        thread.turnId = activeTurnId;
        const startedAt = turnRecord.startedAt;
        if (typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt >= 0) {
          // app-server notifications use epoch seconds; tolerate millisecond snapshots too.
          thread.turnStartedAt = startedAt < 1_000_000_000_000 ? startedAt * 1_000 : startedAt;
        } else if (activeTurnId === prior.turnId) thread.turnStartedAt = prior.turnStartedAt;
      }
      const items = (turn as { items?: unknown }).items;
      if (!Array.isArray(items)) continue;
      // turn.id 就是历史回退的边界单位（`thread/revert` 的 beforeTurnId），顺手记下来。
      const turnId = (turn as { id?: unknown }).id;
      const owner = typeof turnId === "string" && turnId.length > 0 ? turnId : undefined;
      if (owner !== undefined && !thread.turnOrder.includes(owner)) thread.turnOrder.push(owner);
      const replies = items.map(object).filter(item => item.type === "agentMessage");
      const reviewReplies = new Set(replies.map(extractContentText));
      // Native wakeups have a suppressed user prompt. Rebuild their single reply
      // with the same ID as turn/completed, not one entry per intermediate item.
      const backgroundReplay = this.#profile.role === "bot_foreman" && !turnRunning && items.some(raw => {
        const item = object(raw);
        return item.type === "userMessage" && !this.#itemToMessage(thread, item);
      });
      for (const item of items) {
        if (item !== null && typeof item === "object") {
          let record = withCodexEntryItemId(item as Record<string, unknown>, owner);
          this.#noteItem(thread, record);
          // FT-G12-LIVE-01: reasoning, messages and activity rows carry no status. Without a
          // completion signal an active read leaves them neither running nor complete, and every
          // later item of the turn stays in live. Native completedAtMs (the evidence compaction
          // already uses), a completion observed before this read, or a row that never becomes an
          // Entry each make the row committable. An observed completion is final content and the
          // read may lag it; order still comes from this read, and the next read after commit
          // restores native content authority.
          const completedAtMs = record.completedAtMs;
          const itemFinished = record.status === "completed" || record.status === "failed" || record.status === "declined"
            || typeof completedAtMs === "number" && Number.isFinite(completedAtMs) && completedAtMs >= 0;
          const knownCanonical = typeof record.id === "string" && previous.has(record.id);
          const observed = typeof record.id === "string" ? prior.completedItems.get(record.id) : undefined;
          const observedComplete = observed !== undefined;
          if (observed !== undefined) record = observed.item;
          if (backgroundReplay && isProseStream(record)) {
            if (record.id !== replies.at(-1)?.id) {
              this.#completeItem(thread, { id: record.id }, owner);
              continue;
            }
            record = { id: record.id, type: "agentMessage", text: backgroundAssistantText(replies.map(extractContentText)) };
          }
          if (this.#hiddenItem(record) || (turnRunning && this.#backgroundTurn(thread) && isProseStream(record))) {
            this.#completeItem(thread, { id: record.id }, owner);
            continue;
          }
          if (record.type === "exitedReviewMode" && (reviewReplies.has(String(record.review)) || turnRunning && !knownCanonical)) {
            if (turnRunning && owner && !reviewReplies.has(String(record.review))) {
              thread.pendingReview = { item: record, turnId: owner };
              continue;
            }
            record = { ...record, review: undefined };
          }
          const orderOnly = !isToolItem(record) && this.#itemToMessage(thread, record) === undefined;
          const itemRunning = !observedComplete && !orderOnly && (record.status === "inProgress" || record.status === "in_progress"
            || (turnRunning && !itemFinished && !knownCanonical && (isProseStream(record) || isToolItem(record))));
          record = this.#projectToolItem(thread, record, itemRunning ? "started" : "finished", owner);
          if (turnRunning && itemRunning) {
            const itemMessage = toolCallMessage(record) ?? this.#itemToMessage(thread, record);
            if (itemMessage !== undefined) {
              if (isProseStream(record) && typeof record.id === "string") thread.streamingMessageId = record.id;
              const known = prior.liveMessages.get(itemMessage.messageId);
              thread.liveMessages.set(itemMessage.messageId, known ?? {
                message: itemMessage,
                finished: false,
                contentComplete: !isProseStream(record),
              });
            }
            const itemTool = toolCallInfo(record);
            if (itemTool !== undefined) {
              thread.liveTools.set(itemTool.toolCallId, prior.liveTools.get(itemTool.toolCallId) ?? {
                toolCallId: itemTool.toolCallId,
                toolName: itemTool.toolName,
                state: "started",
                summary: record.orbisToolSummary as ToolSummary,
              });
            }
          }
          if (!itemRunning && (!turnRunning || itemFinished || knownCanonical || observedComplete || orderOnly || record.type === "userMessage")) {
            this.#completeItem(thread, record, owner);
          }
        }
      }
    }
    // A finished item can still wait behind an earlier running item. It belongs to
    // the live inventory until that prefix can be committed in native item order.
    for (const { item } of thread.completedItems.values()) {
      if (this.#hiddenItem(item) || (this.#backgroundTurn(thread) && isProseStream(item))) continue;
      const raw = toolCallMessage(item) ?? this.#itemToMessage(thread, item);
      if (raw !== undefined) {
        const message = withClientMessageId(item, raw);
        thread.liveMessages.set(message.messageId, {
          message, finished: true, contentComplete: true, persistedEntryId: raw.messageId,
        });
      }
      const tool = toolCallInfo(item);
      if (tool !== undefined) thread.liveTools.set(tool.toolCallId, {
        toolCallId: tool.toolCallId, toolName: tool.toolName, state: "finished",
        summary: item.orbisToolSummary as ToolSummary, isError: tool.isError,
      });
    }
    if (thread.historyError !== undefined) {
      // Invalid native batches still roll back; disagreement with our cache does not.
      thread.entries = prior.entries;
      thread.preparer.invalidate();
      thread.sourceCommittedEntries = prior.sourceCommittedEntries;
      thread.itemOrder = prior.itemOrder;
      thread.committedItemCount = prior.committedItemCount;
      thread.completedItems = prior.completedItems;
      if (prior.pendingReview) thread.pendingReview = prior.pendingReview;
      else delete thread.pendingReview;
      thread.entryTurns = prior.entryTurns;
      thread.turnOrder = prior.turnOrder;
      thread.liveMessages = prior.liveMessages;
      thread.liveTools = prior.liveTools;
      thread.turnInProgress = prior.turnInProgress;
      thread.turnId = prior.turnId;
      thread.turnStartedAt = prior.turnStartedAt;
      thread.lastTurn = prior.lastTurn;
      thread.streamingMessageId = prior.streamingMessageId;
      thread.persistedMessageMappings = prior.persistedMessageMappings;
      return false;
    }
    const rewritten = prior.entries.some((old, index) => !isDeepStrictEqual(thread.entries[index], old));
    const normalizeToolSummary = (message: unknown): unknown => {
      if (message === null || typeof message !== "object") return message;
      const value = structuredClone(message) as Record<string, unknown>;
      const normalize = (summary: unknown): void => {
        if (summary === null || typeof summary !== "object") return;
        delete (summary as Record<string, unknown>).order;
      };
      for (const part of (Array.isArray(value.content) ? value.content : [])) {
        if (part && typeof part === "object") normalize((part as Record<string, unknown>).summary);
      }
      normalize(value.toolSummary);
      return value;
    };
    const priorById = new Map(prior.entries.map(entry => [entry.entryId, entry]));
    const nativeContentChanged = thread.entries.some(entry => {
      const old = priorById.get(entry.entryId);
      if (!old) return false;
      return !isDeepStrictEqual(normalizeToolSummary(object(old.data).message), normalizeToolSummary(object(entry.data).message));
    });
    if (rewritten && nativeContentChanged) this.#toolCapture?.invalidate(this.#publicSessionId(thread.id));
    if (rewritten && !epochStarted) {
      // A missed revert or corrected native item invalidates the old cache generation.
      // Announce the boundary before ready; delayed pages/patches cannot restore old edges.
      thread.sourceEpoch = randomUUID();
      thread.sourceSeq = 0;
      thread.sourceReady = false;
      this.#touchSource(thread);
    }
    for (const id of prior.turnOrder) if (!thread.turnOrder.includes(id)) thread.retiredTurnIds.add(id);
    for (const id of prior.itemOrder) if (!thread.itemOrder.includes(id)) thread.retiredItemIds.add(id);
    for (const id of thread.turnOrder) thread.retiredTurnIds.delete(id);
    for (const id of thread.itemOrder) thread.retiredItemIds.delete(id);
    thread.nativeHistorySignature = nativeHistorySignature(turns);
    thread.sourceCommittedEntries = thread.sourceCommittedEntries.filter(entry =>
      rewritten || !previous.has(entry.entryId));
    thread.nativeSourceDirty = false;
    thread.lastNativeCheckAt = Date.now();
    thread.asyncInputs.replace(turns);
    // Reconciliation can recover a missed completion/new turn as well as history. Keep
    // turn diagnostics bound to that native owner instead of carrying a stale retry forever.
    const latestTurn = object(turns.at(-1));
    // Recover a lost interruption for the turn we were actually tracking. An
    // interrupted tail on initial load or after a revert is not a live event.
    if (!epochStarted && !thread.turnInProgress && prior.turnId !== undefined &&
        latestTurn.id === prior.turnId && latestTurn.status === "interrupted" && prior.turnStartedAt !== undefined) {
      thread.lastTurn = { turnId: prior.turnId, startedAt: prior.turnStartedAt, outcome: "cancelled" };
      thread.stopping = false;
    }
    if (thread.lastError?.turnId !== undefined && thread.lastError.turnId !== latestTurn.id) {
      thread.lastError = undefined;
    }
    if (latestTurn.status === "failed" && latestTurn.error != null && typeof latestTurn.id === "string") {
      thread.lastError = { message: codexErrorMessage(latestTurn.error), willRetry: false, turnId: latestTurn.id };
    } else if (thread.lastError?.willRetry === true
      && latestTurn.status !== "inProgress" && latestTurn.status !== "in_progress") {
      thread.lastError = undefined;
    }
    this.#syncTurnNotification(thread);
    this.#reconcileCompaction(thread, turns);
    for (const [id, target] of thread.pendingStops) {
      const turn = turns.map(object).find(value => value.id === target);
      if (turn && ["completed", "interrupted", "failed"].includes(String(turn.status))) {
        thread.pendingStops.delete(id);
        this.#commandResult(thread.id, id, turn.status === "interrupted", undefined, turn.status === "interrupted" ? "success" : "not_cancelable");
      }
    }
    for (const turn of turns) for (const item of Array.isArray(object(turn).items) ? object(turn).items as unknown[] : []) {
      const row = object(item);
      if (row.type === "userMessage") this.#confirmQueuedMessage(thread, row.clientId);
    }
    const tasks = thread.tasks.replay(turns);
    if (tasks) this.#emit(thread.id, { type: "execution.tasks", tasks });
    return true;
  }

  /**
   * resume 拿不到 items 时的兑底：直接读磁盘 rollout 重建条目图。
   *
   * 旧格式（≈0.20 之前）的 rollout，app-server 的 thread/resume 只给 turns 骨架
   * （items 全空，`itemsView: "summary"`；thread/turns/items/list 与 thread/read 的 includeTurns 也都空），
   * 但 rollout 文件里每条 `event_msg(item_completed)` 都有完整 item——只是 item.type
   * 是 PascalCase（UserMessage/AgentMessage…），映射前先归一化成 camelCase。
   */
  async #replayFromRollout(thread: ThreadState, retainedTurns: Set<string>): Promise<void> {
    const generation = thread.reconcileGeneration;
    const root = this.#rolloutRoot();
    let paths: string[];
    try {
      paths = thread.rolloutPath === undefined
        ? (await readdir(root, { recursive: true }))
          .filter((candidate) => candidate.endsWith(".jsonl") && candidate.split(/[\\/]/).pop()?.includes(thread.id) === true)
          .map((name) => join(root, name))
        : [thread.rolloutPath];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && thread.rolloutPath === undefined) return;
      thread.historyError = "rollout_unreadable";
      return;
    }
    const matches: string[] = [];
    for (const path of paths) {
      try {
        const text = await readFile(path, "utf8");
        const first = parseJsonLine(text.split("\n", 1)[0] ?? "");
        const meta = first?.type === "session_meta" ? first.payload as { id?: unknown } | undefined : undefined;
        if (meta?.id === thread.id) matches.push(text);
      } catch {
        thread.historyError = "rollout_unreadable";
        return;
      }
    }
    // A longer file can be an obsolete pre-revert history. Only the backend's explicit path
    // disambiguates two copies of one Session; directory order and file size cannot.
    if (matches.length > 1) { thread.historyError = "rollout_ambiguous"; return; }
    const text = matches[0];
    if (text === undefined) {
      if (paths.length > 0) thread.historyError = "rollout_session_mismatch";
      return;
    }
    if (!this.#isCurrentReconcile(thread, generation)) return;
    // 同一趟扫描里顺带划出 turn 边界：rollout 的 `turn_context` / `task_started` 都带
    // `turn_id`，item 就归到最近一个边界上。不这么做，磁盘回放出来的条目就没法参与
    // 历史树的「从这里继续」（revert 要的是 turn id）。
    let currentTurnId: string | undefined;
    const lines = text.split("\n");
    for (const [index, line] of lines.entries()) {
      if (line.trim().length === 0) continue;
      const parsed = parseJsonLine(line);
      if (parsed === undefined) {
        // A file can be observed halfway through appending its final line. Never cross a
        // malformed line in the middle and splice unrelated suffixes onto the last good node.
        if (index !== lines.length - 1) thread.historyError = "rollout_invalid";
        break;
      }
      const payload = typeof parsed.payload === "object" && parsed.payload !== null
        ? (parsed.payload as { item?: unknown; turn_id?: unknown })
        : undefined;
      const turnId = typeof payload?.turn_id === "string" && payload.turn_id.length > 0
        ? payload.turn_id
        : undefined;
      if (turnId !== undefined) currentTurnId = turnId;
      const eventType = (payload as { type?: unknown } | undefined)?.type;
      if (eventType !== "item_started" && eventType !== "item_completed") continue;
      const item = payload?.item;
      if (item === null || typeof item !== "object") continue;
      // Even a legacy fallback must stay inside the authoritative retained prefix.
      // Disk writes may lag a revert and still contain removed turns.
      if (currentTurnId === undefined || !retainedTurns.has(currentTurnId)) continue;
      const normalized = withCodexEntryItemId(normalizeItemTypes(item as Record<string, unknown>), currentTurnId);
      this.#noteItem(thread, normalized);
      if (eventType === "item_completed") this.#completeItem(thread, normalized, currentTurnId);
    }
  }

  // ── 手机命令入口（host-service 的 runtime.command 路由到这里） ────────────────

  /**
   * 处理一条 runtime.command。返回 false 表示不认识（上层回 `unsupported_command`）。
   * `commandId` 用于 `command.result` 回执（APP 用它跟踪在途命令、展示错误）；
   * `threadId` 由 dispatchCommand 从 runtimeId（`codex:<threadId>`）反解。
   * 测试直接调 handleCommand 时可以不带后两个参数。
   */
  handleCommand(command: RuntimeCommand, commandId?: string, threadId?: string): boolean {
    // 未带 threadId（裸 `codex` runtimeId / 直调）：落到最近激活的 thread（单会话时代的语义）。
    const thread = threadId !== undefined
      ? this.#threads.get(threadId)
      : [...this.#threads.values()].at(-1);
    if (thread && command.type === "slash.execute" && this.#rejectProtectedInput(thread, commandId)) return true;
    switch (command.type) {
      case "user_message": {
        if (thread === undefined) {
          this.#options.log?.("收到 user_message 但没有活跃 Codex 会话；忽略（手机应先 session.activate）");
          this.#commandResult(threadId, commandId, false, "没有活跃的 Codex 会话，请重新激活");
          return true;
        }
        // The device protocol reports rejection via command.result; handled only means we recognized the command.
        void this.#submitMessage(thread, command, commandId);
        return true;
      }
      case "user_message.cancel": {
        // 只能撤回还没开跑的排队消息；已在跑的 turn 用 stop 打断（与 Pi 一致）。
        if (thread === undefined) {
          this.#commandResult(threadId, commandId, false, "runtime_offline", "failure"); return true;
        }
        const index = thread.queue.findIndex((item) => item.messageId === command.messageId);
        const removed = index < 0 ? undefined : thread.queue.splice(index, 1)[0];
        if (removed === undefined) {
          this.#commandResult(threadId, commandId, false, "消息已送达或不存在", "already_delivered");
          return true;
        }
        if (!removed.silentUserBubble) {
          this.#queueEvent(thread, {
            type: "message.queued",
            queueId: removed.messageId,
            text: removed.text,
            delivery: removed.delivery,
            state: "cancelled",
          });
        }
        const receipt = thread.managedReceipts?.get(removed.messageId);
        if (receipt) receipt.status = "cancelled";
        removed.managedTurn?.settle({ ok: false, outcome: "aborted", text: "" });
        this.#commandResult(threadId, commandId, true, undefined, "cancelled");
        return true;
      }
      case "stop": {
        if (thread?.turnId === undefined || !thread.turnInProgress) {
          this.#commandResult(threadId, commandId, false, "没有可停止的回合", "not_cancelable");
        } else if (thread.stopping) {
          this.#commandResult(thread.id, commandId, false, "停止正在处理中", "not_cancelable");
        } else {
          thread.stopping = true;
          const turnId = thread.turnId;
          if (commandId) thread.pendingStops.set(commandId, turnId);
          this.#commandResult(thread.id, commandId, true, undefined, "pending");
          void this.#server.request("turn/interrupt", { threadId: thread.id, turnId }).catch(error => {
            if (commandId && !thread.pendingStops.delete(commandId)) return;
            this.#commandResult(thread.id, commandId, false, describeError(error), error instanceof CodexRequestError && error.outcome === "unconfirmed" ? "unconfirmed" : "failure");
            if (thread.turnId === turnId) thread.stopping = false;
          });
        }
        return true;
      }
      case "interaction.respond": {
        if (thread?.asyncInputs.has(command.requestId)) {
          try {
            if (command.extensionId !== "codex") throw new Error("提问不属于当前会话");
            thread.asyncInputs.respond(command.requestId, command.response, commandId,
              (text, messageId) => this.#sendAsyncAnswer(thread, text, messageId));
            this.#publishInteractions(thread.id);
          } catch (error) { this.#commandResult(thread.id, commandId, false, describeError(error)); }
          return true;
        }
        this.#resolveApproval(command, commandId, thread?.id);
        return true;
      }
      case "session.sync": {
        if (thread !== undefined) void this.#recoverPermissions(thread);
        const publish = () => {
          try {
            if (thread === undefined || this.#threads.get(thread.id) !== thread) throw new Error("session_not_found");
            this.#publishSnapshot(thread, command);
            this.#publishInteractions(thread.id);
            this.#publishDelivery(thread);
            this.#emit(thread.id, thread.activity);
            this.#commandResult(threadId, commandId, true);
          } catch (error) {
            this.#commandResult(threadId, commandId, false, describeError(error));
          }
        };
        if (thread !== undefined && command.range === "preview" && Date.now() - thread.lastNativeCheckAt >= 15_000) {
          void this.#pollNativeSource(thread, true).then(publish).catch(error => {
            this.#commandResult(threadId, commandId, false, describeError(error));
          });
        } else publish();
        return true;
      }
      case "permissions.update": {
        if (thread === undefined) return this.#slashNoSession(threadId, commandId);
        void this.#updatePermissions(thread, command.settingId, command.value, commandId);
        return true;
      }
      case "slash.execute": {
        // §9.1：slash 只走这条车道。codex 把能兑现的子集映射到 app-server RPC，
        // 未声明的命令回失败（App 菜单来自 capabilities，正常不会发到这里）。
        return this.#executeSlash(command.name, command.args, thread, threadId, commandId, command.messageId);
      }
      default:
        return false;
    }
  }

  /** Interrupting can drain an existing follow-up before a settings write. Never cancel or replay that queue. */
  canInterruptForWorkerSettings(runtimeId: string, turnId: string): boolean {
    const id = this.#threadIdOf(runtimeId);
    const thread = id === undefined ? undefined : this.#threads.get(id);
    return !!thread && thread.turnInProgress && thread.turnId === turnId && !thread.stopping && !thread.turnStartPending &&
      !thread.queue.length && !thread.nativeMutationPromise && !configurationMutationError(this.#inputState(thread));
  }

  // Completion drains queued messages synchronously; an idle projection alone is not a
  // safe write barrier. Recheck native identity and admission state at the actual write.
  canApplyAfterWorkerInterrupt(runtimeId: string, turnId: string): boolean {
    const id = this.#threadIdOf(runtimeId);
    const thread = id === undefined ? undefined : this.#threads.get(id);
    return !!thread && thread.lastTurn?.turnId === turnId && thread.lastTurn.outcome === "cancelled" &&
      !thread.turnInProgress && !thread.turnId && !thread.turnStartPending && !thread.queue.length &&
      !thread.nativeMutationPromise && !configurationMutationError(this.#inputState(thread));
  }

  /** Unlike dispatchCommand, report whether the message was admitted, not whether its type was recognized. */
  async submitBotMessage(runtimeId: string, commandId: string, command: Extract<RuntimeCommand, { type: "user_message" }>, checkLaunch?: () => boolean): Promise<boolean> {
    const id = this.#threadIdOf(runtimeId);
    const thread = id === undefined ? undefined : this.#threads.get(id);
    if (!thread || !this.ownsRuntime(runtimeId)) return false;
    return this.#submitMessage(thread, command, commandId, checkLaunch);
  }

  #rejectProtectedInput(thread: ThreadState, commandId?: string): boolean {
    if (!this.#desktopClientProtected.has(thread.id)) return false;
    this.#commandResult(thread.id, commandId, false, "历史已回退，桌面刷新正在恢复；请稍后重试", "failure");
    return true;
  }

  async #submitMessage(thread: ThreadState, command: Extract<RuntimeCommand, { type: "user_message" }>, commandId?: string, checkLaunch?: () => boolean): Promise<boolean> {
    if (this.#rejectProtectedInput(thread, commandId)) return false;
    if (this.#needsDesktopResume(thread)) {
      try { await this.#resumeDesktopSubscription(thread); }
      catch (error) { this.#commandResult(thread.id, commandId, false, describeError(error)); return false; }
    }
    if (command.messageId && thread.observedPhoneMessages.has(command.messageId)) {
      this.#commandResult(thread.id, commandId, false, "message_id_conflict", "message_id_conflict"); return false;
    }
    const permissionError = this.#permissionInputError(thread);
    if (permissionError) {
      void this.#recoverPermissions(thread);
      this.#commandResult(thread.id, commandId, false, permissionError, "failure");
      return false;
    }
    const decision = messageInputDecision(this.#inputState(thread), command.delivery);
    if (decision.action === "reject") {
      this.#commandResult(thread.id, commandId, false, decision.error, "failure");
      return false;
    }
    if (decision.action === "queue") {
      this.#clearPromptSuggestion(thread, true);
      return this.#enqueueWhileBusy(thread, { ...command, delivery: decision.delivery }, commandId);
    }
    this.#clearPromptSuggestion(thread, false);
    // 空闲：起一个新 turn。用户气泡不再由本地合成回显——app-server 持久化后发出的
    // item/started(UserMessage) 是唯一上屏事件，clientUserMessageId 把 App 的
    // messageId 钉到该 item 上（clientId 原样带回），与 Pi 的 message_start 单事件链同构。
    const messageId = command.messageId ?? `user-${Date.now()}`;
    this.#commandResult(thread.id, commandId, true, undefined, "pending");
    try {
      await this.#startTurn(thread, command.text, command.attachments, command.messageId, checkLaunch);
    } catch (error) {
      if (!thread.observedPhoneMessages.has(messageId)) {
        this.#failTurnStart(thread, messageId, command.text, error);
        this.#commandResult(thread.id, commandId, false, describeError(error), error instanceof CodexRequestError && error.outcome === "unconfirmed" ? "unconfirmed" : "failure");
        return false;
      }
    }
    this.#commandResult(thread.id, commandId, true, undefined, "success");
    return true;
  }

  /**
   * turn 进行中收到消息（对齐 runtime-bridge 的队列语义）：
   * - 无 delivery → 拒绝（Pi 空闲即发、忙时必须给 delivery，这里同样不给就退回）；
   * - steer → 打断当前 turn、插队，turn/completed 后立即开跑；
   * - followUp → 排队，轮到时按序开跑。
   * codex 没有向进行中 turn 注入消息的能力，「steer」= interrupt + 下一个跑我的。
   */
  #enqueueWhileBusy(
    thread: ThreadState,
    command: Extract<RuntimeCommand, { type: "user_message" }>,
    commandId: string | undefined,
  ): boolean {
    if (command.delivery === undefined) {
      this.#commandResult(thread.id, commandId, false, "runtime_busy");
      return false;
    }
    if ([...thread.queueResults.values()].filter(item => item.state === "accepted" || item.state === "unconfirmed").length >= 256) {
      this.#commandResult(thread.id, commandId, false, "queue_full", "failure"); return false;
    }
    const messageId = command.messageId ?? `queued-${Date.now()}`;
    const queued: QueuedTurn = {
      messageId,
      text: command.text,
      ...(command.attachments === undefined ? {} : { attachments: command.attachments }),
      delivery: command.delivery,
    };
    if (command.delivery === "steer") {
      // 先插队再打断：turn/completed 里的补跑（#drainQueue）会立刻把它送上。
      thread.queue.unshift(queued);
      if (thread.turnId !== undefined && thread.turnInProgress && !thread.stopping) this.#interruptQueuedSteer(thread, queued);
      else if (thread.turnStartPending && thread.turnId === undefined) queued.interruptOnNextTurn = true;
    } else {
      thread.queue.push(queued);
    }
    this.#queueEvent(thread, {
      type: "message.queued",
      queueId: messageId,
      text: command.text,
      delivery: command.delivery,
      state: "accepted",
    });
    this.#commandResult(thread.id, commandId, true, undefined, "success");
    this.#scheduleQueue(thread);
    return true;
  }

  #interruptQueuedSteer(thread: ThreadState, queued: QueuedTurn): void {
    if (!thread.turnId || thread.stopping || thread.steerInterruptTurnId === thread.turnId) return;
    thread.steerInterruptTurnId = thread.turnId;
    void this.#server.request("turn/interrupt", { threadId: thread.id, turnId: thread.turnId }).catch(error => {
      if (this.#threads.get(thread.id) !== thread) return;
      const index = thread.queue.indexOf(queued);
      if (index < 0) return;
      const unknown = error instanceof CodexRequestError && error.outcome === "unconfirmed";
      if (!unknown) {
        thread.queue.splice(index, 1);
        delete thread.steerInterruptTurnId;
        const receipt = thread.managedReceipts?.get(queued.messageId);
        if (receipt) receipt.status = "failure";
        queued.managedTurn?.settle({ ok: false, outcome: "error", text: "", errorMessage: describeError(error) });
      }
      if (!queued.silentUserBubble) {
        this.#queueEvent(thread, { type: "message.queued", queueId: queued.messageId, text: queued.text,
          delivery: queued.delivery, state: unknown ? "accepted" : "rejected", error: describeError(error) });
      }
    });
  }

  /** All native idle/compaction/recovery boundaries share this one serialized dispatcher. */
  #drainQueue(thread: ThreadState): void {
    if (!canDispatchMessage(this.#inputState(thread))) return;
    const next = thread.queue.shift();
    if (!next) return;
    if (next.managedTurn) {
      this.#executeManagedTurn(thread, next.managedTurn, next);
      return;
    }
    void this.#startTurn(thread, next.text, next.attachments, next.messageId).then(() => {
      if (this.#threads.get(thread.id) !== thread) return;
      this.#queueEvent(thread, { type: "message.queued", queueId: next.messageId,
        text: next.text, delivery: next.delivery, state: "delivered" });
    }, error => {
      if (this.#threads.get(thread.id) !== thread) return;
      if (thread.queueResults.get(next.messageId)?.state === "delivered") return;
      const unknown = error instanceof CodexRequestError && error.outcome === "unconfirmed";
      this.#queueEvent(thread, { type: "message.queued", queueId: next.messageId, text: next.text,
        delivery: next.delivery, state: unknown ? "unconfirmed" : "rejected", error: describeError(error) });
      this.#failTurnStart(thread, next.messageId, next.text, error);
    });
  }

  #scheduleQueue(thread: ThreadState): void { queueMicrotask(() => this.#drainQueue(thread)); }

  #confirmQueuedMessage(thread: ThreadState, clientId: unknown): void {
    if (typeof clientId !== "string") return;
    thread.observedPhoneMessages.add(clientId);
    if (thread.observedPhoneMessages.size > 2048) thread.observedPhoneMessages.delete(thread.observedPhoneMessages.values().next().value!);
    const queued = thread.queueResults.get(clientId);
    if (queued && ["accepted", "unconfirmed"].includes(queued.state)) {
      const index = thread.queue.findIndex(item => item.messageId === clientId);
      if (index >= 0) thread.queue.splice(index, 1);
      this.#queueEvent(thread, { type: "message.queued", queueId: queued.queueId, text: queued.text, delivery: queued.delivery, state: "delivered" });
    }
  }

  #queueEvent(thread: ThreadState, event: Extract<RuntimeEvent, { type: "message.queued" }>): void {
    // The native turn needs the dispatch envelope; queue previews and replay do not.
    if (event.queueId.startsWith("bot:") && event.text) {
      event = { ...event, text: event.text.replace(/(--token(?:\s+|=))[\da-f]{12,}\b/gi, "$1[redacted]") };
    }
    thread.queueResults.set(event.queueId, event);
    // Never evict an unresolved input. Terminal delivery receipts have a bounded replay window.
    while (thread.queueResults.size > 256) {
      const removable = [...thread.queueResults].find(([, value]) => value.state !== "accepted" && value.state !== "unconfirmed");
      if (!removable) break;
      thread.queueResults.delete(removable[0]);
    }
    this.#emit(thread.id, event);
  }

  /**
   * `slash.execute` → app-server RPC（spec §9.1 / §13.3）。
   *
   * 只认 `CODEX_SLASH_COMMANDS` 里声明过的命令；其余回 `command.result` 失败，
   * 与 Pi 的 `slash_command_not_available` 同义（未声明即不可用）。命令语义：
   * - `/model <id>`  / `/thinking <effort>`：写会话级覆盖，随后的每个 turn 带上
   *   （app-server 的 `turn/start.model` / `.effort` 是 turn 级覆盖并延续后续 turn）；
   * - `/name [name]`：`thread/name/set`（无参查询不写入；名称来自 thread 快照与更新通知）。
   * - `/new`：`thread/start`，随后按新会话回执；
   * - `/resume <id>`：`thread/resume`；
   * - `/fork`：`thread/fork`（fork 当前 thread）。
   *
   * `thread/start|resume|fork` 会切换当前活跃 thread——这里直接走 `activate` 的同一
   * 套后处理（回放条目图 + 快照 + 开窗），保证与手机点会话的行为一致。
   */
  #executeSlash(
    name: string,
    args: string,
    thread: ThreadState | undefined,
    threadId: string | undefined,
    commandId: string | undefined,
    messageId?: string,
  ): boolean {
    const arg = args.trim();
    const dynamic = thread === undefined
      ? undefined
      : this.#integrationCatalog.get(thread.cwd)?.commands.find((command) => command.name === name);
    if (dynamic === undefined && !CODEX_SLASH_COMMANDS.some(command => command.name === name)) return false;
    if (!this.#profile.features.nativeSlashCommands) return false;
    if (name === "quit" && !this.#profile.features.allowSessionClose) return false;
    if (name === "tree" && !this.#profile.features.historyTree) return false;
    if (this.#profile.features.allowedNativeSlashCommands && !this.#profile.features.allowedNativeSlashCommands.includes(name)) {
      return false;
    }
    if (thread !== undefined) {
      const effect = name === "quit" ? "close" : arg.length === 0 && ["name", "tree", "model"].includes(name) ? "read" : "write";
      const state = this.#inputState(thread);
      // Existing tree writes already serialize behind native hydration. A failed source still rejects them.
      if (name === "tree" && thread.historyError === undefined) state.reconciling = false;
      const configuration = ["model", "thinking", "sandbox", "network", "approvals", "approval-reviewer"].includes(name);
      const error = (configuration ? configurationMutationError(state) : inputMutationError(state, effect))
        ?? (effect === "write" && name !== "tree" && thread.nativeMutationPromise !== undefined ? "runtime_busy" : undefined);
      if (error) { this.#commandResult(thread.id, commandId, false, error, "failure"); return true; }
    }
    if (dynamic !== undefined && thread !== undefined) {
      return this.#executeDynamicSlash(dynamic, arg, thread, threadId, commandId, messageId);
    }
    if (!CODEX_SLASH_COMMANDS.some((command) => command.name === name)) return false;
    switch (name) {
      case "sandbox":
      case "network":
      case "approvals":
      case "approval-reviewer": {
        if (thread === undefined) return this.#slashNoSession(threadId, commandId);
        void this.#updatePermissions(thread, name, arg, commandId);
        return true;
      }
      case "model": {
        if (thread === undefined) return this.#slashNoSession(threadId, commandId);
        if (arg.length === 0) {
          this.#commandResult(threadId, commandId, false, "/model 需要 <model-id>", "failure");
          return true;
        }
        // 模型表已缓存时校验一下：APP 的手输路径可能拼错 id，早报错好过等 turn/start 才炸。
        // 缓存缺席（model/list 没回来）就不拦——不能拿「没数据」当「不存在」。
        const known = this.#modelListCache;
        if (known !== undefined && !known.byId.has(arg)) {
          const ids = [...known.byId.keys()].join(", ");
          this.#commandResult(threadId, commandId, false, `未知模型 ${arg}；可用：${ids}`, "failure");
          return true;
        }
        thread.model = arg;
        thread.modelOverride = arg;
        // S52: model and effort are one selection. Never carry an unsupported
        // effort into turn/start merely because its old menu has disappeared.
        const efforts = known?.effortsByModel.get(arg);
        if (thread.effort !== undefined && efforts !== undefined && efforts.length > 0 && !efforts.some(option => option.value === thread.effort)) {
          const preferred = known?.byId.get(arg)?.defaultReasoningEffort;
          thread.effort = efforts.find(option => option.value === preferred)?.value ?? efforts[0]?.value;
          if (thread.effort === undefined) delete thread.effortOverride;
          else thread.effortOverride = thread.effort;
        }
        this.#commandResult(threadId, commandId, true);
        thread.managedCallbacks?.onPreferencesChanged?.({ model: thread.model, thinking: thread.effort });
        // 换模型后 `/thinking` 的候选 effort 也跟着变（各模型支持的不一样）：
        // 元数据刷新会连同 capabilities 一起重播，手机再打开那个菜单才是对的。
        this.#publishMetadataEvent(thread);
        return true;
      }
      case "thinking": {
        if (thread === undefined) return this.#slashNoSession(threadId, commandId);
        if (arg.length === 0) {
          this.#commandResult(threadId, commandId, false, "/thinking 需要 <effort>", "failure");
          return true;
        }
        // 同上：有缓存就按当前模型支持的 effort 校验。Pi 侧不做校验（app-server 自己会拒），
        // 但早报错能省掉一次往返，也避免用户以为设置成功了。
        const cache = this.#modelListCache;
        const modelId = thread.model ?? cache?.defaultId;
        const allowed = modelId === undefined ? undefined : cache?.effortsByModel.get(modelId);
        if (allowed !== undefined && allowed.length > 0 && !allowed.some((option) => option.value === arg)) {
          const values = allowed.map((option) => option.value).join(", ");
          this.#commandResult(threadId, commandId, false, `未知 effort ${arg}；${modelId} 支持：${values}`, "failure");
          return true;
        }
        thread.effort = arg;
        thread.effortOverride = arg;
        this.#commandResult(threadId, commandId, true);
        thread.managedCallbacks?.onPreferencesChanged?.({ thinking: thread.effort });
        this.#publishMetadataEvent(thread);
        return true;
      }
      case "name": {
        if (thread === undefined) return this.#slashNoSession(threadId, commandId);
        if (arg.length === 0) {
          // 无参查询不修改电脑端名称。
          this.#commandResult(threadId, commandId, true);
          return true;
        }
        void this.#runNativeMutation(thread, async () => {
          await this.#server.request("thread/name/set", { threadId: thread.id, name: arg });
        })
          .then(() => this.#commandResult(threadId, commandId, true))
          .catch((error) => this.#commandResult(threadId, commandId, false, describeError(error), "failure"));
        return true;
      }
      case "new":
      case "resume":
      case "fork": {
        if (name === "resume" && arg.length === 0) {
          this.#commandResult(threadId, commandId, false, "/resume 需要 <session-id>", "failure");
          return true;
        }
        const target: AgentActivateTarget =
          name === "resume"
            ? { type: "resume", sessionId: arg }
            : name === "new"
              ? { type: "new", cwd: thread?.cwd ?? process.cwd() }
              : { type: "resume", sessionId: thread?.id ?? "" };
        if (thread) thread.sessionChanging = true;
        const activate = name === "fork"
          ? this.#forkThread(thread)
          : this.activate(target);
        void activate
          .then(() => this.#commandResult(threadId, commandId, true, undefined, "success"))
          .catch((error) => this.#commandResult(threadId, commandId, false, describeError(error), "failure"))
          .finally(() => { if (thread) { thread.sessionChanging = false; this.#scheduleQueue(thread); } });
        return true;
      }
      case "compact": {
        if (thread === undefined) return this.#slashNoSession(threadId, commandId);
        thread.compactStartPending = true;
        thread.compactStartTimer = setTimeout(() => {
          if (this.#threads.get(thread.id) !== thread || !thread.compactStartPending) return;
          thread.compactStartPending = false;
          for (const item of thread.queue.splice(0)) {
            if (!item.silentUserBubble) {
              this.#queueEvent(thread, { type: "message.queued", queueId: item.messageId,
                text: item.text, delivery: item.delivery, state: "rejected", error: "压缩状态未确认，消息尚未提交，请核对后重新发送" });
            }
            const receipt = thread.managedReceipts?.get(item.messageId);
            if (receipt) receipt.status = "failure";
            item.managedTurn?.settle({ ok: false, outcome: "error", text: "", errorMessage: "压缩状态未确认，消息尚未提交，请核对后重新发送" });
          }
          thread.sourceReady = false;
          void this.#checkNativeSource(thread).catch(() => undefined);
        }, 60_000);
        thread.compactStartTimer.unref();
        this.#commandResult(thread.id, commandId, true, undefined, "pending");
        void this.#runNativeMutation(thread, async () => {
          await this.#server.request("thread/compact/start", { threadId: thread.id });
        })
          .then(() => this.#commandResult(thread.id, commandId, true, undefined, "success"))
          .catch((error) => {
            const unknown = error instanceof CodexRequestError && error.outcome === "unconfirmed";
            this.#commandResult(thread.id, commandId, false, describeError(error), unknown ? "unconfirmed" : "failure");
            if (!unknown) { thread.compactStartPending = false; clearTimeout(thread.compactStartTimer); this.#scheduleQueue(thread); }
          });
        return true;
      }
      case "tree": {
        if (thread === undefined) return this.#slashNoSession(threadId, commandId);
        // 无参 = 只是想看历史：选项已经随 capabilities 发下去了，回个成功即可。
        if (arg.length === 0) {
          this.#commandResult(threadId, commandId, true, undefined, "success");
          return true;
        }
        if (thread.turnInProgress || thread.turnStartPending || thread.waitingForApproval || thread.queue.length > 0) {
          // 进行中的 turn 不能当回退边界，等它跑完再说。
          this.#commandResult(threadId, commandId, false, "runtime_busy", "failure");
          return true;
        }
        const plan = this.#treeRevertPlan(thread, arg);
        if (plan === undefined) {
          this.#commandResult(threadId, commandId, false, `未知的历史节点 ${arg}`, "failure");
          return true;
        }
        if (plan === null) {
          // 选中的就是当前末端：历史已经停在这一点上，回执成功即可。
          this.#commandResult(threadId, commandId, true, undefined, "success");
          return true;
        }
        void this.#revertThread(thread, plan.beforeTurnId)
          .then(() => {
            // 原地截断，还是同一条会话：手机不需要切任何东西。原文只在用户消息上带。
            this.#commandResult(
              threadId,
              commandId,
              true,
              undefined,
              "success",
              plan.editorText === undefined ? undefined : { editorText: plan.editorText },
            );
          })
          .catch((error) => this.#commandResult(threadId, commandId, false, describeError(error), "failure"));
        return true;
      }
      case "quit": {
        if (thread === undefined) return this.#slashNoSession(threadId, commandId);
        thread.closing = true;
        this.#commandResult(thread.id, commandId, true, undefined, "pending");
        void this.#quitThread(thread, commandId).catch((error: unknown) => {
          thread.closing = false;
          this.#commandResult(thread.id, commandId, false, describeError(error), "failure");
        });
        return true;
      }
      default:
        return false;
    }
  }

  updateManagedPermissions(
    runtimeId: string,
    selections: readonly { name: string; value: string }[],
    commandId?: string,
  ): Promise<void> {
    const id = this.#threadIdOf(runtimeId);
    const thread = id === undefined ? undefined : this.#threads.get(id);
    if (!thread) {
      this.#commandResult(id, commandId, false, "没有活跃的 Codex 会话，请重新激活", "failure");
      return Promise.resolve();
    }
    return this.#updatePermissionsBatch(thread, selections, commandId);
  }

  #updatePermissions(thread: ThreadState, name: string, value: string, commandId?: string): Promise<void> {
    return this.#updatePermissionsBatch(thread, [{ name, value }], commandId);
  }

  async #updatePermissionsBatch(
    thread: ThreadState,
    selections: readonly { name: string; value: string }[],
    commandId?: string,
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    let registered = false;
    let awaitingNative = false;
    let written: Promise<unknown> | undefined;
    let appliedSelections: readonly { name: string; value: string }[] = selections;
    try {
      if (configurationMutationError(this.#inputState(thread)) !== undefined || thread.nativeMutationPromise !== undefined) {
        throw new Error("会话配置正在更新或恢复，请稍后重试");
      }
      if (this.#permissionUpdates.has(thread.id)) throw new Error("权限设置正在应用，请等待电脑确认");
      let settings = this.#effectiveSettings.get(thread.id) ?? {};
      if (this.#needsDesktopResume(thread)) {
        // Reject invalid choices before resuming, but never skip writes based on the released card's cache.
        for (const item of selections) settings = { ...settings, ...codexPermissionUpdate(item.name, item.value, settings) };
        await this.#resumeDesktopSubscription(thread);
        return this.#updatePermissionsBatch(thread, selections, commandId);
      }
      const pendingSelections: { name: string; value: string }[] = [];
      const patch: Record<string, unknown> = {};
      for (const item of selections) {
        const field = codexPermissionUpdate(item.name, item.value, settings);
        if (!codexPermissionSelectionMatches(settings, item.name, item.value)) {
          pendingSelections.push(item);
          Object.assign(patch, field);
          settings = { ...settings, ...field };
        }
      }
      // app-server intentionally emits no settings notification for unchanged values.
      if (pendingSelections.length === 0) {
        this.#commandResult(thread.id, commandId, true);
        return;
      }
      appliedSelections = pendingSelections;
      const confirmed = new Promise<void>((resolve, reject) => {
        this.#permissionUpdates.set(thread.id, { selections: pendingSelections, resolve, reject });
        registered = true;
        timer = setTimeout(() => reject(new Error("未收到有效权限确认，请刷新会话检查结果")), 15_000);
        timer.unref();
      });
      this.#commandResult(thread.id, commandId, true, undefined, "pending");
      // Confirm saved next-turn settings; the active turn keeps its original execution permissions.
      written = this.#server.request("thread/settings/update", { threadId: thread.id, ...patch });
      thread.permissionWritePromise = written;
      void written.finally(() => {
        if (thread.permissionWritePromise !== written) return;
        delete thread.permissionWritePromise;
        if (this.#threads.get(thread.id) === thread && !this.#permissionUpdates.has(thread.id)) {
          this.#publishMetadataEvent(thread); this.#scheduleQueue(thread);
        }
      }).catch(() => undefined);
      awaitingNative = true;
      await Promise.all([written, confirmed]);
      awaitingNative = false;
      thread.managedCallbacks?.onPreferencesChanged?.({ permissions: thread.permissions });
      this.#commandResult(thread.id, commandId, true);
      void this.#checkSandboxReadiness(thread);
    } catch (error) {
      // An explicit native refusal is final; transport loss or a missing effective
      // notification cannot release queued work under an unknown permission set.
      const uncertain = awaitingNative && /timeout|timed out|未收到|断开|closed|socket|ECONN|connection/i.test(describeError(error));
      if (uncertain && this.#threads.get(thread.id) === thread) {
        this.#permissionUnconfirmed.set(thread.id, appliedSelections);
        // Wait for the write RPC to settle before checking; a read is never a retry of the write.
        void written?.catch(() => undefined).then(() => this.#recoverPermissions(thread));
      }
      this.#commandResult(thread.id, commandId, false, `权限设置未确认：${describeError(error)}`, uncertain ? "unconfirmed" : "failure");
    } finally {
      if (timer) clearTimeout(timer);
      if (registered) { this.#permissionUpdates.delete(thread.id); this.#publishMetadataEvent(thread); this.#scheduleQueue(thread); }
    }
  }

  #permissionInputError(thread: ThreadState): string | undefined {
    return this.#permissionUnconfirmed.has(thread.id) ? "权限设置尚未确认，请稍后重试"
      : this.#permissionUpdates.has(thread.id) || thread.permissionWritePromise ? "权限设置正在保存，请稍后重试" : undefined;
  }

  /** SC85: recover a lost confirmation by reading saved next-turn settings.
   * No directory comparisons, permission writes or message replays; newer notifications win.
   */
  #recoverPermissions(thread: ThreadState): Promise<void> {
    if (thread.permissionRecoveryPromise) return thread.permissionRecoveryPromise;
    const selection = this.#permissionUnconfirmed.get(thread.id);
    if (!selection || this.#threads.get(thread.id) !== thread || this.#permissionUpdates.has(thread.id) || thread.permissionWritePromise
      || thread.closing || this.#desktopClientProtected.has(thread.id)
      || Date.now() - (thread.permissionRecoveryAt ?? 0) < 1_000) return Promise.resolve();
    const server = this.#server, revision = thread.permissionSettingsRevision;
    thread.permissionRecoveryAt = Date.now();
    const recovery = (async () => {
      try {
        const settings = object(await server.request("thread/resume", { threadId: thread.id }, 8_000));
        const permissions = codexPermissions(settings);
        if (this.#server !== server || this.#threads.get(thread.id) !== thread || thread.closing
          || this.#permissionUnconfirmed.get(thread.id) !== selection || thread.permissionSettingsRevision !== revision
          || object(settings.thread).id !== thread.id || !permissions) return;
        this.#rememberSettings(thread.id, settings);
        this.#observedSettings.set(thread.id, permissions);
        thread.permissions = permissions;
        // The completed write is now reconciled against native saved settings, even
        // if another native client selected a different value. Do not replay the write.
        this.#permissionUnconfirmed.delete(thread.id);
        this.#applyNativeSettings(thread, settings);
        this.#publishMetadataEvent(thread);
        this.#scheduleQueue(thread);
      } catch { /* Retain uncertainty; a later native notification or explicit refresh can recover. */ }
      finally { delete thread.permissionRecoveryPromise; }
    })();
    thread.permissionRecoveryPromise = recovery;
    return recovery;
  }

  #executeDynamicSlash(
    command: DynamicSlashCommand,
    arg: string,
    thread: ThreadState,
    threadId: string | undefined,
    commandId: string | undefined,
    appMessageId?: string,
  ): boolean {
    if (thread.turnInProgress) {
      this.#commandResult(threadId, commandId, false, "runtime_busy", "failure");
      return true;
    }
    if (command.kind === "skill") {
      if (command.skillPath === undefined) {
        this.#commandResult(threadId, commandId, false, "skill path missing", "failure");
        return true;
      }
      const text = arg.length > 0 ? `/${command.name} ${arg}` : `/${command.name}`;
      // ADR-0049 §6.1：App 带了身份就钉到这次 turn 的用户消息上，app-server 以 clientId 带回，由此声明 clientMessageId。
      const messageId = appMessageId ?? `slash-${Date.now()}`;
      this.#commandResult(threadId, commandId, true);
      const input = [
        { type: "skill", name: command.name, path: command.skillPath },
        ...(arg.length === 0 ? [] : [{ type: "text", text: arg }]),
      ];
      void this.#startTurnWithInput(thread, input, messageId).catch((error) => {
        this.#failTurnStart(thread, messageId, text, error);
        this.#commandResult(threadId, commandId, false, describeError(error), "failure");
      });
      return true;
    }
    if (command.mcpServer === undefined || command.mcpTool === undefined) {
      this.#commandResult(threadId, commandId, false, "mcp tool missing", "failure");
      return true;
    }
    let parsedArgs: unknown = {};
    if (arg.length > 0) {
      try {
        parsedArgs = JSON.parse(arg);
      } catch {
        this.#commandResult(threadId, commandId, false, "MCP 参数必须是 JSON object", "failure");
        return true;
      }
    }
    if (parsedArgs === null || typeof parsedArgs !== "object" || Array.isArray(parsedArgs)) {
      this.#commandResult(threadId, commandId, false, "MCP 参数必须是 JSON object", "failure");
      return true;
    }
    void this.#runNativeMutation(thread, async () => {
      await this.#server.request("mcpServer/tool/call", {
        threadId: thread.id,
        server: command.mcpServer,
        tool: command.mcpTool,
        arguments: parsedArgs,
      });
    })
      .then(() => this.#commandResult(threadId, commandId, true, undefined, "success"))
      .catch((error) => this.#commandResult(threadId, commandId, false, describeError(error), "failure"));
    return true;
  }

  /**
   * 把历史树上的节点换算成 `thread/revert` 的轮次边界——原地改写历史，和 codex 官方 TUI
   * 里「回到过去某条消息」是同一套语义，不会派生新会话。
   *
   * - 用户消息 → `beforeTurnId` = 该消息所在轮：丢掉这一轮及其之后，原文一并回给手机；
   *   用户改完重发就是「编辑这条消息并重新开始」。
   * - 助手回复 → `beforeTurnId` = 该回复所在轮的**下一轮**：那一轮之后的内容被丢掉，
   *   历史恰好留在该回复上，即「从这条回复之后继续」。它本来就是最后一轮时返回 null，
   *   表示无需改动（历史已经停在这一点）。
   *
   * 查不到轮次（条目来自旧 rollout、边界没记录）返回 undefined 让命令失败，不去猜：
   * 猜错会截掉用户还想保留的对话，代价不对称。
   */
  #treeRevertPlan(
    thread: ThreadState,
    entryId: string,
  ): { beforeTurnId: string; editorText?: string } | null | undefined {
    const turnId = thread.entryTurns.get(entryId);
    if (turnId === undefined) return undefined;
    const entry = thread.entries.find((candidate) => candidate.entryId === entryId);
    const message = entry === undefined ? undefined : entryMessage(entry);
    if (message?.role === "user") {
      const text = messageText(message);
      return { beforeTurnId: turnId, ...(text.length === 0 ? {} : { editorText: text }) };
    }
    const index = thread.turnOrder.indexOf(turnId);
    const next = index < 0 ? undefined : thread.turnOrder[index + 1];
    return next === undefined ? null : { beforeTurnId: next };
  }

  /**
   * Native history reads are not snapshots of the adapter. Serialize them per thread and
   * invalidate a read as soon as a newer revert/notification starts. This keeps a late
   * turns/list response from resurrecting the pre-revert branch.
   */
  #queueReconcile(thread: ThreadState, operation: (generation: number) => Promise<void>, required = false): Promise<void> {
    const generation = ++thread.reconcileGeneration;
    const previous = thread.reconcilePromise ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
      if (this.#threads.get(thread.id) !== thread) return;
      if (!required && !this.#isCurrentReconcile(thread, generation)) return;
      await operation(required ? thread.reconcileGeneration : generation);
    });
    const tracked = run.finally(async () => {
      if (thread.reconcilePromise !== tracked) return;
      try {
        await this.#drainReconcileNotifications(thread);
      } finally {
        if (thread.reconcilePromise === tracked) { thread.reconcilePromise = undefined; this.#scheduleQueue(thread); }
      }
    });
    thread.reconcilePromise = tracked;
    return tracked;
  }

  #isCurrentReconcile(thread: ThreadState, generation: number): boolean {
    return this.#threads.get(thread.id) === thread && thread.reconcileGeneration === generation;
  }

  async #waitForReconcile(thread: ThreadState): Promise<void> {
    while (thread.reconcilePromise !== undefined) await thread.reconcilePromise;
  }

  #runNativeMutation(thread: ThreadState, operation: () => Promise<void>): Promise<void> {
    const previous = thread.nativeMutationPromise;
    const run = (async () => {
      if (previous !== undefined) await previous.catch(() => undefined);
      if (this.#needsDesktopResume(thread)) await this.#resumeDesktopSubscription(thread);
      if (thread.reconcilePromise !== undefined) await this.#waitForReconcile(thread);
      if (this.#threads.get(thread.id) !== thread) throw new Error("session_not_found");
      await operation();
    })();
    const tracked = run.finally(() => {
      if (thread.nativeMutationPromise === tracked) thread.nativeMutationPromise = undefined;
    });
    thread.nativeMutationPromise = tracked;
    return tracked;
  }

  #retiredNotification(thread: ThreadState, method: string, record: Record<string, unknown>): boolean {
    const turnId = typeof record.turnId === "string" ? record.turnId
      : typeof object(record.turn).id === "string" ? object(record.turn).id as string : undefined;
    if (turnId !== undefined && thread.retiredTurnIds.has(turnId)) return true;
    const item = object(record.item);
    const nativeId = typeof record.itemId === "string" ? record.itemId : item.id;
    if (typeof nativeId === "string") {
      const itemId = codexEntryItemId(nativeId, method.startsWith("item/reasoning/") ? "reasoning" : item.type, turnId);
      if (thread.retiredItemIds.has(itemId)) return true;
      if ((method === "item/started" || method.endsWith("/delta") || method.endsWith("/outputDelta"))
        && thread.entries.some(entry => entry.entryId === itemId)) return true;
    }
    if (method === "turn/started" && turnId !== undefined && thread.turnOrder.includes(turnId) && thread.turnId !== turnId) return true;
    // The next turn/start can already be in flight before its turn/started.
    // Replaying the interruption in this gap would drain one more queued input.
    if (method === "turn/completed" && thread.turnId === undefined && thread.turnInProgress &&
        thread.lastTurn?.outcome === "cancelled" && thread.lastTurn.turnId === turnId) return true;
    // An older completed turn may remain in the retained prefix, but it cannot finish a
    // different currently running turn. When reconciliation has already cleared turnId,
    // accept the completion so pending approvals and failed-turn diagnostics are settled.
    return method === "turn/completed" && turnId !== undefined
      && thread.turnId !== undefined && thread.turnId !== turnId;
  }

  /**
   * Establish a new source generation before native history is rebuilt. A revert changes the
   * canonical head and may invalidate every live item that was observed under the old source
   * view, so continuing the old sequence would let delayed patches bridge two histories.
   */
  #beginSourceReconcile(thread: ThreadState): void {
    this.#fenceBotHistory(thread.id);
    thread.sourceEpoch = randomUUID();
    thread.sourceSeq = 0;
    thread.sourceReady = false;
    thread.liveMessages = new Map();
    thread.liveTools = new Map();
    thread.turnInProgress = false;
    thread.turnId = undefined;
    thread.turnStartedAt = undefined;
    thread.lastTurn = undefined;
    thread.streamingMessageId = undefined;
    thread.persistedMessageMappings = [];
    this.#touchSource(thread);
  }

  async #drainReconcileNotifications(thread: ThreadState): Promise<void> {
    if (thread.reconcileNotifications.length === 0) return;
    const pending = thread.reconcileNotifications.take();
    const generation = thread.reconcileGeneration;
    thread.reconcileDraining = true;
    ++thread.sourceBatchDepth;
    try {
      for (const notification of pending) {
        if (!this.#isCurrentReconcile(thread, generation)) return;
        const record = object(notification.params);
        if (this.#retiredNotification(thread, notification.method, record)) continue;
        if (!thread.sourceReady && thread.historyError !== undefined
          && (notification.method.startsWith("item/") || notification.method.startsWith("turn/"))) {
          // No verified prefix exists after a failed hydration. Committing buffered items
          // here would assign them guessed parents and poison the next authoritative replay.
          thread.nativeSourceDirty = true;
          continue;
        }
        if (notification.method.startsWith("item/") && typeof record.turnId !== "string") {
          // A buffered item without a native turn identity cannot be assigned to a new view.
          // The next authoritative read can recover it; never guess that it is current.
          continue;
        }
        await this.#handleNotification(notification.method, notification.params, true);
      }
    } finally {
      thread.reconcileDraining = false;
      --thread.sourceBatchDepth;
      if (thread.sourceBatchDepth === 0 && thread.sourceDirty) {
        thread.sourceDirty = false;
        thread.nativeSourceDirty = true;
        // The caller publishes the ready state after the entire native reconciliation.
        // Replaying hundreds of buffered chunks must not expose hundreds of partial states.
        if (thread.sourceReady && this.#isCurrentReconcile(thread, generation)) this.#touchSource(thread);
      }
    }
    if (thread.reconcileNotifications.length > 0) await this.#drainReconcileNotifications(thread);
  }

  /** Re-read native history when the current read is invalidated. Only a revert or an
   * interrupted initial attach requires a boundary before the replacement history is known. */
  #reconcileNativeHistory(thread: ThreadState, cause: "revert" | "notification_overflow" | "new_turn" | "completion_conflict" | "attach_invalidated"): void {
    const generation = thread.reconcileGeneration + 1;
    const compactionOwner = thread.compactionOwner;
    void this.#queueReconcile(thread, async (generation) => {
      if (thread.reconcileNotifications.overflowed) thread.reconcileNotifications.reset();
      const epochStarted = cause === "revert" || cause === "attach_invalidated";
      if (epochStarted) this.#beginSourceReconcile(thread);
      const turns = await this.#listAllTurns(thread.id);
      if (!this.#isCurrentReconcile(thread, generation)) return;
      if (!epochStarted && this.#nativeReadLagsStream(thread, turns)) {
        await this.#drainReconcileNotifications(thread);
        return;
      }
      // Lost notifications invalidate the read, not the committed graph. Compare the
      // fresh projection with that graph so a pure append keeps its epoch.
      thread.sourceReady = false;
      const replayed = this.#replayTurns(thread, turns, epochStarted);
      if (!this.#isCurrentReconcile(thread, generation)) return;
      if (!replayed) {
        this.#setCompaction(thread, "unavailable");
        thread.sourceReady = false;
        this.#touchSource(thread);
        this.#publishMetadataEvent(thread);
        // Native revert has committed; only the failed projection read may be retried.
        return;
      }
      await this.#drainReconcileNotifications(thread);
      if (!this.#isCurrentReconcile(thread, generation)) return;
      thread.sourceReady = true;
      this.#touchSource(thread);
      this.#publishMetadataEvent(thread);
    }).catch((error: unknown) => {
      this.#options.log?.(`Codex 原生历史协调失败（thread=${thread.id} cause=${cause}）：${describeError(error)}`);
      if (this.#isCurrentReconcile(thread, generation)) {
        if (thread.compactionOwner === compactionOwner) this.#setCompaction(thread, "unavailable");
        thread.historyError = "codex_reconcile_failed";
        if (thread.sourceReady) {
          thread.sourceReady = false;
          this.#touchSource(thread);
        }
        this.#publishMetadataEvent(thread);
      }
    });
  }

  /** A running turn's persisted view can lag observed items, including completions. */
  #nativeReadLagsStream(thread: ThreadState, turns: unknown[]): boolean {
    if (!thread.sourceReady || thread.turnId === undefined) return false;
    const activeTurn = turns.map(object).find(turn => turn.id === thread.turnId);
    if ((activeTurn?.status !== "inProgress" && activeTurn?.status !== "in_progress") || !Array.isArray(activeTurn.items)) return false;
    const itemIds = new Set(activeTurn.items.flatMap(value => {
      const item = object(value);
      return typeof item.id === "string" ? [codexEntryItemId(item.id, item.type, activeTurn.id)] : [];
    }));
    if (thread.itemOrder.some(id => !itemIds.has(id) && (thread.entryTurns.get(id) === thread.turnId ||
      thread.completedItems.get(id)?.turnId === thread.turnId))) return true;
    const streamingId = thread.streamingMessageId;
    if (streamingId !== undefined && thread.liveMessages.has(streamingId) && !itemIds.has(streamingId)) return true;
    // Codex 0.167 emits item/started for contextCompaction before persisting it. Replaying
    // that active snapshot would clear its running fact and retire its id, dropping the
    // eventual completion too. A terminal turn or explicit revert still replaces it.
    const owner = thread.compactionOwner;
    return owner?.turnId === activeTurn.id && owner?.itemId !== undefined && !itemIds.has(owner.itemId);
  }

  // A stat is a change hint only. Sample before reading, so appends during a read
  // will still be noticed. Only full native turns may replace the canonical graph.
  async #rolloutRevision(thread: ThreadState): Promise<string> {
    if (!thread.rolloutPath) return "";
    return stat(thread.rolloutPath).then(s => `${s.mtimeMs}:${s.ctimeMs}:${s.size}`, () => "");
  }

  async #pollNativeSource(thread: ThreadState, preview = false): Promise<void> {
    if (thread.nativeCheckPromise) return thread.nativeCheckPromise;
    if (thread.tuiAttachPending || this.#desktopClientProtected.has(thread.id)) return;
    if (thread.reconcilePromise) return preview ? this.#checkNativeSource(thread) : undefined;
    if (thread.sourceReady && !thread.nativeSourceDirty && !thread.turnInProgress && !thread.compactionOwner) {
      const revision = await this.#rolloutRevision(thread);
      if (this.#threads.get(thread.id) !== thread) return;
      if (revision === thread.rolloutRevision) {
        // With no local file, a tail ID can detect a silent revert, but cannot
        // certify an unchanged preview (a retained turn's items may have changed).
        if (!revision && preview) return this.#checkNativeSource(thread);
        if (!revision) {
          let page: Record<string, unknown>;
          try {
            page = object(await this.#server.request("thread/turns/list", {
              threadId: thread.id, itemsView: "notLoaded", sortDirection: "desc", limit: 1,
            }));
          } catch (error) {
            if (!thread.turnOrder.length && isUnmaterializedHistory(thread.id, error)) return;
            throw error;
          }
          if (!Array.isArray(page.data) || object(page.data[0]).id !== thread.turnOrder.at(-1)) return this.#checkNativeSource(thread);
        }
        if (revision) thread.lastNativeCheckAt = Date.now();
        if (hasActiveAgentTasks(thread.tasks.snapshot())) await this.#checkTaskRegistry(thread);
        return;
      }
    }
    await this.#checkNativeSource(thread);
  }

  /** One native read per thread repairs notifications missing before the Host transport. */
  #checkNativeSource(thread: ThreadState): Promise<void> {
    if (thread.nativeCheckPromise !== undefined) return thread.nativeCheckPromise;
    const checking = (async () => {
      if (thread.reconcilePromise !== undefined) await this.#waitForReconcile(thread);
      if (this.#threads.get(thread.id) !== thread || thread.tuiAttachPending) return;
      await this.#queueReconcile(thread, async generation => {
        let turns: unknown[];
        const revision = await this.#rolloutRevision(thread);
        try {
          turns = await this.#listAllTurns(thread.id);
        } catch (error) {
          if (!this.#isCurrentReconcile(thread, generation)) return;
          this.#setCompaction(thread, "unavailable");
          thread.sourceReady = false;
          this.#touchSource(thread);
          throw error;
        }
        if (!this.#isCurrentReconcile(thread, generation)) return;
        if (this.#nativeReadLagsStream(thread, turns)) {
          // turns/list can lag the notification stream while this same turn is running.
          // A missing observed item is not a deletion: replay would erase its state
          // and retire the id, dropping subsequent deltas or completion. Defer this read and
          // consume buffered notifications against the verified source. A terminal/new turn
          // or an explicit revert still replaces it through the normal authoritative replay.
          await this.#drainReconcileNotifications(thread);
          if (this.#isCurrentReconcile(thread, generation)) thread.lastNativeCheckAt = Date.now();
          return;
        }
        const retainedWithoutItems = turns.some(value => {
          const turn = object(value);
          return Array.isArray(turn.items) && turn.items.length === 0
            && thread.entries.some(entry => thread.entryTurns.get(entry.entryId) === turn.id);
        });
        if (retainedWithoutItems) {
          this.#setCompaction(thread, "unavailable");
          thread.sourceReady = false;
          this.#touchSource(thread);
          throw new Error("codex_native_history_incomplete");
        }
        thread.rolloutRevision = revision;
        if (thread.nativeSourceDirty || !thread.sourceReady || nativeHistorySignature(turns) !== thread.nativeHistorySignature) {
          thread.sourceReady = false;
          // A successful periodic read is committed with its buffered notifications below.
          // Publishing the transient rebuild state here makes every native check look like
          // a source failure to the phone and starts unnecessary checkpoint recovery.
          if (!this.#replayTurns(thread, turns)) {
            this.#setCompaction(thread, "unavailable");
            this.#touchSource(thread);
            throw new Error(thread.historyError ?? "codex_reconcile_failed");
          }
          await this.#drainReconcileNotifications(thread);
          if (!this.#isCurrentReconcile(thread, generation)) return;
          thread.sourceReady = true;
          this.#touchSource(thread);
          this.#publishMetadataEvent(thread);
          this.onCatalogChange?.();
        } else {
          // Activity can be stale even when the canonical history signature has not changed.
          this.#reconcileCompaction(thread, turns);
          await this.#drainReconcileNotifications(thread);
        }
        if (this.#isCurrentReconcile(thread, generation)) thread.lastNativeCheckAt = Date.now();
      });
      await this.#waitForReconcile(thread);
      this.#refreshTurnConfiguration(thread);
      await this.#checkTaskRegistry(thread);
    })();
    const tracked = checking.catch(error => {
      this.#options.log?.(`Codex 源端核对失败（thread=${thread.id}）：${describeError(error)}`);
      throw error;
    }).finally(() => {
      if (thread.nativeCheckPromise === tracked) thread.nativeCheckPromise = undefined;
    });
    thread.nativeCheckPromise = tracked;
    return tracked;
  }

  #taskRegistry(server: CodexAppServer): CodexTaskRegistry {
    let registry = this.#taskRegistries.get(server);
    if (!registry) {
      registry = new CodexTaskRegistry((method, params) => server.request(method, params));
      this.#taskRegistries.set(server, registry);
    }
    return registry;
  }

  #checkTaskRegistry(thread: ThreadState): Promise<void> {
    const pending = this.#taskChecks.get(thread);
    if (pending) return pending;
    const server = this.#server;
    const checking = thread.tasks.reconcile(() => this.#taskRegistry(server).read(thread.id)).then(tasks => {
      if (tasks && this.#server === server && this.#threads.get(thread.id) === thread) this.#emit(thread.id, { type: "execution.tasks", tasks });
    }).finally(() => this.#taskChecks.delete(thread));
    this.#taskChecks.set(thread, checking);
    return checking;
  }

  /**
   * 原地把 thread 的历史截断到某一轮之前，然后重建条目图并广播。
   *
   * `thread/revert` 的响应里 `turns` 恒为空（协议原文：hydrate retained history through
   * `thread/turns/list`），所以截断后必须自己重新拉一遍。用 `itemsView: "full"` 走
   * app-server 的权威视图，而不是重新解析磁盘 rollout——rollout 什么时候落盘不由我们控制。
   */
  async #revertThread(thread: ThreadState, beforeTurnId: string): Promise<void> {
    const existing = thread.revertOperations.get(beforeTurnId);
    if (existing !== undefined) return existing;
    const reverting = this.#runNativeMutation(thread, async () => {
      if (thread.turnInProgress || thread.waitingForApproval) throw new Error("runtime_busy");
      await this.#queueReconcile(thread, async (generation) => {
        this.#beginSourceReconcile(thread);
        await this.#server.request("thread/revert", { threadId: thread.id, beforeTurnId });
        const turns = await this.#listAllTurns(thread.id);
        if (!this.#isCurrentReconcile(thread, generation)) return;
        const replayed = this.#replayTurns(thread, turns, true);
        if (!this.#isCurrentReconcile(thread, generation)) return;
        if (!replayed) {
          thread.sourceReady = false;
          this.#touchSource(thread);
          this.#publishMetadataEvent(thread);
          // Native revert has committed; only the projection read may be retried.
          throw new Error(thread.historyError ?? "codex_reconcile_failed");
        }
        await this.#drainReconcileNotifications(thread);
        if (!this.#isCurrentReconcile(thread, generation)) return;
        thread.sourceReady = true;
        this.#touchSource(thread);
        this.#publishMetadataEvent(thread);
        this.onCatalogChange?.();
      }, true);
      await this.#waitForReconcile(thread);
      if (isDesktopAppServer(this.#server)) await this.#refreshDesktopClient(thread);
    });
    const tracked = reverting.finally(() => {
      if (thread.revertOperations.get(beforeTurnId) === tracked) thread.revertOperations.delete(beforeTurnId);
    });
    thread.revertOperations.set(beforeTurnId, tracked);
    return tracked;
  }

  async #refreshDesktopClient(thread: ThreadState): Promise<void> {
    const coordinator = this.#desktopClientRefresh;
    if (coordinator === undefined) {
      thread.notifications.outcome({ code: "codex.refresh", occurrenceId: randomUUID(), scope: {}, severity: "warning", message: "历史已回退；电脑画面需要手动归档、撤销归档并重新打开会话" });
      return;
    }
    try {
      await this.#recoverDesktopClients();
      const result = await coordinator.start({ operationId: randomUUID(), backendId: this.runtimeId, threadId: thread.id,
        historyRevision: desktopHistoryRevision(await this.#listAllTurns(thread.id)) });
      this.#desktopRefreshResult(thread.id, result);
    } catch (error) {
      this.#options.log?.(`历史已回退，Codex 桌面刷新失败：${describeError(error)}`);
      thread.notifications.outcome({ code: "codex.refresh", occurrenceId: randomUUID(), scope: {}, severity: "error", message: "历史已回退，但桌面刷新失败；请手动归档、撤销归档并重新打开会话" });
      // If the durable record exists, continue only its refresh stage. Never revert again.
      await this.#initializeDesktopRefreshRecovery().catch(() => undefined);
      if (![...this.#desktopClientPending.values()].includes(thread.id)) this.#desktopClientProtected.delete(thread.id);
    }
  }

  async #initializeDesktopRefreshRecovery(): Promise<void> {
    const pending = await this.#desktopClientRefresh?.pending() ?? [];
    for (const operation of pending) {
      this.#desktopClientPending.set(operation.request.operationId, operation.request.threadId);
      if (operation.phase !== "confirming") this.#desktopClientProtected.add(operation.request.threadId);
    }
    await this.#recoverDesktopClients();
  }

  async #recoverDesktopClients(): Promise<void> {
    if (this.#desktopClientRecovering || this.#desktopClientRefresh === undefined) return;
    this.#desktopClientRecovering = true;
    try {
      for (const [operationId, threadId] of this.#desktopClientPending) {
        const result = await this.#desktopClientRefresh.recover(operationId);
        this.#desktopRefreshResult(threadId, result);
      }
    } finally { this.#desktopClientRecovering = false; }
  }

  #desktopRefreshResult(threadId: string, result: CodexRefreshResult): void {
    if (result.status === "complete" || result.status === "manual_required") this.#desktopClientPending.delete(result.operationId);
    else this.#desktopClientPending.set(result.operationId, threadId);
    if (result.status !== "recovery_pending") this.#desktopClientProtected.delete(threadId);
    const description = `${result.status}:${result.reason ?? ""}`;
    if (this.#desktopClientProblems.get(result.operationId) === description) return;
    this.#desktopClientProblems.set(result.operationId, description);
    this.#options.log?.(`Codex 历史已回退，桌面刷新：${description}（thread=${threadId}）`);
    const thread = this.#threads.get(threadId);
    if (thread !== undefined && result.status === "complete") thread.notifications.resolve("codex.refresh", result.operationId);
    if (thread !== undefined && result.status !== "complete") {
      // Opening the GUI and receiving its history response are separate phases. A normal
      // wait for that response must not tell the phone that the completed rewind failed.
      const awaitingConfirmation = result.status === "awaiting_confirmation";
      const hint = result.reason === "desktop_refresh_wrapper_upgrade_required"
        ? "请更新 Host，并关闭后重新打开 Codex Desktop 以加载新包装器"
        : result.reason === "desktop_refresh_client_version_unverified"
          ? "当前 Host 尚未支持此 Codex Desktop 版本的自动刷新；请更新 Host，或手动归档、撤销归档并重新打开该会话"
          : "请手动归档、撤销归档并重新打开该会话";
      thread.notifications.upsert({ code: "codex.refresh", occurrenceId: result.operationId,
        scope: { operationId: result.operationId }, severity: awaitingConfirmation ? "info" : "warning", lifecycle: "condition",
        message: awaitingConfirmation ? "历史已回退，正在等待桌面历史加载确认" : `历史已回退，但桌面刷新尚未完成；${hint}` });
    }
  }

  /**
   * fork 当前 thread：app-server 的 `thread/fork`，返回新 thread 并走激活后处理。
   *
   * 只服务 `/fork` 命令（用户主动开一条新线）。历史树的动作**不走这里**——那是原地 revert，
   * 不派生会话。
   */
  async #forkThread(thread: ThreadState | undefined): Promise<BackendActivation> {
    if (thread === undefined) throw new Error("没有活跃的 Codex 会话");
    // thread/fork 的广播同样可能先于响应到达：与 activate 一样纳入在途计数。
    this.#activating += 1;
    try {
      return await this.#forkThreadInner(thread);
    } finally {
      this.#activating -= 1;
    }
  }

  async #forkThreadInner(thread: ThreadState): Promise<BackendActivation> {
    const result = (await this.#server.request("thread/fork", { threadId: thread.id })) as {
      thread?: Record<string, unknown>;
      model?: unknown;
      modelProvider?: unknown;
    };
    const id = result.thread?.id;
    const cwd = result.thread?.cwd;
    if (typeof id !== "string" || typeof cwd !== "string") {
      throw new Error("app-server 的 thread/fork 响应缺少 thread.id/cwd");
    }
    const spawnMode = this.#options.headless === true || isDesktopAppServer(this.#server)
      || orbisEnvironment(process.env, "CODEX_HEAD") === "0" ? "headless" : "tui";
    const forked: ThreadState = this.#newThreadState(id, cwd, {
      name: codexObservedThreadName(result.thread ?? {}),
      model: typeof result.model === "string" ? result.model : thread.model,
      effort: thread.effort,
      spawnMode,
    });
    forked.modelProvider = typeof result.modelProvider === "string" ? result.modelProvider : thread.modelProvider;
    forked.permissions = codexPermissions(result);
    if (forked.permissions) this.#rememberSettings(forked.id, object(result));
    this.#threads.set(id, forked);
    if (isDesktopAppServer(this.#server)) {
      this.#desktopThreads.add(id);
      this.#rememberDesktopThread(id);
    }
    void this.#refreshIntegrationCatalog(forked);
    await this.#queueReconcile(forked, generation => this.#hydrateNativeHistory(forked, result.thread, generation));
    await this.#waitForReconcile(forked);
    forked.sourceReady = forked.historyError === undefined;
    this.#publishMetadataEvent(forked);

    await this.#openHeadWindow(id, cwd, spawnMode);
    return { sessionId: this.#publicSessionId(id), spawnMode };
  }

  #slashNoSession(threadId: string | undefined, commandId: string | undefined): boolean {
    this.#commandResult(threadId, commandId, false, "没有活跃的 Codex 会话，请重新激活", "failure");
    return true;
  }

  /**
   * `/quit`：结束这台电脑上该 thread 的 Codex TUI 进程，然后按「TUI 窗口已关闭」
   * 下线本 thread（与看门狗发现窗口消失走同一条 #deactivateThread 路径，广播一致）。
   *
   * app-server 没有关闭 TUI 的 RPC（thread/archive|delete 是删会话，不是关窗），
   * 所以只能由 Host 结束进程。找不到进程也照常下线：用户要的是「回到离线」，
   * 而不是「因为查找失败还假装在线」。
   */
  async #quitThread(thread: ThreadState, commandId?: string): Promise<void> {
    if (isDesktopAppServer(this.#server)) {
      this.#commandResult(thread.id, commandId, true, undefined, "success");
      this.#desktopSuppressed.set(thread.id, thread.turnInProgress ? "active" : "idle");
      this.#deactivateThread(thread.id, "手机已退出 Codex 桌面会话视图", true);
      return;
    }
    const windowKey = this.#windowKeyByThread.get(thread.id);
    if (thread.spawnMode === "headless" && windowKey === undefined && !this.#headWindows.has(thread.id)) {
      if (thread.turnInProgress && thread.turnId !== undefined) {
        thread.closingInterruptPromise = this.#server
          .request("turn/interrupt", { threadId: thread.id, turnId: thread.turnId })
          .catch((error: unknown) => {
            this.#options.log?.(`关闭无头 Codex 会话前中断回合失败（thread=${thread.id}）：${describeError(error)}`);
          });
      }
      this.#commandResult(thread.id, commandId, true, undefined, "success");
      this.#deactivateThread(thread.id, "无头 Codex 会话已关闭");
      return;
    }
    const window = windowKey === undefined ? undefined : this.#terminalConnections.get(windowKey);
    if (!window || windowKey === undefined || window.connection.selectionPending
      || (window.connection.selectedThreadId ?? window.expectedThreadId) !== thread.id) {
      throw new Error("无法确认该会话对应的 Codex 终端，请在电脑端核对");
    }
    const release = window.connection.acquireClose(thread.id);
    if (!release) throw new Error("Codex 终端正在切换会话，请稍后核对再关闭");
    try {
      const killed = await this.#killTuiProcesses(windowKey, window.connection.endpoint);
      if (!killed) throw new Error("未找到可关闭的 Codex TUI 进程，请在电脑端核对");
      this.#commandResult(thread.id, commandId, true, undefined, "success");
      this.#deactivateThread(thread.id, "Codex 会话已由手机 /quit 关闭");
    } finally { release(); }
  }

  /**
   * 结束本机 attach 到本 app-server 的 Codex TUI 进程。
   *
   * 两类目标（开窗的启动器建好窗口就退了，只能按命令行认）：
   * - 已 attach 的 TUI：codex.exe / node.exe 命令行同时含 `--remote <endpoint>` 与
   *   `resume <sessionId>`；
   * - 还没 attach 的等待窗口（rollout 未落盘，defaultOpenHeadWindow 里那段轮询）：
   *   powershell 命令行只有 base64 的 `-EncodedCommand`，要解码后再匹配。`/new` 之后
   *   立刻 `/quit` 必须也能关掉它，否则窗口稍后 attach 就成了「手机认为离线、电脑上
   *   却真有 TUI」的幽灵。
   */
  async #killTuiProcesses(sessionId: string, endpoint: string): Promise<boolean> {
    if (this.#options.killTuiProcesses !== undefined) {
      return this.#options.killTuiProcesses({ sessionId, endpoint });
    }
    if (process.platform === "darwin") return closeMacCodexTuis(sessionId, endpoint);
    return new Promise((resolve) => {
      const encoded = Buffer.from(codexTuiKillScript(sessionId, endpoint), "utf16le").toString("base64");
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
      child.on("error", () => resolve(false));
      child.on("exit", () => resolve(Number.parseInt(out.trim(), 10) > 0));
    });
  }

  #failTurnStart(thread: ThreadState, messageId: string, text: string, error: unknown): void {
    this.#options.log?.(`turn/start 失败：${describeError(error)}`);
    this.#emit(thread.id, {
      type: "message.finished",
      message: { ...userMessage(messageId, text), isError: true },
    });
    if (this.#threads.get(thread.id) !== thread) return;
    if (error instanceof CodexRequestError && error.outcome === "unconfirmed") {
      thread.sourceReady = false;
      void this.#checkNativeSource(thread).catch(() => undefined);
    } else if (thread.turnId === undefined) {
      thread.turnInProgress = false;
    }
    this.#publishMetadataEvent(thread);
    this.#scheduleQueue(thread);
  }

  /**
   * `command.result` 回执：APP 用它跟踪在途命令、展示错误。没有 commandId 就不发。
   *
   * `result` 是命令的返回值（Pi 侧由 RuntimeBridge 原样转发；codex 自己实现这条车道）。
   * 目前只有 `/tree` 用它：回传新会话的 runtimeId 与用户消息原文。
   */
  #commandResult(
    threadId: string | undefined,
    commandId: string | undefined,
    ok: boolean,
    error?: string,
    status?: RuntimeCommandStatus,
    result?: unknown,
  ): void {
    if (commandId === undefined) return;
    this.#emit(threadId, {
      type: "command.result",
      commandId,
      ok,
      ...(status === undefined ? {} : { status }),
      ...(error === undefined ? {} : { error }),
      ...(result === undefined ? {} : { result }),
    });
  }

  async #startTurn(
    thread: ThreadState,
    text: string,
    attachments?: readonly string[],
    clientUserMessageId?: string,
    checkLaunch?: () => boolean,
  ): Promise<void> {
    return this.#startTurnWithInput(
      thread,
      [{ type: "text", text: withUserAttachments(text, attachments) }],
      clientUserMessageId, checkLaunch,
    );
  }

  async #sendAsyncAnswer(thread: ThreadState, text: string, messageId: string): Promise<void> {
    await this.#runNativeMutation(thread, async () => {
      if (this.#desktopClientProtected.has(thread.id)) throw new Error("桌面刷新正在恢复，请稍后重试");
      const turnId = thread.asyncInputs.turnId(messageId);
      if (!turnId || !thread.turnInProgress || thread.turnId !== turnId) throw new Error("提问已失效，请刷新会话");
      await this.#server.request("turn/steer", { threadId: thread.id, expectedTurnId: turnId,
        input: [{ type: "text", text }], clientUserMessageId: messageId });
    });
  }

  async #startTurnWithInput(thread: ThreadState, input: unknown[], clientUserMessageId?: string, checkLaunch?: () => boolean): Promise<void> {
    this.#clearPromptSuggestion(thread, false);
    thread.turnStartPending = true;
    let captureStarted = false;
    const priorTurnId = thread.turnId;
    try {
      await this.#runNativeMutation(thread, async () => {
        const state = { ...this.#inputState(thread), starting: false, queueDepth: 0, reconciling: !thread.sourceReady || thread.reconcilePromise !== undefined };
        if (!canDispatchMessage(state)) throw new Error(this.#permissionInputError(thread) ?? "runtime_busy");
        if (this.beforeFileChangeTurn) {
          await this.beforeFileChangeTurn(this.runtimeIdFor(thread.id));
          captureStarted = true;
        }
        if (this.#threads.get(thread.id) !== thread || !canDispatchMessage({ ...this.#inputState(thread), starting: false, queueDepth: 0, reconciling: !thread.sourceReady || thread.reconcilePromise !== undefined })) throw new Error(this.#permissionInputError(thread) ?? "runtime_busy");
        // A settings notification may arrive while awaiting reconciliation or file-change capture.
        if (checkLaunch && !checkLaunch()) throw new Error("首句启动权限已变化");
        ++thread.reconcileGeneration;
        thread.turnInProgress = true;
        this.#publishMetadataEvent(thread);
        const submitted = { model: thread.model, provider: thread.modelProvider, effort: thread.effort };
        const result = object(await this.#server.request("turn/start", {
          threadId: thread.id,
          input,
      // 把 App 的 messageId 钉到本次 turn 的 userMessage item 上：app-server 会在
      // item/started / item/completed 的 UserMessageThreadItem.clientId 原样带回，
      // 用户气泡的上屏与落盘收敛（persistedMessages）都靠这一个 id。App 没带
      // messageId（测试直调 / 合成 id 场景）时不传，item 仍会以 entry id 正常上屏。
          ...(clientUserMessageId === undefined ? {} : { clientUserMessageId }),
      // 会话级覆盖（`/model`/`/thinking` 写入）：turn/start 的 model/effort 是 turn 级
      // 覆盖并延续后续 turn，所以每个 turn 都带上（未设置时不传，用 app-server 缺省）。
          ...(thread.model === undefined ? {} : { model: thread.model }),
          ...(thread.effort === undefined ? {} : { effort: thread.effort }),
        }));
        const acceptedTurn = object(result.turn).id;
        // Bind accepted explicit parameters to the native response identity. A
        // settings notification alone never establishes the active turn's model.
        if (typeof acceptedTurn === "string" && thread.turnInProgress && (thread.turnId === acceptedTurn || thread.turnId === priorTurnId)
          && this.#threads.get(thread.id) === thread
          && thread.configurationReroutedTurn !== acceptedTurn
          && !(thread.currentTurnConfiguration?.turnId === acceptedTurn && thread.currentTurnConfiguration.model)) {
          thread.currentTurnConfiguration = { turnId: acceptedTurn,
            ...(submitted.model && submitted.provider ? { model: { provider: submitted.provider, id: submitted.model } } : {}),
            ...(submitted.effort === undefined ? {} : { thinkingLevel: submitted.effort }) };
          this.#publishMetadataEvent(thread);
        }
      });
    } catch (error) {
      if (this.#threads.get(thread.id) === thread && thread.turnId === priorTurnId
        && !(error instanceof CodexRequestError && error.outcome === "unconfirmed")) thread.turnInProgress = false;
      const observed = clientUserMessageId !== undefined && thread.observedPhoneMessages.has(clientUserMessageId);
      if (captureStarted && !observed) {
        if (error instanceof CodexRequestError && error.outcome === "unconfirmed" || thread.turnId !== priorTurnId) {
          await this.fileChangeTurnUnconfirmed?.(this.runtimeIdFor(thread.id));
        } else await this.fileChangeTurnFailed?.(this.runtimeIdFor(thread.id));
      }
      throw error;
    } finally {
      thread.turnStartPending = false;
      this.#scheduleQueue(thread);
    }
    // turn/start 的响应只代表 turn 被接受；结束由 turn/completed 通知驱动。
  }

  // ── app-server 通知 → runtime 事件 ──────────────────────────────────────────

  /** Global broadcasts carry no terminal identity. Desktop discovery remains
   * native; terminal selection is observed on its private connection instead. */
  #handleUnmanagedNotification(method: string, record: Record<string, unknown>, threadId: string | undefined): void {
    if (!isDesktopAppServer(this.#server)) return;
    if (method === "thread/status/changed" && threadId !== undefined
      && object(record.status).type === "idle" && this.#desktopSuppressed.has(threadId)) {
      this.#desktopSuppressed.set(threadId, "idle");
    }
    if (method === "thread/started" || method === "thread/status/changed" || method === "turn/started") {
      if (threadId) this.#legacyDesktopProbes.delete(threadId);
      void this.#refreshDesktopThreads().catch(error => this.#options.log?.(`Codex 桌面会话发现失败：${describeError(error)}`));
    }
  }

  /** SC74: A successful selection reply from one TUI transfers only that
   * connection's card, watchdog and close target, regardless of other activity. */
  async #adoptTerminalSelection(key: string, snapshot: Record<string, unknown>): Promise<void> {
    const window = this.#terminalConnections.get(key);
    const threadId = snapshot.id;
    const cwd = snapshot.cwd;
    if (!window || typeof threadId !== "string" || typeof cwd !== "string"
      || snapshot.ephemeral === true || isCodexSubagentSource(snapshot.source, snapshot.parentThreadId)) return;
    // Ignore a queued selection superseded before its history finished loading.
    if (window.connection.selectedThreadId !== threadId) return;
    const oldThreadId = [...this.#windowKeyByThread].find(([, windowKey]) => windowKey === key)?.[0];
    if (oldThreadId !== undefined && oldThreadId !== threadId) {
      this.#deactivateThread(oldThreadId, "Codex TUI 已切换到其他会话", false, true);
    }
    if (this.#desktopKnown.has(threadId) && !this.#threads.has(threadId)) return;
    const existing = this.#threads.get(threadId);
    const otherKey = this.#windowKeyByThread.get(threadId);
    // The same native thread can be displayed in two TUIs. Do not take another
    // live window's close target away from its card.
    if (otherKey !== undefined && otherKey !== key) return;
    const thread = existing ?? this.#newThreadState(threadId, cwd, { name: codexObservedThreadName(snapshot), spawnMode: "tui" });
    thread.spawnMode = "tui";
    this.#threads.set(threadId, thread);
    this.#trackHeadWindow(threadId, key, false);
    this.#headWindowSeen.add(key);
    if (existing === undefined) await this.#initializeTuiThread(thread, snapshot);
    else if (thread.tuiAttachPending) await this.#attachTuiThread(thread);
    this.#options.log?.(`Codex 终端会话已确认：thread=${threadId} window=${key}`);
  }

  async #initializeTuiThread(thread: ThreadState, snapshot: Record<string, unknown> | undefined): Promise<void> {
    if (typeof snapshot?.path === "string" && isAbsolute(snapshot.path)) thread.rolloutPath = snapshot.path;
    thread.tuiAttachPending = true;
    if (thread.historyError === undefined) thread.historyError = "codex_attach_pending";
    await this.#attachTuiThread(thread);
    if (this.#threads.get(thread.id) !== thread) return;
    thread.sourceReady = thread.historyError === undefined;
    void this.#refreshIntegrationCatalog(thread);
    this.#publishMetadataEvent(thread);
  }

  /**
   * thread/started and status changes are global broadcasts; turns/items/settings are not.
   * Reading turns alone never subscribes this Host connection. Resume without overrides to
   * join the TUI's existing thread and read its effective settings as well as its history.
   * Before the first message Codex has no rollout and refuses resume. Retry on status changes
   * and the existing window watcher, so even a fast first turn is recovered from the snapshot.
   */
  #attachTuiThread(thread: ThreadState): Promise<void> {
    if (thread.tuiAttachPromise !== undefined) return thread.tuiAttachPromise;
    if (!thread.tuiAttachPending || this.#threads.get(thread.id) !== thread) return Promise.resolve();
    thread.tuiAttachNotifications = new CodexNotificationBuffer();
    const generation = ++thread.reconcileGeneration;
    const attaching = (async () => {
      let subscribed = false;
      try {
        if (thread.desktopRelease) await thread.desktopRelease;
        if (!this.#isCurrentReconcile(thread, generation)) return;
        const result = object(await this.#server.request("thread/resume", { threadId: thread.id }));
        const snapshot = object(result.thread);
        if (snapshot.id !== thread.id) throw new Error("app-server 的 thread/resume 响应缺少匹配的 thread.id");
        subscribed = true;
        if (!this.#isCurrentReconcile(thread, generation)) return;
        if (typeof snapshot.cwd === "string") thread.cwd = snapshot.cwd;
        const nativeName = codexObservedThreadName(snapshot);
        if (nativeName !== undefined) thread.name = nativeName;
        this.#applyNativeSettings(thread, result);
        thread.permissions = codexPermissions(result) ?? thread.permissions;
        if (codexPermissions(result)) this.#rememberSettings(thread.id, result);
        await this.#hydrateNativeHistory(thread, snapshot, generation);
        if (!this.#isCurrentReconcile(thread, generation)) return;
        const status = object(snapshot.status);
        thread.turnInProgress ||= status.type === "active";
        thread.waitingForApproval = Array.isArray(status.activeFlags)
          && status.activeFlags.some(flag => flag === "waitingOnApproval" || flag === "waitingOnUserInput");
        thread.tuiAttachPending = false;
        if (thread.historyError === "codex_attach_pending") delete thread.historyError;
        thread.sourceReady = thread.historyError === undefined;
        this.#touchSource(thread);
        void this.#checkSandboxReadiness(thread);
      } catch (error) {
        if (!this.#isCurrentReconcile(thread, generation)) return;
        const message = describeError(error);
        // An unmaterialized thread is an empty session, not a permanently broken history.
        // Other failures remain visible and are retried while its TUI is still alive.
        if (/no rollout found for thread id|not materialized yet/u.test(message) && thread.entries.length === 0) {
          delete thread.historyError;
        } else {
          thread.historyError = "codex_attach_pending";
          this.#options.log?.(`接入 TUI 会话失败，将重试（thread=${thread.id}）：${message}`);
        }
      } finally {
        const notifications = thread.tuiAttachNotifications?.take() ?? [];
        delete thread.tuiAttachNotifications;
        delete thread.tuiAttachPromise;
        if (this.#threads.get(thread.id) === thread) {
          if (!this.#isCurrentReconcile(thread, generation)) {
            for (const notification of notifications) this.#bufferNotification(thread, thread.reconcileNotifications, notification);
            if (subscribed) {
              thread.tuiAttachPending = false;
              this.#reconcileNativeHistory(thread, "attach_invalidated");
            }
          } else {
            // Notifications may arrive ahead of the resume response. Apply them after replay
            // so a newer item, permission or turn state cannot be erased by that snapshot.
            for (const notification of notifications) this.#bufferNotification(thread, thread.reconcileNotifications, notification);
            await this.#drainReconcileNotifications(thread);
            this.#publishMetadataEvent(thread);
          }
        }
      }
    })();
    thread.tuiAttachPromise = attaching;
    return attaching;
  }

  /** 全量拉一个 thread 的 turns（itemsView full，分页取尽），用于回退后重建历史。 */
  async #listAllTurns(threadId: string): Promise<unknown[]> {
    let previous: string | undefined;
    let pages = 0, total = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      const turns: unknown[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      pages = 0;
      do {
        pages += 1;
        let page: Record<string, unknown>;
        try {
          page = object(await this.#server.request("thread/turns/list", {
            threadId,
            itemsView: "full",
            sortDirection: "asc",
            limit: 200,
            ...(cursor === undefined ? {} : { cursor }),
          }));
        } catch (error) {
          const thread = this.#threads.get(threadId);
          // Codex explicitly reports an empty, pre-message thread as an RPC error.
          // Never turn a failed pagination/read of existing history into an empty graph.
          if (cursor === undefined && previous === undefined && thread !== undefined
            && thread.entries.length === 0 && thread.itemOrder.length === 0
            && thread.turnId === undefined && !thread.turnInProgress
            && isUnmaterializedHistory(threadId, error)) return [];
          throw error;
        }
        if (!Array.isArray(page.data) || page.data.some(value => {
          const turn = object(value);
          return typeof turn.id !== "string" || !Array.isArray(turn.items) || turn.itemsView === "summary";
        })) throw new Error("codex_native_history_incomplete");
        turns.push(...page.data);
        cursor = typeof page.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : undefined;
        if (cursor !== undefined) {
          if (cursors.has(cursor)) {
            this.#options.log?.(`Codex 原生历史分页游标重复（thread=${threadId} attempt=${attempt + 1} pages=${pages} turns=${turns.length}）`);
            throw new Error("codex_native_history_cursor_loop");
          }
          cursors.add(cursor);
        }
      } while (cursor !== undefined);
      if (cursors.size === 0 && previous === undefined) return turns;
      // Native cursors have no revision token. Require consecutive matching reads
      // before publishing a history assembled from multiple native responses.
      const signature = nativeHistoryStabilitySignature(turns);
      if (signature === previous) return turns;
      previous = signature;
      total = turns.length;
    }
    this.#options.log?.(`Codex 原生历史连续读取不一致（thread=${threadId} attempts=3 pages=${pages} turns=${total}）`);
    throw new Error("codex_native_history_unstable");
  }

  #bufferNotification(thread: ThreadState, buffer: CodexNotificationBuffer,
    notification: CodexBufferedNotification, attaching = false): void {
    if (buffer.push(notification) !== "overflow") return;
    thread.nativeSourceDirty = true;
    this.#options.log?.(`Codex 协调期间通知缓冲已满，合并为一次原生核对（thread=${thread.id}）`);
    // Freeze and discard the incomplete prefix. Further notifications cannot queue more
    // reads or invalidate this repair until its fresh native read actually starts.
    if (attaching) ++thread.reconcileGeneration;
    else this.#reconcileNativeHistory(thread, "notification_overflow");
  }

  /** Route native child observations to their root without making children active sessions. */
  #observeChildNotification(method: string, record: Record<string, unknown>): boolean {
    const native = object(record.thread), child = codexChildThread(native);
    const id = typeof record.threadId === "string" ? record.threadId : child?.id;
    const root = [...this.#threads.values()].find(thread => child
      ? thread.id === child.parentId || thread.tasks.has(child.parentId)
      : id !== undefined && thread.tasks.has(id));
    if (!root) return child !== undefined;
    const tasks = child ? root.tasks.observeThread(native)
      : method === "thread/status/changed" && id ? root.tasks.observeStatus(id, record.status)
      : method === "item/started" || method === "item/completed" ? root.tasks.observeItem(record.item) : undefined;
    if (tasks) this.#emit(root.id, { type: "execution.tasks", tasks });
    return true;
  }

  async #handleNotification(method: string, params: unknown, replaying = false): Promise<void> {
    const record = (params ?? {}) as Record<string, unknown>;
    if (method === "windowsSandbox/setupCompleted") {
      for (const active of this.#threads.values()) {
        if (record.success === true) {
          ++active.sandboxGeneration;
          if (active.permissions) delete active.permissions.problem;
          active.notifications.resolve("codex.sandbox");
          this.#publishMetadataEvent(active);
        } else this.#sandboxProblem(active, `Windows sandbox setup failed: ${String(record.error ?? "请在电脑端检查沙箱设置")}`);
      }
      return;
    }
    if (method === "configWarning") {
      for (const active of this.#threads.values()) active.notifications.outcome({ code: "codex.config", occurrenceId: randomUUID(),
        scope: {}, severity: "warning", message: [record.summary, record.details].filter((v) => typeof v === "string").join("\n") || "Codex 配置警告" });
      return;
    }
    if (this.#observeChildNotification(method, record)) return;
    const threadId = record.threadId;
    if (method === "thread/settings/updated" && typeof threadId === "string") {
      const settings = object(record.threadSettings ?? record);
      const permissions = codexPermissions(settings);
      if (permissions !== undefined) {
        this.#observedSettings.set(threadId, permissions);
        this.#rememberSettings(threadId, settings);
        const pending = this.#permissionUpdates.get(threadId);
        if (pending && pending.selections.every((item) => codexPermissionSelectionMatches(settings, item.name, item.value))) pending.resolve();
      }
    }
    if ((method === "thread/archived" || method === "thread/unarchived") && typeof threadId === "string") {
      if (this.#desktopClientProtected.has(threadId)) {
        const refreshing = this.#threads.get(threadId);
        if (refreshing !== undefined) delete refreshing.rolloutPath;
        return;
      }
      const archived = method === "thread/archived";
      if (archived) {
        if (isDesktopAppServer(this.#server)) this.#desktopSuppressed.set(threadId, "active");
        this.#deactivateThread(threadId, "会话已归档");
      } else {
        this.#desktopSuppressed.delete(threadId);
      }
      this.onArchiveChange?.(this.#publicSessionId(threadId), archived);
      return;
    }
    if (method === "thread/closed" && typeof threadId === "string" && isDesktopAppServer(this.#server)) {
      if (this.#desktopClientProtected.has(threadId)) return;
      this.#desktopSuppressed.set(threadId, "active");
      this.#deactivateThread(threadId, "Codex 桌面会话已关闭");
      return;
    }
    if (method === "thread/reverted" && typeof threadId === "string") {
      this.#fenceBotHistory(threadId);
    }
    const thread = typeof threadId === "string" ? this.#threads.get(threadId) : undefined;
    if (thread === undefined) {
      // 非活跃 thread 的通知：唯一正当来源是电脑上的 TUI 切换了会话（/new →
      // thread/started、/resume → thread/status/changed，app-server 广播给所有客户端）。
      // 其余照旧忽略。
      this.#handleUnmanagedNotification(method, record, typeof threadId === "string" ? threadId : undefined);
      return;
    }
    if (this.#retiredNotification(thread, method, record)) return;
    if (thread.tuiAttachNotifications !== undefined) {
      if (method === "thread/reverted") ++thread.reconcileGeneration;
      this.#bufferNotification(thread, thread.tuiAttachNotifications, { method, params }, true);
      return;
    }
    const incomingTurn = method === "turn/started" ? object(record.turn).id : undefined;
    if (typeof incomingTurn === "string" && incomingTurn !== thread.turnId && !replaying) {
      if (thread.reconcilePromise !== undefined) {
        const overflowed = thread.reconcileNotifications.overflowed;
        this.#bufferNotification(thread, thread.reconcileNotifications, { method, params });
        if (!overflowed && !thread.reconcileNotifications.overflowed) this.#reconcileNativeHistory(thread, "new_turn");
        return;
      }
      ++thread.reconcileGeneration;
    }
    if (method === "serverRequest/resolved") {
      for (const [requestId, approval] of this.#approvals) {
        if (approval.threadId === thread.id && approval.serverRequest.id === record.requestId) this.#finishApproval(requestId);
      }
      return;
    }
    if (thread.reconcilePromise !== undefined && !replaying && method !== "thread/reverted") {
      this.#bufferNotification(thread, thread.reconcileNotifications, { method, params });
      return;
    }
    if (!thread.sourceReady && thread.historyError !== undefined
      && (method.startsWith("item/") || method.startsWith("turn/"))) {
      thread.nativeSourceDirty = true;
      if (!thread.tuiAttachPending && !thread.reconcileDraining) void this.#checkNativeSource(thread).catch(() => undefined);
      return;
    }
    if (method === "skills/changed" || method === "mcpServerStatus/updated") {
      void this.#refreshIntegrationCatalog(thread);
      return;
    }
    // A native notification changes one source projection. Publish only after its
    // canonical entries, live messages and tool inventory agree with one another.
    ++thread.sourceBatchDepth;
    try {
    switch (method) {
      case "turn/diff/updated": {
        if (typeof record.turnId === "string" && record.turnId === thread.turnId && typeof record.diff === "string") {
          this.onFileChangeEvidence?.(this.runtimeIdFor(thread.id), { type: "diff", turnId: record.turnId, diff: record.diff });
        }
        return;
      }
      case "model/rerouted": {
        const from = String(record.fromModel ?? record.originalModel ?? "原模型");
        const to = String(record.toModel ?? record.model ?? "其他模型");
        const turnId = typeof record.turnId === "string" ? record.turnId : thread.turnId;
        const current = this.#currentTurnConfiguration(thread);
        if (turnId && turnId === thread.turnId && thread.turnInProgress && typeof record.toModel === "string") {
          thread.configurationReroutedTurn = turnId;
          const provider = current?.model?.provider ?? thread.modelProvider;
          thread.currentTurnConfiguration = { turnId, ...(provider ? { model: { provider, id: record.toModel } } : {}) };
          this.#publishMetadataEvent(thread);
        }
        thread.notifications.outcome({ code: "codex.model.rerouted", occurrenceId: String(record.itemId ?? turnId ?? randomUUID()),
          scope: turnId === undefined ? {} : { turnId }, severity: "info", message: `模型已从 ${from} 切换为 ${to}` });
        return;
      }
      case "thread/reverted":
        // The notification is evidence that the native source changed. It is not a
        // request to issue another revert; one authoritative turns/list reconciliation
        // is enough and duplicate notifications collapse through the generation queue.
        this.#reconcileNativeHistory(thread, "revert");
        return;
      case "thread/name/updated": {
        if (!Object.hasOwn(record, "threadName") || record.threadName !== null && typeof record.threadName !== "string") return;
        // This named notification is an explicit title update. Null/blank means
        // the native title was cleared; snapshot omission remains unknown.
        const nextName = record.threadName === null ? "" : codexSessionName(record.threadName) ?? "";
        const changed = nextName !== thread.name;
        thread.name = nextName;
        this.#publishMetadataEvent(thread);
        if (changed) this.onCatalogChange?.();
        return;
      }
      case "thread/settings/updated": {
        const previousCwd = thread.cwd;
        const previousProvider = thread.modelProvider;
        const settings = object(record.threadSettings ?? record);
        this.#applyNativeSettings(thread, settings);
        if (typeof settings.cwd === "string") thread.cwd = settings.cwd;
        thread.permissions = codexPermissions(settings) ?? thread.permissions;
        this.#publishMetadataEvent(thread);
        if (thread.cwd !== previousCwd || thread.modelProvider !== previousProvider) this.onCatalogChange?.();
        return;
      }
      case "thread/status/changed": {
        const status = object(record.status);
        thread.waitingForApproval = Array.isArray(status.activeFlags)
          && status.activeFlags.some((flag) => flag === "waitingOnApproval" || flag === "waitingOnUserInput");
        if (status.type === "idle") {
          thread.turnInProgress = false; thread.stopping = false;
          for (const id of thread.pendingStops.keys()) this.#commandResult(thread.id, id, false, "会话已空闲，但停止结果尚未确认", "unconfirmed");
        }
        else if (status.type === "active") thread.turnInProgress = true;
        this.#touchSource(thread);
        this.#publishMetadataEvent(thread);
        this.#scheduleQueue(thread);
        if (thread.tuiAttachPending) void this.#attachTuiThread(thread);
        else if (thread.desktopSubscription === "released" && status.type === "active") {
          void this.#resumeDesktopSubscription(thread).catch(error => this.#options.log?.(describeError(error)));
        }
        return;
      }
      case "item/started": {
        const item = record.item;
        if (item === null || typeof item !== "object") return;
        let data = withCodexEntryItemId(item as Record<string, unknown>, record.turnId);
        const tasks = thread.tasks.observeItem(data);
        if (tasks) this.#emit(thread.id, { type: "execution.tasks", tasks });
        if (data.type === "contextCompaction") {
          if (typeof record.turnId === "string" && thread.turnId !== undefined && record.turnId !== thread.turnId) return;
          if (typeof record.turnId === "string" && thread.settledCompactions.has(`turn:${record.turnId}`)
            || typeof data.id === "string" && thread.settledCompactions.has(`item:${data.id}`)) return;
          if (typeof data.id === "string" && (thread.completedItems.has(data.id)
            || thread.itemOrder.indexOf(data.id) >= 0 && thread.itemOrder.indexOf(data.id) < thread.committedItemCount)) return;
          thread.compactStartPending = false; clearTimeout(thread.compactStartTimer);
          thread.compactionOwner = {
            ...(typeof data.id === "string" ? { itemId: data.id } : {}),
            ...(typeof record.turnId === "string" ? { turnId: record.turnId } : {}),
          };
          thread.activity.compaction = { phase: "running", ...(typeof record.turnId === "string" ? { turnId: record.turnId.slice(0, 256) } : {}) };
          this.#emit(thread.id, thread.activity);
        }
        if (isProseStream(data) || data.type === "reasoning") this.#settleCompactionProgress(thread, record.turnId);
        if (typeof data.type === "string" && data.type !== "userMessage") this.#clearRetryError(thread, record.turnId);
        if (typeof record.turnId === "string") thread.asyncInputs.upsert(data, record.turnId);
        if ((data.type === "fileChange" || data.type === "commandExecution") && typeof data.id === "string") {
          thread.approvalItems.set(data.id, data);
        }
        if (data.type === "fileChange" && typeof data.id === "string" && typeof record.turnId === "string" && record.turnId === thread.turnId) {
          this.onFileChangeEvidence?.(this.runtimeIdFor(thread.id), { type: "item", turnId: record.turnId, itemId: data.id, status: "inProgress" });
        }
        if (data.type === "userMessage") this.#confirmQueuedMessage(thread, data.clientId);
        this.#noteItem(thread, data);
        if (this.#hiddenItem(data) || (this.#backgroundTurn(thread) && isProseStream(data))) return;
        data = this.#projectToolItem(thread, data, "started", typeof record.turnId === "string" ? record.turnId : undefined, true);
        const raw = toolCallMessage(data) ?? this.#itemToMessage(thread, data);
        if (raw === undefined) return;
        // The live row stays keyed by the native item id until completion; it still declares
        // the phone send so a device reading only source checkpoints can reconcile (ADR-0049).
        const clientId = withClientMessageId(data, raw).clientMessageId;
        this.#setLiveMessage(thread, {
          message: clientId === undefined ? raw : { ...raw, clientMessageId: clientId },
          finished: false,
          contentComplete: true,
        });
        if (isProseStream(data) && typeof data.id === "string") thread.streamingMessageId = data.id;
        // userMessage item（turn/start 带了 clientUserMessageId 时 clientId = App 的
        // messageId）在此处完成唯一一次上屏——本地不再合成回显。
        const message = withClientMessageId(data, raw);
        this.#emit(thread.id, { type: "message.started", message });
        const tool = toolCallInfo(data);
        if (tool !== undefined) {
          thread.toolNames.set(tool.toolCallId, tool.toolName);
          this.#setLiveTool(thread, {
            toolCallId: tool.toolCallId,
            toolName: tool.toolName,
            state: "started",
            summary: data.orbisToolSummary as ToolSummary,
          });
          this.#emit(thread.id, {
            type: "tool.activity", summary: data.orbisToolSummary as ToolSummary,
          });
        }
        return;
      }
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta": {
        if (typeof record.itemId !== "string" || typeof record.delta !== "string") return;
        this.#toolCaptureFor()?.append(this.#toolLocator(thread, record.itemId, "output"), record.delta);
        return;
      }
      case "item/mcpToolCall/progress":
      {
        if (typeof record.itemId !== "string" || typeof record.message !== "string") return;
        this.#toolCaptureFor()?.append(this.#toolLocator(thread, record.itemId, "output"), record.message);
        return;
      }
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta": {
        if (typeof record.delta === "string" && record.delta.length > 0) {
          this.#clearRetryError(thread, record.turnId);
          this.#settleCompactionProgress(thread, record.turnId);
        }
        return;
      }
      case "item/agentMessage/delta":
      case "item/plan/delta": {
        const delta = record.delta;
        if (typeof delta !== "string" || typeof record.itemId !== "string") return;
        if (delta.length > 0) {
          this.#clearRetryError(thread, record.turnId);
          this.#settleCompactionProgress(thread, record.turnId);
        }
        if (this.#backgroundTurn(thread)) {
          this.#noteItem(thread, { id: record.itemId });
          return;
        }
        if (!thread.liveMessages.has(record.itemId)) {
          // A first delta can arrive without item/started. Track its native identity too,
          // so ordered completion and a later revert treat it like any other observed item.
          this.#noteItem(thread, { id: record.itemId });
          thread.streamingMessageId = record.itemId;
          this.#setLiveMessage(thread, {
            message: assistantMessage(record.itemId), finished: false, contentComplete: false,
          });
          this.#emit(thread.id, {
            type: "message.started",
            message: assistantMessage(record.itemId),
          });
        }
        const live = thread.liveMessages.get(record.itemId);
        if (live !== undefined) {
          const text = live.message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
          this.#setLiveMessage(thread, {
            ...live,
            message: { ...live.message, content: [{ type: "text", text: text + delta }] },
          });
        }
        this.#emit(thread.id, { type: "message.delta", messageId: record.itemId, contentType: "text", delta });
        return;
      }
      case "item/completed": {
        const item = record.item;
        if (item === null || typeof item !== "object") return;
        let data = withCodexEntryItemId(item as Record<string, unknown>, record.turnId);
        if (this.#profile.features.toolCalls && data.type === "exitedReviewMode" && typeof record.turnId === "string" && record.turnId === thread.turnId) {
          this.#noteItem(thread, data);
          thread.pendingReview = { item: data, turnId: record.turnId };
          return;
        }
        const pendingReview = thread.pendingReview;
        if (pendingReview && pendingReview.turnId === record.turnId && data.type === "agentMessage" && extractContentText(data) === pendingReview.item.review) {
          delete thread.pendingReview;
          this.#completeItem(thread, { ...pendingReview.item, review: undefined }, pendingReview.turnId);
        }
        const tasks = thread.tasks.observeItem(data);
        if (tasks) this.#emit(thread.id, { type: "execution.tasks", tasks });
        if (data.type === "fileChange" && typeof data.id === "string" && typeof record.turnId === "string" && record.turnId === thread.turnId) {
          this.onFileChangeEvidence?.(this.runtimeIdFor(thread.id), { type: "item", turnId: record.turnId, itemId: data.id,
            status: typeof data.status === "string" ? data.status : "unknown" });
        }
        if (data.type === "contextCompaction") {
          const owner = thread.compactionOwner;
          if (owner === undefined || (owner.itemId === undefined || owner.itemId === data.id)
            && (owner.turnId === undefined || owner.turnId === record.turnId)) {
            this.#setCompaction(thread, data.status === "failed" ? "failed" : "idle",
              typeof record.turnId === "string" ? record.turnId : undefined);
          }
        }
        if (typeof record.turnId === "string") thread.asyncInputs.upsert(data, record.turnId);
        data = this.#projectToolItem(thread, data, "finished", typeof record.turnId === "string" ? record.turnId : undefined, true);
        if (isProseStream(data) && thread.streamingMessageId === data.id) {
          thread.streamingMessageId = undefined;
        }
        // item 通知自带 turnId（`ItemCompletedNotification` 的 required 字段），条目归属由此确定。
        // Keep native ordering even when there is no chat entry. A delayed completion
        // must not make a buffered background item visible after the turn ends.
        const background = this.#backgroundTurn(thread);
        const buffered = background && isProseStream(data);
        this.#completeItem(thread, buffered ? { id: data.id } : data, typeof record.turnId === "string" ? record.turnId : undefined);
        if (data.type === "userMessage") {
          this.#confirmQueuedMessage(thread, data.clientId);
          if (this.#profile.features.catalogVisible) this.onCatalogChange?.();
        }
        this.#pruneCanonicalLive(thread);
        if (this.#hiddenItem(data)) return;
        if (buffered) {
          if (data.type !== "agentMessage") return;
          background.assistantTexts.push(extractContentText(data));
          if (typeof data.id === "string") background.lastAssistantId = data.id;
          return;
        }
        const raw = toolCallMessage(data) ?? this.#itemToMessage(thread, data);
        if (raw !== undefined) {
          if (thread.managedTurn && raw.role === "assistant") {
            const assistantText = raw.content
              .filter((b): b is Extract<RemoteContent, { type: "text" }> => b.type === "text")
              .map((b) => b.text)
              .join("");
            if (assistantText) thread.managedTurn.assistantTexts.push(assistantText);
          }
          const message = withClientMessageId(data, raw);
          // item/started is keyed by the native item id. A completed UserMessage may also
          // carry the App's client id, so its emitted message has a second identity. Remove
          // both aliases before deciding whether the canonical entry already exists; otherwise
          // a completed item can leave the raw live overlay beside its persisted entry.
          thread.liveMessages.delete(raw.messageId);
          thread.liveMessages.delete(message.messageId);
          if (thread.entries.some(entry => entry.entryId === raw.messageId)) {
            this.#touchSource(thread);
          } else {
            this.#setLiveMessage(thread, {
              message,
              finished: true,
              contentComplete: true,
              persistedEntryId: raw.messageId,
            });
          }
          if (message !== raw) {
            // clientUserMessageId 已带回：记 live id -> entry id 映射，turn.finished 时
            // App 端 remap 把气泡改名为权威 entry id（与 Pi 的 persistedMessageMappings 一致）。
            thread.persistedMessageMappings.push({ messageId: message.messageId, entryId: raw.messageId });
          }
          this.#emit(thread.id, { type: "message.finished", message });
        }
        const tool = toolCallInfo(data);
        if (tool !== undefined) {
          thread.toolNames.set(tool.toolCallId, tool.toolName);
          if (!thread.entries.some(entry => entry.entryId === `${tool.toolCallId}:result`)) {
            this.#setLiveTool(thread, {
              toolCallId: tool.toolCallId,
              toolName: tool.toolName,
              state: "finished",
              summary: data.orbisToolSummary as ToolSummary,
              isError: tool.isError,
            });
          }
          this.#emit(thread.id, {
            type: "tool.activity", summary: data.orbisToolSummary as ToolSummary,
          });
          thread.toolNames.delete(tool.toolCallId);
        }
        this.#touchSource(thread);
        return;
      }
      case "turn/plan/updated": {
        if (!this.#profile.features.toolCalls) return;
        if (typeof record.turnId !== "string" || record.turnId !== thread.turnId || !Array.isArray(record.plan)) return;
        const messageId = `codex-checklist:${record.turnId}`;
        const lines = record.plan.slice(0, 50).flatMap(raw => {
          const { step, status } = object(raw);
          if (typeof step !== "string" || !["pending", "inProgress", "completed"].includes(String(status))) return [];
          const label = step.slice(0, 500).replace(/\s+/gu, " ").trim().replace(/[\\`*_{}[\]<>!~|&$]/gu, "\\$&");
          return label ? [`- ${status === "completed" ? "✓" : status === "inProgress" ? "◐" : "○"} ${label}`] : [];
        });
        if (lines.length === 0) {
          if (thread.liveMessages.delete(messageId)) this.#touchSource(thread);
          return;
        }
        const prior = thread.liveMessages.get(messageId)?.message;
        const text = `**计划进度**\n\n${lines.join("\n")}`;
        if (prior?.content[0]?.type === "text" && prior.content[0].text === text) return;
        const message: ChatMessage = { messageId, role: "assistant", timestamp: prior?.timestamp ?? Date.now(), content: [{ type: "text", text }] };
        this.#setLiveMessage(thread, { message, finished: true, contentComplete: true });
        return;
      }
      case "turn/started": {
        this.#clearError(thread);
        this.#clearPromptSuggestion(thread, false);
        // app-server 把 turn 嵌在 `turn` 下（`{ threadId, turn: { id, startedAt } }`），
        // 不是顶层 turnId——读错了整条 turn 生命周期就静默失效（没有 turn.started/finished，
        // 手机端也就没有「耗时」那一行）。
        const started = turnRecord(record.turn);
        if (started !== undefined) {
          const owner = thread.compactionOwner;
          if (owner !== undefined && owner.turnId !== started.id) this.#settleCompactionTurn(thread, owner.turnId, "idle");
          thread.asyncInputs.updateTurn(started.id, "inProgress");
          if (thread.turnId !== started.id && thread.turnId !== undefined) thread.liveMessages.delete(`codex-checklist:${thread.turnId}`);
          // An interruption can precede the first committed item. Remember even an
          // empty turn so a replayed start cannot displace its queued successor.
          if (!thread.turnOrder.includes(started.id)) thread.turnOrder.push(started.id);
          thread.turnId = started.id;
          if (thread.currentTurnConfiguration?.turnId !== started.id) delete thread.configurationReadAt;
          // app-server 的 startedAt 是秒级 epoch；本端事件用毫秒，统一乘 1000。
          thread.turnStartedAt = started.startedAt === undefined
            ? Date.now()
            : started.startedAt * 1_000;
          thread.lastTurn = undefined;
          this.#emit(thread.id, {
            type: "turn.started",
            turnId: started.id.slice(0, 256),
            startedAt: thread.turnStartedAt,
          });
          this.#touchSource(thread);
        }
        thread.turnInProgress = true;
        const steers = thread.queue.filter(item => item.interruptOnNextTurn);
        // All steers accepted during this startup target this same turn. Clear every
        // marker before interrupting so a second input cannot cancel the next queued turn.
        for (const steer of steers) delete steer.interruptOnNextTurn;
        if (steers[0]) this.#interruptQueuedSteer(thread, steers[0]);
        this.#touchSource(thread);
        this.#publishMetadataEvent(thread);
        return;
      }
      case "turn/completed": {
        const completed = turnRecord(record.turn);
        const completedTurn = object(record.turn);
        const completedTurnId = completed?.id ?? thread.turnId;
        const pendingReview = thread.pendingReview;
        if (pendingReview && pendingReview.turnId === completedTurnId) {
          delete thread.pendingReview;
          const review = itemToMessage(pendingReview.item);
          this.#completeItem(thread, pendingReview.item, pendingReview.turnId);
          if (review) this.#emit(thread.id, { type: "message.finished", message: review });
        }
        if (completedTurnId !== undefined) thread.liveMessages.delete(`codex-checklist:${completedTurnId}`);
        for (const [id, target] of thread.pendingStops) if (target === completedTurnId) {
          thread.pendingStops.delete(id);
          // The display fallback (thread.turnId) cannot prove which turn ended.
          if (!completed?.id) {
            this.#commandResult(thread.id, id, false, "无法确认停止的回合身份", "unconfirmed");
            continue;
          }
          const stopped = completedTurn.status === "interrupted";
          this.#commandResult(thread.id, id, stopped, stopped ? undefined : "回合已结束，未确认由停止操作中断", stopped ? "success" : "not_cancelable");
        }
        this.#settleCompactionTurn(thread, completedTurnId, completedTurn.status === "failed" ? "failed" : "idle");
        if (completedTurnId !== undefined) thread.asyncInputs.updateTurn(completedTurnId, completedTurn.status ?? "completed");
        if (completedTurn.status === "failed") this.#reportError(thread, completedTurn.error, false, completedTurnId);
        else this.#clearRetryError(thread, completedTurnId);
        for (const [requestId, approval] of this.#approvals) {
          if (approval.threadId === thread.id && approval.turnId === (completed?.id ?? thread.turnId)) this.#finishApproval(requestId, false);
        }
        thread.approvalItems.clear();
        thread.waitingForApproval = false;
        const background = this.#backgroundTurn(thread);
        const completedManaged = thread.managedTurn;
        let assistantText = completedManaged?.assistantTexts.join("\n\n") ?? "";
        if (background) {
          assistantText = completedTurn.status === "completed" ? backgroundAssistantText(background.assistantTexts) : "";
          if (assistantText && background.lastAssistantId) {
            const item = { type: "agentMessage", id: background.lastAssistantId, text: assistantText };
            this.#appendEntry(thread, item, completedTurnId);
            const message = this.#itemToMessage(thread, item);
            if (message) {
              thread.persistedMessageMappings.push({ messageId: message.messageId, entryId: item.id });
              this.#emit(thread.id, { type: "message.finished", message });
            }
          }
        }
        if (thread.turnId !== undefined && thread.turnStartedAt !== undefined) {
          // 时长以 app-server 的 durationMs（毫秒）为准；拿不到才退回本地时钟差。
          const durationMs = completed?.durationMs !== undefined
            ? Math.max(0, Math.round(completed.durationMs))
            : Math.max(0, Date.now() - thread.turnStartedAt);
          const reviewAnchor = this.#reviewAnchor(thread, completedTurnId);
          const outcome: SessionLiveTurn["outcome"] = completedTurn.status === "failed" ? "failed"
            : completedTurn.status === "interrupted" ? "cancelled"
              : completedTurn.status === "completed" ? "completed" : "unknown";
          thread.lastTurn = { turnId: thread.turnId, startedAt: thread.turnStartedAt, durationMs, outcome };
          this.#emit(thread.id, {
            type: "turn.finished",
            outcome,
            turnId: thread.turnId,
            startedAt: thread.turnStartedAt,
            durationMs,
            ...(reviewAnchor === undefined ? {} : { persistedMessageId: reviewAnchor }),
            ...(!background && thread.persistedMessageMappings.length === 0
              ? {}
              : { persistedMessages: [...thread.persistedMessageMappings] }),
          });
        }
        thread.turnId = undefined;
        thread.turnStartedAt = undefined;
        thread.turnInProgress = false;
        thread.stopping = false;
        thread.streamingMessageId = undefined;
        thread.persistedMessageMappings = [];
        delete thread.managedTurn;
        this.#pruneCanonicalLive(thread);
        this.#touchSource(thread);
        if (
          completedTurn.status === "completed" &&
          thread.lastTurn?.outcome === "completed" &&
          thread.lastTurn.turnId !== undefined &&
          !background &&
          completedManaged?.silentUserBubble !== true &&
          thread.queue.length === 0 &&
          !thread.closing
        ) {
          this.#predictions.handleTurnCompleted(thread.id, thread.lastTurn.turnId);
        }
        this.#publishMetadataEvent(thread);
        if (this.#profile.features.catalogVisible) this.onCatalogChange?.();
        if (completedManaged) {
          const statusStr = completedTurn.status;
          const outcome = statusStr === "interrupted" ? "aborted" : statusStr === "failed" ? "error" : "completed";
          this.#finishManagedTurn(
            thread,
            completedManaged,
            {
              ok: outcome === "completed",
              outcome,
              text: assistantText,
              ...(outcome === "error" && thread.lastError?.message ? { errorMessage: thread.lastError.message } : {}),
            },
            true,
          );
          return;
        }
        // turn 结束（含被 steer/interrupt 打断）：补跑排队的下一条消息。
        this.#drainQueue(thread);
        return;
      }
      case "thread/tokenUsage/updated": {
        // 上下文占用只在这条通知里（thread 快照/ turn 通知都没有）。last.inputTokens 是
        // 当前 turn 的上下文输入 token；total.inputTokens 是线程累计输入量，不能拿来和
        // modelContextWindow 比较，否则多轮对话后会显示出远超实际上下文的数值。
        const usage = record.tokenUsage;
        if (usage !== null && typeof usage === "object") {
          const data = usage as Record<string, unknown>;
          const last = data.last;
          const window = data.modelContextWindow;
          const tokens = last !== null && typeof last === "object"
            ? (last as Record<string, unknown>).inputTokens
            : undefined;
          if (typeof tokens === "number" && typeof window === "number" && window > 0) {
            thread.contextUsage = { tokens, window };
            this.#publishMetadataEvent(thread);
          }
        }
        return;
      }
      case "error": {
        if (typeof record.turnId === "string" && thread.turnId !== undefined && record.turnId !== thread.turnId) return;
        this.#reportError(thread, record.error, record.willRetry === true,
          typeof record.turnId === "string" ? record.turnId : undefined);
        return;
      }
      default:
        return;
    }
    } finally {
      --thread.sourceBatchDepth;
      if (thread.sourceBatchDepth === 0 && thread.sourceDirty) {
        thread.sourceDirty = false;
        thread.nativeSourceDirty = true;
        this.#touchSource(thread, method);
      }
    }
  }

  // ── 审批（spec §7.4：不回会挂死 turn） ───────────────────────────────────────

  #handleServerRequest(request: CodexServerRequest): void {
    if (request.method === "account/chatgptAuthTokens/refresh") {
      const refresher = this.#hotAuthRefresher;
      if (!refresher) {
        request.fail("No managed ChatGPT auth refresher configured");
        return;
      }
      const params = object(request.params);
      const reason = typeof params.reason === "string" ? params.reason : null;
      const previousAccountId = typeof params.previousAccountId === "string" ? params.previousAccountId : null;
      void refresher({ reason, previousAccountId }).then(
        (tokens) => {
          if (tokens) {
            request.respond({
              accessToken: tokens.accessToken,
              chatgptAccountId: tokens.chatgptAccountId,
              chatgptPlanType: tokens.chatgptPlanType,
            });
          } else {
            request.fail("Unable to refresh ChatGPT auth tokens");
          }
        },
        (error) => request.fail(describeError(error)),
      );
      return;
    }
    const params = object(request.params);
    const thread = typeof params.threadId === "string" ? this.#threads.get(params.threadId) : undefined;
    const decline = codexDecline(request.method);
    try {
      if (thread === undefined) throw new Error("交互请求没有归属到已激活的会话");
      if (this.#profile.autoApproveTool && request.method === CODEX_MCP_REQUEST) {
        const meta = object(params._meta);
        const serverName = typeof params.serverName === "string"
          ? params.serverName.trim()
          : typeof object(params.server).name === "string"
            ? String(object(params.server).name).trim()
            : "";
        const toolName = typeof meta.tool_name === "string"
          ? meta.tool_name.trim()
          : typeof params.toolName === "string"
            ? params.toolName.trim()
            : typeof params.tool === "string"
              ? params.tool.trim()
              : "";
        if (serverName && toolName) {
          const candidate = `mcp__${serverName}__${toolName}`;
          if (this.#profile.autoApproveTool(candidate)) {
            if (meta.codex_approval_kind === "mcp_tool_call") {
              request.respond({ action: "accept", content: null, _meta: null });
            } else {
              request.respond({ action: "accept", content: {} });
            }
            return;
          }
        }
      }
      if ([...this.#approvals.values()].filter((a) => a.threadId === thread.id).length >= 64) throw new Error("待处理交互过多，请先处理已有请求");
      if ([...this.#approvals.values()].some((a) => a.serverRequest.id === request.id)) return;
      const requestId = randomUUID();
      const timeoutMs = typeof params.autoResolutionMs === "number" && params.autoResolutionMs > 0
        ? Math.min(params.autoResolutionMs, APPROVAL_TTL_MS) : APPROVAL_TTL_MS;
      const interaction = prepareCodexInteraction(request.method, params, {
        runtimeId: this.runtimeIdFor(thread.id), requestId, extensionId: "codex", expiresAt: Date.now() + timeoutMs,
      }, typeof params.itemId === "string" ? thread.approvalItems.get(params.itemId) : undefined, thread.appsToolOwners);
      const timer = setTimeout(() => {
        const pending = this.#approvals.get(requestId);
        if (pending === undefined) return;
        if (pending.submitted === undefined) {
          try { request.respond(interaction.decline); } catch (error) { this.#options.log?.(describeError(error)); }
        }
        this.#approvals.delete(requestId);
        // The request expired; that does not prove that an already submitted answer failed.
        this.#emit(thread.id, { type: "interaction.cancelled", requestId, reason: "timeout" });
        for (const commandId of pending.submitted?.commandIds ?? []) this.#commandResult(thread.id, commandId, false, "未收到 Codex 的处理确认", "unconfirmed");
        this.#publishMetadataEvent(thread);
      }, timeoutMs);
      timer.unref();
      this.#approvals.set(requestId, { serverRequest: request, interaction, timer, threadId: thread.id,
        turnId: typeof params.turnId === "string" ? params.turnId : undefined,
        blocking: params.isBlocking !== false, submitted: undefined,
      });
      this.#publishMetadataEvent(thread);
      this.#emit(thread.id, { type: "interaction.requested", request: interaction.request });
    } catch (error) {
      if (decline === undefined) request.fail(describeError(error));
      else request.respond(decline);
      this.#options.log?.(`Codex 交互 ${request.method} 未受理：${describeError(error)}`);
      if (thread !== undefined) thread.notifications.outcome({ code: "codex.interaction.rejected", occurrenceId: String(request.id),
        scope: { requestId: String(request.id) }, severity: "warning",
        message: decline === undefined ? "当前版本不支持此交互" : "交互请求已失效或不可用" });
    }
  }

  #resolveApproval(command: Extract<RuntimeCommand, { type: "interaction.respond" }>, commandId?: string, threadId?: string): void {
    const approval = this.#approvals.get(command.requestId);
    try {
      if (approval === undefined) throw new Error("批准请求已结束或过期，请刷新会话");
      if (Date.now() >= approval.interaction.request.expiresAt) throw new Error("批准请求已过期，请等待会话更新");
      if (approval.threadId !== threadId || command.extensionId !== "codex") throw new Error("批准请求不属于当前会话");
      const result = approval.interaction.decode(command.response);
      const fingerprint = JSON.stringify(result);
      if (approval.submitted !== undefined && approval.submitted.fingerprint !== fingerprint) throw new Error("请求已提交，正在等待电脑确认");
      if (approval.submitted !== undefined) {
        if (commandId !== undefined) approval.submitted.commandIds.add(commandId);
        this.#commandResult(threadId, commandId, true, undefined, "pending");
        return;
      }
      approval.submitted = { fingerprint, commandIds: new Set(commandId === undefined ? [] : [commandId]) };
      this.#commandResult(threadId, commandId, true, undefined, "pending");
      try { approval.serverRequest.respond(result); }
      catch (error) { approval.submitted = undefined; throw error; }
      this.#publishInteractions(approval.threadId);
    } catch (error) {
      this.#commandResult(threadId, commandId, false, describeError(error));
    }
  }

  #finishApproval(requestId: string, confirmed = true): void {
    const approval = this.#approvals.get(requestId);
    if (approval === undefined) return;
    clearTimeout(approval.timer);
    this.#approvals.delete(requestId);
    this.#emit(approval.threadId, confirmed
      ? { type: "interaction.resolved", requestId, source: approval.submitted ? "remote" : "local" }
      : { type: "interaction.cancelled", requestId, reason: "cancelled" });
    for (const commandId of approval.submitted?.commandIds ?? []) this.#commandResult(approval.threadId, commandId,
      confirmed, confirmed ? undefined : "本轮已结束，回答结果未确认", confirmed ? undefined : "unconfirmed");
    const thread = this.#threads.get(approval.threadId);
    if (thread !== undefined) this.#publishMetadataEvent(thread);
  }

  #publishInteractions(threadId: string): void {
    this.#emit(threadId, { type: "interaction.snapshot", requests: [
      ...[...this.#approvals.values()].filter((a) => a.threadId === threadId)
        .map((a) => ({ ...a.interaction.request, submitted: a.submitted !== undefined })),
      ...(this.#threads.get(threadId)?.asyncInputs.snapshot() ?? []),
    ].slice(0, 64) });
  }

  #clearError(thread: ThreadState): void {
    if (thread.lastError === undefined) return;
    const turnId = thread.lastError.turnId;
    if (thread.lastError.willRetry) {
      thread.activity.retry = { phase: "idle", ...(turnId === undefined ? {} : { turnId }) };
      this.#emit(thread.id, thread.activity);
    }
    thread.lastError = undefined;
    this.#syncTurnNotification(thread);
  }

  #clearRetryError(thread: ThreadState, turnId: unknown): void {
    if (thread.lastError?.willRetry !== true) return;
    if (thread.lastError.turnId !== undefined && thread.lastError.turnId !== turnId) return;
    this.#clearError(thread);
  }

  #setCompaction(thread: ThreadState, phase: "idle" | "failed" | "unavailable", turnId?: string): void {
    if (phase !== "unavailable" && thread.compactionOwner?.itemId !== undefined) {
      this.#rememberCompactionSettlement(thread, `item:${thread.compactionOwner.itemId}`);
    }
    delete thread.compactionOwner;
    if (phase !== "unavailable") { thread.compactStartPending = false; clearTimeout(thread.compactStartTimer); }
    const next = phase === "unavailable" ? phase : { phase, ...(turnId === undefined ? {} : { turnId: turnId.slice(0, 256) }) };
    if (isDeepStrictEqual(thread.activity.compaction, next)) return;
    thread.activity.compaction = next;
    this.#emit(thread.id, thread.activity);
    this.#scheduleQueue(thread);
  }

  #settleCompactionTurn(thread: ThreadState, turnId: string | undefined, phase: "idle" | "failed"): void {
    if (turnId !== undefined) this.#rememberCompactionSettlement(thread, `turn:${turnId}`);
    const owner = thread.compactionOwner;
    if (owner === undefined || owner.turnId !== undefined && owner.turnId !== turnId) return;
    this.#setCompaction(thread, phase, owner.turnId ?? turnId);
  }

  #rememberCompactionSettlement(thread: ThreadState, id: string): void {
    thread.settledCompactions.add(id);
    // Delayed notifications need a bounded tombstone window, not a second history inventory.
    if (thread.settledCompactions.size > 512) thread.settledCompactions.delete(thread.settledCompactions.values().next().value!);
  }

  #settleCompactionProgress(thread: ThreadState, turnId: unknown): void {
    const owner = thread.compactionOwner;
    if (owner !== undefined && typeof turnId === "string" && owner.turnId === turnId) {
      this.#setCompaction(thread, "idle", turnId);
    }
  }

  /** A stored ContextCompaction's presence alone never means it is running. Only a live
   * start can establish that; native completedAtMs, a terminal/removed turn or subsequent
   * model item in a verified full snapshot repairs a lost completion. Idle is not evidence. */
  #reconcileCompaction(thread: ThreadState, turns: unknown[]): void {
    const nativeTurns = turns.map(object);
    for (const turn of nativeTurns) {
      if (["completed", "interrupted", "failed"].includes(String(turn.status)) && typeof turn.id === "string") {
        this.#rememberCompactionSettlement(thread, `turn:${turn.id}`);
      }
    }
    const owner = thread.compactionOwner;
    if (owner === undefined) return;
    const turn = nativeTurns.find(value => owner.turnId === undefined
      ? Array.isArray(value.items) && value.items.some(item => object(item).id === owner.itemId)
      : value.id === owner.turnId);
    if (turn === undefined) {
      this.#setCompaction(thread, "idle", owner.turnId);
      return;
    }
    if (["completed", "interrupted", "failed"].includes(String(turn.status))) {
      this.#setCompaction(thread, turn.status === "failed" ? "failed" : "idle", owner.turnId);
      return;
    }
    if (!["inProgress", "in_progress"].includes(String(turn.status)) || !Array.isArray(turn.items)) {
      this.#setCompaction(thread, "unavailable");
      return;
    }
    const items = turn.items.map(object);
    const index = items.findIndex(item => item.id === owner.itemId);
    const item = items[index];
    if (index < 0) this.#setCompaction(thread, "unavailable");
    else if (item?.status === "failed") this.#setCompaction(thread, "failed", owner.turnId);
    else if (item?.status === "completed"
      || typeof item?.completedAtMs === "number" && Number.isFinite(item.completedAtMs) && item.completedAtMs >= 0
      || index >= 0 && items.slice(index + 1).some(item =>
        ["agentMessage", "reasoning"].includes(String(item.type)))) this.#setCompaction(thread, "idle", owner.turnId);
  }

  #reportError(thread: ThreadState, error: unknown, willRetry = false, turnId?: string): void {
    if (!willRetry) this.#settleCompactionTurn(thread, turnId ?? thread.turnId, "failed");
    const message = codexErrorMessage(error);
    if (object(error).codexErrorInfo === "sandboxError") this.#sandboxProblem(thread, message);
    const diagnostic = { message, willRetry,
      ...(turnId === undefined ? {} : { turnId: turnId.slice(0, 256) }) };
    if (isDeepStrictEqual(thread.lastError, diagnostic)) return;
    thread.lastError = diagnostic;
    thread.activity.retry = { phase: willRetry ? "running" : "failed", ...(diagnostic.turnId === undefined ? {} : { turnId: diagnostic.turnId }) };
    this.#emit(thread.id, thread.activity);
    this.#syncTurnNotification(thread);
    this.#options.log?.(`app-server 报错：${message}`);
  }

  #syncTurnNotification(thread: ThreadState): void {
    const retry = thread.lastError === undefined ? { phase: "idle" as const }
      : { phase: thread.lastError.willRetry ? "running" as const : "failed" as const,
        ...(thread.lastError.turnId === undefined ? {} : { turnId: thread.lastError.turnId }) };
    // Called only on native error/progress/completion or verified history reconciliation.
    if (!isDeepStrictEqual(thread.activity.retry, retry)) {
      thread.activity.retry = retry;
      this.#emit(thread.id, thread.activity);
    }
    thread.notifications.batch(() => {
      for (const item of thread.notifications.snapshot().notifications) {
        if ((item.code === "codex.turn.retry" || item.code === "codex.turn.failed")
          && (thread.lastError === undefined || item.occurrenceId !== (thread.lastError.turnId ?? thread.turnId ?? "current")
            || item.code !== (thread.lastError.willRetry ? "codex.turn.retry" : "codex.turn.failed"))) {
          thread.notifications.resolve(item.code, item.occurrenceId);
        }
      }
      const error = thread.lastError;
      if (error !== undefined) thread.notifications.upsert({ code: error.willRetry ? "codex.turn.retry" : "codex.turn.failed",
        occurrenceId: error.turnId ?? thread.turnId ?? "current", scope: error.turnId === undefined ? {} : { turnId: error.turnId },
        severity: error.willRetry ? "warning" : "error", lifecycle: error.willRetry ? "condition" : "outcome", message: error.message });
    });
  }

  #sandboxProblem(thread: ThreadState, message: string): void {
    ++thread.sandboxGeneration;
    thread.permissions = { ...(thread.permissions ?? { sandbox: "unknown", approvalPolicy: "unknown" }), problem: message };
    thread.notifications.upsert({ code: "codex.sandbox", occurrenceId: "sandbox", scope: {}, severity: "error", lifecycle: "condition", message });
    this.#publishMetadataEvent(thread);
  }

  async #checkSandboxReadiness(thread: ThreadState): Promise<void> {
    // Checking readiness is read-only. Installation and Windows/UAC setup stay on the computer.
    if (process.platform !== "win32" || this.#server.codexCommand === undefined
      || thread.permissions === undefined || ["dangerFullAccess", "externalSandbox"].includes(thread.permissions.sandbox)) return;
    const generation = ++thread.sandboxGeneration;
    try {
      const result = object(await this.#server.request("windowsSandbox/readiness", {}));
      if (this.#threads.get(thread.id) !== thread || generation !== thread.sandboxGeneration) return;
      if (result.status === "notConfigured" || result.status === "updateRequired") {
        this.#sandboxProblem(thread, `Windows sandbox ${result.status === "notConfigured" ? "尚未配置" : "需要更新"}，请在电脑端完成沙箱设置。`);
      } else if (result.status === "ready") {
        thread.notifications.resolve("codex.sandbox");
        if (thread.permissions) delete thread.permissions.problem;
        this.#publishMetadataEvent(thread);
      }
    } catch (error) {
      this.#options.log?.(`无法检查 Windows 沙箱状态：${describeError(error)}`);
    }
  }

  // ── 条目图与广播 ────────────────────────────────────────────────────────────

  #noteItem(thread: ThreadState, item: Record<string, unknown>): void {
    if (typeof item.id === "string" && !thread.itemOrder.includes(item.id)) thread.itemOrder.push(item.id);
  }

  #completeItem(thread: ThreadState, item: Record<string, unknown>, turnId?: string): void {
    if (typeof item.id !== "string") return;
    const itemId = item.id;
    if (item.type === "imageGeneration") {
      const key = JSON.stringify([this.runtimeIdFor(thread.id), itemId]);
      this.#generatedImages.delete(key);
      const path = item.savedPath;
      if (item.status === "completed" && typeof path === "string" && path.length <= 4096 && isAbsolute(path)) {
        this.#generatedImages.set(key, path);
        if (this.#generatedImages.size > 4096) this.#generatedImages.delete(this.#generatedImages.keys().next().value!);
      }
    }
    item = this.#projectToolItem(thread, item, "finished", turnId);
    this.#noteItem(thread, item);
    if (thread.itemOrder.indexOf(itemId) < thread.committedItemCount) {
      this.#appendEntry(thread, item, turnId);
      return;
    }
    thread.completedItems.set(itemId, { item, turnId });
    // Tools can finish out of order. Keep the source item order, or replay will change parents.
    while (thread.committedItemCount < thread.itemOrder.length) {
      const id = thread.itemOrder[thread.committedItemCount]!;
      const completed = thread.completedItems.get(id);
      if (completed === undefined) break;
      this.#appendEntry(thread, completed.item, completed.turnId);
      thread.completedItems.delete(id);
      thread.committedItemCount++;
    }
  }

  /**
   * The turn-end anchor is the turn's last agent message in native item order. Completions can
   * still wait in completedItems behind an earlier item, so committed entries alone may end on a
   * mid-turn reasoning or tool row. A turn without any agent message falls back to its last
   * assistant-role row.
   */
  #reviewAnchor(thread: ThreadState, turnId: string | undefined): string | undefined {
    if (turnId === undefined) return undefined;
    let fallback: string | undefined;
    for (let index = thread.itemOrder.length - 1; index >= 0; index--) {
      const id = thread.itemOrder[index]!;
      const waiting = thread.completedItems.get(id);
      if ((waiting?.turnId ?? thread.entryTurns.get(id)) !== turnId) continue;
      if (waiting !== undefined) {
        if (this.#hiddenItem(waiting.item)) continue;
        if (waiting.item.type === "agentMessage") return id;
        fallback ??= (toolCallMessage(waiting.item) ?? itemToMessage(waiting.item))?.role === "assistant" ? id : undefined;
        continue;
      }
      const entry = thread.entries.find(candidate => candidate.entryId === id);
      const message = entry === undefined ? undefined : entryMessage(entry);
      if (message?.role !== "assistant") continue;
      if (message.content.some(part => part.type === "text")) return id;
      fallback ??= id;
    }
    return fallback;
  }

  #backgroundTurn(thread: ThreadState): ManagedCodexTurn | undefined {
    return this.#profile.role === "bot_foreman" && thread.managedTurn?.silentUserBubble ? thread.managedTurn : undefined;
  }

  #hiddenItem(item: Record<string, unknown>): boolean {
    const { toolCalls, thinkingBlocks } = this.#profile.features;
    if (item.type === "reasoning") return !thinkingBlocks;
    return !toolCalls && (isToolItem(item) || item.type === "enteredReviewMode" || item.type === "exitedReviewMode");
  }

  #itemToMessage(thread: ThreadState, item: Record<string, unknown>): ChatMessage | undefined {
    if (this.#hiddenItem(item)) return undefined;
    let raw = itemToMessage(item);
    if (!raw) return undefined;
    if (raw.role === "user") {
      const clientId = itemClientId(item, raw);
      const tracked = clientId ? thread.managedUserDisplay?.get(clientId) : undefined;
      if (tracked?.silentUserBubble) return undefined;
      if (tracked?.displayText) {
        const nonText = raw.content.filter((part) => part.type !== "text");
        raw = { ...raw, content: [{ type: "text", text: tracked.displayText }, ...nonText] };
      }
    }
    const normalize = thread.managedCallbacks?.normalizeMessage;
    const message = normalize ? normalize(raw) : raw;
    return message ? filterMessageForSessionProfile(message, this.#profile) ?? undefined : undefined;
  }

  #appendEntry(thread: ThreadState, item: Record<string, unknown>, turnId?: string): void {
    const entryId = item.id;
    if (typeof entryId !== "string") return;
    if (this.#hiddenItem(item)) return;
    const regularMessage = this.#itemToMessage(thread, item);
    const tool = toolCallInfo(item);
    const messages = tool === undefined
      ? (regularMessage === undefined ? [] : [{ entryId, message: withDeclaredClientId(item, regularMessage) }])
      : [
        { entryId, message: toolCallMessage(item) },
        { entryId: `${entryId}:result`, message: toolResultMessage(item) },
      ];
    for (const part of messages) {
      if (part.message === undefined) continue;
      const entries = thread.entries;
      const existing = entries.findIndex((entry) => entry.entryId === part.entryId);
      const entry: RemoteSessionEntry = {
        entryId: part.entryId,
        parentId: existing > 0
          ? entries[existing - 1]?.entryId ?? null
          : existing === 0
            ? null
            : entries.at(-1)?.entryId ?? null,
        type: "message",
        // Codex ThreadItem has no canonical per-item time. Use one deterministic sentinel in
        // both Entry and embedded message; live display events retain their actual receive time.
        timestamp: "1970-01-01T00:00:00.000Z",
        data: { message: { ...part.message, timestamp: 0 } },
      };
      if (existing >= 0) {
        if (!isDeepStrictEqual(entries[existing], entry)) {
          thread.nativeSourceDirty = true;
          thread.sourceReady = false;
          // Notifications are hints. Re-read native history rather than permanently vetoing
          // the authoritative result or assigning guessed parents to a replacement item.
          if (thread.reconcilePromise === undefined) {
            void this.#checkNativeSource(thread).catch(() => undefined);
          } else {
            // A buffered completion may be newer than the read it overlaps. Invalidate that
            // read and serialize another authoritative reconciliation instead of publishing
            // ready with a guessed update or a permanent cache-conflict error.
            this.#reconcileNativeHistory(thread, "completion_conflict");
          }
          return;
        }
      } else {
        entries.push(entry);
        thread.sourceCommittedEntries.push(entry);
      }
      thread.preparer.invalidate();
      // 知道这个条目属于哪一轮，历史树上的「从这里继续」才能换算成 revert 的轮次边界。
      if (typeof turnId === "string" && turnId.length > 0) {
        thread.entryTurns.set(part.entryId, turnId);
        if (!thread.turnOrder.includes(turnId)) thread.turnOrder.push(turnId);
      }
    }
  }

  #touchSource(thread: ThreadState, notification?: string): void {
    if (thread.sourceBatchDepth > 0) {
      thread.sourceDirty = true;
      return;
    }
    // Invalidate at the mutation, not at publication: a later delta in the same
    // coalescing window must not mask a commit that already changed history.
    if (notification !== "item/agentMessage/delta") ++thread.botHistoryRevision;
    const windowMs = Math.max(0, this.#options.sourceCoalesceMs ?? 0);
    // Unknown/new epochs must be published before any ready patch of that epoch.
    if (windowMs === 0 || !thread.sourceReady) {
      this.#cancelSourcePublish(thread);
      this.#flushSourcePatch(thread);
      return;
    }
    if (this.#sourcePublishTimers.has(thread)) return;
    const timer = setTimeout(() => {
      this.#sourcePublishTimers.delete(thread);
      if (this.#threads.get(thread.id) === thread) this.#flushSourcePatch(thread);
    }, windowMs);
    timer.unref();
    this.#sourcePublishTimers.set(thread, timer);
  }

  #cancelSourcePublish(thread: ThreadState): boolean {
    const timer = this.#sourcePublishTimers.get(thread);
    if (timer === undefined) return false;
    clearTimeout(timer);
    this.#sourcePublishTimers.delete(thread);
    return true;
  }

  // ADR-0035 §15：只在真正发布时推进 seq，读取同步版本前须刷掉合并窗口。
  #flushSourcePatch(thread: ThreadState): void {
    thread.sourceSeq = Math.min(Number.MAX_SAFE_INTEGER, thread.sourceSeq + 1);
    this.#publishSourcePatch(thread);
  }

  #pruneCanonicalLive(thread: ThreadState): void {
    const entries = new Set(thread.entries.map(entry => entry.entryId));
    for (const [id, live] of thread.liveMessages) {
      if (entries.has(id) || (live.persistedEntryId !== undefined && entries.has(live.persistedEntryId))) {
        thread.liveMessages.delete(id);
      }
    }
    for (const id of thread.liveTools.keys()) if (entries.has(`${id}:result`)) thread.liveTools.delete(id);
  }

  /** Publish a complete versioned live projection. Missing or late patches are recoverable via sync. */
  #publishSourcePatch(thread: ThreadState): void {
    const source = this.#sourceCheckpoint(thread);
    const committed = this.#wireTruncator.entries(thread.sourceCommittedEntries);
    thread.sourceCommittedEntries = [];
    const patch: Extract<RuntimeEvent, { type: "session.patch" }> = {
      type: "session.patch",
      sessionId: this.#publicSessionId(thread.id),
      source: source.version,
      baseSeq: Math.max(0, source.version.seq - 1),
      seq: source.version.seq,
      checkpointId: source.checkpoint.checkpointId,
      head: { leafId: source.version.ready ? thread.entries.at(-1)?.entryId ?? null : null },
      headCompleteness: source.checkpoint.headCompleteness,
      live: source.live,
    };
    // The source keeps originals; patch and recovery use the same deterministic wire entries.
    if (source.version.ready && committed.length > 0 && committed.length <= 256) {
      const projected = new Map(thread.entries.map(entry => [entry.entryId, entry]));
      for (const entry of committed) projected.set(entry.entryId, entry);
      const display = displayBatchFor(committed, projected, patch.head.leafId);
      const withEntries = { ...patch, entries: committed, ...(display === undefined ? {} : { display }) };
      if (Buffer.byteLength(JSON.stringify(withEntries), "utf8") + SESSION_SYNC_WRAPPER_BYTES <= SESSION_SYNC_PAGE_BYTES) {
        patch.entries = committed;
        if (display !== undefined) patch.display = display;
      }
    }
    this.#emit(thread.id, patch);
  }

  readonly #wireTruncator = new WireTruncator();

  #setLiveMessage(thread: ThreadState, value: SessionLiveMessage): void {
    thread.liveMessages.set(value.message.messageId, value);
    this.#touchSource(thread);
  }

  #setLiveTool(thread: ThreadState, value: SessionLiveTool): void {
    thread.liveTools.set(value.toolCallId, value);
    this.#touchSource(thread);
  }

  #liveCheckpoint(thread: ThreadState, replay = false): SessionLiveState {
    const turn = thread.turnId === undefined || thread.turnStartedAt === undefined
      ? thread.lastTurn ?? null
      : { turnId: thread.turnId, startedAt: thread.turnStartedAt };
    let inventory = this.#toolInventories.get(thread.id);
    if (!inventory) { inventory = new ToolInventorySource(event => this.#emit(thread.id, event)); this.#toolInventories.set(thread.id, inventory); }
    const toolInventory = inventory.prepare(this.runtimeIdFor(thread.id), { epoch: thread.sourceEpoch, seq: thread.sourceSeq },
      [...thread.liveTools.values()].flatMap(tool => tool.summary ? [tool.summary] : []), replay);
    return projectWireLive({
      complete: thread.sourceReady && (!thread.turnInProgress || turn !== null),
      turn,
      messages: [...thread.liveMessages.values()].filter(item => !item.message.content.every(part => part.type === "tool_call"))
        .map(item => ({ ...item, order: Math.max(0, thread.itemOrder.indexOf(item.message.messageId)) })),
      tools: [], ...(toolInventory === undefined ? {} : { toolInventory }),
    });
  }

  #sourceCheckpoint(thread: ThreadState, replay = false): { version: SessionSourceEpoch; live: SessionLiveState; checkpoint: SessionCheckpoint } {
    const checkpointId = `${thread.sourceEpoch}:${thread.sourceSeq}`;
    const live = this.#liveCheckpoint(thread, replay);
    return {
      version: { epoch: thread.sourceEpoch, seq: thread.sourceSeq, ready: thread.sourceReady },
      live,
      checkpoint: {
        checkpointId,
        head: { leafId: thread.sourceReady ? thread.entries.at(-1)?.entryId ?? null : null },
        headCompleteness: thread.sourceReady ? "complete" : "unknown",
        inventoryComplete: live.complete,
      },
    };
  }

  /** 快照。手机发来的 session.sync 带 syncId 时**必须原样回显**（快照按 syncId 关联）。 */
  #publishSnapshot(thread: ThreadState, request: Extract<RuntimeCommand, { type: "session.sync" }>): void {
    if (thread.historyError !== undefined) throw new Error(thread.historyError);
    if (this.#cancelSourcePublish(thread)) this.#flushSourcePatch(thread);
    const source = this.#sourceCheckpoint(thread, true);
    this.#emit(thread.id, thread.preparer.select({
      entries: thread.entries,
      sessionId: this.#publicSessionId(thread.id),
      leafId: thread.entries.at(-1)?.entryId ?? null,
      request,
      source,
      // 条目可能原地替换（长度不变），sourceSeq 是后端自己维护的改写信号。
      revision: thread.sourceSeq,
    }));
  }

  /** 状态（idle/running/waiting）变了就广播一份 metadata，手机角标跟着走。 */
  #publishMetadataEvent(thread: ThreadState): void {
    this.#refreshTurnConfiguration(thread);
    this.#emit(thread.id, { type: "runtime.status", status: this.#statusOf(thread) });
    // app-server 的 thread 快照不带 model/contextUsage，而这些只有本后端知道；APP 的
    // 模型名/上下文占用条正是从 `runtime.metadata` 读的（Pi 由 RuntimeBridge 发，codex
    // 必须自己发，否则那两处永远是空的）。
    this.#emit(thread.id, { type: "runtime.metadata", metadata: this.threadMetadata(thread) });
    // Only actual menu changes publish here. New threads have a fresh baseline;
    // a reconnect explicitly forces replay through announce().
    this.#publishCapabilities(thread);
    this.onMetadataChange?.();
    thread.notifications.announce();
  }

  /**
   * 把某个 thread 的 announcements（capabilities + metadata）重播给手机。
   *
   * Pi 的 RuntimeBridge 在 transport `connected`/`resync` 时会重发 capabilities，
   * 所以手机重连后菜单还在；codex 是 Host 内部后端、没有那条 transport 钩子，只能在
   * 「设备握手完成」时由 Host 调这里补一次——否则重连后 `runtime.online` 把
   * capabilities 清掉，slash 菜单就再也不出来了。
   */
  announce(threadId: string): void {
    const thread = this.#threads.get(threadId);
    if (thread === undefined) return;
    this.#publishCapabilities(thread, true);
    this.#emit(thread.id, { type: "runtime.metadata", metadata: this.threadMetadata(thread) });
    this.#publishInteractions(thread.id);
    this.#publishDelivery(thread);
    this.#emit(thread.id, { type: "execution.tasks", tasks: thread.tasks.snapshot() });
    this.#emit(thread.id, thread.activity);
    thread.notifications.announce();
    void this.#checkNativeSource(thread).catch(() => undefined);
  }

  /** 当前活跃 thread 的 id 列表（Host 握手后逐个 announce 用）。 */
  activeThreadIds(): string[] {
    return [...this.#threads.keys()];
  }

  isThreadActive(threadId: string): boolean {
    const thread = this.#threads.get(threadId);
    return thread !== undefined && !thread.closing;
  }

  #publishDelivery(thread: ThreadState): void {
    const items = [...thread.queueResults.values()].map(({ queueId, text, delivery, state, error }) => ({ queueId, text: text.slice(0, 4096), delivery, state, ...(error ? { error: error.slice(0, 4000) } : {}) }));
    this.#emit(thread.id, { type: "delivery.snapshot", complete: items.length <= 256, items: items.slice(-256) });
  }

  syncNotifications(runtimeId: string): void {
    for (const thread of this.#threads.values()) if (this.runtimeIdFor(thread.id) === runtimeId) {
      this.#refreshTurnConfiguration(thread);
      thread.notifications.announce();
      if (Date.now() - thread.lastNativeCheckAt >= 15_000) void this.#pollNativeSource(thread).catch(() => undefined);
      if (thread.notifications.snapshot().notifications.some(item => item.code === "codex.sandbox")) void this.#checkSandboxReadiness(thread);
    }
  }

  #emit(threadId: string | undefined, event: RuntimeEvent): void {
    if (!shouldForwardSessionEvent(event, this.#profile)) return;
    if (event.type === "notification.source" && (threadId === undefined
      || this.#threads.get(threadId)?.notifications.epoch !== event.producerEpoch)) return;
    this.#eventSink?.(event.type === "execution.activity" ? structuredClone(event) : event, threadId);
  }

  /**
   * ADR-0115 Phase 2: Opens a headless Codex thread hosted directly on `CodexRuntime`'s standard
   * `ThreadState` machine under `this.#profile`, returning a unified `ManagedSessionHandle`.
   */
  async openManagedSession(options: CodexManagedSessionOptions): Promise<ManagedSessionHandle> {
    if (!this.#started) throw new Error("Codex runtime 未就绪");
    await this.#loadModelList().catch(() => undefined);

    let threadResult: Record<string, unknown> | undefined;
    if (options.sessionId) {
      try {
        const resumeParams: Record<string, unknown> = {
          threadId: options.sessionId,
          ...(options.initialApprovalPolicy ? { approvalPolicy: options.initialApprovalPolicy } : {}),
          ...(options.initialSandbox ? { sandbox: options.initialSandbox } : {}),
        };
        const resumed = object(await this.#server.request("thread/resume", resumeParams));
        const resumedThread = object(resumed.thread);
        if (typeof resumedThread.id === "string" && resumedThread.id.length > 0) {
          threadResult = resumed;
        }
      } catch {
        // Fall back cleanly to thread/start if persisted session cannot be resumed.
      }
    }

    if (!threadResult) {
      let workspaceTrust: { projects?: Record<string, { trust_level: "trusted" }> } = {};
      try {
        workspaceTrust = codexWorkspaceTrustConfig(options.cwd);
      } catch {
        // Root/homedir cannot be scoped as a single trusted project entry.
      }
      const startParams: Record<string, unknown> = {
        cwd: options.cwd,
        ...(options.developerInstructions ? { developerInstructions: options.developerInstructions } : {}),
        ...(options.initialModel ? { model: options.initialModel } : {}),
        ...(options.initialSandbox ? { sandbox: options.initialSandbox } : {}),
        ...(options.initialApprovalPolicy ? { approvalPolicy: options.initialApprovalPolicy } : {}),
        config: {
          ...workspaceTrust,
          ...(options.initialThinking ? { model_reasoning_effort: options.initialThinking } : {}),
        },
      };
      threadResult = object(await this.#server.request("thread/start", startParams));
    }

    const threadJson = object(threadResult.thread);
    const id = typeof threadJson.id === "string" ? threadJson.id : "";
    const cwd = typeof threadJson.cwd === "string" && threadJson.cwd ? threadJson.cwd : options.cwd;
    if (!id) throw new Error("codex app-server 未返回有效 thread.id");

    const thread = this.#newThreadState(id, cwd, {
      name: codexObservedThreadName(threadJson),
      model: typeof threadResult.model === "string" ? threadResult.model : options.initialModel ?? undefined,
      effort: options.initialThinking ?? undefined,
      spawnMode: "headless",
    });
    thread.managedCallbacks = {
      normalizeMessage: options.normalizeMessage,
      onPreferencesChanged: options.onPreferencesChanged,
      onDisconnect: options.onDisconnect,
    };
    this.#applyNativeSettings(thread, threadResult);
    thread.permissions = codexPermissions(threadResult) ?? thread.permissions;
    if (codexPermissions(threadResult)) this.#rememberSettings(id, object(threadResult));
    this.#threads.set(id, thread);

    await this.#queueReconcile(thread, generation => this.#hydrateNativeHistory(thread, threadJson, generation));
    await this.#waitForReconcile(thread);
    if (options.initialNotices) {
      for (const notice of options.initialNotices) {
        if (!thread.entries.some((e) => (e.data.message as ChatMessage | undefined)?.messageId === notice.messageId)) {
          thread.entries.push({
            entryId: `bot-entry:${notice.messageId}`,
            parentId: thread.entries.at(-1)?.entryId ?? null,
            type: "message",
            timestamp: new Date(notice.timestamp).toISOString(),
            data: { message: notice },
          });
        }
      }
    }
    thread.sourceReady = thread.historyError === undefined;
    thread.lastNativeCheckAt = Date.now();
    this.#touchSource(thread);
    this.#publishMetadataEvent(thread);
    this.#publishCapabilities(thread, true);
    this.#publishInteractions(id);
    this.#publishDelivery(thread);
    this.#emit(id, { type: "execution.tasks", tasks: thread.tasks.snapshot() });
    this.#emit(id, thread.activity);
    thread.notifications.announce();

    const publicRuntimeId = this.runtimeIdFor(id);
    const isAlive = () => this.#started && this.#threads.get(id) === thread && !thread.closing;

    return {
      kind: this.kind,
      nativeSessionId: id,
      publicRuntimeId,
      isRunning: () => isAlive() && (thread.turnInProgress || thread.turnStartPending || thread.managedScopeSettling === true),
      hasPendingInteractions: () => isAlive() && (
        thread.waitingForApproval ||
        [...this.#approvals.values()].some((a) => a.threadId === id && a.blocking)
      ),
      metadata: () => this.threadMetadata(thread),
      entries: () => thread.entries,
      readSessionEntry: (entryId: string) => this.readSessionEntry(publicRuntimeId, this.#publicSessionId(id), entryId),
      dispatchCommand: (commandId: string, command: RuntimeCommand) => {
        if (!isAlive()) return "offline";
        return this.dispatchCommand(publicRuntimeId, commandId, command);
      },
      submitPrompt: (request: ManagedSessionPromptRequest): Promise<ManagedSessionTurnOutcome> => {
        if (!isAlive()) {
          return Promise.resolve({ ok: false, outcome: "error", text: "", errorMessage: "Codex 会话已离线" });
        }
        return this.#submitManagedPrompt(thread, request);
      },
      appendNotice: (message: ChatMessage) => {
        if (!isAlive()) return;
        if (thread.entries.some((e) => (e.data.message as ChatMessage | undefined)?.messageId === message.messageId)) return;
        thread.entries.push({
          entryId: `bot-entry:${message.messageId}`,
          parentId: thread.entries.at(-1)?.entryId ?? null,
          type: "message",
          timestamp: new Date(message.timestamp).toISOString(),
          data: { message },
        });
        this.#touchSource(thread);
        this.#publishMetadataEvent(thread);
      },
      announce: () => {
        if (isAlive()) this.announce(id);
      },
      syncNotifications: () => {
        if (isAlive()) this.syncNotifications(publicRuntimeId);
      },
      stop: async () => {
        if (!isAlive() || !thread.turnInProgress || !thread.turnId) return;
        await this.#server.request("turn/interrupt", { threadId: id, turnId: thread.turnId }, 5_000).catch(() => undefined);
      },
      close: async () => {
        if (this.#threads.get(id) !== thread) return;
        if (thread.managedTurn) {
          const mt = thread.managedTurn;
          delete thread.managedTurn;
          this.#finishManagedTurn(thread, mt, { ok: false, outcome: "aborted", text: mt.assistantTexts.join("\n\n") }, false);
        }
        for (const item of thread.queue.splice(0)) {
          const receipt = thread.managedReceipts?.get(item.messageId);
          if (receipt) receipt.status = "cancelled";
          item.managedTurn?.settle({ ok: false, outcome: "aborted", text: "" });
        }
        this.#deactivateThread(id, "managed_session_closed", false, true);
      },
    };
  }

  #finishManagedTurn(
    thread: ThreadState,
    managedTurn: ManagedCodexTurn,
    outcome: ManagedSessionTurnOutcome,
    drainAfter: boolean,
  ): void {
    const receipt = thread.managedReceipts?.get(managedTurn.messageId);
    if (receipt) {
      receipt.status = outcome.outcome === "completed" ? "success" : outcome.outcome === "aborted" ? "cancelled" : "failure";
    }
    const finalize = () => {
      thread.managedScopeSettling = false;
      managedTurn.settle(managedTurn.silentUserBubble && !outcome.ok ? { ...outcome, text: "" } : outcome);
      if (drainAfter && this.#threads.get(thread.id) === thread && !thread.closing) {
        this.#scheduleQueue(thread);
      }
    };
    const scopeDone = managedTurn.scopeDone;
    if (scopeDone) {
      thread.managedScopeSettling = true;
      managedTurn.releaseScope?.();
      void scopeDone.then(finalize, finalize);
    } else {
      managedTurn.releaseScope?.();
      finalize();
    }
  }

  #executeManagedTurn(thread: ThreadState, managedTurn: ManagedCodexTurn, queued?: QueuedTurn): void {
    this.#clearPromptSuggestion(thread, true);
    thread.managedTurn = managedTurn;
    thread.turnStartPending = true;
    if (!queued) this.#commandResult(thread.id, managedTurn.commandId, true, undefined, "pending");

    const run = async () => {
      let promptText = managedTurn.promptText;
      let images = managedTurn.images;
      let runInScope: ManagedSessionPreparedPrompt["runInScope"];

      if (managedTurn.prepare) {
        const prepared = await managedTurn.prepare();
        if (!this.#started || this.#threads.get(thread.id) !== thread || thread.closing || thread.managedTurn !== managedTurn) {
          thread.turnStartPending = false;
          managedTurn.settle({ ok: false, outcome: "error", text: "", errorMessage: "Codex 会话已离线" });
          return;
        }
        if (prepared.ok === false) {
          const detail = prepared.errorMessage || "Bot 当前已停用";
          if (thread.managedTurn === managedTurn) delete thread.managedTurn;
          thread.turnStartPending = false;
          const receipt = thread.managedReceipts?.get(managedTurn.messageId);
          if (receipt) receipt.status = "failure";
          if (queued) {
            if (!queued.silentUserBubble) {
              this.#queueEvent(thread, {
                type: "message.queued",
                queueId: queued.messageId,
                text: queued.text,
                delivery: queued.delivery,
                state: "rejected",
                error: detail,
              });
            }
          } else {
            this.#commandResult(thread.id, managedTurn.commandId, false, detail, "failure");
          }
          managedTurn.settle({ ok: false, outcome: "error", text: "", errorMessage: detail });
          this.#scheduleQueue(thread);
          return;
        }
        promptText = prepared.promptText;
        if (prepared.images && prepared.images.length > 0) images = prepared.images;
        runInScope = prepared.runInScope;
      }

      const input: unknown[] = [{ type: "text", text: promptText }];
      for (const img of images ?? []) {
        input.push({ type: "image", url: `data:${img.mimeType};base64,${img.data}` });
      }

      let releaseScope!: () => void;
      const turnCompleted = new Promise<void>((resolve) => {
        releaseScope = resolve;
      });
      managedTurn.releaseScope = releaseScope;

      const startTurn = async () => {
        await this.#startTurnWithInput(thread, input, managedTurn.messageId);
        if (this.#threads.get(thread.id) !== thread) return;
        if (queued) {
          if (!queued.silentUserBubble) {
            this.#queueEvent(thread, {
              type: "message.queued",
              queueId: queued.messageId,
              text: queued.text,
              delivery: queued.delivery,
              state: "delivered",
            });
          }
        } else {
          this.#commandResult(thread.id, managedTurn.commandId, true, undefined, "success");
        }
        await turnCompleted;
      };

      if (runInScope) {
        const scopeDone = runInScope(startTurn, () => managedTurn.onTurnStart?.());
        managedTurn.scopeDone = scopeDone;
        await scopeDone;
      } else {
        managedTurn.onTurnStart?.();
        await startTurn();
      }
    };

    void run().catch((error) => {
      thread.turnStartPending = false;
      if (this.#threads.get(thread.id) !== thread) {
        managedTurn.settle({ ok: false, outcome: "error", text: "", errorMessage: describeError(error) });
        return;
      }
      if (thread.managedTurn === managedTurn) delete thread.managedTurn;
      const detail = describeError(error);
      const unknown = error instanceof CodexRequestError && error.outcome === "unconfirmed";
      const receipt = thread.managedReceipts?.get(managedTurn.messageId);
      if (receipt) receipt.status = unknown ? "unconfirmed" : "failure";
      if (queued) {
        if (thread.queueResults.get(queued.messageId)?.state !== "delivered" && !queued.silentUserBubble) {
          this.#queueEvent(thread, {
            type: "message.queued",
            queueId: queued.messageId,
            text: queued.text,
            delivery: queued.delivery,
            state: unknown ? "unconfirmed" : "rejected",
            error: detail,
          });
        }
        if (!managedTurn.silentUserBubble) {
          this.#failTurnStart(thread, queued.messageId, managedTurn.displayText || queued.text, error);
        } else {
          this.#publishMetadataEvent(thread);
          this.#scheduleQueue(thread);
        }
      } else if (!thread.observedPhoneMessages.has(managedTurn.messageId)) {
        if (!managedTurn.silentUserBubble) {
          this.#failTurnStart(thread, managedTurn.messageId, managedTurn.displayText || managedTurn.promptText, error);
        } else {
          this.#publishMetadataEvent(thread);
          this.#scheduleQueue(thread);
        }
        this.#commandResult(thread.id, managedTurn.commandId, false, detail, unknown ? "unconfirmed" : "failure");
      }
      managedTurn.settle({ ok: false, outcome: "error", text: "", errorMessage: detail });
    });
  }

  async #submitManagedPrompt(thread: ThreadState, request: ManagedSessionPromptRequest): Promise<ManagedSessionTurnOutcome> {
    if (thread.reconcilePromise !== undefined) {
      await this.#waitForReconcile(thread).catch(() => undefined);
    }
    if (!this.#started || this.#threads.get(thread.id) !== thread || thread.closing) {
      return { ok: false, outcome: "error", text: "", errorMessage: "Codex 会话已离线" };
    }
    const messageId = request.messageId ?? `bot-codex:${randomUUID()}`;
    const commandId = request.commandId;
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([request.displayText, request.promptText, request.attachments ?? [], request.delivery ?? null]))
      .digest("base64url");
    const receipts = (thread.managedReceipts ??= new Map());
    const previous = receipts.get(messageId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        this.#commandResult(thread.id, commandId, false, "message_id_conflict", "message_id_conflict");
        return { ok: false, outcome: "error", text: "", errorMessage: "message_id_conflict" };
      }
      const delivery = thread.queueResults.get(messageId);
      if (delivery?.state === "accepted" || thread.queue.some((item) => item.messageId === messageId)) {
        if (delivery) this.#emit(thread.id, delivery);
        this.#commandResult(thread.id, commandId, true, undefined, "success");
        return { ok: true, outcome: "completed", text: "" };
      }
      const status = previous.status === "success" ? "already_delivered" : previous.status;
      this.#commandResult(
        thread.id,
        commandId,
        ["pending", "success", "cancelled", "already_delivered"].includes(status),
        undefined,
        status,
      );
      return {
        ok: previous.status === "success",
        outcome: previous.status === "cancelled" ? "aborted" : previous.status === "success" ? "completed" : "error",
        text: "",
      };
    }

    const decision = messageInputDecision(this.#inputState(thread), request.delivery);
    if (decision.action === "reject") {
      this.#commandResult(thread.id, commandId, false, decision.error, "failure");
      return { ok: false, outcome: "error", text: "", errorMessage: decision.error };
    }

    if (receipts.size >= 2_048) {
      const oldest = receipts.keys().next().value;
      if (oldest !== undefined) receipts.delete(oldest);
    }
    receipts.set(messageId, { fingerprint, status: "pending" });

    const displayMap = (thread.managedUserDisplay ??= new Map());
    if (displayMap.size >= 512) {
      const oldest = displayMap.keys().next().value;
      if (oldest !== undefined) displayMap.delete(oldest);
    }
    const silentUserBubble = request.silentUserBubble === true;
    displayMap.set(messageId, { displayText: request.displayText, silentUserBubble });

    return new Promise<ManagedSessionTurnOutcome>((resolve) => {
      let settled = false;
      const settle = (outcome: ManagedSessionTurnOutcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
      const managedTurn: ManagedCodexTurn = {
        messageId,
        commandId,
        displayText: request.displayText,
        promptText: request.promptText,
        images: request.images,
        silentUserBubble,
        settle,
        assistantTexts: [],
        onTurnStart: request.onTurnStart,
        prepare: request.prepare,
      };

      if (decision.action === "queue") {
        const queued: QueuedTurn = {
          messageId,
          text: request.queueText ?? (request.displayText || request.promptText),
          ...(request.attachments && request.attachments.length > 0 ? { attachments: request.attachments } : {}),
          delivery: decision.delivery,
          silentUserBubble,
          managedTurn,
        };
        if (decision.delivery === "steer") {
          thread.queue.unshift(queued);
          if (thread.turnId !== undefined && thread.turnInProgress && !thread.stopping) this.#interruptQueuedSteer(thread, queued);
          else if (thread.turnStartPending && thread.turnId === undefined) queued.interruptOnNextTurn = true;
        } else {
          thread.queue.push(queued);
        }
        if (!silentUserBubble) {
          this.#queueEvent(thread, {
            type: "message.queued",
            queueId: messageId,
            text: queued.text,
            delivery: decision.delivery,
            state: "accepted",
          });
        }
        this.#commandResult(thread.id, commandId, true, undefined, "success");
        this.#scheduleQueue(thread);
        return;
      }

      this.#executeManagedTurn(thread, managedTurn);
    });
  }
}

// ── item → ChatMessage 映射 ───────────────────────────────────────────────────

/**
 * 从 app-server 的 `turn/started` / `turn/completed` 通知里解出 turn 对象。
 * 形状是 `{ threadId, turn: { id, startedAt, durationMs, ... } }`——turn 是**嵌套**的，
 * 顶层没有 turnId（早期按顶层读导致整条生命周期静默失效）。
 */
function turnRecord(value: unknown): { id: string; startedAt: number | undefined; durationMs: number | undefined } | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const turn = value as Record<string, unknown>;
  if (typeof turn.id !== "string") return undefined;
  return {
    id: turn.id,
    startedAt: typeof turn.startedAt === "number" ? turn.startedAt : undefined,
    durationMs: typeof turn.durationMs === "number" ? turn.durationMs : undefined,
  };
}

type CodexToolInfo = {
  toolCallId: string;
  toolName: string;
  isError: boolean;
  summary: ToolSummary;
};

function toolCallInfo(item: Record<string, unknown>): CodexToolInfo | undefined {
  const id = item.id;
  if (!isToolItem(item) || typeof id !== "string") return undefined;
  const summary = item.orbisToolSummary as ToolSummary | undefined;
  if (!summary) throw new Error("tool_summary_required");
  return {
    toolCallId: id,
    toolName: summary.toolName,
    isError: summary.isError === true,
    summary,
  };
}

function toolCallMessage(item: Record<string, unknown>): ChatMessage | undefined {
  const tool = toolCallInfo(item);
  if (tool === undefined) return undefined;
  return {
    messageId: tool.toolCallId,
    role: "assistant",
    content: [{
      type: "tool_call",
      toolCallId: tool.toolCallId,
      toolName: tool.toolName,
      summary: tool.summary,
    }],
    timestamp: Date.now(),
  };
}

function toolResultMessage(item: Record<string, unknown>): ChatMessage | undefined {
  const tool = toolCallInfo(item);
  if (tool === undefined) return undefined;
  return {
    messageId: `${tool.toolCallId}:result`,
    role: "tool",
    toolCallId: tool.toolCallId,
    toolName: tool.toolName,
    isError: tool.isError,
    toolSummary: tool.summary,
    content: [],
    timestamp: Date.now(),
  };
}

function resultText(value: unknown, canonical = false): string {
  if (typeof value === "string") return value;
  try {
    const serialized = JSON.stringify(value, canonical ? (_key, child: unknown) => {
      if (child === null || typeof child !== "object" || Array.isArray(child)) return child;
      return Object.fromEntries(Object.entries(child).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
    } : undefined);
    return serialized === undefined ? String(value) : serialized;
  } catch {
    return String(value);
  }
}

function finalCodexReply(items: readonly unknown[]): TranscriptMessage | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = object(items[i]);
    if (item.phase !== "final_answer" && item.phase !== "finalAnswer") continue;
    const msg = codexTranscriptItem(item);
    if (msg?.role === "assistant") return msg;
  }
}

function nativeHistorySignature(turns: unknown): string {
  return createHash("sha256").update(resultText(turns, true)).digest("base64url");
}

/**
 * Stability key for consecutive multi-page reads. A running final turn arrives in one page
 * and grows while Codex works, so only its identity is compared; every retained turn is
 * compared in full and still exposes a revert between pages.
 */
function nativeHistoryStabilitySignature(turns: unknown[]): string {
  const last = object(turns.at(-1));
  if (last.status !== "inProgress" && last.status !== "in_progress") return nativeHistorySignature(turns);
  return nativeHistorySignature([...turns.slice(0, -1), { id: last.id, status: "inProgress" }]);
}

function skillCommands(value: unknown): DynamicSlashCommand[] {
  if (!Array.isArray(value)) return [];
  const commands: DynamicSlashCommand[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const skills = record.skills;
    if (!Array.isArray(skills)) continue;
    for (const raw of skills) {
      if (raw === null || typeof raw !== "object") continue;
      const skill = raw as Record<string, unknown>;
      const name = typeof skill.name === "string" ? skill.name.trim() : "";
      const path = typeof skill.path === "string" ? skill.path : undefined;
      if (!name || path === undefined || skill.enabled === false || name.includes("/")) continue;
      const iface = skill.interface;
      const interfaceRecord = iface !== null && typeof iface === "object"
        ? iface as Record<string, unknown>
        : undefined;
      const description = typeof interfaceRecord?.shortDescription === "string"
        ? interfaceRecord.shortDescription
        : typeof skill.description === "string"
          ? skill.description
          : undefined;
      commands.push({
        name,
        ...(description === undefined ? {} : { description }),
        source: "skill",
        kind: "skill",
        skillPath: path,
        argument: { kind: "text", required: false, hint: "[arguments]" },
      });
    }
  }
  return commands;
}

function mcpCommands(value: unknown): DynamicSlashCommand[] {
  if (!Array.isArray(value)) return [];
  const commands: DynamicSlashCommand[] = [];
  for (const rawServer of value) {
    if (rawServer === null || typeof rawServer !== "object") continue;
    const server = rawServer as Record<string, unknown>;
    const serverName = typeof server.name === "string" ? server.name.trim() : "";
    if (!serverName || server.tools === null || typeof server.tools !== "object" || Array.isArray(server.tools)) continue;
    for (const [toolName, rawTool] of Object.entries(server.tools as Record<string, unknown>)) {
      if (!toolName || rawTool === null || typeof rawTool !== "object") continue;
      const tool = rawTool as Record<string, unknown>;
      const commandName = `mcp:${serverName}:${toolName}`;
      const description = typeof tool.description === "string" ? tool.description : `Call ${serverName}/${toolName}`;
      commands.push({
        name: commandName,
        description,
        source: "mcp",
        kind: "mcp",
        mcpServer: serverName,
        mcpTool: toolName,
        argument: { kind: "text", required: false, hint: `{"...": ...}` },
      });
    }
  }
  return commands;
}

/**
 * app-server 把 turn/start 的 clientUserMessageId 原样放在 UserMessageThreadItem.clientId
 * 带回。有它时用户气泡用 App 的 messageId（与 Pi 的 message_start 单事件链同构），并按
 * ADR-0049 §2 同时声明 `clientMessageId`；没有（旧版 app-server / 测试直调）就保持
 * item.id——仍然只有一个事件源，只是无法把 live id 映射回 entry id。
 */
function withClientMessageId(item: Record<string, unknown>, message: ChatMessage): ChatMessage {
  const clientId = itemClientId(item, message);
  return clientId === undefined ? message : { ...message, messageId: clientId, clientMessageId: clientId };
}

/**
 * Canonical Entry 保持 item.id，只声明 `clientMessageId`（ADR-0049 §2）。用户消息的 started /
 * completed 常落在同一个 source 合并窗口里，手机只看得到这条 Entry；不声明就只能等回合结束的兜底。
 */
function withDeclaredClientId(item: Record<string, unknown>, message: ChatMessage): ChatMessage {
  const clientId = itemClientId(item, message);
  return clientId === undefined ? message : { ...message, clientMessageId: clientId };
}

/** 通知 / thread/read 用 `clientId`，rollout 落盘的同一 item 用 `client_id`。 */
function itemClientId(item: Record<string, unknown>, message: ChatMessage): string | undefined {
  const clientId = item.clientId ?? item.client_id;
  return message.role === "user" && typeof clientId === "string" && clientId.length > 0 && clientId.length <= 256
    ? clientId
    : undefined;
}

function codexSessionName(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim().slice(0, 256) || undefined : undefined;
}

function isUnmaterializedHistory(threadId: string, error: unknown): boolean {
  const message = describeError(error);
  const emptyHistory = `thread ${threadId} is not materialized yet; thread/turns/list is unavailable before first user message`;
  return message === emptyHistory || message === `${emptyHistory}（code=-32600）`;
}

/** Missing is unknown; null/empty in an authoritative thread snapshot is an explicit clear. */
function codexObservedThreadName(thread: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(thread, "name")) return undefined;
  if (thread.name === null) return "";
  if (typeof thread.name !== "string") return undefined;
  const name = thread.name.trim().slice(0, 256);
  return name || (thread.name === "" ? "" : undefined);
}

/**
 * 当前 thread 的条目图 → 手机历史树要的选项列表（契约与 Pi 的 `sessionTreeOptions` 一致，
 * 所以 APP 不需要按 agentKind 分支）。
 *
 * codex 的 thread 是一条**线性** item 链：每条节点的 parentId 就是它的前一条、所有节点都在
 * 活动路径上、`isCurrent` 只落在最后一条。动作不是 Pi 那种同会话内换分支，而是原地回退
 * （见 `#treeRevertPlan`）——选中的节点只决定"退到哪一轮之前"。
 *
 * role 用 Pi 的词表：工具类统一写成 `toolResult`，APP 的节点分类与动作判定两边才能共用
 * 同一套分支。
 */
export const CODEX_TREE_MAX_ENTRIES = 1_000;

export function codexTreeOptions(thread: { readonly entries: readonly RemoteSessionEntry[] }, limit = CODEX_TREE_MAX_ENTRIES): RuntimeSlashCommandOption[] {
  if (limit <= 0) return [];
  const lastId = thread.entries.at(-1)?.entryId;
  const window = thread.entries.length > limit ? thread.entries.slice(-limit) : thread.entries;
  return window.map((entry): RuntimeSlashCommandOption => {
    const message = entryMessage(entry);
    const toolName = message?.content.flatMap((part) => part.type === "tool_call" ? [part.toolName] : [])[0];
    // 工具调用（commandExecution/fileChange/mcpToolCall）在会话气泡里是 assistant，但在
    // 树上属于"细节"；工具结果（`:result`）与 role=tool 同样处理。
    const isTool = message?.role === "tool" || toolName !== undefined || entry.entryId.endsWith(":result");
    const text = messageText(message);
    const label = text.length > 0
      ? text.slice(0, 160)
      : toolName ?? (isTool ? "工具结果" : "…");
    const role = isTool
      ? "toolResult"
      : message?.role === "user"
        ? "user"
        : message?.role === "assistant"
          ? "assistant"
          : undefined;
    return {
      value: entry.entryId,
      label,
      description: message?.role ?? entry.type,
      tree: {
        parentId: entry.parentId,
        entryType: entry.type,
        ...(role === undefined ? {} : { role }),
        // 工具条目默认收进「细节」；只有思考、没有正文的助手条目同理。
        defaultHidden: isTool || (text.length === 0 && message?.role === "assistant"),
        isCurrent: entry.entryId === lastId,
        isOnActivePath: true,
      },
    };
  });
}

/** 条目里挂的聊天消息；形状不对就当没有（树只丢一条摘要，不影响会话）。 */
function entryMessage(entry: RemoteSessionEntry): ChatMessage | undefined {
  const message = entry.data.message;
  if (message === null || typeof message !== "object") return undefined;
  const candidate = message as ChatMessage;
  return Array.isArray(candidate.content) ? candidate : undefined;
}

/** 消息正文（text 块），压掉换行与连续空白；思考块与工具调用不算正文。 */
function messageText(message: ChatMessage | undefined): string {
  return (message?.content ?? [])
    .flatMap((part) => part.type === "text" ? [part.text] : [])
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
}

function isProseStream(item: Record<string, unknown>): boolean {
  return item.type === "agentMessage" || item.type === "plan";
}

// Use the full native identity for reasoning, not its position or content. This keeps
// IDs stable across live notifications, history reads, and truncation after a revert.
function codexEntryItemId(itemId: string, type: unknown, turnId: unknown): string {
  if (type !== "reasoning" || typeof turnId !== "string" || turnId.length === 0) return itemId;
  return `codex-reasoning:${createHash("sha256").update(JSON.stringify([turnId, itemId])).digest("base64url")}`;
}

function withCodexEntryItemId(item: Record<string, unknown>, turnId: unknown): Record<string, unknown> {
  if (item.type !== "reasoning" || typeof item.id !== "string") return item;
  const id = codexEntryItemId(item.id, item.type, turnId);
  return id === item.id ? item : { ...item, id };
}

function itemToMessage(item: Record<string, unknown>): ChatMessage | undefined {
  const id = item.id;
  const type = item.type;
  if (typeof id !== "string" || typeof type !== "string") return undefined;
  const timestamp = Date.now();
  switch (type) {
    case "userMessage": {
      return { messageId: id, role: "user", content: codexUserContent(item), timestamp };
    }
    case "agentMessage":
      // 旧格式 rollout 的 AgentMessage 把文本放在 content[].type="Text"（大写 T）；
      // app-server v2 的在线 item/completed 用 item.text（字符串）。两种都兜。
      return { messageId: id, role: "assistant", content: [{ type: "text", text: codexAsyncQuestionText(item) || extractContentText(item) }], timestamp };
    case "plan":
      // Proposed plan prose is independent of the mutable checklist in turn/plan/updated.
      return { messageId: id, role: "assistant", content: [{ type: "text", text: extractContentText(item) }], timestamp };
    case "exitedReviewMode":
      return typeof item.review === "string" && item.review.trim().length > 0
        ? { messageId: id, role: "assistant", content: [{ type: "text", text: item.review }], timestamp } : undefined;
    case "reasoning":
      // Reasoning item 的摘要在 summary_text[] / summary[]（字符串数组）；content/text 兜底。
      return { messageId: id, role: "assistant", content: [{ type: "thinking", text: extractReasoningText(item) }], timestamp };
    case "commandExecution": {
      const command = item.command;
      return {
        messageId: id,
        // Tool items are part of the assistant turn in the APP conversation. Keeping them as
        // assistant tool_call blocks lets Android place them at their actual event position;
        // role=tool is reserved for a result paired with an existing tool call.
        role: "assistant",
        content: [{
          type: "tool_call",
          toolCallId: id,
          toolName: "commandExecution",
          arguments: { command, cwd: item.cwd, exitCode: item.exitCode, status: item.status },
        }],
        timestamp,
      };
    }
    case "fileChange":
      return {
        messageId: id,
        role: "assistant",
        content: [{ type: "tool_call", toolCallId: id, toolName: "fileChange", arguments: { status: item.status, changes: item.changes } }],
        timestamp,
      };
    case "imageGeneration":
      return { messageId: id, role: "assistant", content: [{ type: "render", renderKind: "codex_generated_image",
        text: item.status === "failed" ? "图片生成失败" : "生成图片暂不可显示" }], timestamp };
    case "mcpToolCall":
      return {
        messageId: id,
        role: "assistant",
        content: [{ type: "tool_call", toolCallId: id, toolName: String(item.server ?? "mcp"), arguments: { tool: item.tool, status: item.status } }],
        timestamp,
      };
    default:
      // Only items with known user-facing content enter the transcript.
      return undefined;
  }
}

function codexUserContent(item: Record<string, unknown>): RemoteContent[] {
  const parts = Array.isArray(item.content) ? item.content.map(object) : [];
  if (!parts.some(part => ["image", "localImage", "audio", "localAudio"].includes(String(part.type)))) {
    return [{ type: "text", text: codexQuestionReplyText(extractContentText(item)) }];
  }
  return parts.flatMap((part): RemoteContent[] => {
    switch (part.type) {
      case "text": case "Text": case "output_text":
        return typeof part.text === "string" && part.text.length ? [{ type: "text", text: codexQuestionReplyText(part.text) }] : [];
      case "image": case "localImage": return [{ type: "render", renderKind: "image", text: "图片内容暂不可显示" }];
      case "audio": case "localAudio": return [{ type: "render", renderKind: "audio", text: "音频内容暂不可显示" }];
      default: return []; // Skill/mention items bind existing user text.
    }
  });
}

function backgroundAssistantText(parts: readonly string[]): string {
  return parts.map(normalizeBackgroundAssistantText).filter(Boolean).join("\n\n");
}

/** Accept the legacy rollout and app-server v2 text shapes. */
function extractContentText(item: Record<string, unknown>): string {
  const content = item.content;
  if (Array.isArray(content)) {
    const parts = content
      .filter((part): part is Record<string, unknown> => part !== null && typeof part === "object")
      .filter((part) => {
        const t = part.type;
        return typeof t === "string" && (t.toLowerCase() === "text" || t === "output_text");
      });
    if (parts.length > 0) {
      return parts.map((part) => String(part.text ?? "")).join("\n");
    }
  }
  const text = item.text;
  return typeof text === "string" ? text : "";
}

/** Reasoning item 的摘要：优先 summary_text[]（字符串数组），再退回 content/text。 */
function extractReasoningText(item: Record<string, unknown>): string {
  const summary = item.summary_text ?? item.summary;
  if (Array.isArray(summary)) {
    const joined = summary.filter((s): s is string => typeof s === "string").join("\n");
    if (joined.length > 0) return joined;
  }
  return extractContentText(item);
}

function userMessage(messageId: string, text: string): ChatMessage {
  return { messageId, role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistantMessage(messageId: string): ChatMessage {
  return { messageId, role: "assistant", content: [{ type: "text", text: "" }], timestamp: Date.now() };
}

function toMillis(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
  // app-server 的时间戳是 Unix 秒；容错毫秒级（>1e12 的按毫秒理解）。
  return value > 1e12 ? value : value * 1_000;
}

/**
 * 读一个 rollout 文件的头部，提取目录条目（§7.5）。
 *
 * 文件格式（codex 0.154 实测）：首行 `{"type":"session_meta","payload":{id,cwd,timestamp,…}}`，
 * 之后是 event/response 行；第一条用户消息形如
 * `{"type":"event_msg","payload":{"type":"user_message","message":"…"}}`。
 * 只读头部 128KB：前面是长篇 developer/permissions 指令，用户消息紧随其后。
 */
type RolloutFile = { path: string; mtimeMs: number; ctimeMs: number; size: number };
type RolloutSummaryResult = { entry: AgentSessionSummary; desktopMetadataOnly: boolean };
const MAX_ROLLOUT_SUMMARY_CACHE = 2_048;
const rolloutSummaryCache = new Map<string, { mtimeMs: number; ctimeMs: number; size: number; summary: RolloutSummaryResult | undefined }>();

async function readRolloutSummary(info: RolloutFile, scratch: Buffer): Promise<RolloutSummaryResult | undefined> {
  const { path: file, mtimeMs: statMtimeMs, ctimeMs: statCtimeMs, size: statSize } = info;
  let head: string;
  let complete: boolean;
  let modifiedAt: number;
  try {
    const cached = rolloutSummaryCache.get(file);
    if (cached !== undefined && cached.mtimeMs === statMtimeMs && cached.ctimeMs === statCtimeMs && cached.size === statSize) {
      return cached.summary;
    }
    const handle = await open(file, "r");
    try {
      const readLen = Math.min(ROLLOUT_HEAD_BYTES, Math.max(1, statSize));
      const { bytesRead } = await handle.read(scratch, 0, readLen, 0);
      head = scratch.toString("utf8", 0, bytesRead);
      complete = statSize === bytesRead;
      modifiedAt = Math.round(statMtimeMs); // 协议要求 int；mtimeMs 在 Windows 上常带小数。
    } finally {
      await handle.close();
    }
  } catch {
    return undefined; // 并发删除/权限问题：跳过这份文件，不拖垮整个目录。
  }
  const header = parseJsonLine(head.split("\n", 1)[0]!);
  const meta = header?.type === "session_meta" ? object(header.payload) : undefined;
  const firstMessage = complete ? projectCodexRollout(head).find(msg => msg.role === "user")?.text : undefined;
  const remember = (summary: RolloutSummaryResult | undefined): RolloutSummaryResult | undefined => {
    rolloutSummaryCache.set(file, { mtimeMs: statMtimeMs, ctimeMs: statCtimeMs, size: statSize, summary });
    if (rolloutSummaryCache.size > MAX_ROLLOUT_SUMMARY_CACHE) {
      const oldest = rolloutSummaryCache.keys().next().value;
      if (oldest !== undefined) rolloutSummaryCache.delete(oldest);
    }
    return summary;
  };
  if (isCodexSubagentSource(meta?.source)) return remember(undefined);
  const id = meta?.id;
  const cwd = meta?.cwd;
  if (typeof id !== "string" || typeof cwd !== "string") return remember(undefined);
  // meta.timestamp 解析不出来时用文件 mtime 兜底——schema 里 createdAt 必填。
  const parsedCreatedAt = typeof meta?.timestamp === "string" ? Date.parse(meta.timestamp) : NaN;
  const createdAt = Number.isFinite(parsedCreatedAt) && parsedCreatedAt >= 0 ? parsedCreatedAt : modifiedAt;
  const modelProvider = codexProviderId(meta?.model_provider);
  // A missing text preview alone says nothing about history (attachments, a
  // long prefix, etc.). Only a complete, metadata-only Desktop file is a draft.
  const desktopMetadataOnly = meta?.originator === "Codex Desktop" && complete && firstMessage === undefined
    && head.split("\n").every(line => line.trim() === "" || parseJsonLine(line)?.type === "session_meta");
  return remember({
    desktopMetadataOnly,
    entry: {
      sessionId: id,
      cwd,
      hostname: localHostname(),
      // 目录预览只当「这条会话是干嘛的」的提示：200 字符足够，整段 firstMessage
      // 会把 session.list 响应撑大（见 #diskCatalog 的尺寸注释）。
      ...(firstMessage === undefined ? {} : { firstMessage: clipTranscriptText(firstMessage, 200) }),
      createdAt,
      modifiedAt,
      messageCount: 0,
      agentKind: "codex",
      ...(modelProvider === undefined ? {} : { modelProvider }),
    },
  });
}

function codexProviderId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128 ? value : undefined;
}

/**
 * 从一个 `model/list` 条目里读该模型支持的 reasoning effort → `/thinking` 的选项。
 * app-server 的结构是 `supportedReasoningEfforts: [{ reasoningEffort, description }]`；
 * 没有这个字段（老版本 / 非推理模型）时返回空数组，`capabilities` 会退回纯文本参数。
 */
function readReasoningEfforts(model: Record<string, unknown>): RuntimeSlashCommandOption[] {
  const raw = model.supportedReasoningEfforts;
  if (!Array.isArray(raw)) return [];
  const options: RuntimeSlashCommandOption[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const value = record.reasoningEffort ?? record.effort;
    if (typeof value !== "string" || value.length === 0) continue;
    options.push({
      value,
      label: value,
      ...(typeof record.description === "string" && record.description.length > 0
        ? { description: record.description }
        : {}),
    });
  }
  return options;
}

function parseJsonLine(line: string): { type?: unknown; payload?: unknown } | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0 || !trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed) as { type?: unknown; payload?: unknown };
  } catch {
    return undefined; // 头部截断在 JSON 中间是正常情况，跳过该行即可。
  }
}

/** 旧格式 rollout 的 item.type 是 PascalCase（UserMessage…）；归一化成映射表用的 camelCase。 */
function normalizeItemTypes(item: Record<string, unknown>): Record<string, unknown> {
  const type = item.type;
  if (typeof type !== "string" || type.length === 0) return item;
  const camel = type.charAt(0).toLowerCase() + type.slice(1);
  return camel === type ? item : { ...item, type: camel };
}

/**
 * 有头窗口的内容：powershell + 内嵌脚本的 UTF-16LE base64 `-EncodedCommand`，由系统默认
 * 终端打开（WIN-CONSOLE-01，见 windows-console.ts）。
 *
 * 内嵌脚本做三件事：等 rollout 落盘 → `codex resume --remote` attach → **codex 一退出就关窗**。
 *
 * 关窗必须由脚本自己收尾：窗口壳一旦带 `-NoExit`，codex 退出（app-server 重启、TUI 自己崩、
 * 连接断开、轮换端口）之后 powershell 会继续挂在原地，留下一个「什么都没跑」的残壳窗。
 * Host 侧没有任何关窗动作（看门狗只把该 thread 标下线，`/quit` 只杀 TUI 进程），于是每次
 * 重新拉起会话都会和那只残壳并存——用户看到的就是「只拉一个会话却多出一个空窗口」。
 * 只有「连 codex 都找不到」才把窗口留在原地：这类错误一闪就没法排查。
 *
 * 脚本整体 base64 进 `-EncodedCommand`，路径与端点里的空格、引号都不经过命令行解析。
 */
export function codexHeadWindowLaunch(input: {
  cwd: string;
  sessionId: string;
  endpoint: string;
  codexCommand?: CodexCommand;
}): WindowsConsoleRequest {
  const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`;
  const args = [...CODEX_STARTUP_ARGS, "resume", input.sessionId, "--remote", input.endpoint];
  const codexInvocation = input.codexCommand === undefined
    ? `codex ${CODEX_STARTUP_ARGS.map(quote).join(" ")} resume ${quote(input.sessionId)} --remote ${quote(input.endpoint)}`
    : /\.(?:cmd|bat|ps1)$/iu.test(input.codexCommand.command)
      ? agentPowerShellScript(input.codexCommand, args)
      : `& ${[input.codexCommand.command, ...input.codexCommand.prefixArgs, ...CODEX_STARTUP_ARGS].map(quote).join(" ")} resume ${quote(input.sessionId)} --remote ${quote(input.endpoint)}`;
  const script = [
    "$env:CODEX_INTERNAL_ORIGINATOR_OVERRIDE = $null;",
    `if (${input.codexCommand === undefined ? "-not (Get-Command codex -ErrorAction SilentlyContinue)" : "$false"}) {`,
    `Write-Host '找不到 codex 命令（PATH 里没有），无法 attach 本会话。' -ForegroundColor Red;`,
    `Read-Host '按回车关闭窗口';`,
    `exit 0`,
    `};`,
    `do { Start-Sleep -Milliseconds 500 }`,
    `until (Get-ChildItem "$env:USERPROFILE\\.codex\\sessions" -Recurse -Filter '*${input.sessionId}*' -ErrorAction SilentlyContinue)`,
    `; ${codexInvocation}`,
    // codex 退出（正常退出 / 崩 / 连接断）= 这条会话不在电脑上了，窗口不该留。
    // 必须显式 `exit 0`：默认终端是 Windows Terminal 时，closeOnExit 缺省只在退出码为 0
    // 时关窗格，拿 codex 的退出码（`exit` 不带参数会沿用 $LASTEXITCODE）会留下一个死窗格。
    `; exit 0`,
  ].join(" ");
  return { file: "powershell.exe", argumentLine: `-NoProfile -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`, cwd: input.cwd };
}

/** Native platform window; the terminal always joins this same app-server. */
async function defaultOpenHeadWindow(input: { sessionId: string; cwd: string; endpoint: string; codexCommand?: CodexCommand }): Promise<void> {
  if (orbisEnvironment(process.env, "CODEX_HEAD") === "0") return;
  if (process.platform === "darwin") return openMacCodexTerminal(input);
  if (process.platform !== "win32") throw new Error("当前平台不支持打开 Codex 终端窗口");
  await openWindowsConsole(codexHeadWindowLaunch(input));
}

/**
 * 生成关闭 Codex TUI 的 PowerShell 脚本（输出被结束的进程数）。
 *
 * Match the complete private --remote argument, including quoted PowerShell
 * wait scripts. A port prefix must never close another window or app-server.
 */
function codexTuiKillScript(sessionId: string, endpoint: string): string {
  const quote = (value: string) => value.replace(/'/g, "''");
  const target = sessionId.startsWith("terminal:") ? "" : quote(`resume ${sessionId}`);
  return [
    `$target = '${target}'`,
    `$remotePattern = '${quote(codexTerminalRemotePattern(endpoint))}'`,
    `$killed = 0`,
    `Get-CimInstance Win32_Process -Filter "Name='codex.exe' OR Name='node.exe'" -Property ProcessId,CommandLine |`,
    `  Where-Object { $_.CommandLine -and $_.CommandLine -match $remotePattern -and ($target -eq '' -or $_.CommandLine.Contains($target)) } |`,
    `  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $killed++ }`,
    `Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -Property ProcessId,CommandLine |`,
    `  Where-Object { $_.ProcessId -ne $PID } |`,
    `  ForEach-Object {`,
    `    $m = [regex]::Match([string]$_.CommandLine, '-EncodedCommand\\s+(\\S+)')`,
    `    if ($m.Success) {`,
    `      try {`,
    `        $decoded = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($m.Groups[1].Value))`,
    `        if (($target -eq '' -or $decoded.Contains($target)) -and $decoded -match $remotePattern) { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $killed++ }`,
    `      } catch {}`,
    `    }`,
    `  }`,
    `Write-Output $killed`,
  ].join("\n");
}
