import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  StagePluginSurfaceSchema,
  StagePluginValueSchema,
  type HostDesktopStagePluginActionRequest,
  type HostDesktopStagePluginStateMessage,
  type HostDesktopStagePluginSurfaceMessage,
  type StagePluginImuSample,
  type StagePluginScalarValue,
  type StagePluginSurface,
  type StagePluginValue,
} from "@orbis/protocol";
import { z } from "zod";
import { DeclarativeStagePluginInstance } from "./declarative-plugin-runner.js";
import type {
  DeclarativePluginBinding,
  StagePluginDeactivateReason,
  StagePluginDescriptor,
  StagePluginEnvironment,
  StagePluginFocusTarget,
  StagePluginInstance,
  StagePluginInvokeInput,
  StagePluginMatchRule,
} from "./stage-plugin-types.js";
import { seedStarterStagePluginPacks } from "./starter-packs/seed-starter-packs.js";
import { StdioStagePluginInstance } from "./stdio-plugin-runner.js";

const CONTINUOUS_COALESCE_INTERVAL_MS = 33;
const LIVE_HOT_RELOAD_DEBOUNCE_MS = 80;

const DeclarativeModifierSchema = z.enum(["shift", "ctrl", "alt", "meta", "primary"]);

const DeclarativeKeyComboSchema = z.strictObject({
  key: z.string().min(1).max(64),
  modifiers: z.array(DeclarativeModifierSchema).max(4).optional(),
});

const DeclarativeBindingSchema: z.ZodType<DeclarativePluginBinding> = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("hotkey"),
    key: z.string().min(1).max(64),
    modifiers: z.array(DeclarativeModifierSchema).max(4).optional(),
    toggleState: z.boolean().optional(),
    restoreOnExit: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("key_hold"),
    key: z.string().min(1).max(64),
    modifiers: z.array(DeclarativeModifierSchema).max(4).optional(),
  }),
  z.strictObject({
    kind: z.literal("segmented_hotkeys"),
    options: z.record(z.string().min(1).max(128), DeclarativeKeyComboSchema),
  }),
  z.strictObject({
    kind: z.literal("text_commit"),
    text: z.string().min(1).max(4096),
    pressEnter: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("menu_invoke"),
    menuPath: z.array(z.number().int().min(0).max(255)).min(1).max(6),
  }),
  z.strictObject({
    kind: z.literal("scrub_keys"),
    decrementKey: z.string().min(1).max(64),
    incrementKey: z.string().min(1).max(64),
    modifiers: z.array(DeclarativeModifierSchema).max(4).optional(),
    maxBurst: z.number().int().min(1).max(16).optional(),
  }),
  z.strictObject({
    kind: z.literal("shuttle_jkl"),
    reverseKey: z.string().min(1).max(64).optional(),
    stopKey: z.string().min(1).max(64).optional(),
    forwardKey: z.string().min(1).max(64).optional(),
    decrementKey: z.string().min(1).max(64).optional(),
    incrementKey: z.string().min(1).max(64).optional(),
    jogModifiers: z.array(DeclarativeModifierSchema).max(4).optional(),
    maxBurst: z.number().int().min(1).max(16).optional(),
  }),
]);

const UserPluginManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_.:-]+$/),
  match: z.strictObject({
    bundleIds: z.array(z.string().min(1).max(256)).max(32).optional(),
    exeStems: z.array(z.string().min(1).max(128)).max(32).optional(),
    appNames: z.array(z.string().min(1).max(128)).max(32).optional(),
    titleSubstrings: z.array(z.string().min(1).max(128)).max(32).optional(),
  }),
  runtime: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("declarative"),
      surface: StagePluginSurfaceSchema,
      initialState: z.record(z.string().min(1).max(64), StagePluginValueSchema).optional(),
      bindings: z.record(z.string().min(1).max(64), DeclarativeBindingSchema),
    }),
    z.strictObject({
      kind: z.literal("stdio"),
      command: z.string().min(1).max(1024),
      args: z.array(z.string().max(1024)).max(32).optional(),
      activateTimeoutMs: z.number().int().min(500).max(30_000).optional(),
      invokeTimeoutMs: z.number().int().min(500).max(120_000).optional(),
    }),
  ]),
});

export interface StagePluginManagerCallbacks {
  sendPluginSurface: (deviceId: string, message: HostDesktopStagePluginSurfaceMessage) => void;
  sendPluginState: (deviceId: string, message: HostDesktopStagePluginStateMessage) => void;
  deviceSupportsStagePlugins: (deviceId: string) => boolean;
  deviceCanControlStagePlugins?: ((deviceId: string, sessionId?: string) => boolean) | undefined;
  reopenStageApp?:
    | ((
        deviceId: string,
        sessionId: string,
        app: { bundleId?: string | undefined; appName?: string | undefined },
      ) => Promise<void>)
    | undefined;
  getActiveStagePid?: (() => number | undefined) | undefined;
}

export interface StagePluginManagerOptions extends StagePluginEnvironment {
  now?: (() => number) | undefined;
  coalesceIntervalMs?: number | undefined;
  seedStarterPacks?: boolean | undefined;
  provisionBlenderHook?: boolean | undefined;
  onStarterPacksPrepared?: (() => void) | undefined;
  callbacks: StagePluginManagerCallbacks;
}

function extractExeStemLower(rawPathOrBundle: string | undefined): string | undefined {
  if (!rawPathOrBundle) return undefined;
  const trimmed = rawPathOrBundle.trim().toLowerCase().replaceAll("/", "\\");
  if (!trimmed.endsWith(".exe")) return undefined;
  const idx = trimmed.lastIndexOf("\\");
  const base = idx >= 0 ? trimmed.slice(idx + 1, -4) : trimmed.slice(0, -4);
  for (const suffix of ["-launcher", "_launcher", "launcher"]) {
    if (base.length > suffix.length + 2 && base.endsWith(suffix)) {
      return base.slice(0, -suffix.length);
    }
  }
  return base || undefined;
}

