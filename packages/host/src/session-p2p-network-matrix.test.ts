import { randomBytes } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket as DgramSocket } from "node:dgram";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  DeviceHandshake,
  E2eChannel,
  HostHandshake,
  buildHandshakeEnvelope,
  loadOrCreateHostIdentity,
  readHandshakeEnvelope,
  saveDeviceStore,
} from "@orbis/e2e";
import {
  DeviceE2ePayloadSchema,
  EnvelopeReassembler,
  HOST_FEATURE_REMOTE_DESKTOP,
  HOST_FEATURE_SESSION_P2P,
  KcpSession,
  LengthPrefixedFrameDecoder,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
  classifyDualStunSamples,
  decodeStunBindingRequest,
  decodeStunBindingResponse,
  encodeLengthPrefixedFrame,
  encodeStunBindingRequest,
  encodeStunBindingSuccessResponse,
  fragmentEnvelope,
  isStunPacket,
  type EnvelopeV2,
  type RemoteDesktopNatKind,
  type RemoteDesktopUdpCandidate,
  type RemoteDesktopUdpOffer,
} from "@orbis/protocol";
import { createRelayServer, type RelayServer } from "@orbis/relay";
import {
  HostService,
  decodeUdpHandshakePong,
  decodeUdpKcpDatagram,
  encodeUdpHandshakePing,
  encodeUdpKcpDatagram,
} from "./index.js";
import {
  RemoteDesktopUdpTransport,
  classifyUdpCandidateIpv6,
  discoverLocalUdpCandidates,
  isBogusOrFakeGlobalIpv6,
  isProxyTunInterfaceName,
} from "./remote-desktop-udp.js";
import { SessionP2pManager } from "./session-p2p-manager.js";
import type { PathSink } from "./device-link.js";

type NatMappingMode = "eim" | "edm_seq" | "edm_rand";
type NatFilteringMode = "eif" | "adf" | "apdf";

interface MatrixBoxConfig {
  name: string;
  lanIpv4: string;
  wanIpv4: string;
  baseWanPort: number;
  portDelta?: number;
  mapping: NatMappingMode;
  filtering: NatFilteringMode;
  ipv6Addresses?: readonly string[];
  activeIpv6?: string;
  blackholeIpv6?: boolean;
  campusL3Domain?: string;
  apIsolation?: boolean;
  dropHairpin?: boolean;
  blockUdp3478?: boolean;
  includeProxyTunIfaces?: boolean;
  idsMaxDistinctTargets?: number;
  /** Maximum UDP payload bytes permitted on outbound/inbound WAN path (simulates PPPoE/GRE/TUN MTU blackholes). */
  maxWanDatagramBytes?: number;
  /** Deterministic packet loss probability in `[0, 1)` using seeded PRNG. */
  lossRate?: number;
  /** Maximum random jitter/reordering delay in ms. */
  jitterMs?: number;
}

interface RoutedPacket {
  srcIp: string;
  srcPort: number;
  dstIp: string;
  dstPort: number;
  bytes: Buffer;
}

/**
 * Standardized Multi-Network Virtual WAN/Campus/Dual-Stack/TUN Fabric for Session P2P (`ORBU kind=8` + `KcpSession`).
 * Simulates stateful RFC 4787/5382 NAT1..NAT4 conntrack, IPv6 stateful SPI firewalls, SAVI source-address filtering,
 * out-of-order STUN RTT responses, UDP 3478 blocks, Clash/Sing-box/Shadowrocket Fake-IP & Fake-IPv6 TUN interfaces,
 * strict 1200B PPPoE/GRE/TUN MTU ceilings, packet loss/jitter/reordering, and live NAT rebinding (Wi-Fi -> 5G roaming).
 */
class P2pMatrixFabric {
  readonly #stuns = new Map<string, { ip: string; port: number; delayMs: number }>();
  readonly #boxesByWanIp = new Map<string, P2pMatrixNatBox>();
  readonly #boxesByIpv6 = new Map<string, P2pMatrixNatBox>();
  readonly #boxesByCampusLan = new Map<string, P2pMatrixNatBox>();
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  #rngState = 0x51f2_9a37;
  maxRoutedDatagramBytes = 0;

  registerStun(ip: string, port: number, delayMs = 0): { host: string; port: number } {
    this.#stuns.set(`${ip}:${port}`, { ip, port, delayMs });
    return { host: ip, port };
  }

  createBox(config: MatrixBoxConfig): P2pMatrixNatBox {
    const box = new P2pMatrixNatBox(this, config);
    this.#boxesByWanIp.set(config.wanIpv4, box);
    for (const v6 of config.ipv6Addresses ?? []) {
      this.#boxesByIpv6.set(v6.toLowerCase(), box);
    }
    if (config.activeIpv6) {
      this.#boxesByIpv6.set(config.activeIpv6.toLowerCase(), box);
    }
    if (config.campusL3Domain) {
      this.#boxesByCampusLan.set(`${config.campusL3Domain}|${config.lanIpv4}`, box);
    }
    return box;
  }

  registerBoxWanIp(box: P2pMatrixNatBox, newWanIp: string): void {
    this.#boxesByWanIp.set(newWanIp, box);
  }

  nextRand(): number {
    let x = this.#rngState | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.#rngState = x >>> 0;
    return (this.#rngState >>> 0) / 0x1_0000_0000;
  }

  schedule(delayMs: number, fn: () => void): void {
    if (delayMs <= 0) {
      queueMicrotask(fn);
      return;
    }
    const t = setTimeout(() => {
      this.#timers.delete(t);
      fn();
    }, delayMs);
    t.unref?.();
    this.#timers.add(t);
  }

  close(): void {
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
  }

  route(sender: P2pMatrixNatBox, pkt: RoutedPacket): void {
    this.maxRoutedDatagramBytes = Math.max(this.maxRoutedDatagramBytes, pkt.bytes.byteLength);

    // 1. Built-in STUN server with configurable per-server RTT (tests out-of-order STUN responses!)
    const stun = this.#stuns.get(`${pkt.dstIp}:${pkt.dstPort}`);
    if (stun) {
      const txId = decodeStunBindingRequest(pkt.bytes);
      if (!txId) return;
      const resp = Buffer.from(encodeStunBindingSuccessResponse(txId, pkt.srcIp, pkt.srcPort));
      this.schedule(stun.delayMs, () => {
        sender.receiveFromWan({
          srcIp: stun.ip,
          srcPort: stun.port,
          dstIp: pkt.srcIp,
          dstPort: pkt.srcPort,
          bytes: resp,
        });
      });
      return;
    }

    // Apply path MTU limit, packet loss, and jitter on data/punch packets
    const mtuCap = Math.min(
      sender.config.maxWanDatagramBytes ?? 65_535,
      this.#targetMtuCap(pkt.dstIp),
    );
    if (pkt.bytes.byteLength > mtuCap) {
      sender.droppedByMtuBlackhole += 1;
      return;
    }

    const lossRate = sender.config.lossRate ?? 0;
    if (lossRate > 0 && this.nextRand() < lossRate) {
      sender.droppedByLoss += 1;
      return;
    }
    const jitter = (sender.config.jitterMs ?? 0) > 0
      ? Math.floor(this.nextRand() * (sender.config.jitterMs ?? 0))
      : 0;

    // 2. Campus internal L3 RFC1918 routing
    if (sender.config.campusL3Domain && !pkt.dstIp.includes(":")) {
      const peerCampus = this.#boxesByCampusLan.get(`${sender.config.campusL3Domain}|${pkt.dstIp}`);
      if (peerCampus) {
        if (sender.config.apIsolation || peerCampus.config.apIsolation) {
          peerCampus.droppedByApIsolation += 1;
          return;
        }
        this.schedule(jitter, () => peerCampus.deliverDirectLan(pkt));
        return;
      }
    }

    // 3. Global Unicast IPv6 routing
    if (pkt.dstIp.includes(":")) {
      const dstV6 = this.#boxesByIpv6.get(pkt.dstIp.toLowerCase());
      if (!dstV6) return;
      this.schedule(jitter, () => dstV6.receiveFromIpv6Wan(pkt));
      return;
    }

    // 4. Public IPv4 WAN routing
    const dstWan = this.#boxesByWanIp.get(pkt.dstIp);
    if (!dstWan) return;
    if (dstWan === sender && sender.config.dropHairpin !== false) {
      sender.droppedByHairpin += 1;
      return;
    }
    this.schedule(jitter, () => dstWan.receiveFromWan(pkt));
  }

  #targetMtuCap(dstIp: string): number {
    if (dstIp.includes(":")) {
      return this.#boxesByIpv6.get(dstIp.toLowerCase())?.config.maxWanDatagramBytes ?? 65_535;
    }
    return this.#boxesByWanIp.get(dstIp)?.config.maxWanDatagramBytes ?? 65_535;
  }
}

class P2pMatrixNatBox {
  readonly fabric: P2pMatrixFabric;
  readonly config: MatrixBoxConfig;

  #wanIpv4: string;
  #baseWanPort: number;
  readonly #nat4Mappings = new Map<string, { wanIp: string; wanPort: number }>();
  readonly #reverseNat4 = new Map<string, string>();
  readonly #conntrack4Ips = new Set<string>();
  readonly #conntrack4Tuples = new Set<string>();
  readonly #spi6Tuples = new Set<string>();
  readonly #distinctTargets = new Set<string>();
  readonly #usedRandPorts = new Set<number>();
  #seqStep = 0;
  #deliverCb: ((msg: Buffer, rinfo: RemoteInfo) => void) | undefined;

