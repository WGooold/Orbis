/**
 * ADR-0131 EXT-AGENT-03: Standard ACP v1 Extension Backend (`ext.<slug>`) supporting:
 * - Multi-client shared-session WebSocket (`acp-ws`) with bidirectional computer <-> mobile sync
 * - Managed headless subprocess (`acp-stdio`) over vendor-neutral ACP v1 JSON-RPC 2.0
 */
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import {
  RUNTIME_CLOSE_CAPABILITY,
  RUNTIME_VIEW_CLOSE_CAPABILITY,
  RecoverableSessionSource,
  SessionSyncPreparer,
  WIRE_LIVE_LIMIT_BYTES,
  createToolSummary,
  makeExtAgentKind,
  type AgentSessionSummary,
  type ChatMessage,
  type CustomAgentDescriptor,
  type ExtAgentKind,
  type InteractionRequest,
  type InteractionResponse,
  type PermissionManagement,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeMetadata,
  type RuntimeSlashCommand,
  type SessionConfigurationCatalog,
  type ToolContentLocator,
  type ToolSummary,
} from "@orbis/protocol";
import {
  ToolContentCapture,
  ToolContentReadError,
  type ToolContentReader,
  type ToolContentStore,
} from "@orbis/runtime-bridge";
import {
  AcpResponseError,
  AcpUnconfirmedError,
  record,
  type AcpConnection,
  type AcpRequest,
  type JsonObject,
} from "./acp-client.js";
import {
  AcpClientWorkspaceToolkit,
  AcpWebSocketClient,
  StandardAcpStdioClient,
  type StandardAcpHandshake,
} from "./acp-ws-client.js";
import type {
  AgentActivateContext,
  AgentActivateTarget,
  AgentBackend,
  BackendActivation,
  CommandDispatch,
} from "./agent-backend.js";
import { agyElicitation } from "./agy-elicitation.js";
import type { NativeTranscript } from "./bot-transcript.js";
import {
  isLoopbackHostname,
  toCustomAgentDescriptor,
  validateAcpWebSocketUrl,
  type CustomAgentRegistration,
} from "./custom-agent-registry.js";
import { localHostname } from "./sessions.js";
import { ActivationError } from "./spawner.js";
import { normalizeWorkspaceCwd } from "./workspace-path.js";

const SEGMENT_BUDGET_BYTES = Math.floor(WIRE_LIVE_LIMIT_BYTES / 2);
const encoder = new TextEncoder();
const segmentScratch = new Uint8Array(SEGMENT_BUDGET_BYTES);
const INTERACTION_TTL_MS = 2 * 60_000;
const STOP_CANCEL_GRACE_MS = 10_000;
const MAX_USER_MESSAGE_BYTES = 512 * 1024;
const MAX_LIVE_SESSIONS = 64;
const MAX_TRACKED_SESSION_IDS = 2_048;
const MAX_CATALOG_SESSIONS = 2_000;
const MAX_NATIVE_SESSION_ID_CHARS = 512;
const MAX_SESSION_ENTRIES = 2_000;
const MAX_SESSION_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_TOOLS_PER_TURN = 256;
const ENTRY_BYTES = new WeakMap<RemoteSessionEntry, number>();

function isTrustedLocalAcpWebSocketUrl(rawUrl: string): boolean {
  const validated = validateAcpWebSocketUrl(rawUrl);
  const parsed = new URL(validated);
  return parsed.protocol === "ws:" && isLoopbackHostname(parsed.hostname);
}

function clampUtf8Text(text: string, maxBytes: number): string {
  if (!text || maxBytes <= 0) return "";
  if (encoder.encode(text).byteLength <= maxBytes) return text;
  const buf = new Uint8Array(maxBytes);
  const { read } = encoder.encodeInto(text, buf);
  return text.slice(0, read);
}

function contentItemBytes(item: ChatMessage["content"][number]): number {
  if (item.type === "text" || item.type === "thinking") {
    return encoder.encode(item.text).byteLength;
  }
  return 256;
}

function estimateMessageBytes(message: ChatMessage): number {
  let bytes = 128 + message.messageId.length;
  for (const item of message.content) {
    bytes += contentItemBytes(item);
  }
  if (message.toolSummary) {
    bytes +=
      256 +
      message.toolSummary.toolName.length +
      (message.toolSummary.resultSummary?.text.length ?? 0) +
      (message.toolSummary.errorSummary?.text.length ?? 0);
  }
  return bytes;
}

function clampMessageToByteBudget(message: ChatMessage, maxBytes: number): ChatMessage {
  if (estimateMessageBytes(message) <= maxBytes) return message;
  const fixedOverhead = 384 + message.messageId.length;
  let remaining = Math.max(256, maxBytes - fixedOverhead);
  const clampedContent: ChatMessage["content"] = [];
  for (const item of message.content) {
    if (item.type === "text" || item.type === "thinking") {
      if (remaining <= 0) continue;
      const sliced = clampUtf8Text(item.text, remaining);
      remaining = Math.max(0, remaining - encoder.encode(sliced).byteLength);
      clampedContent.push({ ...item, text: sliced });
    } else if (remaining >= 256) {
      remaining -= 256;
      clampedContent.push(item);
    }
  }
  return {
    ...message,
    content: clampedContent.length > 0 ? clampedContent : [{ type: "text", text: "" }],
  };
}

function* segmentContent(
  current: ChatMessage | undefined,
  type: "text" | "thinking",
  delta: string,
): Generator<{ start: boolean; delta: string; content: ChatMessage["content"] }> {
  const last = current?.content.at(-1);
  let prefix = last?.type === type ? last.text : "";
  const prior = last?.type === type ? current!.content.slice(0, -1) : current?.content ?? [];
  let priorBytes = prior.reduce((sum, item) => sum + contentItemBytes(item), 0);
  let remaining = delta;
  while (remaining.length > 0) {
    const used = priorBytes + encoder.encode(prefix).byteLength;
    const room = SEGMENT_BUDGET_BYTES - used;
    if (room > 0) {
      const count = encoder.encodeInto(remaining, segmentScratch.subarray(0, room)).read;
      if (count > 0) {
        const piece = remaining.slice(0, count);
        const start = !current || (prefix === "" && prior.length === 0);
        const nextText = prefix + piece;
        yield { start, delta: piece, content: [...prior, { type, text: nextText }] };
        remaining = remaining.slice(count);
        current = {
          messageId: current?.messageId ?? "",
          role: "assistant",
          timestamp: 0,
          content: [...prior, { type, text: nextText }],
        };
        prefix = nextText;
        continue;
      }
    }
    const minUnits = (remaining.codePointAt(0) ?? 0) > 0xffff ? 2 : 1;
    const count = encoder.encodeInto(remaining, segmentScratch).read || minUnits;
    const piece = remaining.slice(0, count);
    yield { start: true, delta: piece, content: [{ type, text: piece }] };
    remaining = remaining.slice(count);
    current = { messageId: "", role: "assistant", timestamp: 0, content: [{ type, text: piece }] };
    prefix = piece;
    prior.length = 0;
    priorBytes = 0;
  }
}

type HandshakeAwareConnection = AcpConnection & {
  readonly handshake?: StandardAcpHandshake | undefined;
};

type PendingApproval = {
  readonly requestId: string;
  readonly turnId?: string | undefined;
  readonly rpcId?: string | number | undefined;
  readonly nativeRequestId?: string | number | undefined;
  readonly toolCallId?: string | undefined;
  readonly request: InteractionRequest;
  readonly rpc: AcpRequest;
  readonly decode: (response: InteractionResponse) => JsonObject | undefined;
  readonly timer: NodeJS.Timeout;
};

type QueuedFollowUp = {
  readonly commandId: string;
  readonly text: string;
  readonly clientMessageId: string;
  readonly attachments?: readonly string[] | undefined;
  readonly isSteer?: boolean | undefined;
};

type ActiveTurn = {
  readonly id: string;
  readonly startedAt: number;
  readonly origin: "mobile" | "peer";
  userMessage?: ChatMessage;
  userText: string;
  clientMessageId?: string | undefined;
  expectedEchoText: string;
  echoedText: string;
  echoDone: boolean;
  assistant?: ChatMessage;
  persistedMessages: { messageId: string; entryId: string }[];
  tools: Map<string, ToolSummary>;
  commands: Set<string>;
  stops: Set<string>;
  stopping: boolean;
  stopTimer?: NodeJS.Timeout | undefined;
};

type LiveSession = {
  readonly nativeId: string;
  readonly publicId: string;
  closeGeneration: string;
  cwd: string;
  title: string;
  createdAt: number;
  modifiedAt: number;
  entries: RemoteSessionEntry[];
  entryBytes: number;
  readonly source: RecoverableSessionSource;
  readonly preparer: SessionSyncPreparer;
  turn: ActiveTurn | undefined;
  replaying: boolean;
  detachedView: boolean;
  onlinePublished: boolean;
  activatedByClient: boolean;
  closing?: boolean;
  readonly followUps: QueuedFollowUp[];
  readonly approvals: Map<string, PendingApproval>;
  currentModel?: { provider: string; id: string; name?: string } | undefined;
  currentMode?: string | undefined;
  availableModes: Array<{ id: string; name: string; description?: string }>;
  configOptions: Array<{
    id: string;
    name: string;
    category?: string;
    currentValue?: string;
    options: Array<{ value: string; label: string }>;
  }>;
  contextUsage?: RuntimeMetadata["contextUsage"];
};

export interface ExtAcpBackendOptions {
  readonly hostId: string;
  readonly registration: CustomAgentRegistration;
  readonly connectOverride?: () => Promise<HandshakeAwareConnection>;
  readonly log?: (line: string) => void;
  readonly maxLiveSessions?: number;
  readonly maxSessionEntries?: number;
  readonly maxSessionEntryBytes?: number;
}

export class ExtAcpBackend implements AgentBackend {
  readonly kind: ExtAgentKind;
  readonly slug: string;
  readonly archivedCatalogSupported = false;

  onReadyChange?: () => void;
  onCatalogChange?: () => void;
  onMetadataChange?: (metadata: RuntimeMetadata) => void;
  onOffline?: (metadata: RuntimeMetadata, reason: string) => void;

  readonly #options: ExtAcpBackendOptions;
  readonly #isRemoteEndpoint: boolean;
  readonly #toolkit: AcpClientWorkspaceToolkit;
  readonly #sessions = new Map<string, LiveSession>();
  readonly #loadingSessions = new Map<string, Promise<LiveSession>>();
  readonly #shortToLongNativeId = new Map<string, string>();
  readonly #knownSessionCwds = new Map<string, string>();
  readonly #detachedViewSessions = new Set<string>();
  readonly #closedNativeSessions = new Set<string>();
  #descriptor: CustomAgentDescriptor;
  #connection: HandshakeAwareConnection | undefined;
  #handshake: StandardAcpHandshake | undefined;
  #starting: Promise<void> | undefined;
  #everStarted = false;
  #manuallyStopped = false;
  #revoked = false;
  #eventSink: ((event: RuntimeEvent, runtimeId: string) => void) | undefined;
  #toolStore: ToolContentStore | undefined;
  #toolCapture: ToolContentCapture | undefined;
  #toolHostId: string;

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

