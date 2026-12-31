/**
 * Host 的本机 loopback 端点（spec §7.3）。
 *
 * 它是**本机的一条「本地 Relay」**：说的就是 runtime 侧那套既有协议
 * （`runtime.authenticate` / `runtime.event` / `runtime.command` / `runtime.ready` …）。
 * 之所以复用而不是另起一套，是因为 Pi 扩展那侧只需要换 URL 与凭据，
 * `RuntimeBridgeTransport` 之上的全部语义一行不改——另起一套只会让两侧的语义漂移。
 *
 * loopback 上**不再套 v2 Envelope**。E2E 的边界是「手机 ↔ Host」：Host 已经在明文域里
 * 持有全部会话内容，再在 127.0.0.1 上包一层 AEAD 不增加任何边界，只是自我安慰。
 *
 * 临时 token 的性质是**防手滑，不是安全边界**（见 `LoopbackDescriptorSchema` 的注释）。
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";

import {
  LOOPBACK_DESCRIPTOR_FILE,
  LOOPBACK_PATH,
  LoopbackInboundSchema,
  PROTOCOL_VERSION,
  PROTOCOL_VERSION_ERROR_CODE,
  type LoopbackDescriptor,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeMetadata,
} from "@orbis/protocol";
import WebSocket, { WebSocketServer } from "ws";
import type { ClaudeModsPoll } from "./claude-mods-bridge.js";
import { boundRuntimeCapabilities } from "./bound-runtime-capabilities.js";
import { processAlive } from "./codex-desktop-endpoint.js";
import { normalizeDeviceRequest, convertDeviceBinary, type DeviceProtocolVersion } from "./device-protocol.js";

export type CodexLaunchRequest = { cwd: string };
export type CodexLaunchResult = { endpoint: string; command: string; prefixArgs: readonly string[] };

export type HostLoopbackServerOptions = {
  stateDir: string;
  hostId: string;
  log?: (line: string) => void;
  /** 本机 runtime 注册（含 `/reload` 之后带着同一个 runtimeId 重新注册）。 */
  admitRuntime?: (metadata?: RuntimeMetadata) => boolean;
  onRuntimeOnline?: (runtime: RuntimeMetadata) => void;
  onRuntimeOffline?: (runtimeId: string, reason: string) => void;
  onRuntimeEvent?: (runtimeId: string, sequence: number, event: RuntimeEvent) => void;
  /** 终端 shim 请求官方 Codex 接入同一个 app-server。 */
  onCodexLaunch?: (request: CodexLaunchRequest) => Promise<CodexLaunchResult>;
  /** Claude Code command Hook bridge. The request is held synchronously until resolved. */
  onClaudeHook?: (input: unknown, signal?: AbortSignal) => Promise<unknown>;
  /** Authenticated Claude Mods long-poll bridge; the TUI remains the execution owner. */
  onClaudeModsHello?: (input: unknown) => { ok: boolean; [key: string]: unknown };
  /** Authenticated Claude Desktop local Code handshake (opt-in only; returns 503 when unset). */
  onClaudeDesktopHello?: (input: unknown, signal: AbortSignal) => Promise<{ ok: boolean; [key: string]: unknown }>;
  onClaudeModsPoll?: (input: unknown) => ClaudeModsPoll;
  onClaudeModsEvent?: (input: unknown, signal?: AbortSignal) => "accepted" | "invalid" | "stale" | "offline" | Promise<"accepted" | "invalid" | "stale" | "offline">;
  onFileChangeBoundary?: (input: unknown, signal?: AbortSignal) => Promise<boolean>;
  onBotRpc?: (input: unknown, signal?: AbortSignal) => Promise<unknown>;
  onProviderRpc?: (input: unknown, signal?: AbortSignal) => Promise<unknown>;
  onBotMcp?: (input: { botId: string; mcpToken: string; body: unknown }, signal: AbortSignal) => Promise<{ status: number; body?: unknown }>;
  onBotWebhook?: (input: {
    botId: string;
    connectorId: string;
    headers: Record<string, string | string[] | undefined>;
    rawBody: Buffer;
  }) => Promise<{ status: number; body: Record<string, unknown> }>;

  /** 本机 runtime 推上来的二进制帧（artifact 分片）。 */
  onRuntimeFrame?: (runtimeId: string, frame: Buffer) => void;
};

