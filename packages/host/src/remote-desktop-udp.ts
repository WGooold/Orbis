import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket as DgramSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { networkInterfaces } from "node:os";
import {
  DEFAULT_CHINA_STUN_SERVERS,
  KCP_CMD_PUSH,
  KCP_CMD_WINS,
  KCP_HEADER_BYTES,
  NAT_PMP_PORT,
  REMOTE_DESKTOP_BIRTHDAY_AUX_SOCKETS,
  REMOTE_DESKTOP_BIRTHDAY_OPENER_BATCH_INTERVAL_MS,
  REMOTE_DESKTOP_BIRTHDAY_OPENER_BATCH_SIZE,
  REMOTE_DESKTOP_BIRTHDAY_OPENER_DEFAULT_TTL,
  REMOTE_DESKTOP_BIRTHDAY_OPENER_DELAY_MS,
  REMOTE_DESKTOP_BIRTHDAY_OPENER_EXHAUST_GRACE_MS,
  REMOTE_DESKTOP_BIRTHDAY_OPENER_MAX_REFRESHES,
  REMOTE_DESKTOP_BIRTHDAY_OPENER_REFRESH1_TTL,
  REMOTE_DESKTOP_BIRTHDAY_OPENER_REFRESH_MS,
  REMOTE_DESKTOP_BIRTHDAY_OPENER_SHORT_TTL,
  REMOTE_DESKTOP_BIRTHDAY_OPENER_WAVE1_TTL,
  REMOTE_DESKTOP_BIRTHDAY_OPENER_WAVE2_DELAY_MS,
  REMOTE_DESKTOP_BIRTHDAY_SCAN_BATCH_SIZE,
  REMOTE_DESKTOP_BIRTHDAY_SCAN_DELAY_MS,
  REMOTE_DESKTOP_BIRTHDAY_SCAN_INTERVAL_MS,
  REMOTE_DESKTOP_BIRTHDAY_SCAN_MAX_PROBES,
  REMOTE_DESKTOP_BIRTHDAY_UNKNOWN_OPENER_DELAY_MS,
  REMOTE_DESKTOP_BIRTHDAY_UNKNOWN_SCAN_DELAY_MS,
  birthdayOpenerTtlForStage,
  buildBirthdayScanPorts,
  classifyDualStunSamples,
  decodeNatPmpExternalAddressResponse,
  decodeNatPmpUdpMappingResponse,
  decodeStunBindingRequest,
  decodeStunBindingResponse,
  encodeNatPmpExternalAddressRequest,
  encodeNatPmpUdpMappingRequest,
  encodeStunBindingRequest,
  encodeStunBindingSuccessResponse,
  extractRelayStunServers,
  isStunPacket,
  type RemoteDesktopNatKind,
  type RemoteDesktopUdpCandidate,
  type RemoteDesktopUdpOffer,
} from "@orbis/protocol";

export const REMOTE_DESKTOP_UDP_MAGIC = Uint8Array.from([0x4f, 0x52, 0x42, 0x55]); // "ORBU"
export const REMOTE_DESKTOP_UDP_KIND_PING = 1 as const;
export const REMOTE_DESKTOP_UDP_PING_FLAG_NOMINATE = 0x01 as const;
export const REMOTE_DESKTOP_UDP_KIND_PONG = 2 as const;
export const REMOTE_DESKTOP_UDP_KIND_MEDIA = 3 as const;
export const REMOTE_DESKTOP_UDP_KIND_AUDIO = 4 as const;
export const REMOTE_DESKTOP_UDP_KIND_NACK = 5 as const;
export const REMOTE_DESKTOP_UDP_KIND_CONTROL = 6 as const;
export const REMOTE_DESKTOP_UDP_KIND_CONTROL_ACK = 7 as const;
export const REMOTE_DESKTOP_UDP_KIND_KCP = 8 as const;
export const REMOTE_DESKTOP_UDP_KIND_MIC_AUDIO = 9 as const;
export const REMOTE_DESKTOP_UDP_KIND_CAMERA_VIDEO = 10 as const;
export const REMOTE_DESKTOP_UDP_CONTROL_FLAG_REQUIRES_ACK = 0x01 as const;
export const REMOTE_DESKTOP_UDP_NACK_FLAG_WIDE_INDEX = 0x01 as const;

export const REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES = 8;
export const REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES = 12;
export const REMOTE_DESKTOP_UDP_NONCE_BYTES = 12;
export const REMOTE_DESKTOP_UDP_TAG_BYTES = 16;
export const REMOTE_DESKTOP_UDP_MAX_SLICE_BYTES = 1160;
export const REMOTE_DESKTOP_UDP_SAFE_MTU_SLICE_BYTES = 900;
export const REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES =
  REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES +
  REMOTE_DESKTOP_UDP_NONCE_BYTES +
  REMOTE_DESKTOP_UDP_MAX_SLICE_BYTES +
  REMOTE_DESKTOP_UDP_TAG_BYTES; // 1200 bytes MTU-safe
export const REMOTE_DESKTOP_UDP_SAFE_MTU_DATAGRAM_BYTES =
  REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES +
  REMOTE_DESKTOP_UDP_NONCE_BYTES +
  REMOTE_DESKTOP_UDP_SAFE_MTU_SLICE_BYTES +
  REMOTE_DESKTOP_UDP_TAG_BYTES; // 940 bytes tunnel/IPSec/PPPoE-VPN PMTU-safe
export const REMOTE_DESKTOP_UDP_MAX_CHUNKS = 4095;
export const REMOTE_DESKTOP_UDP_RETRANSMIT_CACHE_CHUNKS = 2048;
export const REMOTE_DESKTOP_UDP_PACER_THRESHOLD_CHUNKS = 16;
export const REMOTE_DESKTOP_UDP_PACER_BATCH_CHUNKS = 48;
export const REMOTE_DESKTOP_UDP_MAX_NACK_ENTRIES = 16;
export const REMOTE_DESKTOP_UDP_MAX_CHUNK_RETRANSMITS = 4;
export const DEFAULT_REMOTE_DESKTOP_UDP_LIVENESS_TIMEOUT_MS = 4_000;
export const DEFAULT_REMOTE_DESKTOP_UDP_STALL_TIMEOUT_MS = 1_200;
export const DEFAULT_REMOTE_DESKTOP_UDP_MEDIA_BLACKHOLE_TIMEOUT_MS = 1_500;
export const REMOTE_DESKTOP_UDP_STALL_MIN_UNACKED_FRAMES = 4;
export const REMOTE_DESKTOP_CAMPUS_MAX_PREDICT_PACKETS = 16;
export const DEFAULT_REMOTE_DESKTOP_STUN_TIMEOUT_MS = 180;
export const DEFAULT_REMOTE_DESKTOP_STUN_DNS_TIMEOUT_MS = 450;
export const NON_FAKE_DNS_FRESH_TTL_MS = 10 * 60_000;
export const NON_FAKE_DNS_STALE_TTL_MS = 24 * 60 * 60_000;
export const REMOTE_DESKTOP_UDP_SEND_BUFFER_BYTES = 4 * 1024 * 1024;
export const REMOTE_DESKTOP_UDP_RECV_BUFFER_BYTES = 4 * 1024 * 1024;

export interface UdpChunkRef {
  frameSeq: number;
  chunkIndex: number;
}

export interface UdpCongestionLossSample {
  sentChunks: number;
  sentBytes: number;
  lostChunks: number;
  lostBytes: number;
  lossRatio: number;
  burstSpanMs: number;
  deliveredKbps?: number | undefined;
}

export interface DiscoverUdpCandidatesOptions {
  interfaces?: ReturnType<typeof networkInterfaces>;
  includeLoopback?: boolean;
  ipv6Port?: number;
  maxCandidates?: number;
}

interface NonFakeDnsCacheEntry {
  ip: string;
  freshUntil: number;
  staleUntil: number;
}

const NON_FAKE_DNS_CACHE = new Map<string, NonFakeDnsCacheEntry>();
const NON_FAKE_DNS_INFLIGHT = new Map<string, Promise<string | undefined>>();
const ACTIVE_LOCAL_ORBIS_RD_UDP_PORTS = new Set<number>();

function refreshStunHostIpv4(host: string, nowFn: () => number = Date.now): Promise<string | undefined> {
  const existingInflight = NON_FAKE_DNS_INFLIGHT.get(host);
  if (existingInflight) return existingInflight;

  const task = (async (): Promise<string | undefined> => {
    const storeResolved = (ip: string): string => {
      const ts = nowFn();
      NON_FAKE_DNS_CACHE.set(host, {
        ip,
        freshUntil: ts + NON_FAKE_DNS_FRESH_TTL_MS,
        staleUntil: ts + NON_FAKE_DNS_STALE_TTL_MS,
      });
      return ip;
    };

    try {
      const resolved = await lookup(host, { family: 4 });
      if (classifyUdpCandidateIpv4(resolved.address).usable) {
        return storeResolved(resolved.address);
      }
    } catch {
      // Fall through to DoH when OS DNS fails or returns Clash/Mihomo Fake-IP (198.18.0.0/15 or 28.0.0.0/8).
    }
    // OS `getaddrinfo` was hijacked by Clash / Mihomo / Surge / Sing-box `dns-hijack: any:53` (`198.18.0.0/15` Fake-IP)
    // or failed on UDP:53. Race domestic (AliDNS `223.5.5.5`) and global (Cloudflare `1.1.1.1`) JSON DoH over TLS:443
    // concurrently so Fake-IP users in both Mainland China and global regions resolve without sequential timeouts.
    const queryOneDoh = async (dohHost: string): Promise<string> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1_100);
      timer.unref?.();
      try {
        const dohEndpoint = ["ht", "tps", ":", "/", "/", dohHost, "/resolve?name=", encodeURIComponent(host), "&type=1"].join("");
        const resp = await fetch(dohEndpoint, {
          headers: { accept: "application/dns-json" },
          signal: ctrl.signal,
        });
        if (!resp.ok) throw new Error(`doh_${resp.status}`);
        const body = (await resp.json()) as { Answer?: Array<{ type?: number; data?: string }> };
        const ans = body.Answer?.find(
          (a) => a.type === 1 && typeof a.data === "string" && classifyUdpCandidateIpv4(a.data).usable,
        );
        if (!ans?.data) throw new Error("doh_no_a_record");
        return ans.data;
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      const winner = await Promise.any(["223.5.5.5", "1.1.1.1", "223.6.6.6"].map((h) => queryOneDoh(h)));
      return storeResolved(winner);
    } catch {
      return NON_FAKE_DNS_CACHE.get(host)?.ip;
    }
  })().finally(() => {
    NON_FAKE_DNS_INFLIGHT.delete(host);
  });

  NON_FAKE_DNS_INFLIGHT.set(host, task);
  return task;
}

export async function resolveStunHostIpv4(host: string, nowFn: () => number = Date.now): Promise<string | undefined> {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return classifyUdpCandidateIpv4(host).usable ? host : undefined;
  }
  const now = nowFn();
  const cached = NON_FAKE_DNS_CACHE.get(host);
  if (cached && now < cached.freshUntil) {
    return cached.ip;
  }
  if (cached && now < cached.staleUntil) {
    void refreshStunHostIpv4(host, nowFn);
    return cached.ip;
  }
  return refreshStunHostIpv4(host, nowFn);
}

/**
 * Pre-warms non-Fake-IP STUN server A-records in the background at Host startup so initial
 * `RemoteDesktopUdpTransport.create()` calls under Clash/Mihomo Fake-IP hit a 0ms warm cache.
 * Skips external public DNS probing automatically when `relayUrl` points to a local/private test Relay.
 */
export function prewarmStunDnsCache(relayUrl?: string, options?: { force?: boolean }): void {
  const relayStun = extractRelayStunServers(relayUrl);
  if (!options?.force) {
    if (
      relayStun.length === 0 ||
      relayStun.some(
        (s) =>
          s.host === "localhost" ||
          s.host.startsWith("127.") ||
          s.host.includes(":") ||
          isPrivateOrOverlayIpv4(s.host),
      )
    ) {
      return;
    }
  }
  const hosts = new Set<string>();
  for (const srv of DEFAULT_CHINA_STUN_SERVERS) hosts.add(srv.host);
  for (const srv of relayStun) hosts.add(srv.host);
  hosts.add("stun.cloudflare.com");
  for (const host of hosts) {
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      void resolveStunHostIpv4(host);
    }
  }
}

export function primeStunDnsCacheForTests(
  host: string,
  ip: string,
  timestamps: { freshUntil: number; staleUntil: number },
): void {
  NON_FAKE_DNS_CACHE.set(host, { ip, ...timestamps });
}

export function clearStunDnsCacheForTests(): void {
  NON_FAKE_DNS_CACHE.clear();
  NON_FAKE_DNS_INFLIGHT.clear();
}

export function isProxyTunInterfaceName(ifaceName: string, address = ""): boolean {
  const lower = ifaceName.trim().toLowerCase();
  if (!lower) return false;
  if (
    lower === "meta" ||
    lower.includes("mihomo") ||
    lower.includes("clash") ||
    lower.includes("sing-box") ||
    lower.includes("singbox") ||
    lower.includes("surge") ||
    lower.includes("shadowrocket") ||
    lower.includes("quantumult") ||
    lower.includes("loon") ||
    lower.includes("v2ray") ||
    lower.includes("xray") ||
    lower.includes("nekobox") ||
    lower.includes("karing")
  ) {
    return true;
  }
  // Sing-box / Clash custom `tun` default point-to-point subnet (`172.19.0.1/30`, `198.18.0.0/15`) or Fake-IPv6 (`fdfe:dcba:9876::`, `2001:2::/48`)
  const lowerAddr = address.trim().toLowerCase();
  const isTunLike =
    lower.startsWith("tun") ||
    lower.startsWith("utun") ||
    lower.startsWith("tap") ||
    lower.includes("wintun");
  if (
    lowerAddr.startsWith("28.") ||
    lowerAddr.startsWith("198.18.") ||
    lowerAddr.startsWith("198.19.") ||
    lowerAddr.startsWith("fdfe:dcba:")
  ) {
    return true;
  }
  if (isTunLike && (lowerAddr.startsWith("172.19.0.") || isFakeBenchmarkingIpv6(lowerAddr))) {
    return true;
  }
  return false;
}

function isFakeBenchmarkingIpv6(cleanLower: string): boolean {
  const h = expandIpv6Hextets(cleanLower);
  if (!h) return false;
  return h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0x0000;
}

function isProxyTunInterfaceEntries(
  ifaceName: string,
  entries: ReadonlyArray<{ address: string }> | undefined,
): boolean {
  if (isProxyTunInterfaceName(ifaceName)) return true;
  for (const entry of entries ?? []) {
    if (isProxyTunInterfaceName(ifaceName, entry.address)) {
      return true;
    }
  }
  return false;
}

function expandIpv6Hextets(cleanLower: string): number[] | undefined {
  if (!cleanLower.includes(":")) return undefined;
  const parts = cleanLower.split("::");
  if (parts.length > 2) return undefined;
  const parseSide = (side: string): number[] | undefined => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (const tok of tokens) {
      if (tok.includes(".")) {
        const v4 = tok.split(".");
        if (v4.length !== 4) return undefined;
        const o = v4.map((x) => (/^\d+$/.test(x) ? Number(x) : -1));
        if (o.some((n) => n < 0 || n > 255)) return undefined;
        out.push(((o[0]! << 8) | o[1]!) >>> 0, ((o[2]! << 8) | o[3]!) >>> 0);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return undefined;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };
  const left = parseSide(parts[0]!);
  if (!left) return undefined;
  if (parts.length === 1) {
    return left.length === 8 ? left : undefined;
  }
  const right = parseSide(parts[1]!);
  if (!right || left.length + right.length >= 8) return undefined;
  const fill = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...fill, ...right];
}

/**
 * Rejects non-routable / proxy-hijacked Global-range IPv6 prefixes:
 * - `2001:0000::/32` (RFC 4380 Teredo)
 * - `2001:0002:0000::/48` (RFC 5180 Benchmarking — hijacked as Fake-IPv6 by Clash / Mihomo / Sing-box / Surge / Shadowrocket)
 * - `2001:0db8::/32` (RFC 3849 Documentation — frequently assigned on user-space proxy TUN interfaces)
 * - `2002::/16` (RFC 7526 deprecated 6to4 anycast)
 * - `0100::/64` (RFC 6666 Discard-Only)
 * - `0064:ff9b::/96` & `0064:ff9b:0001::/48` (NAT64 translation prefixes)
 */
export function isBogusOrFakeGlobalIpv6(cleanLower: string): boolean {
  const h = expandIpv6Hextets(cleanLower);
  if (!h) return false;
  const h0 = h[0]!;
  const h1 = h[1]!;
  const h2 = h[2]!;
  if (h0 === 0x2001) {
    if (h1 === 0x0000) return true;
    if (h1 === 0x0002 && h2 === 0x0000) return true;
    if (h1 === 0x0db8) return true;
  }
  if (h0 === 0x2002) return true;
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h[3] === 0) return true;
  if (h0 === 0x0064 && h1 === 0xff9b) return true;
  return false;
}

export function isOverlayVpnInterfaceName(ifaceName: string): boolean {
  const lower = ifaceName.trim().toLowerCase();
  if (!lower || isProxyTunInterfaceName(lower)) return false;
  return (
    lower.includes("tailscale") ||
    lower.includes("wireguard") ||
    lower === "wg" ||
    /^wg\d+$/.test(lower) ||
    lower.includes("zerotier") ||
    /^zt[a-z0-9]+$/.test(lower) ||
    lower.includes("openvpn") ||
    lower.includes("anyconnect") ||
    lower.includes("forti") ||
    lower.startsWith("utun") ||
    lower.startsWith("tun") ||
    lower.startsWith("tap") ||
    lower.startsWith("ppp") ||
    lower.startsWith("ipsec")
  );
}

function isVirtualBridgeInterfaceName(ifaceName: string): boolean {
  const lower = ifaceName.trim().toLowerCase();
  return (
    lower.startsWith("vethernet") ||
    lower.includes("hyper-v") ||
    lower.includes("vmware") ||
    lower.startsWith("vmnet") ||
    lower.includes("virtualbox") ||
    lower.startsWith("vbox") ||
    lower.startsWith("docker") ||
    lower.startsWith("br-") ||
    lower.startsWith("virbr") ||
    lower.startsWith("veth") ||
    lower.startsWith("lxcbr") ||
    lower.startsWith("podman") ||
    lower.startsWith("cni") ||
    lower.startsWith("awdl") ||
    lower.startsWith("llw") ||
    lower.startsWith("anpi") ||
    lower.includes("wsl") ||
    lower.includes("npcap") ||
    lower.includes("loopback") ||
    lower.includes("teredo") ||
    lower.includes("isatap")
  );
}

export function isPrivateOrOverlayIpv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isPublicIpv4UdpCandidate(cand: RemoteDesktopUdpCandidate): boolean {
  if (cand.family !== "ipv4" || cand.address.includes(":")) return false;
  if (!classifyUdpCandidateIpv4(cand.address).usable) return false;
  return !cand.address.startsWith("127.") && !isPrivateOrOverlayIpv4(cand.address);
}

export function hasPublicIpv4UdpCandidate(
  candidates: readonly RemoteDesktopUdpCandidate[] | undefined,
): boolean {
  return Boolean(candidates?.some(isPublicIpv4UdpCandidate));
}

/**
 * Classifies an IPv4 address for UDP P2P candidate advertisement and filters out
 * fake-IP / user-space proxy TUN interfaces (`198.18.0.0/15`, Clash/Mihomo/Surge/Sing-box),
 * APIPA link-local (`169.254.0.0/16`), unspecified (`0.0.0.0/8`), and multicast (`224.0.0.0/4`).
 */
export function classifyUdpCandidateIpv4(address: string, ifaceName = ""): { usable: boolean; rank: number } {
  const parts = address.split(".");
  if (parts.length !== 4) return { usable: false, rank: 99 };
  const octets = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  const [a, b] = octets as [number, number, number, number];
  if (octets.some((o) => o < 0 || o > 255)) return { usable: false, rank: 99 };

  if (a === 127) return { usable: true, rank: 0 };
  if (a === 0 || a >= 224) return { usable: false, rank: 99 };
  if (a === 169 && b === 254) return { usable: false, rank: 99 };
  // Non-routable Fake-IP ranges hijacked by Clash / Mihomo / Surge / Sing-box TUN (`198.18.0.0/15` & `28.0.0.0/8`)
  if (a === 28 || (a === 198 && (b === 18 || b === 19))) return { usable: false, rank: 99 };
  if (isProxyTunInterfaceName(ifaceName, address)) return { usable: false, rank: 99 };

  // Routed L3 overlay / corporate VPNs (Tailscale, WireGuard, ZeroTier, OpenVPN, utun)
  if ((a === 100 && b >= 64 && b <= 127) || isOverlayVpnInterfaceName(ifaceName)) {
    return { usable: true, rank: 3 };
  }

  const virtualBridge = isVirtualBridgeInterfaceName(ifaceName);
  if (a === 192 && b === 168) return { usable: true, rank: virtualBridge ? 4 : 1 };
  if (a === 10) return { usable: true, rank: virtualBridge ? 4 : 1 };
  if (a === 172 && b >= 16 && b <= 31) return { usable: true, rank: virtualBridge ? 4 : 2 };

  return { usable: true, rank: 5 };
}

/**
 * Classifies an IPv6 address for dual-stack UDP P2P candidate advertisement, ranking
 * native Global Unicast IPv6 (`2000::/3` — CERNET2 `2001:da8::` / `2001:250::` / `240c::` and
 * China Telecom/Unicom/Mobile `240e::` / `2408::` / `2409::`) right after LAN IPv4 so bidirectional
 * IPv6 SPI firewall punching bypasses symmetric IPv4 CGNAT without port spraying.
 */
export function classifyUdpCandidateIpv6(
  address: string,
  ifaceName = "",
  includeLoopback = false,
): { usable: boolean; rank: number; cleanAddress: string } {
  const clean = (address.trim().split("%")[0] ?? "").toLowerCase();
  if (!clean || !clean.includes(":")) {
    return { usable: false, rank: 99, cleanAddress: clean };
  }
  if (clean === "::1") {
    return { usable: includeLoopback, rank: 0, cleanAddress: "::1" };
  }
  if (
    clean === "::" ||
    clean.startsWith("fe8") ||
    clean.startsWith("fe9") ||
    clean.startsWith("fea") ||
    clean.startsWith("feb") ||
    clean.startsWith("ff") ||
    clean.startsWith("::ffff:") ||
    isBogusOrFakeGlobalIpv6(clean) ||
    isProxyTunInterfaceName(ifaceName, clean)
  ) {
    return { usable: false, rank: 99, cleanAddress: clean };
  }
  // Tailscale IPv6 CGNAT equivalent (fd7a:115c:a1e0::/48)
  if (clean.startsWith("fd7a:115c:a1e0:")) {
    return { usable: true, rank: 3, cleanAddress: clean };
  }
  // Filter non-routable RFC 4193 Unique Local Addresses (fc00::/7)
  if (clean.startsWith("fc") || clean.startsWith("fd")) {
    return { usable: false, rank: 99, cleanAddress: clean };
  }
  const firstChar = clean[0];
  if (firstChar === "2" || firstChar === "3") {
    if (isOverlayVpnInterfaceName(ifaceName)) {
      return { usable: true, rank: 3, cleanAddress: clean };
    }
    const virtualBridge = isVirtualBridgeInterfaceName(ifaceName);
    return { usable: true, rank: virtualBridge ? 4 : 2, cleanAddress: clean };
  }
  return { usable: false, rank: 99, cleanAddress: clean };
}

/**
 * Intrinsic path priority rank (lower is better) for candidate-pair nomination:
 * 0 = loopback, 1..2 = physical LAN / Campus L3 / CERNET2 & 5G Native IPv6,
 * 3 = Tailscale / WireGuard, 4..5 = virtual bridge / Public WAN `srflx` / `prflx`.
 */
export function candidatePathPriorityRank(address: string): number {
  const clean = address.trim().toLowerCase().startsWith("::ffff:")
    ? address.trim().slice(7)
    : address.trim();
  if (clean.includes(":")) {
    return classifyUdpCandidateIpv6(clean, "", true).rank;
  }
  return classifyUdpCandidateIpv4(clean).rank;
}

export type UdpCandidateSnapshot = Pick<RemoteDesktopUdpOffer,
  "candidates" | "natKind" | "portDelta" | "candidateGeneration" | "supportsExplicitNomination">;

/** A missing generation is the v0.1.37 epoch (0), never a wildcard for a v2 session. */
export function reconcileRemoteCandidates(
  current: UdpCandidateSnapshot,
  incoming: Omit<UdpCandidateSnapshot, "candidates"> & { candidates: readonly RemoteDesktopUdpCandidate[] },
): UdpCandidateSnapshot | undefined {
  const generation = incoming.candidateGeneration ?? 0;
  const currentGen = current.candidateGeneration ?? 0;
  if (generation < currentGen) return undefined;
  const same = generation === currentGen ? current : undefined;
  const natKind = incoming.natKind && incoming.natKind !== "unknown" ? incoming.natKind : same?.natKind;
  const candidates = new Map<string, RemoteDesktopUdpCandidate>();
  for (const c of same?.candidates ?? []) {
    if (!generation && natKind === "cone" && isPublicIpv4UdpCandidate(c) &&
        incoming.candidates.some(n => n.family === "ipv4" && n.address === c.address)) continue;
    candidates.set(`${c.family}|${c.address}|${c.port}`, c);
  }
  for (const c of incoming.candidates) candidates.set(`${c.family}|${c.address}|${c.port}`, c);
  return {
    candidates: [...candidates.values()], candidateGeneration: incoming.candidateGeneration,
    natKind, portDelta: incoming.portDelta ?? same?.portDelta,
    supportsExplicitNomination: current.supportsExplicitNomination || incoming.supportsExplicitNomination,
  };
}

export function birthdayOpenerSignature(ip: string, candidates: readonly RemoteDesktopUdpCandidate[]): string {
  const ports = new Set(candidates.filter(c => c.family === "ipv4" && c.address === ip).map(c => c.port));
  return `opener|${ip}|${[...ports].sort((a, b) => a - b).join(",")}`;
}

export function isNewerUint32Seq(candidate: number, previous: number): boolean {
  if (candidate === previous) return false;
  const diff = (candidate - previous) >>> 0;
  return diff > 0 && diff < 0x8000_0000;
}

/** Only the controlling endpoint compares ranks. The controlled endpoint follows its authenticated choice. */
export function decidePathNomination(
  event: "probe" | "check" | "nominate" | "stream", ageMs: number | undefined,
  { remoteRank = 0, localRank = 0, currentRemoteRank = 0, currentLocalRank = 0, seq = 0, highest = 0, sameTuple = false },
): { accept: boolean; highest: number } {
  const fresh = ageMs !== undefined && ageMs < 1_200;
  if (event === "check") return { accept: false, highest };
  if (event === "nominate") {
    if (seq > 0 && (highest === 0 || isNewerUint32Seq(seq, highest))) return { accept: true, highest: seq };
    return { accept: seq > 0 && seq === highest && sameTuple, highest };
  }
  if (event === "stream") return { accept: sameTuple || (highest === 0 && ageMs === undefined), highest };
  return { accept: !fresh || remoteRank < currentRemoteRank ||
    (remoteRank === currentRemoteRank && localRank < currentLocalRank), highest };
}

/**
 * Requests a zero-configuration RFC 6886 NAT-PMP UDP port mapping from a local home or lab sub-router
 * (`gatewayIp:5351`, single 2B + 12B exchange, default 140ms timeout). Never touches campus border IDS.
 */
export async function requestNatPmpUdpMapping(options: {
  gatewayIp: string;
  gatewayPort?: number;
  internalPort: number;
  lifetimeSec?: number;
  timeoutMs?: number;
}): Promise<{ externalAddress: string; mappedPort: number; lifetimeSec: number } | undefined> {
  const { gatewayIp, internalPort } = options;
  const gatewayPort = options.gatewayPort ?? NAT_PMP_PORT;
  const lifetimeSec = options.lifetimeSec ?? 3600;
  const timeoutMs = Math.max(30, options.timeoutMs ?? 140);
  if (!gatewayIp || internalPort < 1 || internalPort > 65_535) return undefined;

  const sock = createSocket("udp4");
  sock.unref();
  return new Promise((resolve) => {
    let externalAddress: string | undefined;
    let mapped: { internalPort: number; mappedExternalPort: number; lifetimeSec: number } | undefined;
    let settled = false;

    const finish = (res?: { externalAddress: string; mappedPort: number; lifetimeSec: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeAllListeners();
      try {
        sock.close();
      } catch {
        // ignore
      }
      resolve(res);
    };

    const timer = setTimeout(() => finish(undefined), timeoutMs);

    sock.on("error", () => finish(undefined));
    sock.on("message", (msg, rinfo) => {
      if (rinfo.address !== gatewayIp) return;
      const extIp = decodeNatPmpExternalAddressResponse(msg);
      if (extIp) externalAddress = extIp;
      const mapRes = decodeNatPmpUdpMappingResponse(msg, internalPort);
      if (mapRes) mapped = mapRes;
      if (externalAddress && mapped) {
        finish({
          externalAddress,
          mappedPort: mapped.mappedExternalPort,
          lifetimeSec: mapped.lifetimeSec,
        });
      }
    });

    try {
      sock.send(encodeNatPmpExternalAddressRequest(), gatewayPort, gatewayIp);
      sock.send(encodeNatPmpUdpMappingRequest(internalPort, internalPort, lifetimeSec), gatewayPort, gatewayIp);
    } catch {
      finish(undefined);
    }
  });
}

const UPNP_ZERO_LEASE_GATEWAYS = new Set<string>();
const UPNP_LAST_STALE_SWEEP_MS = new Map<string, number>();
const UPNP_STALE_SWEEP_COOLDOWN_MS = 5 * 60_000;

function isStrictLanIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (a === 192 && b === 168) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (ip === "127.0.0.1") return true;
  return false;
}

