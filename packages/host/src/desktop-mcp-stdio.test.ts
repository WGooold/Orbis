import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteDesktopDisplay, RemoteDesktopPermissions } from "@orbis/protocol";
import {
  DESKTOP_MCP_TOOL_NAMES,
  LOCAL_DESKTOP_MCP_SERVER_ID,
  ensureLocalDesktopMcpInExtensions,
  formatLocalDesktopMcpConfigSnippets,
  materializeLocalDesktopMcpShim,
  startLocalDesktopMcpLoopbackHttpServer,
  startLocalDesktopMcpStdioServer,
} from "./desktop-mcp-stdio.js";
import { ExtensionManager } from "./extension-manager.js";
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
  DesktopHelperWindowsParams,
  DesktopHelperWindowsResult,
} from "./remote-desktop-helper-client.js";

const TEST_DISPLAY: RemoteDesktopDisplay = {
  id: "disp-main",
  name: "Primary 4K Display",
  width: 1920,
  height: 1080,
  physicalWidth: 3840,
  physicalHeight: 2160,
  scaleFactor: 2,
  originX: 0,
  originY: 0,
  isPrimary: true,
};

class StubStdioDesktopDriver implements DesktopHelperDriver {
  isRunning = false;
  releaseCalls: DesktopHelperReleaseInputsParams[] = [];
  inputCalls: DesktopHelperInputParams[] = [];
  frameGeneration = 1;

  setCallbacks(cb: DesktopHelperCallbacks): void {
    void cb;
  }

  async stop(): Promise<void> {
    this.isRunning = false;
  }

  async probe(): Promise<DesktopHelperProbeResult> {
    this.isRunning = true;
    return {
      displays: [structuredClone(TEST_DISPLAY)],
      permissions: { screenRecording: "granted", accessibility: "granted" } satisfies RemoteDesktopPermissions,
      supportedCodecs: ["h264", "jpeg"],
      sessionLocked: false,
      lastPhysicalInputAgeMs: 25_000,
      capabilities: ["ocr", "windows", "inspect", "annotate", "release_inputs", "secure_field_guard"],
    };
  }

  async screenshot(params: DesktopHelperScreenshotParams): Promise<DesktopHelperScreenshotResult> {
    this.isRunning = true;
    const raw = Buffer.from(`shot-${this.frameGeneration}-${params.format ?? "jpeg"}`);
    const hash = `000000000000000${this.frameGeneration.toString(16)}`.slice(-16);
    return {
      displayId: TEST_DISPLAY.id,
      mimeType: params.format === "png" ? "image/png" : "image/jpeg",
      dataBase64: raw.toString("base64"),
      width: 1568,
      height: 882,
      logicalWidth: TEST_DISPLAY.width,
      logicalHeight: TEST_DISPLAY.height,
      scaleFactor: TEST_DISPLAY.scaleFactor,
      originX: 0,
      originY: 0,
      frameHash: hash,
    };
  }

  async startStream(p: DesktopHelperStreamStartParams): Promise<DesktopHelperStreamStartResult> {
    void p;
    return { displayId: TEST_DISPLAY.id, codec: "h264" };
  }
  async configureStream(p: DesktopHelperStreamConfigureParams): Promise<void> {
    void p;
  }
  async stopStream(): Promise<void> {}
  async sendInput(p: DesktopHelperInputParams): Promise<void> {
    this.inputCalls.push(p);
  }
  async clipboard(p: DesktopHelperClipboardParams): Promise<DesktopHelperClipboardResult> {
    return { text: p.text ?? "clip" };
  }
  async releaseInputs(p: DesktopHelperReleaseInputsParams = {}): Promise<DesktopHelperReleaseInputsResult> {
    this.releaseCalls.push(p);
    return { released: true, clearedAnnotations: p.clearAnnotations !== false };
  }
  async windows(p: DesktopHelperWindowsParams): Promise<DesktopHelperWindowsResult> {
    return {
      ok: true,
      action: p.action,
      windows: [
        {
          windowId: "w-1",
          pid: 1001,
          appName: "Chrome",
          title: "Orbis Local Agent QA",
          displayId: TEST_DISPLAY.id,
          bounds: { x: 40, y: 40, width: 1200, height: 800 },
          isFocused: true,
          isMinimized: false,
        },
      ],
    };
  }
  async inspect(p: DesktopHelperInspectParams): Promise<DesktopHelperInspectResult> {
    return {
      ok: true,
      action: p.action,
      nodes: [
        {
          path: "0.1",
          depth: 1,
          role: "AXButton",
          title: "Run",
          enabled: true,
          focused: false,
          bounds: { x: 100, y: 100, width: 80, height: 32 },
        },
      ],
    };
  }
  async annotate(p: DesktopHelperAnnotateParams): Promise<DesktopHelperAnnotateResult> {
    return {
      ok: true,
      displayId: TEST_DISPLAY.id,
      shapesCount: p.shapes?.length ?? 0,
      cleared: p.clear === true,
      ttlMs: p.ttlMs ?? 4000,
      captureExcluded: true,
    };
  }
}

