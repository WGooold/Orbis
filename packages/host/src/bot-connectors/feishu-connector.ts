import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import WebSocket, { type RawData } from "ws";
import type { BotConnectorId, BotFeishuConnectorConfig } from "@orbis/protocol";
import {
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  Pbbp2FragmentAssembler,
  decodePbbp2Frame,
  encodePbbp2Frame,
  getPbbp2Header,
  setPbbp2Header,
  type Pbbp2Frame,
} from "./feishu-pbbp2.js";
import type {
  BotConnectorAdapter,
  BotConnectorAdapterCallbacks,
  BotConnectorHealthState,
  BotConnectorInboundAttachment,
  BotConnectorOutboundAttachment,
  BotConnectorOutboundMessage,
  BotConnectorProbeResult,
  BotConnectorReplyToken,
  PersistedBotConnectorRecord,
  StoredConnectorSecrets,
} from "./types.js";

const DEFAULT_PING_INTERVAL_MS = 120_000;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

export interface FeishuConnectorDeps {
  fetchImpl?: typeof fetch;
  wsFactory?: (url: string) => WebSocket;
  reconnectBaseMs?: number;
}

interface CachedAccessToken {
  token: string;
  expiresAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function rawDataToBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

function stripFeishuMentionPlaceholders(text: string): string {
  return text
    .replace(/@_user_\d+/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^ +| +$/gm, "")
    .trim();
}

function extractPostText(contentObj: Record<string, unknown>): string {
  let blockRoot: Record<string, unknown> | undefined = contentObj;
  if (!Array.isArray(blockRoot.content)) {
    for (const val of Object.values(contentObj)) {
      if (isRecord(val) && Array.isArray(val.content)) {
        blockRoot = val;
        break;
      }
    }
  }
  if (!blockRoot) return "";
  const lines: string[] = [];
  const title = asString(blockRoot.title).trim();
  if (title) lines.push(title);
  const paragraphs = Array.isArray(blockRoot.content) ? blockRoot.content : [];
  for (const para of paragraphs) {
    if (!Array.isArray(para)) continue;
    let line = "";
    for (const node of para) {
      if (!isRecord(node)) continue;
      const tag = asString(node.tag);
      if (tag === "text" || tag === "md" || tag === "a") {
        line += asString(node.text);
      }
    }
    const cleaned = stripFeishuMentionPlaceholders(line);
    if (cleaned) lines.push(cleaned);
  }
  return lines.join("\n").trim();
}

function isImageAttachment(att: BotConnectorOutboundAttachment): boolean {
  if (att.mimeType && att.mimeType.toLowerCase().startsWith("image/")) {
    return true;
  }
  return /\.(png|jpe?g|gif|webp|bmp|tiff)$/i.test(att.filename);
}

export class FeishuConnectorAdapter implements BotConnectorAdapter {
  readonly id: BotConnectorId;
  readonly kind = "feishu" as const;

  readonly #record: PersistedBotConnectorRecord;
  readonly #config: BotFeishuConnectorConfig;
  readonly #secrets: StoredConnectorSecrets;
  readonly #callbacks: BotConnectorAdapterCallbacks;
  readonly #fetchImpl: typeof fetch;
  readonly #wsFactory: (url: string) => WebSocket;
  readonly #reconnectBaseMs: number;
  readonly #baseUrl: string;
  readonly #assembler = new Pbbp2FragmentAssembler();

  #health: BotConnectorHealthState;
  #cachedToken: CachedAccessToken | null = null;
  #tokenPromise: Promise<string> | null = null;
  #ws: WebSocket | null = null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #runAbort: AbortController | null = null;
  #pingIntervalMs = DEFAULT_PING_INTERVAL_MS;
  #reconnectBaseOverrideMs: number | null = null;
  #reconnectAttempt = 0;
  #serviceId = 0;
  #seqCounter = 1n;
  #started = false;
  #stopping = false;

