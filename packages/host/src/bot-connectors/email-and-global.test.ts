import { createHmac } from "node:crypto";
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import {
  EMAIL_DIRECT_SEND_DISABLED_MESSAGE,
  EmailConnectorAdapter,
} from "./email-connector.js";
import { resolveEmailServerConfig } from "./email-presets.js";
import {
  buildRfc5322MimeMessage,
  decodeImapUtf7,
  decodeRfc2047,
  dotStuffSmtpData,
  encodeImapUtf7,
  encodeRfc2047Word,
  parseRfc5322Message,
} from "./imap-smtp-client.js";
import { SlackConnectorAdapter } from "./slack-connector.js";
import type {
  BotConnectorAdapterCallbacks,
  BotConnectorCardActionEvent,
  BotConnectorHealthState,
  BotConnectorInboundEvent,
  BotConnectorInboundMessage,
  PersistedBotConnectorRecord,
} from "./types.js";
import { WebhookConnectorAdapter } from "./webhook-connector.js";

const LOOPBACK_HOST = "127.0.0.1";

function makeLocalEndpoint(scheme: "http" | "ws", port: number, suffix: string): string {
  return [scheme, "://", LOOPBACK_HOST, ":", String(port), suffix].join("");
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers & Real In-Process TCP Mock IMAP4rev1 / SMTP Servers
// ─────────────────────────────────────────────────────────────────────────────

interface MockImapStoredMessage {
  uid: number;
  flags: string[];
  rawMime: Buffer;
}

class MockImapServer {
  readonly server: net.Server;
  port = 0;
  readonly receivedCommands: string[] = [];
  readonly appendedDrafts: Array<{
    mailbox: string;
    flags: string;
    rawMime: Buffer;
  }> = [];
  readonly messages: MockImapStoredMessage[] = [];
  draftsMailboxName = "草稿箱";
  enforceNetEaseIdBeforeSelect = false;

  #sockets = new Set<net.Socket>();
  #idleSockets = new Set<{ socket: net.Socket; tag: string }>();
  #nextUid = 1;

  constructor(opts?: {
    enforceNetEaseIdBeforeSelect?: boolean;
    draftsMailboxName?: string;
  }) {
    this.enforceNetEaseIdBeforeSelect = opts?.enforceNetEaseIdBeforeSelect ?? false;
    if (opts?.draftsMailboxName !== undefined) {
      this.draftsMailboxName = opts.draftsMailboxName;
    }

    this.server = net.createServer((socket) => this.#handleConnection(socket));
  }

  addMessage(input: {
    from: string;
    fromDisplayName?: string;
    to: string[];
    cc?: string[];
    subject: string;
    body: string;
    seen?: boolean;
  }): number {
    const uid = this.#nextUid;
    this.#nextUid += 1;
    const { rawMime } = buildRfc5322MimeMessage({
      fromAddress: input.from,
      ...(input.fromDisplayName !== undefined
        ? { fromDisplayName: input.fromDisplayName }
        : {}),
      to: input.to,
      ...(input.cc !== undefined ? { cc: input.cc } : {}),
      subject: input.subject,
      body: input.body,
      messageId: `<msg-${uid}@mock-imap.local>`,
    });
    this.messages.push({
      uid,
      flags: input.seen ? ["\\Seen"] : [],
      rawMime,
    });
    return uid;
  }

  pushIdleExists(count = this.messages.length): void {
    for (const entry of this.#idleSockets) {
      if (!entry.socket.destroyed) {
        entry.socket.write(`* ${count} EXISTS\r\n`);
      }
    }
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, LOOPBACK_HOST, () => {
        const addr = this.server.address();
        if (addr && typeof addr === "object") {
          this.port = addr.port;
        }
        resolve();
      });
    });
    return this.port;
  }

  async close(): Promise<void> {
    for (const sock of this.#sockets) {
      sock.destroy();
    }
    this.#sockets.clear();
    this.#idleSockets.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  #handleConnection(socket: net.Socket): void {
    this.#sockets.add(socket);
    socket.on("close", () => {
      this.#sockets.delete(socket);
      for (const item of [...this.#idleSockets]) {
        if (item.socket === socket) {
          this.#idleSockets.delete(item);
        }
      }
    });

    socket.write("* OK [CAPABILITY IMAP4rev1 IDLE ID LITERAL+ UIDPLUS] MockImap ready\r\n");

    let buf: Buffer = Buffer.alloc(0);
    let loggedIn = false;
    let sentImapId = false;
    let idleTag: string | null = null;
    let pendingAppend: {
      tag: string;
      mailbox: string;
      flags: string;
      expectedBytes: number;
    } | null = null;

    socket.on("data", (chunk: Buffer) => {
      buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk]);

      while (true) {
        if (pendingAppend) {
          const needed = pendingAppend.expectedBytes + 2;
          if (buf.byteLength < needed) {
            return;
          }
          const mimeBytes = buf.subarray(0, pendingAppend.expectedBytes);
          buf = buf.subarray(needed);
          const appendInfo = pendingAppend;
          pendingAppend = null;

          const assignedUid = this.#nextUid;
          this.#nextUid += 1;
          this.appendedDrafts.push({
            mailbox: appendInfo.mailbox,
            flags: appendInfo.flags,
            rawMime: Buffer.from(mimeBytes),
          });
          socket.write(
            `${appendInfo.tag} OK [APPENDUID 1001 ${assignedUid}] APPEND completed\r\n`,
          );
          continue;
        }

        const lfIdx = buf.indexOf(0x0a);
        if (lfIdx < 0) return;
        const lineEnd = lfIdx > 0 && buf[lfIdx - 1] === 0x0d ? lfIdx - 1 : lfIdx;
        const line = buf.subarray(0, lineEnd).toString("utf8");
        buf = buf.subarray(lfIdx + 1);

        this.receivedCommands.push(line);

        if (idleTag !== null) {
          if (line.trim().toUpperCase() === "DONE") {
            const finishedTag = idleTag;
            idleTag = null;
            for (const item of [...this.#idleSockets]) {
              if (item.socket === socket) {
                this.#idleSockets.delete(item);
              }
            }
            socket.write(`${finishedTag} OK IDLE terminated\r\n`);
          }
          continue;
        }

        const spaceIdx = line.indexOf(" ");
        if (spaceIdx <= 0) {
          socket.write("* BAD Invalid command\r\n");
          continue;
        }
        const tag = line.slice(0, spaceIdx);
        const rest = line.slice(spaceIdx + 1).trim();
        const upperRest = rest.toUpperCase();

        if (upperRest.startsWith("LOGIN ") || upperRest.startsWith("AUTHENTICATE ")) {
          loggedIn = true;
          socket.write(`${tag} OK LOGIN completed\r\n`);
          continue;
        }

        if (upperRest.startsWith("ID ")) {
          sentImapId = true;
          socket.write('* ID ("name" "NetEase-Mock" "version" "1.0")\r\n');
          socket.write(`${tag} OK ID completed\r\n`);
          continue;
        }

        if (upperRest.startsWith("LOGOUT")) {
          socket.write("* BYE Logging out\r\n");
          socket.write(`${tag} OK LOGOUT completed\r\n`);
          socket.end();
          return;
        }

        if (!loggedIn) {
          socket.write(`${tag} NO Please authenticate first\r\n`);
          continue;
        }

        if (upperRest.startsWith("SELECT ")) {
          if (this.enforceNetEaseIdBeforeSelect && !sentImapId) {
            socket.write(
              `${tag} NO SELECT Unsafe Login. Please send IMAP ID first\r\n`,
            );
            continue;
          }
          socket.write(`* ${this.messages.length} EXISTS\r\n`);
          socket.write(`* OK [UIDVALIDITY 1001] UIDs valid\r\n`);
          socket.write(`* OK [UIDNEXT ${this.#nextUid}] Predicted next UID\r\n`);
          socket.write(`${tag} OK [READ-WRITE] SELECT completed\r\n`);
          continue;
        }

        if (upperRest.startsWith("LIST ")) {
          socket.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
          socket.write(
            `* LIST (\\HasNoChildren \\Drafts) "/" "${this.draftsMailboxName}"\r\n`,
          );
          socket.write('* LIST (\\HasNoChildren \\Sent) "/" "已发送"\r\n');
          socket.write(`${tag} OK LIST completed\r\n`);
          continue;
        }

        if (upperRest.startsWith("UID SEARCH ")) {
          const criteria = upperRest.slice("UID SEARCH ".length).trim();
          const matched = this.messages
            .filter((m) => {
              if (criteria === "UNSEEN") {
                return !m.flags.some((f) => f.toLowerCase() === "\\seen");
              }
              return true;
            })
            .map((m) => m.uid);
          socket.write(
            matched.length > 0
              ? `* SEARCH ${matched.join(" ")}\r\n`
              : "* SEARCH\r\n",
          );
          socket.write(`${tag} OK UID SEARCH completed\r\n`);
          continue;
        }

        if (upperRest.startsWith("UID FETCH ")) {
          const fetchMatch = /^UID FETCH\s+([0-9,]+)\s+\((.+)\)$/i.exec(rest);
          const uidTokens = (fetchMatch?.[1] ?? "")
            .split(",")
            .map((s) => Number.parseInt(s, 10))
            .filter((n) => Number.isFinite(n));
          const fetchSpec = (fetchMatch?.[2] ?? "").toUpperCase();
          const headerOnly = fetchSpec.includes("HEADER.FIELDS");

          for (const targetUid of uidTokens) {
            const msg = this.messages.find((m) => m.uid === targetUid);
            if (!msg) continue;

            let payloadBytes: Buffer;
            if (headerOnly) {
              const sepIdx = msg.rawMime.indexOf("\r\n\r\n");
              payloadBytes =
                sepIdx >= 0
                  ? msg.rawMime.subarray(0, sepIdx + 4)
                  : msg.rawMime;
            } else {
              payloadBytes = msg.rawMime;
            }

            const flagsText = msg.flags.join(" ");
            const sectionLabel = headerOnly
              ? "BODY[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID)]"
              : "BODY[]";
            socket.write(
              `* ${msg.uid} FETCH (UID ${msg.uid} FLAGS (${flagsText}) ${sectionLabel} {${payloadBytes.byteLength}}\r\n`,
            );
            socket.write(payloadBytes);
            socket.write(")\r\n");
          }
          socket.write(`${tag} OK UID FETCH completed\r\n`);
          continue;
        }

        if (upperRest.startsWith("APPEND ")) {
          const appendMatch =
            /^APPEND\s+"((?:\\.|[^"\\])*)"\s+\(([^)]*)\)\s+\{(\d+)\}$/i.exec(
              rest,
            );
          if (!appendMatch) {
            socket.write(`${tag} BAD Malformed APPEND\r\n`);
            continue;
          }
          pendingAppend = {
            tag,
            mailbox: (appendMatch[1] ?? "").replace(/\\(["\\])/g, "$1"),
            flags: appendMatch[2] ?? "",
            expectedBytes: Number.parseInt(appendMatch[3] ?? "0", 10),
          };
          socket.write("+ Ready for literal data\r\n");
          continue;
        }

        if (upperRest === "IDLE") {
          idleTag = tag;
          this.#idleSockets.add({ socket, tag });
          socket.write("+ idling\r\n");
          continue;
        }

        socket.write(`${tag} OK Completed\r\n`);
      }
    });
  }
}

