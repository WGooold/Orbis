import { randomUUID } from "node:crypto";
import { ToolContentReadError, type ToolContentReader } from "./tool-content-store.js";
export * from "./tool-content-store.js";
export * from "./tool-content-capture.js";
export * from "./tool-read-wait.js";
export * from "./tool-activity-producer.js";
export * from "./ext-session-journal.js";
export * from "./ext-agent-bridge.js";
import {
  NotificationSource, messageInputDecision, RuntimeInputUnconfirmedError,
  type RuntimeInputState,
  type InteractionResponse,
  type RuntimeCommand,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type RuntimeMetadata,
  type SessionCatalogEntry,
  type RemoteSessionEntry,
  type DisplayBatch,
  type SessionBranchCursor,
  type RuntimeCommandStatus,
  type RuntimeTurnTiming,
  type SessionSyncRange,
  type SessionSyncRangeStatus,
  type SessionAppliedState,
  type SessionSourceEpoch,
  type SessionCheckpoint,
  type SessionFoldedProcessSpan,
  type SessionLiveState,
  type AgentDeliveryItem,
} from "@orbis/protocol";

export type RuntimeSessionSyncRequest = {
  sessionId: string;
  syncId: string;
  knownLeafId?: string | null;
  targetLeafId?: string | null;
  beforeEntryId?: string | null;
  stopAtEntryId?: string;
  maxEntries?: number;
  range?: SessionSyncRange;
  processFold?: "fold" | "expand";
  knownState?: SessionAppliedState;
};

export type RuntimeSessionSync = {
  sessionId: string;
  cursor: SessionBranchCursor;
  mode: "replace" | "append" | "prepend";
  entries: RemoteSessionEntry[];
  display?: DisplayBatch | undefined;
  foldedSpans?: SessionFoldedProcessSpan[] | undefined;
  turnTimings?: RuntimeTurnTiming[];
  range?: SessionSyncRange;
  targetLeafId?: string | null;
  beforeEntryId?: string | null;
  hasOlder?: boolean;
  complete?: boolean;
  rangeStatus?: SessionSyncRangeStatus;
  selection?: "snapshot" | "delta" | "state" | "unchanged" | undefined;
  source?: SessionSourceEpoch | undefined;
  checkpoint?: SessionCheckpoint | undefined;
  live?: SessionLiveState | undefined;
};

export type RuntimeSlashCommandCompletion = {
  commandId: string;
  ok: boolean;
  status: RuntimeCommandStatus;
  error?: string;
  result?: unknown;
};

export type QueuedMessageCancellation =
  | { ok: true }
  | { ok: false; error: string; status: "not_cancelable" | "already_delivered" };

export interface RuntimePort {
  readonly toolContents?: ToolContentReader;
  metadata(): RuntimeMetadata;
  syncSession?(request: RuntimeSessionSyncRequest): RuntimeSessionSync | Promise<RuntimeSessionSync>;
  sessionCatalog?(): SessionCatalogEntry[] | Promise<SessionCatalogEntry[]>;
  isIdle(): boolean;
  inputState?(): RuntimeInputState;
  sendUserMessage(
    text: string,
    delivery?: "steer" | "followUp",
    messageId?: string,
    attachments?: readonly string[],
  ): void | Promise<void>;
  cancelQueuedMessage?(messageId: string): QueuedMessageCancellation | Promise<QueuedMessageCancellation>;
  executeSlashCommand?(name: string, args: string): Promise<unknown>;
  recordSlashCommandCompletion?(completion: RuntimeSlashCommandCompletion): void;
  takeSlashCommandCompletions?(): RuntimeSlashCommandCompletion[];
  abort(): void | Promise<void>;
  capabilities?(): RuntimeCapabilities | Promise<RuntimeCapabilities>;
}

