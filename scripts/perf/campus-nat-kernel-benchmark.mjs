import { createSocket } from "node:dgram";
import { performance } from "node:perf_hooks";
import {
  PROTOCOL_VERSION,
  classifyDualStunSamples,
  decodeArtifactChunkFrame,
  decodeRemoteDesktopMediaFrame,
  decodeStunBindingResponse,
  encodeRemoteDesktopAudioPacket,
  encodeRemoteDesktopMediaFrame,
  encodeStunBindingRequest,
} from "../../packages/protocol/dist/index.js";
import { createRelayServer } from "../../packages/relay/dist/index.js";
import {
  RemoteDesktopManager,
} from "../../packages/host/dist/remote-desktop-manager.js";
import {
  RemoteDesktopUdpTransport,
  UdpMediaFrameReassembler,
  decodeUdpAudioDatagram,
  decodeUdpHandshakePong,
  decodeUdpMediaChunk,
  encodeUdpChunkNack,
  encodeUdpHandshakePing,
} from "../../packages/host/dist/remote-desktop-udp.js";

/**
 * Real OS-Kernel UDP Stateful NAT & Firewall Router (`dgram` sockets, zero mocked hooks).
 * Allocates real OS kernel UDP ports for translated WAN pinholes (`eim`, `edm_seq`, `edm_rand`),
 * enforces stateful `eif` / `adf` / `apdf` filtering, blocks `UDP 3478` when `block3478 = true`,
 * injects real latency + random packet drop, and tracks Sangfor/Ruijie IDS unique target ceiling.
 */
class KernelNatGateway {
  constructor(cfg) {
    this.name = cfg.name;
    this.mapping = cfg.mapping; // "eim" | "edm_seq" | "edm_rand"
    this.filtering = cfg.filtering; // "eif" | "adf" | "apdf"
    this.portDelta = cfg.portDelta ?? 2;
    this.block3478 = Boolean(cfg.block3478);
    this.delayMs = cfg.delayMs ?? 0;
    this.lossRate = cfg.lossRate ?? 0;
    this.initialPunchLossCount = cfg.initialPunchLossCount ?? 0;
    this.idsCeiling = cfg.idsCeiling ?? 24;
    this.blackhole = false;

    this.lanEntrySock = null;
    this.lanEntryPort = 0;
    this.clientRealPort = 0;
    this.pinholesByDest = new Map(); // key -> { sock, wanPort, allowedIps, allowedIpPorts }
    this.singleConePinhole = null;
    this.distinctTargets = new Set();
    this.idsTripped = false;
    this.timers = new Set();
    this.nextSeqTargetPort = cfg.baseSeqPort ?? (36000 + Math.floor(Math.random() * 8000));
    this.droppedInitialPunches = 0;
  }

  async start() {
    this.lanEntrySock = createSocket("udp4");
    await new Promise((res, rej) => {
      this.lanEntrySock.once("error", rej);
      this.lanEntrySock.bind(0, "127.0.0.1", () => res());
    });
    this.lanEntryPort = this.lanEntrySock.address().port;
    this.lanEntrySock.on("message", (msg, rinfo) => {
      this.clientRealPort = rinfo.port;
      void this.#handleOutbound(msg);
    });
    return this;
  }

  /** Wraps an outbound datagram with a 6-byte destination header: 4B IPv4 + 2B port BE. */
  static wrapEnvelope(destIp, destPort, payload) {
    const parts = destIp.split(".").map(Number);
    const hdr = Buffer.allocUnsafe(6 + payload.length);
    hdr[0] = parts[0];
    hdr[1] = parts[1];
    hdr[2] = parts[2];
    hdr[3] = parts[3];
    hdr.writeUInt16BE(destPort, 4);
    Buffer.from(payload).copy(hdr, 6);
    return hdr;
  }

  /** Unwraps an inbound datagram arriving from the gateway: 6B original WAN source + payload. */
  static unwrapEnvelope(buf) {
    const srcIp = `${buf[0]}.${buf[1]}.${buf[2]}.${buf[3]}`;
    const srcPort = buf.readUInt16BE(4);
    return { srcIp, srcPort, payload: buf.subarray(6) };
  }