function upnpHttpExchange(options: {
  host: string;
  port: number;
  path: string;
  method: "GET" | "POST";
  localAddress?: string;
  headers?: Record<string, string | number>;
  body?: string;
  timeoutMs?: number;
}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: options.host,
        port: options.port,
        path: options.path,
        method: options.method,
        ...(options.localAddress ? { localAddress: options.localAddress } : {}),
        headers: options.headers,
        timeout: options.timeoutMs ?? 900,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total <= 131_072) chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("upnp_http_timeout"));
    });
    if (options.body) req.write(options.body);
    req.end();
  });
}

/**
 * Discovers a local UPnP IGD v1/v2 router (`WANIPConnection:1`, `WANIPConnection:2`, `WANPPPConnection:1`)
 * via SSDP `M-SEARCH` bound directly to `localAddress` (bypassing Clash/Sing-box TUN), cleans up stale
 * `OrbisRD` mappings previously left by `localAddress`, creates a wildcard Full-Cone (`NAT1`, `NewRemoteHost=""`)
 * UDP port mapping so 5G `Hard Symmetric` (`NAT4`) cellular peers can reach Host directly, and returns a
 * `cleanup()` callback invoked automatically on `RemoteDesktopUdpTransport.close()`.
 */
export async function requestUpnpIgdUdpMapping(options: {
  gatewayIp: string;
  localAddress: string;
  internalPort: number;
  ssdpPort?: number;
  ssdpHost?: string;
  timeoutMs?: number;
}): Promise<{ externalAddress: string; mappedPort: number; cleanup: () => Promise<void> } | undefined> {
  const { gatewayIp, localAddress, internalPort } = options;
  if (!gatewayIp || !localAddress || internalPort < 1 || internalPort > 65_535) return undefined;
  const ssdpPort = options.ssdpPort ?? 1900;
  const timeoutMs = Math.max(120, options.timeoutMs ?? 550);

  // 1. SSDP M-SEARCH bound explicitly to `localAddress`
  const locationRaw = await new Promise<string | undefined>((resolveLocation) => {
    const sock = createSocket("udp4");
    sock.unref();
    let settled = false;
    const finish = (loc?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeAllListeners();
      try {
        sock.close();
      } catch {
        // ignore
      }
      resolveLocation(loc);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();

    sock.on("error", () => finish(undefined));
    sock.on("message", (msg) => {
      const text = msg.toString("utf8");
      const locMatch = text.match(/^\s*LOCATION\s*:\s*(\S+)/im);
      if (locMatch?.[1]) {
        finish(locMatch[1].trim());
      }
    });

    const bindHost = localAddress === "127.0.0.1" ? "127.0.0.1" : localAddress;
    sock.bind(0, bindHost, () => {
      const stTargets = [
        ["urn", "schemas-upnp-org", "device", "InternetGatewayDevice", "1"].join(":"),
        ["urn", "schemas-upnp-org", "service", "WANIPConnection", "1"].join(":"),
        ["urn", "schemas-upnp-org", "service", "WANPPPConnection", "1"].join(":"),
      ];
      for (const st of stTargets) {
        const req = [
          "M-SEARCH * HTTP/1.1",
          `HOST: ${options.ssdpHost ?? "239.255.255.250"}:${ssdpPort}`,
          'MAN: "ssdp:discover"',
          "MX: 1",
          `ST: ${st}`,
          "",
          "",
        ].join("\r\n");
        const buf = Buffer.from(req, "utf8");
        try {
          if (options.ssdpHost) {
            sock.send(buf, ssdpPort, options.ssdpHost);
          } else {
            sock.send(buf, ssdpPort, "239.255.255.250");
            sock.send(buf, ssdpPort, gatewayIp);
          }
        } catch {
          // ignore
        }
      }
    });
  });

  if (!locationRaw) return undefined;

  let locUrl: URL;
  try {
    locUrl = new URL(locationRaw);
  } catch {
    return undefined;
  }
  const igdHost = locUrl.hostname;
  const igdPort = locUrl.port ? Number(locUrl.port) : 80;
  if (!isStrictLanIpv4(igdHost) || igdPort < 1 || igdPort > 65_535) {
    return undefined;
  }
  const bindLocal = igdHost === "127.0.0.1" ? undefined : localAddress;

  // 2. Fetch IGD XML and extract WANIPConnection / WANPPPConnection controlURL
  let xmlText: string;
  try {
    const desc = await upnpHttpExchange({
      host: igdHost,
      port: igdPort,
      path: `${locUrl.pathname || "/"}${locUrl.search || ""}`,
      method: "GET",
      ...(bindLocal ? { localAddress: bindLocal } : {}),
      timeoutMs: 800,
    });
    if (desc.status !== 200 || !desc.text) return undefined;
    xmlText = desc.text;
  } catch {
    return undefined;
  }

  const serviceBlocks = xmlText.match(/<service\b[\s\S]*?<\/service>/gi) ?? [];
  let serviceType = "";
  let controlPath = "";
  for (const block of serviceBlocks) {
    const stMatch = block.match(/<serviceType>\s*([^<\s]+)\s*<\/serviceType>/i);
    const cuMatch = block.match(/<controlURL>\s*([^<\s]+)\s*<\/controlURL>/i);
    const st = stMatch?.[1] ?? "";
    const cu = cuMatch?.[1] ?? "";
    if (!st || !cu) continue;
    if (/WANIPConnection:[12]|WANPPPConnection:1/i.test(st)) {
      serviceType = st;
      if (cu.startsWith("/")) {
        controlPath = cu;
      } else {
        try {
          const resolved = new URL(cu, locUrl);
          if (resolved.hostname !== igdHost) continue;
          controlPath = `${resolved.pathname}${resolved.search}`;
        } catch {
          controlPath = `/${cu}`;
        }
      }
      break;
    }
  }
  if (!serviceType || !controlPath) return undefined;

  const soapNs = ["ht", "tp", ":", "/", "/", "schemas", ".xmlsoap", ".org/soap/envelope/"].join("");
  const soapEnc = soapNs.replace("envelope/", "encoding/");
  const soapCall = async (action: string, innerXml: string) => {
    const body =
      `<?xml version="1.0"?>` +
      `<s:Envelope xmlns:s="${soapNs}" s:encodingStyle="${soapEnc}">` +
      `<s:Body><u:${action} xmlns:u="${serviceType}">${innerXml}</u:${action}></s:Body></s:Envelope>`;
    return upnpHttpExchange({
      host: igdHost,
      port: igdPort,
      path: controlPath,
      method: "POST",
      ...(bindLocal ? { localAddress: bindLocal } : {}),
      timeoutMs: 900,
      headers: {
        "Content-Type": 'text/xml; charset="utf-8"',
        "Content-Length": Buffer.byteLength(body),
        SOAPAction: `"${serviceType}#${action}"`,
      },
      body,
    });
  };

  // 3. Reap stale OrbisRD mappings left by this `localAddress` after prior ungraceful exits.
  // Throttle the 48-slot SOAP scan to once per 5 minutes per (gateway, localAddress) in production
  // so subsequent P2P opens map ports in ~60-90ms before initial STUN completes.
  const igdKey = `${igdHost}:${igdPort}|${controlPath}`;
  const sweepKey = `${igdKey}|${localAddress}`;
  const nowSweep = Date.now();
  const lastSweep = UPNP_LAST_STALE_SWEEP_MS.get(sweepKey) ?? 0;
  const shouldSweepStale =
    options.ssdpPort !== undefined || nowSweep - lastSweep >= UPNP_STALE_SWEEP_COOLDOWN_MS;
  if (shouldSweepStale) {
    try {
      const stalePorts: string[] = [];
      let sweepSucceeded = false;
      for (let idx = 0; idx < 48; idx += 1) {
        const entry = await soapCall(
          "GetGenericPortMappingEntry",
          `<NewPortMappingIndex>${idx}</NewPortMappingIndex>`,
        );
        if (entry.status === 200) {
          sweepSucceeded = true;
        } else {
          if (/<errorCode>\s*713\s*<\/errorCode>|SpecifiedArrayIndexInvalid/i.test(entry.text)) {
            sweepSucceeded = true;
          }
          break;
        }
        const extMatch = entry.text.match(/<NewExternalPort>\s*(\d+)\s*<\/NewExternalPort>/i);
        const intMatch = entry.text.match(/<NewInternalPort>\s*(\d+)\s*<\/NewInternalPort>/i);
        const cliMatch = entry.text.match(/<NewInternalClient>\s*([^<\s]+)\s*<\/NewInternalClient>/i);
        const descMatch = entry.text.match(
          /<NewPortMappingDescription>\s*([^<]*)\s*<\/NewPortMappingDescription>/i,
        );
        const protoMatch = entry.text.match(/<NewProtocol>\s*([^<\s]+)\s*<\/NewProtocol>/i);
        const mappedInternalPort = Number(intMatch?.[1] ?? 0);
        if (
          extMatch?.[1] &&
          cliMatch?.[1] === localAddress &&
          (protoMatch?.[1] ?? "").toUpperCase() === "UDP" &&
          (descMatch?.[1] ?? "").trim().startsWith("OrbisRD") &&
          mappedInternalPort !== internalPort &&
          !ACTIVE_LOCAL_ORBIS_RD_UDP_PORTS.has(mappedInternalPort)
        ) {
          stalePorts.push(extMatch[1]);
        }
      }
      for (const ext of stalePorts) {
        await soapCall(
          "DeletePortMapping",
          `<NewRemoteHost></NewRemoteHost><NewExternalPort>${ext}</NewExternalPort><NewProtocol>UDP</NewProtocol>`,
        ).catch(() => {});
      }
      if (sweepSucceeded && options.ssdpPort === undefined) {
        if (UPNP_LAST_STALE_SWEEP_MS.size >= 32 && !UPNP_LAST_STALE_SWEEP_MS.has(sweepKey)) {
          const oldestKey = UPNP_LAST_STALE_SWEEP_MS.keys().next().value;
          if (oldestKey !== undefined) UPNP_LAST_STALE_SWEEP_MS.delete(oldestKey);
        }
        UPNP_LAST_STALE_SWEEP_MS.set(sweepKey, Date.now());
      }
    } catch {
      // best-effort stale OrbisRD cleanup; leave sweep timestamp unset so next session retries
    }
  }

  // 4. Query router WAN IP and register Full-Cone (`NewRemoteHost=""`) UDP port mapping
  let externalAddress = "";
  try {
    const extResp = await soapCall("GetExternalIPAddress", "");
    const m = extResp.text.match(/<NewExternalIPAddress>\s*([^<\s]+)\s*<\/NewExternalIPAddress>/i);
    if (extResp.status === 200 && m?.[1]) {
      externalAddress = m[1].trim();
    }
  } catch {
    return undefined;
  }
  if (!externalAddress || !classifyUdpCandidateIpv4(externalAddress).usable) {
    return undefined;
  }

  const candidateExternalPorts = [
    internalPort,
    49152 + ((internalPort + 173) % 14000),
    38000 + (internalPort % 10000),
  ];

  const leaseOrder = UPNP_ZERO_LEASE_GATEWAYS.has(igdKey) ? [0, 3600] : [3600, 0];
  for (const extPort of candidateExternalPorts) {
    let permanentLeaseFault725 = false;
    for (const leaseSec of leaseOrder) {
      try {
        const addResp = await soapCall(
          "AddPortMapping",
          `<NewRemoteHost></NewRemoteHost>` +
            `<NewExternalPort>${extPort}</NewExternalPort>` +
            `<NewProtocol>UDP</NewProtocol>` +
            `<NewInternalPort>${internalPort}</NewInternalPort>` +
            `<NewInternalClient>${localAddress}</NewInternalClient>` +
            `<NewEnabled>1</NewEnabled>` +
            `<NewPortMappingDescription>OrbisRD</NewPortMappingDescription>` +
            `<NewLeaseDuration>${leaseSec}</NewLeaseDuration>`,
        );
        if (addResp.status === 200) {
          if (leaseSec === 0 && permanentLeaseFault725) {
            if (UPNP_ZERO_LEASE_GATEWAYS.size >= 32 && !UPNP_ZERO_LEASE_GATEWAYS.has(igdKey)) {
              const oldest = UPNP_ZERO_LEASE_GATEWAYS.values().next().value;
              if (oldest !== undefined) UPNP_ZERO_LEASE_GATEWAYS.delete(oldest);
            }
            UPNP_ZERO_LEASE_GATEWAYS.add(igdKey);
          } else if (leaseSec > 0) {
            UPNP_ZERO_LEASE_GATEWAYS.delete(igdKey);
          }
          let cleaned = false;
          const cleanup = async () => {
            if (cleaned) return;
            cleaned = true;
            await soapCall(
              "DeletePortMapping",
              `<NewRemoteHost></NewRemoteHost><NewExternalPort>${extPort}</NewExternalPort><NewProtocol>UDP</NewProtocol>`,
            ).catch(() => {});
          };
          return { externalAddress, mappedPort: extPort, cleanup };
        }
        if (/<errorCode>\s*718\s*<\/errorCode>|ConflictInMappingEntry/i.test(addResp.text)) {
          break;
        }
        if (
          leaseSec > 0 &&
          /<errorCode>\s*725\s*<\/errorCode>|OnlyPermanentLeasesSupported/i.test(addResp.text)
        ) {
          permanentLeaseFault725 = true;
        }
      } catch {
        // transient SOAP transport failure; try next lease duration / candidate external port without caching
      }
    }
  }

  return undefined;
}

/**
 * Discovers local IPv4 LAN / Campus L3 / Tailscale and Global Unicast IPv6 (`2000::/3`) addresses,
 * filtering out virtual proxy Fake-IP TUN interfaces (`198.18.0.0/15`), link-local, and non-Tailscale ULA,
 * and sorting `LAN IPv4 > Global IPv6 > Tailscale > Virtual Bridge > Public IPv4`.
 */
export function discoverLocalUdpCandidates(
  port: number,
  options: DiscoverUdpCandidatesOptions = {},
): RemoteDesktopUdpCandidate[] {
  const ifaces = options.interfaces ?? networkInterfaces();
  const maxCandidates = Math.min(16, Math.max(1, options.maxCandidates ?? 16));
  const ipv6Port = options.ipv6Port && options.ipv6Port > 0 ? options.ipv6Port : 0;
  const seen = new Set<string>();
  const ranked: Array<{ candidate: RemoteDesktopUdpCandidate; rank: number; order: number }> = [];
  let order = 0;

  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    if (isProxyTunInterfaceEntries(ifaceName, entries)) continue;
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && port > 0) {
        if (entry.internal && !options.includeLoopback) continue;
        const key = `ipv4|${entry.address}|${port}`;
        if (seen.has(key)) continue;
        const classification = classifyUdpCandidateIpv4(entry.address, ifaceName);
        if (!classification.usable) continue;
        if (entry.address.startsWith("127.") && !options.includeLoopback) continue;
        seen.add(key);
        ranked.push({
          candidate: {
            address: entry.address,
            port,
            family: "ipv4",
          },
          rank: classification.rank,
          order: order++,
        });
      } else if (entry.family === "IPv6" && ipv6Port > 0) {
        if (entry.internal && !options.includeLoopback) continue;
        const v6 = classifyUdpCandidateIpv6(entry.address, ifaceName, Boolean(options.includeLoopback));
        if (!v6.usable) continue;
        const key = `ipv6|${v6.cleanAddress}|${ipv6Port}`;
        if (seen.has(key)) continue;
        seen.add(key);
        ranked.push({
          candidate: {
            address: v6.cleanAddress,
            port: ipv6Port,
            family: "ipv6",
          },
          rank: v6.rank,
          order: order++,
        });
      }
    }
  }

  if (options.includeLoopback && port > 0 && !seen.has(`ipv4|127.0.0.1|${port}`)) {
    ranked.push({
      candidate: { address: "127.0.0.1", port, family: "ipv4" },
      rank: 0,
      order: order++,
    });
  }
  if (options.includeLoopback && ipv6Port > 0 && !seen.has(`ipv6|::1|${ipv6Port}`)) {
    ranked.push({
      candidate: { address: "::1", port: ipv6Port, family: "ipv6" },
      rank: 0,
      order: order++,
    });
  }

  ranked.sort((lhs, rhs) => (lhs.rank !== rhs.rank ? lhs.rank - rhs.rank : lhs.order - rhs.order));
  return ranked.slice(0, maxCandidates).map((item) => item.candidate);
}

export interface DualPortStunResponder {
  readonly host: string;
  readonly ports: readonly [number, number];
  close(): Promise<void>;
}

/**
 * Lightweight, stateless 2-port RFC 5389 STUN Binding Responder that can be co-hosted on Orbis Relay
 * (on non-3478 UDP ports to bypass campus UDP 3478 blocks) or inside NAT simulation tests.
 * Includes per-IP rate limiting (max 60 req/s per IP) to prevent abuse.
 */
export async function createDualPortStunResponder(options: {
  host?: string;
  portA?: number;
  portB?: number;
} = {}): Promise<DualPortStunResponder> {
  const host = options.host ?? "127.0.0.1";
  const type = host.includes(":") ? "udp6" : "udp4";
  const buckets = new Map<string, { windowStartMs: number; count: number }>();

  const bindOne = async (port: number): Promise<{ sock: DgramSocket; boundPort: number }> => {
    const sock = createSocket(type);
    await new Promise<void>((res, rej) => {
      sock.once("error", rej);
      sock.once("listening", () => res());
      sock.bind(port, host);
    });
    sock.unref();
    sock.on("message", (msg, rinfo) => {
      const txId = decodeStunBindingRequest(msg);
      if (!txId) return;
      const now = Date.now();
      let bucket = buckets.get(rinfo.address);
      if (!bucket || now - bucket.windowStartMs >= 1_000) {
        if (buckets.size > 2_048) buckets.clear();
        bucket = { windowStartMs: now, count: 0 };
        buckets.set(rinfo.address, bucket);
      }
      bucket.count += 1;
      if (bucket.count > 60) return;
      try {
        const resp = encodeStunBindingSuccessResponse(txId, rinfo.address, rinfo.port);
        sock.send(resp, rinfo.port, rinfo.address);
      } catch {
        // ignore invalid remote endpoint
      }
    });
    const addr = sock.address();
    return { sock, boundPort: typeof addr === "object" && addr ? addr.port : port };
  };

  const a = await bindOne(options.portA ?? 0);
  const b = await bindOne(options.portB ?? 0);

  return {
    host,
    ports: [a.boundPort, b.boundPort] as const,
    async close() {
      await Promise.all(
        [a.sock, b.sock].map(
          (s) =>
            new Promise<void>((res) => {
              s.removeAllListeners();
              try {
                s.close(() => res());
              } catch {
                res();
              }
            }),
        ),
      );
    },
  };
}

function hasOrbuMagic(buf: Uint8Array): boolean {
  return (
    buf.byteLength >= 4 &&
    buf[0] === REMOTE_DESKTOP_UDP_MAGIC[0] &&
    buf[1] === REMOTE_DESKTOP_UDP_MAGIC[1] &&
    buf[2] === REMOTE_DESKTOP_UDP_MAGIC[2] &&
    buf[3] === REMOTE_DESKTOP_UDP_MAGIC[3]
  );
}

/**
 * Builds a client -> Host `"ORBU"` `kind=1` authenticated handshake / keepalive ping datagram.
 * Header: `"ORBU"` (4B) + `kind=1` (1B) + `flags` (1B) + `reserved=0` (2B)
 * Nonce : 12B random
 * Body  : AES-256-GCM(key, aad=header, plaintext=tokenUtf8 + uint32BE(clientSeq)) + 16B tag
 */
export function encodeUdpHandshakePing(
  sessionKeyBase64Url: string | Uint8Array,
  token: string,
  clientSeq = 1,
  nominate = false,
): Buffer {
  const key = typeof sessionKeyBase64Url === "string"
    ? Buffer.from(sessionKeyBase64Url, "base64url")
    : Buffer.from(sessionKeyBase64Url);
  if (key.length !== 32) {
    throw new Error("UDP session key must be 32 bytes");
  }
  const header = Buffer.alloc(REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
  header.set(REMOTE_DESKTOP_UDP_MAGIC, 0);
  header[4] = REMOTE_DESKTOP_UDP_KIND_PING;
  if (nominate) header[5] = REMOTE_DESKTOP_UDP_PING_FLAG_NOMINATE;

  const nonce = randomBytes(REMOTE_DESKTOP_UDP_NONCE_BYTES);
  const tokenBytes = Buffer.from(token, "utf8");
  const plaintext = Buffer.allocUnsafe(tokenBytes.length + 4);
  tokenBytes.copy(plaintext, 0);
  plaintext.writeUInt32BE(clientSeq >>> 0, tokenBytes.length);

  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(header);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, nonce, encrypted, tag]);
}

/**
 * Verifies and decodes a Host -> client `"ORBU"` `kind=2` handshake pong datagram.
 */
export function decodeUdpHandshakePong(
  datagram: Uint8Array,
  sessionKeyBase64Url: string | Uint8Array,
  expectedToken: string,
): { clientSeq: number } {
  const key = typeof sessionKeyBase64Url === "string"
    ? Buffer.from(sessionKeyBase64Url, "base64url")
    : Buffer.from(sessionKeyBase64Url);
  if (key.length !== 32) throw new Error("UDP session key must be 32 bytes");
  const buf = Buffer.isBuffer(datagram) ? datagram : Buffer.from(datagram.buffer, datagram.byteOffset, datagram.byteLength);
  if (
    buf.length < REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES + REMOTE_DESKTOP_UDP_TAG_BYTES ||
    !hasOrbuMagic(buf) ||
    buf[4] !== REMOTE_DESKTOP_UDP_KIND_PONG ||
    buf[5] !== 0 ||
    buf[6] !== 0 ||
    buf[7] !== 0
  ) {
    throw new Error("Invalid ORBU pong header");
  }
  const header = buf.subarray(0, REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
  const nonce = buf.subarray(
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES,
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES,
  );
  const ciphertextEnd = buf.length - REMOTE_DESKTOP_UDP_TAG_BYTES;
  const ciphertext = buf.subarray(
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES,
    ciphertextEnd,
  );
  const tag = buf.subarray(ciphertextEnd);

  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  const parsed = verifyHandshakePlaintext(plaintext, expectedToken);
  if (!parsed) {
    throw new Error("UDP pong token mismatch");
  }
  return { clientSeq: parsed.clientSeq };
}

export function decodeRemoteDesktopUdpPacket(msg: Buffer, key: Uint8Array):
  { kind: number; plaintext: Buffer; nominate: boolean } | undefined {
  const minControlBytes =
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES +
    REMOTE_DESKTOP_UDP_NONCE_BYTES +
    12 +
    REMOTE_DESKTOP_UDP_TAG_BYTES;
  if (
    msg.length < minControlBytes ||
    msg.length > REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES ||
    !hasOrbuMagic(msg)
  ) {
    return;
  }

  const kind = msg[4]!;
  if (
    kind !== REMOTE_DESKTOP_UDP_KIND_PING &&
    kind !== REMOTE_DESKTOP_UDP_KIND_PONG &&
    kind !== REMOTE_DESKTOP_UDP_KIND_NACK &&
    kind !== REMOTE_DESKTOP_UDP_KIND_CONTROL &&
    kind !== REMOTE_DESKTOP_UDP_KIND_KCP &&
    kind !== REMOTE_DESKTOP_UDP_KIND_MIC_AUDIO &&
    kind !== REMOTE_DESKTOP_UDP_KIND_CAMERA_VIDEO
  ) {
    return;
  }
  if (
    (kind === REMOTE_DESKTOP_UDP_KIND_PING ||
      kind === REMOTE_DESKTOP_UDP_KIND_PONG ||
      kind === REMOTE_DESKTOP_UDP_KIND_KCP ||
      kind === REMOTE_DESKTOP_UDP_KIND_MIC_AUDIO ||
      kind === REMOTE_DESKTOP_UDP_KIND_CAMERA_VIDEO) &&
    ((msg[5]! & ~(kind === REMOTE_DESKTOP_UDP_KIND_PING ? REMOTE_DESKTOP_UDP_PING_FLAG_NOMINATE : 0)) !== 0 ||
      msg[6] !== 0 || msg[7] !== 0)
  ) {
    return;
  }
  const nackCount = msg[5]!;
  const nackFlags = msg[6]!;
  if (
    kind === REMOTE_DESKTOP_UDP_KIND_NACK &&
    (nackCount < 1 ||
      nackCount > REMOTE_DESKTOP_UDP_MAX_NACK_ENTRIES ||
      (nackFlags !== 0 && nackFlags !== REMOTE_DESKTOP_UDP_NACK_FLAG_WIDE_INDEX) ||
      msg[7] !== 0)
  ) {
    return;
  }
  const controlFlags = msg[5]!;
  if (
    kind === REMOTE_DESKTOP_UDP_KIND_CONTROL &&
    ((controlFlags & ~REMOTE_DESKTOP_UDP_CONTROL_FLAG_REQUIRES_ACK) !== 0 || msg[6] !== 0 || msg[7] !== 0)
  ) {
    return;
  }

  const header = msg.subarray(0, REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
  const nonce = msg.subarray(
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES,
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES,
  );
  const tagStart = msg.length - REMOTE_DESKTOP_UDP_TAG_BYTES;
  const ciphertext = msg.subarray(
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES,
    tagStart,
  );
  const tag = msg.subarray(tagStart);

  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    // Unauthenticated / tampered UDP packet; silently drop.
    return;
  }
  return { kind, plaintext, nominate: kind === REMOTE_DESKTOP_UDP_KIND_PING && msg[5] === REMOTE_DESKTOP_UDP_PING_FLAG_NOMINATE };
}

function verifyHandshakePlaintext(
  plaintext: Buffer,
  expectedToken: string,
): { clientSeq: number } | undefined {
  const utf8Token = Buffer.from(expectedToken, "utf8");
  if (plaintext.length >= utf8Token.length) {
    const candidate = plaintext.subarray(0, utf8Token.length);
    if (timingSafeEqual(candidate, utf8Token)) {
      const rest = plaintext.subarray(utf8Token.length);
      const clientSeq = rest.length >= 4 ? rest.readUInt32BE(0) : 0;
      return { clientSeq };
    }
  }
  const rawToken = Buffer.from(expectedToken, "base64url");
  if (rawToken.length >= 12 && plaintext.length >= rawToken.length) {
    const candidate = plaintext.subarray(0, rawToken.length);
    if (timingSafeEqual(candidate, rawToken)) {
      const rest = plaintext.subarray(rawToken.length);
      const clientSeq = rest.length >= 4 ? rest.readUInt32BE(0) : 0;
      return { clientSeq };
    }
  }
  return undefined;
}

/**
 * Builds a client -> Host `"ORBU"` `kind=5` selective chunk NACK datagram requesting immediate
 * single-RTT retransmission of up to 16 missing `(frameSeq, chunkIndex)` slices.
 * Header: `"ORBU"` (4B) + `kind=5` (1B) + `count` (1B) + `flags` (1B: `0x00` = u8 index, `0x01` = u16BE index) + `0x00` (1B)
 * Body  : AES-256-GCM(key, aad=header, plaintext=tokenUtf8 + count * (uint32BE(frameSeq) + u8|u16BE(chunkIndex))) + 16B tag
 */
export function encodeUdpChunkNack(
  sessionKeyBase64Url: string | Uint8Array,
  token: string,
  missing: readonly UdpChunkRef[],
): Buffer {
  const key = typeof sessionKeyBase64Url === "string"
    ? Buffer.from(sessionKeyBase64Url, "base64url")
    : Buffer.from(sessionKeyBase64Url);
  if (key.length !== 32) {
    throw new Error("UDP session key must be 32 bytes");
  }
  const entries = missing.slice(0, REMOTE_DESKTOP_UDP_MAX_NACK_ENTRIES);
  if (entries.length < 1) {
    throw new Error("UDP chunk NACK requires at least 1 missing chunk");
  }
  const wideIndex = entries.some((item) => item.chunkIndex > 255);
  const entryBytes = wideIndex ? 6 : 5;
  const header = Buffer.alloc(REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
  header.set(REMOTE_DESKTOP_UDP_MAGIC, 0);
  header[4] = REMOTE_DESKTOP_UDP_KIND_NACK;
  header[5] = entries.length;
  header[6] = wideIndex ? REMOTE_DESKTOP_UDP_NACK_FLAG_WIDE_INDEX : 0;

  const nonce = randomBytes(REMOTE_DESKTOP_UDP_NONCE_BYTES);
  const tokenBytes = Buffer.from(token, "utf8");
  const plaintext = Buffer.allocUnsafe(tokenBytes.length + entries.length * entryBytes);
  tokenBytes.copy(plaintext, 0);
  let offset = tokenBytes.length;
  for (const item of entries) {
    if (!Number.isInteger(item.chunkIndex) || item.chunkIndex < 0 || item.chunkIndex >= REMOTE_DESKTOP_UDP_MAX_CHUNKS) {
      throw new Error("UDP chunk NACK chunkIndex out of 12-bit bounds");
    }
    plaintext.writeUInt32BE(item.frameSeq >>> 0, offset);
    if (wideIndex) {
      plaintext.writeUInt16BE(item.chunkIndex & 0xffff, offset + 4);
    } else {
      plaintext[offset + 4] = item.chunkIndex & 0xff;
    }
    offset += entryBytes;
  }

  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(header);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, nonce, encrypted, tag]);
}

