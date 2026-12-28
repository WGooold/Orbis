/** AgentBackend adapter for an already-running DeepSeek Harness Web session. */
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { ToolActivityProducer, ToolContentReadError, type NativeToolPart, type ToolContentReader, type ToolContentStore } from "@orbis/runtime-bridge";
import { isAbsolute } from "node:path";
import {
  NotificationSource, inputMutationError, configurationMutationError,
  RecoverableSessionSource,
  SessionSyncPreparer,
  type AgentTaskInventory, type AgentDeliveryItem, type AgentSessionSummary, type ChatMessage, type InteractionRequest, type RemoteSessionEntry,
  type RuntimeCapabilities, type RuntimeCommand, type RuntimeEvent, type RuntimeMetadata,
  type ToolContentLocator,
  type SessionConfigurationCatalog, type SessionConfigurationValues, type SessionSourceEpoch,
  type TurnConfiguration,
} from "@orbis/protocol";
import type { AgentActivateTarget, AgentActivateContext, AgentBackend, BackendActivation, CommandDispatch } from "./agent-backend.js";
import { DshWebClient, DshWebRemoteError, DshWebUnconfirmedError, type DshWebConnection, type DshWebEvent, type DshWebTransportDiagnostic } from "./dsh-web-client.js";
import {
  dshErrorText,
  dshWebEntries,
  dshWebEntryId,
  dshWebEntryText,
  dshWebIsUserMessage,
  dshWebMessage,
  dshWebTreeOptions,
  isDshSurfaceReplacement,
  type DshStreamDecoder,
  type DshWebLogEvent,
} from "./dsh-web-history.js";
import { dshMediaContent } from "./dsh-history.js";
import { localHostname } from "./sessions.js";
import {
  DSH_AGENT_PRESET_SETTING,
  dshAgentPresetDisplay,
  dshAgentPresetOptions,
  dshDefaultAgentPreset,
  dshPermissionOptions,
  dshPermissions,
  parseDshAgentPresets,
  type DshAgentPresetView,
} from "./dsh-permissions.js";
import { dshUserQuestionInteraction, dshUserQuestionAnswer } from "./dsh-user-questions.js";
import { dshPermissionManagement } from "./permission-management.js";
import { ActivationError } from "./spawner.js";
import { applyDshWebProvider, dshWebModelCatalog, prepareDshWebModelCatalog } from "./dsh-web-provider.js";
import { DshWebDiscovery, type DshLiveSession } from "./dsh-web-discovery.js";
import { hasActiveAgentTasks } from "./agent-tasks.js";

type Obj = Record<string, unknown>;
/**
 * 流式 patch 的合并窗口（ADR-0035 §15）：DSH Web 每个增量都会改 live 状态，逐条发布在真机上
 * 实测 96 帧/秒，手机端每条都要落盘 + 全量重投影。100ms 与 Pi 扩展取同一值。
 */
export const STREAM_COALESCE_MS = 100;
/** 原生历史每页的消息数上限（与 `session/events` 自身的 2000 上限一致）。 */
const HISTORY_PAGE_MESSAGES = 2_000;
type WorkspaceView = { workspaceId: string; path: string; title?: string; sessionIds?: string[] };
const object = (value: unknown): Obj => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
const arrayObjects = (value: unknown): Obj[] => Array.isArray(value) ? value.map(object) : [];
/**
 * One DSH entry (ADR-0076 DSH-DESKTOP-03): Web and Desktop use the same Remote API
 * but own separate agent kinds, runtime namespaces and connections. Desktop keeps
 * its native model, permission and provider settings (DSH-DESKTOP-05).
 */
export type DshFlavor = {
  kind: "dsh" | "dshDesktop";
  /** Public session / runtime id prefix; never shared between entries. */
  prefix: string;
  /** Product name in user-visible status and errors. */
  product: string;
  runtimeName: string;
  /** Orbis may initialize and write provider configuration (Web only). */
  managesProvider: boolean;
};
export const DSH_WEB_FLAVOR: DshFlavor = { kind: "dsh", prefix: "dsh:", product: "DeepSeek Web", runtimeName: "DeepSeek Harness Web", managesProvider: true };
export const DSH_DESKTOP_FLAVOR: DshFlavor = { kind: "dshDesktop", prefix: "dsh-desktop:", product: "DeepSeek Desktop", runtimeName: "DeepSeek Harness Desktop", managesProvider: false };
const textOf = (value: unknown): string => value instanceof Error ? value.message : String(value);
const wire = (value: unknown): string => JSON.stringify(value);
const remoteErrorCode = (error: unknown): string | undefined =>
  error instanceof DshWebRemoteError ? error.code
    : typeof (error as { code?: unknown })?.code === "string" ? String((error as { code?: unknown }).code) : undefined;
const isAgentPresetsUnavailable = (error: unknown): boolean =>
  remoteErrorCode(error) === "gateway/invocation-unavailable" || /HTTP 404\b|invocation-unavailable/i.test(textOf(error));
const isAgentLookupNotFound = (error: unknown): boolean =>
  remoteErrorCode(error) === "gateway/lookup-not-found" || /lookup-not-found/i.test(textOf(error));
const isSessionEventsUnavailable = (error: unknown): boolean => {
  const code = remoteErrorCode(error);
  return (
    code === "gateway/invocation-unavailable" ||
    code === "gateway/method-unavailable" ||
    code === "gateway/service-unavailable" ||
    /HTTP 404\b|invocation-unavailable|method-unavailable/i.test(textOf(error))
  );
};
const effectiveSessionCwd = (item: Obj): string | undefined => {
  const projected = object(object(item.projections).values).workingDirectory;
  if (typeof projected === "string" && projected.length > 0) return projected;
  return typeof item.cwd === "string" && item.cwd.length > 0 ? item.cwd : undefined;
};
const webEntrySeq = (entryId: string): number => {
  const suffix = /:web:(\d+)$/.exec(entryId)?.[1];
  const seq = suffix === undefined ? Number.MAX_SAFE_INTEGER : Number(suffix);
  return Number.isSafeInteger(seq) ? seq : Number.MAX_SAFE_INTEGER;
};
const webEntrySeqOrUndefined = (entryId: string | null | undefined): number | undefined => {
  if (typeof entryId !== "string") return undefined;
  const suffix = /:web:(\d+)$/.exec(entryId)?.[1];
  if (suffix === undefined) return undefined;
  const seq = Number(suffix);
  return Number.isSafeInteger(seq) ? seq : undefined;
};

function dshInteractionRejection(kind: InteractionRequest["kind"], reason: "cancelled" | "timeout" | "disconnected" | "owner_closed") {
  if (kind === "questionnaire") {
    if (reason === "timeout") return { name: "UserQuestionError", message: "ask_user_question timed out before the user answered", code: "ASK_TIMED_OUT" };
    if (reason === "cancelled") return { name: "UserQuestionError", message: "the user cancelled ask_user_question", code: "ASK_CANCELLED" };
  }
  return { name: "AbortError", message: reason };
}

type Approval = { id: string; session: WebSession; interaction: InteractionRequest; timer?: NodeJS.Timeout; releaseWait?: () => void; responding?: boolean };
/** 会话实际选中的模型与思考档位；`models/catalog.default`（兼容旧版 `session/modelCatalog`）只是部署默认值，不是会话事实。 */
type ModelSelection = { provider: string; model: string; reasoningEffort?: string };
type WebSession = {
  source: RecoverableSessionSource;
  sourceCheckedAt: number;
  sourceCheck?: { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout; generation: number };
  notifications: NotificationSource; skillsGeneration: number; modelGeneration: number; followGeneration: number;
  id: string; cwd: string; createdAt: number; title?: string; entries: RemoteSessionEntry[]; skills: { name: string; description: string }[];
  /** 分页预处理缓存：翻页只换页，不重算索引与显示投影（ADR-0035 §10）。 */
  preparer: SessionSyncPreparer;
  running: boolean; closing: boolean; options: Obj[]; modelCatalog?: Obj; selection?: ModelSelection; selectionSeq: number; usage?: RuntimeMetadata["contextUsage"];
  /** 上一次发布出去的命令词表；同一份内容不重复下发（历史树挂在它上面）。 */
  capabilitiesSignature?: string;
  /**
   * 上一次发布出去的元数据。`runtime.status` + `runtime.metadata` 走 `ctl` 面，而 DSH 每个原生
   * 事件都会调 `#publishMetadata`：实测约 40 帧/秒的控制帧把手机的 ctl 预算顶爆（ADR-0040 §5）。
   * 内容没变就不发；`announce()`（新设备接入）强制重发。
   */
  metadataSignature?: string;
  tasks?: AgentTaskInventory;
  tasksSignature?: string;
  /**
   * 当前原生 head 到根的父链已完整缓存。重连尾页合并和历史分页按实际覆盖更新；连续实时
   * append 保持完整性，catchup 只补当前缺口。
   */
  historyComplete?: boolean;
  lastSeq: number; turnId?: string; turnStartedAt?: number; fileChangeAnchor?: string;
  currentTurnConfiguration?: TurnConfiguration;
  permissionProfile?: string; permissionSandbox?: string; permissionApproval?: string;
  permissionSeq: number; permissionSandboxSeq: number; permissionApprovalSeq: number; permissionGeneration: number;
  permissionBusy: boolean; permissionOptions: ReturnType<typeof dshPermissionOptions>;
  agentPreset?: string | null; agentPresetComposed?: string | null; agentPresetSelectable?: boolean;
  agentPresetSeq: number; agentPresetSelectableSeq: number; agentPresetGeneration: number;
  configurationUnconfirmed?: { model?: string; thinking?: string; permission?: string; agentPreset?: string };
  queue: Map<string, { itemId: string; text: string; delivery: "steer" | "followUp" }>;
  deliverySeq: number; deliveryGeneration: number;
  activity: Extract<RuntimeEvent, { type: "execution.activity" }>;
  activitySeq: number; compactionId?: string;
  messages: Map<string, { fingerprint: string; status: "pending" | "success" | "failure" | "cancelled" | "unconfirmed"; entryId?: string }>;
  persistedMappings: Map<string, string>;
  retiredAttempts: Set<string>;
  streamIndexes: Map<string, number>;
  /** A subscription exists, but its opening snapshot has not arrived yet. */
  followSnapshotPending?: boolean;
  unsubscribe: () => void; following: boolean; streamMessages: Map<string, ChatMessage>; tools: Map<string, string>;
};

/**
 * This adapter never starts or stops dsh. `stop()` only closes its own Web
 * transport, leaving the user's browser and Web process untouched.
 */