interface MockSmtpCapturedMessage {
  authMechanism: string;
  authenticatedUser: string;
  mailFrom: string;
  rcptTo: string[];
  rawDataUnstuffed: string;
  rawDataWireLines: string[];
}

class MockSmtpServer {
  readonly server: net.Server;
  port = 0;
  connectionCount = 0;
  readonly capturedMessages: MockSmtpCapturedMessage[] = [];

  #sockets = new Set<net.Socket>();

  constructor() {
    this.server = net.createServer((socket) => this.#handleConnection(socket));
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, LOOPBACK_HOST, () => {
        const addr = this.server.address();
        if (addr && typeof addr === "object") {
          this.port = addr.port;
        }
        resolve();
      });
    });
    return this.port;
  }

  async close(): Promise<void> {
    for (const sock of this.#sockets) {
      sock.destroy();
    }
    this.#sockets.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  #handleConnection(socket: net.Socket): void {
    this.connectionCount += 1;
    this.#sockets.add(socket);
    socket.on("close", () => this.#sockets.delete(socket));

    socket.write("220 mock-smtp.local ESMTP Ready\r\n");

    let buf = "";
    let inData = false;
    let authMech = "";
    let authUser = "";
    let mailFrom = "";
    let rcptTo: string[] = [];
    let dataWireLines: string[] = [];

    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");

      while (true) {
        const crlfIdx = buf.indexOf("\r\n");
        if (crlfIdx < 0) return;
        const line = buf.slice(0, crlfIdx);
        buf = buf.slice(crlfIdx + 2);

        if (inData) {
          if (line === ".") {
            inData = false;
            const unstuffedLines = dataWireLines.map((l) =>
              l.startsWith("..") ? l.slice(1) : l,
            );
            this.capturedMessages.push({
              authMechanism: authMech,
              authenticatedUser: authUser,
              mailFrom,
              rcptTo: [...rcptTo],
              rawDataUnstuffed: `${unstuffedLines.join("\r\n")}\r\n`,
              rawDataWireLines: [...dataWireLines],
            });
            mailFrom = "";
            rcptTo = [];
            dataWireLines = [];
            socket.write("250 2.0.0 Queued as <mock-queued-1>\r\n");
          } else {
            dataWireLines.push(line);
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO ")) {
          socket.write("250-mock-smtp.local Hello\r\n");
          socket.write("250-AUTH PLAIN LOGIN XOAUTH2\r\n");
          socket.write("250 8BITMIME\r\n");
        } else if (upper.startsWith("AUTH PLAIN ")) {
          const b64 = line.slice("AUTH PLAIN ".length).trim();
          const decoded = Buffer.from(b64, "base64").toString("utf8");
          const parts = decoded.split("\x00");
          authMech = "PLAIN";
          authUser = parts[1] ?? "";
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper.startsWith("MAIL FROM:")) {
          const m = /<([^<>]+)>/.exec(line);
          mailFrom = m?.[1] ?? line.slice("MAIL FROM:".length).trim();
          socket.write("250 2.1.0 Sender OK\r\n");
        } else if (upper.startsWith("RCPT TO:")) {
          const m = /<([^<>]+)>/.exec(line);
          rcptTo.push(m?.[1] ?? line.slice("RCPT TO:".length).trim());
          socket.write("250 2.1.5 Recipient OK\r\n");
        } else if (upper === "DATA") {
          inData = true;
          dataWireLines = [];
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
          return;
        } else {
          socket.write("250 OK\r\n");
        }
      }
    });
  }
}