  droppedByFirewall = 0;
  droppedByPort3478 = 0;
  droppedByIpv6Blackhole = 0;
  droppedBySaviDeprecatedIpv6 = 0;
  droppedByHairpin = 0;
  droppedByApIsolation = 0;
  droppedByMtuBlackhole = 0;
  droppedByLoss = 0;
  idsTripped = false;

  constructor(fabric: P2pMatrixFabric, config: MatrixBoxConfig) {
    this.fabric = fabric;
    this.config = config;
    this.#wanIpv4 = config.wanIpv4;
    this.#baseWanPort = config.baseWanPort;
  }

  onDeliver(cb: (msg: Buffer, rinfo: RemoteInfo) => void): void {
    this.#deliverCb = cb;
  }

  roamToNewNat(newWanIpv4: string, newBasePort: number): void {
    this.#nat4Mappings.clear();
    this.#reverseNat4.clear();
    this.#conntrack4Ips.clear();
    this.#conntrack4Tuples.clear();
    this.#wanIpv4 = newWanIpv4;
    this.#baseWanPort = newBasePort;
    this.#seqStep = 0;
    this.fabric.registerBoxWanIp(this, newWanIpv4);
  }

  buildInterfaces(): NodeJS.Dict<NetworkInterfaceInfo[]> {
    const en0: NetworkInterfaceInfo[] = [
      {
        address: this.config.lanIpv4,
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "aa:bb:cc:11:22:33",
        internal: false,
        cidr: `${this.config.lanIpv4}/24`,
      },
    ];
    const v6List = this.config.ipv6Addresses ?? (this.config.activeIpv6 ? [this.config.activeIpv6] : []);
    for (const v6 of v6List) {
      en0.push({
        address: v6,
        netmask: "ffff:ffff:ffff:ffff::",
        family: "IPv6",
        mac: "aa:bb:cc:11:22:33",
        internal: false,
        cidr: `${v6}/64`,
        scopeid: 0,
      });
    }
    const dict: NodeJS.Dict<NetworkInterfaceInfo[]> = { en0 };
    if (this.config.includeProxyTunIfaces !== false) {
      dict.utun5 = [
        {
          address: "198.18.0.1",
          netmask: "255.254.0.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "198.18.0.1/15",
        },
        {
          address: "fdfe:dcba:9876::1",
          netmask: "ffff:ffff:ffff:ffff::",
          family: "IPv6",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "fdfe:dcba:9876::1/64",
          scopeid: 0,
        },
        {
          address: "2001:2::1",
          netmask: "ffff:ffff:ffff::",
          family: "IPv6",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "2001:2::1/48",
          scopeid: 0,
        },
      ];
    }
    return dict;
  }

  sendOutbound(localPort: number, packet: Uint8Array, dstPort: number, dstAddress: string, srcIpv6Hint?: string): void {
    this.#distinctTargets.add(`${dstAddress}:${dstPort}`);
    if (this.#distinctTargets.size > (this.config.idsMaxDistinctTargets ?? 40)) {
      this.idsTripped = true;
    }
    if (this.idsTripped) return;

    if (this.config.blockUdp3478 && dstPort === 3478) {
      this.droppedByPort3478 += 1;
      return;
    }

    const cleanDst = dstAddress.trim().toLowerCase();
    const copy = Buffer.from(packet);

    if (cleanDst.includes(":")) {
      const allowedActiveV6 = this.config.activeIpv6?.toLowerCase();
      const chosenSrc6 = (srcIpv6Hint ?? allowedActiveV6 ?? this.config.ipv6Addresses?.[0])?.toLowerCase();
      if (!chosenSrc6 || this.config.blackholeIpv6) {
        this.droppedByIpv6Blackhole += 1;
        return;
      }
      if (allowedActiveV6 && chosenSrc6 !== allowedActiveV6) {
        this.droppedBySaviDeprecatedIpv6 += 1;
        return;
      }
      this.#spi6Tuples.add(`${chosenSrc6}|${localPort}|${cleanDst}|${dstPort}`);
      this.fabric.route(this, {
        srcIp: chosenSrc6,
        srcPort: localPort,
        dstIp: cleanDst,
        dstPort,
        bytes: copy,
      });
      return;
    }

    if (
      this.config.campusL3Domain &&
      (cleanDst.startsWith("10.") || cleanDst.startsWith("192.168.") || cleanDst.startsWith("172."))
    ) {
      this.#conntrack4Ips.add(cleanDst);
      this.#conntrack4Tuples.add(`${this.config.lanIpv4}:${localPort}|${cleanDst}:${dstPort}`);
      this.fabric.route(this, {
        srcIp: this.config.lanIpv4,
        srcPort: localPort,
        dstIp: cleanDst,
        dstPort,
        bytes: copy,
      });
      return;
    }

    const mapKey =
      this.config.mapping === "eim"
        ? `eim:${localPort}`
        : `edm:${localPort}->${cleanDst}:${dstPort}`;
    let mapped = this.#nat4Mappings.get(mapKey);
    if (!mapped) {
      mapped = this.#allocateMapping();
      this.#nat4Mappings.set(mapKey, mapped);
      this.#reverseNat4.set(`${mapped.wanIp}:${mapped.wanPort}`, mapKey);
    }
    this.#conntrack4Ips.add(cleanDst);
    this.#conntrack4Tuples.add(`${mapped.wanIp}:${mapped.wanPort}|${cleanDst}:${dstPort}`);
    this.fabric.route(this, {
      srcIp: mapped.wanIp,
      srcPort: mapped.wanPort,
      dstIp: cleanDst,
      dstPort,
      bytes: copy,
    });
  }

  #allocateMapping(): { wanIp: string; wanPort: number } {
    if (this.config.mapping === "eim") {
      return { wanIp: this.#wanIpv4, wanPort: this.#baseWanPort };
    }
    if (this.config.mapping === "edm_seq") {
      const delta = this.config.portDelta ?? 2;
      const port = this.#baseWanPort + this.#seqStep * delta;
      this.#seqStep += 1;
      return { wanIp: this.#wanIpv4, wanPort: port };
    }
    let port = 22_000 + Math.floor(this.fabric.nextRand() * 38_000);
    while (this.#usedRandPorts.has(port)) {
      port = 22_000 + ((port + 97) % 38_000);
    }
    this.#usedRandPorts.add(port);
    return { wanIp: this.#wanIpv4, wanPort: port };
  }

  deliverDirectLan(pkt: RoutedPacket): void {
    if (this.idsTripped) return;
    this.#deliverCb?.(pkt.bytes, {
      address: pkt.srcIp,
      family: "IPv4",
      port: pkt.srcPort,
      size: pkt.bytes.byteLength,
    });
  }

  receiveFromIpv6Wan(pkt: RoutedPacket): void {
    if (this.idsTripped || this.config.blackholeIpv6) {
      this.droppedByIpv6Blackhole += 1;
      return;
    }
    const spiKey = `${pkt.dstIp.toLowerCase()}|${pkt.dstPort}|${pkt.srcIp.toLowerCase()}|${pkt.srcPort}`;
    if (!this.#spi6Tuples.has(spiKey)) {
      this.droppedByFirewall += 1;
      return;
    }
    this.#deliverCb?.(pkt.bytes, {
      address: pkt.srcIp,
      family: "IPv6",
      port: pkt.srcPort,
      size: pkt.bytes.byteLength,
    });
  }

  receiveFromWan(pkt: RoutedPacket): void {
    if (this.idsTripped) return;
    const revKey = `${pkt.dstIp}:${pkt.dstPort}`;
    if (!this.#reverseNat4.has(revKey)) {
      this.droppedByFirewall += 1;
      return;
    }
    if (this.config.filtering === "adf" && !this.#conntrack4Ips.has(pkt.srcIp)) {
      this.droppedByFirewall += 1;
      return;
    }
    if (
      this.config.filtering === "apdf" &&
      !this.#conntrack4Tuples.has(`${pkt.dstIp}:${pkt.dstPort}|${pkt.srcIp}:${pkt.srcPort}`)
    ) {
      this.droppedByFirewall += 1;
      return;
    }
    this.#deliverCb?.(pkt.bytes, {
      address: pkt.srcIp,
      family: "IPv4",
      port: pkt.srcPort,
      size: pkt.bytes.byteLength,
    });
  }
}

/**
 * Virtual Mobile Session P2P Peer implementing the exact mobile protocol stack:
 * - Dual-stack candidate gathering + chronological `sendOrder` STUN classification (`portDelta`);
 * - Bounded linear `easy_sym` port prediction (`<= 16` ports) & `prflx` 0.5-RTT lock-on;
 * - Same-session trickle `preserveActivePeer` invariant (never wipes `verifiedPeer` on trickle updates);
 * - `ORBU kind=8` AES-256-GCM + `KcpSession` (locked 1164B MTU) + independent `HS1..HS3` E2EE `E2eChannel`.
 */
class VirtualMobileSessionP2pPeer {
  readonly box: P2pMatrixNatBox;
  readonly deviceId: string;
  readonly hostId: string;
  readonly psk: Buffer;
  localPort4 = 52_100;
  readonly localPort6 = 52_106;

  readonly #pendingStun = new Map<string, { serverKey: string; sendOrder: number }>();
  readonly #srflx: Array<{ serverKey: string; address: string; port: number; sendOrder: number }> = [];
  #stunSeq = 0;

