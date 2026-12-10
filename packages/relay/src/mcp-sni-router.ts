import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import type { WebSocket } from "ws";

export const MCP_FRAME_OPEN = 1;
export const MCP_FRAME_DATA = 2;
export const MCP_FRAME_END = 3;
export const MCP_FRAME_RESET = 4;

const FRAME_HEADER_BYTES = 9;
const MAX_CLIENT_HELLO_BYTES = 16 * 1024;
const CLIENT_HELLO_TIMEOUT_MS = 10_000;

export type ParsedClientHello =
  | { status: "incomplete" }
  | { status: "invalid"; reason: string }
  | { status: "ok"; serverName: string; alpn: string[] };

/**
 * Pure L4 parser for TLS ClientHello (RFC 5246 / RFC 8446 / RFC 6066 / RFC 7301).
 * Reads only plaintext SNI and ALPN from the initial handshake record without
 * terminating or decrypting TLS.
 */
export function parseTlsClientHello(buffer: Buffer): ParsedClientHello {
  if (buffer.length < 5) return { status: "incomplete" };
  // Record type 0x16 = Handshake
  if (buffer[0] !== 0x16) return { status: "invalid", reason: "not_tls_handshake" };
  const recordMajor = buffer[1]!;
  if (recordMajor !== 0x03) return { status: "invalid", reason: "unsupported_tls_version" };
  const recordLength = buffer.readUInt16BE(3);
  if (recordLength < 4 || recordLength > MAX_CLIENT_HELLO_BYTES) {
    return { status: "invalid", reason: "invalid_record_length" };
  }
  if (buffer.length < 5 + recordLength) return { status: "incomplete" };

  let offset = 5;
  const recordEnd = 5 + recordLength;
  // Handshake type 0x01 = ClientHello
  if (buffer[offset] !== 0x01) return { status: "invalid", reason: "not_client_hello" };
  const handshakeLength = (buffer[offset + 1]! << 16) | (buffer[offset + 2]! << 8) | buffer[offset + 3]!;
  offset += 4;
  if (offset + handshakeLength > recordEnd) {
    // ClientHello split across multiple TLS records; wait for more if needed.
    return buffer.length < 5 + 4 + handshakeLength ? { status: "incomplete" } : { status: "invalid", reason: "truncated_client_hello" };
  }
  const helloEnd = offset + handshakeLength;

  // ClientVersion (2) + Random (32)
  offset += 34;
  if (offset + 1 > helloEnd) return { status: "invalid", reason: "truncated_session_id" };
  const sessionIdLen = buffer[offset]!;
  offset += 1 + sessionIdLen;

  if (offset + 2 > helloEnd) return { status: "invalid", reason: "truncated_cipher_suites" };
  const cipherSuitesLen = buffer.readUInt16BE(offset);
  offset += 2 + cipherSuitesLen;

  if (offset + 1 > helloEnd) return { status: "invalid", reason: "truncated_compression" };
  const compressionLen = buffer[offset]!;
  offset += 1 + compressionLen;

  if (offset === helloEnd) {
    return { status: "invalid", reason: "missing_extensions" };
  }
  if (offset + 2 > helloEnd) return { status: "invalid", reason: "truncated_extensions_length" };
  const extensionsLen = buffer.readUInt16BE(offset);
  offset += 2;
  const extensionsEnd = Math.min(helloEnd, offset + extensionsLen);

  let serverName = "";
  const alpn: string[] = [];

  while (offset + 4 <= extensionsEnd) {
    const extType = buffer.readUInt16BE(offset);
    const extLen = buffer.readUInt16BE(offset + 2);
    offset += 4;
    if (offset + extLen > extensionsEnd) break;
    const extEnd = offset + extLen;

    if (extType === 0x0000 && extLen >= 2) {
      // server_name extension (RFC 6066)
      const listLen = buffer.readUInt16BE(offset);
      let sniPos = offset + 2;
      const listEnd = Math.min(extEnd, sniPos + listLen);
      while (sniPos + 3 <= listEnd) {
        const nameType = buffer[sniPos]!;
        const nameLen = buffer.readUInt16BE(sniPos + 1);
        sniPos += 3;
        if (sniPos + nameLen > listEnd) break;
        if (nameType === 0x00 && nameLen > 0) {
          serverName = buffer.subarray(sniPos, sniPos + nameLen).toString("ascii").toLowerCase();
          break;
        }
        sniPos += nameLen;
      }
    } else if (extType === 0x0010 && extLen >= 2) {
      // ALPN extension (RFC 7301)
      const listLen = buffer.readUInt16BE(offset);
      let alpnPos = offset + 2;
      const listEnd = Math.min(extEnd, alpnPos + listLen);
      while (alpnPos + 1 <= listEnd) {
        const protoLen = buffer[alpnPos]!;
        alpnPos += 1;
        if (alpnPos + protoLen > listEnd) break;
        if (protoLen > 0) {
          alpn.push(buffer.subarray(alpnPos, alpnPos + protoLen).toString("ascii"));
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
  /** WebSocket bufferedAmount high-water mark before pausing TCP reads (default: 4 MiB). */
  maxBufferedBytes?: number;
  /** Maximum new TCP connections per remote IP within rateWindowMs (default: 120; 0 disables). */
  maxConnectionsPerIp?: number;
  /** Sliding window in ms for per-IP connection rate limit (default: 10_000). */
  rateWindowMs?: number;
}

export interface McpSniRouter {
  readonly port: number;
  readonly host: string;
  handleTunnelBinary(tunnel: ActiveMcpTunnel, data: Buffer): void;
  closeTunnelStreams(tunnel: ActiveMcpTunnel): void;
  close(): Promise<void>;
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
  const maxStreamsPerTunnel = options.maxStreamsPerTunnel ?? DEFAULT_MAX_STREAMS_PER_TUNNEL;
  const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  const maxConnectionsPerIp = options.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP;
  const rateWindowMs = options.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
  const ipHits = new Map<string, { count: number; resetAt: number }>();

  const allowIpConnection = (remoteAddress: string | undefined): boolean => {
    if (maxConnectionsPerIp <= 0 || !remoteAddress) return true;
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

    if (frame.type === MCP_FRAME_DATA) {
      if (!tcpSocket.destroyed && tcpSocket.writable) {
        tcpSocket.write(frame.payload);
      }
    } else if (frame.type === MCP_FRAME_END) {
      tunnel.streams.delete(frame.streamId);
      if (!tcpSocket.destroyed) tcpSocket.end();
    } else if (frame.type === MCP_FRAME_RESET) {
      tunnel.streams.delete(frame.streamId);
      if (!tcpSocket.destroyed) tcpSocket.destroy();
    }
  };

  const closeTunnelStreams = (tunnel: ActiveMcpTunnel): void => {
    for (const [, tcpSocket] of tunnel.streams) {
      if (!tcpSocket.destroyed) tcpSocket.destroy();
    }
    tunnel.streams.clear();
  };

  const tcpServer: TcpServer = createTcpServer((tcpSocket) => {
    if (!allowIpConnection(tcpSocket.remoteAddress)) {
      tcpSocket.destroy();
      return;
    }
    activeSockets.add(tcpSocket);
    tcpSocket.setNoDelay(true);
    let routedTunnel: ActiveMcpTunnel | undefined;
    let streamId = 0;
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
              tcpSocket.destroy();
            }
          }, BACKPRESSURE_POLL_MS);
          backpressureTimer.unref?.();
        }
      }
    };

    const cleanup = (notifyReset: boolean): void => {
      clearTimeout(helloTimer);
      clearBackpressure();
      activeSockets.delete(tcpSocket);
      if (routedTunnel) {
        const hadStream = routedTunnel.streams.delete(streamId);
        if (hadStream && notifyReset) {
          sendFrame(MCP_FRAME_RESET);
        }
        routedTunnel = undefined;
      }
    };

    tcpSocket.on("data", (chunk: Buffer) => {
      if (routedTunnel) {
        sendFrame(MCP_FRAME_DATA, chunk);
        return;
      }

      bufferedBytes += chunk.length;
      if (bufferedBytes > MAX_CLIENT_HELLO_BYTES) {
        cleanup(false);
        tcpSocket.destroy();
        return;
      }
      chunks.push(chunk);
      const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);
      const parsed = parseTlsClientHello(combined);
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

      const meta = Buffer.from(JSON.stringify({ sni: parsed.serverName, alpn: parsed.alpn }), "utf8");
      sendFrame(MCP_FRAME_OPEN, meta);
      // Forward the exact raw ClientHello bytes untouched so TLS 1.3 handshake
      // completes directly between Google Cloud (or ACME CA) and the user's Host.
      sendFrame(MCP_FRAME_DATA, combined);
      chunks.length = 0;
    });

    tcpSocket.on("end", () => {
      if (routedTunnel && routedTunnel.streams.has(streamId)) {
        sendFrame(MCP_FRAME_END);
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
