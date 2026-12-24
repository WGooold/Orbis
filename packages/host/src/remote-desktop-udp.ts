import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket as DgramSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { networkInterfaces } from "node:os";
import {
  DEFAULT_CHINA_STUN_SERVERS,
  NAT_PMP_PORT,
  REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES,
  REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES,
  REMOTE_DESKTOP_UDP_MAX_IPV6_DATAGRAM_BYTES,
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
export const REMOTE_DESKTOP_UDP_KIND_PONG = 2 as const;
export const REMOTE_DESKTOP_UDP_KIND_MEDIA = 3 as const;
export const REMOTE_DESKTOP_UDP_KIND_AUDIO = 4 as const;
export const REMOTE_DESKTOP_UDP_KIND_NACK = 5 as const;
export const REMOTE_DESKTOP_UDP_KIND_CONTROL = 6 as const;
export const REMOTE_DESKTOP_UDP_KIND_CONTROL_ACK = 7 as const;
export const REMOTE_DESKTOP_UDP_KIND_KCP = 8 as const;
export const REMOTE_DESKTOP_UDP_CONTROL_FLAG_REQUIRES_ACK = 0x01 as const;
export const REMOTE_DESKTOP_UDP_NACK_FLAG_WIDE_INDEX = 0x01 as const;

export const REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES = 8;
export const REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES = 12;
export const REMOTE_DESKTOP_UDP_NONCE_BYTES = 12;
export const REMOTE_DESKTOP_UDP_TAG_BYTES = 16;
export const REMOTE_DESKTOP_UDP_MAX_SLICE_BYTES = 1160;
export const REMOTE_DESKTOP_UDP_MAX_EXTENDED_SLICE_BYTES =
  REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES -
  REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES -
  REMOTE_DESKTOP_UDP_NONCE_BYTES -
  REMOTE_DESKTOP_UDP_TAG_BYTES; // 1432 bytes
export const REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES =
  REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES +
  REMOTE_DESKTOP_UDP_NONCE_BYTES +
  REMOTE_DESKTOP_UDP_MAX_SLICE_BYTES +
  REMOTE_DESKTOP_UDP_TAG_BYTES; // 1200 bytes MTU-safe baseline
export const REMOTE_DESKTOP_UDP_DPLPMTUD_MAGIC_0 = 0x4d; // 'M'
export const REMOTE_DESKTOP_UDP_DPLPMTUD_MAGIC_1 = 0x54; // 'T'
export const REMOTE_DESKTOP_UDP_MAX_CHUNKS = 4095;
export const REMOTE_DESKTOP_UDP_RETRANSMIT_CACHE_CHUNKS = 2048;
export const REMOTE_DESKTOP_UDP_PACER_THRESHOLD_CHUNKS = 48;
export const REMOTE_DESKTOP_UDP_PACER_BATCH_CHUNKS = 48;
export const REMOTE_DESKTOP_UDP_WAN_PACER_THRESHOLD_CHUNKS = 16;
export const REMOTE_DESKTOP_UDP_MAX_NACK_ENTRIES = 16;
export const REMOTE_DESKTOP_UDP_MAX_CHUNK_RETRANSMITS = 4;
export const DEFAULT_REMOTE_DESKTOP_UDP_LIVENESS_TIMEOUT_MS = 4_000;
export const DEFAULT_REMOTE_DESKTOP_UDP_STALL_TIMEOUT_MS = 1_200;
export const DEFAULT_REMOTE_DESKTOP_UDP_MEDIA_BLACKHOLE_TIMEOUT_MS = 1_500;
export const REMOTE_DESKTOP_UDP_STALL_MIN_UNACKED_FRAMES = 4;
export const REMOTE_DESKTOP_CAMPUS_MAX_PREDICT_PACKETS = 16;
export const DEFAULT_REMOTE_DESKTOP_STUN_TIMEOUT_MS = 180;
export const REMOTE_DESKTOP_UDP_SEND_BUFFER_BYTES = 4 * 1024 * 1024;
export const REMOTE_DESKTOP_UDP_RECV_BUFFER_BYTES = 4 * 1024 * 1024;

export interface UdpChunkRef {
  frameSeq: number;
  chunkIndex: number;
}

export interface DiscoverUdpCandidatesOptions {
  interfaces?: ReturnType<typeof networkInterfaces>;
  includeLoopback?: boolean;
  ipv6Port?: number;
  maxCandidates?: number;
}

const NON_FAKE_DNS_CACHE = new Map<string, { ip: string; expiresAt: number }>();
const ACTIVE_LOCAL_ORBIS_RD_UDP_PORTS = new Set<number>();

async function resolveStunHostIpv4(host: string): Promise<string | undefined> {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return classifyUdpCandidateIpv4(host).usable ? host : undefined;
  }
  const now = Date.now();
  const cached = NON_FAKE_DNS_CACHE.get(host);
  if (cached && cached.expiresAt > now) {
    return cached.ip;
  }
  try {
    const resolved = await lookup(host, { family: 4 });
    if (classifyUdpCandidateIpv4(resolved.address).usable) {
      NON_FAKE_DNS_CACHE.set(host, { ip: resolved.address, expiresAt: now + 600_000 });
      return resolved.address;
    }
  } catch {
    // Fall through to DoH when OS DNS fails or returns Clash/Mihomo Fake-IP (198.18.0.0/15).
  }
  // OS `getaddrinfo` was hijacked by Clash / Mihomo / Surge / Sing-box `dns-hijack: any:53` (`198.18.0.0/15` Fake-IP)
  // or failed on UDP:53. Race domestic (AliDNS `223.5.5.5`) and global (Cloudflare `1.1.1.1`) JSON DoH over TLS:443
  // concurrently so Fake-IP users in both Mainland China and global regions resolve in ~15-40ms without sequential timeouts.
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
    NON_FAKE_DNS_CACHE.set(host, { ip: winner, expiresAt: now + 600_000 });
    return winner;
  } catch {
    return undefined;
  }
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
    if (h1 === 0x0000) return true; // Teredo 2001:0::/32
    if (h1 === 0x0002 && h2 === 0x0000) return true; // Benchmarking / Fake-IPv6 2001:2::/48
    if (h1 === 0x0db8) return true; // Documentation 2001:db8::/32
  }
  if (h0 === 0x2002) return true; // Deprecated 6to4
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h[3] === 0) return true; // Discard 100::/64
  if (h0 === 0x0064 && h1 === 0xff9b) return true; // NAT64 64:ff9b::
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