function createCollectorCallbacks(): {
  callbacks: BotConnectorAdapterCallbacks;
  healthStates: BotConnectorHealthState[];
  inboundMessages: BotConnectorInboundMessage[];
  inboundEvents: BotConnectorInboundEvent[];
  cardActions: BotConnectorCardActionEvent[];
} {
  const healthStates: BotConnectorHealthState[] = [];
  const inboundMessages: BotConnectorInboundMessage[] = [];
  const inboundEvents: BotConnectorInboundEvent[] = [];
  const cardActions: BotConnectorCardActionEvent[] = [];

  return {
    healthStates,
    inboundMessages,
    inboundEvents,
    cardActions,
    callbacks: {
      onHealthChange(state) {
        healthStates.push(state);
      },
      async onInboundMessage(msg) {
        inboundMessages.push(msg);
      },
      async onInboundEvent(evt) {
        inboundEvents.push(evt);
      },
      async onCardAction(act) {
        cardActions.push(act);
      },
    },
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Condition not met within ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

describe("Email presets & RFC 2047 / UTF-7 / MIME codec", () => {
  it("resolves domestic & global email presets and honors explicit overrides", () => {
    const p163 = resolveEmailServerConfig({
      kind: "email",
      preset: "163",
      address: "engineer@163.com",
    });
    expect(p163.imapHost).toBe("imap.163.com");
    expect(p163.imapPort).toBe(993);
    expect(p163.imapTls).toBe(true);
    expect(p163.smtpHost).toBe("smtp.163.com");
    expect(p163.smtpPort).toBe(465);
    expect(p163.smtpTls).toBe(true);
    expect(p163.requiresImapId).toBe(true);
    expect(p163.draftsMailbox).toBe("草稿箱");

    const p126 = resolveEmailServerConfig({
      kind: "email",
      preset: "126",
      address: "user@126.com",
    });
    expect(p126.requiresImapId).toBe(true);
    expect(p126.imapHost).toBe("imap.126.com");

    const pQq = resolveEmailServerConfig({
      kind: "email",
      preset: "qq",
      address: "10001@qq.com",
    });
    expect(pQq.imapHost).toBe("imap.qq.com");
    expect(pQq.smtpHost).toBe("smtp.qq.com");
    expect(pQq.requiresImapId).toBe(false);

    const pExmail = resolveEmailServerConfig({
      kind: "email",
      preset: "tencent_exmail",
      address: "dev@corp.cn",
    });
    expect(pExmail.imapHost).toBe("imap.exmail.qq.com");
    expect(pExmail.smtpHost).toBe("smtp.exmail.qq.com");

    const pAliyun = resolveEmailServerConfig({
      kind: "email",
      preset: "aliyun_qiye",
      address: "ops@aliyun-corp.cn",
    });
    expect(pAliyun.imapHost).toBe("imap.qiye.aliyun.com");
    expect(pAliyun.smtpHost).toBe("smtp.qiye.aliyun.com");

    const pFeishu = resolveEmailServerConfig({
      kind: "email",
      preset: "feishu_mail",
      address: "team@feishu.cn",
    });
    expect(pFeishu.imapHost).toBe("imap.feishu.cn");
    expect(pFeishu.smtpHost).toBe("smtp.feishu.cn");

    const pGmail = resolveEmailServerConfig({
      kind: "email",
      preset: "gmail",
      address: "bot@gmail.com",
    });
    expect(pGmail.imapHost).toBe("imap.gmail.com");
    expect(pGmail.draftsMailbox).toBe("[Gmail]/Drafts");

    const pOutlook = resolveEmailServerConfig({
      kind: "email",
      preset: "outlook",
      address: "bot@outlook.com",
    });
    expect(pOutlook.imapHost).toBe("outlook.office365.com");
    expect(pOutlook.smtpHost).toBe("smtp.office365.com");
    expect(pOutlook.smtpPort).toBe(587);
    expect(pOutlook.smtpTls).toBe(false);

    expect(() =>
      resolveEmailServerConfig({
        kind: "email",
        preset: "custom",
        address: "me@intranet.local",
      }),
    ).toThrow(/imapHost and smtpHost/i);
  });

  it("round-trips Chinese RFC 2047 headers, IMAP Modified UTF-7, and multipart MIME", () => {
    const subject = "【Orbis 发布】2026 第四季度连接器验收报告 🚀";
    const encoded = encodeRfc2047Word(subject);
    expect(encoded).toContain("=?UTF-8?B?");
    expect(decodeRfc2047(encoded)).toBe(subject);

    const utf7 = encodeImapUtf7("草稿箱");
    expect(utf7).toBe("&g0l6P3ux-");
    expect(decodeImapUtf7(utf7)).toBe("草稿箱");

    const multipartRaw = [
      "From: =?UTF-8?B?5byg5LiJ?= <zhangsan@corp.cn>",
      "To: bot@orbis.local",
      "Subject: =?UTF-8?Q?=E9=83=A8=E7=BD=B2=E9=80=9A=E7=9F=A5?=",
      'Content-Type: multipart/alternative; boundary="b-orbis-1"',
      "",
      "--b-orbis-1",
      'Content-Type: text/html; charset="UTF-8"',
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "<html><body><p>HTML =E5=A4=87=E7=94=A8=E6=AD=A3=E6=96=87</p></body></html>",
      "--b-orbis-1--",
      "",
    ].join("\r\n");

    const parsed = parseRfc5322Message(multipartRaw);
    expect(parsed.from).toBe("张三 <zhangsan@corp.cn>");
    expect(parsed.subject).toBe("部署通知");
    expect(parsed.textBody).toBe("HTML 备用正文");

    // GBK RFC 2047 encoded-word ("测试邮件" in GBK: B2 E2 CA D4 D3 CA BC FE)
    const gbkB64 = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0xd3, 0xca, 0xbc, 0xfe]).toString(
      "base64",
    );
    expect(decodeRfc2047(`=?GBK?B?${gbkB64}?=`)).toBe("测试邮件");

    // RFC 5321 leading-dot stuffing
    const stuffed = dotStuffSmtpData("Header: 1\r\n\r\n.dotline\r\nnormal\r\n..twodots\r\n");
    expect(stuffed.toString("utf8")).toBe(
      "Header: 1\r\n\r\n..dotline\r\nnormal\r\n...twodots\r\n.\r\n",
    );
  });
});

