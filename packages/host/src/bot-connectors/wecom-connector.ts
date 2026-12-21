import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import WebSocket, { type RawData } from "ws";
import type { BotConnectorId, BotWeComConnectorConfig } from "@orbis/protocol";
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

const DEFAULT_WECOM_WS_URL = "wss://openws.work.weixin.qq.com";
const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const UPLOAD_CHUNK_RAW_BYTES = 512 * 1024;
const PROACTIVE_LIMIT_PER_MINUTE = 30;
const PROACTIVE_LIMIT_PER_HOUR = 1_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const RPC_TIMEOUT_MS = 15_000;

export interface WeComConnectorDeps {
  fetchImpl?: typeof fetch;
  wsFactory?: (url: string) => WebSocket;
  reconnectBaseMs?: number;
  heartbeatMs?: number;
}

interface PendingRpc {
  resolve: (frame: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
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

function decodeWeComAesKey(aesKeyRaw: string): Buffer {
  const trimmed = aesKeyRaw.trim().replace(/-/g, "+").replace(/_/g, "/");
  const mod = trimmed.length % 4;
  const padded = mod === 0 ? trimmed : trimmed + "=".repeat(4 - mod);
  const key = Buffer.from(padded, "base64");
  if (key.length !== 32) {
    throw new Error(`Invalid WeCom aeskey: expected 32 decoded bytes, got ${key.length}`);
  }
  return key;
}

/**
 * Decrypts WeCom AI Bot AES-256-CBC encrypted media buffers.
 *
 * WeCom `aeskey` is a Base64-encoded 32-byte key (often 43 chars without trailing `=`);
 * IV is the first 16 bytes of that 32-byte key. Supports both standard 16-byte PKCS#7
 * and WeCom 32-byte block PKCS#7 padding (`1..32` pad bytes).
 */
export function decryptWeComMedia(encrypted: Buffer, aesKeyRaw: string): Buffer {
  if (encrypted.length === 0 || encrypted.length % 16 !== 0) {
    throw new Error(`Invalid WeCom encrypted media length: ${encrypted.length}`);
  }
  const key = decodeWeComAesKey(aesKeyRaw);
  const iv = key.subarray(0, 16);
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  if (decrypted.length === 0) {
    throw new Error("Decrypted WeCom media buffer is empty");
  }
  const padLen = decrypted[decrypted.length - 1];
  if (padLen === undefined || padLen < 1 || padLen > 32 || padLen > decrypted.length) {
    throw new Error(`Invalid PKCS#7 padding length in WeCom media: ${String(padLen)}`);
  }
  for (let i = decrypted.length - padLen; i < decrypted.length; i += 1) {
    if (decrypted[i] !== padLen) {
      throw new Error("Corrupted PKCS#7 padding bytes in WeCom media");
    }
  }
  return Buffer.from(decrypted.subarray(0, decrypted.length - padLen));
}

function resolveWeComMediaType(att: BotConnectorOutboundAttachment): "image" | "file" | "voice" | "video" {
  const mime = att.mimeType?.toLowerCase() ?? "";
  if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp)$/i.test(att.filename)) {
    return "image";
  }
  if (mime.startsWith("video/") || /\.(mp4|mov|webm)$/i.test(att.filename)) {
    return "video";
  }
  if (mime.startsWith("audio/") || /\.(amr|mp3|wav|ogg)$/i.test(att.filename)) {
    return "voice";
  }
  return "file";
}

function buildWeComTemplateCard(
  card: NonNullable<BotConnectorOutboundMessage["card"]>,
): Record<string, unknown> {
  const buttons = card.buttons ?? [];
  const hasButtons = buttons.length > 0;
  return {
    card_type: hasButtons ? "button_interaction" : "text_notice",
    main_title: {
      title: card.title,
    },
    sub_title_text: card.body,
    task_id: card.taskId,
    ...(hasButtons
      ? {
          button_list: buttons.map((btn) => ({
            text: btn.label,
            key: btn.id,
            style: btn.tone === "primary" ? 1 : btn.tone === "danger" ? 3 : 2,
          })),
        }
      : {}),
  };
}

export class WeComConnectorAdapter implements BotConnectorAdapter {
  readonly id: BotConnectorId;
  readonly kind = "wecom" as const;

