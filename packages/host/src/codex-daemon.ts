/**
 * Codex app-server 的 JSON-RPC 客户端（spec §7.4 的 M4 接入）。
 *
 * 设计要点与坑：
 * - **终端 backend 传输走 WebSocket**：所选 CLI 的 `codex app-server --listen ws://…`
 *   会**取代** stdio（实测 stdio 上不再有任何 JSON-RPC 帧）。开 listen 是有意的——
 *   只有这样官方 TUI 才能 `codex resume <id> --remote ws://…` attach 上来，与手机
 *   订阅**同一个内存里的 thread**（双同步的关键，spec §7.4）。
 * - Desktop mode uses `codex app-server proxy` to join an existing daemon through
 *   its control socket. The proxy's official stdio stream carries newline-delimited
 *   JSON frames. The Host owns only the proxy connection, never the daemon.
 * - Windows npm 的 `.cmd` 入口需要 shell，因此用 Node 直接拉包内 JS；官方独立安装的
 *   `codex.exe` 直接启动，两种入口共用检测和选中记录（见 `resolveCodexCommand`）。
 * - 线格式是**不带 `jsonrpc:"2.0"` 键**的 JSON-RPC：请求 `{id, method, params}`、
 *   响应 `{id, result|error}`、通知 `{method, params}`；服务端请求带 id，需要回帧。
 * - 握手：`initialize`（clientInfo）→ 通知 `initialized`。之后 thread/*、turn/* 才可用。
 * - 服务端请求（审批等）不回会**挂死当前 turn**（spec §7.4），所以 onServerRequest
 *   必须由上层保证响应；这里只负责把响应帧送回去。
 * - 就绪判定：app-server 就绪后 stderr 打 banner 并提供 `healthz` HTTP 端点，
 *   轮询到 200 才连 WebSocket，避免连接被拒。
 */
import { access, realpath, stat } from "node:fs/promises";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { platform } from "node:os";
import { isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";

import { agentInvocation, findExternalAgentEntries, stopAgentProcess } from "./agent-command.js";
import { readCodexSelection } from "./codex-selection.js";
import {
  codexTerminalEnvironment,
  isLoopbackEndpointUrl,
  loopbackHttpRequest,
} from "./codex-terminal-environment.js";

export const CODEX_RUNTIME_ID = "codex";
export const CODEX_DESKTOP_RUNTIME_ID = "codex-desktop";

/**
 * 这条连接是不是「桌面版那条后端」：官方 proxy（`desktop`）与 Orbis 包装器给的外部端点
 * （`external`）都是桌面版自己的 app-server，于是命名空间、桌面 thread 发现、headless
 * 拉起这些语义对两者完全一样。只有它才用 `codex-desktop:` 前缀。
 */
export function isDesktopAppServer(server: { mode: CodexAppServer["mode"] }): boolean {
  return server.mode === "desktop" || server.mode === "external";
}

/** 一条服务端 → 客户端的请求（审批等）。`respond` / `fail` 只生效一次。 */
export type CodexServerRequest = {
  id: string | number;
  method: string;
  params: unknown;
  respond: (result: unknown) => void;
  fail: (message: string) => void;
};

/**
 * JSON-RPC 的底层传输。终端 backend 生产是 WebSocket（一帧一条消息），桌面
 * proxy 生产是 stdio 行协议；测试可注入假传输。
 * 文本容忍一帧多行（按行拆分解析），与旧 stdio 行协议兼容。
 */
export type CodexTransport = {
  readonly pid?: number | undefined;
  send: (text: string) => void;
  close: () => Promise<void>;
  onMessage: (handler: (text: string) => void) => void;
  onClose: (handler: (code: number | null) => void) => void;
};

export type CodexAppServerOptions = {
  /**
   * `owned` = 自己 spawn 一个 app-server（WS）；`stdio` = 自己 spawn 一个无头 app-server（stdio 行协议）；
   * `desktop` = 用官方 proxy 接桌面版守护进程；`external` = 接一个已经在跑的 ws 端点（`endpoint` 必填），自己不拥有任何进程。
   */
  mode?: "owned" | "stdio" | "desktop" | "external";
  /** `external` 模式下要接的 WebSocket 端点。 */
  endpoint?: string;
  /** 外部已运行 app-server 端点对应的本机进程 PID（例如 Codex Desktop 包装器记录的 codexPid）。 */
  externalPid?: number;
  /** `owned` / `stdio` 模式下可选的工作目录。 */
  cwd?: string;
  /** `owned` / `stdio` 模式下可选的环境变量覆盖。 */
  env?: NodeJS.ProcessEnv;
  /** `owned` / `stdio` 模式下追加到 `codex app-server` 的额外 CLI 参数（例如 `-c mcp_servers.*`）。 */
  extraArgs?: readonly string[];
  /** 可选自定义 CLI 解析（测试/隔离场景）。 */
  resolveCli?: () => Promise<CodexCommand>;
  /**
   * 注入传输（测试）：提供后**不 spawn 子进程、不探测 healthz**。
   * 缺省用所选 CLI spawn `codex app-server --listen ws://…`。
   */
  transportImpl?: () => Promise<CodexTransport>;
  /** 测试注入 endpoint 文案；只影响 `endpoint` 的返回值。 */
  endpointOverride?: string;
  /** 直接注入子进程（测试/特殊场景）；缺省按 `resolveCodexCommand` spawn 真进程。 */
  spawnImpl?: (command: string, args: readonly string[], options?: SpawnOptions) => ChildProcess;
  /** 禁用 AppServer 的实验性 API 之外的默认值；当前只传 clientInfo。 */
  clientName?: string;
  requestTimeoutMs?: number;
  log?: (line: string) => void;
  onNotification?: (method: string, params: unknown) => void;
  onServerRequest?: (request: CodexServerRequest) => void;
  onExit?: (code: number | null) => void;
};

type PendingRequest = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
  maxResponseBytes?: number;
  cleanup?: () => void;
};

