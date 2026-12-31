/** Shared ACP v1 JSON-RPC 2.0 connection core and subprocess transport. */
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { agentInvocation, stopAgentProcess } from "./agent-command.js";
import type { PiCommand } from "./spawner.js";

export type JsonObject = Record<string, unknown>;

export function record(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

export type AcpRequest = {
  id?: string | number | undefined;
  method: string;
  params: JsonObject;
  respond: (result: unknown) => void;
  reject: (message: string) => void;
};

export interface AcpConnection {
  readonly pid?: number | undefined;
  readonly supportsClose?: boolean;
  readonly connected?: boolean;
  request(method: string, params: JsonObject, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params: JsonObject): void;
  onNotification: ((method: string, params: JsonObject) => void) | undefined;
  onRequest: ((request: AcpRequest) => void) | undefined;
  onExit: ((reason: string) => void) | undefined;
  stop(): Promise<void>;
}

export class AcpUnconfirmedError extends Error {}

export class AcpCleanupError extends Error {
  constructor(message: string, readonly pid?: number) {
    super(message);
  }
}

export class AcpResponseError extends Error {
  constructor(readonly code: number | undefined, message = "Antigravity ACP rejected the request") {
    super(message);
  }
}

const MAX_PENDING_ACP_REQUESTS = 64;
const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

export abstract class BaseAcpConnection implements AcpConnection {
  onNotification: AcpConnection["onNotification"];
  onRequest: AcpConnection["onRequest"];
  onExit: AcpConnection["onExit"];
  supportsClose = false;

  readonly #maxFrameBytes: number;
  readonly #useWireErrorMessage: boolean;
  readonly #pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout | undefined;
    method: string;
    sessionId: unknown;
  }>();
  #nextId = 0;
  #closed = false;

  protected constructor(
    protected readonly label: string,
    options: { maxFrameBytes?: number; useWireErrorMessage?: boolean } = {},
  ) {
    this.#maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.#useWireErrorMessage = options.useWireErrorMessage ?? false;
  }

  abstract get pid(): number | undefined;
  protected abstract writeRawFrame(serializedJson: string): void;
  abstract stop(): Promise<void>;

  get connected(): boolean { return !this.#closed; }

  protected receiveRawJsonText(rawText: string): void {
    if (this.#closed) return;
    if (Buffer.byteLength(rawText, "utf8") > this.#maxFrameBytes) {
      this.failConnection(`${this.label} ACP 帧超过上限`);
      void this.stop().catch(() => {});
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      const msg = this.#useWireErrorMessage ? `${this.label} 返回了无效的 JSON-RPC 帧` : `${this.label} 返回了无效的 ACP 消息`;
      this.failConnection(msg);
      void this.stop().catch(() => {});
      return;
    }
    this.receiveFrame(parsed);
  }

  protected receiveFrame(value: unknown): void {
    if (value === null || typeof value !== "object" || Array.isArray(value) || (value as JsonObject).jsonrpc !== "2.0") {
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
            /* Already disconnected or write-bounded. */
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
            if (req.method === "session/request_permission") req.respond({ outcome: { outcome: "cancelled" } });
            else if (req.method === "elicitation/create") req.respond({ action: "decline" });
            else reply({ error: { code: -32603, message: err instanceof Error ? err.message : "ACP client handler failed" } });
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
      if (frame.method === "session/update" && typeof params.sessionId === "string" && typeof record(params.update).sessionUpdate === "string") {
        for (const pending of this.#pending.values()) {
          if (pending.method === "session/load" && pending.sessionId === params.sessionId) pending.timer?.refresh();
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

    if (pending.method === "session/close" && typeof pending.sessionId === "string" && !frame.error && Object.hasOwn(frame, "result")) {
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
      const customMessage = this.#useWireErrorMessage
        ? (typeof errObj.message === "string" && errObj.message.trim() ? errObj.message.trim() : `${this.label} rejected ${pending.method}`)
        : undefined;
      pending.reject(new AcpResponseError(code, customMessage));
    } else if (Object.hasOwn(frame, "result")) {
      pending.resolve(frame.result);
    } else {
      pending.reject(new AcpUnconfirmedError("Invalid ACP response"));
    }
  }

  request(method: string, params: JsonObject, timeoutMs = 30_000): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error(`${this.label} 已离线`));
    if (this.#pending.size >= MAX_PENDING_ACP_REQUESTS) return Promise.reject(new Error("ACP request limit reached"));
    const id = ++this.#nextId;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = timeoutMs > 0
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
      this.#pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, method, sessionId: params.sessionId });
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

export async function stopAcpChildProcess(
  child: ChildProcess,
  label: string,
  options: { pollMs?: number; eofPolls?: number; killPolls?: number; destroyPipes?: boolean } = {},
): Promise<void> {
  const pollMs = options.pollMs ?? 100;
  const eofPolls = options.eofPolls ?? 20;
  const killPolls = options.killPolls ?? 30;
  const exited = () => child.exitCode !== null || child.signalCode !== null || child.pid === undefined;
  try {
    child.stdin?.end();
  } catch {
    /* Ignore closed stdin. */
  }
  for (let i = 0; i < eofPolls && !exited(); i++) await delay(pollMs);
  if (!exited()) await stopAgentProcess(child);
  for (let i = 0; i < killPolls && !exited(); i++) await delay(pollMs);
  if (options.destroyPipes) {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
  if (!exited()) throw new AcpCleanupError(`${label} 子进程未退出`, child.pid);
}

type AcpLaunchOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  validate: (result: JsonObject) => void;
  signal?: AbortSignal;
  redact?: (line: string) => string;
  onAuthorizationUrl?: (url: string) => void;
};

export class AcpClient extends BaseAcpConnection {
  readonly #child: ChildProcess;
  #stopping: Promise<void> | undefined;
  supportsLogout = false;

  private constructor(
    child: ChildProcess,
    label: string,
    redact?: (line: string) => string,
    onAuthorizationUrl?: (url: string) => void,
  ) {
    super(label);
    this.#child = child;
    const decoder = new StringDecoder("utf8");
    let buffered = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      if (!this.connected) return;
      buffered += decoder.write(chunk);
      let end: number;
      while ((end = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, end).trim();
        buffered = buffered.slice(end + 1);
        if (!line) continue;
        const authPrefix = "Open the following link to authenticate the ACP server: ";
        if (line.startsWith(authPrefix)) {
          try {
            onAuthorizationUrl?.(line.slice(authPrefix.length));
          } catch {
            this.failConnection(`${this.label} 返回了无效的 Google 登录链接`);
            void this.stop().catch(() => {});
            return;
          }
          continue;
        }
        this.receiveRawJsonText(redact ? redact(line) : line);
        if (!this.connected) return;
      }
      if (Buffer.byteLength(buffered) > DEFAULT_MAX_FRAME_BYTES) {
        this.failConnection(`${this.label} ACP 消息超过 16 MiB`);
        void this.stop().catch(() => {});
      }
    });

    const stderrDecoder = new StringDecoder("utf8");
    let stderrBuffer = "";
    let stderrDiscardingLine = false;
    child.stderr!.on("data", (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk);
      for (const char of text) {
        if (char === "\n") {
          if (!stderrDiscardingLine) {
            const line = stderrBuffer.endsWith("\r") ? stderrBuffer.slice(0, -1) : stderrBuffer;
            const marker = "__ORBIS_ANTIGRAVITY_AUTH_URL__";
            if (line.startsWith(marker) && line.length <= 16_384) {
              let value: unknown;
              try {
                value = JSON.parse(line.slice(marker.length));
              } catch {
                value = undefined;
              }
              if (typeof value === "string") {
                try {
                  onAuthorizationUrl?.(value);
                } catch {
                  this.failConnection(`${this.label} 返回了无效的 Google 登录链接`);
                  void this.stop().catch(() => {});
                }
              }
            }
          }
          stderrBuffer = "";
          stderrDiscardingLine = false;
        } else if (!stderrDiscardingLine) {
          stderrBuffer += char;
          if (stderrBuffer.length > 16_384) {
            stderrBuffer = "";
            stderrDiscardingLine = true;
          }
        }
      }
    });
    child.stdout!.on("error", () => {
      this.failConnection(`${this.label} 输出管道关闭`);
      void this.stop().catch(() => {});
    });
    child.stdin!.on("error", () => this.failConnection(`${this.label} 输入管道关闭`));
    child.on("error", () => this.failConnection(`${this.label} 启动失败`));
    child.on("close", (code, signal) => this.failConnection(`${this.label} 已退出（${code ?? signal}）`));
  }

  override get pid(): number | undefined { return this.#child.pid; }

  protected override writeRawFrame(serializedJson: string): void {
    if (!this.connected) throw new Error(`${this.label} 已离线`);
    const line = `${serializedJson}\n`;
    if (Buffer.byteLength(line) + this.#child.stdin!.writableLength > DEFAULT_MAX_FRAME_BYTES) {
      throw new Error("ACP write limit reached");
    }
    this.#child.stdin!.write(line);
  }

  static async launch(cli: PiCommand, args: string[], label: string, options: AcpLaunchOptions): Promise<AcpClient> {
    options.signal?.throwIfAborted();
    const invocation = agentInvocation(cli, args, options.env);
    const child = spawn(invocation.command, invocation.args, {
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
    });
    const client = new AcpClient(child, label, options.redact, options.onAuthorizationUrl);
    const abort = () => {
      void client.stop().catch(() => {});
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      const result = record(await client.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "orbis", version: "0.1.0" },
        clientCapabilities: { elicitation: { form: {} } },
      }, options.timeoutMs ?? 60_000));
      options.signal?.throwIfAborted();
      options.validate(result);
      const capabilities = record(result.agentCapabilities);
      const advertised = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
      client.supportsClose = advertised(record(capabilities.sessionCapabilities).close);
      client.supportsLogout = advertised(record(capabilities.auth).logout);
      return client;
    } catch (error) {
      await client.stop();
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", abort);
    }
  }

  override stop(): Promise<void> {
    return (this.#stopping ??= Promise.resolve().then(async () => {
      this.failConnection(`${this.label} 已停止`);
      await stopAcpChildProcess(this.#child, this.label);
    }));
  }
}
