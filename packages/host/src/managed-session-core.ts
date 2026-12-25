import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  RecoverableSessionSource,
  SessionSyncPreparer,
  WIRE_LIVE_LIMIT_BYTES,
  createToolSummary,
  type AgentKind,
  type ChatMessage,
  type InteractionRequest,
  type InteractionResponse,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeMetadata,
  type RuntimeSlashCommand,
  type ToolContentLocator,
  type ToolSummary,
} from "@orbis/protocol";
import {
  ToolContentCapture,
  ToolContentReadError,
  type ToolContentReader,
  type ToolContentStore,
} from "@orbis/runtime-bridge";
import type { CommandDispatch } from "./agent-backend.js";
import type { BotCoreTranscriptMessage } from "./bot-core-engine.js";
import {
  buildSegmentedStandbyEntries,
  type BotManagedSessionCallbacks,
} from "./bot-engine.js";
import {
  applySessionCapabilitiesPolicy,
  applySessionMetadataPolicy,
  normalizeBackgroundAssistantText,
  shouldForwardSessionEvent,
  type ManagedSessionPromptRequest,
  type ManagedSessionTurnOutcome,
  type SessionProfile,
} from "./session-profile.js";
import { localHostname } from "./sessions.js";

const encoder = new TextEncoder();
const SEGMENT_BUDGET_BYTES = Math.floor(WIRE_LIVE_LIMIT_BYTES / 2);
const segmentScratch = new Uint8Array(SEGMENT_BUDGET_BYTES);
const DEFAULT_INTERACTION_TTL_MS = 10 * 60_000;

type ActivityEvent = Extract<RuntimeEvent, { type: "execution.activity" }>;
type TasksEvent = Extract<RuntimeEvent, { type: "execution.tasks" }>;
type QueueEvent = Extract<RuntimeEvent, { type: "message.queued" }>;

type Receipt = {
  fingerprint: string;
  status: "pending" | "success" | "failure" | "cancelled";
};

type QueuedTurn = {
  id: string;
  request: ManagedSessionPromptRequest;
  delivery: "followUp" | "steer";
  settle: (outcome: ManagedSessionTurnOutcome) => void;
};

type PendingInteraction = {
  request: InteractionRequest;
  resolve: (response: InteractionResponse) => Promise<boolean> | boolean;
  timer: NodeJS.Timeout;
};

type ActiveTurnState = {
  epoch: number;
  subTurnId: string;
  userId: string;
  startedAt: number;
  subTurnStartedAt: number;
  startedEmitted: boolean;
  request: ManagedSessionPromptRequest;
  userMessage?: ChatMessage;
  assistant?: ChatMessage;
  assistantText: string;
  background: boolean;
  silentTurnBoundaryTagged?: boolean;
  separateParagraph?: boolean;
  steered: BotCoreTranscriptMessage[];
  subTurnPersisted: { messageId: string; entryId: string }[];
  hasCommittedSubTurn: boolean;
  delivered: boolean;
  syntheticErrorReply: boolean;
  tools: Map<string, ToolSummary>;
  commands: Set<string>;
  stops: Set<string>;
  stopping: boolean;
  queued?: QueuedTurn;
  settle: (outcome: ManagedSessionTurnOutcome) => void;
};

export interface ManagedTranscriptMirror {
  read(): Promise<BotCoreTranscriptMessage[]>;
  appendMany?(messages: readonly BotCoreTranscriptMessage[]): Promise<void>;
  clear?(): Promise<void>;
}

export interface ManagedSessionCoreOptions {
  readonly botId: string;
  readonly publicRuntimeId: string;
  readonly agentKind: AgentKind;
  readonly profile: () => SessionProfile;
  readonly transcript: ManagedTranscriptMirror;
  readonly buildMetadata: (base: {
    readonly status: RuntimeMetadata["status"];
    readonly sessionLeafId: string | null;
    readonly contextUsage: RuntimeMetadata["contextUsage"];
  }) => RuntimeMetadata;
  readonly buildSlashCommands: () => readonly RuntimeSlashCommand[];
  readonly executeTurn: (
    request: ManagedSessionPromptRequest,
    turn: ManagedSessionTurnDriver,
  ) => Promise<ManagedSessionTurnOutcome>;
  readonly abortTurn: () => Promise<void>;
  /** Optional native in-flight steer hook (e.g. Pi RPC `{ type: "steer" }`). Return true if injected natively. */
  readonly steerInFlight?: ((request: ManagedSessionPromptRequest) => Promise<boolean>) | undefined;
  readonly handleCustomCommand?: ((commandId: string, command: RuntimeCommand) => CommandDispatch | undefined) | undefined;
}

export type ManagedInteractionDraft =
  InteractionRequest extends infer R
    ? R extends InteractionRequest
      ? Omit<R, "runtimeId" | "expiresAt"> & { expiresAt?: number }
      : never
    : never;

/** Imperative streaming driver passed to an engine's `executeTurn` callback. */
export interface ManagedSessionTurnDriver {
  appendText(delta: string): void;
  appendThinking(delta: string): void;
  beginTool(toolCallId: string, toolName: string, args?: Record<string, unknown>): void;
  finishTool(toolCallId: string, toolName: string, resultText: string | undefined, isError: boolean): void;
  turnBoundary(endedAt?: number): void;
  setContextUsage(usage: { tokens: number; contextWindow: number } | undefined): void;
  setActivity(patch: {
    compaction?: ActivityEvent["compaction"];
    retry?: ActivityEvent["retry"];
  }): void;
  setTasks(tasks: TasksEvent["tasks"]): void;
  addInteraction(
    request: ManagedInteractionDraft,
    onRespond: (response: InteractionResponse) => Promise<boolean> | boolean,
  ): string;
  cancelInteraction(requestId: string, source?: "local" | "remote"): void;
}

function appendEntry(entries: RemoteSessionEntry[], message: ChatMessage): string {
  const entryId = message.messageId.startsWith("bot-notice:")
    ? `bot-entry:${message.messageId}`
    : `bot-entry:${entries.length + 1}:${message.messageId.slice(0, 12)}`;
  entries.push({
    entryId,
    parentId: entries.at(-1)?.entryId ?? null,
    type: "message",
    timestamp: new Date(message.timestamp).toISOString(),
    data: { message },
  });
  return entryId;
}

function* segmentAssistantText(
  previous: ChatMessage | undefined,
  type: "text" | "thinking",
  text: string,
): Generator<{ start: boolean; delta: string; content: ChatMessage["content"] }> {
  const last = previous?.content[0];
  let prefix = previous?.role === "assistant" && last?.type === type ? last.text : "";
  let remaining = text;
  while (remaining.length > 0) {
    const usedBytes = Buffer.byteLength(prefix, "utf8");
    const available = Math.max(0, SEGMENT_BUDGET_BYTES - usedBytes);
    const count = available > 0 ? encoder.encodeInto(remaining, segmentScratch.subarray(0, available)).read : 0;
    if (count > 0) {
      const delta = remaining.slice(0, count);
      yield { start: !prefix, delta, content: [{ type, text: prefix + delta }] };
      remaining = remaining.slice(count);
    } else if (!prefix) {
      const fallback = encoder.encodeInto(remaining, segmentScratch).read || 1;
      const delta = remaining.slice(0, fallback);
      yield { start: true, delta, content: [{ type, text: delta }] };
      remaining = remaining.slice(fallback);
    }
    prefix = "";
  }
}