  #schedule(fn, ms) {
    if (ms <= 0) {
      fn();
      return;
    }
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  async #allocateWanSocket(preferredPort = 0) {
    const tryBind = (port) =>
      new Promise((resolve, reject) => {
        const s = createSocket("udp4");
        s.once("error", (e) => {
          try { s.close(); } catch { /* ignore close error */ }
          reject(e);
        });
        s.bind(port, "127.0.0.1", () => resolve(s));
      });

    if (preferredPort > 1024 && preferredPort < 65535) {
      try {
        return await tryBind(preferredPort);
      } catch {
        // If OS port happens to be busy, step by portDelta
        return await tryBind(preferredPort + this.portDelta);
      }
    }
    return await tryBind(0);
  }

  async #getOrCreatePinhole(destIp, destPort) {
    if (this.mapping === "eim") {
      if (this.singleConePinhole) return this.singleConePinhole;
      const sock = await this.#allocateWanSocket(0);
      const entry = {
        sock,
        wanPort: sock.address().port,
        allowedIps: new Set(),
        allowedIpPorts: new Set(),
      };
      this.#attachWanInbound(entry);
      this.singleConePinhole = entry;
      return entry;
    }

    const destKey = `${destIp}:${destPort}`;
    const existing = this.pinholesByDest.get(destKey);
    if (existing) return existing;

    let preferred = 0;
    if (this.mapping === "edm_seq") {
      preferred = this.nextSeqTargetPort;
      this.nextSeqTargetPort += this.portDelta;
    }
    const sock = await this.#allocateWanSocket(preferred);
    const actualPort = sock.address().port;
    if (this.mapping === "edm_seq") {
      this.nextSeqTargetPort = actualPort + this.portDelta;
    }
    const entry = {
      sock,
      wanPort: actualPort,
      allowedIps: new Set(),
      allowedIpPorts: new Set(),
    };
    this.#attachWanInbound(entry);
    this.pinholesByDest.set(destKey, entry);
    return entry;
  }

  #attachWanInbound(entry) {
    entry.sock.on("message", (msg, rinfo) => {
      if (this.blackhole || !this.lanEntrySock || this.clientRealPort <= 0) return;
      const srcKey = `${rinfo.address}:${rinfo.port}`;
      if (this.filtering === "adf" && !entry.allowedIps.has(rinfo.address)) return;
      if (this.filtering === "apdf" && !entry.allowedIpPorts.has(srcKey)) return;
      if (this.lossRate > 0 && Math.random() < this.lossRate) return;

      const wrapped = KernelNatGateway.wrapEnvelope(rinfo.address, rinfo.port, msg);
      this.#schedule(() => {
        if (!this.blackhole && this.lanEntrySock) {
          try {
            this.lanEntrySock.send(wrapped, this.clientRealPort, "127.0.0.1");
          } catch { /* ignore closed socket */ }
        }
      }, this.delayMs);
    });
  }

  async #handleOutbound(raw) {
    if (this.blackhole || raw.length <= 6) return;
    const destIp = `${raw[0]}.${raw[1]}.${raw[2]}.${raw[3]}`;
    const destPort = raw.readUInt16BE(4);
    const payload = raw.subarray(6);

    if (this.block3478 && destPort === 3478) {
      return; // Campus border firewall drops UDP 3478!
    }

    this.distinctTargets.add(`${destIp}:${destPort}`);
    if (this.distinctTargets.size > this.idsCeiling) {
      this.idsTripped = true;
      this.blackhole = true; // Sangfor/Ruijie IDS bans host!
      return;
    }

    const pinhole = await this.#getOrCreatePinhole(destIp, destPort);
    pinhole.allowedIps.add(destIp);
    pinhole.allowedIpPorts.add(`${destIp}:${destPort}`);

    // Optional deterministic drop of initial hole-punch packets (before state reachesremote NAT!)
    const isOrbuControl =
      payload.length >= 28 &&
      payload[0] === 0x4f &&
      payload[1] === 0x52 &&
      payload[2] === 0x42 &&
      payload[3] === 0x55 &&
      (payload[4] === 1 || payload[4] === 2);
    if (isOrbuControl && this.droppedInitialPunches < this.initialPunchLossCount) {
      this.droppedInitialPunches += 1;
      return;
    }

    if (this.lossRate > 0 && Math.random() < this.lossRate) {
      return;
    }

    const copy = Buffer.from(payload);
    this.#schedule(() => {
      if (!this.blackhole) {
        try {
          pinhole.sock.send(copy, destPort, destIp);
        } catch { /* ignore closed socket */ }
      }
    }, this.delayMs);
  }

  async close() {
    this.blackhole = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    const socks = [this.lanEntrySock];
    if (this.singleConePinhole) socks.push(this.singleConePinhole.sock);
    for (const p of this.pinholesByDest.values()) socks.push(p.sock);
    await Promise.all(
      socks.filter(Boolean).map(
        (s) =>
          new Promise((res) => {
            s.removeAllListeners();
            try { s.close(() => res()); } catch { res(); }
          }),
      ),
    );
  }
}