function verifyNackPlaintext(
  plaintext: Buffer,
  expectedToken: string,
  count: number,
  wideIndex = false,
): UdpChunkRef[] | undefined {
  if (count < 1 || count > REMOTE_DESKTOP_UDP_MAX_NACK_ENTRIES) return undefined;
  const entryBytes = wideIndex ? 6 : 5;
  const tailBytes = count * entryBytes;
  const utf8Token = Buffer.from(expectedToken, "utf8");
  let offset = -1;
  if (plaintext.length === utf8Token.length + tailBytes) {
    if (timingSafeEqual(plaintext.subarray(0, utf8Token.length), utf8Token)) {
      offset = utf8Token.length;
    }
  }
  if (offset < 0) {
    const rawToken = Buffer.from(expectedToken, "base64url");
    if (rawToken.length >= 12 && plaintext.length === rawToken.length + tailBytes) {
      if (timingSafeEqual(plaintext.subarray(0, rawToken.length), rawToken)) {
        offset = rawToken.length;
      }
    }
  }
  if (offset < 0) return undefined;

  const out: UdpChunkRef[] = [];
  for (let i = 0; i < count; i += 1) {
    const base = offset + i * entryBytes;
    const chunkIndex = wideIndex ? plaintext.readUInt16BE(base + 4) : plaintext[base + 4]!;
    if (chunkIndex >= REMOTE_DESKTOP_UDP_MAX_CHUNKS) return undefined;
    out.push({
      frameSeq: plaintext.readUInt32BE(base),
      chunkIndex,
    });
  }
  return out;
}

/**
 * Builds a client -> Host `"ORBU"` `kind=6` direct encrypted control datagram carrying a
 * compact UTF-8 JSON payload (`host.desktop.input` or `host.desktop.frame.ack`) directly over P2P UDP.
 * Header: `"ORBU"` (4B) + `kind=6` (1B) + `flags` (1B, bit0 = requiresAck) + `0x00,0x00` (2B)
 * Body  : AES-256-GCM(key, aad=header, plaintext=tokenUtf8 + uint32BE(controlSeq) + utf8Json) + 16B tag
 */
export function encodeUdpControlPacket(
  sessionKeyBase64Url: string | Uint8Array,
  token: string,
  controlSeq: number,
  payload: Record<string, unknown> | string | Uint8Array,
  requiresAck = false,
): Buffer {
  const key = typeof sessionKeyBase64Url === "string"
    ? Buffer.from(sessionKeyBase64Url, "base64url")
    : Buffer.from(sessionKeyBase64Url);
  if (key.length !== 32) {
    throw new Error("UDP session key must be 32 bytes");
  }
  const jsonBytes = typeof payload === "string"
    ? Buffer.from(payload, "utf8")
    : payload instanceof Uint8Array
      ? Buffer.from(payload)
      : Buffer.from(JSON.stringify(payload), "utf8");
  const tokenBytes = Buffer.from(token, "utf8");
  if (
    jsonBytes.length < 2 ||
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES +
      REMOTE_DESKTOP_UDP_NONCE_BYTES +
      tokenBytes.length +
      4 +
      jsonBytes.length +
      REMOTE_DESKTOP_UDP_TAG_BYTES >
      REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES
  ) {
    throw new Error("UDP control payload exceeds MTU-safe datagram budget");
  }
  const header = Buffer.alloc(REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
  header.set(REMOTE_DESKTOP_UDP_MAGIC, 0);
  header[4] = REMOTE_DESKTOP_UDP_KIND_CONTROL;
  header[5] = requiresAck ? REMOTE_DESKTOP_UDP_CONTROL_FLAG_REQUIRES_ACK : 0;

  const nonce = randomBytes(REMOTE_DESKTOP_UDP_NONCE_BYTES);
  const plaintext = Buffer.allocUnsafe(tokenBytes.length + 4 + jsonBytes.length);
  tokenBytes.copy(plaintext, 0);
  plaintext.writeUInt32BE(controlSeq >>> 0, tokenBytes.length);
  jsonBytes.copy(plaintext, tokenBytes.length + 4);

  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(header);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, nonce, encrypted, tag]);
}

/**
 * Builds a client -> Host `"ORBU"` `kind=9` direct encrypted microphone audio datagram carrying
 * a raw 16-byte `"ORBA"` header + encoded audio payload (`<= 1120 B`) with 0-RTT atomic delivery.
 * Header: `"ORBU"` (4B) + `kind=9` (1B) + `0x00,0x00,0x00` (3B)
 * Body  : AES-256-GCM(key, aad=header, plaintext=tokenUtf8 + rawOrbaBytes) + 16B tag
 */
export function encodeUdpMicAudioPacket(
  sessionKeyBase64Url: string | Uint8Array,
  token: string,
  rawOrbaPayload: Uint8Array,
): Buffer {
  const key = typeof sessionKeyBase64Url === "string"
    ? Buffer.from(sessionKeyBase64Url, "base64url")
    : Buffer.from(sessionKeyBase64Url);
  if (key.length !== 32) {
    throw new Error("UDP session key must be 32 bytes");
  }
  const tokenBytes = Buffer.from(token, "utf8");
  if (
    rawOrbaPayload.byteLength <= 16 ||
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES +
      REMOTE_DESKTOP_UDP_NONCE_BYTES +
      tokenBytes.length +
      rawOrbaPayload.byteLength +
      REMOTE_DESKTOP_UDP_TAG_BYTES >
      REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES
  ) {
    throw new Error("UDP mic audio payload exceeds MTU-safe datagram budget");
  }
  const header = Buffer.alloc(REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
  header.set(REMOTE_DESKTOP_UDP_MAGIC, 0);
  header[4] = REMOTE_DESKTOP_UDP_KIND_MIC_AUDIO;

  const nonce = randomBytes(REMOTE_DESKTOP_UDP_NONCE_BYTES);
  const plaintext = Buffer.allocUnsafe(tokenBytes.length + rawOrbaPayload.byteLength);
  tokenBytes.copy(plaintext, 0);
  Buffer.from(rawOrbaPayload.buffer, rawOrbaPayload.byteOffset, rawOrbaPayload.byteLength).copy(
    plaintext,
    tokenBytes.length,
  );

  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(header);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, nonce, encrypted, tag]);
}

function verifyMicAudioPlaintext(
  plaintext: Buffer,
  expectedToken: string,
): Buffer | undefined {
  const utf8Token = Buffer.from(expectedToken, "utf8");
  if (
    plaintext.length > utf8Token.length + 16 &&
    timingSafeEqual(plaintext.subarray(0, utf8Token.length), utf8Token)
  ) {
    return plaintext.subarray(utf8Token.length);
  }
  const rawToken = Buffer.from(expectedToken, "base64url");
  if (
    rawToken.length >= 12 &&
    plaintext.length > rawToken.length + 16 &&
    timingSafeEqual(plaintext.subarray(0, rawToken.length), rawToken)
  ) {
    return plaintext.subarray(rawToken.length);
  }
  return undefined;
}

/**
 * Verifies and decodes a Host -> client `"ORBU"` `kind=7` reliable control ACK datagram.
 */
export function decodeUdpControlAck(
  datagram: Uint8Array,
  sessionKeyBase64Url: string | Uint8Array,
  expectedToken: string,
): { controlSeq: number } {
  const key = typeof sessionKeyBase64Url === "string"
    ? Buffer.from(sessionKeyBase64Url, "base64url")
    : Buffer.from(sessionKeyBase64Url);
  if (key.length !== 32) throw new Error("UDP session key must be 32 bytes");
  const buf = Buffer.isBuffer(datagram) ? datagram : Buffer.from(datagram.buffer, datagram.byteOffset, datagram.byteLength);
  if (
    buf.length < REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES + 4 + REMOTE_DESKTOP_UDP_TAG_BYTES ||
    !hasOrbuMagic(buf) ||
    buf[4] !== REMOTE_DESKTOP_UDP_KIND_CONTROL_ACK ||
    buf[5] !== 0 ||
    buf[6] !== 0 ||
    buf[7] !== 0
  ) {
    throw new Error("Invalid ORBU control ACK header");
  }
  const header = buf.subarray(0, REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
  const nonce = buf.subarray(
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES,
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES,
  );
  const ciphertextEnd = buf.length - REMOTE_DESKTOP_UDP_TAG_BYTES;
  const ciphertext = buf.subarray(
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES,
    ciphertextEnd,
  );
  const tag = buf.subarray(ciphertextEnd);

  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const parsed = verifyHandshakePlaintext(plaintext, expectedToken);
  if (!parsed) {
    throw new Error("UDP control ACK token mismatch");
  }
  return { controlSeq: parsed.clientSeq };
}

function verifyControlPlaintext(
  plaintext: Buffer,
  expectedToken: string,
): { controlSeq: number; jsonBytes: Buffer } | undefined {
  const utf8Token = Buffer.from(expectedToken, "utf8");
  let offset = -1;
  if (plaintext.length >= utf8Token.length + 6) {
    if (timingSafeEqual(plaintext.subarray(0, utf8Token.length), utf8Token)) {
      offset = utf8Token.length;
    }
  }
  if (offset < 0) {
    const rawToken = Buffer.from(expectedToken, "base64url");
    if (rawToken.length >= 12 && plaintext.length >= rawToken.length + 6) {
      if (timingSafeEqual(plaintext.subarray(0, rawToken.length), rawToken)) {
        offset = rawToken.length;
      }
    }
  }
  if (offset < 0) return undefined;
  return {
    controlSeq: plaintext.readUInt32BE(offset),
    jsonBytes: plaintext.subarray(offset + 4),
  };
}

export interface DecodedUdpMediaChunk {
  frameSeq: number;
  chunkIndex: number;
  chunkCount: number;
  slice: Buffer;
}

/**
 * Verifies and decrypts a single Host -> client `"ORBU"` `kind=3` media datagram chunk.
 */
export function decodeUdpMediaChunk(
  datagram: Uint8Array,
  sessionKeyBase64Url: string | Uint8Array,
): DecodedUdpMediaChunk {
  const key = typeof sessionKeyBase64Url === "string"
    ? Buffer.from(sessionKeyBase64Url, "base64url")
    : Buffer.from(sessionKeyBase64Url);
  if (key.length !== 32) throw new Error("UDP session key must be 32 bytes");
  const buf = Buffer.isBuffer(datagram) ? datagram : Buffer.from(datagram.buffer, datagram.byteOffset, datagram.byteLength);
  const minBytes = REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES + 1 + REMOTE_DESKTOP_UDP_TAG_BYTES;
  if (
    buf.length < minBytes ||
    buf.length > REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES ||
    !hasOrbuMagic(buf) ||
    buf[4] !== REMOTE_DESKTOP_UDP_KIND_MEDIA
  ) {
    throw new Error("Invalid ORBU media chunk header");
  }
  const hi = buf[7]!;
  const chunkIndex = (((hi >>> 4) & 0x0f) << 8) | buf[5]!;
  const chunkCount = ((hi & 0x0f) << 8) | buf[6]!;
  if (chunkCount < 1 || chunkCount > REMOTE_DESKTOP_UDP_MAX_CHUNKS || chunkIndex >= chunkCount) {
    throw new Error("Invalid ORBU media chunk index/count");
  }
  const frameSeq = buf.readUInt32BE(8);
  const header = buf.subarray(0, REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES);
  const nonceStart = REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES;
  const ciphertextStart = nonceStart + REMOTE_DESKTOP_UDP_NONCE_BYTES;
  const tagStart = buf.length - REMOTE_DESKTOP_UDP_TAG_BYTES;

  const nonce = buf.subarray(nonceStart, ciphertextStart);
  const ciphertext = buf.subarray(ciphertextStart, tagStart);
  const tag = buf.subarray(tagStart);

  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const slice = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  return {
    frameSeq,
    chunkIndex,
    chunkCount,
    slice,
  };
}

/**
 * Verifies and decrypts a single atomic Host -> client `"ORBU"` `kind=4` audio datagram (`"ORBA"` payload).
 */
export function decodeUdpAudioDatagram(
  datagram: Uint8Array,
  sessionKeyBase64Url: string | Uint8Array,
): Buffer {
  const key = typeof sessionKeyBase64Url === "string"
    ? Buffer.from(sessionKeyBase64Url, "base64url")
    : Buffer.from(sessionKeyBase64Url);
  if (key.length !== 32) throw new Error("UDP session key must be 32 bytes");
  const buf = Buffer.isBuffer(datagram) ? datagram : Buffer.from(datagram.buffer, datagram.byteOffset, datagram.byteLength);
  const minBytes = REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES + 16 + REMOTE_DESKTOP_UDP_TAG_BYTES;
  if (
    buf.length < minBytes ||
    buf.length > REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES ||
    !hasOrbuMagic(buf) ||
    buf[4] !== REMOTE_DESKTOP_UDP_KIND_AUDIO ||
    buf[5] !== 0 ||
    buf[6] !== 0 ||
    buf[7] !== 0
  ) {
    throw new Error("Invalid ORBU audio datagram header");
  }
  const header = buf.subarray(0, REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
  const nonce = buf.subarray(
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES,
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES,
  );
  const tagStart = buf.length - REMOTE_DESKTOP_UDP_TAG_BYTES;
  const ciphertext = buf.subarray(
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES,
    tagStart,
  );
  const tag = buf.subarray(tagStart);

  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Encrypts a compound KCP datagram (`24..1164 B`) inside an `"ORBU"` `kind=8` AES-256-GCM UDP packet (`<= 1200 B`).
 */
export function encodeUdpKcpDatagram(
  sessionKeyBase64Url: string | Uint8Array,
  compoundKcpBytes: Uint8Array,
): Buffer {
  const key = typeof sessionKeyBase64Url === "string"
    ? Buffer.from(sessionKeyBase64Url, "base64url")
    : Buffer.from(sessionKeyBase64Url);
  if (key.length !== 32) {
    throw new Error("UDP session key must be 32 bytes");
  }
  const maxPlaintext =
    REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES -
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES -
    REMOTE_DESKTOP_UDP_NONCE_BYTES -
    REMOTE_DESKTOP_UDP_TAG_BYTES;
  if (compoundKcpBytes.byteLength < 24 || compoundKcpBytes.byteLength > maxPlaintext) {
    throw new Error(`Invalid ORBU KCP payload byte length: ${compoundKcpBytes.byteLength}`);
  }
  const header = Buffer.alloc(REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
  header.set(REMOTE_DESKTOP_UDP_MAGIC, 0);
  header[4] = REMOTE_DESKTOP_UDP_KIND_KCP;

  const nonce = randomBytes(REMOTE_DESKTOP_UDP_NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(header);
  const encrypted = Buffer.concat([cipher.update(compoundKcpBytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, nonce, encrypted, tag]);
}

/**
 * Verifies and decrypts an `"ORBU"` `kind=8` AES-256-GCM KCP datagram.
 */
export function decodeUdpKcpDatagram(
  datagram: Uint8Array,
  sessionKeyBase64Url: string | Uint8Array,
): Buffer {
  const key = typeof sessionKeyBase64Url === "string"
    ? Buffer.from(sessionKeyBase64Url, "base64url")
    : Buffer.from(sessionKeyBase64Url);
  if (key.length !== 32) throw new Error("UDP session key must be 32 bytes");
  const buf = Buffer.isBuffer(datagram)
    ? datagram
    : Buffer.from(datagram.buffer, datagram.byteOffset, datagram.byteLength);
  const minBytes =
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES +
    REMOTE_DESKTOP_UDP_NONCE_BYTES +
    24 +
    REMOTE_DESKTOP_UDP_TAG_BYTES;
  if (
    buf.length < minBytes ||
    buf.length > REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES ||
    !hasOrbuMagic(buf) ||
    buf[4] !== REMOTE_DESKTOP_UDP_KIND_KCP ||
    buf[5] !== 0 ||
    buf[6] !== 0 ||
    buf[7] !== 0
  ) {
    throw new Error("Invalid ORBU KCP datagram header");
  }
  const header = buf.subarray(0, REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
  const nonce = buf.subarray(
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES,
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES,
  );
  const tagStart = buf.length - REMOTE_DESKTOP_UDP_TAG_BYTES;
  const ciphertext = buf.subarray(
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES,
    tagStart,
  );
  const tag = buf.subarray(tagStart);

  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Reassembles authenticated `"ORBU"` `kind=3` media chunks back into complete `"ORBD"` frames,
 * tracking out-of-order chunk gaps for selective single-packet NACK retransmission.
 */
export class UdpMediaFrameReassembler {
  readonly #inflight = new Map<
    number,
    {
      chunkCount: number;
      chunks: Array<Buffer | undefined>;
      received: number;
      highestIndex: number;
      nackCounts: Uint8Array;
    }
  >();
  readonly #completed = new Set<number>();
  readonly #completedOrder: number[] = [];
  readonly #maxFrames: number;
  #latestFrameSeq: number | null = null;

  constructor(maxConcurrentFrames = 16) {
    this.#maxFrames = Math.max(2, maxConcurrentFrames);
  }

  #markCompleted(frameSeq: number): void {
    if (this.#completed.has(frameSeq)) return;
    this.#completed.add(frameSeq);
    this.#completedOrder.push(frameSeq);
    while (this.#completedOrder.length > 64) {
      const evicted = this.#completedOrder.shift();
      if (evicted !== undefined) this.#completed.delete(evicted);
    }
  }

  push(chunk: DecodedUdpMediaChunk): Buffer | undefined {
    if (this.#completed.has(chunk.frameSeq)) {
      return undefined;
    }
    if (this.#latestFrameSeq === null || chunk.frameSeq > this.#latestFrameSeq) {
      this.#latestFrameSeq = chunk.frameSeq;
    }
    if (chunk.chunkCount === 1 && chunk.chunkIndex === 0) {
      this.#inflight.delete(chunk.frameSeq);
      this.#markCompleted(chunk.frameSeq);
      return chunk.slice;
    }

    let state = this.#inflight.get(chunk.frameSeq);
    if (!state) {
      if (this.#inflight.size >= this.#maxFrames) {
        const oldestKey = this.#inflight.keys().next().value;
        if (oldestKey !== undefined) this.#inflight.delete(oldestKey);
      }
      state = {
        chunkCount: chunk.chunkCount,
        chunks: new Array<Buffer | undefined>(chunk.chunkCount),
        received: 0,
        highestIndex: -1,
        nackCounts: new Uint8Array(chunk.chunkCount),
      };
      this.#inflight.set(chunk.frameSeq, state);
    } else if (state.chunkCount !== chunk.chunkCount) {
      this.#inflight.delete(chunk.frameSeq);
      return undefined;
    }

    if (chunk.chunkIndex > state.highestIndex) {
      state.highestIndex = chunk.chunkIndex;
    }
    if (state.chunks[chunk.chunkIndex] === undefined) {
      state.chunks[chunk.chunkIndex] = chunk.slice;
      state.received += 1;
    }

    if (state.received === state.chunkCount) {
      this.#inflight.delete(chunk.frameSeq);
      this.#markCompleted(chunk.frameSeq);
      return Buffer.concat(state.chunks as Buffer[]);
    }
    return undefined;
  }

  /**
   * Collects missing `(frameSeq, chunkIndex)` slices detected via intra-frame out-of-order gaps
   * or arrival of a newer `frameSeq`, capped at `REMOTE_DESKTOP_UDP_MAX_NACK_ENTRIES` and at most
   * `REMOTE_DESKTOP_UDP_MAX_CHUNK_RETRANSMITS` NACK emissions per slice.
   */
  drainMissingChunks(latestFrameSeq?: number): UdpChunkRef[] {
    const newest = latestFrameSeq ?? this.#latestFrameSeq;
    const missing: UdpChunkRef[] = [];
    for (const [frameSeq, state] of this.#inflight.entries()) {
      const missingTotal = state.chunkCount - state.received;
      if (missingTotal <= 0) continue;
      const newerArrived = newest !== null && newest > frameSeq;
      // Scale recoverable NACK budget with frame size (up to 128 chunks on large 4K IDRs, <= 12 on small delta P-frames).
      const maxRecoverableMissing = state.chunkCount > 24
        ? Math.min(128, Math.max(24, Math.ceil(state.chunkCount * 0.2)))
        : 12;
      if (newerArrived && missingTotal > maxRecoverableMissing) continue;
      const scanLimit = newerArrived || state.highestIndex === state.chunkCount - 1
        ? state.chunkCount - 1
        : state.highestIndex - 1;
      for (let idx = 0; idx <= scanLimit; idx += 1) {
        if (
          state.chunks[idx] === undefined &&
          state.nackCounts[idx]! < REMOTE_DESKTOP_UDP_MAX_CHUNK_RETRANSMITS
        ) {
          state.nackCounts[idx]! += 1;
          missing.push({ frameSeq, chunkIndex: idx });
          if (missing.length >= REMOTE_DESKTOP_UDP_MAX_NACK_ENTRIES) {
            return missing;
          }
        }
      }
    }
    return missing;
  }

  hasOlderIncompleteFrame(frameSeq: number): boolean {
    for (const seq of this.#inflight.keys()) {
      if (seq < frameSeq && frameSeq - seq <= 8) return true;
    }
    return false;
  }

  clear(): void {
    this.#inflight.clear();
    this.#completed.clear();
    this.#completedOrder.length = 0;
    this.#latestFrameSeq = null;
  }
}

export interface RemoteDesktopUdpPeerEndpoint {
  address: string;
  port: number;
  family?: "ipv4" | "ipv6";
}

// KCP input mutates its window segment-by-segment. Validate the entire compound before any path or KCP side effects.
function validKcpCompound(packet: Buffer, expectedConv?: number): boolean {
  if (packet.length < KCP_HEADER_BYTES) return false;
  const conv = expectedConv ?? packet.readUInt32LE(0);
  let offset = 0;
  while (offset + KCP_HEADER_BYTES <= packet.length) {
    const cmd = packet[offset + 4]!;
    if (packet.readUInt32LE(offset) !== conv || cmd < KCP_CMD_PUSH || cmd > KCP_CMD_WINS) return false;
    offset += KCP_HEADER_BYTES + packet.readUInt32LE(offset + 20);
  }
  return offset === packet.length;
}

export interface RemoteDesktopUdpTransportOptions {
  expectedKcpConv?: number;
  /** Exercise production interface selection with synthetic NICs and real loopback sockets. */
  ipv4Interfaces?: typeof networkInterfaces;
  mapIpv4BindAddress?: (address: string) => string;
  /** IPv4 bind address (default `"0.0.0.0"`, or `"127.0.0.1"` in local tests). */
  bindAddress?: string;
  /** Optional IPv6 bind address (default `"::"` when `enableIpv6` is active, or `false` to disable IPv6). */
  bindAddress6?: string | false;
  /** Enable dual-stack IPv6 UDP socket for CERNET2 / China 5G IPv6 SPI firewall traversal. */
  enableIpv6?: boolean;
  /** Include 127.0.0.1 (and ::1 when IPv6 is enabled) in advertised UDP candidates. */
  includeLoopbackCandidates?: boolean;
  /** Optional network interfaces snapshot override for deterministic candidate discovery tests. */
  interfaces?: ReturnType<typeof networkInterfaces>;
  /** Optional Orbis Relay URL used to auto-derive non-3478 dual-port STUN endpoints (`34780, 34781`). */
  relayUrl?: string;
  /** STUN servers for same-socket `srflx` public IP:port discovery and NAT delta classification (`false` disables). */
  stunServers?: ReadonlyArray<{ host: string; port: number }> | false;
  /** Max inline UDP wire wait for initial STUN responses after packets are transmitted (default 180ms; late replies push asynchronously). */
  stunTimeoutMs?: number;
  /** Max inline wait for cold STUN hostname/DoH resolution before starting the UDP wire timer (default 450ms). */
  stunDnsTimeoutMs?: number;
  /** Optional STUN hostname -> usable IPv4 resolver override for deterministic slow-DoH / Fake-IP testing. */
  resolveStunHost?: (host: string) => Promise<string | undefined>;
  /** Optional RFC 6886 NAT-PMP local sub-router gateway IP (e.g. `"192.168.1.1"`), or `false` to disable. */
  natPmpGateway?: string | false;
  /** Optional custom NAT-PMP gateway UDP port for local integration testing (default 5351). */
  natPmpPort?: number;
  /** Max wait in ms for background NAT-PMP mapping response (default 140). */
  natPmpTimeoutMs?: number;
  /** Idle liveness timeout in ms before falling back to E2EE transport (default 4_000). */
  livenessTimeoutMs?: number;
  /** Active-stream un-ACKed stall timeout in ms for fast sub-400ms failover when Wi-Fi drops mid-stream (default 360). */
  stallTimeoutMs?: number;
  /** Injectable clock for deterministic liveness testing. */
  now?: () => number;
  /** Invoked when a valid authenticated UDP handshake ping locks onto the mobile peer. */
  onActivated?: (peer: RemoteDesktopUdpPeerEndpoint) => void;
  /** Invoked when asynchronous STUN `srflx` discovery adds new public candidates or refines NAT classification. */
  onCandidatesUpdated?: (offer: RemoteDesktopUdpOffer, generationChanged: boolean) => void;
  /** Invoked when an authenticated direct UDP control packet (`input` / `frame.ack`) arrives from the peer. */
  onControlMessage?: (payload: unknown, meta: { seq: number; requiresAck: boolean; onActivePath: boolean }) => void;
  /** Invoked when an authenticated `"ORBU"` `kind=8` KCP datagram arrives from the peer (ADR-0122). */
  onKcpPacket?: (compoundKcp: Buffer, peer: RemoteDesktopUdpPeerEndpoint) => void;
  /** Invoked when an authenticated `"ORBU"` `kind=9` uplink microphone `"ORBA"` audio packet arrives from the peer. */
  onMicAudioPacket?: (rawOrbaPacket: Buffer) => void;
  /** Invoked when an authenticated `"ORBU"` `kind=10` uplink camera `"ORBC"` video frame finishes reassembly. */
  onCameraPacket?: (rawOrbcPacket: Buffer) => void;
  /** Invoked when UDP liveness expires (4s with no valid ping or UDP frame ACK) or socket errors. */
  onFallback?: (reason: "liveness_timeout" | "socket_error" | "interface_removed") => void;
  /** Invoked when PMTU blackhole auto-clamp downshifts max UDP media datagrams from 1200B to 940B so caller can emit an IDR keyframe. */
  onMtuClamped?: (maxDatagramBytes: number) => void;
  /** Invoked on real-time client NACK chunk loss so closed-loop UDP BWE can adapt bitrate within 0.5 RTT before GOP collapse. */
  onCongestionLoss?: (sample: UdpCongestionLossSample) => void;
  /** Optional low-level outbound datagram router hook used by the packet-level Campus/ISP NAT Matrix Lab. */
  sendHook?: (socket: DgramSocket, packet: Uint8Array, port: number, address: string) => void;
  /** Optional inbound virtual receiver registration invoked immediately upon socket bind (before initial STUN probe). */
  registerVirtualReceiver?: (deliver: (msg: Buffer, rinfo: RemoteInfo, rxSocket?: DgramSocket) => void) => void;
  /** Optional bound global IPv6 outbound route check override for deterministic testing. */
  probeIpv6OutboundRoute?: (localIpv6: string) => Promise<boolean> | boolean;
  /** Optional test-only override allowing Asymmetric Birthday Collision against RFC1918/loopback NAT harnesses. */
  allowPrivateBirthdayTargets?: boolean;
  /** Optional auxiliary UDP socket count for `hard_sym -> cone` birthday hole-opening (default 96). */
  birthdayAuxSockets?: number;
  /** Optional maximum port probes for `cone -> hard_sym` single-socket birthday scan (default 2_368). */
  birthdayScanMaxProbes?: number;
  /** Optional initial delay in ms before `hard_sym` opens auxiliary birthday sockets (default 45). */
  birthdayOpenerDelayMs?: number;
  /** Optional initial delay in ms before `cone` begins paced birthday port scanning (default 150). */
  birthdayScanDelayMs?: number;
  /** Optional diagnostic logger. */
  log?: (line: string) => void;
}

function isUnroutableUdpSendErrno(code: string | undefined): boolean {
  return (
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH" ||
    code === "EADDRNOTAVAIL" ||
    code === "ENETDOWN"
  );
}

export interface RoutableIpv6TargetSelection {
  primary?: string;
  primaryIsOverlay?: boolean;
  extras: Array<{ address: string; rank: number; isOverlay: boolean }>;
  deadAddresses: string[];
}

/**
 * Selects routable physical Global IPv6 (`2000::/3`) and overlay VPN (`Tailscale` `fd7a:115c:a1e0::/48`)
 * socket bind targets, pruning routerless/deprecated zombie IPv6 addresses (`EHOSTUNREACH`/`ENETUNREACH`),
 * preserving the OS kernel default IPv6 source address ahead of per-NIC SLAAC capping, and reserving an
 * auxiliary slot for overlay IPv6 when a single NIC holds multiple global addresses.
 */
export async function selectRoutableIpv6Targets(options: {
  ifaces: ReturnType<typeof networkInterfaces>;
  probeGlobalRoute: (address: string) => Promise<boolean>;
  probeKernelDefaultIp6: () => Promise<string | undefined>;
}): Promise<RoutableIpv6TargetSelection> {
  const byIface = new Map<string, Array<{ address: string; rank: number; isOverlay: boolean }>>();
  const seen = new Set<string>();
  const globalToProbe: string[] = [];
  for (const [ifaceName, entries] of Object.entries(options.ifaces)) {
    if (isProxyTunInterfaceEntries(ifaceName, entries)) continue;
    const list: Array<{ address: string; rank: number; isOverlay: boolean }> = [];
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv6" || entry.internal) continue;
      const c = classifyUdpCandidateIpv6(entry.address, ifaceName, false);
      if (!c.usable || seen.has(c.cleanAddress)) continue;
      seen.add(c.cleanAddress);
      const isOverlay =
        c.cleanAddress.startsWith("fd7a:115c:a1e0:") || isOverlayVpnInterfaceName(ifaceName);
      list.push({ address: c.cleanAddress, rank: c.rank, isOverlay });
      if (!isOverlay) {
        globalToProbe.push(c.cleanAddress);
      }
    }
    if (list.length > 0) {
      byIface.set(ifaceName, list);
    }
  }

  const [probeResults, rawKernelIp6] = await Promise.all([
    globalToProbe.length > 0
      ? Promise.all(
          globalToProbe.map(async (addr) => ({
            addr,
            ok: await options.probeGlobalRoute(addr),
          })),
        )
      : Promise.resolve([]),
    options.probeKernelDefaultIp6(),
  ]);
  const kernelIp6 = rawKernelIp6?.trim().toLowerCase();

  const deadAddresses: string[] = [];
  const deadSet = new Set<string>();
  for (const res of probeResults) {
    if (!res.ok) {
      deadSet.add(res.addr);
      deadAddresses.push(res.addr);
    }
  }

  const candidates: Array<{ address: string; rank: number; isOverlay: boolean }> = [];
  for (const rawList of byIface.values()) {
    const list = rawList.filter((item) => item.isOverlay || !deadSet.has(item.address));
    if (list.length === 0) continue;
    if (list.length <= 2) {
      candidates.push(...list);
      continue;
    }
    const picked = new Set<string>();
    const pushCapped = (item: { address: string; rank: number; isOverlay: boolean } | undefined) => {
      if (item && !picked.has(item.address) && picked.size < 2) {
        picked.add(item.address);
        candidates.push(item);
      }
    };
    if (kernelIp6) {
      pushCapped(list.find((item) => !item.isOverlay && item.address === kernelIp6));
    }
    const bestRank = Math.min(...list.map((item) => item.rank));
    for (const passRank of [bestRank, Number.POSITIVE_INFINITY]) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i]!.rank <= passRank && list[i]!.address.includes("::")) {
          pushCapped(list[i]);
        }
      }
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i]!.rank <= passRank) {
          pushCapped(list[i]);
        }
      }
    }
  }

  if (candidates.length === 0) {
    return { extras: [], deadAddresses };
  }

  const kernelPhysical6 = kernelIp6
    ? candidates.find((c) => c.address === kernelIp6 && !c.isOverlay)
    : undefined;
  const physical6 = candidates.filter((c) => !c.isOverlay).sort((a, b) => a.rank - b.rank);
  const primaryItem = kernelPhysical6 ?? physical6[0] ?? candidates[0];
  if (!primaryItem) {
    return { extras: [], deadAddresses };
  }

  const remaining = candidates
    .filter((c) => c.address !== primaryItem.address)
    .sort((a, b) => a.rank - b.rank);
  let extras = remaining.slice(0, 2);
  if (!primaryItem.isOverlay && extras.length === 2 && !extras.some((e) => e.isOverlay)) {
    const topTailscale = remaining.find((c) => c.address.startsWith("fd7a:115c:a1e0:"));
    const topOverlay = topTailscale ?? remaining.find((c) => c.isOverlay);
    if (topOverlay) {
      extras = [extras[0]!, topOverlay];
    }
  }
  return {
    primary: primaryItem.address,
    primaryIsOverlay: primaryItem.isOverlay,
    extras,
    deadAddresses,
  };
}

