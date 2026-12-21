import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type {
  BotConnectorId,
  BotSlackConnectorConfig,
} from "@orbis/protocol";
import WebSocket from "ws";
import {
  collectRedactableSecrets,
  redactConnectorSecrets,
} from "./secrets.js";
import type {
  BotConnectorAdapter,
  BotConnectorAdapterCallbacks,
  BotConnectorHealthState,
  BotConnectorOutboundAttachment,
  BotConnectorOutboundCardButton,
  BotConnectorOutboundMessage,
  BotConnectorProbeResult,
  BotConnectorReplyToken,
  PersistedBotConnectorRecord,
  StoredConnectorSecrets,
} from "./types.js";

const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api";

export interface SlackConnectorAdapterOptions {
  fetchImpl?: typeof fetch;
  reconnectBaseDelayMs?: number;
}

interface SlackApiResponse {
  ok?: boolean;
  error?: string;
  url?: string;
  ts?: string;
  user_id?: string;
  user?: string;
  team?: string;
  upload_url?: string;
  file_id?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSlackTimestampMs(ts: unknown): number {
  if (typeof ts === "string" && ts.length > 0) {
    const parsed = Number.parseFloat(ts);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed * 1_000);
    }
  }
  return Date.now();
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function buildSlackCardBlocks(card: {
  taskId: string;
  title: string;
  body: string;
  buttons?: BotConnectorOutboundCardButton[];
}): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: card.title.slice(0, 150),
        emoji: true,
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: card.body.slice(0, 3_000),
      },
    },
  ];

  if (card.buttons && card.buttons.length > 0) {
    const elements = card.buttons.slice(0, 5).map((btn) => ({
      type: "button",
      action_id: btn.id,
      text: {
        type: "plain_text",
        text: btn.label.slice(0, 75),
        emoji: true,
      },
      value: JSON.stringify({
        taskId: card.taskId,
        actionId: btn.id,
      }),
      ...(btn.tone === "primary"
        ? { style: "primary" }
        : btn.tone === "danger"
          ? { style: "danger" }
          : {}),
    }));
    blocks.push({
      type: "actions",
      block_id: card.taskId,
      elements,
    });
  }

  return blocks;
}

export class SlackConnectorAdapter implements BotConnectorAdapter {
  readonly id: BotConnectorId;
  readonly kind = "slack" as const;

  readonly #record: PersistedBotConnectorRecord;
  readonly #slackConfig: BotSlackConnectorConfig;
  readonly #secrets: StoredConnectorSecrets;
  readonly #callbacks: BotConnectorAdapterCallbacks;
  readonly #fetch: typeof fetch;
  readonly #reconnectBaseDelayMs: number;
  readonly #redactValues: string[];

  #health: BotConnectorHealthState;
  #resolvedBotUserId: string | undefined;
  #runAbort: AbortController | null = null;
  #socketLoopPromise: Promise<void> | null = null;
  #activeWs: WebSocket | null = null;

