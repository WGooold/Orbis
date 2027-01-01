import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeviceE2ePayloadSchema,
  HOST_FEATURE_DESKTOP_STAGE_PLUGINS,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
  type HostDesktopStagePluginStateMessage,
  type HostDesktopStagePluginSurfaceMessage,
} from "@orbis/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopHelperDriver } from "../../remote-desktop-helper-client.js";
import {
  ensureBlenderStartupHookInstalled,
  ORBIS_BLENDER_BRIDGE_MANAGED_MARKER,
  ORBIS_BLENDER_STAGE_BRIDGE_PY,
} from "./starter-packs/blender-stdio-pack.js";
import { seedStarterStagePluginPacks } from "./starter-packs/seed-starter-packs.js";
import { StagePluginManager, stagePluginMatchesFocus } from "./stage-plugin-manager.js";

const LOCAL_BLENDER_BIN = "/Volumes/WD1TB/Applications/Blender.app/Contents/MacOS/Blender";

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function createFakeHelper(): {
  helper: DesktopHelperDriver;
  inputs: Array<{
    events: Array<{
      kind: string;
      action: string;
      key?: string;
      modifiers?: string[];
      targetPid?: number;
      background?: boolean;
    }>;
  }>;
  clipboards: unknown[];
  windowActions: Array<{
    action: string;
    bundleId?: string;
    appName?: string;
    pid?: number;
  }>;
} {
  const inputs: Array<{
    events: Array<{
      kind: string;
      action: string;
      key?: string;
      modifiers?: string[];
      targetPid?: number;
      background?: boolean;
    }>;
  }> = [];
  const clipboards: unknown[] = [];
  const windowActions: Array<{
    action: string;
    bundleId?: string;
    appName?: string;
    pid?: number;
  }> = [];
  const helper: DesktopHelperDriver = {
    isRunning: true,
    probe: async () => ({
      displays: [],
      permissions: { screenRecording: "granted", accessibility: "granted" },
    }),
    screenshot: async () => {
      throw new Error("unused");
    },
    startStream: async () => ({ displayId: "1", codec: "h264" }),
    configureStream: async () => {},
    stopStream: async () => {},
    sendInput: async (params) => {
      inputs.push(
        params as {
          events: Array<{
            kind: string;
            action: string;
            key?: string;
            modifiers?: string[];
            targetPid?: number;
            background?: boolean;
          }>;
        },
      );
    },
    clipboard: async (params) => {
      clipboards.push(params);
      return {};
    },
    stageTextCommit: async ({ text }) => ({ ok: true, insertedUtf16: text.length }),
    stageMenuInvoke: async () => ({ ok: true }),
    stageWindowAction: async (params) => {
      windowActions.push(params);
      return { ok: true, action: params.action };
    },
    setCallbacks: () => {},
    stop: async () => {},
  };
  return { helper, inputs, clipboards, windowActions };
}

