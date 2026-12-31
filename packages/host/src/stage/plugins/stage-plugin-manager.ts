import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  StagePluginSurfaceSchema,
  StagePluginValueSchema,
  type HostDesktopStagePluginActionRequest,
  type HostDesktopStagePluginStateMessage,
  type HostDesktopStagePluginSurfaceMessage,
  type StagePluginActionEvent,
  type StagePluginImuSample,
  type StagePluginScalarValue,
  type StagePluginSurface,
  type StagePluginValue,
} from "@orbis/protocol";
import { z } from "zod";
import { BLENDER_STUDIO_PLUGIN_DEFINITION } from "./builtin/blender-studio/blender-studio-plugin.js";
import { VIDEO_STUDIO_PLUGIN_DEFINITION } from "./builtin/video-studio/video-studio-plugin.js";
import { DeclarativeStagePluginInstance } from "./declarative-plugin-runner.js";
import type {
  DeclarativePluginBinding,
  StagePluginDeactivateReason,
  StagePluginDefinition,
  StagePluginDescriptor,
  StagePluginEnvironment,
  StagePluginFocusTarget,
  StagePluginInstance,
  StagePluginInvokeInput,
  StagePluginMatchRule,
} from "./stage-plugin-types.js";
import { StdioStagePluginInstance } from "./stdio-plugin-runner.js";

const CONTINUOUS_COALESCE_INTERVAL_MS = 33;

export const DEFAULT_BUILTIN_STAGE_PLUGINS: readonly StagePluginDefinition[] = [
  VIDEO_STUDIO_PLUGIN_DEFINITION,
  BLENDER_STUDIO_PLUGIN_DEFINITION,
];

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
    }),
  ]),
});

export interface StagePluginManagerCallbacks {
  sendPluginSurface: (deviceId: string, message: HostDesktopStagePluginSurfaceMessage) => void;
  sendPluginState: (deviceId: string, message: HostDesktopStagePluginStateMessage) => void;
  deviceSupportsStagePlugins: (deviceId: string) => boolean;
  deviceCanControlStagePlugins?: ((deviceId: string) => boolean) | undefined;
  getActiveStagePid?: (() => number | undefined) | undefined;
}

export interface StagePluginManagerOptions extends StagePluginEnvironment {
  now?: (() => number) | undefined;
  coalesceIntervalMs?: number | undefined;
  builtinPlugins?: readonly StagePluginDefinition[] | undefined;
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
  readonly #builtinPlugins: readonly StagePluginDefinition[];
  readonly #callbacks: StagePluginManagerCallbacks;

  #hooksPreProvisioned = false;
  #revision = 0;
  #transitionChain: Promise<void> = Promise.resolve();

  #activeOwner: { deviceId: string; sessionId: string } | undefined;
  #activeTargetPid: number | undefined;
  #activeInstanceKey: string | undefined;
  #activeInstance: StagePluginInstance | undefined;
  #currentSurface: StagePluginSurface | null = null;
  #currentState: Record<string, StagePluginValue> = {};
  readonly #additiveDeltaControlIds = new Set<string>();
  readonly #segmentedControlIds = new Set<string>();

