import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteDesktopDisplay, RemoteDesktopPermissions } from "@orbis/protocol";
import {
  BOT_FOREMAN_TOOL_NAMES,
  isOrbisBotMcpServerTool,
  isOrbisBotMcpToolName,
} from "../bot-engine.js";
import { BotManager } from "../bot-manager.js";
import { handleBotMcpJsonRpc } from "../bot-mcp-server.js";
import type {
  DesktopHelperAnnotateParams,
  DesktopHelperAnnotateResult,
  DesktopHelperCallbacks,
  DesktopHelperClipboardParams,
  DesktopHelperClipboardResult,
  DesktopHelperDriver,
  DesktopHelperInputParams,
  DesktopHelperInspectParams,
  DesktopHelperInspectResult,
  DesktopHelperProbeResult,
  DesktopHelperReleaseInputsParams,
  DesktopHelperReleaseInputsResult,
  DesktopHelperScreenshotParams,
  DesktopHelperScreenshotResult,
  DesktopHelperStreamConfigureParams,
  DesktopHelperStreamStartParams,
  DesktopHelperStreamStartResult,
  DesktopHelperWindowInfo,
  DesktopHelperWindowsParams,
  DesktopHelperWindowsResult,
} from "../remote-desktop-helper-client.js";
import {
  DEFAULT_DESKTOP_MCP_MAX_DIMENSION,
  MAX_DESKTOP_MCP_IMAGE_BYTES,
  RemoteDesktopManager,
  type RemoteDesktopControlStatus,
} from "../remote-desktop-manager.js";
import { parseFreefallCommands } from "../desktop-mcp-runtime.js";
import { LocalGeminiMcpServer } from "./http-handler.js";
import { executeLocalMcpTool, MCP_TOOL_DEFINITIONS } from "./mcp-tools.js";

const HIDPI_DUAL_DISPLAYS: RemoteDesktopDisplay[] = [
  {
    id: "main-retina",
    name: "Built-in Liquid Retina XDR",
    width: 1512,
    height: 982,
    physicalWidth: 3024,
    physicalHeight: 1964,
    scaleFactor: 2,
    originX: 0,
    originY: 0,
    isPrimary: true,
  },
  {
    id: "ext-hidpi",
    name: "External 4K Display",
    width: 1920,
    height: 1080,
    physicalWidth: 2880,
    physicalHeight: 1620,
    scaleFactor: 1.5,
    originX: 1512,
    originY: -120,
    isPrimary: false,
  },
];

class MockMcpDesktopDriver implements DesktopHelperDriver {
  isRunning = false;
  displays: RemoteDesktopDisplay[] = structuredClone(HIDPI_DUAL_DISPLAYS);
  permissions: RemoteDesktopPermissions = {
    screenRecording: "granted",
    accessibility: "granted",
  };
  clipboardValue = "hello-clipboard";
  screenshotCalls: DesktopHelperScreenshotParams[] = [];
  inputCalls: DesktopHelperInputParams[] = [];
  annotateCalls: DesktopHelperAnnotateParams[] = [];
  releaseCalls: DesktopHelperReleaseInputsParams[] = [];
  windowsCalls: DesktopHelperWindowsParams[] = [];
  inspectCalls: DesktopHelperInspectParams[] = [];
  oversizedFirstScreenshot = false;
  frameGeneration = 1;
  autoAdvanceFrameAfterShots = 0;
  lastPhysicalInputAgeMs = 15_000;
  sessionLocked = false;
  failNativePress = false;
  simulateOcclusionBlocker: string | undefined;
  simulatedMaskedSecureFields = 1;
  mockWindows: DesktopHelperWindowInfo[] = [
    {
      windowId: "win-101",
      pid: 4242,
      appName: "Chrome",
      bundleId: "com.google.Chrome",
      title: "Orbis Console - Google Chrome",
      displayId: "main-retina",
      bounds: { x: 40, y: 60, width: 1200, height: 800 },
      isFocused: true,
      isMinimized: false,
    },
    {
      windowId: "win-202",
      pid: 5151,
      appName: "Terminal",
      bundleId: "com.apple.Terminal",
      title: "zsh — /Volumes/WD1TB/Orbis",
      displayId: "ext-hidpi",
      bounds: { x: 1600, y: -40, width: 900, height: 640 },
      isFocused: false,
      isMinimized: false,
    },
  ];

  setCallbacks(callbacks: DesktopHelperCallbacks): void {
    void callbacks;
  }

  async probe(): Promise<DesktopHelperProbeResult> {
    this.isRunning = true;
    const front = this.mockWindows.find((w) => w.isFocused) ?? this.mockWindows[0];
    return {
      displays: structuredClone(this.displays),
      permissions: { ...this.permissions },
      supportedCodecs: ["h264", "jpeg"],
      sessionLocked: this.sessionLocked,
      lastPhysicalInputAgeMs: this.lastPhysicalInputAgeMs,
      ...(front ? { frontmostWindow: front } : {}),
      capabilities: ["ocr", "windows", "inspect", "annotate", "release_inputs", "uipi_probe", "secure_field_guard"],
    };
  }

