import { fileChangeBoundary } from "./file-change-boundary.js";
import { piTurnConfiguration } from "./turn-configuration.js";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  InteractionBroker,
  PI_REMOTE_BROKER_QUERY,
  type InteractionCoordinator,
} from "@orbis/interaction-sdk";
import {
  prepareSessionSync, inputMutationError, configurationMutationError, RuntimeInputUnconfirmedError,
  RecoverableSessionSource,
  selectPreparedSessionSync,
  type PreparedSessionSync,
  type RuntimeEvent,
  type TurnConfiguration,
} from "@orbis/protocol";
import { RuntimeBridge, ToolActivityProducer, ToolContentReadError, createProcessToolContentStore, type ToolContentStore } from "@orbis/runtime-bridge";
import { loadRemoteControlConfig } from "./config.js";
import {
  createPiExtensionRuntimeDiagnostic,
  logPiExtensionRuntimeEvent,
} from "./runtime-log.js";
import {
  PhoneSendClaims,
  PiMessageStream,
  stripInlineMedia,
  messageToRemote,
  mergeTurnTimings,
  sessionEntriesFromEntries,
  turnTimingsFromEntries,
  processRuntimeId,
  runtimeContextSnapshot,
  runtimeHostname,
  sessionCatalogFromInfos,
} from "./pi-adapter.js";
import { createSessionCatalogCache } from "./session-catalog.js";
import { INTERNAL_SLASH_COMMAND, PiSlashCommandAdapter } from "./slash-commands.js";
import {
  RUNTIME_STATUS_RECONCILE_MS,
  statusToReconcile,
  type RuntimeActivity,
} from "./runtime-status.js";
import { formatRemoteTitle, TerminalRemoteIndicator } from "./terminal-status.js";
import { defaultLoopbackDescriptorPath, readLoopbackDescriptor, resolveRuntimeTransport } from "./loopback.js";
import type { RelayRuntimeConnectionState } from "./transport.js";
import {
  formatTurnDuration,
  PiTurnTiming,
  piTurnOutcome,
} from "./turn-timing.js";
import { PiTurnTimingStore } from "./turn-timing-store.js";

/**
 * 进程级单例标记：一个 Pi 进程里只允许一个活跃的扩展实例。
 *
 * 扩展可能经多条通道进入同一个进程（manifest 的 `pi.extensions`、Host spawn 的 `-e`、
 * 用户手配的路径）。它们是不同的模块 URL，各自求值、模块状态互不相通；不挡的话，
 * 两个实例会带着 `Symbol.for` 共享的同一个 runtimeId 各建一条 loopback 连接，
 * 在 Host 的 `#register` 处互相踢掉对方——TUI 标题永远显示 reconnecting。
 */
const ACTIVE_INSTANCE = Symbol.for("@orbis/orbis-extension-active");

type GlobalScope = { [key: symbol]: unknown };

const markInstanceActive = (): void => {
  (globalThis as GlobalScope)[ACTIVE_INSTANCE] = true;
};

