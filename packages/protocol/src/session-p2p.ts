import { z } from "zod";
import {
  REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES,
  REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES,
  RemoteDesktopNatKindSchema,
  RemoteDesktopUdpCandidateSchema,
} from "./remote-desktop.js";

/**
 * ADR-0122 capability token advertising foreground P2P session transport
 * (`ORBU` AES-256-GCM `kind=8` + standard 24-byte `ikcp` reliable stream).
 */
export const HOST_FEATURE_SESSION_P2P = "host.p2p.v1";

/** Prefix for `sessionId` values identifying P2P session transport instances. */
export const SESSION_P2P_ID_PREFIX = "orbis-p2p:";

/** Maximum serialized `v2.frame` JSON byte length carried inside the KCP stream. */
export const SESSION_P2P_MAX_FRAME_BYTES = 4 * 1024 * 1024;

// ── Control-plane signaling messages (carried exclusively inside authenticated E2EE `ctl`) ──

export const HostP2pOpenRequestSchema = z.strictObject({
  type: z.literal("host.p2p.open"),
  requestId: z.string().min(1).max(128),
  sessionId: z.string().min(16).max(128).refine((v) => v.startsWith(SESSION_P2P_ID_PREFIX), {
    message: "sessionId must start with orbis-p2p:",
  }),
  candidates: z.array(RemoteDesktopUdpCandidateSchema).max(16),
  natKind: RemoteDesktopNatKindSchema.optional(),
  portDelta: z.number().int().min(-64).max(64).optional(),
  maxUdpDatagramBytes: z
    .number()
    .int()
    .min(REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES)
    .max(REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES)
    .optional(),
});
export type HostP2pOpenRequest = z.infer<typeof HostP2pOpenRequestSchema>;

export const HostP2pOfferMessageSchema = z.strictObject({
  type: z.literal("host.p2p.offer"),
  requestId: z.string().min(1).max(128).optional(),
  sessionId: z.string().min(16).max(128).refine((v) => v.startsWith(SESSION_P2P_ID_PREFIX), {
    message: "sessionId must start with orbis-p2p:",
  }),
  /** Non-zero 32-bit unsigned KCP conversation identifier (`1..0xffffffff`). */
  conv: z.number().int().min(1).max(0xffff_ffff),
  /** 32-byte random per-session AES-256-GCM key encoded in base64url (no padding). */
  sessionKey: z.string().min(42).max(64).regex(/^[A-Za-z0-9_-]+$/),
  /** Per-session authentication token verified during `ORBU` PING/PONG punching. */
  token: z.string().min(16).max(64).regex(/^[A-Za-z0-9_-]+$/),
  candidates: z.array(RemoteDesktopUdpCandidateSchema).max(16),
  natKind: RemoteDesktopNatKindSchema.optional(),
  portDelta: z.number().int().min(-64).max(64).optional(),
  maxUdpDatagramBytes: z
    .number()
    .int()
    .min(REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES)
    .max(REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES)
    .optional(),
});
export type HostP2pOfferMessage = z.infer<typeof HostP2pOfferMessageSchema>;

export const HostP2pCandidatesMessageSchema = z.strictObject({
  type: z.literal("host.p2p.candidates"),
  sessionId: z.string().min(16).max(128).refine((v) => v.startsWith(SESSION_P2P_ID_PREFIX), {
    message: "sessionId must start with orbis-p2p:",
  }),
  candidates: z.array(RemoteDesktopUdpCandidateSchema).max(16),
  natKind: RemoteDesktopNatKindSchema.optional(),
  portDelta: z.number().int().min(-64).max(64).optional(),
  maxUdpDatagramBytes: z
    .number()
    .int()
    .min(REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES)
    .max(REMOTE_DESKTOP_UDP_MAX_EXTENDED_DATAGRAM_BYTES)
    .optional(),
});
export type HostP2pCandidatesMessage = z.infer<typeof HostP2pCandidatesMessageSchema>;

export const SessionP2pCloseReasonSchema = z.enum([
  "background",
  "lan_ready",
  "disconnect",
  "replaced",
  "timeout",
]);
export type SessionP2pCloseReason = z.infer<typeof SessionP2pCloseReasonSchema>;

