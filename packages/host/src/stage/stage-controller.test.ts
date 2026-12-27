import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOST_FEATURE_DESKTOP_STAGE,
  PROTOCOL_VERSION,
  type HostDesktopStageEventMessage,
  type RelayToDeviceMessage,
  type RemoteDesktopDisplay,
  type StageLauncherApp,
  type StageLauncherWindow,
} from "@orbis/protocol";
import { RemoteDesktopManager } from "../remote-desktop-manager.js";
import {
  DESKTOP_HELPER_PACKET_JSON,
  RemoteDesktopHelperClient,
  encodeDesktopHelperPacket,
  type DesktopHelperCallbacks,
  type DesktopHelperClipboardParams,
  type DesktopHelperClipboardResult,
  type DesktopHelperDriver,
  type DesktopHelperInputParams,
  type DesktopHelperProbeResult,
  type DesktopHelperScreenshotParams,
  type DesktopHelperScreenshotResult,
  type DesktopHelperStageConfigureParams,
  type DesktopHelperStageConfigureResult,
  type DesktopHelperStageEvent,
  type DesktopHelperStageLauncherListParams,
  type DesktopHelperStageLauncherListResult,
  type DesktopHelperStageTextCommitParams,
  type DesktopHelperStageTextCommitResult,
  type DesktopHelperStageWindowActionParams,
  type DesktopHelperStageWindowActionResult,
  type DesktopHelperStreamConfigureParams,
  type DesktopHelperStreamStartParams,
  type DesktopHelperStreamStartResult,
  type DesktopHelperWindowsParams,
  type DesktopHelperWindowsResult,
  type SpawnedHelperProcess,
} from "../remote-desktop-helper-client.js";
import { StageController } from "./stage-controller.js";
import { StageLedger } from "./stage-ledger.js";

const SAMPLE_DISPLAY: RemoteDesktopDisplay = {
  id: "display-1",
  name: "Built-in Retina",
  width: 1440,
  height: 900,
  physicalWidth: 2880,
  physicalHeight: 1800,
  scaleFactor: 2,
  originX: 0,
  originY: 0,
  isPrimary: true,
};

class MockStageHelper implements DesktopHelperDriver {
  isRunning = true;
  callbacks: DesktopHelperCallbacks = {};
  stageConfigureCalls: DesktopHelperStageConfigureParams[] = [];
  stageLauncherListCalls: DesktopHelperStageLauncherListParams[] = [];
  stageWindowActionCalls: DesktopHelperStageWindowActionParams[] = [];
  stageTextCommitCalls: DesktopHelperStageTextCommitParams[] = [];
  windowsCalls: DesktopHelperWindowsParams[] = [];

  launcherWindows: StageLauncherWindow[] = [];
  launcherApps: StageLauncherApp[] = [];

  onStageConfigure?: (params: DesktopHelperStageConfigureParams) => Promise<DesktopHelperStageConfigureResult>;
  onStageWindowAction?: (params: DesktopHelperStageWindowActionParams) => Promise<DesktopHelperStageWindowActionResult>;
  onStageTextCommit?: (params: DesktopHelperStageTextCommitParams) => Promise<DesktopHelperStageTextCommitResult>;

  setCallbacks(callbacks: DesktopHelperCallbacks): void {
    this.callbacks = callbacks;
  }

  emitStageEvent(event: DesktopHelperStageEvent): void {
    this.callbacks.onStageEvent?.(event);
  }

  async probe(): Promise<DesktopHelperProbeResult> {
    return {
      displays: [SAMPLE_DISPLAY],
      permissions: { screenRecording: "granted", accessibility: "granted" },
      supportedCodecs: ["h264", "jpeg"],
      capabilities: ["stage_core"],
    };
  }

  async screenshot(_params: DesktopHelperScreenshotParams): Promise<DesktopHelperScreenshotResult> {
    return {
      displayId: SAMPLE_DISPLAY.id,
      mimeType: "image/jpeg",
      dataBase64: Buffer.from("img").toString("base64"),
      width: 100,
      height: 100,
      logicalWidth: 100,
      logicalHeight: 100,
      scaleFactor: 1,
      originX: 0,
      originY: 0,
    };
  }

  async startStream(_params: DesktopHelperStreamStartParams): Promise<DesktopHelperStreamStartResult> {
    return { displayId: SAMPLE_DISPLAY.id, codec: "h264" };
  }

  async configureStream(_params: DesktopHelperStreamConfigureParams): Promise<void> {}
  async stopStream(): Promise<void> {}
  async sendInput(_params: DesktopHelperInputParams): Promise<void> {}
  async clipboard(_params: DesktopHelperClipboardParams): Promise<DesktopHelperClipboardResult> {
    return { text: "" };
  }

  async windows(params: DesktopHelperWindowsParams): Promise<DesktopHelperWindowsResult> {
    this.windowsCalls.push(params);
    return { ok: true, action: params.action };
  }

  async stageConfigure(params: DesktopHelperStageConfigureParams): Promise<DesktopHelperStageConfigureResult> {
    this.stageConfigureCalls.push(params);
    if (this.onStageConfigure) {
      return this.onStageConfigure(params);
    }
    if (params.stageMode === "desktop") {
      return { ok: true, mode: "desktop", backend: "desktop", activeWindowId: null };
    }
    return {
      ok: true,
      mode: "stage",
      backend: "cg_virtual_display",
      displayId: "virtual-stage-1",
      activeWindowId: params.targetWindowId ?? "win-1",
      activePid: 1001,
      activeAppName: "Finder",
      activeBundleId: "com.apple.finder",
      shownArea: { x: 2560, y: 0, width: 390, height: 844 },
      privacyCoverActive: params.privacyCover ?? false,
      originalFrame: { x: 100, y: 100, width: 900, height: 600 },
    };
  }