  natKind: RemoteDesktopNatKind = "unknown";
  portDelta: number | undefined;
  verifiedPeer: { address: string; port: number } | undefined;

  #offer: (RemoteDesktopUdpOffer & { conv: number }) | undefined;
  #kcp: KcpSession | undefined;
  #tickTimer: ReturnType<typeof setInterval> | undefined;
  readonly #decoder = new LengthPrefixedFrameDecoder();
  readonly #reassembler = new EnvelopeReassembler();
  #handshake: DeviceHandshake | undefined;
  channel: E2eChannel | undefined;
  readonly receivedMessages: Array<Record<string, unknown>> = [];

  constructor(params: {
    box: P2pMatrixNatBox;
    deviceId: string;
    hostId: string;
    psk: Buffer;
  }) {
    this.box = params.box;
    this.deviceId = params.deviceId;
    this.hostId = params.hostId;
    this.psk = params.psk;
    this.box.onDeliver((msg, rinfo) => this.#onPacket(msg, rinfo));
  }

  async gatherCandidates(
    tier0Stuns: ReadonlyArray<{ host: string; port: number }>,
    tier1RelayStuns: ReadonlyArray<{ host: string; port: number }> = [],
  ): Promise<RemoteDesktopUdpCandidate[]> {
    const local = discoverLocalUdpCandidates(this.localPort4, {
      ipv6Port: this.localPort6,
      interfaces: this.box.buildInterfaces(),
    });
    for (const s of tier0Stuns) {
      this.#sendStun(s, "t0");
    }
    await new Promise((r) => setTimeout(r, 55));
    if (this.#srflx.filter((x) => x.serverKey.startsWith("t0|")).length < 2 && tier1RelayStuns.length > 0) {
      for (const s of tier1RelayStuns) {
        this.#sendStun(s, "t1");
      }
      await new Promise((r) => setTimeout(r, 55));
    }

    const ordered = [...this.#srflx].sort((a, b) => a.sendOrder - b.sendOrder);
    const t0 = ordered.filter((x) => x.serverKey.startsWith("t0|"));
    const pool = t0.length >= 2 ? t0 : ordered;
    const cls = classifyDualStunSamples(pool);
    this.natKind = cls.natKind;
    this.portDelta = cls.portDelta;

    const merged = [...local];
    const seen = new Set(merged.map((c) => `${c.family}|${c.address}|${c.port}`));
    for (const s of ordered) {
      const k = `ipv4|${s.address}|${s.port}`;
      if (!seen.has(k)) {
        seen.add(k);
        merged.push({ address: s.address, port: s.port, family: "ipv4" });
      }
    }
    return merged.slice(0, 16);
  }

  #sendStun(srv: { host: string; port: number }, tier: string): void {
    const txId = randomBytes(12);
    this.#stunSeq += 1;
    this.#pendingStun.set(txId.toString("hex"), {
      serverKey: `${tier}|${srv.host}:${srv.port}`,
      sendOrder: this.#stunSeq,
    });
    this.box.sendOutbound(this.localPort4, encodeStunBindingRequest(txId), srv.port, srv.host);
  }

  applyOfferAndPunch(offer: RemoteDesktopUdpOffer & { conv: number }): void {
    const isNewConv = !this.#offer || this.#offer.conv !== offer.conv;
    this.#offer = offer;
    if (isNewConv) {
      this.verifiedPeer = undefined;
      this.#kcp = new KcpSession({
        conv: offer.conv,
        onOutput: (compound) => {
          if (!this.verifiedPeer || !this.#offer) return;
          const pkt = encodeUdpKcpDatagram(this.#offer.sessionKey, compound);
          const srcPort = this.verifiedPeer.address.includes(":") ? this.localPort6 : this.localPort4;
          this.box.sendOutbound(srcPort, pkt, this.verifiedPeer.port, this.verifiedPeer.address);
        },
      });
      if (this.#tickTimer) clearInterval(this.#tickTimer);
      this.#tickTimer = setInterval(() => {
        this.#kcp?.flush(Date.now());
      }, 10);
      this.#tickTimer.unref?.();
    }
    this.punchCandidates(offer.candidates, offer.natKind, offer.portDelta);
  }

  punchCandidates(
    candidates: ReadonlyArray<RemoteDesktopUdpCandidate>,
    remoteNatKind?: string,
    remotePortDelta?: number,
  ): void {
    const offer = this.#offer;
    if (!offer) return;
    const targets: Array<{ address: string; port: number; family: "ipv4" | "ipv6" }> = [
      ...candidates.map((c) => ({ address: c.address, port: c.port, family: c.family })),
    ];
    if (
      remoteNatKind === "easy_sym" &&
      remotePortDelta !== undefined &&
      remotePortDelta !== 0 &&
      Math.abs(remotePortDelta) <= 64 &&
      this.natKind !== "hard_sym"
    ) {
      const publicBase = [...candidates]
        .reverse()
        .find((c) => c.family === "ipv4" && !c.address.startsWith("10.") && !c.address.startsWith("192.168.") && !c.address.startsWith("172."));
      const base = publicBase ?? [...candidates].reverse().find((c) => c.family === "ipv4");
      if (base) {
        const offsets = [1, 2, 3, 4, 5, 6, 7, 8, -1, -2, 9, 10, 11, 12, -3, -4];
        for (const k of offsets) {
          const p = base.port + remotePortDelta * k;
          if (p >= 1024 && p <= 65_535) {
            targets.push({ address: base.address, port: p, family: "ipv4" });
          }
        }
      }
    }
    for (let wave = 0; wave < 2; wave += 1) {
      this.box.fabric.schedule(wave * 18, () => {
        if (!this.#offer) return;
        for (const t of targets) {
          const ping = encodeUdpHandshakePing(this.#offer.sessionKey, this.#offer.token, wave + 1);
          const srcPort = t.family === "ipv6" ? this.localPort6 : this.localPort4;
          this.box.sendOutbound(srcPort, ping, t.port, t.address);
        }
      });
    }
  }

  roamNetwork(newWanIpv4: string, newWanPort: number, newLocalPort = this.localPort4 + 101): void {
    this.localPort4 = newLocalPort;
    this.box.roamToNewNat(newWanIpv4, newWanPort);
    if (this.#offer && this.verifiedPeer && !this.verifiedPeer.address.includes(":")) {
      const ping = encodeUdpHandshakePing(this.#offer.sessionKey, this.#offer.token, 777);
      this.box.sendOutbound(this.localPort4, ping, this.verifiedPeer.port, this.verifiedPeer.address);
    }
  }

  sendJsonOverP2p(payload: Record<string, unknown>, channel: "ctl" | "msg" = "ctl"): void {
    if (!this.channel || !this.#kcp) {
      throw new Error("P2P E2E channel not established");
    }
    const env = this.channel.seal(
      {
        k: "data",
        room: this.hostId,
        from: this.deviceId,
        to: this.hostId,
        ch: channel,
        n: this.channel.nextSequence(channel),
      },
      Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }), "utf8"),
    );
    for (const piece of fragmentEnvelope(env)) {
      const wire = JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: piece });
      this.#kcp.send(encodeLengthPrefixedFrame(wire), Date.now());
    }
    this.#kcp.flush(Date.now());
  }

  close(): void {
    if (this.#tickTimer) {
      clearInterval(this.#tickTimer);
      this.#tickTimer = undefined;
    }
    this.#offer = undefined;
    this.#kcp = undefined;
  }

  #startKcpHandshakeIfNeeded(): void {
    if (this.#handshake || !this.#kcp) return;
    this.#handshake = new DeviceHandshake(this.psk);
    const hs1 = buildHandshakeEnvelope({
      room: this.hostId,
      from: this.deviceId,
      to: this.hostId,
      body: this.#handshake.start(),
    });
    const wire = JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: hs1 });
    this.#kcp.send(encodeLengthPrefixedFrame(wire), Date.now());
    this.#kcp.flush(Date.now());
  }

  #onPacket(msg: Buffer, rinfo: RemoteInfo): void {
    if (isStunPacket(msg)) {
      const parsed = decodeStunBindingResponse(msg);
      if (!parsed) return;
      const txHex = Buffer.from(parsed.transactionId).toString("hex");
      const meta = this.#pendingStun.get(txHex);
      if (!meta) return;
      this.#pendingStun.delete(txHex);
      this.#srflx.push({
        serverKey: meta.serverKey,
        address: parsed.address,
        port: parsed.port,
        sendOrder: meta.sendOrder,
      });
      return;
    }

    const offer = this.#offer;
    if (!offer) return;

    try {
      const pong = decodeUdpHandshakePong(msg, offer.sessionKey, offer.token);
      const wasUnverified = !this.verifiedPeer;
      this.verifiedPeer = { address: rinfo.address, port: rinfo.port };
      if (wasUnverified || pong.clientSeq === 0) {
        const srcPort = rinfo.address.includes(":") ? this.localPort6 : this.localPort4;
        const confirmPing = encodeUdpHandshakePing(offer.sessionKey, offer.token, 88);
        this.box.sendOutbound(srcPort, confirmPing, rinfo.port, rinfo.address);
      }
      this.#startKcpHandshakeIfNeeded();
      return;
    } catch {
      // Try KCP datagram
    }

    try {
      const compound = decodeUdpKcpDatagram(msg, offer.sessionKey);
      this.verifiedPeer ??= { address: rinfo.address, port: rinfo.port };
      const kcp = this.#kcp;
      if (!kcp) return;
      const now = Date.now();
      if (!kcp.input(compound, now)) return;
      const ordered = kcp.recv();
      const frames = ordered ? this.#decoder.push(ordered) : [];
      kcp.flush(now);
      for (const raw of frames) {
        const parsed = JSON.parse(raw) as { type?: string; envelope?: EnvelopeV2 };
        if (parsed.type !== "v2.frame" || !parsed.envelope) continue;
        const full = this.#reassembler.accept(parsed.envelope);
        if (!full) continue;
        if (full.hdr.k === "hs" && this.#handshake && !this.channel) {
          const hs2 = readHandshakeEnvelope(full);
          if (hs2.type === "hs2") {
            const hs3 = this.#handshake.accept(hs2);
            this.channel = new E2eChannel({ keys: this.#handshake.keys, role: "device" });
            const hs3Env = buildHandshakeEnvelope({
              room: this.hostId,
              from: this.deviceId,
              to: this.hostId,
              body: hs3,
            });
            const wire = JSON.stringify({
              type: "v2.frame",
              protocolVersion: PROTOCOL_VERSION,
              envelope: hs3Env,
            });
            kcp.send(encodeLengthPrefixedFrame(wire), Date.now());
            kcp.flush(Date.now());
          }
        } else if (full.hdr.k === "data" && this.channel) {
          const opened = this.channel.open(full);
          if (opened) {
            this.receivedMessages.push(
              JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>,
            );
          }
        }
      }
    } catch {
      // ignore unauthenticated packet
    }
  }
}

