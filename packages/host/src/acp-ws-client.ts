/**
 * ADR-0131 EXT-AGENT-03: Standard ACP v1 JSON-RPC 2.0 transports (`StandardAcpStdioClient` +
 * `AcpWebSocketClient`) and async workspace-scoped client tools (`AcpClientWorkspaceToolkit`).
 *
 * Trust boundary:
 * - Local `acp-stdio` and loopback `ws://127.0.0.1` / `ws://[::1]` / `ws://localhost` are
 *   user-configured commands/daemons running in the local OS user trust boundary and receive
 *   standard ACP `fs/*` + `terminal/*` capabilities scoped to each session's workspace `cwd`.
 * - Remote `wss://` endpoints run outside the local machine and never receive `fs/*` or `terminal/*`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { type RawData } from "ws";
import {
  AcpCleanupError,
  AcpResponseError,
  AcpUnconfirmedError,
  record,
  type AcpConnection,
  type AcpRequest,
  type JsonObject,
} from "./acp-client.js";
import { agentInvocation, stopAgentProcess } from "./agent-command.js";
import { isLoopbackHostname, validateAcpWebSocketUrl } from "./custom-agent-registry.js";
import type { PiCommand } from "./spawner.js";

const MAX_ACP_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_ACP_OUTBOUND_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_REQUESTS = 64;
const MAX_STDERR_LINE_CHARS = 16_384;
const MAX_WORKSPACE_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_TERMINAL_OUTPUT_BYTES = 512 * 1024;
const MAX_TERMINAL_ARGS = 128;
const MAX_TERMINALS_PER_SESSION = 8;
const MAX_TOTAL_TERMINALS = 32;
const MAX_TOOLKIT_SESSIONS = 256;
const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;

export const REMOTE_ACP_CLIENT_CAPABILITIES: JsonObject = {
  elicitation: { form: {} },
};

export const STANDARD_ACP_CLIENT_CAPABILITIES: JsonObject = {
  elicitation: { form: {} },
  fs: { readTextFile: true, writeTextFile: true },
  terminal: true,
};

export function buildAcpClientCapabilities(
  options: { allowFs?: boolean; allowTerminal?: boolean } = {},
): JsonObject {
  return {
    elicitation: { form: {} },
    ...(options.allowFs ? { fs: { readTextFile: true, writeTextFile: true } } : {}),
    ...(options.allowTerminal ? { terminal: true } : {}),
  };
}

export interface StandardAcpHandshake {
  readonly agentInfo: { readonly name: string; readonly title?: string; readonly version?: string };
  readonly loadSession: boolean;
  readonly supportsList: boolean;
  readonly supportsResume: boolean;
  readonly supportsClose: boolean;
  readonly supportsOptions: boolean;
  readonly promptImage: boolean;
  readonly rawCapabilities: JsonObject;
}

export function parseStandardAcpHandshake(result: JsonObject): StandardAcpHandshake {
  if (result.protocolVersion !== 1) {
    throw new Error(`Unsupported ACP protocolVersion: ${String(result.protocolVersion)} (expected 1)`);
  }
  const info = record(result.agentInfo);
  const caps = record(result.agentCapabilities);
  const sessionCaps = record(caps.sessionCapabilities);
  const promptCaps = record(caps.promptCapabilities);
  const advertised = (v: unknown): boolean =>
    v === true || (v !== null && typeof v === "object" && !Array.isArray(v));
  return {
    agentInfo: {
      name: typeof info.name === "string" && info.name.trim() ? info.name.trim() : "acp-agent",
      ...(typeof info.title === "string" && info.title.trim() ? { title: info.title.trim() } : {}),
      ...(typeof info.version === "string" && info.version.trim()
        ? { version: info.version.trim() }
        : {}),
    },
    loadSession: caps.loadSession === true,
    supportsList: advertised(sessionCaps.list),
    supportsResume: advertised(sessionCaps.resume),
    supportsClose: advertised(sessionCaps.close),
    supportsOptions: advertised(sessionCaps.options),
    promptImage: promptCaps.image === true,
    rawCapabilities: caps,
  };
}

function decodeWebSocketText(data: RawData): { ok: true; text: string } | { ok: false } {
  if (typeof data === "string") {
    return Buffer.byteLength(data, "utf8") <= MAX_ACP_FRAME_BYTES
      ? { ok: true, text: data }
      : { ok: false };
  }
  if (Buffer.isBuffer(data)) {
    return data.byteLength <= MAX_ACP_FRAME_BYTES
      ? { ok: true, text: data.toString("utf8") }
      : { ok: false };
  }
  if (Array.isArray(data)) {
    let total = 0;
    for (const chunk of data) {
      total += chunk.byteLength;
      if (total > MAX_ACP_FRAME_BYTES) return { ok: false };
    }
    return { ok: true, text: Buffer.concat(data, total).toString("utf8") };
  }
  const view = Buffer.from(data);
  return view.byteLength <= MAX_ACP_FRAME_BYTES
    ? { ok: true, text: view.toString("utf8") }
    : { ok: false };
}

abstract class BaseJsonRpcAcpConnection implements AcpConnection {
  onNotification: AcpConnection["onNotification"];
  onRequest: AcpConnection["onRequest"];
  onExit: AcpConnection["onExit"];
  supportsClose = false;
  handshake: StandardAcpHandshake | undefined;

  readonly #pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout | undefined;
      method: string;
      sessionId: unknown;
    }
  >();
  #nextId = 0;
  #closed = false;

  protected constructor(protected readonly label: string) {}

  abstract get pid(): number | undefined;
  protected abstract writeRawFrame(serializedJson: string): void;
  abstract stop(): Promise<void>;

  get connected(): boolean {
    return !this.#closed;
  }

  protected async performInitialize(
    timeoutMs: number,
    signal: AbortSignal | undefined,
    clientCapabilities: JsonObject,
  ): Promise<void> {
    signal?.throwIfAborted();
    const raw = record(
      await this.request(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "orbis", version: "0.1.0" },
          clientCapabilities,
        },
        timeoutMs,
      ),
    );
    signal?.throwIfAborted();
    const parsed = parseStandardAcpHandshake(raw);
    this.handshake = parsed;
    this.supportsClose = parsed.supportsClose;
  }

  protected receiveRawJsonText(rawText: string): void {
    if (this.#closed) return;
    if (Buffer.byteLength(rawText, "utf8") > MAX_ACP_FRAME_BYTES) {
      this.failConnection(`${this.label} ACP 帧超过 4 MiB 上限`);
      void this.stop().catch(() => {});
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      this.failConnection(`${this.label} 返回了无效的 JSON-RPC 帧`);
      void this.stop().catch(() => {});
      return;
    }
    this.#receiveFrame(parsed);
  }

  #receiveFrame(value: unknown): void {
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      (value as JsonObject).jsonrpc !== "2.0"
    ) {
      this.failConnection(`${this.label} 返回了无效的 ACP 2.0 帧`);
      void this.stop().catch(() => {});
      return;
    }
    const frame = value as JsonObject;
    if (typeof frame.method === "string") {
      if (typeof frame.id === "number" || typeof frame.id === "string") {
        let answered = false;
        const reply = (payload: JsonObject) => {
          if (answered || this.#closed) return;
          answered = true;
          try {
            this.writeRawFrame(JSON.stringify({ jsonrpc: "2.0", id: frame.id, ...payload }));
          } catch {
            /* Transport closed or write-bounded while replying. */
          }
        };
        const req: AcpRequest = {
          id: frame.id,
          method: frame.method,
          params: record(frame.params),
          respond: (result) => reply({ result }),
          reject: (message) => reply({ error: { code: -32601, message } }),
        };
        if (this.onRequest) {
          try {
            this.onRequest(req);
          } catch (err) {
            if (req.method === "session/request_permission") {
              req.respond({ outcome: { outcome: "cancelled" } });
            } else if (req.method === "elicitation/create") {
              req.respond({ action: "decline" });
            } else {
              reply({
                error: {
                  code: -32603,
                  message: err instanceof Error ? err.message : "ACP client handler failed",
                },
              });
            }
          }
        } else if (req.method === "session/request_permission") {
          req.respond({ outcome: { outcome: "cancelled" } });
        } else if (req.method === "elicitation/create") {
          req.respond({ action: "decline" });
        } else {
          req.reject(`Unsupported ACP client method: ${req.method}`);
        }
        return;
      }

      const params = record(frame.params);
      if (
        frame.method === "session/update" &&
        typeof params.sessionId === "string" &&
        typeof record(params.update).sessionUpdate === "string"
      ) {
        for (const pending of this.#pending.values()) {
          if (pending.method === "session/load" && pending.sessionId === params.sessionId) {
            pending.timer?.refresh();
          }
        }
      }
      try {
        this.onNotification?.(frame.method, params);
      } catch {
        /* Isolate single notification errors from shared transport. */
      }
      return;
    }

    if (typeof frame.id !== "number") return;
    const pending = this.#pending.get(frame.id);
    if (!pending) return;
    this.#pending.delete(frame.id);

    if (
      pending.method === "session/close" &&
      typeof pending.sessionId === "string" &&
      !frame.error &&
      Object.hasOwn(frame, "result")
    ) {
      for (const [id, other] of this.#pending) {
        if (other.method !== "session/prompt" || other.sessionId !== pending.sessionId) continue;
        this.#pending.delete(id);
        clearTimeout(other.timer);
        other.reject(new AcpUnconfirmedError("ACP session closed"));
      }
    }

    clearTimeout(pending.timer);
    if (frame.error !== undefined) {
      const errObj = record(frame.error);
      const code = typeof errObj.code === "number" ? errObj.code : undefined;
      const errMsg = typeof errObj.message === "string" && errObj.message.trim()
        ? errObj.message.trim()
        : `${this.label} rejected ${pending.method}`;
      const err = new AcpResponseError(code);
      err.message = errMsg;
      pending.reject(err);
    } else if (Object.hasOwn(frame, "result")) {
      pending.resolve(frame.result);
    } else {
      pending.reject(new AcpUnconfirmedError("Invalid ACP response"));
    }
  }

  request(method: string, params: JsonObject, timeoutMs = 30_000): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error(`${this.label} 已离线`));
    if (this.#pending.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(new Error("ACP request limit reached"));
    }
    const id = ++this.#nextId;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.#pending.delete(id);
              try {
                this.notify("$/cancel_request", { requestId: id });
              } catch {
                /* Already disconnected. */
              }
              rejectPromise(new AcpUnconfirmedError(`${this.label} ${method} 超时`));
            }, timeoutMs)
          : undefined;
      timer?.unref?.();
      this.#pending.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
        method,
        sessionId: params.sessionId,
      });
      try {
        this.writeRawFrame(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params: JsonObject): void {
    this.writeRawFrame(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  protected failConnection(reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new AcpUnconfirmedError(reason));
    }
    this.#pending.clear();
    this.onExit?.(reason);
  }
}

