import { assertWorkerSelection, resolveWorkerChoice, type WorkerSelection } from "./bot-worker-selection.js";
/** DeepSeek Harness backend: ACP owns execution; the matching persistence API owns history. */
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { ToolActivityProducer, ToolContentReadError, type ToolContentReader, type ToolContentStore } from "@orbis/runtime-bridge";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  NotificationSource,
  RecoverableSessionSource,
  SessionSyncPreparer,
  type AgentSessionSummary, type ChatMessage, type InteractionRequest, type RemoteSessionEntry,
  type RuntimeCapabilities, type RuntimeCommand, type RuntimeEvent, type RuntimeMetadata,
  type SessionConfigurationCatalog, type SessionSourceEpoch,
} from "@orbis/protocol";
import type { AgentActivateTarget, AgentActivateContext, AgentBackend, BackendActivation, CommandDispatch } from "./agent-backend.js";
import { DshAcpClient, DshUnconfirmedError, dshPackageEntry, record, resolveDshCommand, type DshConnection, type DshRequest, type JsonObject } from "./dsh-client.js";
import { dshEntries, dshMediaContent, openDshHistory, type DshHistory } from "./dsh-history.js";
import { DshWebClient, DshWebIncompatibleError, loadDshWebProtocol, type DshWebConnection, type DshWebProtocol, type DshWebTransportDiagnostic } from "./dsh-web-client.js";
import { DSH_DESKTOP_FLAVOR, DshWebRuntime, STREAM_COALESCE_MS, type DshFlavor } from "./dsh-web-runtime.js";
import { ensureDshWebService, findDshWebService, type DshWebService } from "./dsh-web-service.js";
import type { DshStreamDecoder } from "./dsh-web-history.js";
import { applyDshWebProvider } from "./dsh-web-provider.js";
import { localHostname } from "./sessions.js";
import { ActivationError } from "./spawner.js";

type Session = {
  source: RecoverableSessionSource;
  notifications: NotificationSource;
  id: string; cwd: string; createdAt: number; options: JsonObject[]; entries: RemoteSessionEntry[];
  running: boolean; closing: boolean; cancelRequested: boolean; pendingStops: Set<string>; updates: Promise<void>; streamed: Map<string, ChatMessage>;
  tools: Map<string, { name: string; input: unknown }>; lastSeq: number; usage?: RuntimeMetadata["contextUsage"];
  /** 原生 seq → 已投影条目，避免每次 refresh 重建全部对象（ADR-0035 §1/§2）。 */
  entryCache: Map<number, RemoteSessionEntry>;
  /** 分页预处理缓存：翻页只换页，不重算索引与显示投影（ADR-0035 §10）。 */
  preparer: SessionSyncPreparer;
  /** 在飞的整份日志读取（ADR-0035 §11）：并发 sync 共享同一次读，不排队重复读整份日志。 */
  refresh?: Promise<Awaited<ReturnType<DshHistory["read"]>>>;
  messages: Map<string, { fingerprint: string; status: "pending" | "success" | "failure" | "cancelled" | "unconfirmed"; error?: string }>;
};
type Approval = { session: Session; request: DshRequest; interaction: InteractionRequest; timer: NodeJS.Timeout };
const objects = (value: unknown): JsonObject[] => Array.isArray(value) ? value.map(record) : [];
const publicId = (id: string): string => `dsh:${id}`;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
// ACP's provider-default choice can be the empty string; Orbis menu values cannot.
const wireOption = (value: string): string => JSON.stringify(value);

function optionChoices(value: unknown): { value: string; label: string }[] {
  return objects(value).flatMap(item => Array.isArray(item.options) ? optionChoices(item.options)
    : typeof item.value === "string" && typeof item.name === "string" ? [{ value: item.value, label: item.name }] : []);
}