function matchesBundlePattern(patternRaw: string, bundleLower: string): boolean {
  const pat = patternRaw.trim().toLowerCase();
  if (!pat) return false;
  if (pat.endsWith("*")) {
    return bundleLower.startsWith(pat.slice(0, -1));
  }
  return bundleLower === pat;
}

export function stagePluginMatchesFocus(
  rule: StagePluginMatchRule,
  target: StagePluginFocusTarget,
): boolean {
  const bundleLower = target.bundleId?.trim().toLowerCase();
  if (bundleLower && rule.bundleIds?.some((b) => matchesBundlePattern(b, bundleLower))) {
    return true;
  }
  const exeStem = extractExeStemLower(target.bundleId);
  if (exeStem && rule.exeStems?.some((s) => s.trim().toLowerCase() === exeStem)) {
    return true;
  }
  const appLower = target.appName?.trim().toLowerCase();
  if (appLower && rule.appNames) {
    for (const candidate of rule.appNames) {
      const c = candidate.trim().toLowerCase();
      if (!c) continue;
      if (
        appLower === c ||
        appLower === `${c}.exe` ||
        appLower.startsWith(`${c} `) ||
        (c.length >= 4 && appLower.includes(c))
      ) {
        return true;
      }
    }
  }
  const titleLower = target.windowTitle?.trim().toLowerCase();
  if (titleLower && rule.titleSubstrings) {
    for (const sub of rule.titleSubstrings) {
      const s = sub.trim().toLowerCase();
      if (s && titleLower.includes(s)) {
        return true;
      }
    }
  }
  return false;
}

interface QueuedContinuousPayload {
  controlId: string;
  event: "change" | "shuttle" | "imu";
  value?: StagePluginScalarValue | undefined;
  imu?: StagePluginImuSample | undefined;
}

interface CachedUserManifest {
  mtimeMs: number;
  manifest: z.infer<typeof UserPluginManifestSchema> | null;
}

export class StagePluginManager {
  readonly #env: StagePluginEnvironment;
  readonly #now: () => number;
  readonly #coalesceIntervalMs: number;
  readonly #seedStarterPacks: boolean;
  readonly #provisionBlenderHook: boolean;
  readonly #onStarterPacksPrepared: (() => void) | undefined;
  readonly #callbacks: StagePluginManagerCallbacks;

  #starterPacksPrepared = false;
  #revision = 0;
  #transitionChain: Promise<void> = Promise.resolve();

  #activeOwner: { deviceId: string; sessionId: string } | undefined;
  #activeFocusTarget: StagePluginFocusTarget | undefined;
  #activeTargetPid: number | undefined;
  #activeInstance: StagePluginInstance | undefined;
  #activeReleaseRunner: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined;
  #activeInstanceKey: string | undefined;
  #activeManifestMtimeMs: number | undefined;
  #liveManifestWatcher: FSWatcher | undefined;
  #watchedManifestDir: string | undefined;
  #watchedTargetSignature: string | undefined;
  #liveReloadTimer: NodeJS.Timeout | undefined;
  #pendingRelaunch:
    | {
        deviceId: string;
        sessionId: string;
        pid: number;
        bundleId?: string | undefined;
        appName?: string | undefined;
        timer: NodeJS.Timeout;
      }
    | undefined;

  #currentSurface: StagePluginSurface | null = null;
  #currentState: Record<string, StagePluginValue> = {};
  readonly #additiveDeltaControlIds = new Set<string>();
  readonly #segmentedControlIds = new Set<string>();

  readonly #inFlightPromises = new Map<string, Promise<void>>();
  readonly #lastChangeSentAt = new Map<string, number>();
  readonly #queuedChanges = new Map<string, QueuedContinuousPayload>();
  readonly #changeTimers = new Map<string, NodeJS.Timeout>();
  readonly #manifestCache = new Map<string, CachedUserManifest>();