/**
 * Vendor-neutral ACP v1 Stdio transport over an owned child process.
 */
export class StandardAcpStdioClient extends BaseJsonRpcAcpConnection {
  readonly #child: ChildProcess;
  readonly #stderrRing: string[] = [];
  #stopping: Promise<void> | undefined;

  private constructor(child: ChildProcess, label: string) {
    super(label);
    this.#child = child;
    const decoder = new StringDecoder("utf8");
    let buffered = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      if (!this.connected) return;
      buffered += decoder.write(chunk);
      let nl: number;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl).trim();
        buffered = buffered.slice(nl + 1);
        if (!line) continue;
        this.receiveRawJsonText(line);
        if (!this.connected) return;
      }
      if (Buffer.byteLength(buffered, "utf8") > MAX_ACP_FRAME_BYTES) {
        buffered = "";
        child.stdout?.destroy();
        this.failConnection(`${this.label} ACP 缓冲超过 4 MiB`);
        void this.stop().catch(() => {});
      }
    });
    child.stdout!.on("end", () => {
      const tail = (buffered + decoder.end()).trim();
      buffered = "";
      if (tail && this.connected) {
        this.receiveRawJsonText(tail);
      }
    });

    const stderrDecoder = new StringDecoder("utf8");
    let stderrBuf = "";
    let stderrDiscarding = false;
    const pushStderr = (rawLine: string) => {
      const line = rawLine.replace(/\r$/u, "").slice(0, 1024);
      if (!line) return;
      if (this.#stderrRing.length >= 100) this.#stderrRing.shift();
      this.#stderrRing.push(line);
    };
    child.stderr!.on("data", (chunk: Buffer) => {
      let remaining = stderrDecoder.write(chunk);
      while (remaining.length > 0) {
        const nl = remaining.indexOf("\n");
        if (nl >= 0) {
          const piece = remaining.slice(0, nl);
          remaining = remaining.slice(nl + 1);
          if (!stderrDiscarding) {
            const room = MAX_STDERR_LINE_CHARS - stderrBuf.length;
            if (room > 0) stderrBuf += piece.slice(0, room);
          }
          pushStderr(stderrBuf);
          stderrBuf = "";
          stderrDiscarding = false;
        } else {
          if (!stderrDiscarding) {
            const room = MAX_STDERR_LINE_CHARS - stderrBuf.length;
            if (remaining.length <= room) {
              stderrBuf += remaining;
            } else {
              if (room > 0) stderrBuf += remaining.slice(0, room);
              stderrDiscarding = true;
            }
          }
          break;
        }
      }
    });
    child.stdout!.on("error", () => {
      this.failConnection(`${this.label} stdout 关闭`);
      void this.stop().catch(() => {});
    });
    child.stdin!.on("error", () => {
      this.failConnection(`${this.label} stdin 关闭`);
    });
    child.stderr!.on("error", () => {});
    child.on("error", (err) => {
      this.failConnection(`${this.label} 启动失败：${err.message}`);
      void this.stop().catch(() => {});
    });
    child.on("close", (code, sig) => {
      const rest = (stderrBuf + stderrDecoder.end()).trim();
      if (rest) pushStderr(rest);
      stderrBuf = "";
      this.failConnection(`${this.label} 已退出（${code ?? sig}）`);
    });
  }

  override get pid(): number | undefined {
    return this.#child.pid;
  }

  recentStderr(): readonly string[] {
    return this.#stderrRing;
  }

  protected override writeRawFrame(serializedJson: string): void {
    const stdin = this.#child.stdin;
    if (!this.connected || !stdin || stdin.destroyed || !stdin.writable) {
      throw new Error(`${this.label} 已离线`);
    }
    if (Buffer.byteLength(serializedJson, "utf8") > MAX_ACP_FRAME_BYTES) {
      throw new Error("ACP frame exceeds 4 MiB limit");
    }
    const line = `${serializedJson}\n`;
    if (Buffer.byteLength(line, "utf8") + stdin.writableLength > MAX_ACP_OUTBOUND_BUFFER_BYTES) {
      throw new Error("ACP write limit reached");
    }
    stdin.write(line);
  }

  static async launch(
    cli: PiCommand,
    args: string[],
    label: string,
    options: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      timeoutMs?: number;
      signal?: AbortSignal;
      clientCapabilities?: JsonObject;
    } = {},
  ): Promise<StandardAcpStdioClient> {
    options.signal?.throwIfAborted();
    const clientCapabilities = options.clientCapabilities ?? REMOTE_ACP_CLIENT_CAPABILITIES;
    const invocation = agentInvocation(cli, args, options.env);
    const child = spawn(invocation.command, invocation.args, {
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    const client = new StandardAcpStdioClient(child, label);
    const onAbort = () => {
      void client.stop().catch(() => {});
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await client.performInitialize(options.timeoutMs ?? 30_000, options.signal, clientCapabilities);
      return client;
    } catch (error) {
      await client.stop().catch(() => {});
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  override stop(): Promise<void> {
    return (this.#stopping ??= Promise.resolve().then(async () => {
      this.failConnection(`${this.label} 已停止`);
      const child = this.#child;
      const exited = () =>
        child.exitCode !== null || child.signalCode !== null || child.pid === undefined;
      try {
        child.stdin?.end();
      } catch {
        /* Ignore closed stdin. */
      }
      for (let i = 0; i < 15 && !exited(); i++) await delay(50);
      if (!exited()) await stopAgentProcess(child).catch(() => {});
      for (let i = 0; i < 20 && !exited(); i++) await delay(50);
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (!exited()) {
        throw new AcpCleanupError(`${this.label} 子进程未退出`, child.pid);
      }
    }));
  }
}

/**
 * Multi-client shared-session ACP v1 WebSocket transport (`ws://127.0.0.1.../acp` or `wss://...`).
 */
export class AcpWebSocketClient extends BaseJsonRpcAcpConnection {
  readonly #socket: WebSocket;
  #stopping: Promise<void> | undefined;

  private constructor(socket: WebSocket, label: string) {
    super(label);
    this.#socket = socket;
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const decoded = decodeWebSocketText(data);
      if (!decoded.ok) {
        this.failConnection(`${this.label} ACP 帧超过 4 MiB 上限`);
        void this.stop().catch(() => {});
        return;
      }
      this.receiveRawJsonText(decoded.text);
    });
    socket.on("close", (code, reason) => {
      const reasonText = reason.length > 0 ? reason.toString("utf8") : String(code);
      this.failConnection(`${this.label} WebSocket 已断开（${reasonText}）`);
    });
    socket.on("error", (err) => {
      this.failConnection(`${this.label} WebSocket 错误：${err.message}`);
    });
  }

  override get pid(): undefined {
    return undefined;
  }

  protected override writeRawFrame(serializedJson: string): void {
    if (!this.connected || this.#socket.readyState !== WebSocket.OPEN) {
      throw new Error(`${this.label} WebSocket 未就绪`);
    }
    const frameBytes = Buffer.byteLength(serializedJson, "utf8");
    if (frameBytes > MAX_ACP_FRAME_BYTES) {
      throw new Error("ACP frame exceeds 4 MiB limit");
    }
    if (this.#socket.bufferedAmount + frameBytes > MAX_ACP_OUTBOUND_BUFFER_BYTES) {
      throw new Error("ACP WebSocket outbound buffer limit reached");
    }
    this.#socket.send(serializedJson, (err) => {
      if (err) {
        this.failConnection(`${this.label} WebSocket 发送错误：${err.message}`);
        void this.stop().catch(() => {});
      }
    });
  }

  static async connect(
    rawUrl: string,
    label: string,
    options: {
      headers?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
      clientCapabilities?: JsonObject;
    } = {},
  ): Promise<AcpWebSocketClient> {
    options.signal?.throwIfAborted();
    const url = validateAcpWebSocketUrl(rawUrl);
    const clientCapabilities = options.clientCapabilities ?? REMOTE_ACP_CLIENT_CAPABILITIES;
    const parsedUrl = new URL(url);
    if (
      !isLoopbackHostname(parsedUrl.hostname) &&
      (Boolean(clientCapabilities.fs) || Boolean(clientCapabilities.terminal))
    ) {
      throw new Error(
        "Refusing to advertise local host fs/terminal capabilities to non-loopback ACP WebSocket endpoint",
      );
    }
    const socket = new WebSocket(url, {
      ...(options.headers ? { headers: options.headers } : {}),
      maxPayload: MAX_ACP_FRAME_BYTES,
      handshakeTimeout: options.timeoutMs ?? 15_000,
    });
    const onAbort = () => {
      try {
        socket.terminate();
      } catch {
        /* Socket teardown. */
      }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await new Promise<void>((resolveOpen, rejectOpen) => {
        const onOpen = () => {
          cleanup();
          resolveOpen();
        };
        const onErr = (err: Error) => {
          cleanup();
          rejectOpen(err);
        };
        const onClose = (code: number) => {
          cleanup();
          rejectOpen(new Error(`${label} WebSocket 连接失败 (${code})`));
        };
        const cleanup = () => {
          socket.off("open", onOpen);
          socket.off("error", onErr);
          socket.off("close", onClose);
        };
        socket.on("open", onOpen);
        socket.on("error", onErr);
        socket.on("close", onClose);
      });
      const client = new AcpWebSocketClient(socket, label);
      try {
        await client.performInitialize(options.timeoutMs ?? 30_000, options.signal, clientCapabilities);
        return client;
      } catch (err) {
        await client.stop().catch(() => {});
        throw err;
      }
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  override stop(): Promise<void> {
    return (this.#stopping ??= Promise.resolve().then(async () => {
      this.failConnection(`${this.label} 已停止`);
      const ws = this.#socket;
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((res) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          res();
        };
        const timer = setTimeout(() => {
          try {
            ws.terminate();
          } catch {
            /* Socket teardown. */
          }
          finish();
        }, 1_000);
        timer.unref?.();
        ws.once("close", finish);
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.close(1000, "client stop");
          } catch {
            try {
              ws.terminate();
            } catch {
              /* Socket teardown. */
            }
          }
        } else {
          try {
            ws.terminate();
          } catch {
            /* Socket teardown. */
          }
        }
      });
    }));
  }
}