/** Real OS-Socket Mobile Client connected behind a KernelNatGateway. */
class KernelMobilePeer {
  constructor(gateway, stunPorts) {
    this.gateway = gateway;
    this.stunPorts = stunPorts;
    this.sock = createSocket("udp4");
    this.reassembler = new UdpMediaFrameReassembler();
    this.offer = null;
    this.verifiedPeer = null;
    this.activeAtMs = null;
    this.receivedFrames = [];
    this.receivedAudio = 0;
    this.sentNacks = 0;
    this.pendingStun = new Map();
    this.stunSamples = [];
    this.natKind = "unknown";
    this.portDelta = undefined;
  }

  async start() {
    await new Promise((res, rej) => {
      this.sock.once("error", rej);
      this.sock.bind(0, "127.0.0.1", () => res());
    });
    this.sock.on("message", (wrapped) => {
      const { srcIp, srcPort, payload } = KernelNatGateway.unwrapEnvelope(wrapped);
      this.#onInbound(payload, srcIp, srcPort);
    });
    await this.gatherStun();
    return this;
  }

  sendViaNat(destIp, destPort, payload) {
    const wrapped = KernelNatGateway.wrapEnvelope(destIp, destPort, payload);
    this.sock.send(wrapped, this.gateway.lanEntryPort, "127.0.0.1");
  }