  constructor(
    record: PersistedBotConnectorRecord,
    secrets: StoredConnectorSecrets,
    callbacks: BotConnectorAdapterCallbacks,
    options?: SlackConnectorAdapterOptions,
  ) {
    if (record.config.kind !== "slack") {
      throw new Error(
        `SlackConnectorAdapter expected config.kind='slack', got '${record.config.kind}'`,
      );
    }
    this.id = record.id;
    this.#record = record;
    this.#slackConfig = record.config;
    this.#secrets = secrets;
    this.#callbacks = callbacks;
    this.#fetch = options?.fetchImpl ?? fetch;
    this.#reconnectBaseDelayMs = options?.reconnectBaseDelayMs ?? 1_000;
    this.#redactValues = collectRedactableSecrets([secrets]);
    this.#resolvedBotUserId = record.config.botUserId?.trim() || undefined;
    this.#health = {
      status: record.enabled ? "idle" : "disabled",
      statusMessage: null,
      lastConnectedAt: null,
      lastEventAt: null,
    };
  }

  get apiBaseUrl(): string {
    const raw = this.#slackConfig.apiBaseUrl?.trim() || DEFAULT_SLACK_API_BASE_URL;
    return raw.replace(/\/+$/, "");
  }

  get botUserId(): string | undefined {
    return this.#resolvedBotUserId;
  }

  getHealth(): BotConnectorHealthState {
    return { ...this.#health };
  }

  #updateHealth(patch: Partial<BotConnectorHealthState>): void {
    this.#health = {
      ...this.#health,
      ...patch,
    };
    this.#callbacks.onHealthChange(this.getHealth());
  }

  #sanitizeError(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    return redactConnectorSecrets(raw, this.#redactValues).slice(0, 512);
  }

  async #postSlackJson(
    method: string,
    token: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<SlackApiResponse> {
    const resp = await this.#fetch(`${this.apiBaseUrl}/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body ?? {}),
      ...(signal ? { signal } : {}),
    });
    if (!resp.ok) {
      throw new Error(`Slack API ${method} HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as SlackApiResponse;
    if (json.ok === false) {
      throw new Error(`Slack API ${method} error: ${json.error ?? "unknown_error"}`);
    }
    return json;
  }

  async #postSlackForm(
    method: string,
    token: string,
    params: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<SlackApiResponse> {
    const encoded = new URLSearchParams(params);
    const resp = await this.#fetch(`${this.apiBaseUrl}/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: encoded.toString(),
      ...(signal ? { signal } : {}),
    });
    if (!resp.ok) {
      throw new Error(`Slack API ${method} HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as SlackApiResponse;
    if (json.ok === false) {
      throw new Error(`Slack API ${method} error: ${json.error ?? "unknown_error"}`);
    }
    return json;
  }

  async probe(signal?: AbortSignal): Promise<BotConnectorProbeResult> {
    const startedAt = Date.now();
    const botToken = this.#secrets.botToken?.trim();
    if (!botToken) {
      return {
        ok: false,
        latencyMs: 0,
        detail: "Missing Slack botToken (xoxb-...)",
      };
    }

    const appToken = this.#secrets.appToken?.trim();
    if (appToken !== undefined && appToken.length > 0 && !appToken.startsWith("xapp-")) {
      return {
        ok: false,
        latencyMs: 0,
        detail: "Invalid Slack appToken format (expected xapp-...)",
      };
    }

    try {
      const auth = await this.#postSlackJson("auth.test", botToken, {}, signal);
      if (auth.user_id && !this.#resolvedBotUserId) {
        this.#resolvedBotUserId = auth.user_id;
      }

      if (appToken) {
        await this.#postSlackJson("apps.connections.open", appToken, {}, signal);
      }

      const latencyMs = Math.max(0, Date.now() - startedAt);
      const userLabel = auth.user ?? auth.user_id ?? "bot";
      const teamLabel = auth.team ? ` @ ${auth.team}` : "";
      return {
        ok: true,
        latencyMs,
        detail: `Slack connected (${userLabel}${teamLabel}${appToken ? ", Socket Mode ready" : ""})`,
      };
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        ok: false,
        latencyMs,
        detail: this.#sanitizeError(err),
      };
    }
  }

  async start(signal?: AbortSignal): Promise<void> {
    await this.stop();
    if (!this.#record.enabled) {
      this.#updateHealth({ status: "disabled", statusMessage: null });
      return;
    }

    const appToken = this.#secrets.appToken?.trim();
    const botToken = this.#secrets.botToken?.trim();
    if (!appToken || !botToken) {
      const detail = "Slack Socket Mode requires both appToken (xapp-...) and botToken (xoxb-...)";
      this.#updateHealth({ status: "error", statusMessage: detail });
      throw new Error(detail);
    }

    const runAbort = new AbortController();
    this.#runAbort = runAbort;
    if (signal) {
      if (signal.aborted) {
        runAbort.abort();
        return;
      }
      signal.addEventListener("abort", () => runAbort.abort(), { once: true });
    }

    this.#updateHealth({ status: "connecting", statusMessage: null });

    // Best-effort resolve botUserId via auth.test if not configured explicitly
    if (!this.#resolvedBotUserId) {
      try {
        const auth = await this.#postSlackJson("auth.test", botToken, {}, runAbort.signal);
        if (auth.user_id) {
          this.#resolvedBotUserId = auth.user_id;
        }
      } catch {
        // Non-fatal if test server only mocks apps.connections.open
      }
    }

    let firstSocketSettled = false;
    let resolveFirstOpen!: () => void;
    let rejectFirstOpen!: (err: unknown) => void;
    const firstOpenPromise = new Promise<void>((resolve, reject) => {
      resolveFirstOpen = resolve;
      rejectFirstOpen = reject;
    });

    this.#socketLoopPromise = this.#runSocketModeLoop(
      appToken,
      runAbort.signal,
      () => {
        if (!firstSocketSettled) {
          firstSocketSettled = true;
          resolveFirstOpen();
        }
      },
      (err) => {
        if (!firstSocketSettled) {
          firstSocketSettled = true;
          rejectFirstOpen(err);
        }
      },
    );

    await firstOpenPromise;
  }

  async #runSocketModeLoop(
    appToken: string,
    signal: AbortSignal,
    onFirstConnected: () => void,
    onFirstError: (err: unknown) => void,
  ): Promise<void> {
    let attempt = 0;
    let isFirstAttempt = true;

    while (!signal.aborted) {
      try {
        const connInfo = await this.#postSlackJson(
          "apps.connections.open",
          appToken,
          {},
          signal,
        );
        const wsUrl = connInfo.url?.trim();
        if (!wsUrl) {
          throw new Error("Slack apps.connections.open did not return a WebSocket URL");
        }

        await this.#connectAndPumpSocket(wsUrl, signal, () => {
          attempt = 0;
          this.#updateHealth({
            status: "connected",
            statusMessage: null,
            lastConnectedAt: Date.now(),
          });
          if (isFirstAttempt) {
            isFirstAttempt = false;
            onFirstConnected();
          }
        });
      } catch (err) {
        if (signal.aborted) break;
        const msg = this.#sanitizeError(err);
        this.#updateHealth({
          status: "error",
          statusMessage: msg,
        });
        if (isFirstAttempt) {
          isFirstAttempt = false;
          onFirstError(err);
          break;
        }
        attempt += 1;
        const delayMs = Math.min(
          this.#reconnectBaseDelayMs * 2 ** Math.min(attempt - 1, 5),
          30_000,
        );
        await sleepWithAbort(delayMs, signal);
      }
    }
  }

  async #connectAndPumpSocket(
    wsUrl: string,
    signal: AbortSignal,
    onOpen: () => void,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let opened = false;
      let settled = false;
      const ws = new WebSocket(wsUrl);
      this.#activeWs = ws;

      const finish = (err?: unknown): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (this.#activeWs === ws) {
          this.#activeWs = null;
        }
        if (err !== undefined) {
          reject(err instanceof Error ? err : new Error(String(err)));
        } else {
          resolve();
        }
      };

      const onAbort = (): void => {
        try {
          ws.close(1000, "Connector stopped");
        } catch {
          ws.terminate();
        }
        finish();
      };

      signal.addEventListener("abort", onAbort, { once: true });

      // Attach message handler BEFORE open resolves so immediate `hello` frames are never missed
      ws.on("message", (rawData) => {
        const text =
          typeof rawData === "string"
            ? rawData
            : Buffer.isBuffer(rawData)
              ? rawData.toString("utf8")
              : Array.isArray(rawData)
                ? Buffer.concat(rawData).toString("utf8")
                : Buffer.from(rawData).toString("utf8");
        void this.#handleSocketFrame(ws, text);
      });

      ws.once("open", () => {
        opened = true;
        onOpen();
      });

      ws.once("close", () => {
        if (!opened) {
          finish(new Error("Slack Socket Mode WebSocket closed before opening"));
        } else {
          finish();
        }
      });

      ws.once("error", (err) => {
        if (!opened) {
          finish(err);
        } else {
          try {
            ws.close();
          } catch {
            ws.terminate();
          }
          finish(err);
        }
      });
    });
  }

  async #handleSocketFrame(ws: WebSocket, rawText: string): Promise<void> {
    let frame: unknown;
    try {
      frame = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!isPlainObject(frame)) return;

    const frameType = typeof frame["type"] === "string" ? frame["type"] : "";
    const envelopeId =
      typeof frame["envelope_id"] === "string" ? frame["envelope_id"] : undefined;

    if (frameType === "hello") {
      this.#updateHealth({
        status: "connected",
        statusMessage: null,
        lastConnectedAt: Date.now(),
      });
      return;
    }

    if (frameType === "disconnect") {
      // Graceful Slack Socket Mode rotation request (`refresh_requested` / `warning`)
      if (envelopeId && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ envelope_id: envelopeId }));
      }
      try {
        ws.close(1000, "Slack requested disconnect");
      } catch {
        ws.terminate();
      }
      return;
    }

    // Immediately ACK all Socket Mode envelopes before processing
    if (envelopeId && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ envelope_id: envelopeId }));
    }

    const payload = isPlainObject(frame["payload"]) ? frame["payload"] : undefined;
    if (!payload) return;

    if (frameType === "events_api") {
      await this.#handleEventsApiPayload(envelopeId, payload);
      return;
    }

    if (frameType === "interactive") {
      await this.#handleInteractivePayload(envelopeId, payload);
    }
  }

  async #handleEventsApiPayload(
    envelopeId: string | undefined,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const event = isPlainObject(payload["event"]) ? payload["event"] : undefined;
    if (!event) return;

    const eventType = typeof event["type"] === "string" ? event["type"] : "";
    if (eventType !== "app_mention" && eventType !== "message") {
      return;
    }

    // Ignore bot messages and own user ID to prevent infinite self-loops
    if (event["bot_id"] !== undefined && event["bot_id"] !== null && event["bot_id"] !== "") {
      return;
    }
    const subtype = typeof event["subtype"] === "string" ? event["subtype"] : undefined;
    if (
      subtype !== undefined &&
      subtype !== "file_share" &&
      subtype !== "thread_broadcast"
    ) {
      return;
    }

    const senderId = typeof event["user"] === "string" ? event["user"].trim() : "";
    if (!senderId) return;
    if (this.#resolvedBotUserId && senderId === this.#resolvedBotUserId) {
      return;
    }

    const channelId =
      typeof event["channel"] === "string" ? event["channel"].trim() : "";
    if (!channelId) return;

    const channelType =
      typeof event["channel_type"] === "string" ? event["channel_type"] : "";
    const isDirect = channelType === "im" || channelId.startsWith("D");
    const rawThreadTs =
      typeof event["thread_ts"] === "string" && event["thread_ts"].trim().length > 0
        ? event["thread_ts"].trim()
        : undefined;
    const rawTs =
      typeof event["ts"] === "string" && event["ts"].trim().length > 0
        ? event["ts"].trim()
        : undefined;
    const isThread = rawThreadTs !== undefined;

    if (!this.#resolvedBotUserId && !isDirect) {
      const botToken = this.#secrets.botToken?.trim();
      if (botToken) {
        try {
          const auth = await this.#postSlackJson("auth.test", botToken, {}, this.#runAbort?.signal);
          if (auth.user_id) {
            this.#resolvedBotUserId = auth.user_id;
          }
        } catch {
          // Best-effort lazy auth.test fallback
        }
      }
    }

    const text = typeof event["text"] === "string" ? event["text"].trim() : "";
    const mentionsBot =
      eventType === "app_mention" ||
      (this.#resolvedBotUserId !== undefined &&
        text.includes(`<@${this.#resolvedBotUserId}>`));

    if (eventType === "message") {
      const requireMention = this.#slackConfig.requireChannelMention !== false;
      if (!isDirect && !isThread && requireMention) {
        return;
      }
    }

    const threadId = rawThreadTs ?? rawTs;
    const chatType: "direct" | "group" = isDirect ? "direct" : "group";
    const messageId = rawTs ?? envelopeId ?? randomUUID();
    const timestamp = parseSlackTimestampMs(rawTs);

    const replyToken: BotConnectorReplyToken = {
      connectorId: this.id,
      kind: "slack",
      chatId: channelId,
      chatType,
      ...(threadId !== undefined ? { threadId } : {}),
      ...(rawTs !== undefined ? { replyToMessageId: rawTs } : {}),
      ...(threadId !== undefined ? { ephemeral: { thread_ts: threadId } } : {}),
    };

    this.#updateHealth({ lastEventAt: Date.now() });
    await this.#callbacks.onInboundMessage({
      connectorId: this.id,
      kind: "slack",
      messageId,
      chatId: channelId,
      chatType,
      ...(threadId !== undefined ? { threadId } : {}),
      senderId,
      text,
      mentionsBot,
      timestamp,
      replyToken,
    });
  }

  async #handleInteractivePayload(
    envelopeId: string | undefined,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.#callbacks.onCardAction) return;
    if (payload["type"] !== "block_actions") return;
    const actions = Array.isArray(payload["actions"]) ? payload["actions"] : [];
    if (actions.length === 0) return;

    const userObj = isPlainObject(payload["user"]) ? payload["user"] : undefined;
    const senderId =
      typeof userObj?.["id"] === "string" ? userObj["id"].trim() : "";
    if (!senderId) return;
    const senderName =
      typeof userObj?.["name"] === "string"
        ? userObj["name"]
        : typeof userObj?.["username"] === "string"
          ? userObj["username"]
          : undefined;

    const channelObj = isPlainObject(payload["channel"])
      ? payload["channel"]
      : undefined;
    const containerObj = isPlainObject(payload["container"])
      ? payload["container"]
      : undefined;
    const channelId =
      (typeof channelObj?.["id"] === "string" ? channelObj["id"] : undefined) ??
      (typeof containerObj?.["channel_id"] === "string"
        ? containerObj["channel_id"]
        : undefined);

    const messageObj = isPlainObject(payload["message"])
      ? payload["message"]
      : undefined;
    const threadTs =
      (typeof messageObj?.["thread_ts"] === "string"
        ? messageObj["thread_ts"]
        : undefined) ??
      (typeof messageObj?.["ts"] === "string" ? messageObj["ts"] : undefined);

    const now = Date.now();
    this.#updateHealth({ lastEventAt: now });

    for (const rawAction of actions) {
      if (!isPlainObject(rawAction)) continue;
      const actionKey =
        typeof rawAction["action_id"] === "string"
          ? rawAction["action_id"]
          : "";
      if (!actionKey) continue;

      let taskId =
        typeof rawAction["block_id"] === "string"
          ? rawAction["block_id"]
          : undefined;
      let parsedValues: Record<string, unknown> | undefined;

      if (typeof rawAction["value"] === "string" && rawAction["value"].length > 0) {
        try {
          const parsed: unknown = JSON.parse(rawAction["value"]);
          if (isPlainObject(parsed)) {
            parsedValues = parsed;
            if (typeof parsed["taskId"] === "string") {
              taskId = parsed["taskId"];
            }
          } else {
            parsedValues = { value: rawAction["value"] };
          }
        } catch {
          parsedValues = { value: rawAction["value"] };
        }
      }

      const replyToken: BotConnectorReplyToken | undefined = channelId
        ? {
            connectorId: this.id,
            kind: "slack",
            chatId: channelId,
            chatType: channelId.startsWith("D") ? "direct" : "group",
            ...(threadTs !== undefined ? { threadId: threadTs } : {}),
            ...(threadTs !== undefined
              ? { ephemeral: { thread_ts: threadTs } }
              : {}),
          }
        : undefined;

      await this.#callbacks.onCardAction({
        connectorId: this.id,
        kind: "slack",
        eventId: envelopeId ?? `slack-act:${randomUUID()}`,
        actionKey,
        ...(taskId !== undefined ? { taskId } : {}),
        senderId,
        ...(senderName !== undefined ? { senderName } : {}),
        ...(parsedValues !== undefined ? { values: parsedValues } : {}),
        timestamp: now,
        ...(replyToken !== undefined ? { replyToken } : {}),
      });
    }
  }

  async sendMessage(
    msg: BotConnectorOutboundMessage,
    signal?: AbortSignal,
  ): Promise<{ messageId?: string }> {
    const botToken = this.#secrets.botToken?.trim();
    if (!botToken) {
      throw new Error("Missing Slack botToken for chat.postMessage");
    }

    const threadTs =
      msg.threadId ??
      msg.replyToken?.threadId ??
      msg.replyToken?.ephemeral?.["thread_ts"];

    const postBody: Record<string, unknown> = {
      channel: msg.chatId,
      text: msg.text || (msg.card ? `${msg.card.title}\n${msg.card.body}` : ""),
      ...(threadTs !== undefined ? { thread_ts: threadTs } : {}),
      ...(msg.card !== undefined ? { blocks: buildSlackCardBlocks(msg.card) } : {}),
    };

    const postResp = await this.#postSlackJson(
      "chat.postMessage",
      botToken,
      postBody,
      signal,
    );

    if (msg.attachments && msg.attachments.length > 0) {
      for (const att of msg.attachments) {
        await this.#uploadAttachment(botToken, msg.chatId, threadTs, att, signal);
      }
    }

    return {
      ...(postResp.ts !== undefined ? { messageId: postResp.ts } : {}),
    };
  }

  async #uploadAttachment(
    botToken: string,
    channelId: string,
    threadTs: string | undefined,
    attachment: BotConnectorOutboundAttachment,
    signal?: AbortSignal,
  ): Promise<void> {
    let fileBytes: Buffer;
    if (attachment.data) {
      fileBytes = attachment.data;
    } else if (attachment.filePath) {
      fileBytes = await readFile(attachment.filePath);
    } else {
      throw new Error(
        `Attachment '${attachment.filename}' has neither data nor filePath`,
      );
    }

    const urlResp = await this.#postSlackForm(
      "files.getUploadURLExternal",
      botToken,
      {
        filename: attachment.filename,
        length: String(fileBytes.byteLength),
      },
      signal,
    );

    if (!urlResp.upload_url || !urlResp.file_id) {
      throw new Error(
        "Slack files.getUploadURLExternal did not return upload_url and file_id",
      );
    }

    const uploadPut = await this.#fetch(urlResp.upload_url, {
      method: "POST",
      headers: {
        "Content-Type": attachment.mimeType ?? "application/octet-stream",
      },
      body: new Uint8Array(fileBytes),
      ...(signal ? { signal } : {}),
    });
    if (!uploadPut.ok) {
      throw new Error(
        `Slack external file upload failed with HTTP ${uploadPut.status}`,
      );
    }

    await this.#postSlackJson(
      "files.completeUploadExternal",
      botToken,
      {
        files: [{ id: urlResp.file_id, title: attachment.filename }],
        channel_id: channelId,
        ...(threadTs !== undefined ? { thread_ts: threadTs } : {}),
      },
      signal,
    );
  }

  async stop(): Promise<void> {
    if (this.#runAbort) {
      this.#runAbort.abort();
      this.#runAbort = null;
    }
    if (this.#activeWs) {
      try {
        this.#activeWs.close(1000, "Connector stopped");
      } catch {
        this.#activeWs.terminate();
      }
      this.#activeWs = null;
    }
    const loop = this.#socketLoopPromise;
    this.#socketLoopPromise = null;
    if (loop) {
      await loop.catch(() => undefined);
    }
    this.#updateHealth({
      status: this.#record.enabled ? "idle" : "disabled",
      statusMessage: null,
    });
  }
}
