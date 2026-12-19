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
  DesktopHelperCallbacks,
  DesktopHelperClipboardParams,
  DesktopHelperClipboardResult,
  DesktopHelperDriver,
  DesktopHelperInputParams,
  DesktopHelperProbeResult,
  DesktopHelperScreenshotParams,
  DesktopHelperScreenshotResult,
  DesktopHelperStreamConfigureParams,
  DesktopHelperStreamStartParams,
  DesktopHelperStreamStartResult,
} from "../remote-desktop-helper-client.js";
import {
  DEFAULT_DESKTOP_MCP_MAX_DIMENSION,
  MAX_DESKTOP_MCP_IMAGE_BYTES,
  RemoteDesktopManager,
  type RemoteDesktopControlStatus,
} from "../remote-desktop-manager.js";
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
  oversizedFirstScreenshot = false;

  setCallbacks(callbacks: DesktopHelperCallbacks): void {
    void callbacks;
  }

  async probe(): Promise<DesktopHelperProbeResult> {
    this.isRunning = true;
    return {
      displays: structuredClone(this.displays),
      permissions: { ...this.permissions },
      supportedCodecs: ["h264", "jpeg"],
    };
  }

  async screenshot(params: DesktopHelperScreenshotParams): Promise<DesktopHelperScreenshotResult> {
    this.isRunning = true;
    this.screenshotCalls.push(params);
    const display = this.displays.find((d) => d.id === params.displayId) ?? this.displays[0]!;
    const shouldOversize = this.oversizedFirstScreenshot && this.screenshotCalls.length === 1;
    const rawBytes = shouldOversize
      ? Buffer.alloc(MAX_DESKTOP_MCP_IMAGE_BYTES + 128 * 1024, 0x7a)
      : Buffer.from(`jpeg-shot-${display.id}-q${params.quality ?? 82}-dim${params.maxDimension ?? 1568}`);
    const maxDim = params.maxDimension ?? DEFAULT_DESKTOP_MCP_MAX_DIMENSION;
    const scale = Math.min(1, maxDim / Math.max(display.physicalWidth, display.physicalHeight));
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
    this.inputCalls.push(params);
  }

  async clipboard(params: DesktopHelperClipboardParams): Promise<DesktopHelperClipboardResult> {
    if (params.action === "write") {
      this.clipboardValue = params.text ?? "";
      return {};
    }
    return { text: this.clipboardValue };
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

  it("registers all 5 desktop_* tools in Gemini MCP_TOOL_DEFINITIONS and Orbis Bot Foreman BOT_FOREMAN_TOOL_NAMES", () => {
    const expectedTools = [
      "desktop_list_displays",
      "desktop_screenshot",
      "desktop_mouse",
      "desktop_keyboard",
      "desktop_clipboard",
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
});