export type CodexReadOptions = {
  signal?: AbortSignal;
  maxResponseBytes?: number;
  onRequestId?: (id: string | number) => void;
};

/** A lost RPC reply cannot prove whether a native mutation ran. */
export class CodexRequestError extends Error {
  constructor(message: string, readonly outcome: "rejected" | "unconfirmed") { super(message); }
}
// Measured transport bytes for object results; avoids serializing a large native result again.
const responseSizes = new WeakMap<object, number>();
export const codexResponseBytes = (response: unknown): number | undefined =>
  response !== null && typeof response === "object" ? responseSizes.get(response) : undefined;

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_ESCAPE_RE = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
  "g",
);

export function sanitizeCodexStderrLine(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, "$1[REDACTED]$2")
    .replace(/\b(Bearer|Basic)\s+(?:"[^"]+"|'[^']+'|[A-Za-z0-9._~+/=-]{6,})/gi, "$1 [REDACTED]")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+)/g,
      "[REDACTED]",
    )
    .replace(
      /(["']?(?:[A-Za-z0-9_-]*?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|api[_-]?secret|password|passwd|authorization)|(?<!(?:unexpected|expected|invalid|unknown)\s)(?:token|secret))["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"',;&}\]]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/\s+/g, " ")
    .trim();
}

export function summarizeCodexStderr(lines: readonly string[]): string | undefined {
  if (lines.length === 0) return undefined;
  const meaningful: string[] = [];
  let inUntrustedFolderList = false;
  for (const line of lines) {
    if (line.length === 0) continue;
    if (
      /Project-local config, hooks, and exec policies are disabled in the following folders until the project is trusted/i.test(
        line,
      )
    ) {
      inUntrustedFolderList = true;
      continue;
    }
    if (inUntrustedFolderList) {
      if (/^\d+\.\s+\S+/.test(line)) continue;
      if (/^To load project-local config, hooks, and exec policies, add .+ as a trusted project in /i.test(line)) {
        inUntrustedFolderList = false;
        continue;
      }
      inUntrustedFolderList = false;
    }
    if (
      /Codex is ignoring \d+ unrecognized configuration setting/i.test(line) ||
      /\bis ignored\.$/i.test(line) ||
      /^To load project-local config, hooks, and exec policies, add .+ as a trusted project in /i.test(line)
    ) {
      continue;
    }
    meaningful.push(line);
  }
  const picked =
    [...meaningful].reverse().find((line) => /\b(?:error|fatal|panic|panicked|invalid|unknown configuration)\b/i.test(line)) ??
    meaningful.at(-1);
  return picked ? picked.slice(0, 220) : undefined;
}

function waitForStderrDrain(
  stream: (NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean }) | null | undefined,
  maxWaitMs = 50,
): Promise<void> {
  if (!stream || stream.readableEnded || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeListener("end", finish);
      stream.removeListener("close", finish);
      stream.removeListener("error", finish);
      resolve();
    };
    const timer = setTimeout(finish, maxWaitMs);
    timer.unref?.();
    stream.once("end", finish);
    stream.once("close", finish);
    stream.once("error", finish);
  });
}

