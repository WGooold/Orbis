import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmod, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveStateDir } from "@orbis/e2e";
import type { ManagedExtensionTarget } from "@orbis/protocol";
import {
  MANAGED_EXTENSION_TARGETS,
  inspectTargetInfo,
  isManagedExtensionTarget,
  resolveAllTargetPaths,
  type ExtensionPathsOptions,
} from "./extension-targets.js";
import { ExtensionManager } from "./extension-manager.js";
import {
  executeLocalMcpTool,
  MCP_TOOL_DEFINITIONS,
} from "./gemini-mcp/mcp-tools.js";
import {
  resolveDesktopHelperExecutable,
  type DesktopHelperDriver,
} from "./remote-desktop-helper-client.js";
import {
  RemoteDesktopManager,
  type RemoteDesktopMcpMode,
} from "./remote-desktop-manager.js";

export type LocalMcpToolDefinition = (typeof MCP_TOOL_DEFINITIONS)[number];
type LocalMcpToolExecutionContext = NonNullable<Parameters<typeof executeLocalMcpTool>[2]>;

export const LOCAL_DESKTOP_MCP_SERVER_ID = "orbis-desktop";
export const LOCAL_DESKTOP_MCP_SERVER_NAME = "Orbis 桌面控制 (本地 stdio)";
export const LOCAL_DESKTOP_MCP_SERVER_VERSION = "1.0.0";

export const DESKTOP_MCP_TOOL_NAMES: readonly string[] = [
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

const DESKTOP_MCP_TOOL_SET: ReadonlySet<string> = new Set(DESKTOP_MCP_TOOL_NAMES);

const DEFAULT_MCP_PROTOCOL_VERSION = "2024-11-05";
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
]);

export const LOCAL_DESKTOP_MCP_INSTRUCTIONS = [
  "Orbis Local Desktop Control MCP (Freefall & Skydive-aligned Computer Use over local stdio — no domain or OAuth required):",
  "1. Same-turn Image + AX Element Table fusion: desktop_screenshot automatically returns snapshot_id + compact element_table lines (#e1..#eN Role \"Title\" @normX,normY) alongside the image, with visible password fields blacked out by default (and optional exclude_apps). You do NOT need a separate desktop_inspect round-trip before acting on #eN.",
  "2. Prefer non-intrusive Background execution + compact line commands: pass background=true (or mode='background') and commands=['click #e1', 'set #e2 \"hello\"', 'type #e2 \"hello\"', 'press Enter', 'scroll down 3', 'next tab'] with observe_after=true to desktop_batch so actions execute via AX / PID-targeted events without hijacking the user's physical mouse or foreground focus. Note: bare 'click X Y' uses [0..1000] normalized coordinates; use 'click px X Y' for logical window pixels (or '#eN' whenever available).",
  "3. Foreground Drive mode & safety: when background is false, clicks verify Z-order window occlusion (refusing off_target_window misclicks when a notification/popup covers the target), multi-step batches yield immediately on physical mouse/keyboard movement (human_input_takeover), session-lock/logout chords are blocked, and desktop_stop preempts any active batch/wait in <15ms.",
  "4. Visual Tutor / Guide mode: use desktop_annotate (or desktop_batch with mode='guide' and 'point #e1 \"Click here\"') to draw click-through, capture-excluded visual highlights on screen without touching the user's cursor.",
].join("\n");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractJsonRpcId(body: unknown): string | number | null {
  if (!isPlainObject(body)) return null;
  const id = body.id;
  if (typeof id === "string" || typeof id === "number" || id === null) return id;
  return null;
}

export function getLocalDesktopMcpToolDefinitions(options: {
  includeWorkspaceTools?: boolean | undefined;
} = {}): LocalMcpToolDefinition[] {
  if (options.includeWorkspaceTools) {
    return [...MCP_TOOL_DEFINITIONS];
  }
  return MCP_TOOL_DEFINITIONS.filter((tool) => DESKTOP_MCP_TOOL_SET.has(tool.name));
}

export interface LocalDesktopMcpDispatcherOptions {
  desktopControl: RemoteDesktopManager;
  includeWorkspaceTools?: boolean | undefined;
  /** Optional explicit MCP mode override; when omitted, hot-reloads remote-desktop-policy.json if changed on disk. */
  modeOverride?: RemoteDesktopMcpMode | undefined;
  /** Optional policy file path to watch for live mtime changes when modeOverride is omitted. */
  policyFilePath?: string | undefined;
  cwd?: string | undefined;
}

