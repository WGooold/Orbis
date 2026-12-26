import {
  decodeJson,
  downgradeMessageForLegacy,
  LEGACY_DISPLAY_PROJECTION_VERSION,
  PROTOCOL_VERSION,
  PROTOCOL_VERSION_ERROR_CODE,
  RelayToRuntimeMessageSchema,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeMetadata,
} from "@orbis/protocol";
import type { RuntimeBridgeTransport } from "@orbis/runtime-bridge";
import WebSocket from "ws";

import { safeValue } from "./safe-value.js";

export type RelayRuntimeConnectionState = "connecting" | "connected" | "reconnecting" | "error" | "closed";

export interface RelayRuntimeTransportOptions {
  relayUrl: string;
  credential: string;
  /** 端点路径。默认是 Relay 的 runtime 端点；loopback 传 `LOOPBACK_PATH`。 */
  path?: string;
  /**
   * 每次（重）连接前重新解析端点；返回 `undefined` 表示「没有新信息，按现状连」。
   *
   * loopback 用它重读发现文件：Host 重启会换一个随机端口，只认构造时那一个地址的话，
   * 还活着的 Pi 会永远重连一个死端口——进程在跑，Host 却再也发现不了它。
   */
  resolveEndpoint?: () => Promise<{ relayUrl: string; credential: string } | undefined>;
  reconnect?: boolean;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  heartbeatIntervalMs?: number;
  /**
   * 连接建立起（或尝试建立起）之后，多久没收到 `runtime.ready` 就判定对面不说话。
   *
   * 没有这个上限时，「对面收到了但保持沉默」的表现是 TUI 永远停在 connecting：socket 开着、
   * 没有错误、也不重连。旧 Host 对着它不认识的帧只静默丢弃，就是靠这个口卡住的。
   */
  readyTimeoutMs?: number;
  onConnectionStateChange?: (state: RelayRuntimeConnectionState) => void;
  /**
   * socket 还没写出去的字节上限（ADR-0035 §9）。
   *
   * 对端一旦读得慢（Host 正在做整段历史的 JSON.stringify / clone，或者被一个 sync 卡住），
   * `ws` 会把后续帧排进内存。这里没有上限时表现就是：heap 不动、CPU 个位数、RSS 按几十 MB/s
   * 一路涨到 OOM。超过水位就直接丢帧，并在排空后用新 epoch 重新建立基线——断掉的 seq 链
   * 本来就会让 Host 要求恢复，重发基线是它已有的路径。
   */
  maxBufferedBytes?: number;
  /** 排空到这个字节数以下才算恢复，避免在阈值附近来回抖。 */
  bufferedLowWaterBytes?: number;
  /** 第一次因为积压丢帧时调用一次（扩展据此标记「需要重建基线」）。 */
  onOverflow?: () => void;
  /** 积压排空后调用一次；扩展此时重发基线。 */
  onDrained?: () => void;
}

const DEFAULT_RUNTIME_PATH = "/v1/runtime";

function isLoopbackWsUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return false;
  const host = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  if (!host.startsWith("127.")) return false;
  const parts = host.split(".");
  return parts.length === 4 && parts.every(part => /^\d{1,3}$/u.test(part) && Number(part) <= 255);
}
/** 8MB 的队列上限：正常 loopback 上一帧只有几十 KB 到几百 KB，撞到它说明对端停止读取。 */
const DEFAULT_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const DEFAULT_BUFFERED_LOW_WATER_BYTES = 2 * 1024 * 1024;
const DRAIN_POLL_MS = 500;

const RUNTIME_SEQUENCE_STORE = Symbol.for("@orbis/runtime-sequences");

type RuntimeSequenceScope = { [key: symbol]: unknown };

const nextRuntimeSequence = (runtimeId: string): number => {
  const scope = globalThis as RuntimeSequenceScope;
  const sequences = scope[RUNTIME_SEQUENCE_STORE] instanceof Map
    ? scope[RUNTIME_SEQUENCE_STORE] as Map<string, number>
    : new Map<string, number>();
  scope[RUNTIME_SEQUENCE_STORE] = sequences;
  // Start above any sequence emitted by pre-upgrade transports, which used small
  // connection-local counters. This lets the first /reload adopt process-wide
  // sequencing without requiring the Pi process to restart once.
  const previous = sequences.get(runtimeId);
  const next = previous === undefined ? Date.now() : previous + 1;
  sequences.set(runtimeId, next);
  return next;
};

type Handlers = {
  connected: () => void;
  disconnected?: () => void;
  resync: (reason: string) => void;
  command: (commandId: string, runtimeId: string, command: RuntimeCommand) => void;
  error?: (message: string, recoverable: boolean) => void;
};

