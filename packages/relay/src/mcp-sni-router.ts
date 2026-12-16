import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import type { WebSocket } from "ws";

export const MCP_FRAME_OPEN = 1;
export const MCP_FRAME_DATA = 2;
export const MCP_FRAME_END = 3;
export const MCP_FRAME_RESET = 4;

const FRAME_HEADER_BYTES = 9;
const MAX_CLIENT_HELLO_BYTES = 32 * 1024;
const CLIENT_HELLO_TIMEOUT_MS = 10_000;

const PROXY_V1_PREFIX = Buffer.from("PROXY ", "ascii");
const PROXY_V2_SIG = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "::ffff:127.0.0.1" ||
    normalized.startsWith("127.")
  );
}

export type ParsedProxyHeader =
  | { status: "incomplete" }
  | { status: "invalid"; reason: string }
  | { status: "ok"; clientIp?: string; rest: Buffer };

/**
 * Parses an optional HAProxy PROXY protocol v1 or v2 header prepended by a
 * trusted local L4 reverse proxy (e.g. Nginx `stream` with `proxy_protocol on;`).
 */
export function stripProxyProtocol(buffer: Buffer): ParsedProxyHeader {
  if (buffer.length === 0) return { status: "incomplete" };

  const v1CmpLen = Math.min(buffer.length, PROXY_V1_PREFIX.length);
  if (buffer.subarray(0, v1CmpLen).equals(PROXY_V1_PREFIX.subarray(0, v1CmpLen))) {
    if (buffer.length < PROXY_V1_PREFIX.length) return { status: "incomplete" };
    const maxScan = Math.min(buffer.length, 108);
    let crlf = -1;
    for (let i = PROXY_V1_PREFIX.length; i + 1 < maxScan; i++) {
      if (buffer[i] === 0x0d && buffer[i + 1] === 0x0a) {
        crlf = i;
        break;
      }
    }
    if (crlf === -1) {
      return buffer.length >= 108
        ? { status: "invalid", reason: "invalid_proxy_v1_header" }
        : { status: "incomplete" };
    }
    const line = buffer.subarray(0, crlf).toString("ascii");
    const parts = line.split(" ");
    const proto = parts[1];
    if (proto === "UNKNOWN") {
      return { status: "ok", rest: buffer.subarray(crlf + 2) };
    }
    if ((proto === "TCP4" || proto === "TCP6") && parts.length === 6 && parts[2]) {
      return { status: "ok", clientIp: parts[2], rest: buffer.subarray(crlf + 2) };
    }
    return { status: "invalid", reason: "malformed_proxy_v1_header" };
  }

  const v2CmpLen = Math.min(buffer.length, PROXY_V2_SIG.length);
  if (buffer.subarray(0, v2CmpLen).equals(PROXY_V2_SIG.subarray(0, v2CmpLen))) {
    if (buffer.length < 16) return { status: "incomplete" };
    const verCmd = buffer[12]!;
    if ((verCmd & 0xf0) !== 0x20) {
      return { status: "invalid", reason: "unsupported_proxy_v2_version" };
    }
    const famProto = buffer[13]!;
    const addrLen = buffer.readUInt16BE(14);
    if (addrLen > 512) {
      return { status: "invalid", reason: "proxy_v2_address_too_large" };
    }
    if (buffer.length < 16 + addrLen) return { status: "incomplete" };
    let clientIp: string | undefined;
    if ((verCmd & 0x0f) === 0x01) {
      const family = famProto & 0xf0;
      if (family === 0x10 && addrLen >= 12) {
        clientIp = `${buffer[16]!}.${buffer[17]!}.${buffer[18]!}.${buffer[19]!}`;
      } else if (family === 0x20 && addrLen >= 36) {
        const groups: string[] = [];
        for (let i = 0; i < 16; i += 2) {
          groups.push(buffer.readUInt16BE(16 + i).toString(16));
        }
        clientIp = groups.join(":");
      }
    }
    return {
      status: "ok",
      ...(clientIp ? { clientIp } : {}),
      rest: buffer.subarray(16 + addrLen),
    };
  }

  return { status: "ok", rest: buffer };
}