  constructor(options: ExtAcpBackendOptions) {
    this.#options = options;
    this.slug = options.registration.slug;
    this.kind = makeExtAgentKind(this.slug);
    this.#descriptor = toCustomAgentDescriptor(options.registration);
    this.#toolHostId = options.hostId;
    const transport = options.registration.transport;
    const isRemote =
      transport.mode === "acp-ws" && !isTrustedLocalAcpWebSocketUrl(transport.url);
    this.#isRemoteEndpoint = isRemote;
    this.#toolkit = new AcpClientWorkspaceToolkit({
      allowFs: !isRemote,
      allowTerminal: !isRemote,
    });
  }

  get descriptor(): CustomAgentDescriptor {
    return this.#descriptor;
  }

  get registration(): CustomAgentRegistration {
    return this.#options.registration;
  }

  get pid(): number | undefined {
    return this.#connection?.pid;
  }

  get isRemoteEndpoint(): boolean {
    return this.#isRemoteEndpoint;
  }

  get isStarting(): boolean {
    return !this.#revoked && this.#starting !== undefined;
  }

  get isServiceVisible(): boolean {
    return (
      !this.#revoked &&
      (this.#descriptor.transport === "acp-ws" ||
        this.isReady() ||
        this.isStarting ||
        this.#everStarted ||
        this.#manuallyStopped)
    );
  }

  canCloseSessions(): boolean {
    return !this.#descriptor.viewOnlyClose && this.isReady() && Boolean(this.#handshake?.supportsClose);
  }

  async reconnect(): Promise<boolean> {
    if (this.#revoked) return false;
    await this.disconnect(`${this.#descriptor.title} 正在重新连接`);
    await this.start();
    return this.isReady();
  }

  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void {
    this.#eventSink = sink;
  }

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#toolStore = store;
    this.#toolHostId = hostId;
    this.#toolCapture ??= new ToolContentCapture(store);
  }

  isReady(): boolean {
    return !this.#revoked && Boolean(this.#connection?.connected);
  }

  ownsRuntime(runtimeId: string): boolean {
    const prefix = `${this.kind}:`;
    return runtimeId.startsWith(prefix) && runtimeId.length > prefix.length;
  }

  get #maxLiveSessions(): number {
    return Math.max(1, this.#options.maxLiveSessions ?? MAX_LIVE_SESSIONS);
  }

  get #maxSessionEntries(): number {
    return Math.max(2, this.#options.maxSessionEntries ?? MAX_SESSION_ENTRIES);
  }

  get #maxSessionEntryBytes(): number {
    return Math.max(4_096, this.#options.maxSessionEntryBytes ?? MAX_SESSION_ENTRY_BYTES);
  }

  get #maxUserMessageBytes(): number {
    return Math.min(MAX_USER_MESSAGE_BYTES, Math.max(1_024, this.#maxSessionEntryBytes - 1_024));
  }

  #validNativeSessionId(raw: unknown): string | undefined {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    return trimmed.length > 0 && trimmed.length <= MAX_NATIVE_SESSION_ID_CHARS ? trimmed : undefined;
  }

  #rememberShortId(shortToken: string, nativeId: string): void {
    this.#shortToLongNativeId.delete(shortToken);
    this.#shortToLongNativeId.set(shortToken, nativeId);
    if (this.#shortToLongNativeId.size <= MAX_TRACKED_SESSION_IDS) return;
    for (const [key, mappedNative] of this.#shortToLongNativeId) {
      if (!this.#sessions.has(mappedNative)) {
        this.#shortToLongNativeId.delete(key);
        if (this.#shortToLongNativeId.size <= MAX_TRACKED_SESSION_IDS) return;
      }
    }
    while (this.#shortToLongNativeId.size > MAX_TRACKED_SESSION_IDS) {
      const oldest = this.#shortToLongNativeId.keys().next().value;
      if (!oldest) break;
      this.#shortToLongNativeId.delete(oldest);
    }
  }

  #rememberKnownCwd(nativeId: string, cwd: string): void {
    this.#knownSessionCwds.delete(nativeId);
    this.#knownSessionCwds.set(nativeId, cwd);
    if (this.#knownSessionCwds.size <= MAX_TRACKED_SESSION_IDS) return;
    for (const key of this.#knownSessionCwds.keys()) {
      if (!this.#sessions.has(key)) {
        this.#knownSessionCwds.delete(key);
        if (this.#knownSessionCwds.size <= MAX_TRACKED_SESSION_IDS) return;
      }
    }
    while (this.#knownSessionCwds.size > MAX_TRACKED_SESSION_IDS) {
      const oldest = this.#knownSessionCwds.keys().next().value;
      if (!oldest) break;
      this.#knownSessionCwds.delete(oldest);
    }
  }

  #rememberBoundedSet(set: Set<string>, value: string): void {
    set.delete(value);
    set.add(value);
    while (set.size > MAX_TRACKED_SESSION_IDS) {
      const oldest = set.values().next().value;
      if (!oldest) break;
      set.delete(oldest);
    }
  }

  #admitLiveSessionSlot(forExplicitActivate: boolean): boolean {
    const limit = this.#maxLiveSessions;
    if (this.#sessions.size < limit) return true;
    const idleCandidates = [...this.#sessions.values()]
      .filter(
        (s) =>
          !s.replaying &&
          !s.closing &&
          s.turn === undefined &&
          s.approvals.size === 0 &&
          s.followUps.length === 0,
      )
      .sort((a, b) => {
        if (a.detachedView !== b.detachedView) return a.detachedView ? -1 : 1;
        if (a.activatedByClient !== b.activatedByClient) return a.activatedByClient ? 1 : -1;
        return a.modifiedAt - b.modifiedAt;
      });
    const idleVictim = idleCandidates[0];
    if (idleVictim) {
      this.#retireSession(idleVictim, "活跃会话缓存已满，已回收最早空闲会话");
      return true;
    }
    if (forExplicitActivate) {
      const unactivatedPeerVictim = [...this.#sessions.values()]
        .filter((s) => !s.activatedByClient && !s.replaying && !s.closing)
        .sort((a, b) => a.modifiedAt - b.modifiedAt)[0];
      if (unactivatedPeerVictim) {
        this.#retireSession(unactivatedPeerVictim, "已优先为显式激活会话腾出槽位");
        return true;
      }
      throw new ActivationError("spawn_failed", `${this.#descriptor.title} 并发活跃会话已达上限 (${limit})`);
    }
    return false;
  }

  publicId(nativeId: string): string {
    const direct = `${this.kind}:${nativeId}`;
    if (direct.length <= 128 && !nativeId.startsWith("h~")) {
      return direct;
    }
    const shortToken = `h~${createHash("sha256").update(nativeId).digest("hex").slice(0, 48)}`;
    this.#rememberShortId(shortToken, nativeId);
    return `${this.kind}:${shortToken}`;
  }

  nativeIdFromPublic(id: string): string | undefined {
    const prefix = `${this.kind}:`;
    if (!id.startsWith(prefix)) return undefined;
    const tail = id.slice(prefix.length);
    if (!tail) return undefined;
    if (tail.startsWith("h~")) {
      return this.#shortToLongNativeId.get(tail);
    }
    return tail;
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.#revoked || this.isReady()) return;
    this.#manuallyStopped = false;
    if (this.#starting) return this.#starting;
    this.#starting = (async () => {
      const transport = this.#options.registration.transport;
      let conn: HandshakeAwareConnection;
      if (this.#options.connectOverride) {
        conn = await this.#options.connectOverride();
      } else if (transport.mode === "acp-ws") {
        conn = await AcpWebSocketClient.connect(transport.url, this.#descriptor.title, {
          clientCapabilities: this.#toolkit.clientCapabilities,
          ...(transport.headers ? { headers: transport.headers } : {}),
          ...(signal ? { signal } : {}),
        });
      } else if (transport.mode === "acp-stdio") {
        const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...(transport.env ?? {}) };
        conn = await StandardAcpStdioClient.launch(
          { command: transport.command, prefixArgs: [] },
          transport.args,
          this.#descriptor.title,
          {
            env: mergedEnv,
            clientCapabilities: this.#toolkit.clientCapabilities,
            ...(signal ? { signal } : {}),
          },
        );
      } else {
        throw new Error(`ExtAcpBackend cannot start transport mode ${transport.mode}`);
      }

      if (this.#revoked || this.#manuallyStopped || signal?.aborted) {
        await conn.stop().catch(() => {});
        return;
      }

      this.#connection = conn;
      this.#everStarted = true;
      this.#handshake = conn.handshake;
      if (conn.handshake?.agentInfo.title && this.#options.registration.title === this.slug) {
        this.#descriptor = {
          ...this.#descriptor,
          title: conn.handshake.agentInfo.title.slice(0, 128),
          shortTitle: conn.handshake.agentInfo.title.slice(0, 32),
        };
      }
      conn.onNotification = (method, params) => {
        if (this.#connection !== conn) return;
        this.#handleNotification(method, params);
      };
      conn.onRequest = (req) => {
        if (this.#connection !== conn) {
          if (req.method === "session/request_permission") req.respond({ outcome: { outcome: "cancelled" } });
          else if (req.method === "elicitation/create") req.respond({ action: "decline" });
          else req.reject("ACP connection superseded");
          return;
        }
        void this.#handleRequest(req).catch((err) => {
          if (req.method === "session/request_permission") req.respond({ outcome: { outcome: "cancelled" } });
          else if (req.method === "elicitation/create") req.respond({ action: "decline" });
          else req.reject(err instanceof Error ? err.message : String(err));
        });
      };
      conn.onExit = (reason) => {
        if (this.#connection !== conn) return;
        this.#connection = undefined;
        this.#handleDisconnect(reason);
      };
      this.onReadyChange?.();
    })().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async disconnect(reason = `${this.#descriptor.title} 已手动停止`): Promise<void> {
    this.#manuallyStopped = true;
    await this.#starting?.catch(() => {});
    const conn = this.#connection;
    this.#connection = undefined;
    this.#handleDisconnect(reason);
    try {
      await this.#toolkit.disposeAll();
    } finally {
      await conn?.stop().catch(() => {});
      this.onReadyChange?.();
    }
  }

  async stop(): Promise<void> {
    this.#revoked = true;
    await this.disconnect(`${this.#descriptor.title} 已停用`);
  }

  announce(runtimeId?: string): void {
    if (!this.isReady()) return;
    if (runtimeId) {
      const nativeId = this.nativeIdFromPublic(runtimeId);
      const session = nativeId ? this.#sessions.get(nativeId) : undefined;
      if (session && !session.detachedView && !session.replaying) this.#announceSession(session);
      return;
    }
    for (const session of this.#sessions.values()) {
      if (!session.detachedView && !session.replaying) {
        this.#announceSession(session);
      }
    }
  }

  #announceSession(session: LiveSession): void {
    if (session.detachedView || session.replaying) return;
    const meta = this.#buildMetadata(session);
    this.#emitSession(session, { type: "runtime.metadata", metadata: meta });
    this.#emitCapabilities(session);
    this.#emitSession(session, {
      type: "interaction.snapshot",
      requests: [...session.approvals.values()].map((item) => item.request),
    });
  }

  directoryEntries(): RuntimeMetadata[] {
    if (!this.isReady()) return [];
    return [...this.#sessions.values()]
      .filter((session) => !session.detachedView && !session.replaying)
      .map((session) => this.#buildMetadata(session));
  }

  async readSessionEntry(
    runtimeId: string,
    sessionId: string,
    entryId: string,
  ): Promise<RemoteSessionEntry | undefined> {
    if (runtimeId !== sessionId) return undefined;
    const nativeId = this.nativeIdFromPublic(runtimeId);
    if (!nativeId) return undefined;
    const session = this.#sessions.get(nativeId);
    return session?.entries.find((item) => item.entryId === entryId);
  }

  async readTranscript(
    target: { sessionId: string; cwd: string },
    limit: number,
  ): Promise<NativeTranscript | undefined> {
    const nativeId = this.nativeIdFromPublic(target.sessionId) ?? target.sessionId;
    const session = this.#sessions.get(nativeId);
    if (!session) return undefined;
    const allMessages = session.entries.flatMap((entry) => {
      const msg = (entry.data as { message?: ChatMessage } | undefined)?.message;
      if (!msg || (msg.role !== "user" && msg.role !== "assistant")) return [];
      const text = msg.content
        .flatMap((c) => (c.type === "text" ? [c.text] : []))
        .join("\n")
        .trim();
      if (!text) return [];
      return [{ role: msg.role, text }];
    });
    const bounded = allMessages.slice(-Math.max(1, limit));
    const truncated = bounded.length < allMessages.length;
    const firstUser = allMessages.find((m) => m.role === "user")?.text;
    return {
      availability: truncated ? "partial" : "verified",
      messages: bounded,
      ...(firstUser ? { firstMessage: firstUser.slice(0, 500) } : {}),
      truncated,
    };
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    const connection = this.#connection;
    if (archived || !this.isReady() || !connection) return [];
    const rows = new Map<string, AgentSessionSummary>();
    if (this.#handshake?.supportsList) {
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        if (this.#connection !== connection || !connection.connected) return [];
        const res = record(await connection.request("session/list", cursor ? { cursor } : {}, 15_000));
        if (this.#connection !== connection || !connection.connected) return [];
        const list = Array.isArray(res.sessions) ? res.sessions : [];
        for (const itemRaw of list) {
          if (rows.size >= MAX_CATALOG_SESSIONS) break;
          const item = record(itemRaw);
          const nativeId = this.#validNativeSessionId(item.sessionId);
          const cwd =
            typeof item.cwd === "string" && isAbsolute(item.cwd)
              ? normalizeWorkspaceCwd(item.cwd)
              : "";
          if (!nativeId || !cwd || this.#closedNativeSessions.has(nativeId)) continue;
          this.#rememberKnownCwd(nativeId, cwd);
          const liveSession = this.#sessions.get(nativeId);
          if (liveSession && !liveSession.cwd) {
            liveSession.cwd = cwd;
            if (liveSession.onlinePublished && !liveSession.detachedView) {
              this.#publishMetadataChange(liveSession);
            }
          }
          const updatedAt =
            typeof item.updatedAt === "string" ? Date.parse(item.updatedAt) || Date.now() : Date.now();
          const publicId = this.publicId(nativeId);
          rows.set(publicId, {
            sessionId: publicId,
            agentKind: this.kind,
            hostname: localHostname(),
            cwd,
            ...(typeof item.title === "string" && item.title.trim()
              ? { name: item.title.trim().slice(0, 256) }
              : {}),
            createdAt: updatedAt,
            modifiedAt: updatedAt,
            messageCount: 0,
          });
        }
        if (rows.size >= MAX_CATALOG_SESSIONS) break;
        if (typeof res.nextCursor === "string" && res.nextCursor.trim()) {
          cursor = res.nextCursor;
        } else {
          break;
        }
      }
    }
    for (const live of this.#sessions.values()) {
      const priorCwd = rows.get(live.publicId)?.cwd;
      rows.set(live.publicId, {
        sessionId: live.publicId,
        agentKind: this.kind,
        hostname: localHostname(),
        cwd: live.cwd || priorCwd || "",
        ...(live.title ? { name: live.title } : {}),
        createdAt: live.createdAt,
        modifiedAt: live.modifiedAt,
        messageCount: live.entries.length,
      });
    }
    return [...rows.values()].sort((a, b) => b.modifiedAt - a.modifiedAt);
  }

  async sessionConfiguration(cwd: string): Promise<SessionConfigurationCatalog> {
    const binding = `${this.kind}:${cwd}`;
    const connection = this.#connection;
    if (this.isReady() && connection && this.#handshake?.supportsOptions) {
      const res = record(await connection.request("session/options", { cwd }, 10_000).catch(() => ({})));
      if (this.#connection !== connection) {
        return { binding, models: [], permissions: [], defaults: {} };
      }
      const options = Array.isArray(res.configOptions) ? res.configOptions : [];
      const modelOpt = options.map(record).find((o) => o.id === "model" || o.category === "model");
      const values = Array.isArray(modelOpt?.options)
        ? modelOpt.options.map(record).flatMap((opt) =>
            typeof opt.value === "string" && opt.value.trim()
              ? [
                  {
                    value: opt.value.trim(),
                    label: typeof opt.name === "string" ? opt.name : opt.value.trim(),
                    thinking: [],
                  },
                ]
              : [],
          )
        : [];
      const modes = record(res.modes);
      const rawModes = Array.isArray(modes.availableModes) ? modes.availableModes.map(record) : [];
      const modeChoices = rawModes.flatMap((m) =>
        typeof m.id === "string" && m.id.trim()
          ? [
              {
                value: m.id.trim(),
                label: typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.id.trim(),
              },
            ]
          : [],
      );
      const permissions: SessionConfigurationCatalog["permissions"] =
        modeChoices.length > 0 ? [{ id: "mode", label: "模式", options: modeChoices }] : [];
      const defaultMode =
        typeof modes.currentModeId === "string" ? modes.currentModeId : modeChoices[0]?.value;
      return {
        binding,
        models: values,
        permissions,
        defaults: {
          ...(typeof modelOpt?.currentValue === "string" ? { model: modelOpt.currentValue } : {}),
          ...(defaultMode ? { permissions: { mode: defaultMode } } : {}),
        },
      };
    }
    return { binding, models: [], permissions: [], defaults: {} };
  }

  async setArchived(): Promise<void> {
    throw new ActivationError("agent_unsupported", `${this.#descriptor.title} 不支持通过 Orbis 归档原生会话`);
  }

  async #applyExplicitInitialConfig(
    activeConn: HandshakeAwareConnection,
    live: LiveSession,
    context: AgentActivateContext | undefined,
  ): Promise<void> {
    const requestedModel = context?.configuration?.model;
    if (requestedModel) {
      const modelOpt = live.configOptions.find((o) => o.id === "model" || o.category === "model");
      const modelConfigId = modelOpt?.id ?? "model";
      try {
        const cfgRes = await activeConn.request(
          "session/set_config_option",
          { sessionId: live.nativeId, configId: modelConfigId, value: requestedModel },
          10_000,
        );
        if (this.#connection === activeConn && cfgRes) {
          this.#applySessionConfigResponse(live, record(cfgRes));
        }
      } catch (err) {
        if (err instanceof AcpResponseError && err.code === -32601) {
          await activeConn.request(
            "session/set_model",
            { sessionId: live.nativeId, modelId: requestedModel },
            10_000,
          );
          if (this.#connection === activeConn) {
            live.currentModel = { provider: this.slug, id: requestedModel, name: requestedModel };
          }
        } else {
          throw err;
        }
      }
    }
    const requestedMode = context?.configuration?.permissions?.mode;
    if (requestedMode && this.#connection === activeConn) {
      await activeConn.request(
        "session/set_mode",
        { sessionId: live.nativeId, modeId: requestedMode },
        10_000,
      );
      if (this.#connection === activeConn) {
        live.currentMode = requestedMode;
      }
    }
  }

  async activate(
    target: AgentActivateTarget,
    context?: AgentActivateContext,
  ): Promise<BackendActivation> {
    if (!this.isReady()) {
      await this.start();
    }
    if (!this.isReady() || !this.#connection) {
      throw new ActivationError("spawn_failed", `${this.#descriptor.title} 未连接或启动失败`);
    }
    const activeConn = this.#connection;
    const requireSameConn = () => {
      if (this.#connection !== activeConn || !activeConn.connected) {
        throw new ActivationError("spawn_failed", `${this.#descriptor.title} 连接已变更或断开`);
      }
    };
    context?.requireCurrent?.();

    if (target.type === "new") {
      if (!isAbsolute(target.cwd)) {
        throw new ActivationError("cwd_missing", "工作目录必须是绝对路径");
      }
      const cwd = normalizeWorkspaceCwd(target.cwd);
      const res = record(await activeConn.request("session/new", { cwd, mcpServers: [] }, 30_000));
      requireSameConn();
      const nativeId = this.#validNativeSessionId(res.sessionId);
      if (!nativeId) {
        throw new ActivationError("spawn_failed", `${this.#descriptor.title} 未返回有效 sessionId`);
      }
      if (!this.#sessions.has(nativeId)) {
        this.#admitLiveSessionSlot(true);
      }
      this.#detachedViewSessions.delete(nativeId);
      this.#closedNativeSessions.delete(nativeId);
      this.#rememberKnownCwd(nativeId, cwd);
      const live = this.#ensureSession(nativeId, cwd, { authorizeWorkspace: true });
      live.activatedByClient = true;
      live.detachedView = false;
      this.#applySessionConfigResponse(live, res);
      try {
        await this.#applyExplicitInitialConfig(activeConn, live, context);
      } catch (err) {
        if (this.#connection === activeConn && this.#handshake?.supportsClose) {
          void activeConn.request("session/close", { sessionId: nativeId }, 5_000).catch(() => {});
        }
        if (this.#connection === activeConn) {
          this.#retireSession(live, "初始会话配置应用失败");
        }
        throw new ActivationError(
          "spawn_failed",
          `${this.#descriptor.title} 无法应用请求的模型或运行模式：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      requireSameConn();
      this.#publishSessionOnline(live);
      this.onCatalogChange?.();
      const activation: BackendActivation = {
        sessionId: live.publicId,
        spawnMode: "headless",
        ...(activeConn.pid ? { pid: activeConn.pid } : {}),
      };
      try {
        await context?.onCreated?.(activation);
      } catch (error) {
        if (this.#connection === activeConn && this.#handshake?.supportsClose) {
          void activeConn.request("session/close", { sessionId: nativeId }, 5_000).catch(() => {});
        }
        if (this.#connection === activeConn) {
          this.#retireSession(live, "激活回调已取消");
        }
        throw error;
      }
      return activation;
    }

    const nativeId = this.nativeIdFromPublic(target.sessionId);
    if (
      !nativeId ||
      nativeId.length > MAX_NATIVE_SESSION_ID_CHARS ||
      this.#closedNativeSessions.has(nativeId)
    ) {
      throw new ActivationError("session_not_found", "不属于此扩展 Agent 的会话");
    }

    const pendingLoad = this.#loadingSessions.get(nativeId);
    if (pendingLoad) {
      const loaded = await pendingLoad;
      requireSameConn();
      context?.requireCurrent?.();
      loaded.activatedByClient = true;
      this.#detachedViewSessions.delete(nativeId);
      if (loaded.detachedView) {
        loaded.detachedView = false;
        this.#publishSessionOnline(loaded);
        this.#announceSession(loaded);
      }
      return {
        sessionId: loaded.publicId,
        spawnMode: "headless",
        ...(activeConn.pid ? { pid: activeConn.pid } : {}),
      };
    }

    this.#detachedViewSessions.delete(nativeId);
    const existing = this.#sessions.get(nativeId);
    if (existing) {
      let verifiedCwd = this.#knownSessionCwds.get(nativeId);
      if (!verifiedCwd && this.#handshake?.supportsList) {
        await this.catalog().catch(() => []);
        requireSameConn();
        verifiedCwd = this.#knownSessionCwds.get(nativeId);
      }
      const wasDetached = existing.detachedView;
      existing.activatedByClient = true;
      existing.detachedView = false;
      if (verifiedCwd) {
        this.#ensureSession(nativeId, verifiedCwd, { authorizeWorkspace: true });
      }
      existing.source.flushPending();
      this.#publishSessionOnline(existing);
      if (wasDetached) {
        this.#announceSession(existing);
      }
      return {
        sessionId: existing.publicId,
        spawnMode: "headless",
        ...(activeConn.pid ? { pid: activeConn.pid } : {}),
      };
    }

    if (this.#handshake?.loadSession || this.#handshake?.supportsResume) {
      const connection = activeConn;
      const loadTask = (async (): Promise<LiveSession> => {
        let knownCwd = this.#knownSessionCwds.get(nativeId);
        if (!knownCwd && this.#handshake?.supportsList) {
          await this.catalog().catch(() => []);
          requireSameConn();
          knownCwd = this.#knownSessionCwds.get(nativeId);
        }
        if (!knownCwd) {
          throw new ActivationError("cwd_missing", "无法解析该扩展会话的工作目录，请先刷新会话列表");
        }
        requireSameConn();
        const racedExisting = this.#sessions.get(nativeId);
        if (racedExisting && !racedExisting.replaying) {
          racedExisting.activatedByClient = true;
          racedExisting.detachedView = false;
          this.#ensureSession(nativeId, knownCwd, { authorizeWorkspace: true });
          this.#publishSessionOnline(racedExisting);
          this.#announceSession(racedExisting);
          return racedExisting;
        }
        if (!this.#sessions.has(nativeId)) {
          this.#admitLiveSessionSlot(true);
        }
        if (this.#handshake?.loadSession) {
          const live = this.#ensureSession(nativeId, knownCwd, { authorizeWorkspace: true });
          live.activatedByClient = true;
          live.detachedView = false;
          live.replaying = true;
          let loadSucceeded = false;
          try {
            const res = record(
              await connection.request(
                "session/load",
                { sessionId: nativeId, cwd: knownCwd, mcpServers: [] },
                30_000,
              ),
            );
            requireSameConn();
            this.#applySessionConfigResponse(live, res);
            loadSucceeded = true;
          } finally {
            live.replaying = false;
            if (loadSucceeded) {
              this.#finalizeReplayTurn(live);
            } else if (this.#sessions.get(nativeId) === live) {
              this.#sessions.delete(nativeId);
              if (this.#connection === connection) {
                await this.#toolkit.releaseSession(nativeId).catch(() => {});
              }
            }
          }
          this.#publishSessionOnline(live);
          return live;
        }
        const res = record(
          await connection.request(
            "session/resume",
            { sessionId: nativeId, cwd: knownCwd, mcpServers: [] },
            30_000,
          ),
        );
        requireSameConn();
        if (!this.#sessions.has(nativeId)) {
          this.#admitLiveSessionSlot(true);
        }
        const live = this.#ensureSession(nativeId, knownCwd, { authorizeWorkspace: true });
        live.activatedByClient = true;
        live.detachedView = false;
        this.#applySessionConfigResponse(live, res);
        this.#publishSessionOnline(live);
        return live;
      })().finally(() => {
        if (this.#loadingSessions.get(nativeId) === loadTask) {
          this.#loadingSessions.delete(nativeId);
        }
      });
      this.#loadingSessions.set(nativeId, loadTask);
      const live = await loadTask;
      requireSameConn();
      context?.requireCurrent?.();
      return {
        sessionId: live.publicId,
        spawnMode: "headless",
        ...(activeConn.pid ? { pid: activeConn.pid } : {}),
      };
    }

    throw new ActivationError(
      "session_not_found",
      `${this.#descriptor.title} 未声明 loadSession 历史恢复能力`,
    );
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    const nativeId = this.nativeIdFromPublic(runtimeId);
    if (!nativeId) return "offline";
    const session = this.#sessions.get(nativeId);
    if (!session || session.detachedView || session.replaying || !this.isReady() || !this.#connection) {
      return "offline";
    }

    switch (command.type) {
      case "session.sync": {
        session.source.flushPending();
        const published = session.source.published();
        this.#emitSession(
          session,
          session.preparer.select({
            entries: session.entries,
            sessionId: session.publicId,
            leafId: session.entries.at(-1)?.entryId ?? null,
            request: { ...command, range: command.range ?? "preview" },
            ...(published ? { source: published } : {}),
          }),
        );
        this.#emitCapabilities(session);
        this.#emitCommandResult(session.publicId, commandId, true, "success");
        return "handled";
      }

      case "user_message": {
        if (session.turn && !command.delivery) {
          this.#emitCommandResult(session.publicId, commandId, false, "failure", "runtime_busy");
          return "handled";
        }
        const verifiedCwd = this.#knownSessionCwds.get(session.nativeId);
        if (verifiedCwd && !this.isRemoteEndpoint) {
          session.cwd = verifiedCwd;
          this.#toolkit.registerSession(session.nativeId, verifiedCwd);
        }
        const clientMessageId = command.messageId ?? randomUUID();
        if (session.turn) {
          if (command.delivery === "steer") {
            const activeTurn = session.turn;
            this.#cancelQueuedFollowUps(session);
            session.followUps.push({
              commandId,
              text: command.text,
              clientMessageId,
              ...(command.attachments ? { attachments: command.attachments } : {}),
              isSteer: true,
            });
            this.#emitCommandResult(session.publicId, commandId, true, "pending");
            activeTurn.stopping = true;
            this.#cancelApprovals(session, "cancelled", activeTurn.id);
            this.#connection.notify("session/cancel", { sessionId: session.nativeId });
            if (activeTurn.origin === "peer" && !activeTurn.stopTimer) {
              activeTurn.stopTimer = setTimeout(() => {
                activeTurn.stopTimer = undefined;
                if (session.turn === activeTurn) {
                  this.#cancelQueuedFollowUps(session);
                  this.#completeTurn(session, activeTurn, "cancelled", { drainFollowUps: false });
                }
              }, STOP_CANCEL_GRACE_MS);
              activeTurn.stopTimer.unref?.();
            }
            return "handled";
          } else {
            if (session.followUps.length >= 32) {
              this.#emitCommandResult(session.publicId, commandId, false, "failure", "runtime_busy");
              return "handled";
            }
            session.followUps.push({
              commandId,
              text: command.text,
              clientMessageId,
              ...(command.attachments ? { attachments: command.attachments } : {}),
            });
            this.#emitCommandResult(session.publicId, commandId, true, "pending");
            return "handled";
          }
        }
        this.#startMobilePromptTurn(
          session,
          {
            commandId,
            text: command.text,
            clientMessageId,
            ...(command.attachments ? { attachments: command.attachments } : {}),
          },
          true,
        );
        return "handled";
      }

      case "stop": {
        if (!session.turn && session.followUps.length === 0) {
          this.#emitCommandResult(session.publicId, commandId, false, "not_cancelable");
          return "handled";
        }
        this.#cancelQueuedFollowUps(session);
        if (!session.turn) {
          this.#emitCommandResult(session.publicId, commandId, true, "success");
          return "handled";
        }
        const activeTurn = session.turn;
        activeTurn.stopping = true;
        activeTurn.stops.add(commandId);
        this.#emitCommandResult(session.publicId, commandId, true, "pending");
        this.#cancelApprovals(session, "cancelled");
        this.#connection.notify("session/cancel", { sessionId: session.nativeId });
        if (activeTurn.origin === "peer" && !activeTurn.stopTimer) {
          activeTurn.stopTimer = setTimeout(() => {
            activeTurn.stopTimer = undefined;
            if (session.turn === activeTurn) {
              this.#cancelQueuedFollowUps(session);
              this.#completeTurn(session, activeTurn, "cancelled", { drainFollowUps: false });
            }
          }, STOP_CANCEL_GRACE_MS);
          activeTurn.stopTimer.unref?.();
        }
        return "handled";
      }

      case "interaction.respond": {
        const pending = session.approvals.get(command.requestId);
        if (!pending) {
          this.#emitCommandResult(session.publicId, commandId, false, "failure", "interaction_not_found");
          return "handled";
        }
        const payload = pending.decode(command.response);
        if (!payload && command.response.kind !== "cancel") {
          this.#emitCommandResult(
            session.publicId,
            commandId,
            false,
            "failure",
            "invalid_interaction_response",
          );
          return "handled";
        }
        clearTimeout(pending.timer);
        session.approvals.delete(command.requestId);
        if (command.response.kind === "cancel" || !payload) {
          if (pending.rpc.method === "elicitation/create") pending.rpc.respond({ action: "cancel" });
          else pending.rpc.respond({ outcome: { outcome: "cancelled" } });
        } else {
          pending.rpc.respond(payload);
        }
        this.#emitSession(session, {
          type: "interaction.resolved",
          requestId: command.requestId,
          source: "remote",
        });
        this.#publishMetadataChange(session);
        this.#emitCommandResult(session.publicId, commandId, true, "success");
        return "handled";
      }

      case "session.close": {
        if (command.sessionId !== session.publicId) {
          this.#emitCommandResult(session.publicId, commandId, false, "failure", "session_mismatch");
          return "handled";
        }
        if (!command.closeGeneration || command.closeGeneration !== session.closeGeneration) {
          this.#emitCommandResult(
            session.publicId,
            commandId,
            false,
            "failure",
            "close_generation_mismatch",
          );
          return "handled";
        }
        if (this.#descriptor.viewOnlyClose) {
          this.#emitCommandResult(session.publicId, commandId, true, "success");
          this.#detachSessionView(session, "已退出手机视图");
          return "handled";
        }
        void this.#closeNativeSession(session, commandId);
        return "handled";
      }

      case "permissions.update": {
        if (
          command.settingId === "mode" &&
          session.availableModes.some((m) => m.id === command.value)
        ) {
          void this.#connection
            .request(
              "session/set_mode",
              { sessionId: session.nativeId, modeId: command.value },
              15_000,
            )
            .then(() => {
              session.currentMode = command.value;
              this.#publishMetadataChange(session);
              this.#emitCommandResult(session.publicId, commandId, true, "success");
            })
            .catch((err) => {
              this.#emitCommandResult(
                session.publicId,
                commandId,
                false,
                "failure",
                err instanceof Error ? err.message : String(err),
              );
            });
          return "handled";
        }
        const opt = session.configOptions.find((item) => item.id === command.settingId);
        if (opt && opt.options.some((o) => o.value === command.value)) {
          void this.#connection
            .request(
              "session/set_config_option",
              { sessionId: session.nativeId, configId: opt.id, value: command.value },
              15_000,
            )
            .then((res) => {
              this.#applySessionConfigResponse(session, record(res));
              this.#publishMetadataChange(session);
              this.#emitCapabilities(session);
              this.#emitCommandResult(session.publicId, commandId, true, "success");
            })
            .catch((err) => {
              this.#emitCommandResult(
                session.publicId,
                commandId,
                false,
                "failure",
                err instanceof Error ? err.message : String(err),
              );
            });
          return "handled";
        }
        this.#emitCommandResult(
          session.publicId,
          commandId,
          false,
          "failure",
          "configuration_unavailable",
        );
        return "handled";
      }

      case "slash.execute": {
        if (
          command.name === "quit" ||
          command.name === RUNTIME_VIEW_CLOSE_CAPABILITY ||
          command.name === RUNTIME_CLOSE_CAPABILITY
        ) {
          if (this.#descriptor.viewOnlyClose) {
            this.#emitCommandResult(session.publicId, commandId, true, "success");
            this.#detachSessionView(session, "已退出手机视图");
            return "handled";
          }
          void this.#closeNativeSession(session, commandId);
          return "handled";
        }
        const opt = session.configOptions.find(
          (item) =>
            item.id === command.name || (command.name === "model" && item.category === "model"),
        );
        if (opt && command.args.trim()) {
          void this.#connection
            .request(
              "session/set_config_option",
              { sessionId: session.nativeId, configId: opt.id, value: command.args.trim() },
              15_000,
            )
            .then((res) => {
              this.#applySessionConfigResponse(session, record(res));
              this.#publishMetadataChange(session);
              this.#emitCapabilities(session);
              this.#emitCommandResult(session.publicId, commandId, true, "success");
            })
            .catch((err) => {
              this.#emitCommandResult(
                session.publicId,
                commandId,
                false,
                "failure",
                err instanceof Error ? err.message : String(err),
              );
            });
          return "handled";
        }
        return "unsupported";
      }

      default:
        return "unsupported";
    }
  }

  #ensureSession(
    nativeId: string,
    cwd: string,
    options: { authorizeWorkspace?: boolean } = {},
  ): LiveSession {
    const existing = this.#sessions.get(nativeId);
    const normalizedCwd =
      cwd && isAbsolute(cwd)
        ? normalizeWorkspaceCwd(cwd)
        : (this.#knownSessionCwds.get(nativeId) ?? "");
    if (existing) {
      if (normalizedCwd && (!existing.cwd || options.authorizeWorkspace === true)) {
        existing.cwd = normalizedCwd;
      }
      if (options.authorizeWorkspace === true && normalizedCwd) {
        this.#rememberKnownCwd(nativeId, normalizedCwd);
        if (!this.isRemoteEndpoint) {
          this.#toolkit.registerSession(nativeId, normalizedCwd);
        }
      }
      return existing;
    }
    const publicId = this.publicId(nativeId);
    if (options.authorizeWorkspace === true && normalizedCwd) {
      this.#rememberKnownCwd(nativeId, normalizedCwd);
      if (!this.isRemoteEndpoint) {
        this.#toolkit.registerSession(nativeId, normalizedCwd);
      }
    }
    const now = Date.now();
    const session: LiveSession = {
      nativeId,
      publicId,
      closeGeneration: randomUUID(),
      cwd: normalizedCwd,
      title: "",
      createdAt: now,
      modifiedAt: now,
      entries: [],
      entryBytes: 0,
      source: new RecoverableSessionSource(
        publicId,
        (ev) => {
          if (session.onlinePublished) this.#emitSession(session, ev);
        },
        { coalesceMs: 30 },
      ),
      preparer: new SessionSyncPreparer(),
      turn: undefined,
      replaying: false,
      detachedView: false,
      onlinePublished: false,
      activatedByClient: false,
      followUps: [],
      approvals: new Map(),
      availableModes: [],
      configOptions: [],
    };
    this.#sessions.set(nativeId, session);
    return session;
  }

  #startMobilePromptTurn(
    session: LiveSession,
    item: QueuedFollowUp,
    emitInitialPending: boolean,
  ): void {
    const conn = this.#connection;
    if (!conn || !this.isReady()) {
      this.#emitCommandResult(session.publicId, item.commandId, false, "failure", "runtime_offline");
      return;
    }
    const promptBlocks: Array<{ type: "text"; text: string }> = [];
    if (item.text) {
      promptBlocks.push({ type: "text", text: item.text });
    }
    if (Array.isArray(item.attachments) && item.attachments.length > 0) {
      const refs = item.attachments.map((p) => `[Attached file: ${p}]`).join("\n");
      promptBlocks.push({ type: "text", text: refs });
    }
    if (promptBlocks.length === 0) {
      promptBlocks.push({ type: "text", text: item.text });
    }
    const expectedEchoText = promptBlocks.map((b) => b.text).join("");
    const turn = this.#beginTurn(session, {
      origin: "mobile",
      userText: item.text,
      clientMessageId: item.clientMessageId,
      commandId: item.commandId,
      expectedEchoText,
    });
    if (emitInitialPending) {
      this.#emitCommandResult(session.publicId, item.commandId, true, "pending");
    }
    void conn
      .request(
        "session/prompt",
        {
          sessionId: session.nativeId,
          prompt: promptBlocks,
          _meta: { clientMessageId: item.clientMessageId },
        },
        0,
      )
      .then((res) => {
        const stopReason =
          typeof record(res).stopReason === "string" ? String(record(res).stopReason) : "end_turn";
        if (session.turn === turn) {
          this.#completeTurn(
            session,
            turn,
            stopReason === "cancelled" || turn.stopping ? "cancelled" : "completed",
          );
        }
      })
      .catch((err) => {
        if (session.turn === turn) {
          const cancelled = turn.stopping;
          if (!cancelled && !turn.assistant) {
            this.#appendAssistantDelta(
              session,
              turn,
              "text",
              `请求失败：${err instanceof Error ? err.message : String(err)}`,
            );
          }
          this.#completeTurn(session, turn, cancelled ? "cancelled" : "failed");
        }
      });
  }

  #cancelQueuedFollowUps(session: LiveSession): void {
    const queued = session.followUps.splice(0, session.followUps.length);
    for (const item of queued) {
      this.#emitCommandResult(session.publicId, item.commandId, false, "cancelled");
    }
  }

  #clearStopTimer(turn: ActiveTurn): void {
    if (turn.stopTimer) {
      clearTimeout(turn.stopTimer);
      turn.stopTimer = undefined;
    }
  }

  #cancelApprovals(
    session: LiveSession,
    reason: "cancelled" | "owner_closed" | "disconnected",
    onlyTurnId?: string,
  ): void {
    let changed = false;
    for (const [reqId, pending] of session.approvals) {
      if (onlyTurnId !== undefined && pending.turnId !== onlyTurnId) {
        continue;
      }
      clearTimeout(pending.timer);
      session.approvals.delete(reqId);
      if (pending.rpc.method === "elicitation/create") pending.rpc.respond({ action: "cancel" });
      else pending.rpc.respond({ outcome: { outcome: "cancelled" } });
      this.#emitSession(session, { type: "interaction.cancelled", requestId: reqId, reason });
      changed = true;
    }
    if (changed) {
      this.#publishMetadataChange(session);
    }
  }

  #consumeMobileEcho(turn: ActiveTurn, chunkText: string): boolean {
    if (turn.echoDone || Boolean(turn.assistant) || turn.tools.size > 0) return false;
    if (!chunkText) return true;
    const candidate = turn.echoedText + chunkText;
    const trimmedCandidate = candidate.replace(/\n+/gu, "");
    const trimmedExpected = turn.expectedEchoText.replace(/\n+/gu, "");
    if (!turn.expectedEchoText.startsWith(candidate) && !trimmedExpected.startsWith(trimmedCandidate)) {
      return false;
    }
    turn.echoedText = candidate;
    if (
      candidate.length >= turn.expectedEchoText.length ||
      trimmedCandidate.length >= trimmedExpected.length
    ) {
      turn.echoDone = true;
    }
    return true;
  }

  #updateCommittedUserEntry(session: LiveSession, turn: ActiveTurn, nextText: string): void {
    const bounded = clampUtf8Text(nextText, this.#maxUserMessageBytes);
    turn.userText = bounded;
    if (!turn.userMessage) {
      const msgId = turn.clientMessageId ?? randomUUID();
      const userMessage: ChatMessage = {
        messageId: msgId,
        ...(turn.clientMessageId ? { clientMessageId: turn.clientMessageId } : {}),
        role: "user",
        content: [{ type: "text", text: bounded }],
        timestamp: turn.startedAt,
      };
      turn.userMessage = userMessage;
      const entry = this.#commitEntry(session, userMessage, turn);
      turn.persistedMessages.push({ messageId: userMessage.messageId, entryId: entry.entryId });
      if (!session.replaying) {
        this.#emitSession(session, { type: "message.started", message: userMessage });
        this.#emitSession(session, { type: "message.finished", message: userMessage });
      }
      return;
    }
    const updatedMsg = clampMessageToByteBudget(
      { ...turn.userMessage, content: [{ type: "text", text: bounded }] },
      this.#maxSessionEntryBytes,
    );
    turn.userMessage = updatedMsg;
    const targetEntryId = `entry:${updatedMsg.messageId}`;
    const idx = session.entries.findIndex((e) => e.entryId === targetEntryId);
    if (idx >= 0) {
      const prev = session.entries[idx]!;
      const prevSize = ENTRY_BYTES.get(prev) ?? 0;
      const nextSize = estimateMessageBytes(updatedMsg);
      const nextEntry: RemoteSessionEntry = { ...prev, data: { message: updatedMsg } };
      ENTRY_BYTES.set(nextEntry, nextSize);
      session.entries[idx] = nextEntry;
      session.entryBytes = Math.max(0, session.entryBytes - prevSize) + nextSize;
    }
    if (!session.replaying) {
      session.source.reconcile(
        session.entries,
        session.entries.at(-1)?.entryId ?? null,
        turn.persistedMessages,
      );
      this.#emitSession(session, { type: "message.finished", message: updatedMsg });
    }
  }

  #handleNotification(method: string, params: JsonObject): void {
    if (
      method === "$/cancel_request" ||
      method === "session/permission_resolved" ||
      method === "session/interaction_resolved"
    ) {
      const targetSessionId =
        typeof params.sessionId === "string" && params.sessionId.trim()
          ? params.sessionId.trim()
          : undefined;
      const targetReqId = params.requestId ?? params.id;
      const targetToolCallId =
        targetSessionId !== undefined && typeof params.toolCallId === "string"
          ? params.toolCallId
          : undefined;
      const candidateSessions =
        targetSessionId !== undefined
          ? this.#sessions.has(targetSessionId)
            ? [this.#sessions.get(targetSessionId)!]
            : []
          : [...this.#sessions.values()];
      for (const session of candidateSessions) {
        for (const [orbisReqId, pending] of session.approvals) {
          if (
            (targetReqId !== undefined &&
              (pending.rpcId === targetReqId ||
                pending.nativeRequestId === targetReqId ||
                orbisReqId === targetReqId)) ||
            (targetToolCallId !== undefined && pending.toolCallId === targetToolCallId)
          ) {
            clearTimeout(pending.timer);
            session.approvals.delete(orbisReqId);
            if (pending.rpc.method === "elicitation/create") pending.rpc.respond({ action: "cancel" });
            else pending.rpc.respond({ outcome: { outcome: "cancelled" } });
            if (method === "$/cancel_request") {
              this.#emitSession(session, {
                type: "interaction.cancelled",
                requestId: orbisReqId,
                reason: "cancelled",
              });
            } else {
              this.#emitSession(session, {
                type: "interaction.resolved",
                requestId: orbisReqId,
                source: "local",
              });
            }
            this.#publishMetadataChange(session);
          }
        }
      }
      return;
    }

    if (method !== "session/update") return;
    const nativeId = this.#validNativeSessionId(params.sessionId);
    if (!nativeId) return;
    if (
      !this.#sessions.has(nativeId) &&
      (this.#detachedViewSessions.has(nativeId) || this.#closedNativeSessions.has(nativeId))
    ) {
      return;
    }
    const update = record(params.update);
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (!kind) return;

    const isNewSession = !this.#sessions.has(nativeId);
    if (isNewSession && !this.#admitLiveSessionSlot(false)) {
      return;
    }
    const cwdHint =
      typeof params.cwd === "string" && isAbsolute(params.cwd)
        ? normalizeWorkspaceCwd(params.cwd)
        : (this.#knownSessionCwds.get(nativeId) ?? "");
    const session = this.#ensureSession(nativeId, cwdHint, { authorizeWorkspace: false });
    if (cwdHint && !session.cwd) {
      session.cwd = cwdHint;
    }
    if (!session.onlinePublished && !session.replaying && !session.detachedView) {
      this.#publishSessionOnline(session);
      if (isNewSession) {
        this.onCatalogChange?.();
      }
    }
    session.modifiedAt = Date.now();

    if (session.replaying) {
      this.#ingestReplayUpdate(session, kind, update);
      return;
    }

    switch (kind) {
      case "user_message_chunk": {
        const chunkText = extractContentText(update.content);
        const meta = record(update._meta);
        const echoedClientId =
          typeof meta.clientMessageId === "string" ? meta.clientMessageId : undefined;

        if (echoedClientId !== undefined) {
          if (session.turn?.origin === "mobile" && session.turn.clientMessageId === echoedClientId) {
            session.turn.echoDone = true;
            return;
          }
          if (session.followUps.some((f) => f.clientMessageId === echoedClientId)) {
            return;
          }
        } else if (
          session.turn?.origin === "mobile" &&
          this.#consumeMobileEcho(session.turn, chunkText)
        ) {
          return;
        }

        const shouldStartNewPeerTurn =
          !session.turn ||
          session.turn.origin !== "peer" ||
          Boolean(session.turn.assistant) ||
          session.turn.tools.size > 0 ||
          (echoedClientId !== undefined &&
            session.turn.clientMessageId !== undefined &&
            session.turn.clientMessageId !== echoedClientId);

        if (shouldStartNewPeerTurn) {
          if (session.turn) {
            const prior = session.turn;
            const priorOutcome =
              prior.origin === "mobile" && !prior.assistant && prior.tools.size === 0
                ? "cancelled"
                : "completed";
            this.#completeTurn(session, prior, priorOutcome, { drainFollowUps: false });
          }
          this.#beginTurn(session, {
            origin: "peer",
            userText: clampUtf8Text(chunkText, this.#maxUserMessageBytes),
            ...(echoedClientId ? { clientMessageId: echoedClientId } : {}),
          });
        } else if (chunkText && session.turn) {
          const maxBytes = this.#maxUserMessageBytes;
          const usedBytes = encoder.encode(session.turn.userText).byteLength;
          if (usedBytes < maxBytes) {
            const piece = clampUtf8Text(chunkText, maxBytes - usedBytes);
            if (piece) {
              this.#updateCommittedUserEntry(session, session.turn, session.turn.userText + piece);
            }
          }
        }
        return;
      }

      case "agent_thought_chunk": {
        const delta = extractContentText(update.content);
        if (!delta) return;
        const turn = session.turn ?? this.#beginTurn(session, { origin: "peer", userText: "" });
        this.#appendAssistantDelta(session, turn, "thinking", delta);
        return;
      }

      case "agent_message_chunk": {
        const delta = extractContentText(update.content);
        if (!delta) return;
        const turn = session.turn ?? this.#beginTurn(session, { origin: "peer", userText: "" });
        this.#appendAssistantDelta(session, turn, "text", delta);
        return;
      }

      case "tool_call":
      case "tool_call_update": {
        const turn = session.turn ?? this.#beginTurn(session, { origin: "peer", userText: "" });
        this.#upsertToolCall(session, turn, update);
        return;
      }

      case "session_info_update": {
        if (typeof update.title === "string") {
          session.title = update.title.slice(0, 256);
          this.#publishMetadataChange(session);
          this.onCatalogChange?.();
        }
        return;
      }

      case "current_mode_update": {
        if (typeof update.currentModeId === "string") {
          session.currentMode = update.currentModeId;
          this.#publishMetadataChange(session);
        }
        return;
      }

      case "config_option_update": {
        this.#applySessionConfigResponse(session, update);
        this.#publishMetadataChange(session);
        this.#emitCapabilities(session);
        return;
      }

      case "usage_update": {
        const used =
          typeof update.used === "number" ? Math.max(0, Math.floor(update.used)) : undefined;
        const size =
          typeof update.size === "number" && update.size > 0 ? Math.floor(update.size) : undefined;
        if (used !== undefined && size !== undefined) {
          session.contextUsage = {
            tokens: used,
            contextWindow: size,
            percent: Math.min(100, Math.round((used / size) * 100)),
          };
          this.#publishMetadataChange(session);
        }
        return;
      }

      case "turn_complete":
      case "session_turn_end": {
        const activeTurn = session.turn;
        if (!activeTurn || activeTurn.origin !== "peer") return;
        const stopReason = typeof update.stopReason === "string" ? update.stopReason : "end_turn";
        const resolvedOutcome =
          stopReason === "cancelled" || activeTurn.stopping ? "cancelled" : "completed";
        this.#completeTurn(session, activeTurn, resolvedOutcome);
        return;
      }

      default:
        return;
    }
  }

  async #handleRequest(req: AcpRequest): Promise<void> {
    if (await this.#toolkit.handleRequest(req)) return;

    if (req.method !== "elicitation/create" && req.method !== "session/request_permission") {
      req.reject(`Unsupported ACP client request: ${req.method}`);
      return;
    }

    const nativeId = this.#validNativeSessionId(req.params.sessionId);
    const session = nativeId ? this.#sessions.get(nativeId) : undefined;
    if (!session || session.closing || (session.detachedView && !this.#descriptor.viewOnlyClose)) {
      if (req.method === "session/request_permission") req.respond({ outcome: { outcome: "cancelled" } });
      else req.respond({ action: "decline" });
      return;
    }

    if (req.method === "elicitation/create") {
      const form = agyElicitation(req.params);
      if (!form || session.approvals.size >= 16) {
        req.respond({ action: "decline" });
        return;
      }
      const requestId = randomUUID();
      const title =
        typeof req.params.message === "string" && req.params.message.trim()
          ? req.params.message.trim().slice(0, 512)
          : this.#descriptor.title;
      const interaction: InteractionRequest = {
        runtimeId: session.publicId,
        requestId,
        extensionId: `orbis.${this.kind}.acp`,
        expiresAt: Date.now() + INTERACTION_TTL_MS,
        kind: "questionnaire",
        title,
        questions: form.questions,
      };
      const nativeReqId =
        typeof req.params.requestId === "string" || typeof req.params.requestId === "number"
          ? req.params.requestId
          : undefined;
      this.#registerApproval(session, {
        requestId,
        ...(req.id !== undefined ? { rpcId: req.id } : {}),
        ...(nativeReqId !== undefined ? { nativeRequestId: nativeReqId } : {}),
        request: interaction,
        rpc: req,
        decode: (resp) => {
          const content = form.decode(resp);
          return content ? { action: "accept", content } : undefined;
        },
      });
      return;
    }

    const options = Array.isArray(req.params.options) ? req.params.options : [];
    if (options.length === 0 || options.length > 32 || session.approvals.size >= 16) {
      req.respond({ outcome: { outcome: "cancelled" } });
      return;
    }
    const choices = new Map<string, string>();
    const visible: Array<{ value: string; label: string }> = [];
    for (const item of options) {
      const opt = record(item);
      const optionId = typeof opt.optionId === "string" ? opt.optionId.trim() : "";
      const optKind = typeof opt.kind === "string" ? opt.kind : "";
      if (
        !optionId ||
        !["allow_once", "allow_always", "reject_once", "reject_always"].includes(optKind)
      ) {
        continue;
      }
      const value = randomUUID();
      choices.set(value, optionId);
      const fallbackLabel =
        optKind === "allow_always"
          ? "始终允许"
          : optKind === "allow_once"
            ? "允许一次"
            : optKind === "reject_always"
              ? "始终拒绝"
              : "拒绝";
      const label =
        typeof opt.name === "string" && opt.name.trim()
          ? opt.name.trim().slice(0, 120)
          : fallbackLabel;
      visible.push({ value, label });
    }
    if (visible.length === 0) {
      req.respond({ outcome: { outcome: "cancelled" } });
      return;
    }
    const tool = record(req.params.toolCall);
    const toolCallId = typeof tool.toolCallId === "string" ? tool.toolCallId : undefined;
    const rawTitle =
      (typeof tool.title === "string" && tool.title.trim()) ||
      (typeof tool.name === "string" && tool.name.trim()) ||
      this.#descriptor.title;
    const requestId = randomUUID();
    const interaction: InteractionRequest = {
      runtimeId: session.publicId,
      requestId,
      extensionId: `orbis.${this.kind}.acp`,
      expiresAt: Date.now() + INTERACTION_TTL_MS,
      kind: "select",
      title: rawTitle.slice(0, 512),
      toolName: rawTitle.slice(0, 256),
      options: visible,
    };
    const nativeReqId =
      typeof req.params.requestId === "string" || typeof req.params.requestId === "number"
        ? req.params.requestId
        : undefined;
    this.#registerApproval(session, {
      requestId,
      ...(req.id !== undefined ? { rpcId: req.id } : {}),
      ...(nativeReqId !== undefined ? { nativeRequestId: nativeReqId } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      request: interaction,
      rpc: req,
      decode: (resp) => {
        const selectedOptionId = resp.kind === "select" ? choices.get(resp.value) : undefined;
        return selectedOptionId
          ? { outcome: { outcome: "selected", optionId: selectedOptionId } }
          : undefined;
      },
    });
  }

  #registerApproval(session: LiveSession, spec: Omit<PendingApproval, "timer">): void {
    const turnId = session.turn?.id;
    const timer = setTimeout(() => {
      const active = session.approvals.get(spec.requestId);
      if (!active) return;
      session.approvals.delete(spec.requestId);
      if (active.rpc.method === "elicitation/create") active.rpc.respond({ action: "cancel" });
      else active.rpc.respond({ outcome: { outcome: "cancelled" } });
      this.#emitSession(session, {
        type: "interaction.cancelled",
        requestId: spec.requestId,
        reason: "timeout",
      });
      this.#publishMetadataChange(session);
    }, INTERACTION_TTL_MS);
    timer.unref?.();

    session.approvals.set(spec.requestId, {
      ...spec,
      ...(turnId ? { turnId } : {}),
      timer,
    });
    this.#emitSession(session, { type: "interaction.requested", request: spec.request });
    this.#publishMetadataChange(session);
  }

  #beginTurn(
    session: LiveSession,
    opts: {
      origin: "mobile" | "peer";
      userText: string;
      clientMessageId?: string;
      commandId?: string;
      expectedEchoText?: string;
    },
  ): ActiveTurn {
    const now = Date.now();
    const turnId = randomUUID();
    const msgId = opts.clientMessageId ?? randomUUID();
    const boundedUserText = clampUtf8Text(opts.userText, this.#maxUserMessageBytes);
    const userMessage: ChatMessage | undefined = boundedUserText
      ? {
          messageId: msgId,
          ...(opts.clientMessageId ? { clientMessageId: opts.clientMessageId } : {}),
          role: "user",
          content: [{ type: "text", text: boundedUserText }],
          timestamp: now,
        }
      : undefined;

    const expectedEchoText = opts.origin === "mobile" ? opts.expectedEchoText ?? boundedUserText : "";
    const turn: ActiveTurn = {
      id: turnId,
      startedAt: now,
      origin: opts.origin,
      ...(userMessage ? { userMessage } : {}),
      userText: boundedUserText,
      ...(opts.clientMessageId ? { clientMessageId: opts.clientMessageId } : {}),
      expectedEchoText,
      echoedText: "",
      echoDone: opts.origin !== "mobile" || expectedEchoText.length === 0,
      persistedMessages: [],
      tools: new Map(),
      commands: new Set(opts.commandId ? [opts.commandId] : []),
      stops: new Set(),
      stopping: false,
    };
    session.turn = turn;
    if (userMessage) {
      const entry = this.#commitEntry(session, userMessage, turn);
      turn.persistedMessages.push({ messageId: userMessage.messageId, entryId: entry.entryId });
      this.#emitSession(session, { type: "message.started", message: userMessage });
      this.#emitSession(session, { type: "message.finished", message: userMessage });
    }
    const startedEv: RuntimeEvent = { type: "turn.started", turnId, startedAt: now };
    session.source.observe(startedEv);
    session.source.flushPending();
    this.#emitSession(session, startedEv);
    this.#publishMetadataChange(session);
    return turn;
  }

  #appendAssistantDelta(
    session: LiveSession,
    turn: ActiveTurn,
    type: "text" | "thinking",
    delta: string,
  ): void {
    turn.echoDone = true;
    for (const part of segmentContent(turn.assistant, type, delta)) {
      if (part.start) {
        if (turn.assistant) {
          const finished = turn.assistant;
          const entry = this.#commitEntry(session, finished, turn);
          turn.persistedMessages.push({ messageId: finished.messageId, entryId: entry.entryId });
          session.source.discardLiveMessage(finished.messageId);
          this.#emitSession(session, { type: "message.finished", message: finished });
        }
        turn.assistant = {
          messageId: randomUUID(),
          role: "assistant",
          content: part.content,
          timestamp: Date.now(),
        };
        this.#emitSession(session, {
          type: "message.started",
          message: { ...turn.assistant, content: [] },
        });
      } else if (turn.assistant) {
        turn.assistant.content = part.content;
      }
      if (turn.assistant) {
        const contentIndex = turn.assistant.content.length - 1;
        this.#emitSession(session, {
          type: "message.delta",
          messageId: turn.assistant.messageId,
          contentType: type,
          contentIndex,
          delta: part.delta,
        });
        session.source.upsertMessage({
          message: turn.assistant,
          finished: false,
          contentComplete: false,
        });
      }
    }
  }

  #upsertToolCall(session: LiveSession, turn: ActiveTurn, update: JsonObject): void {
    turn.echoDone = true;
    const rawId =
      typeof update.toolCallId === "string" && update.toolCallId.trim()
        ? update.toolCallId.trim().slice(0, 512)
        : randomUUID();
    const prev = turn.tools.get(rawId);
    if (prev?.phase === "finished") return;
    if (!prev && turn.tools.size >= MAX_TOOLS_PER_TURN) return;
    if (!prev && turn.assistant) {
      const assistant = turn.assistant;
      delete turn.assistant;
      const entry = this.#commitEntry(session, assistant, turn);
      turn.persistedMessages.push({ messageId: assistant.messageId, entryId: entry.entryId });
      if (!session.replaying) {
        session.source.discardLiveMessage(assistant.messageId);
        this.#emitSession(session, { type: "message.finished", message: assistant });
      }
    }
    const wireId =
      prev?.tool.toolCallId ??
      `ext-tool:${createHash("sha256")
        .update(`${session.publicId}:${turn.id}:${rawId}`)
        .digest("hex")
        .slice(0, 32)}`;
    const toolName =
      (typeof update.title === "string" && update.title.trim()) ||
      (typeof update.name === "string" && update.name.trim()) ||
      prev?.toolName ||
      "acp_tool";
    const statusRaw = typeof update.status === "string" ? update.status : "in_progress";
    const isFinished =
      statusRaw === "completed" || statusRaw === "failed" || statusRaw === "cancelled";
    const isError = statusRaw === "failed";

    const contents: NonNullable<ToolSummary["contents"]> = [...(prev?.contents ?? [])];
    const locator = (part: ToolContentLocator["part"]): ToolContentLocator => ({
      projectionVersion: 1,
      tool: {
        agent: { hostId: this.#toolHostId, agentKind: this.kind, sessionId: session.publicId },
        toolCallId: wireId,
      },
      part,
    });

    if (this.#toolCapture && update.rawInput !== undefined) {
      const inputJson =
        typeof update.rawInput === "string"
          ? update.rawInput
          : JSON.stringify(update.rawInput, null, 2);
      if (inputJson) {
        this.#toolCapture.replace(locator("arguments"), "json", inputJson, true);
        if (!contents.some((c) => c.part === "arguments")) {
          contents.push({
            part: "arguments",
            format: "json",
            availability: "readable",
            readCapability: "whole-source",
          });
        }
      }
    }

    const outputText = extractToolOutputText(update);
    if (this.#toolCapture && outputText) {
      this.#toolCapture.replace(locator("output"), "text", outputText, isFinished);
      if (!contents.some((c) => c.part === "output")) {
        contents.push({
          part: "output",
          format: "text",
          availability: "readable",
          readCapability: "whole-source",
        });
      }
    }

    const conciseOutput = outputText
      ? outputText.replace(/\s+/gu, " ").trim().slice(0, 200)
      : undefined;
    const summary = createToolSummary({
      tool: {
        agent: { hostId: this.#toolHostId, agentKind: this.kind, sessionId: session.publicId },
        toolCallId: wireId,
      },
      toolName: toolName.slice(0, 160),
      phase: isFinished ? "finished" : "running",
      ...(isFinished ? { isError } : {}),
      turnId: prev?.turnId ?? turn.id,
      order: prev?.order ?? turn.tools.size,
      contents,
      ...(conciseOutput && isFinished
        ? isError
          ? { errorSummary: conciseOutput }
          : { resultSummary: conciseOutput }
        : {}),
    });
    turn.tools.set(rawId, summary);

    const toolMsg: ChatMessage = {
      messageId: wireId,
      role: "tool",
      timestamp: Date.now(),
      content: [],
      toolSummary: summary,
    };
    if (session.replaying) {
      if (isFinished) {
        const entry = this.#commitEntry(session, toolMsg, turn);
        turn.persistedMessages.push({ messageId: wireId, entryId: entry.entryId });
      }
      return;
    }
    if (!prev) {
      this.#emitSession(session, { type: "message.started", message: toolMsg });
    }
    if (isFinished) {
      const entry = this.#commitEntry(session, toolMsg, turn);
      turn.persistedMessages.push({ messageId: wireId, entryId: entry.entryId });
      session.source.discardLiveMessage(wireId);
      this.#emitSession(session, { type: "message.finished", message: toolMsg });
    } else {
      session.source.upsertMessage({ message: toolMsg, finished: false, contentComplete: false });
    }
  }

  #completeTurn(
    session: LiveSession,
    turn: ActiveTurn,
    outcome: "completed" | "failed" | "cancelled",
    options: { drainFollowUps?: boolean } = {},
  ): void {
    this.#clearStopTimer(turn);
    turn.echoDone = true;
    if (turn.assistant) {
      const assistant = turn.assistant;
      delete turn.assistant;
      const entry = this.#commitEntry(session, assistant, turn);
      turn.persistedMessages.push({ messageId: assistant.messageId, entryId: entry.entryId });
      session.source.discardLiveMessage(assistant.messageId);
      this.#emitSession(session, { type: "message.finished", message: assistant });
    }
    session.turn = undefined;
    if (outcome === "cancelled" || outcome === "failed") {
      this.#cancelApprovals(session, "cancelled", turn.id);
    }
    const endedAt = Date.now();
    const finishedEv: RuntimeEvent = {
      type: "turn.finished",
      turnId: turn.id,
      startedAt: turn.startedAt,
      durationMs: Math.max(0, endedAt - turn.startedAt),
      outcome,
      persistedMessages: turn.persistedMessages,
    };
    session.source.transaction(() => {
      session.source.observe(finishedEv);
      for (const summary of turn.tools.values()) {
        session.source.discardLiveMessage(summary.tool.toolCallId);
      }
      session.source.reconcile(
        session.entries,
        session.entries.at(-1)?.entryId ?? null,
        turn.persistedMessages,
      );
    });
    session.source.flushPending();
    this.#emitSession(session, finishedEv);

    for (const cmdId of turn.commands) {
      this.#emitCommandResult(
        session.publicId,
        cmdId,
        outcome === "completed",
        outcome === "cancelled" ? "cancelled" : outcome === "completed" ? "success" : "failure",
      );
    }
    for (const stopId of turn.stops) {
      this.#emitCommandResult(session.publicId, stopId, true, "success");
    }
    if (outcome === "cancelled" || outcome === "failed") {
      const retainedSteer = session.followUps.filter((item) => item.isSteer === true);
      const cancelledQueued = session.followUps.filter((item) => item.isSteer !== true);
      session.followUps.splice(0, session.followUps.length, ...retainedSteer);
      for (const item of cancelledQueued) {
        this.#emitCommandResult(session.publicId, item.commandId, false, "cancelled");
      }
    }
    this.#publishMetadataChange(session);

    if (
      options.drainFollowUps !== false &&
      !session.turn &&
      !session.closing &&
      this.isReady() &&
      this.#connection &&
      this.#sessions.get(session.nativeId) === session
    ) {
      const next = session.followUps.shift();
      if (next) {
        this.#startMobilePromptTurn(session, next, false);
      }
    }
  }

  #commitEntry(session: LiveSession, rawMessage: ChatMessage, turn?: ActiveTurn): RemoteSessionEntry {
    const maxEntries = this.#maxSessionEntries;
    const maxBytes = this.#maxSessionEntryBytes;
    const message = clampMessageToByteBudget(rawMessage, maxBytes);
    const size = estimateMessageBytes(message);
    const parentId = session.entries.at(-1)?.entryId ?? null;
    const entry: RemoteSessionEntry = {
      entryId: `entry:${message.messageId}`,
      parentId,
      type: "message",
      timestamp: new Date(message.timestamp).toISOString(),
      data: { message },
    };
    ENTRY_BYTES.set(entry, size);
    session.entries.push(entry);
    session.entryBytes += size;
    let trimmed = false;
    while (
      session.entries.length > 1 &&
      (session.entries.length > maxEntries || session.entryBytes > maxBytes)
    ) {
      const evicted = session.entries.shift()!;
      session.entryBytes = Math.max(0, session.entryBytes - (ENTRY_BYTES.get(evicted) ?? 0));
      trimmed = true;
    }
    if (trimmed && session.entries[0] && session.entries[0].parentId !== null) {
      const headSize = ENTRY_BYTES.get(session.entries[0]) ?? 0;
      const rerooted: RemoteSessionEntry = { ...session.entries[0], parentId: null };
      ENTRY_BYTES.set(rerooted, headSize);
      session.entries[0] = rerooted;
    }
    if (!session.replaying) {
      session.source.reconcile(
        session.entries,
        session.entries.at(-1)?.entryId ?? null,
        turn?.persistedMessages,
      );
    }
    return entry;
  }

  #newReplayTurn(): ActiveTurn {
    return {
      id: randomUUID(),
      startedAt: Date.now(),
      origin: "peer",
      userText: "",
      expectedEchoText: "",
      echoedText: "",
      echoDone: true,
      persistedMessages: [],
      tools: new Map(),
      commands: new Set(),
      stops: new Set(),
      stopping: false,
    };
  }

  #ingestReplayUpdate(session: LiveSession, kind: string, update: JsonObject): void {
    if (kind === "user_message_chunk") {
      const chunkText = extractContentText(update.content);
      if (!chunkText) return;
      const meta = record(update._meta);
      const clientId =
        typeof meta.clientMessageId === "string" ? meta.clientMessageId : undefined;
      const canAppendCurrent =
        session.turn !== undefined &&
        !session.turn.assistant &&
        session.turn.tools.size === 0 &&
        (!clientId || !session.turn.clientMessageId || session.turn.clientMessageId === clientId);
      if (!canAppendCurrent) {
        this.#finalizeReplayTurn(session);
        const nextTurn = this.#newReplayTurn();
        if (clientId) nextTurn.clientMessageId = clientId;
        session.turn = nextTurn;
      }
      const turn = session.turn!;
      const maxBytes = this.#maxUserMessageBytes;
      const usedBytes = encoder.encode(turn.userText).byteLength;
      if (usedBytes < maxBytes) {
        const piece = clampUtf8Text(chunkText, maxBytes - usedBytes);
        if (piece) {
          this.#updateCommittedUserEntry(session, turn, turn.userText + piece);
        }
      }
      return;
    }
    if (kind === "agent_thought_chunk" || kind === "agent_message_chunk") {
      const delta = extractContentText(update.content);
      if (!delta) return;
      session.turn ??= this.#newReplayTurn();
      const turn = session.turn;
      const blockType = kind === "agent_thought_chunk" ? "thinking" : "text";
      for (const part of segmentContent(turn.assistant, blockType, delta)) {
        if (part.start) {
          if (turn.assistant) this.#commitEntry(session, turn.assistant, turn);
          turn.assistant = {
            messageId: randomUUID(),
            role: "assistant",
            content: part.content,
            timestamp: Date.now(),
          };
        } else if (turn.assistant) {
          turn.assistant.content = part.content;
        }
      }
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      session.turn ??= this.#newReplayTurn();
      this.#upsertToolCall(session, session.turn, update);
      return;
    }
    if (kind === "session_info_update") {
      if (typeof update.title === "string") {
        session.title = update.title.slice(0, 256);
      }
      return;
    }
    if (kind === "current_mode_update") {
      if (typeof update.currentModeId === "string") {
        session.currentMode = update.currentModeId;
      }
      return;
    }
    if (kind === "config_option_update") {
      this.#applySessionConfigResponse(session, update);
      return;
    }
    if (kind === "usage_update") {
      const used = typeof update.used === "number" ? Math.max(0, Math.floor(update.used)) : undefined;
      const size =
        typeof update.size === "number" && update.size > 0 ? Math.floor(update.size) : undefined;
      if (used !== undefined && size !== undefined) {
        session.contextUsage = {
          tokens: used,
          contextWindow: size,
          percent: Math.min(100, Math.round((used / size) * 100)),
        };
      }
      return;
    }
    if (kind === "turn_complete" || kind === "session_turn_end") {
      this.#finalizeReplayTurn(session);
    }
  }

  #finalizeReplayTurn(session: LiveSession): void {
    if (session.turn) {
      if (session.turn.assistant) {
        this.#commitEntry(session, session.turn.assistant, session.turn);
      }
      for (const summary of session.turn.tools.values()) {
        session.source.discardLiveMessage(summary.tool.toolCallId);
      }
    }
    session.turn = undefined;
  }

  #applySessionConfigResponse(session: LiveSession, res: JsonObject): void {
    const options = Array.isArray(res.configOptions) ? res.configOptions : [];
    const parsed: LiveSession["configOptions"] = [];
    for (const raw of options) {
      const opt = record(raw);
      const id = typeof opt.id === "string" ? opt.id.trim() : "";
      if (!id) continue;
      const category = typeof opt.category === "string" ? opt.category : undefined;
      const choiceList = Array.isArray(opt.options)
        ? opt.options.map(record).flatMap((v) =>
            typeof v.value === "string" && v.value.trim()
              ? [
                  {
                    value: v.value.trim(),
                    label:
                      typeof v.name === "string" && v.name.trim() ? v.name.trim() : v.value.trim(),
                  },
                ]
              : [],
          )
        : [];
      const currentValue = typeof opt.currentValue === "string" ? opt.currentValue : undefined;
      parsed.push({
        id,
        name: typeof opt.name === "string" && opt.name.trim() ? opt.name.trim() : id,
        ...(category ? { category } : {}),
        ...(currentValue !== undefined ? { currentValue } : {}),
        options: choiceList,
      });
      if ((id === "model" || category === "model") && currentValue) {
        const matchedLabel =
          choiceList.find((c) => c.value === currentValue)?.label ?? currentValue;
        session.currentModel = { provider: this.slug, id: currentValue, name: matchedLabel };
      }
    }
    if (parsed.length > 0) session.configOptions = parsed;
    const modes = record(res.modes);
    if (Array.isArray(modes.availableModes)) {
      const modeList = modes.availableModes.map(record).flatMap((m) =>
        typeof m.id === "string" && m.id.trim()
          ? [
              {
                id: m.id.trim(),
                name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.id.trim(),
                ...(typeof m.description === "string" && m.description.trim()
                  ? { description: m.description.trim() }
                  : {}),
              },
            ]
          : [],
      );
      if (modeList.length > 0) session.availableModes = modeList;
    }
    if (typeof modes.currentModeId === "string") {
      session.currentMode = modes.currentModeId;
    }
  }

  #buildPermissionManagement(session: LiveSession): PermissionManagement | undefined {
    const settings: PermissionManagement["settings"] = [];
    if (session.availableModes.length > 0) {
      settings.push({
        id: "mode",
        label: "运行模式",
        ...(session.currentMode ? { currentValue: session.currentMode } : {}),
        options: session.availableModes.map((m) => ({
          value: m.id,
          label: m.name,
          ...(m.description ? { description: m.description } : {}),
        })),
      });
    }
    for (const opt of session.configOptions) {
      if (opt.id === "model" || opt.category === "model" || opt.options.length === 0) continue;
      settings.push({
        id: opt.id,
        label: opt.name,
        ...(opt.currentValue ? { currentValue: opt.currentValue } : {}),
        options: opt.options,
      });
    }
    if (settings.length === 0) return undefined;
    const currentModeLabel =
      session.availableModes.find((m) => m.id === session.currentMode)?.name ?? session.currentMode;
    return {
      summary: currentModeLabel ?? this.#descriptor.shortTitle,
      details: `${this.#descriptor.title} 会话选项`,
      tone: "restricted",
      settings,
    };
  }

  #buildMetadata(session: LiveSession): RuntimeMetadata {
    const status: RuntimeMetadata["status"] =
      session.approvals.size > 0
        ? "waiting_local_interaction"
        : session.turn !== undefined
          ? "running"
          : "idle";
    const permissionManagement = this.#buildPermissionManagement(session);
    return {
      runtimeId: session.publicId,
      sessionId: session.publicId,
      name: this.#descriptor.title,
      ...(session.title ? { sessionName: session.title } : {}),
      cwd: session.cwd,
      hostname: localHostname(),
      status,
      sessionLeafId: session.entries.at(-1)?.entryId ?? null,
      ...(session.currentModel ? { model: session.currentModel } : {}),
      ...(session.currentMode ? { thinkingLevel: session.currentMode.slice(0, 64) } : {}),
      ...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
      ...(permissionManagement ? { permissionManagement } : {}),
      steerSupported: true,
    };
  }

  #emitCapabilities(session: LiveSession): void {
    const closeCommands: RuntimeSlashCommand[] = this.#descriptor.viewOnlyClose
      ? [
          {
            name: RUNTIME_VIEW_CLOSE_CAPABILITY,
            description: "退出手机视图",
            source: "builtin",
            closeGeneration: session.closeGeneration,
          },
        ]
      : this.#handshake?.supportsClose
        ? [
            {
              name: RUNTIME_CLOSE_CAPABILITY,
              description: "关闭会话",
              source: "builtin",
              closeGeneration: session.closeGeneration,
            },
          ]
        : [];
    const commands: RuntimeSlashCommand[] = [
      ...closeCommands,
      ...session.configOptions.map(
        (opt): RuntimeSlashCommand => ({
          name: opt.id,
          description: opt.name,
          source: "builtin",
          ...(opt.options.length > 0
            ? { argumentHint: opt.options.map((o) => o.value).join(" | ") }
            : {}),
        }),
      ),
    ];
    this.#emitSession(session, { type: "runtime.capabilities", capabilities: { commands } });
  }

  #publishSessionOnline(session: LiveSession): void {
    if (session.detachedView || session.replaying) return;
    const wasPublished = session.onlinePublished;
    session.onlinePublished = true;
    const meta = this.#buildMetadata(session);
    this.onMetadataChange?.(meta);
    if (!wasPublished) {
      if (session.source.version.seq > 0) {
        session.source.reestablish();
      }
      session.source.transaction(() => {
        session.source.reconcile(session.entries, session.entries.at(-1)?.entryId ?? null);
        session.source.setAvailability(true, true);
      });
      session.source.flushPending();
    }
    this.#emitCapabilities(session);
  }

  #publishMetadataChange(session: LiveSession): void {
    if (session.detachedView || session.replaying) return;
    const meta = this.#buildMetadata(session);
    this.onMetadataChange?.(meta);
    this.#emitSession(session, { type: "runtime.status", status: meta.status });
  }

  #detachSessionView(session: LiveSession, reason: string): void {
    if (session.detachedView) return;
    const snapshotMeta = this.#buildMetadata(session);
    this.#rememberBoundedSet(this.#detachedViewSessions, session.nativeId);
    const preserved = [...session.approvals.entries()];
    session.approvals.clear();
    const now = Date.now();
    for (const [oldReqId, pending] of preserved) {
      clearTimeout(pending.timer);
      this.#emit(session.publicId, {
        type: "interaction.cancelled",
        requestId: oldReqId,
        reason: "owner_closed",
      });
      const newReqId = randomUUID();
      const remainingMs = Math.max(1_000, pending.request.expiresAt - now);
      const timer = setTimeout(() => {
        const active = session.approvals.get(newReqId);
        if (!active) return;
        session.approvals.delete(newReqId);
        if (active.rpc.method === "elicitation/create") active.rpc.respond({ action: "cancel" });
        else active.rpc.respond({ outcome: { outcome: "cancelled" } });
        this.#emitSession(session, {
          type: "interaction.cancelled",
          requestId: newReqId,
          reason: "timeout",
        });
        this.#publishMetadataChange(session);
      }, remainingMs);
      timer.unref?.();
      session.approvals.set(newReqId, {
        ...pending,
        requestId: newReqId,
        request: { ...pending.request, requestId: newReqId },
        timer,
      });
    }
    session.detachedView = true;
    session.onlinePublished = false;
    session.closeGeneration = randomUUID();
    this.onOffline?.(snapshotMeta, reason);
  }

  async closeSessionFromResources(runtimeId: string): Promise<boolean> {
    if (this.#descriptor.viewOnlyClose || !this.canCloseSessions()) return false;
    const nativeId = this.nativeIdFromPublic(runtimeId);
    if (!nativeId) return false;
    const session = this.#sessions.get(nativeId);
    if (!session || session.closing || !this.#handshake?.supportsClose || !this.#connection) {
      return false;
    }
    session.closing = true;
    try {
      await this.#connection.request("session/close", { sessionId: session.nativeId }, 10_000);
    } catch {
      session.closing = false;
      return false;
    }
    this.#rememberBoundedSet(this.#closedNativeSessions, session.nativeId);
    this.#retireSession(session, "会话已关闭");
    this.onCatalogChange?.();
    return true;
  }

  async #closeNativeSession(session: LiveSession, commandId: string): Promise<void> {
    if (!this.#handshake?.supportsClose || !this.#connection) {
      this.#emitCommandResult(
        session.publicId,
        commandId,
        false,
        "failure",
        "unsupported_command",
      );
      return;
    }
    if (session.closing) {
      this.#emitCommandResult(
        session.publicId,
        commandId,
        false,
        "failure",
        "close_in_progress",
      );
      return;
    }
    session.closing = true;
    try {
      await this.#connection.request("session/close", { sessionId: session.nativeId }, 10_000);
    } catch (err) {
      session.closing = false;
      const status = err instanceof AcpUnconfirmedError ? "unconfirmed" : "failure";
      this.#emitCommandResult(
        session.publicId,
        commandId,
        false,
        status,
        err instanceof Error ? err.message : String(err),
      );
      return;
    }
    this.#rememberBoundedSet(this.#closedNativeSessions, session.nativeId);
    this.#emitCommandResult(session.publicId, commandId, true, "success");
    this.#retireSession(session, "会话已关闭");
    this.onCatalogChange?.();
  }

  #retireSession(session: LiveSession, reason: string): void {
    const wasDetached = session.detachedView;
    this.#cancelQueuedFollowUps(session);
    if (session.turn) {
      this.#completeTurn(session, session.turn, "cancelled", { drainFollowUps: false });
    }
    this.#cancelApprovals(session, "owner_closed");
    this.#sessions.delete(session.nativeId);
    void this.#toolkit.releaseSession(session.nativeId).catch(() => {});
    if (!wasDetached && !session.replaying) {
      this.onOffline?.(this.#buildMetadata(session), reason);
    }
  }

  #handleDisconnect(reason: string): void {
    this.#loadingSessions.clear();
    this.#detachedViewSessions.clear();
    this.#closedNativeSessions.clear();
    const activeSessions = [...this.#sessions.values()];
    this.#sessions.clear();
    for (const session of activeSessions) {
      const wasDetached = session.detachedView;
      this.#cancelQueuedFollowUps(session);
      if (session.replaying) {
        this.#finalizeReplayTurn(session);
      } else if (session.turn) {
        this.#completeTurn(session, session.turn, "failed", { drainFollowUps: false });
      }
      this.#cancelApprovals(session, "disconnected");
      void this.#toolkit.releaseSession(session.nativeId).catch(() => {});
      if (!wasDetached && !session.replaying) {
        this.onOffline?.(this.#buildMetadata(session), reason);
      }
    }
    this.onReadyChange?.();
  }

  #emitSession(session: LiveSession, event: RuntimeEvent): void {
    if (session.detachedView || session.replaying) return;
    this.#emit(session.publicId, event);
  }

  #emit(runtimeId: string, event: RuntimeEvent): void {
    this.#eventSink?.(event, runtimeId);
  }

  #emitCommandResult(
    runtimeId: string,
    commandId: string,
    ok: boolean,
    status: "pending" | "success" | "failure" | "cancelled" | "not_cancelable" | "unconfirmed",
    error?: string,
  ): void {
    this.#emit(runtimeId, {
      type: "command.result",
      commandId,
      ok,
      status,
      ...(error ? { error } : {}),
    });
  }
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractContentText).join("");
  }
  const obj = record(content);
  if (typeof obj.text === "string") return obj.text;
  if (obj.content !== undefined) return extractContentText(obj.content);
  return "";
}

function extractToolOutputText(update: JsonObject): string {
  if (typeof update.rawOutput === "string") return update.rawOutput;
  if (Array.isArray(update.content)) {
    const pieces: string[] = [];
    for (const item of update.content) {
      const obj = record(item);
      if (obj.type === "content" && obj.content !== undefined) {
        const text = extractContentText(obj.content);
        if (text) pieces.push(text);
      } else if (typeof obj.text === "string") {
        pieces.push(obj.text);
      }
    }
    if (pieces.length > 0) return pieces.join("\n");
  }
  if (update.rawOutput !== undefined) return JSON.stringify(update.rawOutput, null, 2);
  return "";
}
