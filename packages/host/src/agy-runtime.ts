import { assertWorkerSelection, choicesText, resolveWorkerChoice, type WorkerBinding, type WorkerSelection } from "./bot-worker-selection.js";
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  RecoverableSessionSource, SessionSyncPreparer, RUNTIME_CLOSE_CAPABILITY, WIRE_LIVE_LIMIT_BYTES, createToolSummary, type AgentSessionSummary, type ChatMessage,
  type RemoteSessionEntry, type RuntimeCommand, type RuntimeEvent, type RuntimeMetadata, type ToolSummary,
} from "@orbis/protocol";
import { AcpResponseError, AcpUnconfirmedError, record, type AcpRequest, type JsonObject } from "./acp-client.js";
import type { AgentActivateContext, AgentActivateTarget, AgentBackend, BackendActivation, CommandDispatch } from "./agent-backend.js";
import { AgyAgentTasks, agyChildIdFromToolCallId } from "./agy-agent-tasks.js";
import type { AgyConnection } from "./agy-client.js";
import type { AgySubmissionFence } from "./agy-submission-fence.js";
import { AgyApprovals, cancelAgyPermission } from "./agy-approval.js";
import { AGY_APPROVAL_SETTING, agyPermissionMetadata, isAgyApprovalMode, type AgyApprovalMode } from "./agy-permissions.js";
import { agyOptionCommands, agyOptionMetadata, agyOptions, type AgyOptions, type AgySetting } from "./agy-session-options.js";
import { localHostname } from "./sessions.js";
import { ActivationError } from "./spawner.js";

export const AGY_KIND = "agy" as const;
export const isAgyId = (id: unknown): boolean => typeof id === "string" && id.startsWith("agy:");

export type AgyMcpServerSpec =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: "http" | "sse"; name: string; url: string; headers: Array<{ name: string; value: string }> };

export interface AgyExternalSessionCallbacks {
  onUpdate: (update: JsonObject) => void;
  onRequest?: ((method: string, params: JsonObject) => Promise<unknown>) | undefined;
  onDisconnect?: ((reason: string) => void) | undefined;
}

export interface AgyExternalSessionHandle {
  readonly nativeId: string;
  readonly sessionId: string; // "agy:<nativeId>"
  readonly configOptions: AgyOptions;
  prompt(content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>): Promise<JsonObject>;
  cancel(): void;
  setConfigOption(configId: string, value: string): Promise<AgyOptions | undefined>;
  close(): Promise<void>;
}

type ExternalSession = {
  callbacks: AgyExternalSessionCallbacks;
  suppressUpdates: boolean;
  configOptions: AgyOptions;
};
const publicId = (id: string) => `agy:${id}`;
const maxProjectionBytes = 16 * 1024 * 1024;
// Leave room in the live preview for the turn, user message and active tools.
const assistantSegment = new Uint8Array(WIRE_LIVE_LIMIT_BYTES / 2);
const encoder = new TextEncoder();
const validId = (id: unknown): id is string => typeof id === "string" && /^[\w.-]{1,120}$/u.test(id);
const validCwd = (cwd: unknown): cwd is string => typeof cwd === "string" && cwd.length <= 4096 && isAbsolute(cwd);
const clippedTitle = (title: unknown) => typeof title === "string" ? title.slice(0, 256) : "";
const clippedToolName = (title: unknown): string => {
  if (typeof title !== "string") return "";
  const trimmed = title.trim();
  if (!trimmed) return "";
  // ToolSummarySchema requires identity <= 256 UTF-8 bytes and <= 256 UTF-16 code units.
  let bytes = 0;
  let chars = 0;
  let end = 0;
  for (const char of trimmed) {
    const size = Buffer.byteLength(char, "utf8");
    if (chars + char.length > 160 || bytes + size > 256) break;
    chars += char.length;
    bytes += size;
    end += char.length;
  }
  return trimmed.slice(0, end).trim();
};
const epochTime = (value: unknown) => typeof value === "string" ? Math.max(0, Date.parse(value) || 0) : 0;
function chosenConfiguration(values: AgentActivateContext["configuration"]): AgyApprovalMode {
  const mode = values?.permissions?.[AGY_APPROVAL_SETTING] ?? "ask";
  if (values?.model !== undefined || values?.thinking !== undefined || !isAgyApprovalMode(mode) ||
      Object.keys(values?.permissions ?? {}).some(id => id !== AGY_APPROVAL_SETTING)) {
    throw new ActivationError("agent_unsupported", "Antigravity ACP 建会前仅支持工具审批设置");
  }
  return mode;
}
type Prompt = Extract<RuntimeCommand, { type: "user_message" }>;
type Delivery = NonNullable<Prompt["delivery"]>;
type Queued = { id: string; command: Prompt; delivery: Delivery };
type QueueEvent = Extract<RuntimeEvent, { type: "message.queued" }>;
type Receipt = { fingerprint: string; status: "pending" | "success" | "failure" | "cancelled" | "unconfirmed" };
type Turn = {
  id: string; startedAt: number; user: ChatMessage; assistant?: ChatMessage; persistedMessages: { messageId: string; entryId: string }[];
  stops: Set<string>; commands: Set<string>; projectedBytes: number; sent: boolean; stopping: boolean; overflow: boolean; queued?: Queued;
  tools: Map<string, { summary: ToolSummary; kind: string | undefined }>;
};
type Active = {
  nativeId: string; row: AgentSessionSummary; entries: RemoteSessionEntry[]; source: RecoverableSessionSource;
  preparer: SessionSyncPreparer; receipts: Map<string, Receipt>; turn: Turn | undefined;
  approvals: AgyApprovals; approvalMode: AgyApprovalMode; tasks: AgyAgentTasks; generation: string; closing: boolean; bytes: number; hasLiveTitle: boolean;
  queue: Queued[]; deliveries: Map<string, QueueEvent>;
  workerMutationPending?: boolean;
  workerFirstPending?: boolean;
  options: AgyOptions; configuring: boolean; configRevision: number; context?: RuntimeMetadata["contextUsage"];
};

type Replay = { messages: ChatMessage[]; tools: Map<string, ChatMessage>; bytes: number; overflow: boolean; options?: AgyOptions; title?: string; context?: RuntimeMetadata["contextUsage"] };

function append(entries: RemoteSessionEntry[], message: ChatMessage): string {
  const entryId = `agy-entry:${entries.length + 1}`;
  entries.push({ entryId, parentId: entries.at(-1)?.entryId ?? null, type: "message",
    timestamp: new Date(message.timestamp).toISOString(), data: { message } });
  return entryId;
}

type TextChunk = { role: "user" | "assistant"; type: "text" | "thinking"; text: string };
function chunk(update: JsonObject): TextChunk | undefined {
  const content = record(update.content);
  if (content.type !== "text" || typeof content.text !== "string" || !content.text) return;
  if (update.sessionUpdate === "user_message_chunk") return { role: "user", type: "text", text: content.text };
  if (update.sessionUpdate === "agent_message_chunk") return { role: "assistant", type: "text", text: content.text };
  if (update.sessionUpdate === "agent_thought_chunk") return { role: "assistant", type: "thinking", text: content.text };
}

// ACP can replay a whole response in one chunk. encodeInto counts only whole characters that fit.
function* textParts(previous: ChatMessage | undefined, { role, type, text }: TextChunk) {
  const last = previous?.content[0];
  let prefix = previous?.role === role && last?.type === type ? last.text : "";
  while (text) {
    const count = role === "user" ? text.length : encoder.encodeInto(text, assistantSegment.subarray(Buffer.byteLength(prefix))).read;
    if (count) {
      const delta = text.slice(0, count);
      yield { start: !prefix, delta, content: [{ type, text: prefix + delta }] };
      text = text.slice(count);
    }
    prefix = "";
  }
}

