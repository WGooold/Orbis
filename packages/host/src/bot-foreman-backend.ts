import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  BotThinkingLevelSchema,
  ORBIS_DEFAULT_BOT_ID,
  RecoverableSessionSource,
  SessionSyncPreparer,
  WIRE_LIVE_LIMIT_BYTES,
  botRuntimeId,
  isBotRuntimeId,
  parseBotIdFromRuntimeId,
  type BotEngineKind,
  type BotStatus,
  type ChatMessage,
  type InteractionRequest,
  type PermissionManagement,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeMetadata,
  type RuntimePermissions,
  type RuntimeSlashCommand,
  type SessionSourceEpoch,
} from "@orbis/protocol";
import { ToolContentReadError, type ToolContentReader, type ToolContentStore } from "@orbis/runtime-bridge";
import type { CommandDispatch } from "./agent-backend.js";
import type { BotCoreTranscriptMessage } from "./bot-core-engine.js";
import { buildSegmentedStandbyEntries } from "./bot-engine.js";
import { normalizeBackgroundAssistantText, type ManagedSessionTurnOutcome } from "./session-profile.js";
import type {
  BotEngineAdapter,
  BotEngineCapabilities,
  BotEngineEvent,
  BotEngineInteractionReply,
  BotEngineInteractionRequest,
  BotManagedSessionHost,
} from "./bot-engine.js";
import type { BotNotice } from "./bot-background-events.js";
import type { ActiveTurnConnectorContext } from "./bot-connectors/connector-runtime.js";
import type { BotManager } from "./bot-manager.js";
import { botPromptWithAttachments } from "./bot-user-message.js";
import { withUploadedAttachments } from "./user-attachment-references.js";
import { localHostname } from "./sessions.js";

type PromptCommand = Extract<RuntimeCommand, { type: "user_message" }>;
type DeliveryMode = NonNullable<PromptCommand["delivery"]>;

type QueuedMessage = {
  id: string;
  command: PromptCommand;
  delivery: DeliveryMode;
  internalPrompt?: string;
};

type QueueEvent = Extract<RuntimeEvent, { type: "message.queued" }>;

type Receipt = {
  fingerprint: string;
  status: "pending" | "success" | "failure" | "cancelled";
};

type ActiveTurn = {
  id: string;
  startedAt: number;
  user?: ChatMessage;
  userCommitted: boolean;
  assistant?: ChatMessage;
  hasAssistantContent: boolean;
  persistedMessages: { messageId: string; entryId: string }[];
};

// The queue, receipts and stop requests belong to the entire prompt, not to an
// individual Pi model/tool turn. Only the first turn owns the user message.
type ActiveRun = {
  silentTrigger: boolean;
  userId: string;
  turn: ActiveTurn;
  commands: Set<string>;
  stops: Set<string>;
  stopping: boolean;
  delivered: boolean;
  syntheticErrorReply: boolean;
  queued?: QueuedMessage;
};

type PendingEngineInteraction = {
  request: BotEngineInteractionRequest;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};

type ActiveBotSession = {
  botId: string;
  runtimeId: string;
  manager: BotManager;
  adapter: BotEngineAdapter;
  managed: BotManagedSessionHost | undefined;
  skillCommands: RuntimeSlashCommand[];
  engineKind: BotEngineKind;
  botName: string;
  selectedModel: string;
  homeDir: string;
  projectDirs: readonly string[];
  hostname: string;
  entries: RemoteSessionEntry[];
  source: RecoverableSessionSource;
  preparer: SessionSyncPreparer;
  receipts: Map<string, Receipt>;
  queue: QueuedMessage[];
  deliveries: Map<string, QueueEvent>;
  pendingInteractions: Map<string, PendingEngineInteraction>;
  remoteResolvedInteractions: Set<string>;
  run: ActiveRun | undefined;
  capabilityRevision: number;
  lastCapabilities?: BotEngineCapabilities;
  unsubscribeEngine: () => void;
};