const MAX_STDERR_LINE_BUFFER_CHARS = 4096;

export class CodexAppServer {
  readonly #options: CodexAppServerOptions;
  readonly #pending = new Map<string | number, PendingRequest>();
  readonly #recentStderr: string[] = [];
  readonly #stderrDecoder = new StringDecoder("utf8");
  #stderrLineBuffer = "";
  #child: { process: ChildProcess; closed: Promise<void> } | undefined;
  #transport: CodexTransport | undefined;
  #endpoint: string | undefined;
  #codexCommand: CodexCommand | undefined;
  #historyHome: string | undefined;
  #nextId = 0;
  #stopping: Promise<void> | undefined;
  #closed = false;
  #initialized = false;
  /** 上层（CodexRuntime）接管后替换；缺省落到 options 里的同名回调。 */
  onNotification: ((method: string, params: unknown) => void) | undefined;
  onServerRequest: ((request: CodexServerRequest) => void) | undefined;
  onExit: ((code: number | null) => void) | undefined;
  onDiagnostic: ((message: string) => void) | undefined;

  private constructor(options: CodexAppServerOptions) {
    this.#options = options;
    // `external` 用的是别人给的端点：不是自己选的端口，更不该被“owned 的占位端口”盖掉。
    this.#endpoint = options.endpointOverride
      ?? (options.mode === "external" ? options.endpoint : options.mode === "desktop" || options.mode === "stdio" ? undefined : "ws://127.0.0.1:0");
  }

  /** TUI attach 用的端点：`codex resume <id> --remote <endpoint>`。 */
  get endpoint(): string | undefined {
    return this.#endpoint;
  }

  get mode(): "owned" | "stdio" | "desktop" | "external" {
    return this.#options.mode ?? "owned";
  }

  get pid(): number | undefined {
    return this.#child?.process.pid ?? this.#transport?.pid ?? this.#options.externalPid;
  }

  /** Exact CLI entry used by the app-server, for TUI attach on Windows. */
  get codexCommand(): CodexCommand | undefined {
    return this.#codexCommand;
  }