function agyPromptText(text: string, attachments?: readonly string[]): string {
  return attachments === undefined || attachments.length === 0
    ? text
    : `${text}\n\n附件路径：\n${attachments.join("\n")}`;
}

export class AgyRuntime implements AgentBackend {
  readonly kind = AGY_KIND;
  readonly archivedCatalogSupported = false;
  readonly #abort = new AbortController();
  readonly #active = new Map<string, Active>();
  readonly #loading = new Map<string, Replay>();
  readonly #external = new Map<string, ExternalSession>();
  readonly #hiddenNativeIds = new Set<string>();
  #admittedActivations = 0;
  readonly #activations = new Map<string, Promise<BackendActivation>>();
  #opening: Promise<void> | undefined;
  #cleanup: Promise<void> | undefined;
  #stopping = false;
  #client: AgyConnection | undefined;
  #connectedAt = 0;
  #openingPid: number | undefined;
  #reason = "Antigravity CLI 未连接";
  #catalogComplete = false;
  readonly #recentReceipts = new Map<string, Map<string, Receipt>>();
  #lastCatalog = new Map<string, AgentSessionSummary>();
  #listing: Promise<AgentSessionSummary[]> | undefined;
  #sink: (event: RuntimeEvent, runtimeId: string) => void = () => {};
  onReadyChange?: () => void;
  onCatalogChange?: () => void;
  onMetadataChange?: (metadata: RuntimeMetadata) => void;
  onOffline?: (metadata: RuntimeMetadata, reason: string) => void;