export class LocalDesktopMcpDispatcher {
  readonly #desktop: RemoteDesktopManager;
  readonly #tools: LocalMcpToolDefinition[];
  readonly #toolNames: ReadonlySet<string>;
  readonly #modeOverride: RemoteDesktopMcpMode | undefined;
  readonly #policyFilePath: string | undefined;
  readonly #cwd: string | undefined;
  readonly #inFlightByReqKey = new Map<string, AbortController>();
  #lastPolicyMtimeMs = -1;

  constructor(options: LocalDesktopMcpDispatcherOptions) {
    this.#desktop = options.desktopControl;
    this.#tools = getLocalDesktopMcpToolDefinitions({
      includeWorkspaceTools: options.includeWorkspaceTools,
    });
    this.#toolNames = new Set(this.#tools.map((t) => t.name));
    this.#modeOverride = options.modeOverride;
    this.#policyFilePath = options.policyFilePath;
    this.#cwd = options.cwd;
  }

  async init(): Promise<void> {
    await this.#desktop.ensureLoaded();
    if (this.#modeOverride) {
      await this.#desktop.setPolicy({ mcpMode: this.#modeOverride });
    } else if (this.#policyFilePath) {
      const st = await stat(this.#policyFilePath).catch(() => undefined);
      if (st) this.#lastPolicyMtimeMs = st.mtimeMs;
    }
  }

  async #reloadPolicyIfTouched(): Promise<void> {
    if (this.#modeOverride || !this.#policyFilePath) return;
    const st = await stat(this.#policyFilePath).catch(() => undefined);
    if (!st || st.mtimeMs === this.#lastPolicyMtimeMs) return;
    this.#lastPolicyMtimeMs = st.mtimeMs;
    try {
      const { readFile } = await import("node:fs/promises");
      const raw = JSON.parse(await readFile(this.#policyFilePath, "utf8")) as { mcpMode?: unknown };
      if (raw.mcpMode === "off" || raw.mcpMode === "view_only" || raw.mcpMode === "full_control") {
        await this.#desktop.setPolicy({ mcpMode: raw.mcpMode });
      }
    } catch {
      // Ignore transient atomic-write race on policy file
    }
  }

  async handleMessage(payload: unknown): Promise<unknown | undefined> {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request: empty batch" },
        };
      }
      const responses = (await Promise.all(payload.map((item) => this.#handleSingle(item)))).filter(
        (item) => item !== undefined,
      );
      return responses.length > 0 ? responses : undefined;
    }
    return this.#handleSingle(payload);
  }

  async #handleSingle(body: unknown): Promise<unknown | undefined> {
    if (!isPlainObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string" || !body.method.trim()) {
      return {
        jsonrpc: "2.0",
        id: extractJsonRpcId(body),
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      };
    }

    const method = body.method;
    const hasId = Object.prototype.hasOwnProperty.call(body, "id") && body.id !== undefined;
    const id = extractJsonRpcId(body);
    const params = body.params;

    if (method === "notifications/cancelled") {
      if (isPlainObject(params) && (typeof params.requestId === "string" || typeof params.requestId === "number")) {
        const key = `${typeof params.requestId}:${String(params.requestId)}`;
        const ctrl = this.#inFlightByReqKey.get(key);
        if (ctrl && !ctrl.signal.aborted) {
          ctrl.abort(new Error(typeof params.reason === "string" ? params.reason : "Cancelled by MCP client"));
        }
      }
      return hasId ? { jsonrpc: "2.0", id, result: {} } : undefined;
    }

    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      return hasId ? { jsonrpc: "2.0", id, result: {} } : undefined;
    }

    if (method === "initialize") {
      const requestedVersion =
        isPlainObject(params) && typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : undefined;
      const protocolVersion =
        requestedVersion && SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: LOCAL_DESKTOP_MCP_SERVER_ID,
            version: LOCAL_DESKTOP_MCP_SERVER_VERSION,
          },
          instructions: LOCAL_DESKTOP_MCP_INSTRUCTIONS,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "resources/list") {
      return { jsonrpc: "2.0", id, result: { resources: [] } };
    }

    if (method === "resources/templates/list") {
      return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
    }

    if (method === "prompts/list") {
      return { jsonrpc: "2.0", id, result: { prompts: [] } };
    }

    if (method === "tools/list") {
      await this.#reloadPolicyIfTouched();
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: this.#tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            ...(t.annotations ? { annotations: t.annotations } : {}),
          })),
        },
      };
    }

    if (method === "tools/call") {
      if (!isPlainObject(params) || typeof params.name !== "string" || !params.name.trim()) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: tools/call requires a tool name" },
        };
      }
      const toolName = params.name.trim();
      if (!this.#toolNames.has(toolName)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown desktop MCP tool: ${toolName}` },
        };
      }
      const toolArgs =
        params.arguments !== undefined && isPlainObject(params.arguments)
          ? params.arguments
          : {};

      await this.#reloadPolicyIfTouched();
      const controller = new AbortController();
      const reqKey = id !== null ? `${typeof id}:${String(id)}` : undefined;
      if (reqKey) {
        this.#inFlightByReqKey.set(reqKey, controller);
      }
      try {
        const execCtx: LocalMcpToolExecutionContext = {
          desktopControl: this.#desktop,
          signal: controller.signal,
          ...(this.#cwd ? { cwd: this.#cwd } : {}),
        };
        const result = await executeLocalMcpTool(toolName, toolArgs, execCtx);
        return {
          jsonrpc: "2.0",
          id,
          result,
        };
      } finally {
        if (reqKey) {
          this.#inFlightByReqKey.delete(reqKey);
        }
      }
    }

    if (!hasId) return undefined;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  async shutdown(): Promise<void> {
    for (const ctrl of this.#inFlightByReqKey.values()) {
      if (!ctrl.signal.aborted) {
        ctrl.abort(new Error("MCP server shutting down"));
      }
    }
    this.#inFlightByReqKey.clear();
    await this.#desktop.mcpStop?.({ clear_annotations: true }).catch(() => {});
    await this.#desktop.close().catch(() => {});
  }
}