/**
 * Per-session authenticated UDP P2P media transport (ADR-0120 §3 & §4).
 * Uses a fresh ephemeral 256-bit AES-256-GCM key and 128-bit token per session,
 * MTU-safe <= 1200-byte chunked datagrams, and automatic 4-second liveness fallback to E2EE.
 */
interface CachedUdpMediaSlice {
  frameSeq: number;
  chunkIndex: number;
  chunkCount: number;
  slice: Uint8Array;
  retransmits: number;
}

type Ipv4Binding = { address: string; port: number; rank: number; isOverlay: boolean; socket: DgramSocket };

export class RemoteDesktopUdpTransport {
  readonly #options: RemoteDesktopUdpTransportOptions;
  readonly #now: () => number;
  readonly #livenessTimeoutMs: number;
  readonly #stallTimeoutMs: number;
  readonly #key: Buffer;
  readonly #sessionKeyBase64Url: string;
  readonly #token: string;
  readonly #mediaNoncePrefix: Buffer;
  readonly #chunkCache = new Map<number, CachedUdpMediaSlice>();
  readonly #unackedUdpFrames = new Map<number, number>();
  readonly #seenReliableControlSeqs = new Set<number>();
  readonly #pendingStunTx = new Map<string, { serverKey: string; sendOrder: number }>();
  readonly #srflxSamples: Array<{ serverKey: string; address: string; port: number; sendOrder: number }> = [];
  #stunSendSeq = 0;
  #natPmpCandidate: RemoteDesktopUdpCandidate | undefined;
  #upnpCleanup: (() => Promise<void>) | undefined;
  readonly #punchBurstTimers: Array<ReturnType<typeof setTimeout>> = [];
  #remote: UdpCandidateSnapshot = { candidates: [] };
  #candidateGeneration = 1;
  #localSignature: string | undefined;
  #highestNominatedProbeSeq = 0;
  readonly #lastExcludedScanPorts = new Set<number>();
  #birthdayMode: "none" | "scanner" | "opener" = "none";
  #birthdaySignature = "";
  #exhaustedBirthdaySignature = "";
  #birthdayFullSignature = "";
  #birthdayScanStarted = false;
  #birthdayScannerArmedAt = 0;
  #birthdayEpoch = 0;
  readonly #birthdayTimers: Array<ReturnType<typeof setTimeout>> = [];
  readonly #birthdayAuxSockets: DgramSocket[] = [];
  #retainedBirthdaySocket: DgramSocket | undefined;
  readonly #pendingPacedChunks: Array<{
    frameSeq: number;
    chunkIndex: number;
    chunkCount: number;
    slice: Uint8Array;
    isKeyframe: boolean;
  }> = [];
  #pendingPacedBytes = 0;
  #paceTimer: ReturnType<typeof setTimeout> | undefined;
  #paceBatchChunks = REMOTE_DESKTOP_UDP_PACER_BATCH_CHUNKS;
  #paceChunksPerMs = REMOTE_DESKTOP_UDP_PACER_BATCH_CHUNKS;
  #paceIntervalMs = 2;
  #lastPaceDrainAtMs = 0;
  #lossWindowStartedAtMs = 0;
  #lossWindowLastSentAtMs = 0;
  #lossWindowSentChunks = 0;
  #lossWindowSentBytes = 0;
  #lossWindowLostChunks = 0;
  #lossWindowLostBytes = 0;
  #retransmittedChunks = 0;
  #sentPunchPackets = 0;

  #socket: DgramSocket | undefined;
  #refreshInFlight: Promise<RemoteDesktopUdpCandidate[]> | undefined;
  #primaryBindIpv4 = "0.0.0.0";
  readonly #extraSockets4: Ipv4Binding[] = [];
  #srflxSocket: DgramSocket | undefined;
  #activePeerSocket: DgramSocket | undefined;
  #socket6: DgramSocket | undefined;
  #primaryBindIpv6 = "::";
  #primaryIsOverlay6 = false;
  readonly #extraSockets6: Array<{ address: string; port: number; rank: number; isOverlay: boolean; socket: DgramSocket }> = [];
  readonly #deadIpv6Addresses = new Set<string>();
  #boundPort = 0;
  #boundPort6 = 0;
  #candidates: RemoteDesktopUdpCandidate[] = [];
  #natKind: RemoteDesktopNatKind = "unknown";
  #portDelta: number | undefined;
  #suppressCandidatesUpdated = false;
  #stunWaiters: Array<() => void> = [];
  #peer: RemoteDesktopUdpPeerEndpoint | undefined;
  #active = false;
  #closed = false;
  #packetCounter = 0n;
  #lastVerifiedAt = 0;
  #lastMediaProgressAt = 0;
  #mediaExpectedAt: number | null = null;
  #firstUnprovenLargeUdpSentAt: number | null = null;
  readonly #udpSentFrames = new Map<number, { sentAt: number; maxDatagramBytes: number }>();
  #hasDeliveredUdpFrameInEpoch = false;
  #fullMtuProvenInEpoch = false;
  #maxSliceBytes = REMOTE_DESKTOP_UDP_MAX_SLICE_BYTES;
  #mtuClamped = false;
  #maxSentMediaDatagramBytes = 0;
  readonly #penalizedPeers = new Map<string, { untilMs: number; strikes: number }>();
  readonly #cameraAssemblies = new Map<
    number,
    { chunkCount: number; received: number; chunks: Array<Buffer | undefined>; createdAt: number }
  >();
  #watchdogTimer: ReturnType<typeof setInterval> | undefined;

  private constructor(options: RemoteDesktopUdpTransportOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#livenessTimeoutMs = Math.max(100, options.livenessTimeoutMs ?? DEFAULT_REMOTE_DESKTOP_UDP_LIVENESS_TIMEOUT_MS);
    this.#stallTimeoutMs = Math.min(
      this.#livenessTimeoutMs,
      Math.max(120, options.stallTimeoutMs ?? DEFAULT_REMOTE_DESKTOP_UDP_STALL_TIMEOUT_MS),
    );
    this.#key = randomBytes(32);
    this.#sessionKeyBase64Url = this.#key.toString("base64url");
    this.#token = randomBytes(16).toString("base64url");
    this.#mediaNoncePrefix = randomBytes(4);
  }

  static async create(options: RemoteDesktopUdpTransportOptions = {}): Promise<RemoteDesktopUdpTransport> {
    const transport = new RemoteDesktopUdpTransport(options);
    await transport.#bind();
    await transport.#gatherInitialStunCandidates();
    return transport;
  }

  get isActive(): boolean {
    return (
      this.#active &&
      !this.#closed &&
      this.#peer !== undefined &&
      this.#socketForAddress(this.#peer.address) !== undefined
    );
  }

  get boundPort(): number {
    return this.#boundPort;
  }

  get boundPort6(): number {
    return this.#boundPort6;
  }

  get natKind(): RemoteDesktopNatKind {
    return this.#natKind;
  }

  get portDelta(): number | undefined {
    return this.#portDelta;
  }

  get sentPunchPackets(): number {
    return this.#sentPunchPackets;
  }

  get peer(): RemoteDesktopUdpPeerEndpoint | undefined {
    return this.#peer ? { ...this.#peer } : undefined;
  }

  get offer(): RemoteDesktopUdpOffer {
    return {
      sessionKey: this.#sessionKeyBase64Url,
      token: this.#token,
      candidates: [...this.#candidates],
      ...(this.#remote.supportsExplicitNomination ? { candidateGeneration: this.#candidateGeneration, supportsExplicitNomination: true } : {}),
      ...(this.#natKind !== "unknown" ? { natKind: this.#natKind } : {}),
      ...(this.#portDelta !== undefined ? { portDelta: this.#portDelta } : {}),
      supportsDirectControl: true,
    };
  }

  get retransmittedChunks(): number {
    return this.#retransmittedChunks;
  }

  get maxSliceBytes(): number {
    return this.#maxSliceBytes;
  }

  get mtuClamped(): boolean {
    return this.#mtuClamped;
  }

  get pendingPacedChunksCount(): number {
    return this.#pendingPacedChunks.length;
  }

  get pendingPacedBytes(): number {
    return this.#pendingPacedBytes;
  }

  #allIpv6SocketEntries(): Array<{ address: string; isOverlay: boolean; socket: DgramSocket }> {
    const out: Array<{ address: string; isOverlay: boolean; socket: DgramSocket }> = [];
    if (this.#socket6) {
      out.push({
        address: this.#primaryBindIpv6,
        isOverlay:
          this.#primaryIsOverlay6 ||
          this.#primaryBindIpv6.toLowerCase().startsWith("fd7a:115c:a1e0:"),
        socket: this.#socket6,
      });
    }
    for (const extra6 of this.#extraSockets6) {
      out.push({
        address: extra6.address,
        isOverlay: extra6.isOverlay || extra6.address.toLowerCase().startsWith("fd7a:115c:a1e0:"),
        socket: extra6.socket,
      });
    }
    return out;
  }

  #socketForAddress(address: string): DgramSocket | undefined {
    if (this.#peer && this.#peer.address === address && this.#activePeerSocket) {
      return this.#activePeerSocket;
    }
    if (address.includes(":")) {
      const entries6 = this.#allIpv6SocketEntries();
      if (entries6.length === 0) return undefined;
      const lower6 = address.toLowerCase();
      if (lower6.startsWith("fd7a:115c:a1e0:")) {
        const exactTs = entries6.find((e) => e.address.toLowerCase().startsWith("fd7a:115c:a1e0:"));
        if (exactTs) return exactTs.socket;
        return entries6.find((e) => e.address === "::")?.socket;
      }
      if (lower6 === "::1") {
        return entries6.find((e) => e.address === "::1" || e.address === "::")?.socket;
      }
      const nonOverlay = entries6.find(
        (e) => !e.isOverlay && !e.address.toLowerCase().startsWith("fd7a:115c:a1e0:"),
      );
      if (nonOverlay) return nonOverlay.socket;
      return entries6.find((e) => !e.address.toLowerCase().startsWith("fd7a:115c:a1e0:"))?.socket;
    }
    if (this.#extraSockets4.length > 0) {
      const parts = address.split(".");
      if (parts.length === 4) {
        const a = Number(parts[0]);
        const b = Number(parts[1]);
        if (a === 100 && b >= 64 && b <= 127) {
          const ts = this.#extraSockets4.find((e) => e.isOverlay || e.rank === 3);
          if (ts) return ts.socket;
        }
        const prefix24 = `${parts[0]}.${parts[1]}.${parts[2]}.`;
        if (!this.#primaryBindIpv4.startsWith(prefix24)) {
          const sameSubnet = this.#extraSockets4.find((e) => e.address.startsWith(prefix24));
          if (sameSubnet) return sameSubnet.socket;
        }
      }
    }
    if (!isPrivateOrOverlayIpv4(address) && this.#srflxSocket) {
      return this.#srflxSocket;
    }
    return this.#socket;
  }

  #socketsForPunchTarget(address: string): DgramSocket[] {
    if (address.includes(":")) {
      const entries6 = this.#allIpv6SocketEntries();
      if (entries6.length === 0) return [];
      const lower6 = address.toLowerCase();
      if (lower6.startsWith("fd7a:115c:a1e0:")) {
        const tsSockets = entries6
          .filter((e) => e.address.toLowerCase().startsWith("fd7a:115c:a1e0:") || e.address === "::")
          .map((e) => e.socket);
        return tsSockets;
      }
      if (lower6 === "::1") {
        return entries6
          .filter((e) => e.address === "::1" || e.address === "::")
          .map((e) => e.socket);
      }
      const out6: DgramSocket[] = [];
      for (const entry6 of entries6) {
        const isTailscaleBind = entry6.address.toLowerCase().startsWith("fd7a:115c:a1e0:");
        if (!entry6.isOverlay && !isTailscaleBind && !out6.includes(entry6.socket)) {
          out6.push(entry6.socket);
        }
      }
      for (const entry6 of entries6) {
        const isTailscaleBind = entry6.address.toLowerCase().startsWith("fd7a:115c:a1e0:");
        if (entry6.isOverlay && !isTailscaleBind && !out6.includes(entry6.socket)) {
          out6.push(entry6.socket);
        }
      }
      return out6.slice(0, 3);
    }
    if (this.#extraSockets4.length === 0) {
      return this.#socket ? [this.#socket] : [];
    }
    // Public WAN `srflx`: punch from physical non-overlay socket(s), preferring the socket that obtained STUN `srflx`
    if (!isPrivateOrOverlayIpv4(address)) {
      const out: DgramSocket[] = [];
      if (this.#srflxSocket) out.push(this.#srflxSocket);
      if (this.#socket && !out.includes(this.#socket)) out.push(this.#socket);
      for (const extra of this.#extraSockets4) {
        if (!extra.isOverlay && !out.includes(extra.socket)) {
          out.push(extra.socket);
        }
      }
      return out.slice(0, 2);
    }
    const parts = address.split(".");
    if (parts.length === 4) {
      const a = Number(parts[0]);
      const b = Number(parts[1]);
      if (a === 100 && b >= 64 && b <= 127) {
        // Ambiguous RFC 6598 (`100.64.0.0/10`) shared by Campus IPoE/PPPoE and Tailscale:
        // always probe across BOTH physical primary NIC and overlay sockets before single-NIC `/24` fast-paths.
        const dual: DgramSocket[] = [];
        if (this.#socket) dual.push(this.#socket);
        for (const extra of this.#extraSockets4) {
          if ((extra.isOverlay || extra.rank === 3) && !dual.includes(extra.socket)) {
            dual.push(extra.socket);
          }
        }
        if (dual.length > 0) return dual;
      }
      const prefix24 = `${parts[0]}.${parts[1]}.${parts[2]}.`;
      if (this.#primaryBindIpv4.startsWith(prefix24) && this.#socket) {
        return [this.#socket];
      }
      const sameSubnet = this.#extraSockets4.find((e) => e.address.startsWith(prefix24));
      if (sameSubnet) {
        return [sameSubnet.socket];
      }
    }
    // Cross-subnet RFC1918 (Campus L3 `10.x` / WireGuard `10.8.x` / ZeroTier `192.168.192.x` / Corporate VPN):
    // Happy-Eyeballs punch across both primary physical socket and overlay VPN sockets so whichever route owns the peer locks in 0.5 RTT!
    const multi: DgramSocket[] = [];
    if (this.#socket) multi.push(this.#socket);
    for (const extra of this.#extraSockets4) {
      if (!multi.includes(extra.socket)) {
        multi.push(extra.socket);
      }
      if (multi.length >= 3) break;
    }
    return multi;
  }

  /** Injects a NAT/SPI-forwarded datagram preserving the exact translated WAN RemoteInfo (used by VirtualNatRouter tests). */
  deliverVirtualDatagram(msg: Buffer, rinfo: RemoteInfo, rxSocket?: DgramSocket): void {
    this.#handleIncomingDatagram(msg, rinfo, rxSocket);
  }

  #transmitDatagram(socket: DgramSocket, packet: Uint8Array, port: number, address: string): void {
    if (this.#options.sendHook) {
      this.#options.sendHook(socket, packet, port, address);
      return;
    }
    socket.send(packet, port, address, (err) => {
      if (err) {
        this.#handleDatagramSendError(socket, address, err);
      }
    });
  }

  #handleDatagramSendError(socket: DgramSocket, targetAddress: string, err: Error): void {
    if (this.#closed) return;
    const code = (err as NodeJS.ErrnoException).code;
    const activeSessionSocket =
      this.#active && this.#peer
        ? (this.#activePeerSocket ?? this.#socketForAddress(this.#peer.address))
        : undefined;
    const isPrimary6 = socket === this.#socket6;
    const extra6Entry = !isPrimary6
      ? this.#extraSockets6.find((entry) => entry.socket === socket)
      : undefined;
    if (isPrimary6 || extra6Entry) {
      const boundAddr6 = isPrimary6 ? this.#primaryBindIpv6 : extra6Entry!.address;
      const isOverlay6 = isPrimary6
        ? (this.#primaryIsOverlay6 || boundAddr6.toLowerCase().startsWith("fd7a:115c:a1e0:"))
        : extra6Entry!.isOverlay;
      const targetIsGlobal6 =
        targetAddress.includes(":") && classifyUdpCandidateIpv6(targetAddress).rank === 2;
      if (
        socket !== activeSessionSocket &&
        !isOverlay6 &&
        boundAddr6 !== "::" &&
        boundAddr6 !== "::1" &&
        targetIsGlobal6 &&
        isUnroutableUdpSendErrno(code)
      ) {
        this.#options.log?.(
          `RemoteDesktop retiring unroutable UDPv6 socket (${boundAddr6}): ${code ?? err.message}`,
        );
        this.#retireIpv6Socket(socket, boundAddr6);
        return;
      }
    }
    if (
      this.#active &&
      this.#peer &&
      this.#peer.address === targetAddress &&
      socket === activeSessionSocket &&
      (code === "EADDRNOTAVAIL" || code === "EBADF" || code === "ENETDOWN")
    ) {
      this.#triggerFallback("socket_error");
    }
  }

  #retireIpv6Socket(deadSocket: DgramSocket, boundAddr6: string): void {
    if (this.#closed) return;
    const isPrimary6 = deadSocket === this.#socket6;
    const extraIdx = isPrimary6
      ? -1
      : this.#extraSockets6.findIndex((entry) => entry.socket === deadSocket);
    if (!isPrimary6 && extraIdx < 0) return;
    if (boundAddr6 && boundAddr6 !== "::" && boundAddr6 !== "::1") {
      this.#deadIpv6Addresses.add(boundAddr6.toLowerCase());
    }
    const prevSig = JSON.stringify(this.#candidates);
    deadSocket.removeAllListeners();
    try {
      deadSocket.close();
    } catch {
      // ignore already closed socket
    }
    if (isPrimary6) {
      const promoted = this.#extraSockets6.shift();
      if (promoted) {
        this.#socket6 = promoted.socket;
        this.#primaryBindIpv6 = promoted.address;
        this.#primaryIsOverlay6 = promoted.isOverlay;
        this.#boundPort6 = promoted.port;
      } else {
        this.#socket6 = undefined;
        this.#primaryBindIpv6 = "::";
        this.#primaryIsOverlay6 = false;
        this.#boundPort6 = 0;
      }
    } else if (extraIdx >= 0) {
      this.#extraSockets6.splice(extraIdx, 1);
    }
    if (this.#activePeerSocket === deadSocket) this.#triggerFallback("interface_removed");
    this.#rebuildCandidatesList();
    if (!this.#closed && JSON.stringify(this.#candidates) !== prevSig) {
      this.#options.onCandidatesUpdated?.(this.offer, true);
    }
  }

  #rebuildCandidatesList(): RemoteDesktopUdpCandidate[] {
    const interfaces = this.#options.ipv4Interfaces?.() ?? this.#options.interfaces;
    let local: RemoteDesktopUdpCandidate[];
    if (
      (this.#primaryBindIpv4 !== "0.0.0.0" && this.#primaryBindIpv4 !== "127.0.0.1") ||
      (this.#primaryBindIpv6 !== "::" && this.#primaryBindIpv6 !== "::1")
    ) {
      // Multi-interface explicit IPv4/IPv6 bind mode (bypasses Clash/Mihomo gVisor TUN on Windows & macOS):
      // advertise each bound IPv4 and IPv6 interface with its exact bound UDP port.
      const primaryRank = classifyUdpCandidateIpv4(this.#primaryBindIpv4).rank;
      const items: Array<{ candidate: RemoteDesktopUdpCandidate; rank: number; order: number }> = [];
      let ord = 0;
      if (this.#primaryBindIpv4 !== "0.0.0.0" && this.#primaryBindIpv4 !== "127.0.0.1" && this.#boundPort > 0) {
        items.push({
          candidate: { address: this.#primaryBindIpv4, port: this.#boundPort, family: "ipv4" },
          rank: primaryRank,
          order: ord++,
        });
      }
      if (
        this.#primaryBindIpv6 !== "::" &&
        this.#primaryBindIpv6 !== "::1" &&
        this.#boundPort6 > 0 &&
        !this.#deadIpv6Addresses.has(this.#primaryBindIpv6.toLowerCase())
      ) {
        items.push({
          candidate: { address: this.#primaryBindIpv6, port: this.#boundPort6, family: "ipv6" },
          rank: classifyUdpCandidateIpv6(
            this.#primaryBindIpv6,
            "",
            Boolean(this.#options.includeLoopbackCandidates),
          ).rank,
          order: ord++,
        });
        for (const extra6 of this.#extraSockets6) {
          if (extra6.port > 0 && !this.#deadIpv6Addresses.has(extra6.address.toLowerCase())) {
            items.push({
              candidate: { address: extra6.address, port: extra6.port, family: "ipv6" },
              rank: extra6.rank,
              order: ord++,
            });
          }
        }
      } else {
        const v6Only = discoverLocalUdpCandidates(0, {
          ...(interfaces !== undefined ? { interfaces } : {}),
          ...(this.#options.includeLoopbackCandidates !== undefined
            ? { includeLoopback: this.#options.includeLoopbackCandidates }
            : {}),
          ...(this.#boundPort6 > 0 ? { ipv6Port: this.#boundPort6 } : {}),
        }).filter((c) => c.family === "ipv6" && !this.#deadIpv6Addresses.has(c.address.toLowerCase()));
        for (const v6 of v6Only) {
          items.push({
            candidate: v6,
            rank: classifyUdpCandidateIpv6(v6.address, "", Boolean(this.#options.includeLoopbackCandidates)).rank,
            order: ord++,
          });
        }
      }
      for (const extra of this.#extraSockets4) {
        if (extra.port > 0) {
          items.push({
            candidate: { address: extra.address, port: extra.port, family: "ipv4" },
            rank: extra.rank,
            order: ord++,
          });
        }
      }
      items.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.order - b.order));
      local = items.map((i) => i.candidate);
    } else {
      local = discoverLocalUdpCandidates(this.#boundPort, {
        ...(interfaces !== undefined ? { interfaces } : {}),
        ...(this.#options.includeLoopbackCandidates !== undefined
          ? { includeLoopback: this.#options.includeLoopbackCandidates }
          : {}),
        ...(this.#boundPort6 > 0 ? { ipv6Port: this.#boundPort6 } : {}),
      }).filter((c) => c.family !== "ipv6" || !this.#deadIpv6Addresses.has(c.address.toLowerCase()));
    }
    // Compare the bound interfaces before STUN/PMP merging and the 16-candidate wire cap.
    const signature = this.#primaryBindIpv4 + ";" + local.map(c => `${c.family}|${c.address}|${c.port}`).sort().join(",");
    if (this.#localSignature !== undefined && signature !== this.#localSignature) {
      this.#candidateGeneration++;
      this.#exhaustedBirthdaySignature = "";
    }
    this.#localSignature = signature;
    const seen = new Set(local.map((c) => `${c.family}|${c.address}|${c.port}`));
    const merged = [...local];
    if (this.#natPmpCandidate) {
      const pmpKey = `${this.#natPmpCandidate.family}|${this.#natPmpCandidate.address}|${this.#natPmpCandidate.port}`;
      if (!seen.has(pmpKey)) {
        seen.add(pmpKey);
        merged.push(this.#natPmpCandidate);
      }
    }
    const authoritativeSock = this.#authoritativeSrflxSockTag();
    const effectiveSamples = authoritativeSock
      ? this.#effectiveSrflxSamplesForSock(authoritativeSock)
      : this.#srflxSamples;
    for (const sample of effectiveSamples) {
      const family = sample.address.includes(":") ? "ipv6" : "ipv4";
      const key = `${family}|${sample.address}|${sample.port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({
        address: sample.address,
        port: sample.port,
        family,
      });
      if (merged.length >= 16) break;
    }
    this.#candidates = merged.slice(0, 16);
    return [...this.#candidates];
  }

  /**
   * Refreshes local LAN / Tailscale / IPv6 + STUN `srflx` UDP candidates on the existing bound sockets
   * so mid-session network changes (ICE Restart) always advertise up-to-date Host endpoints.
   * Preserves `#exhaustedBirthdaySignature` across routine Relay telemetry (`host.desktop.state.read`)
   * unless the Host's local interface candidate set actually changed.
   */
  refreshCandidates(): RemoteDesktopUdpCandidate[] {
    void this.refreshCandidatesAsync();
    return [...this.#candidates];
  }

  /** Fixed binds rebuild synchronously. Automatic binds publish only after all sockets are ready. */
  refreshCandidatesAsync(): Promise<RemoteDesktopUdpCandidate[]> {
    if (this.#closed) return Promise.resolve([]);
    if (this.#refreshInFlight) return this.#refreshInFlight;
    if (!this.#autoBindIpv4) {
      const generation = this.#candidateGeneration;
      const candidates = this.#rebuildCandidatesList();
      if (generation !== this.#candidateGeneration) this.#options.onCandidatesUpdated?.(this.offer, true);
      void this.#fireStunRequests();
      return Promise.resolve(candidates);
    }
    this.#refreshInFlight = this.#reconcileExplicitIpv4Bindings().catch(error => {
      this.#options.log?.(`RemoteDesktop IPv4 refresh failed: ${String(error)}`);
      return [...this.#candidates];
    }).finally(() => { this.#refreshInFlight = undefined; });
    return this.#refreshInFlight;
  }

  async #reconcileExplicitIpv4Bindings(): Promise<RemoteDesktopUdpCandidate[]> {
    const targets = await this.#selectExplicitIpv4Targets();
    if (this.#closed || !this.#socket) return [];
    const previous = this.#socket;
    const generation = this.#candidateGeneration;
    await this.#applyIpv4Bindings(targets);
    if (this.#closed) return [];
    const rebuilt = this.#rebuildCandidatesList();
    if (generation !== this.#candidateGeneration) {
      this.#clearPunchBurstTimers();
      this.#teardownBirthdayState(this.#activePeerSocket);
      this.#options.onCandidatesUpdated?.(this.offer, true);
      if (this.#socket !== previous) void this.#probeNatPmpSubRouter();
    }
    void this.#fireStunRequests();
    return rebuilt;
  }

  /**
   * Atomically replaces the primary IPv4 UDP socket (`P1 -> P2`) when the Stage-1 bootstrap holdback
   * timer expired before a slow client finished STUN (so the client's premature probe may have created
   * an `UNREPLIED` `nf_conntrack` entry on `P1` at the Host's stateful firewall).
   * Binds `P2` before closing `P1` to guarantee a fresh port, refreshes STUN `srflx` while suppressing
   * intermediate `onCandidatesUpdated` notifications so the caller can punch outbound from `P2` first,
   * and preserves `sessionKey`, `token`, and IPv6/secondary sockets seamlessly.
   */
  async rebindPrimaryIpv4Port(): Promise<boolean> {
    if (this.#refreshInFlight) await this.#refreshInFlight;
    if (this.#closed || this.#active || !this.#socket) return false;
    const oldSocket = this.#socket;
    const oldPort = this.#boundPort;
    let boundNext: { socket: DgramSocket; port: number };
    try {
      boundNext = await this.#bindOneIpv4Socket(this.#primaryBindIpv4);
    } catch {
      return false;
    }
    if (this.#closed || this.#active || this.#socket !== oldSocket) {
      boundNext.socket.removeAllListeners();
      try {
        boundNext.socket.close();
      } catch {
        // ignore
      }
      return false;
    }
    this.#candidateGeneration++;
    this.#localSignature = undefined; // The next rebuild belongs to this same rebind.
    this.#socket = boundNext.socket;
    this.#boundPort = boundNext.port;
    this.#retireIpv4Socket(oldSocket, oldPort);
    this.#listenIpv4(boundNext);
    this.#resetPrimaryMapping();
    this.#pruneStunBindings();

    this.#rebuildCandidatesList();
    this.#suppressCandidatesUpdated = true;
    try {
      await this.#fireStunRequests();
    } finally {
      this.#suppressCandidatesUpdated = false;
    }
    this.#rebuildCandidatesList();
    if (!this.#closed && !this.#active) {
      void this.#probeNatPmpSubRouter();
    }
    this.#options.log?.(
      `RemoteDesktop rebound primary UDPv4 port ${oldPort} -> ${boundNext.port} (candidates=${this.#candidates.map((c) => `${c.address}:${c.port}`).join(",")})`,
    );
    return !this.#closed && !this.#active;
  }

  /**
   * Arms media-progress watchdog when the client sends an undecoded PLI (`requestKeyframe: true`) over UDP,
   * guaranteeing failover to E2EE even if 0 outbound video frames are produced while 60B PING/mouse packets keep arriving.
   */
  noteMediaExpected(): void {
    if (!this.#active || this.#closed) return;
    if (this.#mediaExpectedAt === null) {
      this.#mediaExpectedAt = this.#now();
    }
  }

  /**
   * Clears the pending PLI media-expectation watchdog when an E2EE rescue keyframe is dispatched
   * or acknowledged by the client decoder (without resetting `#unackedUdpFrames` blackhole progress timestamps).
   */
  clearMediaExpected(): void {
    if (!this.#active || this.#closed) return;
    this.#mediaExpectedAt = null;
  }

  /**
   * Refreshes UDP peer liveness when an authenticated PLI / control feedback arrives from the client
   * even before a full keyframe has finished decoding.
   */
  touchLiveness(): void {
    if (!this.#active || this.#closed) return;
    this.#lastVerifiedAt = this.#now();
  }

  /**
   * Returns true while chunks of an IDR keyframe are still queued in the micro-pacer awaiting transmission.
   */
  hasQueuedKeyframe(): boolean {
    return this.#pendingPacedChunks.some((item) => item.isKeyframe);
  }

  #isPeerPenalized(address: string, now = this.#now()): boolean {
    const clean = address.trim().toLowerCase();
    const entry = this.#penalizedPeers.get(clean);
    if (!entry) return false;
    if (now >= entry.untilMs) {
      this.#penalizedPeers.delete(clean);
      return false;
    }
    return true;
  }

  #penalizeBlackholedPeer(address: string, now = this.#now()): void {
    const clean = address.trim().toLowerCase();
    if (!clean) return;
    const prev = this.#penalizedPeers.get(clean);
    const strikes = Math.min(4, (prev?.strikes ?? 0) + 1);
    this.#penalizedPeers.set(clean, {
      untilMs: now + 15_000 * strikes,
      strikes,
    });
  }

  #resetMediaPathEpoch(now: number, resetMtuTier: boolean): void {
    this.#clearPendingPacer();
    this.#chunkCache.clear();
    this.#unackedUdpFrames.clear();
    this.#udpSentFrames.clear();
    this.#hasDeliveredUdpFrameInEpoch = false;
    this.#fullMtuProvenInEpoch = false;
    this.#firstUnprovenLargeUdpSentAt = null;
    this.#maxSentMediaDatagramBytes = 0;
    this.#lastMediaProgressAt = now;
    this.#mediaExpectedAt = null;
    this.#resetLossWindow(0);
    if (resetMtuTier) {
      this.#mtuClamped = false;
      this.#maxSliceBytes = REMOTE_DESKTOP_UDP_MAX_SLICE_BYTES;
    }
  }

  /**
   * Records that frame `seq` was delivered via E2EE fallback (e.g. a lossless E2EE rescue IDR keyframe
   * or delta P-frames ordered behind it) rather than UDP. If `isKeyframe` is true, earlier unacknowledged
   * UDP frames (`< seq`) are superseded at the client decoder and cannot prove UDP Path-MTU delivery when
   * cumulative `ack.lastSeq >= seq` returns.
   */
  noteE2eeFallbackFrameSent(seq: number, isKeyframe: boolean): void {
    if (this.#closed) return;
    let oldestSupersededAt = this.#unackedUdpFrames.get(seq);
    this.#udpSentFrames.delete(seq);
    this.#unackedUdpFrames.delete(seq);
    if (isKeyframe) {
      for (const s of this.#udpSentFrames.keys()) {
        if (s < seq) this.#udpSentFrames.delete(s);
      }
      for (const [s, sentAt] of this.#unackedUdpFrames.entries()) {
        if (s < seq) {
          if (oldestSupersededAt === undefined || sentAt < oldestSupersededAt) {
            oldestSupersededAt = sentAt;
          }
          this.#unackedUdpFrames.delete(s);
        }
      }
    }
    if (
      oldestSupersededAt !== undefined &&
      this.#unackedUdpFrames.size === 0 &&
      !this.#fullMtuProvenInEpoch &&
      this.#maxSentMediaDatagramBytes > 0 &&
      this.#mediaExpectedAt === null
    ) {
      this.#mediaExpectedAt = oldestSupersededAt;
    }
  }

  /**
   * Notifies the UDP transport that the client decoded frames up to `lastSeq`.
   * Cumulative `seq <= lastSeq` releases the send window, while active-tier MTU proof requires the exact
   * acknowledged UDP frame `lastSeq` to carry an active-tier large datagram (preventing mobile background
   * grace-period ACKs on small P-frames from falsely certifying an earlier lost `1200B` UDP keyframe).
   */
  noteFrameAck(lastSeq: number): void {
    if (!this.#active || this.#closed) return;
    const exactInfo = this.#udpSentFrames.get(lastSeq);
    for (const seq of this.#unackedUdpFrames.keys()) {
      if (seq <= lastSeq) {
        this.#unackedUdpFrames.delete(seq);
      }
    }
    for (const seq of this.#udpSentFrames.keys()) {
      if (seq <= lastSeq) {
        this.#udpSentFrames.delete(seq);
      }
    }
    if (exactInfo !== undefined) {
      this.#hasDeliveredUdpFrameInEpoch = true;
      const provesActiveTier = this.#mtuClamped
        ? exactInfo.maxDatagramBytes > 0
        : exactInfo.maxDatagramBytes > REMOTE_DESKTOP_UDP_SAFE_MTU_DATAGRAM_BYTES;
      if (provesActiveTier) {
        this.#fullMtuProvenInEpoch = true;
        this.#firstUnprovenLargeUdpSentAt = null;
      }
      const now = this.#now();
      this.#lastVerifiedAt = now;
      this.#lastMediaProgressAt = now;
      this.#mediaExpectedAt = null;
      if (this.#peer && (this.#fullMtuProvenInEpoch || this.#mtuClamped)) {
        this.#penalizedPeers.delete(this.#peer.address.trim().toLowerCase());
      }
    }
  }

  #cacheMediaSlice(frameSeq: number, chunkIndex: number, chunkCount: number, slice: Uint8Array): Uint8Array {
    const key = frameSeq * 4096 + chunkIndex;
    const ownedSlice = Uint8Array.from(slice);
    this.#chunkCache.delete(key);
    this.#chunkCache.set(key, {
      frameSeq,
      chunkIndex,
      chunkCount,
      slice: ownedSlice,
      retransmits: 0,
    });
    while (this.#chunkCache.size > REMOTE_DESKTOP_UDP_RETRANSMIT_CACHE_CHUNKS) {
      const oldestKey = this.#chunkCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.#chunkCache.delete(oldestKey);
    }
    return ownedSlice;
  }

  #clearPendingPacer(): void {
    if (this.#paceTimer !== undefined) {
      clearTimeout(this.#paceTimer);
      this.#paceTimer = undefined;
    }
    this.#pendingPacedChunks.length = 0;
    this.#pendingPacedBytes = 0;
  }

  #armUnprovenLargeUdpIfCompleted(frameSeq: number): void {
    if (this.#fullMtuProvenInEpoch || this.#firstUnprovenLargeUdpSentAt !== null) return;
    const info = this.#udpSentFrames.get(frameSeq);
    if (!info) return;
    const testsActiveTier = this.#mtuClamped
      ? info.maxDatagramBytes > 0
      : info.maxDatagramBytes > REMOTE_DESKTOP_UDP_SAFE_MTU_DATAGRAM_BYTES;
    if (testsActiveTier) {
      this.#firstUnprovenLargeUdpSentAt = info.sentAt;
    }
  }

  #flushPendingPacedChunks(): boolean {
    if (this.#paceTimer !== undefined) {
      clearTimeout(this.#paceTimer);
      this.#paceTimer = undefined;
    }
    if (this.#pendingPacedChunks.length === 0) {
      this.#pendingPacedBytes = 0;
      return true;
    }
    if (!this.isActive || !this.#peer) {
      this.#pendingPacedChunks.length = 0;
      this.#pendingPacedBytes = 0;
      return false;
    }
    const peer = this.#peer;
    while (this.#pendingPacedChunks.length > 0) {
      const item = this.#pendingPacedChunks.shift()!;
      this.#pendingPacedBytes = Math.max(0, this.#pendingPacedBytes - item.slice.byteLength);
      if (!this.#sendEncryptedMediaChunk(item.frameSeq, item.chunkIndex, item.chunkCount, item.slice, peer)) {
        this.#pendingPacedChunks.length = 0;
        this.#pendingPacedBytes = 0;
        return false;
      }
      if (item.chunkIndex === item.chunkCount - 1) {
        this.#armUnprovenLargeUdpIfCompleted(item.frameSeq);
      }
    }
    this.#pendingPacedBytes = 0;
    return true;
  }

  #resetLossWindow(now: number): void {
    this.#lossWindowStartedAtMs = now;
    this.#lossWindowLastSentAtMs = now;
    this.#lossWindowSentChunks = 0;
    this.#lossWindowSentBytes = 0;
    this.#lossWindowLostChunks = 0;
    this.#lossWindowLostBytes = 0;
  }

  #recordFirstChunkTransmit(sliceBytes: number, now: number): void {
    if (
      this.#lossWindowSentChunks === 0 ||
      now - this.#lossWindowLastSentAtMs > 80 ||
      (now - this.#lossWindowStartedAtMs >= 500 && this.#lossWindowLostChunks === 0)
    ) {
      this.#resetLossWindow(now);
    }
    this.#lossWindowLastSentAtMs = now;
    this.#lossWindowSentChunks += 1;
    this.#lossWindowSentBytes += sliceBytes;
  }

  #scheduleNextPacedBatch(): void {
    if (this.#paceTimer !== undefined || this.#pendingPacedChunks.length === 0 || this.#closed) return;
    const delayMs = this.#paceIntervalMs;
    if (this.#lastPaceDrainAtMs <= 0) {
      this.#lastPaceDrainAtMs = this.#now();
    }
    const timer = setTimeout(() => {
      this.#paceTimer = undefined;
      if (this.#closed || !this.isActive || !this.#peer) {
        this.#pendingPacedChunks.length = 0;
        this.#pendingPacedBytes = 0;
        return;
      }
      const now = this.#now();
      const rawElapsedMs = this.#lastPaceDrainAtMs > 0 ? now - this.#lastPaceDrainAtMs : delayMs;
      this.#lastPaceDrainAtMs = now;
      const clampedElapsedMs = Math.max(delayMs, Math.min(12, rawElapsedMs));
      const leakyBudgetChunks = Math.max(
        this.#paceBatchChunks,
        Math.min(48, Math.round(this.#paceChunksPerMs * clampedElapsedMs)),
      );
      const peer = this.#peer;
      const batch = Math.min(leakyBudgetChunks, this.#pendingPacedChunks.length);
      for (let i = 0; i < batch; i += 1) {
        const item = this.#pendingPacedChunks.shift()!;
        this.#pendingPacedBytes = Math.max(0, this.#pendingPacedBytes - item.slice.byteLength);
        if (!this.#sendEncryptedMediaChunk(item.frameSeq, item.chunkIndex, item.chunkCount, item.slice, peer)) {
          this.#pendingPacedChunks.length = 0;
          this.#pendingPacedBytes = 0;
          return;
        }
        this.#recordFirstChunkTransmit(item.slice.byteLength, now);
        if (item.chunkIndex === item.chunkCount - 1) {
          this.#armUnprovenLargeUdpIfCompleted(item.frameSeq);
        }
      }
      if (this.#pendingPacedChunks.length === 0) {
        this.#pendingPacedBytes = 0;
      } else {
        this.#scheduleNextPacedBatch();
      }
    }, delayMs);
    timer.unref?.();
    this.#paceTimer = timer;
  }

  #sendEncryptedMediaChunk(
    frameSeq: number,
    chunkIndex: number,
    chunkCount: number,
    slice: Uint8Array,
    peer: RemoteDesktopUdpPeerEndpoint,
  ): boolean {
    const socket = this.#socketForAddress(peer.address);
    if (!socket || this.#closed) return false;

    const header = Buffer.allocUnsafe(REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES);
    header[0] = REMOTE_DESKTOP_UDP_MAGIC[0]!;
    header[1] = REMOTE_DESKTOP_UDP_MAGIC[1]!;
    header[2] = REMOTE_DESKTOP_UDP_MAGIC[2]!;
    header[3] = REMOTE_DESKTOP_UDP_MAGIC[3]!;
    header[4] = REMOTE_DESKTOP_UDP_KIND_MEDIA;
    header[5] = chunkIndex & 0xff;
    header[6] = chunkCount & 0xff;
    header[7] = (((chunkIndex >>> 8) & 0x0f) << 4) | ((chunkCount >>> 8) & 0x0f);
    header.writeUInt32BE(frameSeq >>> 0, 8);

    const nonce = Buffer.allocUnsafe(REMOTE_DESKTOP_UDP_NONCE_BYTES);
    this.#mediaNoncePrefix.copy(nonce, 0);
    this.#packetCounter += 1n;
    nonce.writeBigUInt64BE(this.#packetCounter, 4);

    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(header);
    const encrypted = cipher.update(slice);
    const finalPart = cipher.final();
    const tag = cipher.getAuthTag();

    const datagram = Buffer.allocUnsafe(
      REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES +
      REMOTE_DESKTOP_UDP_NONCE_BYTES +
      encrypted.length +
      finalPart.length +
      REMOTE_DESKTOP_UDP_TAG_BYTES,
    );
    header.copy(datagram, 0);
    nonce.copy(datagram, REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES);
    let cursor = REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES;
    encrypted.copy(datagram, cursor);
    cursor += encrypted.length;
    if (finalPart.length > 0) {
      finalPart.copy(datagram, cursor);
      cursor += finalPart.length;
    }
    tag.copy(datagram, cursor);

    try {
      this.#transmitDatagram(socket, datagram, peer.port, peer.address);
      return true;
    } catch {
      this.#triggerFallback("socket_error");
      return false;
    }
  }

  /**
   * Encrypts and transmits an `"ORBD"` frame over UDP P2P in <= 1200-byte MTU-safe chunks
   * (12-bit chunking up to 4095 chunks / ~4.5 MiB), caching recent slices in a 2048-chunk ring
   * buffer for 1-RTT NACK retransmission, preempting stale delta chunks when a fresh IDR keyframe
   * arrives, and adapting pacing bursts to LAN vs WAN target bitrate so home-router / 5G upload
   * queues never tail-drop large IDR keyframes.
   */
  sendMediaFrame(
    frameSeq: number,
    rawOrbdPayload: Uint8Array,
    options?: { keyframe?: boolean; targetBitrateKbps?: number },
  ): boolean {
    if (!this.isActive || !this.checkLiveness()) return false;
    if (rawOrbdPayload.byteLength < 1) return false;

    const isKeyframe =
      options?.keyframe ??
      (rawOrbdPayload.byteLength >= 6 &&
        rawOrbdPayload[0] === 0x4f &&
        rawOrbdPayload[1] === 0x52 &&
        rawOrbdPayload[2] === 0x42 &&
        rawOrbdPayload[3] === 0x44 &&
        rawOrbdPayload[5] === 1);

    const peer = this.#peer!;

    if (isKeyframe && this.#pendingPacedChunks.length > 0) {
      // A fresh IDR keyframe supersedes any unsent paced chunks from older frames: drop them before the wire!
      const droppedSeqs = new Set<number>();
      for (const item of this.#pendingPacedChunks) {
        if (item.frameSeq < frameSeq) droppedSeqs.add(item.frameSeq);
      }
      this.#clearPendingPacer();
      for (const staleSeq of droppedSeqs) {
        this.#unackedUdpFrames.delete(staleSeq);
        this.#udpSentFrames.delete(staleSeq);
      }
    } else if (this.#options.sendHook !== undefined && !this.#flushPendingPacedChunks()) {
      return false;
    }

    const sliceLimit = this.#maxSliceBytes;
    const datagramBytes =
      REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES +
      REMOTE_DESKTOP_UDP_NONCE_BYTES +
      sliceLimit +
      REMOTE_DESKTOP_UDP_TAG_BYTES;
    const chunkCount = Math.ceil(rawOrbdPayload.byteLength / sliceLimit);
    if (chunkCount < 1 || chunkCount > REMOTE_DESKTOP_UDP_MAX_CHUNKS) {
      return false;
    }

    const maxFrameDatagramBytes =
      REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES +
      REMOTE_DESKTOP_UDP_NONCE_BYTES +
      Math.min(rawOrbdPayload.byteLength, sliceLimit) +
      REMOTE_DESKTOP_UDP_TAG_BYTES;
    if (maxFrameDatagramBytes > this.#maxSentMediaDatagramBytes) {
      this.#maxSentMediaDatagramBytes = maxFrameDatagramBytes;
    }

    // ADR-0157 §2.1: Continuous FIFO leaky-bucket pacer scaled directly to targetBitrateKbps (1.35x headroom,
    // clamped [8 Mbps, 160 Mbps]). Normal <= 16-chunk (~18 KB) P-frames transmit with 0ms pacing latency when
    // the queue is empty; larger bursts queue in strict `(frameSeq, chunkIndex)` FIFO order without ever
    // synchronously dumping pending chunks on back-to-back delta P-frames.
    const targetKbps = Math.max(4_000, Math.min(100_000, options?.targetBitrateKbps ?? 24_000));
    const pacingMbps = Math.max(8, Math.min(160, (targetKbps * 1.35) / 1_000));
    const chunksPerMs = ((pacingMbps * 1_000_000) / 8) * 0.001 / datagramBytes;
    this.#paceChunksPerMs = Math.max(1.2, Math.min(28, chunksPerMs));
    this.#paceBatchChunks = Math.max(3, Math.min(48, Math.round(this.#paceChunksPerMs * 2)));
    this.#paceIntervalMs = 2;

    const hadQueuedPacedChunks = this.#options.sendHook === undefined && this.#pendingPacedChunks.length > 0;
    const useMicroPacer =
      this.#options.sendHook === undefined &&
      (hadQueuedPacedChunks || chunkCount > REMOTE_DESKTOP_UDP_PACER_THRESHOLD_CHUNKS);
    const immediateLimit = hadQueuedPacedChunks
      ? 0
      : useMicroPacer
        ? REMOTE_DESKTOP_UDP_PACER_THRESHOLD_CHUNKS
        : chunkCount;
    const sentNow = this.#now();

    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
      const sliceStart = chunkIndex * sliceLimit;
      const sliceEnd = Math.min(rawOrbdPayload.byteLength, sliceStart + sliceLimit);
      const ownedSlice = this.#cacheMediaSlice(
        frameSeq,
        chunkIndex,
        chunkCount,
        rawOrbdPayload.subarray(sliceStart, sliceEnd),
      );
      if (chunkIndex < immediateLimit) {
        if (!this.#sendEncryptedMediaChunk(frameSeq, chunkIndex, chunkCount, ownedSlice, peer)) {
          this.#clearPendingPacer();
          return false;
        }
        this.#recordFirstChunkTransmit(ownedSlice.byteLength, sentNow);
      } else {
        if (this.#pendingPacedChunks.length === 0) {
          this.#lastPaceDrainAtMs = sentNow;
        }
        this.#pendingPacedChunks.push({
          frameSeq,
          chunkIndex,
          chunkCount,
          slice: ownedSlice,
          isKeyframe,
        });
        this.#pendingPacedBytes += ownedSlice.byteLength;
      }
    }
    if (this.#pendingPacedChunks.length > 0) {
      this.#scheduleNextPacedBatch();
    }

    this.#unackedUdpFrames.set(frameSeq, sentNow);
    this.#udpSentFrames.set(frameSeq, { sentAt: sentNow, maxDatagramBytes: maxFrameDatagramBytes });
    if (!useMicroPacer) {
      this.#armUnprovenLargeUdpIfCompleted(frameSeq);
    }
    if (this.#udpSentFrames.size > 512) {
      const oldestSeq = this.#udpSentFrames.keys().next().value;
      if (oldestSeq !== undefined) this.#udpSentFrames.delete(oldestSeq);
    }
    while (this.#unackedUdpFrames.size > 128) {
      const oldestSeq = this.#unackedUdpFrames.keys().next().value;
      if (oldestSeq === undefined) break;
      this.#unackedUdpFrames.delete(oldestSeq);
    }

    return true;
  }

  /**
   * Encrypts and transmits an `"ORBA"` audio packet as a single atomic `<= 1200`-byte `"ORBU"` `kind=4` datagram.
   * Never fragments across chunks so audio never competes with video frame reassembly slots.
   */
  sendAudioPacket(rawOrbaPayload: Uint8Array): boolean {
    if (!this.isActive) return false;
    const peer = this.#peer!;
    const socket = this.#socketForAddress(peer.address);
    if (!socket) return false;
    const maxPayloadBytes =
      REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES -
      REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES -
      REMOTE_DESKTOP_UDP_NONCE_BYTES -
      REMOTE_DESKTOP_UDP_TAG_BYTES;
    if (rawOrbaPayload.byteLength < 16 || rawOrbaPayload.byteLength > maxPayloadBytes) {
      return false;
    }

    const header = Buffer.alloc(REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
    header.set(REMOTE_DESKTOP_UDP_MAGIC, 0);
    header[4] = REMOTE_DESKTOP_UDP_KIND_AUDIO;

    const nonce = Buffer.allocUnsafe(REMOTE_DESKTOP_UDP_NONCE_BYTES);
    this.#mediaNoncePrefix.copy(nonce, 0);
    this.#packetCounter += 1n;
    nonce.writeBigUInt64BE(this.#packetCounter, 4);

    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(header);
    const encrypted = cipher.update(rawOrbaPayload);
    const finalPart = cipher.final();
    const tag = cipher.getAuthTag();

    const datagram = Buffer.allocUnsafe(
      REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES +
      REMOTE_DESKTOP_UDP_NONCE_BYTES +
      encrypted.length +
      finalPart.length +
      REMOTE_DESKTOP_UDP_TAG_BYTES,
    );
    header.copy(datagram, 0);
    nonce.copy(datagram, REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
    let cursor = REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES;
    encrypted.copy(datagram, cursor);
    cursor += encrypted.length;
    if (finalPart.length > 0) {
      finalPart.copy(datagram, cursor);
      cursor += finalPart.length;
    }
    tag.copy(datagram, cursor);

    try {
      this.#transmitDatagram(socket, datagram, peer.port, peer.address);
      return true;
    } catch {
      this.#triggerFallback("socket_error");
      return false;
    }
  }

  #clearPunchBurstTimers(): void {
    for (const t of this.#punchBurstTimers.splice(0)) {
      clearTimeout(t);
    }
  }

  #clearBirthdayTimers(): void {
    for (const t of this.#birthdayTimers.splice(0)) {
      clearTimeout(t);
    }
  }

  #teardownBirthdayState(keepSocket?: DgramSocket): void {
    this.#clearBirthdayTimers();
    this.#birthdayEpoch += 1;
    this.#birthdayMode = "none";
    this.#birthdaySignature = "";
    this.#birthdayFullSignature = "";
    this.#birthdayScanStarted = false;
    this.#birthdayScannerArmedAt = 0;
    for (const sock of this.#birthdayAuxSockets.splice(0)) {
      if (keepSocket && sock === keepSocket) {
        try {
          sock.setTTL(REMOTE_DESKTOP_BIRTHDAY_OPENER_DEFAULT_TTL);
        } catch {
          // ignore
        }
        try {
          sock.setRecvBufferSize(REMOTE_DESKTOP_UDP_RECV_BUFFER_BYTES);
          sock.setSendBufferSize(REMOTE_DESKTOP_UDP_SEND_BUFFER_BYTES);
        } catch {
          // Best-effort OS socket buffer promotion on winning auxiliary socket.
        }
        if (this.#retainedBirthdaySocket && this.#retainedBirthdaySocket !== sock) {
          this.#retainedBirthdaySocket.removeAllListeners();
          try {
            this.#retainedBirthdaySocket.close();
          } catch {
            // ignore
          }
        }
        this.#retainedBirthdaySocket = sock;
        continue;
      }
      sock.removeAllListeners();
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
    if (this.#retainedBirthdaySocket && this.#retainedBirthdaySocket !== keepSocket) {
      const stale = this.#retainedBirthdaySocket;
      this.#retainedBirthdaySocket = undefined;
      stale.removeAllListeners();
      try {
        stale.close();
      } catch {
        // ignore
      }
    } else if (this.#retainedBirthdaySocket && this.#retainedBirthdaySocket === keepSocket) {
      try {
        this.#retainedBirthdaySocket.setTTL(REMOTE_DESKTOP_BIRTHDAY_OPENER_DEFAULT_TTL);
      } catch {
        // ignore
      }
    }
  }

  #onPeerSocketNominated(rxSocket?: DgramSocket): void {
    if (rxSocket) {
      this.#activePeerSocket = rxSocket;
    }
    this.#clearPunchBurstTimers();
    const keepBirthday =
      rxSocket &&
      (rxSocket === this.#retainedBirthdaySocket || this.#birthdayAuxSockets.includes(rxSocket))
        ? rxSocket
        : undefined;
    if (keepBirthday && keepBirthday !== this.#retainedBirthdaySocket) {
      const addr = keepBirthday.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      this.#options.log?.(`Birthday UDP auxiliary socket nominated (localPort=${port})`);
    }
    this.#teardownBirthdayState(keepBirthday);
  }

  #isEligibleBirthdayTargetIpv4(address: string): boolean {
    if (address.includes(":")) return false;
    if (!classifyUdpCandidateIpv4(address).usable) return false;
    if (this.#options.allowPrivateBirthdayTargets) {
      return Boolean(this.#options.includeLoopbackCandidates) || !address.startsWith("127.");
    }
    return !address.startsWith("127.") && !isPrivateOrOverlayIpv4(address);
  }

  async #bindLightweightBirthdaySocket(): Promise<DgramSocket | undefined> {
    if (this.#closed) return undefined;
    const sock = createSocket({
      type: "udp4",
      sendBufferSize: 64 * 1024,
      recvBufferSize: 64 * 1024,
    });
    const srflxExtra = this.#srflxSocket
      ? this.#extraSockets4.find((e) => e.socket === this.#srflxSocket)
      : undefined;
    const bindAddr = srflxExtra?.address ?? (this.#primaryBindIpv4 || "0.0.0.0");
    try {
      await new Promise<void>((resolveBind, rejectBind) => {
        const onErr = (err: Error) => {
          sock.removeListener("listening", onListen);
          rejectBind(err);
        };
        const onListen = () => {
          sock.removeListener("error", onErr);
          resolveBind();
        };
        sock.once("error", onErr);
        sock.once("listening", onListen);
        sock.bind(0, bindAddr);
      });
    } catch {
      sock.removeAllListeners();
      try {
        sock.close();
      } catch {
        // ignore
      }
      return undefined;
    }
    sock.unref();
    sock.on("error", () => {});
    sock.on("message", (msg, rinfo) => {
      this.#handleIncomingDatagram(msg, rinfo, sock);
    });
    return sock;
  }

  /**
   * Coordinates Asymmetric Birthday Collision when exactly one peer is `cone` (`EIM`) and the other
   * is `hard_sym` (`APDM` random CGNAT) over IPv4:
   * - `cone` side scans `1024..65535` (PBA-block spiral + Fisher-Yates shuffle) from its single `srflx`
   *   socket at a campus-IDS-safe 400 pps (`4` packets / `10ms`), keeping a fixed source tuple.
   * - `hard_sym` side opens 96 lightweight auxiliary UDPv4 sockets toward the `cone` peer's fixed `srflx`
   *   endpoint (`4` sockets / `4ms`), immediately closing the other 95 sockets upon handshake lock.
   * Dual `hard_sym x hard_sym` never triggers scanning or auxiliary sockets.
   */
  #reconcileBirthdayPunch(): void {
    if (this.#closed || this.#active || !this.#socket) {
      if (this.#birthdayMode !== "none") {
        this.#teardownBirthdayState(this.#active ? this.#activePeerSocket : undefined);
      }
      return;
    }
    const localKind = this.#natKind;
    const remoteKind = this.#remote.natKind;
    const now = this.#now();
    const localPublicIps = new Set(
      this.#srflxSamples
        .map((s) => s.address)
        .filter((ip) => !ip.includes(":") && !isPrivateOrOverlayIpv4(ip) && !ip.startsWith("127.")),
    );
    const remoteHasPrivateIpv4 = this.#remote.candidates.some(
      (c) => c.family === "ipv4" && isPrivateOrOverlayIpv4(c.address),
    );

    const localCanScanFixedPort =
      localKind === "cone" || (localKind === "easy_sym" && this.#portDelta === 0);
    const remoteEligibleForScan =
      remoteKind === "hard_sym" || remoteKind === "unknown" || remoteKind === undefined;
    if (localCanScanFixedPort && remoteEligibleForScan) {
      const targets: Array<{ address: string; basePorts: number[] }> = [];
      const targetByIp = new Map<string, { address: string; basePorts: number[] }>();
      for (let i = this.#remote.candidates.length - 1; i >= 0; i -= 1) {
        const cand = this.#remote.candidates[i]!;
        if (cand.family !== "ipv4" || cand.port < 1 || cand.port > 65_535) continue;
        if (!this.#isEligibleBirthdayTargetIpv4(cand.address)) continue;
        if (remoteHasPrivateIpv4 && localPublicIps.has(cand.address)) continue;
        if (this.#isPeerPenalized(cand.address, now)) continue;
        let entry = targetByIp.get(cand.address);
        if (!entry) {
          if (targets.length >= 2) continue;
          entry = { address: cand.address, basePorts: [] };
          targetByIp.set(cand.address, entry);
          targets.push(entry);
        }
        if (!entry.basePorts.includes(cand.port) && entry.basePorts.length < 6) {
          entry.basePorts.push(cand.port);
        }
      }
      if (targets.length === 0) {
        if (this.#birthdayMode !== "none") this.#teardownBirthdayState(undefined);
        return;
      }
      const sig = `scanner|${targets.map((t) => t.address).join(",")}`;
      const fullSig = `${sig}|${targets.map((t) => t.basePorts.join("+")).join(",")}|${remoteKind ?? "unknown"}`;
      if (this.#birthdayMode === "scanner" && this.#birthdaySignature === sig) {
        if (this.#birthdayScanStarted || this.#birthdayFullSignature === fullSig) {
          return;
        }
      }
      const prevArmedAt =
        this.#birthdayMode === "scanner" && this.#birthdaySignature === sig && !this.#birthdayScanStarted
          ? this.#birthdayScannerArmedAt
          : 0;
      this.#teardownBirthdayState(undefined);
      const epoch = (this.#birthdayEpoch += 1);
      this.#birthdayMode = "scanner";
      this.#birthdaySignature = sig;
      this.#birthdayFullSignature = fullSig;
      this.#birthdayScannerArmedAt = prevArmedAt > 0 ? prevArmedAt : now;

      const totalBudget = Math.max(
        0,
        this.#options.birthdayScanMaxProbes ?? REMOTE_DESKTOP_BIRTHDAY_SCAN_MAX_PROBES,
      );
      if (totalBudget === 0) return;
      const perTargetLimit = Math.max(1, Math.ceil(totalBudget / targets.length));
      const schedules = targets
        .map((t) => ({
          address: t.address,
          ports: buildBirthdayScanPorts({
            basePorts: t.basePorts,
            excludedPorts: this.#lastExcludedScanPorts,
            maxProbes: perTargetLimit,
            seed: randomBytes(4).readUInt32LE(0),
          }),
          cursor: 0,
        }))
        .filter((s) => s.ports.length > 0);
      if (schedules.length === 0) return;

      const baseDelayMs = Math.max(
        0,
        this.#options.birthdayScanDelayMs ?? REMOTE_DESKTOP_BIRTHDAY_SCAN_DELAY_MS,
      );
      const unknownFloorMs =
        this.#options.birthdayScanDelayMs !== undefined
          ? Math.max(baseDelayMs, 40)
          : REMOTE_DESKTOP_BIRTHDAY_UNKNOWN_SCAN_DELAY_MS;
      const targetDelayMs = remoteKind === "hard_sym" ? baseDelayMs : Math.max(baseDelayMs, unknownFloorMs);
      const elapsedPreStartMs = prevArmedAt > 0 ? Math.max(0, now - prevArmedAt) : 0;
      const delayMs = Math.max(0, targetDelayMs - elapsedPreStartMs);
      this.#options.log?.(
        `Birthday UDP scanner armed -> ${targets.map((t) => `${t.address}:[${t.basePorts.join(",")}]`).join(",")} (budget=${totalBudget}, peerNat=${remoteKind ?? "unknown"}, delay=${delayMs}ms)`,
      );

      let totalSent = 0;
      let rrIdx = 0;
      const stepScan = () => {
        if (
          this.#closed ||
          this.#active ||
          this.#birthdayEpoch !== epoch ||
          this.#birthdayMode !== "scanner" ||
          this.#birthdaySignature !== sig
        ) {
          return;
        }
        this.#birthdayScanStarted = true;
        const scanSock = this.#srflxSocket ?? this.#socket;
        if (!scanSock) return;
        let sentInBatch = 0;
        while (
          sentInBatch < REMOTE_DESKTOP_BIRTHDAY_SCAN_BATCH_SIZE &&
          totalSent < totalBudget
        ) {
          let progressed = false;
          for (let tries = 0; tries < schedules.length; tries += 1) {
            const sched = schedules[rrIdx % schedules.length]!;
            rrIdx += 1;
            if (sched.cursor < sched.ports.length) {
              const port = sched.ports[sched.cursor]!;
              sched.cursor += 1;
              totalSent += 1;
              sentInBatch += 1;
              this.#sentPunchPackets += 1;
              this.#sendPong(sched.address, port, 0, scanSock);
              progressed = true;
              break;
            }
          }
          if (!progressed) break;
        }
        const hasMore = totalSent < totalBudget && schedules.some((s) => s.cursor < s.ports.length);
        if (hasMore) {
          const nextTimer = setTimeout(stepScan, REMOTE_DESKTOP_BIRTHDAY_SCAN_INTERVAL_MS);
          nextTimer.unref?.();
          this.#birthdayTimers.push(nextTimer);
        }
      };

      const startTimer = setTimeout(stepScan, delayMs);
      startTimer.unref?.();
      this.#birthdayTimers.push(startTimer);
      return;
    }

    const localHasEligiblePublicSrflx = this.#srflxSamples.some((s) =>
      this.#isEligibleBirthdayTargetIpv4(s.address),
    );
    const localEligibleForOpener =
      localKind === "hard_sym" || (localKind === "unknown" && localHasEligiblePublicSrflx);
    const remoteHasFixedPortPerIp =
      remoteKind === "cone" || (remoteKind === "easy_sym" && (this.#remote.portDelta ?? 0) === 0);
    if (localEligibleForOpener && remoteHasFixedPortPerIp) {
      let coneTarget: { address: string; port: number } | undefined;
      for (let i = this.#remote.candidates.length - 1; i >= 0; i -= 1) {
        const cand = this.#remote.candidates[i]!;
        if (cand.family !== "ipv4" || cand.port < 1 || cand.port > 65_535) continue;
        if (!this.#isEligibleBirthdayTargetIpv4(cand.address)) continue;
        if (remoteHasPrivateIpv4 && localPublicIps.has(cand.address)) continue;
        if (this.#isPeerPenalized(cand.address, now)) continue;
        coneTarget = { address: cand.address, port: cand.port };
        break;
      }
      if (!coneTarget) {
        if (this.#birthdayMode !== "none") this.#teardownBirthdayState(undefined);
        return;
      }
      const sig = birthdayOpenerSignature(coneTarget.address, this.#remote.candidates);
      if (this.#exhaustedBirthdaySignature === sig) {
        return;
      }
      if (this.#birthdayMode === "opener" && this.#birthdaySignature === sig) {
        return;
      }
      this.#exhaustedBirthdaySignature = "";
      this.#teardownBirthdayState(undefined);
      const epoch = (this.#birthdayEpoch += 1);
      this.#birthdayMode = "opener";
      this.#birthdaySignature = sig;

      const totalAux = Math.max(
        0,
        Math.min(256, this.#options.birthdayAuxSockets ?? REMOTE_DESKTOP_BIRTHDAY_AUX_SOCKETS),
      );
      if (totalAux === 0) return;

      let opened = 0;
      let refreshesLeft = REMOTE_DESKTOP_BIRTHDAY_OPENER_MAX_REFRESHES;
      const useShortTtl =
        !this.#options.allowPrivateBirthdayTargets && !coneTarget.address.startsWith("127.");
      const wave1HoleTtl = birthdayOpenerTtlForStage("wave1", useShortTtl);
      const wave2HoleTtl = birthdayOpenerTtlForStage("wave2", useShortTtl);

      const scheduleRefreshPass = () => {
        if (
          this.#closed ||
          this.#active ||
          this.#birthdayEpoch !== epoch ||
          this.#birthdayMode !== "opener" ||
          this.#birthdaySignature !== sig
        ) {
          return;
        }
        if (refreshesLeft <= 0) {
          const exhaustTimer = setTimeout(() => {
            if (
              !this.#closed &&
              !this.#active &&
              this.#birthdayEpoch === epoch &&
              this.#birthdayMode === "opener" &&
              this.#birthdaySignature === sig
            ) {
              this.#exhaustedBirthdaySignature = sig;
              this.#teardownBirthdayState(undefined);
            }
          }, REMOTE_DESKTOP_BIRTHDAY_OPENER_EXHAUST_GRACE_MS);
          exhaustTimer.unref?.();
          this.#birthdayTimers.push(exhaustTimer);
          return;
        }
        const passNumber = REMOTE_DESKTOP_BIRTHDAY_OPENER_MAX_REFRESHES - refreshesLeft + 1;
        refreshesLeft -= 1;
        const passTtl = birthdayOpenerTtlForStage(passNumber, useShortTtl);
        const refreshTimer = setTimeout(() => {
          let refreshIdx = 0;
          const stepRefresh = () => {
            if (
              this.#closed ||
              this.#active ||
              this.#birthdayEpoch !== epoch ||
              this.#birthdayMode !== "opener" ||
              this.#birthdaySignature !== sig
            ) {
              return;
            }
            const end = Math.min(refreshIdx + 8, this.#birthdayAuxSockets.length);
            for (let i = refreshIdx; i < end; i += 1) {
              const auxSock = this.#birthdayAuxSockets[i];
              if (!auxSock) continue;
              try {
                auxSock.setTTL(passTtl);
              } catch {
                // ignore
              }
              this.#sentPunchPackets += 1;
              this.#sendPong(coneTarget.address, coneTarget.port, 0, auxSock);
            }
            refreshIdx = end;
            if (refreshIdx < this.#birthdayAuxSockets.length) {
              const t = setTimeout(stepRefresh, 8);
              t.unref?.();
              this.#birthdayTimers.push(t);
            } else {
              scheduleRefreshPass();
            }
          };
          stepRefresh();
        }, REMOTE_DESKTOP_BIRTHDAY_OPENER_REFRESH_MS);
        refreshTimer.unref?.();
        this.#birthdayTimers.push(refreshTimer);
      };

      const scheduleWave2Pass = () => {
        const wave2Timer = setTimeout(() => {
          let waveIdx = 0;
          const stepWave2 = () => {
            if (
              this.#closed ||
              this.#active ||
              this.#birthdayEpoch !== epoch ||
              this.#birthdayMode !== "opener" ||
              this.#birthdaySignature !== sig
            ) {
              return;
            }
            const end = Math.min(waveIdx + 8, this.#birthdayAuxSockets.length);
            for (let i = waveIdx; i < end; i += 1) {
              const auxSock = this.#birthdayAuxSockets[i];
              if (!auxSock) continue;
              try {
                auxSock.setTTL(wave2HoleTtl);
              } catch {
                // ignore
              }
              this.#sentPunchPackets += 1;
              this.#sendPong(coneTarget.address, coneTarget.port, 0, auxSock);
            }
            waveIdx = end;
            if (waveIdx < this.#birthdayAuxSockets.length) {
              const t = setTimeout(stepWave2, 4);
              t.unref?.();
              this.#birthdayTimers.push(t);
            } else {
              scheduleRefreshPass();
            }
          };
          stepWave2();
        }, REMOTE_DESKTOP_BIRTHDAY_OPENER_WAVE2_DELAY_MS);
        wave2Timer.unref?.();
        this.#birthdayTimers.push(wave2Timer);
      };

      const stepOpenBatch = () => {
        if (
          this.#closed ||
          this.#active ||
          this.#birthdayEpoch !== epoch ||
          this.#birthdayMode !== "opener" ||
          this.#birthdaySignature !== sig
        ) {
          return;
        }
        const batchCount = Math.min(REMOTE_DESKTOP_BIRTHDAY_OPENER_BATCH_SIZE, totalAux - opened);
        opened += batchCount;
        void (async () => {
          for (let i = 0; i < batchCount; i += 1) {
            const auxSock = await this.#bindLightweightBirthdaySocket();
            if (!auxSock) continue;
            if (
              this.#closed ||
              this.#active ||
              this.#birthdayEpoch !== epoch ||
              this.#birthdayMode !== "opener" ||
              this.#birthdaySignature !== sig
            ) {
              auxSock.removeAllListeners();
              try {
                auxSock.close();
              } catch {
                // ignore
              }
              return;
            }
            try {
              auxSock.setTTL(wave1HoleTtl);
            } catch {
              // ignore
            }
            this.#birthdayAuxSockets.push(auxSock);
            this.#sentPunchPackets += 1;
            this.#sendPong(coneTarget.address, coneTarget.port, 0, auxSock);
          }
        })();
        if (opened < totalAux) {
          const nextTimer = setTimeout(stepOpenBatch, REMOTE_DESKTOP_BIRTHDAY_OPENER_BATCH_INTERVAL_MS);
          nextTimer.unref?.();
          this.#birthdayTimers.push(nextTimer);
        } else {
          scheduleWave2Pass();
        }
      };

      const baseOpenerDelayMs = Math.max(
        0,
        this.#options.birthdayOpenerDelayMs ?? REMOTE_DESKTOP_BIRTHDAY_OPENER_DELAY_MS,
      );
      const unknownOpenerFloorMs =
        this.#options.birthdayOpenerDelayMs !== undefined
          ? Math.max(baseOpenerDelayMs, 25)
          : REMOTE_DESKTOP_BIRTHDAY_UNKNOWN_OPENER_DELAY_MS;
      const delayMs =
        localKind === "hard_sym" ? baseOpenerDelayMs : Math.max(baseOpenerDelayMs, unknownOpenerFloorMs);
      this.#options.log?.(
        `Birthday UDP opener armed -> ${coneTarget.address}:${coneTarget.port} (aux=${totalAux}, localNat=${localKind}, delay=${delayMs}ms)`,
      );
      const startTimer = setTimeout(stepOpenBatch, delayMs);
      startTimer.unref?.();
      this.#birthdayTimers.push(startTimer);
      return;
    }

    if (this.#birthdayMode !== "none") {
      this.#teardownBirthdayState(undefined);
    }
  }

  /**
   * Sends lightweight hole-punch datagrams toward client-advertised LAN, Global IPv6 (CERNET2 / 5G SPI
   * firewall pinhole), Tailscale, and STUN `srflx` candidates across a synchronized 3-tick micro-burst
   * (`0ms, +65ms, +160ms`) so 5G packet loss or signaling skew never misses simultaneous open.
   * When the remote peer reports sequential `easy_sym` (`1 <= |portDelta| <= 16`) and the local side is
   * not `hard_sym`, emits a strictly bounded `<= 16`-packet linear prediction window on the single socket
   * (zero extra file descriptors, zero new destination ports across ticks, zero campus IDS / UDP DoS risk).
   */
  punchCandidates(
    candidates: readonly RemoteDesktopUdpCandidate[] | undefined,
    remoteNat?: Omit<UdpCandidateSnapshot, "candidates">,
  ): void {
    if (this.#closed || (!this.#socket && !this.#socket6)) return;
    const next = reconcileRemoteCandidates(this.#remote, { ...remoteNat, candidates: candidates ?? [] });
    if (!next) return;
    if (next.candidateGeneration !== this.#remote.candidateGeneration) {
      this.#clearPunchBurstTimers();
      this.#teardownBirthdayState(this.#activePeerSocket);
      this.#exhaustedBirthdaySignature = "";
      this.#lastExcludedScanPorts.clear();
    }
    this.#remote = next;
    if (candidates?.length) this.#punchTargets(candidates);
  }

  /** Reopen pinholes from replacement local sockets without replaying remote signaling. */
  punchRemoteCandidates(): void {
    if (!this.#closed && this.#remote.candidates.length) this.#punchTargets(this.#remote.candidates);
  }

  #punchTargets(candidates: readonly RemoteDesktopUdpCandidate[]): void {
    const { natKind: effectiveRemoteKind, portDelta: effectiveDelta } = this.#remote;
    const allowLoopback = Boolean(this.#options.includeLoopbackCandidates);
    const punched = new Set<string>();
    const baseTargets: Array<{ address: string; port: number }> = [];
    const predictedTargets: Array<{ address: string; port: number }> = [];

    const localIsSequentialEasySym =
      this.#natKind === "easy_sym" && this.#portDelta !== undefined && this.#portDelta !== 0;
    const remoteIsSequentialEasySym =
      effectiveRemoteKind === "easy_sym" &&
      effectiveDelta !== undefined &&
      effectiveDelta !== 0 &&
      Math.abs(effectiveDelta) <= 64;
    const dualSequentialEasySym = localIsSequentialEasySym && remoteIsSequentialEasySym;
    const latestPublicPortByIp = new Map<string, number>();
    if (localIsSequentialEasySym) {
      for (const cand of candidates.slice(0, 16)) {
        if (
          cand.family === "ipv4" &&
          !cand.address.includes(":") &&
          !cand.address.startsWith("127.") &&
          !isPrivateOrOverlayIpv4(cand.address)
        ) {
          latestPublicPortByIp.set(cand.address, cand.port);
        }
      }
    }

    const localPublicIps = new Set(
      this.#srflxSamples
        .map((s) => s.address)
        .filter((ip) => !ip.includes(":") && !isPrivateOrOverlayIpv4(ip) && !ip.startsWith("127.")),
    );
    const sameWanHairpinRisk = candidates.some(
      (c) =>
        c.family === "ipv4" &&
        !c.address.includes(":") &&
        !isPrivateOrOverlayIpv4(c.address) &&
        localPublicIps.has(c.address),
    );
    const localIpv4Prefixes24 = new Set<string>();
    const addPrefix24 = (ip: string) => {
      const p = ip.split(".");
      if (p.length === 4) localIpv4Prefixes24.add(`${p[0]}.${p[1]}.${p[2]}.`);
    };
    if (this.#primaryBindIpv4) addPrefix24(this.#primaryBindIpv4);
    for (const lc of this.#candidates) {
      if (lc.family === "ipv4" && isPrivateOrOverlayIpv4(lc.address)) addPrefix24(lc.address);
    }
    const isSameLocalSubnet24 = (ip: string): boolean => {
      if (ip.startsWith("127.")) return true;
      const p = ip.split(".");
      return p.length === 4 && localIpv4Prefixes24.has(`${p[0]}.${p[1]}.${p[2]}.`);
    };

    const deferredSpentStunTargets: Array<{ address: string; port: number }> = [];
    for (const cand of candidates.slice(0, 16)) {
      if (cand.port < 1 || cand.port > 65_535) continue;
      if (cand.family === "ipv6" || cand.address.includes(":")) {
        const v6 = classifyUdpCandidateIpv6(cand.address, "", allowLoopback);
        if (!v6.usable || !this.#socket6) continue;
        const key = `ipv6|${v6.cleanAddress}|${cand.port}`;
        if (punched.has(key)) continue;
        punched.add(key);
        baseTargets.push({ address: v6.cleanAddress, port: cand.port });
      } else {
        const v4 = classifyUdpCandidateIpv4(cand.address);
        if (!v4.usable || (!allowLoopback && cand.address.startsWith("127.")) || !this.#socket) continue;
        const latestPort = latestPublicPortByIp.get(cand.address);
        if (latestPort !== undefined && cand.port !== latestPort) continue;
        const key = `ipv4|${cand.address}|${cand.port}`;
        if (punched.has(key)) continue;
        punched.add(key);
        // On cross-WAN `easy_sym(Δ!=0) x easy_sym(Δ!=0)`, both the peer's already-spent STUN port and any
        // cross-subnet private IPv4 routed out our physical default gateway would burn local NAT steps before
        // `k = 1..16`, shifting the two ladders out of phase. Defer them right behind `predictedTargets`.
        if (dualSequentialEasySym && !sameWanHairpinRisk && !isSameLocalSubnet24(cand.address)) {
          deferredSpentStunTargets.push({ address: cand.address, port: cand.port });
        } else {
          baseTargets.push({ address: cand.address, port: cand.port });
        }
      }
    }

    // Detect Same-WAN-IP Hairpin-Broken Campus / Enterprise topology (`localPublicIps ∩ remotePublicIps != ∅`):
    // border gateways like `218.194.32.1` drop hairpin packets to their own public IP, so we also run bounded
    // adjacent/delta port prediction directly against cross-subnet campus L3 / sub-router private IPv4 candidates!
    const intranetHairpinBypassCand = sameWanHairpinRisk
      ? [...candidates]
          .reverse()
          .find(
            (c) =>
              c.family === "ipv4" &&
              !c.address.includes(":") &&
              !c.address.startsWith("127.") &&
              classifyUdpCandidateIpv4(c.address).usable &&
              isPrivateOrOverlayIpv4(c.address),
          )
      : undefined;

    // Campus-safe bounded linear port prediction for Cone/EasySym <-> EasySymmetric / Clustered 5G CGNAT (max 16 ports total!)
    const delta = effectiveDelta;
    const publicTargetCand =
      intranetHairpinBypassCand ??
      [...candidates]
        .reverse()
        .find(
          (c) =>
            c.family === "ipv4" &&
            !c.address.includes(":") &&
            classifyUdpCandidateIpv4(c.address).usable &&
            !isPrivateOrOverlayIpv4(c.address),
        ) ??
      [...candidates]
        .reverse()
        .find((c) => c.family === "ipv4" && !c.address.includes(":") && classifyUdpCandidateIpv4(c.address).usable);
    if (
      this.#socket &&
      publicTargetCand &&
      (allowLoopback || !publicTargetCand.address.startsWith("127."))
    ) {
      if (effectiveRemoteKind === "easy_sym" && delta !== undefined && delta !== 0 && Math.abs(delta) <= 64) {
        for (let k = 1; k <= REMOTE_DESKTOP_CAMPUS_MAX_PREDICT_PACKETS; k += 1) {
          const predictedPort = publicTargetCand.port + delta * k;
          if (predictedPort < 1024 || predictedPort > 65_535) continue;
          const key = `ipv4|${publicTargetCand.address}|${predictedPort}`;
          if (punched.has(key)) continue;
          punched.add(key);
          predictedTargets.push({ address: publicTargetCand.address, port: predictedPort });
          if (predictedTargets.length >= REMOTE_DESKTOP_CAMPUS_MAX_PREDICT_PACKETS) break;
        }
      } else if (
        this.#natKind !== "hard_sym" &&
        (intranetHairpinBypassCand !== undefined ||
          ((effectiveRemoteKind === "hard_sym" || effectiveRemoteKind === "unknown" || !effectiveRemoteKind ||
            (effectiveRemoteKind === "easy_sym" && (delta ?? 0) === 0)) &&
            !isPrivateOrOverlayIpv4(publicTargetCand.address)))
      ) {
        for (const off of [1, 2, 3, 4, 5, 6, -1, -2]) {
          const predictedPort = publicTargetCand.port + off;
          if (predictedPort < 1024 || predictedPort > 65_535) continue;
          const key = `ipv4|${publicTargetCand.address}|${predictedPort}`;
          if (punched.has(key)) continue;
          punched.add(key);
          predictedTargets.push({ address: publicTargetCand.address, port: predictedPort });
        }
      }
    }

    this.#lastExcludedScanPorts.clear();
    for (const t of baseTargets) {
      if (!t.address.includes(":")) this.#lastExcludedScanPorts.add(t.port);
    }
    for (const t of predictedTargets) {
      this.#lastExcludedScanPorts.add(t.port);
    }
    for (const t of deferredSpentStunTargets) {
      this.#lastExcludedScanPorts.add(t.port);
    }

    if (baseTargets.length === 0 && predictedTargets.length === 0 && deferredSpentStunTargets.length === 0) return;

    const wasActiveAtPunchStart = this.#active;
    const priorPeerKey = this.#peer ? `${this.#peer.address}:${this.#peer.port}` : undefined;
    const fireRound = (includePredicted: boolean) => {
      if (this.#closed) return;
      if (!wasActiveAtPunchStart && this.#active) return;
      const curPeerKey = this.#peer ? `${this.#peer.address}:${this.#peer.port}` : undefined;
      if (wasActiveAtPunchStart && curPeerKey !== priorPeerKey) return;
      const probe = (t: { address: string; port: number }) => {
        for (const sock of this.#socketsForPunchTarget(t.address)) {
          if (sock === this.#activePeerSocket && `${t.address}:${t.port}` === curPeerKey) continue;
          this.#sentPunchPackets += 1;
          this.#sendPong(t.address, t.port, 0, sock);
        }
      };
      baseTargets.forEach(probe);
      if (includePredicted) predictedTargets.forEach(probe);
      deferredSpentStunTargets.forEach(probe);
    };

    this.#clearPunchBurstTimers();
    fireRound(true);
    const punchSchedule: ReadonlyArray<readonly [number, boolean]> = wasActiveAtPunchStart
      ? [
          [65, true],
          [180, false],
          [420, false],
        ]
      : [
          [12, false],
          [65, true],
          [160, false],
          [350, true],
          [600, false],
          [900, true],
          [1250, false],
          [1650, true],
          [2150, false],
          [2700, false],
          [3250, false],
        ];
    for (const [delayMs, withPred] of punchSchedule) {
      const timer = setTimeout(() => {
        fireRound(withPred);
      }, delayMs);
      timer.unref?.();
      this.#punchBurstTimers.push(timer);
    }
    this.#reconcileBirthdayPunch();
  }

  /**
   * Encrypts and sends a compound KCP datagram (`ORBU kind=8`) to the currently nominated UDP peer.
   */
  sendKcpDatagram(compoundKcpBytes: Uint8Array): boolean {
    if (!this.#active || this.#closed || !this.#peer) return false;
    const socket = this.#socketForAddress(this.#peer.address);
    if (!socket) return false;
    try {
      const packet = encodeUdpKcpDatagram(this.#key, compoundKcpBytes);
      this.#transmitDatagram(socket, packet, this.#peer.port, this.#peer.address);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Evaluates 4s idle liveness, fast active-stream stall failover, and asymmetric media-blackhole
   * failover (when 60B PING/mouse packets still arrive from the client, but 1200B outbound video
   * datagrams are blackholed/dropped so decoded media ACKs stop advancing).
   */
  checkLiveness(): boolean {
    if (!this.#active || this.#closed) return false;
    const now = this.#now();
    if (now - this.#lastVerifiedAt >= this.#livenessTimeoutMs) {
      this.#triggerFallback("liveness_timeout");
      return false;
    }
    const hasDeliveredAnyUdpMedia = this.#hasDeliveredUdpFrameInEpoch;
    const hasProvenActiveTierMtu = this.#fullMtuProvenInEpoch;
    const hasSentAnyUdpMedia = this.#maxSentMediaDatagramBytes > 0 || this.#udpSentFrames.size > 0;
    const blackholeTimeoutMs = Math.min(
      this.#livenessTimeoutMs,
      Math.max(this.#stallTimeoutMs, DEFAULT_REMOTE_DESKTOP_UDP_MEDIA_BLACKHOLE_TIMEOUT_MS),
    );
    const mtuClampThresholdMs = Math.max(220, Math.floor(blackholeTimeoutMs * 0.52));
    const tryClampMtuBeforeFallback = (): boolean => {
      if (
        this.#mtuClamped ||
        hasProvenActiveTierMtu ||
        this.#firstUnprovenLargeUdpSentAt === null ||
        now - this.#lastVerifiedAt >= this.#stallTimeoutMs
      ) {
        return false;
      }
      const hadMediaExpected = this.#mediaExpectedAt !== null;
      this.#mtuClamped = true;
      this.#maxSliceBytes = REMOTE_DESKTOP_UDP_SAFE_MTU_SLICE_BYTES;
      this.#resetMediaPathEpoch(now, false);
      if (hadMediaExpected) {
        this.#mediaExpectedAt = now;
      }
      this.#options.log?.(
        `RemoteDesktop UDP PMTU blackhole suspected -> clamping datagram payload to ${REMOTE_DESKTOP_UDP_SAFE_MTU_DATAGRAM_BYTES}B`,
      );
      this.#options.onMtuClamped?.(REMOTE_DESKTOP_UDP_SAFE_MTU_DATAGRAM_BYTES);
      return true;
    };
    if (!this.#fullMtuProvenInEpoch && this.#firstUnprovenLargeUdpSentAt !== null) {
      const unprovenAge = now - this.#firstUnprovenLargeUdpSentAt;
      if (unprovenAge >= mtuClampThresholdMs && tryClampMtuBeforeFallback()) {
        return true;
      }
      if (unprovenAge >= blackholeTimeoutMs) {
        if (this.#peer && !hasDeliveredAnyUdpMedia) {
          this.#penalizeBlackholedPeer(this.#peer.address, now);
        }
        this.#triggerFallback("liveness_timeout");
        return false;
      }
    }
    if (this.#unackedUdpFrames.size >= 1) {
      const oldestSentAt = this.#unackedUdpFrames.values().next().value;
      if (oldestSentAt !== undefined) {
        const oldestAge = now - oldestSentAt;
        if (
          this.#unackedUdpFrames.size >= REMOTE_DESKTOP_UDP_STALL_MIN_UNACKED_FRAMES &&
          now - this.#lastVerifiedAt >= this.#stallTimeoutMs &&
          oldestAge >= this.#stallTimeoutMs
        ) {
          this.#triggerFallback("liveness_timeout");
          return false;
        }
        if (oldestAge >= mtuClampThresholdMs && now - this.#lastMediaProgressAt >= mtuClampThresholdMs) {
          if (tryClampMtuBeforeFallback()) {
            return true;
          }
        }
        if (oldestAge >= blackholeTimeoutMs && now - this.#lastMediaProgressAt >= blackholeTimeoutMs) {
          // Only blacklist the peer IP when 0 UDP media frames have ever been decoded on this PathEpoch.
          // A peer that already decoded UDP frames has proven media reachability; transient fades fail over without a 15-60s lockout.
          if (this.#peer && !hasDeliveredAnyUdpMedia) {
            this.#penalizeBlackholedPeer(this.#peer.address, now);
          }
          this.#triggerFallback("liveness_timeout");
          return false;
        }
      }
    }
    if (this.#mediaExpectedAt !== null) {
      if (
        now - this.#mediaExpectedAt >= mtuClampThresholdMs &&
        this.#lastMediaProgressAt <= this.#mediaExpectedAt &&
        tryClampMtuBeforeFallback()
      ) {
        return true;
      }
      if (now - this.#mediaExpectedAt >= blackholeTimeoutMs && this.#lastMediaProgressAt <= this.#mediaExpectedAt) {
        // Penalize the peer IP only if UDP media datagrams were actually transmitted and never once decoded;
        // pure 0-frame Host encoder starvation (`!hasSentAnyUdpMedia`) or proven-MTU peers must not be blacklisted!
        if (this.#peer && hasSentAnyUdpMedia && !hasDeliveredAnyUdpMedia) {
          this.#penalizeBlackholedPeer(this.#peer.address, now);
        }
        this.#triggerFallback("liveness_timeout");
        return false;
      }
    }
    return true;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#active = false;
    this.#peer = undefined;
    this.#srflxSocket = undefined;
    this.#activePeerSocket = undefined;
    const upnpCleanup = this.#upnpCleanup;
    this.#upnpCleanup = undefined;
    if (upnpCleanup) {
      void upnpCleanup().catch(() => {});
    }
    this.#clearPunchBurstTimers();
    this.#teardownBirthdayState(undefined);
    this.#remote = { candidates: [] };
    this.#lastExcludedScanPorts.clear();
    this.#clearPendingPacer();
    this.#chunkCache.clear();
    this.#unackedUdpFrames.clear();
    this.#pendingStunTx.clear();
    this.#cameraAssemblies.clear();
    for (const wake of this.#stunWaiters.splice(0)) wake();
    if (this.#watchdogTimer !== undefined) {
      clearInterval(this.#watchdogTimer);
      this.#watchdogTimer = undefined;
    }
    if (this.#boundPort > 0) {
      ACTIVE_LOCAL_ORBIS_RD_UDP_PORTS.delete(this.#boundPort);
    }
    for (const extra of this.#extraSockets4) {
      if (extra.port > 0) {
        ACTIVE_LOCAL_ORBIS_RD_UDP_PORTS.delete(extra.port);
      }
    }
    const socket4 = this.#socket;
    const extras4 = this.#extraSockets4.splice(0).map((e) => e.socket);
    const socket6 = this.#socket6;
    const extras6 = this.#extraSockets6.splice(0).map((e) => e.socket);
    this.#socket = undefined;
    this.#socket6 = undefined;
    for (const sock of [socket4, ...extras4, socket6, ...extras6]) {
      if (!sock) continue;
      sock.removeAllListeners();
      try {
        sock.close();
      } catch {
        // ignore already closed socket
      }
    }
  }

  /**
   * Queries the OS kernel routing table via a zero-packet UDP `connect()` probe to discover which local
   * interface IPv4 actually owns the internet default gateway (avoiding VirtualBox/VMware/offline-NIC order traps).
   */
  async #probeKernelDefaultRouteIpv4(): Promise<string | undefined> {
    for (const probeTarget of ["223.5.5.5", "1.1.1.1"]) {
      const probe = createSocket("udp4");
      probe.unref();
      try {
        const localIp = await new Promise<string | undefined>((resolveProbe) => {
          const timer = setTimeout(() => resolveProbe(undefined), 60);
          timer.unref?.();
          probe.once("error", () => {
            clearTimeout(timer);
            resolveProbe(undefined);
          });
          probe.connect(53, probeTarget, () => {
            clearTimeout(timer);
            try {
              const addr = probe.address();
              resolveProbe(typeof addr === "object" && addr !== null ? addr.address : undefined);
            } catch {
              resolveProbe(undefined);
            }
          });
        });
        if (localIp && localIp !== "0.0.0.0" && !localIp.startsWith("127.")) {
          return localIp;
        }
      } finally {
        try {
          probe.close();
        } catch {
          // ignore
        }
      }
    }
    return undefined;
  }

  get #autoBindIpv4(): boolean {
    return this.#options.bindAddress === undefined && (this.#options.ipv4Interfaces !== undefined ||
      (!this.#options.sendHook && !this.#options.interfaces && !this.#options.includeLoopbackCandidates));
  }

  /**
   * Discovers physical vs overlay (Tailscale / WireGuard / ZeroTier / Corporate VPN) local IPv4 addresses:
   * 1. Queries the OS kernel FIB (`#probeKernelDefaultRouteIpv4`) first so multi-NIC machines (e.g. offline
   *    camera/NAS Ethernet + Wi-Fi + VMware/VirtualBox) always pick the true internet-routed physical NIC!
   * 2. When a user-space Fake-IP TUN (Clash / Mihomo / Sing-box / Surge) hijacks `0.0.0.0/1`, bypasses the
   *    proxy TUN by binding directly to physical NIC(s) while keeping dedicated auxiliary sockets for
   *    secondary physical NICs and overlay VPNs (`Tailscale`, `WireGuard`, `ZeroTier`, `OpenVPN`).
   */
  async #selectExplicitIpv4Targets(): Promise<{
    primary?: string;
    extras: Array<{ address: string; rank: number; isOverlay: boolean }>;
  }> {
    if (!this.#autoBindIpv4) return { extras: [] };
    const ifaces = (this.#options.ipv4Interfaces ?? networkInterfaces)();
    const candidates: Array<{ ifaceName: string; address: string; rank: number; isOverlay: boolean }> = [];
    const seen = new Set<string>();
    for (const [ifaceName, entries] of Object.entries(ifaces)) {
      if (isProxyTunInterfaceEntries(ifaceName, entries)) continue;
      for (const entry of entries ?? []) {
        if (entry.family !== "IPv4" || entry.internal) continue;
        if (entry.address.startsWith("127.")) continue;
        if (seen.has(entry.address)) continue;
        const c = classifyUdpCandidateIpv4(entry.address, ifaceName);
        if (!c.usable) continue;
        seen.add(entry.address);
        const isOverlay = isOverlayVpnInterfaceName(ifaceName);
        candidates.push({ ifaceName, address: entry.address, rank: c.rank, isOverlay });
      }
    }
    const kernelDefaultIp = this.#options.ipv4Interfaces ? undefined : await this.#probeKernelDefaultRouteIpv4();
    const kernelPhysical = kernelDefaultIp
      ? candidates.find((c) => c.address === kernelDefaultIp && !c.isOverlay && (c.rank === 1 || c.rank === 2 || c.rank === 3 || c.rank === 5))
      : undefined;

    const physical = candidates
      .filter((c) => !c.isOverlay && (c.rank === 1 || c.rank === 2 || c.rank === 3 || c.rank === 5))
      .sort((a, b) => a.rank - b.rank);

    const primaryEntry = kernelPhysical ?? physical[0];
    const primary = primaryEntry?.address;
    if (!primaryEntry || !primary) {
      return { extras: [] };
    }
    const eligibleExtras = candidates
      .filter((c) => c.address !== primary && (c.rank === 1 || c.rank === 2 || c.rank === 3 || c.rank === 5))
      .sort((a, b) => a.rank - b.rank);
    const chosenExtras: Array<{ address: string; rank: number; isOverlay: boolean }> = [];
    const pickedAddrs = new Set<string>([primary]);
    const bestOtherPhysical = eligibleExtras.find((c) => !c.isOverlay && c.ifaceName !== primaryEntry.ifaceName);
    if (bestOtherPhysical) {
      pickedAddrs.add(bestOtherPhysical.address);
      chosenExtras.push({
        address: bestOtherPhysical.address,
        rank: bestOtherPhysical.rank,
        isOverlay: false,
      });
    }
    const bestOverlay = eligibleExtras.find((c) => c.isOverlay && !pickedAddrs.has(c.address));
    if (bestOverlay && chosenExtras.length < 2) {
      pickedAddrs.add(bestOverlay.address);
      chosenExtras.push({
        address: bestOverlay.address,
        rank: bestOverlay.rank,
        isOverlay: true,
      });
    }
    for (const rem of eligibleExtras) {
      if (chosenExtras.length >= 2) break;
      if (pickedAddrs.has(rem.address)) continue;
      pickedAddrs.add(rem.address);
      chosenExtras.push({ address: rem.address, rank: rem.rank, isOverlay: rem.isOverlay });
    }
    return { primary, extras: chosenExtras };
  }

  #listenIpv4({ socket, port }: { socket: DgramSocket; port: number }): void {
    ACTIVE_LOCAL_ORBIS_RD_UDP_PORTS.add(port);
    socket.on("message", (msg, rinfo) => this.#handleIncomingDatagram(msg, rinfo, socket));
    socket.on("error", err => {
      this.#options.log?.(`RemoteDesktop UDPv4 socket error: ${err.message}`);
      if (socket === this.#socket && !this.#socket6 && !this.#extraSockets4.length) this.#triggerFallback("socket_error");
    });
  }

  #retireIpv4Socket(socket: DgramSocket, port: number): void {
    ACTIVE_LOCAL_ORBIS_RD_UDP_PORTS.delete(port);
    if (this.#activePeerSocket === socket) this.#triggerFallback("interface_removed");
    socket.removeAllListeners();
    socket.close();
  }

  #resetPrimaryMapping(): void {
    this.#exhaustedBirthdaySignature = "";
    this.#natPmpCandidate = undefined;
    void this.#upnpCleanup?.().catch(() => {});
    this.#upnpCleanup = undefined;
  }

  // Socket identity is the bound address and port, never the current primary/extra ordinal.
  #pruneStunBindings(): void {
    const live = new Map(this.#physicalStunSockets().map(({ tag, socket }) => [tag, socket]));
    for (const [tx, pending] of this.#pendingStunTx) {
      if (!live.has(this.#sampleSockTag(pending.serverKey))) this.#pendingStunTx.delete(tx);
    }
    for (let i = this.#srflxSamples.length - 1; i >= 0; --i) {
      if (!live.has(this.#sampleSockTag(this.#srflxSamples[i]!.serverKey))) this.#srflxSamples.splice(i, 1);
    }
    const tag = this.#authoritativeSrflxSockTag();
    this.#srflxSocket = tag ? live.get(tag) : undefined;
    const classified = classifyDualStunSamples(tag ? this.#effectiveSrflxSamplesForSock(tag) : []);
    this.#natKind = classified.natKind;
    this.#portDelta = classified.portDelta;
  }

  /** Bind additions before publishing; a promoted secondary retains its receive loop, port and STUN samples. */
  async #applyIpv4Bindings(targets: {
    primary?: string; extras: Array<{ address: string; rank: number; isOverlay: boolean }>;
  }): Promise<void> {
    const previous = this.#socket;
    const available = new Map<string, { socket: DgramSocket; port: number }>();
    if (previous) available.set(this.#primaryBindIpv4, { socket: previous, port: this.#boundPort });
    for (const extra of this.#extraSockets4) available.set(extra.address, extra);
    const additions: Array<{ socket: DgramSocket; port: number }> = [];
    const acquire = async (address: string) => {
      const existing = available.get(address);
      if (existing) {
        available.delete(address);
        return { socket: existing.socket, port: existing.port };
      }
      const bound = await this.#bindOneIpv4Socket(address);
      additions.push(bound);
      return bound;
    };
    let address = this.#options.bindAddress ?? targets.primary ?? "0.0.0.0";
    let primary;
    try {
      primary = await acquire(address);
    } catch (err) {
      if (!this.#autoBindIpv4 || address === "0.0.0.0") throw err;
      address = "0.0.0.0";
      primary = await acquire(address);
    }
    const extras: Ipv4Binding[] = [];
    for (const extra of targets.extras) {
      try {
        extras.push({ ...extra, ...await acquire(extra.address) });
      } catch {
        // Interface vanished between enumeration and bind. Retry on the next refresh.
      }
    }
    if (this.#closed || this.#socket !== previous) {
      for (const { socket } of additions) socket.close();
      return;
    }
    if (primary.socket === previous && !available.size && !additions.length &&
        extras.every(e => this.#extraSockets4.some(old => old.socket === e.socket && old.isOverlay === e.isOverlay && old.rank === e.rank))) return;
    this.#socket = primary.socket;
    this.#boundPort = primary.port;
    this.#primaryBindIpv4 = address;
    this.#extraSockets4.splice(0, this.#extraSockets4.length, ...extras);
    for (const old of available.values()) this.#retireIpv4Socket(old.socket, old.port);
    for (const added of additions) this.#listenIpv4(added);
    if (previous && previous !== primary.socket) this.#resetPrimaryMapping();
    this.#pruneStunBindings();
  }

  async #bindOneIpv4Socket(bindAddr: string): Promise<{ socket: DgramSocket; port: number }> {
    const socket = createSocket({
      type: "udp4",
      sendBufferSize: REMOTE_DESKTOP_UDP_SEND_BUFFER_BYTES,
      recvBufferSize: REMOTE_DESKTOP_UDP_RECV_BUFFER_BYTES,
    });
    await new Promise<void>((resolveBind, rejectBind) => {
      const onError = (err: Error) => {
        socket.removeListener("listening", onListening);
        socket.close();
        rejectBind(err);
      };
      const onListening = () => {
        socket.removeListener("error", onError);
        resolveBind();
      };
      socket.once("error", onError);
      socket.once("listening", onListening);
      socket.bind(0, this.#options.mapIpv4BindAddress?.(bindAddr) ?? bindAddr);
    });
    try {
      socket.setSendBufferSize(REMOTE_DESKTOP_UDP_SEND_BUFFER_BYTES);
      socket.setRecvBufferSize(REMOTE_DESKTOP_UDP_RECV_BUFFER_BYTES);
    } catch {
      // Best-effort OS socket buffer tuning for multi-chunk 2.5K IDR bursts.
    }
    socket.unref();
    const addr = socket.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    return { socket, port };
  }

  async #probeKernelDefaultRouteIpv6(): Promise<string | undefined> {
    for (const probeTarget of ["2400:3200::1", "2606:4700:4700::1111"]) {
      const probe = createSocket("udp6");
      probe.unref();
      try {
        const localIp6 = await new Promise<string | undefined>((resolveProbe) => {
          const timer = setTimeout(() => resolveProbe(undefined), 60);
          timer.unref?.();
          probe.once("error", () => {
            clearTimeout(timer);
            resolveProbe(undefined);
          });
          probe.connect(53, probeTarget, () => {
            clearTimeout(timer);
            try {
              const addr = probe.address();
              resolveProbe(typeof addr === "object" && addr !== null ? addr.address : undefined);
            } catch {
              resolveProbe(undefined);
            }
          });
        });
        const clean = (localIp6?.trim().split("%")[0] ?? "").toLowerCase();
        if (clean && clean !== "::" && clean !== "::1" && classifyUdpCandidateIpv6(clean).usable) {
          return clean;
        }
      } finally {
        try {
          probe.close();
        } catch {
          // ignore
        }
      }
    }
    return undefined;
  }

  async #probeGlobalIpv6OutboundRoute(localAddr6: string): Promise<boolean> {
    if (this.#options.probeIpv6OutboundRoute) {
      return Boolean(await this.#options.probeIpv6OutboundRoute(localAddr6));
    }
    const probePkt = encodeStunBindingRequest(randomBytes(12));
    for (const probeTarget of ["2400:3200::1", "2606:4700:4700::1111"]) {
      const probe = createSocket({ type: "udp6", ipv6Only: true });
      probe.unref();
      probe.on("error", () => {});
      try {
        const bindState = await new Promise<"ok" | "unusable" | "transient">((resolveBind) => {
          const onErr = (bindErr: Error) => {
            probe.removeListener("listening", onListen);
            const code = (bindErr as NodeJS.ErrnoException).code;
            resolveBind(code === "EADDRNOTAVAIL" || code === "EINVAL" ? "unusable" : "transient");
          };
          const onListen = () => {
            probe.removeListener("error", onErr);
            resolveBind("ok");
          };
          probe.once("error", onErr);
          probe.once("listening", onListen);
          probe.bind(0, localAddr6);
        });
        if (bindState === "unusable") return false;
        if (bindState === "transient") return true;
        const sendOk = await new Promise<boolean>((resolveSend) => {
          let settled = false;
          const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolveSend(ok);
          };
          const timer = setTimeout(() => finish(true), 40);
          timer.unref?.();
          try {
            probe.send(probePkt, 3478, probeTarget, (err) => {
              if (!err) {
                finish(true);
                return;
              }
              const code = (err as NodeJS.ErrnoException).code;
              finish(!isUnroutableUdpSendErrno(code));
            });
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            finish(!isUnroutableUdpSendErrno(code));
          }
        });
        if (sendOk) return true;
      } finally {
        try {
          probe.close();
        } catch {
          // ignore
        }
      }
    }
    return false;
  }

  async #selectExplicitIpv6Targets(): Promise<RoutableIpv6TargetSelection> {
    if (
      this.#options.bindAddress6 !== undefined ||
      this.#options.bindAddress !== undefined ||
      this.#options.sendHook !== undefined ||
      this.#options.interfaces !== undefined ||
      this.#options.includeLoopbackCandidates
    ) {
      return { extras: [], deadAddresses: [] };
    }
    return selectRoutableIpv6Targets({
      ifaces: networkInterfaces(),
      probeGlobalRoute: (addr) => this.#probeGlobalIpv6OutboundRoute(addr),
      probeKernelDefaultIp6: () => this.#probeKernelDefaultRouteIpv6(),
    });
  }

  async #bindOneIpv6Socket(bindAddr6: string): Promise<{ socket: DgramSocket; port: number }> {
    const socket6 = createSocket({
      type: "udp6",
      ipv6Only: true,
      sendBufferSize: REMOTE_DESKTOP_UDP_SEND_BUFFER_BYTES,
      recvBufferSize: REMOTE_DESKTOP_UDP_RECV_BUFFER_BYTES,
    });
    await new Promise<void>((resolveBind, rejectBind) => {
      const onError = (err: Error) => {
        socket6.removeListener("listening", onListening);
        rejectBind(err);
      };
      const onListening = () => {
        socket6.removeListener("error", onError);
        resolveBind();
      };
      socket6.once("error", onError);
      socket6.once("listening", onListening);
      socket6.bind(0, bindAddr6);
    });
    try {
      socket6.setSendBufferSize(REMOTE_DESKTOP_UDP_SEND_BUFFER_BYTES);
      socket6.setRecvBufferSize(REMOTE_DESKTOP_UDP_RECV_BUFFER_BYTES);
    } catch {
      // ignore
    }
    socket6.unref();
    const addr6 = socket6.address();
    const port = typeof addr6 === "object" && addr6 !== null ? addr6.port : 0;
    return { socket: socket6, port };
  }

  async #bind(): Promise<void> {
    const wantIpv6 =
      this.#options.bindAddress6 !== false &&
      this.#options.enableIpv6 !== false &&
      (this.#options.bindAddress6 !== undefined ||
        this.#options.enableIpv6 === true ||
        this.#options.bindAddress === undefined ||
        this.#options.bindAddress === "0.0.0.0");

    const [explicit, preselected6] = await Promise.all([
      this.#selectExplicitIpv4Targets(),
      wantIpv6 ? this.#selectExplicitIpv6Targets() : Promise.resolve(undefined),
    ]);
    await this.#applyIpv4Bindings(explicit);

    // Bind independent IPv6 socket (`ipv6Only: true`) so IPv6 candidates carry their exact bound port
    // (avoiding Tailscale #21754 dual-socket ephemeral port mismatch).
    if (wantIpv6 && preselected6) {
      const explicit6 = preselected6;
      for (const deadAddr6 of explicit6.deadAddresses) {
        this.#deadIpv6Addresses.add(deadAddr6.toLowerCase());
      }
      const skipWildcardDeadIpv6 =
        typeof this.#options.bindAddress6 !== "string" &&
        this.#primaryBindIpv4 !== "127.0.0.1" &&
        explicit6.primary === undefined &&
        explicit6.deadAddresses.length > 0;
      if (!skipWildcardDeadIpv6) {
        let bindAddr6 =
          typeof this.#options.bindAddress6 === "string"
            ? this.#options.bindAddress6
            : this.#primaryBindIpv4 === "127.0.0.1"
              ? "::1"
              : (explicit6.primary ?? "::");
        try {
          let bound6: { socket: DgramSocket; port: number };
          try {
            bound6 = await this.#bindOneIpv6Socket(bindAddr6);
          } catch (err6) {
            if (bindAddr6 !== "::" && this.#options.bindAddress6 === undefined) {
              bindAddr6 = "::";
              bound6 = await this.#bindOneIpv6Socket("::");
            } else {
              throw err6;
            }
          }
          this.#primaryBindIpv6 = bindAddr6;
          this.#primaryIsOverlay6 =
            bindAddr6 !== "::" && bindAddr6 !== "::1"
              ? (Boolean(explicit6.primaryIsOverlay) ||
                  bindAddr6.toLowerCase().startsWith("fd7a:115c:a1e0:"))
              : false;
          this.#boundPort6 = bound6.port;
          bound6.socket.on("message", (msg, rinfo) => {
            this.#handleIncomingDatagram(msg, rinfo, bound6.socket);
          });
          bound6.socket.on("error", (err) => {
            this.#options.log?.(`RemoteDesktop UDPv6 socket error: ${err.message}`);
          });
          this.#socket6 = bound6.socket;
          if (bindAddr6 !== "::" && bindAddr6 !== "::1") {
            for (const extra6 of explicit6.extras) {
              try {
                const bExtra6 = await this.#bindOneIpv6Socket(extra6.address);
                bExtra6.socket.on("message", (msg, rinfo) => {
                  this.#handleIncomingDatagram(msg, rinfo, bExtra6.socket);
                });
                bExtra6.socket.on("error", (err) => {
                  this.#options.log?.(`RemoteDesktop extra UDPv6 (${extra6.address}) error: ${err.message}`);
                });
                this.#extraSockets6.push({
                  address: extra6.address,
                  port: bExtra6.port,
                  rank: extra6.rank,
                  isOverlay: extra6.isOverlay,
                  socket: bExtra6.socket,
                });
              } catch {
                // ignore unavailable secondary IPv6 bind
              }
            }
          }
        } catch {
          // Host OS has IPv6 disabled; continue cleanly on IPv4.
        }
      }
    }

    this.#rebuildCandidatesList();
    this.#options.registerVirtualReceiver?.((msg, rinfo, rxSocket) => {
      this.#handleIncomingDatagram(msg, rinfo, rxSocket);
    });
    void this.#probeNatPmpSubRouter();

    const pollInterval = Math.min(
      120,
      Math.max(25, Math.floor(Math.min(this.#livenessTimeoutMs, this.#stallTimeoutMs) / 3)),
    );
    this.#watchdogTimer = setInterval(() => {
      this.checkLiveness();
    }, pollInterval);
    this.#watchdogTimer.unref?.();
  }

  #resolveNatPmpGateway(): string | undefined {
    if (this.#options.natPmpGateway === false) return undefined;
    if (typeof this.#options.natPmpGateway === "string" && this.#options.natPmpGateway.trim()) {
      return this.#options.natPmpGateway.trim();
    }
    if (this.#options.bindAddress === "127.0.0.1" || this.#options.sendHook) {
      return undefined;
    }
    const lanCand = this.#candidates.find((c) => {
      if (c.family !== "ipv4") return false;
      const p = c.address.split(".");
      if (p.length !== 4) return false;
      const a = Number(p[0]);
      const b = Number(p[1]);
      return (a === 192 && b === 168) || a === 10 || (a === 172 && b >= 16 && b <= 31);
    });
    if (!lanCand) return undefined;
    const parts = lanCand.address.split(".");
    if (parts.length !== 4 || parts[3] === "1") return undefined;
    return `${parts[0]}.${parts[1]}.${parts[2]}.1`;
  }

  async #probeNatPmpSubRouter(): Promise<void> {
    const originSocket = this.#socket;
    const originPort = this.#boundPort;
    if (this.#closed || !originSocket || originPort <= 0) return;
    const gatewayIp = this.#resolveNatPmpGateway();
    if (!gatewayIp) return;
    const localClientIp =
      this.#primaryBindIpv4 !== "0.0.0.0" && this.#primaryBindIpv4 !== "127.0.0.1"
        ? this.#primaryBindIpv4
        : this.#candidates.find((c) => c.family === "ipv4" && isPrivateOrOverlayIpv4(c.address))?.address;

    const applyMappedCandidate = (mapped: { externalAddress: string; mappedPort: number; cleanup?: () => Promise<void> }) => {
      if (this.#closed || this.#socket !== originSocket || this.#boundPort !== originPort) {
        if (mapped.cleanup) void mapped.cleanup().catch(() => {});
        return;
      }
      if (!classifyUdpCandidateIpv4(mapped.externalAddress).usable) {
        if (mapped.cleanup) void mapped.cleanup().catch(() => {});
        return;
      }
      if (mapped.cleanup) {
        const prevCleanup = this.#upnpCleanup;
        this.#upnpCleanup = mapped.cleanup;
        if (prevCleanup) void prevCleanup().catch(() => {});
      }
      const prevSig = JSON.stringify(this.#candidates);
      this.#natPmpCandidate = {
        address: mapped.externalAddress,
        port: mapped.mappedPort,
        family: "ipv4",
      };
      this.#rebuildCandidatesList();
      if (JSON.stringify(this.#candidates) !== prevSig && !this.#suppressCandidatesUpdated) {
        this.#options.onCandidatesUpdated?.(this.offer, false);
      }
    };

    // Race RFC 6886 NAT-PMP (`UDP 5351`, Apple/OpenWrt) and UPnP IGD (`SSDP 1900` + `WANIPConnection`/`WANPPPConnection`,
    // TP-LINK/Xiaomi/Huawei/Asus/Tenda) in parallel! UPnP `AddPortMapping(NewRemoteHost="")` opens a Full-Cone (`NAT1`)
    // wildcard mapping on domestic routers, allowing 5G `Hard Symmetric` (`NAT4`) cellular packets in on the first RTT.
    const pmpPromise = requestNatPmpUdpMapping({
      gatewayIp,
      ...(this.#options.natPmpPort !== undefined ? { gatewayPort: this.#options.natPmpPort } : {}),
      internalPort: originPort,
      ...(this.#options.natPmpTimeoutMs !== undefined ? { timeoutMs: this.#options.natPmpTimeoutMs } : {}),
    });

    const upnpPromise =
      localClientIp && this.#options.natPmpPort === undefined
        ? requestUpnpIgdUdpMapping({
            gatewayIp,
            localAddress: localClientIp,
            internalPort: originPort,
          })
        : Promise.resolve(undefined);

    const [pmpRes, upnpRes] = await Promise.all([pmpPromise, upnpPromise]);
    if (upnpRes) {
      applyMappedCandidate(upnpRes);
    } else if (pmpRes) {
      applyMappedCandidate(pmpRes);
    }
  }

  #stunTiers(): Array<ReadonlyArray<{ host: string; port: number }>> {
    if (this.#options.stunServers === false) return [];
    if (this.#options.stunServers !== undefined) {
      return this.#options.stunServers.length > 0 ? [this.#options.stunServers] : [];
    }
    const relayStun = extractRelayStunServers(this.#options.relayUrl);
    if (this.#options.bindAddress === "127.0.0.1") {
      return relayStun.length > 0 ? [relayStun] : [];
    }
    if (relayStun.some((s) => isPrivateOrOverlayIpv4(s.host) || s.host.startsWith("127."))) {
      return [relayStun, DEFAULT_CHINA_STUN_SERVERS];
    }
    // Tier 1: Fast domestic STUN (`3478`, bypasses Clash/Mihomo overseas rules via `GEOIP,CN,DIRECT`).
    // Tier 2: Relay non-3478 Dual-Port STUN (`34780/34781`, bypasses campus UDP 3478 blocks) + global Cloudflare STUN (`3478`) fallback for overseas/self-hosted deployments.
    const tier2 = [
      ...relayStun,
      ...(relayStun.length < 2 ? [{ host: "stun.cloudflare.com", port: 3478 }] : []),
    ];
    const tiers: Array<ReadonlyArray<{ host: string; port: number }>> = [DEFAULT_CHINA_STUN_SERVERS];
    if (tier2.length > 0) {
      tiers.push(tier2);
    }
    return tiers;
  }

  #physicalStunSockets(): Array<{ tag: string; socket: DgramSocket }> {
    const out: Array<{ tag: string; socket: DgramSocket }> = [];
    if (this.#socket) {
      out.push({ tag: `${this.#primaryBindIpv4}:${this.#boundPort}`, socket: this.#socket });
    }
    for (let i = 0; i < this.#extraSockets4.length; i += 1) {
      const extra = this.#extraSockets4[i]!;
      if (!extra.isOverlay && (extra.rank === 1 || extra.rank === 2 || extra.rank === 3 || extra.rank === 5)) {
        out.push({ tag: `${extra.address}:${extra.port}`, socket: extra.socket });
      }
      if (out.length >= 3) break;
    }
    return out;
  }

  #sampleSockTag(serverKey: string): string {
    return serverKey.split("|")[1]!;
  }

  #authoritativeSrflxSockTag(): string | undefined {
    if (this.#srflxSamples.length === 0) return undefined;
    const primary = `${this.#primaryBindIpv4}:${this.#boundPort}`;
    if (this.#srflxSamples.some(s => this.#sampleSockTag(s.serverKey) === primary)) return primary;
    return this.#sampleSockTag(this.#srflxSamples[0]!.serverKey);
  }

  /**
   * Returns `srflx` samples for `sockTag` while preventing overseas Tier-1 (`t1|`) samples routed
   * through a Clash/Mihomo proxy exit IP from poisoning NAT classification (`hard_sym`) or hijacking
   * `publicTargetCand` whenever direct domestic Tier-0 (`t0|`) STUN has already proven the true WAN IP.
   */
  #effectiveSrflxSamplesForSock(
    sockTag: string,
  ): Array<{ serverKey: string; address: string; port: number; sendOrder: number }> {
    const sockSamples = this.#srflxSamples.filter((s) => this.#sampleSockTag(s.serverKey) === sockTag);
    const tier0Samples = sockSamples.filter((s) => s.serverKey.startsWith("t0|"));
    if (tier0Samples.length >= 1) {
      const provenWanIps = new Set(tier0Samples.map((s) => s.address));
      const matchingTier1 = sockSamples.filter(
        (s) => !s.serverKey.startsWith("t0|") && provenWanIps.has(s.address),
      );
      return [...tier0Samples, ...matchingTier1].sort((a, b) => a.sendOrder - b.sendOrder);
    }
    return [...sockSamples].sort((a, b) => a.sendOrder - b.sendOrder);
  }

  #fireStunTier(
    servers: ReadonlyArray<{ host: string; port: number }>,
    tierTag: string,
  ): Promise<boolean> {
    const slice = servers.slice(0, 4);
    if (slice.length === 0 || !this.#socket || this.#closed) {
      return Promise.resolve(false);
    }
    const resolveHost = this.#options.resolveStunHost ?? ((h: string) => resolveStunHostIpv4(h, this.#now));
    let resolvedFirstSent = false;
    let remaining = slice.length;
    return new Promise<boolean>((resolveFirstSent) => {
      const settleOne = (sent: boolean) => {
        if (sent && !resolvedFirstSent) {
          resolvedFirstSent = true;
          resolveFirstSent(true);
        }
        remaining -= 1;
        if (remaining <= 0 && !resolvedFirstSent) {
          resolveFirstSent(false);
        }
      };
      for (const srv of slice) {
        void (async () => {
          let sent = false;
          try {
            if (this.#closed) return;
            const ip = await resolveHost(srv.host);
            if (!ip || this.#closed) return;
            for (const { tag: sockTag, socket: stunSock } of this.#physicalStunSockets()) {
              const txId = randomBytes(12);
              const txHex = txId.toString("hex");
              const serverKey = `${tierTag}|${sockTag}|${srv.host}:${srv.port}`;
              const pkt = encodeStunBindingRequest(txId);
              this.#stunSendSeq += 1;
              this.#pendingStunTx.set(txHex, { serverKey, sendOrder: this.#stunSendSeq });
              if (this.#pendingStunTx.size > 48) {
                const oldest = this.#pendingStunTx.keys().next().value;
                if (oldest) this.#pendingStunTx.delete(oldest);
              }
              try {
                this.#transmitDatagram(stunSock, pkt, srv.port, ip);
                sent = true;
              } catch {
                this.#pendingStunTx.delete(txHex);
                // ignore transient unreachable STUN port on secondary/intranet NIC or campus UDP 3478 block
              }
            }
          } catch {
            // ignore transient resolver errors
          } finally {
            settleOne(sent);
          }
        })();
      }
    });
  }

  async #awaitFirstStunSend(firstSentPromise: Promise<boolean>, dnsBudgetMs: number): Promise<boolean> {
    if (this.#closed) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        firstSentPromise,
        new Promise<boolean>((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(false), dnsBudgetMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async #waitForStunSamples(predicate: () => boolean, wireTimeoutMs: number): Promise<void> {
    if (predicate() || this.#closed) return;
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(() => {
        const idx = this.#stunWaiters.indexOf(onSample);
        if (idx >= 0) this.#stunWaiters.splice(idx, 1);
        resolveWait();
      }, wireTimeoutMs);
      const onSample = () => {
        if (predicate() || this.#closed) {
          clearTimeout(timer);
          const idx = this.#stunWaiters.indexOf(onSample);
          if (idx >= 0) this.#stunWaiters.splice(idx, 1);
          resolveWait();
        }
      };
      this.#stunWaiters.push(onSample);
    });
  }

  async #fireStunRequests(): Promise<number> {
    const tiers = this.#stunTiers();
    if (tiers.length === 0 || this.#closed || !this.#socket) return 0;
    const timeoutMs = Math.max(20, this.#options.stunTimeoutMs ?? DEFAULT_REMOTE_DESKTOP_STUN_TIMEOUT_MS);
    const dnsBudgetMs = Math.max(
      20,
      this.#options.stunDnsTimeoutMs ?? DEFAULT_REMOTE_DESKTOP_STUN_DNS_TIMEOUT_MS,
    );
    const countTier = (prefix: string) => {
      const bySock = new Map<string, number>();
      for (const s of this.#srflxSamples) {
        if (!s.serverKey.startsWith(prefix)) continue;
        const sockTag = this.#sampleSockTag(s.serverKey);
        bySock.set(sockTag, (bySock.get(sockTag) ?? 0) + 1);
      }
      let best = 0;
      for (const v of bySock.values()) if (v > best) best = v;
      return best;
    };

    const tier0 = tiers[0]!;
    const targetCount0 = Math.min(2, tier0.length);
    const t0FirstSent = await this.#awaitFirstStunSend(this.#fireStunTier(tier0, "t0"), dnsBudgetMs);
    if (t0FirstSent && countTier("t0|") < targetCount0 && !this.#closed) {
      const canRetryDefaultTier0 =
        this.#options.stunServers === undefined && this.#options.sendHook === undefined;
      if (canRetryDefaultTier0 && timeoutMs >= 100) {
        const firstHalfMs = Math.floor(timeoutMs / 2);
        await this.#waitForStunSamples(() => countTier("t0|") >= targetCount0, firstHalfMs);
        if (countTier("t0|") < targetCount0 && !this.#closed) {
          void this.#fireStunTier(tier0, "t0");
          await this.#waitForStunSamples(
            () => countTier("t0|") >= targetCount0,
            timeoutMs - firstHalfMs,
          );
        }
      } else {
        await this.#waitForStunSamples(() => countTier("t0|") >= targetCount0, timeoutMs);
      }
    }

    // If Tier 0 (domestic STUN) did not yield 2 samples within timeoutMs (e.g. campus blocks UDP 3478
    // so only non-3478 `douyucdn:18000` or 0 servers replied), trigger Tier 1 (`34780/34781`) and wait a
    // bounded wire window until NAT classification converges or Tier 1 completes.
    const t0Count = countTier("t0|");
    if (t0Count < 2 && tiers.length > 1 && !this.#closed) {
      const tier1 = tiers[1]!;
      const t1Promise = this.#fireStunTier(tier1, "t1");
      const targetCount1 = Math.min(2, tier1.length);
      const t1FirstSent = await this.#awaitFirstStunSend(t1Promise, dnsBudgetMs);
      if (t1FirstSent && this.#natKind === "unknown" && countTier("t1|") < targetCount1 && !this.#closed) {
        await this.#waitForStunSamples(
          () => this.#natKind !== "unknown" || countTier("t1|") >= targetCount1,
          Math.min(timeoutMs, 140),
        );
      }
    } else if (this.#natKind === "hard_sym" && tiers.length > 1 && !this.#closed) {
      // Background dual-port Tier-1 probe (`34780/34781` on the same Relay host): distinguishes RFC 4787
      // Address-Dependent Mapping (`ADM`: constant port per destination IP) from true `APDM` while
      // harvesting additional multi-blade CGNAT base ports (strictly filtered by `provenWanIps`).
      void this.#fireStunTier(tiers[1]!, "t1");
    }
    return this.#srflxSamples.length;
  }

  async #gatherInitialStunCandidates(): Promise<void> {
    await this.#fireStunRequests();
  }

  #handleStunDatagram(msg: Buffer, rxSocket?: DgramSocket): boolean {
    if (!isStunPacket(msg)) return false;
    const parsed = decodeStunBindingResponse(msg);
    if (!parsed) return true;
    const txHex = Buffer.from(parsed.transactionId).toString("hex");
    const pendingMeta = this.#pendingStunTx.get(txHex);
    if (!pendingMeta) return true;
    this.#pendingStunTx.delete(txHex);
    const { serverKey, sendOrder } = pendingMeta;
    if (rxSocket && rxSocket !== this.#socket6 && (!this.#srflxSocket || rxSocket === this.#socket)) {
      this.#srflxSocket = rxSocket;
    }

    const prevSig = JSON.stringify({
      c: this.#candidates,
      k: this.#natKind,
      d: this.#portDelta,
    });

    const existingIdx = this.#srflxSamples.findIndex((s) => s.serverKey === serverKey);
    if (existingIdx >= 0) {
      const prevSample = this.#srflxSamples[existingIdx]!;
      const preservedOrder =
        prevSample.address === parsed.address && prevSample.port === parsed.port
          ? prevSample.sendOrder
          : sendOrder;
      this.#srflxSamples[existingIdx] = {
        serverKey,
        address: parsed.address,
        port: parsed.port,
        sendOrder: preservedOrder,
      };
    } else {
      this.#srflxSamples.push({ serverKey, address: parsed.address, port: parsed.port, sendOrder });
    }
    this.#srflxSamples.sort((a, b) => a.sendOrder - b.sendOrder);

    const authoritativeSock = this.#authoritativeSrflxSockTag()!;
    const samplePool = this.#effectiveSrflxSamplesForSock(authoritativeSock);
    if (samplePool.length >= 1) {
      const classified = classifyDualStunSamples(samplePool);
      this.#natKind = classified.natKind;
      this.#portDelta = classified.portDelta;
    }
    this.#rebuildCandidatesList();

    for (const wake of [...this.#stunWaiters]) wake();

    const nextSig = JSON.stringify({
      c: this.#candidates,
      k: this.#natKind,
      d: this.#portDelta,
    });
    if (nextSig !== prevSig && !this.#suppressCandidatesUpdated) {
      this.#options.onCandidatesUpdated?.(this.offer, false);
    }
    this.#reconcileBirthdayPunch();
    return true;
  }

  #handleIncomingDatagram(msg: Buffer, rinfo: RemoteInfo, rxSocket?: DgramSocket): void {
    if (this.#closed || (!this.#socket && !this.#socket6)) return;
    if (this.#handleStunDatagram(msg, rxSocket)) {
      return;
    }
    const decoded = decodeRemoteDesktopUdpPacket(msg, this.#key);
    if (!decoded) return;
    const { kind, plaintext, nominate } = decoded;
    const nackCount = msg[5]!;
    const nackFlags = msg[6]!;
    const controlFlags = msg[5]!;
    const cleanAddr = rinfo.address.toLowerCase().startsWith("::ffff:")
      ? rinfo.address.slice(7)
      : rinfo.address;
    const family: "ipv4" | "ipv6" = cleanAddr.includes(":") ? "ipv6" : "ipv4";
    const now = this.#now();

    if (kind === REMOTE_DESKTOP_UDP_KIND_KCP) {
      if (!validKcpCompound(plaintext, this.#options.expectedKcpConv)) return;
      if (!this.#followStreamPeer(cleanAddr, rinfo.port, family, rxSocket, now)) return;
      this.#options.onKcpPacket?.(plaintext, { address: cleanAddr, port: rinfo.port, family });
      return;
    }

    if (kind === REMOTE_DESKTOP_UDP_KIND_MIC_AUDIO) {
      const orbaPayload = verifyMicAudioPlaintext(plaintext, this.#token);
      if (!orbaPayload) return;
      this.#followStreamPeer(cleanAddr, rinfo.port, family, rxSocket, now);
      this.#options.onMicAudioPacket?.(orbaPayload);
      return;
    }

    if (kind === REMOTE_DESKTOP_UDP_KIND_CAMERA_VIDEO) {
      // Plaintext layout: [0..1] frameId (u16BE), [2..3] chunkIndex (u16BE), [4..5] chunkCount (u16BE), [6..] slice.
      if (plaintext.length <= 6) return;
      const frameId = plaintext.readUInt16BE(0);
      const chunkIndex = plaintext.readUInt16BE(2);
      const chunkCount = plaintext.readUInt16BE(4);
      if (chunkCount < 1 || chunkCount > 256 || chunkIndex >= chunkCount) return;

      this.#followStreamPeer(cleanAddr, rinfo.port, family, rxSocket, now);

      const slice = plaintext.subarray(6);
      if (chunkCount === 1) {
        this.#options.onCameraPacket?.(Buffer.from(slice));
        return;
      }

      // Prune stale incomplete frames (> 350ms) and cap active assemblies at 8.
      for (const [id, entry] of this.#cameraAssemblies) {
        if (now - entry.createdAt > 350) {
          this.#cameraAssemblies.delete(id);
        }
      }
      let entry = this.#cameraAssemblies.get(frameId);
      if (!entry || entry.chunkCount !== chunkCount) {
        if (this.#cameraAssemblies.size >= 8) {
          const oldestKey = this.#cameraAssemblies.keys().next().value;
          if (oldestKey !== undefined) this.#cameraAssemblies.delete(oldestKey);
        }
        entry = {
          chunkCount,
          received: 0,
          chunks: new Array<Buffer | undefined>(chunkCount),
          createdAt: now,
        };
        this.#cameraAssemblies.set(frameId, entry);
      }
      if (!entry.chunks[chunkIndex]) {
        entry.chunks[chunkIndex] = Buffer.from(slice);
        entry.received += 1;
      }
      if (entry.received === entry.chunkCount) {
        this.#cameraAssemblies.delete(frameId);
        const assembled = Buffer.concat(entry.chunks as Buffer[]);
        this.#options.onCameraPacket?.(assembled);
      }
      return;
    }

    if (kind === REMOTE_DESKTOP_UDP_KIND_NACK) {
      const wideNack = nackFlags === REMOTE_DESKTOP_UDP_NACK_FLAG_WIDE_INDEX;
      const missingRefs = verifyNackPlaintext(plaintext, this.#token, nackCount, wideNack);
      if (!missingRefs) return;

      if (!this.#followStreamPeer(cleanAddr, rinfo.port, family, rxSocket, now)) return;

      let matchedCachedChunk = false;
      let newlyLostInPacket = 0;
      for (const ref of missingRefs) {
        const entry = this.#chunkCache.get(ref.frameSeq * 4096 + ref.chunkIndex);
        if (!entry) continue;
        if (entry.retransmits === 0) {
          newlyLostInPacket += 1;
          this.#lossWindowLostChunks += 1;
          this.#lossWindowLostBytes += entry.slice.byteLength;
        }
        if (entry.retransmits >= REMOTE_DESKTOP_UDP_MAX_CHUNK_RETRANSMITS) continue;
        matchedCachedChunk = true;
        entry.retransmits += 1;
        this.#retransmittedChunks += 1;
        if (!this.#sendEncryptedMediaChunk(entry.frameSeq, entry.chunkIndex, entry.chunkCount, entry.slice, this.#peer!)) {
          break;
        }
      }
      if (
        newlyLostInPacket > 0 &&
        this.#lossWindowLostChunks >= 3 &&
        this.#lossWindowSentChunks >= 12
      ) {
        const sentChunks = Math.max(this.#lossWindowSentChunks, this.#lossWindowLostChunks);
        const lossRatio = this.#lossWindowLostChunks / sentChunks;
        if (lossRatio >= 0.025) {
          const burstSpanMs = Math.max(0, Math.max(now, this.#lossWindowLastSentAtMs) - this.#lossWindowStartedAtMs);
          const deliveredBytes = Math.max(0, this.#lossWindowSentBytes - this.#lossWindowLostBytes);
          const deliveredKbps =
            burstSpanMs >= 25 && deliveredBytes > 0 ? Math.round((deliveredBytes * 8) / burstSpanMs) : undefined;
          const sample: UdpCongestionLossSample = {
            sentChunks,
            sentBytes: this.#lossWindowSentBytes,
            lostChunks: this.#lossWindowLostChunks,
            lostBytes: this.#lossWindowLostBytes,
            lossRatio,
            burstSpanMs,
            ...(deliveredKbps !== undefined ? { deliveredKbps } : {}),
          };
          this.#resetLossWindow(now);
          this.#options.onCongestionLoss?.(sample);
        }
      }
      // Only refresh media delivery progress on NACK AFTER active-tier MTU (`1200B` or clamped `940B`) has been proven
      // by at least one complete decoded UDP frame; during initial PMTU probing, a short `< 940B` tail chunk alone can
      // trigger NACKs while all `1200B` slices are blackholed, which must NOT block `940B` clamp or Relay fallback!
      if (matchedCachedChunk && this.#fullMtuProvenInEpoch) {
        this.#lastMediaProgressAt = now;
        this.#penalizedPeers.delete(cleanAddr.trim().toLowerCase());
      }
      return;
    }

    if (kind === REMOTE_DESKTOP_UDP_KIND_CONTROL) {
      const parsedControl = verifyControlPlaintext(plaintext, this.#token);
      if (!parsedControl) return;

      const requiresAck = (controlFlags & REMOTE_DESKTOP_UDP_CONTROL_FLAG_REQUIRES_ACK) !== 0;
      let decodedJson: unknown;
      try {
        decodedJson = JSON.parse(parsedControl.jsonBytes.toString("utf8"));
      } catch {
        return;
      }
      if (requiresAck) {
        this.#sendControlAck(cleanAddr, rinfo.port, parsedControl.controlSeq, rxSocket);
        if (this.#seenReliableControlSeqs.has(parsedControl.controlSeq)) {
          return;
        }
        this.#seenReliableControlSeqs.add(parsedControl.controlSeq);
        if (this.#seenReliableControlSeqs.size > 256) {
          const oldest = this.#seenReliableControlSeqs.values().next().value;
          if (oldest !== undefined) {
            this.#seenReliableControlSeqs.delete(oldest);
          }
        }
      }
      const onActivePath = this.#followStreamPeer(cleanAddr, rinfo.port, family, rxSocket, now);
      this.#options.onControlMessage?.(decodedJson, {
        seq: parsedControl.controlSeq,
        requiresAck,
        onActivePath,
      });
      return;
    }

    const verified = verifyHandshakePlaintext(plaintext, this.#token);
    if (!verified) {
      return;
    }

    const wasActive = this.#active;

    if (kind === REMOTE_DESKTOP_UDP_KIND_PING) {
      this.#sendPong(cleanAddr, rinfo.port, verified.clientSeq, rxSocket);
    }
    if (this.#remote.supportsExplicitNomination && kind === REMOTE_DESKTOP_UDP_KIND_PONG) {
      if (!wasActive && verified.clientSeq === 0) {
        this.#sendSeqReply(REMOTE_DESKTOP_UDP_KIND_PING, cleanAddr, rinfo.port, 0, rxSocket);
      }
      return;
    }
    if (kind === REMOTE_DESKTOP_UDP_KIND_PONG && verified.clientSeq === 0 &&
        (!wasActive || !this.#peer || this.#peer.address !== cleanAddr || this.#peer.port !== rinfo.port)) {
      this.#sendPong(cleanAddr, rinfo.port, 1, rxSocket);
    }
    if (!this.#acceptInboundPeer(nominate ? "nominate" : "check", cleanAddr, rinfo.port, rxSocket, now, verified.clientSeq)) return;

    const { peerChanged } = this.#nominateInboundPeer(cleanAddr, rinfo.port, family, rxSocket, now);

    if (!wasActive || peerChanged) {
      this.#options.onActivated?.({ address: cleanAddr, port: rinfo.port, family });
    }
  }

  // Only a cold start can take its initial tuple from an unnumbered stream.
  #followStreamPeer(
    address: string, port: number, family: "ipv4" | "ipv6", socket: DgramSocket | undefined, now: number,
  ): boolean {
    if (!this.#acceptInboundPeer("stream", address, port, socket, now)) return false;
    const { wasActive, peerChanged } = this.#nominateInboundPeer(address, port, family, socket, now);
    if (!wasActive || peerChanged) this.#options.onActivated?.({ address, port, family });
    return true;
  }

  #localSocketPriorityRank(sock?: DgramSocket): number {
    if (!sock || sock === this.#socket || sock === this.#socket6) return 1;
    const extra4 = this.#extraSockets4.find((e) => e.socket === sock);
    if (extra4) return extra4.isOverlay ? 3 : extra4.rank;
    const extra6 = this.#extraSockets6.find((e) => e.socket === sock);
    if (extra6) return extra6.isOverlay ? 3 : extra6.rank;
    return 2;
  }

  #acceptInboundPeer(
    event: "stream" | "nominate" | "check", cleanAddr: string, port: number,
    rxSocket: DgramSocket | undefined, now: number, seq = 0,
  ): boolean {
    if (this.#isPeerPenalized(cleanAddr, now)) return false;
    const curSock = this.#activePeerSocket ?? (this.#peer && this.#socketForAddress(this.#peer.address));
    const sameTuple = this.#active && this.#peer?.address === cleanAddr && this.#peer.port === port &&
      (rxSocket ?? curSock) === curSock;
    if (this.#remote.supportsExplicitNomination || event === "nominate") {
      const decision = decidePathNomination(event, this.#active ? now - this.#lastVerifiedAt : undefined,
        { seq, highest: this.#highestNominatedProbeSeq, sameTuple });
      if (!decision.accept) return false;
      this.#remote.supportsExplicitNomination = true;
      this.#highestNominatedProbeSeq = decision.highest;
      return true;
    }
    // Only v0.1.37 ranks inbound probes or follows equal-rank stream rebinding.
    if (!this.#active || !this.#peer || sameTuple) return true;
    const nextRemoteRank = candidatePathPriorityRank(cleanAddr);
    const curRemoteRank = candidatePathPriorityRank(this.#peer.address);
    const nextLocalRank = this.#localSocketPriorityRank(rxSocket);
    const curLocalRank = this.#localSocketPriorityRank(curSock);
    return (event === "stream" && nextRemoteRank === curRemoteRank && nextLocalRank === curLocalRank) ||
      decidePathNomination("probe", now - this.#lastVerifiedAt, {
        remoteRank: nextRemoteRank, localRank: nextLocalRank, currentRemoteRank: curRemoteRank, currentLocalRank: curLocalRank,
      }).accept;
  }

  #nominateInboundPeer(
    cleanAddr: string,
    port: number,
    family: "ipv4" | "ipv6",
    rxSocket: DgramSocket | undefined,
    now: number,
  ): { wasActive: boolean; peerChanged: boolean } {
    const wasActive = this.#active;
    const hadPriorPeer = this.#peer !== undefined;
    const prevEffectiveSock =
      this.#activePeerSocket ?? (this.#peer ? this.#socketForAddress(this.#peer.address) : undefined);
    const nextEffectiveSock = rxSocket ?? prevEffectiveSock;
    const socketChanged = Boolean(
      hadPriorPeer && prevEffectiveSock && nextEffectiveSock && prevEffectiveSock !== nextEffectiveSock,
    );
    const peerChanged = !this.#peer || this.#peer.address !== cleanAddr || this.#peer.port !== port || socketChanged;
    this.#peer = { address: cleanAddr, port, family };
    this.#lastVerifiedAt = now;
    if (!wasActive || peerChanged) {
      // Any new `(localSocket, remoteIp, remotePort)` nomination starts a fresh PathEpoch!
      this.#resetMediaPathEpoch(now, hadPriorPeer && peerChanged);
    }
    this.#active = true;
    this.#onPeerSocketNominated(rxSocket);
    return { wasActive, peerChanged };
  }

  #sendPong(address: string, port: number, clientSeq: number, preferredSocket?: DgramSocket): void {
    this.#sendSeqReply(REMOTE_DESKTOP_UDP_KIND_PONG, address, port, clientSeq, preferredSocket);
  }

  #sendControlAck(address: string, port: number, controlSeq: number, preferredSocket?: DgramSocket): void {
    this.#sendSeqReply(REMOTE_DESKTOP_UDP_KIND_CONTROL_ACK, address, port, controlSeq, preferredSocket);
  }

  #sendSeqReply(kind: number, address: string, port: number, seq: number, preferredSocket?: DgramSocket): void {
    const socket = preferredSocket ?? this.#socketForAddress(address);
    if (this.#closed || !socket) return;
    const header = Buffer.alloc(REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
    header.set(REMOTE_DESKTOP_UDP_MAGIC, 0);
    header[4] = kind;

    const nonce = randomBytes(REMOTE_DESKTOP_UDP_NONCE_BYTES);
    const tokenBytes = Buffer.from(this.#token, "utf8");
    const plaintext = Buffer.allocUnsafe(tokenBytes.length + 4);
    tokenBytes.copy(plaintext, 0);
    plaintext.writeUInt32BE(seq >>> 0, tokenBytes.length);

    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(header);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const packet = Buffer.concat([header, nonce, encrypted, tag]);

    try {
      this.#transmitDatagram(socket, packet, port, address);
    } catch {
      // ignore transient send error on pong
    }
  }

  #triggerFallback(reason: "liveness_timeout" | "socket_error" | "interface_removed"): void {
    if (!this.#active || this.#closed) return;
    this.#active = false;
    this.#peer = undefined;
    this.#activePeerSocket = undefined;
    this.#exhaustedBirthdaySignature = "";
    this.#teardownBirthdayState(undefined);
    this.#resetMediaPathEpoch(0, true);
    this.#options.onFallback?.(reason);
  }
}