function formatToolInputSummary(toolName: string, args?: Record<string, unknown>): string | undefined {
  if (!args) return undefined;
  const pickString = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = args[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
  };
  const lower = toolName.toLowerCase();
  if (lower === "bash" || lower === "shell" || lower === "execute") {
    const cmd = pickString("command", "cmd")?.replace(/\s+/g, " ");
    const cwd = pickString("cwd");
    const label = cmd ? (cwd ? `[${basename(cwd)}] ${cmd}` : cmd) : cwd;
    return label?.slice(0, 140);
  }
  if (lower === "read" || lower === "edit" || lower === "write" || lower === "ls" || lower === "multiedit") {
    return pickString("file_path", "path");
  }
  if (lower === "grep" || lower === "glob" || lower === "find") {
    const pattern = pickString("pattern", "query");
    const path = pickString("path");
    return pattern ? (path ? `${pattern} (${path})` : pattern) : path;
  }
  const summary = pickString("task", "prompt", "query", "target", "path", "file_path", "command", "name", "description");
  return summary?.replace(/\s+/g, " ").slice(0, 140);
}

/**
 * ADR-0115 Phases 3–4: Shared standard-session projection core for headless Bot runtimes
 * (`BotManagedClaudeSession`, `BotManagedPiSession`, and `BotManagedOrbisSession`).
 *
 * Provides a single source of truth for:
 * - `SessionProfile` event/metadata/capability policy enforcement
 * - `RecoverableSessionSource` + `SessionSyncPreparer` + wire segmentation (`WIRE_LIVE_LIMIT_BYTES / 2`)
 * - `ToolContentStore` / `ToolContentCapture` on-demand tool full-content reads
 * - `contextUsage`, `execution.activity`, `execution.tasks`
 * - Rich `InteractionRequest` lifecycle (confirm / select / input / multi-select / questionnaire)
 * - Receipt deduplication, `followUp`/`steer` queuing, `readSessionEntry`, and 0-Token standby hydration
 */
export class ManagedSessionCore {
  readonly #options: ManagedSessionCoreOptions;
  readonly #preparer = new SessionSyncPreparer();
  readonly #receipts = new Map<string, Receipt>();
  readonly #queue: QueuedTurn[] = [];
  readonly #deliveries = new Map<string, QueueEvent>();
  readonly #interactions = new Map<string, PendingInteraction>();

  #host: BotManagedSessionCallbacks | null = null;
  #source: RecoverableSessionSource | null = null;
  #entries: RemoteSessionEntry[] = [];
  #hydrating: Promise<void> | null = null;
  #hydrated = false;

  #toolStore: ToolContentStore | undefined;
  #toolCapture: ToolContentCapture | undefined;
  #toolHostId = "local";

  #activeTurn: ActiveTurnState | null = null;
  #turnEpoch = 0;
  #contextUsage: RuntimeMetadata["contextUsage"] = undefined;
  #activity: ActivityEvent = { type: "execution.activity", retry: "unavailable", compaction: "unavailable" };
  #tasks: TasksEvent["tasks"] = { availability: "unavailable", items: [], truncated: false };
  #closed = false;

  readonly toolContents: ToolContentReader = {
    read: async (owner, request, signal) => {
      if (!this.#toolCapture || !this.#toolCapture.has(request.locator)) {
        throw new ToolContentReadError("content_unavailable");
      }
      return this.#toolCapture.read(owner, request, signal);
    },
    cancel: async (owner, readId) => {
      await this.#toolStore?.cancel(owner, readId);
    },
  };

  constructor(options: ManagedSessionCoreOptions) {
    this.#options = options;
  }

  get publicRuntimeId(): string {
    return this.#options.publicRuntimeId;
  }

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#toolStore = store;
    this.#toolHostId = hostId;
    if (this.#options.profile().features.toolContentOnDemand) this.#toolCapture ??= new ToolContentCapture(store);
  }