export interface StartLocalDesktopMcpStdioOptions {
  stateDir?: string | undefined;
  helperPath?: string | undefined;
  helperDriver?: DesktopHelperDriver | undefined;
  modeOverride?: RemoteDesktopMcpMode | undefined;
  includeWorkspaceTools?: boolean | undefined;
  stdin?: Readable | undefined;
  stdout?: Writable | undefined;
  cwd?: string | undefined;
  /** Redirect global console.log/info to stderr when using process.stdout (default true). */
  protectProcessStdout?: boolean | undefined;
}

export interface RunningLocalDesktopMcpStdio {
  readonly dispatcher: LocalDesktopMcpDispatcher;
  readonly done: Promise<void>;
  close(): Promise<void>;
}

/**
 * Starts a local `stdio` MCP server supporting BOTH standard newline-delimited JSON-RPC 2.0
 * (Codex, Claude Code, Cursor, OpenCode, AGY, Gemini CLI, Pi) AND `Content-Length:` LSP header framing.
 */
export async function startLocalDesktopMcpStdioServer(
  options: StartLocalDesktopMcpStdioOptions = {},
): Promise<RunningLocalDesktopMcpStdio> {
  const input = options.stdin ?? process.stdin;
  const output = options.stdout ?? process.stdout;
  if (options.protectProcessStdout !== false && output === process.stdout) {
    const redirectToStderr = (...args: unknown[]) => {
      process.stderr.write(`${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`);
    };
    console.log = redirectToStderr;
    console.info = redirectToStderr;
  }

  const stateDir = resolveStateDir(options.stateDir);
  if (options.helperPath?.trim()) {
    process.env.ORBIS_DESKTOP_HELPER_PATH = resolve(options.helperPath.trim());
  }

  const desktop = new RemoteDesktopManager({
    stateDir,
    udpOptions: false,
    ...(options.helperDriver ? { helper: options.helperDriver } : {}),
    log: (line) => {
      process.stderr.write(`[orbis-desktop-mcp] ${line}\n`);
    },
  });

  const dispatcher = new LocalDesktopMcpDispatcher({
    desktopControl: desktop,
    includeWorkspaceTools: options.includeWorkspaceTools,
    modeOverride: options.modeOverride,
    policyFilePath: join(stateDir, "remote-desktop-policy.json"),
    cwd: options.cwd,
  });
  await dispatcher.init();

  type FramingMode = "newline" | "content-length";
  let responseFraming: FramingMode = "newline";
  let buffer: Buffer = Buffer.alloc(0);
  let closed = false;
  const activeDispatch = new Set<Promise<void>>();

  const writeFrame = (payload: unknown, framing: FramingMode): void => {
    if (closed || payload === undefined) return;
    const json = JSON.stringify(payload);
    if (framing === "content-length") {
      const byteLen = Buffer.byteLength(json, "utf8");
      output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  };

  const dispatchFrame = (rawUtf8: string, framing: FramingMode): void => {
    const trimmed = rawUtf8.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeFrame(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON" },
        },
        framing,
      );
      return;
    }

    const task = (async () => {
      try {
        const res = await dispatcher.handleMessage(parsed);
        if (res !== undefined) {
          writeFrame(res, framing);
        }
      } catch (err) {
        writeFrame(
          {
            jsonrpc: "2.0",
            id: extractJsonRpcId(parsed),
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          },
          framing,
        );
      }
    })();
    activeDispatch.add(task);
    void task.finally(() => activeDispatch.delete(task));
  };

  const drainBuffer = (): void => {
    while (buffer.length > 0) {
      // Skip leading CR/LF whitespace between frames
      let lead = 0;
      while (lead < buffer.length && (buffer[lead] === 0x20 || buffer[lead] === 0x09 || buffer[lead] === 0x0d || buffer[lead] === 0x0a)) {
        // Stop before newline if buffer is empty; stripping leading CR/LF between messages is safe
        lead += 1;
      }
      if (lead > 0) {
        buffer = buffer.subarray(lead);
      }
      if (buffer.length === 0) break;

      const headAscii = buffer.subarray(0, Math.min(buffer.length, 32)).toString("ascii");
      if (/^Content-Length\s*:/i.test(headAscii)) {
        responseFraming = "content-length";
        let sepIdx = buffer.indexOf("\r\n\r\n");
        let sepLen = 4;
        if (sepIdx === -1) {
          sepIdx = buffer.indexOf("\n\n");
          sepLen = 2;
        }
        if (sepIdx === -1) break; // Wait for full header
        const headerBlock = buffer.subarray(0, sepIdx).toString("ascii");
        const match = /Content-Length\s*:\s*(\d+)/i.exec(headerBlock);
        if (!match) {
          buffer = buffer.subarray(sepIdx + sepLen);
          continue;
        }
        const contentLen = Number.parseInt(match[1]!, 10);
        if (!Number.isFinite(contentLen) || contentLen < 0 || contentLen > 32 * 1024 * 1024) {
          buffer = Buffer.alloc(0);
          writeFrame(
            { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Content-Length" } },
            "content-length",
          );
          break;
        }
        const bodyStart = sepIdx + sepLen;
        if (buffer.length < bodyStart + contentLen) break; // Wait for full body
        const bodyUtf8 = buffer.subarray(bodyStart, bodyStart + contentLen).toString("utf8");
        buffer = buffer.subarray(bodyStart + contentLen);
        dispatchFrame(bodyUtf8, "content-length");
        continue;
      }

      // Standard MCP stdio newline-delimited JSON-RPC frame
      responseFraming = "newline";
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) break;
      const lineUtf8 = buffer.subarray(0, nlIdx).toString("utf8");
      buffer = buffer.subarray(nlIdx + 1);
      dispatchFrame(lineUtf8, responseFraming);
    }
  };

  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", onEnd);
    await Promise.allSettled([...activeDispatch]);
    await dispatcher.shutdown();
    resolveDone();
  };

  const onData = (chunk: Buffer | string): void => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    buffer = buffer.length === 0 ? buf : Buffer.concat([buffer, buf]);
    drainBuffer();
  };

  const onEnd = (): void => {
    if (buffer.length > 0) {
      const trailing = buffer.toString("utf8").trim();
      buffer = Buffer.alloc(0);
      if (trailing.startsWith("{") || trailing.startsWith("[")) {
        dispatchFrame(trailing, responseFraming);
      }
    }
    void close();
  };

  input.on("data", onData);
  input.on("end", onEnd);
  input.on("close", onEnd);
  if (typeof (input as NodeJS.ReadStream).resume === "function") {
    input.resume();
  }

  return {
    dispatcher,
    done,
    close,
  };
}

