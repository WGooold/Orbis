/**
 * ADR-0131 EXT-AGENT-03: Standard ACP v1 Extension Backend (`ext.<slug>`) supporting:
 * - Multi-client shared-session WebSocket (`acp-ws`) with bidirectional computer <-> mobile sync
 * - Managed headless subprocess (`acp-stdio`) over vendor-neutral ACP v1 JSON-RPC 2.0
 */
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import {
  RUNTIME_CLOSE_CAPABILITY, RUNTIME_VIEW_CLOSE_CAPABILITY, makeExtAgentKind,
  type AgentSessionSummary, type ChatMessage, type CustomAgentDescriptor, type ExtAgentKind,
  type InteractionRequest, type InteractionResponse, type PermissionManagement,
  type QuestionnaireQuestion, type RemoteSessionEntry, type RuntimeCommand,
  type RuntimeCommandStatus, type RuntimeEvent, type RuntimeMetadata, type RuntimeSlashCommand,
  type SessionConfigurationCatalog, type ToolSummary,
} from "@orbis/protocol";
import {
  ExtSessionJournal, ToolContentCapture, ToolContentReadError, clampUtf8Text, formatExtPublicId,
  type ExtTurnProjection, type ToolContentReader, type ToolContentStore,
} from "@orbis/runtime-bridge";
import {
  AcpResponseError, AcpUnconfirmedError, record,
  type AcpConnection, type AcpRequest, type JsonObject,
} from "./acp-client.js";
import {
  AcpClientWorkspaceToolkit, AcpWebSocketClient, StandardAcpStdioClient, type StandardAcpHandshake,
} from "./acp-ws-client.js";
import type {
  AgentActivateContext, AgentActivateTarget, AgentBackend, BackendActivation, CommandDispatch,
} from "./agent-backend.js";
import { agyElicitation } from "./agy-elicitation.js";
import type { NativeTranscript } from "./bot-transcript.js";
import {
  isLoopbackHostname, toCustomAgentDescriptor, validateAcpWebSocketUrl, type CustomAgentRegistration,
} from "./custom-agent-registry.js";
import { localHostname } from "./sessions.js";
import { ActivationError } from "./spawner.js";
import { normalizeWorkspaceCwd } from "./workspace-path.js";

const encoder = new TextEncoder();
const INTERACTION_TTL_MS = 2 * 60_000;
const STOP_CANCEL_GRACE_MS = 10_000;
const MAX_USER_MESSAGE_BYTES = 512 * 1024;
const MAX_LIVE_SESSIONS = 64;
const MAX_TRACKED_SESSION_IDS = 2_048;
const MAX_CATALOG_SESSIONS = 2_000;
const MAX_NATIVE_SESSION_ID_CHARS = 512;

function isTrustedLocalAcpWebSocketUrl(rawUrl: string): boolean {
  const parsed = new URL(validateAcpWebSocketUrl(rawUrl));
  return parsed.protocol === "ws:" && isLoopbackHostname(parsed.hostname);
}

function respondApprovalCancelled(rpc: AcpRequest): void {
  if (rpc.method === "elicitation/create") rpc.respond({ action: "cancel" });
  else rpc.respond({ outcome: { outcome: "cancelled" } });
}

function respondRequestDeclined(rpc: AcpRequest, reason?: string): void {
  if (rpc.method === "session/request_permission") rpc.respond({ outcome: { outcome: "cancelled" } });
  else if (rpc.method === "elicitation/create") rpc.respond({ action: "decline" });
  else rpc.reject(reason ?? `Unsupported ACP client request: ${rpc.method}`);
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(extractContentText).join("");
  const obj = record(content);
  if (typeof obj.text === "string") return obj.text;
  return obj.content !== undefined ? extractContentText(obj.content) : "";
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
  return update.rawOutput !== undefined ? JSON.stringify(update.rawOutput, null, 2) : "";
}

type ParsedConfigOption = {
  id: string;
  name: string;
  category?: string;
  currentValue?: string;
  options: Array<{ value: string; label: string }>;
};

type ParsedMode = { id: string; name: string; description?: string };

function parseConfigOptions(rawList: unknown): ParsedConfigOption[] {
  if (!Array.isArray(rawList)) return [];
  const parsed: ParsedConfigOption[] = [];
  for (const raw of rawList) {
    const opt = record(raw);
    const id = typeof opt.id === "string" ? opt.id.trim() : "";
    if (!id) continue;
    const category = typeof opt.category === "string" ? opt.category : undefined;
    const currentValue = typeof opt.currentValue === "string" ? opt.currentValue : undefined;
    const options = Array.isArray(opt.options)
      ? opt.options.map(record).flatMap((v) =>
          typeof v.value === "string" && v.value.trim()
            ? [{ value: v.value.trim(), label: typeof v.name === "string" && v.name.trim() ? v.name.trim() : v.value.trim() }]
            : [])
      : [];
    parsed.push({
      id,
      name: typeof opt.name === "string" && opt.name.trim() ? opt.name.trim() : id,
      ...(category ? { category } : {}),
      ...(currentValue !== undefined ? { currentValue } : {}),
      options,
    });
  }
  return parsed;
}

function parseAvailableModes(rawModes: unknown): ParsedMode[] {
  if (!Array.isArray(rawModes)) return [];
  return rawModes.map(record).flatMap((m) =>
    typeof m.id === "string" && m.id.trim()
      ? [{
          id: m.id.trim(),
          name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.id.trim(),
          ...(typeof m.description === "string" && m.description.trim() ? { description: m.description.trim() } : {}),
        }]
      : []);
}

type HandshakeAwareConnection = AcpConnection & { readonly handshake?: StandardAcpHandshake | undefined };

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

type ActiveTurn = ExtTurnProjection & {
  readonly origin: "mobile" | "peer";
  userMessage?: ChatMessage;
  userText: string;
  clientMessageId?: string | undefined;
  expectedEchoText: string;
  echoedText: string;
  echoDone: boolean;
  assistant?: ChatMessage;
  persistedMessages: Array<{ messageId: string; entryId: string }>;
  tools: Map<string, ToolSummary>;
  commands: Set<string>;
  stops: Set<string>;
  stopping: boolean;
  stopTimer?: NodeJS.Timeout | undefined;
};