  attachHost(callbacks: BotManagedSessionCallbacks): void {
    this.#host = callbacks;
    this.#source = new RecoverableSessionSource(
      this.#options.publicRuntimeId,
      (event) => this.#emit(event),
      { coalesceMs: 40 },
    );
    void this.hydrate().then(() => {
      if (!this.#closed) {
        this.publishMetadata();
      }
    });
  }

  async hydrate(): Promise<void> {
    await this.#hydrateStandby();
    if (!this.#closed) {
      this.#reconcileSource();
    }
  }

  detachHost(): void {
    for (const pending of this.#interactions.values()) {
      clearTimeout(pending.timer);
      void Promise.resolve(pending.resolve({ kind: "cancel" })).catch(() => undefined);
    }
    this.#interactions.clear();
    this.#host = null;
    this.#source = null;
    this.#hydrated = false;
    this.#hydrating = null;
    this.#entries = [];
    this.#receipts.clear();
    this.#deliveries.clear();
  }

  isRunning(): boolean {
    return this.#activeTurn !== null;
  }

  hasPendingInteractions(): boolean {
    return this.#interactions.size > 0;
  }

  entries(): readonly RemoteSessionEntry[] {
    return this.#entries;
  }

  metadata(): RuntimeMetadata {
    const status: RuntimeMetadata["status"] =
      this.#interactions.size > 0
        ? "waiting_local_interaction"
        : this.#activeTurn !== null
          ? "running"
          : "idle";
    const raw = this.#options.buildMetadata({
      status,
      sessionLeafId: this.#entries.at(-1)?.entryId ?? null,
      contextUsage: this.#contextUsage,
    });
    return applySessionMetadataPolicy(raw, this.#options.profile());
  }

  publishMetadata(): void {
    if (this.#closed) return;
    this.#host?.onMetadataChange(this.metadata());
  }

  async readSessionEntry(entryId: string): Promise<RemoteSessionEntry | undefined> {
    await this.#hydrateStandby();
    return this.#source?.entry(entryId) ?? this.#entries.find((e) => e.entryId === entryId);
  }

  announce(): void {
    if (this.#closed) return;
    this.emitCapabilities();
    this.#emit({
      type: "delivery.snapshot",
      items: [...this.#deliveries.values()].map(({ queueId, text, delivery, state, error }) => ({
        queueId,
        text,
        delivery,
        state,
        ...(error ? { error } : {}),
      })),
      complete: true,
    });
    this.syncNotifications();
    this.#emit(structuredClone(this.#activity));
    if (this.#tasks.availability !== "unavailable" || this.#tasks.items.length > 0) {
      this.#emit({ type: "execution.tasks", tasks: this.#tasks });
    }
  }

  syncNotifications(): void {
    if (this.#closed) return;
    this.#emit({
      type: "interaction.snapshot",
      requests: [...this.#interactions.values()].map((item) => item.request),
    });
  }

  emitCapabilities(): void {
    if (this.#closed) return;
    const raw = this.#options.buildSlashCommands();
    const commands = applySessionCapabilitiesPolicy(raw, this.#options.profile());
    this.#emit({ type: "runtime.capabilities", capabilities: { commands } });
  }

  appendNotice(message: ChatMessage): void {
    if (this.#closed) return;
    if (this.#entries.some((e) => (e.data.message as ChatMessage | undefined)?.messageId === message.messageId)) return;
    const entryId = appendEntry(this.#entries, message);
    this.#source?.reconcile(this.#entries, entryId, [{ entryId, messageId: message.messageId }]);
    this.#source?.flushPending();
    this.publishMetadata();
  }

  setContextUsage(usage: { tokens: number; contextWindow: number } | undefined): void {
    if (this.#closed) return;
    let next: RuntimeMetadata["contextUsage"] = undefined;
    if (usage && Number.isFinite(usage.tokens) && Number.isFinite(usage.contextWindow) && usage.contextWindow > 0) {
      const tokens = Math.max(0, Math.round(usage.tokens));
      const contextWindow = Math.max(1, Math.round(usage.contextWindow));
      const percent = Math.min(100, Math.max(0, (tokens / contextWindow) * 100));
      next = { tokens, contextWindow, percent };
    }
    if (
      next?.tokens === this.#contextUsage?.tokens &&
      next?.contextWindow === this.#contextUsage?.contextWindow &&
      next?.percent === this.#contextUsage?.percent
    ) {
      return;
    }
    this.#contextUsage = next;
    this.publishMetadata();
  }

  setActivity(patch: { compaction?: ActivityEvent["compaction"]; retry?: ActivityEvent["retry"] }): void {
    if (this.#closed) return;
    const next: ActivityEvent = {
      type: "execution.activity",
      compaction: patch.compaction !== undefined ? patch.compaction : this.#activity.compaction,
      retry: patch.retry !== undefined ? patch.retry : this.#activity.retry,
    };
    if (JSON.stringify(next) === JSON.stringify(this.#activity)) return;
    this.#activity = next;
    this.#emit(structuredClone(next));
  }

  setTasks(tasks: TasksEvent["tasks"]): void {
    if (this.#closed) return;
    this.#tasks = tasks;
    this.#emit({ type: "execution.tasks", tasks });
  }

  addInteraction(
    request: ManagedInteractionDraft,
    onRespond: (response: InteractionResponse) => Promise<boolean> | boolean,
  ): string {
    const expiresAt = request.expiresAt ?? Date.now() + DEFAULT_INTERACTION_TTL_MS;
    const fullRequest = {
      ...request,
      runtimeId: this.#options.publicRuntimeId,
      expiresAt,
    } as InteractionRequest;
    const ttl = Math.max(1_000, expiresAt - Date.now());
    const timer = setTimeout(() => {
      this.#cancelInteraction(fullRequest.requestId, "timeout");
    }, ttl);
    timer.unref();
    this.#interactions.set(fullRequest.requestId, {
      request: fullRequest,
      resolve: onRespond,
      timer,
    });
    this.#emit({ type: "interaction.requested", request: fullRequest });
    this.publishMetadata();
    this.#host?.onStateChanged?.();
    return fullRequest.requestId;
  }

  cancelInteraction(requestId: string, source: "local" | "remote" = "local"): void {
    const pending = this.#interactions.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#interactions.delete(requestId);
    this.#emit({ type: "interaction.resolved", requestId, source });
    this.syncNotifications();
    this.publishMetadata();
    this.#host?.onStateChanged?.();
  }

  clearInteractions(reason: "cancelled" | "disconnected" | "owner_closed"): void {
    for (const requestId of [...this.#interactions.keys()]) {
      this.#cancelInteraction(requestId, reason);
    }
  }

  #cancelInteraction(requestId: string, reason: "timeout" | "cancelled" | "disconnected" | "owner_closed"): void {
    const pending = this.#interactions.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#interactions.delete(requestId);
    void Promise.resolve(pending.resolve({ kind: "cancel" })).catch(() => undefined);
    this.#emit({ type: "interaction.cancelled", requestId, reason });
    this.syncNotifications();
    this.publishMetadata();
    this.#host?.onStateChanged?.();
  }

  dispatchCommand(commandId: string, command: RuntimeCommand): CommandDispatch {
    if (this.#closed) return "offline";

    const custom = this.#options.handleCustomCommand?.(commandId, command);
    if (custom !== undefined) return custom;

    switch (command.type) {
      case "session.sync": {
        if (command.sessionId !== this.#options.publicRuntimeId) {
          this.emitCommandResult(commandId, "failure", "session_mismatch");
          return "handled";
        }
        const emitSync = () => {
          if (this.#closed) return;
          this.#source?.flushPending();
          const published = this.#source?.published();
          this.#emit(
            this.#preparer.select({
              entries: this.#entries,
              sessionId: this.#options.publicRuntimeId,
              leafId: this.#entries.at(-1)?.entryId ?? null,
              request: command,
              ...(published ? { source: published } : {}),
            }),
          );
          this.announce();
          this.emitCommandResult(commandId, "success");
        };
        if (this.#hydrated) {
          emitSync();
        } else {
          void this.hydrate().then(() => emitSync());
        }
        return "handled";
      }

      case "user_message.cancel": {
        const idx = this.#queue.findIndex((item) => item.id === command.messageId);
        const removed = idx < 0 ? undefined : this.#queue.splice(idx, 1)[0];
        if (!removed) {
          this.emitCommandResult(commandId, "not_cancelable");
          return "handled";
        }
        const receipt = this.#receipts.get(removed.id);
        if (receipt) receipt.status = "cancelled";
        this.#recordDelivery(removed, "cancelled");
        removed.settle({ ok: false, outcome: "aborted", text: "" });
        this.emitCommandResult(commandId, "cancelled");
        return "handled";
      }

      case "stop": {
        if (!this.#activeTurn) {
          this.emitCommandResult(commandId, "not_cancelable");
          return "handled";
        }
        this.#activeTurn.stopping = true;
        this.#activeTurn.stops.add(commandId);
        this.emitCommandResult(commandId, "pending");
        void this.#options.abortTurn().catch(() => undefined);
        return "handled";
      }

      case "interaction.respond": {
        const pending = this.#interactions.get(command.requestId);
        if (!pending) {
          this.emitCommandResult(commandId, "failure", "interaction_not_found");
          return "handled";
        }
        clearTimeout(pending.timer);
        this.#interactions.delete(command.requestId);
        void Promise.resolve(pending.resolve(command.response))
          .then((accepted) => {
            if (!accepted) {
              this.emitCommandResult(commandId, "failure", "interaction_not_found");
              return;
            }
            this.#emit({ type: "interaction.resolved", requestId: command.requestId, source: "remote" });
            this.syncNotifications();
            this.publishMetadata();
            this.#host?.onStateChanged?.();
            this.emitCommandResult(commandId, "success");
          })
          .catch(() => {
            this.emitCommandResult(commandId, "failure", "interaction_failed");
          });
        return "handled";
      }

      default:
        return "unsupported";
    }
  }

  submitPrompt(request: ManagedSessionPromptRequest): Promise<ManagedSessionTurnOutcome> {
    if (this.#closed) {
      if (request.commandId) this.emitCommandResult(request.commandId, "failure", "engine_closed");
      return Promise.resolve({ ok: false, outcome: "error", text: "", errorMessage: "engine_closed" });
    }
    const visibleText = (request.displayText || request.promptText).trim();
    const userId = request.messageId ?? randomUUID();
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([visibleText, request.attachments ?? [], request.delivery ?? null]))
      .digest("base64url");

    const previous = this.#receipts.get(userId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        if (request.commandId) this.emitCommandResult(request.commandId, "message_id_conflict");
        return Promise.resolve({ ok: false, outcome: "error", text: "", errorMessage: "message_id_conflict" });
      }
      const delivery = this.#deliveries.get(userId);
      if (delivery?.state === "accepted") {
        this.#emit(delivery);
        if (request.commandId) this.emitCommandResult(request.commandId, "success");
        return Promise.resolve({ ok: true, outcome: "completed", text: "" });
      }
      if (previous.status === "pending" && this.#activeTurn?.userId === userId && request.commandId) {
        this.#activeTurn.commands.add(request.commandId);
      }
      if (request.commandId) {
        this.emitCommandResult(request.commandId, previous.status === "success" ? "already_delivered" : previous.status);
      }
      return Promise.resolve({
        ok: previous.status === "success",
        outcome: previous.status === "cancelled" ? "aborted" : previous.status === "success" ? "completed" : "error",
        text: "",
      });
    }

    if (!request.delivery && (this.#activeTurn || this.#queue.length > 0)) {
      if (request.commandId) this.emitCommandResult(request.commandId, "failure", "runtime_busy");
      return Promise.resolve({ ok: false, outcome: "error", text: "", errorMessage: "runtime_busy" });
    }

    this.#receipts.set(userId, { fingerprint, status: "pending" });
    if (this.#receipts.size > 1024) {
      const oldest = this.#receipts.keys().next().value;
      if (oldest) this.#receipts.delete(oldest);
    }

    return new Promise<ManagedSessionTurnOutcome>((resolve) => {
      let settled = false;
      const settle = (outcome: ManagedSessionTurnOutcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };

      if (request.delivery && (this.#activeTurn || this.#queue.length > 0)) {
        if (request.delivery === "steer" && this.#activeTurn && this.#options.steerInFlight) {
          void this.#runSteerInFlight(userId, request, settle);
          return;
        }
        this.#enqueueTurn(userId, request, request.delivery, settle);
        return;
      }

      const turn = this.#createActiveTurn(userId, request, settle);
      this.#activeTurn = turn;
      void this.#runTurn(turn);
    });
  }

  async #runSteerInFlight(
    userId: string,
    request: ManagedSessionPromptRequest,
    settle: (outcome: ManagedSessionTurnOutcome) => void,
  ): Promise<void> {
    const epoch = this.#turnEpoch;
    let effectiveRequest: ManagedSessionPromptRequest = request;
    try {
      if (request.prepare) {
        const prepared = await request.prepare();
        if (this.#closed || this.#turnEpoch !== epoch) {
          if (request.commandId && !this.#closed) this.emitCommandResult(request.commandId, "cancelled");
          settle({ ok: false, outcome: "aborted", text: "" });
          return;
        }
        if (prepared.ok === false) {
          const receipt = this.#receipts.get(userId);
          if (receipt) receipt.status = "failure";
          const errMsg = prepared.errorMessage ?? "Bot 当前已停用";
          if (request.commandId) this.emitCommandResult(request.commandId, "failure", errMsg);
          settle({ ok: false, outcome: "error", text: "", errorMessage: errMsg });
          return;
        }
        effectiveRequest = {
          ...request,
          promptText: prepared.promptText,
          ...(prepared.images && prepared.images.length > 0 ? { images: prepared.images } : {}),
          prepare: async () => ({
            ok: true,
            promptText: prepared.promptText,
            ...(prepared.images && prepared.images.length > 0 ? { images: prepared.images } : {}),
            ...(prepared.runInScope ? { runInScope: prepared.runInScope } : {}),
          }),
        };
      }
      if (this.#activeTurn && this.#options.steerInFlight) {
        const turn = this.#activeTurn;
        const injected = await this.#options.steerInFlight(effectiveRequest);
        if (this.#closed || this.#turnEpoch !== epoch) {
          if (request.commandId && !this.#closed) this.emitCommandResult(request.commandId, "cancelled");
          settle({ ok: false, outcome: "aborted", text: "" });
          return;
        }
        if (injected) {
          const receipt = this.#receipts.get(userId);
          if (receipt) receipt.status = "success";
          if (!request.silentUserBubble) {
            const steerMsg: ChatMessage = {
              messageId: userId,
              ...(request.messageId ? { clientMessageId: request.messageId } : {}),
              role: "user",
              content: [{ type: "text", text: request.displayText || request.promptText }],
              timestamp: Date.now(),
            };
            const record = { role: "user" as const, text: request.displayText || request.promptText, timestamp: steerMsg.timestamp };
            if (this.#activeTurn === turn) turn.steered.push(record);
            else void this.#options.transcript.appendMany?.([record]).catch(() => undefined);
            const entryId = appendEntry(this.#entries, steerMsg);
            this.#emit({ type: "message.finished", message: steerMsg });
            this.#source?.reconcile(this.#entries, entryId, [{ entryId, messageId: steerMsg.messageId }]);
            this.#source?.flushPending();
          }
          if (request.commandId) this.emitCommandResult(request.commandId, "success");
          settle({ ok: true, outcome: "completed", text: "" });
          return;
        }
      }
    } catch {
      if (this.#closed || this.#turnEpoch !== epoch) {
        if (request.commandId && !this.#closed) this.emitCommandResult(request.commandId, "cancelled");
        settle({ ok: false, outcome: "aborted", text: "" });
        return;
      }
    }
    if (this.#closed || this.#turnEpoch !== epoch) {
      if (request.commandId && !this.#closed) this.emitCommandResult(request.commandId, "cancelled");
      settle({ ok: false, outcome: "aborted", text: "" });
      return;
    }
    if (!this.#activeTurn && this.#queue.length === 0) {
      const turn = this.#createActiveTurn(userId, effectiveRequest, settle);
      this.#activeTurn = turn;
      void this.#runTurn(turn);
      return;
    }
    this.#enqueueTurn(userId, effectiveRequest, "steer", settle);
  }

  #createActiveTurn(
    userId: string,
    request: ManagedSessionPromptRequest,
    settle: (outcome: ManagedSessionTurnOutcome) => void,
    queued?: QueuedTurn,
  ): ActiveTurnState {
    const startedAt = Date.now();
    const userMessage: ChatMessage | undefined = request.silentUserBubble
      ? undefined
      : {
          messageId: userId,
          ...(request.messageId ? { clientMessageId: request.messageId } : {}),
          role: "user",
          content: [{ type: "text", text: request.displayText || request.promptText }],
          timestamp: startedAt,
        };
    return {
      epoch: this.#turnEpoch,
      subTurnId: randomUUID(),
      userId,
      startedAt,
      subTurnStartedAt: startedAt,
      startedEmitted: false,
      request,
      ...(userMessage ? { userMessage } : {}),
      assistantText: "",
      background: request.silentUserBubble === true && this.#options.profile().role === "bot_foreman",
      steered: [],
      subTurnPersisted: [],
      hasCommittedSubTurn: false,
      delivered: false,
      syntheticErrorReply: false,
      tools: new Map(),
      commands: new Set(request.commandId ? [request.commandId] : []),
      stops: new Set(),
      stopping: false,
      ...(queued ? { queued } : {}),
      settle,
    };
  }

  #enqueueTurn(
    userId: string,
    request: ManagedSessionPromptRequest,
    delivery: "followUp" | "steer",
    settle: (outcome: ManagedSessionTurnOutcome) => void,
  ): void {
    const item: QueuedTurn = { id: userId, request, delivery, settle };
    if (delivery === "steer") {
      if (this.#activeTurn) this.#activeTurn.stopping = true;
      void this.#options.abortTurn().catch(() => undefined);
      this.#queue.unshift(item);
    } else {
      this.#queue.push(item);
    }
    if (!request.silentUserBubble) this.#recordDelivery(item, "accepted");
    if (request.commandId) this.emitCommandResult(request.commandId, "success");
  }

  async #runTurn(turn: ActiveTurnState): Promise<void> {
    const { request, queued, settle } = turn;
    if (!this.#hydrated) {
      await this.hydrate();
    }
    if (this.#closed || this.#activeTurn !== turn || turn.epoch !== this.#turnEpoch) {
      if (!this.#closed) {
        for (const cmdId of turn.commands) this.emitCommandResult(cmdId, "cancelled");
        for (const stopId of turn.stops) this.emitCommandResult(stopId, "success");
      }
      settle({ ok: false, outcome: "aborted", text: "" });
      return;
    }

    if (turn.stopping) {
      const receipt = this.#receipts.get(turn.userId);
      if (receipt) receipt.status = "cancelled";
      if (queued && !request.silentUserBubble) this.#recordDelivery(queued, "cancelled");
      for (const cmdId of turn.commands) this.emitCommandResult(cmdId, "cancelled");
      for (const stopId of turn.stops) this.emitCommandResult(stopId, "success");
      this.#activeTurn = null;
      this.publishMetadata();
      this.#host?.onStateChanged?.();
      settle({ ok: false, outcome: "aborted", text: "" });
      this.#scheduleNextQueuedTurn();
      return;
    }

    if (request.commandId) this.emitCommandResult(request.commandId, "pending");
    if (turn.userMessage) this.#upsertLive(turn.userMessage);
    const startedEv: RuntimeEvent = { type: "turn.started", turnId: turn.subTurnId, startedAt: turn.startedAt };
    turn.startedEmitted = true;
    this.#source?.observe(startedEv);
    this.#source?.flushPending();
    this.#emit(startedEv);
    this.publishMetadata();
    this.#host?.onStateChanged?.();

    const driver: ManagedSessionTurnDriver = {
      appendText: (delta) => {
        if (this.#activeTurn !== turn || turn.epoch !== this.#turnEpoch || !delta) return;
        if (turn.separateParagraph && (turn.assistant || (turn.background && turn.assistantText)) && !delta.startsWith("\n")) delta = "\n\n" + delta;
        turn.separateParagraph = false;
        turn.assistantText += delta;
        this.#appendAssistantChunk(turn, "text", delta);
      },
      appendThinking: (delta) => {
        if (this.#activeTurn !== turn || turn.epoch !== this.#turnEpoch || !delta) return;
        this.#appendAssistantChunk(turn, "thinking", delta);
      },
      beginTool: (toolCallId, toolName, args) => {
        if (this.#activeTurn !== turn || turn.epoch !== this.#turnEpoch) return;
        this.#beginTool(turn, toolCallId, toolName, args);
      },
      finishTool: (toolCallId, toolName, resultText, isError) => {
        if (this.#activeTurn !== turn || turn.epoch !== this.#turnEpoch) return;
        this.#finishTool(turn, toolCallId, toolName, resultText, isError);
      },
      turnBoundary: (endedAt) => {
        if (this.#activeTurn !== turn || turn.epoch !== this.#turnEpoch) return;
        if (!turn.background) this.#commitSegment(turn, endedAt);
      },
      setContextUsage: (usage) => {
        if (turn.epoch !== this.#turnEpoch) return;
        this.setContextUsage(usage);
      },
      setActivity: (patch) => {
        if (turn.epoch !== this.#turnEpoch) return;
        this.setActivity(patch);
      },
      setTasks: (tasks) => {
        if (turn.epoch !== this.#turnEpoch) return;
        this.setTasks(tasks);
      },
      addInteraction: (req, onRespond) => this.addInteraction(req, onRespond),
      cancelInteraction: (reqId, src) => this.cancelInteraction(reqId, src),
    };

    let outcome: ManagedSessionTurnOutcome;
    try {
      const prepared = request.prepare ? await request.prepare() : undefined;
      if (turn.stopping || this.#closed || this.#activeTurn !== turn || turn.epoch !== this.#turnEpoch) {
        outcome = { ok: false, outcome: "aborted", text: turn.assistantText };
      } else if (prepared?.ok === false) {
        outcome = {
          ok: false,
          outcome: "error",
          text: turn.assistantText,
          errorMessage: prepared.errorMessage ?? "Bot 当前已停用",
        };
      } else {
        if (queued && !request.silentUserBubble) {
          turn.delivered = true;
          this.#recordDelivery(queued, "delivered");
        }
        const effectiveRequest: ManagedSessionPromptRequest = prepared
          ? {
              ...request,
              promptText: prepared.promptText,
              ...(prepared.images && prepared.images.length > 0 ? { images: prepared.images } : {}),
            }
          : request;
        const runEngine = () => this.#options.executeTurn(effectiveRequest, driver);
        if (prepared?.runInScope) {
          outcome = await prepared.runInScope(runEngine, () => request.onTurnStart?.());
        } else {
          request.onTurnStart?.();
          outcome = await runEngine();
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const isAbort =
        turn.stopping ||
        (error instanceof Error && error.name === "AbortError") ||
        /\b(aborted|cancelled|canceled|session_reset|engine_closed)\b/i.test(detail);
      outcome = isAbort
        ? { ok: false, outcome: "aborted", text: turn.assistantText }
        : { ok: false, outcome: "error", text: turn.assistantText, errorMessage: detail };
    }

    if (this.#activeTurn !== turn || turn.epoch !== this.#turnEpoch) {
      settle(outcome);
      return;
    }

    if (turn.background) {
      const silentOutcome = outcome.text.trim().length > 0 && normalizeBackgroundAssistantText(outcome.text) === null;
      const text = outcome.ok && !silentOutcome ? normalizeBackgroundAssistantText(turn.assistantText || outcome.text) : null;
      turn.assistantText = text ?? "";
      outcome = { ...outcome, text: turn.assistantText };
      if (text) {
        const nextAssistantId = (): string => {
          if (turn.request.silentUserBubble && !turn.silentTurnBoundaryTagged) {
            turn.silentTurnBoundaryTagged = true;
            return `bot-turn:${randomUUID()}`;
          }
          return randomUUID();
        };
        if (this.#options.profile().features.wireSegmentation) {
          for (const part of segmentAssistantText(undefined, "text", text)) {
            if (part.start && turn.assistant) this.#commitMessage(turn, turn.assistant);
            turn.assistant = { messageId: nextAssistantId(), role: "assistant", timestamp: Date.now(), content: part.content };
          }
        } else {
          turn.assistant = { messageId: nextAssistantId(), role: "assistant", timestamp: Date.now(), content: [{ type: "text", text }] };
        }
      }
    } else if (
      outcome.outcome === "completed" &&
      !turn.assistant &&
      turn.subTurnPersisted.length === 0 &&
      !turn.hasCommittedSubTurn &&
      outcome.text.trim()
    ) {
      turn.assistantText = outcome.text;
      this.#appendAssistantChunk(turn, "text", outcome.text);
    } else if (
      outcome.outcome === "error" &&
      !request.silentUserBubble &&
      !turn.assistant &&
      turn.subTurnPersisted.length === 0 &&
      !turn.stopping
    ) {
      turn.syntheticErrorReply = true;
      const fallback = `模型调用未能完成：${outcome.errorMessage || "未知错误"}`;
      this.#appendAssistantChunk(turn, "text", fallback);
    }

    const receiptStatus: Receipt["status"] =
      outcome.outcome === "aborted" || turn.stopping
        ? "cancelled"
        : outcome.ok
          ? "success"
          : "failure";

    this.#finishActiveTurn(turn, receiptStatus, outcome);
  }

  #appendAssistantChunk(turn: ActiveTurnState, type: "text" | "thinking", delta: string): void {
    if (turn.background) return;
    const { wireSegmentation: wireSegEnabled, thinkingBlocks } = this.#options.profile().features;
    if (type === "thinking" && !thinkingBlocks) return;
    const nextLiveAssistantId = (): string => {
      if (turn.request.silentUserBubble && !turn.silentTurnBoundaryTagged) {
        turn.silentTurnBoundaryTagged = true;
        return `bot-turn:${randomUUID()}`;
      }
      return randomUUID();
    };
    if (!wireSegEnabled) {
      if (!turn.assistant) {
        turn.assistant = { messageId: nextLiveAssistantId(), role: "assistant", content: [], timestamp: Date.now() };
        this.#emit({ type: "message.started", message: { ...turn.assistant, content: [] } });
      }
      const last = turn.assistant.content.at(-1);
      let idx: number;
      if (last?.type === type) {
        last.text += delta;
        idx = turn.assistant.content.length - 1;
      } else {
        turn.assistant.content.push({ type, text: delta });
        idx = turn.assistant.content.length - 1;
      }
      this.#emit({
        type: "message.delta",
        messageId: turn.assistant.messageId,
        contentType: type,
        contentIndex: idx,
        delta,
      });
      this.#upsertLive(turn.assistant);
      return;
    }

    for (const part of segmentAssistantText(turn.assistant, type, delta)) {
      if (part.start) {
        if (turn.assistant) {
          this.#commitMessage(turn, turn.assistant);
          this.#source?.discardLiveMessage(turn.assistant.messageId);
        }
        turn.assistant = {
          messageId: nextLiveAssistantId(),
          role: "assistant",
          content: part.content,
          timestamp: Date.now(),
        };
        this.#emit({ type: "message.started", message: { ...turn.assistant, content: [] } });
      } else if (turn.assistant) {
        turn.assistant.content = part.content;
      }
      if (turn.assistant) {
        const contentIndex = turn.assistant.content.length - 1;
        this.#emit({
          type: "message.delta",
          messageId: turn.assistant.messageId,
          contentType: type,
          contentIndex,
          delta: part.delta,
        });
        this.#upsertLive(turn.assistant);
      }
    }
  }

  #toolLocator(wireId: string, part: ToolContentLocator["part"]): ToolContentLocator {
    return {
      projectionVersion: 1,
      tool: {
        agent: {
          hostId: this.#toolHostId,
          agentKind: this.#options.agentKind,
          sessionId: this.#options.publicRuntimeId,
        },
        toolCallId: wireId,
      },
      part,
    };
  }

  #beginTool(turn: ActiveTurnState, toolCallId: string, toolName: string, args?: Record<string, unknown>): void {
    if (!this.#options.profile().features.toolCalls) {
      turn.separateParagraph = !!turn.assistantText && !turn.assistantText.endsWith("\n");
      return;
    }
    const prev = turn.tools.get(toolCallId);
    if (prev?.phase === "finished") return;
    if (!prev && turn.assistant) {
      const assistant = turn.assistant;
      delete turn.assistant;
      this.#commitMessage(turn, assistant);
      this.#source?.discardLiveMessage(assistant.messageId);
      this.#source?.flushPending();
    }
    const wireId =
      prev?.tool.toolCallId ??
      `bot-tool:${createHash("sha256")
        .update(JSON.stringify([this.#options.publicRuntimeId, turn.subTurnId, toolCallId]))
        .digest("hex")
        .slice(0, 32)}`;
    const inputSummary = formatToolInputSummary(toolName, args) ?? prev?.inputSummary?.text;
    const contents: NonNullable<ToolSummary["contents"]> = [...(prev?.contents ?? [])];
    if (this.#toolCapture && this.#options.profile().features.toolContentOnDemand && args !== undefined) {
      const inputJson = JSON.stringify(args, null, 2);
      if (inputJson && inputJson !== "{}") {
        this.#toolCapture.replace(this.#toolLocator(wireId, "arguments"), "json", inputJson, true);
        if (!contents.some((c) => c.part === "arguments")) {
          contents.push({ part: "arguments", format: "json", availability: "readable", readCapability: "whole-source" });
        }
      }
    }
    const summary = createToolSummary({
      tool: {
        agent: {
          hostId: this.#toolHostId,
          agentKind: this.#options.agentKind,
          sessionId: this.#options.publicRuntimeId,
        },
        toolCallId: wireId,
      },
      toolName: toolName || prev?.toolName || "bot_tool",
      phase: "running",
      turnId: prev?.turnId ?? turn.subTurnId,
      order: prev?.order ?? turn.tools.size,
      contents,
      ...(inputSummary ? { inputSummary } : {}),
    });
    turn.tools.set(toolCallId, summary);
    this.#source?.upsertMessage({
      message: { messageId: wireId, role: "tool", timestamp: Date.now(), content: [], toolSummary: summary },
      finished: false,
      contentComplete: false,
    });
  }

  #finishTool(
    turn: ActiveTurnState,
    toolCallId: string,
    toolName: string,
    resultText: string | undefined,
    isError: boolean,
  ): void {
    if (!this.#options.profile().features.toolCalls) return;
    const prev = turn.tools.get(toolCallId);
    if (prev?.phase === "finished") return;
    if (!prev && turn.assistant) {
      const assistant = turn.assistant;
      delete turn.assistant;
      this.#commitMessage(turn, assistant);
      this.#source?.discardLiveMessage(assistant.messageId);
    }
    const wireId =
      prev?.tool.toolCallId ??
      `bot-tool:${createHash("sha256")
        .update(JSON.stringify([this.#options.publicRuntimeId, turn.subTurnId, toolCallId]))
        .digest("hex")
        .slice(0, 32)}`;
    const contents: NonNullable<ToolSummary["contents"]> = [...(prev?.contents ?? [])];
    if (
      this.#toolCapture &&
      this.#options.profile().features.toolContentOnDemand &&
      typeof resultText === "string" &&
      resultText.length > 0
    ) {
      this.#toolCapture.replace(this.#toolLocator(wireId, "output"), "text", resultText, true);
      if (!contents.some((c) => c.part === "output")) {
        contents.push({ part: "output", format: "text", availability: "readable", readCapability: "whole-source" });
      }
    }
    const conciseResult = resultText?.replace(/\s+/g, " ").trim().slice(0, 220);
    const summary = createToolSummary({
      tool: {
        agent: {
          hostId: this.#toolHostId,
          agentKind: this.#options.agentKind,
          sessionId: this.#options.publicRuntimeId,
        },
        toolCallId: wireId,
      },
      toolName: toolName || prev?.toolName || "bot_tool",
      phase: "finished",
      turnId: turn.subTurnId,
      order: prev?.order ?? turn.tools.size,
      contents,
      isError,
      ...(prev?.inputSummary?.text ? { inputSummary: prev.inputSummary.text } : {}),
      ...(conciseResult ? (isError ? { errorSummary: conciseResult } : { resultSummary: conciseResult }) : {}),
    });
    turn.tools.set(toolCallId, summary);
    const toolMsg: ChatMessage = {
      messageId: wireId,
      role: "tool",
      timestamp: Date.now(),
      content: [],
      toolSummary: summary,
    };
    this.#commitMessage(turn, toolMsg);
    this.#source?.discardLiveMessage(wireId);
    this.#source?.flushPending();
  }

  #commitMessage(turn: ActiveTurnState, message: ChatMessage): void {
    if (turn.userMessage && turn.subTurnPersisted.length === 0 && message !== turn.userMessage) {
      const userEntryId = appendEntry(this.#entries, turn.userMessage);
      turn.subTurnPersisted.push({ messageId: turn.userMessage.messageId, entryId: userEntryId });
      this.#emit({ type: "message.finished", message: turn.userMessage });
      this.#source?.discardLiveMessage(turn.userMessage.messageId);
      delete turn.userMessage;
    }
    const entryId = appendEntry(this.#entries, message);
    turn.subTurnPersisted.push({ messageId: message.messageId, entryId });
    if (message === turn.userMessage) {
      delete turn.userMessage;
    }
    if (message.role !== "tool") {
      this.#emit({ type: "message.finished", message });
    }
    this.#source?.reconcile(this.#entries, this.#entries.at(-1)?.entryId ?? null, turn.subTurnPersisted);
  }

  #commitSegment(turn: ActiveTurnState, endedAt = Date.now()): void {
    // Close the current model/tool sub-turn with outcome="unknown" and open a fresh sub-turn
    // without completing the prompt or draining its queue (matching Pi adapter semantics).
    if (turn.userMessage) {
      this.#commitMessage(turn, turn.userMessage);
    }
    if (turn.assistant && turn.assistant.content.length > 0) {
      const assistant = turn.assistant;
      delete turn.assistant;
      this.#commitMessage(turn, assistant);
      this.#source?.discardLiveMessage(assistant.messageId);
    }

    const persisted = [...turn.subTurnPersisted];
    const finishedEvent: RuntimeEvent = {
      type: "turn.finished",
      turnId: turn.subTurnId,
      startedAt: turn.subTurnStartedAt,
      durationMs: Math.max(0, endedAt - turn.subTurnStartedAt),
      outcome: "unknown",
      persistedMessages: persisted,
    };

    this.#source?.transaction(() => {
      this.#source!.observe(finishedEvent);
      for (const summary of turn.tools.values()) {
        this.#source!.discardLiveMessage(summary.tool.toolCallId);
      }
      this.#source!.reconcile(this.#entries, this.#entries.at(-1)?.entryId ?? null, persisted);
    });
    this.#source?.flushPending();
    this.#emit(finishedEvent);

    if (persisted.length > 0) {
      turn.hasCommittedSubTurn = true;
    }

    turn.subTurnId = randomUUID();
    turn.subTurnStartedAt = endedAt;
    turn.subTurnPersisted = [];
    turn.tools.clear();
    delete turn.assistant;

    const nextStarted: RuntimeEvent = {
      type: "turn.started",
      turnId: turn.subTurnId,
      startedAt: turn.subTurnStartedAt,
    };
    this.#source?.observe(nextStarted);
    this.#source?.flushPending();
    this.#emit(nextStarted);
  }

  #finishActiveTurn(
    turn: ActiveTurnState,
    receiptStatus: Receipt["status"],
    outcome: ManagedSessionTurnOutcome,
  ): void {
    const receipt = this.#receipts.get(turn.userId);
    if (receipt) receipt.status = receiptStatus;

    for (const cmdId of turn.commands) {
      this.emitCommandResult(cmdId, receiptStatus, receiptStatus === "failure" ? outcome.errorMessage : undefined);
    }

    const hasRealAssistantContent =
      (Boolean(turn.assistant && turn.assistant.content.length > 0) && !turn.syntheticErrorReply) ||
      turn.subTurnPersisted.length > 0;
    if (turn.queued && !turn.hasCommittedSubTurn && !turn.request.silentUserBubble && receiptStatus !== "success") {
      if (receiptStatus === "cancelled" && !hasRealAssistantContent) {
        this.#recordDelivery(turn.queued, "cancelled");
      } else if (!turn.delivered) {
        this.#recordDelivery(turn.queued, "rejected");
      }
    }

    const endedAt = Date.now();
    const keepMessages =
      receiptStatus === "success" ||
      Boolean(turn.assistant && turn.assistant.content.length > 0) ||
      turn.subTurnPersisted.length > 0;

    const liveUserToDiscard = turn.userMessage?.messageId;
    const liveAssistantToDiscard = turn.assistant?.messageId;
    const liveToolsToDiscard = [...turn.tools.values()].map((s) => s.tool.toolCallId);

    if (keepMessages) {
      if (turn.userMessage && turn.subTurnPersisted.length === 0) {
        this.#commitMessage(turn, turn.userMessage);
      }
      if (turn.assistant && turn.assistant.content.length > 0) {
        const assistant = turn.assistant;
        delete turn.assistant;
        this.#commitMessage(turn, assistant);
      }
    }

    const finishedEvent: RuntimeEvent = {
      type: "turn.finished",
      turnId: turn.subTurnId,
      startedAt: turn.subTurnStartedAt,
      durationMs: Math.max(0, endedAt - turn.subTurnStartedAt),
      outcome: receiptStatus === "success" ? "completed" : receiptStatus === "cancelled" ? "cancelled" : "failed",
      persistedMessages: turn.subTurnPersisted,
    };

    this.#source?.transaction(() => {
      this.#source!.observe(finishedEvent);
      if (liveUserToDiscard) this.#source!.discardLiveMessage(liveUserToDiscard);
      if (liveAssistantToDiscard) this.#source!.discardLiveMessage(liveAssistantToDiscard);
      for (const toolId of liveToolsToDiscard) this.#source!.discardLiveMessage(toolId);
      this.#source!.reconcile(this.#entries, this.#entries.at(-1)?.entryId ?? null, turn.subTurnPersisted);
    });
    this.#source?.flushPending();
    this.#emit(finishedEvent);

    for (const stopId of turn.stops) {
      this.emitCommandResult(stopId, receiptStatus === "cancelled" ? "success" : "not_cancelable");
    }

    this.#activeTurn = null;
    this.publishMetadata();
    this.#host?.onStateChanged?.();

    // Persist concise mirror for 0-Token standby recovery after Host restart.
    const finalText = (outcome.text || turn.assistantText).trim();
    if (!this.#closed && (finalText || turn.steered.length) && this.#options.transcript.appendMany) {
      const records: BotCoreTranscriptMessage[] = [];
      if (!turn.request.silentUserBubble && turn.request.displayText.trim()) {
        records.push({ role: "user", text: turn.request.displayText, timestamp: turn.startedAt });
      }
      records.push(...turn.steered);
      if (finalText) records.push({ role: "assistant", text: finalText, timestamp: endedAt });
      void this.#options.transcript.appendMany(records).catch(() => undefined);
    }

    turn.settle({ ...outcome, text: outcome.text || turn.assistantText });
    this.#scheduleNextQueuedTurn();
  }

  #scheduleNextQueuedTurn(): void {
    queueMicrotask(() => {
      if (this.#closed || this.#activeTurn) return;
      const next = this.#queue.shift();
      if (next) {
        const nextTurn = this.#createActiveTurn(next.id, next.request, next.settle, next);
        this.#activeTurn = nextTurn;
        void this.#runTurn(nextTurn);
      }
    });
  }

  async stop(): Promise<void> {
    for (const item of this.#queue.splice(0)) {
      const receipt = this.#receipts.get(item.id);
      if (receipt) receipt.status = "failure";
      if (!item.request.silentUserBubble) {
        this.#recordDelivery(item, "rejected", "Bot 会话已重置或离线");
      }
      item.settle({ ok: false, outcome: "aborted", text: "" });
    }
    if (this.#activeTurn) {
      const active = this.#activeTurn;
      active.stopping = true;
      await this.#options.abortTurn().catch(() => undefined);
    }
    this.#source?.flushPending();
  }

  async reset(): Promise<void> {
    this.#turnEpoch += 1;
    this.clearInteractions("cancelled");
    for (const item of this.#queue.splice(0)) {
      const receipt = this.#receipts.get(item.id);
      if (receipt) receipt.status = "failure";
      if (!item.request.silentUserBubble) {
        this.#recordDelivery(item, "rejected", "Bot 会话已重置");
      }
      item.settle({ ok: false, outcome: "aborted", text: "" });
    }
    const active = this.#activeTurn;
    this.#activeTurn = null;
    if (active) {
      active.stopping = true;
      if (active.startedEmitted) {
        const endedAt = Date.now();
        const finishedEvent: RuntimeEvent = {
          type: "turn.finished",
          turnId: active.subTurnId,
          startedAt: active.subTurnStartedAt,
          durationMs: Math.max(0, endedAt - active.subTurnStartedAt),
          outcome: "cancelled",
          persistedMessages: [],
        };
        this.#source?.transaction(() => {
          this.#source!.observe(finishedEvent);
          if (active.userMessage) this.#source!.discardLiveMessage(active.userMessage.messageId);
          if (active.assistant) this.#source!.discardLiveMessage(active.assistant.messageId);
          for (const s of active.tools.values()) this.#source!.discardLiveMessage(s.tool.toolCallId);
        });
        this.#emit(finishedEvent);
      }
      for (const cmdId of active.commands) this.emitCommandResult(cmdId, "cancelled");
      for (const stopId of active.stops) this.emitCommandResult(stopId, "success");
      active.settle({ ok: false, outcome: "aborted", text: active.assistantText });
      await this.#options.abortTurn().catch(() => undefined);
    }
    this.#entries = [];
    this.#hydrated = true;
    this.#receipts.clear();
    this.#deliveries.clear();
    this.#contextUsage = undefined;
    this.#activity = { type: "execution.activity", retry: "unavailable", compaction: "unavailable" };
    this.#tasks = { availability: "unavailable", items: [], truncated: false };
    this.#toolCapture?.invalidate(this.#options.publicRuntimeId);
    await this.#options.transcript.clear?.().catch(() => undefined);
    this.#reconcileSource();
    this.#source?.flushPending();
    if (!this.#closed) {
      this.syncNotifications();
      this.publishMetadata();
      this.announce();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.clearInteractions("owner_closed");
    for (const item of this.#queue.splice(0)) {
      item.settle({ ok: false, outcome: "aborted", text: "" });
    }
    if (this.#activeTurn) {
      const active = this.#activeTurn;
      this.#activeTurn = null;
      active.settle({ ok: false, outcome: "aborted", text: active.assistantText });
    }
    await this.#toolCapture?.dispose().catch(() => undefined);
    this.#toolCapture = undefined;
    this.detachHost();
  }

  emitCommandResult(
    commandId: string,
    status: Receipt["status"] | "not_cancelable" | "message_id_conflict" | "already_delivered",
    error?: string,
  ): void {
    this.#emit({
      type: "command.result",
      commandId,
      status,
      ok: ["pending", "success", "cancelled", "already_delivered"].includes(status),
      ...(error ? { error } : {}),
    });
  }

  #upsertLive(message: ChatMessage): void {
    this.#source?.upsertMessage({
      message: { ...message, content: message.content.map((b) => ({ ...b })) },
      finished: false,
      contentComplete: false,
    });
  }

  #recordDelivery(item: QueuedTurn, state: QueueEvent["state"], error?: string): void {
    const ev: QueueEvent = {
      type: "message.queued",
      queueId: item.id,
      text: (item.request.queueText ?? (item.request.displayText || item.request.promptText)).slice(0, 4096),
      delivery: item.delivery,
      state,
      ...(error ? { error } : {}),
    };
    this.#deliveries.set(item.id, ev);
    if (this.#deliveries.size > 96) {
      const oldest = this.#deliveries.keys().next().value;
      if (oldest) this.#deliveries.delete(oldest);
    }
    this.#emit(ev);
  }

  #emit(event: RuntimeEvent): void {
    if (this.#closed) return;
    if (!shouldForwardSessionEvent(event, this.#options.profile())) return;
    this.#host?.onEvent(event);
  }

  async #hydrateStandby(): Promise<void> {
    if (this.#hydrated) return;
    if (this.#hydrating) return this.#hydrating;
    const task = (async () => {
      const restored = await this.#options.transcript.read();
      const notices = this.#host?.getBotIdentity().notices ?? [];
      const entries = buildSegmentedStandbyEntries(this.#options.botId, restored, notices, this.#options.profile());
      if (this.#entries.length === 0) {
        this.#entries = entries;
      }
      this.#hydrated = true;
    })().finally(() => {
      if (this.#hydrating === task) this.#hydrating = null;
    });
    this.#hydrating = task;
    return task;
  }

  #reconcileSource(): void {
    if (!this.#source) return;
    this.#source.transaction(() => {
      this.#source!.reconcile(this.#entries, this.#entries.at(-1)?.entryId ?? null);
      this.#source!.setAvailability(true, true);
    });
  }
}

export function managedIdentityDefaults(
  host: BotManagedSessionCallbacks | null,
  fallbackHomeDir: string,
): { botName: string; homeDir: string; hostname: string } {
  const id = host?.getBotIdentity();
  return {
    botName: id?.botName ?? "Orbis Bot",
    homeDir: id?.homeDir ?? fallbackHomeDir,
    hostname: id?.hostname ?? localHostname(),
  };
}