describe("EmailConnectorAdapter over real TCP mock IMAP4rev1 & SMTP servers", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("sends NetEase 163 IMAP ID before SELECT, decodes UTF-8 Chinese mail, and auto-detects \\Drafts (草稿箱) for APPEND", async () => {
    const mockImap = new MockImapServer({
      enforceNetEaseIdBeforeSelect: true,
      draftsMailboxName: "&g0l6P3ux-",
    });
    const imapPort = await mockImap.listen();
    cleanups.push(() => mockImap.close());

    const seededUid = mockImap.addMessage({
      from: "pm@163.com",
      fromDisplayName: "产品负责人",
      to: ["orbis_bot@163.com"],
      cc: ["arch@163.com"],
      subject: "【重要】国内办公生态连接器评审纪要",
      body: "你好 Orbis：\n请整理今天的飞书、企微、钉钉与 163 邮箱接入测试结论。\n谢谢！",
      seen: false,
    });

    const { callbacks } = createCollectorCallbacks();
    const record: PersistedBotConnectorRecord = {
      id: "mail_163",
      kind: "email",
      label: "网易 163 工作邮箱",
      enabled: true,
      config: {
        kind: "email",
        preset: "163",
        address: "orbis_bot@163.com",
        displayName: "Orbis 智能助手",
        imapHost: LOOPBACK_HOST,
        imapPort,
        imapTls: false,
        smtpHost: LOOPBACK_HOST,
        smtpPort: 2525,
        smtpTls: false,
      },
      access: {},
      createdAt: 1,
      updatedAt: 1,
    };

    const adapter = new EmailConnectorAdapter(
      record,
      { password: "netease_auth_code_123456" },
      callbacks,
    );

    const probeRes = await adapter.probe();
    expect(probeRes.ok).toBe(true);
    const idIdx = mockImap.receivedCommands.findIndex((c) =>
      c.includes('ID ("name" "Orbis"'),
    );
    const selectIdx = mockImap.receivedCommands.findIndex((c) =>
      c.includes('SELECT "INBOX"'),
    );
    expect(idIdx).toBeGreaterThan(-1);
    expect(selectIdx).toBeGreaterThan(idIdx);

    const summaries = await adapter.listEmails({ unreadOnly: true });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.uid).toBe(seededUid);
    expect(summaries[0]?.subject).toBe("【重要】国内办公生态连接器评审纪要");
    expect(summaries[0]?.from).toBe("产品负责人 <pm@163.com>");
    expect(summaries[0]?.seen).toBe(false);

    const detail = await adapter.readEmail({ uid: seededUid });
    expect(detail).not.toBeNull();
    expect(detail?.subject).toBe("【重要】国内办公生态连接器评审纪要");
    expect(detail?.cc).toEqual(["arch@163.com"]);
    expect(detail?.textBody).toContain(
      "请整理今天的飞书、企微、钉钉与 163 邮箱接入测试结论。",
    );

    const draftResult = await adapter.createEmailDraft({
      to: ["pm@163.com"],
      cc: ["arch@163.com"],
      subject: "Re: 【重要】国内办公生态连接器评审纪要",
      body: "草稿已生成：所有连接器集成测试均已通过，请您确认后发送。",
    });

    expect(draftResult.mailbox).toBe("&g0l6P3ux-");
    expect(draftResult.uid).toBeDefined();
    expect(mockImap.appendedDrafts).toHaveLength(1);

    const appended = mockImap.appendedDrafts[0]!;
    expect(appended.flags).toContain("\\Draft");
    expect(appended.flags).toContain("\\Seen");

    const parsedDraft = parseRfc5322Message(appended.rawMime);
    expect(parsedDraft.from).toBe("Orbis 智能助手 <orbis_bot@163.com>");
    expect(parsedDraft.subject).toBe("Re: 【重要】国内办公生态连接器评审纪要");
    expect(parsedDraft.textBody).toBe(
      "草稿已生成：所有连接器集成测试均已通过，请您确认后发送。",
    );
  });

  it("enforces EMAIL_DIRECT_SEND_DISABLED safety gate before SMTP connect and sends dot-stuffed UTF-8 MIME when allowDirectSend=true", async () => {
    const mockImap = new MockImapServer();
    const imapPort = await mockImap.listen();
    cleanups.push(() => mockImap.close());

    const mockSmtp = new MockSmtpServer();
    const smtpPort = await mockSmtp.listen();
    cleanups.push(() => mockSmtp.close());

    const { callbacks } = createCollectorCallbacks();

    const makeAdapter = (allowDirectSend?: boolean): EmailConnectorAdapter =>
      new EmailConnectorAdapter(
        {
          id: "mail_gate",
          kind: "email",
          label: "Gate Test Mail",
          enabled: true,
          config: {
            kind: "email",
            preset: "qq",
            address: "bot@qq.com",
            displayName: "Orbis 机器人",
            imapHost: LOOPBACK_HOST,
            imapPort,
            imapTls: false,
            smtpHost: LOOPBACK_HOST,
            smtpPort,
            smtpTls: false,
            ...(allowDirectSend !== undefined ? { allowDirectSend } : {}),
          },
          access: {},
          createdAt: 1,
          updatedAt: 1,
        },
        { password: "qq_smtp_secret_token" },
        callbacks,
        { allowPlaintextForTest: true },
      );

    const lockedDefault = makeAdapter(undefined);
    await expect(
      lockedDefault.sendEmail({
        to: ["target@qq.com"],
        subject: "不应发出的邮件",
        body: "测试阻止直发",
      }),
    ).rejects.toThrow(EMAIL_DIRECT_SEND_DISABLED_MESSAGE);
    expect(mockSmtp.connectionCount).toBe(0);

    const lockedFalse = makeAdapter(false);
    await expect(
      lockedFalse.sendEmail({
        to: ["target@qq.com"],
        subject: "不应发出的邮件",
        body: "测试阻止直发",
      }),
    ).rejects.toThrow(/EMAIL_DIRECT_SEND_DISABLED/);
    expect(mockSmtp.connectionCount).toBe(0);

    const unlocked = makeAdapter(true);
    const sendRes = await unlocked.sendEmail({
      to: ["alice@example.com"],
      cc: ["bob@example.com"],
      bcc: ["audit@example.com"],
      subject: "【正式通知】版本 v0.2 已上线",
      body: "第一行中文内容\n.这一行以英文句点开头\n..双句点行",
    });

    expect(sendRes.messageId).toMatch(/^<.+@qq\.com>$/);
    expect(mockSmtp.connectionCount).toBe(1);
    expect(mockSmtp.capturedMessages).toHaveLength(1);

    const captured = mockSmtp.capturedMessages[0]!;
    expect(captured.authMechanism).toBe("PLAIN");
    expect(captured.authenticatedUser).toBe("bot@qq.com");
    expect(captured.mailFrom).toBe("bot@qq.com");
    expect(captured.rcptTo).toEqual([
      "alice@example.com",
      "bob@example.com",
      "audit@example.com",
    ]);

    const parsedSent = parseRfc5322Message(captured.rawDataUnstuffed);
    expect(parsedSent.rawHeaders["bcc"]).toBeUndefined();
    expect(parsedSent.subject).toBe("【正式通知】版本 v0.2 已上线");
    expect(parsedSent.textBody).toBe(
      "第一行中文内容\n.这一行以英文句点开头\n..双句点行",
    );
  });

  it("establishes baseline UID without flooding old mail, then pushes email.unread_received via IMAP IDLE (* 2 EXISTS)", async () => {
    const mockImap = new MockImapServer();
    const imapPort = await mockImap.listen();
    cleanups.push(() => mockImap.close());

    mockImap.addMessage({
      from: "old@company.com",
      to: ["bot@company.com"],
      subject: "历史存量未读邮件",
      body: "这封历史邮件不应在启动时重复触发事件。",
      seen: false,
    });

    const { callbacks, inboundEvents } = createCollectorCallbacks();
    const adapter = new EmailConnectorAdapter(
      {
        id: "mail_idle",
        kind: "email",
        label: "IDLE 实时监听邮箱",
        enabled: true,
        config: {
          kind: "email",
          preset: "tencent_exmail",
          address: "bot@company.com",
          imapHost: LOOPBACK_HOST,
          imapPort,
          imapTls: false,
          smtpHost: LOOPBACK_HOST,
          smtpPort: 2525,
          smtpTls: false,
          triggerOnUnread: true,
          useIdle: true,
          allowedSenders: ["@vip.company.com"],
        },
        access: {},
        createdAt: 1,
        updatedAt: 1,
      },
      { password: "exmail_password_abc" },
      callbacks,
    );

    await adapter.start();
    cleanups.push(() => adapter.stop());

    expect(adapter.getHealth().status).toBe("connected");
    expect(adapter.lastSeenUid).toBe(1);
    expect(inboundEvents).toHaveLength(0);

    mockImap.addMessage({
      from: "spam@external.org",
      to: ["bot@company.com"],
      subject: "外部广告邮件",
      body: "不在白名单中",
      seen: false,
    });
    mockImap.pushIdleExists(2);

    const vipUid = mockImap.addMessage({
      from: "cto@vip.company.com",
      fromDisplayName: "张总",
      to: ["bot@company.com"],
      subject: "请立即生成线上故障复盘草稿",
      body: "Orbis，请根据今天上午的告警日志整理一份复盘邮件草稿。",
      seen: false,
    });
    mockImap.pushIdleExists(3);

    await waitForCondition(() => inboundEvents.length === 1);

    const evt = inboundEvents[0]!;
    expect(evt.eventType).toBe("email.unread_received");
    expect(evt.connectorId).toBe("mail_idle");
    expect(evt.senderId).toBe("cto@vip.company.com");
    expect(evt.senderName).toBe("张总");
    expect(evt.payload["uid"]).toBe(vipUid);
    expect(evt.payload["subject"]).toBe("请立即生成线上故障复盘草稿");
    expect(evt.payload["snippet"]).toContain("告警日志整理一份复盘邮件草稿");

    await adapter.stop();
    expect(adapter.getHealth().status).toBe("idle");
  });
});

