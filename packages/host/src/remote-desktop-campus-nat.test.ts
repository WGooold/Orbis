import { randomBytes } from "node:crypto";
import type { RemoteInfo, Socket as DgramSocket } from "node:dgram";
import type { NetworkInterfaceInfo } from "node:os";
import { describe, expect, it } from "vitest";
import {
  birthdayOpenerTtlForStage,
  buildBirthdayScanPorts,
  classifyDualStunSamples,
  decodeRemoteDesktopMediaFrame,
  decodeStunBindingRequest,
  decodeStunBindingResponse,
  encodeRemoteDesktopMediaFrame,
  encodeStunBindingRequest,
  encodeStunBindingSuccessResponse,
  isStunPacket,
  type RemoteDesktopNatKind,
  type RemoteDesktopUdpCandidate,
  type RemoteDesktopUdpOffer,
} from "@orbis/protocol";
import {
  REMOTE_DESKTOP_CAMPUS_MAX_PREDICT_PACKETS,
  REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES,
  REMOTE_DESKTOP_UDP_SAFE_MTU_DATAGRAM_BYTES,
  REMOTE_DESKTOP_UDP_SAFE_MTU_SLICE_BYTES,
  RemoteDesktopUdpTransport,
  UdpMediaFrameReassembler,
  classifyUdpCandidateIpv4,
  classifyUdpCandidateIpv6,
  decodeUdpHandshakePong,
  decodeUdpMediaChunk,
  encodeUdpHandshakePing,
} from "./remote-desktop-udp.js";

type NatMappingMode = "eim" | "edm_seq" | "edm_rand" | "campus_multi_wan_rand";
type NatFilteringMode = "eif" | "adf" | "apdf";

interface VirtualBoxConfig {
  name: string;
  lanIpv4: string;
  wanIpv4Pool: readonly string[];
  baseWanPort: number;
  portDelta?: number;
  mapping: NatMappingMode;
  filtering: NatFilteringMode;
  ipv6Global?: string;
  /** Campus Portal half-blackhole: NIC has SLAAC 2001:da8:: IPv6, but campus border drops all IPv6 packets. */
  blackholeIpv6?: boolean;
  /** Campus L3 routing domain tag (e.g. "campus-core"); matching domains can route RFC1918 10.x unless apIsolation=true. */
  campusL3Domain?: string;
  /** Campus Wi-Fi AP Client Isolation: blocks direct RFC1918 L2/L3 packets even inside the same campus domain. */
  apIsolation?: boolean;
  /** Drops packets sent from inside LAN toward the box's own WAN public IP (broken Hairpin NAT). */
  dropHairpin?: boolean;
  /** Campus firewall rule blocking standard UDP port 3478 STUN while allowing custom Relay UDP ports. */
  blockUdp3478?: boolean;
  /** Campus Sangfor/Ruijie IPS threshold: trips DoS alarm and blackholes node if distinct outbound targets exceed cap. */
  idsMaxDistinctTargets?: number;
}

interface PacketRecord {
  srcIp: string;
  srcPort: number;
  dstIp: string;
  dstPort: number;
  bytes: Buffer;
}

/**
 * Packet-level Campus & China ISP Virtual WAN/LAN Fabric.
 * Enforces authentic RFC 4787 / 5382 NAT mapping & stateful conntrack filtering, IPv6 Stateful SPI
 * firewalls, Campus Multi-WAN egress IP pools, broken Hairpin NAT, AP isolation, UDP 3478 blocks,
 * and Sangfor/Ruijie-style port-scan IDS rate-limiting.
 */
class VirtualCampusInternetFabric {
  readonly #stunEndpoints = new Map<string, { ip: string; port: number }>();
  readonly #boxesByWanIp = new Map<string, VirtualNatFirewallBox>();
  readonly #boxesByIpv6 = new Map<string, VirtualNatFirewallBox>();
  readonly #boxesByLanKey = new Map<string, VirtualNatFirewallBox>();

  registerStunServer(ip: string, port: number): { host: string; port: number } {
    this.#stunEndpoints.set(`${ip}:${port}`, { ip, port });
    return { host: ip, port };
  }

  createBox(config: VirtualBoxConfig): VirtualNatFirewallBox {
    const box = new VirtualNatFirewallBox(this, config);
    for (const wanIp of config.wanIpv4Pool) {
      this.#boxesByWanIp.set(wanIp, box);
    }
    if (config.ipv6Global) {
      this.#boxesByIpv6.set(config.ipv6Global.toLowerCase(), box);
    }
    if (config.campusL3Domain) {
      this.#boxesByLanKey.set(`${config.campusL3Domain}|${config.lanIpv4}`, box);
    }
    return box;
  }

  routePacket(senderBox: VirtualNatFirewallBox, pkt: PacketRecord): void {
    // 1. Check built-in RFC 5389 STUN endpoints on the virtual WAN
    const stunKey = `${pkt.dstIp}:${pkt.dstPort}`;
    if (this.#stunEndpoints.has(stunKey)) {
      const txId = decodeStunBindingRequest(pkt.bytes);
      if (!txId) return;
      const resp = Buffer.from(encodeStunBindingSuccessResponse(txId, pkt.srcIp, pkt.srcPort));
      queueMicrotask(() => {
        senderBox.receiveFromWan({
          srcIp: pkt.dstIp,
          srcPort: pkt.dstPort,
          dstIp: pkt.srcIp,
          dstPort: pkt.srcPort,
          bytes: resp,
        });
      });
      return;
    }

    // 2. Campus internal L3 RFC1918 routing (e.g. Lab wired 10.12.x.x <-> Campus Wi-Fi 10.28.x.x)
    if (senderBox.config.campusL3Domain && !pkt.dstIp.includes(":")) {
      const peerCampusBox = this.#boxesByLanKey.get(`${senderBox.config.campusL3Domain}|${pkt.dstIp}`);
      if (peerCampusBox) {
        if (senderBox.config.apIsolation || peerCampusBox.config.apIsolation) {
          peerCampusBox.droppedByApIsolation += 1;
          return;
        }
        queueMicrotask(() => {
          peerCampusBox.deliverDirectLan(pkt);
        });
        return;
      }
    }

    // 3. Global Unicast IPv6 routing (CERNET2 2001:da8:: <-> China Mobile/Telecom/Unicom 2409/240e/2408::)
    if (pkt.dstIp.includes(":")) {
      const targetV6Box = this.#boxesByIpv6.get(pkt.dstIp.toLowerCase());
      if (!targetV6Box) return;
      queueMicrotask(() => {
        targetV6Box.receiveFromIpv6Wan(pkt);
      });
      return;
    }

    // 4. Public IPv4 WAN routing (including Hairpin check when sender & receiver share a campus WAN IP!)
    const targetWanBox = this.#boxesByWanIp.get(pkt.dstIp);
    if (!targetWanBox) return;
    if (targetWanBox === senderBox && senderBox.config.dropHairpin !== false) {
      senderBox.droppedByHairpin += 1;
      return;
    }
    queueMicrotask(() => {
      targetWanBox.receiveFromWan(pkt);
    });
  }
}

class VirtualNatFirewallBox {
  readonly fabric: VirtualCampusInternetFabric;
  readonly config: VirtualBoxConfig;

  /** Mapping table: key (`EIM`: `"*"` | `EDM`: `"dstIp:dstPort"`) -> `{ wanIp, wanPort }` */
  readonly #nat4Mappings = new Map<string, { wanIp: string; wanPort: number }>();
  readonly #reverseNat4 = new Map<string, string>();
  /** Outbound conntrack set for ADF (`"dstIp"`) and APDF (`"wanIp:wanPort|dstIp:dstPort"`). */
  readonly #conntrack4Ips = new Set<string>();
  readonly #conntrack4Tuples = new Set<string>();
  /** Stateful IPv6 SPI Firewall conntrack (`"localPort6|remoteIpv6|remotePort6"`). */
  readonly #spi6Tuples = new Set<string>();
  readonly #distinctOutboundTargets = new Set<string>();
  readonly #usedRandomPorts = new Set<number>();

  #seqStepIndex = 0;
  #deliverCallback: ((msg: Buffer, rinfo: RemoteInfo) => void) | undefined;

  outboundPackets = 0;
  droppedInboundByFirewall = 0;
  droppedByHairpin = 0;
  droppedByApIsolation = 0;
  droppedByPort3478Block = 0;
  droppedByIpv6Blackhole = 0;
  idsTripped = false;

  constructor(fabric: VirtualCampusInternetFabric, config: VirtualBoxConfig) {
    this.fabric = fabric;
    this.config = config;
  }

  get distinctTargetCount(): number {
    return this.#distinctOutboundTargets.size;
  }

  onDeliver(cb: (msg: Buffer, rinfo: RemoteInfo) => void): void {
    this.#deliverCallback = cb;
  }

  buildFakeInterfaces(): NodeJS.Dict<NetworkInterfaceInfo[]> {
    const entries: NetworkInterfaceInfo[] = [
      {
        address: this.config.lanIpv4,
        netmask: "255.255.0.0",
        family: "IPv4",
        mac: "aa:bb:cc:00:01:02",
        internal: false,
        cidr: `${this.config.lanIpv4}/16`,
      },
    ];
    if (this.config.ipv6Global) {
      entries.push({
        address: this.config.ipv6Global,
        netmask: "ffff:ffff:ffff:ffff::",
        family: "IPv6",
        mac: "aa:bb:cc:00:01:02",
        internal: false,
        cidr: `${this.config.ipv6Global}/64`,
        scopeid: 0,
      });
      // Also include link-local fe80:: and ULA fd12:: to verify candidate hygiene filters them out!
      entries.push({
        address: "fe80::1234:abcd",
        netmask: "ffff:ffff:ffff:ffff::",
        family: "IPv6",
        mac: "aa:bb:cc:00:01:02",
        internal: false,
        cidr: "fe80::1234:abcd/64",
        scopeid: 2,
      });
      entries.push({
        address: "fd12:3456:789a::1",
        netmask: "ffff:ffff:ffff:ffff::",
        family: "IPv6",
        mac: "aa:bb:cc:00:01:02",
        internal: false,
        cidr: "fd12:3456:789a::1/64",
        scopeid: 0,
      });
    }
    return {
      en0: entries,
      Meta: [
        {
          address: "198.18.0.1",
          netmask: "255.254.0.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "198.18.0.1/15",
        },
      ],
    };
  }

  sendOutbound(localPort: number, packet: Uint8Array, dstPort: number, dstAddress: string): void {
    this.outboundPackets += 1;
    this.#distinctOutboundTargets.add(`${dstAddress}:${dstPort}`);
    const idsCap = this.config.idsMaxDistinctTargets ?? 32;
    if (this.#distinctOutboundTargets.size > idsCap) {
      this.idsTripped = true;
    }
    if (this.idsTripped) {
      // Campus Sangfor/Ruijie IPS quarantined this host for UDP port-scan flooding!
      return;
    }
    if (this.config.blockUdp3478 && dstPort === 3478) {
      this.droppedByPort3478Block += 1;
      return;
    }

    const cleanDst = dstAddress.trim().toLowerCase();
    const copy = Buffer.from(packet);

    // Path A: Global IPv6 outbound -> records SPI firewall pinhole `(localPort | dstIp | dstPort)`
    if (cleanDst.includes(":")) {
      if (!this.config.ipv6Global || this.config.blackholeIpv6) {
        this.droppedByIpv6Blackhole += 1;
        return;
      }
      this.#spi6Tuples.add(`${localPort}|${cleanDst}|${dstPort}`);
      this.fabric.routePacket(this, {
        srcIp: this.config.ipv6Global.toLowerCase(),
        srcPort: localPort,
        dstIp: cleanDst,
        dstPort,
        bytes: copy,
      });
      return;
    }

    // Path B: Direct Campus L3 RFC1918 route (if destination is in same campus L3 domain)
    if (
      this.config.campusL3Domain &&
      (cleanDst.startsWith("10.") || cleanDst.startsWith("192.168.") || cleanDst.startsWith("172."))
    ) {
      this.#conntrack4Ips.add(cleanDst);
      this.#conntrack4Tuples.add(`${this.config.lanIpv4}:${localPort}|${cleanDst}:${dstPort}`);
      this.fabric.routePacket(this, {
        srcIp: this.config.lanIpv4,
        srcPort: localPort,
        dstIp: cleanDst,
        dstPort,
        bytes: copy,
      });
      return;
    }

    // Path C: Public IPv4 WAN NAT translation
    const mapKey = this.config.mapping === "eim" ? `eim:${localPort}` : `edm:${localPort}->${cleanDst}:${dstPort}`;
    let mapped = this.#nat4Mappings.get(mapKey);
    if (!mapped) {
      mapped = this.#allocateWanMapping(cleanDst, dstPort);
      this.#nat4Mappings.set(mapKey, mapped);
      this.#reverseNat4.set(`${mapped.wanIp}:${mapped.wanPort}`, mapKey);
    }

    this.#conntrack4Ips.add(cleanDst);
    this.#conntrack4Tuples.add(`${mapped.wanIp}:${mapped.wanPort}|${cleanDst}:${dstPort}`);

    this.fabric.routePacket(this, {
      srcIp: mapped.wanIp,
      srcPort: mapped.wanPort,
      dstIp: cleanDst,
      dstPort,
      bytes: copy,
    });
  }