export type ParsedClientHello =
  | { status: "incomplete" }
  | { status: "invalid"; reason: string }
  | { status: "ok"; serverName: string; alpn: string[] };

/**
 * Pure L4 parser for TLS ClientHello (RFC 5246 / RFC 8446 / RFC 6066 / RFC 7301).
 * Reassembles handshake payloads split across multiple TLS 0x16 records (e.g.
 * post-quantum X25519MLKEM768 ClientHellos) without terminating or decrypting TLS.
 */
export function parseTlsClientHello(buffer: Buffer): ParsedClientHello {
  if (buffer.length < 5) return { status: "incomplete" };
  if (buffer[0] !== 0x16) return { status: "invalid", reason: "not_tls_handshake" };
  if (buffer[1] !== 0x03) return { status: "invalid", reason: "unsupported_tls_version" };

  const recordPayloads: Buffer[] = [];
  let assembledLen = 0;
  let expectedHandshakeTotal = -1;
  let recordPos = 0;

  while (expectedHandshakeTotal < 0 || assembledLen < expectedHandshakeTotal) {
    if (buffer.length < recordPos + 5) return { status: "incomplete" };
    if (buffer[recordPos] !== 0x16 || buffer[recordPos + 1] !== 0x03) {
      return { status: "invalid", reason: "invalid_tls_record_sequence" };
    }
    const recordLength = buffer.readUInt16BE(recordPos + 3);
    if (recordLength === 0 || recordLength > 16_384) {
      return { status: "invalid", reason: "invalid_record_length" };
    }
    if (assembledLen + recordLength > MAX_CLIENT_HELLO_BYTES) {
      return { status: "invalid", reason: "client_hello_too_large" };
    }
    if (buffer.length < recordPos + 5 + recordLength) {
      return { status: "incomplete" };
    }
    const slice = buffer.subarray(recordPos + 5, recordPos + 5 + recordLength);
    recordPayloads.push(slice);
    assembledLen += slice.length;
    recordPos += 5 + recordLength;

    if (expectedHandshakeTotal < 0 && assembledLen >= 4) {
      const head = recordPayloads.length === 1 ? recordPayloads[0]! : Buffer.concat(recordPayloads, assembledLen);
      if (head[0] !== 0x01) return { status: "invalid", reason: "not_client_hello" };
      const handshakeLength = (head[1]! << 16) | (head[2]! << 8) | head[3]!;
      if (handshakeLength < 38 || handshakeLength + 4 > MAX_CLIENT_HELLO_BYTES) {
        return { status: "invalid", reason: "invalid_handshake_length" };
      }
      expectedHandshakeTotal = 4 + handshakeLength;
    }
  }

  const handshakeBuf = recordPayloads.length === 1
    ? recordPayloads[0]!
    : Buffer.concat(recordPayloads, assembledLen);
  const helloEnd = expectedHandshakeTotal;
  let offset = 4;

  // ClientVersion (2) + Random (32)
  offset += 34;
  if (offset + 1 > helloEnd) return { status: "invalid", reason: "truncated_session_id" };
  const sessionIdLen = handshakeBuf[offset]!;
  offset += 1 + sessionIdLen;

  if (offset + 2 > helloEnd) return { status: "invalid", reason: "truncated_cipher_suites" };
  const cipherSuitesLen = handshakeBuf.readUInt16BE(offset);
  offset += 2 + cipherSuitesLen;

  if (offset + 1 > helloEnd) return { status: "invalid", reason: "truncated_compression" };
  const compressionLen = handshakeBuf[offset]!;
  offset += 1 + compressionLen;

  if (offset === helloEnd) {
    return { status: "invalid", reason: "missing_extensions" };
  }
  if (offset + 2 > helloEnd) return { status: "invalid", reason: "truncated_extensions_length" };
  const extensionsLen = handshakeBuf.readUInt16BE(offset);
  offset += 2;
  const extensionsEnd = Math.min(helloEnd, offset + extensionsLen);

  let serverName = "";
  const alpn: string[] = [];

  while (offset + 4 <= extensionsEnd) {
    const extType = handshakeBuf.readUInt16BE(offset);
    const extLen = handshakeBuf.readUInt16BE(offset + 2);
    offset += 4;
    if (offset + extLen > extensionsEnd) break;
    const extEnd = offset + extLen;

    if (extType === 0x0000 && extLen >= 2) {
      // server_name extension (RFC 6066)
      const listLen = handshakeBuf.readUInt16BE(offset);
      let sniPos = offset + 2;
      const listEnd = Math.min(extEnd, sniPos + listLen);
      while (sniPos + 3 <= listEnd) {
        const nameType = handshakeBuf[sniPos]!;
        const nameLen = handshakeBuf.readUInt16BE(sniPos + 1);
        sniPos += 3;
        if (sniPos + nameLen > listEnd) break;
        if (nameType === 0x00 && nameLen > 0) {
          serverName = handshakeBuf.subarray(sniPos, sniPos + nameLen).toString("ascii").toLowerCase();
          break;
        }
        sniPos += nameLen;
      }
    } else if (extType === 0x0010 && extLen >= 2) {
      // ALPN extension (RFC 7301)
      const listLen = handshakeBuf.readUInt16BE(offset);
      let alpnPos = offset + 2;
      const listEnd = Math.min(extEnd, alpnPos + listLen);
      while (alpnPos + 1 <= listEnd) {
        const protoLen = handshakeBuf[alpnPos]!;
        alpnPos += 1;
        if (alpnPos + protoLen > listEnd) break;
        if (protoLen > 0) {
          alpn.push(handshakeBuf.subarray(alpnPos, alpnPos + protoLen).toString("ascii"));
        }
        alpnPos += protoLen;
      }
    }

    offset = extEnd;
  }

  if (!serverName) return { status: "invalid", reason: "missing_sni" };
  return { status: "ok", serverName, alpn };
}

