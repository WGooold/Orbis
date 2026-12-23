import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  RecoverableSessionSource,
  SessionSyncPreparer,
  createToolSummary,
  ToolSummarySchema,
  type AgentKey,
  type AgentSessionSummary,
  type ChatMessage,
  type GeminiWebAttach,
  type RemoteContent,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeCommandStatus,
  type RuntimeMetadata,
  type SessionConfigurationCatalog,
  type ToolContentLocator,
  type ToolContentPage,
  type ToolContentReadRequest,
  type ToolSummary,
} from "@orbis/protocol";
import { ToolContentReadError, type ToolContentReader, type ToolContentStore } from "@orbis/runtime-bridge";
import type { AgentActivateContext, AgentActivateTarget, AgentBackend, BackendActivation, CommandDispatch } from "./agent-backend.js";
import type { GeminiMcpToolCallEvent, GeminiWebRuntimeOptions } from "./gemini-web-types.js";
import { GeminiWebBridge, openChromeTab, type GeminiWebBridgeProgress, type GeminiWebBridgeTaskResult, type GeminiWebPassiveTurn } from "./gemini-web-bridge.js";
import { materializeGeminiWebExtension } from "./gemini-web-extension.js";
import { geminiChatIdFromUrl, GeminiWebSessionStore, type GeminiWebSession } from "./gemini-web-store.js";
import type { NativeTranscript } from "./bot-transcript.js";
import { exitViewCapability, matchesViewExit } from "./shared-session-view.js";
import { localHostname } from "./sessions.js";

const MODELS = [
  { value: "auto", label: "Auto" },
  { value: "fast", label: "Fast" },
  { value: "thinking", label: "Thinking" },
  { value: "pro", label: "Pro" },
] as const;
const THINKING = [
  { value: "auto", label: "默认" },
  { value: "standard", label: "标准" },
  { value: "high", label: "深度" },
] as const;
const MAX_TURN_TEXT = 500_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

type Turn = {
  readonly turnId: string;
  readonly commandId: string;
  readonly userMessageId: string;
  readonly clientMessageId?: string | undefined;
  readonly assistantMessageId: string;
  readonly startedAt: number;
  taskId?: string | undefined;
  responseText: string;
  thinkingText: string;
  settled: boolean;
  settling: boolean;
  pendingChatUrl?: string | undefined;
};
type ActiveSession = {
  readonly session: GeminiWebSession;
  readonly source: RecoverableSessionSource;
  readonly preparer: SessionSyncPreparer;
  readonly viewGeneration: string;
  entries: RemoteSessionEntry[];
  turn?: Turn | undefined;
  readonly toolSummaries: Map<string, ToolSummary>;
  toolOrder: number;
};
type ToolProjection = {
  readonly callId: string;
  readonly session: ActiveSession;
  readonly turnId: string;
  readonly messageId: string;
  readonly entryId: string;
  readonly inputText: string;
  readonly argumentLocator: ToolContentLocator;
  readonly outputLocator: ToolContentLocator;
  argumentEpoch?: string | undefined;
  outputEpoch?: string | undefined;
  ready: Promise<void>;
  summary: ToolSummary;
};
type TurnTask = { readonly runtimeId: string; readonly turnId: string };
type JsonRecord = Record<string, unknown>;