  constructor(
    record: PersistedBotConnectorRecord,
    secrets: StoredConnectorSecrets,
    callbacks: BotConnectorAdapterCallbacks,
    deps?: FeishuConnectorDeps,
  ) {
    if (record.config.kind !== "feishu") {
      throw new Error(`FeishuConnectorAdapter expected config.kind="feishu", got "${record.config.kind}"`);
    }
    this.id = record.id;
    this.#record = record;
    this.#config = record.config;
    this.#secrets = secrets;
    this.#callbacks = callbacks;
    this.#fetchImpl = deps?.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#wsFactory = deps?.wsFactory ?? ((url: string) => new WebSocket(url));
    this.#reconnectBaseMs = deps?.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.#baseUrl = this.#resolveBaseUrl();
    this.#health = {
      status: record.enabled ? "idle" : "disabled",
      statusMessage: null,
      lastConnectedAt: null,
      lastEventAt: null,
    };
  }

  getHealth(): BotConnectorHealthState {
    return { ...this.#health };
  }

  async probe(signal?: AbortSignal): Promise<BotConnectorProbeResult> {
    const startedAt = Date.now();
    const appSecret = this.#secrets.appSecret?.trim();
    if (!appSecret) {
      return {
        ok: false,
        latencyMs: 0,
        detail: "Missing Feishu appSecret",
      };
    }

    try {
      const res = await this.#fetchImpl(
        `${this.#baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            app_id: this.#config.appId,
            app_secret: appSecret,
          }),
          ...(signal ? { signal } : {}),
        },
      );
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const raw = (await res.json().catch(() => ({}))) as unknown;
      const body = asRecord(raw) ?? {};
      const code = typeof body.code === "number" ? body.code : -1;
      const token = asString(body.tenant_access_token);
      if (res.ok && code === 0 && token.length > 0) {
        const expireSec = typeof body.expire === "number" ? body.expire : 7200;
        this.#cachedToken = {
          token,
          expiresAt: Date.now() + Math.max(expireSec - 180, 60) * 1000,
        };
        return {
          ok: true,
          latencyMs,
          detail: "Feishu tenant_access_token verified",
        };
      }
      const msg = asString(body.msg) || `HTTP ${res.status} (code=${code})`;
      return {
        ok: false,
        latencyMs,
        detail: `Feishu auth failed: ${msg}`.slice(0, 512),
      };
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        latencyMs,
        detail: `Feishu probe error: ${msg}`.slice(0, 512),
      };
    }
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.#started && this.#ws && this.#ws.readyState === WebSocket.OPEN) {
      return;
    }
    this.#runAbort?.abort();
    const runAbort = new AbortController();
    this.#runAbort = runAbort;
    if (signal) {
      if (signal.aborted) {
        runAbort.abort();
      } else {
        signal.addEventListener("abort", () => runAbort.abort(), { once: true });
      }
    }
    this.#stopping = false;
    this.#started = true;
    this.#clearTimers();
    this.#updateHealth({ status: "connecting", statusMessage: null });

    try {
      await this.#connectOnce(runAbort.signal);
    } catch (err) {
      if (this.#runAbort === runAbort) {
        this.#started = false;
      }
      if (!this.#stopping) {
        const message = err instanceof Error ? err.message : String(err);
        this.#updateHealth({
          status: "error",
          statusMessage: message.slice(0, 512),
        });
      }
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#started = false;
    this.#runAbort?.abort();
    this.#runAbort = null;
    this.#clearTimers();
    this.#assembler.clear();

    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      await new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          resolve();
        }, 1_500);
        ws.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          ws.close(1000, "orbis_stop");
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }

    this.#updateHealth({
      status: this.#record.enabled ? "idle" : "disabled",
      statusMessage: null,
    });
  }

  async sendMessage(
    msg: BotConnectorOutboundMessage,
    signal?: AbortSignal,
  ): Promise<{ messageId?: string }> {
    const token = await this.#getTenantAccessToken(signal);
    let lastMessageId: string | undefined;

    if (msg.card) {
      const elements: Record<string, unknown>[] = [
        {
          tag: "markdown",
          content: msg.card.body || msg.text,
        },
      ];
      if (msg.card.buttons && msg.card.buttons.length > 0) {
        elements.push({
          tag: "action",
          actions: msg.card.buttons.map((btn) => ({
            tag: "button",
            text: { tag: "plain_text", content: btn.label },
            type:
              btn.tone === "primary"
                ? "primary"
                : btn.tone === "danger"
                  ? "danger"
                  : "default",
            value: {
              taskId: msg.card!.taskId,
              actionKey: btn.id,
              buttonId: btn.id,
            },
          })),
        });
      }
      const cardPayload = {
        config: { wide_screen_mode: true },
        header: {
          title: {
            tag: "plain_text",
            content: msg.card.title,
          },
        },
        elements,
      };
      lastMessageId = await this.#postImMessage(
        msg,
        "interactive",
        JSON.stringify(cardPayload),
        token,
        signal,
      );
    } else if (msg.text.length > 0 || !msg.attachments || msg.attachments.length === 0) {
      if (msg.markdown) {
        const postPayload = {
          zh_cn: {
            title: "",
            content: [[{ tag: "md", text: msg.text }]],
          },
        };
        lastMessageId = await this.#postImMessage(
          msg,
          "post",
          JSON.stringify(postPayload),
          token,
          signal,
        );
      } else {
        lastMessageId = await this.#postImMessage(
          msg,
          "text",
          JSON.stringify({ text: msg.text }),
          token,
          signal,
        );
      }
    }

    if (msg.attachments && msg.attachments.length > 0) {
      for (const att of msg.attachments) {
        const buf = await this.#resolveAttachmentBuffer(att);
        if (isImageAttachment(att)) {
          const imageKey = await this.#uploadImage(buf, att, token, signal);
          lastMessageId = await this.#postImMessage(
            msg,
            "image",
            JSON.stringify({ image_key: imageKey }),
            token,
            signal,
          );
        } else {
          const fileKey = await this.#uploadFile(buf, att, token, signal);
          lastMessageId = await this.#postImMessage(
            msg,
            "file",
            JSON.stringify({ file_key: fileKey }),
            token,
            signal,
          );
        }
      }
    }

    return {
      ...(lastMessageId !== undefined ? { messageId: lastMessageId } : {}),
    };
  }

  async readFeishuDocument(
    documentId: string,
    signal?: AbortSignal,
  ): Promise<{ title?: string; content: string }> {
    const token = await this.#getTenantAccessToken(signal);
    const res = await this.#fetchImpl(
      `${this.#baseUrl}/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/raw_content`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
        },
        ...(signal ? { signal } : {}),
      },
    );
    const raw = (await res.json().catch(() => ({}))) as unknown;
    const body = asRecord(raw) ?? {};
    const code = typeof body.code === "number" ? body.code : -1;
    if (!res.ok || code !== 0) {
      throw new Error(
        `Feishu readFeishuDocument failed: ${asString(body.msg) || `HTTP ${res.status} (code=${code})`}`,
      );
    }
    const data = asRecord(body.data);
    return {
      content: asString(data?.content),
    };
  }

