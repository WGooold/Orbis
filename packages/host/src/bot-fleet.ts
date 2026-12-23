import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  ORBIS_DEFAULT_BOT_ID,
  botRuntimeId,
  isBotRuntimeId,
  type BotConnectorAccessPolicy,
  type BotConnectorId,
  type BotConnectorPublicConfig,
  type BotConnectorSecretPatch,
  type BotConnectorTestResult,
  type BotEngineKind,
  type BotSummary,
  type BotTemplate,
  type BotThinkingLevel,
  type HostBotActivatedTarget,
  type HostBotControl,
  type HostBotDecisionRespondAction,
  type HostBotRespondDecision,
  type HostBotResultStatus,
  type HostBotSnapshot,
} from "@orbis/protocol";
import { BotError, BotManager, type BotHostCallbacks, type BotManagerOptions } from "./bot-manager.js";
import type { ExtensionManager } from "./extension-manager.js";
import {
  BUILTIN_BOT_TEMPLATES,
  buildProjectBotDefaultSoul,
  extractSoulSpecialty,
  findBotTemplate,
  normalizeProjectDirs,
  pathBasename,
  generateBotId,
  pickAvatarColor,
  pickAvatarId,
} from "./bot-templates.js";
import type { ProviderManager } from "./provider-manager.js";
import type { DesktopMcpController } from "./remote-desktop-manager.js";

const REGISTRY_FILE = "bots-registry.json";
const MAX_BOTS = 32;

type PersistedBotRegistryEntry = {
  id: string;
  createdAt: number;
  avatarColor?: string | null;
  avatarId?: string | null;
};

type PersistedBotRegistry = {
  version: 1;
  bots: PersistedBotRegistryEntry[];
};

async function writeAtomicJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (
        process.platform === "win32" &&
        (code === "EPERM" || code === "EBUSY" || code === "EACCES") &&
        attempt < 5
      ) {
        await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
        continue;
      }
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

export type BotFleetAskHandler = (params: {
  fromBotId: string;
  targetBotId: string;
  targetBotName: string;
  prompt: string;
  depth: number;
}) => Promise<{ ok: boolean; reply?: string; error?: string }>;

/**
 * Multi-Bot Fleet Manager (ADR-0107 Pure Pi Core):
 * - Default bot (`default`) lives in `~/.orbis/orbis-bot.json` + `~/.orbis/bot/` with runtimeId `orbis-bot`
 * - Secondary bots live in isolated `~/.orbis/bots/<botId>/` directories with runtimeId `orbis-bot:<botId>`
 * - Every bot runs in-process on Pi Core (`BotCoreEngine`) and delegates peer queries via `ask_bot`
 */
export class BotFleetManager {
  readonly #stateDir: string;
  readonly #registryPath: string;
  readonly #botsDir: string;
  readonly #options: Pick<BotManagerOptions, "autoReleaseMs" | "power" | "modelResolver">;
  readonly #managers = new Map<string, BotManager>();
  readonly #listeners = new Set<(snapshot: HostBotSnapshot) => void>();
  #callbacks: BotHostCallbacks | undefined;
  #providers: ProviderManager | undefined;
  #extensions: ExtensionManager | undefined;
  #desktopControl: DesktopMcpController | undefined;
  #externalOrchestrationEnabled = false;
  #loading: Promise<void> | undefined;
  #registry: PersistedBotRegistry = { version: 1, bots: [] };
  #askHandler: BotFleetAskHandler | undefined;
  readonly #askDepth = new AsyncLocalStorage<number>();
  readonly #activeAskEdges = new Map<string, Map<string, number>>();