export const HostP2pCloseMessageSchema = z.strictObject({
  type: z.literal("host.p2p.close"),
  sessionId: z.string().min(16).max(128).refine((v) => v.startsWith(SESSION_P2P_ID_PREFIX), {
    message: "sessionId must start with orbis-p2p:",
  }),
  reason: SessionP2pCloseReasonSchema.optional(),
});
export type HostP2pCloseMessage = z.infer<typeof HostP2pCloseMessageSchema>;

// ── Standard 24-Byte `ikcp` Stream Engine (TS / Kotlin / Swift byte-compatible) ──

export const KCP_HEADER_BYTES = 24;
/**
 * Maximum compound KCP plaintext inside a single `1200 B` `ORBU` `kind=8` datagram:
 * `1200 B - (8 B ORBU header + 12 B GCM nonce + 16 B GCM tag) = 1164 B`.
 */
export const KCP_DEFAULT_MTU = 1164;
/** Maximum KCP MTU after RFC 8899 DPLPMTUD verifies `1452 B` IPv6 (`1452 - 36 = 1416 B`). */
export const KCP_IPV6_MAX_MTU = 1416;
/** Maximum KCP MTU after RFC 8899 DPLPMTUD verifies `1472 B` IPv4 (`1472 - 36 = 1436 B`). */
export const KCP_MAX_MTU = 1436;
export const KCP_DEFAULT_MSS = KCP_DEFAULT_MTU - KCP_HEADER_BYTES; // 1140 bytes
export const KCP_CMD_PUSH = 81;
export const KCP_CMD_ACK = 82;
export const KCP_CMD_WASK = 83;
export const KCP_CMD_WINS = 84;

export const KCP_DEFAULT_SND_WND = 256;
export const KCP_DEFAULT_RCV_WND = 256;
export const KCP_DEFAULT_INTERVAL_MS = 10;
export const KCP_MIN_RTO_NODELAY_MS = 30;
export const KCP_INITIAL_RTO_MS = 120;
export const KCP_MAX_RTO_MS = 2_000;
export const KCP_DEFAULT_FAST_RESEND = 2;
export const KCP_FASTACK_LIMIT = 5;
export const KCP_DEFAULT_DEAD_LINK = 20;

const KCP_ASK_SEND = 1;
const KCP_ASK_TELL = 2;
const KCP_PROBE_INIT_MS = 7_000;
const KCP_PROBE_LIMIT_MS = 120_000;
const KCP_THRESH_INIT = 16;
const KCP_THRESH_MIN = 8;
const KCP_CWND_FLOOR = 12;

export interface KcpSessionOptions {
  conv: number;
  mtu?: number;
  sndWnd?: number;
  rcvWnd?: number;
  intervalMs?: number;
  fastResend?: number;
  deadLink?: number;
  /** Disable congestion window (`nc=1`); defaults to `false` (`nc=0`, AIMD enabled per ADR-0122). */
  noCongestionControl?: boolean;
  onOutput: (compoundPacket: Uint8Array) => void;
}

interface KcpSegment {
  sn: number;
  ts: number;
  rto: number;
  resendts: number;
  fastack: number;
  xmit: number;
  data: Uint8Array;
}

function timeDiff32(later: number, earlier: number): number {
  return ((later >>> 0) - (earlier >>> 0)) | 0;
}

/**
 * Pure Sans-I/O implementation of the standard 24-byte `skywind3000/kcp` reliable stream protocol
 * (`stream = true`, `nodelay = 1`, `nc = 0` AIMD congestion control, segment coalescing, and exact
 * $O(1)$ `pendingBytes` accounting for `OutboundChannelMux` `64 KiB` low-water backpressure).
 */
export class KcpSession {
  readonly conv: number;
  #mtu: number;
  #mss: number;
  readonly sndWnd: number;
  readonly rcvWnd: number;
  readonly intervalMs: number;
  readonly fastResend: number;
  readonly deadLink: number;
  readonly noCongestionControl: boolean;

