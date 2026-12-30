import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_SIDECAR_STALE_MS = 25_000;
const MAX_LONG_POLL_MS = 12_000;

export interface AgySidecarCommand {
  readonly id: string;
  readonly action: "new-conversation" | "send-message";
  readonly prompt: string;
  readonly conversationId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly model?: string | undefined;
}

export interface AgySidecarCommandResult {
  readonly id: string;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface AgySidecarPresence {
  readonly online: boolean;
  readonly pid?: number | undefined;
  readonly agentapiAvailable: boolean;
  readonly agentapiPath?: string | undefined;
  readonly projectId?: string | undefined;
  readonly lastSeenAt: number;
}

export interface AgyHookInput {
  readonly hookEventName?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly rootConversationId?: string | undefined;
  readonly source?: string | undefined;
  readonly hookCallerPid?: number | undefined;
  readonly workspacePaths?: readonly string[] | undefined;
  readonly transcriptPath?: string | undefined;
  readonly artifactDirectoryPath?: string | undefined;
  readonly modelName?: string | undefined;
  readonly lastUserInput?: string | undefined;
  readonly cwd?: string | undefined;
  readonly invocationNum?: number | undefined;
  readonly stepIdx?: number | undefined;
  readonly toolCall?: {
    readonly id?: string | undefined;
    readonly name?: string | undefined;
    readonly args?: unknown;
  } | undefined;
  readonly toolResult?: unknown;
  readonly executionNum?: number | undefined;
  readonly terminationReason?: string | undefined;
  readonly error?: unknown;
  readonly fullyIdle?: boolean | undefined;
  readonly continuationActive?: boolean | undefined;
}

export type AgyHookOutput = Record<string, unknown>;

export interface AgyDesktopBridgeServerOptions {
  readonly endpointFile: string;
  readonly antigravityDataDir?: string | undefined;
  readonly sidecarStaleMs?: number | undefined;
  readonly expectedBridgeVersion?: number | undefined;
  readonly onHook?: ((input: AgyHookInput, signal: AbortSignal) => Promise<AgyHookOutput> | AgyHookOutput) | undefined;
  readonly onSidecarStatusChange?: ((presence: AgySidecarPresence) => void) | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

interface PendingSidecarCommand {
  readonly command: AgySidecarCommand;
  readonly resolve: (result: AgySidecarCommandResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly cleanupAbort?: (() => void) | undefined;
}

interface WaitingPoller {
  readonly wake: () => void;
  readonly timer: NodeJS.Timeout;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function defaultHookOutput(eventName: string | undefined): AgyHookOutput {
  return eventName === "Stop" ? { decision: "" } : {};
}

async function atomicWriteEndpoint(endpointFile: string, payload: unknown): Promise<void> {
  await mkdir(dirname(endpointFile), { recursive: true });
  const tempPath = `${endpointFile}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(tempPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    await chmod(tempPath, 0o600).catch(() => {});
  }
  await rename(tempPath, endpointFile);
}

function buildLoopbackUrl(port: number): string {
  return ["http", `//127.0.0.1:${port}`].join(":");
}

export class AgyDesktopBridgeServer {
  readonly #options: AgyDesktopBridgeServerOptions;
  readonly #token = randomBytes(32).toString("base64url");
  readonly #tokenBuffer = Buffer.from(`Bearer ${this.#token}`, "utf8");
  readonly #sidecarStaleMs: number;
  #server: Server | undefined;
  #url: string | undefined;
  #started = false;
  #stopping = false;

  #sidecarPid: number | undefined;
  #agentapiAvailable = false;
  #agentapiPath: string | undefined;
  #projectId: string | undefined;
  #lastSidecarSeenAt = 0;
  #lastOnlinePublished = false;
  #staleTimer: NodeJS.Timeout | undefined;

  readonly #commandQueue: AgySidecarCommand[] = [];
  readonly #inFlightCommands = new Map<string, PendingSidecarCommand>();
  readonly #waitingPollers = new Set<WaitingPoller>();
  readonly #restartedLegacyPids = new Set<number>();

  constructor(options: AgyDesktopBridgeServerOptions) {
    this.#options = options;
    this.#sidecarStaleMs = options.sidecarStaleMs ?? DEFAULT_SIDECAR_STALE_MS;
  }

  get url(): string | undefined {
    return this.#url;
  }

  get token(): string {
    return this.#token;
  }

  get isRunning(): boolean {
    return this.#started && !this.#stopping;
  }