  async stageMenuList(params: { pid?: number; parentPath?: number[]; query?: string } = {}) {
    return {
      pid: params.pid ?? 1001,
      appName: "Finder",
      ...(params.parentPath ? { parentPath: params.parentPath } : {}),
      items: [
        {
          title: "新建访达窗口",
          menuPath: [1, 0],
          enabled: true,
          hasSubmenu: false,
          shortcut: "⌘N",
          breadcrumb: "文件 › 新建访达窗口",
        },
      ],
    };
  }

  async stageMenuInvoke(params: { pid?: number; menuPath: number[] }) {
    return {
      ok: params.menuPath.length > 0,
      triggeredTitle: "新建访达窗口",
    };
  }

  async stageLauncherList(params: DesktopHelperStageLauncherListParams = {}): Promise<DesktopHelperStageLauncherListResult> {
    this.stageLauncherListCalls.push(params);
    return {
      windows: structuredClone(this.launcherWindows),
      apps: structuredClone(this.launcherApps),
    };
  }

  async stageWindowAction(params: DesktopHelperStageWindowActionParams): Promise<DesktopHelperStageWindowActionResult> {
    this.stageWindowActionCalls.push(params);
    if (this.onStageWindowAction) {
      return this.onStageWindowAction(params);
    }
    if (params.action === "restore") {
      return { ok: true, action: "restore", ...(params.windowId ? { windowId: params.windowId } : {}) };
    }
    if (params.action === "close") {
      return { ok: true, action: "close", ...(params.windowId ? { windowId: params.windowId } : {}) };
    }
    return {
      ok: true,
      action: params.action,
      windowId: params.windowId ?? "win-1",
      pid: params.pid ?? 1001,
      appName: params.appName ?? "Finder",
      ...(params.bundleId ? { bundleId: params.bundleId } : {}),
      displayId: "virtual-stage-1",
      shownArea: { x: 2560, y: 0, width: 390, height: 844 },
      originalFrame: { x: 120, y: 120, width: 800, height: 600 },
    };
  }

  async stageTextCommit(params: DesktopHelperStageTextCommitParams): Promise<DesktopHelperStageTextCommitResult> {
    this.stageTextCommitCalls.push(params);
    if (this.onStageTextCommit) {
      return this.onStageTextCommit(params);
    }
    return {
      ok: true,
      insertedUtf16: params.text.length,
      backspaces: params.backspacesBefore ?? 0,
    };
  }

  async stop(): Promise<void> {
    this.isRunning = false;
  }
}