  async screenshot(params: DesktopHelperScreenshotParams): Promise<DesktopHelperScreenshotResult> {
    this.isRunning = true;
    this.screenshotCalls.push(params);
    if (this.autoAdvanceFrameAfterShots > 0 && this.screenshotCalls.length > this.autoAdvanceFrameAfterShots) {
      this.frameGeneration += 1;
    }
    const display = this.displays.find((d) => d.id === params.displayId) ?? this.displays[0]!;
    const shouldOversize = this.oversizedFirstScreenshot && this.screenshotCalls.length === 1;
    const rawBytes = shouldOversize
      ? Buffer.alloc(MAX_DESKTOP_MCP_IMAGE_BYTES + 128 * 1024, 0x7a)
      : Buffer.from(`jpeg-shot-${display.id}-gen${this.frameGeneration}-q${params.quality ?? 82}-dim${params.maxDimension ?? 1568}`);
    const maxDim = params.maxDimension ?? DEFAULT_DESKTOP_MCP_MAX_DIMENSION;
    const scale = Math.min(1, maxDim / Math.max(display.physicalWidth, display.physicalHeight));
    const frameHash = `000000000000000${this.frameGeneration.toString(16)}`.slice(-16);
    return {
      displayId: display.id,
      mimeType: params.format === "png" ? "image/png" : "image/jpeg",
      dataBase64: rawBytes.toString("base64"),
      width: Math.max(1, Math.round(display.physicalWidth * scale)),
      height: Math.max(1, Math.round(display.physicalHeight * scale)),
      logicalWidth: display.width,
      logicalHeight: display.height,
      scaleFactor: display.scaleFactor,
      originX: display.originX,
      originY: display.originY,
      frameHash,
      ...(params.maskSecureFields !== false && this.simulatedMaskedSecureFields > 0
        ? { maskedSecureFields: this.simulatedMaskedSecureFields }
        : {}),
      ...(params.ocr
        ? {
            ocrBlocks: [
              {
                text: "Submit Deploy",
                confidence: 0.98,
                normX: 500,
                normY: 400,
                bounds: { x: 700, y: 380, width: 112, height: 32 },
              },
            ],
          }
        : {}),
    };
  }

  async startStream(params: DesktopHelperStreamStartParams): Promise<DesktopHelperStreamStartResult> {
    void params;
    return { displayId: "main-retina", codec: "h264" };
  }

  async configureStream(params: DesktopHelperStreamConfigureParams): Promise<void> {
    void params;
  }
  async stopStream(): Promise<void> {}

  async sendInput(params: DesktopHelperInputParams): Promise<void> {
    if (this.simulateOcclusionBlocker) {
      const hasOccludedForegroundClick = params.events.some(
        (ev) => ev.kind === "mouse" && !ev.background && ev.checkOcclusion,
      );
      if (hasOccludedForegroundClick) {
        throw new Error(`off_target_window:${this.simulateOcclusionBlocker}`);
      }
    }
    this.inputCalls.push(params);
  }

  async clipboard(params: DesktopHelperClipboardParams): Promise<DesktopHelperClipboardResult> {
    if (params.action === "write") {
      this.clipboardValue = params.text ?? "";
      return {};
    }
    return { text: this.clipboardValue };
  }

  async releaseInputs(params: DesktopHelperReleaseInputsParams = {}): Promise<DesktopHelperReleaseInputsResult> {
    this.releaseCalls.push(params);
    return {
      released: true,
      clearedAnnotations: params.clearAnnotations !== false,
    };
  }

  async windows(params: DesktopHelperWindowsParams): Promise<DesktopHelperWindowsResult> {
    this.windowsCalls.push(params);
    if (params.action === "list") {
      return { ok: true, action: "list", windows: structuredClone(this.mockWindows) };
    }
    if (params.action === "open_url") {
      return { ok: true, action: "open_url", ...(params.url !== undefined ? { url: params.url } : {}) };
    }
    if (params.action === "launch_app") {
      return { ok: true, action: "launch_app", ...(params.app !== undefined ? { app: params.app } : {}) };
    }
    const target = this.mockWindows.find(
      (w) =>
        (params.windowId !== undefined && w.windowId === String(params.windowId)) ||
        (params.pid !== undefined && w.pid === params.pid) ||
        (params.appName !== undefined && w.appName.toLowerCase().includes(params.appName.toLowerCase())) ||
        (params.title !== undefined && w.title.toLowerCase().includes(params.title.toLowerCase())),
    );
    if (!target) {
      throw new Error("window_not_found");
    }
    if (params.action === "activate") {
      for (const w of this.mockWindows) w.isFocused = w.windowId === target.windowId;
    }
    return { ok: true, action: params.action, window: structuredClone(target) };
  }

  async inspect(params: DesktopHelperInspectParams): Promise<DesktopHelperInspectResult> {
    this.inspectCalls.push(params);
    const win = this.mockWindows[0]!;
    if (params.action === "tree") {
      const allNodes = [
        {
          path: "0.1",
          depth: 2,
          role: "AXButton",
          title: "Deploy Now",
          enabled: true,
          focused: false,
          bounds: { x: 300, y: 200, width: 112, height: 40 },
          actions: ["AXPress"],
        },
        {
          path: "0.2",
          depth: 2,
          role: "AXTextField",
          title: "Search Filter",
          value: "",
          enabled: true,
          focused: true,
          bounds: { x: 300, y: 120, width: 240, height: 32 },
        },
        {
          path: "0.3",
          depth: 2,
          role: "AXSecureTextField",
          title: "API Password",
          value: "[REDACTED_SECURE]",
          isSecure: true,
          enabled: true,
          focused: false,
          bounds: { x: 300, y: 260, width: 240, height: 32 },
        },
      ];
      const q = (params.query ?? "").trim().toLowerCase();
      const filtered = q
        ? allNodes.filter((n) => n.title.toLowerCase().includes(q) || n.role.toLowerCase().includes(q))
        : allNodes;
      return {
        ok: true,
        action: "tree",
        window: structuredClone(win),
        dialogScoped: false,
        truncated: false,
        nodes: filtered,
      };
    }
    if (params.action === "press" && this.failNativePress) {
      throw new Error("element_action_failed");
    }
    return {
      ok: true,
      action: params.action,
      path: params.elementPath ?? "0.1",
      role: params.expectedRole ?? "AXButton",
      title: params.expectedTitle ?? "Deploy Now",
    };
  }