  /** Native handshake evidence, not the Host's environment or a guessed Desktop path. */
  get historyHome(): string | undefined { return this.#historyHome; }

  /**
   * 启动 app-server 子进程（带 ws listen）并完成 `initialize` 握手。
   * 握手失败（codex 未安装、版本太旧）直接抛错，让上层决定是否降级为「无 Codex」。
   */
  static async create(options: CodexAppServerOptions = {}): Promise<CodexAppServer> {
    const server = new CodexAppServer(options);
    const timeoutMs = options.requestTimeoutMs ?? 30_000;
    try {
      if (options.transportImpl !== undefined) {
        server.#transport = await options.transportImpl();
      } else if (options.mode === "external") {
        if (options.endpoint === undefined || options.endpoint.length === 0) throw new Error("external app-server 缺少端点");
        server.#transport = await wsTransport(options.endpoint, timeoutMs);
      } else if (options.mode === "desktop") {
        server.#transport = await desktopTransport(options, (chunk, tag) => server.#ingestStderrChunk(chunk, tag));
      } else if (options.mode === "stdio") {
        const cli = options.resolveCli ? await options.resolveCli() : await resolveCodexCommand();
        server.#codexCommand = { command: cli.command, prefixArgs: [...cli.prefixArgs] };
        server.#transport = await spawnedStdioTransport(
          cli,
          ["app-server", "-c", "thread_unload_delay_secs=0", ...(options.extraArgs ?? [])],
          options,
          "codex:stdio",
          (chunk, tag) => server.#ingestStderrChunk(chunk, tag),
        );
      } else {
        const { command, prefixArgs } = options.resolveCli ? await options.resolveCli() : await resolveCodexCommand();
        server.#codexCommand = { command, prefixArgs: [...prefixArgs] };
        const port = await freePort();
        server.#endpoint = `ws://127.0.0.1:${port}`;
        const spawnFn = options.spawnImpl ?? ((cmd: string, args: readonly string[], settings?: SpawnOptions) => spawn(cmd, args, settings ?? {}));
        // CODEX-SHARED-HISTORY-01: native source categories do not isolate Desktop
        // history. Reuse the selected CLI instead of downloading a second runtime.
        // Unload only after the final subscriber leaves AND the turn is idle.
        const env = options.env ?? codexTerminalEnvironment();
        const invocation = agentInvocation({ command, prefixArgs }, ["app-server", "-c", "thread_unload_delay_secs=0", "--listen", server.#endpoint, ...(options.extraArgs ?? [])], env);
        const child = spawnFn(invocation.command, invocation.args, {
          ...(options.cwd ? { cwd: options.cwd } : {}),
          // The selected npm launcher can be the parent of the actual listener.
          detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env,
          ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        });
        server.#child = { process: child, closed: new Promise(resolve => child.once("close", () => resolve())) };
        server.#attachChildLogging(child);
        // codex 不在 PATH（ENOENT）或一启动就退出：立刻失败，别空等 healthz 超时。
        const spawnFailed = new Promise<never>((_, reject) => {
          child.once("error", error => reject(new Error(`无法启动 codex app-server：${error.message}`)));
          child.once("exit", code => {
            void waitForStderrDrain(child.stderr).then(() => {
              const detail = server.#stderrSummary();
              reject(new Error(`codex app-server 启动即退出（code=${code ?? "signal"}）${detail ? `：${detail}` : ""}`));
            });
          });
        });
        spawnFailed.catch(() => undefined);
        // Spawn may fail before /healthz is reachable (for example, Codex is not installed).
        // Stop the losing poll so its retries do not keep the Host process alive after fallback.
        const startupAbort = new AbortController();
        try {
          await Promise.race([waitHealthz(port, timeoutMs, startupAbort.signal), spawnFailed]);
        } finally {
          startupAbort.abort(new Error("codex app-server startup ended"));
        }
        const transport = await wsTransport(server.#endpoint, timeoutMs);
        if (server.#closed) { await transport.close(); throw new Error("codex app-server 启动即退出"); }
        server.#transport = transport;
      }
      server.#attachTransport();
      const initialized = await server.request("initialize", {
        capabilities: { experimentalApi: true },
        clientInfo: {
          name: options.clientName ?? "orbis-host",
          title: "Orbis Host",
          version: "0.1.0",
        },
      }, timeoutMs) as { codexHome?: unknown } | null;
      server.notify("initialized");
      const home = initialized?.codexHome;
      const endpoint = server.mode === "external" && server.endpoint !== undefined ? new URL(server.endpoint) : undefined;
      if (typeof home === "string" && isAbsolute(home) && (!endpoint ||
        ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) && !endpoint.username && !endpoint.password)) {
        server.#historyHome = await realpath(home).then(async path => (await stat(path)).isDirectory() ? path : undefined).catch(() => undefined);
      }
      if (server.#closed) throw new Error("codex app-server 初始化期间已退出");
      // Clear startup-time warnings so they never pollute a later runtime crash or signal exit.
      server.#clearStartupStderr();
      server.#initialized = true;
      return server;
    } catch (error) {
      await server.stop();
      throw error;
    }
  }

  static async createDesktop(options: CodexAppServerOptions = {}): Promise<CodexAppServer> {
    const desktop = await CodexAppServer.create({ ...options, mode: "desktop", requestTimeoutMs: 4_000 });
    try {
      await desktop.request("thread/loaded/list", {}, 4_000);
      return desktop;
    } catch (error) {
      await desktop.stop();
      throw error;
    }
  }

  /**
   * 接一个别人已经在跑的 app-server（桌面版包装器开的 `--listen` 端点）。
   *
   * 与 `createDesktop` 一样，只有 `initialize` 与 `thread/loaded/list` 都成功才算接上：
   * 端口开着但不是一个能用的 app-server，不能算接入成功。
   */
  static async createExternal(options: CodexAppServerOptions & { endpoint: string }): Promise<CodexAppServer> {
    const external = await CodexAppServer.create({ ...options, mode: "external", requestTimeoutMs: options.requestTimeoutMs ?? 8_000 });
    try {
      await external.request("thread/loaded/list", {}, 8_000);
      return external;
    } catch (error) {
      await external.stop();
      throw error;
    }
  }

  #stderrLogTag = "codex";

  #emitSanitizedStderrLine(rawLine: string): void {
    const cleaned = sanitizeCodexStderrLine(rawLine);
    if (!cleaned) return;
    this.#recentStderr.push(cleaned);
    if (this.#recentStderr.length > 16) this.#recentStderr.shift();
    const maxLen = this.#stderrLogTag === "codex" ? 500 : 300;
    this.#options.log?.(`[${this.#stderrLogTag}] ${cleaned.slice(0, maxLen)}`);
    if (
      this.#stderrLogTag === "codex" &&
      /windows sandbox|setup refresh had errors|helper_unknown_error/i.test(cleaned)
    ) {
      this.onDiagnostic?.(cleaned);
    }
  }

  #ingestStderrChunk(chunk: Buffer | string, logTag = "codex"): void {
    this.#stderrLogTag = logTag;
    const decoded = typeof chunk === "string" ? chunk : this.#stderrDecoder.write(chunk);
    this.#stderrLineBuffer += decoded;
    let newlineIndex = this.#stderrLineBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.#stderrLineBuffer.slice(0, newlineIndex).replace(/\r$/, "");
      this.#stderrLineBuffer = this.#stderrLineBuffer.slice(newlineIndex + 1);
      this.#emitSanitizedStderrLine(line);
      newlineIndex = this.#stderrLineBuffer.indexOf("\n");
    }
    while (this.#stderrLineBuffer.length > MAX_STDERR_LINE_BUFFER_CHARS) {
      const slice = this.#stderrLineBuffer.slice(0, MAX_STDERR_LINE_BUFFER_CHARS);
      this.#stderrLineBuffer = this.#stderrLineBuffer.slice(MAX_STDERR_LINE_BUFFER_CHARS);
      this.#emitSanitizedStderrLine(slice);
    }
  }

  #flushStderr(): void {
    const tail = this.#stderrDecoder.end();
    if (tail) this.#stderrLineBuffer += tail;
    if (this.#stderrLineBuffer.length > 0) {
      const remaining = this.#stderrLineBuffer;
      this.#stderrLineBuffer = "";
      for (const line of remaining.split(/\r?\n/)) {
        this.#emitSanitizedStderrLine(line);
      }
    }
  }

  #clearStartupStderr(): void {
    this.#recentStderr.length = 0;
    this.#stderrLineBuffer = "";
  }