describe("StageController", () => {
  const tempDirs: string[] = [];

  async function makeLedgerPath(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "orbis-stage-ctrl-"));
    tempDirs.push(dir);
    return join(dir, "stage-ledger.json");
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gates Stage support by platform or stage_core capability and falls back cleanly to desktop", async () => {
    const ledgerPath = await makeLedgerPath();
    const helper = new MockStageHelper();
    const events: HostDesktopStageEventMessage[] = [];
    const statePushes: Array<{ deviceId: string; sessionId: string }> = [];

    const controller = new StageController({
      helper,
      ledgerPath,
      platform: "linux",
      callbacks: {
        sendStageEvent: (_d, ev) => events.push(ev),
        sendDesktopState: (deviceId, sessionId) => statePushes.push({ deviceId, sessionId }),
      },
    });

    expect(controller.isStageSupported()).toBe(false);
    const fallback = await controller.configureStage({
      deviceId: "dev-1",
      sessionId: "orbis-desktop:sess-0001",
      stageMode: "stage",
      viewportPoints: { width: 390, height: 844, scale: 3 },
    });
    expect(fallback.state).toEqual({ mode: "desktop", backend: "desktop", activeWindowId: null });
    expect(fallback.error).toBe("stage_not_supported");
    expect(helper.stageConfigureCalls).toHaveLength(0);

    // Once helper advertises `stage_core`, Stage activates even on non-darwin.
    controller.setHelperCapabilities(["stage_core"]);
    expect(controller.isStageSupported()).toBe(true);
    const active = await controller.configureStage({
      deviceId: "dev-1",
      sessionId: "orbis-desktop:sess-0001",
      stageMode: "stage",
      viewportPoints: { width: 390, height: 844, scale: 3 },
    });
    expect(active.state.mode).toBe("stage");
    expect(active.state.backend).toBe("cg_virtual_display");
    expect(active.state.activeWindowId).toBe("win-1");
    expect(active.displayId).toBe("virtual-stage-1");
    expect(controller.ledger.get("win-1")?.originalFrame).toEqual({ x: 100, y: 100, width: 900, height: 600 });
  });

  it("cancels superseded configureStage and windowAction calls via stageGeneration without overwriting newer state", async () => {
    const ledgerPath = await makeLedgerPath();
    const helper = new MockStageHelper();
    let resolveFirstFocus!: (res: DesktopHelperStageWindowActionResult) => void;

    helper.onStageWindowAction = async (params) => {
      if (params.windowId === "win-slow") {
        return new Promise((resolve) => {
          resolveFirstFocus = resolve;
        });
      }
      return {
        ok: true,
        action: params.action,
        windowId: "win-fast",
        pid: 2002,
        appName: "Safari",
        bundleId: "com.apple.Safari",
        displayId: "virtual-stage-1",
        shownArea: { x: 2560, y: 0, width: 400, height: 800 },
      };
    };

    const statePushes: string[] = [];
    const controller = new StageController({
      helper,
      ledgerPath,
      platform: "darwin",
      callbacks: {
        sendStageEvent: () => {},
        sendDesktopState: () => {
          statePushes.push(controller.getStageStateForSession("dev-1", "orbis-desktop:sess-gen").activeWindowId ?? "null");
        },
      },
    });

    await controller.configureStage({
      deviceId: "dev-1",
      sessionId: "orbis-desktop:sess-gen",
      stageMode: "stage",
      viewportPoints: { width: 390, height: 844, scale: 3 },
    });

    const slowPromise = controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-slow",
      sessionId: "orbis-desktop:sess-gen",
      action: "focus",
      windowId: "win-slow",
      pid: 2001,
    });

    // Wait a tick so slow focus enters helper.
    await vi.waitFor(() => expect(resolveFirstFocus).toBeDefined());

    const fastResult = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-fast",
      sessionId: "orbis-desktop:sess-gen",
      action: "focus",
      windowId: "win-fast",
      pid: 2002,
    });
    expect(fastResult.ok).toBe(true);
    expect(controller.getStageStateForSession("dev-1", "orbis-desktop:sess-gen").activeWindowId).toBe("win-fast");

    // Now the stale slow RPC finishes — must be discarded as superseded.
    resolveFirstFocus({
      ok: true,
      action: "focus",
      windowId: "win-slow",
      pid: 2001,
      appName: "StaleApp",
      shownArea: { x: 0, y: 0, width: 100, height: 100 },
    });
    const slowResult = await slowPromise;
    expect(slowResult.ok).toBe(false);
    expect(slowResult.error).toBe("superseded");
    expect(controller.getStageStateForSession("dev-1", "orbis-desktop:sess-gen").activeWindowId).toBe("win-fast");
    expect(controller.getStageStateForSession("dev-1", "orbis-desktop:sess-gen").activeAppName).toBe("Safari");
    expect(statePushes.at(-1)).toBe("win-fast");
  });

  it("handles OS-pushed stage events (text_focus, layout_updated, focus_changed, window_closed fallback) with zero polling", async () => {
    const ledgerPath = await makeLedgerPath();
    const helper = new MockStageHelper();
    const events: HostDesktopStageEventMessage[] = [];
    const layoutUpdates: Array<{ width: number; height: number }> = [];
    const stateSnapshots: Array<string | null> = [];

    const controller = new StageController({
      helper,
      ledgerPath,
      platform: "darwin",
      callbacks: {
        sendStageEvent: (_d, ev) => events.push(ev),
        sendDesktopState: (d, s) => stateSnapshots.push(controller.getStageStateForSession(d, s).activeWindowId),
        onStageLayoutUpdated: (_d, _s, area) => {
          if (area) layoutUpdates.push({ width: area.width, height: area.height });
        },
      },
    });
    helper.setCallbacks({ onStageEvent: (ev) => controller.handleHelperStageEvent(ev) });

    const sessionId = "orbis-desktop:sess-events";
    await controller.configureStage({
      deviceId: "dev-1",
      sessionId,
      stageMode: "stage",
      targetWindowId: "win-1",
      viewportPoints: { width: 390, height: 844, scale: 3 },
    });

    // Focus a second window so win-1 stays in recent history.
    await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-focus-2",
      sessionId,
      action: "focus",
      windowId: "win-2",
      pid: 1002,
      appName: "Notes",
    });

    // 1. text_focus -> directly forwarded without state push.
    const pushesBeforeText = stateSnapshots.length;
    helper.emitStageEvent({
      eventKind: "text_focus",
      windowId: "win-2",
      pid: 1002,
      focused: true,
      caretNormRect: { x: 100, y: 720, width: 2, height: 24 },
    });
    expect(events.at(-1)).toMatchObject({
      type: "host.desktop.stage.event",
      sessionId,
      eventKind: "text_focus",
      focused: true,
      caretNormRect: { x: 100, y: 720, width: 2, height: 24 },
    });
    expect(stateSnapshots.length).toBe(pushesBeforeText);

    // 2. layout_updated -> updates shownArea, triggers layout callback, forwards event + state.
    helper.emitStageEvent({
      eventKind: "layout_updated",
      windowId: "win-2",
      shownArea: { x: 2560, y: 24, width: 520, height: 900 },
    });
    expect(controller.getShownArea()).toEqual({ x: 2560, y: 24, width: 520, height: 900 });
    expect(layoutUpdates.at(-1)).toEqual({ width: 520, height: 900 });
    expect(events.at(-1)?.eventKind).toBe("layout_updated");

    // 3. focus_changed -> updates active window metadata and pushes state.
    helper.emitStageEvent({
      eventKind: "focus_changed",
      windowId: "win-3",
      pid: 1003,
      appName: "Terminal",
      bundleId: "com.apple.Terminal",
    });
    expect(controller.getStageStateForSession("dev-1", sessionId)).toMatchObject({
      activeWindowId: "win-3",
      activePid: 1003,
      activeAppName: "Terminal",
      activeBundleId: "com.apple.Terminal",
    });

    // 4. window_closed for active win-3 -> restores next recent valid window (win-2).
    helper.emitStageEvent({ eventKind: "window_closed", windowId: "win-3", pid: 1003 });
    await vi.waitFor(() => {
      expect(controller.getStageStateForSession("dev-1", sessionId).activeWindowId).toBe("win-2");
    });

    // 5. Close win-2 and fail focus on win-1 -> falls back cleanly to activeWindowId = null.
    helper.onStageWindowAction = async (params) => ({
      ok: false,
      action: params.action,
      error: "window_not_found",
    });
    helper.emitStageEvent({ eventKind: "window_closed", windowId: "win-2", pid: 1002 });
    await vi.waitFor(() => {
      expect(controller.getStageStateForSession("dev-1", sessionId).activeWindowId).toBeNull();
    });
    expect(stateSnapshots.at(-1)).toBeNull();
  });

  it("handles open_app by focusing existing windows first, or launching + waiting boundedly with cancellation", async () => {
    const ledgerPath = await makeLedgerPath();
    const helper = new MockStageHelper();
    helper.launcherWindows = [
      {
        windowId: "win-safari-1",
        pid: 3001,
        appName: "Safari",
        bundleId: "com.apple.Safari",
        title: "Home",
        bounds: { x: 50, y: 60, width: 1024, height: 768 },
        isFocused: false,
        isMinimized: false,
      },
    ];

    const controller = new StageController({
      helper,
      ledgerPath,
      platform: "darwin",
      openAppTimeoutMs: 500,
      openAppRecheckIntervalMs: 50,
      callbacks: {
        sendStageEvent: () => {},
        sendDesktopState: () => {},
      },
    });
    helper.setCallbacks({ onStageEvent: (ev) => controller.handleHelperStageEvent(ev) });

    const sessionId = "orbis-desktop:sess-openapp";
    await controller.configureStage({
      deviceId: "dev-1",
      sessionId,
      stageMode: "stage",
      viewportPoints: { width: 390, height: 844, scale: 3 },
    });

    // Case A: Existing window matches bundleId -> directly focuses it without launching.
    const existingRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-existing",
      sessionId,
      action: "open_app",
      bundleId: "com.apple.Safari",
      appName: "Safari",
    });
    expect(existingRes).toMatchObject({ ok: true, action: "open_app", windowId: "win-safari-1", pid: 3001 });
    expect(helper.stageWindowActionCalls.at(-1)?.action).toBe("focus");
    expect(controller.ledger.get("win-safari-1")?.originalFrame).toEqual({ x: 50, y: 60, width: 1024, height: 768 });

    // Case B: App has no existing window -> calls open_app, then waits until focus_changed delivers its new window.
    helper.onStageWindowAction = async (params) => {
      if (params.action === "open_app") {
        setTimeout(() => {
          helper.emitStageEvent({
            eventKind: "focus_changed",
            windowId: "win-notes-new",
            pid: 4004,
            appName: "Notes",
            bundleId: "com.apple.Notes",
          });
        }, 25);
        return { ok: true, action: "open_app", pid: 4004 };
      }
      return {
        ok: true,
        action: params.action,
        windowId: params.windowId ?? "win-notes-new",
        pid: params.pid ?? 4004,
        appName: "Notes",
        bundleId: "com.apple.Notes",
        shownArea: { x: 2560, y: 0, width: 390, height: 844 },
      };
    };

    const launchedRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-new",
      sessionId,
      action: "open_app",
      bundleId: "com.apple.Notes",
      appName: "Notes",
    });
    expect(launchedRes).toMatchObject({ ok: true, action: "open_app", windowId: "win-notes-new", pid: 4004 });

    // Case C: Pending open_app wait is cancelled immediately when a newer action arrives.
    helper.onStageWindowAction = async (params) => {
      if (params.action === "open_app") {
        return { ok: true, action: "open_app" }; // never spawns a window
      }
      return {
        ok: true,
        action: params.action,
        windowId: params.windowId ?? "win-safari-1",
        pid: 3001,
        appName: "Safari",
      };
    };
    const hangingOpen = controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-cancel",
      sessionId,
      action: "open_app",
      bundleId: "com.example.NeverOpens",
    });
    await vi.waitFor(() =>
      expect(helper.stageWindowActionCalls.some((c) => c.bundleId === "com.example.NeverOpens")).toBe(true),
    );
    const interrupt = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-interrupt",
      sessionId,
      action: "focus",
      windowId: "win-safari-1",
      pid: 3001,
    });
    expect(interrupt.ok).toBe(true);
    const cancelledRes = await hangingOpen;
    expect(cancelledRes).toMatchObject({ ok: false, action: "open_app", error: "superseded" });
  });

  it("restores frame before closing a staged window, recovers ledger on stop/disconnect/startup, and keeps text.commit non-cancelling", async () => {
    const ledgerPath = await makeLedgerPath();
    const helper = new MockStageHelper();
    const controller = new StageController({
      helper,
      ledgerPath,
      platform: "darwin",
      callbacks: {
        sendStageEvent: () => {},
        sendDesktopState: () => {},
      },
    });
    const sessionId = "orbis-desktop:sess-close";

    await controller.configureStage({
      deviceId: "dev-1",
      sessionId,
      stageMode: "stage",
      targetWindowId: "win-a",
      viewportPoints: { width: 390, height: 844, scale: 3 },
    });
    const genBeforeText = controller.generation;
    const textRes = await controller.handleTextCommit("dev-1", {
      type: "host.desktop.stage.text.commit",
      requestId: "req-text",
      sessionId,
      text: "你好世界",
      backspacesBefore: 2,
    });
    expect(textRes).toMatchObject({ ok: true, insertedUtf16: 4, backspaces: 2 });
    expect(controller.generation).toBe(genBeforeText);

    // Focus a second window, then close it -> restores from ledger before closing.
    await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-b",
      sessionId,
      action: "focus",
      windowId: "win-b",
      pid: 5002,
      appName: "Preview",
    });
    expect(controller.ledger.get("win-b")).toBeDefined();

    const closeRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-close-b",
      sessionId,
      action: "close",
      windowId: "win-b",
      pid: 5002,
    });
    expect(closeRes.ok).toBe(true);
    expect(controller.ledger.get("win-b")).toBeUndefined();
    const actions = helper.stageWindowActionCalls.map((c) => `${c.action}:${c.windowId}`);
    expect(actions.indexOf("restore:win-b")).toBeGreaterThan(-1);
    expect(actions.indexOf("close:win-b")).toBeGreaterThan(actions.indexOf("restore:win-b"));

    // Session stop recovers remaining win-a and calls stage.configure({ stageMode: "desktop" }).
    await controller.handleSessionStopped("dev-1", sessionId);
    expect(controller.ledger.list()).toEqual([]);
    expect(helper.stageConfigureCalls.at(-1)).toEqual({ stageMode: "desktop" });

    // Startup orphan recovery: seed WAL file on disk, construct fresh StageController, verify recovery.
    const orphanLedger = new StageLedger({ filePath: ledgerPath });
    await orphanLedger.recordBeforeStage({
      windowId: "win-orphan",
      pid: 9001,
      appName: "OrphanApp",
      originalFrame: { x: 200, y: 200, width: 700, height: 500 },
      wasMinimized: true,
    });
    const freshHelper = new MockStageHelper();
    // Simulate helper without `restore` in stageWindowAction -> falls back to `windows` move_resize + minimize.
    freshHelper.onStageWindowAction = async (p) => ({ ok: false, action: p.action, error: "unsupported" });
    const freshCtrl = new StageController({
      helper: freshHelper,
      ledgerPath,
      platform: "darwin",
      callbacks: { sendStageEvent: () => {}, sendDesktopState: () => {} },
    });
    await freshCtrl.recoverOrphansOnStartup();
    expect(freshHelper.windowsCalls).toEqual([
      { action: "move_resize", windowId: "win-orphan", pid: 9001, bounds: { x: 200, y: 200, width: 700, height: 500 } },
      { action: "minimize", windowId: "win-orphan", pid: 9001 },
    ]);
    expect(freshHelper.stageConfigureCalls.at(-1)).toEqual({ stageMode: "desktop" });
    expect(freshCtrl.ledger.list()).toEqual([]);

    // Auto-adopted focus_changed from shortcut/menu new-window/link-open persists originalFrame to WAL ledger & notifies layout
    const layoutUpdates: Array<RemoteDesktopStageRect | undefined> = [];
    const autoHelper = new MockStageHelper();
    const autoCtrl = new StageController({
      helper: autoHelper,
      ledgerPath: await makeLedgerPath(),
      platform: "win32",
      callbacks: {
        sendStageEvent: () => {},
        sendDesktopState: () => {},
        onStageLayoutUpdated: (_d, _s, rect) => layoutUpdates.push(rect),
      },
    });
    await autoCtrl.configureStage({
      deviceId: "dev-1",
      sessionId,
      stageMode: "stage",
      viewportPoints: { width: 393, height: 852, scale: 3 },
      targetFps: 120,
    });
    autoCtrl.handleHelperStageEvent({
      eventKind: "focus_changed",
      windowId: "hwnd-spawned-999",
      pid: 777,
      appName: "Notepad",
      bundleId: "C:\\Windows\\System32\\notepad.exe",
      shownArea: { x: 3840, y: 0, width: 1080, height: 2340 },
      originalFrame: { x: 140, y: 120, width: 920, height: 640 },
      wasMinimized: false,
      wasFullScreen: false,
    });
    await vi.waitFor(() =>
      expect(autoCtrl.ledger.get("hwnd-spawned-999")?.originalFrame).toEqual({
        x: 140,
        y: 120,
        width: 920,
        height: 640,
      }),
    );
    expect(layoutUpdates.at(-1)).toEqual({ x: 3840, y: 0, width: 1080, height: 2340 });
    expect(autoCtrl.getStageStateForSession("dev-1", sessionId).activeWindowId).toBe("hwnd-spawned-999");
  });
});