describe("Local Agent Desktop Control MCP (stdio + loopback HTTP + ExtensionManager)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("serves all 11 desktop_* tools over standard newline-delimited stdio, supports notifications/cancelled, and releases inputs on close", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-stdio-mcp-"));
    tempDirs.push(stateDir);
    const driver = new StubStdioDesktopDriver();
    const stdin = new PassThrough();
    const stdout = new PassThrough();

    const lines: string[] = [];
    let partial = "";
    const lineWaiters: Array<(line: string) => void> = [];
    stdout.on("data", (chunk: Buffer) => {
      partial += chunk.toString("utf8");
      let nl = partial.indexOf("\n");
      while (nl !== -1) {
        const line = partial.slice(0, nl).trim();
        partial = partial.slice(nl + 1);
        if (line) {
          const waiter = lineWaiters.shift();
          if (waiter) waiter(line);
          else lines.push(line);
        }
        nl = partial.indexOf("\n");
      }
    });

    const nextJson = async () => {
      if (lines.length > 0) return JSON.parse(lines.shift()!);
      const raw = await new Promise<string>((r) => lineWaiters.push(r));
      return JSON.parse(raw);
    };

    const server = await startLocalDesktopMcpStdioServer({
      stateDir,
      helperDriver: driver,
      stdin,
      stdout,
      protectProcessStdout: false,
    });

    // 1. initialize + notifications/initialized
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "codex-local", version: "1.0" } },
      }) + "\n",
    );
    const initRes = await nextJson();
    expect(initRes.result.protocolVersion).toBe("2025-03-26");
    expect(initRes.result.serverInfo.name).toBe(LOCAL_DESKTOP_MCP_SERVER_ID);

    stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    // 2. tools/list returns strictly the 11 desktop_* tools (no workspace tool collisions)
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    const listRes = await nextJson();
    expect(listRes.result.tools.map((t: { name: string }) => t.name)).toEqual(DESKTOP_MCP_TOOL_NAMES);

    // 3. tools/call desktop_screenshot returns image + text blocks
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "desktop_screenshot", arguments: {} },
      }) + "\n",
    );
    const shotRes = await nextJson();
    expect(shotRes.result.content[0].type).toBe("image");
    expect(shotRes.result.content[1].type).toBe("text");

    // 4. notifications/cancelled aborts an in-flight desktop_wait immediately
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "wait-req-4",
        method: "tools/call",
        params: { name: "desktop_wait", arguments: { condition: "changed", timeout_ms: 10_000, poll_ms: 200 } },
      }) + "\n",
    );
    await new Promise((r) => setTimeout(r, 40));
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: "wait-req-4", reason: "User pressed Esc in local agent" },
      }) + "\n",
    );
    const cancelledRes = await nextJson();
    expect(cancelledRes.id).toBe("wait-req-4");
    expect(cancelledRes.result.isError).toBe(true);

    // 5. Live policy hot-reload from disk without restarting stdio server
    await writeFile(join(stateDir, "remote-desktop-policy.json"), JSON.stringify({ mcpMode: "view_only" }), "utf8");
    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "desktop_mouse", arguments: { action: "click", norm_x: 500, norm_y: 500 } },
      }) + "\n",
    );
    const blockedRes = await nextJson();
    expect(blockedRes.result.isError).toBe(true);
    expect(blockedRes.result.content[0].text).toContain("view_only");

    // 6. Clean EOF shutdown releases held inputs and annotations
    stdin.end();
    await server.done;
    expect(driver.releaseCalls.length).toBeGreaterThanOrEqual(1);
  });

  it("auto-detects Content-Length LSP stdio framing and serves 127.0.0.1 loopback Streamable HTTP", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-lsp-http-mcp-"));
    tempDirs.push(stateDir);
    const driver = new StubStdioDesktopDriver();
    const stdin = new PassThrough();
    const stdout = new PassThrough();

    let rawOut = Buffer.alloc(0);
    stdout.on("data", (c: Buffer) => {
      rawOut = Buffer.concat([rawOut, c]);
    });

    const stdioServer = await startLocalDesktopMcpStdioServer({
      stateDir,
      helperDriver: driver,
      stdin,
      stdout,
      protectProcessStdout: false,
    });

    const reqJson = JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" });
    stdin.write(`Content-Length: ${Buffer.byteLength(reqJson, "utf8")}\r\n\r\n${reqJson}`);
    await new Promise((r) => setTimeout(r, 40));
    const outStr = rawOut.toString("utf8");
    expect(outStr.startsWith("Content-Length: ")).toBe(true);
    expect(outStr).toContain('"id":10');
    await stdioServer.close();

    // Loopback HTTP server with token auth
    const httpServer = await startLocalDesktopMcpLoopbackHttpServer({
      stateDir,
      helperDriver: driver,
      port: 0,
      token: "local-secret",
    });
    try {
      const unauth = await fetch(httpServer.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(unauth.status).toBe(401);

      const authOk = await fetch(httpServer.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer local-secret",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      expect(authOk.status).toBe(200);
      const body = (await authOk.json()) as { result: { tools: Array<{ name: string }> } };
      expect(body.result.tools).toHaveLength(11);
    } finally {
      await httpServer.close();
    }
  });

  it("materializes cross-platform launcher shims and projects orbis-desktop into Codex & Claude local agent configs via ExtensionManager", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-ext-desktop-mcp-"));
    tempDirs.push(root);
    const stateDir = join(root, ".orbis");
    const homeDir = join(root, "home");
    const codexDir = join(homeDir, ".codex");
    const claudeDir = join(homeDir, ".claude");
    const claudeMcpPath = join(homeDir, ".claude.json");
    const piDir = join(homeDir, ".pi", "agent");
    await mkdir(codexDir, { recursive: true });
    await mkdir(claudeDir, { recursive: true });
    await mkdir(piDir, { recursive: true });

    const winShim = await materializeLocalDesktopMcpShim({
      stateDir,
      osPlatform: "win32",
      nodeExecutablePath: "D:\\Orbis Host\\runtime\\node\\node.exe",
      entryScriptPath: "D:\\Orbis Host\\runtime\\packages\\host\\dist\\desktop-mcp-bin.js",
      helperExecutablePath: "D:\\Orbis Host\\orbis-desktop-helper.exe",
    });
    expect(winShim.shimPath.endsWith("orbis-desktop-mcp.cmd")).toBe(true);
    const cmdText = await readFile(winShim.shimPath, "utf8");
    expect(cmdText).toContain("ORBIS_DESKTOP_HELPER_PATH=D:\\Orbis Host\\orbis-desktop-helper.exe");

    const extensions = new ExtensionManager(stateDir, {
      homeDir,
      codexDir,
      claudeDir,
      claudeMcpPath,
      env: {},
    });
    const res = await ensureLocalDesktopMcpInExtensions({
      stateDir,
      extensions,
      enabledTargets: { codex: true, claude: true, pi: true },
    });
    expect(res.appliedTargets).toEqual(expect.arrayContaining(["codex", "claude", "pi"]));

    const codexToml = await readFile(join(codexDir, "config.toml"), "utf8");
    expect(codexToml).toContain("[mcp_servers.orbis-desktop]");
    expect(codexToml).toContain(res.shimPath.replace(/\\/gu, "\\\\"));

    const claudeJson = JSON.parse(await readFile(claudeMcpPath, "utf8"));
    expect(claudeJson.mcpServers[LOCAL_DESKTOP_MCP_SERVER_ID].command).toBe(res.shimPath);

    const piJson = JSON.parse(await readFile(join(piDir, "mcp.json"), "utf8"));
    expect(piJson.mcpServers[LOCAL_DESKTOP_MCP_SERVER_ID]).toMatchObject({
      command: res.shimPath,
      enabled: true,
      exposure: "direct",
    });

    const snippets = formatLocalDesktopMcpConfigSnippets(res.shimPath);
    expect(snippets.claudeCliCommand).toContain("claude mcp add --transport stdio");
    expect(snippets.codexCliCommand).toContain("codex mcp add orbis-desktop");
    expect(snippets.piCliCommand).toContain("pi mcp add --exposure direct orbis-desktop");
  });
});
