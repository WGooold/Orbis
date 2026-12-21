import { createCipheriv, randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import {
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  Pbbp2FragmentAssembler,
  decodePbbp2Frame,
  encodePbbp2Frame,
  getPbbp2Header,
  type Pbbp2Frame,
} from "./feishu-pbbp2.js";
import { FeishuConnectorAdapter } from "./feishu-connector.js";
import { DingTalkConnectorAdapter } from "./dingtalk-connector.js";
import { WeComConnectorAdapter, decryptWeComMedia } from "./wecom-connector.js";
import type {
  BotConnectorAdapterCallbacks,
  BotConnectorCardActionEvent,
  BotConnectorHealthState,
  BotConnectorInboundEvent,
  BotConnectorInboundMessage,
  PersistedBotConnectorRecord,
} from "./types.js";

function rawToBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

async function waitFor<T>(
  predicate: () => T | undefined | false,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function createCallbackCollector(): {
  callbacks: BotConnectorAdapterCallbacks;
  healthHistory: BotConnectorHealthState[];
  messages: BotConnectorInboundMessage[];
  events: BotConnectorInboundEvent[];
  cardActions: BotConnectorCardActionEvent[];
} {
  const healthHistory: BotConnectorHealthState[] = [];
  const messages: BotConnectorInboundMessage[] = [];
  const events: BotConnectorInboundEvent[] = [];
  const cardActions: BotConnectorCardActionEvent[] = [];
  return {
    healthHistory,
    messages,
    events,
    cardActions,
    callbacks: {
      onHealthChange(state) {
        healthHistory.push(state);
      },
      async onInboundMessage(msg) {
        messages.push(msg);
      },
      async onInboundEvent(evt) {
        events.push(evt);
      },
      async onCardAction(act) {
        cardActions.push(act);
      },
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function encryptWeCom32BlockPkcs7(plaintext: Buffer, key32: Buffer): Buffer {
  const blockSize = 32;
  const padLen = blockSize - (plaintext.length % blockSize);
  const padded = Buffer.concat([plaintext, Buffer.alloc(padLen, padLen)]);
  const cipher = createCipheriv("aes-256-cbc", key32, key32.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

describe("Domestic IM Connectors (ADR-0116)", () => {
  const activeServers: WebSocketServer[] = [];
  const activeStopFns: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (activeStopFns.length > 0) {
      const stop = activeStopFns.pop();
      if (stop) await stop().catch(() => undefined);
    }
    while (activeServers.length > 0) {
      const srv = activeServers.pop();
      if (srv) {
        for (const client of srv.clients) {
          try {
            client.terminate();
          } catch {
            // ignore
          }
        }
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  });

  describe("feishu-pbbp2 binary protobuf codec & fragment assembler", () => {
    it("roundtrips CONTROL and DATA frames and skips unknown wire types cleanly", () => {
      const original: Pbbp2Frame = {
        seqId: 9_007_199_254_740_995n,
        logId: 42n,
        service: 33554432,
        method: PBBP2_METHOD_DATA,
        headers: [
          { key: "type", value: "event" },
          { key: "message_id", value: "msg_abc" },
        ],
        payloadEncoding: "utf8",
        payloadType: "application/json",
        payload: Buffer.from(JSON.stringify({ hello: "飞书" }), "utf8"),
        logIdNew: "20261218120000abcdef",
      };

      const encoded = encodePbbp2Frame(original);

      // Append unknown protobuf fields covering wire types 0 (varint), 1 (64-bit), 2 (bytes), 5 (32-bit)
      const unknownTail = Buffer.concat([
        // field 10, wireType 0 (varint): tag = (10 << 3) | 0 = 80 = 0x50, val = 0x7f
        Buffer.from([0x50, 0x7f]),
        // field 11, wireType 1 (fixed64): tag = (11 << 3) | 1 = 89 = 0x59 + 8 bytes
        Buffer.from([0x59, 1, 2, 3, 4, 5, 6, 7, 8]),
        // field 12, wireType 2 (bytes): tag = (12 << 3) | 2 = 98 = 0x62, len = 3, "xyz"
        Buffer.from([0x62, 0x03, 0x78, 0x79, 0x7a]),
        // field 13, wireType 5 (fixed32): tag = (13 << 3) | 5 = 109 = 0x6d + 4 bytes
        Buffer.from([0x6d, 9, 10, 11, 12]),
      ]);

      const decoded = decodePbbp2Frame(Buffer.concat([encoded, unknownTail]));
      expect(decoded.seqId).toBe(original.seqId);
      expect(decoded.logId).toBe(original.logId);
      expect(decoded.service).toBe(original.service);
      expect(decoded.method).toBe(PBBP2_METHOD_DATA);
      expect(decoded.headers).toEqual(original.headers);
      expect(decoded.payloadEncoding).toBe("utf8");
      expect(decoded.payloadType).toBe("application/json");
      expect(Buffer.from(decoded.payload ?? []).toString("utf8")).toBe(
        JSON.stringify({ hello: "飞书" }),
      );
      expect(decoded.logIdNew).toBe("20261218120000abcdef");

      // Zero-valued required fields (e.g. CONTROL ping method=0, logId=0n) must remain present
      const controlEncoded = encodePbbp2Frame({
        seqId: 0n,
        logId: 0n,
        service: 0,
        method: PBBP2_METHOD_CONTROL,
        headers: [{ key: "type", value: "ping" }],
      });
      expect(controlEncoded.byteLength).toBeGreaterThan(8);
      const controlDecoded = decodePbbp2Frame(controlEncoded);
      expect(controlDecoded.method).toBe(PBBP2_METHOD_CONTROL);
      expect(getPbbp2Header(controlDecoded.headers, "type")).toBe("ping");
    });

    it("reassembles multi-fragment DATA frames (sum=3, seq=0,1,2) and expires stale fragments", () => {
      let nowMs = 1_000;
      const assembler = new Pbbp2FragmentAssembler({
        ttlMs: 5_000,
        now: () => nowMs,
      });

      // Push stale fragment first
      expect(
        assembler.push({
          seqId: 1n,
          logId: 1n,
          service: 1,
          method: PBBP2_METHOD_DATA,
          headers: [
            { key: "message_id", value: "stale_msg" },
            { key: "sum", value: "2" },
            { key: "seq", value: "0" },
          ],
          payload: Buffer.from("half"),
        }),
      ).toBeNull();
      expect(assembler.pendingCount).toBe(1);

      // Advance clock past TTL so stale_msg is pruned automatically
      nowMs = 7_000;

      const makeFrag = (seq: number, text: string): Pbbp2Frame => ({
        seqId: BigInt(10 + seq),
        logId: 99n,
        service: 7,
        method: PBBP2_METHOD_DATA,
        headers: [
          { key: "message_id", value: "msg_frag_3" },
          { key: "sum", value: "3" },
          { key: "seq", value: String(seq) },
        ],
        payload: Buffer.from(text, "utf8"),
      });

      expect(assembler.push(makeFrag(0, "{\"part\":"))).toBeNull();
      expect(assembler.pendingCount).toBe(1); // stale_msg was evicted!
      expect(assembler.push(makeFrag(2, "\"done\"}"))).toBeNull();
      const full = assembler.push(makeFrag(1, "\"middle_"));
      expect(full).not.toBeNull();
      expect(full!.toString("utf8")).toBe("{\"part\":\"middle_\"done\"}");
      expect(assembler.pendingCount).toBe(0);
    });
  });

  describe("FeishuConnectorAdapter real WebSocket & HTTP integration", () => {
    it("completes handshake, ping/pong, inbound message + immediate binary ACK, thread/card send, and docx read", async () => {
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      activeServers.push(wss);
      await once(wss, "listening");
      const port = (wss.address() as AddressInfo).port;

      const serverReceivedFrames: Pbbp2Frame[] = [];
      let serverClientSocket: WebSocket | null = null;

      wss.on("connection", (socket, req) => {
        expect(req.url).toContain("service_id=8848");
        serverClientSocket = socket;
        socket.on("message", (raw) => {
          const frame = decodePbbp2Frame(rawToBuffer(raw));
          serverReceivedFrames.push(frame);
          if (
            frame.method === PBBP2_METHOD_CONTROL &&
            getPbbp2Header(frame.headers, "type") === "ping"
          ) {
            socket.send(
              encodePbbp2Frame({
                seqId: frame.seqId,
                logId: frame.logId,
                service: frame.service,
                method: PBBP2_METHOD_CONTROL,
                headers: [{ key: "type", value: "pong" }],
                payload: Buffer.from(JSON.stringify({ PingInterval: 0.06 }), "utf8"),
              }),
            );
          }
        });
      });

      const httpCalls: Array<{ url: string; method: string; body?: unknown; locale?: string }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const headers = new Headers(init?.headers);
        let parsedBody: unknown;
        if (typeof init?.body === "string") {
          parsedBody = JSON.parse(init.body);
        }
        httpCalls.push({
          url,
          method,
          ...(parsedBody !== undefined ? { body: parsedBody } : {}),
          ...(headers.get("locale") ? { locale: headers.get("locale")! } : {}),
        });

        if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
          return jsonResponse({
            code: 0,
            msg: "ok",
            tenant_access_token: "t-feishu-token-123",
            expire: 7200,
          });
        }
        if (url.endsWith("/callback/ws/endpoint")) {
          return jsonResponse({
            code: 0,
            msg: "ok",
            data: {
              URL: `ws://127.0.0.1:${port}/ws?device_id=dev1&service_id=8848`,
              ClientConfig: {
                PingInterval: 0.05,
                ReconnectInterval: 1,
              },
            },
          });
        }
        if (url.includes("/open-apis/im/v1/messages/om_img_1/resources/img_v2_abc")) {
          return new Response(Buffer.from("PNG_BINARY_DATA"), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }
        if (url.endsWith("/open-apis/im/v1/messages/om_msg_1/reply")) {
          return jsonResponse({
            code: 0,
            data: { message_id: "om_reply_99" },
          });
        }
        if (url.includes("/open-apis/im/v1/messages?receive_id_type=")) {
          return jsonResponse({
            code: 0,
            data: { message_id: "om_card_100" },
          });
        }
        if (url.endsWith("/open-apis/im/v1/images")) {
          expect(init?.body).toBeInstanceOf(FormData);
          return jsonResponse({
            code: 0,
            data: { image_key: "img_uploaded_1" },
          });
        }
        if (url.endsWith("/open-apis/docx/v1/documents/doccnTest123/raw_content")) {
          return jsonResponse({
            code: 0,
            data: { content: "# Weekly Sync\nAll milestones green." },
          });
        }
        return jsonResponse({ code: 404, msg: `Unhandled URL ${url}` }, 404);
      };

      const record: PersistedBotConnectorRecord = {
        id: "feishu-main",
        kind: "feishu",
        label: "Feishu R&D",
        enabled: true,
        config: {
          kind: "feishu",
          domain: "feishu",
          appId: "cli_a1b2c3d4",
          botOpenId: "ou_bot_self",
          apiBaseUrl: "https://mock.feishu.local",
        },
        access: {},
        createdAt: 1,
        updatedAt: 1,
      };

      const collector = createCallbackCollector();
      const adapter = new FeishuConnectorAdapter(
        record,
        { appSecret: "sec_feishu_xyz" },
        collector.callbacks,
        { fetchImpl: mockFetch, reconnectBaseMs: 50 },
      );
      activeStopFns.push(() => adapter.stop());

      const probeRes = await adapter.probe();
      expect(probeRes.ok).toBe(true);

      await adapter.start();
      expect(adapter.getHealth().status).toBe("connected");
      expect(httpCalls.some((c) => c.url.endsWith("/callback/ws/endpoint") && c.locale === "zh")).toBe(
        true,
      );

      // Verify pbbp2 CONTROL ping is emitted on PingInterval
      const pingFrame = await waitFor(() =>
        serverReceivedFrames.find(
          (f) =>
            f.method === PBBP2_METHOD_CONTROL && getPbbp2Header(f.headers, "type") === "ping",
        ),
      );
      expect(pingFrame.service).toBe(8848);

      // Push inbound im.message.receive_v1 event from server
      const eventPayload = {
        schema: "2.0",
        header: {
          event_id: "ev_feishu_1",
          event_type: "im.message.receive_v1",
          create_time: "1766050000000",
        },
        event: {
          sender: {
            sender_id: { open_id: "ou_alice" },
          },
          message: {
            message_id: "om_msg_1",
            root_id: "om_root_1",
            thread_id: "omt_thread_1",
            chat_id: "oc_group_1",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1   Run release check please" }),
            mentions: [
              {
                key: "@_user_1",
                id: { open_id: "ou_bot_self" },
                name: "Orbis",
              },
            ],
          },
        },
      };

      serverClientSocket!.send(
        encodePbbp2Frame({
          seqId: 501n,
          logId: 777n,
          service: 8848,
          method: PBBP2_METHOD_DATA,
          headers: [
            { key: "type", value: "event" },
            { key: "message_id", value: "pbbp_msg_1" },
          ],
          payload: Buffer.from(JSON.stringify(eventPayload), "utf8"),
        }),
      );

      // Verify immediate binary pbbp2 ACK with { code: 200 } and biz_rt header
      const ackFrame = await waitFor(() =>
        serverReceivedFrames.find((f) => f.method === PBBP2_METHOD_DATA && f.seqId === 501n),
      );
      expect(ackFrame.logId).toBe(777n);
      expect(ackFrame.service).toBe(8848);
      expect(getPbbp2Header(ackFrame.headers, "biz_rt")).toBeDefined();
      expect(JSON.parse(Buffer.from(ackFrame.payload ?? []).toString("utf8"))).toEqual({
        code: 200,
      });

      const inbound = await waitFor(() => collector.messages[0]);
      expect(inbound.text).toBe("Run release check please");
      expect(inbound.mentionsBot).toBe(true);
      expect(inbound.chatType).toBe("group");
      expect(inbound.threadId).toBe("omt_thread_1");
      expect(inbound.senderId).toBe("ou_alice");

      // Push inbound image message to test attachment resource download
      serverClientSocket!.send(
        encodePbbp2Frame({
          seqId: 502n,
          logId: 778n,
          service: 8848,
          method: PBBP2_METHOD_DATA,
          headers: [{ key: "type", value: "event" }],
          payload: Buffer.from(
            JSON.stringify({
              schema: "2.0",
              header: { event_id: "ev_img_1", event_type: "im.message.receive_v1" },
              event: {
                sender: { sender_id: { open_id: "ou_alice" } },
                message: {
                  message_id: "om_img_1",
                  chat_id: "oc_p2p_1",
                  chat_type: "p2p",
                  message_type: "image",
                  content: JSON.stringify({ image_key: "img_v2_abc" }),
                },
              },
            }),
            "utf8",
          ),
        }),
      );

      const imgInbound = await waitFor(() => collector.messages[1]);
      expect(imgInbound.chatType).toBe("direct");
      expect(imgInbound.attachments?.[0]?.data.toString("utf8")).toBe("PNG_BINARY_DATA");

      // Push card.action.trigger event
      serverClientSocket!.send(
        encodePbbp2Frame({
          seqId: 503n,
          logId: 779n,
          service: 8848,
          method: PBBP2_METHOD_DATA,
          headers: [{ key: "type", value: "card" }],
          payload: Buffer.from(
            JSON.stringify({
              schema: "2.0",
              header: { event_id: "ev_card_1", event_type: "card.action.trigger" },
              event: {
                operator: { open_id: "ou_owner" },
                action: {
                  tag: "button",
                  value: { taskId: "task_42", actionKey: "approve" },
                },
                context: { open_chat_id: "oc_group_1", open_message_id: "om_card_100" },
              },
            }),
            "utf8",
          ),
        }),
      );

      const cardAct = await waitFor(() => collector.cardActions[0]);
      expect(cardAct.actionKey).toBe("approve");
      expect(cardAct.taskId).toBe("task_42");
      expect(cardAct.senderId).toBe("ou_owner");

      // Reply in thread + upload image attachment
      const replyRes = await adapter.sendMessage({
        chatId: inbound.chatId,
        text: "All checks passed!",
        replyToken: inbound.replyToken,
        attachments: [
          {
            filename: "report.png",
            mimeType: "image/png",
            data: Buffer.from("FAKE_PNG"),
          },
        ],
      });
      expect(replyRes.messageId).toBe("om_reply_99");
      const replyCalls = httpCalls.filter((c) =>
        c.url.endsWith("/open-apis/im/v1/messages/om_msg_1/reply"),
      );
      expect(replyCalls).toHaveLength(2);
      expect(replyCalls[0]?.body).toEqual({
        content: JSON.stringify({ text: "All checks passed!" }),
        msg_type: "text",
        reply_in_thread: true,
      });

      // Send interactive card to direct open_id
      const cardRes = await adapter.sendMessage({
        chatId: "ou_alice",
        text: "Approve deployment?",
        card: {
          taskId: "task_99",
          title: "Deploy Approval",
          body: "Deploy **v0.1.35** to production?",
          buttons: [
            { id: "approve", label: "Approve", tone: "primary" },
            { id: "reject", label: "Reject", tone: "danger" },
          ],
        },
      });
      expect(cardRes.messageId).toBe("om_card_100");
      const cardCall = httpCalls.find((c) =>
        c.url.includes("/open-apis/im/v1/messages?receive_id_type=open_id"),
      );
      expect(cardCall).toBeDefined();
      const sentCardBody = cardCall!.body as { msg_type: string; content: string };
      expect(sentCardBody.msg_type).toBe("interactive");
      expect(JSON.parse(sentCardBody.content).header.title.content).toBe("Deploy Approval");

      // Read Feishu docx raw content
      const doc = await adapter.readFeishuDocument("doccnTest123");
      expect(doc.content).toContain("All milestones green.");

      await adapter.stop();
      expect(adapter.getHealth().status).toBe("idle");
    });
  });

  describe("WeComConnectorAdapter real WebSocket & crypto integration", () => {
    it("authenticates, rejects bad secret, decrypts AES-256-CBC attachments, replies via stream, handles welcome & 3-step chunked upload, and enforces 30/min proactive rate limit", async () => {
      const key32 = randomBytes(32);
      // 43-char unpadded Base64 WeCom aeskey format
      const aesKey43 = key32.toString("base64").replace(/=+$/, "");
      expect(aesKey43.length).toBe(43);

      const secretAttachmentPlain = Buffer.from("Confidential WeCom Architecture Diagram 2026");
      const encryptedMedia = encryptWeCom32BlockPkcs7(secretAttachmentPlain, key32);
      expect(decryptWeComMedia(encryptedMedia, aesKey43).equals(secretAttachmentPlain)).toBe(true);

      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      activeServers.push(wss);
      await once(wss, "listening");
      const port = (wss.address() as AddressInfo).port;

      const serverReceived: Array<Record<string, unknown>> = [];
      const uploadedChunks = new Map<string, string[]>();
      let authedSocket: WebSocket | null = null;

      wss.on("connection", (socket) => {
        socket.on("message", (raw) => {
          const frame = JSON.parse(rawToBuffer(raw).toString("utf8")) as Record<string, unknown>;
          serverReceived.push(frame);
          const cmd = frame.cmd as string | undefined;
          const reqId = (frame.headers as { req_id?: string } | undefined)?.req_id ?? "";
          const body = (frame.body as Record<string, unknown> | undefined) ?? {};

          if (cmd === "aibot_subscribe") {
            if (body.secret === "valid_wecom_secret") {
              authedSocket = socket;
              socket.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: "ok" }));
            } else {
              socket.send(
                JSON.stringify({
                  headers: { req_id: reqId },
                  errcode: 40001,
                  errmsg: "invalid bot secret",
                }),
              );
            }
            return;
          }

          if (cmd === "ping") {
            socket.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0 }));
            return;
          }

          if (cmd === "aibot_upload_media_init") {
            const uploadId = "up_wecom_1";
            uploadedChunks.set(uploadId, []);
            socket.send(
              JSON.stringify({
                headers: { req_id: reqId },
                errcode: 0,
                body: { upload_id: uploadId },
              }),
            );
            return;
          }

          if (cmd === "aibot_upload_media_chunk") {
            const uploadId = String(body.upload_id);
            const idx = Number(body.chunk_index);
            const arr = uploadedChunks.get(uploadId) ?? [];
            arr[idx] = String(body.base64_data);
            uploadedChunks.set(uploadId, arr);
            socket.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0 }));
            return;
          }

          if (cmd === "aibot_upload_media_finish") {
            socket.send(
              JSON.stringify({
                headers: { req_id: reqId },
                errcode: 0,
                body: { media_id: "MEDIA_WECOM_777" },
              }),
            );
          }
        });
      });

      const baseRecord: PersistedBotConnectorRecord = {
        id: "wecom-bot",
        kind: "wecom",
        label: "WeCom Engineering",
        enabled: true,
        config: {
          kind: "wecom",
          botId: "aibot_orbis_01",
          wsUrl: `ws://127.0.0.1:${port}`,
          welcomeText: "Hello from Orbis AI Bot!",
        },
        access: {},
        createdAt: 1,
        updatedAt: 1,
      };

      // 1. Auth failure test
      const badCollector = createCallbackCollector();
      const badAdapter = new WeComConnectorAdapter(
        baseRecord,
        { botSecret: "wrong_secret" },
        badCollector.callbacks,
      );
      const badProbe = await badAdapter.probe();
      expect(badProbe.ok).toBe(false);
      expect(badProbe.detail).toContain("invalid bot secret");

      await expect(badAdapter.start()).rejects.toThrow(/invalid bot secret/);
      expect(badAdapter.getHealth().status).toBe("error");
      expect(badAdapter.getHealth().statusMessage).toContain("invalid bot secret");
      await badAdapter.stop();

      // 2. Full lifecycle with valid secret
      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://wecom.media.local/enc.bin") {
          return new Response(new Uint8Array(encryptedMedia), {
            status: 200,
            headers: { "Content-Type": "application/octet-stream" },
          });
        }
        return jsonResponse({}, 404);
      };

      const collector = createCallbackCollector();
      const adapter = new WeComConnectorAdapter(
        baseRecord,
        { botSecret: "valid_wecom_secret" },
        collector.callbacks,
        { fetchImpl: mockFetch, heartbeatMs: 80 },
      );
      activeStopFns.push(() => adapter.stop());

      const okProbe = await adapter.probe();
      expect(okProbe.ok).toBe(true);

      await adapter.start();
      expect(adapter.getHealth().status).toBe("connected");

      // Inbound enter_chat event -> immediate aibot_respond_welcome_msg
      authedSocket!.send(
        JSON.stringify({
          cmd: "aibot_event_callback",
          headers: { req_id: "req_enter_1" },
          body: {
            msgid: "ev_welcome_1",
            chattype: "single",
            from: { userid: "zhangsan" },
            event: { eventtype: "enter_chat" },
          },
        }),
      );

      const welcomeReply = await waitFor(() =>
        serverReceived.find((f) => f.cmd === "aibot_respond_welcome_msg"),
      );
      expect((welcomeReply.headers as { req_id: string }).req_id).toBe("req_enter_1");
      expect(welcomeReply.body).toEqual({
        msgtype: "text",
        text: { content: "Hello from Orbis AI Bot!" },
      });

      // Inbound message with text + encrypted attachment (mixed)
      authedSocket!.send(
        JSON.stringify({
          cmd: "aibot_msg_callback",
          headers: { req_id: "req_inbound_42" },
          body: {
            msgid: "wc_msg_42",
            chattype: "group",
            chatid: "wr_group_dev",
            from: { userid: "lisi" },
            msgtype: "mixed",
            mixed: {
              msg_item: [
                { msgtype: "text", text: { content: "Review this spec" } },
                {
                  msgtype: "file",
                  file: {
                    url: "https://wecom.media.local/enc.bin",
                    aeskey: aesKey43,
                    filename: "arch.txt",
                  },
                },
              ],
            },
          },
        }),
      );

      const inbound = await waitFor(() => collector.messages[0]);
      expect(inbound.chatType).toBe("group");
      expect(inbound.chatId).toBe("wr_group_dev");
      expect(inbound.senderId).toBe("lisi");
      expect(inbound.text).toBe("Review this spec");
      expect(inbound.replyToken.ephemeral?.reqId).toBe("req_inbound_42");
      expect(inbound.attachments).toHaveLength(1);
      expect(inbound.attachments![0]!.filename).toBe("arch.txt");
      expect(inbound.attachments![0]!.data.equals(secretAttachmentPlain)).toBe(true);

      // Passive reply MUST use aibot_respond_msg with msgtype: "stream" + 3-step multi-chunk upload (>512KB)
      const largeFileBuf = randomBytes(600 * 1024); // > 512KB -> 2 chunks
      await adapter.sendMessage({
        chatId: inbound.chatId,
        text: "Spec looks solid!",
        replyToken: inbound.replyToken,
        stream: { streamId: "stream_custom_1", finish: true },
        attachments: [
          {
            filename: "bundle.bin",
            mimeType: "application/octet-stream",
            data: largeFileBuf,
          },
        ],
      });

      const respondFrames = await waitFor(() => {
        const matched = serverReceived.filter(
          (f) =>
            f.cmd === "aibot_respond_msg" &&
            (f.headers as { req_id?: string })?.req_id === "req_inbound_42",
        );
        return matched.length === 2 ? matched : undefined;
      });
      expect(respondFrames).toHaveLength(2);
      expect(respondFrames[0]!.body).toEqual({
        msgtype: "stream",
        stream: {
          id: "stream_custom_1",
          finish: true,
          content: "Spec looks solid!",
        },
      });
      expect(respondFrames[1]!.body).toEqual({
        msgtype: "file",
        file: { media_id: "MEDIA_WECOM_777" },
      });

      // Inbound template_card_event -> onCardAction + template_card reply
      authedSocket!.send(
        JSON.stringify({
          cmd: "aibot_event_callback",
          headers: { req_id: "req_card_evt_1" },
          body: {
            msgid: "ev_card_wc_1",
            chattype: "group",
            chatid: "wr_group_dev",
            from: { userid: "lisi" },
            event: {
              eventtype: "template_card_event",
              template_card_event: {
                card_type: "button_interaction",
                event_key: "confirm_deploy",
                task_id: "wc_task_88",
              },
            },
          },
        }),
      );

      const wcCardAct = await waitFor(() => collector.cardActions[0]);
      expect(wcCardAct.actionKey).toBe("confirm_deploy");
      expect(wcCardAct.taskId).toBe("wc_task_88");
      expect(wcCardAct.replyToken?.ephemeral).toEqual({
        reqId: "req_card_evt_1",
        taskId: "wc_task_88",
      });

      // Verify the 2 base64 chunks reconstruct largeFileBuf byte-for-byte
      const chunks = uploadedChunks.get("up_wecom_1")!;
      expect(chunks).toHaveLength(2);
      const reconstructed = Buffer.concat(chunks.map((b64) => Buffer.from(b64, "base64")));
      expect(reconstructed.equals(largeFileBuf)).toBe(true);

      // Proactive push rate limit: 30 messages/minute per chatId allowed, 31st throws
      for (let i = 0; i < 30; i += 1) {
        await adapter.sendMessage({
          chatId: "wr_rate_test",
          text: `Proactive #${i + 1}`,
        });
      }
      await expect(
        adapter.sendMessage({
          chatId: "wr_rate_test",
          text: "Proactive #31 should fail",
        }),
      ).rejects.toThrow(/rate limit exceeded/);

      // Different chatId still has independent quota
      await expect(
        adapter.sendMessage({
          chatId: "wr_other_chat",
          text: "Independent chat quota works",
        }),
      ).resolves.toBeDefined();

      await adapter.stop();
    });
  });

  describe("DingTalkConnectorAdapter real WebSocket & HTTP integration", () => {
    it("completes gateway ticket handshake, echoes SYSTEM ping opaque, ACKs CALLBACK messages, replies via sessionWebhook, and falls back to OpenAPI", async () => {
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      activeServers.push(wss);
      await once(wss, "listening");
      const port = (wss.address() as AddressInfo).port;

      const serverFrames: Array<Record<string, unknown>> = [];
      let dtClientSocket: WebSocket | null = null;

      wss.on("connection", (socket, req) => {
        expect(req.url).toContain("ticket=dt_ticket_xyz");
        dtClientSocket = socket;
        socket.on("message", (raw) => {
          serverFrames.push(JSON.parse(rawToBuffer(raw).toString("utf8")) as Record<string, unknown>);
        });
      });

      const httpRequests: Array<{ url: string; headers: Headers; body: unknown }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
        httpRequests.push({ url, headers, body });

        if (url.endsWith("/v1.0/gateway/connections/open")) {
          return jsonResponse({
            endpoint: `ws://127.0.0.1:${port}/stream`,
            ticket: "dt_ticket_xyz",
          });
        }
        if (url.endsWith("/v1.0/oauth2/accessToken")) {
          return jsonResponse({
            accessToken: "dt_access_token_999",
            expireIn: 7200,
          });
        }
        if (url === "https://oapi.dingtalk.local/robot/sendBySession?session=sess1") {
          return jsonResponse({ errcode: 0, errmsg: "ok" });
        }
        if (url.endsWith("/v1.0/robot/groupMessages/send")) {
          return jsonResponse({ processQueryKey: "pqk_group_1" });
        }
        if (url.endsWith("/v1.0/robot/oToMessages/batchSend")) {
          return jsonResponse({ processQueryKey: "pqk_oto_1" });
        }
        return jsonResponse({ message: "not found" }, 404);
      };

      const record: PersistedBotConnectorRecord = {
        id: "dingtalk-ops",
        kind: "dingtalk",
        label: "DingTalk Ops",
        enabled: true,
        config: {
          kind: "dingtalk",
          clientId: "ding_app_key_1",
          robotCode: "ding_robot_code_1",
          apiBaseUrl: "https://api.dingtalk.local",
        },
        access: {},
        createdAt: 1,
        updatedAt: 1,
      };

      const collector = createCallbackCollector();
      const adapter = new DingTalkConnectorAdapter(
        record,
        { clientSecret: "ding_secret_123" },
        collector.callbacks,
        { fetchImpl: mockFetch },
      );
      activeStopFns.push(() => adapter.stop());

      const probe = await adapter.probe();
      expect(probe.ok).toBe(true);

      await adapter.start();
      expect(adapter.getHealth().status).toBe("connected");

      // 1. SYSTEM ping -> opaque echo
      dtClientSocket!.send(
        JSON.stringify({
          specVersion: "1.0",
          type: "SYSTEM",
          headers: {
            topic: "ping",
            messageId: "sys_ping_1",
          },
          data: JSON.stringify({ opaque: "opaque_cookie_88" }),
        }),
      );

      const pingAck = await waitFor(() =>
        serverFrames.find(
          (f) => (f.headers as { messageId?: string })?.messageId === "sys_ping_1",
        ),
      );
      expect(pingAck).toEqual({
        code: 200,
        headers: {
          contentType: "application/json",
          messageId: "sys_ping_1",
        },
        message: "OK",
        data: JSON.stringify({ opaque: "opaque_cookie_88" }),
      });

      // 2. CALLBACK /v1.0/im/bot/messages/get -> ACK + onInboundMessage + sessionWebhook reply
      dtClientSocket!.send(
        JSON.stringify({
          specVersion: "1.0",
          type: "CALLBACK",
          headers: {
            topic: "/v1.0/im/bot/messages/get",
            messageId: "cb_msg_1",
          },
          data: JSON.stringify({
            conversationId: "cidGroupOps==",
            conversationType: "2",
            senderStaffId: "staff_wang",
            senderNick: "Wang",
            msgId: "dt_msg_001",
            msgtype: "text",
            text: { content: "  Check cluster status  " },
            isInAtList: true,
            sessionWebhook: "https://oapi.dingtalk.local/robot/sendBySession?session=sess1",
            sessionWebhookExpiredTime: Date.now() + 60_000,
            robotCode: "ding_robot_code_1",
          }),
        }),
      );

      const cbAck = await waitFor(() =>
        serverFrames.find((f) => (f.headers as { messageId?: string })?.messageId === "cb_msg_1"),
      );
      expect(cbAck.code).toBe(200);
      expect(JSON.parse(String(cbAck.data))).toEqual({ response: null });

      const inbound = await waitFor(() => collector.messages[0]);
      expect(inbound.chatId).toBe("cidGroupOps==");
      expect(inbound.chatType).toBe("group");
      expect(inbound.senderId).toBe("staff_wang");
      expect(inbound.senderName).toBe("Wang");
      expect(inbound.text).toBe("Check cluster status");
      expect(inbound.mentionsBot).toBe(true);

      // Reply using active sessionWebhook
      await adapter.sendMessage({
        chatId: inbound.chatId,
        text: "**Cluster status**: 100% healthy",
        replyToken: inbound.replyToken,
      });

      const webhookCall = httpRequests.find(
        (r) => r.url === "https://oapi.dingtalk.local/robot/sendBySession?session=sess1",
      );
      expect(webhookCall).toBeDefined();
      expect(webhookCall!.body).toEqual({
        msgtype: "markdown",
        markdown: {
          title: "Orbis Bot",
          text: "**Cluster status**: 100% healthy",
        },
      });

      // 3. Proactive / expired sessionWebhook fallback to OpenAPI (group & direct)
      const groupFallback = await adapter.sendMessage({
        chatId: "cidGroupOps==",
        chatType: "group",
        text: "Scheduled report ready",
      });
      expect(groupFallback.messageId).toBe("pqk_group_1");
      const groupCall = httpRequests.find((r) => r.url.endsWith("/v1.0/robot/groupMessages/send"));
      expect(groupCall?.headers.get("x-acs-dingtalk-access-token")).toBe("dt_access_token_999");

      const directFallback = await adapter.sendMessage({
        chatId: "staff_wang",
        chatType: "direct",
        text: "Direct alert",
      });
      expect(directFallback.messageId).toBe("pqk_oto_1");
      const otoCall = httpRequests.find((r) => r.url.endsWith("/v1.0/robot/oToMessages/batchSend"));
      expect((otoCall?.body as { userIds: string[] }).userIds).toEqual(["staff_wang"]);

      await adapter.stop();
      expect(adapter.getHealth().status).toBe("idle");
    });
  });
});