/** Outbound-only WebSocket adapter. Incremental events are dropped while offline; a reconnect snapshot repairs state. */
export class RelayRuntimeTransport implements RuntimeBridgeTransport {
  readonly #options: RelayRuntimeTransportOptions;
  #metadata: RuntimeMetadata | undefined;
  #handlers: Handlers | undefined;
  #socket: WebSocket | undefined;
  #ready = false;
  #sessionTurnOutcome = false;
  #runtimeModelState = false;
  #messageRender = false;
  #closed = false;
  #reconnectDelayMs: number;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #readyTimer: ReturnType<typeof setTimeout> | undefined;
  #connecting = false;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #awaitingPong = false;
  #hasConnected = false;
  #overflowed = false;
  #drainTimer: ReturnType<typeof setInterval> | undefined;
  #lastRecoverableProtocolError: string | undefined;

  constructor(options: RelayRuntimeTransportOptions) {
    this.#options = options;
    this.#reconnectDelayMs = options.initialReconnectDelayMs ?? 500;
  }

  async start(metadata: RuntimeMetadata, handlers: Handlers): Promise<void> {
    if (this.#socket || this.#closed) return;
    this.#metadata = metadata;
    this.#handlers = handlers;
    void this.#connect();
  }

  publish(event: RuntimeEvent): void {
    if (event.type === "runtime.status" && this.#metadata) {
      this.#metadata = { ...this.#metadata, status: event.status };
    }
    if (event.type === "runtime.metadata") {
      // Keep the latest metadata for the next authenticate.
      this.#metadata = event.metadata;
    }
    if (!this.#ready || !this.#socket || this.#socket.readyState !== WebSocket.OPEN || !this.#metadata) return;
    const max = this.#options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
    if (this.#overflowed || this.#socket.bufferedAmount > max) {
      if (!this.#overflowed) {
        this.#overflowed = true;
        this.#startDrainWatch();
        this.#handlers?.error?.(`outbound backlog ${this.#socket.bufferedAmount} bytes; dropping events until it drains`, true);
        this.#options.onOverflow?.();
      }
      return;
    }
    const sequence = nextRuntimeSequence(this.#metadata.runtimeId);
    try {
      // Old Host source schemas reject unknown live-turn keys. Project only this protocol field;
      // user entries, message content and tool payloads may also contain a key named outcome.
      let projected = event;
      if (event.type === "runtime.metadata") {
        projected = { ...event, metadata: this.#metadataForPeer(event.metadata) };
      }
      if (!this.#sessionTurnOutcome && (event.type === "session.patch" || event.type === "session.snapshot") &&
          event.live?.turn?.outcome !== undefined) {
        const turn = { ...event.live.turn };
        delete turn.outcome;
        projected = { ...event, live: { ...event.live, turn } };
      }
      const safeEvent = safeValue(this.#messageRender ? projected : legacyDisplayEvent(projected));
      this.#socket.send(JSON.stringify({
        type: "runtime.event",
        protocolVersion: PROTOCOL_VERSION,
        runtimeId: this.#metadata.runtimeId,
        sequence,
        event: safeEvent,
      }));
    } catch (error) {
      this.#handlers?.error?.(error instanceof Error ? error.message : "Unable to serialize runtime event", true);
    }
  }

  #metadataForPeer(metadata: RuntimeMetadata): RuntimeMetadata {
    if (this.#runtimeModelState) return metadata;
    // Released Hosts parse metadata strictly, including the registration frame.
    // Retain complete local facts so a later supporting connection can receive them.
    const projected = { ...metadata };
    delete projected.currentTurnConfiguration;
    delete projected.currentTurnConfigurationSupported;
    delete projected.modelSelection;
    return projected;
  }

  close(): void {
    this.#closed = true;
    this.#ready = false;
    this.#sessionTurnOutcome = false;
    this.#runtimeModelState = false;
    this.#messageRender = false;
    this.#options.onConnectionStateChange?.("closed");
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.#stopReadyTimer();
    this.#stopHeartbeat();
    this.#stopDrainWatch();
    this.#overflowed = false;
    this.#socket?.close(1000, "runtime shutdown");
    this.#socket = undefined;
  }

  #startDrainWatch(): void {
    if (this.#drainTimer !== undefined) return;
    const low = this.#options.bufferedLowWaterBytes ?? DEFAULT_BUFFERED_LOW_WATER_BYTES;
    this.#drainTimer = setInterval(() => {
      const socket = this.#socket;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > low) return;
      this.#stopDrainWatch();
      this.#overflowed = false;
      this.#options.onDrained?.();
    }, DRAIN_POLL_MS);
    this.#drainTimer.unref?.();
  }

