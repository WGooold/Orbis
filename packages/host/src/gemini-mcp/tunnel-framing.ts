import { Duplex } from "node:stream";

export const MCP_FRAME_OPEN = 1;
export const MCP_FRAME_DATA = 2;
export const MCP_FRAME_END = 3;
export const MCP_FRAME_RESET = 4;

const FRAME_HEADER_BYTES = 9;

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

/**
 * Virtual TCP-like Duplex stream backed by a multiplexed Relay binary tunnel.
 * Fed directly into `tls.Server.emit("connection", socket)` so TLS 1.3
 * handshake and HTTP/MCP decryption happen strictly inside the local Host.
 */
export class VirtualTunnelSocket extends Duplex {
  readonly streamId: number;
  readonly remoteAddress = "127.0.0.1";
  readonly remotePort = 0;
  readonly localAddress = "127.0.0.1";
  readonly localPort = 443;

  private readonly onSend: (type: number, payload?: Buffer) => void;
  private remoteEnded = false;

  constructor(streamId: number, onSend: (type: number, payload?: Buffer) => void) {
    super();
    this.streamId = streamId;
    this.onSend = onSend;
  }

  // Compatibility stubs expected by Node's tls.TLSSocket / http.Server
  setNoDelay(): this { return this; }
  setKeepAlive(): this { return this; }
  setTimeout(_ms: number, _cb?: () => void): this { return this; }
  ref(): this { return this; }
  unref(): this { return this; }

  pushRemoteData(chunk: Buffer): void {
    if (this.destroyed || this.remoteEnded) return;
    this.push(chunk);
  }

  pushRemoteEnd(): void {
    if (this.destroyed || this.remoteEnded) return;
    this.remoteEnded = true;
    this.push(null);
  }

  pushRemoteReset(): void {
    if (this.destroyed) return;
    this.remoteEnded = true;
    this.destroy();
  }

  override _read(_size: number): void {
    // Push-driven from Relay WebSocket binary frames.
  }

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    try {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      if (buf.length > 0) this.onSend(MCP_FRAME_DATA, buf);
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    try {
      this.onSend(MCP_FRAME_END);
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    try {
      if (!this.remoteEnded) this.onSend(MCP_FRAME_RESET);
    } catch {
      // Ignore send failure during teardown.
    }
    callback(error);
  }
}