async function runVirtualSessionP2pScenario(params: {
  fabric: P2pMatrixFabric;
  hostBox: P2pMatrixNatBox;
  mobileBox: P2pMatrixNatBox;
  hostStuns: ReadonlyArray<{ host: string; port: number }>;
  mobileTier0Stuns: ReadonlyArray<{ host: string; port: number }>;
  mobileTier1Stuns?: ReadonlyArray<{ host: string; port: number }>;
  hostActiveIpv6Hint?: string;
  sendCandidatesBeforeOpen?: boolean;
}) {
  const hostId = "host-matrix-1";
  const deviceId = "phone-matrix-1";
  const psk = randomBytes(32);

  let hostP2pSink: PathSink | undefined;
  let hostP2pChannel: E2eChannel | undefined;
  let hostHs: HostHandshake | undefined;
  const hostReassembler = new EnvelopeReassembler();
  const hostInbox: Array<Record<string, unknown>> = [];
  const hostToMobileSignaling: Array<Record<string, unknown>> = [];

  const mobile = new VirtualMobileSessionP2pPeer({
    box: params.mobileBox,
    deviceId,
    hostId,
    psk,
  });

  const manager = new SessionP2pManager({
    udpOptions: {
      bindAddress: "127.0.0.1",
      enableIpv6: Boolean(params.hostBox.config.ipv6Addresses?.length || params.hostBox.config.activeIpv6),
      ...(params.hostActiveIpv6Hint ? { bindAddress6: "::1" } : {}),
      interfaces: params.hostBox.buildInterfaces(),
      stunServers: [...params.hostStuns],
      stunTimeoutMs: 65,
      natPmpGateway: false,
      registerVirtualReceiver: (deliver) => {
        params.hostBox.onDeliver(deliver);
      },
      sendHook: (sock: DgramSocket, pkt, dstPort, dstAddr) => {
        const addrInfo = sock.address();
        const localPort = typeof addrInfo === "object" && addrInfo ? addrInfo.port : 45_000;
        params.hostBox.sendOutbound(localPort, pkt, dstPort, dstAddr, params.hostActiveIpv6Hint);
      },
    },
    resolveDevice: (did) => (did === deviceId ? { deviceId } : undefined),
    sendSignaling: (_did, msg) => {
      const raw = msg as unknown as Record<string, unknown>;
      hostToMobileSignaling.push(raw);
      if (raw.type === "host.p2p.offer") {
        mobile.applyOfferAndPunch(raw as unknown as RemoteDesktopUdpOffer & { conv: number });
      } else if (raw.type === "host.p2p.candidates") {
        mobile.punchCandidates(
          raw.candidates as RemoteDesktopUdpCandidate[],
          raw.natKind as string | undefined,
          raw.portDelta as number | undefined,
        );
      }
    },
    onEnvelope: (_did, env, sink) => {
      const full = hostReassembler.accept(env);
      if (!full) return;
      if (full.hdr.k === "hs") {
        const hsMsg = readHandshakeEnvelope(full);
        if (hsMsg.type === "hs1") {
          hostHs = new HostHandshake(psk);
          const hs2 = hostHs.acceptHello(hsMsg);
          sink(
            buildHandshakeEnvelope({
              room: hostId,
              from: hostId,
              to: deviceId,
              body: hs2,
            }),
          );
        } else if (hsMsg.type === "hs3" && hostHs) {
          hostHs.confirm(hsMsg);
          hostP2pChannel = new E2eChannel({ keys: hostHs.keys, role: "host" });
          hostP2pSink = sink;
        }
        return;
      }
      if (full.hdr.k === "data" && hostP2pChannel) {
        const opened = hostP2pChannel.open(full);
        if (opened) {
          hostInbox.push(JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>);
        }
      }
    },
    onDeviceOffline: () => {
      hostP2pSink = undefined;
    },
  });

  const mobileCands = await mobile.gatherCandidates(
    params.mobileTier0Stuns,
    params.mobileTier1Stuns ?? [],
  );
  const sessionId = `orbis-p2p:matrix-${randomBytes(6).toString("hex")}`;

  if (params.sendCandidatesBeforeOpen) {
    manager.handleCandidates(deviceId, {
      type: "host.p2p.candidates",
      sessionId,
      candidates: mobileCands,
      ...(mobile.natKind !== "unknown" ? { natKind: mobile.natKind } : {}),
      ...(mobile.portDelta !== undefined ? { portDelta: mobile.portDelta } : {}),
    });
    await manager.handleOpen(deviceId, {
      type: "host.p2p.open",
      requestId: "req-matrix-open",
      sessionId,
      candidates: mobileCands.filter((c) => c.address.startsWith("10.") || c.address.startsWith("192.168.")),
    });
  } else {
    await manager.handleOpen(deviceId, {
      type: "host.p2p.open",
      requestId: "req-matrix-open",
      sessionId,
      candidates: mobileCands,
      ...(mobile.natKind !== "unknown" ? { natKind: mobile.natKind } : {}),
      ...(mobile.portDelta !== undefined ? { portDelta: mobile.portDelta } : {}),
    });
  }

  return {
    hostId,
    deviceId,
    sessionId,
    manager,
    mobile,
    hostInbox,
    hostToMobileSignaling,
    isEstablished: () => Boolean(hostP2pChannel && hostP2pSink && mobile.channel),
    sendHostJsonOverP2p: (payload: Record<string, unknown>, ch: "ctl" | "msg" = "msg") => {
      if (!hostP2pChannel || !hostP2pSink) throw new Error("Host P2P channel not established");
      const sealed = hostP2pChannel.seal(
        {
          k: "data",
          room: hostId,
          from: hostId,
          to: deviceId,
          ch,
          n: hostP2pChannel.nextSequence(ch),
        },
        Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }), "utf8"),
      );
      for (const piece of fragmentEnvelope(sealed)) {
        hostP2pSink(piece);
      }
    },
    cleanup: () => {
      mobile.close();
      manager.closeAll();
    },
  };
}

