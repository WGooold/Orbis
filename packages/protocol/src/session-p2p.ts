import { z } from "zod";
import {
  CandidateGenerationSchema,
  RemoteDesktopNatKindSchema,
  RemoteDesktopUdpCandidateSchema,
} from "./remote-desktop.js";

/**
 * ADR-0122 capability token advertising foreground P2P session transport
 * (`ORBU` AES-256-GCM `kind=8` + standard 24-byte `ikcp` reliable stream).
 */
export const HOST_FEATURE_SESSION_P2P = "host.p2p.v1";
export const HOST_FEATURE_P2P_V2 = "host.p2p.v2";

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
  candidateGeneration: CandidateGenerationSchema.optional(),
  supportsExplicitNomination: z.boolean().optional(),
  natKind: RemoteDesktopNatKindSchema.optional(),
  portDelta: z.number().int().min(-64).max(64).optional(),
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
  candidateGeneration: CandidateGenerationSchema.optional(),
  supportsExplicitNomination: z.boolean().optional(),
  natKind: RemoteDesktopNatKindSchema.optional(),
  portDelta: z.number().int().min(-64).max(64).optional(),
});
export type HostP2pOfferMessage = z.infer<typeof HostP2pOfferMessageSchema>;

export const HostP2pCandidatesMessageSchema = z.strictObject({
  type: z.literal("host.p2p.candidates"),
  sessionId: z.string().min(16).max(128).refine((v) => v.startsWith(SESSION_P2P_ID_PREFIX), {
    message: "sessionId must start with orbis-p2p:",
  }),
  candidates: z.array(RemoteDesktopUdpCandidateSchema).max(16),
  candidateGeneration: CandidateGenerationSchema.optional(),
  supportsExplicitNomination: z.boolean().optional(),
  natKind: RemoteDesktopNatKindSchema.optional(),
  portDelta: z.number().int().min(-64).max(64).optional(),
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
export const KCP_DEFAULT_MSS = KCP_DEFAULT_MTU - KCP_HEADER_BYTES; // 1140 bytes
export const KCP_CMD_PUSH = 81;
export const KCP_CMD_ACK = 82;
export const KCP_CMD_WASK = 83;
export const KCP_CMD_WINS = 84;

export const KCP_DEFAULT_SND_WND = 256;
export const KCP_DEFAULT_RCV_WND = 256;
/** Negotiated Session P2P send/receive window in segments (`1024 * 1140 B ≈ 1.11 MiB` wire BDP). */
export const SESSION_P2P_KCP_WND = 1_024;
/** Fast micro-pacer interval in ms when `needsBurstPacing()` holds unsent window-eligible segments. */
export const SESSION_P2P_PACE_INTERVAL_MS = 2;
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
const KCP_CWND_FLOOR = 16;
const KCP_MIN_BURST_SEGMENTS = 12;
const KCP_INITIAL_BURST_SEGMENTS = 32;
const KCP_MAX_BURST_SEGMENTS = 64;
const KCP_MIN_RTT_WINDOW_MS = 10_000;
const KCP_BW_WINDOW_SLOTS = 8;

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
  readonly mtu: number;
  readonly mss: number;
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
  #unsentBytes = 0;
  #fullMssAckedBytes = 0;
  #readableBytes = 0;
  #dead = false;
  #retransmitCount = 0;
  #minRtt = 0;
  #minRttStamp = 0;
  #hasBwWindow = false;
  #bwWindowStart = 0;
  #bwWindowBytes = 0;
  readonly #bwSamples = new Float64Array(KCP_BW_WINDOW_SLOTS);
  #bwSampleIdx = 0;
  #maxBwBytesPerMs = 0;
  #inLossRecovery = false;
  #lossRecoveryUntilSn = 0;
  #rtoStreak = 0;

  constructor(options: KcpSessionOptions) {
    const conv = options.conv >>> 0;
    if (conv === 0) {
      throw new Error("KCP conv must be a non-zero uint32");
    }
    const mtu = options.mtu ?? KCP_DEFAULT_MTU;
    if (mtu < KCP_HEADER_BYTES + 64 || mtu > 1400) {
      throw new Error(`Invalid KCP MTU: ${mtu}`);
    }
    this.conv = conv;
    this.mtu = mtu;
    this.mss = mtu - KCP_HEADER_BYTES;
    this.sndWnd = Math.max(8, options.sndWnd ?? KCP_DEFAULT_SND_WND);
    this.rcvWnd = Math.max(16, options.rcvWnd ?? KCP_DEFAULT_RCV_WND);
    this.intervalMs = Math.max(5, options.intervalMs ?? KCP_DEFAULT_INTERVAL_MS);
    this.fastResend = Math.max(0, options.fastResend ?? KCP_DEFAULT_FAST_RESEND);
    this.deadLink = Math.max(3, options.deadLink ?? KCP_DEFAULT_DEAD_LINK);
    this.noCongestionControl = options.noCongestionControl ?? false;
    this.#ssthresh = Math.max(KCP_THRESH_INIT, Math.floor(this.sndWnd / 2));
    this.#cwnd = Math.min(32, this.sndWnd);
    this.#incr = this.#cwnd * this.mss;
    this.#onOutput = options.onOutput;
    this.#outBuf = Buffer.allocUnsafe(this.mtu);
  }

  /** Unacknowledged (`#sndBuf`) + unsent (`#sndQueue`) payload bytes currently held in KCP. */
  get pendingBytes(): number {
    return this.#pendingBytes;
  }

  /**
   * Unsent payload bytes queued in `#sndQueue` awaiting promotion into the congestion/send window.
   * Used by `SessionP2pManager` `PathSink.backlog()` so `OutboundChannelMux` keeps `ctl` head-of-line
   * wait `<= 64 KiB` without starving KCP's in-flight BDP window (`#sndBuf`).
   */
  get unsentBytes(): number {
    return this.#unsentBytes;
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
   * `true` when `#sndQueue` still holds segments eligible to enter the open congestion/send window
   * that were held back by per-flush burst pacing (`2ms` micro-pacer wakeup).
   */
  needsBurstPacing(): boolean {
    if (this.#dead || this.#sndQueue.length === 0) return false;
    const cwndEff = this.#effectiveCwnd();
    return timeDiff32(this.#sndNxt, (this.#sndUna + cwndEff) >>> 0) < 0;
  }

  #effectiveCwnd(): number {
    const base = Math.min(this.sndWnd, this.#rmtWnd);
    return this.noCongestionControl ? base : Math.min(base, this.#cwnd);
  }

  #estimatedBdpSegments(): number {
    if (this.#maxBwBytesPerMs <= 0 || this.#minRtt <= 0) return 0;
    return Math.min(this.sndWnd, Math.ceil((this.#maxBwBytesPerMs * this.#minRtt) / this.mss));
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
      this.#unsentBytes += extend;
      offset += extend;
    }
    while (offset < data.byteLength) {
      const size = Math.min(this.mss, data.byteLength - offset);
      const slice = new Uint8Array(size);
      slice.set(data.subarray(offset, offset + size), 0);
      this.#sndQueue.push(slice);
      this.#pendingBytes += size;
      this.#unsentBytes += size;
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
    const pendingBefore = this.#pendingBytes;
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
          this.#updateRtt(rtt, now32);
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

    const newlyAckedBytes = Math.max(0, pendingBefore - this.#pendingBytes);
    if (newlyAckedBytes > 0) {
      this.#rtoStreak = 0;
      if (!this.#hasBwWindow) {
        this.#hasBwWindow = true;
        this.#bwWindowStart = now32;
      }
      this.#bwWindowBytes += newlyAckedBytes;
      const winDur = timeDiff32(now32, this.#bwWindowStart);
      const sampleTargetMs = Math.max(16, this.#minRtt || this.#rxSrtt || 20);
      if (winDur >= sampleTargetMs) {
        const sampleBw = this.#bwWindowBytes / Math.max(1, winDur);
        this.#bwSamples[this.#bwSampleIdx] = sampleBw;
        this.#bwSampleIdx = (this.#bwSampleIdx + 1) % KCP_BW_WINDOW_SLOTS;
        let peak = 0;
        for (let k = 0; k < KCP_BW_WINDOW_SLOTS; k += 1) {
          if (this.#bwSamples[k]! > peak) peak = this.#bwSamples[k]!;
        }
        this.#maxBwBytesPerMs = peak;
        this.#bwWindowStart = now32;
        this.#bwWindowBytes = 0;
      }
    }

    if (this.#inLossRecovery && timeDiff32(this.#sndUna, this.#lossRecoveryUntilSn) >= 0) {
      this.#inLossRecovery = false;
    }

    const ackedSegments = timeDiff32(this.#sndUna, prevUna);
    if (!this.noCongestionControl && ackedSegments > 0) {
      // Exit exponential slow-start cleanly when standing queue delay exceeds 1.25x minRtt + 4ms
      // so high-BDP flights settle near BDP without overflowing small home-router FIFO buffers.
      if (
        this.#minRtt > 0 &&
        this.#rxSrtt > Math.floor(this.#minRtt * 1.25) + 4 &&
        this.#cwnd < this.#ssthresh
      ) {
        this.#ssthresh = Math.max(KCP_THRESH_INIT, this.#cwnd);
      }
      const steps = Math.min(ackedSegments, this.sndWnd);
      for (let step = 0; step < steps && this.#cwnd < this.#rmtWnd; step += 1) {
        if (this.#cwnd < this.#ssthresh) {
          this.#cwnd += 1;
          this.#incr += this.mss;
        } else {
          if (this.#incr < this.mss) this.#incr = this.mss;
          this.#incr += Math.floor((this.mss * this.mss) / this.#incr) + Math.floor(this.mss / 8);
          if ((this.#cwnd + 1) * this.mss <= this.#incr) {
            this.#cwnd = Math.ceil(this.#incr / this.mss);
          }
        }
        if (this.#cwnd > this.#rmtWnd) {
          this.#cwnd = this.#rmtWnd;
          this.#incr = this.#rmtWnd * this.mss;
          break;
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
      if (outLen + total > this.mtu) {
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
    //    with rate-proportional burst pacing so sudden large writes do not tail-drop router buffers.
    const cwndEff = this.#effectiveCwnd();
    const burstCap = this.noCongestionControl
      ? this.sndWnd
      : this.#maxBwBytesPerMs > 0
        ? Math.max(
            KCP_MIN_BURST_SEGMENTS,
            Math.min(KCP_MAX_BURST_SEGMENTS, Math.ceil((this.#maxBwBytesPerMs * 1.35 * 2.5) / this.mss)),
          )
        : KCP_INITIAL_BURST_SEGMENTS;
    let promoted = 0;
    while (
      this.#sndQueue.length > 0 &&
      timeDiff32(this.#sndNxt, (this.#sndUna + cwndEff) >>> 0) < 0 &&
      promoted < burstCap
    ) {
      const data = this.#sndQueue.shift()!;
      this.#unsentBytes = Math.max(0, this.#unsentBytes - data.byteLength);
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
      promoted += 1;
    }

    // 4. Transmit new segments, fast-retransmit skipped segments (with RACK-lite wireless reorder
    //    grace on large flights), and RTO-retransmit expired segments.
    const resentThreshold = this.fastResend > 0 ? this.fastResend : 0xffff_ffff;
    const inflight = Math.max(0, timeDiff32(this.#sndNxt, this.#sndUna));
    const reorderGraceMs =
      !this.noCongestionControl && inflight > 8 && this.#rxSrtt > 0
        ? Math.min(16, Math.max(5, Math.max(this.#rxRttval, this.#rxSrtt >> 2)))
        : 0;
    const wideGapThreshold = Math.max(resentThreshold, Math.min(48, inflight >> 1));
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
      } else if (
        seg.fastack >= resentThreshold &&
        seg.xmit <= KCP_FASTACK_LIMIT &&
        (reorderGraceMs === 0 ||
          seg.fastack >= wideGapThreshold ||
          timeDiff32(current, seg.ts) >= this.#rxSrtt + reorderGraceMs)
      ) {
        needSend = true;
        seg.xmit += 1;
        this.#retransmitCount += 1;
        seg.fastack = 0;
        const rtoMargin = Math.max(seg.rto, this.#rxSrtt + Math.max(20, this.#rxSrtt >> 1));
        seg.resendts = (current + rtoMargin) >>> 0;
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

    // 5. Wireless-resilient NewReno + 8-RTT BDP-floored congestion control (`nc = 0`):
    //    Backs off at most once per recovery window (`#lossRecoveryUntilSn`) and floors fast-recovery
    //    `cwnd` near the measured 8-RTT BDP (`0.85x`) so random Wi-Fi/5G loss does not collapse high-BDP
    //    streams, while consecutive un-ACKed RTOs (`#rtoStreak >= 2`) decay bandwidth estimates cleanly.
    if (!this.noCongestionControl) {
      const floor = Math.min(this.sndWnd, KCP_CWND_FLOOR);
      if (timedOut) {
        this.#rtoStreak += 1;
        if (this.#rtoStreak >= 2) {
          for (let k = 0; k < KCP_BW_WINDOW_SLOTS; k += 1) {
            this.#bwSamples[k] = this.#bwSamples[k]! * 0.5;
          }
          this.#maxBwBytesPerMs *= 0.5;
          this.#ssthresh = Math.max(KCP_THRESH_MIN, floor, Math.floor(cwndEff / 2));
          this.#cwnd = Math.min(this.sndWnd, Math.max(floor, this.#ssthresh));
          this.#incr = this.#cwnd * this.mss;
          this.#inLossRecovery = true;
          this.#lossRecoveryUntilSn = this.#sndNxt;
        } else if (!this.#inLossRecovery) {
          this.#inLossRecovery = true;
          this.#lossRecoveryUntilSn = this.#sndNxt;
          const rtoBdpFloor = Math.floor(this.#estimatedBdpSegments() * 0.7);
          this.#ssthresh = Math.max(KCP_THRESH_MIN, floor, rtoBdpFloor, Math.floor(cwndEff / 2));
          this.#cwnd = Math.min(this.sndWnd, Math.max(floor, this.#ssthresh));
          this.#incr = this.#cwnd * this.mss;
        }
      } else if (fastRetransmitted && !this.#inLossRecovery) {
        this.#inLossRecovery = true;
        this.#lossRecoveryUntilSn = this.#sndNxt;
        const bdpFloor = Math.floor(this.#estimatedBdpSegments() * 0.85);
        const target = Math.max(floor, bdpFloor, Math.floor((inflight * 3) / 4));
        this.#ssthresh = Math.max(KCP_THRESH_MIN, target);
        this.#cwnd = Math.min(this.sndWnd, Math.max(floor, this.#ssthresh + this.fastResend));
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

  #updateRtt(rtt: number, now32: number): void {
    if (this.#minRtt === 0 || rtt <= this.#minRtt || timeDiff32(now32, this.#minRttStamp) > KCP_MIN_RTT_WINDOW_MS) {
      this.#minRtt = Math.max(1, rtt);
      this.#minRttStamp = now32;
    }
    if (this.#rxSrtt === 0) {
      this.#rxSrtt = rtt;
      this.#rxRttval = Math.floor(rtt / 2);
    } else {
      const delta = Math.abs(rtt - this.#rxSrtt);
      this.#rxRttval = Math.floor((3 * this.#rxRttval + delta) / 4);
      this.#rxSrtt = Math.max(1, Math.floor((7 * this.#rxSrtt + rtt) / 8));
    }
    const rto = this.#rxSrtt + Math.max(this.intervalMs * 2, 4 * this.#rxRttval);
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