  #stderrSummary(): string | undefined {
    this.#flushStderr();
    return summarizeCodexStderr(this.#recentStderr);
  }

  /** 自有终端 app-server 的 RPC 走 WS；其 stdout/stderr 只当日志看。 */
  #attachChildLogging(child: ChildProcess): void {
    (child.stderr ?? process.stdin).on("data", (chunk: Buffer) => {
      this.#ingestStderrChunk(chunk, "codex");
    });
    (child.stdout ?? process.stdin).on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text.length > 0) this.#options.log?.(`[codex:out] ${text.slice(0, 300)}`);
    });
    // 没有 error 监听时，spawn 失败会作为未处理事件直接打崩整个 Host。
    child.on("error", (error) => {
      this.#options.log?.(`codex app-server 进程错误：${error.message}`);
      this.#handleClosed(null);
    });
    child.on("exit", (code) => {
      void waitForStderrDrain(child.stderr).then(() => this.#handleClosed(code));
    });
  }

  #attachTransport(): void {
    const transport = this.#requireTransport();
    transport.onMessage((text) => {
      // WS 正常一帧一条消息；容错按行拆，兼容粘行。
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          this.#options.log?.(`app-server 输出不是 JSON，已忽略：${trimmed.slice(0, 200)}`);
          continue;
        }
        this.#dispatch(message, trimmed);
      }
    });
    transport.onClose(code => this.#handleClosed(code));
  }

  #handleClosed(code: number | null): void {
    if (this.#closed) return;
    const detail = code !== 0 ? this.#stderrSummary() : undefined;
    this.#rejectAll(new Error(`codex app-server 已退出（code=${code ?? "signal"}）${detail ? `：${detail}` : ""}`));
    void this.stop().catch(error => this.#options.log?.(`codex app-server 收尾失败：${String(error)}`));
    try {
      this.onExit?.(code);
    } finally {
      if (this.#initialized && this.#options.onExit && this.#options.onExit !== this.onExit) {
        this.#options.onExit(code);
      }
    }
  }

  #dispatch(message: Record<string, unknown>, wireText: string): void {
    const id = message.id;
    if (id !== undefined && id !== null) {
      // 带 id 的两种可能：对我们请求的响应，或服务端发来的请求。
      // Request IDs belong to each direction independently. A server request can reuse an
      // outstanding client request's numeric ID; inspect the frame type before correlating it.
      if (typeof message.method === "string") {
        let answered = false;
        const reply = (frame: Record<string, unknown>) => {
          if (answered || this.#closed) return;
          this.#send(frame);
          answered = true;
        };
        const handler = this.onServerRequest ?? this.#options.onServerRequest;
        if (handler === undefined) {
          reply({ id, error: { code: -32601, message: `Unsupported server request: ${message.method}` } });
        } else {
          handler({ id: id as string | number, method: message.method, params: message.params,
            respond: (result) => reply({ id, result }),
            fail: (errorMessage) => reply({ id, error: { code: -32000, message: errorMessage } }),
          });
        }
        return;
      }
      const pending = this.#pending.get(id as string | number);
      if (pending !== undefined) {
        const responseBytes = Buffer.byteLength(wireText, "utf8");
        this.#pending.delete(id as string | number);
        if (pending.timer !== undefined) clearTimeout(pending.timer);
        pending.cleanup?.();
        if (pending.maxResponseBytes !== undefined && responseBytes > pending.maxResponseBytes) {
          pending.reject(new CodexRequestError("codex_response_too_large", "unconfirmed"));
        } else if (message.error !== undefined && message.error !== null) {
          pending.reject(new CodexRequestError(describeJsonRpcError(message.error), "rejected"));
        } else {
          if (message.result !== null && typeof message.result === "object") responseSizes.set(message.result, responseBytes);
          pending.resolve(message.result);
        }
        return;
      }
      return;
    }
    if (typeof message.method === "string") {
      (this.onNotification ?? this.#options.onNotification)?.(message.method, message.params);
    }
  }

  request(method: string, params?: unknown, timeoutMs = 30_000, options: CodexReadOptions = {}): Promise<unknown> {
    if (this.#closed) return Promise.reject(new CodexRequestError("codex app-server 已退出", "unconfirmed"));
    this.#requireTransport();
    if (options.signal?.aborted) return Promise.reject(new Error("codex_request_cancelled"));
    if (options.maxResponseBytes !== undefined && (!Number.isSafeInteger(options.maxResponseBytes) || options.maxResponseBytes < 1)) {
      return Promise.reject(new Error("invalid_codex_response_limit"));
    }
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const signal = options.signal;
      const cleanup = () => signal?.removeEventListener("abort", abort);
      const abort = () => {
        const pending = this.#pending.get(id);
        if (pending?.timer !== undefined) clearTimeout(pending.timer);
        this.#pending.delete(id); cleanup(); reject(new CodexRequestError("codex_request_cancelled", "unconfirmed"));
      };
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          this.#pending.delete(id); cleanup();
          reject(new CodexRequestError(`app-server 请求 ${method} 超时（${timeoutMs}ms）`, "unconfirmed"));
        }, timeoutMs)
        : undefined;
      this.#pending.set(id, { resolve, reject, timer, cleanup, ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes }) });
      options.onRequestId?.(id);
      signal?.addEventListener("abort", abort, { once: true });
      this.#send({ id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  notify(method: string, params?: unknown): void {
    this.#send({ method, ...(params === undefined ? {} : { params }) });
  }

  stop(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    this.#closed = true;
    this.#rejectAll(new Error("codex app-server 已被关闭"));
    const transport = this.#transport;
    const child = this.#child;
    this.#transport = undefined;
    this.#child = undefined;
    // Only owned WS servers have a child here. An externalPid is observation, never ownership.
    return this.#stopping = Promise.all([
      child && stopOwnedListener(child.process, child.closed),
      transport?.close().catch(() => undefined),
    ]).then(() => undefined);
  }

  #requireTransport(): CodexTransport {
    if (this.#transport === undefined) throw new Error("codex app-server 未启动或已退出");
    return this.#transport;
  }

  #send(frame: Record<string, unknown>): void {
    if (this.#closed) return;
    try {
      this.#requireTransport().send(JSON.stringify(frame));
    } catch (error) {
      // 发送失败通常意味着连接已断；统一走关闭路径，让在途请求立刻 reject。
      this.#handleClosed(null);
      this.#options.log?.(`发往 app-server 的帧发送失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #rejectAll(error: Error): void {
    for (const pending of this.#pending.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.cleanup?.();
      pending.reject(new CodexRequestError(error.message, "unconfirmed"));
    }
    this.#pending.clear();
  }
}