describe("RemoteDesktopHelperClient Stage IPC framing", () => {
  it("routes stage.* RPCs and delivers pushed stage.event JSON packets via onStageEvent", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const receivedCmds: Array<{ id: string; cmd: string; params: Record<string, unknown> }> = [];

    const childEmitter = new EventEmitter();
    const fakeChild: SpawnedHelperProcess = Object.assign(childEmitter, {
      stdin,
      stdout,
      stderr,
      pid: 12345,
      kill: () => {
        childEmitter.emit("close", 0, null);
        return true;
      },
    });

    stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id: string; cmd: string; params: Record<string, unknown> };
        receivedCmds.push(msg);
        let result: Record<string, unknown> = { ok: true };
        if (msg.cmd === "stage.configure") {
          result = {
            ok: true,
            mode: "stage",
            backend: "cg_virtual_display",
            displayId: "vd-1",
            activeWindowId: "win-7",
            activePid: 700,
            activeAppName: "Finder",
            shownArea: { x: 2560, y: 0, width: 390, height: 844 },
          };
        } else if (msg.cmd === "stage.launcher.list") {
          result = {
            windows: [
              {
                windowId: 7,
                pid: 700,
                appName: "Finder",
                title: "Desktop",
                bounds: { x: 10, y: 20, width: 800, height: 600 },
                isFocused: true,
                isMinimized: false,
              },
            ],
            apps: [
              {
                appId: "com.apple.finder",
                appName: "Finder",
                bundleId: "com.apple.finder",
                isRunning: true,
                windowCount: 1,
                dockIndex: 0,
              },
            ],
          };
        } else if (msg.cmd === "stage.window.action") {
          result = { ok: true, windowId: "win-7", pid: 700, appName: "Finder" };
        } else if (msg.cmd === "stage.text.commit") {
          result = { ok: true, insertedUtf16: 5, backspaces: 1 };
        }
        const reply = encodeDesktopHelperPacket(
          DESKTOP_HELPER_PACKET_JSON,
          Buffer.from(JSON.stringify({ id: msg.id, ok: true, result }), "utf8"),
        );
        stdout.write(reply);
      }
    });

    const stageEvents: DesktopHelperStageEvent[] = [];
    const client = new RemoteDesktopHelperClient({
      spawnProcess: () => fakeChild,
      idleTimeoutMs: 60_000,
    });
    client.setCallbacks({ onStageEvent: (ev) => stageEvents.push(ev) });

    const cfg = await client.stageConfigure({
      stageMode: "stage",
      viewportPoints: { width: 390, height: 844, scale: 3 },
    });
    expect(cfg).toMatchObject({ ok: true, mode: "stage", backend: "cg_virtual_display", activeWindowId: "win-7" });

    const list = await client.stageLauncherList({ includeThumbnails: false, knownIconAppIds: ["com.apple.finder"] });
    expect(list.windows).toHaveLength(1);
    expect(list.windows[0]?.windowId).toBe("7");
    expect(list.apps).toHaveLength(1);

    const action = await client.stageWindowAction({ action: "focus", windowId: "win-7", pid: 700 });
    expect(action).toMatchObject({ ok: true, action: "focus", windowId: "win-7" });

    const commit = await client.stageTextCommit({ text: "hello", backspacesBefore: 1 });
    expect(commit).toEqual({ ok: true, insertedUtf16: 5, backspaces: 1 });

    // Simulate helper pushing a `stage.event` JSON packet.
    const pushed = encodeDesktopHelperPacket(
      DESKTOP_HELPER_PACKET_JSON,
      Buffer.from(
        JSON.stringify({
          event: "stage.event",
          eventKind: "text_focus",
          windowId: 7,
          pid: 700,
          focused: true,
          caretNormRect: { x: 200, y: 650, width: 3, height: 22 },
        }),
        "utf8",
      ),
    );
    stdout.write(pushed);
    await vi.waitFor(() => expect(stageEvents).toHaveLength(1));
    expect(stageEvents[0]).toEqual({
      eventKind: "text_focus",
      windowId: "7",
      pid: 700,
      focused: true,
      caretNormRect: { x: 200, y: 650, width: 3, height: 22 },
    });

    await client.stop();
  });
});