type LocalRuntime = {
  protocolVersion: DeviceProtocolVersion;
  metadata: RuntimeMetadata;
  socket: WebSocket;
  pid?: number;
  supportsProcessFold?: boolean;
  /**
   * 最近一次 `runtime.capabilities`（slash 命令词表）。
   *
   * 目录重播只带 metadata，而手机侧的 `device.ready` / `runtime.online` 会把 capabilities
   * 清掉——不清就会拿着上一个 session 的命令词表。所以重连后必须把这份词表补发一次，
   * 否则 `/` 菜单要等到下一轮 turn 结束（agent_settled 刷新 capabilities）才回来。
   */
  capabilities?: Extract<RuntimeEvent, { type: "runtime.capabilities" }>;
};

const INITIAL_RECONNECT_HINT = "Host 已退出，Pi 扩展会回落到 Relay";

/**
 * 一台机器上跑多个 Host 是合法的（不同 stateDir 就是不同的 Host），
 * 所以 loopback 端口不能固定：固定端口会让第二个 Host 起不来，或者让扩展接到错的那个。
 */
export class HostLoopbackServer {
  readonly #options: HostLoopbackServerOptions;
  readonly #token = randomBytes(32).toString("base64url");
  readonly #runtimes = new Map<string, LocalRuntime>();
  #server: Server | undefined;
  #wss: WebSocketServer | undefined;
  #descriptor: LoopbackDescriptor | undefined;
  #descriptorPath: string | undefined;
  #exitCleanup: (() => void) | undefined;

  constructor(options: HostLoopbackServerOptions) {
    this.#options = options;
  }

  get descriptor(): LoopbackDescriptor | undefined {
    return this.#descriptor;
  }

  get descriptorPath(): string | undefined {
    return this.#descriptorPath;
  }