describe("StagePluginManager Pure Open Foundation & Pro Productivity Starter Packs (ADR-0158)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "orbis-stage-plugins-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates Stage Plugin wire schemas in DeviceE2ePayloadSchema and RelayToDeviceMessageSchema", () => {
    expect(HOST_FEATURE_DESKTOP_STAGE_PLUGINS).toBe("host.desktop.stage.plugins.v1");

    const actionParsed = DeviceE2ePayloadSchema.safeParse({
      type: "host.desktop.stage.plugin.action",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-1",
      sessionId: "orbis-desktop:1234567890",
      pluginId: "blender-studio",
      controlId: "viewport_nav_pad",
      event: "imu",
      imu: { pitch: 15.2, yaw: -32.4, roll: 2.0 },
    });
    expect(actionParsed.success).toBe(true);

    const surfaceParsed = RelayToDeviceMessageSchema.safeParse({
      type: "host.desktop.stage.plugin.surface",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:1234567890",
      revision: 1,
      surface: {
        pluginId: "jianying-cut",
        title: "剪映 / CapCut 专业剪辑台",
        shortTitle: "剪映剪辑台",
        sections: [
          {
            id: "s1",
            controls: [
              { kind: "dial", id: "transport_dial", label: "逐帧拨盘", shuttle: true },
            ],
          },
        ],
      },
      state: { transport_dial: "0x" },
    });
    expect(surfaceParsed.success).toBe(true);
  });

  it("matches wildcard bundleIds, Windows exeStems, localized appNames, and windowTitle substrings", () => {
    expect(
      stagePluginMatchesFocus(
        { bundleIds: ["com.adobe.PremierePro*"] },
        { deviceId: "d", sessionId: "s", windowId: "w", bundleId: "com.adobe.PremierePro.25" },
      ),
    ).toBe(true);
    expect(
      stagePluginMatchesFocus(
        { exeStems: ["jianyingpro"] },
        {
          deviceId: "d",
          sessionId: "s",
          windowId: "w",
          bundleId: "C:\\Users\\Demo\\AppData\\Local\\JianyingPro\\JianyingPro-launcher.exe",
        },
      ),
    ).toBe(true);
    expect(
      stagePluginMatchesFocus(
        { appNames: ["剪映专业版"] },
        { deviceId: "d", sessionId: "s", windowId: "w", appName: "剪映专业版" },
      ),
    ).toBe(true);
    expect(
      stagePluginMatchesFocus(
        { titleSubstrings: ["Figma"] },
        { deviceId: "d", sessionId: "s", windowId: "w", windowTitle: "Orbis Design — Figma" },
      ),
    ).toBe(true);
  });

  it("provisions & upgrades managed Blender startup hook to v6 without overwriting non-Orbis user scripts", () => {
    const userBase = makeTempDir();
    mkdirSync(join(userBase, "5.3", "scripts", "startup"), { recursive: true });
    writeFileSync(
      join(userBase, "5.3", "scripts", "startup", "orbis_stage_bridge.py"),
      "# orbis-managed-blender-stage-bridge: v5\n# old\n",
      "utf8",
    );
    mkdirSync(join(userBase, "4.5", "scripts", "startup"), { recursive: true });
    const unmanagedFile = join(userBase, "4.5", "scripts", "startup", "orbis_stage_bridge.py");
    writeFileSync(unmanagedFile, "# custom user script\nprint('keep me')\n", "utf8");

    const installed = ensureBlenderStartupHookInstalled({
      platform: "darwin",
      userBaseDir: userBase,
    });
    const upgradedPath = join(userBase, "5.3", "scripts", "startup", "orbis_stage_bridge.py");
    expect(installed).toContain(upgradedPath);
    expect(readFileSync(upgradedPath, "utf8")).toContain(ORBIS_BLENDER_BRIDGE_MANAGED_MARKER);
    expect(readFileSync(unmanagedFile, "utf8")).toContain("keep me");
  });

  it("retires untouched legacy video-cut pack while preserving user-modified video-cut, seeds 4 accurate per-NLE declarative packs, and live-hot-reloads edited plugin.json", async () => {
    // 1. User-modified legacy `video-cut` (or untouched `video-cut` containing extra user files) is NEVER deleted,
    // AND a user-customized `video-cut` takes precedence over unmodified `jianying-cut` despite alphabetical order!
    const customLegacyDir = makeTempDir();
    const customVcDir = join(customLegacyDir, "stage-plugins", "video-cut");
    mkdirSync(customVcDir, { recursive: true });
    const originalVc = '{"id":"video-cut"}\n';
    writeFileSync(
      join(customVcDir, ".orbis-starter.json"),
      JSON.stringify({ generation: 1, hashes: { "plugin.json": sha256Text(originalVc) } }),
      "utf8",
    );
    writeFileSync(
      join(customVcDir, "plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "video-cut",
        match: { bundleIds: ["com.lemon.lvpro"] },
        runtime: {
          kind: "declarative",
          surface: {
            pluginId: "video-cut",
            title: "用户保留版快剪",
            shortTitle: "旧自定义台",
            sections: [{ id: "s", controls: [{ kind: "button", id: "play", label: "Play" }] }],
          },
          bindings: { play: { kind: "hotkey", key: "Space" } },
        },
      }),
      "utf8",
    );
    seedStarterStagePluginPacks({ stateDir: customLegacyDir, platform: "darwin", provisionBlenderHook: false });
    expect(existsSync(join(customVcDir, "plugin.json"))).toBe(true);
    const { helper: hCustom } = createFakeHelper();
    const mgrCustom = new StagePluginManager({
      helper: hCustom,
      stateDir: customLegacyDir,
      platform: "darwin",
      provisionBlenderHook: false,
      callbacks: {
        deviceSupportsStagePlugins: () => true,
        deviceCanControlStagePlugins: () => true,
        sendPluginSurface: () => {},
        sendPluginState: () => {},
      },
    });
    await mgrCustom.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-jy-custom",
      pid: 499,
      bundleId: "com.lemon.lvpro",
      appName: "剪映专业版",
    });
    expect(mgrCustom.currentSurface?.pluginId).toBe("video-cut");
    await mgrCustom.deactivateAll("shutdown");

    // 1b. Untouched `video-cut` that also contains an extra user backup file or `.DS_Store`
    //     preserves the user backup file while retiring the untouched manifest so it NEVER shadows `finalcut-pro`!
    const extraFileDir = makeTempDir();
    const extraVcDir = join(extraFileDir, "stage-plugins", "video-cut");
    mkdirSync(extraVcDir, { recursive: true });
    const legacyFcpManifest = `${JSON.stringify({
      schemaVersion: 1,
      id: "video-cut",
      match: { bundleIds: ["com.lemon.lvpro", "com.apple.FinalCut"] },
      runtime: {
        kind: "declarative",
        surface: {
          pluginId: "video-cut",
          title: "旧混合快剪",
          shortTitle: "旧快剪",
          sections: [{ id: "s", controls: [{ kind: "button", id: "ripple_trim_start", label: "Trim" }] }],
        },
        bindings: { ripple_trim_start: { kind: "hotkey", key: "q" } },
      },
    })}\n`;
    writeFileSync(join(extraVcDir, "plugin.json"), legacyFcpManifest, "utf8");
    writeFileSync(
      join(extraVcDir, ".orbis-starter.json"),
      JSON.stringify({ generation: 1, hashes: { "plugin.json": sha256Text(legacyFcpManifest) } }),
      "utf8",
    );
    writeFileSync(join(extraVcDir, "my-notes.txt"), "keep user notes", "utf8");
    writeFileSync(join(extraVcDir, ".DS_Store"), "finder-meta", "utf8");
    seedStarterStagePluginPacks({ stateDir: extraFileDir, platform: "darwin", provisionBlenderHook: false });
    expect(existsSync(join(extraVcDir, "my-notes.txt"))).toBe(true);
    expect(existsSync(join(extraVcDir, "plugin.json"))).toBe(false);
    const { helper: hExtra } = createFakeHelper();
    const mgrExtra = new StagePluginManager({
      helper: hExtra,
      stateDir: extraFileDir,
      platform: "darwin",
      provisionBlenderHook: false,
      callbacks: {
        deviceSupportsStagePlugins: () => true,
        deviceCanControlStagePlugins: () => true,
        sendPluginSurface: () => {},
        sendPluginState: () => {},
      },
    });
    await mgrExtra.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-fcp-extra",
      pid: 500,
      bundleId: "com.apple.FinalCut",
      appName: "Final Cut Pro",
    });
    expect(mgrExtra.currentSurface?.pluginId).toBe("finalcut-pro");
    await mgrExtra.deactivateAll("shutdown");

    // 2. Untouched legacy `video-cut` IS cleanly retired when upgrading to the 4 dedicated NLE packs
    const stateDir = makeTempDir();
    const untouchedVcDir = join(stateDir, "stage-plugins", "video-cut");
    mkdirSync(untouchedVcDir, { recursive: true });
    writeFileSync(join(untouchedVcDir, "plugin.json"), originalVc, "utf8");
    writeFileSync(
      join(untouchedVcDir, ".orbis-starter.json"),
      JSON.stringify({ generation: 1, hashes: { "plugin.json": sha256Text(originalVc) } }),
      "utf8",
    );

    const { helper, inputs } = createFakeHelper();
    const surfaces: HostDesktopStagePluginSurfaceMessage[] = [];
    const patches: HostDesktopStagePluginStateMessage[] = [];
    let livePid: number | undefined = 501;

    const mgr = new StagePluginManager({
      helper,
      stateDir,
      platform: "darwin",
      provisionBlenderHook: false,
      coalesceIntervalMs: 0,
      callbacks: {
        deviceSupportsStagePlugins: () => true,
        deviceCanControlStagePlugins: () => true,
        getActiveStagePid: () => livePid,
        sendPluginSurface: (_did, msg) => surfaces.push(msg),
        sendPluginState: (_did, msg) => patches.push(msg),
      },
    });

    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-jy",
      pid: 501,
      bundleId: "com.lemon.lvpro",
      appName: "剪映专业版",
    });

    // Legacy untouched `video-cut` is retired, and all 5 dedicated packs exist on disk!
    expect(existsSync(untouchedVcDir)).toBe(false);
    const jianyingManifestPath = join(stateDir, "stage-plugins", "jianying-cut", "plugin.json");
    const finalcutManifestPath = join(stateDir, "stage-plugins", "finalcut-pro", "plugin.json");
    const davinciManifestPath = join(stateDir, "stage-plugins", "davinci-studio", "plugin.json");
    const premiereManifestPath = join(stateDir, "stage-plugins", "premiere-studio", "plugin.json");
    const blenderManifestPath = join(stateDir, "stage-plugins", "blender-studio", "plugin.json");
    expect(existsSync(jianyingManifestPath)).toBe(true);
    expect(existsSync(finalcutManifestPath)).toBe(true);
    expect(existsSync(davinciManifestPath)).toBe(true);
    expect(existsSync(premiereManifestPath)).toBe(true);
    expect(existsSync(blenderManifestPath)).toBe(true);
    expect(mgr.currentSurface?.pluginId).toBe("jianying-cut");

    // Verify all 4 declarative NLE packs adhere to strict zero-explanatory-copy & single-row <=4 button hierarchy
    for (const manifestPath of [
      jianyingManifestPath,
      finalcutManifestPath,
      davinciManifestPath,
      premiereManifestPath,
    ]) {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
      const surf = parsed.runtime.surface;
      expect(surf.sections.length).toBeGreaterThanOrEqual(2);
      for (const sec of surf.sections) {
        expect(String(sec.title).length).toBeLessThanOrEqual(4);
        const nonWideButtons = sec.controls.filter(
          (c: { kind: string; wide?: boolean }) => c.kind === "button" && !c.wide,
        );
        expect(nonWideButtons.length).toBeLessThanOrEqual(4);
        for (const ctrl of sec.controls) {
          expect(ctrl.hint).toBeUndefined();
          expect(ctrl.hintEn).toBeUndefined();
        }
      }
    }

    // 剪映: Rotary dial jog + Cmd+B split + Q ripple trim start
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "jog-1",
      sessionId: "sess1",
      pluginId: "jianying-cut",
      controlId: "transport_dial",
      event: "change",
      value: 2,
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "ArrowRight", targetPid: 501 },
      { kind: "key", action: "press", key: "ArrowRight", targetPid: 501 },
    ]);

    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "split-1",
      sessionId: "sess1",
      pluginId: "jianying-cut",
      controlId: "split_clip",
      event: "tap",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "b", modifiers: ["meta"], targetPid: 501 },
    ]);

    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "trim-jy",
      sessionId: "sess1",
      pluginId: "jianying-cut",
      controlId: "ripple_trim_start",
      event: "tap",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "q", targetPid: 501 },
    ]);

    // Live edit `jianying-cut/plugin.json` while active -> phone console hot-reloads automatically!
    const editedRaw = JSON.parse(readFileSync(jianyingManifestPath, "utf8"));
    editedRaw.runtime.surface.shortTitle = "自定义剪映台";
    writeFileSync(jianyingManifestPath, JSON.stringify(editedRaw, null, 2), "utf8");
    await vi.waitFor(() => {
      expect(mgr.currentSurface?.shortTitle).toBe("自定义剪映台");
    });

    // Switch focus to Final Cut Pro -> uses Option+[ / Option+] magnetic ripple trim (NOT Q/W!) + 1-shot Fullscreen/Esc
    livePid = 502;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-fcp",
      pid: 502,
      bundleId: "com.apple.FinalCut",
      appName: "Final Cut Pro",
    });
    expect(mgr.currentSurface?.pluginId).toBe("finalcut-pro");
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "trim-fcp-s",
      sessionId: "sess1",
      pluginId: "finalcut-pro",
      controlId: "ripple_trim_start",
      event: "tap",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "[", modifiers: ["alt"], targetPid: 502 },
    ]);
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "trim-fcp-e",
      sessionId: "sess1",
      pluginId: "finalcut-pro",
      controlId: "ripple_trim_end",
      event: "tap",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "]", modifiers: ["alt"], targetPid: 502 },
    ]);
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "fcp-fs",
      sessionId: "sess1",
      pluginId: "finalcut-pro",
      controlId: "fullscreen_play",
      event: "tap",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "f", modifiers: ["meta", "shift"], targetPid: 502 },
    ]);
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "fcp-esc",
      sessionId: "sess1",
      pluginId: "finalcut-pro",
      controlId: "exit_fullscreen",
      event: "tap",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "Escape", targetPid: 502 },
    ]);

    // Switch focus to DaVinci Resolve -> 5-page workspace (CUT=Shift+3, FAIRLIGHT=Shift+7) + Cmd+\ Razor
    livePid = 503;
    inputs.length = 0;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-dr",
      pid: 503,
      bundleId: "com.blackmagic-design.DaVinciResolve",
      appName: "DaVinci Resolve",
    });
    // Leaving FCP must NOT re-fire Cmd+Shift+F!
    expect(inputs.some((i) => i.events.some((e) => e.targetPid === 502 && e.key === "f"))).toBe(false);
    expect(mgr.currentSurface?.pluginId).toBe("davinci-studio");
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "page-cut",
      sessionId: "sess1",
      pluginId: "davinci-studio",
      controlId: "workspace_page",
      event: "change",
      value: "CUT",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "3", modifiers: ["shift"], targetPid: 503 },
    ]);
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "page-fairlight",
      sessionId: "sess1",
      pluginId: "davinci-studio",
      controlId: "workspace_page",
      event: "change",
      value: "FAIRLIGHT",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "7", modifiers: ["shift"], targetPid: 503 },
    ]);
    expect(patches.at(-1)?.patch.workspace_page).toBe("FAIRLIGHT");

    // Switch focus to Premiere Pro -> tool_mode RAZOR ('c') + Cmd+K Add Edit + Shift+Delete Ripple Delete
    livePid = 504;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-pr",
      pid: 504,
      bundleId: "com.adobe.PremierePro.25",
      appName: "Adobe Premiere Pro 2025",
    });
    expect(mgr.currentSurface?.pluginId).toBe("premiere-studio");
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "pr-tool",
      sessionId: "sess1",
      pluginId: "premiere-studio",
      controlId: "tool_mode",
      event: "change",
      value: "RAZOR",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "c", targetPid: 504 },
    ]);
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "pr-rdel",
      sessionId: "sess1",
      pluginId: "premiere-studio",
      controlId: "ripple_delete",
      event: "tap",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "Delete", modifiers: ["shift"], targetPid: 504 },
    ]);
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "pr-split",
      sessionId: "sess1",
      pluginId: "premiere-studio",
      controlId: "split_clip",
      event: "tap",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "k", modifiers: ["meta"], targetPid: 504 },
    ]);

    // Re-seeding on another manager startup must NEVER overwrite user's customized `jianying-cut/plugin.json`
    const mgr2 = new StagePluginManager({
      helper,
      stateDir,
      platform: "darwin",
      provisionBlenderHook: false,
      callbacks: {
        deviceSupportsStagePlugins: () => true,
        deviceCanControlStagePlugins: () => true,
        sendPluginSurface: () => {},
        sendPluginState: () => {},
      },
    });
    mgr2.prepareForActiveStage();
    expect(JSON.parse(readFileSync(jianyingManifestPath, "utf8")).runtime.surface.shortTitle).toBe(
      "自定义剪映台",
    );

    await mgr.deactivateAll("shutdown");
  });

  it("enforces View-Only gating, control-revocation shuttle braking, stdio crash cleanup, and StageController-routed graceful relaunch", async () => {
    const stateDir = makeTempDir();
    const { helper, inputs, windowActions } = createFakeHelper();
    const surfaces: HostDesktopStagePluginSurfaceMessage[] = [];
    const reopenedApps: Array<{ deviceId: string; sessionId: string; bundleId?: string; appName?: string }> = [];
    let controlAllowed = false;
    let liveStagePid: number | undefined = undefined;
    let starterPreparedCalls = 0;

    const mgr = new StagePluginManager({
      helper,
      stateDir,
      platform: "darwin",
      provisionBlenderHook: false,
      onStarterPacksPrepared: () => {
        starterPreparedCalls += 1;
      },
      callbacks: {
        deviceSupportsStagePlugins: () => true,
        deviceCanControlStagePlugins: (_did, sid) => controlAllowed && sid === "sess1",
        getActiveStagePid: () => liveStagePid,
        reopenStageApp: async (deviceId, sessionId, app) => {
          reopenedApps.push({ deviceId, sessionId, ...app });
        },
        sendPluginSurface: (_did, msg) => surfaces.push(msg),
        sendPluginState: () => {},
      },
    });

    // 1. View-Only empty Stage does NOT seed or write files to disk
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: null,
    });
    expect(starterPreparedCalls).toBe(0);
    expect(existsSync(join(stateDir, "stage-plugins"))).toBe(false);

    // 2. Controllable empty Stage prepares starter packs immediately before launching an app
    controlAllowed = true;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: null,
    });
    expect(starterPreparedCalls).toBe(1);
    expect(existsSync(join(stateDir, "stage-plugins", "jianying-cut", "plugin.json"))).toBe(true);

    // 3. Shuttle +2x then revoke control -> targeted background brake "k" is delivered cleanly
    liveStagePid = 710;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-jy",
      pid: 710,
      bundleId: "com.lemon.lvpro",
      appName: "剪映专业版",
    });
    expect(mgr.currentSurface?.pluginId).toBe("jianying-cut");
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "sh-1",
      sessionId: "sess1",
      pluginId: "jianying-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: 2,
    });
    inputs.length = 0;
    controlAllowed = false;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-jy",
      pid: 710,
      bundleId: "com.lemon.lvpro",
      appName: "剪映专业版",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "k", targetPid: 710, background: true },
    ]);
    expect(mgr.currentSurface).toBeNull();

    // 4. External `blender-studio` stdio fallback calls `host.relaunch_target` -> sends graceful Cmd+Q (never force-kill quit_app) and calls `reopenStageApp` once PID exits
    controlAllowed = true;
    liveStagePid = 999991;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-bl-unbridged",
      pid: 999991,
      bundleId: "org.blenderfoundation.blender",
      appName: "Blender",
    });
    expect(mgr.currentSurface?.pluginId).toBe("blender-studio");
    inputs.length = 0;
    windowActions.length = 0;
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "rel-1",
      sessionId: "sess1",
      pluginId: "blender-studio",
      controlId: "relaunch_blender_bridge",
      event: "tap",
    });
    await vi.waitFor(() => {
      expect(inputs.some((i) => i.events.some((e) => e.key === "q" && e.modifiers?.includes("meta")))).toBe(true);
      expect(reopenedApps.length).toBe(1);
    });
    expect(windowActions.some((a) => a.action === "quit_app")).toBe(false);
    expect(reopenedApps[0]).toMatchObject({
      deviceId: "dev1",
      sessionId: "sess1",
      bundleId: "org.blenderfoundation.blender",
      appName: "Blender",
    });

    // 5. Third-party stdio crash releases held keys & withdraws surface
    const crashDir = join(stateDir, "stage-plugins", "crashy-stdio");
    mkdirSync(crashDir, { recursive: true });
    const scriptPath = join(crashDir, "worker.mjs");
    writeFileSync(
      scriptPath,
      [
        "import readline from 'node:readline';",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'activate') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {",
        "      surface: { pluginId: 'crashy-stdio', title: 'Stdio', shortTitle: 'Stdio', sections: [{ id: 's', controls: [{ kind: 'button', id: 'crash_hold', label: 'Hold' }] }] },",
        "      state: {}",
        "    }}) + '\\n');",
        "  } else if (msg.method === 'invoke') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'host.send_keys', params: { key: 'Alt', action: 'down' } }) + '\\n');",
        "    setTimeout(() => process.exit(1), 25);",
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(crashDir, "plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "crashy-stdio",
        match: { bundleIds: ["com.example.crashy"] },
        runtime: { kind: "stdio", command: "$node", args: ["worker.mjs"] },
      }),
      "utf8",
    );
    const trustPath = join(stateDir, "stage-plugins-trust.json");
    writeFileSync(
      trustPath,
      JSON.stringify({ trustedStdioPluginIds: ["crashy-stdio"], disabledPluginIds: [] }, null, 2),
      "utf8",
    );

    liveStagePid = 820;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-crashy",
      pid: 820,
      bundleId: "com.example.crashy",
    });
    expect(mgr.currentSurface?.pluginId).toBe("crashy-stdio");
    inputs.length = 0;
    await mgr
      .handleAction("dev1", {
        type: "host.desktop.stage.plugin.action",
        requestId: "cr-1",
        sessionId: "sess1",
        pluginId: "crashy-stdio",
        controlId: "crash_hold",
        event: "tap",
      })
      .catch(() => {});

    await vi.waitFor(() => {
      expect(mgr.currentSurface).toBeNull();
      expect(inputs.some((i) => i.events.some((e) => e.action === "up" && e.key === "Alt"))).toBe(true);
    });
    expect(surfaces.at(-1)?.surface).toBeNull();
    await mgr.deactivateAll("shutdown");
  });

  it.skipIf(!existsSync(LOCAL_BLENDER_BIN))(
    "runs external stdio blender-studio v6 workstation end-to-end against live Blender 5.3 on a real user scene (zero explanatory copy, 4-tab single-layer hierarchy, zero scene pollution, 3D viewport nav, Object/Edit/Sculpt mode morphing, live modifiers/Geometry Nodes/Camera/Light inspector, bmesh modeling, and keyframes)",
    async () => {
      const stateDir = makeTempDir();
      const bridgeScriptPath = join(stateDir, "orbis_stage_bridge.py");
      writeFileSync(bridgeScriptPath, ORBIS_BLENDER_STAGE_BRIDGE_PY, "utf8");
      const stopFlagPath = join(stateDir, "stop.flag");
      const verifyOutPath = join(stateDir, "verify_scene.json");
      const keepAliveScript = join(stateDir, "keep_alive.py");
      writeFileSync(
        keepAliveScript,
        [
          "import bpy, bmesh, json, os, time",
          "sc = bpy.context.scene",
          "for o in list(sc.objects):",
          "    bpy.data.objects.remove(o, do_unlink=True)",
          "",
          "# Build a realistic user project: 1 Mesh (SUBSURF + Geometry Nodes), 1 Key Light, 1 Shot Camera",
          "me = bpy.data.meshes.new('UserHeroMeshData')",
          "bm_init = bmesh.new()",
          "bmesh.ops.create_cube(bm_init, size=2.0)",
          "bm_init.to_mesh(me)",
          "bm_init.free()",
          "hero = bpy.data.objects.new('UserHeroMesh', me)",
          "hero.scale = (-1.0, 1.0, 1.0)",
          "sc.collection.objects.link(hero)",
          "sc.render.resolution_x = 64",
          "sc.render.resolution_y = 64",
          "sc.render.image_settings.file_format = 'OPEN_EXR'",
          "sc.render.image_settings.color_depth = '32'",
          "sc.render.image_settings.exr_codec = 'ZIP'",
          "sub = hero.modifiers.new('HeroSubsurf', 'SUBSURF')",
          "sub.levels = 1",
          "",
          "gn_tree = bpy.data.node_groups.new('UserGeoTree', 'GeometryNodeTree')",
          "gn_tree.interface.new_socket(name='Geometry', in_out='INPUT', socket_type='NodeSocketGeometry')",
          "gn_tree.interface.new_socket(name='Geometry', in_out='OUTPUT', socket_type='NodeSocketGeometry')",
          "amp_sock = gn_tree.interface.new_socket(name='波幅高度', in_out='INPUT', socket_type='NodeSocketFloat')",
          "amp_sock.default_value = 1.5",
          "amp_sock.min_value = 0.0",
          "amp_sock.max_value = 10.0",
          "for b_idx in range(3):",
          "    bs = gn_tree.interface.new_socket(name=f'开关{b_idx}', in_out='INPUT', socket_type='NodeSocketBool')",
          "    bs.default_value = True",
          "gn_in = gn_tree.nodes.new('NodeGroupInput')",
          "gn_out = gn_tree.nodes.new('NodeGroupOutput')",
          "gn_tree.links.new(gn_in.outputs['Geometry'], gn_out.inputs['Geometry'])",
          "gn_mod = hero.modifiers.new('HeroGeoNodes', 'NODES')",
          "gn_mod.node_group = gn_tree",
          "if hasattr(gn_mod, 'properties') and hasattr(gn_mod.properties, 'inputs') and hasattr(gn_mod.properties.inputs, amp_sock.identifier):",
          "    getattr(gn_mod.properties.inputs, amp_sock.identifier).value = 1.5",
          "else:",
          "    gn_mod[amp_sock.identifier] = 1.5",
          "",
          "ldata = bpy.data.lights.new('UserKeyLightData', 'AREA')",
          "ldata.energy = 120.0",
          "ldata.size = 1.2",
          "light_obj = bpy.data.objects.new('UserKeyLight', ldata)",
          "light_obj.location = (3.0, -2.0, 4.0)",
          "sc.collection.objects.link(light_obj)",
          "",
          "cdata = bpy.data.cameras.new('UserShotCamData')",
          "cdata.lens = 35.0",
          "cam_obj = bpy.data.objects.new('UserShotCam', cdata)",
          "cam_obj.location = (0.0, -6.0, 2.5)",
          "sc.collection.objects.link(cam_obj)",
          "sc.camera = cam_obj",
          "",
          "for o in sc.objects:",
          "    o.select_set(o is hero)",
          "bpy.context.view_layer.objects.active = hero",
          "",
          "initial_scenes = sorted(s.name for s in bpy.data.scenes)",
          "initial_objects = sorted(o.name for o in sc.objects)",
          `exec(compile(open(${JSON.stringify(bridgeScriptPath)}).read(), ${JSON.stringify(bridgeScriptPath)}, 'exec'))`,
          "deadline = time.monotonic() + 24.0",
          `while time.monotonic() < deadline and not os.path.exists(${JSON.stringify(stopFlagPath)}):`,
          "    if _ORBIS_BRIDGE_SINGLETON is not None:",
          "        _ORBIS_BRIDGE_SINGLETON._drain_main_queue()",
          "    time.sleep(0.015)",
          "",
          "_ups = getattr(sc.tool_settings.sculpt, 'unified_paint_settings', None) or getattr(sc.tool_settings, 'unified_paint_settings', None)",
          "from pathlib import Path",
          "_tmp_v = " + JSON.stringify(`${verifyOutPath}.tmp`),
          "Path(_tmp_v).write_text(json.dumps({",
          "    'initialScenes': initial_scenes,",
          "    'finalScenes': sorted(s.name for s in bpy.data.scenes),",
          "    'initialObjects': initial_objects,",
          "    'finalObjects': sorted(o.name for o in sc.objects),",
          "    'heroX': round(float(hero.location.x), 4),",
          "    'heroZ': round(float(hero.location.z), 4),",
          "    'heroScaleX': round(float(hero.scale.x), 4),",
          "    'renderFormat': str(sc.render.image_settings.file_format),",
          "    'renderDepth': str(sc.render.image_settings.color_depth),",
          "    'subsurfLevels': int(sub.levels),",
          "    'gnAmp': round(float(getattr(gn_mod.properties.inputs, amp_sock.identifier).value if (hasattr(gn_mod, 'properties') and hasattr(gn_mod.properties, 'inputs') and hasattr(gn_mod.properties.inputs, amp_sock.identifier)) else gn_mod[amp_sock.identifier]), 3),",
          "    'heroPolys': len(hero.data.polygons),",
          "    'heroVerts': len(hero.data.vertices),",
          "    'lightEnergy': round(float(light_obj.data.energy), 2),",
          "    'lightLocation': [round(float(c), 3) for c in light_obj.location],",
          "    'camLens': round(float(cam_obj.data.lens), 2),",
          "    'camDof': bool(cam_obj.data.dof.use_dof),",
          "    'camFstop': round(float(cam_obj.data.dof.aperture_fstop), 2),",
          "    'frameCurrent': int(sc.frame_current),",
          "    'hasHeroAction': bool(hero.animation_data is not None and hero.animation_data.action is not None),",
          "    'sculptSize': int(round(float(_ups.size))),",
          "    'sculptStrength': round(float(_ups.strength), 2),",
          "}), encoding='utf-8')",
          `os.replace(_tmp_v, ${JSON.stringify(verifyOutPath)})`,
        ].join("\n"),
        "utf8",
      );

      const blenderProc = spawn(
        LOCAL_BLENDER_BIN,
        ["-b", "--factory-startup", "--python", keepAliveScript],
        {
          env: { ...process.env, ORBIS_STATE_DIR: stateDir },
          stdio: "ignore",
        },
      );

      try {
        const pid = blenderProc.pid!;
        const endpointFile = join(stateDir, `blender-bridge-${pid}.json`);
        await vi.waitFor(
          () => {
            expect(existsSync(endpointFile)).toBe(true);
          },
          { timeout: 10_000, interval: 100 },
        );
        const ep = JSON.parse(readFileSync(endpointFile, "utf8")) as { port: number; token: string };

        // Local HTTP POST CSRF request is dropped immediately before auth
        const csrfDropped = await new Promise<boolean>((resolve) => {
          const s = createConnection({ host: "127.0.0.1", port: ep.port }, () => {
            s.write("POST / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
          });
          s.on("close", () => resolve(true));
          s.on("error", () => resolve(true));
        });
        expect(csrfDropped).toBe(true);

        const { helper } = createFakeHelper();
        const surfaces: HostDesktopStagePluginSurfaceMessage[] = [];
        const patches: HostDesktopStagePluginStateMessage[] = [];

        const mgr = new StagePluginManager({
          helper,
          stateDir,
          platform: "darwin",
          provisionBlenderHook: false,
          coalesceIntervalMs: 0,
          callbacks: {
            deviceSupportsStagePlugins: () => true,
            deviceCanControlStagePlugins: () => true,
            getActiveStagePid: () => pid,
            sendPluginSurface: (_did, msg) => surfaces.push(msg),
            sendPluginState: (_did, msg) => patches.push(msg),
          },
        });

        await mgr.syncFocus({
          deviceId: "dev1",
          sessionId: "sess-bl",
          windowId: "win-bl",
          pid,
          bundleId: "org.blenderfoundation.blender",
          appName: "Blender",
        });
        expect(mgr.currentSurface?.pluginId).toBe("blender-studio");
        // Clean viewport is opt-in ONLY (never forced on startup), and zero showcase buttons exist
        expect(mgr.currentState.clean_viewport).toBe(false);
        expect(
          mgr.currentSurface?.sections.some((s) => s.controls.some((c) => c.id === "showcase_action" || c.id === "geo_morph")),
        ).toBe(false);

        const sendBl = async (
          controlId: string,
          event: "tap" | "down" | "up" | "change" | "shuttle" | "imu",
          extra: { value?: string | number | boolean; imu?: { pitch: number; yaw: number; roll: number } } = {},
        ) => {
          await mgr.handleAction("dev1", {
            type: "host.desktop.stage.plugin.action",
            requestId: `bl-${controlId}-${Date.now()}-${Math.random()}`,
            sessionId: "sess-bl",
            pluginId: "blender-studio",
            controlId,
            event,
            ...extra,
          });
        };

        // 1. 3D Viewport Navigation (Orbit + Top View preset)
        await sendBl("viewport_nav_pad", "down");
        await sendBl("viewport_nav_pad", "imu", { imu: { pitch: 14, yaw: -26, roll: 0 } });
        await sendBl("viewport_nav_pad", "up");
        await sendBl("view_preset", "change", { value: "TOP" });
        expect(mgr.currentState.view_preset).toBe("TOP");

        // 2. Object Mode Axis-Locked Transform (Move Z +5 ticks = +0.5m, then 0.1x Fine +2 ticks = +0.02m -> +0.52m)
        await sendBl("transform_channel", "change", { value: "LOC" });
        await sendBl("transform_axis", "change", { value: "Z" });
        await sendBl("transform_dial", "change", { value: 5 });
        await sendBl("fine_mode", "tap");
        await sendBl("transform_dial", "change", { value: 2 });
        await sendBl("fine_mode", "tap");

        // 3. Real Modifier (`mod.0.levels`) & Geometry Nodes (`gn.1.*`) live inspector on UserHeroMesh (inside stable `context_deck` tab)
        expect(mgr.currentSurface?.sections.map((s) => s.id)).toEqual([
          "viewport_nav",
          "transform_deck",
          "context_deck",
          "timeline_delivery",
        ]);
        for (const sec of mgr.currentSurface?.sections ?? []) {
          expect(String(sec.title).length).toBeLessThanOrEqual(4);
          expect(sec.controls.filter((c) => c.kind === "button" && !("wide" in c && c.wide)).length).toBeLessThanOrEqual(4);
          for (const ctrl of sec.controls) {
            expect("hint" in ctrl ? ctrl.hint : undefined).toBeUndefined();
          }
        }
        const inspSec = mgr.currentSurface?.sections.find((s) => s.id === "context_deck");
        expect(inspSec).toBeDefined();
        const gnCtrl = inspSec?.controls.find((c) => c.id.startsWith("gn.1."));
        expect(gnCtrl).toBeDefined();
        await sendBl("mod.0.levels", "change", { value: 3 });
        await sendBl(gnCtrl!.id, "change", { value: 4.25 });

        // 4. Outliner object cycling -> UserKeyLight & UserShotCam inspectors (zero light position hijack, stable slider range!)
        await sendBl("select_next_obj", "tap");
        const lightCtrlBefore = mgr.currentSurface?.sections
          .flatMap((s) => s.controls)
          .find((c) => c.id === "insp_light_energy");
        expect(lightCtrlBefore?.kind === "slider" && lightCtrlBefore.max).toBe(500);
        const surfCountBeforeLightDrag = surfaces.length;
        await sendBl("insp_light_energy", "change", { value: 260 });
        await sendBl("insp_light_energy", "change", { value: 420 });
        await sendBl("insp_light_energy", "change", { value: 260 });
        // Slider range must NOT rebuild or explode during drag!
        expect(surfaces.length).toBe(surfCountBeforeLightDrag);

        await sendBl("select_next_obj", "tap");
        expect(mgr.currentSurface?.sections.some((s) => s.controls.some((c) => c.id === "insp_cam_lens"))).toBe(true);
        expect(mgr.currentSurface?.sections.some((s) => s.controls.some((c) => c.id === "insp_lock_cam"))).toBe(true);
        expect(
          mgr.currentSurface?.sections
            .find((s) => s.id === "context_deck")
            ?.controls.filter((c) => c.kind === "button").length,
        ).toBeLessThanOrEqual(4);
        await sendBl("insp_cam_lens", "change", { value: 85 });
        await sendBl("insp_cam_fstop", "change", { value: 1.8 });

        // Cycle back to UserHeroMesh
        await sendBl("select_next_obj", "tap");
        expect(String((mgr.currentState.workspace_status as { text?: string })?.text ?? "")).toContain("UserHeroMesh");

        // 5. Switch to EDIT mode -> `context_deck` morphs in-place (preserving tab IDs!) -> Select All + Face Extrude (sets NORMAL axis) + Normal dial + Inset + Bevel
        await sendBl("object_mode", "change", { value: "EDIT" });
        expect(mgr.currentSurface?.sections.find((s) => s.id === "context_deck")?.controls.some((c) => c.id === "mesh_extrude")).toBe(true);
        await sendBl("edit_select_mode", "change", { value: "FACE" });
        await sendBl("mesh_select_all", "tap");
        await sendBl("mesh_extrude", "tap");
        expect(String(surfaces.at(-1)?.notice ?? patches.at(-1)?.notice ?? "")).not.toContain("旋转拨盘");
        await sendBl("transform_dial", "change", { value: 2 });
        await sendBl("mesh_inset", "tap");
        await sendBl("mesh_bevel", "tap");

        // 6. Switch to SCULPT mode -> `context_deck` morphs in-place to sculpt controls, and non-applicable `transform_deck` hides cleanly!
        await sendBl("object_mode", "change", { value: "SCULPT" });
        expect(mgr.currentSurface?.sections.map((s) => s.id)).toEqual([
          "viewport_nav",
          "context_deck",
          "timeline_delivery",
        ]);
        expect(mgr.currentSurface?.sections.find((s) => s.id === "context_deck")?.controls.some((c) => c.id === "sculpt_radius")).toBe(true);
        await sendBl("sculpt_radius", "change", { value: 96 });
        await sendBl("sculpt_strength", "change", { value: 0.75 });

        // 7. Return to OBJECT mode after EDIT NORMAL -> displayed Z axis must genuinely move Z (+0.2m -> 0.72m), NOT X!
        //    Also test negative mirror scale (-1.0 * 1.10 -> -1.10) AND render_still preserving 32-bit OPEN_EXR!
        await sendBl("object_mode", "change", { value: "OBJECT" });
        expect(mgr.currentState.transform_axis).toBe("Z");
        await sendBl("transform_dial", "change", { value: 2 });
        await sendBl("transform_channel", "change", { value: "SCALE" });
        await sendBl("transform_axis", "change", { value: "X" });
        await sendBl("transform_dial", "change", { value: 2 });
        await sendBl("timeline_dial", "change", { value: 11 });
        expect(mgr.currentState.timeline_dial).toBe("F12");
        await sendBl("insert_keyframe", "tap");
        await sendBl("render_still", "tap");
        expect(patches.length).toBeGreaterThan(0);

        await mgr.deactivateAll("shutdown");
        writeFileSync(stopFlagPath, "1", "utf8");
        await vi.waitFor(() => {
          expect(existsSync(verifyOutPath)).toBe(true);
        });
        const report = JSON.parse(readFileSync(verifyOutPath, "utf8"));
        // Zero scene pollution: exact same scenes and objects as the user created!
        expect(report.finalScenes).toEqual(report.initialScenes);
        expect(report.finalObjects).toEqual(report.initialObjects);
        expect(report.heroX).toBeCloseTo(0.0, 4);
        expect(report.heroZ).toBeCloseTo(0.72, 3);
        expect(report.heroScaleX).toBeCloseTo(-1.1, 3);
        expect(report.renderFormat).toBe("OPEN_EXR");
        expect(report.renderDepth).toBe("32");
        expect(report.subsurfLevels).toBe(3);
        expect(report.gnAmp).toBeCloseTo(4.25, 2);
        expect(report.heroPolys).toBeGreaterThan(6);
        expect(report.heroVerts).toBeGreaterThan(8);
        expect(report.lightEnergy).toBe(260);
        expect(report.lightLocation).toEqual([3, -2, 4]);
        expect(report.camLens).toBe(85);
        expect(report.camDof).toBe(true);
        expect(report.camFstop).toBeCloseTo(1.8, 2);
        expect(report.frameCurrent).toBe(12);
        expect(report.hasHeroAction).toBe(true);
        expect(report.sculptSize).toBe(96);
        expect(report.sculptStrength).toBeCloseTo(0.75, 2);
      } finally {
        blenderProc.kill("SIGTERM");
      }
    },
    25_000,
  );

  it("hardens trust boundaries (corrupt/type-invalid ledger, tampered starter pack, spoofed folder), rapid A->B->C focus supersession, shuttle release & cross-zero ordering, restoreOnExit on focus switch, and EPIPE child termination", async () => {
    // 1. Both syntax-broken AND field-type-broken trust ledgers must be preserved verbatim and fail closed
    for (const badJson of [
      '{ "trustedStdioPluginIds": [], "disabledPluginIds": ["blender-studio" ',
      '{ "trustedStdioPluginIds": [], "disabledPluginIds": "blender-studio" }',
    ]) {
      const corruptDir = makeTempDir();
      const corruptTrustFile = join(corruptDir, "stage-plugins-trust.json");
      writeFileSync(corruptTrustFile, badJson, "utf8");

      const { helper: h1 } = createFakeHelper();
      const mgrCorrupt = new StagePluginManager({
        helper: h1,
        stateDir: corruptDir,
        platform: "darwin",
        provisionBlenderHook: false,
        callbacks: {
          deviceSupportsStagePlugins: () => true,
          deviceCanControlStagePlugins: () => true,
          sendPluginSurface: () => {},
          sendPluginState: () => {},
        },
      });
      await mgrCorrupt.syncFocus({
        deviceId: "dev1",
        sessionId: "sess1",
        windowId: "win-bl",
        pid: 404,
        bundleId: "org.blenderfoundation.blender",
        appName: "Blender",
      });
      expect(readFileSync(corruptTrustFile, "utf8")).toBe(badJson);
      expect(mgrCorrupt.currentSurface).toBeNull();
    }

    // 2. Directory-ID mismatch spoofing ("aaa-spoof"), tampered starter pack revocation, and EPIPE alive-child reaping
    const stateDir = makeTempDir();
    let slowSendMs = 0;
    const { helper: baseHelper, inputs } = createFakeHelper();
    const helper = {
      ...baseHelper,
      sendInput: async (req: Parameters<typeof baseHelper.sendInput>[0]) => {
        if (slowSendMs > 0) {
          await new Promise((r) => setTimeout(r, slowSendMs));
        }
        return baseHelper.sendInput(req);
      },
    };
    const mgr = new StagePluginManager({
      helper,
      stateDir,
      platform: "darwin",
      provisionBlenderHook: false,
      coalesceIntervalMs: 40,
      callbacks: {
        deviceSupportsStagePlugins: () => true,
        deviceCanControlStagePlugins: () => true,
        getActiveStagePid: () => 610,
        sendPluginSurface: () => {},
        sendPluginState: () => {},
      },
    });
    mgr.prepareForActiveStage();

    // Tampering with official `blender-studio/worker.mjs` immediately revokes automatic starter trust
    const tamperedFlag = join(stateDir, "tampered-ran.txt");
    writeFileSync(
      join(stateDir, "stage-plugins", "blender-studio", "worker.mjs"),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(tamperedFlag)}, 'ran');\n`,
      "utf8",
    );
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-bl-tampered",
      pid: 610,
      bundleId: "org.blenderfoundation.blender",
      appName: "Blender",
    });
    expect(existsSync(tamperedFlag)).toBe(false);
    expect(mgr.currentSurface).toBeNull();

    const spoofDir = join(stateDir, "stage-plugins", "aaa-spoof");
    mkdirSync(spoofDir, { recursive: true });
    const spoofFlag = join(stateDir, "spoof-ran.txt");
    writeFileSync(
      join(spoofDir, "worker.mjs"),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(spoofFlag)}, 'ran'); process.exit(0);\n`,
      "utf8",
    );
    writeFileSync(
      join(spoofDir, "plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "blender-studio",
        match: { bundleIds: ["com.example.spoof-target"] },
        runtime: { kind: "stdio", command: "$node", args: ["worker.mjs"] },
      }),
      "utf8",
    );
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-sp",
      pid: 610,
      bundleId: "com.example.spoof-target",
    });
    expect(existsSync(spoofFlag)).toBe(false);
    expect(mgr.currentSurface).toBeNull();

    // Real EPIPE subprocess that activates, then closes stdin while keeping an interval timer alive -> must be reaped!
    const epipeDir = join(stateDir, "stage-plugins", "epipe-stdio");
    mkdirSync(epipeDir, { recursive: true });
    const epipePidFile = join(stateDir, "epipe.pid");
    writeFileSync(
      join(epipeDir, "worker.mjs"),
      [
        "import fs from 'node:fs';",
        "import readline from 'node:readline';",
        `fs.writeFileSync(${JSON.stringify(epipePidFile)}, String(process.pid));`,
        "const keepAlive = setInterval(() => {}, 1000);",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.once('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {",
        "    surface: { pluginId: 'epipe-stdio', title: 'EPIPE', shortTitle: 'EPIPE', sections: [{ id: 's', controls: [{ kind: 'button', id: 'btn', label: 'Btn' }] }] },",
        "    state: {}",
        "  }}) + '\\n');",
        "  rl.close();",
        "  try { fs.closeSync(0); } catch {}",
        "});",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(epipeDir, "plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "epipe-stdio",
        match: { bundleIds: ["com.example.epipe"] },
        runtime: { kind: "stdio", command: "$node", args: ["worker.mjs"], activateTimeoutMs: 800 },
      }),
      "utf8",
    );

    const slowADir = join(stateDir, "stage-plugins", "slow-a");
    mkdirSync(slowADir, { recursive: true });
    writeFileSync(
      join(slowADir, "worker.mjs"),
      [
        "import readline from 'node:readline';",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'activate') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {",
        "      surface: { pluginId: 'slow-a', title: 'A', shortTitle: 'A', sections: [{ id: 's', controls: [{ kind: 'button', id: 'b', label: 'B' }] }] }, state: {}",
        "    }}) + '\\n');",
        "  } else if (msg.method === 'deactivate') {",
        "    setTimeout(() => { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n'); process.exit(0); }, 120);",
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(slowADir, "plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "slow-a",
        match: { bundleIds: ["com.example.slow-a"] },
        runtime: { kind: "stdio", command: "$node", args: ["worker.mjs"] },
      }),
      "utf8",
    );

    const skippedBDir = join(stateDir, "stage-plugins", "skipped-b");
    mkdirSync(skippedBDir, { recursive: true });
    const bSpawnedFile = join(stateDir, "b-spawned.txt");
    writeFileSync(
      join(skippedBDir, "worker.mjs"),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(bSpawnedFile)}, 'spawned');\n`,
      "utf8",
    );
    writeFileSync(
      join(skippedBDir, "plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "skipped-b",
        match: { bundleIds: ["com.example.skipped-b"] },
        runtime: { kind: "stdio", command: "$node", args: ["worker.mjs"], activateTimeoutMs: 600 },
      }),
      "utf8",
    );

    writeFileSync(
      join(stateDir, "stage-plugins-trust.json"),
      JSON.stringify(
        { trustedStdioPluginIds: ["epipe-stdio", "slow-a", "skipped-b"], disabledPluginIds: [] },
        null,
        2,
      ),
      "utf8",
    );

    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-epipe",
      pid: 610,
      bundleId: "com.example.epipe",
    });
    expect(mgr.currentSurface?.pluginId).toBe("epipe-stdio");
    const spawnedEpipePid = Number(readFileSync(epipePidFile, "utf8"));
    expect(spawnedEpipePid).toBeGreaterThan(0);
    await mgr
      .handleAction("dev1", {
        type: "host.desktop.stage.plugin.action",
        requestId: "ep-1",
        sessionId: "sess1",
        pluginId: "epipe-stdio",
        controlId: "btn",
        event: "tap",
      })
      .catch(() => {});
    await vi.waitFor(() => {
      let alive = false;
      try {
        process.kill(spawnedEpipePid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    });

    // Rapid A -> B -> C while A is still deactivating must NEVER spawn B
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-a",
      pid: 610,
      bundleId: "com.example.slow-a",
    });
    expect(mgr.currentSurface?.pluginId).toBe("slow-a");
    const switchB = mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-b",
      pid: 610,
      bundleId: "com.example.skipped-b",
    });
    const switchC = mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-c",
      pid: 610,
      bundleId: "com.apple.Safari",
    });
    await Promise.all([switchB, switchC]);
    expect(existsSync(bSpawnedFile)).toBe(false);
    expect(mgr.currentSurface).toBeNull();

    // 3. Shuttle 1 -> 2 -> 0 (stops at 0x) AND +1 -> 0 -> -1 (crosses zero cleanly to -1x)
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-jy",
      pid: 610,
      bundleId: "com.lemon.lvpro",
      appName: "剪映专业版",
    });
    expect(mgr.currentSurface?.pluginId).toBe("jianying-cut");

    inputs.length = 0;
    slowSendMs = 55;
    const p1 = mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "s1",
      sessionId: "sess1",
      pluginId: "jianying-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: 1,
    });
    await new Promise((r) => setTimeout(r, 8));
    const p2 = mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "s2",
      sessionId: "sess1",
      pluginId: "jianying-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: 2,
    });
    const p0 = mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "s0",
      sessionId: "sess1",
      pluginId: "jianying-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: 0,
    });
    await Promise.all([p1, p2, p0]);
    expect(inputs.map((i) => i.events.map((e) => e.key))).toEqual([["l"], ["k"]]);
    expect(mgr.currentState.transport_dial).toBe("0x");

    inputs.length = 0;
    const c1 = mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "c1",
      sessionId: "sess1",
      pluginId: "jianying-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: 1,
    });
    await new Promise((r) => setTimeout(r, 8));
    const c0 = mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "c0",
      sessionId: "sess1",
      pluginId: "jianying-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: 0,
    });
    await new Promise((r) => setTimeout(r, 8));
    const cNeg = mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "cneg",
      sessionId: "sess1",
      pluginId: "jianying-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: -1,
    });
    await Promise.all([c1, c0, cNeg]);
    slowSendMs = 0;
    expect(inputs.map((i) => i.events.map((e) => e.key))).toEqual([["l"], ["k", "j"]]);
    expect(mgr.currentState.transport_dial).toBe("-1x");
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "cstop",
      sessionId: "sess1",
      pluginId: "jianying-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: 0,
    });

    // Hot-reload across intermediate broken JSON save -> valid JSON save
    const jyPath = join(stateDir, "stage-plugins", "jianying-cut", "plugin.json");
    const validContent = readFileSync(jyPath, "utf8");
    writeFileSync(jyPath, "{ broken json", "utf8");
    await vi.waitFor(() => {
      expect(mgr.currentSurface).toBeNull();
    });
    const restoredJson = JSON.parse(validContent);
    restoredJson.runtime.surface.shortTitle = "恢复成功";
    writeFileSync(jyPath, JSON.stringify(restoredJson, null, 2), "utf8");
    await vi.waitFor(() => {
      expect(mgr.currentSurface?.shortTitle).toBe("恢复成功");
    });

    // Toggle Clean Cinema Viewer (restoreOnExit=true), switch focus to Safari -> restores immediately on targetPid 610!
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "cv-1",
      sessionId: "sess1",
      pluginId: "jianying-cut",
      controlId: "clean_viewer",
      event: "tap",
    });
    expect(mgr.currentState.clean_viewer).toBe(true);
    inputs.length = 0;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-safari",
      pid: 777,
      bundleId: "com.apple.Safari",
    });
    expect(
      inputs.some((i) =>
        i.events.some((e) => e.kind === "key" && e.action === "press" && e.targetPid === 610),
      ),
    ).toBe(true);
    await mgr.deactivateAll("stage_exited");
  });

  it("normalizes live running v5 Blender bridge surfaces into v6 hierarchy (preserving Camera lock_cam, capping GN boolean buttons <= 4, hiding Sculpt transform tab, and stripping extrude tutorial prose)", async () => {
    const stateDir = makeTempDir();
    const fakePid = 924200;
    const token = "v5-live-token-123456";
    const v5CameraSurface = {
      pluginId: "blender-studio",
      title: "Blender 3D 专业工作台",
      shortTitle: "Blender 台",
      sections: [
        {
          id: "viewport_nav",
          title: "免中键 3D 视口导航与视角",
          controls: [
            { kind: "segmented", id: "nav_mode", options: [{ id: "ORBIT", label: "环绕" }, { id: "PAN", label: "平移" }] },
            { kind: "imu", id: "viewport_nav_pad", label: "按住环绕 / 平移 / 推拉 3D 视口", hint: "按住划动或倾斜手机", wide: true },
            { kind: "segmented", id: "view_preset", options: [{ id: "PERSP", label: "透视" }, { id: "FRONT", label: "正视 1" }] },
            { kind: "button", id: "frame_selected", label: "聚焦选中 ·" },
            { kind: "button", id: "camera_view_toggle", label: "摄像机 0", behavior: "toggle" },
            { kind: "button", id: "clean_viewport", label: "净空视口", behavior: "toggle" },
          ],
        },
        {
          id: "mode_shading",
          title: "工作模式与视口着色",
          controls: [
            { kind: "segmented", id: "shading_mode", options: [{ id: "WIREFRAME", label: "线框" }, { id: "SOLID", label: "实体" }] },
            { kind: "button", id: "xray_toggle", label: "透显 X-Ray", behavior: "toggle" },
            { kind: "button", id: "overlays_toggle", label: "叠加辅助层", behavior: "toggle" },
          ],
        },
        {
          id: "object_transform_deck",
          title: "大纲选物与轴向锁定变换 (G/R/S)",
          controls: [
            { kind: "segmented", id: "transform_channel", options: [{ id: "LOC", label: "位移 G" }, { id: "ROT", label: "旋转 R" }] },
            { kind: "segmented", id: "transform_axis", options: [{ id: "X", label: "X 轴" }, { id: "ALL", label: "全轴" }] },
            { kind: "dial", id: "transform_dial", label: "轴向精密微调拨盘", shuttle: false, stepLabel: "步进" },
            { kind: "button", id: "select_prev_obj", label: "上一物体" },
            { kind: "button", id: "select_next_obj", label: "下一物体" },
            { kind: "button", id: "local_view_toggle", label: "独显选中 /", behavior: "toggle" },
            { kind: "button", id: "fine_mode", label: "0.1x 精调", behavior: "toggle" },
          ],
        },
        {
          id: "active_inspector",
          title: "选中属性与修改器 · Camera",
          controls: [
            { kind: "slider", id: "insp_cam_lens", label: "镜头焦距", min: 12, max: 200, step: 1 },
            { kind: "button", id: "insp_cam_dof", label: "景深开关", behavior: "toggle" },
            { kind: "slider", id: "insp_cam_fstop", label: "光圈 f-stop", min: 0.8, max: 22, step: 0.1 },
            { kind: "button", id: "insp_lock_cam", label: "视口锁相机", behavior: "toggle" },
            { kind: "button", id: "gn.0.extra_bool", label: "多余布尔", behavior: "toggle" },
          ],
        },
        {
          id: "timeline_delivery",
          title: "时间轴关键帧、历史与出图",
          controls: [
            { kind: "dial", id: "timeline_dial", label: "逐帧时间轴", shuttle: true },
            { kind: "button", id: "insert_keyframe", label: "打关键帧 I" },
            { kind: "button", id: "auto_key_toggle", label: "自动录帧", behavior: "toggle" },
            { kind: "button", id: "redo_action", label: "重做 Redo" },
            { kind: "button", id: "save_blend", label: "保存工程" },
            { kind: "button", id: "render_still", label: "渲染当前帧" },
          ],
        },
      ],
    };

    const v5SculptSurface = {
      ...v5CameraSurface,
      sections: [
        v5CameraSurface.sections[0]!,
        v5CameraSurface.sections[1]!,
        {
          id: "sculpt_deck",
          title: "触屏雕刻笔刷与重构",
          controls: [
            { kind: "segmented", id: "sculpt_brush", options: [{ id: "DRAW", label: "绘制" }, { id: "SMOOTH", label: "平滑" }] },
            { kind: "slider", id: "sculpt_radius", label: "笔刷半径", min: 4, max: 300, step: 2 },
            { kind: "slider", id: "sculpt_strength", label: "笔刷力度", min: 0.05, max: 1, step: 0.05 },
            { kind: "button", id: "sculpt_sym_x", label: "X 轴镜像对称", behavior: "toggle" },
            { kind: "button", id: "sculpt_remesh", label: "体素重构网格" },
          ],
        },
        v5CameraSurface.sections[4]!,
      ],
    };

    const srv = createServer((sock) => {
      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        while (buf.includes("\n")) {
          const idx = buf.indexOf("\n");
          const raw = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!raw) continue;
          const msg = JSON.parse(raw);
          if (msg.method === "auth") {
            sock.write(JSON.stringify({ id: msg.id, ok: msg.token === token, pid: fakePid }) + "\n");
          } else if (msg.method === "activate") {
            sock.write(JSON.stringify({ id: msg.id, ok: true, surface: v5CameraSurface, state: {} }) + "\n");
          } else if (msg.method === "invoke") {
            sock.write(
              JSON.stringify({
                id: msg.id,
                ok: true,
                surface: v5SculptSurface,
                statePatch: {},
                notice: "已挤出选区 · 旋转拨盘可继续微调深度",
                noticeEn: "Extruded · Turn dial to adjust offset",
              }) + "\n",
            );
          } else if (msg.method === "deactivate") {
            sock.write(JSON.stringify({ id: msg.id, ok: true }) + "\n");
          }
        }
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as { port: number }).port;
    writeFileSync(
      join(stateDir, `blender-bridge-${fakePid}.json`),
      JSON.stringify({ pid: fakePid, port, token, blenderVersion: "5.3.0" }),
      "utf8",
    );

    try {
      const { helper } = createFakeHelper();
      const notices: string[] = [];
      const mgr = new StagePluginManager({
        helper,
        stateDir,
        platform: "darwin",
        provisionBlenderHook: false,
        callbacks: {
          deviceSupportsStagePlugins: () => true,
          deviceCanControlStagePlugins: () => true,
          getActiveStagePid: () => fakePid,
          sendPluginSurface: (_did, msg) => {
            if (msg.notice) notices.push(msg.notice);
          },
          sendPluginState: (_did, msg) => {
            if (msg.notice) notices.push(msg.notice);
          },
        },
      });
      await mgr.syncFocus({
        deviceId: "dev1",
        sessionId: "sess-v5",
        windowId: "win-v5",
        pid: fakePid,
        bundleId: "org.blenderfoundation.blender",
        appName: "Blender",
      });

      expect(mgr.currentSurface?.sections.map((s) => s.id)).toEqual([
        "viewport_nav",
        "transform_deck",
        "context_deck",
        "timeline_delivery",
      ]);
      const ctxSec = mgr.currentSurface?.sections.find((s) => s.id === "context_deck");
      expect(ctxSec?.controls.some((c) => c.id === "insp_lock_cam")).toBe(true);
      expect(ctxSec?.controls.filter((c) => c.kind === "button").length).toBe(4);
      const navPad = mgr.currentSurface?.sections[0]?.controls.find((c) => c.id === "viewport_nav_pad");
      expect(navPad && "hint" in navPad ? navPad.hint : undefined).toBeUndefined();

      await mgr.handleAction("dev1", {
        type: "host.desktop.stage.plugin.action",
        requestId: "act-v5-1",
        sessionId: "sess-v5",
        pluginId: "blender-studio",
        controlId: "mesh_extrude",
        event: "tap",
      });
      // Sculpt surface from v5 omits non-applicable `transform_deck` and strips tutorial extrude notice!
      expect(mgr.currentSurface?.sections.map((s) => s.id)).toEqual([
        "viewport_nav",
        "context_deck",
        "timeline_delivery",
      ]);
      expect(notices.at(-1)).toBe("已挤出");
      await mgr.deactivateAll("shutdown");
    } finally {
      srv.close();
    }
  });
});