  #stopDrainWatch(): void {
    if (this.#drainTimer !== undefined) clearInterval(this.#drainTimer);
    this.#drainTimer = undefined;
  }

  async #connect(): Promise<void> {
    if (this.#closed || !this.#metadata || !this.#handlers) return;
    // 端点解析是异步的：两次重连可能叠在一起，这里挡掉第二个。
    if (this.#connecting || this.#socket !== undefined) return;
    this.#connecting = true;
    let relayUrl = this.#options.relayUrl;
    let credential = this.#options.credential;
    try {
      const resolved = await this.#options.resolveEndpoint?.();
      if (resolved !== undefined) {
        relayUrl = resolved.relayUrl;
        credential = resolved.credential;
      }
    } catch {
      // 读不到新端点不是错误：按构造时的端点继续重试，等下一次机会。
    } finally {
      this.#connecting = false;
    }
    if (this.#closed || this.#socket !== undefined || !this.#metadata || !this.#handlers) return;
    this.#options.onConnectionStateChange?.(this.#hasConnected ? "reconnecting" : "connecting");
    const targetUrl = `${relayUrl.replace(/\/$/, "")}${this.#options.path ?? DEFAULT_RUNTIME_PATH}`;
    const loopbackHeaders: Record<string, string> = { "X-Orbis-Process-Fold": "1" };
    if (typeof process?.pid === "number" && process.pid > 0) {
      loopbackHeaders["X-Orbis-Client-Pid"] = String(process.pid);
    }
    const socket = isLoopbackWsUrl(targetUrl)
      ? new WebSocket(targetUrl, { headers: loopbackHeaders })
      : new WebSocket(targetUrl);
    this.#socket = socket;
    this.#sessionTurnOutcome = false;
    this.#runtimeModelState = false;
    this.#messageRender = false;
    let advertisedSessionTurnOutcome = false;
    this.#startReadyTimer(socket);

    socket.on("upgrade", response => {
      if (this.#socket !== socket) return;
      advertisedSessionTurnOutcome = response.headers["x-orbis-session-turn-outcome"] === "1";
      // Registration itself contains metadata, so project it before runtime.ready.
      // This capability only selects wire fields; authenticated readiness still gates events.
      this.#runtimeModelState = response.headers["x-orbis-runtime-model-state"] === "1";
      this.#messageRender = response.headers["x-orbis-message-render"] === "1";
    });

    socket.on("open", () => {
      if (this.#socket !== socket || !this.#metadata) return;
      this.#startHeartbeat(socket);
      socket.send(JSON.stringify({
        type: "runtime.authenticate",
        protocolVersion: PROTOCOL_VERSION,
        credential,
        // 必填（ADR-0009）：Pi 扩展是 agent，网关（Host）自己声明 host。
        role: "agent",
        runtime: this.#metadataForPeer(this.#metadata),
      }));
    });

    socket.on("message", (raw) => {
      if (this.#socket !== socket) return;
      let parsed: ReturnType<typeof RelayToRuntimeMessageSchema.safeParse>;
      try {
        parsed = RelayToRuntimeMessageSchema.safeParse(decodeJson(raw));
      } catch {
        this.#handlers?.error?.("Relay returned invalid JSON", true);
        return;
      }
      if (!parsed.success) {
        this.#handlers?.error?.("Relay returned an invalid protocol message", true);
        return;
      }
      const message = parsed.data;
      if (message.type === "runtime.ready") {
        if (message.runtimeId !== this.#metadata?.runtimeId) {
          this.#stopWithError(socket, "Relay returned a runtime identity mismatch");
          return;
        }
        this.#lastRecoverableProtocolError = undefined;
        this.#sessionTurnOutcome = advertisedSessionTurnOutcome;
        this.#ready = true;
        this.#hasConnected = true;
        this.#stopReadyTimer();
        this.#reconnectDelayMs = this.#options.initialReconnectDelayMs ?? 500;
        this.#options.onConnectionStateChange?.("connected");
        this.#handlers?.connected();
      } else if (message.type === "runtime.resync") {
        if (message.runtimeId === this.#metadata?.runtimeId) this.#handlers?.resync(message.reason);
      } else if (message.type === "runtime.command") {
        // 本机 Host 经 loopback 投来的命令（中继不再代传命令，见 protocol 里的注释）。
        this.#handlers?.command(message.commandId, message.runtimeId, message.command);
      } else if (message.type === "protocol.error") {
        // 版本不匹配和 token 不匹配一样是**终态**：本进程的协议版本不会自己变，重连只换来同一句拒绝。
        const terminal = message.code === "unauthorized"
          || message.code === "runtime_mismatch"
          || message.code === PROTOCOL_VERSION_ERROR_CODE;
        if (terminal) {
          this.#stopWithError(socket, message.message);
        } else {
          // Relay may repeat the same recoverable protocol error while a client
          // retries a rejected payload. One terminal error event is enough for
          // the mobile UI; a new connection resets this suppression.
          if (this.#lastRecoverableProtocolError !== message.message) {
            this.#lastRecoverableProtocolError = message.message;
            this.#handlers?.error?.(message.message, true);
          }
        }
      }
    });

    socket.on("pong", () => {
      if (this.#socket === socket) this.#awaitingPong = false;
    });

    socket.on("close", () => {
      if (this.#socket !== socket) return;
      this.#stopHeartbeat();
      this.#stopReadyTimer();
      this.#socket = undefined;
      this.#ready = false;
      this.#sessionTurnOutcome = false;
      this.#runtimeModelState = false;
    this.#messageRender = false;
      this.#handlers?.disconnected?.();
      if (!this.#closed) this.#options.onConnectionStateChange?.("reconnecting");
      this.#scheduleReconnect();
    });

    socket.on("error", (error) => {
      this.#handlers?.error?.(error.message || "Relay transport error", true);
      // close drives reconnect; transport errors must not terminate the Pi process.
    });
  }

  #startHeartbeat(socket: WebSocket): void {
    this.#stopHeartbeat();
    const heartbeatIntervalMs = this.#options.heartbeatIntervalMs ?? 30_000;
    this.#heartbeatTimer = setInterval(() => {
      if (this.#socket !== socket || socket.readyState !== WebSocket.OPEN) return;
      if (this.#awaitingPong) {
        socket.terminate();
        return;
      }
      this.#awaitingPong = true;
      socket.ping();
    }, heartbeatIntervalMs);
    this.#heartbeatTimer.unref?.();
  }

  #stopHeartbeat(): void {
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = undefined;
    this.#awaitingPong = false;
  }

  #startReadyTimer(socket: WebSocket): void {
    this.#stopReadyTimer();
    const readyTimeoutMs = this.#options.readyTimeoutMs ?? 15_000;
    this.#readyTimer = setTimeout(() => {
      if (this.#socket !== socket || this.#ready) return;
      // 对面收到了却没回 runtime.ready：报一次可恢复错误并断开，让重连与日志把它暴露出来。
      this.#handlers?.error?.(`对面 ${readyTimeoutMs}ms 内没有确认 runtime.ready`, true);
      socket.terminate();
    }, readyTimeoutMs);
    this.#readyTimer.unref?.();
  }

  #stopReadyTimer(): void {
    if (this.#readyTimer) clearTimeout(this.#readyTimer);
    this.#readyTimer = undefined;
  }

  #stopWithError(socket: WebSocket, message: string): void {
    if (this.#socket !== socket) return;
    this.#stopHeartbeat();
    this.#stopReadyTimer();
    this.#ready = false;
    this.#closed = true;
    this.#options.onConnectionStateChange?.("error");
    this.#handlers?.error?.(message, false);
    socket.close(1008, message);
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#options.reconnect === false || this.#reconnectTimer) return;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      void this.#connect();
    }, this.#reconnectDelayMs);
    this.#reconnectTimer.unref?.();
    this.#reconnectDelayMs = Math.min(
      this.#reconnectDelayMs * 2,
      this.#options.maxReconnectDelayMs ?? 30_000,
    );
  }
}

/** A released Host still parses every embedded live/display ChatMessage strictly. */
function legacyDisplayEvent(event: RuntimeEvent): RuntimeEvent {
  if (event.type === "message.started" || event.type === "message.finished") {
    const message = downgradeMessageForLegacy(event.message);
    return message === event.message ? event : { ...event, message };
  }
  if (event.type !== "session.snapshot" && event.type !== "session.patch") return event;
  const display = event.display && { ...event.display,
    projectionVersion: LEGACY_DISPLAY_PROJECTION_VERSION,
    entries: event.display.entries.map(row => row.message ? { ...row, message: downgradeMessageForLegacy(row.message) } : row),
  };
  const live = event.live && { ...event.live, messages: event.live.messages.map(row => ({ ...row, message: downgradeMessageForLegacy(row.message) })) };
  return { ...event, ...(display ? { display } : {}), ...(live ? { live } : {}) };
}