  /** 当前在线（已注册且 socket 未关）的本机 runtime。 */
  get runtimes(): readonly RuntimeMetadata[] {
    return [...this.#runtimes.values()].map((entry) => entry.metadata);
  }

  /**
   * 在线 runtime 最近一次上报的命令词表，按 registration 顺序。
   *
   * 手机重连时用它补发：目录只带 metadata，capabilities 靠这个字段单独重播。
   * 没上报过 capabilities 的 runtime（老版扩展）不在结果里。
   */
  runtimeCapabilities(): readonly { runtimeId: string; event: Extract<RuntimeEvent, { type: "runtime.capabilities" }> }[] {
    return [...this.#runtimes.entries()]
      .flatMap(([runtimeId, entry]) => entry.capabilities === undefined
        ? []
        : [{ runtimeId, event: entry.capabilities }]);
  }

  isOnline(runtimeId: string): boolean {
    return this.#runtimes.has(runtimeId);
  }

  runtimePid(runtimeId: string): number | undefined {
    return this.#runtimes.get(runtimeId)?.pid;
  }

  supportsProcessFold(runtimeId: string): boolean {
    return this.#runtimes.get(runtimeId)?.supportsProcessFold === true;
  }

  /** 绑定 127.0.0.1 上的随机端口，写发现文件。 */
  async start(): Promise<LoopbackDescriptor> {
    if (this.#server !== undefined) throw new Error("loopback 服务已经在运行");

    const wss = new WebSocketServer({ noServer: true });
    // Optional source fields are negotiated outside the strict 18/19 business messages.
    // Older runtimes ignore this HTTP header; upgraded Pi retains the field only for this socket.
    wss.on("headers", headers => {
      headers.push("X-Orbis-Session-Turn-Outcome: 1");
      // Pi must know the strict metadata additions before it authenticates.
      headers.push("X-Orbis-Runtime-Model-State: 1");
      headers.push("X-Orbis-Message-Render: 1");
      headers.push("X-Orbis-Process-Fold: 1");
    });
    const server = createServer((request, response) => {
      void this.#handleHttp(request, response);
    });
    server.on("upgrade", (request, socket, head) => {
      if (new URL(request.url ?? "/", "ws://127.0.0.1").pathname !== LOOPBACK_PATH) {
        socket.destroy();
        return;
      }
      const rawPid = request.headers["x-orbis-client-pid"];
      const parsedPid = typeof rawPid === "string" ? Number(rawPid.trim()) : Number.NaN;
      const clientPid = Number.isSafeInteger(parsedPid) && parsedPid > 1 && parsedPid !== process.pid && processAlive(parsedPid)
        ? parsedPid
        : undefined;
      const supportsProcessFold = request.headers["x-orbis-process-fold"] === "1";
      wss.handleUpgrade(request, socket, head, (client) => this.#handleConnection(client, clientPid, supportsProcessFold));
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      // 只监听回环地址：这条通道的定位就是「本机」。
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    this.#server = server;
    this.#wss = wss;
    const { port } = server.address() as AddressInfo;
    const descriptor: LoopbackDescriptor = {
      version: 1,
      url: `ws://127.0.0.1:${port}`,
      token: this.#token,
      hostId: this.#options.hostId,
      pid: process.pid,
    };
    this.#descriptor = descriptor;
    this.#descriptorPath = join(this.#options.stateDir, LOOPBACK_DESCRIPTOR_FILE);
    await writePrivateJson(this.#descriptorPath, descriptor);
    const descriptorPath = this.#descriptorPath;
    this.#exitCleanup = () => {
      try {
        const current = JSON.parse(readFileSync(descriptorPath, "utf8")) as Partial<LoopbackDescriptor>;
        if (current.pid === descriptor.pid && current.token === descriptor.token && current.url === descriptor.url) rmSync(descriptorPath, { force: true });
      } catch { /* The descriptor may already be gone or unreadable during process exit. */ }
    };
    process.once("exit", this.#exitCleanup);
    this.#options.log?.(`loopback 监听 ${descriptor.url}${LOOPBACK_PATH}`);
    return descriptor;
  }

  async stop(): Promise<void> {
    for (const entry of [...this.#runtimes.values()]) {
      entry.socket.close(1001, "host shutdown");
    }
    this.#runtimes.clear();

    const descriptor = this.#descriptor;
    const descriptorPath = this.#descriptorPath;
    if (this.#exitCleanup !== undefined) process.removeListener("exit", this.#exitCleanup);
    this.#exitCleanup = undefined;
    const wss = this.#wss;
    const server = this.#server;
    this.#wss = undefined;
    this.#server = undefined;
    this.#descriptor = undefined;

    await new Promise<void>((resolve) => wss?.close(() => resolve()) ?? resolve());
    await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());

    // 发现文件必须比服务先消失：留着一个指向死端口的文件，扩展会连上去然后空等。
    if (descriptorPath !== undefined && descriptor !== undefined) {
      try {
        const current = JSON.parse(await readFile(descriptorPath, "utf8")) as Partial<LoopbackDescriptor>;
        if (current.pid === descriptor.pid && current.token === descriptor.token && current.url === descriptor.url) await rm(descriptorPath, { force: true });
      } catch { /* The descriptor may already be gone. */ }
      this.#descriptorPath = undefined;
    }
  }

  /** 向下行一条命令。目标不在线时返回 `false`，由调用方决定怎么回报设备。 */
  sendCommand(runtimeId: string, commandId: string, command: RuntimeCommand): boolean {
    let projected = command;
    if (!this.supportsProcessFold(runtimeId)) {
      if (command.type === "session.process.read") return false;
      if (command.type === "session.sync" && (command.processFold !== undefined || command.stopAtEntryId !== undefined)) {
        if (command.processFold === "expand") return false;
        const stripped = { ...command };
        delete stripped.processFold;
        delete stripped.stopAtEntryId;
        projected = stripped;
      }
    }
    return this.#send(runtimeId, {
      type: "runtime.command",
      protocolVersion: PROTOCOL_VERSION,
      runtimeId,
      commandId,
      command: projected,
    });
  }

  sendResync(runtimeId: string, reason: string): boolean {
    return this.#send(runtimeId, { type: "runtime.resync", runtimeId, reason });
  }

  /** 关闭一台本机 runtime 的通道（例如它对应的设备会话已经断开）。 */
  disconnect(runtimeId: string, reason: string): void {
    this.#runtimes.get(runtimeId)?.socket.close(1000, reason);
  }

  /** Retire the registration before closing the sockets; in-flight frames cannot reattach it. */
  disconnectRuntimes(reason: string): void {
    this.disconnectMatching(() => true, reason);
  }

  /** Retire matching runtime registrations synchronously and close their loopback sockets. */
  disconnectMatching(predicate: (runtimeId: string) => boolean, reason: string): void {
    for (const [runtimeId, entry] of [...this.#runtimes.entries()]) {
      if (!predicate(runtimeId)) continue;
      this.#runtimes.delete(runtimeId);
      entry.socket.close(1000, reason);
      this.#options.onRuntimeOffline?.(runtimeId, reason);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────

  async #handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const webhookMatch =
      /^\/v1\/bot\/webhook\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?:\/([A-Za-z0-9][A-Za-z0-9_-]{0,127}))?$/.exec(
        path,
      );
    if (webhookMatch) {
      if (request.method !== "POST") {
        response.writeHead(405, { allow: "POST" }).end();
        return;
      }
      const secFetchSite =
        typeof request.headers["sec-fetch-site"] === "string"
          ? request.headers["sec-fetch-site"].toLowerCase()
          : "";
      if (
        request.headers.origin !== undefined ||
        secFetchSite === "cross-site" ||
        secFetchSite === "same-site"
      ) {
        this.#writeJson(response, 403, { ok: false, error: "browser_csrf_rejected" });
        return;
      }
      if (!this.#options.onBotWebhook) {
        this.#writeJson(response, 503, { ok: false, error: "bot_webhook_unavailable" });
        return;
      }
      try {
        const rawBody = await readRequestBuffer(request, 256 * 1024);
        const pathToken = webhookMatch[3];
        const headers: Record<string, string | string[] | undefined> =
          pathToken && request.headers["x-orbis-webhook-token"] === undefined
            ? { ...request.headers, "x-orbis-webhook-token": pathToken }
            : request.headers;
        const result = await this.#options.onBotWebhook({
          botId: webhookMatch[1]!,
          connectorId: webhookMatch[2]!,
          headers,
          rawBody,
        });
        this.#writeJson(response, result.status, result.body);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const tooLarge = msg === "request too large";
        if (tooLarge) {
          response.once("finish", () => {
            request.destroy();
          });
        }
        this.#writeJson(
          response,
          tooLarge ? 413 : 400,
          { ok: false, error: tooLarge ? "request_too_large" : "invalid_webhook_request" },
        );
      }
      return;
    }
    const claudeDesktopHello = path === "/v1/claude/mods/desktop/hello";
    const claudeModsPath = claudeDesktopHello || path === "/v1/claude/mods/hello" || path === "/v1/claude/mods/poll" || path === "/v1/claude/mods/event";
    if (path !== "/v1/codex/launch" && path !== "/v1/claude/hook" && !claudeModsPath && path !== "/v1/changes/boundary" && path !== "/v1/bot/rpc" && path !== "/v1/bot/mcp" && path !== "/v1/providers/rpc") {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" }).end();
      return;
    }
    if (request.headers.authorization !== `Bearer ${this.#token}`) {
      this.#writeJson(response, 401, { error: "unauthorized" });
      return;
    }
    if (path === "/v1/bot/mcp") {
      if (this.#options.onBotMcp === undefined) {
        this.#writeJson(response, 503, { error: "bot_mcp_unavailable" });
        return;
      }
      const rawBotId = request.headers["x-orbis-bot-id"];
      const rawMcpToken = request.headers["x-orbis-bot-mcp-token"];
      const botId = typeof rawBotId === "string" ? rawBotId.trim() : "";
      const mcpToken = typeof rawMcpToken === "string" ? rawMcpToken.trim() : "";
      if (!botId || !mcpToken) {
        this.#writeJson(response, 400, { error: "missing_bot_mcp_headers" });
        return;
      }
      const controller = new AbortController();
      const disconnected = (): void => { if (!response.writableEnded) controller.abort(); };
      response.on("close", disconnected);
      try {
        const body = await readJsonRequest(request, 512 * 1024);
        const result = await this.#options.onBotMcp({ botId, mcpToken, body }, controller.signal);
        if (!controller.signal.aborted && !response.writableEnded) {
          if (result.body === undefined) {
            response.writeHead(result.status).end();
          } else {
            this.#writeJson(response, result.status, result.body);
          }
        }
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === "request too large";
        const invalidJson = error instanceof Error && error.message === "invalid JSON";
        if (!controller.signal.aborted && !response.writableEnded) {
          this.#writeJson(
            response,
            tooLarge ? 413 : invalidJson ? 400 : 500,
            { error: tooLarge ? "request_too_large" : invalidJson ? "invalid_json" : "bot_mcp_error" },
          );
        }
      } finally {
        response.off("close", disconnected);
      }
      return;
    }
    if (path === "/v1/providers/rpc") {
      const secFetchSite =
        typeof request.headers["sec-fetch-site"] === "string"
          ? request.headers["sec-fetch-site"].toLowerCase()
          : "";
      if (request.headers.origin !== undefined || secFetchSite === "cross-site" || secFetchSite === "same-site") {
        this.#writeJson(response, 403, { ok: false, error: "browser_csrf_rejected" });
        return;
      }
      if (this.#options.onProviderRpc === undefined) {
        this.#writeJson(response, 503, { ok: false, error: "providers_unavailable" });
        return;
      }
      try {
        const input = await readJsonRequest(request, 256 * 1024);
        const result = await this.#options.onProviderRpc(input);
        this.#writeJson(response, 200, result);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.#writeJson(response, msg === "request too large" ? 413 : 400, { ok: false, error: msg });
      }
      return;
    }
    if (path === "/v1/bot/rpc") {
      if (this.#options.onBotRpc === undefined) {
        this.#writeJson(response, 503, { ok: false, error: "bot_unavailable" });
        return;
      }
      try {
        const input = await readJsonRequest(request, 128 * 1024);
        const result = await this.#options.onBotRpc(input);
        this.#writeJson(response, 200, result);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.#writeJson(response, msg === "request too large" ? 413 : 400, { ok: false, error: msg });
      }
      return;
    }
    if (path === "/v1/changes/boundary") {
      const controller = new AbortController();
      const disconnected = (): void => { if (!response.writableEnded) controller.abort(); };
      response.on("close", disconnected);
      try {
        const input = await readJsonRequest(request, 32 * 1024);
        const accepted = await this.#options.onFileChangeBoundary?.(input, controller.signal) ?? false;
        if (!controller.signal.aborted) this.#writeJson(response, accepted ? 200 : 409, { ok: accepted });
      } catch { if (!controller.signal.aborted) this.#writeJson(response, 400, { ok: false }); }
      finally { response.off("close", disconnected); }
      return;
    }
    if (claudeModsPath) {
      const callback = claudeDesktopHello
        ? this.#options.onClaudeDesktopHello
        : path.endsWith("/hello")
          ? this.#options.onClaudeModsHello
          : path.endsWith("/poll")
            ? this.#options.onClaudeModsPoll
            : this.#options.onClaudeModsEvent;
      if (callback === undefined) {
        this.#writeJson(response, 503, { error: "claude_mods_unavailable" });
        return;
      }
      const controller = new AbortController();
      const disconnected = (): void => { if (!response.writableEnded) controller.abort(); };
      response.on("close", disconnected);
      try {
        const input = await readJsonRequest(request, 256 * 1024);
        const result = await callback(input, controller.signal);
        const status = typeof result === "string" ? result === "accepted" ? 202 : result === "invalid" ? 400 : 409
          : "ok" in result && result.ok === false ? 409 : 200;
        if (!controller.signal.aborted) this.#writeJson(response, status, typeof result === "string" ? { result } : result);
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === "request too large";
        if (!controller.signal.aborted) this.#writeJson(response, tooLarge ? 413 : 400, { error: tooLarge ? "request_too_large" : "invalid_json" });
      } finally { response.off("close", disconnected); }
      return;
    }
    if (path === "/v1/claude/hook") {
      if (this.#options.onClaudeHook === undefined) {
        this.#writeJson(response, 503, { error: "claude_unavailable" });
        return;
      }
      const abortController = new AbortController();
      const abortIfRequestDisconnected = (): void => {
        if (!request.complete && !response.writableEnded) abortController.abort();
      };
      // The request can be complete while the Hook response is still pending. In that
      // state the response-side close event is the only reliable disconnect signal.
      const abortIfResponseDisconnected = (): void => {
        if (!response.writableEnded) abortController.abort();
      };
      const cleanupAbort = (): void => {
        request.off("aborted", abortIfRequestDisconnected);
        request.off("close", abortIfRequestDisconnected);
        response.off("close", abortIfResponseDisconnected);
      };
      request.on("aborted", abortIfRequestDisconnected);
      request.on("close", abortIfRequestDisconnected);
      response.on("close", abortIfResponseDisconnected);
      try {
        const raw = await readRequestBody(request, 256 * 1024);
        let input: unknown;
        try { input = JSON.parse(raw) as unknown; } catch { this.#writeJson(response, 400, { error: "invalid_json" }); return; }
        const result = await this.#options.onClaudeHook(input, abortController.signal);
        if (!response.writableEnded && !abortController.signal.aborted) this.#writeJson(response, 200, result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.#options.log?.(`Claude Hook 请求失败：${message}`);
        if (!response.writableEnded && !abortController.signal.aborted) {
          this.#writeJson(response, message === "request too large" ? 413 : 400,
            { error: message === "request too large" ? "request_too_large" : "invalid_hook" });
        }
      } finally {
        cleanupAbort();
      }
      return;
    }
    if (this.#options.onCodexLaunch === undefined) {
      this.#writeJson(response, 503, { error: "codex_unavailable" });
      return;
    }
    try {
      const raw = await readRequestBody(request, 64 * 1024);
      const parsed = JSON.parse(raw) as { cwd?: unknown };
      if (typeof parsed.cwd !== "string" || parsed.cwd.trim().length === 0 || parsed.cwd.length > 4096) {
        this.#writeJson(response, 400, { error: "invalid_cwd" });
        return;
      }
      const result = await this.#options.onCodexLaunch({ cwd: parsed.cwd });
      this.#writeJson(response, 200, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#options.log?.(`Codex 终端启动请求失败：${message}`);
      this.#writeJson(response, 503, { error: "codex_unavailable" });
    }
  }

  #writeJson(response: ServerResponse, status: number, value: unknown): void {
    const body = JSON.stringify(value);
    response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
    response.end(body);
  }

  #handleConnection(socket: WebSocket, clientPid?: number, supportsProcessFold = false): void {
    let runtimeId: string | undefined;
    // 注册之前不允许发任何东西：一条未认证的连接不该能把事件灌进设备会话。
    let authenticated = false;
    let protocolVersion: DeviceProtocolVersion | undefined;

    socket.on("message", (raw, isBinary) => {
      const currentEntry = runtimeId !== undefined ? this.#runtimes.get(runtimeId) : undefined;
      if (authenticated && (this.#options.admitRuntime?.(currentEntry?.metadata) === false || (runtimeId !== undefined && currentEntry?.socket !== socket))) return;
      if (isBinary) {
        if (!authenticated || runtimeId === undefined) return;
        const bytes = Buffer.from(raw as ArrayBuffer);
        try {
          this.#options.onRuntimeFrame?.(runtimeId, protocolVersion === 18 ? Buffer.from(convertDeviceBinary(bytes, 18, PROTOCOL_VERSION)) : bytes);
        } catch { this.#options.log?.("loopback 忽略非法旧版文件帧"); }
        return;
      }

      let value: unknown;
      try {
        value = JSON.parse(raw.toString()) as unknown;
      } catch {
        return;
      }
      const wire = normalizeDeviceRequest(Buffer.from(raw.toString()));
      const parsed = LoopbackInboundSchema.safeParse(wire ? JSON.parse(wire.payload.toString()) : value);
      if (!parsed.success) {
        // `protocolVersion` 是字面量，所以「对面是另一版协议」和「这帧是垃圾」在 schema 里
        // 长得一模一样。前者必须回话：静默丢弃会让对面的 TUI 永远停在 connecting——
        // 连接通着、没有错误、也不重连（实测：协议 8 的扩展连上协议 14 的 Host 就是这样）。
        const reported = reportedProtocolVersion(value);
        if (reported !== undefined && reported !== 18 && reported !== 19) {
          socket.send(JSON.stringify({
            type: "protocol.error",
            code: PROTOCOL_VERSION_ERROR_CODE,
            message: `协议版本不匹配：对面是 ${reported}，Host 是 ${PROTOCOL_VERSION}；请把 Pi 扩展更新到与 Host 同一构建`,
          }));
          socket.close(1008, "loopback 协议版本不匹配");
          return;
        }
        this.#options.log?.("loopback 收到不认识的消息，已忽略");
        return;
      }
      const message = parsed.data;
      if (authenticated && wire?.version !== protocolVersion) {
        socket.close(1008, "loopback 连接不能中途更换协议版本"); return;
      }

      if (!authenticated) {
        if (message.type !== "runtime.authenticate") {
          socket.close(1008, "loopback 首帧必须是 runtime.authenticate");
          return;
        }
        if (message.credential !== this.#token) {
          // 过期文件 / 认错 Host。这不是攻击面，是「连上了但没有会话」的常见原因。
          socket.send(JSON.stringify({
            type: "protocol.error",
            code: "unauthorized",
            message: "loopback token 不匹配，请确认连的是当前正在运行的 Host",
          }));
          socket.close(1008, "loopback token 不匹配");
          return;
        }
        if (this.#options.admitRuntime?.(message.runtime) === false) {
          socket.close(1008, "Agent disabled");
          return;
        }
        authenticated = true;
        protocolVersion = wire!.version;
        runtimeId = message.runtime.runtimeId;
        this.#register(socket, message.runtime, protocolVersion, clientPid, supportsProcessFold);
        return;
      }

      const activeRuntimeId = runtimeId;
      if (activeRuntimeId === undefined) {
        socket.close(1008, "loopback 连接状态异常");
        return;
      }
      if (message.type === "runtime.authenticate") {
        socket.close(1008, "loopback 连接不允许重复注册");
        return;
      }
      if (message.type === "v2.frame") {
        // loopback 是本机明文域，没有 Envelope 要搬。
        return;
      }
      if (message.runtimeId !== activeRuntimeId) {
        // 一条连接只代表一个 runtime，否则事件会串味。
        socket.close(1008, "loopback 连接只能上报它自己注册的 runtimeId");
        return;
      }

      switch (message.type) {
        case "runtime.event": {
          const event = message.event.type === "runtime.capabilities"
            ? { ...message.event, capabilities: boundRuntimeCapabilities(message.event.capabilities) }
            : message.event;
          const current = this.#runtimes.get(activeRuntimeId);
          if (current !== undefined) {
            // 这份目录是 Host 对「本机有哪些 runtime」的唯一副本，手机每次重连都整份重播。
            // `runtime.status` 必须和 `runtime.metadata` 一样落进缓存：turn 结束时那份 metadata
            // 采样自「run 仍活跃」，状态是 running；紧接着 agent_settled 发的 idle 是状态事件。
            // 只认 metadata 的话缓存就永远停在 running——手机每次重连都收到一份「运行中」的
            // 目录，而 Pi 空闲时不再有事件能纠正它（中继侧缓存就是这么做的，两边对齐）。
            if (event.type === "runtime.metadata") {
              current.metadata = event.metadata;
            } else if (event.type === "runtime.status") {
              current.metadata = { ...current.metadata, status: event.status };
            } else if (event.type === "runtime.capabilities") {
              // 词表也要落缓存：手机重连后目录重播不会带它，没有缓存就只能等下一次 turn 结束。
              current.capabilities = event;
            }
          }
          this.#options.onRuntimeEvent?.(activeRuntimeId, message.sequence, event);
          return;
        }
        default:
          return;
      }
    });

    socket.on("close", () => {
      if (runtimeId === undefined) return;
      const entry = this.#runtimes.get(runtimeId);
      if (entry?.socket !== socket) return;
      this.#runtimes.delete(runtimeId);
      this.#options.onRuntimeOffline?.(runtimeId, INITIAL_RECONNECT_HINT);
    });

    socket.on("error", () => {
      // close 事件负责收尾，这里只是别让错误冒到进程顶层。
    });
  }

  #register(socket: WebSocket, metadata: RuntimeMetadata, protocolVersion: DeviceProtocolVersion, clientPid?: number, supportsProcessFold = false): void {
    const previous = this.#runtimes.get(metadata.runtimeId);
    if (previous !== undefined && previous.socket !== socket) {
      // 同一个 runtimeId 重新注册（典型是 `/reload`）：旧连接先让位。
      previous.socket.close(1000, "loopback 被同一 runtime 的新连接取代");
    }
    this.#runtimes.set(metadata.runtimeId, { metadata, socket, protocolVersion, ...(clientPid === undefined ? {} : { pid: clientPid }), ...(supportsProcessFold ? { supportsProcessFold: true } : {}) });
    socket.send(JSON.stringify({
      type: "runtime.ready",
      protocolVersion,
      runtimeId: metadata.runtimeId,
    }));
    this.#options.log?.(`loopback 已接入 runtime ${metadata.runtimeId}`);
    this.#options.onRuntimeOnline?.(metadata);
  }

  #send(runtimeId: string, message: unknown): boolean {
    const entry = this.#runtimes.get(runtimeId);
    if (entry === undefined || entry.socket.readyState !== WebSocket.OPEN) return false;
    const versioned = message !== null && typeof message === "object" && "protocolVersion" in message;
    entry.socket.send(JSON.stringify(versioned ? { ...message, protocolVersion: entry.protocolVersion } : message));
    return true;
  }
}

/** 从一条被 schema 拒掉的消息里读出它自称的协议版本，用来把「另一版协议」与「垃圾帧」分开。 */
function reportedProtocolVersion(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const version = (value as { protocolVersion?: unknown }).protocolVersion;
  return typeof version === "number" && Number.isInteger(version) ? version : undefined;
}

async function readRequestBuffer(request: IncomingMessage, maximumBytes: number): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maximumBytes) {
        if (!settled) {
          settled = true;
          cleanup();
          request.pause();
          reject(new Error("request too large"));
        }
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks));
    };

    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
  });
}

async function readRequestBody(request: IncomingMessage, maximumBytes: number): Promise<string> {
  const buf = await readRequestBuffer(request, maximumBytes);
  return buf.toString("utf8");
}

async function readJsonRequest(request: IncomingMessage, maximumBytes: number): Promise<unknown> {
  const raw = await readRequestBody(request, maximumBytes);
  try { return JSON.parse(raw) as unknown; }
  catch { throw new Error("invalid JSON"); }
}

async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}
