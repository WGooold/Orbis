import { randomBytes } from "node:crypto";
import {
  KCP_DEFAULT_INTERVAL_MS,
  KCP_DEFAULT_MTU,
  KCP_MAX_MTU,
  KcpSession,
  LengthPrefixedFrameDecoder,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES,
  RelayWireProtocolVersionSchema,
  V2FrameSchema,
  encodeLengthPrefixedFrame,
  type EnvelopeV2,
  type HostP2pCandidatesMessage,
  type HostP2pCloseMessage,
  type HostP2pOpenRequest,
  type RelayToDeviceMessage,
  type RelayWireProtocolVersion,
} from "@orbis/protocol";
import type { PathSink } from "./device-link.js";
import {
  RemoteDesktopUdpTransport,
  type RemoteDesktopUdpTransportOptions,
} from "./remote-desktop-udp.js";

export const DEFAULT_SESSION_P2P_IDLE_LIVENESS_MS = 6_000;
export const DEFAULT_SESSION_P2P_HANDSHAKE_TIMEOUT_MS = 10_000;
export const DEFAULT_SESSION_P2P_ACTIVE_STALL_MS = 2_400;
export const DEFAULT_SESSION_P2P_STALL_WINDOW_MS = 60_000;
export const DEFAULT_SESSION_P2P_STALL_COOLDOWN_MS = 120_000;
export const SESSION_P2P_SUSTAINED_ACK_BYTES = 4 * 1024;

const P2pWireFrameSchema = V2FrameSchema.extend({
  protocolVersion: RelayWireProtocolVersionSchema,
});

export type HostP2pDeviceRequest =
  | HostP2pOpenRequest
  | HostP2pCandidatesMessage
  | HostP2pCloseMessage;

export function isHostP2pDeviceRequest(
  message: { type: string },
): message is HostP2pDeviceRequest {
  return (
    message.type === "host.p2p.open" ||
    message.type === "host.p2p.candidates" ||
    message.type === "host.p2p.close"
  );
}

export interface SessionP2pManagerOptions {
  /** Check whether a paired device is still active and authorized. */
  resolveDevice: (deviceId: string) => { deviceId: string } | undefined;
  /** Deliver an incoming `v2.frame` envelope decoded from the device's KCP stream into `DeviceLink`. */
  onEnvelope: (
    deviceId: string,
    envelope: EnvelopeV2,
    sink: PathSink,
    protocolVersion: RelayWireProtocolVersion,
  ) => void;
  /** Invoked whenever a device's P2P session closes or stalls so `DeviceLink.detach("p2p")` falls back to Relay. */
  onDeviceOffline: (deviceId: string) => void;
  /** Send an E2EE `ctl` signaling message (`host.p2p.offer` / `host.p2p.candidates` / `host.p2p.close`) to the device. */
  sendSignaling: (deviceId: string, message: RelayToDeviceMessage) => void;
  /** Optional current Relay URL for Tier-1 non-3478 dual-port STUN discovery (`34780/34781`). */
  getRelayUrl?: () => string | undefined;
  /** Optional overrides forwarded to underlying `RemoteDesktopUdpTransport` (for local tests / NAT Matrix Lab). */
  udpOptions?: Omit<
    RemoteDesktopUdpTransportOptions,
    "onActivated" | "onFallback" | "onCandidatesUpdated" | "onKcpPacket"
  >;
  /** Maximum ms to wait for an incoming `HS1` over KCP before reaping un-established UDP sockets (default 10_000). */
  handshakeTimeoutMs?: number;
  /** Injectable clock for deterministic liveness testing. */
  now?: () => number;
  /** Optional diagnostic logger. */
  log?: (line: string) => void;
}

interface ActiveSessionP2pEntry {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly conv: number;
  readonly udp: RemoteDesktopUdpTransport;
  readonly kcp: KcpSession;
  readonly decoder: LengthPrefixedFrameDecoder;
  readonly sink: PathSink;
  protocolVersion: RelayWireProtocolVersion | undefined;
  firstHandshakeSeen: boolean;
  handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  drainListener: (() => void) | undefined;
  tickTimer: ReturnType<typeof setInterval> | undefined;
  lastKcpInboundAt: number;
  outboundStallSince: number | undefined;
  closed: boolean;
}

