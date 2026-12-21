import { randomUUID } from "node:crypto";
import WebSocket, { type RawData } from "ws";
import type { BotConnectorId, BotDingTalkConnectorConfig } from "@orbis/protocol";
import type {
  BotConnectorAdapter,
  BotConnectorAdapterCallbacks,
  BotConnectorHealthState,
  BotConnectorOutboundMessage,
  BotConnectorProbeResult,
  BotConnectorReplyToken,
  PersistedBotConnectorRecord,
  StoredConnectorSecrets,
} from "./types.js";

const DEFAULT_DINGTALK_API_BASE = "https://api.dingtalk.com";
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

export interface DingTalkConnectorDeps {
  fetchImpl?: typeof fetch;
  wsFactory?: (url: string) => WebSocket;
  reconnectBaseMs?: number;
}

interface CachedOAuthToken {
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

function rawDataToString(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

function extractDingTalkText(payload: Record<string, unknown>): string {
  const msgtype = asString(payload.msgtype);
  if (msgtype === "richText") {
    const rich = asRecord(payload.content);
    const list = Array.isArray(rich?.richText) ? rich.richText : [];
    const parts: string[] = [];
    for (const entry of list) {
      if (isRecord(entry) && typeof entry.text === "string") {
        parts.push(entry.text);
      }
    }
    return parts.join("").trim();
  }
  const textObj = asRecord(payload.text);
  return asString(textObj?.content).trim();
}

function formatOutboundMarkdown(msg: BotConnectorOutboundMessage): {
  title: string;
  text: string;
} {
  const title = msg.card?.title?.trim() || "Orbis Bot";
  if (!msg.card) {
    return { title, text: msg.text };
  }
  const sections: string[] = [];
  if (msg.card.title) {
    sections.push(`### ${msg.card.title}`);
  }
  if (msg.card.body) {
    sections.push(msg.card.body);
  }
  if (msg.text && msg.text.trim() !== msg.card.body.trim()) {
    sections.push(msg.text);
  }
  return {
    title,
    text: sections.join("\n\n").trim() || msg.text,
  };
}

export class DingTalkConnectorAdapter implements BotConnectorAdapter {
  readonly id: BotConnectorId;
  readonly kind = "dingtalk" as const;

  readonly #record: PersistedBotConnectorRecord;
  readonly #config: BotDingTalkConnectorConfig;
  readonly #secrets: StoredConnectorSecrets;
  readonly #callbacks: BotConnectorAdapterCallbacks;
  readonly #fetchImpl: typeof fetch;
  readonly #wsFactory: (url: string) => WebSocket;
  readonly #reconnectBaseMs: number;
  readonly #apiBaseUrl: string;

  #health: BotConnectorHealthState;
  #cachedToken: CachedOAuthToken | null = null;
  #tokenPromise: Promise<string> | null = null;
  #ws: WebSocket | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #runAbort: AbortController | null = null;
  #reconnectAttempt = 0;
  #gracefulServerDisconnect = false;
  #started = false;
  #stopping = false;

  constructor(
    record: PersistedBotConnectorRecord,
    secrets: StoredConnectorSecrets,
    callbacks: BotConnectorAdapterCallbacks,
    deps?: DingTalkConnectorDeps,
  ) {
    if (record.config.kind !== "dingtalk") {
      throw new Error(
        `DingTalkConnectorAdapter expected config.kind="dingtalk", got "${record.config.kind}"`,
      );
    }
    this.id = record.id;
    this.#record = record;
    this.#config = record.config;
    this.#secrets = secrets;
    this.#callbacks = callbacks;
    this.#fetchImpl = deps?.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#wsFactory = deps?.wsFactory ?? ((url: string) => new WebSocket(url));
    this.#reconnectBaseMs = deps?.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.#apiBaseUrl =
      record.config.apiBaseUrl?.trim().replace(/\/+$/, "") || DEFAULT_DINGTALK_API_BASE;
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
    const clientSecret = this.#secrets.clientSecret?.trim();
    if (!clientSecret) {
      return {
        ok: false,
        latencyMs: 0,
        detail: "Missing DingTalk clientSecret",
      };
    }

    try {
      const res = await this.#fetchImpl(`${this.#apiBaseUrl}/v1.0/oauth2/accessToken`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          appKey: this.#config.clientId,
          appSecret: clientSecret,
        }),
        ...(signal ? { signal } : {}),
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const raw = (await res.json().catch(() => ({}))) as unknown;
      const body = asRecord(raw) ?? {};
      const token = asString(body.accessToken);
      if (res.ok && token.length > 0) {
        const expireSec = typeof body.expireIn === "number" ? body.expireIn : 7200;
        this.#cachedToken = {
          token,
          expiresAt: Date.now() + Math.max(expireSec - 180, 60) * 1000,
        };
        return {
          ok: true,
          latencyMs,
          detail: "DingTalk OAuth2 accessToken verified",
        };
      }
      const errMsg = asString(body.message) || asString(body.code) || `HTTP ${res.status}`;
      return {
        ok: false,
        latencyMs,
        detail: `DingTalk auth failed: ${errMsg}`.slice(0, 512),
      };
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        latencyMs,
        detail: `DingTalk probe error: ${msg}`.slice(0, 512),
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
    this.#clearReconnectTimer();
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
    this.#clearReconnectTimer();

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
    if (msg.attachments && msg.attachments.length > 0) {
      throw new Error(
        "钉钉连接器当前仅支持发送文本、Markdown 与互动卡片消息，不支持直接上传本地文件附件。",
      );
    }
    const ephemeral = msg.replyToken?.ephemeral;
    const sessionWebhook = ephemeral?.sessionWebhook?.trim();
    const expiredRaw = ephemeral?.sessionWebhookExpiredTime;
    const expTime = expiredRaw !== undefined && expiredRaw.length > 0 ? Number(expiredRaw) : Number.NaN;
    const webhookValid =
      Boolean(sessionWebhook) && (!Number.isFinite(expTime) || expTime > Date.now());

    const formatted = formatOutboundMarkdown(msg);

    if (sessionWebhook && webhookValid) {
      const res = await this.#fetchImpl(sessionWebhook, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          msgtype: "markdown",
          markdown: {
            title: formatted.title,
            text: formatted.text,
          },
        }),
        ...(signal ? { signal } : {}),
      });
      const raw = (await res.json().catch(() => ({}))) as unknown;
      const body = asRecord(raw) ?? {};
      const errcode = typeof body.errcode === "number" ? body.errcode : 0;
      if (!res.ok || errcode !== 0) {
        throw new Error(
          `DingTalk sessionWebhook send failed: ${asString(body.errmsg) || `HTTP ${res.status}`}`,
        );
      }
      const msgId = asString(body.processQueryKey) || asString(body.messageId) || undefined;
      return {
        ...(msgId !== undefined ? { messageId: msgId } : {}),
      };
    }

    const token = await this.#getAccessToken(signal);
    const robotCode =
      ephemeral?.robotCode?.trim() || this.#config.robotCode?.trim() || this.#config.clientId;
    const chatType = msg.chatType ?? msg.replyToken?.chatType ?? "group";
    const msgKey = "sampleMarkdown";
    const msgParam = JSON.stringify({
      title: formatted.title,
      text: formatted.text,
    });

    if (chatType === "direct") {
      const targetUserId = ephemeral?.senderId?.trim() || msg.chatId || msg.replyToken?.chatId || "";
      if (!targetUserId) {
        throw new Error("DingTalk direct OpenAPI sendMessage requires target userId/chatId");
      }
      const res = await this.#fetchImpl(`${this.#apiBaseUrl}/v1.0/robot/oToMessages/batchSend`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "x-acs-dingtalk-access-token": token,
        },
        body: JSON.stringify({
          robotCode,
          userIds: [targetUserId],
          msgKey,
          msgParam,
        }),
        ...(signal ? { signal } : {}),
      });
      const raw = (await res.json().catch(() => ({}))) as unknown;
      const body = asRecord(raw) ?? {};
      if (!res.ok) {
        throw new Error(
          `DingTalk oToMessages/batchSend failed: ${asString(body.message) || `HTTP ${res.status}`}`,
        );
      }
      const processKey = asString(body.processQueryKey) || undefined;
      return {
        ...(processKey !== undefined ? { messageId: processKey } : {}),
      };
    }

    const openConversationId = msg.chatId || msg.replyToken?.chatId || "";
    if (!openConversationId) {
      throw new Error("DingTalk group OpenAPI sendMessage requires openConversationId/chatId");
    }
    const res = await this.#fetchImpl(`${this.#apiBaseUrl}/v1.0/robot/groupMessages/send`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "x-acs-dingtalk-access-token": token,
      },
      body: JSON.stringify({
        robotCode,
        openConversationId,
        msgKey,
        msgParam,
      }),
      ...(signal ? { signal } : {}),
    });
    const raw = (await res.json().catch(() => ({}))) as unknown;
    const body = asRecord(raw) ?? {};
    if (!res.ok) {
      throw new Error(
        `DingTalk groupMessages/send failed: ${asString(body.message) || `HTTP ${res.status}`}`,
      );
    }
    const processKey = asString(body.processQueryKey) || undefined;
    return {
      ...(processKey !== undefined ? { messageId: processKey } : {}),
    };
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

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  async #getAccessToken(signal?: AbortSignal): Promise<string> {
    if (this.#cachedToken && this.#cachedToken.expiresAt > Date.now()) {
      return this.#cachedToken.token;
    }
    if (this.#tokenPromise) {
      return this.#tokenPromise;
    }
    const clientSecret = this.#secrets.clientSecret?.trim();
    if (!clientSecret) {
      throw new Error("DingTalk clientSecret is not configured");
    }

    const promise = (async () => {
      const res = await this.#fetchImpl(`${this.#apiBaseUrl}/v1.0/oauth2/accessToken`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          appKey: this.#config.clientId,
          appSecret: clientSecret,
        }),
        ...(signal ? { signal } : {}),
      });
      const raw = (await res.json().catch(() => ({}))) as unknown;
      const body = asRecord(raw) ?? {};
      const token = asString(body.accessToken);
      if (!res.ok || !token) {
        throw new Error(
          `DingTalk oauth2/accessToken failed: ${asString(body.message) || `HTTP ${res.status}`}`,
        );
      }
      const expireSec = typeof body.expireIn === "number" ? body.expireIn : 7200;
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

  async #openGatewayTicket(signal?: AbortSignal): Promise<string> {
    const clientSecret = this.#secrets.clientSecret?.trim();
    if (!clientSecret) {
      throw new Error("DingTalk clientSecret is not configured");
    }
    const res = await this.#fetchImpl(`${this.#apiBaseUrl}/v1.0/gateway/connections/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        clientId: this.#config.clientId,
        clientSecret,
        subscriptions: [
          { type: "EVENT", topic: "*" },
          { type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" },
          { type: "CALLBACK", topic: "/v1.0/card/instances/callback" },
        ],
        ua: "orbis-host/0.1",
      }),
      ...(signal ? { signal } : {}),
    });
    const raw = (await res.json().catch(() => ({}))) as unknown;
    const body = asRecord(raw) ?? {};
    const endpoint = asString(body.endpoint);
    const ticket = asString(body.ticket);
    if (!res.ok || !endpoint || !ticket) {
      throw new Error(
        `DingTalk gateway/connections/open failed: ${asString(body.message) || `HTTP ${res.status}`}`,
      );
    }
    const sep = endpoint.includes("?") ? "&" : "?";
    return `${endpoint}${sep}ticket=${encodeURIComponent(ticket)}`;
  }

  async #connectOnce(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new Error("DingTalk start aborted");
    }
    const wsUrl = await this.#openGatewayTicket(signal);
    if (this.#stopping || !this.#started || signal?.aborted) {
      throw new Error("DingTalk start aborted");
    }
    this.#gracefulServerDisconnect = false;

    const ws = this.#wsFactory(wsUrl);
    if (this.#stopping || !this.#started || signal?.aborted) {
      try {
        ws.close();
      } catch {
        // ignore
      }
      throw new Error("DingTalk start aborted");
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
        reject(new Error("DingTalk WebSocket connection aborted"));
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
          reject(new Error("DingTalk WebSocket connection aborted"));
          return;
        }
        this.#reconnectAttempt = 0;
        this.#updateHealth({
          status: "connected",
          statusMessage: null,
          lastConnectedAt: Date.now(),
        });
        this.#attachLiveListeners(ws);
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
        reject(
          new Error(`DingTalk WebSocket closed before open (${code}${reason ? `: ${reason}` : ""})`),
        );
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
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToString(raw));
      } catch {
        return;
      }
      const frame = asRecord(parsed);
      if (!frame) return;
      this.#handleStreamFrame(ws, frame);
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
      if (this.#stopping || !this.#started) {
        return;
      }
      if (this.#gracefulServerDisconnect) {
        this.#reconnectAttempt = 0;
      }
      this.#scheduleReconnect();
    });
  }

  #scheduleReconnect(): void {
    if (this.#stopping || !this.#started || this.#reconnectTimer) return;
    const delayMs = this.#gracefulServerDisconnect
      ? Math.min(200, this.#reconnectBaseMs)
      : Math.min(MAX_RECONNECT_DELAY_MS, this.#reconnectBaseMs * 2 ** this.#reconnectAttempt);
    this.#gracefulServerDisconnect = false;
    this.#reconnectAttempt += 1;
    this.#updateHealth({
      status: "connecting",
      statusMessage: `Reconnecting in ${delayMs}ms`,
    });

    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (this.#stopping || !this.#started) return;
      void this.#connectOnce().catch((err) => {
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

  #sendAck(ws: WebSocket, messageId: string, dataObj: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        code: 200,
        headers: {
          contentType: "application/json",
          messageId,
        },
        message: "OK",
        data: JSON.stringify(dataObj),
      }),
    );
  }

  #parseDataField(raw: unknown): Record<string, unknown> {
    if (isRecord(raw)) return raw;
    if (typeof raw === "string" && raw.length > 0) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (isRecord(parsed)) return parsed;
      } catch {
        return { raw };
      }
    }
    return {};
  }

  #handleStreamFrame(ws: WebSocket, frame: Record<string, unknown>): void {
    const type = asString(frame.type);
    const headers = asRecord(frame.headers) ?? {};
    const topic = asString(headers.topic);
    const messageId = asString(headers.messageId);

    if (type === "SYSTEM") {
      if (topic === "ping") {
        const data = this.#parseDataField(frame.data);
        const opaque = asString(data.opaque);
        this.#sendAck(ws, messageId, { opaque });
        return;
      }
      if (topic === "disconnect") {
        this.#gracefulServerDisconnect = true;
        return;
      }
      return;
    }

    if (type === "CALLBACK") {
      if (topic === "/v1.0/im/bot/messages/get") {
        this.#sendAck(ws, messageId, { response: null });
        const payload = this.#parseDataField(frame.data);
        void this.#handleBotMessageCallback(messageId, payload).catch(() => {
          // ignore callback failure
        });
        return;
      }

      if (topic === "/v1.0/card/instances/callback") {
        this.#sendAck(ws, messageId, { response: {} });
        const payload = this.#parseDataField(frame.data);
        void this.#handleCardCallback(messageId, payload).catch(() => {
          // ignore callback failure
        });
        return;
      }

      this.#sendAck(ws, messageId, { response: null });
      const payload = this.#parseDataField(frame.data);
      this.#touchEventAt();
      void this.#callbacks
        .onInboundEvent({
          connectorId: this.id,
          kind: "dingtalk",
          eventId: messageId || randomUUID(),
          eventType: topic || "dingtalk.callback",
          summary: `DingTalk callback ${topic || "unknown"}`,
          payload,
          timestamp: Date.now(),
        })
        .catch(() => undefined);
      return;
    }

    if (type === "EVENT") {
      this.#sendAck(ws, messageId, { status: "SUCCESS", message: "success" });
      const payload = this.#parseDataField(frame.data);
      this.#touchEventAt();
      const eventId = asString(headers.eventId) || messageId || randomUUID();
      const eventType = asString(headers.eventType) || topic || "dingtalk.event";
      const eventBornTime = Number(headers.eventBornTime);
      const timestamp =
        Number.isFinite(eventBornTime) && eventBornTime > 0 ? eventBornTime : Date.now();
      void this.#callbacks
        .onInboundEvent({
          connectorId: this.id,
          kind: "dingtalk",
          eventId,
          eventType,
          summary: `DingTalk event ${eventType}`,
          payload,
          timestamp,
        })
        .catch(() => undefined);
    }
  }

  async #handleBotMessageCallback(
    headerMessageId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    this.#touchEventAt();
    const chatId = asString(payload.conversationId);
    if (!chatId) return;
    const chatType: "direct" | "group" =
      asString(payload.conversationType) === "1" ? "direct" : "group";
    const senderId =
      asString(payload.senderStaffId) || asString(payload.senderId) || "unknown";
    const senderName = asString(payload.senderNick) || undefined;
    const messageId = asString(payload.msgId) || headerMessageId || randomUUID();
    const text = extractDingTalkText(payload);
    const mentionsBot = chatType === "direct" || Boolean(payload.isInAtList);
    const sessionWebhook = asString(payload.sessionWebhook);
    const sessionWebhookExpiredTime =
      payload.sessionWebhookExpiredTime !== undefined && payload.sessionWebhookExpiredTime !== null
        ? String(payload.sessionWebhookExpiredTime)
        : "";
    const robotCode =
      asString(payload.robotCode) || this.#config.robotCode?.trim() || this.#config.clientId;
    const createAt = Number(payload.createAt);
    const timestamp = Number.isFinite(createAt) && createAt > 0 ? createAt : Date.now();

    const ephemeral: Record<string, string> = {
      senderId,
      robotCode,
      ...(sessionWebhook ? { sessionWebhook } : {}),
      ...(sessionWebhookExpiredTime ? { sessionWebhookExpiredTime } : {}),
    };

    const replyToken: BotConnectorReplyToken = {
      connectorId: this.id,
      kind: "dingtalk",
      chatId,
      chatType,
      replyToMessageId: messageId,
      ephemeral,
    };

    await this.#callbacks.onInboundMessage({
      connectorId: this.id,
      kind: "dingtalk",
      messageId,
      chatId,
      chatType,
      senderId,
      ...(senderName !== undefined ? { senderName } : {}),
      text,
      mentionsBot,
      timestamp,
      replyToken,
    });
  }

  async #handleCardCallback(
    headerMessageId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    this.#touchEventAt();
    if (!this.#callbacks.onCardAction) return;

    const senderId =
      asString(payload.userId) ||
      asString(payload.operatorUserId) ||
      asString(payload.senderStaffId) ||
      "unknown";
    let privateData: Record<string, unknown> = {};
    const rawContent = payload.content;
    if (typeof rawContent === "string") {
      try {
        const parsed = JSON.parse(rawContent) as unknown;
        if (isRecord(parsed)) {
          privateData = asRecord(asRecord(parsed.cardPrivateData)?.params) ?? parsed;
        }
      } catch {
        // ignore
      }
    } else if (isRecord(rawContent)) {
      privateData = asRecord(asRecord(rawContent.cardPrivateData)?.params) ?? rawContent;
    }

    const actionKey =
      asString(privateData.actionKey) ||
      asString(privateData.action) ||
      asString(payload.actionKey) ||
      "card_action";
    const taskId =
      asString(privateData.taskId) ||
      asString(payload.outTrackId) ||
      undefined;
    const chatId = asString(payload.openConversationId) || asString(payload.spaceId);

    const replyToken: BotConnectorReplyToken | undefined = chatId
      ? {
          connectorId: this.id,
          kind: "dingtalk",
          chatId,
          chatType: "group",
        }
      : undefined;

    await this.#callbacks.onCardAction({
      connectorId: this.id,
      kind: "dingtalk",
      eventId: headerMessageId || randomUUID(),
      actionKey,
      ...(taskId !== undefined ? { taskId } : {}),
      senderId,
      values: Object.keys(privateData).length > 0 ? privateData : payload,
      timestamp: Date.now(),
      ...(replyToken !== undefined ? { replyToken } : {}),
    });
  }
}
