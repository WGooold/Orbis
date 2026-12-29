import { assertWorkerSelection, choicesText, resolveWorkerChoice, type WorkerBinding, type WorkerSelection } from "./bot-worker-selection.js";
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  RecoverableSessionSource, SessionSyncPreparer, RUNTIME_CLOSE_CAPABILITY, WIRE_LIVE_LIMIT_BYTES, createToolSummary, type AgentSessionSummary, type ChatMessage,
  type RemoteSessionEntry, type RuntimeCommand, type RuntimeEvent, type RuntimeMetadata, type SessionSourceEpoch, type ToolSummary,
} from "@orbis/protocol";
import { AcpResponseError, AcpUnconfirmedError, record, type AcpRequest, type JsonObject } from "./acp-client.js";
import type { AgentActivateContext, AgentActivateTarget, AgentBackend, BackendActivation, CommandDispatch } from "./agent-backend.js";
import { AgyAgentTasks, agyChildIdFromToolCallId } from "./agy-agent-tasks.js";
import { AgyProfileLockedError, type AgyConnection } from "./agy-client.js";
import type { AgySubmissionFence } from "./agy-submission-fence.js";
import { AgyApprovals, cancelAgyPermission } from "./agy-approval.js";
import { AGY_APPROVAL_SETTING, agyPermissionMetadata, isAgyApprovalMode, type AgyApprovalMode } from "./agy-permissions.js";
import { agyOptionCommands, agyOptionMetadata, agyOptions, type AgyOptions, type AgySetting } from "./agy-session-options.js";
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
import { localHostname } from "./sessions.js";
import { ActivationError } from "./spawner.js";
import { normalizeWorkspaceCwd, sameWorkspaceCwd } from "./workspace-path.js";

export const AGY_KIND = "agy" as const;
export const isAgyId = (id: unknown): boolean => typeof id === "string" && id.startsWith("agy:");

export type AgyMcpServerSpec =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: "http" | "sse"; name: string; url: string; headers: Array<{ name: string; value: string }> };

export type AgyPromptPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface AgyManagedSessionOptions {
  readonly cwd: string;
  readonly sessionId?: string | null | undefined;
  readonly mcpServers?: readonly AgyMcpServerSpec[] | undefined;
  readonly profile: SessionProfile;
  readonly initialModel?: string | null | undefined;
  readonly initialThinking?: string | null | undefined;
  readonly initialApprovalMode?: AgyApprovalMode | undefined;
  readonly initialNotices?: readonly ChatMessage[] | undefined;
  readonly normalizeReplayedMessage?: ((message: ChatMessage) => ChatMessage | null) | undefined;
  readonly onEvent: (event: RuntimeEvent) => void;
  readonly onMetadataChange: (metadata: RuntimeMetadata) => void;
  readonly onDisconnect?: ((reason: string) => void) | undefined;
  readonly onPreferencesChanged?: ((prefs: {
    model?: string | undefined;
    thinking?: string | undefined;
    approvalMode?: AgyApprovalMode | undefined;
  }) => void) | undefined;
}

type ManagedSessionHooks = {
  readonly onEvent: (event: RuntimeEvent) => void;
  readonly onMetadataChange: (metadata: RuntimeMetadata) => void;
  readonly onDisconnect?: ((reason: string) => void) | undefined;
  readonly onPreferencesChanged?: AgyManagedSessionOptions["onPreferencesChanged"];
};