  readonly #record: PersistedBotConnectorRecord;
  readonly #config: BotWeComConnectorConfig;
  readonly #secrets: StoredConnectorSecrets;
  readonly #callbacks: BotConnectorAdapterCallbacks;
  readonly #fetchImpl: typeof fetch;
  readonly #wsFactory: (url: string) => WebSocket;
  readonly #reconnectBaseMs: number;
  readonly #heartbeatMs: number;
  readonly #wsUrl: string;

  readonly #pendingRpcs = new Map<string, PendingRpc>();
  readonly #reqSerialQueues = new Map<string, Promise<void>>();
  readonly #proactiveWindows = new Map<string, number[]>();

  #health: BotConnectorHealthState;
  #ws: WebSocket | null = null;
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #runAbort: AbortController | null = null;
  #missedHeartbeats = 0;
  #reconnectAttempt = 0;
  #started = false;
  #stopping = false;
  #authFailed = false;

  constructor(
    record: PersistedBotConnectorRecord,
    secrets: StoredConnectorSecrets,
    callbacks: BotConnectorAdapterCallbacks,
    deps?: WeComConnectorDeps,
  ) {
    if (record.config.kind !== "wecom") {
      throw new Error(`WeComConnectorAdapter expected config.kind="wecom", got "${record.config.kind}"`);
    }
    this.id = record.id;
    this.#record = record;
    this.#config = record.config;
    this.#secrets = secrets;
    this.#callbacks = callbacks;
    this.#fetchImpl = deps?.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#wsFactory = deps?.wsFactory ?? ((url: string) => new WebSocket(url));
    this.#reconnectBaseMs = deps?.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.#heartbeatMs = deps?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.#wsUrl = record.config.wsUrl?.trim() || DEFAULT_WECOM_WS_URL;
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
    const secret = this.#secrets.botSecret?.trim();
    if (!secret) {
      return {
        ok: false,
        latencyMs: 0,
        detail: "Missing WeCom botSecret",
      };
    }

    const ws = this.#wsFactory(this.#wsUrl);
    const reqId = this.#newReqId("probe");

    return new Promise<BotConnectorProbeResult>((resolve) => {
      let settled = false;
      const finish = (result: BotConnectorProbeResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        try {
          ws.close(1000, "probe_done");
        } catch {
          // ignore
        }
        resolve(result);
      };

      const onAbort = () => {
        finish({
          ok: false,
          latencyMs: Math.max(0, Date.now() - startedAt),
          detail: "WeCom probe aborted",
        });
      };

      const timeout = setTimeout(() => {
        finish({
          ok: false,
          latencyMs: Math.max(0, Date.now() - startedAt),
          detail: "WeCom probe timed out",
        });
      }, RPC_TIMEOUT_MS);

      signal?.addEventListener("abort", onAbort, { once: true });

      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            cmd: "aibot_subscribe",
            headers: { req_id: reqId },
            body: {
              bot_id: this.#config.botId,
              secret,
            },
          }),
        );
      });

      ws.on("message", (raw: RawData) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawDataToString(raw));
        } catch {
          return;
        }
        const frame = asRecord(parsed);
        if (!frame) return;
        const frameReqId = asString(asRecord(frame.headers)?.req_id);
        if (frameReqId && frameReqId !== reqId) return;
        const errcode = typeof frame.errcode === "number" ? frame.errcode : 0;
        const latencyMs = Math.max(0, Date.now() - startedAt);
        if (errcode === 0) {
          finish({
            ok: true,
            latencyMs,
            detail: "WeCom aibot_subscribe succeeded",
          });
        } else {
          const errmsg = asString(frame.errmsg) || `errcode=${errcode}`;
          finish({
            ok: false,
            latencyMs,
            detail: `WeCom auth failed: ${errmsg}`.slice(0, 512),
          });
        }
      });

      ws.on("error", (err: Error) => {
        finish({
          ok: false,
          latencyMs: Math.max(0, Date.now() - startedAt),
          detail: `WeCom WebSocket error: ${err.message}`.slice(0, 512),
        });
      });

      ws.on("close", (code: number) => {
        finish({
          ok: false,
          latencyMs: Math.max(0, Date.now() - startedAt),
          detail: `WeCom WebSocket closed (${code}) before subscribe ack`,
        });
      });
    });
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
    this.#authFailed = false;
    this.#started = true;
    this.#clearTimers();
    this.#updateHealth({ status: "connecting", statusMessage: null });

    try {
      await this.#connectAndSubscribe(runAbort.signal);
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
    this.#rejectAllPendingRpcs(new Error("WeCom connector stopped"));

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
    const passiveReqId = msg.replyToken?.ephemeral?.reqId?.trim() || undefined;
    let lastId: string | undefined;

    if (passiveReqId) {
      const hasText = msg.text.trim().length > 0;
      if (msg.card && !hasText) {
        await this.#enqueueOnReqId(passiveReqId, async () => {
          await this.#sendFrame({
            cmd: "aibot_respond_msg",
            headers: { req_id: passiveReqId },
            body: {
              msgtype: "template_card",
              template_card: buildWeComTemplateCard(msg.card!),
            },
          });
        });
        lastId = passiveReqId;
      } else if (hasText || !msg.attachments || msg.attachments.length === 0) {
        const streamId = msg.stream?.streamId ?? `stream_${randomBytes(6).toString("hex")}`;
        const finish = msg.stream?.finish ?? true;
        await this.#enqueueOnReqId(passiveReqId, async () => {
          await this.#sendFrame({
            cmd: "aibot_respond_msg",
            headers: { req_id: passiveReqId },
            body: {
              msgtype: "stream",
              stream: {
                id: streamId,
                finish,
                content: msg.text,
              },
              ...(msg.card ? { template_card: buildWeComTemplateCard(msg.card) } : {}),
            },
          });
        });
        lastId = streamId;
      }
    } else {
      const chatId = msg.chatId || msg.replyToken?.chatId || "";
      if (!chatId) {
        throw new Error("WeCom proactive sendMessage requires chatId");
      }
      const hasText = msg.text.trim().length > 0;
      if (msg.card && !hasText) {
        this.#consumeProactiveQuota(chatId);
        const reqId = this.#newReqId("send");
        await this.#enqueueOnReqId(reqId, async () => {
          await this.#sendFrame({
            cmd: "aibot_send_msg",
            headers: { req_id: reqId },
            body: {
              chatid: chatId,
              msgtype: "template_card",
              template_card: buildWeComTemplateCard(msg.card!),
            },
          });
        });
        lastId = reqId;
      } else if (hasText || !msg.attachments || msg.attachments.length === 0) {
        this.#consumeProactiveQuota(chatId);
        const reqId = this.#newReqId("send");
        await this.#enqueueOnReqId(reqId, async () => {
          await this.#sendFrame({
            cmd: "aibot_send_msg",
            headers: { req_id: reqId },
            body: {
              chatid: chatId,
              msgtype: "markdown",
              markdown: {
                content: msg.text,
              },
            },
          });
        });
        lastId = reqId;

        if (msg.card) {
          this.#consumeProactiveQuota(chatId);
          const cardReqId = this.#newReqId("send_card");
          await this.#enqueueOnReqId(cardReqId, async () => {
            await this.#sendFrame({
              cmd: "aibot_send_msg",
              headers: { req_id: cardReqId },
              body: {
                chatid: chatId,
                msgtype: "template_card",
                template_card: buildWeComTemplateCard(msg.card!),
              },
            });
          });
          lastId = cardReqId;
        }
      }
    }

    if (msg.attachments && msg.attachments.length > 0) {
      for (const att of msg.attachments) {
        const buf = await this.#resolveAttachmentBuffer(att);
        const mediaType = resolveWeComMediaType(att);
        const mediaId = await this.#uploadMediaChunked(buf, att.filename, mediaType, signal);

        if (passiveReqId) {
          await this.#enqueueOnReqId(passiveReqId, async () => {
            await this.#sendFrame({
              cmd: "aibot_respond_msg",
              headers: { req_id: passiveReqId },
              body: {
                msgtype: mediaType,
                [mediaType]: { media_id: mediaId },
              },
            });
          });
          lastId = mediaId;
        } else {
          const chatId = msg.chatId || msg.replyToken?.chatId || "";
          if (!chatId) {
            throw new Error("WeCom proactive media sendMessage requires chatId");
          }
          this.#consumeProactiveQuota(chatId);
          const reqId = this.#newReqId("send_media");
          await this.#enqueueOnReqId(reqId, async () => {
            await this.#sendFrame({
              cmd: "aibot_send_msg",
              headers: { req_id: reqId },
              body: {
                chatid: chatId,
                msgtype: mediaType,
                [mediaType]: { media_id: mediaId },
              },
            });
          });
          lastId = mediaId;
        }
      }
    }

    return {
      ...(lastId !== undefined ? { messageId: lastId } : {}),
    };
  }

  #newReqId(prefix: string): string {
    return `${prefix}_${Date.now()}_${randomBytes(4).toString("hex")}`;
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

  #clearTimers(): void {
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  #rejectAllPendingRpcs(err: Error): void {
    for (const [reqId, pending] of this.#pendingRpcs) {
      clearTimeout(pending.timer);
      this.#pendingRpcs.delete(reqId);
      pending.reject(err);
    }
  }

  #consumeProactiveQuota(chatId: string, nowMs: number = Date.now()): void {
    const hourCutoff = nowMs - HOUR_MS;
    const minCutoff = nowMs - MINUTE_MS;
    const existing = this.#proactiveWindows.get(chatId) ?? [];
    const withinHour = existing.filter((ts) => ts > hourCutoff);

    let withinMinuteCount = 0;
    for (const ts of withinHour) {
      if (ts > minCutoff) {
        withinMinuteCount += 1;
      }
    }

    if (withinMinuteCount >= PROACTIVE_LIMIT_PER_MINUTE) {
      this.#proactiveWindows.set(chatId, withinHour);
      throw new Error(
        `WeCom proactive send rate limit exceeded for chat "${chatId}": max ${PROACTIVE_LIMIT_PER_MINUTE}/minute`,
      );
    }
    if (withinHour.length >= PROACTIVE_LIMIT_PER_HOUR) {
      this.#proactiveWindows.set(chatId, withinHour);
      throw new Error(
        `WeCom proactive send rate limit exceeded for chat "${chatId}": max ${PROACTIVE_LIMIT_PER_HOUR}/hour`,
      );
    }

    withinHour.push(nowMs);
    this.#proactiveWindows.set(chatId, withinHour);
  }

  #enqueueOnReqId<T>(reqId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.#reqSerialQueues.get(reqId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.#reqSerialQueues.set(reqId, tail);
    void tail.finally(() => {
      if (this.#reqSerialQueues.get(reqId) === tail) {
        this.#reqSerialQueues.delete(reqId);
      }
    });
    return next;
  }

  async #sendFrame(frame: Record<string, unknown>): Promise<void> {
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("WeCom WebSocket is not connected");
    }
    const payload = JSON.stringify(frame);
    await new Promise<void>((resolve, reject) => {
      ws.send(payload, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async #sendRpc(
    cmd: string,
    body: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const reqId = this.#newReqId(cmd);
    return this.#enqueueOnReqId(reqId, async () => {
      if (signal?.aborted) {
        throw new Error(`WeCom ${cmd} aborted`);
      }
      const responsePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
        const onAbort = () => {
          const pending = this.#pendingRpcs.get(reqId);
          if (pending) {
            clearTimeout(pending.timer);
            this.#pendingRpcs.delete(reqId);
          }
          reject(new Error(`WeCom ${cmd} aborted`));
        };

        const timer = setTimeout(() => {
          this.#pendingRpcs.delete(reqId);
          signal?.removeEventListener("abort", onAbort);
          reject(new Error(`WeCom ${cmd} timed out after ${RPC_TIMEOUT_MS}ms`));
        }, RPC_TIMEOUT_MS);

        signal?.addEventListener("abort", onAbort, { once: true });

        this.#pendingRpcs.set(reqId, {
          resolve: (resFrame) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(resFrame);
          },
          reject: (err) => {
            signal?.removeEventListener("abort", onAbort);
            reject(err);
          },
          timer,
        });
      });

      try {
        await this.#sendFrame({
          cmd,
          headers: { req_id: reqId },
          ...(body !== undefined ? { body } : {}),
        });
      } catch (err) {
        const pending = this.#pendingRpcs.get(reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this.#pendingRpcs.delete(reqId);
        }
        throw err;
      }

      return responsePromise;
    });
  }

  async #connectAndSubscribe(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new Error("WeCom start aborted");
    }
    const secret = this.#secrets.botSecret?.trim();
    if (!secret) {
      this.#authFailed = true;
      throw new Error("WeCom botSecret is not configured");
    }

    const ws = this.#wsFactory(this.#wsUrl);
    this.#ws = ws;

    await new Promise<void>((resolve, reject) => {
      let opened = false;

      const onAbort = () => {
        cleanup();
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error("WeCom WebSocket connection aborted"));
      };

      const onOpen = () => {
        opened = true;
        cleanup();
        resolve();
      };

      const onError = (err: Error) => {
        if (opened) return;
        cleanup();
        reject(err);
      };

      const onClose = (code: number, reasonBuf: Buffer) => {
        if (opened) return;
        cleanup();
        const reason = reasonBuf.toString("utf8");
        reject(new Error(`WeCom WebSocket closed before open (${code}${reason ? `: ${reason}` : ""})`));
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

    this.#attachSocketListeners(ws);

    const ack = await this.#sendRpc(
      "aibot_subscribe",
      {
        bot_id: this.#config.botId,
        secret,
      },
      signal,
    );

    const errcode = typeof ack.errcode === "number" ? ack.errcode : 0;
    if (errcode !== 0) {
      const errmsg = asString(ack.errmsg) || `WeCom subscribe failed (errcode=${errcode})`;
      const permanentAuthCodes = new Set([40001, 40013, 40014, 40056, 41001, 41002, 48001, 60011, 60020]);
      if (
        permanentAuthCodes.has(errcode) ||
        /invalid\s+(bot_id|secret|credential|token)/i.test(errmsg)
      ) {
        this.#authFailed = true;
      }
      this.#updateHealth({
        status: "error",
        statusMessage: errmsg.slice(0, 512),
      });
      try {
        ws.close(1008, "auth_failed");
      } catch {
        // ignore
      }
      throw new Error(errmsg);
    }

    if (this.#stopping || !this.#started || signal?.aborted) {
      try {
        ws.close(1000, "orbis_stop");
      } catch {
        // ignore
      }
      throw new Error("WeCom start aborted");
    }

    this.#reconnectAttempt = 0;
    this.#missedHeartbeats = 0;
    this.#updateHealth({
      status: "connected",
      statusMessage: null,
      lastConnectedAt: Date.now(),
    });
    this.#startHeartbeatLoop(ws);
  }

  #attachSocketListeners(ws: WebSocket): void {
    ws.on("message", (raw: RawData) => {
      this.#missedHeartbeats = 0;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToString(raw));
      } catch {
        return;
      }
      const frame = asRecord(parsed);
      if (!frame) return;
      this.#handleInboundFrame(frame);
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
      if (this.#heartbeatTimer) {
        clearInterval(this.#heartbeatTimer);
        this.#heartbeatTimer = null;
      }
      this.#rejectAllPendingRpcs(new Error("WeCom WebSocket closed"));
      if (this.#stopping || !this.#started || this.#authFailed) {
        return;
      }
      this.#scheduleReconnect();
    });
  }

  #startHeartbeatLoop(ws: WebSocket): void {
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    this.#heartbeatTimer = setInterval(() => {
      if (this.#ws !== ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (this.#missedHeartbeats >= 2) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      this.#missedHeartbeats += 1;
      const reqId = this.#newReqId("ping");
      void this.#sendFrame({
        cmd: "ping",
        headers: { req_id: reqId },
      }).catch(() => {
        // close handler will schedule reconnect
      });
    }, this.#heartbeatMs);
    this.#heartbeatTimer.unref?.();
  }

  #scheduleReconnect(): void {
    if (this.#stopping || !this.#started || this.#authFailed || this.#reconnectTimer) {
      return;
    }
    const delayMs = Math.min(
      MAX_RECONNECT_DELAY_MS,
      this.#reconnectBaseMs * 2 ** this.#reconnectAttempt,
    );
    this.#reconnectAttempt += 1;
    this.#updateHealth({
      status: "connecting",
      statusMessage: `Reconnecting in ${delayMs}ms`,
    });

    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (this.#stopping || !this.#started || this.#authFailed) return;
      void this.#connectAndSubscribe(this.#runAbort?.signal).catch((err) => {
        if (this.#stopping || !this.#started || this.#authFailed) return;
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

  #handleInboundFrame(frame: Record<string, unknown>): void {
    const cmd = asString(frame.cmd);
    const headers = asRecord(frame.headers);
    const reqId = asString(headers?.req_id);

    if (cmd !== "aibot_msg_callback" && cmd !== "aibot_event_callback" && reqId) {
      const pending = this.#pendingRpcs.get(reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this.#pendingRpcs.delete(reqId);
        pending.resolve(frame);
        return;
      }
    }

    if (cmd === "aibot_msg_callback") {
      void this.#handleMsgCallback(reqId, asRecord(frame.body) ?? {}).catch(() => {
        // keep socket alive if callback rejects
      });
      return;
    }

    if (cmd === "aibot_event_callback") {
      void this.#handleEventCallback(reqId, asRecord(frame.body) ?? {}).catch(() => {
        // keep socket alive if callback rejects
      });
    }
  }

  async #handleMsgCallback(reqId: string, body: Record<string, unknown>): Promise<void> {
    this.#touchEventAt();
    const messageId = asString(body.msgid) || reqId || randomUUID();
    const rawChatType = asString(body.chattype);
    const chatType: "direct" | "group" = rawChatType === "group" ? "group" : "direct";
    const fromObj = asRecord(body.from);
    const senderId = asString(fromObj?.userid) || "unknown";
    const senderName = asString(fromObj?.name) || asString(fromObj?.alias) || undefined;
    const chatId = asString(body.chatid) || senderId;
    const msgType = asString(body.msgtype);

    const textParts: string[] = [];
    const mediaQueue: Array<{
      url: string;
      aesKey?: string;
      filename: string;
      mimeType?: string;
    }> = [];

    if (msgType === "text") {
      const content = asString(asRecord(body.text)?.content);
      if (content) textParts.push(content);
    } else if (msgType === "voice") {
      const content = asString(asRecord(body.voice)?.content);
      if (content) textParts.push(content);
    } else if (msgType === "image") {
      const img = asRecord(body.image);
      const url = asString(img?.url);
      const aesKey = asString(img?.aeskey) || undefined;
      if (url) {
        mediaQueue.push({
          url,
          ...(aesKey !== undefined ? { aesKey } : {}),
          filename: `${messageId}.png`,
          mimeType: "image/png",
        });
      }
    } else if (msgType === "file") {
      const file = asRecord(body.file);
      const url = asString(file?.url);
      const aesKey = asString(file?.aeskey) || undefined;
      const filename = asString(file?.filename) || `${messageId}.bin`;
      if (url) {
        mediaQueue.push({
          url,
          ...(aesKey !== undefined ? { aesKey } : {}),
          filename,
          mimeType: "application/octet-stream",
        });
      }
    } else if (msgType === "mixed") {
      const mixed = asRecord(body.mixed);
      const items = Array.isArray(mixed?.msg_item) ? mixed.msg_item : [];
      let itemIdx = 0;
      for (const rawItem of items) {
        const item = asRecord(rawItem);
        if (!item) continue;
        const itemType = asString(item.msgtype);
        if (itemType === "text") {
          const content = asString(asRecord(item.text)?.content);
          if (content) textParts.push(content);
        } else if (itemType === "image") {
          const img = asRecord(item.image);
          const url = asString(img?.url);
          const aesKey = asString(img?.aeskey) || undefined;
          if (url) {
            mediaQueue.push({
              url,
              ...(aesKey !== undefined ? { aesKey } : {}),
              filename: `${messageId}_${itemIdx}.png`,
              mimeType: "image/png",
            });
          }
        } else if (itemType === "file") {
          const file = asRecord(item.file);
          const url = asString(file?.url);
          const aesKey = asString(file?.aeskey) || undefined;
          const filename = asString(file?.filename) || `${messageId}_${itemIdx}.bin`;
          if (url) {
            mediaQueue.push({
              url,
              ...(aesKey !== undefined ? { aesKey } : {}),
              filename,
              mimeType: "application/octet-stream",
            });
          }
        }
        itemIdx += 1;
      }
    }

    const quote = asRecord(body.quote);
    let quotedMsgId: string | undefined;
    if (quote) {
      quotedMsgId = asString(quote.msgid) || undefined;
      const quoteType = asString(quote.msgtype);
      if (quoteType === "text") {
        const qText = asString(asRecord(quote.text)?.content).trim();
        if (qText) {
          textParts.unshift(`> ${qText}`);
        }
      } else if (quoteType === "image") {
        const qImg = asRecord(quote.image);
        const url = asString(qImg?.url);
        const aesKey = asString(qImg?.aeskey) || undefined;
        if (url) {
          mediaQueue.push({
            url,
            ...(aesKey !== undefined ? { aesKey } : {}),
            filename: `${quotedMsgId ?? messageId}_quote.png`,
            mimeType: "image/png",
          });
        }
      } else if (quoteType === "file") {
        const qFile = asRecord(quote.file);
        const url = asString(qFile?.url);
        const aesKey = asString(qFile?.aeskey) || undefined;
        const filename = asString(qFile?.filename) || `${quotedMsgId ?? messageId}_quote.bin`;
        if (url) {
          mediaQueue.push({
            url,
            ...(aesKey !== undefined ? { aesKey } : {}),
            filename,
            mimeType: "application/octet-stream",
          });
        }
      }
    }

    const attachments: BotConnectorInboundAttachment[] = [];
    for (const item of mediaQueue) {
      const downloaded = await this.#downloadWeComMedia(item);
      if (downloaded) {
        attachments.push(downloaded);
      }
    }

    const createSec = Number(body.create_time);
    const timestamp =
      Number.isFinite(createSec) && createSec > 0
        ? createSec < 1_000_000_000_000
          ? createSec * 1000
          : createSec
        : Date.now();

    const replyToken: BotConnectorReplyToken = {
      connectorId: this.id,
      kind: "wecom",
      chatId,
      chatType,
      replyToMessageId: quotedMsgId ?? messageId,
      ...(reqId ? { ephemeral: { reqId } } : {}),
    };

    await this.#callbacks.onInboundMessage({
      connectorId: this.id,
      kind: "wecom",
      messageId,
      chatId,
      chatType,
      senderId,
      ...(senderName !== undefined ? { senderName } : {}),
      text: textParts.join("\n").trim(),
      mentionsBot: true,
      timestamp,
      ...(attachments.length > 0 ? { attachments } : {}),
      replyToken,
    });
  }

  async #handleEventCallback(reqId: string, body: Record<string, unknown>): Promise<void> {
    this.#touchEventAt();
    const event = asRecord(body.event) ?? body;
    const eventType = asString(event.eventtype) || asString(body.eventtype) || "wecom.event";
    const fromObj = asRecord(body.from);
    const senderId = asString(fromObj?.userid) || undefined;
    const chatId = asString(body.chatid) || senderId || "";
    const chatType: "direct" | "group" = asString(body.chattype) === "group" ? "group" : "direct";
    const eventId = asString(body.msgid) || reqId || randomUUID();
    const createSec = Number(body.create_time);
    const timestamp =
      Number.isFinite(createSec) && createSec > 0
        ? createSec < 1_000_000_000_000
          ? createSec * 1000
          : createSec
        : Date.now();

    if (eventType === "enter_chat") {
      const welcomeText = this.#config.welcomeText?.trim();
      if (welcomeText && reqId) {
        await this.#enqueueOnReqId(reqId, async () => {
          await this.#sendFrame({
            cmd: "aibot_respond_welcome_msg",
            headers: { req_id: reqId },
            body: {
              msgtype: "text",
              text: { content: welcomeText },
            },
          });
        });
      }
      return;
    }

    if (eventType === "template_card_event") {
      const cardEvt = asRecord(event.template_card_event) ?? {};
      const taskId = asString(cardEvt.task_id);
      const actionKey =
        asString(cardEvt.event_key) ||
        asString(asRecord(cardEvt.selected_items)?.question_key) ||
        "card_action";
      const replyToken: BotConnectorReplyToken = {
        connectorId: this.id,
        kind: "wecom",
        chatId,
        chatType,
        ephemeral: {
          reqId,
          taskId,
        },
      };

      await this.#callbacks.onCardAction?.({
        connectorId: this.id,
        kind: "wecom",
        eventId,
        actionKey,
        ...(taskId ? { taskId } : {}),
        senderId: senderId ?? "unknown",
        ...(Object.keys(cardEvt).length > 0 ? { values: cardEvt } : {}),
        timestamp,
        replyToken,
      });
      return;
    }

    const replyToken: BotConnectorReplyToken | undefined = chatId
      ? {
          connectorId: this.id,
          kind: "wecom",
          chatId,
          chatType,
          ...(reqId ? { ephemeral: { reqId } } : {}),
        }
      : undefined;

    await this.#callbacks.onInboundEvent({
      connectorId: this.id,
      kind: "wecom",
      eventId,
      eventType,
      summary: `WeCom event ${eventType}`,
      payload: body,
      ...(senderId !== undefined ? { senderId } : {}),
      timestamp,
      ...(replyToken !== undefined ? { replyToken } : {}),
    });
  }

  async #downloadWeComMedia(item: {
    url: string;
    aesKey?: string;
    filename: string;
    mimeType?: string;
  }): Promise<BotConnectorInboundAttachment | null> {
    try {
      const res = await this.#fetchImpl(item.url, { method: "GET" });
      if (!res.ok) return null;
      const maxEncryptedBytes = 26 * 1024 * 1024;
      const lenHeader = res.headers.get("content-length");
      if (lenHeader) {
        const declared = Number.parseInt(lenHeader, 10);
        if (Number.isFinite(declared) && declared > maxEncryptedBytes) return null;
      }
      let rawBuf: Buffer;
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
              if (total > maxEncryptedBytes) {
                await reader.cancel().catch(() => undefined);
                return null;
              }
              chunks.push(Buffer.from(value));
            }
          }
        } finally {
          reader.releaseLock();
        }
        rawBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
      } else {
        const ab = await res.arrayBuffer();
        if (ab.byteLength > maxEncryptedBytes) return null;
        rawBuf = Buffer.from(ab);
      }
      const data = item.aesKey ? decryptWeComMedia(rawBuf, item.aesKey) : rawBuf;
      if (data.byteLength > 25 * 1024 * 1024) return null;
      const headerMime = res.headers.get("content-type")?.split(";")[0]?.trim();
      const mimeType =
        headerMime && headerMime !== "application/octet-stream"
          ? headerMime
          : item.mimeType;
      return {
        filename: item.filename,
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

  async #uploadMediaChunked(
    buf: Buffer,
    filename: string,
    mediaType: "image" | "file" | "voice" | "video",
    signal?: AbortSignal,
  ): Promise<string> {
    const totalChunks = Math.max(1, Math.ceil(buf.length / UPLOAD_CHUNK_RAW_BYTES));
    const md5 = createHash("md5").update(buf).digest("hex");

    const initAck = await this.#sendRpc(
      "aibot_upload_media_init",
      {
        type: mediaType,
        filename,
        total_size: buf.length,
        total_chunks: totalChunks,
        md5,
      },
      signal,
    );
    const initErr = typeof initAck.errcode === "number" ? initAck.errcode : 0;
    const uploadId = asString(asRecord(initAck.body)?.upload_id) || asString(initAck.upload_id);
    if (initErr !== 0 || !uploadId) {
      throw new Error(
        `WeCom aibot_upload_media_init failed: ${asString(initAck.errmsg) || `errcode=${initErr}`}`,
      );
    }

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const start = chunkIndex * UPLOAD_CHUNK_RAW_BYTES;
      const end = Math.min(buf.length, start + UPLOAD_CHUNK_RAW_BYTES);
      const slice = buf.subarray(start, end);
      const chunkAck = await this.#sendRpc(
        "aibot_upload_media_chunk",
        {
          upload_id: uploadId,
          chunk_index: chunkIndex,
          base64_data: slice.toString("base64"),
        },
        signal,
      );
      const chunkErr = typeof chunkAck.errcode === "number" ? chunkAck.errcode : 0;
      if (chunkErr !== 0) {
        throw new Error(
          `WeCom aibot_upload_media_chunk(${chunkIndex}) failed: ${asString(chunkAck.errmsg) || `errcode=${chunkErr}`}`,
        );
      }
    }

    const finishAck = await this.#sendRpc(
      "aibot_upload_media_finish",
      {
        upload_id: uploadId,
      },
      signal,
    );
    const finishErr = typeof finishAck.errcode === "number" ? finishAck.errcode : 0;
    const mediaId = asString(asRecord(finishAck.body)?.media_id) || asString(finishAck.media_id);
    if (finishErr !== 0 || !mediaId) {
      throw new Error(
        `WeCom aibot_upload_media_finish failed: ${asString(finishAck.errmsg) || `errcode=${finishErr}`}`,
      );
    }

    return mediaId;
  }
}