  readonly #onOutput: (compoundPacket: Uint8Array) => void;
  readonly #sndQueue: Uint8Array[] = [];
  readonly #sndBuf: KcpSegment[] = [];
  readonly #rcvBuf: Array<{ sn: number; data: Uint8Array }> = [];
  readonly #rcvQueue: Uint8Array[] = [];
  readonly #ackList: Array<{ sn: number; ts: number }> = [];
  readonly #outBuf: Buffer;

  #sndUna = 0;
  #sndNxt = 0;
  #rcvNxt = 0;
  #ssthresh = KCP_THRESH_INIT;
  #rxRttval = 0;
  #rxSrtt = 0;
  #rxRto = KCP_INITIAL_RTO_MS;
  #cwnd = 1;
  #incr = 0;
  #rmtWnd = KCP_DEFAULT_RCV_WND;
  #probe = 0;
  #tsProbe = 0;
  #probeWait = 0;
  #pendingBytes = 0;
  #fullMssAckedBytes = 0;
  #readableBytes = 0;
  #dead = false;
  #retransmitCount = 0;

  constructor(options: KcpSessionOptions) {
    const conv = options.conv >>> 0;
    if (conv === 0) {
      throw new Error("KCP conv must be a non-zero uint32");
    }
    const mtu = options.mtu ?? KCP_DEFAULT_MTU;
    if (mtu < KCP_HEADER_BYTES + 64 || mtu > KCP_MAX_MTU) {
      throw new Error(`Invalid KCP MTU: ${mtu}`);
    }
    this.conv = conv;
    this.#mtu = mtu;
    this.#mss = mtu - KCP_HEADER_BYTES;
    this.sndWnd = Math.max(8, options.sndWnd ?? KCP_DEFAULT_SND_WND);
    this.rcvWnd = Math.max(16, options.rcvWnd ?? KCP_DEFAULT_RCV_WND);
    this.intervalMs = Math.max(5, options.intervalMs ?? KCP_DEFAULT_INTERVAL_MS);
    this.fastResend = Math.max(0, options.fastResend ?? KCP_DEFAULT_FAST_RESEND);
    this.deadLink = Math.max(3, options.deadLink ?? KCP_DEFAULT_DEAD_LINK);
    this.noCongestionControl = options.noCongestionControl ?? false;
    this.#ssthresh = Math.max(KCP_THRESH_INIT, Math.floor(this.sndWnd / 2));
    this.#cwnd = Math.min(32, this.sndWnd);
    this.#incr = this.#cwnd * this.#mss;
    this.#onOutput = options.onOutput;
    this.#outBuf = Buffer.allocUnsafe(KCP_MAX_MTU);
  }

  get mtu(): number {
    return this.#mtu;
  }

  get mss(): number {
    return this.#mss;
  }