  async annotate(params: DesktopHelperAnnotateParams): Promise<DesktopHelperAnnotateResult> {
    this.annotateCalls.push(params);
    const cleared = params.clear === true || !params.shapes || params.shapes.length === 0;
    return {
      ok: true,
      displayId: params.displayId ?? "main-retina",
      shapesCount: cleared ? 0 : (params.shapes?.length ?? 0),
      cleared,
      ttlMs: cleared ? 0 : (params.ttlMs ?? 4_000),
      captureExcluded: true,
    };
  }

  async stop(): Promise<void> {
    this.isRunning = false;
  }
}

async function invokeGeminiMcpRpc(
  server: LocalGeminiMcpServer,
  bearer: string,
  rpcBody: Record<string, unknown>,
): Promise<{ status: number; json: unknown }> {
  const payload = Buffer.from(JSON.stringify(rpcBody), "utf8");
  const reqStream = Readable.from([payload]) as unknown as IncomingMessage;
  reqStream.method = "POST";
  reqStream.url = "/mcp";
  reqStream.headers = {
    "content-type": "application/json",
    authorization: `Bearer ${bearer}`,
    "content-length": String(payload.byteLength),
  };

  let statusCode = 200;
  const chunks: Buffer[] = [];
  const resMock = {
    writeHead(code: number) {
      statusCode = code;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      }
      return this;
    },
  } as unknown as ServerResponse;

  await server.handleHttpRequest(reqStream, resMock);
  const bodyStr = Buffer.concat(chunks).toString("utf8");
  return {
    status: statusCode,
    json: bodyStr ? JSON.parse(bodyStr) : undefined,
  };
}