  readonly #inFlightKeys = new Set<string>();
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
    this.#builtinPlugins = options.builtinPlugins ?? DEFAULT_BUILTIN_STAGE_PLUGINS;
    this.#callbacks = options.callbacks;
  }

  get currentSurface(): StagePluginSurface | null {
    return this.#currentSurface;
  }

  get currentState(): Readonly<Record<string, StagePluginValue>> {
    return this.#currentState;
  }

  /**
   * Called when Stage Mode becomes active so zero-idle startup hooks (e.g. Blender's
   * `orbis_stage_bridge.py`) are ready before the user launches an app from StageLauncher.
   */
  prepareForActiveStage(): void {
    if (this.#hooksPreProvisioned) return;
    this.#hooksPreProvisioned = true;
    const { disabledIds } = this.#loadPluginTrustAndDisableLedger();
    for (const def of this.#builtinPlugins) {
      if (disabledIds.has(def.id)) continue;
      try {
        def.prepareForActiveStage?.(this.#env);
      } catch {
        // Non-fatal best-effort pre-provisioning.
      }
    }
  }

  /**
   * Re-sends the live plugin surface to a device that just confirmed `host.desktop.stage.plugins.v1`
   * (or reconnected within the Stage lease).
   */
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
      !this.#canDeviceControl(deviceId)
    ) {
      return;
    }

    // Immediate zero-latency execution for discrete controls (segmented tab switches & shuttle=0 brake)!
    const isImmediateDiscrete =
      (request.event === "shuttle" && request.value === 0) ||
      (request.event === "change" && this.#segmentedControlIds.has(request.controlId));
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

    // Discrete tap / down / up / shuttle-stop: flush pending continuous state for this control first.
    await this.#flushPendingForControl(request.controlId);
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

  /**
   * Releases held plugin keys, shuttle playback, and IMU holds when device control drops
   * temporarily during the 60s Stage lease without destroying the active plugin surface.
   */
  async handleControlInterrupted(deviceId: string): Promise<void> {
    if (!this.#activeOwner || this.#activeOwner.deviceId !== deviceId) {
      return;
    }
    this.#clearAllContinuousTimers();
    await this.#activeInstance?.interruptControl?.().catch(() => {});
  }

  // ── Internal Lifecycle & Coalescing ──

  #canDeviceControl(deviceId: string): boolean {
    return this.#callbacks.deviceCanControlStagePlugins
      ? this.#callbacks.deviceCanControlStagePlugins(deviceId)
      : true;
  }

  #currentLiveStagePid(): number | undefined {
    return this.#callbacks.getActiveStagePid
      ? this.#callbacks.getActiveStagePid()
      : this.#activeTargetPid;
  }

  #clearAllContinuousTimers(): void {
    for (const timer of this.#changeTimers.values()) {
      clearTimeout(timer);
    }
    this.#changeTimers.clear();
    this.#queuedChanges.clear();
    this.#inFlightKeys.clear();
    this.#lastChangeSentAt.clear();
  }

  async #runSyncFocus(
    target: StagePluginFocusTarget | null,
    reason: StagePluginDeactivateReason,
  ): Promise<void> {
    this.#activeTargetPid = target?.windowId ? target.pid : undefined;
    if (target && this.#callbacks.deviceSupportsStagePlugins(target.deviceId)) {
      this.prepareForActiveStage();
    }
    if (
      !target ||
      !target.windowId ||
      !this.#callbacks.deviceSupportsStagePlugins(target.deviceId) ||
      !this.#canDeviceControl(target.deviceId)
    ) {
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
      const hadSurface = this.#currentSurface !== null;
      await this.#teardownActiveInstance("focus_changed");
      this.#activeOwner = { deviceId: target.deviceId, sessionId: target.sessionId };
      if (hadSurface) {
        this.#emitSurface(target.deviceId, target.sessionId, null, {});
      }
      return;
    }

    const instanceKey = `${descriptor.id}:${target.pid ?? target.windowId}`;
    if (this.#activeInstance && this.#activeInstanceKey === instanceKey) {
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
    this.#activeOwner = { deviceId: target.deviceId, sessionId: target.sessionId };

    const scopedEnv = this.#createScopedPluginEnv(target.deviceId, target.pid);
    const instance = this.#instantiatePlugin(descriptor, scopedEnv);
    if (!instance) {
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
          this.#activeInstanceKey = undefined;
          this.#setCurrentSurface(null, {});
          if (owner && shouldWithdraw) {
            this.#emitSurface(owner.deviceId, owner.sessionId, null, {});
          }
        },
        log: this.#env.log,
      });

      if (!activated) {
        await instance.deactivate("shutdown").catch(() => {});
        if (hadSurface) {
          this.#emitSurface(target.deviceId, target.sessionId, null, {});
        }
        return;
      }

      this.#activeInstance = instance;
      this.#activeInstanceKey = instanceKey;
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
      await instance.deactivate("shutdown").catch(() => {});
      if (hadSurface) {
        this.#emitSurface(target.deviceId, target.sessionId, null, {});
      }
    }
  }

  #queueKey(controlId: string, event: StagePluginActionEvent): string {
    return `${controlId}:${event}`;
  }

  async #flushPendingForControl(controlId: string): Promise<void> {
    const events: ReadonlyArray<"change" | "shuttle" | "imu"> = ["change", "shuttle", "imu"];
    for (const ev of events) {
      const qk = this.#queueKey(controlId, ev);
      const pending = this.#queuedChanges.get(qk);
      this.#clearQueueTimer(qk);
      this.#queuedChanges.delete(qk);
      if (pending !== undefined) {
        await this.#dispatchInvoke(pending);
      }
    }
  }

  #scheduleCoalescedContinuous(next: QueuedContinuousPayload): Promise<void> | void {
    const qk = this.#queueKey(next.controlId, next.event);
    const existing = this.#queuedChanges.get(qk);

    if (
      next.event === "change" &&
      this.#additiveDeltaControlIds.has(next.controlId) &&
      typeof next.value === "number" &&
      existing !== undefined &&
      typeof existing.value === "number"
    ) {
      this.#queuedChanges.set(qk, {
        ...next,
        value: existing.value + next.value,
      });
    } else {
      this.#queuedChanges.set(qk, next);
    }

    if (this.#inFlightKeys.has(qk) || this.#changeTimers.has(qk)) {
      return;
    }

    const lastAt = this.#lastChangeSentAt.get(qk) ?? -Infinity;
    const elapsed = this.#now() - lastAt;
    if (elapsed >= this.#coalesceIntervalMs) {
      return this.#drainQueuedChange(qk);
    }

    const delay = Math.max(1, this.#coalesceIntervalMs - elapsed);
    const timer = setTimeout(() => {
      this.#changeTimers.delete(qk);
      void this.#drainQueuedChange(qk);
    }, delay);
    timer.unref?.();
    this.#changeTimers.set(qk, timer);
  }

  async #drainQueuedChange(qk: string): Promise<void> {
    if (this.#inFlightKeys.has(qk)) return;
    const item = this.#queuedChanges.get(qk);
    if (!item) return;
    this.#queuedChanges.delete(qk);
    this.#lastChangeSentAt.set(qk, this.#now());
    this.#inFlightKeys.add(qk);
    try {
      await this.#dispatchInvoke(item);
    } finally {
      this.#inFlightKeys.delete(qk);
      const nextQueued = this.#queuedChanges.get(qk);
      if (nextQueued !== undefined) {
        this.#queuedChanges.delete(qk);
        this.#scheduleCoalescedContinuous(nextQueued);
      }
    }
  }

  async #dispatchInvoke(input: StagePluginInvokeInput): Promise<void> {
    const instance = this.#activeInstance;
    const owner = this.#activeOwner;
    if (!instance || !owner) return;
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
    this.#activeInstance = undefined;
    this.#activeInstanceKey = undefined;
    this.#setCurrentSurface(null, {});
    if (prev) {
      await prev.deactivate(reason).catch(() => {});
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
    const userDescriptors = this.#loadUserDescriptors(trustedStdioIds, disabledIds);
    const overriddenIds = new Set(userDescriptors.map((d) => d.id));
    const builtinDescriptors: StagePluginDescriptor[] = this.#builtinPlugins
      .filter((def) => !disabledIds.has(def.id) && !overriddenIds.has(def.id))
      .map((def) => ({
        id: def.id,
        match: def.match,
        runtime: { kind: "builtin", definition: def },
        trusted: true,
      }));
    const all = [...userDescriptors, ...builtinDescriptors];
    return all.find((d) => d.trusted && stagePluginMatchesFocus(d.match, target));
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
    } catch {
      // Ignore malformed ledger file.
    }
    return { trustedStdioIds, disabledIds };
  }

  #loadUserDescriptors(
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
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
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
          if (!m || disabledIds.has(m.id)) continue;
          if (m.runtime.kind === "declarative") {
            results.push({
              id: m.id,
              match: m.match,
              runtime: m.runtime,
              trusted: true,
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
              },
              trusted: trustedStdio.has(m.id),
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
      // Ignore unreadable user plugins dir.
    }
    return results;
  }

  #createScopedPluginEnv(
    ownerDeviceId: string,
    pluginTargetPid: number | undefined,
  ): StagePluginEnvironment {
    const rawHelper = this.#env.helper;
    const isTargetForeground = (): boolean => {
      if (pluginTargetPid === undefined) return true;
      const livePid = this.#currentLiveStagePid();
      return livePid === pluginTargetPid;
    };

    const filterPluginInputEvents = (
      events: Parameters<typeof rawHelper.sendInput>[0]["events"],
    ): Parameters<typeof rawHelper.sendInput>[0]["events"] => {
      const canControl = this.#canDeviceControl(ownerDeviceId);
      const foreground = isTargetForeground();
      const filtered: Parameters<typeof rawHelper.sendInput>[0]["events"] = [];
      for (const ev of events) {
        if (ev.kind === "key") {
          const isKeyUp = ev.action === "up";
          if (!canControl) {
            if (isKeyUp) filtered.push(ev);
            continue;
          }
          if (!foreground) {
            if (isKeyUp) {
              filtered.push(ev);
            } else if (
              ev.action === "press" &&
              (ev as { background?: boolean }).background === true &&
              pluginTargetPid !== undefined &&
              pluginTargetPid > 0
            ) {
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
            if (!this.#canDeviceControl(ownerDeviceId) || !isTargetForeground()) {
              return { ok: false, error: "plugin_target_inactive_or_readonly" };
            }
            return orig.call(target, params);
          };
        }
        if (prop === "stageMenuInvoke") {
          const orig = target.stageMenuInvoke;
          if (!orig) return undefined;
          return async (params: NonNullable<Parameters<NonNullable<typeof orig>>[0]>) => {
            if (!this.#canDeviceControl(ownerDeviceId)) {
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
            if (!this.#canDeviceControl(ownerDeviceId)) {
              return { ok: false, action: params.action, error: "plugin_readonly" };
            }
            return orig.call(target, params);
          };
        }
        if (prop === "clipboard") {
          return async (params: Parameters<typeof rawHelper.clipboard>[0]) => {
            if (params.action !== "read" && !this.#canDeviceControl(ownerDeviceId)) {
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
      ...this.#env,
      helper: scopedHelper,
    };
  }

  #instantiatePlugin(
    descriptor: StagePluginDescriptor,
    scopedEnv: StagePluginEnvironment,
  ): StagePluginInstance | undefined {
    if (descriptor.runtime.kind === "builtin") {
      return descriptor.runtime.definition.createInstance(scopedEnv);
    }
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
      );
    }
    return undefined;
  }
}