  constructor(
    private readonly connect: (signal: AbortSignal) => Promise<AgyConnection>,
    private readonly hostId = "local",
    private readonly fence?: AgySubmissionFence,
    private readonly options?: { brainDir?: string; taskPollMs?: number },
  ) {}
  get catalogComplete(): boolean { return this.#catalogComplete; }
  get pid(): number | undefined { return this.#client?.pid ?? this.#openingPid; }
  get isStarting(): boolean { return this.#opening !== undefined && !this.#stopping; }
  get reason(): string { return this.#opening ? "starting" : this.#reason; }
  isReady(): boolean { return this.#client !== undefined && !this.#stopping; }
  ownsRuntime(id: string): boolean { return this.#active.has(id); }
  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void { this.#sink = sink; }

  start(): Promise<void> {
    if (this.#stopping || this.#client) return Promise.resolve();
    if (this.#opening) return this.#opening;
    this.#opening = this.#open().finally(() => {
      this.#opening = undefined;
      if (!this.#stopping) this.onReadyChange?.();
    });
    this.onReadyChange?.();
    return this.#opening;
  }

  async #open(): Promise<void> {
    let client: AgyConnection | undefined;
    try {
      await this.#cleanup;
      if (this.#stopping) return;
      client = await this.connect(this.#abort.signal);
      this.#openingPid = client.pid;
      const abort = () => { void client?.stop().catch(() => {}); };
      this.#abort.signal.addEventListener("abort", abort, { once: true });
      // initialize is also available before login. A read-only list verifies readiness.
      const readiness = record(await client.request("session/list", {}, 5_000).finally(() => this.#abort.signal.removeEventListener("abort", abort)));
      if (client.connected === false || !Array.isArray(readiness.sessions)) throw new Error("Invalid ACP session list");
      if (this.#stopping) { await client.stop(); return; }
      const connected = client;
      client.onNotification = (method, params) => { if (!this.#stopping && this.#client === connected) this.#update(method, params); };
      client.onRequest = rpc => { if (!this.#stopping && this.#client === connected) this.#request(rpc); else this.#cancelRequest(rpc); };
      client.onExit = (reason) => {
        if (this.#client !== connected) return;
        this.#cleanup = connected.stop();
        void this.#cleanup.catch(() => {});
        this.#disconnect(reason);
      };
      this.#client = client;
      this.#connectedAt = Date.now();
      this.#reason = "";
    } catch (error) {
      await client?.stop().catch(() => {});
      this.#reason = error instanceof AcpResponseError ? "Antigravity CLI 未确认认证或会话目录"
        : error instanceof Error ? error.message.slice(0, 256) : "Antigravity CLI 不可用";
    } finally {
      this.#openingPid = undefined;
    }
  }

  /** Fence work synchronously when the Host revokes this generation. */
  revoke(): void {
    this.#stopping = true;
    this.#abort.abort();
  }

  async stop(): Promise<void> {
    this.revoke();
    await this.#opening;
    const client = this.#client;
    this.#disconnect("Antigravity CLI 已停止");
    await (client?.stop() ?? this.#cleanup);
  }

  #disconnect(disconnectReason?: string): void {
    this.#client = undefined;
    this.#reason = "Antigravity CLI 已断开";
    const externalReason = disconnectReason || this.#reason;
    this.#catalogComplete = false;
    this.#loading.clear();
    const externals = [...this.#external.values()];
    this.#external.clear();
    for (const external of externals) {
      external.callbacks.onDisconnect?.(externalReason);
    }
    for (const session of this.#active.values()) {
      const staleTasks = session.tasks.stale();
      session.tasks.dispose();
      session.approvals.clear("disconnected");
      if (session.turn) this.#finish(session, "unconfirmed");
      this.#declineQueue(session);
      session.source.flushPending();
      this.#send(session, { type: "execution.tasks", tasks: staleTasks });
      this.onOffline?.(this.#metadata(session), this.#reason);
    }
    this.#active.clear();
    this.onCatalogChange?.();
    if (!this.#stopping) this.onReadyChange?.();
  }

  #isHidden(nativeId: string): boolean {
    return this.#hiddenNativeIds.has(nativeId) || this.#external.has(nativeId);
  }

  registerHiddenSessionId(sessionId: string): void {
    const nativeId = isAgyId(sessionId) ? sessionId.slice(4) : sessionId;
    if (!validId(nativeId)) return;
    this.#hiddenNativeIds.add(nativeId);
    this.#lastCatalog.delete(publicId(nativeId));
  }

  async openExternalSession(input: {
    cwd: string;
    sessionId?: string | null | undefined;
    mcpServers?: readonly AgyMcpServerSpec[] | undefined;
    suppressLoadReplay?: boolean | undefined;
    callbacks: AgyExternalSessionCallbacks;
  }): Promise<AgyExternalSessionHandle> {
    const client = this.#client;
    if (!client || this.#stopping) throw new ActivationError("spawn_failed", this.#reason);
    await this.#checkDirectory(input.cwd);
    if (client !== this.#client || this.#stopping) throw new ActivationError("spawn_failed", "Antigravity CLI 连接已变化");

    const mcpServers = input.mcpServers
      ? input.mcpServers.map(server => "type" in server
        ? { type: server.type, name: server.name, url: server.url, headers: server.headers.map(h => ({ name: h.name, value: h.value })) }
        : { name: server.name, command: server.command, args: [...server.args], env: server.env.map(e => ({ name: e.name, value: e.value })) })
      : [];

    let nativeId: string;
    let entry: ExternalSession;
    const requested = typeof input.sessionId === "string" && input.sessionId.length > 0 ? input.sessionId : undefined;
    if (requested !== undefined) {
      const candidate = isAgyId(requested) ? requested.slice(4) : requested;
      if (!validId(candidate)) throw new ActivationError("session_not_found", "无效的 Antigravity 会话身份");
      if (this.#active.has(publicId(candidate)) || this.#loading.has(candidate) || this.#external.has(candidate)) {
        throw new ActivationError("spawn_failed", "Antigravity 会话已被占用");
      }
      nativeId = candidate;
      entry = {
        callbacks: input.callbacks,
        suppressUpdates: input.suppressLoadReplay ?? true,
        configOptions: {},
      };
      const wasAlreadyHidden = this.#hiddenNativeIds.has(nativeId);
      this.#hiddenNativeIds.add(nativeId);
      this.#lastCatalog.delete(publicId(nativeId));
      this.#external.set(nativeId, entry);
      try {
        const loaded = record(await client.request("session/load", { sessionId: nativeId, cwd: input.cwd, mcpServers }, 120_000));
        if (client !== this.#client || this.#stopping || this.#external.get(nativeId) !== entry) {
          throw new ActivationError("spawn_failed", "Antigravity CLI 连接已变化");
        }
        const options = agyOptions(loaded.configOptions);
        if (options) entry.configOptions = options;
        entry.suppressUpdates = false;
      } catch (error) {
        if (this.#external.get(nativeId) === entry) this.#external.delete(nativeId);
        if (!wasAlreadyHidden) this.#hiddenNativeIds.delete(nativeId);
        throw error instanceof ActivationError
          ? error
          : new ActivationError("spawn_failed", error instanceof Error ? error.message : "无法加载 Antigravity 会话");
      }
    } else {
      const created = record(await client.request("session/new", { cwd: input.cwd, mcpServers }).catch((error) => {
        throw new ActivationError("spawn_failed", error instanceof Error ? error.message : "Antigravity 会话创建未确认");
      }));
      if (client !== this.#client || this.#stopping) throw new ActivationError("spawn_failed", "Antigravity CLI 连接已变化");
      if (!validId(created.sessionId)) throw new ActivationError("spawn_failed", "Antigravity 未返回有效的会话身份");
      nativeId = created.sessionId;
      if (this.#active.has(publicId(nativeId)) || this.#loading.has(nativeId) || this.#external.has(nativeId)) {
        throw new ActivationError("spawn_failed", "Duplicate Antigravity session identity");
      }
      entry = {
        callbacks: input.callbacks,
        suppressUpdates: false,
        configOptions: agyOptions(created.configOptions) ?? {},
      };
      this.#hiddenNativeIds.add(nativeId);
      this.#lastCatalog.delete(publicId(nativeId));
      this.#external.set(nativeId, entry);
    }

    const sessionId = publicId(nativeId);
    const ensureOpen = (): AgyConnection => {
      const activeClient = this.#client;
      if (!activeClient || activeClient !== client || this.#stopping || this.#external.get(nativeId) !== entry) {
        throw new ActivationError("spawn_failed", this.#reason || "Antigravity CLI 已断开");
      }
      return activeClient;
    };

    return {
      nativeId,
      sessionId,
      get configOptions(): AgyOptions {
        return entry.configOptions;
      },
      prompt: async (content): Promise<JsonObject> => {
        const activeClient = ensureOpen();
        return record(await activeClient.request("session/prompt", { sessionId: nativeId, prompt: content }, 0));
      },
      cancel: (): void => {
        const activeClient = this.#client;
        if (!activeClient || activeClient !== client || this.#stopping || this.#external.get(nativeId) !== entry) return;
        activeClient.notify("session/cancel", { sessionId: nativeId });
      },
      setConfigOption: async (configId: string, value: string): Promise<AgyOptions | undefined> => {
        const activeClient = ensureOpen();
        const res = record(await activeClient.request("session/set_config_option", { sessionId: nativeId, configId, value }, 30_000));
        const parsed = agyOptions(res.configOptions);
        if (parsed) entry.configOptions = parsed;
        return parsed;
      },
      close: async (): Promise<void> => {
        if (this.#external.get(nativeId) !== entry) return;
        this.#external.delete(nativeId);
        const activeClient = this.#client;
        if (activeClient && activeClient === client && !this.#stopping && activeClient.supportsClose) {
          await activeClient.request("session/close", { sessionId: nativeId }).catch(() => {});
        }
      },
    };
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    if (archived) return [];
    const client = this.#client;
    if (!client || this.#stopping) throw new Error(this.#reason || "Antigravity CLI 已断开");
    return this.#listing ??= this.#list(client).finally(() => { this.#listing = undefined; });
  }

  async #list(client: AgyConnection): Promise<AgentSessionSummary[]> {
    const sessions = new Map<string, AgentSessionSummary>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let complete = true;
    const deadline = performance.now() + 10_000;
    try {
      do {
        const budget = Math.min(5_000, Math.floor(deadline - performance.now()));
        if (budget <= 0) { complete = false; break; }
        const page = record(await client.request("session/list", cursor ? { cursor } : {}, budget));
        if (client !== this.#client || !Array.isArray(page.sessions) || page.sessions.length > 2_000) throw new Error("无效的 Antigravity 会话目录");
        for (const item of page.sessions) {
          const row = record(item);
          if (!validId(row.sessionId) || !validCwd(row.cwd)) { complete = false; continue; }
          if (this.#isHidden(row.sessionId)) continue;
          const sessionId = publicId(row.sessionId);
          if (sessions.has(sessionId) && sessions.get(sessionId)?.cwd !== row.cwd) { complete = false; continue; }
          const name = clippedTitle(row.title);
          sessions.set(sessionId, { sessionId, cwd: row.cwd, agentKind: AGY_KIND, hostname: localHostname(),
            ...(name ? { name } : {}), createdAt: 0, modifiedAt: epochTime(row.updatedAt), messageCount: 0 });
        }
        if (page.nextCursor != null && typeof page.nextCursor !== "string") complete = false;
        cursor = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined;
        if (cursor && (cursor.length > 4096 || cursors.has(cursor) || cursors.size >= 32 || sessions.size >= 8_000)) {
          complete = false; break;
        }
        if (cursor) cursors.add(cursor);
      } while (cursor);
    } catch { complete = false; }
    if (client !== this.#client) throw new Error("Antigravity CLI 连接已变化");
    if (!complete) {
      for (const [id, row] of this.#lastCatalog) {
        const nativeId = isAgyId(id) ? id.slice(4) : id;
        if (!this.#isHidden(nativeId) && !sessions.has(id) && sessions.size < 10_000) sessions.set(id, row);
      }
    }
    for (const id of [...sessions.keys()]) {
      const nativeId = isAgyId(id) ? id.slice(4) : id;
      if (this.#isHidden(nativeId)) sessions.delete(id);
    }
    this.#catalogComplete = complete;
    this.#lastCatalog = sessions;
    const result = new Map(sessions);
    for (const [id, session] of this.#active) {
      const name = session.hasLiveTitle ? session.row.name : sessions.get(id)?.name ?? session.row.name;
      result.set(id, { ...session.row, ...(name === undefined ? {} : { name }) });
    }
    return [...result.values()];
  }

  async setArchived(): Promise<void> { throw new Error("Antigravity CLI ACP 不支持归档"); }
  async sessionConfiguration(cwd: string) {
    await this.#checkDirectory(cwd);
    return { binding: "agy-acp-v1:isolated", defaults: {}, models: [], permissions: agyPermissionMetadata("ask").permissionManagement!.settings };
  }
  syncNotifications(runtimeId: string): void {
    const session = this.#active.get(runtimeId);
    if (session) this.#send(session, { type: "interaction.snapshot", requests: session.approvals.requests() });
  }
  announce(runtimeId?: string): void {
    const client = this.#client;
    if (!client || this.#stopping) return;
    const targets = runtimeId === undefined ? [...this.#active.values()]
      : this.#active.has(runtimeId) ? [this.#active.get(runtimeId)!] : [];
    for (const session of targets) {
      this.#capabilities(session, client);
      this.#send(session, { type: "delivery.snapshot", items: [...session.deliveries.values()].map(({ queueId, text, delivery, state, error }) => ({ queueId, text, delivery, state, ...(error ? { error } : {}) })), complete: session.deliveries.size < 96 });
      this.#send(session, { type: "interaction.snapshot", requests: session.approvals.requests() });
      this.#send(session, { type: "execution.tasks", tasks: session.tasks.snapshot() });
      session.tasks.scheduleRefresh(0);
    }
  }

  async #checkDirectory(cwd: string): Promise<void> {
    if (!validCwd(cwd) || !await stat(cwd).then(s => s.isDirectory(), () => false)) throw new ActivationError("cwd_missing", "工作目录不可用");
  }
  directoryEntries(): RuntimeMetadata[] { return [...this.#active.values()].map(session => this.#metadata(session)); }
  async readSessionEntry(runtimeId: string, sessionId: string, entryId: string) {
    return runtimeId === sessionId ? this.#active.get(runtimeId)?.source.entry(entryId) : undefined;
  }

  activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (target.type === "new") return this.#admitActivation(target, context);
    if (!isAgyId(target.sessionId)) return Promise.reject(new ActivationError("session_not_found", "不属于 Antigravity CLI 的会话"));
    const prior = this.#activations.get(target.sessionId);
    if (prior) return prior;
    const operation = this.#admitActivation(target, context).finally(() => this.#activations.delete(target.sessionId));
    this.#activations.set(target.sessionId, operation);
    return operation;
  }

  async #admitActivation(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (this.#admittedActivations >= 8 || (this.#active.size + this.#admittedActivations >= 64 && !(target.type === "resume" && this.#active.has(target.sessionId))))
      throw new ActivationError("spawn_failed", "Antigravity session limit reached");
    this.#admittedActivations++;
    try { return await this.#activate(target, context); }
    finally { this.#admittedActivations--; }
  }

  async #activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    const client = this.#client;
    if (!client || this.#stopping) throw new ActivationError("agent_unsupported", this.#reason);
    const approvalMode = chosenConfiguration(context?.configuration);
    const requireCurrent = () => {
      context?.requireCurrent?.();
      if (client !== this.#client || this.#stopping) throw new ActivationError("spawn_failed", "Antigravity CLI 连接已变化");
    };
    requireCurrent();
    let nativeId: string;
    let row: AgentSessionSummary;
    const replay: Replay = { messages: [], tools: new Map(), bytes: 0, overflow: false };
    if (target.type === "resume") {
      const active = this.#active.get(target.sessionId);
      if (active?.closing) throw new ActivationError("spawn_failed", "Antigravity 会话正在关闭");
      if (active) return { sessionId: target.sessionId, spawnMode: "headless" };
      const existing = (await this.catalog()).find(item => item.sessionId === target.sessionId);
      if (!existing) throw new ActivationError(this.#catalogComplete ? "session_not_found" : "spawn_failed", "未确认 Antigravity 会话");
      row = existing;
      nativeId = row.sessionId.slice(4);
      await this.#checkDirectory(row.cwd);
      requireCurrent();
      this.#loading.set(nativeId, replay);
      try {
        const loaded = record(await client.request("session/load", { sessionId: nativeId, cwd: row.cwd, mcpServers: [] }, 120_000));
        const options = agyOptions(loaded.configOptions);
        if (options) replay.options = options;
      } catch { throw new ActivationError("spawn_failed", "无法加载 Antigravity 会话"); }
      finally { this.#loading.delete(nativeId); }
      if (replay.overflow) {
        if (client.supportsClose) await client.request("session/close", { sessionId: nativeId }).catch(() => {});
        throw new ActivationError("spawn_failed", "Antigravity 会话历史超过接入上限");
      }
    } else {
      const cwd = target.cwd;
      await this.#checkDirectory(cwd);
      requireCurrent();
      const result = record(await client.request("session/new", { cwd, mcpServers: [] }).catch(() => {
        throw new ActivationError("spawn_failed", "Antigravity 会话创建未确认");
      }));
      if (!validId(result.sessionId)) throw new ActivationError("spawn_failed", "Antigravity 未返回有效的会话身份");
      nativeId = result.sessionId;
      if (this.#active.has(publicId(nativeId)) || this.#external.has(nativeId)) throw new ActivationError("spawn_failed", "Duplicate Antigravity session identity");
      const options = agyOptions(result.configOptions);
      if (options) replay.options = options;
      row = { sessionId: publicId(nativeId), cwd, agentKind: AGY_KIND, hostname: localHostname(), createdAt: Date.now(), modifiedAt: Date.now(), messageCount: 0 };
    }
    const result = { sessionId: row.sessionId, spawnMode: "headless" as const };
    try {
      await context?.onCreated?.(result);
      requireCurrent();
    } catch (error) {
      // The native identity is kept for later explicit recovery. Release just
      // this unpublished attachment, not the session history or another owner.
      if (client === this.#client && !this.#stopping && client.supportsClose) {
        await client.request("session/close", { sessionId: nativeId }, 5_000).catch(() => {});
      }
      throw error;
    }
    const id = result.sessionId;
    const source = new RecoverableSessionSource(id, event => this.#sink(event, id), { coalesceMs: 40 });
    const entries: RemoteSessionEntry[] = [];
    for (const message of replay.messages) append(entries, message);
    const approvals = new AgyApprovals(id, event => this.#sink(event, id), () => {
      const current = this.#active.get(id);
      if (current && !this.#stopping && !current.closing) current.tasks.setWaitingChildren(current.approvals.waitingChildIds());
    });
    const brainDir = this.options?.brainDir ?? client.brainDir;
    const tasks = new AgyAgentTasks(nativeId, {
      brainDir,
      connectedAtMs: this.#connectedAt,
      ...(this.options?.taskPollMs === undefined ? {} : { pollMs: this.options.taskPollMs }),
      onChange: next => {
        const current = this.#active.get(id);
        if (current && current.tasks === tasks && !this.#stopping && !current.closing) {
          this.#send(current, { type: "execution.tasks", tasks: next });
        }
      },
    });
    const receipts = this.#recentReceipts.get(id) ?? new Map<string, Receipt>();
    this.#recentReceipts.delete(id);
    this.#recentReceipts.set(id, receipts);
    if (this.#recentReceipts.size > 128) {
      const inactive = [...this.#recentReceipts.keys()].find(key => key !== id && !this.#active.has(key));
      if (inactive) this.#recentReceipts.delete(inactive);
    }
    const session: Active = { nativeId, row: { ...row, ...(replay.title === undefined ? {} : { name: replay.title }), messageCount: entries.length }, entries, source, preparer: new SessionSyncPreparer(), receipts, turn: undefined, queue: [], deliveries: new Map(),
      approvals, approvalMode, tasks, generation: randomUUID(), closing: false, bytes: replay.bytes, hasLiveTitle: replay.title !== undefined, options: replay.options ?? {},
      configuring: false, configRevision: 0, context: replay.context };
    this.#active.set(id, session);
    source.transaction(() => { source.reconcile(entries, entries.at(-1)?.entryId ?? null); source.setAvailability(true, true); });
    this.#publish(session);
    this.announce(id);
    this.onCatalogChange?.();
    if (target.type === "new" && context?.workerSelection) {
      const workerBinding = await this.prepareWorker(id, session.generation, context.workerSelection, requireCurrent);
      return { ...result, workerBinding };
    }
    return result;
  }

  #cancelRequest(rpc: AcpRequest): void {
    if (rpc.method === "session/request_permission") cancelAgyPermission(rpc);
    else if (rpc.method === "elicitation/create") rpc.respond({ action: "decline" });
    else rpc.reject("Unsupported ACP client method");
  }

  #request(rpc: AcpRequest): void {
    if (validId(rpc.params.sessionId)) {
      const external = this.#external.get(rpc.params.sessionId);
      if (external) {
        if (!external.callbacks.onRequest) {
          this.#cancelRequest(rpc);
          return;
        }
        let pending: Promise<unknown>;
        try {
          pending = Promise.resolve(external.callbacks.onRequest(rpc.method, rpc.params));
        } catch {
          this.#cancelRequest(rpc);
          return;
        }
        void pending.then(
          result => {
            try {
              if (result === undefined) this.#cancelRequest(rpc);
              else rpc.respond(result);
            } catch { /* Already disconnected. */ }
          },
          () => {
            try { this.#cancelRequest(rpc); } catch { /* Already disconnected. */ }
          },
        );
        return;
      }
    }
    const session = validId(rpc.params.sessionId) ? this.#active.get(publicId(rpc.params.sessionId)) : undefined;
    if ((rpc.method !== "session/request_permission" && rpc.method !== "elicitation/create") || !session || session.closing) {
      this.#cancelRequest(rpc); return;
    }
    const id = record(rpc.params.toolCall).toolCallId;
    const childId = agyChildIdFromToolCallId(id);
    const activeChildRequest = childId !== undefined && session.tasks.has(childId) && session.tasks.hasActiveTasks();
    if ((!session.turn || session.turn.stopping) && !activeChildRequest) {
      this.#cancelRequest(rpc); return;
    }
    const tracked = typeof id === "string" && session.turn ? session.turn.tools.get(id) : undefined;
    const mode = session.turn?.sent && tracked?.summary.phase !== "finished" ? session.approvalMode : "ask";
    session.approvals.add(rpc, mode, tracked?.kind);
  }

  async #close(session: Active, client: AgyConnection, commandId: string): Promise<void> {
    session.closing = true;
    session.approvals.clear("owner_closed");
    try {
      await client.request("session/close", { sessionId: session.nativeId });
      if (this.#client !== client || this.#active.get(session.row.sessionId) !== session) throw new AcpUnconfirmedError("Connection changed");
      session.tasks.dispose();
      if (session.turn) this.#finish(session, "unconfirmed");
      this.#declineQueue(session);
      this.#result(session, commandId, "success");
      session.source.flushPending();
      this.#active.delete(session.row.sessionId);
      this.onOffline?.(this.#metadata(session), "session_closed");
      this.onCatalogChange?.();
    } catch (error) {
      this.#result(session, commandId, error instanceof AcpUnconfirmedError ? "unconfirmed" : "failure", "session_close_unconfirmed");
    } finally { session.closing = false; }
  }

  #metadata(session: Active): RuntimeMetadata {
    return { runtimeId: session.row.sessionId, sessionId: session.row.sessionId, name: "Antigravity CLI", cwd: session.row.cwd,
      hostname: session.row.hostname, ...(session.row.name === undefined ? {} : { sessionName: session.row.name }),
      status: session.turn ? "running" : "idle", sessionGraphSync: true, sessionLeafId: session.entries.at(-1)?.entryId ?? null,
      ...agyOptionMetadata(session.options), ...agyPermissionMetadata(session.approvalMode),
      ...(session.context ? { contextUsage: session.context } : {}),
      currentTurnConfigurationSupported: false, steerSupported: true };
  }
  #capabilities(session: Active, client: AgyConnection): void {
    const commands = agyOptionCommands(session.options);
    if (client.supportsClose) commands.push({ name: RUNTIME_CLOSE_CAPABILITY, source: "builtin", closeGeneration: session.generation });
    this.#send(session, { type: "runtime.capabilities", capabilities: { commands } });
  }

  /** The fresh attachment is the probe. Never issue a second session/new for its catalog. */
  async prepareWorker(id: string, generation: string, requested: WorkerSelection, requireCurrent?: () => void): Promise<WorkerBinding> {
    const session = this.#active.get(id), client = this.#client;
    if (!session || !client || session.generation !== generation || session.configuring || session.workerMutationPending) throw new Error("AGY 新会话已变化或正在配置");
    const check = () => {
      requireCurrent?.();
      if (this.#client !== client || this.#active.get(id) !== session || this.#stopping || session.closing ||
        session.turn || session.queue.length || session.receipts.size || session.entries.length) throw new Error("AGY 新会话已变化或非空");
    };
    check();
    session.configuring = true;
    const confirmed: WorkerSelection = {};
    const initialModel = session.options.model;
    if (initialModel && requested.model === undefined) confirmed.model = initialModel.current;
    try {
      for (const name of ["model", "thinking"] as const) {
        const request = requested[name];
        if (request === undefined) continue;
        const option = session.options[name];
        if (!option) throw new Error(`AGY 未提供 ${name} 选项`);
        const value = resolveWorkerChoice(name, request, option.choices);
        check();
        const revision = session.configRevision;
        // Even an apparently matching selection may be stale after a timed-out write.
        // ACP request owns the JSON-RPC id. A notification cannot acknowledge this write.
        const response = await this.#workerOptionReply(session, client, option.id, value);
        check();
        const next = agyOptions(response.configOptions);
        if (!next || next[name]?.id !== option.id || next[name]?.current !== value ||
            (session.configRevision !== revision && JSON.stringify(session.options) !== JSON.stringify(next))) {
          throw new Error(`AGY ${name} 回执未确认或与更新冲突`);
        }
        if (session.configRevision === revision) this.#applyOptions(session, client, next);
        confirmed[name] = value;
      }
      if (initialModel && session.options.model?.id !== initialModel.id) throw new Error("AGY 模型选择器已改变");
      check();
      this.#verifySelection(session, confirmed, requested);
      session.workerFirstPending = true;
      return { requested, confirmed, generation, revision: session.configRevision };
    } catch (error) {
      check();
      const options = (["model", "thinking"] as const).map(name => `${name}: ${choicesText(session.options[name]?.choices ?? [])}`);
      const reason = error instanceof Error ? error.message.slice(0, 300) : "AGY 配置未确认";
      return { requested, confirmed, generation, revision: session.configRevision, blocked: `${reason}；首句未发送。${options.join("；")}` };
    } finally { session.configuring = false; }
  }

  async #workerOptionReply(session: Active, client: AgyConnection, configId: string, value: string): Promise<JsonObject> {
    // The generic ACP mutation timeout kills the shared connection. Bound this wait
    // locally instead, and quarantine just this session until the original RPC settles.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = client.request("session/set_config_option", { sessionId: session.nativeId, configId, value }, 0);
    session.workerMutationPending = true;
    try {
      return record(await Promise.race([
        pending.finally(() => { delete session.workerMutationPending; }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new AcpUnconfirmedError("AGY 配置超时，等待原命令完成")), 15_000);
        }),
      ]));
    } finally { clearTimeout(timer); }
  }

  #verifySelection(session: Active, confirmed: WorkerSelection, requested: WorkerSelection): void {
    assertWorkerSelection(confirmed, agyOptionMetadata(session.options).modelSelection ?? {});
    for (const name of ["model", "thinking"] as const) {
      if (requested[name] !== undefined && resolveWorkerChoice(name, requested[name], session.options[name]?.choices ?? []) !== confirmed[name]) {
        throw new Error(`AGY ${name} 选项已变化`);
      }
    }
  }

  /** Keep the same generation/revision fence for later worker messages after an ordinary menu change. */
  workerConfigurationStamp(id: string) {
    const session = this.#active.get(id);
    return session && !session.workerFirstPending && !session.closing
      ? { generation: session.generation, revision: session.configRevision } : undefined;
  }

  /** Distinguish actual acceptance from slash/user_message dispatch merely being handled. */
  async sendWorkerPrompt(id: string, commandId: string, text: string, binding?: WorkerBinding): Promise<boolean> {
    const session = this.#active.get(id), client = this.#client;
    if (!session || !client || this.#stopping || session.closing || session.configuring || session.turn || session.queue.length || session.receipts.has(commandId)) return false;
    if (binding) {
      if (binding.blocked) return false;
      if (session.workerFirstPending && (session.receipts.size || session.entries.length || binding.generation !== session.generation)) return false;
      try {
        this.#verifySelection(session, binding.confirmed, binding.requested);
      } catch {
        return false;
      }
    }
    return new Promise(resolve => {
      this.#submit(session, client, commandId, { type: "user_message", messageId: commandId, text }, binding, resolve);
      if (!session.receipts.has(commandId)) resolve(false);
    });
  }

  async #setOption(session: Active, client: AgyConnection, commandId: string, name: AgySetting, value: string): Promise<void> {
    const option = session.options[name];
    if (!option?.choices.some(item => item.value === value) || session.turn || session.configuring || session.workerMutationPending || session.queue.length) {
      this.#result(session, commandId, "failure", "configuration_unavailable"); return;
    }
    if (option.current === value) { this.#result(session, commandId, "success"); return; }
    session.configuring = true;
    const revision = session.configRevision;
    try {
      const response = record(await client.request("session/set_config_option", { sessionId: session.nativeId, configId: option.id, value }));
      if (this.#client !== client || this.#active.get(session.row.sessionId) !== session) throw new AcpUnconfirmedError("Connection changed");
      const next = agyOptions(response.configOptions);
      if (next && revision === session.configRevision) this.#applyOptions(session, client, next);
      if (session.options[name]?.current !== value || session.options[name]?.id !== option.id) throw new AcpUnconfirmedError("Configuration did not reconcile");
      this.#result(session, commandId, "success");
    } catch (error) {
      this.#result(session, commandId, error instanceof AcpUnconfirmedError ? "unconfirmed" : "failure", "configuration_unconfirmed");
    } finally { session.configuring = false; }
  }

  #applyOptions(session: Active, client: AgyConnection, options: AgyOptions): void {
    session.configRevision++;
    session.options = options;
    this.#publish(session);
    this.#capabilities(session, client);
  }

  #send(session: Active, event: RuntimeEvent): void { this.#sink(event, session.row.sessionId); }
  #publish(session: Active): void { this.onMetadataChange?.(this.#metadata(session)); }
  #result(session: Active, commandId: string, status: Receipt["status"] | "not_cancelable" | "message_id_conflict" | "already_delivered", error?: string): void {
    this.#send(session, { type: "command.result", commandId, status,
      ok: ["pending", "success", "cancelled", "already_delivered"].includes(status), ...(error ? { error } : {}) });
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    const session = this.#active.get(runtimeId), client = this.#client;
    if (!session || !client || this.#stopping) return "offline";
    if (session.closing && command.type !== "session.sync") { this.#result(session, commandId, "failure", "session_closing"); return "handled"; }
    switch (command.type) {
      case "slash.execute":
        if (command.name !== "model" && command.name !== "thinking") return "unsupported";
        void this.#setOption(session, client, commandId, command.name, command.args);
        break;
      case "permissions.update":
        if (command.settingId !== AGY_APPROVAL_SETTING || !isAgyApprovalMode(command.value)) {
          this.#result(session, commandId, "failure", "configuration_unavailable"); break;
        }
        if (session.approvalMode !== command.value) {
          // New requests use the new policy. Already displayed cards remain user decisions.
          session.approvalMode = command.value;
          this.#publish(session);
        }
        this.#result(session, commandId, "success");
        break;
      case "session.close":
        if (session.configuring) { this.#result(session, commandId, "failure", "configuration_pending"); break; }
        if (!client.supportsClose || command.sessionId !== runtimeId || command.closeGeneration !== session.generation) return "unsupported";
        void this.#close(session, client, commandId);
        break;
      case "interaction.respond":
        try {
          const ok = session.approvals.respond(command);
          this.#result(session, commandId, ok ? "success" : "failure", ok ? undefined : "interaction_changed");
        } catch { this.#result(session, commandId, "unconfirmed", "interaction_unconfirmed"); }
        break;
      case "user_message.cancel": {
        const index = session.queue.findIndex(item => item.id === command.messageId);
        const item = index < 0 ? undefined : session.queue.splice(index, 1)[0];
        if (!item) {
          if (session.deliveries.get(command.messageId)?.state === "delivered") {
            this.#send(session, { type: "command.result", commandId, status: "already_delivered", ok: false });
          } else this.#result(session, commandId, "not_cancelable");
          break;
        }
        const receipt = session.receipts.get(item.id);
        if (receipt) receipt.status = "cancelled";
        this.#delivery(session, item, "cancelled");
        this.#result(session, commandId, "cancelled");
        break;
      }
      case "session.sync":
        if (command.sessionId !== runtimeId) { this.#result(session, commandId, "failure", "session_mismatch"); break; }
        session.source.flushPending();
        this.#send(session, session.preparer.select({ entries: session.entries, sessionId: runtimeId,
          leafId: session.entries.at(-1)?.entryId ?? null, request: command, source: session.source.published() }));
        this.#capabilities(session, client);
        this.#send(session, { type: "delivery.snapshot", items: [...session.deliveries.values()].map(({ queueId, text, delivery, state, error }) => ({ queueId, text, delivery, state, ...(error ? { error } : {}) })), complete: session.deliveries.size < 96 });
        this.syncNotifications(runtimeId);
        this.#send(session, { type: "execution.tasks", tasks: session.tasks.snapshot() });
        session.tasks.scheduleRefresh(0);
        this.#result(session, commandId, "success"); break;
      case "user_message": this.#submit(session, client, commandId, command); break;
      case "stop":
        if (!session.turn) this.#result(session, commandId, "not_cancelable");
        else {
          try {
            this.#cancelTurn(session, client);
            if (session.turn.stops.size < 64) {
              session.turn.stops.add(commandId);
              this.#result(session, commandId, "pending");
            } else this.#result(session, commandId, "not_cancelable");
          } catch { this.#result(session, commandId, "unconfirmed"); }
        }
        break;
      default: return "unsupported";
    }
    return "handled";
  }

  #cancelTurn(session: Active, client: AgyConnection): void {
    const turn = session.turn;
    if (!turn || turn.stopping) return;
    if (turn.sent) client.notify("session/cancel", { sessionId: session.nativeId });
    turn.stopping = true;
    session.approvals.clear("cancelled");
  }

  #delivery(session: Active, item: Queued, state: QueueEvent["state"], error?: string): void {
    const event = { type: "message.queued" as const, queueId: item.id, text: item.command.text.slice(0, 4096), delivery: item.delivery, state,
      ...(error ? { error } : {}) };
    session.deliveries.set(item.id, event);
    if (session.deliveries.size > 96) {
      const oldestSettled = [...session.deliveries].find(([, value]) => value.state !== "accepted" && value.state !== "unconfirmed");
      if (oldestSettled) session.deliveries.delete(oldestSettled[0]);
      else session.deliveries.delete(session.deliveries.keys().next().value!);
    }
    this.#send(session, event);
  }

  #declineQueue(session: Active): void {
    for (const item of session.queue.splice(0)) {
      const receipt = session.receipts.get(item.id);
      if (receipt) receipt.status = "failure";
      this.#delivery(session, item, "rejected", "Antigravity queued message was not sent");
    }
  }

  #submit(session: Active, client: AgyConnection, commandId: string, command: Prompt, binding?: WorkerBinding, accepted?: (ok: boolean) => void): void {
    if (!command.text.trim() || command.attachments?.some(path => !validCwd(path))) {
      this.#result(session, commandId, "failure", "Invalid Antigravity message"); return;
    }
    const userId = command.messageId ?? randomUUID();
    const fingerprint = createHash("sha256").update(JSON.stringify([command.text, command.attachments ?? [], command.delivery ?? null])).digest("base64url");
    const previous = session.receipts.get(userId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) { this.#result(session, commandId, "message_id_conflict"); return; }
      const delivery = session.deliveries.get(userId);
      if (delivery?.state === "accepted") { this.#send(session, delivery); this.#result(session, commandId, "success"); return; }
      if (previous.status === "pending" && session.turn?.user.messageId === userId && session.turn.commands.size < 64) session.turn.commands.add(commandId);
      this.#result(session, commandId, previous.status === "success" ? "already_delivered" : previous.status);
      return;
    }
    if (session.configuring || session.workerMutationPending || !command.delivery && (session.turn || session.queue.length)) {
      this.#result(session, commandId, "failure", "runtime_busy"); return;
    }
    if (session.receipts.size >= 2_048 || session.bytes >= maxProjectionBytes || session.entries.length >= 20_000 || session.queue.length >= 16) {
      this.#result(session, commandId, "failure", "Antigravity session projection limit reached"); return;
    }
    session.receipts.set(userId, { fingerprint, status: "pending" });
    if (command.delivery && (session.turn || session.queue.length)) {
      const item: Queued = { id: userId, command, delivery: command.delivery };
      // Same immediate-send semantics as Codex CLI: cancel then dispatch a new turn,
      // never a second simultaneous session/prompt or a guessed acknowledgement.
      if (command.delivery === "steer") {
        try { this.#cancelTurn(session, client); }
        catch { session.receipts.delete(userId); this.#result(session, commandId, "failure", "interrupt_unconfirmed"); return; }
        session.queue.unshift(item);
      } else session.queue.push(item);
      this.#delivery(session, item, "accepted");
      this.#result(session, commandId, "success");
      return;
    }
    void this.#prompt(session, client, userId, command, commandId, undefined, binding, accepted);
  }

  async #prompt(session: Active, client: AgyConnection, userId: string, command: Prompt, commandId?: string, queued?: Queued, binding?: WorkerBinding, accepted?: (ok: boolean) => void): Promise<void> {
    const startedAt = Date.now();
    // Keep turn.user and the ACP prompt identical so live display, persisted entries and session/load replay agree.
    const promptText = agyPromptText(command.text, command.attachments);
    const turn: Turn = { id: randomUUID(), startedAt, stops: new Set(), commands: new Set(commandId === undefined ? [] : [commandId]),
      ...(queued ? { queued } : {}),
      projectedBytes: session.bytes + Buffer.byteLength(promptText), sent: false, stopping: false, overflow: false, tools: new Map(),
      user: { messageId: userId, role: "user", content: [{ type: "text", text: promptText }], timestamp: startedAt },
      persistedMessages: [] };
    session.turn = turn;
    session.tasks.setTurnRunning(true);
    if (commandId !== undefined) this.#result(session, commandId, "pending");
    this.#live(session, turn.user);
    const started = { type: "turn.started" as const, turnId: turn.id, startedAt };
    session.source.observe(started);
    this.#send(session, started);
    this.#publish(session);
    let status: Receipt["status"];
    try {
      if (this.fence && !await this.fence(session.nativeId, userId)) throw new AcpUnconfirmedError("Antigravity message identity already submitted");
      if (client !== this.#client || session.turn !== turn || this.#stopping) return;
      if (turn.stopping || session.closing) { this.#finish(session, "cancelled"); return; }
      if (binding) {
        if (this.#active.get(session.row.sessionId) !== session || session.configRevision !== binding.revision ||
            session.generation !== binding.generation) throw new AcpUnconfirmedError("AGY configuration changed");
        this.#verifySelection(session, binding.confirmed, binding.requested);
      }
      if (client.connected === false) throw new Error("Antigravity CLI 已离线");
      turn.sent = true;
      // Orbis has already staged these as Host paths. Do not read the local file or add unnegotiated ACP client FS tools.
      // Like DSH ACP, the response ends the whole turn, not just admission. A quiet tool can run for hours.
      const pending = client.request("session/prompt", { sessionId: session.nativeId, prompt: [{ type: "text", text: promptText }] }, 0);
      if (queued) {
        // The turn now owns this input on ACP. Publish its live bubble before retiring the queue row.
        session.source.flushPending();
        this.#delivery(session, queued, "delivered");
      }
      if (binding) delete session.workerFirstPending;
      accepted?.(true);
      const result = record(await pending);
      status = turn.overflow ? "unconfirmed" : result.stopReason === "cancelled" ? "cancelled"
        : ["end_turn", "max_tokens", "max_turn_requests", "refusal"].includes(String(result.stopReason)) ? "success" : "unconfirmed";
    } catch (error) { status = error instanceof AcpUnconfirmedError ? "unconfirmed" : "failure"; }
    finally { accepted?.(false); }
    if (session.turn === turn) this.#finish(session, status);
  }

  #live(session: Active, message: ChatMessage): void {
    session.source.upsertMessage({ message: { ...message, content: message.content.map(block => ({ ...block })) }, finished: false, contentComplete: false });
  }

  // A completed message can leave live state before the native prompt settles.
  #commit(session: Active, message?: ChatMessage): void {
    const turn = session.turn!;
    const messages = turn.persistedMessages.length ? [] : [turn.user];
    if (message) messages.push(message);
    if (!messages.length) return;
    for (const item of messages) {
      turn.persistedMessages.push({ messageId: item.messageId, entryId: append(session.entries, item) });
      const block = item.content[0];
      if (block && "text" in block) session.bytes += Buffer.byteLength(block.text);
      if (item.role !== "tool") this.#send(session, { type: "message.finished", message: item });
    }
    session.source.reconcile(session.entries, session.entries.at(-1)!.entryId);
    session.row.messageCount = session.entries.length;
  }

  #finish(session: Active, status: Receipt["status"]): void {
    const turn = session.turn!;
    session.approvals.clear("cancelled");
    const receipt = session.receipts.get(turn.user.messageId);
    if (receipt) receipt.status = status;
    for (const id of turn.commands) this.#result(session, id, status, status === "failure" ? "Antigravity CLI 未完成回合" : undefined);
    const { persistedMessages } = turn;
    const confirmed = status === "success" || status === "cancelled" && (!!turn.assistant || persistedMessages.length > 0);
    const userPersisted = confirmed || persistedMessages.length > 0;
    if (turn.queued) {
      if (userPersisted) {
        if (session.deliveries.get(turn.queued.id)?.state !== "delivered") this.#delivery(session, turn.queued, "delivered");
      } else {
        this.#delivery(session, turn.queued, status === "unconfirmed" ? "unconfirmed" : status === "cancelled" ? "cancelled" : "rejected");
      }
    }
    if (confirmed) this.#commit(session, turn.assistant);
    session.turn = undefined;
    session.tasks.setTurnRunning(false);
    const finished: RuntimeEvent = { type: "turn.finished", turnId: turn.id, startedAt: turn.startedAt,
      durationMs: Math.max(0, Date.now() - turn.startedAt), outcome: status === "success" ? "completed"
        : status === "cancelled" ? "cancelled" : status === "failure" ? "failed" : "unknown", persistedMessages };
    this.#send(session, finished);
    session.source.transaction(() => {
      session.source.observe(finished);
      session.source.discardLiveMessage(turn.user.messageId);
      if (turn.assistant) session.source.discardLiveMessage(turn.assistant.messageId);
      for (const { summary } of turn.tools.values()) session.source.discardLiveMessage(summary.tool.toolCallId);
    });
    for (const id of turn.stops) this.#result(session, id, status === "cancelled" ? "success" : status === "unconfirmed" ? "unconfirmed" : "not_cancelable");
    if (persistedMessages.length) { session.row.modifiedAt = Date.now(); this.onCatalogChange?.(); }
    if (this.isReady()) this.#publish(session);
    if (status === "unconfirmed" || status === "failure") this.#declineQueue(session);
    else queueMicrotask(() => {
      const client = this.#client;
      if (!client || session.turn || session.closing || this.#active.get(session.row.sessionId) !== session) return;
      if (session.bytes >= maxProjectionBytes || session.entries.length >= 20_000) { this.#declineQueue(session); return; }
      const item = session.queue.shift();
      if (item) void this.#prompt(session, client, item.id, item.command, undefined, item);
    });
  }

  #toolSummary(sessionId: string, nativeId: string, update: JsonObject, order: number, previous?: ToolSummary, turnId?: string): ToolSummary {
    const name = clippedToolName(update.title);
    const phase = update.status === "completed" || update.status === "failed" ? "finished"
      : update.status === "in_progress" ? "running" : previous?.phase ?? "started";
    return createToolSummary({ tool: { agent: { hostId: this.hostId, agentKind: AGY_KIND, sessionId },
      toolCallId: `agy-tool:${createHash("sha256").update(JSON.stringify([sessionId, nativeId])).digest("hex")}` },
      toolName: name || previous?.toolName || "Antigravity CLI", phase, ...(turnId ? { turnId } : {}), order: previous?.order ?? order, contents: [],
      ...(phase === "finished" ? { isError: update.status === "failed" } : {}) });
  }

  #tool(sessionId: string, update: JsonObject, active: Active | undefined, replay: Replay | undefined): void {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    if (typeof update.toolCallId !== "string" || !update.toolCallId || update.toolCallId.length > 512) return;
    const key = update.toolCallId;
    if (replay && !replay.overflow) {
      const previous = replay.tools.get(key);
      if (!previous && (replay.tools.size >= 2_000 || replay.messages.length >= 20_000)) { replay.overflow = true; return; }
      if (!previous && update.sessionUpdate !== "tool_call") return;
      if (previous?.toolSummary?.phase === "finished") return;
      const summary = this.#toolSummary(sessionId, key, update, replay.tools.size, previous?.toolSummary);
      if (previous) previous.toolSummary = summary;
      else {
        const message: ChatMessage = { messageId: summary.tool.toolCallId, role: "tool", timestamp: 0, content: [], toolSummary: summary };
        replay.messages.push(message);
        replay.tools.set(key, message);
      }
      return;
    }
    if (active) active.tasks.noteAcpToolUpdate(update);
    const turn = active?.turn;
    if (!active || !turn || turn.overflow) return;
    const previous = turn.tools.get(key);
    if ((!previous && (turn.tools.size >= 128 || update.sessionUpdate !== "tool_call")) || previous?.summary.phase === "finished") return;
    if (!previous && turn.assistant) {
      this.#commit(active, turn.assistant);
      delete turn.assistant;
    }
    const summary = this.#toolSummary(sessionId, key, update, turn.tools.size, previous?.summary, turn.id);
    const kind = update.kind == null ? previous?.kind : typeof update.kind === "string" && update.kind.length <= 32 ? update.kind : "unknown";
    turn.tools.set(key, { summary, kind });
    const message: ChatMessage = { messageId: summary.tool.toolCallId, role: "tool", timestamp: Date.now(), content: [], toolSummary: summary };
    if (summary.phase === "finished") this.#commit(active, message);
    else this.#live(active, message);
  }

  #update(method: string, params: JsonObject): void {
    if (method !== "session/update" || !validId(params.sessionId)) return;
    const update = record(params.update);
    const external = this.#external.get(params.sessionId);
    if (external) {
      if (update.sessionUpdate === "config_option_update") {
        const options = agyOptions(update.configOptions);
        if (options) external.configOptions = options;
      }
      if (!external.suppressUpdates) external.callbacks.onUpdate(update);
      return;
    }
    const piece = chunk(update);
    const replay = this.#loading.get(params.sessionId);
    const active = this.#active.get(publicId(params.sessionId));
    if (!piece) {
      switch (update.sessionUpdate) {
        case "config_option_update": {
          const options = agyOptions(update.configOptions);
          if (options && replay) replay.options = options;
          if (active && this.#client) this.#applyOptions(active, this.#client, options ?? {});
          break;
        }
        case "session_info_update": {
          if (update.title !== null && typeof update.title !== "string") break;
          if (active) active.hasLiveTitle = true;
          const title = clippedTitle(update.title);
          if (replay) replay.title = title;
          if (active && title !== active.row.name) {
            active.row.name = title;
            this.#publish(active);
            this.onCatalogChange?.();
          }
          break;
        }
        case "usage_update": {
          const { size, used } = update;
          if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || typeof used !== "number" || !Number.isSafeInteger(used) || used < 0) break;
          const context = { tokens: used, contextWindow: size, percent: Math.min(100, used * 100 / size) };
          if (replay) replay.context = context;
          if (active && (active.context?.tokens !== used || active.context.contextWindow !== size)) { active.context = context; this.#publish(active); }
          break;
        }
        default: this.#tool(publicId(params.sessionId), update, active, replay);
      }
      return;
    }
    if (replay) {
      if (replay.overflow) return;
      replay.bytes += Buffer.byteLength(piece.text);
      if (replay.bytes > maxProjectionBytes) { replay.overflow = true; return; }
      for (const { start, content } of textParts(replay.messages.at(-1), piece)) {
        if (start) {
          if (replay.messages.length >= 20_000) { replay.overflow = true; return; }
          replay.messages.push({ messageId: `agy-replay:${replay.messages.length + 1}`, role: piece.role, timestamp: 0, content });
        } else replay.messages.at(-1)!.content = content;
      }
      return;
    }
    const session = active;
    const turn = session?.turn;
    if (!session || !turn || piece.role !== "assistant" || turn.overflow) return;
    turn.projectedBytes += Buffer.byteLength(piece.text);
    if (turn.projectedBytes > maxProjectionBytes || session.entries.length >= 20_000) {
      turn.overflow = true;
      turn.stopping = true;
      session.approvals.clear("cancelled");
      try { this.#client?.notify("session/cancel", { sessionId: session.nativeId }); } catch { /* The close handler settles the pending turn. */ }
      return;
    }
    for (const { start, delta, content } of textParts(turn.assistant, piece)) {
      if (start) {
        if (turn.assistant) this.#commit(session, turn.assistant);
        turn.assistant = { messageId: randomUUID(), role: "assistant", content: [], timestamp: Date.now() };
        this.#send(session, { type: "message.started", message: { ...turn.assistant, content: [] } });
      }
      const message = turn.assistant!;
      message.content = content;
      this.#send(session, { type: "message.delta", messageId: message.messageId, contentType: piece.type, contentIndex: 0, delta });
      this.#live(session, message);
    }
  }
}