  constructor(
    stateDir: string,
    options?: Pick<BotManagerOptions, "autoReleaseMs" | "power" | "providers" | "modelResolver" | "extensionManager" | "desktopControl">,
  ) {
    this.#stateDir = resolve(stateDir);
    this.#registryPath = join(this.#stateDir, REGISTRY_FILE);
    this.#botsDir = join(this.#stateDir, "bots");
    this.#providers = options?.providers;
    this.#extensions = options?.extensionManager;
    this.#desktopControl = options?.desktopControl;
    this.#options = {
      ...(options?.autoReleaseMs !== undefined ? { autoReleaseMs: options.autoReleaseMs } : {}),
      ...(options?.power !== undefined ? { power: options.power } : {}),
      ...(options?.modelResolver !== undefined ? { modelResolver: options.modelResolver } : {}),
    };
    const defaultBot = this.#createManagerInstance(ORBIS_DEFAULT_BOT_ID, {
      isDefault: true,
      avatarColor: pickAvatarColor(0),
      avatarId: pickAvatarId(0),
    });
    this.#managers.set(ORBIS_DEFAULT_BOT_ID, defaultBot);
  }

  get defaultManager(): BotManager {
    return this.#managers.get(ORBIS_DEFAULT_BOT_ID)!;
  }

  setAskHandler(handler: BotFleetAskHandler | undefined): void {
    this.#askHandler = handler;
  }

  attachProviders(providers: ProviderManager | undefined): void {
    this.#providers = providers;
    for (const manager of this.#managers.values()) {
      manager.attachProviders(providers);
    }
  }

  attachExtensions(extensions: ExtensionManager | undefined): void {
    this.#extensions = extensions;
    for (const manager of this.#managers.values()) {
      manager.attachExtensions(extensions);
    }
  }

  attachDesktopControl(desktopControl: DesktopMcpController | undefined): void {
    this.#desktopControl = desktopControl;
    for (const manager of this.#managers.values()) {
      manager.attachDesktopControl(desktopControl);
    }
  }

  get externalOrchestrationEnabled(): boolean {
    return this.#externalOrchestrationEnabled;
  }

  setExternalOrchestrationEnabled(enabled: boolean): void {
    this.#externalOrchestrationEnabled = enabled;
    for (const manager of this.#managers.values()) {
      manager.setExternalOrchestrationEnabled(enabled);
    }
  }

  invalidateModels(): void {
    for (const manager of this.#managers.values()) {
      manager.invalidateModels();
    }
  }

  subscribe(listener: (snapshot: HostBotSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  attachHost(callbacks: BotHostCallbacks | undefined): void {
    this.#callbacks = callbacks;
    for (const manager of this.#managers.values()) {
      manager.attachHost(this.#wrapCallbacks(manager.botId, callbacks));
    }
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.#managers.values()].map((manager) => manager.dispose()));
  }

  async warmup(): Promise<void> {
    await this.#ensureLoaded();
    await Promise.all([...this.#managers.values()].map((m) => m.warmup()));
  }

  async ensureLoaded(): Promise<void> {
    await this.#ensureLoaded();
  }

  listBotIds(): string[] {
    return [...this.#managers.keys()];
  }

  async listManagers(): Promise<readonly BotManager[]> {
    await this.#ensureLoaded();
    return [...this.#managers.values()];
  }

  async resolveManager(botId?: string | null): Promise<BotManager | null> {
    await this.#ensureLoaded();
    const id = this.#normalizeBotId(botId);
    return this.#managers.get(id) ?? null;
  }

  getManagerSync(botId?: string | null): BotManager {
    const id = this.#normalizeBotId(botId);
    return this.#managers.get(id) ?? this.defaultManager;
  }

  async getManager(botId?: string | null): Promise<BotManager> {
    await this.#ensureLoaded();
    const id = this.#normalizeBotId(botId);
    const manager = this.#managers.get(id);
    if (!manager) {
      throw new BotError(`未找到 Bot: ${id}`);
    }
    return manager;
  }

  botHistoryPath(botId?: string | null): string {
    const id = this.#normalizeBotId(botId);
    if (id === ORBIS_DEFAULT_BOT_ID) {
      return join(this.#stateDir, "bot", "history.jsonl");
    }
    return join(this.#botsDir, id, "history.jsonl");
  }

  async listSummaries(): Promise<BotSummary[]> {
    await this.#ensureLoaded();
    const entries = [...this.#managers.values()];
    const snapshots = await Promise.all(entries.map((m) => m.read()));
    return snapshots.map((snap) => ({
      id: snap.botId ?? ORBIS_DEFAULT_BOT_ID,
      name: snap.name,
      specialty: snap.specialty ?? extractSoulSpecialty(snap.soul),
      avatarColor: snap.avatarColor ?? null,
      avatarId: snap.avatarId ?? null,
      enabled: snap.enabled,
      status: snap.status,
      runtimeId: snap.runtimeId ?? botRuntimeId(snap.botId),
      sessionId: snap.sessionId ?? snap.runtimeId ?? botRuntimeId(snap.botId),
      homeDir: snap.homeDir,
      modelLabel: snap.modelLabel ?? null,
      modelReady: snap.modelReady,
      engineKind: snap.engineKind ?? "orbis",
      ...(snap.thinkingLevel !== undefined ? { thinkingLevel: snap.thinkingLevel } : {}),
      decisionMode: snap.decisionMode,
      allowApprovalDelegation: snap.allowApprovalDelegation,
      runningCount: snap.runningCount,
      needsYouCount: snap.needsYouCount,
      asyncDecisionCount: snap.asyncDecisions?.length ?? 0,
      connectorCount: snap.connectors?.filter((c) => c.enabled).length ?? 0,
      updatedAt: Date.now(),
      isDefault: snap.isDefault ?? (snap.botId === ORBIS_DEFAULT_BOT_ID),
      projectDirs: snap.projectDirs ?? [],
    }));
  }

  async #collectFleetTargets(excludeBotId?: string, includeWatches = false): Promise<{
    homeDirs: Set<string>;
    runtimeIds: Set<string>;
    sessionIds: Set<string>;
    readTargetKeys: Set<string>;
    engineSessionIds: Set<string>;
    engineRuntimeIds: Set<string>;
    foremanSessionIds: Set<string>;
    activeWorkerRuntimeIds: Set<string>;
    activeWorkerSessionIds: Set<string>;
  }> {
    await this.#ensureLoaded();
    const homeDirs = new Set<string>();
    const runtimeIds = new Set<string>();
    const sessionIds = new Set<string>();
    const readTargetKeys = new Set<string>();
    const engineSessionIds = new Set<string>();
    const engineRuntimeIds = new Set<string>();
    const foremanSessionIds = new Set<string>();
    const activeWorkerRuntimeIds = new Set<string>();
    const activeWorkerSessionIds = new Set<string>();
    const managers = [...this.#managers.values()].filter((m) => m.botId !== excludeBotId);
    const sets = await Promise.all(managers.map((m) => m.ownedTargetSet(includeWatches)));
    for (const s of sets) {
      homeDirs.add(s.homeDir);
      for (const rid of s.runtimeIds) runtimeIds.add(rid);
      for (const sid of s.sessionIds) sessionIds.add(sid);
      for (const key of s.readTargetKeys) readTargetKeys.add(key);
      for (const sid of s.engineSessionIds) {
        engineSessionIds.add(sid);
        foremanSessionIds.add(sid);
      }
      for (const rid of s.engineRuntimeIds) {
        engineRuntimeIds.add(rid);
        if (isBotRuntimeId(rid)) foremanSessionIds.add(rid);
      }
      for (const rid of s.activeWorkerRuntimeIds) activeWorkerRuntimeIds.add(rid);
      for (const sid of s.activeWorkerSessionIds) activeWorkerSessionIds.add(sid);
    }
    return {
      homeDirs,
      runtimeIds,
      sessionIds,
      readTargetKeys,
      engineSessionIds,
      engineRuntimeIds,
      foremanSessionIds,
      activeWorkerRuntimeIds,
      activeWorkerSessionIds,
    };
  }

  async collectOwnedTargets(includeWatches = false): Promise<{
    homeDirs: string[];
    runtimeIds: string[];
    sessionIds: string[];
    engineSessionIds: string[];
    engineRuntimeIds: string[];
    activeWorkerRuntimeIds: string[];
    activeWorkerSessionIds: string[];
  }> {
    const all = await this.#collectFleetTargets(undefined, includeWatches);
    return {
      homeDirs: [...all.homeDirs],
      runtimeIds: [...all.runtimeIds],
      sessionIds: [...all.sessionIds],
      engineSessionIds: [...all.engineSessionIds],
      engineRuntimeIds: [...all.engineRuntimeIds],
      activeWorkerRuntimeIds: [...all.activeWorkerRuntimeIds],
      activeWorkerSessionIds: [...all.activeWorkerSessionIds],
    };
  }

  static #isInternalBotStatePath(candidate: string | null | undefined): boolean {
    const norm = (candidate ?? "").trim().replace(/[\\/]+$/, "");
    if (!norm) return false;
    return /[\\/]\.orbis(?:-[^\\/]+)?[\\/]bots?(?:[\\/]|$)/i.test(norm);
  }

  static #isUnderAnyDir(candidate: string | null | undefined, dirs: ReadonlySet<string>): boolean {
    const norm = (candidate ?? "").trim().replace(/[\\/]+$/, "");
    if (!norm) return false;
    for (const dir of dirs) {
      const d = dir.trim().replace(/[\\/]+$/, "");
      if (!d) continue;
      if (norm === d || norm.startsWith(`${d}/`) || norm.startsWith(`${d}\\`)) return true;
    }
    return false;
  }

  async enrichSnapshot(snapshot: HostBotSnapshot): Promise<HostBotSnapshot> {
    const [bots, allTargets] = await Promise.all([this.listSummaries(), this.#collectFleetTargets()]);
    const templates: BotTemplate[] = [...BUILTIN_BOT_TEMPLATES];
    const mergedRuntimeIds = [
      ...new Set([
        ...(snapshot.managedRuntimeIds ?? []),
        ...allTargets.engineRuntimeIds,
        ...allTargets.activeWorkerRuntimeIds,
      ]),
    ].slice(0, 256);
    const mergedSessionIds = [
      ...new Set([
        ...(snapshot.managedSessionIds ?? []),
        ...allTargets.foremanSessionIds,
        ...allTargets.activeWorkerSessionIds,
      ]),
    ].slice(0, 256);
    const peerTargets = await this.#collectFleetTargets(snapshot.botId ?? ORBIS_DEFAULT_BOT_ID);
    const filteredExternal = snapshot.deskDigest?.externalSessions
      ? snapshot.deskDigest.externalSessions.filter((s) => {
          if (isBotRuntimeId(s.runtimeId) || (s.sessionId && isBotRuntimeId(s.sessionId))) return false;
          if (BotFleetManager.#isUnderAnyDir(s.cwd, allTargets.homeDirs) || BotFleetManager.#isInternalBotStatePath(s.cwd)) return false;
          if (peerTargets.engineRuntimeIds.has(s.runtimeId) || peerTargets.activeWorkerRuntimeIds.has(s.runtimeId)) return false;
          if (s.sessionId && (peerTargets.foremanSessionIds.has(s.sessionId) || peerTargets.activeWorkerSessionIds.has(s.sessionId))) return false;
          return true;
        })
      : undefined;
    return {
      ...snapshot,
      botId: snapshot.botId ?? ORBIS_DEFAULT_BOT_ID,
      isDefault: snapshot.isDefault ?? (snapshot.botId === undefined || snapshot.botId === ORBIS_DEFAULT_BOT_ID),
      managedRuntimeIds: mergedRuntimeIds,
      managedSessionIds: mergedSessionIds,
      ...(snapshot.deskDigest && filteredExternal
        ? { deskDigest: { ...snapshot.deskDigest, externalSessions: filteredExternal } }
        : {}),
      knownDirectories: (snapshot.knownDirectories ?? []).filter(
        (d) => !BotFleetManager.#isUnderAnyDir(d, allTargets.homeDirs) && !BotFleetManager.#isInternalBotStatePath(d),
      ),
      bots,
      templates,
    };
  }

  async read(botId?: string | null): Promise<HostBotSnapshot> {
    const manager = await this.getManager(botId);
    let snap = await manager.read();
    if (
      snap.enabled &&
      snap.runtimeId &&
      this.#callbacks?.ensureForemanOnline &&
      this.#callbacks.foremanRuntimeStatus?.(snap.runtimeId) === "offline"
    ) {
      await this.#callbacks.ensureForemanOnline(manager.botId).catch(() => null);
      snap = await manager.read();
    }
    return this.enrichSnapshot(snap);
  }

  async create(input: {
    name?: string;
    templateId?: string;
    soul?: string;
    avatarColor?: string | null;
    avatarId?: string | null;
    modelId?: string | null;
    engineKind?: BotEngineKind;
    thinkingLevel?: BotThinkingLevel;
    allowApprovalDelegation?: boolean;
    projectDirs?: readonly string[];
  }): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    await this.#ensureLoaded();
    if (this.#managers.size >= MAX_BOTS) {
      return {
        status: "error",
        message: `最多支持创建 ${MAX_BOTS} 个 Bot`,
        snapshot: await this.read(ORBIS_DEFAULT_BOT_ID),
      };
    }
    const projectDirs = normalizeProjectDirs(input.projectDirs);
    const tpl = findBotTemplate(input.templateId);
    const defaultProjectName = projectDirs.length > 0 ? pathBasename(projectDirs[0]!) : undefined;
    const requestedName =
      input.name?.trim() || defaultProjectName || tpl?.name || `项目 Bot ${this.#managers.size + 1}`;
    const existingIds = new Set(this.#managers.keys());
    const botId = generateBotId(requestedName, existingIds);
    const avatarColor =
      input.avatarColor?.trim() || tpl?.avatarColor || pickAvatarColor(this.#managers.size);
    const avatarId =
      input.avatarId?.trim() || tpl?.avatarId || pickAvatarId(this.#managers.size);
    const initialSoul = input.soul?.trim()
      ? input.soul
      : tpl?.defaultSoul ?? buildProjectBotDefaultSoul(requestedName);

    const manager = this.#createManagerInstance(botId, {
      isDefault: false,
      defaultName: requestedName,
      avatarColor,
      avatarId,
      ...(initialSoul ? { initialSoul } : {}),
    });
    // Do not register a partially configured bot when the requested model rejects a level.
    const configured = await manager.configure({
      name: requestedName,
      avatarColor,
      avatarId,
      ...(initialSoul ? { soul: initialSoul } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.engineKind !== undefined ? { engineKind: input.engineKind } : {}),
      ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
      allowApprovalDelegation:
        input.allowApprovalDelegation ?? tpl?.defaultAllowApprovalDelegation ?? false,
      ...(projectDirs.length > 0 ? { projectDirs } : {}),
    }, { defaultThinkingLevel: tpl?.defaultThinkingLevel ?? "medium" });
    if (configured.status === "error") {
      manager.dispose();
      return { ...configured, snapshot: await this.read(ORBIS_DEFAULT_BOT_ID) };
    }
    if (this.#callbacks) {
      manager.attachHost(this.#wrapCallbacks(botId, this.#callbacks));
    }
    this.#managers.set(botId, manager);
    this.#registry.bots.push({ id: botId, createdAt: Date.now(), avatarColor, avatarId });
    await writeAtomicJson(this.#registryPath, this.#registry);
    await this.#callbacks?.ensureForemanOnline?.(botId).catch(() => null);
    const snapshot = await this.read(botId);
    this.#emit(snapshot);
    return { status: "applied", message: `已创建 ${snapshot.name}`, snapshot };
  }

  async delete(botId: string): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    await this.#ensureLoaded();
    const id = this.#normalizeBotId(botId);
    if (id === ORBIS_DEFAULT_BOT_ID) {
      return {
        status: "error",
        message: "默认 Bot 不可删除",
        snapshot: await this.read(ORBIS_DEFAULT_BOT_ID),
      };
    }
    const manager = this.#managers.get(id);
    if (!manager) {
      return {
        status: "error",
        message: `未找到 Bot: ${id}`,
        snapshot: await this.read(ORBIS_DEFAULT_BOT_ID),
      };
    }
    await this.#callbacks?.takeForemanOffline?.(id, "bot_deleted").catch(() => undefined);
    await manager.dispose();
    this.#managers.delete(id);
    this.#registry.bots = this.#registry.bots.filter((entry) => entry.id !== id);
    await writeAtomicJson(this.#registryPath, this.#registry);
    await rm(join(this.#botsDir, id), { recursive: true, force: true }).catch(() => {});
    await rm(join(this.#stateDir, "connector-vault", id), { recursive: true, force: true }).catch(() => {});

    const fallback = await this.read(ORBIS_DEFAULT_BOT_ID);
    this.#callbacks?.onChanged?.(fallback);
    this.#emit(fallback);
    return { status: "applied", message: "已删除 Bot", snapshot: fallback };
  }

  async open(input: { botId?: string; prompt?: string } = {}): Promise<{
    status: HostBotResultStatus;
    message?: string;
    activated?: HostBotActivatedTarget;
    snapshot: HostBotSnapshot;
  }> {
    const manager = await this.getManager(input.botId);
    const res = await manager.open({
      ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    });
    const enriched = await this.enrichSnapshot(res.snapshot);
    return { ...res, snapshot: enriched };
  }

  async configure(
    patch: Parameters<BotManager["configure"]>[0] & { botId?: string },
    options?: Parameters<BotManager["configure"]>[1],
  ): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const { botId, ...rest } = patch;
    const manager = await this.getManager(botId);
    const res = await manager.configure(rest, options);
    const enriched = await this.enrichSnapshot(res.snapshot);
    if (res.status === "applied") this.#emit(enriched);
    return { ...res, snapshot: enriched };
  }

  async resetSession(
    botId?: string,
  ): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const manager = await this.getManager(botId);
    const res = await manager.resetSession();
    const enriched = await this.enrichSnapshot(res.snapshot);
    this.#emit(enriched);
    return { ...res, snapshot: enriched };
  }

  async dismissItem(
    input: { botId?: string; itemId?: string; clearCompleted?: boolean },
  ): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const manager = await this.getManager(input.botId);
    const res = await manager.dismissItem({
      ...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
      ...(input.clearCompleted !== undefined ? { clearCompleted: input.clearCompleted } : {}),
    });
    const enriched = await this.enrichSnapshot(res.snapshot);
    return { ...res, snapshot: enriched };
  }

  async watchExternalSession(
    input: { botId?: string; runtimeId: string; watch: boolean },
  ): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const manager = await this.getManager(input.botId);
    const res = await manager.watchExternalSession({ runtimeId: input.runtimeId, watch: input.watch });
    const enriched = await this.enrichSnapshot(res.snapshot);
    return { ...res, snapshot: enriched };
  }

  async respondPendingAction(input: {
    botId?: string;
    itemId: string;
    actionRequestId: string;
    decision: HostBotRespondDecision;
    optionId?: string;
    note?: string;
  }): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const manager = await this.getManager(input.botId);
    const res = await manager.respondPendingAction({
      itemId: input.itemId,
      actionRequestId: input.actionRequestId,
      decision: input.decision,
      ...(input.optionId !== undefined ? { optionId: input.optionId } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
    });
    const enriched = await this.enrichSnapshot(res.snapshot);
    return { ...res, snapshot: enriched };
  }

  async respondAsyncDecision(input: {
    botId?: string;
    decisionId: string;
    action: HostBotDecisionRespondAction;
    optionIds?: string[];
    note?: string;
  }): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const manager = await this.getManager(input.botId);
    const res = await manager.respondAsyncDecision({
      decisionId: input.decisionId,
      action: input.action,
      ...(input.optionIds !== undefined ? { optionIds: input.optionIds } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
    });
    const enriched = await this.enrichSnapshot(res.snapshot);
    return { ...res, snapshot: enriched };
  }

  async handleControl(input: Omit<HostBotControl, "type" | "requestId">): Promise<{
    status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot;
  }> {
    const manager = await this.getManager(input.botId);
    const res = await manager.handleControl(input);
    const enriched = await this.enrichSnapshot(res.snapshot);
    if (res.status === "applied" && !this.#callbacks) this.#emit(enriched);
    return { ...res, snapshot: enriched };
  }

  async upsertConnector(input: {
    botId?: string;
    expectedRevision?: number;
    connectorId?: BotConnectorId;
    label?: string;
    enabled?: boolean;
    config: BotConnectorPublicConfig;
    access?: BotConnectorAccessPolicy;
    secrets?: BotConnectorSecretPatch;
    rotateSigningSecret?: boolean;
  }): Promise<{
    status: HostBotResultStatus;
    message?: string;
    generatedSigningSecret?: string;
    snapshot: HostBotSnapshot;
  }> {
    const { botId, ...rest } = input;
    const manager = await this.getManager(botId);
    const res = await manager.upsertConnector(rest);
    const enriched = await this.enrichSnapshot(res.snapshot);
    if (res.status === "applied") this.#emit(enriched);
    return { ...res, snapshot: enriched };
  }

  async removeConnector(input: {
    botId?: string;
    expectedRevision?: number;
    connectorId: BotConnectorId;
  }): Promise<{ status: HostBotResultStatus; message?: string; snapshot: HostBotSnapshot }> {
    const { botId, ...rest } = input;
    const manager = await this.getManager(botId);
    const res = await manager.removeConnector(rest);
    const enriched = await this.enrichSnapshot(res.snapshot);
    if (res.status === "applied") this.#emit(enriched);
    return { ...res, snapshot: enriched };
  }

  async testConnector(input: {
    botId?: string;
    connectorId?: BotConnectorId;
    config?: BotConnectorPublicConfig;
    secrets?: BotConnectorSecretPatch;
  }): Promise<{
    status: HostBotResultStatus;
    message: string;
    connectorTest: BotConnectorTestResult;
    snapshot: HostBotSnapshot;
  }> {
    const { botId, ...rest } = input;
    const manager = await this.getManager(botId);
    const res = await manager.testConnector(rest);
    const enriched = await this.enrichSnapshot(res.snapshot);
    return { ...res, snapshot: enriched };
  }

  async dispatchWebhook(input: {
    botId: string;
    connectorId: BotConnectorId;
    headers: Record<string, string | string[] | undefined>;
    rawBody: Buffer;
    receivedAt?: number;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const manager = await this.resolveManager(input.botId);
    if (!manager) {
      return { status: 404, body: { ok: false, error: "unknown_bot" } };
    }
    return manager.dispatchWebhook({
      connectorId: input.connectorId,
      headers: input.headers,
      rawBody: input.rawBody,
      ...(input.receivedAt !== undefined ? { receivedAt: input.receivedAt } : {}),
    });
  }

  ownsBotRuntime(runtimeId: string): boolean {
    if (!isBotRuntimeId(runtimeId)) return false;
    for (const manager of this.#managers.values()) {
      if (manager.ownsBotRuntime(runtimeId)) return true;
    }
    return false;
  }

  observeWorkerActivity(...args: Parameters<BotManager["observeWorkerActivity"]>) {
    for (const manager of this.#managers.values()) manager.observeWorkerActivity(...args);
  }

  async observeRuntimeUpdate(
    update: Parameters<BotManager["observeRuntimeUpdate"]>[0],
  ): Promise<void> {
    await this.#ensureLoaded();
    await Promise.all([...this.#managers.values()].map((m) => m.observeRuntimeUpdate(update)));
  }

  async handleLoopbackRpc(body: unknown): Promise<{ ok: boolean; text?: string; error?: string; data?: unknown }> {
    await this.#ensureLoaded();
    const raw = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const botId = typeof raw.botId === "string" ? raw.botId : undefined;
    const manager = await this.getManager(botId);
    return manager.handleLoopbackRpc(body);
  }

  async handleMcpRequest(
    input: { botId: string; mcpToken: string; body: unknown },
    signal?: AbortSignal,
  ): Promise<{ status: number; body?: unknown }> {
    await this.#ensureLoaded();
    const manager = await this.resolveManager(input.botId);
    if (!manager) {
      return { status: 404, body: { error: "unknown_bot" } };
    }
    return manager.handleMcpRequest({ mcpToken: input.mcpToken, body: input.body }, signal);
  }

  /**
   * Peer Bot delegation invoked by `ask_bot` tool.
   * Enforces max recursion depth (2) and blocks self-calls or disabled targets.
   */
  async askPeerBot(
    fromBotId: string,
    targetRef: string,
    prompt: string,
  ): Promise<{ ok: boolean; botId?: string; botName?: string; reply?: string; error?: string }> {
    await this.#ensureLoaded();
    const trimmedRef = targetRef.trim();
    if (!trimmedRef) return { ok: false, error: "缺少目标 Bot 名称或标识" };
    const summaries = await this.listSummaries();
    const target =
      summaries.find((b) => b.id === trimmedRef) ??
      summaries.find((b) => b.name.toLowerCase() === trimmedRef.toLowerCase());
    if (!target) {
      return {
        ok: false,
        error: `未找到目标 Bot「${trimmedRef}」。可用 Bot：${summaries.map((b) => `${b.name}(${b.id})`).join("、")}`,
      };
    }
    if (target.id === fromBotId) {
      return { ok: false, error: "不能向当前 Bot 自身发起 ask_bot 调用" };
    }
    if (!target.enabled) {
      return { ok: false, botId: target.id, botName: target.name, error: `目标 Bot「${target.name}」当前已停用` };
    }
    const currentDepth = this.#askDepth.getStore() ?? 0;
    if (currentDepth >= 2) {
      return { ok: false, botId: target.id, botName: target.name, error: "已达到多 Bot 协作调用深度上限" };
    }
    if (this.#hasAskPath(target.id, fromBotId)) {
      return { ok: false, botId: target.id, botName: target.name, error: "检测到循环委派调用，已阻止回环" };
    }
    const handler: BotFleetAskHandler =
      this.#askHandler ??
      (async ({ fromBotId: senderId, targetBotId, prompt: delegatedPrompt }) => {
        const targetManager = await this.getManager(targetBotId);
        await targetManager.ensureHome();
        const cfg = await targetManager.readIdentityConfig();
        if (cfg.engineKind === "orbis") {
          await targetManager.coreEngine.setThinkingLevel(cfg.thinkingLevel);
        }
        const res = await targetManager.promptFromBackground(
          `[来自协作 Bot「${senderId}」的委派请求]\n${delegatedPrompt}`,
        );
        if (!res.ok) {
          return { ok: false, error: res.errorMessage ?? "目标 Bot 未能完成回复" };
        }
        return { ok: true, reply: res.text };
      });
    const nextDepth = currentDepth + 1;
    this.#pushAskEdge(fromBotId, target.id);
    try {
      const res = await this.#askDepth.run(nextDepth, () =>
        handler({
          fromBotId,
          targetBotId: target.id,
          targetBotName: target.name,
          prompt,
          depth: nextDepth,
        }),
      );
      return { ...res, botId: target.id, botName: target.name };
    } finally {
      this.#popAskEdge(fromBotId, target.id);
    }
  }

  #hasAskPath(start: string, goal: string): boolean {
    if (start === goal) return true;
    const visited = new Set<string>([start]);
    const queue: string[] = [start];
    while (queue.length > 0) {
      const node = queue.shift()!;
      const neighbors = this.#activeAskEdges.get(node);
      if (!neighbors) continue;
      for (const next of neighbors.keys()) {
        if (next === goal) return true;
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  }

  #pushAskEdge(from: string, to: string): void {
    let edges = this.#activeAskEdges.get(from);
    if (!edges) {
      edges = new Map();
      this.#activeAskEdges.set(from, edges);
    }
    edges.set(to, (edges.get(to) ?? 0) + 1);
  }

  #popAskEdge(from: string, to: string): void {
    const edges = this.#activeAskEdges.get(from);
    if (!edges) return;
    const count = (edges.get(to) ?? 1) - 1;
    if (count <= 0) edges.delete(to);
    else edges.set(to, count);
    if (edges.size === 0) this.#activeAskEdges.delete(from);
  }

  #normalizeBotId(botId?: string | null): string {
    const trimmed = typeof botId === "string" ? botId.trim() : "";
    return trimmed || ORBIS_DEFAULT_BOT_ID;
  }

  #createManagerInstance(
    botId: string,
    opts: {
      isDefault: boolean;
      defaultName?: string;
      avatarColor?: string | null;
      avatarId?: string | null;
      initialSoul?: string;
    },
  ): BotManager {
    const manager = opts.isDefault
      ? new BotManager(this.#stateDir, {
          ...this.#options,
          ...(this.#providers ? { providers: this.#providers } : {}),
          ...(this.#extensions ? { extensionManager: this.#extensions } : {}),
          ...(this.#desktopControl ? { desktopControl: this.#desktopControl } : {}),
          botId: ORBIS_DEFAULT_BOT_ID,
          isDefault: true,
          defaultName: opts.defaultName ?? "Orbis Bot",
          avatarColor: opts.avatarColor ?? pickAvatarColor(0),
          avatarId: opts.avatarId ?? pickAvatarId(0),
        })
      : (() => {
          const rootDir = join(this.#botsDir, botId);
          return new BotManager(this.#stateDir, {
            ...this.#options,
            ...(this.#providers ? { providers: this.#providers } : {}),
            ...(this.#extensions ? { extensionManager: this.#extensions } : {}),
            ...(this.#desktopControl ? { desktopControl: this.#desktopControl } : {}),
            botId,
            isDefault: false,
            ledgerPath: join(rootDir, "orbis-bot.json"),
            internalStatePath: join(rootDir, "internal-state.json"),
            homeDir: join(rootDir, "home"),
            defaultName: opts.defaultName ?? botId,
            avatarColor: opts.avatarColor ?? null,
            avatarId: opts.avatarId ?? null,
            ...(opts.initialSoul ? { initialSoul: opts.initialSoul } : {}),
          });
        })();

    manager.setPeerCallbacks({
      listBots: async () => {
        const summaries = await this.listSummaries();
        return summaries
          .filter((b) => b.id !== botId)
          .map((b) => ({
            id: b.id,
            name: b.name,
            specialty: b.specialty ?? null,
            enabled: b.enabled,
          }));
      },
      askBot: (targetBot, prompt) => this.askPeerBot(botId, targetBot, prompt),
    });
    if (this.#externalOrchestrationEnabled) {
      manager.setExternalOrchestrationEnabled(true);
    }

    return manager;
  }

  #wrapCallbacks(botId: string, callbacks: BotHostCallbacks | undefined): BotHostCallbacks | undefined {
    if (!callbacks) return undefined;
    const botRootDirs = new Set<string>([join(this.#stateDir, "bot"), this.#botsDir]);
    return {
      ...callbacks,
      deliverySessions: callbacks.listSessions,
      canReadSession: async target => {
        if (callbacks.canReadSession && !await callbacks.canReadSession(target)) return false;
        const peer = await this.#collectFleetTargets(botId);
        const protectedId = (type: "session" | "runtime", id: string | null) => id && (
          peer.readTargetKeys.has(JSON.stringify([type, target.agentKind, id])) || peer.readTargetKeys.has(JSON.stringify([type, null, id])));
        if (protectedId("runtime", target.runtimeId) || protectedId("session", target.sessionId)) return false;
        const dirs = new Set([...peer.homeDirs, ...botRootDirs]);
        if (BotFleetManager.#isUnderAnyDir(target.cwd, dirs) || BotFleetManager.#isInternalBotStatePath(target.cwd)) return false;
        const cwd = await realpath(target.cwd).catch(() => target.cwd);
        const roots = new Set(await Promise.all([...dirs].map(dir => realpath(dir).catch(() => dir))));
        return !BotFleetManager.#isUnderAnyDir(cwd, roots) && !BotFleetManager.#isInternalBotStatePath(cwd);
      },
      listSessions: async () => {
        const [sessions, peerTargets, allTargets] = await Promise.all([
          callbacks.listSessions(),
          this.#collectFleetTargets(botId),
          this.#collectFleetTargets(),
        ]);
        return sessions.filter((s) => {
          if (s.runtimeId && isBotRuntimeId(s.runtimeId)) return false;
          if (isBotRuntimeId(s.sessionId)) return false;
          if (
            BotFleetManager.#isUnderAnyDir(s.cwd, allTargets.homeDirs) ||
            BotFleetManager.#isUnderAnyDir(s.cwd, botRootDirs) ||
            BotFleetManager.#isInternalBotStatePath(s.cwd)
          ) {
            return false;
          }
          if (s.runtimeId && (peerTargets.engineRuntimeIds.has(s.runtimeId) || peerTargets.activeWorkerRuntimeIds.has(s.runtimeId))) return false;
          if (s.sessionId && (peerTargets.foremanSessionIds.has(s.sessionId) || peerTargets.activeWorkerSessionIds.has(s.sessionId))) return false;
          return true;
        });
      },
      ...(callbacks.listKnownDirectories
        ? {
            listKnownDirectories: async () => {
              const [dirs, allTargets] = await Promise.all([
                callbacks.listKnownDirectories!(),
                this.#collectFleetTargets(),
              ]);
              return dirs.filter(
                (d) =>
                  !BotFleetManager.#isUnderAnyDir(d, allTargets.homeDirs) &&
                  !BotFleetManager.#isUnderAnyDir(d, botRootDirs) &&
                  !BotFleetManager.#isInternalBotStatePath(d),
              );
            },
          }
        : {}),
      onChanged: (snapshot) => {
        void this.enrichSnapshot({ ...snapshot, botId })
          .then((enriched) => {
            callbacks.onChanged?.(enriched);
            this.#emit(enriched);
          })
          .catch(() => {
            callbacks.onChanged?.(snapshot);
            this.#emit(snapshot);
          });
      },
    };
  }

  #emit(snapshot: HostBotSnapshot): void {
    for (const listener of this.#listeners) {
      try {
        listener(snapshot);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  #ensureLoaded(): Promise<void> {
    // Warmup, foreground reads and runtime activation may race at startup.
    // None may observe the constructor's default-only directory mid-read.
    return this.#loading ??= this.#loadRegistry();
  }

  async #loadRegistry(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.#registryPath, "utf8")) as Partial<PersistedBotRegistry>;
      const entries = Array.isArray(raw.bots) ? raw.bots : [];
      this.#registry = {
        version: 1,
        bots: entries.filter(
          (e): e is PersistedBotRegistryEntry =>
            Boolean(e && typeof e.id === "string" && e.id.trim() && e.id !== ORBIS_DEFAULT_BOT_ID),
        ),
      };
      for (const entry of this.#registry.bots) {
        if (this.#managers.has(entry.id)) continue;
        const manager = this.#createManagerInstance(entry.id, {
          isDefault: false,
          avatarColor: entry.avatarColor ?? null,
          avatarId: entry.avatarId ?? null,
        });
        if (this.#callbacks) {
          manager.attachHost(this.#wrapCallbacks(entry.id, this.#callbacks));
        }
        this.#managers.set(entry.id, manager);
      }
    } catch {
      this.#registry = { version: 1, bots: [] };
    }
  }
}