export interface StartLocalDesktopMcpHttpOptions {
  host?: string | undefined;
  port?: number | undefined;
  token?: string | undefined;
  stateDir?: string | undefined;
  helperPath?: string | undefined;
  helperDriver?: DesktopHelperDriver | undefined;
  modeOverride?: RemoteDesktopMcpMode | undefined;
  includeWorkspaceTools?: boolean | undefined;
}

export interface RunningLocalDesktopMcpHttp {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly dispatcher: LocalDesktopMcpDispatcher;
  close(): Promise<void>;
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function isAllowedLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  return (
    /^127\.0\.0\.1(?::\d+)?$/.test(trimmed) ||
    /^localhost(?::\d+)?$/.test(trimmed) ||
    /^\[::1\](?::\d+)?$/.test(trimmed)
  );
}

/**
 * Optional strict `127.0.0.1`-only Loopback Streamable HTTP `/mcp` server for local agents that prefer HTTP MCP.
 */
export async function startLocalDesktopMcpLoopbackHttpServer(
  options: StartLocalDesktopMcpHttpOptions = {},
): Promise<RunningLocalDesktopMcpHttp> {
  const bindHost = options.host?.trim() || "127.0.0.1";
  if (bindHost !== "127.0.0.1" && bindHost !== "::1" && bindHost !== "localhost") {
    throw new Error(`Refusing non-loopback bind address '${bindHost}' for local desktop MCP HTTP server.`);
  }
  const bindPort = options.port ?? 0;
  const expectedToken = options.token?.trim() || undefined;
  const stateDir = resolveStateDir(options.stateDir);
  if (options.helperPath?.trim()) {
    process.env.ORBIS_DESKTOP_HELPER_PATH = resolve(options.helperPath.trim());
  }

  const desktop = new RemoteDesktopManager({
    stateDir,
    udpOptions: false,
    ...(options.helperDriver ? { helper: options.helperDriver } : {}),
    log: (line) => {
      process.stderr.write(`[orbis-desktop-mcp:http] ${line}\n`);
    },
  });

  const dispatcher = new LocalDesktopMcpDispatcher({
    desktopControl: desktop,
    includeWorkspaceTools: options.includeWorkspaceTools,
    modeOverride: options.modeOverride,
    policyFilePath: join(stateDir, "remote-desktop-policy.json"),
  });
  await dispatcher.init();

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (!isLoopbackAddress(req.socket.remoteAddress) || !isAllowedLoopbackHostHeader(req.headers.host)) {
      res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "loopback_only" }));
      return;
    }

    if (expectedToken) {
      const auth = req.headers.authorization ?? "";
      const xToken = typeof req.headers["x-orbis-mcp-token"] === "string" ? req.headers["x-orbis-mcp-token"] : "";
      if (auth !== `Bearer ${expectedToken}` && xToken !== expectedToken) {
        res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
    }

    const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    if (urlObj.pathname !== "/mcp" && urlObj.pathname !== "/") {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }

    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          name: LOCAL_DESKTOP_MCP_SERVER_ID,
          version: LOCAL_DESKTOP_MCP_SERVER_VERSION,
          transport: "streamable-http",
          tools: DESKTOP_MCP_TOOL_NAMES,
        }),
      );
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { allow: "GET, POST" });
      res.end();
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const b = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
      total += b.length;
      if (total > 8 * 1024 * 1024) {
        res.writeHead(413, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "payload_too_large" }));
        return;
      }
      chunks.push(b);
    }

    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }

    const out = await dispatcher.handleMessage(body);
    if (out === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(out));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(bindPort, bindHost, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : bindPort;
  const hostForUrl = bindHost === "::1" ? "[::1]" : "127.0.0.1";
  const url = `http://${hostForUrl}:${actualPort}/mcp`;

  return {
    url,
    host: bindHost,
    port: actualPort,
    dispatcher,
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      await dispatcher.shutdown();
    },
  };
}