  #resolveBaseUrl(): string {
    const override = this.#config.apiBaseUrl?.trim();
    if (override) {
      return override.replace(/\/+$/, "");
    }
    return this.#config.domain === "lark"
      ? "https://open.larksuite.com"
      : "https://open.feishu.cn";
  }

  #updateHealth(patch: Partial<BotConnectorHealthState>): void {
    this.#health = {
      ...this.#health,
      ...patch,
    };
    this.#callbacks.onHealthChange({ ...this.#health });
  }

  #touchEventAt(ts: number = Date.now()): void {
    this.#health = {
      ...this.#health,
      lastEventAt: ts,
    };
    this.#callbacks.onHealthChange({ ...this.#health });
  }

  #nextSeqId(): bigint {
    const current = this.#seqCounter;
    this.#seqCounter += 1n;
    return current;
  }

  #clearTimers(): void {
    if (this.#pingTimer) {
      clearInterval(this.#pingTimer);
      this.#pingTimer = null;
    }
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  async #getTenantAccessToken(signal?: AbortSignal): Promise<string> {
    if (this.#cachedToken && this.#cachedToken.expiresAt > Date.now()) {
      return this.#cachedToken.token;
    }
    if (this.#tokenPromise) {
      return this.#tokenPromise;
    }
    const appSecret = this.#secrets.appSecret?.trim();
    if (!appSecret) {
      throw new Error("Feishu appSecret is not configured");
    }

    const promise = (async () => {
      const res = await this.#fetchImpl(
        `${this.#baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            app_id: this.#config.appId,
            app_secret: appSecret,
          }),
          ...(signal ? { signal } : {}),
        },
      );
      const raw = (await res.json().catch(() => ({}))) as unknown;
      const body = asRecord(raw) ?? {};
      const code = typeof body.code === "number" ? body.code : -1;
      const token = asString(body.tenant_access_token);
      if (!res.ok || code !== 0 || !token) {
        throw new Error(
          `Feishu tenant_access_token failed: ${asString(body.msg) || `HTTP ${res.status} (code=${code})`}`,
        );
      }
      const expireSec = typeof body.expire === "number" ? body.expire : 7200;
      this.#cachedToken = {
        token,
        expiresAt: Date.now() + Math.max(expireSec - 180, 60) * 1000,
      };
      return token;
    })();

    this.#tokenPromise = promise;
    try {
      return await promise;
    } finally {
      this.#tokenPromise = null;
    }
  }

  async #fetchWsEndpoint(signal?: AbortSignal): Promise<{
    wsUrl: string;
    serviceId: number;
    pingIntervalMs: number;
    reconnectIntervalMs: number | null;
  }> {
    const appSecret = this.#secrets.appSecret?.trim();
    if (!appSecret) {
      throw new Error("Feishu appSecret is not configured");
    }
    const res = await this.#fetchImpl(`${this.#baseUrl}/callback/ws/endpoint`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        locale: "zh",
      },
      body: JSON.stringify({
        AppID: this.#config.appId,
        AppSecret: appSecret,
      }),
      ...(signal ? { signal } : {}),
    });
    const raw = (await res.json().catch(() => ({}))) as unknown;
    const body = asRecord(raw) ?? {};
    const code = typeof body.code === "number" ? body.code : -1;
    const data = asRecord(body.data);
    const wsUrl = asString(data?.URL);
    if (!res.ok || code !== 0 || !wsUrl) {
      throw new Error(
        `Feishu /callback/ws/endpoint failed: ${asString(body.msg) || `HTTP ${res.status} (code=${code})`}`,
      );
    }

    let serviceId = 0;
    try {
      const parsed = new URL(wsUrl);
      const sid = parsed.searchParams.get("service_id");
      if (sid) {
        const n = Number.parseInt(sid, 10);
        if (Number.isFinite(n)) serviceId = n;
      }
    } catch {
      // ignore invalid URL parse here; wsFactory will surface if malformed
    }

    const clientConfig = asRecord(data?.ClientConfig);
    const pingSec =
      typeof clientConfig?.PingInterval === "number" && clientConfig.PingInterval > 0
        ? clientConfig.PingInterval
        : DEFAULT_PING_INTERVAL_MS / 1000;
    const reconnectSec =
      typeof clientConfig?.ReconnectInterval === "number" && clientConfig.ReconnectInterval > 0
        ? clientConfig.ReconnectInterval
        : null;

    return {
      wsUrl,
      serviceId,
      pingIntervalMs: Math.max(20, Math.round(pingSec * 1000)),
      reconnectIntervalMs: reconnectSec !== null ? Math.max(20, Math.round(reconnectSec * 1000)) : null,
    };
  }

  async #connectOnce(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new Error("Feishu start aborted");
    }

    const endpoint = await this.#fetchWsEndpoint(signal);
    if (this.#stopping || !this.#started || signal?.aborted) {
      throw new Error("Feishu start aborted");
    }
    this.#serviceId = endpoint.serviceId;
    this.#pingIntervalMs = endpoint.pingIntervalMs;
    this.#reconnectBaseOverrideMs = endpoint.reconnectIntervalMs;

    const ws = this.#wsFactory(endpoint.wsUrl);
    if (this.#stopping || !this.#started || signal?.aborted) {
      try {
        ws.close();
      } catch {
        // ignore
      }
      throw new Error("Feishu start aborted");
    }
    this.#ws = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error("Feishu WebSocket connection aborted"));
      };

      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.#stopping || !this.#started || signal?.aborted) {
          try {
            ws.close(1000, "orbis_stop");
          } catch {
            // ignore
          }
          reject(new Error("Feishu WebSocket connection aborted"));
          return;
        }
        this.#reconnectAttempt = 0;
        this.#updateHealth({
          status: "connected",
          statusMessage: null,
          lastConnectedAt: Date.now(),
        });
        this.#attachLiveListeners(ws);
        this.#restartPingLoop();
        resolve();
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onClose = (code: number, reasonBuf: Buffer) => {
        if (settled) return;
        settled = true;
        cleanup();
        const reason = reasonBuf.toString("utf8");
        reject(new Error(`Feishu WebSocket closed before open (${code}${reason ? `: ${reason}` : ""})`));
      };

      const cleanup = () => {
        ws.off("open", onOpen);
        ws.off("error", onError);
        ws.off("close", onClose);
        signal?.removeEventListener("abort", onAbort);
      };

      ws.on("open", onOpen);
      ws.on("error", onError);
      ws.on("close", onClose);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #attachLiveListeners(ws: WebSocket): void {
    ws.on("message", (raw: RawData) => {
      const buf = rawDataToBuffer(raw);
      this.#onBinaryFrame(ws, buf);
    });

    ws.on("error", (err: Error) => {
      if (this.#stopping || !this.#started) return;
      this.#updateHealth({
        status: "error",
        statusMessage: err.message.slice(0, 512),
      });
    });

    ws.on("close", () => {
      if (this.#ws === ws) {
        this.#ws = null;
      }
      if (this.#pingTimer) {
        clearInterval(this.#pingTimer);
        this.#pingTimer = null;
      }
      if (this.#stopping || !this.#started) {
        return;
      }
      this.#scheduleReconnect();
    });
  }

  #restartPingLoop(): void {
    if (this.#pingTimer) {
      clearInterval(this.#pingTimer);
      this.#pingTimer = null;
    }
    this.#pingTimer = setInterval(() => {
      this.#sendPingFrame();
    }, this.#pingIntervalMs);
    this.#pingTimer.unref?.();
  }

  #sendPingFrame(): void {
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const pingBuf = encodePbbp2Frame({
      seqId: this.#nextSeqId(),
      logId: 0n,
      service: this.#serviceId,
      method: PBBP2_METHOD_CONTROL,
      headers: [{ key: "type", value: "ping" }],
    });
    ws.send(pingBuf);
  }

  #scheduleReconnect(): void {
    if (this.#stopping || !this.#started || this.#reconnectTimer) return;
    const baseMs = this.#reconnectBaseMs ?? this.#reconnectBaseOverrideMs ?? DEFAULT_RECONNECT_BASE_MS;
    const delayMs = Math.min(MAX_RECONNECT_DELAY_MS, baseMs * 2 ** this.#reconnectAttempt);
    this.#reconnectAttempt += 1;
    this.#updateHealth({
      status: "connecting",
      statusMessage: `Reconnecting in ${delayMs}ms`,
    });

    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (this.#stopping || !this.#started) return;
      void this.#connectOnce(this.#runAbort?.signal).catch((err) => {
        if (this.#stopping || !this.#started) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.#updateHealth({
          status: "error",
          statusMessage: msg.slice(0, 512),
        });
        this.#scheduleReconnect();
      });
    }, delayMs);
    this.#reconnectTimer.unref?.();
  }

  #onBinaryFrame(ws: WebSocket, buf: Buffer): void {
    let frame: Pbbp2Frame;
    try {
      frame = decodePbbp2Frame(buf);
    } catch {
      return;
    }

    if (frame.method === PBBP2_METHOD_CONTROL) {
      const controlType = getPbbp2Header(frame.headers, "type");
      if (controlType === "pong" && frame.payload && frame.payload.byteLength > 0) {
        try {
          const parsed = JSON.parse(Buffer.from(frame.payload).toString("utf8")) as unknown;
          const cfg = asRecord(parsed);
          if (typeof cfg?.PingInterval === "number" && cfg.PingInterval > 0) {
            const nextMs = Math.max(20, Math.round(cfg.PingInterval * 1000));
            if (nextMs !== this.#pingIntervalMs) {
              this.#pingIntervalMs = nextMs;
              this.#restartPingLoop();
            }
          }
        } catch {
          // ignore non-JSON pong payload
        }
      }
      return;
    }

    if (frame.method !== PBBP2_METHOD_DATA) {
      return;
    }

    const receivedAt = Date.now();
    // Feishu requires binary pbbp2 ACK within 3 seconds; send immediately before async work.
    if (ws.readyState === WebSocket.OPEN) {
      const elapsedMs = Math.max(0, Date.now() - receivedAt);
      const ackHeaders = setPbbp2Header(frame.headers, "biz_rt", String(elapsedMs));
      const ackFrame = encodePbbp2Frame({
        seqId: frame.seqId,
        logId: frame.logId,
        service: frame.service,
        method: PBBP2_METHOD_DATA,
        headers: ackHeaders,
        payload: Buffer.from(JSON.stringify({ code: 200 }), "utf8"),
        ...(frame.payloadEncoding !== undefined ? { payloadEncoding: frame.payloadEncoding } : {}),
        ...(frame.payloadType !== undefined ? { payloadType: frame.payloadType } : {}),
        ...(frame.logIdNew !== undefined ? { logIdNew: frame.logIdNew } : {}),
      });
      ws.send(ackFrame);
    }

    let assembled: Buffer | null;
    try {
      assembled = this.#assembler.push(frame, receivedAt);
    } catch {
      return;
    }
    if (assembled === null) {
      return;
    }

    void this.#dispatchDataPayload(frame, assembled).catch(() => {
      // swallow callback errors to keep WebSocket stream alive
    });
  }

  async #dispatchDataPayload(frame: Pbbp2Frame, payloadBuf: Buffer): Promise<void> {
    this.#touchEventAt();
    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadBuf.toString("utf8"));
    } catch {
      return;
    }
    const envelope = asRecord(parsed);
    if (!envelope) return;

    const header = asRecord(envelope.header);
    const event = asRecord(envelope.event);
    const frameType = getPbbp2Header(frame.headers, "type");
    const eventType = asString(header?.event_type) || asString(envelope.type);
    const eventId =
      asString(header?.event_id) ||
      getPbbp2Header(frame.headers, "message_id") ||
      randomUUID();
    const headerTime = Number(header?.create_time);
    const fallbackTs = Number.isFinite(headerTime) && headerTime > 0 ? headerTime : Date.now();

    if (eventType === "im.message.receive_v1") {
      await this.#handleInboundImMessage(eventId, event, fallbackTs);
      return;
    }

    if (eventType === "card.action.trigger" || frameType === "card") {
      await this.#handleCardAction(eventId, envelope, event, fallbackTs);
      return;
    }

    await this.#callbacks.onInboundEvent({
      connectorId: this.id,
      kind: "feishu",
      eventId,
      eventType: eventType || frameType || "feishu.event",
      summary: `Feishu event ${eventType || frameType || "unknown"}`,
      payload: envelope,
      timestamp: fallbackTs,
    });
  }

  async #handleInboundImMessage(
    fallbackEventId: string,
    event: Record<string, unknown> | undefined,
    fallbackTs: number,
  ): Promise<void> {
    const message = asRecord(event?.message);
    if (!message) return;
    const sender = asRecord(event?.sender);
    const senderIdObj = asRecord(sender?.sender_id);

    const messageId = asString(message.message_id) || fallbackEventId;
    const chatId = asString(message.chat_id);
    if (!chatId) return;
    const rawChatType = asString(message.chat_type);
    const chatType: "direct" | "group" = rawChatType === "p2p" ? "direct" : "group";
    const threadId = asString(message.thread_id) || asString(message.root_id) || undefined;
    const messageType = asString(message.message_type) || "text";
    const senderId =
      asString(senderIdObj?.open_id) ||
      asString(senderIdObj?.user_id) ||
      asString(senderIdObj?.union_id) ||
      "unknown";

    let contentObj: Record<string, unknown> = {};
    const contentRaw = asString(message.content);
    if (contentRaw) {
      try {
        const c = JSON.parse(contentRaw) as unknown;
        if (isRecord(c)) contentObj = c;
      } catch {
        contentObj = { text: contentRaw };
      }
    }

    const mentions = Array.isArray(message.mentions) ? message.mentions : [];
    const botOpenId = this.#config.botOpenId?.trim();
    let mentionsBot = false;
    if (chatType === "direct") {
      mentionsBot = true;
    } else if (botOpenId) {
      mentionsBot = mentions.some((m) => {
        if (!isRecord(m)) return false;
        const idObj = asRecord(m.id);
        return (
          asString(idObj?.open_id) === botOpenId ||
          asString(m.open_id) === botOpenId ||
          asString(m.id) === botOpenId
        );
      });
    } else {
      mentionsBot = mentions.length > 0;
    }

    let text = "";
    if (messageType === "post") {
      text = extractPostText(contentObj);
    } else {
      text = stripFeishuMentionPlaceholders(asString(contentObj.text));
    }

    const attachments: BotConnectorInboundAttachment[] = [];
    if (messageType === "image") {
      const imageKey = asString(contentObj.image_key);
      if (imageKey) {
        const downloaded = await this.#downloadMessageResource(
          messageId,
          imageKey,
          "image",
          `${imageKey}.png`,
        );
        if (downloaded) attachments.push(downloaded);
      }
    } else if (messageType === "file") {
      const fileKey = asString(contentObj.file_key);
      if (fileKey) {
        const fileName = asString(contentObj.file_name) || fileKey;
        const downloaded = await this.#downloadMessageResource(
          messageId,
          fileKey,
          "file",
          fileName,
        );
        if (downloaded) attachments.push(downloaded);
      }
    }

    const msgCreateTime = Number(message.create_time);
    const timestamp =
      Number.isFinite(msgCreateTime) && msgCreateTime > 0 ? msgCreateTime : fallbackTs;

    const replyToken: BotConnectorReplyToken = {
      connectorId: this.id,
      kind: "feishu",
      chatId,
      chatType,
      replyToMessageId: messageId,
      ...(threadId !== undefined ? { threadId } : {}),
    };

    await this.#callbacks.onInboundMessage({
      connectorId: this.id,
      kind: "feishu",
      messageId,
      chatId,
      chatType,
      ...(threadId !== undefined ? { threadId } : {}),
      senderId,
      text,
      mentionsBot,
      timestamp,
      ...(attachments.length > 0 ? { attachments } : {}),
      replyToken,
    });
  }

  async #handleCardAction(
    eventId: string,
    envelope: Record<string, unknown>,
    event: Record<string, unknown> | undefined,
    timestamp: number,
  ): Promise<void> {
    if (!this.#callbacks.onCardAction) return;
    const operator = asRecord(event?.operator) ?? asRecord(envelope.operator);
    const senderId =
      asString(operator?.open_id) ||
      asString(envelope.open_id) ||
      asString(asRecord(event?.user)?.open_id) ||
      "unknown";
    const action = asRecord(event?.action) ?? asRecord(envelope.action);
    const actionValue = asRecord(action?.value) ?? {};
    const actionKey =
      asString(actionValue.actionKey) ||
      asString(actionValue.buttonId) ||
      asString(actionValue.action) ||
      asString(action?.name) ||
      asString(action?.tag) ||
      "card_action";
    const taskId = asString(actionValue.taskId) || asString(actionValue.task_id) || undefined;
    const context = asRecord(event?.context) ?? asRecord(envelope.context);
    const openChatId = asString(context?.open_chat_id) || asString(envelope.open_chat_id);
    const openMessageId =
      asString(context?.open_message_id) || asString(envelope.open_message_id) || undefined;

    const replyToken: BotConnectorReplyToken | undefined = openChatId
      ? {
          connectorId: this.id,
          kind: "feishu",
          chatId: openChatId,
          chatType: "group",
          ...(openMessageId !== undefined ? { replyToMessageId: openMessageId } : {}),
        }
      : undefined;

    await this.#callbacks.onCardAction({
      connectorId: this.id,
      kind: "feishu",
      eventId,
      actionKey,
      ...(taskId !== undefined ? { taskId } : {}),
      senderId,
      ...(Object.keys(actionValue).length > 0 ? { values: actionValue } : {}),
      timestamp,
      ...(replyToken !== undefined ? { replyToken } : {}),
    });
  }

  async #downloadMessageResource(
    messageId: string,
    fileKey: string,
    resourceType: "image" | "file",
    fallbackFilename: string,
  ): Promise<BotConnectorInboundAttachment | null> {
    try {
      const token = await this.#getTenantAccessToken();
      const url = `${this.#baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${resourceType}`;
      const res = await this.#fetchImpl(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return null;
      const mimeType = res.headers.get("content-type")?.split(";")[0]?.trim() || undefined;
      const maxBytes = 25 * 1024 * 1024;
      const lenHeader = res.headers.get("content-length");
      if (lenHeader) {
        const declared = Number.parseInt(lenHeader, 10);
        if (Number.isFinite(declared) && declared > maxBytes) return null;
      }
      let data: Buffer;
      if (res.body) {
        const reader = res.body.getReader();
        const chunks: Buffer[] = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              total += value.byteLength;
              if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                return null;
              }
              chunks.push(Buffer.from(value));
            }
          }
        } finally {
          reader.releaseLock();
        }
        data = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
      } else {
        const ab = await res.arrayBuffer();
        if (ab.byteLength > maxBytes) return null;
        data = Buffer.from(ab);
      }
      return {
        filename: fallbackFilename,
        ...(mimeType !== undefined ? { mimeType } : {}),
        data,
      };
    } catch {
      return null;
    }
  }

  async #resolveAttachmentBuffer(att: BotConnectorOutboundAttachment): Promise<Buffer> {
    if (att.data) return att.data;
    if (att.filePath) return readFile(att.filePath);
    throw new Error(`Outbound attachment "${att.filename}" has neither data nor filePath`);
  }

  async #uploadImage(
    buf: Buffer,
    att: BotConnectorOutboundAttachment,
    token: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const form = new FormData();
    form.set("image_type", "message");
    form.set(
      "image",
      new Blob([new Uint8Array(buf)], { type: att.mimeType ?? "image/png" }),
      att.filename,
    );
    const res = await this.#fetchImpl(`${this.#baseUrl}/open-apis/im/v1/images`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      ...(signal ? { signal } : {}),
    });
    const raw = (await res.json().catch(() => ({}))) as unknown;
    const body = asRecord(raw) ?? {};
    const code = typeof body.code === "number" ? body.code : -1;
    const imageKey = asString(asRecord(body.data)?.image_key);
    if (!res.ok || code !== 0 || !imageKey) {
      throw new Error(
        `Feishu image upload failed: ${asString(body.msg) || `HTTP ${res.status} (code=${code})`}`,
      );
    }
    return imageKey;
  }

  async #uploadFile(
    buf: Buffer,
    att: BotConnectorOutboundAttachment,
    token: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const form = new FormData();
    form.set("file_type", "stream");
    form.set("file_name", att.filename);
    form.set(
      "file",
      new Blob([new Uint8Array(buf)], { type: att.mimeType ?? "application/octet-stream" }),
      att.filename,
    );
    const res = await this.#fetchImpl(`${this.#baseUrl}/open-apis/im/v1/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      ...(signal ? { signal } : {}),
    });
    const raw = (await res.json().catch(() => ({}))) as unknown;
    const body = asRecord(raw) ?? {};
    const code = typeof body.code === "number" ? body.code : -1;
    const fileKey = asString(asRecord(body.data)?.file_key);
    if (!res.ok || code !== 0 || !fileKey) {
      throw new Error(
        `Feishu file upload failed: ${asString(body.msg) || `HTTP ${res.status} (code=${code})`}`,
      );
    }
    return fileKey;
  }

  async #postImMessage(
    msg: BotConnectorOutboundMessage,
    msgType: string,
    contentJsonString: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const replyToId = msg.replyToMessageId ?? msg.replyToken?.replyToMessageId;
    const threadId = msg.threadId ?? msg.replyToken?.threadId;

    let url: string;
    let payload: Record<string, unknown>;

    if (replyToId) {
      url = `${this.#baseUrl}/open-apis/im/v1/messages/${encodeURIComponent(replyToId)}/reply`;
      payload = {
        content: contentJsonString,
        msg_type: msgType,
        reply_in_thread: Boolean(threadId),
      };
    } else {
      const chatId = msg.chatId || msg.replyToken?.chatId || "";
      if (!chatId) {
        throw new Error("Feishu sendMessage requires chatId or replyToMessageId");
      }
      const receiveIdType = chatId.startsWith("ou_") ? "open_id" : "chat_id";
      url = `${this.#baseUrl}/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`;
      payload = {
        receive_id: chatId,
        msg_type: msgType,
        content: contentJsonString,
      };
    }

    const res = await this.#fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    });
    const raw = (await res.json().catch(() => ({}))) as unknown;
    const body = asRecord(raw) ?? {};
    const code = typeof body.code === "number" ? body.code : -1;
    if (!res.ok || code !== 0) {
      throw new Error(
        `Feishu sendMessage failed: ${asString(body.msg) || `HTTP ${res.status} (code=${code})`}`,
      );
    }
    const messageId = asString(asRecord(body.data)?.message_id);
    return messageId || undefined;
  }
}
