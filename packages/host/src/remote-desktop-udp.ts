import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket as DgramSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import type { RemoteDesktopUdpCandidate, RemoteDesktopUdpOffer } from "@orbis/protocol";

export const REMOTE_DESKTOP_UDP_MAGIC = Uint8Array.from([0x4f, 0x52, 0x42, 0x55]); // "ORBU"
export const REMOTE_DESKTOP_UDP_KIND_PING = 1 as const;
export const REMOTE_DESKTOP_UDP_KIND_PONG = 2 as const;
export const REMOTE_DESKTOP_UDP_KIND_MEDIA = 3 as const;

export const REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES = 8;
export const REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES = 12;
export const REMOTE_DESKTOP_UDP_NONCE_BYTES = 12;
export const REMOTE_DESKTOP_UDP_TAG_BYTES = 16;
export const REMOTE_DESKTOP_UDP_MAX_SLICE_BYTES = 1160;
export const REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES =
  REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES +
  REMOTE_DESKTOP_UDP_NONCE_BYTES +
  REMOTE_DESKTOP_UDP_MAX_SLICE_BYTES +
  REMOTE_DESKTOP_UDP_TAG_BYTES; // 1200 bytes MTU-safe
export const REMOTE_DESKTOP_UDP_MAX_CHUNKS = 255;
export const DEFAULT_REMOTE_DESKTOP_UDP_LIVENESS_TIMEOUT_MS = 4_000;
export const REMOTE_DESKTOP_UDP_SEND_BUFFER_BYTES = 2 * 1024 * 1024;
export const REMOTE_DESKTOP_UDP_RECV_BUFFER_BYTES = 512 * 1024;

export interface DiscoverUdpCandidatesOptions {
  interfaces?: ReturnType<typeof networkInterfaces>;
  includeLoopback?: boolean;
  maxCandidates?: number;
}

function isVirtualBridgeInterfaceName(ifaceName: string): boolean {
  const lower = ifaceName.trim().toLowerCase();
  return (
    lower.startsWith("vethernet") ||
    lower.startsWith("docker") ||
    lower.startsWith("br-") ||
    lower.startsWith("virbr") ||
    lower.startsWith("vmnet") ||
    lower.startsWith("vboxnet") ||
    lower.includes("wsl")
  );
}

/**
 * Classifies an IPv4 address for UDP P2P candidate advertisement and filters out
 * fake-IP proxy TUN blocks (`198.18.0.0/15` used by Clash/Mihomo/Surge/Sing-box),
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

  const virtualBridge = isVirtualBridgeInterfaceName(ifaceName);
  if (a === 192 && b === 168) return { usable: true, rank: virtualBridge ? 4 : 1 };
  if (a === 10) return { usable: true, rank: virtualBridge ? 4 : 1 };
  if (a === 172 && b >= 16 && b <= 31) return { usable: true, rank: virtualBridge ? 4 : 2 };
  // Tailscale / WireGuard CGNAT (100.64.0.0/10)
  if (a === 100 && b >= 64 && b <= 127) return { usable: true, rank: 3 };

  return { usable: true, rank: 5 };
}

/**
 * Discovers local non-loopback IPv4 LAN / Tailscale interface addresses (e.g. 192.168.x.x,
 * 10.x.x.x, 172.16-31.x.x, 100.64-127.x.y Tailscale CGNAT) for UDP P2P candidate advertisement,
 * filtering out virtual proxy Fake-IP TUN interfaces (`198.18.0.0/15`) and sorting LAN > Tailscale > Public.
 */