export interface BotForemanBackendOptions {
  hostId: string;
  resolveBotManager: (botId: string) => Promise<BotManager | null>;
  listBotManagers: () => Promise<readonly BotManager[]>;
  onBotStateChanged?: (botId: string) => void;
  /** Override pending interaction expiry window (defaults to 10 minutes). */
  interactionTtlMs?: number;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const NO_MODEL_REPLY =
  "电脑端当前尚未配置可用的模型供应商凭据。请在电脑端 Orbis Host 的「供应商」页面启用任意模型供应商（如 Pi、Claude、Codex、DeepSeek、OpenCode 或 Kimi），即可直接对话调度；顶部工作台的零 Token 旁路跟踪与审批功能当前仍可正常使用。";

const DEFAULT_INTERACTION_TTL_MS = 10 * 60_000;

function toWireInteractionRequest(
  runtimeId: string,
  entry: PendingEngineInteraction,
): InteractionRequest {
  const { request, expiresAt } = entry;
  const base = {
    runtimeId,
    requestId: request.requestId,
    extensionId: request.extensionId.trim() || "bot-engine",
    title: request.title.trim() || "需要确认",
    ...(request.description ? { description: request.description } : {}),
    expiresAt,
  };
  if (request.kind === "select") {
    const options =
      request.options && request.options.length > 0
        ? request.options.map((opt) => ({
            value: opt.value,
            label: opt.label,
            ...(opt.description ? { description: opt.description } : {}),
          }))
        : [
            { value: "allow", label: "允许" },
            { value: "deny", label: "拒绝" },
          ];
    return { ...base, kind: "select", options };
  }
  if (request.kind === "input") {
    return { ...base, kind: "input" };
  }
  return { ...base, kind: "confirm" };
}

function toEngineInteractionReply(
  response: Extract<RuntimeCommand, { type: "interaction.respond" }>["response"],
): BotEngineInteractionReply {
  switch (response.kind) {
    case "confirm":
      return { decision: "confirm", confirmed: response.value };
    case "select":
      return { decision: "select", value: response.value };
    case "input":
      return { decision: "input", value: response.value };
    case "multi-select":
      return response.values.length > 0
        ? { decision: "select", value: response.values[0]! }
        : { decision: "cancel" };
    case "questionnaire":
    case "cancel":
      return { decision: "cancel" };
  }
}

function noticeMessage(notice: BotNotice): ChatMessage {
  return { messageId: `bot-notice:${notice.id}`, role: "assistant", timestamp: notice.timestamp,
    content: [{ type: "text", text: notice.text }] };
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

// Leave room in the live preview for the turn, user message and active tools.
const assistantSegment = new Uint8Array(WIRE_LIVE_LIMIT_BYTES / 2);
const encoder = new TextEncoder();

// Split assistant text into <= 4 KiB UTF-8 segments without splitting multi-byte chars or surrogate pairs.
function* assistantTextParts(previous: ChatMessage | undefined, text: string) {
  const last = previous?.content[0];
  let prefix = last?.type === "text" ? last.text : "";
  while (text) {
    const count = encoder.encodeInto(text, assistantSegment.subarray(Buffer.byteLength(prefix))).read;
    if (count) {
      const delta = text.slice(0, count);
      yield { start: !prefix, delta, content: [{ type: "text" as const, text: prefix + delta }] };
      text = text.slice(count);
    }
    prefix = "";
  }
}

async function loadImageAttachments(paths: readonly string[] | undefined): Promise<{
  images: ImageContent[];
  nonImagePaths: string[];
}> {
  const images: ImageContent[] = [];
  const nonImagePaths: string[] = [];
  if (!paths || paths.length === 0) return { images, nonImagePaths };
  for (const rawPath of paths) {
    const ext = extname(rawPath).toLowerCase();
    const mimeType = IMAGE_MIME_BY_EXT[ext];
    if (!mimeType || !isAbsolute(rawPath)) {
      nonImagePaths.push(rawPath);
      continue;
    }
    try {
      const buf = await readFile(rawPath);
      if (buf.byteLength > 0 && buf.byteLength <= 15 * 1024 * 1024) {
        images.push({
          type: "image",
          data: buf.toString("base64"),
          mimeType,
        });
      } else {
        nonImagePaths.push(rawPath);
      }
    } catch {
      nonImagePaths.push(rawPath);
    }
  }
  return { images, nonImagePaths };
}

/**
 * ADR-0107: Dedicated in-process AgentBackend hosting Orbis Bot sessions (`orbis-bot` and `orbis-bot:<botId>`)
 * directly on Pi Core (`BotCoreEngine`) without spawning external CLI processes.
 */
export class BotForemanBackend {
  readonly kind = "pi" as const;
  readonly #options: BotForemanBackendOptions;
  readonly #active = new Map<string, ActiveBotSession>();
  readonly #onlineGeneration = new Map<string, number>();
  readonly #ensuring = new Map<string, Promise<{ runtimeId: string; sessionId: string } | null>>();
  #interestedRuntimeIds = new Set<string>();
  #allPredictionsInterested = false;
  #toolStore: ToolContentStore | undefined;
  #toolHostId: string | undefined;
  #sink: (event: RuntimeEvent, runtimeId: string) => void = () => {};
  #stopped = false;

  onMetadataChange?: (metadata: RuntimeMetadata) => void;
  onOffline?: (metadata: RuntimeMetadata, reason: string) => void;

  readonly toolContents: ToolContentReader = {
    read: async (owner, request, signal) => {
      const session = this.#active.get(request.runtimeId);
      const reader = session?.managed?.toolContents;
      if (!reader) throw new ToolContentReadError("content_unavailable");
      return reader.read(owner, request, signal);
    },
    cancel: async (owner, readId) => {
      await this.#toolStore?.cancel(owner, readId);
    },
  };

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#toolStore = store;
    this.#toolHostId = hostId;
    for (const session of this.#active.values()) {
      session.managed?.setToolContentStore?.(store, hostId);
    }
  }

  constructor(options: BotForemanBackendOptions) {
    this.#options = options;
  }

  isReady(): boolean {
    return !this.#stopped;
  }

  ownsRuntime(runtimeId: string): boolean {
    return isBotRuntimeId(runtimeId);
  }

  conversationSource(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined {
    if (this.#stopped || runtimeId !== sessionId) return undefined;
    const session = this.#active.get(runtimeId);
    if (!session || session.managed) return undefined;
    return session.source.published().version;
  }

  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void {
    this.#sink = sink;
  }

  directoryEntries(): RuntimeMetadata[] {
    if (this.#stopped) return [];
    return [...this.#active.values()].map((s) => this.#metadata(s));
  }

  runtimeStatus(runtimeId: string | null): BotStatus {
    if (!runtimeId) return "offline";
    const session = this.#active.get(runtimeId);
    if (!session) return "offline";
    if (session.managed) {
      if (session.managed.hasPendingInteractions()) return "needs_you";
      return session.managed.isRunning() ? "running" : "idle";
    }
    this.#pruneExpiredInteractions(session);
    if (session.pendingInteractions.size > 0) return "needs_you";
    return session.run ? "running" : "idle";
  }

  async readSessionEntry(runtimeId: string, sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined> {
    if (runtimeId !== sessionId) return undefined;
    const session = this.#active.get(runtimeId);
    if (!session) return undefined;
    if (session.managed) return session.managed.readSessionEntry(entryId);
    return session.source.entry(entryId);
  }

  syncNotifications(runtimeId: string): void {
    const session = this.#active.get(runtimeId);
    if (!session) return;
    if (session.managed) {
      session.managed.syncNotifications();
      return;
    }
    this.#pruneExpiredInteractions(session);
    this.#sendInteractionSnapshot(session);
  }

  syncPredictionInterests(interestedRuntimeIds: ReadonlySet<string>, allInterested = false): void {
    this.#interestedRuntimeIds = new Set(interestedRuntimeIds);
    this.#allPredictionsInterested = allInterested;
    for (const [runtimeId, session] of this.#active) {
      session.managed?.setPredictionInterest?.(allInterested || interestedRuntimeIds.has(runtimeId));
    }
  }

  announce(runtimeId?: string): void {
    if (this.#stopped) return;
    const targets =
      runtimeId === undefined
        ? [...this.#active.values()]
        : this.#active.has(runtimeId)
          ? [this.#active.get(runtimeId)!]
          : [];
    for (const session of targets) {
      if (session.managed) {
        session.managed.announce();
        continue;
      }
      this.#pruneExpiredInteractions(session);
      void this.#emitCapabilities(session);
      this.#send(session, {
        type: "delivery.snapshot",
        items: [...session.deliveries.values()].map(({ queueId, text, delivery, state, error }) => ({
          queueId,
          text,
          delivery,
          state,
          ...(error ? { error } : {}),
        })),
        complete: true,
      });
      this.#sendInteractionSnapshot(session);
    }
  }

  #buildRestoredEntries(
    botId: string,
    manager: BotManager,
    restored: readonly BotCoreTranscriptMessage[],
  ): RemoteSessionEntry[] {
    return buildSegmentedStandbyEntries(botId, restored, manager.userNotices().map(noticeMessage));
  }

  async warmupAllEnabled(): Promise<void> {
    if (this.#stopped) return;
    const managers = await this.#options.listBotManagers();
    await Promise.all(
      managers.map(async (manager) => {
        const enabled = await manager.isEnabled();
        if (enabled) {
          await this.ensureBotOnline(manager.botId).catch(() => null);
        }
      }),
    );
  }

  ensureBotOnline(botId?: string | null): Promise<{ runtimeId: string; sessionId: string } | null> {
    return this.#activateBot(botId, false);
  }

  async #activateBot(botId: string | null | undefined, reset: boolean): Promise<{ runtimeId: string; sessionId: string } | null> {
    if (this.#stopped) return null;
    const normalizedId = botId?.trim() || ORBIS_DEFAULT_BOT_ID;
    const runtimeId = botRuntimeId(normalizedId);
    const existing = this.#active.get(runtimeId);
    if (existing) {
      return { runtimeId, sessionId: runtimeId };
    }
    const pending = this.#ensuring.get(runtimeId);
    if (pending) return pending;

    const activation = this.#onlineGeneration.get(runtimeId);
    const current = () => !this.#stopped && this.#onlineGeneration.get(runtimeId) === activation;
    const work = (async (): Promise<{ runtimeId: string; sessionId: string } | null> => {
      const manager = await this.#options.resolveBotManager(normalizedId);
      if (!manager || !current()) return null;
      const generation = manager.engineSessionGeneration;
      const valid = () => current() && manager.engineSessionGeneration === generation;
      // A cold reset owns the activation slot throughout cleanup. Neither a
      // concurrent subscription nor an old restore can announce pre-reset data.
      if (reset) {
        const adapter = await manager.ensureEngineAdapter();
        if (!valid() || manager.engineAdapter !== adapter) return null;
        await adapter.resetSession();
        if (!valid()) return null;
      }
      const config = await manager.readIdentityConfig();
      if (!config.enabled || !valid()) return null;
      await manager.ensureHome();

      const adapter = await manager.ensureEngineAdapter();
      if (!valid()) return null;
      const managed = adapter.managedSession;
      if (config.engineKind === "orbis") {
        await manager.coreEngine.setThinkingLevel(config.thinkingLevel);
        await manager.coreEngine.probeModel().catch(() => null);
      }
      const [restored, skillCommands] = await Promise.all([
        managed ? Promise.resolve([] as BotCoreTranscriptMessage[]) : adapter.readPersistedTranscript(),
        this.#loadSkillCommands(manager),
      ]);
      // A cold state read can overlap disable, delete, switch or Host shutdown.
      // Keep the final check and publication synchronous after the last await.
      if (!(await manager.isEnabled()) || !valid() || manager.engineAdapter !== adapter ||
          manager.engineKind !== config.engineKind) return null;
      const entries = managed ? [] : this.#buildRestoredEntries(normalizedId, manager, restored);

      const source = new RecoverableSessionSource(runtimeId, (event) => this.#sink(event, runtimeId), {
        coalesceMs: 40,
      });
      const session: ActiveBotSession = {
        botId: normalizedId,
        runtimeId,
        manager,
        adapter,
        managed,
        skillCommands,
        engineKind: config.engineKind,
        botName: config.name,
        selectedModel:
          config.engineKind === "orbis"
            ? (config.modelId ?? "auto")
            : (adapter.getCachedCapabilities().currentModel ?? ""),
        homeDir: manager.homeDir,
        projectDirs: config.projectDirs,
        hostname: localHostname(),
        entries,
        source,
        preparer: new SessionSyncPreparer(),
        receipts: new Map(),
        queue: [],
        deliveries: new Map(),
        pendingInteractions: new Map(),
        remoteResolvedInteractions: new Set(),
        run: undefined,
        capabilityRevision: 0,
        unsubscribeEngine: () => {},
      };

      this.#active.set(runtimeId, session);
      if (managed) {
        this.#attachManaged(session, managed);
        managed.setPredictionInterest?.(this.#allPredictionsInterested || this.#interestedRuntimeIds.has(runtimeId));
        await managed.hydrate?.();
        if (!valid() || this.#active.get(runtimeId) !== session || manager.engineAdapter !== adapter) {
          if (this.#active.get(runtimeId) === session) {
            managed.detachHost();
            this.#active.delete(runtimeId);
          }
          return null;
        }
      } else {
        this.#subscribeEngine(session);
        source.transaction(() => {
          source.reconcile(entries, entries.at(-1)?.entryId ?? null);
          source.setAvailability(true, true);
        });
      }
      this.#publishMetadata(session);
      this.announce(runtimeId);
      return { runtimeId, sessionId: runtimeId };
    })().finally(() => {
      if (this.#ensuring.get(runtimeId) === work) this.#ensuring.delete(runtimeId);
    });

    this.#ensuring.set(runtimeId, work);
    return work;
  }

  projectDirsOf(runtimeId: string): readonly string[] {
    return this.#active.get(runtimeId)?.projectDirs ?? [];
  }

  async refreshAllBots(): Promise<void> {
    if (this.#stopped) return;
    const managers = await this.#options.listBotManagers().catch(() => []);
    const botIds = new Set<string>(managers.map((m) => m.botId));
    for (const session of this.#active.values()) botIds.add(session.botId);
    for (const botId of botIds) {
      await this.refreshBotMetadata(botId).catch(() => undefined);
      this.#options.onBotStateChanged?.(botId);
    }
  }

  async refreshBotMetadata(botId: string): Promise<void> {
    const runtimeId = botRuntimeId(botId);
    const activation = this.#onlineGeneration.get(runtimeId);
    const session = this.#active.get(runtimeId);
    const manager = session?.manager ?? (await this.#options.resolveBotManager(botId));
    if (!manager) return;
    const generation = manager.engineSessionGeneration;
    const current = () => !this.#stopped && this.#onlineGeneration.get(runtimeId) === activation &&
      manager.engineSessionGeneration === generation && this.#active.get(runtimeId) === session;
    const config = await manager.readIdentityConfig();
    if (!current()) return;
    if (!config.enabled) {
      await this.takeBotOffline(botId, "bot_disabled");
      return;
    }
    if (!session) {
      await this.ensureBotOnline(botId);
      return;
    }
    const [adapter, skillCommands] = await Promise.all([
      manager.ensureEngineAdapter(),
      this.#loadSkillCommands(manager),
    ]);
    const ownsAdapter = () => current() && manager.engineAdapter === adapter && manager.engineKind === config.engineKind;
    if (!ownsAdapter()) return;
    session.skillCommands = skillCommands;
    session.botName = config.name;
    session.projectDirs = config.projectDirs;
    if (session.adapter !== adapter || session.engineKind !== config.engineKind) {
      if (session.managed) {
        await session.managed.stop().catch(() => undefined);
        session.managed.detachHost();
      } else {
        this.#declineQueue(session);
        const activeRun = session.run;
        if (activeRun) {
          activeRun.stopping = true;
          await session.adapter.abort().catch(() => undefined);
          if (session.run === activeRun) this.#finishRun(session, "cancelled");
        }
      }
      session.unsubscribeEngine();
      this.#clearPendingInteractions(session);
      if (!ownsAdapter()) return;
      this.#send(session, { type: "interaction.snapshot", requests: [] });
      session.adapter = adapter;
      session.managed = adapter.managedSession;
      session.engineKind = config.engineKind;
      if (session.managed) {
        session.unsubscribeEngine = () => {};
        this.#attachManaged(session, session.managed);
        await session.managed.hydrate?.();
        if (!ownsAdapter() || session.adapter !== adapter) return;
      } else {
        this.#subscribeEngine(session);
        const restored = await adapter.readPersistedTranscript();
        // The same runtime can now belong to a different engine or reset session.
        if (!ownsAdapter() || session.adapter !== adapter) return;
        session.entries = this.#buildRestoredEntries(session.botId, manager, restored);
        session.source.transaction(() => {
          session.source.reconcile(session.entries, session.entries.at(-1)?.entryId ?? null);
          session.source.setAvailability(true, true);
        });
        session.source.flushPending();
      }
    }
    if (config.engineKind === "orbis") {
      await manager.coreEngine.setThinkingLevel(config.thinkingLevel);
      await manager.coreEngine.probeModel().catch(() => null);
    }
    if (!ownsAdapter() || session.adapter !== adapter) return;
    session.botName = config.name;
    session.selectedModel =
      config.engineKind === "orbis"
        ? (config.modelId ?? "auto")
        : (adapter.getCachedCapabilities().currentModel ?? "");
    if (session.managed) {
      session.managed.refreshIdentity();
      return;
    }
    this.#publishMetadata(session);
    void this.#emitCapabilities(session);
  }

  async stopActiveRun(botId: string): Promise<void> {
    const runtimeId = botRuntimeId(botId);
    const session = this.#active.get(runtimeId);
    if (!session) return;
    if (session.managed) {
      await session.managed.stop().catch(() => undefined);
      return;
    }
    this.#declineQueue(session);
    const activeRun = session.run;
    if (!activeRun) return;
    activeRun.stopping = true;
    await session.adapter.abort().catch(() => undefined);
    if (session.run === activeRun) {
      this.#finishRun(session, "cancelled");
    }
  }

  async resetBotSession(botId: string): Promise<void> {
    const runtimeId = botRuntimeId(botId);
    this.#invalidateActivation(runtimeId);
    const session = this.#active.get(runtimeId);
    if (!session) {
      await this.#activateBot(botId, true);
      return;
    }
    const { manager } = session;
    const activation = this.#onlineGeneration.get(runtimeId);
    const generation = manager.engineSessionGeneration;
    const current = () => !this.#stopped && this.#onlineGeneration.get(runtimeId) === activation &&
      this.#active.get(runtimeId) === session && manager.engineSessionGeneration === generation;
    if (session.managed) {
      await session.managed.stop().catch(() => undefined);
    } else {
      this.#declineQueue(session);
      const activeRun = session.run;
      if (activeRun) {
        activeRun.stopping = true;
        await session.adapter.abort().catch(() => undefined);
        if (session.run === activeRun) {
          this.#finishRun(session, "cancelled");
        }
      }
      this.#clearPendingInteractions(session);
    }
    const nextAdapter = await manager.ensureEngineAdapter();
    if (!current() || manager.engineAdapter !== nextAdapter) return;
    const switchingAdapter = session.adapter !== nextAdapter || session.engineKind !== manager.engineKind;
    if (switchingAdapter) {
      session.managed?.detachHost();
    }
    session.capabilityRevision++;
    session.unsubscribeEngine();
    try {
      await nextAdapter.resetSession();
    } finally {
      // The ledger generation already changed. Even if transcript cleanup
      // fails, a still-live adapter must be able to announce future changes.
      if (current() && manager.engineAdapter === nextAdapter) {
        session.adapter = nextAdapter;
        session.managed = nextAdapter.managedSession;
        session.engineKind = manager.engineKind;
        if (session.managed) {
          session.unsubscribeEngine = () => {};
          if (switchingAdapter) {
            this.#attachManaged(session, session.managed);
          }
        } else {
          this.#subscribeEngine(session);
        }
      }
    }
    if (!current() || manager.engineAdapter !== nextAdapter) return;
    if (session.managed && switchingAdapter) {
      await session.managed.hydrate?.();
      if (!current() || manager.engineAdapter !== nextAdapter) return;
    }
    const [config, skillCommands] = await Promise.all([
      manager.readIdentityConfig(),
      this.#loadSkillCommands(manager),
    ]);
    if (!current() || manager.engineAdapter !== nextAdapter) return;
    if (!config.enabled) return this.takeBotOffline(botId, "bot_disabled");
    session.botName = config.name;
    session.engineKind = config.engineKind;
    session.projectDirs = config.projectDirs;
    session.skillCommands = skillCommands;
    session.selectedModel =
      config.engineKind === "orbis"
        ? (config.modelId ?? "auto")
        : (session.adapter.getCachedCapabilities().currentModel ?? "");
    if (session.managed) {
      session.managed.refreshIdentity();
      return;
    }
    session.entries = [];
    session.receipts.clear();
    session.deliveries.clear();
    session.source.transaction(() => {
      session.source.reconcile([], null);
      session.source.setAvailability(true, true);
    });
    session.source.flushPending();
    this.#send(session, { type: "interaction.snapshot", requests: [] });
    this.#publishMetadata(session);
    void this.#emitCapabilities(session);
  }

  #invalidateActivation(runtimeId: string): void {
    this.#onlineGeneration.set(runtimeId, (this.#onlineGeneration.get(runtimeId) ?? 0) + 1);
    this.#ensuring.delete(runtimeId);
  }

  async takeBotOffline(botId: string, reason = "bot_offline"): Promise<void> {
    const runtimeId = botRuntimeId(botId);
    this.#invalidateActivation(runtimeId);
    const session = this.#active.get(runtimeId);
    if (!session) return;
    if (session.managed) {
      const meta = this.#metadata(session);
      await session.managed.stop().catch(() => undefined);
      session.managed.detachHost();
      this.#active.delete(runtimeId);
      this.onOffline?.(meta, reason);
      return;
    }
    session.unsubscribeEngine();
    this.#clearPendingInteractions(session);
    this.#declineQueue(session);
    const activeRun = session.run;
    if (activeRun) {
      activeRun.stopping = true;
      await session.adapter.abort().catch(() => undefined);
      if (session.run === activeRun) {
        this.#finishRun(session, "cancelled");
      }
    }
    session.source.flushPending();
    this.#active.delete(runtimeId);
    this.onOffline?.(this.#metadata(session), reason);
  }

  // Provenance is a Host fact, never inferred from a prefix in model text.
  readonly #backgroundCommands = new WeakSet<PromptCommand>();
  readonly #silentTriggers = new WeakSet<PromptCommand>();

  publishNotice(botId: string, notice: BotNotice): void {
    const session = this.#active.get(botRuntimeId(botId));
    // Offline notices are restored from this Bot's ledger, never replayed as prompts.
    if (!session || session.botId !== botId || this.#stopped) return;
    const message = noticeMessage(notice);
    if (session.managed) {
      session.managed.appendNotice(message);
      return;
    }
    if (session.entries.some(e => (e.data.message as ChatMessage | undefined)?.messageId === message.messageId)) return;
    const entryId = appendEntry(session.entries, message);
    session.source.reconcile(session.entries, entryId, [{ entryId, messageId: message.messageId }]);
    session.source.flushPending();
    this.#publishMetadata(session);
  }

  async submitPrompt(
    botId: string,
    promptText: string,
    options?: {
      displayText?: string;
      delivery?: DeliveryMode;
      directOwner?: boolean;
      silentTrigger?: boolean;
      attachments?: readonly string[];
    },
  ): Promise<boolean> {
    const online = await this.ensureBotOnline(botId);
    if (!online) return false;
    const session = this.#active.get(online.runtimeId);
    if (!session) return false;
    const visibleText = (options?.displayText ?? promptText).trim();
    if (!visibleText) return false;

    if (session.managed) {
      void this.#runManagedPrompt(session, {
        messageId: `bot-prompt:${randomUUID()}`,
        displayText: visibleText,
        rawPrompt: promptText,
        ...(options?.attachments?.length ? { attachments: options.attachments } : {}),
        delivery: options?.delivery ?? (session.managed.isRunning() ? "followUp" : undefined),
        isBackground: !options?.directOwner,
        silentUserBubble: options?.silentTrigger === true,
      });
      return true;
    }

    const syntheticCommand: PromptCommand = {
      type: "user_message",
      text: visibleText,
      messageId: `bot-prompt:${randomUUID()}`,
      ...(options?.delivery ? { delivery: options.delivery } : {}),
    };

    if (!options?.directOwner) this.#backgroundCommands.add(syntheticCommand);
    if (options?.silentTrigger) this.#silentTriggers.add(syntheticCommand);
    if (session.run || session.queue.length > 0) {
      const item: QueuedMessage = {
        id: syntheticCommand.messageId!,
        command: syntheticCommand,
        delivery: options?.delivery ?? "followUp",
        ...(options?.displayText ? { internalPrompt: promptText } : {}),
      };
      if (item.delivery === "steer") {
        if (session.run) session.run.stopping = true;
        void session.adapter.abort().catch(() => undefined);
        session.queue.unshift(item);
      } else {
        session.queue.push(item);
      }
      if (!options?.silentTrigger) this.#recordDelivery(session, item, "accepted");
      return true;
    }

    void this.#runPrompt(
      session,
      syntheticCommand.messageId!,
      syntheticCommand,
      undefined,
      undefined,
      options?.displayText ? promptText : undefined,
    );
    return true;
  }

  /**
   * ADR-0117: Submits an inbound connector turn through the live Foreman session (synchronizing
   * attachments & chat stream across mobile/desktop) and awaits the final turn outcome text.
   */
  async submitPromptAndWait(
    botId: string,
    promptText: string,
    options?: {
      displayText?: string;
      delivery?: DeliveryMode;
      directOwner?: boolean;
      silentTrigger?: boolean;
      attachments?: readonly string[];
      connectorTurn?: ActiveTurnConnectorContext;
    },
  ): Promise<ManagedSessionTurnOutcome> {
    const online = await this.ensureBotOnline(botId);
    if (!online) {
      return { ok: false, outcome: "error", text: "", errorMessage: "bot_offline" };
    }
    const session = this.#active.get(online.runtimeId);
    if (!session) {
      return { ok: false, outcome: "error", text: "", errorMessage: "bot_offline" };
    }
    const visibleText = (options?.displayText ?? promptText).trim();
    if (!visibleText) {
      return { ok: false, outcome: "error", text: "", errorMessage: "empty_prompt" };
    }
    if (session.managed) {
      return this.#runManagedPromptWithOutcome(session, {
        messageId: `bot-connector:${randomUUID()}`,
        displayText: visibleText,
        rawPrompt: promptText,
        ...(options?.attachments?.length ? { attachments: options.attachments } : {}),
        ...(options?.connectorTurn ? { connectorTurn: options.connectorTurn } : {}),
        delivery: options?.delivery ?? (session.managed.isRunning() ? "followUp" : undefined),
        isBackground: !options?.directOwner,
        silentUserBubble: options?.silentTrigger === true,
      });
    }
    return options?.connectorTurn
      ? session.manager.connectorRuntime.runWithTurnContext(options.connectorTurn, () =>
          session.manager.promptFromBackground(promptText),
        )
      : session.manager.promptFromBackground(promptText);
  }

  async runBackgroundPrompt(
    botId: string,
    promptText: string,
    options?: { displayText?: string; silentTrigger?: boolean },
  ): Promise<{ ok: boolean; text: string; errorMessage?: string }> {
    const online = await this.ensureBotOnline(botId);
    if (!online) return { ok: false, text: "", errorMessage: "Bot 后台会话未就绪" };
    const session = this.#active.get(online.runtimeId);
    if (!session) return { ok: false, text: "", errorMessage: "Bot 后台会话离线" };
    const visibleText = (options?.displayText ?? promptText).trim();
    if (!visibleText) return { ok: false, text: "", errorMessage: "定时唤醒内容为空" };
    if (session.managed) {
      const outcome = await this.#runManagedPromptWithOutcome(session, {
        messageId: `bot-sched:${randomUUID()}`,
        displayText: visibleText,
        rawPrompt: promptText,
        delivery: session.managed.isRunning() ? "followUp" : undefined,
        isBackground: true,
        silentUserBubble: options?.silentTrigger !== false,
      });
      return {
        ok: outcome.ok,
        text: outcome.text,
        ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
      };
    }
    const res = await session.manager.promptFromBackground(promptText);
    return {
      ok: res.ok,
      text: res.text,
      ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
    };
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    for (const runtimeId of this.#ensuring.keys()) this.#invalidateActivation(runtimeId);
    const ids = [...this.#active.values()].map((s) => s.botId);
    for (const botId of ids) {
      await this.takeBotOffline(botId, "host_stopping");
    }
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    if (this.#stopped || !isBotRuntimeId(runtimeId)) return "offline";
    const session = this.#active.get(runtimeId);
    if (!session) {
      const botId = parseBotIdFromRuntimeId(runtimeId) ?? ORBIS_DEFAULT_BOT_ID;
      void this.ensureBotOnline(botId).then((online) => {
        const readySession = online ? this.#active.get(online.runtimeId) : undefined;
        if (!readySession) {
          this.#sink({ type: "command.result", commandId, ok: false, status: "failure", error: "bot_offline" }, runtimeId);
          return;
        }
        this.dispatchCommand(runtimeId, commandId, command);
      });
      return "handled";
    }

    if (session.managed) {
      return this.#dispatchManagedCommand(session, session.managed, commandId, command);
    }

    switch (command.type) {
      case "session.sync": {
        if (command.sessionId !== runtimeId) {
          this.#result(session, commandId, "failure", "session_mismatch");
          break;
        }
        session.source.flushPending();
        this.#send(
          session,
          session.preparer.select({
            entries: session.entries,
            sessionId: runtimeId,
            leafId: session.entries.at(-1)?.entryId ?? null,
            request: command,
            source: session.source.published(),
          }),
        );
        void this.#emitCapabilities(session);
        this.#send(session, {
          type: "delivery.snapshot",
          items: [...session.deliveries.values()].map(({ queueId, text, delivery, state, error }) => ({
            queueId,
            text,
            delivery,
            state,
            ...(error ? { error } : {}),
          })),
          complete: true,
        });
        this.syncNotifications(runtimeId);
        this.#result(session, commandId, "success");
        break;
      }

      case "user_message": {
        this.#handleUserMessage(session, commandId, command);
        break;
      }

      case "user_message.cancel": {
        const idx = session.queue.findIndex((item) => item.id === command.messageId);
        const removed = idx < 0 ? undefined : session.queue.splice(idx, 1)[0];
        if (!removed) {
          this.#result(session, commandId, "not_cancelable");
          break;
        }
        const receipt = session.receipts.get(removed.id);
        if (receipt) receipt.status = "cancelled";
        this.#recordDelivery(session, removed, "cancelled");
        this.#result(session, commandId, "cancelled");
        break;
      }

      case "stop": {
        if (!session.run) {
          this.#result(session, commandId, "not_cancelable");
        } else {
          session.run.stopping = true;
          session.run.stops.add(commandId);
          this.#result(session, commandId, "pending");
          void session.adapter.abort().catch(() => undefined);
        }
        break;
      }

      case "permissions.update": {
        if (command.settingId !== "mode") {
          this.#result(session, commandId, "failure", "unsupported_permission_setting");
          break;
        }
        const modeValue = command.value.trim();
        if (!modeValue || !session.adapter.setPermissionMode) {
          this.#result(session, commandId, "failure", "permission_mode_unsupported");
          break;
        }
        void session.adapter
          .setPermissionMode(modeValue)
          .then(async () => {
            await session.manager.updateEnginePreferences({ permissionMode: modeValue });
            await this.refreshBotMetadata(session.botId);
            this.#result(session, commandId, "success");
          })
          .catch(() => this.#result(session, commandId, "failure", "invalid_permission_mode"));
        break;
      }

      case "interaction.respond": {
        this.#pruneExpiredInteractions(session);
        const pending = session.pendingInteractions.get(command.requestId);
        if (!pending || !session.adapter.respondInteraction) {
          this.#result(session, commandId, "failure", "interaction_not_found");
          break;
        }
        const reply = toEngineInteractionReply(command.response);
        session.remoteResolvedInteractions.add(command.requestId);
        void session.adapter
          .respondInteraction(command.requestId, reply)
          .then((accepted) => {
            if (!accepted) {
              session.remoteResolvedInteractions.delete(command.requestId);
              this.#result(session, commandId, "failure", "interaction_not_found");
              return;
            }
            if (this.#removePendingInteraction(session, command.requestId)) {
              session.remoteResolvedInteractions.delete(command.requestId);
              this.#send(session, { type: "interaction.resolved", requestId: command.requestId, source: "remote" });
              this.#sendInteractionSnapshot(session);
              this.#publishMetadata(session);
              this.#options.onBotStateChanged?.(session.botId);
            }
            this.#result(session, commandId, "success");
          })
          .catch(() => {
            session.remoteResolvedInteractions.delete(command.requestId);
            this.#result(session, commandId, "failure", "interaction_failed");
          });
        break;
      }

      case "slash.execute": {
        if (command.name === "thinking") {
          const rawArg = command.args.trim();
          if (session.engineKind === "orbis") {
            const level = BotThinkingLevelSchema.safeParse(rawArg);
            if (!level.success) {
              this.#result(session, commandId, "failure", "invalid_thinking_level");
              break;
            }
            void session.manager
              .configure({ thinkingLevel: level.data })
              .then(async (result) => {
                await this.refreshBotMetadata(session.botId);
                if (result.status === "error") {
                  this.#result(session, commandId, "failure", "invalid_thinking_level");
                  return;
                }
                this.#result(session, commandId, "success");
              })
              .catch(() => this.#result(session, commandId, "failure", "configure_failed"));
            break;
          }
          if (!rawArg || !session.adapter.setThinkingLevel) {
            this.#result(session, commandId, "failure", "invalid_thinking_level");
            break;
          }
          void session.adapter
            .setThinkingLevel(rawArg)
            .then(async () => {
              const normalized = rawArg === "auto" || rawArg === "default" ? null : rawArg;
              await session.manager.updateEnginePreferences({ thinking: normalized });
              await this.refreshBotMetadata(session.botId);
              this.#result(session, commandId, "success");
            })
            .catch(() => this.#result(session, commandId, "failure", "invalid_thinking_level"));
          break;
        }
        if (command.name === "model") {
          const rawArg = command.args.trim();
          if (!rawArg) {
            this.#result(session, commandId, "failure", "missing_model_id");
            break;
          }
          if (session.engineKind === "orbis") {
            const modelId = rawArg === "auto" || rawArg === "__auto__" ? null : rawArg;
            void session.manager
              .configure({ modelId })
              .then(async () => {
                await this.refreshBotMetadata(session.botId);
                this.#result(session, commandId, "success");
              })
              .catch(() => this.#result(session, commandId, "failure", "configure_failed"));
            break;
          }
          if (!session.adapter.setModel) {
            this.#result(session, commandId, "failure", "model_switch_unsupported");
            break;
          }
          const isAuto = rawArg === "auto" || rawArg === "__auto__";
          const adapterModelArg = isAuto ? "auto" : rawArg;
          const persistedModel = isAuto ? null : rawArg;
          void session.adapter
            .setModel(adapterModelArg)
            .then(async () => {
              await session.manager.updateEnginePreferences({ model: persistedModel });
              await this.refreshBotMetadata(session.botId);
              this.#result(session, commandId, "success");
            })
            .catch(() => this.#result(session, commandId, "failure", "configure_failed"));
          break;
        }
        if (command.name === "permission") {
          const rawArg = command.args.trim();
          if (!rawArg || !session.adapter.setPermissionMode) {
            this.#result(session, commandId, "failure", "permission_mode_unsupported");
            break;
          }
          void session.adapter
            .setPermissionMode(rawArg)
            .then(async () => {
              await session.manager.updateEnginePreferences({ permissionMode: rawArg });
              await this.refreshBotMetadata(session.botId);
              this.#result(session, commandId, "success");
            })
            .catch(() => this.#result(session, commandId, "failure", "invalid_permission_mode"));
          break;
        }
        if (command.name.startsWith("skill:")) {
          const skillSlug = command.name.slice("skill:".length).trim();
          if (!skillSlug) {
            this.#result(session, commandId, "failure", "missing_skill_name");
            break;
          }
          const trimmedArgs = command.args.trim();
          const text = trimmedArgs ? `/${command.name} ${trimmedArgs}` : `/${command.name}`;
          this.#handleUserMessage(session, commandId, {
            type: "user_message",
            text,
            ...(command.messageId ? { messageId: command.messageId } : {}),
          });
          break;
        }
        return "unsupported";
      }

      default:
        return "unsupported";
    }
    return "handled";
  }

  #handleUserMessage(session: ActiveBotSession, commandId: string, command: PromptCommand): void {
    this.#pruneExpiredInteractions(session);
    if (!command.text.trim()) {
      this.#result(session, commandId, "failure", "empty_message");
      return;
    }
    const userId = command.messageId ?? randomUUID();
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([command.text, command.attachments ?? [], command.delivery ?? null]))
      .digest("base64url");
    const previous = session.receipts.get(userId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        this.#result(session, commandId, "message_id_conflict");
        return;
      }
      const delivery = session.deliveries.get(userId);
      if (delivery?.state === "accepted") {
        this.#send(session, delivery);
        this.#result(session, commandId, "success");
        return;
      }
      if (previous.status === "pending" && session.run?.userId === userId) {
        session.run.commands.add(commandId);
      }
      this.#result(session, commandId, previous.status === "success" ? "already_delivered" : previous.status);
      return;
    }

    if (!command.delivery && (session.run || session.queue.length > 0)) {
      this.#result(session, commandId, "failure", "runtime_busy");
      return;
    }

    session.receipts.set(userId, { fingerprint, status: "pending" });
    if (session.receipts.size > 1024) {
      const oldest = session.receipts.keys().next().value;
      if (oldest) session.receipts.delete(oldest);
    }

    if (command.delivery && (session.run || session.queue.length > 0)) {
      const item: QueuedMessage = { id: userId, command, delivery: command.delivery };
      if (command.delivery === "steer") {
        if (session.run) session.run.stopping = true;
        void session.adapter.abort().catch(() => undefined);
        session.queue.unshift(item);
      } else {
        session.queue.push(item);
      }
      this.#recordDelivery(session, item, "accepted");
      this.#result(session, commandId, "success");
      return;
    }

    void this.#runPrompt(session, userId, command, commandId);
  }

  async #runPrompt(
    session: ActiveBotSession,
    userId: string,
    command: PromptCommand,
    commandId?: string,
    queued?: QueuedMessage,
    internalPromptOverride?: string,
  ): Promise<void> {
    const startedAt = Date.now();
    const silentTrigger = this.#silentTriggers.has(command);
    const displayText = withUploadedAttachments(command.text, command.attachments, session.homeDir);
    const userMessage: ChatMessage | undefined = silentTrigger
      ? undefined
      : {
          messageId: userId,
          ...(command.messageId ? { clientMessageId: command.messageId } : {}),
          role: "user",
          content: [{ type: "text", text: displayText }],
          timestamp: startedAt,
        };
    const run: ActiveRun = {
      silentTrigger,
      userId,
      turn: this.#newTurn(userMessage),
      commands: new Set(commandId ? [commandId] : []),
      stops: new Set(),
      stopping: false,
      delivered: false,
      syntheticErrorReply: false,
      ...(queued ? { queued } : {}),
    };
    session.run = run;

    if (commandId) this.#result(session, commandId, "pending");
    this.#startTurn(session, run.turn);
    this.#publishMetadata(session);
    this.#options.onBotStateChanged?.(session.botId);

    let receiptStatus: Receipt["status"] = "success";
    try {
      const { images, nonImagePaths } = await loadImageAttachments(command.attachments);
      const rawBasePrompt = internalPromptOverride ?? command.text;
      const basePrompt = await session.manager.expandSkillPrompt(rawBasePrompt);
      const promptWithAttachments = botPromptWithAttachments(basePrompt, command.attachments, nonImagePaths);

      const config = await session.manager.readIdentityConfig();
      if (run.stopping || this.#stopped || session.run !== run) {
        receiptStatus = "cancelled";
      } else if (!config.enabled) {
        if (!silentTrigger && !run.turn.hasAssistantContent) {
          run.syntheticErrorReply = true;
          this.#appendAssistantChunk(session, run.turn, "模型调用未能完成：Bot 当前已停用");
        }
        receiptStatus = "failure";
      } else {
        const previousLevels =
          session.engineKind === "orbis"
            ? session.manager.coreEngine.getModelState().supportedThinkingLevels
            : undefined;
        if (session.engineKind === "orbis") {
          await session.manager.coreEngine.setThinkingLevel(config.thinkingLevel);
        }
        if (run.stopping || this.#stopped || session.run !== run) {
          receiptStatus = "cancelled";
        } else {
          if (queued && !silentTrigger) {
            // Preparation and readiness checks succeeded; retire the queue row before dispatch.
            run.delivered = true;
            this.#recordDelivery(session, queued, "delivered");
          }
          const attachments = images.length > 0 ? images : undefined;
          const res = this.#backgroundCommands.has(command)
            ? await session.manager.promptFromBackground(promptWithAttachments, attachments)
            : await session.manager.promptFromOwner(command.text, promptWithAttachments, attachments, displayText);

          // Auto-mode may have switched providers after an authentication failure.
          if (
            previousLevels !== undefined &&
            previousLevels.join() !== session.manager.coreEngine.getModelState().supportedThinkingLevels.join()
          ) {
            void this.#emitCapabilities(session);
          }

          if (res.outcome === "aborted" || run.stopping) {
            receiptStatus = "cancelled";
          } else if (!res.ok) {
            const isMissingCreds = res.errorMessage === "no_configured_model_credentials";
            const fallbackReply = isMissingCreds
              ? NO_MODEL_REPLY
              : `模型调用未能完成：${res.errorMessage ?? "未知错误"}`;
            if (!silentTrigger && !run.turn.hasAssistantContent) {
              if (!isMissingCreds) run.syntheticErrorReply = true;
              this.#appendAssistantChunk(session, run.turn, fallbackReply);
            }
            receiptStatus = isMissingCreds ? "success" : "failure";
          } else {
            if (silentTrigger) {
              const text = normalizeBackgroundAssistantText(res.text);
              if (text) {
                let tagged = false;
                for (const { start, content } of assistantTextParts(run.turn.assistant, text)) {
                  if (start) {
                    if (run.turn.assistant) this.#commit(session, run.turn, run.turn.assistant, false);
                    const id = !tagged ? ((tagged = true), `bot-turn:${randomUUID()}`) : randomUUID();
                    run.turn.assistant = { messageId: id, role: "assistant", timestamp: Date.now(), content };
                  } else {
                    run.turn.assistant!.content = content;
                  }
                }
              }
            } else if (!run.turn.hasAssistantContent && res.text.trim()) {
              this.#appendAssistantChunk(session, run.turn, res.text);
            }
            receiptStatus = "success";
          }
        }
      }
    } catch (error) {
      if (!silentTrigger && !run.turn.hasAssistantContent && !run.stopping) {
        const detail = error instanceof Error ? error.message : String(error);
        run.syntheticErrorReply = true;
        this.#appendAssistantChunk(session, run.turn, `模型执行异常：${detail}`);
      }
      receiptStatus = run.stopping ? "cancelled" : "failure";
    }

    if (session.run === run) {
      this.#finishRun(session, receiptStatus);
    }
  }

  #newTurn(user?: ChatMessage): ActiveTurn {
    const startedAt = user?.timestamp ?? Date.now();
    return {
      id: randomUUID(),
      startedAt,
      ...(user ? { user } : {}),
      userCommitted: false,
      hasAssistantContent: false,
      persistedMessages: [],
    };
  }

  #startTurn(session: ActiveBotSession, turn: ActiveTurn): void {
    if (turn.user) this.#upsertLiveMessage(session, turn.user);
    const started: RuntimeEvent = { type: "turn.started", turnId: turn.id, startedAt: turn.startedAt };
    session.source.observe(started);
    session.source.flushPending();
    this.#send(session, started);
  }

  #subscribeEngine(session: ActiveBotSession): void {
    const { manager, adapter } = session;
    const generation = manager.engineSessionGeneration;
    delete session.lastCapabilities;
    session.unsubscribeEngine = adapter.subscribe((event) => {
      if (manager.engineSessionGeneration !== generation || session.adapter !== adapter ||
          this.#stopped || this.#active.get(session.runtimeId) !== session) return;
      this.#handleEngineEvent(session, event);
    });
  }

  #handleEngineEvent(session: ActiveBotSession, event: BotEngineEvent): void {
    if (event.type === "session_bound") {
      void session.manager.recordExternalEngineSession(event.engineSessionId, session.adapter).catch(() => undefined);
      return;
    }
    if (event.type === "capabilities_changed") {
      session.lastCapabilities = event.capabilities;
      if (session.engineKind !== "orbis") {
        session.selectedModel = event.capabilities.currentModel ?? "";
      }
      this.#publishMetadata(session);
      this.#options.onBotStateChanged?.(session.botId);
      void this.#emitCapabilities(session, false);
      return;
    }
    if (event.type === "interaction_request") {
      const entry = this.#schedulePendingInteraction(session, event.request);
      this.#send(session, {
        type: "interaction.requested",
        request: toWireInteractionRequest(session.runtimeId, entry),
      });
      this.#publishMetadata(session);
      this.#options.onBotStateChanged?.(session.botId);
      return;
    }
    if (event.type === "interaction_resolved") {
      const existed = this.#removePendingInteraction(session, event.requestId);
      const source = session.remoteResolvedInteractions.delete(event.requestId) ? "remote" : "local";
      if (existed) {
        this.#send(session, { type: "interaction.resolved", requestId: event.requestId, source });
        this.#sendInteractionSnapshot(session);
        this.#publishMetadata(session);
        this.#options.onBotStateChanged?.(session.botId);
      }
      return;
    }
    const run = session.run;
    if (!run || run.silentTrigger) return;
    const { turn } = run;
    if (event.type === "turn_boundary") {
      // Like the Pi adapter, close a tool turn without claiming task completion.
      this.#finishTurn(session, turn, "unknown", event.endedAt);
      run.turn = this.#newTurn();
      this.#startTurn(session, run.turn);
    } else if (event.type === "text_delta" && event.delta) {
      this.#appendAssistantChunk(session, turn, event.delta);
    }
  }

