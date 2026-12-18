import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import {
  BOT_ENGINE_KINDS,
  ChatMessageSchema,
  DEVICE_FEATURE_AGY,
  HostBotSnapshotSchema,
  RuntimeEventSchema,
  RuntimeMetadataSchema,
  WIRE_LIVE_LIMIT_BYTES,
  botRuntimeId,
  type AgentKind,
  type AgentPermissionsState,
  type BotDispatchItem,
  type BotEngineKind,
  type BotEngineOption,
  type ChatMessage,
  type RuntimeEvent,
  type RuntimeMetadata,
} from "@orbis/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentStateFacts } from "./agent-state-facts.js";
import { AgentStateRegistry } from "./agent-state-registry.js";
import type { BotCoreTranscriptMessage } from "./bot-core-engine.js";
import {
  BOT_ENGINE_LABELS,
  type BotEngineAdapter,
  type BotEngineCapabilities,
  type BotEngineEvent,
  type BotEngineInteractionReply,
  type BotEnginePromptOptions,
} from "./bot-engine.js";
import { BotFleetManager } from "./bot-fleet.js";
import { BotForemanBackend } from "./bot-foreman-backend.js";
import type { BotHostCallbacks } from "./bot-manager.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import { deviceAgentView, projectAgentMessage } from "./device-agent-visibility.js";
import { HostLoopbackServer } from "./loopback-server.js";

const tempDirs: string[] = [];
const fleets: BotFleetManager[] = [];
const backends: BotForemanBackend[] = [];
const loopbacks: HostLoopbackServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const backend of backends.splice(0)) await backend.stop();
  for (const fleet of fleets.splice(0)) await fleet.dispose();
  for (const server of loopbacks.splice(0)) await server.stop();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEmptyModelResolver(): BotModelResolver {
  return new BotModelResolver({
    modelsFactory: () => createModels(),
  });
}

type MockAdapterCreateInput = Parameters<NonNullable<BotHostCallbacks["createEngineAdapter"]>>[0];

type MockPromptHandler = (
  adapter: MockExternalEngineAdapter,
  text: string,
  options?: BotEnginePromptOptions,
) => Promise<string>;

class MockExternalEngineAdapter implements BotEngineAdapter {
  readonly kind: BotEngineKind;
  readonly init: MockAdapterCreateInput;
  readonly #listeners = new Set<(event: BotEngineEvent) => void>();
  #running = false;
  #sessionId: string | null;
  #caps: BotEngineCapabilities;
  #transcript: BotCoreTranscriptMessage[] = [];

  promptHandler: MockPromptHandler | undefined;
  onAbort: (() => void) | undefined;
  onClose: (() => void) | undefined;
  readonly prompts: Array<{ text: string; options?: BotEnginePromptOptions }> = [];
  readonly setModelCalls: string[] = [];
  readonly setThinkingCalls: string[] = [];
  readonly setPermissionCalls: string[] = [];
  readonly interactionReplies: Array<{ requestId: string; reply: BotEngineInteractionReply }> = [];
  closed = false;
  aborted = 0;
  resetCount = 0;