// ── Self-Contained Local Launcher Shim & ExtensionManager Integration ──

export interface MaterializeDesktopMcpShimOptions {
  stateDir?: string | undefined;
  nodeExecutablePath?: string | undefined;
  entryScriptPath?: string | undefined;
  helperExecutablePath?: string | undefined;
  osPlatform?: NodeJS.Platform | undefined;
}

function resolveBundledNodeExecutable(osPlatform: NodeJS.Platform, entryScriptPath: string): string {
  const execBase = process.execPath.toLowerCase();
  if (execBase.endsWith("node") || execBase.endsWith("node.exe")) {
    return process.execPath;
  }
  const distDir = dirname(entryScriptPath);
  const runtimeDir = resolve(distDir, "..", "..", "..");
  const candidates =
    osPlatform === "win32"
      ? [
          join(runtimeDir, "node", "node.exe"),
          join(runtimeDir, "..", "node.exe"),
        ]
      : [
          join(runtimeDir, "node", "bin", "node"),
          "/opt/homebrew/bin/node",
          "/usr/local/bin/node",
        ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return process.execPath;
}

async function atomicWriteShimFile(targetPath: string, content: string, mode?: number): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined) {
      await chmod(tmpPath, mode).catch(() => {});
    }
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Materializes a stable, zero-domain `stdio` launcher shim inside `<stateDir>/bin/`:
 * - macOS / Linux: `~/.orbis/bin/orbis-desktop-mcp` (`0o755` POSIX `/bin/sh` wrapper)
 * - Windows: `%USERPROFILE%\.orbis\bin\orbis-desktop-mcp.cmd` (plus POSIX wrapper for Git Bash / MSYS)
 */