export function encodeTunnelFrame(type: number, streamId: number, payload?: Buffer): Buffer {
  const body = payload ?? Buffer.alloc(0);
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.length);
  frame[0] = type;
  frame.writeUInt32BE(streamId >>> 0, 1);
  frame.writeUInt32BE(body.length >>> 0, 5);
  if (body.length > 0) body.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

export interface DecodedTunnelFrame {
  type: number;
  streamId: number;
  payload: Buffer;
}

export function decodeTunnelFrame(raw: Buffer): DecodedTunnelFrame | null {
  if (raw.length < FRAME_HEADER_BYTES) return null;
  const type = raw[0]!;
  const streamId = raw.readUInt32BE(1);
  const length = raw.readUInt32BE(5);
  if (raw.length < FRAME_HEADER_BYTES + length) return null;
  return {
    type,
    streamId,
    payload: raw.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length),
  };
}

export interface ActiveMcpTunnel {
  readonly hostId: string;
  readonly socket: WebSocket;
  readonly hostnames: Set<string>;
  readonly streams: Map<number, Socket>;
  nextStreamId: number;
}

export interface McpSniRouterOptions {
  port?: number;
  host?: string;
  lookupTunnel(hostname: string): ActiveMcpTunnel | undefined;
  /** Maximum concurrent proxied TCP streams allowed per Host tunnel (default: 64). */
  maxStreamsPerTunnel?: number;
  /** WebSocket/TCP buffered high-water mark before applying backpressure (default: 4 MiB). */
  maxBufferedBytes?: number;
  /** Maximum new TCP connections per remote IP within rateWindowMs (default: 120; 0 disables). */
  maxConnectionsPerIp?: number;
  /** Sliding window in ms for per-IP connection rate limit (default: 10_000). */
  rateWindowMs?: number;
  /** Trust HAProxy PROXY protocol v1/v2 headers arriving from loopback reverse proxies (default: false). */
  trustProxyProtocol?: boolean;
  /** Optional hook invoked when a TLS SNI stream is routed to a Host tunnel. */
  onStreamOpen?: (tunnel: ActiveMcpTunnel, activeStreams: number) => void;
  /** Optional hook invoked when raw L4 TLS bytes are forwarded across a stream. */
  onStreamBytes?: (tunnel: ActiveMcpTunnel, direction: "upload" | "download", bytes: number) => void;
}