interface DeviceP2pStallState {
  consecutiveStalls: number;
  lastStallAt: number;
  cooldownUntil: number;
}

/**
 * Coordinates per-device foreground P2P session transports (`ORBU` AES-256-GCM `kind=8` +
 * standard 24-byte `ikcp` reliable ordered stream, ADR-0122).
 */
export class SessionP2pManager {
  readonly #options: SessionP2pManagerOptions;
  readonly #now: () => number;
  readonly #sessions = new Map<string, ActiveSessionP2pEntry>();
  readonly #generations = new Map<string, number>();
  readonly #pendingCandidates = new Map<string, HostP2pCandidatesMessage[]>();
  readonly #earlyCandidates = new Map<
    string,
    { deviceId: string; createdAt: number; items: HostP2pCandidatesMessage[] }
  >();
  readonly #stallState = new Map<string, DeviceP2pStallState>();
  readonly #mtuFallbackUntil = new Map<string, number>();
  readonly #oversizedStepDownSince = new WeakMap<ActiveSessionP2pEntry, number>();
  static readonly #OVERSIZED_IN_FLIGHT_GRACE_MS = 650;
  static readonly #MTU_FALLBACK_WINDOW_MS = 10 * 60_000;
  #closed = false;

  constructor(options: SessionP2pManagerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  get activeSessionCount(): number {
    return this.#sessions.size;
  }

  hasSession(deviceId: string): boolean {
    return this.#sessions.has(deviceId);
  }

  async handleMessage(deviceId: string, message: HostP2pDeviceRequest): Promise<void> {
    if (this.#closed) return;
    if (message.type === "host.p2p.open") {
      await this.handleOpen(deviceId, message);
      return;
    }
    if (message.type === "host.p2p.candidates") {
      this.handleCandidates(deviceId, message);
      return;
    }
    if (message.type === "host.p2p.close") {
      this.handleClose(deviceId, message);
    }
  }

  async handleOpen(deviceId: string, request: HostP2pOpenRequest): Promise<void> {
    if (this.#closed || !this.#options.resolveDevice(deviceId)) return;

    const stall = this.#stallState.get(deviceId);
    const now = this.#now();
    if (stall && now < stall.cooldownUntil) {
      this.#options.log?.(
        `SessionP2P cooldown active for ${deviceId} (${stall.cooldownUntil - now}ms remaining); declining P2P to stay on Relay`,
      );
      this.#options.sendSignaling(deviceId, {
        type: "host.p2p.close",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: request.sessionId,
        reason: "timeout",
      });
      return;
    }

    const gen = (this.#generations.get(deviceId) ?? 0) + 1;
    this.#generations.set(deviceId, gen);
    const early = this.#earlyCandidates.get(request.sessionId);
    this.#earlyCandidates.delete(request.sessionId);
    const initialPending =
      early && early.deviceId === deviceId && now - early.createdAt <= 5_000
        ? [...early.items]
        : [];
    this.#pendingCandidates.set(request.sessionId, initialPending);

    // Tear down any existing P2P transport for this device before binding a fresh generation
    this.#destroyEntry(deviceId, undefined, true);

    const conv = (randomBytes(4).readUInt32LE(0) || 0x4f52_4250) >>> 0;
    const relayUrl = this.#options.getRelayUrl?.();
    let entryRef: ActiveSessionP2pEntry | undefined;

    const mtuPinUntil = this.#mtuFallbackUntil.get(deviceId) ?? 0;
    const mtuPinnedToBaseline = now < mtuPinUntil;
    if (!mtuPinnedToBaseline && mtuPinUntil > 0) {
      this.#mtuFallbackUntil.delete(deviceId);
    }
    const effectivePeerMaxDatagram =
      mtuPinnedToBaseline
        ? REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES
        : request.maxUdpDatagramBytes;

    let udp: RemoteDesktopUdpTransport;
    try {
      udp = await RemoteDesktopUdpTransport.create({
        livenessTimeoutMs: DEFAULT_SESSION_P2P_IDLE_LIVENESS_MS,
        now: this.#now,
        ...(relayUrl ? { relayUrl } : {}),
        ...(effectivePeerMaxDatagram !== undefined
          ? { peerMaxDatagramBytes: effectivePeerMaxDatagram }
          : {}),
        ...this.#options.udpOptions,
        onMtuUpdated: (effectiveDatagramBytes) => {
          if (!entryRef || entryRef.closed) return;
          const nextKcpMtu = Math.min(
            KCP_MAX_MTU,
            Math.max(KCP_DEFAULT_MTU, effectiveDatagramBytes - 36),
          );
          entryRef.kcp.setMtu(nextKcpMtu);
          if (entryRef.kcp.hasOversizedInFlightSegments) {
            if (!this.#oversizedStepDownSince.has(entryRef)) {
              this.#oversizedStepDownSince.set(entryRef, this.#now());
            }
            this.#syncTimer(entryRef);
          } else {
            this.#oversizedStepDownSince.delete(entryRef);
          }
        },
        onActivated: () => {
          if (entryRef && !entryRef.closed) {
            entryRef.lastKcpInboundAt = this.#now();
            this.#flushAndSyncTimer(entryRef);
          }
        },
        onCandidatesUpdated: (offer) => {
          if (!entryRef || entryRef.closed) return;
          this.#options.sendSignaling(deviceId, {
            type: "host.p2p.candidates",
            protocolVersion: PROTOCOL_VERSION,
            sessionId: request.sessionId,
            candidates: offer.candidates,
            ...(offer.natKind ? { natKind: offer.natKind } : {}),
            ...(offer.portDelta !== undefined ? { portDelta: offer.portDelta } : {}),
            ...(offer.maxUdpDatagramBytes !== undefined
              ? { maxUdpDatagramBytes: offer.maxUdpDatagramBytes }
              : {}),
          });
        },
        onKcpPacket: (compoundKcp) => {
          if (!entryRef || entryRef.closed) return;
          this.#handleInboundKcp(entryRef, compoundKcp);
        },
        onFallback: () => {
          if (!entryRef || entryRef.closed) return;
          this.#destroyEntry(deviceId, entryRef, true, "timeout", false);
        },
        ...(this.#options.log ? { log: this.#options.log } : {}),
      });
    } catch (error) {
      this.#pendingCandidates.delete(request.sessionId);
      this.#options.log?.(
        `SessionP2P UDP bind failed for ${deviceId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    // Superseded by a newer `host.p2p.open` or `close` while awaiting initial STUN?
    if (
      this.#closed ||
      this.#generations.get(deviceId) !== gen ||
      !this.#pendingCandidates.has(request.sessionId) ||
      !this.#options.resolveDevice(deviceId)
    ) {
      this.#pendingCandidates.delete(request.sessionId);
      udp.close();
      return;
    }

    const kcp = new KcpSession({
      conv,
      onOutput: (compoundPacket) => {
        udp.sendKcpDatagram(compoundPacket);
      },
    });
    const decoder = new LengthPrefixedFrameDecoder();

    const sink: PathSink = (envelope: EnvelopeV2): void => {
      if (!entryRef || entryRef.closed) return;
      const frameText = JSON.stringify({
        type: "v2.frame",
        protocolVersion: entryRef.protocolVersion ?? PROTOCOL_VERSION,
        envelope,
      });
      const now = this.#now();
      kcp.send(encodeLengthPrefixedFrame(frameText), now);
      if (kcp.pendingBytes > 0 && entryRef.outboundStallSince === undefined) {
        entryRef.outboundStallSince = now;
      }
      this.#syncTimer(entryRef);
    };
    sink.backlog = () => kcp.pendingBytes;
    sink.onDrain = (listener) => {
      if (entryRef) {
        entryRef.drainListener = listener;
      }
    };

    const entry: ActiveSessionP2pEntry = {
      deviceId,
      sessionId: request.sessionId,
      conv,
      udp,
      kcp,
      decoder,
      sink,
      protocolVersion: undefined,
      firstHandshakeSeen: false,
      handshakeTimer: undefined,
      drainListener: undefined,
      tickTimer: undefined,
      lastKcpInboundAt: this.#now(),
      outboundStallSince: undefined,
      closed: false,
    };
    const handshakeTimeoutMs = Math.max(
      250,
      this.#options.handshakeTimeoutMs ?? DEFAULT_SESSION_P2P_HANDSHAKE_TIMEOUT_MS,
    );
    const handshakeTimer = setTimeout(() => {
      if (!entry.closed && !entry.firstHandshakeSeen) {
        this.#destroyEntry(deviceId, entry, true, "timeout", false);
      }
    }, handshakeTimeoutMs);
    handshakeTimer.unref?.();
    entry.handshakeTimer = handshakeTimer;
    entryRef = entry;
    this.#sessions.set(deviceId, entry);

    const offer = udp.offer;
    this.#options.sendSignaling(deviceId, {
      type: "host.p2p.offer",
      protocolVersion: PROTOCOL_VERSION,
      requestId: request.requestId,
      sessionId: request.sessionId,
      conv,
      sessionKey: offer.sessionKey,
      token: offer.token,
      candidates: offer.candidates,
      ...(offer.natKind ? { natKind: offer.natKind } : {}),
      ...(offer.portDelta !== undefined ? { portDelta: offer.portDelta } : {}),
      ...(offer.maxUdpDatagramBytes !== undefined
        ? { maxUdpDatagramBytes: offer.maxUdpDatagramBytes }
        : {}),
    });

    udp.punchCandidates(request.candidates, {
      ...(request.natKind ? { natKind: request.natKind } : {}),
      ...(request.portDelta !== undefined ? { portDelta: request.portDelta } : {}),
    });

    const buffered = this.#pendingCandidates.get(request.sessionId);
    this.#pendingCandidates.delete(request.sessionId);
    if (buffered) {
      for (const item of buffered) {
        if (item.maxUdpDatagramBytes !== undefined) {
          const pinned = this.#now() < (this.#mtuFallbackUntil.get(deviceId) ?? 0);
          udp.setPeerMaxDatagramBytes(
            pinned ? REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES : item.maxUdpDatagramBytes,
          );
        }
        udp.punchCandidates(item.candidates, {
          ...(item.natKind ? { natKind: item.natKind } : {}),
          ...(item.portDelta !== undefined ? { portDelta: item.portDelta } : {}),
        });
      }
    }
  }

  handleCandidates(deviceId: string, message: HostP2pCandidatesMessage): void {
    if (this.#closed) return;
    const entry = this.#sessions.get(deviceId);
    if (entry && !entry.closed && entry.sessionId === message.sessionId) {
      if (message.maxUdpDatagramBytes !== undefined) {
        const pinned = this.#now() < (this.#mtuFallbackUntil.get(deviceId) ?? 0);
        entry.udp.setPeerMaxDatagramBytes(
          pinned ? REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES : message.maxUdpDatagramBytes,
        );
      }
      entry.udp.punchCandidates(message.candidates, {
        ...(message.natKind ? { natKind: message.natKind } : {}),
        ...(message.portDelta !== undefined ? { portDelta: message.portDelta } : {}),
      });
      return;
    }
    const pending = this.#pendingCandidates.get(message.sessionId);
    if (pending) {
      if (pending.length < 8) {
        pending.push(message);
      }
      return;
    }
    // Absorb trickle `host.p2p.candidates` that overtake `host.p2p.open` across async signaling lanes.
    const now = this.#now();
    for (const [sid, rec] of this.#earlyCandidates) {
      if (now - rec.createdAt > 5_000) {
        this.#earlyCandidates.delete(sid);
      }
    }
    let early = this.#earlyCandidates.get(message.sessionId);
    if (!early) {
      if (this.#earlyCandidates.size >= 16) {
        const oldestKey = this.#earlyCandidates.keys().next().value;
        if (oldestKey !== undefined) this.#earlyCandidates.delete(oldestKey);
      }
      early = { deviceId, createdAt: now, items: [] };
      this.#earlyCandidates.set(message.sessionId, early);
    }
    if (early.deviceId === deviceId && early.items.length < 8) {
      early.items.push(message);
    }
  }

  handleClose(deviceId: string, message: HostP2pCloseMessage): void {
    this.#pendingCandidates.delete(message.sessionId);
    this.#earlyCandidates.delete(message.sessionId);
    const entry = this.#sessions.get(deviceId);
    if (!entry || entry.sessionId !== message.sessionId) return;
    if (
      message.reason === "timeout" &&
      entry.udp.peerMaxDatagramBytes > REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES &&
      entry.kcp.fullMssAckedBytes < SESSION_P2P_SUSTAINED_ACK_BYTES
    ) {
      this.#mtuFallbackUntil.set(
        deviceId,
        this.#now() + SessionP2pManager.#MTU_FALLBACK_WINDOW_MS,
      );
    }
    const recordActiveStall =
      message.reason === "timeout" &&
      entry.firstHandshakeSeen &&
      entry.kcp.fullMssAckedBytes < SESSION_P2P_SUSTAINED_ACK_BYTES;
    this.#destroyEntry(deviceId, entry, true, undefined, recordActiveStall);
  }

  handleDeviceDisconnected(deviceId: string): void {
    for (const [sid, rec] of this.#earlyCandidates) {
      if (rec.deviceId === deviceId) {
        this.#earlyCandidates.delete(sid);
      }
    }
    const stall = this.#stallState.get(deviceId);
    if (!stall || this.#now() >= stall.cooldownUntil) {
      this.#stallState.delete(deviceId);
    }
    this.#generations.set(deviceId, (this.#generations.get(deviceId) ?? 0) + 1);
    this.#destroyEntry(deviceId, undefined, true);
  }

  /**
   * Cleans up un-established (`!firstHandshakeSeen`) P2P UDP sockets immediately when Relay reports
   * `device_offline`, while preserving any already-established direct P2P session across Relay blips.
   */
  handleRelayPeerAbsent(deviceId: string): void {
    const entry = this.#sessions.get(deviceId);
    if (entry && !entry.closed && !entry.firstHandshakeSeen) {
      this.#destroyEntry(deviceId, entry, true);
    }
  }

  closeAll(): void {
    this.#closed = true;
    this.#pendingCandidates.clear();
    this.#earlyCandidates.clear();
    this.#stallState.clear();
    this.#mtuFallbackUntil.clear();
    for (const deviceId of [...this.#sessions.keys()]) {
      this.#destroyEntry(deviceId, undefined, false);
    }
  }

  #handleInboundKcp(entry: ActiveSessionP2pEntry, compoundKcp: Buffer): void {
    if (entry.closed) return;
    const now = this.#now();
    const backlogBefore = entry.kcp.pendingBytes;
    const unaBefore = entry.kcp.sndUna;
    if (!entry.kcp.input(compoundKcp, now)) {
      return;
    }
    entry.lastKcpInboundAt = now;
    if (!entry.kcp.hasOversizedInFlightSegments) {
      this.#oversizedStepDownSince.delete(entry);
    }

    // Drain ordered stream bytes and parse length-prefixed `v2.frame` envelopes
    let frames: string[] = [];
    try {
      const orderedBytes = entry.kcp.recv();
      if (orderedBytes) {
        frames = entry.decoder.push(orderedBytes);
      }
    } catch {
      this.#destroyEntry(entry.deviceId, entry, true);
      return;
    }

    // Flush ACKs and newly unblocked window segments immediately on the same tick
    entry.kcp.flush(now);
    const bytesDrained = Math.max(0, backlogBefore - entry.kcp.pendingBytes);
    const headAdvanced = entry.kcp.sndUna !== unaBefore;
    if (entry.kcp.pendingBytes === 0) {
      entry.outboundStallSince = undefined;
    } else if (headAdvanced) {
      entry.outboundStallSince = now;
    }
    if (headAdvanced && entry.kcp.fullMssAckedBytes >= SESSION_P2P_SUSTAINED_ACK_BYTES) {
      this.#stallState.delete(entry.deviceId);
    }
    if (entry.kcp.isDeadLink) {
      this.#destroyEntry(entry.deviceId, entry, true, "timeout", true);
      return;
    }

    // Wake OutboundChannelMux immediately whenever KCP pendingBytes drained!
    if (bytesDrained > 0) {
      entry.drainListener?.();
      if (!entry.closed && entry.kcp.pendingBytes > 0 && entry.outboundStallSince === undefined) {
        entry.outboundStallSince = this.#now();
      }
    }
    this.#syncTimer(entry);

    for (const rawFrame of frames) {
      if (entry.closed) return;
      let parsed: ReturnType<typeof P2pWireFrameSchema.safeParse>;
      try {
        parsed = P2pWireFrameSchema.safeParse(JSON.parse(rawFrame) as unknown);
      } catch {
        this.#destroyEntry(entry.deviceId, entry, true);
        return;
      }
      if (!parsed.success) {
        this.#destroyEntry(entry.deviceId, entry, true);
        return;
      }
      if (
        entry.protocolVersion !== undefined &&
        parsed.data.protocolVersion !== entry.protocolVersion
      ) {
        this.#destroyEntry(entry.deviceId, entry, true);
        return;
      }
      const { envelope } = parsed.data;
      if (!entry.firstHandshakeSeen) {
        if (
          envelope.hdr.k !== "hs" ||
          envelope.hdr.from !== entry.deviceId ||
          !this.#options.resolveDevice(entry.deviceId)
        ) {
          this.#destroyEntry(entry.deviceId, entry, true);
          return;
        }
        entry.firstHandshakeSeen = true;
        if (entry.handshakeTimer !== undefined) {
          clearTimeout(entry.handshakeTimer);
          entry.handshakeTimer = undefined;
        }
      } else if (envelope.hdr.from !== entry.deviceId) {
        this.#destroyEntry(entry.deviceId, entry, true);
        return;
      }
      entry.protocolVersion = parsed.data.protocolVersion;
      this.#options.onEnvelope(
        entry.deviceId,
        envelope,
        entry.sink,
        entry.protocolVersion,
      );
    }
  }

  #flushAndSyncTimer(entry: ActiveSessionP2pEntry): void {
    if (entry.closed) return;
    const now = this.#now();
    const oversizedSince = this.#oversizedStepDownSince.get(entry);
    if (oversizedSince !== undefined) {
      if (!entry.kcp.hasOversizedInFlightSegments) {
        this.#oversizedStepDownSince.delete(entry);
      } else if (now - oversizedSince >= SessionP2pManager.#OVERSIZED_IN_FLIGHT_GRACE_MS) {
        this.#oversizedStepDownSince.delete(entry);
        this.#mtuFallbackUntil.set(
          entry.deviceId,
          now + SessionP2pManager.#MTU_FALLBACK_WINDOW_MS,
        );
        this.#destroyEntry(entry.deviceId, entry, true, "timeout", true);
        return;
      }
    }
    if (entry.kcp.pendingBytes > 0) {
      entry.outboundStallSince ??= now;
      if (now - entry.outboundStallSince >= Math.floor(DEFAULT_SESSION_P2P_ACTIVE_STALL_MS * 0.45)) {
        if (entry.udp.effectiveMaxDatagramBytes > REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES) {
          this.#mtuFallbackUntil.set(
            entry.deviceId,
            now + SessionP2pManager.#MTU_FALLBACK_WINDOW_MS,
          );
          entry.udp.stepDownToBaselineMtu();
        }
      }
      if (now - entry.outboundStallSince >= DEFAULT_SESSION_P2P_ACTIVE_STALL_MS) {
        if (
          entry.udp.peerMaxDatagramBytes > REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES &&
          entry.kcp.fullMssAckedBytes < SESSION_P2P_SUSTAINED_ACK_BYTES
        ) {
          this.#mtuFallbackUntil.set(
            entry.deviceId,
            now + SessionP2pManager.#MTU_FALLBACK_WINDOW_MS,
          );
        }
        this.#destroyEntry(entry.deviceId, entry, true, "timeout", true);
        return;
      }
    } else {
      entry.outboundStallSince = undefined;
    }
    if (entry.kcp.hasPendingWork()) {
      entry.kcp.flush(now);
    }
    if (entry.kcp.isDeadLink) {
      if (
        entry.udp.peerMaxDatagramBytes > REMOTE_DESKTOP_UDP_BASELINE_DATAGRAM_BYTES &&
        entry.kcp.fullMssAckedBytes < SESSION_P2P_SUSTAINED_ACK_BYTES
      ) {
        this.#mtuFallbackUntil.set(
          entry.deviceId,
          now + SessionP2pManager.#MTU_FALLBACK_WINDOW_MS,
        );
      }
      this.#destroyEntry(entry.deviceId, entry, true, "timeout", true);
      return;
    }
    this.#syncTimer(entry);
  }

  #syncTimer(entry: ActiveSessionP2pEntry): void {
    if (entry.closed || (!entry.kcp.hasPendingWork() && !this.#oversizedStepDownSince.has(entry))) {
      if (entry.tickTimer !== undefined) {
        clearInterval(entry.tickTimer);
        entry.tickTimer = undefined;
      }
      return;
    }
    if (entry.tickTimer === undefined) {
      const interval = Math.max(5, entry.kcp.intervalMs ?? KCP_DEFAULT_INTERVAL_MS);
      entry.tickTimer = setInterval(() => {
        this.#flushAndSyncTimer(entry);
      }, interval);
      entry.tickTimer.unref?.();
    }
  }

  #destroyEntry(
    deviceId: string,
    target: ActiveSessionP2pEntry | undefined,
    notifyOffline: boolean,
    remoteCloseReason?: "timeout",
    recordActiveStall = false,
  ): void {
    const current = target ?? this.#sessions.get(deviceId);
    if (!current) return;
    if (this.#sessions.get(deviceId) === current) {
      this.#sessions.delete(deviceId);
    }
    if (current.closed) return;
    current.closed = true;
    this.#oversizedStepDownSince.delete(current);
    current.drainListener = undefined;
    if (current.handshakeTimer !== undefined) {
      clearTimeout(current.handshakeTimer);
      current.handshakeTimer = undefined;
    }
    if (current.tickTimer !== undefined) {
      clearInterval(current.tickTimer);
      current.tickTimer = undefined;
    }
    current.decoder.reset();
    try {
      current.udp.close();
    } catch (error) {
      this.#options.log?.(
        `SessionP2P UDP socket close error for ${deviceId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (recordActiveStall) {
      const now = this.#now();
      const prev = this.#stallState.get(deviceId);
      const recent = prev !== undefined && now - prev.lastStallAt <= DEFAULT_SESSION_P2P_STALL_WINDOW_MS;
      const consecutiveStalls = (recent ? prev.consecutiveStalls : 0) + 1;
      const cooldownUntil = consecutiveStalls >= 2 ? now + DEFAULT_SESSION_P2P_STALL_COOLDOWN_MS : 0;
      this.#stallState.set(deviceId, { consecutiveStalls, lastStallAt: now, cooldownUntil });
      this.#options.log?.(
        `SessionP2P active outbound stall #${consecutiveStalls} on ${deviceId} (fullMssAcked=${current.kcp.fullMssAckedBytes}B)${
          cooldownUntil > 0 ? `; entering ${DEFAULT_SESSION_P2P_STALL_COOLDOWN_MS}ms Relay cooldown` : ""
        }`,
      );
    }
    if (notifyOffline) {
      this.#options.onDeviceOffline(deviceId);
    }
    if (!this.#closed && remoteCloseReason !== undefined && this.#options.resolveDevice(deviceId)) {
      try {
        this.#options.sendSignaling(deviceId, {
          type: "host.p2p.close",
          protocolVersion: PROTOCOL_VERSION,
          sessionId: current.sessionId,
          reason: remoteCloseReason,
        });
      } catch (error) {
        this.#options.log?.(
          `SessionP2P close signaling failed for ${deviceId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