  constructor(init: MockAdapterCreateInput, overrides?: Partial<BotEngineCapabilities>) {
    this.kind = init.engineKind;
    this.init = init;
    this.#sessionId = init.initialSessionId;
    const providerName = init.engineKind;
    const defaultModel = init.initialModel ?? `${init.engineKind}-default`;
    this.#caps = {
      models: [
        { value: `${init.engineKind}-default`, label: `${BOT_ENGINE_LABELS[init.engineKind]} Default` },
        { value: `${init.engineKind}-pro`, label: `${BOT_ENGINE_LABELS[init.engineKind]} Pro` },
      ],
      thinkingLevels: [
        { value: "off", label: "关闭" },
        { value: "medium", label: "中" },
        { value: "high", label: "高" },
      ],
      permissionModes: [
        { value: "default", label: "手动审批", description: "敏感操作需要确认" },
        { value: "acceptEdits", label: "允许编辑", description: "自动允许工作区文件修改" },
        { value: "bypassPermissions", label: "跳过权限检查", description: "完全放行" },
      ],
      currentModel: defaultModel,
      currentModelInfo: {
        provider: providerName,
        id: defaultModel,
        name: `${BOT_ENGINE_LABELS[init.engineKind]} (${defaultModel})`,
      },
      currentThinking: init.initialThinking ?? "medium",
      currentPermissionMode: init.initialPermissionMode ?? "default",
      modelLabel: `${BOT_ENGINE_LABELS[init.engineKind]} (${defaultModel})`,
      ready: true,
      ...overrides,
    };
  }

  emit(event: BotEngineEvent): void {
    if (event.type === "session_bound") {
      this.#sessionId = event.engineSessionId;
    }
    for (const listener of this.#listeners) {
      listener(event);
    }
  }

  subscribe(listener: (event: BotEngineEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  isRunning(): boolean {
    return this.#running;
  }

  getEngineSessionId(): string | null {
    return this.#sessionId;
  }

  async getCapabilities(): Promise<BotEngineCapabilities> {
    return { ...this.#caps };
  }

  getCachedCapabilities(): BotEngineCapabilities {
    return { ...this.#caps };
  }

  async readPersistedTranscript(): Promise<BotCoreTranscriptMessage[]> {
    return [...this.#transcript];
  }

  setPersistedTranscript(entries: readonly BotCoreTranscriptMessage[]): void {
    this.#transcript = [...entries];
  }

  async prompt(text: string, options?: BotEnginePromptOptions): Promise<string> {
    this.prompts.push({ text, ...(options ? { options } : {}) });
    this.#running = true;
    try {
      const reply = this.promptHandler
        ? await this.promptHandler(this, text, options)
        : `mock-${this.kind}-reply:${text}`;
      if (!options?.isBackground) {
        const now = Date.now();
        this.#transcript.push({ role: "user", text: options?.displayUserText ?? text, timestamp: now });
        this.#transcript.push({ role: "assistant", text: reply, timestamp: now + 1 });
      }
      return reply;
    } finally {
      this.#running = false;
    }
  }

  async abort(): Promise<void> {
    this.aborted += 1;
    this.#running = false;
    this.onAbort?.();
  }

  async setModel(modelValue: string): Promise<void> {
    this.setModelCalls.push(modelValue);
    this.#caps = {
      ...this.#caps,
      currentModel: modelValue,
      currentModelInfo: {
        provider: this.kind,
        id: modelValue,
        name: `${BOT_ENGINE_LABELS[this.kind]} (${modelValue})`,
      },
      modelLabel: `${BOT_ENGINE_LABELS[this.kind]} (${modelValue})`,
    };
    this.emit({ type: "capabilities_changed", capabilities: { ...this.#caps } });
  }

  async setThinkingLevel(level: string): Promise<void> {
    this.setThinkingCalls.push(level);
    this.#caps = {
      ...this.#caps,
      currentThinking: level,
    };
    this.emit({ type: "capabilities_changed", capabilities: { ...this.#caps } });
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.setPermissionCalls.push(mode);
    this.#caps = {
      ...this.#caps,
      currentPermissionMode: mode,
    };
    this.emit({ type: "capabilities_changed", capabilities: { ...this.#caps } });
  }

  async respondInteraction(requestId: string, reply: BotEngineInteractionReply): Promise<boolean> {
    this.interactionReplies.push({ requestId, reply });
    this.emit({ type: "interaction_resolved", requestId });
    return true;
  }

  async resetSession(): Promise<void> {
    this.resetCount += 1;
    this.#sessionId = null;
    this.#transcript = [];
  }

  async close(): Promise<void> {
    this.closed = true;
    this.#running = false;
    this.onClose?.();
  }
}

class EventCollector {
  readonly events: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
  readonly metadata: RuntimeMetadata[] = [];
  readonly #waiters = new Set<() => void>();

  recordEvent = (event: RuntimeEvent, runtimeId: string): void => {
    RuntimeEventSchema.parse(event);
    this.events.push({ runtimeId, event });
    for (const wake of [...this.#waiters]) wake();
  };

  recordMetadata = (meta: RuntimeMetadata): void => {
    RuntimeMetadataSchema.parse(meta);
    this.metadata.push(meta);
    for (const wake of [...this.#waiters]) wake();
  };

  async waitForEvent<T extends RuntimeEvent>(
    predicate: (entry: { runtimeId: string; event: RuntimeEvent }) => boolean,
    timeoutMs = 5_000,
  ): Promise<T> {
    const existing = this.events.find(predicate);
    if (existing) return existing.event as T;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(check);
        reject(new Error("Timed out waiting for runtime event"));
      }, timeoutMs);
      const check = () => {
        const hit = this.events.find(predicate);
        if (hit) {
          clearTimeout(timer);
          this.#waiters.delete(check);
          resolve(hit.event as T);
        }
      };
      this.#waiters.add(check);
    });
  }
}

function createAllReadyEngines(): BotEngineOption[] {
  return BOT_ENGINE_KINDS.map((kind) => ({
    kind,
    label: BOT_ENGINE_LABELS[kind],
    ready: true,
  }));
}

async function createMultiEngineHarness(options?: {
  availableEngines?: () => readonly BotEngineOption[];
  setSessionArchived?: BotHostCallbacks["setSessionArchived"];
  onExternalEngineSessionBound?: BotHostCallbacks["onExternalEngineSessionBound"];
  publishBotNotice?: BotHostCallbacks["publishBotNotice"];
  onAdapterCreated?: (adapter: MockExternalEngineAdapter) => void;
  adapterOverrides?: (input: MockAdapterCreateInput) => Partial<BotEngineCapabilities> | undefined;
}) {
  const stateDir = await makeTempDir("orbis-multi-engine-");
  const projectDir = join(stateDir, "project");
  await mkdir(projectDir, { recursive: true });

  const fleet = new BotFleetManager(stateDir, {
    modelResolver: makeEmptyModelResolver(),
    autoReleaseMs: 0,
  });
  fleets.push(fleet);

  const collector = new EventCollector();
  const backend = new BotForemanBackend({
    hostId: "host-multi-engine-test",
    resolveBotManager: (botId) => fleet.resolveManager(botId),
    listBotManagers: () => fleet.listManagers(),
  });
  backend.setEventSink(collector.recordEvent);
  backend.onMetadataChange = collector.recordMetadata;
  backends.push(backend);

  const adapters: MockExternalEngineAdapter[] = [];
  const boundSessions: Array<{ botId: string; engineKind: BotEngineKind; engineSessionId: string }> = [];

  fleet.attachHost({
    availableAgents: () => ["claude", "codex", "pi"],
    listSessions: async () => [],
    activateSession: async () => {
      throw new Error("unexpected activateSession");
    },
    sendPrompt: async () => true,
    runtimeStatus: () => "idle",
    ensureForemanOnline: (botId) => backend.ensureBotOnline(botId),
    submitForemanPrompt: (botId, promptText, opts) => backend.submitPrompt(botId, promptText, opts),
    stopForemanRun: (botId) => backend.stopActiveRun(botId),
    resetForemanSession: (botId) => backend.resetBotSession(botId),
    refreshForemanMetadata: (botId) => backend.refreshBotMetadata(botId),
    takeForemanOffline: (botId, reason) => backend.takeBotOffline(botId, reason),
    foremanRuntimeStatus: (runtimeId) => backend.runtimeStatus(runtimeId),
    availableEngines: options?.availableEngines ?? createAllReadyEngines,
    ...(options?.setSessionArchived ? { setSessionArchived: options.setSessionArchived } : {}),
    ...(options?.publishBotNotice ? { publishBotNotice: options.publishBotNotice } : {}),
    onExternalEngineSessionBound: (botId, engineKind, engineSessionId) => {
      boundSessions.push({ botId, engineKind, engineSessionId });
      options?.onExternalEngineSessionBound?.(botId, engineKind, engineSessionId);
    },
    createEngineAdapter: (input) => {
      const adapter = new MockExternalEngineAdapter(input, options?.adapterOverrides?.(input));
      adapters.push(adapter);
      options?.onAdapterCreated?.(adapter);
      return adapter;
    },
  });

  return { stateDir, projectDir, fleet, backend, collector, adapters, boundSessions };
}

describe("Multi-Engine Bot Backends (Wave 3 Host Integration)", () => {
  it("creates bots across all 5 engineKinds with valid snapshots, summaries, and no legacy agentKind/spawnMode", async () => {
    const { stateDir, fleet, adapters } = await createMultiEngineHarness({
      availableEngines: () => [
        { kind: "orbis", label: BOT_ENGINE_LABELS.orbis, ready: true },
        { kind: "claude", label: BOT_ENGINE_LABELS.claude, ready: true },
        { kind: "codex", label: BOT_ENGINE_LABELS.codex, ready: true },
        { kind: "agy", label: BOT_ENGINE_LABELS.agy, ready: false, reason: "待登录" },
        { kind: "pi", label: BOT_ENGINE_LABELS.pi, ready: true },
      ],
    });

    // Default bot is always orbis initially.
    const defaultSnap = HostBotSnapshotSchema.parse(await fleet.read("default"));
    expect(defaultSnap.engineKind).toBe("orbis");
    expect(defaultSnap.availableEngines?.map((e) => e.kind)).toEqual(["orbis", "claude", "codex", "agy", "pi"]);
    expect("agentKind" in (defaultSnap as Record<string, unknown>)).toBe(false);
    expect("spawnMode" in (defaultSnap as Record<string, unknown>)).toBe(false);

    const createdIds: Partial<Record<BotEngineKind, string>> = { orbis: "default" };
    for (const kind of ["claude", "codex", "agy", "pi"] as const) {
      const res = await fleet.create({
        name: `Bot-${kind}`,
        engineKind: kind,
      });
      expect(res.status).toBe("applied");
      const parsed = HostBotSnapshotSchema.parse(res.snapshot);
      expect(parsed.engineKind).toBe(kind);
      expect(parsed.availableEngines?.map((e) => e.kind)).toEqual(["orbis", "claude", "codex", "agy", "pi"]);
      expect(parsed.modelReady).toBe(kind !== "agy");
      expect("agentKind" in (parsed as Record<string, unknown>)).toBe(false);
      expect("spawnMode" in (parsed as Record<string, unknown>)).toBe(false);
      createdIds[kind] = parsed.botId!;

      // Verify persisted ledger contains engineKind and never writes agentKind/spawnMode.
      const ledgerRaw = JSON.parse(
        await readFile(join(stateDir, "bots", parsed.botId!, "orbis-bot.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(ledgerRaw.engineKind).toBe(kind);
      expect("agentKind" in ledgerRaw).toBe(false);
      expect("spawnMode" in ledgerRaw).toBe(false);
    }

    // All 4 non-orbis bots were instantiated via host createEngineAdapter seam.
    expect(adapters.map((a) => a.kind)).toEqual(["claude", "codex", "agy", "pi"]);

    // BotSummary list includes accurate engineKind for every bot, and omits unconfirmed standby thinkingLevel for external engines.
    const enriched = HostBotSnapshotSchema.parse(await fleet.read("default"));
    for (const kind of BOT_ENGINE_KINDS) {
      const summary = enriched.bots?.find((b) => b.id === createdIds[kind]);
      expect(summary?.engineKind).toBe(kind);
    }

    // External engine without reported/persisted thinking omits thinkingLevel instead of fabricating "off".
    const standbyHarness = await createMultiEngineHarness({
      adapterOverrides: () => ({ currentThinking: null }),
    });
    const codexCreated = await standbyHarness.fleet.create({ name: "StandbyCodex", engineKind: "codex" });
    const standbySnap = HostBotSnapshotSchema.parse(codexCreated.snapshot);
    expect(standbySnap.thinkingLevel).toBeUndefined();
    expect("thinkingLevel" in (standbySnap as Record<string, unknown>)).toBe(false);
    const standbySummaries = await standbyHarness.fleet.listSummaries();
    const codexSummary = standbySummaries.find((b) => b.id === standbySnap.botId);
    expect(codexSummary?.thinkingLevel).toBeUndefined();
    expect("thinkingLevel" in (codexSummary as Record<string, unknown>)).toBe(false);
  });

  // A native binding can arrive just before reset enqueues its ledger write,
  // yet finish loading the ledger after reset. The adapter identity is unchanged.
  it("discards a queued old binding across same-engine reset and accepts the next session", async () => {
    const { fleet, stateDir, boundSessions } = await createMultiEngineHarness();
    await fleet.create({ name: "Reviewer" });
    const manager = await fleet.getManager("reviewer");
    await manager.configure({ engineKind: "agy" });
    const adapter = manager.engineAdapter as MockExternalEngineAdapter;
    const ledgerId = async () => JSON.parse(await readFile(join(stateDir, "bots", "reviewer", "orbis-bot.json"), "utf8")).engineSessionId;
    await manager.recordExternalEngineSession("agy:first", adapter);
    let pending: Promise<void> | undefined;
    vi.spyOn(manager, "ensureEngineAdapter").mockImplementationOnce(() => {
      queueMicrotask(() => { pending = manager.recordExternalEngineSession("agy:obsolete", adapter); });
      return Promise.resolve(adapter);
    });
    await manager.resetSession();
    expect(pending).toBeDefined();
    await pending;
    expect(manager.engineAdapter).toBe(adapter);
    expect(await ledgerId()).toBeNull();
    expect(boundSessions.map(s => s.engineSessionId)).toEqual(["agy:first"]);
    adapter.emit({ type: "session_bound", engineSessionId: "agy:new" });
    await vi.waitFor(() => expect(boundSessions.map(s => s.engineSessionId)).toEqual(["agy:first", "agy:new"]));
    expect(await ledgerId()).toBe("agy:new");
  });

  // A failed native reset must not leave the reused adapter permanently muted.
  it("keeps capability events subscribed if the same adapter fails to reset", async () => {
    const { fleet, collector } = await createMultiEngineHarness();
    await fleet.create({ name: "Reviewer" });
    const manager = await fleet.getManager("reviewer");
    await manager.configure({ engineKind: "agy" });
    const adapter = manager.engineAdapter as MockExternalEngineAdapter;
    vi.spyOn(adapter, "resetSession").mockRejectedValueOnce(new Error("transcript cleanup failed"));
    await expect(manager.resetSession()).rejects.toThrow("transcript cleanup failed");
    collector.metadata.length = 0;
    adapter.emit({ type: "capabilities_changed", capabilities: adapter.getCachedCapabilities() });
    expect(collector.metadata.map(m => m.runtimeId)).toEqual([manager.runtimeId]);
  });

  // Cold reset must cancel a blocked restore, then serialize new subscriptions
  // behind native cleanup. No stale session should ever be announced.
  it("replaces an in-flight cold restore without publishing pre-reset history", async () => {
    const { fleet, backend, collector } = await createMultiEngineHarness();
    await fleet.create({ name: "Reviewer" });
    const manager = await fleet.getManager("reviewer");
    await manager.configure({ engineKind: "agy" });
    const { botId, runtimeId, engineAdapter } = manager;
    await backend.takeBotOffline(botId);
    collector.metadata.length = 0;
    collector.events.length = 0;
    let releaseRead!: () => void, releaseReset!: () => void;
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    const resetGate = new Promise<void>(resolve => { releaseReset = resolve; });
    const read = vi.spyOn(engineAdapter, "readPersistedTranscript").mockImplementationOnce(async () => {
      await readGate;
      return [{ role: "assistant", text: "obsolete history", timestamp: 1 }];
    });
    const reset = vi.spyOn(engineAdapter, "resetSession").mockImplementationOnce(() => resetGate);
    const old = backend.ensureBotOnline(botId);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    const clearing = manager.resetSession();
    await vi.waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
    const subscriber = backend.ensureBotOnline(botId);
    releaseRead();
    expect(await old).toBeNull();
    expect(collector.metadata.filter(m => m.runtimeId === runtimeId)).toEqual([]);
    expect(collector.events.filter(e => e.runtimeId === runtimeId)).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    releaseReset();
    await clearing;
    expect(await subscriber).toEqual({ runtimeId, sessionId: runtimeId });
    expect(read).toHaveBeenCalledTimes(2);
    expect(collector.metadata.filter(m => m.runtimeId === runtimeId)).toHaveLength(1);
  });

  // Refresh may be loading an adapter's transcript when a newer switch wins.
  // The late read must not repopulate the new session even on the same route.
  it("drops an old metadata restore when another engine resets the runtime", async () => {
    const { fleet, backend, collector } = await createMultiEngineHarness();
    await fleet.create({ name: "Reviewer" });
    const manager = await fleet.getManager("reviewer");
    const { botId, runtimeId } = manager;
    vi.spyOn(backend, "resetBotSession").mockResolvedValueOnce(undefined);
    await manager.configure({ engineKind: "agy" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const read = vi.spyOn(manager.engineAdapter, "readPersistedTranscript").mockImplementationOnce(async () => {
      await gate;
      return [{ role: "assistant", text: "wrong engine", timestamp: 1 }];
    });
    const refreshing = backend.refreshBotMetadata(botId);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    await manager.configure({ engineKind: "codex" });
    release();
    await refreshing;
    backend.dispatchCommand(runtimeId, "verify-clean", {
      type: "session.sync", sessionId: runtimeId, syncId: "clean", range: "preview",
    });
    const snapshot = await collector.waitForEvent<Extract<RuntimeEvent, { type: "session.snapshot" }>>(
      row => row.runtimeId === runtimeId && row.event.type === "session.snapshot" && row.event.syncId === "clean",
    );
    expect(snapshot.entries).toEqual([]);
  });

  // Claude fills its catalog cache without emitting a second native event. A
  // permission change during the read must not permanently suppress the menus.
  it("publishes a slow Claude catalog after a faster permission update", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { fleet, collector } = await createMultiEngineHarness({
      adapterOverrides: () => ({ models: [], thinkingLevels: [] }),
      onAdapterCreated: adapter => {
        const cached = adapter.getCachedCapabilities.bind(adapter);
        vi.spyOn(adapter, "getCapabilities").mockImplementation(async () => {
          await gate;
          vi.spyOn(adapter, "getCachedCapabilities").mockImplementation(() => ({
            ...cached(), models: [{ value: "opus", label: "Opus" }, { value: "sonnet", label: "Sonnet" }],
            thinkingLevels: [{ value: "low", label: "Low" }, { value: "high", label: "High" }],
          }));
          return adapter.getCachedCapabilities();
        });
      },
    });
    await fleet.create({ name: "Reviewer" });
    const manager = await fleet.getManager("reviewer");
    await manager.configure({ engineKind: "claude" });
    const adapter = manager.engineAdapter as MockExternalEngineAdapter;
    expect(adapter.getCapabilities).toHaveBeenCalled();
    collector.events.length = 0;
    await adapter.setPermissionMode("acceptEdits");
    const menu = (loaded: boolean) => collector.waitForEvent<Extract<RuntimeEvent, { type: "runtime.capabilities" }>>(
      row => row.runtimeId === manager.runtimeId && row.event.type === "runtime.capabilities" &&
        row.event.capabilities.commands.some(c => c.name === "model") === loaded,
    );
    expect((await menu(false)).capabilities.commands.map(c => c.name)).toContain("permission");
    release();
    expect((await menu(true)).capabilities.commands.map(c => c.name)).toEqual(expect.arrayContaining(["model", "thinking", "permission"]));
    expect(adapter.getCachedCapabilities().currentPermissionMode).toBe("acceptEdits");
  });

  // A state subscription may be the first reader of a cold secondary Bot.
  // Invalidation must work even when there is no #active session to remove.
  it.each(["disable", "delete", "stop"])("does not resurrect a cold Bot after %s during restore", async action => {
    const { fleet, backend, collector } = await createMultiEngineHarness();
    await fleet.create({ name: "Reviewer" });
    const manager = await fleet.getManager("reviewer");
    await manager.configure({ engineKind: "agy" });
    await backend.takeBotOffline(manager.botId);
    const { runtimeId, botId } = manager;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const restore = vi.spyOn(manager.engineAdapter, "readPersistedTranscript").mockImplementationOnce(async () => {
      await gate;
      return [];
    });
    collector.metadata.length = 0;
    collector.events.length = 0;
    const pending = backend.ensureBotOnline(botId);
    await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
    if (action === "disable") await manager.configure({ enabled: false });
    else if (action === "delete") await fleet.delete(botId);
    else await backend.stop();
    release();
    expect(await pending).toBeNull();
    expect(backend.directoryEntries().some(r => r.runtimeId === runtimeId)).toBe(false);
    expect(collector.metadata.some(r => r.runtimeId === runtimeId)).toBe(false);
    expect(collector.events.some(e => e.runtimeId === runtimeId)).toBe(false);
  });

  // A cancelled read's finally must not remove the replacement activation.
  it("shares only the new online generation after offline and recovers secondary permissions", async () => {
    const { fleet, backend, collector } = await createMultiEngineHarness();
    await fleet.create({ name: "Reviewer" });
    const manager = await fleet.getManager("reviewer");
    await manager.configure({ engineKind: "agy" });
    const { botId, runtimeId } = manager;
    await backend.takeBotOffline(botId);
    collector.metadata.length = 0;
    const releases: Array<() => void> = [];
    const restore = vi.spyOn(manager.engineAdapter, "readPersistedTranscript").mockImplementation(() =>
      new Promise(resolve => releases.push(() => resolve([]))));
    const old = backend.ensureBotOnline(botId);
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    await backend.takeBotOffline(botId);
    const fresh = backend.ensureBotOnline(botId);
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[0]!();
    expect(await old).toBeNull();
    const concurrent = backend.ensureBotOnline(botId);
    releases[1]!();
    for (const result of await Promise.all([fresh, concurrent])) expect(result).toEqual({ runtimeId, sessionId: runtimeId });
    expect(restore).toHaveBeenCalledTimes(2);
    expect(collector.metadata.filter(r => r.runtimeId === runtimeId)).toHaveLength(1);
    expect(backend.directoryEntries().find(r => r.runtimeId === runtimeId)?.permissionManagement).toBeDefined();
  });

  // No previous active session is required to publish controls. A late native
  // binding from the old adapter must not overwrite the next engine's ledger.
  it("brings a cold secondary foreman online on switch and ignores obsolete bindings", async () => {
    const { fleet, backend, boundSessions } = await createMultiEngineHarness();
    await fleet.create({ name: "Reviewer" });
    const manager = await fleet.getManager("reviewer");
    await backend.takeBotOffline(manager.botId);
    expect(backend.runtimeStatus(manager.runtimeId)).toBe("offline");
    await manager.configure({ engineKind: "agy" });
    expect(backend.directoryEntries().find(r => r.runtimeId === manager.runtimeId)?.permissionManagement).toBeDefined();
    const previous = manager.engineAdapter;
    await manager.configure({ engineKind: "codex" });
    await manager.recordExternalEngineSession("agy:late", previous);
    expect(boundSessions).toEqual([]);
    expect(manager.engineKind).toBe("codex");
    expect(fleet.defaultManager.engineKind).toBe("orbis");
  });

  it("switches engines (orbis -> claude -> codex), retires old engineSessionId, resets chat entries, and preserves soul/memory/projectDirs/items", async () => {
    const stateDir = await makeTempDir("orbis-switch-engine-");
    const projectDir = join(stateDir, "project");
    await mkdir(projectDir, { recursive: true });
    await mkdir(join(stateDir, "bot", "home"), { recursive: true });

    const customSoul = "# Custom Foreman Soul\nKeep everything deterministic.\n";
    const customMemory = "# Memory\n- [fact] Always preserve workbench items across engine switches.\n";
    const seedItem: BotDispatchItem = {
      id: "item-preserve-1",
      title: "Preserve me",
      repoPath: projectDir,
      cwd: projectDir,
      branch: "feat/keep-me",
      agentKind: "codex",
      sessionId: "worker-sess-1",
      runtimeId: "worker-rt-1",
      status: "completed",
      summary: "done",
      pendingPrompt: null,
      createdAt: 1_000,
      updatedAt: 2_000,
      origin: "dispatched",
    };

    // Pre-seed default bot with custom SOUL.md, MEMORY.md, projectDirs, and a workbench item before first load.
    await writeFile(join(stateDir, "bot", "home", "SOUL.md"), customSoul, "utf8");
    await writeFile(join(stateDir, "bot", "home", "MEMORY.md"), customMemory, "utf8");
    await writeFile(
      join(stateDir, "orbis-bot.json"),
      JSON.stringify({ version: 2, projectDirs: [projectDir], items: [seedItem] }),
      "utf8",
    );

    const fleet = new BotFleetManager(stateDir, {
      modelResolver: makeEmptyModelResolver(),
      autoReleaseMs: 0,
    });
    fleets.push(fleet);

    const collector = new EventCollector();
    const backend = new BotForemanBackend({
      hostId: "host-switch-test",
      resolveBotManager: (botId) => fleet.resolveManager(botId),
      listBotManagers: () => fleet.listManagers(),
    });
    backend.setEventSink(collector.recordEvent);
    backend.onMetadataChange = collector.recordMetadata;
    backends.push(backend);

    const adapters: MockExternalEngineAdapter[] = [];
    const boundSessions: Array<{ botId: string; engineKind: BotEngineKind; engineSessionId: string }> = [];
    fleet.attachHost({
      availableAgents: () => ["claude", "codex"],
      listSessions: async () => [],
      activateSession: async () => {
        throw new Error("unexpected activateSession");
      },
      sendPrompt: async () => true,
      runtimeStatus: () => "idle",
      ensureForemanOnline: (id) => backend.ensureBotOnline(id),
      submitForemanPrompt: (id, promptText, opts) => backend.submitPrompt(id, promptText, opts),
      resetForemanSession: (id) => backend.resetBotSession(id),
      refreshForemanMetadata: (id) => backend.refreshBotMetadata(id),
      takeForemanOffline: (id, reason) => backend.takeBotOffline(id, reason),
      foremanRuntimeStatus: (runtimeId) => backend.runtimeStatus(runtimeId),
      availableEngines: createAllReadyEngines,
      onExternalEngineSessionBound: (id, engineKind, engineSessionId) => {
        boundSessions.push({ botId: id, engineKind, engineSessionId });
      },
      createEngineAdapter: (input) => {
        const adapter = new MockExternalEngineAdapter(input);
        adapters.push(adapter);
        return adapter;
      },
    });

    const botId = "default";
    const botRt = botRuntimeId(botId);
    const initial = await fleet.read(botId);
    expect(initial.engineKind).toBe("orbis");
    expect(initial.items.map((i) => i.id)).toEqual(["item-preserve-1"]);

    // Switch 1: orbis -> claude
    const toClaude = await fleet.configure(
      { botId, expectedRevision: initial.revision, engineKind: "claude" },
      { actor: "owner" },
    );
    expect(toClaude.status).toBe("applied");
    expect(toClaude.snapshot.engineKind).toBe("claude");
    const claudeAdapter = adapters.find((a) => a.init.botId === botId && a.kind === "claude");
    expect(claudeAdapter).toBeDefined();

    // Run a turn on Claude, bind an external Claude session ID, and emit chat messages.
    claudeAdapter!.promptHandler = async (adapter) => {
      adapter.emit({ type: "session_bound", engineSessionId: "claude-ext-sess-99" });
      adapter.emit({ type: "text_delta", delta: "hello from claude" });
      return "hello from claude";
    };
    await backend.ensureBotOnline(botId);
    const file = join(fleet.defaultManager.homeDir, ".orbis-uploads", "b".repeat(64), "note.txt");
    expect(
      backend.dispatchCommand(botRt, "cmd-claude-msg", {
        type: "user_message",
        text: "hi claude",
        attachments: [file],
        messageId: "msg-claude-1",
      }),
    ).toBe("handled");
    await collector.waitForEvent(
      ({ runtimeId, event }) => runtimeId === botRt && event.type === "turn.finished",
    );
    expect((await claudeAdapter!.readPersistedTranscript())[0]).toMatchObject({
      role: "user", text: `hi claude\n\n附件路径：\n${file}`,
    });
    await vi.waitFor(async () => {
      const owned = await fleet.defaultManager.ownedTargetSet();
      expect(owned.sessionIds).toContain("claude-ext-sess-99");
      expect(owned.engineSessionIds).toContain("claude-ext-sess-99");
    });
    expect(boundSessions).toContainEqual({
      botId,
      engineKind: "claude",
      engineSessionId: "claude-ext-sess-99",
    });

    // Verify chat history currently has entries via session.sync.
    backend.dispatchCommand(botRt, "cmd-sync-before", {
      type: "session.sync",
      sessionId: botRt,
      syncId: "sync-before",
      range: "preview",
    });
    const syncBefore = await collector.waitForEvent<Extract<RuntimeEvent, { type: "session.snapshot" }>>(
      ({ runtimeId, event }) =>
        runtimeId === botRt && event.type === "session.snapshot" && event.syncId === "sync-before",
    );
    expect(syncBefore.entries.length).toBeGreaterThanOrEqual(2);

    // Switch 2: claude -> codex
    const beforeCodex = await fleet.read(botId);
    const toCodex = await fleet.configure(
      { botId, expectedRevision: beforeCodex.revision, engineKind: "codex" },
      { actor: "owner" },
    );
    expect(toCodex.status).toBe("applied");
    expect(toCodex.snapshot.engineKind).toBe("codex");
    expect(claudeAdapter!.closed).toBe(true);

    // Old Claude session ID must remain retired in ownedTargetSet(), engineSessionIds, managedSessionIds, and internal-state.json.
    const ownedAfter = await fleet.defaultManager.ownedTargetSet();
    expect(ownedAfter.sessionIds).toContain("claude-ext-sess-99");
    expect(ownedAfter.engineSessionIds).toContain("claude-ext-sess-99");
    expect((await fleet.collectOwnedTargets()).engineSessionIds).toContain("claude-ext-sess-99");
    expect(toCodex.snapshot.managedSessionIds).toContain("claude-ext-sess-99");
    const internalState = JSON.parse(
      await readFile(join(stateDir, "bot", "internal-state.json"), "utf8"),
    ) as { retiredBotSessionIds?: string[]; retiredEngineSessionIds?: string[] };
    expect(internalState.retiredBotSessionIds).toContain("claude-ext-sess-99");
    expect(internalState.retiredEngineSessionIds).toContain("claude-ext-sess-99");

    // Chat entries must have been reset on engine switch.
    backend.dispatchCommand(botRt, "cmd-sync-after", {
      type: "session.sync",
      sessionId: botRt,
      syncId: "sync-after",
      range: "preview",
    });
    const syncAfter = await collector.waitForEvent<Extract<RuntimeEvent, { type: "session.snapshot" }>>(
      ({ runtimeId, event }) =>
        runtimeId === botRt && event.type === "session.snapshot" && event.syncId === "sync-after",
    );
    expect(syncAfter.entries).toEqual([]);

    // SOUL.md, MEMORY.md, projectDirs, and workbench items are all preserved across engine switches.
    expect(toCodex.snapshot.soul).toBe(customSoul);
    expect(toCodex.snapshot.memory).toBe(customMemory);
    expect(toCodex.snapshot.projectDirs).toEqual([projectDir]);
    expect(toCodex.snapshot.items.map((i) => i.id)).toEqual(["item-preserve-1"]);
  });

  it("serves /v1/bot/mcp via HostLoopbackServer with auth checks and owner-turn context propagation", async () => {
    const archiveCalls: Array<{ agentKind: string; sessionId: string; archived: boolean }> = [];
    const { stateDir, projectDir, fleet, adapters } = await createMultiEngineHarness({
      setSessionArchived: async (target, archived, inScope) => {
        if (!inScope(projectDir)) return { status: "skipped", reason: "out_of_scope" };
        archiveCalls.push({ agentKind: target.agentKind, sessionId: target.sessionId, archived });
        return { status: "changed", reason: "archived" };
      },
    });

    const loopback = new HostLoopbackServer({
      stateDir,
      hostId: "host-mcp-test",
      onBotMcp: (input, signal) => fleet.handleMcpRequest(input, signal),
    });
    loopbacks.push(loopback);
    const descriptor = await loopback.start();
    const mcpUrl = `${descriptor.url.replace(/^ws:/, "http:")}/v1/bot/mcp`;

    const created = await fleet.create({
      name: "McpBot",
      engineKind: "claude",
      projectDirs: [projectDir],
    });
    expect(created.status).toBe("applied");
    const botId = created.snapshot.botId!;
    const adapter = adapters.find((a) => a.init.botId === botId && a.kind === "claude")!;
    expect(adapter).toBeDefined();
    const validMcpToken = adapter.init.mcpToken;

    const postMcp = async (opts: {
      loopbackToken?: string;
      botId?: string;
      mcpToken?: string;
      body: unknown;
    }) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opts.loopbackToken ?? descriptor.token}`,
          "content-type": "application/json",
          "x-orbis-bot-id": opts.botId ?? botId,
          "x-orbis-bot-mcp-token": opts.mcpToken ?? validMcpToken,
        },
        body: JSON.stringify(opts.body),
      });
      const json = res.status === 202 ? undefined : ((await res.json()) as Record<string, unknown>);
      return { status: res.status, json };
    };

    // 1. Auth rejections
    const badBearer = await postMcp({
      loopbackToken: "wrong-loopback-token",
      body: { jsonrpc: "2.0", id: 1, method: "initialize" },
    });
    expect(badBearer.status).toBe(401);

    const badMcpToken = await postMcp({
      mcpToken: "wrong-bot-mcp-token",
      body: { jsonrpc: "2.0", id: 2, method: "initialize" },
    });
    expect(badMcpToken.status).toBe(401);

    const unknownBot = await postMcp({
      botId: "nonexistent-bot",
      body: { jsonrpc: "2.0", id: 3, method: "initialize" },
    });
    expect(unknownBot.status).toBe(404);

    // 2. Valid initialize, tools/list, and orbis/system_prompt
    const initRes = await postMcp({
      body: { jsonrpc: "2.0", id: 4, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    });
    expect(initRes.status).toBe(200);
    expect((initRes.json?.result as Record<string, unknown>)?.protocolVersion).toBe("2024-11-05");

    const listRes = await postMcp({
      body: { jsonrpc: "2.0", id: 5, method: "tools/list" },
    });
    expect(listRes.status).toBe(200);
    const toolNames = ((listRes.json?.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
    expect(toolNames).toContain("set_sessions_archived");
    expect(toolNames).toContain("list_workspaces");

    const promptRes = await postMcp({
      body: { jsonrpc: "2.0", id: 6, method: "orbis/system_prompt" },
    });
    expect(promptRes.status).toBe(200);
    expect(typeof (promptRes.json?.result as { systemPrompt?: unknown })?.systemPrompt).toBe("string");

    // 3. Owner-turn context propagation: calling set_sessions_archived outside an owner turn skips.
    const outsideCall = await postMcp({
      body: {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "set_sessions_archived",
          arguments: {
            archived: true,
            sessions: [{ agentKind: "codex", sessionId: "sess-outside" }],
          },
        },
      },
    });
    expect(outsideCall.status).toBe(200);
    const outsideText = (
      (outsideCall.json?.result as { content: Array<{ text: string }> }).content[0]?.text ?? ""
    );
    expect(JSON.parse(outsideText).results[0].status).toBe("skipped");
    expect(archiveCalls).toHaveLength(0);

    // 4. Inside promptFromOwner, MCP call inherits owner-turn permissions and succeeds.
    const manager = await fleet.getManager(botId);
    let insideResultText = "";
    adapter.promptHandler = async () => {
      const callRes = await postMcp({
        body: {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: {
            name: "set_sessions_archived",
            arguments: {
              archived: true,
              sessions: [{ agentKind: "codex", sessionId: "sess-owner-1" }],
            },
          },
        },
      });
      expect(callRes.status).toBe(200);
      insideResultText = (
        (callRes.json?.result as { content: Array<{ text: string }> }).content[0]?.text ?? ""
      );
      return "archived via mcp";
    };

    const ownerTurnResult = await manager.promptFromOwner("archive old session", "archive old session");
    expect(ownerTurnResult.ok).toBe(true);
    expect(ownerTurnResult.text).toBe("archived via mcp");
    expect(JSON.parse(insideResultText).results[0].status).toBe("changed");
    expect(archiveCalls).toEqual([{ agentKind: "codex", sessionId: "sess-owner-1", archived: true }]);

    // 5. After promptFromOwner finishes, owner turn is cleared (background turn cannot archive).
    let bgResultText = "";
    adapter.promptHandler = async () => {
      const callRes = await postMcp({
        body: {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: {
            name: "set_sessions_archived",
            arguments: {
              archived: true,
              sessions: [{ agentKind: "codex", sessionId: "sess-bg-1" }],
            },
          },
        },
      });
      expect(callRes.status).toBe(200);
      bgResultText = (
        (callRes.json?.result as { content: Array<{ text: string }> }).content[0]?.text ?? ""
      );
      return "bg done";
    };
    const bgRes = await manager.promptFromBackground("background check");
    expect(bgRes.ok).toBe(true);
    expect(JSON.parse(bgResultText).results[0].status).toBe("skipped");
    expect(archiveCalls).toHaveLength(1);
  });

  it("streams text without tool noise, handles /model /thinking /permission and permissions.update, and bridges native interactions in BotForemanBackend", async () => {
    const { stateDir, fleet, backend, collector, adapters } = await createMultiEngineHarness();

    const created = await fleet.create({
      name: "StreamBot",
      engineKind: "claude",
    });
    expect(created.status).toBe("applied");
    const botId = created.snapshot.botId!;
    const botRt = botRuntimeId(botId);
    const adapter = adapters.find((a) => a.init.botId === botId && a.kind === "claude")!;
    expect(adapter).toBeDefined();

    await backend.ensureBotOnline(botId);

    // 1. Capabilities include /model, /thinking, and /permission.
    const initialCaps = await collector.waitForEvent<Extract<RuntimeEvent, { type: "runtime.capabilities" }>>(
      ({ runtimeId, event }) => runtimeId === botRt && event.type === "runtime.capabilities",
    );
    const cmdNames = initialCaps.capabilities.commands.map((c) => c.name);
    expect(cmdNames).toContain("model");
    expect(cmdNames).toContain("thinking");
    expect(cmdNames).toContain("permission");

    // 2. Streaming thinking_delta, tool_start, tool_end, text_delta, plus native interaction round-trip.
    let releasePrompt!: () => void;
    const promptWait = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });

    adapter.promptHandler = async (self) => {
      self.emit({ type: "thinking_delta", delta: "planning step" });
      self.emit({ type: "tool_start", toolCallId: "tc-1", toolName: "bash", args: { command: "git status" } });
      self.emit({
        type: "interaction_request",
        request: {
          requestId: "req-approve-1",
          extensionId: "claude-bot",
          kind: "select",
          title: "允许执行 bash？",
          description: "git status",
          options: [
            { value: "allow", label: "允许" },
            { value: "deny", label: "拒绝" },
          ],
        },
      });
      await promptWait;
      self.emit({ type: "tool_end", toolCallId: "tc-1", toolName: "bash", isError: false, resultText: "clean" });
      self.emit({ type: "text_delta", delta: "Repository is clean." });
      return "Repository is clean.";
    };

    expect(
      backend.dispatchCommand(botRt, "cmd-turn-1", {
        type: "user_message",
        text: "check repo status",
        messageId: "u-turn-1",
      }),
    ).toBe("handled");

    // Wait for interaction.requested and verify status transitions to waiting_local_interaction / needs_you.
    const reqEv = await collector.waitForEvent<Extract<RuntimeEvent, { type: "interaction.requested" }>>(
      ({ runtimeId, event }) =>
        runtimeId === botRt && event.type === "interaction.requested" && event.request.requestId === "req-approve-1",
    );
    expect(reqEv.request.kind).toBe("select");
    expect(reqEv.request.title).toBe("允许执行 bash？");
    expect(backend.runtimeStatus(botRt)).toBe("needs_you");
    expect(collector.metadata.at(-1)?.status).toBe("waiting_local_interaction");

    // Dispatch interaction.respond and verify adapter receives mapped reply + interaction.resolved emitted.
    expect(
      backend.dispatchCommand(botRt, "cmd-interact-1", {
        type: "interaction.respond",
        requestId: "req-approve-1",
        extensionId: "claude-bot",
        response: { kind: "select", value: "allow" },
      }),
    ).toBe("handled");

    const resolvedEv = await collector.waitForEvent<Extract<RuntimeEvent, { type: "interaction.resolved" }>>(
      ({ runtimeId, event }) =>
        runtimeId === botRt && event.type === "interaction.resolved" && event.requestId === "req-approve-1",
    );
    expect(resolvedEv.source).toBe("remote");
    expect(adapter.interactionReplies).toEqual([
      { requestId: "req-approve-1", reply: { decision: "select", value: "allow" } },
    ]);
    await collector.waitForEvent(
      ({ runtimeId, event }) =>
        runtimeId === botRt &&
        event.type === "command.result" &&
        event.commandId === "cmd-interact-1" &&
        event.status === "success",
    );
    expect(backend.runtimeStatus(botRt)).toBe("running");

    // Finish the turn and verify deltas + persisted entries.
    releasePrompt();
    const finished = await collector.waitForEvent<Extract<RuntimeEvent, { type: "turn.finished" }>>(
      ({ runtimeId, event }) => runtimeId === botRt && event.type === "turn.finished",
    );
    expect(finished.outcome).toBe("completed");
    expect(
      collector.events.some(
        ({ runtimeId, event }) =>
          runtimeId === botRt &&
          event.type === "message.delta" &&
          event.contentType === "thinking" &&
          event.delta === "planning step",
      ),
    ).toBe(false);
    expect(
      collector.events.some(
        ({ runtimeId, event }) =>
          runtimeId === botRt &&
          event.type === "message.delta" &&
          event.contentType === "text" &&
          event.delta === "Repository is clean.",
      ),
    ).toBe(true);

    // Verify tool_start/tool_end and assistant content were persisted into the session entries.
    backend.dispatchCommand(botRt, "cmd-sync-stream", {
      type: "session.sync",
      sessionId: botRt,
      syncId: "sync-stream",
      range: "preview",
    });
    const streamSync = await collector.waitForEvent<Extract<RuntimeEvent, { type: "session.snapshot" }>>(
      ({ runtimeId, event }) =>
        runtimeId === botRt && event.type === "session.snapshot" && event.syncId === "sync-stream",
    );
    const syncedMessages = streamSync.entries.map(
      (entry) => entry.data.message as { role?: string; toolSummary?: { toolName?: string; phase?: string } } | undefined,
    );
    expect(syncedMessages.some(m => m?.role === "tool" || m?.toolSummary)).toBe(false);
    expect(syncedMessages.some((m) => m?.role === "assistant")).toBe(true);

    // 3. Slash commands /model, /thinking, /permission + permissions.update update preferences without bumping revision.
    const revBefore = (await fleet.read(botId)).revision;

    expect(
      backend.dispatchCommand(botRt, "cmd-model", { type: "slash.execute", name: "model", args: "claude-pro" }),
    ).toBe("handled");
    await collector.waitForEvent(
      ({ runtimeId, event }) =>
        runtimeId === botRt && event.type === "command.result" && event.commandId === "cmd-model" && event.status === "success",
    );

    expect(
      backend.dispatchCommand(botRt, "cmd-thinking", { type: "slash.execute", name: "thinking", args: "high" }),
    ).toBe("handled");
    await collector.waitForEvent(
      ({ runtimeId, event }) =>
        runtimeId === botRt && event.type === "command.result" && event.commandId === "cmd-thinking" && event.status === "success",
    );

    expect(
      backend.dispatchCommand(botRt, "cmd-perm-slash", { type: "slash.execute", name: "permission", args: "acceptEdits" }),
    ).toBe("handled");
    await collector.waitForEvent(
      ({ runtimeId, event }) =>
        runtimeId === botRt && event.type === "command.result" && event.commandId === "cmd-perm-slash" && event.status === "success",
    );

    expect(
      backend.dispatchCommand(botRt, "cmd-perm-update", {
        type: "permissions.update",
        settingId: "mode",
        value: "bypassPermissions",
      }),
    ).toBe("handled");
    await collector.waitForEvent(
      ({ runtimeId, event }) =>
        runtimeId === botRt && event.type === "command.result" && event.commandId === "cmd-perm-update" && event.status === "success",
    );

    expect(adapter.setModelCalls).toEqual(["claude-pro"]);
    expect(adapter.setThinkingCalls).toEqual(["high"]);
    expect(adapter.setPermissionCalls).toEqual(["acceptEdits", "bypassPermissions"]);

    // Verify metadata reflects updated model, thinkingLevel, and permissionManagement.
    const latestMeta = collector.metadata.at(-1)!;
    expect(latestMeta.model?.id).toBe("claude-pro");
    expect(latestMeta.thinkingLevel).toBe("high");
    expect(latestMeta.permissionManagement?.tone).toBe("full");
    expect(latestMeta.permissionManagement?.settings[0]?.currentValue).toBe("bypassPermissions");
    expect(latestMeta.botRole).toBe("foreman");

    // Verify preferences persisted to ledger without bumping user-config revision.
    const afterPrefs = await fleet.read(botId);
    expect(afterPrefs.revision).toBe(revBefore);
    const ledgerJson = JSON.parse(
      await readFile(join(stateDir, "bots", botId, "orbis-bot.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(ledgerJson.engineModel).toBe("claude-pro");
    expect(ledgerJson.engineThinking).toBe("high");
    expect(ledgerJson.enginePermissionMode).toBe("bypassPermissions");
  });

  it("wakes an external-engine Bot via #wakeOrPublish without any Orbis API key when ready, and falls back to notice when unavailable", async () => {
    let claudeReady = true;
    const notices: Array<{ botId: string; text: string }> = [];

    const stateDir = await makeTempDir("orbis-ext-wake-");
    const projectDir = join(stateDir, "repo");
    await mkdir(projectDir, { recursive: true });

    const runningItem: BotDispatchItem = {
      id: "item-wake-1",
      title: "Run unit tests",
      repoPath: projectDir,
      cwd: projectDir,
      branch: null,
      agentKind: "codex",
      sessionId: "worker-sess-wake",
      runtimeId: "worker-rt-wake",
      status: "running",
      summary: null,
      pendingPrompt: null,
      createdAt: 1_000,
      updatedAt: 1_000,
      origin: "dispatched",
    };

    // Pre-populate default bot ledger with engineKind: "claude" and an active dispatched worker.
    await writeFile(
      join(stateDir, "orbis-bot.json"),
      JSON.stringify({
        version: 2,
        engineKind: "claude",
        projectDirs: [projectDir],
        items: [runningItem],
      }),
      "utf8",
    );

    const fleet = new BotFleetManager(stateDir, {
      modelResolver: makeEmptyModelResolver(),
      autoReleaseMs: 0,
    });
    fleets.push(fleet);

    const collector = new EventCollector();
    const backend = new BotForemanBackend({
      hostId: "host-wake-test",
      resolveBotManager: (botId) => fleet.resolveManager(botId),
      listBotManagers: () => fleet.listManagers(),
    });
    backend.setEventSink(collector.recordEvent);
    backend.onMetadataChange = collector.recordMetadata;
    backends.push(backend);

    const adapters: MockExternalEngineAdapter[] = [];
    fleet.attachHost({
      availableAgents: () => ["codex"],
      listSessions: async () => [],
      activateSession: async () => {
        throw new Error("no launch");
      },
      sendPrompt: async () => true,
      runtimeStatus: () => "idle",
      ensureForemanOnline: (botId) => backend.ensureBotOnline(botId),
      submitForemanPrompt: (botId, promptText, opts) => backend.submitPrompt(botId, promptText, opts),
      resetForemanSession: (botId) => backend.resetBotSession(botId),
      refreshForemanMetadata: (botId) => backend.refreshBotMetadata(botId),
      takeForemanOffline: (botId, reason) => backend.takeBotOffline(botId, reason),
      foremanRuntimeStatus: (runtimeId) => backend.runtimeStatus(runtimeId),
      availableEngines: () => [
        { kind: "orbis", label: BOT_ENGINE_LABELS.orbis, ready: true },
        {
          kind: "claude",
          label: BOT_ENGINE_LABELS.claude,
          ready: claudeReady,
          ...(!claudeReady ? { reason: "未安装" } : {}),
        },
      ],
      publishBotNotice: (botId, notice) => {
        notices.push({ botId, text: notice.text });
      },
      createEngineAdapter: (input) => {
        const adapter = new MockExternalEngineAdapter(input);
        adapters.push(adapter);
        return adapter;
      },
    });

    // Confirm Orbis core model resolver truly has zero credentials.
    const orbisProbe = await fleet.defaultManager.coreEngine.resolveModel();
    expect(orbisProbe.ready).toBe(false);

    // Ensure bot is online and trigger worker completion -> #wakeOrPublish should wake Claude adapter!
    await backend.ensureBotOnline("default");
    const claudeAdapter = adapters.find((a) => a.kind === "claude")!;
    expect(claudeAdapter).toBeDefined();

    await fleet.observeRuntimeUpdate({
      runtimeId: "worker-rt-wake",
      sessionId: "worker-sess-wake",
      agentKind: "codex",
      status: "idle",
      turnCompleted: true,
      lastAssistantSummary: "All 42 tests passed.",
    });

    await vi.waitFor(() => {
      expect(claudeAdapter.prompts.length).toBe(1);
    });
    expect(claudeAdapter.prompts[0]?.options?.isBackground).toBe(true);
    expect(claudeAdapter.prompts[0]?.text).toContain("item-wake-1");
    expect(notices).toHaveLength(0);

    // Now test negative case: when the external engine is NOT ready, #wakeOrPublish falls back to notice.
    claudeReady = false;
    const secondStateDir = await makeTempDir("orbis-ext-wake-unready-");
    const secondProjectDir = join(secondStateDir, "repo");
    await mkdir(secondProjectDir, { recursive: true });
    await writeFile(
      join(secondStateDir, "orbis-bot.json"),
      JSON.stringify({
        version: 2,
        engineKind: "claude",
        projectDirs: [secondProjectDir],
        items: [{ ...runningItem, id: "item-wake-2", repoPath: secondProjectDir, cwd: secondProjectDir }],
      }),
      "utf8",
    );
    const fleet2 = new BotFleetManager(secondStateDir, {
      modelResolver: makeEmptyModelResolver(),
      autoReleaseMs: 0,
    });
    fleets.push(fleet2);
    const adapters2: MockExternalEngineAdapter[] = [];
    const submitSpy = vi.fn(async () => true);
    fleet2.attachHost({
      availableAgents: () => ["codex"],
      listSessions: async () => [],
      activateSession: async () => {
        throw new Error("no launch");
      },
      sendPrompt: async () => true,
      runtimeStatus: () => "idle",
      submitForemanPrompt: submitSpy,
      availableEngines: () => [
        { kind: "orbis", label: BOT_ENGINE_LABELS.orbis, ready: true },
        { kind: "claude", label: BOT_ENGINE_LABELS.claude, ready: false, reason: "未安装" },
      ],
      publishBotNotice: (botId, notice) => {
        notices.push({ botId, text: notice.text });
      },
      createEngineAdapter: (input) => {
        const adapter = new MockExternalEngineAdapter(input);
        adapters2.push(adapter);
        return adapter;
      },
    });

    await fleet2.observeRuntimeUpdate({
      runtimeId: "worker-rt-wake",
      sessionId: "worker-sess-wake",
      agentKind: "codex",
      status: "idle",
      turnCompleted: true,
      lastAssistantSummary: "Finished while claude unavailable.",
    });

    expect(submitSpy).not.toHaveBeenCalled();
    expect(adapters2.every((a) => a.prompts.length === 0)).toBe(true);
    expect(notices.length).toBeGreaterThanOrEqual(1);
    expect(notices.some((n) => n.text.includes("item-wake-2"))).toBe(true);
  });

  it("cancels an active mid-turn run cleanly when switching engineKind without emitting synthetic failure bubbles", async () => {
    const { fleet, backend, collector, adapters } = await createMultiEngineHarness();

    const created = await fleet.create({
      name: "MidTurnSwitchBot",
      engineKind: "claude",
    });
    expect(created.status).toBe("applied");
    const botId = created.snapshot.botId!;
    const botRt = botRuntimeId(botId);
    const claudeAdapter = adapters.find((a) => a.init.botId === botId && a.kind === "claude")!;
    expect(claudeAdapter).toBeDefined();

    await backend.ensureBotOnline(botId);

    let promptEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      promptEntered = resolve;
    });

    // Simulate an external adapter whose active turn rejects with adapter-closed error when aborted/closed.
    claudeAdapter.promptHandler = async () => {
      promptEntered();
      return await new Promise<string>((_resolve, reject) => {
        const fail = () => reject(new Error("Claude bot engine adapter closed"));
        claudeAdapter.onAbort = fail;
        claudeAdapter.onClose = fail;
      });
    };

    expect(
      backend.dispatchCommand(botRt, "cmd-mid-turn", {
        type: "user_message",
        text: "long running task",
        messageId: "msg-mid-turn-1",
      }),
    ).toBe("handled");

    await enteredPromise;
    expect(backend.runtimeStatus(botRt)).toBe("running");

    // Switch engineKind mid-turn while Claude is actively running.
    const beforeSwitch = await fleet.read(botId);
    const switched = await fleet.configure(
      { botId, expectedRevision: beforeSwitch.revision, engineKind: "codex" },
      { actor: "owner" },
    );
    expect(switched.status).toBe("applied");
    expect(switched.snapshot.engineKind).toBe("codex");
    expect(claudeAdapter.aborted).toBeGreaterThanOrEqual(1);
    expect(claudeAdapter.closed).toBe(true);
    expect(backend.runtimeStatus(botRt)).toBe("idle");

    // Let any microtasks from the aborted prompt settle.
    await new Promise((resolve) => setTimeout(resolve, 25));

    const turnFinishedEvents = collector.events
      .filter(({ runtimeId, event }) => runtimeId === botRt && event.type === "turn.finished")
      .map(({ event }) => event as Extract<RuntimeEvent, { type: "turn.finished" }>);
    expect(turnFinishedEvents.length).toBeGreaterThanOrEqual(1);
    expect(turnFinishedEvents.every((ev) => ev.outcome === "cancelled")).toBe(true);

    // Must never emit synthetic "模型调用未能完成" or "模型执行异常" error bubbles.
    const hasErrorBubble = collector.events.some(({ runtimeId, event }) => {
      if (runtimeId !== botRt) return false;
      if (event.type === "message.delta") {
        return event.delta.includes("模型调用未能完成") || event.delta.includes("模型执行异常");
      }
      if (event.type === "message.finished") {
        return event.message.content.some(
          (block) =>
            "text" in block &&
            typeof block.text === "string" &&
            (block.text.includes("模型调用未能完成") || block.text.includes("模型执行异常")),
        );
      }
      return false;
    });
    expect(hasErrorBubble).toBe(false);

    // The newly bound Codex adapter can cleanly execute a subsequent prompt.
    const codexAdapter = adapters.find((a) => a.init.botId === botId && a.kind === "codex")!;
    expect(codexAdapter).toBeDefined();
    codexAdapter.promptHandler = async (self) => {
      self.emit({ type: "text_delta", delta: "codex ready" });
      return "codex ready";
    };
    expect(
      backend.dispatchCommand(botRt, "cmd-after-switch", {
        type: "user_message",
        text: "hello codex",
        messageId: "msg-after-switch-1",
      }),
    ).toBe("handled");
    const completedEv = await collector.waitForEvent<Extract<RuntimeEvent, { type: "turn.finished" }>>(
      ({ runtimeId, event }) =>
        runtimeId === botRt && event.type === "turn.finished" && event.outcome === "completed",
    );
    expect(completedEv.outcome).toBe("completed");
  });

  it("emits both permissions and permissionManagement in BotForemanBackend metadata so AgentStateFacts commits ready permissions", async () => {
    const { stateDir, fleet, backend, collector, adapters } = await createMultiEngineHarness({
      adapterOverrides: (input) =>
        input.engineKind === "codex"
          ? {
              permissionModes: [
                { value: "workspace-write", label: "工作区写入", description: "允许修改工作目录内文件" },
                { value: "read-only", label: "只读", description: "仅读取" },
                { value: "full-access", label: "完全访问", description: "不受沙箱限制" },
              ],
              currentPermissionMode: input.initialPermissionMode ?? "workspace-write",
            }
          : undefined,
    });

    const claudeCreated = await fleet.create({ name: "PermClaudeBot", engineKind: "claude" });
    expect(claudeCreated.status).toBe("applied");
    const claudeBotId = claudeCreated.snapshot.botId!;
    const claudeRt = botRuntimeId(claudeBotId);
    const claudeAdapter = adapters.find((a) => a.init.botId === claudeBotId && a.kind === "claude")!;

    await backend.ensureBotOnline(claudeBotId);
    const initialClaudeMeta = collector.metadata.filter((m) => m.runtimeId === claudeRt).at(-1)!;
    expect(RuntimeMetadataSchema.parse(initialClaudeMeta)).toBeDefined();
    expect(initialClaudeMeta.permissions).toEqual({ sandbox: "unknown", approvalPolicy: "default" });
    expect(initialClaudeMeta.permissionManagement?.settings[0]?.id).toBe("mode");

    // Feed metadata into AgentStateFacts and confirm permissions domain commits as availability="ready".
    const registry = new AgentStateRegistry();
    const facts = new AgentStateFacts({
      registry,
      hostId: "host-multi-engine-test",
      kindOf: () => "pi",
    });
    facts.observe(claudeRt, { type: "runtime.metadata", metadata: initialClaudeMeta });
    const scope = facts.scopeOf(claudeRt);
    expect(scope).toBeDefined();
    const permState = registry.read<AgentPermissionsState>(scope!, "permissions");
    expect(permState?.availability).toBe("ready");
    expect(permState?.completeness).toBe("complete");
    expect(permState?.value?.sandbox).toBe("unknown");
    expect(permState?.value?.approvalPolicy).toBe("default");
    expect(permState?.value?.management?.summary).toBe("手动审批");

    // Unknown permissions.update settingId must be rejected cleanly.
    expect(
      backend.dispatchCommand(claudeRt, "cmd-bad-perm-setting", {
        type: "permissions.update",
        settingId: "sandbox",
        value: "full-access",
      }),
    ).toBe("handled");
    const badPermResult = await collector.waitForEvent<Extract<RuntimeEvent, { type: "command.result" }>>(
      ({ runtimeId, event }) =>
        runtimeId === claudeRt && event.type === "command.result" && event.commandId === "cmd-bad-perm-setting",
    );
    expect(badPermResult.status).toBe("failure");
    expect(badPermResult.error).toBe("unsupported_permission_setting");

    // External /model __auto__ normalizes to "auto" on adapter and persists null in ledger.
    expect(
      backend.dispatchCommand(claudeRt, "cmd-auto-model", {
        type: "slash.execute",
        name: "model",
        args: "__auto__",
      }),
    ).toBe("handled");
    await collector.waitForEvent(
      ({ runtimeId, event }) =>
        runtimeId === claudeRt &&
        event.type === "command.result" &&
        event.commandId === "cmd-auto-model" &&
        event.status === "success",
    );
    expect(claudeAdapter.setModelCalls).toEqual(["auto"]);
    const claudeLedger = JSON.parse(
      await readFile(join(stateDir, "bots", claudeBotId, "orbis-bot.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(claudeLedger.engineModel).toBeNull();

    // Codex bot maps sandbox/approvalPolicy presets into RuntimePermissions.
    const codexCreated = await fleet.create({ name: "PermCodexBot", engineKind: "codex" });
    expect(codexCreated.status).toBe("applied");
    const codexBotId = codexCreated.snapshot.botId!;
    const codexRt = botRuntimeId(codexBotId);
    await backend.ensureBotOnline(codexBotId);
    const codexMeta = collector.metadata.filter((m) => m.runtimeId === codexRt).at(-1)!;
    expect(codexMeta.permissions).toEqual({ sandbox: "workspaceWrite", approvalPolicy: "on-request" });
    expect(codexMeta.permissionManagement?.tone).toBe("restricted");

    expect(
      backend.dispatchCommand(codexRt, "cmd-codex-full", {
        type: "permissions.update",
        settingId: "mode",
        value: "full-access",
      }),
    ).toBe("handled");
    await collector.waitForEvent(
      ({ runtimeId, event }) =>
        runtimeId === codexRt &&
        event.type === "command.result" &&
        event.commandId === "cmd-codex-full" &&
        event.status === "success",
    );
    const codexFullMeta = collector.metadata.filter((m) => m.runtimeId === codexRt).at(-1)!;
    expect(codexFullMeta.permissions).toEqual({ sandbox: "dangerFullAccess", approvalPolicy: "never" });
    expect(codexFullMeta.permissionManagement?.tone).toBe("full");
  });

  it("serializes concurrent promptFromBackground (ask_bot) after promptFromOwner without clobbering conversation or leaking MCP owner privileges", async () => {
    const archiveCalls: Array<{ agentKind: string; sessionId: string; archived: boolean }> = [];
    const { stateDir, projectDir, fleet, adapters } = await createMultiEngineHarness({
      setSessionArchived: async (target, archived, inScope) => {
        if (!inScope(projectDir)) return { status: "skipped", reason: "out_of_scope" };
        archiveCalls.push({ agentKind: target.agentKind, sessionId: target.sessionId, archived });
        return { status: "changed", reason: "archived" };
      },
    });

    const loopback = new HostLoopbackServer({
      stateDir,
      hostId: "host-serial-mcp-test",
      onBotMcp: (input, signal) => fleet.handleMcpRequest(input, signal),
    });
    loopbacks.push(loopback);
    const descriptor = await loopback.start();
    const mcpUrl = `${descriptor.url.replace(/^ws:/, "http:")}/v1/bot/mcp`;

    const created = await fleet.create({
      name: "PeerTargetBot",
      engineKind: "claude",
      projectDirs: [projectDir],
    });
    expect(created.status).toBe("applied");
    const targetBotId = created.snapshot.botId!;
    const targetManager = await fleet.getManager(targetBotId);
    const targetAdapter = adapters.find((a) => a.init.botId === targetBotId && a.kind === "claude")!;
    expect(targetAdapter).toBeDefined();

    const callArchiveViaMcp = async (id: number, sessionId: string): Promise<string> => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${descriptor.token}`,
          "content-type": "application/json",
          "x-orbis-bot-id": targetBotId,
          "x-orbis-bot-mcp-token": targetAdapter.init.mcpToken,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "set_sessions_archived",
            arguments: {
              archived: true,
              sessions: [{ agentKind: "codex", sessionId }],
            },
          },
        }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { result: { content: Array<{ text: string }> } };
      const parsed = JSON.parse(json.result.content[0]?.text ?? "{}") as { results: Array<{ status: string }> };
      return parsed.results[0]?.status ?? "missing";
    };

    let ownerEntered!: () => void;
    const ownerEnteredPromise = new Promise<void>((resolve) => {
      ownerEntered = resolve;
    });
    let releaseOwner!: () => void;
    const ownerReleasePromise = new Promise<void>((resolve) => {
      releaseOwner = resolve;
    });

    const executionOrder: string[] = [];
    let ownerArchiveStatus = "";
    let bgArchiveStatus = "";

    targetAdapter.promptHandler = async (_self, _text, options) => {
      if (!options?.isBackground) {
        executionOrder.push("owner:start");
        ownerEntered();
        await ownerReleasePromise;
        // Called AFTER concurrent askPeerBot was already fired: #conversation must still match owner turn!
        ownerArchiveStatus = await callArchiveViaMcp(1, "sess-owner-concurrent");
        executionOrder.push("owner:end");
        return "owner-reply";
      }
      executionOrder.push("bg:start");
      // Background turn calling /v1/bot/mcp must NEVER inherit owner-turn privileges.
      bgArchiveStatus = await callArchiveViaMcp(2, "sess-bg-concurrent");
      executionOrder.push("bg:end");
      return "bg-reply";
    };

    const ownerPromise = targetManager.promptFromOwner("archive sess", "archive sess");
    await ownerEnteredPromise;

    // Fire askPeerBot concurrently while owner turn is active on targetManager.
    const peerPromise = fleet.askPeerBot("default", targetBotId, "status check from peer");
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Adapter must NOT have started the background prompt concurrently while owner turn is active.
    expect(targetAdapter.prompts).toHaveLength(1);
    expect(executionOrder).toEqual(["owner:start"]);

    // Release owner turn; queued background ask_bot now runs strictly after owner finishes.
    releaseOwner();
    const [ownerRes, peerRes] = await Promise.all([ownerPromise, peerPromise]);

    expect(ownerRes.ok).toBe(true);
    expect(ownerRes.text).toBe("owner-reply");
    expect(peerRes.ok).toBe(true);
    expect(peerRes.reply).toBe("bg-reply");
    expect(executionOrder).toEqual(["owner:start", "owner:end", "bg:start", "bg:end"]);
    expect(ownerArchiveStatus).toBe("changed");
    expect(bgArchiveStatus).toBe("skipped");
    expect(archiveCalls).toEqual([
      { agentKind: "codex", sessionId: "sess-owner-concurrent", archived: true },
    ]);
  });

  it("filters availableEngines in projectBotSnapshot by allowsAgent while always keeping orbis", async () => {
    const { fleet } = await createMultiEngineHarness({
      availableEngines: () => [
        { kind: "orbis", label: BOT_ENGINE_LABELS.orbis, ready: true },
        { kind: "claude", label: BOT_ENGINE_LABELS.claude, ready: true },
        { kind: "codex", label: BOT_ENGINE_LABELS.codex, ready: true },
        { kind: "agy", label: BOT_ENGINE_LABELS.agy, ready: true },
        { kind: "pi", label: BOT_ENGINE_LABELS.pi, ready: true },
      ],
    });

    const snapshot = await fleet.read("default");
    expect(snapshot.availableEngines?.map((e) => e.kind)).toEqual(["orbis", "claude", "codex", "agy", "pi"]);

    // 1. Device without DEVICE_FEATURE_AGY must not see "agy" in availableEngines, while keeping "orbis".
    const noAgyView = deviceAgentView(new Set());
    const projectedSnapRaw = projectAgentMessage(noAgyView, {
      type: "host.bot.snapshot",
      snapshot,
    });
    expect(projectedSnapRaw).toBeDefined();
    const projectedSnapMsg = projectedSnapRaw! as { snapshot: { availableEngines: BotEngineOption[] } };
    expect(projectedSnapMsg.snapshot.availableEngines.map((e) => e.kind)).toEqual([
      "orbis",
      "claude",
      "codex",
      "pi",
    ]);

    const projectedResultRaw = projectAgentMessage(noAgyView, {
      type: "host.bot.result",
      requestId: "req-bot-1",
      status: "applied",
      snapshot,
    });
    expect(projectedResultRaw).toBeDefined();
    const projectedResultMsg = projectedResultRaw! as { snapshot: { availableEngines: BotEngineOption[] } };
    expect(projectedResultMsg.snapshot.availableEngines.map((e) => e.kind)).toEqual([
      "orbis",
      "claude",
      "codex",
      "pi",
    ]);

    // 2. Host policy disabling claude & pi filters them out while still keeping "orbis" and allowed engines.
    const policyView = deviceAgentView(new Set([DEVICE_FEATURE_AGY]), new Set<AgentKind>(["claude", "pi"]));
    const policyProjectedRaw = projectAgentMessage(policyView, {
      type: "host.bot.snapshot",
      snapshot,
    });
    expect(policyProjectedRaw).toBeDefined();
    const policyProjected = policyProjectedRaw! as { snapshot: { availableEngines: BotEngineOption[] } };
    expect(policyProjected.snapshot.availableEngines.map((e) => e.kind)).toEqual([
      "orbis",
      "codex",
      "agy",
    ]);
  });

  it("emits rejected for pre-delivery queued failure while preserving delivered for post-delivery model failure", async () => {
    const { fleet, backend, collector, adapters } = await createMultiEngineHarness();

    const created = await fleet.create({ name: "QueuedFailBot", engineKind: "claude" });
    expect(created.status).toBe("applied");
    const botId = created.snapshot.botId!;
    const botRt = botRuntimeId(botId);
    const manager = await fleet.getManager(botId);
    const adapter = adapters.find((a) => a.init.botId === botId && a.kind === "claude")!;
    await backend.ensureBotOnline(botId);

    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let releaseFirst!: () => void;
    const releaseFirstPromise = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    let callIndex = 0;
    adapter.promptHandler = async (self) => {
      callIndex += 1;
      if (callIndex === 1) {
        firstEntered();
        await releaseFirstPromise;
        self.emit({ type: "text_delta", delta: "first done" });
        return "first done";
      }
      throw new Error("upstream 500 failure");
    };

    expect(
      backend.dispatchCommand(botRt, "cmd-q-1", {
        type: "user_message",
        text: "first prompt",
        messageId: "msg-q-1",
      }),
    ).toBe("handled");
    await firstEnteredPromise;

    // Queue msg-q-2 (fails pre-delivery via expandSkillPrompt error) and msg-q-3 (fails post-delivery in adapter).
    const origExpand = manager.expandSkillPrompt.bind(manager);
    vi.spyOn(manager, "expandSkillPrompt").mockImplementation(async (text) => {
      if (text === "queued pre-delivery fail") {
        throw new Error("skill expansion failed before delivery");
      }
      return origExpand(text);
    });

    expect(
      backend.dispatchCommand(botRt, "cmd-q-2", {
        type: "user_message",
        text: "queued pre-delivery fail",
        messageId: "msg-q-2",
        delivery: "followUp",
      }),
    ).toBe("handled");
    expect(
      backend.dispatchCommand(botRt, "cmd-q-3", {
        type: "user_message",
        text: "queued post-delivery fail",
        messageId: "msg-q-3",
        delivery: "followUp",
      }),
    ).toBe("handled");

    releaseFirst();

    await collector.waitForEvent<Extract<RuntimeEvent, { type: "message.queued" }>>(
      ({ runtimeId, event }) =>
        runtimeId === botRt &&
        event.type === "message.queued" &&
        event.queueId === "msg-q-2" &&
        event.state === "rejected",
    );
    await vi.waitFor(() => expect(backend.runtimeStatus(botRt)).toBe("idle"));

    const statesOf = (queueId: string) =>
      collector.events
        .filter(
          (entry): entry is { runtimeId: string; event: Extract<RuntimeEvent, { type: "message.queued" }> } =>
            entry.runtimeId === botRt &&
            entry.event.type === "message.queued" &&
            entry.event.queueId === queueId,
        )
        .map((entry) => entry.event.state);

    expect(statesOf("msg-q-2")).toEqual(["accepted", "rejected"]);
    expect(statesOf("msg-q-3")).toEqual(["accepted", "delivered"]);
  });

  // AGY/external Bot engines without turn_boundary must segment long turns live and restore oversized transcripts without wireTruncation.
  it("segments long AGY Bot turns live without truncation and restores oversized transcripts cleanly on restart", async () => {
    const { fleet, backend, collector, adapters } = await createMultiEngineHarness();

    const created = await fleet.create({ name: "LongAgyBot", engineKind: "agy" });
    expect(created.status).toBe("applied");
    const botId = created.snapshot.botId!;
    const botRt = botRuntimeId(botId);
    const agyAdapter = adapters.find((a) => a.init.botId === botId && a.kind === "agy")!;
    expect(agyAdapter).toBeDefined();

    await backend.ensureBotOnline(botId);

    let releaseTurn!: () => void;
    const waitRelease = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let streamedReached!: () => void;
    const waitStreamed = new Promise<void>((resolve) => {
      streamedReached = resolve;
    });

    const longThinking = "深度分析🧭".repeat(960); // ~15 KiB (> 8 KiB live limit)
    const longText = "分段输出🎉".repeat(960); // ~15 KiB (> 8 KiB live limit)

    agyAdapter.promptHandler = async (self) => {
      self.emit({ type: "thinking_delta", delta: longThinking });
      self.emit({ type: "thinking_delta", delta: "思考尾" });
      self.emit({ type: "tool_start", toolCallId: "agy-tc-1", toolName: "read", args: { path: "README.md" } });
      self.emit({ type: "tool_end", toolCallId: "agy-tc-1", toolName: "read", isError: false, resultText: "ok" });
      self.emit({ type: "text_delta", delta: longText });
      self.emit({ type: "text_delta", delta: "正文尾" });
      streamedReached();
      await waitRelease;
      return `${longText}正文尾`;
    };

    expect(
      backend.dispatchCommand(botRt, "cmd-agy-long", {
        type: "user_message",
        text: "run long agy turn",
        messageId: "msg-agy-long",
      }),
    ).toBe("handled");

    await waitStreamed;

    // Mid-turn preview must show the untruncated tail in live and already hold committed segments + finished tool in history.
    backend.dispatchCommand(botRt, "cmd-agy-mid-sync", {
      type: "session.sync",
      sessionId: botRt,
      syncId: "sync-agy-mid",
      range: "preview",
    });
    const midSnap = await collector.waitForEvent<Extract<RuntimeEvent, { type: "session.snapshot" }>>(
      ({ runtimeId, event }) =>
        runtimeId === botRt && event.type === "session.snapshot" && event.syncId === "sync-agy-mid",
    );
    expect(midSnap.live?.messages).toHaveLength(1);
    expect(midSnap.live?.messages[0]?.message.content[0]).toMatchObject({
      type: "text",
      text: expect.stringMatching(/正文尾$/u),
    });
    expect("truncated" in (midSnap.live?.messages[0]?.message.content[0] ?? {})).toBe(false);
    expect(midSnap.entries.every((e) => e.data.wireTruncation === undefined)).toBe(true);
    expect(
      collector.events.some(({ runtimeId, event }) => runtimeId === botRt && event.type === "turn.finished"),
    ).toBe(false);

    releaseTurn();
    const finished = await collector.waitForEvent<Extract<RuntimeEvent, { type: "turn.finished" }>>(
      ({ runtimeId, event }) => runtimeId === botRt && event.type === "turn.finished",
    );
    expect(finished.outcome).toBe("completed");
    const liveMessages = await Promise.all(
      (finished.persistedMessages ?? []).map(async ({ entryId }) =>
        ChatMessageSchema.parse((await backend.readSessionEntry(botRt, botRt, entryId))?.data.message) as ChatMessage,
      ),
    );
    expect(liveMessages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(liveMessages.filter((m) => m.role === "tool")).toHaveLength(0);
    expect(liveMessages.some(m => m.content.some(b => b.type === "thinking"))).toBe(false);
    expect(
      liveMessages.filter((m) => m.role === "assistant").flatMap((m) => m.content).filter((b) => b.type === "text").map((b) => b.text).join(""),
    ).toBe(`${longText}正文尾`);

    // Simulate Host restart with an oversized (> 24 KiB each) persisted transcript in the AGY adapter.
    const hugeThinking = "重启恢复思考🧠".repeat(1_800);
    const hugeText = "重启恢复正文🚀".repeat(1_800);
    agyAdapter.setPersistedTranscript([
      { role: "user", text: "after restart prompt", timestamp: 10_000 },
      { role: "assistant", thinking: hugeThinking, text: hugeText, timestamp: 11_000 },
    ]);

    await backend.takeBotOffline(botId, "restart_test");
    await backend.ensureBotOnline(botId);

    const restoredEntries: Extract<RuntimeEvent, { type: "session.snapshot" }>["entries"] = [];
    let beforeEntryId: string | undefined;
    for (let page = 0; page < 12; page++) {
      const syncId = `sync-agy-restore-${page}`;
      backend.dispatchCommand(botRt, `cmd-${syncId}`, {
        type: "session.sync",
        sessionId: botRt,
        syncId,
        range: beforeEntryId ? "history" : "preview",
        ...(beforeEntryId ? { beforeEntryId } : {}),
      });
      const snap = await collector.waitForEvent<Extract<RuntimeEvent, { type: "session.snapshot" }>>(
        ({ runtimeId, event }) => runtimeId === botRt && event.type === "session.snapshot" && event.syncId === syncId,
      );
      restoredEntries.unshift(...snap.entries);
      if (!snap.hasOlder || snap.entries.length === 0) break;
      beforeEntryId = snap.entries[0]!.entryId;
    }

    expect(restoredEntries.every((e) => e.data.wireTruncation === undefined)).toBe(true);
    const segmentLimit = WIRE_LIVE_LIMIT_BYTES / 2;
    const restoredMessages = restoredEntries.map((e) => ChatMessageSchema.parse(e.data.message) as ChatMessage);
    for (const msg of restoredMessages.filter((m) => m.role === "assistant")) {
      expect(msg.content).toHaveLength(1);
      const block = msg.content[0]!;
      if ("text" in block) {
        expect(Buffer.byteLength(block.text, "utf8")).toBeLessThanOrEqual(segmentLimit);
        expect(Buffer.from(block.text, "utf8").toString("utf8")).toBe(block.text);
      }
    }
    expect(
      restoredMessages.filter((m) => m.role === "assistant").flatMap((m) => m.content).filter((b) => b.type === "thinking").map((b) => b.text).join(""),
    ).toBe("");
    expect(
      restoredMessages.filter((m) => m.role === "assistant").flatMap((m) => m.content).filter((b) => b.type === "text").map((b) => b.text).join(""),
    ).toBe(hugeText);
  });

  // Worker session IDs must stay in sessionIds (for ordinary device filtering) without polluting engineSessionIds.
  it("separates foreman engineSessionIds from dispatched worker sessionIds in owned targets", async () => {
    const stateDir = await makeTempDir("orbis-bot-owned-sep-");
    const fleet = new BotFleetManager(stateDir, {
      modelResolver: makeEmptyModelResolver(),
    });
    fleets.push(fleet);
    const manager = fleet.defaultManager;
    await manager.recordExternalEngineSession("agy:foreman-old");
    await manager.recordExternalEngineSession("agy:foreman-current");
    const ledgerPath = join(stateDir, "orbis-bot.json");
    const ledger = JSON.parse(await readFile(ledgerPath, "utf8")) as { items: unknown[] };
    ledger.items.push({
      id: "item-agy-worker-1",
      title: "AGY worker",
      repoPath: stateDir,
      cwd: stateDir,
      branch: null,
      agentKind: "agy",
      sessionId: "agy:worker-sess-1",
      runtimeId: null,
      status: "completed",
      summary: "done",
      pendingPrompt: null,
      createdAt: 1,
      updatedAt: 2,
    });
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");

    const reloaded = new BotFleetManager(stateDir, {
      modelResolver: makeEmptyModelResolver(),
    });
    fleets.push(reloaded);
    const owned = await reloaded.defaultManager.ownedTargetSet();
    expect(owned.sessionIds).toEqual(
      expect.arrayContaining(["agy:foreman-old", "agy:foreman-current", "agy:worker-sess-1"]),
    );
    expect(owned.engineSessionIds).toEqual(expect.arrayContaining(["agy:foreman-old", "agy:foreman-current"]));
    expect(owned.engineSessionIds).not.toContain("agy:worker-sess-1");

    const fleetOwned = await reloaded.collectOwnedTargets();
    expect(fleetOwned.sessionIds).toContain("agy:worker-sess-1");
    expect(fleetOwned.engineSessionIds).toEqual(expect.arrayContaining(["agy:foreman-old", "agy:foreman-current"]));
    expect(fleetOwned.engineSessionIds).not.toContain("agy:worker-sess-1");
  });
});
