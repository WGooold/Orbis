/**
 * `DeviceLink` 的行为单测（spec §5.3 / §6.2）。
 *
 * 这里用真的握手与真的 AEAD，只把底层 socket 换成内存里的两口箱子——因为要验的正是
 * 「哪条路上的会话在说话」和「探针的回声算不算得对」，这两件事在假的密码学上验不出来。
 */
import { describe, expect, it, vi } from "vitest";

import {
  DeviceHandshake,
  E2eChannel,
  buildPlaintextEnvelope,
  generateX25519KeyPair,
  randomKey,
  readHandshakeEnvelope,
  toBase64Url,
  verifyActiveHandshakeReset,
  verifyReactiveHandshakeReset,
  type DeviceRecord,
} from "@orbis/e2e";
import { EnvelopeReassembler, PIECE_HEADER_BYTES, type EnvelopeChannel, type EnvelopeV2, type OutboundQueueDiagnostic, type PathKind } from "@orbis/protocol";

import { DeviceLink, SESSION_SYNC_WIRE_LIMIT_BYTES, sessionSyncWireBytes, type PathSink } from "./device-link.js";
import { outboundQueueSource } from "./outbound-queue-diagnostics.js";

const HOST_ID = "host-1";
const DEVICE_ID = "device-1";
const ROOM = "room-1";
/** 对端（设备）用 'D' 标自己的探针：host 侧只认自己的 'H'，用它验"不是自己的就原样回一遍"。 */
const PROBE_TAG_DEVICE = 0x44;

/** 假手机的一条路径：会握手、会回声探针、会发业务帧，其余什么都不做。 */
class FakePeer {
  readonly kind: PathKind;
  readonly #handshake: DeviceHandshake;
  #channel: E2eChannel | undefined;
  #probeCounter = 0;
  pingsSeen = 0;

  constructor(kind: PathKind, pskRoot: Buffer, five = false) {
    this.kind = kind;
    this.#handshake = new DeviceHandshake(pskRoot, five);
  }

  get ready(): boolean {
    return this.#channel !== undefined;
  }

  get hostToDeviceKey(): Buffer {
    return this.#require().hostToDeviceKey;
  }

  matchesSent(ch: EnvelopeChannel, n: number, ctHash: string): boolean {
    return this.#require().matchesSentCiphertext(ch, n, ctHash);
  }

  hello(): EnvelopeV2 {
    return this.#plain(this.#handshake.start());
  }

  /** 读 HS2、回来 HS3，并落下这条路径自己的会话密钥。 */
  accept(envelope: EnvelopeV2): EnvelopeV2 {
    const body = readHandshakeEnvelope(envelope);
    if (body.type !== "hs2") throw new Error(`期望 hs2，收到 ${body.type}`);
    const hs3 = this.#handshake.accept(body);
    this.#channel = new E2eChannel({ keys: this.#handshake.keys, role: "device" });
    return this.#plain(hs3);
  }

  /** 原样回声 —— 探针测的就是这条路自己的往返。 */
  echoPing(envelope: EnvelopeV2): EnvelopeV2 {
    const channel = this.#require();
    const payload = channel.open(envelope);
    if (payload === undefined) throw new Error("unexpected stale ping in test");
    this.pingsSeen += 1;
    return this.#seal("ping", payload, "ctl");
  }

  /** 对端自己的探针，标签是 'D'。 */
  buildProbe(): EnvelopeV2 {
    const token = Buffer.alloc(8);
    token.writeBigUInt64BE(BigInt(this.#probeCounter));
    this.#probeCounter += 1;
    return this.#seal("ping", Buffer.concat([Buffer.from([PROBE_TAG_DEVICE]), token]), "ctl");
  }

  sendData(text: string): EnvelopeV2 {
    return this.#seal("data", Buffer.from(text, "utf8"), "ctl");
  }

  open(envelope: EnvelopeV2): Buffer {
    const payload = this.#require().open(envelope);
    // 测试里没有重放场景：拿到 undefined 说明用例本身发错了帧。
    if (payload === undefined) throw new Error("unexpected stale frame in test");
    return payload;
  }

  #plain(body: unknown): EnvelopeV2 {
    return buildPlaintextEnvelope({ kind: "hs", room: ROOM, from: DEVICE_ID, to: HOST_ID, body });
  }

  #seal(kind: "data" | "ping", payload: Uint8Array, ch: "ctl" | "msg" | "bulk"): EnvelopeV2 {
    const channel = this.#require();
    return channel.seal(
      { k: kind, room: ROOM, from: DEVICE_ID, to: HOST_ID, n: channel.nextSequence(ch), ch },
      payload,
    );
  }

  #require(): E2eChannel {
    if (this.#channel === undefined) throw new Error("还没握手");
    return this.#channel;
  }
}

function deviceRecord(pskRoot: Buffer): DeviceRecord {
  return {
    deviceId: DEVICE_ID,
    devicePub: toBase64Url(generateX25519KeyPair().publicRaw),
    pskRoot: toBase64Url(pskRoot),
    label: "",
    createdAt: 0,
    revoked: false,
  };
}

/** 把 DeviceLink 与一组假手机接起来：出站的帧进 `outbox`，测试再手动喂回去。 */
function harness(input: { probeIntervalMs?: number; pskRoot: Buffer; bulkQueueLimitBytes?: number;
  relayHistoryMode?: "shared" | "background"; fiveStreams?: boolean;
  msgQueueLimitBytes?: number;
  stalePathSuspectMs?: number;
  suspectProbeDeadlineMs?: number;
  onQueueDiagnostic?: (kind: PathKind, sample: OutboundQueueDiagnostic) => void }) {
  const outbox: { kind: PathKind; envelope: EnvelopeV2 }[] = [];
  const payloads: string[] = [];
  const changes: { from: PathKind | undefined; to: PathKind | undefined }[] = [];
  /** 每一次「握手完成」通知，按路径记（同一条路上重新握手会出现两次）。 */
  const sessions: PathKind[] = [];
  const rttUpdates: { kind: PathKind; rttMs: number }[] = [];
  const reachabilityChanges: boolean[] = [];
  const peers = new Map<PathKind, FakePeer>();
  const record = (change: { from: PathKind | undefined; to: PathKind | undefined }): void => {
    changes.push({ from: change.from, to: change.to });
  };
  const link = new DeviceLink({
    hostId: HOST_ID,
    device: deviceRecord(input.pskRoot),
    probeIntervalMs: input.probeIntervalMs ?? 0,
    ...(input.stalePathSuspectMs === undefined ? {} : { stalePathSuspectMs: input.stalePathSuspectMs }),
    ...(input.suspectProbeDeadlineMs === undefined ? {} : { suspectProbeDeadlineMs: input.suspectProbeDeadlineMs }),
    ...(input.relayHistoryMode === undefined ? {} : { relayHistoryMode: input.relayHistoryMode }),
    ...(input.bulkQueueLimitBytes === undefined ? {} : { bulkQueueLimitBytes: input.bulkQueueLimitBytes }),
    ...(input.msgQueueLimitBytes === undefined ? {} : { msgQueueLimitBytes: input.msgQueueLimitBytes }),
    ...(input.onQueueDiagnostic === undefined ? {} : { onQueueDiagnostic: input.onQueueDiagnostic }),
    onPayload: (payload) => payloads.push(payload.toString("utf8")),
    // 生效路径的宣布有两个来源：握手完成（`onSessionReady`）与之后换路（`onActivePathChange`）。
    // 这个装置关心的是「宣布过哪些路径」，所以两条都记进来。
    onActivePathChange: record,
    onReachabilityChange: (reachable) => reachabilityChanges.push(reachable),
    onActiveRttUpdated: (kind, rttMs) => rttUpdates.push({ kind, rttMs }),
    onSessionReady: (kind, _active, change) => {
      sessions.push(kind);
      if (change.changed) record(change);
    },
  });

    const attach = (
    kind: PathKind,
    backlog?: () => number,
    onWrite?: (envelope: EnvelopeV2) => void,
    channelBacklog?: (channel: EnvelopeChannel) => number,
    onClose?: () => void,
  ): FakePeer => {
    const peer = new FakePeer(kind, input.pskRoot, input.fiveStreams);
    peers.set(kind, peer);
    const sink: PathSink = (envelope) => {
      outbox.push({ kind, envelope });
      onWrite?.(envelope);
    };
    // 多路复用器靠它判水位：`bulk` 只在「socket 还没发出去的字节」低的时候才写得进去。
    if (backlog !== undefined) sink.backlog = backlog;
    if (channelBacklog !== undefined) sink.channelBacklog = channelBacklog;
    if (onClose !== undefined) sink.close = onClose;
    sink.supportsHistoryStreams = () => input.fiveStreams === true;
    link.attach(kind, sink);
    return peer;
  };

  /**
   * 出口上出现了哪些**消息**（按 channel + 序号归组）。
   *
   * 大消息现在会被切成多片（issue 03），所以「一条消息」不再等于「一个出口条目」：
   * 同一片的所有片共用原信封的 `n`。断言必须按消息算，否则重建粒度一改这些用例就假红。
   */
  const messagesSent = (): string[] => [
    ...new Set(outbox.map((entry) => `${entry.envelope.hdr.ch}:${entry.envelope.hdr.n}`)),
  ];

  const peer = (kind: PathKind): FakePeer => {
    const existing = peers.get(kind);
    if (existing !== undefined) return existing;
    throw new Error(`${kind} 上没有对端`);
  };

  /** 在这条路径上跑完 HS1 / HS2 / HS3。 */
  const handshake = (kind: PathKind): void => {
    const target = peers.get(kind) ?? attach(kind);
    link.handle(kind, target.hello());
    const hs2 = shift("relay 或 lan 上的 HS2");
    link.handle(kind, target.accept(hs2.envelope));
  };

  const shift = (what: string): { kind: PathKind; envelope: EnvelopeV2 } => {
    const entry = outbox.shift();
    if (entry === undefined) throw new Error(`没有收到${what}`);
    return entry;
  };

  /** 让主机探一次，并把回声喂回去。 */
  const probeRoundTrip = (): void => {
    link.probeNow();
    for (const probe of outbox.splice(0, outbox.length)) {
      link.handle(probe.kind, peer(probe.kind).echoPing(probe.envelope));
    }
  };

  return { link, outbox, payloads, changes, sessions, rttUpdates, reachabilityChanges, attach, handshake, probeRoundTrip, peer, shift, messagesSent };
}

