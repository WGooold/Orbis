import { Duplex } from "node:stream";

export const MCP_FRAME_OPEN = 1;
export const MCP_FRAME_DATA = 2;
export const MCP_FRAME_END = 3;
export const MCP_FRAME_RESET = 4;

const FRAME_HEADER_BYTES = 9;
const DEFAULT_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const DRAIN_POLL_MS = 25;
const MAX_DRAIN_WAIT_MS = 15_000;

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

export interface VirtualTunnelSocketOptions {
  getBufferedBytes?: () => number;
  isTunnelOpen?: () => boolean;
  highWaterBytes?: number;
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
  private readonly getBufferedBytes: (() => number) | undefined;
  private readonly isTunnelOpen: (() => boolean) | undefined;
  private readonly highWaterBytes: number;
  private remoteEnded = false;
  private drainTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    streamId: number,
    onSend: (type: number, payload?: Buffer) => void,
    options?: VirtualTunnelSocketOptions,
  ) {
    super();
    this.streamId = streamId;
    this.onSend = onSend;
    this.getBufferedBytes = options?.getBufferedBytes;
    this.isTunnelOpen = options?.isTunnelOpen;
    this.highWaterBytes = options?.highWaterBytes ?? DEFAULT_HIGH_WATER_BYTES;
  }

  // Compatibility stubs expected by Node's tls.TLSSocket / http.Server
  setNoDelay(): this { return this; }
  setKeepAlive(): this { return this; }
  setTimeout(): this { return this; }
  ref(): this { return this; }
  unref(): this { return this; }

  private clearDrainTimer(): void {
    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = undefined;
    }
  }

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

  override _read(): void {
    // Push-driven from Relay WebSocket binary frames.
  }

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    try {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      if (buf.length > 0) this.onSend(MCP_FRAME_DATA, buf);
      if (
        this.getBufferedBytes &&
        this.highWaterBytes > 0 &&
        this.getBufferedBytes() > this.highWaterBytes
      ) {
        const startedAt = Date.now();
        const lowWater = Math.floor(this.highWaterBytes / 2);
        this.clearDrainTimer();
        this.drainTimer = setInterval(() => {
          if (this.destroyed || (this.isTunnelOpen && !this.isTunnelOpen())) {
            this.clearDrainTimer();
            callback(new Error("tunnel_closed_during_backpressure"));
            return;
          }
          if ((this.getBufferedBytes?.() ?? 0) <= lowWater) {
            this.clearDrainTimer();
            callback();
            return;
          }
          if (Date.now() - startedAt > MAX_DRAIN_WAIT_MS) {
            this.clearDrainTimer();
            callback(new Error("tunnel_write_backpressure_timeout"));
          }
        }, DRAIN_POLL_MS);
        this.drainTimer.unref?.();
        return;
      }
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    try {
      this.clearDrainTimer();
      this.onSend(MCP_FRAME_END);
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.clearDrainTimer();
    try {
      if (!this.remoteEnded) this.onSend(MCP_FRAME_RESET);
    } catch {
      // Ignore send failure during teardown.
    }
    callback(error);
  }
}
