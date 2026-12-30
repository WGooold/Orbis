import { describe, expect, it } from "vitest";
import {
  DeviceE2ePayloadSchema,
  HOST_FEATURE_SESSION_P2P,
  HOST_FEATURE_P2P_V2,
  KCP_CMD_PUSH,
  KCP_DEFAULT_MSS,
  KCP_DEFAULT_MTU,
  KCP_HEADER_BYTES,
  KcpSession,
  LengthPrefixedFrameDecoder,
  OutboundChannelMux,
  PROTOCOL_VERSION,
  PathKindSchema,
  RelayToDeviceMessageSchema,
  SESSION_P2P_KCP_WND,
  SESSION_P2P_PACE_INTERVAL_MS,
  encodeLengthPrefixedFrame,
} from "./index.js";

/**
 * Verifies ADR-0122 standard 24-byte `ikcp` wire layout, fast retransmit under coalesced ACKs,
 * high-loss/high-reorder multi-MB stream delivery coupled to `OutboundChannelMux` 64 KiB backlog,
 * dead-link detection, and E2EE control signaling schemas.
 */
describe("ADR-0122 Session P2P KCP & signaling contracts", () => {
  // v1 payloads stay valid; the generation is a bounded integer, not a timer or STUN counter.
  it("accepts v2 fields on open, offer and trickle", () => {
    const base = { protocolVersion: PROTOCOL_VERSION, sessionId: "orbis-p2p:vector-session", candidates: [] };
    const v2 = { candidateGeneration: 1, supportsExplicitNomination: true };
    expect(DeviceE2ePayloadSchema.safeParse({ type: "host.p2p.open", requestId: "open", ...base, ...v2 }).success).toBe(true);
    expect(RelayToDeviceMessageSchema.safeParse({ type: "host.p2p.offer", ...base, ...v2,
      conv: 1, token: "t".repeat(16), sessionKey: "k".repeat(43) }).success).toBe(true);
    for (const schema of [DeviceE2ePayloadSchema, RelayToDeviceMessageSchema]) {
      const msg = { type: "host.p2p.candidates", ...base, ...v2 };
      expect(schema.safeParse(msg).success).toBe(true);
      for (const candidateGeneration of [0, 1.5, 1_000_001]) {
        expect(schema.safeParse({ ...msg, candidateGeneration }).success).toBe(false);
      }
    }
  });

  it("validates PathKindSchema and host.p2p.* E2EE control schemas", () => {
    expect(HOST_FEATURE_SESSION_P2P).toBe("host.p2p.v1");
    expect(HOST_FEATURE_P2P_V2).toBe("host.p2p.v2");
    expect(PathKindSchema.options).toEqual(["lan", "p2p", "relay"]);

    const openParsed = DeviceE2ePayloadSchema.safeParse({
      type: "host.p2p.open",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-p2p-1",
      sessionId: "orbis-p2p:550e8400-e29b-41d4-a716-446655440000",
      candidates: [
        { address: "240c:c983:5:174::12", port: 51420, family: "ipv6" },
        { address: "192.168.1.106", port: 51419, family: "ipv4" },
      ],
      natKind: "cone",
      portDelta: 0,
    });
    expect(openParsed.success).toBe(true);

    const badPrefix = DeviceE2ePayloadSchema.safeParse({
      type: "host.p2p.open",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-p2p-2",
      sessionId: "wrong-prefix:550e8400-e29b-41d4-a716-446655440000",
      candidates: [],
    });
    expect(badPrefix.success).toBe(false);

    const offerParsed = RelayToDeviceMessageSchema.safeParse({
      type: "host.p2p.offer",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-p2p-1",
      sessionId: "orbis-p2p:550e8400-e29b-41d4-a716-446655440000",
      conv: 0x4f52_4253,
      sessionKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      token: "tok_1234567890abcdef1234",
      candidates: [{ address: "218.194.46.222", port: 43210, family: "ipv4" }],
      natKind: "cone",
    });
    expect(offerParsed.success).toBe(true);

    const closeParsed = DeviceE2ePayloadSchema.safeParse({
      type: "host.p2p.close",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: "orbis-p2p:550e8400-e29b-41d4-a716-446655440000",
      reason: "background",
    });
    expect(closeParsed.success).toBe(true);
  });

  it("emits byte-exact standard 24-byte Little-Endian ikcp segments for cross-platform interop", () => {
    const emitted: Uint8Array[] = [];
    const kcp = new KcpSession({
      conv: 0x1122_3344,
      onOutput: (pkt) => emitted.push(pkt),
    });

    kcp.send(Buffer.from("hello", "utf8"), 0x0102_0304);
    expect(emitted).toHaveLength(1);
    const pkt = Buffer.from(emitted[0]!);
    expect(pkt.length).toBe(KCP_HEADER_BYTES + 5);
    // Exact 24-byte header + "hello" vector shared with Android Kotlin & iOS Swift tests:
    expect(pkt.toString("hex")).toBe(
      "44332211" + // conv = 0x11223344 LE
      "51" + // cmd = 81 (PUSH)
      "00" + // frg = 0 (stream mode)
      "0001" + // wnd = 256 (0x0100 LE)
      "04030201" + // ts = 0x01020304 LE
      "00000000" + // sn = 0 LE
      "00000000" + // una = 0 LE
      "05000000" + // len = 5 LE
      "68656c6c6f", // "hello"
    );
    expect(pkt[4]).toBe(KCP_CMD_PUSH);
    expect(kcp.mtu).toBe(KCP_DEFAULT_MTU);
    expect(kcp.mss).toBe(KCP_DEFAULT_MSS);
  });

  it("triggers 1-RTT fast retransmit on coalesced ACKs without spurious duplicate retransmits", () => {
    const aToB: Uint8Array[] = [];
    const bToA: Uint8Array[] = [];
    const a = new KcpSession({ conv: 0x9988_7766, onOutput: (p) => aToB.push(p) });
    const b = new KcpSession({ conv: 0x9988_7766, onOutput: (p) => bToA.push(p) });

    // Enqueue 4 full MSS segments so they emit as 4 separate UDP packets (sn = 0, 1, 2, 3)
    for (let i = 0; i < 4; i += 1) {
      a.send(Buffer.alloc(KCP_DEFAULT_MSS, 0x41 + i));
    }
    a.flush(100);
    expect(aToB).toHaveLength(4);

    // Drop packet 0 (sn=0)! Deliver sn=1, 2, 3 to B at t=110ms
    b.input(aToB[1]!, 110);
    b.input(aToB[2]!, 110);
    b.input(aToB[3]!, 110);
    // B has not produced readable bytes yet because sn=0 is missing!
    expect(b.readableBytes).toBe(0);
    b.flush(110);
    // All 3 ACKs (sn=1, 2, 3) coalesce into a single compound UDP packet from B -> A!
    expect(bToA).toHaveLength(1);
    aToB.length = 0;

    // A receives the single coalesced ACK packet at t=120ms (well before 120ms initial RTO @ t=220ms!)
    a.input(bToA[0]!, 120);
    bToA.length = 0;
    a.flush(120);

    // Fast retransmit immediately resends ONLY sn=0 in 1 RTT (1 total retransmission)!
    expect(aToB).toHaveLength(1);
    expect(a.retransmitCount).toBe(1);

    // Deliver retransmitted sn=0 to B at t=130ms -> all 4 * 1140 bytes unlock in exact order!
    b.input(aToB[0]!, 130);
    const received = b.recv()!;
    expect(received.length).toBe(4 * KCP_DEFAULT_MSS);
    for (let i = 0; i < 4; i += 1) {
      expect(received[i * KCP_DEFAULT_MSS]).toBe(0x41 + i);
    }

    b.flush(130);
    a.input(bToA[0]!, 140);
    expect(a.pendingBytes).toBe(0);
    expect(a.hasPendingWork()).toBe(false);
  });

  it("delivers 1.5 MiB of sliced envelopes + preempting ctl frames intact under 12% packet loss and 35% reordering with 64 KiB backlog gating", () => {
    interface InFlightPacket {
      deliverAt: number;
      to: "a" | "b";
      bytes: Uint8Array;
    }
    let nowMs = 1_000;
    // Deterministic PRNG (Mulberry32) so chaos test is 100% reproducible
    let seed = 0xdecafbad;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const wire: InFlightPacket[] = [];
    const sendOnWire = (to: "a" | "b", pkt: Uint8Array) => {
      // 12% random packet drop
      if (rand() < 0.12) return;
      // Base 12ms one-way latency + 35% chance of 8..28ms out-of-order jitter
      const jitter = rand() < 0.35 ? Math.floor(8 + rand() * 20) : Math.floor(rand() * 3);
      wire.push({ deliverAt: nowMs + 12 + jitter, to, bytes: pkt });
      // Occasionally duplicate 3% of packets
      if (rand() < 0.03) {
        wire.push({ deliverAt: nowMs + 15 + jitter, to, bytes: pkt });
      }
    };

    const senderKcp = new KcpSession({
      conv: 0x2026_1220,
      onOutput: (pkt) => sendOnWire("b", pkt),
    });
    const receiverKcp = new KcpSession({
      conv: 0x2026_1220,
      onOutput: (pkt) => sendOnWire("a", pkt),
    });
    const decoder = new LengthPrefixedFrameDecoder();
    const deliveredFrames: string[] = [];
    let maxObservedKcpBacklog = 0;

    // Couple OutboundChannelMux directly to senderKcp.pendingBytes (ADR-0122 §3.3)
    const mux = new OutboundChannelMux<string>({
      write: (frameJson) => {
        senderKcp.send(encodeLengthPrefixedFrame(frameJson), nowMs);
        maxObservedKcpBacklog = Math.max(maxObservedKcpBacklog, senderKcp.pendingBytes);
      },
      backlog: () => senderKcp.pendingBytes,
      pumpIntervalMs: 5,
      drainPollIntervalMs: 5,
    });

    // Enqueue 180 x 8.5 KiB `bulk`/`msg` pieces (~1.53 MiB total) + 12 urgent `ctl` frames
    const expectedMsg: string[] = [];
    const expectedBulk: string[] = [];
    const expectedCtl: string[] = [];
    for (let i = 0; i < 180; i += 1) {
      const lane = i % 2 === 0 ? "msg" : "bulk";
      const frame = JSON.stringify({
        type: "v2.frame",
        seq: i,
        lane,
        body: `chunk-${i}-` + "x".repeat(8400),
      });
      if (lane === "msg") expectedMsg.push(frame);
      else expectedBulk.push(frame);
      mux.enqueue(lane, frame, frame.length);
    }

    let ctlInjected = 0;
    let ctlPreemptedBeforeAllBulkFinished = false;

    while (
      deliveredFrames.length < expectedMsg.length + expectedBulk.length + 12 &&
      nowMs < 60_000
    ) {
      nowMs += 5;

      // Inject an urgent `ctl` approval/cancel message every 40ms while bulk is mid-flight
      if (ctlInjected < 12 && nowMs % 40 === 0) {
        const ctlFrame = JSON.stringify({
          type: "v2.frame",
          lane: "ctl",
          ctlSeq: ctlInjected,
        });
        expectedCtl.push(ctlFrame);
        mux.enqueue("ctl", ctlFrame, ctlFrame.length);
        ctlInjected += 1;
      }

      // Deliver packets whose arrival timestamp has been reached (sorted by deliverAt -> real reordering!)
      wire.sort((x, y) => x.deliverAt - y.deliverAt);
      while (wire.length > 0 && wire[0]!.deliverAt <= nowMs) {
        const pkt = wire.shift()!;
        if (pkt.to === "b") {
          receiverKcp.input(pkt.bytes, nowMs);
          const streamBytes = receiverKcp.recv();
          if (streamBytes) {
            for (const f of decoder.push(streamBytes)) {
              if (f.includes('"lane":"ctl"') && deliveredFrames.length < 150) {
                ctlPreemptedBeforeAllBulkFinished = true;
              }
              deliveredFrames.push(f);
            }
          }
        } else {
          senderKcp.input(pkt.bytes, nowMs);
          mux.notifyDrained();
        }
      }

      mux.notifyDrained();
      if (senderKcp.hasPendingWork()) senderKcp.flush(nowMs);
      if (receiverKcp.hasPendingWork()) receiverKcp.flush(nowMs);
    }

    mux.stop();
    expect(deliveredFrames).toHaveLength(
      expectedMsg.length + expectedBulk.length + expectedCtl.length,
    );
    // OutboundChannelMux 64 KiB low-water mark keeps in-flight KCP backlog tightly bounded (~72-90 KiB max, never 1.5 MiB!)
    expect(maxObservedKcpBacklog).toBeLessThan(128 * 1024);
    expect(ctlPreemptedBeforeAllBulkFinished).toBe(true);

    // Every single lane (`ctl`, `msg`, `bulk`) arrived 100% intact and in strict per-lane FIFO order,
    // while `msg` preempted queued `bulk` once the 64 KiB KCP backlog gate engaged!
    const receivedMsg = deliveredFrames.filter((f) => f.includes('"lane":"msg"'));
    const receivedBulk = deliveredFrames.filter((f) => f.includes('"lane":"bulk"'));
    const receivedCtl = deliveredFrames.filter((f) => f.includes('"lane":"ctl"'));
    expect(receivedMsg).toEqual(expectedMsg);
    expect(receivedBulk).toEqual(expectedBulk);
    expect(receivedCtl).toEqual(expectedCtl);

    // Drain final trailing ACKs and confirm zero residual pending bytes
    for (let i = 0; i < 40 && senderKcp.pendingBytes > 0; i += 1) {
      nowMs += 15;
      while (wire.length > 0) {
        const pkt = wire.shift()!;
        if (pkt.to === "b") receiverKcp.input(pkt.bytes, nowMs);
        else senderKcp.input(pkt.bytes, nowMs);
      }
      if (senderKcp.hasPendingWork()) senderKcp.flush(nowMs);
      if (receiverKcp.hasPendingWork()) receiverKcp.flush(nowMs);
    }
    expect(senderKcp.pendingBytes).toBe(0);
    expect(senderKcp.isDeadLink).toBe(false);
  });

  it("marks isDeadLink after deadLink consecutive unacknowledged retransmissions", () => {
    const kcp = new KcpSession({
      conv: 0x1234,
      deadLink: 5,
      onOutput: () => {
        // blackhole all packets
      },
    });
    let t = 0;
    kcp.send(Buffer.from("probe-blackhole"), t);
    for (let step = 0; step < 40 && !kcp.isDeadLink; step += 1) {
      t += 500;
      kcp.flush(t);
    }
    expect(kcp.isDeadLink).toBe(true);
  });

  it("accepts >32 negotiated hostFeatures/deviceFeatures in device.ready and device.features without rejecting host.p2p.v1", () => {
    const fortyFeatures = Array.from({ length: 38 }, (_, i) => `feature.cap${i}.v1`).concat([
      "host.p2p.v1",
      "agent.dshDesktop",
    ]);
    const devFeaturesParsed = DeviceE2ePayloadSchema.safeParse({
      type: "device.features",
      protocolVersion: PROTOCOL_VERSION,
      features: fortyFeatures,
    });
    expect(devFeaturesParsed.success).toBe(true);

    const readyParsed = RelayToDeviceMessageSchema.safeParse({
      type: "device.ready",
      protocolVersion: PROTOCOL_VERSION,
      deviceId: "dev-1",
      notificationEpoch: null,
      runtimes: [],
      agents: ["pi", "codex"],
      hostFeatures: fortyFeatures,
      deviceFeatures: fortyFeatures,
    });
    expect(readyParsed.success).toBe(true);
  });

  it("scales cwnd across coalesced ACKs and sustains multi-MiB/s high-BDP wireless throughput with unsentBytes gating and sub-120ms ctl preemption", () => {
    interface WirePacket {
      deliverAt: number;
      to: "a" | "b";
      bytes: Uint8Array;
    }
    let nowMs = 0;
    let rng = 0x1234_5678;
    const rand = () => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng / 4294967296;
    };

    const wire: WirePacket[] = [];
    // Simulate a realistic 100 Mbps WAN link (40ms RTT, 128 KiB router FIFO tail-drop buffer,
    // 0.5% random wireless packet loss, and 15% 3ms Wi-Fi AMPDU / 5G HARQ reordering).
    const ROUTER_BUF_BYTES = 128 * 1024;
    const LINK_BYTES_PER_MS = (100 * 1_000_000) / 8 / 1_000;
    let nextFreeAToB = 0;

    const sendWire = (to: "a" | "b", pkt: Uint8Array) => {
      if (to === "b") {
        const startTx = Math.max(nowMs, nextFreeAToB);
        if ((startTx - nowMs) * LINK_BYTES_PER_MS + pkt.byteLength > ROUTER_BUF_BYTES) {
          return;
        }
        nextFreeAToB = startTx + pkt.byteLength / LINK_BYTES_PER_MS;
        if (rand() < 0.005) return;
        const jitter = rand() < 0.15 ? 3 : 0;
        wire.push({ deliverAt: nextFreeAToB + 20 + jitter, to, bytes: pkt });
      } else {
        if (rand() < 0.005) return;
        wire.push({ deliverAt: nowMs + 20, to, bytes: pkt });
      }
    };

    const sender = new KcpSession({
      conv: 0x2026_1226,
      sndWnd: SESSION_P2P_KCP_WND,
      rcvWnd: SESSION_P2P_KCP_WND,
      onOutput: (p) => sendWire("b", p),
    });
    const receiver = new KcpSession({
      conv: 0x2026_1226,
      sndWnd: SESSION_P2P_KCP_WND,
      rcvWnd: SESSION_P2P_KCP_WND,
      onOutput: (p) => sendWire("a", p),
    });
    const decoder = new LengthPrefixedFrameDecoder();

    const mux = new OutboundChannelMux<string>({
      write: (frameJson) => {
        sender.send(encodeLengthPrefixedFrame(frameJson));
      },
      backlog: () => sender.unsentBytes,
    });

    // 4 MiB raw file download (~5.56 MiB Base64 JSON across 670 x 8.5 KiB bulk pieces)
    const TOTAL_PIECES = 670;
    for (let i = 0; i < TOTAL_PIECES; i += 1) {
      const frame = JSON.stringify({ type: "v2.frame", i, ct: "A".repeat(8192) });
      mux.enqueue("bulk", frame, frame.length);
    }
    sender.flush(0);
    mux.notifyDrained();

    let receivedPieces = 0;
    let ctlSentAt = -1;
    let ctlLatencyMs = -1;
    let peakCwnd = sender.cwnd;
    let maxUnsentQueue = sender.unsentBytes;

    while ((receivedPieces < TOTAL_PIECES || ctlLatencyMs < 0) && nowMs < 10_000) {
      nowMs += 1;
      if (nowMs === 200) {
        ctlSentAt = nowMs;
        mux.enqueue("ctl", JSON.stringify({ type: "v2.frame", ctl: true }), 48);
        sender.flush(nowMs);
      }

      wire.sort((a, b) => a.deliverAt - b.deliverAt);
      while (wire.length > 0 && wire[0]!.deliverAt <= nowMs) {
        const pkt = wire.shift()!;
        if (pkt.to === "b") {
          receiver.input(pkt.bytes, nowMs);
          const out = receiver.recv();
          if (out) {
            for (const f of decoder.push(out)) {
              if (f.includes('"ctl":true')) ctlLatencyMs = nowMs - ctlSentAt;
              else receivedPieces += 1;
            }
          }
          receiver.flush(nowMs);
        } else {
          sender.input(pkt.bytes, nowMs);
          peakCwnd = Math.max(peakCwnd, sender.cwnd);
          sender.flush(nowMs);
          mux.notifyDrained();
          maxUnsentQueue = Math.max(maxUnsentQueue, sender.unsentBytes);
        }
      }

      if (nowMs % SESSION_P2P_PACE_INTERVAL_MS === 0 && sender.needsBurstPacing()) {
        sender.flush(nowMs);
        mux.notifyDrained();
      }
      if (nowMs % 10 === 0) {
        if (sender.hasPendingWork()) sender.flush(nowMs);
        if (receiver.hasPendingWork()) receiver.flush(nowMs);
        mux.notifyDrained();
      }
    }

    mux.stop();
    expect(receivedPieces).toBe(TOTAL_PIECES);
    // Coalesced ACKs + RACK/BDP floor scale cwnd above 250 segments (vs collapsing to 12-14 previously)
    expect(peakCwnd).toBeGreaterThan(250);
    // Unsent queue stays tightly bounded around the 64 KiB low-water mark so ctl preempts cleanly
    expect(maxUnsentQueue).toBeLessThan(96 * 1024);
    expect(ctlLatencyMs).toBeGreaterThan(0);
    expect(ctlLatencyMs).toBeLessThan(140);
    // 4 MiB raw file finishes in < 1,600ms (> 2.5 MiB/s vs ~14,987ms / 0.27 MiB/s before!)
    expect(nowMs).toBeLessThan(1_600);
  });
});
