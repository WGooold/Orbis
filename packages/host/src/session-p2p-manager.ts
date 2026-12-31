import { randomBytes } from "node:crypto";
import {
  KCP_DEFAULT_INTERVAL_MS,
  KcpSession,
  LengthPrefixedFrameDecoder,
  PROTOCOL_VERSION,
  RelayWireProtocolVersionSchema,
  SESSION_P2P_KCP_WND,
  SESSION_P2P_PACE_INTERVAL_MS,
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
export const DEFAULT_SESSION_P2P_HANDSHAKE_TIMEOUT_MS = 10_800;
export const DEFAULT_SESSION_P2P_ACTIVE_STALL_MS = 2_400;
export const DEFAULT_SESSION_P2P_STALL_WINDOW_MS = 60_000;
export const DEFAULT_SESSION_P2P_STALL_COOLDOWN_MS = 120_000;
export const DEFAULT_SESSION_P2P_OFFLINE_ROLLBACK_MS = 5_000;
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
  /**
   * Optional check returning whether the device is currently online on Relay (`!isPeerAbsent("relay")`).
   * Asymmetric VPN/TUN PMTU blackholes drop `>=500B` P2P segments while the device remains online on Relay;
   * if the device is already offline on Relay, an outbound KCP timeout is a normal peer disconnect, not a blackhole.
   */
  isRelayPeerOnline?: (deviceId: string) => boolean;
  /** Optional current Relay URL for Tier-1 non-3478 dual-port STUN discovery (`34780/34781`). */
  getRelayUrl?: () => string | undefined;
  /** Invoked at most once per SessionP2P entry when KCP + E2EE `HS1` handshake succeeds over UDP. */
  onPunchSucceeded?: (deviceId: string, sessionId: string) => void;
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
  tickIntervalMs: number;
  microtaskFlushScheduled: boolean;
  notifyingDrain: boolean;
  lastKcpInboundAt: number;
  outboundStallSince: number | undefined;
  closed: boolean;
}

interface DeviceP2pStallSnapshot {
  consecutiveStalls: number;
  lastStallAt: number;
  cooldownUntil: number;
}

interface DeviceP2pStallState extends DeviceP2pStallSnapshot {
  rollbackSnapshot?: {
    prev: DeviceP2pStallSnapshot | undefined;
    recordedAt: number;
  };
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
  readonly #pendingCandidates = new Map<
    string,
    { gen: number; deviceId: string; items: HostP2pCandidatesMessage[] }
  >();
  readonly #earlyCandidates = new Map<
    string,
    { deviceId: string; createdAt: number; items: HostP2pCandidatesMessage[] }
  >();
  readonly #stallState = new Map<string, DeviceP2pStallState>();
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

  async refreshCandidates(deviceId: string): Promise<void> {
    await this.#sessions.get(deviceId)?.udp.refreshCandidatesAsync();
  }

