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
  type RemoteDesktopStageRect,
  type RemoteDesktopStageState,
  type StageLauncherApp,
  type StageLauncherWindow,
} from "@orbis/protocol";
import { RemoteDesktopManager } from "../remote-desktop-manager.js";
import {
  DESKTOP_HELPER_PACKET_FRAME,
  DESKTOP_HELPER_PACKET_JSON,
  DesktopHelperPacketParser,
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
  displays: RemoteDesktopDisplay[] = [SAMPLE_DISPLAY];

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
      displays: this.displays,
      permissions: { screenRecording: "granted", accessibility: "granted" },
      supportedCodecs: ["h264", "jpeg"],
      capabilities: ["stage_core"],
    };
  }

  async screenshot(params: DesktopHelperScreenshotParams): Promise<DesktopHelperScreenshotResult> {
    void params;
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

  async startStream(params: DesktopHelperStreamStartParams): Promise<DesktopHelperStreamStartResult> {
    void params;
    return { displayId: SAMPLE_DISPLAY.id, codec: "h264" };
  }

  async configureStream(params: DesktopHelperStreamConfigureParams): Promise<void> {
    void params;
  }
  async stopStream(): Promise<void> {}
  async sendInput(params: DesktopHelperInputParams): Promise<void> {
    void params;
  }
  async clipboard(params: DesktopHelperClipboardParams): Promise<DesktopHelperClipboardResult> {
    void params;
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
      return {
        ok: true,
        mode: "desktop",
        backend: "desktop",
        activeWindowId: null,
        privacyCoverActive: params.privacyCover ?? false,
      };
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
    if (params.action === "close" || params.action === "quit_app") {
      return {
        ok: true,
        action: params.action,
        ...(params.windowId ? { windowId: params.windowId } : {}),
        ...(params.pid ? { pid: params.pid } : {}),
      };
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
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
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

    // 1. text_focus -> directly forwarded without state push (including ADR-0147 tap settlement & secure fields).
    const pushesBeforeText = stateSnapshots.length;
    helper.emitStageEvent({
      eventKind: "text_focus",
      windowId: "win-2",
      pid: 1002,
      focused: true,
      caretNormRect: { x: 100, y: 720, width: 2, height: 24 },
      secure: true,
      tapTriggered: true,
      tapHitEditable: true,
    });
    expect(events.at(-1)).toMatchObject({
      type: "host.desktop.stage.event",
      sessionId,
      eventKind: "text_focus",
      focused: true,
      caretNormRect: { x: 100, y: 720, width: 2, height: 24 },
      secure: true,
      tapTriggered: true,
      tapHitEditable: true,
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

    // Case A2: Another vendor's open window sharing the same display name ("Gemini") with a distinct
    // macOS bundleId must NOT hijack an explicit `open_app` request for `com.google.GeminiMacOS`.
    helper.launcherWindows.push({
      windowId: "win-other-gemini",
      pid: 3399,
      appName: "Gemini",
      bundleId: "com.othervendor.Gemini",
      title: "Duplicate Finder",
      bounds: { x: 80, y: 80, width: 900, height: 640 },
      isFocused: false,
      isMinimized: false,
    });
    helper.onStageWindowAction = async (params) => ({
      ok: true,
      action: params.action,
      windowId: params.action === "open_app" ? "win-google-gemini" : (params.windowId ?? "win-other-gemini"),
      pid: params.action === "open_app" ? 5501 : (params.pid ?? 3399),
      appName: "Gemini",
      bundleId: params.bundleId ?? "com.google.GeminiMacOS",
      shownArea: { x: 2560, y: 0, width: 390, height: 844 },
      originalFrame: { x: 100, y: 100, width: 1000, height: 700 },
    });
    const distinctBundleRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-distinct-gemini",
      sessionId,
      action: "open_app",
      bundleId: "com.google.GeminiMacOS",
      appName: "Gemini",
    });
    expect(distinctBundleRes).toMatchObject({
      ok: true,
      action: "open_app",
      windowId: "win-google-gemini",
      pid: 5501,
    });
    expect(helper.stageWindowActionCalls.at(-1)?.action).toBe("open_app");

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

    // Case D: Passive `configureStage` viewport update during an in-flight `open_app` does NOT cancel `open_app`,
    // and reconciles the updated viewport onto the newly staged window as soon as `open_app` completes.
    let resolveGeminiLaunch!: (res: DesktopHelperStageWindowActionResult) => void;
    helper.onStageWindowAction = async (params) => {
      if (params.action === "open_app" && params.bundleId === "com.google.GeminiMacOS") {
        return new Promise((resolve) => {
          resolveGeminiLaunch = resolve;
        });
      }
      return {
        ok: true,
        action: params.action,
        windowId: params.windowId ?? "win-gemini-1",
        pid: params.pid ?? 5500,
        appName: "Gemini",
        bundleId: "com.google.GeminiMacOS",
        shownArea: { x: 1920, y: 30, width: 390, height: 844 },
      };
    };
    helper.onStageConfigure = async (params) => ({
      ok: true,
      mode: "stage",
      backend: "cg_virtual_display",
      displayId: params.viewportPoints?.width === 412 ? "virtual-stage-2" : "virtual-stage-1",
      activeWindowId: params.targetWindowId ?? "win-gemini-1",
      activePid: params.targetPid ?? 5500,
      activeAppName: "Gemini",
      activeBundleId: "com.google.GeminiMacOS",
      shownArea: {
        x: 1920,
        y: 30,
        width: params.viewportPoints?.width ?? 392,
        height: params.viewportPoints?.height ?? 847,
      },
      privacyCoverActive: params.privacyCover ?? false,
    });

    const geminiOpenPromise = controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-gemini",
      sessionId,
      action: "open_app",
      bundleId: "com.google.GeminiMacOS",
      appName: "Gemini",
    });
    // Fire passive viewport update #1 on the exact same synchronous tick (before `ensureLoaded()` microtask resolves)!
    const genDuringOpen = controller.generation;
    const passiveCfgPromise1 = controller.configureStage({
      deviceId: "dev-1",
      sessionId,
      stageMode: "stage",
      viewportPoints: { width: 392, height: 847, scale: 2.75 },
    });
    await vi.waitFor(() => expect(resolveGeminiLaunch).toBeDefined());
    const passiveCfg1 = await passiveCfgPromise1;
    expect(passiveCfg1.superseded).toBeUndefined();
    expect(controller.generation).toBe(genDuringOpen);
    // `open_app` already picked up 392x847 before entering helper!
    expect(helper.stageWindowActionCalls.at(-1)?.viewportPoints).toEqual({
      width: 392,
      height: 847,
      scale: 2.75,
    });

    // Fire passive viewport update #2 WHILE `open_app` is waiting inside the native helper ->
    // must still not cancel `open_app`, and must reconcile to 412x892 upon `open_app` completion.
    const passiveCfg2 = await controller.configureStage({
      deviceId: "dev-1",
      sessionId,
      stageMode: "stage",
      viewportPoints: { width: 412, height: 892, scale: 2.75 },
    });
    expect(passiveCfg2.superseded).toBeUndefined();
    expect(controller.generation).toBe(genDuringOpen);

    resolveGeminiLaunch({
      ok: true,
      action: "open_app",
      windowId: "win-gemini-1",
      pid: 5500,
      appName: "Gemini",
      bundleId: "com.google.GeminiMacOS",
      displayId: "virtual-stage-1",
      shownArea: { x: 1920, y: 30, width: 392, height: 847 },
      originalFrame: { x: 560, y: 180, width: 800, height: 720 },
    });
    const geminiOpenRes = await geminiOpenPromise;
    expect(geminiOpenRes).toMatchObject({
      ok: true,
      action: "open_app",
      windowId: "win-gemini-1",
      pid: 5500,
    });
    expect(controller.getShownArea()).toEqual({ x: 1920, y: 30, width: 412, height: 892 });
    expect(controller.getVirtualDisplayId()).toBe("virtual-stage-2");
    expect(helper.stageConfigureCalls.at(-1)).toMatchObject({
      stageMode: "stage",
      targetWindowId: "win-gemini-1",
      targetPid: 5500,
      viewportPoints: { width: 412, height: 892, scale: 2.75 },
    });

    // Case E: Windows close-to-tray background app (e.g. logged-in NTQQ `QQ.exe` with 0 visible windows)
    // woken in-place by native helper `open_app` returning `windowId` + `originalFrame` + `backend` immediately.
    helper.launcherWindows = [];
    helper.onStageWindowAction = async (params) => {
      if (params.action === "open_app" && params.appName === "QQ") {
        return {
          ok: true,
          action: "open_app",
          backend: "win_idd_virtual_display",
          windowId: "3866974",
          pid: 27728,
          appName: "QQ",
          bundleId: "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
          displayId: "DISPLAY845",
          dpiScalePercent: 175,
          refreshRate: 120,
          nativeTouch: true,
          shownArea: { x: 2816, y: 1696, width: 1180, height: 2556 },
          originalFrame: { x: 880, y: 396, width: 800, height: 600 },
          wasMinimized: false,
          wasFullScreen: false,
        };
      }
      return { ok: true, action: params.action };
    };
    const qqOpenRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-qq-tray",
      sessionId,
      action: "open_app",
      bundleId: "C:/Program Files/Tencent/QQNT/QQ.exe",
      appId: "C:\\Program Files\\Tencent\\QQNT\\QQ.exe",
      appName: "QQ",
    });
    expect(qqOpenRes).toMatchObject({
      ok: true,
      action: "open_app",
      windowId: "3866974",
      pid: 27728,
    });
    expect(controller.ledger.get("3866974")).toMatchObject({
      windowId: "3866974",
      pid: 27728,
      appName: "QQ",
      originalFrame: { x: 880, y: 396, width: 800, height: 600 },
    });
    expect(controller.getStageStateForSession("dev-1", sessionId)).toMatchObject({
      mode: "stage",
      backend: "win_idd_virtual_display",
      activeWindowId: "3866974",
      activePid: 27728,
      activeAppName: "QQ",
      dpiScalePercent: 175,
      refreshRate: 120,
      nativeTouch: true,
    });

    // Case F: Windows MSIX `shell:AppsFolder\<Family>!<AppId>`, `ms-settings:`, and `*-launcher.exe` stubs
    // reconcile immediately when the spawned process reports its real WindowsApps / sibling `.exe`, while
    // disjoint multi-version installations (e.g. Unity 2022 vs running Unity 6000) never cross-hijack.
    let unity2022LaunchCount = 0;
    helper.launcherWindows = [
      {
        windowId: "win-unity-6000",
        pid: 6001,
        appName: "Unity",
        bundleId: "D:\\Unity\\Hub\\Editor\\6000.7.1f1\\Editor\\Unity.exe",
        title: "MyVRProject - Unity 6000",
        bounds: { x: 100, y: 100, width: 1280, height: 800 },
        isFocused: false,
        isMinimized: false,
      },
    ];
    const openAppResult = (params: { bundleId?: string | undefined; appName?: string | undefined }) => ({
      ok: true as const,
      action: "open_app" as const,
      ...(params.bundleId !== undefined ? { bundleId: params.bundleId } : {}),
      ...(params.appName !== undefined ? { appName: params.appName } : {}),
    });
    const fallbackActionResult = <A extends string>(params: {
      action: A;
      windowId?: string | undefined;
      pid?: number | undefined;
    }) => ({
      ok: true as const,
      action: params.action,
      ...(params.windowId !== undefined ? { windowId: params.windowId } : {}),
      ...(params.pid !== undefined ? { pid: params.pid } : {}),
    });
    helper.onStageWindowAction = async (params) => {
      if (params.action === "open_app" && params.appId?.includes("2022.3.62f1")) {
        unity2022LaunchCount += 1;
        setTimeout(() => {
          helper.emitStageEvent({
            eventKind: "focus_changed",
            windowId: "win-unity-2022",
            pid: 2022,
            appName: "Unity",
            bundleId: "D:\\Unity\\Hub\\Editor\\2022.3.62f1\\Editor\\Unity.exe",
            originalFrame: { x: 120, y: 120, width: 1200, height: 760 },
          });
        }, 10);
        return openAppResult(params);
      }
      if (params.action === "open_app" && params.appId?.startsWith("shell:AppsFolder\\Microsoft.WindowsNotepad_")) {
        setTimeout(() => {
          helper.emitStageEvent({
            eventKind: "focus_changed",
            windowId: "win-msix-notepad",
            pid: 7100,
            appName: "Notepad",
            bundleId: "C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad_11.2609.11.0_x64__8wekyb3d8bbwe\\Notepad\\Notepad.exe",
            originalFrame: { x: 200, y: 200, width: 900, height: 640 },
          });
        }, 10);
        return openAppResult(params);
      }
      if (params.action === "open_app" && params.appId === "D:\\Blender\\blender-launcher.exe") {
        setTimeout(() => {
          helper.emitStageEvent({
            eventKind: "focus_changed",
            windowId: "win-blender-main",
            pid: 8200,
            appName: "blender",
            bundleId: "D:\\Blender\\blender.exe",
            originalFrame: { x: 80, y: 80, width: 1440, height: 900 },
          });
        }, 10);
        return openAppResult(params);
      }
      return fallbackActionResult(params);
    };

    const unity2022Res = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-unity-2022",
      sessionId,
      action: "open_app",
      bundleId: "D:\\Unity\\Hub\\Editor\\2022.3.62f1\\Editor\\Unity.exe",
      appId: "D:\\Unity\\Hub\\Editor\\2022.3.62f1\\Editor\\Unity.exe",
      appName: "Unity",
    });
    expect(unity2022LaunchCount).toBe(1);
    expect(unity2022Res).toMatchObject({ ok: true, action: "open_app", windowId: "win-unity-2022", pid: 2022 });

    const notepadRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-msix-notepad",
      sessionId,
      action: "open_app",
      bundleId: "shell:AppsFolder\\Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
      appId: "shell:AppsFolder\\Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
      appName: "记事本",
    });
    expect(notepadRes).toMatchObject({ ok: true, action: "open_app", windowId: "win-msix-notepad", pid: 7100 });

    const blenderRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-blender-stub",
      sessionId,
      action: "open_app",
      bundleId: "D:\\Blender\\blender-launcher.exe",
      appId: "D:\\Blender\\blender-launcher.exe",
      appName: "Blender 4.3",
    });
    expect(blenderRes).toMatchObject({ ok: true, action: "open_app", windowId: "win-blender-main", pid: 8200 });

    // `.lnk` with arguments (e.g. IDLE 3.12 while IDLE 3.11 is ALREADY open!), `bin\` multi-version
    // apps (IntelliJ IDEA 2025.1 vs running 2024.3), multi-app MSIX packages (`邮件` vs `日历` sharing
    // `HxOutlook.exe`), and `steam://rungameid/*` (`SteamVR` -> `vrmonitor.exe`).
    let idea2025Launches = 0;
    let calendarLaunches = 0;
    helper.launcherWindows = [
      {
        windowId: "win-idle-311-existing",
        pid: 9011,
        appName: "pythonw",
        bundleId: "C:\\Users\\demo\\AppData\\Local\\Programs\\Python\\Python311\\pythonw.exe",
        title: "IDLE Shell 3.11.9",
        bounds: { x: 100, y: 100, width: 800, height: 600 },
        isFocused: false,
        isMinimized: false,
      },
      {
        windowId: "win-idea-2024",
        pid: 9301,
        appName: "idea64",
        bundleId: "C:\\Program Files\\JetBrains\\IntelliJ IDEA 2024.3\\bin\\idea64.exe",
        title: "orbis - IntelliJ IDEA 2024.3",
        bounds: { x: 120, y: 120, width: 1400, height: 900 },
        isFocused: false,
        isMinimized: false,
      },
      {
        windowId: "win-msix-mail",
        pid: 9401,
        appName: "邮件",
        bundleId: "C:\\Program Files\\WindowsApps\\microsoft.windowscommunicationsapps_16005.14326_x64__8wekyb3d8bbwe\\HxOutlook.exe",
        title: "收件箱 - 邮件",
        bounds: { x: 160, y: 160, width: 1100, height: 760 },
        isFocused: true,
        isMinimized: false,
      },
    ];
    helper.onStageWindowAction = async (params) => {
      if (params.action === "open_app" && params.appId?.endsWith("IDLE (Python 3.12 64-bit).lnk")) {
        // Spawn IDLE 3.12 AFTER the initial recheck interval so pre-existing IDLE 3.11 is tested first!
        setTimeout(() => {
          helper.launcherWindows = [
            ...helper.launcherWindows,
            {
              windowId: "win-python-idle-312",
              pid: 9100,
              appName: "pythonw",
              bundleId: "C:\\Users\\demo\\AppData\\Local\\Programs\\Python\\Python312\\pythonw.exe",
              title: "IDLE Shell 3.12.10",
              bounds: { x: 140, y: 140, width: 860, height: 620 },
              isFocused: true,
              isMinimized: false,
            },
          ];
        }, 65);
        return openAppResult(params);
      }
      if (params.action === "open_app" && params.appId?.includes("IntelliJ IDEA 2025.1")) {
        idea2025Launches += 1;
        setTimeout(() => {
          helper.emitStageEvent({
            eventKind: "focus_changed",
            windowId: "win-idea-2025",
            pid: 9302,
            appName: "idea64",
            bundleId: "C:\\Program Files\\JetBrains\\IntelliJ IDEA 2025.1\\bin\\idea64.exe",
            originalFrame: { x: 130, y: 130, width: 1400, height: 900 },
          });
        }, 10);
        return openAppResult(params);
      }
      if (params.action === "open_app" && params.appId?.endsWith("!microsoft.windowslive.calendar")) {
        calendarLaunches += 1;
        const calBundleId =
          "shell:AppsFolder\\microsoft.windowscommunicationsapps_8wekyb3d8bbwe!microsoft.windowslive.calendar";
        const calWin: StageLauncherWindow = {
          windowId: "win-msix-calendar",
          pid: 9402,
          appName: "日历",
          bundleId: calBundleId,
          title: "日历",
          bounds: { x: 180, y: 180, width: 1100, height: 760 },
          isFocused: false,
          isMinimized: false,
        };
        helper.launcherWindows = [...helper.launcherWindows, calWin];
        setTimeout(() => {
          helper.emitStageEvent({
            eventKind: "focus_changed",
            windowId: "win-msix-calendar",
            pid: 9402,
            appName: "日历",
            bundleId: calBundleId,
            originalFrame: calWin.bounds,
          });
        }, 10);
        return openAppResult(params);
      }
      if (params.action === "quit_app" && params.appId?.endsWith("!microsoft.windowslive.calendar")) {
        return {
          ok: true,
          action: "quit_app",
          pid: 9402,
          appName: "日历",
          bundleId: "shell:AppsFolder\\microsoft.windowscommunicationsapps_8wekyb3d8bbwe!microsoft.windowslive.calendar",
        };
      }
      if (params.action === "open_app" && params.appId === "steam://rungameid/250820") {
        setTimeout(() => {
          helper.emitStageEvent({
            eventKind: "focus_changed",
            windowId: "win-steamvr-monitor",
            pid: 9200,
            appName: "vrmonitor",
            bundleId: "D:\\Steam\\steamapps\\common\\SteamVR\\bin\\win64\\vrmonitor.exe",
            originalFrame: { x: 300, y: 300, width: 420, height: 220 },
          });
        }, 10);
        return openAppResult(params);
      }
      return fallbackActionResult(params);
    };

    const idleRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-idle-lnk",
      sessionId,
      action: "open_app",
      bundleId: "C:\\Users\\demo\\Start Menu\\Programs\\Python 3.12\\IDLE (Python 3.12 64-bit).lnk",
      appId: "C:\\Users\\demo\\Start Menu\\Programs\\Python 3.12\\IDLE (Python 3.12 64-bit).lnk",
      appName: "IDLE (Python 3.12 64-bit)",
    });
    expect(idleRes).toMatchObject({ ok: true, action: "open_app", windowId: "win-python-idle-312", pid: 9100 });

    const idea2025Res = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-idea-2025",
      sessionId,
      action: "open_app",
      bundleId: "C:\\Program Files\\JetBrains\\IntelliJ IDEA 2025.1\\bin\\idea64.exe",
      appId: "C:\\Program Files\\JetBrains\\IntelliJ IDEA 2025.1\\bin\\idea64.exe",
      appName: "IntelliJ IDEA 2025.1",
    });
    expect(idea2025Launches).toBe(1);
    expect(idea2025Res).toMatchObject({ ok: true, action: "open_app", windowId: "win-idea-2025", pid: 9302 });

    // Multi-app MSIX: Mail is running & focused, opening Calendar launches Calendar instead of focusing Mail
    const calOpenRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-msix-calendar",
      sessionId,
      action: "open_app",
      bundleId: "shell:AppsFolder\\microsoft.windowscommunicationsapps_8wekyb3d8bbwe!microsoft.windowslive.calendar",
      appId: "shell:AppsFolder\\microsoft.windowscommunicationsapps_8wekyb3d8bbwe!microsoft.windowslive.calendar",
      appName: "日历",
    });
    expect(calendarLaunches).toBe(1);
    expect(calOpenRes).toMatchObject({ ok: true, action: "open_app", windowId: "win-msix-calendar", pid: 9402 });

    // Stage Mail first so BOTH Mail and Calendar exist in Ledger, then focus Calendar by PID while Mail is focused,
    // and finally quit Calendar -> Mail's Ledger entry MUST remain untouched!
    await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-focus-msix-mail",
      sessionId,
      action: "open_app",
      pid: 9401,
      bundleId: "shell:AppsFolder\\microsoft.windowscommunicationsapps_8wekyb3d8bbwe!microsoft.windowslive.mail",
      appId: "shell:AppsFolder\\microsoft.windowscommunicationsapps_8wekyb3d8bbwe!microsoft.windowslive.mail",
      appName: "邮件",
    });
    const calRefocusByPid = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-refocus-msix-cal-by-pid",
      sessionId,
      action: "open_app",
      pid: 9402,
      bundleId: "shell:AppsFolder\\microsoft.windowscommunicationsapps_8wekyb3d8bbwe!microsoft.windowslive.calendar",
      appId: "shell:AppsFolder\\microsoft.windowscommunicationsapps_8wekyb3d8bbwe!microsoft.windowslive.calendar",
      appName: "日历",
    });
    expect(calRefocusByPid).toMatchObject({ ok: true, action: "open_app", windowId: "win-msix-calendar", pid: 9402 });
    expect(controller.ledger.get("win-msix-mail")).toBeDefined();
    expect(controller.ledger.get("win-msix-calendar")).toBeDefined();

    const quitCalRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-quit-msix-calendar",
      sessionId,
      action: "quit_app",
      pid: 9402,
      bundleId: "shell:AppsFolder\\microsoft.windowscommunicationsapps_8wekyb3d8bbwe!microsoft.windowslive.calendar",
      appId: "shell:AppsFolder\\microsoft.windowscommunicationsapps_8wekyb3d8bbwe!microsoft.windowslive.calendar",
      appName: "日历",
    });
    expect(quitCalRes.ok).toBe(true);
    expect(controller.ledger.get("win-msix-calendar")).toBeUndefined();
    expect(controller.ledger.get("win-msix-mail")).toBeDefined();

    const steamVrRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-steamvr-url",
      sessionId,
      action: "open_app",
      bundleId: "steam://rungameid/250820",
      appId: "steam://rungameid/250820",
      appName: "SteamVR",
    });
    expect(steamVrRes).toMatchObject({ ok: true, action: "open_app", windowId: "win-steamvr-monitor", pid: 9200 });

    // Authoritative Native Helper `focus_changed` during `open_app` (both decoupled `.lnk` `appId` + `.exe`
    // `bundleId` AND legacy `.lnk` `bundleId` where `chrome.exe` reports `appName: "chrome"`) resolves
    // immediately without waiting 22s and without emitting a redundant second `focus` IPC call, while
    // ignoring repeat `focus_changed` for the already-active `preLaunchActiveWindowId`.
    const chromeLnk =
      "C:\\Users\\demo\\AppData\\Roaming\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar\\Google Chrome.lnk";
    const chromeExe = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    let chromeFocusRpcCount = 0;
    helper.launcherWindows = [];
    helper.onStageWindowAction = async (params) => {
      if (params.action === "focus") {
        chromeFocusRpcCount += 1;
        return fallbackActionResult(params);
      }
      if (params.action === "open_app" && params.appId === chromeLnk) {
        // First emit a repeat `focus_changed` for the already-active window (`win-steamvr-monitor`),
        // then emit the authoritative Helper adoption for `chrome.exe` (`28314078`) BEFORE `open_app` RPC returns!
        helper.emitStageEvent({
          eventKind: "focus_changed",
          windowId: "win-steamvr-monitor",
          pid: 9200,
          appName: "vrmonitor",
          bundleId: "D:\\Steam\\steamapps\\common\\SteamVR\\bin\\win64\\vrmonitor.exe",
        });
        helper.emitStageEvent({
          eventKind: "focus_changed",
          windowId: "28314078",
          pid: 23304,
          appName: "chrome",
          bundleId: chromeExe,
          originalFrame: { x: 160, y: 120, width: 1280, height: 840 },
          shownArea: { x: 2560, y: 0, width: 682, height: 1477 },
        });
        return openAppResult(params);
      }
      return fallbackActionResult(params);
    };

    const chromeOpenRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-chrome-lnk",
      sessionId,
      action: "open_app",
      bundleId: chromeLnk,
      appId: chromeLnk,
      appName: "Google Chrome",
    });
    expect(chromeOpenRes).toMatchObject({
      ok: true,
      action: "open_app",
      windowId: "28314078",
      pid: 23304,
    });
    expect(chromeFocusRpcCount).toBe(0);
    expect(controller.ledger.get("28314078")).toMatchObject({
      windowId: "28314078",
      pid: 23304,
      appName: "chrome",
      bundleId: chromeExe,
      originalFrame: { x: 160, y: 120, width: 1280, height: 840 },
    });

    // Superseding a slow App A launch (`Unity.exe`) with App B (`Notepad.exe`): if App A's late window
    // lands on Stage first with an explicitly conflicting concrete `.exe` identity, App B ignores App A's
    // late event and still resolves to App B's real window (`win-notepad-after-unity`).
    helper.onStageWindowAction = async (params) => {
      if (params.action === "open_app" && params.bundleId?.endsWith("\\Notepad.exe")) {
        setTimeout(() => {
          helper.emitStageEvent({
            eventKind: "focus_changed",
            windowId: "win-late-unity-a",
            pid: 6055,
            appName: "Unity",
            bundleId: "D:\\Unity\\Hub\\Editor\\2022.3.62f1\\Editor\\Unity.exe",
          });
        }, 10);
        setTimeout(() => {
          helper.emitStageEvent({
            eventKind: "focus_changed",
            windowId: "win-notepad-after-unity",
            pid: 7199,
            appName: "Notepad",
            bundleId: "C:\\Windows\\System32\\Notepad.exe",
          });
        }, 30);
        return openAppResult(params);
      }
      return fallbackActionResult(params);
    };
    const appBAfterLateAppARes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-notepad-after-slow-unity",
      sessionId,
      action: "open_app",
      bundleId: "C:\\Windows\\System32\\Notepad.exe",
      appId: "C:\\Windows\\System32\\Notepad.exe",
      appName: "Notepad",
    });
    expect(appBAfterLateAppARes).toMatchObject({
      ok: true,
      action: "open_app",
      windowId: "win-notepad-after-unity",
      pid: 7199,
    });

    // Isolated browser `.lnk` shortcuts (`Chrome (Incognito).lnk`, `Firefox.lnk` with private flags)
    // whose `bundleId` remained `.lnk` must launch a new private window rather than focusing an
    // already-open regular Chrome / Firefox window by display name or install folder.
    let incognitoLaunchCount = 0;
    let privateFirefoxLaunchCount = 0;
    helper.launcherWindows = [
      {
        windowId: "win-chrome-regular",
        pid: 23304,
        appName: "chrome",
        bundleId: chromeExe,
        title: "New Tab - Google Chrome",
        bounds: { x: 100, y: 100, width: 1200, height: 800 },
        isFocused: true,
        isMinimized: false,
      },
      {
        windowId: "win-firefox-regular",
        pid: 24400,
        appName: "firefox",
        bundleId: "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
        title: "Mozilla Firefox",
        bounds: { x: 120, y: 120, width: 1200, height: 800 },
        isFocused: false,
        isMinimized: false,
      },
    ];
    helper.onStageWindowAction = async (params) => {
      if (params.action === "open_app" && params.appId?.endsWith("Chrome (Incognito).lnk")) {
        incognitoLaunchCount += 1;
        setTimeout(() => {
          helper.emitStageEvent({
            eventKind: "focus_changed",
            windowId: "win-chrome-incognito",
            pid: 23304,
            appName: "chrome",
            bundleId: chromeExe,
          });
        }, 10);
        return openAppResult(params);
      }
      if (params.action === "open_app" && params.appId?.endsWith("Firefox.lnk")) {
        privateFirefoxLaunchCount += 1;
        setTimeout(() => {
          helper.emitStageEvent({
            eventKind: "focus_changed",
            windowId: "win-firefox-private",
            pid: 24400,
            appName: "firefox",
            bundleId: "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
          });
        }, 10);
        return openAppResult(params);
      }
      return fallbackActionResult(params);
    };

    const incognitoRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-chrome-incognito-lnk",
      sessionId,
      action: "open_app",
      bundleId: "C:\\Users\\demo\\Desktop\\Chrome (Incognito).lnk",
      appId: "C:\\Users\\demo\\Desktop\\Chrome (Incognito).lnk",
      appName: "Chrome (Incognito)",
    });
    expect(incognitoLaunchCount).toBe(1);
    expect(incognitoRes).toMatchObject({ ok: true, action: "open_app", windowId: "win-chrome-incognito" });

    const privateFirefoxRes = await controller.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-open-firefox-private-lnk",
      sessionId,
      action: "open_app",
      bundleId: "C:\\Users\\demo\\Desktop\\Firefox.lnk",
      appId: "C:\\Users\\demo\\Desktop\\Firefox.lnk",
      appName: "Firefox",
    });
    expect(privateFirefoxLaunchCount).toBe(1);
    expect(privateFirefoxRes).toMatchObject({ ok: true, action: "open_app", windowId: "win-firefox-private" });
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
          secure: false,
          tapTriggered: true,
          tapHitEditable: false,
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
      secure: false,
      tapTriggered: true,
      tapHitEditable: false,
    });

    await client.stop();
  });

  it("parses split 8-byte ORH headers, multi-chunk large video frames without corruption, and trailing partial headers", () => {
    const parser = new DesktopHelperPacketParser();
    const jsonPayload = Buffer.from(JSON.stringify({ event: "stage.event", eventKind: "text_focus", focused: true }), "utf8");
    const pkt1 = encodeDesktopHelperPacket(DESKTOP_HELPER_PACKET_JSON, jsonPayload);
    const largeFrame = Buffer.alloc(196_608);
    for (let i = 0; i < largeFrame.length; i++) {
      largeFrame[i] = (i * 31 + 7) & 0xff;
    }
    const pkt2 = encodeDesktopHelperPacket(DESKTOP_HELPER_PACKET_FRAME, largeFrame);
    const pkt3 = encodeDesktopHelperPacket(DESKTOP_HELPER_PACKET_JSON, Buffer.from('{"id":"99","ok":true}', "utf8"));

    // Split pkt1's 8-byte header across 3 tiny chunks (3B + 3B + rest of pkt1 + first 5B of pkt2)
    expect(parser.push(pkt1.subarray(0, 3))).toEqual([]);
    expect(parser.push(pkt1.subarray(3, 6))).toEqual([]);
    const mixedChunk = Buffer.concat([pkt1.subarray(6), pkt2.subarray(0, 5)]);
    const out1 = parser.push(mixedChunk);
    expect(out1).toHaveLength(1);
    expect(out1[0]?.kind).toBe(DESKTOP_HELPER_PACKET_JSON);
    expect(out1[0]?.payload.equals(jsonPayload)).toBe(true);

    // Stream pkt2 in 16 KiB pipe chunks, with the final chunk also carrying the first 12B of pkt3
    let pos = 5;
    while (pos + 16_384 < pkt2.length) {
      expect(parser.push(pkt2.subarray(pos, pos + 16_384))).toEqual([]);
      pos += 16_384;
    }
    const tailPlusPkt3Start = Buffer.concat([pkt2.subarray(pos), pkt3.subarray(0, 12)]);
    const out2 = parser.push(tailPlusPkt3Start);
    expect(out2).toHaveLength(1);
    expect(out2[0]?.kind).toBe(DESKTOP_HELPER_PACKET_FRAME);
    expect(out2[0]?.payload.equals(largeFrame)).toBe(true);

    // Finish pkt3
    const out3 = parser.push(pkt3.subarray(12));
    expect(out3).toHaveLength(1);
    expect(out3[0]?.payload.toString("utf8")).toBe('{"id":"99","ok":true}');

    // Corrupt magic resets internal buffer cleanly so parser can recover on subsequent packets
    expect(() => parser.push(Buffer.from("BADMAGIC1234", "utf8"))).toThrow(/Invalid ORH packet magic/);
    const outRecovered = parser.push(pkt3);
    expect(outRecovered).toHaveLength(1);
    expect(outRecovered[0]?.payload.toString("utf8")).toBe('{"id":"99","ok":true}');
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
    const helper: DesktopHelperDriver & MockStageHelper = new MockStageHelper();
    const fastInputs: DesktopHelperInputParams[] = [];
    helper.sendInputFast = (params: DesktopHelperInputParams) => {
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
    // ADR-0151 Invariant 2: `host.desktop.state.activeDisplayId` strictly exposes physical displays,
    // never leaking the internal Stage virtual display ID (`virtual-stage-1`) to mobile clients.
    expect(stageStartState?.msg).toMatchObject({
      type: "host.desktop.state",
      activeDisplayId: SAMPLE_DISPLAY.id,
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
      isRunning: true,
      setCallbacks() {},
      async probe() {
        return {
          displays: [SAMPLE_DISPLAY],
          permissions: { screenRecording: "granted", accessibility: "granted" },
          supportedCodecs: ["h264", "jpeg"],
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
      async stop() {},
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
      async stageWindowAction(params): Promise<DesktopHelperStageWindowActionResult> {
        if (params.action === "restore") {
          if (params.windowId) restoredIds.push(params.windowId);
          return { ok: true, action: "restore", ...(params.windowId ? { windowId: params.windowId } : {}) };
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

  it("prunes eagerly restored windows from WAL on switch and exits cleanly on PC HUD recalled_to_desktop", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "orbis-win-stage-recall-"));
    const ledgerPath = join(tmpDir, "stage-ledger.json");
    const exitedSessions: string[] = [];
    const wireEvents: unknown[] = [];

    const winHelper: DesktopHelperDriver = {
      isRunning: true,
      setCallbacks() {},
      async probe() {
        return {
          displays: [],
          permissions: { screenRecording: "granted", accessibility: "granted" },
          supportedCodecs: ["h264", "jpeg"],
          capabilities: ["stage_core", "win_idd_super_stage"],
        };
      },
      async screenshot() {
        return { displayId: "d1", width: 1, height: 1, logicalWidth: 1, logicalHeight: 1, scaleFactor: 1, originX: 0, originY: 0, mimeType: "image/jpeg", dataBase64: "" };
      },
      async startStream() {
        return { displayId: "d1", width: 1, height: 1, codec: "h264" };
      },
      async configureStream() {},
      async stopStream() {},
      async sendInput() {},
      async clipboard() {
        return {};
      },
      async stop() {},
      async stageConfigure(params) {
        if (params.stageMode === "desktop") {
          return { ok: true, mode: "desktop", backend: "desktop", activeWindowId: null };
        }
        return {
          ok: true,
          mode: "stage",
          backend: "win_idd_virtual_display",
          displayId: "DISPLAY2",
          activeWindowId: "hwnd-a",
          activePid: 4100,
          activeAppName: "Notepad",
          shownArea: { x: 3840, y: 2160, width: 1180, height: 2556 },
          originalFrame: { x: 100, y: 100, width: 900, height: 700 },
        };
      },
      async stageWindowAction(params) {
        if (params.action === "restore") {
          return { ok: true, action: "restore", ...(params.windowId !== undefined ? { windowId: params.windowId } : {}) };
        }
        return {
          ok: true,
          action: params.action,
          windowId: params.windowId ?? "hwnd-b",
          pid: params.pid ?? 4200,
          appName: params.appName ?? "Explorer",
          backend: "win_idd_virtual_display",
          displayId: "DISPLAY2",
          shownArea: { x: 3840, y: 2160, width: 1180, height: 2556 },
          originalFrame: { x: 200, y: 160, width: 1100, height: 760 },
          restoredWindowIds: ["hwnd-a"],
        };
      },
    };

    const ctrl = new StageController({
      helper: winHelper,
      ledgerPath,
      platform: "win32",
      callbacks: {
        sendStageEvent(_d, ev) {
          wireEvents.push(ev);
        },
        sendDesktopState() {},
        onStageExitedToDesktop(devId, sessId, exitedVirtualDisplayId) {
          exitedSessions.push(`${devId}:${sessId}:${exitedVirtualDisplayId ?? ""}`);
        },
      },
    });

    await ctrl.configureStage({
      deviceId: "dev-win",
      sessionId: "orbis-desktop:win-stage-recall-01",
      stageMode: "stage",
      viewportPoints: { width: 393, height: 852, scale: 3 },
    });
    expect(ctrl.ledger.get("hwnd-a")).toBeDefined();

    // Switching to hwnd-b eagerly restores hwnd-a on Windows and prunes hwnd-a from BOTH StageLedger and recentWindows.
    await ctrl.handleWindowAction("dev-win", {
      type: "host.desktop.stage.window.action",
      requestId: "focus-b",
      sessionId: "orbis-desktop:win-stage-recall-01",
      action: "focus",
      windowId: "hwnd-b",
      pid: 4200,
      appName: "Explorer",
    });
    expect(ctrl.ledger.get("hwnd-a")).toBeUndefined();
    expect(ctrl.ledger.get("hwnd-b")).toBeDefined();

    // Closing hwnd-b must NOT yank already-restored hwnd-a off the user's physical PC monitor!
    ctrl.handleHelperStageEvent({ eventKind: "window_closed", windowId: "hwnd-b", pid: 4200 });
    await vi.waitFor(() =>
      expect(ctrl.getStageStateForSession("dev-win", "orbis-desktop:win-stage-recall-01").activeWindowId).toBeNull(),
    );

    // Re-focus hwnd-b, snap secondary hwnd-c, then close primary hwnd-b -> promotes secondary hwnd-c cleanly!
    winHelper.stageWindowAction = async (params) => {
      if (params.action === "snap_secondary") {
        return {
          ok: true,
          action: "snap_secondary",
          backend: "win_idd_virtual_display",
          windowId: "hwnd-c",
          pid: 4300,
          secondaryWindowId: "hwnd-c",
          secondaryPid: 4300,
          secondaryAppName: "Terminal",
          splitRatio: 0.5,
          displayId: "DISPLAY2",
          shownArea: { x: 3840, y: 2160, width: 1180, height: 2556 },
          originalFrame: { x: 300, y: 200, width: 1000, height: 700 },
        };
      }
      return {
        ok: true,
        action: params.action,
        windowId: params.windowId ?? "hwnd-b",
        pid: params.pid ?? 4200,
        appName: params.appName ?? "Explorer",
        backend: "win_idd_virtual_display",
        secondaryWindowId: null,
        displayId: "DISPLAY2",
        shownArea: { x: 3840, y: 2160, width: 1180, height: 2556 },
      };
    };
    await ctrl.handleWindowAction("dev-win", {
      type: "host.desktop.stage.window.action",
      requestId: "focus-b2",
      sessionId: "orbis-desktop:win-stage-recall-01",
      action: "focus",
      windowId: "hwnd-b",
      pid: 4200,
      appName: "Explorer",
    });
    await ctrl.handleWindowAction("dev-win", {
      type: "host.desktop.stage.window.action",
      requestId: "snap-c",
      sessionId: "orbis-desktop:win-stage-recall-01",
      action: "snap_secondary",
      windowId: "hwnd-c",
      pid: 4300,
      appName: "Terminal",
      splitRatio: 0.5,
    });
    expect(ctrl.getStageStateForSession("dev-win", "orbis-desktop:win-stage-recall-01")).toMatchObject({
      activeWindowId: "hwnd-b",
      secondaryWindowId: "hwnd-c",
    });
    wireEvents.length = 0;
    ctrl.handleHelperStageEvent({ eventKind: "window_closed", windowId: "hwnd-b", pid: 4200 });
    await vi.waitFor(() => {
      const promotedState = ctrl.getStageStateForSession("dev-win", "orbis-desktop:win-stage-recall-01");
      expect(promotedState.activeWindowId).toBe("hwnd-c");
      expect(promotedState.secondaryWindowId).toBeUndefined();
    });

    // Clicking "回主屏" on the local Windows DWM Mirror HUD recalls to desktop without leaking unknown wire events.
    wireEvents.length = 0;
    ctrl.handleHelperStageEvent({ eventKind: "recalled_to_desktop" });
    expect(exitedSessions).toEqual(["dev-win:orbis-desktop:win-stage-recall-01:DISPLAY2"]);
    expect(ctrl.getStageStateForSession("dev-win", "orbis-desktop:win-stage-recall-01")).toEqual({
      mode: "desktop",
      backend: "desktop",
      activeWindowId: null,
    });
    expect(wireEvents).toHaveLength(0);
    await vi.waitFor(() => expect(ctrl.ledger.list()).toHaveLength(0));
    await new Promise((r) => setTimeout(r, 25));
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("evicts and kills a wedged helper process on RPC timeout so reconnect spawns a fresh helper", async () => {
    const spawnedChildren: Array<{
      proc: SpawnedHelperProcess;
      stdin: PassThrough;
      stdout: PassThrough;
      killedSignals: Array<NodeJS.Signals | number | undefined>;
    }> = [];

    const client = new RemoteDesktopHelperClient({
      executablePath: "/mock/orbis-desktop-helper",
      rpcTimeoutMs: 60,
      idleTimeoutMs: 60_000,
      spawnProcess: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const emitter = new EventEmitter();
        const killedSignals: Array<NodeJS.Signals | number | undefined> = [];
        const proc = Object.assign(emitter, {
          stdin,
          stdout,
          stderr,
          kill(signal?: NodeJS.Signals | number) {
            killedSignals.push(signal);
            emitter.emit("exit", null, typeof signal === "string" ? signal : "SIGTERM");
            emitter.emit("close", null, typeof signal === "string" ? signal : "SIGTERM");
            return true;
          },
        }) as unknown as SpawnedHelperProcess;

        const childIndex = spawnedChildren.length;
        spawnedChildren.push({ proc, stdin, stdout, killedSignals });

        let buf = "";
        stdin.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (!line) continue;
            const req = JSON.parse(line) as { id: string; cmd: string };
            // First child wedges and never replies; second child responds immediately!
            if (childIndex === 0) continue;
            const reply = JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                displays: [SAMPLE_DISPLAY],
                permissions: { screenRecording: "granted", accessibility: "granted" },
                supportedCodecs: ["h264", "jpeg"],
                capabilities: ["stage_core"],
              },
            });
            stdout.write(encodeDesktopHelperPacket(DESKTOP_HELPER_PACKET_JSON, Buffer.from(reply, "utf8")));
          }
        });

        return proc;
      },
    });

    const unexpectedExits: string[] = [];
    client.setCallbacks({
      onUnexpectedExit: (reason) => unexpectedExits.push(reason),
    });

    try {
      await expect(client.probe()).rejects.toThrow(/timed out/);
      expect(spawnedChildren).toHaveLength(1);
      expect(spawnedChildren[0]!.killedSignals).toContain("SIGTERM");
      expect(unexpectedExits).toHaveLength(1);

      // Reconnecting immediately spawns a fresh helper (#2) instead of queueing onto wedged helper #1!
      const freshProbe = await client.probe();
      expect(spawnedChildren).toHaveLength(2);
      expect(freshProbe.displays[0]?.id).toBe(SAMPLE_DISPLAY.id);
    } finally {
      await client.stop();
    }
  });

  it("stops stream before Stage virtual-display teardown and isolates Stage virtual monitor out of public displays[]", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "orbis-stage-stop-order-"));
    const callOrder: string[] = [];
    let stageVirtualPlugged = false;
    const virtualDisplay: RemoteDesktopDisplay = {
      id: "DISPLAY2",
      name: "Orbis Stage Display",
      width: 590,
      height: 1278,
      physicalWidth: 1180,
      physicalHeight: 2556,
      scaleFactor: 2,
      originX: 3840,
      originY: 2160,
      isPrimary: false,
    };

    const helper = new MockStageHelper();
    helper.probe = async () => {
      callOrder.push("probe");
      return {
        displays: stageVirtualPlugged ? [SAMPLE_DISPLAY, virtualDisplay] : [SAMPLE_DISPLAY],
        permissions: { screenRecording: "granted", accessibility: "granted" },
        supportedCodecs: ["h264", "jpeg"],
        capabilities: ["stage_core"],
      };
    };
    helper.onStageConfigure = async (params) => {
      callOrder.push(`stage.configure:${params.stageMode}`);
      stageVirtualPlugged = params.stageMode === "stage";
      return {
        ok: true,
        mode: params.stageMode,
        backend: params.stageMode === "stage" ? "win_idd_virtual_display" : "desktop",
        activeWindowId: params.stageMode === "stage" ? "hwnd-qq" : null,
        ...(params.stageMode === "stage"
          ? {
              displayId: "DISPLAY2",
              shownArea: { x: 3840, y: 2160, width: 1180, height: 2556 },
            }
          : {}),
      };
    };
    helper.startStream = async (params) => {
      callOrder.push(`stream.start:${params.displayId}`);
      return { displayId: params.displayId ?? SAMPLE_DISPLAY.id, codec: "h264" };
    };
    helper.stopStream = async () => {
      callOrder.push("stream.stop");
    };

    const sent: RelayToDeviceMessage[] = [];
    const manager = new RemoteDesktopManager({
      stateDir: tmpDir,
      helper,
      platform: "win32",
      udpOptions: false,
      sendMessage: (_did, msg) => sent.push(msg),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: (deviceId, feature) =>
        deviceId === "phone-win" && feature === HOST_FEATURE_DESKTOP_STAGE,
    });

    try {
      await manager.handleDeviceMessage("phone-win", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-win-stage-start",
        sessionId: "orbis-desktop:win-stage-order-1",
        quality: "auto",
        controlEnabled: true,
        stageMode: "stage",
        viewportPoints: { width: 590, height: 1278, scale: 3 },
      });

      const stateMsg = [...sent].reverse().find((m) => m.type === "host.desktop.state");
      // ADR-0151 Invariant 2: Helper stream targets `DISPLAY2`, while public `displays[]` and
      // `activeDisplayId` remain strictly physical (`SAMPLE_DISPLAY.id`) with zero virtual-display leak.
      expect(callOrder).toContain("stream.start:DISPLAY2");
      expect(stateMsg?.type === "host.desktop.state" ? stateMsg.displays.map((d) => d.id) : []).toEqual([
        SAMPLE_DISPLAY.id,
      ]);
      expect(stateMsg?.type === "host.desktop.state" ? stateMsg.activeDisplayId : undefined).toBe(SAMPLE_DISPLAY.id);

      callOrder.length = 0;
      await manager.handleDeviceMessage("phone-win", {
        type: "host.desktop.stop",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: "orbis-desktop:win-stage-order-1",
      });

      const stopStreamIdx = callOrder.indexOf("stream.stop");
      const stageTeardownIdx = callOrder.indexOf("stage.configure:desktop");
      expect(stopStreamIdx).toBeGreaterThanOrEqual(0);
      expect(stageTeardownIdx).toBeGreaterThan(stopStreamIdx);
    } finally {
      await manager.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("serializes configureStage behind in-flight helper crash recovery before staging again", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "orbis-stage-crash-serial-"));
    const helper = new MockStageHelper();
    const events: string[] = [];
    let releaseRestore!: () => void;

    helper.onStageWindowAction = async (params) => {
      events.push(`restore:${params.windowId}`);
      await new Promise<void>((res) => {
        releaseRestore = res;
      });
      events.push(`restore-done:${params.windowId}`);
      return { ok: true, action: params.action, ...(params.windowId !== undefined ? { windowId: params.windowId } : {}) };
    };
    helper.onStageConfigure = async (params) => {
      events.push(`configure:${params.stageMode}`);
      return {
        ok: true,
        mode: params.stageMode,
        backend: "win_idd_virtual_display",
        activeWindowId: "hwnd-1",
        displayId: "DISPLAY2",
      };
    };

    const ctrl = new StageController({
      helper,
      platform: "win32",
      ledgerPath: join(tmpDir, "stage-ledger.json"),
      callbacks: {
        sendStageEvent: () => {},
        sendDesktopState: () => {},
      },
    });
    ctrl.setHelperCapabilities(["stage_core"]);

    await ctrl.ledger.recordBeforeStage({
      windowId: "hwnd-1",
      pid: 9001,
      appName: "QQ",
      originalFrame: { x: 100, y: 120, width: 820, height: 1160 },
    });

    ctrl.handleHelperUnexpectedExit();
    await vi.waitFor(() => expect(releaseRestore).toBeTypeOf("function"));

    const reconnectPromise = ctrl.configureStage({
      deviceId: "phone-1",
      sessionId: "sess-reconnect",
      stageMode: "stage",
      viewportPoints: { width: 412, height: 915, scale: 2.75 },
    });

    // `configure:stage` must NOT run until crash recovery finishes restoring `hwnd-1`!
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["restore:hwnd-1"]);

    releaseRestore();
    const outcome = await reconnectPromise;
    expect(outcome.state.mode).toBe("stage");
    expect(events).toEqual(["restore:hwnd-1", "restore-done:hwnd-1", "configure:stage"]);

    await rm(tmpDir, { recursive: true, force: true });
  });

  it("handles quit_app for both windowless background apps and active staged apps (purging ledger and falling back)", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "orbis-stage-quit-app-"));
    const helper = new MockStageHelper();
    const statePushes: string[] = [];

    const ctrl = new StageController({
      helper,
      platform: "darwin",
      ledgerPath: join(tmpDir, "stage-ledger.json"),
      callbacks: {
        sendStageEvent: () => {},
        sendDesktopState: (did, sid) => statePushes.push(`${did}:${sid}`),
      },
    });
    ctrl.setHelperCapabilities(["stage_core"]);

    await ctrl.configureStage({
      deviceId: "dev-1",
      sessionId: "orbis-desktop:quit-app-sess-1",
      stageMode: "stage",
      viewportPoints: { width: 390, height: 844, scale: 3 },
      targetWindowId: "win-notes",
    });

    // Focus a second app ("QQ" pid=8080) so "win-notes" stays in recentWindows as fallback
    helper.onStageWindowAction = async (params) => {
      if (params.action === "focus" && params.windowId === "win-qq") {
        return {
          ok: true,
          action: "focus",
          windowId: "win-qq",
          pid: 8080,
          appName: "QQ",
          bundleId: "com.tencent.qq",
          displayId: "virtual-stage-1",
          shownArea: { x: 2560, y: 0, width: 390, height: 844 },
          originalFrame: { x: 180, y: 140, width: 960, height: 720 },
        };
      }
      if (params.action === "focus" && params.windowId === "win-notes") {
        return {
          ok: true,
          action: "focus",
          windowId: "win-notes",
          pid: 1001,
          appName: "Finder",
          bundleId: "com.apple.finder",
          displayId: "virtual-stage-1",
          shownArea: { x: 2560, y: 0, width: 390, height: 844 },
          originalFrame: { x: 100, y: 100, width: 900, height: 600 },
        };
      }
      if (params.action === "quit_app") {
        return {
          ok: true,
          action: "quit_app",
          ...(params.windowId ? { windowId: params.windowId } : {}),
          ...(params.pid ? { pid: params.pid } : {}),
          ...(params.bundleId ? { bundleId: params.bundleId } : {}),
          ...(params.appName ? { appName: params.appName } : {}),
        };
      }
      return { ok: true, action: params.action };
    };

    await ctrl.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-focus-qq",
      sessionId: "orbis-desktop:quit-app-sess-1",
      action: "focus",
      windowId: "win-qq",
      pid: 8080,
      bundleId: "com.tencent.qq",
      appName: "QQ",
    });
    expect(ctrl.getStageStateForSession("dev-1", "orbis-desktop:quit-app-sess-1").activeWindowId).toBe("win-qq");
    expect(ctrl.ledger.get("win-qq")).toBeDefined();

    // 1. Quitting a windowless background app (Clash Verge pid=9090, 0 open windows) keeps active Stage window intact
    const bgQuitRes = await ctrl.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-quit-bg",
      sessionId: "orbis-desktop:quit-app-sess-1",
      action: "quit_app",
      pid: 9090,
      bundleId: "io.github.clash-verge-rev.clash-verge-rev",
      appId: "io.github.clash-verge-rev.clash-verge-rev",
      appName: "Clash Verge",
    });
    expect(bgQuitRes.ok).toBe(true);
    expect(bgQuitRes.action).toBe("quit_app");
    expect(ctrl.getStageStateForSession("dev-1", "orbis-desktop:quit-app-sess-1").activeWindowId).toBe("win-qq");

    // 2. Quitting the active (or hung) Stage app without calling `restore` purges its ledger entry and falls back to `win-notes`
    helper.stageWindowActionCalls.length = 0;
    const activeQuitRes = await ctrl.handleWindowAction("dev-1", {
      type: "host.desktop.stage.window.action",
      requestId: "req-quit-active",
      sessionId: "orbis-desktop:quit-app-sess-1",
      action: "quit_app",
    });
    expect(activeQuitRes.ok).toBe(true);
    expect(activeQuitRes.action).toBe("quit_app");
    expect(helper.stageWindowActionCalls.some((c) => c.action === "restore")).toBe(false);
    expect(helper.stageWindowActionCalls[0]).toMatchObject({
      action: "quit_app",
      windowId: "win-qq",
      pid: 8080,
      bundleId: "com.tencent.qq",
      appName: "QQ",
    });
    expect(ctrl.ledger.get("win-qq")).toBeUndefined();
    expect(ctrl.getStageStateForSession("dev-1", "orbis-desktop:quit-app-sess-1").activeWindowId).toBe("win-notes");
    expect(statePushes.length).toBeGreaterThan(0);

    await rm(tmpDir, { recursive: true, force: true });
  });

  it("propagates activeDocumentPath on configure, updates it live on layout/focus events, and clears it on non-document window focus", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "orbis-stage-doc-path-"));
    const helper = new MockStageHelper();
    const origConfigure = helper.stageConfigure.bind(helper);
    helper.stageConfigure = async (params) => {
      const res = await origConfigure(params);
      if (res.mode === "stage") {
        return {
          ...res,
          activeDocumentPath: "/Users/alice/Downloads/spec.pdf",
        };
      }
      return res;
    };

    const events: HostDesktopStageEventMessage[] = [];
    const ctrl = new StageController({
      helper,
      ledgerPath: join(tmpDir, "stage-ledger.json"),
      callbacks: {
        sendStageEvent: (_deviceId, ev) => events.push(ev),
        sendDesktopState: () => {},
      },
    });
    ctrl.setHelperCapabilities(["stage_core"]);

    const sessId = "orbis-desktop:doc-path-sess-1";
    const configured = await ctrl.configureStage({
      deviceId: "dev-1",
      sessionId: sessId,
      stageMode: "stage",
      viewportPoints: { width: 393, height: 852, scale: 3 },
    });
    expect(configured.state.activeDocumentPath).toBe("/Users/alice/Downloads/spec.pdf");

    // Same window switches open document/folder -> layout_updated updates activeDocumentPath
    ctrl.handleHelperStageEvent({
      eventKind: "layout_updated",
      windowId: configured.state.activeWindowId ?? "win-101",
      activeDocumentPath: "/Users/alice/Desktop/notes.md",
    });
    expect(ctrl.getStageStateForSession("dev-1", sessId).activeDocumentPath).toBe(
      "/Users/alice/Desktop/notes.md",
    );
    expect(events.at(-1)).toMatchObject({
      eventKind: "layout_updated",
      activeDocumentPath: "/Users/alice/Desktop/notes.md",
    });

    // Switching to another window with no document clears activeDocumentPath and notifies client with null
    ctrl.handleHelperStageEvent({
      eventKind: "focus_changed",
      windowId: "win-settings-999",
      pid: 4040,
      appName: "System Settings",
      bundleId: "com.apple.systempreferences",
    });
    expect(ctrl.getStageStateForSession("dev-1", sessId).activeDocumentPath).toBeUndefined();
    expect(events.at(-1)).toMatchObject({
      eventKind: "focus_changed",
      windowId: "win-settings-999",
      activeDocumentPath: null,
    });

    await rm(tmpDir, { recursive: true, force: true });
  });

  it("inherits and re-fits activeWindowId when the same device starts a new sessionId across posture/scene reconnect", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "orbis-stage-handoff-"));
    const helper = new MockStageHelper();
    const ctrl = new StageController({
      helper,
      ledgerPath: join(tmpDir, "stage-ledger.json"),
      platform: "darwin",
      callbacks: {
        sendStageEvent: () => {},
        sendDesktopState: () => {},
      },
    });

    await ctrl.configureStage({
      deviceId: "dev-duo",
      sessionId: "orbis-desktop:sess-initial",
      stageMode: "stage",
      targetWindowId: "win-staged-77",
      viewportPoints: { width: 665, height: 369, scale: 3 },
    });
    expect(ctrl.getStageStateForSession("dev-duo", "orbis-desktop:sess-initial").activeWindowId).toBe(
      "win-staged-77",
    );

    // Same device reconnects / restarts with a new sessionId and new portrait viewport (without explicit targetWindowId)
    const resumed = await ctrl.configureStage({
      deviceId: "dev-duo",
      sessionId: "orbis-desktop:sess-resumed",
      stageMode: "stage",
      viewportPoints: { width: 378, height: 644, scale: 3 },
    });
    expect(resumed.state.mode).toBe("stage");
    expect(helper.stageConfigureCalls.at(-1)).toMatchObject({
      stageMode: "stage",
      targetWindowId: "win-staged-77",
      viewportPoints: { width: 378, height: 644, scale: 3 },
    });

    await rm(tmpDir, { recursive: true, force: true });
  });

  it("supports physical display privacy cover in classic Desktop Mode, preserves it across Stage <-> Desktop switches, and tears down on Esc break-glass or session stop", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "orbis-desktop-privacy-cover-"));
    const helper = new MockStageHelper();
    const sent: RelayToDeviceMessage[] = [];
    const manager = new RemoteDesktopManager({
      stateDir: tmpDir,
      helper,
      platform: "darwin",
      udpOptions: false,
      sendMessage: (_did, msg) => sent.push(msg),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: (deviceId, feature) =>
        deviceId === "phone-desk" && feature === HOST_FEATURE_DESKTOP_STAGE,
    });

    try {
      const sessionId = "orbis-desktop:desk-privacy-1";
      await manager.handleDeviceMessage("phone-desk", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-desk-start",
        sessionId,
        quality: "auto",
        controlEnabled: true,
        stageMode: "desktop",
      });

      // 1. Enable privacy cover directly in classic Desktop Mode
      sent.length = 0;
      await manager.handleDeviceMessage("phone-desk", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-desk-privacy-on",
        sessionId,
        privacyCover: true,
      });
      expect(helper.stageConfigureCalls.at(-1)).toMatchObject({
        stageMode: "desktop",
        privacyCover: true,
      });
      const deskOnState = sent.find(
        (m) => m.type === "host.desktop.state" && m.requestId === "req-desk-privacy-on",
      );
      expect(deskOnState).toMatchObject({
        type: "host.desktop.state",
        stage: {
          mode: "desktop",
          backend: "desktop",
          activeWindowId: null,
          privacyCoverActive: true,
        },
      });

      // 2. Switch Desktop -> Stage -> Desktop: privacy cover stays active continuously without flashing off
      await manager.handleDeviceMessage("phone-desk", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-to-stage",
        sessionId,
        stageMode: "stage",
        viewportPoints: { width: 393, height: 852, scale: 3 },
      });
      expect(helper.stageConfigureCalls.at(-1)).toMatchObject({
        stageMode: "stage",
        privacyCover: true,
      });

      sent.length = 0;
      await manager.handleDeviceMessage("phone-desk", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-back-to-desk",
        sessionId,
        stageMode: "desktop",
      });
      expect(helper.stageConfigureCalls.at(-1)).toMatchObject({
        stageMode: "desktop",
        privacyCover: true,
      });
      const backToDeskState = sent.find(
        (m) => m.type === "host.desktop.state" && m.requestId === "req-back-to-desk",
      );
      expect(backToDeskState).toMatchObject({
        type: "host.desktop.state",
        stage: {
          mode: "desktop",
          privacyCoverActive: true,
        },
      });

      // 3. Local physical double-Esc break-glass in Desktop Mode pushes `privacy_cover_changed(false)`
      sent.length = 0;
      helper.emitStageEvent({
        eventKind: "privacy_cover_changed",
        privacyCoverActive: false,
      });
      expect(
        sent.some(
          (m) =>
            m.type === "host.desktop.stage.event" &&
            m.eventKind === "privacy_cover_changed" &&
            m.privacyCoverActive === false,
        ),
      ).toBe(true);
      const afterBreakState = [...sent].reverse().find((m) => m.type === "host.desktop.state");
      expect(
        afterBreakState?.type === "host.desktop.state" ? afterBreakState.stage?.privacyCoverActive : undefined,
      ).toBeUndefined();

      // 4. Re-enable in Desktop Mode, then stop session -> automatically tears down privacy curtain
      await manager.handleDeviceMessage("phone-desk", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-desk-privacy-on-2",
        sessionId,
        privacyCover: true,
      });
      helper.stageConfigureCalls.length = 0;
      await manager.handleDeviceMessage("phone-desk", {
        type: "host.desktop.stop",
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
      });
      expect(helper.stageConfigureCalls).toContainEqual({ stageMode: "desktop" });
    } finally {
      await manager.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("atomically tears down Stage virtual display on configureStage error or Desktop Mode start", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "orbis-stage-atomic-desktop-"));
    const helper = new MockStageHelper();
    const sent: RelayToDeviceMessage[] = [];
    const manager = new RemoteDesktopManager({
      stateDir: tmpDir,
      helper,
      platform: "darwin",
      udpOptions: false,
      sendMessage: (_did, msg) => sent.push(msg),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: (_did, feature) => feature === HOST_FEATURE_DESKTOP_STAGE,
    });

    try {
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "start-stage",
        sessionId: "orbis-desktop:s1",
        quality: "auto",
        controlEnabled: true,
        stageMode: "stage",
        viewportPoints: { width: 430, height: 932, scale: 3 },
      });
      expect(helper.stageConfigureCalls.at(-1)?.stageMode).toBe("stage");

      // Client restarts in Desktop Mode (`stageMode` omitted): Host MUST reconcile Stage to `"desktop"` first!
      await manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "start-desktop",
        sessionId: "orbis-desktop:s2",
        quality: "auto",
        controlEnabled: true,
      });
      expect(helper.stageConfigureCalls.at(-1)).toEqual({ stageMode: "desktop" });
      const desktopState = sent.find(
        (m): m is Extract<RelayToDeviceMessage, { type: "host.desktop.state" }> =>
          m.type === "host.desktop.state" && m.requestId === "start-desktop",
      );
      expect(desktopState?.activeDisplayId).toBe(SAMPLE_DISPLAY.id);
      expect(desktopState?.stage?.mode).toBe("desktop");
    } finally {
      await manager.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("serializes rapid Desktop -> Stage -> Desktop toggles so in-flight Helper Stage creation never leaves an orphaned virtual display", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "orbis-stage-rapid-toggle-"));
    const helper = new MockStageHelper();
    const ipcLog: string[] = [];
    let releaseStageCreate!: () => void;

    helper.onStageConfigure = async (params) => {
      ipcLog.push(`configure:start:${params.stageMode}`);
      if (params.stageMode === "stage") {
        await new Promise<void>((res) => {
          releaseStageCreate = res;
        });
        ipcLog.push("configure:finish:stage");
        return {
          ok: true,
          mode: "stage",
          backend: "cg_virtual_display",
          activeWindowId: "win-auto-7",
          activePid: 2200,
          activeAppName: "Notes",
          displayId: "virtual-stage-7",
          originalFrame: { x: 80, y: 90, width: 900, height: 700 },
          shownArea: { x: 0, y: 0, width: 430, height: 932 },
        };
      }
      ipcLog.push("configure:finish:desktop");
      return {
        ok: true,
        mode: "desktop",
        backend: "desktop",
        activeWindowId: null,
      };
    };
    helper.onStageWindowAction = async (params) => {
      ipcLog.push(`window:${params.action}:${params.windowId ?? ""}`);
      return { ok: true, action: params.action };
    };

    const ctrl = new StageController({
      helper,
      platform: "darwin",
      ledgerPath: join(tmpDir, "stage-ledger.json"),
      callbacks: {
        sendStageEvent: () => {},
        sendDesktopState: () => {},
      },
    });

    const pStage = ctrl.configureStage({
      deviceId: "dev-fast",
      sessionId: "orbis-desktop:fast-1",
      stageMode: "stage",
      viewportPoints: { width: 430, height: 932, scale: 3 },
    });
    await vi.waitFor(() => expect(releaseStageCreate).toBeTypeOf("function"));

    // User immediately flips back to Desktop BEFORE Helper finishes creating the virtual display!
    const pDesktop = ctrl.configureStage({
      deviceId: "dev-fast",
      sessionId: "orbis-desktop:fast-1",
      stageMode: "desktop",
    });

    // `configure:start:desktop` MUST wait for `configure:finish:stage` rather than returning early!
    await new Promise((r) => setTimeout(r, 15));
    expect(ipcLog).toEqual(["configure:start:stage"]);

    releaseStageCreate();
    const [stageOut, desktopOut] = await Promise.all([pStage, pDesktop]);
    expect(stageOut.superseded).toBe(true);
    expect(desktopOut.state.mode).toBe("desktop");
    expect(ipcLog).toEqual([
      "configure:start:stage",
      "configure:finish:stage",
      "window:restore:win-auto-7",
      "configure:start:desktop",
      "configure:finish:desktop",
    ]);
    expect(ctrl.isStageActive()).toBe(false);
    expect(ctrl.ledger.list()).toHaveLength(0);

    await rm(tmpDir, { recursive: true, force: true });
  });

  it("exits Device A's Stage on cross-device Desktop takeover, releases held buttons on control loss, and answers unknown_desktop_session on keyframe resume", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "orbis-stage-cross-takeover-"));
    const helper = new MockStageHelper();
    const inputEvents: Array<{ action?: string | undefined; button?: string | undefined }> = [];
    helper.sendInput = async (params) => {
      for (const ev of params.events) {
        if (ev.kind === "mouse") {
          inputEvents.push({ action: ev.action, button: ev.button });
        }
      }
    };
    const sent: Array<{ deviceId: string; msg: RelayToDeviceMessage }> = [];
    const manager = new RemoteDesktopManager({
      stateDir: tmpDir,
      helper,
      platform: "darwin",
      udpOptions: false,
      sendMessage: (did, msg) => sent.push({ deviceId: did, msg }),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: (_did, feature) => feature === HOST_FEATURE_DESKTOP_STAGE,
    });

    try {
      // 1. Device A enters Stage Mode and holds left mouse button (drag lock)
      await manager.handleDeviceMessage("dev-a", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-a-stage",
        sessionId: "orbis-desktop:sess-a",
        quality: "auto",
        controlEnabled: true,
        stageMode: "stage",
        viewportPoints: { width: 393, height: 852, scale: 3 },
      });
      expect(helper.stageConfigureCalls.at(-1)?.stageMode).toBe("stage");

      await manager.handleDeviceMessage("dev-a", {
        type: "host.desktop.input",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: "orbis-desktop:sess-a",
        events: [{ kind: "mouse", action: "down", button: "left", normX: 500, normY: 500 }],
      });
      inputEvents.length = 0;

      // Transient control-path interruption releases held mouse button while keeping session alive
      manager.handleDeviceControlInterrupted("dev-a");
      expect(inputEvents).toEqual([{ action: "up", button: "left" }]);

      // 2. Device B starts Desktop Mode -> Host MUST exit Device A's Stage so Helper capture & input align!
      await manager.handleDeviceMessage("dev-b", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-b-desktop",
        sessionId: "orbis-desktop:sess-b",
        quality: "auto",
        controlEnabled: true,
      });
      expect(helper.stageConfigureCalls.at(-1)).toEqual({ stageMode: "desktop" });

      // 3. Stale `orbis-desktop:...` resume configure(requestKeyframe=true) returns unknown_desktop_session (not swallowed into preStartConfigures)
      sent.length = 0;
      await manager.handleDeviceMessage("dev-c", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-c-resume",
        sessionId: "orbis-desktop:stale-after-restart",
        requestKeyframe: true,
      });
      expect(sent).toContainEqual({
        deviceId: "dev-c",
        msg: expect.objectContaining({
          type: "host.desktop.state",
          requestId: "req-c-resume",
          error: "unknown_desktop_session",
        }),
      });
    } finally {
      await manager.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("evicts Device A on Stage->Stage same-virtual-display takeover, isolates same-device S1/S2 pending Stage identity, rejects headless Stage->Desktop switch, and cancels touch/pen on L1 interruption", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "orbis-stage-r2-invariants-"));
    const helper = new MockStageHelper();
    const cancelledInputs: Array<Record<string, unknown>> = [];
    helper.sendInput = async (params) => {
      for (const ev of params.events) {
        if ("action" in ev && (ev.action === "up" || ev.action === "cancel")) {
          cancelledInputs.push(ev as unknown as Record<string, unknown>);
        }
      }
    };
    const sent: Array<{ deviceId: string; msg: RelayToDeviceMessage }> = [];
    const manager = new RemoteDesktopManager({
      stateDir: tmpDir,
      helper,
      platform: "win32",
      udpOptions: false,
      sendMessage: (did, msg) => sent.push({ deviceId: did, msg }),
      publishBinary: () => true,
      canSendBulk: () => true,
      hasDeviceFeature: (_did, feature) => feature === HOST_FEATURE_DESKTOP_STAGE,
    });

    try {
      // 1. P1-01 + P2-06: Device A enters Stage on virtual display ("stage-virtual") and holds multi-touch + PT_PEN
      await manager.handleDeviceMessage("dev-a", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-a-1",
        sessionId: "orbis-desktop:sess-a1",
        quality: "auto",
        controlEnabled: true,
        stageMode: "stage",
        viewportPoints: { width: 400, height: 800, scale: 2 },
      });
      await manager.handleDeviceMessage("dev-a", {
        type: "host.desktop.input",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: "orbis-desktop:sess-a1",
        events: [
          { kind: "touch", action: "down", pointerType: "touch", points: [{ id: 1, normX: 250, normY: 300 }] },
          { kind: "touch", action: "down", pointerType: "pen", points: [{ id: 0, normX: 600, normY: 700, pressure: 0.9 }] },
        ],
      });

      // L1 control interruption emits a unified touch-cancel signal so Helper releases active touch slots & PT_PEN!
      manager.handleDeviceControlInterrupted("dev-a");
      expect(cancelledInputs).toEqual([
        expect.objectContaining({ kind: "touch", action: "cancel", points: [] }),
      ]);

      // Device B enters Stage with identical viewport reusing the SAME virtual displayId ("stage-virtual"):
      // Device A MUST be evicted with `host.desktop.ended(reason: "replaced")`!
      sent.length = 0;
      await manager.handleDeviceMessage("dev-b", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-b-1",
        sessionId: "orbis-desktop:sess-b1",
        quality: "auto",
        controlEnabled: true,
        stageMode: "stage",
        viewportPoints: { width: 400, height: 800, scale: 2 },
      });
      expect(sent).toContainEqual({
        deviceId: "dev-a",
        msg: expect.objectContaining({
          type: "host.desktop.ended",
          sessionId: "orbis-desktop:sess-a1",
          reason: "replaced",
        }),
      });

      // 2. P1-03: Same-device S1 async cleanup (`handleSessionStopped(dev, S1)`) must NOT cancel S2's in-flight Stage!
      const ctrlDir = await mkdtemp(join(tmpdir(), "orbis-stage-s1-s2-"));
      let releaseS2Stage!: () => void;
      const s2Gate = new Promise<void>((r) => { releaseS2Stage = r; });
      const ctrlHelper = new MockStageHelper();
      const origConfigure = ctrlHelper.stageConfigure.bind(ctrlHelper);
      ctrlHelper.stageConfigure = async (params) => {
        if (params.stageMode === "stage") await s2Gate;
        return origConfigure(params);
      };
      const ctrl = new StageController({
        helper: ctrlHelper,
        ledgerPath: join(ctrlDir, "ledger.json"),
        platform: "darwin",
        callbacks: { sendDesktopState: () => {}, sendStageEvent: () => {} },
      });
      const pS2 = ctrl.configureStage({
        deviceId: "dev-same",
        sessionId: "orbis-desktop:S2",
        stageMode: "stage",
        viewportPoints: { width: 393, height: 852, scale: 3 },
      });
      // Late stop cleanup from cancelled S1 arrives while S2's configureStage is in flight:
      await ctrl.handleSessionStopped("dev-same", "orbis-desktop:S1");
      releaseS2Stage();
      const s2Outcome = await pS2;
      expect(s2Outcome.superseded).toBeUndefined();
      expect(s2Outcome.state.mode).toBe("stage");
      expect(ctrl.isStageActiveFor("dev-same", "orbis-desktop:S2")).toBe(true);
      await ctrl.close();
      await rm(ctrlDir, { recursive: true, force: true });

      // 3. P2-02: Headless Windows (0 physical displays) Stage -> Desktop configure is rejected cleanly keeping Stage alive!
      const headlessHelper = new MockStageHelper();
      headlessHelper.displays = [];
      const headlessSent: Array<{ deviceId: string; msg: RelayToDeviceMessage }> = [];
      const headlessMgr = new RemoteDesktopManager({
        stateDir: tmpDir,
        helper: headlessHelper,
        platform: "win32",
        udpOptions: false,
        sendMessage: (did, msg) => headlessSent.push({ deviceId: did, msg }),
        publishBinary: () => true,
        canSendBulk: () => true,
        hasDeviceFeature: (_did, feature) => feature === HOST_FEATURE_DESKTOP_STAGE,
      });
      await headlessMgr.handleDeviceMessage("dev-headless", {
        type: "host.desktop.start",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-hl-start",
        sessionId: "orbis-desktop:hl-1",
        quality: "auto",
        controlEnabled: true,
        stageMode: "stage",
        viewportPoints: { width: 393, height: 852, scale: 3 },
      });
      headlessSent.length = 0;
      const configureCallsBefore = headlessHelper.stageConfigureCalls.length;
      await headlessMgr.handleDeviceMessage("dev-headless", {
        type: "host.desktop.configure",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-hl-to-desk",
        sessionId: "orbis-desktop:hl-1",
        stageMode: "desktop",
      });
      // Did NOT tear down the running Stage virtual display!
      expect(headlessHelper.stageConfigureCalls.length).toBe(configureCallsBefore);
      const hlReply = headlessSent.find(
        (e) => e.deviceId === "dev-headless" && e.msg.type === "host.desktop.state" && e.msg.requestId === "req-hl-to-desk",
      )?.msg;
      expect(hlReply).toMatchObject({
        type: "host.desktop.state",
        activeSessionId: "orbis-desktop:hl-1",
        activeDisplayId: null,
        displays: [],
        stage: expect.objectContaining({ mode: "stage" }),
      });
      expect((hlReply as { error?: string } | undefined)?.error).toBeTruthy();
      await headlessMgr.close();
    } finally {
      await manager.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