export interface RuntimeBridgeTransport {
  start(
    metadata: RuntimeMetadata,
    handlers: {
      connected: () => void;
      disconnected?: () => void;
      resync: (reason: string) => void;
      command: (commandId: string, runtimeId: string, command: RuntimeCommand) => void;
      error?: (message: string, recoverable: boolean) => void;
    },
  ): Promise<void>;
  publish(event: RuntimeEvent): void;
  close(): void;
}

export interface RuntimeInteractionPort {
  respond(requestId: string, extensionId: string, response: InteractionResponse): boolean | Promise<boolean>;
  /** The transport disappeared; this is recoverable and must not end pending requests. */
  disconnected?(): void;
  /** The owning Pi bridge/session is ending; pending requests may be rejected. */
  closed?(): void;
  /**
   * 传输层要求重新对齐。`reason` 来自 Host：只有 `model_baseline_required` 表示它拒绝了
   * 增量、需要一条新的权威基线；其余（`device_reconnected` / `notification_sync` 等）
   * 只需要补发元数据，换 epoch 反而会让客户端白刷一遍。
   */
  resync?(reason: string): void;
}

export type SessionStartReason = "startup" | "resume" | "new" | "fork" | "reload";

export type RuntimeBridgeDiagnosticFields = Record<string, string | number | boolean | undefined>;
export type RuntimeBridgeDiagnostic = (event: string, fields?: RuntimeBridgeDiagnosticFields) => void;

type QueuedMessageState = "submitting" | "accepted" | "delivered" | "rejected" | "not_cancelable";

type QueuedMessageResult = {
  ok: boolean;
  error?: string;
  status?: RuntimeCommandStatus;
};

function sameAttachments(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || a.length === 0) return b === undefined || b.length === 0;
  if (b === undefined) return false;
  return a.length === b.length && a.every((path, index) => path === b[index]);
}

type QueuedMessageRecord = {
  text: string;
  /** 只用于 messageId 重发时的冲突判定；拼进正文发生在发送那一刻。 */
  attachments: readonly string[] | undefined;
  delivery: "steer" | "followUp";
  state: QueuedMessageState;
  error?: string;
  completion?: Promise<QueuedMessageResult>;
};

type UserMessageCommandRecord = {
  fingerprint: string;
  completion: Promise<QueuedMessageResult>;
};

/**
 * Coordinates one already-running Pi process with one outbound Relay connection.
 * The bridge never starts a process and never interprets session tree semantics.
 */