/** Legacy ACP implementation retained for compatibility with existing callers and tests. */
export class DshAcpRuntime implements AgentBackend {
  readonly kind = "dsh" as const;
  #client: DshConnection;
  readonly #history: DshHistory;
  readonly #sessions = new Map<string, Session>();
  readonly #toolProducers = new Map<string, ToolActivityProducer>();
  #toolHostId = "local";
  #toolStore: ToolContentStore | undefined;
  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#toolStore = store; this.#toolHostId = hostId;
    for (const producer of this.#toolProducers.values()) producer.attach(store);
  }
  readonly toolContents: ToolContentReader = {
    read: (owner, request, signal) => {
      const session = this.#sessions.get(request.runtimeId);
      if (!session || session.closing) return Promise.reject(new ToolContentReadError("content_unavailable"));
      return this.#toolProducer(session).read(owner, request, signal);
    }, cancel: async (owner, readId) => { await this.#toolStore?.cancel(owner, readId); },
  };
  #toolProducer(session: Session): ToolActivityProducer {
    const runtimeId = publicId(session.id); let producer = this.#toolProducers.get(runtimeId);
    if (!producer) {
      producer = new ToolActivityProducer({ agent: () => ({ hostId: this.#toolHostId, agentKind: "dsh", sessionId: runtimeId }),
        runtimeId: () => runtimeId, source: () => ({ epoch: session.source.version.epoch,
          ready: this.#ready && this.#sessions.get(runtimeId) === session && !session.closing && session.source.version.ready }),
        ...(this.#toolStore ? { store: this.#toolStore } : {}), native: async (locator, signal) => {
          const log = await this.#history.read(session.id);
          if (signal?.aborted) throw new ToolContentReadError("cancelled");
          if (Buffer.byteLength(JSON.stringify(log), "utf8") > 32 * 1024 * 1024) throw new ToolContentReadError("content_unavailable");
          for (const entry of dshEntries(log)) {
            const message = record(entry.data.message);
            if (locator.part === "result" && message.toolCallId === locator.tool.toolCallId) return { format: "json", value: message };
            if (locator.part === "arguments") for (const block of objects(message.content)) {
              if (block.type === "tool_call" && block.toolCallId === locator.tool.toolCallId) return { format: "json", value: block.arguments };
            }
          }
          return undefined;
        } });
      this.#toolProducers.set(runtimeId, producer);
    }
    return producer;
  }
  readonly #activating = new Map<string, Promise<BackendActivation>>();
  readonly #approvals = new Map<string, Approval>();
  readonly #coalesceMs: number;
  #ready = true;
  #stopping: Promise<void> | undefined;
  #activation: Promise<unknown> = Promise.resolve();
  #sink: (event: RuntimeEvent, runtimeId: string) => void = () => {};
  onMetadataChange: (() => void) | undefined;
  onOffline: ((reason: string, runtimes: RuntimeMetadata[]) => void) | undefined;

  constructor(client: DshConnection, history: DshHistory, options: { coalesceMs?: number } = {}) {
    this.#client = client;
    this.#history = history;
    this.#coalesceMs = Math.max(0, options.coalesceMs ?? 0);
    this.#attachClient(client);
  }

  #attachClient(client: DshConnection): void {
    client.onNotification = (method, params) => this.#notification(method, params);
    client.onRequest = request => this.#permission(request);
    client.onExit = reason => {
      const runtimes = this.directoryEntries();
      this.#ready = false;
      for (const id of this.#approvals.keys()) this.#cancelApproval(id, "disconnected");
      for (const producer of this.#toolProducers.values()) void producer.dispose(); this.#toolProducers.clear();
      this.#sessions.clear();
      this.onOffline?.(reason, runtimes);
    };
  }

  static async create(env?: NodeJS.ProcessEnv): Promise<DshAcpRuntime> {
    const cli = await resolveDshCommand(env);
    const entry = dshPackageEntry(cli);
    if (!entry) throw new Error("无法定位此 DeepSeek 启动器对应的历史协议库，请检查原安装入口");
    const history = await openDshHistory(entry);
    try { return new DshAcpRuntime(await DshAcpClient.create({ cli, ...(env ? { env } : {}) }), history); }
    catch (error) { await history.close(); throw error; }
  }

  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void { this.#sink = sink; }
  assertProviderSwitchReady(): void {
    if (this.#activating.size > 0 || this.#approvals.size > 0 || [...this.#sessions.values()].some(session => session.running || session.closing)) throw new Error("DeepSeek Harness 正在工作或等待审批，请结束任务后切换供应商");
  }
  async reloadProviderConfiguration(env: NodeJS.ProcessEnv): Promise<void> {
    this.assertProviderSwitchReady();
    await this.#client.stop();
    this.#client.onExit?.("供应商已切换，请重新打开会话");
    const client = await DshAcpClient.create({ env });
    this.#client = client;
    this.#attachClient(client);
    this.#ready = true;
  }
  isReady(): boolean { return this.#ready; }
  ownsRuntime(runtimeId: string): boolean { return this.#sessions.has(runtimeId); }
  conversationSource(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined {
    const session = this.#sessions.get(runtimeId);
    return this.#ready && session && !session.closing && publicId(session.id) === sessionId
      ? session.source.published().version : undefined;
  }
  directoryEntries(): RuntimeMetadata[] { return [...this.#sessions.values()].map(session => this.#metadata(session)); }
  hasActiveWork(): Promise<boolean> {
    return Promise.resolve(this.#activating.size > 0 || this.#approvals.size > 0
      || [...this.#sessions.values()].some(session => session.running || session.closing));
  }
  announce(): void {
    for (const session of this.#sessions.values()) session.notifications.announce();
    for (const session of this.#sessions.values()) {
      this.#publishMetadata(session);
      this.#emit(session, { type: "runtime.capabilities", capabilities: this.#capabilities(session) });
      this.#emit(session, { type: "delivery.snapshot", items: [], complete: true });
      this.#emit(session, { type: "execution.activity", retry: "unavailable", compaction: "unavailable" });
      this.#emit(session, { type: "interaction.snapshot", requests: [...this.#approvals.values()].filter(item => item.session === session).map(item => item.interaction) });
    }
  }
  syncNotifications(runtimeId: string): void { this.#sessions.get(runtimeId)?.notifications.announce(); }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    if (archived) return [];
    const result = new Map<string, AgentSessionSummary>();
    const headers = new Map((await this.#history.list()).map(header => [header.id, header]));
    let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const page = record(await this.#client.request("session/list", cursor === undefined ? {} : { cursor }));
      for (const raw of objects(page.sessions)) {
        if (typeof raw.sessionId !== "string" || typeof raw.cwd !== "string") continue;
        result.set(publicId(raw.sessionId), {
          sessionId: publicId(raw.sessionId), agentKind: "dsh", hostname: localHostname(), cwd: raw.cwd,
          createdAt: headers.get(raw.sessionId)?.createdAt ?? 0, modifiedAt: headers.get(raw.sessionId)?.createdAt ?? 0, messageCount: 0,
          ...(typeof raw.title === "string" ? { name: raw.title.slice(0, 256) } : {}),
        });
      }
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
      if (cursor && cursors.has(cursor)) throw new Error("DSH 返回重复的会话分页游标");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    // ACP session/list intentionally omits sessions active on its own connection.
    for (const session of this.#sessions.values()) {
      const listed = result.get(publicId(session.id));
      result.set(publicId(session.id), {
      sessionId: publicId(session.id), agentKind: "dsh", hostname: localHostname(), cwd: session.cwd,
      createdAt: session.createdAt, modifiedAt: Number(record(session.entries.at(-1)?.data.message).timestamp) || session.createdAt, messageCount: session.entries.length,
      // ACP omits the session currently attached to this connection. If a
      // prior list did include it, the live row must not erase that title.
      ...(listed?.name === undefined ? {} : { name: listed.name }),
    });
    }
    return [...result.values()];
  }

  async setArchived(): Promise<void> {
    throw new Error("DeepSeek Harness ACP 不支持归档，请在 dsh 中管理会话");
  }

  activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (!this.#ready) return Promise.reject(new ActivationError("agent_unsupported", "DSH 后端未就绪"));
    if (target.type === "resume") {
      if (!target.sessionId.startsWith("dsh:")) return Promise.reject(new ActivationError("session_not_found", "不属于 DeepSeek Harness 的会话"));
      const active = this.#sessions.get(target.sessionId);
      if (active && !active.closing) return Promise.resolve({ sessionId: target.sessionId, spawnMode: "headless" });
      const prior = this.#activating.get(target.sessionId);
      if (prior) return prior;
      const operation = this.#scheduleActivation(target).finally(() => this.#activating.delete(target.sessionId));
      this.#activating.set(target.sessionId, operation);
      return operation;
    }
    return this.#scheduleActivation(target, context);
  }

  #scheduleActivation(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    const operation = this.#activation.then(() => this.#activate(target, context));
    this.#activation = operation.catch(() => {});
    return operation;
  }

  async #activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (!this.#ready) throw new ActivationError("agent_unsupported", "DSH 后端未就绪");
    if (this.#sessions.size >= 8) throw new ActivationError("spawn_limit_reached", "DSH 活跃会话已达上限（8），请先关闭不用的会话");
    let cwd: string;
    let id: string | undefined;
    if (target.type === "resume") {
      id = target.sessionId.slice(4);
      const entry = (await this.catalog()).find(item => item.sessionId === target.sessionId);
      if (!entry) throw new ActivationError("session_not_found", "找不到这个 DSH 会话");
      cwd = entry.cwd;
    } else cwd = target.cwd;
    if (!isAbsolute(cwd) || !await stat(cwd).then(info => info.isDirectory(), () => false)) {
      throw new ActivationError("cwd_missing", "请选择存在的绝对目录");
    }
    context?.requireCurrent?.();
    const response = record(await this.#client.request(id === undefined ? "session/new" : "session/resume", {
      cwd, mcpServers: [], ...(id === undefined ? {} : { sessionId: id }),
    }, 60_000));
    id ??= typeof response.sessionId === "string" ? response.sessionId : undefined;
    if (!id) throw new Error("DSH 没有返回会话 ID");
    await context?.onCreated?.({ sessionId: publicId(id), spawnMode: "headless" });
    let configOptions = objects(response.configOptions);
    const requested = context?.workerSelection;
    const confirmed: WorkerSelection = {};
    for (const [configId, name] of [["model", "model"], ["reasoning_effort", "thinking"]] as const) {
      const rows = configOptions.filter(item => item.id === configId);
      if (requested?.[name] !== undefined && (rows.length !== 1 || rows[0]?.type !== "select")) {
        throw new Error(`DSH ACP ${name} 选择器缺失或不唯一`);
      }
      const option = rows[0];
      const choices = optionChoices(option?.options);
      const desired = requested?.[name] === undefined ? context?.configuration?.[name]
        : name === "thinking" && requested.thinking === "highest"
          ? wireOption(resolveWorkerChoice(name, requested.thinking, choices))
          : resolveWorkerChoice(name, requested[name], choices.map(choice => ({ ...choice, value: wireOption(choice.value) })));
      if (desired === undefined) continue;
      if (requested) confirmed[name] = desired;
      context?.requireCurrent?.();
      const choice = choices.find(item => wireOption(item.value) === desired);
      if (!choice) throw new Error("DeepSeek ACP 配置选项已失效");
      const changed = record(await this.#client.request("session/set_config_option", { sessionId: id, configId, value: choice.value }));
      configOptions = objects(changed.configOptions);
      if (wireOption(String(configOptions.find(item => item.id === configId)?.currentValue ?? "")) !== desired) throw new Error("DeepSeek ACP 未确认配置");
    }
    try {
      if (!this.#ready) throw new Error("DSH 后端正在停止");
      const log = await this.#history.read(id);
      const entryCache = new Map<number, RemoteSessionEntry>();
      const session: Session = {
        source: new RecoverableSessionSource(publicId(id), event => this.#sink(event, publicId(id!)), { coalesceMs: this.#coalesceMs,
          publishTools: event => this.#sink(event, publicId(id!)) }),
        notifications: new NotificationSource(randomUUID(), publicId(id), event => {
          if (this.#sessions.get(publicId(id!))?.notifications.epoch === event.producerEpoch) this.#sink(event, publicId(id!));
        }),
        id, cwd, createdAt: log.header.createdAt, options: configOptions, entries: dshEntries(log, entryCache),
        entryCache, preparer: new SessionSyncPreparer(),
        running: false, closing: false, cancelRequested: false, pendingStops: new Set(), updates: Promise.resolve(), streamed: new Map(), tools: new Map(), messages: new Map(), lastSeq: log.events.at(-1)?.seq ?? -1,
      };
      if (requested) {
        context?.requireCurrent?.();
        assertWorkerSelection(confirmed, this.#metadata(session).modelSelection ?? {});
      }
      this.#sessions.set(publicId(id), session);
      session.entries = session.entries.map((entry, order) => this.#toolProducer(session).entry(entry, order));
      session.source.transaction(() => {
        session.source.reconcile(session.entries, session.entries.at(-1)?.entryId ?? null);
        session.source.setAvailability(true, true);
      });
      this.#publishMetadata(session);
      this.#emit(session, { type: "runtime.capabilities", capabilities: this.#capabilities(session) });
      return { ...(requested ? { workerBinding: { requested, confirmed } } : {}), sessionId: publicId(id), spawnMode: "headless" };
    } catch (error) {
      await this.#client.request("session/close", { sessionId: id }).catch(() => {});
      throw error;
    }
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    const session = this.#sessions.get(runtimeId);
    if (!this.#ready || !session) return "offline";
    if (!["user_message", "user_message.cancel", "stop", "session.sync", "slash.execute", "interaction.respond"].includes(command.type)) return "unsupported";
    void this.#command(session, commandId, command).catch(error => this.#emit(session, {
      type: "command.result", commandId, ok: false, status: error instanceof DshUnconfirmedError ? "unconfirmed" : "failure", error: errorText(error),
    }));
    return "handled";
  }

  async #command(session: Session, commandId: string, command: RuntimeCommand): Promise<void> {
    if (session.closing) throw new Error("DSH 会话正在关闭");
    switch (command.type) {
      case "session.sync": {
        this.#emit(session, { type: "delivery.snapshot", items: [], complete: true });
        this.#emit(session, { type: "execution.activity", retry: "unavailable", compaction: "unavailable" });
        if (command.sessionId !== publicId(session.id)) throw new Error("session_mismatch");
        await this.#refresh(session);
        // 响应带 `source.seq`：先刷掉合并窗口，否则 knownState 会在窗口结束后失效（ADR-0035 §15）。
        session.source.flushPending();
        session.source.replayToolInventory();
        this.#emit(session, session.preparer.select({
          entries: session.entries, sessionId: publicId(session.id),
          leafId: session.entries.at(-1)?.entryId ?? null, request: command, source: session.source.published(),
        }));
        this.#emit(session, { type: "runtime.capabilities", capabilities: this.#capabilities(session) });
        this.#emit(session, { type: "interaction.snapshot", requests: [...this.#approvals.values()].filter(item => item.session === session).map(item => item.interaction) });
        break;
      }
      case "user_message": await this.#prompt(session, commandId, command); return;
      case "user_message.cancel":
        this.#emit(session, { type: "command.result", commandId, ok: false, status: "not_cancelable", error: "DSH 不支持撤回排队消息；请使用停止" }); return;
      case "stop":
        if (!session.running) {
          const waiting = [...this.#approvals.values()].some(item => item.session === session);
          if (waiting) { this.#client.notify("session/cancel", { sessionId: session.id }); this.#cancelSessionApprovals(session, "cancelled"); }
          this.#emit(session, { type: "command.result", commandId, ok: false, status: waiting ? "unconfirmed" : "not_cancelable" }); return;
        }
        session.cancelRequested = true;
        this.#client.notify("session/cancel", { sessionId: session.id });
        session.pendingStops.add(commandId);
        this.#emit(session, { type: "command.result", commandId, ok: true, status: "pending" });
        this.#cancelSessionApprovals(session, "cancelled");
        return;
      case "interaction.respond": {
        const pending = this.#approvals.get(command.requestId);
        if (!pending || pending.session !== session || command.extensionId !== "dsh") throw new Error("审批已结束或不属于这个会话");
        if (command.response.kind === "cancel") this.#cancelApproval(command.requestId, "cancelled");
        else {
          const interaction = pending.interaction;
          if (command.response.kind !== "select" || interaction.kind !== "select" || !interaction.options.some(option => option.value === (command.response as { value: string }).value)) throw new Error("无效的 DSH 审批选项");
          pending.request.respond({ outcome: { outcome: "selected", optionId: command.response.value } });
          clearTimeout(pending.timer);
          this.#approvals.delete(command.requestId);
          this.#emit(session, { type: "interaction.resolved", requestId: command.requestId, source: "remote" });
        }
        break;
      }
      case "slash.execute": {
        if (!["quit", "model", "thinking"].includes(command.name) && session.running) throw new Error("runtime_busy");
        if (command.name === "quit") {
          session.closing = true;
          session.cancelRequested = true;
          this.#cancelSessionApprovals(session, "owner_closed");
          try { await this.#client.request("session/close", { sessionId: session.id }, 60_000); }
          catch (error) { session.closing = false; throw error; }
          const metadata = this.#metadata(session);
          this.#sessions.delete(publicId(session.id));
          this.onOffline?.("DSH 会话已关闭", [metadata]);
        } else {
          const configId = command.name === "model" ? "model" : command.name === "thinking" ? "reasoning_effort" : undefined;
          const option = session.options.find(item => item.id === configId);
          const choice = option && optionChoices(option.options).find(item => wireOption(item.value) === command.args.trim());
          if (!configId || !choice) throw new Error("不支持的 DSH 命令或选项");
          const result = record(await this.#client.request("session/set_config_option", { sessionId: session.id, configId, value: choice.value }));
          session.options = objects(result.configOptions);
          this.#publishMetadata(session);
          this.#emit(session, { type: "runtime.capabilities", capabilities: this.#capabilities(session) });
        }
        break;
      }
      default: throw new Error("不支持的 DSH 命令");
    }
    this.#emit(session, { type: "command.result", commandId, ok: true, status: "success" });
  }

  async #prompt(session: Session, commandId: string, command: Extract<RuntimeCommand, { type: "user_message" }>): Promise<void> {
    const fingerprint = createHash("sha256").update(JSON.stringify([command.text, command.attachments ?? [], command.delivery])).digest("hex");
    const previous = command.messageId ? session.messages.get(command.messageId) : undefined;
    if (previous) {
      const conflict = previous.fingerprint !== fingerprint;
      this.#emit(session, { type: "command.result", commandId, ok: !conflict && previous.status !== "failure" && previous.status !== "unconfirmed",
        status: conflict ? "message_id_conflict" : previous.status, ...(previous.error ? { error: previous.error } : {}) });
      return;
    }
    if (session.running || command.delivery !== undefined) throw new Error("DSH ACP 不支持插话或排队；请等本轮结束后发送");
    session.running = true;
    session.cancelRequested = false;
    const receipt: { fingerprint: string; status: "pending" | "success" | "failure" | "cancelled" | "unconfirmed"; error?: string } = { fingerprint, status: "pending" };
    if (command.messageId) session.messages.set(command.messageId, receipt);
    const turnId = randomUUID();
    const startedAt = Date.now();
    let priorIds = new Set(session.entries.map(entry => entry.entryId));
    let priorSeq = session.lastSeq;
    let stopReason: unknown;
    let submitted = false;
    const persistedMessages: { messageId: string; entryId: string }[] = [];
    session.streamed.clear();
    session.tools.clear();
    this.#publishMetadata(session);
    this.#emit(session, { type: "turn.started", turnId, startedAt });
    this.#emit(session, { type: "command.result", commandId, ok: true, status: "pending" });
    let failure: unknown;
    try {
      await this.#refresh(session);
      priorIds = new Set(session.entries.map(entry => entry.entryId));
      priorSeq = session.lastSeq;
      if (this.#sessions.get(publicId(session.id)) !== session) throw new Error("session_not_found");
      if (session.cancelRequested || session.closing || !this.#ready) stopReason = "cancelled";
      else {
        const text = command.text + (command.attachments?.length ? `\n\n附件路径：\n${command.attachments.join("\n")}` : "");
        submitted = true;
        stopReason = record(await this.#client.request("session/prompt", { sessionId: session.id, prompt: [{ type: "text", text }] }, 0)).stopReason;
      }
    } catch (error) { failure = error; }
    try {
      await session.updates;
      // ACP quiescence can precede the persistence plugin's 200 ms batch flush.
      // Wait for the durable turn end, never fabricate canonical entries from wire chunks.
      const settledAt = Date.now();
      const deadline = settledAt + 5_000;
      while (true) {
        const log = await this.#refresh(session);
        if (!submitted || log.events.some(event => event.seq > priorSeq && event.type === "turn/end")) break;
        // Cancellation during admission need not create a turn; allow a batch
        // flush before accepting that no durable turn was created.
        if ((failure || stopReason === "cancelled") && Date.now() - settledAt >= 500) break;
        if (Date.now() >= deadline) throw new Error("DSH 回合已结束，但历史尚未落盘；请重新同步会话");
        await delay(50);
      }
      const fresh = session.entries.filter(entry => !priorIds.has(entry.entryId));
      persistedMessages.push(...fresh.map(entry => ({ messageId: String(record(entry.data.message).messageId), entryId: entry.entryId })));
      const user = fresh.find(entry => record(entry.data.message).role === "user");
      if (user && command.messageId) persistedMessages.push({ messageId: command.messageId, entryId: user.entryId });
      for (const entry of fresh) this.#emit(session, { type: "message.finished", message: entry.data.message as ChatMessage });
    } catch (error) { failure ??= error; }
    finally {
      session.source.transaction(() => {
        for (const message of session.streamed.values()) session.source.upsertMessage({ message, finished: true, contentComplete: true });
        // Legacy ACP has no durable turn identity linking RPC end_turn to a
        // particular log boundary. It cannot prove successful completion.
        const outcome = failure instanceof DshUnconfirmedError ? "unknown" : failure ? "failed"
          : stopReason === "cancelled" ? "cancelled" : "unknown";
        this.#emit(session, { type: "turn.finished", turnId, startedAt, durationMs: Date.now() - startedAt, outcome, persistedMessages });
        session.source.reconcile(session.entries, session.entries.at(-1)?.entryId ?? null, persistedMessages);
      });
      session.running = false;
      session.streamed.clear();
      session.tools.clear();
      this.#cancelSessionApprovals(session, "owner_closed");
      this.#publishMetadata(session);
    }
    receipt.status = failure instanceof DshUnconfirmedError ? "unconfirmed" : failure ? "failure" : stopReason === "cancelled" ? "cancelled" : "success";
    for (const id of session.pendingStops) this.#emit(session, { type: "command.result", commandId: id,
      ok: stopReason === "cancelled", status: failure instanceof DshUnconfirmedError ? "unconfirmed" : stopReason === "cancelled" ? "success" : "not_cancelable" });
    session.pendingStops.clear();
    if (failure) receipt.error = errorText(failure);
    this.#emit(session, { type: "command.result", commandId, ok: !failure, status: receipt.status, ...(receipt.error ? { error: receipt.error } : {}) });
  }

  #notification(method: string, params: JsonObject): void {
    if (method !== "session/update" || typeof params.sessionId !== "string") return;
    const session = this.#sessions.get(publicId(params.sessionId));
    if (!session) return;
    const update = record(params.update);
    session.updates = session.updates.then(() => {
      const type = update.sessionUpdate;
      if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
        const content = record(update.content);
        const chunk = content.type === "text" && typeof content.text === "string" ? content.text : undefined;
        const media = type === "agent_message_chunk" && content.type === "image" ? dshMediaContent(content) : undefined;
        if (typeof update.messageId !== "string" || (chunk === undefined && media === undefined)) return;
        let message = session.streamed.get(update.messageId);
        if (!message) {
          message = { messageId: update.messageId, role: "assistant", content: [], timestamp: 0 };
          session.streamed.set(update.messageId, message);
          this.#emit(session, { type: "message.started", message: { ...message, content: [] } });
        }
        if (media) {
          message.content.push(media);
          // Old delta frames are text-only. Update the same live message at this block boundary.
          this.#emit(session, { type: "message.started", message: { ...message, content: [...message.content] } });
        } else if (chunk !== undefined) {
          const contentType = type === "agent_thought_chunk" ? "thinking" : "text";
          const index = message.content.length;
          message.content.push({ type: contentType, text: chunk });
          this.#emit(session, { type: "message.delta", messageId: message.messageId, contentType, contentIndex: index, delta: chunk });
        }
      } else if (type === "tool_call" && typeof update.toolCallId === "string") {
        const name = typeof update.title === "string" ? update.title : "tool";
        session.tools.set(update.toolCallId, { name, input: undefined });
        this.#emit(session, { type: "tool.started", toolCallId: update.toolCallId, toolName: name, arguments: update.rawInput ?? {} });
      } else if (type === "tool_call_update" && typeof update.toolCallId === "string") {
        const toolName = session.tools.get(update.toolCallId)?.name ?? "tool";
        if (update.status === "completed" || update.status === "failed") this.#emit(session, {
          type: "tool.finished", toolCallId: update.toolCallId, toolName, result: update.content ?? update.rawOutput ?? null, isError: update.status === "failed",
        });
        else this.#emit(session, { type: "tool.updated", toolCallId: update.toolCallId, toolName, partialResult: update.content ?? null });
      } else if (type === "config_option_update") {
        session.options = objects(update.configOptions);
        this.#emit(session, { type: "runtime.capabilities", capabilities: this.#capabilities(session) });
        this.#publishMetadata(session);
      } else if (type === "usage_update" && typeof update.size === "number" && update.size > 0 && typeof update.used === "number" && update.used >= 0) {
        session.usage = { tokens: Math.floor(update.used), contextWindow: Math.floor(update.size), percent: Math.min(100, update.used / update.size * 100) };
        this.#publishMetadata(session);
      }
    }).catch(error => session.notifications.outcome({ code: "dsh.update.failed", occurrenceId: randomUUID(), scope: {}, severity: "error", message: errorText(error) }));
  }

  #permission(request: DshRequest): void {
    if (request.method !== "session/request_permission") { request.reject("Unsupported client method"); return; }
    const session = typeof request.params.sessionId === "string" ? this.#sessions.get(publicId(request.params.sessionId)) : undefined;
    const options = objects(request.params.options).filter(item => typeof item.optionId === "string" && typeof item.name === "string");
    if (!session || session.closing || session.cancelRequested || !options.length || this.#approvals.size >= 64) { request.respond({ outcome: { outcome: "cancelled" } }); return; }
    const requestId = randomUUID();
    const call = record(request.params.toolCall);
    const tool = session.tools.get(String(call.toolCallId));
    const title = typeof call.title === "string" ? call.title : tool?.name ?? "DSH 请求执行工具";
    const input = call.rawInput ?? tool?.input;
    const details = input === undefined ? "" : JSON.stringify(input, null, 2);
    const interaction: InteractionRequest = {
      kind: "select", runtimeId: publicId(session.id), requestId, extensionId: "dsh", title: "DeepSeek 工具执行审批",
      description: details ? `${title}\n${details.length > 4000 ? `${details.slice(0, 4000)}\n…（参数已截断，请在工具记录中查看完整内容）` : details}` : title,
      expiresAt: Date.now() + 300_000,
      options: options.map(item => ({ value: String(item.optionId), label: String(item.name) })),
    };
    const timer = setTimeout(() => this.#cancelApproval(requestId, "timeout"), 300_000);
    timer.unref();
    this.#approvals.set(requestId, { session, request, interaction, timer });
    this.#emit(session, { type: "interaction.requested", request: interaction });
  }

  #cancelApproval(id: string, reason: "cancelled" | "timeout" | "disconnected" | "owner_closed"): void {
    const pending = this.#approvals.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#approvals.delete(id);
    pending.request.respond({ outcome: { outcome: "cancelled" } });
    this.#emit(pending.session, { type: "interaction.cancelled", requestId: id, reason });
  }
  #cancelSessionApprovals(session: Session, reason: "cancelled" | "owner_closed"): void {
    for (const [id, pending] of this.#approvals) if (pending.session === session) this.#cancelApproval(id, reason);
  }
  /**
   * 读取整份原生日志并刷新条目（ADR-0035 §11）。
   *
   * DSH 的持久化 API 只提供"整份读"，所以这里至少做到两件事：并发 sync 共享同一次读取
   * （单飞），以及只有真的产出新对象时才让显示索引失效。要根治 O(日志) 仍需 DSH 给出游标读。
   */
  #refresh(session: Session): Promise<Awaited<ReturnType<DshHistory["read"]>>> {
    if (session.refresh !== undefined) return session.refresh;
    const running = this.#readAndApply(session).finally(() => { delete session.refresh; });
    session.refresh = running;
    return running;
  }

  async #readAndApply(session: Session) {
    let log: Awaited<ReturnType<DshHistory["read"]>>;
    try { log = await this.#history.read(session.id); }
    catch (error) { session.source.setAvailability(false, false); throw error; }
    // Concurrent history requests must not move the announced leaf backwards.
    if ((log.events.at(-1)?.seq ?? -1) >= session.lastSeq) {
      session.source.transaction(() => {
        const next = dshEntries(log, session.entryCache).map((entry, order) => this.#toolProducer(session).entry(entry, order));
        // ADR-0039 §6：`entryCache` 保证同一 seq 复用同一对象，因此"同 seq 产出新对象"
        // 就是内容被替换的可靠信号。没替换就不要让显示索引失效——否则每次 sync 都重算一遍。
        const replaced = next.length !== session.entries.length ||
          next.some((entry, index) => entry !== session.entries[index]);
        session.entries = next;
        if (replaced) session.preparer.invalidate();
        session.lastSeq = log.events.at(-1)?.seq ?? -1;
        session.source.reconcile(session.entries, session.entries.at(-1)?.entryId ?? null);
        session.source.setAvailability(true, true);
      });
    }
    return log;
  }
  #emit(session: Session, event: RuntimeEvent): void {
    if (event.type !== "command.result" && this.#sessions.get(publicId(session.id)) !== session) return;
    event = this.#toolProducer(session).event(event);
    session.source.transaction(() => {
      if (!session.source.observe(event)) this.#sink(event, publicId(session.id));
      else session.source.reconcile(session.entries, session.entries.at(-1)?.entryId ?? null);
    });
  }
  #publishMetadata(session: Session): void {
    if (!this.#sessions.has(publicId(session.id))) return;
    const metadata = this.#metadata(session);
    this.#emit(session, { type: "runtime.status", status: metadata.status });
    this.#emit(session, { type: "runtime.metadata", metadata });
    this.onMetadataChange?.();
    session.notifications.announce();
  }
  #metadata(session: Session): RuntimeMetadata {
    const model = session.options.find(option => option.id === "model");
    const thinking = session.options.find(option => option.id === "reasoning_effort");
    return {
      runtimeId: publicId(session.id), sessionId: publicId(session.id), name: "DeepSeek Harness", cwd: session.cwd,
      hostname: localHostname(), status: session.running ? "running" : "idle", sessionGraphSync: true,
      sessionLeafId: session.entries.at(-1)?.entryId ?? null,
      // ACP reports selected config only; it does not identify the in-flight request's model.
      currentTurnConfigurationSupported: false,
      modelSelection: {
        ...(typeof model?.currentValue === "string" ? { model: wireOption(model.currentValue) } : {}),
        ...(typeof thinking?.currentValue === "string" ? { thinking: wireOption(thinking.currentValue) } : {}),
      },
      ...(typeof model?.currentValue === "string" ? { model: { provider: "dsh", id: model.currentValue,
        name: optionChoices(model.options).find(choice => choice.value === model.currentValue)?.label ?? model.currentValue } } : {}),
      ...(typeof thinking?.currentValue === "string" ? { thinkingLevel: thinking.currentValue || "default" } : {}),
      ...(session.usage === undefined ? {} : { contextUsage: session.usage }),
    };
  }
  #capabilities(session: Session): RuntimeCapabilities {
    return { commands: [
      ...session.options.filter(option => ["model", "reasoning_effort"].includes(String(option.id)) && optionChoices(option.options).length > 0).map(option => ({
        name: option.id === "model" ? "model" : "thinking", description: String(option.name ?? option.id), source: "builtin" as const,
        argument: { kind: "select" as const, required: true, options: optionChoices(option.options).map(choice => ({ ...choice, value: wireOption(choice.value) })) },
      })),
      { name: "quit", description: "关闭这个 DeepSeek Harness 会话（保留历史）", source: "builtin" },
    ] };
  }
  stop(): Promise<void> {
    return this.#stopping ??= (async () => {
      this.#ready = false;
      await this.#activation;
      for (const id of this.#approvals.keys()) this.#cancelApproval(id, "owner_closed");
      // session/close explicitly drains persistence and child agents before stdin EOF.
      await Promise.allSettled([...this.#sessions.values()].map(async session => {
        session.closing = true;
        session.cancelRequested = true;
        await this.#client.request("session/close", { sessionId: session.id }, 60_000);
      }));
      try { await this.#client.stop(); } finally {
        for (const producer of this.#toolProducers.values()) await producer.dispose(); this.#toolProducers.clear();
        await this.#history.close();
      }
    })();
  }
}

type DshImplementation = AgentBackend & {
  onFileChangeEvent?: ((runtimeId: string, event: RuntimeEvent) => void) | undefined;
  start?: () => Promise<void>;
  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void;
  stop(): Promise<void>;
  onMetadataChange?: (() => void) | undefined;
  onOffline?: ((reason: string, runtimes: RuntimeMetadata[]) => void) | undefined;
  onCatalogChange?: (() => void) | undefined;
  onArchiveChange?: ((sessionId: string, archived: boolean) => void) | undefined;
  onDiagnostic?: ((event: DshWebTransportDiagnostic) => void) | undefined;
  announce?: () => void;
  hasActiveWork?: () => Promise<boolean>;
  assertProviderSwitchReady?: () => void | Promise<void>;
  reloadProviderConfiguration?: (env: NodeJS.ProcessEnv, live?: boolean) => Promise<void>;
};

/**
 * Public DSH backend. New Host instances use the persistent Web runtime so a
 * browser and Orbis observe the same Session. The two-argument constructor is
 * kept for the ACP unit tests and older embedders.
 */
export class DshRuntime implements AgentBackend {
  /** `dsh` (Web service) or `dshDesktop` (the backend owned by DeepSeek Harness Desktop, ADR-0076). */
  readonly kind: "dsh" | "dshDesktop";
  readonly #implementation: DshImplementation;
  readonly #endpointUrl: string | undefined;
  #pid: number | undefined;
  get usesAcp(): boolean { return this.#implementation instanceof DshAcpRuntime; }
  get endpointUrl(): string | undefined { return this.#endpointUrl; }
  get pid(): number | undefined { return this.#pid; }
  setDesktopPid(pid: number | undefined): void { this.#pid = pid; }
  get toolContents(): ToolContentReader | undefined { return this.#implementation.toolContents; }
  set onFileChangeEvent(value: ((runtimeId: string, event: RuntimeEvent) => void) | undefined) { this.#implementation.onFileChangeEvent = value; }
  setToolContentStore(store: ToolContentStore, hostId: string): void { this.#implementation.setToolContentStore?.(store, hostId); }
  #metadataChange: (() => void) | undefined;
  #offline: ((reason: string, runtimes: RuntimeMetadata[]) => void) | undefined;
  set onCatalogChange(value: (() => void) | undefined) { this.#implementation.onCatalogChange = value; }
  set onArchiveChange(value: ((sessionId: string, archived: boolean) => void) | undefined) { this.#implementation.onArchiveChange = value; }
  set onDiagnostic(value: ((event: DshWebTransportDiagnostic) => void) | undefined) { this.#implementation.onDiagnostic = value; }

  get onMetadataChange(): (() => void) | undefined { return this.#metadataChange; }
  set onMetadataChange(value: (() => void) | undefined) {
    this.#metadataChange = value;
    this.#implementation.onMetadataChange = value;
  }
  get onOffline(): ((reason: string, runtimes: RuntimeMetadata[]) => void) | undefined { return this.#offline; }
  set onOffline(value: ((reason: string, runtimes: RuntimeMetadata[]) => void) | undefined) {
    this.#offline = value;
    this.#implementation.onOffline = value;
  }

  constructor(client: DshConnection, history: DshHistory, options?: { coalesceMs?: number });
  constructor(client: DshWebConnection, decoder?: DshStreamDecoder, options?: { coalesceMs?: number; flavor?: DshFlavor; endpointUrl?: string; pid?: number });
  constructor(
    client: DshConnection | DshWebConnection,
    history?: DshHistory | DshStreamDecoder,
    options: { coalesceMs?: number; flavor?: DshFlavor; endpointUrl?: string; pid?: number } = {},
  ) {
    this.#implementation = history !== undefined && typeof history !== "function"
      ? new DshAcpRuntime(client as DshConnection, history, options)
      : new DshWebRuntime(client as DshWebConnection, history as DshStreamDecoder | undefined, options);
    this.kind = this.#implementation.kind === "dshDesktop" ? "dshDesktop" : "dsh";
    this.#endpointUrl = options.endpointUrl;
    this.#pid = options.pid;
  }

  /**
   * Attach to a running DeepSeek Harness Desktop backend as an independent API Peer (ADR-0076).
   * `packageEntry` must come from that Desktop's own archive (DSH-DESKTOP-08); provider
   * configuration is never written (DSH-DESKTOP-05). Stopping releases only this connection.
   */
  static async connectDesktop(endpoint: { url: string; packageEntry: string }, options: { timeoutMs?: number; protocol?: DshWebProtocol; decoder?: DshStreamDecoder } = {}): Promise<DshRuntime> {
    const { loadDshStreamDecoder } = await import("./dsh-web-history.js");
    let protocol: DshWebProtocol;
    let decoder: DshStreamDecoder;
    try {
      protocol = options.protocol ?? await loadDshWebProtocol(endpoint.packageEntry);
      decoder = options.decoder ?? await loadDshStreamDecoder(endpoint.packageEntry);
    } catch (error) {
      throw new DshWebIncompatibleError(`无法加载此 Desktop 的协议库：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    const client = await DshWebClient.connect({ url: endpoint.url, protocol, authentication: "api", label: "DeepSeek Harness Desktop",
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
    return new DshRuntime(client, decoder, { coalesceMs: STREAM_COALESCE_MS, flavor: DSH_DESKTOP_FLAVOR, endpointUrl: endpoint.url });
  }

  static async create(env: NodeJS.ProcessEnv = process.env): Promise<DshRuntime> {
    const service = await ensureDshWebService(env);
    return DshRuntime.#connect(service, env, true);
  }

  /** Restore the bridge to an existing service; never launch DSH or change provider credentials. */
  static async connectExisting(env: NodeJS.ProcessEnv = process.env): Promise<DshRuntime | undefined> {
    const service = await findDshWebService(env);
    return service ? DshRuntime.#connect(service, env, false) : undefined;
  }

  static async #connect(service: DshWebService, env: NodeJS.ProcessEnv, applyProvider: boolean): Promise<DshRuntime> {
    const cli = service.cli ?? await resolveDshCommand(env);
    const client = await DshWebClient.connect({
      url: service.url,
      env,
      cli,
    });
    try {
      if (applyProvider) await applyDshWebProvider(client, env);
      const { loadDshStreamDecoder } = await import("./dsh-web-history.js");
      const entry = dshPackageEntry(cli);
      const decoder = entry ? await loadDshStreamDecoder(entry) : undefined;
      return new DshRuntime(client, decoder, { coalesceMs: STREAM_COALESCE_MS, endpointUrl: service.url });
    } catch (error) { await client.stop(); throw error; }
  }

  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void { this.#implementation.setEventSink(sink); }
  async start(): Promise<void> { await this.#implementation.start?.(); }
  isReady(): boolean { return this.#implementation.isReady(); }
  ownsRuntime(runtimeId: string): boolean { return this.#implementation.ownsRuntime(runtimeId); }
  conversationSource(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined {
    return this.#implementation.conversationSource?.(runtimeId, sessionId);
  }
  catalog(archived = false): Promise<AgentSessionSummary[]> { return this.#implementation.catalog(archived); }
  setArchived(sessionId: string, archived: boolean): Promise<void> { return this.#implementation.setArchived(sessionId, archived); }
  activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    return this.#implementation.activate(target, context);
  }
  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    return this.#implementation.dispatchCommand(runtimeId, commandId, command);
  }
  directoryEntries(): RuntimeMetadata[] { return this.#implementation.directoryEntries?.() ?? []; }
  syncNotifications(runtimeId: string): void { this.#implementation.syncNotifications?.(runtimeId); }
  announce(): void {
    this.#implementation.announce?.();
  }
  currentProvider(): Promise<string | undefined> { return this.#implementation.currentProvider?.() ?? Promise.resolve(undefined); }
  sessionConfiguration(cwd?: string, mode?: "session-only"): Promise<SessionConfigurationCatalog> {
    return this.#implementation instanceof DshWebRuntime ? this.#implementation.sessionConfiguration(cwd, mode)
      : Promise.resolve({ binding: "dsh-acp", defaults: {}, models: [], permissions: [],
        notice: "此 ACP 版本在创建会话后提供配置选项；可先启动空会话，再选择模型和思考深度。" });
  }
  hasActiveWork(): Promise<boolean> { return this.#implementation.hasActiveWork?.() ?? Promise.resolve(false); }
  async assertProviderSwitchReady(): Promise<void> { await this.#implementation.assertProviderSwitchReady?.(); }
  async reloadProviderConfiguration(env: NodeJS.ProcessEnv, live = false): Promise<void> {
    if (this.#implementation.reloadProviderConfiguration) {
      await this.#implementation.reloadProviderConfiguration(env, live);
      return;
    }
    throw new Error("DeepSeek Web 已在运行；请关闭并重新打开 Web 工作台后应用供应商配置");
  }
  stop(): Promise<void> { return this.#implementation.stop(); }
}