function isPrivateOrOverlayIpv4(address: string): boolean {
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
  // RFC 2544 benchmark block hijacked by Clash / Mihomo ("Meta: 198.18.0.1") / Surge Fake-IP TUN
  if (a === 198 && (b === 18 || b === 19)) return { usable: false, rank: 99 };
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

  // 3. Reap stale OrbisRD mappings left by this `localAddress` after prior ungraceful exits
  try {
    const stalePorts: string[] = [];
    for (let idx = 0; idx < 48; idx += 1) {
      const entry = await soapCall("GetGenericPortMappingEntry", `<NewPortMappingIndex>${idx}</NewPortMappingIndex>`);
      if (entry.status !== 200) break;
      const extMatch = entry.text.match(/<NewExternalPort>\s*(\d+)\s*<\/NewExternalPort>/i);
      const intMatch = entry.text.match(/<NewInternalPort>\s*(\d+)\s*<\/NewInternalPort>/i);
      const cliMatch = entry.text.match(/<NewInternalClient>\s*([^<\s]+)\s*<\/NewInternalClient>/i);
      const descMatch = entry.text.match(/<NewPortMappingDescription>\s*([^<]*)\s*<\/NewPortMappingDescription>/i);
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
  } catch {
    // best-effort stale OrbisRD cleanup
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

  for (const extPort of candidateExternalPorts) {
    for (const leaseSec of [3600, 0]) {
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
      } catch {
        // try next lease duration / candidate external port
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
 * Header: `"ORBU"` (4B) + `kind=1` (1B) + `reserved=0` (3B)
 * Nonce : 12B random
 * Body  : AES-256-GCM(key, aad="ORBU\x01\0\0\0", plaintext=tokenUtf8 + uint32BE(clientSeq)) + 16B tag
 */
export interface EncodeUdpHandshakePingOptions {
  /** Verified end-to-end max UDP datagram size (`1200..1472`) reported by client DPLPMTUD. */
  verifiedMaxDatagramBytes?: number;
  /** Optional target wire datagram length (`<= 1472`) for padded RFC 8899 DPLPMTUD probing. */
  padToDatagramBytes?: number;
}

export function encodeUdpHandshakePing(
  sessionKeyBase64Url: string | Uint8Array,
  token: string,
  clientSeq = 1,
  options?: EncodeUdpHandshakePingOptions,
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

  const nonce = randomBytes(REMOTE_DESKTOP_UDP_NONCE_BYTES);
  const tokenBytes = Buffer.from(token, "utf8");
  const hasVerifiedMtu = options?.verifiedMaxDatagramBytes !== undefined;
  const verifiedMtu = Math.min(
    REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES,
    Math.max(
      REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES,
      Math.trunc(options?.verifiedMaxDatagramBytes ?? REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES),
    ),
  );
  const minPlaintextLen = tokenBytes.length + 4 + (hasVerifiedMtu ? 4 : 0);
  const overheadBytes =
    REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES +
    REMOTE_DESKTOP_UDP_NONCE_BYTES +
    REMOTE_DESKTOP_UDP_TAG_BYTES;
  let targetPlaintextLen = minPlaintextLen;
  if (options?.padToDatagramBytes !== undefined) {
    const clampedTarget = Math.min(
      REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES,
      Math.max(minPlaintextLen + overheadBytes, Math.trunc(options.padToDatagramBytes)),
    );
    targetPlaintextLen = Math.max(minPlaintextLen, clampedTarget - overheadBytes);
  }
  const plaintext = Buffer.alloc(targetPlaintextLen, 0);
  tokenBytes.copy(plaintext, 0);
  plaintext.writeUInt32BE(clientSeq >>> 0, tokenBytes.length);
  if (hasVerifiedMtu) {
    plaintext[tokenBytes.length + 4] = REMOTE_DESKTOP_UDP_DPLPMTUD_MAGIC_0;
    plaintext[tokenBytes.length + 5] = REMOTE_DESKTOP_UDP_DPLPMTUD_MAGIC_1;
    plaintext.writeUInt16BE(verifiedMtu, tokenBytes.length + 6);
  }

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
): { clientSeq: number; datagramBytes: number; verifiedMaxDatagramBytes?: number } {
  const key = typeof sessionKeyBase64Url === "string"
    ? Buffer.from(sessionKeyBase64Url, "base64url")
    : Buffer.from(sessionKeyBase64Url);
  if (key.length !== 32) throw new Error("UDP session key must be 32 bytes");
  const buf = Buffer.isBuffer(datagram) ? datagram : Buffer.from(datagram.buffer, datagram.byteOffset, datagram.byteLength);
  if (
    buf.length < REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES + REMOTE_DESKTOP_UDP_NONCE_BYTES + REMOTE_DESKTOP_UDP_TAG_BYTES ||
    buf.length > REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES ||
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
  return {
    clientSeq: parsed.clientSeq,
    datagramBytes: buf.length,
    ...(parsed.verifiedMaxDatagramBytes !== undefined
      ? { verifiedMaxDatagramBytes: parsed.verifiedMaxDatagramBytes }
      : {}),
  };
}

function parseHandshakeRest(
  rest: Buffer,
): { clientSeq: number; verifiedMaxDatagramBytes?: number } {
  const clientSeq = rest.length >= 4 ? rest.readUInt32BE(0) : 0;
  if (
    rest.length >= 8 &&
    rest[4] === REMOTE_DESKTOP_UDP_DPLPMTUD_MAGIC_0 &&
    rest[5] === REMOTE_DESKTOP_UDP_DPLPMTUD_MAGIC_1
  ) {
    const mtu = rest.readUInt16BE(6);
    if (
      mtu >= REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES &&
      mtu <= REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES
    ) {
      return { clientSeq, verifiedMaxDatagramBytes: mtu };
    }
  }
  return { clientSeq };
}

function verifyHandshakePlaintext(
  plaintext: Buffer,
  expectedToken: string,
): { clientSeq: number; verifiedMaxDatagramBytes?: number } | undefined {
  const utf8Token = Buffer.from(expectedToken, "utf8");
  if (plaintext.length >= utf8Token.length) {
    const candidate = plaintext.subarray(0, utf8Token.length);
    if (timingSafeEqual(candidate, utf8Token)) {
      return parseHandshakeRest(plaintext.subarray(utf8Token.length));
    }
  }
  const rawToken = Buffer.from(expectedToken, "base64url");
  if (rawToken.length >= 12 && plaintext.length >= rawToken.length) {
    const candidate = plaintext.subarray(0, rawToken.length);
    if (timingSafeEqual(candidate, rawToken)) {
      return parseHandshakeRest(plaintext.subarray(rawToken.length));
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
    buf.length > REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES ||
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
 * Encrypts a compound KCP datagram (`24..1436 B`) inside an `"ORBU"` `kind=8` AES-256-GCM UDP packet (`<= 1472 B`).
 */
export function encodeUdpKcpDatagram(
  sessionKeyBase64Url: string | Uint8Array,
  compoundKcpBytes: Uint8Array,
  maxDatagramBytes = REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES,
): Buffer {
  const key = typeof sessionKeyBase64Url === "string"
    ? Buffer.from(sessionKeyBase64Url, "base64url")
    : Buffer.from(sessionKeyBase64Url);
  if (key.length !== 32) {
    throw new Error("UDP session key must be 32 bytes");
  }
  const clampedMaxDatagram = Math.min(
    REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES,
    Math.max(REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES, Math.trunc(maxDatagramBytes)),
  );
  const maxPlaintext =
    clampedMaxDatagram -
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
    buf.length > REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES ||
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

export interface RemoteDesktopUdpTransportOptions {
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
  /** Max inline wait for initial STUN responses before returning initial offer (default 180ms; late replies push asynchronously). */
  stunTimeoutMs?: number;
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
  /** Maximum UDP datagram byte size advertised by the remote peer (`1200..1472`; defaults to `1200` for v0.1.35 compatibility). */
  peerMaxDatagramBytes?: number;
  /** Invoked whenever RFC 8899 DPLPMTUD verification or fast blackhole step-down updates the effective UDP datagram size. */
  onMtuUpdated?: (effectiveMaxDatagramBytes: number) => void;
  /** Invoked when 1..3 tail frames sent onto an already-verified UDP path remain un-ACKed past stillness (e.g. single tail P-frame lost before idle pause). */
  onUnackedTailStall?: () => void;
  /** Invoked when a valid authenticated UDP handshake ping locks onto the mobile peer. */
  onActivated?: (peer: RemoteDesktopUdpPeerEndpoint) => void;
  /** Invoked when asynchronous STUN `srflx` discovery adds new public candidates or refines NAT classification. */
  onCandidatesUpdated?: (offer: RemoteDesktopUdpOffer) => void;
  /** Invoked when an authenticated direct UDP control packet (`input` / `frame.ack`) arrives from the peer. */
  onControlMessage?: (payload: unknown, meta: { seq: number; requiresAck: boolean }) => void;
  /** Invoked when an authenticated `"ORBU"` `kind=8` KCP datagram arrives from the peer (ADR-0122). */
  onKcpPacket?: (compoundKcp: Buffer, peer: RemoteDesktopUdpPeerEndpoint) => void;
  /** Invoked when UDP liveness expires (4s with no valid ping or UDP frame ACK) or socket errors. */
  onFallback?: (reason: "liveness_timeout" | "socket_error") => void;
  /** Optional low-level outbound datagram router hook used by the packet-level Campus/ISP NAT Matrix Lab. */
  sendHook?: (socket: DgramSocket, packet: Uint8Array, port: number, address: string) => void;
  /** Optional inbound virtual receiver registration invoked immediately upon socket bind (before initial STUN probe). */
  registerVirtualReceiver?: (deliver: (msg: Buffer, rinfo: RemoteInfo) => void) => void;
  /** Optional diagnostic logger. */
  log?: (line: string) => void;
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
  readonly #unackedUdpFrames = new Map<number, { sentAt: number; maxDatagramBytes: number }>();
  readonly #seenReliableControlSeqs = new Set<number>();
  readonly #pendingStunTx = new Map<string, { serverKey: string; sendOrder: number }>();
  readonly #srflxSamples: Array<{ serverKey: string; address: string; port: number; sendOrder: number }> = [];
  #stunSendSeq = 0;
  #natPmpCandidate: RemoteDesktopUdpCandidate | undefined;
  #upnpCleanup: (() => Promise<void>) | undefined;
  readonly #punchBurstTimers: Array<ReturnType<typeof setTimeout>> = [];
  readonly #pendingPacedChunks: Array<{
    frameSeq: number;
    chunkIndex: number;
    chunkCount: number;
    slice: Uint8Array;
    isKeyframe: boolean;
  }> = [];
  #paceTimer: ReturnType<typeof setTimeout> | undefined;
  #paceBatchChunks = REMOTE_DESKTOP_UDP_PACER_BATCH_CHUNKS;
  #paceIntervalMs = 1;
  #retransmittedChunks = 0;
  #sentPunchPackets = 0;

  #socket: DgramSocket | undefined;
  #primaryBindIpv4 = "0.0.0.0";
  readonly #extraSockets4: Array<{ address: string; port: number; rank: number; isOverlay: boolean; socket: DgramSocket }> = [];
  #srflxSocket: DgramSocket | undefined;
  #activePeerSocket: DgramSocket | undefined;
  #socket6: DgramSocket | undefined;
  #primaryBindIpv6 = "::";
  readonly #extraSockets6: Array<{ address: string; port: number; rank: number; isOverlay: boolean; socket: DgramSocket }> = [];
  #boundPort = 0;
  #boundPort6 = 0;
  #candidates: RemoteDesktopUdpCandidate[] = [];
  #natKind: RemoteDesktopNatKind = "unknown";
  #portDelta: number | undefined;
  #stunWaiters: Array<() => void> = [];
  #peer: RemoteDesktopUdpPeerEndpoint | undefined;
  #active = false;
  #closed = false;
  #packetCounter = 0n;
  #lastVerifiedAt = 0;
  #lastMediaProgressAt = 0;
  #firstUdpFrameSeq: number | null = null;
  #lastUdpAckedSeq = -1;
  #lastTailStallNotifiedAt = -Infinity;
  #peerMaxDatagramBytes = REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES;
  #effectiveMaxDatagramBytes = REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES;
  static readonly #MTU_BLACKHOLE_COOLDOWN_MS = 60_000;
  readonly #mtuBlackholedPeers = new Map<string, number>();
  readonly #recentExtendedMtuNackSet = new Set<number>();
  #recentExtendedMtuNackWindowStart = 0;
  readonly #penalizedPeers = new Map<string, { untilMs: number; strikes: number }>();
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
    if (options.peerMaxDatagramBytes !== undefined) {
      this.#peerMaxDatagramBytes = Math.min(
        REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES,
        Math.max(REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES, Math.trunc(options.peerMaxDatagramBytes)),
      );
    }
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

  get peerMaxDatagramBytes(): number {
    return this.#peerMaxDatagramBytes;
  }

  get effectiveMaxDatagramBytes(): number {
    return this.#effectiveMaxDatagramBytes;
  }

  get effectiveMaxSliceBytes(): number {
    return (
      this.#effectiveMaxDatagramBytes -
      REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES -
      REMOTE_DESKTOP_UDP_NONCE_BYTES -
      REMOTE_DESKTOP_UDP_TAG_BYTES
    );
  }

  /**
   * Updates the remote peer's declared maximum UDP datagram capacity (`1200..1472 B`).
   * Actual outbound media/KCP payload sizing stays at `1200 B` until end-to-end `DF=1` DPLPMTUD
   * probes verify a larger path MTU.
   */
  setPeerMaxDatagramBytes(bytes: number | undefined): void {
    if (bytes === undefined || !Number.isFinite(bytes)) return;
    const clamped = Math.min(
      REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES,
      Math.max(REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES, Math.trunc(bytes)),
    );
    this.#peerMaxDatagramBytes = clamped;
    if (this.#effectiveMaxDatagramBytes > clamped) {
      this.#setEffectiveMaxDatagramBytes(clamped);
    }
  }

  #setEffectiveMaxDatagramBytes(nextBytes: number): void {
    const familyCap =
      this.#peer?.family === "ipv6"
        ? REMOTE_DESKTOP_UDP_MAX_IPV6_DATAGRAM_BYTES
        : REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES;
    const clamped = Math.min(
      this.#peerMaxDatagramBytes,
      familyCap,
      Math.max(REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES, Math.trunc(nextBytes)),
    );
    if (clamped === this.#effectiveMaxDatagramBytes) return;
    this.#effectiveMaxDatagramBytes = clamped;
    this.#options.onMtuUpdated?.(clamped);
  }

  get offer(): RemoteDesktopUdpOffer {
    return {
      sessionKey: this.#sessionKeyBase64Url,
      token: this.#token,
      candidates: [...this.#candidates],
      ...(this.#natKind !== "unknown" ? { natKind: this.#natKind } : {}),
      ...(this.#portDelta !== undefined ? { portDelta: this.#portDelta } : {}),
      supportsDirectControl: true,
      ...(this.#peerMaxDatagramBytes > REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES
        ? { maxUdpDatagramBytes: this.#peerMaxDatagramBytes }
        : {}),
    };
  }

  get retransmittedChunks(): number {
    return this.#retransmittedChunks;
  }

  #socketForAddress(address: string): DgramSocket | undefined {
    if (this.#peer && this.#peer.address === address && this.#activePeerSocket) {
      return this.#activePeerSocket;
    }
    if (address.includes(":")) {
      if (this.#extraSockets6.length > 0 && address.toLowerCase().startsWith("fd7a:115c:a1e0:")) {
        const ts6 = this.#extraSockets6.find((e) => e.isOverlay);
        if (ts6) return ts6.socket;
      }
      return this.#socket6;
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
      if (this.#extraSockets6.length === 0) {
        return this.#socket6 ? [this.#socket6] : [];
      }
      if (address.toLowerCase().startsWith("fd7a:115c:a1e0:")) {
        const overlays6 = this.#extraSockets6.filter((e) => e.isOverlay).map((e) => e.socket);
        if (overlays6.length > 0) return overlays6;
      }
      const out6: DgramSocket[] = [];
      if (this.#socket6) out6.push(this.#socket6);
      for (const extra6 of this.#extraSockets6) {
        if (!extra6.isOverlay && !out6.includes(extra6.socket)) {
          out6.push(extra6.socket);
        }
      }
      return out6.slice(0, 4);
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
    // Exact /24 on-link match -> send directly from that interface's socket
    const parts = address.split(".");
    if (parts.length === 4) {
      const prefix24 = `${parts[0]}.${parts[1]}.${parts[2]}.`;
      if (this.#primaryBindIpv4.startsWith(prefix24) && this.#socket) {
        return [this.#socket];
      }
      const sameSubnet = this.#extraSockets4.find((e) => e.address.startsWith(prefix24));
      if (sameSubnet) {
        return [sameSubnet.socket];
      }
      const a = Number(parts[0]);
      const b = Number(parts[1]);
      if (a === 100 && b >= 64 && b <= 127) {
        const overlays = this.#extraSockets4.filter((e) => e.isOverlay || e.rank === 3).map((e) => e.socket);
        if (overlays.length > 0) return overlays;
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
  deliverVirtualDatagram(msg: Buffer, rinfo: RemoteInfo): void {
    this.#handleIncomingDatagram(msg, rinfo);
  }

  #transmitDatagram(socket: DgramSocket, packet: Uint8Array, port: number, address: string): void {
    if (this.#options.sendHook) {
      this.#options.sendHook(socket, packet, port, address);
      return;
    }
    socket.send(packet, port, address);
  }

  #rebuildCandidatesList(): RemoteDesktopUdpCandidate[] {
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
      if (this.#primaryBindIpv6 !== "::" && this.#primaryBindIpv6 !== "::1" && this.#boundPort6 > 0) {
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
          if (extra6.port > 0) {
            items.push({
              candidate: { address: extra6.address, port: extra6.port, family: "ipv6" },
              rank: extra6.rank,
              order: ord++,
            });
          }
        }
      } else {
        const v6Only = discoverLocalUdpCandidates(0, {
          ...(this.#options.interfaces !== undefined ? { interfaces: this.#options.interfaces } : {}),
          ...(this.#options.includeLoopbackCandidates !== undefined
            ? { includeLoopback: this.#options.includeLoopbackCandidates }
            : {}),
          ...(this.#boundPort6 > 0 ? { ipv6Port: this.#boundPort6 } : {}),
        }).filter((c) => c.family === "ipv6");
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
        ...(this.#options.interfaces !== undefined ? { interfaces: this.#options.interfaces } : {}),
        ...(this.#options.includeLoopbackCandidates !== undefined
          ? { includeLoopback: this.#options.includeLoopbackCandidates }
          : {}),
        ...(this.#boundPort6 > 0 ? { ipv6Port: this.#boundPort6 } : {}),
      });
    }
    const seen = new Set(local.map((c) => `${c.family}|${c.address}|${c.port}`));
    const merged = [...local];
    if (this.#natPmpCandidate) {
      const pmpKey = `${this.#natPmpCandidate.family}|${this.#natPmpCandidate.address}|${this.#natPmpCandidate.port}`;
      if (!seen.has(pmpKey)) {
        seen.add(pmpKey);
        merged.push(this.#natPmpCandidate);
      }
    }
    for (const sample of this.#srflxSamples) {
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
   */
  refreshCandidates(): RemoteDesktopUdpCandidate[] {
    if (this.#closed || (this.#boundPort <= 0 && this.#boundPort6 <= 0)) return [...this.#candidates];
    void this.#fireStunRequests();
    return this.#rebuildCandidatesList();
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

  /**
   * Notifies the UDP transport that the client decoded frames up to `lastSeq`.
   * Clears acknowledged UDP frames from the stall tracker and refreshes both peer and media-progress liveness.
   */
  noteFrameAck(lastSeq: number): void {
    if (!this.#active || this.#closed) return;
    for (const seq of this.#unackedUdpFrames.keys()) {
      if (seq <= lastSeq) {
        this.#unackedUdpFrames.delete(seq);
      }
    }
    if (this.#firstUdpFrameSeq !== null && lastSeq >= this.#firstUdpFrameSeq && lastSeq > this.#lastUdpAckedSeq) {
      this.#lastUdpAckedSeq = lastSeq;
      const now = this.#now();
      this.#lastVerifiedAt = now;
      this.#lastMediaProgressAt = now;
      this.#recentExtendedMtuNackSet.clear();
      if (this.#peer) {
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
  }

  #flushPendingPacedChunks(): boolean {
    if (this.#paceTimer !== undefined) {
      clearTimeout(this.#paceTimer);
      this.#paceTimer = undefined;
    }
    if (this.#pendingPacedChunks.length === 0) return true;
    if (!this.isActive || !this.#peer) {
      this.#pendingPacedChunks.length = 0;
      return false;
    }
    const peer = this.#peer;
    while (this.#pendingPacedChunks.length > 0) {
      const item = this.#pendingPacedChunks.shift()!;
      if (!this.#sendEncryptedMediaChunk(item.frameSeq, item.chunkIndex, item.chunkCount, item.slice, peer)) {
        this.#pendingPacedChunks.length = 0;
        return false;
      }
    }
    return true;
  }

  #isFastLanPeer(address: string): boolean {
    const clean = address.trim().toLowerCase();
    if (clean === "127.0.0.1" || clean === "::1" || clean.startsWith("127.")) {
      return true;
    }
    if (clean.includes(":")) {
      return false;
    }
    const parts = clean.split(".");
    if (parts.length !== 4) return false;
    const a = Number(parts[0]);
    const b = Number(parts[1]);
    // Physical RFC1918 LAN/Campus-L3 uses fast burst pacing; WAN `srflx`, IPv6, and Tailscale CGNAT pace smoothly.
    if (a === 192 && b === 168) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    return false;
  }

  #scheduleNextPacedBatch(): void {
    if (this.#paceTimer !== undefined || this.#pendingPacedChunks.length === 0 || this.#closed) return;
    const delayMs = this.#paceIntervalMs;
    const timer = setTimeout(() => {
      this.#paceTimer = undefined;
      if (this.#closed || !this.isActive || !this.#peer) {
        this.#pendingPacedChunks.length = 0;
        return;
      }
      const peer = this.#peer;
      const batch = Math.min(this.#paceBatchChunks, this.#pendingPacedChunks.length);
      for (let i = 0; i < batch; i += 1) {
        const item = this.#pendingPacedChunks.shift()!;
        if (!this.#sendEncryptedMediaChunk(item.frameSeq, item.chunkIndex, item.chunkCount, item.slice, peer)) {
          this.#pendingPacedChunks.length = 0;
          return;
        }
      }
      if (this.#pendingPacedChunks.length > 0) {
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
    options?: { keyframe?: boolean; targetBitrateKbps?: number; trackAck?: boolean },
  ): boolean {
    if (!this.isActive || !this.checkLiveness()) return false;
    if (rawOrbdPayload.byteLength < 1) return false;

    const isLosslessTile =
      (frameSeq >>> 0) >= 0x8000_0000 ||
      (rawOrbdPayload.byteLength >= 5 &&
        rawOrbdPayload[0] === 0x4f &&
        rawOrbdPayload[1] === 0x52 &&
        rawOrbdPayload[2] === 0x42 &&
        rawOrbdPayload[3] === 0x44 &&
        rawOrbdPayload[4] === 3);

    const isKeyframe =
      !isLosslessTile &&
      (options?.keyframe ??
        (rawOrbdPayload.byteLength >= 6 &&
          rawOrbdPayload[0] === 0x4f &&
          rawOrbdPayload[1] === 0x52 &&
          rawOrbdPayload[2] === 0x42 &&
          rawOrbdPayload[3] === 0x44 &&
          rawOrbdPayload[4] !== 3 &&
          rawOrbdPayload[5] === 1));

    if (!isLosslessTile && this.#pendingPacedChunks.length > 0) {
      // Live video motion always preempts any unsent Build-to-Lossless `png_tile` overlay chunks!
      let writeIdx = 0;
      for (let i = 0; i < this.#pendingPacedChunks.length; i += 1) {
        const item = this.#pendingPacedChunks[i]!;
        if ((item.frameSeq >>> 0) < 0x8000_0000) {
          this.#pendingPacedChunks[writeIdx] = item;
          writeIdx += 1;
        }
      }
      this.#pendingPacedChunks.length = writeIdx;
      if (this.#pendingPacedChunks.length === 0) {
        this.#clearPendingPacer();
      } else if (isKeyframe) {
        // A fresh IDR keyframe supersedes any unsent paced chunks from older frames: drop them before the wire!
        const droppedSeqs = new Set<number>();
        for (const item of this.#pendingPacedChunks) {
          if (item.frameSeq < frameSeq) droppedSeqs.add(item.frameSeq);
        }
        this.#clearPendingPacer();
        for (const staleSeq of droppedSeqs) {
          this.#unackedUdpFrames.delete(staleSeq);
        }
      } else if (!this.#flushPendingPacedChunks()) {
        return false;
      }
    }

    const peer = this.#peer!;
    const sliceLimitBytes = this.effectiveMaxSliceBytes;
    const chunkCount = Math.ceil(rawOrbdPayload.byteLength / sliceLimitBytes);
    if (chunkCount < 1 || chunkCount > REMOTE_DESKTOP_UDP_MAX_CHUNKS) {
      return false;
    }

    const shouldTrackAck = options?.trackAck ?? !isLosslessTile;
    if (shouldTrackAck && this.#firstUdpFrameSeq === null) {
      this.#firstUdpFrameSeq = frameSeq;
    }

    const fastLan = this.#isFastLanPeer(peer.address);
    const thresholdChunks = fastLan
      ? REMOTE_DESKTOP_UDP_PACER_THRESHOLD_CHUNKS
      : REMOTE_DESKTOP_UDP_WAN_PACER_THRESHOLD_CHUNKS;
    if (fastLan) {
      this.#paceBatchChunks = REMOTE_DESKTOP_UDP_PACER_BATCH_CHUNKS;
      this.#paceIntervalMs = 1;
    } else {
      // Pace WAN / IPv6 / overlay bursts at ~1.65x target bitrate (floor 20 Mbps, cap 180 Mbps) per 2ms tick
      // so a 200-chunk IDR drains smoothly in ~20-30ms without overflowing 32-64 KB ISP / Wi-Fi upload buffers.
      const targetKbps = Math.max(4_000, Math.min(100_000, options?.targetBitrateKbps ?? 28_000));
      const pacingMbps = Math.max(20, Math.min(180, (targetKbps * 1.65) / 1_000));
      const chunksPer2Ms = Math.round(((pacingMbps * 1_000_000) / 8) * 0.002 / this.#effectiveMaxDatagramBytes);
      this.#paceBatchChunks = Math.max(6, Math.min(36, chunksPer2Ms));
      this.#paceIntervalMs = 2;
    }

    const pacerAlreadyActive = isLosslessTile && this.#pendingPacedChunks.length > 0;
    const useMicroPacer =
      this.#options.sendHook === undefined && (pacerAlreadyActive || chunkCount > thresholdChunks);
    const immediateLimit = pacerAlreadyActive ? 0 : useMicroPacer ? thresholdChunks : chunkCount;

    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
      const sliceStart = chunkIndex * sliceLimitBytes;
      const sliceEnd = Math.min(rawOrbdPayload.byteLength, sliceStart + sliceLimitBytes);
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
      } else {
        this.#pendingPacedChunks.push({
          frameSeq,
          chunkIndex,
          chunkCount,
          slice: ownedSlice,
          isKeyframe,
        });
      }
    }
    if (this.#pendingPacedChunks.length > 0) {
      this.#scheduleNextPacedBatch();
    }

    if (shouldTrackAck) {
      const wireOverhead =
        REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES +
        REMOTE_DESKTOP_UDP_NONCE_BYTES +
        REMOTE_DESKTOP_UDP_TAG_BYTES;
      const maxDatagramBytes = Math.min(
        this.#effectiveMaxDatagramBytes,
        rawOrbdPayload.byteLength + wireOverhead,
      );
      this.#unackedUdpFrames.set(frameSeq, { sentAt: this.#now(), maxDatagramBytes });
      while (this.#unackedUdpFrames.size > 128) {
        const oldestSeq = this.#unackedUdpFrames.keys().next().value;
        if (oldestSeq === undefined) break;
        this.#unackedUdpFrames.delete(oldestSeq);
      }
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
    remoteNat?: { natKind?: RemoteDesktopNatKind | undefined; portDelta?: number | undefined },
  ): void {
    if (this.#closed || (!this.#socket && !this.#socket6) || !candidates || candidates.length === 0) return;
    const allowLoopback = Boolean(this.#options.includeLoopbackCandidates);
    const punched = new Set<string>();
    const baseTargets: Array<{ address: string; port: number }> = [];
    const predictedTargets: Array<{ address: string; port: number }> = [];

    for (const cand of candidates.slice(0, 12)) {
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
        const key = `ipv4|${cand.address}|${cand.port}`;
        if (punched.has(key)) continue;
        punched.add(key);
        baseTargets.push({ address: cand.address, port: cand.port });
      }
    }

    // Campus-safe bounded linear port prediction for Cone <-> EasySymmetric / Clustered 5G CGNAT (max 16 ports total!)
    const delta = remoteNat?.portDelta;
    const publicTargetCand =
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
      (allowLoopback || !publicTargetCand.address.startsWith("127.")) &&
      this.#natKind !== "hard_sym"
    ) {
      if (remoteNat?.natKind === "easy_sym" && delta !== undefined && delta !== 0 && Math.abs(delta) <= 64) {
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
        (remoteNat?.natKind === "hard_sym" || remoteNat?.natKind === "unknown" || !remoteNat?.natKind) &&
        !isPrivateOrOverlayIpv4(publicTargetCand.address)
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

    if (baseTargets.length === 0 && predictedTargets.length === 0) return;

    const wasActiveAtPunchStart = this.#active;
    const priorPeerKey = this.#peer ? `${this.#peer.address}:${this.#peer.port}` : undefined;
    const fireRound = (includePredicted: boolean) => {
      if (this.#closed) return;
      if (!wasActiveAtPunchStart && this.#active) return;
      const curPeerKey = this.#peer ? `${this.#peer.address}:${this.#peer.port}` : undefined;
      if (wasActiveAtPunchStart && curPeerKey !== priorPeerKey) return;
      for (const t of baseTargets) {
        if (`${t.address}:${t.port}` === curPeerKey) continue;
        for (const sock of this.#socketsForPunchTarget(t.address)) {
          this.#sentPunchPackets += 1;
          this.#sendPong(t.address, t.port, 0, sock);
        }
      }
      if (includePredicted) {
        for (const t of predictedTargets) {
          if (`${t.address}:${t.port}` === curPeerKey) continue;
          for (const sock of this.#socketsForPunchTarget(t.address)) {
            this.#sentPunchPackets += 1;
            this.#sendPong(t.address, t.port, 0, sock);
          }
        }
      }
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
  }

  /**
   * Encrypts and sends a compound KCP datagram (`ORBU kind=8`) to the currently nominated UDP peer.
   */
  sendKcpDatagram(compoundKcpBytes: Uint8Array): boolean {
    if (!this.#active || this.#closed || !this.#peer) return false;
    const socket = this.#socketForAddress(this.#peer.address);
    if (!socket) return false;
    try {
      const packet = encodeUdpKcpDatagram(
        this.#key,
        compoundKcpBytes,
        REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES,
      );
      this.#transmitDatagram(socket, packet, this.#peer.port, this.#peer.address);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Immediately steps effective outbound UDP datagram size back down to `1200 B` baseline
   * (RFC 8899 blackhole recovery) without tearing down the active P2P session.
   */
  #isPeerMtuBlackholed(peerKey: string, now: number): boolean {
    const expiresAt = this.#mtuBlackholedPeers.get(peerKey);
    if (expiresAt === undefined) return false;
    if (now >= expiresAt) {
      this.#mtuBlackholedPeers.delete(peerKey);
      return false;
    }
    return true;
  }

  stepDownToBaselineMtu(): void {
    if (this.#peer) {
      this.#mtuBlackholedPeers.set(
        `${this.#peer.address}:${this.#peer.port}`,
        this.#now() + RemoteDesktopUdpTransport.#MTU_BLACKHOLE_COOLDOWN_MS,
      );
    }
    this.#recentExtendedMtuNackSet.clear();
    this.#setEffectiveMaxDatagramBytes(REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES);
  }

  /**
   * Evaluates 4s idle liveness, fast active-stream stall failover, and asymmetric media-blackhole
   * failover (when 60B PING/mouse packets still arrive from the client, but 1200..1472B outbound video
   * datagrams are blackholed/dropped so decoded media ACKs stop advancing).
   */
  checkLiveness(): boolean {
    if (!this.#active || this.#closed) return false;
    const now = this.#now();
    if (now - this.#lastVerifiedAt >= this.#livenessTimeoutMs) {
      this.#triggerFallback("liveness_timeout");
      return false;
    }
    if (this.#unackedUdpFrames.size >= 1) {
      const oldestEntry = this.#unackedUdpFrames.values().next().value;
      if (oldestEntry !== undefined) {
        const oldestAge = now - oldestEntry.sentAt;
        const fastLan = this.#peer ? this.#isFastLanPeer(this.#peer.address) : false;
        const mtuStepDownMs = fastLan
          ? 220
          : Math.min(480, Math.max(220, Math.floor(this.#stallTimeoutMs * 0.45)));
        let oversizedUnackedCount = 0;
        for (const unacked of this.#unackedUdpFrames.values()) {
          if (unacked.maxDatagramBytes > REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES) {
            oversizedUnackedCount += 1;
          }
        }
        const shouldStepDownMtu =
          oversizedUnackedCount > 0 &&
          (this.#lastUdpAckedSeq < 0 || oversizedUnackedCount >= 2 || oldestAge >= 520);
        if (
          shouldStepDownMtu &&
          this.#effectiveMaxDatagramBytes > REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES &&
          oldestAge >= mtuStepDownMs &&
          now - this.#lastMediaProgressAt >= mtuStepDownMs
        ) {
          this.stepDownToBaselineMtu();
        }
        if (
          this.#lastUdpAckedSeq >= 0 &&
          now - this.#lastVerifiedAt < this.#stallTimeoutMs &&
          oldestAge >= 260 &&
          now - this.#lastMediaProgressAt >= 260 &&
          now - this.#lastTailStallNotifiedAt >= 320
        ) {
          this.#lastTailStallNotifiedAt = now;
          this.#options.onUnackedTailStall?.();
        }
        if (
          this.#unackedUdpFrames.size >= REMOTE_DESKTOP_UDP_STALL_MIN_UNACKED_FRAMES &&
          now - this.#lastVerifiedAt >= this.#stallTimeoutMs &&
          oldestAge >= this.#stallTimeoutMs
        ) {
          this.#triggerFallback("liveness_timeout");
          return false;
        }
        const blackholeTimeoutMs = Math.min(
          this.#livenessTimeoutMs,
          Math.max(this.#stallTimeoutMs, DEFAULT_REMOTE_DESKTOP_UDP_MEDIA_BLACKHOLE_TIMEOUT_MS),
        );
        if (oldestAge >= blackholeTimeoutMs && now - this.#lastMediaProgressAt >= blackholeTimeoutMs) {
          if (this.#peer) {
            this.#penalizeBlackholedPeer(this.#peer.address, now);
          }
          this.#triggerFallback("liveness_timeout");
          return false;
        }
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
    this.#clearPendingPacer();
    this.#chunkCache.clear();
    this.#unackedUdpFrames.clear();
    this.#mtuBlackholedPeers.clear();
    this.#pendingStunTx.clear();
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
    if (
      this.#options.bindAddress !== undefined ||
      this.#options.sendHook !== undefined ||
      this.#options.interfaces !== undefined ||
      this.#options.includeLoopbackCandidates
    ) {
      return { extras: [] };
    }
    const ifaces = networkInterfaces();
    const candidates: Array<{ address: string; rank: number; isOverlay: boolean }> = [];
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
        const isOverlay = c.rank === 3 || isOverlayVpnInterfaceName(ifaceName);
        candidates.push({ address: entry.address, rank: c.rank, isOverlay });
      }
    }
    const kernelDefaultIp = await this.#probeKernelDefaultRouteIpv4();
    const kernelPhysical = kernelDefaultIp
      ? candidates.find((c) => c.address === kernelDefaultIp && !c.isOverlay && (c.rank === 1 || c.rank === 2 || c.rank === 5))
      : undefined;

    const physical = candidates
      .filter((c) => !c.isOverlay && (c.rank === 1 || c.rank === 2 || c.rank === 5))
      .sort((a, b) => a.rank - b.rank);

    const primary = kernelPhysical?.address ?? physical[0]?.address;
    if (!primary) {
      return { extras: [] };
    }
    const extras = candidates
      .filter((c) => c.address !== primary && (c.rank === 1 || c.rank === 2 || c.rank === 3 || c.rank === 5))
      .sort((a, b) => a.rank - b.rank)
      .slice(0, 4);
    return { primary, extras };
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
        rejectBind(err);
      };
      const onListening = () => {
        socket.removeListener("error", onError);
        resolveBind();
      };
      socket.once("error", onError);
      socket.once("listening", onListening);
      socket.bind(0, bindAddr);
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

  async #selectExplicitIpv6Targets(): Promise<{
    primary?: string;
    extras: Array<{ address: string; rank: number; isOverlay: boolean }>;
  }> {
    if (
      this.#options.bindAddress6 !== undefined ||
      this.#options.bindAddress !== undefined ||
      this.#options.sendHook !== undefined ||
      this.#options.interfaces !== undefined ||
      this.#options.includeLoopbackCandidates
    ) {
      return { extras: [] };
    }
    const ifaces = networkInterfaces();
    const byIface = new Map<string, Array<{ address: string; rank: number; isOverlay: boolean }>>();
    const seen = new Set<string>();
    for (const [ifaceName, entries] of Object.entries(ifaces)) {
      if (isProxyTunInterfaceEntries(ifaceName, entries)) continue;
      const list: Array<{ address: string; rank: number; isOverlay: boolean }> = [];
      for (const entry of entries ?? []) {
        if (entry.family !== "IPv6" || entry.internal) continue;
        const c = classifyUdpCandidateIpv6(entry.address, ifaceName, false);
        if (!c.usable || seen.has(c.cleanAddress)) continue;
        seen.add(c.cleanAddress);
        const isOverlay = c.cleanAddress.startsWith("fd7a:115c:a1e0:") || isOverlayVpnInterfaceName(ifaceName);
        list.push({ address: c.cleanAddress, rank: c.rank, isOverlay });
      }
      if (list.length > 0) {
        byIface.set(ifaceName, list);
      }
    }
    // Prioritize active temporary (last on interface in macOS/Windows/Linux SLAAC privacy rotation),
    // permanent secured SLAAC (first on interface), and compact/DHCPv6 (`::xxxx`) ahead of older
    // middle SLAAC addresses which are frequently `deprecated` and dropped by campus SAVI switches!
    const candidates: Array<{ address: string; rank: number; isOverlay: boolean }> = [];
    for (const list of byIface.values()) {
      if (list.length <= 2) {
        candidates.push(...list);
        continue;
      }
      const picked = new Set<string>();
      const pushUnique = (item: { address: string; rank: number; isOverlay: boolean } | undefined) => {
        if (item && !picked.has(item.address)) {
          picked.add(item.address);
          candidates.push(item);
        }
      };
      pushUnique(list[list.length - 1]); // newest active temporary SLAAC
      pushUnique(list[0]); // permanent secured SLAAC
      for (const item of list) {
        if (item.address.includes("::")) pushUnique(item); // DHCPv6 / static compact
      }
      for (const item of list) {
        pushUnique(item);
      }
    }
    const kernelIp6 = await this.#probeKernelDefaultRouteIpv6();
    const kernelPhysical6 = kernelIp6
      ? candidates.find((c) => c.address === kernelIp6 && !c.isOverlay)
      : undefined;
    const physical6 = candidates.filter((c) => !c.isOverlay).sort((a, b) => a.rank - b.rank);
    const primary = kernelPhysical6?.address ?? physical6[0]?.address ?? candidates[0]?.address;
    if (!primary) return { extras: [] };
    const extras = candidates
      .filter((c) => c.address !== primary)
      .sort((a, b) => a.rank - b.rank)
      .slice(0, 3);
    return { primary, extras };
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
    const explicit = await this.#selectExplicitIpv4Targets();
    let bindAddress = this.#options.bindAddress ?? explicit.primary ?? "0.0.0.0";
    let boundPrimary: { socket: DgramSocket; port: number };
    try {
      boundPrimary = await this.#bindOneIpv4Socket(bindAddress);
    } catch (err) {
      if (bindAddress !== "0.0.0.0" && this.#options.bindAddress === undefined) {
        bindAddress = "0.0.0.0";
        boundPrimary = await this.#bindOneIpv4Socket("0.0.0.0");
      } else {
        throw err;
      }
    }
    const { socket, port } = boundPrimary;
    this.#primaryBindIpv4 = bindAddress;
    this.#boundPort = port;
    if (port > 0) {
      ACTIVE_LOCAL_ORBIS_RD_UDP_PORTS.add(port);
    }

    socket.on("message", (msg, rinfo) => {
      this.#handleIncomingDatagram(msg, rinfo, socket);
    });
    socket.on("error", (err) => {
      this.#options.log?.(`RemoteDesktop UDPv4 socket error: ${err.message}`);
      if (!this.#socket6 && this.#extraSockets4.length === 0) {
        this.#triggerFallback("socket_error");
      }
    });
    this.#socket = socket;

    if (bindAddress !== "0.0.0.0" && bindAddress !== "127.0.0.1") {
      for (const extra of explicit.extras) {
        try {
          const boundExtra = await this.#bindOneIpv4Socket(extra.address);
          boundExtra.socket.on("message", (msg, rinfo) => {
            this.#handleIncomingDatagram(msg, rinfo, boundExtra.socket);
          });
          boundExtra.socket.on("error", (err) => {
            this.#options.log?.(`RemoteDesktop extra UDPv4 (${extra.address}) error: ${err.message}`);
          });
          if (boundExtra.port > 0) {
            ACTIVE_LOCAL_ORBIS_RD_UDP_PORTS.add(boundExtra.port);
          }
          this.#extraSockets4.push({
            address: extra.address,
            port: boundExtra.port,
            rank: extra.rank,
            isOverlay: extra.isOverlay,
            socket: boundExtra.socket,
          });
        } catch {
          // Ignore unavailable secondary/overlay interface bind.
        }
      }
    }

    // Bind independent IPv6 socket (`ipv6Only: true`) so IPv6 candidates carry their exact bound port
    // (avoiding Tailscale #21754 dual-socket ephemeral port mismatch).
    const wantIpv6 =
      this.#options.bindAddress6 !== false &&
      this.#options.enableIpv6 !== false &&
      (this.#options.bindAddress6 !== undefined ||
        this.#options.enableIpv6 === true ||
        this.#options.bindAddress === undefined ||
        this.#options.bindAddress === "0.0.0.0");

    if (wantIpv6) {
      const explicit6 = await this.#selectExplicitIpv6Targets();
      let bindAddr6 =
        typeof this.#options.bindAddress6 === "string"
          ? this.#options.bindAddress6
          : bindAddress === "127.0.0.1"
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

    this.#rebuildCandidatesList();
    this.#options.registerVirtualReceiver?.((msg, rinfo) => {
      this.#handleIncomingDatagram(msg, rinfo);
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
    if (this.#closed || this.#boundPort <= 0) return;
    const gatewayIp = this.#resolveNatPmpGateway();
    if (!gatewayIp) return;
    const localClientIp =
      this.#primaryBindIpv4 !== "0.0.0.0" && this.#primaryBindIpv4 !== "127.0.0.1"
        ? this.#primaryBindIpv4
        : this.#candidates.find((c) => c.family === "ipv4" && isPrivateOrOverlayIpv4(c.address))?.address;

    const applyMappedCandidate = (mapped: { externalAddress: string; mappedPort: number; cleanup?: () => Promise<void> }) => {
      if (this.#closed) {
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
      if (JSON.stringify(this.#candidates) !== prevSig) {
        this.#options.onCandidatesUpdated?.(this.offer);
      }
    };

    // Race RFC 6886 NAT-PMP (`UDP 5351`, Apple/OpenWrt) and UPnP IGD (`SSDP 1900` + `WANIPConnection`/`WANPPPConnection`,
    // TP-LINK/Xiaomi/Huawei/Asus/Tenda) in parallel! UPnP `AddPortMapping(NewRemoteHost="")` opens a Full-Cone (`NAT1`)
    // wildcard mapping on domestic routers, allowing 5G `Hard Symmetric` (`NAT4`) cellular packets in on the first RTT.
    const pmpPromise = requestNatPmpUdpMapping({
      gatewayIp,
      ...(this.#options.natPmpPort !== undefined ? { gatewayPort: this.#options.natPmpPort } : {}),
      internalPort: this.#boundPort,
      ...(this.#options.natPmpTimeoutMs !== undefined ? { timeoutMs: this.#options.natPmpTimeoutMs } : {}),
    });

    const upnpPromise =
      localClientIp && this.#options.natPmpPort === undefined
        ? requestUpnpIgdUdpMapping({
            gatewayIp,
            localAddress: localClientIp,
            internalPort: this.#boundPort,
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
      out.push({ tag: "p0", socket: this.#socket });
    }
    for (let i = 0; i < this.#extraSockets4.length; i += 1) {
      const extra = this.#extraSockets4[i]!;
      if (!extra.isOverlay && (extra.rank === 1 || extra.rank === 2 || extra.rank === 5)) {
        out.push({ tag: `p${i + 1}`, socket: extra.socket });
      }
      if (out.length >= 3) break;
    }
    return out;
  }

  #fireStunTierDetached(
    servers: ReadonlyArray<{ host: string; port: number }>,
    tierTag: string,
  ): void {
    const slice = servers.slice(0, 3);
    const stunSockets = this.#physicalStunSockets();
    if (slice.length === 0 || stunSockets.length === 0 || this.#closed) return;
    for (const srv of slice) {
      void (async () => {
        if (this.#closed) return;
        const ip = await resolveStunHostIpv4(srv.host);
        if (!ip || this.#closed) return;
        for (const { tag: sockTag, socket: stunSock } of stunSockets) {
          const txId = randomBytes(12);
          const txHex = txId.toString("hex");
          const serverKey = `${tierTag}|${sockTag}|${srv.host}:${srv.port}`;
          this.#stunSendSeq += 1;
          this.#pendingStunTx.set(txHex, { serverKey, sendOrder: this.#stunSendSeq });
          if (this.#pendingStunTx.size > 48) {
            const oldest = this.#pendingStunTx.keys().next().value;
            if (oldest) this.#pendingStunTx.delete(oldest);
          }
          const pkt = encodeStunBindingRequest(txId);
          try {
            this.#transmitDatagram(stunSock, pkt, srv.port, ip);
          } catch {
            // ignore transient unreachable STUN port on secondary/intranet NIC or campus UDP 3478 block
          }
        }
      })();
    }
  }

  async #fireStunRequests(): Promise<number> {
    const tiers = this.#stunTiers();
    if (tiers.length === 0 || this.#closed || !this.#socket) return 0;
    const timeoutMs = Math.max(20, this.#options.stunTimeoutMs ?? DEFAULT_REMOTE_DESKTOP_STUN_TIMEOUT_MS);
    const tier0 = tiers[0]!;
    const targetCount = Math.min(2, tier0.length);
    const countTier0 = () => {
      const bySock = new Map<string, number>();
      for (const s of this.#srflxSamples) {
        if (!s.serverKey.startsWith("t0|")) continue;
        const parts = s.serverKey.split("|");
        const sockTag = parts.length >= 3 ? parts[1]! : "p0";
        bySock.set(sockTag, (bySock.get(sockTag) ?? 0) + 1);
      }
      let best = 0;
      for (const v of bySock.values()) if (v > best) best = v;
      return best;
    };

    this.#fireStunTierDetached(tier0, "t0");

    if (countTier0() < targetCount && !this.#closed) {
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(() => {
          const idx = this.#stunWaiters.indexOf(onSample);
          if (idx >= 0) this.#stunWaiters.splice(idx, 1);
          resolveWait();
        }, timeoutMs);
        const onSample = () => {
          if (countTier0() >= targetCount || this.#closed) {
            clearTimeout(timer);
            const idx = this.#stunWaiters.indexOf(onSample);
            if (idx >= 0) this.#stunWaiters.splice(idx, 1);
            resolveWait();
          }
        };
        this.#stunWaiters.push(onSample);
      });
    }

    // If Tier 0 (domestic 3478) did not yield 2 samples within timeoutMs (e.g. campus blocks UDP 3478),
    // trigger Tier 1 (Relay non-3478 UDP 34780/34781) non-blockingly so video starts immediately while
    // `onCandidatesUpdated` pushes the Relay STUN `srflx` + NAT classification as soon as it arrives!
    if (countTier0() < 2 && tiers.length > 1 && !this.#closed) {
      this.#fireStunTierDetached(tiers[1]!, "t1");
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
      this.#srflxSamples[existingIdx] = { serverKey, address: parsed.address, port: parsed.port, sendOrder };
    } else {
      this.#srflxSamples.push({ serverKey, address: parsed.address, port: parsed.port, sendOrder });
    }
    // Always preserve chronological outbound send order so `portDelta = s1.port - s0.port` and the
    // base port for linear prediction reflect actual NAT allocation order even when STUN #2 replies faster!
    this.#srflxSamples.sort((a, b) => a.sendOrder - b.sendOrder);

    const keyParts = serverKey.split("|");
    const tierTag = keyParts[0] ?? "t0";
    const sockTag = keyParts.length >= 3 ? (keyParts[1] ?? "p0") : "p0";
    const sameTierAndSock =
      keyParts.length >= 3
        ? this.#srflxSamples.filter((s) => s.serverKey.startsWith(`${tierTag}|${sockTag}|`))
        : this.#srflxSamples.filter((s) => s.serverKey.startsWith(`${tierTag}|`));
    const sameSockAllTiers =
      keyParts.length >= 3
        ? this.#srflxSamples.filter((s) => s.serverKey.split("|")[1] === sockTag)
        : this.#srflxSamples;
    const samplePool = sameTierAndSock.length >= 2 ? sameTierAndSock : sameSockAllTiers;
    const p0Samples = this.#srflxSamples.filter((s) => {
      const parts = s.serverKey.split("|");
      return parts.length < 3 || parts[1] === "p0";
    });
    // Never mix STUN samples across distinct local UDP sockets (different local source ports would
    // falsely classify a Cone NAT as Symmetric!), and keep primary socket `p0`'s classification authoritative
    // once `p0` has >= 2 samples.
    if (samplePool.length >= 2 && (sockTag === "p0" || p0Samples.length < 2)) {
      const classified = classifyDualStunSamples(samplePool);
      this.#natKind = classified.natKind;
      this.#portDelta = classified.portDelta;
    } else if (this.#natKind === "unknown" && samplePool.length === 1) {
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
    if (nextSig !== prevSig) {
      this.#options.onCandidatesUpdated?.(this.offer);
    }
    return true;
  }

  #handleIncomingDatagram(msg: Buffer, rinfo: RemoteInfo, rxSocket?: DgramSocket): void {
    if (this.#closed || (!this.#socket && !this.#socket6)) return;
    if (this.#handleStunDatagram(msg, rxSocket)) {
      return;
    }
    const minControlBytes =
      REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES +
      REMOTE_DESKTOP_UDP_NONCE_BYTES +
      12 +
      REMOTE_DESKTOP_UDP_TAG_BYTES;
    if (
      msg.length < minControlBytes ||
      msg.length > REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES ||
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
      kind !== REMOTE_DESKTOP_UDP_KIND_KCP
    ) {
      return;
    }
    if (
      (kind === REMOTE_DESKTOP_UDP_KIND_PING ||
        kind === REMOTE_DESKTOP_UDP_KIND_PONG ||
        kind === REMOTE_DESKTOP_UDP_KIND_KCP) &&
      (msg[5] !== 0 || msg[6] !== 0 || msg[7] !== 0)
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
      const decipher = createDecipheriv("aes-256-gcm", this.#key, nonce);
      decipher.setAAD(header);
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      // Unauthenticated / tampered UDP packet; silently drop.
      return;
    }

    if (kind === REMOTE_DESKTOP_UDP_KIND_KCP) {
      if (plaintext.length < 24) return;
      const now = this.#now();
      const wasActive = this.#active;
      const cleanAddr = rinfo.address.toLowerCase().startsWith("::ffff:")
        ? rinfo.address.slice(7)
        : rinfo.address;
      const family: "ipv4" | "ipv6" = cleanAddr.includes(":") ? "ipv6" : "ipv4";
      const shouldNominate =
        !this.#isPeerPenalized(cleanAddr, now) &&
        (!this.#active ||
          !this.#peer ||
          (this.#peer.address === cleanAddr && this.#peer.port === rinfo.port) ||
          now - this.#lastVerifiedAt >= 1_200 ||
          candidatePathPriorityRank(cleanAddr) <= candidatePathPriorityRank(this.#peer.address));
      if (shouldNominate) {
        const peerChanged = !this.#peer || this.#peer.address !== cleanAddr || this.#peer.port !== rinfo.port;
        this.#peer = { address: cleanAddr, port: rinfo.port, family };
        if (rxSocket) this.#activePeerSocket = rxSocket;
        this.#lastVerifiedAt = now;
        if (!wasActive || peerChanged) {
          this.#lastMediaProgressAt = now;
        }
        this.#active = true;
        this.#clearPunchBurstTimers();
        if (!wasActive || peerChanged) {
          this.#options.onActivated?.({ address: cleanAddr, port: rinfo.port, family });
        }
      } else {
        this.#lastVerifiedAt = now;
      }
      this.#options.onKcpPacket?.(plaintext, { address: cleanAddr, port: rinfo.port, family });
      return;
    }

    if (kind === REMOTE_DESKTOP_UDP_KIND_NACK) {
      const wideNack = nackFlags === REMOTE_DESKTOP_UDP_NACK_FLAG_WIDE_INDEX;
      const missingRefs = verifyNackPlaintext(plaintext, this.#token, nackCount, wideNack);
      if (!missingRefs) return;

      const wasActive = this.#active;
      const cleanAddr = rinfo.address.toLowerCase().startsWith("::ffff:")
        ? rinfo.address.slice(7)
        : rinfo.address;
      this.#penalizedPeers.delete(cleanAddr.trim().toLowerCase());
      const family: "ipv4" | "ipv6" = cleanAddr.includes(":") ? "ipv6" : "ipv4";
      const peerChanged = !this.#peer || this.#peer.address !== cleanAddr || this.#peer.port !== rinfo.port;
      this.#peer = { address: cleanAddr, port: rinfo.port, family };
      if (rxSocket) this.#activePeerSocket = rxSocket;
      const nowNack = this.#now();
      this.#lastVerifiedAt = nowNack;
      if (!wasActive || peerChanged) {
        this.#lastMediaProgressAt = nowNack;
      }
      this.#active = true;

      if (
        this.#effectiveMaxDatagramBytes > REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES &&
        !peerChanged
      ) {
        if (nowNack - this.#recentExtendedMtuNackWindowStart > 1_200) {
          this.#recentExtendedMtuNackWindowStart = nowNack;
          this.#recentExtendedMtuNackSet.clear();
        }
        const wireOverhead =
          REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES +
          REMOTE_DESKTOP_UDP_NONCE_BYTES +
          REMOTE_DESKTOP_UDP_TAG_BYTES;
        for (const ref of missingRefs) {
          if (this.#recentExtendedMtuNackSet.size >= 64) break;
          const key = ref.frameSeq * 4096 + ref.chunkIndex;
          const cached = this.#chunkCache.get(key);
          const isOversizedChunk =
            !cached || cached.slice.byteLength + wireOverhead > REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES;
          if (!isOversizedChunk) continue;
          const isTileSeq = (ref.frameSeq >>> 0) >= 0x8000_0000;
          // `png_tile` overlays only run after >= 200ms of video stillness and never advance `#lastMediaProgressAt`,
          // so only count an oversized tile chunk toward MTU blackhole step-down if its 1st retransmit also failed.
          if (isTileSeq && (!cached || cached.retransmits < 1)) continue;
          this.#recentExtendedMtuNackSet.add(key);
        }
        if (
          this.#recentExtendedMtuNackSet.size >= 16 &&
          nowNack - this.#lastMediaProgressAt >= 200
        ) {
          this.stepDownToBaselineMtu();
        }
      }

      for (const ref of missingRefs) {
        const entry = this.#chunkCache.get(ref.frameSeq * 4096 + ref.chunkIndex);
        if (!entry || entry.retransmits >= REMOTE_DESKTOP_UDP_MAX_CHUNK_RETRANSMITS) continue;
        entry.retransmits += 1;
        this.#retransmittedChunks += 1;
        if (!this.#sendEncryptedMediaChunk(entry.frameSeq, entry.chunkIndex, entry.chunkCount, entry.slice, this.#peer)) {
          break;
        }
      }

      if (!wasActive || peerChanged) {
        this.#options.onActivated?.({ address: cleanAddr, port: rinfo.port, family });
      }
      return;
    }

    if (kind === REMOTE_DESKTOP_UDP_KIND_CONTROL) {
      const parsedControl = verifyControlPlaintext(plaintext, this.#token);
      if (!parsedControl) return;

      const wasActive = this.#active;
      const cleanAddr = rinfo.address.toLowerCase().startsWith("::ffff:")
        ? rinfo.address.slice(7)
        : rinfo.address;
      const family: "ipv4" | "ipv6" = cleanAddr.includes(":") ? "ipv6" : "ipv4";
      const nowCtrl = this.#now();
      const requiresAck = (controlFlags & REMOTE_DESKTOP_UDP_CONTROL_FLAG_REQUIRES_ACK) !== 0;
      if (requiresAck) {
        this.#sendControlAck(cleanAddr, rinfo.port, parsedControl.controlSeq, rxSocket);
      }
      if (!this.#isPeerPenalized(cleanAddr, nowCtrl)) {
        const peerChanged = !this.#peer || this.#peer.address !== cleanAddr || this.#peer.port !== rinfo.port;
        this.#peer = { address: cleanAddr, port: rinfo.port, family };
        if (rxSocket) this.#activePeerSocket = rxSocket;
        this.#lastVerifiedAt = nowCtrl;
        if (!wasActive || peerChanged) {
          this.#lastMediaProgressAt = nowCtrl;
        }
        this.#active = true;
        this.#clearPunchBurstTimers();
        if (!wasActive || peerChanged) {
          this.#options.onActivated?.({ address: cleanAddr, port: rinfo.port, family });
        }
      }
      if (requiresAck) {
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
      let decodedJson: unknown;
      try {
        decodedJson = JSON.parse(parsedControl.jsonBytes.toString("utf8"));
      } catch {
        return;
      }
      this.#options.onControlMessage?.(decodedJson, {
        seq: parsedControl.controlSeq,
        requiresAck,
      });
      return;
    }

    const verified = verifyHandshakePlaintext(plaintext, this.#token);
    if (!verified) {
      return;
    }

    const now = this.#now();
    const wasActive = this.#active;
    const cleanAddr = rinfo.address.toLowerCase().startsWith("::ffff:")
      ? rinfo.address.slice(7)
      : rinfo.address;
    const family: "ipv4" | "ipv6" = cleanAddr.includes(":") ? "ipv6" : "ipv4";

    // Always answer authenticated probes with pong so multi-path RTT checks work,
    // while nominating `this.#peer` using Best-Rank Path Priority so a slower Tailscale/WAN
    // probe from the same burst never downgrades an already-active 1ms LAN / Campus-L3 path!
    const shouldNominate =
      !this.#isPeerPenalized(cleanAddr, now) &&
      (!this.#active ||
        !this.#peer ||
        (this.#peer.address === cleanAddr && this.#peer.port === rinfo.port) ||
        now - this.#lastVerifiedAt >= 1_200 ||
        candidatePathPriorityRank(cleanAddr) <= candidatePathPriorityRank(this.#peer.address));

    const peerKey = `${cleanAddr}:${rinfo.port}`;
    let peerChanged = false;
    if (shouldNominate) {
      peerChanged = !this.#peer || this.#peer.address !== cleanAddr || this.#peer.port !== rinfo.port;
      this.#peer = { address: cleanAddr, port: rinfo.port, family };
      if (rxSocket) this.#activePeerSocket = rxSocket;
      this.#lastVerifiedAt = now;
      if (!wasActive || peerChanged) {
        this.#lastMediaProgressAt = now;
        if (peerChanged) {
          this.#recentExtendedMtuNackSet.clear();
          this.#setEffectiveMaxDatagramBytes(REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES);
        }
      }
      if (
        verified.verifiedMaxDatagramBytes !== undefined &&
        msg.length <= REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES &&
        !this.#isPeerMtuBlackholed(peerKey, now)
      ) {
        this.#setEffectiveMaxDatagramBytes(verified.verifiedMaxDatagramBytes);
      }
      this.#active = true;
      this.#clearPunchBurstTimers();
    }

    if (kind === REMOTE_DESKTOP_UDP_KIND_PING) {
      const echoBytes =
        msg.length > REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES
          ? Math.min(
              family === "ipv6"
                ? REMOTE_DESKTOP_UDP_MAX_IPV6_DATAGRAM_BYTES
                : REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES,
              msg.length,
            )
          : undefined;
      const reportedEffectiveMtu =
        echoBytes === undefined &&
        this.#peerMaxDatagramBytes > REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES &&
        this.#isPeerMtuBlackholed(peerKey, now)
          ? REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES
          : undefined;
      this.#sendPong(cleanAddr, rinfo.port, verified.clientSeq, rxSocket, echoBytes, reportedEffectiveMtu);
    }

    if (!shouldNominate) {
      return;
    }

    if (!wasActive || peerChanged) {
      this.#options.onActivated?.({ address: cleanAddr, port: rinfo.port, family });
    }
  }

  #sendPong(
    address: string,
    port: number,
    clientSeq: number,
    preferredSocket?: DgramSocket,
    padToDatagramBytes?: number,
    reportedMaxDatagramBytes?: number,
  ): void {
    this.#sendSeqReply(
      REMOTE_DESKTOP_UDP_KIND_PONG,
      address,
      port,
      clientSeq,
      preferredSocket,
      padToDatagramBytes,
      reportedMaxDatagramBytes,
    );
  }

  #sendControlAck(address: string, port: number, controlSeq: number, preferredSocket?: DgramSocket): void {
    this.#sendSeqReply(REMOTE_DESKTOP_UDP_KIND_CONTROL_ACK, address, port, controlSeq, preferredSocket);
  }

  #sendSeqReply(
    kind: number,
    address: string,
    port: number,
    seq: number,
    preferredSocket?: DgramSocket,
    padToDatagramBytes?: number,
    reportedMaxDatagramBytes?: number,
  ): void {
    const socket = preferredSocket ?? this.#socketForAddress(address);
    if (this.#closed || !socket) return;
    const header = Buffer.alloc(REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
    header.set(REMOTE_DESKTOP_UDP_MAGIC, 0);
    header[4] = kind;

    const nonce = randomBytes(REMOTE_DESKTOP_UDP_NONCE_BYTES);
    const tokenBytes = Buffer.from(this.#token, "utf8");
    const hasReportedMtu =
      kind === REMOTE_DESKTOP_UDP_KIND_PONG &&
      padToDatagramBytes === undefined &&
      reportedMaxDatagramBytes !== undefined;
    const minPlaintextLen = tokenBytes.length + 4 + (hasReportedMtu ? 4 : 0);
    const overhead =
      REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES +
      REMOTE_DESKTOP_UDP_NONCE_BYTES +
      REMOTE_DESKTOP_UDP_TAG_BYTES;
    const targetPlaintextLen =
      padToDatagramBytes !== undefined && padToDatagramBytes > minPlaintextLen + overhead
        ? Math.min(REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES - overhead, padToDatagramBytes - overhead)
        : minPlaintextLen;
    const plaintext = Buffer.alloc(targetPlaintextLen, 0);
    tokenBytes.copy(plaintext, 0);
    plaintext.writeUInt32BE(seq >>> 0, tokenBytes.length);
    if (hasReportedMtu) {
      const clampedMtu = Math.min(
        REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES,
        Math.max(REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES, Math.trunc(reportedMaxDatagramBytes)),
      );
      plaintext[tokenBytes.length + 4] = REMOTE_DESKTOP_UDP_DPLPMTUD_MAGIC_0;
      plaintext[tokenBytes.length + 5] = REMOTE_DESKTOP_UDP_DPLPMTUD_MAGIC_1;
      plaintext.writeUInt16BE(clampedMtu, tokenBytes.length + 6);
    }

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

  #triggerFallback(reason: "liveness_timeout" | "socket_error"): void {
    if (!this.#active || this.#closed) return;
    this.#active = false;
    this.#peer = undefined;
    this.#activePeerSocket = undefined;
    this.#firstUdpFrameSeq = null;
    this.#lastUdpAckedSeq = -1;
    this.#lastTailStallNotifiedAt = -Infinity;
    this.#lastMediaProgressAt = 0;
    this.#setEffectiveMaxDatagramBytes(REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES);
    this.#clearPendingPacer();
    this.#chunkCache.clear();
    this.#unackedUdpFrames.clear();
    this.#options.onFallback?.(reason);
  }
}