  async gatherStun() {
    this.stunSamples = [];
    for (const port of this.stunPorts) {
      const req = encodeStunBindingRequest();
      const txHex = Buffer.from(req.subarray(8, 20)).toString("hex");
      this.pendingStun.set(txHex, `127.0.0.1:${port}`);
      this.sendViaNat("127.0.0.1", port, req);
    }
    const deadline = performance.now() + 300;
    while (this.stunSamples.length < 2 && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const cls = classifyDualStunSamples(this.stunSamples);
    this.natKind = cls.natKind;
    this.portDelta = cls.portDelta;
  }

  get candidates() {
    const out = [];
    const seen = new Set();
    for (const s of this.stunSamples) {
      const k = `${s.address}:${s.port}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push({ address: s.address, port: s.port, family: "ipv4" });
      }
    }
    return out;
  }

  applyOfferAndPunch(offer) {
    this.offer = offer;
    const targets = [...offer.candidates.filter((c) => c.family === "ipv4")];
    if (
      offer.natKind === "easy_sym" &&
      offer.portDelta &&
      Math.abs(offer.portDelta) <= 16 &&
      this.natKind !== "hard_sym" &&
      targets.length > 0
    ) {
      const base = targets[targets.length - 1];
      for (let k = 1; k <= 16; k += 1) {
        const p = base.port + offer.portDelta * k;
        if (p >= 1024 && p <= 65535) {
          targets.push({ address: base.address, port: p, family: "ipv4" });
        }
      }
    }
    const ping = encodeUdpHandshakePing(offer.sessionKey, offer.token, 1);
    for (const t of targets) {
      this.sendViaNat(t.address, t.port, ping);
    }
  }

  #onInbound(payload, srcIp, srcPort) {
    const parsedStun = decodeStunBindingResponse(payload);
    if (parsedStun) {
      const txHex = Buffer.from(parsedStun.transactionId).toString("hex");
      if (this.pendingStun.has(txHex)) {
        this.pendingStun.delete(txHex);
        this.stunSamples.push({ address: parsedStun.address, port: parsedStun.port });
      }
      return;
    }
    if (!this.offer || payload.length < 28) return;
    if (payload[0] !== 0x4f || payload[1] !== 0x52 || payload[2] !== 0x42 || payload[3] !== 0x55) return;

    const kind = payload[4];
    if (kind === 2) {
      try {
        const pong = decodeUdpHandshakePong(payload, this.offer.sessionKey, this.offer.token);
        const isFirst = !this.verifiedPeer;
        this.verifiedPeer = { address: srcIp, port: srcPort };
        if (this.activeAtMs === null) this.activeAtMs = performance.now();
        if (isFirst || pong.clientSeq === 0) {
          const reply = encodeUdpHandshakePing(this.offer.sessionKey, this.offer.token, 2);
          this.sendViaNat(srcIp, srcPort, reply);
        }
      } catch { /* ignore invalid pong */ }
      return;
    }
    if (kind === 4) {
      try {
        decodeUdpAudioDatagram(payload, this.offer.sessionKey);
        this.receivedAudio += 1;
      } catch { /* ignore invalid audio datagram */ }
      return;
    }
    if (kind === 3) {
      try {
        const chunk = decodeUdpMediaChunk(payload, this.offer.sessionKey);
        this.verifiedPeer ??= { address: srcIp, port: srcPort };
        if (this.activeAtMs === null) this.activeAtMs = performance.now();
        const assembled = this.reassembler.push(chunk);
        const missing = this.reassembler.drainMissingChunks();
        if (missing.length > 0 && this.verifiedPeer) {
          this.sentNacks += missing.length;
          const nackPkt = encodeUdpChunkNack(this.offer.sessionKey, this.offer.token, missing);
          this.sendViaNat(this.verifiedPeer.address, this.verifiedPeer.port, nackPkt);
        }
        if (assembled) {
          const frame = decodeRemoteDesktopMediaFrame(assembled);
          this.receivedFrames.push(frame.seq);
        }
      } catch { /* ignore invalid media chunk */ }
    }
  }

  async close() {
    await new Promise((res) => {
      this.sock.removeAllListeners();
      try { this.sock.close(() => res()); } catch { res(); }
    });
  }
}

async function runBench1_CampusConeVs5GHardSymWithPacketLoss(stunPorts) {
  const t0 = performance.now();
  // Host sits behind Campus Cone NAT (like Orbis MCC 218.194.x.x!), Phone behind 5G Hard-Symmetric NAT4 + 4% packet loss!
  const hostNat = await new KernelNatGateway({
    name: "Campus-CERNET-Cone-ADF",
    mapping: "eim",
    filtering: "adf",
    block3478: true,
    delayMs: 4,
    lossRate: 0.02,
  }).start();
  const phoneNat = await new KernelNatGateway({
    name: "5G-Hard-Symmetric-Lossy",
    mapping: "edm_rand",
    filtering: "apdf",
    delayMs: 6,
    lossRate: 0.02,
  }).start();

  let deliverToHost = null;
  const hostProxySock = createSocket("udp4");
  await new Promise((res) => hostProxySock.bind(0, "127.0.0.1", () => res()));
  hostProxySock.on("message", (wrapped) => {
    const { srcIp, srcPort, payload } = KernelNatGateway.unwrapEnvelope(wrapped);
    deliverToHost?.(Buffer.from(payload), { address: srcIp, family: "IPv4", port: srcPort, size: payload.length });
  });

  const hostUdp = await RemoteDesktopUdpTransport.create({
    bindAddress: "127.0.0.1",
    bindAddress6: false,
    includeLoopbackCandidates: true,
    stunServers: [
      { host: "127.0.0.1", port: stunPorts[0] },
      { host: "127.0.0.1", port: stunPorts[1] },
    ],
    stunTimeoutMs: 250,
    registerVirtualReceiver: (cb) => { deliverToHost = cb; },
    sendHook: (_s, pkt, port, addr) => {
      hostProxySock.send(KernelNatGateway.wrapEnvelope(addr, port, pkt), hostNat.lanEntryPort, "127.0.0.1");
    },
  });
  const phone = await new KernelMobilePeer(phoneNat, stunPorts).start();

  try {
    const wanOnlyOffer = {
      ...hostUdp.offer,
      candidates: hostUdp.offer.candidates.filter((c) => c.port !== hostUdp.boundPort),
    };
    const punchStart = performance.now();
    hostUdp.punchCandidates(phone.candidates, { natKind: phone.natKind, portDelta: phone.portDelta });
    phone.applyOfferAndPunch(wanOnlyOffer);

    while ((!hostUdp.isActive || !phone.verifiedPeer) && performance.now() - punchStart < 1200) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const punchMs = Math.round(performance.now() - punchStart);

    // Stream 45 multi-chunk frames (6-chunk ~6.5KB frames -> 270 UDP chunks under ~4% combined loss!) + 30 ORBA audio packets
    for (let seq = 1; seq <= 45; seq += 1) {
      const payload = Buffer.alloc(seq % 15 === 1 ? 8200 : 5400, seq & 0xff);
      const orbd = encodeRemoteDesktopMediaFrame({
        codec: "jpeg",
        keyframe: seq % 15 === 1,
        width: 1600,
        height: 1000,
        scalePercent: 150,
        seq,
        timestampMs: seq * 16,
        data: payload,
      });
      hostUdp.sendMediaFrame(seq, orbd);
      hostUdp.noteFrameAck(seq);
      if (seq <= 30) {
        const orba = encodeRemoteDesktopAudioPacket({
          codec: "adpcm_ima",
          channels: 2,
          sampleRate: 32000,
          sampleFrames: 640,
          seq,
          timestampMs: seq * 20,
          data: new Uint8Array(8 + 640),
        });
        hostUdp.sendAudioPacket(orba);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 160));

    return {
      scenario: "1. 校园网 CERNET Cone (封3478) <-> 5G 随机硬对称 NAT4 (4% 丢包)",
      connected: hostUdp.isActive && Boolean(phone.verifiedPeer),
      punchLatencyMs: punchMs,
      framesSent: 45,
      framesDelivered: new Set(phone.receivedFrames).size,
      nackRetransmits: hostUdp.retransmittedChunks,
      audioDelivered: phone.receivedAudio,
      idsSafe: !hostNat.idsTripped && !phoneNat.idsTripped,
      maxTargets: Math.max(hostNat.distinctTargets.size, phoneNat.distinctTargets.size),
      elapsedMs: Math.round(performance.now() - t0),
    };
  } finally {
    hostUdp.close();
    hostProxySock.close();
    await phone.close();
    await hostNat.close();
    await phoneNat.close();
  }
}

async function runBench2_Nat3VsEasySymDelta2AndInitialLoss(stunPorts) {
  const hostNat = await new KernelNatGateway({
    name: "Campus-Strict-NAT3-Block3478",
    mapping: "eim",
    filtering: "apdf",
    block3478: true,
    initialPunchLossCount: 2, // Drop first 2 punch packets to test 3-tick micro-burst!
  }).start();
  const phoneNat = await new KernelNatGateway({
    name: "5G-EasySym-Delta2",
    mapping: "edm_seq",
    portDelta: 2,
    filtering: "apdf",
  }).start();

  let deliverToHost = null;
  const hostProxySock = createSocket("udp4");
  await new Promise((res) => hostProxySock.bind(0, "127.0.0.1", () => res()));
  hostProxySock.on("message", (wrapped) => {
    const { srcIp, srcPort, payload } = KernelNatGateway.unwrapEnvelope(wrapped);
    deliverToHost?.(Buffer.from(payload), { address: srcIp, family: "IPv4", port: srcPort, size: payload.length });
  });

  const hostUdp = await RemoteDesktopUdpTransport.create({
    bindAddress: "127.0.0.1",
    bindAddress6: false,
    includeLoopbackCandidates: true,
    stunServers: [
      { host: "127.0.0.1", port: stunPorts[0] },
      { host: "127.0.0.1", port: stunPorts[1] },
    ],
    stunTimeoutMs: 250,
    registerVirtualReceiver: (cb) => { deliverToHost = cb; },
    sendHook: (_s, pkt, port, addr) => {
      hostProxySock.send(KernelNatGateway.wrapEnvelope(addr, port, pkt), hostNat.lanEntryPort, "127.0.0.1");
    },
  });
  const phone = await new KernelMobilePeer(phoneNat, stunPorts).start();

  try {
    const wanOnlyOffer = {
      ...hostUdp.offer,
      candidates: hostUdp.offer.candidates.filter((c) => c.port !== hostUdp.boundPort),
    };
    const punchStart = performance.now();
    hostUdp.punchCandidates(phone.candidates, { natKind: phone.natKind, portDelta: phone.portDelta });
    phone.applyOfferAndPunch(wanOnlyOffer);

    while ((!hostUdp.isActive || !phone.verifiedPeer) && performance.now() - punchStart < 1200) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const punchMs = Math.round(performance.now() - punchStart);

    for (let seq = 1; seq <= 20; seq += 1) {
      const orbd = encodeRemoteDesktopMediaFrame({
        codec: "jpeg",
        keyframe: seq === 1,
        width: 1600,
        height: 1000,
        scalePercent: 150,
        seq,
        timestampMs: seq * 16,
        data: Buffer.alloc(3600, seq),
      });
      hostUdp.sendMediaFrame(seq, orbd);
      hostUdp.noteFrameAck(seq);
      await new Promise((r) => setTimeout(r, 6));
    }
    await new Promise((r) => setTimeout(r, 80));

    return {
      scenario: "2. 严格 NAT3 (封3478+首轮丢包) <-> 步进对称 NAT4 (Δ=+2, 16端口预测)",
      connected: hostUdp.isActive && Boolean(phone.verifiedPeer),
      punchLatencyMs: punchMs,
      phoneDetectedNat: `${phone.natKind}(Δ=${phone.portDelta})`,
      framesSent: 20,
      framesDelivered: new Set(phone.receivedFrames).size,
      idsSafe: !hostNat.idsTripped && !phoneNat.idsTripped,
      maxTargets: Math.max(hostNat.distinctTargets.size, phoneNat.distinctTargets.size),
    };
  } finally {
    hostUdp.close();
    hostProxySock.close();
    await phone.close();
    await hostNat.close();
    await phoneNat.close();
  }
}

async function runBench3_RealIpv6KernelDualStack() {
  const hostUdp = await RemoteDesktopUdpTransport.create({
    bindAddress: "127.0.0.1",
    bindAddress6: "::1",
    enableIpv6: true,
    includeLoopbackCandidates: true,
    stunServers: false,
  });
  const client6 = createSocket({ type: "udp6", ipv6Only: true });
  await new Promise((res) => client6.bind(0, "::1", () => res()));
  const clientPort6 = client6.address().port;
  const reassembler = new UdpMediaFrameReassembler();
  const rxSeqs = [];

  client6.on("message", (msg) => {
    if (msg[4] === 2) {
      const ping = encodeUdpHandshakePing(hostUdp.offer.sessionKey, hostUdp.offer.token, 2);
      client6.send(ping, hostUdp.boundPort6, "::1");
    } else if (msg[4] === 3) {
      const chunk = decodeUdpMediaChunk(msg, hostUdp.offer.sessionKey);
      const full = reassembler.push(chunk);
      if (full) rxSeqs.push(decodeRemoteDesktopMediaFrame(full).seq);
    }
  });

  try {
    const t0 = performance.now();
    hostUdp.punchCandidates([{ address: "::1", port: clientPort6, family: "ipv6" }]);
    const ping = encodeUdpHandshakePing(hostUdp.offer.sessionKey, hostUdp.offer.token, 1);
    client6.send(ping, hostUdp.boundPort6, "::1");
    while (!hostUdp.isActive && performance.now() - t0 < 800) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const punchMs = Math.round(performance.now() - t0);
    for (let seq = 1; seq <= 25; seq += 1) {
      const orbd = encodeRemoteDesktopMediaFrame({
        codec: "jpeg",
        keyframe: seq === 1,
        width: 2560,
        height: 1600,
        scalePercent: 150,
        seq,
        timestampMs: seq * 16,
        data: Buffer.alloc(6000, seq),
      });
      hostUdp.sendMediaFrame(seq, orbd);
      hostUdp.noteFrameAck(seq);
    }
    await new Promise((r) => setTimeout(r, 60));
    return {
      scenario: "3. 真实内核 UDPv6 (ipv6Only=true) 双栈独立端口直连 (2560×1600 多分片)",
      connected: hostUdp.isActive && hostUdp.peer?.family === "ipv6",
      punchLatencyMs: punchMs,
      port4VsPort6: `${hostUdp.boundPort} vs ${hostUdp.boundPort6}`,
      framesSent: 25,
      framesDelivered: new Set(rxSeqs).size,
    };
  } finally {
    hostUdp.close();
    client6.close();
  }
}

async function runBench4_MidStreamBlackholeFailoverAndIceRestart(stunPorts) {
  // End-to-end RemoteDesktopManager + FakeHelper streaming 60fps -> cut kernel NAT mid-stream -> measure exact failover ms -> ICE Restart!
  let onHelperFrame = null;
  let streamTimer = null;
  let frameSeq = 0;
  const helper = {
    isRunning: true,
    setCallbacks(h) { onHelperFrame = h.onFrame; },
    async probe() {
      return {
        platform: "win32",
        permissions: { screenRecording: "granted", accessibility: "granted" },
        displays: [{ id: "1", name: "MCC", width: 2560, height: 1600, physicalWidth: 2560, physicalHeight: 1600, scaleFactor: 1.5, originX: 0, originY: 0, isPrimary: true }],
        supportedCodecs: ["jpeg"],
      };
    },
    async startStream() {
      if (streamTimer) clearInterval(streamTimer);
      streamTimer = setInterval(() => {
        frameSeq += 1;
        const orbd = encodeRemoteDesktopMediaFrame({
          codec: "jpeg",
          keyframe: frameSeq % 15 === 1,
          width: 1600,
          height: 1000,
          scalePercent: 150,
          seq: frameSeq,
          timestampMs: frameSeq * 20,
          data: Buffer.alloc(2800, frameSeq & 0xff),
        });
        onHelperFrame?.(orbd, decodeRemoteDesktopMediaFrame(orbd));
      }, 20);
      return { displayId: "1", codec: "jpeg", maxDimension: 1600, maxFps: 50, bitrateKbps: 6000 };
    },
    async configureStream(opts) { return opts; },
    async requestKeyframe() {},
    async stopStream() {
      if (streamTimer) clearInterval(streamTimer);
      streamTimer = null;
    },
    async stop() { await this.stopStream(); },
    async injectInput() {},
    async readClipboard() { return ""; },
    async writeClipboard() {},
    async screenshot() { throw new Error("unused"); },
  };

  const phoneNat1 = await new KernelNatGateway({
    name: "Campus-WiFi-NAT",
    mapping: "eim",
    filtering: "apdf",
  }).start();

  const states = [];
  let relayFrames = 0;
  let udpFrames = 0;
  let activeOffer = null;
  let blackholeAt = null;
  let failoverAt = null;
  let iceRestartAt = null;
  let reUpgradedAt = null;

  const manager = new RemoteDesktopManager({
    helper,
    udpOptions: {
      bindAddress: "127.0.0.1",
      bindAddress6: false,
      includeLoopbackCandidates: true,
      stunServers: false,
      stallTimeoutMs: 360,
      livenessTimeoutMs: 4000,
    },
    sendMessage: (_dev, msg) => {
      if (msg.envelope?.ct) return;
    },
    publishBinary: (_dev, raw) => {
      const chunk = decodeArtifactChunkFrame(raw);
      const frame = decodeRemoteDesktopMediaFrame(chunk.data);
      relayFrames += 1;
      void manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440099",
        lastSeq: frame.seq,
        decodeMs: 2.1,
      });
      return true;
    },
    canSendBulk: () => true,
    getDevicePath: () => "relay",
  });

  // Intercept direct sendMessage via attachHostTransport with plain JSON state tracking
  manager.attachHostTransport({
    sendMessage: (_dev, msg) => {
      const inner = msg;
      if (inner.type === "host.desktop.state") {
        states.push(inner);
        if (inner.udpOffer) activeOffer = inner.udpOffer;
        if (blackholeAt !== null && failoverAt === null && inner.transportMode === "e2ee") {
          failoverAt = performance.now();
        }
        if (iceRestartAt !== null && reUpgradedAt === null && inner.transportMode === "udp_p2p") {
          reUpgradedAt = performance.now();
        }
      }
    },
    publishBinary: (_dev, raw) => {
      const chunk = decodeArtifactChunkFrame(raw);
      const frame = decodeRemoteDesktopMediaFrame(chunk.data);
      relayFrames += 1;
      void manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440099",
        lastSeq: frame.seq,
        decodeMs: 2.1,
      });
      return true;
    },
    canSendBulk: () => true,
    getDevicePath: () => "relay",
  });

  await manager.setPolicy({ enabled: true, allowInput: true });
  const phone1 = await new KernelMobilePeer(phoneNat1, stunPorts).start();
  const origHandler = phone1.sock.listeners("message")[0];
  phone1.sock.removeAllListeners("message");
  phone1.sock.on("message", (w) => {
    const before = phone1.receivedFrames.length;
    origHandler(w);
    if (phone1.receivedFrames.length > before) {
      udpFrames += phone1.receivedFrames.length - before;
      const lastSeq = phone1.receivedFrames[phone1.receivedFrames.length - 1];
      void manager.handleDeviceMessage("dev-1", {
        type: "host.desktop.frame.ack",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440099",
        lastSeq,
        decodeMs: 1.5,
      });
    }
  });

  let phoneNat2 = null;
  let phone2 = null;
  try {
    await manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.start",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-start",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440099",
      quality: "auto",
      controlEnabled: false,
      udpCandidates: phone1.candidates,
      udpNatKind: phone1.natKind,
    });

    while (!activeOffer) await new Promise((r) => setTimeout(r, 10));
    phone1.applyOfferAndPunch(activeOffer);

    const waitP2p = performance.now();
    while (!states.some((s) => s.transportMode === "udp_p2p") && performance.now() - waitP2p < 1200) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 180)); // Let UDP stream steadily

    // 1. Abruptly blackhole Campus Wi-Fi UDP mid-stream!
    const relayBeforeBlackhole = relayFrames;
    blackholeAt = performance.now();
    phoneNat1.blackhole = true;

    while (failoverAt === null && performance.now() - blackholeAt < 1800) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 140));
    const relayDuringOutage = relayFrames - relayBeforeBlackhole;
    const failoverMs = failoverAt !== null ? Math.round(failoverAt - blackholeAt) : -1;

    // 2. Phone switches to 5G cellular (brand new KernelNatGateway -> ICE Restart via host.desktop.configure!)
    phoneNat2 = await new KernelNatGateway({
      name: "5G-Cellular-ICE-Restart",
      mapping: "edm_rand",
      filtering: "apdf",
    }).start();
    phone2 = await new KernelMobilePeer(phoneNat2, stunPorts).start();

    iceRestartAt = performance.now();
    await manager.handleDeviceMessage("dev-1", {
      type: "host.desktop.configure",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-ice-restart",
      sessionId: "orbis-desktop:550e8400-e29b-41d4-a716-446655440099",
      udpCandidates: phone2.candidates,
      udpNatKind: phone2.natKind,
    });
    phone2.applyOfferAndPunch(activeOffer);

    while (reUpgradedAt === null && performance.now() - iceRestartAt < 1200) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const reUpgradeMs = reUpgradedAt !== null ? Math.round(reUpgradedAt - iceRestartAt) : -1;

    return {
      scenario: "4. 直播中途校园 Wi-Fi 断流切 Relay + 切 5G 网络 ICE Restart 重回直连",
      initialP2pFrames: udpFrames,
      failoverToRelayMs: failoverMs,
      relayFramesDuringOutage: relayDuringOutage,
      iceRestartToP2pMs: reUpgradeMs,
    };
  } finally {
    await manager.close();
    await phone1.close();
    await phoneNat1.close();
    if (phone2) await phone2.close();
    if (phoneNat2) await phoneNat2.close();
  }
}

async function main() {
  const relay = await createRelayServer({
    host: "127.0.0.1",
    port: 0,
    stunPorts: [0, 0],
  });
  try {
    const stunPorts = relay.stunPorts;
    const b1 = await runBench1_CampusConeVs5GHardSymWithPacketLoss(stunPorts);
    const b2 = await runBench2_Nat3VsEasySymDelta2AndInitialLoss(stunPorts);
    const b3 = await runBench3_RealIpv6KernelDualStack();
    const b4 = await runBench4_MidStreamBlackholeFailoverAndIceRestart(stunPorts);
    console.log(JSON.stringify({ relayStunPorts: stunPorts, benchmarks: [b1, b2, b3, b4] }, null, 2));
  } finally {
    await relay.close();
  }
}

await main();