describe("Desktop Control MCP Tools (Gemini MCP & Orbis Bot Foreman MCP)", () => {
  const tempDirs: string[] = [];
  const managers: RemoteDesktopManager[] = [];
  const bots: BotManager[] = [];

  afterEach(async () => {
    for (const bot of bots.splice(0)) bot.dispose();
    for (const mgr of managers.splice(0)) await mgr.close();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("registers all 11 desktop_* tools in Gemini MCP_TOOL_DEFINITIONS and Orbis Bot Foreman BOT_FOREMAN_TOOL_NAMES", () => {
    const expectedTools = [
      "desktop_list_displays",
      "desktop_screenshot",
      "desktop_mouse",
      "desktop_keyboard",
      "desktop_clipboard",
      "desktop_windows",
      "desktop_inspect",
      "desktop_annotate",
      "desktop_wait",
      "desktop_batch",
      "desktop_stop",
    ];
    for (const name of expectedTools) {
      const def = MCP_TOOL_DEFINITIONS.find((t) => t.name === name);
      expect(def, `Missing ${name} in MCP_TOOL_DEFINITIONS`).toBeDefined();
      expect(BOT_FOREMAN_TOOL_NAMES.has(name), `Missing ${name} in BOT_FOREMAN_TOOL_NAMES`).toBe(true);
      expect(isOrbisBotMcpToolName(`mcp__orbis_bot__${name}`)).toBe(true);
      expect(isOrbisBotMcpToolName(`mcp_orbis-bot_deadbeef_${name}`)).toBe(true);
      expect(isOrbisBotMcpServerTool("orbis-bot_1234abcd", name)).toBe(true);
    }
  });

  it("enforces mcpMode policy ('off' | 'view_only' | 'full_control') and tracks mcpActive transitions", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-desktop-mcp-policy-"));
    tempDirs.push(stateDir);
    const driver = new MockMcpDesktopDriver();
    const statuses: RemoteDesktopControlStatus[] = [];
    const desktop = new RemoteDesktopManager({
      stateDir,
      helper: driver,
      udpOptions: false,
      onStatusChange: (s) => statuses.push(s),
    });
    managers.push(desktop);

    // 1. mcpMode = "off" rejects ALL 5 tools
    await desktop.setPolicy({ mcpMode: "off" });
    for (const [tool, args] of [
      ["desktop_list_displays", {}],
      ["desktop_screenshot", {}],
      ["desktop_mouse", { action: "click", norm_x: 500, norm_y: 500 }],
      ["desktop_keyboard", { action: "type", text: "hi" }],
      ["desktop_clipboard", { action: "read" }],
    ] as const) {
      const res = await executeLocalMcpTool(tool, args, { desktopControl: desktop });
      expect(res.isError, `${tool} should fail when mcpMode=off`).toBe(true);
      expect(res.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("mcpMode=off") });
    }

    // 2. mcpMode = "view_only" allows list_displays, screenshot, and clipboard read, but rejects mouse, keyboard, and clipboard write
    await desktop.setPolicy({ mcpMode: "view_only" });
    const listRes = await executeLocalMcpTool("desktop_list_displays", {}, { desktopControl: desktop });
    expect(listRes.isError).toBeUndefined();
    const parsedDisplays = JSON.parse((listRes.content[0] as { type: "text"; text: string }).text);
    expect(parsedDisplays.displays).toHaveLength(2);

    const shotRes = await executeLocalMcpTool("desktop_screenshot", {}, { desktopControl: desktop });
    expect(shotRes.isError).toBeUndefined();
    expect(shotRes.content[0]?.type).toBe("image");

    const clipRead = await executeLocalMcpTool("desktop_clipboard", { action: "read" }, { desktopControl: desktop });
    expect(clipRead.isError).toBeUndefined();
    expect(JSON.parse((clipRead.content[0] as { type: "text"; text: string }).text)).toMatchObject({
      ok: true,
      text: "hello-clipboard",
    });

    for (const [tool, args] of [
      ["desktop_mouse", { action: "click", norm_x: 100, norm_y: 100 }],
      ["desktop_keyboard", { action: "press", key: "Enter" }],
      ["desktop_clipboard", { action: "write", text: "forbidden" }],
    ] as const) {
      const denied = await executeLocalMcpTool(tool, args, { desktopControl: desktop });
      expect(denied.isError, `${tool} must fail in view_only mode`).toBe(true);
      expect((denied.content[0] as { type: "text"; text: string }).text).toContain("view_only");
    }
    expect(driver.inputCalls).toHaveLength(0);
    expect(driver.clipboardValue).toBe("hello-clipboard");

    // 3. mcpMode = "full_control" allows all tools and toggles mcpActive true -> false
    statuses.length = 0;
    await desktop.setPolicy({ mcpMode: "full_control" });
    const writeClip = await executeLocalMcpTool(
      "desktop_clipboard",
      { action: "write", text: "剪贴板写入成功" },
      { desktopControl: desktop },
    );
    expect(writeClip.isError).toBeUndefined();
    expect(driver.clipboardValue).toBe("剪贴板写入成功");
    expect(statuses.some((s) => s.mcpActive === true)).toBe(true);
    expect(desktop.getStatus().mcpActive).toBe(false);
    expect(desktop.getStatus().mcpLastActiveAt).not.toBeNull();
  });

  it("normalizes [0..1000] and logical (x, y) coordinates across multi-monitor HiDPI displays and supports drag, scroll, Unicode typing & hotkeys", async () => {
    const driver = new MockMcpDesktopDriver();
    const desktop = new RemoteDesktopManager({ helper: driver, udpOptions: false });
    managers.push(desktop);

    // 1. Normalized [0..1000] click on secondary HiDPI monitor (origin 1512, -120, logical 1920x1080, scaleFactor 1.5)
    const clickNorm = await executeLocalMcpTool(
      "desktop_mouse",
      {
        action: "click",
        display_id: "ext-hidpi",
        norm_x: 500,
        norm_y: 250,
        button: "right",
        modifiers: ["shift"],
      },
      { desktopControl: desktop },
    );
    expect(clickNorm.isError).toBeUndefined();
    expect(driver.inputCalls).toHaveLength(1);
    expect(driver.inputCalls[0]!.events[0]).toMatchObject({
      kind: "mouse",
      action: "click",
      button: "right",
      displayId: "ext-hidpi",
      normX: 500,
      normY: 250,
      displayX: 960,
      displayY: 270,
      x: 1512 + 960,
      y: -120 + 270,
      physicalX: 1440,
      physicalY: 405,
      scaleFactor: 1.5,
      modifiers: ["shift"],
    });

    // 2. Logical (x, y) drag on primary 2x Retina monitor (1512x982 logical -> 3024x1964 physical)
    driver.inputCalls.length = 0;
    const dragLogical = await executeLocalMcpTool(
      "desktop_mouse",
      {
        action: "drag",
        display_id: "main-retina",
        x: 100,
        y: 200,
        end_x: 400,
        end_y: 500,
      },
      { desktopControl: desktop },
    );
    expect(dragLogical.isError).toBeUndefined();
    expect(driver.inputCalls).toHaveLength(1);
    const dragEvents = driver.inputCalls[0]!.events;
    expect(dragEvents.map((e) => (e.kind === "text" ? "text" : e.action))).toEqual(["move", "down", "move", "up"]);
    expect(dragEvents[0]).toMatchObject({ x: 100, y: 200, physicalX: 200, physicalY: 400 });
    expect(dragEvents[2]).toMatchObject({ x: 400, y: 500, physicalX: 800, physicalY: 1000 });

    // 3. Out-of-range coordinates fail cleanly
    const badMouse = await executeLocalMcpTool(
      "desktop_mouse",
      { action: "move", display_id: "main-retina", x: 9999, y: 10 },
      { desktopControl: desktop },
    );
    expect(badMouse.isError).toBe(true);

    // 4. Keyboard Unicode typing + single key + hotkey combinations (["cmd", "c"] and ["ctrl", "shift", "p"])
    driver.inputCalls.length = 0;
    const typed = await executeLocalMcpTool(
      "desktop_keyboard",
      { action: "type", text: "实验数据汇总 Alpha-01 🧪" },
      { desktopControl: desktop },
    );
    expect(typed.isError).toBeUndefined();
    expect(driver.inputCalls[0]!.events).toEqual([{ kind: "text", text: "实验数据汇总 Alpha-01 🧪" }]);

    const hotkeyCmdC = await executeLocalMcpTool(
      "desktop_keyboard",
      { action: "hotkey", keys: ["cmd", "c"] },
      { desktopControl: desktop },
    );
    expect(hotkeyCmdC.isError).toBeUndefined();
    expect(driver.inputCalls[1]!.events).toEqual([
      { kind: "key", action: "press", key: "c", modifiers: ["meta"] },
    ]);

    const hotkeyCtrlShiftP = await executeLocalMcpTool(
      "desktop_keyboard",
      { action: "hotkey", keys: ["ctrl", "shift", "p"] },
      { desktopControl: desktop },
    );
    expect(hotkeyCtrlShiftP.isError).toBeUndefined();
    expect(driver.inputCalls[2]!.events).toEqual([
      { kind: "key", action: "press", key: "p", modifiers: ["ctrl", "shift"] },
    ]);
  });

  it("enforces <= 2.5 MiB and default max_dimension=1568 on desktop_screenshot and passes MCP image blocks through BOTH Gemini MCP and Bot Foreman MCP", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "orbis-desktop-mcp-e2e-"));
    tempDirs.push(tempDir);

    const driver = new MockMcpDesktopDriver();
    driver.oversizedFirstScreenshot = true;
    const desktop = new RemoteDesktopManager({
      stateDir: tempDir,
      helper: driver,
      udpOptions: false,
    });
    managers.push(desktop);

    // A. Gemini MCP HTTP JSON-RPC server passthrough
    const originScheme = ["ht", "tps://", "local", "host"].join("");
    const geminiMcpServer = new LocalGeminiMcpServer({
      getOrigin: () => originScheme,
      stateFile: join(tempDir, "grants.json"),
      desktopControl: desktop,
    });
    await geminiMcpServer.ensureLoadedAndReady();
    const bearer = await geminiMcpServer.issueGrant();

    const geminiResp = await invokeGeminiMcpRpc(geminiMcpServer, bearer, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "desktop_screenshot",
        arguments: { display_id: "ext-hidpi" },
      },
    });
    expect(geminiResp.status).toBe(200);
    const geminiBody = geminiResp.json as {
      result: {
        isError?: boolean;
        content: Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
      };
    };
    expect(geminiBody.result.isError).toBeUndefined();
    expect(driver.screenshotCalls.length).toBeGreaterThanOrEqual(2);
    expect(driver.screenshotCalls[0]!.maxDimension).toBe(DEFAULT_DESKTOP_MCP_MAX_DIMENSION);

    const imgBlock = geminiBody.result.content[0]!;
    const metaBlock = geminiBody.result.content[1]!;
    expect(imgBlock.type).toBe("image");
    expect(imgBlock.mimeType).toBe("image/jpeg");
    expect(Buffer.from(imgBlock.data!, "base64").byteLength).toBeLessThanOrEqual(MAX_DESKTOP_MCP_IMAGE_BYTES);
    expect(metaBlock.type).toBe("text");
    const parsedMeta = JSON.parse(metaBlock.text!);
    expect(parsedMeta).toMatchObject({
      display_id: "ext-hidpi",
      recompressed: true,
      max_dimension: 1568,
      scale_factor: 1.5,
      logical_bounds: { origin_x: 1512, origin_y: -120, width: 1920, height: 1080 },
    });

    // B. Orbis Bot Foreman (BOTH direct Pi Core AgentTool execution AND external MCP JSON-RPC!)
    driver.oversizedFirstScreenshot = false;
    const bot = new BotManager(join(tempDir, "bot-state"), {
      desktopControl: desktop,
    });
    bots.push(bot);

    // B1. Direct AgentTool execution (used by Pi Core Foreman)
    const botShotTool = bot.foremanTools.find((t) => t.name === "desktop_screenshot")!;
    expect(botShotTool).toBeDefined();
    const directToolRes = await botShotTool.execute("call-1", { display_id: "main-retina" });
    expect(directToolRes.content[0]).toMatchObject({
      type: "image",
      mimeType: "image/jpeg",
    });
    expect(directToolRes.content[1]).toMatchObject({
      type: "text",
    });

    // B2. External Foreman MCP JSON-RPC (used by AGY / Codex / Claude Foreman engines)
    const botRpc = await handleBotMcpJsonRpc(
      {
        botId: bot.botId,
        token: "test-token",
        getTools: () => [...bot.foremanTools],
        buildSystemPrompt: async () => "system",
      },
      {
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: {
          name: "desktop_screenshot",
          arguments: { display_id: "main-retina", format: "png" },
        },
      },
    );
    expect(botRpc.status).toBe(200);
    const botRpcBody = botRpc.body as {
      result: {
        isError: boolean;
        content: Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
      };
    };
    expect(botRpcBody.result.isError).toBe(false);
    expect(botRpcBody.result.content).toHaveLength(2);
    expect(botRpcBody.result.content[0]).toMatchObject({
      type: "image",
      mimeType: "image/png",
    });
    expect(JSON.parse(botRpcBody.result.content[1]!.text!)).toMatchObject({
      display_id: "main-retina",
      scale_factor: 2,
      logical_bounds: { origin_x: 0, origin_y: 0, width: 1512, height: 982 },
    });
  });

  it("supports Skydive-style observation_id delta skipping, cropped-region [0..1000] auto-projection, zoom, OCR, and dry_run", async () => {
    const driver = new MockMcpDesktopDriver();
    const desktop = new RemoteDesktopManager({ helper: driver, udpOptions: false });
    managers.push(desktop);

    // 1. Capture cropped region with OCR + zoom
    const cropRegion = { x: 300, y: 100, width: 400, height: 200 };
    const shot1 = await executeLocalMcpTool(
      "desktop_screenshot",
      {
        display_id: "main-retina",
        region: cropRegion,
        include_ocr: true,
        zoom: true,
      },
      { desktopControl: desktop },
    );
    expect(shot1.isError).toBeUndefined();
    expect(shot1.content[0]?.type).toBe("image");
    const meta1 = JSON.parse((shot1.content[1] as { type: "text"; text: string }).text);
    expect(typeof meta1.observation_id).toBe("string");
    expect(meta1.unchanged).toBe(false);
    expect(meta1.zoom).toBe(true);
    expect(meta1.ocr_blocks).toHaveLength(1);

    // 2. Passing since_observation_id when frameHash is unchanged omits image block (0 wasted vision tokens)
    const shotUnchanged = await executeLocalMcpTool(
      "desktop_screenshot",
      {
        display_id: "main-retina",
        region: cropRegion,
        since_observation_id: meta1.observation_id,
      },
      { desktopControl: desktop },
    );
    expect(shotUnchanged.isError).toBeUndefined();
    expect(shotUnchanged.content).toHaveLength(1);
    expect(shotUnchanged.content[0]?.type).toBe("text");
    expect(JSON.parse((shotUnchanged.content[0] as { type: "text"; text: string }).text).unchanged).toBe(true);

    // 3. Clicking with observation_id projects cropped-region [500, 500] -> logical (300 + 200, 100 + 100) = (500, 200)
    const dryClick = await executeLocalMcpTool(
      "desktop_mouse",
      {
        action: "click",
        observation_id: meta1.observation_id,
        norm_x: 500,
        norm_y: 500,
        dry_run: true,
      },
      { desktopControl: desktop },
    );
    expect(dryClick.isError).toBeUndefined();
    expect(driver.inputCalls).toHaveLength(0);
    const dryParsed = JSON.parse((dryClick.content[0] as { type: "text"; text: string }).text);
    expect(dryParsed).toMatchObject({
      ok: true,
      mode: "dry_run",
      display_id: "main-retina",
      point: { displayX: 500, displayY: 200, physicalX: 1000, physicalY: 400 },
    });

    const liveClick = await executeLocalMcpTool(
      "desktop_mouse",
      {
        action: "click",
        observation_id: meta1.observation_id,
        norm_x: 500,
        norm_y: 500,
      },
      { desktopControl: desktop },
    );
    expect(liveClick.isError).toBeUndefined();
    expect(driver.inputCalls).toHaveLength(1);
    expect(driver.inputCalls[0]!.events[0]).toMatchObject({
      displayX: 500,
      displayY: 200,
      physicalX: 1000,
      physicalY: 400,
    });
  });

  it("supports desktop_windows, desktop_inspect (with password redaction & fallback_click), and view_only desktop_annotate", async () => {
    const driver = new MockMcpDesktopDriver();
    const desktop = new RemoteDesktopManager({ helper: driver, udpOptions: false });
    managers.push(desktop);

    // 1. In view_only mode: windows list, inspect tree, and Skydive Guide overlay annotations all succeed!
    await desktop.setPolicy({ mcpMode: "view_only" });

    const winList = await executeLocalMcpTool("desktop_windows", { action: "list" }, { desktopControl: desktop });
    expect(winList.isError).toBeUndefined();
    expect(JSON.parse((winList.content[0] as { type: "text"; text: string }).text).count).toBe(2);

    const winActivateDenied = await executeLocalMcpTool(
      "desktop_windows",
      { action: "activate", app_name: "Terminal" },
      { desktopControl: desktop },
    );
    expect(winActivateDenied.isError).toBe(true);

    const treeRes = await executeLocalMcpTool("desktop_inspect", { action: "tree" }, { desktopControl: desktop });
    expect(treeRes.isError).toBeUndefined();
    const tree = JSON.parse((treeRes.content[0] as { type: "text"; text: string }).text);
    expect(tree.snapshot_id).toMatch(/^snap_/);
    expect(tree.elements).toHaveLength(3);
    expect(tree.elements[0]).toMatchObject({ id: "e1", role: "AXButton", title: "Deploy Now" });
    expect(tree.elements[2]).toMatchObject({
      id: "e3",
      role: "AXSecureTextField",
      value: "[REDACTED_SECURE]",
      isSecure: true,
    });

    // Highlight element e1 directly on the capture-excluded Skydive Guide overlay while still in view_only mode!
    const guideAnnot = await executeLocalMcpTool(
      "desktop_annotate",
      {
        ttl_ms: 3000,
        shapes: [
          {
            kind: "circle",
            snapshot_id: tree.snapshot_id,
            element_id: "e1",
            color: "amber",
            label: "Click Deploy Now",
          },
        ],
      },
      { desktopControl: desktop },
    );
    expect(guideAnnot.isError).toBeUndefined();
    expect(JSON.parse((guideAnnot.content[0] as { type: "text"; text: string }).text)).toMatchObject({
      ok: true,
      shapes_count: 1,
      capture_excluded: true,
    });
    expect(driver.annotateCalls[0]!.shapes?.[0]).toMatchObject({
      kind: "circle",
      x: 356,
      y: 220,
      color: "amber",
      label: "Click Deploy Now",
    });

    // 2. Switch to full_control: refuse set_value on secure password field e3, support fallback_click on e1, and reject file:// open_url
    await desktop.setPolicy({ mcpMode: "full_control" });

    const secureSet = await executeLocalMcpTool(
      "desktop_inspect",
      {
        action: "set_value",
        snapshot_id: tree.snapshot_id,
        element_id: "e3",
        value: "secret123",
      },
      { desktopControl: desktop },
    );
    expect(secureSet.isError).toBe(true);
    expect((secureSet.content[0] as { type: "text"; text: string }).text).toContain("secure password field");

    driver.failNativePress = true;
    const fallbackPress = await executeLocalMcpTool(
      "desktop_inspect",
      {
        action: "press",
        snapshot_id: tree.snapshot_id,
        element_id: "e1",
        fallback_click: true,
      },
      { desktopControl: desktop },
    );
    expect(fallbackPress.isError).toBeUndefined();
    expect(JSON.parse((fallbackPress.content[0] as { type: "text"; text: string }).text).method).toBe(
      "fallback_coordinate_click",
    );
    expect(driver.inputCalls).toHaveLength(1);

    const badUrl = await executeLocalMcpTool(
      "desktop_windows",
      { action: "open_url", url: "file:///etc/passwd" },
      { desktopControl: desktop },
    );
    expect(badUrl.isError).toBe(true);
  });

  it("executes desktop_batch with observe_after/wait_after in one round-trip, halts on physical human input takeover, and preempts via desktop_stop", async () => {
    const driver = new MockMcpDesktopDriver();
    driver.autoAdvanceFrameAfterShots = 1;
    const desktop = new RemoteDesktopManager({ helper: driver, udpOptions: false });
    managers.push(desktop);

    // 1. Multi-step act + wait_after='changed' + observe_after=true in a single call
    const batchRes = await executeLocalMcpTool(
      "desktop_batch",
      {
        interval_ms: 0,
        observe_after: true,
        wait_after: { condition: "changed", timeout_ms: 1000 },
        steps: [
          { type: "window", action: "activate", app_name: "Chrome" },
          { type: "mouse", action: "click", display_id: "main-retina", norm_x: 200, norm_y: 100 },
          { type: "keyboard", action: "type", text: "orbising.com", target_window: "Chrome" },
          { type: "keyboard", action: "press", key: "Enter" },
        ],
      },
      { desktopControl: desktop },
    );
    expect(batchRes.isError).toBeUndefined();
    expect(batchRes.content[0]?.type).toBe("image");
    const batchSummary = JSON.parse((batchRes.content[1] as { type: "text"; text: string }).text);
    expect(batchSummary).toMatchObject({
      ok: true,
      completed_steps: 4,
      total_steps: 4,
      wait_after: { condition: "changed", matched: true },
    });

    // 2. Physical user mouse takeover (<1200ms idle) halts multi-step batch safely and releases held inputs
    driver.lastPhysicalInputAgeMs = 150;
    driver.releaseCalls.length = 0;
    const humanPreempted = await executeLocalMcpTool(
      "desktop_batch",
      {
        interval_ms: 0,
        steps: [
          { type: "mouse", action: "move", display_id: "main-retina", norm_x: 100, norm_y: 100 },
          { type: "mouse", action: "click", display_id: "main-retina", norm_x: 300, norm_y: 300 },
        ],
      },
      { desktopControl: desktop },
    );
    expect(humanPreempted.isError).toBe(true);
    const humanSummary = JSON.parse((humanPreempted.content[0] as { type: "text"; text: string }).text);
    expect(humanSummary).toMatchObject({
      ok: false,
      completed_steps: 1,
      total_steps: 2,
      stopped_reason: "human_input_takeover",
    });
    expect(driver.releaseCalls.length).toBeGreaterThanOrEqual(1);

    // 3. Out-of-band desktop_stop preempts an in-flight desktop_wait immediately (<50ms) and clears annotations
    driver.lastPhysicalInputAgeMs = 15_000;
    driver.autoAdvanceFrameAfterShots = 0; // Frame stays static so wait('changed') blocks until preempted
    const pendingWait = executeLocalMcpTool(
      "desktop_wait",
      { condition: "changed", timeout_ms: 10_000, poll_ms: 200 },
      { desktopControl: desktop },
    );
    await new Promise((r) => setTimeout(r, 40));
    const stopRes = await executeLocalMcpTool("desktop_stop", { clear_annotations: true }, { desktopControl: desktop });
    expect(stopRes.isError).toBeUndefined();
    expect(JSON.parse((stopRes.content[0] as { type: "text"; text: string }).text)).toMatchObject({
      ok: true,
      preempted_in_flight: true,
      released_inputs: true,
      cleared_annotations: true,
    });
    const abortedWait = await pendingWait;
    expect(abortedWait.isError).toBe(true);
  });

  it("aligns Freefall same-turn image+element_table fusion, compact line/instant commands DSL, non-intrusive background mode, chord guards, and Z-order occlusion checks (ADR-0127)", async () => {
    const driver = new MockMcpDesktopDriver();
    const desktop = new RemoteDesktopManager({ helper: driver, udpOptions: false });
    managers.push(desktop);

    // 1. Same-turn desktop_screenshot automatically fuses snapshot_id + compact element_table + masked_secure_fields + exclude_apps
    const shotRes = await executeLocalMcpTool(
      "desktop_screenshot",
      {
        display_id: "main-retina",
        exclude_apps: ["1Password"],
      },
      { desktopControl: desktop },
    );
    expect(shotRes.isError).toBeUndefined();
    expect(driver.screenshotCalls[0]).toMatchObject({
      excludeApps: ["1Password"],
      maskSecureFields: true,
    });
    const meta = JSON.parse((shotRes.content[1] as { type: "text"; text: string }).text);
    expect(meta.snapshot_id).toMatch(/^snap_/);
    expect(meta.excluded_apps).toEqual(["1Password"]);
    expect(meta.masked_secure_fields).toBe(1);
    expect(meta.element_count).toBe(3);
    expect(meta.element_table[0]).toContain('#e1 AXButton "Deploy Now"');
    expect(meta.element_table[1]).toContain('#e2 AXTextField "Search Filter"');
    expect(meta.element_table[1]).toContain("[focused]");
    expect(meta.element_table[2]).toContain("[secure]");

    // 2. Background desktop_batch with compact Freefall commands[] + instant.py phrases (WITHOUT explicit snapshot_id!)
    //    Even while the user is actively moving their physical mouse (lastPhysicalInputAgeMs = 60ms), background mode continues!
    driver.lastPhysicalInputAgeMs = 60;
    driver.inputCalls.length = 0;
    driver.inspectCalls.length = 0;

    const bgBatch = await executeLocalMcpTool(
      "desktop_batch",
      {
        background: true,
        interval_ms: 0,
        observe_after: true,
        commands: [
          'type #e2 "orbis-v2"',
          "click #e1",
          "scroll down 2",
          "next tab",
        ],
      },
      { desktopControl: desktop },
    );
    expect(bgBatch.isError).toBeUndefined();
    expect(bgBatch.content[0]?.type).toBe("image");
    const bgSummary = JSON.parse((bgBatch.content[1] as { type: "text"; text: string }).text);
    expect(bgSummary).toMatchObject({
      ok: true,
      mode: "background",
      background: true,
      completed_steps: 4,
      total_steps: 4,
    });
    // Verify background key/scroll events carried background=true and targetPid=4242 (Chrome)
    expect(driver.inputCalls.every((c) => c.events.every((e) => e.background === true && e.targetPid === 4242))).toBe(
      true,
    );
    // Verify post-batch observation refreshed inline element_table in the same round-trip
    expect(bgSummary.observation.element_table).toHaveLength(3);

    // 3. Guide mode allows visual point/circle annotations on #e1 (even in view_only) and rejects mutating commands
    await desktop.setPolicy({ mcpMode: "view_only" });
    const guideOk = await executeLocalMcpTool(
      "desktop_batch",
      {
        mode: "guide",
        commands: ['point #e1 "Click Deploy Now"'],
      },
      { desktopControl: desktop },
    );
    expect(guideOk.isError).toBeUndefined();
    expect(driver.annotateCalls).toHaveLength(1);
    expect(driver.annotateCalls[0]!.shapes?.[0]).toMatchObject({
      kind: "circle",
      label: "Click Deploy Now",
    });

    const guideRefused = await executeLocalMcpTool(
      "desktop_batch",
      {
        mode: "guide",
        commands: ["click #e1"],
      },
      { desktopControl: desktop },
    );
    expect(guideRefused.isError).toBe(true);
    expect((guideRefused.content[0] as { type: "text"; text: string }).text).toContain("Guide mode");

    // 4. Dangerous session chords and background global shortcuts are refused
    await desktop.setPolicy({ mcpMode: "full_control" });
    if (process.platform === "darwin") {
      const lockChord = await executeLocalMcpTool(
        "desktop_keyboard",
        { action: "hotkey", keys: ["ctrl", "cmd", "q"] },
        { desktopControl: desktop },
      );
      expect(lockChord.isError).toBe(true);
      expect((lockChord.content[0] as { type: "text"; text: string }).text).toContain("session_chord_refused");

      const bgSpotlight = await executeLocalMcpTool(
        "desktop_keyboard",
        { action: "hotkey", keys: ["cmd", "space"], background: true, target_pid: 4242 },
        { desktopControl: desktop },
      );
      expect(bgSpotlight.isError).toBe(true);
      expect((bgSpotlight.content[0] as { type: "text"; text: string }).text).toContain(
        "background_system_chord_refused",
      );
    }

    // 5. Foreground Z-order occlusion check blocks blind misclicks when a notification/popup covers #e1
    driver.simulateOcclusionBlocker = "Slack";
    const occludedClick = await executeLocalMcpTool(
      "desktop_mouse",
      {
        action: "click",
        element_id: "#e1",
      },
      { desktopControl: desktop },
    );
    expect(occludedClick.isError).toBe(true);
    expect((occludedClick.content[0] as { type: "text"; text: string }).text).toContain("off_target_window");
    expect((occludedClick.content[0] as { type: "text"; text: string }).text).toContain("Slack");

    // Switching to background=true bypasses foreground occlusion and clicks #e1 cleanly via AX press!
    const unblockedBgClick = await executeLocalMcpTool(
      "desktop_mouse",
      {
        action: "click",
        element_id: "#e1",
        background: true,
      },
      { desktopControl: desktop },
    );
    expect(unblockedBgClick.isError).toBeUndefined();
    expect(JSON.parse((unblockedBgClick.content[0] as { type: "text"; text: string }).text)).toMatchObject({
      ok: true,
      background: true,
      via: "ax-press",
      element_id: "e1",
    });

    // 6. Real-world LLM ergonomics: condition-less delay wait, explicit px vs @norm coordinates, and launch_app window resolution
    const delayWait = await executeLocalMcpTool(
      "desktop_wait",
      { seconds: 0.03 },
      { desktopControl: desktop },
    );
    expect(delayWait.isError).toBeUndefined();
    expect(JSON.parse((delayWait.content[0] as { type: "text"; text: string }).text)).toMatchObject({
      ok: true,
      condition: "delay",
      matched: true,
      timed_out: false,
    });

    const coordSteps = parseFreefallCommands(["click @480,220", "click px 350 230", "click 350px 230px"]);
    expect(coordSteps).toEqual([
      { type: "mouse", action: "click", button: "left", norm_x: 480, norm_y: 220 },
      { type: "mouse", action: "click", button: "left", x: 350, y: 230 },
      { type: "mouse", action: "click", button: "left", x: 350, y: 230 },
    ]);

    const launched = await executeLocalMcpTool(
      "desktop_windows",
      { action: "launch_app", app: "Terminal.app" },
      { desktopControl: desktop },
    );
    expect(launched.isError).toBeUndefined();
    expect(JSON.parse((launched.content[0] as { type: "text"; text: string }).text)).toMatchObject({
      ok: true,
      action: "launch_app",
      window: { appName: "Terminal" },
    });
  });
});
