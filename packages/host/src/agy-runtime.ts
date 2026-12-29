import type {
  AgentSessionSummary,
  RemoteSessionEntry,
  RuntimeCommand,
  RuntimeEvent,
  RuntimeMetadata,
  SessionConfigurationCatalog,
  SessionSourceEpoch,
} from "@orbis/protocol";
import { ToolContentReadError, type ToolContentReader, type ToolContentStore } from "@orbis/runtime-bridge";
import { AcpResponseError } from "./acp-client.js";
import type {
  AgentActivateContext,
  AgentActivateTarget,
  AgentBackend,
  BackendActivation,
  CommandDispatch,
} from "./agent-backend.js";
import {
  AGY_KIND,
  AgyAcpRuntime,
  isAgyId,
  type AgyManagedSessionOptions,
  type AgyMcpServerSpec,
  type AgyPromptPart,
} from "./agy-acp-runtime.js";
import { AgyProfileLockedError, type AgyBackendConnection, type AgyConnection } from "./agy-client.js";
import { AgyHubRuntime } from "./agy-hub-runtime.js";
import { isAgyHubConnection, type AgyHubServiceConnection } from "./agy-hub-service.js";
import type { AgySubmissionFence } from "./agy-submission-fence.js";
import type { WorkerBinding, WorkerSelection } from "./bot-worker-selection.js";
import type { ManagedSessionHandle } from "./session-profile.js";
import { ActivationError } from "./spawner.js";

export {
  AGY_KIND,
  AgyAcpRuntime,
  AgyHubRuntime,
  isAgyId,
  type AgyConnection,
  type AgyManagedSessionOptions,
  type AgyMcpServerSpec,
  type AgyPromptPart,
};

/**
 * Unified Antigravity (`AgentKind = "agy"`) runtime facade (ADR-0140).
 * Routes shared `agy server` (`cli-server`) Connect-RPC sessions with Terminal TUI bidirectional sync
 * through `AgyHubRuntime`, while preserving `AgyAcpRuntime` for isolated Bot per-session MCP and test mocks.
 */
export class AgyRuntime implements AgentBackend {
  readonly kind = AGY_KIND;

  readonly #abort = new AbortController();
  readonly #hiddenSessionIds = new Set<string>();

  #acp: AgyAcpRuntime | undefined;
  #hub: AgyHubRuntime | undefined;
  #botAcp: AgyAcpRuntime | undefined;
  #botAcpBoundConn: AgyHubServiceConnection | undefined;
  #retiringBotAcp: Promise<void> | undefined;
  #activeBackend: AgyAcpRuntime | AgyHubRuntime | undefined;
  #activeHubConn: AgyHubServiceConnection | undefined;

  #opening: Promise<void> | undefined;
  #openingPid: number | undefined;
  #reloadingHubAccount = false;
  #pendingHubAccountReload = false;
  #hubAccountReloadTask: Promise<void> | undefined;
  #suppressInnerReadyChange = false;
  #stopping = false;
  #profileLocked = false;
  #reason = "Antigravity CLI 未连接";

  #sink: (event: RuntimeEvent, runtimeId: string) => void = () => {};
  #toolStore: ToolContentStore | undefined;
  #toolHostId: string;

  onReadyChange?: () => void;
  onCatalogChange?: () => void;
  onMetadataChange?: (metadata: RuntimeMetadata) => void;
  onOffline?: (metadata: RuntimeMetadata, reason: string) => void;

  readonly toolContents: ToolContentReader = {
    read: (owner, request, signal) => {
      if (this.#activeBackend === this.#hub && this.#hub) {
        return this.#hub.toolContents.read(owner, request, signal);
      }
      return Promise.reject(new ToolContentReadError("content_unavailable"));
    },
    cancel: async (owner, readId) => {
      if (this.#activeBackend === this.#hub && this.#hub) {
        await this.#hub.toolContents.cancel(owner, readId);
      } else {
        await this.#toolStore?.cancel(owner, readId);
      }
    },
  };

  constructor(
    private readonly connect: (signal: AbortSignal) => Promise<AgyBackendConnection>,
    private readonly hostId = "local",
    private readonly fence?: AgySubmissionFence,
    private readonly options?: { brainDir?: string; taskPollMs?: number },
  ) {
    this.#toolHostId = hostId;
  }