export function discoverLocalUdpCandidates(
  port: number,
  options: DiscoverUdpCandidatesOptions = {},
): RemoteDesktopUdpCandidate[] {
  const ifaces = options.interfaces ?? networkInterfaces();
  const maxCandidates = Math.min(16, Math.max(1, options.maxCandidates ?? 16));
  const seen = new Set<string>();
  const ranked: Array<{ candidate: RemoteDesktopUdpCandidate; rank: number; order: number }> = [];
  let order = 0;

  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4") continue;
      if (entry.internal && !options.includeLoopback) continue;
      if (seen.has(entry.address)) continue;
      const classification = classifyUdpCandidateIpv4(entry.address, ifaceName);
      if (!classification.usable) continue;
      if (entry.address.startsWith("127.") && !options.includeLoopback) continue;
      seen.add(entry.address);
      ranked.push({
        candidate: {
          address: entry.address,
          port,
          family: "ipv4",
        },
        rank: classification.rank,
        order: order++,
      });
    }
  }

  if (options.includeLoopback && !seen.has("127.0.0.1")) {
    ranked.push({
      candidate: { address: "127.0.0.1", port, family: "ipv4" },
      rank: 0,
      order: order++,
    });
  }

  ranked.sort((lhs, rhs) => (lhs.rank !== rhs.rank ? lhs.rank - rhs.rank : lhs.order - rhs.order));
  return ranked.slice(0, maxCandidates).map((item) => item.candidate);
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
export function encodeUdpHandshakePing(
  sessionKeyBase64Url: string | Uint8Array,
  token: string,
  clientSeq = 1,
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
    buf[4] !== REMOTE_DESKTOP_UDP_KIND_MEDIA ||
    buf[7] !== 0
  ) {
    throw new Error("Invalid ORBU media chunk header");
  }
  const chunkIndex = buf[5]!;
  const chunkCount = buf[6]!;
  if (chunkCount < 1 || chunkIndex >= chunkCount) {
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
 * Reassembles authenticated `"ORBU"` `kind=3` media chunks back into complete `"ORBD"` frames.
 */
export class UdpMediaFrameReassembler {
  readonly #inflight = new Map<number, { chunkCount: number; chunks: Array<Buffer | undefined>; received: number }>();
  readonly #maxFrames: number;

  constructor(maxConcurrentFrames = 16) {
    this.#maxFrames = Math.max(2, maxConcurrentFrames);
  }

  push(chunk: DecodedUdpMediaChunk): Buffer | undefined {
    if (chunk.chunkCount === 1 && chunk.chunkIndex === 0) {
      this.#inflight.delete(chunk.frameSeq);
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
      };
      this.#inflight.set(chunk.frameSeq, state);
    } else if (state.chunkCount !== chunk.chunkCount) {
      this.#inflight.delete(chunk.frameSeq);
      return undefined;
    }

    if (state.chunks[chunk.chunkIndex] === undefined) {
      state.chunks[chunk.chunkIndex] = chunk.slice;
      state.received += 1;
    }

    if (state.received === state.chunkCount) {
      this.#inflight.delete(chunk.frameSeq);
      return Buffer.concat(state.chunks as Buffer[]);
    }
    return undefined;
  }

  clear(): void {
    this.#inflight.clear();
  }
}

export interface RemoteDesktopUdpPeerEndpoint {
  address: string;
  port: number;
}

export interface RemoteDesktopUdpTransportOptions {
  /** Bind address (default `"0.0.0.0"`, or `"127.0.0.1"` in local tests). */
  bindAddress?: string;
  /** Include 127.0.0.1 in advertised UDP candidates (useful for local loopback tests). */
  includeLoopbackCandidates?: boolean;
  /** Optional network interfaces snapshot override for deterministic candidate discovery tests. */
  interfaces?: ReturnType<typeof networkInterfaces>;
  /** Liveness timeout in ms before falling back to E2EE transport (default 4_000). */
  livenessTimeoutMs?: number;
  /** Injectable clock for deterministic liveness testing. */
  now?: () => number;
  /** Invoked when a valid authenticated UDP handshake ping locks onto the mobile peer. */
  onActivated?: (peer: RemoteDesktopUdpPeerEndpoint) => void;
  /** Invoked when UDP liveness expires (4s with no valid ping or UDP frame ACK) or socket errors. */
  onFallback?: (reason: "liveness_timeout" | "socket_error") => void;
  /** Optional diagnostic logger. */
  log?: (line: string) => void;
}

/**
 * Per-session authenticated UDP P2P media transport (ADR-0117 §3).
 * Uses a fresh ephemeral 256-bit AES-256-GCM key and 128-bit token per session,
 * MTU-safe <= 1200-byte chunked datagrams, and automatic 4-second liveness fallback to E2EE.
 */
export class RemoteDesktopUdpTransport {
  readonly #options: RemoteDesktopUdpTransportOptions;
  readonly #now: () => number;
  readonly #livenessTimeoutMs: number;
  readonly #key: Buffer;
  readonly #sessionKeyBase64Url: string;
  readonly #token: string;
  readonly #mediaNoncePrefix: Buffer;

  #socket: DgramSocket | undefined;
  #boundPort = 0;
  #candidates: RemoteDesktopUdpCandidate[] = [];
  #peer: RemoteDesktopUdpPeerEndpoint | undefined;
  #active = false;
  #closed = false;
  #packetCounter = 0n;
  #lastVerifiedAt = 0;
  #firstUdpFrameSeq: number | null = null;
  #lastUdpAckedSeq = -1;
  #watchdogTimer: ReturnType<typeof setInterval> | undefined;

  private constructor(options: RemoteDesktopUdpTransportOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#livenessTimeoutMs = Math.max(100, options.livenessTimeoutMs ?? DEFAULT_REMOTE_DESKTOP_UDP_LIVENESS_TIMEOUT_MS);
    this.#key = randomBytes(32);
    this.#sessionKeyBase64Url = this.#key.toString("base64url");
    this.#token = randomBytes(16).toString("base64url");
    this.#mediaNoncePrefix = randomBytes(4);
  }

  static async create(options: RemoteDesktopUdpTransportOptions = {}): Promise<RemoteDesktopUdpTransport> {
    const transport = new RemoteDesktopUdpTransport(options);
    await transport.#bind();
    return transport;
  }

  get isActive(): boolean {
    return this.#active && !this.#closed && this.#peer !== undefined && this.#socket !== undefined;
  }

  get boundPort(): number {
    return this.#boundPort;
  }

  get peer(): RemoteDesktopUdpPeerEndpoint | undefined {
    return this.#peer ? { ...this.#peer } : undefined;
  }

  get offer(): RemoteDesktopUdpOffer {
    return {
      sessionKey: this.#sessionKeyBase64Url,
      token: this.#token,
      candidates: [...this.#candidates],
    };
  }

  /**
   * Notifies the UDP transport that the client acknowledged frames up to `lastSeq` on `ctl`.
   * Only refreshes UDP liveness if `lastSeq` advances past a frame actually transmitted over UDP.
   */
  noteFrameAck(lastSeq: number): void {
    if (!this.#active || this.#closed) return;
    if (this.#firstUdpFrameSeq !== null && lastSeq >= this.#firstUdpFrameSeq && lastSeq > this.#lastUdpAckedSeq) {
      this.#lastUdpAckedSeq = lastSeq;
      this.#lastVerifiedAt = this.#now();
    }
  }

  /**
   * Encrypts and transmits an `"ORBD"` frame over UDP P2P in <= 1200-byte MTU-safe chunks.
   * Returns `false` if UDP P2P is inactive or if the frame exceeds 255 chunks (`295.8 KiB`),
   * allowing the caller to fall back cleanly to E2EE `ArtifactChunkFrame` for that frame.
   */
  sendMediaFrame(frameSeq: number, rawOrbdPayload: Uint8Array): boolean {
    if (!this.isActive) return false;
    const socket = this.#socket!;
    const peer = this.#peer!;
    if (rawOrbdPayload.byteLength < 1) return false;

    const chunkCount = Math.ceil(rawOrbdPayload.byteLength / REMOTE_DESKTOP_UDP_MAX_SLICE_BYTES);
    if (chunkCount < 1 || chunkCount > REMOTE_DESKTOP_UDP_MAX_CHUNKS) {
      return false;
    }

    if (this.#firstUdpFrameSeq === null) {
      this.#firstUdpFrameSeq = frameSeq;
    }

    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
      const sliceStart = chunkIndex * REMOTE_DESKTOP_UDP_MAX_SLICE_BYTES;
      const sliceEnd = Math.min(rawOrbdPayload.byteLength, sliceStart + REMOTE_DESKTOP_UDP_MAX_SLICE_BYTES);
      const slice = rawOrbdPayload.subarray(sliceStart, sliceEnd);

      const header = Buffer.allocUnsafe(REMOTE_DESKTOP_UDP_MEDIA_HEADER_BYTES);
      header[0] = REMOTE_DESKTOP_UDP_MAGIC[0]!;
      header[1] = REMOTE_DESKTOP_UDP_MAGIC[1]!;
      header[2] = REMOTE_DESKTOP_UDP_MAGIC[2]!;
      header[3] = REMOTE_DESKTOP_UDP_MAGIC[3]!;
      header[4] = REMOTE_DESKTOP_UDP_KIND_MEDIA;
      header[5] = chunkIndex;
      header[6] = chunkCount;
      header[7] = 0;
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
        socket.send(datagram, peer.port, peer.address);
      } catch {
        this.#triggerFallback("socket_error");
        return false;
      }
    }

    return true;
  }

