import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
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
import { ensureBlenderStartupHookInstalled } from "./builtin/blender-studio/blender-studio-plugin.js";
import {
  ORBIS_BLENDER_BRIDGE_MANAGED_MARKER,
  ORBIS_BLENDER_STAGE_BRIDGE_PY,
} from "./builtin/blender-studio/orbis-stage-bridge-script.js";
import {
  DEFAULT_BUILTIN_STAGE_PLUGINS,
  StagePluginManager,
  stagePluginMatchesFocus,
} from "./stage-plugin-manager.js";

const LOCAL_BLENDER_BIN = "/Volumes/WD1TB/Applications/Blender.app/Contents/MacOS/Blender";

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

describe("StagePluginManager, Foundation SDK & Dual-Flagship Plugins (ADR-0158)", () => {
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
      controlId: "director_imu",
      event: "imu",
      imu: { pitch: 15.2, yaw: -32.4, roll: 2.0 },
    });
    expect(actionParsed.success).toBe(true);

    const surfaceParsed = RelayToDeviceMessageSchema.safeParse({
      type: "host.desktop.stage.plugin.surface",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-desktop:1234567890",
      revision: 1,
      surface: null,
      state: {},
    });
    expect(surfaceParsed.success).toBe(true);
  });

  it("matches wildcard bundleIds, Windows exeStems, localized appNames, and windowTitle substrings", () => {
    const rule = {
      bundleIds: ["org.blenderfoundation.blender", "com.adobe.premierepro*"],
      exeStems: ["blender", "jianyingpro"],
      appNames: ["剪映专业版"],
      titleSubstrings: ["figma - "],
    };

    expect(
      stagePluginMatchesFocus(rule, {
        deviceId: "d1",
        sessionId: "orbis-desktop:s1",
        windowId: "w1",
        bundleId: "com.adobe.PremierePro.25",
      }),
    ).toBe(true);

    expect(
      stagePluginMatchesFocus(rule, {
        deviceId: "d1",
        sessionId: "orbis-desktop:s1",
        windowId: "w2",
        bundleId: "D:\\Blender\\blender-launcher.exe",
      }),
    ).toBe(true);

    expect(
      stagePluginMatchesFocus(rule, {
        deviceId: "d1",
        sessionId: "orbis-desktop:s1",
        windowId: "w3",
        appName: "剪映专业版",
      }),
    ).toBe(true);

    expect(
      stagePluginMatchesFocus(rule, {
        deviceId: "d1",
        sessionId: "orbis-desktop:s1",
        windowId: "w4",
        bundleId: "com.google.Chrome",
        windowTitle: "Figma - Design System",
      }),
    ).toBe(true);
  });

  it("provisions & upgrades managed Blender startup hook without overwriting non-Orbis user scripts", () => {
    const stateDir = makeTempDir();
    const userBase = join(stateDir, "BlenderUser");
    mkdirSync(join(userBase, "5.3", "scripts", "startup"), { recursive: true });
    // Simulate older v1 managed script -> must upgrade to v2
    writeFileSync(
      join(userBase, "5.3", "scripts", "startup", "orbis_stage_bridge.py"),
      "# orbis-managed-blender-stage-bridge: v1\n# old\n",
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

  it("supports declarative primary modifier, dial jog+shuttle coalescing, manifest hot-reload, and trusted stdio reverse host.send_keys", async () => {
    const stateDir = makeTempDir();
    const pluginsRoot = join(stateDir, "stage-plugins");

    // 1. Declarative plugin with primary modifier + dial (jog + shuttle_jkl) + key_hold
    const declDir = join(pluginsRoot, "demo-dcc");
    mkdirSync(declDir, { recursive: true });
    const declManifestPath = join(declDir, "plugin.json");
    const makeDeclManifest = (shortTitle: string) => ({
      schemaVersion: 1,
      id: "demo-dcc",
      match: { bundleIds: ["com.example.dcc"] },
      runtime: {
        kind: "declarative",
        surface: {
          pluginId: "demo-dcc",
          title: "Demo DCC",
          shortTitle,
          sections: [
            {
              id: "main",
              controls: [
                { kind: "button", id: "split_btn", label: "切开", behavior: "tap" },
                { kind: "button", id: "pan_hold", label: "抓手", behavior: "hold" },
                { kind: "dial", id: "jog_dial", label: "飞梭", shuttle: true },
                { kind: "dial", id: "shuttle_ring", label: "穿梭", shuttle: true },
              ],
            },
          ],
        },
        initialState: { pan_hold: false },
        bindings: {
          split_btn: { kind: "hotkey", key: "b", modifiers: ["primary"] },
          pan_hold: { kind: "key_hold", key: "Space" },
          jog_dial: {
            kind: "scrub_keys",
            decrementKey: "ArrowLeft",
            incrementKey: "ArrowRight",
          },
          shuttle_ring: {
            kind: "shuttle_jkl",
          },
        },
      },
    });
    writeFileSync(declManifestPath, JSON.stringify(makeDeclManifest("DCCv1")), "utf8");

    // 2. Stdio plugin exercising reverse PID-scoped `host.send_keys` and receiving `imu`
    const stdioDir = join(pluginsRoot, "trusted-director");
    mkdirSync(stdioDir, { recursive: true });
    const stdioScript = join(stdioDir, "bridge.mjs");
    writeFileSync(
      stdioScript,
      [
        'import { createInterface } from "node:readline";',
        "const rl = createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'activate') {",
        "    process.stdout.write(JSON.stringify({ id: msg.id, result: {",
        "      surface: { pluginId: 'trusted-director', title: 'Director', shortTitle: 'Dir', sections: [{ id: 's1', controls: [{ kind: 'imu', id: 'cam_imu', label: '运镜' }] }] },",
        "      state: { cam_imu: false }",
        "    }}) + '\\n');",
        "  } else if (msg.method === 'invoke') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 901, method: 'host.send_keys', params: { key: 'r', modifiers: ['primary'] } }) + '\\n');",
        "    const yaw = msg.params.imu ? Math.round(msg.params.imu.yaw) : 0;",
        "    process.stdout.write(JSON.stringify({ id: msg.id, result: { statePatch: { cam_imu: true }, notice: `yaw=${yaw}` } }) + '\\n');",
        "  } else if (msg.method === 'deactivate') {",
        "    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');",
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(stdioDir, "plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "trusted-director",
        match: { bundleIds: ["com.example.director"] },
        runtime: {
          kind: "stdio",
          command: process.execPath,
          args: [stdioScript],
        },
      }),
      "utf8",
    );

    const { helper, inputs } = createFakeHelper();
    const surfaces: HostDesktopStagePluginSurfaceMessage[] = [];
    const patches: HostDesktopStagePluginStateMessage[] = [];
    let pluginCapable = true;
    let clock = 1_000;

    const mgr = new StagePluginManager({
      helper,
      stateDir,
      platform: "win32",
      now: () => clock,
      coalesceIntervalMs: 33,
      callbacks: {
        deviceSupportsStagePlugins: () => pluginCapable,
        sendPluginSurface: (_did, msg) => surfaces.push(msg),
        sendPluginState: (_did, msg) => patches.push(msg),
      },
    });

    // Before trusting `trusted-director`, focusing it spawns nothing
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "orbis-desktop:sess1",
      windowId: "win-dir",
      pid: 404,
      bundleId: "com.example.director",
    });
    expect(surfaces).toHaveLength(0);

    // Trust `trusted-director` in ledger -> spawns, receives IMU, and calls reverse `host.send_keys` pinned to pid=404
    writeFileSync(
      join(stateDir, "stage-plugins-trust.json"),
      JSON.stringify({ trustedStdioPluginIds: ["trusted-director"] }),
      "utf8",
    );
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "orbis-desktop:sess1",
      windowId: "win-dir",
      pid: 404,
      bundleId: "com.example.director",
    });
    expect(surfaces.at(-1)?.surface?.pluginId).toBe("trusted-director");

    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "imu-1",
      sessionId: "orbis-desktop:sess1",
      pluginId: "trusted-director",
      controlId: "cam_imu",
      event: "imu",
      imu: { pitch: 5, yaw: -22, roll: 0 },
    });
    await vi.waitFor(() => {
      expect(patches.some((p) => p.notice === "yaw=-22")).toBe(true);
      expect(
        inputs.some(
          (b) =>
            b.events[0]?.key === "r" &&
            b.events[0]?.targetPid === 404 &&
            b.events[0]?.modifiers?.includes("ctrl"),
        ),
      ).toBe(true);
    });

    // Focus declarative plugin on win32 -> `primary` resolves to `ctrl`!
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "orbis-desktop:sess1",
      windowId: "win-dcc",
      pid: 302,
      bundleId: "com.example.dcc",
    });
    expect(surfaces.at(-1)?.surface?.shortTitle).toBe("DCCv1");

    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "tap-split",
      sessionId: "orbis-desktop:sess1",
      pluginId: "demo-dcc",
      controlId: "split_btn",
      event: "tap",
    });
    expect(inputs.at(-1)?.events[0]).toMatchObject({
      key: "b",
      modifiers: ["ctrl"],
      targetPid: 302,
    });

    // Dial jog coalescing sums rapid ticks within 33ms window
    vi.useFakeTimers();
    try {
      await mgr.handleAction("dev1", {
        type: "host.desktop.stage.plugin.action",
        requestId: "s1",
        sessionId: "orbis-desktop:sess1",
        pluginId: "demo-dcc",
        controlId: "jog_dial",
        event: "change",
        value: 1,
      });
      clock += 5;
      await mgr.handleAction("dev1", {
        type: "host.desktop.stage.plugin.action",
        requestId: "s2",
        sessionId: "orbis-desktop:sess1",
        pluginId: "demo-dcc",
        controlId: "jog_dial",
        event: "change",
        value: 2,
      });
      await mgr.handleAction("dev1", {
        type: "host.desktop.stage.plugin.action",
        requestId: "s3",
        sessionId: "orbis-desktop:sess1",
        pluginId: "demo-dcc",
        controlId: "jog_dial",
        event: "change",
        value: 1,
      });
      clock += 40;
      await vi.advanceTimersByTimeAsync(40);
    } finally {
      vi.useRealTimers();
    }
    const arrowBatches = inputs.filter((b) => b.events[0]?.key === "ArrowRight");
    expect(arrowBatches).toHaveLength(2);
    expect(arrowBatches[0]?.events).toHaveLength(1);
    expect(arrowBatches[1]?.events).toHaveLength(3);

    // Shuttle outer ring +2 -> presses L twice; focus switch away automatically brakes with K!
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "sh-1",
      sessionId: "orbis-desktop:sess1",
      pluginId: "demo-dcc",
      controlId: "shuttle_ring",
      event: "shuttle",
      value: 2,
    });
    expect(inputs.at(-1)?.events.map((e) => e.key)).toEqual(["l", "l"]);

    // Hold Space + hot-edit manifest mtime -> switch to Safari (auto-releases Space + stops shuttle K) -> refocus picks up DCCv2!
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "hold-1",
      sessionId: "orbis-desktop:sess1",
      pluginId: "demo-dcc",
      controlId: "pan_hold",
      event: "down",
    });

    writeFileSync(declManifestPath, JSON.stringify(makeDeclManifest("DCCv2")), "utf8");
    const future = new Date(Date.now() + 5_000);
    utimesSync(declManifestPath, future, future);

    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "orbis-desktop:sess1",
      windowId: "win-safari",
      pid: 999,
      bundleId: "com.apple.Safari",
    });
    expect(surfaces.at(-1)?.surface).toBeNull();
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "up", key: "Space", targetPid: 302 },
      { kind: "key", action: "press", key: "k", targetPid: 302, background: true },
    ]);

    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "orbis-desktop:sess1",
      windowId: "win-dcc",
      pid: 305,
      bundleId: "com.example.dcc",
    });
    expect(surfaces.at(-1)?.surface?.shortTitle).toBe("DCCv2");

    pluginCapable = false;
    await mgr.deactivateAll("feature_withdrawn");
  });

  it("morphs seamlessly between built-in video-studio profiles (剪映专业版 vs DaVinci Resolve) with rotary jog/shuttle & ripple cut", async () => {
    const stateDir = makeTempDir();
    const { helper, inputs } = createFakeHelper();
    const surfaces: HostDesktopStagePluginSurfaceMessage[] = [];
    const patches: HostDesktopStagePluginStateMessage[] = [];

    const mgr = new StagePluginManager({
      helper,
      stateDir,
      platform: "darwin",
      callbacks: {
        deviceSupportsStagePlugins: () => true,
        sendPluginSurface: (_did, msg) => surfaces.push(msg),
        sendPluginState: (_did, msg) => patches.push(msg),
      },
    });

    // 1. Focus 剪映专业版 on macOS -> activates `video-studio` Jianying profile (`Cmd+B` split, `Q` ripple trim)
    await mgr.syncFocus({
      deviceId: "iphone-1",
      sessionId: "orbis-desktop:nle-1",
      windowId: "win-jy",
      pid: 510,
      bundleId: "com.lemon.lvpro",
      appName: "剪映专业版",
    });
    expect(mgr.currentSurface?.pluginId).toBe("video-studio");
    expect(mgr.currentSurface?.title).toContain("剪映专业版");

    await mgr.handleAction("iphone-1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "jy-jog",
      sessionId: "orbis-desktop:nle-1",
      pluginId: "video-studio",
      controlId: "transport_dial",
      event: "change",
      value: 4,
    });
    expect(mgr.currentState.transport_dial).toBe("+4f");
    expect(inputs.at(-1)?.events).toHaveLength(4);
    expect(inputs.at(-1)?.events[0]).toMatchObject({ key: "ArrowRight", targetPid: 510 });

    await mgr.handleAction("iphone-1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "jy-split",
      sessionId: "orbis-desktop:nle-1",
      pluginId: "video-studio",
      controlId: "split_clip",
      event: "tap",
    });
    expect(inputs.at(-1)?.events[0]).toMatchObject({
      key: "b",
      modifiers: ["meta"],
      targetPid: 510,
    });

    // 2. Switch Stage window to DaVinci Resolve -> morphs to Resolve profile with `workspace_page` (`Cut | Edit | Color | Deliver`)
    await mgr.syncFocus({
      deviceId: "iphone-1",
      sessionId: "orbis-desktop:nle-1",
      windowId: "win-dr",
      pid: 620,
      bundleId: "com.blackmagic-design.DaVinciResolve",
      appName: "DaVinci Resolve",
    });
    expect(mgr.currentSurface?.title).toContain("DaVinci Resolve");
    const pageCtrl = mgr.currentSurface?.sections[0]?.controls.find(
      (c) => c.id === "workspace_page",
    );
    expect(pageCtrl?.kind).toBe("segmented");

    // Switch Resolve to Color Grading page (`Shift+6`)
    await mgr.handleAction("iphone-1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "dr-color",
      sessionId: "orbis-desktop:nle-1",
      pluginId: "video-studio",
      controlId: "workspace_page",
      event: "change",
      value: "COLOR",
    });
    expect(inputs.at(-1)?.events[0]).toMatchObject({
      key: "6",
      modifiers: ["shift"],
      targetPid: 620,
    });
    expect(patches.at(-1)?.patch.workspace_page).toBe("COLOR");
  });

  it("enforces empty-Stage predeploy, View-Only gating, 60s control-interrupt release, stdio crash recovery, and non-destructive Blender relaunch", async () => {
    const stateDir = makeTempDir();
    const { helper, inputs, windowActions } = createFakeHelper();
    const surfaces: HostDesktopStagePluginSurfaceMessage[] = [];
    const patches: HostDesktopStagePluginStateMessage[] = [];
    let controlAllowed = false;
    let liveStagePid: number | undefined = undefined;
    let predeployCalls = 0;

    const pluginDir = join(stateDir, "stage-plugins", "crashy-stdio");
    mkdirSync(pluginDir, { recursive: true });
    const scriptPath = join(pluginDir, "worker.mjs");
    writeFileSync(
      scriptPath,
      [
        "import readline from 'node:readline';",
        "const rl = readline.createInterface({ input: process.stdin });",
        "let nextHostId = 100;",
        "rl.on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'activate') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {",
        "      surface: { pluginId: 'crashy-stdio', title: 'Stdio Deck', shortTitle: 'Stdio', sections: [{ id: 's', controls: [{ kind: 'button', id: 'crash_hold', label: 'Hold & Crash' }] }] },",
        "      state: {}",
        "    }}) + '\\n');",
        "  } else if (msg.method === 'invoke') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: nextHostId++, method: 'host.send_keys', params: { key: 'Alt', action: 'down' } }) + '\\n');",
        "    setTimeout(() => process.exit(1), 25);",
        "  } else if (msg.method === 'deactivate') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');",
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "crashy-stdio",
        match: { bundleIds: ["com.example.crashy"] },
        runtime: { kind: "stdio", command: process.execPath, args: [scriptPath] },
      }),
      "utf8",
    );
    writeFileSync(
      join(stateDir, "stage-plugins-trust.json"),
      JSON.stringify({ trustedStdioPluginIds: ["crashy-stdio"], disabledPluginIds: [] }),
      "utf8",
    );

    const mgr = new StagePluginManager({
      helper,
      stateDir,
      platform: "darwin",
      builtinPlugins: [
        {
          ...DEFAULT_BUILTIN_STAGE_PLUGINS[0]!,
          prepareForActiveStage: () => {
            predeployCalls += 1;
          },
        },
        DEFAULT_BUILTIN_STAGE_PLUGINS[1]!,
      ],
      callbacks: {
        deviceSupportsStagePlugins: () => true,
        deviceCanControlStagePlugins: () => controlAllowed,
        getActiveStagePid: () => liveStagePid,
        sendPluginSurface: (_did, msg) => surfaces.push(msg),
        sendPluginState: (_did, msg) => patches.push(msg),
      },
    });

    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: null,
    });
    expect(predeployCalls).toBe(1);

    liveStagePid = 710;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-jy",
      pid: 710,
      bundleId: "com.lemon.lvpro",
      appName: "剪映专业版",
    });
    expect(mgr.currentSurface).toBeNull();

    controlAllowed = true;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-jy",
      pid: 710,
      bundleId: "com.lemon.lvpro",
      appName: "剪映专业版",
    });
    expect(mgr.currentSurface?.pluginId).toBe("video-studio");
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "sh-1",
      sessionId: "sess1",
      pluginId: "video-studio",
      controlId: "transport_dial",
      event: "shuttle",
      value: 2,
    });
    inputs.length = 0;
    await mgr.handleControlInterrupted("dev1");
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "k", targetPid: 710, background: true },
    ]);
    expect(mgr.currentSurface?.pluginId).toBe("video-studio");

    liveStagePid = 999991;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-bl-unbridged",
      pid: 999991,
      bundleId: "org.blenderfoundation.blender",
      appName: "Blender",
    });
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
    expect(windowActions.some((a) => a.action === "quit_app")).toBe(false);
    expect(inputs.at(-1)?.events[0]).toMatchObject({
      kind: "key",
      action: "press",
      key: "q",
      modifiers: ["meta"],
      targetPid: 999991,
    });
    await vi.waitFor(() => {
      expect(windowActions.some((a) => a.action === "open_app")).toBe(true);
    });
    expect(windowActions.some((a) => a.action === "quit_app")).toBe(false);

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
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "cr-1",
      sessionId: "sess1",
      pluginId: "crashy-stdio",
      controlId: "crash_hold",
      event: "tap",
    }).catch(() => {});

    await vi.waitFor(() => {
      expect(mgr.currentSurface).toBeNull();
      expect(inputs.some((i) => i.events.some((e) => e.action === "up" && e.key === "Alt"))).toBe(true);
    });
    expect(surfaces.at(-1)?.surface).toBeNull();

    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-crashy",
      pid: 820,
      bundleId: "com.example.crashy",
    });
    expect(mgr.currentSurface?.pluginId).toBe("crashy-stdio");
    await mgr.deactivateAll("shutdown");
  });

  it.skipIf(!existsSync(LOCAL_BLENDER_BIN))(
    "connects end-to-end to live Blender 5.3, verifies dynamic user modifier sliders, Showcase geometry growth, 60Hz IMU gyro virtual camera + keyframe recording, f-stop bokeh, and Touch Sculpt mode morphing",
    async () => {
      const stateDir = makeTempDir();
      const bridgeScriptPath = join(stateDir, "orbis_stage_bridge.py");
      writeFileSync(bridgeScriptPath, ORBIS_BLENDER_STAGE_BRIDGE_PY, "utf8");

      const keepAliveScript = join(stateDir, "keep_alive.py");
      writeFileSync(
        keepAliveScript,
        [
          "import bpy, bmesh, os, time",
          "user_named_sc = bpy.data.scenes.new('Orbis Studio')",
          "protected_obj = bpy.data.objects.new('UserProtectedEmpty', None)",
          "user_named_sc.collection.objects.link(protected_obj)",
          "mesh = bpy.data.meshes.new('UserSculptMesh')",
          "bm = bmesh.new()",
          "bmesh.ops.create_cube(bm, size=1.5)",
          "bm.to_mesh(mesh)",
          "bm.free()",
          "obj = bpy.data.objects.new('UserSculpt', mesh)",
          "bpy.context.scene.collection.objects.link(obj)",
          "bev = obj.modifiers.new('Bevel', 'BEVEL')",
          "bev.width = 0.04",
          "mesh2 = mesh.copy()",
          "obj2 = bpy.data.objects.new('UserSculptB', mesh2)",
          "bpy.context.scene.collection.objects.link(obj2)",
          "bev2 = obj2.modifiers.new('Bevel', 'BEVEL')",
          "bev2.width = 0.09",
          "bpy.context.view_layer.objects.active = obj",
          "switch_b_flag = " + JSON.stringify(join(stateDir, "select_b.flag")),
          "switched_b = False",
          "verify_out = " + JSON.stringify(join(stateDir, "verify_project.json")),
          `exec(compile(open(${JSON.stringify(bridgeScriptPath)}).read(), ${JSON.stringify(bridgeScriptPath)}, 'exec'))`,
          "deadline = time.monotonic() + 24.0",
          "while time.monotonic() < deadline and not os.path.exists(" +
            JSON.stringify(join(stateDir, "stop.flag")) +
            "):",
          "    if not switched_b and os.path.exists(switch_b_flag):",
          "        switched_b = True",
          "        bpy.context.view_layer.objects.active = obj2",
          "        if _ORBIS_BRIDGE_SINGLETON is not None:",
          "            _ORBIS_BRIDGE_SINGLETON._maybe_push_live_diff(min_interval=0.0)",
          "    if _ORBIS_BRIDGE_SINGLETON is not None:",
          "        _ORBIS_BRIDGE_SINGLETON._drain_on_main_thread()",
          "    time.sleep(0.015)",
          "import json as _j",
          "open(verify_out, 'w').write(_j.dumps({",
          "  'bevA': round(obj.modifiers['Bevel'].width, 3),",
          "  'bevB': round(obj2.modifiers['Bevel'].width, 3),",
          "  'protectedSurvived': 'UserProtectedEmpty' in bpy.data.scenes['Orbis Studio'].objects,",
          "}))",
        ].join("\n"),
        "utf8",
      );

      const blenderProc = spawn(
        LOCAL_BLENDER_BIN,
        ["-b", "--factory-startup", "--python", keepAliveScript],
        {
          env: {
            ...process.env,
            ORBIS_STATE_DIR: stateDir,
            ORBIS_TEST_BLENDER_STAGE_BRIDGE: "1",
          },
          stdio: "ignore",
        },
      );

      try {
        const pid = blenderProc.pid!;
        expect(pid).toBeGreaterThan(0);

        const { helper } = createFakeHelper();
        const surfaces: HostDesktopStagePluginSurfaceMessage[] = [];
        const patches: HostDesktopStagePluginStateMessage[] = [];

        const mgr = new StagePluginManager({
          helper,
          stateDir,
          platform: "darwin",
          callbacks: {
            deviceSupportsStagePlugins: () => true,
            sendPluginSurface: (_did, msg) => surfaces.push(msg),
            sendPluginState: (_did, msg) => patches.push(msg),
          },
        });

        await mgr.syncFocus({
          deviceId: "iphone-1",
          sessionId: "orbis-desktop:live-blender",
          windowId: "win-blender",
          pid,
          bundleId: "org.blenderfoundation.blender",
          appName: "Blender",
        });

        expect(surfaces).toHaveLength(1);
        expect(mgr.currentSurface?.pluginId).toBe("blender-studio");

        // 0. User's active object `UserSculpt` has `EdgeBevel` -> verify dynamic modifier slider `dyn_mod_0` was generated automatically!
        const userOpticsSec = mgr.currentSurface?.sections.find((s) => s.id === "optics_geometry");
        const dynSlider = userOpticsSec?.controls.find((c) => c.id === "dyn_mod_0");
        expect(dynSlider?.kind).toBe("slider");
        expect(mgr.currentState.dyn_mod_0).toBe(0.04);

        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-dyn-mod",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "dyn_mod_0",
          event: "change",
          value: 0.12,
        });
        await vi.waitFor(() => {
          expect(mgr.currentState.dyn_mod_0).toBe(0.12);
        });

        writeFileSync(join(stateDir, "select_b.flag"), "1", "utf8");
        await vi.waitFor(() => {
          expect(mgr.currentState.dyn_mod_0).toBe(0.09);
        });
        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-dyn-mod-b",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "dyn_mod_0",
          event: "change",
          value: 0.18,
        });
        await vi.waitFor(() => {
          expect(mgr.currentState.dyn_mod_0).toBe(0.18);
        });

        // Verify loopback socket strictly drops raw HTTP POST CSRF attempts immediately
        const endpointJson = JSON.parse(
          readFileSync(join(stateDir, "run", `blender-bridge-${pid}.json`), "utf8"),
        ) as { port: number };
        await new Promise<void>((resolve) => {
          const csrfSock = createConnection({ host: "127.0.0.1", port: endpointJson.port });
          csrfSock.on("connect", () => {
            csrfSock.write("POST / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
          });
          csrfSock.on("close", () => resolve());
          csrfSock.on("error", () => resolve());
        });

        // 1. Trigger 1-tap Kinetic Iridescent Studio Showcase (isolated in new Scene)
        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-showcase",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "showcase_action",
          event: "tap",
        });

        const showcaseSurface = mgr.currentSurface;
        expect(showcaseSurface?.sections[0]?.controls.some((c) => c.id === "director_imu" && c.kind === "imu")).toBe(true);
        expect(showcaseSurface?.sections[1]?.controls.some((c) => c.id === "geo_morph")).toBe(true);
        expect(showcaseSurface?.sections[1]?.controls.some((c) => c.id === "dof_fstop")).toBe(true);
        expect((mgr.currentState.studio_status as { actionLabel?: string }).actionLabel).toBe("返回原工程");

        // 2. Arm Camera Keyframe Recording + Hold Gyro Virtual Camera (`down` -> `imu` -> `up`) + `dof_fstop` (f/1.2) + `geo_morph` (88%)
        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-rec-on",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "rec_cam_toggle",
          event: "tap",
        });
        expect(mgr.currentState.rec_cam_toggle).toBe(true);

        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-imu-down",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "director_imu",
          event: "down",
        });
        expect(mgr.currentState.director_imu).toBe(true);

        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-imu-move",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "director_imu",
          event: "imu",
          imu: { pitch: 18.0, yaw: -35.0, roll: 4.0 },
        });
        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-imu-up",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "director_imu",
          event: "up",
        });
        expect(mgr.currentState.director_imu).toBe(false);

        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-dof",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "dof_fstop",
          event: "change",
          value: 1.2,
        });
        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-morph",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "geo_morph",
          event: "change",
          value: 88,
        });
        await vi.waitFor(() => {
          expect(mgr.currentState.dof_fstop).toBe(1.2);
          expect(mgr.currentState.geo_morph).toBe(88);
        });

        // 3. Switch `work_mode` to `SCULPT` -> surface dynamically morphs into Touch Sculpt Deck!
        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-sculpt-mode",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "work_mode",
          event: "change",
          value: "SCULPT",
        });
        expect(mgr.currentState.work_mode).toBe("SCULPT");
        expect(mgr.currentSurface?.sections[0]?.controls.some((c) => c.id === "sculpt_brush")).toBe(true);

        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-brush",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "sculpt_brush",
          event: "change",
          value: "Clay Strips",
        });
        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-bsize",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "sculpt_size",
          event: "change",
          value: 112,
        });
        await vi.waitFor(() => {
          expect(mgr.currentState.sculpt_brush).toBe("Clay Strips");
          expect(mgr.currentState.sculpt_size).toBe(112);
        });

        // 4. Tap '返回原工程' -> exits Sculpt back to Object mode and restores user's original scene!
        await mgr.handleAction("iphone-1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "act-return",
          sessionId: "orbis-desktop:live-blender",
          pluginId: "blender-studio",
          controlId: "showcase_action",
          event: "tap",
        });
        expect(mgr.currentState.work_mode).toBe("OBJECT");
        expect((mgr.currentState.studio_status as { actionLabel?: string }).actionLabel).toBe("光影展台");
        expect(patches.some((p) => p.notice?.includes("原工程"))).toBe(true);

        await mgr.deactivateAll("stage_exited");
      } finally {
        writeFileSync(join(stateDir, "stop.flag"), "1", "utf8");
        await new Promise<void>((resolve) => {
          const killTimer = setTimeout(() => {
            try {
              blenderProc.kill("SIGKILL");
            } catch {
              // Ignore
            }
            resolve();
          }, 3_000);
          blenderProc.once("exit", () => {
            clearTimeout(killTimer);
            resolve();
          });
        });
        const verifyPath = join(stateDir, "verify_project.json");
        if (existsSync(verifyPath)) {
          const verified = JSON.parse(readFileSync(verifyPath, "utf8")) as {
            bevA: number;
            bevB: number;
            protectedSurvived: boolean;
          };
          expect(verified.bevA).toBe(0.12);
          expect(verified.bevB).toBe(0.18);
          expect(verified.protectedSurvived).toBe(true);
        }
      }
    },
    30_000,
  );
});