export async function materializeLocalDesktopMcpShim(
  options: MaterializeDesktopMcpShimOptions = {},
): Promise<{ shimPath: string; nodePath: string; entryScriptPath: string; helperPath?: string }> {
  const osPlatform = options.osPlatform ?? process.platform;
  const stateDir = resolve(resolveStateDir(options.stateDir));
  const defaultEntry = fileURLToPath(new URL("./desktop-mcp-bin.js", import.meta.url));
  const entryScriptPath = resolve(options.entryScriptPath ?? defaultEntry);
  const nodePath = resolve(options.nodeExecutablePath ?? resolveBundledNodeExecutable(osPlatform, entryScriptPath));
  const helperPath = options.helperExecutablePath ?? resolveDesktopHelperExecutable({ platform: osPlatform });

  const binDir = join(stateDir, "bin");
  const posixPath = join(binDir, "orbis-desktop-mcp");
  const escapePosixDouble = (s: string) => s.replace(/(["\\$`])/g, "\\$1");
  const posixLines = [
    "#!/bin/sh",
    `export ORBIS_STATE_DIR="\${ORBIS_STATE_DIR:-${escapePosixDouble(stateDir)}}"`,
    ...(helperPath ? [`export ORBIS_DESKTOP_HELPER_PATH="\${ORBIS_DESKTOP_HELPER_PATH:-${escapePosixDouble(helperPath)}}"`] : []),
    `exec "${escapePosixDouble(nodePath)}" "${escapePosixDouble(entryScriptPath)}" "$@"`,
    "",
  ];
  await atomicWriteShimFile(posixPath, posixLines.join("\n"), 0o755);

  if (osPlatform === "win32") {
    const cmdPath = join(binDir, "orbis-desktop-mcp.cmd");
    const cmdLines = [
      "@echo off",
      `if "%ORBIS_STATE_DIR%"=="" set "ORBIS_STATE_DIR=${stateDir}"`,
      ...(helperPath ? [`if "%ORBIS_DESKTOP_HELPER_PATH%"=="" set "ORBIS_DESKTOP_HELPER_PATH=${helperPath}"`] : []),
      `"${nodePath}" "${entryScriptPath}" %*`,
      "",
    ];
    await atomicWriteShimFile(cmdPath, cmdLines.join("\r\n"));
    return {
      shimPath: cmdPath,
      nodePath,
      entryScriptPath,
      ...(helperPath ? { helperPath } : {}),
    };
  }

  return {
    shimPath: posixPath,
    nodePath,
    entryScriptPath,
    ...(helperPath ? { helperPath } : {}),
  };
}

export interface EnsureLocalDesktopMcpExtensionsOptions extends MaterializeDesktopMcpShimOptions {
  extensions?: ExtensionManager | undefined;
  extensionPaths?: ExtensionPathsOptions | undefined;
  /** Optional target enablement map (when omitted, preserves existing user toggles or seeds disabled). */
  enabledTargets?: Partial<Record<ManagedExtensionTarget, boolean>> | undefined;
}

/**
 * Materializes `~/.orbis/bin/orbis-desktop-mcp` (`.cmd` on Windows) and registers `orbis-desktop`
 * in Orbis `ExtensionManager` so local agents (Codex, Claude Code, OpenCode, AGY, Pi, Kimi Code, Hermes, DSH, OpenClaw)
 * can toggle or install it with one click — zero domain, zero TLS, zero OAuth.
 */
export async function ensureLocalDesktopMcpInExtensions(
  options: EnsureLocalDesktopMcpExtensionsOptions = {},
): Promise<{ shimPath: string; appliedTargets: ManagedExtensionTarget[] }> {
  const stateDir = resolve(resolveStateDir(options.stateDir));
  const { shimPath } = await materializeLocalDesktopMcpShim({ ...options, stateDir });
  const manager = options.extensions ?? new ExtensionManager(stateDir, options.extensionPaths);

  const existing = await manager.getMcpServer(LOCAL_DESKTOP_MCP_SERVER_ID).catch(() => undefined);
  const desiredSpec = {
    type: "stdio" as const,
    command: shimPath,
  };

  const needsSave =
    !existing ||
    existing.spec.type !== "stdio" ||
    existing.spec.command !== shimPath ||
    options.enabledTargets !== undefined;

  if (needsSave) {
    await manager.saveMcpServer({
      id: LOCAL_DESKTOP_MCP_SERVER_ID,
      name: LOCAL_DESKTOP_MCP_SERVER_NAME,
      description:
        "免域名本地 stdio 电脑屏幕感知与操控 MCP（11 个 Skydive 级 desktop_* 工具：截屏/OCR/局部放大、键鼠平滑拖拽、窗口管理、AX/MSAA 控件树、截屏隐身穿透标注、多步连招与毫秒级急停）",
      tags: ["desktop", "computer-use", "skydive", "stdio", "local"],
      spec: desiredSpec,
      ...(options.enabledTargets ? { enabledTargets: options.enabledTargets } : {}),
    });
  }

  const updated = await manager.getMcpServer(LOCAL_DESKTOP_MCP_SERVER_ID).catch(() => undefined);
  const appliedTargets = MANAGED_EXTENSION_TARGETS.filter((t) => updated?.targets[t]?.enabled === true);
  return { shimPath, appliedTargets };
}

export function formatLocalDesktopMcpConfigSnippets(shimPath: string): {
  mcpJson: string;
  codexToml: string;
  claudeCliCommand: string;
  codexCliCommand: string;
  piCliCommand: string;
} {
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        [LOCAL_DESKTOP_MCP_SERVER_ID]: {
          command: shimPath,
          args: [],
        },
      },
    },
    null,
    2,
  );
  const escapedTomlCmd = shimPath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const codexToml = `[mcp_servers.${LOCAL_DESKTOP_MCP_SERVER_ID}]\ncommand = "${escapedTomlCmd}"\nargs = []`;
  const quoted = shimPath.includes(" ") ? `"${shimPath}"` : shimPath;
  return {
    mcpJson,
    codexToml,
    claudeCliCommand: `claude mcp add --transport stdio --scope user ${LOCAL_DESKTOP_MCP_SERVER_ID} -- ${quoted}`,
    codexCliCommand: `codex mcp add ${LOCAL_DESKTOP_MCP_SERVER_ID} -- ${quoted}`,
    piCliCommand: `pi mcp add --exposure direct ${LOCAL_DESKTOP_MCP_SERVER_ID} -- ${quoted}`,
  };
}