// The detached group belongs to this WS listener, even if its npm launcher exited.
function signalListenerGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { return process.kill(-pid, signal); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function stopOwnedListener(child: ChildProcess, closed: Promise<void>): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return; // failed spawn
  const group = process.platform !== "win32";
  if (group) signalListenerGroup(pid, "SIGTERM");
  else await stopAgentProcess(child);
  const running = () => group ? signalListenerGroup(pid, 0) : child.exitCode === null && child.signalCode === null;
  // Closing the launcher's pipes does not prove that the listener has exited.
  // Conversely, an unrelated descendant can keep an inherited pipe open.
  const waitForClose = async (graceful: boolean) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, 1_000); });
    try {
      await Promise.race([closed, timeout]);
      if (graceful && running()) await timeout;
    } finally { clearTimeout(timer); }
  };
  await waitForClose(true);
  if (running()) {
    if (group) signalListenerGroup(pid, "SIGKILL");
    else child.kill("SIGKILL");
    // After escalation only wait for close; the exiting group is no longer a signal target.
    await waitForClose(false);
  }
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** 借一个当前空闲的 TCP 端口（有微小竞态，可接受；app-server 抢不到会自己报错）。 */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** app-server 就绪后提供 /healthz；直连回环端口（绕过代理）并限制单次探测超时，启动结束时可取消。 */
async function waitHealthz(port: number, timeoutMs: number, signal: AbortSignal): Promise<void> {
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY;
  let lastError = "";
  while (!signal.aborted && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const attemptTimeoutMs = Number.isFinite(remaining)
      ? Math.min(3_000, Math.max(250, remaining))
      : 3_000;
    try {
      const response = await loopbackHttpRequest(`http://127.0.0.1:${port}/healthz`, {
        timeoutMs: attemptTimeoutMs,
        signal,
      });
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      if (signal.aborted) throw error;
      lastError = error instanceof Error ? error.message : String(error);
    }
    await delay(150, undefined, { signal });
  }
  if (signal.aborted) throw signal.reason;
  throw new Error(`codex app-server 的 healthz 一直未就绪（${lastError}）`);
}