type LiveSession = {
  readonly nativeId: string;
  readonly publicId: string;
  readonly journal: ExtSessionJournal;
  closeGeneration: string;
  cwd: string;
  title: string;
  createdAt: number;
  modifiedAt: number;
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
  availableModes: ParsedMode[];
  configOptions: ParsedConfigOption[];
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
    const isRemote = transport.mode === "acp-ws" && !isTrustedLocalAcpWebSocketUrl(transport.url);
    this.#isRemoteEndpoint = isRemote;
    this.#toolkit = new AcpClientWorkspaceToolkit({ allowFs: !isRemote, allowTerminal: !isRemote });
  }

  get descriptor(): CustomAgentDescriptor { return this.#descriptor; }
  get registration(): CustomAgentRegistration { return this.#options.registration; }
  get pid(): number | undefined { return this.#connection?.pid; }
  get isRemoteEndpoint(): boolean { return this.#isRemoteEndpoint; }
  get isStarting(): boolean { return !this.#revoked && this.#starting !== undefined; }
  get isServiceVisible(): boolean {
    return !this.#revoked && (this.#descriptor.transport === "acp-ws" || this.isReady() || this.isStarting || this.#everStarted || this.#manuallyStopped);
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

  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void { this.#eventSink = sink; }

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#toolStore = store;
    this.#toolHostId = hostId;
    this.#toolCapture ??= new ToolContentCapture(store);
  }

  isReady(): boolean { return !this.#revoked && Boolean(this.#connection?.connected); }

  ownsRuntime(runtimeId: string): boolean {
    const prefix = `${this.kind}:`;
    return runtimeId.startsWith(prefix) && runtimeId.length > prefix.length;
  }

  get #maxLiveSessions(): number { return Math.max(1, this.#options.maxLiveSessions ?? MAX_LIVE_SESSIONS); }

  get #maxUserMessageBytes(): number {
    const entryBudget = Math.max(4_096, this.#options.maxSessionEntryBytes ?? 16 * 1024 * 1024);
    return Math.min(MAX_USER_MESSAGE_BYTES, Math.max(1_024, entryBudget - 1_024));
  }

  #validNativeSessionId(raw: unknown): string | undefined {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    return trimmed.length > 0 && trimmed.length <= MAX_NATIVE_SESSION_ID_CHARS ? trimmed : undefined;
  }

  #rememberBoundedMap(map: Map<string, string>, key: string, value: string, isPinned: (k: string, v: string) => boolean): void {
    map.delete(key);
    map.set(key, value);
    if (map.size <= MAX_TRACKED_SESSION_IDS) return;
    for (const [k, v] of map) {
      if (!isPinned(k, v)) {
        map.delete(k);
        if (map.size <= MAX_TRACKED_SESSION_IDS) return;
      }
    }
    while (map.size > MAX_TRACKED_SESSION_IDS) {
      const oldest = map.keys().next().value;
      if (!oldest) break;
      map.delete(oldest);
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

  publicId(nativeId: string): string {
    const { publicId, shortToken } = formatExtPublicId(this.kind, nativeId);
    if (shortToken) this.#rememberBoundedMap(this.#shortToLongNativeId, shortToken, nativeId, (_k, m) => this.#sessions.has(m));
    return publicId;
  }

  nativeIdFromPublic(id: string): string | undefined {
    const prefix = `${this.kind}:`;
    if (!id.startsWith(prefix)) return undefined;
    const tail = id.slice(prefix.length);
    if (!tail) return undefined;
    return tail.startsWith("h~") ? this.#shortToLongNativeId.get(tail) : tail;
  }

  #rememberKnownCwd(nativeId: string, cwd: string): void {
    this.#rememberBoundedMap(this.#knownSessionCwds, nativeId, cwd, (k) => this.#sessions.has(k));
  }

  #admitLiveSessionSlot(forExplicitActivate: boolean): boolean {
    const limit = this.#maxLiveSessions;
    if (this.#sessions.size < limit) return true;
    const idleVictim = [...this.#sessions.values()]
      .filter((s) => !s.replaying && !s.closing && !s.turn && s.approvals.size === 0 && s.followUps.length === 0)
      .sort((a, b) => {
        if (a.detachedView !== b.detachedView) return a.detachedView ? -1 : 1;
        if (a.activatedByClient !== b.activatedByClient) return a.activatedByClient ? 1 : -1;
        return a.modifiedAt - b.modifiedAt;
      })[0];
    if (idleVictim) {
      this.#retireSession(idleVictim, "活跃会话缓存已满，已回收最早空闲会话");
      return true;
    }
    if (!forExplicitActivate) return false;
    const peerVictim = [...this.#sessions.values()]
      .filter((s) => !s.activatedByClient && !s.replaying && !s.closing)
      .sort((a, b) => a.modifiedAt - b.modifiedAt)[0];
    if (peerVictim) {
      this.#retireSession(peerVictim, "已优先为显式激活会话腾出槽位");
      return true;
    }
    throw new ActivationError("spawn_failed", `${this.#descriptor.title} 并发活跃会话已达上限 (${limit})`);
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
        conn = await StandardAcpStdioClient.launch({ command: transport.command, prefixArgs: [] }, transport.args, this.#descriptor.title, {
          env: { ...process.env, ...(transport.env ?? {}) },
          clientCapabilities: this.#toolkit.clientCapabilities,
          ...(signal ? { signal } : {}),
        });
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
        if (this.#connection === conn) this.#handleNotification(method, params);
      };
      conn.onRequest = (req) => {
        if (this.#connection !== conn) {
          respondRequestDeclined(req, "ACP connection superseded");
          return;
        }
        void this.#handleRequest(req).catch((err) => respondRequestDeclined(req, err instanceof Error ? err.message : String(err)));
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
      if (session) this.#announceSession(session);
      return;
    }
    for (const session of this.#sessions.values()) this.#announceSession(session);
  }

  #announceSession(session: LiveSession): void {
    if (session.detachedView || session.replaying) return;
    this.#emitSession(session, { type: "runtime.metadata", metadata: this.#buildMetadata(session) });
    this.#emitCapabilities(session);
    this.#emitSession(session, { type: "interaction.snapshot", requests: [...session.approvals.values()].map((item) => item.request) });
  }

  directoryEntries(): RuntimeMetadata[] {
    if (!this.isReady()) return [];
    return [...this.#sessions.values()].filter((s) => !s.detachedView && !s.replaying).map((s) => this.#buildMetadata(s));
  }

  async readSessionEntry(runtimeId: string, sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined> {
    if (runtimeId !== sessionId) return undefined;
    const nativeId = this.nativeIdFromPublic(runtimeId);
    return nativeId ? this.#sessions.get(nativeId)?.journal.findEntry(entryId) : undefined;
  }

  async readTranscript(target: { sessionId: string; cwd: string }, limit: number): Promise<NativeTranscript | undefined> {
    const nativeId = this.nativeIdFromPublic(target.sessionId) ?? target.sessionId;
    return this.#sessions.get(nativeId)?.journal.readTranscript(limit);
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    const connection = this.#connection;
    if (archived || !this.isReady() || !connection) return [];
    const rows = new Map<string, AgentSessionSummary>();
    if (this.#handshake?.supportsList) {
      let cursor: string | undefined;
      for (let page = 0; page < 10 && rows.size < MAX_CATALOG_SESSIONS; page++) {
        if (this.#connection !== connection || !connection.connected) return [];
        const res = record(await connection.request("session/list", cursor ? { cursor } : {}, 15_000));
        if (this.#connection !== connection || !connection.connected) return [];
        for (const itemRaw of Array.isArray(res.sessions) ? res.sessions : []) {
          if (rows.size >= MAX_CATALOG_SESSIONS) break;
          const item = record(itemRaw);
          const nativeId = this.#validNativeSessionId(item.sessionId);
          const cwd = typeof item.cwd === "string" && isAbsolute(item.cwd) ? normalizeWorkspaceCwd(item.cwd) : "";
          if (!nativeId || !cwd || this.#closedNativeSessions.has(nativeId)) continue;
          this.#rememberKnownCwd(nativeId, cwd);
          const liveSession = this.#sessions.get(nativeId);
          if (liveSession && !liveSession.cwd) {
            liveSession.cwd = cwd;
            if (liveSession.onlinePublished && !liveSession.detachedView) this.#publishMetadataChange(liveSession);
          }
          const ts = typeof item.updatedAt === "string" ? Date.parse(item.updatedAt) || Date.now() : Date.now();
          const publicId = this.publicId(nativeId);
          rows.set(publicId, {
            sessionId: publicId,
            agentKind: this.kind,
            hostname: localHostname(),
            cwd,
            ...(typeof item.title === "string" && item.title.trim() ? { name: item.title.trim().slice(0, 256) } : {}),
            createdAt: ts,
            modifiedAt: ts,
            messageCount: 0,
          });
        }
        if (typeof res.nextCursor === "string" && res.nextCursor.trim()) cursor = res.nextCursor;
        else break;
      }
    }
    for (const live of this.#sessions.values()) {
      rows.set(live.publicId, {
        sessionId: live.publicId,
        agentKind: this.kind,
        hostname: localHostname(),
        cwd: live.cwd || rows.get(live.publicId)?.cwd || "",
        ...(live.title ? { name: live.title } : {}),
        createdAt: live.createdAt,
        modifiedAt: live.modifiedAt,
        messageCount: live.journal.entries.length,
      });
    }
    return [...rows.values()].sort((a, b) => b.modifiedAt - a.modifiedAt);
  }

  async sessionConfiguration(cwd: string): Promise<SessionConfigurationCatalog> {
    const binding = `${this.kind}:${cwd}`;
    const empty: SessionConfigurationCatalog = { binding, models: [], permissions: [], defaults: {} };
    const connection = this.#connection;
    if (!this.isReady() || !connection || !this.#handshake?.supportsOptions) return empty;
    const res = record(await connection.request("session/options", { cwd }, 10_000).catch(() => ({})));
    if (this.#connection !== connection) return empty;
    const modelOpt = parseConfigOptions(res.configOptions).find((o) => o.id === "model" || o.category === "model");
    const models = (modelOpt?.options ?? []).map((opt) => ({ value: opt.value, label: opt.label, thinking: [] }));
    const modes = record(res.modes);
    const modeChoices = parseAvailableModes(modes.availableModes).map((m) => ({ value: m.id, label: m.name }));
    const defaultMode = typeof modes.currentModeId === "string" ? modes.currentModeId : modeChoices[0]?.value;
    return {
      binding,
      models,
      permissions: modeChoices.length > 0 ? [{ id: "mode", label: "模式", options: modeChoices }] : [],
      defaults: {
        ...(modelOpt?.currentValue ? { model: modelOpt.currentValue } : {}),
        ...(defaultMode ? { permissions: { mode: defaultMode } } : {}),
      },
    };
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
      const modelConfigId = live.configOptions.find((o) => o.id === "model" || o.category === "model")?.id ?? "model";
      try {
        const cfgRes = await activeConn.request("session/set_config_option", {
          sessionId: live.nativeId, configId: modelConfigId, value: requestedModel,
        }, 10_000);
        if (this.#connection === activeConn && cfgRes) this.#applySessionConfigResponse(live, record(cfgRes));
      } catch (err) {
        if (err instanceof AcpResponseError && err.code === -32601) {
          await activeConn.request("session/set_model", { sessionId: live.nativeId, modelId: requestedModel }, 10_000);
          if (this.#connection === activeConn) live.currentModel = { provider: this.slug, id: requestedModel, name: requestedModel };
        } else {
          throw err;
        }
      }
    }
    const requestedMode = context?.configuration?.permissions?.mode;
    if (requestedMode && this.#connection === activeConn) {
      await activeConn.request("session/set_mode", { sessionId: live.nativeId, modeId: requestedMode }, 10_000);
      if (this.#connection === activeConn) live.currentMode = requestedMode;
    }
  }

  async #resolveKnownCwd(nativeId: string, requireSameConn: () => void): Promise<string | undefined> {
    let knownCwd = this.#knownSessionCwds.get(nativeId);
    if (!knownCwd && this.#handshake?.supportsList) {
      await this.catalog().catch(() => []);
      requireSameConn();
      knownCwd = this.#knownSessionCwds.get(nativeId);
    }
    return knownCwd;
  }

  async activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (!this.isReady()) await this.start();
    if (!this.isReady() || !this.#connection) throw new ActivationError("spawn_failed", `${this.#descriptor.title} 未连接或启动失败`);
    const activeConn = this.#connection;
    const requireSameConn = () => {
      if (this.#connection !== activeConn || !activeConn.connected) {
        throw new ActivationError("spawn_failed", `${this.#descriptor.title} 连接已变更或断开`);
      }
    };
    const toActivation = (sessionId: string): BackendActivation => ({
      sessionId,
      spawnMode: "headless",
      ...(activeConn.pid ? { pid: activeConn.pid } : {}),
    });
    context?.requireCurrent?.();

    if (target.type === "new") {
      if (!isAbsolute(target.cwd)) throw new ActivationError("cwd_missing", "工作目录必须是绝对路径");
      const cwd = normalizeWorkspaceCwd(target.cwd);
      const res = record(await activeConn.request("session/new", { cwd, mcpServers: [] }, 30_000));
      requireSameConn();
      const nativeId = this.#validNativeSessionId(res.sessionId);
      if (!nativeId) throw new ActivationError("spawn_failed", `${this.#descriptor.title} 未返回有效 sessionId`);
      if (!this.#sessions.has(nativeId)) this.#admitLiveSessionSlot(true);
      this.#detachedViewSessions.delete(nativeId);
      this.#closedNativeSessions.delete(nativeId);
      this.#rememberKnownCwd(nativeId, cwd);
      const live = this.#ensureSession(nativeId, cwd, { authorizeWorkspace: true });
      live.activatedByClient = true;
      live.detachedView = false;
      this.#applySessionConfigResponse(live, res);
      const rollbackNewSession = (reason: string) => {
        if (this.#connection === activeConn && this.#handshake?.supportsClose) {
          void activeConn.request("session/close", { sessionId: nativeId }, 5_000).catch(() => {});
        }
        if (this.#connection === activeConn) this.#retireSession(live, reason);
      };
      try {
        await this.#applyExplicitInitialConfig(activeConn, live, context);
      } catch (err) {
        rollbackNewSession("初始会话配置应用失败");
        throw new ActivationError(
          "spawn_failed",
          `${this.#descriptor.title} 无法应用请求的模型或运行模式：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      requireSameConn();
      this.#publishSessionOnline(live);
      this.onCatalogChange?.();
      const activation = toActivation(live.publicId);
      try {
        await context?.onCreated?.(activation);
      } catch (error) {
        rollbackNewSession("激活回调已取消");
        throw error;
      }
      return activation;
    }

    const nativeId = this.nativeIdFromPublic(target.sessionId);
    if (!nativeId || nativeId.length > MAX_NATIVE_SESSION_ID_CHARS || this.#closedNativeSessions.has(nativeId)) {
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
      return toActivation(loaded.publicId);
    }

    this.#detachedViewSessions.delete(nativeId);
    const existing = this.#sessions.get(nativeId);
    if (existing) {
      const verifiedCwd = await this.#resolveKnownCwd(nativeId, requireSameConn);
      const wasDetached = existing.detachedView;
      existing.activatedByClient = true;
      existing.detachedView = false;
      if (verifiedCwd) this.#ensureSession(nativeId, verifiedCwd, { authorizeWorkspace: true });
      existing.journal.source.flushPending();
      this.#publishSessionOnline(existing);
      if (wasDetached) this.#announceSession(existing);
      return toActivation(existing.publicId);
    }

    if (!this.#handshake?.loadSession && !this.#handshake?.supportsResume) {
      throw new ActivationError("session_not_found", `${this.#descriptor.title} 未声明 loadSession 历史恢复能力`);
    }

    const loadTask = (async (): Promise<LiveSession> => {
      const knownCwd = await this.#resolveKnownCwd(nativeId, requireSameConn);
      if (!knownCwd) throw new ActivationError("cwd_missing", "无法解析该扩展会话的工作目录，请先刷新会话列表");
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
      if (this.#handshake?.loadSession) {
        if (!this.#sessions.has(nativeId)) this.#admitLiveSessionSlot(true);
        const live = this.#ensureSession(nativeId, knownCwd, { authorizeWorkspace: true });
        live.activatedByClient = true;
        live.detachedView = false;
        live.replaying = true;
        let succeeded = false;
        try {
          const res = record(await activeConn.request("session/load", {
            sessionId: nativeId, cwd: knownCwd, mcpServers: [],
          }, 30_000));
          requireSameConn();
          this.#applySessionConfigResponse(live, res);
          succeeded = true;
        } finally {
          live.replaying = false;
          if (succeeded) {
            this.#finalizeReplayTurn(live);
          } else if (this.#sessions.get(nativeId) === live) {
            this.#sessions.delete(nativeId);
            if (this.#connection === activeConn) await this.#toolkit.releaseSession(nativeId).catch(() => {});
          }
        }
        this.#publishSessionOnline(live);
        return live;
      }
      const res = record(await activeConn.request("session/resume", {
        sessionId: nativeId, cwd: knownCwd, mcpServers: [],
      }, 30_000));
      requireSameConn();
      if (!this.#sessions.has(nativeId)) this.#admitLiveSessionSlot(true);
      const live = this.#ensureSession(nativeId, knownCwd, { authorizeWorkspace: true });
      live.activatedByClient = true;
      live.detachedView = false;
      this.#applySessionConfigResponse(live, res);
      this.#publishSessionOnline(live);
      return live;
    })().finally(() => {
      if (this.#loadingSessions.get(nativeId) === loadTask) this.#loadingSessions.delete(nativeId);
    });
    this.#loadingSessions.set(nativeId, loadTask);
    const live = await loadTask;
    requireSameConn();
    context?.requireCurrent?.();
    return toActivation(live.publicId);
  }

  #requestPeerTurnCancel(session: LiveSession, activeTurn: ActiveTurn): void {
    activeTurn.stopping = true;
    this.#connection?.notify("session/cancel", { sessionId: session.nativeId });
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
  }

  #runConfigRpc(session: LiveSession, commandId: string, method: string, params: JsonObject, onApplied: (res: unknown) => void): void {
    if (!this.#connection) return;
    void this.#connection.request(method, params, 15_000)
      .then((res) => {
        onApplied(res);
        this.#publishMetadataChange(session);
        this.#emitCommandResult(session.publicId, commandId, true, "success");
      })
      .catch((err) => {
        this.#emitCommandResult(session.publicId, commandId, false, "failure", err instanceof Error ? err.message : String(err));
      });
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    const nativeId = this.nativeIdFromPublic(runtimeId);
    const session = nativeId ? this.#sessions.get(nativeId) : undefined;
    if (!session || session.detachedView || session.replaying || !this.isReady() || !this.#connection) return "offline";

    switch (command.type) {
      case "session.sync": {
        this.#emitSession(session, session.journal.selectSync(command));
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
        const item: QueuedFollowUp = {
          commandId,
          text: command.text,
          clientMessageId: command.messageId ?? randomUUID(),
          ...(command.attachments ? { attachments: command.attachments } : {}),
          ...(command.delivery === "steer" ? { isSteer: true } : {}),
        };
        if (session.turn) {
          if (command.delivery === "steer") {
            const activeTurn = session.turn;
            this.#cancelQueuedFollowUps(session);
            session.followUps.push(item);
            this.#emitCommandResult(session.publicId, commandId, true, "pending");
            this.#cancelApprovals(session, "cancelled", activeTurn.id);
            this.#requestPeerTurnCancel(session, activeTurn);
            return "handled";
          }
          if (session.followUps.length >= 32) {
            this.#emitCommandResult(session.publicId, commandId, false, "failure", "runtime_busy");
            return "handled";
          }
          session.followUps.push(item);
          this.#emitCommandResult(session.publicId, commandId, true, "pending");
          return "handled";
        }
        this.#startMobilePromptTurn(session, item, true);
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
        session.turn.stops.add(commandId);
        this.#emitCommandResult(session.publicId, commandId, true, "pending");
        this.#cancelApprovals(session, "cancelled");
        this.#requestPeerTurnCancel(session, session.turn);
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
          this.#emitCommandResult(session.publicId, commandId, false, "failure", "invalid_interaction_response");
          return "handled";
        }
        clearTimeout(pending.timer);
        session.approvals.delete(command.requestId);
        if (command.response.kind === "cancel" || !payload) respondApprovalCancelled(pending.rpc);
        else pending.rpc.respond(payload);
        this.#emitSession(session, { type: "interaction.resolved", requestId: command.requestId, source: "remote" });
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
          this.#emitCommandResult(session.publicId, commandId, false, "failure", "close_generation_mismatch");
          return "handled";
        }
        if (this.#descriptor.viewOnlyClose) {
          this.#emitCommandResult(session.publicId, commandId, true, "success");
          this.#detachSessionView(session, "已退出手机视图");
          return "handled";
        }
        void this.#executeNativeClose(session, commandId);
        return "handled";
      }
      case "permissions.update": {
        if (command.settingId === "mode" && session.availableModes.some((m) => m.id === command.value)) {
          this.#runConfigRpc(session, commandId, "session/set_mode", { sessionId: session.nativeId, modeId: command.value }, () => {
            session.currentMode = command.value;
          });
          return "handled";
        }
        const opt = session.configOptions.find((item) => item.id === command.settingId);
        if (opt && opt.options.some((o) => o.value === command.value)) {
          this.#runConfigRpc(session, commandId, "session/set_config_option", {
            sessionId: session.nativeId, configId: opt.id, value: command.value,
          }, (res) => {
            this.#applySessionConfigResponse(session, record(res));
            this.#emitCapabilities(session);
          });
          return "handled";
        }
        this.#emitCommandResult(session.publicId, commandId, false, "failure", "configuration_unavailable");
        return "handled";
      }
      case "slash.execute": {
        if (command.name === "quit" || command.name === RUNTIME_VIEW_CLOSE_CAPABILITY || command.name === RUNTIME_CLOSE_CAPABILITY) {
          if (this.#descriptor.viewOnlyClose) {
            this.#emitCommandResult(session.publicId, commandId, true, "success");
            this.#detachSessionView(session, "已退出手机视图");
            return "handled";
          }
          void this.#executeNativeClose(session, commandId);
          return "handled";
        }
        const opt = session.configOptions.find((item) => item.id === command.name || (command.name === "model" && item.category === "model"));
        if (opt && command.args.trim()) {
          this.#runConfigRpc(session, commandId, "session/set_config_option", {
            sessionId: session.nativeId, configId: opt.id, value: command.args.trim(),
          }, (res) => {
            this.#applySessionConfigResponse(session, record(res));
            this.#emitCapabilities(session);
          });
          return "handled";
        }
        return "unsupported";
      }
      default:
        return "unsupported";
    }
  }

  #ensureSession(nativeId: string, cwd: string, options: { authorizeWorkspace?: boolean } = {}): LiveSession {
    const existing = this.#sessions.get(nativeId);
    const normalizedCwd = cwd && isAbsolute(cwd) ? normalizeWorkspaceCwd(cwd) : (this.#knownSessionCwds.get(nativeId) ?? "");
    const registerWorkspace = () => {
      if (options.authorizeWorkspace === true && normalizedCwd) {
        this.#rememberKnownCwd(nativeId, normalizedCwd);
        if (!this.isRemoteEndpoint) this.#toolkit.registerSession(nativeId, normalizedCwd);
      }
    };
    if (existing) {
      if (normalizedCwd && (!existing.cwd || options.authorizeWorkspace === true)) existing.cwd = normalizedCwd;
      registerWorkspace();
      return existing;
    }
    const publicId = this.publicId(nativeId);
    registerWorkspace();
    const now = Date.now();
    const session: LiveSession = {
      nativeId,
      publicId,
      journal: new ExtSessionJournal({
        publicId,
        kind: this.kind,
        emitLive: (ev) => this.#emitSession(session, ev),
        emitSource: (ev) => {
          if (session.onlinePublished) this.#emitSession(session, ev);
        },
        coalesceMs: 30,
        clampEntryToBudget: true,
        ...(this.#options.maxSessionEntries !== undefined ? { maxEntries: this.#options.maxSessionEntries } : {}),
        ...(this.#options.maxSessionEntryBytes !== undefined ? { maxBytes: this.#options.maxSessionEntryBytes } : {}),
      }),
      closeGeneration: randomUUID(),
      cwd: normalizedCwd,
      title: "",
      createdAt: now,
      modifiedAt: now,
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

  #startMobilePromptTurn(session: LiveSession, item: QueuedFollowUp, emitInitialPending: boolean): void {
    const conn = this.#connection;
    if (!conn || !this.isReady()) {
      this.#emitCommandResult(session.publicId, item.commandId, false, "failure", "runtime_offline");
      return;
    }
    const promptBlocks: Array<{ type: "text"; text: string }> = [];
    if (item.text) promptBlocks.push({ type: "text", text: item.text });
    if (Array.isArray(item.attachments) && item.attachments.length > 0) {
      promptBlocks.push({ type: "text", text: item.attachments.map((p) => `[Attached file: ${p}]`).join("\n") });
    }
    if (promptBlocks.length === 0) promptBlocks.push({ type: "text", text: item.text });
    const turn = this.#beginTurn(session, {
      origin: "mobile",
      userText: item.text,
      clientMessageId: item.clientMessageId,
      commandId: item.commandId,
      expectedEchoText: promptBlocks.map((b) => b.text).join(""),
    });
    if (emitInitialPending) this.#emitCommandResult(session.publicId, item.commandId, true, "pending");
    void conn.request("session/prompt", {
      sessionId: session.nativeId, prompt: promptBlocks, _meta: { clientMessageId: item.clientMessageId },
    }, 0)
      .then((res) => {
        if (session.turn !== turn) return;
        const stopReason = typeof record(res).stopReason === "string" ? String(record(res).stopReason) : "end_turn";
        this.#completeTurn(session, turn, stopReason === "cancelled" || turn.stopping ? "cancelled" : "completed");
      })
      .catch((err) => {
        if (session.turn !== turn) return;
        if (!turn.stopping && !turn.assistant) {
          turn.echoDone = true;
          session.journal.appendAssistantDelta(turn, "text", `请求失败：${err instanceof Error ? err.message : String(err)}`, true);
        }
        this.#completeTurn(session, turn, turn.stopping ? "cancelled" : "failed");
      });
  }

  #cancelQueuedFollowUps(session: LiveSession): void {
    for (const item of session.followUps.splice(0, session.followUps.length)) {
      this.#emitCommandResult(session.publicId, item.commandId, false, "cancelled");
    }
  }

  #cancelApprovals(session: LiveSession, reason: "cancelled" | "owner_closed" | "disconnected", onlyTurnId?: string): void {
    let changed = false;
    for (const [reqId, pending] of session.approvals) {
      if (onlyTurnId !== undefined && pending.turnId !== onlyTurnId) continue;
      clearTimeout(pending.timer);
      session.approvals.delete(reqId);
      respondApprovalCancelled(pending.rpc);
      this.#emitSession(session, { type: "interaction.cancelled", requestId: reqId, reason });
      changed = true;
    }
    if (changed) this.#publishMetadataChange(session);
  }

  #consumeMobileEcho(turn: ActiveTurn, chunkText: string): boolean {
    if (turn.echoDone || Boolean(turn.assistant) || turn.tools.size > 0) return false;
    if (!chunkText) return true;
    const candidate = turn.echoedText + chunkText;
    const trimmedCandidate = candidate.replace(/\n+/gu, "");
    const trimmedExpected = turn.expectedEchoText.replace(/\n+/gu, "");
    if (!turn.expectedEchoText.startsWith(candidate) && !trimmedExpected.startsWith(trimmedCandidate)) return false;
    turn.echoedText = candidate;
    if (candidate.length >= turn.expectedEchoText.length || trimmedCandidate.length >= trimmedExpected.length) {
      turn.echoDone = true;
    }
    return true;
  }

  #handleNotification(method: string, params: JsonObject): void {
    if (method === "$/cancel_request" || method === "session/permission_resolved" || method === "session/interaction_resolved") {
      const targetSessionId = typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : undefined;
      const targetReqId = params.requestId ?? params.id;
      const targetToolCallId = targetSessionId !== undefined && typeof params.toolCallId === "string" ? params.toolCallId : undefined;
      const candidates = targetSessionId !== undefined
        ? (this.#sessions.has(targetSessionId) ? [this.#sessions.get(targetSessionId)!] : [])
        : [...this.#sessions.values()];
      for (const session of candidates) {
        for (const [orbisReqId, pending] of session.approvals) {
          const matchesId = targetReqId !== undefined
            && (pending.rpcId === targetReqId || pending.nativeRequestId === targetReqId || orbisReqId === targetReqId);
          const matchesTool = targetToolCallId !== undefined && pending.toolCallId === targetToolCallId;
          if (!matchesId && !matchesTool) continue;
          clearTimeout(pending.timer);
          session.approvals.delete(orbisReqId);
          respondApprovalCancelled(pending.rpc);
          this.#emitSession(
            session,
            method === "$/cancel_request"
              ? { type: "interaction.cancelled", requestId: orbisReqId, reason: "cancelled" }
              : { type: "interaction.resolved", requestId: orbisReqId, source: "local" },
          );
          this.#publishMetadataChange(session);
        }
      }
      return;
    }

    if (method !== "session/update") return;
    const nativeId = this.#validNativeSessionId(params.sessionId);
    if (!nativeId) return;
    if (!this.#sessions.has(nativeId) && (this.#detachedViewSessions.has(nativeId) || this.#closedNativeSessions.has(nativeId))) return;
    const update = record(params.update);
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (!kind) return;

    const isNewSession = !this.#sessions.has(nativeId);
    if (isNewSession && !this.#admitLiveSessionSlot(false)) return;
    const cwdHint = typeof params.cwd === "string" && isAbsolute(params.cwd)
      ? normalizeWorkspaceCwd(params.cwd) : (this.#knownSessionCwds.get(nativeId) ?? "");
    const session = this.#ensureSession(nativeId, cwdHint, { authorizeWorkspace: false });
    if (cwdHint && !session.cwd) session.cwd = cwdHint;
    if (!session.onlinePublished && !session.replaying && !session.detachedView) {
      this.#publishSessionOnline(session);
      if (isNewSession) this.onCatalogChange?.();
    }
    session.modifiedAt = Date.now();
    this.#ingestSessionUpdate(session, kind, update);
  }

  #ingestSessionUpdate(session: LiveSession, kind: string, update: JsonObject): void {
    const live = !session.replaying;
    switch (kind) {
      case "user_message_chunk": {
        const chunkText = extractContentText(update.content);
        const clientId = typeof record(update._meta).clientMessageId === "string" ? String(record(update._meta).clientMessageId) : undefined;
        if (live) {
          if (clientId !== undefined) {
            if (session.turn?.origin === "mobile" && session.turn.clientMessageId === clientId) {
              session.turn.echoDone = true;
              return;
            }
            if (session.followUps.some((f) => f.clientMessageId === clientId)) return;
          } else if (session.turn?.origin === "mobile" && this.#consumeMobileEcho(session.turn, chunkText)) {
            return;
          }
        } else if (!chunkText) {
          return;
        }

        const canAppend = session.turn !== undefined
          && session.turn.origin === "peer"
          && !session.turn.assistant
          && session.turn.tools.size === 0
          && (!clientId || !session.turn.clientMessageId || session.turn.clientMessageId === clientId);

        if (!canAppend) {
          if (!live) {
            this.#finalizeReplayTurn(session);
            session.turn = this.#newPeerTurn(clientId);
          } else {
            if (session.turn) {
              const prior = session.turn;
              this.#completeTurn(session, prior, prior.origin === "mobile" && !prior.assistant && prior.tools.size === 0 ? "cancelled" : "completed", { drainFollowUps: false });
            }
            this.#beginTurn(session, {
              origin: "peer",
              userText: clampUtf8Text(chunkText, this.#maxUserMessageBytes),
              ...(clientId ? { clientMessageId: clientId } : {}),
            });
            return;
          }
        }

        const turn = session.turn!;
        if (chunkText) {
          const maxBytes = this.#maxUserMessageBytes;
          const usedBytes = encoder.encode(turn.userText).byteLength;
          if (usedBytes < maxBytes) {
            const piece = clampUtf8Text(chunkText, maxBytes - usedBytes);
            if (piece) {
              turn.userText += piece;
              turn.userMessage = session.journal.upsertUserMessage(turn, turn.userMessage, turn.userText, turn.clientMessageId, live);
            }
          }
        }
        return;
      }
      case "agent_thought_chunk":
      case "agent_message_chunk": {
        const delta = extractContentText(update.content);
        if (!delta) return;
        const turn = session.turn ?? (live ? this.#beginTurn(session, { origin: "peer", userText: "" }) : (session.turn = this.#newPeerTurn()));
        turn.echoDone = true;
        session.journal.appendAssistantDelta(turn, kind === "agent_thought_chunk" ? "thinking" : "text", delta, live);
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        const turn = session.turn ?? (live ? this.#beginTurn(session, { origin: "peer", userText: "" }) : (session.turn = this.#newPeerTurn()));
        this.#upsertToolCall(session, turn, update, live);
        return;
      }
      case "session_info_update": {
        if (typeof update.title === "string") {
          session.title = update.title.slice(0, 256);
          if (live) {
            this.#publishMetadataChange(session);
            this.onCatalogChange?.();
          }
        }
        return;
      }
      case "current_mode_update": {
        if (typeof update.currentModeId === "string") {
          session.currentMode = update.currentModeId;
          if (live) this.#publishMetadataChange(session);
        }
        return;
      }
      case "config_option_update": {
        this.#applySessionConfigResponse(session, update);
        if (live) {
          this.#publishMetadataChange(session);
          this.#emitCapabilities(session);
        }
        return;
      }
      case "usage_update": {
        const used = typeof update.used === "number" ? Math.max(0, Math.floor(update.used)) : undefined;
        const size = typeof update.size === "number" && update.size > 0 ? Math.floor(update.size) : undefined;
        if (used !== undefined && size !== undefined) {
          session.contextUsage = { tokens: used, contextWindow: size, percent: Math.min(100, Math.round((used / size) * 100)) };
          if (live) this.#publishMetadataChange(session);
        }
        return;
      }
      case "turn_complete":
      case "session_turn_end": {
        if (!live) {
          this.#finalizeReplayTurn(session);
          return;
        }
        const activeTurn = session.turn;
        if (!activeTurn || activeTurn.origin !== "peer") return;
        const stopReason = typeof update.stopReason === "string" ? update.stopReason : "end_turn";
        this.#completeTurn(session, activeTurn, stopReason === "cancelled" || activeTurn.stopping ? "cancelled" : "completed");
        return;
      }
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
      respondRequestDeclined(req);
      return;
    }

    if (req.method === "elicitation/create") {
      const form = agyElicitation(req.params);
      if (!form || session.approvals.size >= 16) {
        req.respond({ action: "decline" });
        return;
      }
      const title = typeof req.params.message === "string" && req.params.message.trim()
        ? req.params.message.trim().slice(0, 512) : this.#descriptor.title;
      this.#registerApproval(session, req, { kind: "questionnaire", title, questions: form.questions }, (resp) => {
        const content = form.decode(resp);
        return content ? { action: "accept", content } : undefined;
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
    const fallbackLabels: Record<string, string> = {
      allow_always: "始终允许", allow_once: "允许一次", reject_always: "始终拒绝", reject_once: "拒绝",
    };
    for (const item of options) {
      const opt = record(item);
      const optionId = typeof opt.optionId === "string" ? opt.optionId.trim() : "";
      const fallback = typeof opt.kind === "string" ? fallbackLabels[opt.kind] : undefined;
      if (!optionId || !fallback) continue;
      const value = randomUUID();
      choices.set(value, optionId);
      visible.push({ value, label: typeof opt.name === "string" && opt.name.trim() ? opt.name.trim().slice(0, 120) : fallback });
    }
    if (visible.length === 0) {
      req.respond({ outcome: { outcome: "cancelled" } });
      return;
    }
    const tool = record(req.params.toolCall);
    const toolCallId = typeof tool.toolCallId === "string" ? tool.toolCallId : undefined;
    const rawTitle = (typeof tool.title === "string" && tool.title.trim())
      || (typeof tool.name === "string" && tool.name.trim())
      || this.#descriptor.title;
    this.#registerApproval(
      session,
      req,
      { kind: "select", title: rawTitle.slice(0, 512), toolName: rawTitle.slice(0, 256), options: visible },
      (resp) => {
        const selected = resp.kind === "select" ? choices.get(resp.value) : undefined;
        return selected ? { outcome: { outcome: "selected", optionId: selected } } : undefined;
      },
      toolCallId,
    );
  }

  #scheduleApprovalTimeout(session: LiveSession, requestId: string, ttlMs: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      const active = session.approvals.get(requestId);
      if (!active) return;
      session.approvals.delete(requestId);
      respondApprovalCancelled(active.rpc);
      this.#emitSession(session, { type: "interaction.cancelled", requestId, reason: "timeout" });
      this.#publishMetadataChange(session);
    }, ttlMs);
    timer.unref?.();
    return timer;
  }

  #registerApproval(
    session: LiveSession,
    rpc: AcpRequest,
    body:
      | { kind: "questionnaire"; title: string; questions: QuestionnaireQuestion[] }
      | { kind: "select"; title: string; toolName: string; options: Array<{ value: string; label: string }> },
    decode: (response: InteractionResponse) => JsonObject | undefined,
    toolCallId?: string,
  ): void {
    const requestId = randomUUID();
    const nativeReqId = typeof rpc.params.requestId === "string" || typeof rpc.params.requestId === "number"
      ? rpc.params.requestId : undefined;
    const request: InteractionRequest = {
      runtimeId: session.publicId,
      requestId,
      extensionId: `orbis.${this.kind}.acp`,
      expiresAt: Date.now() + INTERACTION_TTL_MS,
      ...body,
    };
    const turnId = session.turn?.id;
    session.approvals.set(requestId, {
      requestId,
      ...(turnId ? { turnId } : {}),
      ...(rpc.id !== undefined ? { rpcId: rpc.id } : {}),
      ...(nativeReqId !== undefined ? { nativeRequestId: nativeReqId } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      request,
      rpc,
      decode,
      timer: this.#scheduleApprovalTimeout(session, requestId, INTERACTION_TTL_MS),
    });
    this.#emitSession(session, { type: "interaction.requested", request });
    this.#publishMetadataChange(session);
  }

  #newPeerTurn(clientMessageId?: string): ActiveTurn {
    return {
      id: randomUUID(),
      startedAt: Date.now(),
      origin: "peer",
      userText: "",
      ...(clientMessageId ? { clientMessageId } : {}),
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

  #beginTurn(
    session: LiveSession,
    opts: { origin: "mobile" | "peer"; userText: string; clientMessageId?: string; commandId?: string; expectedEchoText?: string },
  ): ActiveTurn {
    const now = Date.now();
    const turnId = randomUUID();
    const boundedUserText = clampUtf8Text(opts.userText, this.#maxUserMessageBytes);
    const expectedEchoText = opts.origin === "mobile" ? (opts.expectedEchoText ?? boundedUserText) : "";
    const turn: ActiveTurn = {
      id: turnId,
      startedAt: now,
      origin: opts.origin,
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
    if (boundedUserText) {
      turn.userMessage = session.journal.upsertUserMessage(turn, undefined, boundedUserText, opts.clientMessageId, true);
    }
    session.journal.emitTurnStarted(turnId, now);
    this.#publishMetadataChange(session);
    return turn;
  }

  #upsertToolCall(session: LiveSession, turn: ActiveTurn, update: JsonObject, live: boolean): void {
    turn.echoDone = true;
    const rawId = typeof update.toolCallId === "string" && update.toolCallId.trim()
      ? update.toolCallId.trim().slice(0, 512) : randomUUID();
    const toolName = (typeof update.title === "string" && update.title.trim())
      || (typeof update.name === "string" && update.name.trim())
      || turn.tools.get(rawId)?.toolName
      || "acp_tool";
    const statusRaw = typeof update.status === "string" ? update.status : "in_progress";
    const isFinished = statusRaw === "completed" || statusRaw === "failed" || statusRaw === "cancelled";
    const argsJson = update.rawInput === undefined
      ? undefined
      : typeof update.rawInput === "string" ? update.rawInput : JSON.stringify(update.rawInput, null, 2);
    const outputText = extractToolOutputText(update);
    session.journal.upsertToolCall(turn, {
      hostId: this.#toolHostId,
      rawToolCallId: rawId,
      toolName,
      phase: isFinished ? "finished" : "running",
      isError: statusRaw === "failed",
      skipIfFinished: true,
      live,
      ...(argsJson ? { argsJson } : {}),
      ...(outputText ? { outputText } : {}),
      ...(this.#toolCapture ? { toolCapture: this.#toolCapture } : {}),
    });
  }

  #finalizeReplayTurn(session: LiveSession): void {
    if (session.turn) session.journal.finishTurn(session.turn, "completed", false);
    session.turn = undefined;
  }

  #completeTurn(
    session: LiveSession,
    turn: ActiveTurn,
    outcome: "completed" | "failed" | "cancelled",
    options: { drainFollowUps?: boolean } = {},
  ): void {
    if (turn.stopTimer) {
      clearTimeout(turn.stopTimer);
      turn.stopTimer = undefined;
    }
    turn.echoDone = true;
    session.turn = undefined;
    if (outcome === "cancelled" || outcome === "failed") this.#cancelApprovals(session, "cancelled", turn.id);
    session.journal.finishTurn(turn, outcome, true);

    const cmdStatus: RuntimeCommandStatus = outcome === "cancelled" ? "cancelled" : outcome === "completed" ? "success" : "failure";
    for (const cmdId of turn.commands) this.#emitCommandResult(session.publicId, cmdId, outcome === "completed", cmdStatus);
    for (const stopId of turn.stops) this.#emitCommandResult(session.publicId, stopId, true, "success");
    if (outcome === "cancelled" || outcome === "failed") {
      const retainedSteer = session.followUps.filter((item) => item.isSteer === true);
      const cancelledQueued = session.followUps.filter((item) => item.isSteer !== true);
      session.followUps.splice(0, session.followUps.length, ...retainedSteer);
      for (const item of cancelledQueued) this.#emitCommandResult(session.publicId, item.commandId, false, "cancelled");
    }
    this.#publishMetadataChange(session);

    if (options.drainFollowUps !== false && !session.turn && !session.closing && this.isReady() && this.#connection && this.#sessions.get(session.nativeId) === session) {
      const next = session.followUps.shift();
      if (next) this.#startMobilePromptTurn(session, next, false);
    }
  }

  #applySessionConfigResponse(session: LiveSession, res: JsonObject): void {
    const parsed = parseConfigOptions(res.configOptions);
    if (parsed.length > 0) {
      session.configOptions = parsed;
      const modelOpt = parsed.find((o) => o.id === "model" || o.category === "model");
      if (modelOpt?.currentValue) {
        const label = modelOpt.options.find((c) => c.value === modelOpt.currentValue)?.label ?? modelOpt.currentValue;
        session.currentModel = { provider: this.slug, id: modelOpt.currentValue, name: label };
      }
    }
    const modes = record(res.modes);
    const modeList = parseAvailableModes(modes.availableModes);
    if (modeList.length > 0) session.availableModes = modeList;
    if (typeof modes.currentModeId === "string") session.currentMode = modes.currentModeId;
  }

  #buildPermissionManagement(session: LiveSession): PermissionManagement | undefined {
    const settings: PermissionManagement["settings"] = [];
    if (session.availableModes.length > 0) {
      settings.push({
        id: "mode",
        label: "运行模式",
        ...(session.currentMode ? { currentValue: session.currentMode } : {}),
        options: session.availableModes.map((m) => ({
          value: m.id, label: m.name, ...(m.description ? { description: m.description } : {}),
        })),
      });
    }
    for (const opt of session.configOptions) {
      if (opt.id === "model" || opt.category === "model" || opt.options.length === 0) continue;
      settings.push({
        id: opt.id, label: opt.name, ...(opt.currentValue ? { currentValue: opt.currentValue } : {}), options: opt.options,
      });
    }
    if (settings.length === 0) return undefined;
    const modeLabel = session.availableModes.find((m) => m.id === session.currentMode)?.name ?? session.currentMode;
    return {
      summary: modeLabel ?? this.#descriptor.shortTitle,
      details: `${this.#descriptor.title} 会话选项`,
      tone: "restricted",
      settings,
    };
  }

  #buildMetadata(session: LiveSession): RuntimeMetadata {
    const status: RuntimeMetadata["status"] = session.approvals.size > 0
      ? "waiting_local_interaction"
      : session.turn !== undefined ? "running" : "idle";
    const permissionManagement = this.#buildPermissionManagement(session);
    return {
      runtimeId: session.publicId,
      sessionId: session.publicId,
      name: this.#descriptor.title,
      ...(session.title ? { sessionName: session.title } : {}),
      cwd: session.cwd,
      hostname: localHostname(),
      status,
      sessionLeafId: session.journal.leafId,
      ...(session.currentModel ? { model: session.currentModel } : {}),
      ...(session.currentMode ? { thinkingLevel: session.currentMode.slice(0, 64) } : {}),
      ...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
      ...(permissionManagement ? { permissionManagement } : {}),
      steerSupported: true,
    };
  }

  #emitCapabilities(session: LiveSession): void {
    const closeCmd: RuntimeSlashCommand[] = this.#descriptor.viewOnlyClose
      ? [{ name: RUNTIME_VIEW_CLOSE_CAPABILITY, description: "退出手机视图", source: "builtin", closeGeneration: session.closeGeneration }]
      : this.#handshake?.supportsClose
        ? [{ name: RUNTIME_CLOSE_CAPABILITY, description: "关闭会话", source: "builtin", closeGeneration: session.closeGeneration }]
        : [];
    const commands: RuntimeSlashCommand[] = [
      ...closeCmd,
      ...session.configOptions.map((opt): RuntimeSlashCommand => ({
        name: opt.id,
        description: opt.name,
        source: "builtin",
        ...(opt.options.length > 0 ? { argumentHint: opt.options.map((o) => o.value).join(" | ") } : {}),
      })),
    ];
    this.#emitSession(session, { type: "runtime.capabilities", capabilities: { commands } });
  }

  #publishSessionOnline(session: LiveSession): void {
    if (session.detachedView || session.replaying) return;
    const wasPublished = session.onlinePublished;
    session.onlinePublished = true;
    this.onMetadataChange?.(this.#buildMetadata(session));
    if (!wasPublished) session.journal.announceOnline();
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
      this.#emit(session.publicId, { type: "interaction.cancelled", requestId: oldReqId, reason: "owner_closed" });
      const newReqId = randomUUID();
      const remainingMs = Math.max(1_000, pending.request.expiresAt - now);
      session.approvals.set(newReqId, {
        ...pending,
        requestId: newReqId,
        request: { ...pending.request, requestId: newReqId },
        timer: this.#scheduleApprovalTimeout(session, newReqId, remainingMs),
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
    const session = nativeId ? this.#sessions.get(nativeId) : undefined;
    return session ? this.#executeNativeClose(session) : false;
  }

  async #executeNativeClose(session: LiveSession, commandId?: string): Promise<boolean> {
    if (!this.#handshake?.supportsClose || !this.#connection) {
      if (commandId) this.#emitCommandResult(session.publicId, commandId, false, "failure", "unsupported_command");
      return false;
    }
    if (session.closing) {
      if (commandId) this.#emitCommandResult(session.publicId, commandId, false, "failure", "close_in_progress");
      return false;
    }
    session.closing = true;
    try {
      await this.#connection.request("session/close", { sessionId: session.nativeId }, 10_000);
    } catch (err) {
      session.closing = false;
      if (commandId) {
        const status = err instanceof AcpUnconfirmedError ? "unconfirmed" : "failure";
        this.#emitCommandResult(session.publicId, commandId, false, status, err instanceof Error ? err.message : String(err));
      }
      return false;
    }
    this.#rememberBoundedSet(this.#closedNativeSessions, session.nativeId);
    if (commandId) this.#emitCommandResult(session.publicId, commandId, true, "success");
    this.#retireSession(session, "会话已关闭");
    this.onCatalogChange?.();
    return true;
  }

  #teardownSession(
    session: LiveSession,
    reason: string,
    turnOutcome: "cancelled" | "failed",
    approvalReason: "owner_closed" | "disconnected",
  ): void {
    const wasDetached = session.detachedView;
    this.#cancelQueuedFollowUps(session);
    if (session.replaying) this.#finalizeReplayTurn(session);
    else if (session.turn) this.#completeTurn(session, session.turn, turnOutcome, { drainFollowUps: false });
    this.#cancelApprovals(session, approvalReason);
    void this.#toolkit.releaseSession(session.nativeId).catch(() => {});
    if (!wasDetached && !session.replaying) this.onOffline?.(this.#buildMetadata(session), reason);
  }

  #retireSession(session: LiveSession, reason: string): void {
    this.#sessions.delete(session.nativeId);
    this.#teardownSession(session, reason, "cancelled", "owner_closed");
  }

  #handleDisconnect(reason: string): void {
    this.#loadingSessions.clear();
    this.#detachedViewSessions.clear();
    this.#closedNativeSessions.clear();
    const activeSessions = [...this.#sessions.values()];
    this.#sessions.clear();
    for (const session of activeSessions) {
      this.#teardownSession(session, reason, "failed", "disconnected");
    }
    this.onReadyChange?.();
  }

  #emitSession(session: LiveSession, event: RuntimeEvent): void {
    if (!session.detachedView && !session.replaying) this.#emit(session.publicId, event);
  }

  #emit(runtimeId: string, event: RuntimeEvent): void { this.#eventSink?.(event, runtimeId); }

  #emitCommandResult(runtimeId: string, commandId: string, ok: boolean, status: RuntimeCommandStatus, error?: string): void {
    this.#emit(runtimeId, { type: "command.result", commandId, ok, status, ...(error ? { error } : {}) });
  }
}