  get archivedCatalogSupported(): boolean {
    return this.#activeBackend?.archivedCatalogSupported ?? false;
  }

  get catalogComplete(): boolean {
    return this.#activeBackend?.catalogComplete ?? false;
  }

  get pid(): number | undefined {
    return this.#activeBackend?.pid ?? this.#openingPid;
  }

  get isStarting(): boolean {
    return (
      (this.#opening !== undefined || Boolean(this.#activeBackend?.isStarting)) &&
      !this.#reloadingHubAccount &&
      !this.#stopping
    );
  }

  get profileLocked(): boolean {
    if (this.#stopping || this.isReady()) return false;
    return this.#profileLocked || Boolean(this.#activeBackend?.profileLocked);
  }

  get reason(): string {
    if (this.#opening && !this.#reloadingHubAccount) return "starting";
    if (this.#activeBackend) return this.#activeBackend.reason;
    return this.#reason;
  }

  get transport(): "hub" | "acp" | undefined {
    if (!this.#activeBackend) return undefined;
    return this.#activeBackend === this.#hub ? "hub" : "acp";
  }

  isReady(): boolean {
    return (Boolean(this.#activeBackend?.isReady()) || this.#reloadingHubAccount) && !this.#stopping;
  }

  ownsRuntime(id: string): boolean {
    return Boolean(this.#activeBackend?.ownsRuntime(id));
  }

  hasConversation(nativeId: string): boolean {
    return Boolean(
      this.#hub?.hasConversation(nativeId) ||
        this.#acp?.hasConversation(nativeId) ||
        this.#botAcp?.hasConversation(nativeId),
    );
  }

  conversationSource(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined {
    if (!this.isReady() || !this.#activeBackend) return undefined;
    return this.#activeBackend.conversationSource(runtimeId, sessionId);
  }

  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void {
    this.#sink = sink;
  }

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#toolStore = store;
    this.#toolHostId = hostId;
    this.#hub?.setToolContentStore(store, hostId);
  }

  registerHiddenSessionId(sessionId: string): void {
    this.#hiddenSessionIds.add(sessionId);
    this.#acp?.registerHiddenSessionId(sessionId);
    this.#hub?.registerHiddenSessionId(sessionId);
    this.#botAcp?.registerHiddenSessionId(sessionId);
  }

  /** Mint a one-time `#t=<bootstrapToken>` browser URL when running on `agy --hub`. */
  async mintHubBootstrapUrl(signal?: AbortSignal): Promise<string | undefined> {
    if (this.#activeBackend !== this.#hub || !this.#hub) return undefined;
    return this.#hub.mintBootstrapUrl(signal);
  }

  #wireBackendCallbacks(backend: AgyAcpRuntime | AgyHubRuntime): void {
    backend.setEventSink((event, runtimeId) => {
      if (this.#activeBackend === backend) this.#sink(event, runtimeId);
    });
    backend.onCatalogChange = () => {
      if (this.#activeBackend === backend) this.onCatalogChange?.();
    };
    backend.onMetadataChange = metadata => {
      if (this.#activeBackend === backend) this.onMetadataChange?.(metadata);
    };
    backend.onOffline = (metadata, reason) => {
      if (this.#activeBackend === backend) this.onOffline?.(metadata, reason);
    };
    backend.onReadyChange = () => {
      if (
        this.#activeBackend === backend &&
        !this.#suppressInnerReadyChange &&
        !this.#reloadingHubAccount &&
        !this.#stopping
      ) {
        this.onReadyChange?.();
      }
    };
    for (const sid of this.#hiddenSessionIds) {
      backend.registerHiddenSessionId(sid);
    }
  }

  #ensureAcp(): AgyAcpRuntime {
    if (!this.#acp) {
      this.#acp = new AgyAcpRuntime(
        async sig => {
          const conn = await this.connect(sig);
          if (isAgyHubConnection(conn)) {
            await conn.stop().catch(() => {});
            throw new Error("Antigravity 连接模式已切换，请重新初始化");
          }
          return conn;
        },
        this.hostId,
        this.fence,
        this.options,
      );
      this.#wireBackendCallbacks(this.#acp);
    }
    return this.#acp;
  }

  #ensureHub(): AgyHubRuntime {
    if (!this.#hub) {
      this.#hub = new AgyHubRuntime(this.hostId, this.fence, this.options);
      if (this.#toolStore) {
        this.#hub.setToolContentStore(this.#toolStore, this.#toolHostId);
      }
      this.#wireBackendCallbacks(this.#hub);
      this.#hub.onBusyStateSettled = () => {
        if (!this.#stopping && this.#pendingHubAccountReload && !this.#hub?.hasBusySession()) {
          this.#pendingHubAccountReload = false;
          void this.reloadAccountInPlace();
        }
      };
    }
    return this.#hub;
  }

  async #retireStaleBotAcp(): Promise<void> {
    const stale = this.#botAcp;
    this.#botAcp = undefined;
    this.#botAcpBoundConn = undefined;
    const prior = this.#retiringBotAcp;
    if (!stale) {
      if (prior) await prior;
      return;
    }
    const task = (async () => {
      if (prior) await prior.catch(() => {});
      await stale.stop().catch(() => {});
    })();
    const tracked = task.finally(() => {
      if (this.#retiringBotAcp === tracked) {
        this.#retiringBotAcp = undefined;
      }
    });
    this.#retiringBotAcp = tracked;
    await tracked;
  }

  start(): Promise<void> {
    if (this.#stopping || this.isReady()) return Promise.resolve();
    if (this.#opening) return this.#opening;
    this.#opening = this.#open().finally(() => {
      this.#opening = undefined;
      if (!this.#stopping) this.onReadyChange?.();
    });
    this.onReadyChange?.();
    return this.#opening;
  }

  async #open(): Promise<void> {
    let rawConn: AgyBackendConnection | undefined;
    let handedOff = false;
    this.#profileLocked = false;
    try {
      await this.#retiringBotAcp;
      if (this.#stopping) return;
      rawConn = await this.connect(this.#abort.signal);
      this.#openingPid = rawConn.pid;
      if (this.#stopping) {
        await rawConn.stop().catch(() => {});
        return;
      }

      if (isAgyHubConnection(rawConn)) {
        if (this.#botAcp && this.#botAcpBoundConn !== rawConn) {
          await this.#retireStaleBotAcp();
          if (this.#stopping) {
            await rawConn.stop().catch(() => {});
            return;
          }
        }
        const hub = this.#ensureHub();
        this.#activeBackend = hub;
        this.#suppressInnerReadyChange = true;
        try {
          await hub.attachConnection(rawConn, this.#abort.signal);
          handedOff = true;
        } finally {
          this.#suppressInnerReadyChange = false;
        }
        if (this.#stopping) {
          this.#activeBackend = undefined;
          await hub.stop();
          return;
        }
        this.#activeHubConn = rawConn;
        this.#reason = "";
        return;
      }

      if (this.#botAcp) {
        await this.#retireStaleBotAcp();
        if (this.#stopping) {
          await rawConn.stop().catch(() => {});
          return;
        }
      }
      const acp = this.#ensureAcp();
      acp.primeConnection(rawConn as AgyConnection);
      handedOff = true;
      this.#activeHubConn = undefined;
      this.#activeBackend = acp;
      this.#suppressInnerReadyChange = true;
      try {
        await acp.start();
      } finally {
        this.#suppressInnerReadyChange = false;
      }
      if (!acp.isReady()) {
        this.#profileLocked = acp.profileLocked;
        this.#reason = acp.reason;
      } else {
        this.#reason = "";
      }
    } catch (error) {
      if (!handedOff && rawConn) {
        await rawConn.stop().catch(() => {});
      }
      this.#activeBackend = undefined;
      this.#activeHubConn = undefined;
      this.#profileLocked = error instanceof AgyProfileLockedError;
      this.#reason =
        error instanceof AcpResponseError
          ? "Antigravity CLI 未确认认证或会话目录"
          : error instanceof Error
            ? error.message.slice(0, 256)
            : "Antigravity CLI 不可用";
    } finally {
      this.#openingPid = undefined;
    }
  }

  /**
   * Seamlessly hot-swaps the active Antigravity backend (`AgyHubRuntime` or `AgyAcpRuntime`)
   * onto newly selected account credentials in-place while keeping `isReady() === true`
   * and preserving active sessions without emitting `runtime.offline`.
   * If a turn is currently running, defers the swap until the turn finishes cleanly.
   */
  async reloadAccountInPlace(): Promise<void> {
    if (this.#stopping) return;
    if (this.#activeBackend === this.#acp && this.#acp) {
      await this.#acp.reloadAccountInPlace();
      if (this.#botAcp) {
        await this.#botAcp.reloadAccountInPlace().catch(() => {});
      }
      return;
    }
    if (!this.#activeBackend && !this.#reloadingHubAccount) {
      if (this.#opening) {
        await this.#opening;
        if (!this.#activeBackend || this.#stopping) return;
      } else {
        await this.start();
        return;
      }
    }
    const hub = this.#hub;
    if (!hub || this.#activeBackend !== hub) return;
    if (hub.hasBusySession()) {
      this.#pendingHubAccountReload = true;
      return;
    }
    if (this.#hubAccountReloadTask) {
      this.#pendingHubAccountReload = true;
      return this.#hubAccountReloadTask;
    }

    const run = async (): Promise<void> => {
      this.#pendingHubAccountReload = false;
      this.#reloadingHubAccount = true;
      let rawConn: AgyBackendConnection | undefined;
      let handedOff = false;
      try {
        await this.#retireStaleBotAcp();
        if (this.#stopping) return;
        rawConn = await this.connect(this.#abort.signal);
        this.#openingPid = rawConn.pid;
        if (this.#stopping) {
          await rawConn.stop().catch(() => {});
          return;
        }
        if (!isAgyHubConnection(rawConn)) {
          await rawConn.stop().catch(() => {});
          throw new Error("Antigravity 连接模式已变化，请重新启动");
        }
        this.#suppressInnerReadyChange = true;
        try {
          await hub.hotSwapConnection(rawConn, this.#abort.signal);
          handedOff = true;
        } finally {
          this.#suppressInnerReadyChange = false;
        }
        this.#activeHubConn = rawConn;
        this.#reason = "";
      } catch (error) {
        if (!handedOff && rawConn) {
          await rawConn.stop().catch(() => {});
        }
        this.#reason = error instanceof Error ? error.message.slice(0, 256) : "Antigravity CLI 账号切换未确认";
      } finally {
        this.#openingPid = undefined;
        this.#reloadingHubAccount = false;
      }
      if (!this.#stopping && this.#pendingHubAccountReload && !hub.hasBusySession()) {
        await run();
      }
    };

    const task = run().finally(() => {
      if (this.#hubAccountReloadTask === task) {
        this.#hubAccountReloadTask = undefined;
      }
      if (!this.#stopping && !this.isReady()) {
        this.onReadyChange?.();
      }
    });
    this.#hubAccountReloadTask = task;
    return task;
  }

  revoke(): void {
    this.#stopping = true;
    this.#abort.abort();
    this.#acp?.revoke();
    this.#hub?.revoke();
    this.#botAcp?.revoke();
  }

  async stop(): Promise<void> {
    this.revoke();
    await this.#opening;
    await this.#hubAccountReloadTask;
    this.#activeHubConn = undefined;
    this.#botAcpBoundConn = undefined;
    await Promise.all([
      this.#acp?.stop(),
      this.#hub?.stop(),
      this.#botAcp?.stop(),
      this.#retiringBotAcp,
    ]);
  }

  async openManagedSession(options: AgyManagedSessionOptions): Promise<ManagedSessionHandle> {
    if (this.#hubAccountReloadTask) await this.#hubAccountReloadTask;
    if (this.#stopping || !this.isReady()) {
      throw new ActivationError("spawn_failed", this.reason || "Antigravity CLI 未连接");
    }
    if (this.#activeBackend === this.#acp && this.#acp) {
      return this.#acp.openManagedSession(options);
    }
    const hubConn = this.#activeHubConn;
    const botConnect = hubConn?.openBotAcpConnection;
    if (!hubConn || !botConnect) {
      throw new ActivationError("spawn_failed", "当前 Antigravity Hub 模式未配置隔离 Bot ACP 通道");
    }
    if (this.#botAcp && this.#botAcpBoundConn !== hubConn) {
      await this.#retireStaleBotAcp();
      if (this.#stopping || !this.isReady() || this.#activeHubConn !== hubConn) {
        throw new ActivationError("spawn_failed", this.reason || "Antigravity CLI 连接已变化");
      }
    }
    if (!this.#botAcp) {
      if (this.#stopping || !this.isReady() || this.#activeHubConn !== hubConn) {
        throw new ActivationError("spawn_failed", this.reason || "Antigravity CLI 未连接");
      }
      const botOptions = this.options?.taskPollMs !== undefined ? { taskPollMs: this.options.taskPollMs } : undefined;
      this.#botAcp = new AgyAcpRuntime(botConnect, this.hostId, this.fence, botOptions);
      this.#botAcpBoundConn = hubConn;
      for (const sid of this.#hiddenSessionIds) {
        this.#botAcp.registerHiddenSessionId(sid);
      }
    }
    const botAcp = this.#botAcp;
    await botAcp.start();
    if (this.#stopping || this.#botAcp !== botAcp || !botAcp.isReady()) {
      if (this.#stopping) {
        await botAcp.stop().catch(() => {});
      }
      throw new ActivationError("spawn_failed", botAcp.reason || "Antigravity Bot ACP 未就绪");
    }
    return botAcp.openManagedSession(options);
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    if (this.#hubAccountReloadTask) await this.#hubAccountReloadTask;
    if (!this.#activeBackend || this.#stopping) {
      throw new Error(this.reason || "Antigravity CLI 已断开");
    }
    return this.#activeBackend.catalog(archived);
  }

  async setArchived(
    sessionId: string,
    archived: boolean,
    requireCurrent?: (cwd: string, modifiedAt?: number) => void,
  ): Promise<void> {
    if (this.#hubAccountReloadTask) await this.#hubAccountReloadTask;
    if (!this.#activeBackend || this.#stopping) {
      throw new Error(this.reason || "Antigravity CLI 已断开");
    }
    return this.#activeBackend.setArchived(sessionId, archived, requireCurrent);
  }

  sessionConfiguration(cwd: string): Promise<SessionConfigurationCatalog> {
    if (this.#activeBackend) {
      return this.#activeBackend.sessionConfiguration(cwd);
    }
    return this.#ensureAcp().sessionConfiguration(cwd);
  }

  syncNotifications(runtimeId: string): void {
    this.#activeBackend?.syncNotifications(runtimeId);
  }

  announce(runtimeId?: string): void {
    this.#activeBackend?.announce(runtimeId);
  }

  directoryEntries(): RuntimeMetadata[] {
    return this.#activeBackend?.directoryEntries() ?? [];
  }

  readSessionEntry(
    runtimeId: string,
    sessionId: string,
    entryId: string,
  ): Promise<RemoteSessionEntry | undefined> {
    if (!this.#activeBackend) return Promise.resolve(undefined);
    return this.#activeBackend.readSessionEntry(runtimeId, sessionId, entryId);
  }

  async activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (this.#hubAccountReloadTask) await this.#hubAccountReloadTask;
    if (!this.#activeBackend || this.#stopping) {
      throw new ActivationError("agent_unsupported", this.reason || "Antigravity CLI 未连接");
    }
    return this.#activeBackend.activate(target, context);
  }

  prepareWorker(
    id: string,
    generation: string,
    requested: WorkerSelection,
    requireCurrent?: () => void,
  ): Promise<WorkerBinding> {
    if (!this.#activeBackend || this.#stopping) {
      return Promise.reject(new Error(this.reason || "Antigravity CLI 未连接"));
    }
    return this.#activeBackend.prepareWorker(id, generation, requested, requireCurrent);
  }

  workerConfigurationStamp(id: string): { generation: string; revision: number } | undefined {
    return this.#activeBackend?.workerConfigurationStamp(id);
  }

  sendWorkerPrompt(id: string, commandId: string, text: string, binding?: WorkerBinding): Promise<boolean> {
    if (!this.#activeBackend || this.#stopping) return Promise.resolve(false);
    return this.#activeBackend.sendWorkerPrompt(id, commandId, text, binding);
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    if (!this.#activeBackend || this.#stopping) return "offline";
    const dispatched = this.#activeBackend.dispatchCommand(runtimeId, commandId, command);
    if (dispatched === "offline" && this.#botAcp) {
      return this.#botAcp.dispatchCommand(runtimeId, commandId, command);
    }
    return dispatched;
  }
}