function wsTransport(url: string, timeoutMs: number): Promise<CodexTransport> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const wsOptions = {
      ...(isLoopbackEndpointUrl(url) ? { agent: false as const } : {}),
      ...(timeoutMs > 0 ? { handshakeTimeout: timeoutMs } : {}),
    };
    const socket = new WebSocket(url, wsOptions);
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              if (typeof socket.terminate === "function") socket.terminate();
              else socket.close();
            } catch {
              // 尚未建立时的 terminate/close 报错可忽略。
            }
            reject(new Error(`连接 app-server WebSocket 超时（${url}）`));
          }, timeoutMs).unref()
        : undefined;
    socket.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(makeTransport(socket));
    });
    socket.addEventListener("error", () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      reject(new Error(`连接 app-server WebSocket 失败（${url}）`));
    });
  });
}

async function desktopTransport(
  options: CodexAppServerOptions,
  onStderr?: (chunk: Buffer, logTag: string) => void,
): Promise<CodexTransport> {
  const cli = options.resolveCli ? await options.resolveCli() : await resolveCodexCommand();
  return spawnedStdioTransport(cli, ["app-server", "proxy"], options, "codex:proxy", onStderr);
}

async function spawnedStdioTransport(
  cli: CodexCommand,
  subArgs: readonly string[],
  options: CodexAppServerOptions,
  logTag: string,
  onStderr?: (chunk: Buffer, logTag: string) => void,
): Promise<CodexTransport> {
  const env = options.env ?? (options.mode === "stdio" ? codexTerminalEnvironment() : undefined);
  const invocation = agentInvocation(cli, subArgs, env);
  const child = (options.spawnImpl ?? spawn)(invocation.command, invocation.args, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(env ? { env } : {}),
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  const tree = process.platform === "win32" && windowsScriptCommand(cli.command);
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (stdin === null || stdout === null) {
    void stopAgentProcess(child, env ?? process.env, tree);
    throw new Error(`${logTag} 未提供 stdio 通道`);
  }
  child.stderr?.on("data", (chunk: Buffer) => {
    if (onStderr) {
      onStderr(chunk, logTag);
      return;
    }
    const sanitized = chunk
      .toString("utf8")
      .split(/\r?\n/)
      .map(sanitizeCodexStderrLine)
      .filter(Boolean)
      .join(" | ");
    if (sanitized.length > 0) options.log?.(`[${logTag}] ${sanitized.slice(0, 300)}`);
  });

  // Newline-delimited JSON frames over stdio (used by both Desktop proxy and headless stdio app-server).
  const messageHandlers: Array<(text: string) => void> = [];
  const closeHandlers: Array<(code: number | null) => void> = [];
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let closed = false;
  stdin.on("error", () => {
    // Ignore EPIPE / broken pipe when child exits while a frame is in flight.
  });
  const emitClose = (code: number | null): void => {
    if (closed) return;
    closed = true;
    buffer += decoder.end();
    const trailing = buffer.trim();
    buffer = "";
    if (trailing.length > 0) for (const handler of [...messageHandlers]) handler(trailing);
    for (const handler of [...closeHandlers]) handler(code);
  };
  stdout.on("data", (chunk: Buffer) => {
    buffer += decoder.write(chunk);
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) for (const handler of [...messageHandlers]) handler(line);
      newline = buffer.indexOf("\n");
    }
  });
  child.on("error", error => {
    options.log?.(`Codex desktop proxy 进程错误：${error.message}`);
    emitClose(null);
  });
  child.on("close", code => emitClose(code));

  return {
    ...(child.pid === undefined ? {} : { pid: child.pid }),
    send: text => {
      if (closed || stdin.destroyed) throw new Error("Codex desktop proxy 已关闭");
      stdin.write(`${text}\n`);
    },
    close: async () => {
      if (closed) return;
      try { stdin.end(); } catch { /* 进程可能已先退出。 */ }
      void stopAgentProcess(child, process.env, tree);
      await new Promise<void>(resolve => {
        if (closed || child.exitCode !== null) { resolve(); return; }
        child.once("close", () => resolve());
        setTimeout(resolve, 1_000).unref();
      });
    },
    onMessage: handler => messageHandlers.push(handler),
    onClose: handler => closeHandlers.push(handler),
  };
}