describe("SlackConnectorAdapter over real local HTTP & Socket Mode WebSocketServer", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("connects via Socket Mode, ACKs envelope_id immediately, ignores own bot_id, routes app_mention & block_actions, and replies in thread_ts", async () => {
    const receivedWsFramesFromClient: Array<Record<string, unknown>> = [];
    const postedMessages: Array<Record<string, unknown>> = [];
    const completedUploads: Array<Record<string, unknown>> = [];
    let uploadedBinaryBytes: Buffer = Buffer.alloc(0);
    let activeServerWs: WsSocket | null = null;

    const wss = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          wss.close(() => resolve());
        }),
    );
    const wsAddr = wss.address();
    const wsPort = typeof wsAddr === "object" && wsAddr ? wsAddr.port : 0;

    wss.on("connection", (ws) => {
      activeServerWs = ws;
      ws.on("message", (raw) => {
        const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
        receivedWsFramesFromClient.push(
          JSON.parse(text) as Record<string, unknown>,
        );
      });
      ws.send(JSON.stringify({ type: "hello", num_connections: 1 }));
    });

    let httpPort = 0;
    const httpServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks);
        const authHeader = req.headers["authorization"] ?? "";

        if (req.url === "/api/auth.test") {
          if (authHeader !== "Bearer xoxb-valid-bot-token") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "invalid_auth" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              user_id: "U_ORBIS_BOT",
              user: "orbis",
              team: "Orbis HQ",
            }),
          );
          return;
        }

        if (req.url === "/api/apps.connections.open") {
          if (authHeader !== "Bearer xapp-1-valid-app-token") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "invalid_app_token" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              url: makeLocalEndpoint("ws", wsPort, "/link"),
            }),
          );
          return;
        }

        if (req.url === "/api/chat.postMessage") {
          const parsed = JSON.parse(rawBody.toString("utf8")) as Record<
            string,
            unknown
          >;
          postedMessages.push(parsed);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, ts: "1734520099.000200" }));
          return;
        }

        if (req.url === "/api/files.getUploadURLExternal") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              upload_url: makeLocalEndpoint("http", httpPort, "/upload/F_001"),
              file_id: "F_001",
            }),
          );
          return;
        }

        if (req.url === "/upload/F_001") {
          uploadedBinaryBytes = rawBody;
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("OK - 200");
          return;
        }

        if (req.url === "/api/files.completeUploadExternal") {
          completedUploads.push(
            JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>,
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) =>
      httpServer.listen(0, LOOPBACK_HOST, () => {
        const addr = httpServer.address();
        if (addr && typeof addr === "object") {
          httpPort = addr.port;
        }
        resolve();
      }),
    );
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
        }),
    );

    const { callbacks, inboundMessages, cardActions } =
      createCollectorCallbacks();

    const slack = new SlackConnectorAdapter(
      {
        id: "slack_hq",
        kind: "slack",
        label: "Orbis Slack",
        enabled: true,
        config: {
          kind: "slack",
          apiBaseUrl: makeLocalEndpoint("http", httpPort, "/api"),
        },
        access: {},
        createdAt: 1,
        updatedAt: 1,
      },
      {
        appToken: "xapp-1-valid-app-token",
        botToken: "xoxb-valid-bot-token",
      },
      callbacks,
    );

    const probe = await slack.probe();
    expect(probe.ok).toBe(true);
    expect(probe.detail).toContain("orbis @ Orbis HQ");

    await slack.start();
    cleanups.push(() => slack.stop());
    await waitForCondition(() => activeServerWs !== null);

    // 1. Self-message from own bot_id MUST be ACKed on envelope_id but ignored for onInboundMessage
    activeServerWs!.send(
      JSON.stringify({
        envelope_id: "env_self_bot",
        type: "events_api",
        payload: {
          event: {
            type: "message",
            bot_id: "B_ORBIS",
            user: "U_ORBIS_BOT",
            channel: "C_ENG",
            text: "Bot own output",
            ts: "1734520000.000001",
          },
        },
      }),
    );

    // 2. Real user app_mention in channel
    activeServerWs!.send(
      JSON.stringify({
        envelope_id: "env_mention_42",
        type: "events_api",
        payload: {
          event: {
            type: "app_mention",
            user: "U_ALICE",
            channel: "C_ENG",
            text: "<@U_ORBIS_BOT> 请检查生产集群构建状态",
            ts: "1734520010.000100",
          },
        },
      }),
    );

    await waitForCondition(() => inboundMessages.length === 1);
    expect(receivedWsFramesFromClient).toContainEqual({
      envelope_id: "env_self_bot",
    });
    expect(receivedWsFramesFromClient).toContainEqual({
      envelope_id: "env_mention_42",
    });

    const inbound = inboundMessages[0]!;
    expect(inbound.senderId).toBe("U_ALICE");
    expect(inbound.chatId).toBe("C_ENG");
    expect(inbound.chatType).toBe("group");
    expect(inbound.mentionsBot).toBe(true);
    expect(inbound.threadId).toBe("1734520010.000100");
    expect(inbound.text).toContain("请检查生产集群构建状态");

    // 3. Reply into the same thread with a Block Kit decision card + external file upload
    const sendRes = await slack.sendMessage({
      chatId: inbound.chatId,
      text: "构建已完成，是否发布到预发环境？",
      replyToken: inbound.replyToken,
      card: {
        taskId: "task_deploy_99",
        title: "预发环境发布确认",
        body: "所有 128 项检查已通过。",
        buttons: [
          { id: "approve", label: "批准发布", tone: "primary" },
          { id: "reject", label: "取消", tone: "danger" },
        ],
      },
      attachments: [
        {
          filename: "build-report.txt",
          mimeType: "text/plain",
          data: Buffer.from("BUILD_OK=true\n", "utf8"),
        },
      ],
    });

    expect(sendRes.messageId).toBe("1734520099.000200");
    expect(postedMessages).toHaveLength(1);
    expect(postedMessages[0]?.["channel"]).toBe("C_ENG");
    expect(postedMessages[0]?.["thread_ts"]).toBe("1734520010.000100");
    expect(Array.isArray(postedMessages[0]?.["blocks"])).toBe(true);

    expect(uploadedBinaryBytes.toString("utf8")).toBe("BUILD_OK=true\n");
    expect(completedUploads).toHaveLength(1);
    expect(completedUploads[0]?.["channel_id"]).toBe("C_ENG");
    expect(completedUploads[0]?.["thread_ts"]).toBe("1734520010.000100");

    // 4. Interactive block_actions callback
    activeServerWs!.send(
      JSON.stringify({
        envelope_id: "env_action_77",
        type: "interactive",
        payload: {
          type: "block_actions",
          user: { id: "U_ALICE", name: "Alice" },
          channel: { id: "C_ENG" },
          message: { ts: "1734520099.000200", thread_ts: "1734520010.000100" },
          actions: [
            {
              action_id: "approve",
              block_id: "task_deploy_99",
              value: JSON.stringify({
                taskId: "task_deploy_99",
                actionId: "approve",
              }),
            },
          ],
        },
      }),
    );

    await waitForCondition(() => cardActions.length === 1);
    expect(receivedWsFramesFromClient).toContainEqual({
      envelope_id: "env_action_77",
    });
    expect(cardActions[0]?.actionKey).toBe("approve");
    expect(cardActions[0]?.taskId).toBe("task_deploy_99");
    expect(cardActions[0]?.senderId).toBe("U_ALICE");
    expect(cardActions[0]?.replyToken?.threadId).toBe("1734520010.000100");

    // 5. Graceful Socket Mode reconnect on `{ type: "disconnect" }` + direct IM handling
    const previousSocket = activeServerWs!;
    previousSocket.send(
      JSON.stringify({
        type: "disconnect",
        reason: "refresh_requested",
      }),
    );
    await waitForCondition(
      () => activeServerWs !== null && activeServerWs !== previousSocket,
    );

    activeServerWs!.send(
      JSON.stringify({
        envelope_id: "env_dm_1",
        type: "events_api",
        payload: {
          event: {
            type: "message",
            channel_type: "im",
            user: "U_BOB",
            channel: "D_BOB_DM",
            text: "私聊测试消息",
            ts: "1734520200.000300",
          },
        },
      }),
    );

    await waitForCondition(() => inboundMessages.length === 2);
    expect(inboundMessages[1]?.chatType).toBe("direct");
    expect(inboundMessages[1]?.chatId).toBe("D_BOB_DM");
    expect(inboundMessages[1]?.text).toBe("私聊测试消息");

    await slack.stop();
  });
});