type ManagedTerminal = {
  readonly id: string;
  readonly sessionId: string;
  readonly child: ChildProcess;
  readonly byteLimit: number;
  readonly chunks: Buffer[];
  bytes: number;
  truncated: boolean;
  exitStatus: { exitCode: number | null; signal: string | null } | null;
  readonly exitPromise: Promise<{ exitCode: number | null; signal: string | null }>;
};

function isInsideCanonicalRoot(canonicalRoot: string, canonicalCandidate: string): boolean {
  const normRoot = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
  const normCand = process.platform === "win32" ? canonicalCandidate.toLowerCase() : canonicalCandidate;
  if (normCand === normRoot) return true;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCand.startsWith(prefix);
}

function appendBoundedChunk(term: ManagedTerminal, chunk: Buffer): void {
  if (chunk.byteLength === 0) return;
  if (chunk.byteLength >= term.byteLimit) {
    term.chunks.length = 0;
    term.chunks.push(Buffer.from(chunk.subarray(chunk.byteLength - term.byteLimit)));
    term.bytes = term.byteLimit;
    term.truncated = true;
    return;
  }
  term.chunks.push(chunk);
  term.bytes += chunk.byteLength;
  while (term.bytes > term.byteLimit && term.chunks.length > 0) {
    const head = term.chunks[0]!;
    const overflow = term.bytes - term.byteLimit;
    if (head.byteLength <= overflow) {
      term.chunks.shift();
      term.bytes -= head.byteLength;
    } else {
      term.chunks[0] = head.subarray(overflow);
      term.bytes -= overflow;
    }
    term.truncated = true;
  }
}