function makeTransport(socket: WebSocket): CodexTransport {
  const messageHandlers: Array<(text: string) => void> = [];
  const closeHandlers: Array<(code: number | null) => void> = [];
  socket.addEventListener("message", (event) => {
    const text = typeof event.data === "string" ? event.data : String(event.data);
    for (const handler of [...messageHandlers]) handler(text);
  });
  socket.addEventListener("close", (event) => {
    const code = typeof event.code === "number" ? event.code : null;
    for (const handler of [...closeHandlers]) handler(code);
  });
  return {
    send: (text) => {
      if (socket.readyState !== socket.OPEN) throw new Error("codex app-server 的 WebSocket 已关闭");
      socket.send(text);
    },
    close: () =>
      new Promise<void>((resolve) => {
        if (socket.readyState === socket.CLOSED) {
          resolve();
          return;
        }
        socket.addEventListener("close", () => resolve(), { once: true });
        try {
          socket.close();
        } catch {
          resolve();
        }
      }),
    onMessage: (handler) => messageHandlers.push(handler),
    onClose: (handler) => closeHandlers.push(handler),
  };
}

export type CodexCommand = {
  command: string;
  prefixArgs: string[];
};

/** Detection, compatibility probes and launches must use the same interpreter. */
export function codexCommandForEntry(entry: string): CodexCommand {
  return /\.(?:m?js|cjs)$/iu.test(entry)
    ? { command: process.execPath, prefixArgs: [entry] }
    : { command: entry, prefixArgs: [] };
}

function windowsScriptCommand(command?: string): boolean { return /\.(?:cmd|bat|ps1)$/iu.test(command ?? ""); }

/** Use the same discovery for app-server, version checks and terminal attachment. */
export async function resolveCodexCommand(env: Record<string, string | undefined> = process.env, targetPlatform: NodeJS.Platform = platform()): Promise<CodexCommand> {
  const entry = env.ORBIS_CODEX_ENTRY || (env === process.env ? await readCodexSelection() : undefined)
    || (await findExternalAgentEntries("codex", env, targetPlatform))[0]?.entry;
  if (entry === undefined) throw new Error("未找到 Codex CLI。已安装时，可从概览页的 Codex 状态圆点手动指定路径。");
  await access(entry);
  return codexCommandForEntry(entry);
}

function describeJsonRpcError(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const record = error as { message?: unknown; code?: unknown };
    if (typeof record.message === "string") {
      return typeof record.code === "number" ? `${record.message}（code=${record.code}）` : record.message;
    }
  }
  return JSON.stringify(error);
}