describe("WebhookConnectorAdapter HMAC-SHA256 & replay window security", () => {
  it("accepts valid Orbis timestamped HMAC and GitHub X-Hub-Signature-256, and rejects bad signatures & expired timestamps", async () => {
    const signingSecret = "whsec_orbis_unit_test_secret_key_2026";
    const { callbacks, inboundEvents } = createCollectorCallbacks();

    const webhook = new WebhookConnectorAdapter(
      {
        id: "wh_ci",
        kind: "webhook",
        label: "CI Webhook",
        enabled: true,
        config: {
          kind: "webhook",
          requireSignature: true,
          replayWindowSeconds: 300,
          eventSummaryHint: "GitHub CI",
        },
        access: {},
        createdAt: 1,
        updatedAt: 1,
      },
      { signingSecret },
      callbacks,
    );

    await webhook.start();
    expect((await webhook.probe()).ok).toBe(true);

    const nowMs = 1_766_085_136_000;
    const nowSec = String(Math.floor(nowMs / 1_000));
    const orbisBody = Buffer.from(
      JSON.stringify({ pipeline: "nightly-e2e", status: "failed" }),
      "utf8",
    );
    const orbisSig = createHmac("sha256", signingSecret)
      .update(`${nowSec}.`, "utf8")
      .update(orbisBody)
      .digest("hex");

    const okOrbis = await webhook.handleWebhookRequest({
      headers: {
        "x-orbis-timestamp": nowSec,
        "x-orbis-signature-256": `sha256=${orbisSig}`,
        "x-orbis-delivery": "dlv_001",
      },
      rawBody: orbisBody,
      receivedAt: nowMs,
    });
    expect(okOrbis.status).toBe(202);
    expect(okOrbis.body["ok"]).toBe(true);
    expect(inboundEvents).toHaveLength(1);
    expect(inboundEvents[0]?.eventType).toBe("webhook.received");
    expect(inboundEvents[0]?.payload).toEqual({
      pipeline: "nightly-e2e",
      status: "failed",
    });

    const ghBody = Buffer.from(
      JSON.stringify({ action: "opened", number: 116 }),
      "utf8",
    );
    const ghSig = createHmac("sha256", signingSecret).update(ghBody).digest("hex");
    const okGithub = await webhook.handleWebhookRequest({
      headers: {
        "X-Hub-Signature-256": `sha256=${ghSig}`,
        "X-GitHub-Event": "pull_request",
        "X-GitHub-Delivery": "gh_uuid_116",
      },
      rawBody: ghBody,
      receivedAt: nowMs,
    });
    expect(okGithub.status).toBe(202);
    expect(inboundEvents).toHaveLength(2);
    expect(inboundEvents[1]?.eventType).toBe("pull_request");
    expect(inboundEvents[1]?.eventId).toBe("webhook:wh_ci:gh_uuid_116");

    const badSigRes = await webhook.handleWebhookRequest({
      headers: {
        "x-orbis-timestamp": nowSec,
        "x-orbis-signature-256": `sha256=${"0".repeat(64)}`,
      },
      rawBody: orbisBody,
      receivedAt: nowMs,
    });
    expect(badSigRes).toEqual({
      status: 401,
      body: { ok: false, error: "invalid_webhook_signature" },
    });
    expect(inboundEvents).toHaveLength(2);

    const expiredSec = String(Math.floor((nowMs - 600_000) / 1_000));
    const expiredValidHmac = createHmac("sha256", signingSecret)
      .update(`${expiredSec}.`, "utf8")
      .update(orbisBody)
      .digest("hex");
    const replayRes = await webhook.handleWebhookRequest({
      headers: {
        "x-orbis-timestamp": expiredSec,
        "x-orbis-signature-256": `sha256=${expiredValidHmac}`,
      },
      rawBody: orbisBody,
      receivedAt: nowMs,
    });
    expect(replayRes).toEqual({
      status: 401,
      body: { ok: false, error: "webhook_timestamp_expired" },
    });
    expect(inboundEvents).toHaveLength(2);

    await webhook.stop();
  });
});