describe("RemoteDesktopManager Stage bridge", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("bridges Stage start/configure/input/events for Stage-capable devices and strips Stage for legacy devices", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-stage-mgr-"));
    tempDirs.push(dir);
    const helper = new MockStageHelper();
    const fastInputs: DesktopHelperInputParams[] = [];
    helper.sendInputFast = (params) => {
      fastInputs.push(params);
      return true;
    };
    const startedStreams: DesktopHelperStreamStartParams[] = [];
    const configuredStreams: DesktopHelperStreamConfigureParams[] = [];
    helper.startStream = async (params) => {
      startedStreams.push(params);
      return { displayId: params.displayId ?? SAMPLE_DISPLAY.id, codec: "h264" };
    };
    helper.configureStream = async (params) => {
      configuredStreams.push(params);
    };

    const messages: Array<{ deviceId: string; msg: RelayToDeviceMessage }> = [];
    const stageDevices = new Set<string>(["dev-stage"]);

    const manager = new RemoteDesktopManager({
      stateDir: dir,
      helper,
      platform: "darwin",
      udpOptions: false,
      sendMessage: (deviceId, msg) => messages.push({ deviceId, msg }),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: (deviceId, feature) =>
        feature === HOST_FEATURE_DESKTOP_STAGE && stageDevices.has(deviceId),
    });

    // Legacy client read never gets `stage` field.
    await manager.handleDeviceMessage("dev-legacy", {
      type: "host.desktop.state.read",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "legacy-read",
    });
    const legacyState = messages.find((m) => m.deviceId === "dev-legacy" && m.msg.type === "host.desktop.state");
    expect(legacyState?.msg).toBeDefined();
    expect("stage" in (legacyState!.msg as Record<string, unknown>)).toBe(false);

    // Stage-capable client starts directly in stage mode.
    const sessionId = "orbis-desktop:stage-bridge-01";
    await manager.handleDeviceMessage("dev-stage", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "stage-start",
      sessionId,
      quality: "auto",
      controlEnabled: true,
      stageMode: "stage",
      viewportPoints: { width: 390, height: 844, scale: 3 },
      targetWindowId: "win-1",
    });

    expect(startedStreams[0]?.displayId).toBe("virtual-stage-1");
    const stageStartState = messages.find(
      (m) => m.deviceId === "dev-stage" && m.msg.type === "host.desktop.state" && m.msg.requestId === "stage-start",
    );
    expect(stageStartState?.msg).toMatchObject({
      type: "host.desktop.state",
      activeDisplayId: "virtual-stage-1",
      stage: {
        mode: "stage",
        backend: "cg_virtual_display",
        activeWindowId: "win-1",
        shownArea: { x: 2560, y: 0, width: 390, height: 844 },
      },
    });

    // Input in Stage mode maps normX/normY against shownArea and uses sendInputFast.
    await manager.handleDeviceMessage("dev-stage", {
      type: "host.desktop.input",
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      events: [{ kind: "mouse", action: "click", button: "left", normX: 500, normY: 500 }],
    });
    expect(fastInputs).toHaveLength(1);
    expect(fastInputs[0]?.displayId).toBe("virtual-stage-1");
    expect(fastInputs[0]?.events[0]).toMatchObject({
      kind: "mouse",
      action: "click",
      displayId: "virtual-stage-1",
      x: 2755,
      y: 422,
    });

    // Stage text commit routes cleanly.
    await manager.handleDeviceMessage("dev-stage", {
      type: "host.desktop.stage.text.commit",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "stage-commit",
      sessionId,
      text: "abc",
      backspacesBefore: 1,
    });
    expect(messages.at(-1)?.msg).toMatchObject({
      type: "host.desktop.stage.text.commit.result",
      requestId: "stage-commit",
      ok: true,
      insertedUtf16: 3,
      backspaces: 1,
    });

    // Helper stage event forwards to Stage-capable client.
    helper.emitStageEvent({
      eventKind: "text_focus",
      windowId: "win-1",
      focused: true,
      caretNormRect: { x: 100, y: 600, width: 2, height: 20 },
    });
    expect(messages.at(-1)?.msg).toMatchObject({
      type: "host.desktop.stage.event",
      sessionId,
      eventKind: "text_focus",
      focused: true,
    });

    // Toggling privacyCover preserves activeWindowId and updates state; break-glass resets it.
    await manager.handleDeviceMessage("dev-stage", {
      type: "host.desktop.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "privacy-on",
      sessionId,
      privacyCover: true,
    });
    expect(helper.stageConfigureCalls.at(-1)).toMatchObject({
      stageMode: "stage",
      targetWindowId: "win-1",
      privacyCover: true,
    });
    const privacyOnState = messages.find(
      (m) => m.deviceId === "dev-stage" && m.msg.type === "host.desktop.state" && m.msg.requestId === "privacy-on",
    );
    expect(privacyOnState?.msg).toMatchObject({
      type: "host.desktop.state",
      stage: {
        mode: "stage",
        activeWindowId: "win-1",
        privacyCoverActive: true,
      },
    });

    helper.emitStageEvent({
      eventKind: "privacy_cover_changed",
      privacyCoverActive: false,
    });
    expect(
      messages.some(
        (m) =>
          m.msg.type === "host.desktop.stage.event" &&
          m.msg.eventKind === "privacy_cover_changed" &&
          m.msg.privacyCoverActive === false,
      ),
    ).toBe(true);

    // Native AXMenuBar list & invoke route cleanly for Stage-capable devices.
    await manager.handleDeviceMessage("dev-stage", {
      type: "host.desktop.stage.menu.list",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "menu-list-1",
      sessionId,
      parentPath: [1],
    });
    expect(messages.at(-1)?.msg).toMatchObject({
      type: "host.desktop.stage.menu.state",
      requestId: "menu-list-1",
      appName: "Finder",
      parentPath: [1],
      items: [expect.objectContaining({ title: "新建访达窗口", shortcut: "⌘N" })],
    });

    await manager.handleDeviceMessage("dev-stage", {
      type: "host.desktop.stage.menu.invoke",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "menu-invoke-1",
      sessionId,
      menuPath: [1, 0],
    });
    expect(messages.at(-1)?.msg).toMatchObject({
      type: "host.desktop.stage.menu.invoke.result",
      requestId: "menu-invoke-1",
      ok: true,
      triggeredTitle: "新建访达窗口",
    });

    // Switching back to desktop restores physical displayId and clears Stage.
    await manager.handleDeviceMessage("dev-stage", {
      type: "host.desktop.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "to-desktop",
      sessionId,
      stageMode: "desktop",
    });
    expect(configuredStreams.at(-1)?.displayId).toBe(SAMPLE_DISPLAY.id);
    const desktopState = messages.find(
      (m) => m.deviceId === "dev-stage" && m.msg.type === "host.desktop.state" && m.msg.requestId === "to-desktop",
    );
    expect(desktopState?.msg).toMatchObject({
      type: "host.desktop.state",
      activeDisplayId: SAMPLE_DISPLAY.id,
      stage: {
        mode: "desktop",
        backend: "desktop",
        activeWindowId: null,
      },
    });

    await manager.close();
  });

  it("supports ADR-0141 Windows Super-Stage win_idd_virtual_display, 120Hz metadata, and crash-safe vertical snap split", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "orbis-win-stage-"));
    const ledgerPath = join(tmpDir, "stage-ledger.json");
    const restoredIds: string[] = [];
    const sentStates: RemoteDesktopStageState[] = [];

    const winHelper: DesktopHelperDriver = {
      setCallbacks() {},
      async probe() {
        return {
          displays: [SAMPLE_DISPLAY],
          permissions: { screenRecording: "granted", accessibility: "granted" },
          supportedCodecs: ["h264"],
          capabilities: ["stage_core", "win_idd_super_stage"],
        };
      },
      async screenshot() {
        throw new Error("unused");
      },
      async startStream() {
        return { displayId: "display-idd-1", codec: "h264", width: 1178, height: 2400 };
      },
      async configureStream() {},
      async stopStream() {},
      async sendInput() {},
      async clipboard() {
        return {};
      },
      async close() {},
      async stageConfigure(params) {
        if (params.stageMode === "desktop") {
          return { ok: true, mode: "desktop", backend: "desktop", activeWindowId: null };
        }
        return {
          ok: true,
          mode: "stage",
          backend: "win_idd_virtual_display",
          displayId: "display-idd-1",
          activeWindowId: "hwnd-101",
          activePid: 4100,
          activeAppName: "Code",
          dpiScalePercent: 225,
          refreshRate: params.targetFps ?? 120,
          nativeTouch: true,
          shownArea: { x: 3840, y: 0, width: 1178, height: 2400 },
          originalFrame: { x: 100, y: 120, width: 1400, height: 900 },
          wasMinimized: false,
        };
      },
      async stageWindowAction(params) {
        if (params.action === "restore") {
          if (params.windowId) restoredIds.push(params.windowId);
          return { ok: true, action: "restore", windowId: params.windowId };
        }
        if (params.action === "snap_secondary") {
          return {
            ok: true,
            action: "snap_secondary",
            backend: "win_idd_virtual_display",
            secondaryWindowId: params.windowId ?? "hwnd-202",
            secondaryPid: params.pid ?? 5200,
            secondaryAppName: params.appName ?? "WindowsTerminal",
            splitRatio: params.splitRatio ?? 0.5,
            originalFrame: { x: 240, y: 200, width: 1100, height: 700 },
            shownArea: { x: 3840, y: 0, width: 1178, height: 2400 },
          };
        }
        if (params.action === "unsnap_secondary") {
          return {
            ok: true,
            action: "unsnap_secondary",
            backend: "win_idd_virtual_display",
            secondaryWindowId: null,
            shownArea: { x: 3840, y: 0, width: 1178, height: 2400 },
          };
        }
        return {
          ok: true,
          action: params.action,
          windowId: params.windowId ?? "hwnd-303",
          pid: params.pid ?? 6300,
          appName: params.appName ?? "Explorer",
          displayId: "display-idd-1",
          shownArea: { x: 3840, y: 0, width: 1178, height: 2400 },
          originalFrame: { x: 80, y: 80, width: 1200, height: 800 },
        };
      },
    };

    const ctrl = new StageController({
      helper: winHelper,
      ledgerPath,
      platform: "win32",
      callbacks: {
        sendStageEvent() {},
        sendDesktopState(devId, sessId) {
          sentStates.push(ctrl.getStageStateForSession(devId, sessId));
        },
      },
    });

    expect(ctrl.isStageSupported()).toBe(true);
    const configured = await ctrl.configureStage({
      deviceId: "dev-win",
      sessionId: "orbis-desktop:win-stage-session-01",
      stageMode: "stage",
      viewportPoints: { width: 393, height: 800, scale: 3 },
      targetFps: 120,
    });
    expect(configured.state).toMatchObject({
      mode: "stage",
      backend: "win_idd_virtual_display",
      activeWindowId: "hwnd-101",
      dpiScalePercent: 225,
      refreshRate: 120,
      nativeTouch: true,
    });
    expect(ctrl.getStageRefreshHz()).toBe(120);

    // Focus switch preserves win_idd_virtual_display even when helper omits `backend` on action result.
    const focused = await ctrl.handleWindowAction("dev-win", {
      type: "host.desktop.stage.window.action",
      requestId: "win-focus-1",
      sessionId: "orbis-desktop:win-stage-session-01",
      action: "focus",
      windowId: "hwnd-303",
      pid: 6300,
      appName: "Explorer",
    });
    expect(focused.ok).toBe(true);
    expect(ctrl.getStageStateForSession("dev-win", "orbis-desktop:win-stage-session-01").backend).toBe(
      "win_idd_virtual_display",
    );

    // Vertical snap split records secondary window in WAL and exposes split state.
    const snapped = await ctrl.handleWindowAction("dev-win", {
      type: "host.desktop.stage.window.action",
      requestId: "win-snap-1",
      sessionId: "orbis-desktop:win-stage-session-01",
      action: "snap_secondary",
      windowId: "hwnd-202",
      pid: 5200,
      appName: "WindowsTerminal",
      splitRatio: 0.45,
    });
    expect(snapped.ok).toBe(true);
    expect(ctrl.getStageStateForSession("dev-win", "orbis-desktop:win-stage-session-01")).toMatchObject({
      backend: "win_idd_virtual_display",
      activeWindowId: "hwnd-303",
      secondaryWindowId: "hwnd-202",
      secondaryAppName: "WindowsTerminal",
      splitRatio: 0.45,
    });

    // Stopping session restores all staged primary + snapped secondary windows cleanly from WAL.
    await ctrl.handleSessionStopped("dev-win", "orbis-desktop:win-stage-session-01");
    expect(restoredIds).toEqual(expect.arrayContaining(["hwnd-101", "hwnd-303", "hwnd-202"]));
    expect(ctrl.ledger.list()).toHaveLength(0);
    await rm(tmpDir, { recursive: true, force: true });
  });
});