  #appendAssistantChunk(
    session: ActiveBotSession,
    turn: ActiveTurn,
    delta: string,
  ): void {
    if (!delta) return;
    turn.hasAssistantContent = true;
    for (const { start, delta: piece, content } of assistantTextParts(turn.assistant, delta)) {
      if (start) {
        if (turn.assistant) this.#commit(session, turn, turn.assistant);
        turn.assistant = { messageId: randomUUID(), role: "assistant", content: [], timestamp: Date.now() };
        this.#send(session, {
          type: "message.started",
          message: { ...turn.assistant, content: [] },
        });
      }
      const message = turn.assistant!;
      message.content = content;
      this.#send(session, {
        type: "message.delta",
        messageId: message.messageId,
        contentType: "text",
        contentIndex: 0,
        delta: piece,
      });
      this.#upsertLiveMessage(session, message);
    }
  }

  #upsertLiveMessage(session: ActiveBotSession, message: ChatMessage): void {
    session.source.upsertMessage({
      message: { ...message, content: message.content.map((b) => ({ ...b })) },
      finished: false,
      contentComplete: false,
    });
  }

  // A completed message can leave live state before the turn settles.
  #commit(session: ActiveBotSession, turn: ActiveTurn, message?: ChatMessage, flush = true): void {
    const messages: ChatMessage[] = [];
    if (turn.user && !turn.userCommitted) {
      turn.userCommitted = true;
      messages.push(turn.user);
    }
    if (message) messages.push(message);
    if (messages.length === 0) return;
    const mappings: { messageId: string; entryId: string }[] = [];
    for (const item of messages) {
      const mapping = { messageId: item.messageId, entryId: appendEntry(session.entries, item) };
      turn.persistedMessages.push(mapping);
      mappings.push(mapping);
      if (item.role !== "tool") this.#send(session, { type: "message.finished", message: item });
    }
    session.source.reconcile(session.entries, session.entries.at(-1)!.entryId, mappings);
    if (flush) session.source.flushPending();
  }

  #finishTurn(
    session: ActiveBotSession,
    turn: ActiveTurn,
    outcome: "unknown" | "completed" | "failed" | "cancelled",
    endedAt = Date.now(),
  ): void {
    const keepMessages =
      outcome === "completed" ||
      outcome === "unknown" ||
      turn.assistant !== undefined ||
      turn.persistedMessages.length > 0;
    if (keepMessages) {
      this.#commit(session, turn, turn.assistant, false);
    }
    const { persistedMessages } = turn;
    const finishedEvent: RuntimeEvent = {
      type: "turn.finished",
      turnId: turn.id,
      startedAt: turn.startedAt,
      durationMs: Math.max(0, endedAt - turn.startedAt),
      outcome,
      persistedMessages,
    };
    session.source.transaction(() => {
      session.source.observe(finishedEvent);
      if (turn.user) session.source.discardLiveMessage(turn.user.messageId);
      if (turn.assistant) session.source.discardLiveMessage(turn.assistant.messageId);
    });
    session.source.flushPending();
    this.#send(session, finishedEvent);
  }

  #finishRun(session: ActiveBotSession, status: Receipt["status"]): void {
    const run = session.run;
    if (!run) return;
    const receipt = session.receipts.get(run.userId);
    if (receipt) receipt.status = status;

    for (const cmdId of run.commands) {
      this.#result(session, cmdId, status, status === "failure" ? "Bot 回合未能完成" : undefined);
    }
    // A previous native turn or mid-turn segment may already have committed the queued user message.
    // Once delivered, a failed turn stays "delivered" (and retains its user + error message in chat);
    // only pre-delivery failures become "rejected", and aborts without real output become "cancelled".
    const hasRealAssistantContent =
      (run.turn.hasAssistantContent || run.turn.persistedMessages.length > 0) && !run.syntheticErrorReply;
    if (run.queued && run.turn.user && status !== "success") {
      if (status === "cancelled" && !hasRealAssistantContent) {
        this.#recordDelivery(session, run.queued, "cancelled");
      } else if (!run.delivered) {
        this.#recordDelivery(session, run.queued, "rejected");
      }
    }
    session.run = undefined;
    this.#finishTurn(session, run.turn, status === "success" ? "completed" : status === "cancelled" ? "cancelled" : "failed");
    for (const stopId of run.stops) {
      this.#result(session, stopId, status === "cancelled" ? "success" : "not_cancelable");
    }

    if (!this.#stopped && this.#active.get(session.runtimeId) === session) {
      this.#publishMetadata(session);
    }
    this.#options.onBotStateChanged?.(session.botId);

    queueMicrotask(() => {
      if (this.#stopped || session.run || this.#active.get(session.runtimeId) !== session) return;
      const nextItem = session.queue.shift();
      if (nextItem) {
        void this.#runPrompt(
          session,
          nextItem.id,
          nextItem.command,
          undefined,
          nextItem,
          nextItem.internalPrompt,
        );
      } else {
        void session.manager.drainPendingNotices({ cancelled: status === "cancelled" });
      }
    });
  }

  #recordDelivery(
    session: ActiveBotSession,
    item: QueuedMessage,
    state: QueueEvent["state"],
    error?: string,
  ): void {
    const ev: QueueEvent = {
      type: "message.queued",
      queueId: item.id,
      text: item.command.text.slice(0, 4096),
      delivery: item.delivery,
      state,
      ...(error ? { error } : {}),
    };
    session.deliveries.set(item.id, ev);
    if (session.deliveries.size > 96) {
      const oldest = session.deliveries.keys().next().value;
      if (oldest) session.deliveries.delete(oldest);
    }
    this.#send(session, ev);
  }

  #declineQueue(session: ActiveBotSession): void {
    for (const item of session.queue.splice(0)) {
      const receipt = session.receipts.get(item.id);
      if (receipt) receipt.status = "failure";
      this.#recordDelivery(session, item, "rejected", "Bot 会话已重置或离线");
    }
  }

  async #emitCapabilities(session: ActiveBotSession, probe = true): Promise<void> {
    const adapter = session.adapter;
    const revision = ++session.capabilityRevision;
    const generation = session.manager.engineSessionGeneration;
    const current = () => !this.#stopped && this.#active.get(session.runtimeId) === session &&
      session.manager.engineSessionGeneration === generation && session.manager.engineAdapter === adapter &&
      session.adapter === adapter;
    if (probe) {
      const before = adapter.getCachedCapabilities();
      // Do not block the permission menu on a native probe. Some adapters fill
      // their cache without emitting capabilities_changed (notably Claude/Pi).
      void adapter.getCapabilities().then(() => {
        // A permission change supersedes a pending menu render, not a catalog
        // probe for this same engine. Merge using the latest complete cache.
        if (!current()) return;
        const capabilities = adapter.getCachedCapabilities();
        if (isDeepStrictEqual(before, capabilities) || isDeepStrictEqual(session.lastCapabilities, capabilities)) return;
        this.#handleEngineEvent(session, { type: "capabilities_changed", capabilities });
      }).catch(() => undefined);
    }
    const installedSkills = await session.manager.listInstalledSkills().catch(() => []);
    if (!current() || session.capabilityRevision !== revision) return;
    // Read the latest cache *after* async I/O: a selection or probe may have
    // completed in the meantime, even with the very same adapter instance.
    const caps = adapter.getCachedCapabilities();
    const commands: RuntimeSlashCommand[] = [];
    const modelOptions = (caps.models ?? [])
      .filter((opt) => opt.value.length > 0 && opt.label.length > 0)
      .slice(0, 64)
      .map((opt) => ({
        value: opt.value,
        label: opt.label,
        ...(opt.description ? { description: opt.description } : {}),
      }));
    if (modelOptions.length > 0) {
      commands.push({
        name: "model",
        description: "切换 Bot 所用模型",
        source: "builtin",
        argument: {
          kind: "select",
          required: true,
          options: modelOptions,
        },
      });
    }
    const thinkingOptions = (caps.thinkingLevels ?? [])
      .filter((opt) => opt.value.length > 0 && opt.label.length > 0)
      .map((opt) => ({
        value: opt.value,
        label: opt.label,
        ...(opt.description ? { description: opt.description } : {}),
      }));
    if (thinkingOptions.length > 1) {
      commands.push({
        name: "thinking",
        description: "切换 Bot 推理深度",
        source: "builtin",
        argument: {
          kind: "select",
          required: true,
          options: thinkingOptions,
        },
      });
    }
    const permissionOptions = (caps.permissionModes ?? [])
      .filter((opt) => opt.value.length > 0 && opt.label.length > 0)
      .map((opt) => ({
        value: opt.value,
        label: opt.label,
        ...(opt.description ? { description: opt.description } : {}),
      }));
    if (permissionOptions.length > 0) {
      commands.push({
        name: "permission",
        description: "切换 Bot 权限模式",
        source: "builtin",
        argument: {
          kind: "select",
          required: true,
          options: permissionOptions,
        },
      });
    }
    for (const skill of installedSkills.slice(0, 64)) {
      const desc = (skill.description ?? skill.name).replace(/\r?\n+/g, " ").trim().slice(0, 240);
      commands.push({
        name: `skill:${skill.directory}`,
        description: desc || skill.name,
        source: "skill",
      });
    }
    this.#send(session, { type: "runtime.capabilities", capabilities: { commands } });
  }

  #attachManaged(session: ActiveBotSession, managed: BotManagedSessionHost): void {
    if (this.#toolStore) {
      managed.setToolContentStore?.(this.#toolStore, this.#toolHostId ?? this.#options.hostId);
    }
    managed.attachHost({
      onEvent: (event) => {
        if (this.#active.get(session.runtimeId) !== session || session.managed !== managed) return;
        this.#send(session, event);
      },
      onMetadataChange: (metadata) => {
        if (this.#active.get(session.runtimeId) !== session || session.managed !== managed) return;
        this.onMetadataChange?.(metadata);
      },
      onStateChanged: () => {
        if (this.#active.get(session.runtimeId) !== session || session.managed !== managed) return;
        this.#options.onBotStateChanged?.(session.botId);
      },
      getBotIdentity: () => ({
        botName: session.botName,
        homeDir: session.homeDir,
        hostname: session.hostname,
        notices: session.manager.userNotices().map(noticeMessage),
      }),
      getSkillCommands: () => session.skillCommands,
    });
  }

  async #loadSkillCommands(manager: BotManager): Promise<RuntimeSlashCommand[]> {
    const installedSkills = await manager.listInstalledSkills();
    return installedSkills.slice(0, 64).map((skill) => {
      const desc = (skill.description ?? skill.name).replace(/\r?\n+/g, " ").trim().slice(0, 240);
      return {
        name: `skill:${skill.directory}`,
        description: desc || skill.name,
        source: "skill" as const,
      };
    });
  }

  #dispatchManagedCommand(
    session: ActiveBotSession,
    managed: BotManagedSessionHost,
    commandId: string,
    command: RuntimeCommand,
  ): CommandDispatch {
    if (command.type === "user_message") {
      if (!command.text.trim()) {
        this.#result(session, commandId, "failure", "empty_message");
        return "handled";
      }
      void this.#runManagedPrompt(session, {
        commandId,
        messageId: command.messageId,
        displayText: command.text,
        rawPrompt: command.text,
        attachments: command.attachments,
        delivery: command.delivery,
        isBackground: false,
        silentUserBubble: false,
      });
      return "handled";
    }
    if (command.type === "slash.execute" && command.name.startsWith("skill:")) {
      const skillSlug = command.name.slice("skill:".length).trim();
      if (!skillSlug) {
        this.#result(session, commandId, "failure", "missing_skill_name");
        return "handled";
      }
      const trimmedArgs = command.args.trim();
      const text = trimmedArgs ? `/${command.name} ${trimmedArgs}` : `/${command.name}`;
      void this.#runManagedPrompt(session, {
        commandId,
        messageId: command.messageId,
        displayText: text,
        rawPrompt: text,
        isBackground: false,
        silentUserBubble: false,
      });
      return "handled";
    }
    return managed.dispatchCommand(commandId, command);
  }

  #runManagedPrompt(
    session: ActiveBotSession,
    params: {
      readonly commandId?: string | undefined;
      readonly messageId?: string | undefined;
      readonly displayText: string;
      readonly rawPrompt: string;
      readonly attachments?: readonly string[] | undefined;
      readonly delivery?: DeliveryMode | undefined;
      readonly isBackground: boolean;
      readonly silentUserBubble: boolean;
    },
  ): Promise<void> {
    return this.#runManagedPromptWithOutcome(session, params).then(() => undefined);
  }

  #runManagedPromptWithOutcome(
    session: ActiveBotSession,
    params: {
      readonly commandId?: string | undefined;
      readonly messageId?: string | undefined;
      readonly displayText: string;
      readonly rawPrompt: string;
      readonly attachments?: readonly string[] | undefined;
      readonly connectorTurn?: ActiveTurnConnectorContext | undefined;
      readonly delivery?: DeliveryMode | undefined;
      readonly isBackground: boolean;
      readonly silentUserBubble: boolean;
    },
  ): Promise<ManagedSessionTurnOutcome> {
    const managed = session.managed;
    if (!managed) {
      return Promise.resolve({ ok: false, outcome: "error", text: "", errorMessage: "bot_offline" });
    }
    const pending = managed.submitPrompt({
      commandId: params.commandId,
      messageId: params.messageId,
      displayText: withUploadedAttachments(params.displayText, params.attachments, session.homeDir),
      promptText: params.rawPrompt,
      ...(params.attachments?.length ? { attachments: params.attachments, queueText: params.displayText } : {}),
      ...(params.delivery ? { delivery: params.delivery } : {}),
      silentUserBubble: params.silentUserBubble,
      prepare: async () => {
        const [{ images, nonImagePaths }, basePrompt, config] = await Promise.all([
          loadImageAttachments(params.attachments),
          session.manager.expandSkillPrompt(params.rawPrompt),
          session.manager.readIdentityConfig(),
        ]);
        if (this.#stopped || this.#active.get(session.runtimeId) !== session || session.managed !== managed) {
          return { ok: false, promptText: basePrompt, errorMessage: "bot_offline" };
        }
        if (!config.enabled) {
          return { ok: false, promptText: basePrompt, errorMessage: "Bot 当前已停用" };
        }
        if (session.engineKind === "orbis") {
          await session.manager.coreEngine.setThinkingLevel(config.thinkingLevel);
        }
        const prepared = await session.manager.prepareManagedPrompt({
          isBackground: params.isBackground,
          displayText: params.displayText,
          rawPrompt: botPromptWithAttachments(basePrompt, params.attachments, nonImagePaths),
          ...(params.connectorTurn ? { connectorTurn: params.connectorTurn } : {}),
        });
        if (!prepared.ok) {
          return {
            ok: false,
            promptText: prepared.effectivePrompt,
            errorMessage: prepared.errorMessage ?? "Bot 当前已停用",
          };
        }
        return {
          ok: true,
          promptText: prepared.effectivePrompt,
          ...(images.length > 0 ? { images } : {}),
          runInScope: prepared.runInScope,
        };
      },
    });
    let cancelled = false;
    return pending
      .then((outcome) => {
        cancelled = outcome.outcome === "aborted";
        return outcome;
      })
      .catch((err): ManagedSessionTurnOutcome => ({
        ok: false,
        outcome: "error",
        text: "",
        errorMessage: err instanceof Error ? err.message : String(err),
      }))
      .finally(() => {
        if (!this.#stopped && this.#active.get(session.runtimeId) === session && !managed.isRunning()) {
          void session.manager.drainPendingNotices({ cancelled });
        }
      });
  }

  #metadata(session: ActiveBotSession): RuntimeMetadata {
    if (session.managed) {
      return session.managed.metadata();
    }
    const caps = session.adapter.getCachedCapabilities();
    const model = caps.currentModelInfo ?? null;
    const thinkingLevel = caps.currentThinking?.trim() || undefined;
    const selectedModel =
      session.engineKind === "orbis"
        ? session.selectedModel
        : (caps.currentModel?.trim() || session.selectedModel || undefined);

    const modelSelection: RuntimeMetadata["modelSelection"] =
      selectedModel || thinkingLevel
        ? {
            ...(selectedModel ? { model: selectedModel } : {}),
            ...(thinkingLevel ? { thinking: thinkingLevel } : {}),
          }
        : undefined;

    let permissions: RuntimePermissions | undefined;
    let permissionManagement: PermissionManagement | undefined;
    const validPermissionModes = (caps.permissionModes ?? []).filter(
      (opt) => opt.value.length > 0 && opt.label.length > 0,
    );
    if (validPermissionModes.length > 0) {
      const currentMode = caps.currentPermissionMode?.trim() || undefined;
      const currentOpt = currentMode
        ? validPermissionModes.find((opt) => opt.value === currentMode)
        : undefined;
      const tone: PermissionManagement["tone"] =
        currentMode === "bypassPermissions" || currentMode === "full-access" || currentMode === "auto-tools"
          ? "full"
          : currentMode
            ? "restricted"
            : "unknown";
      permissions =
        session.engineKind === "codex"
          ? currentMode === "full-access"
            ? { sandbox: "dangerFullAccess", approvalPolicy: "never" }
            : currentMode === "read-only"
              ? { sandbox: "readOnly", approvalPolicy: "on-request" }
              : currentMode === "workspace-write"
                ? { sandbox: "workspaceWrite", approvalPolicy: "on-request" }
                : { sandbox: "unknown", approvalPolicy: currentMode ?? "unknown" }
          : { sandbox: "unknown", approvalPolicy: currentMode ?? "default" };
      permissionManagement = {
        summary: currentOpt?.label ?? currentMode ?? "默认权限",
        details: currentOpt?.description ?? `当前 Bot 引擎（${session.engineKind}）权限模式`,
        tone,
        settings: [
          {
            id: "mode",
            label: "权限模式",
            ...(currentMode ? { currentValue: currentMode } : {}),
            options: validPermissionModes.map((opt) => ({
              value: opt.value,
              label: opt.label,
              ...(opt.description ? { description: opt.description } : {}),
            })),
          },
        ],
      };
    }

    const status: RuntimeMetadata["status"] =
      session.pendingInteractions.size > 0
        ? "waiting_local_interaction"
        : session.run
          ? "running"
          : "idle";

    return {
      runtimeId: session.runtimeId,
      sessionId: session.runtimeId,
      name: session.botName,
      sessionName: session.botName,
      cwd: session.homeDir,
      hostname: session.hostname,
      status,
      sessionGraphSync: true,
      sessionLeafId: session.entries.at(-1)?.entryId ?? null,
      // Mobile selectors match exact /model values, not the resolved provider's bare model ID.
      ...(session.engineKind === "orbis"
        ? model
          ? {
              model,
              ...(thinkingLevel ? { thinkingLevel } : {}),
              modelSelection: {
                model: session.selectedModel,
                ...(thinkingLevel ? { thinking: thinkingLevel } : {}),
              },
            }
          : {}
        : {
            ...(model ? { model } : {}),
            ...(thinkingLevel ? { thinkingLevel } : {}),
            ...(modelSelection ? { modelSelection } : {}),
          }),
      ...(permissions ? { permissions } : {}),
      ...(permissionManagement ? { permissionManagement } : {}),
      currentTurnConfigurationSupported: false,
      steerSupported: true,
      botRole: "foreman",
    };
  }

  #schedulePendingInteraction(
    session: ActiveBotSession,
    request: BotEngineInteractionRequest,
  ): PendingEngineInteraction {
    this.#removePendingInteraction(session, request.requestId);
    const rawTtl = this.#options.interactionTtlMs;
    const ttlMs =
      typeof rawTtl === "number" && Number.isFinite(rawTtl) && rawTtl > 0
        ? Math.floor(rawTtl)
        : DEFAULT_INTERACTION_TTL_MS;
    const expiresAt = Date.now() + ttlMs;
    const timer = setTimeout(() => {
      this.#expireInteraction(session, request.requestId);
    }, ttlMs);
    timer.unref?.();
    const entry: PendingEngineInteraction = { request, expiresAt, timer };
    session.pendingInteractions.set(request.requestId, entry);
    return entry;
  }

  #removePendingInteraction(session: ActiveBotSession, requestId: string): boolean {
    const existing = session.pendingInteractions.get(requestId);
    if (!existing) return false;
    clearTimeout(existing.timer);
    session.pendingInteractions.delete(requestId);
    return true;
  }

  #clearPendingInteractions(session: ActiveBotSession): void {
    for (const entry of session.pendingInteractions.values()) {
      clearTimeout(entry.timer);
    }
    session.pendingInteractions.clear();
    session.remoteResolvedInteractions.clear();
  }

  #expireInteraction(session: ActiveBotSession, requestId: string): void {
    if (this.#stopped || this.#active.get(session.runtimeId) !== session) return;
    if (!this.#removePendingInteraction(session, requestId)) return;
    session.remoteResolvedInteractions.delete(requestId);
    const adapter = session.adapter;
    this.#send(session, { type: "interaction.cancelled", requestId, reason: "timeout" });
    this.#sendInteractionSnapshot(session);
    this.#publishMetadata(session);
    this.#options.onBotStateChanged?.(session.botId);
    void adapter.respondInteraction?.(requestId, { decision: "cancel" }).catch(() => undefined);
  }

  #pruneExpiredInteractions(session: ActiveBotSession, now = Date.now()): void {
    if (session.pendingInteractions.size === 0) return;
    const expiredIds: string[] = [];
    for (const [requestId, entry] of session.pendingInteractions) {
      if (entry.expiresAt <= now) {
        expiredIds.push(requestId);
      }
    }
    for (const requestId of expiredIds) {
      this.#expireInteraction(session, requestId);
    }
  }

  #sendInteractionSnapshot(session: ActiveBotSession): void {
    this.#send(session, {
      type: "interaction.snapshot",
      requests: [...session.pendingInteractions.values()].map((item) =>
        toWireInteractionRequest(session.runtimeId, item),
      ),
    });
  }

  #publishMetadata(session: ActiveBotSession): void {
    if (!this.#stopped && this.#active.get(session.runtimeId) === session) {
      this.onMetadataChange?.(this.#metadata(session));
    }
  }

  #send(session: ActiveBotSession, event: RuntimeEvent): void {
    this.#sink(event, session.runtimeId);
  }

  #result(
    session: ActiveBotSession,
    commandId: string,
    status: Receipt["status"] | "not_cancelable" | "message_id_conflict" | "already_delivered",
    error?: string,
  ): void {
    this.#send(session, {
      type: "command.result",
      commandId,
      status,
      ok: ["pending", "success", "cancelled", "already_delivered"].includes(status),
      ...(error ? { error } : {}),
    });
  }
}