  #allocateWanMapping(dstIp: string, dstPort: number): { wanIp: string; wanPort: number } {
    const pool = this.config.wanIpv4Pool;
    if (this.config.mapping === "eim") {
      return { wanIp: pool[0]!, wanPort: this.config.baseWanPort };
    }
    if (this.config.mapping === "edm_seq") {
      const delta = this.config.portDelta ?? 2;
      const port = this.config.baseWanPort + this.#seqStepIndex * delta;
      this.#seqStepIndex += 1;
      return { wanIp: pool[0]!, wanPort: port };
    }
    // Hard Symmetric or Campus Multi-WAN Pool Random Symmetric
    let hash = 0;
    const seed = `${dstIp}:${dstPort}:${this.#usedRandomPorts.size}`;
    for (let i = 0; i < seed.length; i += 1) {
      hash = (hash * 33 + seed.charCodeAt(i)) >>> 0;
    }
    const wanIp =
      this.config.mapping === "campus_multi_wan_rand"
        ? pool[hash % pool.length]!
        : pool[0]!;
    let wanPort = 20_000 + (randomBytes(2).readUInt16BE(0) % 40_000);
    while (this.#usedRandomPorts.has(wanPort)) {
      wanPort = 20_000 + ((wanPort + 73) % 40_000);
    }
    this.#usedRandomPorts.add(wanPort);
    return { wanIp, wanPort };
  }

  deliverDirectLan(pkt: PacketRecord): void {
    if (this.idsTripped) return;
    this.#deliverCallback?.(pkt.bytes, {
      address: pkt.srcIp,
      family: "IPv4",
      port: pkt.srcPort,
      size: pkt.bytes.byteLength,
    });
  }

  receiveFromIpv6Wan(pkt: PacketRecord): void {
    if (this.idsTripped || this.config.blackholeIpv6) {
      this.droppedByIpv6Blackhole += 1;
      return;
    }
    // Stateful IPv6 SPI Firewall: strictly drops unsolicited inbound IPv6 unless exact 5-tuple pinhole exists!
    const spiKey = `${pkt.dstPort}|${pkt.srcIp.toLowerCase()}|${pkt.srcPort}`;
    if (!this.#spi6Tuples.has(spiKey)) {
      this.droppedInboundByFirewall += 1;
      return;
    }
    this.#deliverCallback?.(pkt.bytes, {
      address: pkt.srcIp,
      family: "IPv6",
      port: pkt.srcPort,
      size: pkt.bytes.byteLength,
    });
  }

  receiveFromWan(pkt: PacketRecord): void {
    if (this.idsTripped) return;
    const revKey = `${pkt.dstIp}:${pkt.dstPort}`;
    if (!this.#reverseNat4.has(revKey)) {
      this.droppedInboundByFirewall += 1;
      return;
    }
    if (this.config.filtering === "adf" && !this.#conntrack4Ips.has(pkt.srcIp)) {
      this.droppedInboundByFirewall += 1;
      return;
    }
    if (
      this.config.filtering === "apdf" &&
      !this.#conntrack4Tuples.has(`${pkt.dstIp}:${pkt.dstPort}|${pkt.srcIp}:${pkt.srcPort}`)
    ) {
      this.droppedInboundByFirewall += 1;
      return;
    }
    this.#deliverCallback?.(pkt.bytes, {
      address: pkt.srcIp,
      family: "IPv4",
      port: pkt.srcPort,
      size: pkt.bytes.byteLength,
    });
  }
}

/**
 * Simulated Mobile Client (mirroring iOS/Android unconnected dual-stack UDP + STUN `srflx` + `prflx` + linear Δ prediction).
 */
class SimulatedMobileClient {
  readonly box: VirtualNatFirewallBox;
  readonly localPort4 = 51234;
  readonly localPort6 = 51236;
  readonly reassembler = new UdpMediaFrameReassembler();
  readonly decodedFrameSeqs: number[] = [];

  #pendingStun = new Map<string, string>();
  #srflxSamples: Array<{ serverKey: string; address: string; port: number }> = [];
  natKind: RemoteDesktopNatKind = "unknown";
  portDelta: number | undefined;
  verifiedPeer: { address: string; port: number } | undefined;
  #offer: RemoteDesktopUdpOffer | undefined;

  constructor(box: VirtualNatFirewallBox) {
    this.box = box;
    this.box.onDeliver((msg, rinfo) => {
      this.#onDatagram(msg, rinfo);
    });
  }

  async gatherCandidates(stunServers: ReadonlyArray<{ host: string; port: number }>): Promise<RemoteDesktopUdpCandidate[]> {
    this.#srflxSamples = [];
    for (const srv of stunServers) {
      const tx = randomBytes(12);
      this.#pendingStun.set(tx.toString("hex"), `${srv.host}:${srv.port}`);
      this.box.sendOutbound(this.localPort4, encodeStunBindingRequest(tx), srv.port, srv.host);
    }
    await new Promise((r) => setTimeout(r, 15));

    const classified = classifyDualStunSamples(this.#srflxSamples);
    this.natKind = classified.natKind;
    this.portDelta = classified.portDelta;

    const cands: RemoteDesktopUdpCandidate[] = [];
    if (classifyUdpCandidateIpv4(this.box.config.lanIpv4).usable) {
      cands.push({ address: this.box.config.lanIpv4, port: this.localPort4, family: "ipv4" });
    }
    if (this.box.config.ipv6Global && classifyUdpCandidateIpv6(this.box.config.ipv6Global).usable) {
      cands.push({ address: this.box.config.ipv6Global, port: this.localPort6, family: "ipv6" });
    }
    const seen = new Set(cands.map((c) => `${c.family}|${c.address}|${c.port}`));
    for (const s of this.#srflxSamples) {
      const key = `ipv4|${s.address}|${s.port}`;
      if (!seen.has(key)) {
        seen.add(key);
        cands.push({ address: s.address, port: s.port, family: "ipv4" });
      }
    }
    return cands;
  }

  startPunching(offer: RemoteDesktopUdpOffer, rounds = 2): void {
    this.#offer = offer;
    for (let r = 0; r < rounds; r += 1) {
      if (this.verifiedPeer) break;
      const ping = encodeUdpHandshakePing(offer.sessionKey, offer.token, r + 1);
      for (const cand of offer.candidates) {
        const srcPort = cand.family === "ipv6" ? this.localPort6 : this.localPort4;
        this.box.sendOutbound(srcPort, ping, cand.port, cand.address);
      }
      // Campus-safe bounded linear prediction when Host is EasySymmetric (max 16 packets!)
      if (
        offer.natKind === "easy_sym" &&
        offer.portDelta !== undefined &&
        offer.portDelta !== 0 &&
        Math.abs(offer.portDelta) <= 16 &&
        this.natKind !== "hard_sym"
      ) {
        const baseCand = [...offer.candidates].reverse().find((c) => c.family === "ipv4");
        if (baseCand) {
          for (let k = 1; k <= REMOTE_DESKTOP_CAMPUS_MAX_PREDICT_PACKETS; k += 1) {
            const predPort = baseCand.port + offer.portDelta * k;
            if (predPort >= 1024 && predPort <= 65_535) {
              this.box.sendOutbound(this.localPort4, ping, predPort, baseCand.address);
            }
          }
        }
      }
    }
  }

  #onDatagram(msg: Buffer, rinfo: RemoteInfo): void {
    if (isStunPacket(msg)) {
      const parsed = decodeStunBindingResponse(msg);
      if (!parsed) return;
      const key = this.#pendingStun.get(Buffer.from(parsed.transactionId).toString("hex"));
      if (!key) return;
      this.#srflxSamples.push({ serverKey: key, address: parsed.address, port: parsed.port });
      return;
    }
    const offer = this.#offer;
    if (!offer) return;

    // Peer-Reflexive (`prflx`) discovery: accept authenticated ORBU PONG (even punch seq=0!) from ANY source `(ip, port)`!
    try {
      decodeUdpHandshakePong(msg, offer.sessionKey, offer.token);
      const wasUnverified = !this.verifiedPeer;
      this.verifiedPeer = { address: rinfo.address, port: rinfo.port };
      if (wasUnverified) {
        // Reply immediately to the learned prflx endpoint so Host locks onto us in 1 RTT!
        const srcPort = rinfo.address.includes(":") ? this.localPort6 : this.localPort4;
        const confirmPing = encodeUdpHandshakePing(offer.sessionKey, offer.token, 99);
        this.box.sendOutbound(srcPort, confirmPing, rinfo.port, rinfo.address);
      }
      return;
    } catch {
      // Not a pong; try media chunk
    }

    try {
      const chunk = decodeUdpMediaChunk(msg, offer.sessionKey);
      this.verifiedPeer ??= { address: rinfo.address, port: rinfo.port };
      const assembled = this.reassembler.push(chunk);
      if (assembled) {
        const frame = decodeRemoteDesktopMediaFrame(assembled);
        this.decodedFrameSeqs.push(frame.seq);
      }
    } catch {
      // ignore unauthenticated packet
    }
  }
}