export default function piRemoteControl(pi: ExtensionAPI): void {
  // A native catalog probe loads provider extensions but must not publish a
  // second ordinary runtime to this Host.
  if (process.env.ORBIS_CONFIGURATION_PROBE === "1") return;
  // When Host launches headless Pi as an Orbis Bot foreman engine, the classic
  // bridge extension must exit immediately without opening a duplicate loopback
  // connection while keeping user provider extensions and OAuth logins active.
  if (process.env.ORBIS_BOT_FOREMAN === "1") return;
  // 幂等守卫：已有活跃实例（manifest + `-e` 叠加、或双注册）时本次求值直接让位。
  // no-op 的实例不注册任何 handler，不会干扰活跃实例的生命周期。
  if ((globalThis as GlobalScope)[ACTIVE_INSTANCE] === true) {
    logPiExtensionRuntimeEvent("extension_duplicate_load_ignored", {
      entryPoint: import.meta.url,
    });
    return;
  }
  markInstanceActive();

  // This runs once for every extension load, including a successful /reload.
  // import.meta.url identifies the exact entry file that Pi evaluated.
  logPiExtensionRuntimeEvent("extension_loaded", {
    entryPoint: import.meta.url,
  });

  let bridge: RuntimeBridge | undefined;
  let fileReview: { id: string; sessionId: string; sourceTurnIds: string[]; anchorEntryId?: string;
    outcome: "completed" | "failed" | "cancelled" | "unknown" } | undefined;
  const finishFileReview = async (): Promise<void> => {
    const review = fileReview; fileReview = undefined;
    if (!review) return;
    await fileChangeBoundary({ phase: "finish", runtimeId: processRuntimeId(), sessionId: review.sessionId,
      reviewTurnId: review.id, sourceTurnIds: review.sourceTurnIds, outcome: review.outcome,
      ...(review.anchorEntryId ? { anchorEntryId: review.anchorEntryId } : {}) });
  };
  // 进程级：会话库列表的缓存（ADR-0035 §11）。listAll() 要扫完整库，不能每次连接都跑。
  const catalogCache = createSessionCatalogCache({
    load: async () => sessionCatalogFromInfos(await SessionManager.listAll()),
  });
  let broker: InteractionBroker | undefined;
  let currentContext: ExtensionContext | undefined;
  let slashCommandAdapter: PiSlashCommandAdapter | undefined;
  let activeSessionToken: symbol | undefined;
  let messageStream = new PiMessageStream();
  let phoneSends = new PhoneSendClaims();
  let sessionSource: RecoverableSessionSource | undefined;
  let toolProducer: ToolActivityProducer | undefined;
  let toolStore: ToolContentStore | undefined;
  let toolDisposal: Promise<void> = Promise.resolve();
  const projectEntries = (entries: readonly unknown[]): ReturnType<typeof sessionEntriesFromEntries> =>
    sessionEntriesFromEntries(entries, entry => {
      // ADR-0049 §2：手机发起的用户消息把 App id 带到持久行上（Pi 原生条目本身没有身份）。
      const messageId = messageStream.messageIdFor(entry["message"]);
      return messageId === undefined ? undefined : phoneSends.identityFor(messageId);
    }).map((entry, order) => toolProducer?.entry(entry, order) ?? entry);
  let lastNativeLeaf: string | null | undefined;
  const reconcileSource = (ctx: ExtensionContext, force = false): void => {
    if (!sessionSource) return;
    const leaf = ctx.sessionManager.getLeafId();
    if (!force && leaf === lastNativeLeaf) return;
    const entries = ctx.sessionManager.getEntries();
    const mappings = entries.flatMap(entry => {
      if (entry.type !== "message") return [];
      const messageId = messageStream.messageIdFor(entry.message);
      return messageId === undefined ? [] : [{ messageId, entryId: entry.id }];
    });
    sessionSource.transaction(() => {
      sessionSource?.reconcile(projectEntries(entries), leaf, mappings);
      lastNativeLeaf = leaf;
      if (ctx.isIdle() && sessionSource) {
        // Native idle is reached after persistence. It also repairs a locally missed message_end;
        // only history owns eligible messages then, including custom-message entries.
        const turn = sessionSource.snapshot().live.turn;
        sessionSource.replaceLive({ complete: true, turn: turn?.durationMs === undefined ? null : turn, messages: [], tools: [] });
        sessionSource.setAvailability(true, true);
      }
    });
  };
  /** ADR-0034 §4：事件载荷与 Entry 走同一条裁剪规则，工具结果里的 base64 不上线。 */
  const stripEventMedia = (event: RuntimeEvent): RuntimeEvent => {
    switch (event.type) {
      case "tool.started": return { ...event, arguments: stripInlineMedia(event.arguments) };
      case "tool.updated": return { ...event, partialResult: stripInlineMedia(event.partialResult) };
      case "tool.finished": return { ...event, result: stripInlineMedia(event.result) };
      default: return event;
    }
  };
  const publishSessionEvent = (event: RuntimeEvent, ctx = currentContext): void => {
    if (!sessionSource || !ctx) return;
    const stripped = toolProducer?.event(event) ?? stripEventMedia(event);
    sessionSource.transaction(() => {
      sessionSource?.observe(stripped);
      // ADR-0035 §3：只有原生历史真的可能变了才强制核对；tool.started/updated 不改历史。
      reconcileSource(ctx, event.type === "message.finished" || event.type === "turn.finished" || event.type === "tool.finished");
    });
    // S39 / SC60: terminal evidence must reach the source before settled/queued
    // work can replace it inside the streaming coalescing window.
    if (event.type === "turn.started" || event.type === "turn.finished") sessionSource.flushPending();
  };
  let connectionState: RelayRuntimeConnectionState = "closed";
  let runtimeActivity: RuntimeActivity = "idle";
  let compacting = false;
  const stopWaiters = new Map<symbol, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const settleStops = (owner: symbol | undefined, error?: Error): void => {
    if (!owner) return;
    const waiter = stopWaiters.get(owner);
    if (!waiter) return;
    stopWaiters.delete(owner); clearTimeout(waiter.timer);
    if (error) waiter.reject(error); else waiter.resolve();
  };
  let liveTurnTimer: ReturnType<typeof setInterval> | undefined;
  let liveTurnStartedAt: number | undefined;
  let turnTimingStore: PiTurnTimingStore | undefined;
  // 队列接管（对齐 codex-runtime 的 #drainQueue）：忙时的插入消息由扩展持有，
  // agent_settled（Pi 彻底空闲）时出队投递。每个会话在 session_start 里重绑。
  let drainQueuedSends: () => Promise<void> = async () => {};
  const stopLiveTurn = (ctx: ExtensionContext | undefined = currentContext): void => {
    if (liveTurnTimer !== undefined) clearInterval(liveTurnTimer);
    liveTurnTimer = undefined;
    liveTurnStartedAt = undefined;
    ctx?.ui.setWorkingMessage(undefined);
  };
  const updateLiveTurn = (ctx: ExtensionContext): void => {
    if (liveTurnStartedAt === undefined) return;
    const durationMs = Math.max(0, Date.now() - liveTurnStartedAt);
    ctx.ui.setWorkingMessage(`耗时 ${formatTurnDuration(durationMs)} · 进行中`);
  };
  const startLiveTurn = (ctx: ExtensionContext, startedAt: number): void => {
    stopLiveTurn(ctx);
    liveTurnStartedAt = startedAt;
    updateLiveTurn(ctx);
    liveTurnTimer = setInterval(() => updateLiveTurn(ctx), 1_000);
  };
  const turnTiming = new PiTurnTiming();
  let currentTurnConfiguration: TurnConfiguration | null = null;
  const observeTurnConfiguration = (message: unknown): void => {
    if (currentTurnConfiguration === null) return;
    const next = piTurnConfiguration(currentTurnConfiguration.turnId, message);
    if (next === undefined || JSON.stringify(next) === JSON.stringify(currentTurnConfiguration)) return;
    currentTurnConfiguration = next;
    bridge?.refreshMetadata();
  };
  const terminalIndicator = new TerminalRemoteIndicator((frame) => {
    const ctx = currentContext;
    if (!ctx) return;
    const cwd = basename(ctx.sessionManager.getCwd() || ctx.cwd) || "Pi";
    const sessionName = ctx.sessionManager.getSessionName();
    const baseTitle = sessionName ? `π - ${sessionName} - ${cwd}` : `π - ${cwd}`;
    ctx.ui.setTitle(formatRemoteTitle(baseTitle, frame));
  });
  const updateTerminalIndicator = (): void => {
    if (connectionState === "closed") {
      terminalIndicator.clear();
    } else if (connectionState === "error") {
      terminalIndicator.set("error");
    } else if (connectionState === "connecting" || connectionState === "reconnecting") {
      terminalIndicator.set(connectionState);
    } else if (runtimeActivity === "running") {
      terminalIndicator.set("running");
    } else if (runtimeActivity === "waiting") {
      terminalIndicator.set("waiting");
    } else {
      terminalIndicator.set("connected");
    }
  };
  /**
   * 运行状态的唯一发布口。
   *
   * 手机端角标读的是 `runtime.status`，而它是纯增量事件：链路上丢掉一帧（重连、换路径、
   * 重建握手都在丢），角标就停在旧值，之后没有任何事件会去补发它。所以状态只能由一个
   * 统一的出口发布，配合下面的修复节拍收敛。
   */
  const publishRuntimeStatus = (status: RuntimeActivity): void => {
    // A remote/local interaction owns the turn while it is active. Lifecycle events
    // that arrive around it must not overwrite the waiting state with "running".
    const effectiveStatus: RuntimeActivity = broker?.hasActiveInteractions && status !== "waiting"
      ? "waiting"
      : status;
    const changed = runtimeActivity !== effectiveStatus;
    runtimeActivity = effectiveStatus;
    // 内部用短名 `waiting`，线上状态是 `waiting_local_interaction`。
    bridge?.setStatus(effectiveStatus === "waiting" ? "waiting_local_interaction" : effectiveStatus);
    updateTerminalIndicator();
    // 只在变化时记录：手机上「运行中」卡住时，这里能区分「电脑端就没发对」与「发了没到」。
    if (changed) {
      void logPiExtensionRuntimeEvent(
        "runtime.status.published",
        { status: effectiveStatus, idle: currentContext?.isIdle() ?? true },
        currentContext?.cwd === undefined ? {} : { cwd: currentContext.cwd },
      );
    }
  };
  /**
   * 状态修复节拍。
   *
   * `runtime.status` 丢一帧后，手机只能在重连时靠 metadata 快照自愈；如果链路一直活着，
   * 角标就会一直停在旧值——「compact 完一直显示运行中」正是这个形状。这里按固定节拍重报
   * 权威状态，让角标最晚一个节拍收敛。
   */
  let statusReconcileTimer: ReturnType<typeof setInterval> | undefined;
  const stopStatusReconcile = (): void => {
    if (statusReconcileTimer !== undefined) clearInterval(statusReconcileTimer);
    statusReconcileTimer = undefined;
  };
  const startStatusReconcile = (): void => {
    stopStatusReconcile();
    const timer = setInterval(() => {
      const status = statusToReconcile(runtimeActivity, currentContext?.isIdle() ?? true);
      if (status !== undefined) bridge?.setStatus(status);
      if (currentContext && sessionSource) {
        sessionSource.transaction(() => {
          reconcileSource(currentContext!, true);
          if (currentContext!.isIdle()) sessionSource?.setAvailability(true, true);
        });
      }
    }, RUNTIME_STATUS_RECONCILE_MS);
    timer.unref?.();
    statusReconcileTimer = timer;
  };
  pi.registerCommand(INTERNAL_SLASH_COMMAND, {
    description: "Internal Orbis slash command dispatcher",
    handler: async (args, ctx) => {
      await slashCommandAdapter?.handleInternalCommand(args, ctx);
    },
  });

  const closeCurrentSession = (cancelPending = false): void => {
    const producer = toolProducer, contentStore = toolStore;
    toolProducer = undefined; toolStore = undefined;
    toolDisposal = toolDisposal.then(async () => { await producer?.dispose(); await contentStore?.dispose(); }).catch(() => undefined);
    stopStatusReconcile();
    broker?.close();
    bridge?.close();
    slashCommandAdapter?.close({ cancelPending });
    stopLiveTurn();
    bridge = undefined;
    sessionSource = undefined;
    lastNativeLeaf = undefined;
    slashCommandAdapter = undefined;
    broker = undefined;
    turnTiming.reset();
    currentTurnConfiguration = null;
    turnTimingStore = undefined;
    drainQueuedSends = async () => {};
    for (const owner of stopWaiters.keys()) settleStops(owner, new RuntimeInputUnconfirmedError("会话已切换，停止结果待核对"));
    compacting = false;
  };

  // Keep this process-lifetime listener across session replacement. The broker itself is replaced per session.
  pi.events.on(PI_REMOTE_BROKER_QUERY, (data) => {
    if (!broker || !data || typeof data !== "object") return;
    const query = data as { broker?: InteractionCoordinator };
    query.broker ??= broker;
  });

  pi.on("session_start", async (event, ctx) => {
    logPiExtensionRuntimeEvent(event.reason === "reload" ? "extension_reloaded" : "session_started", {
      reason: event.reason,
      sessionId: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
      previousSessionFile: event.previousSessionFile,
    }, { cwd: ctx.cwd });
    closeCurrentSession();
    await toolDisposal;
    const sessionToken = Symbol("orbis-session");
    activeSessionToken = sessionToken;
    // 时序防御：若 reload 是「先求值新实例 → 再 shutdown 旧实例」，新实例会被上面的
    // 幂等守卫 no-op，而旧实例的 shutdown 会清掉标记；活跃实例在这里重新断言，
    // 否则标记缺口会让后续任何一次求值误激活出第二个 bridge（回到互踢）。
    markInstanceActive();
    currentContext = ctx;
    runtimeActivity = ctx.isIdle() ? "idle" : "running";
    connectionState = "connecting";
    updateTerminalIndicator();
    let config;
    try {
      config = await loadRemoteControlConfig();
    } catch (error) {
      ctx.ui.notify(
        `Orbis is disabled: ${error instanceof Error ? error.message : "invalid configuration"}`,
        "error",
      );
      connectionState = "closed";
      updateTerminalIndicator();
      return;
    }
    if (!config || activeSessionToken !== sessionToken) {
      connectionState = "closed";
      updateTerminalIndicator();
      return;
    }
    // Capture only immutable session data. `ctx` becomes stale after this session
    // is replaced by /reload, while the old command may still log completion.
    const sessionLog = createPiExtensionRuntimeDiagnostic(ctx.cwd);
    messageStream = new PiMessageStream();
    phoneSends = new PhoneSendClaims();
    /**
     * ADR-0035 §8：翻页复用同一份预处理（条目索引 + 分支路径 + 显示投影）。
     *
     * 失效判据只有来源代次、条目数与 leaf：append 改条目数、内容修正换 epoch、翻页换 leaf。
     * 不能用“每次重算一遍看看变没变”，那正是每页 O(整段历史) 的来源。
     */
    let preparedCache: { key: string; prepared: PreparedSessionSync } | undefined;
    const preparedSession = (
      entries: readonly unknown[],
      sessionId: string,
      leaf: string | null,
      version: { epoch: string; ready: boolean },
    ): PreparedSessionSync => {
      const key = `${version.epoch}\u0000${entries.length}\u0000${leaf ?? ""}\u0000${version.ready ? 1 : 0}`;
      if (preparedCache?.key === key) return preparedCache.prepared;
      const prepared = prepareSessionSync(projectEntries(entries), sessionId, leaf, {
        sourceReady: version.ready,
      });
      preparedCache = { key, prepared };
      return prepared;
    };
    // ADR-0035 §15：流式期间把 patch 合并到 10 次/秒。手机每收到一条 patch 都要重新投影
    // 整段会话；90 次/秒会把主线程压死（现场：滚动掉帧 39%、每 2 秒一次 GC）。
    const source = new RecoverableSessionSource(ctx.sessionManager.getSessionId(), patch => {
      if (activeSessionToken === sessionToken) bridge?.publish(patch);
    }, { coalesceMs: 100, runtimeId: processRuntimeId, publishTools: event => { if (activeSessionToken === sessionToken) bridge?.publish(event); } });
    sessionSource = source;
    const sessionId = ctx.sessionManager.getSessionId();
    let toolHostId = (await readLoopbackDescriptor())?.hostId ?? "local";
    // A separate session producer avoids retaining raw values across extension replacement.
    const contentStore = await createProcessToolContentStore(join(dirname(defaultLoopbackDescriptorPath()), "temporary-content"),
      `pi:${processRuntimeId()}:${sessionId}`).catch(error => { sessionLog("tool_content_store_unavailable", { error: String(error) }); return undefined; });
    if (activeSessionToken !== sessionToken) { await contentStore?.dispose(); return; }
    toolStore = contentStore;
    const producer = new ToolActivityProducer({ ...(contentStore ? { store: contentStore } : {}),
      agent: () => ({ hostId: toolHostId, agentKind: "pi", sessionId }), runtimeId: processRuntimeId,
      source: () => ({ epoch: source.version.epoch, ready: activeSessionToken === sessionToken && source.version.ready }),
      native: (locator, signal) => {
        const entries = ctx.sessionManager.getEntries();
        if (entries.length > 65_536) throw new ToolContentReadError("content_unavailable");
        for (const entry of entries) {
          if (signal?.aborted) throw new ToolContentReadError("cancelled");
          if (entry.type !== "message") continue;
          const message = entry.message;
          if (locator.part === "result" && message.role === "toolResult" && message.toolCallId === locator.tool.toolCallId) {
            return { format: "json", value: message };
          }
          if (locator.part === "arguments" && message.role === "assistant") {
            const call = message.content.find(part => part.type === "toolCall" && part.id === locator.tool.toolCallId);
            if (call?.type === "toolCall") return { format: "json", value: call.arguments };
          }
        }
        return undefined;
      },
    });
    toolProducer = producer;
    source.transaction(() => {
      reconcileSource(ctx);
      // Reloading into a running turn cannot reconstruct its prefix through ExtensionContext.
      source.setAvailability(true, ctx.isIdle());
    });
    // 队列接管：忙时的插入消息不交给 Pi 的 deliverAs 队列（它不提供消费回执，
    // Host 只能靠文本匹配猜），由扩展持有、messageId 全程钉在元素上，
    // agent_settled 时亲手出队投递——delivered 是确定性事件。
    // steer = 打断当前 turn + 插队（与 codex-runtime 语义一致）。
    type QueuedSend = {
      messageId: string;
      content: Array<{ type: "text"; text: string }>;
      delivery: "steer" | "followUp";
    };
    const queuedSends: QueuedSend[] = [];
    let submitting = false;
    const ownsSession = (): boolean => bridge === sessionBridge;
    const nativeIdle = (): boolean => ownsSession() && !compacting && !submitting && currentContext?.isIdle() === true;
    const runtimeId = processRuntimeId();
    slashCommandAdapter = new PiSlashCommandAdapter(pi, () => currentContext, {
      completionScopeId: runtimeId,
      diagnostic: sessionLog,
    });
    const sessionSlashCommandAdapter = slashCommandAdapter;
    // 唯一的通道：本机 Host 的 loopback（见 resolveRuntimeTransport 的注释）。
    // Host 没起来时它只等待、不连接中继。
    // ADR-0035 §9/§14：发件积压或 Host 要求 resync 时，换新 epoch 重发基线。
    // Host 拒绝一条 patch 之后只会记住「需要恢复」；不给它新基线，它会永久拒绝后续增量。
    let needsBaseline = false;
    const reestablishBaseline = (): void => {
      if (activeSessionToken !== sessionToken) return;
      sessionSource?.reestablish();
      reconcileSource(ctx, true);
      source.setAvailability(true, ctx.isIdle());
      bridge?.refreshMetadata();
      sessionLog("runtime_baseline_republished", { detail: "new epoch" });
    };
    const transport = await resolveRuntimeTransport({
      onHostResolved: hostId => {
        if (hostId === toolHostId) return;
        toolHostId = hostId; producer.reset(); preparedCache = undefined;
        source.reestablish(); lastNativeLeaf = undefined; reconcileSource(ctx, true);
      },
      onConnectionStateChange: (state) => {
        connectionState = state;
        updateTerminalIndicator();
      },
      onOverflow: () => {
        needsBaseline = true;
        sessionLog("runtime_transport_overflow", { detail: "outbound backlog exceeded; dropping incremental patches" });
      },
      onDrained: () => {
        if (!needsBaseline || activeSessionToken !== sessionToken) return;
        needsBaseline = false;
        reestablishBaseline();
      },
      log: (line) => sessionLog("runtime_transport_selected", { detail: line }),
    });
    broker = new InteractionBroker(
      runtimeId,
      (remoteEvent) => bridge?.publish(remoteEvent),
      (active) => publishRuntimeStatus(active ? "waiting" : (currentContext?.isIdle() ? "idle" : "running")),
    );
    const sessionBridge: RuntimeBridge = new RuntimeBridge({
      toolContents: producer,
      metadata: () => {
        const host = runtimeHostname();
        const sessionName = pi.getSessionName()?.trim() || undefined;
        return {
          runtimeId,
          // Legacy display name for older Relay/APP versions. The APP now identifies a Runtime
          // by its hostname and working directory.
          name: basename(ctx.cwd) || "Pi runtime",
          cwd: ctx.cwd,
          status: broker?.hasActiveInteractions
            ? "waiting_local_interaction"
            : ctx.isIdle() ? "idle" : "running",
          sessionId: ctx.sessionManager.getSessionId(),
          sessionGraphSync: true,
          sessionLeafId: ctx.sessionManager.getLeafId(),
          ...(host === undefined ? {} : { hostname: host }),
          ...(sessionName === undefined ? {} : { sessionName }),
          // Model and context utilization power the APP composer status. They are re-read on every
          // metadata refresh, so a model switch or a finished turn updates them without a new event.
          ...runtimeContextSnapshot(ctx),
          currentTurnConfigurationSupported: true,
          currentTurnConfiguration,
        };
      },
      syncSession: (request) => {
        if (activeSessionToken !== sessionToken) throw new Error("session_replaced");
        // ADR-0035 §3/§8：翻历史页不改变任何状态，因此不 reconcile；其它 range 也只在
        // 原生历史真的可能变了（leaf 变了）时才核对，不再每次请求强制全历史重算。
        if (request.range !== "history") {
          source.transaction(() => {
            reconcileSource(ctx);
            if (ctx.isIdle()) source.setAvailability(true, true);
          });
        }
        // 响应要带 `source.seq`，所以必须先把合并窗口刷掉——否则客户端拿到的 knownState
        // 会在 100ms 后失效，sync 永远回不了 unchanged（ADR-0035 §15 的配套不变量）。
        source.flushPending();
        source.replayToolInventory();
        const entries = ctx.sessionManager.getEntries();
        const sessionId = ctx.sessionManager.getSessionId();
        const leaf = ctx.sessionManager.getLeafId();
        const snapshot = source.published();
        const prepared = preparedSession(
          entries, sessionId, request.targetLeafId ?? leaf, snapshot.version,
        );
        return selectPreparedSessionSync(
          prepared, request,
          mergeTurnTimings(turnTimingStore?.list() ?? [], turnTimingsFromEntries(entries)),
          snapshot,
        );
      },
      sessionCatalog: () => catalogCache.get(),
      // 有效忙 = Pi 在跑 || 扩展队列还有压着的消息。否则队列里还有 followUp 时，
      // 手机再来一条无 delivery 的消息会走空闲路径插队，顺序就乱了。
      isIdle: () => nativeIdle() && queuedSends.length === 0,
      inputState: () => ({ phase: currentContext?.isIdle() === true ? "idle" : "running", compacting,
        starting: submitting, queueDepth: queuedSends.length, offline: !ownsSession() }),
      sendUserMessage: async (text, delivery, messageId, attachments) => {
        // 附件作为独立的 text part 跟在用户正文后面：用户消息正文保持原样，
        // agent 仍能拿到每个文件的电脑端路径（路径由上传端保证唯一）。
        const content = [{ type: "text" as const, text }];
        for (const path of attachments ?? []) {
          content.push({ type: "text" as const, text: `[附件] ${path}` });
        }
        // 空闲直通（bridge 只在有效空闲时才允许无 delivery 到这里），立即开新 turn。
        if (delivery === undefined) {
          if (!nativeIdle()) throw new Error("runtime_busy");
          submitting = true;
          if (messageId !== undefined) phoneSends.expect(messageId, content);
          try { await pi.sendUserMessage(content); }
          catch (error) {
            if (messageId !== undefined) phoneSends.forget(messageId);
            throw error;
          } finally { submitting = false; if (ownsSession()) void drainQueuedSends(); }
          return;
        }
        // 忙时接管：不入 Pi 的队列，出队时用 queueId 调 deliverQueued 回执。
        const entry: QueuedSend = { messageId: messageId ?? randomUUID(), content, delivery };
        if (entry.delivery === "steer") {
          queuedSends.unshift(entry);
          // steer = 打断当前回合，agent_settled 后 drain 会立刻把它送上。
          currentContext?.abort();
        } else {
          queuedSends.push(entry);
        }
        // 竞态兜底：bridge 判忙到入队之间 Pi 可能刚好空了（或队列里本就压着消息
        // 而此时 Pi 空闲）——不会再有 agent_settled 来触发 drain，这里补一发。
        // Pi 忙时它是 no-op（isIdle false），由 agent_settled 接手。
        if (currentContext?.isIdle() ?? true) void drainQueuedSends();
      },
      cancelQueuedMessage: (messageId) => {
        // 队列在扩展手里，取消是真实的：还在队列里就移除（bridge 负责发 cancelled）；
        // 已出队/不存在则不可取消。
        const index = queuedSends.findIndex((entry) => entry.messageId === messageId);
        if (index < 0) return { ok: false as const, error: "not_cancelable", status: "not_cancelable" as const };
        queuedSends.splice(index, 1);
        return { ok: true as const };
      },
      abort: () => new Promise<void>((resolve, reject) => {
        if (!ownsSession() || !currentContext) { reject(new Error("runtime_offline")); return; }
        if (stopWaiters.has(sessionToken)) { reject(new Error("停止正在处理中")); return; }
        const timer = setTimeout(() => settleStops(sessionToken, new RuntimeInputUnconfirmedError("停止结果尚未确认，请核对会话")), 60_000);
        timer.unref(); stopWaiters.set(sessionToken, { resolve, reject, timer });
        try { currentContext.abort(); } catch (error) { settleStops(sessionToken, error instanceof Error ? error : new Error(String(error))); }
      }),
      capabilities: async () => ({
        commands: await sessionSlashCommandAdapter.commands(),
      }),
      executeSlashCommand: (name, args) => {
        const effect = name === "quit" ? "close" : !args.trim() && ["name", "tree", "model", "session", "stats"].includes(name) ? "read" : "write";
        const state = { phase: currentContext?.isIdle() === true ? "idle" as const : "running" as const, compacting,
          starting: submitting, queueDepth: queuedSends.length, offline: !ownsSession() };
        const error = ["model", "thinking"].includes(name) ? configurationMutationError(state) : inputMutationError(state, effect);
        if (error) return Promise.reject(new Error(error));
        return sessionSlashCommandAdapter.execute(name, args);
      },
      recordSlashCommandCompletion: (completion) => sessionSlashCommandAdapter.recordCompletion(completion),
      takeSlashCommandCompletions: () => sessionSlashCommandAdapter.takeCompletions(),
    }, transport, {
      respond: (requestId, extensionId, response) => broker?.respond(requestId, extensionId, response) ?? false,
      disconnected: () => broker?.disconnected(),
      closed: () => broker?.closed(),
      resync: (reason) => {
        broker?.resync();
        // Host 只在真的拒绝了增量时才要基线；重连/通知对齐不该让客户端白刷一遍历史。
        if (reason === "model_baseline_required") reestablishBaseline();
      },
    }, sessionLog);
    bridge = sessionBridge;
    // Keep accepted until native submission succeeds; failure must still be able to reject it.
    drainQueuedSends = async () => {
      if (!nativeIdle()) return;
      submitting = true;
      try {
        while (queuedSends.length > 0 && ownsSession() && !compacting && currentContext?.isIdle() === true) {
          const next = queuedSends.shift();
          if (!next) break;
          phoneSends.expect(next.messageId, next.content);
          try {
            await pi.sendUserMessage(next.content);
            sessionBridge.deliverQueued(next.messageId);
          } catch (error) {
            phoneSends.forget(next.messageId);
            sessionBridge.failQueued(next.messageId, error instanceof Error ? error.message : "message_rejected");
          }
        }
      } finally { submitting = false; }
    };
    turnTimingStore = new PiTurnTimingStore(
      ctx.sessionManager.getSessionFile(),
      ctx.sessionManager.getSessionId(),
    );
    await turnTimingStore.load();
    if (event.reason === "fork" && event.previousSessionFile !== undefined) {
      const previousTimingStore = new PiTurnTimingStore(event.previousSessionFile);
      await previousTimingStore.load();
      await turnTimingStore.import(previousTimingStore.list()).catch(() => {});
    }
    sessionSlashCommandAdapter.onCompletionAvailable(() => sessionBridge.flushCommandCompletions());
    await sessionBridge.start();
    if (activeSessionToken !== sessionToken) {
      sessionBridge.close();
      return;
    }
    startStatusReconcile();
    if (activeSessionToken !== sessionToken) {
      sessionBridge.close();
      return;
    }
    sessionBridge.sessionStarted(event.reason);
  });

  pi.on("session_info_changed", async () => {
    catalogCache.invalidate();
    updateTerminalIndicator();
    bridge?.refreshMetadata();
    await bridge?.refreshCapabilities();
    await bridge?.refreshSessionCatalog();
  });

  // Desktop tree navigation also changes the phone's active path and selected position.
  pi.on("session_tree", async (_event, ctx) => {
    catalogCache.invalidate();
    reconcileSource(ctx, true);
    bridge?.refreshMetadata();
    await bridge?.refreshCapabilities();
  });

  // Compaction rewrites the active branch, so the context percentage and tree are stale
  // until the next turn. Refresh them as soon as Pi reports the outcome.
  pi.on("session_before_compact", async (_event, ctx) => {
    compacting = true;
    bridge?.publish({ type: "execution.activity", retry: "unavailable", compaction: { phase: "running" } });
    bridge?.refreshMetadata();
    publishRuntimeStatus(ctx.isIdle() ? "idle" : "running");
  });

  pi.on("session_compact", async (_event, ctx) => {
    compacting = false;
    if (ctx.isIdle()) settleStops(activeSessionToken);
    bridge?.publish({ type: "execution.activity", retry: "unavailable", compaction: { phase: "idle" } });
    reconcileSource(ctx, true);
    bridge?.refreshMetadata();
    publishRuntimeStatus(currentContext?.isIdle() === false ? "running" : "idle");
    await bridge?.refreshCapabilities();
    await drainQueuedSends();
  });

  pi.on("session_compact_failed", async (event) => {
    compacting = false;
    bridge?.publish({ type: "execution.activity", retry: "unavailable", compaction: {
      phase: "failed", ...(event.errorMessage === undefined ? {} : { detail: event.errorMessage.slice(0, 512) }),
    } });
    bridge?.refreshMetadata();
    publishRuntimeStatus(currentContext?.isIdle() === false ? "running" : "idle");
    await drainQueuedSends();
  });

  pi.on("session_shutdown", async (event) => {
    logPiExtensionRuntimeEvent("session_shutdown", {
      reason: event.reason,
      sessionId: currentContext?.sessionManager.getSessionId(),
      targetSessionFile: event.targetSessionFile,
    }, currentContext?.cwd === undefined ? {} : { cwd: currentContext.cwd });
    await finishFileReview();
    activeSessionToken = undefined;
    closeCurrentSession(event.reason === "quit");
    await toolDisposal;
    // 让位：shutdown 之后进程内没有活跃实例了，后续求值（reload/换会话）可以重新接管。
    (globalThis as GlobalScope)[ACTIVE_INSTANCE] = false;
    terminalIndicator.clear();
    connectionState = "closed";
    currentContext = undefined;
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    await finishFileReview();
    const review = { id: randomUUID(), sessionId: ctx.sessionManager.getSessionId(), sourceTurnIds: [], outcome: "unknown" as const };
    fileReview = review;
    await fileChangeBoundary({ phase: "begin", runtimeId: processRuntimeId(), sessionId: review.sessionId, reviewTurnId: review.id });
  });

  pi.on("agent_start", async () => {
    publishRuntimeStatus("running");
  });

  pi.on("agent_settled", async (_event, ctx) => {
    currentTurnConfiguration = null;
    await finishFileReview();
    settleStops(activeSessionToken);
    stopLiveTurn(ctx);
    // Pi's turn_end is the authoritative completion event. Clear the local
    // correlation state here as a fallback for aborted turns with no end event.
    turnTiming.reset();
    sessionSource?.transaction(() => {
      reconcileSource(ctx);
      if (sessionSource) {
        const live = sessionSource.snapshot().live;
        sessionSource.replaceLive({ ...live, complete: true, turn: live.turn?.durationMs === undefined ? null : live.turn });
      }
      sessionSource?.setAvailability(true, true);
    });
    publishRuntimeStatus("idle");
    // Pi 彻底空闲（没有重试/压缩/排队续跑会再发生）→ 亲手投递队列里压着的消息。
    // 与 codex 的 turn/completed → #drainQueue 边界同构。
    await drainQueuedSends();
    await bridge?.refreshCapabilities();
  });

  pi.on("turn_start", async (event, ctx) => {
    const started = turnTiming.start(event.turnIndex, event.timestamp);
    currentTurnConfiguration = { turnId: started.turnId };
    if (fileReview && fileReview.sourceTurnIds.length < 128) fileReview.sourceTurnIds.push(started.turnId);
    startLiveTurn(ctx, started.startedAt);
    publishSessionEvent(started, ctx);
    bridge?.refreshMetadata();
  });

  pi.on("turn_end", async (event, ctx) => {
    const messageId = messageStream.messageIdFor(event.message);
    const branch = ctx.sessionManager.getBranch();
    // Pi appends each message as it ends and fires `turn_end` once everything this turn produced is
    // persisted, so this is the first point where every entry of the turn can be paired with the
    // temporary id streamed for it. Publishing the whole mapping keeps the APP from guessing which
    // persisted row corresponds to which streamed row.
    const persistedMessages = messageStream.persistedMessageMappings(branch);
    const persistedMessageId = persistedMessages.find((mapping) => mapping.messageId === messageId)?.entryId
      ?? [...branch].reverse().find((candidate) =>
        candidate.type === "message" && candidate.message === event.message
      )?.id ?? [...branch].reverse().find((candidate) =>
        candidate.type === "message" && candidate.message.role === "assistant"
      )?.id;
    if (fileReview) {
      const reviewAnchor = persistedMessages.find(mapping => mapping.messageId === messageId)?.entryId
        ?? [...branch].reverse().find(candidate => candidate.type === "message" && candidate.message === event.message)?.id;
      if (reviewAnchor) fileReview.anchorEntryId = reviewAnchor;
      else delete fileReview.anchorEntryId;
      const reason = (event.message as { stopReason?: string }).stopReason;
      fileReview.outcome = reason === "aborted" ? "cancelled" : reason === "error" ? "failed" : "completed";
    }
    const finished = turnTiming.finish(event.turnIndex, messageId, persistedMessageId, persistedMessages,
      piTurnOutcome((event.message as { stopReason?: string }).stopReason));
    if (finished) {
      currentTurnConfiguration = null;
      stopLiveTurn(ctx);
      const persistedTimingMessageId = persistedMessageId ?? messageId;
      void turnTimingStore?.record({
        turnId: finished.turnId,
        startedAt: finished.startedAt,
        durationMs: finished.durationMs,
        ...(finished.turnIndex === undefined ? {} : { turnIndex: finished.turnIndex }),
        ...(persistedTimingMessageId === undefined ? {} : { messageId: persistedTimingMessageId }),
      }).catch(() => {});
      publishSessionEvent(finished, ctx);
    }
    // Turn completion persists the latest branch entries and can move the leaf.
    reconcileSource(ctx);
    bridge?.refreshMetadata();
  });

  pi.on("message_start", async (event, ctx) => {
    observeTurnConfiguration(event.message);
    const entry = [...ctx.sessionManager.getBranch()].reverse().find((candidate) =>
      candidate.type === "message" && candidate.message === event.message
    );
    publishSessionEvent(phoneSends.started(event.message, messageStream.started(event.message, entry?.id)), ctx);
  });

  pi.on("message_update", async (event) => {
    observeTurnConfiguration(event.message);
    const update = messageStream.updated(event.assistantMessageEvent, event.message);
    if (!update) return;
    sessionSource?.transaction(() => {
      // Full native partial message includes accumulated thinking and parsed tool arguments.
      // It is independent from which deltas made it across the transport.
      const message = messageToRemote(update.messageId, event.message);
      sessionSource?.upsertMessage({ message: toolProducer?.message(message) ?? message, finished: false, contentComplete: true });
    });
  });

  pi.on("message_end", async (event, ctx) => {
    observeTurnConfiguration(event.message);
    publishSessionEvent(phoneSends.finished(messageStream.finished(event.message)), ctx);
  });

  pi.on("model_select", async () => {
    bridge?.refreshMetadata();
    await bridge?.refreshCapabilities();
  });

  pi.on("thinking_level_select", async () => {
    bridge?.refreshMetadata();
    await bridge?.refreshCapabilities();
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    publishSessionEvent({
      type: "tool.started",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      arguments: event.args,
    }, ctx);
  });

  pi.on("tool_execution_update", async (event, ctx) => {
    publishSessionEvent({
      type: "tool.updated",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      partialResult: event.partialResult,
    }, ctx);
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    publishSessionEvent({
      type: "tool.finished",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      result: event.result,
      isError: event.isError,
    }, ctx);
  });

  pi.on("ui_prompt_start", async (event) => {
    if (broker?.hasActiveInteractions) return;
    publishRuntimeStatus("waiting");
    bridge?.publish({
      type: "local_interaction.required",
      kind: event.kind,
      ...(event.title === undefined ? {} : { title: event.title }),
    });
  });

  pi.on("ui_prompt_end", async () => {
    publishRuntimeStatus(currentContext?.isIdle() === false ? "running" : "idle");
  });

  pi.registerCommand("remote-status", {
    description: "Show whether this Pi runtime is connected to remote control",
    handler: async (_args, ctx) => {
      ctx.ui.notify(bridge ? "Orbis is enabled for this runtime" : "Orbis is disabled", "info");
    },
  });
}

export { loadRemoteControlConfig } from "./config.js";
export {
  REMOTE_TURN_STARTED_CUSTOM_TYPE,
  REMOTE_TURN_TIMING_CUSTOM_TYPE,
  PiMessageStream,
  sessionCatalogFromInfos,
  sessionGraphFromEntries,
  turnTimingsFromEntries,
} from "./pi-adapter.js";
export { RelayRuntimeTransport } from "./transport.js";
export { LoopbackHostTransport, readLoopbackDescriptor } from "./loopback.js";
export { PiSlashCommandAdapter } from "./slash-commands.js";