export interface McpSniRouter {
  readonly port: number;
  readonly host: string;
  readonly activeStreamCount: number;
  handleTunnelBinary(tunnel: ActiveMcpTunnel, data: Buffer): void;
  closeTunnelStreams(tunnel: ActiveMcpTunnel): void;
  close(): Promise<void>;
}

interface StreamEndState {
  clientEnded: boolean;
  hostEnded: boolean;
}

const DEFAULT_MAX_STREAMS_PER_TUNNEL = 64;
const DEFAULT_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 120;
const DEFAULT_RATE_WINDOW_MS = 10_000;
const BACKPRESSURE_POLL_MS = 50;
const BACKPRESSURE_MAX_STALL_MS = 15_000;

/**
 * Layer-4 TCP + TLS SNI passthrough server.
 * Peeks the plaintext SNI from the initial TLS ClientHello, locates the
 * target Host's reverse tunnel, and forwards raw TCP bytes bidirectionally
 * without ever terminating or inspecting TLS ciphertext.
 */
export async function createMcpSniRouter(options: McpSniRouterOptions): Promise<McpSniRouter> {
  const activeSockets = new Set<Socket>();
  const streamStates = new WeakMap<Socket, StreamEndState>();
  const maxStreamsPerTunnel = options.maxStreamsPerTunnel ?? DEFAULT_MAX_STREAMS_PER_TUNNEL;
  const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  const maxConnectionsPerIp = options.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP;
  const rateWindowMs = options.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
  const trustProxyProtocol = options.trustProxyProtocol === true;
  const ipHits = new Map<string, { count: number; resetAt: number }>();
  let totalActiveStreams = 0;

  const allowIpConnection = (remoteAddress: string | undefined): boolean => {
    // Never rate-limit bare loopback (`127.0.0.1` / `::1`): behind an unproxied
    // local Nginx stream forwarder, every global user shares `127.0.0.1`.
    if (maxConnectionsPerIp <= 0 || !remoteAddress || isLoopbackAddress(remoteAddress)) {
      return true;
    }
    const now = Date.now();
    if (ipHits.size > 4096) {
      for (const [ip, entry] of ipHits) {
        if (entry.resetAt <= now) ipHits.delete(ip);
      }
    }
    const existing = ipHits.get(remoteAddress);
    if (!existing || existing.resetAt <= now) {
      ipHits.set(remoteAddress, { count: 1, resetAt: now + rateWindowMs });
      return true;
    }
    existing.count += 1;
    return existing.count <= maxConnectionsPerIp;
  };

  const handleTunnelBinary = (tunnel: ActiveMcpTunnel, data: Buffer): void => {
    const frame = decodeTunnelFrame(data);
    if (!frame) return;
    const tcpSocket = tunnel.streams.get(frame.streamId);
    if (!tcpSocket) return;
    const state = streamStates.get(tcpSocket);

    if (frame.type === MCP_FRAME_DATA) {
      if (!tcpSocket.destroyed && tcpSocket.writable) {
        if (maxBufferedBytes > 0 && tcpSocket.writableLength + frame.payload.length > maxBufferedBytes) {
          // Slow/stalled downstream TCP reader exceeding high-water buffer: reset stream.
          tcpSocket.destroy(new Error("downstream_backpressure_exceeded"));
          return;
        }
        tcpSocket.write(frame.payload);
        if (frame.payload.length > 0) {
          options.onStreamBytes?.(tunnel, "download", frame.payload.length);
        }
      }
    } else if (frame.type === MCP_FRAME_END) {
      if (state) state.hostEnded = true;
      if (state?.clientEnded && tunnel.streams.delete(frame.streamId)) {
        totalActiveStreams = Math.max(0, totalActiveStreams - 1);
      }
      if (!tcpSocket.destroyed) tcpSocket.end();
    } else if (frame.type === MCP_FRAME_RESET) {
      if (state) state.hostEnded = true;
      if (tunnel.streams.delete(frame.streamId)) {
        totalActiveStreams = Math.max(0, totalActiveStreams - 1);
      }
      if (!tcpSocket.destroyed) tcpSocket.destroy();
    }
  };

  const closeTunnelStreams = (tunnel: ActiveMcpTunnel): void => {
    for (const [, tcpSocket] of tunnel.streams) {
      const state = streamStates.get(tcpSocket);
      if (state) state.hostEnded = true;
      if (!tcpSocket.destroyed) tcpSocket.destroy();
    }
    totalActiveStreams = Math.max(0, totalActiveStreams - tunnel.streams.size);
    tunnel.streams.clear();
  };

  const tcpServer: TcpServer = createTcpServer((tcpSocket) => {
    const fromTrustedLoopback = isLoopbackAddress(tcpSocket.remoteAddress);
    if (!fromTrustedLoopback && !allowIpConnection(tcpSocket.remoteAddress)) {
      tcpSocket.destroy();
      return;
    }
    activeSockets.add(tcpSocket);
    const endState: StreamEndState = { clientEnded: false, hostEnded: false };
    streamStates.set(tcpSocket, endState);
    tcpSocket.setNoDelay(true);

    let routedTunnel: ActiveMcpTunnel | undefined;
    let streamId = 0;
    const expectProxyProtocol = trustProxyProtocol && fromTrustedLoopback;
    let proxyRateChecked = !expectProxyProtocol;
    const chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let backpressureTimer: ReturnType<typeof setInterval> | undefined;
    let backpressureSince = 0;

    const helloTimer = setTimeout(() => {
      if (!routedTunnel && !tcpSocket.destroyed) tcpSocket.destroy();
    }, CLIENT_HELLO_TIMEOUT_MS);
    helloTimer.unref?.();

    const clearBackpressure = (): void => {
      if (backpressureTimer) {
        clearInterval(backpressureTimer);
        backpressureTimer = undefined;
      }
      backpressureSince = 0;
    };

    const sendFrame = (type: number, payload?: Buffer): void => {
      if (!routedTunnel || routedTunnel.socket.readyState !== 1) return;
      routedTunnel.socket.send(encodeTunnelFrame(type, streamId, payload), { binary: true });
      if (
        type === MCP_FRAME_DATA &&
        maxBufferedBytes > 0 &&
        routedTunnel.socket.bufferedAmount > maxBufferedBytes &&
        !tcpSocket.isPaused() &&
        !tcpSocket.destroyed
      ) {
        tcpSocket.pause();
        backpressureSince = Date.now();
        if (!backpressureTimer) {
          backpressureTimer = setInterval(() => {
            if (!routedTunnel || tcpSocket.destroyed) {
              clearBackpressure();
              return;
            }
            if (routedTunnel.socket.readyState !== 1) {
              clearBackpressure();
              tcpSocket.destroy();
              return;
            }
            if (routedTunnel.socket.bufferedAmount <= Math.floor(maxBufferedBytes / 2)) {
              clearBackpressure();
              tcpSocket.resume();
            } else if (Date.now() - backpressureSince > BACKPRESSURE_MAX_STALL_MS) {
              clearBackpressure();
              tcpSocket.destroy(new Error("upstream_backpressure_stall"));
            }
          }, BACKPRESSURE_POLL_MS);
          backpressureTimer.unref?.();
        }
      }
    };

    const cleanup = (forceReset: boolean): void => {
      clearTimeout(helloTimer);
      clearBackpressure();
      activeSockets.delete(tcpSocket);
      if (routedTunnel) {
        const hadStream = routedTunnel.streams.delete(streamId);
        if (hadStream) totalActiveStreams = Math.max(0, totalActiveStreams - 1);
        const cleanlyClosedBothSides = endState.clientEnded && endState.hostEnded;
        if (hadStream && (forceReset || !cleanlyClosedBothSides)) {
          sendFrame(MCP_FRAME_RESET);
        }
        routedTunnel = undefined;
      }
    };

    tcpSocket.on("data", (chunk: Buffer) => {
      if (routedTunnel) {
        sendFrame(MCP_FRAME_DATA, chunk);
        if (chunk.length > 0) {
          options.onStreamBytes?.(routedTunnel, "upload", chunk.length);
        }
        return;
      }

      bufferedBytes += chunk.length;
      if (bufferedBytes > MAX_CLIENT_HELLO_BYTES + 536) {
        cleanup(false);
        tcpSocket.destroy();
        return;
      }
      chunks.push(chunk);
      const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);

      let tlsBytes = combined;
      if (expectProxyProtocol) {
        const proxyParsed = stripProxyProtocol(combined);
        if (proxyParsed.status === "incomplete") return;
        if (proxyParsed.status === "invalid") {
          tcpSocket.destroy();
          return;
        }
        if (!proxyRateChecked) {
          proxyRateChecked = true;
          if (proxyParsed.clientIp && !allowIpConnection(proxyParsed.clientIp)) {
            tcpSocket.destroy();
            return;
          }
        }
        tlsBytes = proxyParsed.rest;
      }

      const parsed = parseTlsClientHello(tlsBytes);
      if (parsed.status === "incomplete") return;

      clearTimeout(helloTimer);
      if (parsed.status === "invalid") {
        tcpSocket.destroy();
        return;
      }

      const tunnel = options.lookupTunnel(parsed.serverName);
      if (!tunnel || tunnel.socket.readyState !== 1) {
        tcpSocket.destroy();
        return;
      }
      if (tunnel.streams.size >= maxStreamsPerTunnel) {
        tcpSocket.destroy();
        return;
      }

      routedTunnel = tunnel;
      streamId = tunnel.nextStreamId = ((tunnel.nextStreamId + 1) & 0x7fffffff) || 1;
      tunnel.streams.set(streamId, tcpSocket);
      totalActiveStreams += 1;
      options.onStreamOpen?.(tunnel, totalActiveStreams);

      const meta = Buffer.from(JSON.stringify({ sni: parsed.serverName, alpn: parsed.alpn }), "utf8");
      sendFrame(MCP_FRAME_OPEN, meta);
      // Forward the exact raw TLS record bytes untouched (after stripping any local PROXY header)
      // so TLS 1.3 handshake completes directly between Google Cloud / ACME CA and the user's Host.
      sendFrame(MCP_FRAME_DATA, tlsBytes);
      if (tlsBytes.length > 0) {
        options.onStreamBytes?.(tunnel, "upload", tlsBytes.length);
      }
      chunks.length = 0;
    });

    tcpSocket.on("end", () => {
      endState.clientEnded = true;
      if (routedTunnel && routedTunnel.streams.has(streamId)) {
        sendFrame(MCP_FRAME_END);
        if (endState.hostEnded && routedTunnel.streams.delete(streamId)) {
          totalActiveStreams = Math.max(0, totalActiveStreams - 1);
        }
      }
    });

    tcpSocket.on("error", () => {
      cleanup(true);
    });

    tcpSocket.on("close", (hadError) => {
      cleanup(hadError);
    });
  });

  await new Promise<void>((resolve, reject) => {
    tcpServer.once("error", reject);
    tcpServer.listen(options.port ?? 0, options.host ?? "0.0.0.0", () => {
      tcpServer.off("error", reject);
      resolve();
    });
  });

  const addr = tcpServer.address() as AddressInfo;
  return {
    port: addr.port,
    host: addr.address,
    get activeStreamCount(): number {
      return totalActiveStreams;
    },
    handleTunnelBinary,
    closeTunnelStreams,
    async close(): Promise<void> {
      for (const socket of activeSockets) {
        if (!socket.destroyed) socket.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve, reject) => {
        tcpServer.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