  /** A relay handshake can temporarily hide updates until device.features is confirmed. */
  publishCandidates(deviceId: string): void {
    const entry = this.#sessions.get(deviceId);
    if (!entry || entry.closed) return;
    const offer = entry.udp.offer;
    this.#options.sendSignaling(deviceId, {
      type: "host.p2p.candidates",
      protocolVersion: PROTOCOL_VERSION,
      sessionId: entry.sessionId,
      candidates: offer.candidates,
      ...(offer.supportsExplicitNomination ? { candidateGeneration: offer.candidateGeneration, supportsExplicitNomination: true } : {}),
      ...(offer.natKind ? { natKind: offer.natKind } : {}),
      ...(offer.portDelta !== undefined ? { portDelta: offer.portDelta } : {}),
    });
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

    this.noteRelayInbound(deviceId);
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
    if (early?.deviceId === deviceId) {
      this.#earlyCandidates.delete(request.sessionId);
    }
    const initialPending =
      early && early.deviceId === deviceId && now - early.createdAt <= 5_000
        ? [...early.items]
        : [];
    this.#pendingCandidates.set(request.sessionId, {
      gen,
      deviceId,
      items: initialPending,
    });

    // Tear down any existing P2P transport for this device before binding a fresh generation
    this.#destroyEntry(deviceId, undefined, true);

    const conv = (randomBytes(4).readUInt32LE(0) || 0x4f52_4250) >>> 0;
    const relayUrl = this.#options.getRelayUrl?.();
    let entryRef: ActiveSessionP2pEntry | undefined;

    let udp: RemoteDesktopUdpTransport;
    try {
      udp = await RemoteDesktopUdpTransport.create({
        livenessTimeoutMs: DEFAULT_SESSION_P2P_IDLE_LIVENESS_MS,
        birthdayScanDelayMs: 520,
        now: this.#now,
        ...(relayUrl ? { relayUrl } : {}),
        ...this.#options.udpOptions,
        expectedKcpConv: conv,
        onActivated: (peer) => {
          this.#options.log?.(
            `SessionP2P UDP activated for ${deviceId} (${request.sessionId}) -> ${peer.address}:${peer.port} (${peer.family ?? "ipv4"})`,
          );
          if (entryRef && !entryRef.closed) {
            entryRef.lastKcpInboundAt = this.#now();
            this.#flushAndSyncTimer(entryRef);
          }
        },
        onCandidatesUpdated: (offer, generationChanged) => {
          if (!entryRef || entryRef.closed) return;
          this.#options.log?.(
            `SessionP2P host UDP offer updated for ${deviceId} (${request.sessionId}): nat=${offer.natKind ?? "unknown"} candidates=${offer.candidates.map((c) => `${c.address}:${c.port}`).join(",")}`,
          );
          if (generationChanged || !entryRef.udp.isActive) entryRef.udp.punchRemoteCandidates();
          this.publishCandidates(deviceId);
        },
        onKcpPacket: (compoundKcp) => {
          if (!entryRef || entryRef.closed) return;
          this.#handleInboundKcp(entryRef, compoundKcp);
        },
        onFallback: (reason) => {
          // Re-enumeration publishes replacement candidates for the same KCP session.
          if (!entryRef || entryRef.closed || reason === "interface_removed") return;
          this.#destroyEntry(deviceId, entryRef, true, "timeout", false);
        },
        ...(this.#options.log ? { log: this.#options.log } : {}),
      });
    } catch (error) {
      const curPending = this.#pendingCandidates.get(request.sessionId);
      if (curPending?.gen === gen && curPending.deviceId === deviceId) {
        this.#pendingCandidates.delete(request.sessionId);
      }
      this.#options.log?.(
        `SessionP2P UDP bind failed for ${deviceId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!this.#closed && this.#options.resolveDevice(deviceId)) {
        try {
          this.#options.sendSignaling(deviceId, {
            type: "host.p2p.close",
            protocolVersion: PROTOCOL_VERSION,
            sessionId: request.sessionId,
            reason: "timeout",
          });
        } catch {
          // ignore
        }
      }
      return;
    }

    // Superseded by a newer `host.p2p.open` or `close` while awaiting initial STUN?
    const activePending = this.#pendingCandidates.get(request.sessionId);
    if (
      this.#closed ||
      this.#generations.get(deviceId) !== gen ||
      !activePending ||
      activePending.gen !== gen ||
      activePending.deviceId !== deviceId ||
      !this.#options.resolveDevice(deviceId)
    ) {
      if (activePending?.gen === gen && activePending.deviceId === deviceId) {
        this.#pendingCandidates.delete(request.sessionId);
      }
      udp.close();
      return;
    }

    const kcp = new KcpSession({
      conv,
      sndWnd: SESSION_P2P_KCP_WND,
      rcvWnd: SESSION_P2P_KCP_WND,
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
      const wireBytes = encodeLengthPrefixedFrame(frameText);
      const immediate = envelope.hdr.k === "hs" || envelope.hdr.ch === "ctl";
      if (immediate) {
        kcp.send(wireBytes, now);
        if (kcp.pendingBytes > 0 && entryRef.outboundStallSince === undefined) {
          entryRef.outboundStallSince = now;
        }
        if (kcp.isDeadLink) {
          this.#destroyEntry(deviceId, entryRef, true, "timeout", true);
          return;
        }
        this.#syncTimer(entryRef);
      } else {
        kcp.send(wireBytes);
        if (kcp.pendingBytes > 0 && entryRef.outboundStallSince === undefined) {
          entryRef.outboundStallSince = now;
        }
        this.#scheduleMicrotaskFlush(entryRef);
      }
    };
    sink.backlog = () => kcp.unsentBytes;
    sink.onDrain = (listener) => {
      if (entryRef) {
        entryRef.drainListener = listener;
      }
    };
    sink.close = () => {
      if (entryRef && !entryRef.closed) {
        this.#destroyEntry(deviceId, entryRef, false, "timeout", false);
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
      tickIntervalMs: 0,
      microtaskFlushScheduled: false,
      notifyingDrain: false,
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

    udp.punchCandidates(request.candidates, request);
    const offer = udp.offer;
    this.#options.log?.(
      `SessionP2P open for ${deviceId} (${request.sessionId}): hostNat=${offer.natKind ?? "unknown"} hostCands=${offer.candidates.map((c) => `${c.address}:${c.port}`).join(",")} clientNat=${request.natKind ?? "unknown"} delta=${request.portDelta ?? 0} clientCands=${request.candidates.map((c) => `${c.address}:${c.port}`).join(",")}`,
    );
    this.#options.sendSignaling(deviceId, {
      type: "host.p2p.offer",
      protocolVersion: PROTOCOL_VERSION,
      requestId: request.requestId,
      sessionId: request.sessionId,
      conv,
      sessionKey: offer.sessionKey,
      token: offer.token,
      candidates: offer.candidates,
      ...(offer.supportsExplicitNomination ? { candidateGeneration: offer.candidateGeneration, supportsExplicitNomination: true } : {}),
      ...(offer.natKind ? { natKind: offer.natKind } : {}),
      ...(offer.portDelta !== undefined ? { portDelta: offer.portDelta } : {}),
    });

    const buffered = this.#pendingCandidates.get(request.sessionId);
    if (buffered?.gen === gen && buffered.deviceId === deviceId) {
      this.#pendingCandidates.delete(request.sessionId);
      for (const item of buffered.items) {
        udp.punchCandidates(item.candidates, item);
      }
    }
  }

  handleCandidates(deviceId: string, message: HostP2pCandidatesMessage): void {
    if (this.#closed) return;
    const entry = this.#sessions.get(deviceId);
    if (entry && !entry.closed && entry.sessionId === message.sessionId) {
      this.#options.log?.(
        `SessionP2P client UDP candidates for ${deviceId} (${message.sessionId}): nat=${message.natKind ?? "unknown"} delta=${message.portDelta ?? 0} cands=${message.candidates.map((c) => `${c.address}:${c.port}`).join(",")}`,
      );
      entry.udp.punchCandidates(message.candidates, message);
      return;
    }
    const pending = this.#pendingCandidates.get(message.sessionId);
    if (pending) {
      if (pending.deviceId === deviceId && pending.items.length < 8) {
        pending.items.push(message);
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
    const pending = this.#pendingCandidates.get(message.sessionId);
    if (pending?.deviceId === deviceId) {
      this.#pendingCandidates.delete(message.sessionId);
    }
    const early = this.#earlyCandidates.get(message.sessionId);
    if (early?.deviceId === deviceId) {
      this.#earlyCandidates.delete(message.sessionId);
    }
    const entry = this.#sessions.get(deviceId);
    if (!entry || entry.sessionId !== message.sessionId) return;
    const recordActiveStall =
      message.reason === "timeout" &&
      entry.firstHandshakeSeen &&
      entry.kcp.fullMssAckedBytes < SESSION_P2P_SUSTAINED_ACK_BYTES;
    this.#destroyEntry(deviceId, entry, true, undefined, recordActiveStall);
  }

  handleDeviceDisconnected(deviceId: string): void {
    for (const [sid, rec] of this.#pendingCandidates) {
      if (rec.deviceId === deviceId) {
        this.#pendingCandidates.delete(sid);
      }
    }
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
   * Marks that the device just proved live Relay reachability via an inbound Relay frame,
   * locking in any pending PMTU blackhole stall strike so a later disconnect cannot roll it back.
   */
  noteRelayInbound(deviceId: string): void {
    const stall = this.#stallState.get(deviceId);
    if (stall?.rollbackSnapshot) {
      delete stall.rollbackSnapshot;
    }
  }

  /**
   * Cleans up un-established (`!firstHandshakeSeen`) P2P UDP sockets immediately when Relay reports
   * `device_offline`, rolls back any false-positive outbound stall strike recorded seconds earlier when
   * P2P noticed a silent peer departure just before Relay did, and preserves established direct P2P
   * sessions across Relay-only blips (ADR-0146).
   */
  handleRelayPeerAbsent(deviceId: string): void {
    const stall = this.#stallState.get(deviceId);
    if (stall?.rollbackSnapshot) {
      const elapsed = this.#now() - stall.rollbackSnapshot.recordedAt;
      if (elapsed >= 0 && elapsed <= DEFAULT_SESSION_P2P_OFFLINE_ROLLBACK_MS) {
        if (stall.rollbackSnapshot.prev) {
          this.#stallState.set(deviceId, { ...stall.rollbackSnapshot.prev });
        } else {
          this.#stallState.delete(deviceId);
        }
        this.#options.log?.(
          `SessionP2P rolled back stall strike on ${deviceId} (peer confirmed offline on Relay ${elapsed}ms after P2P timeout)`,
        );
      } else {
        delete stall.rollbackSnapshot;
      }
    }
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
    for (const deviceId of [...this.#sessions.keys()]) {
      this.#destroyEntry(deviceId, undefined, false);
    }
  }

  #handleInboundKcp(entry: ActiveSessionP2pEntry, compoundKcp: Buffer): void {
    if (entry.closed) return;
    const now = this.#now();
    const backlogBefore = entry.kcp.pendingBytes;
    const unsentBefore = entry.kcp.unsentBytes;
    const unaBefore = entry.kcp.sndUna;
    if (!entry.kcp.input(compoundKcp, now)) {
      return;
    }
    entry.lastKcpInboundAt = now;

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
    const bytesDrained = Math.max(
      0,
      backlogBefore - entry.kcp.pendingBytes,
      unsentBefore - entry.kcp.unsentBytes,
    );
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

    // Wake OutboundChannelMux immediately whenever KCP window or unsent queue drained!
    if (bytesDrained > 0) {
      this.#notifyDrain(entry);
      if (entry.closed) return;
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
        this.#options.log?.(
          `SessionP2P KCP handshake established for ${entry.deviceId} (${entry.sessionId})`,
        );
        this.#options.onPunchSucceeded?.(entry.deviceId, entry.sessionId);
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

  #scheduleMicrotaskFlush(entry: ActiveSessionP2pEntry): void {
    if (entry.closed || entry.microtaskFlushScheduled) return;
    entry.microtaskFlushScheduled = true;
    queueMicrotask(() => {
      entry.microtaskFlushScheduled = false;
      if (entry.closed) return;
      this.#flushAndSyncTimer(entry);
    });
  }

  #notifyDrain(entry: ActiveSessionP2pEntry): void {
    if (entry.closed || entry.notifyingDrain) return;
    entry.notifyingDrain = true;
    try {
      entry.drainListener?.();
    } finally {
      entry.notifyingDrain = false;
    }
    if (!entry.closed && entry.kcp.pendingBytes > 0 && entry.outboundStallSince === undefined) {
      entry.outboundStallSince = this.#now();
    }
  }

  #flushAndSyncTimer(entry: ActiveSessionP2pEntry): void {
    if (entry.closed) return;
    const now = this.#now();
    if (entry.kcp.pendingBytes > 0) {
      entry.outboundStallSince ??= now;
      if (now - entry.outboundStallSince >= DEFAULT_SESSION_P2P_ACTIVE_STALL_MS) {
        this.#destroyEntry(entry.deviceId, entry, true, "timeout", true);
        return;
      }
    } else {
      entry.outboundStallSince = undefined;
    }
    const unsentBefore = entry.kcp.unsentBytes;
    if (entry.kcp.hasPendingWork()) {
      entry.kcp.flush(now);
    }
    if (entry.kcp.isDeadLink) {
      this.#destroyEntry(entry.deviceId, entry, true, "timeout", true);
      return;
    }
    if (entry.kcp.unsentBytes < unsentBefore) {
      this.#notifyDrain(entry);
      if (entry.closed) return;
    }
    this.#syncTimer(entry);
  }

  #syncTimer(entry: ActiveSessionP2pEntry): void {
    if (entry.closed || !entry.kcp.hasPendingWork()) {
      if (entry.tickTimer !== undefined) {
        clearInterval(entry.tickTimer);
        entry.tickTimer = undefined;
        entry.tickIntervalMs = 0;
      }
      return;
    }
    const desiredInterval = entry.kcp.needsBurstPacing()
      ? SESSION_P2P_PACE_INTERVAL_MS
      : Math.max(5, entry.kcp.intervalMs ?? KCP_DEFAULT_INTERVAL_MS);
    if (entry.tickTimer !== undefined && entry.tickIntervalMs !== desiredInterval) {
      clearInterval(entry.tickTimer);
      entry.tickTimer = undefined;
      entry.tickIntervalMs = 0;
    }
    if (entry.tickTimer === undefined) {
      entry.tickIntervalMs = desiredInterval;
      entry.tickTimer = setInterval(() => {
        this.#flushAndSyncTimer(entry);
      }, desiredInterval);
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
    const punchSent = current.udp.sentPunchPackets;
    this.#options.log?.(
      `SessionP2P closed for ${deviceId} (${current.sessionId}): reason=${remoteCloseReason ?? (notifyOffline ? "peer_close" : "replaced")} established=${current.firstHandshakeSeen} punchSent=${punchSent}`,
    );
    current.drainListener = undefined;
    if (current.handshakeTimer !== undefined) {
      clearTimeout(current.handshakeTimer);
      current.handshakeTimer = undefined;
    }
    if (current.tickTimer !== undefined) {
      clearInterval(current.tickTimer);
      current.tickTimer = undefined;
      current.tickIntervalMs = 0;
    }
    current.decoder.reset();
    try {
      current.udp.close();
    } catch (error) {
      this.#options.log?.(
        `SessionP2P UDP socket close error for ${deviceId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const shouldRecordBlackholeStall =
      recordActiveStall &&
      current.firstHandshakeSeen &&
      current.kcp.fullMssAckedBytes < SESSION_P2P_SUSTAINED_ACK_BYTES &&
      this.#options.isRelayPeerOnline?.(deviceId) !== false;
    if (shouldRecordBlackholeStall) {
      const now = this.#now();
      const prev = this.#stallState.get(deviceId);
      const prevSnap: DeviceP2pStallSnapshot | undefined = prev
        ? {
            consecutiveStalls: prev.consecutiveStalls,
            lastStallAt: prev.lastStallAt,
            cooldownUntil: prev.cooldownUntil,
          }
        : undefined;
      const recent = prev !== undefined && now - prev.lastStallAt <= DEFAULT_SESSION_P2P_STALL_WINDOW_MS;
      const consecutiveStalls = (recent ? prev.consecutiveStalls : 0) + 1;
      const cooldownUntil = consecutiveStalls >= 2 ? now + DEFAULT_SESSION_P2P_STALL_COOLDOWN_MS : 0;
      this.#stallState.set(deviceId, {
        consecutiveStalls,
        lastStallAt: now,
        cooldownUntil,
        rollbackSnapshot: { prev: prevSnap, recordedAt: now },
      });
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