export class RuntimeBridge {
  readonly #toolReads = new Map<string, AbortController>();
  #notifications!: NotificationSource;
  #capabilitiesGeneration = 0;
  #catalogGeneration = 0;
  readonly #runtime: RuntimePort;
  readonly #transport: RuntimeBridgeTransport;
  readonly #interactions: RuntimeInteractionPort | undefined;
  readonly #diagnostic: RuntimeBridgeDiagnostic | undefined;
  #started = false;
  #transportReady = false;
  // 忙时的插入消息由扩展自己排队（队列接管，对齐 codex-runtime）。这份账本是终端侧
  // 投影：承载 messageId 幂等/冲突判定与 message.queued 状态发布，不是执行器；
  // delivered/rejected 由扩展出队时经 deliverQueued/failQueued 明确回执。
  readonly #queuedMessages = new Map<string, QueuedMessageRecord>();
  readonly #userMessageCommands = new Map<string, UserMessageCommandRecord>();
  #activity: Extract<RuntimeEvent, { type: "execution.activity" }> = {
    type: "execution.activity", retry: "unavailable", compaction: "unavailable",
  };

  constructor(
    runtime: RuntimePort,
    transport: RuntimeBridgeTransport,
    interactions?: RuntimeInteractionPort,
    diagnostic?: RuntimeBridgeDiagnostic,
  ) {
    this.#runtime = runtime;
    this.#transport = transport;
    this.#interactions = interactions;
    this.#diagnostic = diagnostic;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    const metadata = this.#runtime.metadata();
    this.#notifications = new NotificationSource(randomUUID(), metadata.sessionId ?? metadata.runtimeId,
      event => this.#transport.publish(event));
    this.#diagnostic?.("bridge.starting", {
      runtimeId: metadata.runtimeId,
      sessionId: metadata.sessionId,
    });
    await this.#transport.start(metadata, {
      connected: () => {
        if (!this.#started) return;
        this.#transportReady = true;
        this.#notifications.resolve("pi.transport");
        this.#notifications.announce();
        this.#diagnostic?.("bridge.transport.connected", { runtimeId: metadata.runtimeId });
        this.#publishCompletedSlashCommands();
        this.#publishQueuedMessages();
        this.publish(this.#activity);
        void this.#publishCapabilities();
        void this.#publishSessionCatalog();
        // 重连只是对齐：不该让客户端换 epoch 白刷一遍历史（ADR-0035 §9 只对丢帧/基线缺失重建）。
        this.#interactions?.resync?.("transport_connected");
      },
      disconnected: () => {
        this.#transportReady = false;
        this.#diagnostic?.("bridge.transport.disconnected", { runtimeId: metadata.runtimeId });
      },
      resync: (reason) => {
        this.#notifications.announce();
        this.refreshMetadata();
        this.#diagnostic?.("bridge.transport.resync", { runtimeId: metadata.runtimeId, reason });
        this.#publishQueuedMessages();
        this.publish(this.#activity);
        void this.#publishCapabilities();
        void this.#publishSessionCatalog();
        this.#interactions?.resync?.(reason);
      },
      command: (commandId, runtimeId, command) => {
        this.#diagnostic?.("bridge.command.received", {
          commandId,
          runtimeId,
          commandType: command.type,
          ...(command.type === "slash.execute" ? { name: command.name, argsLength: command.args.length } : {}),
        });
        void this.#handleCommand(commandId, runtimeId, command);
      },
      error: (message, recoverable) => {
        this.#diagnostic?.("bridge.transport.error", { message, recoverable });
        this.#notifications.upsert({ code: "pi.transport", occurrenceId: "transport", scope: {},
          severity: recoverable ? "warning" : "error", lifecycle: "condition", message });
      },
    });
  }

  sessionStarted(reason?: SessionStartReason): void {
    this.#diagnostic?.("bridge.session.started", { reason });
    void this.#publishCapabilities();
    void this.#publishSessionCatalog();
  }

  /**
   * 队列接管模式下的确定性回执：忙时的插入消息由扩展自己持有（不入 Pi 的 deliverAs
   * 队列），扩展在亲手把它送进 Pi（空闲路径 sendUserMessage）的那一刻调用本方法。
   * 队列所有者 = 消费者 = 回执发出者是同一个主体（对齐 codex-runtime 的 #drainQueue），
   * 不再需要从 Pi 的事件流里按文本反推哪条记录被消费了。
   */
  deliverQueued(queueId: string): void {
    const queued = this.#queuedMessages.get(queueId);
    if (!queued || (queued.state !== "submitting" && queued.state !== "accepted")) return;
    queued.state = "delivered";
    this.#diagnostic?.("bridge.queued.delivered", { queueId });
    this.#publishQueuedMessage(queueId, queued);
  }

  /** 出队投递失败：消息没能进 Pi。明确回 rejected，手机端那行有终点。 */
  failQueued(queueId: string, error: string): void {
    const queued = this.#queuedMessages.get(queueId);
    if (!queued || (queued.state !== "submitting" && queued.state !== "accepted")) return;
    queued.state = "rejected";
    queued.error = error;
    this.#diagnostic?.("bridge.queued.failed", { queueId, error });
    this.#publishQueuedMessage(queueId, queued);
  }

  publish(event: RuntimeEvent): void {
    if (event.type === "execution.activity") this.#activity = structuredClone(event);
    this.#transport.publish(event);
  }

  setStatus(status: RuntimeMetadata["status"]): void {
    this.publish({ type: "runtime.status", status });
  }

  refreshMetadata(): void {
    try {
      this.publish({ type: "runtime.metadata", metadata: this.#runtime.metadata() });
      this.#notifications.resolve("pi.metadata");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to refresh runtime metadata";
      this.#diagnostic?.("bridge.metadata.failed", { message });
      this.#notifications.upsert({ code: "pi.metadata", occurrenceId: "metadata", scope: {}, severity: "warning", lifecycle: "condition", message });
    }
  }

  async refreshCapabilities(): Promise<void> {
    if (!this.#started) return;
    await this.#publishCapabilities();
  }

  async refreshSessionCatalog(): Promise<void> {
    if (!this.#started) return;
    await this.#publishSessionCatalog();
  }

  flushCommandCompletions(): void {
    if (!this.#started || !this.#transportReady) return;
    this.#publishCompletedSlashCommands();
  }

  close(): void {
    for (const controller of this.#toolReads.values()) controller.abort(); this.#toolReads.clear();
    if (!this.#started) return;
    this.#diagnostic?.("bridge.closed");
    this.#started = false;
    this.#transportReady = false;
    this.#interactions?.closed?.();
    this.#transport.close();
  }

  #publishQueuedMessages(): void {
    const pending: AgentDeliveryItem[] = [];
    const settled: AgentDeliveryItem[] = [];
    for (const [queueId, queued] of this.#queuedMessages) {
      if (queued.state === "submitting") continue;
      const target = queued.state === "accepted" || queued.state === "not_cancelable" ? pending : settled;
      target.push({ queueId, text: queued.text, delivery: queued.delivery, state: queued.state,
        ...(queued.error === undefined ? {} : { error: queued.error }) });
    }
    // Current pending work takes priority; only a bounded recent terminal window is replayed.
    const remaining = Math.max(0, 256 - pending.length);
    const items = [...pending.slice(0, 256), ...(remaining === 0 ? [] : settled.slice(-Math.min(128, remaining)))];
    for (const item of items) this.publish({ type: "message.queued", ...item });
    this.publish({ type: "delivery.snapshot", items, complete: pending.length <= 256 });
  }

  #publishQueuedMessage(queueId: string, queued: QueuedMessageRecord): void {
    if (queued.state === "submitting") return;
    this.publish({
      type: "message.queued",
      queueId,
      text: queued.text,
      delivery: queued.delivery,
      state: queued.state,
      ...(queued.error === undefined ? {} : { error: queued.error }),
    });
  }

  #publishCompletedSlashCommands(): void {
    for (const completion of this.#runtime.takeSlashCommandCompletions?.() ?? []) {
      this.#commandResult(
        completion.commandId,
        completion.ok,
        completion.error,
        completion.result,
        completion.status,
      );
    }
  }

  async #publishCapabilities(): Promise<void> {
    if (!this.#runtime.capabilities) return;
    const generation = ++this.#capabilitiesGeneration;
    try {
      const capabilities = await this.#runtime.capabilities();
      if (generation !== this.#capabilitiesGeneration || !this.#started) return;
      this.publish({ type: "runtime.capabilities", capabilities });
      this.#notifications.resolve("pi.capabilities");
    } catch (error) {
      if (generation !== this.#capabilitiesGeneration || !this.#started) return;
      this.#notifications.upsert({ code: "pi.capabilities", occurrenceId: "capabilities", scope: {}, severity: "warning", lifecycle: "condition",
        message: error instanceof Error ? error.message : "Unable to publish runtime capabilities" });
    }
  }

  async #publishSessionCatalog(): Promise<void> {
    if (!this.#runtime.sessionCatalog) return;
    const generation = ++this.#catalogGeneration;
    try {
      const sessions = await this.#runtime.sessionCatalog();
      if (generation !== this.#catalogGeneration || !this.#started) return;
      this.publish({ type: "session.catalog", sessions });
      this.#notifications.resolve("pi.catalog");
    } catch (error) {
      this.#diagnostic?.("bridge.session_catalog.failed", {
        message: error instanceof Error ? error.message : "session_catalog_failed",
      });
      if (generation !== this.#catalogGeneration || !this.#started) return;
      this.#notifications.upsert({ code: "pi.catalog", occurrenceId: "catalog", scope: {}, severity: "warning", lifecycle: "condition",
        message: error instanceof Error ? error.message : "session_catalog_failed" });
    }
  }

  async #handleCommand(commandId: string, runtimeId: string, command: RuntimeCommand): Promise<void> {
    try {
    if (runtimeId !== this.#runtime.metadata().runtimeId) {
      this.#diagnostic?.("bridge.command.rejected", { commandId, runtimeId, commandType: command.type, reason: "runtime_mismatch" });
      this.#commandResult(commandId, false, "runtime_mismatch");
      return;
    }

      if (command.type === "session.tool.content.cancel") {
        this.#toolReads.get(command.viewerId)?.abort();
        await this.#runtime.toolContents?.cancel(command.viewerId, command.readId); return;
      }
      if (command.type === "session.tool.content.read") {
        const fail = (reason: ToolContentReadError["reason"]): void => this.publish({ type: "session.tool.read.failed", requestId: command.requestId,
          runtimeId, reason, gaps: [], ...(reason === "busy" ? { retryAfterMs: 250 } : {}) });
        if (!this.#runtime.toolContents) { fail("content_unavailable"); return; }
        if (this.#toolReads.size >= 2 || this.#toolReads.has(command.viewerId)) { fail("busy"); return; }
        const controller = new AbortController(); this.#toolReads.set(command.viewerId, controller);
        const timer = setTimeout(() => controller.abort(), 30_000); timer.unref();
        try { this.publish(await this.#runtime.toolContents.read(command.viewerId, command, controller.signal)); }
        catch (error) { fail(error instanceof ToolContentReadError ? error.reason : "content_unavailable"); }
        finally { clearTimeout(timer); if (this.#toolReads.get(command.viewerId) === controller) this.#toolReads.delete(command.viewerId); }
        return;
      }
      // 提交回执、取完整条目与折叠过程按需分页都由 Host 自己处理（ADR-0037 §4、ADR-0038 §8、ADR-0137 §2）。
      if (command.type === "session.snapshot.ack" || command.type === "session.entry.request" || command.type === "session.process.read") {
        this.#commandResult(commandId, true);
        return;
      }
      if (command.type === "session.sync") {
        this.#publishQueuedMessages();
        this.publish(this.#activity);
        this.#diagnostic?.("bridge.session_sync.request", {
          runtimeId,
          commandId,
          sessionId: command.sessionId,
          range: command.range,
          targetLeafId: command.targetLeafId ?? undefined,
          knownLeafId: command.knownLeafId ?? undefined,
          beforeEntryId: command.beforeEntryId ?? undefined,
          maxEntries: command.maxEntries,
        });
        if (!this.#runtime.syncSession) {
          this.publish({
            type: "runtime.error",
            commandId,
            message: "session_graph_sync_not_supported",
            recoverable: true,
          });
          return;
        }
        try {
          const sync = await this.#runtime.syncSession({
            sessionId: command.sessionId,
            syncId: command.syncId,
            ...(command.knownLeafId === undefined ? {} : { knownLeafId: command.knownLeafId }),
            ...(command.targetLeafId === undefined ? {} : { targetLeafId: command.targetLeafId }),
            ...(command.beforeEntryId === undefined ? {} : { beforeEntryId: command.beforeEntryId }),
            ...(command.maxEntries === undefined ? {} : { maxEntries: command.maxEntries }),
            ...(command.range === undefined ? {} : { range: command.range }),
            ...(command.knownState === undefined ? {} : { knownState: command.knownState }),
            ...(command.processFold === undefined ? {} : { processFold: command.processFold }),
            ...(command.stopAtEntryId === undefined ? {} : { stopAtEntryId: command.stopAtEntryId }),
          });
          if (sync.sessionId !== command.sessionId) {
            throw new Error(`Session sync returned ${sync.sessionId} for ${command.sessionId}`);
          }
          this.#diagnostic?.("bridge.session_sync.response", {
            runtimeId,
            commandId,
            sessionId: sync.sessionId,
            range: sync.range,
            targetLeafId: sync.targetLeafId ?? undefined,
            entryCount: sync.entries.length,
            complete: sync.complete,
            rangeStatus: sync.rangeStatus,
          });
          this.publish({
            type: "session.snapshot",
            sessionId: sync.sessionId,
            syncId: command.syncId,
            cursor: sync.cursor,
            mode: sync.mode,
            entries: sync.entries,
            ...(sync.display === undefined ? {} : { display: sync.display }),
            ...(sync.foldedSpans === undefined ? {} : { foldedSpans: sync.foldedSpans }),
            ...(sync.turnTimings === undefined ? {} : { turnTimings: sync.turnTimings }),
            ...(sync.range === undefined ? {} : { range: sync.range }),
            ...(sync.targetLeafId === undefined ? {} : { targetLeafId: sync.targetLeafId }),
            ...(sync.beforeEntryId === undefined ? {} : { beforeEntryId: sync.beforeEntryId }),
            ...(sync.hasOlder === undefined ? {} : { hasOlder: sync.hasOlder }),
            ...(sync.complete === undefined ? {} : { complete: sync.complete }),
            ...(sync.rangeStatus === undefined ? {} : { rangeStatus: sync.rangeStatus }),
            ...(sync.selection === undefined ? {} : { selection: sync.selection }),
            ...(sync.source === undefined ? {} : { source: sync.source }),
            ...(sync.checkpoint === undefined ? {} : { checkpoint: sync.checkpoint }),
            ...(sync.live === undefined ? {} : { live: sync.live }),
          });
        } catch (error) {
          this.publish({
            type: "runtime.error",
            commandId,
            message: error instanceof Error ? error.message : "session_graph_sync_failed",
            recoverable: true,
          });
        }
        return;
      }
      if (command.type === "artifact.cancel") {
        // runtime 手里已经没有任何传输可取消：下载由 Host 独家服务（见下），推送已删。
        this.#commandResult(commandId, false, "download_served_by_host", undefined, "failure");
        return;
      }
      if (command.type === "file.download" || command.type === "artifact.download") {
        // 下载由 Host 独家服务（spec §9.4）：文件在电脑磁盘上、Host 常驻，读盘发分片不需要
        // 任何 Pi 进程参与。命令若被投到某个 runtime，说明寻址错了（应发 hostId）——如实拒绝，
        // 不要把「问错对象」误报成「进程不在线」。
        this.#commandResult(commandId, false, "download_served_by_host", undefined, "failure");
        return;
      }
      if (command.type === "slash.execute") {
        if (!this.#runtime.executeSlashCommand) {
          this.#diagnostic?.("slash.execute.rejected", { commandId, name: command.name, reason: "slash_commands_not_available" });
          this.#commandResult(commandId, false, "slash_commands_not_available");
          return;
        }
        try {
          this.#diagnostic?.("slash.execute.pending", {
            commandId,
            name: command.name,
            argsLength: command.args.length,
          });
          this.#commandResult(commandId, true, undefined, undefined, "pending");
          this.#diagnostic?.("slash.execute.started", { commandId, name: command.name });
          const result = await this.#runtime.executeSlashCommand(command.name, command.args);
          this.#diagnostic?.("slash.execute.handler_resolved", { commandId, name: command.name });
          await this.refreshCapabilities();
          const completion = {
            commandId,
            ok: true,
            status: "success" as const,
            result,
          };
          if (!this.#started) {
            this.#diagnostic?.("slash.execute.completion_buffered", { commandId, name: command.name, status: "success" });
            this.#runtime.recordSlashCommandCompletion?.(completion);
          } else {
            this.#diagnostic?.("slash.execute.completed", { commandId, name: command.name, status: "success" });
            this.#commandResult(commandId, true, undefined, result, "success");
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "slash_command_failed";
          const completion = {
            commandId,
            ok: false,
            status: message === "slash_command_cancelled" || message === "slash command cancelled"
              ? "cancelled" as const
              : "failure" as const,
            error: message,
          };
          if (!this.#started) {
            this.#diagnostic?.("slash.execute.completion_buffered", { commandId, name: command.name, status: completion.status, error: message });
            this.#runtime.recordSlashCommandCompletion?.(completion);
          } else {
            this.#diagnostic?.("slash.execute.failed", { commandId, name: command.name, status: completion.status, error: message });
            this.#commandResult(commandId, false, message, undefined, completion.status);
          }
        }
        return;
      }
      if (command.type === "user_message") {
        const fingerprint = JSON.stringify(command);
        const existingCommand = this.#userMessageCommands.get(commandId);
        if (existingCommand) {
          if (existingCommand.fingerprint !== fingerprint) {
            this.#commandResult(commandId, false, "message_id_conflict", undefined, "message_id_conflict");
            return;
          }
          const result = await existingCommand.completion;
          this.#commandResult(commandId, result.ok, result.error, undefined, result.status);
          return;
        }

        const completion = this.#handleUserMessage(command).catch((error): QueuedMessageResult => ({
          ok: false,
          error: error instanceof Error ? error.message : "message_rejected",
        }));
        this.#userMessageCommands.set(commandId, { fingerprint, completion });
        const result = await completion;
        this.#commandResult(commandId, result.ok, result.error, undefined, result.status);
        return;
      }
      if (command.type === "user_message.cancel") {
        const queued = this.#queuedMessages.get(command.messageId);
        if (!queued) {
          this.#commandResult(commandId, false, "already_delivered", undefined, "already_delivered" as RuntimeCommandStatus);
          return;
        }
        if (queued.state === "delivered") {
          this.#commandResult(commandId, false, "already_delivered", undefined, "already_delivered" as RuntimeCommandStatus);
          return;
        }
        const result = await this.#runtime.cancelQueuedMessage?.(command.messageId) ?? {
          ok: false as const,
          error: "not_cancelable",
          status: "not_cancelable" as const,
        };
        if (result.ok) {
          const current = this.#queuedMessages.get(command.messageId);
          if (!current || current.state === "delivered") {
            this.#commandResult(commandId, false, "already_delivered", undefined, "already_delivered");
            return;
          }
          this.#queuedMessages.delete(command.messageId);
          this.publish({ type: "message.queued", queueId: command.messageId, text: queued.text, delivery: queued.delivery, state: "cancelled" });
          this.#commandResult(commandId, true, undefined, undefined, "cancelled");
        } else if (result.status === "already_delivered") {
          queued.state = "delivered";
          this.publish({ type: "message.queued", queueId: command.messageId, text: queued.text, delivery: queued.delivery, state: "delivered", error: result.error });
          this.#commandResult(commandId, false, result.error, undefined, result.status);
        } else {
          queued.state = "not_cancelable";
          this.publish({ type: "message.queued", queueId: command.messageId, text: queued.text, delivery: queued.delivery, state: "not_cancelable", error: result.error });
          this.#commandResult(commandId, false, result.error, undefined, result.status);
        }
        return;
      }
      if (command.type === "stop") {
        if (this.#runtime.isIdle()) { this.#commandResult(commandId, false, "没有可停止的回合", undefined, "not_cancelable"); return; }
        const aborted = this.#runtime.abort();
        if (aborted) { this.#commandResult(commandId, true, undefined, undefined, "pending"); await aborted; }
        this.#commandResult(commandId, true);
        return;
      }
      if (command.type === "permissions.update") {
        this.#commandResult(commandId, false, "permission_management_not_available");
        return;
      }
      if (command.type !== "interaction.respond") {
        this.#commandResult(commandId, false, "unsupported_command"); return;
      }
      if (!this.#interactions) {
        this.#commandResult(commandId, false, "interaction_not_available");
        return;
      }
      const accepted = await this.#interactions.respond(
        command.requestId,
        command.extensionId,
        command.response,
      );
      this.#commandResult(commandId, accepted, accepted ? undefined : "interaction_not_available");
    } catch (error) {
      this.#commandResult(commandId, false, error instanceof Error ? error.message : "command_failed", undefined,
        error instanceof RuntimeInputUnconfirmedError ? "unconfirmed" : "failure");
    }
  }

  async #handleUserMessage(
    command: Extract<RuntimeCommand, { type: "user_message" }>,
  ): Promise<QueuedMessageResult> {
    const existing = command.messageId === undefined
      ? undefined
      : this.#queuedMessages.get(command.messageId);
    if (existing) {
      if (existing.text !== command.text || existing.delivery !== command.delivery ||
        !sameAttachments(existing.attachments, command.attachments)) {
        return { ok: false, error: "message_id_conflict", status: "message_id_conflict" };
      }
      const result = existing.completion
        ? await existing.completion
        : existing.state === "rejected"
          ? { ok: false, error: existing.error ?? "message_rejected" }
          : { ok: true };
      this.#publishQueuedMessage(command.messageId!, existing);
      return result;
    }

    const state = this.#runtime.inputState?.() ?? { phase: this.#runtime.isIdle() ? "idle" as const : "running" as const,
      compacting: this.#activity.compaction !== "unavailable" && this.#activity.compaction.phase === "running" };
    const decision = messageInputDecision(state, command.delivery);
    if (decision.action === "reject") return { ok: false, error: decision.error };
    const delivery = decision.action === "queue" ? decision.delivery : undefined;
    if (delivery !== undefined && [...this.#queuedMessages.values()].filter(item => item.state === "accepted" || item.state === "submitting").length >= 256)
      return { ok: false, error: "queue_full" };
    const outgoing = command.text;
    const attachments = command.attachments;
    const queueId = command.messageId ?? randomUUID();
    if (delivery === undefined) {
      try {
        if (command.messageId === undefined) await this.#runtime.sendUserMessage(outgoing, delivery, undefined, attachments);
        else await this.#runtime.sendUserMessage(outgoing, delivery, command.messageId, attachments);
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : "message_rejected",
        };
      }
    }

    const queued: QueuedMessageRecord = {
      text: command.text,
      attachments: command.attachments,
      delivery,
      state: "submitting",
    };
    this.#queuedMessages.set(queueId, queued);
    const completion = (async (): Promise<QueuedMessageResult> => {
      try {
        // 队列接管：传给端口的是账本 queueId（而非裸 command.messageId），扩展出队时
        // 用它调 deliverQueued 回执——id 从入队到投递全程同源，不靠文本匹配。
        await this.#runtime.sendUserMessage(outgoing, delivery, queueId, attachments);
        if (queued.state !== "delivered") {
          queued.state = "accepted";
          this.#publishQueuedMessage(queueId, queued);
        }
        return { ok: true };
      } catch (error) {
        if (queued.state === "delivered") return { ok: true };
        queued.state = "rejected";
        queued.error = error instanceof Error ? error.message : "message_rejected";
        this.#publishQueuedMessage(queueId, queued);
        return { ok: false, error: queued.error };
      }
    })();
    queued.completion = completion;
    return completion;
  }

  #commandResult(
    commandId: string,
    ok: boolean,
    error?: string,
    result?: unknown,
    status?: RuntimeCommandStatus,
  ): void {
    this.#diagnostic?.("bridge.command.result", {
      commandId,
      ok,
      ...(status === undefined ? {} : { status }),
      ...(error === undefined ? {} : { error }),
    });
    this.publish({
      type: "command.result",
      commandId,
      ok,
      ...(status === undefined ? {} : { status }),
      ...(error === undefined ? {} : { error }),
      ...(result === undefined ? {} : { result }),
    });
  }
}