describe("Standardized P2P Multi-Network Environment Regression Matrix", () => {
  const tempDirs: string[] = [];
  const relays: RelayServer[] = [];
  const hosts: HostService[] = [];
  const wsList: WebSocket[] = [];
  const udpList: DgramSocket[] = [];
  const fabrics: P2pMatrixFabric[] = [];

  afterEach(async () => {
    for (const f of fabrics.splice(0)) f.close();
    for (const u of udpList.splice(0)) {
      u.removeAllListeners();
      try {
        u.close();
      } catch {
        // ignore
      }
    }
    for (const w of wsList.splice(0)) {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }
    for (const h of hosts.splice(0)) {
      await h.stop().catch(() => undefined);
    }
    for (const r of relays.splice(0)) {
      await r.close().catch(() => undefined);
    }
    for (const d of tempDirs.splice(0)) {
      await rm(d, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("1. Cone NAT (NAT3 APDF <-> NAT3 APDF) simultaneous hole punching + 256 KiB multi-piece E2EE KCP stream", async () => {
    const fabric = new P2pMatrixFabric();
    fabrics.push(fabric);
    const stuns = [
      fabric.registerStun("111.13.100.1", 3478),
      fabric.registerStun("120.92.100.2", 3478),
    ];
    const hostBox = fabric.createBox({
      name: "home-broadband-nat3",
      lanIpv4: "192.168.1.20",
      wanIpv4: "221.218.44.10",
      baseWanPort: 38_100,
      mapping: "eim",
      filtering: "apdf",
    });
    const mobileBox = fabric.createBox({
      name: "5g-cgnat-nat3",
      lanIpv4: "10.68.14.9",
      wanIpv4: "117.136.0.88",
      baseWanPort: 49_200,
      mapping: "eim",
      filtering: "apdf",
    });

    const ctx = await runVirtualSessionP2pScenario({
      fabric,
      hostBox,
      mobileBox,
      hostStuns: stuns,
      mobileTier0Stuns: stuns,
    });
    try {
      await vi.waitFor(() => expect(ctx.isEstablished()).toBe(true), { timeout: 2_500 });
      expect(mobileBox.idsTripped).toBe(false);
      expect(hostBox.idsTripped).toBe(false);

      const largeBlob = randomBytes(192 * 1024).toString("base64");
      ctx.sendHostJsonOverP2p({ type: "matrix.large_sync", blob: largeBlob });
      ctx.mobile.sendJsonOverP2p({ type: "matrix.client_ack", ok: true });

      await vi.waitFor(
        () => expect(ctx.mobile.receivedMessages.some((m) => m.type === "matrix.large_sync")).toBe(true),
        { timeout: 3_000 },
      );
      await vi.waitFor(
        () => expect(ctx.hostInbox.some((m) => m.type === "matrix.client_ack")).toBe(true),
        { timeout: 2_000 },
      );
      const delivered = ctx.mobile.receivedMessages.find((m) => m.type === "matrix.large_sync")!;
      expect(delivered.blob).toBe(largeBlob);
    } finally {
      ctx.cleanup();
    }
  });

  it("2. NAT3 (APDF) <-> Sequential Easy Symmetric (NAT4, Δ=+2) with Out-of-Order STUN RTT responses preserves +Δ sign & punches <= 16 ports", async () => {
    const fabric = new P2pMatrixFabric();
    fabrics.push(fabric);
    const stuns = [
      fabric.registerStun("47.100.88.9", 34780, 45),
      fabric.registerStun("47.100.88.9", 34781, 5),
    ];
    const hostBox = fabric.createBox({
      name: "easy-sym-host-nat4",
      lanIpv4: "192.168.31.50",
      wanIpv4: "58.247.12.66",
      baseWanPort: 41_000,
      portDelta: 2,
      mapping: "edm_seq",
      filtering: "apdf",
      idsMaxDistinctTargets: 28,
    });
    const mobileBox = fabric.createBox({
      name: "cone-mobile-nat3",
      lanIpv4: "10.19.4.7",
      wanIpv4: "223.104.6.15",
      baseWanPort: 53_110,
      mapping: "eim",
      filtering: "apdf",
      idsMaxDistinctTargets: 28,
    });

    const ctx = await runVirtualSessionP2pScenario({
      fabric,
      hostBox,
      mobileBox,
      hostStuns: stuns,
      mobileTier0Stuns: stuns,
    });
    try {
      await vi.waitFor(() => expect(ctx.isEstablished()).toBe(true), { timeout: 3_000 });
      const hostSignals = ctx.hostToMobileSignaling.filter(
        (m) => m.type === "host.p2p.offer" || m.type === "host.p2p.candidates",
      );
      expect(hostSignals.some((m) => m.natKind === "easy_sym" && m.portDelta === 2)).toBe(true);
      expect(hostSignals.some((m) => m.portDelta === -2)).toBe(false);
      expect(hostBox.idsTripped).toBe(false);
      expect(mobileBox.idsTripped).toBe(false);

      ctx.mobile.sendJsonOverP2p({ type: "matrix.easy_sym_verified", delta: 2 });
      await vi.waitFor(() =>
        expect(ctx.hostInbox.some((m) => m.type === "matrix.easy_sym_verified")).toBe(true),
      );
    } finally {
      ctx.cleanup();
    }
  });

  it("3. Campus CERNET Double Hard-Symmetric IPv4 CGNAT + CERNET2/5G Global IPv6 SPI Firewall rescue with deprecated SLAAC SAVI filtering", async () => {
    const fabric = new P2pMatrixFabric();
    fabrics.push(fabric);
    const stuns = [
      fabric.registerStun("111.13.100.1", 3478),
      fabric.registerStun("120.92.100.2", 3478),
    ];
    const activeHostV6 = "240c:c983:5:174:59d2:3e04:123b:2ca0";
    const hostIpv6List = [
      "240c:c983:5:174:143e:f775:e6ee:886e",
      "240c:c983:5:174:1111:2222:3333:4444",
      "240c:c983:5:174:5555:6666:7777:8888",
      "240c:c983:5:174:9999:aaaa:bbbb:cccc",
      activeHostV6,
    ];
    const hostBox = fabric.createBox({
      name: "cernet-campus-host",
      lanIpv4: "10.128.44.19",
      wanIpv4: "202.112.50.9",
      baseWanPort: 25_000,
      mapping: "edm_rand",
      filtering: "apdf",
      ipv6Addresses: hostIpv6List,
      activeIpv6: activeHostV6,
    });
    const mobileActiveV6 = "2409:8900:1b20:4455::99";
    const mobileBox = fabric.createBox({
      name: "china-mobile-5g-dualstack",
      lanIpv4: "10.77.12.8",
      wanIpv4: "223.104.99.21",
      baseWanPort: 31_000,
      mapping: "edm_rand",
      filtering: "apdf",
      ipv6Addresses: [mobileActiveV6],
      activeIpv6: mobileActiveV6,
    });

    const discoveredHostCands = discoverLocalUdpCandidates(44_000, {
      ipv6Port: 44_006,
      interfaces: hostBox.buildInterfaces(),
    });
    const discoveredV6 = discoveredHostCands.filter((c) => c.family === "ipv6").map((c) => c.address);
    expect(discoveredV6).toContain(activeHostV6);

    const ctx = await runVirtualSessionP2pScenario({
      fabric,
      hostBox,
      mobileBox,
      hostStuns: stuns,
      mobileTier0Stuns: stuns,
      hostActiveIpv6Hint: activeHostV6,
    });
    try {
      await vi.waitFor(() => expect(ctx.isEstablished()).toBe(true), { timeout: 2_500 });
      expect(ctx.mobile.verifiedPeer?.address).toBe(activeHostV6);
      ctx.sendHostJsonOverP2p({ type: "matrix.ipv6_rescue_ok" });
      await vi.waitFor(() =>
        expect(ctx.mobile.receivedMessages.some((m) => m.type === "matrix.ipv6_rescue_ok")).toBe(true),
      );
    } finally {
      ctx.cleanup();
    }
  });

  it("4. Broken Campus IPv6 Half-Blackhole + Blocked UDP 3478 -> automatic Orbis Relay Dual-Port STUN (34780/34781) IPv4 failover", async () => {
    const fabric = new P2pMatrixFabric();
    fabrics.push(fabric);
    const blocked3478Stuns = [
      fabric.registerStun("111.13.100.1", 3478),
      fabric.registerStun("120.92.100.2", 3478),
    ];
    const relayCustomStuns = [
      fabric.registerStun("154.12.85.97", 34780),
      fabric.registerStun("154.12.85.97", 34781),
    ];
    const hostBox = fabric.createBox({
      name: "campus-3478-blocked-ipv6-blackhole",
      lanIpv4: "10.21.8.15",
      wanIpv4: "210.28.132.11",
      baseWanPort: 46_500,
      mapping: "eim",
      filtering: "apdf",
      ipv6Addresses: ["2001:da8:8000:1::55"],
      activeIpv6: "2001:da8:8000:1::55",
      blackholeIpv6: true,
      blockUdp3478: true,
    });
    const mobileBox = fabric.createBox({
      name: "mobile-wifi-nat3",
      lanIpv4: "192.168.50.8",
      wanIpv4: "180.109.22.41",
      baseWanPort: 54_800,
      mapping: "eim",
      filtering: "apdf",
      ipv6Addresses: ["240e:390:1200::88"],
      activeIpv6: "240e:390:1200::88",
    });

    const ctx = await runVirtualSessionP2pScenario({
      fabric,
      hostBox,
      mobileBox,
      hostStuns: [...blocked3478Stuns, ...relayCustomStuns],
      mobileTier0Stuns: blocked3478Stuns,
      mobileTier1Stuns: relayCustomStuns,
    });
    try {
      await vi.waitFor(() => expect(ctx.isEstablished()).toBe(true), { timeout: 3_000 });
      expect(hostBox.droppedByPort3478).toBeGreaterThan(0);
      expect(hostBox.droppedByIpv6Blackhole).toBeGreaterThan(0);
      expect(ctx.mobile.verifiedPeer?.address).toBe("210.28.132.11");
    } finally {
      ctx.cleanup();
    }
  });

  it("5. Clash / Mihomo / Sing-box / Shadowrocket Fake-IP & Fake-IPv6 TUN filtering + Pre-open trickle host.p2p.candidates race", async () => {
    expect(isBogusOrFakeGlobalIpv6("2001:2::1234")).toBe(true);
    expect(isBogusOrFakeGlobalIpv6("2001:0002:0000:0001::1")).toBe(true);
    expect(isBogusOrFakeGlobalIpv6("2001:db8:1::1")).toBe(true);
    expect(isBogusOrFakeGlobalIpv6("2001:0:4136:e378::1")).toBe(true);
    expect(isBogusOrFakeGlobalIpv6("2002:c0a8:101::1")).toBe(true);
    expect(isBogusOrFakeGlobalIpv6("64:ff9b::8.8.8.8")).toBe(true);
    expect(isBogusOrFakeGlobalIpv6("240c:c983:5:174:59d2:3e04:123b:2ca0")).toBe(false);
    expect(isBogusOrFakeGlobalIpv6("2409:8900:1b20::1")).toBe(false);
    expect(classifyUdpCandidateIpv6("2001:2::88", "utun5").usable).toBe(false);
    expect(isProxyTunInterfaceName("utun5", "fdfe:dcba:9876::1")).toBe(true);

    const fabric = new P2pMatrixFabric();
    fabrics.push(fabric);
    const stuns = [
      fabric.registerStun("154.12.85.97", 34780),
      fabric.registerStun("154.12.85.97", 34781),
    ];
    const hostBox = fabric.createBox({
      name: "clash-verge-utun5-host",
      lanIpv4: "192.168.1.106",
      wanIpv4: "114.242.19.77",
      baseWanPort: 43_900,
      mapping: "eim",
      filtering: "apdf",
      includeProxyTunIfaces: true,
    });
    const mobileBox = fabric.createBox({
      name: "shadowrocket-utun-mobile",
      lanIpv4: "10.0.0.18",
      wanIpv4: "223.72.41.90",
      baseWanPort: 56_400,
      mapping: "eim",
      filtering: "apdf",
      includeProxyTunIfaces: true,
    });

    const cands = discoverLocalUdpCandidates(43_900, {
      ipv6Port: 43_906,
      interfaces: hostBox.buildInterfaces(),
    });
    expect(
      cands.some(
        (c) =>
          c.address.startsWith("198.18.") ||
          c.address.startsWith("fdfe:") ||
          c.address.startsWith("2001:2:"),
      ),
    ).toBe(false);

    const ctx = await runVirtualSessionP2pScenario({
      fabric,
      hostBox,
      mobileBox,
      hostStuns: stuns,
      mobileTier0Stuns: stuns,
      sendCandidatesBeforeOpen: true,
    });
    try {
      await vi.waitFor(() => expect(ctx.isEstablished()).toBe(true), { timeout: 2_500 });
    } finally {
      ctx.cleanup();
    }
  });

  it("6. Same-Campus L3 Direct Routing vs. AP Client Isolation + Broken Hairpin NAT fallback", async () => {
    const fabricA = new P2pMatrixFabric();
    fabrics.push(fabricA);
    const stunsA = [
      fabricA.registerStun("154.12.85.97", 34780),
      fabricA.registerStun("154.12.85.97", 34781),
    ];
    const labHost = fabricA.createBox({
      name: "campus-lab-wired",
      lanIpv4: "10.12.40.10",
      wanIpv4: "202.112.80.1",
      baseWanPort: 30_000,
      mapping: "edm_rand",
      filtering: "apdf",
      campusL3Domain: "tsinghua-campus",
      dropHairpin: true,
    });
    const dormPhone = fabricA.createBox({
      name: "campus-dorm-wifi",
      lanIpv4: "10.28.99.23",
      wanIpv4: "202.112.80.1",
      baseWanPort: 39_000,
      mapping: "edm_rand",
      filtering: "apdf",
      campusL3Domain: "tsinghua-campus",
      dropHairpin: true,
    });

    const ctxA = await runVirtualSessionP2pScenario({
      fabric: fabricA,
      hostBox: labHost,
      mobileBox: dormPhone,
      hostStuns: stunsA,
      mobileTier0Stuns: stunsA,
    });
    try {
      await vi.waitFor(() => expect(ctxA.isEstablished()).toBe(true), { timeout: 2_500 });
      expect(ctxA.mobile.verifiedPeer?.address).toBe("10.12.40.10");
    } finally {
      ctxA.cleanup();
    }

    const fabricB = new P2pMatrixFabric();
    fabrics.push(fabricB);
    const stunsB = [
      fabricB.registerStun("154.12.85.97", 34780),
      fabricB.registerStun("154.12.85.97", 34781),
    ];
    const isolatedHost = fabricB.createBox({
      name: "ap-isolated-host",
      lanIpv4: "10.12.40.11",
      wanIpv4: "202.112.80.1",
      baseWanPort: 30_100,
      mapping: "edm_rand",
      filtering: "apdf",
      campusL3Domain: "tsinghua-campus",
      apIsolation: true,
      dropHairpin: true,
      activeIpv6: "240c:c983:5:174::101",
    });
    const isolatedPhone = fabricB.createBox({
      name: "ap-isolated-phone",
      lanIpv4: "10.28.99.24",
      wanIpv4: "202.112.80.1",
      baseWanPort: 39_100,
      mapping: "edm_rand",
      filtering: "apdf",
      campusL3Domain: "tsinghua-campus",
      apIsolation: true,
      dropHairpin: true,
      activeIpv6: "240c:c983:5:199::202",
    });

    const ctxB = await runVirtualSessionP2pScenario({
      fabric: fabricB,
      hostBox: isolatedHost,
      mobileBox: isolatedPhone,
      hostStuns: stunsB,
      mobileTier0Stuns: stunsB,
      hostActiveIpv6Hint: "240c:c983:5:174::101",
    });
    try {
      await vi.waitFor(() => expect(ctxB.isEstablished()).toBe(true), { timeout: 2_500 });
      expect(isolatedHost.droppedByApIsolation + isolatedPhone.droppedByApIsolation).toBeGreaterThan(0);
      expect(ctxB.mobile.verifiedPeer?.address).toBe("240c:c983:5:174::101");
    } finally {
      ctxB.cleanup();
    }
  });

  it("7. Strict 1200B PPPoE/GRE/TUN MTU Ceiling (0 >1200B drops) + Multi-NIC p0-authoritative STUN & 16-candidate WAN srflx reachability", async () => {
    // Part A: Strict 1200B WAN path ceiling drops any UDP payload > 1200B; verify 256 KiB KCP sync passes with 0 MTU drops!
    const fabric = new P2pMatrixFabric();
    fabrics.push(fabric);
    const stuns = [
      fabric.registerStun("154.12.85.97", 34780),
      fabric.registerStun("154.12.85.97", 34781),
    ];
    const hostBox = fabric.createBox({
      name: "pppoe-1200b-strict-host",
      lanIpv4: "192.168.1.33",
      wanIpv4: "61.148.90.12",
      baseWanPort: 44_100,
      mapping: "eim",
      filtering: "apdf",
      maxWanDatagramBytes: 1200,
    });
    const mobileBox = fabric.createBox({
      name: "gre-1200b-strict-mobile",
      lanIpv4: "10.33.7.8",
      wanIpv4: "117.136.44.9",
      baseWanPort: 55_200,
      mapping: "eim",
      filtering: "apdf",
      maxWanDatagramBytes: 1200,
    });

    const ctx = await runVirtualSessionP2pScenario({
      fabric,
      hostBox,
      mobileBox,
      hostStuns: stuns,
      mobileTier0Stuns: stuns,
    });
    try {
      await vi.waitFor(() => expect(ctx.isEstablished()).toBe(true), { timeout: 2_500 });
      const blob256k = randomBytes(192 * 1024).toString("base64");
      ctx.sendHostJsonOverP2p({ type: "matrix.strict_1200b_sync", blob: blob256k });
      await vi.waitFor(
        () => expect(ctx.mobile.receivedMessages.some((m) => m.type === "matrix.strict_1200b_sync")).toBe(true),
        { timeout: 3_500 },
      );
      expect(hostBox.droppedByMtuBlackhole).toBe(0);
      expect(mobileBox.droppedByMtuBlackhole).toBe(0);
      expect(fabric.maxRoutedDatagramBytes).toBeLessThanOrEqual(1200);
    } finally {
      ctx.cleanup();
    }

    // Part B: Host punches all 16 candidates (15 local/overlay/VMware + 16th WAN srflx) without slicing at 12,
    // and multi-NIC STUN locks advertised srflx strictly to primary socket `p0` (never polluting offer with secondary `p1` ports)!
    const punchedTargets: Array<{ address: string; port: number }> = [];
    const multiNicIfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
      en0: [
        { address: "192.168.31.10", netmask: "255.255.255.0", family: "IPv4", mac: "aa:bb:cc:00:01:01", internal: false, cidr: "192.168.31.10/24" },
      ],
      Tailscale: [
        { address: "100.90.24.47", netmask: "255.192.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "100.90.24.47/10" },
      ],
      "VMware Network Adapter VMnet8": [
        { address: "192.168.233.1", netmask: "255.255.255.0", family: "IPv4", mac: "00:50:56:c0:00:08", internal: false, cidr: "192.168.233.1/24" },
      ],
    };
    let deliverToTransport: ((msg: Buffer, rinfo: RemoteInfo) => void) | undefined;
    let primaryLocalPort: number | undefined;
    const rdTransport = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      enableIpv6: false,
      interfaces: multiNicIfaces,
      stunServers: [
        { host: "154.12.85.97", port: 34780 },
        { host: "154.12.85.97", port: 34781 },
      ],
      stunTimeoutMs: 60,
      natPmpGateway: false,
      registerVirtualReceiver: (cb) => {
        deliverToTransport = cb;
      },
      sendHook: (sock, pkt, dstPort, dstAddr) => {
        const addr = sock.address();
        const localPort = typeof addr === "object" && addr ? addr.port : 0;
        primaryLocalPort ??= localPort;
        const txId = decodeStunBindingRequest(pkt);
        if (txId) {
          // Simulate primary socket `p0` mapped to WAN port 48000, while secondary socket `p1` maps to WAN port 59999!
          const mappedWanPort = localPort === primaryLocalPort ? 48_000 : 59_999;
          const resp = Buffer.from(encodeStunBindingSuccessResponse(txId, "218.194.46.222", mappedWanPort));
          queueMicrotask(() => {
            deliverToTransport?.(resp, { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length });
          });
          return;
        }
        punchedTargets.push({ address: dstAddr, port: dstPort });
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 25));
      const srflxCands = rdTransport.offer.candidates.filter((c) => c.address === "218.194.46.222");
      expect(srflxCands).toEqual([{ address: "218.194.46.222", port: 48_000, family: "ipv4" }]);

      // Feed 16 candidates where #1..#15 are unreachable private/overlay IPs and #16 is the phone's WAN srflx!
      const sixteenCandidates: RemoteDesktopUdpCandidate[] = [
        ...Array.from({ length: 15 }, (_, i) => ({
          address: `10.10.${i}.2`,
          port: 50_000 + i,
          family: "ipv4" as const,
        })),
        { address: "223.104.88.99", port: 61_234, family: "ipv4" },
      ];
      rdTransport.punchCandidates(sixteenCandidates, { natKind: "cone" });
      expect(punchedTargets.some((t) => t.address === "223.104.88.99" && t.port === 61_234)).toBe(true);
    } finally {
      rdTransport.close();
    }
  });

  it("8. Weak Wireless Network (15% packet loss + 35ms jitter/reordering) + >32 negotiated features", async () => {
    const fortyTwoFeatures = [
      "device.features",
      "agent.dshDesktop",
      HOST_FEATURE_REMOTE_DESKTOP,
      HOST_FEATURE_SESSION_P2P,
      ...Array.from({ length: 38 }, (_, i) => `feature.matrix.extra${i}.v1`),
    ];
    expect(fortyTwoFeatures.length).toBe(42);
    expect(
      DeviceE2ePayloadSchema.safeParse({
        type: "device.features",
        protocolVersion: PROTOCOL_VERSION,
        features: fortyTwoFeatures,
      }).success,
    ).toBe(true);
    expect(
      RelayToDeviceMessageSchema.safeParse({
        type: "device.ready",
        protocolVersion: PROTOCOL_VERSION,
        deviceId: "phone-weak-net",
        notificationEpoch: null,
        runtimes: [],
        agents: ["pi", "codex"],
        hostFeatures: fortyTwoFeatures,
        deviceFeatures: fortyTwoFeatures,
      }).success,
    ).toBe(true);

    const fabric = new P2pMatrixFabric();
    fabrics.push(fabric);
    const stuns = [
      fabric.registerStun("154.12.85.97", 34780),
      fabric.registerStun("154.12.85.97", 34781),
    ];
    const hostBox = fabric.createBox({
      name: "weak-net-host",
      lanIpv4: "192.168.10.5",
      wanIpv4: "36.112.14.9",
      baseWanPort: 47_200,
      mapping: "eim",
      filtering: "apdf",
      lossRate: 0.15,
      jitterMs: 35,
    });
    const mobileBox = fabric.createBox({
      name: "weak-net-5g-mobile",
      lanIpv4: "10.91.3.12",
      wanIpv4: "112.96.44.81",
      baseWanPort: 58_300,
      mapping: "eim",
      filtering: "apdf",
      lossRate: 0.15,
      jitterMs: 35,
    });

    const ctx = await runVirtualSessionP2pScenario({
      fabric,
      hostBox,
      mobileBox,
      hostStuns: stuns,
      mobileTier0Stuns: stuns,
    });
    try {
      await vi.waitFor(() => expect(ctx.isEstablished()).toBe(true), { timeout: 6_000 });
      const payload96k = randomBytes(72 * 1024).toString("base64");
      ctx.sendHostJsonOverP2p({ type: "matrix.weak_net_stream", data: payload96k });
      await vi.waitFor(
        () => expect(ctx.mobile.receivedMessages.some((m) => m.type === "matrix.weak_net_stream")).toBe(true),
        { timeout: 10_000 },
      );
      expect(hostBox.droppedByLoss + mobileBox.droppedByLoss).toBeGreaterThan(0);
      const got = ctx.mobile.receivedMessages.find((m) => m.type === "matrix.weak_net_stream")!;
      expect(got.data).toBe(payload96k);
    } finally {
      ctx.cleanup();
    }
  });

  it("9. Mid-session Wi-Fi -> 5G NAT Roaming / Port Rebinding seamless survival + abrupt un-established disconnect 0-leak cleanup", async () => {
    const fabric = new P2pMatrixFabric();
    fabrics.push(fabric);
    const stuns = [
      fabric.registerStun("154.12.85.97", 34780),
      fabric.registerStun("154.12.85.97", 34781),
    ];
    const hostBox = fabric.createBox({
      name: "roaming-target-host",
      lanIpv4: "192.168.1.90",
      wanIpv4: "123.118.4.55",
      baseWanPort: 42_100,
      mapping: "eim",
      filtering: "adf",
    });
    const mobileBox = fabric.createBox({
      name: "roaming-mobile",
      lanIpv4: "192.168.8.12",
      wanIpv4: "114.249.10.20",
      baseWanPort: 51_500,
      mapping: "eim",
      filtering: "apdf",
    });

    const ctx = await runVirtualSessionP2pScenario({
      fabric,
      hostBox,
      mobileBox,
      hostStuns: stuns,
      mobileTier0Stuns: stuns,
    });
    try {
      await vi.waitFor(() => expect(ctx.isEstablished()).toBe(true), { timeout: 2_500 });
      ctx.mobile.sendJsonOverP2p({ type: "pre_roam_ping", seq: 1 });
      await vi.waitFor(() => expect(ctx.hostInbox.some((m) => m.type === "pre_roam_ping")).toBe(true));

      ctx.mobile.roamNetwork("114.249.10.20", 60_111);
      await new Promise((r) => setTimeout(r, 35));
      ctx.mobile.sendJsonOverP2p({ type: "post_port_rebind_uplink", seq: 2 });
      await vi.waitFor(() => expect(ctx.hostInbox.some((m) => m.type === "post_port_rebind_uplink")).toBe(true));

      ctx.mobile.roamNetwork("223.104.33.77", 60_912);
      ctx.manager.handleCandidates(ctx.deviceId, {
        type: "host.p2p.candidates",
        sessionId: ctx.sessionId,
        candidates: [{ address: "223.104.33.77", port: 60_912, family: "ipv4" }],
        natKind: "cone",
      });
      await new Promise((r) => setTimeout(r, 45));

      ctx.mobile.sendJsonOverP2p({ type: "post_roam_uplink", seq: 3 });
      ctx.sendHostJsonOverP2p({ type: "post_roam_downlink", seq: 4 });

      await vi.waitFor(() => expect(ctx.hostInbox.some((m) => m.type === "post_roam_uplink")).toBe(true));
      await vi.waitFor(() =>
        expect(ctx.mobile.receivedMessages.some((m) => m.type === "post_roam_downlink")).toBe(true),
      );

      await ctx.manager.handleOpen(ctx.deviceId, {
        type: "host.p2p.open",
        requestId: "req-abrupt",
        sessionId: "orbis-p2p:abrupt-half-open",
        candidates: [{ address: "203.0.113.9", port: 59_999, family: "ipv4" }],
      });
      expect(ctx.manager.activeSessionCount).toBe(1);
      ctx.manager.handleRelayPeerAbsent(ctx.deviceId);
      expect(ctx.manager.activeSessionCount).toBe(0);
    } finally {
      ctx.cleanup();
    }
  });

  it("10. Multi-Host (Host A + Host B) simultaneous live HostService P2P, 0ms background sleep, foreground re-punch, and LAN takeover", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "orbis-p2p-matrix-hostA-"));
    const dirB = await mkdtemp(join(tmpdir(), "orbis-p2p-matrix-hostB-"));
    tempDirs.push(dirA, dirB);

    const idA = await loadOrCreateHostIdentity({ dir: dirA, hostName: "Matrix Host A" });
    const idB = await loadOrCreateHostIdentity({ dir: dirB, hostName: "Matrix Host B" });
    const pskA = randomBytes(32);
    const pskB = randomBytes(32);
    const deviceId = "phone-dual-host";

    await saveDeviceStore(dirA, {
      version: 1,
      devices: [
        {
          deviceId,
          label: "Dual Host Phone",
          devicePub: randomBytes(32).toString("base64url"),
          pskRoot: pskA.toString("base64url"),
          createdAt: 1,
          revoked: false,
        },
      ],
    });
    await saveDeviceStore(dirB, {
      version: 1,
      devices: [
        {
          deviceId,
          label: "Dual Host Phone",
          devicePub: randomBytes(32).toString("base64url"),
          pskRoot: pskB.toString("base64url"),
          createdAt: 1,
          revoked: false,
        },
      ],
    });

    const relayA = await createRelayServer({
      port: 0,
      runtimeCredentials: ["cred-host-a"],
      deviceCredentials: [
        { deviceId, hostId: idA.hostId, name: "Dual Host Phone", credential: "dev-cred-a" },
      ],
    });
    const relayB = await createRelayServer({
      port: 0,
      runtimeCredentials: ["cred-host-b"],
      deviceCredentials: [
        { deviceId, hostId: idB.hostId, name: "Dual Host Phone", credential: "dev-cred-b" },
      ],
    });
    relays.push(relayA, relayB);

    const makeHost = async (relayUrl: string, dir: string, cred: string) => {
      const h = await HostService.create({
        relayUrl,
        credential: cred,
        stateDir: dir,
        openClaw: false,
        opencodeConnection: false,
        lan: false,
        reconnect: false,
        probeIntervalMs: 0,
        sessionP2pUdpOptions: {
          bindAddress: "127.0.0.1",
          bindAddress6: false,
          includeLoopbackCandidates: true,
          stunServers: false,
          natPmpGateway: false,
        },
      });
      hosts.push(h);
      await h.start();
      return h;
    };

    const hostA = await makeHost(relayA.url, dirA, "cred-host-a");
    const hostB = await makeHost(relayB.url, dirB, "cred-host-b");

    async function connectDeviceToHost(relayUrl: string, hostId: string, devCred: string, psk: Buffer) {
      const ws = new WebSocket(`${relayUrl}/v1/device`);
      wsList.push(ws);
      await once(ws, "open");
      const authMsg = once(ws, "message");
      ws.send(
        JSON.stringify({
          type: "device.authenticate",
          protocolVersion: PROTOCOL_VERSION,
          credential: devCred,
        }),
      );
      await authMsg;

      const relayHs = new DeviceHandshake(psk);
      const relayReasm = new EnvelopeReassembler();
      const relayInbox: Array<Record<string, unknown>> = [];
      let relayChan: E2eChannel | undefined;

      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString()) as { type?: string; envelope?: EnvelopeV2 };
        if (parsed.type !== "v2.frame" || !parsed.envelope) return;
        const full = relayReasm.accept(parsed.envelope);
        if (!full) return;
        if (full.hdr.k === "hs") {
          const hs2 = readHandshakeEnvelope(full);
          if (hs2.type === "hs2") {
            const hs3 = relayHs.accept(hs2);
            relayChan = new E2eChannel({ keys: relayHs.keys, role: "device" });
            ws.send(
              JSON.stringify({
                type: "v2.frame",
                protocolVersion: PROTOCOL_VERSION,
                envelope: buildHandshakeEnvelope({
                  room: hostId,
                  from: deviceId,
                  to: hostId,
                  body: hs3,
                }),
              }),
            );
          }
          return;
        }
        if (!relayChan) return;
        const opened = relayChan.open(full);
        if (opened && full.hdr.k === "data") {
          relayInbox.push(JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>);
        }
      });

      ws.send(
        JSON.stringify({
          type: "v2.frame",
          protocolVersion: PROTOCOL_VERSION,
          envelope: buildHandshakeEnvelope({
            room: hostId,
            from: deviceId,
            to: hostId,
            body: relayHs.start(),
          }),
        }),
      );
      await vi.waitFor(() => expect(relayChan).toBeDefined());

      const sendRelay = (payload: Record<string, unknown>) => {
        const env = relayChan!.seal(
          {
            k: "data",
            room: hostId,
            from: deviceId,
            to: hostId,
            ch: "ctl",
            n: relayChan!.nextSequence("ctl"),
          },
          Buffer.from(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...payload }), "utf8"),
        );
        ws.send(JSON.stringify({ type: "v2.frame", protocolVersion: PROTOCOL_VERSION, envelope: env }));
      };

      sendRelay({ type: "host.lan.request" });
      await vi.waitFor(() => expect(relayInbox.some((m) => m.type === "device.ready")).toBe(true), {
        timeout: 4_000,
      });
      sendRelay({
        type: "device.features",
        features: ["agent.dshDesktop", HOST_FEATURE_SESSION_P2P],
      });
      await vi.waitFor(() =>
        expect(
          relayInbox.some(
            (m) =>
              m.type === "device.ready" &&
              Array.isArray(m.deviceFeatures) &&
              (m.deviceFeatures as string[]).includes(HOST_FEATURE_SESSION_P2P),
          ),
        ).toBe(true),
      );

      const punchP2p = async (sid: string) => {
        const sock = createSocket("udp4");
        udpList.push(sock);
        await new Promise<void>((res, rej) => {
          sock.once("error", rej);
          sock.bind(0, "127.0.0.1", () => res());
        });
        const localPort = (sock.address() as { port: number }).port;
        sendRelay({
          type: "host.p2p.open",
          requestId: `req-${sid}`,
          sessionId: sid,
          candidates: [{ address: "127.0.0.1", port: localPort, family: "ipv4" }],
        });
        await vi.waitFor(() =>
          expect(relayInbox.some((m) => m.type === "host.p2p.offer" && m.sessionId === sid)).toBe(true),
        );
        const offer = relayInbox.find((m) => m.type === "host.p2p.offer" && m.sessionId === sid) as {
          conv: number;
          sessionKey: string;
          token: string;
          candidates: Array<{ address: string; port: number }>;
        };
        const hostCand = offer.candidates.find((c) => c.address === "127.0.0.1")!;
        const kcp = new KcpSession({
          conv: offer.conv,
          onOutput: (compound) => {
            sock.send(encodeUdpKcpDatagram(offer.sessionKey, compound), hostCand.port, hostCand.address);
          },
        });
        const dec = new LengthPrefixedFrameDecoder();
        const reasm = new EnvelopeReassembler();
        const hs = new DeviceHandshake(psk);
        let p2pChan: E2eChannel | undefined;
        const p2pInbox: Array<Record<string, unknown>> = [];
        const tick = setInterval(() => kcp.flush(Date.now()), 10);
        tick.unref?.();

        sock.on("message", (msg) => {
          try {
            if (msg.length >= 8 && msg[4] === 8) {
              const compound = decodeUdpKcpDatagram(msg, offer.sessionKey);
              const now = Date.now();
              if (!kcp.input(compound, now)) return;
              const ordered = kcp.recv();
              const frames = ordered ? dec.push(ordered) : [];
              kcp.flush(now);
              for (const r of frames) {
                const f = JSON.parse(r) as { envelope?: EnvelopeV2 };
                if (!f.envelope) continue;
                const full = reasm.accept(f.envelope);
                if (!full) continue;
                if (full.hdr.k === "hs" && !p2pChan) {
                  const hs2 = readHandshakeEnvelope(full);
                  if (hs2.type === "hs2") {
                    const hs3 = hs.accept(hs2);
                    p2pChan = new E2eChannel({ keys: hs.keys, role: "device" });
                    const w = JSON.stringify({
                      type: "v2.frame",
                      protocolVersion: PROTOCOL_VERSION,
                      envelope: buildHandshakeEnvelope({
                        room: hostId,
                        from: deviceId,
                        to: hostId,
                        body: hs3,
                      }),
                    });
                    kcp.send(encodeLengthPrefixedFrame(w), Date.now());
                    kcp.flush(Date.now());
                  }
                } else if (full.hdr.k === "data" && p2pChan) {
                  const opened = p2pChan.open(full);
                  if (opened) {
                    p2pInbox.push(JSON.parse(Buffer.from(opened).toString("utf8")) as Record<string, unknown>);
                  }
                }
              }
            } else if (msg.length >= 8 && msg[4] === 2) {
              decodeUdpHandshakePong(msg, offer.sessionKey, offer.token);
            }
          } catch {
            // Ignore unauthenticated or cross-session UDP datagrams, matching production P2P demux.
          }
        });

        sock.send(encodeUdpHandshakePing(offer.sessionKey, offer.token, 1), hostCand.port, hostCand.address);
        await new Promise((r) => setTimeout(r, 20));
        const hs1W = JSON.stringify({
          type: "v2.frame",
          protocolVersion: PROTOCOL_VERSION,
          envelope: buildHandshakeEnvelope({
            room: hostId,
            from: deviceId,
            to: hostId,
            body: hs.start(),
          }),
        });
        kcp.send(encodeLengthPrefixedFrame(hs1W), Date.now());
        kcp.flush(Date.now());
        await vi.waitFor(() => expect(p2pChan).toBeDefined());
        return {
          sid,
          p2pInbox,
          stopLocal: () => {
            clearInterval(tick);
            try {
              sock.close();
            } catch {
              // ignore
            }
          },
        };
      };

      return { sendRelay, punchP2p };
    }

    const connA = await connectDeviceToHost(relayA.url, idA.hostId, "dev-cred-a", pskA);
    const connB = await connectDeviceToHost(relayB.url, idB.hostId, "dev-cred-b", pskB);

    const p2pA1 = await connA.punchP2p("orbis-p2p:dual-a-1");
    const p2pB1 = await connB.punchP2p("orbis-p2p:dual-b-1");
    try {
      await vi.waitFor(() => {
        expect(hostA.activePathOf(deviceId)).toBe("p2p");
        expect(hostB.activePathOf(deviceId)).toBe("p2p");
      });

      connA.sendRelay({ type: "host.p2p.close", sessionId: p2pA1.sid, reason: "background" });
      connB.sendRelay({ type: "host.p2p.close", sessionId: p2pB1.sid, reason: "background" });
      p2pA1.stopLocal();
      p2pB1.stopLocal();
      await vi.waitFor(() => {
        expect(hostA.activePathOf(deviceId)).toBe("relay");
        expect(hostB.activePathOf(deviceId)).toBe("relay");
      });

      const p2pA2 = await connA.punchP2p("orbis-p2p:dual-a-2");
      const p2pB2 = await connB.punchP2p("orbis-p2p:dual-b-2");
      try {
        await vi.waitFor(() => {
          expect(hostA.activePathOf(deviceId)).toBe("p2p");
          expect(hostB.activePathOf(deviceId)).toBe("p2p");
        });

        connA.sendRelay({ type: "host.p2p.close", sessionId: p2pA2.sid, reason: "lan_ready" });
        await vi.waitFor(() => expect(hostA.activePathOf(deviceId)).toBe("relay"));
        expect(hostB.activePathOf(deviceId)).toBe("p2p");
      } finally {
        p2pA2.stopLocal();
        p2pB2.stopLocal();
      }
    } finally {
      p2pA1.stopLocal();
      p2pB1.stopLocal();
    }
  });
});