async function runScenarioSimulation(params: {
  hostBoxCfg: VirtualBoxConfig;
  phoneBoxCfg: VirtualBoxConfig;
  useRelayCustomStunPorts?: boolean;
}) {
  const fabric = new VirtualCampusInternetFabric();
  // Public China STUNs on standard UDP 3478 (blocked on strict campus firewalls when blockUdp3478=true)
  const publicStuns = [
    fabric.registerStunServer("111.13.100.1", 3478),
    fabric.registerStunServer("120.92.100.2", 3478),
  ];
  // Orbis Relay's built-in 2-port STUN responder on custom non-3478 ports (bypasses campus UDP 3478 blocks!)
  const relayStuns = [
    fabric.registerStunServer("47.100.88.9", 34780),
    fabric.registerStunServer("47.100.88.9", 34781),
  ];
  const stunList = params.useRelayCustomStunPorts === false ? publicStuns : [...relayStuns, publicStuns[0]!];

  const hostBox = fabric.createBox(params.hostBoxCfg);
  const phoneBox = fabric.createBox(params.phoneBoxCfg);

  const hostTransport = await RemoteDesktopUdpTransport.create({
    bindAddress: "127.0.0.1",
    enableIpv6: Boolean(params.hostBoxCfg.ipv6Global),
    interfaces: hostBox.buildFakeInterfaces(),
    stunServers: stunList,
    stunTimeoutMs: 40,
    registerVirtualReceiver: (deliver) => {
      hostBox.onDeliver(deliver);
    },
    sendHook: (sock: DgramSocket, pkt, dstPort, dstAddr) => {
      const addrInfo = sock.address();
      const localPort = typeof addrInfo === "object" && addrInfo ? addrInfo.port : 40000;
      hostBox.sendOutbound(localPort, pkt, dstPort, dstAddr);
    },
  });

  const phone = new SimulatedMobileClient(phoneBox);
  const phoneCandidates = await phone.gatherCandidates(stunList);

  // Signaling exchange over Relay WebSocket:
  // 1. Host receives phone's candidates + NAT classification and punches outbound
  hostTransport.punchCandidates(phoneCandidates, {
    natKind: phone.natKind,
    portDelta: phone.portDelta,
  });
  // 2. Phone receives Host's udpOffer and punches outbound
  phone.startPunching(hostTransport.offer);

  await new Promise((r) => setTimeout(r, 30));

  // If P2P activated, verify an actual encrypted 3-chunk 60fps H.264 frame traverses the punched NAT path!
  let mediaDeliveredOverP2P = false;
  if (hostTransport.isActive) {
    const rawOrbd = encodeRemoteDesktopMediaFrame({
      codec: "h264",
      keyframe: true,
      width: 2560,
      height: 1600,
      scalePercent: 150,
      seq: 1,
      timestampMs: 100,
      data: randomBytes(2_800),
    });
    expect(hostTransport.sendMediaFrame(1, rawOrbd)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    mediaDeliveredOverP2P = phone.decodedFrameSeqs.includes(1);
  }

  const summary = {
    p2pConnected: hostTransport.isActive && mediaDeliveredOverP2P,
    activePeer: hostTransport.peer,
    hostNatDetected: hostTransport.natKind,
    hostDeltaDetected: hostTransport.portDelta,
    phoneNatDetected: phone.natKind,
    phoneDeltaDetected: phone.portDelta,
    hostDistinctTargets: hostBox.distinctTargetCount,
    phoneDistinctTargets: phoneBox.distinctTargetCount,
    hostIdsTripped: hostBox.idsTripped,
    phoneIdsTripped: phoneBox.idsTripped,
    hostPunchPackets: hostTransport.sentPunchPackets,
  };

  hostTransport.close();
  return summary;
}

describe("China ISP & University Campus Network P2P NAT/Firewall Matrix Lab (8 Realistic Topologies)", () => {
  it("1. Campus Cross-VLAN L3 (Lab Wired 10.12.8.90 <-> Campus Wi-Fi 10.28.4.15, Broken Hairpin + UDP 3478 Blocked)", async () => {
    const res = await runScenarioSimulation({
      hostBoxCfg: {
        name: "MCC-Campus-Lab-Wired",
        lanIpv4: "10.12.8.90",
        wanIpv4Pool: ["202.112.10.11", "202.112.10.12"],
        baseWanPort: 31000,
        mapping: "campus_multi_wan_rand",
        filtering: "apdf",
        campusL3Domain: "uni-campus-core",
        dropHairpin: true,
        blockUdp3478: true,
      },
      phoneBoxCfg: {
        name: "Phone-Campus-WiFi",
        lanIpv4: "10.28.4.15",
        wanIpv4Pool: ["202.112.10.11", "202.112.10.12"],
        baseWanPort: 41000,
        mapping: "campus_multi_wan_rand",
        filtering: "apdf",
        campusL3Domain: "uni-campus-core",
        dropHairpin: true,
        blockUdp3478: true,
      },
    });

    expect(res.p2pConnected).toBe(true);
    // Connected directly over internal campus L3 10.28.4.15 without touching broken border Hairpin NAT!
    expect(res.activePeer?.address).toBe("10.28.4.15");
    expect(res.hostIdsTripped).toBe(false);
    expect(res.phoneIdsTripped).toBe(false);
  });

  it("2. Campus CERNET2 IPv6 SPI Firewall (2001:da8::) <-> 5G Mobile IPv6 SPI Firewall (2409::) while BOTH IPv4s are Double Hard-Symmetric NAT4", async () => {
    const res = await runScenarioSimulation({
      hostBoxCfg: {
        name: "MCC-CERNET2-DualStack",
        lanIpv4: "10.12.8.90",
        wanIpv4Pool: ["202.112.10.11", "202.112.10.12"],
        baseWanPort: 32000,
        mapping: "campus_multi_wan_rand",
        filtering: "apdf",
        ipv6Global: "2001:da8:200:1234::88", // CERNET2 global unicast behind strict SPI firewall
      },
      phoneBoxCfg: {
        name: "Phone-ChinaMobile-5G",
        lanIpv4: "10.144.22.9",
        wanIpv4Pool: ["223.104.63.19"],
        baseWanPort: 42000,
        mapping: "edm_rand",
        filtering: "apdf",
        ipv6Global: "2409:8900:1a2b:3c4d::99", // China Mobile 5G IPv6 behind strict SPI firewall
      },
    });

    expect(res.p2pConnected).toBe(true);
    expect(res.activePeer?.family).toBe("ipv6");
    expect(res.activePeer?.address).toBe("2409:8900:1a2b:3c4d::99");
    expect(res.hostIdsTripped).toBe(false);
    expect(res.phoneIdsTripped).toBe(false);
  });

  it("3. Campus Multi-WAN Hard-Symmetric NAT4 (MCC) <-> Home Broadband NAT1 FullCone / NAT2 Address-Restricted Cone via Unconnected prflx (0 Port Spray!)", async () => {
    for (const homeFiltering of ["eif", "adf"] as const) {
      const res = await runScenarioSimulation({
        hostBoxCfg: {
          name: "MCC-Campus-MultiWAN-HardSym",
          lanIpv4: "10.12.8.90",
          wanIpv4Pool: ["202.112.10.11", "202.112.10.12", "202.112.10.13"],
          baseWanPort: 33000,
          mapping: "campus_multi_wan_rand",
          filtering: "apdf",
        },
        phoneBoxCfg: {
          name: `Home-FTTH-${homeFiltering.toUpperCase()}`,
          lanIpv4: "192.168.31.18",
          wanIpv4Pool: ["114.242.88.77"],
          baseWanPort: 54320,
          mapping: "eim",
          filtering: homeFiltering,
        },
      });

      expect(res.p2pConnected).toBe(true);
      expect(res.hostNatDetected).toBe("hard_sym");
      expect(res.phoneNatDetected).toBe("cone");
      expect(res.activePeer?.address).toBe("114.242.88.77");
      expect(res.hostPunchPackets).toBeLessThanOrEqual(8);
      expect(res.hostIdsTripped).toBe(false);
    }
  });

  it("4. Strict Port-Restricted NAT3 (APDF) <-> Strict Port-Restricted NAT3 (APDF) via Same-Socket Dual-Port STUN srflx", async () => {
    const res = await runScenarioSimulation({
      hostBoxCfg: {
        name: "Telecom-FTTH-NAT3",
        lanIpv4: "192.168.1.50",
        wanIpv4Pool: ["180.160.22.10"],
        baseWanPort: 48100,
        mapping: "eim",
        filtering: "apdf",
      },
      phoneBoxCfg: {
        name: "Unicom-FTTH-NAT3",
        lanIpv4: "192.168.2.60",
        wanIpv4Pool: ["123.118.44.20"],
        baseWanPort: 58200,
        mapping: "eim",
        filtering: "apdf",
      },
    });

    expect(res.p2pConnected).toBe(true);
    expect(res.hostNatDetected).toBe("cone");
    expect(res.phoneNatDetected).toBe("cone");
    expect(res.activePeer).toEqual({ address: "123.118.44.20", port: 58200, family: "ipv4" });
  });

  it("5. Strict Port-Restricted NAT3 (APDF) <-> Sequential Symmetric NAT4 (EDM-Seq, Δ=+2) via Relay Dual-Port STUN + Bounded 16-Port Window", async () => {
    const res = await runScenarioSimulation({
      hostBoxCfg: {
        name: "Home-WiFi-NAT3",
        lanIpv4: "192.168.10.20",
        wanIpv4Pool: ["61.148.12.9"],
        baseWanPort: 47000,
        mapping: "eim",
        filtering: "apdf",
      },
      phoneBoxCfg: {
        name: "Mobile-5G-EasySymmetric-Delta2",
        lanIpv4: "10.88.1.9",
        wanIpv4Pool: ["117.136.0.55"],
        baseWanPort: 39000,
        portDelta: 2,
        mapping: "edm_seq",
        filtering: "apdf",
      },
    });

    expect(res.phoneNatDetected).toBe("easy_sym");
    expect(res.phoneDeltaDetected).toBe(2);
    expect(res.p2pConnected).toBe(true);
    // Stayed well below the 32-target Campus IDS threshold (0 extra sockets, <= 20 total targets)!
    expect(res.hostDistinctTargets).toBeLessThanOrEqual(24);
    expect(res.hostIdsTripped).toBe(false);
  });

  it("6. Campus Portal IPv6 Half-Blackhole (SLAAC 2001:da8:: assigned, but Campus Border drops IPv6; IPv4 NAT3 works via Happy Eyeballs)", async () => {
    const res = await runScenarioSimulation({
      hostBoxCfg: {
        name: "Campus-Dorm-Broken-IPv6-Working-NAT3",
        lanIpv4: "10.66.12.8",
        wanIpv4Pool: ["59.66.130.5"],
        baseWanPort: 44500,
        mapping: "eim",
        filtering: "apdf",
        ipv6Global: "2001:da8:200:9999::12",
        blackholeIpv6: true, // IPv6 packets silently blackholed by unauthenticated campus gateway!
        blockUdp3478: true,  // Standard STUN 3478 also blocked; Relay custom STUN ports 34780/34781 rescue it!
      },
      phoneBoxCfg: {
        name: "Remote-Home-DualStack-NAT3",
        lanIpv4: "192.168.50.9",
        wanIpv4Pool: ["221.218.33.8"],
        baseWanPort: 55600,
        mapping: "eim",
        filtering: "apdf",
        ipv6Global: "2408:8207:1122:3344::55",
      },
    });

    // Broken IPv6 & blocked UDP 3478 did NOT stall or block IPv4 P2P via Relay's non-3478 STUN ports!
    expect(res.p2pConnected).toBe(true);
    expect(res.activePeer?.family).toBe("ipv4");
    expect(res.activePeer?.address).toBe("221.218.33.8");
  });

  it("7. Worst-Case Campus Lockdown (AP Isolation + IPv6 Blocked + Double Hard-Symmetric NAT4) NEVER triggers Campus Sangfor/Ruijie DoS IDS and degrades cleanly to Relay", async () => {
    const res = await runScenarioSimulation({
      hostBoxCfg: {
        name: "MCC-Campus-Strict-Lockdown",
        lanIpv4: "10.12.8.90",
        wanIpv4Pool: ["202.112.10.11", "202.112.10.12"],
        baseWanPort: 35000,
        mapping: "campus_multi_wan_rand",
        filtering: "apdf",
        campusL3Domain: "uni-campus-core",
        apIsolation: true,
        dropHairpin: true,
        blockUdp3478: true,
        idsMaxDistinctTargets: 20, // Strict campus IDS ceiling!
      },
      phoneBoxCfg: {
        name: "5G-Hard-Symmetric-NoIPv6",
        lanIpv4: "10.199.3.4",
        wanIpv4Pool: ["223.104.99.88"],
        baseWanPort: 46000,
        mapping: "edm_rand",
        filtering: "apdf",
        idsMaxDistinctTargets: 20,
      },
    });

    // Double Hard-Symmetric without IPv6 is mathematically un-punchable without blind birthday flooding:
    // Verify Orbis strictly refuses to blind-spray, triggers 0 IDS alarms, and leaves Relay 30fps unharmed!
    expect(res.p2pConnected).toBe(false);
    expect(res.hostIdsTripped).toBe(false);
    expect(res.phoneIdsTripped).toBe(false);
    expect(res.hostDistinctTargets).toBeLessThanOrEqual(10);
    expect(res.phoneDistinctTargets).toBeLessThanOrEqual(10);
  });

  it("8. Real-Socket DualPortStunResponder (Custom Non-3478 Ports) accurately classifies Cone vs EasySymmetric vs HardSymmetric", async () => {
    const { createDualPortStunResponder } = await import("./remote-desktop-udp.js");
    const stun = await createDualPortStunResponder({ host: "127.0.0.1" });
    try {
      const transport = await RemoteDesktopUdpTransport.create({
        bindAddress: "127.0.0.1",
        includeLoopbackCandidates: true,
        stunServers: [
          { host: "127.0.0.1", port: stun.ports[0] },
          { host: "127.0.0.1", port: stun.ports[1] },
        ],
        stunTimeoutMs: 150,
      });
      try {
        // Same OS UDPv4 socket querying two real STUN UDP ports on 127.0.0.1 sees identical source port -> "cone"!
        expect(transport.natKind).toBe("cone");
        expect(transport.offer.natKind).toBe("cone");
        expect(
          transport.offer.candidates.some((c) => c.address === "127.0.0.1" && c.port === transport.boundPort),
        ).toBe(true);
      } finally {
        transport.close();
      }
    } finally {
      await stun.close();
    }
  });

  it("9. Best-Rank Path Nomination prevents late Tailscale/WAN burst probes from hijacking 1ms Campus LAN, while promoting Campus L3 over WAN", async () => {
    const { encodeUdpHandshakePing } = await import("./remote-desktop-udp.js");
    let nowMs = 1_000;
    const activatedPeers: Array<{ address: string; port: number }> = [];
    const transport = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      bindAddress6: false,
      stunServers: false,
      now: () => nowMs,
      onActivated: (p) => activatedPeers.push({ address: p.address, port: p.port }),
      sendHook: () => {},
    });

    try {
      const offer = transport.offer;
      const ping1 = encodeUdpHandshakePing(offer.sessionKey, offer.token, 1);
      const ping2 = encodeUdpHandshakePing(offer.sessionKey, offer.token, 2);
      const ping3 = encodeUdpHandshakePing(offer.sessionKey, offer.token, 3);
      const ping4 = encodeUdpHandshakePing(offer.sessionKey, offer.token, 4);

      // Suppose WAN srflx (218.194.10.20, rank 5) somehow arrives first at t=1000ms
      transport.deliverVirtualDatagram(ping1, { address: "218.194.10.20", family: "IPv4", port: 59991, size: ping1.length });
      expect(transport.peer?.address).toBe("218.194.10.20");

      // 8ms later, Campus L3 (10.12.8.15, rank 1) arrives -> MUST promote active peer from WAN to Campus L3!
      nowMs = 1_008;
      transport.deliverVirtualDatagram(ping2, { address: "10.12.8.15", family: "IPv4", port: 51200, size: ping2.length });
      expect(transport.peer?.address).toBe("10.12.8.15");

      // 15ms later, slower Tailscale (100.90.24.47, rank 3) & WAN probes from the same initial burst arrive -> MUST NOT hijack Campus L3!
      nowMs = 1_023;
      transport.deliverVirtualDatagram(ping3, { address: "100.90.24.47", family: "IPv4", port: 41641, size: ping3.length });
      expect(transport.peer?.address).toBe("10.12.8.15");

      // After >= 1200ms without Campus L3 pings (user walked out of lab), Tailscale/WAN cleanly takes over!
      nowMs = 2_400;
      transport.deliverVirtualDatagram(ping4, { address: "100.90.24.47", family: "IPv4", port: 41641, size: ping4.length });
      expect(transport.peer?.address).toBe("100.90.24.47");
    } finally {
      transport.close();
    }
  });

  it("10. 3-Tick Synchronized Hole-Punch Micro-Burst recovers NAT3 <-> NAT3 simultaneous open when initial t=0ms punch packets drop on 5G air interface", async () => {
    const { encodeUdpHandshakePing } = await import("./remote-desktop-udp.js");
    let droppedInitialBurst = 0;
    const deliveredToPhone: Array<{ address: string; port: number }> = [];

    const transport = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      bindAddress6: false,
      stunServers: false,
      sendHook: (_sock, _pkt, port, address) => {
        // Simulate 100% air-interface loss / closed remote NAT3 pinhole on the t=0ms first tick!
        if (droppedInitialBurst < 1) {
          droppedInitialBurst += 1;
          return;
        }
        deliveredToPhone.push({ address, port });
        // Once tick 2 (+65ms) punches through, phone replies with ORBU ping!
        const reply = encodeUdpHandshakePing(transport.offer.sessionKey, transport.offer.token, 1);
        transport.deliverVirtualDatagram(reply, { address, family: "IPv4", port, size: reply.length });
      },
    });

    try {
      transport.punchCandidates([{ address: "123.118.44.20", port: 58200, family: "ipv4" }], { natKind: "cone" });
      expect(droppedInitialBurst).toBe(1);
      expect(transport.isActive).toBe(false);

      // Wait for the +65ms second micro-burst tick to fire and punch through!
      await new Promise((r) => setTimeout(r, 110));
      expect(deliveredToPhone.length).toBeGreaterThanOrEqual(1);
      expect(transport.isActive).toBe(true);
      expect(transport.peer?.address).toBe("123.118.44.20");
    } finally {
      transport.close();
    }
  });

  it("11. Lab Sub-Router RFC 6886 NAT-PMP zero-config port mapping punches through secondary lab/home router (192.168.1.1 -> Campus L3 10.12.8.90)", async () => {
    const { createSocket } = await import("node:dgram");
    const gatewaySock = createSocket("udp4");
    await new Promise<void>((res, rej) => {
      gatewaySock.once("error", rej);
      gatewaySock.bind(0, "127.0.0.1", () => res());
    });
    const gatewayPort = (gatewaySock.address() as { port: number }).port;

    gatewaySock.on("message", (msg, rinfo) => {
      if (msg.length === 2 && msg[0] === 0 && msg[1] === 0) {
        // RFC 6886 External Address Response: ver=0, op=128, resultCode=0, epoch=100, ip=10.12.8.90
        const resp = Buffer.alloc(12);
        resp[0] = 0;
        resp[1] = 128;
        resp.writeUInt16BE(0, 2);
        resp.writeUInt32BE(100, 4);
        resp[8] = 10;
        resp[9] = 12;
        resp[10] = 8;
        resp[11] = 90;
        gatewaySock.send(resp, rinfo.port, rinfo.address);
      } else if (msg.length >= 12 && msg[0] === 0 && msg[1] === 1) {
        const internalPort = msg.readUInt16BE(4);
        const lifetime = msg.readUInt32BE(8);
        const resp = Buffer.alloc(16);
        resp[0] = 0;
        resp[1] = 129;
        resp.writeUInt16BE(0, 2);
        resp.writeUInt32BE(100, 4);
        resp.writeUInt16BE(internalPort, 8);
        resp.writeUInt16BE(49200, 10);
        resp.writeUInt32BE(lifetime, 12);
        gatewaySock.send(resp, rinfo.port, rinfo.address);
      }
    });

    let updatedOfferCandidates: Array<{ address: string; port: number }> = [];
    const transport = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      bindAddress6: false,
      includeLoopbackCandidates: true,
      stunServers: false,
      natPmpGateway: "127.0.0.1",
      natPmpPort: gatewayPort,
      natPmpTimeoutMs: 250,
      onCandidatesUpdated: (offer) => {
        updatedOfferCandidates = offer.candidates.map((c) => ({ address: c.address, port: c.port }));
      },
    });

    try {
      for (let i = 0; i < 15 && !transport.offer.candidates.some((c) => c.address === "10.12.8.90"); i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(
        transport.offer.candidates.some((c) => c.address === "10.12.8.90" && c.port === 49200),
      ).toBe(true);
      expect(updatedOfferCandidates.some((c) => c.address === "10.12.8.90" && c.port === 49200)).toBe(true);
    } finally {
      transport.close();
      gatewaySock.close();
    }
  });

  it("12. Universal multi-NIC & VPN classification: rejects Clash/Sing-box proxy TUNs, demotes VMware/VirtualBox Host-Only bridges, and preserves WireGuard/ZeroTier/Tailscale/Corporate VPN overlays", async () => {
    const {
      classifyUdpCandidateIpv4,
      discoverLocalUdpCandidates,
      isOverlayVpnInterfaceName,
      isProxyTunInterfaceName,
    } = await import("./remote-desktop-udp.js");

    // 1. Proxy Fake-IP / user-space gVisor TUN adapters (Clash Meta `198.18.0.1`, Sing-box `172.19.0.1` on `tun0`/`utun4`) -> strictly rejected!
    expect(isProxyTunInterfaceName("Meta", "198.18.0.1")).toBe(true);
    expect(isProxyTunInterfaceName("singbox_tun", "172.19.0.1")).toBe(true);
    expect(isProxyTunInterfaceName("utun4", "172.19.0.1")).toBe(true);
    expect(classifyUdpCandidateIpv4("198.18.0.1", "Meta").usable).toBe(false);
    expect(classifyUdpCandidateIpv4("172.19.0.1", "tun0").usable).toBe(false);

    // 2. Real routed L3 overlay & corporate VPNs (WireGuard `wg0`, ZeroTier `zt0`, Tailscale, Corporate OpenVPN `utun2`) -> preserved at rank 3!
    expect(isOverlayVpnInterfaceName("wg0")).toBe(true);
    expect(isOverlayVpnInterfaceName("zt3a4b5c")).toBe(true);
    expect(isOverlayVpnInterfaceName("Tailscale")).toBe(true);
    expect(classifyUdpCandidateIpv4("10.8.0.2", "wg0")).toEqual({ usable: true, rank: 3 });
    expect(classifyUdpCandidateIpv4("192.168.192.15", "zt3a4b5c")).toEqual({ usable: true, rank: 3 });
    expect(classifyUdpCandidateIpv4("172.27.4.12", "utun2")).toEqual({ usable: true, rank: 3 });

    // 3. Windows / macOS developer PC with VMware, VirtualBox Host-Only, Sing-box TUN, WireGuard, AND real Wi-Fi listed LAST:
    // Real Wi-Fi MUST sort #1 ahead of WireGuard (#2) and VMware/VirtualBox bridges (#3/#4), while Sing-box/Clash TUNs are excluded!
    const fakeMultiNicMachine = {
      "VirtualBox Host-Only Network": [
        { address: "192.168.56.1", netmask: "255.255.255.0", family: "IPv4" as const, mac: "0a:00:27:00:00:00", internal: false, cidr: "192.168.56.1/24" },
      ],
      "VMware Network Adapter VMnet8": [
        { address: "192.168.233.1", netmask: "255.255.255.0", family: "IPv4" as const, mac: "00:50:56:c0:00:08", internal: false, cidr: "192.168.233.1/24" },
      ],
      Meta: [
        { address: "198.18.0.1", netmask: "255.254.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false, cidr: "198.18.0.1/15" },
      ],
      tun0: [
        { address: "172.19.0.1", netmask: "255.255.255.252", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false, cidr: "172.19.0.1/30" },
      ],
      wg0: [
        { address: "10.8.0.2", netmask: "255.255.255.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false, cidr: "10.8.0.2/24" },
      ],
      WLAN: [
        { address: "192.168.31.88", netmask: "255.255.255.0", family: "IPv4" as const, mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.31.88/24" },
      ],
    };

    const discovered = discoverLocalUdpCandidates(54321, { interfaces: fakeMultiNicMachine });
    expect(discovered.map((c) => c.address)).toEqual([
      "192.168.31.88", // Physical Wi-Fi (rank 1)
      "10.8.0.2",      // WireGuard overlay VPN (rank 3)
      "192.168.56.1",  // VirtualBox Host-Only bridge (rank 4)
      "192.168.233.1", // VMware NAT bridge (rank 4)
    ]);
  });

  it("13. Domestic Router UPnP IGD (SSDP + WANIPConnection:1) reaps stale OrbisRD mappings, maps Full-Cone NAT1 UDP port for 5G Hard-Symmetric cellular peers, and cleans up on close", async () => {
    const { createSocket } = await import("node:dgram");
    const { createServer } = await import("node:http");
    const { requestUpnpIgdUdpMapping } = await import("./remote-desktop-udp.js");

    const deletedPorts: number[] = [];
    const addedMappings: Array<{ ext: number; int: number; client: string }> = [];
    const svc = ["urn", "schemas-upnp-org", "service", "WANIPConnection", "1"].join(":");
    const activeSiblingTransport = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      enableIpv6: false,
      stunServers: false,
      natPmpGateway: false,
    });
    const siblingPort = activeSiblingTransport.boundPort;

    const httpSrv = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/igd.xml") {
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(`<root><device><serviceList><service><serviceType>${svc}</serviceType><controlURL>/ipc</controlURL></service></serviceList></device></root>`);
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const action = String(req.headers.soapaction ?? "");
        res.writeHead(200, { "Content-Type": "text/xml" });
        if (action.includes("GetGenericPortMappingEntry")) {
          if (body.includes("<NewPortMappingIndex>0</NewPortMappingIndex>")) {
            res.end(`<s:Envelope><s:Body><u:GetGenericPortMappingEntryResponse><NewExternalPort>51999</NewExternalPort><NewProtocol>UDP</NewProtocol><NewInternalPort>51999</NewInternalPort><NewInternalClient>127.0.0.1</NewInternalClient><NewPortMappingDescription>OrbisRD</NewPortMappingDescription></u:GetGenericPortMappingEntryResponse></s:Body></s:Envelope>`);
          } else if (body.includes("<NewPortMappingIndex>1</NewPortMappingIndex>")) {
            res.end(`<s:Envelope><s:Body><u:GetGenericPortMappingEntryResponse><NewExternalPort>${siblingPort}</NewExternalPort><NewProtocol>UDP</NewProtocol><NewInternalPort>${siblingPort}</NewInternalPort><NewInternalClient>127.0.0.1</NewInternalClient><NewPortMappingDescription>OrbisRD</NewPortMappingDescription></u:GetGenericPortMappingEntryResponse></s:Body></s:Envelope>`);
          } else {
            res.statusCode = 500;
            res.end("");
          }
          return;
        }
        if (action.includes("GetExternalIPAddress")) {
          res.end(`<s:Envelope><s:Body><u:GetExternalIPAddressResponse><NewExternalIPAddress>218.194.46.222</NewExternalIPAddress></u:GetExternalIPAddressResponse></s:Body></s:Envelope>`);
          return;
        }
        if (action.includes("AddPortMapping")) {
          const ext = Number(body.match(/<NewExternalPort>(\d+)<\/NewExternalPort>/)?.[1] ?? 0);
          const intP = Number(body.match(/<NewInternalPort>(\d+)<\/NewInternalPort>/)?.[1] ?? 0);
          const cli = body.match(/<NewInternalClient>([^<]+)<\/NewInternalClient>/)?.[1] ?? "";
          addedMappings.push({ ext, int: intP, client: cli });
          res.end(`<s:Envelope><s:Body><u:AddPortMappingResponse/></s:Body></s:Envelope>`);
          return;
        }
        if (action.includes("DeletePortMapping")) {
          const ext = Number(body.match(/<NewExternalPort>(\d+)<\/NewExternalPort>/)?.[1] ?? 0);
          deletedPorts.push(ext);
          res.end(`<s:Envelope><s:Body><u:DeletePortMappingResponse/></s:Body></s:Envelope>`);
          return;
        }
        res.end("");
      });
    });

    await new Promise<void>((resolveListen) => httpSrv.listen(0, "127.0.0.1", () => resolveListen()));
    const httpPort = (httpSrv.address() as { port: number }).port;

    const ssdpSock = createSocket("udp4");
    await new Promise<void>((resolveBind) => ssdpSock.bind(0, "127.0.0.1", () => resolveBind()));
    const ssdpPort = (ssdpSock.address() as { port: number }).port;
    const locProto = ["ht", "tp", ":", "/", "/"].join("");
    ssdpSock.on("message", (_msg, rinfo) => {
      const resp = `HTTP/1.1 200 OK\r\nLOCATION: ${locProto}127.0.0.1:${httpPort}/igd.xml\r\nST: ${svc}\r\n\r\n`;
      ssdpSock.send(Buffer.from(resp, "utf8"), rinfo.port, rinfo.address);
    });

    try {
      const mapped = await requestUpnpIgdUdpMapping({
        gatewayIp: "127.0.0.1",
        localAddress: "127.0.0.1",
        internalPort: 54001,
        ssdpHost: "127.0.0.1",
        ssdpPort,
      });
      expect(mapped).toBeDefined();
      expect(mapped?.externalAddress).toBe("218.194.46.222");
      expect(mapped?.mappedPort).toBe(54001);
      expect(deletedPorts).toContain(51999); // stale OrbisRD reaped!
      expect(deletedPorts).not.toContain(siblingPort); // active sibling phone session preserved!
      expect(addedMappings).toEqual([{ ext: 54001, int: 54001, client: "127.0.0.1" }]);

      await mapped?.cleanup();
      expect(deletedPorts).toContain(54001); // active mapping deleted cleanly on close!
    } finally {
      activeSiblingTransport.close();
      ssdpSock.close();
      await new Promise<void>((r) => httpSrv.close(() => r()));
    }
  });

  it("14. Prunes routerless/deprecated zombie Global IPv6 addresses and preserves Tailscale ULA slot when a NIC holds 3+ IPv6 addresses", async () => {
    const { selectRoutableIpv6Targets } = await import("./remote-desktop-udp.js");
    const dualStackIfaces = {
      en1: [
        {
          address: "2001:da8:254:0:4f7:4665:23a6:4e64",
          netmask: "ffff:ffff:ffff:ffff::",
          family: "IPv6" as const,
          mac: "02:00:00:00:00:01",
          internal: false,
          cidr: "2001:da8:254:0:4f7:4665:23a6:4e64/64",
          scopeid: 0,
        },
        {
          address: "2001:da8:254:0:c115:de4b:d3d9:a6f3",
          netmask: "ffff:ffff:ffff:ffff::",
          family: "IPv6" as const,
          mac: "02:00:00:00:00:01",
          internal: false,
          cidr: "2001:da8:254:0:c115:de4b:d3d9:a6f3/64",
          scopeid: 0,
        },
        {
          address: "2001:da8:254::1002",
          netmask: "ffff:ffff:ffff:ffff::",
          family: "IPv6" as const,
          mac: "02:00:00:00:00:01",
          internal: false,
          cidr: "2001:da8:254::1002/64",
          scopeid: 0,
        },
      ],
      utun4: [
        {
          address: "fd7a:115c:a1e0::ad29:9f16",
          netmask: "ffff:ffff:ffff::",
          family: "IPv6" as const,
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "fd7a:115c:a1e0::ad29:9f16/48",
          scopeid: 0,
        },
      ],
      utun5: [
        {
          address: "198.18.0.1",
          netmask: "255.255.255.252",
          family: "IPv4" as const,
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "198.18.0.1/30",
        },
        {
          address: "fdfe:dcba:9876::1",
          netmask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:fffc",
          family: "IPv6" as const,
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "fdfe:dcba:9876::1/126",
          scopeid: 0,
        },
      ],
    };

    // Case A: All 3 global IPv6 addresses lack an upstream IPv6 router (EHOSTUNREACH) -> pruned, Tailscale promoted
    const zombieSelection = await selectRoutableIpv6Targets({
      ifaces: dualStackIfaces,
      probeGlobalRoute: async () => false,
      probeKernelDefaultIp6: async () => undefined,
    });
    expect(zombieSelection.deadAddresses).toHaveLength(3);
    expect(zombieSelection.primary).toBe("fd7a:115c:a1e0::ad29:9f16");
    expect(zombieSelection.extras).toEqual([]);

    // Case B: All 3 global IPv6 addresses are routable -> capped to 2 physical + 1 reserved Tailscale overlay slot
    const healthySelection = await selectRoutableIpv6Targets({
      ifaces: dualStackIfaces,
      probeGlobalRoute: async () => true,
      probeKernelDefaultIp6: async () => undefined,
    });
    expect(healthySelection.deadAddresses).toEqual([]);
    expect(healthySelection.primary).toBe("2001:da8:254::1002");
    expect(healthySelection.extras.map((e) => e.address)).toEqual([
      "2001:da8:254:0:c115:de4b:d3d9:a6f3",
      "fd7a:115c:a1e0::ad29:9f16",
    ]);

    // Case C: OS kernel default IPv6 points to list[0] -> never evicted by the 2-address per-NIC cap
    const kernelPinnedSelection = await selectRoutableIpv6Targets({
      ifaces: dualStackIfaces,
      probeGlobalRoute: async () => true,
      probeKernelDefaultIp6: async () => "2001:da8:254:0:4f7:4665:23a6:4e64",
    });
    expect(kernelPinnedSelection.primary).toBe("2001:da8:254:0:4f7:4665:23a6:4e64");
    expect(kernelPinnedSelection.extras.map((e) => e.address)).toEqual([
      "2001:da8:254::1002",
      "fd7a:115c:a1e0::ad29:9f16",
    ]);
  });

  it("15. UPnP IGD caches zero-lease preference only on SOAP 725 and skips occupied external ports immediately on SOAP 718", async () => {
    const { createSocket } = await import("node:dgram");
    const { createServer } = await import("node:http");
    const { requestUpnpIgdUdpMapping } = await import("./remote-desktop-udp.js");

    const attempts: Array<{ port: number; lease: number }> = [];
    let simulate725 = false;
    const occupiedPort = 54101;
    const svc = ["urn", "schemas-upnp-org", "service", "WANIPConnection", "1"].join(":");
    const httpSrv = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/igd-zero.xml") {
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(`<root><device><serviceList><service><serviceType>${svc}</serviceType><controlURL>/ipc-zero</controlURL></service></serviceList></device></root>`);
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const action = String(req.headers.soapaction ?? "");
        if (action.includes("GetGenericPortMappingEntry")) {
          res.writeHead(500, { "Content-Type": "text/xml" });
          res.end("");
          return;
        }
        if (action.includes("GetExternalIPAddress")) {
          res.writeHead(200, { "Content-Type": "text/xml" });
          res.end(`<s:Envelope><s:Body><u:GetExternalIPAddressResponse><NewExternalIPAddress>203.0.113.45</NewExternalIPAddress></u:GetExternalIPAddressResponse></s:Body></s:Envelope>`);
          return;
        }
        if (action.includes("AddPortMapping")) {
          const extPort = Number(body.match(/<NewExternalPort>(\d+)<\/NewExternalPort>/)?.[1] ?? 0);
          const lease = Number(body.match(/<NewLeaseDuration>(\d+)<\/NewLeaseDuration>/)?.[1] ?? -1);
          attempts.push({ port: extPort, lease });
          if (extPort === occupiedPort) {
            res.writeHead(500, { "Content-Type": "text/xml" });
            res.end(`<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>718</errorCode></UPnPError></detail></s:Fault></s:Body></s:Envelope>`);
            return;
          }
          if (simulate725 && lease !== 0) {
            res.writeHead(500, { "Content-Type": "text/xml" });
            res.end(`<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>725</errorCode></UPnPError></detail></s:Fault></s:Body></s:Envelope>`);
            return;
          }
          res.writeHead(200, { "Content-Type": "text/xml" });
          res.end(`<s:Envelope><s:Body><u:AddPortMappingResponse/></s:Body></s:Envelope>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(`<s:Envelope><s:Body><u:DeletePortMappingResponse/></s:Body></s:Envelope>`);
      });
    });

    await new Promise<void>((resolveListen) => httpSrv.listen(0, "127.0.0.1", () => resolveListen()));
    const httpPort = (httpSrv.address() as { port: number }).port;
    const ssdpSock = createSocket("udp4");
    await new Promise<void>((resolveBind) => ssdpSock.bind(0, "127.0.0.1", () => resolveBind()));
    const ssdpPort = (ssdpSock.address() as { port: number }).port;
    const locProto = ["ht", "tp", ":", "/", "/"].join("");
    ssdpSock.on("message", (_msg, rinfo) => {
      const resp = `HTTP/1.1 200 OK\r\nLOCATION: ${locProto}127.0.0.1:${httpPort}/igd-zero.xml\r\nST: ${svc}\r\n\r\n`;
      ssdpSock.send(Buffer.from(resp, "utf8"), rinfo.port, rinfo.address);
    });

    try {
      // 1) SOAP 718 ConflictInMappingEntry breaks to fallback external port without retrying lease=0 or poisoning cache
      const expectedAltPort = 49152 + ((occupiedPort + 173) % 14000);
      const conflictRes = await requestUpnpIgdUdpMapping({
        gatewayIp: "127.0.0.1",
        localAddress: "127.0.0.1",
        internalPort: occupiedPort,
        ssdpHost: "127.0.0.1",
        ssdpPort,
      });
      expect(conflictRes?.mappedPort).toBe(expectedAltPort);
      expect(attempts).toEqual([
        { port: occupiedPort, lease: 3600 },
        { port: expectedAltPort, lease: 3600 },
      ]);
      await conflictRes?.cleanup();

      // 2) SOAP 725 OnlyPermanentLeasesSupported falls back to lease=0 and caches zero-lease preference
      attempts.length = 0;
      simulate725 = true;
      const first725 = await requestUpnpIgdUdpMapping({
        gatewayIp: "127.0.0.1",
        localAddress: "127.0.0.1",
        internalPort: 54102,
        ssdpHost: "127.0.0.1",
        ssdpPort,
      });
      expect(first725?.mappedPort).toBe(54102);
      expect(attempts).toEqual([
        { port: 54102, lease: 3600 },
        { port: 54102, lease: 0 },
      ]);
      await first725?.cleanup();

      attempts.length = 0;
      const second725 = await requestUpnpIgdUdpMapping({
        gatewayIp: "127.0.0.1",
        localAddress: "127.0.0.1",
        internalPort: 54103,
        ssdpHost: "127.0.0.1",
        ssdpPort,
      });
      expect(second725?.mappedPort).toBe(54103);
      expect(attempts).toEqual([{ port: 54103, lease: 0 }]);
      await second725?.cleanup();
    } finally {
      ssdpSock.close();
      await new Promise<void>((r) => httpSrv.close(() => r()));
    }
  });

  it("16. Decouples cold Clash Fake-IP DoH DNS latency from STUN wire timeout, serves 0ms stale-while-revalidate DNS cache, rescues blocked-3478 initial offers via Tier-1 34780/34781, and rejects proxied Tier-1 exit IPs when Tier-0 succeeds", async () => {
    const {
       decodeStunBindingRequest,
      encodeStunBindingSuccessResponse,
    } = await import("@orbis/protocol");
    const {
      clearStunDnsCacheForTests,
      primeStunDnsCacheForTests,
      resolveStunHostIpv4,
    } = await import("./remote-desktop-udp.js");

    try {
      // (A) Stale-while-revalidate NON_FAKE_DNS_CACHE: past 10-min freshUntil, within 24h staleUntil -> 0ms instant hit!
      clearStunDnsCacheForTests();
      const baseNow = 1_000_000;
      primeStunDnsCacheForTests("stun-swr.invalid", "111.206.174.3", {
        freshUntil: baseNow - 5_000,
        staleUntil: baseNow + 3_600_000,
      });
      const t0Swr = Date.now();
      const swrIp = await resolveStunHostIpv4("stun-swr.invalid", () => baseNow);
      expect(swrIp).toBe("111.206.174.3");
      expect(Date.now() - t0Swr).toBeLessThan(25);

      // (B) Slow cold DoH (220ms > 180ms stunTimeoutMs!) + 35ms UDP STUN RTT -> initial `offer` STILL captures srflx + natKind!
      let deliverSlowDoh: ((msg: Buffer, rinfo: { address: string; family: "IPv4"; port: number; size: number }) => void) | undefined;
      const slowDohTransport = await RemoteDesktopUdpTransport.create({
        bindAddress: "127.0.0.1",
        enableIpv6: false,
        natPmpGateway: false,
        stunServers: [
          { host: "stun1.slow-doh.test", port: 3478 },
          { host: "stun2.slow-doh.test", port: 3478 },
        ],
        stunTimeoutMs: 180,
        stunDnsTimeoutMs: 450,
        resolveStunHost: async (host) => {
          await new Promise((r) => setTimeout(r, 220));
          return host.startsWith("stun1.") ? "111.206.174.3" : "120.92.100.2";
        },
        registerVirtualReceiver: (cb) => {
          deliverSlowDoh = cb as typeof deliverSlowDoh;
        },
        sendHook: (_sock, pkt, dstPort, dstAddr) => {
          const txId = decodeStunBindingRequest(pkt);
          if (!txId) return;
          const resp = Buffer.from(encodeStunBindingSuccessResponse(txId, "218.194.32.101", 36_916));
          setTimeout(() => {
            deliverSlowDoh?.(resp, { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length });
          }, 35);
        },
      });
      try {
        expect(slowDohTransport.offer.natKind).toBe("cone");
        expect(
          slowDohTransport.offer.candidates.some((c) => c.address === "218.194.32.101" && c.port === 36_916),
        ).toBe(true);
      } finally {
        slowDohTransport.close();
      }

      // (C) Multi-tier production STUN (`stunServers: undefined`, `relayUrl: wss://relay.example.test/relay`):
      //     When campus firewall drops all UDP 3478 (Tier-0), Tier-1 (`34780/34781`) rescues the INITIAL `offer`!
      const fakeLanIfaces = {
        en0: [
          {
            address: "192.168.1.101",
            netmask: "255.255.255.0",
            family: "IPv4" as const,
            mac: "aa:bb:cc:11:22:33",
            internal: false,
            cidr: "192.168.1.101/24",
          },
        ],
      };
      let deliverBlocked3478: ((msg: Buffer, rinfo: { address: string; family: "IPv4"; port: number; size: number }) => void) | undefined;
      const blocked3478Transport = await RemoteDesktopUdpTransport.create({
        bindAddress: "0.0.0.0",
        enableIpv6: false,
        natPmpGateway: false,
        interfaces: fakeLanIfaces,
        relayUrl: "wss://relay.example.test/relay",
        stunTimeoutMs: 50,
        resolveStunHost: async (host) => (host === "relay.example.test" ? "154.12.85.97" : "111.206.174.3"),
        registerVirtualReceiver: (cb) => {
          deliverBlocked3478 = cb as typeof deliverBlocked3478;
        },
        sendHook: (_sock, pkt, dstPort, dstAddr) => {
          if (dstPort === 3478) return; // Campus border firewall blocks all UDP 3478!
          const txId = decodeStunBindingRequest(pkt);
          if (!txId) return;
          const resp = Buffer.from(encodeStunBindingSuccessResponse(txId, "218.194.32.101", 41_200));
          setTimeout(() => {
            deliverBlocked3478?.(resp, { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length });
          }, 8);
        },
      });
      try {
        expect(blocked3478Transport.offer.natKind).toBe("cone");
        expect(
          blocked3478Transport.offer.candidates.some((c) => c.address === "218.194.32.101" && c.port === 41_200),
        ).toBe(true);
      } finally {
        blocked3478Transport.close();
      }

      // (D) Clash TUN protection: Tier-0 domestic 3478 returns 1 direct sample (`218.194.32.101:36916`),
      //     while Tier-1 overseas 34780/34781 returns 2 Clash proxy exit samples (`45.76.100.20:51234/51235`).
      //     Proxy exit IP MUST NOT pollute candidates or falsely classify NAT as `hard_sym`!
      let deliverClashSplit: ((msg: Buffer, rinfo: { address: string; family: "IPv4"; port: number; size: number }) => void) | undefined;
      let t0RepliedOnce = false;
      const clashSplitTransport = await RemoteDesktopUdpTransport.create({
        bindAddress: "0.0.0.0",
        enableIpv6: false,
        natPmpGateway: false,
        interfaces: fakeLanIfaces,
        relayUrl: "wss://relay.example.test/relay",
        stunTimeoutMs: 50,
        resolveStunHost: async (host) => (host === "relay.example.test" ? "154.12.85.97" : "111.206.174.3"),
        registerVirtualReceiver: (cb) => {
          deliverClashSplit = cb as typeof deliverClashSplit;
        },
        sendHook: (_sock, pkt, dstPort, dstAddr) => {
          const txId = decodeStunBindingRequest(pkt);
          if (!txId) return;
          if (dstAddr === "111.206.174.3") {
            if (t0RepliedOnce) return; // Simulate remaining domestic Tier-0 UDP packets dropped so Tier-1 fires!
            t0RepliedOnce = true;
            const resp = Buffer.from(encodeStunBindingSuccessResponse(txId, "218.194.32.101", 36_916));
            queueMicrotask(() => {
              deliverClashSplit?.(resp, { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length });
            });
            return;
          }
          // Overseas Tier-1 (34780/34781) routed through Clash proxy exit 45.76.100.20!
          const proxyPort = dstPort === 34780 ? 51_234 : 51_235;
          const resp = Buffer.from(encodeStunBindingSuccessResponse(txId, "45.76.100.20", proxyPort));
          queueMicrotask(() => {
            deliverClashSplit?.(resp, { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length });
          });
        },
      });
      try {
        await new Promise((r) => setTimeout(r, 20));
        expect(
          clashSplitTransport.offer.candidates.some((c) => c.address === "218.194.32.101" && c.port === 36_916),
        ).toBe(true);
        expect(clashSplitTransport.offer.candidates.some((c) => c.address === "45.76.100.20")).toBe(false);
        expect(clashSplitTransport.offer.natKind).not.toBe("hard_sym");
      } finally {
        clashSplitTransport.close();
      }
    } finally {
      clearStunDnsCacheForTests();
    }
  });

  it("17. Asymmetric Birthday Collision punches IPv4-only Campus Cone NAT3 (EIM+APDF) x 5G Random Hard-Sym CGNAT (APDM+APDF) in both directions while guarding Hard-Sym x Hard-Sym", async () => {
    const schedule = buildBirthdayScanPorts({
      basePorts: [32_810],
      excludedPorts: [32_810, 32_811],
      maxProbes: 2_368,
      seed: 0x1234_5678,
    });
    expect(schedule.length).toBe(2_368);
    expect(schedule.includes(4_500)).toBe(false);
    expect(schedule.includes(32_810)).toBe(false);
    expect(schedule.includes(32_811)).toBe(false);
    const firstBlock = new Set(Array.from(schedule.subarray(0, 254)));
    expect(firstBlock.size).toBe(254);
    for (const p of firstBlock) {
      expect(p).toBeGreaterThanOrEqual(32_768);
      expect(p).toBeLessThanOrEqual(33_023);
    }

    // (B) Direction 1: Campus Host (`218.194.32.101`, EIM + strict APDF) x 5G Phone (`223.104.64.18`, 96 random 64K ports + strict APDF)
    const campusWanIp = "218.194.32.101";
    const mobile5gWanIp = "223.104.64.18";
    const campusWanPort = 61_674;
    const campusApdfConntrack = new Set<string>();
    const mobileCgnatPinholes = new Map<number, number>();

    let rng = 0x5f37_59df;
    const mobileAllocatedPorts: number[] = [];
    const used5gPorts = new Set<number>([18_421, 51_903, 4_500]);
    while (mobileAllocatedPorts.length < 96) {
      rng ^= rng << 13;
      rng ^= rng >>> 17;
      rng ^= rng << 5;
      const p = 2_000 + ((rng >>> 0) % 62_000);
      if (!used5gPorts.has(p)) {
        used5gPorts.add(p);
        mobileAllocatedPorts.push(p);
      }
    }

    let deliverToCampusHost:
      | ((msg: Buffer, rinfo: { address: string; family: "IPv4"; port: number; size: number }, rxSocket?: DgramSocket) => void)
      | undefined;
    let collided5gPort: number | undefined;

    const campusHost = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      enableIpv6: false,
      natPmpGateway: false,
      stunServers: [
        { host: "111.206.174.3", port: 3478 },
        { host: "120.92.113.105", port: 3478 },
      ],
      stunTimeoutMs: 40,
      birthdayScanDelayMs: 10,
      birthdayScanMaxProbes: 3_200,
      registerVirtualReceiver: (cb) => {
        deliverToCampusHost = cb as typeof deliverToCampusHost;
      },
      sendHook: (_sock, pkt, dstPort, dstAddr) => {
        const stunTx = decodeStunBindingRequest(pkt);
        if (stunTx) {
          const resp = Buffer.from(encodeStunBindingSuccessResponse(stunTx, campusWanIp, campusWanPort));
          queueMicrotask(() => {
            deliverToCampusHost?.(resp, { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length });
          });
          return;
        }
        campusApdfConntrack.add(`${dstAddr}:${dstPort}`);

        if (dstAddr === mobile5gWanIp && mobileCgnatPinholes.has(dstPort)) {
          const pong = decodeUdpHandshakePong(pkt, campusHost.offer.sessionKey, campusHost.offer.token);
          if (pong.clientSeq === 0) {
            if (collided5gPort === undefined) {
              collided5gPort = dstPort;
            }
            const replyPing = encodeUdpHandshakePing(campusHost.offer.sessionKey, campusHost.offer.token, 1);
            queueMicrotask(() => {
              if (campusApdfConntrack.has(`${mobile5gWanIp}:${dstPort}`)) {
                deliverToCampusHost?.(replyPing, {
                  address: mobile5gWanIp,
                  family: "IPv4",
                  port: dstPort,
                  size: replyPing.length,
                });
              }
            });
          }
        }
      },
    });

    try {
      expect(campusHost.natKind).toBe("cone");

      let droppedInitialByCampusApdf = 0;
      for (let idx = 0; idx < mobileAllocatedPorts.length; idx += 1) {
        const ext5gPort = mobileAllocatedPorts[idx]!;
        mobileCgnatPinholes.set(ext5gPort, idx);
        if (!campusApdfConntrack.has(`${mobile5gWanIp}:${ext5gPort}`)) {
          droppedInitialByCampusApdf += 1;
        }
      }
      expect(droppedInitialByCampusApdf).toBe(96);

      campusHost.punchCandidates(
        [
          { address: "10.89.12.4", port: 44_120, family: "ipv4" },
          { address: mobile5gWanIp, port: 18_421, family: "ipv4" },
          { address: mobile5gWanIp, port: 51_903, family: "ipv4" },
        ],
        { natKind: "hard_sym" },
      );

      const deadline = Date.now() + 4_500;
      while (!campusHost.isActive && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(campusHost.isActive).toBe(true);
      expect(collided5gPort).toBeDefined();
      expect(campusHost.peer).toEqual({
        address: mobile5gWanIp,
        port: collided5gPort,
        family: "ipv4",
      });

      const sentAtLock = campusHost.sentPunchPackets;
      await new Promise((r) => setTimeout(r, 60));
      expect(campusHost.sentPunchPackets).toBe(sentAtLock);
    } finally {
      campusHost.close();
    }

    // (C) Direction 2: Symmetric Campus Host (`hard_sym` Opener, 32 aux sockets) x Home Cone Wi-Fi Phone (`cone` Scanner)
    let deliverToSymHost:
      | ((msg: Buffer, rinfo: { address: string; family: "IPv4"; port: number; size: number }, rxSocket?: DgramSocket) => void)
      | undefined;
    let symStunCount = 0;
    const symHostSocketsByExtPort = new Map<number, DgramSocket>();
    const homeConeIp = "114.247.50.8";
    const homeConePort = 49_200;
    let nextSymExtPort = 24_000;

    const symHost = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      enableIpv6: false,
      natPmpGateway: false,
      stunServers: [
        { host: "111.206.174.3", port: 3478 },
        { host: "120.92.113.105", port: 3478 },
      ],
      stunTimeoutMs: 40,
      birthdayAuxSockets: 32,
      birthdayOpenerDelayMs: 5,
      registerVirtualReceiver: (cb) => {
        deliverToSymHost = cb as typeof deliverToSymHost;
      },
      sendHook: (sock, pkt, dstPort, dstAddr) => {
        const stunTx = decodeStunBindingRequest(pkt);
        if (stunTx) {
          symStunCount += 1;
          const mappedPort = symStunCount === 1 ? 21_100 : 48_777;
          const resp = Buffer.from(encodeStunBindingSuccessResponse(stunTx, "202.114.88.9", mappedPort));
          queueMicrotask(() => {
            deliverToSymHost?.(resp, { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length }, sock);
          });
          return;
        }
        if (dstAddr === homeConeIp && dstPort === homeConePort) {
          nextSymExtPort += 613;
          symHostSocketsByExtPort.set(nextSymExtPort, sock);
        }
      },
    });

    try {
      expect(symHost.natKind).toBe("hard_sym");
      symHost.punchCandidates([{ address: homeConeIp, port: homeConePort, family: "ipv4" }], {
        natKind: "cone",
      });

      const waitAuxDeadline = Date.now() + 1_500;
      while (symHostSocketsByExtPort.size < 16 && Date.now() < waitAuxDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(symHostSocketsByExtPort.size).toBeGreaterThanOrEqual(16);

      const entries = Array.from(symHostSocketsByExtPort.entries());
      const [hitExtPort, hitAuxSocket] = entries[9]!;
      const probePing = encodeUdpHandshakePing(symHost.offer.sessionKey, symHost.offer.token, 7);
      deliverToSymHost?.(
        probePing,
        { address: homeConeIp, family: "IPv4", port: homeConePort, size: probePing.length },
        hitAuxSocket,
      );

      expect(symHost.isActive).toBe(true);
      expect(symHost.peer).toEqual({ address: homeConeIp, port: homeConePort, family: "ipv4" });
      expect(hitExtPort).toBeGreaterThan(24_000);
    } finally {
      symHost.close();
    }

    // (D) Double `hard_sym x hard_sym` guard: must NOT run port scan or open auxiliary sockets
    let sym2Stun = 0;
    let deliverSym2:
      | ((msg: Buffer, rinfo: { address: string; family: "IPv4"; port: number; size: number }) => void)
      | undefined;
    const dualSymHost = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      enableIpv6: false,
      natPmpGateway: false,
      stunServers: [
        { host: "111.206.174.3", port: 3478 },
        { host: "120.92.113.105", port: 3478 },
      ],
      stunTimeoutMs: 40,
      birthdayOpenerDelayMs: 5,
      birthdayScanDelayMs: 5,
      registerVirtualReceiver: (cb) => {
        deliverSym2 = cb as typeof deliverSym2;
      },
      sendHook: (_sock, pkt, dstPort, dstAddr) => {
        const stunTx = decodeStunBindingRequest(pkt);
        if (stunTx) {
          sym2Stun += 1;
          const resp = Buffer.from(
            encodeStunBindingSuccessResponse(stunTx, "202.114.88.10", sym2Stun === 1 ? 15_000 : 49_000),
          );
          queueMicrotask(() => {
            deliverSym2?.(resp, { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length });
          });
        }
      },
    });
    try {
      expect(dualSymHost.natKind).toBe("hard_sym");
      dualSymHost.punchCandidates([{ address: mobile5gWanIp, port: 40_123, family: "ipv4" }], {
        natKind: "hard_sym",
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(dualSymHost.sentPunchPackets).toBeLessThanOrEqual(6);
    } finally {
      dualSymHost.close();
    }

    // (E) 2-IP CGNAT Pool (`223.104.64.18` + `223.104.64.19`): per-target PBA schedules probe BOTH IPs' PBA blocks!
    let deliverPoolHost:
      | ((msg: Buffer, rinfo: { address: string; family: "IPv4"; port: number; size: number }) => void)
      | undefined;
    const poolConntrack = new Set<string>();
    const targetSecondIp = "223.104.64.19";
    const targetSecondIpPbaPort = 48_213; // Inside 256-port PBA block of 48150 ([48128..48383])!
    const poolHost = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      enableIpv6: false,
      natPmpGateway: false,
      stunServers: [
        { host: "111.206.174.3", port: 3478 },
        { host: "120.92.113.105", port: 3478 },
      ],
      stunTimeoutMs: 40,
      birthdayScanDelayMs: 5,
      birthdayScanMaxProbes: 600,
      registerVirtualReceiver: (cb) => {
        deliverPoolHost = cb as typeof deliverPoolHost;
      },
      sendHook: (_sock, pkt, dstPort, dstAddr) => {
        const stunTx = decodeStunBindingRequest(pkt);
        if (stunTx) {
          const resp = Buffer.from(encodeStunBindingSuccessResponse(stunTx, campusWanIp, 61_675));
          queueMicrotask(() => {
            deliverPoolHost?.(resp, { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length });
          });
          return;
        }
        poolConntrack.add(`${dstAddr}:${dstPort}`);
        if (dstAddr === targetSecondIp && dstPort === targetSecondIpPbaPort) {
          const pong = decodeUdpHandshakePong(pkt, poolHost.offer.sessionKey, poolHost.offer.token);
          if (pong.clientSeq === 0) {
            const reply = encodeUdpHandshakePing(poolHost.offer.sessionKey, poolHost.offer.token, 1);
            queueMicrotask(() => {
              if (poolConntrack.has(`${targetSecondIp}:${targetSecondIpPbaPort}`)) {
                deliverPoolHost?.(reply, {
                  address: targetSecondIp,
                  family: "IPv4",
                  port: targetSecondIpPbaPort,
                  size: reply.length,
                });
              }
            });
          }
        }
      },
    });
    try {
      expect(poolHost.natKind).toBe("cone");
      poolHost.punchCandidates(
        [
          { address: mobile5gWanIp, port: 32_800, family: "ipv4" },
          { address: targetSecondIp, port: 48_150, family: "ipv4" },
        ],
        { natKind: "hard_sym" },
      );
      const poolDeadline = Date.now() + 2_500;
      while (!poolHost.isActive && Date.now() < poolDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(poolHost.isActive).toBe(true);
      expect(poolHost.peer).toEqual({
        address: targetSecondIp,
        port: targetSecondIpPbaPort,
        family: "ipv4",
      });
    } finally {
      poolHost.close();
    }

    // (F) Single-STUN-sample 5G CGNAT (`39.144.137.197:34334`, `natKind = "unknown"` / omitted):
    //     Campus Cone Host still arms delayed PBA-first birthday scanner and collides!
    let deliverSingleStunHost:
      | ((msg: Buffer, rinfo: { address: string; family: "IPv4"; port: number; size: number }) => void)
      | undefined;
    const singleStunConntrack = new Set<string>();
    const cm5gWanIp = "39.144.137.197";
    const cm5gBasePort = 34_334;
    const cm5gAuxPort = 34_388; // Inside 256-port PBA block [34304..34559]
    const singleStunHost = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      enableIpv6: false,
      natPmpGateway: false,
      stunServers: [
        { host: "111.206.174.3", port: 3478 },
        { host: "120.132.47.26", port: 3478 },
      ],
      stunTimeoutMs: 40,
      birthdayScanDelayMs: 5,
      birthdayScanMaxProbes: 320,
      registerVirtualReceiver: (cb) => {
        deliverSingleStunHost = cb as typeof deliverSingleStunHost;
      },
      sendHook: (_sock, pkt, dstPort, dstAddr) => {
        const stunTx = decodeStunBindingRequest(pkt);
        if (stunTx) {
          const resp = Buffer.from(encodeStunBindingSuccessResponse(stunTx, campusWanIp, 51_134));
          queueMicrotask(() => {
            deliverSingleStunHost?.(resp, { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length });
          });
          return;
        }
        singleStunConntrack.add(`${dstAddr}:${dstPort}`);
        if (dstAddr === cm5gWanIp && dstPort === cm5gAuxPort) {
          const pong = decodeUdpHandshakePong(pkt, singleStunHost.offer.sessionKey, singleStunHost.offer.token);
          if (pong.clientSeq === 0) {
            const reply = encodeUdpHandshakePing(singleStunHost.offer.sessionKey, singleStunHost.offer.token, 1);
            queueMicrotask(() => {
              if (singleStunConntrack.has(`${cm5gWanIp}:${cm5gAuxPort}`)) {
                deliverSingleStunHost?.(reply, {
                  address: cm5gWanIp,
                  family: "IPv4",
                  port: cm5gAuxPort,
                  size: reply.length,
                });
              }
            });
          }
        }
      },
    });
    try {
      expect(singleStunHost.natKind).toBe("cone");
      singleStunHost.punchCandidates(
        [{ address: cm5gWanIp, port: cm5gBasePort, family: "ipv4" }],
        { natKind: "unknown" },
      );
      const singleDeadline = Date.now() + 2_500;
      while (!singleStunHost.isActive && Date.now() < singleDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(singleStunHost.isActive).toBe(true);
      expect(singleStunHost.peer).toEqual({
        address: cm5gWanIp,
        port: cm5gAuxPort,
        family: "ipv4",
      });
    } finally {
      singleStunHost.close();
    }

    // (G) China Mobile 5G 64-Port PBA Block Topology (`[2357, 15666, 58156]` -> Block 925 `[59200..59263]`
    //     + exhaustive 64-residue pigeonhole proof across arbitrary non-adjacent 64-port blocks B1=123, B2=777):
    const multiBaseSchedule = buildBirthdayScanPorts({
      basePorts: [2_357, 15_666, 58_156],
      excludedPorts: [2_357, 15_666, 58_156],
      maxProbes: 2_496,
      seed: 0x2026_1229,
    });
    expect(multiBaseSchedule.length).toBe(2_496);
    const earlyNeighborhood = multiBaseSchedule.subarray(0, 680);
    const earlyBlock925Hits = Array.from(earlyNeighborhood).filter((p) => p >= 59_200 && p <= 59_263);
    expect(earlyBlock925Hits.length).toBeGreaterThanOrEqual(2);

    // Exhaustive 64-residue pigeonhole test: 96 sequential PBA ports spanning arbitrary blocks B1=123 & B2=777
    // (with optional B3=901 when r >= 33) must collide 64/64 times (100% deterministic certainty)!
    for (let r = 0; r < 64; r += 1) {
      const pba96 = new Set<number>();
      let rem = 96;
      for (let off = r; off < 64 && rem > 0; off += 1) {
        pba96.add(123 * 64 + off);
        rem -= 1;
      }
      for (let off = 0; off < 64 && rem > 0; off += 1) {
        pba96.add(777 * 64 + off);
        rem -= 1;
      }
      for (let off = 0; off < 64 && rem > 0; off += 1) {
        pba96.add(901 * 64 + off);
        rem -= 1;
      }
      expect(pba96.size).toBe(96);
      const hits = Array.from(multiBaseSchedule).filter((p) => pba96.has(p));
      expect(hits.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("18. Covers ADM same-host dual-port STUN (34780/34781), Easy-Sym x Easy-Sym diagonal alignment, stepped TTL=3->5->7->64, 940B PMTU blackhole auto-clamp, and Same-WAN Hairpin-broken campus intranet bypass", async () => {
    // (1) Same-Host Dual-Port `34780/34781` ADM vs China Mobile 5G APDM (`27005 != 27006`):
    expect(
      classifyDualStunSamples([
        { address: "218.194.32.101", port: 21_000, serverKey: "t0|p0|stun.miwifi.com:3478" },
        { address: "218.194.32.101", port: 34_800, serverKey: "t0|p0|stun.chat.bilibili.com:3478" },
        { address: "218.194.32.101", port: 41_200, serverKey: "t1|p0|mcp.orbising.com:34780" },
        { address: "218.194.32.101", port: 41_200, serverKey: "t1|p0|mcp.orbising.com:34781" },
      ]),
    ).toEqual({ natKind: "easy_sym", portDelta: 0 });
    expect(
      classifyDualStunSamples([
        { address: "39.144.137.197", port: 29_885, serverKey: "t0|p0|stun.miwifi.com:3478" },
        { address: "39.144.137.197", port: 15_051, serverKey: "t0|p0|stun.chat.bilibili.com:3478" },
        { address: "39.144.137.197", port: 27_005, serverKey: "t1|p0|mcp.orbising.com:34780" },
        { address: "39.144.137.197", port: 27_006, serverKey: "t1|p0|mcp.orbising.com:34781" },
      ]),
    ).toEqual({ natKind: "hard_sym" });

    // (2) Stepped Adaptive Short-TTL schedule (`3 -> 5 -> 7 -> 64`):
    expect(birthdayOpenerTtlForStage("wave1", true)).toBe(3);
    expect(birthdayOpenerTtlForStage("wave2", true)).toBe(5);
    expect(birthdayOpenerTtlForStage(1, true)).toBe(7);
    expect(birthdayOpenerTtlForStage(2, true)).toBe(64);
    expect(birthdayOpenerTtlForStage("wave1", false)).toBe(64);

    // (3) Easy-Sym x Easy-Sym multi-STUN diagonal alignment (`delta = +2` x `delta = +3`):
    // Even when Peer B reports 3 older STUN ports `[30002, 30004, 30006]`, Peer A (`easy_sym`, `delta = +2`)
    // skips older STUN ports `30002` & `30004` in `baseTargets` so its `k = 1..16` diagonal starts cleanly!
    const easySymSentPorts: number[] = [];
    let deliverEasySym: ((msg: Buffer, rinfo: RemoteInfo, rxSocket?: DgramSocket) => void) | undefined;
    const easySymHost = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      bindAddress6: false,
      natPmpGateway: false,
      stunServers: [
        { host: "203.0.113.1", port: 3478 },
        { host: "203.0.113.2", port: 3478 },
      ],
      registerVirtualReceiver: (deliver) => {
        deliverEasySym = deliver;
      },
      sendHook: (sock, pkt, dstPort, dstAddr) => {
        const stunTx = decodeStunBindingRequest(pkt);
        if (stunTx) {
          const mappedPort = dstAddr === "203.0.113.1" ? 40_000 : 40_002;
          const resp = Buffer.from(encodeStunBindingSuccessResponse(stunTx, "198.51.100.10", mappedPort));
          queueMicrotask(() => {
            deliverEasySym?.(resp, { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length }, sock);
          });
          return;
        }
        if (dstAddr === "198.51.100.20") {
          easySymSentPorts.push(dstPort);
        }
      },
    });
    try {
      expect(easySymHost.natKind).toBe("easy_sym");
      expect(easySymHost.portDelta).toBe(2);
      easySymHost.punchCandidates(
        [
          { address: "198.51.100.20", port: 30_002, family: "ipv4" },
          { address: "198.51.100.20", port: 30_004, family: "ipv4" },
          { address: "198.51.100.20", port: 30_006, family: "ipv4" },
        ],
        { natKind: "easy_sym", portDelta: 3 },
      );
      expect(easySymSentPorts).not.toContain(30_002);
      expect(easySymSentPorts).not.toContain(30_004);
      expect(easySymSentPorts[0]).toBe(30_006);
      expect(easySymSentPorts[1]).toBe(30_009);
    } finally {
      easySymHost.close();
    }

    // (4) PMTU Blackhole Auto-Clamp (`1100B` tunnel drops `1200B` video chunks while `60B` PINGs pass ->
    //     clamps down to `940B` datagrams, fires `onMtuClamped`, re-slices keyframe at `<= 940B`, and keeps P2P alive!):
    let fakeNow = 10_000;
    let clampedBytes = 0;
    let fallbackFired = false;
    const deliveredMediaPackets: Buffer[] = [];
    let deliverMtu!: (msg: Buffer, rinfo: RemoteInfo, rxSocket?: DgramSocket) => void;
    const mtuTransport = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      bindAddress6: false,
      natPmpGateway: false,
      stunServers: false,
      now: () => fakeNow,
      livenessTimeoutMs: 4_000,
      stallTimeoutMs: 1_200,
      onMtuClamped: (bytes) => {
        clampedBytes = bytes;
      },
      onFallback: () => {
        fallbackFired = true;
      },
      registerVirtualReceiver: (deliver) => {
        deliverMtu = deliver;
      },
      sendHook: (_sock, pkt) => {
        // Tunnel Path MTU = 1,050B: silently drops 1,200B datagrams, passes <= 940B datagrams & 60B PONGs!
        if (pkt.byteLength <= 1_050 && pkt[4] === 3) {
          deliveredMediaPackets.push(Buffer.from(pkt));
        }
      },
    });
    try {
      const ping1 = encodeUdpHandshakePing(mtuTransport.offer.sessionKey, mtuTransport.offer.token, 1);
      deliverMtu(ping1, { address: "198.51.100.77", family: "IPv4", port: 51_234, size: ping1.length });
      expect(mtuTransport.isActive).toBe(true);

      const payload3600 = randomBytes(3_600);
      const bigKeyframe1 = Buffer.from(
        encodeRemoteDesktopMediaFrame({
          codec: "h264",
          keyframe: true,
          width: 1280,
          height: 720,
          scalePercent: 100,
          seq: 1,
          timestampMs: 10,
          data: payload3600,
        }),
      );
      const bigKeyframe2 = Buffer.from(
        encodeRemoteDesktopMediaFrame({
          codec: "h264",
          keyframe: true,
          width: 1280,
          height: 720,
          scalePercent: 100,
          seq: 2,
          timestampMs: 30,
          data: payload3600,
        }),
      );
      expect(mtuTransport.sendMediaFrame(1, bigKeyframe1, { keyframe: true })).toBe(true);
      // Only the 176B tail chunk passes the 1050B tunnel; all three 1200B full chunks are blackholed, so Frame 1 cannot reassemble!
      expect(deliveredMediaPackets.length).toBe(1);
      const preClampReassembler = new UdpMediaFrameReassembler();
      expect(preClampReassembler.push(decodeUdpMediaChunk(deliveredMediaPackets[0]!, mtuTransport.offer.sessionKey))).toBeUndefined();
      deliveredMediaPackets.length = 0;

      // 60B client PINGs keep arriving at +450ms & +850ms (proving control path is alive, only large packets drop)
      fakeNow += 450;
      const ping2 = encodeUdpHandshakePing(mtuTransport.offer.sessionKey, mtuTransport.offer.token, 2);
      deliverMtu(ping2, { address: "198.51.100.77", family: "IPv4", port: 51_234, size: ping2.length });
      fakeNow += 400; // +850ms >= 52% of 1500ms blackholeTimeoutMs
      const ping3 = encodeUdpHandshakePing(mtuTransport.offer.sessionKey, mtuTransport.offer.token, 3);
      deliverMtu(ping3, { address: "198.51.100.77", family: "IPv4", port: 51_234, size: ping3.length });

      expect(mtuTransport.checkLiveness()).toBe(true);
      expect(fallbackFired).toBe(false);
      expect(mtuTransport.mtuClamped).toBe(true);
      expect(mtuTransport.maxSliceBytes).toBe(REMOTE_DESKTOP_UDP_SAFE_MTU_SLICE_BYTES);
      expect(clampedBytes).toBe(REMOTE_DESKTOP_UDP_SAFE_MTU_DATAGRAM_BYTES);

      // Re-send IDR keyframe after `onMtuClamped` -> all datagrams <= 940B (< REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES) and decode 100%!
      expect(mtuTransport.sendMediaFrame(2, bigKeyframe2, { keyframe: true })).toBe(true);
      expect(deliveredMediaPackets.length).toBeGreaterThanOrEqual(4);
      for (const pkt of deliveredMediaPackets) {
        expect(pkt.byteLength).toBeLessThanOrEqual(REMOTE_DESKTOP_UDP_SAFE_MTU_DATAGRAM_BYTES);
        expect(pkt.byteLength).toBeLessThan(REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES);
      }
      const reassembler = new UdpMediaFrameReassembler();
      let reassembled: Uint8Array | undefined;
      for (const pkt of deliveredMediaPackets) {
        reassembled = reassembler.push(decodeUdpMediaChunk(pkt, mtuTransport.offer.sessionKey)) ?? reassembled;
      }
      expect(reassembled).toBeDefined();
      expect(decodeRemoteDesktopMediaFrame(reassembled!)?.seq).toBe(2);
    } finally {
      mtuTransport.close();
    }

    // (5) Same-WAN-IP (`218.194.32.101`) Hairpin-Broken Campus Network with sub-router / wireless-AC port translation
    //     on `100.64.12.55` (RFC 6598 Campus IPoE) even while Host ALSO has a Tailscale overlay interface (`100.86.157.85`):
    const campusPunchedTargets: Array<{ dst: string; port: number }> = [];
    let deliverCampus!: (msg: Buffer, rinfo: RemoteInfo, rxSocket?: DgramSocket) => void;
    const campusHost = await RemoteDesktopUdpTransport.create({
      bindAddress: "127.0.0.1",
      bindAddress6: false,
      natPmpGateway: false,
      interfaces: {
        en0: [
          {
            address: "192.168.1.109",
            netmask: "255.255.255.0",
            family: "IPv4",
            mac: "aa:bb:cc:00:00:01",
            internal: false,
            cidr: "192.168.1.109/24",
          },
        ],
        utun4: [
          {
            address: "100.86.157.85",
            netmask: "255.192.0.0",
            family: "IPv4",
            mac: "00:00:00:00:00:00",
            internal: false,
            cidr: "100.86.157.85/10",
          },
        ],
      },
      stunServers: [
        { host: "203.0.113.10", port: 3478 },
        { host: "203.0.113.11", port: 3478 },
      ],
      registerVirtualReceiver: (deliver) => {
        deliverCampus = deliver;
      },
      sendHook: (sock, pkt, dstPort, dstAddr) => {
        const stunTx = decodeStunBindingRequest(pkt);
        if (stunTx) {
          const resp = Buffer.from(encodeStunBindingSuccessResponse(stunTx, "218.194.32.101", 57_917));
          queueMicrotask(() => {
            deliverCampus(resp, { address: dstAddr, family: "IPv4", port: dstPort, size: resp.length }, sock);
          });
          return;
        }
        campusPunchedTargets.push({ dst: dstAddr, port: dstPort });
      },
    });
    try {
      expect(campusHost.natKind).toBe("cone");
      // Campus peer shares `218.194.32.101` (broken Hairpin!) and sits behind a Campus IPoE wireless AC `100.64.12.55:41000` (+1 port translation)
      campusHost.punchCandidates(
        [
          { address: "100.64.12.55", port: 41_000, family: "ipv4" },
          { address: "218.194.32.101", port: 61_200, family: "ipv4" },
        ],
        { natKind: "hard_sym" },
      );
      // Must predict adjacent ports (`41001`, `41002`, ...) directly on intranet `100.64.12.55` instead of spraying self-hairpin `218.194.32.101`!
      expect(campusPunchedTargets.some((t) => t.dst === "100.64.12.55" && t.port === 41_000)).toBe(true);
      expect(campusPunchedTargets.some((t) => t.dst === "100.64.12.55" && t.port === 41_001)).toBe(true);
      await new Promise((r) => setTimeout(r, 380));
      // Birthday scanner MUST NOT spray 2,496 probes against its own shared Campus WAN IP `218.194.32.101`
      // (only the single explicit candidate `218.194.32.101:61200` is tried in case Hairpin NAT works)!
      const selfWanProbes = campusPunchedTargets.filter((t) => t.dst === "218.194.32.101");
      expect(new Set(selfWanProbes.map((t) => t.port))).toEqual(new Set([61_200]));
      expect(selfWanProbes.length).toBeLessThanOrEqual(8);
    } finally {
      campusHost.close();
    }
  });
});