const DESKTOP_MCP_USAGE = `orbis desktop-mcp —— 免域名本地 stdio 电脑屏幕控制 MCP（供 Codex / Claude Code / Cursor / OpenCode / AGY 等本地 Agent 直接调用）

用法：
  orbis desktop-mcp                         直接以 stdio 模式启动 MCP 服务（默认暴露 11 个 desktop_* 工具）
  orbis desktop-mcp install [选项]          生成 ~/.orbis/bin/orbis-desktop-mcp 启动器并写入本地 Agent 配置
  orbis desktop-mcp print-config            打印可直接粘贴到各本地 Agent 的 stdio JSON / TOML 配置片段

选项：
  --mode <full_control|view_only>           覆盖当前进程的屏幕控制权限（默认实时读取 Host 的 remote-desktop-policy.json）
  --http <[127.0.0.1:]port>                 以本机 127.0.0.1 Loopback Streamable HTTP (/mcp) 模式启动（0 为随机空闲端口）
  --token <secret>                          --http 模式下的可选 Bearer 鉴权令牌
  --targets <codex,claude,opencode,...>     install 子命令：指定要启用的本地 Agent 目标列表
  --all-installed                           install 子命令：自动为本机所有已安装的受管本地 Agent 启用
  --state-dir <path>                        覆盖状态目录（默认 ~/.orbis）
  --helper-path <path>                      覆盖原生 orbis-desktop-helper 可执行文件路径
  --include-workspace-tools                 额外暴露 9 个本机文件/命令行工具（默认关闭，避免与本地 Agent 自带工具重名）
  -h, --help                                显示帮助信息
`;

function parseModeOption(raw: string | undefined): RemoteDesktopMcpMode | undefined {
  const val = (raw ?? process.env.ORBIS_DESKTOP_MCP_MODE ?? "").trim().toLowerCase();
  if (!val) return undefined;
  if (val === "full_control" || val === "view_only" || val === "off") {
    return val;
  }
  throw new Error(`Invalid --mode '${val}' (expected 'full_control' or 'view_only')`);
}