describe("Relay history isolation", () => {
  it("negotiates independent history and catchup, preserves priority, encrypted contents and completion budgets", async () => {
    const h = harness({ pskRoot: randomKey(), relayHistoryMode: "background", fiveStreams: true });
    let blocked = true;
    h.attach("relay", () => 0, undefined, lane => blocked && ["history", "catchup", "bulk"].includes(lane) ? 1_000_000 : 0);
    h.handshake("relay"); h.outbox.length = 0;
    const historyDone = vi.fn(), catchupDone = vi.fn();
    try {
      expect(h.link.sendBinary(Buffer.from("file"))).toBe(true);
      expect(h.link.sendSessionSnapshot(Buffer.from("background"), catchupDone, undefined, undefined, "catchup")).toBe(true);
      expect(h.link.sendSessionSnapshot(Buffer.from("manual history"), historyDone, undefined, undefined, "history")).toBe(true);
      expect(h.link.send(Buffer.from("live"), "msg")).toBe(true);
      expect(h.peer("relay").open(h.outbox.shift()!.envelope).toString()).toBe("live");
      expect(historyDone).not.toHaveBeenCalled(); expect(catchupDone).not.toHaveBeenCalled();
      blocked = false;
      await vi.waitFor(() => expect(historyDone).toHaveBeenCalledExactlyOnceWith(true));
      expect(catchupDone).toHaveBeenCalledExactlyOnceWith(true);
      expect(h.outbox.map(entry => entry.envelope.hdr.ch)).toEqual(["history", "catchup", "bulk"]);
      expect(h.outbox.map(entry => h.peer("relay").open(entry.envelope).toString())).toEqual(["manual history", "background", "file"]);
      expect(h.link.sessionSyncQueuedBytes).toBe(0);
    } finally { h.link.close(); }
  });

  it("releases both independent pending deliveries once on path loss", () => {
    const h = harness({ pskRoot: randomKey(), relayHistoryMode: "background", fiveStreams: true });
    h.attach("relay", () => 0, undefined, lane => lane === "history" || lane === "catchup" ? 1_000_000 : 0);
    h.handshake("relay"); h.outbox.length = 0;
    const done = vi.fn();
    try {
      for (const range of ["history", "catchup"] as const) expect(h.link.sendSessionSnapshot(Buffer.from(range), done, undefined, undefined, range)).toBe(true);
      h.link.detach("relay"); h.link.detach("relay");
      expect(done.mock.calls).toEqual([[false], [false]]);
      expect(h.link.sessionSyncQueuedBytes).toBe(0);
      expect(h.outbox).toEqual([]);
    } finally { h.link.close(); }
  });

  it("keeps chat and the active path alive when file traffic fills the background lane", () => {
    const h = harness({ pskRoot: randomKey(), relayHistoryMode: "background", bulkQueueLimitBytes: 100_000 });
    h.attach("relay", () => 1_000_000, undefined, lane => lane === "bulk" ? 1_000_000 : 0);
    h.handshake("relay"); h.outbox.length = 0;
    const done = vi.fn();
    try {
      expect(h.link.sendBinary(Buffer.alloc(64_000, 7))).toBe(true);
      expect(h.link.sendSessionSnapshot(Buffer.alloc(64_000, 8), done, undefined, undefined, "catchup")).toBe(false);
      expect(h.link.sessionSyncRejection?.reason).toBe("message_byte_limit");
      expect(h.link.active).toBe("relay");
      expect(h.link.sessionSyncQueuedBytes).toBe(0);
      expect(done).not.toHaveBeenCalled();
      expect(h.link.send(Buffer.from("chat stays usable"), "msg")).toBe(true);
      expect(h.peer("relay").open(h.outbox[0]!.envelope).toString()).toBe("chat stays usable");
    } finally { h.link.close(); }
  });
  it.each(["shared", "background"] as const)("%s: compares live/preview progress while a real encrypted history is queued", async (mode) => {
    const h = harness({ pskRoot: randomKey(), relayHistoryMode: mode });
    const pending: Record<EnvelopeChannel, number> = { ctl: 0, msg: 0, bulk: 0, history: 0, catchup: 0 };
    let draining = false;
    h.attach("relay", () => pending.ctl + pending.msg + pending.bulk,
      envelope => { if (envelope.hdr.ch && !draining) pending[envelope.hdr.ch] += envelope.ct.length; },
      channel => pending[channel]);
    h.handshake("relay"); h.outbox.length = 0;
    const history = Buffer.from(JSON.stringify({ type: "history", text: "旧记录🙂".repeat(40_000) }));
    const done = vi.fn(), progress = vi.fn();
    try {
      expect(h.link.sendSessionSnapshot(history, done, progress, undefined, "catchup")).toBe(true);
      expect(done).not.toHaveBeenCalled();
      expect(h.link.sessionSyncQueuedBytes).toBeGreaterThan(0);
      expect(h.link.send(Buffer.from("live update"), "msg")).toBe(true);
      expect(h.link.sendSessionSnapshot(Buffer.from("preview"), () => undefined, undefined, undefined, "preview")).toBe(true);
      expect(h.link.sendSessionSnapshot(Buffer.from("manual history"), () => undefined, undefined, undefined, "history")).toBe(true);
      expect(h.link.send(Buffer.from("execution=running"), "ctl")).toBe(true);
      const assembler = new EnvelopeReassembler();
      const received: string[] = [];
      const consume = (): void => {
        for (const entry of h.outbox.splice(0)) {
          const envelope = assembler.accept(entry.envelope);
          if (envelope) received.push(h.peer("relay").open(envelope).toString());
        }
      };
      consume();
      expect(received).toEqual(mode === "background"
        ? ["live update", "preview", "manual history", "execution=running"] : ["execution=running"]);
      pending.ctl = pending.msg = pending.bulk = 0; draining = true;
      await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(true));
      consume();
      expect(received).toEqual(mode === "background"
        ? ["live update", "preview", "manual history", "execution=running", history.toString()]
        : ["execution=running", history.toString(), "live update", "preview", "manual history"]);
      expect(progress.mock.calls.length).toBeGreaterThan(1);
      expect(h.link.sessionSyncQueuedBytes).toBe(0);
    } finally { h.link.close(); }
  });

  it.each(["preview", "history", "catchup", undefined] as const)("keeps LAN and default shared behavior for range=%s", (range) => {
    for (const [kind, mode] of [["lan", "background"], ["relay", "shared"]] as const) {
      const h = harness({ pskRoot: randomKey(), relayHistoryMode: mode });
      try {
        h.attach(kind); h.handshake(kind); h.outbox.length = 0;
        expect(h.link.sendSessionSnapshot(Buffer.from("page"), () => undefined, undefined, undefined, range)).toBe(true);
        expect(h.outbox.map(entry => entry.envelope.hdr.ch)).toEqual(["msg"]);
        expect(h.peer(kind).open(h.outbox[0]!.envelope).toString()).toBe("page");
      } finally { h.link.close(); }
    }
  });

  it.each(["preview", "history", undefined] as const)("keeps foreground reads on msg in background mode, range=%s", range => {
    const h = harness({ pskRoot: randomKey(), relayHistoryMode: "background" });
    try {
      h.attach("relay"); h.handshake("relay"); h.outbox.length = 0;
      expect(h.link.sendSessionSnapshot(Buffer.from("foreground"), () => undefined, undefined, undefined, range)).toBe(true);
      expect(h.outbox.map(entry => entry.envelope.hdr.ch)).toEqual(["msg"]);
    } finally { h.link.close(); }
  });

  it.each(["history", "catchup"] as const)("fails a pending %s delivery once on path loss and releases its budget", (range) => {
    const h = harness({ pskRoot: randomKey(), relayHistoryMode: "background" });
    h.attach("relay", () => 1_000_000); h.handshake("relay"); h.outbox.length = 0;
    const done = vi.fn();
    try {
      expect(h.link.sendSessionSnapshot(Buffer.alloc(100_000, 7), done, undefined, undefined, range)).toBe(true);
      expect(h.link.sessionSyncQueuedBytes).toBeGreaterThan(0);
      h.link.detach("relay");
      expect(done).toHaveBeenCalledExactlyOnceWith(false);
      expect(h.link.sessionSyncQueuedBytes).toBe(0);
      h.link.detach("relay");
      expect(done).toHaveBeenCalledTimes(1);
    } finally { h.link.close(); }
  });
});