function decodeBoundedUtf8(term: ManagedTerminal): string {
  if (term.chunks.length === 0) return "";
  const buf = term.chunks.length === 1 ? term.chunks[0]! : Buffer.concat(term.chunks, term.bytes);
  if (!term.truncated) return buf.toString("utf8");
  let start = 0;
  while (start < buf.byteLength && start < 4 && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}

/**
 * Async workspace-scoped ACP v1 client tools (`fs/*` + `terminal/*`) for local ACP agents.
 */
export class AcpClientWorkspaceToolkit {
  readonly #sessions = new Map<string, string>();
  readonly #terminals = new Map<string, ManagedTerminal>();
  readonly #allowFs: boolean;
  readonly #allowTerminal: boolean;

  constructor(options: { allowFs?: boolean; allowTerminal?: boolean } = {}) {
    this.#allowFs = options.allowFs ?? false;
    this.#allowTerminal = options.allowTerminal ?? false;
  }

  get clientCapabilities(): JsonObject {
    return buildAcpClientCapabilities({
      allowFs: this.#allowFs,
      allowTerminal: this.#allowTerminal,
    });
  }

  hasAuthorizedSession(sessionId: string): boolean {
    return this.#sessions.has(sessionId);
  }

  registerSession(sessionId: string, cwd: string): void {
    if ((!this.#allowFs && !this.#allowTerminal) || !sessionId || !isAbsolute(cwd) || cwd.includes("\0")) {
      return;
    }
    if (!this.#sessions.has(sessionId) && this.#sessions.size >= MAX_TOOLKIT_SESSIONS) {
      const oldest = this.#sessions.keys().next().value;
      if (oldest) this.#sessions.delete(oldest);
    }
    this.#sessions.set(sessionId, resolve(cwd));
  }

  async releaseSession(sessionId: string): Promise<void> {
    this.#sessions.delete(sessionId);
    const matching = [...this.#terminals.values()].filter((t) => t.sessionId === sessionId);
    await Promise.allSettled(matching.map((t) => this.#releaseTerminal(t.id)));
  }

  async disposeAll(): Promise<void> {
    this.#sessions.clear();
    const ids = [...this.#terminals.keys()];
    await Promise.allSettled(ids.map((id) => this.#releaseTerminal(id)));
  }

  async handleRequest(req: AcpRequest): Promise<boolean> {
    if (
      req.method !== "fs/read_text_file" &&
      req.method !== "fs/write_text_file" &&
      req.method !== "terminal/create" &&
      req.method !== "terminal/output" &&
      req.method !== "terminal/wait_for_exit" &&
      req.method !== "terminal/kill" &&
      req.method !== "terminal/release"
    ) {
      return false;
    }
    try {
      if ((req.method === "fs/read_text_file" || req.method === "fs/write_text_file") && !this.#allowFs) {
        req.reject("ACP workspace fs capabilities are disabled for this transport");
        return true;
      }
      if (req.method.startsWith("terminal/") && !this.#allowTerminal) {
        req.reject("ACP terminal capability is disabled for this transport");
        return true;
      }
      switch (req.method) {
        case "fs/read_text_file": {
          const root = await this.#canonicalSessionRoot(req.params.sessionId);
          const line = this.#optionalPositiveInt(req.params.line, "fs/read_text_file line");
          const limit = this.#optionalPositiveInt(req.params.limit, "fs/read_text_file limit");
          const targetPath = await this.#resolveScopedFilePath(root, req.params.path, false);
          const content = await this.#readRegularTextFile(targetPath);
          if (line !== undefined || limit !== undefined) {
            const lines = content.split("\n");
            const start = (line ?? 1) - 1;
            const sliced = limit !== undefined ? lines.slice(start, start + limit) : lines.slice(start);
            req.respond({ content: sliced.join("\n") });
          } else {
            req.respond({ content });
          }
          return true;
        }
        case "fs/write_text_file": {
          const root = await this.#canonicalSessionRoot(req.params.sessionId);
          const content = req.params.content;
          if (typeof content !== "string") {
            throw new Error("fs/write_text_file requires string content");
          }
          if (Buffer.byteLength(content, "utf8") > MAX_WORKSPACE_TEXT_BYTES) {
            throw new Error("fs/write_text_file exceeds 2 MiB limit");
          }
          const targetPath = await this.#resolveScopedFilePath(root, req.params.path, true);
          await this.#writeRegularTextFile(root, targetPath, content);
          req.respond({});
          return true;
        }
        case "terminal/create": {
          const sessionId = this.#requireSessionId(req.params.sessionId);
          const root = await this.#canonicalSessionRoot(sessionId);
          const command = req.params.command;
          if (typeof command !== "string" || !command.trim() || command.includes("\0")) {
            throw new Error("terminal/create requires command");
          }
          const args = this.#parseTerminalArgs(req.params.args);
          const byteLimit = this.#parseByteLimit(req.params.outputByteLimit);
          const cwd =
            req.params.cwd !== undefined && req.params.cwd !== null
              ? await this.#resolveScopedDirectory(root, req.params.cwd)
              : root;
          if (this.#terminals.size >= MAX_TOTAL_TERMINALS) {
            throw new Error("Global terminal limit reached");
          }
          const sessionCount = [...this.#terminals.values()].filter(
            (t) => t.sessionId === sessionId,
          ).length;
          if (sessionCount >= MAX_TERMINALS_PER_SESSION) {
            throw new Error("Session terminal limit reached");
          }
          if (!this.#sessions.has(sessionId)) {
            throw new Error("Unknown ACP session");
          }
          const terminalId = this.#spawnTerminal(sessionId, command, args, cwd, byteLimit);
          req.respond({ terminalId });
          return true;
        }
        case "terminal/output": {
          const term = this.#requireOwnedTerminal(req.params.sessionId, req.params.terminalId);
          req.respond({
            output: decodeBoundedUtf8(term),
            truncated: term.truncated,
            ...(term.exitStatus ? { exitStatus: term.exitStatus } : {}),
          });
          return true;
        }
        case "terminal/wait_for_exit": {
          const term = this.#requireOwnedTerminal(req.params.sessionId, req.params.terminalId);
          const status = await term.exitPromise;
          req.respond(status);
          return true;
        }
        case "terminal/kill": {
          const term = this.#requireOwnedTerminal(req.params.sessionId, req.params.terminalId);
          await stopAgentProcess(term.child).catch(() => {});
          req.respond({});
          return true;
        }
        case "terminal/release": {
          const term = this.#requireOwnedTerminal(req.params.sessionId, req.params.terminalId);
          await this.#releaseTerminal(term.id);
          req.respond({});
          return true;
        }
      }
    } catch (err) {
      req.reject(err instanceof Error ? err.message : String(err));
      return true;
    }
  }

  #requireSessionId(raw: unknown): string {
    const sessionId = typeof raw === "string" ? raw.trim() : "";
    if (!sessionId || !this.#sessions.has(sessionId)) {
      throw new Error("Unknown ACP session");
    }
    return sessionId;
  }

  async #canonicalSessionRoot(sessionIdRaw: unknown): Promise<string> {
    const sessionId = this.#requireSessionId(sessionIdRaw);
    const configured = this.#sessions.get(sessionId)!;
    const canonical = await realpath(configured);
    const info = await lstat(canonical);
    if (!info.isDirectory()) {
      throw new Error("ACP session workspace root is not a directory");
    }
    return canonical;
  }

  async #resolveScopedDirectory(canonicalRoot: string, rawDir: unknown): Promise<string> {
    if (typeof rawDir !== "string" || !isAbsolute(rawDir) || rawDir.includes("\0")) {
      throw new Error("ACP terminal/create cwd must be an absolute path");
    }
    const canonicalDir = await realpath(resolve(rawDir));
    if (!isInsideCanonicalRoot(canonicalRoot, canonicalDir)) {
      throw new Error("ACP terminal cwd denied outside session working directory");
    }
    const st = await lstat(canonicalDir);
    if (!st.isDirectory()) {
      throw new Error("ACP terminal cwd is not a directory");
    }
    return canonicalDir;
  }

  async #resolveScopedFilePath(
    canonicalRoot: string,
    rawPath: unknown,
    allowMissing: boolean,
  ): Promise<string> {
    if (typeof rawPath !== "string" || !isAbsolute(rawPath) || rawPath.includes("\0")) {
      throw new Error("ACP fs path must be an absolute path");
    }
    const candidate = resolve(rawPath);
    let current = candidate;
    const trailing: string[] = [];
    while (true) {
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink()) {
          throw new Error("ACP fs symlink access denied");
        }
        const canonicalExisting = await realpath(current);
        if (!isInsideCanonicalRoot(canonicalRoot, canonicalExisting)) {
          throw new Error("ACP fs access denied outside session working directory");
        }
        if (trailing.length === 0) {
          if (canonicalExisting === canonicalRoot || info.isDirectory()) {
            throw new Error("ACP fs target must be a regular file");
          }
          return canonicalExisting;
        }
        if (!allowMissing) {
          throw new Error("ENOENT: file does not exist");
        }
        const rebuilt = join(canonicalExisting, ...trailing.reverse());
        if (!isInsideCanonicalRoot(canonicalRoot, rebuilt) || rebuilt === canonicalRoot) {
          throw new Error("ACP fs access denied outside session working directory");
        }
        return rebuilt;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
        const parent = dirname(current);
        if (parent === current) {
          throw new Error("ACP fs access denied outside session working directory");
        }
        trailing.push(basename(current));
        current = parent;
      }
    }
  }

  async #readRegularTextFile(canonicalPath: string): Promise<string> {
    const fh = await open(canonicalPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
    try {
      const st = await fh.stat();
      if (!st.isFile()) {
        throw new Error("fs/read_text_file requires a regular file");
      }
      if (st.size > MAX_WORKSPACE_TEXT_BYTES) {
        throw new Error("fs/read_text_file exceeds 2 MiB limit");
      }
      const buf = await fh.readFile();
      if (buf.byteLength > MAX_WORKSPACE_TEXT_BYTES) {
        throw new Error("fs/read_text_file exceeds 2 MiB limit");
      }
      return buf.toString("utf8");
    } finally {
      await fh.close().catch(() => {});
    }
  }

  async #writeRegularTextFile(
    canonicalRoot: string,
    targetPath: string,
    content: string,
  ): Promise<void> {
    const parentDir = dirname(targetPath);
    await mkdir(parentDir, { recursive: true });
    const canonicalParent = await realpath(parentDir);
    if (!isInsideCanonicalRoot(canonicalRoot, canonicalParent)) {
      throw new Error("ACP fs access denied outside session working directory");
    }
    const finalTarget = join(canonicalParent, basename(targetPath));
    let targetMode = 0o644;
    let preserveExistingMode = false;
    try {
      const existing = await lstat(finalTarget);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error("fs/write_text_file target must be a regular file");
      }
      targetMode = existing.mode & 0o777;
      preserveExistingMode = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    const tmpPath = join(canonicalParent, `.orbis-acp-${process.pid}-${randomUUID()}.tmp`);
    const fh = await open(
      tmpPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW_FLAG,
      targetMode,
    );
    try {
      await fh.writeFile(content, "utf8");
      if (preserveExistingMode) {
        await fh.chmod(targetMode);
      }
      await fh.close();
      await rename(tmpPath, finalTarget);
    } catch (err) {
      await fh.close().catch(() => {});
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  #spawnTerminal(
    sessionId: string,
    command: string,
    args: string[],
    cwd: string,
    byteLimit: number,
  ): string {
    const id = `term_${randomUUID()}`;
    const child = spawn(command, args, {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let resolveExit!: (status: { exitCode: number | null; signal: string | null }) => void;
    const exitPromise = new Promise<{ exitCode: number | null; signal: string | null }>((res) => {
      resolveExit = res;
    });
    const term: ManagedTerminal = {
      id,
      sessionId,
      child,
      byteLimit,
      chunks: [],
      bytes: 0,
      truncated: false,
      exitStatus: null,
      exitPromise,
    };
    const settle = (status: { exitCode: number | null; signal: string | null }) => {
      if (term.exitStatus !== null) return;
      term.exitStatus = status;
      resolveExit(status);
    };
    const onData = (chunk: Buffer) => appendBoundedChunk(term, chunk);
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("close", (code, signal) => {
      settle({ exitCode: code, signal: signal ?? null });
    });
    child.on("error", () => {
      settle({ exitCode: -1, signal: null });
    });
    this.#terminals.set(id, term);
    return id;
  }

  #requireOwnedTerminal(sessionIdRaw: unknown, terminalIdRaw: unknown): ManagedTerminal {
    const sessionId = this.#requireSessionId(sessionIdRaw);
    const terminalId = typeof terminalIdRaw === "string" ? terminalIdRaw : "";
    const term = terminalId ? this.#terminals.get(terminalId) : undefined;
    if (!term || term.sessionId !== sessionId) {
      throw new Error("Unknown ACP terminalId");
    }
    return term;
  }

  async #releaseTerminal(terminalId: string): Promise<void> {
    const term = this.#terminals.get(terminalId);
    if (!term) return;
    this.#terminals.delete(terminalId);
    if (term.exitStatus === null) {
      await stopAgentProcess(term.child).catch(() => {});
    }
    term.child.stdout?.destroy();
    term.child.stderr?.destroy();
  }

  #optionalPositiveInt(raw: unknown, label: string): number | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
      throw new Error(`${label} must be a positive integer`);
    }
    return raw;
  }

  #parseTerminalArgs(raw: unknown): string[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > MAX_TERMINAL_ARGS) {
      throw new Error("Invalid terminal/create args");
    }
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string" || item.includes("\0")) {
        throw new Error("Invalid terminal/create args");
      }
      out.push(item);
    }
    return out;
  }

  #parseByteLimit(raw: unknown): number {
    if (raw === undefined || raw === null) return MAX_TERMINAL_OUTPUT_BYTES;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
      throw new Error("Invalid terminal/create outputByteLimit");
    }
    return Math.min(MAX_TERMINAL_OUTPUT_BYTES, raw);
  }
}