function object(value: unknown): value is JsonRecord { return value !== null && typeof value === "object" && !Array.isArray(value); }
function safeStringify(value: unknown): string {
  try { return JSON.stringify(value, null, 2) ?? String(value); } catch { return "[unserializable tool data]"; }
}
function chatUrl(value: string): boolean {
  return geminiChatIdFromUrl(value) !== undefined && value.startsWith("https://gemini.google.com/");
}
function imageMime(path: string): string | undefined {
  const extension = extname(path).toLowerCase();
  const values: Readonly<Record<string, string>> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif" };
  return values[extension];
}
function metadataName(session: GeminiWebSession): string {
  return session.name || session.entries.flatMap(entry => {
    const value = entry.data.message;
    return object(value) && value.role === "user" && Array.isArray(value.content)
      ? value.content.flatMap(block => object(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [])
      : [];
  }).find(Boolean)?.slice(0, 96) || "Gemini Web";
}

export class GeminiWebRuntime implements AgentBackend {
  readonly kind = "geminiWeb" as const;
  readonly pid: number | null = null;
  readonly archivedCatalogSupported = true;
  readonly #options: GeminiWebRuntimeOptions;
  readonly #store: GeminiWebSessionStore;
  readonly #bridge: GeminiWebBridge;
  readonly #active = new Map<string, ActiveSession>();
  readonly #taskSessions = new Map<string, TurnTask>();
  readonly #toolCalls = new Map<string, ToolProjection>();
  readonly #toolOrderBySession = new Map<string, number>();
  #started = false;
  #stopping = false;
  #extensionPath = "";
  #sink: (event: RuntimeEvent, runtimeId: string) => void = () => undefined;
  #toolStore: ToolContentStore | undefined;
  #toolHostId: string;
  #status: GeminiWebAttach = { state: "disabled", reason: "Gemini Web 未启用" };

  onStatusChange?: ((status: GeminiWebAttach) => void) | undefined;
  onCatalogChange?: (() => void) | undefined;
  onMetadataChange?: ((metadata: RuntimeMetadata) => void) | undefined;
  onOffline?: ((metadata: RuntimeMetadata, reason: string) => void) | undefined;
  onReadyChange?: (() => void) | undefined;

  readonly toolContents: ToolContentReader = {
    read: (owner, request, signal) => this.#readToolContent(owner, request, signal),
    cancel: async (owner, readId) => { await this.#toolStore?.cancel(owner, readId); },
  };

  constructor(options: GeminiWebRuntimeOptions) {
    this.#options = options;
    this.#store = new GeminiWebSessionStore(options.stateDir);
    this.#toolHostId = options.hostId?.trim() || localHostname();
    this.#bridge = new GeminiWebBridge({
      stateDir: options.stateDir,
      ...(options.port === undefined ? {} : { port: options.port }),
      onHeartbeat: () => this.#refreshStatus(),
      onProgress: progress => this.#onProgress(progress),
      onPassiveTurn: turn => this.#onPassiveTurn(turn),
    });
  }

  get catalogComplete(): boolean { return this.#started; }
  get extensionPath(): string { return this.#extensionPath; }

  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void { this.#sink = sink; }

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#toolStore = store;
    if (hostId.trim()) this.#toolHostId = hostId;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    await this.#store.initialize();
    await this.#bridge.start();
    this.#extensionPath = await materializeGeminiWebExtension(this.#options.stateDir, {
      serverUrl: this.#bridge.baseUrl,
      token: this.#bridge.token,
      updatedAt: Date.now(),
    });
    this.#started = true;
    this.#stopping = false;
    this.#refreshStatus();
    this.onReadyChange?.();
  }

  async stop(options?: { disableExtension?: boolean }): Promise<void> {
    void options;
    if (!this.#started && !this.#stopping) return;
    this.#stopping = true;
    for (const active of this.#active.values()) {
      if (active.turn && !active.turn.settled && !active.turn.settling) {
        if (active.turn.taskId) this.#bridge.cancelTask(active.turn.taskId);
        this.#settleTurn(active, active.turn, "cancelled", "Host stopped");
      }
    }
    await this.#bridge.stop();
    this.#active.clear();
    this.#taskSessions.clear();
    this.#toolCalls.clear();
    this.#started = false;
    this.#stopping = false;
    this.#refreshStatus();
    this.onReadyChange?.();
  }

  isReady(): boolean { return this.#started && !this.#stopping; }
  canLaunch(): boolean { return this.isReady(); }
  ownsRuntime(runtimeId: string): boolean { return this.#active.has(runtimeId); }

  status(): GeminiWebAttach {
    if (!this.isReady()) return { state: "disabled", reason: "Gemini Web 未启用" };
    const heartbeat = this.#bridge.extensionHeartbeat;
    const extensionPath = this.#extensionPath;
    if (heartbeat?.blockedReason) {
      return { state: "blocked", reason: heartbeat.blockedReason.slice(0, 256), extensionPath, port: this.#bridge.port, activeTabs: heartbeat.activeTabs };
    }
    if (heartbeat?.hasGeminiTab) {
      return { state: "attached", reason: "已连接 Chrome Gemini 网页", extensionPath, port: this.#bridge.port, activeTabs: heartbeat.activeTabs };
    }
    if (heartbeat) {
      return { state: "noGeminiTab", reason: "Chrome 桥已在线，发送消息时将自动打开 Gemini 标签页", extensionPath, port: this.#bridge.port, activeTabs: 0 };
    }
    return { state: "waitingExtension", reason: (`待在 Chrome 加载扩展：${extensionPath}`).slice(0, 256), extensionPath, port: this.#bridge.port, activeTabs: 0 };
  }

  extensionDirectory(): string { return this.#extensionPath || this.#store.directory.replace(/[\\/]sessions$/u, "/chrome-extension"); }

  async openGeminiWebTab(): Promise<void> {
    const launch = this.#options.launchChromeTab ?? (url => openChromeTab(url));
    await launch("https://gemini.google.com/app");
  }

  announce(runtimeId?: string): void {
    const sessions = runtimeId === undefined ? [...this.#active.values()] : this.#active.has(runtimeId) ? [this.#active.get(runtimeId)!] : [];
    for (const active of sessions) {
      this.onMetadataChange?.(this.#metadata(active));
      this.#emit(active, { type: "runtime.metadata", metadata: this.#metadata(active) });
      this.#emit(active, { type: "runtime.capabilities", capabilities: { commands: [exitViewCapability(active.viewGeneration)] } });
      this.#emit(active, { type: "delivery.snapshot", items: [], complete: true });
      this.#emit(active, { type: "interaction.snapshot", requests: [] });
    }
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> { return this.#store.catalog(archived); }

  async catalogCoverage(archived = false): Promise<{ sessions: AgentSessionSummary[]; complete: boolean }> {
    return { sessions: await this.catalog(archived), complete: this.isReady() };
  }

  async setArchived(sessionId: string, archived: boolean, requireCurrent?: (cwd: string, modifiedAt?: number) => void): Promise<void> {
    const session = await this.#store.get(sessionId);
    if (!session) throw new Error("gemini_web_session_not_found");
    requireCurrent?.(session.cwd, session.modifiedAt);
    const updated = await this.#store.update(sessionId, current => { current.archived = archived; });
    const active = this.#active.get(sessionId);
    if (active) { active.session.archived = archived; active.session.modifiedAt = updated.modifiedAt; }
    this.onCatalogChange?.();
  }

  async sessionConfiguration(cwd: string): Promise<SessionConfigurationCatalog> {
    if (!this.isReady()) throw new Error("Gemini Web runtime is not started");
    if (!isAbsolute(cwd) || cwd.length > 4096) throw new Error("cwd_missing");
    return {
      binding: "geminiWeb:defaults",
      defaults: { model: "auto", thinking: "auto" },
      models: MODELS.map(model => ({
        value: model.value,
        label: model.label,
        thinking: THINKING.map(choice => ({ ...choice })),
        defaultThinking: "auto",
      })),
      permissions: [],
    };
  }

  async activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (!this.isReady()) throw new Error("Gemini Web runtime is not started");
    if (target.type === "resume" && !target.sessionId.startsWith("gemini-web:")) throw new Error("session_not_found");
    context?.requireCurrent?.();
    if (context?.configuration?.permissions && Object.keys(context.configuration.permissions).length > 0) throw new Error("Gemini Web does not expose permission configuration");
    let session: GeminiWebSession;
    if (target.type === "new") {
      const catalog = await this.sessionConfiguration(target.cwd);
      const selectedModel = context?.configuration?.model ?? catalog.defaults.model ?? "auto";
      const selectedThinking = context?.configuration?.thinking ?? catalog.defaults.thinking ?? "auto";
      if (!MODELS.some(model => model.value === selectedModel)) throw new Error("Unknown Gemini Web model");
      if (!THINKING.some(level => level.value === selectedThinking)) throw new Error("Unknown Gemini Web thinking level");
      session = await this.#store.create(target.cwd, { model: selectedModel, thinking: selectedThinking });
      await context?.onCreated?.({ sessionId: session.sessionId, spawnMode: "headless" });
    } else {
      const found = await this.#store.get(target.sessionId);
      if (!found) throw new Error("session_not_found");
      session = found;
      if (session.archived) {
        session.archived = false;
        await this.#store.setArchived(session.sessionId, false);
      }
    }
    const active = this.#attach(session);
    if (context?.configuration) {
      if (context.configuration.model !== undefined) {
        if (!MODELS.some(model => model.value === context.configuration?.model)) throw new Error("Unknown Gemini Web model");
        active.session.model = context.configuration.model;
      }
      if (context.configuration.thinking !== undefined) {
        if (!THINKING.some(level => level.value === context.configuration?.thinking)) throw new Error("Unknown Gemini Web thinking level");
        active.session.thinking = context.configuration.thinking;
      }
      await this.#persistActive(active);
    }
    this.announce(active.session.runtimeId);
    return { sessionId: session.sessionId, spawnMode: "headless" };
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    if (!this.isReady()) return "offline";
    const active = this.#active.get(runtimeId);
    if (!active) return "offline";
    if (matchesViewExit(command, runtimeId, active.viewGeneration)) {
      this.#emit(active, { type: "command.result", commandId, ok: true, status: "success" });
      this.#active.delete(runtimeId);
      return "handled";
    }
    switch (command.type) {
      case "session.sync":
        if (command.sessionId !== active.session.sessionId) {
          this.#commandResult(active, commandId, false, "failure", "session_mismatch");
          return "handled";
        }
        try {
          active.source.flushPending();
          this.#emit(active, active.preparer.select({
            entries: active.entries,
            sessionId: active.session.sessionId,
            leafId: active.entries.at(-1)?.entryId ?? null,
            request: command,
            source: active.source.published(),
          }));
          this.announce(runtimeId);
          this.#commandResult(active, commandId, true, "success");
        } catch (error) {
          this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "session_sync_failed");
        }
        return "handled";
      case "user_message":
        if (active.turn && !active.turn.settled && !active.turn.settling) {
          this.#commandResult(active, commandId, false, "failure", "Gemini Web is already running a turn");
          return "handled";
        }
        void this.#runTurn(active, commandId, command);
        return "handled";
      case "stop":
        if (active.turn && !active.turn.settled && !active.turn.settling) {
          if (active.turn.taskId) this.#bridge.cancelTask(active.turn.taskId);
          this.#settleTurn(active, active.turn, "cancelled", "Stopped by user");
        }
        this.#commandResult(active, commandId, true, "success");
        return "handled";
      case "user_message.cancel":
        if (active.turn?.clientMessageId === command.messageId && !active.turn.settled && !active.turn.settling) {
          if (active.turn.taskId) this.#bridge.cancelTask(active.turn.taskId);
          this.#settleTurn(active, active.turn, "cancelled", "Cancelled by user");
        }
        this.#commandResult(active, commandId, true, "success");
        return "handled";
      case "slash.execute":
        if (command.name === "new") {
          void this.#store.bindChat(active.session.sessionId, undefined).then(() => {
            active.session.chatUrl = undefined;
            active.session.geminiChatId = undefined;
            this.#commandResult(active, commandId, true, "success");
          }).catch(error => this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "gemini_web_unbind_failed"));
          return "handled";
        }
        if (command.name === "status") {
          const toolCount = active.entries.filter(entry => {
            const message = entry.data.message;
            return object(message) && ToolSummarySchema.safeParse(message.toolSummary).success;
          }).length;
          const diagnostic = `Gemini Web bridge: ${this.status().state}\nChat URL: ${active.session.chatUrl ?? "未绑定"}\nVerified MCP tool calls: ${toolCount}`;
          void this.#appendAssistant(active, diagnostic, "").then(() => this.#commandResult(active, commandId, true, "success"))
            .catch(error => this.#commandResult(active, commandId, false, "failure", error instanceof Error ? error.message : "status_failed"));
          return "handled";
        }
        return "unsupported";
      case "session.close":
        return "unsupported";
      default:
        return "unsupported";
    }
  }

  async readSessionEntry(runtimeId: string, sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined> {
    if (!this.#ownsSession(runtimeId, sessionId)) return undefined;
    return this.#store.readEntry(sessionId, entryId);
  }

  async readTranscript(target: { sessionId: string; cwd: string; archived?: boolean }, limit: number): Promise<NativeTranscript | undefined> {
    const session = await this.#store.get(target.sessionId);
    if (!session || target.archived !== undefined && session.archived !== target.archived) return undefined;
    return this.#store.readTranscript(target.sessionId, target.cwd, limit);
  }

  recordGeminiMcpToolCall(event: GeminiMcpToolCallEvent): void {
    if (!this.isReady() || !event.callId.trim() || !event.toolName.trim()) return;
    const session = this.#selectToolSession(event);
    if (!session?.turn || session.turn.settled) return;
    const callId = event.callId.length <= 256 ? event.callId : createHash("sha256").update(event.callId, "utf8").digest("hex");
    const current = this.#toolCalls.get(callId);
    if (event.phase === "start") {
      if (current) return;
      const projection = this.#createToolProjection(session, callId, event);
      this.#toolCalls.set(callId, projection);
      projection.ready = this.#beginToolProjection(projection, event).catch(error => {
        this.#log(`Gemini MCP tool content start failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    if (!current) {
      const projection = this.#createToolProjection(session, callId, event);
      this.#toolCalls.set(callId, projection);
      projection.ready = this.#beginToolProjection(projection, { ...event, phase: "start" }).catch(error => {
        this.#log(`Gemini MCP tool content start failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      void projection.ready.then(() => this.#finishToolProjection(projection, event)).catch(error => {
        this.#log(`Gemini MCP tool finish failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    current.ready = current.ready.then(() => this.#finishToolProjection(current, event)).catch(error => {
      this.#log(`Gemini MCP tool finish failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  #attach(session: GeminiWebSession): ActiveSession {
    const existing = this.#active.get(session.runtimeId);
    if (existing) return existing;
    const active: ActiveSession = {
      session,
      source: new RecoverableSessionSource(session.sessionId, event => this.#emit(active, event), { coalesceMs: 40 }),
      preparer: new SessionSyncPreparer(),
      viewGeneration: randomUUID(),
      entries: [...session.entries],
      toolSummaries: new Map(),
      toolOrder: this.#toolOrderBySession.get(session.sessionId) ?? 0,
    };
    active.source.transaction(() => {
      active.source.replaceLive({ complete: true, turn: null, messages: [], tools: [] });
      active.source.reconcile(active.entries, active.entries.at(-1)?.entryId ?? null);
      active.source.setAvailability(true, true);
    });
    this.#active.set(session.runtimeId, active);
    return active;
  }

  #metadata(active: ActiveSession): RuntimeMetadata {
    const model = MODELS.find(item => item.value === active.session.model) ?? MODELS[0];
    return {
      runtimeId: active.session.runtimeId,
      sessionId: active.session.sessionId,
      name: metadataName(active.session),
      cwd: active.session.cwd,
      status: active.turn && !active.turn.settled ? "running" : "idle",
      hostname: localHostname(),
      model: { provider: "Google Gemini Web", id: active.session.model, name: model.label },
      thinkingLevel: active.session.thinking,
      currentTurnConfigurationSupported: true,
    };
  }

  #emit(active: ActiveSession, event: RuntimeEvent): void {
    this.#sink(event, active.session.runtimeId);
  }

  #commandResult(active: ActiveSession, commandId: string, ok: boolean, status: RuntimeCommandStatus = ok ? "success" : "failure", error?: string): void {
    this.#emit(active, { type: "command.result", commandId, ok, status, ...(error ? { error } : {}) });
  }

  #refreshStatus(): void {
    const next = this.status();
    if (JSON.stringify(next) === JSON.stringify(this.#status)) return;
    this.#status = next;
    this.onStatusChange?.(next);
    for (const active of this.#active.values()) this.onMetadataChange?.(this.#metadata(active));
  }

  async #persistActive(active: ActiveSession): Promise<void> {
    const stored = await this.#store.update(active.session.sessionId, session => {
      session.model = active.session.model;
      session.thinking = active.session.thinking;
      session.workspacePromptCwd = active.session.workspacePromptCwd;
      session.name = active.session.name;
    });
    active.session.modifiedAt = stored.modifiedAt;
  }

  async #runTurn(active: ActiveSession, commandId: string, command: Extract<RuntimeCommand, { type: "user_message" }>): Promise<void> {
    const now = Date.now();
    const userMessageId = randomUUID();
    const turn: Turn = {
      turnId: randomUUID(),
      commandId,
      userMessageId,
      ...(command.messageId ? { clientMessageId: command.messageId } : {}),
      assistantMessageId: `gemini-live:${randomUUID()}`,
      startedAt: now,
      responseText: "",
      thinkingText: "",
      settled: false,
      settling: false,
    };
    active.turn = turn;
    active.toolSummaries.clear();
    const userMessage: ChatMessage = {
      messageId: userMessageId,
      role: "user",
      content: [{ type: "text", text: command.text }],
      timestamp: now,
      ...(command.messageId ? { clientMessageId: command.messageId } : {}),
    };
    try {
      await this.#store.addMessage(active.session.sessionId, userMessage);
      if (active.turn !== turn || turn.settled || turn.settling) return;
      const storedAfterUser = await this.#store.get(active.session.sessionId);
      if (!storedAfterUser) throw new Error("Gemini Web session disappeared after saving user message");
      active.entries = [...storedAfterUser.entries];
      active.session.entries = active.entries;
      active.preparer.invalidate();
      active.source.reconcile(active.entries, active.entries.at(-1)?.entryId ?? null);
      active.source.observe({ type: "turn.started", turnId: turn.turnId, startedAt: turn.startedAt });
      active.source.observe({ type: "message.started", message: { messageId: turn.assistantMessageId, role: "assistant", content: [], timestamp: turn.startedAt } });
      this.onCatalogChange?.();
      this.#emit(active, { type: "runtime.status", status: "running" });
      this.onMetadataChange?.(this.#metadata(active));
      this.#commandResult(active, commandId, true, "pending");

      if (!await this.#ensureExtensionOnline()) {
        if (turn.settled || turn.settling || active.turn !== turn) return;
        turn.settling = true;
        const message = `Gemini Web Chrome 扩展尚未连接。请在 Chrome 打开 chrome://extensions，启用“开发者模式”，选择“加载已解压的扩展程序”，并选中：\n${this.extensionDirectory()}\n\n扩展连接后即可继续发送消息。`;
        await this.#appendAssistant(active, message, "");
        this.#finishCommand(active, turn, "gemini_web_extension_offline", message, "failure");
        return;
      }
      const refs = await this.#stageAttachments(command.attachments ?? []);
      if (turn.settled || turn.settling || active.turn !== turn) return;
      const nonImagePaths = (command.attachments ?? []).filter(path => !imageMime(path));
      const workspaceCwd = active.session.cwd;
      const needsWorkspacePrefix = !!workspaceCwd && active.session.workspacePromptCwd !== workspaceCwd;
      const workspacePrefix = needsWorkspacePrefix ? `[Orbis Workspace: ${workspaceCwd}]\n\n` : "";
      const prompt = nonImagePaths.length > 0
        ? `${command.text}\n\n[Local file paths for reference]\n${nonImagePaths.map(path => `- ${path}`).join("\n")}`
        : command.text;
      const handle = this.#bridge.createTask({
        sessionUuid: active.session.sessionId.slice("gemini-web:".length),
        prompt,
        workspacePrefix,
        ...(active.session.chatUrl ? { chatUrl: active.session.chatUrl } : {}),
        model: active.session.model,
        thinking: active.session.thinking,
        refs,
        timeoutMs: this.#options.taskTimeoutMs ?? 300_000,
      });
      turn.taskId = handle.id;
      this.#taskSessions.set(handle.id, { runtimeId: active.session.runtimeId, turnId: turn.turnId });
      if (needsWorkspacePrefix) {
        active.session.workspacePromptCwd = workspaceCwd;
        await this.#persistActive(active);
      }
      const result = await handle.result;
      if (turn.settled || turn.settling || active.turn !== turn) return;
      this.#taskSessions.delete(handle.id);
      await this.#finishFromTask(active, turn, result);
    } catch (error) {
      if (turn.settled || active.turn !== turn) return;
      const message = error instanceof Error ? error.message : String(error);
      if (turn.settling) {
        this.#finishCommand(active, turn, "gemini_web_task_failed", message);
        return;
      }
      turn.settling = true;
      await this.#appendAssistant(active, `Gemini Web 请求失败：${message}`, "").catch(() => undefined);
      this.#finishCommand(active, turn, "gemini_web_task_failed", message);
    }
  }

  async #ensureExtensionOnline(): Promise<boolean> {
    if (this.#bridge.extensionHeartbeat) return true;
    if (this.#options.autoLaunchChrome === false) return false;
    try { await this.openGeminiWebTab(); } catch (error) { this.#log(`Gemini Web Chrome launch failed: ${error instanceof Error ? error.message : String(error)}`); }
    const waitMs = this.#options.extensionWaitTimeoutMs ?? 3500;
    if (waitMs <= 0) return this.#bridge.extensionHeartbeat !== undefined;
    const until = Date.now() + waitMs;
    while (Date.now() < until && this.isReady()) {
      if (this.#bridge.extensionHeartbeat) return true;
      await new Promise(resolveDelay => setTimeout(resolveDelay, Math.min(50, Math.max(1, until - Date.now()))));
    }
    return this.#bridge.extensionHeartbeat !== undefined;
  }

  async #stageAttachments(paths: readonly string[]): Promise<Array<{ idx: number; name: string; mime: string; bytes: Uint8Array }>> {
    const refs: Array<{ idx: number; name: string; mime: string; bytes: Uint8Array }> = [];
    for (const path of paths) {
      const mime = imageMime(path);
      if (!mime) continue;
      if (!isAbsolute(path)) throw new Error("Attachment path must be absolute");
      const info = await stat(path);
      if (!info.isFile() || info.size > 50 * 1024 * 1024) throw new Error(`Attachment is unavailable or too large: ${path}`);
      refs.push({ idx: refs.length, name: path.split(/[\\/]/u).at(-1) || "reference", mime, bytes: await readFile(path) });
    }
    return refs;
  }

  #onProgress(progress: GeminiWebBridgeProgress): void {
    const owner = this.#taskSessions.get(progress.taskId);
    const active = owner ? this.#active.get(owner.runtimeId) : undefined;
    if (!owner || !active || active.turn?.turnId !== owner.turnId || active.turn.settled || active.turn.settling) return;
    const turn = active.turn;
    turn.thinkingText = progress.thinkingText.slice(0, MAX_TURN_TEXT);
    turn.responseText = progress.responseText.slice(0, MAX_TURN_TEXT);
    if (progress.chatUrl && chatUrl(progress.chatUrl) && turn.pendingChatUrl !== progress.chatUrl && active.session.chatUrl !== progress.chatUrl) {
      void this.#bindChat(active, progress.chatUrl).catch(error => {
        if (turn.pendingChatUrl === progress.chatUrl) turn.pendingChatUrl = undefined;
        this.#log(`Gemini chat binding failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    const content: RemoteContent[] = [];
    if (turn.thinkingText) content.push({ type: "thinking", text: turn.thinkingText });
    if (turn.responseText) content.push({ type: "text", text: turn.responseText });
    active.source.replaceLive({
      complete: false,
      turn: { turnId: turn.turnId, startedAt: turn.startedAt },
      messages: [{
        message: { messageId: turn.assistantMessageId, role: "assistant", content, timestamp: turn.startedAt },
        finished: false,
        contentComplete: false,
      }],
      tools: [...active.toolSummaries.values()].map(summary => ({ toolCallId: summary.tool.toolCallId, toolName: summary.toolName, state: summary.phase === "finished" ? "finished" : "started", summary })),
    });
  }

  async #bindChat(active: ActiveSession, value: string): Promise<void> {
    if (!chatUrl(value) || active.session.chatUrl === value) return;
    if (active.turn?.pendingChatUrl === value) return;
    if (active.turn) active.turn.pendingChatUrl = value;
    let bound: GeminiWebSession;
    try { bound = await this.#store.bindChat(active.session.sessionId, value); }
    catch (error) {
      if (active.turn?.pendingChatUrl === value) active.turn.pendingChatUrl = undefined;
      throw error;
    }
    active.session.chatUrl = bound.chatUrl;
    active.session.geminiChatId = bound.geminiChatId;
    active.session.modifiedAt = bound.modifiedAt;
    if (active.turn?.pendingChatUrl === value) active.turn.pendingChatUrl = undefined;
    this.onCatalogChange?.();
  }

  async #finishFromTask(active: ActiveSession, turn: Turn, result: GeminiWebBridgeTaskResult): Promise<void> {
    if (active.turn !== turn || turn.settled || turn.settling) return;
    turn.settling = true;
    turn.responseText = result.text.slice(0, MAX_TURN_TEXT);
    turn.thinkingText = result.thinkingText.slice(0, MAX_TURN_TEXT);
    if (result.chatUrl && chatUrl(result.chatUrl)) {
      try { await this.#bindChat(active, result.chatUrl); }
      catch (error) {
        this.#log(`Gemini chat binding rejected without changing the other owner's history: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (result.status !== "completed") {
      const status = result.status === "cancelled" ? "cancelled" : result.status === "blocked" ? "blocked" : "failed";
      const message = result.errorMessage || result.errorCode || "Gemini Web task did not complete";
      await this.#appendAssistant(active, turn.responseText || `Gemini Web 请求${status === "cancelled" ? "已取消" : "失败"}：${message}`, turn.thinkingText, true);
      this.#finishCommand(active, turn, result.errorCode || `gemini_web_${status}`, message, status === "cancelled" ? "cancelled" : "failure");
      return;
    }
    let assistantText = turn.responseText;
    const artifactContent: RemoteContent[] = [];
    for (const artifact of result.artifacts) {
      const info = `\n\nGenerated ${artifact.kind}: ${artifact.name} (${artifact.size} bytes, sha256 ${artifact.sha256})`;
      assistantText += info;
      artifactContent.push({
        type: "artifact",
        artifact: {
          artifactId: randomUUID(),
          fileName: artifact.name,
          mimeType: artifact.mime,
          size: artifact.size,
          sha256: artifact.sha256,
          path: artifact.path,
        },
      });
    }
    await this.#appendAssistant(active, assistantText, turn.thinkingText, false, artifactContent);
    this.#finishCommand(active, turn, undefined, undefined, "success");
  }

  async #appendAssistant(active: ActiveSession, assistantText: string, thinkingText: string, isError = false, extra: RemoteContent[] = []): Promise<void> {
    const turn = active.turn;
    const messageId = turn?.assistantMessageId ?? `gemini:${randomUUID()}`;
    const contents: RemoteContent[] = [];
    if (thinkingText) contents.push({ type: "thinking", text: thinkingText });
    if (assistantText) contents.push({ type: "text", text: assistantText });
    contents.push(...extra);
    const message: ChatMessage = {
      messageId,
      role: "assistant",
      content: contents,
      timestamp: Date.now(),
      ...(isError ? { isError: true } : {}),
    };
    const entry = await this.#store.addMessage(active.session.sessionId, message);
    const stored = await this.#store.get(active.session.sessionId);
    if (!stored) throw new Error("Gemini Web session disappeared after saving assistant message");
    active.entries = [...stored.entries];
    active.session.entries = active.entries;
    active.preparer.invalidate();
    active.source.reconcile(active.entries, active.entries.at(-1)?.entryId ?? null, [{ messageId, entryId: entry.entryId }]);
    this.onCatalogChange?.();
  }

  #finishCommand(active: ActiveSession, turn: Turn, errorCode?: string, errorMessage?: string, status: "success" | "failure" | "cancelled" = "success"): void {
    if (turn.settled) return;
    turn.settled = true;
    turn.settling = false;
    if (turn.taskId) this.#taskSessions.delete(turn.taskId);
    active.source.observe({
      type: "turn.finished",
      turnId: turn.turnId,
      startedAt: turn.startedAt,
      durationMs: Math.max(0, Date.now() - turn.startedAt),
      outcome: status === "success" ? "completed" : status === "cancelled" ? "cancelled" : "failed",
      messageId: turn.assistantMessageId,
    });
    active.source.replaceLive({ complete: true, turn: null, messages: [], tools: [] });
    active.turn = undefined;
    this.#emit(active, { type: "runtime.status", status: "idle" });
    this.onMetadataChange?.(this.#metadata(active));
    this.#emit(active, { type: "command.result", commandId: turn.commandId, ok: status === "success", status,
      ...(errorCode ? { error: errorCode } : {}), ...(errorMessage ? { result: { message: errorMessage } } : {}) });
  }

  #settleTurn(active: ActiveSession, turn: Turn, status: "cancelled" | "failure", reason: string): void {
    if (turn.settled || turn.settling) return;
    turn.settling = true;
    const text = turn.responseText || (status === "cancelled" ? "Gemini Web response cancelled." : `Gemini Web failed: ${reason}`);
    void this.#appendAssistant(active, text, turn.thinkingText, status === "failure").catch(error => {
      this.#log(`Gemini Web cancellation message persistence failed: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => {
      this.#finishCommand(active, turn, status === "cancelled" ? "cancelled" : "gemini_web_task_failed", reason, status);
    });
  }

  async #onPassiveTurn(turn: GeminiWebPassiveTurn): Promise<void> {
    if (!this.isReady()) return;
    const persisted = await this.#store.findByChatUrl(turn.chatUrl);
    const cleanedUserText = turn.userText
      .replace(/^(?:你说|You said)\s+/iu, "")
      .replace(/^\[Orbis Workspace:[^\]]*\]\s*/iu, "")
      .trim();
    const cleanedResponseText = turn.responseText.trim();
    if (!persisted || !cleanedUserText || !cleanedResponseText) return;
    let active = this.#active.get(persisted.runtimeId);
    if (!active) active = this.#attach(persisted);
    if (active.turn && !active.turn.settled) return;
    const lastAssistantText = [...active.entries].reverse().flatMap(entry => {
      const message = entry.data.message;
      if (!object(message) || message.role !== "assistant" || !Array.isArray(message.content)) return [];
      const text = message.content
        .flatMap(part => (object(part) && part.type === "text" && typeof part.text === "string" ? [part.text.trim()] : []))
        .join("\n")
        .trim();
      return text ? [text] : [];
    })[0];
    if (lastAssistantText && lastAssistantText === cleanedResponseText) return;
    const userMessage: ChatMessage = { messageId: randomUUID(), role: "user", content: [{ type: "text", text: cleanedUserText }], timestamp: Date.now() };
    const assistantContent: RemoteContent[] = [];
    if (turn.thinkingText) assistantContent.push({ type: "thinking", text: turn.thinkingText });
    assistantContent.push({ type: "text", text: cleanedResponseText });
    const assistantMessage: ChatMessage = { messageId: randomUUID(), role: "assistant", content: assistantContent, timestamp: Date.now() };
    const userEntry = await this.#store.addMessage(active.session.sessionId, userMessage);
    const assistantEntry = await this.#store.addMessage(active.session.sessionId, assistantMessage);
    active.entries = [...active.entries, userEntry, assistantEntry];
    active.session.entries = active.entries;
    active.preparer.invalidate();
    active.source.reconcile(active.entries, assistantEntry.entryId);
    this.onCatalogChange?.();
    this.announce(active.session.runtimeId);
  }

  #selectToolSession(event: GeminiMcpToolCallEvent): ActiveSession | undefined {
    const cwdValue = event.args.cwd ?? event.args.path;
    const cwd = typeof cwdValue === "string" && isAbsolute(cwdValue) ? resolve(cwdValue) : undefined;
    const running = [...this.#active.values()].filter(active => active.turn && !active.turn.settled);
    if (cwd) {
      const matched = running.flatMap(active => {
        const workspace = resolve(active.session.cwd);
        const pathFromWorkspace = relative(workspace, cwd);
        return pathFromWorkspace === "" || pathFromWorkspace !== ".." && !pathFromWorkspace.startsWith(`..${sep}`) && !isAbsolute(pathFromWorkspace)
          ? [{ active, workspaceLength: workspace.length }] : [];
      }).sort((left, right) => right.workspaceLength - left.workspaceLength);
      if (matched.length === 1 || matched.length > 1 && matched[0]!.workspaceLength > matched[1]!.workspaceLength) return matched[0]!.active;
    }
    return running.length === 1 ? running[0] : undefined;
  }

  #createToolProjection(active: ActiveSession, callId: string, event: GeminiMcpToolCallEvent): ToolProjection {
    const turn = active.turn!;
    const entryId = `gemini-tool-entry:${createHash("sha256").update(callId).digest("hex").slice(0, 48)}`;
    const agent: AgentKey = { hostId: this.#toolHostId, agentKind: this.kind, sessionId: active.session.sessionId };
    const toolCallId = callId.slice(0, 256);
    const argumentLocator: ToolContentLocator = { projectionVersion: 1, tool: { agent, toolCallId }, part: "arguments" };
    const outputLocator: ToolContentLocator = { projectionVersion: 1, tool: { agent, toolCallId }, part: "output" };
    const inputText = safeStringify(event.args);
    const summary = createToolSummary({
      tool: { agent, toolCallId },
      toolName: event.toolName.slice(0, 256) || "gemini_mcp_tool",
      phase: "started",
      turnId: turn.turnId,
      messageId: turn.assistantMessageId,
      entryId,
      order: active.toolOrder++,
      inputSummary: inputText,
      contents: [
        { part: "arguments", format: "json", availability: this.#toolStore ? "readable" : "unrecoverable", readCapability: this.#toolStore ? "range" : "none" },
        { part: "output", format: "text", availability: this.#toolStore ? "pending" : "unrecoverable", readCapability: this.#toolStore ? "range" : "none" },
      ],
    });
    return {
      callId, session: active, turnId: turn.turnId, messageId: turn.assistantMessageId, entryId, inputText,
      argumentLocator, outputLocator, ready: Promise.resolve(), summary,
    };
  }

  async #beginToolProjection(projection: ToolProjection, event: GeminiMcpToolCallEvent): Promise<void> {
    const store = this.#toolStore;
    if (store) {
      const argStatus = await store.begin(projection.argumentLocator, "json");
      projection.argumentEpoch = argStatus.contentEpoch;
      await this.#appendToolContent(store, projection.argumentLocator, argStatus.contentEpoch, projection.inputText);
      await store.finish(projection.argumentLocator, argStatus.contentEpoch);
      const outputStatus = await store.begin(projection.outputLocator, "text");
      projection.outputEpoch = outputStatus.contentEpoch;
    }
    await this.#persistToolEntry(projection, event);
    projection.session.toolSummaries.set(projection.callId, projection.summary);
    this.#toolOrderBySession.set(projection.session.session.sessionId, projection.session.toolOrder);
    projection.session.source.observe({ type: "tool.activity", summary: projection.summary });
    this.#replaceLiveTools(projection.session);
  }

  async #finishToolProjection(projection: ToolProjection, event: GeminiMcpToolCallEvent): Promise<void> {
    const store = this.#toolStore;
    const fullText = event.fullText ?? event.preview ?? event.error ?? "";
    if (store && projection.outputEpoch) {
      await this.#appendToolContent(store, projection.outputLocator, projection.outputEpoch, fullText);
      await store.finish(projection.outputLocator, projection.outputEpoch);
    }
    const previous = projection.summary;
    const finished = createToolSummary({
      tool: previous.tool,
      toolName: previous.toolName,
      phase: "finished",
      isError: event.ok !== true,
      turnId: previous.turnId,
      messageId: previous.messageId,
      entryId: previous.entryId,
      order: previous.order,
      durationMs: Math.max(0, (event.completedAt ?? Date.now()) - event.startedAt),
      inputSummary: projection.inputText,
      ...(event.preview === undefined ? {} : { resultSummary: event.preview }),
      ...(event.error === undefined ? {} : { errorSummary: event.error }),
      contents: [
        { part: "arguments", format: "json", availability: projection.argumentEpoch && store ? "readable" : "unrecoverable", readCapability: projection.argumentEpoch && store ? "range" : "none" },
        { part: "output", format: "text", availability: projection.outputEpoch && store ? "readable" : "unrecoverable", readCapability: projection.outputEpoch && store ? "range" : "none" },
      ],
    });
    projection.summary = finished;
    projection.session.toolSummaries.set(projection.callId, finished);
    await this.#persistToolEntry(projection, event);
    projection.session.source.observe({ type: "tool.activity", summary: finished });
    this.#replaceLiveTools(projection.session);
  }

  async #persistToolEntry(projection: ToolProjection, event: GeminiMcpToolCallEvent): Promise<void> {
    const active = projection.session;
    const message: ChatMessage = {
      messageId: projection.messageId,
      role: "tool",
      content: [],
      timestamp: event.completedAt ?? event.startedAt,
      toolCallId: projection.summary.tool.toolCallId,
      toolName: projection.summary.toolName,
      isError: projection.summary.isError,
      toolSummary: projection.summary,
    };
    const result = await this.#store.update(active.session.sessionId, session => {
      const index = session.entries.findIndex(entry => entry.entryId === projection.entryId);
      const entry = {
        entryId: projection.entryId,
        parentId: index >= 0 ? session.entries[index]!.parentId : session.entries.at(-1)?.entryId ?? null,
        type: "message",
        timestamp: new Date(message.timestamp).toISOString(),
        data: { message },
      } satisfies RemoteSessionEntry;
      if (index >= 0) session.entries[index] = entry;
      else session.entries.push(entry);
    });
    active.entries = [...result.entries];
    active.session.entries = active.entries;
    active.preparer.invalidate();
    active.source.reconcile(active.entries, active.entries.at(-1)?.entryId ?? null);
  }

  #replaceLiveTools(active: ActiveSession): void {
    const current = active.source.snapshot().live;
    const tools = [...active.toolSummaries.values()].map(summary => ({
      toolCallId: summary.tool.toolCallId,
      toolName: summary.toolName,
      state: summary.phase === "finished" ? "finished" as const : "started" as const,
      summary,
      ...(summary.isError === undefined ? {} : { isError: summary.isError }),
    }));
    active.source.replaceLive({ ...current, tools });
  }

  async #appendToolContent(store: ToolContentStore, locator: ToolContentLocator, epoch: string, value: string): Promise<void> {
    for (let offset = 0; offset < value.length; ) {
      let end = Math.min(value.length, offset + 64 * 1024);
      if (end < value.length && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) end--;
      await store.append(locator, epoch, value.slice(offset, end));
      offset = end;
    }
  }

  async #readToolContent(owner: string, request: ToolContentReadRequest, signal?: AbortSignal): Promise<ToolContentPage> {
    const store = this.#toolStore;
    if (!store) throw new ToolContentReadError("content_unavailable");
    const agent = request.locator.tool.agent;
    if (agent.hostId !== this.#toolHostId || agent.agentKind !== this.kind || !this.#storeIdIsValid(agent.sessionId)) throw new ToolContentReadError("scope_mismatch");
    return store.read(owner, request, signal);
  }

  #storeIdIsValid(sessionId: string): boolean { return this.#active.has(sessionId) || UUID.test(sessionId.slice("gemini-web:".length)) && sessionId.startsWith("gemini-web:"); }
  #ownsSession(runtimeId: string, sessionId: string): boolean { return runtimeId === sessionId && runtimeId.startsWith("gemini-web:") && this.#storeIdIsValid(sessionId); }
  #log(line: string): void { this.#options.log?.(line); }
}