  constructor(options: StagePluginManagerOptions) {
    this.#env = {
      helper: options.helper,
      stateDir: options.stateDir,
      platform: options.platform ?? process.platform,
      log: options.log,
    };
    this.#now = options.now ?? Date.now;
    this.#coalesceIntervalMs = Math.max(
      0,
      options.coalesceIntervalMs ?? CONTINUOUS_COALESCE_INTERVAL_MS,
    );
    this.#seedStarterPacks = options.seedStarterPacks !== false;
    this.#provisionBlenderHook = options.provisionBlenderHook !== false;
    this.#onStarterPacksPrepared = options.onStarterPacksPrepared;
    this.#callbacks = options.callbacks;
  }

  get currentSurface(): StagePluginSurface | null {
    return this.#currentSurface;
  }

  get currentState(): Readonly<Record<string, StagePluginValue>> {
    return this.#currentState;
  }

  /**
   * Seeds official starter plugin directories (`<stateDir>/stage-plugins/<id>/plugin.json`) once
   * when a controllable Stage session becomes active, so all starter plugins run 100% through the
   * standard `declarative` / `stdio` runtime without any privileged internal host backdoor.
   */
  prepareForActiveStage(): void {
    if (this.#starterPacksPrepared) return;
    this.#starterPacksPrepared = true;
    if (this.#seedStarterPacks && this.#env.stateDir) {
      try {
        seedStarterStagePluginPacks({
          stateDir: this.#env.stateDir,
          platform: this.#env.platform,
          provisionBlenderHook: this.#provisionBlenderHook,
          log: this.#env.log,
        });
      } catch (err) {
        this.#env.log?.(
          `StagePluginManager starter pack seed failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.#onStarterPacksPrepared?.();
  }

  flushSurfaceToOwner(deviceId: string, sessionId: string): void {
    if (
      !this.#activeOwner ||
      this.#activeOwner.deviceId !== deviceId ||
      !this.#callbacks.deviceSupportsStagePlugins(deviceId)
    ) {
      return;
    }
    this.#activeOwner = { deviceId, sessionId };
    this.#emitSurface(deviceId, sessionId, this.#currentSurface, this.#currentState);
  }

  syncFocus(
    target: StagePluginFocusTarget | null,
    reasonIfDeactivating: StagePluginDeactivateReason = "focus_changed",
  ): Promise<void> {
    const next = this.#transitionChain.then(
      () => this.#runSyncFocus(target, reasonIfDeactivating),
      () => this.#runSyncFocus(target, reasonIfDeactivating),
    );
    this.#transitionChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async handleAction(
    deviceId: string,
    request: HostDesktopStagePluginActionRequest,
  ): Promise<void> {
    if (
      !this.#activeOwner ||
      this.#activeOwner.deviceId !== deviceId ||
      this.#activeOwner.sessionId !== request.sessionId ||
      !this.#activeInstance ||
      this.#activeInstance.pluginId !== request.pluginId ||
      !this.#canDeviceControl(deviceId, request.sessionId)
    ) {
      return;
    }

    const targetInstance = this.#activeInstance;
    if (request.event === "shuttle" && request.value === 0) {
      const shuttleQk = this.#queueKey(request.controlId, "shuttle");
      this.#clearQueueTimer(shuttleQk);
      this.#queuedChanges.delete(shuttleQk);
      const inflight = this.#inFlightPromises.get(shuttleQk);
      if (inflight) {
        await inflight;
      }
      if (
        this.#activeInstance !== targetInstance ||
        this.#queuedChanges.has(shuttleQk) ||
        !this.#canDeviceControl(deviceId, request.sessionId)
      ) {
        return;
      }
      await this.#dispatchInvoke({
        controlId: request.controlId,
        event: "shuttle",
        value: 0,
      });
      return;
    }

    if (request.event === "up") {
      for (const ev of ["imu", "shuttle"] as const) {
        const qk = this.#queueKey(request.controlId, ev);
        this.#clearQueueTimer(qk);
        this.#queuedChanges.delete(qk);
        const inflight = this.#inFlightPromises.get(qk);
        if (inflight) {
          await inflight;
        }
      }
      await this.#flushPendingForControl(request.controlId);
      if (
        this.#activeInstance !== targetInstance ||
        !this.#canDeviceControl(deviceId, request.sessionId)
      ) {
        return;
      }
      await this.#dispatchInvoke({
        controlId: request.controlId,
        event: "up",
      });
      return;
    }

    const isImmediateDiscrete =
      request.event === "change" && this.#segmentedControlIds.has(request.controlId);
    if (
      (request.event === "change" || request.event === "shuttle" || request.event === "imu") &&
      !isImmediateDiscrete
    ) {
      await this.#scheduleCoalescedContinuous({
        controlId: request.controlId,
        event: request.event,
        ...(request.value !== undefined ? { value: request.value } : {}),
        ...(request.imu !== undefined ? { imu: request.imu } : {}),
      });
      return;
    }

    await this.#flushPendingForControl(request.controlId);
    if (
      this.#activeInstance !== targetInstance ||
      !this.#canDeviceControl(deviceId, request.sessionId)
    ) {
      return;
    }
    await this.#dispatchInvoke({
      controlId: request.controlId,
      event: request.event,
      ...(request.value !== undefined ? { value: request.value } : {}),
      ...(request.imu !== undefined ? { imu: request.imu } : {}),
    });
  }

  async deactivateAll(reason: StagePluginDeactivateReason): Promise<void> {
    await this.syncFocus(null, reason);
  }

  async handleControlInterrupted(deviceId: string): Promise<void> {
    if (this.#pendingRelaunch?.deviceId === deviceId) {
      this.#cancelPendingRelaunch();
    }
    if (!this.#activeOwner || this.#activeOwner.deviceId !== deviceId) {
      return;
    }
    this.#clearAllContinuousTimers();
    const inst = this.#activeInstance;
    const runner = this.#activeReleaseRunner;
    if (inst?.interruptControl) {
      if (runner) {
        await runner(() => inst.interruptControl!()).catch(() => {});
      } else {
        await inst.interruptControl().catch(() => {});
      }
    }
  }

  // ── Internal Lifecycle, Hot-Reload & Coalescing ──

  #canDeviceControl(deviceId: string, sessionId?: string): boolean {
    return this.#callbacks.deviceCanControlStagePlugins
      ? this.#callbacks.deviceCanControlStagePlugins(deviceId, sessionId)
      : true;
  }

  #currentLiveStagePid(): number | undefined {
    return this.#callbacks.getActiveStagePid
      ? this.#callbacks.getActiveStagePid()
      : this.#activeTargetPid;
  }

  #cancelPendingRelaunch(): void {
    if (this.#pendingRelaunch) {
      clearInterval(this.#pendingRelaunch.timer);
      this.#pendingRelaunch = undefined;
    }
  }

  static #isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      return code === "EPERM";
    }
  }

  async #requestGracefulAppRelaunch(target: StagePluginFocusTarget): Promise<boolean> {
    const pid = target.pid;
    if (
      pid === undefined ||
      pid <= 0 ||
      !this.#canDeviceControl(target.deviceId, target.sessionId) ||
      this.#currentLiveStagePid() !== pid
    ) {
      return false;
    }
    this.#cancelPendingRelaunch();
    const primaryMod = (this.#env.platform ?? process.platform) === "darwin" ? "meta" : "ctrl";
    await this.#env.helper
      .sendInput({
        events: [
          {
            kind: "key",
            action: "press",
            key: "q",
            modifiers: [primaryMod],
            targetPid: pid,
          },
        ],
      })
      .catch(() => {});

    const startedAt = this.#now();
    const pending = {
      deviceId: target.deviceId,
      sessionId: target.sessionId,
      pid,
      bundleId: target.bundleId,
      appName: target.appName,
      timer: undefined as unknown as NodeJS.Timeout,
    };
    const timer = setInterval(() => {
      if (this.#pendingRelaunch !== pending) {
        clearInterval(timer);
        return;
      }
      if (!this.#canDeviceControl(pending.deviceId, pending.sessionId)) {
        this.#cancelPendingRelaunch();
        return;
      }
      if (StagePluginManager.#isProcessAlive(pid)) {
        if (this.#now() - startedAt >= 30_000) {
          this.#cancelPendingRelaunch();
        }
        return;
      }
      this.#cancelPendingRelaunch();
      const appSpec = {
        ...(pending.bundleId !== undefined ? { bundleId: pending.bundleId } : {}),
        ...(pending.appName !== undefined ? { appName: pending.appName } : {}),
      };
      if (this.#callbacks.reopenStageApp) {
        void this.#callbacks.reopenStageApp(pending.deviceId, pending.sessionId, appSpec).catch(() => {});
      } else {
        void this.#env.helper
          .stageWindowAction?.({
            action: "open_app",
            ...appSpec,
          })
          .catch(() => {});
      }
    }, 220);
    timer.unref?.();
    pending.timer = timer;
    this.#pendingRelaunch = pending;
    return true;
  }

  #stopLiveManifestWatch(): void {
    if (this.#liveReloadTimer) {
      clearTimeout(this.#liveReloadTimer);
      this.#liveReloadTimer = undefined;
    }
    if (this.#liveManifestWatcher) {
      try {
        this.#liveManifestWatcher.close();
      } catch {
        // Ignore already-closed watcher.
      }
      this.#liveManifestWatcher = undefined;
    }
    this.#watchedManifestDir = undefined;
    this.#watchedTargetSignature = undefined;
  }

  static #targetWatchSignature(target: StagePluginFocusTarget): string {
    return `${target.pid ?? ""}|${target.bundleId ?? ""}|${target.appName ?? ""}`;
  }

  #ensureLiveManifestWatch(
    manifestPath: string | undefined,
    target: StagePluginFocusTarget,
  ): void {
    if (!manifestPath) {
      this.#stopLiveManifestWatch();
      return;
    }
    const dir = dirname(manifestPath);
    const sig = StagePluginManager.#targetWatchSignature(target);
    if (this.#liveManifestWatcher && this.#watchedManifestDir === dir) {
      this.#watchedTargetSignature = sig;
      return;
    }
    this.#stopLiveManifestWatch();
    try {
      const watcher = watch(dir, () => {
        if (this.#liveReloadTimer) clearTimeout(this.#liveReloadTimer);
        const timer = setTimeout(() => {
          this.#liveReloadTimer = undefined;
          const activeTarget = this.#activeFocusTarget;
          if (!activeTarget || !activeTarget.windowId) return;
          void this.syncFocus(activeTarget, "focus_changed");
        }, LIVE_HOT_RELOAD_DEBOUNCE_MS);
        timer.unref?.();
        this.#liveReloadTimer = timer;
      });
      watcher.unref?.();
      this.#liveManifestWatcher = watcher;
      this.#watchedManifestDir = dir;
      this.#watchedTargetSignature = sig;
    } catch {
      // Directory watch unsupported on exotic filesystem; focus-change mtimeMs check still works.
    }
  }

  #isTargetStillControllable(target: StagePluginFocusTarget): boolean {
    const cur = this.#activeFocusTarget;
    if (
      !cur ||
      cur.deviceId !== target.deviceId ||
      cur.sessionId !== target.sessionId ||
      cur.windowId !== target.windowId ||
      cur.pid !== target.pid
    ) {
      return false;
    }
    return (
      this.#callbacks.deviceSupportsStagePlugins(target.deviceId) &&
      this.#canDeviceControl(target.deviceId, target.sessionId)
    );
  }

  #clearAllContinuousTimers(): void {
    for (const timer of this.#changeTimers.values()) {
      clearTimeout(timer);
    }
    this.#changeTimers.clear();
    this.#queuedChanges.clear();
    this.#inFlightPromises.clear();
    this.#lastChangeSentAt.clear();
  }

  async #runSyncFocus(
    target: StagePluginFocusTarget | null,
    reason: StagePluginDeactivateReason,
  ): Promise<void> {
    this.#activeFocusTarget = target ?? undefined;
    this.#activeTargetPid = target?.windowId ? target.pid : undefined;
    if (
      this.#pendingRelaunch &&
      (!target ||
        target.deviceId !== this.#pendingRelaunch.deviceId ||
        target.sessionId !== this.#pendingRelaunch.sessionId ||
        !this.#canDeviceControl(target.deviceId, target.sessionId))
    ) {
      this.#cancelPendingRelaunch();
    }

    const canUsePlugins = Boolean(
      target &&
        this.#callbacks.deviceSupportsStagePlugins(target.deviceId) &&
        this.#canDeviceControl(target.deviceId, target.sessionId),
    );
    if (canUsePlugins) {
      this.prepareForActiveStage();
    }

    if (!target || !target.windowId || !canUsePlugins) {
      this.#stopLiveManifestWatch();
      const prevOwner = this.#activeOwner;
      const hadSurface = this.#currentSurface !== null;
      await this.#teardownActiveInstance(reason);
      this.#activeOwner = target ? { deviceId: target.deviceId, sessionId: target.sessionId } : undefined;
      if (
        prevOwner &&
        hadSurface &&
        reason !== "disconnected" &&
        reason !== "feature_withdrawn" &&
        reason !== "shutdown" &&
        this.#callbacks.deviceSupportsStagePlugins(prevOwner.deviceId)
      ) {
        const sid = target?.sessionId ?? prevOwner.sessionId;
        this.#emitSurface(prevOwner.deviceId, sid, null, {});
      }
      return;
    }

    const descriptor = this.#findMatchingDescriptor(target);
    if (!descriptor) {
      const keepWatchingSameAppAfterInvalidSave =
        this.#liveManifestWatcher !== undefined &&
        this.#watchedTargetSignature === StagePluginManager.#targetWatchSignature(target);
      if (!keepWatchingSameAppAfterInvalidSave) {
        this.#stopLiveManifestWatch();
      }
      const hadSurface = this.#currentSurface !== null;
      await this.#teardownActiveInstance("focus_changed");
      this.#activeOwner = { deviceId: target.deviceId, sessionId: target.sessionId };
      if (hadSurface) {
        this.#emitSurface(target.deviceId, target.sessionId, null, {});
      }
      return;
    }

    const manifestMtimeMs = descriptor.manifestPath
      ? this.#manifestCache.get(descriptor.manifestPath)?.mtimeMs
      : undefined;
    const instanceKey = `${descriptor.id}:${target.pid ?? "nopid"}:${target.windowId}`;
    if (
      this.#activeInstance &&
      this.#activeInstanceKey === instanceKey &&
      this.#activeManifestMtimeMs === manifestMtimeMs
    ) {
      this.#ensureLiveManifestWatch(descriptor.manifestPath, target);
      const sessionChanged =
        this.#activeOwner?.deviceId !== target.deviceId ||
        this.#activeOwner?.sessionId !== target.sessionId;
      this.#activeOwner = { deviceId: target.deviceId, sessionId: target.sessionId };
      if (sessionChanged && this.#currentSurface) {
        this.#emitSurface(
          target.deviceId,
          target.sessionId,
          this.#currentSurface,
          this.#currentState,
        );
      }
      return;
    }

    const hadSurface = this.#currentSurface !== null;
    await this.#teardownActiveInstance("focus_changed");
    if (!this.#isTargetStillControllable(target)) {
      this.#stopLiveManifestWatch();
      if (hadSurface) {
        this.#emitSurface(target.deviceId, target.sessionId, null, {});
      }
      return;
    }
    this.#activeOwner = { deviceId: target.deviceId, sessionId: target.sessionId };

    const { scopedEnv, withLifecycleRelease } = this.#createScopedPluginEnv(target);
    const instance = this.#instantiatePlugin(descriptor, scopedEnv);
    if (!instance) {
      this.#stopLiveManifestWatch();
      if (hadSurface) {
        this.#emitSurface(target.deviceId, target.sessionId, null, {});
      }
      return;
    }

    try {
      const activated = await instance.activate(target, {
        onSurfaceUpdated: (surface, state) => {
          if (this.#activeInstance !== instance || !this.#activeOwner) return;
          this.#setCurrentSurface(surface, state);
          this.#emitSurface(
            this.#activeOwner.deviceId,
            this.#activeOwner.sessionId,
            this.#currentSurface,
            this.#currentState,
          );
        },
        onStatePatched: (patch, notice, noticeEn) => {
          if (this.#activeInstance !== instance || !this.#activeOwner || !this.#currentSurface) {
            return;
          }
          Object.assign(this.#currentState, patch);
          this.#emitStatePatch(
            this.#activeOwner.deviceId,
            this.#activeOwner.sessionId,
            this.#currentSurface.pluginId,
            patch,
            notice,
            noticeEn,
          );
        },
        onUnexpectedExit: () => {
          if (this.#activeInstance !== instance) return;
          const owner = this.#activeOwner;
          const shouldWithdraw = this.#currentSurface !== null;
          this.#clearAllContinuousTimers();
          this.#activeInstance = undefined;
          this.#activeReleaseRunner = undefined;
          this.#activeInstanceKey = undefined;
          this.#activeManifestMtimeMs = undefined;
          this.#setCurrentSurface(null, {});
          if (owner && shouldWithdraw) {
            this.#emitSurface(owner.deviceId, owner.sessionId, null, {});
          }
        },
        log: this.#env.log,
      });

      if (!activated || !this.#isTargetStillControllable(target)) {
        await withLifecycleRelease(() => instance.deactivate("shutdown")).catch(() => {});
        if (!this.#isTargetStillControllable(target)) {
          this.#stopLiveManifestWatch();
        }
        if (hadSurface) {
          this.#emitSurface(target.deviceId, target.sessionId, null, {});
        }
        return;
      }

      this.#activeInstance = instance;
      this.#activeReleaseRunner = withLifecycleRelease;
      this.#activeInstanceKey = instanceKey;
      this.#activeManifestMtimeMs = manifestMtimeMs;
      this.#ensureLiveManifestWatch(descriptor.manifestPath, target);
      this.#setCurrentSurface(activated.surface, activated.state);
      this.#emitSurface(
        target.deviceId,
        target.sessionId,
        this.#currentSurface,
        this.#currentState,
      );
    } catch (err) {
      this.#env.log?.(
        `StagePluginManager activate failed (${descriptor.id}): ${err instanceof Error ? err.message : String(err)}`,
      );
      await withLifecycleRelease(() => instance.deactivate("shutdown")).catch(() => {});
      this.#ensureLiveManifestWatch(descriptor.manifestPath, target);
      if (hadSurface) {
        this.#emitSurface(target.deviceId, target.sessionId, null, {});
      }
    }
  }

  #queueKey(controlId: string, event: "change" | "shuttle" | "imu"): string {
    return `${controlId}:${event}`;
  }

  async #scheduleCoalescedContinuous(payload: QueuedContinuousPayload): Promise<void> {
    const qk = this.#queueKey(payload.controlId, payload.event);
    const isAdditive =
      payload.event === "change" &&
      this.#additiveDeltaControlIds.has(payload.controlId) &&
      typeof payload.value === "number";

    const prevQueued = this.#queuedChanges.get(qk);
    if (isAdditive && prevQueued && typeof prevQueued.value === "number") {
      this.#queuedChanges.set(qk, {
        ...payload,
        value: prevQueued.value + (payload.value as number),
      });
    } else {
      this.#queuedChanges.set(qk, payload);
    }

    if (this.#inFlightPromises.has(qk)) {
      return;
    }

    const now = this.#now();
    const lastAt = this.#lastChangeSentAt.get(qk) ?? -Infinity;
    const elapsed = now - lastAt;
    if (elapsed >= this.#coalesceIntervalMs) {
      this.#clearQueueTimer(qk);
      await this.#drainQueueKey(qk);
      return;
    }

    if (!this.#changeTimers.has(qk)) {
      const waitMs = Math.max(1, this.#coalesceIntervalMs - elapsed);
      const timer = setTimeout(() => {
        this.#changeTimers.delete(qk);
        void this.#drainQueueKey(qk);
      }, waitMs);
      timer.unref?.();
      this.#changeTimers.set(qk, timer);
    }
  }

  async #flushPendingForControl(controlId: string): Promise<void> {
    for (const ev of ["change", "shuttle", "imu"] as const) {
      const qk = this.#queueKey(controlId, ev);
      this.#clearQueueTimer(qk);
      const inflight = this.#inFlightPromises.get(qk);
      if (inflight) {
        await inflight;
      }
      if (this.#queuedChanges.has(qk) && !this.#inFlightPromises.has(qk)) {
        await this.#drainQueueKey(qk);
      }
    }
  }

  async #drainQueueKey(qk: string): Promise<void> {
    if (this.#inFlightPromises.has(qk)) return;
    const next = this.#queuedChanges.get(qk);
    if (!next) return;
    this.#queuedChanges.delete(qk);
    this.#lastChangeSentAt.set(qk, this.#now());
    const runPromise = this.#dispatchInvoke(next);
    this.#inFlightPromises.set(qk, runPromise);
    try {
      await runPromise;
    } finally {
      if (this.#inFlightPromises.get(qk) === runPromise) {
        this.#inFlightPromises.delete(qk);
      }
      if (this.#queuedChanges.has(qk)) {
        const now = this.#now();
        const lastAt = this.#lastChangeSentAt.get(qk) ?? now;
        const waitMs = Math.max(0, this.#coalesceIntervalMs - (now - lastAt));
        if (waitMs === 0) {
          await this.#drainQueueKey(qk);
        } else if (!this.#changeTimers.has(qk)) {
          const timer = setTimeout(() => {
            this.#changeTimers.delete(qk);
            void this.#drainQueueKey(qk);
          }, waitMs);
          timer.unref?.();
          this.#changeTimers.set(qk, timer);
        }
      }
    }
  }

  async #dispatchInvoke(input: StagePluginInvokeInput): Promise<void> {
    const instance = this.#activeInstance;
    const owner = this.#activeOwner;
    if (!instance || !owner) return;

    if (
      input.event === "change" &&
      input.value !== undefined &&
      !this.#additiveDeltaControlIds.has(input.controlId)
    ) {
      this.#currentState[input.controlId] = input.value;
    }

    try {
      const res = await instance.invoke(input);
      if (!res || this.#activeInstance !== instance || !this.#activeOwner) return;
      if (res.surface) {
        const nextState = res.statePatch
          ? { ...this.#currentState, ...res.statePatch }
          : this.#currentState;
        this.#setCurrentSurface(res.surface, nextState);
        this.#emitSurface(
          this.#activeOwner.deviceId,
          this.#activeOwner.sessionId,
          this.#currentSurface,
          this.#currentState,
        );
        if (res.notice || res.noticeEn) {
          this.#emitStatePatch(
            this.#activeOwner.deviceId,
            this.#activeOwner.sessionId,
            res.surface.pluginId,
            {},
            res.notice,
            res.noticeEn,
          );
        }
        return;
      }
      if (res.statePatch || res.notice || res.noticeEn) {
        const patch = res.statePatch ?? {};
        Object.assign(this.#currentState, patch);
        if (this.#currentSurface) {
          this.#emitStatePatch(
            this.#activeOwner.deviceId,
            this.#activeOwner.sessionId,
            this.#currentSurface.pluginId,
            patch,
            res.notice,
            res.noticeEn,
          );
        }
      }
    } catch (err) {
      this.#env.log?.(
        `StagePluginManager invoke failed (${instance.pluginId}.${input.controlId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  #setCurrentSurface(
    surface: StagePluginSurface | null,
    state: Record<string, StagePluginValue>,
  ): void {
    this.#currentSurface = surface;
    this.#currentState = { ...state };
    this.#additiveDeltaControlIds.clear();
    this.#segmentedControlIds.clear();
    if (surface) {
      for (const sec of surface.sections) {
        for (const ctrl of sec.controls) {
          if (ctrl.kind === "scrub" || ctrl.kind === "dial") {
            this.#additiveDeltaControlIds.add(ctrl.id);
          } else if (ctrl.kind === "segmented") {
            this.#segmentedControlIds.add(ctrl.id);
          }
        }
      }
    }
  }

  async #teardownActiveInstance(reason: StagePluginDeactivateReason): Promise<void> {
    this.#clearAllContinuousTimers();

    const prev = this.#activeInstance;
    const runner = this.#activeReleaseRunner;
    this.#activeInstance = undefined;
    this.#activeReleaseRunner = undefined;
    this.#activeInstanceKey = undefined;
    this.#activeManifestMtimeMs = undefined;
    this.#setCurrentSurface(null, {});
    if (prev) {
      if (runner) {
        await runner(() => prev.deactivate(reason)).catch(() => {});
      } else {
        await prev.deactivate(reason).catch(() => {});
      }
    }
  }

  #clearQueueTimer(qk: string): void {
    const t = this.#changeTimers.get(qk);
    if (t !== undefined) {
      clearTimeout(t);
      this.#changeTimers.delete(qk);
    }
  }

  #emitSurface(
    deviceId: string,
    sessionId: string,
    surface: StagePluginSurface | null,
    state: Record<string, StagePluginValue>,
  ): void {
    if (!this.#callbacks.deviceSupportsStagePlugins(deviceId)) return;
    this.#revision += 1;
    this.#callbacks.sendPluginSurface(deviceId, {
      type: "host.desktop.stage.plugin.surface",
      sessionId,
      revision: this.#revision,
      surface,
      state: { ...state },
    });
  }

  #emitStatePatch(
    deviceId: string,
    sessionId: string,
    pluginId: string,
    patch: Record<string, StagePluginValue>,
    notice?: string,
    noticeEn?: string,
  ): void {
    if (!this.#callbacks.deviceSupportsStagePlugins(deviceId)) return;
    this.#revision += 1;
    this.#callbacks.sendPluginState(deviceId, {
      type: "host.desktop.stage.plugin.state",
      sessionId,
      pluginId,
      revision: this.#revision,
      patch: { ...patch },
      ...(notice ? { notice } : {}),
      ...(noticeEn ? { noticeEn } : {}),
    });
  }

  #findMatchingDescriptor(target: StagePluginFocusTarget): StagePluginDescriptor | undefined {
    const { trustedStdioIds, disabledIds } = this.#loadPluginTrustAndDisableLedger();
    const descriptors = this.#loadInstalledDescriptors(trustedStdioIds, disabledIds);
    return descriptors.find((d) => d.trusted && stagePluginMatchesFocus(d.match, target));
  }

  #loadPluginTrustAndDisableLedger(): {
    trustedStdioIds: Set<string>;
    disabledIds: Set<string>;
  } {
    const trustedStdioIds = new Set<string>();
    const disabledIds = new Set<string>();
    if (!this.#env.stateDir) return { trustedStdioIds, disabledIds };
    const trustFile = join(this.#env.stateDir, "stage-plugins-trust.json");
    if (!existsSync(trustFile)) return { trustedStdioIds, disabledIds };
    try {
      const raw = JSON.parse(readFileSync(trustFile, "utf8")) as Record<string, unknown>;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("trust ledger root must be a JSON object");
      }
      if (Array.isArray(raw.trustedStdioPluginIds)) {
        for (const x of raw.trustedStdioPluginIds) {
          if (typeof x === "string") trustedStdioIds.add(x);
        }
      }
      if (Array.isArray(raw.disabledPluginIds)) {
        for (const x of raw.disabledPluginIds) {
          if (typeof x === "string") disabledIds.add(x);
        }
      }
    } catch (err) {
      this.#env.log?.(
        `StagePluginManager failed closed on invalid trust ledger ${trustFile}: ${err instanceof Error ? err.message : String(err)}`,
      );
      trustedStdioIds.clear();
    }
    return { trustedStdioIds, disabledIds };
  }

  #loadInstalledDescriptors(
    trustedStdio: ReadonlySet<string>,
    disabledIds: ReadonlySet<string>,
  ): StagePluginDescriptor[] {
    if (!this.#env.stateDir) return [];
    const root = join(this.#env.stateDir, "stage-plugins");
    if (!existsSync(root)) {
      this.#manifestCache.clear();
      return [];
    }
    const results: StagePluginDescriptor[] = [];
    const seenPaths = new Set<string>();
    const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    try {
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dirPath = join(root, entry.name);
        const manifestPath = join(dirPath, "plugin.json");
        if (!existsSync(manifestPath)) continue;
        seenPaths.add(manifestPath);
        try {
          const mtimeMs = statSync(manifestPath).mtimeMs;
          let cached = this.#manifestCache.get(manifestPath);
          if (!cached || cached.mtimeMs !== mtimeMs) {
            const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
            const parsed = UserPluginManifestSchema.safeParse(raw);
            cached = {
              mtimeMs,
              manifest: parsed.success ? parsed.data : null,
            };
            this.#manifestCache.set(manifestPath, cached);
          }
          const m = cached.manifest;
          if (!m) continue;
          if (m.id !== entry.name) {
            this.#env.log?.(
              `StagePluginManager ignored ${manifestPath}: manifest id "${m.id}" must match folder "${entry.name}"`,
            );
            continue;
          }
          if (disabledIds.has(m.id)) continue;
          if (m.runtime.kind === "declarative") {
            results.push({
              id: m.id,
              match: m.match,
              runtime: m.runtime,
              trusted: true,
              manifestPath,
            });
          } else {
            results.push({
              id: m.id,
              match: m.match,
              runtime: {
                kind: "stdio",
                command: m.runtime.command,
                args: m.runtime.args,
                cwd: dirPath,
                activateTimeoutMs: m.runtime.activateTimeoutMs,
                invokeTimeoutMs: m.runtime.invokeTimeoutMs,
              },
              trusted: trustedStdio.has(m.id),
              manifestPath,
            });
          }
        } catch {
          // Ignore single broken user manifest.
        }
      }
      for (const key of this.#manifestCache.keys()) {
        if (!seenPaths.has(key)) {
          this.#manifestCache.delete(key);
        }
      }
    } catch {
      // Ignore unreadable plugins dir.
    }
    return results;
  }

  #createScopedPluginEnv(
    focusSnapshot: StagePluginFocusTarget,
  ): {
    scopedEnv: StagePluginEnvironment;
    withLifecycleRelease: <T>(fn: () => Promise<T>) => Promise<T>;
  } {
    const ownerDeviceId = focusSnapshot.deviceId;
    const ownerSessionId = focusSnapshot.sessionId;
    const pluginTargetPid = focusSnapshot.pid;
    const rawHelper = this.#env.helper;
    let releasingDepth = 0;
    const withLifecycleRelease = async <T>(fn: () => Promise<T>): Promise<T> => {
      releasingDepth += 1;
      try {
        return await fn();
      } finally {
        releasingDepth -= 1;
      }
    };
    const isTargetForeground = (): boolean => {
      if (pluginTargetPid === undefined) return true;
      const livePid = this.#currentLiveStagePid();
      return livePid === pluginTargetPid;
    };

    const filterPluginInputEvents = (
      events: Parameters<typeof rawHelper.sendInput>[0]["events"],
    ): Parameters<typeof rawHelper.sendInput>[0]["events"] => {
      const canControl = this.#canDeviceControl(ownerDeviceId, ownerSessionId);
      const foreground = isTargetForeground();
      const isReleasing = releasingDepth > 0;
      const filtered: Parameters<typeof rawHelper.sendInput>[0]["events"] = [];
      for (const ev of events) {
        if (ev.kind === "key") {
          const isKeyUp = ev.action === "up";
          const isTargetedBackgroundBrake =
            ev.action === "press" &&
            (ev as { background?: boolean }).background === true &&
            pluginTargetPid !== undefined &&
            pluginTargetPid > 0;
          if (!canControl) {
            if (isKeyUp) {
              filtered.push(ev);
            } else if (isReleasing && isTargetedBackgroundBrake) {
              filtered.push({
                ...ev,
                targetPid: pluginTargetPid,
                background: true,
              } as typeof ev);
            }
            continue;
          }
          if (!foreground) {
            if (isKeyUp) {
              filtered.push(ev);
            } else if (isTargetedBackgroundBrake) {
              filtered.push({
                ...ev,
                targetPid: pluginTargetPid,
                background: true,
              } as typeof ev);
            }
            continue;
          }
          filtered.push(
            pluginTargetPid !== undefined ? ({ ...ev, targetPid: pluginTargetPid } as typeof ev) : ev,
          );
          continue;
        }
        if (canControl && foreground) {
          filtered.push(ev);
        }
      }
      return filtered;
    };

    const scopedHelper = new Proxy(rawHelper, {
      get: (target, prop, receiver) => {
        if (prop === "sendInput") {
          return async (params: Parameters<typeof rawHelper.sendInput>[0]) => {
            const events = filterPluginInputEvents(params.events);
            if (events.length === 0) return;
            await target.sendInput({ ...params, events });
          };
        }
        if (prop === "sendInputFast") {
          return (params: Parameters<typeof rawHelper.sendInput>[0]) => {
            const events = filterPluginInputEvents(params.events);
            if (events.length === 0) return false;
            return target.sendInputFast
              ? target.sendInputFast({ ...params, events })
              : false;
          };
        }
        if (prop === "stageTextCommit") {
          const orig = target.stageTextCommit;
          if (!orig) return undefined;
          return async (params: NonNullable<Parameters<NonNullable<typeof orig>>[0]>) => {
            if (!this.#canDeviceControl(ownerDeviceId, ownerSessionId) || !isTargetForeground()) {
              return { ok: false, error: "plugin_target_inactive_or_readonly" };
            }
            return orig.call(target, params);
          };
        }
        if (prop === "stageMenuInvoke") {
          const orig = target.stageMenuInvoke;
          if (!orig) return undefined;
          return async (params: NonNullable<Parameters<NonNullable<typeof orig>>[0]>) => {
            if (!this.#canDeviceControl(ownerDeviceId, ownerSessionId)) {
              return { ok: false, error: "plugin_readonly" };
            }
            const effectivePid = params.pid ?? pluginTargetPid;
            if (effectivePid === undefined && !isTargetForeground()) {
              return { ok: false, error: "plugin_target_inactive" };
            }
            return orig.call(target, {
              ...params,
              ...(effectivePid !== undefined ? { pid: effectivePid } : {}),
            });
          };
        }
        if (prop === "stageWindowAction") {
          const orig = target.stageWindowAction;
          if (!orig) return undefined;
          return async (params: NonNullable<Parameters<NonNullable<typeof orig>>[0]>) => {
            if (!this.#canDeviceControl(ownerDeviceId, ownerSessionId)) {
              return { ok: false, action: params.action, error: "plugin_readonly" };
            }
            return orig.call(target, params);
          };
        }
        if (prop === "clipboard") {
          return async (params: Parameters<typeof rawHelper.clipboard>[0]) => {
            if (params.action !== "read" && !this.#canDeviceControl(ownerDeviceId, ownerSessionId)) {
              return { ok: false, error: "plugin_readonly" };
            }
            return target.clipboard(params);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    return {
      scopedEnv: {
        ...this.#env,
        helper: scopedHelper,
        requestGracefulAppRelaunch: () => this.#requestGracefulAppRelaunch(focusSnapshot),
      },
      withLifecycleRelease,
    };
  }

  #instantiatePlugin(
    descriptor: StagePluginDescriptor,
    scopedEnv: StagePluginEnvironment,
  ): StagePluginInstance | undefined {
    if (descriptor.runtime.kind === "declarative") {
      return new DeclarativeStagePluginInstance(
        descriptor.id,
        descriptor.runtime.surface,
        descriptor.runtime.initialState,
        descriptor.runtime.bindings,
        scopedEnv,
      );
    }
    if (descriptor.runtime.kind === "stdio" && descriptor.trusted) {
      return new StdioStagePluginInstance(
        descriptor.id,
        descriptor.runtime.command,
        descriptor.runtime.args,
        descriptor.runtime.cwd,
        scopedEnv,
        {
          activateTimeoutMs: descriptor.runtime.activateTimeoutMs,
          invokeTimeoutMs: descriptor.runtime.invokeTimeoutMs,
        },
      );
    }
    return undefined;
  }
}