  /** Evaluates UDP liveness immediately (also invoked periodically by the internal watchdog). */
  checkLiveness(): boolean {
    if (!this.#active || this.#closed) return false;
    if (this.#now() - this.#lastVerifiedAt >= this.#livenessTimeoutMs) {
      this.#triggerFallback("liveness_timeout");
      return false;
    }
    return true;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#active = false;
    this.#peer = undefined;
    if (this.#watchdogTimer !== undefined) {
      clearInterval(this.#watchdogTimer);
      this.#watchdogTimer = undefined;
    }
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket) {
      socket.removeAllListeners();
      try {
        socket.close();
      } catch {
        // ignore already closed socket
      }
    }
  }

  async #bind(): Promise<void> {
    const socket = createSocket({
      type: "udp4",
      sendBufferSize: REMOTE_DESKTOP_UDP_SEND_BUFFER_BYTES,
      recvBufferSize: REMOTE_DESKTOP_UDP_RECV_BUFFER_BYTES,
    });
    const bindAddress = this.#options.bindAddress ?? "0.0.0.0";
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
      socket.bind(0, bindAddress);
    });

    try {
      socket.setSendBufferSize(REMOTE_DESKTOP_UDP_SEND_BUFFER_BYTES);
      socket.setRecvBufferSize(REMOTE_DESKTOP_UDP_RECV_BUFFER_BYTES);
    } catch {
      // Best-effort OS socket buffer tuning for multi-chunk 2.5K IDR bursts.
    }
    socket.unref();
    const addr = socket.address();
    this.#boundPort = typeof addr === "object" && addr !== null ? addr.port : 0;
    this.#candidates = discoverLocalUdpCandidates(this.#boundPort, {
      ...(this.#options.interfaces !== undefined ? { interfaces: this.#options.interfaces } : {}),
      ...(this.#options.includeLoopbackCandidates !== undefined
        ? { includeLoopback: this.#options.includeLoopbackCandidates }
        : {}),
    });

    socket.on("message", (msg, rinfo) => {
      this.#handleIncomingDatagram(msg, rinfo);
    });
    socket.on("error", (err) => {
      this.#options.log?.(`RemoteDesktop UDP socket error: ${err.message}`);
      this.#triggerFallback("socket_error");
    });

    this.#socket = socket;
    const pollInterval = Math.min(500, Math.max(25, Math.floor(this.#livenessTimeoutMs / 4)));
    this.#watchdogTimer = setInterval(() => {
      this.checkLiveness();
    }, pollInterval);
    this.#watchdogTimer.unref?.();
  }

  #handleIncomingDatagram(msg: Buffer, rinfo: RemoteInfo): void {
    if (this.#closed || !this.#socket) return;
    const minPingBytes =
      REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES +
      REMOTE_DESKTOP_UDP_NONCE_BYTES +
      16 +
      REMOTE_DESKTOP_UDP_TAG_BYTES;
    if (
      msg.length < minPingBytes ||
      msg.length > REMOTE_DESKTOP_UDP_MAX_DATAGRAM_BYTES ||
      !hasOrbuMagic(msg) ||
      msg[4] !== REMOTE_DESKTOP_UDP_KIND_PING ||
      msg[5] !== 0 ||
      msg[6] !== 0 ||
      msg[7] !== 0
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

    const verified = verifyHandshakePlaintext(plaintext, this.#token);
    if (!verified) {
      return;
    }

    const wasActive = this.#active;
    const peerChanged = !this.#peer || this.#peer.address !== rinfo.address || this.#peer.port !== rinfo.port;
    this.#peer = { address: rinfo.address, port: rinfo.port };
    this.#lastVerifiedAt = this.#now();
    this.#active = true;

    this.#sendPong(rinfo.address, rinfo.port, verified.clientSeq);

    if (!wasActive || peerChanged) {
      this.#options.onActivated?.({ address: rinfo.address, port: rinfo.port });
    }
  }

  #sendPong(address: string, port: number, clientSeq: number): void {
    if (this.#closed || !this.#socket) return;
    const header = Buffer.alloc(REMOTE_DESKTOP_UDP_HANDSHAKE_HEADER_BYTES);
    header.set(REMOTE_DESKTOP_UDP_MAGIC, 0);
    header[4] = REMOTE_DESKTOP_UDP_KIND_PONG;

    const nonce = randomBytes(REMOTE_DESKTOP_UDP_NONCE_BYTES);
    const tokenBytes = Buffer.from(this.#token, "utf8");
    const plaintext = Buffer.allocUnsafe(tokenBytes.length + 4);
    tokenBytes.copy(plaintext, 0);
    plaintext.writeUInt32BE(clientSeq >>> 0, tokenBytes.length);

    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(header);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const packet = Buffer.concat([header, nonce, encrypted, tag]);

    try {
      this.#socket.send(packet, port, address);
    } catch {
      // ignore transient send error on pong
    }
  }

  #triggerFallback(reason: "liveness_timeout" | "socket_error"): void {
    if (!this.#active || this.#closed) return;
    this.#active = false;
    this.#firstUdpFrameSeq = null;
    this.#lastUdpAckedSeq = -1;
    this.#options.onFallback?.(reason);
  }
}