describe("DeviceLink", () => {
  it("admits details before sealing with an independent bounded bulk budget and keeps chat/control priority", async () => {
    const h = harness({ pskRoot: randomKey() }); let backlog = 10_000_000;
    h.attach("lan", () => backlog); h.handshake("lan");
    try {
      const payload = Buffer.alloc(40 * 1024, 65);
      const count = Math.floor(256 * 1024 / sessionSyncWireBytes(payload.length));
      for (let i = 0; i < count; i++) expect(h.link.sendToolContent(payload)).toBe(true);
      expect(h.link.sendToolContent(payload)).toBe(false);
      expect(h.link.sendToolContent(Buffer.alloc(65_537))).toBe(false);
      expect(h.link.toolContentQueuedBytes).toBeLessThanOrEqual(256 * 1024);
      expect(h.link.sessionSyncQueuedBytes).toBe(0);
      expect(h.link.sendSessionSnapshot(Buffer.from("chat"), () => {})).toBe(true);
      expect(h.link.send(Buffer.from("stop"), "ctl")).toBe(true);
      backlog = 0; await vi.waitFor(() => expect(h.link.toolContentQueuedBytes).toBe(0));
      expect(h.messagesSent()).toEqual(["ctl:1", "msg:1", ...Array.from({ length: count }, (_, i) => `bulk:${i + 1}`)]);
    } finally { h.link.close(); }
  });

  it("releases pending detail bytes when their encrypted path is invalidated", () => {
    const h = harness({ pskRoot: randomKey() }); h.attach("relay", () => 10_000_000); h.handshake("relay");
    expect(h.link.sendToolContent(Buffer.alloc(60 * 1024))).toBe(true);
    expect(h.link.toolContentQueuedBytes).toBeGreaterThan(0);
    h.link.detach("relay"); expect(h.link.toolContentQueuedBytes).toBe(0); h.link.close();
  });
  it("attributes real encrypted slices and resets queue diagnostics after detaching a path", () => {
    vi.useFakeTimers({ now: 1_000 });
    const samples: { path: PathKind; sample: OutboundQueueDiagnostic }[] = [];
    const h = harness({ pskRoot: randomKey(), onQueueDiagnostic: (path, sample) => { samples.push({ path, sample }); } });
    let backlog = 10_000_000;
    h.attach("lan", () => backlog);
    h.handshake("lan");
    const message = { type: "runtime.event", runtimeId: "runtime-a", event: {
      type: "session.patch", sessionId: "session-a", live: { text: "private-chat".repeat(80_000) },
    } };
    const payload = Buffer.from(JSON.stringify(message));
    try {
      expect(h.link.send(payload, "msg", outboundQueueSource(message, payload.byteLength))).toBe(true);
      expect(samples).toHaveLength(1);
      expect(samples[0]).toMatchObject({ path: "lan", sample: { sources: [expect.objectContaining({
        type: "runtime.event", eventType: "session.patch", runtimeId: "runtime-a", sessionId: "session-a", maxPayloadBytes: payload.byteLength,
      })] } });
      vi.setSystemTime(6_000);
      h.link.send(Buffer.from("status"), "ctl");
      const fullSample = samples[1]!.sample;
      backlog = 0;
      vi.advanceTimersByTime(2);
      const pieces = h.outbox.filter(({ envelope }) => envelope.hdr.ch === "msg");
      expect(pieces.length).toBeGreaterThan(1);
      expect(fullSample.nonBulkQueuedBytes).toBe(pieces.reduce((bytes, { envelope }) => bytes + envelope.ct.length + PIECE_HEADER_BYTES, 0));
      const reassembler = new EnvelopeReassembler();
      const full = pieces.map(({ envelope }) => reassembler.accept(envelope)).find(envelope => envelope !== undefined);
      expect(h.peer("lan").open(full!)).toEqual(payload);
      expect(JSON.stringify(samples)).not.toContain("private-chat");

      h.link.detach("lan");
      h.outbox.length = 0;
      backlog = 10_000_000;
      h.attach("lan", () => backlog);
      h.handshake("lan");
      expect(h.link.sendSessionSnapshot(payload, () => {}, undefined, {
        type: "runtime.event", eventType: "session.snapshot", runtimeId: "runtime-b", sessionId: "session-b", payloadBytes: payload.byteLength,
      })).toBe(true);
      expect(samples[2]!.sample.sources).toEqual([expect.objectContaining({ runtimeId: "runtime-b", sessionId: "session-b", eventType: "session.snapshot" })]);
      h.link.close();
      vi.advanceTimersByTime(10_000);
      expect(samples).toHaveLength(3);
    } finally { h.link.close(); vi.useRealTimers(); }
  });

  it("admits sync pages before sealing, retains every slice under backlog, and releases only after the last write", async () => {
    const h = harness({ pskRoot: randomKey() });
    let backlog = 10_000_000;
    h.attach("relay", () => backlog);
    h.handshake("relay");
    const done = vi.fn();
    const payload = Buffer.alloc(1024 * 1024, 65);
    try {
      for (let index = 0; index < 5; index++) expect(h.link.sendSessionSnapshot(payload, done)).toBe(true);
      expect(h.link.sendSessionSnapshot(payload, done)).toBe(false);
      expect(h.link.sessionSyncRejection?.reason).toBe("sync_byte_limit");
      expect(h.link.sessionSyncQueuedBytes).toBeLessThanOrEqual(SESSION_SYNC_WIRE_LIMIT_BYTES);
      expect(done).not.toHaveBeenCalled();
      expect(h.outbox).toHaveLength(0);
      backlog = 0;
      await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(5));
      expect(done.mock.calls).toEqual(Array.from({ length: 5 }, () => [true]));
      expect(h.link.sessionSyncQueuedBytes).toBe(0);
      const reassembler = new EnvelopeReassembler();
      const messages: Buffer[] = [];
      for (const { envelope } of h.outbox) {
        const full = reassembler.accept(envelope);
        if (full !== undefined) messages.push(h.peer("relay").open(full));
      }
      expect(messages).toHaveLength(5);
      // Buffer.equals checks every byte without generic deep equality enumerating megabytes.
      for (const [index, message] of messages.entries()) {
        expect(message.equals(payload), `snapshot ${index}`).toBe(true);
      }
      expect(h.messagesSent()).toEqual(["msg:1", "msg:2", "msg:3", "msg:4", "msg:5"]);
      h.link.sendSessionSnapshot(Buffer.from("next"), done);
      expect(h.messagesSent()).toEqual(["msg:1", "msg:2", "msg:3", "msg:4", "msg:5", "msg:6"]);
    } finally { h.link.close(); }
  }, 30_000);

  it("admits sync on LAN despite an independent bulk backlog and sends it before bulk", async () => {
    const h = harness({ pskRoot: randomKey() });
    let backlog = 10_000_000;
    h.attach("lan", () => backlog);
    h.handshake("lan");
    const payload = Buffer.alloc(1024 * 1024, 66);
    const done = vi.fn();
    try {
      // Ciphertext alone exceeds the sync budget; bulk has its own 64 MiB budget.
      for (let index = 0; index < 10; index++) expect(h.link.sendBinary(payload)).toBe(true);
      expect(h.link.sendSessionSnapshot(Buffer.from("snapshot"), done)).toBe(true);
      expect(h.link.sessionSyncRejection).toBeUndefined();
      expect(h.link.send(Buffer.from("status"), "ctl")).toBe(true);
      expect(h.messagesSent()).toEqual(["ctl:1"]);
      backlog = 0;
      await vi.waitFor(() => expect(h.messagesSent()).toHaveLength(12));
      expect(h.messagesSent().slice(0, 3)).toEqual(["ctl:1", "msg:1", "bulk:1"]);
      expect(done.mock.calls).toEqual([[true]]);
      const reassembler = new EnvelopeReassembler();
      const messages: Buffer[] = [];
      for (const { envelope } of h.outbox) {
        const full = reassembler.accept(envelope);
        if (full !== undefined) messages.push(h.peer("lan").open(full));
      }
      const expected = [Buffer.from("status"), Buffer.from("snapshot"), ...Array.from({ length: 10 }, () => payload)];
      expect(messages).toHaveLength(expected.length);
      for (const [index, message] of messages.entries()) {
        expect(message.equals(expected[index]!), `payload ${index}`).toBe(true);
      }
      expect(h.link.sessionSyncQueuedBytes).toBe(0);
    } finally { h.link.close(); }
  }, 30_000);

  it("still rejects a real non-bulk queue overflow before consuming the sync nonce", async () => {
    const samples: OutboundQueueDiagnostic[] = [];
    const h = harness({ pskRoot: randomKey(), msgQueueLimitBytes: 2 * 1024 * 1024,
      onQueueDiagnostic: (_path, sample) => { samples.push(sample); } });
    let backlog = 10_000_000;
    h.attach("lan", () => backlog);
    h.handshake("lan");
    const done = vi.fn();
    try {
      // 使用可配置的较小预算，让用例保持轻量；默认生产预算是 32 MiB。
      // 第一条消息留在背压队列中，第二条 snapshot 在封帧前发现剩余空间不足。
      expect(h.link.send(Buffer.alloc(1_000_000), "msg")).toBe(true);
      expect(h.link.sendSessionSnapshot(Buffer.alloc(1_000_000), done)).toBe(false);
      expect(h.link.sessionSyncRejection).toMatchObject({ reason: "message_byte_limit", path: "lan", bulkQueuedBytes: 0 });
      expect(h.link.sessionSyncRejection!.nonBulkQueuedBytes).toBeGreaterThan(1_000_000);
      expect(h.link.sessionSyncRejection!.nonBulkQueuedBytes).toBeLessThan(2 * 1024 * 1024);
      expect(h.link.sessionSyncQueuedBytes).toBe(0);
      expect(done).not.toHaveBeenCalled();
      // Admission failure invalidates the path; the already sealed oversized frame is
      // discarded only at that session boundary. A fresh handshake starts a new sequence.
      expect(h.link.active).toBeUndefined();
      expect(h.messagesSent()).toEqual([]);
      h.attach("lan", () => backlog);
      h.handshake("lan");
      backlog = 0;
      expect(h.link.sendSessionSnapshot(Buffer.from("next"), done)).toBe(true);
      expect(h.messagesSent()).toEqual(["msg:1"]);
      expect(done.mock.calls).toEqual([[true]]);
    } finally { h.link.close(); }
  }, 30_000);

  // 回归：中继连接常驻不断线时，单台设备 relay/msg 队列溢出只能重置该设备的 E2E 会话，
  // 不能删掉 relay PathSink（否则后续对端发来的 HS1 会因「relay 路径没有出口」永久死锁）。
  it("retains the persistent Relay sink across msg queue overflow and write abandonment so HS1 recovers without re-attaching", async () => {
    const root = randomKey();
    const rejections: { kind: PathKind; channel: string }[] = [];
    let failWrites = false;
    let backlog = 10_000_000;
    const h = harness({ pskRoot: root, msgQueueLimitBytes: 2 * 1024 * 1024 });
    const linkWithReject = new DeviceLink({
      hostId: HOST_ID,
      device: deviceRecord(root),
      probeIntervalMs: 0,
      msgQueueLimitBytes: 2 * 1024 * 1024,
      onQueueAdmissionRejected: (kind, rejection) => rejections.push({ kind, channel: rejection.channel }),
    });
    const outbox: EnvelopeV2[] = [];
    const peer1 = new FakePeer("relay", root, true);
    const sink: PathSink = (envelope) => {
      if (failWrites) throw new Error("transient_relay_backpressure");
      outbox.push(envelope);
    };
    sink.backlog = () => backlog;
    sink.supportsHistoryStreams = () => true;
    linkWithReject.attach("relay", sink);
    try {
      expect(linkWithReject.handle("relay", peer1.hello())).toBe(true);
      expect(linkWithReject.handle("relay", peer1.accept(outbox.shift()!))).toBe(true);
      expect(linkWithReject.active).toBe("relay");
      // 默认开启 background 历史隔离：relay catchup 走独立 catchup 流，不挤占 msg 预算。
      const catchupDone = vi.fn();
      expect(linkWithReject.sendSessionSnapshot(Buffer.from("bg-catchup"), catchupDone, undefined, undefined, "catchup")).toBe(true);

      // 灌满 relay/msg 触发 #rejectQueueAdmission：会话作废，但 hasSink("relay") 必须仍为 true，
      // 且立即在中继上发出一帧由旧临时密钥 k_h2d 签名的主动 hs_reset 提示。
      expect(linkWithReject.send(Buffer.alloc(1_000_000), "msg")).toBe(true);
      expect(linkWithReject.send(Buffer.alloc(1_000_000), "msg")).toBe(false);
      expect(rejections).toEqual([{ kind: "relay", channel: "msg" }]);
      expect(linkWithReject.active).toBeUndefined();
      expect(linkWithReject.hasSink("relay")).toBe(true);
      expect(catchupDone).toHaveBeenCalledExactlyOnceWith(false);
      expect(outbox).toHaveLength(1);
      const activeResetBody = readHandshakeEnvelope(outbox.shift()!);
      expect(verifyActiveHandshakeReset({
        body: activeResetBody,
        kHostToDevice: peer1.hostToDeviceKey,
        hostId: HOST_ID,
        deviceId: DEVICE_ID,
      })).toBe(true);

      // 旧会话的加密 data 帧在重新握手前必须以 not_ready 拒绝，并回出一帧限频的被动 hs_reset（绑定刚收到的密文摘要）。
      const staleFrame1 = peer1.sendData("stale-encrypted-frame-1");
      expect(() => linkWithReject.handle("relay", staleFrame1)).toThrow(/握手尚未完成/u);
      expect(outbox).toHaveLength(1);
      const reactiveResetBody = readHandshakeEnvelope(outbox.shift()!);
      expect(verifyReactiveHandshakeReset({
        body: reactiveResetBody,
        pskRoot: root,
        hostId: HOST_ID,
        deviceId: DEVICE_ID,
        matchesSent: (ch, n, ctHash) => peer1.matchesSent(ch, n, ctHash),
      })).toBe(true);
      // 同一限频窗口（2s）内连续到达的后续旧 data 帧不再重复刷 hs_reset。
      expect(() => linkWithReject.handle("relay", peer1.sendData("stale-encrypted-frame-2"))).toThrow(/握手尚未完成/u);
      expect(outbox).toHaveLength(0);

      // 不再调用 attach("relay")（模拟 Host↔Relay 常驻 WebSocket 从未断开）：新 HS1 必须当场收到 HS2 并恢复。
      backlog = 0;
      outbox.length = 0;
      const peer2 = new FakePeer("relay", root, true);
      expect(linkWithReject.handle("relay", peer2.hello())).toBe(true);
      expect(outbox).toHaveLength(1);
      expect(linkWithReject.handle("relay", peer2.accept(outbox.shift()!))).toBe(true);
      expect(linkWithReject.active).toBe("relay");
      expect(linkWithReject.send(Buffer.from("recovered-after-overflow"), "msg")).toBe(true);
      expect(peer2.open(outbox.shift()!).toString("utf8")).toBe("recovered-after-overflow");

      // 底层写入重试耗尽（onWriteAbandoned）同样只重置会话，不删常驻中继出口。
      failWrites = true;
      expect(linkWithReject.send(Buffer.from("will-abandon"), "ctl")).toBe(true);
      await vi.waitFor(() => expect(linkWithReject.active).toBeUndefined());
      expect(linkWithReject.hasSink("relay")).toBe(true);
      failWrites = false;
      outbox.length = 0;
      const peer3 = new FakePeer("relay", root, true);
      expect(linkWithReject.handle("relay", peer3.hello())).toBe(true);
      expect(linkWithReject.handle("relay", peer3.accept(outbox.shift()!))).toBe(true);
      expect(linkWithReject.active).toBe("relay");

      // ADR-0151 Invariant 1: Pre-seal single-frame structural oversize (> queueLimitBytes) or
      // ctl rejection consumes zero E2E nonces and MUST NOT self-destruct the active E2E session.
      rejections.length = 0;
      outbox.length = 0;
      expect(linkWithReject.send(Buffer.alloc(3_500_000), "ctl")).toBe(false);
      expect(rejections).toEqual([{ kind: "relay", channel: "ctl" }]);
      expect(linkWithReject.active).toBe("relay");
      expect(outbox).toHaveLength(0);
      expect(linkWithReject.send(Buffer.from("still-alive-after-ctl-oversize"), "ctl")).toBe(true);
      expect(peer3.open(outbox.shift()!).toString("utf8")).toBe("still-alive-after-ctl-oversize");
    } finally {
      h.link.close();
      linkWithReject.close();
    }
  });

  it("retires queued old ciphertext at HS1 before emitting HS2", async () => {
    const root = randomKey();
    const h = harness({ pskRoot: root });
    let backlog = 10_000_000;
    h.attach("relay", () => backlog);
    h.handshake("relay");
    const done = vi.fn();
    try {
      expect(h.link.sendSessionSnapshot(Buffer.alloc(100_000), done)).toBe(true);
      expect(h.link.sendBinary(Buffer.alloc(100_000))).toBe(true);
      const next = new FakePeer("relay", root);
      expect(h.link.handle("relay", next.hello())).toBe(true);
      expect(h.outbox).toHaveLength(1);
      expect(h.outbox[0]!.envelope.hdr.k).toBe("hs");
      backlog = 0;
      await new Promise(resolve => setTimeout(resolve, 30));
      // Even with delayed HS3 no frame from the invalidated key may follow HS2.
      expect(h.outbox).toHaveLength(1);
      expect(done.mock.calls).toEqual([[false]]);
      expect(h.link.sessionSyncQueuedBytes).toBe(0);
      expect(h.link.handle("relay", next.accept(h.outbox[0]!.envelope))).toBe(true);
    } finally { h.link.close(); }
  });

  it("path switch preserves sealed slices and rehandshake or revocation releases their reservations", () => {
    const h = harness({ pskRoot: randomKey() });
    h.attach("relay", () => 10_000_000);
    h.handshake("relay");
    const done = vi.fn();
    h.link.sendSessionSnapshot(Buffer.alloc(100_000), done);
    h.handshake("lan");
    expect(h.link.active).toBe("lan");
    expect(done).not.toHaveBeenCalled();
    h.attach("relay", () => 10_000_000);
    h.handshake("relay");
    expect(done.mock.calls).toEqual([[false]]);
    expect(h.link.sessionSyncQueuedBytes).toBe(0);
    h.link.detach("lan");
    h.link.sendSessionSnapshot(Buffer.alloc(100_000), done);
    h.link.close();
    expect(done.mock.calls).toEqual([[false], [false]]);
    expect(h.link.sessionSyncQueuedBytes).toBe(0);
  });
  it("每条路径各有一套会话密钥，握手完成才算这条路可用", () => {
    const harnessed = harness({ pskRoot: randomKey() });
    harnessed.attach("relay");

    expect(harnessed.link.active).toBeUndefined();

    harnessed.handshake("relay");
    expect(harnessed.link.active).toBe("relay");
    expect(harnessed.changes).toEqual([{ from: undefined, to: "relay" }]);

    // LAN 也握上手：它档位比 Relay 高，所以当拍顶替（优先级压过「先到先得」）。
    harnessed.handshake("lan");
    expect(harnessed.link.paths).toEqual(["lan", "relay"]);
    expect(harnessed.link.active).toBe("lan");
    expect(harnessed.changes).toEqual([
      { from: undefined, to: "relay" },
      { from: "relay", to: "lan" },
    ]);
  });

  it("LAN 中断回落中继，恢复后立即切回，并宣布给手机", () => {
    const harnessed = harness({ pskRoot: randomKey() });
    harnessed.handshake("lan");
    harnessed.handshake("relay");
    expect(harnessed.link.active).toBe("lan");

    // LAN 断开后，立即回落到仍可用的中继。
    harnessed.link.detach("lan");
    expect(harnessed.link.active).toBe("relay");
    expect(harnessed.changes.at(-1)).toEqual({ from: "lan", to: "relay" });

    // LAN 重新握手后恢复为当前路径，同样要宣布。
    harnessed.attach("lan");
    harnessed.handshake("lan");
    expect(harnessed.link.active).toBe("lan");
    expect(harnessed.changes.at(-1)).toEqual({ from: "relay", to: "lan" });
  });

  it("同一条路上重新握手也算「刚接上」：路径没变，但要再通知一次", () => {
    const harnessed = harness({ pskRoot: randomKey() });
    harnessed.attach("relay");
    harnessed.handshake("relay");
    expect(harnessed.sessions).toEqual(["relay"]);
    expect(harnessed.changes).toEqual([{ from: undefined, to: "relay" }]);

    // 手机重开：连的还是同一条路，Host 这边什么都不知道（会话按要求换一套新密钥）。
    harnessed.handshake("relay");
    // 通知必须照样来一次——补 runtime 目录就挂在它上面。
    expect(harnessed.sessions).toEqual(["relay", "relay"]);
    // 而生效路径确实没变，所以不算「换路」。
    expect(harnessed.changes).toEqual([{ from: undefined, to: "relay" }]);
  });

  it("可以指定路径发送：握手回执要走刚证明能通的那条路", () => {
    const harnessed = harness({ pskRoot: randomKey() });
    harnessed.handshake("lan");
    harnessed.handshake("relay");
    expect(harnessed.link.active).toBe("lan");

    // 指定 relay：出站必须落在 relay 上，而不是生效路径 lan —— Host 手里那条「生效路径」
    // 可能早就死了，而刚握完手的那条一定通。
    expect(harnessed.link.sendOn("relay", Buffer.from("走 relay", "utf8"), "ctl")).toBe(true);
    const sent = harnessed.shift("指定路径的帧");
    expect(sent.kind).toBe("relay");
    expect(harnessed.peer("relay").open(sent.envelope).toString("utf8")).toBe("走 relay");
  });

  it("入站跟着来路走，出站跟着生效路径走", () => {
    const harnessed = harness({ pskRoot: randomKey() });
    harnessed.handshake("lan");
    expect(harnessed.link.active).toBe("lan");

    // 对端从 LAN 发业务帧：Host 收下明文。
    harnessed.link.handle("lan", harnessed.peer("lan").sendData("从 LAN 上来"));
    expect(harnessed.payloads).toEqual(["从 LAN 上来"]);

    // 出站落在生效路径（LAN）上，且能被对端解开。
    expect(harnessed.link.send(Buffer.from("出站", "utf8"), "ctl")).toBe(true);
    const sent = harnessed.shift("出站帧");
    expect(sent.kind).toBe("lan");
    expect(harnessed.peer("lan").open(sent.envelope).toString("utf8")).toBe("出站");
  });

  it("对端的探针必须原样回声，否则对端测不出这条路自己的往返", () => {
    const harnessed = harness({ pskRoot: randomKey() });
    harnessed.handshake("relay");

    harnessed.link.handle("relay", harnessed.peer("relay").buildProbe());
    const echo = harnessed.shift("探针回声");
    expect(echo.kind).toBe("relay");
    // 回声必须能被对端解开、且内容逐字节相同——它拿这个算自己的 RTT。
    expect(harnessed.peer("relay").open(echo.envelope)).toEqual(
      Buffer.concat([Buffer.from([PROBE_TAG_DEVICE]), Buffer.alloc(8)]),
    );
  });

  it("自己的探针拿回声算出 RTT", () => {
    const harnessed = harness({ pskRoot: randomKey() });
    harnessed.handshake("relay");
    harnessed.handshake("lan");

    expect(harnessed.link.activeRttMs).toBeUndefined();
    harnessed.probeRoundTrip();
    // 基准值只能来自它自己的回声：没有回声就永远是 undefined。生效路径是 lan（默认最高档）。
    expect(harnessed.link.active).toBe("lan");
    expect(harnessed.link.activeRttMs).toBeGreaterThanOrEqual(0);
    expect(harnessed.rttUpdates).toEqual([{ kind: "lan", rttMs: harnessed.link.activeRttMs }]);
  });

  it("过期探针回声不覆盖延迟，关闭后不再发送探针", () => {
    const h = harness({ pskRoot: randomKey() });
    const now = vi.spyOn(performance, "now").mockReturnValue(100);
    try {
      h.handshake("relay"); h.link.probeNow();
      const probe = h.shift("探针");
      now.mockReturnValue(30_101);
      h.link.handle("relay", h.peer("relay").echoPing(probe.envelope));
      expect(h.link.activeRttMs).toBeUndefined();
      expect(h.rttUpdates).toEqual([]);
      h.link.close(); h.link.probeNow();
      expect(h.outbox).toEqual([]);
    } finally { now.mockRestore(); h.link.close(); }
  });

  // APNS-L18: a fresh proof belongs to the event's delivery path, and a late
  // absence/timeout cannot turn a retained session into evidence of reachability.
  it("confirms notification reachability by echo, coalesces probes and handles late absence", async () => {
    const h = harness({ pskRoot: randomKey() });
    try {
      h.handshake("relay");
      const reachable = h.link.confirmNotificationReachability();
      expect(h.link.confirmNotificationReachability()).toBe(reachable);
      const probe = h.shift("notification probe");
      h.link.handle("relay", h.peer("relay").echoPing(probe.envelope));
      expect(await reachable).toBe(true);
      const absent = h.link.confirmNotificationReachability();
      h.link.markPeerAbsent("relay");
      expect(await absent).toBe(false);
      expect(h.link.active).toBe("relay");
      expect(await h.link.confirmNotificationReachability()).toBe(false);
    } finally { h.link.close(); }
  });

  it("times out a silent phone and cancels pending notification probes on close", async () => {
    const h = harness({ pskRoot: randomKey() });
    try {
      h.handshake("relay");
      expect(await h.link.confirmNotificationReachability(10)).toBe(false);
      const closing = h.link.confirmNotificationReachability();
      h.link.close();
      expect(await closing).toBe(false);
    } finally { h.link.close(); }
  });

  it("keeps a working LAN delivery path eligible when only Relay is absent", async () => {
    const h = harness({ pskRoot: randomKey() });
    try {
      h.handshake("lan"); h.handshake("relay");
      h.link.markPeerAbsent("relay");
      const reachable = h.link.confirmNotificationReachability();
      const probe = h.shift("LAN notification probe");
      expect(probe.kind).toBe("lan");
      h.link.handle("lan", h.peer("lan").echoPing(probe.envelope));
      expect(await reachable).toBe(true);
    } finally { h.link.close(); }
  });

  // 易错点：中继不通知设备掉线，relay 会话停在 ready，探针每两秒换回一条 device_offline、
  // Host 日志每 10 秒刷一行。缺席只停该路探针、每段只报一次，手机重连发 HS1 后恢复。
  it("对端在中继缺席时停探该路，每段缺席只报一次，重新握手后恢复", () => {
    const h = harness({ pskRoot: randomKey() });
    try {
      h.handshake("lan"); h.handshake("relay");
      expect(h.link.markPeerAbsent("relay")).toBe(true);
      expect(h.link.markPeerAbsent("relay")).toBe(false);
      h.link.probeNow();
      expect(h.outbox.map(entry => entry.kind)).toEqual(["lan"]);
      expect(h.link.paths).toContain("relay");
      h.outbox.length = 0;
      h.handshake("relay");
      h.outbox.length = 0;
      h.link.probeNow();
      expect(h.outbox.map(entry => entry.kind).sort()).toEqual(["lan", "relay"]);
      expect(h.link.markPeerAbsent("relay")).toBe(true);
    } finally { h.link.close(); }
  });

  it("单路径也定时采样并仅公告当前路径，断开后停止探测", async () => {
    const harnessed = harness({ pskRoot: randomKey(), probeIntervalMs: 10 });
    try {
      harnessed.handshake("relay");
      await vi.waitFor(() => expect(harnessed.outbox.length).toBeGreaterThan(0));
      for (const probe of harnessed.outbox.splice(0)) {
        harnessed.link.handle(probe.kind, harnessed.peer(probe.kind).echoPing(probe.envelope));
      }
      expect(harnessed.rttUpdates.at(-1)).toEqual({ kind: "relay", rttMs: harnessed.link.activeRttMs });
      expect(harnessed.changes).toHaveLength(1);
      harnessed.link.detach("relay");
      harnessed.outbox.length = 0;
      await new Promise((resolve) => setTimeout(resolve, 35));
      expect(harnessed.outbox).toHaveLength(0);
    } finally { harnessed.link.close(); }
  });

  it("一条路径断开就立刻从候选里摘掉，会话也随之作废", () => {
    const harnessed = harness({ pskRoot: randomKey() });
    harnessed.handshake("lan");
    harnessed.handshake("relay");
    expect(harnessed.link.active).toBe("lan");

    harnessed.link.detach("lan");
    expect(harnessed.link.active).toBe("relay");
    expect(harnessed.changes).toEqual([
      { from: undefined, to: "lan" },
      { from: "lan", to: "relay" },
    ]);
    // 会话一起丢掉：重连要有新密钥，不能沿用旧的（§6.2），所以旧的对端帧不再被消化。
    expect(harnessed.link.handle("lan", harnessed.peer("lan").sendData("旧会话的帧"))).toBe(false);
    expect(harnessed.payloads).toEqual([]);
  });

  it("没有可用路径时出站明确失败，而不是静默丢掉", () => {
    const harnessed = harness({ pskRoot: randomKey() });
    expect(harnessed.link.send(Buffer.from("没人可送", "utf8"), "ctl")).toBe(false);
  });

  /**
   * 票 07 那条一直没打勾的验收项：**大文件传输期间控制帧的延迟不劣化**。
   *
   * `hdr.ch` 只把序号分开了，投递顺序一点没变——所有帧仍然依次写进同一条 socket，后写的
   * 超不过先写的。所以「控制帧排在分片后面」只能靠出站多路复用器解决：分片留在应用层等水位，
   * 控制帧绕过水位直接交付。这组用例把那个行为钉死在 `DeviceLink` 这一层——它正是当初
   * 「下载一开，控制全废」缺的那一环。
   */
  describe("下载期间控制帧不被分片堵住", () => {
    it("控制帧越过已排队的 bulk 先出去", async () => {
      const harnessed = harness({ pskRoot: randomKey() });
      /** 模拟 socket 的待发字节：0 = 链路通畅，大数 = 手机读不过来。 */
      let backlog = 0;
      harnessed.attach("relay", () => backlog);
      harnessed.handshake("relay");
      harnessed.outbox.length = 0;

      const chunk = new Uint8Array(64 * 1024);
      // 第一片走得掉（链路空）。注意一条 64 KiB 的分片现在会拆成多片：这正是票 03 的落点
      // ——一次交付远小于水位，闸门才真的是节拍器。
      expect(harnessed.link.sendBinary(chunk)).toBe(true);
      expect(harnessed.messagesSent()).toEqual(["bulk:1"]);
      const firstMessagePieces = harnessed.outbox.length;
      expect(firstMessagePieces).toBeGreaterThan(1);
      backlog = 4 * 1024 * 1024;

      // 链路堵住之后，后面几片只能留在应用层排队——它们根本没有写进 socket。
      for (let i = 0; i < 5; i += 1) expect(harnessed.link.sendBinary(chunk)).toBe(true);
      expect(harnessed.outbox).toHaveLength(firstMessagePieces);

      // 关键断言：控制帧不等分片消化，当场出去——它排在队尾，而分片还压在应用层。
      expect(harnessed.link.send(Buffer.from("用户发的消息", "utf8"), "ctl")).toBe(true);
      expect(harnessed.outbox).toHaveLength(firstMessagePieces + 1);
      expect(harnessed.messagesSent()).toEqual(["bulk:1", "ctl:1"]);
      expect(harnessed.outbox.at(-1)?.envelope.hdr.k).toBe("data");
      expect(harnessed.outbox.at(-1)?.envelope.hdr.ch).toBe("ctl");

      // 链路恢复后才轮到被压住的分片。
      backlog = 0;
      await vi.waitFor(() => {
        expect(harnessed.messagesSent()).toEqual(["bulk:1", "ctl:1", "bulk:2", "bulk:3", "bulk:4", "bulk:5", "bulk:6"]);
      });
    });

    /**
     * 票 03 的验收量：**弱链路下一件有多大、控制帧前面最多排多少字节**。
     *
     * 真实弱链路的控制帧延迟需要独立实测；本测试不把算术上界当成性能验收。
     * 这里仅检查 ADR-0010 的**算术前提**：一次写进
     * socket 的字节数由片大小封顶，于是控制帧前面最多是「水位 + 一件」——而不是一整条
     * 1.34 MB 的信封。前者在 1 Mbit/s 上是 0.6 s 的上界，后者是 11 s。
     */
    it("一件的大小被封顶：控制帧前面最多是「水位 + 一件」，不是一整条信封", async () => {
      const harnessed = harness({ pskRoot: randomKey() });
      let backlog = 0;
      // 真实 socket 会把写出去的字节记进「还没交给内核」的积压里——水位判据看的正是它。
      // 不模拟这一步，闸门就永远开着，这条用例也就测不到任何东西。
      harnessed.attach("relay", () => backlog, (envelope) => {
        backlog += JSON.stringify(envelope).length;
      });
      harnessed.handshake("relay");
      harnessed.outbox.length = 0;

      const wireBytes = (index: number): number =>
        JSON.stringify(harnessed.outbox[index]?.envelope ?? {}).length;
      // 链路先通畅：水位以内的片进 socket，之后闸门自然关死（积压已经超过水位）。
      const chunk = new Uint8Array(1024 * 1024);
      expect(harnessed.link.sendBinary(chunk)).toBe(true);
      expect(harnessed.outbox.length).toBeGreaterThan(1);
      const piecesWritten = harnessed.outbox.length;

      // 控制帧插队：它前面只有已经写进 socket 的那点字节（收不回来），而后面排着整条分片。
      expect(harnessed.link.send(Buffer.from("ping", "utf8"), "ctl")).toBe(true);
      const controlIndex = harnessed.outbox.findIndex((entry) => entry.envelope.hdr.ch === "ctl");
      expect(controlIndex).toBeGreaterThan(0);

      // 闸门关死之后，后面 160 多片一片都没写出去——它们只是留在应用层。
      expect(controlIndex).toBe(piecesWritten);

      // ① 一次写出的字节数：没有任何一条超过「一件」的量级（片 = 8 KiB 的 ct + 片头）。
      const biggestWrite = Math.max(...Array.from({ length: controlIndex }, (_, i) => wireBytes(i)));
      expect(biggestWrite).toBeLessThan(9 * 1024);

      // ② 控制帧前面的字节数 ≤ bulk 水位 + 一件：这就是它要等的东西的上界。
      const bytesAhead = Array.from({ length: controlIndex }, (_, i) => wireBytes(i)).reduce((a, b) => a + b, 0);
      expect(bytesAhead).toBeLessThanOrEqual(64 * 1024 + 9 * 1024);
    });

    it("队列排满时在封帧之前丢片，而不是封了再丢（后者会留永久空洞）", async () => {
      const harnessed = harness({ pskRoot: randomKey(), bulkQueueLimitBytes: 4 * 1024 * 1024 });
      let backlog = 1024 * 1024 * 1024;
      harnessed.attach("relay", () => backlog);
      harnessed.handshake("relay");
      harnessed.outbox.length = 0;

      const chunk = new Uint8Array(1024 * 1024);
      // 队列上限 4 MiB、每条消息（含片头）约 1.4 MiB：前两条进队列，第三条必须在**封帧之前**
      // 被拒。封了再丢会推进发送序号却到不了对端——那条数据就永久丢了（接收侧只查高水位线，
      // 不会报错，也不会毒化 channel），所以必须在封帧前拦下。
      // 这个上限是刻意调小的：缺省值比任何一条传输自己的在途窗口都大得多（正常撞不到它），
      // 这里要逼出来的正是「撞到护栏时怎么退化」。
      expect(harnessed.link.sendBinary(chunk)).toBe(true);
      expect(harnessed.link.sendBinary(chunk)).toBe(true);
      expect(harnessed.link.sendBinary(chunk)).toBe(false);

      // 被拒的那一片没有消耗任何序号：放行后 bulk 上只有 `n = 1` 和 `n = 2`。
      backlog = 0;
      await vi.waitFor(() => {
        expect(harnessed.messagesSent()).toEqual(["bulk:1", "bulk:2"]);
      });
      expect(harnessed.outbox.every((entry) => entry.envelope.hdr.ch === "bulk")).toBe(true);
    });
  });

  /**
   * `attach` 的幂等性。
   *
   * LAN 的调用方是**每收到一帧**就 attach 一次（`host-service` 的 `onEnvelope` 把随帧传下来
   * 的出口原样转给 `DeviceLink`）。所以 `attach` 一旦有「重建调度器」这种副作用，下载期间每一次
   * 读盘请求都会把队列里已封好的分片清掉——而它们的发送序号早就消耗了，对端收到的是**永久**
   * 空洞。这组用例把「旧队列只在**新会话确认**时才作废」钉死。
   */
  describe("attach 幂等：重复挂出口不许动队列", () => {
    it("重复 attach 之后，被水位压住的分片照样按序号连续发出", async () => {
      const harnessed = harness({ pskRoot: randomKey() });
      /** 模拟 socket 的待发字节：0 = 链路通畅，大数 = 手机读不过来。 */
      let backlog = 0;
      harnessed.attach("relay", () => backlog);
      harnessed.handshake("relay");
      harnessed.outbox.length = 0;

      const chunk = new Uint8Array(64 * 1024);
      // 链路空，第一条消息当场出去（它由多片组成）。
      expect(harnessed.link.sendBinary(chunk)).toBe(true);
      expect(harnessed.messagesSent()).toEqual(["bulk:1"]);
      const firstMessagePieces = harnessed.outbox.length;

      // 链路堵住：后两条只能留在应用层队列里。
      backlog = 4 * 1024 * 1024;
      expect(harnessed.link.sendBinary(chunk)).toBe(true);
      expect(harnessed.link.sendBinary(chunk)).toBe(true);
      expect(harnessed.outbox).toHaveLength(firstMessagePieces);

      // 手机这时又发来一帧（读盘请求 / 心跳），调用方于是在同一条路上再挂一次出口。
      harnessed.attach("relay", () => backlog);

      // 链路恢复：三条消息必须都到，且序号连续 —— 缺一个就是接收侧的永久空洞。
      backlog = 0;
      await vi.waitFor(() => {
        expect(harnessed.messagesSent()).toEqual(["bulk:1", "bulk:2", "bulk:3"]);
      });
      expect(harnessed.outbox.every((entry) => entry.envelope.hdr.ch === "bulk")).toBe(true);
    });

    it("同一条路上重新握手：旧会话排队的帧作废，新会话序号从 1 重新开始", async () => {
      const harnessed = harness({ pskRoot: randomKey() });
      let backlog = 0;
      harnessed.attach("relay", () => backlog);
      harnessed.handshake("relay");
      harnessed.outbox.length = 0;

      const chunk = new Uint8Array(1024 * 1024);
      expect(harnessed.link.sendBinary(chunk)).toBe(true);
      backlog = 4 * 1024 * 1024;
      expect(harnessed.link.sendBinary(chunk)).toBe(true);
      expect(harnessed.link.sendBinary(chunk)).toBe(true);
      expect(harnessed.messagesSent()).toEqual(["bulk:1"]);

      // 手机重连到同一条路：新 socket、新出口，并且重跑一遍握手（每次 HS1 都换一套密钥）。
      // 清空 outbox 只是脚手架需要 —— `shift` 拿的是队首，而被压住的那两片在 mux 队列里、不在
      // outbox 里。
      harnessed.outbox.length = 0;
      harnessed.attach("relay", () => backlog);
      harnessed.handshake("relay");
      harnessed.outbox.length = 0;

      // 上一条会话压在队列里的 `n = 2` / `n = 3` 属于死掉的会话，只能丢掉：
      // 灌进新 socket 会被对端当成新会话的帧，反而污染新会话。
      backlog = 0;
      expect(harnessed.link.sendBinary(chunk)).toBe(true);
      await vi.waitFor(() => {
        expect(harnessed.messagesSent()).toEqual(["bulk:1"]);
      });
    });
  });

  describe("ADR-0146：新鲜入站抢占怀疑死链与自动剔除", () => {
    it("LAN 静默超阈值后手机从 Relay 发来新握手/帧：0ms 切到 Relay，LAN 超时未回即自动 detach 并销毁底层 socket", () => {
      vi.useFakeTimers();
      let nowMs = 1_000;
      const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
      let lanClosedCount = 0;
      const h = harness({
        pskRoot: randomKey(),
        stalePathSuspectMs: 2_500,
        suspectProbeDeadlineMs: 400,
      });
      try {
        h.attach("lan", undefined, undefined, undefined, () => { lanClosedCount += 1; });
        h.handshake("lan");
        h.handshake("relay");
        expect(h.link.active).toBe("lan");
        expect(h.link.hasOtherFreshReadyPath("relay", nowMs)).toBe(true);
        h.outbox.length = 0;

        // 模拟手机切入后台切网，LAN 半开假死 3 秒无任何入站帧，随后手机在 Relay 上发来新请求。
        nowMs = 4_200;
        expect(h.link.hasOtherFreshReadyPath("relay", nowMs)).toBe(false);
        expect(h.link.handle("relay", h.peer("relay").sendData("wake-over-relay"))).toBe(true);

        // 0ms 当拍生效路径切至 relay，不再向死 LAN 灌业务回包；同时向 suspect 的 LAN 发出一帧取证探针。
        expect(h.link.active).toBe("relay");
        expect(h.link.isPathSuspect("lan")).toBe(true);
        expect(h.changes.at(-1)).toEqual({ from: "lan", to: "relay" });
        const lanProbes = h.outbox.filter((e) => e.kind === "lan" && e.envelope.hdr.k === "ping");
        expect(lanProbes).toHaveLength(1);

        // 此刻 Host 发出的业务数据严格走已证实存活的 relay。
        h.outbox.length = 0;
        expect(h.link.send(Buffer.from("reply-fast", "utf8"), "ctl")).toBe(true);
        expect(h.outbox.map((e) => e.kind)).toEqual(["relay"]);

        // 400ms 截止期到，死 LAN 仍无回音：自动 detach("lan") 并触发底层 socket close。
        nowMs = 4_700;
        vi.advanceTimersByTime(450);
        expect(h.link.paths).toEqual(["relay"]);
        expect(lanClosedCount).toBe(1);
        expect(h.link.active).toBe("relay");
      } finally {
        h.link.close();
        nowSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("怀疑态 LAN 若在取证截止期内回传探针回声，立即解除 suspect 并无感切回 LAN", () => {
      vi.useFakeTimers();
      let nowMs = 1_000;
      const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
      let lanClosedCount = 0;
      const h = harness({
        pskRoot: randomKey(),
        stalePathSuspectMs: 2_500,
        suspectProbeDeadlineMs: 500,
      });
      try {
        h.attach("lan", undefined, undefined, undefined, () => { lanClosedCount += 1; });
        h.handshake("lan");
        h.handshake("relay");
        h.outbox.length = 0;

        nowMs = 4_000;
        expect(h.link.handle("relay", h.peer("relay").sendData("relay-frame"))).toBe(true);
        expect(h.link.active).toBe("relay");
        const probe = h.outbox.find((e) => e.kind === "lan" && e.envelope.hdr.k === "ping")!;
        expect(probe).toBeDefined();

        // LAN 其实还活着，100ms 后回传加密回声 -> 立刻恢复 lan 为 active，且绝不误杀 socket。
        nowMs = 4_100;
        h.link.handle("lan", h.peer("lan").echoPing(probe.envelope));
        expect(h.link.isPathSuspect("lan")).toBe(false);
        expect(h.link.active).toBe("lan");

        nowMs = 5_000;
        vi.advanceTimersByTime(600);
        expect(lanClosedCount).toBe(0);
        expect(h.link.paths).toContain("lan");
      } finally {
        h.link.close();
        nowSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("Host 自身周期性 RTT 采样在 Relay 上的回声（host_pong）绝不反杀抖动中的 P2P，且 probeHigherPathsOnHandshake 存活保活零抖动、死链自动驱逐", () => {
      vi.useFakeTimers();
      let nowMs = 1_000;
      const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
      let p2pClosedCount = 0;
      const h = harness({
        pskRoot: randomKey(),
        suspectProbeDeadlineMs: 400,
      });
      try {
        h.attach("p2p", undefined, undefined, undefined, () => { p2pClosedCount += 1; });
        h.handshake("p2p");
        h.handshake("relay");
        expect(h.link.active).toBe("p2p");
        h.outbox.length = 0;

        // 1. Host 发起一次探测，随后经过 3.2s（超过 2.5s 旧阈值），仅 Relay 回传了 Host 探针回声（host_pong）。
        //    由于这是 Host 自身采样而非手机主动改走 Relay，P2P 绝不能进入 suspect 或发生切路抖动！
        h.link.probeNow();
        const relayProbe = h.outbox.find((e) => e.kind === "relay" && e.envelope.hdr.k === "ping")!;
        const p2pProbe1 = h.outbox.find((e) => e.kind === "p2p" && e.envelope.hdr.k === "ping")!;
        expect(relayProbe).toBeDefined();
        expect(p2pProbe1).toBeDefined();

        nowMs = 4_200;
        h.link.handle("relay", h.peer("relay").echoPing(relayProbe.envelope));
        expect(h.link.isPathSuspect("p2p")).toBe(false);
        expect(h.link.active).toBe("p2p");

        // P2P 晚 150ms 回传回声，全程 0 次路径切换！
        nowMs = 4_350;
        h.link.handle("p2p", h.peer("p2p").echoPing(p2pProbe1.envelope));
        expect(h.changes).toEqual([{ from: undefined, to: "p2p" }]);

        // 2. Relay 1006 闪断重握手后调用 probeHigherPathsOnHandshake("relay")：
        //    P2P 仍存活回传回声时全程保持 active === "p2p"（0 切路抖动）；若手机真强杀重启导致 P2P 无回音，截止期后自动调 sink.close() 驱逐。
        nowMs = 6_000;
        h.outbox.length = 0;
        h.link.probeHigherPathsOnHandshake("relay", 1_000);
        expect(h.link.active).toBe("p2p");
        const verifyProbe = h.outbox.find((e) => e.kind === "p2p" && e.envelope.hdr.k === "ping")!;
        expect(verifyProbe).toBeDefined();
        nowMs = 6_050;
        h.link.handle("p2p", h.peer("p2p").echoPing(verifyProbe.envelope));
        vi.advanceTimersByTime(500);
        expect(p2pClosedCount).toBe(0);
        expect(h.link.active).toBe("p2p");

        // 模拟手机强杀冷启动：P2P 彻底静默，probeHigherPathsOnHandshake 超时后自动 detach + sink.close()
        nowMs = 8_000;
        h.outbox.length = 0;
        h.link.probeHigherPathsOnHandshake("relay", 1_000);
        nowMs = 8_500;
        vi.advanceTimersByTime(450);
        expect(p2pClosedCount).toBe(1);
        expect(h.link.active).toBe("relay");
      } finally {
        h.link.close();
        nowSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("ADR-0151：单路径中继 markPeerAbsent 与 LAN 摘除到已缺席中继时解耦会话驻留与实时可达性，且仅验签通过的入站帧恢复可达", () => {
      const psk = randomKey();
      const wrongPsk = randomKey();
      const h = harness({ pskRoot: psk });
      try {
        h.handshake("relay");
        expect(h.link.active).toBe("relay");
        expect(h.link.hasReachablePath).toBe(true);
        expect(h.reachabilityChanges).toEqual([true]);
        expect(h.link.canSendDesktopBinary(1024)).toBe(true);

        // 1. 单路径 Relay 收到 device_offline -> active 仍保留会话槽位 "relay"，但 hasReachablePath 立即变为 false
        expect(h.link.markPeerAbsent("relay")).toBe(true);
        expect(h.link.active).toBe("relay");
        expect(h.link.hasReachablePath).toBe(false);
        expect(h.reachabilityChanges).toEqual([true, false]);
        expect(h.link.canSendDesktopBinary(1024)).toBe(false);

        // 2. 未通过 AEAD 验签的伪造/损坏业务帧绝不能清除缺席标记或虚假恢复可达性
        const forgedEnvelope: EnvelopeV2 = {
          ...h.peer("relay").sendData("forged"),
          ct: "AAAA_corrupted_ciphertext_AAAA",
        };
        try {
          h.link.handle("relay", forgedEnvelope);
        } catch {
          // HostDeviceSession rejects corrupted AEAD ciphertext with mac_mismatch
        }
        expect(h.link.isPeerAbsent("relay")).toBe(true);
        expect(h.link.hasReachablePath).toBe(false);
        expect(h.reachabilityChanges).toEqual([true, false]);

        // 3. 对端在同一条 Relay 会话发来通过 AEAD 验签的帧 -> 无需重新握手即可恢复 hasReachablePath === true
        expect(h.link.handle("relay", h.peer("relay").sendData("still-alive"))).toBe(true);
        expect(h.link.isPeerAbsent("relay")).toBe(false);
        expect(h.link.hasReachablePath).toBe(true);
        expect(h.link.canSendDesktopBinary(1024)).toBe(true);
        expect(h.reachabilityChanges).toEqual([true, false, true]);

        // 4. LAN 与 Relay 同时存在、Relay 先缺席（此时 LAN 仍可达），随后 LAN 断开使 active 落到已缺席的 Relay -> 可达性立刻翻转为 false
        h.handshake("lan");
        expect(h.link.active).toBe("lan");
        expect(h.link.markPeerAbsent("relay")).toBe(true);
        expect(h.link.hasReachablePath).toBe(true);
        h.link.detach("lan");
        expect(h.link.active).toBe("relay");
        expect(h.link.hasReachablePath).toBe(false);
        expect(h.reachabilityChanges).toEqual([true, false, true, false]);
      } finally {
        h.link.close();
      }
    });
  });
});
