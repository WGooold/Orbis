import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
import {
  ensureBlenderStartupHookInstalled,
  ORBIS_BLENDER_BRIDGE_MANAGED_MARKER,
  ORBIS_BLENDER_STAGE_BRIDGE_PY,
} from "./starter-packs/blender-stdio-pack.js";
import { StagePluginManager, stagePluginMatchesFocus } from "./stage-plugin-manager.js";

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

describe("StagePluginManager Pure Open Foundation & Starter Plugin Packs (ADR-0158)", () => {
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
      surface: {
        pluginId: "video-cut",
        title: "视频飞梭快剪台",
        shortTitle: "快剪台",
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

  it("provisions & upgrades managed Blender startup hook without overwriting non-Orbis user scripts", () => {
    const userBase = makeTempDir();
    mkdirSync(join(userBase, "5.3", "scripts", "startup"), { recursive: true });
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

  it("seeds pure external declarative NLE packs on disk, morphs between 剪映 and DaVinci Resolve, and live-hot-reloads edited plugin.json without clobbering user edits", async () => {
    const stateDir = makeTempDir();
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

    // Verify starter packs materialized as real standalone plugin.json files on disk!
    const videoCutManifestPath = join(stateDir, "stage-plugins", "video-cut", "plugin.json");
    const davinciManifestPath = join(stateDir, "stage-plugins", "davinci-studio", "plugin.json");
    const blenderManifestPath = join(stateDir, "stage-plugins", "blender-studio", "plugin.json");
    expect(existsSync(videoCutManifestPath)).toBe(true);
    expect(existsSync(davinciManifestPath)).toBe(true);
    expect(existsSync(blenderManifestPath)).toBe(true);
    expect(mgr.currentSurface?.pluginId).toBe("video-cut");

    // Rotary dial jog + split hotkey in pure zero-code declarative runtime
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "jog-1",
      sessionId: "sess1",
      pluginId: "video-cut",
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
      pluginId: "video-cut",
      controlId: "split_clip",
      event: "tap",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "b", modifiers: ["meta"], targetPid: 501 },
    ]);

    // Live edit `video-cut/plugin.json` while active -> phone console hot-reloads automatically!
    const editedRaw = JSON.parse(readFileSync(videoCutManifestPath, "utf8"));
    editedRaw.runtime.surface.shortTitle = "自定义快剪";
    writeFileSync(videoCutManifestPath, JSON.stringify(editedRaw, null, 2), "utf8");

    await vi.waitFor(() => {
      expect(mgr.currentSurface?.shortTitle).toBe("自定义快剪");
    });

    // Switch window focus to DaVinci Resolve -> morphs into `davinci-studio` declarative pack
    livePid = 502;
    await mgr.syncFocus({
      deviceId: "dev1",
      sessionId: "sess1",
      windowId: "win-dr",
      pid: 502,
      bundleId: "com.blackmagic-design.DaVinciResolve",
      appName: "DaVinci Resolve",
    });
    expect(mgr.currentSurface?.pluginId).toBe("davinci-studio");

    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "page-color",
      sessionId: "sess1",
      pluginId: "davinci-studio",
      controlId: "workspace_page",
      event: "change",
      value: "COLOR",
    });
    expect(inputs.at(-1)?.events).toEqual([
      { kind: "key", action: "press", key: "6", modifiers: ["shift"], targetPid: 502 },
    ]);
    expect(patches.at(-1)?.patch.workspace_page).toBe("COLOR");

    // Re-seeding on another manager startup must NEVER overwrite user's customized `video-cut/plugin.json`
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
    expect(JSON.parse(readFileSync(videoCutManifestPath, "utf8")).runtime.surface.shortTitle).toBe(
      "自定义快剪",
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
    expect(existsSync(join(stateDir, "stage-plugins", "video-cut", "plugin.json"))).toBe(true);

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
    expect(mgr.currentSurface?.pluginId).toBe("video-cut");
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "sh-1",
      sessionId: "sess1",
      pluginId: "video-cut",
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
    "runs external stdio blender-studio end-to-end against live Blender 5.3 (CSRF drop, isolated Showcase, 60Hz IMU crane + keyframe record, optical f-stop bokeh, geometric morph, and rotary timeline dial)",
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
          "import bpy, json, os, time",
          "user_sc = bpy.data.scenes.new('Orbis Studio')",
          "user_obj = bpy.data.objects.new('UserProtectedEmpty', None)",
          "user_sc.collection.objects.link(user_obj)",
          `exec(compile(open(${JSON.stringify(bridgeScriptPath)}).read(), ${JSON.stringify(bridgeScriptPath)}, 'exec'))`,
          "deadline = time.monotonic() + 22.0",
          `while time.monotonic() < deadline and not os.path.exists(${JSON.stringify(stopFlagPath)}):`,
          "    if _ORBIS_BRIDGE_SINGLETON is not None:",
          "        _ORBIS_BRIDGE_SINGLETON._drain_main_queue()",
          "    time.sleep(0.015)",
          `open(${JSON.stringify(verifyOutPath)}, 'w').write(json.dumps({`,
          "    'protectedSurvived': 'UserProtectedEmpty' in bpy.data.scenes['Orbis Studio'].objects,",
          "}))",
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

        // Verify local HTTP POST CSRF request is dropped immediately before auth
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

        // 1. Trigger 1-tap Kinetic Iridescent Studio Showcase via real external stdio worker.mjs!
        await mgr.handleAction("dev1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "sc-1",
          sessionId: "sess-bl",
          pluginId: "blender-studio",
          controlId: "showcase_action",
          event: "tap",
        });
        expect(
          mgr.currentSurface?.sections.some((sec) => sec.controls.some((c) => c.id === "geo_morph")),
        ).toBe(true);

        // 2. Drive Geometric Morph, Optical f-stop Bokeh, Rotary Timeline Dial, and 60Hz IMU Camera + Live Keyframe Record
        await mgr.handleAction("dev1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "gm-1",
          sessionId: "sess-bl",
          pluginId: "blender-studio",
          controlId: "geo_morph",
          event: "change",
          value: 80,
        });
        await mgr.handleAction("dev1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "dof-1",
          sessionId: "sess-bl",
          pluginId: "blender-studio",
          controlId: "dof_fstop",
          event: "change",
          value: 1.4,
        });
        await mgr.handleAction("dev1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "dial-1",
          sessionId: "sess-bl",
          pluginId: "blender-studio",
          controlId: "timeline_dial",
          event: "change",
          value: 12,
        });
        await mgr.handleAction("dev1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "rec-1",
          sessionId: "sess-bl",
          pluginId: "blender-studio",
          controlId: "rec_cam_toggle",
          event: "tap",
        });
        await mgr.handleAction("dev1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "imu-down",
          sessionId: "sess-bl",
          pluginId: "blender-studio",
          controlId: "director_imu",
          event: "down",
        });
        await mgr.handleAction("dev1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "imu-move",
          sessionId: "sess-bl",
          pluginId: "blender-studio",
          controlId: "director_imu",
          event: "imu",
          imu: { pitch: 18, yaw: -28, roll: 4 },
        });
        await mgr.handleAction("dev1", {
          type: "host.desktop.stage.plugin.action",
          requestId: "imu-up",
          sessionId: "sess-bl",
          pluginId: "blender-studio",
          controlId: "director_imu",
          event: "up",
        });

        expect(mgr.currentState.dof_fstop).toBe(1.4);
        expect(mgr.currentState.geo_morph).toBe(80);
        expect(mgr.currentState.timeline_dial).toBe("F13");
        expect(mgr.currentState.rec_cam_toggle).toBe(true);
        expect(patches.length).toBeGreaterThan(0);

        await mgr.deactivateAll("shutdown");
        writeFileSync(stopFlagPath, "1", "utf8");
        await vi.waitFor(() => {
          expect(existsSync(verifyOutPath)).toBe(true);
        });
        expect(JSON.parse(readFileSync(verifyOutPath, "utf8")).protectedSurvived).toBe(true);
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
    let controlAllowed = true;
    const mgr = new StagePluginManager({
      helper,
      stateDir,
      platform: "darwin",
      provisionBlenderHook: false,
      coalesceIntervalMs: 40,
      callbacks: {
        deviceSupportsStagePlugins: () => true,
        deviceCanControlStagePlugins: () => controlAllowed,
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

    // Also set up slow-exit plugin A and superseded plugin B for A -> B -> C rapid focus test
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
      windowId: "win-vc",
      pid: 610,
      bundleId: "com.lemon.lvpro",
      appName: "剪映专业版",
    });
    expect(mgr.currentSurface?.pluginId).toBe("video-cut");

    inputs.length = 0;
    slowSendMs = 55;
    const p1 = mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "s1",
      sessionId: "sess1",
      pluginId: "video-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: 1,
    });
    await new Promise((r) => setTimeout(r, 8));
    const p2 = mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "s2",
      sessionId: "sess1",
      pluginId: "video-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: 2,
    });
    const p0 = mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "s0",
      sessionId: "sess1",
      pluginId: "video-cut",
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
      pluginId: "video-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: 1,
    });
    await new Promise((r) => setTimeout(r, 8));
    const c0 = mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "c0",
      sessionId: "sess1",
      pluginId: "video-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: 0,
    });
    await new Promise((r) => setTimeout(r, 8));
    const cNeg = mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "cneg",
      sessionId: "sess1",
      pluginId: "video-cut",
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
      pluginId: "video-cut",
      controlId: "transport_dial",
      event: "shuttle",
      value: 0,
    });

    // Hot-reload across intermediate broken JSON save -> valid JSON save
    const vcPath = join(stateDir, "stage-plugins", "video-cut", "plugin.json");
    const validContent = readFileSync(vcPath, "utf8");
    writeFileSync(vcPath, "{ broken json", "utf8");
    await vi.waitFor(() => {
      expect(mgr.currentSurface).toBeNull();
    });
    const restoredJson = JSON.parse(validContent);
    restoredJson.runtime.surface.shortTitle = "恢复成功";
    writeFileSync(vcPath, JSON.stringify(restoredJson, null, 2), "utf8");
    await vi.waitFor(() => {
      expect(mgr.currentSurface?.shortTitle).toBe("恢复成功");
    });

    // Toggle Clean Cinema Viewer (restoreOnExit=true), switch focus to Safari -> restores immediately on targetPid 610!
    await mgr.handleAction("dev1", {
      type: "host.desktop.stage.plugin.action",
      requestId: "cv-1",
      sessionId: "sess1",
      pluginId: "video-cut",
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
});