export async function runDesktopMcpCli(argv: string[]): Promise<void> {
  const parsed = parseArgs({
    args: argv,
    options: {
      mode: { type: "string" },
      http: { type: "string" },
      token: { type: "string" },
      targets: { type: "string" },
      "all-installed": { type: "boolean" },
      "state-dir": { type: "string" },
      "helper-path": { type: "string" },
      "include-workspace-tools": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });

  if (parsed.values.help) {
    process.stdout.write(DESKTOP_MCP_USAGE);
    return;
  }

  const subcommand = parsed.positionals[0];
  const stateDir = parsed.values["state-dir"];
  const helperPath = parsed.values["helper-path"];
  const modeOverride = parseModeOption(parsed.values.mode);
  const includeWorkspaceTools = parsed.values["include-workspace-tools"] === true;

  if (subcommand === "print-config") {
    const { shimPath } = await materializeLocalDesktopMcpShim({
      stateDir,
      ...(helperPath ? { helperExecutablePath: helperPath } : {}),
    });
    const snippets = formatLocalDesktopMcpConfigSnippets(shimPath);
    process.stdout.write(
      [
        `Launcher shim: ${shimPath}`,
        "",
        "# Claude Code / Cursor / OpenCode / AGY / Pi / Kimi Code (JSON):",
        snippets.mcpJson,
        "",
        "# Codex (~/.codex/config.toml):",
        snippets.codexToml,
        "",
        "# One-line CLI registration:",
        `  ${snippets.claudeCliCommand}`,
        `  ${snippets.codexCliCommand}`,
        "",
      ].join("\n"),
    );
    return;
  }

  if (subcommand === "install") {
    const resolvedState = resolve(resolveStateDir(stateDir));
    const enabledTargets: Partial<Record<ManagedExtensionTarget, boolean>> = {};
    if (parsed.values.targets?.trim()) {
      for (const rawTarget of parsed.values.targets.split(",")) {
        const t = rawTarget.trim();
        if (!t) continue;
        if (!isManagedExtensionTarget(t)) {
          throw new Error(
            `Unknown target '${t}'. Supported targets: ${MANAGED_EXTENSION_TARGETS.join(", ")}`,
          );
        }
        enabledTargets[t] = true;
      }
    } else if (parsed.values["all-installed"]) {
      const targetPathsMap = await resolveAllTargetPaths();
      const infos = await Promise.all(
        MANAGED_EXTENSION_TARGETS.map((t) => inspectTargetInfo(targetPathsMap[t])),
      );
      for (const info of infos) {
        if (info.installed && info.supportsMcp && !info.remote && isManagedExtensionTarget(info.target)) {
          enabledTargets[info.target] = true;
        }
      }
    }

    const res = await ensureLocalDesktopMcpInExtensions({
      stateDir: resolvedState,
      ...(helperPath ? { helperExecutablePath: helperPath } : {}),
      ...(Object.keys(enabledTargets).length > 0 ? { enabledTargets } : {}),
    });
    const snippets = formatLocalDesktopMcpConfigSnippets(res.shimPath);
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          server_id: LOCAL_DESKTOP_MCP_SERVER_ID,
          shim_path: res.shimPath,
          enabled_targets: res.appliedTargets,
          claude_cli: snippets.claudeCliCommand,
          codex_cli: snippets.codexCliCommand,
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }

  if (parsed.values.http !== undefined) {
    const rawHttp = parsed.values.http.trim();
    let host = "127.0.0.1";
    let port = 0;
    if (rawHttp.includes(":")) {
      const idx = rawHttp.lastIndexOf(":");
      host = rawHttp.slice(0, idx) || "127.0.0.1";
      port = Number.parseInt(rawHttp.slice(idx + 1), 10);
    } else if (rawHttp.length > 0) {
      port = Number.parseInt(rawHttp, 10);
    }
    if (!Number.isFinite(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid --http port in '${rawHttp}'`);
    }
    const server = await startLocalDesktopMcpLoopbackHttpServer({
      host,
      port,
      token: parsed.values.token,
      stateDir,
      helperPath,
      modeOverride,
      includeWorkspaceTools,
    });
    process.stderr.write(`[orbis-desktop-mcp] Listening on ${server.url} (loopback only)\n`);
    await new Promise<void>((resolveStop) => {
      const onSig = () => {
        process.off("SIGINT", onSig);
        process.off("SIGTERM", onSig);
        void server.close().finally(resolveStop);
      };
      process.on("SIGINT", onSig);
      process.on("SIGTERM", onSig);
    });
    return;
  }

  // Default: pure local stdio MCP server
  const running = await startLocalDesktopMcpStdioServer({
    stateDir,
    helperPath,
    modeOverride,
    includeWorkspaceTools,
  });
  const onSignal = () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    void running.close();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  await running.done;
}