export class DshWebRuntime implements AgentBackend {
  #toolHostId = "local";
  #toolStore: ToolContentStore | undefined;
  readonly #toolProducers = new Map<string, ToolActivityProducer>();
  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#toolHostId = hostId; this.#toolStore = store;
    for (const producer of this.#toolProducers.values()) producer.attach(store);
  }
  readonly toolContents: ToolContentReader = {
    read: (owner, request, signal) => {
      const session = this.#sessions.get(request.runtimeId);
      if (!session || session.closing) return Promise.reject(new ToolContentReadError("content_unavailable"));
      return this.#toolProducer(session).read(owner, request, signal);
    },
    cancel: async (owner, readId) => { await this.#toolStore?.cancel(owner, readId); },
  };
  #toolProducer(session: WebSession): ToolActivityProducer {
    const runtimeId = this.#publicId(session.id); let producer = this.#toolProducers.get(runtimeId);
    if (!producer) {
      producer = new ToolActivityProducer({ agent: () => ({ hostId: this.#toolHostId, agentKind: this.kind, sessionId: runtimeId }),
        runtimeId: () => runtimeId,
        source: () => ({ epoch: session.source.version.epoch,
          ready: this.#ready && this.#sessions.get(runtimeId) === session && !session.closing && session.source.version.ready }),
        native: (locator, signal) => this.#nativeToolPart(session, locator, signal),
        ...(this.#toolStore === undefined ? {} : { store: this.#toolStore }) });
      this.#toolProducers.set(runtimeId, producer);
    }
    return producer;
  }
  #toolEntries(session: WebSession, events: readonly DshWebLogEvent[]): RemoteSessionEntry[] {
    const producer = this.#toolProducer(session);
    return dshWebEntries(session.id, events).map(entry => producer.entry(entry, webEntrySeq(entry.entryId)));
  }
  #legacySessionPage = false;

  async #requestSessionEvents(request: Obj): Promise<Obj> {
    if (!this.#legacySessionPage) {
      try {
        return object(await this.#client.request("session/events", { request }));
      } catch (error) {
        if (!isSessionEventsUnavailable(error)) throw error;
        this.#legacySessionPage = true;
      }
    }
    return object(await this.#client.request("session/page", { request }));
  }

  // ADR-0045 §4：固定 throughSeq 的有界原生分页，只在设备显式读取时执行。
  async #nativeToolPart(session: WebSession, locator: ToolContentLocator, signal?: AbortSignal): Promise<NativeToolPart | undefined> {
    if (locator.part === "output") return undefined;
    const throughSeq = session.lastSeq, deadline = Date.now() + 30_000;
    let beforeSeq: number | undefined, bytes = 0;
    for (let page = 0; page < 64; page++) {
      if (signal?.aborted) throw new ToolContentReadError("cancelled");
      if (Date.now() >= deadline) throw new ToolContentReadError("content_unavailable");
      const result = await this.#requestSessionEvents({
        address: { kind: "session", sessionId: session.id },
        throughSeq,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        maxMessages: 128,
      });
      const size = Buffer.byteLength(JSON.stringify(result), "utf8"); bytes += size;
      if (size > 32 * 1024 * 1024 || bytes > 64 * 1024 * 1024) throw new ToolContentReadError("content_unavailable");
      const records = arrayObjects(result.records);
      if (!records.length) return undefined;
      let minimum = beforeSeq ?? throughSeq + 1;
      for (const item of records) {
        const event = object(item.event), data = object(event.data), raw = object(data.message);
        if (!Number.isSafeInteger(event.seq) || Number(event.seq) >= (beforeSeq ?? throughSeq + 1)) throw new ToolContentReadError("content_unavailable");
        minimum = Math.min(minimum, Number(event.seq));
        const matching = locator.part === "arguments" ? event.type === "tool/call" && data.callId === locator.tool.toolCallId
          : event.type === "tool/result" && raw.toolCallId === locator.tool.toolCallId;
        if (!matching) continue;
        if (item.truncated === true) throw new ToolContentReadError("content_unavailable");
        const value = locator.part === "arguments" ? data.arguments : data.message;
        if (value === undefined) return undefined;
        if (locator.part === "arguments" && typeof value === "string") {
          try { return { format: "json", value: JSON.parse(value) }; } catch { return { format: "text", value }; }
        }
        return { format: "json", value };
      }
      if (minimum <= 0) return undefined;
      beforeSeq = minimum;
    }
    throw new ToolContentReadError("content_unavailable");
  }
  readonly kind: DshFlavor["kind"];
  readonly #flavor: DshFlavor;
  #publicId(id: string): string { return `${this.#flavor.prefix}${id}`; }
  #nativeId(sessionId: string): string | undefined { return sessionId.startsWith(this.#flavor.prefix) ? sessionId.slice(this.#flavor.prefix.length) : undefined; }
  readonly #client: DshWebConnection;
  readonly #decoder: DshStreamDecoder | undefined;
  readonly #discovery: DshWebDiscovery;
  readonly #detached = new Set<string>();
  /** Last observed `running` per native Session: false→true is new browser work. */
  readonly #running = new Map<string, boolean>();
  readonly #sessions = new Map<string, WebSession>();
  readonly #activating = new Map<string, Promise<BackendActivation>>();
  readonly #approvals = new Map<string, Approval>();
  #agentPresets: DshAgentPresetView[] = [];
  #ready = true;
  #controlUnsubscribe: (() => void) | undefined;
  #controlRetry: NodeJS.Timeout | undefined;
  #stopping: Promise<void> | undefined;
  #sink: (event: RuntimeEvent, runtimeId: string) => void = () => {};
  onMetadataChange: (() => void) | undefined;
  onOffline: ((reason: string, runtimes: RuntimeMetadata[]) => void) | undefined;
  onCatalogChange: (() => void) | undefined;
  onArchiveChange: ((sessionId: string, archived: boolean) => void) | undefined;
  onDiagnostic: ((event: DshWebTransportDiagnostic) => void) | undefined;

  /** 流式 patch 合并窗口（ADR-0035 §15）；0 = 原行为，生产入口传 `STREAM_COALESCE_MS`。 */
  readonly #coalesceMs: number;

  constructor(client: DshWebConnection, decoder?: DshStreamDecoder, options: { coalesceMs?: number; flavor?: DshFlavor } = {}) {
    this.#flavor = options.flavor ?? DSH_WEB_FLAVOR;
    this.kind = this.#flavor.kind;
    this.#client = client;
    this.#decoder = decoder;
    this.#coalesceMs = Math.max(0, options.coalesceMs ?? 0);
    this.#discovery = new DshWebDiscovery(client, {
      live: item => this.#observe(item),
      offline: (id, removed) => {
        if (removed) { this.#detached.delete(id); this.#running.delete(id); }
        const session = this.#sessions.get(this.#publicId(id));
        if (session) this.#detachSession(session, `${this.#flavor.product} 实例已离线`);
      },
      archived: (id, archived) => {
        const session = this.#sessions.get(this.#publicId(id));
        if (archived && session) this.#detachSession(session, `${this.#flavor.product} 会话已归档`);
        this.onArchiveChange?.(this.#publicId(id), archived);
      },
      changed: () => this.onCatalogChange?.(),
      tasks: id => { const session = this.#sessions.get(this.#publicId(id)); if (session) this.#publishTasks(session); },
      unverified: () => { for (const session of this.#sessions.values()) this.#publishTasks(session); },
    });
    client.onEvent = event => this.#event(event);
    client.onDiagnostic = event => {
      if (event.event === "socket.closed" || event.event === "failed") this.#discovery.invalidate();
      this.onDiagnostic?.(event);
    };
    client.onReconnect = () => { void this.#resyncAll().catch(error => this.#report(textOf(error))); };
    client.onExit = reason => {
      if (!this.#ready) return;
      this.#ready = false;
      this.#discovery.stop();
      for (const id of this.#approvals.keys()) this.#cancelApproval(id, "disconnected");
      const runtimes = this.directoryEntries();
      this.onOffline?.(reason, runtimes);
    };
  }

  static async create(
    options: Parameters<typeof DshWebClient.connect>[0] = {},
    decoder?: DshStreamDecoder,
    runtimeOptions: { coalesceMs?: number; flavor?: DshFlavor } = {},
  ): Promise<DshWebRuntime> {
    return new DshWebRuntime(await DshWebClient.connect(options), decoder, runtimeOptions);
  }
  onFileChangeEvent: ((runtimeId: string, event: RuntimeEvent) => void) | undefined;
  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void { this.#sink = sink; }
  start(): Promise<void> {
    const discovery = this.#discovery.start();
    this.#subscribeControl();
    return discovery;
  }
  #subscribeControl(): void {
    if (!this.#ready) return;
    this.#controlUnsubscribe = this.#client.subscribe("session/control", {}, raw => {
      const frame = object(raw);
      if (frame.type === "baseline") {
        const projections = object(object(frame.value).projections);
        this.#discovery.taskControlBaseline(projections);
        for (const [id, baseline] of Object.entries(projections)) {
          this.#titleProjection(id, baseline, true);
          const session = this.#sessions.get(this.#publicId(id)); if (session) {
            this.#permissionProjection(session, baseline);
            this.#deliveryProjection(session, baseline);
            this.#modelSelectionProjection(session, baseline);
            this.#agentPresetProjection(session, baseline);
            const projectedCwd = object(object(baseline).values).workingDirectory;
            if (typeof projectedCwd === "string" && projectedCwd.length > 0 && session.cwd !== projectedCwd) {
              session.cwd = projectedCwd;
              this.#publishMetadata(session);
            }
          }
        }
      } else if (frame.type === "projection" && typeof frame.sessionId === "string") {
        // Newer DSH publishes all projection replacements from one committed event together.
        const changes = Array.isArray(frame.changes) ? frame.changes.map(object) : [{ key: frame.key, val: frame.value }];
        const values: Obj = {};
        for (const change of changes) {
          if (typeof change.key === "string") values[change.key] = "val" in change ? change.val : change.value;
        }
        const baseline = { asOfSeq: frame.seq, values };
        if ("subagentCatalog" in values) this.#discovery.taskControlUpdate(frame.sessionId, { asOfSeq: frame.seq, values: { subagentCatalog: values.subagentCatalog } });
        if ("title" in values) this.#titleProjection(frame.sessionId, baseline);
        const session = this.#sessions.get(this.#publicId(frame.sessionId));
        if (session) {
          if ("permissions" in values) this.#permissionProjection(session, baseline);
          if ("inbox" in values) this.#deliveryProjection(session, baseline);
          if ("modelSelection" in values) this.#modelSelectionProjection(session, baseline);
          if ("agentPreset" in values || "agentPresetSelectable" in values) this.#agentPresetProjection(session, baseline);
          if (typeof values.workingDirectory === "string" && values.workingDirectory.length > 0 && session.cwd !== values.workingDirectory) {
            session.cwd = values.workingDirectory;
            this.#publishMetadata(session);
          }
        }
      }
    }, () => {
      this.#controlUnsubscribe?.(); this.#controlUnsubscribe = undefined;
      if (!this.#ready) return;
      this.#discovery.resetTaskControl();
      this.#controlRetry = setTimeout(() => { this.#controlRetry = undefined; this.#subscribeControl(); }, 2_000);
      this.#controlRetry.unref();
    });
  }
  announce(): void {
    for (const session of this.#sessions.values()) {
      void this.#loadModelCatalog(session);
      void this.#loadAgentPresets(session);
      session.notifications.announce();
      this.#publishMetadata(session, true);
      this.#publishTasks(session, true);
      void this.#loadDelivery(session);
      this.#emit(session, structuredClone(session.activity));
      // 新接入的设备手里没有命令词表，必须强制重发一次。
      this.#publishCapabilities(session, true);
      this.#emit(session, { type: "interaction.snapshot", requests: [...this.#approvals.values()].filter(item => item.session === session).map(item => item.interaction) });
    }
  }
  isReady(): boolean { return this.#ready; }
  syncNotifications(runtimeId: string): void {
    const session = this.#sessions.get(runtimeId); if (!session || session.closing) return;
    session.notifications.announce();
    const codes = new Set(session.notifications.snapshot().notifications.map(item => item.code));
    if (codes.has("dsh.skills")) void this.#loadSkills(session);
    if (codes.has("dsh.models")) void this.#loadModelCatalog(session);
    if (codes.has("dsh.permissions")) void this.#loadPermissions(session);
    if (codes.has("dsh.agent-presets")) void this.#loadAgentPresets(session);
    if (codes.has("dsh.recovery") && !session.following) this.#discovery.retry();
  }
  ownsRuntime(runtimeId: string): boolean { return this.#sessions.has(runtimeId); }
  conversationSource(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined {
    const session = this.#sessions.get(runtimeId);
    return this.#ready && session && !session.closing && this.#publicId(session.id) === sessionId
      ? session.source.published().version : undefined;
  }
  async readSessionEntry(runtimeId: string, sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined> {
    const session = this.#sessions.get(runtimeId);
    return session && !session.closing && this.#publicId(session.id) === sessionId
      ? session.entries.find(entry => entry.entryId === entryId) : undefined;
  }
  directoryEntries(): RuntimeMetadata[] { return [...this.#sessions.values()].map(session => this.#metadata(session)); }
  currentProvider(): Promise<string | undefined> { return Promise.resolve(this.#flavor.managesProvider ? "deepseek-web" : undefined); }
  /** Web initializes a fresh profile's account default (DSH-ACCOUNT-01); Desktop's profile belongs to Desktop. */
  async #prepareModelCatalog(allowProfileRepair = true): Promise<Obj> {
    return allowProfileRepair && this.#flavor.managesProvider ? await prepareDshWebModelCatalog(this.#client) : await dshWebModelCatalog(this.#client);
  }
  async hasActiveWork(): Promise<boolean> {
    if (this.#activating.size > 0 || this.#approvals.size > 0
      || [...this.#sessions.values()].some(session => session.running || session.closing || hasActiveAgentTasks(session.tasks))) {
      return true;
    }
    if (typeof this.#client.request !== "function") return false;
    try {
      const list = object(await this.#client.request("session/list", { _request: {} }));
      const items = Array.isArray(list.items) ? list.items : Array.isArray(list.sessions) ? list.sessions : [];
      return arrayObjects(items).some(session => session.running === true);
    } catch {
      return false;
    }
  }
  async assertProviderSwitchReady(): Promise<void> {
    if (this.#activating.size || [...this.#sessions.values()].some(session => session.running || session.closing) || this.#approvals.size > 0) throw new Error(`${this.#flavor.product} 正在工作或等待审批，请结束任务后切换供应商`);
    const list = object(await this.#client.request("session/list", { _request: {} }));
    if (arrayObjects(list.items).some(session => session.running)) throw new Error(`${this.#flavor.product} 浏览器会话正在工作，请结束任务后切换供应商`);
  }
  async reloadProviderConfiguration(env: NodeJS.ProcessEnv, live = false): Promise<void> {
    if (!this.#flavor.managesProvider) throw new Error(`${this.#flavor.product} 使用其原生供应商设置，Orbis 不写入`);
    // 编辑当前在用的供应商时 DSH 自己热加载补丁文件，正在进行的回复在下一步才用新配置，
    // 不需要为了写配置先让用户停下手上的会话；切换供应商仍然要求空闲。
    if (!live) await this.assertProviderSwitchReady();
    await applyDshWebProvider(this.#client, env);
    for (const session of this.#sessions.values()) await this.#loadModelCatalog(session);
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    return await this.#catalogRows(archived, false);
  }

  /**
   * `includeBlank` 是「侧栏目录」与「按 ID 恢复」的差别：还没有任何内容的新会话（原生
   * `blank`）不进侧栏，但手机可能记着它的 ID（上次选中、新分支、网页链接），照样要能打开。
   */
  async #catalogRows(archived: boolean, includeBlank: boolean): Promise<AgentSessionSummary[]> {
    const archiveIds = await this.#archivedSessionIds();
    const generation = this.#discovery.titles.generation;
    const result = await this.#client.request<Obj>("session/list", { _request: {} });
    if (generation !== this.#discovery.titles.generation) return this.#catalogRows(archived, includeBlank);
    const items = Array.isArray(result.items) ? result.items : Array.isArray(result.sessions) ? result.sessions : [];
    return items.flatMap(raw => {
      const item = object(raw);
      const id = typeof item.sessionId === "string" ? item.sessionId : typeof item.id === "string" ? item.id : undefined;
      const cwd = effectiveSessionCwd(item);
      // Subagent identities require their durable parent address and cannot be
      // resumed through ordinary session/follow. Blank sessions are browser drafts.
      if (!id || !cwd || archiveIds.has(id) !== archived || item.origin === "subagent" || item.origin === "side" || (!includeBlank && item.blank === true)) return [];
      const local = this.#sessions.get(this.#publicId(id));
      const title = this.#discovery.titles.read(id, item);
      const normalizedTitle = typeof title === "string" ? title.trim().slice(0, 256) : undefined;
      return [{ sessionId: this.#publicId(id), agentKind: this.kind, hostname: localHostname(), cwd,
        archived,
        createdAt: local?.createdAt ?? Number(item.createdAt ?? item.updatedAt ?? Date.now()), modifiedAt: Number(item.updatedAt ?? item.createdAt ?? Date.now()),
        messageCount: local?.entries.length ?? 0,
        ...(title === null ? { name: "" } : normalizedTitle ? { name: normalizedTitle } : {}) }];
    });
  }

  #archivedSessionIds(): Promise<Set<string>> {
    return new Promise((resolve, reject) => {
      let unsubscribe = () => {};
      const timer = setTimeout(() => { unsubscribe(); reject(new Error(`${this.#flavor.product} 会话归档目录超时`)); }, 15_000);
      const finish = (error?: Error, ids?: Set<string>) => { clearTimeout(timer); queueMicrotask(() => unsubscribe()); if (error) reject(error); else resolve(ids!); };
      unsubscribe = this.#client.subscribe("workspace/follow", {}, raw => {
        const frame = object(raw);
        if (frame.type === "baseline" || frame.type === "replace") {
          finish(undefined, new Set((object(frame.value).archivedSessionIds as string[] | undefined) ?? []));
        }
      }, error => finish(error));
    });
  }

  async setArchived(sessionId: string, archived: boolean): Promise<void> {
    const nativeId = this.#nativeId(sessionId);
    if (nativeId === undefined) throw new Error(`不属于 ${this.#flavor.product} 的会话`);
    const runtimeId = sessionId;
    if (archived) {
      try {
        await this.#client.request("workspace/archiveSession", { request: { sessionId: nativeId } });
      } catch (error) {
        if (remoteErrorCode(error) !== "workspace/session-active") throw error;
        await this.#client.request("workspace/archiveSession", {
          request: { sessionId: nativeId, stopActivity: true },
        });
      }
    } else {
      await this.#client.request("workspace/unarchiveSession", { request: { sessionId: nativeId } });
    }
    if (archived) {
      // Archiving is a sidebar/workspace operation. Once it succeeds, detach a
      // local runtime as well so the archived session cannot keep accepting
      // prompts through the phone while the Web registry blocks its work.
      const session = this.#sessions.get(runtimeId);
      if (session) this.#detachSession(session, `${this.#flavor.product} 会话已归档`);
    }
  }

  activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (!this.#ready) return Promise.reject(new ActivationError("agent_unsupported", `${this.#flavor.product} 未连接`));
    if (target.type === "resume") {
      const nativeId = this.#nativeId(target.sessionId);
      if (nativeId === undefined) return Promise.reject(new ActivationError("session_not_found", `不属于 ${this.#flavor.product} 的会话`));
      this.#detached.delete(nativeId);
      const current = this.#sessions.get(target.sessionId);
      if (current && !current.closing) {
        return (async () => {
          await this.#prepareModelCatalog(context?.deviceId !== "host:bot");
          if (context?.configuration) await this.#configureLaunch(current.id, context.configuration);
          return { sessionId: target.sessionId, spawnMode: "headless" as const };
        })();
      }
      const prior = this.#activating.get(target.sessionId);
      if (prior) return prior;
      const operation = this.#scheduleActivation(target, context).finally(() => this.#activating.delete(target.sessionId));
      this.#activating.set(target.sessionId, operation);
      return operation;
    }
    return this.#scheduleActivation(target, context);
  }
  #scheduleActivation(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    const operation = this.#activate(target, context); return operation;
  }
  async #activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    let id: string; let cwd: string; let title: string | undefined; let createdAt = Date.now();
    const requestedPreset = context?.configuration?.permissions?.[DSH_AGENT_PRESET_SETTING];
    let createdWithAgentPreset = false;
    if (target.type === "new") {
      cwd = target.cwd;
      if (!isAbsolute(cwd) || !(await stat(cwd).then(info => info.isDirectory(), () => false))) throw new ActivationError("cwd_missing", "请选择存在的绝对目录");
      await this.#prepareModelCatalog(context?.deviceId !== "host:bot");
      const workspaceId = await this.#ensureWorkspace(cwd);
      context?.requireCurrent?.();
      const created = object(await this.#client.request("session/create", { request: {
        workspaceId,
        ...(requestedPreset === undefined ? {} : { agentPreset: requestedPreset }),
      } }));
      id = typeof created.sessionId === "string" ? created.sessionId : "";
      if (!id) throw new Error(`${this.#flavor.product} 没有返回会话 ID`);
      if (requestedPreset !== undefined && typeof created.agentPreset === "string" && created.agentPreset !== requestedPreset)
        throw new Error("DeepSeek 未确认所选会话模式，首句未发送");
      createdWithAgentPreset = requestedPreset !== undefined;
      await context?.onCreated?.({ sessionId: this.#publicId(id), spawnMode: "headless" });

    } else {
      id = this.#nativeId(target.sessionId) ?? "";
      const item = (await this.#catalogRows(false, true)).find(value => value.sessionId === target.sessionId);
      if (!item) throw new ActivationError("session_not_found", `找不到这个 ${this.#flavor.product} 会话`);
      cwd = item.cwd;
      createdAt = item.createdAt;
      title = item.name;
      await this.#prepareModelCatalog(context?.deviceId !== "host:bot");
    }
    const selected = context?.configuration && await this.#configureLaunch(id, context.configuration, context.requireCurrent, {
      createdWithAgentPreset,
      isNewSession: target.type === "new",
      hasLaunchId: context.launchId !== undefined,
    });
    if (!this.#ready) throw new ActivationError("agent_unsupported", `${this.#flavor.product} 已断开`);
    this.#detached.delete(id);
    // 重新打开一个刚 detach 的会话时，#sessions 里已经没有它；用发现流保存的原生 running，
    // 否则手机在下一帧状态通知到达前会把它显示成「空闲」。
    this.#attach({ sessionId: id, cwd, createdAt, ...(title === undefined ? {} : { title }), running: this.#sessions.get(this.#publicId(id))?.running ?? this.#running.get(id) ?? false });
    const session = this.#sessions.get(this.#publicId(id));
    if (target.type === "new" && requestedPreset !== undefined && session && session.agentPresetSeq < 0) {
      session.agentPreset = requestedPreset;
      this.#publishMetadata(session);
      this.#publishCapabilities(session);
    }
    if (selected && session && session.selectionSeq < 0) this.#applySelection(session, selected);
    return { sessionId: this.#publicId(id), spawnMode: "headless" };
  }

  async #configureLaunch(
    id: string,
    values: SessionConfigurationValues,
    requireCurrent?: () => void,
    options: { createdWithAgentPreset?: boolean; isNewSession?: boolean; hasLaunchId?: boolean } = {},
  ): Promise<Obj | undefined> {
    let selected: Obj | undefined;
    const agentPreset = values.permissions?.[DSH_AGENT_PRESET_SETTING];
    if (agentPreset !== undefined && !options.createdWithAgentPreset && (options.isNewSession || options.hasLaunchId)) {
      requireCurrent?.();
      const baseline = object(await this.#client.request("session/projections", { request: { sessionId: id } }).catch(() => ({})));
      const projectionValues = object(baseline.values);
      const recordedPreset = typeof projectionValues.agentPreset === "string" && projectionValues.agentPreset.trim().length > 0
        ? projectionValues.agentPreset.trim() : undefined;
      if (recordedPreset !== agentPreset) {
        if (projectionValues.agentPresetSelectable === false) {
          throw new Error("DeepSeek 未确认所选会话模式，首句未发送");
        }
        try {
          const committed = await this.#client.request("agentPresets/select", { agentId: id, agentPreset });
          if (typeof committed === "string" && committed !== agentPreset)
            throw new Error("DeepSeek 未确认所选会话模式，首句未发送");
        } catch (error) {
          if (remoteErrorCode(error) === "agent-preset/locked") {
            const after = object(object(await this.#client.request("session/projections", { request: { sessionId: id } }).catch(() => ({}))).values);
            if (after.agentPreset !== agentPreset) throw new Error("DeepSeek 未确认所选会话模式，首句未发送");
          } else {
            throw error;
          }
        }
      }
    }
    if (values.model !== undefined) {
      const chosen = this.#findModel(await dshWebModelCatalog(this.#client), values.model);
      if (!chosen) throw new Error("DeepSeek 模型选项已失效");
      requireCurrent?.();
      const result = object(await this.#client.request("session/selectModel", { request: { sessionId: id, ...chosen,
        ...(values.thinking === undefined ? {} : { reasoningEffort: values.thinking }) } }));
      selected = object(result.selected);
      if (selected.provider !== chosen.provider || selected.model !== chosen.model
        || values.thinking !== undefined && selected.reasoningEffort !== values.thinking) throw new Error("DeepSeek 未确认所选模型与思考深度");
    }
    const preset = values.permissions?.["permission-preset"];
    if (preset !== undefined) {
      requireCurrent?.();
      const result = object(await this.#client.request("commands/execute", { agentId: id, line: `/permission ${preset}`, submittedAttachments: [] }));
      const projection = object(await this.#client.request("session/projections", { request: { sessionId: id } }));
      if (object(result.result).kind !== "success" || object(object(projection.values).permissions).currentValue !== preset)
        throw new Error("DeepSeek 未确认启动权限，首句未发送");
    }
    return selected;
  }

  /**
   * Discovery publishes every live Session, but only work in progress occupies an
   * online card: an idle Agent stays a catalog row until the phone opens it.
   * `running` flipping false→true is new browser work, which also revives a
   * Session the phone had quit — an already-busy Session it quit stays detached.
   */
  #observe(item: DshLiveSession): void {
    const previous = this.#running.get(item.sessionId);
    this.#running.set(item.sessionId, item.running);
    if (this.#sessions.has(this.#publicId(item.sessionId))) { this.#attach(item); return; }
    if (!item.running) return;
    if (this.#detached.has(item.sessionId) && previous !== false) return;
    this.#detached.delete(item.sessionId);
    this.#attach(item);
  }

  #attach(item: DshLiveSession): void {
    if (!this.#ready) return;
    const id = item.sessionId;
    const runtimeId = this.#publicId(id);
    const current = this.#sessions.get(runtimeId);
    if (current) {
      const changed = current.cwd !== item.cwd || current.running !== item.running || item.title !== undefined && current.title !== item.title;
      current.cwd = item.cwd; current.running = item.running;
      if (item.title !== undefined) { if (item.title) current.title = item.title; else delete current.title; }
      if (!current.following) {
        this.#followSession(current);
        // ADR-0028 §4：只有相应读取成功才能解除目录错误；重连后补做这些读取。
        void this.#loadSkills(current);
        void this.#loadModelCatalog(current);
        void this.#loadPermissions(current);
        void this.#loadAgentPresets(current);
      }
      if (changed) this.#publishMetadata(current);
      return;
    }
    const session: WebSession = { id, cwd: item.cwd, createdAt: item.createdAt, ...(item.title ? { title: item.title } : {}), entries: [], preparer: new SessionSyncPreparer(), skills: [], running: item.running, closing: false, options: [], lastSeq: -1, selectionSeq: -1, permissionSeq: -1, permissionSandboxSeq: -1, permissionApprovalSeq: -1, permissionGeneration: 0, permissionBusy: false, permissionOptions: [],
      agentPresetSeq: -1, agentPresetSelectableSeq: -1, agentPresetGeneration: 0,
      source: new RecoverableSessionSource(this.#publicId(id), event => {
        if (this.#sessions.get(this.#publicId(id)) === session) this.#sink(event, this.#publicId(id));
      }, { coalesceMs: this.#coalesceMs, publishTools: event => this.#sink(event, this.#publicId(id)) }), sourceCheckedAt: 0,
      notifications: new NotificationSource(randomUUID(), this.#publicId(id), event => {
        if (this.#sessions.get(this.#publicId(id))?.notifications.epoch === event.producerEpoch) this.#sink(event, this.#publicId(id));
      }), skillsGeneration: 0, modelGeneration: 0, followGeneration: 0,
      queue: new Map(), deliverySeq: -1, deliveryGeneration: 0,
      activity: { type: "execution.activity", retry: "unavailable", compaction: "unavailable" }, activitySeq: -1,
      messages: new Map(), persistedMappings: new Map(), streamMessages: new Map(), streamIndexes: new Map(), retiredAttempts: new Set(), tools: new Map(), following: false, unsubscribe: () => {} };
    this.#sessions.set(runtimeId, session);
    // Announce before follow can deliver messages: APP needs the runtime identity first.
    this.#publishMetadata(session);
    this.#publishTasks(session, true);
    this.#followSession(session);
    this.#publishCapabilities(session, true);
    void this.#loadSkills(session);
    void this.#loadModelCatalog(session);
    void this.#loadPermissions(session);
    void this.#loadAgentPresets(session);
  }

  #followSession(session: WebSession): void {
    session.following = true;
    session.followSnapshotPending = true;
    const generation = ++session.followGeneration;
    if (session.sourceCheck) session.sourceCheck.generation = generation;
    const fail = (error: unknown) => {
      if (this.#sessions.get(this.#publicId(session.id)) !== session || session.closing || generation !== session.followGeneration) return;
      ++session.followGeneration;
      session.unsubscribe(); session.following = false;
      delete session.followSnapshotPending;
      session.source.setAvailability(false, false);
      session.sourceCheckedAt = 0;
      if (session.sourceCheck) { clearTimeout(session.sourceCheck.timer); session.sourceCheck.reject(new Error(textOf(error))); delete session.sourceCheck; }
      this.#report(textOf(error), this.#publicId(session.id));
      this.#discovery.retry();
    };
    // Only follow a native live Agent (or an explicitly activated Session).
    // Passing `activate: true` promotes cold ordinary Sessions on the backend
    // without minting duplicate blank Sessions via `session/create`.
    try {
      session.unsubscribe = this.#client.subscribe(
        "session/follow",
        {
          request: {
            address: { kind: "session", sessionId: session.id },
            activate: true,
            maxMessages: 2_000,
            assistantStream: true,
          },
        },
        frame => {
          if (generation === session.followGeneration) this.#follow(session, frame);
        },
        fail,
      );
    } catch (error) {
      fail(error);
    }
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    const session = this.#sessions.get(runtimeId); if (!this.#ready || !session) return "offline";
    if (!["user_message", "user_message.cancel", "stop", "session.sync", "slash.execute", "permissions.update", "interaction.respond"].includes(command.type)) return "unsupported";
    void this.#command(session, commandId, command).catch(error => this.#emit(session, { type: "command.result", commandId, ok: false, status: error instanceof DshWebUnconfirmedError ? "unconfirmed" : "failure", error: dshErrorText(error) }));
    return "handled";
  }
  async #command(session: WebSession, commandId: string, command: RuntimeCommand): Promise<void> {
    if (session.closing) throw new Error("DSH Web 会话正在关闭");
    if (command.type === "slash.execute" || command.type === "permissions.update") {
      const query = command.type === "slash.execute" && (["name", "model", "thinking"].includes(command.name)
        || !command.args.trim() && ["session", "skills", "tree"].includes(command.name));
      const state = { phase: session.running ? "running" as const : "idle" as const, mutating: session.permissionBusy || session.configurationUnconfirmed !== undefined,
        compacting: session.activity.compaction !== "unavailable" && session.activity.compaction.phase === "running" };
      const configuration = command.type === "permissions.update"
        || command.type === "slash.execute" && ["model", "thinking", "mode", DSH_AGENT_PRESET_SETTING, "permission-preset"].includes(command.name);
      const error = configuration ? configurationMutationError(state)
        : inputMutationError(state, query ? "read" : command.type === "slash.execute" && command.name === "quit" ? "close" : "write");
      if (error) throw new Error(error);
    }
    // 只有命令可以带结果正文（`/tree` 的新分支会话 ID 与原文）；其余命令的结果只是回执。
    let result: unknown;
    switch (command.type) {
      case "session.sync": {
        if (command.sessionId !== this.#publicId(session.id)) throw new Error("session_mismatch");
        if (command.range === "preview") await this.#checkSource(session);
        await this.#loadDelivery(session);
        if (session.configurationUnconfirmed) {
          const baseline = await this.#client.request("session/projections", { request: { sessionId: session.id } });
          this.#modelSelectionProjection(session, baseline); this.#permissionProjection(session, baseline);
          this.#agentPresetProjection(session, baseline);
        }
        this.#publishTasks(session, true);
        this.#emit(session, structuredClone(session.activity));
        // Catchup fills the native parent gap toward the phone's known branch. Re-reading the
        // latest tail cannot repair a hole between an old cached prefix and a reconnect tail.
        if (command.range === "catchup") {
          if (session.historyComplete !== true) await this.#refreshCatchup(session, command.knownLeafId);
        } else if (command.range === "history" && command.processFold === "expand" && command.stopAtEntryId) {
          const MAX_EXPAND_HISTORY_PAGES = 8;
          for (
            let page = 0;
            page < MAX_EXPAND_HISTORY_PAGES &&
            !session.historyComplete &&
            session.entries.findIndex(entry => entry.entryId === command.stopAtEntryId) < 1;
            page += 1
          ) {
            const count = session.entries.length;
            await this.#refreshPage(
              session,
              HISTORY_PAGE_MESSAGES,
              count > 0 ? webEntrySeqOrUndefined(session.entries[0]!.entryId) : undefined,
            );
            if (session.entries.length <= count) break;
          }
        } else {
          await this.#refreshPage(
            session,
            command.processFold === "fold" ? HISTORY_PAGE_MESSAGES : command.maxEntries,
            command.range === "history" ? webEntrySeqOrUndefined(command.beforeEntryId) : undefined,
          );
        }
        // 响应要带 `source.seq`，先刷掉合并窗口；否则客户端拿到的 knownState 会在窗口结束后失效
        // （ADR-0035 §15 的配套不变量）。
        session.source.flushPending();
        session.source.replayToolInventory();
        this.#emit(session, session.preparer.select({
          entries: session.entries, sessionId: command.sessionId,
          leafId: session.entries.at(-1)?.entryId ?? null, request: command,
          source: session.source.published(),
          ...(session.entries[0]?.parentId == null ? {} : { historyBoundaryParentId: session.entries[0].parentId }),
        }));
        this.#publishCapabilities(session);
        this.#emit(session, { type: "interaction.snapshot", requests: [...this.#approvals.values()].filter(item => item.session === session).map(item => item.interaction) }); break;
      }
      case "user_message": await this.#prompt(session, commandId, command); return;
      case "user_message.cancel": {
        const queued = session.queue.get(command.messageId);
        const itemId = queued?.itemId ?? command.messageId;
        await this.#client.request("session/updateQueue", { request: { sessionId: session.id, itemId, action: { kind: "remove" } } });
        session.queue.delete(command.messageId);
        this.#emit(session, { type: "message.queued", queueId: command.messageId, text: queued?.text ?? command.messageId, delivery: queued?.delivery ?? "followUp", state: "cancelled" }); break;
      }
      case "stop":
        await this.#client.request("session/cancel", { request: { sessionId: session.id } });
        this.#cancelSessionApprovals(session, "cancelled"); break;
      case "interaction.respond": await this.#respondInteraction(session, command); break;
      case "permissions.update":
        if (command.settingId === DSH_AGENT_PRESET_SETTING) {
          await this.#slash(session, command.value, "mode");
          break;
        }
        if (command.settingId !== "permission-preset") throw new Error("权限设置不可用，请刷新会话");
        await this.#slash(session, command.value, "permission-preset"); break;
      case "slash.execute":
        if (command.name === "quit") {
          // 先中断、再回执、最后 detach：APP 收到 runtime.offline 时会把该 runtime 上未完成的
          // 命令记成 cancelled，回执必须先到；而 detach 不会停掉原生 turn，不自己发
          // session/cancel 就会变成「手机以为退出了，电脑上还在继续烧模型」。
          await this.#cancelRunningTurn(session);
          this.#emit(session, { type: "command.result", commandId, ok: true, status: "success" });
          this.#detached.add(session.id);
          this.#detachSession(session, `${this.#flavor.product} 会话已关闭`);
          return;
        }
        result = await this.#slash(session, command.args, command.name, command.messageId); break;
      default: throw new Error("不支持的 DSH Web 命令");
    }
    this.#emit(session, { type: "command.result", commandId, ok: true, status: "success", ...(result === undefined ? {} : { result }) });
  }

  async #prompt(session: WebSession, commandId: string, command: Extract<RuntimeCommand, { type: "user_message" }>): Promise<void> {
    if (session.permissionBusy || session.configurationUnconfirmed) throw new Error("会话配置尚未确认，请刷新核对后发送");
    const fingerprint = createHash("sha256").update(JSON.stringify([command.text, command.attachments ?? [], command.delivery])).digest("hex");
    const prior = command.messageId ? session.messages.get(command.messageId) : undefined;
    if (prior) {
      const conflict = prior.fingerprint !== fingerprint;
      this.#emit(session, { type: "command.result", commandId, ok: !conflict && prior.status !== "failure" && prior.status !== "unconfirmed",
        status: conflict ? "message_id_conflict" : prior.status });
      return;
    }
    const requestId = command.messageId ?? randomUUID();
    const content = [{ type: "text", text: command.text + (command.attachments?.length ? `\n\n附件路径：\n${command.attachments.join("\n")}` : "") }];
    const delivery = command.delivery ?? "followUp";
    const receipt: { fingerprint: string; status: "pending" | "success" | "failure" | "cancelled" | "unconfirmed"; entryId?: string } = { fingerprint, status: "pending" };
    session.messages.set(requestId, receipt);
    session.queue.set(requestId, { itemId: requestId, text: command.text, delivery });
    this.#emit(session, { type: "command.result", commandId, ok: true, status: "pending" });
    const mode = command.delivery === "steer" ? "steer" : "queue";
    try {
      await this.#client.request("session/prompt", { request: { requestId, sessionId: session.id, mode, content } });
      receipt.status = "success"; session.running = true;
      this.#publishMetadata(session);
      if (!receipt.entryId) this.#emit(session, { type: "message.queued", queueId: requestId, text: command.text, delivery, state: "accepted" });
      this.#emit(session, { type: "command.result", commandId, ok: true, status: "success" });
    } catch (error) {
      const unknown = error instanceof DshWebUnconfirmedError;
      receipt.status = unknown ? "unconfirmed" : "failure";
      if (!unknown) session.queue.delete(requestId);
      this.#emit(session, { type: "message.queued", queueId: requestId, text: command.text, delivery,
        state: unknown ? "unconfirmed" : "rejected", error: dshErrorText(error) });
      throw error;
    }
  }

  async #slash(session: WebSession, args: string, name: string, messageId?: string): Promise<unknown> {
    if (name === "tree") return await this.#tree(session, args.trim());
    if (name === "mode" || name === DSH_AGENT_PRESET_SETTING) {
      await this.#selectAgentPreset(session, args.trim());
      return;
    }
    if (name === "permission-preset") {
      if (session.permissionBusy) throw new Error("权限配置正在更新，请稍后重试");
      const selected = args.trim();
      if (!session.permissionOptions?.some(option => option.value === selected)) throw new Error("权限配置不可用，请刷新会话");
      session.permissionBusy = true;
      let written = false;
      try {
        const result = object(await this.#client.request("commands/execute", { agentId: session.id, line: `/permission ${selected}`, submittedAttachments: [] }));
        const outcome = object(result.result);
        if (outcome.kind !== "success") throw new Error(typeof outcome.text === "string" ? outcome.text : "DSH 未确认权限命令");
        written = true;
        const baseline = await this.#client.request("session/projections", { request: { sessionId: session.id } });
        this.#permissionProjection(session, baseline);
        if (session.permissionProfile !== selected) throw new Error("权限设置未确认，请检查当前配置后重试");
      } catch (error) {
        if (written || error instanceof DshWebUnconfirmedError) {
          session.configurationUnconfirmed = { permission: selected };
          throw new DshWebUnconfirmedError("权限设置尚未确认，请刷新核对；后续消息已暂停");
        }
        throw error;
      } finally { session.permissionBusy = false; this.#publishMetadata(session); }
      return;
    }
    if (name === "name") {
      const title = args.trim(); if (!title) throw new Error("会话名称不能为空");
      const result = object(await this.#client.request("session/rename", { request: { sessionId: session.id, title } }));
      this.#titleProjection(session.id, { asOfSeq: result.seq, values: { title: result.title } });
      return;
    }
    if (name === "fork" || name === "clone") {
      const parsed = args.trim() === "" ? undefined : Number(args.trim());
      if (parsed !== undefined && !Number.isSafeInteger(parsed)) throw new Error("分支位置必须是有效事件序号");
      const result = object(await this.#client.request("session/fork", { request: { sessionId: session.id, ...(parsed === undefined ? {} : { atSeq: parsed }) } }));
      if (typeof result.sessionId === "string") session.notifications.outcome({ code: "dsh.fork", occurrenceId: result.sessionId,
        scope: { operationId: result.sessionId }, severity: "info", message: `已创建分支 ${this.#publicId(result.sessionId)}` }); return;
    }
    if (name === "session") return; // Chat recovery uses the owned, bounded session.sync task.
    if (name === "skills") { await this.#client.request("skills/list", { request: { sessionId: session.id } }); return; }
    const skill = session.skills.find(item => item.name === name);
    if (skill) {
      const text = `/${name}${args.trim() ? ` ${args.trim()}` : ""}`;
      // ADR-0049 §6.1：App 为产生对话的 skill 分配了身份时，用它作 DSH 的 requestId；
      // 用户消息带回同一 rpcId 后与普通发送一样登记 persistedMessages，App 按身份替换本地气泡。
      const requestId = messageId ?? randomUUID();
      await this.#client.request("session/prompt", { request: { requestId, sessionId: session.id, mode: "queue", content: [{ type: "text", text }] } });
      session.queue.set(requestId, { itemId: requestId, text, delivery: "followUp" });
      return;
    }
    if (name === "model") {
      const catalog = session.modelCatalog ?? await dshWebModelCatalog(this.#client);
      const model = this.#findModel(catalog, args.trim());
      if (!model) throw new Error("找不到模型");
      const result = await this.#changeSelection(session, { provider: model.provider, model: model.model, ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) });
      // DSH 返回规范化后的选择；`modelSelection` 投影随后会用同一个值覆盖它。
      this.#applySelection(session, result.selected);
      return;
    }
    if (name === "thinking") {
      const selected = args.trim();
      const current = this.#selection(session);
      if (!current) throw new Error("请先选择模型");
      let effort = selected;
      try { const parsed = JSON.parse(selected) as unknown; if (typeof parsed === "string") effort = parsed; } catch { /* Plain effort id. */ }
      const available = this.#thinkingChoices(session).some(choice => choice.value === effort);
      if (!available) throw new Error("找不到思考级别");
      const result = await this.#changeSelection(session, { provider: current.provider, model: current.model, reasoningEffort: effort });
      this.#applySelection(session, result.selected);
      return;
    }
    throw new Error(`不支持的 DSH Web 命令：/${name}`);
  }
  async #selectAgentPreset(session: WebSession, selected: string): Promise<void> {
    if (!selected) throw new Error("请选择要切换的会话模式");
    if (session.permissionBusy || session.configurationUnconfirmed) throw new Error("会话配置正在更新或核对，请稍后重试");
    if (session.running) throw new Error("会话正在执行任务，请等待当前轮次结束后再切换会话模式");
    if (session.agentPresetSelectable === false) throw new Error("当前会话已开始对话，会话模式已固定；如需使用其他模式请新建会话");
    let options = dshAgentPresetOptions(this.#agentPresets) ?? [];
    if (!options.some(option => option.value === selected)) {
      await this.#listAgentPresets();
      options = dshAgentPresetOptions(this.#agentPresets) ?? [];
    }
    if (!options.some(option => option.value === selected)) throw new Error("所选会话模式不可用，请刷新会话后重试");
    session.permissionBusy = true;
    this.#publishMetadata(session);
    this.#publishCapabilities(session);
    try {
      let committed: unknown;
      try {
        committed = await this.#client.request("agentPresets/select", { agentId: session.id, agentPreset: selected });
      } catch (error) {
        if (!isAgentLookupNotFound(error)) throw error;
        const workspaceId = await this.#ensureWorkspace(session.cwd);
        await this.#client.request("session/create", { request: { sessionId: session.id, workspaceId } });
        committed = await this.#client.request("agentPresets/select", { agentId: session.id, agentPreset: selected });
      }
      if (typeof committed === "string" && committed !== selected) throw new Error("DeepSeek 未确认所选会话模式");
      const baseline = await this.#client.request("session/projections", { request: { sessionId: session.id } });
      this.#agentPresetProjection(session, baseline);
      if (session.agentPreset !== selected && committed === selected) session.agentPreset = selected;
      if (this.#effectiveAgentPreset(session) !== selected) throw new Error("会话模式尚未确认，请检查当前配置后重试");
      void this.#loadSkills(session);
    } catch (error) {
      if (remoteErrorCode(error) === "agent-preset/locked") {
        session.agentPresetSelectable = false;
        throw new Error("当前会话已开始对话，会话模式已固定；如需使用其他模式请新建会话");
      }
      if (remoteErrorCode(error) === "agent-preset/not-found" || remoteErrorCode(error) === "agent-preset/invalid") {
        void this.#loadAgentPresets(session);
        throw new Error("所选会话模式不可用，请刷新会话后重试");
      }
      if (error instanceof DshWebUnconfirmedError) {
        session.configurationUnconfirmed = { ...(session.configurationUnconfirmed ?? {}), agentPreset: selected };
        throw new DshWebUnconfirmedError("会话模式尚未确认，请刷新核对；后续消息已暂停");
      }
      throw error;
    } finally {
      session.permissionBusy = false;
      this.#publishMetadata(session);
      this.#publishCapabilities(session);
    }
  }
  async #changeSelection(session: WebSession, selected: ModelSelection): Promise<Obj> {
    if (session.permissionBusy || session.configurationUnconfirmed) throw new Error("会话配置正在更新或核对");
    session.permissionBusy = true;
    try {
      return object(await this.#client.request("session/selectModel", { request: { sessionId: session.id, ...selected } }));
    } catch (error) {
      if (error instanceof DshWebUnconfirmedError) session.configurationUnconfirmed = {
        model: JSON.stringify([selected.provider, selected.model]), ...(selected.reasoningEffort === undefined ? {} : { thinking: selected.reasoningEffort }) };
      throw error;
    } finally { session.permissionBusy = false; this.#publishMetadata(session); }
  }
  /**
   * `/tree <entryId>`：DSH 的原生日志不支持「回到某条消息」，分支是 `session/fork` 从某个
   * 事件切点复制包含前缘的前缀、生成一个新会话。因此：
   *
   * - 落到用户消息 = 从它**之前**切，原文交回手机（改完重发就是新分支）；
   * - 落到别的节点 = 从它本身切，接着往下聊。
   *
   * 结果里带新会话 ID，手机据此切到新分支；新分支在这里就接入，免得手机的 resume 与原生
   * 会话目录抢跑。整个动作不改动原会话。
   */
  async #tree(session: WebSession, entryId: string): Promise<{ sessionId: string; editorText?: string }> {
    const entry = session.entries.find(candidate => candidate.entryId === entryId);
    if (!entry) throw new Error("找不到这条记录，请刷新会话后重试");
    const seq = webEntrySeqOrUndefined(entryId);
    if (seq === undefined) throw new Error("这条记录没有可用的原生事件序号");
    const editing = object(entry.data.message).role === "user";
    const atSeq = editing ? seq - 1 : seq;
    if (atSeq < 0) throw new Error("这条消息是会话的第一条，没有更早的内容可以回退");
    const fork = object(await this.#client.request("session/fork", { request: { sessionId: session.id, atSeq } }));
    const childId = typeof fork.sessionId === "string" ? fork.sessionId : "";
    if (!childId) throw new Error(`${this.#flavor.product} 没有返回新分支的会话 ID`);
    // 这是用户明确要的跳转，不是目录发现：新分支即使空闲也直接接入。
    this.#attach({ sessionId: childId, cwd: session.cwd, createdAt: Date.now(), running: false });
    const editorText = editing ? dshWebEntryText(entry) : "";
    return { sessionId: this.#publicId(childId), ...(editorText ? { editorText } : {}) };
  }
  /**
   * `/quit` 的前半段：让原生 turn 真正停下来。
   *
   * 取消失败就**不** detach：APP 一旦失去这个 runtime，就再没有入口看见或停止仍在电脑上
   * 运行的会话；失败必须如实回给手机，让用户重试。
   */
  async #cancelRunningTurn(session: WebSession): Promise<void> {
    if (!session.running) return;
    try {
      await this.#client.request("session/cancel", { request: { sessionId: session.id } });
      session.running = false;
    } catch (error) {
      throw new Error(`无法中断 ${this.#flavor.product} 会话：${dshErrorText(error)}`);
    }
  }
  #findModel(catalog: Obj, selected: string): { provider: string; model: string; reasoningEffort?: string } | undefined {
    let parsed: Obj = {};
    try { parsed = object(JSON.parse(selected)); } catch { /* A plain model id remains valid. */ }
    const providerHint = typeof parsed.provider === "string" ? parsed.provider : undefined;
    const modelHint = typeof parsed.model === "string" ? parsed.model : undefined;
    const effortHint = typeof parsed.reasoningEffort === "string" ? parsed.reasoningEffort : undefined;
    for (const group of arrayObjects(catalog.groups)) {
      const provider = typeof group.provider === "string" ? group.provider : typeof group.id === "string" ? group.id : "";
      for (const model of arrayObjects(group.models)) {
        const id = typeof model.id === "string" ? model.id : typeof model.model === "string" ? model.model : "";
        if ((modelHint !== undefined && id === modelHint && (providerHint === undefined || provider === providerHint)) || (modelHint === undefined && (id === selected || wire(id) === selected))) return { provider, model: id, ...(effortHint === undefined ? {} : { reasoningEffort: effortHint }) };
      }
    }
    return undefined;
  }

  async #respondInteraction(session: WebSession, command: Extract<RuntimeCommand, { type: "interaction.respond" }>): Promise<void> {
    const pending = this.#approvals.get(command.requestId); if (!pending || pending.session !== session || command.extensionId !== "dsh") throw new Error("交互已结束或不属于这个会话");
    if (pending.responding) throw new Error("答案正在提交，请稍候");
    const response = command.response;
    let value: unknown;
    if (response.kind !== "cancel") {
      if (pending.interaction.kind === "questionnaire") value = dshUserQuestionAnswer(pending.interaction, response);
      else {
        if (response.kind !== "select" || pending.interaction.kind !== "select" || !pending.interaction.options.some(option => option.value === response.value)) throw new Error("无效的 DSH 审批选项");
        value = response.value;
      }
    }
    pending.responding = true;
    try {
      await this.#client.respondEvent(pending.id, response.kind === "cancel"
        ? { kind: "rejected", error: dshInteractionRejection(pending.interaction.kind, "cancelled") }
        : { kind: "result", value });
    } catch (error) { pending.responding = false; throw error; }
    if (this.#approvals.get(command.requestId) !== pending) return;
    clearTimeout(pending.timer); this.#approvals.delete(command.requestId); pending.releaseWait?.();
    this.#emit(session, { type: "interaction.resolved", requestId: command.requestId, source: "remote" });
  }

  #event(event: DshWebEvent): void {
    if (!this.#ready) return;
    if (event.type === "emit") {
      if (event.event === "permission-presets/catalog-changed") {
        for (const session of this.#sessions.values()) {
          void this.#loadPermissions(session);
          void this.#loadAgentPresets(session);
        }
      } else if (
        event.event === "agent-preset/selected" ||
        event.event === "agent-presets/changed" ||
        event.event === "settings/document-updated"
      ) {
        for (const session of this.#sessions.values()) void this.#loadAgentPresets(session);
      }
      this.#discovery.event(event); return;
    }
    if (event.type === "cancel") { this.#cancelApproval(event.eventId, "cancelled"); return; }
    if (event.type !== "waterfall") return;
    if (event.event !== "approval/request" && event.event !== "permission/request" && event.event !== "user-questions/request") { void this.#client.respondEvent(event.eventId, { kind: "next" }).catch(() => {}); return; }
    const agentId = event.agentId.replace(/^dsh:/, "");
    const session = this.#sessions.get(this.#publicId(agentId)); if (!session || session.closing) { void this.#client.respondEvent(event.eventId, { kind: "next" }).catch(() => {}); return; }
    const request = object(event.request);
    if (event.event === "user-questions/request") { this.#questionEvent(session, event, request); return; }
    const rawOptions = Array.isArray(request.options) ? request.options : Array.isArray(request.choices) ? request.choices : [];
    const options = event.event === "approval/request" && rawOptions.length === 0
      ? [{ value: "allowed-once", label: "允许一次" }, { value: "rejected", label: "拒绝" }]
      : rawOptions.map((value, index) => { const item = object(value); const id = String(item.id ?? item.optionId ?? item.value ?? `option-${index}`); return { value: id, label: String(item.label ?? item.name ?? id) }; });
    const requestId = event.eventId;
    const previous = this.#approvals.get(requestId);
    if (previous) {
      // The gateway replays an unresolved waterfall after a carrier
      // reconnect. Keep one Orbis interaction and extend its deadline instead
      // of showing a duplicate approval or allowing the old timer to cancel
      // the replayed request.
      clearTimeout(previous.timer);
      const timer = setTimeout(() => this.#cancelApproval(requestId, "timeout"), 300_000); timer.unref();
      previous.timer = timer;
      previous.id = event.eventId;
      return;
    }
    const interaction: InteractionRequest = { kind: "select", runtimeId: this.#publicId(session.id), requestId, extensionId: "dsh", title: String(request.title ?? request.toolName ?? "DeepSeek 工具执行审批"), description: String(request.description ?? object(request.displayReason)["zh-CN"] ?? object(request.displayReason).zh ?? request.reason ?? object(request.displayReason).en ?? "请确认 DeepSeek Harness 是否执行此操作"), expiresAt: Date.now() + 300_000, options: options.length ? options : [{ value: "allow", label: "允许" }, { value: "reject", label: "拒绝" }] };
    // The Gateway replays still-pending waterfall requests after a carrier
    // reconnect. Keep the original UI request and timer instead of emitting a
    // duplicate prompt; the client's event generation has already been updated.
    if (this.#approvals.has(requestId)) return;
    const timer = setTimeout(() => this.#cancelApproval(requestId, "timeout"), 300_000); timer.unref();
    this.#approvals.set(requestId, { id: event.eventId, session, interaction, timer }); this.#emit(session, { type: "interaction.requested", request: interaction });
  }
  #questionEvent(session: WebSession, event: Extract<DshWebEvent, { type: "waterfall" }>, request: Obj): void {
    const interaction = dshUserQuestionInteraction(this.#publicId(session.id), event.eventId, request);
    if (!interaction) { void this.#client.respondEvent(event.eventId, { kind: "next" }).catch(() => {}); return; }
    const previous = this.#approvals.get(event.eventId);
    if (previous) { clearTimeout(previous.timer); previous.releaseWait?.(); }
    const pending: Approval = { id: event.eventId, session, interaction: previous?.interaction ?? interaction };
    this.#approvals.set(event.eventId, pending);
    const wait = object(request.wait);
    if (wait.timed !== true || typeof wait.callId !== "string") {
      if (!previous) this.#emit(session, { type: "interaction.requested", request: pending.interaction });
      const timeoutId = object(request.timeout).id;
      if (typeof timeoutId === "string" && timeoutId.length > 0) {
        try {
          pending.releaseWait = this.#client.subscribe(
            "userQuestions/watchTimeout",
            { agentId: session.id, id: timeoutId },
            raw => {
              if (this.#approvals.get(event.eventId) !== pending) return;
              const frame = object(raw);
              if (frame.held === true) {
                pending.interaction = { ...pending.interaction, expiresAt: Number.MAX_SAFE_INTEGER };
              } else if (
                typeof frame.remainingMs === "number" &&
                Number.isFinite(frame.remainingMs) &&
                frame.remainingMs > 0
              ) {
                pending.interaction = {
                  ...pending.interaction,
                  expiresAt: Date.now() + Math.ceil(frame.remainingMs),
                };
              } else {
                return;
              }
              const requests = [...this.#approvals.values()]
                .filter(item => item.session === session)
                .map(item => item.interaction);
              this.#emit(session, { type: "interaction.snapshot", requests });
            },
            () => {
              // Blocking deadlines are owned by DSH Host; a closed watch stream leaves the question answerable.
            },
          );
          if (this.#approvals.get(event.eventId) !== pending) pending.releaseWait();
        } catch {
          // Older hosts without `watchTimeout` keep the blocking question open until answered or cancelled.
        }
      }
      return;
    }
    // A timed question requires a business-stream claim before exposing its
    // countdown. Reattach that claim when the gateway replays the waterfall.
    let opened = false;
    try {
      pending.releaseWait = this.#client.subscribe("userQuestions/attachWait", { agentId: session.id, callId: wait.callId }, raw => {
        if (this.#approvals.get(event.eventId) !== pending || opened) return;
        const remainingMs = object(raw).remainingMs;
        if (typeof remainingMs !== "number" || !Number.isFinite(remainingMs) || remainingMs <= 0) { this.#cancelApproval(event.eventId, "timeout"); return; }
        opened = true;
        pending.interaction = { ...interaction, expiresAt: Date.now() + Math.ceil(remainingMs) };
        pending.timer = setTimeout(() => this.#cancelApproval(event.eventId, "timeout"), remainingMs); pending.timer.unref();
        this.#emit(session, { type: "interaction.requested", request: pending.interaction });
      }, () => {
        if (this.#approvals.get(event.eventId) === pending) this.#cancelApproval(event.eventId, "cancelled");
      });
      if (this.#approvals.get(event.eventId) !== pending) pending.releaseWait();
    } catch { this.#cancelApproval(event.eventId, "cancelled"); }
  }
  #cancelApproval(id: string, reason: "cancelled" | "timeout" | "disconnected" | "owner_closed"): void {
    const pending = this.#approvals.get(id); if (!pending) return;
    clearTimeout(pending.timer); this.#approvals.delete(id); pending.releaseWait?.();
    void this.#client.respondEvent(pending.id, { kind: "rejected", error: dshInteractionRejection(pending.interaction.kind, reason) }).catch(() => {});
    this.#emit(pending.session, { type: "interaction.cancelled", requestId: id, reason });
  }
  #cancelSessionApprovals(session: WebSession, reason: "cancelled" | "owner_closed"): void { for (const [id, item] of this.#approvals) if (item.session === session) this.#cancelApproval(id, reason); }

  #follow(session: WebSession, value: unknown): void {
    if (this.#sessions.get(this.#publicId(session.id)) !== session || session.closing) return;
    session.source.transaction(() => this.#followFrame(session, value));
  }
  #followFrame(session: WebSession, value: unknown): void {
    const frame = object(value);
    if (frame.type === "snapshot") {
      if (!Array.isArray(frame.records) || frame.header === null || typeof frame.header !== "object"
        || !Number.isSafeInteger(frame.cursor) || Number(frame.cursor) < -1
        || frame.records.some(record => { const event = object(object(record).event);
          return !Number.isSafeInteger(event.seq) || Number(event.seq) < 0 || !Number.isFinite(event.time) || typeof event.type !== "string";
        })) return;
      const header = object(frame.header);
      const events: DshWebLogEvent[] = arrayObjects(frame.records).map(record => {
        const event = object(record.event);
        return {
          seq: Number(event.seq),
          time: Number(event.time),
          type: String(event.type),
          data: event.data,
          ...(event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp }),
        };
      });
      const attempt = object(object(frame.assistantStream).activeAttempt);
      const boundary = events.filter(event => event.type === "turn/start" || event.type === "turn/end").at(-1);
      const sameRunningTurn = session.running && (boundary === undefined
        || boundary.type === "turn/start" && dshWebEntryId(session.id, boundary.seq) === session.turnId);
      const canonicalIds = new Set(events.map(event => dshWebEntryId(session.id, event.seq)));
      const unresolvedStream = [...session.streamMessages].some(([id, message]) => message.content.length > 0
        && !canonicalIds.has(session.persistedMappings.get(id) ?? "")
        && !events.some(event => event.type === "assistant/message" && object(object(event.data).message).id === id));
      if (sameRunningTurn && typeof attempt.attemptId !== "string" && unresolvedStream) {
        // A native accumulator drops activeAttempt after a stream gap. Its absence cannot
        // delete an observed response. Keep the verified source and chunk indices, and leave
        // the current check pending until a complete prefix or terminal history replaces it.
        session.sourceCheckedAt = 0;
        delete session.followSnapshotPending;
        return;
      }
      if (typeof header.agentPreset === "string" && header.agentPreset.trim().length > 0 && session.agentPresetSeq < 0) {
        session.agentPreset = header.agentPreset.trim();
      }
      this.#titleProjection(session.id, frame.projections, true);
      this.#permissionProjection(session, frame.projections);
      this.#deliveryProjection(session, frame.projections);
      this.#modelSelectionProjection(session, frame.projections);
      this.#agentPresetProjection(session, frame.projections);
      for (const event of events) this.#permissionEvent(session, event);
      this.#rememberTools(session, events);
      const snapshotEntries = this.#toolEntries(session, events);
      // `session/follow` always opens with a bounded tail page. On a WebSocket
      // reconnect the same session object already owns its older prefix; replacing
      // it with that tail would make a transient carrier disconnect erase history
      // from the phone. Durable Session events are append-only, so merge by the
      // stable Web entry id and retain the existing order.
      if (session.entries.length === 0) { session.entries = snapshotEntries; session.preparer.invalidate(); }
      else {
        const entries = new Map(session.entries.map(entry => [entry.entryId, entry]));
        for (const entry of snapshotEntries) if (!entries.has(entry.entryId)) entries.set(entry.entryId, entry);
        session.entries = [...entries.values()].sort((left, right) => webEntrySeq(left.entryId) - webEntrySeq(right.entryId));
    session.preparer.invalidate();
        session.preparer.invalidate();
      }
      session.lastSeq = Math.max(session.lastSeq, Number(frame.cursor ?? -1));
      session.createdAt = Number(header.createdAt ?? session.createdAt);
      const projectedCwd = object(object(frame.projections).values).workingDirectory;
      if (typeof projectedCwd === "string" && projectedCwd.length > 0) {
        session.cwd = projectedCwd;
      } else if (typeof header.cwd === "string" && header.cwd.length > 0 && !session.cwd) {
        session.cwd = header.cwd;
      }
      session.historyComplete = this.#historyCovered(session);
      this.#syncSnapshotTurnState(session, events, Number(frame.cursor));
      // This bounded native window cannot confirm activity omitted before its first event.
      if (Number(frame.cursor) >= session.activitySeq) {
        session.activity = { type: "execution.activity", retry: "unavailable", compaction: "unavailable" };
        session.activitySeq = -1; delete session.compactionId;
        let turnId: string | undefined;
        for (const event of events) {
          if (event.type === "turn/start") turnId = dshWebEntryId(session.id, event.seq);
          this.#activityEvent(session, event, false, { turnId });
          if (event.type === "turn/end") turnId = undefined;
        }
      }
      this.#emit(session, structuredClone(session.activity));
      this.#publishMetadata(session);
      // A phone can attach after the browser already received part of a reply.
      // Restore that prefix before accepting the following live chunks.
      const priorStreams = session.streamMessages;
      session.streamMessages = new Map();
      session.streamIndexes.clear();
      session.source.replaceLive({ complete: false, turn: null, messages: [], tools: [] });
      session.tools.clear();
      this.#rememberTools(session, events);
      for (const event of events) {
        const data = object(event.data);
        if (event.type === "tool/result") session.tools.delete(String(object(data.message).toolCallId));
      }
      if (session.turnId && session.turnStartedAt !== undefined) session.source.observe({ type: "turn.started", turnId: session.turnId, startedAt: session.turnStartedAt });
      for (const event of events) {
        if (event.type !== "tool/call") continue;
        const data = object(event.data);
        const toolCallId = String(data.callId ?? dshWebEntryId(session.id, event.seq));
        if (!session.tools.has(toolCallId)) continue;
        let args: unknown = data.arguments ?? {};
        if (typeof args === "string") { try { args = JSON.parse(args); } catch { /* Preserve native text. */ } }
        session.source.observe(this.#toolProducer(session).event({ type: "tool.started", toolCallId, toolName: session.tools.get(toolCallId)!, arguments: args }));
      }
      if (typeof attempt.attemptId === "string") {
        session.retiredAttempts.delete(attempt.attemptId);
        this.#assistantFrame(session, { type: "start", attemptId: attempt.attemptId,
          time: Number(attempt.startedAt ?? priorStreams.get(attempt.attemptId)?.timestamp ?? Date.now()) });
        const stream = Array.isArray(attempt.stream) ? attempt.stream : [];
        const records = this.#decoder ? this.#decoder(stream) : arrayObjects(stream);
        for (const record of records) this.#assistantFrame(session, { type: "chunk", attemptId: attempt.attemptId, time: record.time, chunk: record.chunk });
        // Native indices count original frames; compacted prefixes can decode to fewer records.
        // Older snapshots without a cursor retain the replay-derived index.
        if (Number.isSafeInteger(attempt.nextIndex) && Number(attempt.nextIndex) >= 0) {
          session.streamIndexes.set(attempt.attemptId, Number(attempt.nextIndex));
        }
      }
      this.#reconcileSource(session);
      // ADR-0020：有界 follow tail 里没有本轮的 `turn/start`，只说明「本轮起点不在这一页」，
      // 不说明 live 清单不完整：live 正文来自 assistantStream 的完整前缀，后续事件按 seq
      // 顺序应用，缺口由 #checkSource 重新核对。以前这里据此把 complete 降成 false，
      // checkpoint 于是不再是基线——Host 丢掉 canonical、手机既不能投影也不能应用 patch，
      // 运行期间的历史就整段消失（现场：长轮次一开头，聊天页只剩本轮 live 卡片）。
      session.source.setAvailability(true, true);
      delete session.followSnapshotPending;
      session.sourceCheckedAt = Date.now();
      if (session.sourceCheck && session.sourceCheck.generation <= session.followGeneration) {
        clearTimeout(session.sourceCheck.timer);
        session.sourceCheck.resolve();
        delete session.sourceCheck;
      }
      session.notifications.resolve("dsh.recovery");
      // 这份 baseline 刚改过 durable 日志，历史树可能变了。去重后没有变化就什么都不发。
      this.#publishCapabilities(session);
      return;
    }
    if (frame.type === "event") {
      const event = object(frame.event);
      this.#applyEvent(session, {
        seq: Number(event.seq),
        time: Number(event.time),
        type: String(event.type),
        data: event.data,
        ...(event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp }),
      });
      return;
    }
    if (frame.type === "assistant-stream") this.#assistantFrame(session, object(frame.frame));
  }
  async #refreshPage(session: WebSession, maxMessages = 2_000, beforeSeq?: number): Promise<void> {
    // Empty Sessions have a valid `-1` cursor. Sending 0 makes the Web
    // controller reject the page because it is past that Session's log.
    const generation = session.followGeneration;
    const throughSeq = session.lastSeq < 0 ? -1 : session.lastSeq;
    const result = await this.#requestSessionEvents({
      address: { kind: "session", sessionId: session.id },
      throughSeq,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      maxMessages: Math.min(2_000, Math.max(1, maxMessages)),
    });
    if (generation !== session.followGeneration || session.closing || this.#sessions.get(this.#publicId(session.id)) !== session) throw new Error("session_source_changed");
    if (!Array.isArray(result.records)) return;
    const events: DshWebLogEvent[] = arrayObjects(result.records).map(record => {
      const event = object(record.event);
      return {
        seq: Number(event.seq),
        time: Number(event.time),
        type: String(event.type),
        data: event.data,
        ...(event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp }),
      };
    }).filter(event => Number.isSafeInteger(event.seq));
    if (events.length === 0) return;
    this.#rememberTools(session, events);
    const pageEntries = this.#toolEntries(session, events);
    const entries = new Map(session.entries.map(entry => [entry.entryId, entry]));
    for (const entry of pageEntries) if (!entries.has(entry.entryId)) entries.set(entry.entryId, entry);
    session.entries = [...entries.values()].sort((left, right) => webEntrySeq(left.entryId) - webEntrySeq(right.entryId));
    session.lastSeq = Math.max(session.lastSeq, ...events.map(event => event.seq));
    session.historyComplete = this.#historyCovered(session);
    this.#reconcileSource(session);
  }

  #historyCovered(session: WebSession): boolean {
    let parent: string | null = null;
    for (const entry of session.entries) {
      if (entry.parentId !== parent) return false;
      parent = entry.entryId;
    }
    return session.lastSeq < 0 ? parent === null : parent === dshWebEntryId(session.id, session.lastSeq);
  }

  async #refreshCatchup(session: WebSession, knownLeafId?: string | null): Promise<void> {
    for (;;) {
      const entries = new Map(session.entries.map(entry => [entry.entryId, entry]));
      let entry = session.entries.at(-1);
      let known = false;
      let beforeSeq: number | undefined;
      while (entry) {
        if (entry.entryId === knownLeafId) known = true;
        if (entry.parentId === null) return;
        const parent = entries.get(entry.parentId);
        if (!parent) {
          // A bounded native window is enough when it already contains the phone's leaf.
          // Internal holes still need repair before the shared selector can prove the path.
          if (entry === session.entries[0] && known) return;
          beforeSeq = webEntrySeq(entry.entryId);
          break;
        }
        entry = parent;
      }
      const count = session.entries.length;
      await this.#refreshPage(session, HISTORY_PAGE_MESSAGES, beforeSeq);
      if (session.historyComplete || session.entries.length === 0) return;
      if (session.entries.length <= count) throw new Error("DeepSeek 历史分页未前进，请重试同步会话");
    }
  }
  #syncSnapshotTurnState(session: WebSession, events: readonly DshWebLogEvent[], cursor: number): void {
    // Reuse the durable stream cursor; an older snapshot cannot rewind execution facts.
    if (cursor < session.lastSeq) return;
    let start: DshWebLogEvent | undefined;
    let boundarySeen = false;
    for (const event of events) {
      if (event.type === "turn/start") {
        start = event; boundarySeen = true;
        if (session.turnId !== dshWebEntryId(session.id, event.seq)) delete session.currentTurnConfiguration;
        session.turnId = dshWebEntryId(session.id, event.seq);
      } else if (event.type === "turn/end") {
        start = undefined; boundarySeen = true;
        delete session.turnId; delete session.currentTurnConfiguration;
      } else if (event.type === "request/header") this.#requestConfiguration(session, event.data);
    }
    // A bounded reconnect tail may begin in the middle of an existing turn and
    // contain no boundary. Preserve the live bit in that case.
    if (!boundarySeen) return;
    if (start === undefined) {
      session.running = false;
      delete session.turnId;
      delete session.turnStartedAt;
      return;
    }
    session.running = true;
    session.turnId = dshWebEntryId(session.id, start.seq);
    session.turnStartedAt = start.time;
  }
  #requestConfiguration(session: WebSession, raw: unknown): void {
    if (!session.turnId) return;
    const header = object(object(raw).header), config = object(header.config);
    if (typeof config.provider !== "string" || !config.provider || typeof config.model !== "string" || !config.model) return;
    // A sequenced native request header belongs to the preceding turn/start. lastUsed in
    // a standalone projection can still describe the previous turn and is not sufficient.
    session.currentTurnConfiguration = { turnId: session.turnId,
      model: this.#modelInfo(session.modelCatalog, config.provider, config.model),
      thinkingLevel: object(header.adapterDefaults).reasoningEffort === true || typeof config.reasoningEffort !== "string"
        ? null : config.reasoningEffort || null };
  }
  #rememberTools(session: WebSession, events: readonly { type: string; data: unknown }[]): void {
    for (const event of events) {
      if (event.type !== "tool/call") continue;
      const data = object(event.data);
      const callId = typeof data.callId === "string" ? data.callId : undefined;
      const name = typeof data.name === "string" && data.name.length > 0 ? data.name : undefined;
      if (callId && name) session.tools.set(callId, name);
    }
  }
  #applyEvent(session: WebSession, event: DshWebLogEvent): void {
    session.source.transaction(() => {
      this.#applyNativeEvent(session, event);
      this.#reconcileSource(session);
    });
  }
  #applyNativeEvent(session: WebSession, event: DshWebLogEvent): void {
    if (!Number.isSafeInteger(event.seq) || event.seq <= session.lastSeq) return;
    if (session.lastSeq >= 0 && event.seq !== session.lastSeq + 1) {
      session.source.setAvailability(false, false);
      session.sourceCheckedAt = 0;
      void this.#checkSource(session).catch(error => this.#report(textOf(error), this.#publicId(session.id)));
      return;
    }
    if (session.lastSeq === -1 && event.seq === 0) session.source.setAvailability(true, !session.running);
    session.lastSeq = event.seq;
    this.#activityEvent(session, event);
    this.#permissionEvent(session, event);
    const data = object(event.data);
    if (event.type === "tool/call") {
      const toolCallId = String(data.callId ?? dshWebEntryId(session.id, event.seq));
      const toolName = typeof data.name === "string" && data.name.length > 0 ? data.name : "tool";
      session.tools.set(toolCallId, toolName);
      let args: unknown = data.arguments ?? {};
      if (typeof args === "string") {
        try { args = JSON.parse(args) as unknown; } catch { /* Preserve malformed tool JSON as text. */ }
      }
      this.#emit(session, { type: "tool.started", toolCallId, toolName, arguments: args });
    }
    const existing = dshWebMessage(session.id, event, session.tools);
    const entry = this.#toolEntries(session, [event])[0];
    if (entry) { session.entries.push(entry); session.preparer.invalidate(); }
    if (entry && (event.type === "assistant/message" || event.type === "tool/result")) {
      const raw = event.type === "assistant/message" ? data.message : object(data.message);
      if (typeof object(raw).id === "string") session.persistedMappings.set(String(object(raw).id), entry.entryId);
    }
    if (event.type === "user/message" && dshWebIsUserMessage(data)) {
      const source = object(data.source);
      const requestId = typeof source.rpcId === "string" ? source.rpcId : undefined;
      if (requestId) {
        const prior = session.messages.get(requestId);
        if (prior && entry?.entryId !== undefined) { prior.entryId = entry.entryId; prior.status = "success"; }
        if (entry?.entryId) session.persistedMappings.set(requestId, entry.entryId);
        const queued = session.queue.get(requestId);
        if (queued) {
          session.queue.delete(requestId);
          this.#emit(session, { type: "message.queued", queueId: requestId, text: queued.text, delivery: queued.delivery, state: "delivered" });
        }
      }
      if (existing) this.#emit(session, { type: "message.started", message: existing });
    }
    if (event.type === "assistant/message" && entry && session.turnId) session.fileChangeAnchor = entry.entryId;
    if (event.type === "turn/start") {
      delete session.fileChangeAnchor;
      delete session.currentTurnConfiguration;
      session.running = true;
      if (typeof session.agentPreset === "string" && session.agentPreset.length > 0 && event.seq > session.agentPresetSelectableSeq) {
        session.agentPresetSelectable = false;
        session.agentPresetSelectableSeq = event.seq;
      }
      session.turnId = dshWebEntryId(session.id, event.seq);
      session.turnStartedAt = event.time;
      session.source.setAvailability(true, true);
      this.#emit(session, { type: "turn.started", turnId: session.turnId, startedAt: event.time, ...(typeof data.turn === "number" ? { turnIndex: data.turn } : {}) });
      this.#publishCapabilities(session);
    }
    if (event.type === "request/header") this.#requestConfiguration(session, data);
    if (event.type === "tool/result" && !isDshSurfaceReplacement(event)) {
      const message = existing;
      const toolCallId = message?.toolCallId ?? String(object(data.message).toolCallId ?? dshWebEntryId(session.id, event.seq));
      const toolName = session.tools.get(toolCallId) ?? "tool";
      this.#emit(session, { type: "tool.finished", toolCallId, toolName, result: message?.content ?? data.message ?? null, isError: message?.isError === true });
      session.tools.delete(toolCallId);
    }
    if (event.type === "turn/end") {
      session.running = false;
      delete session.currentTurnConfiguration;
      const turnId = session.turnId ?? dshWebEntryId(session.id, event.seq);
      const startedAt = session.turnStartedAt ?? event.time;
      const persistedMessages = [...session.persistedMappings.entries()].map(([messageId, entryId]) => ({ messageId, entryId }));
      // Keep unresolved attempt identities through turn end; the canonical event can arrive later.
      delete session.turnId;
      delete session.turnStartedAt;
      session.source.setAvailability(true, true);
      const reason = object(data.reason).kind;
      const outcome = reason === "completed" ? "completed" : reason === "error" ? "failed"
        : reason === "cancelled" || reason === "aborted" ? "cancelled" : "unknown";
      this.#emit(session, { type: "turn.finished", turnId, startedAt, durationMs: Math.max(0, event.time - startedAt), outcome, ...(session.fileChangeAnchor ? { persistedMessageId: session.fileChangeAnchor } : {}), ...(typeof data.turn === "number" ? { turnIndex: data.turn } : {}), ...(persistedMessages.length ? { persistedMessages } : {}) });
      this.#publishCapabilities(session);
    }
    if (existing) this.#emit(session, { type: "message.finished", message: existing });
    this.#publishMetadata(session);
  }
  #assistantFrame(session: WebSession, frame: Obj): void {
    session.source.transaction(() => {
      this.#applyAssistantFrame(session, frame);
      if (frame.type === "end") this.#reconcileSource(session);
    });
  }
  #applyAssistantFrame(session: WebSession, frame: Obj): void {
    const attempt = String(frame.attemptId ?? "assistant");
    if (session.retiredAttempts.has(attempt)) return;
    if (frame.type === "start") {
      if (session.streamMessages.has(attempt)) return;
      const message: ChatMessage = { messageId: attempt, role: "assistant", content: [], timestamp: Number(frame.time ?? Date.now()) };
      session.streamMessages.set(attempt, message);
      session.streamIndexes.set(attempt, 0);
      this.#emit(session, { type: "message.started", message }); return;
    }
    if (frame.type === "chunk") {
      const expected = session.streamIndexes.get(attempt) ?? 0;
      if (typeof frame.index === "number" && frame.index < expected) return;
      if (typeof frame.index === "number" && frame.index !== expected) {
        const live = session.source.snapshot().live;
        session.source.replaceLive({ ...live, complete: false, messages: live.messages.map(item => item.message.messageId === attempt ? { ...item, contentComplete: false } : item) });
        session.sourceCheckedAt = 0;
        void this.#checkSource(session).catch(error => this.#report(textOf(error), this.#publicId(session.id)));
        return;
      }
      session.streamIndexes.set(attempt, typeof frame.index === "number" ? frame.index + 1 : expected + 1);
      let message = session.streamMessages.get(attempt);
      if (!message) {
        message = { messageId: attempt, role: "assistant", content: [], timestamp: Number(frame.time ?? Date.now()) };
        session.streamMessages.set(attempt, message);
        session.source.upsertMessage({ message, finished: false, contentComplete: false });
      }
      let chunk = object(frame.chunk);
      if (chunk.type === "chunk" && chunk.chunk !== undefined) chunk = object(chunk.chunk);
      if (this.#decoder && (chunk.type === "text-chunks" || chunk.type === "reasoning-chunks" || chunk.type === "tool-call-chunks")) {
        chunk = object(this.#decoder([frame.chunk])[0]?.chunk);
      }
      const media = chunk.type === "block-end" ? dshMediaContent(chunk.block) : undefined;
      if (media) {
        message.content.push(media);
        session.source.upsertMessage({ message: this.#toolProducer(session).message(message), finished: false,
          contentComplete: session.source.snapshot().live.messages.find(item => item.message.messageId === attempt)?.contentComplete ?? false });
        return;
      }
      const text = chunk.type === "text-delta" || chunk.type === "reasoning-delta"
        ? String(chunk.text ?? "") : chunk.type === "tool-call-delta" ? String(chunk.argumentsDelta ?? "") : "";
      if (!text && chunk.type !== "tool-call-delta") return;
      const contentType = frame.reasoning === true || chunk.type === "reasoning-delta" ? "thinking" : chunk.type === "tool-call-delta" ? "tool_call" : "text";
      const previous = message.content.at(-1);
      // Stream chunks are fragments of one block; the phone renders each block separately.
      if ((contentType === "text" || contentType === "thinking") && previous?.type === contentType) previous.text += text;
      else if (contentType === "thinking") message.content.push({ type: "thinking", text });
      else if (contentType === "tool_call") {
        const toolCallId = String(chunk.id ?? attempt);
        const block = message.content.find(block => block.type === "tool_call" && block.toolCallId === toolCallId);
        if (block?.type === "tool_call") {
          if (typeof chunk.name !== "string" || !chunk.name.trim() || chunk.name === block.toolName) return;
          block.toolName = chunk.name;
          if (block.summary) block.summary = { ...block.summary, toolName: chunk.name };
        } else {
          // Complete arguments arrive in the native tool/call event; partial JSON is never a shared message body.
          const projected = this.#toolProducer(session).message({ ...message, content: [{ type: "tool_call", toolCallId, toolName: String(chunk.name ?? "tool") }] });
          message.content.push(...projected.content);
        }
      }
      else message.content.push({ type: "text", text });
      session.source.upsertMessage({ message: this.#toolProducer(session).message(message), finished: false, contentComplete: session.source.snapshot().live.messages.find(item => item.message.messageId === attempt)?.contentComplete ?? false });
      return;
    }
    if (frame.type === "end") {
      session.retiredAttempts.add(attempt);
      if (session.retiredAttempts.size > 256) session.retiredAttempts.delete(session.retiredAttempts.values().next().value!);
      const message = session.streamMessages.get(attempt);
      if (message) session.source.upsertMessage({ message, finished: true,
        contentComplete: session.source.snapshot().live.messages.find(item => item.message.messageId === attempt)?.contentComplete ?? false });
      const outcome = object(frame.outcome);
      if (outcome.kind === "committed" && typeof outcome.seq === "number") {
        session.persistedMappings.set(attempt, dshWebEntryId(session.id, outcome.seq));
        // Completion can precede its canonical event. Retain its body until that commit.
      } else {
        session.streamMessages.delete(attempt);
        const live = session.source.snapshot().live;
        session.source.replaceLive({ ...live, messages: live.messages.filter(item => item.message.messageId !== attempt) });
      }
    }
  }

  #reconcileSource(session: WebSession): void {
    const mappings = [...session.persistedMappings].map(([messageId, entryId]) => ({ messageId, entryId }));
    // 只加载了尾部若干条目时，最旧条目的父条目就是原生历史的已验证边界：显示投影据此
    // 把「更旧的还没读进来」和「这条分支真的缺父」区分开。
    session.source.setHistoryBoundary(session.entries[0]?.parentId ?? null);
    session.source.reconcile(session.entries, session.entries.at(-1)?.entryId ?? null, mappings);
    const ids = new Set(session.entries.map(entry => entry.entryId));
    for (const [id, entryId] of session.persistedMappings) if (ids.has(entryId)) {
      session.streamMessages.delete(id);
      session.streamIndexes.delete(id);
      session.persistedMappings.delete(id);
    }
  }

  #checkSource(session: WebSession): Promise<void> {
    if (session.sourceCheck) return session.sourceCheck.promise;
    if (session.sourceCheckedAt > 0 && Date.now() - session.sourceCheckedAt < 15_000) return Promise.resolve();
    // An open subscription is not proof that recovery is underway. Only its pending opening
    // snapshot can be shared; a gap in an established stream requires a fresh native follow.
    const awaitingSnapshot = session.following && session.followSnapshotPending === true;
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const generation = session.followGeneration + (awaitingSnapshot ? 0 : 1);
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    const timer = setTimeout(() => {
      if (session.sourceCheck?.promise !== promise) return;
      delete session.sourceCheck;
      delete session.followSnapshotPending;
      session.source.setAvailability(false, false);
      reject(new Error("DeepSeek 当前会话状态恢复超时"));
    }, 15_000);
    timer.unref();
    session.sourceCheck = { promise, resolve, reject, timer, generation };
    // Reopening the native follow atomically captures current history and assistant prefix.
    if (!awaitingSnapshot) {
      session.unsubscribe();
      this.#followSession(session);
    }
    return promise;
  }

  async #resyncAll(): Promise<void> {
    this.#legacySessionPage = false;
    this.#discovery.titles.reconnect();
    for (const session of this.#sessions.values()) {
      session.unsubscribe(); session.following = false;
      delete session.followSnapshotPending;
      ++session.followGeneration;
      session.source.setAvailability(false, false);
      session.sourceCheckedAt = 0;
      ++session.skillsGeneration; ++session.modelGeneration; ++session.permissionGeneration; ++session.agentPresetGeneration;
      // Keep a pending source check, but reopen its follow only after discovery
      // verifies native membership and the fresh archive baseline (ADR-0020).
      session.notifications.upsert({ code: "dsh.recovery", occurrenceId: "follow", scope: {}, severity: "info", lifecycle: "condition", message: `${this.#flavor.product} 已重连，会话流正在恢复` });
    }
    await this.#discovery.reconnect();
  }
  #metadata(session: WebSession): RuntimeMetadata {
    const selection = this.#selection(session);
    return { runtimeId: this.#publicId(session.id), sessionId: this.#publicId(session.id), name: this.#flavor.runtimeName, ...(session.title === undefined ? {} : { sessionName: session.title }), cwd: session.cwd, hostname: localHostname(), status: session.running ? "running" : "idle", sessionGraphSync: true, ...this.#permissionMetadata(session), ...(dshPermissions(session.permissionProfile, session.permissionSandbox, session.permissionApproval) ? { permissions: dshPermissions(session.permissionProfile, session.permissionSandbox, session.permissionApproval) } : {}), sessionLeafId: session.entries.at(-1)?.entryId ?? null, ...(selection === undefined ? {} : { model: this.#modelInfo(session.modelCatalog, selection.provider, selection.model) }), ...(selection?.reasoningEffort === undefined ? {} : { thinkingLevel: selection.reasoningEffort }), ...(session.usage === undefined ? {} : { contextUsage: session.usage }),
      currentTurnConfigurationSupported: true,
      currentTurnConfiguration: session.running ? session.currentTurnConfiguration ?? null : null,
      modelSelection: { ...(selection === undefined ? {} : { model: wire({ provider: selection.provider, model: selection.model }) }),
        ...(selection?.reasoningEffort === undefined ? {} : { thinking: selection.reasoningEffort }) },
    };
  }
  /**
   * 会话自己的模型选择：`modelSelection` 投影的 `next`（DSH 已回落到 `lastUsed`）。
   * 在该投影到达前才退回部署默认值——新会话在首次请求前就是这种状态。
   */
  #selection(session: WebSession): ModelSelection | undefined {
    if (session.selection !== undefined) return session.selection;
    const fallback = object(session.modelCatalog?.default);
    if (typeof fallback.provider !== "string" || !fallback.provider || typeof fallback.model !== "string" || !fallback.model) return undefined;
    return { provider: fallback.provider, model: fallback.model,
      ...(typeof fallback.reasoningEffort === "string" && fallback.reasoningEffort.length > 0 ? { reasoningEffort: fallback.reasoningEffort } : {}) };
  }
  /**
   * 应用 `modelSelection` 投影。它按会话记录「下次请求用的选择」与「上次请求用的选择」，
   * 是显示模型名与思考档位的唯一事实来源；目录里的 `default` 是部署级默认值，不能代替它
   * （同一 Host 上的会话可以各自选过不同模型）。
   */
  #modelSelectionProjection(session: WebSession, raw: unknown): void {
    const baseline = object(raw); const seq = baseline.asOfSeq;
    const view = object(object(baseline.values).modelSelection);
    const chosen = view.next ?? view.lastUsed;
    if (!Number.isSafeInteger(seq) || Number(seq) < session.selectionSeq) return;
    const value = object(chosen);
    if (typeof value.provider !== "string" || !value.provider || typeof value.model !== "string" || !value.model) return;
    const next: ModelSelection = { provider: value.provider, model: value.model,
      ...(typeof value.reasoningEffort === "string" && value.reasoningEffort.length > 0 ? { reasoningEffort: value.reasoningEffort } : {}) };
    const previous = this.#selection(session);
    session.selectionSeq = Number(seq);
    session.selection = next;
    this.#confirmPendingConfiguration(session);
    if (previous !== undefined && previous.provider === next.provider && previous.model === next.model
      && previous.reasoningEffort === next.reasoningEffort) return;
    this.#publishMetadata(session);
    // 思考档位选项来自当前模型的推理能力，换模型后命令清单也要跟着换。
    if (previous?.provider !== next.provider || previous?.model !== next.model) this.#publishCapabilities(session);
  }
  /** 应用 `session/selectModel` 的返回值：它在投影之前就返回规范化选择。 */
  #applySelection(session: WebSession, raw: unknown): void {
    const value = object(raw);
    if (typeof value.provider !== "string" || !value.provider || typeof value.model !== "string" || !value.model) return;
    const next: ModelSelection = { provider: value.provider, model: value.model,
      ...(typeof value.reasoningEffort === "string" && value.reasoningEffort.length > 0 ? { reasoningEffort: value.reasoningEffort } : {}) };
    const previous = this.#selection(session);
    session.selection = next;
    this.#confirmPendingConfiguration(session);
    this.#publishMetadata(session);
    if (previous?.provider !== next.provider || previous?.model !== next.model) this.#publishCapabilities(session);
  }
  #effectiveAgentPreset(session: WebSession): string | undefined {
    return typeof session.agentPreset === "string" && session.agentPreset.length > 0 ? session.agentPreset
      : typeof session.agentPresetComposed === "string" && session.agentPresetComposed.length > 0 ? session.agentPresetComposed : undefined;
  }
  #agentPresetProjection(session: WebSession, raw: unknown): void {
    const baseline = object(raw);
    const seq = baseline.asOfSeq;
    if (!Number.isSafeInteger(seq)) return;
    const values = object(baseline.values);
    const previous = this.#effectiveAgentPreset(session);
    const hadPreset = session.agentPreset !== undefined || session.agentPresetComposed !== undefined;
    let changed = false;
    if ("agentPreset" in values && Number(seq) >= session.agentPresetSeq) {
      const value = values.agentPreset;
      if (typeof value === "string" && value.trim().length > 0) {
        const trimmed = value.trim();
        session.agentPresetSeq = Number(seq);
        if (session.agentPreset !== trimmed) { session.agentPreset = trimmed; changed = true; }
      } else if (value === null) {
        session.agentPresetSeq = Number(seq);
        if (session.agentPreset !== null) { session.agentPreset = null; changed = true; }
      }
    }
    if ("agentPresetSelectable" in values && typeof values.agentPresetSelectable === "boolean" && Number(seq) >= session.agentPresetSelectableSeq) {
      session.agentPresetSelectableSeq = Number(seq);
      if (session.agentPresetSelectable !== values.agentPresetSelectable) {
        session.agentPresetSelectable = values.agentPresetSelectable;
        changed = true;
      }
    }
    this.#confirmPendingConfiguration(session);
    if (!changed) return;
    const next = this.#effectiveAgentPreset(session);
    if (hadPreset && next !== undefined && next !== previous) void this.#loadSkills(session);
    this.#publishMetadata(session);
    this.#publishCapabilities(session);
  }
  #permissionMetadata(session: WebSession): Pick<RuntimeMetadata, "permissionManagement"> {
    const presetOptions = dshAgentPresetOptions(this.#agentPresets) ?? [];
    const currentPreset = this.#effectiveAgentPreset(session);
    const presetDisplay = dshAgentPresetDisplay(this.#agentPresets, currentPreset);
    const management = dshPermissionManagement(
      dshPermissions(session.permissionProfile, session.permissionSandbox, session.permissionApproval),
      session.permissionOptions ?? [],
      session.permissionBusy || session.configurationUnconfirmed !== undefined,
      presetOptions.length > 0 || currentPreset !== undefined ? {
        options: presetOptions,
        ...(currentPreset === undefined ? {} : { currentValue: currentPreset }),
        ...(presetDisplay?.label === undefined ? {} : { currentLabel: presetDisplay.label }),
        ...(presetDisplay?.description === undefined ? {} : { currentDescription: presetDisplay.description }),
        ...(session.agentPresetSelectable === undefined ? {} : { selectable: session.agentPresetSelectable }),
        running: session.running,
      } : undefined,
    );
    return management ? { permissionManagement: management } : {};
  }
  #confirmPendingConfiguration(session: WebSession): void {
    const pending = session.configurationUnconfirmed; if (!pending) return;
    const selected = this.#selection(session);
    if ((pending.permission === undefined || pending.permission === session.permissionProfile)
      && (pending.agentPreset === undefined || pending.agentPreset === this.#effectiveAgentPreset(session))
      && (pending.model === undefined || pending.model === JSON.stringify([selected?.provider, selected?.model]))
      && (pending.thinking === undefined || pending.thinking === selected?.reasoningEffort)) delete session.configurationUnconfirmed;
  }
  #titleProjection(id: string, raw: unknown, complete = false): void {
    this.#discovery.titleProjection(id, raw, complete);
    const session = this.#sessions.get(this.#publicId(id));
    const title = this.#discovery.titles.read(id, {});
    if (!session || title === undefined) return;
    // Sequenced null is an explicit native clear; only missing means unknown.
    const nextTitle = title === null ? "" : title.trim().slice(0, 256);
    if (session.title === nextTitle) return;
    session.title = nextTitle;
    this.#publishMetadata(session);
  }
  #permissionProjection(session: WebSession, raw: unknown): void {
    const baseline = object(raw); const seq = baseline.asOfSeq;
    const profile = object(object(baseline.values).permissions).currentValue;
    if (!Number.isSafeInteger(seq) || Number(seq) < session.permissionSeq || typeof profile !== "string") return;
    session.permissionSeq = Number(seq); session.permissionProfile = profile;
    this.#confirmPendingConfiguration(session);
    this.#publishMetadata(session);
    this.#publishCapabilities(session);
  }

  /** Only native lifecycle/progress facts settle retry or compaction; ordinary idle never does. */
  #activityEvent(session: WebSession, event: DshWebLogEvent, publish = true, owner?: { turnId: string | undefined }): void {
    if (event.seq <= session.activitySeq) return;
    const data = object(event.data);
    const turnId = owner === undefined ? session.turnId : owner.turnId;
    const turn = turnId === undefined ? {} : { turnId };
    let changed = false;
    if (event.type === "llm/retry" || event.type === "llm/retry-started") {
      session.activity.retry = { phase: "running", ...turn,
        ...(Number.isSafeInteger(data.retry) && Number(data.retry) >= 0 ? { attempt: Number(data.retry) } : {}) };
      changed = true;
    } else if (event.type === "assistant/message" && typeof session.activity.retry === "object" && session.activity.retry.phase === "running") {
      session.activity.retry = { ...session.activity.retry, phase: "idle" };
      changed = true;
    } else if (event.type === "turn/end" && typeof session.activity.retry === "object" && session.activity.retry.phase === "running") {
      session.activity.retry = { ...session.activity.retry, phase: object(data.reason).kind === "error" ? "failed" : "idle" };
      changed = true;
    } else if (event.type === "compaction/start" && typeof data.compactionId === "string") {
      session.compactionId = data.compactionId;
      session.activity.compaction = { phase: "running", ...(data.turn === null ? {} : turn) };
      changed = true;
    } else if (event.type === "compaction/end" && typeof data.compactionId === "string"
      && (session.compactionId === undefined || session.compactionId === data.compactionId)) {
      session.compactionId = data.compactionId;
      session.activity.compaction = { phase: typeof data.error === "string" ? "failed" : "idle", ...(data.turn === null ? {} : turn) };
      changed = true;
    }
    if (!changed) return;
    session.activitySeq = event.seq;
    if (publish) this.#emit(session, structuredClone(session.activity));
  }

  /** Project human submissions from every frontend; native context remains in DSH's inbox. */
  #deliveryProjection(session: WebSession, raw: unknown): boolean {
    const baseline = object(raw); const seq = baseline.asOfSeq;
    const inbox = object(object(baseline.values).inbox);
    if (!Number.isSafeInteger(seq) || Number(seq) < session.deliverySeq
      || !Array.isArray(inbox["next-turn"]) || !Array.isArray(inbox["next-step"])) return false;
    const items: AgentDeliveryItem[] = [];
    const nativeQueue: WebSession["queue"] = new Map();
    let complete = true;
    for (const [target, delivery] of [["next-turn", "followUp"], ["next-step", "steer"]] as const) {
      for (const value of inbox[target] as unknown[]) {
        const message = object(value);
        if (!dshWebIsUserMessage(message)) continue;
        const source = object(message.source);
        const id = typeof source.rpcId === "string" ? source.rpcId : message.id;
        if (typeof id !== "string" || id.length === 0 || id.length > 256 || typeof message.id !== "string") { complete = false; continue; }
        if (items.length >= 256) { complete = false; break; }
        const text = arrayObjects(message.content).filter(block => block.type === "text" && typeof block.text === "string")
          .map(block => String(block.text)).join("\n") || "非文本消息";
        if (text.length > 4_096) complete = false;
        const item: AgentDeliveryItem = { queueId: id, text: text.slice(0, 4_096), delivery, state: "accepted" };
        items.push(item);
        // Keep the native occurrence id for the existing cancellation command.
        nativeQueue.set(id, { itemId: message.id, text: item.text, delivery });
      }
    }
    if (complete) {
      // In-flight calls have not been admitted yet; their receipts remain device operations.
      const submitting = [...session.queue].filter(([id]) => ["pending", "unconfirmed"].includes(session.messages.get(id)?.status ?? ""));
      session.queue = new Map([...submitting, ...nativeQueue]);
    } else for (const [id, item] of nativeQueue) session.queue.set(id, item);
    session.deliverySeq = Number(seq);
    for (const [id, queued] of session.queue) if (session.messages.get(id)?.status === "unconfirmed" && !items.some(item => item.queueId === id))
      items.push({ queueId: id, text: queued.text.slice(0, 4096), delivery: queued.delivery, state: "unconfirmed" });
    this.#emit(session, { type: "delivery.snapshot", items: items.slice(0, 256), complete: complete && items.length <= 256 });
    return true;
  }

  async #loadDelivery(session: WebSession): Promise<void> {
    const generation = ++session.deliveryGeneration;
    const followGeneration = session.followGeneration;
    try {
      const baseline = await this.#client.request("session/projections", { request: { sessionId: session.id } });
      if (generation !== session.deliveryGeneration || followGeneration !== session.followGeneration
        || this.#sessions.get(this.#publicId(session.id)) !== session || session.closing) return;
      this.#deliveryProjection(session, baseline);
    } catch {
      // No native baseline means no complete inventory; preserve the last known queue.
    }
  }
  #permissionEvent(session: WebSession, event: DshWebLogEvent): void {
    const data = object(event.data);
    if (event.type === "session/title") {
      this.#titleProjection(session.id, { asOfSeq: event.seq, values: { title: data.title } });
      return;
    }
    if (event.type === "agent-preset/selected") {
      const preset = typeof data.agentPreset === "string" && data.agentPreset.trim().length > 0 ? data.agentPreset.trim() : undefined;
      if (!preset || event.seq <= session.agentPresetSeq) return;
      const previous = this.#effectiveAgentPreset(session);
      const hadPreset = session.agentPreset !== undefined || session.agentPresetComposed !== undefined;
      session.agentPresetSeq = event.seq;
      session.agentPreset = preset;
      this.#confirmPendingConfiguration(session);
      if (hadPreset && previous !== preset) void this.#loadSkills(session);
      this.#publishMetadata(session);
      this.#publishCapabilities(session);
      return;
    }
    if (event.type === "turn/start" && typeof session.agentPreset === "string" && session.agentPreset.length > 0 && event.seq > session.agentPresetSelectableSeq) {
      session.agentPresetSelectable = false;
      session.agentPresetSelectableSeq = event.seq;
      this.#publishMetadata(session);
      this.#publishCapabilities(session);
      return;
    }
    if (event.type === "workspace-root/change") {
      if (typeof data.cwd === "string" && data.cwd.length > 0 && session.cwd !== data.cwd) {
        session.cwd = data.cwd;
        this.#publishMetadata(session);
      }
      return;
    }
    if (event.type === "sandbox/mode" && event.seq > session.permissionSandboxSeq && ["read-only", "workspace-write", "danger-full-access"].includes(String(data.mode))) {
      session.permissionSandbox = String(data.mode); session.permissionSandboxSeq = event.seq;
    } else if (event.type === "approval/policy" && event.seq > session.permissionApprovalSeq && ["ask", "never"].includes(String(data.policy))) {
      session.permissionApproval = String(data.policy); session.permissionApprovalSeq = event.seq;
    }
    else return;
    this.#publishMetadata(session);
  }
  async #listAgentPresets(): Promise<DshAgentPresetView[]> {
    try {
      const raw = await this.#client.request("agentPresets/list", {});
      const presets = parseDshAgentPresets(raw);
      this.#agentPresets = presets;
      return presets;
    } catch (error) {
      if (isAgentPresetsUnavailable(error)) {
        this.#agentPresets = [];
        return [];
      }
      throw error;
    }
  }
  async #loadAgentPresets(session: WebSession): Promise<void> {
    const generation = ++session.agentPresetGeneration;
    try {
      const presets = await this.#listAgentPresets();
      if (session.closing || generation !== session.agentPresetGeneration || this.#sessions.get(this.#publicId(session.id)) !== session) return;
      if (presets.length > 0) {
        const baseline = await this.#client.request("session/projections", { request: { sessionId: session.id } });
        if (session.closing || generation !== session.agentPresetGeneration || this.#sessions.get(this.#publicId(session.id)) !== session) return;
        this.#agentPresetProjection(session, baseline);
        if (session.agentPreset === null || session.agentPreset === undefined) {
          try {
            const composed = await this.#client.request("agentPresets/composed", { agentId: session.id });
            if (!session.closing && generation === session.agentPresetGeneration && this.#sessions.get(this.#publicId(session.id)) === session) {
              session.agentPresetComposed = typeof composed === "string" && composed.trim().length > 0 ? composed.trim() : null;
            }
          } catch (error) {
            if (!isAgentPresetsUnavailable(error) && !isAgentLookupNotFound(error)) throw error;
          }
        }
      }
      this.#publishMetadata(session);
      this.#publishCapabilities(session);
      session.notifications.resolve("dsh.agent-presets");
    } catch (error) {
      if (!session.closing && generation === session.agentPresetGeneration && this.#sessions.get(this.#publicId(session.id)) === session) {
        this.#report(`无法刷新 ${this.#flavor.product} 会话模式：${textOf(error)}`, this.#publicId(session.id), "dsh.agent-presets");
      }
    }
  }
  async #loadPermissions(session: WebSession): Promise<void> {
    const generation = ++session.permissionGeneration;
    try {
      const catalog = await this.#client.request("permissionPresets/catalog", {});
      if (session.closing || generation !== session.permissionGeneration) return;
      const options = dshPermissionOptions(catalog);
      const baseline = await this.#client.request("session/projections", { request: { sessionId: session.id } });
      if (session.closing || generation !== session.permissionGeneration) return;
      session.permissionOptions = options;
      this.#permissionProjection(session, baseline);
      this.#deliveryProjection(session, baseline);
      this.#publishCapabilities(session);
      session.notifications.resolve("dsh.permissions");
    } catch (error) {
      if (!session.closing && generation === session.permissionGeneration && session.permissionProfile) this.#report(`无法刷新 DeepSeek 权限配置：${textOf(error)}`, this.#publicId(session.id), "dsh.permissions");
      // Deployments without native presets retain computer-side management.
    }
  }
  async #loadSkills(session: WebSession): Promise<void> {
    const generation = ++session.skillsGeneration;
    try {
      const value = object(await this.#client.request("skills/list", { request: { sessionId: session.id } }));
      if (generation !== session.skillsGeneration || this.#sessions.get(this.#publicId(session.id)) !== session) return;
      session.skills = arrayObjects(value.skills).flatMap(skill => typeof skill.name === "string" && /^[^\s/]+$/u.test(skill.name)
        ? [{ name: skill.name, description: typeof skill.description === "string" ? skill.description : `DeepSeek skill /${skill.name}` }] : []);
      if (this.#sessions.has(this.#publicId(session.id))) this.#publishCapabilities(session);
      session.notifications.resolve("dsh.skills");
    } catch (error) { if (generation === session.skillsGeneration && this.#sessions.get(this.#publicId(session.id)) === session) this.#report(`无法读取 ${this.#flavor.product} skills：${textOf(error)}`, this.#publicId(session.id), "dsh.skills"); }
  }
  async #loadModelCatalog(session: WebSession): Promise<void> {
    const generation = ++session.modelGeneration;
    try {
      const catalog = await dshWebModelCatalog(this.#client);
      if (generation !== session.modelGeneration || this.#sessions.get(this.#publicId(session.id)) !== session) return;
      // 目录只提供模型名与可选档位；会话实际选择来自 `modelSelection` 投影，不能在这里覆盖。
      session.modelCatalog = catalog;
      if (this.#sessions.has(this.#publicId(session.id))) { this.#publishMetadata(session); this.#publishCapabilities(session); }
      session.notifications.resolve("dsh.models");
    } catch (error) { if (generation === session.modelGeneration && this.#sessions.get(this.#publicId(session.id)) === session) this.#report(`无法读取 ${this.#flavor.product} 模型目录：${textOf(error)}`, this.#publicId(session.id), "dsh.models"); }
  }
  async sessionConfiguration(_cwd?: string, mode?: "session-only"): Promise<SessionConfigurationCatalog> {
    const [catalog, permissionCatalog, presets] = await Promise.all([
      this.#prepareModelCatalog(mode !== "session-only"),
      this.#client.request("permissionPresets/catalog", {}),
      this.#listAgentPresets(),
    ]);
    const permissions = dshPermissionOptions(permissionCatalog) ?? [];
    const presetOptions = dshAgentPresetOptions(presets) ?? [];
    const defaultPreset = dshDefaultAgentPreset(presets);
    const defaultPermissions: Record<string, string> = {
      ...(defaultPreset !== undefined && presetOptions.some(item => item.value === defaultPreset)
        ? { [DSH_AGENT_PRESET_SETTING]: defaultPreset } : {}),
    };
    const fallback = object(catalog.default);
    const modelValue = typeof fallback.provider === "string" && typeof fallback.model === "string"
      ? JSON.stringify({ provider: fallback.provider, model: fallback.model }) : undefined;
    const models = arrayObjects(catalog.groups).flatMap(group => {
      const provider = typeof group.id === "string" ? group.id : String(group.provider ?? "");
      return arrayObjects(group.models).flatMap(model => {
        const id = typeof model.id === "string" ? model.id : model.model;
        if (!provider || typeof id !== "string") return [];
        return [{ value: JSON.stringify({ provider, model: id }), label: `${String(group.name ?? provider)} / ${String(model.name ?? id)}`,
          thinking: arrayObjects(object(model.reasoning).efforts).flatMap(effort => typeof effort.id === "string"
            ? [{ value: effort.id, label: String(effort.name ?? effort.id) }] : []) }];
      });
    });
    return { binding: createHash("sha256").update(JSON.stringify(catalog.groups ?? [])).digest("hex"),
      defaults: {
        ...(modelValue === undefined ? {} : { model: modelValue }),
        ...(typeof fallback.reasoningEffort === "string" ? { thinking: fallback.reasoningEffort } : {}),
        ...(Object.keys(defaultPermissions).length ? { permissions: defaultPermissions } : {}),
      },
      models,
      permissions: [
        ...(presetOptions.length ? [{ id: DSH_AGENT_PRESET_SETTING, label: "会话模式",
          ...(defaultPreset === undefined ? {} : { currentValue: defaultPreset }),
          options: presetOptions }] : []),
        ...(permissions.length ? [{ id: "permission-preset", label: "权限预设", options: permissions }] : []),
      ] };
  }

  #modelInfo(catalog: Obj | undefined, provider: string, id: string): RuntimeMetadata["model"] | undefined {
    for (const group of arrayObjects(catalog?.groups)) {
      const groupId = typeof group.id === "string" ? group.id : typeof group.provider === "string" ? group.provider : "";
      if (groupId !== provider) continue;
      const model = arrayObjects(group.models).find(item => item.id === id || item.model === id);
      if (model) return { provider, id, ...(typeof model.name === "string" && model.name.length > 0 ? { name: model.name } : {}) };
    }
    return { provider, id };
  }
  #modelChoices(session: WebSession): { value: string; label: string }[] {
    return arrayObjects(session.modelCatalog?.groups).flatMap(group => {
      const provider = typeof group.id === "string" ? group.id : typeof group.provider === "string" ? group.provider : "";
      return arrayObjects(group.models).flatMap(model => {
        const id = typeof model.id === "string" ? model.id : typeof model.model === "string" ? model.model : "";
        if (!provider || !id) return [];
        return [{ value: JSON.stringify({ provider, model: id }), label: `${typeof group.name === "string" ? group.name : provider} / ${typeof model.name === "string" ? model.name : id}` }];
      });
    });
  }
  #thinkingChoices(session: WebSession): { value: string; label: string }[] {
    const selection = this.#selection(session);
    if (!selection) return [];
    for (const group of arrayObjects(session.modelCatalog?.groups)) {
      const provider = typeof group.id === "string" ? group.id : group.provider;
      if (provider !== selection.provider) continue;
      const model = arrayObjects(group.models).find(item => item.id === selection.model || item.model === selection.model);
      if (!model) continue;
      const reasoning = object(model.reasoning);
      return arrayObjects(reasoning.efforts).flatMap(effort => typeof effort.id === "string" ? [{ value: effort.id, label: typeof effort.name === "string" ? effort.name : effort.id }] : []);
    }
    return [];
  }
  #capabilities(session?: WebSession): RuntimeCapabilities {
    const modelChoices = session ? this.#modelChoices(session) : [];
    const thinkingChoices = session ? this.#thinkingChoices(session) : [];
    const presetChoices = session && !session.running && !session.permissionBusy && session.configurationUnconfirmed === undefined && session.agentPresetSelectable !== false
      ? dshAgentPresetOptions(this.#agentPresets) ?? [] : [];
    const builtin = [
      // 历史与分支：DSH 的原生日志是线性的，「跳分支」就是原生 `session/fork`（新会话），
      // 所以这张树只负责让手机看清每一轮和当前位置。
      ...(session && session.entries.length > 0 ? [{ name: "tree", description: "浏览这段会话的历史，并从某一轮创建分支", source: "builtin" as const,
        argument: { kind: "tree" as const, required: true, options: dshWebTreeOptions(session.entries) } }] : []),
      ...(presetChoices.length ? [{ name: "mode", description: "会话模式", source: "builtin" as const, argument: { kind: "select" as const, required: true, options: presetChoices } }] : []),
      ...(session?.permissionOptions?.length && session.permissionProfile ? [{ name: "permission-preset", description: "权限配置", source: "builtin" as const, argument: { kind: "select" as const, required: true, options: session.permissionOptions } }] : []),
      { name: "model", description: `${this.#flavor.product} /model`, source: "builtin" as const, ...(modelChoices.length ? { argument: { kind: "select" as const, required: true, options: modelChoices } } : {}) },
      ...(thinkingChoices.length ? [{ name: "thinking", description: `${this.#flavor.product} /thinking`, source: "builtin" as const, argument: { kind: "select" as const, required: true, options: thinkingChoices } }] : []),
      ...["name", "session", "fork", "clone", "skills", "quit"].map(name => ({ name, description: `${this.#flavor.product} /${name}`, source: "builtin" as const })),
    ];
    const skills = (session?.skills ?? []).map(skill => ({ name: skill.name, description: skill.description, source: "skill" as const }));
    return { commands: [...builtin, ...skills] };
  }
  /**
   * 发布命令词表（含历史树的整张选项表）。同一份内容只发一次：手机每次 `session.sync`
   * 都会重读这份快照，而树会随每条 durable 事件变化——不去重的话每次同步都要重传一整棵树。
   * 新接入的手机由 `announce()` 强制重发，不靠增量。
   */
  #publishCapabilities(session: WebSession, force = false): void {
    const capabilities = this.#capabilities(session);
    const signature = JSON.stringify(capabilities);
    if (!force && signature === session.capabilitiesSignature) return;
    session.capabilitiesSignature = signature;
    this.#emit(session, { type: "runtime.capabilities", capabilities });
  }
  #publishMetadata(session: WebSession, force = false): void {
    if (!this.#sessions.has(this.#publicId(session.id))) return;
    const metadata = this.#metadata(session);
    const signature = JSON.stringify(metadata);
    if (!force && signature === session.metadataSignature) { session.notifications.announce(); return; }
    session.metadataSignature = signature;
    this.#emit(session, { type: "runtime.status", status: metadata.status });
    this.#emit(session, { type: "runtime.metadata", metadata });
    this.onMetadataChange?.();
    session.notifications.announce();
  }
  #publishTasks(session: WebSession, force = false): void {
    const tasks = this.#discovery.tasks(session.id, session.tasks);
    const signature = JSON.stringify(tasks);
    if (!force && signature === session.tasksSignature) return;
    session.tasks = tasks; session.tasksSignature = signature;
    this.#emit(session, { type: "execution.tasks", tasks });
  }

  #detachSession(session: WebSession, reason: string): void {
    const producer = this.#toolProducers.get(this.#publicId(session.id));
    this.#toolProducers.delete(this.#publicId(session.id)); void producer?.dispose();
    if (session.closing) return;
    session.closing = true;
    this.#cancelSessionApprovals(session, "owner_closed");
    session.unsubscribe();
    if (session.sourceCheck) { clearTimeout(session.sourceCheck.timer); session.sourceCheck.reject(new Error(reason)); delete session.sourceCheck; }
    this.#sessions.delete(this.#publicId(session.id));
    this.onOffline?.(reason, [this.#metadata(session)]);
  }
  async #ensureWorkspace(cwd: string): Promise<string> {
    const result = object(await this.#client.request("workspace/create", { request: { path: cwd } }));
    const workspace = object(result.workspace) as WorkspaceView;
    if (typeof workspace.workspaceId !== "string" || workspace.workspaceId.length === 0) {
      throw new Error(`${this.#flavor.product} 没有返回工作区 ID`);
    }
    return workspace.workspaceId;
  }
  #emit(session: WebSession, event: RuntimeEvent): void {
    if (event.type !== "command.result" && this.#sessions.get(this.#publicId(session.id)) !== session) return;
    if (event.type === "turn.started" || event.type === "turn.finished") this.onFileChangeEvent?.(this.#publicId(session.id), event);
    event = this.#toolProducer(session).event(event);
    if (!session.source.observe(event)) this.#sink(event, this.#publicId(session.id));
  }
  #report(message: string, runtimeId?: string, code = "dsh.recovery"): void {
    const sessions = runtimeId === undefined ? [...this.#sessions.values()] : [this.#sessions.get(runtimeId)];
    for (const session of sessions) if (session) session.notifications.upsert({ code, occurrenceId: code === "dsh.recovery" ? "follow" : code,
      scope: {}, severity: "warning", lifecycle: "condition", message });
  }
  async stop(): Promise<void> { if (this.#stopping) return this.#stopping; this.#stopping = (async () => { this.#ready = false; clearTimeout(this.#controlRetry); this.#controlUnsubscribe?.(); this.#discovery.stop(); for (const id of this.#approvals.keys()) this.#cancelApproval(id, "owner_closed"); for (const session of this.#sessions.values()) { session.unsubscribe(); if (session.sourceCheck) { clearTimeout(session.sourceCheck.timer); session.sourceCheck.reject(new Error("backend_stopped")); } } this.#sessions.clear(); for (const producer of this.#toolProducers.values()) await producer.dispose(); this.#toolProducers.clear(); this.#running.clear(); this.#detached.clear(); await this.#client.stop(); })(); return this.#stopping; }
}