type ManagedPromptContext = {
  readonly displayText: string;
  readonly promptParts: readonly AgyPromptPart[];
  readonly silentUserBubble?: boolean | undefined;
  readonly onTurnStart?: (() => void) | undefined;
  readonly prepare?: (() => Promise<ManagedSessionPreparedPrompt>) | undefined;
  readonly settle: (outcome: ManagedSessionTurnOutcome) => void;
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
type Queued = { id: string; command: Prompt; delivery: Delivery; managedPrompt?: ManagedPromptContext };
type QueueEvent = Extract<RuntimeEvent, { type: "message.queued" }>;
type Receipt = { fingerprint: string; status: "pending" | "success" | "failure" | "cancelled" | "unconfirmed" };
type Turn = {
  id: string; startedAt: number; user: ChatMessage; assistant?: ChatMessage; persistedMessages: { messageId: string; entryId: string }[];
  stops: Set<string>; commands: Set<string>; projectedBytes: number; sent: boolean; stopping: boolean; overflow: boolean; queued?: Queued;
  tools: Map<string, { summary: ToolSummary; kind: string | undefined; acpTitle?: string | undefined; rawInput?: unknown }>;
  silentUserBubble?: boolean;
  silentTurnBoundaryTagged?: boolean;
  assistantText: string;
  separateParagraph?: boolean;
  settle?: (outcome: ManagedSessionTurnOutcome) => void;
};
type Active = {
  nativeId: string; row: AgentSessionSummary; entries: RemoteSessionEntry[]; source: RecoverableSessionSource;
  preparer: SessionSyncPreparer; receipts: Map<string, Receipt>; turn: Turn | undefined;
  approvals: AgyApprovals; approvalMode: AgyApprovalMode; tasks: AgyAgentTasks; generation: string; closing: boolean; bytes: number; hasLiveTitle: boolean;
  queue: Queued[]; deliveries: Map<string, QueueEvent>;
  workerMutationPending?: boolean;
  workerFirstPending?: boolean;
  options: AgyOptions; configuring: boolean; configRevision: number; context?: RuntimeMetadata["contextUsage"];
  profile: SessionProfile;
  mcpServers?: readonly unknown[];
  managed?: ManagedSessionHooks;
};

type Replay = { profile: SessionProfile; separateParagraph?: boolean; messages: ChatMessage[]; tools: Map<string, ChatMessage>; bytes: number; overflow: boolean; options?: AgyOptions; title?: string; context?: RuntimeMetadata["contextUsage"] };

function append(entries: RemoteSessionEntry[], message: ChatMessage): string {
  const entryId = message.messageId.startsWith("bot-turn:")
    ? `agy-entry:${entries.length + 1}:bot-turn`
    : `agy-entry:${entries.length + 1}`;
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

export class AgyAcpRuntime implements AgentBackend {
  #primedConnection: AgyConnection | undefined;

  primeConnection(client: AgyConnection): void {
    this.#primedConnection = client;
  }
  readonly kind = AGY_KIND;
  readonly archivedCatalogSupported = false;
  readonly #abort = new AbortController();
  readonly #active = new Map<string, Active>();
  readonly #nativeToPublic = new Map<string, string>();
  readonly #loading = new Map<string, Replay>();
  readonly #hiddenNativeIds = new Set<string>();
  #admittedActivations = 0;
  readonly #activations = new Map<string, Promise<BackendActivation>>();
  #opening: Promise<void> | undefined;
  #cleanup: Promise<void> | undefined;
  #reloadingAccount = false;
  #pendingAccountReload = false;
  #accountReloadTask: Promise<void> | undefined;
  #stopping = false;
  #client: AgyConnection | undefined;
  #connectedAt = 0;
  #openingPid: number | undefined;
  #reason = "Antigravity CLI 未连接";
  #profileLocked = false;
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
  get isStarting(): boolean { return this.#opening !== undefined && !this.#reloadingAccount && !this.#stopping; }
  get profileLocked(): boolean { return this.#profileLocked && !this.#client && !this.#reloadingAccount && !this.#stopping; }
  get reason(): string { return (this.#opening && !this.#reloadingAccount) ? "starting" : this.#reason; }
  isReady(): boolean { return (this.#client !== undefined || this.#reloadingAccount) && !this.#stopping; }
  ownsRuntime(id: string): boolean {
    const session = this.#active.get(id);
    return session !== undefined && !session.managed;
  }
  hasConversation(nativeId: string): boolean {
    const pub = isAgyId(nativeId) ? nativeId : publicId(nativeId);
    return this.#active.has(pub) || this.#lastCatalog.has(pub);
  }
  conversationSource(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined {
    if (!this.isReady()) return undefined;
    const session = this.#active.get(runtimeId);
    if (!session || session.managed || session.closing || session.row.sessionId !== sessionId) return undefined;
    return session.source.published().version;
  }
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
    this.#profileLocked = false;
    try {
      await this.#cleanup;
      if (this.#stopping) return;
      const primed = this.#primedConnection;
      this.#primedConnection = undefined;
      client = primed ?? await this.connect(this.#abort.signal);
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
      this.#profileLocked = error instanceof AgyProfileLockedError;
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
    const unconsumed = this.#primedConnection;
    this.#primedConnection = undefined;
    if (unconsumed) await unconsumed.stop().catch(() => {});
    await this.#opening;
    await this.#accountReloadTask;
    const client = this.#client;
    this.#disconnect("Antigravity CLI 已停止");
    await (client?.stop() ?? this.#cleanup);
  }

  #hasBusySession(): boolean {
    if (this.#admittedActivations > 0) return true;
    for (const session of this.#active.values()) {
      if (session.turn !== undefined || session.configuring || session.workerMutationPending || session.closing) {
        return true;
      }
    }
    return false;
  }

  async reloadAccountInPlace(): Promise<void> {
    if (this.#stopping) return;
    if (!this.#client && !this.#reloadingAccount) {
      if (this.#opening) {
        await this.#opening;
        if (!this.#client || this.#stopping) return;
      } else {
        await this.start();
        return;
      }
    }
    if (this.#hasBusySession()) {
      this.#pendingAccountReload = true;
      return;
    }
    if (this.#accountReloadTask) {
      this.#pendingAccountReload = true;
      return this.#accountReloadTask;
    }
    const run = async (): Promise<void> => {
      this.#pendingAccountReload = false;
      this.#reloadingAccount = true;
      const oldClient = this.#client;
      if (oldClient) {
        oldClient.onExit = undefined;
        oldClient.onNotification = undefined;
        oldClient.onRequest = undefined;
      }
      const currentClient = (): AgyConnection | undefined => this.#client;
      this.#client = undefined;
      try {
        await oldClient?.stop().catch(() => {});
        if (this.#stopping) return;
        await this.#open();
        const nextClient = currentClient();
        if (!nextClient || this.#stopping) {
          this.#reloadingAccount = false;
          this.#disconnect(this.#reason);
          return;
        }
        for (const [id, session] of [...this.#active.entries()]) {
          if (this.#stopping || currentClient() !== nextClient) break;
          if (session.closing) continue;
          const prevModel = session.options.model?.current;
          const prevThinking = session.options.thinking?.current;
          const replay: Replay = { profile: session.profile, messages: [], tools: new Map(), bytes: 0, overflow: false };
          this.#loading.set(session.nativeId, replay);
          let reloaded = false;
          try {
            const loaded = record(await nextClient.request("session/load", {
              sessionId: session.nativeId,
              cwd: session.row.cwd,
              mcpServers: session.mcpServers ?? [],
            }, 30_000));
            if (currentClient() === nextClient && !this.#stopping) {
              const parsed = agyOptions(loaded.configOptions) ?? replay.options;
              if (parsed) {
                session.configRevision++;
                session.options = parsed;
              }
              reloaded = true;
            }
          } catch {
            reloaded = false;
          } finally {
            this.#loading.delete(session.nativeId);
          }
          if (!reloaded) {
            if (currentClient() !== nextClient || this.#stopping) break;
            const staleTasks = session.tasks.stale();
            session.tasks.dispose();
            session.approvals.clear("disconnected");
            this.#declineQueue(session);
            session.source.flushPending();
            this.#send(session, { type: "execution.tasks", tasks: staleTasks });
            this.#active.delete(id);
            this.#nativeToPublic.delete(session.nativeId);
            if (session.managed) {
              session.managed.onDisconnect?.("Antigravity 账号已切换");
            } else {
              this.onOffline?.(this.#metadata(session), "Antigravity 账号已切换");
            }
            continue;
          }
          for (const [setting, desired] of [["model", prevModel], ["thinking", prevThinking]] as const) {
            if (!desired) continue;
            const opt = session.options[setting];
            if (!opt || opt.current === desired || !opt.choices.some(c => c.value === desired)) continue;
            try {
              const res = record(await nextClient.request("session/set_config_option", {
                sessionId: session.nativeId,
                configId: opt.id,
                value: desired,
              }, 15_000));
              if (currentClient() === nextClient && this.#active.get(id) === session) {
                const parsed = agyOptions(res.configOptions);
                if (parsed) {
                  session.configRevision++;
                  session.options = parsed;
                }
              }
            } catch {
              // Keep the new account's default option if the prior model is unavailable on this tier.
            }
          }
          this.#publish(session);
          this.#announceSession(session, nextClient);
        }
        this.#catalogComplete = false;
        this.onCatalogChange?.();
      } finally {
        this.#reloadingAccount = false;
      }
      if (!this.#stopping && this.#pendingAccountReload && !this.#hasBusySession()) {
        await run();
      }
    };
    const task = run().finally(() => {
      if (this.#accountReloadTask === task) this.#accountReloadTask = undefined;
    });
    this.#accountReloadTask = task;
    return task;
  }

  #disconnect(disconnectReason?: string): void {
    this.#client = undefined;
    this.#profileLocked = false;
    this.#reason = "Antigravity CLI 已断开";
    const externalReason = disconnectReason || this.#reason;
    this.#catalogComplete = false;
    this.#loading.clear();
    for (const session of this.#active.values()) {
      const staleTasks = session.tasks.stale();
      session.tasks.dispose();
      session.approvals.clear("disconnected");
      if (session.turn) this.#finish(session, "unconfirmed");
      this.#declineQueue(session);
      session.source.flushPending();
      this.#send(session, { type: "execution.tasks", tasks: staleTasks });
      if (session.managed) {
        session.managed.onDisconnect?.(externalReason);
      } else {
        this.onOffline?.(this.#metadata(session), this.#reason);
      }
    }
    this.#active.clear();
    this.#nativeToPublic.clear();
    this.onCatalogChange?.();
    if (!this.#stopping) this.onReadyChange?.();
  }

  #isHidden(nativeId: string): boolean {
    if (this.#hiddenNativeIds.has(nativeId)) return true;
    const mapped = this.#nativeToPublic.get(nativeId);
    const active = mapped ? this.#active.get(mapped) : undefined;
    return active !== undefined && !active.profile.features.catalogVisible;
  }

  registerHiddenSessionId(sessionId: string): void {
    const nativeId = isAgyId(sessionId) ? sessionId.slice(4) : sessionId;
    if (!validId(nativeId)) return;
    this.#hiddenNativeIds.add(nativeId);
    this.#lastCatalog.delete(publicId(nativeId));
  }

  /**
   * ADR-0115: Opens a policy-parameterized AGY session on the exact same standard `Active` state
   * machine (segmentation, contextUsage, background tasks, approvals, replay, readSessionEntry)
   * without duplicating ACP client logic.
   */
  async openManagedSession(options: AgyManagedSessionOptions): Promise<ManagedSessionHandle> {
    if (this.#accountReloadTask) await this.#accountReloadTask;
    const client = this.#client;
    if (!client || this.#stopping) throw new ActivationError("spawn_failed", this.#reason);
    await this.#checkDirectory(options.cwd);
    if (client !== this.#client || this.#stopping) throw new ActivationError("spawn_failed", "Antigravity CLI 连接已变化");

    const mcpServers = options.mcpServers
      ? options.mcpServers.map(server => "type" in server
        ? { type: server.type, name: server.name, url: server.url, headers: server.headers.map(h => ({ name: h.name, value: h.value })) }
        : { name: server.name, command: server.command, args: [...server.args], env: server.env.map(e => ({ name: e.name, value: e.value })) })
      : [];

    const replay: Replay = { profile: options.profile, messages: [], tools: new Map(), bytes: 0, overflow: false };
    let nativeId: string | undefined;
    const requested = typeof options.sessionId === "string" && options.sessionId.length > 0 ? options.sessionId : undefined;
    if (requested !== undefined) {
      const candidate = isAgyId(requested) ? requested.slice(4) : requested;
      if (validId(candidate) && !this.#nativeToPublic.has(candidate) && !this.#loading.has(candidate)) {
        if (!options.profile.features.catalogVisible) {
          this.#hiddenNativeIds.add(candidate);
          this.#lastCatalog.delete(publicId(candidate));
        }
        this.#loading.set(candidate, replay);
        try {
          const loaded = record(await client.request("session/load", { sessionId: candidate, cwd: options.cwd, mcpServers }, 120_000));
          if (client !== this.#client || this.#stopping) throw new ActivationError("spawn_failed", "Antigravity CLI 连接已变化");
          const parsedOptions = agyOptions(loaded.configOptions);
          if (parsedOptions) replay.options = parsedOptions;
          if (!replay.overflow) {
            nativeId = candidate;
          } else if (client.supportsClose) {
            await client.request("session/close", { sessionId: candidate }).catch(() => {});
          }
        } catch (error) {
          if (client !== this.#client || this.#stopping) throw error;
          // Saved session is stale or unavailable; fall back cleanly to a fresh session below.
          replay.messages.length = 0;
          replay.tools.clear();
          replay.bytes = 0;
          replay.overflow = false;
          delete replay.options;
          delete replay.context;
          delete replay.title;
        } finally {
          this.#loading.delete(candidate);
        }
      }
    }

    if (nativeId === undefined) {
      const created = record(await client.request("session/new", { cwd: options.cwd, mcpServers }).catch((error) => {
        throw new ActivationError("spawn_failed", error instanceof Error ? error.message : "Antigravity 会话创建未确认");
      }));
      if (client !== this.#client || this.#stopping) throw new ActivationError("spawn_failed", "Antigravity CLI 连接已变化");
      if (!validId(created.sessionId)) throw new ActivationError("spawn_failed", "Antigravity 未返回有效的会话身份");
      nativeId = created.sessionId;
      if (this.#nativeToPublic.has(nativeId)) throw new ActivationError("spawn_failed", "Duplicate Antigravity session identity");
      const parsedOptions = agyOptions(created.configOptions);
      if (parsedOptions) replay.options = parsedOptions;
      if (!options.profile.features.catalogVisible) {
        this.#hiddenNativeIds.add(nativeId);
        this.#lastCatalog.delete(publicId(nativeId));
      }
    }

    const id = options.profile.publicRuntimeId ?? publicId(nativeId);
    if (this.#active.has(id)) {
      throw new ActivationError("spawn_failed", "Managed Antigravity runtime ID already active");
    }

    const managed: ManagedSessionHooks = {
      onEvent: options.onEvent,
      onMetadataChange: options.onMetadataChange,
      onDisconnect: options.onDisconnect,
      onPreferencesChanged: options.onPreferencesChanged,
    };
    const emitEvent = (event: RuntimeEvent) => {
      if (shouldForwardSessionEvent(event, options.profile)) {
        managed.onEvent(event);
      }
    };
    const source = new RecoverableSessionSource(id, emitEvent, { coalesceMs: 40 });
    const entries: RemoteSessionEntry[] = [];
    for (const rawMessage of replay.messages) {
      const normalized = options.normalizeReplayedMessage ? options.normalizeReplayedMessage(rawMessage) : rawMessage;
      const message = normalized && filterMessageForSessionProfile(normalized, options.profile);
      if (message) append(entries, message);
    }
    for (const notice of options.initialNotices ?? []) {
      if (!entries.some(e => (e.data.message as ChatMessage | undefined)?.messageId === notice.messageId)) {
        append(entries, notice);
      }
    }
    const approvals = new AgyApprovals(
      id,
      emitEvent,
      () => {
        const current = this.#active.get(id);
        if (current && !this.#stopping && !current.closing) {
          current.tasks.setWaitingChildren(current.approvals.waitingChildIds());
          this.#publish(current);
        }
      },
      {
        autoApproveTool: options.profile.autoApproveTool,
        richInteractions: options.profile.features.richInteractions,
      },
    );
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

    const canonicalCwd = normalizeWorkspaceCwd(options.cwd);
    const row: AgentSessionSummary = {
      sessionId: id,
      cwd: canonicalCwd,
      agentKind: AGY_KIND,
      hostname: localHostname(),
      ...(replay.title === undefined ? {} : { name: replay.title }),
      createdAt: Date.now(),
      modifiedAt: Date.now(),
      messageCount: entries.length,
    };
    const session: Active = {
      nativeId,
      row,
      entries,
      source,
      preparer: new SessionSyncPreparer(),
      receipts: new Map(),
      turn: undefined,
      queue: [],
      deliveries: new Map(),
      approvals,
      approvalMode: options.initialApprovalMode ?? "ask",
      tasks,
      generation: randomUUID(),
      closing: false,
      bytes: replay.bytes,
      hasLiveTitle: replay.title !== undefined,
      options: replay.options ?? {},
      configuring: false,
      configRevision: 0,
      context: replay.context,
      profile: options.profile,
      mcpServers,
      managed,
    };
    this.#active.set(id, session);
    this.#nativeToPublic.set(nativeId, id);

    // Apply saved initial model/thinking preferences if offered by this AGY session.
    const applyPref = async (setting: AgySetting, value: string | null | undefined): Promise<void> => {
      if (!value) return;
      const opt = session.options[setting];
      if (!opt || opt.current === value || !opt.choices.some(c => c.value === value)) return;
      try {
        const res = record(await client.request("session/set_config_option", { sessionId: nativeId!, configId: opt.id, value }, 30_000));
        if (this.#client !== client || this.#active.get(id) !== session) return;
        const parsed = agyOptions(res.configOptions);
        if (parsed) {
          session.configRevision++;
          session.options = parsed;
        }
      } catch {
        // Non-fatal: keep AGY's default choice if saved preference is no longer accepted.
      }
    };
    await applyPref("model", options.initialModel);
    await applyPref("thinking", options.initialThinking);

    if (this.#client !== client || this.#active.get(id) !== session || this.#stopping) {
      throw new ActivationError("spawn_failed", "Antigravity CLI 连接已变化");
    }

    source.transaction(() => {
      source.reconcile(entries, entries.at(-1)?.entryId ?? null);
      source.setAvailability(true, true);
    });
    this.#publish(session);
    this.#announceSession(session, client);

    const isAlive = () => this.isReady() && this.#active.get(id) === session && !session.closing;
    const nativeSessionId = publicId(nativeId);

    return {
      kind: AGY_KIND,
      nativeSessionId,
      publicRuntimeId: id,
      isRunning: () => Boolean(session.turn),
      hasPendingInteractions: () => session.approvals.pendingCount > 0,
      metadata: () => this.#metadata(session),
      entries: () => session.entries,
      readSessionEntry: async (entryId: string) => session.source.entry(entryId),
      dispatchCommand: (commandId: string, command: RuntimeCommand) => {
        if (!isAlive()) return "offline";
        return this.dispatchCommand(id, commandId, command);
      },
      submitPrompt: async (request: ManagedSessionPromptRequest): Promise<ManagedSessionTurnOutcome> => {
        if (this.#accountReloadTask) await this.#accountReloadTask;
        const activeClient = this.#client;
        if (!isAlive() || !activeClient) {
          return { ok: false, text: "", outcome: "error", errorMessage: this.#reason || "Antigravity CLI 已断开" };
        }
        const promptParts: AgyPromptPart[] = [{ type: "text", text: request.promptText }];
        for (const img of request.images ?? []) {
          promptParts.push({ type: "image", data: img.data, mimeType: img.mimeType });
        }
        const command: Prompt = {
          type: "user_message",
          text: request.queueText ?? (request.displayText || request.promptText),
          ...(request.messageId ? { messageId: request.messageId } : {}),
          ...(request.attachments && request.attachments.length > 0 ? { attachments: [...request.attachments] } : {}),
          ...(request.delivery ? { delivery: request.delivery } : {}),
        };
        return new Promise<ManagedSessionTurnOutcome>(resolve => {
          let settled = false;
          const settle = (outcome: ManagedSessionTurnOutcome) => {
            if (settled) return;
            settled = true;
            resolve(outcome);
          };
          const managedPrompt: ManagedPromptContext = {
            displayText: request.displayText,
            promptParts,
            silentUserBubble: request.silentUserBubble,
            onTurnStart: request.onTurnStart,
            ...(request.prepare ? { prepare: request.prepare } : {}),
            settle,
          };
          const cmdId = request.commandId ?? `managed:${randomUUID()}`;
          this.#submit(session, activeClient, cmdId, command, undefined, undefined, managedPrompt);
        });
      },
      appendNotice: (message: ChatMessage) => {
        if (session.entries.some(e => (e.data.message as ChatMessage | undefined)?.messageId === message.messageId)) return;
        const entryId = append(session.entries, message);
        session.row.messageCount = session.entries.length;
        session.source.reconcile(session.entries, entryId, [{ entryId, messageId: message.messageId }]);
        session.source.flushPending();
        this.#publish(session);
      },
      announce: () => {
        const activeClient = this.#client;
        if (isAlive() && activeClient) this.#announceSession(session, activeClient);
      },
      syncNotifications: () => {
        if (isAlive()) this.syncNotifications(id);
      },
      stop: async () => {
        const activeClient = this.#client;
        if (!isAlive() || !activeClient || !session.turn) return;
        this.#cancelTurn(session, activeClient);
      },
      close: async () => {
        if (this.#accountReloadTask) await this.#accountReloadTask;
        if (this.#active.get(id) !== session) return;
        const activeClient = this.#client;
        session.closing = true;
        session.approvals.clear("owner_closed");
        session.tasks.dispose();
        if (session.turn && activeClient) {
          this.#cancelTurn(session, activeClient);
          this.#finish(session, "cancelled");
        }
        this.#declineQueue(session);
        session.source.flushPending();
        this.#active.delete(id);
        this.#nativeToPublic.delete(nativeId!);
        if (activeClient && this.#client === activeClient && !this.#stopping && activeClient.supportsClose) {
          await activeClient.request("session/close", { sessionId: nativeId! }, 5_000).catch(() => {});
        }
        session.closing = false;
      },
    };
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    if (archived) return [];
    if (this.#accountReloadTask) await this.#accountReloadTask;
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
          const cwd = normalizeWorkspaceCwd(row.cwd);
          if (sessions.has(sessionId) && !sameWorkspaceCwd(sessions.get(sessionId)?.cwd, cwd)) { complete = false; continue; }
          const name = clippedTitle(row.title);
          sessions.set(sessionId, { sessionId, cwd, agentKind: AGY_KIND, hostname: localHostname(),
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
      if (!session.profile.features.catalogVisible) continue;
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
  #announceSession(session: Active, client: AgyConnection): void {
    this.#capabilities(session, client);
    this.#send(session, { type: "delivery.snapshot", items: [...session.deliveries.values()].map(({ queueId, text, delivery, state, error }) => ({ queueId, text, delivery, state, ...(error ? { error } : {}) })), complete: session.deliveries.size < 96 });
    this.#send(session, { type: "interaction.snapshot", requests: session.approvals.requests() });
    this.#send(session, { type: "execution.tasks", tasks: session.tasks.snapshot() });
    if (session.profile.features.backgroundTasks) session.tasks.scheduleRefresh(0);
  }
  announce(runtimeId?: string): void {
    const client = this.#client;
    if (!client || this.#stopping) return;
    const targets = runtimeId === undefined
      ? [...this.#active.values()].filter(session => !session.managed)
      : this.#active.has(runtimeId) ? [this.#active.get(runtimeId)!] : [];
    for (const session of targets) {
      this.#announceSession(session, client);
    }
  }

  async #checkDirectory(cwd: string): Promise<void> {
    if (!validCwd(cwd) || !await stat(cwd).then(s => s.isDirectory(), () => false)) throw new ActivationError("cwd_missing", "工作目录不可用");
  }
  directoryEntries(): RuntimeMetadata[] {
    return [...this.#active.values()].filter(session => !session.managed).map(session => this.#metadata(session));
  }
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
    if (this.#accountReloadTask) await this.#accountReloadTask;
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
    const replay: Replay = { profile: createStandardSessionProfile(), messages: [], tools: new Map(), bytes: 0, overflow: false };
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
      const cwd = normalizeWorkspaceCwd(target.cwd);
      await this.#checkDirectory(cwd);
      requireCurrent();
      const result = record(await client.request("session/new", { cwd, mcpServers: [] }).catch(() => {
        throw new ActivationError("spawn_failed", "Antigravity 会话创建未确认");
      }));
      if (!validId(result.sessionId)) throw new ActivationError("spawn_failed", "Antigravity 未返回有效的会话身份");
      nativeId = result.sessionId;
      if (this.#active.has(publicId(nativeId)) || this.#nativeToPublic.has(nativeId)) throw new ActivationError("spawn_failed", "Duplicate Antigravity session identity");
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
      configuring: false, configRevision: 0, context: replay.context, profile: createStandardSessionProfile() };
    this.#active.set(id, session);
    this.#nativeToPublic.set(nativeId, id);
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
    const activeId = validId(rpc.params.sessionId) ? this.#nativeToPublic.get(rpc.params.sessionId) : undefined;
    const session = activeId ? this.#active.get(activeId) : undefined;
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
    session.approvals.add(
      rpc,
      mode,
      tracked
        ? {
            kind: tracked.kind,
            acpTitle: tracked.acpTitle,
            toolName: tracked.summary.toolName,
            rawInput: tracked.rawInput,
          }
        : undefined,
    );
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
      this.#nativeToPublic.delete(session.nativeId);
      if (session.managed) {
        session.managed.onDisconnect?.("session_closed");
      } else {
        this.onOffline?.(this.#metadata(session), "session_closed");
      }
      this.onCatalogChange?.();
    } catch (error) {
      this.#result(session, commandId, error instanceof AcpUnconfirmedError ? "unconfirmed" : "failure", "session_close_unconfirmed");
    } finally { session.closing = false; }
  }

  #metadata(session: Active): RuntimeMetadata {
    const raw: RuntimeMetadata = {
      runtimeId: session.row.sessionId,
      sessionId: session.row.sessionId,
      name: "Antigravity CLI",
      cwd: session.row.cwd,
      hostname: session.row.hostname,
      ...(session.row.name === undefined ? {} : { sessionName: session.row.name }),
      status: session.managed && session.approvals.pendingCount > 0
        ? "waiting_local_interaction"
        : session.turn ? "running" : "idle",
      sessionGraphSync: true,
      sessionLeafId: session.entries.at(-1)?.entryId ?? null,
      ...agyOptionMetadata(session.options),
      ...agyPermissionMetadata(session.approvalMode),
      ...(session.context ? { contextUsage: session.context } : {}),
      currentTurnConfigurationSupported: false,
      steerSupported: true,
    };
    return applySessionMetadataPolicy(raw, session.profile);
  }
  #capabilities(session: Active, client: AgyConnection): void {
    const commands = agyOptionCommands(session.options);
    if (client.supportsClose) commands.push({ name: RUNTIME_CLOSE_CAPABILITY, source: "builtin", closeGeneration: session.generation });
    const filtered = applySessionCapabilitiesPolicy(commands, session.profile);
    this.#send(session, { type: "runtime.capabilities", capabilities: { commands: filtered } });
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
    session.managed?.onPreferencesChanged?.({
      model: options.model?.current,
      thinking: options.thinking?.current,
    });
    this.#publish(session);
    this.#capabilities(session, client);
  }

  #send(session: Active, event: RuntimeEvent): void {
    if (!shouldForwardSessionEvent(event, session.profile)) return;
    if (session.managed) {
      session.managed.onEvent(event);
    } else {
      this.#sink(event, session.row.sessionId);
    }
  }
  #publish(session: Active): void {
    const metadata = this.#metadata(session);
    if (session.managed) {
      session.managed.onMetadataChange(metadata);
    } else {
      this.onMetadataChange?.(metadata);
    }
  }
  #result(session: Active, commandId: string, status: Receipt["status"] | "not_cancelable" | "message_id_conflict" | "already_delivered", error?: string): void {
    this.#send(session, { type: "command.result", commandId, status,
      ok: ["pending", "success", "cancelled", "already_delivered"].includes(status), ...(error ? { error } : {}) });
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    const session = this.#active.get(runtimeId), client = this.#client;
    if (!session || this.#stopping) return "offline";
    if (!client) {
      if (this.#accountReloadTask) {
        if (command.type === "session.sync") {
          if (command.sessionId !== runtimeId) { this.#result(session, commandId, "failure", "session_mismatch"); return "handled"; }
          session.source.flushPending();
          this.#send(session, session.preparer.select({ entries: session.entries, sessionId: runtimeId,
            leafId: session.entries.at(-1)?.entryId ?? null, request: command, source: session.source.published() }));
          this.#send(session, { type: "delivery.snapshot", items: [...session.deliveries.values()].map(({ queueId, text, delivery, state, error }) => ({ queueId, text, delivery, state, ...(error ? { error } : {}) })), complete: session.deliveries.size < 96 });
          this.syncNotifications(runtimeId);
          this.#send(session, { type: "execution.tasks", tasks: session.tasks.snapshot() });
          this.#result(session, commandId, "success");
          return "handled";
        }
        void this.#accountReloadTask.then(() => {
          if (!this.#stopping && this.#active.get(runtimeId) === session && this.#client) {
            this.dispatchCommand(runtimeId, commandId, command);
          } else {
            this.#result(session, commandId, "unconfirmed", "Antigravity CLI 连接已变化");
          }
        });
        return "handled";
      }
      return "offline";
    }
    if (session.closing && command.type !== "session.sync") { this.#result(session, commandId, "failure", "session_closing"); return "handled"; }
    switch (command.type) {
      case "slash.execute":
        if (
          !session.profile.features.nativeSlashCommands ||
          (session.profile.features.allowedNativeSlashCommands &&
            !session.profile.features.allowedNativeSlashCommands.includes(command.name))
        ) {
          return "unsupported";
        }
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
          session.managed?.onPreferencesChanged?.({ approvalMode: command.value });
          this.#publish(session);
        }
        this.#result(session, commandId, "success");
        break;
      case "session.close":
        if (!session.profile.features.allowSessionClose) return "unsupported";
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
        item.managedPrompt?.settle({ ok: false, text: "", outcome: "aborted" });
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
        if (session.profile.features.backgroundTasks) session.tasks.scheduleRefresh(0);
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
    if (item.managedPrompt?.silentUserBubble) return;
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
      item.managedPrompt?.settle({ ok: false, text: "", outcome: "error", errorMessage: "Antigravity queued message was not sent" });
    }
  }

  #submit(
    session: Active,
    client: AgyConnection,
    commandId: string,
    command: Prompt,
    binding?: WorkerBinding,
    accepted?: (ok: boolean) => void,
    managedPrompt?: ManagedPromptContext,
  ): void {
    const rejectManaged = (errorMessage: string) => {
      managedPrompt?.settle({ ok: false, text: "", outcome: "error", errorMessage });
    };
    if (!command.text.trim() || command.attachments?.some(path => !validCwd(path))) {
      this.#result(session, commandId, "failure", "Invalid Antigravity message");
      rejectManaged("Invalid Antigravity message");
      return;
    }
    const userId = command.messageId ?? randomUUID();
    const fingerprint = createHash("sha256").update(JSON.stringify([command.text, command.attachments ?? [], command.delivery ?? null])).digest("base64url");
    const previous = session.receipts.get(userId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        this.#result(session, commandId, "message_id_conflict");
        rejectManaged("message_id_conflict");
        return;
      }
      const delivery = session.deliveries.get(userId);
      if (delivery?.state === "accepted" || session.queue.some(item => item.id === userId)) {
        if (delivery) this.#send(session, delivery);
        this.#result(session, commandId, "success");
        managedPrompt?.settle({ ok: true, text: "", outcome: "completed" });
        return;
      }
      if (previous.status === "pending" && session.turn?.user.messageId === userId && session.turn.commands.size < 64) session.turn.commands.add(commandId);
      this.#result(session, commandId, previous.status === "success" ? "already_delivered" : previous.status);
      managedPrompt?.settle({ ok: previous.status === "success", text: "", outcome: previous.status === "cancelled" ? "aborted" : previous.status === "success" ? "completed" : "error" });
      return;
    }
    if (session.configuring || session.workerMutationPending || !command.delivery && (session.turn || session.queue.length)) {
      this.#result(session, commandId, "failure", "runtime_busy");
      rejectManaged("runtime_busy");
      return;
    }
    if (session.receipts.size >= 2_048 || session.bytes >= maxProjectionBytes || session.entries.length >= 20_000 || session.queue.length >= 16) {
      this.#result(session, commandId, "failure", "Antigravity session projection limit reached");
      rejectManaged("Antigravity session projection limit reached");
      return;
    }
    session.receipts.set(userId, { fingerprint, status: "pending" });
    if (command.delivery && (session.turn || session.queue.length)) {
      const item: Queued = { id: userId, command, delivery: command.delivery, ...(managedPrompt ? { managedPrompt } : {}) };
      // Same immediate-send semantics as Codex CLI: cancel then dispatch a new turn,
      // never a second simultaneous session/prompt or a guessed acknowledgement.
      if (command.delivery === "steer") {
        try { this.#cancelTurn(session, client); }
        catch {
          session.receipts.delete(userId);
          this.#result(session, commandId, "failure", "interrupt_unconfirmed");
          rejectManaged("interrupt_unconfirmed");
          return;
        }
        session.queue.unshift(item);
      } else session.queue.push(item);
      this.#delivery(session, item, "accepted");
      this.#result(session, commandId, "success");
      return;
    }
    void this.#prompt(session, client, userId, command, commandId, undefined, binding, accepted, managedPrompt);
  }

  async #prompt(
    session: Active,
    client: AgyConnection,
    userId: string,
    command: Prompt,
    commandId?: string,
    queued?: Queued,
    binding?: WorkerBinding,
    accepted?: (ok: boolean) => void,
    managedPrompt?: ManagedPromptContext,
  ): Promise<void> {
    const startedAt = Date.now();
    // Keep turn.user and the ACP prompt identical for standard sessions; managed sessions may keep
    // clean displayText in turn.user while sending transformed promptParts (preamble + images) to ACP.
    const promptText = withUserAttachments(command.text, command.attachments);
    const displayText = managedPrompt ? managedPrompt.displayText : promptText;
    let promptParts: readonly AgyPromptPart[] = managedPrompt ? managedPrompt.promptParts : [{ type: "text", text: promptText }];
    const silentUserBubble = managedPrompt?.silentUserBubble === true;
    const turn: Turn = { id: randomUUID(), startedAt, stops: new Set(), commands: new Set(commandId === undefined ? [] : [commandId]),
      ...(queued ? { queued } : {}),
      projectedBytes: session.bytes + Buffer.byteLength(displayText), sent: false, stopping: false, overflow: false, tools: new Map(),
      user: {
        messageId: userId,
        ...(command.messageId ? { clientMessageId: command.messageId } : {}),
        role: "user",
        content: [{ type: "text", text: displayText }],
        timestamp: startedAt,
      },
      persistedMessages: [],
      silentUserBubble,
      assistantText: "",
      ...(managedPrompt ? { settle: managedPrompt.settle } : {}),
    };
    session.turn = turn;
    session.tasks.setTurnRunning(true);
    if (commandId !== undefined) this.#result(session, commandId, "pending");
    if (!silentUserBubble) this.#live(session, turn.user);
    const started = { type: "turn.started" as const, turnId: turn.id, startedAt };
    session.source.observe(started);
    this.#send(session, started);
    this.#publish(session);
    let status: Receipt["status"] | undefined;
    let errorMessage: string | undefined;
    try {
      if (this.fence && !session.managed && !await this.fence(session.nativeId, userId)) throw new AcpUnconfirmedError("Antigravity message identity already submitted");
      if (client !== this.#client || session.turn !== turn || this.#stopping) {
        turn.settle?.({ ok: false, text: turn.assistantText, outcome: "error", errorMessage: "Antigravity CLI 连接已变化" });
        return;
      }
      if (turn.stopping || session.closing) { this.#finish(session, "cancelled"); return; }

      // ADR-0115: Run managed turn preparation and enter runInScope ONLY when this turn
      // actually starts executing (after any queue wait), preventing owner/background provenance leaks.
      let prepared: ManagedSessionPreparedPrompt | undefined;
      if (managedPrompt?.prepare) {
        prepared = await managedPrompt.prepare();
        if (client !== this.#client || session.turn !== turn || this.#stopping) {
          turn.settle?.({ ok: false, text: turn.assistantText, outcome: "error", errorMessage: "Antigravity CLI 连接已变化" });
          return;
        }
        if (turn.stopping || session.closing) { this.#finish(session, "cancelled"); return; }
        if (prepared.ok === false) {
          errorMessage = prepared.errorMessage || "Bot 当前已停用";
          status = "failure";
        } else {
          const nextParts: AgyPromptPart[] = [{ type: "text", text: prepared.promptText }];
          if (prepared.images && prepared.images.length > 0) {
            for (const img of prepared.images) nextParts.push({ type: "image", data: img.data, mimeType: img.mimeType });
          } else {
            for (const part of promptParts) if (part.type !== "text") nextParts.push(part);
          }
          promptParts = nextParts;
        }
      }

      if (status === undefined) {
        const launchPrompt = (): Promise<unknown> => {
          if (binding) {
            if (this.#active.get(session.row.sessionId) !== session || session.configRevision !== binding.revision ||
                session.generation !== binding.generation) throw new AcpUnconfirmedError("AGY configuration changed");
            this.#verifySelection(session, binding.confirmed, binding.requested);
          }
          if (client.connected === false) throw new Error("Antigravity CLI 已离线");
          turn.sent = true;
          // Orbis has already staged these as Host paths. Do not read the local file or add unnegotiated ACP client FS tools.
          // Like DSH ACP, the response ends the whole turn, not just admission. A quiet tool can run for hours.
          const pending = client.request("session/prompt", { sessionId: session.nativeId, prompt: [...promptParts] }, 0);
          if (queued) {
            // The turn now owns this input on ACP. Publish its live bubble before retiring the queue row.
            session.source.flushPending();
            this.#delivery(session, queued, "delivered");
          }
          if (binding) delete session.workerFirstPending;
          accepted?.(true);
          return pending;
        };
        const toStatus = (raw: unknown): Receipt["status"] => {
          const result = record(raw);
          return turn.overflow ? "unconfirmed" : result.stopReason === "cancelled" ? "cancelled"
            : ["end_turn", "max_tokens", "max_turn_requests", "refusal"].includes(String(result.stopReason)) ? "success" : "unconfirmed";
        };
        if (prepared?.runInScope) {
          status = await prepared.runInScope(async () => toStatus(await launchPrompt()), () => managedPrompt?.onTurnStart?.());
        } else {
          managedPrompt?.onTurnStart?.();
          // Keep standard ACP prompts on a single direct `await` (zero extra microtask hop).
          status = toStatus(await launchPrompt());
        }
      }
    } catch (error) {
      status = error instanceof AcpUnconfirmedError ? "unconfirmed" : "failure";
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    finally { accepted?.(false); }
    if (session.turn === turn) this.#finish(session, status ?? "failure", errorMessage);
  }

  #live(session: Active, message: ChatMessage): void {
    session.source.upsertMessage({ message: { ...message, content: message.content.map(block => ({ ...block })) }, finished: false, contentComplete: false });
  }

  // A completed message can leave live state before the native prompt settles.
  #commit(session: Active, message?: ChatMessage): void {
    const turn = session.turn!;
    const messages = turn.persistedMessages.length || turn.silentUserBubble ? [] : [turn.user];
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

  #finish(session: Active, status: Receipt["status"], errorMessage?: string): void {
    const turn = session.turn!;
    session.approvals.clear("cancelled");
    const receipt = session.receipts.get(turn.user.messageId);
    if (receipt) receipt.status = status;
    const detail = errorMessage || "Antigravity CLI 未完成回合";
    for (const id of turn.commands) this.#result(session, id, status, status === "failure" ? detail : undefined);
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
    if (turn.silentUserBubble && session.profile.role === "bot_foreman") {
      const text = confirmed ? normalizeBackgroundAssistantText(turn.assistantText) : null;
      turn.assistantText = text ?? "";
      if (text) {
        let segmented: ChatMessage | undefined;
        for (const { content } of textParts(segmented, { role: "assistant", type: "text", text })) {
          const id = !turn.silentTurnBoundaryTagged
            ? ((turn.silentTurnBoundaryTagged = true), `bot-turn:${randomUUID()}`)
            : randomUUID();
          segmented = { messageId: id, role: "assistant", timestamp: Date.now(), content };
          this.#commit(session, segmented);
        }
      }
    } else if (confirmed) this.#commit(session, turn.assistant);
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
    if (persistedMessages.length) { session.row.modifiedAt = Date.now(); if (!session.managed) this.onCatalogChange?.(); }
    if (this.isReady()) this.#publish(session);
    turn.settle?.({
      ok: status === "success",
      text: turn.assistantText,
      outcome: status === "success" ? "completed" : status === "cancelled" ? "aborted" : "error",
      ...(status === "failure" || status === "unconfirmed" ? { errorMessage: detail } : {}),
    });
    if (status === "unconfirmed" || status === "failure") {
      this.#declineQueue(session);
      if (this.#pendingAccountReload && !this.#hasBusySession()) {
        this.#pendingAccountReload = false;
        void this.reloadAccountInPlace();
      }
    } else {
      const drainNext = () => {
        const client = this.#client;
        if (!client || session.turn || session.closing || this.#active.get(session.row.sessionId) !== session) return;
        if (session.bytes >= maxProjectionBytes || session.entries.length >= 20_000) { this.#declineQueue(session); return; }
        const item = session.queue.shift();
        if (item) void this.#prompt(session, client, item.id, item.command, undefined, item, undefined, undefined, item.managedPrompt);
      };
      if (this.#pendingAccountReload && !this.#hasBusySession()) {
        this.#pendingAccountReload = false;
        void this.reloadAccountInPlace().then(drainNext);
      } else {
        queueMicrotask(drainNext);
      }
    }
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
      if (!replay.profile.features.toolCalls) {
        const last = replay.messages.at(-1);
        if (update.sessionUpdate === "tool_call" && last?.role === "assistant") {
          const block = last.content.at(-1);
          replay.separateParagraph = block?.type === "text" && !block.text.endsWith("\n");
        }
        return;
      }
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
    const isTerminalStatus = update.status === "completed" || update.status === "failed" || update.status === "cancelled";
    if (active && isTerminalStatus) active.approvals.cancelForToolCall(key);
    const turn = active?.turn;
    if (!active || !turn || turn.overflow) return;
    const previous = turn.tools.get(key);
    if ((!previous && (turn.tools.size >= 128 || update.sessionUpdate !== "tool_call")) || previous?.summary.phase === "finished") return;
    if (active.profile.features.toolCalls && !previous && turn.assistant) {
      this.#commit(active, turn.assistant);
      delete turn.assistant;
    }
    const summary = this.#toolSummary(sessionId, key, update, turn.tools.size, previous?.summary, turn.id);
    const kind = update.kind == null ? previous?.kind : typeof update.kind === "string" && update.kind.length <= 32 ? update.kind : "unknown";
    const acpTitle = clippedToolName(update.title) || previous?.acpTitle;
    const rawInput = update.rawInput !== undefined ? update.rawInput : update.input !== undefined ? update.input : update.arguments !== undefined ? update.arguments : previous?.rawInput;
    turn.tools.set(key, { summary, kind, ...(acpTitle ? { acpTitle } : {}), ...(rawInput !== undefined ? { rawInput } : {}) });
    if (!active.profile.features.toolCalls) {
      if (!previous) turn.separateParagraph = !!turn.assistantText && !turn.assistantText.endsWith("\n");
      return;
    }
    const message: ChatMessage = { messageId: summary.tool.toolCallId, role: "tool", timestamp: Date.now(), content: [], toolSummary: summary };
    if (summary.phase === "finished") this.#commit(active, message);
    else this.#live(active, message);
  }

  #update(method: string, params: JsonObject): void {
    if (method !== "session/update" || !validId(params.sessionId)) return;
    const update = record(params.update);
    const piece = chunk(update);
    const replay = this.#loading.get(params.sessionId);
    const activeId = this.#nativeToPublic.get(params.sessionId);
    const active = activeId ? this.#active.get(activeId) : undefined;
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
            if (!active.managed) this.onCatalogChange?.();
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
        default: this.#tool(active ? active.row.sessionId : publicId(params.sessionId), update, active, replay);
      }
      return;
    }
    if (piece.type === "thinking" && !(replay ?? active)?.profile.features.thinkingBlocks) return;
    if (replay) {
      if (replay.overflow) return;
      if (piece.type === "text" && replay.separateParagraph) {
        if (piece.role === "assistant" && !piece.text.startsWith("\n")) piece.text = "\n\n" + piece.text;
        replay.separateParagraph = false;
      }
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
    const background = turn.silentUserBubble && session.profile.role === "bot_foreman";
    if (piece.type === "text") {
      if (turn.separateParagraph && (turn.assistant || (background && turn.assistantText)) && !piece.text.startsWith("\n")) {
        piece.text = "\n\n" + piece.text;
      }
      turn.separateParagraph = false;
      turn.assistantText += piece.text;
    }
    turn.projectedBytes += Buffer.byteLength(piece.text);
    if (turn.projectedBytes > maxProjectionBytes || session.entries.length >= 20_000) {
      turn.overflow = true;
      turn.stopping = true;
      session.approvals.clear("cancelled");
      try { this.#client?.notify("session/cancel", { sessionId: session.nativeId }); } catch { /* The close handler settles the pending turn. */ }
      return;
    }
    if (background) return;
    for (const { start, delta, content } of textParts(turn.assistant, piece)) {
      if (start) {
        if (turn.assistant) this.#commit(session, turn.assistant);
        const id = turn.silentUserBubble && !turn.silentTurnBoundaryTagged
          ? ((turn.silentTurnBoundaryTagged = true), `bot-turn:${randomUUID()}`)
          : randomUUID();
        turn.assistant = { messageId: id, role: "assistant", content: [], timestamp: Date.now() };
        this.#send(session, { type: "message.started", message: { ...turn.assistant, content: [] } });
      }
      const message = turn.assistant!;
      message.content = content;
      this.#send(session, { type: "message.delta", messageId: message.messageId, contentType: piece.type, contentIndex: 0, delta });
      this.#live(session, message);
    }
  }
}