  /**
   * Dynamically adjusts KCP coalescing/segmentation MTU (`1164..1436 B`) after RFC 8899 DPLPMTUD
   * verification or automatic step-down on blackhole detection without dropping in-flight segments.
   */
  setMtu(nextMtu: number): void {
    const clamped = Math.trunc(nextMtu);
    if (clamped < KCP_HEADER_BYTES + 64 || clamped > KCP_MAX_MTU) {
      throw new Error(`Invalid KCP MTU: ${nextMtu}`);
    }
    if (clamped === this.#mtu) return;
    const nextMss = clamped - KCP_HEADER_BYTES;
    if (nextMss < this.#mss && this.#sndQueue.length > 0) {
      const resliced: Uint8Array[] = [];
      for (const chunk of this.#sndQueue) {
        if (chunk.byteLength <= nextMss) {
          resliced.push(chunk);
        } else {
          let offset = 0;
          while (offset < chunk.byteLength) {
            const size = Math.min(nextMss, chunk.byteLength - offset);
            const slice = new Uint8Array(size);
            slice.set(chunk.subarray(offset, offset + size), 0);
            resliced.push(slice);
            offset += size;
          }
        }
      }
      this.#sndQueue.length = 0;
      for (const s of resliced) this.#sndQueue.push(s);
    }
    this.#mtu = clamped;
    this.#mss = nextMss;
    this.#incr = this.#cwnd * this.#mss;
  }

  /**
   * Returns `true` if `sndBuf` already contains an assigned-`sn` in-flight segment larger than the
   * current `mss` (which cannot be split in-place after an MTU shrink without shifting KCP sequence numbers).
   */
  get hasOversizedInFlightSegments(): boolean {
    return this.#sndBuf.some((seg) => seg.data.byteLength > this.#mss);
  }

  /** Unacknowledged + unsent payload bytes currently buffered in KCP (`PathSink.backlog()`). */
  get pendingBytes(): number {
    return this.#pendingBytes;
  }

  /** Oldest unacknowledged segment sequence number (`snd_una`) for head-of-line forward-progress checks. */
  get sndUna(): number {
    return this.#sndUna;
  }

  /** Cumulative payload bytes acknowledged specifically from full-MSS (`>= this.mss`) segments. */
  get fullMssAckedBytes(): number {
    return this.#fullMssAckedBytes;
  }

  /** Unsent + unacknowledged segment count (`ikcp_waitsnd`). */
  get waitSnd(): number {
    return this.#sndQueue.length + this.#sndBuf.length;
  }

  /** Contiguous ordered stream bytes ready to be consumed via `recv()`. */
  get readableBytes(): number {
    return this.#readableBytes;
  }

  /** Smoothed RTT estimate in milliseconds (`0` before first ACK sample). */
  get srttMs(): number {
    return this.#rxSrtt;
  }

  /** Current RTO in milliseconds. */
  get rtoMs(): number {
    return this.#rxRto;
  }

  /** Current congestion window in segments. */
  get cwnd(): number {
    return this.#cwnd;
  }

  /** Total segment retransmissions observed over this session's lifetime. */
  get retransmitCount(): number {
    return this.#retransmitCount;
  }

  /** `true` once any in-flight segment reaches `deadLink` retransmissions without ACK. */
  get isDeadLink(): boolean {
    return this.#dead;
  }

  /** `true` when KCP needs periodic `flush(nowMs)` timer ticks; `false` when completely idle. */
  hasPendingWork(): boolean {
    return (
      !this.#dead &&
      (this.#sndQueue.length > 0 ||
        this.#sndBuf.length > 0 ||
        this.#ackList.length > 0 ||
        this.#probe !== 0 ||
        this.#rmtWnd === 0)
    );
  }

  /**
   * Appends ordered stream bytes to the KCP send queue (coalescing onto any partial tail segment
   * in `sndQueue`) and optionally flushes immediately when `nowMs` is supplied.
   */
  send(data: Uint8Array, nowMs?: number): void {
    if (data.byteLength === 0) return;
    let offset = 0;
    const tail = this.#sndQueue[this.#sndQueue.length - 1];
    if (tail && tail.byteLength < this.mss) {
      const capacity = this.mss - tail.byteLength;
      const extend = Math.min(capacity, data.byteLength);
      const merged = new Uint8Array(tail.byteLength + extend);
      merged.set(tail, 0);
      merged.set(data.subarray(0, extend), tail.byteLength);
      this.#sndQueue[this.#sndQueue.length - 1] = merged;
      this.#pendingBytes += extend;
      offset += extend;
    }
    while (offset < data.byteLength) {
      const size = Math.min(this.mss, data.byteLength - offset);
      const slice = new Uint8Array(size);
      slice.set(data.subarray(offset, offset + size), 0);
      this.#sndQueue.push(slice);
      this.#pendingBytes += size;
      offset += size;
    }
    if (nowMs !== undefined) {
      this.flush(nowMs);
    }
  }

  /** Drains all currently available contiguous ordered bytes from the receive queue. */
  recv(): Buffer | undefined {
    if (this.#rcvQueue.length === 0) return undefined;
    const out = Buffer.allocUnsafe(this.#readableBytes);
    let offset = 0;
    while (this.#rcvQueue.length > 0) {
      const chunk = this.#rcvQueue.shift()!;
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this.#readableBytes = 0;
    this.#promoteReceiveBuffer();
    return out;
  }

  /**
   * Feeds a decrypted compound KCP datagram (`1..N` concatenated 24-byte header + payload segments)
   * into the state machine. Returns `true` if at least one valid segment for `this.conv` was accepted.
   */
  input(packet: Uint8Array, nowMs: number): boolean {
    if (packet.byteLength < KCP_HEADER_BYTES) return false;
    const buf = Buffer.isBuffer(packet)
      ? packet
      : Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength);
    const prevUna = this.#sndUna;
    let acceptedAny = false;
    let offset = 0;
    const now32 = nowMs >>> 0;

    while (buf.length - offset >= KCP_HEADER_BYTES) {
      const conv = buf.readUInt32LE(offset);
      if (conv !== this.conv) return false;
      const cmd = buf[offset + 4]!;
      // offset + 5 is `frg` (0 in stream mode)
      const wnd = buf.readUInt16LE(offset + 6);
      const ts = buf.readUInt32LE(offset + 8);
      const sn = buf.readUInt32LE(offset + 12);
      const una = buf.readUInt32LE(offset + 16);
      const len = buf.readUInt32LE(offset + 20);
      offset += KCP_HEADER_BYTES;

      if (len > buf.length - offset) return false;
      if (
        cmd !== KCP_CMD_PUSH &&
        cmd !== KCP_CMD_ACK &&
        cmd !== KCP_CMD_WASK &&
        cmd !== KCP_CMD_WINS
      ) {
        return false;
      }

      acceptedAny = true;
      this.#rmtWnd = wnd;
      this.#parseUna(una);
      this.#shrinkSendBuffer();

      if (cmd === KCP_CMD_ACK) {
        const rtt = timeDiff32(now32, ts);
        if (rtt >= 0 && rtt < 60_000) {
          this.#updateRtt(rtt);
        }
        this.#parseAck(sn);
        this.#parseFastAck(sn, ts);
        this.#shrinkSendBuffer();
      } else if (cmd === KCP_CMD_PUSH) {
        if (timeDiff32(sn, (this.#rcvNxt + this.rcvWnd) >>> 0) < 0) {
          this.#ackList.push({ sn, ts });
          if (timeDiff32(sn, this.#rcvNxt) >= 0) {
            const payload = new Uint8Array(len);
            if (len > 0) {
              payload.set(buf.subarray(offset, offset + len), 0);
            }
            this.#insertReceiveSegment(sn, payload);
          }
        }
      } else if (cmd === KCP_CMD_WASK) {
        this.#probe |= KCP_ASK_TELL;
      }
      offset += len;
    }

    if (!this.noCongestionControl && timeDiff32(this.#sndUna, prevUna) > 0) {
      if (this.#cwnd < this.#rmtWnd) {
        if (this.#cwnd < this.#ssthresh) {
          this.#cwnd += 1;
          this.#incr += this.mss;
        } else {
          if (this.#incr < this.mss) this.#incr = this.mss;
          this.#incr += Math.floor((this.mss * this.mss) / this.#incr) + Math.floor(this.mss / 16);
          if ((this.#cwnd + 1) * this.mss <= this.#incr) {
            this.#cwnd = Math.ceil(this.#incr / this.mss);
          }
        }
        if (this.#cwnd > this.#rmtWnd) {
          this.#cwnd = this.#rmtWnd;
          this.#incr = this.#rmtWnd * this.mss;
        }
      }
    }

    return acceptedAny;
  }

  /**
   * Emits pending ACKs, window probes, newly windowed stream segments, fast retransmits,
   * and RTO retransmits, coalescing segments up to `this.mtu` bytes per UDP datagram.
   */
  flush(nowMs: number): void {
    const current = nowMs >>> 0;
    let outLen = 0;
    const wnd = this.#unusedReceiveWindow();

    const flushOut = () => {
      if (outLen > 0) {
        const packet = new Uint8Array(outLen);
        packet.set(this.#outBuf.subarray(0, outLen), 0);
        outLen = 0;
        this.#onOutput(packet);
      }
    };

    const emitSegment = (cmd: number, sn: number, ts: number, payload?: Uint8Array) => {
      const payloadLen = payload?.byteLength ?? 0;
      const total = KCP_HEADER_BYTES + payloadLen;
      if (outLen > 0 && outLen + total > Math.max(this.#mtu, total)) {
        flushOut();
      }
      this.#outBuf.writeUInt32LE(this.conv, outLen);
      this.#outBuf[outLen + 4] = cmd;
      this.#outBuf[outLen + 5] = 0; // stream mode: frg = 0
      this.#outBuf.writeUInt16LE(wnd, outLen + 6);
      this.#outBuf.writeUInt32LE(ts >>> 0, outLen + 8);
      this.#outBuf.writeUInt32LE(sn >>> 0, outLen + 12);
      this.#outBuf.writeUInt32LE(this.#rcvNxt >>> 0, outLen + 16);
      this.#outBuf.writeUInt32LE(payloadLen >>> 0, outLen + 20);
      if (payload && payloadLen > 0) {
        this.#outBuf.set(payload, outLen + KCP_HEADER_BYTES);
      }
      outLen += total;
    };

    // 1. Flush queued ACKs
    while (this.#ackList.length > 0) {
      const ack = this.#ackList.shift()!;
      emitSegment(KCP_CMD_ACK, ack.sn, ack.ts);
    }

    // 2. Zero-window probing when remote window is 0
    if (this.#rmtWnd === 0) {
      if (this.#probeWait === 0) {
        this.#probeWait = KCP_PROBE_INIT_MS;
        this.#tsProbe = (current + this.#probeWait) >>> 0;
      } else if (timeDiff32(current, this.#tsProbe) >= 0) {
        if (this.#probeWait < KCP_PROBE_INIT_MS) this.#probeWait = KCP_PROBE_INIT_MS;
        this.#probeWait = Math.min(KCP_PROBE_LIMIT_MS, this.#probeWait + Math.floor(this.#probeWait / 2));
        this.#tsProbe = (current + this.#probeWait) >>> 0;
        this.#probe |= KCP_ASK_SEND;
      }
    } else {
      this.#tsProbe = 0;
      this.#probeWait = 0;
    }

    if ((this.#probe & KCP_ASK_SEND) !== 0) {
      emitSegment(KCP_CMD_WASK, 0, current);
    }
    if ((this.#probe & KCP_ASK_TELL) !== 0) {
      emitSegment(KCP_CMD_WINS, 0, current);
    }
    this.#probe = 0;

    // 3. Move segments from sndQueue into in-flight sndBuf up to effective congestion window
    let cwndEff = Math.min(this.sndWnd, this.#rmtWnd);
    if (!this.noCongestionControl) {
      cwndEff = Math.min(cwndEff, this.#cwnd);
    }
    while (
      this.#sndQueue.length > 0 &&
      timeDiff32(this.#sndNxt, (this.#sndUna + cwndEff) >>> 0) < 0
    ) {
      const data = this.#sndQueue.shift()!;
      const sn = this.#sndNxt;
      this.#sndNxt = (this.#sndNxt + 1) >>> 0;
      this.#sndBuf.push({
        sn,
        ts: current,
        rto: this.#rxRto,
        resendts: current,
        fastack: 0,
        xmit: 0,
        data,
      });
    }

    // 4. Transmit new segments, fast-retransmit skipped segments, and RTO-retransmit expired segments
    const resentThreshold = this.fastResend > 0 ? this.fastResend : 0xffff_ffff;
    let fastRetransmitted = false;
    let timedOut = false;

    for (const seg of this.#sndBuf) {
      let needSend = false;
      if (seg.xmit === 0) {
        needSend = true;
        seg.xmit = 1;
        seg.rto = this.#rxRto;
        seg.resendts = (current + seg.rto) >>> 0;
      } else if (timeDiff32(current, seg.resendts) >= 0) {
        needSend = true;
        seg.xmit += 1;
        this.#retransmitCount += 1;
        const step = Math.max(Math.floor(seg.rto / 2), Math.floor(this.#rxRto / 2));
        seg.rto = Math.min(KCP_MAX_RTO_MS, seg.rto + Math.max(10, step));
        seg.resendts = (current + seg.rto) >>> 0;
        timedOut = true;
      } else if (seg.fastack >= resentThreshold && seg.xmit <= KCP_FASTACK_LIMIT) {
        needSend = true;
        seg.xmit += 1;
        this.#retransmitCount += 1;
        seg.fastack = 0;
        seg.resendts = (current + seg.rto) >>> 0;
        fastRetransmitted = true;
      }

      if (needSend) {
        seg.ts = current;
        emitSegment(KCP_CMD_PUSH, seg.sn, seg.ts, seg.data);
        if (seg.xmit >= this.deadLink) {
          this.#dead = true;
        }
      }
    }

    flushOut();

    // 5. Wireless-resilient AIMD congestion window backoff (`nc = 0`):
    //    Maintains a bounded floor (`min(sndWnd, 12)` segments = ~13.6 KiB) so 5G/Wi-Fi
    //    random loss & jitter never collapse `cwnd` to 1 (which starves `fastack >= 2`
    //    single-RTT fast retransmit), while `OutboundChannelMux` caps backlog at 64 KiB.
    if (!this.noCongestionControl) {
      const floor = Math.min(this.sndWnd, KCP_CWND_FLOOR);
      if (fastRetransmitted) {
        const inflight = Math.max(0, timeDiff32(this.#sndNxt, this.#sndUna));
        this.#ssthresh = Math.max(KCP_THRESH_MIN, Math.floor((inflight * 3) / 4));
        this.#cwnd = Math.max(floor, this.#ssthresh + this.fastResend);
        this.#incr = this.#cwnd * this.mss;
      }
      if (timedOut) {
        this.#ssthresh = Math.max(KCP_THRESH_MIN, Math.floor(cwndEff / 2));
        this.#cwnd = Math.max(floor, this.#ssthresh);
        this.#incr = this.#cwnd * this.mss;
      }
      if (this.#cwnd < floor) {
        this.#cwnd = floor;
        this.#incr = this.#cwnd * this.mss;
      }
    }
  }

  #unusedReceiveWindow(): number {
    if (this.#rcvQueue.length < this.rcvWnd) {
      return Math.min(0xffff, this.rcvWnd - this.#rcvQueue.length);
    }
    return 0;
  }

  #updateRtt(rtt: number): void {
    if (this.#rxSrtt === 0) {
      this.#rxSrtt = rtt;
      this.#rxRttval = Math.floor(rtt / 2);
    } else {
      const delta = Math.abs(rtt - this.#rxSrtt);
      this.#rxRttval = Math.floor((3 * this.#rxRttval + delta) / 4);
      this.#rxSrtt = Math.max(1, Math.floor((7 * this.#rxSrtt + rtt) / 8));
    }
    const rto = this.#rxSrtt + Math.max(this.intervalMs, 4 * this.#rxRttval);
    this.#rxRto = Math.min(KCP_MAX_RTO_MS, Math.max(KCP_MIN_RTO_NODELAY_MS, rto));
  }

  #shrinkSendBuffer(): void {
    const head = this.#sndBuf[0];
    this.#sndUna = head ? head.sn : this.#sndNxt;
  }

  #parseAck(sn: number): void {
    if (timeDiff32(sn, this.#sndUna) < 0 || timeDiff32(sn, this.#sndNxt) >= 0) {
      return;
    }
    for (let i = 0; i < this.#sndBuf.length; i += 1) {
      const seg = this.#sndBuf[i]!;
      if (sn === seg.sn) {
        this.#pendingBytes = Math.max(0, this.#pendingBytes - seg.data.byteLength);
        if (seg.data.byteLength >= this.mss) {
          this.#fullMssAckedBytes += seg.data.byteLength;
        }
        this.#sndBuf.splice(i, 1);
        break;
      }
      if (timeDiff32(sn, seg.sn) < 0) {
        break;
      }
    }
  }

  #parseFastAck(sn: number, ts: number): void {
    if (timeDiff32(sn, this.#sndUna) < 0 || timeDiff32(sn, this.#sndNxt) >= 0) {
      return;
    }
    for (const seg of this.#sndBuf) {
      if (timeDiff32(sn, seg.sn) <= 0) {
        break;
      }
      if (timeDiff32(ts, seg.ts) >= 0) {
        seg.fastack += 1;
      }
    }
  }

  #parseUna(una: number): void {
    while (this.#sndBuf.length > 0) {
      const seg = this.#sndBuf[0]!;
      if (timeDiff32(una, seg.sn) > 0) {
        this.#pendingBytes = Math.max(0, this.#pendingBytes - seg.data.byteLength);
        if (seg.data.byteLength >= this.mss) {
          this.#fullMssAckedBytes += seg.data.byteLength;
        }
        this.#sndBuf.shift();
      } else {
        break;
      }
    }
  }

  #insertReceiveSegment(sn: number, data: Uint8Array): void {
    let insertIdx = this.#rcvBuf.length;
    for (let i = this.#rcvBuf.length - 1; i >= 0; i -= 1) {
      const existing = this.#rcvBuf[i]!;
      if (existing.sn === sn) {
        return; // duplicate retransmission
      }
      if (timeDiff32(sn, existing.sn) > 0) {
        insertIdx = i + 1;
        break;
      }
      insertIdx = i;
    }
    this.#rcvBuf.splice(insertIdx, 0, { sn, data });
    this.#promoteReceiveBuffer();
  }

  #promoteReceiveBuffer(): void {
    while (this.#rcvBuf.length > 0 && this.#rcvQueue.length < this.rcvWnd) {
      const head = this.#rcvBuf[0]!;
      if (head.sn !== this.#rcvNxt) {
        break;
      }
      this.#rcvBuf.shift();
      if (head.data.byteLength > 0) {
        this.#rcvQueue.push(head.data);
        this.#readableBytes += head.data.byteLength;
      }
      this.#rcvNxt = (this.#rcvNxt + 1) >>> 0;
    }
  }
}

// ── Length-Prefixed `v2.frame` Stream Framing (`uint32BE(len) + utf8FrameBytes`) ──

export function encodeLengthPrefixedFrame(frameTextOrBytes: string | Uint8Array): Buffer {
  const payload = typeof frameTextOrBytes === "string"
    ? Buffer.from(frameTextOrBytes, "utf8")
    : frameTextOrBytes;
  if (payload.byteLength < 2 || payload.byteLength > SESSION_P2P_MAX_FRAME_BYTES) {
    throw new Error(`Invalid P2P session frame byte length: ${payload.byteLength}`);
  }
  const out = Buffer.allocUnsafe(4 + payload.byteLength);
  out.writeUInt32BE(payload.byteLength >>> 0, 0);
  out.set(payload, 4);
  return out;
}

export class LengthPrefixedFrameDecoder {
  readonly #maxFrameBytes: number;
  #buffer: Buffer = Buffer.alloc(0);

  constructor(maxFrameBytes = SESSION_P2P_MAX_FRAME_BYTES) {
    this.#maxFrameBytes = maxFrameBytes;
  }

  get bufferedBytes(): number {
    return this.#buffer.length;
  }

  reset(): void {
    this.#buffer = Buffer.alloc(0);
  }

  push(chunk: Uint8Array): string[] {
    if (chunk.byteLength === 0) return [];
    const incoming = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.#buffer = this.#buffer.length === 0 ? incoming : Buffer.concat([this.#buffer, incoming]);

    const frames: string[] = [];
    let offset = 0;
    while (this.#buffer.length - offset >= 4) {
      const frameLen = this.#buffer.readUInt32BE(offset);
      if (frameLen < 2 || frameLen > this.#maxFrameBytes) {
        this.#buffer = Buffer.alloc(0);
        throw new Error(`Corrupt P2P frame length header: ${frameLen}`);
      }
      if (this.#buffer.length - offset < 4 + frameLen) {
        break;
      }
      frames.push(this.#buffer.toString("utf8", offset + 4, offset + 4 + frameLen));
      offset += 4 + frameLen;
    }

    if (offset > 0) {
      this.#buffer = offset === this.#buffer.length
        ? Buffer.alloc(0)
        : Buffer.from(this.#buffer.subarray(offset));
    }
    return frames;
  }
}