  sidecarPresence(): AgySidecarPresence {
    const now = Date.now();
    const online =
      this.#started &&
      !this.#stopping &&
      this.#lastSidecarSeenAt > 0 &&
      now - this.#lastSidecarSeenAt <= this.#sidecarStaleMs;
    return {
      online,
      ...(online && this.#sidecarPid !== undefined ? { pid: this.#sidecarPid } : {}),
      agentapiAvailable: online && this.#agentapiAvailable,
      ...(online && this.#agentapiPath ? { agentapiPath: this.#agentapiPath } : {}),
      ...(online && this.#projectId ? { projectId: this.#projectId } : {}),
      lastSeenAt: this.#lastSidecarSeenAt,
    };
  }

  async start(): Promise<string> {
    if (this.#started && this.#url) return this.#url;
    this.#stopping = false;
    const server = createServer((req, res) => {
      void this.#handleRequest(req, res);
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Antigravity Desktop 桥接服务未能绑定本地回环端口");
    }
    const url = buildLoopbackUrl(address.port);
    this.#server = server;
    this.#url = url;
    this.#started = true;
    await this.ensureEndpointFile();
    return url;
  }

  async ensureEndpointFile(): Promise<void> {
    if (!this.#started || this.#stopping || !this.#url) return;
    await atomicWriteEndpoint(this.#options.endpointFile, {
      schema: 1,
      url: this.#url,
      token: this.#token,
      pid: process.pid,
      ...(this.#options.antigravityDataDir ? { antigravityDataDir: this.#options.antigravityDataDir } : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  async stop(): Promise<void> {
    if (!this.#started && !this.#server) {
      await rm(this.#options.endpointFile, { force: true }).catch(() => {});
      return;
    }
    this.#stopping = true;
    if (this.#staleTimer) {
      clearTimeout(this.#staleTimer);
      this.#staleTimer = undefined;
    }
    for (const poller of [...this.#waitingPollers]) {
      clearTimeout(poller.timer);
      this.#waitingPollers.delete(poller);
      poller.wake();
    }
    this.#commandQueue.length = 0;
    for (const [id, pending] of [...this.#inFlightCommands]) {
      this.#inFlightCommands.delete(id);
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      pending.reject(new Error("Antigravity Desktop 桥接服务已关闭"));
    }
    await rm(this.#options.endpointFile, { force: true }).catch(() => {});
    const server = this.#server;
    this.#server = undefined;
    this.#url = undefined;
    this.#started = false;
    const wasOnline = this.#lastOnlinePublished;
    this.#lastSidecarSeenAt = 0;
    this.#lastOnlinePublished = false;
    if (server) {
      await new Promise<void>(resolveClose => {
        server.close(() => resolveClose());
      });
    }
    if (wasOnline) {
      this.#options.onSidecarStatusChange?.(this.sidecarPresence());
    }
  }

  execSidecarCommand(
    commandInput: Omit<AgySidecarCommand, "id">,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<AgySidecarCommandResult> {
    if (!this.isRunning) {
      return Promise.reject(new Error("Antigravity Desktop 桥接服务未运行"));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new Error("Antigravity Desktop 操作已取消"));
    }
    const id = randomUUID();
    const command: AgySidecarCommand = { ...commandInput, id };
    const timeoutMs = Math.max(1_000, options?.timeoutMs ?? 65_000);

    return new Promise<AgySidecarCommandResult>((resolveResult, rejectResult) => {
      const removeFromQueue = () => {
        const idx = this.#commandQueue.findIndex(item => item.id === id);
        if (idx >= 0) this.#commandQueue.splice(idx, 1);
      };
      let cleanupAbort: (() => void) | undefined;
      const timer = setTimeout(() => {
        removeFromQueue();
        const pending = this.#inFlightCommands.get(id);
        if (!pending) return;
        this.#inFlightCommands.delete(id);
        pending.cleanupAbort?.();
        rejectResult(new Error("等待 Antigravity Desktop Sidecar 执行超时"));
      }, timeoutMs);
      timer.unref?.();

      if (options?.signal) {
        const onAbort = () => {
          removeFromQueue();
          const pending = this.#inFlightCommands.get(id);
          if (!pending) return;
          this.#inFlightCommands.delete(id);
          clearTimeout(pending.timer);
          rejectResult(new Error("Antigravity Desktop 操作已取消"));
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
      }

      this.#inFlightCommands.set(id, {
        command,
        resolve: resolveResult,
        reject: rejectResult,
        timer,
        cleanupAbort,
      });
      this.#commandQueue.push(command);
      for (const poller of [...this.#waitingPollers]) {
        clearTimeout(poller.timer);
        this.#waitingPollers.delete(poller);
        poller.wake();
        break;
      }
    });
  }

  #authorize(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string") return false;
    const candidate = Buffer.from(header, "utf8");
    if (candidate.byteLength !== this.#tokenBuffer.byteLength) return false;
    return timingSafeEqual(candidate, this.#tokenBuffer);
  }

  async #readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.byteLength;
      if (total > MAX_BODY_BYTES) {
        throw new Error("payload_too_large");
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!isObject(parsed)) throw new Error("invalid_json_object");
    return parsed;
  }

  #sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
    if (res.writableEnded) return;
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(payload, "utf8"),
      "cache-control": "no-store",
    });
    res.end(payload);
  }

  #noteSidecarHeartbeat(body: Record<string, unknown>): void {
    const prevOnline = this.#lastOnlinePublished;
    const prevPid = this.#sidecarPid;
    const prevAgentApi = this.#agentapiAvailable;
    const prevProject = this.#projectId;

    this.#lastSidecarSeenAt = Date.now();
    this.#sidecarPid = typeof body.pid === "number" && Number.isSafeInteger(body.pid) && body.pid > 0
      ? body.pid
      : undefined;
    this.#agentapiAvailable = body.agentapiAvailable === true;
    this.#agentapiPath = typeof body.agentapiPath === "string" && body.agentapiPath.trim()
      ? body.agentapiPath.trim()
      : undefined;
    this.#projectId = typeof body.projectId === "string" && body.projectId.trim()
      ? body.projectId.trim()
      : undefined;
    this.#lastOnlinePublished = true;

    if (this.#staleTimer) clearTimeout(this.#staleTimer);
    this.#staleTimer = setTimeout(() => {
      this.#staleTimer = undefined;
      if (this.#lastOnlinePublished && !this.sidecarPresence().online) {
        this.#lastOnlinePublished = false;
        this.#options.onSidecarStatusChange?.(this.sidecarPresence());
      }
    }, this.#sidecarStaleMs + 250);
    this.#staleTimer.unref?.();

    if (
      !prevOnline ||
      prevPid !== this.#sidecarPid ||
      prevAgentApi !== this.#agentapiAvailable ||
      prevProject !== this.#projectId
    ) {
      this.#options.onSidecarStatusChange?.(this.sidecarPresence());
    }
  }

  async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.#stopping) {
      this.#sendJson(res, 503, { error: "stopping" });
      return;
    }
    if (req.method !== "POST") {
      this.#sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    if (!this.#authorize(req)) {
      this.#sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await this.#readJsonBody(req);
    } catch (error) {
      const code = error instanceof Error && error.message === "payload_too_large" ? 413 : 400;
      this.#sendJson(res, code, { error: "bad_request" });
      return;
    }

    const pathname = (req.url ?? "").split("?", 1)[0];
    if (pathname === "/v1/sidecar/heartbeat") {
      this.#noteSidecarHeartbeat(body);
      this.#sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/v1/sidecar/poll") {
      const expectedVer = this.#options.expectedBridgeVersion;
      const reportedVer = typeof body.bridgeVersion === "number" ? body.bridgeVersion : undefined;
      if (expectedVer !== undefined && reportedVer !== expectedVer) {
        const legacyPid = typeof body.pid === "number" && Number.isSafeInteger(body.pid) && body.pid > 0 ? body.pid : undefined;
        this.#sendJson(res, 200, { restart: true, commands: [] });
        if (reportedVer === undefined && legacyPid !== undefined && legacyPid !== process.pid && !this.#restartedLegacyPids.has(legacyPid)) {
          this.#restartedLegacyPids.add(legacyPid);
          setTimeout(() => {
            try {
              process.kill(legacyPid, "SIGTERM");
            } catch {
              // Ignore if already exited.
            }
          }, 80).unref?.();
        }
        return;
      }
      this.#noteSidecarHeartbeat(body);
      if (this.#commandQueue.length > 0) {
        const next = this.#commandQueue.shift()!;
        this.#sendJson(res, 200, { commands: [next] });
        return;
      }
      const requestedWait = typeof body.waitMs === "number" && Number.isFinite(body.waitMs)
        ? Math.max(0, Math.min(MAX_LONG_POLL_MS, Math.floor(body.waitMs)))
        : MAX_LONG_POLL_MS;
      if (requestedWait === 0) {
        this.#sendJson(res, 200, { commands: [] });
        return;
      }
      await new Promise<void>(resolveWait => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(poller.timer);
          this.#waitingPollers.delete(poller);
          res.off("close", finish);
          resolveWait();
        };
        const poller: WaitingPoller = {
          wake: finish,
          timer: setTimeout(finish, requestedWait),
        };
        poller.timer.unref?.();
        this.#waitingPollers.add(poller);
        res.once("close", finish);
      });
      if (res.writableEnded || res.destroyed) return;
      const next = this.#commandQueue.shift();
      this.#sendJson(res, 200, { commands: next ? [next] : [] });
      return;
    }

    if (pathname === "/v1/sidecar/result") {
      this.#noteSidecarHeartbeat({
        pid: this.#sidecarPid,
        agentapiAvailable: this.#agentapiAvailable,
        agentapiPath: this.#agentapiPath,
        projectId: this.#projectId,
      });
      const id = typeof body.id === "string" ? body.id : "";
      const pending = id ? this.#inFlightCommands.get(id) : undefined;
      if (pending) {
        this.#inFlightCommands.delete(id);
        clearTimeout(pending.timer);
        pending.cleanupAbort?.();
        pending.resolve({
          id,
          ok: body.ok === true,
          exitCode: typeof body.exitCode === "number" && Number.isFinite(body.exitCode) ? body.exitCode : (body.ok === true ? 0 : 1),
          stdout: typeof body.stdout === "string" ? body.stdout : "",
          stderr: typeof body.stderr === "string" ? body.stderr : "",
        });
      }
      this.#sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/v1/hook") {
      const eventName = typeof body.hookEventName === "string" ? body.hookEventName : undefined;
      if (!this.#options.onHook) {
        this.#sendJson(res, 200, defaultHookOutput(eventName));
        return;
      }
      const abort = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) abort.abort();
      };
      res.once("close", onClose);
      try {
        const hookInput: AgyHookInput = {
          ...(eventName ? { hookEventName: eventName } : {}),
          ...(typeof body.conversationId === "string" ? { conversationId: body.conversationId } : {}),
          ...(typeof body.rootConversationId === "string" ? { rootConversationId: body.rootConversationId } : {}),
          ...(typeof body.source === "string" ? { source: body.source } : {}),
          ...(typeof body.hookCallerPid === "number" && Number.isFinite(body.hookCallerPid) && body.hookCallerPid > 0
            ? { hookCallerPid: Math.floor(body.hookCallerPid) }
            : {}),
          ...(Array.isArray(body.workspacePaths)
            ? { workspacePaths: body.workspacePaths.filter((p): p is string => typeof p === "string") }
            : {}),
          ...(typeof body.transcriptPath === "string" ? { transcriptPath: body.transcriptPath } : {}),
          ...(typeof body.artifactDirectoryPath === "string" ? { artifactDirectoryPath: body.artifactDirectoryPath } : {}),
          ...(typeof body.modelName === "string" ? { modelName: body.modelName } : {}),
          ...(typeof body.lastUserInput === "string" ? { lastUserInput: body.lastUserInput } : {}),
          ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
          ...(typeof body.invocationNum === "number" && Number.isFinite(body.invocationNum) && body.invocationNum >= 0
            ? { invocationNum: Math.floor(body.invocationNum) }
            : {}),
          ...(typeof body.stepIdx === "number" && Number.isFinite(body.stepIdx) ? { stepIdx: body.stepIdx } : {}),
          ...(isObject(body.toolCall)
            ? {
                toolCall: {
                  ...(typeof body.toolCall.id === "string" ? { id: body.toolCall.id } : {}),
                  ...(typeof body.toolCall.name === "string" ? { name: body.toolCall.name } : {}),
                  args: body.toolCall.args,
                },
              }
            : {}),
          ...(body.toolResult !== undefined ? { toolResult: body.toolResult } : {}),
          ...(typeof body.executionNum === "number" && Number.isFinite(body.executionNum) ? { executionNum: body.executionNum } : {}),
          ...(typeof body.terminationReason === "string" ? { terminationReason: body.terminationReason } : {}),
          ...(body.error !== undefined ? { error: body.error } : {}),
          ...(typeof body.fullyIdle === "boolean" ? { fullyIdle: body.fullyIdle } : {}),
          ...(typeof body.continuationActive === "boolean" ? { continuationActive: body.continuationActive } : {}),
        };
        const output = await this.#options.onHook(hookInput, abort.signal);
        this.#sendJson(res, 200, isObject(output) ? output : defaultHookOutput(eventName));
      } catch (error) {
        this.#options.log?.(`Antigravity Desktop Hook 处理异常: ${error instanceof Error ? error.message : String(error)}`);
        this.#sendJson(res, 200, defaultHookOutput(eventName));
      } finally {
        res.off("close", onClose);
      }
      return;
    }

    this.#sendJson(res, 404, { error: "not_found" });
  }
}
